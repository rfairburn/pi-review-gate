/** Main/sidebar #903 coverage: real writer receipts and routing, synthetic peer. */

import assert from "node:assert/strict";
import test from "node:test";

import type { RemoteSessionMetadata } from "../src/session-host/network/roster-metadata";
import type {
  OwnerCodexRenameFacts,
  PeerCodexRenameTarget,
  PeerCodexRenameResult,
  PeerRenameController,
  PeerRenameOptions,
  PeerRenameResult,
  PeerRenameTarget,
} from "../src/session-host/network/peer-rename";
import type { PeerUiHost } from "../src/session-host/peer-ui-protocol";
import { REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE } from "../src/session-host/sidebar";
import { remotePeerHost, remoteRosterRow } from "./helpers/session-host-main-remote";
import {
  ALT_LEFT, ENTER, FakePeerCoordinator, closeWithSignal, nextTurn, peerMainHarness, plain,
  type Harness,
} from "./helpers/session-host-main-harness";
import { NATIVE_PANE_START } from "./helpers/session-host-native-roster-witness";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

const NATIVE_ROW_ID = "native-1";
const PI_ROW_ID = "pi-1";
const SELECTION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SELECTION_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ESCAPE = "\x1b";

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function codexRow(selection?: string): RemoteSessionMetadata {
  return remoteRosterRow({
    id: NATIVE_ROW_ID, label: "Native owner row", backend: "codex", nativeSession: null,
    ...(selection === undefined ? {} : { nativeNameSelection: selection }),
  });
}

class NamePeer extends FakePeerCoordinator {
  readonly piRequests: PeerRenameTarget[] = [];
  readonly nativeRequests: PeerCodexRenameTarget[] = [];
  readonly attempts: PeerCodexRenameTarget[] = [];
  legacyCalls = 0;
  beforeSend?: () => Promise<void>;
  piHandler: (target: PeerRenameTarget) => Promise<PeerRenameResult> = async () => ({
    kind: "owner-result", facts: { kind: "renamed" },
  });

  nativeHandler: (request: PeerCodexRenameTarget) => Promise<PeerCodexRenameResult> = async () => ({
    kind: "owner-result", facts: { kind: "renamed" },
  });

  readonly ownerRename: PeerRenameController & { renameNativeSession(): Promise<never> } = {
    renameSession: async (target: PeerRenameTarget, options?: PeerRenameOptions) => {
      if (options?.stillCurrent?.() !== true) return { kind: "not-sent", reason: "target-unavailable" };
      this.piRequests.push(target);
      return this.piHandler(target);
    },
    renameNativeSession: async () => {
      this.legacyCalls += 1;
      throw new Error("legacy caption lane must never be called");
    },
    renameCodexSession: async (request, options) => {
      this.attempts.push(request);
      await this.beforeSend?.();
      if (options?.stillCurrent?.() !== true) return { kind: "not-sent", reason: "target-unavailable" };
      this.nativeRequests.push(request);
      return this.nativeHandler(request);
    },
  };
}

/** One owner whose roster carries exactly one row, native-typed or Pi. */
function host(
  id = "owner-a",
  row: RemoteSessionMetadata = codexRow(SELECTION_A),
  overrides: Partial<PeerUiHost> = {},
): PeerUiHost {
  return {
    ...remotePeerHost({ id, label: id, hostRunId: `run-${id}`, rows: [row] }),
    renameSupported: true,
    nativeNameSupported: true,
    ...overrides,
  };
}

/** The owner's Pi row, for the unchanged Pi conversation rename control cases. */
function piRow(): RemoteSessionMetadata {
  return remoteRosterRow({
    id: PI_ROW_ID,
    label: "Pi owner row",
    nativeSession: { sessionId: "conversation-pi-1", epoch: 3, name: "Pi owner row" },
  });
}

/**
 * Highlight one drawn remote card and press the shared Edit key.
 *
 * The scan is driven by the sidebar's OWN eligibility facts (`remoteEdit` for a Pi
 * row, `remoteNativeEdit` for a native-typed row) rather than by matching drawn
 * text, so a scan can never "find" a card the sidebar itself would not act on.
 */
/** Highlight one drawn remote card whose eligibility the sidebar currently reports. */
async function highlightOnly(harness: Harness, rowId: string): Promise<void> {
  if (harness.sidebar!.focus === "main") harness.terminal.emitInput(ALT_LEFT);
  const eligible = (): boolean => {
    const shown = harness.sidebar!.captureMousePresentation();
    return shown.remoteEdit?.rowId === rowId || shown.remoteNativeEdit?.rowId === rowId;
  };
  const scan = async (key: string): Promise<boolean> => {
    for (let step = 0; step < 24; step += 1) {
      if (eligible()) return true;
      harness.terminal.emitInput(key);
      await nextTurn();
    }
    return false;
  };
  if (!(await scan("\x1b[B")) && !(await scan("\x1b[A"))) {
    assert.fail(`no eligible drawn remote card ${rowId}: ${JSON.stringify(
      harness.sidebar!.captureMousePresentation().remoteEdit
      ?? harness.sidebar!.captureMousePresentation().remoteNativeEdit ?? null,
    )}`);
  }
}

/** Highlight one drawn remote card and press the shared Edit key. */
async function pressEdit(harness: Harness, rowId: string): Promise<void> {
  await highlightOnly(harness, rowId);
  harness.terminal.emitInput("e");
  await nextTurn();
}

/**
 * Every notice either pane currently draws, with its word wraps rejoined. The
 * shared Edit form draws its own notice inside the form, so both panes are read.
 */
function drawnNotices(harness: Harness): string {
  const rows = harness.writer.frames.at(-1)?.frame.lines
    .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")) ?? [];
  const notices: string[] = [];
  for (const pane of [0, 1] as const) {
    const lines = rows.map((line) => {
      const parts = line.split("\u2502");
      return (pane === 0 ? parts[0] : parts.slice(1).join("\u2502")).replace(/\s+$/, "");
    });
    for (let index = 0; index < lines.length; index += 1) {
      const head = lines[index]!.trim();
      if (!head.startsWith("! ")) continue;
      let joined = head.slice(2).trim();
      for (let next = index + 1; next < lines.length && lines[next]!.trim() !== ""; next += 1) {
        if (lines[next]!.trim().startsWith("! ")) break;
        joined = `${joined} ${lines[next]!.trim()}`;
      }
      notices.push(joined);
    }
  }
  return notices.join(" | ");
}

/** The sidebar pane's drawn text, so footer hints can be read as one string. */
function drawnSidebar(harness: Harness): string {
  const rows = harness.writer.frames.at(-1)?.frame.lines
    .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")) ?? [];
  return rows.map((line) => (line.split("\u2502")[0] ?? "").trimEnd()).join("\n");
}

test("an eligible native remote card advertises the edit-name affordance", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  await highlightOnly(harness, NATIVE_ROW_ID);
  // The hint is the operator's only signal that `e` names THIS card, and the native
  // lane has its own eligibility, so it must advertise on its own facts.
  assert.ok(drawnSidebar(harness).includes("e edit name"),
    `a nameable native card shows the edit hint: ${JSON.stringify(drawnSidebar(harness))}`);

  // The same card, on an owner that does not report the separate native-name lane
  // and carries no Pi conversation tuple either, advertises nothing it would
  // refuse. Neither lane is inferred from the other or from the caption.
  peer.publish({ hosts: [host("owner-a", undefined, { nativeNameSupported: false })] });
  await nextTurn();
  assert.ok(!drawnSidebar(harness).includes("e edit name"),
    `an owner with neither naming lane shows no edit hint: ${JSON.stringify(drawnSidebar(harness))}`);
});

test("Codex sends the exact written selection and title, then waits for ordinary roster observation", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();

  await pressEdit(harness, NATIVE_ROW_ID);
  assert.equal(harness.sidebar!.focus, "form", "the SAME shared Edit form opens");
  harness.terminal.emitInput("Renamed in Codex");
  await nextTurn();
  harness.terminal.emitInput(ENTER);
  await nextTurn();

  assert.deepEqual(peer.nativeRequests, [{
    hostId: "owner-a",
    hostRunId: "run-owner-a",
    rowId: NATIVE_ROW_ID,
    backend: "codex",
    nativeNameSelection: SELECTION_A,
    name: "Renamed in Codex",
  }]);
  assert.equal(harness.sidebar!.focus, "sidebar");
  assert.deepEqual(peer.piRequests, []);
  assert.equal(peer.legacyCalls, 0);
  assert.match(plain(harness.writer.frames.at(-1)?.frame), /Native owner row/);
  assert.doesNotMatch(plain(harness.writer.frames.at(-1)?.frame), /Renamed in Codex/);
  peer.publish({ hosts: [host("owner-a", { ...codexRow(SELECTION_A), label: "Observed in Codex" })] });
  await nextTurn();
  assert.match(plain(harness.writer.frames.at(-1)?.frame), /Observed in Codex/);
});

test("a Pi remote row keeps its exact existing tuple-shaped request", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host("owner-a", piRow())] });
  await nextTurn();

  await pressEdit(harness, PI_ROW_ID);
  assert.equal(harness.sidebar!.focus, "form");
  harness.terminal.emitInput("Renamed conversation");
  await nextTurn();
  harness.terminal.emitInput(ENTER);
  await nextTurn();

  assert.deepEqual(peer.piRequests, [{
    hostId: "owner-a",
    hostRunId: "run-owner-a",
    rowId: PI_ROW_ID,
    expectedSessionId: "conversation-pi-1",
    expectedSessionEpoch: 3,
    name: "Renamed conversation",
  }], "the Pi rename shape is unchanged");
  assert.deepEqual(peer.attempts, [], "a Pi row is never a Codex rename request");
});

test("an owner without the native-name capability is refused, and no Pi rename is substituted", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  // Establish the highlight while the owner still reports the lane, then withdraw
  // the description: the SAME highlighted card must now refuse.
  await highlightOnly(harness, NATIVE_ROW_ID);
  peer.publish({ hosts: [host("owner-a", undefined, { nativeNameSupported: false })] });
  await nextTurn();
  harness.terminal.emitInput("e");
  await nextTurn();
  assert.equal(harness.sidebar!.focus, "sidebar", "no editor opens for a refused intent");
  assert.deepEqual(peer.nativeRequests, []);
  assert.deepEqual(peer.piRequests, [], "the Pi conversation rename is never a fallback");
  assert.equal(peer.legacyCalls, 0);
  assert.ok(drawnNotices(harness).includes("does not offer remote Codex rename"),
    `the refusal is stated: ${drawnNotices(harness)}`);
});

test("a row with no reported backend is never treated as native from its caption", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  const untyped = host();
  const rows = untyped.roster.rows!.map((row) => ({ ...row, backend: undefined }));
  peer.publish({ hosts: [host()] });
  await nextTurn();
  // Highlight while the row IS typed, then withdraw the owner's backend fact on the
  // very same row: eligibility must come from the current typed observation only.
  await highlightOnly(harness, NATIVE_ROW_ID);
  peer.publish({ hosts: [{ ...untyped, roster: { ...untyped.roster, rows } }] });
  await nextTurn();
  harness.terminal.emitInput("e");
  await nextTurn();
  assert.equal(harness.sidebar!.focus, "sidebar",
    "a missing backend is not a native row, and it has no Pi tuple either");
  assert.deepEqual(peer.nativeRequests, []);
  assert.deepEqual(peer.piRequests, []);
});

test("Codex refusal and uncertainty are distinct, preserve the draft, and never replay", async (t) => {
  const cases: readonly { readonly facts: OwnerCodexRenameFacts; readonly expects: string }[] = [
    { facts: { kind: "refused" }, expects: "Owner refused Codex rename" },
    { facts: { kind: "unknown" }, expects: "UNCERTAIN: Codex rename unconfirmed" },
  ];
  for (const testCase of cases) {
    const peer = new NamePeer();
    peer.nativeHandler = async () => ({ kind: "owner-result", facts: testCase.facts });
    const { harness } = await peerMainHarness(t, undefined, {}, peer);
    t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
    peer.publish({ hosts: [host()] });
    await nextTurn();
    await pressEdit(harness, NATIVE_ROW_ID);
    harness.terminal.emitInput("New Codex title");
    await nextTurn();
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    assert.equal(peer.nativeRequests.length, 1, `${testCase.facts.kind}: sent once`);
    assert.equal(harness.sidebar!.focus, "form");
    assert.ok(drawnNotices(harness).includes(testCase.expects), drawnNotices(harness));
    assert.match(plain(harness.writer.frames.at(-1)?.frame), /New Codex title/);
    assert.match(drawnSidebar(harness), /Native owner row/);
    assert.equal(peer.legacyCalls, 0);
    // Nothing is replayed by this side on its own.
    await nextTurn();
    assert.equal(peer.nativeRequests.length, 1, `${testCase.facts.kind}: never replayed`);
  }
});

test("a missing Codex capability at transport keeps the draft with the fixed not-sent notice", async (t) => {
  const peer = new NamePeer();
  peer.nativeHandler = async () => ({ kind: "not-sent", reason: "capability-unsupported" });
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  await pressEdit(harness, NATIVE_ROW_ID);
  harness.terminal.emitInput("Held draft");
  await nextTurn();
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  assert.equal(harness.sidebar!.focus, "form", "a not-sent answer keeps the operator's draft");
  assert.equal(peer.nativeRequests.length, 1);
  // The 80x24 host gives the form pane everything right of the 35-column roster
  // and its divider, so the fixed capability notice is drawn as the exact
  // ellipsized prefix the writer can show at that budget. The drawn row must be
  // THAT restriction notice and nothing else: the same refusal at the form
  // pane's full visible budget, never a different notice.
  const formPaneColumns = harness.terminal.columns - NATIVE_PANE_START;
  const noticeRow = ` ! ${REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE} `;
  const drawnNotice = noticeRow.length <= formPaneColumns
    ? noticeRow
    : `${noticeRow.slice(0, formPaneColumns - 3)}...`;
  assert.equal(drawnNotices(harness), drawnNotice.slice(2).trim(),
    "the capability restriction is stated at the form pane's exact visible budget");
});

test("a native Edit target that moved while the form was open submits nothing", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  await pressEdit(harness, NATIVE_ROW_ID);
  harness.terminal.emitInput("Draft");
  await nextTurn();
  // The owner replaces its run: the frozen target is no longer a current row.
  const moved = host();
  peer.publish({ hosts: [{ ...moved, roster: { ...moved.roster, hostRunId: "run-owner-b" } }] });
  await nextTurn();
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  assert.deepEqual(peer.attempts, [], "a replaced owner run never receives a rename attempt");
  assert.deepEqual(peer.piRequests, [], "and it is never answered by a Pi rename");
});

test("token-only roster changes need a new writer receipt before Codex Edit opens", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  await highlightOnly(harness, NATIVE_ROW_ID);
  harness.writer.holdWrites = true;
  peer.publish({ hosts: [host("owner-a", codexRow(SELECTION_B))] });
  await nextTurn();
  harness.terminal.emitInput("e");
  await nextTurn();
  assert.equal(harness.sidebar!.focus, "sidebar", "the written A card cannot admit B");
  assert.deepEqual(peer.attempts, []);
  harness.writer.drainHeldWrites();
  await nextTurn();
  await pressEdit(harness, NATIVE_ROW_ID);
  harness.terminal.emitInput("Fresh draft");
  await nextTurn();
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  assert.equal(peer.nativeRequests[0]?.nativeNameSelection, SELECTION_B);
});

test("Codex E refuses a missing selection, even if the owner claims the capability", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  await highlightOnly(harness, NATIVE_ROW_ID);
  peer.publish({ hosts: [host("owner-a", codexRow())] });
  await nextTurn();
  harness.terminal.emitInput("e");
  await nextTurn();
  assert.equal(harness.sidebar!.focus, "sidebar");
  assert.match(drawnNotices(harness), /Codex selection is unavailable/);
  assert.deepEqual(peer.attempts, []);
  assert.equal(peer.legacyCalls, 0);
});

test("a Codex Edit draft cannot survive a selection rebind or an observed A to B to A", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  await pressEdit(harness, NATIVE_ROW_ID);
  harness.terminal.emitInput("Draft for A");
  await nextTurn();
  peer.publish({ hosts: [host("owner-a", codexRow(SELECTION_B))] });
  await nextTurn();
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  assert.deepEqual(peer.attempts, [], "the same row id now selects B");
  peer.publish({ hosts: [host()] });
  await nextTurn();
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  assert.deepEqual(peer.attempts, [], "a repeated value cannot revive the retired form");
  assert.match(drawnNotices(harness), /remote session changed/);
});

test("a written Codex submit re-proves the selection at the actual send", async (t) => {
  const peer = new NamePeer();
  const sendGate = gate<void>();
  peer.beforeSend = () => sendGate.promise;
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { sendGate.resolve(); assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  await pressEdit(harness, NATIVE_ROW_ID);
  harness.terminal.emitInput("Draft for A");
  await nextTurn();
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  assert.equal(peer.attempts[0]?.nativeNameSelection, SELECTION_A);
  peer.publish({ hosts: [host("owner-a", codexRow(SELECTION_B))] });
  peer.publish({ hosts: [host()] });
  sendGate.resolve();
  await nextTurn();
  assert.deepEqual(peer.nativeRequests, [], "even an ABA before the next draw cannot revive the send guard");
  assert.match(drawnNotices(harness), /Codex rename not sent/);
});

test("late Codex confirmation neither closes a retired form nor changes the successor title", async (t) => {
  const peer = new NamePeer();
  const reply = gate<PeerCodexRenameResult>();
  peer.nativeHandler = () => reply.promise;
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { reply.resolve({ kind: "unknown" }); assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  await pressEdit(harness, NATIVE_ROW_ID);
  harness.terminal.emitInput("Draft for A");
  await nextTurn();
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  assert.equal(peer.nativeRequests[0]?.nativeNameSelection, SELECTION_A);
  peer.publish({ hosts: [host("owner-a", { ...codexRow(SELECTION_B), label: "Successor title" })] });
  reply.resolve({ kind: "owner-result", facts: { kind: "renamed" } });
  await nextTurn();
  assert.equal(harness.sidebar!.focus, "form");
  assert.match(drawnNotices(harness), /Codex confirmed the rename/);
  assert.match(drawnSidebar(harness), /Successor title/);
  assert.doesNotMatch(drawnSidebar(harness), /Draft for A/);
});

test("remote Claude uses the read-only Edit window without rename negotiation or a rename route", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  const claude = host("owner-a", remoteRosterRow({
    id: NATIVE_ROW_ID, label: "Current Claude title", backend: "claude", nativeSession: null,
  }), { nativeNameSupported: false, renameSupported: false });
  peer.publish({ hosts: [claude] });
  await nextTurn();
  await highlightOnly(harness, NATIVE_ROW_ID);
  assert.match(drawnSidebar(harness), /e edit name/);
  await pressEdit(harness, NATIVE_ROW_ID);
  assert.equal(harness.sidebar!.focus, "form");
  const formText = () => plain(harness.writer.frames.at(-1)?.frame).split("\n")
    .map((line) => (line.split("\u2502")[1] ?? "").trim()).join(" ");
  assert.match(formText(), /Current name \(display only\):\s*Current Claude title/);
  assert.match(formText(), /Use \/rename from within the session instead\./);
  assert.match(formText(), /esc close/);
  assert.doesNotMatch(formText(), /enter save|external editor/);
  assert.equal(harness.sidebar!.captureEditFormPresentation(), undefined);
  for (const input of ["not a change", ENTER, "\x07"]) harness.terminal.emitInput(input);
  await nextTurn();
  assert.equal(harness.sidebar!.focus, "form");
  assert.doesNotMatch(formText(), /not a change/);
  harness.terminal.emitInput(ESCAPE);
  await nextTurn();
  assert.equal(harness.sidebar!.focus, "sidebar");
  assert.deepEqual(peer.attempts, []);
  assert.deepEqual(peer.piRequests, []);
  assert.equal(peer.legacyCalls, 0);
});

test("cancelling a native Edit changes no name and requests nothing", async (t) => {
  const peer = new NamePeer();
  const { harness } = await peerMainHarness(t, undefined, {}, peer);
  t.after(async () => { assert.equal(await closeWithSignal(harness), 0); });
  peer.publish({ hosts: [host()] });
  await nextTurn();
  await pressEdit(harness, NATIVE_ROW_ID);
  harness.terminal.emitInput("Discarded");
  await nextTurn();
  harness.terminal.emitInput("\x1b");
  await nextTurn();
  assert.equal(harness.sidebar!.focus, "sidebar");
  assert.deepEqual(peer.nativeRequests, []);
  assert.deepEqual(peer.piRequests, []);
  assert.ok(plain(harness.writer.frames.at(-1)?.frame).includes("Native owner row"));
});
