/**
 * Collapsed (default) result card for the Subtasks* tool family (#93,
 * canonical examples 6–14).
 *
 * A presentation-only callback with Pi's native `renderResult` signature
 * `(value, options, theme, context?)`. It is the collapsed half of the shared
 * `expandableResult(collapsedRenderer, expandedRenderer?)` wiring from #57:
 * the parent registration combines it as
 *
 *   renderResult: expandableResult(renderSubtaskResultCollapsed, renderSubtaskResultExpanded),
 *
 * so the native `options.expanded` flag selects the expanded detail view and
 * this callback owns every non-expanded state (pending, completed, error).
 * The expand/collapse key hint is added centrally by the shared wrapper: this
 * module emits headers and bodies only and never renders its own
 * `(ctrl+o …)` hint.
 *
 * The native `context.args` carries the actual recorded tool-call request
 * fields; the card derives its concise header and body from those request
 * fields plus the already-returned result details. Model-submitted content is
 * not re-redacted beyond bounded single-line display clipping, with one
 * #56-established exception: free-text evidence selectors (find queries,
 * call/entry ids) are shown through the same sensitive-text redaction the
 * call cards use, so a secret-shaped selector never reaches the card. The
 * expanded view shows every such field exactly as submitted.
 *
 * #661: a call this gate refused before execution never reached the tool, so its
 * result carries none of the tool's own data. The row decoration hands this
 * family the recorded, call-bound refusal provenance
 * (`readToolProtectionRefusal`), and the card then names the refused tool and
 * shows a bounded view of the recorded submitted request instead of an
 * empty-diagnostic line. Nothing is inferred beyond the recorded arguments, every
 * submitted string is display-encoded with the shared `visibleTerminalText` before
 * it is clipped (the host does not sanitize a custom component's rows) — except a
 * free-text submitted selector (taskId), which first passes this family's existing
 * sensitive-selector redaction — and the card still claims no execution, and no
 * other error keeps this branch.
 */
import { isActiveTaskState, type BackgroundTaskState } from "./task-state";
import { requestedModelStatus } from "./model-selection";
import { formatSteerOutcomeCounts, steerOutcomeCounts } from "./steer-outcomes";
import { recordedFinalRuntime } from "./subtask-notifications";
import { readToolProtectionRefusal } from "../tool-protection/display";
import { visibleTerminalText } from "../tool-result-text";
import { wrapAtWordBoundaries } from "../tool-result-wrap";
import { redactSensitiveText } from "../redaction";
import {
  streamFailureCollapsedLines,
  streamFailureHeadline,
  streamFailureReportFor,
  type StreamFailureLine,
  type StreamFailureReport,
} from "../stream-failure-report";

/** Theme contract shared with the family's expanded renderer. Structurally
 * identical to #57's `ToolResultTheme`. */
export interface SubtaskCollapsedRendererTheme {
  bold(text: string): string;
  fg(color: string, text: string): string;
}

/** Native renderResult context subset: the actual recorded tool-call args,
 *  plus the #84 host render state (`isError`, `executionStarted`,
 *  `toolCallId`) used to report model-stream failures honestly. */
export interface SubtaskCollapsedRendererContext {
  readonly args?: unknown;
  readonly isError?: unknown;
  readonly executionStarted?: unknown;
  readonly toolCallId?: unknown;
  readonly [key: string]: unknown;
}

/**
 * Native renderResult callback signature, directly compatible with #57's
 * `ToolResultRenderer` delegate contract (optional native context).
 */
export type SubtaskCollapsedResultRenderer = (
  value: unknown,
  options: { expanded?: boolean; isPartial?: boolean },
  theme: SubtaskCollapsedRendererTheme,
  context?: SubtaskCollapsedRendererContext,
) => unknown;

/** Tool names by operation action; kept in step with EXECUTION_TOOL_NAMES in
 * src/execution/tool.ts (imported there, not here, so the parent can wire this
 * module into tool.ts without a module cycle). */
const ACTION_TOOL_NAMES: Record<string, string> = {
  start: "SubtasksStart",
  add: "SubtasksAdd",
  inspect: "SubtasksInspect",
  watch: "SubtasksWatch",
  continue: "SubtasksContinue",
  steer: "SubtasksSteer",
  interrupt: "SubtasksInterrupt",
  force_merge: "SubtasksForceMerge",
  mark_clean: "SubtasksMarkClean",
  models: "SubtasksModels",
};

/** Compact collapsed card: at most a handful of concise rows. */
const MAX_CARD_LINES = 12;

/** Bounded inline task rendering for Start/Add cards (#56 disclosure bound). */
const MAX_INLINE_TASKS = 8;

interface CardSegment {
  text: string;
  color?: string;
  bold?: boolean;
}

interface CardLine {
  /** Pre-joined plain segments for single-style lines. */
  text?: string;
  color?: string;
  bold?: boolean;
  /** Multi-style line (headers: bold tool title + accent summary). */
  parts?: CardSegment[];
  /**
   * #823: wrap `text` across up to this many rows at render width instead of
   * clipping it to one row (the last row is clipped with an ellipsis).
   */
  wrapRows?: number;
}

/** #823: row budget for a call-local durability warning on the compact card. */
const MAX_DURABILITY_WARNING_ROWS = 6;

/**
 * The collapsed renderer callback for the Subtasks* family, wired as
 * `expandableResult`'s collapsed renderer in src/execution/tool.ts; the
 * expanded callback selects on the native `expanded` flag.
 */
export const renderSubtaskResultCollapsed: SubtaskCollapsedResultRenderer = (value, options, theme, context) => {
  const record = isRecord(value) ? value : undefined;
  const details = record && isRecord(record.details) ? record.details : undefined;
  // #84: the host strips `isError` from the renderer's result object and
  // reports it as render context instead; the recorded flag is kept as a
  // legacy fallback for pre-context hosts and restored records.
  const isError = record?.isError === true || contextIsError(context);
  const summary = summaryText(record);
  const args = argsOf(context);

  if (isRecord(options) && options.isPartial === true) {
    return cardComponent([{ text: `${operationLabel(details)} …`, color: "warning" }], theme);
  }

  // #84: a model-stream failure that aborted this call before dispatch.
  // Returns undefined for actual tool errors (host executionStarted) and real
  // envelopes, which fall through to the established error rendering below.
  const streamFailure = streamFailureReportFor(record, context);
  if (streamFailure) {
    return cardComponent(streamFailureCardLines(streamFailure), theme);
  }

  const action = details && typeof details.action === "string" ? details.action : undefined;
  const toolName = action ? ACTION_TOOL_NAMES[action] ?? action : operationLabel(details);

  // #1371: a multi-task steer names every task's own outcome, also when none took it.
  if (action === "steer" && isRecord(details?.multiSteer)) {
    return cardComponent(withDurabilityWarning(multiSteerCard(details, details.multiSteer, args, isError), details), theme);
  }

  if (isError) {
    // #661: this gate refused the call before the tool was entered, so there is
    // no diagnostic, execution, or task data of the tool's to show. Render the
    // recorded submitted request instead of an empty-diagnostic line; the
    // expanded view carries the complete text. Every other error keeps the
    // diagnostic card exactly as it was.
    const refusal = readToolProtectionRefusal(context);
    if (refusal !== undefined) {
      return cardComponent(refusedCallCardLines(refusal.toolName, args), theme);
    }
    return cardComponent([
      ...headerLines(toolName, "failed"),
      ...bodyLines([`diagnostic: ${stringOr(details?.diagnostic, "(no diagnostic returned)")}`], "error", 2),
      ...(action === "interrupt" || action === "force_merge" ? runtimeLines(failedTask(details)) : []),
    ], theme);
  }

  if (!details) {
    return cardComponent([{ text: summaryText(record), color: isError ? "error" : undefined }], theme);
  }

  if (action === "models") {
    const [first = "", ...rest] = summary.split("\n");
    return cardComponent([...headerLines(toolName, details.enabled === true ? "current choices" : "off"), ...bodyLines(
      details.enabled === true ? rest.filter((line) => line.startsWith("- ") || line.startsWith("Session workers")) : [first],
      undefined, 1,
    )], theme);
  }

  const lines = renderByAction(action, details, args);
  if (lines) return cardComponent(withDurabilityWarning(lines, details), theme);

  // A returned details record we do not recognize: show the returned summary
  // only — nothing invented.
  return cardComponent([{ text: summary, color: undefined }], theme);
};

function renderByAction(action: string | undefined, details: Record<string, any>, args: Record<string, any> | undefined): CardLine[] | undefined {
  if (action === "start" || action === "add") return startAddCard(details, args);
  if (action === "inspect") return inspectCard(details, args);
  if (action === "watch") return watchCard(details, args);
  if (action === "continue" || action === "steer") return instructionCard(action, details, args);
  if (action === "interrupt") return interruptCard(details, args);
  if (action === "force_merge") return forceMergeCard(details, args);
  // SubtasksMarkClean returns { cleared, paths } with no action tag.
  if (typeof details.cleared === "boolean" && Array.isArray(details.paths)) return markCleanCard(details);
  // Restored or legacy envelopes may omit the action tag: a task inventory
  // still renders as the inspect card rather than dropping to summary-only text.
  if (Array.isArray(details.tasks)) return inspectCard(details, args);
  return undefined;
}

// ---------------------------------------------------------------------------
// SubtasksStart / SubtasksAdd
// ---------------------------------------------------------------------------

/**
 * #93: the Start/Add card is the original dispatch-lifecycle card. The
 * renderer-only `details.dispatchView` projection (attached by the parent's
 * dispatch lifecycle preparation from the controller's authoritative in-memory
 * records) wins over the returned snapshot: when an actual dispatch event has
 * arrived, the same retained result re-renders with the live task state and
 * the transport-boundary dispatch provenance. Nothing is fetched here — the
 * projection arrives with the render.
 */
function startAddCard(details: Record<string, any>, args: Record<string, any> | undefined): CardLine[] {
  const allTasks = Array.isArray(details.tasks) ? details.tasks.filter(isRecord) : [];
  // #93: an Add result carries the WHOLE execution inventory plus the exact
  // task ids this call created; the card identifies its own tasks by those
  // ids (never by title or instruction matching), so a group with eight older
  // tasks cannot push the newly added one out of the bounded preview.
  const addedIds = Array.isArray(details.addedTaskIds)
    ? details.addedTaskIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : undefined;
  const tasks = details.action === "add" && addedIds && addedIds.length > 0
    ? allTasks.filter((task) => addedIds.includes(task.taskId))
    : allTasks;
  const kind = details.kind === "research" ? "research" : details.kind === "inplace" ? "in-place" : "execution";
  const dispatchView = isRecord(details.dispatchView) ? details.dispatchView : undefined;
  // The target checkout, never the execution's temporary record-storage
  // directory (details.root): the live projection carries the resolved target,
  // and details.cwd is the persisted selected target for restored envelopes.
  const target = stringOr(dispatchView?.targetWorkspace, stringOr(details.cwd, stringOr(args?.workspace, "")));
  const lines: CardLine[] = [];
  if (details.action === "add") {
    // The number of ADDED tasks comes from the exact assigned ids when the
    // result carries them, else from the actual recorded request.
    const addedCount = addedIds && addedIds.length > 0
      ? addedIds.length
      : Array.isArray(args?.tasks) ? args.tasks.length : tasks.length;
    lines.push(...headerLines("SubtasksAdd", `${stringOr(details.executionId, "?")} · ${addedCount} task(s) added`));
  } else {
    lines.push(...headerLines("SubtasksStart", `${tasks.length} ${kind} task(s) · ${aggregateStateWord(tasks, dispatchView)}`));
  }
  if (target) lines.push(...bodyLines([`Target: ${target}`], undefined, 1));
  // Bounded inline rendering with explicit disclosure (#56): the collapsed
  // card stays concise even for a full batch of tasks.
  const shown = tasks.slice(0, MAX_INLINE_TASKS);
  for (const task of shown) {
    const live = dispatchViewEntry(dispatchView, task.taskId);
    lines.push(...bodyLines([taskLine(task, live)], undefined, 1));
    lines.push(...chosenModelLines(task, live));
    // #93 dispatch provenance, driven by actual dispatch events: only data
    // captured at the transport boundary is shown; a task without a record
    // says "not yet sent" and nothing is fabricated. A settled task absent
    // from the live projection keeps its static snapshot untouched.
    const dispatch = dispatchRecordOf(live, task);
    if (dispatch) {
      const initial = initialDispatchRecordOf(live, task);
      const redispatched = Boolean(
        initial
        && typeof initial.sentPrompt === "string"
        && typeof dispatch.sentPrompt === "string"
        && initial.sentPrompt !== dispatch.sentPrompt,
      );
      const base = typeof dispatch.baseCommit === "string" ? dispatch.baseCommit.slice(0, 12) : "";
      lines.push(...bodyLines([
        dispatch.inPlace === true
          ? `dispatch: prompt delivered to transport · in-place workspace ${stringOr(dispatch.worktreeRoot, "(unrecorded)")} (no captured base commit) · turn ${typeof dispatch.executorTurn === "number" ? dispatch.executorTurn : "?"}`
          : `dispatch: prompt delivered to transport · worker worktree ${stringOr(dispatch.worktreeRoot, "(unrecorded)")}`
            + ` · captured base ${base || "(unrecorded)"} · turn ${typeof dispatch.executorTurn === "number" ? dispatch.executorTurn : "?"}`
        + (redispatched ? " · re-dispatched after recovery (latest actual dispatch shown)" : ""),
      ], undefined, 2));
    } else if ((live?.state ?? task.state) === "queued") {
      // Only a task that is effectively still queued can honestly say its
      // prompt was not sent: it has not dispatched yet.
      lines.push(...bodyLines(["dispatch: not yet sent (no prompt, worktree, or captured base available yet)"], "dim", 2));
    } else {
      // Past queued without a persisted capture (e.g. restored historical
      // tasks): acknowledge missing provenance instead of claiming
      // non-delivery — the live projection establishes current state, not
      // whether historical delivery occurred.
      lines.push(...bodyLines(["dispatch: no capture available in this record; delivery status is unrecorded"], "dim", 2));
    }
  }
  // Finding 15 (review pass 2): compact rendering is explicitly bounded, so it
  // must disclose what it omits — both unrendered inline tasks and archive-only
  // settled history.
  if (tasks.length > shown.length) {
    lines.push(...bodyLines([`… ${tasks.length - shown.length} additional inline task(s) omitted from this compact rendering.`], "dim", 1));
  }
  const archivedCount = typeof details.archivedCount === "number" ? details.archivedCount : 0;
  if (archivedCount > 0) {
    lines.push(...bodyLines([`… ${archivedCount} earlier settled task(s) are archived; inspect by taskId for exact history.`], "dim", 1));
  }
  return lines;
}

/** Merged per-task state word: the live projection wins when present (it is
 * the authoritative current record), otherwise the returned snapshot stands on
 * its own. Queued states keep the dispatch-detail nuance. */
function taskStateWord(live: Record<string, any> | undefined, task: Record<string, any>): string {
  const queuedState = (dispatchState: unknown) => dispatchState === "assigned_starting"
    ? "queued (executor assigned/startup)"
    : "queued (executor capacity wait)";
  if (live && typeof live.state === "string") {
    return live.state === "queued" ? queuedState(live.dispatchState) : live.state;
  }
  if (task.state === "queued") return queuedState(task.dispatchState);
  return stringOr(task.state, "unknown");
}

/** Aggregate state word for the header: first active task's merged state, else
 * the first task's; the live projection wins per task. */
function aggregateStateWord(tasks: Array<Record<string, any>>, dispatchView?: Record<string, any>): string {
  const states = tasks.map((task) => {
    const live = dispatchViewEntry(dispatchView, task.taskId);
    return (live && typeof live.state === "string" ? live.state : task.state) as unknown;
  });
  // isActiveTaskState is a Set lookup: unknown strings simply report inactive.
  const activeIndex = states.findIndex((state) => typeof state === "string" && isActiveTaskState(state as BackgroundTaskState));
  if (activeIndex >= 0) return stringOr(states[activeIndex], "active");
  if (states.length > 0) return stringOr(states[0], "settled");
  return "no tasks";
}

/** One task's entry in the renderer-only dispatch projection, by exact task
 * identity — concurrent Start/Add rows for different executions never share a
 * row-local state key, and a projection entry always belongs to its own task. */
function dispatchViewEntry(view: Record<string, any> | undefined, taskId: unknown): Record<string, any> | undefined {
  if (!view || !Array.isArray(view.tasks)) return undefined;
  const entry = view.tasks.find((candidate) => isRecord(candidate) && candidate.taskId === taskId);
  return isRecord(entry) ? entry : undefined;
}

/** The actual dispatch record for one task: the live projection wins, then the
 * returned record's own snapshot. Absent means not yet sent — never inferred. */
function dispatchRecordOf(live: Record<string, any> | undefined, task: Record<string, any>): Record<string, any> | undefined {
  if (live && isRecord(live.dispatch)) return live.dispatch;
  return isRecord(task.dispatch) ? task.dispatch : undefined;
}

/** The FIRST actual dispatch record for one task (kept immutable across
 * recovery re-dispatches), same precedence as {@link dispatchRecordOf}. */
function initialDispatchRecordOf(live: Record<string, any> | undefined, task: Record<string, any>): Record<string, any> | undefined {
  if (live && isRecord(live.initialDispatch)) return live.initialDispatch;
  return isRecord(task.initialDispatch) ? task.initialDispatch : undefined;
}

// ---------------------------------------------------------------------------
// SubtasksInspect
// ---------------------------------------------------------------------------

function inspectCard(details: Record<string, any>, args: Record<string, any> | undefined): CardLine[] {
  const evidence = isRecord(details.evidence) ? details.evidence : undefined;
  const taskId = stringOr(args?.taskId, "?");
  if (evidence) {
    const lines: CardLine[] = headerLines("SubtasksInspect", `task ${taskId} · ${evidenceModeSummary(args, evidence)}`);
    lines.push(...evidenceOutcomeLines(evidence));
    return lines.slice(0, MAX_CARD_LINES);
  }
  const mode = args && (args.offset !== undefined || args.lines !== undefined)
    ? `activity offset=${typeof args.offset === "number" ? args.offset : 0}`
    : "status";
  const lines = headerLines("SubtasksInspect", `task ${taskId} · ${mode}`);
  const tasks = Array.isArray(details.tasks) ? details.tasks.filter(isRecord) : [];
  // With an explicit taskId the card names that one task; without it the card
  // shows the bounded group inventory with the same disclosure rules as the
  // Start/Add cards.
  const selected = typeof args?.taskId === "string" && args.taskId !== ""
    ? tasks.find((task) => task.taskId === args.taskId)
    : undefined;
  if (selected) {
    lines.push(...bodyLines([taskLine(selected)], undefined, 1), ...chosenModelLines(selected));
  } else {
    const shown = tasks.slice(0, MAX_INLINE_TASKS);
    for (const task of shown) {
      lines.push(...bodyLines([taskLine(task)], undefined, 1), ...chosenModelLines(task));
    }
    if (tasks.length > shown.length) {
      lines.push(...bodyLines([`… ${tasks.length - shown.length} additional inline task(s) omitted from this compact rendering.`], "dim", 1));
    }
  }
  // Bounded rendering discloses archive-only settled history (#56).
  const archivedCount = typeof details.archivedCount === "number" ? details.archivedCount : 0;
  if (archivedCount > 0) {
    lines.push(...bodyLines([`… ${archivedCount} earlier settled task(s) are archived; inspect by taskId for exact history.`], "dim", 1));
  }
  return lines;
}

/** One bounded task line: taskId · state · submitted title, plus a clipped
 * durable summary when one is recorded. The same field order as the Start/Add
 * card lines, so a row reads identically in both places. */
function taskLine(task: Record<string, any>, live?: Record<string, any>): string {
  const definition = isRecord(task.definition) ? task.definition : undefined;
  const title = stringOr(definition?.title, "(untitled)");
  return `${stringOr(task.taskId, "(unrecorded handle)")} · ${taskStateWord(live, task)} · ${clipLine(title, 96)}`
    + (typeof task.summary === "string" && task.summary.trim() ? ` · ${clipLine(task.summary, 96)}` : "");
}

/** #673: the model a task was started on by choice, and its current one if it moved. */
function chosenModelLines(task: Record<string, any>, live?: Record<string, any>): CardLine[] {
  const status = requestedModelStatus({ ...task, state: live?.state ?? task.state });
  return status === undefined ? [] : bodyLines([`model: ${status}`], "dim", 2);
}

/** #56: bounded, redacted display of one free-text evidence selector. Opaque
 * tokens (cursors, long ids) are clipped so a card never dumps them; the same
 * treatment the call cards use. */
function safeSelector(value: string, maxChars = 48): string {
  const redacted = redactSensitiveText(value).replace(/\s+/g, " ").trim();
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, Math.max(1, maxChars - 1))}…`;
}

const PROVENANCE_SHORT: Record<string, (count: number) => string> = {
  executor_observed: () => "observed",
  worker_claim: (count) => count === 1 ? "claim" : "claims",
  reviewer_verdict: (count) => count === 1 ? "review verdict" : "review verdicts",
};

/** Compact provenance/truncation mix for a set of returned entries. Provenance
 * is shown only when the read mixes kinds, so a uniform read stays undisturbed
 * while observed-versus-claimed versus reviewer evidence never blurs together.
 */
function entryMixSuffix(entries: Array<Record<string, any>>): string {
  const provenance = new Map<string, number>();
  let truncated = 0;
  for (const entry of entries) {
    if (typeof entry.provenance === "string") provenance.set(entry.provenance, (provenance.get(entry.provenance) ?? 0) + 1);
    if (entry.truncatedContent === true) truncated += 1;
  }
  const parts: string[] = [];
  if (provenance.size > 1) {
    parts.push([...provenance.entries()].map(([name, count]) => `${count} ${PROVENANCE_SHORT[name]?.(count) ?? name}`).join(", "));
  }
  if (truncated > 0) parts.push(`${truncated} truncated at retention`);
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}

/** #56: mode-specific collapsed outcome rows for one evidence read. Reports the
 * returned range/count or match total, available continuations, and important
 * empty/unavailable/truncated outcomes — never raw content, cursor tokens, or
 * private reasoning. */
function evidenceOutcomeLines(evidence: Record<string, any>): CardLine[] {
  const mode = stringOr(evidence.mode, "");
  const entries = Array.isArray(evidence.entries) ? evidence.entries.filter(isRecord) : [];
  const lines: CardLine[] = [];
  switch (mode) {
    case "find": {
      const summary = isRecord(evidence.matchSummary) ? evidence.matchSummary : undefined;
      const query = typeof summary?.query === "string" ? safeSelector(summary.query) : "";
      const total = typeof summary?.totalMatches === "number" ? summary.totalMatches : 0;
      if (total === 0) {
        lines.push(...bodyLines([`no matches for "${query}"`], "warning", 1));
      } else {
        const shown = Array.isArray(evidence.matches) ? evidence.matches.length : 0;
        const parts: NonNullable<CardLine["parts"]> = [{ text: ` ${total} match${total === 1 ? "" : "es"} for "${query}"`, color: "success" }];
        if (summary?.matchesTruncated === true || shown < total) {
          parts.push({ text: ` (${shown} shown)`, color: "dim" });
        }
        lines.push({ parts });
      }
      break;
    }
    case "range": {
      if (entries.length === 0) {
        lines.push(...bodyLines(["no entries in this read"], "warning", 1));
      } else {
        const first = entries[0];
        const last = entries[entries.length - 1];
        const from = typeof first?.index === "number" ? first.index : 0;
        const to = typeof last?.index === "number" ? last.index : from;
        // A cursor is issued only for unfiltered range reads, so its presence
        // identifies the sequence total as the read's own base length.
        const snapshot = isRecord(evidence.snapshot) ? evidence.snapshot : undefined;
        const total = typeof evidence.cursor === "string" && typeof snapshot?.totalEntries === "number"
          ? ` of ${snapshot.totalEntries}`
          : "";
        const parts: NonNullable<CardLine["parts"]> = [{ text: ` entries ${from}–${to}${total}`, color: "success" }];
        const mix = entryMixSuffix(entries);
        if (mix) parts.push({ text: mix, color: "dim" });
        lines.push({ parts });
      }
      const continuation: string[] = [];
      if (typeof evidence.nextIndex === "number") continuation.push(`next page at index=${evidence.nextIndex}`);
      if (typeof evidence.cursor === "string") continuation.push("incremental cursor available");
      if (continuation.length > 0) lines.push(...bodyLines([continuation.join(" · ")], "dim", 1));
      break;
    }
    case "cursor": {
      if (entries.length > 0) {
        const parts: NonNullable<CardLine["parts"]> = [{ text: ` ${entries.length} newer entr${entries.length === 1 ? "y" : "ies"}`, color: "success" }];
        const mix = entryMixSuffix(entries);
        if (mix) parts.push({ text: mix, color: "dim" });
        lines.push({ parts });
      } else {
        lines.push(...bodyLines(["no newer entries"], "warning", 1));
      }
      if (typeof evidence.cursor === "string") lines.push(...bodyLines(["updated cursor issued for the next continuation"], "dim", 1));
      break;
    }
    case "call": {
      const pair = isRecord(evidence.callPair) ? evidence.callPair : undefined;
      const callId = typeof pair?.call?.callId === "string" ? pair.call.callId
        : typeof pair?.result?.callId === "string" ? pair.result.callId
          : "";
      const label = callId ? `call ${safeSelector(callId)}` : "call";
      if (pair?.status === "returned") {
        lines.push(...bodyLines([`${label} · result returned`], "success", 1));
      } else if (isRecord(pair?.result)) {
        // readCall reports an observed source-scoped result without a validated
        // pair as in_flight: the result record exists, only the pairing is
        // unresolved — never claim it was absent.
        lines.push(...bodyLines([`${label} · result observed, pairing unresolved`], "warning", 1));
      } else {
        lines.push(...bodyLines([`${label} · in flight, result not observed yet`], "warning", 1));
      }
      break;
    }
    case "entry": {
      const deep = isRecord(evidence.deepContent) ? evidence.deepContent : undefined;
      const entryId = typeof deep?.entryId === "string" ? safeSelector(deep.entryId) : "";
      const chunkIndex = typeof deep?.chunkIndex === "number" ? deep.chunkIndex : 0;
      const chars = typeof deep?.content === "string" ? deep.content.length : 0;
      lines.push(...bodyLines([`entry ${entryId} · chunk ${chunkIndex} · ${chars} char${chars === 1 ? "" : "s"}`], "success", 1));
      if (deep?.hasMore === true && typeof deep?.nextChunk === "number") {
        lines.push(...bodyLines([`more chunks (next: ${deep.nextChunk})`], "dim", 1));
      }
      if (deep?.truncatedContent === true) {
        lines.push(...bodyLines(["source record truncated at retention cap"], "warning", 1));
      } else if (typeof deep?.note === "string" && deep.note.trim() !== "") {
        lines.push(...bodyLines([clipLine(deep.note, 120)], "warning", 1));
      }
      break;
    }
    default:
      lines.push(...bodyLines([mode ? `evidence read (${mode})` : "evidence read"], "success", 1));
  }
  const snapshot = isRecord(evidence.snapshot) ? evidence.snapshot : undefined;
  const capability = isRecord(snapshot?.capability) ? snapshot.capability : undefined;
  if (capability?.toolEvidence === "unavailable") {
    lines.push(...bodyLines([`tool evidence unavailable: ${safeSelector(String(capability.reason ?? "no tool records"))}`], "warning", 1));
  } else if (Array.isArray(snapshot?.unavailable) && snapshot.unavailable.length > 0) {
    const notes = snapshot.unavailable;
    const reasons = [...new Set(notes.filter(isRecord).map((item) => (typeof item.reason === "string" ? item.reason : "unknown")))];
    lines.push(...bodyLines([`${notes.length} unavailable source note(s): ${reasons.slice(0, 3).join(", ")}${reasons.length > 3 ? ` +${reasons.length - 3} more` : ""}`], "dim", 1));
  }
  return lines;
}

function evidenceModeSummary(args: Record<string, any> | undefined, evidence: Record<string, any>): string {
  const selector = args && isRecord(args.evidence) ? args.evidence : undefined;
  const mode = stringOr(evidence.mode, "");
  if (selector && typeof selector.find === "string" && selector.find) return `find "${clipLine(selector.find, 48)}"`;
  if (selector && typeof selector.callId === "string" && selector.callId) return `call ${clipLine(selector.callId, 24)}`;
  if (selector && typeof selector.entryId === "string" && selector.entryId) return `entry ${clipLine(selector.entryId, 24)}`;
  if (selector && typeof selector.cursor === "string" && selector.cursor) return "cursor continuation";
  return mode;
}

// ---------------------------------------------------------------------------
// SubtasksWatch
// ---------------------------------------------------------------------------

function watchCard(details: Record<string, any>, args: Record<string, any> | undefined): CardLine[] {
  const afterMs = typeof details.afterMs === "number" && Number.isFinite(details.afterMs) && details.afterMs > 0 ? details.afterMs : undefined;
  const lines = headerLines("SubtasksWatch", `${stringOr(details.executionId, "?")} · checkpoint armed`);
  const requested: string[] = [];
  if (typeof details.taskId === "string") lines.push(...bodyLines([`Task ${details.taskId} only`], undefined, 1));
  if (afterMs !== undefined) {
    requested.push(`After ${durationWords(afterMs)}${typeof args?.after === "string" ? ` (requested as "${args.after}")` : ""}`);
  }
  const wakeRules = collapsedWatchRules(args);
  if (wakeRules) requested.push(wakeRules);
  if (requested.length === 0) requested.push("Checkpoint trigger not established by this record");
  lines.push(...bodyLines(requested, undefined, 1));
  return lines;
}

/** Compact, display-encoded view of the submitted live-event rules. The
 * subscription intentionally does not carry raw patterns; the recorded call
 * arguments are the source for this presentation. */
function collapsedWatchRules(args: Record<string, any> | undefined): string | undefined {
  const wake = isRecord(args?.wake_on) ? args.wake_on : undefined;
  if (!wake) return undefined;
  const rawMatch = wake.match;
  const patterns = typeof rawMatch === "string" ? [rawMatch] : Array.isArray(rawMatch) ? rawMatch : [];
  const shown = patterns.slice(0, 3).map((pattern) => typeof pattern === "string"
    ? clipLine(displayRefusalText(pattern), 64)
    : "(unreadable)");
  const omitted = patterns.length - shown.length;
  const match = shown.length > 0
    ? `${shown.join(", ")}${omitted > 0 ? ` … ${omitted} more` : ""}`
    : "(unreadable)";
  const sources = Array.isArray(wake.sources)
    ? wake.sources.filter((source): source is string => typeof source === "string").join(", ")
    : "all (tool_call, tool_result, message)";
  return `Wake rules: match ${match} · sources ${sources || "(unreadable)"}`;
}

// ---------------------------------------------------------------------------
// SubtasksSteer / SubtasksContinue
// ---------------------------------------------------------------------------

function instructionCard(action: "continue" | "steer", details: Record<string, any>, args: Record<string, any> | undefined): CardLine[] {
  const tasks = Array.isArray(details.tasks) ? details.tasks.filter(isRecord) : [];
  const requested = typeof args?.taskId === "string" ? args.taskId : undefined;
  const task = (requested ? tasks.find((candidate) => candidate.taskId === requested) : undefined) ?? tasks[0];
  const command = matchingCommand(details, args);
  const status = stringOr(command?.status, "unknown");
  const word = action === "continue"
    ? (status === "failed" ? "continuation failed" : status === "queued" ? "continuation queued" : "continuation accepted")
    : (status === "failed" ? "failed" : status === "queued" ? "queued" : status === "delivered" ? "delivered" : status === "acknowledged" ? "acknowledged" : status);
  const lines = headerLines(action === "continue" ? "SubtasksContinue" : "SubtasksSteer", `${stringOr(task?.taskId ?? args?.taskId, "?")} · ${word}`);
  const instruction = firstNonEmpty([
    typeof args?.instructions === "string" ? args.instructions : undefined,
    typeof command?.text === "string" ? command.text : undefined,
  ], "");
  if (instruction) {
    lines.push(...bodyLines([firstLine(instruction)], undefined, 1));
  }
  if (args?.interrupt === true || command?.interrupt === true) {
    lines.push(...bodyLines(["Interrupt first: yes"], undefined, 1));
  }
  return lines;
}

/** #1371: tasks that missed the instruction come first, so the row bound never hides them behind successes. */
function multiSteerCard(
  details: Record<string, any>,
  multiSteer: Record<string, any>,
  args: Record<string, any> | undefined,
  isError: boolean,
): CardLine[] {
  const outcomes = Array.isArray(multiSteer.outcomes) ? multiSteer.outcomes.filter(isRecord) : [];
  const missed = (outcome: Record<string, any>) => outcome.status === "failed" || outcome.status === "skipped";
  const reach = multiSteer.scope === "all" ? "whole group" : `${outcomes.length} task(s)`;
  const outcomeWord = isError ? "failed" : multiSteer.complete === true ? "" : "partial";
  const lines = headerLines("SubtasksSteer", [reach, outcomeWord, formatSteerOutcomeCounts(steerOutcomeCounts(outcomes))].filter(Boolean).join(" · "));
  if (typeof args?.instructions === "string" && args.instructions.trim()) lines.push(...bodyLines([firstLine(args.instructions)], undefined, 1));
  if (details.interrupt === true) lines.push(...bodyLines(["Interrupt first: yes"], undefined, 1));
  const ordered = [...outcomes.filter((outcome) => outcome.status === "failed"), ...outcomes.filter((outcome) => outcome.status === "skipped"), ...outcomes.filter((outcome) => !missed(outcome))];
  for (const outcome of ordered.slice(0, MAX_INLINE_TASKS)) {
    const detail = missed(outcome) && typeof outcome.detail === "string" ? ` — ${visibleTerminalText(outcome.detail)}` : "";
    lines.push(...bodyLines([`${stringOr(outcome.taskId, "?")} · ${stringOr(outcome.status, "unknown")}${detail}`], outcome.status === "failed" ? "error" : undefined, 1));
  }
  if (ordered.length > MAX_INLINE_TASKS) lines.push(...bodyLines([`… and ${ordered.length - MAX_INLINE_TASKS} more task(s)`], "muted", 1));
  return lines;
}

// ---------------------------------------------------------------------------
// SubtasksInterrupt / SubtasksForceMerge
// ---------------------------------------------------------------------------

/** #228: the row left the live view, so the card that replaces it says how long it ran. */
function runtimeLines(task: Record<string, any> | undefined): CardLine[] {
  const runtime = recordedFinalRuntime(task);
  return runtime ? bodyLines([`Runtime: ${runtime}`], undefined, 1) : [];
}

/** The task a failed call targeted, from the state recorded with the failure. */
function failedTask(details: Record<string, any> | undefined): Record<string, any> | undefined {
  const execution = Array.isArray(details?.executions) ? details.executions.find(isRecord) : undefined;
  return execution ? taskForRequest(execution, details) : undefined;
}

function interruptCard(details: Record<string, any>, args: Record<string, any> | undefined): CardLine[] {
  const task = taskForRequest(details, args);
  const command = matchingCommand(details, args);
  const state = task ? stringOr(task.state, "unknown") : undefined;
  const mergeMode = firstNonEmpty([
    typeof args?.interruptMode === "string" ? args.interruptMode : undefined,
    typeof command?.mode === "string" ? command.mode : undefined,
    typeof task?.interruptionMode === "string" ? task.interruptionMode : undefined,
  ], "");
  // #823: a call-local durability warning may say the merge was NOT attempted,
  // so the header defers to it instead of asserting an attempt.
  const warned = durabilityWarningText(details) !== undefined;
  const outcome = state === "interrupted" || state === "failed"
    ? mergeMode === "interrupt_with_merge"
      ? warned ? "stopped; see durability warning" : "checkpoint landing attempted"
      : "stopped without landing"
    : state === "conflicted"
      ? "stopped; conflicts materialized in main"
      : state && isActiveTaskState(state as BackgroundTaskState)
        ? "interruption pending"
        : stringOr(state, "outcome not established");
  const lines = headerLines("SubtasksInterrupt", `${stringOr(task?.taskId ?? args?.taskId, "?")} · ${outcome}`);
  lines.push(...runtimeLines(task));
  if (state === "conflicted") {
    lines.push(...bodyLines(["Manual resolution and SubtasksMarkClean required"], "warning", 1));
  }
  return lines;
}

function forceMergeCard(details: Record<string, any>, args: Record<string, any> | undefined): CardLine[] {
  const task = taskForRequest(details, args);
  const state = task ? stringOr(task.state, "unknown") : undefined;
  const outcome = state === "conflicted"
    ? "conflicts materialized"
    : state === "landed" || state === "reported"
      ? "landed"
      : state && isActiveTaskState(state as BackgroundTaskState)
        ? "in progress"
        : stringOr(state, "outcome not established");
  const lines = headerLines("SubtasksForceMerge", `${stringOr(task?.taskId ?? args?.taskId, "?")} · ${outcome}`);
  lines.push(...runtimeLines(task));
  // #126: forced-salvage provenance, when the landing did not use an ordinary
  // verified checkpoint.
  const salvageCommand = matchingCommand(details, args);
  const salvage = isRecord(salvageCommand?.salvage) ? salvageCommand.salvage : undefined;
  if (salvage) {
    const salvageNote = salvage.sourceKind === "verified_checkpoint"
      ? "Forced landing of its verified checkpoint — no review success asserted"
      : `Salvaged from ${stringOr(salvage.sourceKind, "unknown")} — no ordinary checkpoint or review`;
    lines.push(...bodyLines([salvageNote], "warning", 1));
  }
  if (state === "conflicted") {
    lines.push(...bodyLines(["Manual resolution required"], "warning", 1));
  }
  return lines;
}

// ---------------------------------------------------------------------------
// SubtasksMarkClean
// ---------------------------------------------------------------------------

function markCleanCard(details: Record<string, any>): CardLine[] {
  if (details.cleared === true) {
    const paths = Array.isArray(details.paths) ? details.paths.filter((entry: unknown) => typeof entry === "string" && entry.trim()) : [];
    const lines = headerLines("SubtasksMarkClean", "conflict gate cleared");
    if (paths.length > 0) lines.push(...bodyLines([paths.join(", ")], undefined, 1));
    const landed = Array.isArray(details.completionAggregates) ? details.completionAggregates.filter(isRecord) : [];
    for (const entry of landed) {
      if (typeof entry.runtime === "string") lines.push(...bodyLines([`${stringOr(entry.taskId, "?")} landed · Runtime: ${entry.runtime}`], undefined, 1));
    }
    return lines;
  }
  return headerLines("SubtasksMarkClean", "no active conflict gate");
}

// ---------------------------------------------------------------------------
// #823 call-local durability warning
// ---------------------------------------------------------------------------

/**
 * The optional `durabilityWarning` carried by an inspection or mark-clean
 * result. Only a nonempty string counts; the text already states the exact
 * confirmed effect, no-resend advice, and diagnostic, so it is shown verbatim
 * (control characters display-encoded) and never reworded.
 */
function durabilityWarningText(details: Record<string, any>): string | undefined {
  const warning = details.durabilityWarning;
  return typeof warning === "string" && warning.trim() ? warning.trim() : undefined;
}

/** Inserts the warning directly under the card header so it leads the body;
 * every existing aggregate and manual-inspection line is kept. */
function withDurabilityWarning(lines: CardLine[], details: Record<string, any>): CardLine[] {
  const warning = durabilityWarningText(details);
  if (warning === undefined) return lines;
  const block: CardLine = {
    text: ` ⚠ Durability warning: ${visibleTerminalText(warning)}`,
    color: "warning",
    wrapRows: MAX_DURABILITY_WARNING_ROWS,
  };
  return [...lines.slice(0, 1), block, ...lines.slice(1)];
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function headerLines(toolName: string, rest: string): CardLine[] {
  return [{ parts: [
    { text: toolName, color: "toolTitle", bold: true },
    { text: ` · ${rest}`, color: "accent" },
  ] }];
}

function bodyLines(texts: string[], color: string | undefined, indent: number): CardLine[] {
  return texts.map((text) => ({ text: `${" ".repeat(indent)}${text}`, color }));
}

function taskForRequest(details: Record<string, any>, args: Record<string, any> | undefined): Record<string, any> | undefined {
  const tasks = Array.isArray(details.tasks) ? details.tasks.filter(isRecord) : [];
  const requested = typeof args?.taskId === "string" ? args.taskId : undefined;
  if (requested) return tasks.find((task) => task.taskId === requested);
  return tasks.length === 1 ? tasks[0] : undefined;
}

function matchingCommand(details: Record<string, any>, args: Record<string, any> | undefined): Record<string, any> | undefined {
  const task = taskForRequest(details, args);
  const commands = task && Array.isArray(task.commands) ? task.commands.filter(isRecord) : [];
  if (commands.length === 0) return undefined;
  const requestedId = typeof args?.instructionId === "string" ? args.instructionId : undefined;
  if (requestedId) {
    const matched = commands.find((command) => command.instructionId === requestedId);
    if (matched) return matched;
  }
  // Fall back to the newest returned control command for this task (the
  // request's own record when no idempotency handle was supplied).
  return commands.filter((command) => ["continue", "steer", "interrupt", "force_merge"].includes(stringOr(command.action, "?"))).at(-1);
}

function argsOf(context: unknown): Record<string, any> | undefined {
  return isRecord(context) && isRecord(context.args) ? context.args : undefined;
}

/**
 * #661: the refused card's display encoding, applied once before clipping. Same
 * rules as the expanded view's: shared `visibleTerminalText`, plus TAB as `\t`
 * notation so a submitted tab reads as the tab it was, not as blank space.
 */
function displayRefusalText(value: string): string {
  return visibleTerminalText(value).replace(/\t/g, "\\t");
}

/**
 * #661: one submitted identity SELECTOR on the refused card — a taskId the model
 * chose freely, not a value this gate issued. It goes through the family's
 * EXISTING sensitive-selector treatment (`safeSelector`: `redactSensitiveText`
 * then the bounded single-line form) BEFORE this card's display encoding and
 * clipping, so a secret-shaped submitted selector never reaches the collapsed
 * card, and the encoding can never break a redaction pattern apart. The
 * expanded view keeps showing a submitted selector exactly as submitted, which
 * is the same split every other card of this family uses.
 */
function displayRefusalSelector(value: string): string {
  return clipLine(displayRefusalText(safeSelector(value)), 96);
}

/**
 * #661: bounded collapsed card for one call this gate refused before execution —
 * the refused tool's own name, the submitted identity fields (a free-text
 * selector through the family's existing sensitive-selector redaction, as above),
 * bounded submitted task titles with the same omission disclosure every other
 * Start/Add card uses, and an explicit statement that no execution result was
 * returned. Only fields the call actually supplied are shown, nothing is inferred
 * for an omitted one, and no execution, task, or dispatch state is implied.
 */
function refusedCallCardLines(toolName: string, args: Record<string, any> | undefined): CardLine[] {
  const lines: CardLine[] = headerLines(visibleTerminalText(toolName), "not executed");
  const identity: string[] = [];
  for (const [label, key] of [
    ["kind", "kind"], ["workspace", "workspace"], ["execution", "executionId"], ["task", "taskId"],
  ] as const) {
    const value = args?.[key];
    // Display-encoded before clipping, so a submitted control byte is shown as
    // visible notation instead of reaching the terminal as a live control; a
    // free-text selector is redacted first (see `displayRefusalSelector`).
    if (typeof value !== "string" || !value.trim()) continue;
    identity.push(`${label}: ${key === "taskId" ? displayRefusalSelector(value) : clipLine(displayRefusalText(value), 96)}`);
  }
  if (identity.length > 0) lines.push(...bodyLines([identity.join(" · ")], undefined, 2));
  const tasks = Array.isArray(args?.tasks) ? args.tasks.filter(isRecord) : [];
  const shown = tasks.slice(0, MAX_INLINE_TASKS);
  let index = 0;
  for (const task of shown) {
    index += 1;
    lines.push(...bodyLines([`${index}. ${clipLine(displayRefusalText(stringOr(task.title, "(untitled)")), 96)}`], undefined, 2));
  }
  if (tasks.length > shown.length) {
    lines.push(...bodyLines([`… ${tasks.length - shown.length} additional submitted task(s) omitted from this compact rendering.`], "dim", 2));
  }
  if (typeof args?.instructions === "string" && args.instructions.trim()) {
    lines.push(...bodyLines([`instructions: ${clipLine(firstLine(displayRefusalText(args.instructions)), 96)}`], undefined, 2));
  }
  lines.push(...bodyLines(["No execution result was returned; the rows above are the recorded submitted request."], "dim", 2));
  return lines;
}

/** #84: the host render context reports error state; a missing context (older
 *  hosts, tests) is never an error. */
function contextIsError(context: unknown): boolean {
  return isRecord(context) && context.isError === true;
}

/** #84 collapsed card lines for a model-stream failure: the shared bounded
 *  reporting lines styled into the family card shape. No execution result is
 *  fabricated; the shared module decides between the evidenced not-dispatched
 *  card and the honest unknown-status card. */
function streamFailureCardLines(report: StreamFailureReport): CardLine[] {
  const toolName = report.toolName ?? "Subtasks tool";
  const lines: CardLine[] = headerLines(toolName, streamFailureHeadline(report));
  for (const line of streamFailureCollapsedLines(report) as StreamFailureLine[]) {
    lines.push(...bodyLines([line.text], line.tone === "detail" ? "dim" : line.tone === "note" ? "dim" : "error", 2));
  }
  return lines;
}

function summaryText(record: Record<string, any> | undefined): string {
  const content = record && Array.isArray(record.content) ? record.content[0] : undefined;
  if (isRecord(content) && typeof content.text === "string" && content.text.trim()) return content.text;
  return "No execution result.";
}

function operationLabel(details: unknown): string {
  const action = isRecord(details) && typeof details.action === "string" ? details.action : undefined;
  return action ? ACTION_TOOL_NAMES[action] ?? action : "Subtasks tool";
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function firstNonEmpty(values: Array<string | undefined>, fallback: string): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return fallback;
}

function firstLine(value: string): string {
  return value.split("\n").find((line) => line.trim().length > 0) ?? "";
}

/** Bounded display clip for one collapsed-card field: collapses whitespace and
 * clips by length only — no content redaction (the model already saw it). */
function clipLine(value: string, maxChars: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** Human-readable duration ("30 minutes") for requested checkpoints. */
function durationWords(milliseconds: number): string {
  if (milliseconds % 3_600_000 === 0 && milliseconds > 0) {
    const hours = milliseconds / 3_600_000;
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  if (milliseconds % 60_000 === 0 && milliseconds > 0) {
    const minutes = milliseconds / 60_000;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const seconds = Math.round((milliseconds / 1_000) * 10) / 10;
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Text-component contract shared with the other tool renderers: every line
 * fits the supplied width (no minimum floor), narrow rows never receive
 * over-width lines. */
function cardComponent(lines: readonly CardLine[], theme: SubtaskCollapsedRendererTheme) {
  return {
    render: (width: number): string[] => {
      const bounded = Math.max(0, Math.min(width, width - 2));
      return lines.flatMap((line) => {
        if (line.wrapRows !== undefined && line.text !== undefined) {
          const rows = bounded ? wrapAtWordBoundaries(compactLine(line.text), bounded) : [""];
          const shown = rows.slice(0, line.wrapRows);
          if (rows.length > shown.length) shown[shown.length - 1] += "…";
          return shown.map((row) => theme.fg(line.color ?? "toolTitle", clipToDisplayCells(row, bounded)));
        }
        if (line.parts) {
          let used = 0;
          const rendered: string[] = [];
          for (const part of line.parts) {
            const clipped = clipToDisplayCells(compactLine(part.text), Math.max(0, bounded - used));
            used += displayWidthOf(clipped);
            rendered.push(part.color === undefined && !part.bold
              ? clipped
              : theme.fg(part.color ?? "toolTitle", part.bold ? theme.bold(clipped) : clipped));
          }
          return rendered.join("");
        }
        const clipped = clipToDisplayCells(compactLine(line.text ?? ""), bounded);
        if (line.color === undefined && !line.bold) return clipped;
        return theme.fg(line.color ?? "toolTitle", line.bold ? theme.bold(clipped) : clipped);
      });
    },
    invalidate() {},
  };
}

function displayWidthOf(value: string): number {
  let width = 0;
  for (const character of value) width += characterWidth(character);
  return width;
}

/** Collapsed card lines carry no ANSI of their own; collapse whitespace runs
 * but keep deliberate leading indentation. */
function compactLine(value: string): string {
  return value.replace(/\s+/g, " ");
}

function clipToDisplayCells(value: string, cells: number): string {
  if (cells <= 0) return "";
  let used = 0;
  let clipped = "";
  for (const character of value) {
    const width = characterWidth(character);
    if (used + width > cells) return `${clipped}…`;
    clipped += character;
    used += width;
  }
  return clipped;
}

const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;

function characterWidth(character: string): number {
  const code = character.codePointAt(0)!;
  if (code === 0x200b || code === 0x200c || code === 0x200d || code === 0xfeff
    || (code >= 0x0300 && code <= 0x036f)
    || (code >= 0xfe00 && code <= 0xfe0f)) return 0;
  if (EMOJI_PRESENTATION.test(character)) return 2;
  if ((code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0x303e)
    || (code >= 0x3041 && code <= 0x33ff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xa000 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1f64f)
    || (code >= 0x1f900 && code <= 0x1f9ff)
    || (code >= 0x20000 && code <= 0x3fffd)) return 2;
  return 1;
}