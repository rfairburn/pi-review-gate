/**
 * #796: what one issued managed `Subtasks*` call obtained from the controller,
 * and the one place that turns it into the tool result the model reads.
 *
 * A receipt holds the controller's own answer plus the facts only its call
 * knew (for example which trigger a watch was asked for). Projection is pure:
 * it reads the receipt and nothing live, so a result can never describe state
 * newer than the answer it reports. Failures have no receipt; see
 * ./managed-operation.
 */
import type { BackgroundInspection, BackgroundMultiSteerResult, BackgroundWatchSubscription } from "./background-controller";
import { formatInterruptSettlementForTool, type InterruptSettlement } from "./interrupt-feedback";
import type { WatchTrigger } from "./managed-request";
import { formatSubtaskModelInventory, requestedModelStatus, type SubtaskModelInventory } from "./model-selection";
import type { BackgroundMarkCleanResult } from "./recovery-commands";
import { formatSteerOutcomeCounts, steerOutcomeCounts } from "./steer-outcomes";
import { finalRuntime, notificationDeliveryUnavailableProse, notificationModeContractProse, type SubtaskNotificationMode } from "./subtask-notifications";
import { executorDisplayLabel } from "./subtask-widget";
import { isActiveTaskState } from "./task-state";
import { EXECUTION_TOOL_NAMES } from "./tool-names";

/** #821: longest executor label SubtasksInspect prints for one task. */
const EXECUTOR_LABEL_MAX_CHARS = 200;

/** The Pi tool-result envelope every managed call resolves to. */
export type ManagedToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
  isError: boolean;
};

export function managedToolResult(summary: string, details: unknown, isError: boolean): ManagedToolResult {
  return { content: [{ type: "text", text: summary }], details, isError };
}

/** What the owner can currently promise about notifications for launched tasks. */
export interface LaunchDelivery {
  readonly notificationMode: SubtaskNotificationMode;
  /** #805: this conversation cannot receive notification turns, so none may be promised. */
  readonly notificationsUnavailable: boolean;
  /** Workers would be allowed to send messages, but this parent has no transport for them. */
  readonly workerMessagesUnavailable: boolean;
}

export type ManagedReceipt =
  | { readonly kind: "launch"; readonly action: "start" | "add" | "continue"; readonly inspection: BackgroundInspection; readonly delivery: LaunchDelivery }
  | { readonly kind: "inspection"; readonly action: "inspect" | "steer" | "force_merge"; readonly inspection: BackgroundInspection }
  | { readonly kind: "interrupt"; readonly inspection: BackgroundInspection; readonly settlement?: InterruptSettlement }
  | { readonly kind: "group_steer"; readonly steer: BackgroundMultiSteerResult }
  | { readonly kind: "watch"; readonly subscription: BackgroundWatchSubscription; readonly trigger: WatchTrigger; readonly namedTask: boolean }
  | { readonly kind: "mark_clean"; readonly cleared: BackgroundMarkCleanResult }
  | { readonly kind: "models"; readonly inventory: SubtaskModelInventory };

export function projectReceipt(receipt: ManagedReceipt): ManagedToolResult {
  switch (receipt.kind) {
    case "launch": return projectLaunch(receipt.action, receipt.inspection, receipt.delivery);
    case "inspection": return projectInspection(receipt.action, receipt.inspection);
    case "interrupt": return projectInterrupt(receipt.inspection, receipt.settlement);
    case "group_steer": return projectGroupSteer(receipt.steer);
    case "watch": return projectWatch(receipt.subscription, receipt.trigger, receipt.namedTask);
    case "mark_clean": return projectMarkClean(receipt.cleared);
    case "models": return projectModels(receipt.inventory);
  }
}

function activeTaskCount(inspection: BackgroundInspection): number {
  return inspection.tasks.filter((task) => isActiveTaskState(task.state)).length;
}

function groupHeadline(toolName: string, inspection: BackgroundInspection): string {
  return `${toolName}: ${inspection.kind} group ${inspection.executionId}, ${activeTaskCount(inspection)} active task(s).`;
}

/** Warning first, then the headline, then facts folded in from elsewhere: the order every inspection result shares. */
function composeSummary(headline: string, inspection: BackgroundInspection, addenda: ReadonlyArray<string | undefined> = []): string {
  const warning = durabilityWarningOf(inspection);
  return [
    ...(warning ? [formatDurabilityWarningLine(warning)] : []),
    headline,
    // #117: when the synchronous landing's completion wake was suppressed, its
    // group aggregate is folded into this direct result instead.
    ...(inspection.completionAggregate
      ? [`Group aggregate for this synchronous landing, folded into this result instead of a separate completion notification:\n${inspection.completionAggregate}`]
      : []),
    ...addenda.filter((line) => line),
  ].join("\n");
}

function projectLaunch(action: "start" | "add" | "continue", inspection: BackgroundInspection, delivery: LaunchDelivery): ManagedToolResult {
  const toolName = EXECUTION_TOOL_NAMES[action];
  const successVerb = inspection.kind === "research" ? "reports" : inspection.kind === "inplace" ? "settles in place" : "lands";
  // #805: never promise turns this conversation cannot receive.
  const notificationContract = delivery.notificationsUnavailable
    ? notificationDeliveryUnavailableProse()
    : `${notificationModeContractProse(delivery.notificationMode, successVerb)} Internal progress stays available in SubtasksInspect and /subtasks-view without triggering turns. Completion and meaningful state changes arrive as notifications, so you don't have to poll for them; continue other useful work or yield. Purposeful checks are fine: periodic SubtasksInspect and a background monitor are ordinary supervision, as is SubtasksWatch rearmed for a cadence when SubtasksWatch is available, and a harmless status check alone is never a violation to correct. Keep blocking sleeps and waiting loops out of the foreground so interaction and other work stay available.`;
  const { scheduling } = inspection;
  const headline = action === "continue"
    // A resumed task's outcome cannot be promised as a turn either (#805).
    ? `${groupHeadline(toolName, inspection)}${delivery.notificationsUnavailable ? ` ${notificationContract}` : ""}`
    : `${toolName} accepted: ${inspection.kind} group ${inspection.executionId} has ${activeTaskCount(inspection)} active task(s). Queued tasks may wait for executor startup or available pool capacity. Scheduler at acceptance: ${scheduling.dispatchAssigned} task(s) assigned and starting, ${scheduling.dispatchPending} still pending dispatch; ${scheduling.activeWorkers}/${scheduling.configuredWorkerLimit} global workers and ${scheduling.activePoolLeases}/${scheduling.configuredPoolCapacity} executor-pool slots are occupied; ${scheduling.estimatedImmediatelyAvailableSlots} slot(s) appear immediately available. Assignment is not proof that executor startup has completed. Queued state and stable task handles are included below. ${notificationContract}`;
  // A host without a callback cannot deliver an asynchronous capability
  // notice. Tell the caller in the launch result, beside the task handles.
  const messages = delivery.workerMessagesUnavailable
    ? `SubtasksSend is unavailable for the ${action === "add" ? "newly added" : action === "continue" ? "continued" : "listed"} tasks: this parent has no active message transport.`
    : undefined;
  return managedToolResult(formatInspectionForModel(composeSummary(headline, inspection, [messages]), inspection), { action, ...inspection }, false);
}

function projectInspection(action: "inspect" | "steer" | "force_merge", inspection: BackgroundInspection): ManagedToolResult {
  const toolName = EXECUTION_TOOL_NAMES[action];
  const headline = action === "force_merge"
    ? `${toolName}: execution ${inspection.executionId}, ${activeTaskCount(inspection)} active task(s). Force-merge only reports a mechanical landing attempt; always inspect the main workspace manually because it does not prove the requested changes are present or correct.`
    : groupHeadline(toolName, inspection);
  return managedToolResult(
    formatInspectionForModel(composeSummary(headline, inspection), inspection, {
      timing: action === "inspect",
      executor: action === "inspect",
      finalRuntime: action === "force_merge",
    }),
    { action, ...inspection },
    false,
  );
}

function projectInterrupt(inspection: BackgroundInspection, settlement: InterruptSettlement | undefined): ManagedToolResult {
  const toolName = EXECUTION_TOOL_NAMES.interrupt;
  const requestedMerge = inspection.tasks.some((task) => task.commands.some((command) => command.action === "interrupt" && command.mode === "interrupt_with_merge"));
  const headline = !requestedMerge
    ? groupHeadline(toolName, inspection)
    : `${toolName}: execution ${inspection.executionId}, ${activeTaskCount(inspection)} active task(s). ${durabilityWarningOf(inspection) ? "Check the interrupt settlement below" : "Interrupt-with-merge only attempted a mechanical checkpoint landing"}; always inspect the main workspace manually because this status does not prove the requested changes are present or correct.`;
  return managedToolResult(
    formatInspectionForModel(
      composeSummary(headline, inspection, [settlement && formatInterruptSettlementForTool(settlement)]),
      inspection,
      { finalRuntime: true },
    ),
    { action: "interrupt", ...inspection },
    false,
  );
}

function projectWatch(subscription: BackgroundWatchSubscription, trigger: WatchTrigger, namedTask: boolean): ManagedToolResult {
  const subject = namedTask ? "that task" : "work";
  const when = trigger.rules === undefined
    ? `if ${subject} is still active after ${formatDuration(trigger.afterMs)}`
    : trigger.afterMs === undefined
      ? "when new worker events match the requested wake_on patterns"
      : `when new worker events match the requested wake_on patterns or if ${subject} is still active after ${formatDuration(trigger.afterMs)}, whichever comes first`;
  const watched = subscription.taskId;
  const replacement = subscription.replaced ? ` It replaced the prior watch for this ${watched ? "task" : "execution"}.` : "";
  const cancellation = watched
    ? "An earlier completion, failure, conflict, or recovery notification for this task cancels it; other tasks do not affect it."
    : "An earlier completion, failure, conflict, or recovery notification cancels it.";
  return managedToolResult(
    `SubtasksWatch armed for ${watched ? `task ${watched} in ${subscription.executionId}` : subscription.executionId}; ${when}, one checkpoint notification will trigger a turn.${replacement} ${cancellation} There is no need to poll while it is armed, and checking in anyway is fine. Call SubtasksWatch again after it fires to arm the next checkpoint — checkpoints on a cadence are normal supervision.`,
    { action: "watch", ...subscription },
    false,
  );
}

/** #117: the direct result confirms each validated landing, so the group aggregates are folded in instead of waking. */
function projectMarkClean(cleared: BackgroundMarkCleanResult): ManagedToolResult {
  const aggregates = (cleared.completionAggregates ?? [])
    .map((entry) => `Group aggregate for ${entry.executionId} / ${entry.taskId}:\n${entry.aggregate}`)
    .join("\n\n");
  const warning = durabilityWarningOf(cleared);
  return managedToolResult(
    [
      ...(warning ? [formatDurabilityWarningLine(warning)] : []),
      cleared.cleared
        ? `Conflict gate cleared for ${cleared.paths.length} path(s); each landed task's group aggregate is included below instead of a separate completion notification.`
        : "No workspace conflict gate is active.",
      aggregates,
    ].filter((part) => part.length > 0).join("\n"),
    cleared,
    false,
  );
}

/** With model selection off, the choices are not offered, so they are not reported either. */
function projectModels(inventory: SubtaskModelInventory): ManagedToolResult {
  return managedToolResult(
    formatSubtaskModelInventory(inventory),
    inventory.enabled ? { action: "models", ...inventory } : { action: "models", enabled: false },
    false,
  );
}

/**
 * #1371: the per-task result of one multi-task steer. It is an error only when
 * no task holds the instruction; a partial delivery is labelled as such, since
 * reporting it as a failed call would invite resending to workers that have it.
 */
function projectGroupSteer(steer: BackgroundMultiSteerResult): ManagedToolResult {
  const { outcomes, complete } = steer;
  const counts = steerOutcomeCounts(outcomes);
  const reached = counts.failed + counts.skipped < outcomes.length;
  const headline = !reached
    ? `SubtasksSteer failed: no task in execution ${steer.executionId} took the instructions`
    : `SubtasksSteer${complete ? "" : " PARTIAL"}: execution ${steer.executionId}, ${steer.scope === "all" ? "whole group" : "selected tasks"}`;
  const warnings = outcomes.flatMap((outcome) => outcome.durabilityWarning ? [`${outcome.taskId}: ${outcome.durabilityWarning}`] : []);
  const durabilityWarning = warnings.length > 0 ? warnings.join(" ") : undefined;
  const text = [
    ...(durabilityWarning ? [formatDurabilityWarningLine(durabilityWarning)] : []),
    `${headline} — ${formatSteerOutcomeCounts(counts)}.`,
    // The canonical task line ends with the task's state; review evidence reads it.
    ...outcomes.flatMap((outcome) => [
      `- ${outcome.taskId} · ${outcome.title} · ${outcome.status} · ${outcome.state}`,
      ...(outcome.detail ? [`  ${outcome.detail}`] : []),
    ]),
    ...(steer.archivedCount > 0 ? [`${steer.archivedCount} older finished task(s) are archived and were not steered.`] : []),
    ...(reached ? ["Acknowledged means the worker's transport accepted the instructions, not that the worker applied them; delivered means it was sent and has not been acknowledged yet; queued instructions are saved and delivered at startup or the next executor handoff."] : []),
    ...(reached && !complete ? ["Do not resend to the tasks that took the instructions. To retry the others, name only them, without reusing this instructionId."] : []),
  ].join("\n");
  return managedToolResult(text, {
    action: "steer",
    ...(reached ? {} : { diagnostic: `no task took the instructions (${formatSteerOutcomeCounts(counts)})` }),
    executionId: steer.executionId,
    kind: steer.kind,
    instructionId: steer.instructionId,
    interrupt: steer.interrupt,
    ...(durabilityWarning ? { durabilityWarning } : {}),
    multiSteer: { scope: steer.scope, complete, archivedCount: steer.archivedCount, outcomes: outcomes.map(({ durabilityWarning: _reported, ...outcome }) => outcome) },
  }, !reached);
}

/** Which per-action facts an inspection's text adds to the canonical task lines. */
interface InspectionDetail {
  readonly timing?: boolean;
  readonly executor?: boolean;
  /** #228: this result can stand in for the notice of a task it settled. */
  readonly finalRuntime?: boolean;
}

/** The model-visible text of one inspection. Shared by receipts and scoped failures, so both list tasks identically. */
export function formatInspectionForModel(summary: string, inspection: BackgroundInspection, detail: InspectionDetail = {}): string {
  const lines = [summary];
  if (detail.timing) {
    const scheduling = inspection.scheduling;
    lines.push(
      `Execution diagnostics: revision ${inspection.revision}; peak concurrency ${inspection.peakConcurrency}.`,
      `Scheduler: ${scheduling.activeWorkers}/${scheduling.configuredWorkerLimit} workers active; ${scheduling.activePoolLeases}/${scheduling.configuredPoolCapacity} pool leases active; ${scheduling.dispatchPending} task(s) in this execution and ${scheduling.globallyDispatchPending} task(s) globally pending dispatch; ${scheduling.estimatedImmediatelyAvailableSlots} immediate slot(s) estimated.`,
    );
  }
  lines.push("Task handles (retain these for SubtasksSteer, SubtasksInterrupt, and SubtasksInspect):");
  if (inspection.archivedCount > 0) {
    lines.push(`  (${inspection.archivedCount} earlier settled task(s) are archived and not listed; SubtasksInspect with their taskId loads the integrity-checked archive.)`);
  }
  for (const task of inspection.tasks) {
    const control = task.liveControl
      ? `live control: steer ${task.liveControl.steer ? "yes" : "no"}, interrupt ${task.liveControl.interrupt ? "yes" : "no"}`
      : task.state === "queued"
        ? task.dispatchState === "assigned_starting" ? "executor assigned; startup in progress" : "waiting for executor capacity"
        : "no live control currently registered";
    lines.push(`- ${task.taskId} · ${task.definition.title} · ${task.state} · ${control}`);
    if (detail.executor) {
      // #821: recorded identity only, so no config is passed to the shared label.
      lines.push(`  executor: ${clipPlain(executorDisplayLabel(task, undefined, inspection.kind), EXECUTOR_LABEL_MAX_CHARS)}`);
    }
    if (detail.finalRuntime) {
      const runtime = finalRuntime(task.state, task.timing.totalMs);
      if (runtime) lines.push(`  runtime: ${runtime}`);
    }
    if (detail.timing) {
      lines.push(`  timing (ms): total ${task.timing.totalMs}; queued ${task.timing.queueMs}; capture ${task.timing.captureMs}; execution ${task.timing.executionMs}; review ${task.timing.reviewMs}; landing ${task.timing.landingMs}`);
    }
    const chosenModel = requestedModelStatus(task);
    if (chosenModel) lines.push(`  model: ${chosenModel}`);
    if (task.summary) lines.push(`  current authoritative outcome: ${clipPlain(task.summary, 700)}`);
    if (task.reportPath) lines.push(`  research report: ${task.reportPath}`);
    const command = task.commands.at(-1);
    if (command) lines.push(`  latest command: ${command.action} ${command.instructionId} · ${command.status}${command.error ? ` · ${command.error}` : ""}`);
    if (task.artifactDir) lines.push(`  artifacts: ${task.artifactDir}`);
    const activity = task.activity.slice(-3);
    if (activity.length > 0) {
      lines.push("  recent historical activity (earlier phases may be superseded; the current state/outcome above is authoritative):");
      for (const event of activity) lines.push(`  - ${event.sequence} · ${event.phase} · ${clipPlain(event.message, 500)}`);
    }
  }
  if (inspection.evidence) {
    const evidence = inspection.evidence;
    lines.push(
      `Evidence (${evidence.mode}): ${evidence.snapshot.totalEntries} indexed entr${evidence.snapshot.totalEntries === 1 ? "y" : "ies"} across ${evidence.snapshot.sources.length} source(s). Streams are observed data; worker claims never imply verification.`,
    );
    for (const source of evidence.snapshot.sources.slice(0, 8)) {
      lines.push(`  source: ${source.sourceId} · ${source.adapter}/${source.stream} · ${source.records} record(s)`);
    }
    if (evidence.snapshot.capability.toolEvidence === "unavailable") {
      lines.push(`  tool evidence unavailable: ${evidence.snapshot.capability.reason ?? "no tool records"}`);
    }
    for (const item of evidence.snapshot.unavailable.slice(0, 5)) {
      lines.push(`  unavailable: ${item.source ?? "task"} · ${item.reason} · ${clipPlain(item.detail, 300)}`);
    }
    const context = evidence.context;
    if (context) {
      if (context.state) lines.push(`  authoritative state: ${context.state}`);
      if (context.currentCommand) {
        lines.push(
          `  current command (in flight; result NOT yet observed): ${context.currentCommand.toolName ?? "tool"} ${clipPlain(context.currentCommand.preview, 200)}${context.currentCommand.elapsedMs !== undefined ? ` · running ~${Math.round(context.currentCommand.elapsedMs / 1000)}s` : ""} · entry ${context.currentCommand.entryId}`,
        );
      }
      if (context.assignment?.history.length) {
        const current = context.assignment.current ? `current: ${context.assignment.current.adapter ?? "?"}${context.assignment.current.model ? `/${context.assignment.current.model}` : ""}; ` : "";
        lines.push(`  assignments: ${current}${context.assignment.history.map((item) => `${item.reason}@${item.at.slice(0, 19)} (${item.adapter ?? "?"})`).join(", ")}`);
      }
      if (context.steering?.length) {
        lines.push(`  steering: ${context.steering.map((item) => `${item.action} ${item.instructionId} · ${item.status}`).join(", ")}`);
      }
      if (context.changedFiles) {
        const { trackedPaths, modifiedTrackedPaths = [], untrackedPaths = [] } = context.changedFiles;
        const paths = modifiedTrackedPaths.length > 0 || untrackedPaths.length > 0
          ? `[tracked: ${trackedPaths.join(", ")}${modifiedTrackedPaths.length > 0 ? ` | modified tracked: ${modifiedTrackedPaths.join(", ")}` : ""}${untrackedPaths.length > 0 ? ` | untracked task files: ${untrackedPaths.join(", ")}` : ""}]`
          : `paths: ${trackedPaths.join(", ") || "(none recorded)"}`;
        lines.push(`  changed files (${context.changedFiles.landingStatus}): ${paths} — ${clipPlain(context.changedFiles.note, 300)}`);
      }
      if (context.review) {
        lines.push(`  review: aggregate ${context.review.aggregate} over ${context.review.cycles} cycle(s); latest reviewers: ${context.review.reviewers.map((reviewer) => `${reviewer.reviewerId}=${reviewer.verdict}`).join(", ")}`);
      }
    }
    for (const entry of evidence.entries ?? []) {
      const meta = [
        entry.kind,
        entry.toolName,
        entry.status,
        entry.provenance,
        entry.at ? entry.at.slice(0, 19) : undefined,
      ].filter(Boolean).join(" · ");
      lines.push(`  [${entry.index}] ${entry.entryId} — ${meta}${entry.truncatedContent ? " · truncated" : ""}`);
      if (entry.preview) lines.push(`    ${clipPlain(entry.preview, 400)}`);
      if (entry.pairedWith) lines.push(`    paired with: ${entry.pairedWith}`);
    }
    if (evidence.nextIndex !== undefined) {
      lines.push(`  more entries available: continue the ranged read with index=${evidence.nextIndex}.`);
    }
    if (evidence.cursor) {
      lines.push(`  incremental continuation: pass this cursor back in a later inspect to receive only newer evidence (expired/replaced cursors are rejected explicitly): ${evidence.cursor}`);
    }
    if (evidence.matchSummary) {
      lines.push(`  matches for \"${clipPlain(evidence.matchSummary.query, 80)}\": ${evidence.matchSummary.totalMatches} total${evidence.matchSummary.matchesTruncated ? " (list truncated)" : ""}.`);
      for (const match of evidence.matches ?? []) {
        lines.push(`  match [${match.index}] ${match.entryId} (${match.kind}): ${clipPlain(match.snippet, 300)}`);
      }
    }
    if (evidence.deepContent) {
      const deep = evidence.deepContent;
      lines.push(`  deep read ${deep.entryId} · chunk ${deep.chunkIndex} · ${deep.contentBytes} retained byte(s)${deep.truncatedContent ? " · source record truncated at retention cap" : ""}:`);
      // #54: the model-visible deep read must preserve the retained text's own
      // whitespace — newlines, indentation, tabs, and blank lines (deliberate
      // redaction and disclosed retention limits excepted). Navigation already
      // bounds each chunk (EVIDENCE_DEEP_CHUNK_CHARS plus at most one unit for
      // a surrogate-pair boundary adjustment), so render it verbatim: any
      // secondary clipping here could silently drop content that the next
      // chunk no longer carries, and whitespace collapsing would flatten
      // multiline YAML, source code, diffs, and command output.
      for (const contentLine of deep.content.split("\n")) lines.push(`    ${contentLine}`);
      if (deep.note) lines.push(`  note: ${clipPlain(deep.note, 200)}`);
      if (deep.hasMore) lines.push(`  more content: continue with entryId=${deep.entryId} chunkIndex=${deep.nextChunk}.`);
    }
    if (evidence.callPair) {
      const pair = evidence.callPair;
      lines.push(`  call ${pair.call?.callId ?? "?"}: status ${pair.status}${pair.call ? ` · call [${pair.call.index}] ${clipPlain(pair.call.preview, 300)}` : " · no call record found"}`);
      if (pair.result) lines.push(`    result [${pair.result.index}] · ${pair.result.status ?? "unknown"}: ${clipPlain(pair.result.preview, 400)}`);
      else lines.push("    result: not observed yet (in flight). A later in-flight status is never evidence of success.");
    }
  }
  return lines.join("\n");
}

/**
 * #823: the optional call-local `durabilityWarning` the controller attaches to
 * an inspection or mark-clean result. Read structurally so presentation does
 * not depend on the field's declaration; only a nonempty string counts.
 */
export function durabilityWarningOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("durabilityWarning" in value)) return undefined;
  const warning = value.durabilityWarning;
  return typeof warning === "string" && warning.trim() ? warning.trim() : undefined;
}

/** #823: one prominent line carrying the warning text verbatim. */
export function formatDurabilityWarningLine(warning: string): string {
  return `DURABILITY WARNING (this call): ${warning}`;
}

/** One line of text with runs of whitespace collapsed, cut to `width`. */
export function clipPlain(value: string, width: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= width ? compact : `${compact.slice(0, Math.max(1, width - 1))}…`;
}

function formatDuration(milliseconds: number): string {
  if (milliseconds % 3_600_000 === 0) return `${milliseconds / 3_600_000}h`;
  if (milliseconds % 60_000 === 0) return `${milliseconds / 60_000}m`;
  return `${milliseconds / 1_000}s`;
}
