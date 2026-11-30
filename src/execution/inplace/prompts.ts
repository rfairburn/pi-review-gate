import { buildEvidenceBundle, type EvidenceState } from "../../evidence";
import { TOOLS_ONLY_LABEL, WORKSPACE_CHANGES_LABEL } from "../../review-evidence";
import type { WaveWorkerTask } from "../wave-worker";
import type { InPlaceAttribution } from "./basis";
import { renderWorkerContractForReviewer, renderWorkerContractForWorker, WORKER_CORRECTION_RULE } from "../worker-contract";

/**
 * Build the reviewer request for one in-place review cycle. It mirrors the
 * direct-orchestrator workspace-snapshot review scope and adds the truthful
 * attribution basis: the recorded launch snapshot, the recorded delta since
 * launch, and the explicit statement that the delta cannot prove the writer.
 */
export function buildInPlaceReviewRequest(task: WaveWorkerTask, attribution: InPlaceAttribution, evidence?: EvidenceState): string {
  const lines = [
    "Review the completed in-place subtask work against the following bounded task:",
    "",
    `Subtask: ${task.title}`,
    "",
    "Task instructions:",
    task.instructions,
    "",
    "Acceptance criteria:",
    ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
  ];
  if (task.relevantContext) {
    lines.push("", "Relevant context:", task.relevantContext);
  }
  if (task.authoritativeUpdates?.length) {
    lines.push(
      "",
      "Acknowledged task updates (authoritative, in delivery order):",
      "Later updates supersede any conflicting original instruction or acceptance criterion. Review the resulting effective request.",
      ...task.authoritativeUpdates.map((item) => `- [${item.action}:${item.instructionId}] ${item.instruction}`),
    );
  }
  lines.push("", renderWorkerContractForReviewer("inplace"));
  const baseline = attribution.baseline;
  const toolOnly = attribution.evidenceMethod !== undefined && attribution.evidenceMethod !== "snapshot";
  // A snapshot-failure fallback never omitted snapshotting: the capture or the
  // comparison actually ran and failed. Only the explicit Tools only policy
  // leaves snapshotting out by selection, so the two disclose differently.
  const snapshotFailureFallback = attribution.evidenceMethod === "tool-only-fallback";
  const baselineSummary = baseline.mode === "tool"
    ? "No pre-work workspace snapshot exists. This task has a durable tool-evidence basis, not an empty workspace snapshot."
    : baseline.toolOnlyHistory
      ? `${WORKSPACE_CHANGES_LABEL} snapshot baseline recovered after earlier ${TOOLS_ONLY_LABEL} work; it covers subsequent work only, not the full launch interval.`
      : baseline.mode === "git"
    ? `Git: the workspace was inside a repository at HEAD ${baseline.gitHead ?? "(unborn HEAD)"} when the task launched.`
    : "The workspace was not inside a Git repository when the task launched; content snapshots are the only attribution basis.";
  const changedEntries = attribution.changes.map((change) => `${change.status}: ${change.path}`);
  const clipped = clipPaths(changedEntries, 200);
  const baselineInterval = baseline.mode !== "tool" && baseline.toolOnlyHistory ? "the recovery baseline" : "launch";
  const gitNote = toolOnly ? undefined : attribution.gitHeadMoved === true
    ? `Git HEAD moved after ${baselineInterval}${attribution.gitCurrentHead ? ` to ${attribution.gitCurrentHead}` : ""}; the file delta above describes workspace content, not Git history. Never present commits as the reviewed candidate; review the recorded workspace delta.`
    : baseline.mode === "git"
      ? `Git HEAD has not moved since ${baselineInterval}; the recorded delta is the workspace content change since that baseline.`
      : undefined;
  lines.push(
    "",
    "In-place workspace disclosure (authoritative):",
    `The worker ran and wrote directly in the launch-selected workspace ${baseline.workspaceRoot}. No candidate commit, wave capture, or landing exists for this task, and review is not a gate over those writes: they already happened where performed.`,
    baselineSummary,
    ...(toolOnly
      ? [snapshotFailureFallback
        ? `No verified workspace delta is supplied for this assessment: the task's ${WORKSPACE_CHANGES_LABEL} capture or comparison failed for the reviewed interval, and an empty observed set is NOT proof of no changes or no effects.`
        : `Workspace delta not captured under the selected ${TOOLS_ONLY_LABEL} method; an empty observed set is NOT proof of no changes or no effects.`]
      : [`Recorded workspace delta ${baseline.mode !== "tool" && baseline.toolOnlyHistory ? "since recovery baseline (subsequent work only)" : "since launch"} (${changedEntries.length} path(s) changed):`, ...(changedEntries.length === 0 ? ["- (none)"] : clipped.lines)]),
    ...(attribution.evidenceCoverageNotice ? [attribution.evidenceCoverageNotice] : []),
    ...(attribution.baseline.snapshot?.omissionsTruncated
      ? ["- The launch baseline snapshot was incomplete (its omission ledger overflowed): some pre-launch entries may be missing from the delta in either direction."]
      : []),
    ...((attribution.baseline.snapshot?.omissions.length ?? 0) > 0 || (attribution.snapshotAfter?.omissions.length ?? 0) > 0
      ? ["- Entries the snapshot policy skips (ignored directories, oversized files) are excluded from this delta; their content is not evidence here."]
      : []),
    ...(gitNote ? [gitNote] : []),
    "",
    "Attribution boundary (authoritative):",
    toolOnly
      ? "Assess retained supported tool observations and after-content plus labelled worker claims/context with their limits. No whole-root diff is supplied. Observations are not proof of authorship or universal effects; unrelated concurrent REPORT edits are not worker evidence. Missing observations must not block assessment and are never proof of clean work."
      : "The delta above is the recorded workspace change since its baseline. It may contain this worker's changes and — when other writers acted concurrently — those writers' changes as well; the harness cannot prove which post-launch changes the worker made. Do not credit changes to the worker that you cannot attribute to the task's recorded instructions, and do not silently present unrelated concurrent changes as reviewed worker output. When attribution is uncertain, say so in findings and in your summary instead of guessing either way.",
    "A review verdict here is a post-hoc evaluation only: it never represents a pre-write gate, a rollback, or an undo of external side effects (network or API actions, processes, writes outside the workspace). Your review scope is the evidence supplied for this InPlace task under its captured policy, independently of the Primary evidence setting.",
    "",
    "Workspace snapshot disclosure:",
    toolOnly
      ? snapshotFailureFallback
        ? `No verified snapshot delta is supplied for this assessment: ${WORKSPACE_CHANGES_LABEL} capture or comparison failed for the reviewed interval rather than being skipped. Retained bounded candidate after-content is an observation, not a verified before/after diff.`
        : "Filesystem/Git review snapshotting was omitted. Retained bounded candidate after-content is an observation, not a verified before/after diff."
      : "The recorded baseline is a bounded content snapshot; files the snapshot policy skips (ignored directories, oversized files) are excluded from the delta.",
  );
  // #266: the evidence bundle — including the worker's completed final
  // summaries — belongs in the request whenever review was admitted with
  // evidence. A summary-only deliverable (empty recorded delta, no tool
  // observations) must still reach the reviewer through the request and
  // evidence channels; it never substitutes for tool observations, and
  // genuine zero-delta/no-evidence tasks still skip review before this
  // request is ever built.
  if (
    evidence
    && (evidence.events.length > 0
      || (evidence.toolObservabilityNotes?.length ?? 0) > 0
      || evidence.candidates.size > 0
      || evidence.finalAssistantSummaries.length > 0)
  ) {
    const bundle = buildEvidenceBundle(evidence, [], undefined, {
      selectedCwd: baseline.workspaceRoot,
      workspaceRoot: baseline.workspaceRoot,
    });
    lines.push(
      "",
      "Structured executor tool-observation evidence (post-hoc, bounded, not a pre-write gate):",
      "Absolute paths observed outside the selected workspace are separate external side-effect evidence. Their prior state is unverified; the attached current observation is not a diff and does not prove that this executor caused it.",
      bundle.markdown,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** Bounded path disclosure for reviewer prompts: cap with an explicit overflow note. */
function clipPaths(paths: readonly string[], max: number): { lines: string[]; truncated: boolean } {
  if (paths.length <= max) return { lines: paths.map((path) => `- ${path}`), truncated: false };
  const overflow = paths.length - max;
  return {
    lines: [...paths.slice(0, max).map((path) => `- ${path}`), `- … ${overflow} more path(s) omitted from this bounded list`],
    truncated: true,
  };
}

// ── worker prompt ────────────────────────────────────────────────────────────

/**
 * Build the in-place executor prompt. Absolute source paths are deliberately
 * NOT rewritten: the workspace is the launch-selected root itself, and the
 * task text may legitimately reference it or other authorized locations. The
 * prompt makes the write-where-you-stand and no-recursion contracts
 * authoritative. Mirrors the delegated-worker prompt structure of
 * src/execution/wave-worker.ts for the in-place kind (#220).
 */
export function buildInPlacePrompt(task: WaveWorkerTask, workspaceRoot: string): string {
  return [
    `You are the in-place implementation executor for one bounded task. Your current working directory is the designated task workspace: ${workspaceRoot}`,
    "Work directly in this workspace: inspect it, implement the requested change (creating files, repositories, or subdirectories there as the task requires), and verify it as the harness worker contract below requires.",
    "Do not broaden the task, and do not modify files unrelated to it.",
    "",
    "In-place workspace contract (authoritative):",
    "This workspace may be any directory the launch selected — the primary workspace, an empty folder, or a checkout prepared for this task. Git is not required here.",
    "Everything you write stays exactly where you write it. There is no wave capture, no candidate commit, no review gate before your writes, and no rollback: your writes and any external side effects (network or API actions, installs, processes, writes outside this workspace) happen where performed, immediately.",
    "Never launch child subtasks and never delegate this work: no subtask tools are available here, and simulating or working around that absence is forbidden.",
    "If the workspace is a Git repository, keep your output as ordinary working-tree files and leave history management to the orchestrator: do not commit, push, or alter branch or worktree ownership metadata. Creating a new repository here (git init, or a fresh clone the task genuinely requires) is allowed.",
    "An own reviewer runs after your turn settles using the task's captured evidence method. That review is post-hoc — it cannot gate your writes or undo anything you or others did.",
    "",
    "Workspace snapshot disclosure:",
    task.reviewEvidencePolicy?.toolOnly
      ? "Review uses retained observed-tool evidence and bounded candidate after-content, not a whole-workspace/Git snapshot. Missing observations are disclosed; summaries remain claims, never proof of no effects."
      : "Snapshot review normally compares against a bounded baseline (plus observed Git HEAD where applicable). Snapshot omissions and any actual warning-bearing fallback to tool evidence are disclosed; a later recovery baseline never certifies earlier work.",
    "",
    renderInPlaceTask(task),
    "",
    renderWorkerContractForWorker("inplace"),
  ].join("\n");
}

function renderInPlaceTask(task: WaveWorkerTask): string {
  const lines = [
    `Subtask: ${task.title}`,
    "",
    task.instructions,
    "",
    "Acceptance criteria:",
    ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    ...(task.relevantContext ? ["", "Relevant context:", task.relevantContext] : []),
  ];
  if (task.authoritativeUpdates?.length) {
    lines.push(
      "",
      "Acknowledged task updates (authoritative, in delivery order):",
      "Later updates supersede any conflicting original instruction or acceptance criterion.",
      ...task.authoritativeUpdates.map((item) => `- [${item.action}:${item.instructionId}] ${item.instruction}`),
    );
  }
  return lines.join("\n");
}

/** Continuation disclosure for an in-place resume (#220). Truthful about what the harness does and does not know. */
export function buildInPlaceContinuationDisclosure(resumedSession: boolean): string {
  return [
    "In-place continuation (explicitly dispatched):",
    "This turn runs in exactly the same launch-selected workspace the previous executor turn used. The harness did not recreate, reset, clean, or checkpoint it: its current contents are as the previous turn left them, including anything other writers changed meanwhile.",
    "The harness holds no checkpoint of this workspace. Prior writes and external side effects were already performed and are not rolled back by this continuation or by review.",
    resumedSession
      ? "Your previous executor session is being resumed."
      : "This is a fresh executor session: the previous executor's conversation, reasoning, and any other hidden session state are not available. Rely on the task text, the continuation instruction, and the current workspace contents.",
    "The continuation instruction below is authoritative. Apply only what is needed; do not repeat completed work or undo it.",
    // A fresh session always receives the full worker prompt, whose harness
    // worker contract already carries the correction rule (#760).
    ...(resumedSession ? [WORKER_CORRECTION_RULE] : []),
  ].join("\n");
}
