/**
 * Live-keybinding wiring for the host's chat editor (issue #185).
 *
 * This module does not create or theme editors. The shared native editor
 * bridge (src/native-editor-bridge.ts) owns editor acquisition: the running Pi
 * host constructs the one instance through its public editor-factory seam,
 * with its own TUI, theme, and keybindings, and both the /review-settings text
 * fields and the AskUserQuestion free-text row use that instance. What remains
 * here is how those surfaces reach the user's live keybindings:
 *
 * - {@link pointHostEditorModuleAtLiveKeybindings} (native editor bridge)
 *   points the standalone pi-tui module's global keybinding state at the live
 *   manager the host injects (since pi >= 0.86 the bundled chunk keeps a fresh
 *   default-only copy — same strategy as src/settings/menu.ts).
 * - {@link resolveLiveKeybindings} (question list) picks the effective
 *   KeybindingsManager: the injected live manager first, then the provider
 *   module's own default resolution; without either, no key can be interpreted
 *   and every press is ignored.
 */

import { isRecord } from "./record-guard";

/**
 * The host pi-tui keybinding surface these helpers need. A provider may expose
 * any subset; the corresponding wiring then simply does not apply.
 */
export interface HostEditorProvider {
  /** The loaded module's public setKeybindings(); see pointHostEditorModuleAtLiveKeybindings. */
  setKeybindings?(keybindings: unknown): void;
  /** The module-global KeybindingsManager (default resolution). */
  getKeybindings?(): { matches?(data: string, keybinding: string): boolean } | undefined;
}

/**
 * Points the provider module's global keybinding state at the live
 * KeybindingsManager the host injected into the custom component. Best-effort
 * and idempotent per component open: a failing sync must not break the
 * component (the injected manager still drives it).
 */
export function pointHostEditorModuleAtLiveKeybindings(
  provider: HostEditorProvider | undefined,
  injected: unknown,
): void {
  if (typeof provider?.setKeybindings !== "function" || !isLiveKeybindingsManager(injected)) return;
  try {
    provider.setKeybindings(injected);
  } catch {
    // Best-effort; the injected manager still drives the component.
  }
}

/**
 * Resolves the effective KeybindingsManager for a custom component: the
 * host-injected live manager (built-in defaults plus the user's
 * keybindings.json) first, then the provider module's own default
 * resolution; without either, no key can be interpreted and every press is
 * ignored.
 */
export function resolveLiveKeybindings(
  injected: unknown,
  provider: HostEditorProvider | undefined,
): { matches(data: string, keybinding: string): boolean } {
  const candidates: unknown[] = [injected];
  if (typeof provider?.getKeybindings === "function") {
    try {
      candidates.push(provider.getKeybindings());
    } catch {
      // Keep the chain moving; the fallback is best-effort.
    }
  }
  for (const candidate of candidates) {
    if (isRecord(candidate) && typeof candidate.matches === "function") {
      const matches = candidate.matches.bind(candidate);
      return { matches: (data, keybinding) => Boolean(matches(data, keybinding)) };
    }
  }
  return { matches: () => false };
}

/** True only for a real KeybindingsManager instance (live defaults + overrides). */
function isLiveKeybindingsManager(value: unknown): boolean {
  return isRecord(value) && typeof value.matches === "function";
}
