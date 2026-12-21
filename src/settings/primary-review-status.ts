import { automaticPrimaryReviewEnabled, effectiveReviewSettings, type EffectiveReviewSettings, type ReviewGateConfig } from "../config";

/** Owner-local launch observations. No session identities or provider queries. */
export type NativeReviewHooks = () => readonly {
  backend: "claude" | "codex";
  prepared: boolean;
  observed: boolean;
}[] | undefined;

/** With no prior settings, describe the local host at menu entry. Otherwise
 * report just the changed switches after a successful apply or save. */
export function primaryReviewStatus(
  before: EffectiveReviewSettings | undefined, after: ReviewGateConfig,
  target: "session" | "disk" | "both", readHooks?: NativeReviewHooks,
): string {
  const saved = effectiveReviewSettings(after);
  const notes: string[] = [];
  const noReviewers = saved.primaryReviewers.length === 0;
  if (before && before.primaryEnabled !== saved.primaryEnabled) {
    const status = !saved.primaryEnabled ? "disabled" : !automaticPrimaryReviewEnabled(after, "pi") ? "disabled by master setting"
      : noReviewers ? "no primary reviewers selected" : target === "disk" ? "On" : "active";
    notes.push(`Pi: ${status}${target === "disk" ? " for new sessions; running Pi sessions unchanged" : " in this session"}.`);
  }
  if (before && before.primaryClaudeCodeEnabled === saved.primaryClaudeCodeEnabled && before.primaryCodexEnabled === saved.primaryCodexEnabled) {
    return notes.join(" ");
  }
  if (target === "session") return [...notes, "Hosted sessions unchanged; save to disk to change their settings."].join(" ");
  let hooks: ReturnType<NativeReviewHooks>;
  try { hooks = readHooks?.(); } catch { /* A confirmed save stands even if live status is unavailable. */ }
  for (const [provider, label, key] of [["claude", "Claude Code", "primaryClaudeCodeEnabled"], ["codex", "Codex", "primaryCodexEnabled"]] as const) {
    if (before?.[key] === saved[key]) continue;
    const rows = hooks?.filter(row => row.backend === provider);
    if (!before && !rows?.length) continue;
    if (!automaticPrimaryReviewEnabled(after, provider)) {
      notes.push(`${label}: ${saved[key] ? "On, disabled by master setting" : before ? "disabled from the next hook" : "disabled"}.`);
      continue;
    }
    const states: string[] = [];
    if (!rows) states.push("applies at the next review hook; relaunch required for sessions without review hooks");
    else if (!rows.length) states.push("takes effect at launch");
    else {
      const missing = rows.filter(row => !row.prepared).length;
      const waiting = rows.filter(row => row.prepared && !row.observed).length;
      const live = rows.length - missing - waiting;
      if (missing) states.push(`relaunch required (${missing})`);
      if (waiting) states.push(`awaiting first review hook (${waiting})`);
      if (live) states.push(`${noReviewers ? "hooks available" : "active from the next hook"} (${live})`);
    }
    if (noReviewers) states.push("no primary reviewers selected");
    notes.push(`${label}: On saved — ${states.join(", ")}.`);
  }
  return notes.join(" ");
}
