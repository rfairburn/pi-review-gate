import type { ExecutionRetryPolicy } from "../config";
import { settleReadOnlyChild } from "../capture";
import { normalizeCandidate, type PriorCandidate } from "./wave-commits";
import type { WaveCaptureResult } from "./wave-repository";
import { workerMessagesForLaunch } from "./worker-message-context";
import { ExecutorLifecycleError, type ExecutorAdapter, type ExecutorRequest, type ExecutorTurn, type SubtaskDispatchRecord } from "./types";
import type { WorkerWorktree } from "./wave-worktrees";
import { computeRetryDelay } from "./retry-delay";
import {
  acquireOperationOwner,
  createIncident,
  markUnconfirmedCleanup,
  recordOperationChildExit,
  recordOperationChildProcess,
  recordUnverifiedChildShutdown,
  releaseOperationOwner,
  touchOperationOwner,
  writeOperationRecord,
  type ExecutionAttemptRecord,
  type ExecutionIncident,
  type OperationChildLifecycleIdentity,
  type OperationRecord,
  type RecoveryCheckpoint,
} from "./operation-record";

export interface RecoveredExecutorRun {
  status: "completed" | "failed" | "cancelled" | "critical";
  turn?: ExecutorTurn;
  error?: string;
  lastTurnNumber: number;
  checkpoint?: RecoveryCheckpoint;
  incidents: ExecutionIncident[];
}

export async function runExecutorWithRecovery(input: {
  adapter: ExecutorAdapter;
  request: Omit<ExecutorRequest, "turn" | "prompt" | "session">;
  prompt: string;
  startingTurn: number;
  session?: ExecutorRequest["session"];
  capture: WaveCaptureResult;
  worktree: WorkerWorktree;
  taskId: string;
  title: string;
  retryPolicy: ExecutionRetryPolicy;
  operation: OperationRecord;
  onRetry?: (message: string, turn: number) => void;
  /**
   * #93: invoked when an adapter reports actual prompt delivery at its
   * transport write/enqueue boundary (see `ExecutorRequest.onPromptDelivery`).
   * A failure before delivery — validation, adapter initialization, process
   * startup, or compaction — never publishes a record. Fired on the first
   * delivery and again whenever a later delivery carries a different prompt;
   * the caller owns retention.
   */
  onDispatch?: (record: SubtaskDispatchRecord) => void;
}): Promise<RecoveredExecutorRun> {
  const originalPrompt = input.prompt;
  let prompt = input.prompt;
  let session = input.session;
  let genericRetries = 0;
  let compactionRecoveries = 0;
  let totalAttempts = 0;
  let priorCheckpointCandidate: PriorCandidate | undefined;
  let checkpoint: RecoveryCheckpoint | undefined = input.operation.checkpoint;
  // Honor the durable operation checkpoint as the initial prior checkpoint:
  // its ref is verified strictly read-only and its commit is adopted whenever
  // the workspace still matches its tree, so recovery never mingles a new
  // candidate identity with the durable one.
  if (checkpoint?.verified) {
    priorCheckpointCandidate = {
      commitSha: checkpoint.commitSha,
      treeSha: checkpoint.treeSha,
      ref: checkpoint.ref,
    };
  }
  let recovery: ExecutorRequest["recovery"];
  const incidents: ExecutionIncident[] = [];
  const repeated = new Map<string, number>();
  // #93: last prompt actually delivered to the transport; capture fires only
  // on real delivery boundaries and when the text genuinely changes.
  let lastDispatchedPrompt: string | undefined;

  acquireOperationOwner(input.operation);
  await writeOperationRecord(input.operation);
  // #310: an unverified child shutdown keeps the owner lease active.
  let retainOwner = false;
  const ownerHeartbeat = setInterval(() => {
    touchOperationOwner(input.operation);
    void writeOperationRecord(input.operation).catch(() => undefined);
  }, 5_000);
  ownerHeartbeat.unref?.();
  try {
    for (;;) {
    totalAttempts += 1;
    const turnNumber = input.startingTurn + totalAttempts - 1;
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

    let turn: ExecutorTurn | undefined;
    let thrown: unknown;
    const childLifecycles = new Map<string, OperationChildLifecycleIdentity>();
    const childKey = (process: { pid: number; processGroupId?: number }) =>
      `${process.pid}:${process.processGroupId === undefined ? "none" : process.processGroupId}`;
    try {
      turn = await input.adapter.run({
        workerMessages: workerMessagesForLaunch(input.adapter.kind),
        ...input.request,
        prompt,
        turn: turnNumber,
        session,
        recovery,
        // #93: authoritative dispatch capture at the actual delivery boundary.
        // The prompt here already contains every wrapper, path rewrite,
        // pre-start steering incorporation, and recovery composition, but the
        // record is published only when the adapter's transport accepts the
        // write — validation, adapter-initialization, startup, and compaction
        // failures before delivery never publish a sent record or update a
        // card. Turn ACK and task compliance remain separate facts recorded
        // elsewhere.
        onPromptDelivery: (delivery) => {
          if (delivery.prompt === lastDispatchedPrompt) return;
          lastDispatchedPrompt = delivery.prompt;
          input.onDispatch?.({
            provenance: "captured_at_dispatch",
            delivery: "written_to_transport",
            dispatchedAt: new Date().toISOString(),
            sentPrompt: delivery.prompt,
            worktreeRoot: input.worktree.worktreeRoot,
            baseCommit: input.capture.baseCommit,
            executorTurn: turnNumber,
            adapter: input.adapter.kind,
            model: input.adapter.model,
          });
        },
        onProcessStart: async (process) => {
          const lifecycle = recordOperationChildProcess(input.operation, process.pid, process.processGroupId);
          childLifecycles.set(childKey(process), lifecycle);
          await writeOperationRecord(input.operation);
          await input.request.onProcessStart?.(process);
        },
        onProcessExit: async (process) => {
          const key = childKey(process);
          const lifecycle = childLifecycles.get(key);
          if (lifecycle && recordOperationChildExit(input.operation, lifecycle)) {
            await writeOperationRecord(input.operation);
          }
          await input.request.onProcessExit?.(process);
          // A callback held across a newer lifecycle must not clear its entry.
          if (childLifecycles.get(key) === lifecycle) childLifecycles.delete(key);
        },
      });
    } catch (error) {
      thrown = error;
    } finally {
      input.request.onLiveControl?.(undefined);
    }

    if (childLifecycles.size > 0) {
      // A started child never reported verified cleanup (including bounded
      // timeout/drain or persistence failure), so the writer may still be
      // live. Never checkpoint, retry, or release its ownership.
      retainOwner = true;
      attemptRecord.endedAt ??= new Date().toISOString();
      attemptRecord.outcome = "failed";
      const detail = turn?.failure?.message ?? (thrown === undefined ? undefined : thrown instanceof Error ? thrown.message : String(thrown));
      const incident = recordUnverifiedChildShutdown(input.operation, attemptRecord.attempt, detail);
      incidents.push(incident);
      // The lifecycle callback may be stuck in this record's serialized write
      // tail. Queue the terminal snapshot in order, but do not rejoin that
      // timed-out publication here (or in finally). Neither a pending nor a
      // rejected publication proves persistence or permits owner release.
      const error = `${incident.message} Terminal operation-record persistence is unconfirmed; ordered publication remains best-effort.`;
      void writeOperationRecord(input.operation).catch(() => undefined);
      return { status: "critical", turn, error, lastTurnNumber: turnNumber, checkpoint, incidents };
    }

    if (input.request.signal?.aborted) {
      // #165: post-turn aborts settle through the shared cancellation path.
      return await settleCancellation(input, attemptRecord, turnNumber, priorCheckpointCandidate, checkpoint, incidents, "Executor was cancelled.");
    }

    const failure = classifyFailure(turn, thrown);
    if (!failure) {
      attemptRecord.endedAt = new Date().toISOString();
      attemptRecord.outcome = "completed";
      attemptRecord.sessionId = turn?.session.id;
      input.operation.session = turn?.session;
      input.operation.state = "running";
      for (const incident of incidents) {
        if (!incident.resolvedAt) {
          incident.resolvedAt = new Date().toISOString();
          incident.resolution = "executor_recovered";
        }
      }
      await writeOperationRecord(input.operation);
      return {
        status: "completed",
        turn,
        lastTurnNumber: turnNumber,
        checkpoint,
        incidents,
      };
    }

    session = turn?.session ?? session;
    input.operation.session = session;
    // #971: a model deadline keeps one stable retry bucket however much phase
    // detail its incident carries, so richer diagnostics cannot hand the same
    // timeout a fresh `maxSameIncidentRepeats` allowance for each phase. Every
    // other cause keeps its message-derived bucket unchanged, and the incident
    // itself still retains the full actionable detail.
    const repeatKey = failure.cause === "timeout"
      ? `${failure.cause}:executor deadline elapsed`
      : `${failure.cause}:${failure.message}`;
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

    try {
      const created = await createVerifiedCheckpoint(input, attemptRecord, priorCheckpointCandidate);
      priorCheckpointCandidate = created.candidateIdentity;
      checkpoint = created.checkpoint;
      input.operation.checkpoint = checkpoint;
    } catch (error) {
      markUnconfirmedCleanup(incident, error);
      incident.retryable = false;
      incident.terminalCode = "recovery_state_corrupt_or_unverifiable";
      const checkpointError = error instanceof Error ? error.message : String(error);
      input.operation.state = "failed_critical";
      attemptRecord.outcome = "failed";
      await writeOperationRecord(input.operation);
      return {
        status: "critical",
        error: `${failure.message}; the recovery checkpoint could not be created or verified. ${checkpointError}`,
        lastTurnNumber: turnNumber,
        checkpoint,
        incidents,
      };
    }

    const compactionIncident = failure.cause === "interruption" || failure.cause === "compaction_error";
    const repeatLimit = input.retryPolicy.maxSameIncidentRepeats;
    const withinRepeatLimit = repeatLimit > 0 && repeatCount <= repeatLimit;
    const canRetry = compactionIncident
      ? withinRepeatLimit && compactionRecoveries < repeatLimit
      : withinRepeatLimit && genericRetries < input.retryPolicy.maxRetries;

    if (!canRetry) {
      attemptRecord.outcome = "failed";
      input.operation.state = "paused_recoverable";
      await writeOperationRecord(input.operation);
      return {
        status: "failed",
        turn,
        error: failure.message,
        lastTurnNumber: turnNumber,
        checkpoint,
        incidents,
      };
    }

    if (compactionIncident) compactionRecoveries += 1;
    else genericRetries += 1;
    input.operation.state = compactionIncident ? "compacting" : "retrying";
    input.operation.generation += turn?.code === null ? 1 : 0;
    await writeOperationRecord(input.operation);
    input.onRetry?.(
      `${compactionIncident ? "recovering interrupted compaction" : "retrying executor"} ` +
        `(${compactionIncident ? compactionRecoveries : genericRetries}/${compactionIncident ? repeatLimit : input.retryPolicy.maxRetries})`,
      turnNumber + 1,
    );

    if (!compactionIncident) {
      try {
        await retryDelay(input.retryPolicy, genericRetries, input.request.signal);
      } catch (error) {
        if (input.request.signal?.aborted) {
          // #165: an abort during retry backoff is a verified cancellation of
          // the whole task, not another executor failure. Settle through the
          // shared cancellation path so the prior failure incident and the
          // verified checkpoint are retained and the operation settles
          // cancelled instead of throwing out of the recovery loop (which the
          // lifecycle recorded as executor_error and mapped to
          // paused_recoverable in the durable operation record).
          return await settleCancellation(
            input,
            attemptRecord,
            turnNumber,
            priorCheckpointCandidate,
            checkpoint,
            incidents,
            "Executor was cancelled during retry backoff.",
          );
        }
        throw error;
      }
    }
    prompt = recoveryPrompt(failure.message, compactionIncident, checkpoint, originalPrompt);
    recovery = {
      kind: compactionIncident ? "compaction" : "retry",
      compactBeforePrompt: compactionIncident,
    };
    }
  } finally {
    clearInterval(ownerHeartbeat);
    if (!retainOwner) {
      releaseOperationOwner(input.operation);
      await writeOperationRecord(input.operation);
    }
  }
}

/**
 * #165: shared cancellation settlement for every abort site in the recovery
 * loop — after a turn and during retry backoff. Verifies a checkpoint of the
 * retained workspace (fail-closed: an unverifiable checkpoint settles
 * `failed_critical` with a `cancellation_checkpoint` incident, never a silent
 * cancel), marks the operation cancelled, and returns the run with every
 * prior incident retained. The cancellation itself records no incident.
 */
async function settleCancellation(
  input: Parameters<typeof runExecutorWithRecovery>[0],
  attemptRecord: ExecutionAttemptRecord,
  turnNumber: number,
  priorCheckpointCandidate: PriorCandidate | undefined,
  checkpoint: RecoveryCheckpoint | undefined,
  incidents: ExecutionIncident[],
  cancelledMessage: string,
): Promise<RecoveredExecutorRun> {
  // A turn abort leaves the live attempt unfinished; a backoff abort lands
  // after the attempt already ended in a retryable failure, so its end stamp
  // is kept and only the settlement outcome is restamped.
  attemptRecord.endedAt ??= new Date().toISOString();
  attemptRecord.outcome = "cancelled";
  try {
    const created = await createVerifiedCheckpoint(input, attemptRecord, priorCheckpointCandidate);
    checkpoint = created.checkpoint;
    input.operation.checkpoint = checkpoint;
    input.operation.state = "cancelled";
    await writeOperationRecord(input.operation);
  } catch (error) {
    input.operation.state = "failed_critical";
    attemptRecord.outcome = "failed";
    const message = error instanceof Error ? error.message : String(error);
    const incident = createIncident({
      attempt: attemptRecord.attempt,
      generation: input.operation.generation,
      cause: "workspace_error",
      stage: "cancellation_checkpoint",
      message: `Executor was cancelled, but its workspace checkpoint could not be verified: ${message}`,
      retryable: false,
      terminalCode: "recovery_state_corrupt_or_unverifiable",
    });
    markUnconfirmedCleanup(incident, error);
    incidents.push(incident);
    input.operation.incidents.push(incident);
    await writeOperationRecord(input.operation);
    return {
      status: "critical",
      error: incident.message,
      lastTurnNumber: turnNumber,
      checkpoint,
      incidents,
    };
  }
  return {
    status: "cancelled",
    error: cancelledMessage,
    lastTurnNumber: turnNumber,
    checkpoint,
    incidents,
  };
}

async function createVerifiedCheckpoint(
  input: Parameters<typeof runExecutorWithRecovery>[0],
  attemptRecord: ExecutionAttemptRecord,
  priorCheckpointCandidate?: PriorCandidate,
): Promise<{ candidateIdentity: PriorCandidate; checkpoint: RecoveryCheckpoint }> {
  const candidate = await normalizeCandidate(
    input.capture,
    input.worktree.worktreeRoot,
    input.taskId,
    input.title,
    priorCheckpointCandidate,
  );
  const candidateIdentity: PriorCandidate = {
    commitSha: candidate.commitSha,
    treeSha: candidate.treeSha,
    ref: candidate.candidateRef,
  };
  return {
    candidateIdentity,
    checkpoint: {
      checkpointId: `${input.operation.operationId}:${attemptRecord.attempt}`,
      commitSha: candidate.commitSha,
      treeSha: candidate.treeSha,
      // New checkpoints pin the immutable, content-addressed candidate
      // snapshot ref. Mutable legacy recovery refs are never written again.
      ref: candidate.candidateRef,
      differsFromBase: candidate.differsFromBase,
      createdAt: new Date().toISOString(),
      verified: true,
      changedPaths: await changedPaths(input.capture.repositoryPath, input.capture.baseCommit, candidate.commitSha),
    },
  };
}

async function changedPaths(repositoryPath: string, base: string, candidate: string): Promise<string[]> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const result = await settleReadOnlyChild(promisify(execFile)("git", ["diff", "--name-only", "-z", base, candidate], {
    cwd: repositoryPath,
    timeout: 30_000,
  }));
  return result.stdout.split("\0").filter(Boolean);
}

function classifyFailure(
  turn: ExecutorTurn | undefined,
  thrown: unknown,
): { cause: ExecutionIncident["cause"]; stage: string; message: string } | undefined {
  if (thrown !== undefined) {
    if (thrown instanceof ExecutorLifecycleError) {
      return {
        cause: thrown.category === "compaction" ? "compaction_error" : thrown.category === "interruption" ? "interruption" : thrown.category === "protocol" ? "protocol_error" : "process_exit",
        stage: thrown.category === "compaction" ? "compacting" : "executor",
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
  if (turn.timedOut) {
    // #971: the generic timeout cause and stage are unchanged, but a deadline
    // that elapsed while the adapter was waiting for settlement carries that
    // actionable phase detail into the retained incident instead of discarding
    // it. Operation ownership, checkpoint policy, and retry classification are
    // untouched; a timeout is still a timeout and still never reaches review.
    const detail = turn.failure?.message?.trim();
    const bounded = detail === undefined || detail.length <= 1_000 ? detail : `${detail.slice(0, 999)}…`;
    return {
      cause: "timeout",
      stage: "executor",
      message: bounded ? `Executor timed out. ${bounded}` : "Executor timed out.",
    };
  }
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

function recoveryPrompt(message: string, compaction: boolean, checkpoint: RecoveryCheckpoint, originalPrompt: string): string {
  const lines = compaction
    ? [
      "The previous executor turn was intentionally interrupted for context compaction.",
      "Resume this same task from the durable session summary and current workspace state.",
      "Do not restart, revert, or repeat completed exploration. Continue from where the interrupted turn stopped.",
    ]
    : [
      "The previous executor attempt was interrupted by an infrastructure or provider failure.",
      "Continue the same task from the preserved workspace state. Do not discard or duplicate completed changes.",
    ];
  lines.push(
    `Previous incident: ${message}`,
    `Recovery checkpoint: ${checkpoint.commitSha}`,
    "Finish the requested implementation and verification, then provide the normal final summary.",
    "",
    "Original bounded task (authoritative if this adapter could not restore conversational context):",
    originalPrompt,
  );
  return lines.join("\n");
}

async function retryDelay(policy: ExecutionRetryPolicy, retry: number, signal?: AbortSignal): Promise<void> {
  if (policy.baseDelayMs === 0) return;
  const delay = computeRetryDelay(policy.baseDelayMs, policy.maxDelayMs, policy.jitter, retry);
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Operation cancelled."));
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}
