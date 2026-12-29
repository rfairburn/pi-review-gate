import { isDeepStrictEqual } from "node:util";
import {
  cloneExternalAgentCatalog,
  cloneScheduledTaskCatalog,
  externalAgentSupportsExecution,
  externalAgentSupportsReview,
  normalizeConfig,
  resolvedExternalAgent,
  workerResourceSupportsResearch,
  type ActiveReviewerSelection,
  type ReviewGateConfig,
  type ScheduledTaskCatalog,
} from "../config";
import { isRecord } from "../record-guard";
import { setCatalogKey } from "./catalog-key";
import { guardExternalAgentReferenceBaseline, guardExternalAgentReferences } from "./external-agent-catalog";
import type { ReviewSettingsSelection } from "./persistence";

/**
 * The latest-disk catalog merges and post-validation reference checks of one
 * `persistReviewSettings` transaction. Every function is synchronous and works
 * on the raw record that transaction just read; reading, queueing, the
 * destination guard, and publication stay in `./persistence`.
 */

/**
 * Apply the staged external-worker operations to the latest on-disk catalog.
 * Must run before the staged selection fields replace the stored workers and
 * reviewers, which the reference guards compare. Returns the ids of on-disk
 * worker resources that select an external worker touched by an operation, for
 * {@link checkMergedReferences}.
 */
export function mergeExternalAgentOperations(
  parsed: Record<string, unknown>,
  selection: ReviewSettingsSelection,
): Set<string> {
  const latestAffectedPins = new Set<string>();
  if (!selection.externalAgentOperations?.length) return latestAffectedPins;
  let latest: ReviewGateConfig;
  try {
    // Validate the stored catalog, not owned scalar settings that this
    // transaction may be repairing. The complete candidate is validated
    // after the staged settings have been applied below.
    latest = normalizeConfig({ externalAgents: parsed.externalAgents });
    if (selection.externalAgentOperations.some((operation) => operation.baseline !== undefined)) {
      const execution = isRecord(parsed.execution) ? parsed.execution : undefined;
      const review = isRecord(parsed.review) ? parsed.review : undefined;
      const references = normalizeConfig({
        execution: execution && { workerResources: execution.workerResources, routes: execution.routes },
        review: review && { activeReviewers: review.activeReviewers, primaryReviewers: review.primaryReviewers, subtaskReviewers: review.subtaskReviewers },
      });
      latest.execution = references.execution;
      latest.review = references.review;
    }
  }
  catch { throw new Error("External worker settings changed or are invalid on disk. Reopen settings before saving."); }
  // Foreign schedules remain unvalidated, but their structured references
  // must still participate in optimistic cascade safety.
  latest.scheduledTasks = (isRecord(parsed.scheduledTasks) ? parsed.scheduledTasks : {}) as ScheduledTaskCatalog;
  // #536: the tool-protection auditor participates in the same reference
  // guard. The reference projection reads only the auditor identity, so the
  // raw stored block is carried here unvalidated purely for that
  // comparison; it is never read back, written, or normalized.
  latest.toolProtection = parsed.toolProtection as ReviewGateConfig["toolProtection"];
  // Include latest resource identities, not only the opening snapshot:
  // preserved foreign schedules may pin resources appended meanwhile.
  const touchedIds = new Set(selection.externalAgentOperations.flatMap((operation) => [operation.id, ...(operation.nextId ? [operation.nextId] : [])]));
  const storedResources = isRecord(parsed.execution) ? parsed.execution.workerResources : undefined;
  // The keyed object is the sole catalog shape. Any other stored shape
  // (including a removed legacy array) cannot be inspected for pins, so
  // the catalog transaction fails closed instead of overwriting it.
  if (storedResources !== undefined && !isRecord(storedResources)) {
    throw new Error("External worker settings changed or are invalid on disk. Reopen settings before saving.");
  }
  const resourceEntries = Object.entries(storedResources ?? {});
  for (const [resourceId, resource] of resourceEntries) {
    if (isRecord(resource) && isRecord(resource.selection) && resource.selection.source === "external" && typeof resource.selection.id === "string" && touchedIds.has(resource.selection.id.trim())) {
      latestAffectedPins.add(resourceId.trim());
    }
  }
  const merged = cloneExternalAgentCatalog(latest.externalAgents ?? {});
  const releasedIds = new Set(selection.externalAgentOperations.filter((operation) => operation.baseline !== undefined && operation.nextId !== operation.id).map((operation) => operation.id));
  const finalIds = new Set<string>();
  for (const operation of selection.externalAgentOperations) {
    if (operation.nextId !== undefined) {
      if (finalIds.has(operation.nextId)) throw new Error("External worker draft IDs collide. Reopen settings before saving.");
      finalIds.add(operation.nextId);
    }
    const exists = Object.hasOwn(merged, operation.id);
    if (operation.baseline !== undefined) {
      if (!exists || !isDeepStrictEqual(merged[operation.id], operation.baseline)) {
        throw new Error("An edited external worker changed or disappeared on disk. Reopen settings before saving.");
      }
      // Same-ID role/option edits also must not erase newly added
      // related resources or break their preserved foreign schedules.
      const referenceBaseline = selection.externalAgentReferenceBaselines?.[operation.id];
      if (referenceBaseline !== undefined) {
        // Issue #294: this operation was applied session-only in an
        // earlier menu session; guard against its captured pre-cascade
        // baseline, not this session's post-cascade opening snapshot.
        guardExternalAgentReferenceBaseline(referenceBaseline, latest, operation.id);
      } else {
        if (!selection.externalAgentOpening) throw new Error("Missing external worker opening baseline. Reopen settings.");
        guardExternalAgentReferences(selection.externalAgentOpening, latest, operation.id);
      }
    } else if (operation.nextId !== undefined && exists && !releasedIds.has(operation.id)) {
      // A creation at an ID released by a baseline-guarded pending rename
      // is safe: that rename's definition and reference checks above
      // already cover the original on-disk entry, and it releases the ID
      // in this same transaction (issue #294). Unrelated disk collisions
      // remain blocking.
      throw new Error("An external worker ID created in this menu already exists on disk. Reopen settings.");
    }
    if (operation.nextId !== undefined && operation.nextId !== operation.id && Object.hasOwn(merged, operation.nextId) && !releasedIds.has(operation.nextId)) {
      throw new Error("External worker rename destination already exists on disk. Reopen settings and choose a different ID.");
    }
  }
  // Release opening keys before installing final keys, so valid staged
  // rename chains/swaps cannot delete a newly installed definition.
  for (const operation of selection.externalAgentOperations) if (operation.baseline !== undefined) delete merged[operation.id];
  for (const operation of selection.externalAgentOperations) {
    if (operation.nextId !== undefined) setCatalogKey(merged, operation.nextId, operation.definition);
  }
  parsed.externalAgents = merged;
  return latestAffectedPins;
}

/** Add the external workers created in this menu to the latest catalog. */
export function mergeExternalAgentAdditions(
  parsed: Record<string, unknown>,
  selection: ReviewSettingsSelection,
): void {
  // Validate the latest keyed catalog, never the stale menu snapshot.
  // Existing definitions remain owned by disk; creation cannot overwrite
  // even an identical definition saved by another menu.
  if (selection.externalAgentAdditions && Object.keys(selection.externalAgentAdditions).length > 0) {
    const stored = normalizeConfig({ externalAgents: parsed.externalAgents }).externalAgents ?? {};
    const merged = cloneExternalAgentCatalog(stored);
    for (const [id, definition] of Object.entries(selection.externalAgentAdditions)) {
      if (Object.prototype.hasOwnProperty.call(stored, id)) {
        throw new Error("An external worker ID created in this menu already exists on disk. Reopen settings and create it with a different ID.");
      }
      setCatalogKey(merged, id, definition);
    }
    parsed.externalAgents = merged;
  }
}

/**
 * Leave only the staged schedules in `parsed` for the validation gate and
 * return the complete merged catalog, which the caller attaches after
 * {@link checkMergedReferences}. Returns undefined when no catalog was staged.
 */
export function mergeStagedScheduledTasks(
  parsed: Record<string, unknown>,
  selection: ReviewSettingsSelection,
): Record<string, unknown> | undefined {
  if (selection.scheduledTasks === undefined) return undefined;
  // Entries are the single canonical copy of each schedule (issue #26), so
  // omitted fields stay absent and no inherited global setting is copied
  // into any entry. The merge is write-granularity, not a second copy:
  // staged entries win per id, entries the caller staged and then removed
  // are deleted, and on-disk entries the caller never staged are kept so
  // an off or stale instance cannot erase another process's schedules.
  const staged = cloneScheduledTaskCatalog(selection.scheduledTasks);
  const stagedIds = new Set(Object.keys(staged));
  const deletions = new Set(
    (selection.scheduledTasksStagedFrom ?? []).filter((id) => !stagedIds.has(id)),
  );
  const stored = isRecord(parsed.scheduledTasks) ? parsed.scheduledTasks : {};
  // Issue #306: the scheduler records alreadyRun=true on disk at actual
  // execution start. A staged snapshot opened before that record must not
  // erase it on an unrelated Save — and a stale snapshot that still carries
  // true must not resurrect a flag another save explicitly cleared. For
  // every EXISTING entry the caller did not explicitly toggle, the latest
  // on-disk value wins in BOTH directions; newly created entries keep
  // their staged state. An explicit manual re-arm/disarm always persists.
  const alreadyRunEdited = new Set(selection.scheduledTasksAlreadyRunEdited ?? []);
  for (const id of Object.keys(staged)) {
    if (alreadyRunEdited.has(id)) continue;
    const storedEntry = isRecord(stored[id]) ? stored[id] : undefined;
    if (storedEntry === undefined) continue;
    const stagedEntry = staged[id];
    if (storedEntry.alreadyRun === true && stagedEntry?.alreadyRun !== true) {
      setCatalogKey(staged, id, { ...stagedEntry, alreadyRun: true });
    } else if (storedEntry.alreadyRun !== true && stagedEntry?.alreadyRun === true) {
      const cleared = { ...stagedEntry };
      delete cleared.alreadyRun;
      setCatalogKey(staged, id, cleared);
    }
  }
  const merged = mergeScheduledTaskEntries(stored, staged, deletions);
  // The validation gate below runs on exactly the entries this save owns:
  // a preserved on-disk entry this snapshot cannot resolve (hand-edited, or
  // pinned to a worker resource another process created) must never abort
  // an unrelated Save — it is attached back after validation, verbatim and
  // unvalidated, and stays on disk for the process that can resolve it.
  // The returned normalized config (and the in-memory replacement) carries
  // the staged catalog: this process sees another process's saved edits
  // only on its own reload, which matches the documented visibility rule.
  parsed.scheduledTasks = staged;
  return merged;
}

/**
 * Merge the staged scheduled-task entries over the on-disk catalog for one
 * save. This is write granularity, not a second canonical copy: staged entries
 * win per id, entries the caller staged and then removed are deleted, and
 * on-disk entries the caller never staged are kept verbatim (even if this
 * snapshot could not validate them) so an off or stale instance can never
 * erase another process's schedules. Prototype-safe for exotic ids.
 */
function mergeScheduledTaskEntries(
  stored: Record<string, unknown>,
  staged: Record<string, unknown>,
  deletions: ReadonlySet<string>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...stored };
  for (const id of deletions) delete merged[id];
  for (const [id, entry] of Object.entries(staged)) {
    // Own data property even for a key like "__proto__": the definition keeps
    // the merge prototype-safe for validated staged ids.
    setCatalogKey(merged, id, entry);
  }
  return merged;
}

/**
 * Recheck the saved references against the validated latest catalogs, before
 * the merged schedules are attached and the config is written.
 */
export function checkMergedReferences(
  selection: ReviewSettingsSelection,
  finalParsed: Record<string, unknown>,
  normalized: ReviewGateConfig,
  scheduledTasksResult: Record<string, unknown> | undefined,
  latestAffectedPins: ReadonlySet<string>,
): void {
  // Selection validation in the menu used its opening snapshot. Recheck
  // external references against the merged latest catalog before writing,
  // so concurrent removal/role changes cannot persist broken selections.
  const checkReviewers = (reviewers: readonly ActiveReviewerSelection[]): void => {
    for (const reviewer of reviewers) {
      if (reviewer.source !== "external") continue;
      const agent = resolvedExternalAgent(normalized, reviewer.id);
      if (!agent || !externalAgentSupportsReview(agent)) {
        throw new Error("A selected external reviewer no longer supports review on disk. Reopen settings and select an available reviewer.");
      }
    }
  };
  for (const resource of Object.values(selection.workerResources)) {
    if (resource.selection.source !== "external") continue;
    const agent = resolvedExternalAgent(normalized, resource.selection.id);
    if (!agent || !externalAgentSupportsExecution(agent)) {
      throw new Error("A selected external worker no longer supports execution on disk. Reopen settings and select an available worker.");
    }
  }
  for (const entry of selection.researchRoute ?? []) {
    const resource = selection.workerResources[entry.resourceId];
    if (!resource || !workerResourceSupportsResearch(normalized, resource.selection)) {
      throw new Error("A selected research worker is no longer research-capable on disk. Reopen settings and select a research-capable worker.");
    }
  }
  checkReviewers(selection.primaryReviewers);
  checkReviewers(selection.subtaskReviewers);
  for (const task of Object.values(selection.scheduledTasks ?? {})) {
    if ((task.destination ?? "subtask") !== "subtask") continue;
    if (task.review?.mode === "selected") checkReviewers(task.review.reviewers);
    // #576: a disabled entry never dispatches, so it may keep a pin that
    // no longer resolves or is no longer research-capable, matching config
    // loading and the settings menu. Missing `enabled` still means on.
    // The task-local reviewer check above stays active for disabled entries.
    if (task.enabled !== false && task.kind === "research" && task.workerResourceId !== undefined) {
      const resource = selection.workerResources[task.workerResourceId];
      if (!resource || !workerResourceSupportsResearch(normalized, resource.selection)) {
        throw new Error("A scheduled research worker is no longer research-capable on disk. Reopen settings and select a research-capable worker.");
      }
    }
  }
  // Restored foreign entries are not generally revalidated. Check only
  // structured references affected by this catalog transaction, including
  // dormant orchestrator-turn overrides, before the atomic write.
  const touchedIds = new Set((selection.externalAgentOperations ?? []).flatMap((operation) => [operation.id, ...(operation.nextId ? [operation.nextId] : [])]));
  const affectedPins = new Set([...latestAffectedPins, ...Object.entries(selection.externalAgentOpening?.execution?.workerResources ?? {}).filter(([, resource]) => resource.selection.source === "external" && touchedIds.has(resource.selection.id)).map(([id]) => id)]);
  const finalSchedules = scheduledTasksResult ?? finalParsed.scheduledTasks;
  if (isRecord(finalSchedules)) {
    for (const rawTask of Object.values(finalSchedules)) {
      if (!isRecord(rawTask)) continue;
      if (typeof rawTask.workerResourceId === "string" && affectedPins.has(rawTask.workerResourceId.trim()) && !Object.hasOwn(selection.workerResources, rawTask.workerResourceId.trim())) {
        throw new Error("A preserved schedule still pins a removed worker resource. Reopen settings before saving.");
      }
      if (isRecord(rawTask.review) && rawTask.review.mode === "selected" && Array.isArray(rawTask.review.reviewers)) {
        checkReviewers(rawTask.review.reviewers.filter((reviewer): reviewer is ActiveReviewerSelection => isRecord(reviewer) && reviewer.source === "external" && typeof reviewer.id === "string" && touchedIds.has(reviewer.id)));
      }
    }
  }
}
