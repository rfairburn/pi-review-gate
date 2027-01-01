/**
 * The sidebar's one-line search query: a native pi-tui Input opened through the
 * host's own factory, its native action matching, hints, drawn row, and caret
 * placement. The Saved picker and the New form's Host list each own one.
 *
 * Every function works on the query input it is given and keeps no state. An
 * injected input that throws costs only the affected key, hint, row, or press.
 */
import { getKeybindings, Input, matchesKey, type KeyId } from "pi-session-host-tui";

import {
  completeNativeMouseEvent,
  hostCaretEvent,
  nativeMouseHandled,
  routeNativeTextFieldMouse,
  type NativeTextFieldRegion,
} from "../text-field-mouse";
import type { SidebarSavedPickerAction, SidebarSavedQueryInput } from "./sidebar-saved-types";
import { formatSavedKeyHint, projectSavedQueryLine } from "./sidebar-saved-view";

const DEFAULT_ACTION_KEYS: Readonly<Record<SidebarSavedPickerAction, readonly string[]>> = {
  "tui.select.confirm": ["enter"],
  "tui.select.cancel": ["escape", "ctrl+c"],
  "tui.select.up": ["up"],
  "tui.select.down": ["down"],
  "app.session.delete": ["ctrl+d"],
  "app.session.deleteNoninvasive": ["ctrl+backspace"],
};

function defaultActionMatch(data: string, action: SidebarSavedPickerAction): boolean {
  let manager: ReturnType<typeof getKeybindings> | undefined;
  try { manager = getKeybindings(); } catch { /* native defaults below */ }
  if (manager !== undefined) {
    try {
      const source = manager as unknown as { matches(data: string, action: string): boolean; getDefinition?: (id: string) => unknown };
      if (source.getDefinition?.(action) !== undefined) return source.matches(data, action);
    } catch { /* use a bounded default action chord */ }
  }
  return (DEFAULT_ACTION_KEYS[action] ?? []).some((key) => matchesKey(data, key as KeyId));
}

function createDefaultQueryInput(): SidebarSavedQueryInput {
  const input = new Input();
  input.focused = true;
  return {
    getValue: () => input.getValue(),
    handleInput: (data) => input.handleInput(data),
    handleMouse: (event) => input.handleMouse(completeNativeMouseEvent(event)),
    render: (width) => input.render(width),
    matches: defaultActionMatch,
    keys: (action) => {
      let manager: ReturnType<typeof getKeybindings> | undefined;
      try { manager = getKeybindings(); } catch { /* native defaults below */ }
      try {
        const getKeys = (manager as unknown as { getKeys?: (id: string) => string[] } | undefined)?.getKeys;
        const keys = getKeys?.call(manager, action);
        if (Array.isArray(keys) && keys.length > 0) return keys;
      } catch { /* use the built-in Pi defaults */ }
      return DEFAULT_ACTION_KEYS[action] ?? [];
    },
    dispose: () => {
      input.focused = false;
      input.setValue("");
    },
  };
}

/** A fresh blank query: the host's own input, or Pi's default one with a notice. */
export function openQueryInput(
  create: (() => SidebarSavedQueryInput) | undefined,
): { readonly input: SidebarSavedQueryInput; readonly notice: string | undefined } {
  try {
    const input = create?.() ?? createDefaultQueryInput();
    return { input, notice: input.notice };
  } catch {
    return {
      input: createDefaultQueryInput(),
      notice: "Native query input is unavailable; using Pi's default keys",
    };
  }
}

/** True when this chunk is the action's configured native key; a failing matcher matches nothing. */
export function queryInputMatches(
  input: SidebarSavedQueryInput | undefined,
  data: string,
  action: SidebarSavedPickerAction,
): boolean {
  try {
    return input?.matches(data, action) ?? defaultActionMatch(data, action);
  } catch {
    return false;
  }
}

/** The action's matcher bound to this exact input, so a held key outlives the picker that read it. */
export function queryInputMatcher(
  input: SidebarSavedQueryInput | undefined,
  action: SidebarSavedPickerAction,
): (data: string) => boolean {
  return input === undefined
    ? (data) => defaultActionMatch(data, action)
    : (data) => input.matches(data, action);
}

/** The action's configured keys as hint text, or the fallback when the input reports none. */
export function queryInputKeyHint(
  input: SidebarSavedQueryInput | undefined,
  action: SidebarSavedPickerAction,
  fallback: string,
): string {
  try {
    const keys = input?.keys?.(action);
    if (keys !== undefined && keys.length > 0) return formatSavedKeyHint(keys);
  } catch { /* render a truthful native default if the manager is unavailable */ }
  return fallback;
}

/** The query's drawn row, its cursor, and its native source when columns survived unchanged. */
export function renderQueryInputLine(
  input: SidebarSavedQueryInput | undefined,
  cols: number,
  row: number,
): ReturnType<typeof projectSavedQueryLine> {
  let rendered: string[];
  try { rendered = input?.render(cols) ?? []; } catch { rendered = []; }
  return projectSavedQueryLine(rendered, cols, row);
}

/** Native caret placement, only while the input's current render is still the drawn row. */
export function placeQueryInputCaret(
  input: SidebarSavedQueryInput,
  source: string,
  region: NativeTextFieldRegion,
  column: number,
  row: number,
  cols: number,
  rows: number,
): boolean {
  if (typeof input.handleMouse !== "function") return false;
  let current: string | undefined;
  try { current = input.render(cols)[0]; } catch { return false; }
  if (current !== source) return false;
  return nativeMouseHandled(routeNativeTextFieldMouse(
    { handleMouse: (event) => input.handleMouse?.(event) },
    hostCaretEvent("input", column, row, cols, rows), region,
  ));
}
