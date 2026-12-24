import assert from "node:assert/strict";
import test from "node:test";
import { TerminalSurface, stripGeneratedSgr } from "../src/session-host/terminal-surface";
import { nativeFormFieldIsEmpty, OUTER_RESTORATION_BASELINE } from "./helpers/session-host-native-main-harness";
import { renderRealNewFormPane } from "./helpers/session-host-native-new-form-render";
import {
  getWorkspaceFieldValue,
  isEmptyWorkspaceField,
  isCompleteLocalNewFormFrame,
  isLocalNewFormWorkspaceCompletionFrame,
  workspaceOnlyNewCompletionFrame,
  workspaceOnlyNewFrame,
  type NewFormWorkspaceCompletion,
} from "./helpers/session-host-native-saved-main-harness";
import { nativeEditorFieldPrefix, type NativeEditorFieldLabel } from "./helpers/session-host-native-windows-contracts";

// Pure fixture-observation predicates only; no SDK, PTY or native runtime proof.
function frame(marker: NativeEditorFieldLabel, value: string): string {
  const roster = "  sibling                       │";
  const prefix = nativeEditorFieldPrefix(marker);
  const padding = " ".repeat(prefix.length);
  // The label sits beside the editable content row; the Editor's own rules stay
  // unlabeled above and below it.
  return [
    "Session host",
    `${roster}${padding}───────────────`,
    `${roster}${prefix}${value.padEnd(15)}`,
    `${roster}${padding}───────────────`,
    `${roster}enter submit | escape cancel`,
  ].join("\n");
}

test("native form witness observes empty Editor content beside its own label", () => {
  assert.equal(nativeFormFieldIsEmpty(frame("> Path", ""), "> Path"), true);
  assert.equal(nativeFormFieldIsEmpty(frame("> New name:", ""), "> New name:"), true);
});

test("native form witness rejects retained drafts and wrong field kinds", () => {
  assert.equal(nativeFormFieldIsEmpty(frame("> Path", "/retained/path"), "> Path"), false);
  assert.equal(nativeFormFieldIsEmpty(frame("> New name:", "old caption"), "> New name:"), false);
  assert.equal(nativeFormFieldIsEmpty(frame("> New name:", ""), "> Path"), false);
});

test("native form witness rejects missing borders/content rather than assuming empty", () => {
  assert.equal(nativeFormFieldIsEmpty("> Path           ", "> Path"), false);
  assert.equal(nativeFormFieldIsEmpty(frame("> Path", "").replace(/─/g, " "), "> Path"), false);
  assert.equal(nativeFormFieldIsEmpty("Session host\n> Path           ─────\n", "> Path"), false);
  assert.equal(nativeFormFieldIsEmpty("Session host\n> Path           \n", "> Path"), false);
});

// --- The shared native New-open witness uses the actual approved New-form geometry.
//
// The #857 New form draws, in the right-hand form pane: the "New session"
// header, an optional spacer, the Host selector, the optional Provider and
// Workspace selectors, the matching spacer, then the native Editor's own top
// rule, its `> Path` body row (the label padded to the shared 17-column value
// column), and its bottom rule, and its Path footer on the pane's last row.
// These fixtures reproduce that geometry at the real 120-column outer width
// (35 roster columns + 1 divider column + an 84-column form pane and a
// 67-column Editor rule); one case below proves they equal the real production
// render. No PTY, runtime, timer, or production seam is involved.

const ROSTER_COLUMNS = 35;
const ROSTER_AND_DIVIDER_COLUMNS = 36;
const FORM_PANE_COLUMNS = 84;
const WORKSPACE_LABEL = "> Path           ";
const UNFOCUSED_PATH_LABEL = "  Path           ";
const EDITOR_GUTTER = " ".repeat(WORKSPACE_LABEL.length);
const EDITOR_RULE = "─".repeat(FORM_PANE_COLUMNS - WORKSPACE_LABEL.length);
const RULE_ROW = `${EDITOR_GUTTER}${EDITOR_RULE}`;
const LEFT_ROSTER = ["  Saved conversations", "> New session", "  Quit host"];
const BLANK_PANE_PREFIX = " ".repeat(ROSTER_AND_DIVIDER_COLUMNS);
/** One selector row exactly as the form draws a short value. */
const selector = (label: string, value: string, focused = false): string =>
  `${`${focused ? ">" : " "} ${label}`.padEnd(17)}[ ${value.padEnd(26)} ]`;
const HOST_ROW = selector("Host", "Local");
const HOST_FOCUSED_ROW = selector("Host", "Local", true);
const PROVIDER_ROW = selector("Provider", "Pi");
/** The default Workspace selector (the successor of the #493 default-off checkbox). */
const DEFAULT_CHECKBOX_ROW = selector("Workspace", "Use existing directory");
const NEW_FORM_FOOTER_ROW = " Tab complete · Shift+Tab previous · Enter next · Esc cancel";
const CREATE_ROW = `${EDITOR_GUTTER}[ Create session ]`;
const SELECTOR_FOOTER_ROW = " Enter list · ←/→ change · Tab next · Shift+Tab previous · Esc back";

function hostFrameRows(left: readonly string[], right: readonly string[], undrawnFrom: number): string[] {
  const rows = [" Session host "];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if (index >= undrawnFrom) {
      // The paint stopped here: the row still holds the previous buffer's blank
      // content, not even the divider column.
      rows.push("");
      continue;
    }
    const roster = (left[index] ?? "").slice(0, ROSTER_COLUMNS).padEnd(ROSTER_COLUMNS);
    rows.push(`${roster}│${(right[index] ?? "").padEnd(FORM_PANE_COLUMNS).slice(0, FORM_PANE_COLUMNS)}`);
  }
  return rows;
}

/** One host frame whose form-pane (right) rows are exactly the supplied rows. */
function formHostFrame(right: readonly string[], undrawnFrom = Number.POSITIVE_INFINITY): string {
  return hostFrameRows(LEFT_ROSTER, right, undrawnFrom).join("\n");
}

/** One host frame around a real production-rendered form pane of any width. */
function realHostFrame(pane: readonly string[]): string {
  return [" Session host ", ...pane.map((row, index) =>
    `${(LEFT_ROSTER[index] ?? "").padEnd(ROSTER_COLUMNS)}│${row}`)].join("\n");
}

/** Rows written verbatim, for geometry a padded pane can never produce. */
function rawHostFrame(rows: readonly string[]): string {
  return rows.join("\n");
}

/**
 * The completed Local New form exactly as the native host draws it:
 * 0 header, 1 spacer, 2 Host, 3 Workspace, 4 spacer, 5 top rule, 6 Path,
 * 7 bottom rule, 8 Create session, 9 footer.
 */
function localNewFormRows(draft = ""): string[] {
  return [
    " New session ",
    "",
    HOST_ROW,
    DEFAULT_CHECKBOX_ROW,
    "",
    RULE_ROW,
    `${WORKSPACE_LABEL}${draft}`,
    RULE_ROW,
    CREATE_ROW,
    NEW_FORM_FOOTER_ROW,
  ];
}

/**
 * The completed Local New form with the optional Provider selector the native
 * host draws between Host and Workspace when it offers providers: 0 header,
 * 1 spacer, 2 Host, 3 Provider, 4 Workspace, 5 spacer, 6 top rule, 7 Path,
 * 8 bottom rule, 9 Create session, 10 footer.
 */
function localNewFormWithProviderRows(draft = ""): string[] {
  const rows = localNewFormRows(draft);
  return [...rows.slice(0, 3), PROVIDER_ROW, ...rows.slice(3)];
}

/** The same rows with the Host selector owning focus: unfocused Path, selector footer. */
function hostFocusedRows(rows: readonly string[]): string[] {
  return rows.map((line) => line === HOST_ROW ? HOST_FOCUSED_ROW
    : line.startsWith(WORKSPACE_LABEL) ? `${UNFOCUSED_PATH_LABEL}${line.slice(WORKSPACE_LABEL.length)}`
      : line === NEW_FORM_FOOTER_ROW ? SELECTOR_FOOTER_ROW : line);
}

test("shared New-open witness accepts the completed Local form with an empty or retained Workspace draft", () => {
  const empty = formHostFrame(localNewFormRows());
  assert.equal(isCompleteLocalNewFormFrame(empty), true, "the completed default-Local empty form is observed");
  assert.equal(workspaceOnlyNewFrame(empty), true, "the completed default-Local empty form is the genuine New form");
  assert.equal(isEmptyWorkspaceField(empty), true, "the completed empty body is still witnessed as empty");

  const retainedDraft = "/private/tmp/shm-abc123/saved-main-workspace-de4be0/";
  const retained = formHostFrame(localNewFormRows(retainedDraft));
  assert.equal(workspaceOnlyNewFrame(retained), true,
    "New opening with its retained Local workspace draft is the genuine New form");
  assert.equal(isEmptyWorkspaceField(retained), false,
    "the generic New-open witness never requires an empty body");
  assert.equal(getWorkspaceFieldValue(retained), retainedDraft, "the Path body is read beside its label");

  const hostFocused = formHostFrame(hostFocusedRows(localNewFormRows()));
  assert.equal(workspaceOnlyNewFrame(hostFocused), true,
    "the same completed Local form is witnessed while its Host line owns focus");
  assert.equal(workspaceOnlyNewFrame(formHostFrame(localNewFormRows().map((line) =>
    line === HOST_ROW ? HOST_FOCUSED_ROW : line))), false,
  "a focused Host line beside a still-focused Path row and Path footer is not one drawn focus");

  // The real production render at the wide and Saved Main panes is this witness's geometry.
  for (const cols of [FORM_PANE_COLUMNS, 128]) {
    const real = renderRealNewFormPane({ cols, rows: 49, typed: retainedDraft });
    const realFrame = realHostFrame(real);
    assert.equal(workspaceOnlyNewFrame(realFrame), true, `the real ${cols}-column New form is witnessed: ${JSON.stringify(real)}`);
    assert.equal(getWorkspaceFieldValue(realFrame), retainedDraft);
  }
});

test("shared New-open witness accepts the default Pi Provider line drawn above Workspace", () => {
  const empty = formHostFrame(localNewFormWithProviderRows());
  assert.equal(isCompleteLocalNewFormFrame(empty), true,
    "the completed default-Local empty form with its complete default Provider line is observed");
  assert.equal(workspaceOnlyNewFrame(empty), true,
    "the drawn Provider line is part of the genuine New form, never a synthetic field");
  assert.equal(isEmptyWorkspaceField(empty), true,
    "the bordered empty body is still witnessed as empty beside the Provider line");

  const retainedDraft = "/private/tmp/shm-abc123/saved-main-workspace-de4be0/";
  assert.equal(workspaceOnlyNewFrame(formHostFrame(localNewFormWithProviderRows(retainedDraft))), true,
    "the Provider layout with its retained Local workspace draft is the genuine New form");

  assert.equal(workspaceOnlyNewFrame(formHostFrame(hostFocusedRows(localNewFormWithProviderRows()))), true,
    "the Provider layout is witnessed while its Host line owns focus");

  // A host that offers no provider, and a pane with no spare row, draw the form
  // without the Provider line.
  assert.equal(isCompleteLocalNewFormFrame(formHostFrame(localNewFormRows())), true,
    "the completed no-Provider Local form remains the genuine New form");

  // The real production render with offered native targets is this geometry.
  const targets = [
    { id: "claude", backend: "claude", label: "Claude Code (default)" },
    { id: "codex", backend: "codex", label: "Codex CLI (default)" },
  ] as const;
  const real = renderRealNewFormPane({ cols: FORM_PANE_COLUMNS, rows: 23, nativeCliTargets: targets });
  assert.ok(real.some((row) => row.trimEnd() === PROVIDER_ROW), JSON.stringify(real));
  assert.equal(workspaceOnlyNewFrame(realHostFrame(real)), true, "the real Provider layout is witnessed");
});

test("shared New-open witness rejects incomplete, altered, duplicated, and misordered Provider rows", () => {
  const rows = localNewFormWithProviderRows();
  const rejects = (right: readonly string[], reason: string): void => {
    const frame = formHostFrame(right);
    assert.equal(isCompleteLocalNewFormFrame(frame), false, reason);
    assert.equal(workspaceOnlyNewFrame(frame), false, `${reason}: the shared New-open witness keeps waiting`);
  };
  const withProvider = (row: string): string[] => rows.map((line, index) => index === 3 ? row : line);

  rejects(withProvider(selector("Provider", "Pi", true)),
    "a Provider line that owns the form's focus is not the drawn default");
  rejects(withProvider(selector("Provider", "Claude Code")),
    "an explicitly chosen non-Pi provider is not the default New form");
  rejects(withProvider(PROVIDER_ROW.slice(0, 22)),
    "a Provider value painted only partway is not a complete drawn line");
  rejects(withProvider(selector("Provider", "...")),
    "a truncated Provider value is not the complete default choice");
  rejects(withProvider("  Provider"),
    "a bare Provider caption with no drawn value is never evidence");
  rejects([...rows.slice(0, 4), PROVIDER_ROW, ...rows.slice(4)],
    "two Provider rows are not one drawn control");
  rejects([...rows.slice(0, 3), "", ...rows.slice(3)],
    "a Provider line one row below the Host line is not its drawn slot");
  rejects([rows[0]!, rows[1]!, rows[3]!, rows[2]!, ...rows.slice(4)],
    "the drawn order is Host then Provider, never Provider above Host");
  rejects([rows[0]!, rows[1]!, rows[2]!, rows[4]!, rows[3]!, ...rows.slice(5)],
    "the drawn order is Provider then Workspace, never Workspace above Provider");

  // A Provider control drawn anywhere else in the form pane is a second or
  // misplaced control, never the drawn default: the whole pane is surveyed, so
  // a matching Editor box above or below it cannot carry the frame.
  const plain = localNewFormRows();
  rejects([...plain.slice(0, 8), PROVIDER_ROW, ...plain.slice(8)],
    "a Provider control below the form's bottom border is not its drawn slot");
  rejects([...plain.slice(0, 8), selector("Provider", "Claude Code"), ...plain.slice(8)],
    "a trailing non-Pi Provider selection is never the default New form");
  rejects([...plain.slice(0, 7), PROVIDER_ROW, ...plain.slice(7)],
    "a Provider control between the labelled row and the bottom border is not evidence");
  rejects([...rows.slice(0, 9), PROVIDER_ROW, ...rows.slice(9)],
    "a second Provider control below the Provider layout's bottom border is not one drawn control");
  rejects([...rows.slice(0, 7), PROVIDER_ROW, ...rows.slice(7)],
    "a second Provider control inside the Editor box is never the drawn slot");

  rejects([...rows.slice(0, 5), "", ...rows.slice(5)],
    "the spacer pair is one row each: the field never sits a further row below the selectors");
  rejects([...rows.slice(0, 6), ...rows.slice(7)],
    "a missing top rule beside a drawn Provider line is never a bordered Editor");
  rejects([...rows.slice(0, 8), `${EDITOR_GUTTER}${"─".repeat(40)}`, ...rows.slice(9)],
    "a bottom rule of a different width than the top rule is stale geometry beside a Provider line");
  rejects(rows.map((line, index) => index === 2 ? selector("Host", "build-box") : line),
    "a non-Local Host destination never becomes the default Local form by drawing a Provider line");

  // Only a selector control row is surveyed: a Path draft whose own text
  // mentions a provider is body content, and the completed form stays accepted.
  assert.equal(workspaceOnlyNewFrame(formHostFrame(localNewFormRows("Provider       [ Pi ]"))), true,
    "a workspace draft whose text mentions a provider is body content, not a second control row");

  // The reproduced partial paint of the Provider layout: the complete header,
  // selectors, top rule and labelled body row, with the bottom rule's row not
  // yet repainted. Every caption the substring witnesses read is present, so
  // only the complete bordered Editor can admit the frame.
  const partial = formHostFrame(rows, 8);
  assert.equal(partial.includes("New session"), true);
  assert.equal(partial.includes(PROVIDER_ROW), true);
  assert.equal(partial.includes(WORKSPACE_LABEL), true);
  assert.equal(isCompleteLocalNewFormFrame(partial), false,
    "a Provider layout whose bottom Editor rule is not yet drawn is not an open New form");
  assert.equal(workspaceOnlyNewFrame(partial), false,
    "the shared New-open witness keeps waiting for the completed bordered Editor");

  // The same Provider geometry drawn in the left roster pane instead of the
  // form pane is never right-pane evidence.
  const wrongPane = hostFrameRows(rows, ["", "", ""], Number.POSITIVE_INFINITY).join("\n");
  assert.equal(wrongPane.includes("Provider"), true);
  assert.equal(isCompleteLocalNewFormFrame(wrongPane), false,
    "the Provider layout drawn in the left roster pane is never right-pane evidence");
});

// The #493 default-off checkbox row is succeeded by the #857 Workspace selector,
// drawn above Path; the two checkbox-titled cases below pin that selector.
test("shared New-open witness accepts the default-off checkbox below Workspace and the layout with no row for it", () => {
  assert.equal(isCompleteLocalNewFormFrame(formHostFrame(localNewFormRows())), true,
    "the completed Local form with its default Workspace selector is observed");
  assert.equal(isCompleteLocalNewFormFrame(formHostFrame(localNewFormWithProviderRows())), true,
    "the Provider layout with its default Workspace selector is observed");
  // A draft whose own text mentions the caption is body content, not a control.
  assert.equal(workspaceOnlyNewFrame(formHostFrame(localNewFormRows("Workspace      [ Use existing directory ]"))), true,
    "a workspace draft whose text mentions the selector is body content, not a second control row");

  // These wide Local forms must draw Workspace, whether or not Provider is offered.
  const rows = localNewFormRows();
  assert.equal(isCompleteLocalNewFormFrame(formHostFrame([...rows.slice(0, 3), ...rows.slice(4)])), false,
    "a wide Local form without Workspace is incomplete");
  const providerRows = localNewFormWithProviderRows();
  assert.equal(isCompleteLocalNewFormFrame(formHostFrame([...providerRows.slice(0, 4), ...providerRows.slice(5)])), false,
    "Provider does not substitute for the Workspace selector");
  // Without spacer rows (a short pane) the same order is drawn tightly.
  assert.equal(isCompleteLocalNewFormFrame(formHostFrame([rows[0]!, rows[2]!, rows[3]!, ...rows.slice(5)])), true,
    "the tight layout with no spacer rows is the genuine New form");
  assert.equal(isCompleteLocalNewFormFrame(formHostFrame([...rows.slice(0, 9), "", " ! field notice ", "", rows[9]!])), true,
    "a notice row between the Editor and the footer is a drawn row of the form");
});

test("shared New-open witness rejects unpainted, altered, duplicated, and misplaced checkbox rows", () => {
  const rows = localNewFormRows();
  const providerRows = localNewFormWithProviderRows();
  const rejects = (right: readonly string[], reason: string, undrawnFrom = Number.POSITIVE_INFINITY): void => {
    const frame = formHostFrame(right, undrawnFrom);
    assert.equal(isCompleteLocalNewFormFrame(frame), false, reason);
    assert.equal(workspaceOnlyNewFrame(frame), false, `${reason}: the shared New-open witness keeps waiting`);
  };
  const withSelector = (row: string): string[] => rows.map((line, index) => index === 3 ? row : line);

  // The partial paint with the Editor complete but the footer row not yet drawn.
  rejects(rows, "a form whose bottom rule is drawn but whose footer row is not yet painted is not open", 9);
  rejects(providerRows, "the Provider layout with its footer row not yet painted is not open", 10);
  rejects([...rows.slice(0, 8), "", rows[9]!], "a missing Create session button is a partial paint");
  rejects([...rows.slice(0, 8), rows[8]!.replace("  [", "> ["), rows[9]!], "a focused button is not Path focus");
  rejects([...rows.slice(0, 9), ""], "a blank row where the footer belongs is a partial paint");
  rejects([...rows.slice(0, 9), " stale transcript row", rows[9]!],
    "a stale row between the Editor and the footer is never ignored");

  rejects(withSelector(selector("Workspace", "Create directory")),
    "another Workspace mode is never the freshly opened default form");
  rejects(withSelector(selector("Workspace", "Use existing directory", true)),
    "a Workspace selector that owns the form's focus is not the drawn default");
  rejects(withSelector(selector("Workspace", "Clone Git repository (unsupported here)")),
    "an unsupported retained intent is never the default Local form");
  rejects(withSelector(selector("Workspace", "Use existing dir...")),
    "a truncated Workspace value is not the complete drawn default");
  rejects(withSelector(DEFAULT_CHECKBOX_ROW.slice(0, 24)),
    "a Workspace selector painted only partway is not the complete drawn default");
  rejects([...rows.slice(0, 4), DEFAULT_CHECKBOX_ROW, ...rows.slice(4)],
    "two Workspace selector rows are not one drawn control");
  rejects([...rows.slice(0, 3), "", ...rows.slice(3)],
    "a Workspace selector one row below its drawn slot is not the completed form");
  rejects([...rows.slice(0, 2), DEFAULT_CHECKBOX_ROW, HOST_ROW, ...rows.slice(4)],
    "a Workspace selector above Host is not its drawn slot");
  rejects([...rows.slice(0, 7), DEFAULT_CHECKBOX_ROW, ...rows.slice(7)],
    "a Workspace selector between the labelled row and the bottom border is not evidence");
  rejects([...providerRows.slice(0, 9), DEFAULT_CHECKBOX_ROW, ...providerRows.slice(9)],
    "a second Workspace selector below the Provider layout's Editor is not one drawn control");

  // The same selector geometry drawn in the left roster pane is never evidence.
  const wrongPane = hostFrameRows(rows, ["", "", ""], Number.POSITIVE_INFINITY).join("\n");
  assert.equal(wrongPane.includes("Use existing"), true, "the roster pane really drew the selector caption");
  assert.equal(isCompleteLocalNewFormFrame(wrongPane), false,
    "the selector layout drawn in the left roster pane is never right-pane evidence");
});

test("shared New-open witness rejects the reproduced partial paint whose bottom Editor rule is not yet drawn", () => {
  // The incomplete frame: New session, the selectors, the top Editor rule and
  // the empty labelled body row, with the bottom-rule row not yet repainted.
  // Caption-only text admits it, so it must not be evidence.
  const partial = formHostFrame(localNewFormRows(), 7);
  assert.equal(partial.includes("New session"), true);
  assert.equal(partial.includes(WORKSPACE_LABEL), true);
  assert.equal(partial.includes("Label:"), false);
  assert.equal(partial.includes("Profile:"), false);
  assert.equal(isCompleteLocalNewFormFrame(partial), false,
    "a header, Host line, top rule and labelled row without the drawn bottom rule is not an open New form");
  assert.equal(workspaceOnlyNewFrame(partial), false,
    "the shared New-open witness keeps waiting for the completed bordered Editor");
  assert.equal(nativeFormFieldIsEmpty(partial, "> Path"), false,
    "the unchanged bordered-field witness still refuses the missing bottom rule");
});

test("shared New-open witness rejects absent, relocated, and altered Host lines", () => {
  const rows = localNewFormRows();
  assert.equal(workspaceOnlyNewFrame(formHostFrame([...rows.slice(0, 2), ...rows.slice(3)])), false,
    "the caption-only geometry with no Host line is not the approved New form");
  assert.equal(workspaceOnlyNewFrame(formHostFrame(rows.map((line, index) =>
    index === 2 ? selector("Host", "build-box") : line))), false,
  "a non-Local Host destination is not the default Local New form");
  assert.equal(workspaceOnlyNewFrame(formHostFrame(rows.map((line, index) =>
    index === 2 ? "  Host           Local" : line))), false,
  "a Host caption without its drawn selector value is not evidence");
  assert.equal(workspaceOnlyNewFrame(formHostFrame([...rows.slice(0, 2), "", ...rows.slice(2)])), false,
    "the Host line must sit in its drawn row directly below the New session header and spacer");
  assert.equal(workspaceOnlyNewFrame(formHostFrame([...rows.slice(0, 6), "", ...rows.slice(6)])), false,
    "the labelled Path row must be the Editor's own body row directly below its top rule");
});

test("shared New-open witness rejects missing rules, missing content, and unaligned rules", () => {
  const rows = localNewFormRows();
  const replace = (index: number, row: string): string[] => rows.map((line, at) => at === index ? row : line);
  assert.equal(workspaceOnlyNewFrame(formHostFrame(replace(5, ""))), false,
    "a missing top rule is never a bordered Editor");
  assert.equal(workspaceOnlyNewFrame(formHostFrame(replace(7, ""))), false,
    "a missing bottom rule is never a bordered Editor");
  assert.equal(workspaceOnlyNewFrame(formHostFrame(replace(5, EDITOR_GUTTER + " ".repeat(EDITOR_RULE.length)))), false,
    "blank space where the top rule belongs is not a rule");
  assert.equal(workspaceOnlyNewFrame(formHostFrame(replace(7, EDITOR_GUTTER + "─".repeat(40)))), false,
    "a bottom rule of a different width than the top rule is stale geometry, not a completed field");
  assert.equal(workspaceOnlyNewFrame(formHostFrame(replace(5, EDITOR_RULE).map((line, at) => at === 7 ? EDITOR_RULE : line))),
    false, "a rule starting at the pane's first column is a transcript divider, not the field's own border");
  assert.equal(workspaceOnlyNewFrame(formHostFrame([...rows.slice(0, 6), ...rows.slice(7)])), false,
    "a bordered field with no labelled content row is not an open form");
  assert.equal(workspaceOnlyNewFrame(formHostFrame(replace(6, `${"> Path".padEnd(13)}/private/tmp/x`))), false,
    "a Path label not padded to the shared value column is not the drawn form");
  const clipped = rawHostFrame([
    " Session host ",
    ...rows.slice(0, 6).map((row) => `${BLANK_PANE_PREFIX}${row}`),
    `${BLANK_PANE_PREFIX}> Path`,
    ...rows.slice(7).map((row) => `${BLANK_PANE_PREFIX}${row}`),
  ]);
  assert.equal(workspaceOnlyNewFrame(clipped), false,
    "a clipped label with no drawn content region is not an open form");
  const editForm = [" Edit native session name ", " Current name (display only; type a complete replacement): ",
    " old caption", rows[5]!, "> New name: ".padEnd(FORM_PANE_COLUMNS), rows[7]!];
  assert.equal(workspaceOnlyNewFrame(formHostFrame(editForm)), false,
    "the Edit form's bordered name field is not the New form");
});

test("shared New-open witness rejects left-pane captions, transcript text, and synthetic Label/Profile fields", () => {
  assert.equal(workspaceOnlyNewFrame(formHostFrame(["", "", ""])), false,
    "a frame whose form pane holds no New-form content is not an open New form");
  // The approved geometry drawn in the left roster pane instead of the form pane.
  const wrongPane = hostFrameRows(localNewFormRows(), ["", "", ""], Number.POSITIVE_INFINITY).join("\n");
  assert.equal(wrongPane.includes("New session"), true);
  assert.equal(wrongPane.includes("> Path"), true);
  assert.equal(isCompleteLocalNewFormFrame(wrongPane), false,
    "the same geometry drawn in the left roster pane is never right-pane evidence");

  const transcript = formHostFrame([
    "New session",
    HOST_ROW,
    `${WORKSPACE_LABEL}/private/tmp/retained/path`,
    "",
    " the child transcript mentions the form",
  ]);
  assert.equal(workspaceOnlyNewFrame(transcript), false,
    "Main-transcript captions mentioning the form are never evidence");

  const rows = localNewFormRows();
  assert.equal(workspaceOnlyNewFrame(formHostFrame([...rows.slice(0, 9), "  Label: ", rows[9]!])), false,
    "a synthetic Label field disqualifies the frame even with the completed Local structure");
  assert.equal(workspaceOnlyNewFrame(formHostFrame([...rows.slice(0, 9), "  Profile: default", rows[9]!])), false,
    "a synthetic Profile field disqualifies the frame even with the completed Local structure");
});

// --- The dedicated native workspace-completion witness.
//
// While the native filesystem provider shows its suggestion, the pinned SDK
// Editor renders its completion list below its own bottom rule, indented to the
// Editor's value column, and the form's Path footer still closes the pane. The
// New-open witness keeps rejecting this open-menu state; the completion wait
// uses a witness bound to one exact draft and suggestion.

const COMPLETION_DRAFT = "/tmp/shm-U7HSUD/row-lifecycle-a-";
const COMPLETION_SUGGESTION = "row-lifecycle-a-75d3cd/";
const EXPECTED_COMPLETION: NewFormWorkspaceCompletion = { draft: COMPLETION_DRAFT, suggestion: COMPLETION_SUGGESTION };

/**
 * The native row-lifecycle completion frame at 120x50, rebuilt for the #857
 * layout from the real render's rows (trailing blanks elided).
 */
function capturedCompletionFrame(): string {
  const rows = [
    "Session host",
    " Sessions (0)                      │ New session",
    "  Saved conversations              │",
    "> New session                      │" + HOST_ROW,
    "  Settings                         │" + DEFAULT_CHECKBOX_ROW,
    "  Quit host                        │",
    "                                   │" + RULE_ROW,
    "                                   │" + WORKSPACE_LABEL + COMPLETION_DRAFT,
    "                                   │" + RULE_ROW,
    "                                   │" + EDITOR_GUTTER + "→ " + COMPLETION_SUGGESTION,
    "                                   │" + CREATE_ROW,
  ];
  while (rows.length < 49) rows.push(`${" ".repeat(ROSTER_COLUMNS)}│`);
  rows.push("q quit                             │" + NEW_FORM_FOOTER_ROW);
  return rows.map((row) => row.padEnd(120)).join("\n");
}

/** The Local New form with the given Editor completion rows between its bottom rule and Create session. */
function localNewFormCompletionRows(
  completion: readonly string[] = [`${EDITOR_GUTTER}→ ${COMPLETION_SUGGESTION}`],
  draft = COMPLETION_DRAFT,
): string[] {
  const rows = localNewFormRows(draft);
  return [...rows.slice(0, 8), ...completion, rows[8]!, "", rows[9]!];
}

function completionAccepted(right: readonly string[], expected = EXPECTED_COMPLETION): boolean {
  return workspaceOnlyNewCompletionFrame(formHostFrame(right), expected);
}

test("completion witness accepts the captured native frame the New-open witness rightly rejects", () => {
  const captured = capturedCompletionFrame();
  const clippedBody = captured.split("\n").map((row) =>
    row.includes(WORKSPACE_LABEL) ? row.slice(0, -1) : row).join("\n");
  assert.equal(workspaceOnlyNewCompletionFrame(clippedBody, EXPECTED_COMPLETION), false,
    "the exact draft and suggestion do not make a clipped Path body complete");
  assert.equal(isLocalNewFormWorkspaceCompletionFrame(captured, EXPECTED_COMPLETION), true,
    "the native completion geometry with its list below the whole Editor render is observed");
  assert.equal(workspaceOnlyNewCompletionFrame(captured, EXPECTED_COMPLETION), true);
  assert.equal(getWorkspaceFieldValue(captured), COMPLETION_DRAFT, "the Editor body still holds the literal typed draft");
  assert.equal(isCompleteLocalNewFormFrame(captured), false,
    "the New-open witness keeps rejecting an open completion menu");
  assert.equal(workspaceOnlyNewFrame(captured), false);
});

test("completion witness recognizes the macOS saved and resume workspace suggestion shapes", () => {
  for (const stem of ["saved-main-workspace", "resume-workspace"]) {
    const draft = `/private/tmp/owned-native-fixture/${stem}-`;
    const suggestion = `${stem}-abcdef/`;
    const frame = formHostFrame(localNewFormCompletionRows([`${EDITOR_GUTTER}→ ${suggestion}`], draft));
    assert.equal(workspaceOnlyNewCompletionFrame(frame, { draft, suggestion }), true,
      `${stem}: the exact draft and selected owned folder are a completion frame`);
    assert.equal(workspaceOnlyNewFrame(frame), false,
      `${stem}: the open-form witness is not used while the menu is displayed`);
    assert.equal(workspaceOnlyNewCompletionFrame(frame, { draft: `${draft}x`, suggestion }), false);
    assert.equal(workspaceOnlyNewCompletionFrame(frame, { draft, suggestion: `${stem}-other/` }), false);
  }
  // A draft longer than one body row is read across the Editor's wrapped rows.
  const long = `/private/var/folders/zz/abcdefghijklmnop/T/prg-ABCDEF/owned-native-fixture/saved-main-workspace-`;
  const split = FORM_PANE_COLUMNS - WORKSPACE_LABEL.length - 1;
  const wrapped = localNewFormCompletionRows([`${EDITOR_GUTTER}→ saved-main-workspace-abcdef/`], long.slice(0, split));
  wrapped.splice(7, 0, `${EDITOR_GUTTER}${long.slice(split)}`);
  assert.equal(workspaceOnlyNewCompletionFrame(formHostFrame(wrapped),
    { draft: long, suggestion: "saved-main-workspace-abcdef/" }), true, "a wrapped draft is rejoined");
});

test("completion witness accepts the synthetic geometry with focused Host and default Provider line", () => {
  assert.equal(completionAccepted(localNewFormCompletionRows()), true);
  const rows = localNewFormCompletionRows();
  const withProvider = [...rows.slice(0, 3), PROVIDER_ROW, ...rows.slice(3)];
  assert.equal(completionAccepted(withProvider), true, "the default Provider line shifts the whole block by one row");
  const focusedProvider = [...rows.slice(0, 3), selector("Provider", "Pi", true), ...rows.slice(3)];
  assert.equal(completionAccepted(focusedProvider), false, "a focused Provider control is never the drawn default");
  // The Path field, not the Host selector, owns a completion list, so a
  // Host-focused frame never qualifies.
  assert.equal(completionAccepted(hostFocusedRows(rows)), false,
    "a Host-focused form is not the Path field's open completion");
});

test("completion witness is bound to the exact draft and the exact owned suggestion", () => {
  const rows = localNewFormCompletionRows();
  for (const draft of [COMPLETION_DRAFT.slice(0, -1), `${COMPLETION_DRAFT}7`, "/tmp/shm-OTHER/row-lifecycle-a-"]) {
    assert.equal(completionAccepted(rows, { draft, suggestion: COMPLETION_SUGGESTION }), false,
      `a different draft (${draft}) never qualifies`);
  }
  for (const suggestion of ["row-lifecycle-a-75d3c/", "row-lifecycle-a-75d3cdx/", "row-lifecycle-b-75d3cd/"]) {
    assert.equal(completionAccepted(rows, { draft: COMPLETION_DRAFT, suggestion }), false,
      `a different expected suggestion (${suggestion}) never matches the drawn one`);
  }
  for (const drawn of ["row-lifecycle-a-75d3cd", "row-lifecycle-a-75d3c/", `${COMPLETION_SUGGESTION}x`,
    `${COMPLETION_SUGGESTION} extra`, `/tmp/shm-U7HSUD/${COMPLETION_SUGGESTION}`]) {
    assert.equal(completionAccepted(localNewFormCompletionRows([`${EDITOR_GUTTER}→ ${drawn}`])), false,
      `a partial, extended, or path-shaped drawn suggestion (${drawn}) never qualifies`);
  }
  assert.equal(completionAccepted(localNewFormCompletionRows(undefined, "")), false, "an empty body never qualifies");
});

test("completion witness rejects absent, unselected, misplaced, duplicated, and extra suggestion rows", () => {
  const selected = `${EDITOR_GUTTER}→ ${COMPLETION_SUGGESTION}`;
  assert.equal(completionAccepted(localNewFormCompletionRows([])), false,
    "the menu not yet painted (blank rows directly below the rule) is not the completion state");
  assert.equal(completionAccepted(localNewFormCompletionRows([`${EDITOR_GUTTER}  ${COMPLETION_SUGGESTION}`])), false,
    "an unselected suggestion row is not the selected owned folder");
  for (const column of [0, 2, WORKSPACE_LABEL.length - 1, WORKSPACE_LABEL.length + 1]) {
    assert.equal(completionAccepted(localNewFormCompletionRows([`${" ".repeat(column)}→ ${COMPLETION_SUGGESTION}`])), false,
      `a suggestion drawn at column ${column} is not at the Editor's content column`);
  }
  assert.equal(completionAccepted(localNewFormCompletionRows([`${"> stale".padEnd(WORKSPACE_LABEL.length)}→ ${COMPLETION_SUGGESTION}`])),
    false, "a suggestion row whose Editor gutter holds other drawn text is not the Editor's own list row");
  assert.equal(completionAccepted(localNewFormCompletionRows([selected, selected])), false, "a duplicated suggestion row");
  assert.equal(completionAccepted(localNewFormCompletionRows([selected, `${EDITOR_GUTTER}  row-lifecycle-a-other/`])), false,
    "a second, unrelated suggestion row between the list and the footer");
  assert.equal(completionAccepted(localNewFormCompletionRows([`${EDITOR_GUTTER}  row-lifecycle-a-other/`, selected])), false,
    "an unrelated suggestion row above the selected one");
  assert.equal(completionAccepted(localNewFormCompletionRows([selected, `${EDITOR_GUTTER}  (1/2)`])), false,
    "a scroll indicator means more than the single expected suggestion");
  assert.equal(completionAccepted(localNewFormCompletionRows([`${EDITOR_GUTTER}  No matching commands`])), false,
    "a no-match row is never the completion");

  const rows = localNewFormCompletionRows();
  const staleBelow = [...rows.slice(0, 9), `${EDITOR_GUTTER}→ row-lifecycle-a-old/`, ...rows.slice(9)];
  assert.equal(completionAccepted(staleBelow), false, "a stale second completion list elsewhere in the pane");
  const repeatedBelow = [...rows.slice(0, 9), ` ${COMPLETION_SUGGESTION}`, ...rows.slice(9)];
  assert.equal(completionAccepted(repeatedBelow), false, "the suggestion repeated elsewhere in the pane");
  const swapped = [...rows.slice(0, 8), rows[11]!, rows[8]!];
  assert.equal(completionAccepted(swapped), false, "the footer drawn above the completion list");
});

// The #493 checkbox slot after the list is succeeded by the #857 Path footer
// closing the pane; this checkbox-titled case pins that footer.
test("completion witness requires the complete default checkbox in the slot after the list", () => {
  const rows = localNewFormCompletionRows();
  assert.equal(completionAccepted([...rows.slice(0, 3), ...rows.slice(4)]), false,
    "an exact suggestion does not substitute for the Workspace selector");
  const withFooter = (row: string | undefined): string[] =>
    row === undefined ? rows.slice(0, -1) : [...rows.slice(0, -1), row];
  assert.equal(completionAccepted(withFooter(undefined)), false, "no footer row at all");
  for (const row of ["", SELECTOR_FOOTER_ROW, " Tab complete · Shift+Tab previous · Enter next",
    " Tab next · Shift+Tab previous · Enter next · Esc cancel", " enter create | esc cancel"]) {
    assert.equal(completionAccepted(withFooter(row)), false, `the footer slot drawn as ${JSON.stringify(row)}`);
  }
  assert.equal(completionAccepted([...rows.slice(0, -1), NEW_FORM_FOOTER_ROW, "", NEW_FORM_FOOTER_ROW]), false,
    "a duplicated footer row");
});

test("completion witness rejects partial borders, wrong Host, wrong pane, and synthetic fields", () => {
  const rows = localNewFormCompletionRows();
  const replace = (index: number, row: string): string[] => rows.map((line, at) => at === index ? row : line);
  assert.equal(completionAccepted(replace(5, "")), false, "missing top rule");
  assert.equal(completionAccepted(replace(7, "")), false, "bottom rule not yet painted");
  assert.equal(completionAccepted(replace(7, `${EDITOR_GUTTER}${"─".repeat(30)}`)), false, "partial bottom rule");
  assert.equal(completionAccepted(replace(2, selector("Host", "remote-a"))), false, "a non-Local Host");
  assert.equal(completionAccepted(replace(0, " Edit native session name ")), false, "not the New form header");

  const wrongPane = hostFrameRows(rows, ["", "", ""], Number.POSITIVE_INFINITY).join("\n");
  assert.equal(isLocalNewFormWorkspaceCompletionFrame(wrongPane, EXPECTED_COMPLETION), false,
    "the geometry drawn in the left roster pane is never right-pane evidence");
  const rosterOnly = hostFrameRows([`  ${COMPLETION_SUGGESTION}`, "> New session"], localNewFormCompletionRows([]),
    Number.POSITIVE_INFINITY).join("\n");
  assert.equal(isLocalNewFormWorkspaceCompletionFrame(rosterOnly, EXPECTED_COMPLETION), false,
    "the folder name in the left roster is not a drawn suggestion");

  for (const field of ["  Label: ", "  Profile: default"]) {
    const synthetic = [...rows.slice(0, 9), field, ...rows.slice(9)];
    assert.equal(completionAccepted(synthetic), false, `${field.trim()} disqualifies the Workspace-only form`);
  }
});

test("completion witness refuses malformed expectations instead of loosening the match", () => {
  const frame = formHostFrame(localNewFormCompletionRows());
  for (const expected of [
    { draft: "", suggestion: COMPLETION_SUGGESTION },
    { draft: ` ${COMPLETION_DRAFT}`, suggestion: COMPLETION_SUGGESTION },
    { draft: `${COMPLETION_DRAFT}\n`, suggestion: COMPLETION_SUGGESTION },
    { draft: COMPLETION_DRAFT, suggestion: "" },
    { draft: COMPLETION_DRAFT, suggestion: "/" },
    { draft: COMPLETION_DRAFT, suggestion: "row-lifecycle-a-75d3cd" },
    { draft: COMPLETION_DRAFT, suggestion: "shm-U7HSUD/row-lifecycle-a-75d3cd/" },
    { draft: COMPLETION_DRAFT, suggestion: " row-lifecycle-a-75d3cd/" },
  ]) {
    assert.throws(() => isLocalNewFormWorkspaceCompletionFrame(frame, expected), TypeError, JSON.stringify(expected));
  }
});

test("native outer restoration witness survives the actual tiny-pane resize sequence in the primary buffer", async () => {
  assert.ok(Array.from(OUTER_RESTORATION_BASELINE).length <= 24,
    "the complete primary-buffer witness fits the narrowest tested geometry");
  const surface = new TerminalSurface(120, 50);
  try {
    surface.write(`\x1b[2J\x1b[H${OUTER_RESTORATION_BASELINE}`);
    await surface.flush();
    surface.write("\x1b[?1049h");
    await surface.flush();
    for (const [cols, rows] of [[52, 30], [24, 5], [52, 30], [120, 50], [100, 30], [52, 20], [120, 50]]) {
      surface.resize(cols!, rows!);
      await surface.flush();
    }
    surface.write("\x1b[?1049l");
    await surface.flush();
    assert.ok(surface.frame().lines.map(stripGeneratedSgr).join("\n").includes(OUTER_RESTORATION_BASELINE),
      "leaving the alternate buffer preserves the complete real pre-entry primary-buffer witness");
  } finally {
    surface.dispose();
  }
});
