/**
 * #961: schema-aware review evidence for Review Gate's OWN managed MCP tools on a
 * hosted Claude Code row.
 *
 * The review relay (./native-review-hook-relay) copies tool payloads only for a
 * closed set of tools whose payload contract is known. Every other root tool is
 * identity only. This module extends the known set to the tools this project
 * defines and serves on its native MCP lane: the `Subtasks*` family
 * (../execution/tool-names) plus `SessionSpawn`, `SessionHosts`, `SessionPeers`,
 * and `SessionSend`. Because this
 * project owns those schemas, each projection is an explicit field list, never a
 * recursive copy:
 *
 * - input: the canonical parameter fields only (execution/task handles, mode
 *   flags, the caller's own instructions and task definitions), each under the
 *   relay's existing text and list caps;
 * - successful result: a status summary only: the outcome line, unindented
 *   task handle/state pairs (titles dropped), and unindented group, aggregate,
 *   and conflict-gate lines matching the producers' own templates. Indented
 *   lines are detail (worker claims, activity, evidence previews, deep reads)
 *   and are never kept, nor are subtask transcripts, worker tool output, or
 *   review bundles. Any omitted line or clip marks the observation incomplete.
 *   A failed result keeps no text: its diagnostic can carry worker or
 *   executor data, so a failure is its identity and failure outcome only.
 *   `SessionHosts` keeps host ids and kinds from its typed structured content.
 * - SessionSpawn clone requests (#857): the repository URL, branch, and clone
 *   destination `workspace` are NEVER retained; a fixed withheld marker takes
 *   the request's place and the observation is marked incomplete. A clone
 *   call's response keeps only an exact fixed clone failure notice, otherwise a
 *   fixed withheld marker.
 * - peer messaging (#1020): a `SessionSend` input keeps its public opaque peer
 *   addresses and its message text after the shared secret redaction, media
 *   omission, and bounding. Its result keeps only the contract outcome; result
 *   diagnostics remain withheld. `SessionPeers` keeps the listing outcome and
 *   each peer's address, harness, activity, background counts, and availability,
 *   never a peer-reported label or workspace.
 *
 * Text is redacted BEFORE it is clipped, so a clip can never cut a secret into a
 * form the redactor no longer recognizes; the shared projector redacts again.
 *
 * Identification here is by name grammar only (`mcp__pi_review_gate_<32 hex>__`
 * plus a managed bare name). The host additionally requires the server name to
 * be exactly its own before it keeps any managed payload (./instances); a
 * foreign server that merely matches the grammar is reduced to identity only.
 * Third-party MCP tools never reach this module.
 */

import { MAX_OBSERVED_CONTENT_CHARS, boundedStructuredDetail, clipMiddle, retainedPositions } from "../evidence";
import { EXECUTION_TOOL_ACTIONS, EXECUTION_TOOL_NAMES } from "../execution/tool-names";
import { isRecord } from "../record-guard";
import { omitInlineMedia, redactSensitiveText, redactSensitiveValue } from "../redaction";
import { isSessionPeerHostId, isSessionPeerId } from "./session-peer";
import { SESSION_SPAWN_WITHHELD_CLONE, hasWithheldSessionSpawnCreation, redactSessionSpawnToolInput } from "./spawn-evidence";
import { SAFE_CLONE_NOTICES } from "./workspace-creation";

/**
 * Canonical session tool names, restated so this module's dependency closure
 * stays small (the relay is a short-lived hook child). A focused test pins them
 * to `SESSION_SPAWN_TOOL_NAME`, `SESSION_HOSTS_TOOL_NAME`, and
 * `SESSION_PEER_TOOL_NAMES`.
 */
export const CLAUDE_REVIEW_MANAGED_SESSION_TOOLS = Object.freeze(["SessionSpawn", "SessionHosts", "SessionPeers", "SessionSend"] as const);

/** Every bare managed tool name this lane projects, in canonical order. */
export const CLAUDE_REVIEW_MANAGED_TOOLS: readonly string[] = Object.freeze([
  ...EXECUTION_TOOL_ACTIONS.map((action) => EXECUTION_TOOL_NAMES[action]),
  ...CLAUDE_REVIEW_MANAGED_SESSION_TOOLS,
]);

/**
 * The canonical subtask task states, restated for the same reason; a focused
 * test pins them to `BACKGROUND_TASK_STATES`. A task line whose state is not one
 * of these is not retained.
 */
export const CLAUDE_REVIEW_MANAGED_TASK_STATES: readonly string[] = Object.freeze([
  "queued", "capturing", "running", "reviewing", "accepted", "waiting_to_land", "landing", "landed",
  "reported", "failed", "interrupted", "conflicted", "paused_recoverable", "stopped_for_application_exit",
]);

/** `mcp__<server>__<tool>` for the host server-name grammar (prefix + 32 lowercase hex). */
const MANAGED_TOOL_NAME = /^mcp__(pi_review_gate_[0-9a-f]{32})__([A-Za-z]{1,64})$/u;

/** The server and bare managed name a Claude tool name selects, or `undefined`. */
export function parseClaudeReviewManagedToolName(toolName: unknown): { readonly serverName: string; readonly tool: string } | undefined {
  if (typeof toolName !== "string") return undefined;
  const match = MANAGED_TOOL_NAME.exec(toolName);
  if (!match || !CLAUDE_REVIEW_MANAGED_TOOLS.includes(match[2]!)) return undefined;
  return { serverName: match[1]!, tool: match[2]! };
}

type Lost = () => void;
type Selector = (value: unknown, lost: Lost) => unknown;
type Fields = Readonly<Record<string, Selector>>;

/** Select plain prose before budgeting the whole call. Keep identifiers whole or omit them. */
const prose: Selector = (value, lost) => {
  if (typeof value === "string"
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u2028\u2029]/u.test(value)
    && !/\bdata:[^\s,]*;base64,/iu.test(value)) return value;
  lost();
  return undefined;
};
const text: Selector = (value, lost) => {
  if (typeof value === "string" && value.length > MAX_OBSERVED_CONTENT_CHARS) { lost(); return undefined; }
  return prose(value, lost);
};
const integer: Selector = (value, lost) => {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  lost();
  return undefined;
};
const boolean: Selector = (value, lost) => {
  if (typeof value === "boolean") return value;
  lost();
  return undefined;
};
const list = (item: Selector): Selector => (value, lost) => {
  if (!Array.isArray(value)) { lost(); return undefined; }
  if (value.length > 20) lost();
  return value.slice(0, 20).flatMap((entry) => {
    const kept = item(entry, lost);
    return kept === undefined ? [] : [kept];
  });
};

/** Leave room for the original range marker under the shared projector's 20-entry limit. */
const inputList = (item: Selector, keep = 20): Selector => (value, lost) => {
  if (!Array.isArray(value)) { lost(); return undefined; }
  const retained: unknown[] = [];
  for (const position of retainedPositions(value.length, value.length > 20 ? Math.min(18, keep) : keep)) {
    if (typeof position === "string") { lost(); retained.push(position); continue; }
    const selected = item(value[position], lost);
    if (selected !== undefined) retained.push(selected);
  }
  return retained;
};

/** A single text value or a bounded list of text values (watch match rules). */
const textOrList: Selector = (value, lost) => typeof value === "string"
  ? text(value, lost)
  : inputList(text)(value, lost);

/**
 * Exactly the listed fields; any other own field is omitted and marks the
 * projection incomplete (managed schemas are closed, so an extra field is
 * already unexpected). An empty input object is complete only for a tool whose
 * schema declares no fields.
 */
function select(fields: Fields, value: unknown, lost: Lost): Record<string, unknown> | undefined {
  if (!isRecord(value) || Array.isArray(value)) { lost(); return undefined; }
  const kept: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const selector = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (selector === undefined) { lost(); continue; }
    const retained = selector(value[key], lost);
    if (retained !== undefined) kept[key] = retained;
  }
  return kept;
}
const object = (fields: Fields): Selector => (value, lost) => select(fields, value, lost);

/**
 * A peer message is useful input, not a result diagnostic. Remove media bytes,
 * apply the shared secret redaction, and only then bound the retained text.
 */
const peerMessage: Selector = (value, lost) => {
  if (typeof value !== "string") { lost(); return undefined; }
  const withoutMedia = omitInlineMedia(value);
  if (withoutMedia !== value) lost();
  const redacted = redactSensitiveText(withoutMedia);
  if (redacted.length <= MAX_OBSERVED_CONTENT_CHARS) return redacted;
  lost();
  return clipMiddle(redacted, MAX_OBSERVED_CONTENT_CHARS);
};

/**
 * An opaque peer address field: kept only when it is a valid public address
 * under the shared contract. Anything else (for example a private identifier or
 * pasted message text in an address field) is dropped and marks the
 * observation incomplete; it is never copied as free text.
 */
const peerHostId: Selector = (value, lost) => {
  if (isSessionPeerHostId(value)) return value;
  lost();
  return undefined;
};
const peerSessionId: Selector = (value, lost) => {
  if (isSessionPeerId(value)) return value;
  lost();
  return undefined;
};

/**
 * SessionSpawn `createWorkspace` (#857): a boolean is kept. A clone request (or
 * any other non-boolean value) never reaches this selector as data: the input
 * was already reduced to the fixed withheld marker, which alone is kept.
 */
const workspaceCreation: Selector = (value, lost) => {
  if (typeof value === "boolean" || value === SESSION_SPAWN_WITHHELD_CLONE) return value;
  lost();
  return undefined;
};

const task = object({ title: prose, instructions: prose, acceptanceCriteria: inputList(prose), relevantContext: prose, model: text });
const ids = { executionId: text, taskId: text };
const instruction = { instructions: prose, instructionId: text };

/** The canonical parameter fields of each managed tool (../execution/tool `toolSchema`, ./spawn-tool, ./hosts-tool). */
const INPUT_FIELDS: Readonly<Record<string, Fields>> = {
  SubtasksStart: { kind: text, workspace: text, tasks: inputList(task) },
  SubtasksAdd: { executionId: text, tasks: inputList(task) },
  SubtasksInspect: {
    ...ids, offset: integer, lines: integer,
    evidence: object({
      find: text, index: integer, limit: integer, cursor: text, callId: text, filter: text, entryId: text, chunkIndex: integer,
    }),
  },
  SubtasksWatch: {
    executionId: text,
    after: text,
    wake_on: object({ match: textOrList, sources: inputList(text) }),
  },
  SubtasksContinue: {
    ...ids, ...instruction, inPlace: boolean,
    bundle: object({
      version: integer, operationId: text, waveId: text, taskId: text, waveRoot: text, expectedRevision: integer,
    }),
  },
  SubtasksSteer: { ...ids, taskIds: inputList(text), all: boolean, ...instruction, interrupt: boolean },
  SubtasksInterrupt: { ...ids, interruptMode: text, instructionId: text },
  SubtasksForceMerge: { ...ids, mergeAnyhow: boolean, instructionId: text },
  SubtasksMarkClean: {},
  SubtasksModels: {},
  SessionSpawn: { workspace: text, title: prose, prompt: prose, host: text, kind: text, createWorkspace: workspaceCreation },
  SessionHosts: { hostName: text, id: text, hostId: text, own: boolean, harness: text, platform: text, arch: text },
  SessionPeers: {
    hostName: text, hostId: text, own: boolean, harness: text, workspace: text, sessionName: text,
    available: boolean, activity: text,
  },
  SessionSend: { hostId: peerHostId, sessionId: peerSessionId, message: peerMessage },
};

/** Bounded canonical input for one managed call; `undefined` only when nothing usable was supplied. */
export function projectClaudeManagedToolInput(tool: string, input: unknown, lost: Lost): Record<string, unknown> | undefined {
  const fields = INPUT_FIELDS[tool];
  if (fields === undefined) { lost(); return undefined; }
  // Discovery filters are optional, as is the entire argument object.
  if (input === undefined && (Object.keys(fields).length === 0 || tool === "SessionHosts" || tool === "SessionPeers")) return {};
  // #857: a clone request's repository, branch, and destination are never
  // evidence; only the fixed marker is kept and the observation is incomplete.
  if (tool === "SessionSpawn" && hasWithheldSessionSpawnCreation(input)) {
    lost();
    input = redactSessionSpawnToolInput(tool, input as Record<string, unknown>);
  }
  const selected = select(fields, input, lost);
  if (!selected || JSON.stringify(selected, null, 2).length <= MAX_OBSERVED_CONTENT_CHARS) return selected;

  // Share the display budget before a single long instruction can exhaust
  // ingress. Keep top-level identities and clone markers out of prose clipping.
  const identity = { ...selected };
  const body: Record<string, unknown> = {};
  for (const key of ["tasks", "instructions", "title", "prompt"]) {
    if (!Object.hasOwn(selected, key)) continue;
    body[key] = selected[key];
    delete identity[key];
  }
  const room = Math.max(1_000, MAX_OBSERVED_CONTENT_CHARS - JSON.stringify(identity, null, 2).length);
  const bound = () => boundedStructuredDetail(redactSensitiveValue(body), room, lost);
  let bounded = bound();
  if (Array.isArray(body.tasks) && isRecord(input) && Array.isArray(input.tasks)) {
    // Nested acceptance criteria can exceed the budget even with short strings.
    // Reselect from the source so the gap always names the original range.
    for (const keep of [12, 8, 4, 2]) {
      if (isRecord(bounded)) break;
      if (input.tasks.length <= keep) continue;
      body.tasks = inputList(task, keep)(input.tasks, lost);
      bounded = bound();
    }
  }
  return isRecord(bounded) ? { ...identity, ...bounded } : identity;
}

/** Longest retained outcome or status line, after redaction. */
const MAX_STATUS_LINE_CHARS = 500;
/** Most retained task-state pairs and status lines in one summary. */
const MAX_STATUS_ENTRIES = 50;

/** One retained line, redacted BEFORE it is clipped. */
function statusLine(line: string, lost: Lost): string {
  const redacted = redactSensitiveText(line);
  if (redacted.length <= MAX_STATUS_LINE_CHARS) return redacted;
  lost();
  return `${redacted.slice(0, MAX_STATUS_LINE_CHARS)} [... clipped ...]`;
}

/** Text blocks of one Claude MCP `tool_response` (an array of text blocks, a CallToolResult, or one string). */
function responseText(response: unknown): string | undefined {
  if (typeof response === "string") return response;
  const blocks = isRecord(response) && !Array.isArray(response) ? response.content : response;
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > 20) return undefined;
  const texts: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return undefined;
    texts.push(block.text);
  }
  return texts.join("\n");
}

const TASK_LINE = /^- (task-[A-Za-z0-9_-]{1,100}) · ./u;
const GROUP_LINE = /^(?:Execution|Research|In-place) (exec-[A-Za-z0-9_-]{1,100}) (?:COMPLETE|IN PROGRESS|INCOMPLETE|has|currently has)\b/u;
const AGGREGATE_LINE = /^Group aggregate for (?:(exec-[A-Za-z0-9_-]{1,100}) \/ (task-[A-Za-z0-9_-]{1,100})|this synchronous landing)\b/u;
// Only the producers' own gate templates, never free text that mentions a gate.
const GATE_LINE = /^(?:Conflict gate(?: cleared for \d+ path\(s\);|: | \(automatic landings are blocked| restore in progress\.)|No workspace conflict gate is active\.$)/u;

/** The bounded status summary of one successful managed text result (see the module comment). */
function statusSummary(source: string, lost: Lost): { outcome: string; tasks?: { taskId: string; state: string }[]; status?: string[] } {
  const lines = source.split(/\r?\n/u);
  const outcome = statusLine(lines[0] ?? "", lost);
  const tasks: { taskId: string; state: string }[] = [];
  const status: string[] = [];
  const seenTasks = new Set<string>();
  for (const line of lines.slice(1)) {
    if (line.length === 0) continue;
    const taskMatch = TASK_LINE.exec(line);
    if (taskMatch) {
      const parts = line.split(" · ");
      // The inspection form appends a live-control column; the aggregate form does not.
      const state = CLAUDE_REVIEW_MANAGED_TASK_STATES.includes(parts.at(-1)!) ? parts.at(-1)! : parts.at(-2);
      if (state !== undefined && CLAUDE_REVIEW_MANAGED_TASK_STATES.includes(state) && !seenTasks.has(taskMatch[1]!)
        && tasks.length < MAX_STATUS_ENTRIES) {
        seenTasks.add(taskMatch[1]!);
        tasks.push({ taskId: taskMatch[1]!, state });
        continue;
      }
      lost();
      continue;
    }
    if ((GROUP_LINE.test(line) || AGGREGATE_LINE.test(line) || GATE_LINE.test(line)) && status.length < MAX_STATUS_ENTRIES) {
      status.push(statusLine(line, lost));
      continue;
    }
    // Everything else is detail this summary deliberately omits.
    lost();
  }
  return { outcome, ...(tasks.length > 0 ? { tasks } : {}), ...(status.length > 0 ? { status } : {}) };
}

/**
 * A typed result from the canonical result's `structuredContent`, or from the
 * one JSON document Claude delivers in its place; `undefined` otherwise.
 */
function structuredResult(response: unknown): Record<string, unknown> | undefined {
  let snapshot: unknown;
  if (isRecord(response) && !Array.isArray(response) && Object.hasOwn(response, "structuredContent")) {
    snapshot = response.structuredContent;
  } else if (typeof response === "string") {
    try {
      snapshot = JSON.parse(response);
    } catch {
      snapshot = undefined;
    }
  }
  return isRecord(snapshot) && !Array.isArray(snapshot) ? snapshot : undefined;
}

/** One value of a closed enumeration, or nothing (lost). */
const oneOf = (values: readonly string[]): Selector => (value, lost) => {
  if (typeof value === "string" && values.includes(value)) return value;
  lost();
  return undefined;
};

/** A nonnegative count, or null when the peer's count is unknown. */
const nullableCount: Selector = (value, lost) => {
  if (value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return value;
  lost();
  return undefined;
};

/** The peer fields kept from a SessionPeers listing; labels, model, and workspace are dropped. */
const PEER_FIELDS: Fields = {
  hostId: peerHostId,
  sessionId: peerSessionId,
  harness: oneOf(["pi", "claude", "codex"]),
  activity: oneOf(["idle", "busy", "background", "unknown"]),
  activeTasks: nullableCount,
  activeShells: nullableCount,
  available: boolean,
};

/** SessionPeers' typed listing: its outcome and each peer's address and state, never a label. */
function peersSummary(response: unknown, lost: Lost): Record<string, unknown> | undefined {
  const listing = structuredResult(response);
  if (listing === undefined) { lost(); return undefined; }
  return select({
    outcome: oneOf(["complete", "partial", "unavailable", "refused"]),
    peers: list((value, onLost) => {
      if (!isRecord(value) || Array.isArray(value)) { onLost(); return undefined; }
      const kept: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(PEER_FIELDS, key)) kept[key] = value[key];
        // A peer-reported label, model, or workspace is never retained.
        else onLost();
      }
      return select(PEER_FIELDS, kept, onLost);
    }),
  }, listing, lost);
}

/** SessionSend's contract result only; its text never carried the message and is not kept. */
function sendSummary(response: unknown, lost: Lost): Record<string, unknown> | undefined {
  const outcome = structuredResult(response);
  if (outcome === undefined) { lost(); return undefined; }
  return select({ result: oneOf(["accepted", "claude_inbox_delivered", "unavailable", "refused", "unknown"]) }, outcome, lost);
}

/**
 * SessionHosts' typed snapshot, from the canonical result's `structuredContent`
 * or from the one JSON document Claude delivers in its place (observed on
 * 2.1.340): kinds and host ids only, never a saved label. The prose text form
 * embeds labels and cannot be projected, so it is uncaptured.
 */
function hostsSummary(response: unknown, lost: Lost): Record<string, unknown> | undefined {
  const snapshot = structuredResult(response);
  if (snapshot === undefined) { lost(); return undefined; }
  const kinds = list(text);
  return select({
    ownKinds: kinds,
    hosts: list((value, onLost) => {
      if (!isRecord(value) || Array.isArray(value)) { onLost(); return undefined; }
      if (Object.hasOwn(value, "label")) onLost();
      return select({ id: text, kinds }, { ...(value.id === undefined ? {} : { id: value.id }), ...(value.kinds === undefined ? {} : { kinds: value.kinds }) }, onLost);
    }),
  }, snapshot, lost);
}

/**
 * The bounded result of one successful managed call: its status summary,
 * SessionHosts' typed snapshot, SessionPeers' address listing, or SessionSend's
 * result. A failure (either form) and any unrecognized
 * shape return `undefined`, which the caller reports as an uncaptured result
 * with the genuine outcome; failure diagnostics are never retained.
 */

/** The fixed outcome a SessionSpawn clone response keeps in place of any other text (pinned by a focused test). */
export const CLAUDE_REVIEW_WITHHELD_CLONE_DIAGNOSTIC = "[clone diagnostic withheld]";

export function projectClaudeManagedToolResult(
  tool: string,
  response: unknown,
  isError: boolean,
  lost: Lost,
  toolInput?: unknown,
): Record<string, unknown> | undefined {
  if (isError) { lost(); return undefined; }
  if (tool === "SessionHosts") return hostsSummary(response, lost);
  if (tool === "SessionPeers") return peersSummary(response, lost);
  if (tool === "SessionSend") return sendSummary(response, lost);
  const source = responseText(response);
  // #857: a clone response may echo the repository, branch, or destination;
  // only an exact fixed clone notice is kept, otherwise a withheld marker.
  if (tool === "SessionSpawn" && hasWithheldSessionSpawnCreation(toolInput)) {
    lost();
    return { outcome: source !== undefined && SAFE_CLONE_NOTICES.has(source) ? source : CLAUDE_REVIEW_WITHHELD_CLONE_DIAGNOSTIC };
  }
  if (source === undefined || source.length === 0) { lost(); return undefined; }
  return statusSummary(source, lost);
}
