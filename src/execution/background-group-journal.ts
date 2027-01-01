/**
 * Durable journal for background-execution groups: the one owner of what makes
 * the ./background-group-store formats safe over time.
 *
 * - Save transactions: per-execution write ordering (save tails), the revision
 *   and integrity hash each save records on its group, and quiescence (L9).
 * - Archive residency: which settled tasks are inline and which live only in
 *   their archive file, the handles that authenticate those archives, and the
 *   matching changes to `tasks` and `settledArchivedCount`.
 * - Restoration I/O: reading a group with its handles, installing those handles,
 *   and lazily loading one archived task by exact handle.
 *
 * The group record itself is shared with the controller, which owns the group
 * registry, admission, task state, and whether a group may still be saved. The
 * journal never decides any of those; it reports through its ports.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ownedTaskArchiveIsPositivelyAbsent,
  readGroup,
  readOwnedTaskArchive,
  serializeGroupSnapshot,
  writeGroupSnapshot,
  type BackgroundExecutionGroup,
  type PriorArchiveRecord,
  type SerializedGroupSnapshot,
} from "./background-group-store";
import type { PersistedGroupRevision } from "./task-lifecycle-services";
import { isArchivableTaskState, type BackgroundTaskRecord, type BackgroundTaskState } from "./task-state";

/** What one save is about to make durable, frozen when it was serialized. */
export interface GroupWriteContext {
  executionId: string;
  taskStates: BackgroundTaskState[];
}

export interface BackgroundGroupJournalPorts {
  /**
   * Synchronous: the group has its new revision and is about to be serialized.
   * A throw rejects the save before anything is queued.
   */
  beforeSerialize(group: BackgroundExecutionGroup): void;
  /** Runs inside the write chain, immediately before the durable writes; a throw or rejection fails that save. */
  beforeWrite(context: GroupWriteContext): unknown;
  /** One save finished (written or failed) and no longer counts as pending unless a newer one is queued. */
  tailSettled(): void;
}

/** Hash and timestamp authenticating one archive that predates execution binding. */
interface LegacyArchiveHandle {
  integritySha256: string;
  updatedAt: string;
}

/** A group read from disk. Nothing about it is installed until {@linkcode BackgroundGroupJournal.attach}. */
export interface HydratedGroup {
  readonly group: BackgroundExecutionGroup;
  readonly archives: {
    /** Archive-reuse handles for the settled tasks restored inline. */
    readonly bound: ReadonlyMap<string, PriorArchiveRecord>;
    /** Authenticated membership handles from the manifest or the membership index. */
    readonly legacy: ReadonlyMap<string, LegacyArchiveHandle>;
    /** True when the durable membership index already holds exactly `legacy`. */
    readonly legacyIndexed: boolean;
  };
}

/**
 * Finding 15: authenticated membership for legacy settled stubs that are
 * archive-only (evicted from a legacy manifest or covered by the durable
 * membership index).
 */
interface LegacyMembership {
  entries: Map<string, LegacyArchiveHandle>;
  /** True once the membership index covering these handles is durably written. */
  indexed: boolean;
}

/**
 * One execution's archive handles. Held per execution, so a copied or colliding
 * archive can never authenticate a handle in another group.
 */
interface ArchiveResidency {
  bound: Map<string, PriorArchiveRecord>;
  legacy?: LegacyMembership;
}

export class BackgroundGroupJournal {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly residency = new Map<string, ArchiveResidency>();

  constructor(private readonly ports: BackgroundGroupJournalPorts) {}

  /** True while any save is queued or writing. */
  get pending(): boolean {
    return this.tails.size > 0;
  }

  /** Read and authenticate one group with its archive handles, installing nothing. */
  async read(root: string): Promise<HydratedGroup> {
    const { group, archives, legacyArchives, archiveIndex } = await readGroup(root);
    const legacy = new Map<string, LegacyArchiveHandle>();
    // The store already merged the durable index into these memberships.
    for (const [taskId, entry] of legacyArchives) {
      legacy.set(taskId, { integritySha256: entry.archiveIntegritySha256, updatedAt: entry.updatedAt });
    }
    // Review pass 3: the handles need no rewrite on the next save exactly when
    // they match the durable index, comparing ids, hashes, and timestamps, not
    // just counts, so any divergence still forces a rewrite.
    const durable = archiveIndex?.entries;
    const legacyIndexed = durable !== undefined
      && legacy.size === Object.keys(durable).length
      && [...legacy].every(([taskId, entry]) => durable[taskId]?.archiveIntegritySha256 === entry.integritySha256
        && durable[taskId]?.updatedAt === entry.updatedAt);
    return { group, archives: { bound: archives, legacy, legacyIndexed } };
  }

  /**
   * Install a hydrated group's handles. Finding 15: these cover only the
   * bounded inline window plus legacy memberships; every other archive is
   * recovered lazily by exact handle. Legacy (version-1) archives are flagged
   * for one-time migration on their next archive write.
   */
  attach({ group, archives }: HydratedGroup): void {
    for (const [taskId, handle] of archives.bound) {
      this.residencyOf(group.executionId).bound.set(taskId, { ...handle });
    }
    if (archives.legacy.size > 0) {
      this.residencyOf(group.executionId).legacy = { entries: new Map(archives.legacy), indexed: archives.legacyIndexed };
    }
  }

  /**
   * Durably record the group's current state. Saves of one execution are
   * written in call order; a failed save rejects its own caller and never
   * blocks a later one. The caller decides whether the group may be saved.
   */
  async save(group: BackgroundExecutionGroup): Promise<PersistedGroupRevision> {
    // Everything up to the tail registration is synchronous: once save() has
    // been entered, its tail is registered before any other code can run, so
    // quiescing the tails can never miss a save that is already in flight.
    group.revision += 1;
    group.updatedAt = new Date().toISOString();
    this.ports.beforeSerialize(group);
    const priorArchives = this.priorArchivesFor(group);
    // Pending legacy memberships are persisted via the authenticated archive
    // index before the manifest drops their references.
    const legacy = this.residency.get(group.executionId)?.legacy;
    const pendingLegacy = legacy && !legacy.indexed ? legacy.entries : undefined;
    const serialized = serializeGroupSnapshot(group, priorArchives, pendingLegacy);
    // Size of the pending legacy set serialized into this save's index body
    // (the map is live and may be retired further by earlier chained tails).
    const legacySizeAtSerialize = pendingLegacy ? pendingLegacy.size : -1;
    let written = serialized.snapshot;
    // Freeze the context with the snapshot it guards; the port itself still
    // runs inside the serialized chain so it can gate the write.
    const context: GroupWriteContext = {
      executionId: group.executionId,
      taskStates: group.tasks.map((candidate) => candidate.state),
    };
    const prior = this.tails.get(group.executionId) ?? Promise.resolve();
    const next = prior.then(async () => {
      await this.ports.beforeWrite(context);
      // Review pass 2: a continuation may reactivate an evicted candidate
      // after this save was serialized but before its durable tail ran. Never
      // persist a manifest that evicts a task that is no longer settled: the
      // recomputation is bounded (inline state) and keeps the persisted
      // aggregates truthful.
      let effective = serialized;
      if (serialized.evictedTaskIds.some((taskId) => {
        const candidate = group.tasks.find((item) => item.taskId === taskId);
        return candidate !== undefined && !isArchivableTaskState(candidate.state);
      })) {
        effective = serializeGroupSnapshot(group, priorArchives, pendingLegacy);
      }
      await writeGroupSnapshot(group.root, effective);
      for (const archive of effective.archiveWrites) {
        this.residencyOf(group.executionId).bound.set(archive.taskId, {
          updatedAt: archive.updatedAt,
          integritySha256: archive.integritySha256,
        });
      }
      if (legacy) {
        // The membership index now durably covers these legacy handles — as
        // long as the durable set still matches what this save serialized.
        // Review pass 4: a concurrent chained tail may retire entries this
        // tail's pre-captured index body still lists; a size drift (entries
        // only ever shrink) marks the index stale so the next save rewrites
        // it instead of leaving it recorded as exact.
        if (effective.archiveIndexWrite) legacy.indexed = legacy.entries.size === legacySizeAtSerialize;
        retireInlineMemberships(group, legacy);
      }
      this.evict(group, effective);
      written = effective.snapshot;
    });
    const tail = next.catch(() => undefined);
    this.tails.set(group.executionId, tail);
    // L9: prune the tail once it settles so the map stays bounded. The prune
    // fires only while this exact promise is still the registered tail, so an
    // older save can never delete a newer tail: the caller-visible `next`
    // promise still propagates failures, and later saves keep chaining on the
    // registered tail, preserving write ordering.
    void tail.then(() => {
      if (this.tails.get(group.executionId) === tail) this.tails.delete(group.executionId);
      this.ports.tailSettled();
    });
    await next;
    return {
      // Review pass 3: reflects the snapshot actually durably written when the
      // tail had to re-serialize (a serialized eviction target was reactivated).
      revision: written.revision,
      updatedAt: written.updatedAt,
      peakConcurrency: written.peakConcurrency ?? 0,
      integritySha256: written.integritySha256,
    };
  }

  /**
   * L9: wait for every pending save tail so all required durable writes have
   * quiesced (each settled tail also prunes itself), then drop any remaining
   * tail bookkeeping. Must only be called once no further saves for the
   * affected groups can be started, so clearing cannot strand an in-flight
   * write or let a later write overtake an earlier one.
   */
  async quiesce(onQuiesced?: () => void): Promise<void> {
    for (;;) {
      const entries = [...this.tails.entries()];
      if (entries.length === 0) break;
      await Promise.all(entries.map(([, tail]) => tail.catch(() => undefined)));
      // Delete each awaited tail by exact identity so the loop makes progress
      // even if a settled tail never ran its own self-prune callback.
      for (const [executionId, tail] of entries) {
        if (this.tails.get(executionId) === tail) this.tails.delete(executionId);
      }
    }
    this.tails.clear();
    // Run lifecycle finalization in the same synchronous turn as the final
    // empty check, leaving no gap in which an attached group could start a
    // save that would register a tail only after quiescence ended.
    onQuiesced?.();
  }

  /**
   * Lazily load and integrity-check one settled task archive by exact handle,
   * authenticated against this execution's own handles. Undefined when no
   * archive can be found; anything malformed, tampered, or foreign throws.
   */
  loadArchived(group: BackgroundExecutionGroup, taskId: string): Promise<BackgroundTaskRecord | undefined> {
    const residency = this.residency.get(group.executionId);
    // Finding 15 (review pass 2): the two hashes authenticate DIFFERENT
    // archive generations. A bound handle matches the current execution-bound
    // version-2 archive; a legacy handle matches only the superseded
    // version-1 document. Applying a legacy hash to a rewritten archive would
    // break a stable handle after re-admission and re-settlement.
    return readOwnedTaskArchive(group.root, taskId, {
      executionId: group.executionId,
      archiveIntegritySha256: residency?.bound.get(taskId)?.integritySha256,
      legacyArchiveIntegritySha256: residency?.legacy?.entries.get(taskId)?.integritySha256,
    });
  }

  /**
   * Every archive file of the group that authenticates, read one at a time as
   * the caller advances. An archive that does not authenticate is skipped: it
   * grants its reader no authority over anything it names.
   */
  async *authenticatedArchives(group: BackgroundExecutionGroup): AsyncGenerator<BackgroundTaskRecord, void, undefined> {
    for (const entry of await readdir(join(group.root, "tasks")).catch(() => [] as string[])) {
      if (!entry.endsWith(".json") || entry === "index.json") continue;
      let archived: BackgroundTaskRecord | undefined;
      try {
        archived = await this.loadArchived(group, entry.slice(0, -".json".length));
      } catch {
        continue;
      }
      if (archived) yield archived;
    }
  }

  /** True when the group has settled tasks that are represented only by their archives. */
  hasArchived(group: BackgroundExecutionGroup): boolean {
    return (group.settledArchivedCount ?? 0) > 0
      || (this.residency.get(group.executionId)?.legacy?.entries.size ?? 0) > 0;
  }

  /**
   * #781: the archive-only records these groups hold for one exact task handle,
   * never found by scanning every archive for a lifetime. Throws when a group
   * may own the task but its archive cannot be read: an unverified owner is
   * never proof that the task's references were released.
   */
  async archiveClaimants(groups: readonly BackgroundExecutionGroup[], taskId: string): Promise<BackgroundTaskRecord[]> {
    const claimants: BackgroundTaskRecord[] = [];
    for (const group of groups) {
      if (group.tasks.some((task) => task.taskId === taskId)) continue;
      const known = this.residency.get(group.executionId)?.legacy?.entries.has(taskId);
      if (!known && !group.settledArchivedCount) continue;
      const task = await this.loadArchived(group, taskId);
      if (task !== undefined) claimants.push(task);
      else if (known) throw new Error("An authenticated archive handle could not be read.");
      // #781: a modern evicted archive has no legacy membership handle, and
      // the exact-handle reader reports `undefined` for an obscured path just
      // as for a verified-absent one (a dangling symlink at the archive path
      // surfaces as ENOENT). Only positive absence at that validated exact
      // path may mean "no claimant"; otherwise the reference stays required.
      else if (!await ownedTaskArchiveIsPositivelyAbsent(group.root, taskId)) {
        throw new Error("An evicted task archive could not be read and its absence is not verified.");
      }
    }
    return claimants;
  }

  /** Task ids this execution holds an archive handle for, whether or not the task is also inline. */
  handleIds(executionId: string): ReadonlySet<string> {
    const residency = this.residency.get(executionId);
    return new Set([...residency?.bound.keys() ?? [], ...residency?.legacy?.entries.keys() ?? []]);
  }

  /**
   * Move an archived task back inline. The archive-only representation is being
   * retired, so the aggregate must follow in the same synchronous step.
   */
  readmit(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): void {
    group.tasks.push(task);
    group.settledArchivedCount = Math.max(0, (group.settledArchivedCount ?? 0) - 1);
  }

  /**
   * Finding 15: retire every archive handle of a removed group, including
   * handles for tasks already evicted. A save still in flight keeps its tail.
   */
  forget(executionId: string): void {
    this.residency.delete(executionId);
  }

  /** Retire every execution's archive handles. */
  forgetAll(): void {
    this.residency.clear();
  }

  private residencyOf(executionId: string): ArchiveResidency {
    let residency = this.residency.get(executionId);
    if (!residency) {
      residency = { bound: new Map() };
      this.residency.set(executionId, residency);
    }
    return residency;
  }

  /**
   * The reuse handles one save may use, captured when it is serialized. Review
   * pass 4: only the group's bounded inline tasks are looked up.
   */
  private priorArchivesFor(group: BackgroundExecutionGroup): Map<string, PriorArchiveRecord> {
    const priorArchives = new Map<string, PriorArchiveRecord>();
    const bound = this.residency.get(group.executionId)?.bound;
    for (const task of group.tasks) {
      const handle = bound?.get(task.taskId);
      if (handle) priorArchives.set(task.taskId, handle);
    }
    return priorArchives;
  }

  /**
   * Finding 15 compaction, only after the durable write succeeded: settled
   * tasks evicted from the bounded inline window keep their independently
   * addressed, execution-bound archive files, their archive-reuse handles are
   * retired, and settledArchivedCount advances by the number of records
   * actually spliced out (a delta, so a concurrent re-admission decrement
   * between serialization and this tail can never be clobbered). Recovery wave
   * roots (and any research report under them) are deliberately kept: the
   * archived record retains its continuation bundle pointing into that root, so
   * exact-handle continuation must be able to rehydrate its checkpoint;
   * wave-root retirement stays with the explicit cleanup lifecycle. A failed
   * write leaves the inline record untouched, so the next save recomputes the
   * same eviction.
   */
  private evict(group: BackgroundExecutionGroup, { evictedTaskIds }: SerializedGroupSnapshot): void {
    if (evictedTaskIds.length === 0) return;
    let evictedNow = 0;
    for (const taskId of evictedTaskIds) {
      const index = group.tasks.findIndex((candidate) => candidate.taskId === taskId);
      if (index < 0) continue;
      // A continuation may have reactivated this task after serialization:
      // never splice a task that is no longer settled.
      if (!isArchivableTaskState(group.tasks[index]!.state)) continue;
      evictedNow += 1;
      group.tasks.splice(index, 1);
      this.residency.get(group.executionId)?.bound.delete(taskId);
    }
    group.settledArchivedCount = (group.settledArchivedCount ?? 0) + evictedNow;
  }
}

/**
 * Review pass 3: retire the legacy handle of every task the manifest now
 * durably holds inline — AFTER the durable write, so a crash between the index
 * and manifest renames leaves the old index still vouching for the (still
 * archive-only) task. The retirement only marks the index stale; the next save
 * rewrites it without the retired entries, and stale entries are harmless in
 * the meantime because legacy hashes never authenticate version-2 archives.
 */
function retireInlineMemberships(group: BackgroundExecutionGroup, legacy: LegacyMembership): void {
  for (const task of group.tasks) {
    if (legacy.entries.delete(task.taskId)) legacy.indexed = false;
  }
}
