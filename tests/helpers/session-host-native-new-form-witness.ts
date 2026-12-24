/**
 * Test-only POSITIVE witnesses for one real keystroke in the real New form's
 * Path field (issue #277 native Main host acceptance; #857 form layout).
 *
 * `MainPtyDriver.createNativeSession` and the native CLI Main scenario press
 * Enter into the Path field and then have to decide, from what the drawn
 * frame actually shows, whether that Enter accepted the field's exact
 * owned-folder completion, moved focus to `[ Create session ]`, or already took
 * the submission (Enter confirms the highlighted completion while that list is
 * open, moves to the button when it is not, and creates only on the button,
 * #1059). Deciding that from the ABSENCE of the
 * `> Path` row is a false positive: `SessionHostFrameWriter` repaints only
 * the rows that changed, with no atomic frame marker, so a partial redraw can
 * briefly draw no Path row at all while the form is still open, still owns
 * focus, and has submitted nothing. A driver that reads that as "submitted"
 * skips an Enter the form still needs and the New form is never taken.
 *
 * Every witness here is therefore positive: the host's own pending-create row, a
 * start the child itself freshly reported for this exact workspace (fenced
 * against every identity that already existed), or the exact owned folder drawn
 * in a complete New form whose public native Editor box is itself completely
 * drawn, with either Path or the Create session button owning focus. An empty, partial, or marker-missing redraw yields no
 * witness at all, so the caller keeps waiting instead of acting on a frame that
 * proved nothing, and the caller branches on the witness it captured rather than
 * on a later transient frame.
 *
 * The completion witness reads the field through the SAME shared native Editor
 * rule parser the POSIX and Windows launchers assert with afterwards
 * (`borderedEditorContentMatches` in
 * `session-host-native-windows-contracts.ts`), so the frame that authorises the
 * next Enter is by construction a frame on which that later
 * assertion holds. Without it, a repaint that still drew the labelled Path
 * row but had not yet redrawn the Editor's own bottom rule was a positive
 * completion witness, and the caller's own bordered assertion then failed on the
 * frame it had already accepted.
 *
 * This module stays a leaf for cycle purposes: it depends on the shared roster
 * geometry and on that shared Editor-rule module, which imports nothing but the
 * production sidebar and terminal surface — never a Main harness. (The stricter
 * bordered-Editor New-open witness in
 * `session-host-native-saved-main-harness.ts` still cannot be imported here:
 * that harness imports the native Main harness, and a witness module must not
 * close that cycle.)
 *
 * These are synthetic test-UI readiness witnesses only. They say what the drawn
 * Main frame and a fixture's own journal showed to this driver; they are never a
 * provider's activity or status, and they add no key, retry, or sleep anywhere.
 */
import { visibleWidth } from "pi-session-host-tui";

import { NATIVE_PANE_START } from "./session-host-native-roster-witness";
import {
  NEW_FORM_LABEL_COLUMNS,
  NEW_FORM_PATH_LABEL,
  NEW_FORM_PATH_PREFIX,
  borderedEditorContentMatches,
} from "./session-host-native-windows-contracts";

/**
 * The drawn New form's focused editable Path row prefix, exactly as
 * `SidebarController` labels it: `> Path` padded to the form's value column.
 */
export const NEW_FORM_WORKSPACE_MARKER = NEW_FORM_PATH_PREFIX;
/** The New form's own form-pane header row. */
const NEW_FORM_PANE_HEADER = "New session";
/** The wide Local form's unfocused Host selector (#857). */
const LOCAL_HOST_ROW = "  Host           [ Local                      ]";
/** The wide Local form's unfocused Workspace selector on its default mode (#857). */
const EXISTING_WORKSPACE_ROW = "  Workspace      [ Use existing directory     ]";
/** An unfocused Provider selector, drawn only when the host offers providers. */
const UNFOCUSED_PROVIDER_ROW = /^ {2}Provider {7}\[ .+ \]$/u;
/** The footer a Local New form draws while its Path field owns focus (#857). */
export const NEW_FORM_PATH_FOOTER = "Tab complete · Shift+Tab previous · Enter next · Esc cancel";
/** The footer a New form draws while its Host selector owns focus (#857, #1059). */
export const NEW_FORM_HOST_FOOTER = "Enter list · ←/→ change · Tab next · Shift+Tab previous · Esc back";
/** The footer a New form draws while its Create session button owns focus (#1059). */
export const NEW_FORM_CREATE_FOOTER = "Enter create · Tab next · Shift+Tab previous · Esc back";
/** The Create session button, drawn directly below the field block (#1059). */
const CREATE_ROW = `${" ".repeat(NEW_FORM_LABEL_COLUMNS)}[ Create session ]`;
const CREATE_FOCUSED_ROW = `>${CREATE_ROW.slice(1)}`;
/**
 * Hints ONLY the New form's footer draws while its local Path field owns focus
 * (`Enter next`, `Tab complete`; a focused selector draws `Tab next`/`Esc
 * back`, the Edit form draws `save`/`cancel`, and the roster `open`/`hide`).
 * A New form whose footer is not drawn is not a complete New form.
 */
const NEW_FORM_FOOTER_HINTS = ["Enter next", "Tab complete"] as const;
/** The host's own pending-create row, as drawn while a create request is in flight. */
const PENDING_CREATE_ROW = /(?:^|[^\w])Starting \(request \d+\)/u;

/**
 * One positively observed start event, of whichever journal reported it. `type`
 * is optional because these records come straight from parsed JSONL.
 */
export interface StartEventCandidate {
  readonly type?: string;
  readonly cwd?: string;
  readonly pid?: number;
  readonly sessionId?: string;
}

/**
 * Identities already observed BEFORE the keystroke being witnessed. A start
 * carrying any of them is an older child, never the fresh one this create made.
 */
export interface StartIdentityFence {
  readonly pids: ReadonlySet<number>;
  readonly sessionIds: ReadonlySet<string>;
}

/**
 * The matched witness, carrying the exact frame (and record) that matched, so
 * the caller branches on captured evidence instead of re-reading a later frame
 * that may have moved on either way.
 */
export type WorkspaceSubmitWitness<TFreshStart> =
  | { readonly kind: "pending-create"; readonly frame: string }
  | { readonly kind: "fresh-start"; readonly frame: string; readonly start: TFreshStart }
  | { readonly kind: "owned-folder-completion"; readonly frame: string; readonly completedPath: string }
  | { readonly kind: "create-focused"; readonly frame: string };

/** The form pane's rows: Main's own header row, then everything right of the roster. */
function formPaneRows(frame: string): string[] {
  return frame.split("\n").slice(1).map((line) => line.slice(NATIVE_PANE_START));
}

/**
 * The value drawn on a labelled Path row, or nothing when that row is not
 * drawn. The label sits at the form pane's left edge beside the row that
 * carries the editable content, so the value is read from the labelled row
 * itself, never from the Editor's rule above it; a label with nothing drawn
 * after it has no content region to read.
 */
function rowWorkspaceValue(row: string): string | undefined {
  if (!row.startsWith(NEW_FORM_WORKSPACE_MARKER)) return undefined;
  const drawn = row.slice(NEW_FORM_WORKSPACE_MARKER.length);
  if (drawn.length === 0) return undefined;
  return drawn.trim();
}

/**
 * The value drawn on the New form's labelled Path row in the form pane, or
 * nothing when no such row is drawn. Only the labelled row is read; whether the
 * Editor's complete body holds a value is `nativeEditorBodyShowsCompletion`.
 */
export function newFormWorkspaceValue(frame: string): string | undefined {
  for (const row of formPaneRows(frame)) {
    const value = rowWorkspaceValue(row);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** True only when the frame draws the New form's own footer hints. */
export function newFormFooterDrawn(frame: string): boolean {
  return NEW_FORM_FOOTER_HINTS.every((hint) => frame.includes(hint));
}

/** True only when the host's actual pending-create row is drawn. */
export function newFormPendingCreateDrawn(frame: string): boolean {
  return PENDING_CREATE_ROW.test(frame);
}

/**
 * True only when the frame draws the public native Editor's COMPLETE bordered
 * content body for the Path field — its own top rule, its labelled
 * editable rows, and its own bottom rule — and that whole body reads as exactly
 * `completedPath`. A labelled row that merely shows the path is not enough: an
 * Editor box whose bottom rule has not been repainted yet, whose body row is
 * clipped at the pane edge, whose value is truncated, or which is ambiguous
 * because two labelled field boxes were drawn proves nothing about what the
 * field actually holds.
 *
 * The shared parser throws on those incomplete boxes. A readiness predicate runs
 * inside a bounded frame wait, where a throw would turn a frame that simply has
 * not finished repainting into a hard acceptance failure, so every parse failure
 * is caught here and read as "this frame proved nothing" — the caller keeps
 * waiting, and never assumes a submission.
 */
export function nativeEditorBodyShowsCompletion(frame: string, completedPath: string): boolean {
  try {
    return borderedEditorContentMatches(frame, NEW_FORM_PATH_LABEL, completedPath);
  } catch {
    return false;
  }
}

/** Below this a run of `─` is a transcript divider or decoration, not the field's own border. */
const MIN_NATIVE_EDITOR_RULE_COLUMNS = 20;

/**
 * One native Editor border row: the gutter left of the value column stays blank
 * and the row is a pure `─` run from the field's value column on. Returns the
 * rule's visible width, or undefined when the row is absent, blank, or not a rule.
 */
function nativeEditorRuleWidth(row: string | undefined): number | undefined {
  if (row === undefined || row.slice(0, NEW_FORM_LABEL_COLUMNS).trim() !== "") return undefined;
  const rule = row.slice(NEW_FORM_LABEL_COLUMNS).trimEnd();
  if (rule.length < MIN_NATIVE_EDITOR_RULE_COLUMNS || !/^─+$/u.test(rule)) return undefined;
  return rule.length;
}

/**
 * The complete bordered Path Editor whose top rule is form-pane row `topRow`:
 * a labelled body row directly below it (`> Path`, or `  Path` when a selector
 * owns focus, padded to the value column), any wrapped continuation rows with a
 * blank gutter and drawn content, and an equal-width bottom rule. Every body row
 * must cover the rule's full width in terminal columns: a row that ends early
 * is clipped, even when the exact draft is still visible. Returns the
 * bottom rule's row and the body rejoined without the renderer's right padding,
 * or undefined for any incomplete or altered box.
 */
export function newFormPathEditorAt(
  pane: readonly string[],
  topRow: number,
  pathFocused: boolean,
): { readonly bottomRow: number; readonly value: string } | undefined {
  const top = nativeEditorRuleWidth(pane[topRow]);
  const labelled = pane[topRow + 1];
  const label = `${pathFocused ? ">" : " "} Path`.padEnd(NEW_FORM_LABEL_COLUMNS);
  // The label must be followed by the full rule-width content region, measured
  // in terminal columns so wide characters still count as fully drawn.
  if (top === undefined || labelled === undefined || !labelled.startsWith(label)
    || visibleWidth(labelled.slice(NEW_FORM_LABEL_COLUMNS)) < top) return undefined;
  const body = [labelled.slice(NEW_FORM_LABEL_COLUMNS)];
  for (let row = topRow + 2; row < pane.length; row += 1) {
    const width = nativeEditorRuleWidth(pane[row]);
    if (width !== undefined) {
      return width === top ? { bottomRow: row, value: body.map((part) => part.trimEnd()).join("") } : undefined;
    }
    const continuation = pane[row]!;
    const content = continuation.slice(NEW_FORM_LABEL_COLUMNS);
    if (continuation.slice(0, NEW_FORM_LABEL_COLUMNS).trim() !== ""
      || content.trim() === "" || visibleWidth(content) < top) return undefined;
    body.push(content);
  }
  return undefined;
}

/**
 * True when the Create session button is drawn on row `from`, focused exactly
 * when `footer` is the button's own, and that footer closes the pane: the last
 * drawn pane row is exactly `footer`, and every row between is blank or a
 * bounded `!` notice row. An open completion list, a pending or stale row, a synthetic
 * field, or a footer clipped or not yet repainted is never the completed form.
 */
export function newFormFooterCloses(pane: readonly string[], from: number, footer: string): boolean {
  const create = footer === NEW_FORM_CREATE_FOOTER ? CREATE_FOCUSED_ROW : CREATE_ROW;
  if (pane[from]?.trimEnd() !== create) return false;
  let last = pane.length - 1;
  while (last > from && pane[last]!.trim() === "") last -= 1;
  if (last <= from || pane[last]!.trim() !== footer) return false;
  return pane.slice(from + 1, last).every((row) => row.trim() === "" || row.trim().startsWith("! "));
}

/**
 * True only for a COMPLETELY drawn, settled wide Local New form whose Path field
 * owns focus, read in drawn order from the form pane's first row: the header,
 * an optional spacer, the unfocused Local Host selector, an optional unfocused
 * Provider selector (only hosts that offer providers draw one), the unfocused
 * Workspace selector on "Use existing directory" (a Local host always offers
 * creation, so the wide form always draws it), the matching spacer, a complete
 * focused bordered Path Editor (top rule, `> Path` body, equal-width bottom
 * rule), the Create session button, and the complete Path footer closing the pane with nothing but blank
 * or notice rows between. The left roster's identically named `New session`
 * action is not the form pane; a repaint that lost a selector, the label, the
 * bottom rule, or part of the footer is not a complete form; and an Editor whose
 * completion menu is still open is not settled — so marker absence alone is
 * never read as a submitted form, and a partial or menu-bearing frame never
 * authorises input. The footer is matched whole, so this reads the wide layouts
 * the native drivers use (pane >= 63 columns), where the footer fits one row.
 */
export function completeNewFormDrawn(frame: string): boolean {
  return completeNewFormPathValue(frame, true) !== undefined;
}

/**
 * True only for that same complete form once Create session, not Path, owns
 * focus and Path holds exactly `workspace`, with or without the trailing slash a
 * native completion adds. Only this frame authorises the Enter that creates.
 */
export function newFormCreateReady(frame: string, workspace: string): boolean {
  const value = completeNewFormPathValue(frame, false);
  const bare = (path: string): string => path.replace(/[\\/]$/u, "");
  return value !== undefined && bare(value) === bare(workspace);
}

/** The Path draft of a complete form whose focus is on Path, or else on Create session. */
function completeNewFormPathValue(frame: string, pathFocused: boolean): string | undefined {
  const pane = formPaneRows(frame);
  if (pane[0]?.trim() !== NEW_FORM_PANE_HEADER) return undefined;
  let row = 1;
  const spaced = pane[row]?.trim() === "";
  if (spaced) row += 1;
  if (pane[row++]?.trimEnd() !== LOCAL_HOST_ROW) return undefined;
  if (UNFOCUSED_PROVIDER_ROW.test(pane[row]?.trimEnd() ?? "")) row += 1;
  if (pane[row++]?.trimEnd() !== EXISTING_WORKSPACE_ROW) return undefined;
  if (spaced && pane[row++]?.trim() !== "") return undefined;
  const editor = newFormPathEditorAt(pane, row, pathFocused);
  return editor !== undefined && newFormFooterCloses(pane, editor.bottomRow + 1,
    pathFocused ? NEW_FORM_PATH_FOOTER : NEW_FORM_CREATE_FOOTER) ? editor.value : undefined;
}

/**
 * A start event this child reported freshly for exactly `workspace`, or nothing.
 * The event must name the exact workspace, report a usable PID that did not
 * exist before the witnessed keystroke, and (when it reports a conversation id)
 * carry one that did not exist either, so an older row can never stand in.
 */
export function observeFreshStart<T extends StartEventCandidate>(
  records: readonly T[],
  options: {
    readonly workspace: string;
    readonly startType: string;
    readonly fence: StartIdentityFence;
  },
): T | undefined {
  const { workspace, startType, fence } = options;
  for (const record of records) {
    if (record.type !== startType) continue;
    if (record.cwd !== workspace) continue;
    if (typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid <= 0) continue;
    if (fence.pids.has(record.pid)) continue;
    if (typeof record.sessionId === "string" && record.sessionId.length > 0 && fence.sessionIds.has(record.sessionId)) {
      continue;
    }
    return record;
  }
  return undefined;
}

/** Snapshot every start identity already observed, to fence a later witness with. */
export function captureStartIdentities(records: readonly StartEventCandidate[]): StartIdentityFence {
  const pids = new Set<number>();
  const sessionIds = new Set<string>();
  for (const record of records) {
    if (typeof record.pid === "number") pids.add(record.pid);
    if (typeof record.sessionId === "string" && record.sessionId.length > 0) sessionIds.add(record.sessionId);
  }
  return { pids, sessionIds };
}

/**
 * Observe what one New-form Enter actually did, from positive evidence only.
 *
 * The witnesses are checked in that order of consequence: the host's own
 * pending-create row, then a freshly reported start for this exact workspace,
 * and only then the exact owned folder inside a complete, settled New form (no
 * completion menu open), on Create session or still in Path, whose native Editor box is itself completely drawn, so a start the real host
 * already took can never be outranked by a form frame that is merely still on
 * screen — a further Enter is never sent into a child that has taken input
 * ownership. Anything else — an empty frame, a partial repaint, a frame that
 * simply lost the Path row, a frame whose Editor box is missing its bottom
 * rule or whose body is clipped, truncated, or ambiguous, a field holding
 * another path or an error — returns nothing and the caller keeps waiting.
 */
export function observeWorkspaceSubmitWitness<TFreshStart>(
  frame: string,
  options: {
    /** The exact value the field draws once it accepted this owned folder. */
    readonly completedPath: string;
    /** This child's own freshly reported start, fenced by the caller. */
    readonly freshStart: () => TFreshStart | undefined;
  },
): WorkspaceSubmitWitness<TFreshStart> | undefined {
  if (newFormPendingCreateDrawn(frame)) return { kind: "pending-create", frame };
  const start = options.freshStart();
  if (start !== undefined) return { kind: "fresh-start", frame, start };
  // The exact path is read from the Editor's WHOLE body, so a completed path
  // that wraps past the first body row still authorises the next Enter.
  if (completeNewFormDrawn(frame) && nativeEditorBodyShowsCompletion(frame, options.completedPath)) {
    return { kind: "owned-folder-completion", frame, completedPath: options.completedPath };
  }
  if (newFormCreateReady(frame, options.completedPath)) return { kind: "create-focused", frame };
  return undefined;
}

/**
 * The only witnesses that authorise one more Enter: the form is still completely
 * drawn with the exact owned folder in its Path field, and either Path owns
 * focus (the Enter moves to Create session) or the button does (the Enter
 * creates). A pending create or a freshly reported start means the real host
 * already took the submission, so a further Enter would land in the child that
 * has taken input ownership and is never sent.
 */
export function requiresAnotherWorkspaceEnter<T>(
  witness: WorkspaceSubmitWitness<T> | undefined,
): witness is Extract<WorkspaceSubmitWitness<T>, { kind: "owned-folder-completion" | "create-focused" }> {
  return witness?.kind === "owned-folder-completion" || witness?.kind === "create-focused";
}

/**
 * Press Enter from the Path field until the host takes the create, choosing each
 * next press only from the witness the previous one produced. `press` writes
 * one Enter and waits for a frame `observe` accepts. Each witness must differ from
 * the one that authorised it, so a repaint of the same state never earns a
 * second press, and three presses (accept, move, create) are the most ever sent.
 */
export async function submitWorkspaceWithEnter<T>(options: {
  readonly observe: (frame: string) => WorkspaceSubmitWitness<T> | undefined;
  readonly press: (accept: (frame: string) => boolean, description: string) => Promise<unknown>;
}): Promise<WorkspaceSubmitWitness<T>> {
  let witness: WorkspaceSubmitWitness<T> | undefined;
  do {
    const previous = witness;
    witness = undefined;
    await options.press((frame) => {
      const seen = options.observe(frame);
      if (seen === undefined || seen.kind === previous?.kind
        || (previous?.kind === "create-focused" && requiresAnotherWorkspaceEnter(seen))) return false;
      witness = seen; // the matched frame and record ARE the next press's evidence
      return true;
    }, previous === undefined
      ? "Enter in Path positively shows the completed owned folder, the focused Create session button, "
        + "the host's pending-create row, or this workspace's fresh start"
      : previous.kind === "create-focused"
        ? "Enter on Create session positively draws the pending-create row or reports this workspace's fresh start"
        : "Enter with the owned folder accepted positively moves focus to Create session");
    if (witness === undefined) throw new Error("the New-form Enter wait resolved without a positive witness");
  } while (requiresAnotherWorkspaceEnter(witness));
  return witness;
}
