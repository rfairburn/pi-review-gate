import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import type {
  HookCallback,
  Options as ClaudeOptions,
  Query,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  SpawnOptions,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeExecutorConfig } from "../../config";
import {
  PROCESS_TREE_CLEANUP_GRACE_MS,
  reviewerEnv,
  processTreeTerminator,
  waitForPromiseBounded,
  type ProcessRunResult,
} from "../../adapters/process";
import { BoundedTextAccumulator, MEBIBYTE } from "../../jsonl";
import { parseClaudeUsage } from "../../usage";
import { ClaudeStreamJsonParser, ClaudeStreamActivityExtractor } from "../progress";
import { writeExecutorArtifacts } from "../artifacts";
import type { ExecutorAdapter, ExecutorInteractionAcknowledgement, ExecutorRequest, ExecutorToolObservation, ExecutorTurn } from "../types";
import { createExecutorToolCatalog, rejectPreCutoverRequestFields } from "../tool-catalog";
import { isRecord } from "../../record-guard";
import { redactSensitiveText } from "../../redaction";
import { claudeBytePayload, claudeMediaRecord, retainedPositions } from "../../evidence";
import { hasWithheldSessionSpawnCreation, isSessionSpawnToolName, SESSION_SPAWN_WITHHELD_CLONE } from "../../session-host/spawn-evidence";
import { SAFE_CLONE_NOTICES } from "../../session-host/workspace-creation";
import { currentWatchObserver, type WatchObserver } from "../watch-events";
import { parseWorkerMessage, WORKER_MESSAGE_DESCRIPTION, WORKER_MESSAGE_SUBMITTED, WORKER_MESSAGE_TOOL_NAME } from "../worker-message";

const dynamicImport = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<typeof import("@anthropic-ai/claude-agent-sdk")>;

// Terminal results that miss the current completion target are buffered
// briefly so a failed steering attempt can restore tracking for the original
// turn even when its result arrived while the native interrupt request was
// still pending (issue #63).
const UNKEYED_RESULT_KEY = "__unkeyed__";

/**
 * The read-only research profile's per-call tool gate (#818): a PreToolUse hook
 * that denies every tool outside the profile. A hook runs for every tool call,
 * including allow-listed tools and the read-only tools Claude Code approves on
 * its own, which a `canUseTool` callback is never consulted for. It only ever
 * denies; a profile tool gets no decision and keeps the normal permission flow
 * (`tools`, `allowedTools`, `dontAsk`).
 */
function researchProfileGate(researchTools: readonly string[]): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse" || researchTools.includes(input.tool_name)) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Tool ${input.tool_name} is outside the read-only research profile.`,
      },
    };
  };
}
const MAX_BUFFERED_RESULTS = 8;

// Explicit interruption is terminal for the run and must not wait on a
// superseded steering target's result or the executor timeout (#310): the
// native acknowledgement and the interrupted turn's terminal result share
// this bound before the session is shut down regardless.
const CLAUDE_INTERRUPT_SETTLE_MS = 5_000;

// Native Claude background work (#218). The installed Agent SDK documents
// `system/background_tasks_changed` as the authoritative level signal for the
// full set of live background tasks (Bash `run_in_background` and background
// subagents alike) with REPLACE semantics. Membership is taken from that level
// only — never by pairing task_started/task_notification edges or by reading
// model prose — so a missed bookend cannot strand the run. The level is
// per-process and emits nothing at startup; this run owns exactly one CLI
// process, so its documented baseline is the empty set.
const CLAUDE_NATIVE_BACKGROUND_TOOLS: Readonly<Record<string, "explicit" | "default">> = {
  Bash: "explicit",
  Task: "default",
  Agent: "default",
};

const CLAUDE_NATIVE_BACKGROUND_INSPECTION_PROMPT = [
  "Native background work launched in this session reached an idle transition.",
  "Inspect the completed task results and the workspace before finishing: read the task output and check the files or commands it affected, address any failure, and report only what you actually observed.",
  "Do not start new background work unless the original task still requires it, and then finish the original task with your final response.",
].join(" ");

/** One provider tool call. IDs are local to the root or child launch. */
interface ClaudeToolUseRecord {
  toolName: string;
  toolInput: Record<string, unknown>;
}

interface ClaudeChildToolActivity {
  /** Parent launch tool-use id -> provider-reported native subagent id. */
  agentIds: Map<string, string>;
  /** Child observations waiting for that structured launch result. */
  pending: Map<string, ExecutorToolObservation[]>;
}

/**
 * Live native background state for one Claude run. `tasks` mirrors the SDK
 * level signal exactly; every other field records whether this adapter still
 * owes the worker an inspection before it may report normal success.
 */
interface ClaudeNativeBackgroundState {
  /** Live task ids from the SDK level signal; each payload replaces this set. */
  tasks: Set<string>;
  /** Native background activity observed this turn still owes inspection. */
  observedInTurn: boolean;
  /** Background launch tool_use id -> level-evidence generation when observed. */
  pendingLaunches: Map<string, number>;
  /** Level-evidence generation of each successful native background launch. */
  completedLaunches: number[];
  /** Count of well-formed level payloads seen this session (monotonic). */
  levelGeneration: number;
  /** A matching success result is held until the level signal reports no live task. */
  awaitingDrain: boolean;
  /** Completion target whose result is held for the current drain wait. */
  drainTargetUuid: string | undefined;
  /** Completion target requested to inspect background results. */
  inspectionTargetUuid: string | undefined;
  /** A level signal arrived with an unusable payload. */
  levelMalformed: boolean;
}

const CLAUDE_RESEARCH_TOOL_MAP = new Map([
  ["read", "Read"],
  ["grep", "Grep"],
  ["glob", "Glob"],
  ["find", "Glob"],
  ["ls", "Glob"],
  ["WebFetch", "WebFetch"],
  ["WebSearch", "WebSearch"],
]);

const CLAUDE_RESEARCH_POLICY_FLAGS = [
  "--add-dir",
  "--agent",
  "--agents",
  "--allow-dangerously-skip-permissions",
  "--allowed-tools",
  "--allowedTools",
  "--chrome",
  "--dangerously-skip-permissions",
  "--disallowed-tools",
  "--disallowedTools",
  "--mcp-config",
  "--no-chrome",
  "--permission-mode",
  "--plugin-dir",
  "--setting-sources",
  "--settings",
  "--strict-mcp-config",
  "--tools",
] as const;

export interface ClaudeExecutorDependencies {
  loadSdk?: () => Promise<Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "query"> &
    Partial<Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "tool" | "createSdkMcpServer">>>;
  /** Bound for explicit-interrupt acknowledgement plus terminal result (#310), and for the interrupt a timeout or cancellation sends. */
  interruptSettleMs?: number;
  /** Per-signal grace for verifying owned process shutdown after interruption, timeout or cancellation (#310). */
  processCleanupGraceMs?: number;
}

/** Claude executor using the official Agent SDK streaming control surface. */
export class ClaudeExecutorAdapter implements ExecutorAdapter {
  readonly kind = "claude-cli";
  readonly toolEventObservability = {
    mode: "structured",
    description: "Claude Agent SDK assistant tool_use and user tool_result blocks are forwarded; delivery may race the child mutation, so prior state is not verified.",
  } as const;
  readonly model?: string;

  constructor(
    private readonly config: ClaudeExecutorConfig,
    private readonly dependencies: ClaudeExecutorDependencies = {},
  ) {
    this.model = config.model;
  }

  async run(request: ExecutorRequest): Promise<ExecutorTurn> {
    const observe = currentWatchObserver();
    rejectPreCutoverRequestFields(request);
    const readOnly = request.workspaceAccess === "read-only";
    const toolCatalog = request.executorToolCatalog
      ? createExecutorToolCatalog(
          request.executorToolCatalog.allowedToolCatalog,
          request.executorToolCatalog.initialActiveTools,
        )
      : undefined;
    // Claude has no adapter-specific deferred activation channel. Until it
    // does, preserve the full role-authorized research catalog.
    const researchTools = readOnly ? claudeResearchTools(toolCatalog?.allowedToolCatalog) : [];
    if (readOnly) assertClaudeResearchArgsSafe(this.config.args);
    const requestedSessionId = request.session?.id ?? randomUUID();
    const initialUuid = randomUUID();
    const input = new AsyncMessageQueue();
    const stdout = new BoundedTextAccumulator(100 * MEBIBYTE);
    const stderr = new BoundedTextAccumulator(16 * MEBIBYTE);
    const parser = new ClaudeStreamJsonParser();
    const activity = new ClaudeStreamActivityExtractor(
      (message) => request.onUpdate?.(message),
      { includeModelUpdates: true },
    );
    let query: Query | undefined;
    let child: ChildProcess | undefined;
    let processIdentity: { pid: number; processGroupId?: number } | undefined;
    let lifecycleStart: Promise<void> = Promise.resolve();
    let lifecycleExit: Promise<void> = Promise.resolve();
    let targetUuid = initialUuid;
    let finalResult: SDKResultMessage | undefined;
    let effectiveSessionId = requestedSessionId;
    let protocolFailure: string | undefined;
    let steerDeliveryFailure: string | undefined;
    let sessionClosed = false;
    const pendingSteerDeliveries = new Set<Promise<void>>();
    let timedOut = false;
    let aborted = false;
    let interruptedByControl = false;
    let finished = false;
    // The single owned-process shutdown of an explicit interruption (#310),
    // timeout or cancellation: started at the settlement boundary, awaited by
    // both the interrupt acknowledgement and run cleanup. Resolves with a diagnostic
    // when shutdown could not be verified, undefined otherwise.
    let ownedShutdown: Promise<string | undefined> | undefined;
    let terminationFailure: string | undefined;
    // The exit report delivered through onProcessExit, the canonical owned
    // lifecycle record. After explicit interruption it is withheld until the
    // whole owned group is verified gone and never fabricated otherwise.
    let exitReported: Promise<void> | undefined;
    const nativeBackground: ClaudeNativeBackgroundState = {
      tasks: new Set(),
      observedInTurn: false,
      pendingLaunches: new Map(),
      completedLaunches: [],
      levelGeneration: 0,
      awaitingDrain: false,
      drainTargetUuid: undefined,
      inspectionTargetUuid: undefined,
      levelMalformed: false,
    };

    const sdk = await (this.dependencies.loadSdk?.() ?? dynamicImport("@anthropic-ai/claude-agent-sdk"));
    const abortController = new AbortController();
    const spawnClaudeCodeProcess = (options: SpawnOptions): SpawnedProcess => {
      // The SDK-generated policy flags must be final for read-only turns so
      // arbitrary external-agent arguments cannot widen the research profile.
      const args = readOnly
        ? [...(this.config.args ?? []), ...options.args]
        : [...options.args, ...(this.config.args ?? [])];
      child = spawn(options.command, args, {
        cwd: options.cwd,
        env: reviewerEnv({ ...options.env, ...this.config.env }),
        detached: process.platform !== "win32",
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        signal: options.signal,
      });
      if (child.pid !== undefined) {
        processIdentity = {
          pid: child.pid,
          processGroupId: process.platform === "win32" ? undefined : child.pid,
        };
        lifecycleStart = Promise.resolve(request.onProcessStart?.(processIdentity));
      }
      lifecycleExit = new Promise((resolvePromise) => {
        child!.once("exit", (code, signal) => {
          if (interruptedByControl || ownedShutdown) {
            resolvePromise();
            return;
          }
          exitReported = Promise.resolve(processIdentity && request.onProcessExit?.({ ...processIdentity, code, signal }));
          void exitReported.finally(resolvePromise);
        });
        child!.once("error", () => resolvePromise());
      });
      return child as unknown as SpawnedProcess;
    };

    const channel = request.workerMessages;
    let messaging: ClaudeOptions["mcpServers"];
    const allowedTools = [...researchTools];
    if (channel) {
      try {
        if (!sdk.tool || !sdk.createSdkMcpServer) throw new Error("Unsupported SDK");
        const { z } = await import("zod");
        const send = sdk.tool(WORKER_MESSAGE_TOOL_NAME, WORKER_MESSAGE_DESCRIPTION,
          { message: z.string() }, async (args) => {
            if (sessionClosed || finished || request.signal?.aborted) throw new Error("Worker no longer active");
            channel.send(parseWorkerMessage(args));
            return { content: [{ type: "text", text: WORKER_MESSAGE_SUBMITTED }] };
          });
        messaging = { parent: sdk.createSdkMcpServer({ name: "parent", tools: [send], alwaysLoad: true }) };
        allowedTools.push(`mcp__parent__${WORKER_MESSAGE_TOOL_NAME}`);
      } catch {
        channel.unavailable("Claude SDK in-process MCP is unavailable");
      }
    }
    const options: ClaudeOptions = {
      cwd: request.cwd,
      model: this.config.model,
      permissionMode: readOnly ? "dontAsk" : "auto",
      tools: readOnly ? researchTools : { type: "preset", preset: "claude_code" },
      ...(readOnly ? {
        settingSources: [],
        skills: [] as string[],
        plugins: [],
        strictMcpConfig: true,
        // #818: the per-call gate is a PreToolUse hook, never `canUseTool`, which
        // Claude Code does not consult for allow-listed or self-approved read-only
        // tools under `dontAsk` (and the SDK warns about it on every turn).
        hooks: { PreToolUse: [{ hooks: [researchProfileGate(allowedTools)] }] },
      } : {}),
      ...(readOnly || messaging ? { allowedTools, mcpServers: messaging ?? {} } : {}),
      includePartialMessages: true,
      persistSession: true,
      pathToClaudeCodeExecutable: this.config.command ?? "claude",
      env: reviewerEnv({ ...process.env, ...this.config.env }),
      abortController,
      spawnClaudeCodeProcess,
      stderr: (chunk) => stderr.append(chunk),
      ...(request.session ? { resume: requestedSessionId } : { sessionId: requestedSessionId }),
    };

    query = sdk.query({ prompt: input, options });
    const activeQuery = query;
    const unmatchedResults = new Map<string, SDKResultMessage>();
    const toolUses = new Map<string, ClaudeToolUseRecord>();
    const childToolActivity: ClaudeChildToolActivity = { agentIds: new Map(), pending: new Map() };
    let settleNow: (() => void) | undefined;
    // #218: while the SDK level signal reports live background tasks, a
    // matching success result is not final. When that level drains, one
    // explicit inspection turn lets the worker read the completed task results
    // before normal settlement. The session stays open for both intervals; the
    // existing configured timeout remains the absolute bound and explicit
    // interruption still terminates the run immediately.
    const requestNativeBackgroundInspection = (reason: string): void => {
      if (finished || sessionClosed) return;
      const messageUuid = randomUUID();
      targetUuid = messageUuid;
      nativeBackground.observedInTurn = false;
      nativeBackground.awaitingDrain = false;
      nativeBackground.drainTargetUuid = undefined;
      nativeBackground.inspectionTargetUuid = messageUuid;
      request.onUpdate?.(reason);
      void input.enqueue(userMessage(CLAUDE_NATIVE_BACKGROUND_INSPECTION_PROMPT, messageUuid, "now")).catch((error) => {
        if (finished) return;
        protocolFailure = `Claude background inspection turn could not be delivered: ${messageOf(error)}`;
        finished = true;
        settleNow?.();
      });
    };
    // The single settlement gate for terminal Claude results (#218). Streamed
    // results and results restored from the steering buffer both pass through
    // here, so a restored result can never bypass the native background gate.
    // Returns true once the run reached a terminal outcome and consumption can
    // end; false while the session must keep streaming (held for live background
    // work, an inspection turn was requested, or the result belongs to a
    // different completion target and was buffered).
    const handleTerminalResult = (message: SDKResultMessage): boolean => {
      const resultUuid = "user_message_uuid" in message && typeof message.user_message_uuid === "string"
        ? message.user_message_uuid
        : undefined;
      // After an explicit interrupt any terminal result settles the run:
      // deferred steering may have retargeted completion, and the interrupted
      // turn's result can be original-tagged or untagged (#310). Close at once
      // so queued work cannot start.
      if (interruptedByControl) {
        finalResult = message;
        finished = true;
        beginControlShutdown();
        return true;
      }
      // Only a result tagged for the current completion target (or the original
      // turn's existing untagged allowance) is terminal. An untagged result is
      // ambiguous and never authorizes a requested inspection turn on its own
      // (#218).
      const matchesTarget = resultUuid === targetUuid
        || resultUuid === undefined && targetUuid === initialUuid;
      if (!matchesTarget) {
        const key = resultUuid ?? UNKEYED_RESULT_KEY;
        unmatchedResults.set(key, message);
        if (unmatchedResults.size > MAX_BUFFERED_RESULTS) {
          const oldest = unmatchedResults.keys().next().value;
          if (oldest !== undefined) unmatchedResults.delete(oldest);
        }
        return false;
      }
      // A failed turn result is already the run's terminal outcome and settles
      // at once: holding it could let a later automatic turn mask a genuine
      // provider or protocol failure. Only a successful result can be pending on
      // native background completion (#218).
      if (message.subtype !== "success") {
        finalResult = message;
        finished = true;
        return true;
      }
      // A successful native background launch with no fresh membership evidence
      // cannot be verified as settled, so the run fails closed instead of
      // normalizing (#218). A rejected tool launch is never treated as in flight,
      // and no other tool is inferred to background work.
      if (unverifiableNativeBackground(nativeBackground)) {
        protocolFailure = describeUnverifiedNativeBackground(nativeBackground);
        finalResult = message;
        finished = true;
        return true;
      }
      if (nativeBackground.tasks.size > 0) {
        nativeBackground.awaitingDrain = true;
        nativeBackground.drainTargetUuid = targetUuid;
        nativeBackground.observedInTurn = true;
        request.onUpdate?.(
          `Claude turn result held: ${nativeBackground.tasks.size} native background task(s) still running`,
        );
        return false;
      }
      // A completed inspection is only guaranteed by its own target's result,
      // so a superseding target that succeeds after steering replaced or
      // interrupted an inspection turn earns a replacement inspection instead of
      // settling without one (#218).
      if (nativeBackground.observedInTurn
        || nativeBackground.inspectionTargetUuid !== undefined
          && nativeBackground.inspectionTargetUuid !== targetUuid) {
        requestNativeBackgroundInspection("native background verification is still outstanding; requesting a worker inspection turn before settlement");
        return false;
      }
      finalResult = message;
      finished = true;
      return true;
    };
    const resultPromise = new Promise<void>((resolveSettlement) => {
      settleNow = resolveSettlement;
      void (async () => {
        try {
          await consumeMessages(activeQuery, (message, line) => {
            if (finished) return true;
            stdout.append(line);
            parser.push(line);
            activity.push(line);
            observeClaudeToolActivity(message, request.onToolObservation, request.onToolScopeGap, toolUses, childToolActivity, nativeBackground);
            observeClaudeWatchEvent(message, observe);
            if (typeof message.session_id === "string") effectiveSessionId = message.session_id;
            if (message.type === "system" && message.subtype === "background_tasks_changed") {
              // REPLACE semantics: swap the live set for this payload. A payload
              // this adapter cannot read as task ids is malformed evidence and
              // fails any later settlement closed instead of being treated as an
              // empty membership (#218). Each usable payload also advances the
              // level-evidence generation, so a launch is only verified by
              // membership evidence observed at or after it started.
              const entries = message.tasks;
              if (!Array.isArray(entries)
                || entries.some((task) => !isRecord(task) || typeof task.task_id !== "string")) {
                nativeBackground.levelMalformed = true;
              } else {
                nativeBackground.levelGeneration += 1;
                nativeBackground.tasks = new Set(entries.map((task) => task.task_id));
                if (nativeBackground.tasks.size > 0) nativeBackground.observedInTurn = true;
              }
              if (nativeBackground.tasks.size === 0 && nativeBackground.awaitingDrain) {
                // Only the target whose result is actually held may be replaced by
                // the inspection turn. If steering retargeted completion, the held
                // obligation is retained instead of discarded: a rejected steer
                // rollback that restores the held target can then resume inspection,
                // and a successful steering target still owns its own outcome (#218).
                const heldTarget = nativeBackground.drainTargetUuid;
                if (heldTarget === targetUuid) {
                  requestNativeBackgroundInspection("native background work completed; requesting a worker inspection turn before settlement");
                }
              }
            }
            if (message.type === "result") return handleTerminalResult(message);
            return false;
          });
        } catch (error) {
          // Preserve protocol-error reporting when the SDK stream itself
          // fails: record it under the same timeout/abort policy as the main
          // flow instead of leaving an unhandled rejection behind. Only
          // disposal errors after an explicit interruption closed the
          // session are suppressed; earlier failures keep their diagnostic
          // even while the interrupt is pending (#310).
          if (!timedOut && !aborted && !(interruptedByControl && sessionClosed)) protocolFailure = messageOf(error);
        } finally {
          // #218: an SDK stream that ends without a settled turn while native
          // background work was observed fails closed rather than normalizing
          // on a result that predates the unfinished work. Timeout, abort, and
          // explicit interruption keep their own terminal classifications.
          if (!finished && !timedOut && !aborted && !interruptedByControl
            && nativeBackgroundObligationOutstanding(nativeBackground)) {
            protocolFailure ??= describeOutstandingNativeBackground(nativeBackground);
          }
          try {
            flushClaudeChildToolObservations(request.onToolObservation, childToolActivity);
          } catch (error) {
            protocolFailure ??= messageOf(error);
          }
          resolveSettlement();
        }
      })();
    });

    // Closing the SDK session is authoritative for steering delivery: once
    // it is closed, a steering acknowledgement must not claim delivery into
    // a session that can no longer consume input (issue #63).
    const closeQuerySession = () => {
      if (!sessionClosed) {
        sessionClosed = true;
        query?.close();
      }
    };
    const shutDownOwnedProcess = (): Promise<string | undefined> => ownedShutdown ??= (async () => {
      const failure = await terminateOwnedClaudeProcess(
        child,
        this.dependencies.processCleanupGraceMs ?? PROCESS_TREE_CLEANUP_GRACE_MS,
      );
      if (failure === undefined && processIdentity && child && exitReported === undefined) {
        exitReported = Promise.resolve(request.onProcessExit?.({
          ...processIdentity,
          code: child.exitCode,
          signal: child.signalCode,
        }));
      }
      await exitReported;
      return failure;
    })();
    // Explicit interruption is terminal: at its settlement boundary stop all
    // input, close the session, and start owned termination at once rather
    // than after SDK iterator disposal, which grants the CLI a stdin-EOF
    // grace in which surviving queued work could still run (#310). Closing
    // input also rejects any steering the SDK never pulled.
    const beginControlShutdown = (): void => {
      finished = true;
      input.close();
      // End the owned tree before anything can kill only its root: aborting the
      // spawn signal does, and Windows cannot find the descendants afterwards.
      void shutDownOwnedProcess();
      closeQuerySession();
      abortController.abort();
      settleNow?.();
    };
    // End the whole owned tree before the session closes, because closing it
    // ends only the root. A root that already exited by itself has reported its
    // own exit, and its tree can no longer be found through it.
    const shutDownLiveProcess = (): void => {
      if (child && child.exitCode === null && child.signalCode === null) void shutDownOwnedProcess();
    };
    // The SDK never bounds its interrupt request, so a worker too stuck to
    // answer must not keep a timed-out or cancelled run alive.
    const stopUnfinishedRun = (): void => {
      void waitForPromiseBounded(
        Promise.resolve().then(() => query?.interrupt()),
        this.dependencies.interruptSettleMs ?? CLAUDE_INTERRUPT_SETTLE_MS,
      ).then(() => {
        shutDownLiveProcess();
        closeQuerySession();
      });
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      stopUnfinishedRun();
    }, this.config.timeoutMs ?? 1_800_000);
    timeout.unref?.();
    const onAbort = () => {
      aborted = true;
      if (interruptedByControl) return;
      stopUnfinishedRun();
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await query.initializationResult();
      await lifecycleStart;
      // Enqueue the task prompt before publishing live control so steering
      // can never be delivered ahead of the prompt it steers (issue #63).
      await input.enqueue(userMessage(request.prompt, initialUuid, "now"));
      // #93: the SDK transport accepted the enqueue — the actual delivery
      // boundary for this prompt (session initialization already succeeded).
      request.onPromptDelivery?.({ prompt: request.prompt });
      request.onUpdate?.("claude streaming session initialized with live steer and interrupt controls");
      request.onLiveControl?.({
        adapter: this.kind,
        generation: request.turn,
        protocol: "Claude Agent SDK streaming Query",
        capabilities: { steer: true, interrupt: true },
        steer: async (instruction, instructionId, options) => {
          if (interruptedByControl) {
            return { status: "blocked", message: "Claude turn was explicitly interrupted; steering was not delivered." };
          }
          if (finished) return { status: "blocked", message: "Claude turn already reached a terminal result." };
          const messageUuid = randomUUID();
          const previousTargetUuid = targetUuid;
          // Retarget before interrupting so the interrupted turn's result
          // cannot match and end this run; the steered message's result is
          // the terminal one (issue #63).
          targetUuid = messageUuid;
          let interruptionVerified = false;
          let interruptionSurvived = false;
          let deliverySettled: (() => void) | undefined;
          let deliveryPromise: Promise<void> | undefined;
          try {
            if (options?.interrupt) {
              // Record the owned control event before issuing it so a result
              // that races the acknowledgement is still attributed to this
              // turn; it stays unverified until the native interrupt resolves,
              // so a racing or rejected interruption cannot relabel a genuine
              // failure (#305).
              activity.notePendingInterruption(previousTargetUuid);
              const receipt = await query!.interrupt();
              interruptionVerified = true;
              // The receipt's still_queued uuids survive the abort and will
              // run: a surviving target was never interrupted, so withdraw
              // its unproven authority instead of granting it. Older CLIs
              // provide no survivor receipt; their acknowledgement authorizes
              // classification only when the result itself has an explicit
              // abort terminal reason (#305).
              interruptionSurvived = receipt !== undefined && receipt.still_queued.includes(previousTargetUuid);
              if (interruptionSurvived) {
                activity.clearInterruption(previousTargetUuid);
              } else {
                activity.verifyInterruption(previousTargetUuid, receipt !== undefined);
              }
              // Track the delivery of a verified interruption so run
              // settlement can reflect a delivery that fails while shutdown
              // is in flight.
              deliveryPromise = new Promise<void>((resolveDelivery) => { deliverySettled = resolveDelivery; });
              pendingSteerDeliveries.add(deliveryPromise);
            }
            if (sessionClosed) throw new Error("Claude streaming session is closed.");
            await input.enqueue(userMessage(instruction, messageUuid, "now"));
            return {
              status: "acknowledged",
              message: options?.interrupt
                ? interruptionSurvived
                  ? `Claude Agent SDK delivered turn-interrupt steering to the same session (${instructionId}); the previous turn was still queued and survives the interrupt.`
                  : `Claude Agent SDK delivered turn-interrupt steering to the same session (${instructionId}); any in-flight turn was interrupted.`
                : `Claude Agent SDK accepted live steering (${instructionId}).`,
              turnId: messageUuid,
            };
          } catch (error) {
            const failure = messageOf(error);
            if (!interruptionVerified) {
              // The native interrupt was rejected (or delivery failed before
              // any interruption): the original turn was never verified as
              // interrupted, so restore its completion tracking — including a
              // terminal result that arrived while the request was pending —
              // instead of stranding this run on an undelivered UUID. A later
              // genuine failure of that turn must keep its failure label (#305).
              activity.clearInterruption(previousTargetUuid);
              targetUuid = previousTargetUuid;
              // An explicit interruption that already settled the run keeps
              // its terminal result (#310).
              const bufferedKey = previousTargetUuid !== initialUuid || unmatchedResults.has(previousTargetUuid)
                ? previousTargetUuid
                : UNKEYED_RESULT_KEY;
              const buffered = finished ? undefined : unmatchedResults.get(bufferedKey);
              if (buffered !== undefined) {
                unmatchedResults.delete(bufferedKey);
                // The restored result re-enters the same settlement gate as a
                // streamed result, so a live native background task still holds
                // the run and a requested inspection still runs (#218).
                if (handleTerminalResult(buffered) && finished) settleNow?.();
              } else if (!finished
                && nativeBackground.awaitingDrain
                && nativeBackground.drainTargetUuid === targetUuid
                && nativeBackground.tasks.size === 0) {
                // The held target's background work drained while steering owned
                // completion, and this rejected steer restored that target without a
                // buffered result: resume its inspection instead of waiting for a
                // duplicate result that will never arrive (#218).
                requestNativeBackgroundInspection("native background work completed during rejected steering; requesting a worker inspection turn before settlement");
              }
            } else {
              // The interrupt succeeded but the replacement was never
              // delivered: settle with a concrete failure rather than waiting
              // for a result whose message will never arrive. A surviving
              // target (receipt still_queued) was acknowledged, not
              // interrupted (#305).
              steerDeliveryFailure = interruptionSurvived
                ? `Claude turn-interrupt steering was acknowledged, but the previous turn survived the interrupt and replacement delivery failed: ${failure}`
                : `Claude turn-interrupt steering verified the interruption, but replacement delivery failed: ${failure}`;
              finished = true;
              settleNow?.();
            }
            return { status: "failed", message: failure, turnId: messageUuid };
          } finally {
            deliverySettled?.();
            if (deliveryPromise !== undefined) pendingSteerDeliveries.delete(deliveryPromise);
          }
        },
        interrupt: async (): Promise<ExecutorInteractionAcknowledgement> => {
          if (sessionClosed) {
            return { status: "blocked", message: "Claude streaming session is already closed; there is no live turn to interrupt." };
          }
          interruptedByControl = true;
          const settleMs = this.dependencies.interruptSettleMs ?? CLAUDE_INTERRUPT_SETTLE_MS;
          const deadline = Date.now() + settleMs;
          const remaining = () => Math.max(0, deadline - Date.now());
          // Deferred steering retargets completion while the superseded turn
          // keeps running, so the interrupt may abort either. Record both
          // owned control events before issuing the interrupt so a result
          // that races the acknowledgement is still attributed; they stay
          // unverified until the native interrupt resolves, so a racing,
          // rejected, or unacknowledged interruption cannot relabel a
          // genuine failure (#305, #310).
          const interruptedUuids = targetUuid !== initialUuid
            && !unmatchedResults.has(initialUuid)
            && !unmatchedResults.has(UNKEYED_RESULT_KEY)
            ? [initialUuid, targetUuid]
            : [targetUuid];
          for (const uuid of interruptedUuids) activity.notePendingInterruption(uuid);
          const native = await waitForPromiseBounded(
            Promise.resolve().then(() => activeQuery.interrupt()),
            remaining(),
          );
          const details: string[] = [];
          let nativeFailure: string | undefined;
          let survivors = 0;
          if (native.kind === "fulfilled") {
            const receipt = native.value;
            // The receipt's still_queued uuids survive the abort and would
            // run: a surviving target was never interrupted, so withdraw its
            // unproven authority instead of granting it. Older CLIs provide
            // no survivor receipt; their acknowledgement authorizes
            // classification only when the result itself has an explicit
            // abort terminal reason (#305).
            for (const uuid of interruptedUuids) {
              if (receipt !== undefined && receipt.still_queued.includes(uuid)) {
                activity.clearInterruption(uuid);
              } else {
                activity.verifyInterruption(uuid, receipt !== undefined);
              }
            }
            survivors = receipt?.still_queued.length ?? 0;
            details.push(`Claude Agent SDK acknowledged interruption${receipt ? `; ${receipt.still_queued.length} message(s) remain queued` : ""}`);
          } else {
            for (const uuid of interruptedUuids) activity.clearInterruption(uuid);
            nativeFailure = native.kind === "rejected"
              ? messageOf(native.error)
              : `Claude Agent SDK did not acknowledge the interrupt within ${settleMs} ms`;
            details.push(nativeFailure);
          }
          if (survivors > 0) {
            // Survivors would start as soon as the interrupted turn ends;
            // the public SDK cannot cancel them, so shut the session down
            // now instead of letting them execute after interruption (#310).
            details.push(`closed the session so ${survivors} surviving queued message(s) cannot run`);
          } else if (nativeFailure === undefined && (await waitForPromiseBounded(resultPromise, remaining())).kind === "timeout") {
            details.push(`no terminal result arrived within ${settleMs} ms, so the session was closed`);
          } else if (nativeFailure !== undefined && !finished) {
            details.push("closed the session");
          }
          beginControlShutdown();
          const cleanupFailure = await shutDownOwnedProcess();
          if (cleanupFailure) {
            details.push(`owned Claude process shutdown was not verified: ${cleanupFailure}`);
          } else if (processIdentity) {
            details.push("owned Claude process shutdown verified");
          }
          return {
            status: nativeFailure === undefined && cleanupFailure === undefined ? "acknowledged" : "failed",
            message: `${details.join("; ")}.`,
          };
        },
      });
      await resultPromise;
      // Reflect concurrent steering-delivery outcomes before settling the
      // turn so a verified-but-undelivered interruption is reported.
      while (pendingSteerDeliveries.size > 0) {
        await Promise.allSettled([...pendingSteerDeliveries]);
      }
    } catch (error) {
      if (!timedOut && !aborted) protocolFailure = messageOf(error);
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", onAbort);
      request.onLiveControl?.(undefined);
      input.close();
      if (timedOut || aborted) shutDownLiveProcess();
      closeQuerySession();
      abortController.abort();
      if (interruptedByControl || ownedShutdown) {
        // A stopped run acknowledges only verified owned shutdown; an
        // unverifiable group is reported, never assumed (#310).
        terminationFailure = await shutDownOwnedProcess();
      } else {
        await lifecycleExit;
      }
    }

    activity.finish();
    const parsed = parser.finish();
    const resultEnvelope = finalResult ?? parsed.resultEnvelope;
    const text = finalResult?.type === "result" && finalResult.subtype === "success"
      ? finalResult.result
      : parsed.text;
    const usage = parseClaudeUsage(resultEnvelope);
    // The terminal result message is authoritative for this run: an earlier
    // error result from a superseded (interrupted) turn must not fail a run
    // whose replacement turn completed successfully (issue #63).
    const resultError = finalResult?.type === "result"
      ? finalResult.subtype === "success"
        ? undefined
        : finalResult.errors.join("; ") || finalResult.subtype
      : parsed.error;
    const terminationDiagnostic = terminationFailure
      ? `Claude CLI shutdown after ${interruptedByControl ? "explicit interruption" : timedOut ? "timeout" : "cancellation"} was not verified: ${terminationFailure}`
      : undefined;
    const code = protocolFailure || resultError || steerDeliveryFailure || terminationDiagnostic ? 1 : 0;
    const output: ProcessRunResult = {
      stdout: stdout.value,
      stderr: stderr.value,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      stdoutBytes: stdout.bytes,
      stderrBytes: stderr.bytes,
      streamEvents: stdout.value.split("\n").filter(Boolean).length,
      toolCalls: 0,
      toolResultBytes: 0,
      compactions: 0,
      code,
      timedOut,
      aborted: aborted || interruptedByControl,
      ...(terminationFailure ? { terminationError: terminationFailure } : {}),
    };
    const artifacts = await writeExecutorArtifacts({
      artifactDir: request.artifactDir,
      turn: request.turn,
      output,
      text,
      usage,
      sessionId: effectiveSessionId,
      adapter: this.kind,
    });
    const failure: ExecutorTurn["failure"] = protocolFailure
      ? { category: "protocol", message: protocolFailure }
      : interruptedByControl
        ? { category: "interruption", message: resultError ?? "Claude query was interrupted." }
      : steerDeliveryFailure
        ? { category: "protocol", message: steerDeliveryFailure }
      : resultError
        ? { category: "provider", message: resultError }
        : undefined;
    return {
      text,
      session: { adapter: this.kind, id: effectiveSessionId },
      usage,
      ...artifacts,
      code,
      timedOut,
      aborted: aborted || interruptedByControl,
      failure: terminationDiagnostic
        ? failure
          ? { ...failure, message: `${failure.message} ${terminationDiagnostic}` }
          : { category: "process", message: terminationDiagnostic }
        : failure,
    };
  }
}

function claudeResearchTools(allowedTools: readonly string[] | undefined): string[] {
  if (!allowedTools) {
    throw new Error("Claude research launch requires an authoritative parent tool allowlist.");
  }
  return [...new Set(allowedTools.flatMap((tool) => {
    const mapped = CLAUDE_RESEARCH_TOOL_MAP.get(tool);
    return mapped ? [mapped] : [];
  }))];
}

function assertClaudeResearchArgsSafe(args: readonly string[] | undefined): void {
  const unsafe = args?.find((arg) => CLAUDE_RESEARCH_POLICY_FLAGS.some(
    (flag) => arg === flag || arg.startsWith(`${flag}=`),
  ));
  if (unsafe) {
    throw new Error(`Claude research launch rejects tool-policy argument ${unsafe}; the read-only profile is authoritative.`);
  }
}

class AsyncMessageQueue implements AsyncIterable<SDKUserMessage> {
  private values: Array<{ message: SDKUserMessage; consumed: () => void; undelivered: (error: Error) => void }> = [];
  private waiters: Array<(value: IteratorResult<SDKUserMessage>) => void> = [];
  private closed = false;

  enqueue(message: SDKUserMessage): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Claude streaming input is closed."));
    return new Promise((resolvePromise, rejectPromise) => {
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter({ value: message, done: false });
        resolvePromise();
      } else {
        this.values.push({ message, consumed: resolvePromise, undelivered: rejectPromise });
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters) waiter({ value: undefined, done: true });
    this.waiters = [];
    // A message the SDK never pulled was not delivered; report that instead
    // of resolving as if the transport had accepted it (#310).
    const undelivered = new Error("Claude streaming input closed before the message was delivered.");
    for (const value of this.values) value.undelivered(undelivered);
    this.values = [];
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value) {
          value.consumed();
          return Promise.resolve({ value: value.message, done: false });
        }
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolvePromise) => this.waiters.push(resolvePromise));
      },
    };
  }
}

function userMessage(text: string, uuid: string, priority: "now" | "next" | "later"): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    uuid: uuid as SDKUserMessage["uuid"],
    priority,
  };
}

async function consumeMessages(
  query: Query,
  onMessage: (message: SDKMessage, line: string) => boolean,
): Promise<void> {
  for await (const message of query) {
    const line = `${JSON.stringify(message)}\n`;
    if (onMessage(message, line)) return;
  }
}

const CLAUDE_MEDIA_OMISSION = "[media payload omitted]";
const CLAUDE_MEDIA_SIGNATURES = [
  { offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }, // PNG
  { offset: 0, bytes: [0xff, 0xd8, 0xff] }, // JPEG
  { offset: 0, bytes: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] }, // GIF87a
  { offset: 0, bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] }, // GIF89a
  { offset: 0, bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] }, // PDF
  { offset: 0, bytes: [0x49, 0x49, 0x2a, 0x00] }, // TIFF little-endian
  { offset: 0, bytes: [0x4d, 0x4d, 0x00, 0x2a] }, // TIFF big-endian
  { offset: 0, bytes: [0x00, 0x00, 0x01, 0x00] }, // ICO
  { offset: 0, bytes: [0x38, 0x42, 0x50, 0x53] }, // Photoshop
  { offset: 0, bytes: [0x52, 0x49, 0x46, 0x46] }, // RIFF (WebP, WAV, AVI)
  { offset: 0, bytes: [0x4f, 0x67, 0x67, 0x53] }, // Ogg
  { offset: 0, bytes: [0x66, 0x4c, 0x61, 0x43] }, // FLAC
  { offset: 0, bytes: [0x49, 0x44, 0x33] }, // MP3
  { offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] }, // MP4/ISO BMFF
] as const;

function claudeKnownMediaSignature(value: string): boolean {
  // Only inspect a bounded header. Base64 shape alone is not media evidence:
  // commit hashes and extensionless paths use the same alphabet.
  let header = "";
  for (let i = 0; i < value.length && header.length < 48; i++) {
    const char = value[i]!;
    if (!/[\t\r\n ]/u.test(char)) header += char;
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/u.test(header)) return false;
  const decoded = Buffer.from(header, "base64");
  // The two-letter BMP prefix alone also matches short identifiers.
  const bitmap = decoded.length >= 14 && decoded[0] === 0x42 && decoded[1] === 0x4d
    && decoded.subarray(6, 10).every(byte => byte === 0) && decoded.readUInt32LE(10) >= 14;
  return bitmap || CLAUDE_MEDIA_SIGNATURES.some(signature => {
    const end = signature.offset + signature.bytes.length;
    return decoded.length >= end
      && signature.bytes.every((byte, index) => decoded[signature.offset + index] === byte);
  });
}

function claudeEncodedMedia(value: unknown): boolean {
  if (typeof value !== "string") return false;
  // Explicitly typed media records are handled by claudeMediaRecord. For an
  // untyped field, require a data URL or positive media-signature evidence.
  return /^data:.*;base64,/iu.test(value) || claudeKnownMediaSignature(value);
}

function claudeMediaMetadata(value: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth >= 4 || !isRecord(value) || Array.isArray(value)) return {};
  const metadata: Record<string, unknown> = {};
  for (const key of ["type", "caption", "path", "filePath", "uri", "mimeType", "mime_type", "mediaType", "media_type", "name"]) {
    const child = value[key];
    if (typeof child === "string" || typeof child === "number" || typeof child === "boolean" || child === null) {
      metadata[key] = child;
    }
  }
  for (const key of ["file", "source", "resource"]) {
    const child = value[key];
    if (isRecord(child) && !Array.isArray(child)) {
      const nested = claudeMediaMetadata(child, depth + 1);
      if (Object.keys(nested).length > 0) metadata[key] = nested;
    }
  }
  return metadata;
}

function projectClaudeContentValue(value: unknown, depth = 0): unknown {
  if (depth >= 6) return CLAUDE_MEDIA_OMISSION;
  if (Array.isArray(value)) {
    return Array.from(retainedPositions(value.length, 20), position => typeof position === "string"
      ? position : projectClaudeContentValue(value[position], depth + 1));
  }
  if (ArrayBuffer.isView(value)) return CLAUDE_MEDIA_OMISSION;
  if (!isRecord(value)) return value;
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return CLAUDE_MEDIA_OMISSION;
  if (claudeMediaRecord(value)) return { ...claudeMediaMetadata(value), payload: CLAUDE_MEDIA_OMISSION };
  const entries = Object.entries(value);
  const projected: Record<string, unknown> = {};
  for (const position of retainedPositions(entries.length, 30)) {
    if (typeof position === "string") {
      projected[position] = true;
      continue;
    }
    const [key, child] = entries[position]!;
    const normalized = key.toLowerCase();
    if (claudeBytePayload(key, child)
      || ((normalized === "data" || normalized === "content") && claudeEncodedMedia(child))) {
      projected[key] = CLAUDE_MEDIA_OMISSION;
      continue;
    }
    projected[key] = projectClaudeContentValue(child, depth + 1);
  }
  return projected;
}

function projectClaudeToolResultContent(content: unknown, call?: ClaudeToolUseRecord): unknown {
  try {
    if (call && isSessionSpawnToolName(call.toolName) && hasWithheldSessionSpawnCreation(call.toolInput)) {
      const notice = Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? content[0].text : content;
      return typeof notice === "string" && SAFE_CLONE_NOTICES.has(notice) ? notice : SESSION_SPAWN_WITHHELD_CLONE;
    }
    return projectClaudeContentValue(content);
  } catch {
    return CLAUDE_MEDIA_OMISSION;
  }
}

function isClaudeChildScopeId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && /^[A-Za-z0-9_-]+$/u.test(value)
    && redactSensitiveText(value) === value;
}

function claudeMessageParentToolUseId(value: Record<string, unknown>): string | null | undefined {
  const parent = value.parent_tool_use_id;
  if (parent === null || parent === undefined) return undefined;
  return isClaudeChildScopeId(parent) ? parent : null;
}

function emitClaudeToolObservation(
  onObservation: ExecutorRequest["onToolObservation"],
  activity: ClaudeChildToolActivity,
  parentToolUseId: string | undefined,
  observation: ExecutorToolObservation,
): void {
  if (!onObservation) return;
  if (parentToolUseId === undefined) {
    onObservation(observation);
    return;
  }
  const childAgentId = activity.agentIds.get(parentToolUseId);
  if (childAgentId !== undefined) {
    onObservation({ ...observation, childAgentId });
    return;
  }
  const pending = activity.pending.get(parentToolUseId) ?? [];
  pending.push({ ...observation, delayed: true });
  activity.pending.set(parentToolUseId, pending);
}

function resolveClaudeChildAgent(
  onObservation: ExecutorRequest["onToolObservation"],
  activity: ClaudeChildToolActivity,
  parentToolUseId: string,
  agentId: unknown,
): void {
  if (!isClaudeChildScopeId(agentId)) return;
  activity.agentIds.set(parentToolUseId, agentId);
  const pending = activity.pending.get(parentToolUseId);
  if (!pending) return;
  activity.pending.delete(parentToolUseId);
  for (const observation of pending) onObservation?.({ ...observation, childAgentId: agentId });
}

function flushClaudeChildToolObservations(
  onObservation: ExecutorRequest["onToolObservation"],
  activity: ClaudeChildToolActivity,
): void {
  const pending = [...activity.pending.entries()];
  activity.pending.clear();
  for (const [parentToolUseId, observations] of pending) {
    // The parent call is a stable launch scope when the provider never
    // supplies its structured agentId. It is never treated as root evidence.
    const childAgentId = activity.agentIds.get(parentToolUseId) ?? parentToolUseId;
    for (const observation of observations) onObservation?.({ ...observation, childAgentId });
  }
}

function observeClaudeToolActivity(
  message: SDKMessage,
  onObservation: ExecutorRequest["onToolObservation"],
  onScopeGap: ExecutorRequest["onToolScopeGap"],
  toolUses: Map<string, ClaudeToolUseRecord>,
  childActivity: ClaudeChildToolActivity,
  nativeBackground: ClaudeNativeBackgroundState,
): void {
  const value = message as unknown as Record<string, unknown>;
  const parentToolUseId = claudeMessageParentToolUseId(value);
  const payload = isRecord(value.message) ? value.message : undefined;
  const content = payload?.content;
  if (parentToolUseId === null) {
    if (Array.isArray(content) && content.some(block =>
      isRecord(block) && (block.type === "tool_use" || block.type === "tool_result"))) {
      onScopeGap?.();
    }
    return;
  }
  const scopedId = (id: string) => JSON.stringify([parentToolUseId, id]);
  if (!Array.isArray(content)) return;
  if (value.type === "assistant") {
    for (const block of content) {
      if (!isRecord(block) || block.type !== "tool_use" || typeof block.name !== "string") continue;
      const toolInput = isRecord(block.input) ? block.input : {};
      const id = typeof block.id === "string" ? block.id : undefined;
      if (id) toolUses.set(scopedId(id), { toolName: block.name, toolInput });
      // Record the level-evidence generation the launch was observed at: only
      // membership evidence at or after a launch can verify it (#218).
      if (id && isNativeBackgroundLaunch(block.name, toolInput)) {
        nativeBackground.pendingLaunches.set(scopedId(id), nativeBackground.levelGeneration);
      }
      emitClaudeToolObservation(onObservation, childActivity, parentToolUseId, {
        stage: "start",
        toolName: block.name,
        toolInput,
        ...(id ? { observationId: id } : {}),
      });
    }
    return;
  }
  if (value.type === "user") {
    for (const block of content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const id = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
      const key = id ? scopedId(id) : undefined;
      const prior = key ? toolUses.get(key) : undefined;
      // A rejected launch is not in flight: only a non-error tool result
      // records a native background launch (#218). A successful launch always
      // owes an inspection turn, even when membership later reports it already
      // drained: empty membership proves drainage, not inspection.
      if (key && nativeBackground.pendingLaunches.has(key)) {
        const launchGeneration = nativeBackground.pendingLaunches.get(key)!;
        nativeBackground.pendingLaunches.delete(key);
        if (block.is_error !== true) {
          nativeBackground.completedLaunches.push(launchGeneration);
          nativeBackground.observedInTurn = true;
        }
      }
      if (id && prior && (prior.toolName === "Agent" || prior.toolName === "Task") && block.is_error !== true) {
        const structured = isRecord(value.tool_use_result) ? value.tool_use_result
          : isRecord(block.tool_use_result) ? block.tool_use_result : undefined;
        resolveClaudeChildAgent(onObservation, childActivity, id, structured?.agentId ?? structured?.agent_id);
      }
      emitClaudeToolObservation(onObservation, childActivity, parentToolUseId, {
        stage: "end",
        toolName: prior?.toolName ?? "tool_result",
        ...(prior ? { toolInput: prior.toolInput } : {}),
        result: projectClaudeToolResultContent(block.content, prior),
        ...(typeof block.is_error === "boolean" ? { isError: block.is_error } : {}),
        ...(id ? { observationId: id } : {}),
      });
      if (key) toolUses.delete(key);
    }
  }
}

export function observeClaudeWatchEvent(message: SDKMessage, observe: WatchObserver | undefined): void {
  if (!observe?.armed()) return;
  const value = message as unknown as Record<string, unknown>;
  if (!isRecord(value.message)) return;
  const content = value.message.content;
  if (value.type === "assistant") {
    if (typeof content === "string") {
      if (content) observe?.("message", content);
      return;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === "tool_use" && typeof block.name === "string") {
          observe?.("tool_call", { toolName: block.name, input: block.input });
        } else if (block.type === "text" && typeof block.text === "string" && block.text) {
          observe?.("message", block.text);
        }
      }
    }
    return;
  }
  if (value.type !== "user" || !Array.isArray(content)) return;
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_result") continue;
    observe?.("tool_result", block.content);
  }
}

/**
 * Whether a Claude tool_use starts native background work. `Bash` is only
 * background when explicitly asked; the agent tools documented by the installed
 * SDK run in the background unless explicitly foregrounded. This observation
 * only decides whether a launch was left unverified; live membership always
 * comes from the SDK level signal.
 */
function isNativeBackgroundLaunch(toolName: string, input: Record<string, unknown>): boolean {
  const mode = CLAUDE_NATIVE_BACKGROUND_TOOLS[toolName];
  if (mode === undefined) return false;
  return mode === "explicit" ? input.run_in_background === true : input.run_in_background !== false;
}

/** A held result or observed launch that still owes verification (#218). */
function nativeBackgroundObligationOutstanding(state: ClaudeNativeBackgroundState): boolean {
  return state.tasks.size > 0
    || state.awaitingDrain
    || state.inspectionTargetUuid !== undefined
    || state.observedInTurn
    || state.pendingLaunches.size > 0
    || uncoveredNativeBackgroundLaunches(state) > 0
    || state.levelMalformed;
}

/**
 * Successful native background launches still lacking membership evidence at or
 * after their start. Stale level support never discharges a later launch.
 */
function uncoveredNativeBackgroundLaunches(state: ClaudeNativeBackgroundState): number {
  return state.completedLaunches.filter((generation) => generation >= state.levelGeneration).length;
}

function unverifiableNativeBackground(state: ClaudeNativeBackgroundState): boolean {
  return state.levelMalformed
    || state.pendingLaunches.size > 0
    || uncoveredNativeBackgroundLaunches(state) > 0;
}

function describeUnverifiedNativeBackground(state: ClaudeNativeBackgroundState): string {
  if (state.levelMalformed) {
    return "Claude Agent SDK reported malformed native background task membership, so outstanding background work cannot be verified";
  }
  if (state.pendingLaunches.size > 0) {
    return `Claude launched ${state.pendingLaunches.size} native background task(s) without a tool result, and the Agent SDK reported no fresh background task membership, so their status cannot be verified`;
  }
  return `Claude launched ${uncoveredNativeBackgroundLaunches(state)} native background task(s) that the Agent SDK never reported in a later background task membership update, so their completion cannot be verified`;
}

function describeOutstandingNativeBackground(state: ClaudeNativeBackgroundState): string {
  const details: string[] = [];
  if (state.tasks.size > 0) details.push(`${state.tasks.size} live native background task(s)`);
  if (state.awaitingDrain) details.push("a held turn result still waiting for native background completion");
  if (state.inspectionTargetUuid !== undefined) details.push("an uninspected background completion turn");
  if (state.observedInTurn) details.push("observed native background activity");
  if (state.pendingLaunches.size > 0) details.push(`${state.pendingLaunches.size} native background launch(es) without a result`);
  if (uncoveredNativeBackgroundLaunches(state) > 0) details.push(`${uncoveredNativeBackgroundLaunches(state)} native background launch(es) with no membership evidence`);
  return `Claude Agent SDK stream ended with outstanding native background work: ${details.join("; ")}`;
}

/**
 * Terminate and verify the owned Claude CLI process group after explicit
 * interruption (#310). Each escalation step waits a bounded grace for the
 * root's observed exit and, on POSIX, for the detached group to have no
 * members. Returns undefined only when shutdown is verified (or nothing was
 * spawned); otherwise a diagnostic, never an assumed shutdown.
 */
async function terminateOwnedClaudeProcess(
  proc: ChildProcess | undefined,
  graceMs: number,
): Promise<string | undefined> {
  if (proc?.pid === undefined) return undefined;
  // Only an observed root exit counts as evidence; the spawn-signal
  // AbortError precedes it.
  const rootExit = proc.exitCode !== null || proc.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolvePromise) => { proc.once("exit", () => resolvePromise()); });
  const failures: string[] = [];
  const terminateTree = processTreeTerminator(proc);
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const failure = terminateTree(signal);
    if (failure) failures.push(failure);
    const deadline = Date.now() + graceMs;
    const rootExited = (await waitForPromiseBounded(rootExit, graceMs)).kind !== "timeout";
    if (rootExited && await ownedGroupEmpty(proc.pid, failure === undefined, deadline)) return undefined;
  }
  return [
    ...failures,
    `Claude CLI process ${proc.pid}${process.platform === "win32" ? "" : ` (process group ${proc.pid})`} was still live or unverifiable after SIGKILL`,
  ].join("; ");
}

async function ownedGroupEmpty(processGroupId: number, signalDelivered: boolean, deadline: number): Promise<boolean> {
  // Windows has no detached process group to probe: a successful taskkill /T
  // plus the root's observed exit is the available evidence.
  if (process.platform === "win32") return signalDelivered;
  for (;;) {
    try {
      process.kill(-processGroupId, 0);
    } catch (error) {
      // Only ESRCH proves the group has no members; other errors (such as a
      // transient EPERM while a member is mid-exec) keep it unverified.
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
