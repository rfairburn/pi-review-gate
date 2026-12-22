/**
 * Review layer selection for the settings menu: the automatic-review
 * toggles and one reviewer set per layer (primary, subtask), staged as
 * plain draft values, plus the reviewer-selection helpers shared with the
 * scheduled-task review overrides and the save-time validation.
 */
import {
  externalAgentSupportsReview,
  effectiveReviewEvidenceSettings,
  type EffectiveReviewEvidenceSettings,
  type ActiveReviewerSelection,
  type ExternalAgentConfig,
} from "../config";
import { evidenceMethodLabel, TOOLS_ONLY_LABEL, WORKSPACE_CHANGES_LABEL } from "../review-evidence";
import { draftSlot, type DraftSlot } from "./draft";
import type { ScopedModelChoice } from "./models";
import { alignedSettingsRows, notify, withSettingsSectionHelp, type SettingsSectionHelp, type UiContext } from "./ui";
import { effectiveThinkingLevel, selectThinkingLevel, thinkingLevelLabel } from "./thinking";
import { retainedSelect } from "./menu";

/**
 * The Review submenu's help (issue #653): the full native description Pi
 * shows on entry, and the concise summary a single-notice host (the sidebar)
 * shows instead, pointing to the canonical docs that carry every detail.
 */
const REVIEW_SECTION_HELP: SettingsSectionHelp = {
  full: "Automatic primary review is one toggle per provider: Automatic primary review (Pi) covers the primary assistant's own changes (one policy shared by Execute and Orchestrate), while Automatic primary review (Claude Code) and Automatic primary review (Codex) turn on automatic review of a hosted native Claude Code or Codex sidebar row's own top-level changes with the primary reviewer set. The three are independent, the two native ones default Off, and each needs the master Review switch On: sessions launched without review hooks require a relaunch to enable review. Sessions with hooks use saved changes at the next review hook. In a narrow pane these three rows display as Primary (Pi), Primary (Claude Code), and Primary (Codex): the same rows with the same states. Automatic subtask review covers subtask results before ordinary accepted landing. The toggles control automatic review only — /review-now and /ask-reviewer stay available while reviewers remain selected, and a saved Off stops automatic review for that layer once saved. Reviewing landed changes adds only unreviewed subtask landings to the primary review window instead of checkpointing them out; a subtask landing that passed its own review keeps today's checkpoint/bypass and is not redundantly re-reviewed by the primary review. It applies to each provider whose automatic primary review is on, and is inactive while all three are off. Review timing stays model idle — the landed toggle governs inclusion in the review window, never instant review. Each layer has its own reviewer set from the same reviewer catalog.",
  summary: "Review: per-provider automatic primary review toggles (Pi, Claude Code, Codex), automatic subtask review, landed-change inclusion, and one reviewer set per layer. The native toggles turn on automatic review of hosted Claude Code and Codex rows and need the master Review switch On; sessions without review hooks require a relaunch to enable review. Otherwise changes apply at the next review hook. Details: docs/settings.md#review-settings (Reviewers).",
};

/** The Evidence methods help: full native text and its concise single-notice summary. */
const EVIDENCE_SECTION_HELP: SettingsSectionHelp = {
  full: `Evidence methods only — the three scope choices do not disable review, change operating mode, or select reviewers. Each scope is independent. ${WORKSPACE_CHANGES_LABEL} adds whole-workspace snapshot/diff review evidence; ${TOOLS_ONLY_LABEL} omits that whole-workspace evidence. Both retain bounded tool calls/results, observed file content and per-file tool-observation diffs, task/assistant context, and reviewer read access. Mandatory construction, checkpoint, and landing verification is unchanged. Enter cycles the method. Snapshot-failure fallback defaults On: if review snapshot evidence is unavailable, use ${TOOLS_ONLY_LABEL} with a warning where supported. Off warns that the affected work is unreviewed without a substitute review; it does not permit unreviewed landing. Checkpoint cleanup failures warn without invalidating valid review results. Navigation only stages choices; root Escape applies for the session, Save/Ctrl+S persists, and Cancel discards.`,
  summary: "Evidence methods: Enter cycles each scope's review evidence; these choices never disable review or select reviewers. Details: docs/settings.md#evidence-methods.",
};

/** Staged state of the Review submenu (issue #175); draft-only until Save. */
export interface ReviewSectionState {
  primaryReviewers: ActiveReviewerSelection[];
  subtaskReviewers: ActiveReviewerSelection[];
  primaryEnabled: boolean;
  subtaskEnabled: boolean;
  /** Automatic review of a hosted native Claude Code row's own top-level changes; independent of `primaryEnabled`. */
  primaryClaudeCodeEnabled: boolean;
  /** Automatic review of a hosted native Codex row's own top-level changes; independent of `primaryEnabled`. */
  primaryCodexEnabled: boolean;
  reviewLandedChanges: boolean;
  evidence?: EffectiveReviewEvidenceSettings;
}

/**
 * The Review submenu (issue #175): the automatic-review toggles plus one
 * reviewer set per layer, picked from the existing reviewer catalog. Saved
 * choices take effect for automatic reviews after Save; automatic primary
 * review is one toggle per provider (Pi, Claude Code, Codex) and every layer
 * may be Off. The toggles control automatic review only: manual
 * `/review-now` and `/ask-reviewer` stay usable while reviewers remain
 * selected, and no model-controlled path reaches this menu. Review timing
 * stays model idle — the landed-changes toggle governs
 * which subtask landings are included in the primary review window, never
 * instant review: On adds only unreviewed subtask landings to the primary
 * window, while a subtask landing that passed its own review keeps today's
 * checkpoint/bypass and is not redundantly re-reviewed — and nothing is ever
 * fabricated as a pass.
 *
 * Like every other submenu, this one edits the transaction's shared `state`
 * sub-holder directly (issue #723): an accepted toggle, reviewer change, or
 * evidence method is staged while its own screen is still drawn, and the root
 * has no copy of this slice to adopt on return.
 */
export async function selectReviewSection(
  ui: UiContext,
  state: ReviewSectionState,
  agents: ExternalAgentConfig[],
  scoped: ScopedModelChoice[],
  /**
   * Keep each existing reviewer's stored reasoning representation when a
   * reasoning edit is a no-op (see selectReviewers). Default off keeps every
   * existing caller unchanged.
   */
  preserveCurrentThinking = false,
  liveStatus = "",
): Promise<void> {
  const totalChoices = scoped.length + agents.filter(externalAgentSupportsReview).length;
  const help = liveStatus ? {
    full: `${liveStatus} ${REVIEW_SECTION_HELP.full}`,
    summary: `${liveStatus} ${REVIEW_SECTION_HELP.summary}`,
  } : REVIEW_SECTION_HELP;
  return await withSettingsSectionHelp(ui, help, async () => {
    // Caller-local last selection for this loop only (issue #140).
    let lastKey: string | undefined;
    while (true) {
      // Label width is a hard constraint on what the operator can SEE, not
      // cosmetics: every value is drawn after the longest label in this
      // submenu, and a host that renders the menu in a narrow pane (the
      // session-host sidebar) clips the row before its value. So the submenu
      // keeps the canonical labels — the plain selector's and every wide
      // render's — and carries a compact aligned variant that the shared menu
      // swaps in only for a narrower custom render (#736). Identity is
      // unaffected either way: the rows, their order, and their toggle keys are
      // the same in both variants.
      const providers = [
        { key: "primaryToggle", name: "Pi", enabled: state.primaryEnabled },
        { key: "primaryClaudeCodeToggle", name: "Claude Code", enabled: state.primaryClaudeCodeEnabled },
        { key: "primaryCodexToggle", name: "Codex", enabled: state.primaryCodexEnabled },
      ] as const;
      const entries = [
        ...providers.map(({ name, enabled }) => [`Automatic primary review (${name})`, enabled ? "On" : "Off"] as const),
        ["Automatic subtask review", state.subtaskEnabled ? "On" : "Off"],
        ["Review landed changes", state.reviewLandedChanges
          ? providers.some(({ enabled }) => enabled) ? "On" : "On · inactive (automatic primary review is off)"
          : "Off"],
        ["Primary reviewers", `${state.primaryReviewers.length}/${totalChoices} selected`],
        ["Subtask reviewers", `${state.subtaskReviewers.length}/${totalChoices} selected`],
      ] as const;
      // The three provider rows align as their own group, and every existing
      // row keeps the shorter value column the compact layout uses. Aligning
      // the whole submenu to the longest canonical provider label instead would
      // push the existing rows' values past what a narrow sidebar pane draws:
      // a saved landed-changes row would show only "On" where its
      // "On · inactive (automatic primary review is off)" still fits, and
      // both reviewer counts would truncate (#736).
      const compact = alignedSettingsRows(entries.map(([label, value], index) => {
        const provider = providers[index];
        return [provider === undefined ? label : `Primary (${provider.name})`, value] as const;
      }));
      const full = [
        ...alignedSettingsRows(entries.slice(0, providers.length)),
        ...compact.slice(providers.length),
      ];
      const keys = [...providers.map(({ key }) => key), "subtaskToggle", "landed", "primaryReviewers", "subtaskReviewers"];
      const choice = await retainedSelect(ui, {
        title: "Review",
        // 38 columns for the longest label, 2 for spacing, 3 for Off, and
        // 4 reserved by the native SelectList before it clips the label.
        compactBelowWidth: 47,
        rows: [
          ...keys.map((key, index) => ({ key, label: full[index]!, compactLabel: compact[index]! })),
          { key: "evidence", label: "Evidence methods" },
          { key: "back", label: "Back" },
        ],
        initialKey: lastKey,
      });
      if (!choice || choice === "back") return;
      lastKey = choice;
      if (choice === "evidence") {
        await selectReviewEvidence(ui, draftSlot(state, "evidence"));
        continue;
      }
      if (choice === "primaryToggle") {
        state.primaryEnabled = !state.primaryEnabled;
        continue;
      }
      if (choice === "primaryClaudeCodeToggle") {
        state.primaryClaudeCodeEnabled = !state.primaryClaudeCodeEnabled;
        continue;
      }
      if (choice === "primaryCodexToggle") {
        state.primaryCodexEnabled = !state.primaryCodexEnabled;
        continue;
      }
      if (choice === "subtaskToggle") {
        state.subtaskEnabled = !state.subtaskEnabled;
        continue;
      }
      if (choice === "landed") {
        if (!providers.some(({ enabled }) => enabled)) {
          await notify(ui, "Reviewing landed changes is inactive while automatic primary review is off; turn it on for Pi, Claude Code or Codex first.", "info");
          continue;
        }
        state.reviewLandedChanges = !state.reviewLandedChanges;
        continue;
      }
      if (choice === "primaryReviewers") {
        await selectReviewers(ui, draftSlot(state, "primaryReviewers"), agents, scoped, preserveCurrentThinking);
        continue;
      }
      if (choice === "subtaskReviewers") {
        await selectReviewers(ui, draftSlot(state, "subtaskReviewers"), agents, scoped, preserveCurrentThinking);
        continue;
      }
    }
  });
}

/** Draft-only evidence controls; runtime effects belong to the root apply boundary. */
async function selectReviewEvidence(
  ui: UiContext,
  evidence: DraftSlot<EffectiveReviewEvidenceSettings | undefined>,
): Promise<void> {
  return await withSettingsSectionHelp(ui, EVIDENCE_SECTION_HELP, async () => {
    let lastKey: string | undefined;
    while (true) {
      const current = evidence.get() ?? effectiveReviewEvidenceSettings({});
      const fields = [
        ["primaryToolOnly", "Primary / top-level"],
        ["worktreeToolOnly", "Isolated worktree"],
        ["inplaceToolOnly", "InPlace"],
        ["snapshotFailureFallback", "Snapshot-failure fallback"],
      ] as const;
      const labels = alignedSettingsRows(fields.map(([field, label]) => [label,
        field === "snapshotFailureFallback" ? current[field] ? "On" : "Off" : evidenceMethodLabel(current[field]),
      ] as const));
      const choice = await retainedSelect(ui, {
        title: "Review evidence methods",
        rows: [...fields.map(([key], index) => ({ key, label: labels[index]! })), { key: "back", label: "Back" }],
        initialKey: lastKey,
      });
      if (!choice || choice === "back") return;
      const field = fields.find(([key]) => key === choice)?.[0];
      if (!field) continue;
      lastKey = field;
      // One write path: the cycled method replaces the staged evidence object on
      // the shared draft holder, so it is staged while this screen is drawn.
      evidence.set({ ...current, [field]: !current[field] });
      if (field === "primaryToolOnly" && !current.primaryToolOnly) {
        await notify(ui,
          `WARNING: Applying Primary / top-level ${WORKSPACE_CHANGES_LABEL} → ${TOOLS_ONLY_LABEL} clears accumulated primary review evidence and starts a new evidence window. This is staged only until root Escape or Save/Ctrl+S; Cancel discards it. ${TOOLS_ONLY_LABEL} → ${WORKSPACE_CHANGES_LABEL} retains evidence and establishes a new snapshot baseline.`,
          "warning");
      }
    }
  });
}

export async function selectReviewers(
  ui: UiContext,
  selected: DraftSlot<ActiveReviewerSelection[]>,
  agents: ExternalAgentConfig[],
  scoped: ScopedModelChoice[],
  /**
   * Keep each existing selection's stored reasoning representation when a
   * reasoning edit is a no-op (Escape, or the row marked current). The picker
   * returns its displayed effective level in that case; without this an
   * omitted level would be materialized as an explicit one. Default off keeps
   * every existing caller exactly as it was.
   */
  preserveCurrentThinking = false,
): Promise<void> {
  // Caller-local last selection for this loop only: keys are the reviewer
  // keys (reasoning rows prefixed), stable across the ✓/✗ label flips, so a
  // toggled row stays highlighted on the re-show (issue #140).
  let lastKey: string | undefined;
  const availableRows = (): Array<{ key: string; value: ActiveReviewerSelection; label: string }> => [
    ...scoped.map((choice) => ({
      key: reviewerKey({ source: "pi", model: choice.model }),
      value: { source: "pi" as const, model: choice.model },
      label: choice.label,
    })),
    ...agents.filter(externalAgentSupportsReview).map((agent) => ({
      key: reviewerKey({ source: "external", id: agent.id }),
      value: { source: "external" as const, id: agent.id },
      label: `${agent.id} [${agent.adapter}]`,
    })),
  ];
  while (true) {
    const selectedReviewers = selected.get();
    const rows = availableRows();
    const availableKeys = new Set(rows.map((row) => row.key));
    const unavailable = selectedReviewers.filter((selection) => !availableKeys.has(reviewerKey(selection)));
    const reasoningRows = rows.flatMap((row) => {
      if (row.value.source !== "pi" || !hasReviewer(selectedReviewers, row.value)) return [];
      const model = row.value.model;
      const selection = selectedReviewers.find((candidate) => reviewerKey(candidate) === row.key);
      const choice = scoped.find((candidate) => candidate.model === model);
      if (!selection || selection.source !== "pi" || !choice) return [];
      const level = effectiveThinkingLevel(selection.thinkingLevel, choice);
      return [{ key: row.key, label: `Reasoning · ${row.label}  ${thinkingLevelLabel(level)}`, selection, choice }];
    });
    const choice = await retainedSelect(ui, {
      title: `Reviewers — Enter toggles — ${selectedReviewers.length}/${rows.length} selected`,
      rows: [
        ...rows.map((row) => ({ key: row.key, label: `${row.label} ${hasReviewer(selectedReviewers, row.value) ? "✓" : "✗"}` })),
        ...unavailable.map((selection) => ({ key: reviewerKey(selection), label: `${reviewerSelectionLabel(selection)} [unavailable] ✓` })),
        ...reasoningRows.map((row) => ({ key: `reasoning:${row.key}`, label: row.label })),
        { key: "enableAll", label: "Enable all" },
        { key: "clearAll", label: "Clear all" },
        { key: "back", label: "Back" },
      ],
      initialKey: lastKey,
    });
    if (!choice || choice === "back") return;
    lastKey = choice;
    if (choice === "enableAll") {
      selected.set(rows.map((row) => {
        if (row.value.source !== "pi") return cloneReviewerSelection(row.value);
        const model = row.value.model;
        const modelChoice = scoped.find((candidate) => candidate.model === model)!;
        const existing = selectedReviewers.find((candidate) => reviewerKey(candidate) === row.key);
        // Enable all is not an edit of an already-selected reviewer: keep its
        // stored representation instead of materializing the fallback.
        if (preserveCurrentThinking && existing?.source === "pi") return cloneReviewerSelection(existing);
        const existingLevel = existing?.source === "pi" ? existing.thinkingLevel : undefined;
        return { ...row.value, thinkingLevel: effectiveThinkingLevel(existingLevel, modelChoice) };
      }));
      continue;
    }
    if (choice === "clearAll") {
      selected.set([]);
      continue;
    }
    const row = rows.find((candidate) => candidate.key === choice);
    const unavailableRow = unavailable.find((candidate) => reviewerKey(candidate) === choice);
    const reasoningRow = reasoningRows.find((candidate) => `reasoning:${candidate.key}` === choice);
    if (reasoningRow) {
      const current = effectiveThinkingLevel(reasoningRow.selection.thinkingLevel, reasoningRow.choice);
      const thinkingLevel = await selectThinkingLevel(ui, reasoningRow.choice, current);
      // No-op reasoning edit: leave the stored representation untouched, so an
      // omitted level never becomes the displayed fallback.
      if (preserveCurrentThinking && thinkingLevel === current) continue;
      selected.set(selectedReviewers.map((candidate) => reviewerKey(candidate) === reviewerKey(reasoningRow.selection)
        ? { ...candidate, thinkingLevel }
        : candidate));
      continue;
    }
    const value = row?.value ?? unavailableRow;
    if (value) {
      if (hasReviewer(selectedReviewers, value)) {
        selected.set(selectedReviewers.filter((candidate) => reviewerKey(candidate) !== reviewerKey(value)));
      } else if (value.source === "pi") {
        const modelChoice = scoped.find((candidate) => candidate.model === value.model);
        const thinkingLevel = modelChoice
          ? await selectThinkingLevel(ui, modelChoice, effectiveThinkingLevel(value.thinkingLevel, modelChoice))
          : value.thinkingLevel;
        selected.set([...selectedReviewers, { ...value, thinkingLevel }]);
      } else {
        selected.set([...selectedReviewers, cloneReviewerSelection(value)]);
      }
    }
  }
}

function reviewerSelectionLabel(selection: ActiveReviewerSelection): string {
  return selection.source === "pi" ? selection.model : selection.id;
}

export function reviewerKey(selection: ActiveReviewerSelection): string {
  return selection.source === "pi" ? `pi:${selection.model}` : `external:${selection.id}`;
}

function hasReviewer(values: ActiveReviewerSelection[], target: ActiveReviewerSelection): boolean {
  return values.some((value) => reviewerKey(value) === reviewerKey(target));
}

function cloneReviewerSelection(value: ActiveReviewerSelection): ActiveReviewerSelection {
  return { ...value };
}

export function materializeReviewerThinking(
  values: ActiveReviewerSelection[],
  scoped: ScopedModelChoice[],
): ActiveReviewerSelection[] {
  return values.map((value) => {
    if (value.source !== "pi") return cloneReviewerSelection(value);
    const choice = scoped.find((candidate) => candidate.model === value.model);
    return choice ? { ...value, thinkingLevel: effectiveThinkingLevel(value.thinkingLevel, choice) } : { ...value };
  });
}
