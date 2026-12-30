/**
 * Retained-selection selector for re-shown settings menus (issue #140).
 *
 * The plain host selector (`ctx.ui.select`) always opens at the first row and
 * exposes no initial-row option (verified in pi 0.85.1: ExtensionUIDialogOptions
 * carries only signal/timeout, and ExtensionSelectorComponent hardcodes
 * selectedIndex = 0). Every settings menu that re-shows after a staged change
 * therefore dropped the user's position on each redraw.
 *
 * This module is the one shared mechanism for all of those loops:
 *
 * - Rows carry a stable logical key (section names, permission fields,
 *   resource/route/reviewer ids) that never changes with displayed state
 *   (On/Off flips, counts, alignment). Each caller stores the last chosen key
 *   locally per loop and passes it back as `initialKey` on the next show.
 * - In an interactive Pi TUI (`mode === "tui"` plus a working `ui.custom`) the
 *   menu renders the host's own pi-tui `SelectList` inside a `Container` with
 *   title, borders, and key hints — tui.md Pattern 1 — and preselects through
 *   the public `SelectList.setSelectedIndex()`, the same mechanism pi's own
 *   settings submenu and theme selector use. Navigation, confirm, and cancel
 *   resolve through the host's live `tui.select.*` keybindings (built-in
 *   defaults plus the user's keybindings.json), so keyboard semantics match
 *   the native selector.
 * - Everywhere else (RPC hosts, print mode, test mocks, a host without the
 *   pi-tui alias) it falls back to the plain `ctx.ui.select` with the same
 *   labels in the same order and maps the returned label back to a key by
 *   first match — byte-identical to the previous label-based dispatch. RPC
 *   hosts keep today's behavior; `custom()` is never required of them.
 *
 * The pi packages are host-provided peers, never hard dependencies: they are
 * loaded with the shared two-step peer loader (src/host-peer-loader.ts, issue
 * #185 — soft require first, then host-relative resolution from the running
 * Pi install, with the agent package's import-only exports resolved through
 * its own package.json main field) and degrade to the plain selector on any
 * failure. pi >= 0.86 runs its bundled chunk with pi-tui inlined, so that
 * standalone module's global keybinding state is a fresh default-only copy
 * rather than the app's live manager: user tui.select.* overrides would not
 * reach an extension-built SelectList on their own. The adapter therefore
 * points the loaded module at the live KeybindingsManager the host injects
 * into every custom component (the public setKeybindings() export), so
 * navigation, confirm, and cancel — and the agent package's keyHint() hint
 * text — resolve exactly as they do in the app. No installed path is
 * hard-coded: the entry is discovered from the running process itself, and
 * anything that cannot be resolved (outside Pi, SEA/binary hosts) degrades to
 * the plain selector.
 *
 * A key that no longer exists in the current rows keeps the default first
 * row: safe, with no invented reorder. Selection position is UI-only state;
 * it is never persisted as a product setting.
 */

import { loadHostPeerModule } from "../host-peer-loader";
import { isRecord } from "../record-guard";
import {
  nativeMouseHandled,
  routeNativeTextFieldMouse,
  type NativeTextFieldRegion,
  type TextFieldMouseEvent,
  type TextFieldMouseResult,
} from "../text-field-mouse";
import { isKeyRelease, isKeyRepeat, matchesKey } from "pi-session-host-tui";

/** One selectable row: a stable logical key plus its rendered label. */
export interface RetainedRow {
  /** Stable identity of the row; must not change with displayed state. */
  key: string;
  /** Label shown to the user; may change between redraws. */
  label: string;
  /**
   * Alternate display text for a narrow rendered menu (#736), chosen by the
   * caller when the full label's value would be clipped away. It changes only
   * what a custom render DISPLAYS: {@link RetainedRow.label} stays the label
   * of the plain selector and of every wide render, and {@link RetainedRow.key}
   * — the row's identity — never changes.
   */
  compactLabel?: string;
}

export interface RetainedSelectInput {
  title: string;
  rows: readonly RetainedRow[];
  /**
   * Use a row's {@link RetainedRow.compactLabel} instead of its label for a
   * custom render narrower than this (issue #736). A menu without it renders
   * its labels at every width, exactly as before, and the plain selector never
   * consults the threshold.
   */
  compactBelowWidth?: number;
  /** Row to highlight when re-shown; ignored when absent from `rows`. */
  initialKey?: string;
  /** Caller-owned meaning of the native cancel key (root Escape applies). */
  cancelHint?: string;
}

/** Per-root-transaction save signal shared by settings menus and hotkeys. */
export interface SettingsSaveControl {
  saveRequested: boolean;
  suspended: number;
  /**
   * The held-action fence shared by every nested settings menu of ONE
   * transaction (issue #463).
   *
   * A held key's repeat/release must never replay a host action. The fence
   * lives on the root-owned control — not on one menu's local state — so the
   * claim survives the transition from a nested menu back to its parent: a
   * held Escape that closed the deny picker cannot also close the Tools menu
   * and then apply the staged draft at the root.
   *
   * The entries are opaque matchers, not key data, so the fence can never
   * leak what was pressed.
   */
  actionFence?: MenuActionFence;
}

/**
 * The held-action fence of one settings transaction.
 *
 * A claim records the matcher of an action that has just been performed. A
 * later event that matches the claim is consumed: a repeat is swallowed
 * outright, and a release ends the claim. A FRESH press of the same action
 * ends the claim and is handled normally, so the user is never stuck.
 */
export interface MenuActionFence {
  /** Record that an action was just performed. */
  claim(matches: (data: string) => boolean): void;
  /**
   * Consume a held-key event that replays a claimed action.
   * Returns true when the event was consumed by the fence.
   */
  consume(data: string): boolean;
  /** Drop every claim (used when the whole transaction ends). */
  clear(): void;
}

/**
 * The maximum number of live claims. A claim lives only until the matching
 * key is released (or a fresh press supersedes it), so this bound is a
 * safety net against an unbounded claim list, never a behavior limit.
 */
const MAX_ACTION_FENCE_CLAIMS = 8;

/**
 * Create the held-action fence for one settings transaction.
 *
 * The fence is the same mechanism the session-host sidebar uses for its
 * held-key claims: a claim is consumed by a repeat of the claimed action
 * and ended by its release, while a fresh press of the same action ends the
 * claim and proceeds normally.
 */
export function createMenuActionFence(): MenuActionFence {
  const claims: Array<(data: string) => boolean> = [];
  return {
    claim(matches: (data: string) => boolean): void {
      claims.push(matches);
      if (claims.length > MAX_ACTION_FENCE_CLAIMS) claims.splice(0, claims.length - MAX_ACTION_FENCE_CLAIMS);
    },
    consume(data: string): boolean {
      let consumed = false;
      for (const matches of [...claims]) {
        let matched = false;
        try {
          matched = matches(data);
        } catch {
          // A malformed event is not a match.
        }
        if (!matched) continue;
        const index = claims.indexOf(matches);
        if (isKeyRelease(data)) {
          // The key was released: the hold is over, so the claim ends.
          if (index >= 0) claims.splice(index, 1);
          consumed = true;
        } else if (isKeyRepeat(data)) {
          // A held-key repeat never replays the action.
          consumed = true;
        } else if (index >= 0) {
          // A fresh press of the same action supersedes the claim and is
          // handled normally by the caller.
          claims.splice(index, 1);
        }
      }
      return consumed;
    },
    clear(): void {
      claims.length = 0;
    },
  };
}

/** The theme passed to custom component factories (the host Theme). */
export interface MenuTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export type MenuCustomFactory = (
  tui: { requestRender?(force?: boolean): void },
  theme: MenuTheme,
  keybindings: unknown,
  done: (result: string | undefined) => void,
) => unknown;

/**
 * The narrow menu-host injection surface (issue #653).
 *
 * A standalone host that owns its own TUI components — the session-host
 * sidebar builds a pinned pi-tui {@link MenuTuiHost} — supplies it here, one
 * per UI, so every settings menu of that UI renders through the host's own
 * live components with no Pi peer load and no hidden Pi session. Two UIs can
 * carry different hosts without interfering, and Pi hosts never supply one.
 */
export interface MenuTuiHostUi {
  menuTuiHost?: MenuTuiHost;
}

/** The UI surface retainedSelect needs (host ctx.ui or a structural mock). */
export interface RetainedUi extends MenuTuiHostUi {
  select(title: string, options: string[]): Promise<string | undefined>;
  /** Host custom TUI component (Pi hosts only); guarded by `mode === "tui"`. */
  custom?(factory: MenuCustomFactory): Promise<string | undefined>;
  /** Host run mode ("tui" | "rpc" | ...); absent outside Pi. */
  mode?: string;
  /** Optional root-owned Ctrl+S signal; never copied into settings drafts. */
  saveControl?: SettingsSaveControl;
}

/** pi-tui SelectItem shape. */
export interface MenuSelectItem {
  value: string;
  label: string;
  description?: string;
}

/** pi-tui SelectListTheme shape. */
export interface MenuSelectListTheme {
  selectedPrefix: (text: string) => string;
  selectedText: (text: string) => string;
  description: (text: string) => string;
  scrollInfo: (text: string) => string;
  noMatch: (text: string) => string;
}

/** The pi-tui SelectList surface this adapter drives. */
export interface MenuSelectList {
  setSelectedIndex(index: number): void;
  onSelect?: (item: MenuSelectItem) => void;
  onCancel?: () => void;
  onSelectionChange?: (item: MenuSelectItem) => void;
  handleInput(data: string): void;
  render(width: number): string[];
  invalidate(): void;
  /** Public pi-tui accessor; a list without it is never resized (#653). */
  getSelectedItem?(): MenuSelectItem | null;
  /**
   * The public pi-tui visible-row limit. A host list that already exposes it
   * is resized by assignment, which keeps the SAME list instance and so its
   * own selection, scroll window, and in-progress pointer press (#723); a host
   * list without it is resized by rebuilding, exactly as before.
   */
  maxVisible?: number;
  /**
   * Public pi-tui mouse handler (#723): a left `press` on a drawn row
   * highlights it, a completed left `click` activates exactly once, one
   * `wheel` report moves the highlight one row inside the clamped range, and
   * hover, motion, release, or a non-primary button consume nothing.
   *
   * Optional: a host list without it stays keyboard-only, exactly like the
   * optional `getSelectedItem` and `onSelectionChange` seams here.
   */
  handleMouse?(event: TextFieldMouseEvent): TextFieldMouseResult | undefined;
}

/** The visible-row limit of every native in-Pi settings list. */
export const MENU_NATIVE_MAX_VISIBLE = 10;

/**
 * The validated host-bounded row count of one bounded render (#653), or
 * undefined for an ordinary native render. Only a host that measured its own
 * pane (the session-host sidebar) passes a bound; a Pi popup never does.
 */
export function menuRenderBound(maxRows: unknown): number | undefined {
  return typeof maxRows === "number" && Number.isFinite(maxRows) && maxRows >= 0 ? Math.floor(maxRows) : undefined;
}

/**
 * The visible-row limit of a list given `rowBudget` rows for the list and its
 * scroll cue (#653). A complete list uses exactly its own rows and draws no
 * cue; a longer one leaves one row for the native scroll cue. At least one
 * item stays visible, so an impossible budget renders taller than the bound
 * and the host shows its truthful too-small pane instead. A one- or two-item
 * list is always complete: its rows never exceed one item plus a cue.
 */
export function boundedMenuListLimit(itemCount: number, rowBudget: number): number {
  const count = Math.max(0, Math.floor(itemCount));
  if (count === 0) return 0;
  if (count <= 2 || count <= rowBudget) return count;
  return Math.max(1, Math.floor(rowBudget) - 1);
}

/**
 * One settings list whose visible-row count may follow a host-bounded
 * viewport (#653), on the host's own public SelectList API.
 *
 * Unbounded (every Pi popup) it is exactly the native list constructed with
 * the consumer's own native limit and never rebuilt. A bounded render calls
 * {@link fit}; because the pinned SelectList's limit (and its page size) is
 * fixed at construction, a changed limit REPLACES the list with a new one that
 * carries the same items, the same selected item, and the same handlers. A
 * stable limit and item set never rebuild. The list (or, for an owner-selected
 * picker, the owner) stays the only selection authority.
 */
export interface MenuListViewport {
  /** The current native list. */
  readonly list: MenuSelectList;
  /** A stable child component that always renders the current list. */
  readonly component: { render(width: number): string[]; invalidate(): void };
  /** Size the list for `rowBudget` rows (items plus any scroll cue). */
  fit(rowBudget: number): void;
  /** Replace the items, highlighting `selectedIndex`, at the current sizing. */
  replace(items: MenuSelectItem[], selectedIndex: number): void;
}

export interface MenuListViewportInput {
  host: MenuTuiHost;
  theme: MenuSelectListTheme;
  items: MenuSelectItem[];
  /** The consumer's unchanged native limit for an unbounded list. */
  nativeLimit(itemCount: number): number;
  /** Owner-held selection (a picker that routes navigation itself). */
  selectedIndex?(): number;
}

export function createMenuListViewport(input: MenuListViewportInput): MenuListViewport {
  let items = input.items;
  let limit = input.nativeLimit(items.length);
  let bound: number | undefined;
  let list = new input.host.SelectList(items, limit, input.theme);
  const rebuild = (nextItems: MenuSelectItem[], nextLimit: number, index: number): void => {
    const previous = list;
    const next = new input.host.SelectList(nextItems, nextLimit, input.theme);
    if (nextItems.length > 0) next.setSelectedIndex(Math.min(Math.max(index, 0), nextItems.length - 1));
    if (previous.onSelect !== undefined) next.onSelect = previous.onSelect;
    if (previous.onCancel !== undefined) next.onCancel = previous.onCancel;
    if (previous.onSelectionChange !== undefined) next.onSelectionChange = previous.onSelectionChange;
    list = next;
    items = nextItems;
    limit = nextLimit;
  };
  const currentIndex = (): number | undefined => {
    if (input.selectedIndex !== undefined) return input.selectedIndex();
    if (typeof list.getSelectedItem !== "function") return undefined;
    const item = list.getSelectedItem();
    if (item === null || item === undefined) return items.length === 0 ? 0 : undefined;
    // Reference identity: duplicate labels or values still carry the exact row.
    const index = items.indexOf(item);
    return index >= 0 ? index : undefined;
  };
  return {
    get list(): MenuSelectList {
      return list;
    },
    component: {
      render: (width: number): string[] => list.render(width),
      invalidate: (): void => list.invalidate(),
    },
    fit(rowBudget: number): void {
      if (!Number.isFinite(rowBudget)) return;
      bound = rowBudget;
      const next = boundedMenuListLimit(items.length, rowBudget);
      if (next === limit) return;
      const index = currentIndex();
      // A list that cannot report its selection keeps its native size rather
      // than risk moving the highlight.
      if (index === undefined) return;
      // Only the visible-row limit changes here, and pi-tui's `maxVisible` is a
      // public field the pinned list reads on every render and every pointer
      // mapping. Assigning it resizes the SAME list, so its selection, its
      // scroll window, and an in-progress pointer press all survive a pane that
      // measures the screen twice (#723). A host list that does not expose the
      // field is resized by rebuilding, exactly as before.
      if (typeof list.maxVisible === "number") {
        list.maxVisible = next;
        limit = next;
        list.setSelectedIndex(index);
        return;
      }
      rebuild(items, next, index);
    },
    replace(nextItems: MenuSelectItem[], selectedIndex: number): void {
      rebuild(
        nextItems,
        bound === undefined ? input.nativeLimit(nextItems.length) : boundedMenuListLimit(nextItems.length, bound),
        selectedIndex,
      );
    },
  };
}

/**
 * The host-pointer seam of ONE settings list (#723).
 *
 * The consumer records, from its own render, the row its list's rows landed
 * on; this then routes a pointer event through those REAL rendered bounds and
 * reports what the pinned native list made of it. The list owns every pointer
 * rule — press highlights, a completed left click activates once, one wheel
 * report steps one clamped row, hover / motion / release / a non-primary
 * button consume nothing — so this seam re-implements none of them and never
 * invents a handled result for an event the native list refused.
 */
export interface MenuListPointer {
  /** Record the width and the row of the list's first drawn row for this render. */
  track(width: number, top: number): void;
  /**
   * Retire a row press the pointer still holds: any key, a query edit, or a
   * press or wheel that reached another part of this screen means the completed
   * click can no longer be proven to mean the row the operator was shown.
   */
  cancelPress(): void;
  /** The list's drawn bounds in the screen's own coordinates, once rendered. */
  region(): NativeTextFieldRegion | undefined;
  /** Route one screen-local event through those bounds, or refuse it. */
  route(event: TextFieldMouseEvent): TextFieldMouseResult | undefined;
}

export function createMenuListPointer(viewport: MenuListViewport): MenuListPointer {
  let drawn: NativeTextFieldRegion | undefined;
  /**
   * What the LAST RENDER showed, as the native list itself held it: the list
   * instance and its selected item. The pinned list resolves a cell against its
   * LIVE selection window, so a wheel report or a filter that moved that window
   * after this render renumbers the rows the operator was shown; a press against
   * that stale state is refused rather than read as the row now drawn there.
   */
  let drawnList: MenuSelectList | undefined;
  let drawnSelection: MenuSelectItem | null | undefined;
  /** The press this seam accepted, on the list and at the coordinate it accepted. */
  let pressed: { readonly list: MenuSelectList; readonly x: number; readonly y: number } | undefined;
  return {
    cancelPress(): void {
      pressed = undefined;
    },
    track(width: number, top: number): void {
      const list = viewport.list;
      // A render that replaced the list, moved it, or resized it: what the
      // operator was shown is gone, so a press still held completes nothing.
      if (drawnList !== list || drawn?.width !== width || drawn.top !== top) pressed = undefined;
      const rows = menuPartRows(list, width).length;
      drawn = rows > 0 && Number.isFinite(width) && width > 0 && Number.isFinite(top)
        ? Object.freeze({ left: 0, top: Math.max(0, top), width, rows, firstRow: 0, height: rows })
        : undefined;
      drawnList = list;
      drawnSelection = list.getSelectedItem?.();
    },
    region(): NativeTextFieldRegion | undefined {
      return drawn;
    },
    route(event: TextFieldMouseEvent): TextFieldMouseResult | undefined {
      if (typeof event !== "object" || event === null) return undefined;
      // Each of these ends any press still held: a press begins a new one, a
      // click completes (or, below, fails to complete) it, and a wheel report
      // moves the window a held press was measured against.
      const pending = pressed;
      if (event.type === "press" || event.type === "click" || event.type === "wheel") pressed = undefined;
      const current = drawn;
      // A width the last render did not use means these bounds do not describe
      // what the operator was shown, so nothing is routed.
      if (current === undefined || event.width !== current.width) {
        return undefined;
      }
      const list = viewport.list;
      // These bounds were measured from a different list than the one now live.
      if (list !== drawnList) return undefined;
      // The live selection window is not the one this render drew, so the cell
      // under the pointer no longer holds the row the operator saw there.
      if (event.type === "press" && list.getSelectedItem?.() !== drawnSelection) return undefined;
      // Pi retains the press target and synthesizes a stationary click, but it
      // can also dispatch a click to a component whose press it never accepted.
      // Only this seam's own accepted press, on this list, at this coordinate,
      // ever reaches the native list as a click.
      if (event.type === "click"
        && (pending?.list !== list || pending.x !== event.x || pending.y !== event.y)) {
        return undefined;
      }
      const result = routeNativeTextFieldMouse(list, event, current);
      if (event.type === "press" && nativeMouseHandled(result)) {
        pressed = { list, x: event.x, y: event.y };
      }
      return result;
    },
  };
}

/**
 * Fit a menu's list to a host-bounded render (#653): the list receives the
 * bound minus the rows its other parts actually render at its width (wrapped
 * title, message, query, hints, borders). An unbounded render changes nothing.
 */
export function fitMenuListViewport(
  viewport: MenuListViewport,
  width: number,
  maxRows: unknown,
  chrome: readonly unknown[],
): void {
  const bound = menuRenderBound(maxRows);
  if (bound === undefined) return;
  const used = menuPartsRowCount(chrome, width);
  viewport.fit(bound - used);
}

/**
 * Rendered rows of one menu part, tolerating a part that cannot render. A Pi
 * component may return its own cached array, so the rows are borrowed: callers
 * only measure or copy them and never rewrite a row.
 */
export function menuPartRows(component: unknown, width: number): readonly string[] {
  const render = (component as { render?: (width: number) => readonly string[] } | undefined)?.render;
  if (typeof render !== "function") return [];
  try {
    const lines = render.call(component, width);
    return Array.isArray(lines) ? lines : [];
  } catch {
    return [];
  }
}

/** Total rendered rows of the given menu parts, each rendered once in order. */
function menuPartsRowCount(parts: readonly unknown[], width: number): number {
  let rows = 0;
  for (const part of parts) rows += menuPartRows(part, width).length;
  return rows;
}

/** The pi-tui Input surface the search-capable picker drives (issue #463). */
export interface MenuInput {
  getValue(): string;
  setValue(value: string): void;
  handleInput(data: string): void;
  render(width: number): string[];
  invalidate(): void;
  focused: boolean;
  /**
   * Public pi-tui Input mouse handler (#714): a left press on its row places
   * the caret through its own horizontal scroll window. Optional: a host Input
   * without it keeps the query keyboard-only.
   */
  handleMouse?(event: TextFieldMouseEvent): TextFieldMouseResult | undefined;
}

/** The pi-tui Container surface this adapter builds into. */
export interface MenuContainer {
  addChild(component: unknown): void;
  /**
   * Pi's Container keeps one cached array across frames and declares it
   * read-only, so this adapter treats it as borrowed: the render slot below
   * hands it through unchanged and never rewrites a row.
   */
  render(width: number): readonly string[];
  invalidate(): void;
}

/**
 * The host TUI surface the adapter needs. Supplied per UI by a standalone
 * host that owns its own TUI components (`ui.menuTuiHost`, issue #653);
 * injectable process-globally through {@link setMenuTuiHost} for tests; and
 * loaded from the running Pi's own modules (host alias first, then
 * host-relative resolution) otherwise.
 */
export interface MenuTuiHost {
  SelectList: new (items: MenuSelectItem[], maxVisible: number, theme: MenuSelectListTheme) => MenuSelectList;
  Container: new () => MenuContainer;
  Text: new (text: string, x?: number, y?: number) => unknown;
  /**
   * The pi-tui single-line Input the search-capable deny picker uses
   * (issue #463). Optional: a host peer without it degrades to the plain
   * selector, exactly like a peer without SelectList.
   */
  Input?: new () => MenuInput;
  /**
   * The loaded pi-tui module's public setKeybindings(); points that module's
   * global keybinding state at the host's live manager so embedded components
   * resolve tui.select.* through the app's user keybindings.json.
   */
  setKeybindings?: (keybindings: unknown) => void;
  /** Public pi-tui matchesKey(Key.ctrl("s")) matcher, when available. */
  matchesCtrlS?: (data: string) => boolean;
  /** Host DynamicBorder; an explicit color function is always passed. */
  DynamicBorder?: new (color?: (segment: string) => string) => unknown;
  /** Host getSelectListTheme(); used when loadable and render-safe. */
  getSelectListTheme?: () => MenuSelectListTheme | undefined;
  rawKeyHint?: (keys: string, description: string) => string;
  keyHint?: (keybinding: string, description: string) => string;
}


/** Host peer package names: pi-tui plus the running agent package. */
const PI_TUI_PACKAGE_NAME = "@earendil-works/pi-tui";
const PI_AGENT_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

let hostOverride: MenuTuiHost | undefined;
let hostLoadPromise: Promise<MenuTuiHost | undefined> | undefined;
let hostEntryProvider: (() => string | undefined) | undefined;
/**
 * Test seam: inject a fake TUI host process-globally, or clear the override
 * with undefined. A standalone host that owns its own TUI components never
 * uses this seam — it supplies its host per UI through `ui.menuTuiHost`
 * (issue #653), so separate UIs never share one global override.
 */
export function setMenuTuiHost(host: MenuTuiHost | undefined): void {
  hostOverride = host;
  hostLoadPromise = undefined;
}

/**
 * Test seam: replace (or clear) discovery of the running Pi entry file. The
 * replacement still goes through the same realpath/package.json validation.
 */
export function setMenuTuiHostEntryProvider(provider: (() => string | undefined) | undefined): void {
  hostEntryProvider = provider;
  hostLoadPromise = undefined;
}

function resolveMenuTuiHost(): Promise<MenuTuiHost | undefined> {
  if (hostOverride !== undefined) return Promise.resolve(hostOverride);
  hostLoadPromise ??= loadMenuTuiHost();
  return hostLoadPromise;
}

/**
 * The shared host resolution for the settings renderers (issue #463, #653).
 *
 * An explicit per-UI host (`ui.menuTuiHost`, supplied by a standalone host
 * that owns its own TUI components) wins outright: the renderers drive that
 * host's own SelectList, Input, Container, keybinding sync, and theme seams,
 * with no Pi peer load and no hidden Pi session. Each UI resolves only its
 * own host, so two UIs with different hosts never interfere.
 *
 * Without an injected host the resolution is exactly what it was before the
 * seam existed — the {@link setMenuTuiHost} test override first, then the
 * running Pi's own peer modules — so every settings menu keeps its current
 * path, including the failure mode: a rejecting or unloadable peer resolves
 * to undefined and the caller degrades to the plain selector.
 */
export function resolveMenuTuiHostForRenderers(ui?: MenuTuiHostUi): Promise<MenuTuiHost | undefined> {
  const injected = ui?.menuTuiHost;
  if (injected !== undefined) return Promise.resolve(injected);
  return resolveMenuTuiHost().catch(() => undefined);
}

/**
 * True only for an injected live KeybindingsManager (the host's own manager
 * with the user's keybindings.json). The search-capable renderer uses it to
 * resolve tui.select.* through the same live manager the plain menus use.
 */
export function isLiveMenuKeybindingsManager(
  value: unknown,
): value is { matches(data: string, keybinding: string): boolean } {
  return isLiveKeybindingsManager(value);
}

async function loadMenuTuiHost(): Promise<MenuTuiHost | undefined> {
  const tui = await loadHostPeerModule(PI_TUI_PACKAGE_NAME, { entryProvider: hostEntryProvider, packageMainFallback: true });
  if (!isSelectListProvider(tui)) {
    // Outside Pi (unit tests, tooling) or an unloadable peer: the menu
    // simply degrades to the plain selector.
    return undefined;
  }
  const host: MenuTuiHost = {
    SelectList: tui.SelectList as MenuTuiHost["SelectList"],
    Container: tui.Container as MenuTuiHost["Container"],
    Text: tui.Text as MenuTuiHost["Text"],
  };
  // The public single-line Input backs the deny picker's search field
  // (issue #463). It is optional: a peer without it keeps the plain selector.
  if (typeof tui.Input === "function") {
    host.Input = tui.Input as MenuTuiHost["Input"];
  }
  if (typeof tui.setKeybindings === "function") {
    host.setKeybindings = tui.setKeybindings as MenuTuiHost["setKeybindings"];
  }
  const matchesKey = tui.matchesKey;
  const key = tui.Key as { ctrl?: (name: string) => unknown } | undefined;
  if (typeof matchesKey === "function" && typeof key?.ctrl === "function") {
    try {
      const ctrlS = key.ctrl("s");
      host.matchesCtrlS = (data) => Boolean(matchesKey(data, ctrlS));
    } catch {
      // A partial peer can still render menus, just without the save chord.
    }
  }
  const agent = await loadHostPeerModule(PI_AGENT_PACKAGE_NAME, { entryProvider: hostEntryProvider, packageMainFallback: true });
  if (agent) {
    if (typeof agent.DynamicBorder === "function") host.DynamicBorder = agent.DynamicBorder as MenuTuiHost["DynamicBorder"];
    if (typeof agent.getSelectListTheme === "function") host.getSelectListTheme = agent.getSelectListTheme as MenuTuiHost["getSelectListTheme"];
    if (typeof agent.rawKeyHint === "function") host.rawKeyHint = agent.rawKeyHint as MenuTuiHost["rawKeyHint"];
    if (typeof agent.keyHint === "function") host.keyHint = agent.keyHint as MenuTuiHost["keyHint"];
  }
  return host;
}

/**
 * True when the injected keybindings argument is a live KeybindingsManager.
 */
function isLiveKeybindingsManager(
  value: unknown,
): value is { matches(data: string, keybinding: string): boolean } {
  return isRecord(value) && typeof (value as Record<string, unknown>).matches === "function";
}

/**
 * The public pi-tui action ids the settings menus resolve through the host's
 * live keybindings.
 */
export type MenuActionId =
  | "tui.select.up"
  | "tui.select.down"
  | "tui.select.confirm"
  | "tui.select.cancel";

/**
 * The native default chords for the settings menus' actions, used when the
 * host injects no live keybindings manager (an RPC host, a test mock, or a
 * host that injects none). These are Pi's own published defaults.
 */
const MENU_ACTION_DEFAULT_KEYS: Readonly<Record<MenuActionId, readonly string[]>> = {
  "tui.select.up": ["up"],
  "tui.select.down": ["down"],
  "tui.select.confirm": ["enter"],
  "tui.select.cancel": ["escape", "ctrl+c"],
};

/**
 * Resolves the settings menus' action chords through the host's LIVE
 * keybindings manager, with Pi's native defaults as the fallback.
 *
 * The host injects its live KeybindingsManager (built-in defaults plus the
 * user's keybindings.json) into every custom component, so a user remap of
 * `tui.select.*` must reach the menus. When a live manager is present it is
 * AUTHORITATIVE: the native defaults are consulted only when the host
 * injects no manager at all. A user who rebinds `tui.select.cancel` — or
 * disables it with an empty list — therefore gets exactly that behavior,
 * and the menus never silently keep the old chord.
 *
 * The returned matcher is safe to call with any raw key data: a manager that
 * throws (an uninitialized theme or a partial peer) falls back to the
 * defaults instead of eating the key.
 */
export function resolveMenuActionMatcher(
  keybindings: unknown,
  action: MenuActionId,
): (data: string) => boolean {
  const defaults = MENU_ACTION_DEFAULT_KEYS[action] ?? [];
  if (isLiveKeybindingsManager(keybindings)) {
    return (data: string): boolean => {
      try {
        return keybindings.matches(data, action);
      } catch {
        // A failing manager must not eat the key: use the native default.
        return defaults.some((key) => matchesKey(data, key as Parameters<typeof matchesKey>[1]));
      }
    };
  }
  return (data: string): boolean => defaults.some((key) => matchesKey(data, key as Parameters<typeof matchesKey>[1]));
}

/** The pi-tui exports the adapter actually drives. */
function isSelectListProvider(
  mod: Record<string, unknown> | undefined,
): mod is Record<string, unknown> & {
  SelectList: MenuTuiHost["SelectList"];
  Container: MenuTuiHost["Container"];
  Text: MenuTuiHost["Text"];
  Input?: MenuTuiHost["Input"];
} {
  return (
    mod !== undefined &&
    typeof mod.SelectList === "function" &&
    typeof mod.Container === "function" &&
    typeof mod.Text === "function"
  );
}

/**
 * Shows one retained-selection menu and resolves with the chosen row's key.
 *
 * Resolves `undefined` when the user cancels (Esc/Back, or an empty plain
 * selection). Through the plain fallback only, a host value that matches no
 * row is returned as-is so each menu's existing fall-through handling behaves
 * exactly as it did with label-based dispatch.
 */
export async function retainedSelect(ui: RetainedUi, input: RetainedSelectInput): Promise<string | undefined> {
  // A latched request unwinds one selector at a time through its normal
  // cancellation return path, preserving each caller's local staged fields.
  if (saveIsRequested(ui.saveControl)) return undefined;
  if (ui.mode === "tui" && typeof ui.custom === "function") {
    // Resolution must stay fail-safe at the call site: any future loader
    // rejection degrades to the plain selector instead of breaking the menu.
    const host = await resolveMenuTuiHostForRenderers(ui);
    if (host !== undefined) {
      try {
        return await customSelect(ui, host, input);
      } catch {
        // A failing custom surface must not lose the menu: degrade to the plain selector.
      }
    }
  }
  return plainSelect(ui, input);
}

/**
 * Choice-only host selectors use the same retainedSelect seam, gaining the
 * custom-TUI save signal without changing labels, order, cancellation, or the
 * plain/RPC fallback. Typed fields deliberately continue to use their native
 * editor seams instead.
 */
export async function retainedChoice(
  ui: RetainedUi,
  title: string,
  options: readonly string[],
): Promise<string | undefined> {
  return retainedSelect(ui, {
    title,
    rows: options.map((label) => ({ key: label, label })),
  });
}

/** Renders the menu with the host SelectList and resolves on Enter/Esc. */
function customSelect(ui: RetainedUi, host: MenuTuiHost, input: RetainedSelectInput): Promise<string | undefined> {
  const custom = ui.custom!;
  return custom((tui, theme, keybindings, done) => {
    // The host injects its live KeybindingsManager (built-in defaults plus
    // the user's keybindings.json). On pi >= 0.86 the SelectList comes from
    // the standalone pi-tui module, whose global keybinding state is a fresh
    // default-only copy; point it at the injected manager through the public
    // setKeybindings() so tui.select.* resolves exactly as in the app (and
    // the agent package's keyHint() text matches). No-op when the host
    // aliases this module to its own (jiti path) or injects no manager.
    if (typeof host.setKeybindings === "function" && isLiveKeybindingsManager(keybindings)) {
      try {
        host.setKeybindings(keybindings);
      } catch {
        // A failing sync must not break the menu: keep component defaults.
      }
    }
    // The action chords are resolved through the host's LIVE manager, so a
    // user's remap of tui.select.* reaches the menu, with Pi's native
    // defaults as the fallback (issue #463).
    const confirmMatch = resolveMenuActionMatcher(keybindings, "tui.select.confirm");
    const cancelMatch = resolveMenuActionMatcher(keybindings, "tui.select.cancel");
    const container = new host.Container();
    // Every part except the list, in order: a bounded host render measures
    // their actual rows at its width (#653).
    const chrome: unknown[] = [];
    const add = (part: unknown, isChrome = true): void => {
      container.addChild(part);
      if (isChrome) chrome.push(part);
    };
    if (host.DynamicBorder) add(new host.DynamicBorder(borderColor(theme)));
    add(new host.Text(titleText(theme, input.title), 1, 0));

    const items: MenuSelectItem[] = input.rows.map((row) => ({ value: row.key, label: row.label }));
    const viewport = createMenuListViewport({
      host,
      theme: selectListTheme(host, theme),
      items,
      nativeLimit: (count) => Math.min(count, MENU_NATIVE_MAX_VISIBLE),
    });
    if (input.initialKey !== undefined) {
      const index = items.findIndex((item) => item.value === input.initialKey);
      // A key no longer present in the rows keeps the default first row.
      if (index >= 0) viewport.list.setSelectedIndex(index);
    }
    // The menu answers exactly once: a key or a completed click that arrives
    // after the answer (the host is already tearing the slot down) is ignored.
    let closed = false;
    const close = (value: string | undefined): void => {
      if (closed) return;
      closed = true;
      done(value);
    };
    viewport.list.onSelect = (item) => close(item.value);
    viewport.list.onCancel = () => close(undefined);
    add(viewport.component, false);
    // ONLY the parts stacked above the list place its first drawn row: the hint
    // and closing border added after it must not count. The pointer bounds are
    // read from this snapshot, never assumed (#723).
    const aboveList = [...chrome];
    const listPointer = createMenuListPointer(viewport);
    const saveHintAvailable = ui.saveControl !== undefined
      && ui.saveControl.suspended === 0
      && host.matchesCtrlS !== undefined;
    add(new host.Text(hintText(host, saveHintAvailable, input.cancelHint), 1, 0));
    if (host.DynamicBorder) add(new host.DynamicBorder(borderColor(theme)));

    return {
      // `maxRows` is supplied only by a host that measured its own pane (the
      // session-host sidebar, #653); a Pi popup renders natively. The
      // container's array is borrowed and handed through unchanged.
      render: (width: number, maxRows?: number): readonly string[] => {
        // A narrow host pane clips a drawn row before its value, so a menu that
        // supplies compact labels shows them only below its own threshold
        // (#736). Only the item's DISPLAY text moves here: its `value` — the
        // row's identity, and what selection resolves through — never changes,
        // the rows and their order are untouched, and the plain selector keeps
        // rendering `row.label` at every width.
        if (input.compactBelowWidth !== undefined) {
          const compact = width < input.compactBelowWidth;
          let changed = false;
          for (const [index, row] of input.rows.entries()) {
            const item = items[index]!;
            const label = compact ? row.compactLabel ?? row.label : row.label;
            if (item.label !== label) {
              item.label = label;
              changed = true;
            }
          }
          if (changed) viewport.list.invalidate();
        }
        fitMenuListViewport(viewport, width, maxRows, chrome);
        // The list's rows start after every part stacked above it, measured at
        // THIS width: the pointer bounds then follow a wrapped title instead of
        // assuming one row (#723).
        const aboveRows = menuPartsRowCount(aboveList, width);
        listPointer.track(width, aboveRows);
        return container.render(width);
      },
      invalidate: (): void => container.invalidate(),
      /**
       * Where THIS menu's rows actually landed in its last render, in the
       * menu's own coordinates (#723). A host that owns a whole gesture (the
       * session-host sidebar) uses these to confirm a press is on a drawn row
       * before it holds the button.
       */
      listMouseRegion: (): NativeTextFieldRegion | undefined => listPointer.region(),
      /**
       * Pi's own pointer events over the drawn rows reach the pinned native
       * list unchanged in type (#723): it highlights on a left press,
       * activates once on a completed left click, and steps one clamped row
       * per wheel report. Everything it refuses — hover, motion, a bare
       * release, a non-primary button, a row it never drew — stays refused.
       */
      handleMouse: (event: TextFieldMouseEvent): TextFieldMouseResult | undefined => {
        if (closed) return undefined;
        const result = listPointer.route(event);
        // The native list says whether ITS view changed. A clamped wheel report
        // answers `render: false`, and a host that re-renders anyway would move
        // its own written-frame receipt for a report that changed nothing (#723).
        if (result !== undefined && result.render !== false) tui.requestRender?.();
        return result;
      },
      handleInput: (data: string): void => {
        if (closed) return;
        // Any key is unrelated to a row press the pointer still holds (#723).
        listPointer.cancelPress();
        // A held-key event that replays an action this transaction already
        // performed is consumed by the shared fence BEFORE any action runs,
        // so a held Escape cannot close this menu, then its parent, and then
        // apply the staged draft at the root (issue #463).
        if (consumeMenuActionFence(ui.saveControl, data)) return;
        // A held key's release never replays an action.
        if (isKeyRelease(data)) return;
        const saveChord = ui.saveControl !== undefined
          && ui.saveControl.suspended === 0
          && matchesCtrlS(host, data);
        // A held key's repeat never replays a save, a confirm, or a cancel;
        // the SelectList's own navigation repeats stay ordinary navigation.
        if (isKeyRepeat(data) && (saveChord || confirmMatch(data) || cancelMatch(data))) return;
        if (saveChord) {
          ui.saveControl!.saveRequested = true;
          claimMenuAction(ui.saveControl, (event) => menuMatchesCtrlS(host, event));
          close(undefined);
          return;
        }
        // A confirm or a cancel claims the action so its held repeat and
        // release cannot replay it in the parent menu.
        if (confirmMatch(data)) {
          claimMenuAction(ui.saveControl, confirmMatch);
        } else if (cancelMatch(data)) {
          claimMenuAction(ui.saveControl, cancelMatch);
        }
        viewport.list.handleInput(data);
        tui.requestRender?.();
      },
    };
  });
}

/** Plain-selector fallback: same labels, same order, first-match mapping. */
async function plainSelect(ui: RetainedUi, input: RetainedSelectInput): Promise<string | undefined> {
  const labels = input.rows.map((row) => row.label);
  const selected = await ui.select(input.title, labels);
  if (selected === undefined) return undefined;
  // First-match label→key mapping preserves the previous exact-label dispatch,
  // including duplicate labels. A value matching no row is returned as-is so
  // each menu's existing fall-through handling stays byte-identical.
  const index = labels.indexOf(selected);
  return index >= 0 ? input.rows[index]!.key : selected;
}

function borderColor(theme: MenuTheme): (segment: string) => string {
  return (segment: string): string => {
    try {
      // An explicit color function is required for extension use: the host's
      // default may reference a theme global that jiti-loaded extensions do
      // not share (verified in pi 0.85.1 DynamicBorder docs).
      return theme.fg("border", segment);
    } catch {
      return segment;
    }
  };
}

/**
 * Shared render helpers for the settings renderers (issue #463). The
 * search-capable deny picker reuses these so its border, title, and list
 * theme are byte-identical to the plain retained menus.
 */
export const menuRenderTheme = {
  borderColor,
  titleText,
  selectListTheme,
};

function titleText(theme: MenuTheme, title: string): string {
  try {
    return theme.fg("accent", theme.bold(title));
  } catch {
    return title;
  }
}

function selectListTheme(host: MenuTuiHost, theme: MenuTheme): MenuSelectListTheme {
  if (typeof host.getSelectListTheme === "function") {
    try {
      const styled = host.getSelectListTheme();
      if (styled && typeof styled.selectedPrefix === "function" && typeof styled.selectedText === "function") {
        return styled;
      }
    } catch {
      // The host theme may be uninitialized outside an interactive session.
    }
  }
  const fg = (color: string): ((text: string) => string) => (text: string): string => {
    try {
      return theme.fg(color, text);
    } catch {
      return text;
    }
  };
  return {
    selectedPrefix: fg("accent"),
    selectedText: fg("accent"),
    description: fg("muted"),
    scrollInfo: fg("dim"),
    noMatch: fg("warning"),
  };
}

function hintText(host: MenuTuiHost, saveHintAvailable: boolean, cancelHint = "cancel"): string {
  let hints: string;
  try {
    if (typeof host.rawKeyHint === "function" && typeof host.keyHint === "function") {
      // The host's live keybinding text, so user keybindings.json overrides
      // are honored instead of hard-coded keys.
      hints = `${host.rawKeyHint("↑↓", "navigate")}  ${host.keyHint("tui.select.confirm", "select")}  ${host.keyHint("tui.select.cancel", cancelHint)}`;
    } else {
      hints = `↑↓ navigate · enter select · esc ${cancelHint}`;
    }
  } catch {
    hints = `↑↓ navigate · enter select · esc ${cancelHint}`;
  }
  return saveHintAvailable ? `${hints} · Ctrl+S save` : hints;
}

function saveIsRequested(control: SettingsSaveControl | undefined): boolean {
  return control?.saveRequested === true && control.suspended === 0;
}

/** True when a latched Ctrl+S save request must unwind this selector. */
export function menuSaveIsRequested(control: SettingsSaveControl | undefined): boolean {
  return saveIsRequested(control);
}

/** True when the host's Ctrl+S matcher recognizes the raw key data. */
export function menuMatchesCtrlS(host: MenuTuiHost, data: string): boolean {
  return matchesCtrlS(host, data);
}

/**
 * The shared held-action fence of one settings transaction, created on first
 * use. Every nested menu of the transaction resolves the SAME fence through
 * the root-owned save control, so a claim made in a nested menu is still
 * honored by its parent.
 */
export function menuActionFence(control: SettingsSaveControl | undefined): MenuActionFence | undefined {
  if (!control) return undefined;
  control.actionFence ??= createMenuActionFence();
  return control.actionFence;
}

/**
 * Claim a performed action on the transaction's shared fence, so its held
 * repeat and release cannot replay it in a parent menu.
 */
export function claimMenuAction(
  control: SettingsSaveControl | undefined,
  matches: (data: string) => boolean,
): void {
  menuActionFence(control)?.claim(matches);
}

/**
 * Consume a held-key event that replays an already-performed action.
 * Returns true when the event was consumed by the fence.
 */
export function consumeMenuActionFence(
  control: SettingsSaveControl | undefined,
  data: string,
): boolean {
  const fence = control?.actionFence;
  if (!fence) return false;
  return fence.consume(data);
}

function matchesCtrlS(host: MenuTuiHost, data: string): boolean {
  try {
    return host.matchesCtrlS?.(data) === true;
  } catch {
    // A broken/unavailable public host parser must not eat an ordinary key.
    return false;
  }
}
