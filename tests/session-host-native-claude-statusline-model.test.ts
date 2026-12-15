/**
 * Focused tests for the Claude statusLine model projection (#1065).
 *
 * The provider documents the current model as `model.id` in the statusLine
 * document. Only a bounded identifier is projected — never the raw `model`
 * object or its display name — and it travels as an optional `model_id` in the
 * closed `claude_status_line` frame. The acquisition controller keeps it only
 * for the newest published sample of the exact live conversation, under the
 * same ordering and visit/gap/end/dispose fences as statusLine titles, and
 * exposes it read-only through `currentPeerModel`. Every value here is
 * synthetic; no provider process, network, or real transcript is touched.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { afterEach } from "node:test";

import { nativePeerModel } from "../src/session-host/native-peer-model";
import {
  decodeNativeHookFrame,
  nativeHookMonotonicMs,
  selectClaudeStatusLineMetadata,
  type ClaudeStatusLineObservation,
  type NativeHookEvent,
} from "../src/session-host/native-hook-protocol";
import {
  NativeClaudeAcquisitionController,
  type NativeClaudeAcquisitionSnapshot,
} from "../src/session-host/native-claude-acquisition";
import { createNativeStatusObserver } from "../src/session-host/native-observer-factory";
import type { NativeStatusObservation } from "../src/session-host/native-status";

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";
const OPUS = "claude-opus-4-1";
const SONNET_1M = "claude-sonnet-4-5[1m]";
const BEDROCK = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-1+v1:0";

const dirs: string[] = [];
const controllers: NativeClaudeAcquisitionController[] = [];

afterEach(async () => {
  // Only controllers and directories this file created are retired or removed.
  for (const controller of controllers.splice(0)) controller.dispose();
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function makeWorkspace(): Promise<{ readonly workspace: string; readonly transcript: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "prg-claude-statusline-model-"));
  dirs.push(dir);
  const workspace = path.join(dir, "ws");
  await fs.mkdir(workspace);
  return { workspace, transcript: path.join(dir, "transcript.jsonl") };
}

/** Wait until the relay clock has moved past every stamp used so far, then return it. */
async function tick(): Promise<number> {
  const floor = nativeHookMonotonicMs();
  while (nativeHookMonotonicMs() <= floor) await delay(1);
  return nativeHookMonotonicMs();
}

interface Run {
  readonly controller: NativeClaudeAcquisitionController;
  readonly identities: (string | null)[];
  readonly titles: [string, string | null][];
  readonly snapshots: NativeClaudeAcquisitionSnapshot[];
  hook(name: string, extra?: Record<string, unknown>): void;
  sample(sessionId: string, at: number, extra?: Partial<ClaudeStatusLineObservation>): void;
}

async function createRun(options: { statusLine?: boolean; acceptIdentity?: () => boolean; stripModel?: boolean } = {}): Promise<Run> {
  const { workspace, transcript } = await makeWorkspace();
  const identities: (string | null)[] = [];
  const titles: [string, string | null][] = [];
  const snapshots: NativeClaudeAcquisitionSnapshot[] = [];
  const controller = new NativeClaudeAcquisitionController({
    rowId: "row-model",
    backend: "claude",
    workspace,
    onSnapshot: (snapshot) => snapshots.push(snapshot),
    onConversationIdentity: (id) => {
      identities.push(id);
      return options.acceptIdentity?.() ?? true;
    },
    ...(options.statusLine === false ? {} : {
      onStatusLineTitle: (id: string, title: string | null) => {
        titles.push([id, title]);
        return true;
      },
    }),
  });
  controllers.push(controller);
  return {
    controller,
    identities,
    titles,
    snapshots,
    hook: (name, extra = {}) => controller.acceptHook({
      backend: "claude",
      hook_event_name: name as NativeHookEvent["hook_event_name"],
      session_id: SESSION,
      transcript_path: transcript,
      cwd: workspace,
      ...extra,
    }),
    sample: (sessionId, at, extra = {}) => {
      const observation: ClaudeStatusLineObservation = { session_id: sessionId, relayStartedAtMs: at, ...extra };
      if (options.stripModel === true) {
        const { model_id: _ignored, ...rest } = observation;
        controller.acceptClaudeStatusLine(rest);
      } else {
        controller.acceptClaudeStatusLine(observation);
      }
    },
  };
}

// --- protocol -------------------------------------------------------------

test("model identifier validation accepts only bounded ASCII identifiers, never prose", () => {
  for (const good of [OPUS, SONNET_1M, BEDROCK, "claude-haiku-4-5@20251001", "a", "9", "us.anthropic.claude-3-7-sonnet-20250219-v1:0",
    "x".repeat(256)]) {
    assert.equal(nativePeerModel(good), good, good);
  }
  for (const bad of ["", "-leading-dash", ".leading", "[1m]", "Claude Opus 4.1", "opus\n", "opus\t4", " opus",
    "opus ", "opüs", "opus\u0000", "opus\u001b[31m", "opus,4", "opus;rm", "opus\"", "opus'", "opus\\x",
    "name@example.org", "x".repeat(248) + "@20251001", "x".repeat(256 + 1), 1, null, undefined, {}, ["opus"]]) {
    assert.equal(nativePeerModel(bad), undefined, JSON.stringify(bad) ?? String(bad));
  }
});

test("statusLine selection projects only model.id, and a missing or invalid id never refuses title metadata", () => {
  const base = { session_id: SESSION, session_name: "Provider title" };
  assert.deepEqual(
    selectClaudeStatusLineMetadata({ ...base, model: { id: OPUS, display_name: "PRIVATE-DISPLAY" }, cwd: "/private" }),
    { ...base, model_id: OPUS },
    "only the bounded identifier is selected; the raw object and display name never are",
  );
  assert.deepEqual(selectClaudeStatusLineMetadata({ session_id: SESSION, model: { id: BEDROCK } }),
    { session_id: SESSION, model_id: BEDROCK });
  for (const model of [undefined, null, "claude-opus-4-1", [OPUS], { display_name: "Opus" }, { id: "" },
    { id: "Claude Opus 4.1" }, { id: 42 }, { id: { nested: OPUS } }, { id: "x".repeat(257) }]) {
    const value = model === undefined ? { ...base } : { ...base, model };
    assert.deepEqual(selectClaudeStatusLineMetadata(value), base, `title kept, model omitted: ${JSON.stringify(model)}`);
  }
  assert.deepEqual(selectClaudeStatusLineMetadata({ ...base, model_id: OPUS }), base,
    "a top-level model_id in the provider document is not the documented field");
  assert.deepEqual(selectClaudeStatusLineMetadata({ ...base, title_unusable: true }), base, "only the relay can mark a title unusable");
  for (const refused of [{ agent_id: "child" }, { hook_event_name: "Stop" },
    { session_id: "not-a-uuid" }]) {
    assert.equal(selectClaudeStatusLineMetadata({ ...base, model: { id: OPUS }, ...refused }), undefined);
  }
});

test("the closed statusLine frame carries an optional validated model_id and nothing wider", () => {
  const frame = {
    version: 1, type: "claude_status_line", backend: "claude", instanceId: "face-1",
    generation: "0123456789abcdef0123456789abcdef", token: "b".repeat(64),
    session_id: SESSION, session_name: "Provider title", relayStartedAtMs: 7,
  };
  const plain = decodeNativeHookFrame(JSON.stringify(frame));
  assert.equal(plain?.kind, "claude-status-line");
  assert.equal(Object.hasOwn(plain.observation, "model_id"), false);

  const withModel = decodeNativeHookFrame(JSON.stringify({ ...frame, model_id: SONNET_1M }));
  assert.equal(withModel?.kind, "claude-status-line");
  assert.deepEqual(withModel.observation, { session_id: SESSION, session_name: "Provider title", model_id: SONNET_1M, relayStartedAtMs: 7 });
  assert.equal(withModel.frame.model_id, SONNET_1M);

  const { session_name: _name, ...withoutName } = frame;
  assert.equal(decodeNativeHookFrame(JSON.stringify({ ...withoutName, title_unusable: false })), undefined);
  for (const bad of [{ title_unusable: true }, { model_id: "" }, { model_id: "Claude Opus" }, { model_id: null }, { model_id: 1 },
    { model_id: { id: OPUS } }, { model_id: "x".repeat(257) }, { model: { id: OPUS } }, { model_display_name: "Opus" }]) {
    assert.equal(decodeNativeHookFrame(JSON.stringify({ ...frame, ...bad })), undefined, JSON.stringify(bad));
  }
});

// --- acquisition ----------------------------------------------------------

test("statusLine model follows ordered samples of the exact live conversation and its losses", async () => {
  const run = await createRun();
  run.controller.observeOwnedStartup();
  run.hook("SessionStart", { source: "startup", relayStartedAtMs: await tick() });
  assert.deepEqual(run.identities, [SESSION]);
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "no sample, no model");

  const t1 = await tick();
  run.sample(SESSION, t1, { session_name: "Title", model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS);
  assert.equal(run.controller.currentPeerModel(OTHER_SESSION), undefined, "only the exact conversation");

  run.sample(SESSION, t1, { model_id: SONNET_1M });
  run.sample(SESSION, t1 - 1, { model_id: SONNET_1M });
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS, "an equal or older sample never moves the model");

  run.sample(SESSION, await tick(), { session_name: "Title", model_id: SONNET_1M });
  assert.equal(run.controller.currentPeerModel(SESSION), SONNET_1M, "a newer sample changes it");

  run.sample(SESSION, await tick(), { session_name: "Title" });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "a newer sample without an id withdraws it");

  run.sample(SESSION, await tick(), { session_name: "Title", model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS);

  // An invalid identifier that reaches the controller directly is still only a withdrawal.
  run.sample(SESSION, await tick(), { session_name: "Title", model_id: "Claude Opus (prose)" });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "an invalid id in a newer sample withdraws it");
  run.sample(SESSION, await tick(), { session_name: "Title", model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS);

  // Another conversation's sample is not this live conversation's model.
  run.sample(OTHER_SESSION, await tick(), { model_id: SONNET_1M });
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS);
  assert.equal(run.controller.currentPeerModel(OTHER_SESSION), undefined);

  assert.deepEqual(run.titles, Array.from({ length: 6 }, () => [SESSION, "Title"]), "every published sample reported exactly its title");
});

test("an unusable Claude title neither freezes the model nor clears the last good title", async () => {
  const run = await createRun();
  run.controller.observeOwnedStartup();
  run.hook("SessionStart", { source: "startup", relayStartedAtMs: await tick() });
  run.sample(SESSION, await tick(), { session_name: "Title", model_id: OPUS });
  const sample = { session_id: SESSION, session_name: "bad\nname" };
  const changed = selectClaudeStatusLineMetadata({ ...sample, model: { id: SONNET_1M } });
  assert.deepEqual(changed, { session_id: SESSION, title_unusable: true, model_id: SONNET_1M });
  run.sample(SESSION, await tick(), changed);
  assert.equal(run.controller.currentPeerModel(SESSION), SONNET_1M);
  run.sample(SESSION, await tick(), selectClaudeStatusLineMetadata(sample));
  assert.equal(run.controller.currentPeerModel(SESSION), undefined);
  assert.deepEqual(run.titles, [[SESSION, "Title"]]);
});

test("model samples change no title, identity, or status compared with the same samples without ids", async () => {
  const script = async (run: Run) => {
    run.controller.observeOwnedStartup();
    run.sample(SESSION, await tick(), { session_name: "Before proof", model_id: OPUS });
    run.hook("SessionStart", { source: "startup", relayStartedAtMs: await tick() });
    run.sample(SESSION, await tick(), { session_name: "Named", model_id: SONNET_1M });
    run.sample(SESSION, await tick(), { model_id: OPUS });
    run.hook("UserPromptSubmit", { prompt_id: "p1", relayStartedAtMs: await tick() });
    run.hook("SessionStart", { source: "compact", relayStartedAtMs: await tick() });
    run.sample(SESSION, await tick(), { session_name: "After compact", model_id: BEDROCK });
    run.hook("SessionStart", { source: "resume", relayStartedAtMs: await tick() });
    run.sample(SESSION, await tick(), { session_name: "Resumed" });
    run.controller.acceptFailure({ backend: "claude", reason: "input-invalid" });
    run.hook("SessionStart", { source: "clear", session_id: OTHER_SESSION, relayStartedAtMs: await tick() });
    run.sample(OTHER_SESSION, await tick(), { session_name: "Other", model_id: OPUS });
    run.hook("SessionEnd", { session_id: OTHER_SESSION, reason: "exit", relayStartedAtMs: await tick() });
    run.controller.invalidate();
  };
  const withModel = await createRun();
  const withoutModel = await createRun({ stripModel: true });
  await script(withModel);
  await script(withoutModel);
  assert.deepEqual(withModel.titles, withoutModel.titles);
  assert.deepEqual(withModel.identities, withoutModel.identities);
  assert.deepEqual(withModel.snapshots, withoutModel.snapshots);
  assert.ok(withModel.titles.length > 0 && withModel.identities.length > 0, "the script exercised both channels");
});

test("statusLine model is not carried across visits, gaps, ends, invalidation, or disposal", async () => {
  const run = await createRun();
  run.controller.observeOwnedStartup();
  run.hook("SessionStart", { source: "startup", relayStartedAtMs: await tick() });
  const beforeCompact = await tick();
  run.sample(SESSION, beforeCompact, { model_id: OPUS });

  // Compaction of the live UUID is the same visit.
  run.hook("SessionStart", { source: "compact", relayStartedAtMs: await tick() });
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS, "same-visit compaction keeps the model");

  // A new visit of the same UUID withdraws it; an earlier-started sample cannot restore it.
  const lateEarlier = await tick();
  run.hook("SessionStart", { source: "resume", relayStartedAtMs: await tick() });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "a new visit carries no model");
  run.sample(SESSION, lateEarlier, { model_id: SONNET_1M });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "an earlier visit's callback is not current");
  run.sample(SESSION, await tick(), { model_id: SONNET_1M });
  assert.equal(run.controller.currentPeerModel(SESSION), SONNET_1M);

  // A hook-lane gap withdraws it, and the restored lane does not bring it back.
  run.controller.acceptFailure({ backend: "claude", reason: "input-invalid" });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "a gap withdraws the model");
  run.hook("SessionStart", { source: "resume", relayStartedAtMs: await tick() });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "no carry across the gap");
  run.sample(SESSION, await tick(), { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS);

  // The visit's own end withdraws it.
  run.hook("SessionEnd", { reason: "exit", relayStartedAtMs: await tick() });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "the end withdraws the model");
  run.sample(SESSION, await tick(), { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "an ended conversation states no model");

  // A replacing conversation is proved separately; the old one's model is gone.
  run.hook("SessionStart", { source: "resume", relayStartedAtMs: await tick() });
  run.sample(SESSION, await tick(), { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS);
  run.hook("SessionStart", { source: "clear", session_id: OTHER_SESSION, relayStartedAtMs: await tick() });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "the replaced conversation is no longer live");
  assert.equal(run.controller.currentPeerModel(OTHER_SESSION), undefined, "the successor has stated nothing yet");
  run.sample(OTHER_SESSION, await tick(), { model_id: SONNET_1M });
  assert.equal(run.controller.currentPeerModel(OTHER_SESSION), SONNET_1M);

  // Invalidation is an unstamped loss.
  run.controller.invalidate();
  assert.equal(run.controller.currentPeerModel(OTHER_SESSION), undefined, "invalidation withdraws the model");

  run.hook("SessionStart", { source: "resume", session_id: OTHER_SESSION, relayStartedAtMs: await tick() });
  run.sample(OTHER_SESSION, await tick(), { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(OTHER_SESSION), OPUS);
  run.controller.dispose();
  assert.equal(run.controller.currentPeerModel(OTHER_SESSION), undefined, "disposal withdraws the model");
  run.sample(OTHER_SESSION, await tick(), { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(OTHER_SESSION), undefined, "nothing is accepted after disposal");
});

test("broker admission loss hides the current and in-flight models until a newer sample arrives", async () => {
  const run = await createRun();
  run.hook("SessionStart", { source: "startup" });
  run.sample(SESSION, await tick(), { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS);
  const inFlight = await tick();
  const lossAt = await tick();
  assert.equal(run.controller.currentPeerModel(SESSION, lossAt), undefined);
  run.sample(SESSION, inFlight, { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION, lossAt), undefined);
  run.sample(SESSION, await tick(), { model_id: SONNET_1M });
  assert.equal(run.controller.currentPeerModel(SESSION, lossAt), SONNET_1M);
});

test("a changed transcript under the same session id requires a fresh model sample", async () => {
  const run = await createRun();
  run.controller.observeOwnedStartup();
  run.hook("SessionStart", { source: "startup", relayStartedAtMs: await tick() });
  run.sample(SESSION, await tick(), { model_id: OPUS });
  const delayed = await tick();
  const { transcript } = await makeWorkspace();
  run.hook("SessionStart", { source: "compact", transcript_path: transcript, relayStartedAtMs: await tick() });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined);
  run.sample(SESSION, delayed, { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined);
  run.sample(SESSION, await tick(), { model_id: SONNET_1M });
  assert.equal(run.controller.currentPeerModel(SESSION), SONNET_1M);
});

test("a model staged before proof or owner acceptance appears only once that exact conversation is live", async () => {
  let accept = false;
  const run = await createRun({ acceptIdentity: () => accept });
  run.sample(SESSION, await tick(), { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "a statusLine sample cannot prove identity");
  run.hook("SessionStart", { source: "startup", relayStartedAtMs: await tick() });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "the owner has not accepted the identity yet");
  accept = true;
  run.controller.observeOwnedStartup();
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS, "the one staged sample publishes on acceptance");
});

test("without the managed statusLine lane the controller never states a model", async () => {
  const run = await createRun({ statusLine: false });
  run.controller.observeOwnedStartup();
  run.hook("SessionStart", { source: "startup", relayStartedAtMs: await tick() });
  run.sample(SESSION, await tick(), { model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined);
});

test("the Claude observer exposes the controller's read-only currentPeerModel", async () => {
  const { workspace, transcript } = await makeWorkspace();
  const observations: NativeStatusObservation[] = [];
  const titles: [string, string | null][] = [];
  const observer = createNativeStatusObserver({
    rowId: "claude-row",
    backend: "claude",
    emit: (value) => observations.push(value),
    workspace,
    emitConversationIdentity: () => true,
    emitConversationTitle: (id, title) => {
      titles.push([id, title]);
      return true;
    },
  }, true);
  try {
    assert.ok("currentPeerModel" in observer && "acceptClaudeStatusLine" in observer);
    assert.equal(Object.isFrozen(observer), true);
    observer.observeOwnedStartup();
    observer.acceptHook({ backend: "claude", hook_event_name: "SessionStart", source: "startup", session_id: SESSION,
      transcript_path: transcript, cwd: workspace, relayStartedAtMs: await tick() });
    assert.equal(observer.currentPeerModel(SESSION), undefined);
    observer.acceptClaudeStatusLine?.({ session_id: SESSION, session_name: "Shown", model_id: OPUS, relayStartedAtMs: await tick() });
    assert.equal(observer.currentPeerModel(SESSION), OPUS);
    assert.equal(observer.currentPeerModel(OTHER_SESSION), undefined);
    assert.deepEqual(titles, [[SESSION, "Shown"]], "the title channel received only the title");
  } finally {
    observer.dispose();
  }
  assert.equal(observer.currentPeerModel(SESSION), undefined);
});
