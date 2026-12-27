import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  PROCESS_TREE_CLEANUP_GRACE_MS,
  processTreeTerminator,
  waitForPromiseBounded,
  type BoundedProcessClose,
  type ProcessRunResult,
} from "../../adapters/process";
import { ADMITTED_PI_LABEL, DEFAULT_PI_COMMAND, createAdmittedPiOutputRedactor, redactAdmittedPiPath, resolvePiLaunchSpawn, translatePiLaunchSpawnError, type PiLaunchCommand } from "../../pi-invocation";
import { BoundedTextAccumulator, MEBIBYTE } from "../../jsonl";
import { extractReviewTextFromPiJsonl, PiJsonlReviewExtractor } from "../../usage";
import { writeExecutorArtifacts } from "../artifacts";
import { PiJsonlActivityExtractor } from "../progress";
import { currentWatchObserver, type WatchObserver } from "../watch-events";
import { parseWorkerMessage, WORKER_MESSAGE_SUBMITTED, WORKER_MESSAGE_TOOL_NAME } from "../worker-message";
import { ExecutorLifecycleError, type ExecutorAdapter, type ExecutorInteractionAcknowledgement, type ExecutorRequest, type ExecutorTurn } from "../types";
import type { ThinkingLevel } from "../../config";
import { BackgroundProcessReadiness } from "../../background-process-readiness";
import type { TrackedBackgroundProcess } from "../../background-process-readiness";
import { assertNoPiToolPolicyArgs } from "../../pi-tool-policy";
import { verifyWindowsProcessLineage } from "../windows-process-lineage";
import {
  EXECUTOR_TOOL_CATALOG_ENV,
  createExecutorToolCatalog,
  createPiWorkerToolCatalog,
  piWorkerToolArgs,
  rejectPreCutoverRequestFields,
  type ExecutorToolCatalog,
} from "../tool-catalog";
import {
  PI_SETTLEMENT_CHILD_ENV,
  PI_SETTLEMENT_PATH_ENV,
  PI_SETTLEMENT_SECRET_ENV,
  PI_SETTLEMENT_SESSION_ENV,
  awaitPiSettlementReceipt,
  createPiSettlementBootstrap,
  piSettlementEnvironment,
  removePiSettlementReceipt,
  type PiSettlementBootstrap,
} from "../pi-settlement-receipt";
import { isRecord } from "../../record-guard";
import { isValidNativeSessionFile } from "../../session-host/protocol";
import {
  createToolProtectionBootstrap,
  TOOL_PROTECTION_BOOTSTRAP_ENV,
  type ToolProtectionLaunchPin,
} from "../../tool-protection/coordinator";

export interface PiExecutorOptions {
  model: string;
  thinkingLevel?: ThinkingLevel;
  command?: string;
  /**
   * #682: trusted host-admitted Pi CLI (launch-only, never persisted). When
   * set it replaces `command` for every child of this adapter (turns and
   * compaction recovery) and resolves through the admitted spawn rules.
   */
  admittedCommand?: string;
  args?: string[];
  timeoutMs?: number;
  /** Test/embedding override; otherwise bounded by the remaining executor deadline. */
  settlementTimeoutMs?: number;
  /**
   * Parent-pinned tool-protection snapshot. Absent only for a direct embedding
   * or test construction that did not go through the executor factory; real
   * delegated Pi launches always carry it (including an explicit Off pin).
   */
  toolProtection?: ToolProtectionLaunchPin;
  /**
   * #596 part 2: TEST/EMBEDDING override for the blocked-settlement attention
   * grace only — how long a background blocker must stay continuously
   * unverifiable before one actionable notice is surfaced to the orchestrator.
   * It shortens (or lengthens) the notice delay and nothing else: it never
   * changes what the notice claims, what it wakes, or the fact that run()
   * keeps waiting. Absent uses the production default.
   */
  backgroundAttentionGraceMs?: number;
}

// Successful settlement leaves a live browser. Terminal cleanup gets its
// existing shutdown window, then a separate bounded tree-cleanup/close drain.
const PI_EXECUTOR_TERMINAL_SHUTDOWN_MS = 15_000;
const PI_EXECUTOR_TERMINAL_CLEANUP_MS = 2_000 + PROCESS_TREE_CLEANUP_GRACE_MS;
// #971: how long the run's teardown waits for a streaming interruption that is
// still awaiting its acknowledgement. It is deliberately independent of the
// model deadline, which a genuinely live job can keep moving.
const PI_EXECUTOR_INTERRUPTION_HOLD_MS = 2_000;
const PI_RPC_ROOT_EXIT_DRAIN_MS = 100;

/** The rejection `PiRpc.terminate()` gives requests and waiters it cancels:
 *  local teardown, never an answer from the child. */
class PiRpcTerminationRequestedError extends Error {}

// #596 part 2: how long a background blocker must stay continuously
// unverifiable before the orchestrator is told once, and the bounds of the
// notice text itself. The decision is made on the readiness samples the loop
// already takes, so there is no probe interval or probe deadline here.
const BACKGROUND_SETTLEMENT_ATTENTION_GRACE_MS = 15_000;
const BACKGROUND_ATTENTION_MAX_JOBS = 8;
const BACKGROUND_ATTENTION_MIN_ENTRY = 8;
const BACKGROUND_ATTENTION_MAX_ID = 60;
const BACKGROUND_ATTENTION_MAX_LABEL = 80;
const BACKGROUND_ATTENTION_MAX_CHARS = 1_200;

export class PiExecutorAdapter implements ExecutorAdapter {
  readonly kind = "pi-model";
  readonly toolEventObservability = {
    mode: "structured",
    description: "Pi RPC tool_execution_start/end events expose named tool inputs and results; delivery may race the child mutation, so prior state is not verified.",
  } as const;
  readonly model: string;

  constructor(private readonly options: PiExecutorOptions) {
    this.model = options.model;
  }

  private launchCommand(): PiLaunchCommand {
    return this.options.admittedCommand !== undefined
      ? { command: this.options.admittedCommand, admitted: true }
      : { command: this.options.command ?? DEFAULT_PI_COMMAND, admitted: false };
  }

  async run(request: ExecutorRequest): Promise<ExecutorTurn> {
    const observe = currentWatchObserver();
    assertNoPiToolPolicyArgs(this.options.args ?? [], "Pi executor arguments");
    const launch = this.launchCommand();
    rejectPreCutoverRequestFields(request);
    const thinkingLevel = this.options.thinkingLevel ?? "high";
    if (!request.executorToolCatalog) {
      throw new Error("Pi executor launch requires an authoritative executor tool catalog for native --tools enforcement.");
    }
    const durableToolCatalog = createExecutorToolCatalog(
      request.executorToolCatalog.allowedToolCatalog,
      request.executorToolCatalog.initialActiveTools,
      request.executorToolCatalog.launchToolRule,
    );
    const workerCatalog = createPiWorkerToolCatalog(durableToolCatalog);
    // This is a launch-local capability, not a recursive delegation control or
    // a persisted grant that can survive a settings change on continuation.
    const toolCatalog = request.workerMessages ? createExecutorToolCatalog(
      [...workerCatalog.allowedToolCatalog, WORKER_MESSAGE_TOOL_NAME],
      [...workerCatalog.initialActiveTools, WORKER_MESSAGE_TOOL_NAME],
      workerCatalog.launchToolRule,
    ) : workerCatalog;
    // The native CLI allowlist remains the hard launch boundary (see
    // piWorkerToolArgs); the extension receives the validated initial subset
    // and any launch tool rule through a private child environment bootstrap.
    const toolArgs = piWorkerToolArgs(toolCatalog);
    const sessionId = request.session?.id ?? randomUUID();
    // Pi resolves fresh sessions; continuation uses the child's recorded file.
    const resumeSessionFile = request.session === undefined
      ? undefined
      : nativeSessionPath(request.session.file, request.cwd, request.session.id);
    if (request.recovery?.compactBeforePrompt) {
      if (resumeSessionFile === undefined) {
        throw new Error("Cannot compact an interrupted executor without its durable session id and native session file.");
      }
      request.onUpdate?.("reopening executor session for context compaction");
      try {
        await compactInterruptedSession({
          launch,
          model: this.options.model,
          thinkingLevel,
          sessionId,
          sessionFile: resumeSessionFile,
          cwd: request.cwd,
          args: childArgs(this.options.args ?? [], toolArgs),
          timeoutMs: Math.min(this.options.timeoutMs ?? 1_800_000, 300_000),
          env: executorEnv(toolCatalog, this.options.toolProtection),
          signal: request.signal,
          onProcessStart: request.onProcessStart,
          onProcessExit: request.onProcessExit,
        });
      } catch (error) {
        if (request.signal?.aborted) throw error;
        throw new ExecutorLifecycleError(
          "compaction",
          `Explicit executor compaction recovery failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      request.onUpdate?.("context compaction completed; resuming executor");
    }
    // #682: identity unless this launch uses an admitted Pi CLI. Complete JSONL
    // lines redact at extraction; the live RPC transport is left untouched.
    const redact = createAdmittedPiOutputRedactor(launch.admitted ? launch.command : undefined);
    const extractor = new PiJsonlReviewExtractor(redact);
    const activity = new PiJsonlActivityExtractor((message) => request.onUpdate?.(redact(message)));
    const args = [
      "--model", this.options.model,
      "--mode", "rpc",
      "--thinking", thinkingLevel,
      ...(resumeSessionFile !== undefined ? ["--session", resumeSessionFile] : ["--session-id", sessionId]),
      ...childArgs(this.options.args ?? [], toolArgs),
    ];
    const timeoutMs = this.options.timeoutMs ?? 1_800_000;
    const settlementBootstrap = createPiSettlementBootstrap(request.artifactDir, sessionId);
    // The identity is random, but remove only this exact parent-owned path so
    // an impossible stale collision can never satisfy the new child.
    await removePiSettlementReceipt(settlementBootstrap);
    // #204: alias-independent default `pi` launch; Windows npm pi.cmd is
    // invoked through the shared cmd.exe spec without inspecting its contents.
    const childEnv = executorEnv(toolCatalog, this.options.toolProtection, settlementBootstrap);
    const invocation = resolvePiLaunchSpawn(launch, args, childEnv);
    if (!invocation.ok) throw new Error(invocation.error);
    // Only the POSIX pass-through keeps the bare `pi` name; a missing default
    // Pi CLI there surfaces as an actionable diagnostic instead of raw ENOENT.
    const isDefaultPiPassThrough = !launch.admitted && invocation.file === DEFAULT_PI_COMMAND;
    const proc = spawn(invocation.file, invocation.args, {
      cwd: request.cwd,
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const identity = proc.pid === undefined ? undefined : {
      pid: proc.pid,
      processGroupId: process.platform === "win32" ? undefined : proc.pid,
    };
    if (invocation.windowsVerbatimArguments) {
      // cmd.exe is the owned cleanup/lifecycle root, not the actual Pi Node
      // process. The first signed child receipt must prove native process
      // ancestry before binding its PID; the callback remains parent-only, and
      // a refusal carries only a fixed sanitized stage appended to the existing
      // receipt wording (issue #335 diagnosis) — never query output or paths.
      settlementBootstrap.verifySpawnedPid = (pid) => verifyWindowsProcessLineage(proc, pid);
    } else {
      // Direct spawns bind the known child PID exactly as before.
      settlementBootstrap.pid = proc.pid;
    }
    // Observe the child lifecycle before awaiting durable PID persistence
    // (#231): a fast-exiting child can emit 'close' while onProcessStart is
    // still pending, and PiRpc must already be listening for that event so
    // the turn settles from the real exit instead of hanging. The delivery
    // barrier is retained: no prompt is written until after onProcessStart
    // resolves (the first RPC write happens below).
    const backgroundReadiness = new BackgroundProcessReadiness();
    const rpc = new PiRpc(proc, backgroundReadiness, (chunk) => {
      extractor.push(chunk);
      activity.push(chunk);
    }, (error) => translatePiLaunchSpawnError(error, launch.admitted, isDefaultPiPassThrough), request.onToolObservation, observe, redact, request.workerMessages);
    const rootExit = rpc.rootExited();
    let rootExitObserved = false;
    void rootExit.then(() => { rootExitObserved = true; });
    let lifecycleStart: Promise<void> | undefined;
    let lifecycleStartError: unknown;
    let lifecycleCompletion: Promise<void> | undefined;
    let timedOut = false;
    let aborted = false;
    let interruptedByControl = false;
    // A streaming interruption sends `abort` and then waits for the abort
    // response, the settlement it produces, and the child close. While it is
    // in flight the run must not tear the transport down, or a successful
    // abort is reported as a failed interruption (#971).
    const streamingInterruptions = new Set<Promise<void>>();
    let startupReady = false;
    let cancelStartup!: () => void;
    const startupCancelled = new Promise<void>((resolvePromise) => { cancelStartup = resolvePromise; });
    // Turn-interrupt steering handoff (issue #63): held from the start of a
    // steering delivery until its transport acceptance. During that window an
    // interrupted session can briefly look idle, so run() must not settle on
    // pre-steering text in between.
    const steerHandoff = (() => {
      let pending = false;
      let waiter: (() => void) | undefined;
      return {
        begin: (): void => { pending = true; },
        end: (): void => { pending = false; waiter?.(); waiter = undefined; },
        isPending: (): boolean => pending,
        wait: async (): Promise<void> => {
          while (pending) await new Promise<void>((resolvePromise) => { waiter = resolvePromise; });
        },
      };
    })();
    // #596: the settlement generation current when the latest accepted
    // steering delivery was sent. Until a later `agent_end`, the turn that
    // delivery produces (or joined) is pending or active, even before its own
    // start event arrives, so a blocked-settlement notice stays quiet.
    let steerSettlesAfter: number | undefined;
    // #971: the child's final-settlement ordinal already current when the
    // latest accepted steering delivery was sent. That delivery is satisfied
    // only by a LATER final settlement matched by a verified receipt: a bare
    // low-level `agent_end` (a retry or continuation boundary) can clear the
    // active-turn flag without any settlement, and must not let completion
    // fall back to pre-steering authority.
    let steerAuthorityFloor: number | undefined;
    // Set synchronously with run()'s completion break so a steer starting
    // after it fails truthfully instead of acknowledging into a finishing
    // run (issue #63).
    let completing = false;
    let protocolFailure: string | undefined;
    const appendProtocolFailure = (failure: string): void => {
      if (!protocolFailure) protocolFailure = failure;
      else if (!protocolFailure.includes(failure)) protocolFailure = `${protocolFailure} ${failure}`;
    };
    let cleanupFailure: string | undefined;
    let interruptionShutdownDeadline: number | undefined;
    let finalText = "";
    // #971: the observation the completion handoff was accepted on. PiRpc
    // keeps consuming lifecycle and ShellStart records while the child shuts
    // down, so this is re-checked once the stdout drain has finished.
    let acceptedObservation: {
      lifecycleRevision: number;
      finalSettled: number;
      ownershipRevision: number;
    } | undefined;
    let timeoutDeadline = Date.now() + timeoutMs;
    // #971: terminal teardown must stop receipt filesystem polling too. Killing
    // the child rejects pending RPC requests but cannot interrupt a poll that is
    // parked on the receipt slot, so the claim gets its own teardown signal in
    // addition to the caller's, and the teardown path drains it before removing
    // the slot.
    const settlementStop = new AbortController();
    const settlementSignal = request.signal === undefined
      ? AbortSignal.any([settlementStop.signal, rpc.protocolSignal])
      : AbortSignal.any([request.signal, settlementStop.signal, rpc.protocolSignal]);
    // #971: the receipt poll and the periodic timer must make the same deadline
    // decision. The poll can reach the model deadline between timer ticks, and a
    // plain protocol failure there would lose the settlement phase and land in the
    // protocol retry bucket instead of the stable model-timeout bucket.
    const refreshModelDeadlineForBackgroundWork = (): boolean => {
      if (!startupReady || backgroundReadiness.snapshot().running.length === 0 || rootExitObserved
        || aborted || request.signal?.aborted
        || interruptedByControl || rpc.terminationWasRequested) return false;
      timeoutDeadline = Date.now() + timeoutMs;
      return true;
    };
    const expireModelDeadline = (): void => {
      timedOut = true;
      if (!startupReady) cancelStartup();
      rpc.terminate();
    };
    // #971: one receipt consumer per child. The slot claim is one-shot on disk,
    // so two waits that need the same settlement — the run loop following a
    // busy replacement and an interruption whose abort publishes it — must not
    // each claim it: at most one claim is in flight for this child, and every
    // verified generation it yields is shared with every waiter whose own
    // final-generation requirement that generation satisfies.
    const verifiedSettlementGenerations: number[] = [];
    const settlementObservers = new Set<() => void>();
    let settlementClaim: Promise<void> | undefined;
    let settlementClaimFailure: unknown;
    const highestVerifiedSettlement = (): number => verifiedSettlementGenerations.length === 0
      ? 0
      : verifiedSettlementGenerations[verifiedSettlementGenerations.length - 1] as number;
    const notifySettlementObservers = (): void => {
      for (const wake of [...settlementObservers]) wake();
    };
    const startSettlementClaim = (): void => {
      if (settlementClaim !== undefined) return;
      settlementClaimFailure = undefined;
      settlementClaim = (async () => {
        // #971: the effective model deadline moves while a genuinely live job
        // blocks readiness, so the receipt wait is bounded by that deadline as it
        // moves rather than by the budget frozen when the claim started. An
        // explicit settlement cap stays an absolute cap for this claim, and an
        // invalid, malformed, forged, or foreign receipt still rejects
        // immediately: only the poller's own expired window is re-armed, and only
        // while the effective deadline has genuinely moved out. The claim stays
        // single-flight across those re-arms.
        const explicitCap = this.options.settlementTimeoutMs;
        const claimStartedAt = Date.now();
        const effectiveDeadline = (): number => explicitCap === undefined
          ? timeoutDeadline
          : Math.min(timeoutDeadline, claimStartedAt + explicitCap);
        const expiredPollWindow = (error: unknown): boolean => error instanceof Error
          && error.message === "Pi executor settlement acknowledgement was not received before its bounded deadline.";
        try {
          for (;;) {
            const remaining = Math.max(1, Math.floor(effectiveDeadline() - Date.now()));
            try {
              const generation = await awaitPiSettlementReceipt(
                settlementBootstrap,
                highestVerifiedSettlement(),
                remaining,
                settlementSignal,
              );
              verifiedSettlementGenerations.push(generation);
              return;
            } catch (error) {
              if (expiredPollWindow(error)) {
                // The poll owns the deadline decision here: an explicit
                // settlement cap that expires first stays a receipt failure,
                // while the model deadline expiring with no live job behind it
                // expires the model deadline exactly as the timer would.
                if (Date.now() >= timeoutDeadline && !refreshModelDeadlineForBackgroundWork()) {
                  expireModelDeadline();
                }
                if (Date.now() < effectiveDeadline()) continue;
              }
              settlementClaimFailure = error;
              return;
            }
          }
        } finally {
          settlementClaim = undefined;
          notifySettlementObservers();
        }
      })();
    };
    const waitForVerifiedSettlement = async (after: number): Promise<number> => {
      for (;;) {
        const match = verifiedSettlementGenerations.find((generation) => generation > after);
        if (match !== undefined) return match;
        if (settlementClaim === undefined) {
          if (settlementClaimFailure !== undefined) throw settlementClaimFailure;
          startSettlementClaim();
        }
        await new Promise<void>((resolvePromise) => {
          const wake = (): void => {
            settlementObservers.delete(wake);
            resolvePromise();
          };
          settlementObservers.add(wake);
        });
      }
    };
    // Highest settlement generation run() has authenticated as a clean state.
    // It is a signed-receipt generation, which is the same ordinal sequence as
    // the child's `agent_settled` events, so completion can ask directly
    // whether any final settlement is still unauthenticated (#971).
    // New waits anchor after it so an already-settled steered replacement is
    // re-authenticated from its own receipts instead of waiting for a turn
    // that will not come (issue #63).
    let authenticatedSettlementGeneration = 0;
    // Lifecycle-end hint ordinal consumed by the last authenticated
    // settlement. Waits anchor on this hint ordinal, never on an authority
    // ordinal, so a hint that already arrived is never skipped (#971).
    let authenticatedHintCursor = 0;
    let lastSettlementAcknowledged = false;
    // Which settlement step the run is currently in, so a deadline that elapses
    // mid-wait reports where it elapsed (#971).
    let settlementPhase = "the prompted turn's settlement";
    const settlementAcknowledgements = new Map<string, Promise<void>>();
    const waitForAuthenticatedSettlement = async (after: number, receiptAfter?: number): Promise<void> => {
      const receiptAnchor = receiptAfter ?? authenticatedSettlementGeneration;
      let acknowledgement = settlementAcknowledgements.get(`${after}:${receiptAnchor}`);
      if (!acknowledgement) {
        acknowledgement = (async () => {
          // #971: the hint cursor is advanced synchronously immediately after
          // each wake. Sampling it after an asynchronous probe instead let a
          // replacement `agent_end`/`agent_settled` that arrived during that
          // probe fall inside the new anchor, so the wait then blocked for a
          // turn that had already settled — the reported unbounded stall.
          let hintCursor = after;
          let receiptFloor = receiptAnchor;
          for (;;) {
            if (hintCursor > after && rpc.hasLifecycleAfterFinalSettlement) {
              // A turn started after the settlement this wait is trying to
              // acknowledge, and that newer turn has not settled yet. Ask where
              // the executor stands and report that sample: the wait is then
              // observable instead of silently blocked on a settlement the
              // active turn has not produced, and the active turn's own receipt
              // stays the only thing that can acknowledge it (#971).
              settlementPhase = "the settlement of the turn that followed the last authenticated one";
              const newerState = rpcState(await rpc.request("get_state", {}));
              if (newerState.isStreaming || newerState.pendingMessageCount > 0) {
                request.onUpdate?.("steered turn still active; waiting for its settlement before completion");
              }
            }
            settlementPhase = "the executor's final settlement event";
            // A lifecycle-end event is only a wake-up hint. The signed receipt
            // below is emitted by the child's actual agent_settled hook and
            // supplies the authoritative child generation, not zero browser
            // resources. Worker browsers remain live between turns; terminal
            // cleanup is required before this adapter returns completion.
            // A final settlement ordinal above the receipt floor is already
            // observed evidence, so the wait does not additionally require a
            // fresh low-level hint for it (#971).
            if (rpc.finalSettledGeneration <= receiptFloor) {
              await rpc.waitForSettled(hintCursor);
            }
            settlementPhase = "the signed settlement acknowledgement";
            const generation = await waitForVerifiedSettlement(receiptFloor);
            receiptFloor = generation;
            // #971: the receipt and the child's own final settlement event are
            // two halves of one ordinal, and both are required. A receipt that
            // is ahead of the observed event waits for that event instead of
            // completing on an unobserved settlement.
            settlementPhase = `the final settlement event matching signed generation ${generation}`;
            await rpc.waitForFinalSettled(generation - 1);
            // #971: the cursor advances only to the wake-hint ordinal that the
            // matched final event itself recorded, and only while the receipt and
            // event ordinals agree. Sampling the live hint count here let a
            // low-level `agent_end` that arrived during the claim or this probe
            // jump the cursor past an event the wait never matched, so a later
            // split hint could no longer wake it (#971).
            if (generation === rpc.finalSettledGeneration) {
              hintCursor = rpc.lastFinalSettlementHint;
            }
            // Coherent idle observation (#971): the passive lifecycle revision
            // is sampled synchronously around the asynchronous `get_state`
            // probe. An answer that raced a lifecycle transition does not
            // describe the current executor and cannot authenticate settlement.
            // Background ownership is deliberately not part of authority: it is
            // checked at the completion handoff and at the background fallback,
            // so a live or unverifiable job still runs the existing #596 wait
            // and its attention notice instead of being bypassed by this wait.
            settlementPhase = "a coherent idle executor state";
            const lifecycleBefore = rpc.lifecycleRevision;
            const state = rpcState(await rpc.request("get_state", {}));
            if (state.isStreaming || state.pendingMessageCount > 0) {
              // The same busy-sample report the completion loop emits, so this
              // wait is never dark: an observer can see that the adapter
              // processed the active-turn answer and is waiting for that turn's
              // own settlement rather than for something that will not arrive
              // (#971).
              request.onUpdate?.("steered turn still active; waiting for its settlement before completion");
            }
            // A coherent idle answer is not enough when lifecycle activity
            // followed the latest final event: that newer turn has no matched
            // settlement yet, so generation N must not authorize completion
            // over it (#971).
            const correlated = generation === rpc.finalSettledGeneration
              && !rpc.hasLifecycleAfterFinalSettlement;
            if (!state.isStreaming && state.pendingMessageCount === 0
              && rpc.lifecycleRevision === lifecycleBefore && !rpc.turnInProgress && correlated) {
              lastSettlementAcknowledged = true;
              authenticatedSettlementGeneration = generation;
              authenticatedHintCursor = hintCursor;
              return;
            }
            // A prior autonomous settlement raced the prompted turn, the
            // observation above was not coherent, or a newer final settlement
            // arrived while it was in flight. This receipt is valid but cannot
            // acknowledge that newer turn; loop on the freshest observation.
            // The hint cursor is already current, so a settlement that arrived
            // meanwhile is re-authenticated from the slot immediately instead of
            // being waited past.
            lastSettlementAcknowledged = false;
          }
        })();
        settlementAcknowledgements.set(`${after}:${receiptAnchor}`, acknowledgement);
      }
      await acknowledgement;
    };
    // #971: an accepted steering delivery stays outstanding until a settlement
    // beyond the pre-delivery final ordinal is authenticated by its own signed
    // receipt. Low-level lifecycle ends are wake-up hints only.
    const steeringOutstanding = (): boolean => steerAuthorityFloor !== undefined
      && authenticatedSettlementGeneration <= steerAuthorityFloor;
    // #971: PiRpc calls this synchronously on the ACK line, when the matching
    // successful response is parsed. Sampling the ordinal here rather than in
    // the awaited continuation is what keeps a replacement settlement that
    // arrives in the same stdout chunk as the ACK from being folded into the
    // floor it is supposed to satisfy.
    const noteSteeringAccepted = (finalOrdinal: number): void => {
      steerAuthorityFloor = Math.max(steerAuthorityFloor ?? 0, finalOrdinal);
    };
    // The settlement ordinal a STANDALONE steering prompt produced or replaced.
    // That turn exists because of the instruction, so it did not cover the
    // background idle transition by itself. An injected `steer` is different: it
    // lands inside the executor's own automatic completion turn, and that
    // settlement does cover the transition, so it must not be treated as
    // steer-only when the post-background inspection decision is discharged
    // (#971).
    let steerPromptSettlement = 0;
    // #971: whether the fallback inspection prompt is in flight, and whether a
    // steering delivery superseded it. An interrupt-steer aborts that turn and
    // starts a standalone replacement, so the authenticated settlement can
    // belong to the replacement rather than to the inspection the adapter
    // prompted; a superseded inspection never completed and cannot be
    // discharged by that replacement.
    let fallbackInspectionInFlight = false;
    let fallbackInspectionSuperseded = false;
    const notePromptSteeringAccepted = (finalOrdinal: number): void => {
      noteSteeringAccepted(finalOrdinal);
      steerPromptSettlement = Math.max(steerPromptSettlement, finalOrdinal + 1);
      // #971: the accepted standalone instruction replaced whatever turn was in
      // flight, so a fallback inspection prompt that was still running never
      // produced its own answer.
      if (fallbackInspectionInFlight) fallbackInspectionSuperseded = true;
    };
    // #596 part 2: a Windows ShellStart job whose shell root exited WITHOUT a
    // readable job-object ownership record stays in `running` forever by
    // design (fail closed), so the run can never complete and the only signal
    // was passive onUpdate text the orchestrator never sees in quiet mode.
    // Keep waiting exactly as before — no failure, retry, kill, ShellStop,
    // teardown, or landing — and surface one actionable notice per blocked
    // blocker set instead. The decision itself lives with the turn loop below,
    // where the readiness samples it is made from are taken.
    const timer = setInterval(() => {
      if (refreshModelDeadlineForBackgroundWork() || Date.now() < timeoutDeadline) return;
      expireModelDeadline();
    }, Math.min(250, Math.max(25, Math.floor(timeoutMs / 4))));
    // Keep the model deadline live even if the owned child exits while an
    // asynchronous start-persistence callback is still pending.
    const onAbort = () => {
      aborted = true;
      if (!startupReady) {
        cancelStartup();
        rpc.terminate();
        return;
      }
      if (interruptedByControl) {
        // #971: a streaming interruption may still be waiting on the child's
        // abort response or its settlement. Cancellation releases that hold now
        // — the abort is already in flight, so no duplicate is sent — instead of
        // leaving teardown to wait for the model deadline, which a live job can
        // keep moving.
        if (streamingInterruptions.size > 0) rpc.terminate();
        return;
      }
      const abortDeadline = setTimeout(() => rpc.terminate(), 2_000);
      void rpc.request("abort", {}).catch(() => undefined).finally(() => {
        clearTimeout(abortDeadline);
        rpc.terminate();
      });
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    if (request.signal?.aborted) onAbort();
    lifecycleStart = (async () => {
      if (identity) await request.onProcessStart?.(identity);
    })();
    void lifecycleStart.catch((error) => {
      lifecycleStartError = error instanceof Error ? error : new Error(messageOf(error));
      if (!startupReady) cancelStartup();
      rpc.terminate();
    });
    const startupOutcome = await Promise.race([
      lifecycleStart.then(() => "ready" as const, () => "failed" as const),
      startupCancelled.then(() => "stopped" as const),
    ]);
    if (startupOutcome === "ready" && Date.now() >= timeoutDeadline) {
      timedOut = true;
      cancelStartup();
      rpc.terminate();
    }
    startupReady = startupOutcome === "ready"
      && !timedOut && !aborted && !request.signal?.aborted && !rpc.terminationWasRequested;
    if (lifecycleStartError) {
      protocolFailure = `Pi executor lifecycle start callback failed: ${messageOf(lifecycleStartError)}`;
    }
    if (!startupReady && timedOut && !protocolFailure) {
      protocolFailure = "Pi executor startup did not complete before the configured model deadline.";
    }
    if (!startupReady && !timedOut && !aborted && !protocolFailure && rpc.terminationWasRequested) {
      protocolFailure = "Pi executor startup stopped before durable process identity publication completed.";
    }
    // Keep a bounded startup stop out of the RPC failure path without wrapping
    // the existing prompt/settlement state machine in an additional scope.
    const startupSkipped = Symbol("Pi executor startup did not complete");
    // Capture before prompting so interrupted turns retain the native reference.
    let nativeSessionFile = resumeSessionFile;
    try {
      if (!startupReady) throw startupSkipped;
      let settledGeneration = rpc.settledGeneration;
      // Refuse a wrong identity before delivering any prompt.
      nativeSessionFile = nativeSessionIdentity(
        await rpc.request("get_state", {}),
        sessionId,
        request.cwd,
        resumeSessionFile,
      );
      const turnDir = join(request.artifactDir, "executor", String(request.turn).padStart(4, "0"));
      await mkdir(turnDir, { recursive: true });
      await writeFile(join(turnDir, "process-result.json"), JSON.stringify({
        adapter: this.kind, sessionId, sessionFile: nativeSessionFile,
      }), "utf8");
      await rpc.request("prompt", { message: request.prompt });
      // #93: the RPC transport accepted the prompt — the actual delivery
      // boundary for this prompt.
      request.onPromptDelivery?.({ prompt: request.prompt });
      request.onLiveControl?.({
        adapter: this.kind,
        generation: request.turn,
        protocol: "pi rpc",
        capabilities: { steer: true, interrupt: true },
        steer: async (instruction, instructionId, options) => {
          try {
            if (completing) {
              return { status: "failed", message: "Pi executor completion is already in progress; steering was not delivered." };
            }
            // Hold the handoff from delivery start until transport acceptance
            // so run() can never settle on pre-steering text while this
            // delivery is in flight (issue #63). The acknowledgement covers
            // delivery acceptance only; run() follows the replacement turn's
            // own settlement before completing.
            steerHandoff.begin();
            try {
              const state = await rpc.request("get_state", {});
              if (!options?.interrupt && rpcState(state).isStreaming) {
                // Injected into the active turn; its settlement is already
                // tracked by run() through the ongoing generation.
                const beforeSteer = rpc.settledGeneration;
                await rpc.request("steer", { message: instruction }, instructionId,
                  noteSteeringAccepted);
                steerSettlesAfter = Math.max(steerSettlesAfter ?? beforeSteer, beforeSteer);
                return { status: "acknowledged", message: "Pi RPC acknowledged live steering." };
              }
              let interruptedActiveTurn = false;
              if (options?.interrupt && rpcState(state).isStreaming) {
                // Pi RPC abort waits for the session to become idle before
                // responding, so the prompt below starts a clean turn in the
                // same session and workspace.
                // #971: that abort can itself publish a signed settlement, and
                // the adapter can authenticate it while the session is idle,
                // before this instruction's own acknowledgement lands. Mark the
                // in-flight fallback inspection superseded here so the ordering
                // cannot hand off a turn that inspected nothing.
                if (fallbackInspectionInFlight) fallbackInspectionSuperseded = true;
                await rpc.request("abort", {});
                interruptedActiveTurn = true;
              }
              const beforePrompt = rpc.settledGeneration;
              await rpc.request("prompt", { message: instruction }, instructionId,
                notePromptSteeringAccepted);
              steerSettlesAfter = Math.max(steerSettlesAfter ?? beforePrompt, beforePrompt);
              return {
                status: "acknowledged",
                message: options?.interrupt
                  ? (interruptedActiveTurn
                    ? "Pi RPC interrupted the active turn and delivered steering to the same session."
                    : "No active Pi RPC turn was streaming; steering was delivered to the idle executor without interruption.")
                  : "Pi RPC resumed the idle executor with the steering instruction while background work remained active.",
              };
            } finally {
              steerHandoff.end();
            }
          } catch (error) {
            return { status: "failed", message: redact(messageOf(error)) };
          }
        },
        interrupt: async (): Promise<ExecutorInteractionAcknowledgement> => {
          let streamingInterruption: Promise<void> | undefined;
          let finishStreamingInterruption: (() => void) | undefined;
          try {
            interruptedByControl = true;
            // The readiness wait reacts to interruptedByControl and may start
            // terminal teardown while this probe is still pending (#596).
            // Only that local teardown cancellation falls back to the bounded
            // close check below; any real RPC failure still fails the request,
            // and acknowledgement still requires an observed child close.
            const state = await rpc.request("get_state", {}).catch((error: unknown) => {
              if (!(error instanceof PiRpcTerminationRequestedError)) throw error;
              return undefined;
            });
            if (state === undefined || !rpcState(state).isStreaming) {
              rpc.terminate();
              const close = await rpc.waitForCloseBounded(PI_EXECUTOR_TERMINAL_CLEANUP_MS);
              if (!close.closeObserved) {
                throw new Error("Pi RPC interruption cleanup is uncertain: child close was not observed before the teardown deadline; the owned root or descendants may remain live.");
              }
              return { status: "acknowledged", message: "Pi RPC interruption observed executor shutdown." };
            }
            const beforeInterrupt = rpc.settledGeneration;
            // Anchored before the abort is sent on the last observed final
            // ordinal, and shared with the run loop's own wait: the abort's
            // settlement must be newer than anything either caller has already
            // seen, and whichever of them claims it first records it for the
            // other, so neither can be left waiting for a generation that will
            // never arrive (#971).
            const finalBeforeAbort = rpc.finalSettledGeneration;
            // The child may publish the signed settlement before it answers
            // `abort`, so the run is held out of teardown from the moment the
            // abort is sent until this interruption is fully acknowledged.
            streamingInterruption = new Promise<void>((resolvePromise) => {
              finishStreamingInterruption = resolvePromise;
            });
            streamingInterruptions.add(streamingInterruption);
            await rpc.request("abort", {});
            lastSettlementAcknowledged = false;
            await waitForAuthenticatedSettlement(beforeInterrupt, finalBeforeAbort);
            // Turn settlement leaves a live browser; interruption is terminal.
            rpc.terminate();
            const close = await rpc.waitForCloseBounded(PI_EXECUTOR_TERMINAL_CLEANUP_MS);
            if (!close.closeObserved) {
              throw new Error("Pi RPC interruption cleanup is uncertain: child close was not observed before the teardown deadline; the owned root or descendants may remain live.");
            }
            return { status: "acknowledged", message: "Pi RPC acknowledged interruption and observed executor shutdown." };
          } catch (error) {
            return { status: "failed", message: redact(messageOf(error)) };
          } finally {
            if (streamingInterruption !== undefined) streamingInterruptions.delete(streamingInterruption);
            finishStreamingInterruption?.();
          }
        },
      });
      lastSettlementAcknowledged = false;
      await waitForAuthenticatedSettlement(settledGeneration);
      // #971: only a successful authenticated settlement may advance the signed
      // current generation (and its hint cursor). Promoting the low-level
      // lifecycle-end count here inflated authority after the first turn, so a
      // later unauthenticated final event could be skipped at handoff.
      // #596 part 2: blocked-settlement attention state. The decision is made
      // synchronously on every readiness sample by the poll loop below: no
      // executor-state probe, no extra RPC request, and nothing awaited, so
      // the wait, its timeout suspension, and its teardown are untouched.
      const attentionGraceMs = Number.isSafeInteger(this.options.backgroundAttentionGraceMs)
        && (this.options.backgroundAttentionGraceMs ?? 0) >= 0
        ? this.options.backgroundAttentionGraceMs!
        : BACKGROUND_SETTLEMENT_ATTENTION_GRACE_MS;
      let attentionState: BlockedSettlementAttentionState = { graceMs: attentionGraceMs };
      // #971: once a running group has sent the run down the readiness path, the
      // post-background inspection decision stays pending across probe and
      // steering retries. A steer that fails without starting a turn must not
      // fall back to ordinary completion on pre-background text; only a
      // qualifying automatic settlement or the adapter's own authenticated
      // inspection turn clears it.
      let backgroundInspectionPending = false;
      // Final settlement ordinal already reached when the run first went down
      // the readiness path. Only a settlement beyond it — the executor's own
      // post-background turn — discharges the pending inspection decision; the
      // pre-background settlement is exactly the evidence that must not be
      // handed off on its own.
      let backgroundInspectionFloor = 0;
      // #971: the highest blocked-settlement ordinal the post-background
      // inspection decision has already been armed for. The latch above is armed
      // from the loop's own readiness samples, so a run whose last job cleared
      // while its first post-settlement state probe was in flight never observes
      // a running group and never arms it — while the child did publish a
      // settlement that readiness was still blocking, which is exactly the
      // pre-clear text that must not be handed off. The loop carries that
      // recorded obligation instead, and compares it with the ordinal it already
      // carried, so a discharged obligation is never re-armed on the same
      // evidence while a genuinely newer blocked settlement still is.
      let blockedSettlementInspectionCarried = 0;
      const clearInspectionAfterAutomaticSettlement = (): void => {
        // The first final settlement after an accepted steer answers that
        // delivery; it inspected nothing about the background idle transition,
        // so it cannot discharge the inspection decision. Only a settlement
        // beyond that steered turn — a genuinely automatic post-background
        // turn — does, alongside the adapter's own authenticated inspection.
        // The blocked-ownership ordinal is what the child observed while a job
        // still held readiness, so a wake turn that settled after the last job
        // cleared is never mislabeled as pre-idle evidence (#971).
        const steeredSettlement = steerPromptSettlement;
        if (authenticatedSettlementGeneration > Math.max(
          backgroundInspectionFloor,
          rpc.lastFinalSettledWhileBackgroundBlocked,
          steeredSettlement,
        )) {
          backgroundInspectionPending = false;
        }
      };
      // The executor is still working: a steering delivery in flight, a turn
      // in progress per the passive event stream, or an accepted steering
      // delivery whose turn has not settled yet (even before it starts).
      const executorBusy = (): boolean => steerHandoff.isPending()
        || rpc.turnInProgress
        || (steerSettlesAfter !== undefined && rpc.settledGeneration <= steerSettlesAfter);
      for (;;) {
        // #971: carry a settlement the child published while a job still held
        // readiness into the inspection latch even when this run never observed
        // that group running. The existing discharge paths — a qualifying
        // automatic post-background settlement or the adapter's own
        // authenticated inspection turn — are the only things that clear it, the
        // same as for a latch a running group armed directly.
        const blockedSettlement = rpc.lastFinalSettledWhileBackgroundBlocked;
        if (blockedSettlement > blockedSettlementInspectionCarried) {
          blockedSettlementInspectionCarried = blockedSettlement;
          backgroundInspectionFloor = Math.max(backgroundInspectionFloor, blockedSettlement);
          backgroundInspectionPending = true;
          // The executor's own wake turn can settle in the very window the held
          // probe covered and already be authenticated by the settlement wait
          // that preceded this snapshot. That settlement is post-clear evidence,
          // so the ordinary discharge applies here too: carrying the older
          // blocked ordinal must not demand an inspection turn for an idle
          // transition that a newer authenticated settlement already answered,
          // and the same check covers a retry whose blocked ordinal was already
          // passed by the settlement the preceding wait acknowledged.
          clearInspectionAfterAutomaticSettlement();
        }
        const background = backgroundReadiness.snapshot();
        if (background.unverifiable.length > 0) {
          throw new Error(
            `ShellStart reported background work whose process group could not be verified: ${background.unverifiable.join("; ")}`,
          );
        }
        if (background.running.length === 0 && !backgroundInspectionPending) {
          // #971: the state answer is asynchronous, so it is only usable when
          // neither the passive lifecycle nor the tracked background ownership
          // moved while it was in flight. A busy answer that already raced the
          // replacement settlement must not push the wait past the final event
          // that is already in hand, and a new or newly unreadable ShellStart
          // record must never be handed past on a stale idle answer.
          const stateRevision = rpc.lifecycleRevision;
          const stateOwnership = background.revision;
          const idleState = rpcState(await rpc.request("get_state", {}));
          const afterState = backgroundReadiness.snapshot();
          if (rpc.lifecycleRevision !== stateRevision || afterState.revision !== stateOwnership) {
            request.onUpdate?.("executor activity or background ownership changed during the readiness probe; re-checking before completion");
            continue;
          }
          if (idleState.isStreaming || idleState.pendingMessageCount > 0) {
            request.onUpdate?.("steered turn still active; waiting for its settlement before completion");
            lastSettlementAcknowledged = false;
            settlementPhase = "the steered turn's settlement";
            await waitForAuthenticatedSettlement(authenticatedHintCursor);
            continue;
          }
          // A steering delivery may sit between decision and transport
          // acceptance while the session looks idle; wait it out so completion
          // never uses pre-steering text (issue #63).
          if (steerHandoff.isPending()) {
            await steerHandoff.wait();
            continue;
          }
          if (request.signal?.aborted || timedOut || aborted || interruptedByControl || rpc.terminationWasRequested) break;
          // An accepted steering delivery whose replacement turn has not
          // reported a final settlement matched by a signed receipt yet is
          // still outstanding: an idle answer taken before it settles is stale
          // proof, never a handoff (issue #63, reinforced for #971).
          if (steeringOutstanding() || rpc.hasLifecycleAfterFinalSettlement
            || !lastSettlementAcknowledged
            || rpc.finalSettledGeneration > authenticatedSettlementGeneration) {
            // Final settlements completed after the last authenticated clean
            // state - for example a steered replacement turn that finished
            // while run() was waiting elsewhere - or the passive stream still
            // shows a turn or an accepted steering delivery in progress. Their
            // own signed receipts must evidence completion, instead of
            // trusting a low-level event count or waiting for a turn that will
            // not come (issues #63, #971).
            request.onUpdate?.("settlement or accepted steering delivery still outstanding since the last authenticated settlement; re-authenticating before completion");
            lastSettlementAcknowledged = false;
            settlementPhase = "re-authentication of a settlement that completed meanwhile";
            await waitForAuthenticatedSettlement(authenticatedHintCursor);
            continue;
          }
          // Capture the final response under the same barrier (#971): a turn
          // that started or settled, or a ShellStart job that registered while
          // the text request was in flight, must not have its text mistaken for
          // the authenticated generation's answer. Re-check and capture again.
          completing = true;
          settlementPhase = "the final assistant response capture";
          const textRevision = rpc.lifecycleRevision;
          const textOwnership = background.revision;
          const response = await rpc.request("get_last_assistant_text", {});
          const afterText = backgroundReadiness.snapshot();
          const lifecycleChanged = rpc.lifecycleRevision !== textRevision;
          const ownershipChanged = afterText.revision !== textOwnership || afterText.running.length > 0;
          if (lifecycleChanged || ownershipChanged) {
            completing = false;
            // Only newer lifecycle activity can invalidate the settlement this
            // receipt authenticated. A background-ownership move alone means the
            // captured text is stale and the handoff must be re-checked, not that
            // the authenticated generation was wrong; clearing the
            // acknowledgement there would demand a fresh receipt for a turn that
            // never happened (#971).
            if (lifecycleChanged) lastSettlementAcknowledged = false;
            request.onUpdate?.("executor activity or background ownership changed during the final response capture; re-authenticating before completion");
            continue;
          }
          finalText = isRecord(response.data) && typeof response.data.text === "string" ? response.data.text : "";
          // #971: retain the exact observation this handoff was accepted on so
          // it can be re-checked after the stdout drain.
          acceptedObservation = {
            lifecycleRevision: rpc.lifecycleRevision,
            finalSettled: rpc.finalSettledGeneration,
            ownershipRevision: afterText.revision,
          };
          break;
        }
        if (background.running.length > 0) {
          backgroundInspectionPending = true;
          backgroundInspectionFloor = Math.max(backgroundInspectionFloor, rpc.finalSettledGeneration);
          request.onUpdate?.(
            `executor waiting for ${background.running.length} background process group(s): ${background.running.map((job) => `${job.id} (${job.label})`).join(", ")}`,
          );
          await waitForBackgroundProcesses(
            backgroundReadiness,
            request.signal,
            rootExit,
            () => timedOut || aborted || interruptedByControl || rpc.terminationWasRequested,
            // Pure and synchronous on the sample that is already in hand: it can
            // only talk about the blocked wait, never disturb it.
            (running) => {
              const decision = blockedSettlementAttentionDecision(
                running,
                Date.now(),
                rpc.settledGeneration,
                attentionState,
                executorBusy(),
              );
              attentionState = decision.state;
              if (decision.notice === undefined) return;
              // An observer's failure is the observer's own business: neither
              // the actionable notice nor its passive activity mirror may end
              // the blocked wait, so each is contained independently (rejected
              // promises included) and the other copy still runs.
              const notice = decision.notice;
              for (const deliver of [
                () => request.onAttention?.(notice),
                () => request.onUpdate?.(notice, "attention"),
              ]) {
                try {
                  void Promise.resolve(deliver()).catch(() => undefined);
                } catch {
                  // Notification delivery cannot fail or end the readiness wait.
                }
              }
            },
          );
        }
        if (request.signal?.aborted || timedOut || aborted || interruptedByControl || rpc.terminationWasRequested) break;
        const idleRevision = backgroundReadiness.snapshot().revision;

        settledGeneration = rpc.settledGeneration;
        const resumeRevision = rpc.lifecycleRevision;
        const resumeFinalSettled = rpc.finalSettledGeneration;
        const state = rpcState(await rpc.request("get_state", {}));
        const confirmed = backgroundReadiness.snapshot();
        if (confirmed.revision !== idleRevision || confirmed.running.length > 0
          || confirmed.unverifiable.length > 0) {
          request.onUpdate?.("background readiness changed before executor resumption; waiting for the current process groups");
          continue;
        }
        if (rpc.lifecycleRevision !== resumeRevision || rpc.finalSettledGeneration > resumeFinalSettled) {
          // A turn started, or the executor's own automatic completion turn
          // settled, while this probe was in flight. That settlement — not a new
          // inspection prompt — is what must be authenticated next, so a final
          // automatic turn is never raced by a redundant prompt (#971).
          request.onUpdate?.("executor activity changed during the readiness probe; re-checking before executor resumption");
          continue;
        }
        if (steeringOutstanding() || rpc.hasLifecycleAfterFinalSettlement
          || rpc.finalSettledGeneration > authenticatedSettlementGeneration) {
          // An automatic completion turn already settled during the readiness
          // poll, or an accepted steering delivery has not settled yet. That
          // settlement must be authenticated from its own receipt before the
          // executor is resumed or handed off, so a fallback inspection prompt
          // never races it; when no automatic turn occurred and steering is
          // clear, the single inspection prompt below is preserved (#971).
          request.onUpdate?.("settlement or accepted steering delivery outstanding at background readiness; authenticating before executor resumption");
          lastSettlementAcknowledged = false;
          settlementPhase = "re-authentication at background readiness before executor resumption";
          await waitForAuthenticatedSettlement(authenticatedHintCursor);
          // Only a settlement past both the pre-background ordinal and the
          // settlement that answers the latest accepted steer counts as an
          // automatic post-background turn; the pre-background settlement and a
          // steered replacement never discharge the pending inspection.
          clearInspectionAfterAutomaticSettlement();
          continue;
        }
        if (state.isStreaming || state.pendingMessageCount > 0) {
          request.onUpdate?.("background process completed; waiting for the executor's automatic completion turn");
          lastSettlementAcknowledged = false;
          settlementPhase = "the automatic completion turn after background work";
          await waitForAuthenticatedSettlement(settledGeneration);
          clearInspectionAfterAutomaticSettlement();
        } else {
          // Truly idle after background work with no automatic completion turn:
          // the existing inspection prompt is preserved. A steering delivery in
          // flight is waited out first so the prompt never races it (#971).
          if (steerHandoff.isPending()) {
            await steerHandoff.wait();
            continue;
          }
          request.onUpdate?.("background process completed; resuming executor for final inspection before review");
          const inspectionBaseline = rpc.finalSettledGeneration;
          fallbackInspectionSuperseded = false;
          fallbackInspectionInFlight = true;
          try {
            await rpc.request("prompt", { message: backgroundCompletionPrompt });
            lastSettlementAcknowledged = false;
            settlementPhase = "the final inspection turn after background work";
            await waitForAuthenticatedSettlement(settledGeneration);
            // #971: the supersession decision must wait for a steering delivery
            // that is still in flight, so its acknowledgement cannot arrive after
            // the latch was cleared and the inspection requirement dropped.
            if (steerHandoff.isPending()) await steerHandoff.wait();
          } finally {
            fallbackInspectionInFlight = false;
          }
          // The adapter's own inspection turn ran and was authenticated, so it
          // alone discharges the post-background decision — and only while it was
          // not superseded. A steering replacement that answered the instruction
          // inspected nothing about the background idle transition, so the
          // inspection is prompted again rather than handed off (#971).
          if (!fallbackInspectionSuperseded && authenticatedSettlementGeneration > inspectionBaseline) {
            backgroundInspectionPending = false;
          } else {
            request.onUpdate?.("post-background inspection was superseded; running it again before completion");
          }
        }
      }
      if (request.signal?.aborted || timedOut || aborted || interruptedByControl || rpc.terminationWasRequested) {
        throw new Error("Pi RPC terminal teardown was requested.");
      }
      if (!lastSettlementAcknowledged) {
        throw new Error("Pi executor completion lacks an acknowledgement for its final settlement.");
      }
    } catch (error) {
      if (error !== startupSkipped && !aborted && !interruptedByControl) {
        if (timedOut) {
          // #971: a deadline that elapses mid-settlement reports where it
          // elapsed. The generic timeout outcome is unchanged; this only adds
          // the actionable phase detail the retained recovery incident carries.
          appendProtocolFailure(`Pi executor model deadline elapsed while awaiting ${settlementPhase}: ${messageOf(error)}`);
        } else {
          protocolFailure = messageOf(error);
        }
      }
    } finally {
      // An interruption that is still awaiting its abort acknowledgement keeps
      // the transport alive. The model deadline stays armed during the hold, so
      // this can only delay teardown, never outlive the run's own bound (#971).
      // The hold itself is bounded independently of the model deadline. Count
      // it within the existing terminal shutdown budget, not in addition to it:
      // unsuccessful termination must not take longer because we awaited abort.
      const holdStartedAt = Date.now();
      if (streamingInterruptions.size > 0) {
        interruptionShutdownDeadline = holdStartedAt + PI_EXECUTOR_TERMINAL_SHUTDOWN_MS;
      }
      const holdBound = holdStartedAt + PI_EXECUTOR_INTERRUPTION_HOLD_MS;
      while (streamingInterruptions.size > 0 && Date.now() < holdBound) {
        await Promise.race([
          Promise.all(streamingInterruptions),
          new Promise<void>((resolvePromise) => {
            const tick = setTimeout(resolvePromise, 50);
            tick.unref?.();
          }),
        ]);
      }
      settlementStop.abort(new PiRpcTerminationRequestedError("Pi RPC settlement polling stopped for terminal teardown."));
      clearInterval(timer);
      request.signal?.removeEventListener("abort", onAbort);
      request.onLiveControl?.(undefined);
      if (lastSettlementAcknowledged && !timedOut && !aborted && !interruptedByControl && !protocolFailure && !rpc.failure) rpc.closeInput();
      else rpc.terminate();
    }
    type ShutdownOutcome =
      | { kind: "closed"; exit: { code: number | null; signal: NodeJS.Signals | null } }
      | { kind: "root-exited" }
      | { kind: "deadline" };
    let shutdownTimer: NodeJS.Timeout | undefined;
    const shutdownWaits: Array<Promise<ShutdownOutcome>> = [
      rpc.closed().then((exit) => ({ kind: "closed", exit } as const)),
      new Promise<ShutdownOutcome>((resolvePromise) => {
        const remainingShutdownMs = interruptionShutdownDeadline === undefined
          ? PI_EXECUTOR_TERMINAL_SHUTDOWN_MS
          : Math.max(0, interruptionShutdownDeadline - Date.now());
        shutdownTimer = setTimeout(() => resolvePromise({ kind: "deadline" }), remainingShutdownMs);
        shutdownTimer.unref?.();
      }),
    ];
    // During an already-requested teardown, root exit is enough to begin the
    // bounded inherited-pipe drain. A normal stdin-close shutdown still gets
    // the full existing graceful window before any process-tree signaling.
    if (rpc.terminationWasRequested) {
      shutdownWaits.push(rpc.rootExited().then(() => ({ kind: "root-exited" } as const)));
    }
    const exitWithinDeadline: Promise<ShutdownOutcome> = Promise.race(shutdownWaits);
    let shutdown = await exitWithinDeadline.finally(() => clearTimeout(shutdownTimer));
    let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
    let exitObserved = false;
    if (shutdown.kind === "closed") {
      exit = shutdown.exit;
      exitObserved = true;
      if (rpc.closeCleanupUncertainStatus) {
        cleanupFailure = "Pi RPC cleanup uncertain: the child close notification followed local stdio destruction and does not confirm owned descendant cleanup.";
      }
    } else {
      if (shutdown.kind === "deadline") {
        protocolFailure ??= `Pi RPC terminal shutdown exceeded its ${PI_EXECUTOR_TERMINAL_SHUTDOWN_MS}ms cleanup deadline.`;
      } else {
        // The root can exit before its inherited stdio handles close. Give a
        // normally-draining close event a short chance before tree cleanup.
        let rootDrainTimer: NodeJS.Timeout | undefined;
        const drained = await Promise.race([
          rpc.closed().then((closedExit) => ({ kind: "closed", exit: closedExit } as const)),
          new Promise<{ kind: "drain-deadline" }>((resolvePromise) => {
            rootDrainTimer = setTimeout(
              () => resolvePromise({ kind: "drain-deadline" }),
              PI_RPC_ROOT_EXIT_DRAIN_MS,
            );
          }),
        ]).finally(() => clearTimeout(rootDrainTimer));
        if (drained.kind === "closed") {
          shutdown = drained;
          exit = drained.exit;
          exitObserved = true;
          if (rpc.closeCleanupUncertainStatus) {
            cleanupFailure = "Pi RPC cleanup uncertain: the child close notification followed local stdio destruction and does not confirm owned descendant cleanup.";
          }
        } else {
          if (!timedOut && !aborted && !interruptedByControl) {
            protocolFailure ??= "Pi RPC root exited before child stdio closed; terminal cleanup is required.";
          }
          rpc.terminate();
          const close = await rpc.waitForCloseBounded(PI_EXECUTOR_TERMINAL_CLEANUP_MS);
          exit = { code: close.code, signal: close.signal };
          exitObserved = close.exitObserved;
          if (!close.closeObserved) {
            cleanupFailure = `Pi RPC cleanup uncertain: child close was not observed within ${PI_EXECUTOR_TERMINAL_CLEANUP_MS}ms; the owned root or descendants may remain live.`;
          }
        }
      }
      if (shutdown.kind === "deadline") {
        rpc.terminate();
        const close = await rpc.waitForCloseBounded(PI_EXECUTOR_TERMINAL_CLEANUP_MS);
        exit = { code: close.code, signal: close.signal };
        exitObserved = close.exitObserved;
        if (!close.closeObserved) {
          cleanupFailure = `Pi RPC cleanup uncertain: child close was not observed within ${PI_EXECUTOR_TERMINAL_CLEANUP_MS}ms; the owned root or descendants may remain live.`;
        }
      }
    }
    if (!aborted && !interruptedByControl && !timedOut && (exit.signal || (exit.code !== null && exit.code !== 0))) {
      protocolFailure ??= `Pi executor process terminated unexpectedly (${exit.signal ?? exit.code}).`;
    }
    // A latched transport failure (for example an EPIPE after the child
    // closed its stdin, or a broken output pipe losing terminal-cleanup
    // evidence) means the protocol exchange is untrustworthy even when the
    // child exits zero.
    protocolFailure ??= rpc.failure ? `Pi RPC transport failed: ${messageOf(rpc.failure)}.` : undefined;
    // Pi logs lifecycle hook failures rather than necessarily exiting nonzero.
    // A live-browser settlement receipt must not mask failed terminal cleanup.
    protocolFailure ??= rpc.shutdownFailure;
    // #971: the accepted settlement observation must still hold after the
    // stdout drain. A lifecycle record or ShellStart registration that lands
    // in a later chunk can invalidate the generation the handoff relied on, or
    // leave ownership that was never reconciled. That is a truthful protocol
    // failure through the existing recovery path; shutdown and cleanup policy
    // are unchanged, and any still-live tracked group is reported by the
    // existing residual-ownership detail below.
    if (acceptedObservation !== undefined && !timedOut && !aborted && !interruptedByControl) {
      const drained = backgroundReadiness.snapshot();
      if (rpc.finalSettledGeneration > acceptedObservation.finalSettled
        || rpc.lifecycleRevision !== acceptedObservation.lifecycleRevision
        || rpc.turnInProgress
        || drained.revision !== acceptedObservation.ownershipRevision) {
        appendProtocolFailure(
          `Pi executor activity changed after its final settlement was authenticated (final settlements ${acceptedObservation.finalSettled} -> ${rpc.finalSettledGeneration}, lifecycle revision ${acceptedObservation.lifecycleRevision} -> ${rpc.lifecycleRevision}, background readiness revision ${acceptedObservation.ownershipRevision} -> ${drained.revision}); the authenticated generation no longer evidences completion.`,
        );
      }
    }
    // #971: the receipt poll must have stopped before its slot is removed, so a
    // lingering filesystem claim cannot outlive the child it belonged to.
    if (settlementClaim !== undefined) {
      const outcome = await waitForPromiseBounded(settlementClaim, PI_EXECUTOR_TERMINAL_CLEANUP_MS);
      if (outcome.kind === "timeout") {
        appendProtocolFailure(`Pi executor settlement receipt polling did not stop within ${PI_EXECUTOR_TERMINAL_CLEANUP_MS}ms of terminal cleanup.`);
      }
    }
    await removePiSettlementReceipt(settlementBootstrap).catch(() => undefined);
    if (identity) {
      lifecycleCompletion ??= (async () => {
        try {
          await lifecycleStart;
        } catch {
          // Exit publication remains ordered after a failed start callback.
        }
        if (exitObserved) await request.onProcessExit?.({ ...identity, code: exit.code, signal: exit.signal });
      })();
      void lifecycleCompletion.catch(() => undefined);
      const lifecycleOutcome = await waitForPromiseBounded(lifecycleCompletion, PI_EXECUTOR_TERMINAL_CLEANUP_MS);
      if (lifecycleOutcome.kind === "timeout") {
        appendProtocolFailure(`Pi executor lifecycle callbacks did not settle within ${PI_EXECUTOR_TERMINAL_CLEANUP_MS}ms; process identity or exit persistence is unconfirmed.`);
      } else if (lifecycleOutcome.kind === "rejected") {
        appendProtocolFailure(`Pi executor lifecycle callback failed: ${messageOf(lifecycleOutcome.error)}`);
      }
      if (lifecycleStartError) {
        appendProtocolFailure(`Pi executor lifecycle start callback failed: ${messageOf(lifecycleStartError)}`);
      }
    }
    // Child RPC error text (failed responses, lifecycle callbacks) can quote the
    // admitted path; every retained failure string is redacted here.
    protocolFailure = redact(protocolFailure);
    const terminationFailure = rpc.terminationError
      ? redact(`Pi RPC termination attempts failed before child close: ${rpc.terminationError}`)
      : undefined;
    if (protocolFailure || timedOut || aborted || interruptedByControl || rpc.terminationWasRequested) {
      const residual = backgroundReadiness.snapshot().running;
      if (residual.length > 0) {
        cleanupFailure = [
          cleanupFailure,
          `Pi RPC cleanup uncertain: tracked background process groups are still live or unconfirmed after executor shutdown: ${residual.map((job) => `${job.id} (${job.label}, pid ${job.pid}, group ${job.processGroupId})`).join(", ")}.`,
        ].filter(Boolean).join(" ");
      }
    }
    cleanupFailure = redact(cleanupFailure);
    const failureMessage = [protocolFailure, cleanupFailure, terminationFailure].filter(Boolean).join(" ") || undefined;
    const processCleanupFailure = cleanupFailure
      ?? (terminationFailure && /descendants may remain live|owned cleanup is uncertain/.test(terminationFailure)
        ? terminationFailure
        : undefined);
    // Process artifacts retain the real direct-root exit status; the adapter's
    // returned code separately represents a failed protocol/cleanup outcome.
    const output = rpc.output(exit.code, timedOut, aborted || interruptedByControl);
    if (launch.admitted) {
      // #682: retained child output never carries the launch-only path.
      output.stdout = redact(output.stdout);
      output.stderr = redact(output.stderr);
      output.terminationError = redact(output.terminationError);
    }
    activity.finish();
    const streamed = extractor.finish();
    const extracted = streamed.text.trim() ? streamed : extractReviewTextFromPiJsonl(output.stdout);
    const text = processCleanupFailure ? "" : redact(finalText.trim() || extracted.text);
    const artifacts = await writeExecutorArtifacts({
      artifactDir: request.artifactDir,
      turn: request.turn,
      output,
      text,
      usage: extracted.usage,
      sessionId,
      sessionFile: nativeSessionFile,
      adapter: this.kind,
    });
    return {
      text,
      session: {
        adapter: this.kind,
        id: sessionId,
        ...(nativeSessionFile === undefined ? {} : { file: nativeSessionFile }),
      },
      usage: extracted.usage,
      ...artifacts,
      code: failureMessage ? 1 : output.code,
      timedOut: output.timedOut,
      aborted: output.aborted,
      lifecycle: extracted.lifecycle,
      failure: processCleanupFailure
        ? { category: "process", message: failureMessage! }
        : protocolFailure
          ? { category: "protocol", message: failureMessage! }
        : terminationFailure
          ? { category: "process", message: terminationFailure }
        : interruptedByControl
          ? { category: "interruption", message: "Pi RPC turn was interrupted." }
        : extracted.lifecycle.compaction.status === "in_progress"
        ? { category: "interruption", message: "Executor process ended while context compaction was in progress." }
        : extracted.lifecycle.compaction.status === "failed" || extracted.lifecycle.compaction.status === "aborted"
          ? { category: "compaction", message: extracted.lifecycle.compaction.error ?? "Context compaction did not complete." }
          : extracted.terminalError
            ? { category: "provider", message: extracted.terminalError }
          : undefined,
    };
  }
}

export function observePiWatchLine(raw: string, observe: WatchObserver | undefined, redact?: (line: string) => string, parsed?: unknown): void {
  if (!observe?.armed()) return;
  const safe = redact ? redact(raw) : raw;
  let event = parsed;
  if (!event || safe !== raw) {
    try { event = JSON.parse(safe); } catch { return; }
  }
  observePiWatchEvent(event, observe);
}

function observePiWatchEvent(event: unknown, observe: WatchObserver | undefined): void {
  if (!isRecord(event)) return;
  if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
    observe?.("tool_call", { toolName: event.toolName, input: event.args });
    return;
  }
  if (event.type === "tool_execution_end" && typeof event.toolName === "string") {
    observe?.("tool_result", event.result);
    return;
  }
  if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant") {
    observePiWatchMessage(observe, event.message.content);
  }
}

function observePiWatchMessage(observe: WatchObserver | undefined, content: unknown): void {
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.flatMap((block) => isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n")
      : undefined;
  if (text) observe?.("message", text);
}

export class PiRpc {
  private nextId = 1;
  private buffer = "";
  private readonly pendingMessageInputs = new Map<string, string>();
  private pending = new Map<string, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private settledWaiters: Array<{ after: number; resolve: () => void; reject: (error: Error) => void }> = [];
  // #971: waits for the child's authoritative final settlement ordinal, so a
  // signed receipt can be correlated with the event it acknowledges.
  private finalSettledWaiters: Array<{ after: number; resolve: () => void; reject: (error: Error) => void }> = [];
  private settledCount = 0;
  // #971: the child's authoritative final-settlement ordinal, counted from the
  // `agent_settled` lifecycle event alone. `agent_end` fires once per low-level
  // run and Pi can still auto-retry or start a queued continuation after it, so
  // it is only a wake-up hint; `agent_settled` is the boundary that corresponds
  // to the generation the child's extension signs into a settlement receipt.
  private finalSettledCount = 0;
  private finalSettledWhileBackgroundBlocked = 0;
  // Lifecycle revision at the most recent `agent_settled`, so lifecycle activity
  // after the latest final event is distinguishable from activity that merely
  // preceded it (#971).
  private finalSettlementRevision = 0;
  // The combined wake-hint ordinal (`settledCount`) recorded by the most recent
  // `agent_settled` itself (#971).
  private finalSettlementHint = 0;
  // #971: bumped by every passive lifecycle transition so an asynchronous probe
  // can prove which observation it actually describes (revision barrier).
  private lifecycleRevisionCount = 0;
  // Passive turn lifecycle from the event stream alone (no request): a turn
  // is in progress from its `agent_start`/`turn_start` until `agent_end` or
  // `agent_settled`.
  // Used only to keep a blocked-settlement notice quiet while the executor is
  // still working (#596); it never gates settlement.
  private agentTurnActive = false;
  // The first failure of any child pipe is latched here. A broken transport
  // cannot carry further protocol traffic, and the failure must survive even
  // when it arrives with no request in flight (after the final response,
  // during shutdown, while awaiting settlement): consulting this latch before
  // reporting success keeps a later zero exit from masking the broken
  // transport as successful execution.
  private transportFailure?: Error;
  private exitStatus?: { code: number | null; signal: NodeJS.Signals | null };
  private closeStatus?: { code: number | null; signal: NodeJS.Signals | null };
  private closeCleanupUncertain = false;
  private forceKillTimer: NodeJS.Timeout | undefined;
  private terminationRequested = false;
  private terminationFailures = new Map<NodeJS.Signals, string>();
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly rootExitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly protocolStop = new AbortController();
  private readonly stdout = new BoundedTextAccumulator(100 * MEBIBYTE);
  private readonly stderr = new BoundedTextAccumulator(16 * MEBIBYTE);

  constructor(
    private readonly proc: ChildProcess,
    private readonly backgroundReadiness: BackgroundProcessReadiness,
    private readonly onJsonl: (chunk: string) => void,
    /** #204: translate a raw spawn ENOENT of the POSIX default-pi pass-through into the actionable missing-CLI diagnostic. */
    private readonly translateSpawnError?: (error: Error) => Error,
    private readonly onToolObservation?: ExecutorRequest["onToolObservation"],
    private readonly observe?: WatchObserver,
    private readonly redactWatchLine?: (line: string) => string,
    private readonly workerMessages?: ExecutorRequest["workerMessages"],
  ) {
    // Pipe chunks need not end at UTF-8 character boundaries. Decode once,
    // incrementally, before both retained output and LF-delimited protocol use.
    const stdoutDecoder = new StringDecoder("utf8");
    proc.stdout?.on("data", (value: Buffer) => this.consume(stdoutDecoder.write(value)));
    proc.stdout?.once("end", () => this.consume(stdoutDecoder.end()));
    proc.stderr?.on("data", (value: Buffer) => { this.stderr.append(value.toString("utf8")); });
    // A child that dies (or closes its pipe read side) while the parent's side
    // of the stream still reports writable emits an asynchronous EPIPE (or
    // similar) stream error. Without a listener Node raises it as an uncaught
    // exception, which would crash the parent before this adapter can settle
    // the child's termination as a truthful protocol failure. Every child-pipe
    // error is therefore latched as a transport failure: in-flight requests
    // and settlement waiters fail through the existing protocol path, future
    // protocol operations reject immediately without writing, and the latch is
    // consulted before any exit can be reported as success. Output-pipe errors
    // additionally mean captured terminal-cleanup evidence is incomplete, so
    // they fail closed through the same latch instead of being discarded.
    proc.stdin?.on("error", (error) => this.failTransport(error));
    proc.stdout?.on("error", (error) => this.failTransport(error));
    proc.stderr?.on("error", (error) => this.failTransport(error));
    const rejectPending = (error: Error): void => {
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      this.rejectWaiters(error);
    };
    this.rootExitPromise = new Promise((resolvePromise) => {
      const observeRootExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        this.exitStatus = { code, signal };
        rejectPending(new Error(`Pi RPC root exited before protocol completion (${code ?? signal ?? "unknown"}).`));
        resolvePromise({ code, signal });
      };
      if (typeof proc.exitCode === "number" || proc.signalCode !== null) {
        observeRootExit(proc.exitCode, proc.signalCode);
      } else {
        proc.once("exit", observeRootExit);
      }
    });
    this.exitPromise = new Promise((resolvePromise) => {
      proc.once("close", (code, signal) => {
        // Also flush on abnormal close without 'end'. StringDecoder.end()
        // resets its pending bytes, so a normal end is not flushed twice.
        // No LF is invented: an incomplete JSONL record remains unaccepted.
        this.consume(stdoutDecoder.end());
        if (this.forceKillTimer) clearTimeout(this.forceKillTimer);
        this.forceKillTimer = undefined;
        this.closeStatus = { code, signal };
        this.exitStatus ??= { code, signal };
        rejectPending(new Error(`Pi RPC exited before protocol completion (${code ?? signal ?? "unknown"}).`));
        resolvePromise({ code, signal });
      });
      proc.once("error", (error) => this.failTransport(this.translateSpawnError ? this.translateSpawnError(error) : error));
    });
  }

  /** The first child-pipe failure, if any; once latched the transport is unusable. */
  get failure(): Error | undefined {
    return this.transportFailure;
  }

  /** Stops settlement work outside the transport's own waiter queues. */
  get protocolSignal(): AbortSignal {
    return this.protocolStop.signal;
  }

  private failTransport(error: unknown): void {
    const transportError = error instanceof Error ? error : new Error(String(error));
    if (!this.transportFailure) this.transportFailure = transportError;
    for (const pending of this.pending.values()) pending.reject(transportError);
    this.pending.clear();
    this.rejectWaiters(transportError);
  }

  request(
    type: string,
    fields: Record<string, unknown>,
    explicitId?: string,
    onAccepted?: (finalOrdinal: number) => void,
  ): Promise<Record<string, unknown>> {
    const id = explicitId ?? `review-gate-${this.nextId++}`;
    if (this.terminationRequested) {
      // A request opened after local teardown can never be answered; reject it
      // with the same local-teardown error the in-flight requests received
      // instead of registering a waiter on a transport being shut down (#971).
      return Promise.reject(new PiRpcTerminationRequestedError("Pi RPC process termination was requested."));
    }
    if (this.exitStatus && !this.proc.stdin?.writable) {
      // Preserve the existing transport diagnostic when ownership publication
      // completes after a normal close has already made stdin unwritable.
      return Promise.reject(new Error("Pi RPC stdin is not writable."));
    }
    if (this.exitStatus) {
      return Promise.reject(new Error(`Pi RPC root exited before protocol completion (${this.exitStatus.code ?? this.exitStatus.signal ?? "unknown"}).`));
    }
    if (this.transportFailure) {
      // The transport is already broken; never write to it again.
      return Promise.reject(new Error(`Pi RPC transport failed: ${messageOf(this.transportFailure)}`));
    }
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, {
        resolve: (response) => {
          // #971: the ACK-time final-settlement ordinal, captured on the parser
          // line that resolves this request. A caller that samples the ordinal
          // after awaiting sees whatever the parser already consumed from the
          // same stdout chunk, which can include the very settlement that
          // answers this delivery.
          onAccepted?.(this.finalSettledCount);
          resolvePromise(response);
        },
        reject,
      });
      if (!this.proc.stdin?.writable) {
        const error = new Error("Pi RPC stdin is not writable.");
        this.pending.delete(id);
        this.failTransport(error);
        reject(error);
        return;
      }
      try {
        this.proc.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
      } catch (error) {
        // A synchronous write failure means the transport is broken; latch it
        // so the outcome stays a truthful protocol failure. Asynchronous EPIPE
        // is contained by the same latch via the stdin error handler.
        const writeError = error instanceof Error ? error : new Error(String(error));
        this.pending.delete(id);
        this.failTransport(writeError);
        reject(writeError);
      }
    });
  }

  shutdownFailure?: string;

  get terminationError(): string | undefined {
    return this.terminationFailures.size > 0 ? [...this.terminationFailures.values()].join("\n") : undefined;
  }

  get closeCleanupUncertainStatus(): boolean {
    return this.closeCleanupUncertain;
  }

  get terminationWasRequested(): boolean {
    return this.terminationRequested;
  }

  /**
   * Low-level lifecycle-end hint ordinal (`agent_end` and `agent_settled`).
   * It wakes settlement waits; it is never settlement authority (#971).
   */
  get settledGeneration(): number {
    return this.settledCount;
  }

  /**
   * The child's final-settlement ordinal from `agent_settled` events only
   * (#971). A verified receipt generation is authority for this same sequence.
   */
  get finalSettledGeneration(): number {
    return this.finalSettledCount;
  }

  /**
   * Highest final-settlement ordinal observed while background ownership still
   * blocked readiness (#971). A settlement at or below this ordinal cannot
   * evidence the idle transition that follows the last job clearing.
   */
  get lastFinalSettledWhileBackgroundBlocked(): number {
    return this.finalSettledWhileBackgroundBlocked;
  }

  /**
   * Passive lifecycle revision, sampled synchronously around an asynchronous
   * probe to detect a state answer that raced a lifecycle transition (#971).
   */
  get lifecycleRevision(): number {
    return this.lifecycleRevisionCount;
  }

  /** Whether the event stream shows a turn in progress (passive; see field). */
  get turnInProgress(): boolean {
    return this.agentTurnActive;
  }

  /**
   * True when lifecycle activity was observed after the most recent
   * `agent_settled` (#971). A coherent idle probe can still describe a gap
   * after newer work: an automatic turn may have started and emitted a bare
   * low-level `agent_end`, clearing the active-turn flag without any final
   * settlement. Such activity keeps the newest generation unproven, so it must
   * be settled and authenticated rather than completed over.
   */
  get hasLifecycleAfterFinalSettlement(): boolean {
    return this.lifecycleRevisionCount !== this.finalSettlementRevision;
  }

  /**
   * The exact combined wake-hint ordinal recorded when the most recent
   * `agent_settled` was parsed (#971). It is the only hint ordinal a matched
   * final event may advance a wait to; the live hint count can already include
   * low-level ends that no final event has matched yet.
   */
  get lastFinalSettlementHint(): number {
    return this.finalSettlementHint;
  }

  waitForSettled(after = this.settledCount): Promise<void> {
    if (this.settledCount > after) return Promise.resolve();
    if (this.terminationRequested) {
      // Local teardown already happened: nothing will settle, and a waiter
      // opened after it would hang past the adapter's own shutdown (#971).
      return Promise.reject(new PiRpcTerminationRequestedError("Pi RPC process termination was requested."));
    }
    if (this.transportFailure) return Promise.reject(this.transportFailure);
    if (this.exitStatus) {
      // The child is already gone; a settlement that never arrived cannot
      // arrive, so fail now instead of waiting out the executor timeout.
      return Promise.reject(new Error(`Pi RPC exited before protocol completion (${this.exitStatus.code ?? this.exitStatus.signal ?? "unknown"}).`));
    }
    return new Promise((resolvePromise, reject) => this.settledWaiters.push({ after, resolve: resolvePromise, reject }));
  }

  /**
   * Wait until the child's `agent_settled` ordinal exceeds `after` (#971).
   * Same fail-closed transport semantics as `waitForSettled`; unlike that
   * lifecycle-end hint, this ordinal is the one a receipt can acknowledge.
   */
  waitForFinalSettled(after = this.finalSettledCount): Promise<void> {
    if (this.finalSettledCount > after) return Promise.resolve();
    if (this.terminationRequested) {
      return Promise.reject(new PiRpcTerminationRequestedError("Pi RPC process termination was requested."));
    }
    if (this.transportFailure) return Promise.reject(this.transportFailure);
    if (this.exitStatus) {
      return Promise.reject(new Error(`Pi RPC exited before protocol completion (${this.exitStatus.code ?? this.exitStatus.signal ?? "unknown"}).`));
    }
    return new Promise((resolvePromise, reject) => this.finalSettledWaiters.push({ after, resolve: resolvePromise, reject }));
  }

  terminate(): void {
    if (this.terminationRequested) return;
    // Ordinary close already completed this lifecycle. Do not signal a
    // potentially recycled group ID. Locally induced close is not evidence
    // of cleanup and must retain the existing terminal signaling path.
    if (this.closeStatus && !this.closeCleanupUncertain) return;
    this.terminationRequested = true;
    const termination = new PiRpcTerminationRequestedError("Pi RPC process termination was requested.");
    for (const pending of this.pending.values()) pending.reject(termination);
    this.pending.clear();
    this.rejectWaiters(termination);
    // On POSIX, the owned process group remains signalable after its leader
    // exits. Windows deliberately refuses to taskkill a dead/reusable root PID.
    const terminateTree = processTreeTerminator(this.proc);
    const attemptTermination = (signal: NodeJS.Signals): void => {
      try {
        this.recordTerminationFailure(terminateTree(signal));
      } catch (error) {
        this.recordTerminationFailure(`${signal} termination failed (${messageOf(error)}); owned cleanup is uncertain`);
      }
    };
    attemptTermination("SIGTERM");
    this.forceKillTimer = setTimeout(() => {
      this.forceKillTimer = undefined;
      attemptTermination("SIGKILL");
    }, 2_000);
    this.forceKillTimer.unref?.();
  }

  closeInput(): void {
    if (!this.proc.stdin?.writable) return;
    try {
      this.proc.stdin.end();
    } catch (error) {
      // Ending an already-broken transport must not crash the parent; latch
      // it so a later zero exit cannot be reported as success.
      this.failTransport(error);
    }
  }

  closed(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return this.exitPromise;
  }

  rootExited(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return this.rootExitPromise;
  }

  waitForCloseBounded(timeoutMs: number): Promise<BoundedProcessClose> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
      throw new RangeError("timeoutMs must be a non-negative safe integer");
    }
    if (this.closeStatus) {
      return Promise.resolve({
        ...this.closeStatus,
        closeObserved: !this.closeCleanupUncertain,
        exitObserved: true,
      });
    }
    return new Promise((resolvePromise) => {
      let settled = false;
      const finish = (outcome: BoundedProcessClose): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(outcome);
      };
      const timer = setTimeout(() => {
        const status = this.exitStatus ?? (typeof this.proc.exitCode === "number" || this.proc.signalCode !== null
          ? { code: this.proc.exitCode, signal: this.proc.signalCode }
          : { code: null, signal: null });
        this.closeCleanupUncertain = true;
        // Record uncertainty before our own stream destruction can emit close.
        finish({ ...status, closeObserved: false, exitObserved: this.exitStatus !== undefined });
        this.proc.stdin?.destroy();
        this.proc.stdout?.destroy();
        this.proc.stderr?.destroy();
        this.proc.unref();
      }, timeoutMs);
      void this.exitPromise.then((status) => finish({
        ...status,
        closeObserved: !this.closeCleanupUncertain,
        exitObserved: true,
      }));
    });
  }

  output(code: number | null, timedOut: boolean, aborted: boolean): ProcessRunResult {
    return {
      stdout: this.stdout.value,
      stderr: this.stderr.value,
      stdoutTruncated: this.stdout.truncated,
      stderrTruncated: this.stderr.truncated,
      stdoutBytes: this.stdout.bytes,
      stderrBytes: this.stderr.bytes,
      streamEvents: this.stdout.value.split("\n").filter(Boolean).length,
      toolCalls: 0,
      toolResultBytes: 0,
      compactions: 0,
      code,
      timedOut,
      aborted,
      terminationError: this.terminationError,
    };
  }

  /** Fail every outstanding settlement waiter through one path (#971). */
  private rejectWaiters(error: Error): void {
    this.protocolStop.abort(error);
    for (const waiter of this.settledWaiters) waiter.reject(error);
    this.settledWaiters = [];
    for (const waiter of this.finalSettledWaiters) waiter.reject(error);
    this.finalSettledWaiters = [];
  }

  /** One passive lifecycle end: clears the active-turn flag, advances the
   *  wake-up hint ordinal, and releases the waiters it satisfies. */
  private noteLifecycleEnd(): void {
    this.agentTurnActive = false;
    this.lifecycleRevisionCount += 1;
    this.settledCount += 1;
    const ready = this.settledWaiters.filter((waiter) => waiter.after < this.settledCount);
    this.settledWaiters = this.settledWaiters.filter((waiter) => waiter.after >= this.settledCount);
    for (const waiter of ready) waiter.resolve();
  }

  private recordTerminationFailure(failure: string | undefined): void {
    if (!failure) return;
    const signal = failure.startsWith("SIGKILL ") ? "SIGKILL" : "SIGTERM";
    this.terminationFailures.set(signal, failure);
  }

  private consume(chunk: string): void {
    this.stdout.append(chunk);
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const raw = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!raw.trim()) continue;
      this.onJsonl(`${raw}\n`);
      let event: Record<string, unknown>;
      try { event = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
      if (event.type === "tool_execution_start" || event.type === "tool_execution_end" || event.type === "message_end") {
        observePiWatchLine(raw, this.observe, this.redactWatchLine, event);
      }
      if (event.type === "response" && typeof event.id === "string") {
        const pending = this.pending.get(event.id);
        if (!pending) continue;
        this.pending.delete(event.id);
        if (event.success === true) pending.resolve(event);
        else pending.reject(new Error(rpcError(event)));
      } else if (event.type === "extension_error" && event.event === "session_shutdown") {
        this.shutdownFailure = "Pi executor terminal session cleanup failed; completion cannot confirm resource cleanup.";
      } else if (event.type === "tool_execution_end" && typeof event.toolName === "string") {
        let observedResult = event.result;
        if (this.workerMessages && event.toolName === WORKER_MESSAGE_TOOL_NAME) {
          const id = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
          const requested = id === undefined ? undefined : this.pendingMessageInputs.get(id);
          if (id !== undefined) this.pendingMessageInputs.delete(id);
          if (event.isError === false && isRecord(event.result)) {
            try {
              const message = parseWorkerMessage(event.result.details);
              this.workerMessages.send(message);
              // The channel uses details, not args. Keep the submitted text
              // only if it isn't already in the call, without inventing a start.
              observedResult = requested === message ? WORKER_MESSAGE_SUBMITTED : { submittedMessage: message };
            } catch {
              // A malformed or modified result isn't a message. Never let it
              // disrupt the RPC stream or change the worker's outcome.
            }
          }
        }
        this.backgroundReadiness.observeToolResult(event.toolName, event.result, event.isError === true);
        this.onToolObservation?.({
          stage: "end",
          toolName: event.toolName,
          ...(isRecord(event.args) ? { toolInput: event.args } : {}),
          result: observedResult,
          ...(typeof event.isError === "boolean" ? { isError: event.isError } : {}),
          ...(typeof event.toolCallId === "string" ? { observationId: event.toolCallId } : {}),
        });
      } else if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
        if (this.workerMessages && this.onToolObservation && event.toolName === WORKER_MESSAGE_TOOL_NAME
          && typeof event.toolCallId === "string") {
          try {
            this.pendingMessageInputs.set(event.toolCallId, parseWorkerMessage(event.args));
          } catch {
            // Only a bounded valid input can match a submitted message.
            this.pendingMessageInputs.delete(event.toolCallId);
          }
        }
        this.onToolObservation?.({
          stage: "start",
          toolName: event.toolName,
          ...(isRecord(event.args) ? { toolInput: event.args } : {}),
          ...(typeof event.toolCallId === "string" ? { observationId: event.toolCallId } : {}),
        });
      } else if (event.type === "agent_start" || event.type === "turn_start") {
        this.agentTurnActive = true;
        this.lifecycleRevisionCount += 1;
      } else if (event.type === "agent_end") {
        // Low-level run end: a wake-up hint only, never a settlement (#971).
        this.noteLifecycleEnd();
      } else if (event.type === "agent_settled") {
        // The child's own settlement boundary. Its extension signed the
        // matching receipt before this line reached stdout.
        this.finalSettledCount += 1;
        // Ownership is sampled at parse time, not when a poll later notices the
        // idle transition, so a genuine wake turn that settles after the last
        // job cleared keeps its own ordinal (#971).
        if (this.backgroundReadiness.snapshot().running.length > 0) {
          this.finalSettledWhileBackgroundBlocked = this.finalSettledCount;
        }
        this.noteLifecycleEnd();
        this.finalSettlementRevision = this.lifecycleRevisionCount;
        // The final event is itself a wake hint: record the combined ordinal it
        // produced so a matched receipt can advance its cursor to exactly this
        // point rather than to whatever the count happens to be later (#971).
        this.finalSettlementHint = this.settledCount;
        const settled = this.finalSettledWaiters.filter((waiter) => waiter.after < this.finalSettledCount);
        this.finalSettledWaiters = this.finalSettledWaiters.filter((waiter) => waiter.after >= this.finalSettledCount);
        for (const waiter of settled) waiter.resolve();
      }
    }
  }
}

async function compactInterruptedSession(input: {
  launch: PiLaunchCommand;
  model: string;
  thinkingLevel: ThinkingLevel;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  args: string[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onProcessStart?: ExecutorRequest["onProcessStart"];
  onProcessExit?: ExecutorRequest["onProcessExit"];
}): Promise<void> {
  if (input.signal?.aborted) throw abortError(input.signal);
  const args = [
    "--model", input.model,
    "--mode", "rpc",
    "--thinking", input.thinkingLevel,
    "--session", input.sessionFile,
    ...input.args,
  ];

  await new Promise<void>((resolve, reject) => {
    // #204: the compaction recovery child uses the same alias-independent
    // resolution as the main RPC executor launch.
    const childEnv = { ...input.env, PWD: input.cwd };
    const invocation = resolvePiLaunchSpawn(input.launch, args, childEnv);
    if (!invocation.ok) {
      reject(new Error(invocation.error));
      return;
    }
    const proc = spawn(invocation.file, invocation.args, {
      cwd: input.cwd,
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const processIdentity = proc.pid === undefined
      ? undefined
      : { pid: proc.pid, processGroupId: process.platform === "win32" ? undefined : proc.pid };
    let lifecycleStartInvoked = false;
    let lifecycleStart: Promise<void> | undefined;
    let buffer = "";
    let stderr = "";
    let settled = false;
    let finishing = false;
    let completionError: Error | undefined;
    let lifecycleCompletion: Promise<void> | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let cleanupDeadlineTimer: NodeJS.Timeout | undefined;
    let rootExitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const terminationErrors: string[] = [];
    let phase: "state" | "compact" = "state";

    const terminateTree = processTreeTerminator(proc);
    const stop = (signal: NodeJS.Signals) => {
      // Preserve POSIX process-group signaling after leader exit. Windows
      // cleanup fails closed rather than taskkilling a dead/reusable root PID.
      try {
        const failure = terminateTree(signal);
        if (failure) terminationErrors.push(failure);
      } catch (error) {
        terminationErrors.push(`${signal} termination failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const requestFinish = (error?: Error) => {
      if (finishing || settled) return;
      finishing = true;
      completionError = error;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      stop("SIGTERM");
      forceKillTimer = setTimeout(() => stop("SIGKILL"), 2_000);
      forceKillTimer.unref?.();
      cleanupDeadlineTimer = setTimeout(() => {
        if (settled) return;
        const status = rootExitStatus ?? (typeof proc.exitCode === "number" || proc.signalCode !== null
          ? { code: proc.exitCode, signal: proc.signalCode }
          : { code: null, signal: null });
        const exitObserved = rootExitStatus !== undefined || typeof proc.exitCode === "number" || proc.signalCode !== null;
        terminationErrors.push(
          "cleanup uncertain: child close was not observed before the teardown deadline; the owned root or descendants may remain live",
        );
        // Settle as uncertain before local pipe destruction can emit close;
        // releasing those endpoints does not prove descendant termination.
        const cleanup = finishAfterClose(status.code, status.signal, exitObserved);
        proc.stdin.destroy();
        proc.stdout.destroy();
        proc.stderr.destroy();
        proc.unref();
        void cleanup;
      }, 2_000 + PROCESS_TREE_CLEANUP_GRACE_MS);
    };
    const finishAfterClose = async (
      code: number | null,
      signal: NodeJS.Signals | null,
      exitObserved = true,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (cleanupDeadlineTimer) clearTimeout(cleanupDeadlineTimer);
      input.signal?.removeEventListener("abort", onAbort);
      try {
        lifecycleCompletion ??= (async () => {
          let startError: unknown;
          try {
            await lifecycleStart;
          } catch (error) {
            startError = error instanceof Error ? error : new Error(messageOf(error));
          }
          if (exitObserved && lifecycleStartInvoked && processIdentity) {
            await input.onProcessExit?.({ ...processIdentity, code, signal });
          }
          if (startError) throw startError;
        })();
        void lifecycleCompletion.catch(() => undefined);
        const lifecycleOutcome = await waitForPromiseBounded(
          lifecycleCompletion,
          2_000 + PROCESS_TREE_CLEANUP_GRACE_MS,
        );
        const terminationDetail = terminationErrors.length > 0
          ? ` Termination attempts failed before child close: ${terminationErrors.join("; ")}`
          : "";
        if (lifecycleOutcome.kind === "timeout") {
          const completionDetail = completionError?.message ?? "Executor compaction cleanup failed.";
          reject(new Error(
            `${completionDetail} Lifecycle callbacks did not settle within ${2_000 + PROCESS_TREE_CLEANUP_GRACE_MS}ms; process identity or exit persistence is unconfirmed.${terminationDetail}`,
          ));
          return;
        }
        if (lifecycleOutcome.kind === "rejected") {
          const completionDetail = completionError && messageOf(completionError) !== messageOf(lifecycleOutcome.error)
            ? `${completionError.message} `
            : "";
          reject(new Error(`${completionDetail}Lifecycle callback failed: ${messageOf(lifecycleOutcome.error)}${terminationDetail}`));
          return;
        }
        if (completionError || terminationErrors.length > 0) {
          const detail = terminationDetail;
          reject(new Error(`${completionError?.message ?? "Executor compaction cleanup failed."}${detail}`));
        } else resolve();
      } catch (lifecycleError) {
        reject(new Error(`Executor lifecycle callback failed: ${messageOf(lifecycleError)}`));
      }
    };
    const fail = (message: string) => {
      const admitted = input.launch.admitted ? input.launch.command : undefined;
      const detail = redactAdmittedPiPath(stderr, admitted).trim().slice(-2000);
      requestFinish(new Error(`${redactAdmittedPiPath(message, admitted)}${detail ? ` Stderr: ${detail}` : ""}`));
    };
    const send = (value: object) => {
      if (!proc.stdin.writable) return fail("Executor RPC stdin closed during compaction recovery.");
      proc.stdin.write(`${JSON.stringify(value)}\n`);
    };
    const deadline = Date.now() + input.timeoutMs;
    const timer = setTimeout(() => fail(`Executor compaction recovery timed out after ${input.timeoutMs}ms.`), input.timeoutMs);
    const onAbort = () => requestFinish(abortError(input.signal));
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) onAbort();

    // Only the POSIX pass-through keeps the bare `pi` name; a missing default
    // Pi CLI there surfaces as an actionable diagnostic instead of raw ENOENT.
    const isDefaultPiPassThrough = !input.launch.admitted && invocation.file === DEFAULT_PI_COMMAND;
    proc.on("error", (error) => requestFinish(translatePiLaunchSpawnError(error, input.launch.admitted, isDefaultPiPassThrough)));
    proc.stdin.on("error", (error) => requestFinish(error));
    // Output-pipe errors would otherwise surface as uncaught stream
    // exceptions; route them through the same fail-closed finish path.
    proc.stdout.on("error", (error) => requestFinish(error));
    proc.stderr.on("error", (error) => requestFinish(error));
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-8_192);
    });
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (event.type !== "response") continue;
        if (phase === "state" && event.id === "review-gate-state") {
          if (event.success !== true) return fail(`Could not reopen executor session: ${rpcError(event)}`);
          // The reopened session must be exactly the recorded one before any
          // compaction is written into it.
          try {
            nativeSessionIdentity({ data: event.data }, input.sessionId, input.cwd, input.sessionFile);
          } catch (error) {
            return fail(messageOf(error));
          }
          phase = "compact";
          send({ id: "review-gate-compact", type: "compact", customInstructions: recoveryCompactionInstructions });
        } else if (phase === "compact" && event.id === "review-gate-compact") {
          if (event.success === true) return requestFinish();
          const message = rpcError(event);
          // These responses prove the reopened branch is already compacted or
          // below the compaction floor; either is safe to resume.
          if (/already compacted|nothing to compact/i.test(message)) return requestFinish();
          return fail(`Executor context compaction failed: ${message}`);
        }
      }
    });
    proc.once("exit", (code, signal) => { rootExitStatus = { code, signal }; });
    proc.on("close", (code, signal) => {
      if (!finishing) completionError = new Error(`Executor RPC exited with status ${code} during compaction recovery.`);
      void finishAfterClose(code, signal, rootExitStatus !== undefined);
    });
    lifecycleStart = (async () => {
      if (!processIdentity) throw new Error(`Could not determine pid for ${input.launch.admitted ? ADMITTED_PI_LABEL : input.launch.command}.`);
      lifecycleStartInvoked = true;
      await input.onProcessStart?.(processIdentity);
      if (Date.now() >= deadline && !finishing) {
        fail(`Executor compaction recovery timed out after ${input.timeoutMs}ms.`);
        return;
      }
      if (!settled && !finishing) send({ id: "review-gate-state", type: "get_state" });
    })();
    void lifecycleStart.catch((error) => requestFinish(error instanceof Error ? error : new Error(messageOf(error))));
  });
}

const recoveryCompactionInstructions = [
  "Preserve the task objective, completed investigation, edits, validation results, and exact remaining work.",
  "This session will be resumed automatically after compaction.",
].join(" ");

const backgroundCompletionPrompt = [
  "ShellStart work that previously blocked this executor reached an idle transition.",
  "Re-check ShellList because a newer job may have started after the transition was observed.",
  "Inspect completed results and the workspace, address any failure, and finish the original task when current background readiness permits.",
  "Do not claim success from process exit alone; verify the requested outcome before responding.",
].join(" ");

async function waitForBackgroundProcesses(
  readiness: BackgroundProcessReadiness,
  signal: AbortSignal | undefined,
  rootExit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  shouldStop: () => boolean,
  /** #596 part 2: per-poll attention hook (blocked-settlement attention).
   *  Synchronous by contract and never awaited: it must not delay readiness
   *  polling, the stop checks, or teardown, and it never ends the wait early.
   *  It is called with the sample the loop already took and only reports. */
  onPoll?: (running: TrackedBackgroundProcess[]) => void,
): Promise<void> {
  const rootExitWait = rootExit.then((status) => ({ kind: "root-exit" as const, status }));
  for (;;) {
    const running = readiness.snapshot().running;
    if (running.length === 0) {
      // Forward the cleared observation before returning so a later wait cannot
      // inherit grace from a set that is no longer blocked.
      onPoll?.(running);
      return;
    }
    if (signal?.aborted) throw abortError(signal);
    if (shouldStop()) return;
    onPoll?.(running);
    const outcome = await Promise.race([
      new Promise<{ kind: "poll" }>((resolvePromise) => setTimeout(() => resolvePromise({ kind: "poll" }), 100)),
      rootExitWait,
    ]);
    if (outcome.kind === "root-exit") {
      const { code, signal: exitSignal } = outcome.status;
      throw new Error(`Pi RPC root exited while waiting for background process readiness (${code ?? exitSignal ?? "unknown"}).`);
    }
  }
}

const ATTENTION_NOTICE_PREFIX = "Settlement of this task is blocked by background job(s)";
const ATTENTION_NOTICE_SUFFIX = " whose ownership evidence does not verify that their processes are gone; process cleanup is unverified; the executor cannot complete, and nothing is reviewed or landed while this persists; this is not a successful completion; neither a ShellStop acknowledgement nor a missing launcher PID is sufficient by itself; explicit recovery: SubtasksInterrupt with interrupt_as_failure attempts to stop the task without landing; it does not guarantee writer quiescence or a checkpoint, and an in-place task's writes stay in the workspace.";

/**
 * One bounded, single-paragraph actionable notice for a blocked settlement. It
 * claims only what the readiness sample proves: the task's settlement is
 * blocked by these jobs' unreadable ownership, never that a turn completed.
 *
 * The fixed cleanup and recovery text is reserved first and only the job list
 * is fitted into the remaining budget (`+N more` marker plus progressive
 * per-entry clipping), so a maximum-size notice still carries the
 * no-landing wording and the `SubtasksInterrupt` recovery instruction instead
 * of losing the tail. Exported as a test seam for that guarantee.
 */
export function blockedSettlementNotice(running: TrackedBackgroundProcess[]): string {
  const listed = running.slice(0, BACKGROUND_ATTENTION_MAX_JOBS);
  const budget = Math.max(
    0,
    BACKGROUND_ATTENTION_MAX_CHARS - ATTENTION_NOTICE_PREFIX.length - ATTENTION_NOTICE_SUFFIX.length - 2,
  );
  const more = running.length > listed.length ? `, +${running.length - listed.length} more` : "";
  let idChars = BACKGROUND_ATTENTION_MAX_ID;
  let labelChars = BACKGROUND_ATTENTION_MAX_LABEL;
  let body = "";
  for (;;) {
    body = `${listed.map((job) => `${clipOneLine(job.id, idChars)} (${clipOneLine(job.label, labelChars)})`).join(", ")}${more}`;
    if (body.length <= budget
      || (idChars <= BACKGROUND_ATTENTION_MIN_ENTRY && labelChars <= BACKGROUND_ATTENTION_MIN_ENTRY)) break;
    idChars = Math.max(BACKGROUND_ATTENTION_MIN_ENTRY, Math.floor(idChars / 2));
    labelChars = Math.max(BACKGROUND_ATTENTION_MIN_ENTRY, Math.floor(labelChars / 2));
  }
  return clipOneLine(`${ATTENTION_NOTICE_PREFIX} ${body}${ATTENTION_NOTICE_SUFFIX}`, BACKGROUND_ATTENTION_MAX_CHARS);
}

/** What blocked-settlement attention has already decided for this run. */
export interface BlockedSettlementAttentionState {
  /** How long a blocker set must stay continuously blocked before it is told. */
  readonly graceMs: number;
  /** The blocked set plus the settled generation the current grace counts
   *  for; undefined when nothing is blocked. A later settled generation (a
   *  turn ended, even one that started and ended between samples) is a new
   *  episode, never proof of anything. */
  graceKey?: string;
  graceStart?: number;
  /** Whether this episode has already been told. */
  notified?: boolean;
}

/**
 * The blocked set of one readiness sample: the sorted ids when the sample is
 * non-empty and EVERY entry carries the unverifiable-ownership flag;
 * otherwise undefined (nothing is blocked only by unverifiable ownership).
 */
export function blockedSettlementKey(running: TrackedBackgroundProcess[]): string | undefined {
  const blocked = running.length > 0 && running.every((job) => job.ownership === "unverifiable");
  return blocked ? JSON.stringify(running.map((job) => job.id).sort()) : undefined;
}

/**
 * #596 part 2: one blocked-settlement attention decision, evaluated
 * synchronously on a readiness sample.
 *
 * A Windows ShellStart job without verifiable ownership evidence keeps
 * background readiness blocked by design (fail closed), so a run can wait on
 * it indefinitely. This decides when to say so, and nothing else: it does not
 * probe the executor, send any request, or change the wait, its timeout
 * suspension, or teardown.
 *
 * - the sample is blocked only when `blockedSettlementKey` names a set AND
 *   the executor is not working (`executorBusy`: a turn in progress, or a
 *   steering delivery pending or not yet settled). While it is working,
 *   unverifiable ownership is not yet the only thing preventing settlement;
 * - an episode is one exact blocked set within one settled generation. No
 *   blocked set ends the episode, and any change — a job clearing, a flag
 *   flap, a newly started already-flagged job, the executor working, or a
 *   later settled generation — starts a new one on this very sample: the
 *   grace restarts and nothing told earlier suppresses the new episode;
 * - a notice is due once the episode has lasted the full grace period, at
 *   most once per episode.
 *
 * Pure over `(sample, now, settledGeneration, state, executorBusy)`, and
 * exported as the test seam for those rules.
 */
export function blockedSettlementAttentionDecision(
  running: TrackedBackgroundProcess[],
  now: number,
  settledGeneration: number,
  state: BlockedSettlementAttentionState,
  executorBusy = false,
): { state: BlockedSettlementAttentionState; notice?: string } {
  const blockedKey = executorBusy ? undefined : blockedSettlementKey(running);
  if (blockedKey === undefined) {
    return { state: state.graceKey === undefined ? state : { graceMs: state.graceMs } };
  }
  const graceKey = `${blockedKey}|${settledGeneration}`;
  if (graceKey !== state.graceKey) {
    return { state: { graceMs: state.graceMs, graceKey, graceStart: now } };
  }
  const graceStart = state.graceStart ?? now;
  if (!state.notified && now - graceStart >= state.graceMs) {
    return { state: { ...state, graceStart, notified: true }, notice: blockedSettlementNotice(running) };
  }
  return { state: { ...state, graceStart } };
}

/** Collapse whitespace and bound one notice fragment. */
function clipOneLine(value: string, maxChars: number): string {
  const single = value.replace(/\s+/g, " ").trim();
  return single.length <= maxChars ? single : `${single.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Interpret a `get_state` answer as an executor-state sample.
 *
 * #971: a successful RPC envelope is not by itself proof of an idle executor.
 * A sample whose streaming or queued-message fields are missing or malformed
 * cannot authenticate settlement, block a steering decision, or acknowledge an
 * interruption, so it fails through the existing protocol/recovery path
 * instead of defaulting to the permissive idle reading.
 */
function rpcState(response: Record<string, unknown>): { isStreaming: boolean; pendingMessageCount: number } {
  const data = isRecord(response.data) ? response.data : undefined;
  const isStreaming = data !== undefined && typeof data.isStreaming === "boolean" ? data.isStreaming : undefined;
  const pendingValue = data?.pendingMessageCount;
  const pendingMessageCount = Number.isSafeInteger(pendingValue) && (pendingValue as number) >= 0
    ? pendingValue as number
    : undefined;
  if (isStreaming === undefined || pendingMessageCount === undefined) {
    throw new Error("Pi executor state probe returned no usable streaming or pending-message state; settlement and completion cannot be authenticated.");
  }
  return { isStreaming, pendingMessageCount };
}

/** Normalize native paths without reading the transcript or requiring a fresh file to exist. */
function nativeSessionPath(value: string | undefined, childCwd: string, sessionId: string): string {
  const absolute = typeof value === "string" && value.length > 0
    ? (isAbsolute(value) ? value : resolve(childCwd, value))
    : "";
  if (!isValidNativeSessionFile(absolute)) {
    throw new Error(`Executor session ${sessionId} has no valid recorded native session file.`);
  }
  try {
    return join(realpathSync(dirname(absolute)), basename(absolute));
  } catch {
    return absolute;
  }
}

/** Require the requested native id and, on resume, its exact recorded file. */
function nativeSessionIdentity(
  response: Record<string, unknown>,
  sessionId: string,
  childCwd: string,
  expectedFile: string | undefined,
): string {
  const data = isRecord(response.data) ? response.data : {};
  if (data.sessionId !== sessionId) {
    throw new Error(`Pi executor reported session ${String(data.sessionId)}, expected ${sessionId}.`);
  }
  const file = nativeSessionPath(typeof data.sessionFile === "string" ? data.sessionFile : undefined, childCwd, sessionId);
  if (expectedFile !== undefined && file !== expectedFile) {
    throw new Error(`Pi executor reopened ${file}, expected the recorded session file ${expectedFile}.`);
  }
  return file;
}

function rpcError(event: Record<string, unknown>): string {
  if (typeof event.error === "string") return event.error;
  const error = event.error as Record<string, unknown> | undefined;
  if (typeof error?.message === "string") return error.message;
  return "unknown RPC error";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error("Executor recovery was cancelled.");
}

function childArgs(args: readonly string[], toolArgs: readonly string[]): string[] {
  return [
    ...args,
    "--extension", resolve(__dirname, "../../index.js"),
    ...toolArgs,
  ];
}

function executorEnv(
  toolCatalog: ExecutorToolCatalog,
  protection?: ToolProtectionLaunchPin,
  settlement?: PiSettlementBootstrap,
): NodeJS.ProcessEnv {
  const next = { ...process.env };
  // The child must load the review-gate extension in its executor role so the
  // already-designed registration of web tools and background shell runs.
  // PI_REVIEW_GATE_DISABLED would short-circuit activate() before the
  // executor-role branch, so it must never reach the child, even when the
  // parent process itself is disabled. PI_EXTRA_EXTENSIONS is dropped so only
  // the explicitly passed --extension loads in the child.
  delete next.PI_REVIEW_GATE_DISABLED;
  delete next.PI_EXTRA_EXTENSIONS;
  delete next[PI_SETTLEMENT_SECRET_ENV];
  delete next[PI_SETTLEMENT_PATH_ENV];
  delete next[PI_SETTLEMENT_SESSION_ENV];
  delete next[PI_SETTLEMENT_CHILD_ENV];
  for (const suffix of ["SECRET", "PATH", "SESSION", "CHILD"]) delete next[`PI_REVIEW_GATE_QUIESCENCE_${suffix}`];
  next.PI_REVIEW_GATE_RUNTIME_ROLE = "executor";
  next[EXECUTOR_TOOL_CATALOG_ENV] = JSON.stringify(toolCatalog);
  // One-shot trusted parent-issued pin. It carries only the shared protection
  // fields and selected external auditor definition, when applicable. Its
  // configured environment can be sensitive; the child captures and erases the
  // bootstrap before its first await. This is not a same-user OS sandbox.
  if (protection) next[TOOL_PROTECTION_BOOTSTRAP_ENV] = createToolProtectionBootstrap(protection);
  else delete next[TOOL_PROTECTION_BOOTSTRAP_ENV];
  if (settlement) Object.assign(next, piSettlementEnvironment(settlement));
  return next;
}
