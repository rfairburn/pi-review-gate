/**
 * Shared retained exact-name multi-select mechanics for the tool settings
 * pickers (issue #1456).
 *
 * The deny and audit pickers have different policy: what a check means, which
 * names are visible, which names can be toggled, and what happens when a
 * picker is left. This module owns only the interaction that both need:
 * inventory plus unavailable rows, a persistent Back row, the searchable
 * retained selector, per-picker query/cursor state, and exact-name toggling.
 * Policy callbacks stay in the callers so neither feature inherits the other's
 * rules.
 */
import { compactToolPurpose } from "../tool-inventory";
import type { DraftSlot } from "./draft";
import { retainedDenySelect, type DenyPickerRow } from "./deny-picker";
import type { UiContext } from "./ui";

/** Policy supplied by one tool-name picker; no selection state is shared. */
export interface RetainedToolNamePickerPolicy {
  /** The title for the current staged value. */
  title(current: readonly string[]): string;
  /** The right-hand checked/unchecked (or infrastructure) row marker. */
  marker(name: string, checked: boolean): string;
  /** Whether a name may appear as an inventory or unavailable row. */
  isNameVisible?(name: string): boolean;
  /** Whether Enter may toggle a name; visible informational rows may opt out. */
  canToggle?(name: string): boolean;
  /** Optional policy notice when a visible row cannot be toggled. */
  onToggleRejected?(ui: UiContext, name: string): Promise<void>;
  /**
   * Called after Back or cancellation. `opening` is the value captured when
   * this picker opened, for policy-specific rollback such as an empty audit
   * subset. The shared loop returns after this callback.
   */
  onExit?(
    ui: UiContext,
    current: readonly string[],
    opening: readonly string[],
  ): Promise<void>;
}

/**
 * Run one retained exact-name picker over a shared draft slot.
 *
 * The opening value is snapshotted for the exit policy, while `lastKey` and
 * `query` remain local to this invocation. Thus a toggle redraw retains the
 * selected row and query, but re-entering either picker starts with fresh
 * local UI state. The selected value itself continues to use the caller's
 * single draft slot and is replaced, never mutated in place.
 */
export async function selectRetainedToolNames(
  ui: UiContext,
  names: DraftSlot<string[]>,
  choices: readonly { name: string; description?: string }[],
  retained: readonly string[],
  policy: RetainedToolNamePickerPolicy,
): Promise<void> {
  const opening = [...names.get()];
  let lastKey: string | undefined;
  let query = "";
  while (true) {
    const current = names.get();
    const visibleChoices = choices.filter((choice) => policy.isNameVisible?.(choice.name) !== false);
    const available = new Set(visibleChoices.map((choice) => choice.name));
    const absent: string[] = [];
    const seenAbsent = new Set<string>();
    for (const name of [...retained, ...current]) {
      if (policy.isNameVisible?.(name) === false || available.has(name) || seenAbsent.has(name)) continue;
      seenAbsent.add(name);
      absent.push(name);
    }
    const rows: DenyPickerRow[] = [
      ...visibleChoices.map((choice) => ({
        key: `tool:${choice.name}`,
        label: `${choice.name}${choice.description ? ` (${compactToolPurpose(choice.description)})` : ""}  ${policy.marker(choice.name, current.includes(choice.name))}`,
        searchText: choice.name,
      })),
      ...absent.map((name) => ({
        key: `tool:${name}`,
        label: `${name} [not currently available]  ${policy.marker(name, current.includes(name))}`,
        searchText: name,
      })),
      // Back remains reachable under every query, including a no-match view.
      { key: "back", label: "Back", searchText: "back", alwaysVisible: true },
    ];
    const result = await retainedDenySelect(ui, {
      title: policy.title(current),
      rows,
      query,
      initialKey: lastKey,
    });
    query = result.query;
    if (result.key !== undefined && result.key !== "back") {
      lastKey = result.key;
      if (result.key.startsWith("tool:")) {
        const name = result.key.slice("tool:".length);
        if (policy.canToggle?.(name) === false) {
          await policy.onToggleRejected?.(ui, name);
        } else {
          names.set(current.includes(name)
            ? current.filter((candidate) => candidate !== name)
            : [...current, name]);
        }
      }
      continue;
    }
    await policy.onExit?.(ui, current, opening);
    return;
  }
}
