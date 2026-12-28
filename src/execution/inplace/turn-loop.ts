import { DEFAULT_EXECUTION_RETRY_POLICY, executorAgentFingerprint, type ReviewGateConfig } from "../../config";
import { compareFileSnapshots, createPathSnapshot, withoutSnapshotContent, type FileSnapshot, type SnapshotOptions } from "../../capture";
import { recordObservedToolEventEvidence, recordToolScopeGap, isObservablePathAddress, type EvidenceEvent, type EvidenceState } from "../../evidence";
import { expandHomePath } from "../../apply-patch/paths";
import { resolve } from "node:path";
import { workerMessagesForLaunch } from "../worker-message-context";
import { isReviewableToolObservation } from "../../review-evidence";
import type { ExecutorAdapter, ExecutorLiveControl, ExecutorSession, ExecutorToolObservation, ExecutorTurn, SubtaskDispatchRecord, SubtaskProgressUpdate } from "../types";
import type { WaveWorkerTask } from "../wave-worker";
import type { ExecutorPoolAssignment } from "../executor-pool";
import {
  acquireOperationOwner,
  createIncident,
  recordOperationChildExit,
  recordOperationChildProcess,
  recordUnverifiedChildShutdown,
  releaseOperationOwner,
  touchOperationOwner,
  writeOperationRecord,
  type ExecutionAttemptRecord,
  type ExecutionIncident,
  type ExecutorAssignmentRecord,
  type OperationChildLifecycleIdentity,
  type OperationRecord,
} from "../operation-record";
import { resolveExecutorToolCatalog } from "../tool-catalog";
import type { InPlaceBasis } from "./basis";
import { computeRetryDelay } from "../retry-delay";

// ── executor turn loop (no checkpoints, fail closed) ─────────────────────────

export interface RecoveredInPlaceRun {
  status: "completed" | "failed" | "cancelled";
  turn?: ExecutorTurn;
  error?: string;
  lastTurnNumber: number;
  incidents: ExecutionIncident[];
  childProcesses: InPlaceChildProcessSettlement[];
  unmatchedChildExit: boolean;
}

interface InPlaceChildProcessSettlement {
  pid: number;
  processGroupId?: number;
  exitedAt?: string;
}

/** One positive write observation (#754) offered to the caller's eligibility
 * count. `paths` are the recorder's original usable spellings; they are
 * transient classification input and are never displayed or persisted. */
export interface InPlaceObservationActivity {
  event: EvidenceEvent;
  paths: string[];
  /** Same-pass tracking only (#316 under #754): present only when every known
   * target of the operation was captured completely at both of its boundaries
   * and none changed (a proven identical rewrite or a failed no-op). Any
   * unknown outcome — no usable target, an unmatched or unpaired boundary, an
   * unobservable spelling, or incomplete capture — leaves it absent. */
  verifiedUnchanged?: true;
}

/** Whether one operation's boundaries prove every known target unchanged.
 * Each identity named at either boundary must have a complete capture at both;
 * any missing, unreadable, unpaired, or changed identity is not proof. */
function boundaryUnchanged(
  pre: Map<string, FileSnapshot | undefined>, post: Map<string, FileSnapshot | undefined>,
): boolean {
  const identities = new Set([...pre.keys(), ...post.keys()]);
  if (identities.size === 0) return false;
  for (const identity of identities) {
    const before = pre.get(identity);
    const after = post.get(identity);
    if (!before || !after || (before.exists && before.sha256 === null) || (after.exists && after.sha256 === null)) return false;
    if (compareFileSnapshots(before, after)) return false;
  }
  return true;
}

/** Local failure classifier for in-place turns: same taxonomy, no checkpoint stage. */
function classifyInPlaceFailure(
  turn: ExecutorTurn | undefined,
  thrown: unknown,
): { cause: ExecutionIncident["cause"]; stage: string; message: string } | undefined {
  if (turn === undefined && thrown === undefined) {
    return { cause: "protocol_error", stage: "adapter", message: "Executor returned no turn." };
  }
  if (thrown !== undefined) {
    if (thrown instanceof Error && thrown.name === "ExecutorLifecycleError") {
      const category = String((thrown as unknown as { category?: unknown }).category ?? "");
      return {
        cause: category === "compaction" ? "compaction_error" : category === "interruption" ? "interruption" : category === "protocol" ? "protocol_error" : "process_exit",
        stage: category === "compaction" ? "compacting" : "executor",
        message: thrown.message,
      };
    }
    return {
      cause: "exception",
      stage: "executor",
      message: thrown instanceof Error ? thrown.message : String(thrown),
    };
  }
  if (!turn) return { cause: "protocol_error", stage: "adapter", message: "Executor returned no turn." };
  if (turn.timedOut) return { cause: "timeout", stage: "executor", message: "Executor timed out." };
  if (turn.failure) {
    return {
      cause: turn.failure.category === "interruption"
        ? "interruption"
        : turn.failure.category === "compaction"
          ? "compaction_error"
          : turn.failure.category === "provider"
            ? "provider_error"
            : turn.failure.category === "protocol"
              ? "protocol_error"
              : "process_exit",
      stage: turn.failure.category === "compaction" || turn.failure.category === "interruption" ? "compacting" : "executor",
      message: `Executor ${turn.failure.category} error: ${turn.failure.message}`,
    };
  }
  if (turn.aborted) return { cause: "interruption", stage: "executor", message: "Executor turn was interrupted." };
  if (turn.code !== 0) return { cause: "process_exit", stage: "executor", message: `Executor exited with status ${turn.code}.` };
  if (!turn.text.trim()) return { cause: "protocol_error", stage: "adapter", message: "Executor did not produce a usable final response." };
  return undefined;
}

export function inPlaceChildSettlementIsVerified(
  childProcesses: InPlaceChildProcessSettlement[],
  unmatchedChildExit: boolean,
): boolean {
  if (unmatchedChildExit) return false;
  for (const child of childProcesses) {
    if (child.exitedAt === undefined) return false;
    if (process.platform === "win32" || child.processGroupId === undefined) continue;
    try {
      process.kill(-child.processGroupId, 0);
      return false;
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      if (code !== "ESRCH") return false;
    }
  }
  return true;
}

export function beginInPlaceAssignment(
  operation: OperationRecord,
  assignment: ExecutorPoolAssignment,
  reason: ExecutorAssignmentRecord["reason"],
  config: ReviewGateConfig,
): ExecutorAssignmentRecord {
  operation.executorEntryId = assignment.entry.entryId;
  operation.executorPriority = assignment.priority;
  operation.executorSelection = assignment.entry.selection;
  operation.executorAgentFingerprint = executorAgentFingerprint(config, assignment.entry.selection);
  const record: ExecutorAssignmentRecord = {
    entryId: assignment.entry.entryId,
    priority: assignment.priority,
    selection: assignment.entry.selection,
    generation: operation.generation,
    reason,
    startedAt: new Date().toISOString(),
  };
  operation.assignments.push(record);
  return record;
}

/**
 * Retry prompt for an in-place executor attempt. Truthful by construction:
 * there is no checkpoint, so prior attempts' workspace changes and external
 * side effects were already performed in place and were never rolled back.
 */
function inPlaceRetryPrompt(failureMessage: string, compaction: boolean): string {
  return [
    ...(compaction
      ? [
        "The previous executor turn was intentionally interrupted for context compaction.",
        "Resume this same task from the durable session summary and the current workspace state.",
        "Do not restart, revert, or repeat completed work. Continue from where the interrupted turn stopped.",
      ]
      : [
        "The previous executor attempt was interrupted by an infrastructure or provider failure.",
        "Continue the same task. The workspace — and any external side effects prior attempts performed — is as they left it: already-performed writes are NOT rolled back, inspected, or verified, so treat their state as unknown beyond what you can observe now.",
      ]),
    `Previous incident: ${failureMessage}`,
    "Do not discard or duplicate work you can already see completed. Finish the requested work, then provide the normal final summary.",
  ].join("\n");
}

async function inPlaceRetryDelay(
  base: number,
  max: number,
  jitter: boolean,
  retry: number,
  signal?: AbortSignal,
): Promise<void> {
  if (base === 0) return;
  const wait = computeRetryDelay(base, max, jitter, retry);
  await new Promise<void>((resolvePromise, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolvePromise();
    };
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(new Error("In-place retry cancelled."));
    };
    const timer = setTimeout(finish, wait);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Run one in-place executor turn (initial or continuation) with the existing
 * policy-driven same-adapter retries. There is deliberately no candidate
 * normalization, checkpoint, or landing; after retry recovery is exhausted,
 * the caller may fail over only after every child started during this assignment
 * is verified settled, and the replacement continues in this same workspace without
 * reset or rollback.
 */
export async function runInplaceTurnLoop(input: {
  adapter: ExecutorAdapter;
  evidence: EvidenceState;
  baseline: InPlaceBasis;
  workspaceRoot: string;
  artifactDir: string;
  config: ReviewGateConfig;
  task: WaveWorkerTask;
  taskId: string;
  prompt: string;
  startingTurn: number;
  session?: ExecutorSession;
  signal?: AbortSignal;
  operation: OperationRecord;
  assignment: ExecutorPoolAssignment;
  onUpdate?: (update: SubtaskProgressUpdate) => void;
  onLiveControl?: (control: ExecutorLiveControl | undefined) => void;
  /** Called for each observation (call or result edge) the shared positive
   * write decision counts as reviewable work (#754). Under
   * `trackObservationEffects` it is called once per positive write operation
   * after the attempt settles, with its boundary outcome. */
  onQualifyingObservation?: (observation: InPlaceObservationActivity) => void;
  /** Called once per tool observation of either stage, with its shared reviewable classification (#759). */
  onToolObservation?: (observation: { reviewable: boolean }) => void;
  /** Same-pass confirmation only (#316 under #754): pair each operation's
   * call and result boundaries by normalized target identity so the caller can
   * keep a proven identical rewrite or failed no-op quiet. The shared positive
   * write decision still selects every candidate; other windows keep the
   * per-observation rule unchanged. */
  trackObservationEffects?: boolean;
}): Promise<RecoveredInPlaceRun> {
  const retryPolicy = input.config.execution?.retryPolicy ?? DEFAULT_EXECUTION_RETRY_POLICY;
  const incidents: ExecutionIncident[] = [];
  const repeated = new Map<string, number>();
  let genericRetries = 0;
  let compactionRecoveries = 0;
  let prompt = input.prompt;
  let session = input.session;
  let recovery: Parameters<ExecutorAdapter["run"]>[0]["recovery"];
  let lastDispatchedPrompt: string | undefined;
  // The operation owner slot tracks only the latest child. Retain the full
  // assignment history across same-adapter retries so failover cannot hide one.
  const childProcesses: InPlaceChildProcessSettlement[] = [];
  const childLifecycleBySettlement = new WeakMap<InPlaceChildProcessSettlement, OperationChildLifecycleIdentity>();
  let unmatchedChildExit = false;
  const firstAttemptIndex = input.operation.attempts.length;

  acquireOperationOwner(input.operation);
  await writeOperationRecord(input.operation).catch(() => undefined);
  // #310: an unverified child shutdown keeps the owner lease active.
  let retainOwner = false;
  const ownerHeartbeat = setInterval(() => {
    touchOperationOwner(input.operation);
    void writeOperationRecord(input.operation).catch(() => undefined);
  }, 5_000);
  ownerHeartbeat.unref?.();
  try {
    for (;;) {
      const turnNumber = input.startingTurn + input.operation.attempts.length - firstAttemptIndex;
      const attemptRecord: ExecutionAttemptRecord = {
        attempt: input.operation.attempts.length + 1,
        generation: input.operation.generation,
        turn: turnNumber,
        startedAt: new Date().toISOString(),
        sessionId: session?.id,
      };
      input.operation.attempts.push(attemptRecord);
      input.operation.state = "running";
      await writeOperationRecord(input.operation);
      const attemptChildLifecycles = new Map<string, OperationChildLifecycleIdentity>();
      const childKey = (process: { pid: number; processGroupId?: number }) =>
        `${process.pid}:${process.processGroupId === undefined ? "none" : process.processGroupId}`;

      let turn: ExecutorTurn | undefined;
      let thrown: unknown;
      // Per-attempt transient boundary evidence for the same-pass response,
      // derived from the existing bounded path snapshots, never persisted and
      // never a second event or review ledger. Only the shared positive write
      // decision selects candidates; this evidence can only quiet a write whose
      // every known target is proven unchanged, never arm a non-write.
      const tracking = input.trackObservationEffects === true;
      type BoundaryCapture = Map<string, Promise<FileSnapshot | undefined>>;
      interface PendingStart { event: EvidenceEvent; paths: string[]; reviewable: boolean; pre: BoundaryCapture }
      const observationStarts = new Map<string, PendingStart[]>();
      const pendingObservationEffects: Array<{
        event: EvidenceEvent;
        paths: string[];
        pre?: BoundaryCapture;
        post?: BoundaryCapture;
      }> = [];
      const snapshotOptions: SnapshotOptions = {
        maxFileBytes: input.config.maxFileBytes,
        maxSnapshotBytes: input.config.maxSnapshotBytes,
        ...(input.signal ? { signal: input.signal } : {}),
      };
      const boundaryIdentity = (path: string) => resolve(input.workspaceRoot, expandHomePath(path));
      const boundarySnapshot = (identity: string) => createPathSnapshot(input.workspaceRoot, identity, snapshotOptions)
        .then(withoutSnapshotContent).catch(() => undefined);
      // Boundary snapshots are keyed by normalized absolute identity, never by
      // array position: the same candidates may be listed in a different order
      // at each stage, and different files must never be compared as one pair.
      const boundaryObservations = (identities: Iterable<string>): BoundaryCapture => {
        const snapshots: BoundaryCapture = new Map();
        for (const identity of identities) {
          if (!snapshots.has(identity)) snapshots.set(identity, boundarySnapshot(identity));
        }
        return snapshots;
      };
      const observableIdentities = (paths: string[]) => paths.filter(isObservablePathAddress).map(boundaryIdentity);
      const observationKey = (event: ExecutorToolObservation) =>
        JSON.stringify([event.childAgentId, event.observationId ?? event.toolName]);
      const settleBoundary = async (capture: BoundaryCapture | undefined) => capture
        ? new Map(await Promise.all([...capture].map(async ([identity, snapshot]) => [identity, await snapshot] as const)))
        : undefined;
      const settleObservationEffects = async (): Promise<void> => {
        // A positive write call whose result never arrived has an unknown
        // outcome and stays eligible; it is never proven unchanged.
        for (const starts of observationStarts.values()) {
          for (const start of starts) {
            if (start.reviewable) pendingObservationEffects.push({ event: start.event, paths: start.paths, pre: start.pre });
          }
        }
        observationStarts.clear();
        while (pendingObservationEffects.length > 0) {
          const batch = pendingObservationEffects.splice(0);
          for (const pending of batch) {
            const pre = await settleBoundary(pending.pre);
            const post = await settleBoundary(pending.post);
            // Every named spelling must be observable: a redacted, truncated,
            // or path-free write has an unknown target set.
            const verifiedUnchanged = pre !== undefined && post !== undefined && pending.paths.length > 0
              && pending.paths.every(isObservablePathAddress) && boundaryUnchanged(pre, post);
            input.onQualifyingObservation?.({
              event: pending.event,
              paths: pending.paths,
              ...(verifiedUnchanged ? { verifiedUnchanged: true as const } : {}),
            });
          }
        }
      };
      const warning = input.evidence.reviewEvidenceNotes?.filter((note) => note.startsWith("WARNING: InPlace")).at(-1);
      if (warning && !prompt.includes(warning)) prompt = `${warning}\n\n${prompt}`;
      // Cancellation that arrived while earlier awaited steps ran (for example
      // a delivered evidence warning) is honored before the writer dispatches.
      if (input.signal?.aborted) {
        attemptRecord.endedAt = new Date().toISOString();
        if (unmatchedChildExit || childProcesses.some((child) => child.exitedAt === undefined)) {
          // #310: an earlier attempt's child never reported a verified exit, so
          // the writer may still be live: same fail-closed settlement as a
          // post-dispatch cancellation, retaining ownership.
          retainOwner = true;
          attemptRecord.outcome = "failed";
          const incident = recordUnverifiedChildShutdown(input.operation, attemptRecord.attempt);
          incidents.push(incident);
          await writeOperationRecord(input.operation);
          return { status: "failed", error: incident.message, lastTurnNumber: turnNumber, incidents, childProcesses, unmatchedChildExit };
        }
        attemptRecord.outcome = "cancelled";
        input.operation.state = "cancelled";
        await writeOperationRecord(input.operation);
        return { status: "cancelled", error: "Executor was cancelled before dispatch.", lastTurnNumber: turnNumber, incidents, childProcesses, unmatchedChildExit };
      }
      try {
        turn = await input.adapter.run({
          workerMessages: workerMessagesForLaunch(input.adapter.kind),
          cwd: input.workspaceRoot,
          prompt,
          artifactDir: input.artifactDir,
          turn: turnNumber,
          workspaceAccess: "workspace-write",
          executorToolCatalog: resolveExecutorToolCatalog(input.task),
          signal: input.signal,
          session,
          recovery,
          // The `"attention"` copy is the passive mirror of the `onAttention`
          // notice below; projecting it here would report the notice twice.
          onUpdate: (message, kind) => kind === "attention" ? undefined : input.onUpdate?.({
            phase: "executing",
            message,
            artifactDir: input.artifactDir,
            adapter: input.adapter.kind,
            model: input.adapter.model,
          }),
          // #596 part 2: an actionable adapter notice rides the same progress
          // path, flagged so the in-place lifecycle wakes the orchestrator
          // instead of leaving it as quiet-mode-suppressed activity.
          onAttention: (message) => input.onUpdate?.({
            phase: "executing",
            message,
            artifactDir: input.artifactDir,
            adapter: input.adapter.kind,
            model: input.adapter.model,
            attention: true,
          }),
          onLiveControl: input.onLiveControl,
          onToolScopeGap: () => recordToolScopeGap(input.evidence, input.adapter.kind),
          onToolObservation: (event) => {
            const { event: observation, observedPaths, incompleteTargets } = recordObservedToolEventEvidence({
              state: input.evidence,
              cwd: input.workspaceRoot,
              selectedRoot: input.baseline.workspaceRoot,
              adapter: input.adapter.kind,
              stage: event.stage,
              extensionTool: event.extensionTool,
              toolName: event.toolName,
              observationId: event.observationId,
              childAgentId: event.childAgentId,
              toolInput: event.toolInput,
              result: event.result,
              isError: event.isError,
              identityOnly: event.identityOnly,
            });
            // Classify every observation, including ones a full bounded ledger
            // no longer retains, from the recorder's canonical projection. One
            // shared positive write decision (#754) applies identically on the
            // call and result edges, in every window including the same-pass
            // response: a known write qualifies even when its content is
            // unchanged, while reads, unknown commands and unknown tools never
            // qualify here. A real snapshot delta is judged independently by
            // the lifecycle, never by this per-observation decision.
            const reviewable = isReviewableToolObservation(observation);
            input.onToolObservation?.({ reviewable });
            if (!tracking) {
              if (reviewable) input.onQualifyingObservation?.({ event: observation, paths: observedPaths });
              return;
            }
            // Same-pass tracking: one decision per operation, after its result
            // boundary (or at settlement when the result never arrives).
            const key = observationKey(event);
            if (event.stage === "start") {
              // A buffered start or an independently running native child's
              // notification can arrive after the edit. The child does not
              // wait for this process to finish taking its prestate.
              const canCaptureBefore = !incompleteTargets && !event.delayed && event.childAgentId === undefined;
              const pre = boundaryObservations(canCaptureBefore ? observableIdentities(observedPaths) : []);
              const starts = observationStarts.get(key) ?? [];
              starts.push({ event: observation, paths: observedPaths, reviewable, pre });
              observationStarts.set(key, starts);
              // Returning the pending capture lets a caller that owns the
              // operation (or a test fixture) align its mutation with the
              // observation, while ordinary adapters keep their existing flow.
              return Promise.all(pre.values()).then(() => undefined);
            }
            const starts = observationStarts.get(key);
            const start = starts?.shift();
            if (starts && starts.length === 0) observationStarts.delete(key);
            if (!reviewable && !start?.reviewable) return;
            const paths = [...new Set([...(start?.paths ?? []), ...observedPaths])];
            // The result capture covers every known target from both edges, so
            // a target named only at the call is still verified afterwards; a
            // target named only at the result has no prestate and stays unknown.
            const post = boundaryObservations(incompleteTargets ? [] : [...(start?.pre.keys() ?? []), ...observableIdentities(observedPaths)]);
            pendingObservationEffects.push({ event: reviewable ? observation : start!.event, paths,
              ...(start ? { pre: start.pre } : {}), post });
            return Promise.all(post.values()).then(() => undefined);
          },
          // #93: the authoritative dispatch capture fires at the transport
          // delivery boundary. In-place dispatches name the in-place workspace
          // root; baseCommit stays empty (no captured base exists).
          onPromptDelivery: (delivery) => {
            if (delivery.prompt === lastDispatchedPrompt) return;
            lastDispatchedPrompt = delivery.prompt;
            const dispatch: SubtaskDispatchRecord = {
              provenance: "captured_at_dispatch",
              delivery: "written_to_transport",
              dispatchedAt: new Date().toISOString(),
              sentPrompt: delivery.prompt,
              worktreeRoot: input.workspaceRoot,
              baseCommit: "",
              inPlace: true,
              executorTurn: turnNumber,
              adapter: input.adapter.kind,
              model: input.adapter.model,
            };
            input.onUpdate?.({
              phase: "executing",
              message: "executor dispatch delivered: turn "
                + `${dispatch.executorTurn}`
                + `${dispatch.adapter ? ` via ${dispatch.adapter}` : ""}`
                + "; exact sent prompt and in-place workspace recorded at the transport delivery boundary (no captured base commit: writes happen directly in the workspace)",
              artifactDir: input.artifactDir,
              adapter: dispatch.adapter,
              model: dispatch.model,
              executorTurn: dispatch.executorTurn,
              dispatch,
            });
          },
          onProcessStart: async (process) => {
            const lifecycle = recordOperationChildProcess(input.operation, process.pid, process.processGroupId);
            const settlement: InPlaceChildProcessSettlement = {
              pid: process.pid,
              processGroupId: process.processGroupId,
            };
            childProcesses.push(settlement);
            childLifecycleBySettlement.set(settlement, lifecycle);
            attemptChildLifecycles.set(childKey(process), lifecycle);
            await writeOperationRecord(input.operation);
          },
          onProcessExit: async (process) => {
            const key = childKey(process);
            const lifecycle = attemptChildLifecycles.get(key);
            let matched: InPlaceChildProcessSettlement | undefined;
            if (lifecycle) {
              for (let index = childProcesses.length - 1; index >= 0; index -= 1) {
                const child = childProcesses[index]!;
                if (childLifecycleBySettlement.get(child)?.lifecycleId !== lifecycle.lifecycleId) continue;
                if (child.pid !== process.pid || child.exitedAt !== undefined) continue;
                if (process.processGroupId !== undefined && child.processGroupId !== process.processGroupId) continue;
                matched = child;
                break;
              }
            }
            if (matched) matched.exitedAt = new Date().toISOString();
            else unmatchedChildExit = true;
            if (lifecycle && recordOperationChildExit(input.operation, lifecycle)) {
              await writeOperationRecord(input.operation);
            }
            attemptChildLifecycles.delete(key);
          },
        });
      } catch (error) {
        thrown = error;
      } finally {
        await settleObservationEffects();
        input.onLiveControl?.(undefined);
      }

      if (input.signal?.aborted && (unmatchedChildExit || childProcesses.some((child) => child.exitedAt === undefined))) {
        // #310: a started child never reported a verified exit, so the writer
        // may still be live. Fail closed instead of releasing ownership as an
        // ordinary cancellation.
        retainOwner = true;
        attemptRecord.endedAt ??= new Date().toISOString();
        attemptRecord.outcome = "failed";
        const detail = turn?.failure?.message ?? (thrown === undefined ? undefined : thrown instanceof Error ? thrown.message : String(thrown));
        const incident = recordUnverifiedChildShutdown(input.operation, attemptRecord.attempt, detail);
        incidents.push(incident);
        await writeOperationRecord(input.operation);
        return { status: "failed", turn, error: incident.message, lastTurnNumber: turnNumber, incidents, childProcesses, unmatchedChildExit };
      }
      if (input.signal?.aborted) {
        attemptRecord.endedAt ??= new Date().toISOString();
        attemptRecord.outcome = "cancelled";
        input.operation.state = "cancelled";
        await writeOperationRecord(input.operation);
        return { status: "cancelled", turn, error: "Executor was cancelled.", lastTurnNumber: turnNumber, incidents, childProcesses, unmatchedChildExit };
      }

      const failure = classifyInPlaceFailure(turn, thrown);
      if (!failure) {
        attemptRecord.endedAt = new Date().toISOString();
        attemptRecord.outcome = "completed";
        attemptRecord.sessionId = turn?.session.id;
        input.operation.session = turn?.session;
        input.operation.state = "completed";
        await writeOperationRecord(input.operation);
        return { status: "completed", turn, lastTurnNumber: turnNumber, incidents, childProcesses, unmatchedChildExit };
      }

      session = turn?.session ?? session;
      input.operation.session = session;
      const repeatKey = `${failure.cause}:${failure.message}`;
      const repeatCount = (repeated.get(repeatKey) ?? 0) + 1;
      repeated.set(repeatKey, repeatCount);
      const incident = createIncident({
        attempt: attemptRecord.attempt,
        generation: input.operation.generation,
        cause: failure.cause,
        stage: failure.stage,
        message: failure.message,
        retryable: true,
      });
      incidents.push(incident);
      input.operation.incidents.push(incident);
      attemptRecord.endedAt = new Date().toISOString();
      attemptRecord.outcome = "retry";
      attemptRecord.incidentId = incident.incidentId;

      const compactionIncident = failure.cause === "interruption" || failure.cause === "compaction_error";
      const withinRepeatLimit = retryPolicy.maxSameIncidentRepeats > 0 && repeatCount <= retryPolicy.maxSameIncidentRepeats;
      const canRetry = compactionIncident
        ? withinRepeatLimit && compactionRecoveries < retryPolicy.maxSameIncidentRepeats
        : withinRepeatLimit && genericRetries < retryPolicy.maxRetries;
      if (!canRetry) {
        attemptRecord.outcome = "failed";
        input.operation.state = "paused_recoverable";
        await writeOperationRecord(input.operation);
        return { status: "failed", turn, error: failure.message, lastTurnNumber: turnNumber, incidents, childProcesses, unmatchedChildExit };
      }
      if (compactionIncident) compactionRecoveries += 1;
      else genericRetries += 1;
      input.operation.state = compactionIncident ? "compacting" : "retrying";
      await writeOperationRecord(input.operation);
      input.onUpdate?.({
        phase: "executing",
        message: compactionIncident ? "recovering interrupted compaction" : "retrying executor",
        artifactDir: input.artifactDir,
        adapter: input.adapter.kind,
        model: input.adapter.model,
      });
      if (!compactionIncident) {
        try {
          await inPlaceRetryDelay(retryPolicy.baseDelayMs, retryPolicy.maxDelayMs, retryPolicy.jitter, genericRetries, input.signal);
        } catch (delayError) {
          if (input.signal?.aborted) {
            return { status: "cancelled", error: "Executor was cancelled during retry backoff.", lastTurnNumber: turnNumber, incidents, childProcesses, unmatchedChildExit };
          }
          throw delayError;
        }
      }
      prompt = inPlaceRetryPrompt(failure.message, compactionIncident);
      recovery = {
        kind: compactionIncident ? "compaction" : "retry",
        compactBeforePrompt: compactionIncident,
      };
    }
  } finally {
    clearInterval(ownerHeartbeat);
    if (!retainOwner) releaseOperationOwner(input.operation);
    await writeOperationRecord(input.operation).catch(() => undefined);
  }
}
