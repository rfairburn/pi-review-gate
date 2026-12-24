/**
 * Pure regression tests for the test-only positive New-form witnesses
 * (`tests/helpers/session-host-native-new-form-witness.ts`).
 *
 * These are the witnesses `MainPtyDriver.createNativeSession` and the native CLI
 * Main scenario use to decide whether one Path Enter already took the New
 * submission or only accepted the field's exact owned-folder completion. The
 * behaviour under test is the false positive they replace: a real Main frame is
 * repainted row by row with no atomic frame marker, so a partial redraw can
 * briefly draw no `> Path` row at all while the form is still open and has
 * submitted nothing. Nothing here touches a real PTY, host, or child: every
 * frame is synthetic fixture text at the real 120-column outer geometry, and no
 * timing is involved.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  NATIVE_PANE_START,
  SIDEBAR_COLUMNS,
} from "./helpers/session-host-native-roster-witness";
import {
  captureStartIdentities,
  completeNewFormDrawn,
  nativeEditorBodyShowsCompletion,
  newFormFooterDrawn,
  newFormPendingCreateDrawn,
  newFormWorkspaceValue,
  observeFreshStart,
  observeWorkspaceSubmitWitness,
  newFormCreateReady,
  requiresAnotherWorkspaceEnter,
  submitWorkspaceWithEnter,
  type StartEventCandidate,
  type WorkspaceSubmitWitness,
} from "./helpers/session-host-native-new-form-witness";
import { renderRealNewFormPane } from "./helpers/session-host-native-new-form-render";

const WORKSPACE = "/owned/scratch/workspace-alpha";
const COMPLETED = `${WORKSPACE}/`;
/**
 * The real wide Main layout: the production 35-column roster, one divider
 * column, and everything the 120-column outer terminal leaves as the form
 * pane.
 */
const OUTER_COLUMNS = 120;
const ROSTER_COLUMNS = SIDEBAR_COLUMNS;
const FORM_PANE_COLUMNS = OUTER_COLUMNS - NATIVE_PANE_START;
/** The New form's own footer, drawn only while the New form is on screen (#857). */
const NEW_FORM_FOOTER = " Tab complete · Shift+Tab previous · Enter next · Esc cancel";
/** The Create session button drawn directly below the Path field (#1059). */
const CREATE_ROW = "                 [ Create session ]";
/** The New form's Local Host selector exactly as drawn (#857). */
const LOCAL_HOST_ROW = "  Host           [ Local                      ]";
/** The wide Local form's default Workspace selector, drawn above Path (#857). */
const EXISTING_WORKSPACE_ROW = "  Workspace      [ Use existing directory     ]";
const LEFT_ROSTER = ["  Saved conversations", "> New session", "  Quit host"];

/** One host frame whose form-pane (right) rows are exactly the supplied rows. */
function hostFrame(right: readonly string[]): string {
  const rows = [" Session host "];
  for (let index = 0; index < Math.max(LEFT_ROSTER.length, right.length); index += 1) {
    const roster = (LEFT_ROSTER[index] ?? "").padEnd(ROSTER_COLUMNS);
    rows.push(`${roster}│${(right[index] ?? "").padEnd(FORM_PANE_COLUMNS)}`);
  }
  return rows.join("\n");
}

/** Rows written verbatim, for geometry a padded pane can never produce. */
function rawHostFrame(rows: readonly string[]): string {
  return rows.join("\n");
}

/** The focused Path label as drawn, padded to the Editor's field column (#857). */
const WORKSPACE_LABEL = "> Path           ";
/**
 * The pinned public Editor draws its own horizontal rules at its field column,
 * so the field body always sits between two of them.
 */
const EDITOR_FIELD_COLUMNS = 40;
const EDITOR_INDENT = " ".repeat(WORKSPACE_LABEL.length);
const EDITOR_RULE_LINE = "─".repeat(EDITOR_FIELD_COLUMNS);
const EDITOR_RULE = EDITOR_INDENT + EDITOR_RULE_LINE;

/**
 * The New form's Path field exactly as the public native Editor draws it:
 * its own top rule, then the labelled editable row (the label sits immediately
 * left of the field column, never beside a rule), then its own bottom rule.
 */
function editorBox(fieldValue: string): string[] {
  return [EDITOR_RULE, `${WORKSPACE_LABEL}${fieldValue}`, EDITOR_RULE];
}

/**
 * A New form whose Path field is one specific drawn Editor box, so a single
 * geometry defect can be isolated from everything else about the frame.
 */
function formWithEditor(box: readonly string[]): string {
  return hostFrame([" New session ", LOCAL_HOST_ROW, EXISTING_WORKSPACE_ROW, ...box, CREATE_ROW, NEW_FORM_FOOTER]);
}

/**
 * A frame shaped like the real wide New form: the form's own header, the fixed
 * Local Host line, the labelled Path row, and the New form's footer.
 * `fieldValue === undefined` drops that labelled row entirely, the way a partial
 * repaint does.
 */
function newFormFrame(fieldValue: string | undefined, options: {
  readonly footer?: boolean;
  readonly pending?: boolean;
} = {}): string {
  const pane = [" New session ", LOCAL_HOST_ROW, EXISTING_WORKSPACE_ROW];
  if (fieldValue !== undefined) pane.push(...editorBox(fieldValue), CREATE_ROW);
  if (options.pending === true) pane.push(" Starting (request 1) ");
  if (options.footer !== false) pane.push(NEW_FORM_FOOTER);
  return hostFrame(pane);
}

/** No witness at all, for the callers that have no fresh start to report yet. */
const noFreshStart: Parameters<typeof observeWorkspaceSubmitWitness>[1] = {
  completedPath: COMPLETED,
  freshStart: () => undefined,
};

/** One observer-style `session_start` for `WORKSPACE`. */
function startRecord(overrides: Partial<StartEventCandidate> = {}): StartEventCandidate {
  return { type: "session_start", cwd: WORKSPACE, pid: 4242, sessionId: "conv-4242", ...overrides };
}

const NO_FENCE: ReturnType<typeof captureStartIdentities> = { pids: new Set<number>(), sessionIds: new Set<string>() };

test("positive witnesses ignore an empty, partial, or marker-missing redraw", () => {
  // The exact frame that used to be read as "submitted": the form is still open,
  // still owns focus, and submitted nothing, but this repaint lost its rows.
  assert.equal(observeWorkspaceSubmitWitness(newFormFrame(undefined), noFreshStart), undefined,
    "a repaint that merely lost the Workspace row is never a submission");
  assert.equal(observeWorkspaceSubmitWitness("", noFreshStart), undefined, "an empty frame is never a witness");
  assert.equal(observeWorkspaceSubmitWitness(" Session host ", noFreshStart), undefined,
    "Main's own header alone is never a witness");
  assert.equal(observeWorkspaceSubmitWitness(hostFrame([" New session ", LOCAL_HOST_ROW]), noFreshStart), undefined,
    "a New-form header and Host line with no drawn field is not a complete New form");
  // A New form whose own footer is not drawn is not a complete New form.
  assert.equal(observeWorkspaceSubmitWitness(newFormFrame(COMPLETED, { footer: false }), noFreshStart), undefined,
    "a completed field in a footer-less partial repaint is not a complete-form witness");
  assert.equal(completeNewFormDrawn(newFormFrame(COMPLETED, { footer: false })), false);
  assert.equal(requiresAnotherWorkspaceEnter(undefined), false,
    "no witness never authorises a further Enter");
});

test("positive witnesses recognize the exact completed owned folder in a complete New form", () => {
  const frame = newFormFrame(COMPLETED);
  assert.equal(completeNewFormDrawn(frame), true, "the fixture frame is a complete New form");
  assert.equal(newFormFooterDrawn(frame), true);
  assert.equal(newFormWorkspaceValue(frame), COMPLETED, "the labelled row's value is read beside its label");
  assert.equal(nativeEditorBodyShowsCompletion(frame, COMPLETED), true,
    "the fixture draws the public Editor's top rule, labelled body row, and bottom rule");
  const witness = observeWorkspaceSubmitWitness(frame, noFreshStart);
  assert.equal(witness?.kind, "owned-folder-completion");
  assert.ok(witness !== undefined && witness.kind === "owned-folder-completion");
  assert.equal(witness.completedPath, COMPLETED);
  assert.equal(witness.frame, frame, "the matched frame is captured with the witness, not re-read later");
  assert.equal(requiresAnotherWorkspaceEnter(witness), true,
    "only the observed owned-folder completion authorises the one intended second Enter");

  // Anything else in the field is not this workspace's completion.
  for (const value of [WORKSPACE, `${WORKSPACE}x/`, "/owned/scratch/workspace-beta/", " ! not a path "]) {
    assert.equal(observeWorkspaceSubmitWitness(newFormFrame(value), noFreshStart), undefined,
      `${JSON.stringify(value)} is not the exact completed owned folder`);
  }
  // A label truncated by the terminal edge has no drawn content region at all.
  assert.equal(newFormWorkspaceValue(rawHostFrame([" Session host ", `${" ".repeat(ROSTER_COLUMNS)}│> Path`])), undefined,
    "a clipped label with no drawn content region is never a value");
  // The same geometry drawn in the left roster pane is never form-pane evidence.
  const wrongPane = rawHostFrame([
    " Session host ",
    ...[" New session ", LOCAL_HOST_ROW, `${WORKSPACE_LABEL}${COMPLETED}`, NEW_FORM_FOOTER]
      .map((row) => row.padEnd(ROSTER_COLUMNS) + "│" + " ".repeat(FORM_PANE_COLUMNS)),
  ]);
  assert.equal(wrongPane.includes("New session"), true);
  assert.equal(wrongPane.includes(WORKSPACE_LABEL), true);
  assert.equal(completeNewFormDrawn(wrongPane), false, "the roster pane never draws the New form");
  assert.equal(observeWorkspaceSubmitWitness(wrongPane, noFreshStart), undefined);
});

test("a completion witness needs the complete bordered Editor body, not just a labelled row", () => {
  // Every frame below is a COMPLETELY drawn New form whose labelled Workspace row
  // holds the exact completed owned folder — exactly the evidence this witness
  // used to accept, and exactly the frame the real acceptance run captured mid
  // repaint. What is broken is the public native Editor's own box, so the frame
  // cannot prove what the field really holds: the witness yields nothing, the
  // caller keeps waiting for a settled frame, no second Enter is authorised, and
  // no Editor-parse error escapes the readiness predicate.
  const box = editorBox(COMPLETED);
  const unwrappedPaneRow = (row: string): string => " ".repeat(ROSTER_COLUMNS) + "│" + row;
  const cases: readonly { readonly name: string; readonly frame: string }[] = [
    // The CI race: the labelled row was repainted, the bottom rule was not.
    { name: "missing bottom rule", frame: formWithEditor([box[0]!, box[1]!]) },
    // A body row that stops short of the Editor's own field column.
    {
      name: "clipped body row",
      frame: rawHostFrame([" Session host ", ...[" New session ", LOCAL_HOST_ROW, ...box, CREATE_ROW, NEW_FORM_FOOTER]
        .map(unwrappedPaneRow)]),
    },
    // A scrolled Editor replaces its top rule with its own scroll indicator.
    {
      name: "scroll-indicator top border",
      frame: formWithEditor([`${EDITOR_INDENT}↑ …workspace-alpha/`, box[1]!, box[2]!]),
    },
    // Two labelled field boxes in one frame never resolve to "the first one".
    { name: "ambiguous borders", frame: formWithEditor([...box, ...box]) },
    // The exact path followed by stale content in the same visible body.
    { name: "stale content after the path", frame: formWithEditor([box[0]!, box[1]!, `${EDITOR_INDENT}stale`, box[2]!]) },
  ];
  for (const { name, frame } of cases) {
    assert.equal(newFormWorkspaceValue(frame), COMPLETED, `${name}: the labelled row holds the exact completion`);
    assert.equal(nativeEditorBodyShowsCompletion(frame, COMPLETED), false,
      `${name}: an incomplete, clipped, or ambiguous Editor body is not completion evidence`);
    assert.equal(observeWorkspaceSubmitWitness(frame, noFreshStart), undefined,
      `${name}: the frame proves nothing, so the caller keeps waiting`);
    assert.equal(requiresAnotherWorkspaceEnter(observeWorkspaceSubmitWitness(frame, noFreshStart)), false,
      `${name}: no further Enter is authorised by a broken Editor box`);
  }

  // Every other Editor-box parse failure is swallowed the same way instead of
  // escaping a bounded frame wait: the superseded layout with the label beside
  // the top rule, and a frame with no Editor box at all.
  const supersededBox = [
    `${WORKSPACE_LABEL}${EDITOR_RULE_LINE}`,
    `${EDITOR_INDENT}${COMPLETED}`,
    `${EDITOR_INDENT}${EDITOR_RULE_LINE}`,
  ];
  const superseded = rawHostFrame([" Session host ",
    ...[" New session ", LOCAL_HOST_ROW, ...supersededBox, NEW_FORM_FOOTER].map(unwrappedPaneRow)]);
  for (const frame of [superseded, formWithEditor([COMPLETED]), EDITOR_RULE_LINE]) {
    assert.equal(observeWorkspaceSubmitWitness(frame, noFreshStart), undefined,
      "an unparseable Editor box is never a witness and never throws out of the wait");
  }
});

test("positive witnesses recognize the host's real pending-create row as a submission", () => {
  const frame = newFormFrame(WORKSPACE, { pending: true });
  assert.equal(newFormPendingCreateDrawn(frame), true);
  const witness = observeWorkspaceSubmitWitness(frame, { completedPath: COMPLETED, freshStart: () => startRecord() });
  assert.equal(witness?.kind, "pending-create", "the drawn pending-create row is the positive submission witness");
  assert.equal(requiresAnotherWorkspaceEnter(witness), false, "a pending create never receives a further Enter");

  // The same row with no Workspace row at all still witnesses the submission.
  assert.equal(observeWorkspaceSubmitWitness(newFormFrame(undefined, { pending: true }), noFreshStart)?.kind,
    "pending-create");
  // The words without the host's actual request id are not that row.
  assert.equal(newFormPendingCreateDrawn(" Starting (request) "), false);
  assert.equal(newFormPendingCreateDrawn("Starting requested 1"), false);
});

test("positive witnesses recognize a freshly reported start for this exact workspace", () => {
  const start = startRecord();
  // The form is gone from this repaint, and the child itself reported starting.
  const witness = observeWorkspaceSubmitWitness(" Session host · Welcome", {
    completedPath: COMPLETED,
    freshStart: () => start,
  });
  assert.equal(witness?.kind, "fresh-start");
  assert.ok(witness !== undefined && witness.kind === "fresh-start");
  assert.equal(witness.start, start, "the matched record is captured with the witness");
  assert.equal(requiresAnotherWorkspaceEnter(witness), false,
    "a start the real host already took never receives a further Enter");

  // A fresh start outranks a still-drawn completed field, so the second Enter is
  // never sent into a child that has taken input ownership.
  const both = observeWorkspaceSubmitWitness(newFormFrame(COMPLETED), {
    completedPath: COMPLETED,
    freshStart: () => start,
  });
  assert.equal(both?.kind, "fresh-start", "an already-taken submission outranks the completion witness");
  assert.equal(requiresAnotherWorkspaceEnter(both), false);
  // The pending-create row outranks both, and short-circuits the journal read.
  let journalReads = 0;
  const counted = observeWorkspaceSubmitWitness(newFormFrame(COMPLETED, { pending: true }), {
    completedPath: COMPLETED,
    freshStart: () => {
      journalReads += 1;
      return start;
    },
  });
  assert.equal(counted?.kind, "pending-create");
  assert.equal(journalReads, 0, "a frame that already witnesses the submission never consults the journal");
});

test("a pre-existing record can never stand in for this create's fresh child", () => {
  const before = [startRecord()];
  const fence = captureStartIdentities(before);
  assert.deepEqual([...fence.pids], [4242], "the fence snapshots the PIDs already observed");
  assert.deepEqual([...fence.sessionIds], ["conv-4242"], "the fence snapshots the conversation ids already observed");

  const records = (record: StartEventCandidate): StartEventCandidate[] => [...before, record];
  const witness = (record: StartEventCandidate): WorkspaceSubmitWitness<StartEventCandidate> | undefined =>
    observeWorkspaceSubmitWitness("", {
      completedPath: COMPLETED,
      freshStart: () => observeFreshStart(records(record), { workspace: WORKSPACE, startType: "session_start", fence }),
    });
  // The same old child, unchanged, is not a fresh start.
  assert.equal(witness(startRecord()), undefined, "the pre-existing PID cannot stand in for the new child");
  // A new PID under the old conversation id is not fresh either.
  assert.equal(witness(startRecord({ pid: 5150, sessionId: "conv-4242" })), undefined,
    "the pre-existing conversation id cannot stand in for the new child");
  // Another workspace's fresh child is not this one.
  assert.equal(witness(startRecord({ pid: 5150, sessionId: "conv-5150", cwd: "/owned/other" })), undefined,
    "a start for another workspace is never this create's witness");
  // Another event type, or a start with no usable identity, is not a start.
  assert.equal(witness(startRecord({ type: "resize", pid: 5150, sessionId: "conv-5150" })), undefined,
    "a non-start event is never a fresh start");
  assert.equal(witness(startRecord({ pid: undefined })), undefined, "a start with no reported PID is never a start");
  assert.equal(witness(startRecord({ pid: 0 })), undefined, "a start with a non-positive PID is never a start");
  assert.equal(observeFreshStart(before, { workspace: WORKSPACE, startType: "session_start", fence: NO_FENCE })?.pid,
    4242, "with nothing observed before the keystroke, that start is itself fresh");

  // The genuinely fresh child of this workspace is recognized, and with it the
  // submission: the key choreography ends here, with no further Enter.
  const fresh = witness(startRecord({ pid: 5150, sessionId: "conv-5150" }));
  assert.equal(fresh?.kind, "fresh-start");
  assert.equal(requiresAnotherWorkspaceEnter(fresh), false, "the fresh start ends the key choreography");

  // A fixture that reports no conversation id is fenced by its own fresh PID.
  const fixtureFence = captureStartIdentities([{ type: "hello", cwd: WORKSPACE, pid: 4242 }]);
  assert.equal(observeFreshStart([{ type: "hello", cwd: WORKSPACE, pid: 4242 }],
    { workspace: WORKSPACE, startType: "hello", fence: fixtureFence }), undefined,
  "the fixture's own earlier report cannot stand in for its new child");
  assert.equal(observeFreshStart([{ type: "hello", cwd: WORKSPACE, pid: 5150 }],
    { workspace: WORKSPACE, startType: "hello", fence: fixtureFence })?.pid, 5150,
  "the fixture's own fresh report is recognized");
});

test("positive witnesses read the real production New form and reject its partial redraws (#857)", () => {
  // The real public SidebarController draws the pane: Host, Workspace selector,
  // the bordered Path Editor with `> Path` padded to the value column, and the
  // Path footer. The synthetic fixtures above must describe exactly this.
  const pane = renderRealNewFormPane({ cols: FORM_PANE_COLUMNS, rows: 20, typed: COMPLETED });
  const frame = hostFrame(pane);
  const label = pane.findIndex((row) => row.startsWith(`${WORKSPACE_LABEL}${COMPLETED}`));
  assert.ok(label > 0, JSON.stringify(pane));
  assert.equal(pane[2], LOCAL_HOST_ROW.padEnd(FORM_PANE_COLUMNS), "the real Host selector is the fixture's row");
  assert.equal(pane.at(-1)!.trimEnd(), NEW_FORM_FOOTER, "the real Path footer is the fixture's footer");
  assert.equal(completeNewFormDrawn(frame), true);
  assert.equal(newFormWorkspaceValue(frame), COMPLETED);
  assert.equal(nativeEditorBodyShowsCompletion(frame, COMPLETED), true);
  assert.equal(requiresAnotherWorkspaceEnter(observeWorkspaceSubmitWitness(frame, noFreshStart)), true);

  // The bottom rule not yet repainted, or the footer not yet repainted, proves nothing.
  const blank = (index: number): string => hostFrame(pane.map((row, at) => at === index ? "" : row));
  assert.equal(observeWorkspaceSubmitWitness(blank(label + 1), noFreshStart), undefined);
  assert.equal(observeWorkspaceSubmitWitness(blank(pane.length - 1), noFreshStart), undefined);
  assert.equal(observeWorkspaceSubmitWitness(blank(label), noFreshStart), undefined);

  // Shift+Tab hands focus to the Workspace selector: the Path row loses its
  // focus marker and the footer becomes the selector's, so no Enter is authorised.
  const selector = hostFrame(renderRealNewFormPane({
    cols: FORM_PANE_COLUMNS, rows: 20, typed: COMPLETED, keys: ["\x1b[Z"],
  }));
  assert.equal(completeNewFormDrawn(selector), false);
  assert.equal(observeWorkspaceSubmitWitness(selector, noFreshStart), undefined);
});

test("Create session authorises its Enter only while it owns focus over the exact folder (#1059)", () => {
  const focused = (typed: string): string => hostFrame(renderRealNewFormPane({
    cols: FORM_PANE_COLUMNS, rows: 20, typed, keys: ["\r"],
  }));
  for (const typed of [WORKSPACE, COMPLETED]) {
    const frame = focused(typed);
    assert.equal(newFormCreateReady(frame, COMPLETED), true, frame);
    assert.equal(completeNewFormDrawn(frame), false, "Path no longer owns focus");
    const witness = observeWorkspaceSubmitWitness(frame, noFreshStart);
    assert.equal(witness?.kind, "create-focused");
    assert.equal(requiresAnotherWorkspaceEnter(witness), true);
    assert.equal(observeWorkspaceSubmitWitness(frame, { completedPath: COMPLETED, freshStart: () => startRecord() })?.kind,
      "fresh-start", "a start already taken outranks the drawn button");
  }
  assert.equal(newFormCreateReady(focused(`${WORKSPACE}x`), COMPLETED), false, "another path never creates");
  assert.equal(newFormCreateReady(focused(COMPLETED).replace("Enter create", "Enter"), COMPLETED), false, "a clipped footer");
});

test("the shared submit presses Enter once per positive state and never into a started child (#1059)", async () => {
  const path = newFormFrame(COMPLETED);
  const button = hostFrame(renderRealNewFormPane({ cols: FORM_PANE_COLUMNS, rows: 20, typed: COMPLETED, keys: ["\r"] }));
  const pending = newFormFrame(COMPLETED, { pending: true });
  for (const [name, presses] of [
    // Each press is the frames one Enter produced, repaints of the old state included.
    ["completion, button, create", [[path], [path, button], [button, path, pending]]],
    ["button, create", [["", button], [button, pending]]],
    ["already taken", [[pending]]],
  ] as const) {
    let pressed = 0;
    const last = await submitWorkspaceWithEnter({
      observe: (frame) => observeWorkspaceSubmitWitness(frame, noFreshStart),
      press: async (accept) => {
        const frames = presses[pressed++];
        assert.ok(frames !== undefined, `${name}: an Enter too many`);
        const at = frames.findIndex((frame) => accept(frame));
        assert.equal(at, frames.length - 1, `${name}: press ${pressed} accepts only the new state`);
      },
    });
    assert.equal(pressed, presses.length, name);
    assert.equal(last.kind, "pending-create", name);
  }
});

test("the next-Enter witness reads the whole real Editor body and only a settled complete form (#857)", () => {
  // A completed path longer than one body row wraps in the real Editor. Its
  // first row alone is not the path, yet the whole body is, so the one intended
  // second Enter is authorised instead of the driver timing out.
  const wrappedPath = `/owned/scratch/${"w".repeat(70)}/`;
  const pane = renderRealNewFormPane({ cols: FORM_PANE_COLUMNS, rows: 20, typed: wrappedPath });
  const label = pane.findIndex((row) => row.startsWith(WORKSPACE_LABEL));
  const bottom = pane.findIndex((row, index) => index > label && /^ +─+ *$/u.test(row));
  assert.ok(label > 0 && bottom > label + 1, `the real Editor wraps the path: ${JSON.stringify(pane)}`);
  const frame = hostFrame(pane);
  assert.notEqual(newFormWorkspaceValue(frame), wrappedPath, "the first body row alone is not the path");
  const witness = observeWorkspaceSubmitWitness(frame, { completedPath: wrappedPath, freshStart: () => undefined });
  assert.equal(witness?.kind, "owned-folder-completion");
  assert.equal(requiresAnotherWorkspaceEnter(witness), true);

  // The same real frame with a required Local selector not yet repainted, its
  // bottom rule not yet repainted, its footer clipped after `Enter next`, or
  // its completion menu still open below the Editor proves nothing: no witness, no Enter, and not a complete form.
  const footer = pane.length - 1;
  const createRow = bottom + 1;
  const menuRow = bottom + 2;
  assert.equal(pane[createRow]!.trimEnd(), CREATE_ROW, "the real button is the fixture's row");
  assert.equal(pane[menuRow]!.trim(), "", "the real pane leaves a blank row below the button");
  const variants: readonly (readonly [string, string[]])[] = [
    ["missing Host selector", pane.map((row) => row.trimEnd() === LOCAL_HOST_ROW ? "" : row)],
    ["missing Workspace selector", pane.map((row) => row.trimEnd() === EXISTING_WORKSPACE_ROW ? "" : row)],
    ["missing bottom rule", pane.map((row, index) => index === bottom ? "" : row)],
    ["missing Create session button", pane.map((row, index) => index === createRow ? "" : row)],
    ["clipped footer", pane.map((row, index) => index === footer ? row.slice(0, row.indexOf("Enter next") + 10) : row)],
    ["open completion menu", pane.map((row, index) => index === menuRow ? `${" ".repeat(17)}→ workspace-alpha/` : row)],
  ];
  for (const [name, rows] of variants) {
    const partial = hostFrame(rows);
    assert.equal(completeNewFormDrawn(partial), false, `${name}: not a complete settled New form`);
    assert.equal(observeWorkspaceSubmitWitness(partial, { completedPath: wrappedPath, freshStart: () => undefined }),
      undefined, `${name}: no second-Enter witness`);
  }
  assert.equal(completeNewFormDrawn(frame), true, "the unaltered real frame is the complete form");
});
