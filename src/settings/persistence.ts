import { randomUUID } from "node:crypto";
import type { ExternalAgentOperation, ExternalAgentReferenceBaseline } from "./external-agent-catalog";
import { open, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  cloneScheduledTaskCatalog,
  cloneExternalAgentCatalog,
  type ExternalAgentCatalog,
  cloneWorkerCatalog,
  normalizeConfig,
  type ActiveReviewerSelection,
  type BrowserInteractionApproval,
  type ScheduledTaskCatalog,
  type WebBrowserPermissions,
  type WorkerResourceCatalog,
  type YouShouldKnowConfig,
  type WorkerRouteEntry,
  type ExecutionRetryPolicy,
  type OperatingMode,
  type RetainBundles,
  type ReviewGateConfig,
  type ReviewEvidenceConfig,
  type ReviewGateToolsConfig,
  type SubtaskNotificationMode,
} from "../config";
import { isRecord } from "../record-guard";
import {
  checkMergedReferences,
  mergeExternalAgentAdditions,
  mergeExternalAgentOperations,
  mergeStagedScheduledTasks,
} from "./persisted-merge";
import { toolProtectionStagedWriteNeeded } from "./tool-protection";
import type { ToolProtectionConfig } from "../tool-protection/config";

export interface ReviewSettingsSelection {
  /** New definitions only; merged into the latest disk catalog at Save. */
  externalAgentAdditions?: ExternalAgentCatalog;
  externalAgentOperations?: ExternalAgentOperation[];
  externalAgentOpening?: ReviewGateConfig;
  /**
   * Pre-cascade reference baselines for session-only applied external-agent
   * operations (issue #294), keyed by the operation's original id. Save runs
   * the optimistic reference guard against these captured projections instead
   * of this session's opening snapshot, which is post-cascade for seeded
   * operations and would conflict with unchanged on-disk references.
   */
  externalAgentReferenceBaselines?: Record<string, ExternalAgentReferenceBaseline>;
  operatingMode: OperatingMode;
  /** Direct operating-mode cycle hotkey (issue #20). */
  modeCycleShortcut: string;
  /** Canonical keyed worker catalog; always persisted as an object. */
  workerResources: WorkerResourceCatalog;
  executeRoute?: WorkerRouteEntry[];
  researchRoute?: WorkerRouteEntry[];
  /** Automatic review of the primary assistant's own changes (Execute + Orchestrate). */
  primaryReviewers: ActiveReviewerSelection[];
  /** Automatic review of subtask results before ordinary accepted landing. */
  subtaskReviewers: ActiveReviewerSelection[];
  /** Automatic primary review on; manual review commands are unaffected. */
  primaryEnabled: boolean;
  /** Automatic subtask review on. */
  subtaskEnabled: boolean;
  /** Automatic review of a hosted native Claude Code row's own top-level changes; independent of `primaryEnabled`. */
  primaryClaudeCodeEnabled: boolean;
  /** Automatic review of a hosted native Codex row's own top-level changes; independent of `primaryEnabled`. */
  primaryCodexEnabled: boolean;
  /** Landed-change re-review choice; inactive while the parent provider's automatic primary review is off. */
  reviewLandedChanges: boolean;
  /** Canonical review.evidence methods, independent of review enablement. */
  evidence?: ReviewEvidenceConfig;
  reviewerTimeoutMs: number;
  executorTimeoutMs: number;
  maxCorrectionCycles: number;
  implementationGuidanceAfterCorrectionAttempts: number;
  retainBundles: RetainBundles;
  /**
   * Age after which completed non-recovery wave artifact roots are collected;
   * `0` disables age-based collection. The existing canonical field, exposed
   * under Retention (issue #729); a caller that never stages it leaves an
   * existing stored value untouched.
   */
  waveArtifactTtlMs?: number;
  /** Opt-in deletion of the native Pi sessions this extension spawned. */
  deleteSpawnedPiSessionsOnCleanup?: boolean;
  maxWorkers: number;
  retryPolicy: ExecutionRetryPolicy;
  subtaskNotifications: SubtaskNotificationMode;
  deferredPiTools?: boolean;
  /** Worker advisory messages default on; an omitted staged value preserves an existing choice. */
  workerMessages?: boolean;
  /** #673: a caller that never stages it leaves an existing stored value untouched. */
  subtaskModelSelection?: boolean;
  subtasksViewExpanded: boolean;
  /**
   * #229: show the redundant owning-task ID prefix on subtask activity lines.
   * Defaults off; only the settings menu stages it, so a caller that never
   * stages it leaves an existing stored value untouched.
   */
  showSubtaskTaskIds?: boolean;
  /** Complete scheduled-task catalog (issue #26); persisted as a whole. */
  scheduledTasks?: ScheduledTaskCatalog;
  /**
   * Entry ids the caller staged the catalog from (the ids visible when the
   * settings menu opened). Save uses it to tell the caller's own deletions
   * apart from entries another process appended after the staging point: ids
   * staged-then-removed are deleted, while ids present on disk but never seen
   * by the caller survive the save (issue #26: an off instance's Save must
   * never erase schedule entries it never knew about).
   */
  scheduledTasksStagedFrom?: string[];
  /**
   * Entry ids whose already-run state the caller EXPLICITLY toggled in its
   * staged session (issue #306). For every other entry, Save preserves the
   * latest on-disk alreadyRun instead of the staged snapshot's value, so a
   * stale or unrelated settings Save can never erase an alreadyRun the
   * scheduler recorded after the menu opened. An explicit toggle always wins.
   */
  scheduledTasksAlreadyRunEdited?: string[];
  webMaxDownloadBytes?: number;
  browserInteractionApproval?: BrowserInteractionApproval;
  browserIdleExpiryMinutes?: number;
  /** Retained-unsaved-download cap per browser session; 0 disables count-based eviction. */
  browserDownloadRetention?: number;
  /** Interactive browser window visibility; applied to a live browser on save. */
  browserVisible?: boolean;
  /** Complete a-la-carte browser permission object (issue #27); persisted as a whole. */
  webBrowserPermissions?: WebBrowserPermissions;
  /**
   * Complete shared acquisition URL blocklist (issue #620), persisted as a
   * whole: one list applied identically by WebFetch and BrowserExtract, so no
   * per-tool copy is stored.
   */
  webUrlBlocklist?: string[];
  /** Independent YouShouldKnow availability and completion-guidance toggles. */
  youShouldKnow?: YouShouldKnowConfig;
  /**
   * Complete exact-name tool deny configuration (issue #434), persisted as a
   * whole: top-level denials apply to the primary agent, executor denials apply
   * to newly captured executors, and the two lists are independent.
   */
  tools?: ReviewGateToolsConfig;
  /**
   * The complete `toolProtection` block (#536), owned field by
   * field so any unrelated key a user placed inside the block survives a Save
   * verbatim. An unchanged block (or an unchanged default over no block) is
   * never written, so saving never invents a protection block an older record
   * never had; any real difference — including turning an enabled stored block
   * back to Off — is always written, because silently keeping protection
   * enabled after the user turned it Off would be the worse failure.
   */
  toolProtection?: ToolProtectionConfig;
}

const configUpdateTails = new Map<string, Promise<void>>();

/**
 * Optional synchronous destination-publication guard for ONE config write
 * (issue #716). A destination that accepts the write from an editor whose
 * eligibility can be withdrawn — the remote-settings opt-in, the peer's
 * authenticated connection, or the live binding delivering the frame —
 * supplies it so publication stops when that authority is gone.
 *
 * The signature is exactly `() => boolean`: no arguments, synchronous, called
 * afresh at every checkpoint. It is a recheck, never a lease — the guard must
 * read CURRENT state on every call, and a cached or one-shot result is not a
 * substitute. Returning `false`, or throwing, refuses the write: no staged
 * settings are published. An absent guard keeps the existing local write
 * behavior exactly.
 */
export type ConfigWriteStillAuthorized = () => boolean;

/**
 * Thrown when a {@link ConfigWriteStillAuthorized} guard refuses a config
 * write (issue #716). This is a deliberate refusal BEFORE publication: no
 * rename succeeded, so a caller must not report it as a filesystem fault —
 * in particular not as the post-rename fault where the atomic write rejects
 * after the new bytes are already committed. The caller's own prepared assets
 * are unreferenced by any publication and must be rolled back, not kept "in
 * case" the config references them.
 */
export class ConfigWriteNotAuthorizedError extends Error {
  constructor(message = "Config write is no longer authorized for this destination", options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigWriteNotAuthorizedError";
  }
}

/**
 * Run one optional destination guard, failing closed (issue #716). An absent
 * guard is a no-op, so existing local callers keep their exact behavior;
 * `false` refuses; and a guard fault is refused too, with the fault retained
 * as the refusal's `cause`, instead of escaping as an ordinary write failure.
 */
export function assertConfigWriteStillAuthorized(
  stillAuthorized: ConfigWriteStillAuthorized | undefined,
): void {
  if (stillAuthorized === undefined) return;
  let authorized: boolean;
  try {
    authorized = stillAuthorized();
  } catch (error) {
    throw new ConfigWriteNotAuthorizedError(undefined, { cause: error });
  }
  if (!authorized) throw new ConfigWriteNotAuthorizedError();
}

/** Post-validation finalization hook for one config update. */
export interface UpdateReviewGateConfigOptions {
  /**
   * Optional synchronous destination-publication guard (issue #716), re-read
   * after this update has waited for its per-config predecessors and again
   * immediately before every attempt at the publishing rename. A refusal
   * (false or throw) is reported as {@link ConfigWriteNotAuthorizedError},
   * leaves the previous config bytes untouched, and removes only this update's
   * own staged temp.
   */
  stillAuthorized?: ConfigWriteStillAuthorized;
  /**
   * Invoked after the strict validation gate and catalog canonicalization but
   * before the atomic write, for saves that must persist raw content the gate
   * must not re-validate (issue #26: foreign schedule entries this save does
   * not own are preserved verbatim rather than validated).
   */
  afterValidate?: (parsed: Record<string, unknown>, normalized: ReviewGateConfig) => void;
}

function applyStagedWebFields(parsed: Record<string, unknown>, selection: ReviewSettingsSelection): void {
  if (selection.webMaxDownloadBytes !== undefined || selection.browserInteractionApproval !== undefined || selection.browserIdleExpiryMinutes !== undefined || selection.browserDownloadRetention !== undefined || selection.browserVisible !== undefined || selection.webBrowserPermissions !== undefined || selection.webUrlBlocklist !== undefined) {
    const web = isRecord(parsed.web) ? { ...parsed.web } : {};
    if (selection.webMaxDownloadBytes !== undefined) {
      const fetch = isRecord(web.fetch) ? { ...web.fetch } : {};
      fetch.maxDownloadBytes = selection.webMaxDownloadBytes;
      web.fetch = fetch;
    }
    if (selection.browserInteractionApproval !== undefined) {
      web.browserInteractionApproval = selection.browserInteractionApproval;
    }
    if (selection.browserIdleExpiryMinutes !== undefined) {
      web.browserIdleExpiryMinutes = selection.browserIdleExpiryMinutes;
    }
    if (selection.browserDownloadRetention !== undefined) {
      web.browserDownloadRetention = selection.browserDownloadRetention;
    }
    if (selection.browserVisible !== undefined) {
      web.browserVisible = selection.browserVisible;
    }
    if (selection.webBrowserPermissions !== undefined) {
      // Persist the complete object: YOLO is a master override that preserves
      // the individual values beneath it, so no field is dropped or invented.
      // Strict validation runs in normalizeConfig before the atomic write.
      web.browserPermissions = { ...selection.webBrowserPermissions };
    }
    if (selection.webUrlBlocklist !== undefined) {
      // The complete list is written, including an empty one, so clearing the
      // blocklist in settings actually clears it on disk. normalizeConfig
      // validates every entry before the atomic write.
      web.urlBlocklist = [...selection.webUrlBlocklist];
    }
    parsed.web = web;
  }
}

/**
 * The canonical staged-selection field assembly (issue #294): applies the
 * staged scalar and section selections to a raw config record. Shared by
 * Save (over the latest disk record) and the session-only Escape apply (over
 * the live config), so both paths stage identical fields through one code
 * path. Catalog-level merges — the external-agent cascade and the
 * scheduled-task foreign-entry preservation — stay at their respective
 * boundaries; this function never reads or writes the disk.
 */
function applyStagedSelectionFields(parsed: Record<string, unknown>, selection: ReviewSettingsSelection): void {
  const execution = isRecord(parsed.execution) ? { ...parsed.execution } : {};
  // Both catalogs persist in canonical keyed-object form; routes persist
  // exactly as selected. Missing or empty routes stay empty — the catalog
  // never infers role priorities.
  execution.workerResources = cloneWorkerCatalog(selection.workerResources);
  execution.routes = {
    execute: (selection.executeRoute ?? []).map((entry) => ({ ...entry })),
    research: (selection.researchRoute ?? []).map((entry) => ({ ...entry })),
  };
  execution.maxWorkers = selection.maxWorkers;
  execution.retryPolicy = { ...selection.retryPolicy };
  execution.subtaskNotifications = selection.subtaskNotifications;
  execution.deferredPiTools = selection.deferredPiTools
    ?? (typeof execution.deferredPiTools === "boolean" ? execution.deferredPiTools : true);
  execution.workerMessages = selection.workerMessages
    ?? (typeof execution.workerMessages === "boolean" ? execution.workerMessages : true);
  if (selection.subtaskModelSelection !== undefined) execution.subtaskModelSelection = selection.subtaskModelSelection;
  delete execution.parallelEnabled;
  parsed.execution = execution;
  const review = isRecord(parsed.review) ? { ...parsed.review } : {};
  // The split reviewer fields are the only canonical reviewer state (issue
  // #175): every save persists them and removes the legacy single-set key,
  // even when no manual reviewer edit was staged, so the stored record
  // never keeps a second reviewer set after the first save.
  review.primaryReviewers = selection.primaryReviewers.map((reviewer) => ({ ...reviewer }));
  review.subtaskReviewers = selection.subtaskReviewers.map((reviewer) => ({ ...reviewer }));
  review.primaryEnabled = selection.primaryEnabled;
  review.subtaskEnabled = selection.subtaskEnabled;
  review.primaryClaudeCodeEnabled = selection.primaryClaudeCodeEnabled;
  review.primaryCodexEnabled = selection.primaryCodexEnabled;
  review.reviewLandedChanges = selection.reviewLandedChanges;
  if (selection.evidence !== undefined) {
    // Own only the four known fields; preserve unrelated raw JSON on Save.
    review.evidence = { ...(isRecord(review.evidence) ? review.evidence : {}), ...selection.evidence };
  }
  delete review.activeReviewers;
  parsed.review = review;
  parsed.operatingMode = selection.operatingMode;
  parsed.modeCycleShortcut = selection.modeCycleShortcut;
  if (selection.youShouldKnow !== undefined) {
    parsed.youShouldKnow = { ...selection.youShouldKnow };
  }
  if (selection.tools !== undefined) {
    const rawTools = isRecord(parsed.tools) ? parsed.tools : undefined;
    const topLevelDeny = [...(selection.tools.topLevelDeny ?? [])];
    const executorDeny = [...(selection.tools.executorDeny ?? [])];
    // Merge only the two owned fields into the existing raw object, so an
    // unrelated key a user placed inside tools survives every Save (the raw
    // record is what is written; normalization ignores unknown keys). A staged
    // empty configuration over a record that never had a tools field stays
    // absent: an unchanged empty deny set is never invented into the stored
    // record. A pre-existing record or a non-empty staged list is written, so
    // an explicit clearing persists as an empty list. A non-record raw value is
    // replaced only by an explicit staged write; otherwise strict validation
    // still fails the Save closed.
    if (rawTools !== undefined || topLevelDeny.length > 0 || executorDeny.length > 0) {
      parsed.tools = { ...(rawTools ?? {}), topLevelDeny, executorDeny };
    }
  }
  if (selection.toolProtection !== undefined && toolProtectionStagedWriteNeeded(parsed.toolProtection, selection.toolProtection)) {
    const rawBlock = isRecord(parsed.toolProtection) ? parsed.toolProtection : undefined;
    const staged = selection.toolProtection;
    // Merge only the owned fields, so an unrelated key inside the block (and
    // everywhere else in the record) survives. `auditor: null` is written
    // explicitly while Off: an omitted field would leave a stale stored
    // selection in place, and a stored id that does not resolve today stays
    // stored so the runtime can say the auditor is unavailable rather than
    // reading the gate as Off.
    parsed.toolProtection = {
      ...(rawBlock ?? {}),
      level: staged.level,
      auditor: staged.auditor === null ? null : { ...staged.auditor },
      scope: staged.scope,
      toolNames: [...staged.toolNames],
      timeoutMs: staged.timeoutMs,
      maxContextChars: staged.maxContextChars,
      retainAuditorSessions: staged.retainAuditorSessions,
      debug: staged.debug,
      allowOverrides: staged.allowOverrides,
      overrideTimeoutMs: staged.overrideTimeoutMs,
    };
  }
  parsed.reviewerTimeoutMs = selection.reviewerTimeoutMs;
  parsed.executorTimeoutMs = selection.executorTimeoutMs;
  parsed.maxCorrectionCycles = selection.maxCorrectionCycles;
  parsed.implementationGuidanceAfterCorrectionAttempts = selection.implementationGuidanceAfterCorrectionAttempts;
  parsed.retainBundles = selection.retainBundles;
  if (selection.waveArtifactTtlMs !== undefined) {
    parsed.waveArtifactTtlMs = selection.waveArtifactTtlMs;
  }
  if (selection.deleteSpawnedPiSessionsOnCleanup !== undefined) {
    parsed.deleteSpawnedPiSessionsOnCleanup = selection.deleteSpawnedPiSessionsOnCleanup;
  }
  const ui = isRecord(parsed.ui) ? { ...parsed.ui } : {};
  ui.subtasksViewExpanded = selection.subtasksViewExpanded;
  if (selection.showSubtaskTaskIds !== undefined) ui.showSubtaskTaskIds = selection.showSubtaskTaskIds;
  parsed.ui = ui;
  applyStagedWebFields(parsed, selection);
}

/**
 * Assemble a normalized config from staged selections over the current live
 * config (issue #294): the canonical selection assembly for the session-only
 * Escape apply, sharing {@link applyStagedSelectionFields} with Save. The
 * base supplies every non-staged field; the supplied catalogs replace the
 * base's catalogs wholesale (the menu draft already carries the staged
 * external-agent cascade, and the staged scheduled catalog is final). No disk
 * read or merge happens here: foreign-entry preservation and the
 * external-agent optimistic cascade stay at the persistence boundary.
 */
export function assembleStagedSelectionConfig(
  base: ReviewGateConfig,
  selection: ReviewSettingsSelection,
  catalogs: { externalAgents?: ExternalAgentCatalog; scheduledTasks?: ScheduledTaskCatalog } = {},
): ReviewGateConfig {
  const next: Record<string, unknown> = { ...base };
  applyStagedSelectionFields(next, selection);
  if (catalogs.externalAgents !== undefined) next.externalAgents = cloneExternalAgentCatalog(catalogs.externalAgents);
  if (catalogs.scheduledTasks !== undefined) next.scheduledTasks = cloneScheduledTaskCatalog(catalogs.scheduledTasks);
  return normalizeConfig(next);
}

/** Optional destination-publication options for {@link persistReviewSettings}. */
export interface PersistReviewSettingsOptions {
  /**
   * Optional synchronous destination-publication guard (issue #716); see
   * {@link ConfigWriteStillAuthorized}. Absent for every existing local caller.
   */
  stillAuthorized?: ConfigWriteStillAuthorized;
}

export async function persistReviewSettings(
  configPath: string,
  selection: ReviewSettingsSelection,
  options: PersistReviewSettingsOptions = {},
): Promise<ReviewGateConfig> {
  let scheduledTasksResult: Record<string, unknown> | undefined;
  let latestAffectedPins: ReadonlySet<string> = new Set();
  return updateReviewGateConfig(configPath, (parsed) => {
    latestAffectedPins = mergeExternalAgentOperations(parsed, selection);
    applyStagedSelectionFields(parsed, selection);
    mergeExternalAgentAdditions(parsed, selection);
    scheduledTasksResult = mergeStagedScheduledTasks(parsed, selection);
  }, {
    ...(options.stillAuthorized !== undefined ? { stillAuthorized: options.stillAuthorized } : {}),
    afterValidate: (finalParsed, normalized) => {
      checkMergedReferences(selection, finalParsed, normalized, scheduledTasksResult, latestAffectedPins);
      if (scheduledTasksResult !== undefined) finalParsed.scheduledTasks = scheduledTasksResult;
    },
  });
}

export async function persistSubtasksViewPreference(
  configPath: string,
  expanded: boolean,
): Promise<ReviewGateConfig> {
  return updateReviewGateConfig(configPath, (parsed) => {
    const ui = isRecord(parsed.ui) ? { ...parsed.ui } : {};
    ui.subtasksViewExpanded = expanded;
    parsed.ui = ui;
  });
}

export async function updateReviewGateConfig(
  configPath: string,
  mutate: (config: Record<string, unknown>) => void,
  options: UpdateReviewGateConfigOptions = {},
): Promise<ReviewGateConfig> {
  const key = resolve(configPath);
  const prior = configUpdateTails.get(key) ?? Promise.resolve();
  let normalized: ReviewGateConfig | undefined;
  const operation = prior.catch(() => undefined).then(async () => {
    // Issue #716: this update has now waited for every earlier write to this
    // config. Re-read the destination guard here, before the read and before
    // any temp file exists: a refusal or revocation while queued must not
    // enqueue or perform any part of this write.
    assertConfigWriteStillAuthorized(options.stillAuthorized);
    const parsed = JSON.parse(await readFile(configPath, "utf8")) as unknown;
    if (!isRecord(parsed)) {
      throw new Error("review gate config must be a JSON object");
    }
    mutate(parsed);
    normalized = normalizeConfig(parsed);
    canonicalizeCatalogs(parsed, normalized);
    options.afterValidate?.(parsed, normalized);
    await writeConfigAtomically(configPath, parsed, options.stillAuthorized);
  });
  const tail = operation.catch(() => undefined);
  configUpdateTails.set(key, tail);
  try {
    await operation;
    return normalized!;
  } finally {
    if (configUpdateTails.get(key) === tail) configUpdateTails.delete(key);
  }
}

/**
 * The single save boundary that persists both catalogs in their normalized
 * keyed-object form, after mutation and validation, so an invalid catalog
 * fails before the atomic write. The keyed object is the sole accepted shape:
 * any other stored shape (including a removed legacy array) fails
 * normalizeConfig first, and loading never writes to disk. Absent fields stay
 * absent, and every other raw field survives untouched, so a save can never
 * clobber newer on-disk agent definitions with a stale in-memory snapshot.
 */
function canonicalizeCatalogs(parsed: Record<string, unknown>, normalized: ReviewGateConfig): void {
  if (parsed.externalAgents !== undefined) {
    parsed.externalAgents = normalized.externalAgents;
  }
  const execution = parsed.execution;
  const workerResources = normalized.execution?.workerResources;
  if (isRecord(execution) && execution.workerResources !== undefined && workerResources !== undefined) {
    execution.workerResources = workerResources;
  }
}

/**
 * Publish the staged config with the destination guard as the last step before
 * every rename attempt (issue #716). Windows refuses to replace a file that
 * another process has open, so a sharing error there is retried on the same
 * bounds as durable execution records (src/execution/durable-write.ts): five
 * attempts, 50 ms apart (issue #1288). POSIX makes one attempt.
 */
async function publishStagedConfig(
  tempPath: string,
  configPath: string,
  stillAuthorized: ConfigWriteStillAuthorized | undefined,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    assertConfigWriteStillAuthorized(stillAuthorized);
    try {
      await rename(tempPath, configPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (process.platform !== "win32"
        || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")
        || attempt >= 5) throw error;
      await delay(50);
    }
  }
}

async function writeConfigAtomically(
  configPath: string,
  parsed: Record<string, unknown>,
  stillAuthorized?: ConfigWriteStillAuthorized,
): Promise<void> {
  const existing = await stat(configPath);
  const mode = existing.mode & 0o777;
  const targetMode = mode !== 0 && (mode & 0o077) === 0 ? mode : 0o600;
  const tempPath = join(
    dirname(configPath),
    `.${basename(configPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempPath, "wx", targetMode);
    await handle.writeFile(`${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    await handle.chmod(targetMode);
    await handle.sync();
    await handle.close();
    handle = undefined;
    // Issue #716: the final synchronous re-read of destination authorization,
    // immediately before each attempt at the rename that publishes the staged
    // settings. The guard runs with this invocation's own temp already staged;
    // a refusal (false or throw) must not rename, and the failure path below
    // removes exactly that owned temp. Nothing is left in the caller's control
    // between this check and the rename.
    await publishStagedConfig(tempPath, configPath, stillAuthorized);

    // Make the rename durable where directory fsync is supported.
    const directory = await open(dirname(configPath), "r").catch(() => undefined);
    if (directory) {
      await directory.sync().catch(() => undefined);
      await directory.close();
    }
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Live per-entry already-run state captured BEFORE an asynchronous save
 * starts (#306). The entry identity plus the flag let a later install tell a
 * newer live change (consumption or explicit re-arm) apart from the stale
 * result it is replacing.
 */
export type ScheduledAlreadyRunSnapshot = ReadonlyMap<string, {
  entry: ScheduledTaskCatalog[string];
  alreadyRun: boolean;
}>;

/** Capture the live scheduled entries' identity and already-run flags. */
export function captureScheduledAlreadyRun(config: ReviewGateConfig): ScheduledAlreadyRunSnapshot {
  return new Map<string, { entry: ScheduledTaskCatalog[string]; alreadyRun: boolean }>(
    Object.entries(config.scheduledTasks ?? {}).map(([id, entry]) =>
      [id, { entry, alreadyRun: entry.alreadyRun === true }]),
  );
}

/**
 * Install an asynchronous config result into the live in-memory config.
 *
 * #306: a scheduler-recorded alreadyRun=true in the LIVE catalog must survive
 * installing a result captured before the consumption write landed — such a
 * stale result would otherwise silently re-arm a consumed one-shot entry and
 * allow a second execution. Symmetrically, an explicit re-arm that installed
 * false while this save was still in flight must survive the older result
 * reinstalling true: when a pre-save baseline is supplied, a live flag that
 * CHANGED during the save wins in either direction. The protection is skipped
 * for entries whose Already-run field this result explicitly edited (a manual
 * re-arm/disarm always wins in both directions).
 */
export function replaceConfig(
  target: ReviewGateConfig,
  next: ReviewGateConfig,
  options?: {
    scheduledTasksAlreadyRunEdited?: Iterable<string>;
    scheduledTasksAlreadyRunBeforeSave?: ScheduledAlreadyRunSnapshot;
  },
): void {
  const mutable = target as unknown as Record<string, unknown>;
  const previousScheduledTasks = target.scheduledTasks;
  for (const key of Object.keys(mutable)) {
    delete mutable[key];
  }
  Object.assign(mutable, next);
  if (previousScheduledTasks === undefined || !isRecord(next.scheduledTasks)) return;
  const edited = new Set(options?.scheduledTasksAlreadyRunEdited ?? []);
  for (const [id, previousEntry] of Object.entries(previousScheduledTasks)) {
    if (edited.has(id)) continue;
    const alreadyRun = previousEntry.alreadyRun === true;
    const baseline = options?.scheduledTasksAlreadyRunBeforeSave?.get(id);
    const changedDuringSave = baseline !== undefined
      && (baseline.entry !== previousEntry || baseline.alreadyRun !== alreadyRun);
    // With a pre-save baseline, preserve only a newer live change. An
    // unchanged live true must not override the latest on-disk false returned
    // by Save (for example, another settings session explicitly re-armed it).
    // Without a baseline, retain the conservative live-consumption protection.
    if (!changedDuringSave && (options?.scheduledTasksAlreadyRunBeforeSave !== undefined || !alreadyRun)) continue;
    const nextEntry = next.scheduledTasks[id];
    if (isRecord(nextEntry)) {
      if (alreadyRun) nextEntry.alreadyRun = true;
      else delete nextEntry.alreadyRun;
    }
  }
}
