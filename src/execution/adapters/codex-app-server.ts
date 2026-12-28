import {
  codexDynamicToolIsError,
  evidenceChildAgentId,
  omitEvidenceMedia,
  OMITTED_DIFF_EVIDENCE,
} from "../../evidence";
import { commandEvidenceText } from "../../command-evidence";
import { redactSensitiveText, redactSensitiveValue } from "../../redaction";
import {
  SESSION_SEND_WITHHELD_DIAGNOSTIC,
  isSessionSendToolName,
  redactSessionPeerToolInput,
  sessionSendOutcomeFromEvidenceText,
} from "../../session-host/session-peer-tools";
import {
  SESSION_SPAWN_WITHHELD_CLONE,
  hasWithheldSessionSpawnCreation,
  isSessionSpawnToolName,
  redactSessionSpawnToolInput,
  redactSessionSpawnToolResult,
} from "../../session-host/spawn-evidence";
import type { ExecutorToolObservation } from "../types";

/**
 * Shared projection for Codex 0.180 app-server item notifications.
 *
 * `CodexAppServerOperationProjector` is deliberately independent of process
 * management and evidence storage. A host binds its exact root thread, marks
 * each root turn start, and passes item notifications to `observe`. Confirmed
 * root-turn items are projected as root observations; items on a thread named
 * by a completed `spawnAgent` from the root or a followed child are
 * attributed to the receiver. A resumed session must address a previously
 * proven child again. Other threads and unconfirmed turns are not projected.
 *
 * Notifications can arrive in the same stdout chunk as a `turn/start` reply.
 * While one root turn start is outstanding, `observe` therefore buffers every
 * envelope. `confirmRootTurn` replays them in wire order;
 * this is what lets a child item following a completed spawn retain its child
 * attribution without admitting an unrelated thread. Retirement is buffered
 * as an ordered marker while a turn start is pending, so earlier items replay
 * before the turn is retired and later root items are rejected. Projection
 * redacts result/display values, except canonical `bash`/`write` command and
 * file identities, which remain raw for recorder extraction; the recorder
 * redacts retained event text and candidate paths. The existing recorder
 * remains responsible for durable detail storage, previews, and review eligibility.
 *
 * The projection selects fields by the 0.180 wire schema instead of retaining
 * whole items. In particular, inline image/audio payloads are never copied;
 * SessionSend input keeps only redacted text and valid opaque addresses, while
 * its result remains outcome-only. Collaboration status describes the
 * collaboration call itself; `agentsStates` retains the separate native
 * assignment states.
 */
interface CodexItemEnvelope {
  readonly stage: "start" | "end";
  readonly item: Record<string, unknown>;
  readonly threadId: string;
  readonly turnId: string;
}

type BufferedEntry = CodexItemEnvelope | { readonly retireTurnId: string };

interface ItemState {
  readonly toolName?: string;
  readonly privateSpawn: boolean;
  readonly stage: "start" | "end";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;
}

function normalized(value: string): string {
  return value.toLowerCase().replace(/[_-]/g, "");
}

/** Mask typed media and data URLs before redaction. Let the shared recorder
 * budget the complete item once so gap lengths describe the original text. */
function safeJson(value: unknown): unknown {
  return redactSensitiveValue(omitEvidenceMedia(value));
}

function safeText(value: unknown): string | undefined {
  const projected = safeJson(value);
  return typeof projected === "string" ? projected : undefined;
}

function safeRecord(value: unknown): Record<string, unknown> | undefined {
  const projected = safeJson(value);
  return isRecord(projected) ? projected : undefined;
}

function compact(fields: Record<string, unknown>): Record<string, unknown> {
  const retained: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) retained[key] = value;
  }
  return retained;
}

function resultOf(fields: Record<string, unknown>): Record<string, unknown> {
  // Keep an empty object for an empty end result. The shared recorder can
  // summarize `{}` while leaving `isError` absent when no outcome was reported.
  return compact(fields);
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const retained: string[] = [];
  for (const entry of value) {
    const text = safeText(entry);
    if (text !== undefined) retained.push(text);
  }
  return retained;
}

function rawArguments(item: Record<string, unknown>): Record<string, unknown> | undefined {
  const args = item.arguments !== undefined ? item.arguments : item.input;
  return isRecord(args) ? args : undefined;
}

function toolNameForItem(
  item: Record<string, unknown>,
  type: string,
  previous?: string,
): string {
  // These item kinds have canonical executor names; a provider-supplied
  // unrelated `tool` label must not reclassify them as writes or extensions.
  if (type === "commandexecution") return "bash";
  if (type === "filechange") return "write";
  if (type === "websearch") return "web_search";
  if (typeof item.tool === "string" && identifier(item.tool) !== undefined) return item.tool;
  if (previous !== undefined) return previous;
  switch (type) {
    case "mcptoolcall": return "mcp_tool_call";
    case "dynamictoolcall": return "dynamic_tool_call";
    case "collabagenttoolcall": return "collabAgentToolCall";
    case "imageview": return "imageView";
    case "imagegeneration": return "imageGeneration";
    case "sleep": return "sleep";
    default: return type;
  }
}

function isSpecialItem(type: string): boolean {
  return type === "collabagenttoolcall" || type === "imageview"
    || type === "imagegeneration" || type === "sleep";
}

function isProjectableToolItemType(type: string): boolean {
  return isSpecialItem(type) || [
    "commandexecution", "filechange", "mcptoolcall", "dynamictoolcall", "websearch",
  ].includes(type);
}

function isErrorStatus(status: unknown): boolean | undefined {
  if (status === "failed") return true;
  if (status === "completed" || status === "declined") return false;
  return undefined;
}

function commandIsError(item: Record<string, unknown>): boolean | undefined {
  const exitCode = item.exit_code ?? item.exitCode;
  if (item.status === "failed" || (typeof exitCode === "number" && exitCode !== 0)) return true;
  if (exitCode != null && !Number.isSafeInteger(exitCode)) return undefined;
  return isErrorStatus(item.status) ?? (exitCode === 0 ? false : undefined);
}

function fileChangeIsError(item: Record<string, unknown>): boolean | undefined {
  if (item.error != null) return true;
  return isErrorStatus(item.status);
}

function mcpIsError(item: Record<string, unknown>): boolean | undefined {
  if (item.error != null || item.status === "failed") return true;
  return isErrorStatus(item.status);
}

function dynamicIsError(item: Record<string, unknown>): boolean | undefined {
  if (item.error != null || item.errorMessage != null || item.error_message != null) return true;
  return codexDynamicToolIsError(item.status, item.success);
}

function webIsError(item: Record<string, unknown>): boolean | undefined {
  if (item.error != null || item.status === "failed") return true;
  return isErrorStatus(item.status);
}

function collaborationIsError(item: Record<string, unknown>): boolean | undefined {
  if (item.error != null || item.status === "failed") return true;
  // In particular, do not turn a completed spawn into a failed/successful
  // assignment based on its launch status. agentsStates is projected separately.
  return isErrorStatus(item.status);
}

function imageIsError(item: Record<string, unknown>): boolean | undefined {
  if (item.error != null || item.failure != null || item.status === "failed") return true;
  return isErrorStatus(item.status);
}

interface ProjectionContext {
  readonly envelope: Pick<CodexItemEnvelope, "stage" | "item">;
  readonly childAgentId?: string;
  readonly toolName: string;
  readonly extensionTool: boolean;
  readonly privateSpawn: boolean;
}

function observation(
  context: ProjectionContext,
  toolInput?: Record<string, unknown>,
  result?: unknown,
  isError?: boolean,
): ExecutorToolObservation {
  const { envelope } = context;
  const itemId = identifier(envelope.item.id);
  return {
    stage: envelope.stage,
    toolName: redactSensitiveText(context.toolName),
    ...(context.extensionTool ? { extensionTool: true as const } : {}),
    ...(itemId !== undefined ? { observationId: evidenceChildAgentId(itemId) } : {}),
    ...(context.childAgentId !== undefined ? { childAgentId: context.childAgentId } : {}),
    ...(toolInput !== undefined && Object.keys(toolInput).length > 0 ? { toolInput } : {}),
    ...(envelope.stage === "end" && result !== undefined ? { result } : {}),
    ...(envelope.stage === "end" && isError !== undefined ? { isError } : {}),
  };
}

function projectCommand(context: ProjectionContext): ExecutorToolObservation {
  const { item, stage } = context.envelope;
  const command = typeof item.command === "string" ? item.command : undefined;
  const input = command !== undefined ? { command } : undefined;
  const output = stage === "end" ? item.aggregated_output ?? item.aggregatedOutput : undefined;
  const result = stage === "end" ? resultOf({
    output: safeJson(typeof output === "string" ? commandEvidenceText(output, "output") : output),
    exitCode: safeJson(item.exit_code ?? item.exitCode),
    status: safeText(item.status),
    durationMs: safeJson(item.duration_ms ?? item.durationMs),
  }) : undefined;
  return observation(context, input, result, stage === "end" ? commandIsError(item) : undefined);
}

function projectFileChanges(item: Record<string, unknown>): unknown {
  if (!Array.isArray(item.changes)) return undefined;
  return item.changes.map((change) => {
    if (!isRecord(change)) return safeJson(change);
    const path = safeText(change.path);
    const kind = safeJson(change.kind);
    const diff = typeof change.diff === "string" ? safeText(change.diff) : undefined;
    return compact({
      ...(path !== undefined ? { path } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(diff !== undefined ? { diff } : { diffOmitted: OMITTED_DIFF_EVIDENCE }),
    });
  });
}

function projectFileChange(context: ProjectionContext): ExecutorToolObservation {
  const { item, stage } = context.envelope;
  const paths = Array.isArray(item.changes)
    ? item.changes.flatMap((change) => isRecord(change) && typeof change.path === "string"
      ? [change.path] : [])
    : [];
  const input = paths.length > 0 ? { files: paths } : undefined;
  const result = stage === "end" ? resultOf({
    status: safeText(item.status),
    changes: projectFileChanges(item),
    error: item.error != null ? safeJson(item.error) : undefined,
  }) : undefined;
  return observation(context, input, result, stage === "end" ? fileChangeIsError(item) : undefined);
}

function projectArguments(context: ProjectionContext): Record<string, unknown> | undefined {
  // SessionSend input is evidence on the call side only. Completion payloads
  // may repeat arguments; do not carry them into a second representation.
  if (context.envelope.stage === "end" && isSessionSendToolName(context.toolName)) return undefined;
  const args = rawArguments(context.envelope.item);
  if (args === undefined) return undefined;
  const peerSafe = redactSessionPeerToolInput(context.toolName, args);
  const spawnSafe = redactSessionSpawnToolInput(context.toolName, peerSafe);
  return safeRecord(spawnSafe);
}

function projectMcpToolCall(context: ProjectionContext): ExecutorToolObservation {
  const { item, stage } = context.envelope;
  const input = projectArguments(context);
  let result: Record<string, unknown> | undefined;
  let isError: boolean | undefined;
  if (stage === "end" && isSessionSendToolName(context.toolName)) {
    isError = mcpIsError(item);
    result = resultOf({
      status: safeText(item.status),
      details: { result: sessionSendCodexOutcome(item, "mcpToolCall", isError) },
    });
  } else if (stage === "end" && context.privateSpawn && isSessionSpawnToolName(context.toolName)) {
    isError = mcpIsError(item);
    result = resultOf({ status: safeText(item.status), result: SESSION_SPAWN_WITHHELD_CLONE });
  } else {
    result = stage === "end" ? resultOf({
      server: safeText(item.server),
      status: safeText(item.status),
      result: safeJson(item.result),
      error: item.error != null ? safeJson(item.error) : undefined,
      structuredContent: safeJson(item.structuredContent ?? item.structured_content),
      details: safeJson(item.details),
      durationMs: safeJson(item.duration_ms ?? item.durationMs),
    }) : undefined;
    if (stage === "end") isError = mcpIsError(item);
  }
  if (stage === "end" && !isSessionSendToolName(context.toolName)
    && !context.privateSpawn && isSessionSpawnToolName(context.toolName)) {
    result = redactSessionSpawnToolResult(context.toolName, result) as Record<string, unknown> | undefined;
  }
  return observation(context, input, result, isError);
}

function projectDynamicToolCall(context: ProjectionContext): ExecutorToolObservation {
  const { item, stage } = context.envelope;
  const input = projectArguments(context);
  let result: Record<string, unknown> | undefined;
  let isError: boolean | undefined;
  if (stage === "end" && isSessionSendToolName(context.toolName)) {
    isError = dynamicIsError(item);
    result = resultOf({
      status: safeText(item.status),
      details: { result: sessionSendCodexOutcome(item, "dynamicToolCall", isError) },
    });
  } else if (stage === "end" && context.privateSpawn && isSessionSpawnToolName(context.toolName)) {
    isError = dynamicIsError(item);
    result = resultOf({ status: safeText(item.status), result: SESSION_SPAWN_WITHHELD_CLONE });
  } else {
    result = stage === "end" ? resultOf({
      namespace: safeText(item.namespace),
      status: safeText(item.status),
      success: typeof item.success === "boolean" ? item.success : undefined,
      contentItems: safeJson(item.contentItems ?? item.content_items),
      structuredContent: safeJson(item.structuredContent ?? item.structured_content),
      error: item.error != null ? safeJson(item.error) : undefined,
      errorMessage: safeText(item.errorMessage ?? item.error_message),
      durationMs: safeJson(item.duration_ms ?? item.durationMs),
    }) : undefined;
    if (stage === "end") isError = dynamicIsError(item);
  }
  if (stage === "end" && !isSessionSendToolName(context.toolName)
    && !context.privateSpawn && isSessionSpawnToolName(context.toolName)) {
    result = redactSessionSpawnToolResult(context.toolName, result) as Record<string, unknown> | undefined;
  }
  return observation(context, input, result, isError);
}

function projectWebSearch(context: ProjectionContext): ExecutorToolObservation {
  const { item, stage } = context.envelope;
  const query = typeof item.query === "string" ? safeText(item.query) : undefined;
  const input = query !== undefined ? { query } : undefined;
  const result = stage === "end" ? resultOf({
    action: safeJson(item.action),
    results: safeJson(item.results),
    status: safeText(item.status),
    error: item.error != null ? safeJson(item.error) : undefined,
  }) : undefined;
  return observation(context, input, result, stage === "end" ? webIsError(item) : undefined);
}

function projectAgentStates(item: Record<string, unknown>, includeMessages: boolean): unknown {
  const states = item.agentsStates ?? item.agents_states;
  if (!isRecord(states)) return undefined;
  const projected: Record<string, unknown> = {};
  for (const [threadId, rawState] of Object.entries(states)) {
    const id = identifier(threadId);
    if (id === undefined) continue;
    if (!isRecord(rawState)) {
      projected[id] = "[agent state payload omitted]";
      continue;
    }
    projected[id] = compact({
      status: safeText(rawState.status),
      ...(includeMessages && rawState.message !== undefined ? { message: safeJson(rawState.message) } : {}),
    });
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function projectCollaboration(context: ProjectionContext): ExecutorToolObservation {
  const { item } = context.envelope;
  const tool = normalized(context.toolName);
  const assignment = tool === "spawnagent" || tool === "followuptask";
  const includeMessages = tool !== "sendinput" && tool !== "sendmessage";
  const senderThreadId = safeText(item.senderThreadId ?? item.sender_thread_id);
  const receiverThreadIds = stringArray(item.receiverThreadIds ?? item.receiver_thread_ids);
  const input = resultOf({
    senderThreadId,
    receiverThreadIds,
    ...(assignment ? { prompt: safeText(item.prompt) } : {}),
    model: safeText(item.model),
    reasoningEffort: safeText(item.reasoningEffort ?? item.reasoning_effort),
  });
  const result = context.envelope.stage === "end" ? resultOf({
    status: safeText(item.status),
    senderThreadId,
    receiverThreadIds,
    agentsStates: projectAgentStates(item, includeMessages),
    error: item.error != null ? safeJson(item.error) : undefined,
  }) : undefined;
  return observation(
    context,
    input,
    result,
    context.envelope.stage === "end" ? collaborationIsError(item) : undefined,
  );
}

function projectInputImages(item: Record<string, unknown>): unknown {
  const images = item.inputImages ?? item.input_images;
  if (!Array.isArray(images)) return undefined;
  return images.map((image) => {
    if (!isRecord(image)) return "[image payload omitted]";
    return compact({
      path: safeText(image.path),
      sha256: safeText(image.sha256),
    });
  });
}

function projectImageView(context: ProjectionContext): ExecutorToolObservation {
  const { item, stage } = context.envelope;
  const path = typeof item.path === "string" ? safeText(item.path) : undefined;
  const input = path !== undefined ? { path } : undefined;
  const result = stage === "end" ? resultOf({
    path,
    status: safeText(item.status),
    error: item.error != null ? safeJson(item.error) : undefined,
    failure: item.failure != null ? safeJson(item.failure) : undefined,
  }) : undefined;
  return observation(context, input, result, stage === "end" ? imageIsError(item) : undefined);
}

function projectImageGeneration(context: ProjectionContext): ExecutorToolObservation {
  const { item, stage } = context.envelope;
  const input = resultOf({
    prompt: safeText(item.prompt),
    revisedPrompt: stage === "start" ? safeText(item.revisedPrompt) : undefined,
    inputImages: projectInputImages(item),
    transparentBackground: typeof item.transparentBackground === "boolean"
      ? item.transparentBackground : undefined,
  });
  if (stage !== "end") return observation(context, input);
  const image = isRecord(item.image) ? item.image : undefined;
  const result = isRecord(item.result) ? item.result : undefined;
  const fileId = [item.fileId, image?.fileId, result?.fileId].find((value) => typeof value === "string");
  const inline = typeof item.image === "string" || typeof item.result === "string"
    || typeof item.output === "string" || typeof item.content === "string"
    || typeof image?.result === "string" || typeof result?.result === "string";
  const projected = resultOf({
    status: safeText(item.status),
    error: item.error != null ? safeJson(item.error) : undefined,
    failure: item.failure != null ? safeJson(item.failure) : undefined,
    revisedPrompt: safeText(item.revisedPrompt),
    savedPath: safeText(item.savedPath ?? item.saved_path),
    fileId: typeof fileId === "string" ? safeText(fileId) : undefined,
    generationId: safeText(item.generationId ?? item.generation_id),
    transparentBackground: typeof item.transparentBackground === "boolean"
      ? item.transparentBackground : undefined,
    ...(inline ? { imageBytesOmitted: true } : {}),
  });
  return observation(context, input, projected, imageIsError(item));
}

function projectSleep(context: ProjectionContext): ExecutorToolObservation {
  const { item, stage } = context.envelope;
  const duration = item.durationMs ?? item.duration_ms ?? item.duration;
  const input = resultOf({ durationMs: safeJson(duration) });
  const result = stage === "end" ? resultOf({
    durationMs: safeJson(duration),
    status: safeText(item.status),
    error: item.error != null ? safeJson(item.error) : undefined,
    failure: item.failure != null ? safeJson(item.failure) : undefined,
  }) : undefined;
  return observation(context, input, result, stage === "end" ? imageIsError(item) : undefined);
}

function projectSpecialItem(context: ProjectionContext): ExecutorToolObservation | undefined {
  const type = normalized(context.envelope.item.type as string);
  switch (type) {
    case "collabagenttoolcall": return projectCollaboration(context);
    case "imageview": return projectImageView(context);
    case "imagegeneration": return projectImageGeneration(context);
    case "sleep": return projectSleep(context);
    default: return undefined;
  }
}

function projectItem(context: ProjectionContext): ExecutorToolObservation | undefined {
  const type = normalized(context.envelope.item.type as string);
  switch (type) {
    case "commandexecution": return projectCommand(context);
    case "filechange": return projectFileChange(context);
    case "mcptoolcall": return projectMcpToolCall(context);
    case "dynamictoolcall": return projectDynamicToolCall(context);
    case "websearch": return projectWebSearch(context);
    default: return undefined;
  }
}

/**
 * Pure hosted/delegated projection for collaboration, image, and sleep items.
 * The host performs thread/turn/child scope checks before calling this function;
 * this function deliberately has no binder state and does not invent a child
 * attribution. Non-special items return undefined.
 */
export function projectCodexSpecialItem(
  item: Record<string, unknown>,
  stage: "start" | "end",
): ExecutorToolObservation | undefined {
  if (typeof item.type !== "string") return undefined;
  const type = normalized(item.type);
  if (!isSpecialItem(type)) return undefined;
  return projectSpecialItem({
    envelope: { stage, item },
    toolName: toolNameForItem(item, type),
    extensionTool: true,
    privateSpawn: false,
  });
}

/** Project only a closed SessionSend result outcome; never retain result text or diagnostics. */
function sessionSendCodexOutcome(
  item: Record<string, unknown>,
  type: "mcpToolCall" | "dynamicToolCall",
  isError: boolean | undefined,
): string {
  if (item.status !== "completed" || isError === true) return SESSION_SEND_WITHHELD_DIAGNOSTIC;
  const content = type === "mcpToolCall" ? item.result : item.contentItems ?? item.content_items;
  const candidates: unknown[] = [];
  if (isRecord(content)) {
    for (const key of ["structuredContent", "details"] as const) {
      const nested = content[key];
      if (isRecord(nested)) candidates.push(nested.result);
    }
    if (typeof content.result === "string") candidates.push(content.result);
    if (Array.isArray(content.texts)) candidates.push(...content.texts);
    if (Array.isArray(content.content)) {
      for (const entry of content.content) {
        if (isRecord(entry) && entry.type === "text") candidates.push(entry.text);
      }
    }
  }
  if (Array.isArray(content)) {
    for (const entry of content) {
      if (isRecord(entry) && (entry.type === "text" || entry.type === "inputText")) {
        candidates.push(entry.text);
      }
    }
  }
  for (const candidate of candidates) {
    const recognized = sessionSendOutcomeFromEvidenceText(candidate);
    if (recognized !== undefined) return recognized;
  }
  return SESSION_SEND_WITHHELD_DIAGNOSTIC;
}

function parseEnvelope(method: string, params: unknown): CodexItemEnvelope | undefined {
  if (method !== "item/started" && method !== "item/completed") return undefined;
  if (!isRecord(params) || !isRecord(params.item) || typeof params.item.type !== "string") return undefined;
  const threadId = identifier(params.threadId);
  const turnId = identifier(params.turnId);
  if (threadId === undefined || turnId === undefined) return undefined;
  return {
    stage: method === "item/started" ? "start" : "end",
    item: params.item,
    threadId,
    turnId,
  };
}

/**
 * Stateful, process-independent Codex operation projector. See the module
 * comment for the root/turn/child binding contract and turn-start buffering.
 */
export class CodexAppServerOperationProjector {
  #rootThreadId: string | undefined;
  readonly #rootTurns = new Set<string>();
  readonly #retiredRootTurns = new Set<string>();
  #turnStartPending = false;
  readonly #buffered: BufferedEntry[] = [];
  // Presence proves a spawn under this root; true means followed in this run.
  readonly #children = new Map<string, boolean>();
  readonly #itemStates = new Map<string, ItemState>();
  #reportedGap = false;

  constructor(private readonly onScopeGap?: () => void) {}

  provenChildren(): Iterable<string> { return this.#children.keys(); }

  /** Bind the one root thread owned by this executor/host. Rebinding clears all attribution. */
  bindRootThread(threadId: string, provenChildren: Iterable<string> = []): void {
    const bound = identifier(threadId);
    if (bound === undefined) throw new TypeError("Codex root thread id must be a bounded identifier.");
    if (bound === this.#rootThreadId) return;
    this.#rootThreadId = bound;
    this.#rootTurns.clear();
    this.#retiredRootTurns.clear();
    this.#buffered.length = 0;
    this.#turnStartPending = false;
    this.#children.clear();
    for (const child of provenChildren) if (child !== bound && identifier(child)) this.#children.set(child, false);
    this.#reportedGap = false;
    this.#itemStates.clear();
  }

  /** Retire an exact root turn so late items cannot be attributed to it. */
  retireRootTurn(threadId: string, turnId: string): void {
    const root = identifier(threadId);
    const turn = identifier(turnId);
    if (root === undefined || turn === undefined || root !== this.#rootThreadId) return;
    if (this.#turnStartPending) {
      this.#buffered.push({ retireTurnId: turn });
      return;
    }
    this.#rootTurns.delete(turn);
    this.#retiredRootTurns.add(turn);
    for (let index = this.#buffered.length - 1; index >= 0; index -= 1) {
      const entry = this.#buffered[index];
      if (entry && !("retireTurnId" in entry) && entry.turnId === turn) this.#buffered.splice(index, 1);
    }
  }

  /** Mark the single outstanding root turn/start window. */
  beginRootTurn(): void {
    if (this.#rootThreadId === undefined) throw new Error("Codex root thread must be bound before a turn starts.");
    this.#turnStartPending = true;
  }

  /** Drop an unconfirmed turn-start window, failing closed rather than guessing its turn. */
  cancelRootTurn(): void {
    // A failed replacement can discard items from a child that is still
    // running. Disclose that loss once, without replaying or admitting it.
    const hasProjectableTool = this.#buffered.some(entry => {
      if ("retireTurnId" in entry || typeof entry.item.type !== "string") return false;
      return isProjectableToolItemType(normalized(entry.item.type));
    });
    if (hasProjectableTool) this.onScopeGap?.();
    this.#turnStartPending = false;
    this.#buffered.length = 0;
  }

  /**
   * Confirm the exact root turn returned by `turn/start` and return any buffered
   * observations in their original wire order.
   */
  confirmRootTurn(threadId: string, turnId: string): ExecutorToolObservation[] {
    const root = identifier(threadId);
    const turn = identifier(turnId);
    if (root === undefined || turn === undefined || root !== this.#rootThreadId) return [];
    if (this.#retiredRootTurns.has(turn)) {
      this.#turnStartPending = false;
      this.#buffered.length = 0;
      return [];
    }
    this.#rootTurns.add(turn);
    this.#turnStartPending = false;
    const buffered = this.#buffered.splice(0, this.#buffered.length);
    const observations: ExecutorToolObservation[] = [];
    for (const entry of buffered) {
      if ("retireTurnId" in entry) {
        this.#rootTurns.delete(entry.retireTurnId);
        this.#retiredRootTurns.add(entry.retireTurnId);
        continue;
      }
      for (const event of this.#process(entry)) observations.push({ ...event, delayed: true });
    }
    return observations;
  }

  /** Project one app-server notification, or buffer it during turn correlation. */
  observe(method: string, params: unknown): ExecutorToolObservation[] {
    const envelope = parseEnvelope(method, params);
    if (envelope === undefined || this.#rootThreadId === undefined) return [];
    const hasCorrelatedRootTurn = this.#rootTurns.size > 0 || this.#retiredRootTurns.size > 0;
    if (this.#turnStartPending || !hasCorrelatedRootTurn) {
      this.#buffered.push(envelope);
      return [];
    }
    return this.#process(envelope);
  }

  #process(envelope: CodexItemEnvelope): ExecutorToolObservation[] {
    const root = this.#rootThreadId;
    if (root === undefined) return [];
    let childAgentId: string | undefined;
    if (envelope.threadId === root) {
      if (!this.#rootTurns.has(envelope.turnId)) return [];
    } else {
      if (!this.#children.get(envelope.threadId)) {
        const type = normalized(envelope.item.type as string);
        if (!this.#reportedGap && isProjectableToolItemType(type)) {
          this.#reportedGap = true;
          this.onScopeGap?.();
        }
        return [];
      }
      childAgentId = envelope.threadId;
    }

    const itemType = envelope.item.type;
    if (typeof itemType !== "string") return [];
    const type = normalized(itemType);
    const key = identifier(envelope.item.id) === undefined ? undefined : JSON.stringify([
      envelope.threadId, envelope.turnId, type, envelope.item.id,
    ]);
    const previous = key === undefined ? undefined : this.#itemStates.get(key);
    // A repeated notification is not another operation. Keep terminal IDs
    // scoped by owner and turn, including completions with no observed start.
    if (previous && (previous.stage === "end" || envelope.stage === "start")) return [];
    const toolName = toolNameForItem(envelope.item, type, previous?.toolName);
    let privateSpawn = previous?.privateSpawn ?? false;
    if (isSessionSpawnToolName(toolName)) {
      const args = rawArguments(envelope.item);
      if (args !== undefined && hasWithheldSessionSpawnCreation(args)) privateSpawn = true;
      if (args === undefined) privateSpawn = true;
    }
    if (key !== undefined) this.#itemStates.set(key, { toolName, privateSpawn, stage: envelope.stage });

    // A followed child may itself launch an agent. A later collaboration
    // can reactivate a known child, but can never establish new ownership.
    if (type === "collabagenttoolcall"
      && (envelope.item.senderThreadId ?? envelope.item.sender_thread_id ?? root) === envelope.threadId
      && envelope.item.error == null) {
      const spawn = normalized(toolName) === "spawnagent";
      const completed = envelope.stage === "end" && envelope.item.status === "completed";
      if (completed || (!spawn && envelope.stage === "start" && envelope.item.status === "inProgress")) {
        this.#associateChildren(envelope, spawn);
      }
    }

    const context: ProjectionContext = {
      envelope,
      ...(childAgentId !== undefined ? { childAgentId } : {}),
      toolName,
      extensionTool: isSpecialItem(type) || type === "dynamictoolcall" || type === "mcptoolcall",
      privateSpawn,
    };
    const projected = isSpecialItem(type) ? projectSpecialItem(context) : projectItem(context);
    return projected === undefined ? [] : [projected];
  }

  #associateChildren(envelope: CodexItemEnvelope, spawn: boolean): void {
    const root = this.#rootThreadId;
    if (root === undefined) return;
    const receivers = envelope.item.receiverThreadIds ?? envelope.item.receiver_thread_ids;
    if (!Array.isArray(receivers)) return;
    for (const value of receivers) {
      const child = identifier(value);
      if (child !== undefined && child !== root && (spawn || this.#children.has(child))) this.#children.set(child, true);
    }
  }
}
