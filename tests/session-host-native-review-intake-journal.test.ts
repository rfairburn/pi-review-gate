import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../src/config";
import { incomingPeerEvidence } from "../src/evidence";
import { createState, beginAgentRun, setReviewWindowCheckpointBaseline, type ReviewWindow } from "../src/state";
import {
  SessionStateIntegrityError,
  SessionStateInvalidStateError,
  SessionStateParseError,
  SessionStateStore,
} from "../src/session-state";
import {
  applyNativeReviewIntakeDeltas,
  NativeReviewObservations,
  type NativeReviewIntakeDelta,
  type NativeReviewObservationDelta,
  type NativeReviewToolObservation,
} from "../src/session-host/native-review-observations";

const EMPTY_EXECUTION = { waveRoots: [], bundles: [] };
const FAILURES: [string, string][] = [["timeout", "later review"]];

interface TestIntake {
  version: 1;
  mark: number;
  activity: number;
  tracked: boolean;
  structured: boolean;
  toolOnly: boolean;
  captureFailed: boolean;
  turns: string[];
  failures: [string, string][];
  observations: unknown;
}

function emptyObservations(): unknown {
  return { version: 1, gap: false, earlyToolsOverflow: false, earlyTools: [] };
}

function makeIntake(activity = 0, observations: unknown = emptyObservations()): TestIntake {
  return {
    version: 1, mark: 0, activity, tracked: false, structured: false, toolOnly: false,
    captureFailed: false, turns: [], failures: FAILURES.map(([kind, notice]) => [kind, notice] as [string, string]),
    observations,
  };
}

function makeDelta(activity: number, observation?: NativeReviewObservationDelta): NativeReviewIntakeDelta {
  return {
    version: 1, mark: 0, activity, tracked: false, structured: false, toolOnly: false,
    captureFailed: false, failures: FAILURES.map(([kind, notice]) => [kind, notice] as [string, string]),
    ...(observation === undefined ? {} : { observation }),
  };
}

test("#1414: the successful-discovery count replays from the journal and older records stay readable", () => {
  const replay = (base: unknown, ...deltas: unknown[]) =>
    applyNativeReviewIntakeDeltas(base, deltas) as TestIntake & { discovery?: number };
  assert.equal(replay(makeIntake(2), makeDelta(3)).discovery, undefined, "a record without the count stays without it");
  assert.equal(replay(makeIntake(2), { ...makeDelta(3), discovery: 1 }).discovery, 1);
  assert.equal(replay({ ...makeIntake(3), discovery: 1 }, makeDelta(4)).discovery, 1, "an omitted count never lowers the saved one");
  for (const discovery of [-1, 0.5, "1", 4]) {
    assert.throws(() => replay(makeIntake(2), { ...makeDelta(3), discovery }));
    assert.throws(() => replay({ ...makeIntake(3), discovery }, makeDelta(3)));
  }
});

test("#1260: native intake deltas append without republishing the accumulated snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-native-journal-"));
  try {
    const sessionFile = join(root, "conversation.jsonl");
    await writeFile(sessionFile, "", "utf8");
    const identity = { sessionId: "conversation", sessionFile, cwd: root };
    const store = new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas);
    const base = makeIntake();
    await store.save(createState(), EMPTY_EXECUTION, undefined, base);
    const fullText = await readFile(store.path, "utf8");
    const fullLine = fullText.trimEnd();

    for (let activity = 1; activity <= 25; activity += 1) {
      assert.equal(await store.saveNativeDelta(makeDelta(activity, activity === 1 ? { kind: "gap" } : undefined)), true);
    }
    await store.drain();
    const journalText = await readFile(store.path, "utf8");
    const lines = journalText.trimEnd().split("\n");
    assert.equal(lines.length, 26, "one full snapshot plus one record per admitted delta");
    assert.equal(lines[0], fullLine, "the full snapshot was not rewritten for ordinary deltas");
    for (const line of lines.slice(1)) {
      const record = JSON.parse(line) as { delta: NativeReviewIntakeDelta };
      assert.equal(record.delta.turns, undefined, "replay history is not repeated in every delta");
    }

    const restoredStore = new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas);
    const restored = await restoredStore.restore(root);
    assert.ok(restored);
    const restoredIntake = restored.primaryIntake as TestIntake;
    assert.equal(restoredIntake.activity, 25);
    assert.deepEqual(restoredIntake.turns, [], "the full-snapshot replay scope survives");
    assert.equal((restoredIntake.observations as { gap: boolean }).gap, true);

    const tampered = [...lines];
    const last = JSON.parse(tampered.at(-1)!) as { delta: { activity: number } };
    last.delta.activity = 999;
    tampered[tampered.length - 1] = JSON.stringify(last);
    await writeFile(store.path, `${tampered.join("\n")}\n`, "utf8");
    await assert.rejects(restoredStore.restore(root), SessionStateIntegrityError);
    await writeFile(store.path, journalText, "utf8");

    await restoredStore.save(restored.state, EMPTY_EXECUTION, undefined, restored.primaryIntake);
    const folded = await readFile(restoredStore.path, "utf8");
    assert.equal(folded.trimEnd().split("\n").length, 1, "the next full publication folds the journal");
    const afterFold = await new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas).restore(root);
    assert.ok(afterFold);
    assert.equal((afterFold.primaryIntake as TestIntake).activity, 25);
    assert.deepEqual((afterFold.primaryIntake as TestIntake).observations, restoredIntake.observations);

    const oldRoot = join(root, "old");
    await mkdir(oldRoot);
    const oldFile = join(oldRoot, "conversation.jsonl");
    await writeFile(oldFile, "", "utf8");
    const oldIdentity = { sessionId: "old", sessionFile: oldFile, cwd: oldRoot };
    const oldWriter = new SessionStateStore(oldIdentity);
    await oldWriter.save(createState(), EMPTY_EXECUTION, undefined, makeIntake());
    const oldReader = new SessionStateStore(oldIdentity);
    assert.equal(((await oldReader.restore(oldRoot))!.primaryIntake as TestIntake).activity, 0);
    const oldText = await readFile(oldWriter.path, "utf8");
    await writeFile(oldWriter.path, `${JSON.stringify(JSON.parse(oldText), null, 2)}\n`, "utf8");
    const oldNativeReader = new SessionStateStore(oldIdentity, undefined, applyNativeReviewIntakeDeltas);
    assert.equal(((await oldNativeReader.restore(oldRoot))!.primaryIntake as TestIntake).activity, 0);
    await oldNativeReader.saveNativeDelta(makeDelta(1));
    const oldAfterDelta = await new SessionStateStore(oldIdentity, undefined, applyNativeReviewIntakeDeltas).restore(oldRoot);
    assert.equal((oldAfterDelta!.primaryIntake as TestIntake).activity, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#1260: a torn final append restores only the verified prefix", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-native-torn-tail-"));
  try {
    const sessionFile = join(root, "conversation.jsonl");
    await writeFile(sessionFile, "", "utf8");
    const identity = { sessionId: "conversation", sessionFile, cwd: root };
    const store = new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas);
    await store.save(createState(), EMPTY_EXECUTION, undefined, makeIntake());
    assert.equal(await store.saveNativeDelta(makeDelta(1)), true);
    assert.equal(await store.saveNativeDelta(makeDelta(2)), true);
    await store.drain();
    const journal = await readFile(store.path, "utf8");
    const lines = journal.trimEnd().split("\n");
    const lastRecord = `${lines.at(-1)!}\n`;
    const prefix = `${lines.slice(0, -1).join("\n")}\n`;
    const lastBytes = Buffer.from(lastRecord, "utf8");
    const prefixBytes = Buffer.from(prefix, "utf8");
    const cuts = [1, 7, Math.floor(lastBytes.length / 2), lastBytes.length - 2];
    for (const cut of cuts) {
      assert.ok(cut > 0 && cut < lastBytes.length);
      await writeFile(store.path, Buffer.concat([prefixBytes, lastBytes.subarray(0, cut)]));
      const reader = new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas);
      const restored = await reader.restore(root);
      assert.ok(restored);
      assert.equal((restored.primaryIntake as TestIntake).activity, 1, "the preceding delta survives");
      assert.equal(((restored.primaryIntake as TestIntake).observations as { gap: boolean }).gap, true,
        "the discarded fragment is disclosed");
      assert.equal(reader.nativeRecoveryReady, false, "a torn tail cannot be extended");
      assert.equal(await reader.saveNativeDelta(makeDelta(3)), false);
      await reader.drain();
    }

    // A malformed record that did reach a newline is not a torn tail.
    await writeFile(store.path, `${prefix}{"format":\n`, "utf8");
    await assert.rejects(new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas).restore(root),
      SessionStateParseError);
    // A parsable but invalid fragment must be verified, not silently ignored.
    await writeFile(store.path, `${prefix}{}`, "utf8");
    await assert.rejects(new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas).restore(root),
      SessionStateInvalidStateError);

    // A full publication folds the disclosed loss and reopens appends.
    await writeFile(store.path, Buffer.concat([prefixBytes, lastBytes.subarray(0, Math.floor(lastBytes.length / 2))]));
    const reader = new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas);
    const restored = await reader.restore(root);
    assert.ok(restored);
    await reader.save(restored.state, EMPTY_EXECUTION, undefined, restored.primaryIntake);
    assert.equal(reader.nativeRecoveryReady, true);
    assert.equal(await reader.saveNativeDelta(makeDelta(2)), true);
    const after = await new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas).restore(root);
    assert.ok(after);
    assert.equal((after.primaryIntake as TestIntake).activity, 2);
    assert.equal(((after.primaryIntake as TestIntake).observations as { gap: boolean }).gap, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

type FspModule = Record<string, any>;

/** Inject one append-only open/write fault without changing production code. */
async function withAppendFault(path: string, mode: "permission" | "short", run: () => Promise<void>): Promise<void> {
  const fsp = createRequire(__filename)("node:fs/promises") as FspModule;
  const realOpen = fsp.open;
  const openBinding = realOpen.bind(fsp);
  const handles: any[] = [];
  fsp.open = async (filePath: string, flags: string | number, openMode?: number) => {
    if (filePath === path && typeof flags === "number") {
      if (mode === "permission") throw Object.assign(new Error("injected permission failure"), { code: "EACCES" });
      const real = await openBinding(filePath, flags, openMode);
      handles.push(real);
      return {
        stat: real.stat.bind(real),
        write: async (data: unknown, position?: number) => {
          const buffer = Buffer.from(data as string, "utf8");
          const partial = buffer.subarray(0, Math.max(1, Math.floor(buffer.length / 2)));
          return real.write(partial, 0, partial.length, position ?? null);
        },
        truncate: real.truncate.bind(real),
        sync: real.sync.bind(real),
        close: real.close.bind(real),
      };
    }
    return openBinding(filePath, flags, openMode);
  };
  try {
    await run();
  } finally {
    fsp.open = realOpen;
    await Promise.all(handles.map(handle => handle.close().catch(() => undefined)));
  }
}

async function verifyAppendGap(mode: "permission" | "short"): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), `pi-review-native-gap-${mode}-`));
  try {
    const sessionFile = join(root, "conversation.jsonl");
    await writeFile(sessionFile, "", "utf8");
    const identity = { sessionId: "conversation", sessionFile, cwd: root };
    const store = new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas);
    await store.save(createState(), EMPTY_EXECUTION, undefined, makeIntake());
    const before = await readFile(store.path, "utf8");
    await withAppendFault(store.path, mode, async () => {
      const failed = store.saveNativeDelta(makeDelta(1, { kind: "gap" }));
      const queued = store.saveNativeDelta(makeDelta(2));
      await assert.rejects(failed);
      assert.equal(await queued, false, "a queued delta cannot advance over the failed observation");
      assert.equal(await store.saveNativeDelta(makeDelta(3)), false, "a later activity-only delta fails closed");
      await store.drain();
    });
    assert.equal(store.nativeRecoveryReady, false);
    assert.equal(await readFile(store.path, "utf8"), before, "the failed append was rolled back or never wrote");

    // The next full publication carries both the failed observation and the
    // later activity, and is the operation that reopens incremental appends.
    const current = makeIntake(3, { version: 1, gap: true, earlyToolsOverflow: false, earlyTools: [] });
    await store.save(createState(), EMPTY_EXECUTION, undefined, current);
    assert.equal(store.nativeRecoveryReady, true);
    const restored = await new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas).restore(root);
    assert.ok(restored);
    assert.equal((restored.primaryIntake as TestIntake).activity, 3);
    assert.equal(((restored.primaryIntake as TestIntake).observations as { gap: boolean }).gap, true);
    assert.equal(await store.saveNativeDelta(makeDelta(4)), true, "the full snapshot reopens the delta chain");
    const afterDelta = await new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas).restore(root);
    assert.ok(afterDelta);
    assert.equal((afterDelta.primaryIntake as TestIntake).activity, 4);
    assert.equal(((afterDelta.primaryIntake as TestIntake).observations as { gap: boolean }).gap, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("#1260: a failed append blocks later deltas until the full current snapshot", async () => {
  await verifyAppendGap("permission");
  await verifyAppendGap("short");
});

test("#1260: opening gap deltas disclose the same loss as a full snapshot after restart", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-opening-gap-"));
  try {
    for (const turnId of ["turn", undefined]) {
      const sessionId = turnId ? "exact" : "ambiguous";
      const sessionFile = join(cwd, `${sessionId}.jsonl`);
      await writeFile(sessionFile, "");
      const identity = { sessionId, sessionFile, cwd };
      const store = new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas);
      const state = createState();
      beginAgentRun(state);
      setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd, capturedAt: "2026-01-01T00:00:00.000Z" });
      const window = state.reviewWindow!;
      const live = new NativeReviewObservations(cwd);
      live.cut("UserPromptSubmit", "turn");
      await store.save(state, EMPTY_EXECUTION, DEFAULT_CONFIG, makeIntake(0, live.snapshot(window)));
      const delta = live.noteGap(window, turnId);
      assert.ok(delta?.kind === "opening");
      assert.equal(await store.saveNativeDelta(makeDelta(1, delta)), true);
      await store.drain();

      // Restart before openPrompt can bind this loss to an interval.
      const recovered = await new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas).restore(cwd);
      assert.ok(recovered?.state.reviewWindow);
      const restored = new NativeReviewObservations(cwd);
      restored.restore(recovered.state.reviewWindow, (recovered.primaryIntake as TestIntake).observations);
      assert.deepEqual(restored.snapshot(recovered.state.reviewWindow), live.snapshot(window), sessionId);
      assert.equal(restored.cut("UserPromptSubmit", "next").gap, true, sessionId);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("#1260: observation deltas reconstruct pending evidence without mutating their base", () => {
  const cwd = "/workspace";
  const state = createState();
  beginAgentRun(state);
  setReviewWindowCheckpointBaseline(state, { kind: "tool", cwd, capturedAt: "2026-01-01T00:00:00.000Z" });
  const window: ReviewWindow = state.reviewWindow!;
  const live = new NativeReviewObservations(cwd);
  const prompt = live.cut("UserPromptSubmit", "turn");
  live.openPrompt(prompt, window);
  const base = makeIntake(0, live.snapshot(window));
  base.turns = ["turn"];
  const originalObservations = structuredClone(base.observations);
  const fragment = (phase: "tool_call" | "tool_result") => ({
    phase, toolName: "Write", adapter: "claude-cli", summary: "write", candidatePaths: [], riskSignals: [],
  });
  const observation = (edges: "call" | "result"): NativeReviewToolObservation => ({
    sessionId: "session", turnId: "turn", toolId: "tool",
    ...(edges === "call" ? { call: fragment("tool_call") } : { result: fragment("tool_result") }),
  });
  const callDelta = live.note(window, observation("call"), false);
  const peerDelta = live.notePeerMessage(window, incomingPeerEvidence("build 1234 passed; password=hunter2"));
  const resultDelta = live.note(window, observation("result"), false);
  assert.ok(callDelta);
  assert.ok(peerDelta);
  assert.doesNotMatch(JSON.stringify(peerDelta), /hunter2/);
  assert.ok(resultDelta);
  const values = [callDelta, peerDelta, resultDelta].map((observationDelta, index) => makeDelta(index + 1, observationDelta));
  const restored = applyNativeReviewIntakeDeltas(base, values) as TestIntake;
  const restoredObservations = new NativeReviewObservations(cwd);
  restoredObservations.restore(window, restored.observations);
  assert.deepEqual(restoredObservations.snapshot(window), live.snapshot(window));
  assert.deepEqual(restored.turns, ["turn"]);
  assert.deepEqual(base.observations, originalObservations, "a failed or successful restore never mutates its base");

  assert.throws(() => applyNativeReviewIntakeDeltas(base, [...values, makeDelta(4, callDelta)]), /invalid/);
  assert.deepEqual(base.observations, originalObservations, "a later bad delta cannot partially apply");

  const many = new NativeReviewObservations(cwd);
  const manyPrompt = many.cut("UserPromptSubmit", "many");
  many.openPrompt(manyPrompt, window);
  const notePair = (toolId: string, deltas?: NativeReviewIntakeDelta[]): void => {
    for (const edges of ["call", "result"] as const) {
      const delta = many.note(window, { ...observation(edges), turnId: "many", toolId }, false);
      assert.ok(delta);
      if (deltas) deltas.push(makeDelta(deltas.length + 1, delta));
    }
  };
  for (let index = 0; index < 40; index += 1) notePair(`seed-${index}`);
  const manyBase = makeIntake(0, many.snapshot(window));
  manyBase.turns = ["many"];
  const manyOriginalObservations = structuredClone(manyBase.observations);
  const manyValues: NativeReviewIntakeDelta[] = [];
  for (let index = 0; index < 400; index += 1) notePair(`new-${index}`, manyValues);
  const manyRestored = applyNativeReviewIntakeDeltas(manyBase, manyValues) as TestIntake;
  const manyObservations = new NativeReviewObservations(cwd);
  manyObservations.restore(window, manyRestored.observations);
  assert.deepEqual(manyObservations.snapshot(window), many.snapshot(window),
    "separate call/result deltas retain every tool and fragment in order");
  assert.deepEqual(manyBase.observations, manyOriginalObservations, "indexing never mutates the caller's base");
});
