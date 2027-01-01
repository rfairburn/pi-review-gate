/**
 * #796: the validated request of one managed `Subtasks*` call.
 *
 * `parseManagedRequest` is the only way raw tool input becomes a request. Each
 * action has its own variant carrying exactly what that action needs, so later
 * steps never re-check which optional field an action required. Parsing is
 * synchronous and reads nothing but the input.
 *
 * The registered parameter schemas in ./tool describe the same contract to the
 * model and share the submission bounds declared here.
 */
import { MAX_PATTERN_CHARS, MAX_WAKE_PATTERNS, parseDuration } from "../background-shell/jobs";
import { MAX_UNSETTLED_TASKS_PER_EXECUTION } from "./background-group-store";
import type { ReattachmentBundle } from "./operation-record";
import { EVIDENCE_FILTERS, EVIDENCE_LIMIT_MAX, type SubtaskEvidenceSelector } from "./subtask-evidence";
import type { BackgroundTaskDefinition, BackgroundTaskKind } from "./task-state";
import type { ExecutionToolAction } from "./tool-names";
import { WATCH_SOURCES, type WatchSource } from "./watch-events";
import type { WatchRules } from "./watch-pattern";

/** Per-call batch bound, independent of worker concurrency and group admission. */
export const MAX_TASKS_PER_SUBMISSION = 128;
/** #1371: matches the most unsettled tasks one execution can hold. */
export const MAX_STEER_TARGETS = MAX_UNSETTLED_TASKS_PER_EXECUTION;

/** What every request carries, whatever its action. */
interface RequestIdentity {
  /** The handles the caller named. A failure is scoped from these. */
  readonly executionId?: string;
  readonly taskId?: string;
  /** Correlates this call's durable commands: the caller's own id, else the call id. */
  readonly instructionId: string;
}

interface TaskSubmission {
  readonly tasks: BackgroundTaskDefinition[];
  /** #673: each task's chosen model, by index; present only when a task names one. */
  readonly models?: (string | undefined)[];
}

interface StartRequest extends RequestIdentity, TaskSubmission {
  readonly action: "start";
  readonly kind: BackgroundTaskKind;
  /** #25: explicit execution target; a blank one is absent. */
  readonly workspace?: string;
}

interface AddRequest extends RequestIdentity, TaskSubmission {
  readonly action: "add";
}

interface InspectRequest extends RequestIdentity {
  readonly action: "inspect";
  readonly taskId: string;
  readonly offset?: number;
  readonly lines?: number;
  readonly evidence?: SubtaskEvidenceSelector;
}

interface WatchRequest extends RequestIdentity {
  readonly action: "watch";
  readonly trigger: WatchTrigger;
}

/** At least one of a time checkpoint and event rules. */
export type WatchTrigger =
  | { readonly rules: WatchRules; readonly afterMs?: number }
  | { readonly rules?: undefined; readonly afterMs: number };

interface ContinueRequest extends RequestIdentity {
  readonly action: "continue";
  readonly instructions: string;
  readonly bundle?: ReattachmentBundle;
  /** #179: explicit same-worktree continuation without a verified checkpoint. */
  readonly inPlace: boolean;
}

interface SteerRequest extends RequestIdentity {
  readonly action: "steer";
  readonly instructions: string;
  /** #63: interrupt the active executor turn before delivery. */
  readonly interrupt?: boolean;
  /** #1371: several tasks of one named execution, or all of them; absent steers one task. */
  readonly group?: { readonly executionId: string; readonly taskIds: string[] | "all" };
}

interface InterruptRequest extends RequestIdentity {
  readonly action: "interrupt";
  readonly mode: "interrupt_as_failure" | "interrupt_with_merge";
}

interface ForceMergeRequest extends RequestIdentity {
  readonly action: "force_merge";
  readonly mergeAnyhow: boolean;
}

interface SessionRequest extends RequestIdentity {
  readonly action: "mark_clean" | "models";
}

export type ManagedRequest =
  | StartRequest
  | AddRequest
  | InspectRequest
  | WatchRequest
  | ContinueRequest
  | SteerRequest
  | InterruptRequest
  | ForceMergeRequest
  | SessionRequest;

const ALLOWED_KEYS: Record<ExecutionToolAction, ReadonlySet<string>> = {
  start: new Set(["kind", "tasks", "workspace"]),
  add: new Set(["executionId", "tasks"]),
  inspect: new Set(["executionId", "taskId", "offset", "lines", "evidence"]),
  watch: new Set(["executionId", "taskId", "after", "wake_on"]),
  continue: new Set(["executionId", "taskId", "bundle", "instructions", "instructionId", "inPlace"]),
  steer: new Set(["executionId", "taskId", "taskIds", "all", "instructions", "instructionId", "interrupt"]),
  interrupt: new Set(["executionId", "taskId", "interruptMode", "instructionId"]),
  force_merge: new Set(["executionId", "taskId", "mergeAnyhow", "instructionId"]),
  mark_clean: new Set(),
  models: new Set(),
};

/**
 * Validates one raw request, throwing the reason it is refused. Every known
 * field is checked for its own shape first, then for whether the action takes
 * it, then for what the action requires. That order decides which problem a
 * request with several is refused for.
 */
export function parseManagedRequest(action: ExecutionToolAction, value: unknown, toolCallId: string): ManagedRequest {
  if (!isRecord(value)) throw new Error("request must be an object");
  const fields = readFields(action, value);
  const allowed = ALLOWED_KEYS[action];
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`${key} is not valid for action ${action}`);
  const { executionId, taskId } = fields;
  const identity: RequestIdentity = { executionId, taskId, instructionId: fields.instructionId ?? toolCallId };
  const submission = (): TaskSubmission => {
    if (!fields.submission) throw new Error(`${action} requires tasks`);
    return fields.submission;
  };
  const instructions = (): string => {
    if (!fields.instructions) throw new Error(`${action} requires instructions`);
    return fields.instructions;
  };
  const requireHandle = (): void => {
    if (!executionId && !taskId) throw new Error(`${action} requires executionId or taskId`);
  };
  switch (action) {
    case "start":
      return {
        ...identity,
        action,
        ...submission(),
        kind: fields.kind ?? "execute",
        ...(fields.workspace === undefined ? {} : { workspace: fields.workspace }),
      };
    case "add":
      return { ...identity, action, ...submission() };
    case "inspect":
      if (!taskId) {
        throw new Error("inspect requires an explicit taskId; use a stable task handle returned by SubtasksStart/SubtasksAdd or shown in prior inspection results");
      }
      return { ...identity, action, taskId, offset: fields.offset, lines: fields.lines, evidence: fields.evidence };
    case "watch": {
      const { afterMs, watchRules: rules } = fields;
      const trigger: WatchTrigger | undefined = rules ? { rules, afterMs } : afterMs === undefined ? undefined : { afterMs };
      if ((!executionId && !taskId) || !trigger) throw new Error("watch requires executionId or taskId, and after or wake_on");
      return { ...identity, action, trigger };
    }
    case "continue":
      return { ...identity, action, instructions: instructions(), bundle: fields.bundle, inPlace: fields.inPlace === true };
    case "steer": {
      const steer: SteerRequest = { ...identity, action, instructions: instructions(), interrupt: fields.interrupt };
      requireHandle();
      const taskIds = fields.all ? "all" : fields.taskIds;
      if (!taskIds) return steer;
      if (taskId || (fields.all && fields.taskIds)) {
        throw new Error("taskId, taskIds, and all: true are mutually exclusive; choose one way to name the steering targets");
      }
      if (!executionId) throw new Error("taskIds and all: true require executionId");
      return { ...steer, group: { executionId, taskIds } };
    }
    case "interrupt":
      requireHandle();
      if (!fields.interruptMode) throw new Error("interrupt requires interruptMode");
      return { ...identity, action, mode: fields.interruptMode };
    case "force_merge":
      requireHandle();
      return { ...identity, action, mergeAnyhow: fields.mergeAnyhow === true };
    case "mark_clean":
    case "models":
      return { ...identity, action };
  }
}

/** Every known field, each checked for its own shape only. Never leaves this module. */
interface RequestFields {
  executionId?: string;
  taskId?: string;
  instructions?: string;
  instructionId?: string;
  offset?: number;
  lines?: number;
  afterMs?: number;
  watchRules?: WatchRules;
  kind?: BackgroundTaskKind;
  workspace?: string;
  bundle?: ReattachmentBundle;
  submission?: TaskSubmission;
  interruptMode?: InterruptRequest["mode"];
  mergeAnyhow?: boolean;
  interrupt?: boolean;
  taskIds?: string[];
  all?: boolean;
  inPlace?: boolean;
  evidence?: SubtaskEvidenceSelector;
}

function readFields(action: ExecutionToolAction, value: Record<string, any>): RequestFields {
  const fields: RequestFields = {
    executionId: optionalString(value.executionId, "executionId"),
    taskId: optionalString(value.taskId, "taskId"),
    instructions: optionalString(value.instructions, "instructions"),
    instructionId: optionalString(value.instructionId, "instructionId"),
    offset: optionalInteger(value.offset, "offset", 0, Number.MAX_SAFE_INTEGER),
    lines: optionalInteger(value.lines, "lines", 1, 500),
  };
  if (value.after !== undefined) {
    if (typeof value.after !== "string") throw new Error("after must be a duration string such as 30s, 15m, or 2h");
    const afterMs = parseDuration(value.after);
    if (afterMs === null || afterMs < 1_000 || afterMs > 7 * 24 * 60 * 60 * 1000) {
      throw new Error("after must be a duration from 1s through 168h");
    }
    fields.afterMs = afterMs;
  }
  if (action === "watch" && value.wake_on !== undefined) fields.watchRules = parseWatchRules(value.wake_on);
  if (value.kind !== undefined) {
    if (value.kind !== "execute" && value.kind !== "research" && value.kind !== "inplace") throw new Error("kind must be execute, research, or inplace");
    fields.kind = value.kind;
  }
  if (value.workspace !== undefined) {
    // #25: a blank target is the same as omitting it (parent session working directory).
    if (typeof value.workspace !== "string") throw new Error("workspace must be a string");
    const workspace = value.workspace.trim();
    if (workspace !== "") fields.workspace = workspace;
  }
  if (value.bundle !== undefined) fields.bundle = parseBundle(value.bundle);
  if (value.tasks !== undefined) {
    const tasks = parseTaskDefinitions(value.tasks);
    const models = (value.tasks as Array<Record<string, unknown>>)
      .map((task, index) => optionalString(task.model, `tasks[${index}].model`));
    fields.submission = { tasks, ...(models.some((model) => model !== undefined) ? { models } : {}) };
  }
  if (value.interruptMode !== undefined) {
    if (value.interruptMode !== "interrupt_as_failure" && value.interruptMode !== "interrupt_with_merge") throw new Error("invalid interruptMode");
    fields.interruptMode = value.interruptMode;
  }
  fields.mergeAnyhow = optionalBoolean(value.mergeAnyhow, "mergeAnyhow");
  fields.interrupt = optionalBoolean(value.interrupt, "interrupt");
  if (value.taskIds !== undefined) {
    if (!Array.isArray(value.taskIds) || value.taskIds.length < 1 || value.taskIds.length > MAX_STEER_TARGETS) {
      throw new Error(`taskIds must contain 1..${MAX_STEER_TARGETS} task handles`);
    }
    fields.taskIds = value.taskIds.map((taskId, index) => requiredString(taskId, `taskIds[${index}]`));
  }
  fields.all = optionalBoolean(value.all, "all");
  fields.inPlace = optionalBoolean(value.inPlace, "inPlace");
  if (value.evidence !== undefined) {
    fields.evidence = parseEvidenceSelector(value.evidence);
    if (fields.offset !== undefined || fields.lines !== undefined) {
      throw new Error("evidence navigation is mutually exclusive with offset/lines activity paging");
    }
  }
  return fields;
}

function parseWatchRules(value: unknown): WatchRules {
  if (!isRecord(value)) throw new Error("wake_on must be an object");
  for (const key of Object.keys(value)) {
    if (key !== "match" && key !== "sources") throw new Error(`wake_on.${key} is not valid`);
  }
  const rawPatterns = typeof value.match === "string" ? [value.match] : value.match;
  if (!Array.isArray(rawPatterns) || rawPatterns.length < 1 || rawPatterns.length > MAX_WAKE_PATTERNS) {
    throw new Error(`wake_on.match must contain 1..${MAX_WAKE_PATTERNS} patterns`);
  }
  const patterns: string[] = [];
  for (let index = 0; index < rawPatterns.length; index += 1) {
    const pattern = rawPatterns[index];
    if (typeof pattern !== "string" || !pattern.trim() || pattern.length > MAX_PATTERN_CHARS) {
      throw new Error(`wake_on.match[${index}] must be a non-empty string of at most ${MAX_PATTERN_CHARS} characters`);
    }
    patterns.push(pattern);
  }
  const rules: WatchRules = { match: patterns };
  if (value.sources !== undefined) {
    if (!Array.isArray(value.sources) || value.sources.length < 1 || value.sources.length > WATCH_SOURCES.length) {
      throw new Error(`wake_on.sources must contain 1..${WATCH_SOURCES.length} source(s)`);
    }
    const sources: WatchSource[] = [];
    const seen = new Set<WatchSource>();
    for (let index = 0; index < value.sources.length; index += 1) {
      const source = value.sources[index];
      if (source !== "tool_call" && source !== "tool_result" && source !== "message") {
        throw new Error("wake_on.sources entries must be tool_call, tool_result, or message");
      }
      if (seen.has(source)) throw new Error("wake_on.sources entries must be unique");
      seen.add(source);
      sources.push(source);
    }
    rules.sources = sources;
  }
  return rules;
}

function parseEvidenceSelector(value: unknown): SubtaskEvidenceSelector {
  if (!isRecord(value)) throw new Error("evidence must be an object");
  const allowed = new Set(["find", "index", "limit", "cursor", "callId", "filter", "entryId", "chunkIndex"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`evidence.${key} is not a valid evidence navigation field`);
  }
  const selector: SubtaskEvidenceSelector = {};
  for (const name of ["find", "cursor", "callId", "entryId"] as const) {
    const fieldValue = value[name];
    if (fieldValue === undefined) continue;
    if (typeof fieldValue !== "string" || fieldValue.length === 0) throw new Error(`evidence.${name} must be a non-empty string`);
    selector[name] = fieldValue;
  }
  if (value.filter !== undefined) {
    if (!EVIDENCE_FILTERS.includes(value.filter)) throw new Error(`evidence.filter must be one of: ${EVIDENCE_FILTERS.join(", ")}`);
    selector.filter = value.filter;
  }
  if (value.index !== undefined) selector.index = requiredInteger(value.index, "evidence.index", 0, Number.MAX_SAFE_INTEGER);
  if (value.limit !== undefined) selector.limit = requiredInteger(value.limit, "evidence.limit", 1, EVIDENCE_LIMIT_MAX);
  if (value.chunkIndex !== undefined) selector.chunkIndex = requiredInteger(value.chunkIndex, "evidence.chunkIndex", 0, Number.MAX_SAFE_INTEGER);
  const exclusiveModes = [selector.find, selector.cursor, selector.callId].filter((field) => field !== undefined).length;
  if (selector.entryId && exclusiveModes > 0) throw new Error("evidence.entryId cannot be combined with find/cursor/callId");
  if (exclusiveModes > 1) throw new Error("evidence.find, evidence.cursor, and evidence.callId are mutually exclusive");
  return selector;
}

/** Validates submitted task definitions; also the last check of the staged /subtask-add form. */
export function parseTaskDefinitions(value: unknown): BackgroundTaskDefinition[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_TASKS_PER_SUBMISSION) {
    throw new Error(`tasks must contain 1..${MAX_TASKS_PER_SUBMISSION} items`);
  }
  return value.map((candidate, index) => {
    if (!isRecord(candidate)) throw new Error(`tasks[${index}] must be an object`);
    for (const key of Object.keys(candidate)) {
      if (!["title", "instructions", "acceptanceCriteria", "relevantContext", "model"].includes(key)) {
        throw new Error(`unsupported tasks[${index}] key ${key}`);
      }
    }
    const title = requiredString(candidate.title, `tasks[${index}].title`);
    const instructions = requiredString(candidate.instructions, `tasks[${index}].instructions`);
    if (!Array.isArray(candidate.acceptanceCriteria) || candidate.acceptanceCriteria.length === 0) throw new Error(`tasks[${index}].acceptanceCriteria is required`);
    const acceptanceCriteria = candidate.acceptanceCriteria.map((entry, criterion) => requiredString(entry, `tasks[${index}].acceptanceCriteria[${criterion}]`));
    const relevantContext = optionalString(candidate.relevantContext, `tasks[${index}].relevantContext`);
    return { title, instructions, acceptanceCriteria, relevantContext };
  });
}

function parseBundle(value: unknown): ReattachmentBundle {
  if (!isRecord(value) || value.version !== 1) throw new Error("bundle must be a version 1 reattachment bundle");
  return {
    version: 1,
    operationId: requiredString(value.operationId, "bundle.operationId"),
    waveId: requiredString(value.waveId, "bundle.waveId"),
    taskId: requiredString(value.taskId, "bundle.taskId"),
    waveRoot: requiredString(value.waveRoot, "bundle.waveRoot"),
    expectedRevision: requiredInteger(value.expectedRevision, "bundle.expectedRevision", 0, Number.MAX_SAFE_INTEGER),
  };
}

function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requiredString(value, field);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be a non-empty string`);
  return value.trim();
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") throw new Error(`${field} must be boolean`);
  return value;
}

function optionalInteger(value: unknown, field: string, min: number, max: number): number | undefined {
  return value === undefined ? undefined : requiredInteger(value, field, min, max);
}

function requiredInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${field} must be an integer between ${min} and ${max}`);
  return value;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
