import { spawn } from "node:child_process";
import type { CodexExecutorConfig } from "../../config";
import { CodexAppServerOperationProjector } from "./codex-app-server";
import { AppServerResponseError, AppServerRpc } from "./codex-app-server-rpc";
import { reviewerEnv, waitForPromiseBounded } from "../../adapters/process";
import { writeExecutorArtifacts } from "../artifacts";
import type {
  ExecutorAdapter,
  ExecutorInteractionAcknowledgement,
  ExecutorRequest,
  ExecutorSession,
  ExecutorTurn,
} from "../types";
import { createExecutorToolCatalog, rejectPreCutoverRequestFields } from "../tool-catalog";
import { currentWatchObserver, type WatchObserver } from "../watch-events";
import { parseWorkerMessage, WORKER_MESSAGE_DESCRIPTION, WORKER_MESSAGE_SCHEMA, WORKER_MESSAGE_SUBMITTED, WORKER_MESSAGE_TOOL_NAME } from "../worker-message";

// JSON-RPC "Invalid Request" and "Invalid params": the server refused the
// request before acting on it, so no thread was created.
const REJECTED_REQUEST_CODES = new Set([-32600, -32602]);

const CODEX_LIFECYCLE_SETTLEMENT_MS = 5_000;

const CODEX_RESEARCH_CONFIG_KEYS = new Set([
  "model_auto_compact_token_limit",
  "model_context_window",
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
  "service_tier",
]);

// The lifecycle may create a new adapter for each correction. Bind proof to
// the actual returned session, never to a globally reusable thread spelling.
// No child identifiers are serialized into reviewer or operation metadata.
const childScopes = new WeakMap<ExecutorSession, { root: string; children: string[] }>();

/** Codex executor backed by the official long-lived app-server protocol. */
export class CodexExecutorAdapter implements ExecutorAdapter {
  readonly kind = "codex-cli";
  readonly toolEventObservability = {
    mode: "structured",
    description: "Codex app-server item/started and item/completed events expose command_execution, file_change, and mcp_tool_call data; delivery may race the child mutation, so prior state is not verified.",
  } as const;
  readonly model?: string;

  constructor(private readonly config: CodexExecutorConfig) {
    this.model = config.model;
  }

  async run(request: ExecutorRequest): Promise<ExecutorTurn> {
    const observe = currentWatchObserver();
    rejectPreCutoverRequestFields(request);
    const startedAt = Date.now();
    const sandbox = request.workspaceAccess === "read-only" ? "read-only" : "workspace-write";
    if (sandbox === "read-only") assertCodexResearchArgsSafe(this.config.args);
    const toolCatalog = request.executorToolCatalog
      ? createExecutorToolCatalog(
          request.executorToolCatalog.allowedToolCatalog,
          request.executorToolCatalog.initialActiveTools,
        )
      : undefined;
    // Codex has no adapter-specific deferred activation channel. Until it
    // does, preserve the full role-authorized research catalog.
    const researchConfig = sandbox === "read-only" ? codexResearchThreadConfig(toolCatalog?.allowedToolCatalog) : undefined;
    const proc = spawn(this.config.command ?? "codex", [
      ...(this.config.args ?? []),
      "app-server",
      "--listen", "stdio://",
    ], {
      cwd: request.cwd,
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: reviewerEnv({ ...process.env, ...this.config.env, PWD: request.cwd }),
    });
    const identity = proc.pid === undefined ? undefined : {
      pid: proc.pid,
      processGroupId: process.platform === "win32" ? undefined : proc.pid,
    };
    // The close observer must exist before the PID-persistence await: a real
    // child can exit while onProcessStart is still pending, and a late-attached
    // 'close' listener would miss the event and hang run() in finally (#234).
    // The PID/prompt barrier is preserved — initialize/prompt are still issued
    // only after the await below.
    const agentTexts: string[] = [];
    let threadId = request.session?.id;
    const operationProjector = new CodexAppServerOperationProjector(request.onToolScopeGap);
    const project = (method: string, params: unknown) => {
      for (const observation of operationProjector.observe(method, params)) request.onToolObservation?.(observation);
    };
    // Some servers send only the dynamic request. Prefer the richer item
    // completion when present; otherwise retain the handler's actual reply
    // before retiring its turn. Both paths use the same scoped replay key.
    const workerReplies = new Map<string, Record<string, unknown>[]>();
    const flushWorkerReplies = (turnId: string) => {
      for (const item of workerReplies.get(turnId) ?? []) project("item/completed", { threadId, turnId, item });
      workerReplies.delete(turnId);
    };
    // Dynamic tools are recorded at thread/start and thread/resume has no
    // field to add or remove them. A resumed thread cannot acquire a
    // declaration it never had, and one that has it keeps showing the tool, so
    // the handler requires a fresh grant on every launch.
    let declared = request.session?.workerMessageTool === true;
    let channel = request.workerMessages;
    if (request.session && channel && !declared) {
      channel.unavailable("Codex cannot add a dynamic tool to an existing thread");
      channel = undefined;
    }
    const rpc = new AppServerRpc(proc, (method, params) => {
      request.onUpdate?.(summarizeNotification(method, params));
      observeCodexWatchEvent(method, params, observe);
      project(method, params);
      if (method === "turn/completed") {
        const terminalThreadId = stringAt(params, "threadId");
        const terminalTurnId = stringAt(params, "turn", "id");
        if (terminalThreadId && terminalTurnId) {
          if (terminalThreadId === threadId) flushWorkerReplies(terminalTurnId);
          operationProjector.retireRootTurn(terminalThreadId, terminalTurnId);
        }
      }
      if (method === "item/completed" && isRecord(params) && isRecord(params.item)
        && params.item.type === "agentMessage" && typeof params.item.text === "string") {
        agentTexts.push(params.item.text);
      }
    }, (params) => {
      if (!declared || !threadId || !acceptedTurnId || request.signal?.aborted || !isRecord(params)
        || params.threadId !== threadId || params.turnId !== acceptedTurnId || rpc.isTurnCompleted(threadId, acceptedTurnId)
        || params.namespace != null || params.tool !== WORKER_MESSAGE_TOOL_NAME || typeof params.callId !== "string") return undefined;
      const reply = (success: boolean, text: string) => ({ success, contentItems: [{ type: "inputText", text }] });
      let result: ReturnType<typeof reply>;
      if (!channel) result = reply(false, `${WORKER_MESSAGE_TOOL_NAME} is not available for this launch. Continue without it.`);
      else {
        try {
          channel.send(parseWorkerMessage(params.arguments));
          result = reply(true, WORKER_MESSAGE_SUBMITTED);
        } catch (error) {
          result = reply(false, error instanceof Error ? error.message : String(error));
        }
      }
      if (request.onToolObservation) {
        const item = { type: "dynamicToolCall", id: params.callId, tool: WORKER_MESSAGE_TOOL_NAME };
        project("item/started", { threadId, turnId: acceptedTurnId, item: { ...item, arguments: params.arguments } });
        const pending = workerReplies.get(acceptedTurnId) ?? [];
        pending.push({ ...item, ...result });
        workerReplies.set(acceptedTurnId, pending);
      }
      return result;
    });
    // The turn run() currently tracks. Turn-interrupt steering republishes it
    // to the replacement turn, and default steering plus terminal controls
    // always target this current id, never a frozen launch-time id (issue #63).
    let activeTurnId: string | undefined;
    // The latest turn the server accepted, recorded while its turn/start reply
    // is routed. activeTurnId is published only after an await, too late for a
    // tool call that arrives in the same stdout chunk as that reply.
    let acceptedTurnId: string | undefined;
    let completedTurn: Record<string, unknown> | undefined;
    // Turn-interrupt steering handoff (issue #63): held from the moment a
    // delivery interrupts the active turn until its replacement turn/start is
    // accepted and published, so run() cannot settle on the interrupted
    // turn's terminal status while the replacement id is not yet known.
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
    // The turn a steered delivery interrupted when its replacement failed to
    // start; lets run() report that specific loss instead of a plain stop.
    let steerInterruptedWithoutReplacement: string | undefined;
    let protocolIdentity: string | undefined;
    let failure: ExecutorTurn["failure"];
    let code: number | null = 0;

    const stop = (reason: "abort" | "interrupt" | "timeout"): Promise<unknown> | undefined =>
      rpc.terminate(reason, threadId && activeTurnId ? { threadId, turnId: activeTurnId } : undefined);
    const timeout = setTimeout(() => { stop("timeout"); }, this.config.timeoutMs ?? 1_800_000);
    timeout.unref?.();
    const onAbort = () => { stop("abort"); };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    if (request.signal?.aborted) onAbort();
    // Identity persistence remains the prompt barrier. Install cancellation,
    // deadline and close observation first, so a stuck callback cannot keep
    // the owned child alive or allow a late prompt after terminal teardown.
    const lifecycleStart = (async () => { if (identity) await request.onProcessStart?.(identity); })();
    void lifecycleStart.catch(() => undefined);

    try {
      await Promise.race([lifecycleStart, rpc.terminal().then(() => { throw rpc.terminalError; })]);
      rpc.assertRunning();
      const initializeResponse = await rpc.request("initialize", {
        clientInfo: { name: "pi-review-gate", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      protocolIdentity = stringAt(initializeResponse, "userAgent") ?? "codex app-server v2";
      rpc.notify("initialized", {});

      const common = { cwd: request.cwd, model: this.config.model, sandbox, approvalPolicy: "never", config: researchConfig };
      const start = {
        ...common, ephemeral: false,
        ...(researchConfig ? { environments: [], dynamicTools: [], selectedCapabilityRoots: [] } : {}),
      };
      let threadResponse: unknown;
      if (request.session) {
        threadResponse = await rpc.request("thread/resume", { ...common, threadId: request.session.id });
      } else if (channel) {
        try {
          threadResponse = await rpc.request("thread/start", { ...start, dynamicTools: [{
            type: "function", name: WORKER_MESSAGE_TOOL_NAME, description: WORKER_MESSAGE_DESCRIPTION,
            inputSchema: WORKER_MESSAGE_SCHEMA, deferLoading: false,
          }] });
          declared = true;
        } catch (error) {
          if (rpc.terminalError || !(error instanceof AppServerResponseError)
            || !(REJECTED_REQUEST_CODES.has(error.code ?? 0) || /dynamic[_ ]?tools?/i.test(error.message))) throw error;
          // Blame the tool only once the same start succeeds without it.
          threadResponse = await rpc.request("thread/start", start);
          channel.unavailable("Codex rejected dynamic tools");
          channel = undefined;
        }
      } else {
        threadResponse = await rpc.request("thread/start", start);
      }
      const returnedThread = stringAt(threadResponse, "thread", "id");
      threadId = returnedThread ?? threadId;
      if (!threadId) throw new Error("Codex app-server did not return a thread id.");
      const rootThreadId = threadId;
      const prior = request.session && childScopes.get(request.session);
      operationProjector.bindRootThread(rootThreadId, prior && prior.root === returnedThread ? prior.children : []);

      // One canonical turn-start path so steered replacement turns preserve
      // the launch turn's model, approval policy, and research configuration
      // instead of drifting copies (issue #63).
      const startTurn = async (text: string): Promise<string> => {
        rpc.assertRunning();
        operationProjector.beginRootTurn();
        try {
          const response = await rpc.request("turn/start", {
            threadId: rootThreadId,
            cwd: request.cwd,
            model: this.config.model,
            approvalPolicy: "never",
            ...(researchConfig ? { environments: [] } : {}),
            input: [{ type: "text", text }],
          }, (accepted) => { acceptedTurnId = stringAt(accepted, "turn", "id"); });
          const started = stringAt(response, "turn", "id");
          if (!started) throw new Error("Codex app-server did not return an active turn id.");
          for (const observation of operationProjector.confirmRootTurn(rootThreadId, started)) {
            request.onToolObservation?.(observation);
          }
          return started;
        } catch (error) {
          operationProjector.cancelRootTurn();
          throw error;
        }
      };
      activeTurnId = await startTurn(request.prompt);
      // #93: the app-server accepted the turn carrying the prompt text — the
      // actual delivery boundary for this prompt.
      request.onPromptDelivery?.({ prompt: request.prompt });
      rpc.assertRunning();
      const activeThreadId = threadId;

      request.onLiveControl?.({
        adapter: this.kind,
        generation: request.turn,
        protocol: protocolIdentity,
        capabilities: { steer: true, interrupt: true },
        steer: async (instruction, instructionId, options) => {
          if (rpc.terminalError) {
            return { status: "failed", message: rpc.terminalError.message, turnId: activeTurnId };
          }
          if (!options?.interrupt) {
            try {
              const response = await rpc.request("turn/steer", {
                threadId: activeThreadId,
                expectedTurnId: activeTurnId,
                clientUserMessageId: instructionId,
                input: [{ type: "text", text: instruction }],
              });
              return {
                status: "acknowledged",
                message: "Codex app-server accepted steering for the active turn.",
                turnId: stringAt(response, "turnId") ?? activeTurnId,
              };
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              return {
                status: message.includes("activeTurnNotSteerable") ? "blocked" : "failed",
                message,
                turnId: activeTurnId,
              };
            }
          }
          // Turn-interrupt steering (issue #63): interrupt the current turn
          // when one is still running, then start a replacement turn with the
          // instruction on the same thread. The handoff is held until the
          // replacement id is published so run() cannot settle on the
          // interrupted turn's terminal status; the acknowledgement covers
          // transport acceptance only, and run() follows the replacement
          // turn's own completion before completing.
          let interruptedTurnId: string | undefined;
          steerHandoff.begin();
          try {
            if (activeTurnId && !rpc.isTurnCompleted(activeThreadId, activeTurnId)) {
              const current = activeTurnId;
              await rpc.request("turn/interrupt", { threadId: activeThreadId, turnId: current });
              rpc.assertRunning();
              const terminal = await rpc.waitForTurn(activeThreadId, current);
              rpc.assertRunning();
              if (terminal.status !== "interrupted" && terminal.status !== "completed") {
                return { status: "failed", message: `Codex turn interruption ended in ${String(terminal.status)}.`, turnId: current };
              }
              interruptedTurnId = current;
            }
            const steeredTurnId = await startTurn(instruction);
            activeTurnId = steeredTurnId;
            return {
              status: "acknowledged",
              message: interruptedTurnId
                ? "Codex app-server interrupted the active turn and delivered steering as a new turn on the same thread."
                : "No active Codex turn was running; steering was delivered as a new turn on the same thread without interruption.",
              turnId: steeredTurnId,
            };
          } catch (error) {
            if (interruptedTurnId) steerInterruptedWithoutReplacement = interruptedTurnId;
            return { status: "failed", message: error instanceof Error ? error.message : String(error), turnId: activeTurnId };
          } finally {
            steerHandoff.end();
          }
        },
        interrupt: async (): Promise<ExecutorInteractionAcknowledgement> => {
          const currentTurnId = activeTurnId;
          const nativeReply = stop("interrupt");
          try {
            // Teardown already started; the native reply is diagnostic, not
            // permission to terminate. Always await actual bounded close too.
            await nativeReply;
            const exit = await rpc.closed();
            const terminal = currentTurnId ? rpc.completedTurn(activeThreadId, currentTurnId) : undefined;
            if (!nativeReply || !exit.closeObserved || rpc.terminationError || !terminal || !["interrupted", "completed"].includes(String(terminal.status))) {
              return { status: "failed", message: "Codex terminal stop completed without confirmed native turn interruption or child cleanup.", turnId: currentTurnId };
            }
            return { status: "acknowledged", message: "Codex app-server acknowledged turn interruption and its owned child closed.", turnId: currentTurnId };
          } catch (error) {
            await rpc.closed();
            return { status: "failed", message: error instanceof Error ? error.message : String(error), turnId: currentTurnId };
          }
        },
      });

      let trackedTurnId = activeTurnId!;
      let completion = await rpc.waitForTurn(activeThreadId, trackedTurnId);
      // Follow replacement turns published by turn-interrupt steering (issue
      // #63): a terminal status for the tracked id is only final when no
      // newer steered turn supersedes it. The handoff ends after publishing
      // the replacement id, so waiting on it closes the interrupt-to-start gap.
      for (;;) {
        if (steerHandoff.isPending()) await Promise.race([steerHandoff.wait(), rpc.terminal()]);
        if (rpc.terminalError) break;
        if (activeTurnId === trackedTurnId) break;
        trackedTurnId = activeTurnId!;
        completion = await rpc.waitForTurn(activeThreadId, trackedTurnId);
      }
      rpc.terminate("completed");
      completedTurn = completion;
      const status = typeof completion.status === "string" ? completion.status : "failed";
      if (status === "interrupted") {
        failure = trackedTurnId === steerInterruptedWithoutReplacement
          ? { category: "interruption", message: "Codex turn was interrupted for steering, but the replacement turn did not complete." }
          : { category: "interruption", message: "Codex turn was interrupted." };
      } else if (status !== "completed") {
        failure = { category: "provider", message: stringAt(completion, "error", "message") ?? `Codex turn ended in ${status}.` };
      }
    } catch (error) {
      if (!rpc.timedOut && !rpc.aborted) {
        failure = { category: "protocol", message: error instanceof Error ? error.message : String(error) };
      }
      code = 1;
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", onAbort);
      rpc.terminate("failure");
      request.onLiveControl?.(undefined);
      const exit = await rpc.closed();
      // Local pipe destruction or root disappearance is never exit evidence.
      // Keep start/exit publication ordered even if persistence settles late.
      const lifecycleCompletion = (async () => {
        const start = await lifecycleStart.then(
          () => ({ kind: "fulfilled" as const }),
          (error: unknown) => ({ kind: "rejected" as const, error }),
        );
        if (identity && exit.closeObserved && !rpc.terminationError) {
          await request.onProcessExit?.({ ...identity, code: exit.code, signal: exit.signal });
        }
        if (start.kind === "rejected") throw start.error;
      })();
      const persistence = await waitForPromiseBounded(lifecycleCompletion, CODEX_LIFECYCLE_SETTLEMENT_MS);
      if (persistence.kind !== "fulfilled") {
        code = 1;
        const message = persistence.kind === "timeout"
          ? "Codex lifecycle callbacks did not settle within 5000ms; process identity or exit persistence is unconfirmed."
          : `Codex lifecycle callback failed: ${String(persistence.error)}`;
        failure = { category: "process", message };
      }
      if (!exit.closeObserved) {
        code = 1;
        const message = "Codex app-server close/drain exceeded 7000ms; owned cleanup is unconfirmed; local stdio closure is not child-exit evidence.";
        failure = { category: "process", message: failure ? `${failure.message} ${message}` : message };
      }
    }

    // A replacement already in flight may have been accepted/completed
    // during drain. Prefer its cached final items without issuing new work.
    for (const turnId of workerReplies.keys()) flushWorkerReplies(turnId);
    completedTurn = threadId && activeTurnId ? rpc.completedTurn(threadId, activeTurnId) ?? completedTurn : completedTurn;
    const timedOut = rpc.timedOut;
    const aborted = rpc.aborted;
    const terminationFailure = rpc.terminationError
      ? `Codex app-server termination attempts failed before child close: ${rpc.terminationError}`
      : undefined;
    if (terminationFailure) {
      code = 1;
      failure = { category: "process", message: failure ? `${failure.message} ${terminationFailure}` : terminationFailure };
    }

    const text = agentTexts.join("\n").trim() || finalAgentText(completedTurn);
    const output = rpc.output(code, timedOut, aborted);
    const artifacts = await writeExecutorArtifacts({
      artifactDir: request.artifactDir,
      turn: request.turn,
      output,
      text,
      sessionId: threadId,
      adapter: this.kind,
    });
    request.onUpdate?.(`codex turn finished in ${Math.max(0, Date.now() - startedAt)}ms`);
    const session = { adapter: this.kind, id: threadId ?? request.session?.id ?? "missing", ...(declared ? { workerMessageTool: true } : {}) };
    if (threadId) childScopes.set(session, { root: threadId, children: [...operationProjector.provenChildren()] });
    return {
      text,
      session,
      ...artifacts,
      code,
      timedOut,
      aborted,
      failure,
    };
  }
}

function assertCodexResearchArgsSafe(args: readonly string[] | undefined): void {
  for (let index = 0; index < (args?.length ?? 0); index += 1) {
    const arg = args![index]!;
    if (arg === "--strict-config") continue;
    if (arg === "-c" || arg === "--config") {
      const value = args![index + 1];
      if (!value || !isSafeCodexResearchConfig(value)) {
        throw new Error(`Codex research launch rejects configuration ${value ?? arg}; the read-only profile is authoritative.`);
      }
      index += 1;
      continue;
    }
    const inline = arg.startsWith("-c=")
      ? arg.slice(3)
      : arg.startsWith("--config=")
        ? arg.slice("--config=".length)
        : undefined;
    if (inline !== undefined && isSafeCodexResearchConfig(inline)) continue;
    throw new Error(`Codex research launch rejects CLI argument ${arg}; the read-only profile is authoritative.`);
  }
}

function isSafeCodexResearchConfig(value: string): boolean {
  const separator = value.indexOf("=");
  return separator > 0 && CODEX_RESEARCH_CONFIG_KEYS.has(value.slice(0, separator).trim());
}

/**
 * Keep the research restrictions explicit, but omit the inapplicable app approval
 * enum overrides: Codex 0.164.0/0.166.0 reject null values during startup (#604).
 * The existing app-disabling boolean fields remain pinned below.
 */
function codexResearchThreadConfig(allowedTools: readonly string[] | undefined): Record<string, unknown> {
  if (!allowedTools) {
    throw new Error("Codex research launch requires an authoritative parent tool allowlist.");
  }
  return {
    web_search: allowedTools.includes("WebSearch") ? "live" : "disabled",
    mcp_servers: {},
    apps: {
      _default: {
        enabled: false,
        destructive_enabled: false,
        open_world_enabled: false,
        default_tools_enabled: false,
      },
    },
  };
}

function finalAgentText(turn: Record<string, unknown> | undefined): string {
  if (!turn || !Array.isArray(turn.items)) return "";
  return turn.items
    .filter((item): item is Record<string, unknown> => isRecord(item) && item.type === "agentMessage" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n")
    .trim();
}

function summarizeNotification(method: string, params: unknown): string {
  if (method === "item/started" || method === "item/completed") {
    const type = isRecord(params) && isRecord(params.item) && typeof params.item.type === "string" ? params.item.type : "item";
    return `codex ${method === "item/started" ? "started" : "completed"} ${type}`;
  }
  if (method === "turn/completed") return "codex turn completed";
  if (method === "context/compacted") return "codex context compacted";
  if (method.includes("error") || method.includes("warning")) return `codex ${method}`;
  return `codex ${method}`;
}

const CODEX_WATCH_RESULT_KEYS: Record<string, readonly string[]> = {
  commandexecution: ["aggregated_output", "aggregatedOutput", "exit_code", "exitCode", "status", "error", "output"],
  filechange: ["changes", "status", "error", "diff"],
  mcptoolcall: ["result", "error", "status", "content", "structuredContent", "details", "isError"],
  dynamictoolcall: ["contentItems", "content_items", "success", "status", "error", "result"],
  websearch: ["results", "status", "error", "result"],
};

function codexWatchResult(item: Record<string, unknown>, type: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of CODEX_WATCH_RESULT_KEYS[type] ?? []) {
    if (Object.prototype.hasOwnProperty.call(item, key)) result[key] = item[key];
  }
  return result;
}

function codexWatchToolCall(item: Record<string, unknown>, type: string): { toolName: string; input: unknown } | undefined {
  switch (type) {
    case "commandexecution":
      return {
        toolName: "bash",
        input: Object.prototype.hasOwnProperty.call(item, "command") ? { command: item.command } : undefined,
      };
    case "filechange": {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const files = changes.flatMap((change) => isRecord(change) && typeof change.path === "string" ? [change.path] : []);
      return { toolName: "write", input: files.length > 0 ? { files } : undefined };
    }
    case "websearch":
      return {
        toolName: "web_search",
        input: Object.prototype.hasOwnProperty.call(item, "query") ? { query: item.query } : undefined,
      };
    case "dynamictoolcall":
      return {
        toolName: typeof item.tool === "string" ? item.tool : "dynamic_tool_call",
        input: item.arguments !== undefined ? item.arguments : item.input,
      };
    case "mcptoolcall":
      return {
        toolName: typeof item.tool === "string" ? item.tool : "mcp_tool_call",
        input: item.arguments !== undefined ? item.arguments : item.input,
      };
    default:
      return undefined;
  }
}

export function observeCodexWatchEvent(method: string, params: unknown, observe: WatchObserver | undefined): void {
  if (!observe?.armed()) return;
  if ((method !== "item/started" && method !== "item/completed")
    || !isRecord(params) || !isRecord(params.item) || typeof params.item.type !== "string") return;
  const item = params.item;
  const type = item.type.toLowerCase().replace(/[_-]/g, "");
  if (method === "item/completed" && type === "agentmessage") {
    if (typeof item.text === "string" && item.text) observe?.("message", item.text);
    return;
  }
  if (method === "item/started") {
    const call = codexWatchToolCall(item, type);
    if (call) observe?.("tool_call", call);
    return;
  }
  if (Object.hasOwn(CODEX_WATCH_RESULT_KEYS, type)) {
    const result = codexWatchResult(item, type);
    if (Object.keys(result).length > 0) observe?.("tool_result", result);
  }
}

function stringAt(value: unknown, ...path: string[]): string | undefined {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return typeof current === "string" ? current : undefined;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
