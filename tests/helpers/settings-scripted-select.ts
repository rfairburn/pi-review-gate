/**
 * Shared cursor driver for the settings suites' scripted plain selectors.
 *
 * It owns only the selection script: the cursor, exhaustion check, Escape,
 * exact-before-prefix matching, and the optional Ctrl+S save-control latch.
 * Each suite keeps its own UI setup, show capture, text fields, notices,
 * probes, and assertions. `onShow` runs before the exhaustion check (and
 * before the cursor advances), so capture timing and whether a suite aliases
 * or copies the option list stay with that suite. The optional failure-message
 * builders preserve each suite's existing failure text.
 */
import assert from "node:assert/strict";
import type { SettingsSaveControl } from "../../src/settings/menu";

/** One scripted selection: an exact option, an option prefix, Escape, or Ctrl+S. */
export type SettingsScriptedSelectStep = string | undefined | { ctrlS: true };

export interface SettingsScriptedSelectOptions {
  steps: readonly SettingsScriptedSelectStep[];
  /** Called at select time, before the exhaustion check and cursor advance. */
  onShow?: (title: string, options: string[]) => void;
  /** Supplies the live save control when this suite supports Ctrl+S steps. */
  getSaveControl?: () => SettingsSaveControl | undefined;
  unexpectedSelectionMessage?: (title: string, options: string[]) => string;
  missingSelectionMessage?: (step: string, options: string[]) => string;
}

export interface SettingsScriptedSelect {
  select(title: string, options: string[]): Promise<string | undefined>;
  remaining(): number;
}

export function createSettingsScriptedSelect(options: SettingsScriptedSelectOptions): SettingsScriptedSelect {
  let index = 0;
  const unexpectedSelectionMessage = options.unexpectedSelectionMessage
    ?? ((_title: string, shown: string[]) => `unexpected extra selection: ${shown.join(" | ")}`);
  const missingSelectionMessage = options.missingSelectionMessage
    ?? ((step: string, shown: string[]) => `missing selection ${step}: ${shown.join(" | ")}`);
  return {
    select: async (title, shown) => {
      options.onShow?.(title, shown);
      assert.ok(index < options.steps.length, unexpectedSelectionMessage(title, shown));
      const step = options.steps[index++];
      if (step === undefined) return undefined;
      if (typeof step === "object") {
        const saveControl = options.getSaveControl?.();
        assert.ok(saveControl, "the settings transaction attaches a save control");
        saveControl.saveRequested = true;
        return undefined;
      }
      const match = shown.find((option) => option === step) ?? shown.find((option) => option.startsWith(step));
      assert.ok(match !== undefined, missingSelectionMessage(step, shown));
      return match;
    },
    remaining: () => options.steps.length - index,
  };
}
