/**
 * #961: schema-aware review evidence for Review Gate's OWN managed MCP tools on a
 * hosted Claude Code row.
 *
 * The review relay (./native-review-hook-relay) copies tool payloads only for a
 * closed set of tools whose payload contract is known. Every other root tool is
 * identity only. This module extends the known set to the tools this project
 * defines and serves on its native MCP lane: the `Subtasks*` family
 * (../execution/tool-names) plus `SessionSpawn` and `SessionHosts`. Because this
 * project owns those schemas, each projection is an explicit field list, never a
 * recursive copy:
 *
 * - input: the canonical parameter fields only (execution/task handles, mode
 *   flags, the caller's own instructions and task definitions), each under the
 *   relay's existing text and list caps;
 * - result: a bounded STATUS summary only — the first (outcome) line, task
 *   handle/state pairs, and group COMPLETE/IN PROGRESS/INCOMPLETE and conflict
 *   gate lines. Everything else in a managed result (worker claims, activity,
 *   evidence previews and deep reads, aggregate bodies, artifact paths) is
 *   omitted, so subtask transcripts, worker tool output, and review bundles never
 *   enter the parent's evidence. Any omission or clip marks the observation
 *   incomplete: a summary is never presented as the whole result.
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

import { MAX_OBSERVED_CONTENT_CHARS } from "../evidence";
import { EXECUTION_TOOL_ACTIONS, EXECUTION_TOOL_NAMES } from "../execution/tool-names";
import { isRecord } from "../record-guard";
import { redactSensitiveText } from "../redaction";

/**
 * Canonical session tool names, restated so this module's dependency closure
 * stays small (the relay is a short-lived hook child). A focused test pins them
 * to `SESSION_SPAWN_TOOL_NAME` and `SESSION_HOSTS_TOOL_NAME`.
 */
export const CLAUDE_REVIEW_MANAGED_SESSION_TOOLS = Object.freeze(["SessionSpawn", "SessionHosts"] as const);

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

/** Whole text under the cap, never clipped, with no controls or encoded media (same rule as the relay). */
const text: Selector = (value, lost) => {
  if (typeof value === "string" && value.length <= MAX_OBSERVED_CONTENT_CHARS
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u2028\u2029]/u.test(value)
    && !/\bdata:[^\s,]*;base64,/iu.test(value)) return value;
  lost();
  return undefined;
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

const task = object({ title: text, instructions: text, acceptanceCriteria: list(text), relevantContext: text });
const ids = { executionId: text, taskId: text };
const instruction = { instructions: text, instructionId: text };

/** The canonical parameter fields of each managed tool (../execution/tool `toolSchema`, ./spawn-tool, ./hosts-tool). */
const INPUT_FIELDS: Readonly<Record<string, Fields>> = {
  SubtasksStart: { kind: text, workspace: text, tasks: list(task) },
  SubtasksAdd: { executionId: text, tasks: list(task) },
  SubtasksInspect: {
    ...ids, offset: integer, lines: integer,
    evidence: object({
      find: text, index: integer, limit: integer, cursor: text, callId: text, filter: text, entryId: text, chunkIndex: integer,
    }),
  },
  SubtasksWatch: { executionId: text, after: text },
  SubtasksContinue: {
    ...ids, ...instruction, inPlace: boolean,
    bundle: object({
      version: integer, operationId: text, waveId: text, taskId: text, waveRoot: text, expectedRevision: integer,
    }),
  },
  SubtasksSteer: { ...ids, ...instruction, interrupt: boolean },
  SubtasksInterrupt: { ...ids, interruptMode: text, instructionId: text },
  SubtasksForceMerge: { ...ids, mergeAnyhow: boolean, instructionId: text },
  SubtasksMarkClean: {},
  SessionSpawn: { workspace: text, title: text, prompt: text, host: text, kind: text, createWorkspace: boolean },
  SessionHosts: {},
};

/** Bounded canonical input for one managed call; `undefined` only when nothing usable was supplied. */
export function projectClaudeManagedToolInput(tool: string, input: unknown, lost: Lost): Record<string, unknown> | undefined {
  const fields = INPUT_FIELDS[tool];
  if (fields === undefined) { lost(); return undefined; }
  // A schema with no parameters may be called with an absent argument object.
  if (input === undefined && Object.keys(fields).length === 0) return {};
  return select(fields, input, lost);
}

/** Longest retained outcome or status line, after redaction. */
const MAX_STATUS_LINE_CHARS = 500;
/** Most retained task-state pairs and status lines in one summary. */
const MAX_STATUS_ENTRIES = 50;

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

/**
 * The bounded status summary of one managed text result. Only the first line,
 * unindented task handle/state pairs (the title is dropped), unindented group
 * status and aggregate headers, and unindented conflict-gate lines survive.
 * Indented lines are always detail (activity, evidence, previews, deep reads).
 */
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
      if (state !== undefined && CLAUDE_REVIEW_MANAGED_TASK_STATES.includes(state) && !seenTasks.has(taskMatch[1]!)) {
        if (tasks.length < MAX_STATUS_ENTRIES) {
          seenTasks.add(taskMatch[1]!);
          tasks.push({ taskId: taskMatch[1]!, state });
          continue;
        }
      }
      lost();
      continue;
    }
    if (!/^\s/u.test(line) && (GROUP_LINE.test(line) || AGGREGATE_LINE.test(line) || GATE_LINE.test(line))
      && status.length < MAX_STATUS_ENTRIES) {
      status.push(statusLine(line, lost));
      continue;
    }
    // Everything else is detail this summary deliberately omits.
    lost();
  }
  return { outcome, ...(tasks.length > 0 ? { tasks } : {}), ...(status.length > 0 ? { status } : {}) };
}

/** SessionHosts' structured snapshot: kinds and host ids only (no saved labels). */
function hostsSummary(source: string, lost: Lost): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || Array.isArray(parsed)) return undefined;
  const kinds = list(text);
  const summary = select({
    ownKinds: kinds,
    hosts: list((value, onLost) => {
      if (!isRecord(value) || Array.isArray(value)) { onLost(); return undefined; }
      if (Object.hasOwn(value, "label")) onLost();
      return select({ id: text, kinds }, { ...(value.id === undefined ? {} : { id: value.id }), ...(value.kinds === undefined ? {} : { kinds: value.kinds }) }, onLost);
    }),
  }, parsed, lost);
  return summary;
}

/**
 * The bounded result of one managed call. A success is a structured status
 * summary; a failure is the same summary as plain text (the relay's failure
 * shape). `undefined` means no usable result was observed, which the caller
 * reports as an uncaptured result with the genuine outcome.
 */
export function projectClaudeManagedToolResult(
  tool: string,
  response: unknown,
  error: unknown,
  isError: boolean,
  lost: Lost,
): Record<string, unknown> | string | undefined {
  const source = isError ? (typeof error === "string" ? error : undefined) : responseText(response);
  if (source === undefined || source.length === 0) { lost(); return undefined; }
  if (!isError && tool === "SessionHosts") {
    // Claude delivers the tool's structuredContent as one JSON document. The
    // prose text form embeds saved labels, so anything else is uncaptured.
    const hosts = hostsSummary(source, lost);
    if (hosts === undefined) lost();
    return hosts;
  }
  const summary = statusSummary(source, lost);
  if (!isError) return summary;
  return [summary.outcome, ...(summary.tasks ?? []).map(({ taskId, state }) => `${taskId}: ${state}`), ...(summary.status ?? [])].join("\n");
}
