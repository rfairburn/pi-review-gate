/**
 * Direct operating-mode cycling hotkey (issues #20, #917). The registered
 * handler advances THIS ACTIVATION's live operating mode by one (wrapping,
 * no selector and no confirmation popup) and then runs the single shared
 * operating-mode transition (status indicator, notice, deferred tool
 * reapply). The shortcut is session-only: it never writes the config file.
 * The live mode seeds the next /review-settings transaction, where an
 * explicit Save persists it. It changes only the operating mode: reviewer
 * selections, captured work, and running subtasks are untouched. There is
 * deliberately no model-facing tool for changing modes.
 */
import { type OperatingMode, type ReviewGateConfig } from "./config";
import { findOccupiedHostBindings } from "./host-keybindings";
import { nextOperatingMode } from "./operating-mode";
import { sendNotice } from "./pi";

export interface ModeCycleShortcutInput {
  pi: unknown;
  /** This activation's live config; the shortcut mutates only operatingMode. */
  config: ReviewGateConfig;
  /** The single shared operating-mode transition used by settings saves. */
  applyModeTransition: (previous: OperatingMode, noticeTarget: unknown) => Promise<void>;
}

/** Describe the cycle without implying a popup: the hotkey advances directly. */
const CYCLE_DESCRIPTION = "Cycle the review gate operating mode directly (execute → orchestrate → plan-research → execute)";

export function registerModeCycleShortcut(input: ModeCycleShortcutInput): boolean {
  if (
    !isRecord(input.pi)
    || typeof input.pi.registerShortcut !== "function"
    || !isRecord(input.config)
    || typeof input.config.modeCycleShortcut !== "string"
  ) {
    return false;
  }
  const shortcut = input.config.modeCycleShortcut;
  const occupancy = findOccupiedHostBindings(shortcut);
  if (occupancy.resolved && occupancy.bindings.length > 0) {
    // Never steal a known host binding: the colliding built-in bindings are
    // named and the hotkey is simply not registered, so the built-in action
    // keeps working exactly as before. Conflicts with other extensions are
    // not detectable here (Pi reports those itself at startup) and are not
    // claimed to be.
    void sendNotice(
      input.pi,
      `review gate: mode cycle hotkey '${shortcut}' is also used by built-in Pi binding(s) (${occupancy.bindings.join(", ")}); the hotkey was not registered — pick a different key in /review-settings (it takes effect after /reload)`,
    );
    return false;
  }
  // The cycle queue is scoped to this registration, not module state: each
  // activation owns its own live config and its own ordering, so presses in
  // one activation never serialize behind another activation's pending
  // transition.
  let pendingCycle: Promise<void> = Promise.resolve();
  input.pi.registerShortcut(shortcut, {
    description: CYCLE_DESCRIPTION,
    handler: async (ctx: unknown) => {
      // Serialize the complete cycle operation within THIS registration: one
      // press's mutate → transition sequence finishes before the next press
      // starts, so a press's status, notice, and tool reapply never overlap
      // another's and each press advances from the mode the previous press
      // left behind. `config` remains the sole mode state; the queue only
      // orders operations.
      const run = pendingCycle.then(() => cycleOperatingMode(input, ctx));
      pendingCycle = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  });
  return true;
}

async function cycleOperatingMode(input: ModeCycleShortcutInput, noticeTarget: unknown): Promise<void> {
  const previous = input.config.operatingMode;
  input.config.operatingMode = nextOperatingMode(previous);
  await input.applyModeTransition(previous, noticeTarget);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
