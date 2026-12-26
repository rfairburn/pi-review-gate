/**
 * #736 slice 3c: the host's owner of one native row's automatic review lane.
 *
 * The manager (./instances) owns a review lane's LIFETIME — created before the
 * provider child exists, retired with the run — and asks exactly one question
 * of the host: does THIS row get a lane? This module is the host's answer. It
 * holds no review policy, reads no provider state, registers nothing with the
 * broker, and stages nothing on the launch; it decides one opt-in question from
 * persisted Review settings and, when the answer is yes, hands the manager the
 * Pi-free coordinator (./native-review-coordinator) that answers that row's
 * held hook requests.
 *
 * The decision is re-read from disk AT EVERY ARM, through the one persisted
 * settings reader this host already has (./persisted-review-gate-snapshot, the
 * same strict snapshot the native managed lane uses): the very file the sidebar
 * editor saves and Pi loads, with no cache, no second settings store, and no
 * snapshot taken at host startup. So a row's lane follows the operator's switch
 * at the moment that row launches, and a host that started hours ago arms a
 * row the way the settings say TODAY.
 *
 * Fail-closed in the one direction that matters here: anything other than a
 * fresh, valid, available snapshot whose master Review switch AND this
 * backend's own switch are exactly On yields `undefined` — no coordinator, no
 * broker review source, no extra hook on the launch, and a row byte for byte
 * the row it was before this feature existed. A throw from the settings read,
 * and a throw from constructing the coordinator, are the same `undefined`. An
 * armed lane can block a user's turn, so it is never armed on a guess.
 *
 * Mid-run changes, stated plainly, because both directions are intentional:
 *
 * - **Off mid-run stops reviewing immediately.** The coordinator's `readConfig`
 *   re-reads the same persisted file on EVERY request, so the next `Stop` of a
 *   row whose switch (or the master switch) went Off answers allow with no
 *   reviewer and closes its window, releasing its checkpoint.
 * - **On resumes an armed lane on its next request.** Otherwise the hook is
 *   composed into the launch command before the child exists, so a row that
 *   started with the switch Off has no hook to answer a review request; arming
 *   one later could only ever be a registration with no way to be asked.
 *
 * A saved change of the Primary evidence method additionally reaches every live
 * lane at once (#1215). Each coordinator subscribes while it is created and
 * unsubscribes when it is disposed; what a lane does with the saved config, and
 * whether it warns, is the coordinator's decision. This module only fans out.
 */

import { automaticPrimaryReviewEnabled, type ReviewGateConfig } from "../config";
import type {
  NativeReviewBackgroundReading,
  NativeReviewCoordinatorHandle,
  NativeReviewLaneOwner,
} from "./instances";
import {
  createNativeReviewCoordinator,
  type NativeReviewBackgroundState,
  type NativeReviewCoordinatorBackend,
  type NativeReviewCoordinatorDependencies,
} from "./native-review-coordinator";
import type { NativeReviewRequest } from "./native-review-hook-protocol";
import { withLandingConflicts, withPendingResults } from "../review-readiness";
import {
  readPersistedReviewGateSnapshot,
  type PersistedReviewGateSnapshot,
  type PersistedReviewGateSource,
} from "./persisted-review-gate-snapshot";

/**
 * What the host's `backgroundState` answers for a Codex row whose owned-route
 * census is not available (no census reader, or a side of it not yet observed).
 * The coordinator treats `unknown` as "do not review", which is the honest
 * reading of a census nobody took: a workspace this row may still be changing
 * is never certified.
 */
export const NATIVE_REVIEW_CODEX_BACKGROUND_DETAIL
  = "this row's background task and shell census is not available";

/** Claude's own list was usable, but this run's observer could not confirm it. */
export const NATIVE_REVIEW_CLAUDE_BACKGROUND_DETAIL
  = "this row's background agents could not be confirmed";

/** Absent `backgroundTasks` is never read as "nothing is running". */
export const NATIVE_REVIEW_NO_BACKGROUND_DETAIL
  = "the provider reported no background task set for this turn";

/** One row's provider background work: `null` on a side means not proved. */
export type NativeReviewBackgroundCensus = NativeReviewBackgroundReading;

/**
 * The state this lane answers with, plus the version of the facts behind it.
 *
 * `revision` changes when background work starts or resumes, so two reads with the
 * same revision had no start in between, even if both were idle. It is only ever
 * compared for equality, and is absent when no source could state one.
 */
export type NativeReviewLaneBackgroundState = NativeReviewBackgroundState & {
  readonly revision?: string | number;
  readonly detail?: string;
};

/**
 * The row's PROVIDER background state. This is one side of what a lane answers:
 * the lane combines it with the session's managed-task census in
 * {@linkcode nativeReviewLaneCombinedBackgroundState}.
 *
 * Claude: the `backgroundTasks` membership projection on its own hook request,
 * reconciled by the run's observer with the agents it knows are still alive.
 * - absent -> `unknown`: the provider omitted the array, or an active entry
 *   carried no usable id. Never a shortened view, and never "idle".
 * - the observer has facts for this conversation -> those counts decide. They
 *   already include the array, each id once. The array alone is not enough: it
 *   never lists an agent that is parked or waiting to continue.
 * - the observer has none (`undefined`) -> the array alone: `[]` is `idle`, and
 *   anything else is `running` with its length.
 *
 * Codex: the row's own owned-route census, read for this request.
 *
 * For both, a side the census could not prove, a reader that throws, or a value
 * that is not a non-negative integer -> `unknown`. Never a guessed idle.
 */
export function nativeReviewLaneBackgroundState(
  backend: NativeReviewCoordinatorBackend,
  request: NativeReviewRequest,
  census?: () => NativeReviewBackgroundCensus | undefined,
): NativeReviewLaneBackgroundState {
  const listed = request.backgroundTasks;
  if (backend === "claude" && listed === undefined) {
    return { state: "unknown", detail: NATIVE_REVIEW_NO_BACKGROUND_DETAIL };
  }
  let observed: NativeReviewBackgroundCensus | undefined;
  try {
    observed = census?.();
  } catch {
    observed = { tasks: null, shells: null };
  }
  if (backend === "claude" && observed === undefined) {
    const count = listed?.length ?? 0;
    return count === 0 ? { state: "idle" } : { state: "running", count };
  }
  const count = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const tasks = count(observed?.tasks);
  const shells = count(observed?.shells);
  const version = observed?.revision === undefined ? {} : { revision: observed.revision };
  if (tasks === undefined || shells === undefined || !Number.isSafeInteger(tasks + shells)) {
    return {
      state: "unknown",
      detail: observed?.detail
        ?? (backend === "claude" ? NATIVE_REVIEW_CLAUDE_BACKGROUND_DETAIL : NATIVE_REVIEW_CODEX_BACKGROUND_DETAIL),
      ...version,
    };
  }
  if (tasks + shells === 0) return { state: "idle", ...version };
  return {
    state: "running",
    count: tasks + shells,
    ...(observed?.detail === undefined ? {} : { detail: observed.detail }),
    ...version,
  };
}

/**
 * What the host's `backgroundState` answers when this session's managed-task
 * census is not available: no census reader, a reader that throws or rejects,
 * or an answer that is not a non-negative integer (including `null`, the
 * reader's own "not known"). Never read as "no managed work is running".
 */
export const NATIVE_REVIEW_MANAGED_TASK_DETAIL
  = "this session's managed task census is not available";

/**
 * #824: the manager's census of host-managed tasks this exact provider session
 * still has active, read at call time for the session the request names. A
 * non-negative integer is a positive count; `null` means not known.
 */
export type NativeReviewManagedTaskCensus = (sessionId: string) => Promise<number | null>;

/**
 * The row's full background state for one request: the provider's own state
 * (see {@linkcode nativeReviewLaneBackgroundState}) combined with the count of
 * host-managed tasks the request's EXACT session still has active, for either
 * backend.
 *
 * - Either side `unknown` -> `unknown`. A provider `unknown` keeps its own
 *   detail; a managed census that is absent, throws, rejects, or answers
 *   anything but a non-negative safe integer is
 *   {@linkcode NATIVE_REVIEW_MANAGED_TASK_DETAIL}. Never a guessed idle.
 * - Both known -> `running` with the summed count when non-zero, else `idle`.
 *
 * The managed census is always asked with `request.sessionId` and nothing
 * else, so one session's managed work never answers for another's.
 *
 * Both sides are read for this call; nothing is kept between calls. When either
 * side states a version, the answer carries both as one `revision`. The managed
 * version is read before the managed count, so a task that starts in between
 * changes the next read's revision even if it has already finished by then.
 */
export async function nativeReviewLaneCombinedBackgroundState(
  backend: NativeReviewCoordinatorBackend,
  request: NativeReviewRequest,
  census?: (request: NativeReviewRequest) => NativeReviewBackgroundCensus | undefined
    | Promise<NativeReviewBackgroundCensus | undefined>,
  managedTaskCensus?: NativeReviewManagedTaskCensus,
  managedTaskRevision?: (sessionId: string) => string | undefined,
): Promise<NativeReviewLaneBackgroundState> {
  let observed: NativeReviewBackgroundCensus | undefined;
  try {
    observed = await census?.(request);
  } catch {
    observed = { tasks: null, shells: null };
  }
  const provider = nativeReviewLaneBackgroundState(backend, request, () => observed);
  let managedRevision: string | undefined;
  try {
    managedRevision = managedTaskRevision?.(request.sessionId);
  } catch {
    managedRevision = undefined;
  }
  const version = provider.revision === undefined && managedRevision === undefined
    ? {}
    : { revision: JSON.stringify([provider.revision ?? null, managedRevision ?? null]) };
  const managed = await readManagedTaskCount(request.sessionId, managedTaskCensus);
  if (provider.state === "unknown") return { ...provider, ...version };
  if (managed === undefined) {
    return { state: "unknown", detail: NATIVE_REVIEW_MANAGED_TASK_DETAIL, ...version };
  }
  const providerCount = provider.state === "running" ? provider.count : 0;
  const total = providerCount + managed;
  if (!Number.isSafeInteger(total)) return { state: "unknown", detail: NATIVE_REVIEW_MANAGED_TASK_DETAIL, ...version };
  if (total === 0) return { state: "idle", ...version };
  return {
    state: "running",
    count: total,
    ...(provider.detail === undefined ? {} : { detail: provider.detail }),
    ...version,
  };
}

/**
 * #1209: the managed half of the state above on its own, for a `Stop` that owes
 * no assessment. A census that is not a count is `unknown`, never idle.
 */
export async function nativeReviewLaneSubtaskState(
  sessionId: string,
  managedTaskCensus?: NativeReviewManagedTaskCensus,
): Promise<NativeReviewLaneBackgroundState> {
  const count = await readManagedTaskCount(sessionId, managedTaskCensus);
  if (count === undefined) return { state: "unknown", detail: NATIVE_REVIEW_MANAGED_TASK_DETAIL };
  return count === 0 ? { state: "idle" } : { state: "running", count, detail: `${count} subtask(s) remain active` };
}

async function readManagedTaskCount(sessionId: string, census?: NativeReviewManagedTaskCensus): Promise<number | undefined> {
  try {
    const count = await census?.(sessionId);
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

/** One live lane's reaction to a saved evidence method: the warnings to show. */
export type NativeReviewEvidenceSettingsListener = (config: ReviewGateConfig) => Promise<readonly string[]>;

/** Shown when a live lane fails to answer; it claims neither a reset nor none. */
export const NATIVE_REVIEW_EVIDENCE_SETTINGS_UNCONFIRMED
  = "WARNING: The review evidence method was saved, but a running Claude Code or Codex session did not confirm the change.";

/** The host's lane owner plus its one owner-side settings signal. */
export interface HostNativeReviewLaneOwner extends NativeReviewLaneOwner {
  /**
   * Hand a confirmed saved config to every live lane now. Returns before any
   * lane settles, so a running reviewer never holds a Save. `report` is called
   * once per lane that has something to show, as that lane settles.
   */
  notifyEvidenceSettings(config: ReviewGateConfig, report: (warnings: readonly string[]) => void): void;
}

export interface NativeReviewLaneOwnerDependencies {
  /**
   * The host's own persisted-settings source: its startup environment snapshot,
   * the canonical native Pi agent directory its children receive, and the home
   * the host resolved for the compatibility location. Read, never mutated; the
   * snapshot is re-taken from disk at every read, never cached.
   */
  readonly settings: PersistedReviewGateSource;
  /**
   * This host's ONE resolved Pi executable, admitted exactly the way the native
   * managed lanes admit it (#682): the same `pi.file` fact the host already
   * resolves and passes down. This module never resolves Pi a second way and
   * never falls back to a `PATH` lookup.
   */
  readonly admittedPiCommand: string;
  /**
   * The host's Pi-scoped models for resolving `pi` reviewers — the same list the
   * sidebar's reviewer picker offers — exactly as a Pi session's scoped models
   * gate its own: a configured Pi reviewer outside it is an unresolved selection
   * and gets Pi's "no configured reviewer" notice. Absent is an empty scope.
   */
  readonly scopedModels?: readonly string[];
  /**
   * Test seam for the settings read. Production supplies nothing and uses the
   * one persisted reader; a seam still receives the frozen source this owner
   * bound at construction, so a test proves what the owner would really read.
   */
  readonly testHooks?: {
    readonly readSnapshot?: (source: PersistedReviewGateSource) => PersistedReviewGateSnapshot;
    /** Called only when the opt-in says this row gets a lane. */
    readonly createCoordinator?: (deps: NativeReviewCoordinatorDependencies) => NativeReviewCoordinatorHandle;
  };
}

/**
 * Build the host's lane owner. It binds the host's facts once (so a later
 * mutation of the caller's environment object changes nothing) and answers
 * `create()` independently for every arm.
 */
export function createNativeReviewLaneOwner(
  deps: NativeReviewLaneOwnerDependencies,
): HostNativeReviewLaneOwner {
  const settings: PersistedReviewGateSource = Object.freeze({
    env: Object.freeze({ ...deps.settings.env }),
    agentDir: deps.settings.agentDir,
    ...(deps.settings.resolvedHomeDir === undefined ? {} : { resolvedHomeDir: deps.settings.resolvedHomeDir }),
  });
  const admittedPiCommand = deps.admittedPiCommand;
  const scopedModels = deps.scopedModels === undefined ? undefined : Object.freeze([...deps.scopedModels]);
  const readSnapshot = deps.testHooks?.readSnapshot ?? readPersistedReviewGateSnapshot;
  const createCoordinator = deps.testHooks?.createCoordinator ?? createNativeReviewCoordinator;

  /**
   * The coordinator's `readConfig`, consulted on EVERY request of a live lane:
   * a fresh snapshot, or `undefined`. The coordinator reads `undefined` as "this
   * host cannot review right now" — allow with a notice, close the window,
   * never block — which is also the correct reading of the kill switch
   * (`disabled`) and of every unreadable or invalid file (`unavailable`): a
   * settings state the operator did not positively choose never runs a reviewer.
   */
  const readConfig = (): ReviewGateConfig | undefined => {
    let snapshot: PersistedReviewGateSnapshot;
    try {
      snapshot = readSnapshot(settings);
    } catch {
      return undefined;
    }
    return snapshot.status === "available" ? snapshot.config : undefined;
  };

  // One entry per live subscription, in arm order. A fresh object per call keeps
  // two lanes that pass the same function independent.
  const evidenceSubscriptions = new Set<{ readonly listener: NativeReviewEvidenceSettingsListener }>();

  return {
    notifyEvidenceSettings(config, report) {
      const deliver = (warnings: readonly string[]): void => {
        if (warnings.length === 0) return;
        try { report(warnings); } catch { /* A failing notice sink changes no lane. */ }
      };
      for (const { listener } of [...evidenceSubscriptions]) {
        // The async wrapper runs the listener now and contains a synchronous throw.
        void (async () => await listener(config))().then(deliver)
          .catch(() => deliver([NATIVE_REVIEW_EVIDENCE_SETTINGS_UNCONFIRMED]));
      }
    },
    create(input) {
      const backend: NativeReviewCoordinatorBackend = input.backend;
      let unsubscribeArm: (() => void) | undefined;
      const subscribeEvidenceSettings = (listener: NativeReviewEvidenceSettingsListener): (() => void) => {
        const subscription = { listener };
        evidenceSubscriptions.add(subscription);
        return unsubscribeArm = () => { evidenceSubscriptions.delete(subscription); };
      };
      // The WHOLE arm is contained, by this owner's own contract and not by the
      // manager's outer guard: a settings read that throws, a settings document
      // this build cannot interpret, and a coordinator factory that throws are
      // one answer — no lane, this row byte for byte unchanged — and never an
      // error reaching the launch. Nothing here is attempted twice.
      try {
        // A fresh read at THIS arm, never a host-startup snapshot: the operator's
        // switch is what it is now, or this row gets nothing.
        const snapshot = readSnapshot(settings);
        if (snapshot.status !== "available") return undefined;
        if (!automaticPrimaryReviewEnabled(snapshot.config, backend)) return undefined;
        const coordinatorDependencies: NativeReviewCoordinatorDependencies & {
          readonly subscribeEvidenceSettings: typeof subscribeEvidenceSettings;
        } = {
          backend,
          rowId: input.rowId,
          workspace: input.workspace,
          checkpointAgentDir: input.checkpointAgentDir,
          readConfig,
          // The provider's own state and this exact session's managed tasks,
          // re-read at every request; either side unknown blocks the review.
          backgroundState: async (request) => {
            const work = await nativeReviewLaneCombinedBackgroundState(
              backend, request, input.backgroundCensus, input.managedTaskCensus, input.managedTaskRevision);
            const tasks = input.pendingTaskResults?.(request.sessionId) ?? [];
            return withPendingResults(withLandingConflicts(work, input.landingConflicts?.(request.sessionId) ?? []), tasks);
          },
          // Reads no provider state: only what can still land or be resolved here.
          subtaskState: async (request) => withLandingConflicts(
            await nativeReviewLaneSubtaskState(request.sessionId, input.managedTaskCensus),
            input.landingConflicts?.(request.sessionId) ?? []),
          admittedPiCommand,
          ...(scopedModels === undefined ? {} : { scopedModels }),
          // #1217: the manager's live conversation proof, forwarded as it is.
          ...(input.recovery === undefined ? {} : { recovery: input.recovery }),
          ...(input.confirmQueuedReviewPrompt === undefined ? {} : { confirmQueuedReviewPrompt: input.confirmQueuedReviewPrompt }),
          subscribeEvidenceSettings,
        };
        return createCoordinator(coordinatorDependencies);
      } catch {
        // A factory that subscribed and then threw left no lane to unsubscribe.
        unsubscribeArm?.();
        return undefined;
      }
    },
  };
}
