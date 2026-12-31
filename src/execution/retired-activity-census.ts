/**
 * Read-only operation identity, ownership, and activity-intent evidence for
 * retired background activity censuses. The controller retains the live state
 * and reader seams; this module owns the durable reads and reconciliation.
 */
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isRecord } from "../record-guard";
import {
  RETIRED_ACTIVITY_CENSUS_DISCARDED,
  type RetiredOwnedActivityChannel,
  type RetiredOwnedActivityReconciliation,
  type RetiredOwnedActivityTokens,
} from "../session-host/owned-activity";
import {
  readGroup,
  readOwnedTaskArchive,
  type BackgroundExecutionGroup,
} from "./background-group-store";
import {
  operationOwnershipStatus,
  operationRecordPath,
  readOperationRecord,
  type OperationRecord,
  type ReattachmentBundle,
} from "./operation-record";
import {
  isActiveTaskState,
  isArchivableTaskState,
  isInPlaceKind,
  type BackgroundTaskRecord,
} from "./task-state";

export interface CensusOperationEvidence {
  status: "released" | "dead" | "live" | "uncertain";
}

interface RetiredCensusRoot {
  root: string;
  executionId?: string;
  sessionCwd?: string;
  invalid?: boolean;
}

export interface RetiredExecutionCensusInventory {
  /** Complete root/reference union retained before any controller map is lost. */
  roots: Map<string, RetiredCensusRoot>;
  bundles: Map<string, ReattachmentBundle>;
  waveRoots: Set<string>;
  unresolvedTaskIds: Set<string>;
  /** An admission with no stable task/root identity was in flight at detach. */
  unresolvedAll: boolean;
  initialized: boolean;
  authoritative: boolean;
  ownershipComplete: boolean;
  intentComplete: boolean;
  /** Only a completed detach may seal the retained inventory for recovery. */
  detachComplete: boolean;
  /** Any post-detach admission/state/token mutation invalidates this revision. */
  detachedRevision: number | undefined;
  revision: number;
}

interface CensusTaskOwner {
  group: BackgroundExecutionGroup;
  task?: BackgroundTaskRecord;
  archived?: boolean;
  archiveIntegritySha256?: string;
}

/** Narrow live controller capabilities used by the read-only census. */
interface RetiredActivityCensusLive {
  retiredCensus(): RetiredExecutionCensusInventory | undefined;
  censusRevision(): number;
  detaching(): number;
  sessionCwdOf(group: BackgroundExecutionGroup): string;
  readCensusOperation(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    associationRevision?: number,
  ): Promise<CensusOperationEvidence>;
}

function validCensusTimestamp(value: unknown): boolean {
  return typeof value === "string"
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function validRetiredOperationOwner(value: unknown): value is NonNullable<OperationRecord["owner"]> {
  if (!isRecord(value)) return false;
  const owner: Record<string, any> = value;
  if (owner.version !== 1
    || typeof owner.instanceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner.instanceId)
    || !Number.isSafeInteger(owner.hostPid) || owner.hostPid <= 0
    || !validCensusTimestamp(owner.acquiredAt)
    || !validCensusTimestamp(owner.heartbeatAt)
    || (owner.status !== "active" && owner.status !== "released")) return false;
  if (owner.status === "released") {
    if (!validCensusTimestamp(owner.releasedAt)) return false;
  } else if (owner.releasedAt !== undefined) {
    return false;
  }

  const hasChildEvidence = owner.childPid !== undefined
    || owner.childProcessGroupId !== undefined
    || owner.childLifecycleId !== undefined
    || owner.childStartedAt !== undefined
    || owner.childExitedAt !== undefined;
  if (hasChildEvidence) {
    if (!Number.isSafeInteger(owner.childPid) || owner.childPid <= 0
      || typeof owner.childLifecycleId !== "string" || owner.childLifecycleId.length === 0
      || !validCensusTimestamp(owner.childStartedAt)
      || (owner.childProcessGroupId !== undefined
        && (!Number.isSafeInteger(owner.childProcessGroupId) || owner.childProcessGroupId <= 0))
      || (owner.childExitedAt !== undefined && !validCensusTimestamp(owner.childExitedAt))) return false;
  }
  return true;
}

/** Read-only operation identity/liveness evidence for one exact task. */
export async function readRetiredCensusOperation(
  group: BackgroundExecutionGroup,
  task: BackgroundTaskRecord,
  associationRevision?: number,
): Promise<CensusOperationEvidence> {
  const expectedWaveRoot = task.waveRoot ?? task.bundle?.waveRoot;
  let artifactDir: string;
  if (expectedWaveRoot) {
    const waveRoot = await realpath(resolve(expectedWaveRoot));
    if (task.waveRoot && await realpath(resolve(task.waveRoot)) !== waveRoot) {
      throw new Error("Task wave root changed during census.");
    }
    if (task.bundle && await realpath(resolve(task.bundle.waveRoot)) !== waveRoot) {
      throw new Error("Task bundle wave root does not match its retained task.");
    }
    artifactDir = join(waveRoot, "artifacts", task.taskId);
  } else if (isInPlaceKind(group.kind)) {
    artifactDir = join(group.root, "artifacts", task.taskId);
  } else {
    throw new Error("Started task has no exact operation root.");
  }
  const resolvedArtifactDir = await realpath(artifactDir);
  if (resolvedArtifactDir !== resolve(artifactDir)) throw new Error("Operation artifact directory is redirected.");
  const expectedRecordPath = operationRecordPath(resolvedArtifactDir);
  if (task.inplaceResult?.operationRecord
    && resolve(task.inplaceResult.operationRecord) !== resolve(expectedRecordPath)) {
    throw new Error("In-place operation record is outside its exact task artifact directory.");
  }
  const operation = await readOperationRecord(expectedRecordPath);
  if (operation.taskId !== task.taskId
    || operation.operationId !== `${operation.waveId}/${task.taskId}`
    || await realpath(operation.artifactDir) !== resolvedArtifactDir) {
    throw new Error("Operation record identity does not match the retained task.");
  }
  if (task.bundle && (!Number.isSafeInteger(task.bundle.expectedRevision)
    || task.bundle.expectedRevision < 0
    || operation.operationId !== task.bundle.operationId
    || operation.waveId !== task.bundle.waveId
    || operation.revision < task.bundle.expectedRevision)) {
    throw new Error("Operation record does not match the retained recovery bundle.");
  }
  if (associationRevision !== undefined && operation.revision < associationRevision) {
    throw new Error("Operation record predates a retained association revision.");
  }
  if (!Number.isSafeInteger(operation.revision) || operation.revision < 0
    || !validRetiredOperationOwner(operation.owner)) {
    throw new Error("Operation revision or owner lease evidence is incomplete or malformed.");
  }
  return { status: operationOwnershipStatus(operation).status };
}

/**
 * Pure ownership predicate for one task (shared with focused synthetic tests).
 * A task still owns unsettled background work when it is queued/active, when a
 * live executor runtime or force-merge exists, or when it is non-archivable and
 * shows any evidence that it was started: a durable continuation bundle, a wave
 * root, an in-place operation record, or a non-zero lifecycle generation. A
 * missing continuation bundle is NOT proof of writer settlement (in-place
 * settlement clears it, and wave recovery can fail before it is assigned), so
 * started work is retained until an authoritative archivable outcome exists.
 * Undispatched tasks (generation 0, no anchors) release normally.
 */
export function taskOwnsUnsettledWork(
  task: {
    state: BackgroundTaskRecord["state"];
    generation?: number;
    waveRoot?: string;
    bundle?: { operationId?: string } | undefined;
    inplaceResult?: { operationRecord?: string } | undefined;
  },
  hasRuntime: boolean,
  hasForceMerge: boolean,
): boolean {
  if (isActiveTaskState(task.state)) return true;
  if (hasRuntime) return true;
  if (hasForceMerge) return true;
  return !isArchivableTaskState(task.state) && Boolean(
    task.bundle?.operationId
    || task.waveRoot
    || task.inplaceResult?.operationRecord
    || (task.generation ?? 0) > 0,
  );
}

/**
 * Exact old-controller census. It only reads validated manifests, archives,
 * and operation ownership metadata; no restore/adoption/save/pump/notify or
 * task-state transition is reachable from this path.
 *
 * The two channels are INDEPENDENT. Ownership is the full historical census
 * union and stays exactly as conservative as before: a historical roster that
 * was never authoritative, an unreadable historical root, an unmatched bundle,
 * or an unresolved admission keeps cleanup ownership unknown. The retired
 * ACTIVITY-INTENT channel is a channel-specific view over the same sealed
 * retained inventory (same validators, no second inventory and no stored
 * mirror): it is computed from this exact owner's LOCALLY established runtime
 * evidence and unresolved lifecycle guards only, so historical ownership
 * incompleteness can neither poison nor block it. `mode: "intent"` is the
 * forced current-source query: unavailable historical ownership IO cannot
 * delay the actual current activity answer.
 */
export async function reconcileRetiredActivity(
  live: RetiredActivityCensusLive,
  retained: RetiredOwnedActivityTokens,
  mode: "both" | "intent" = "both",
): Promise<RetiredOwnedActivityReconciliation> {
  const inventory = live.retiredCensus();
  if (!inventory || live.detaching() > 0 || !inventory.detachComplete
    || inventory.detachedRevision !== live.censusRevision()) return {};
  // Snapshot the exact sealed generation BEFORE the first await. The intent
  // census is asynchronous, so a late post-detach admission/state mutation
  // (for example a start admission that bumped the controller revision but has
  // not acquired its token yet) must invalidate this whole read — including
  // the intent-only and non-authoritative early returns. A stale read can
  // therefore never publish a false zero. The same original snapshot fences
  // the ownership census below; it is never re-based after an await.
  const generation = live.censusRevision();
  const inventoryRevision = inventory.revision;
  const sealed = (): boolean => live.censusRevision() === generation
    && live.detaching() === 0
    && inventory.detachComplete
    && inventory.detachedRevision === generation
    && inventory.revision === inventoryRevision
    && live.retiredCensus() === inventory;
  // A legacy pre-intent incarnation has no activity history to prove; it stays
  // unknown and only its ownership channel is censused.
  const intent = retained.intent === undefined
    ? undefined
    : await runRetiredIntentCensus(live, inventory, retained.intent);
  if (intent === RETIRED_ACTIVITY_CENSUS_DISCARDED || !sealed()) {
    return RETIRED_ACTIVITY_CENSUS_DISCARDED;
  }
  if (mode === "intent" || !inventory.authoritative) {
    // Missing historical completeness is an ownership-only failure. The
    // independent intent channel still answers when the exact owner proves it.
    return intent === undefined ? {} : {
      // The registry may wait for other retired owners before consuming this
      // result; revalidate the exact seal when the channel is read so a late
      // post-detach admission can never turn this proof into a stale zero.
      get intent() {
        return sealed() ? intent : { complete: false as const };
      },
    };
  }
  let ownershipComplete = inventory.ownershipComplete;
  const ownershipTokens = new Set(retained.ownership);
  const releasedOwnership = new Set<string>();
  const rowsByTaskId = new Map<string, CensusTaskOwner[]>();
  const associationRevisions = new Map<string, number>();

  const addRow = (taskId: string, row: CensusTaskOwner): void => {
    const rows = rowsByTaskId.get(taskId) ?? [];
    rows.push(row);
    rowsByTaskId.set(taskId, rows);
  };
  for (const expected of inventory.roots.values()) {
    try {
      if (expected.invalid || !expected.sessionCwd) throw new Error("Retained execution root has ambiguous identity.");
      const restored = await readGroup(expected.root);
      const group = restored.group;
      if (resolve(group.root) !== resolve(expected.root)
        || (expected.executionId && expected.executionId !== group.executionId)
        || resolve(live.sessionCwdOf(group)) !== resolve(expected.sessionCwd)) {
        throw new Error("Retained execution root identity changed.");
      }
      const inlineIds = new Set(group.tasks.map((task) => task.taskId));
      for (const task of group.tasks) addRow(task.taskId, { group, task });
      for (const [taskId, archive] of restored.legacyArchives) {
        if (!inlineIds.has(taskId)) addRow(taskId, {
          group,
          archived: true,
          archiveIntegritySha256: archive.archiveIntegritySha256,
        });
      }
    } catch {
      ownershipComplete = false;
    }
  }

  const duplicateIdentity = [...rowsByTaskId.values()].some((rows) => rows.length !== 1);
  if (duplicateIdentity) {
    // Task ids are source tokens; duplicate logical records cannot be
    // collapsed into a Set without losing an owned unit.
    ownershipComplete = false;
  }

  const loadRow = async (taskId: string, row: CensusTaskOwner): Promise<BackgroundTaskRecord> => {
    if (row.task) return row.task;
    const task = await readOwnedTaskArchive(row.group.root, taskId, {
      executionId: row.group.executionId,
      archiveIntegritySha256: row.archiveIntegritySha256,
    });
    if (!task) throw new Error("Authenticated retained task archive is missing.");
    row.task = task;
    return task;
  };

  for (const bundle of inventory.bundles.values()) {
    try {
      const rows = rowsByTaskId.get(bundle.taskId);
      if (!rows || rows.length !== 1) throw new Error("Recovery bundle has no unique retained task.");
      const task = await loadRow(bundle.taskId, rows[0]!);
      if (!Number.isSafeInteger(bundle.expectedRevision) || bundle.expectedRevision < 0) {
        throw new Error("Recovery bundle revision is invalid.");
      }
      associationRevisions.set(bundle.taskId, Math.max(associationRevisions.get(bundle.taskId) ?? 0, bundle.expectedRevision));
      if (!task.bundle
        || task.bundle.taskId !== bundle.taskId
        || task.bundle.operationId !== bundle.operationId
        || task.bundle.waveId !== bundle.waveId
        || resolve(task.bundle.waveRoot) !== resolve(bundle.waveRoot)) {
        throw new Error("Recovery bundle does not match its exact retained task.");
      }
    } catch {
      ownershipComplete = false;
    }
  }
  for (const waveRoot of inventory.waveRoots) {
    let matched = false;
    for (const rows of rowsByTaskId.values()) {
      if (rows.length !== 1) continue;
      const row = rows[0]!;
      if (row.task?.waveRoot && resolve(row.task.waveRoot) === resolve(waveRoot)) matched = true;
      if (row.task?.bundle?.waveRoot && resolve(row.task.bundle.waveRoot) === resolve(waveRoot)) matched = true;
    }
    if (!matched) {
      ownershipComplete = false;
    }
  }

  // Each retained ownership token must resolve to exactly one inline task or
  // an authenticated archive; otherwise it remains positive and unknown. The
  // independent intent channel validates its own retained tokens.
  for (const token of retained.ownership) {
    const rows = rowsByTaskId.get(token);
    if (!rows || rows.length !== 1) {
      ownershipComplete = false;
      continue;
    }
    if (!rows[0]!.task) {
      try {
        await loadRow(token, rows[0]!);
      } catch {
        ownershipComplete = false;
      }
    }
  }

  for (const [taskId, rows] of rowsByTaskId) {
    if (rows.length !== 1) continue;
    const row = rows[0]!;
    let task: BackgroundTaskRecord;
    try {
      task = await loadRow(taskId, row);
    } catch {
      ownershipComplete = false;
      continue;
    }
    if (task.taskId !== taskId) {
      ownershipComplete = false;
      continue;
    }
    if (inventory.unresolvedAll || inventory.unresolvedTaskIds.has(taskId)) {
      ownershipComplete = false;
      continue;
    }
    let operationStatus: CensusOperationEvidence["status"] | undefined;
    const needsOperation = Boolean(task.bundle || task.waveRoot || task.inplaceResult?.operationRecord || (task.generation ?? 0) > 0);
    if (needsOperation) {
      try {
        operationStatus = (await live.readCensusOperation(row.group, task, associationRevisions.get(taskId))).status;
      } catch {
        ownershipComplete = false;
        continue;
      }
      if (operationStatus === "uncertain") {
        ownershipComplete = false;
        continue;
      }
    }
    if (isArchivableTaskState(task.state)) {
      if (operationStatus === "live") {
        ownershipComplete = false;
        continue;
      }
      if (ownershipTokens.delete(taskId)) releasedOwnership.add(taskId);
      continue;
    }

    if (taskOwnsUnsettledWork(task, false, false)) ownershipTokens.add(taskId);
    else if (ownershipTokens.delete(taskId)) releasedOwnership.add(taskId);
  }

  if (live.censusRevision() !== generation || inventory.revision !== inventoryRevision
    || live.retiredCensus() !== inventory) return RETIRED_ACTIVITY_CENSUS_DISCARDED;

  const ownership = ownershipComplete
    ? { complete: true as const, tokens: [...ownershipTokens], released: [...releasedOwnership] }
    : { complete: false as const };
  return {
    ownership,
    // Normal retired reconciliation can stay pending on another owner's read
    // after this census finished; the channel is revalidated against the
    // exact seal when the registry consumes it (ownership is unchanged).
    get intent() {
      if (intent === undefined) return undefined;
      return sealed() ? intent : { complete: false as const };
    },
  };
}

/**
 * Channel-specific CURRENT-runtime intent view over the sealed retained
 * inventory. Only this exact old owner's locally established evidence is
 * consulted: roots it established an execution identity for (its own groups
 * and active-task index), the unresolved runtime/force-merge/continuation/
 * admission guards it sealed with, and the durable task/operation records of
 * those local roots. Historical-only references (claimed roots without a
 * local identity, foreign bundles/wave roots, settled archives) are cleanup
 * ownership evidence and are never replayed as current activity, so a sealed
 * owner with no actual work proves a truthful zero even when the historical
 * roster was uninitialized, non-authoritative, or unreadable.
 *
 * A local root that cannot be authenticated, a local task whose operation
 * liveness cannot be established, an unresolved runtime/force-merge owner, or
 * an admission without stable identity keeps the channel incomplete
 * (unknown, never zero). Retained positive tokens must be re-proved by this
 * same local evidence or released by its own settled record; an unaccounted
 * retained token also stays unknown. A recovery/adoption that is still in
 * flight when the detach seals cannot add a new retained local root (its own
 * detach/epoch guard refuses it), and one that completes after the seal
 * invalidates this census through the retained generation fence; an admitted
 * task is visible in the durable record of its already-retained local root.
 */
async function runRetiredIntentCensus(
  live: RetiredActivityCensusLive,
  inventory: RetiredExecutionCensusInventory,
  retainedIntent: readonly string[],
): Promise<RetiredOwnedActivityChannel | typeof RETIRED_ACTIVITY_CENSUS_DISCARDED> {
  if (inventory.unresolvedAll || inventory.unresolvedTaskIds.size > 0) return { complete: false };
  const generation = live.censusRevision();
  const inventoryRevision = inventory.revision;
  let complete = true;
  const rowsByTaskId = new Map<string, CensusTaskOwner>();
  const associationRevisions = new Map<string, number>();
  const executionIds = new Set<string>();
  for (const expected of inventory.roots.values()) {
    // A root without a locally established execution identity is historical
    // ownership evidence only: it can neither prove nor poison activity.
    if (expected.executionId === undefined) continue;
    try {
      if (expected.invalid || expected.sessionCwd === undefined) {
        throw new Error("Retained local execution root has ambiguous identity.");
      }
      const { group } = await readGroup(expected.root);
      if (resolve(group.root) !== resolve(expected.root)
        || group.executionId !== expected.executionId
        || resolve(live.sessionCwdOf(group)) !== resolve(expected.sessionCwd)
        || executionIds.has(group.executionId)) {
        throw new Error("Retained local execution root identity changed.");
      }
      executionIds.add(group.executionId);
      // Inline members only: evicted archives are settled handles and cannot
      // be current activity.
      for (const task of group.tasks) {
        if (rowsByTaskId.has(task.taskId)) throw new Error("Retained local task identity is duplicated.");
        rowsByTaskId.set(task.taskId, { group, task });
      }
    } catch {
      complete = false;
    }
  }
  // A locally owned recovery bundle is exact old-owner evidence for its
  // task's operation revision; historical bundles are cleanup-only.
  for (const bundle of inventory.bundles.values()) {
    const row = rowsByTaskId.get(bundle.taskId);
    if (!row?.task) continue;
    try {
      if (!Number.isSafeInteger(bundle.expectedRevision) || bundle.expectedRevision < 0) {
        throw new Error("Recovery bundle revision is invalid.");
      }
      associationRevisions.set(bundle.taskId, Math.max(associationRevisions.get(bundle.taskId) ?? 0, bundle.expectedRevision));
      if (!row.task.bundle
        || row.task.bundle.taskId !== bundle.taskId
        || row.task.bundle.operationId !== bundle.operationId
        || row.task.bundle.waveId !== bundle.waveId
        || resolve(row.task.bundle.waveRoot) !== resolve(bundle.waveRoot)) {
        throw new Error("Recovery bundle does not match its exact retained task.");
      }
    } catch {
      complete = false;
    }
  }
  const tokens = new Set<string>();
  for (const [taskId, row] of rowsByTaskId) {
    const task = row.task;
    if (!task || task.taskId !== taskId) {
      complete = false;
      continue;
    }
    let operationStatus: CensusOperationEvidence["status"] | undefined;
    const needsOperation = Boolean(task.bundle || task.waveRoot || task.inplaceResult?.operationRecord || (task.generation ?? 0) > 0);
    if (needsOperation) {
      try {
        operationStatus = (await live.readCensusOperation(row.group, task, associationRevisions.get(taskId))).status;
      } catch {
        complete = false;
        continue;
      }
      if (operationStatus === "uncertain") {
        complete = false;
        continue;
      }
    }
    if (isArchivableTaskState(task.state)) {
      // A live writer on a settled record keeps activity unknown; a released
      // or dead one is a proven stop.
      if (operationStatus === "live") complete = false;
      continue;
    }
    if (task.state === "queued" && operationStatus !== "live" && operationStatus !== "uncertain") {
      tokens.add(taskId); // queued logical work is intent, not a resumed process
      continue;
    }
    if (!isActiveTaskState(task.state)
      && (!needsOperation || operationStatus === "released" || operationStatus === "dead")) continue;
    // Durable active state alone is not runtime evidence, and a retained live
    // owner is not proof of a stop: unknown, never zero.
    complete = false;
  }
  const released = new Set<string>();
  for (const prior of retainedIntent) {
    if (tokens.has(prior)) continue;
    if (!rowsByTaskId.has(prior)) {
      // An unaccounted retained positive cannot be cleared by local emptiness.
      complete = false;
      continue;
    }
    // An inconsistent local row already made this channel incomplete above,
    // so a released proof is only ever published for a proven local record.
    released.add(prior);
  }

  if (live.censusRevision() !== generation || inventory.revision !== inventoryRevision
    || live.retiredCensus() !== inventory) return RETIRED_ACTIVITY_CENSUS_DISCARDED;
  return complete
    ? { complete: true, tokens: [...tokens], released: [...released] }
    : { complete: false };
}
