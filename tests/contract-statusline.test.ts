/**
 * Contract tests for the per-run Claude statusLine owner ledger.
 *
 * The controller tests drive the real hook/identity/sample transitions. The
 * ledger tests use an injected monotonic clock to make stamped-end and
 * transcript-cutoff ordering deterministic. All values are synthetic.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { afterEach } from "node:test";

import {
  NativeClaudeAcquisitionController,
} from "../src/session-host/native-claude-acquisition";
import {
  NativeClaudeStatusLineLedger,
  type NativeClaudeStatusLineBinding,
  type NativeClaudeStatusLineEffect,
  type NativeClaudeStatusLineEffectSink,
} from "../src/session-host/native-claude-statusline-ledger";
import {
  nativeHookMonotonicMs,
  type ClaudeStatusLineObservation,
  type NativeHookEvent,
} from "../src/session-host/native-hook-protocol";

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";
const OPUS = "claude-opus-4-1";
const SONNET = "claude-sonnet-4-5";

const dirs: string[] = [];
const controllers: NativeClaudeAcquisitionController[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.dispose();
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tick(): Promise<number> {
  const floor = nativeHookMonotonicMs();
  while (nativeHookMonotonicMs() <= floor) await delay(1);
  return nativeHookMonotonicMs();
}

interface Run {
  readonly controller: NativeClaudeAcquisitionController;
  readonly titles: [string, string | null][];
  hook(name: NativeHookEvent["hook_event_name"], extra?: Record<string, unknown>): void;
  sample(sessionId: string, at: number, extra?: Partial<ClaudeStatusLineObservation>): void;
}

async function createRun(options: {
  readonly acceptIdentity?: () => boolean;
  readonly onTitle?: (id: string, title: string | null, controller: NativeClaudeAcquisitionController) => void;
} = {}): Promise<Run> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "prg-contract-statusline-"));
  dirs.push(dir);
  const workspace = path.join(dir, "workspace");
  await fs.mkdir(workspace);
  const transcript = path.join(dir, "transcript.jsonl");
  const titles: [string, string | null][] = [];
  let controller!: NativeClaudeAcquisitionController;
  controller = new NativeClaudeAcquisitionController({
    rowId: "contract-statusline",
    backend: "claude",
    workspace,
    onSnapshot: () => {},
    onConversationIdentity: () => options.acceptIdentity?.() ?? true,
    onStatusLineTitle: (id, title) => {
      titles.push([id, title]);
      options.onTitle?.(id, title, controller);
      return true;
    },
  });
  controllers.push(controller);
  return {
    controller,
    titles,
    hook: (name, extra = {}) => controller.acceptHook({
      backend: "claude",
      hook_event_name: name,
      session_id: SESSION,
      transcript_path: transcript,
      cwd: workspace,
      ...extra,
    }),
    sample: (sessionId, at, extra = {}) => controller.acceptClaudeStatusLine({
      session_id: sessionId,
      relayStartedAtMs: at,
      ...extra,
    }),
  };
}

function liveBinding(conversationId: string): NativeClaudeStatusLineBinding {
  return {
    sessionId: conversationId,
    boundIdentity: conversationId,
    reportedIdentity: conversationId,
    identitySuspended: false,
    conversationEnded: false,
    restoreExpected: null,
    restoreAwaitingProof: false,
  };
}

function recordingEffects(events: NativeClaudeStatusLineEffect[]): NativeClaudeStatusLineEffectSink {
  return { apply: (effect) => { events.push(effect); } };
}

test("owner acceptance releases the staged sample only after its model is committed", async () => {
  let accept = false;
  const observedModels: (string | undefined)[] = [];
  const run = await createRun({
    acceptIdentity: () => accept,
    onTitle: (id, _title, controller) => {
      observedModels.push(controller.currentPeerModel(id));
    },
  });

  run.sample(SESSION, await tick(), { session_name: "Staged", model_id: OPUS });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "a sample cannot prove identity");
  assert.deepEqual(run.titles, []);

  run.hook("SessionStart", { source: "startup", relayStartedAtMs: await tick() });
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "refused owner acceptance stays closed");
  accept = true;
  run.controller.observeOwnedStartup();

  assert.deepEqual(run.titles, [[SESSION, "Staged"]]);
  assert.deepEqual(observedModels, [OPUS], "the model is visible inside the title callback");
  assert.equal(run.controller.currentPeerModel(SESSION), OPUS);

  run.sample(SESSION, await tick(), { title_unusable: true, model_id: SONNET });
  assert.equal(run.controller.currentPeerModel(SESSION), SONNET, "an unusable title does not freeze the model");
  assert.deepEqual(run.titles, [[SESSION, "Staged"]], "an unusable title emits no title effect");

  run.controller.invalidate();
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "invalidation is an unstamped loss");
  run.controller.dispose();
  assert.equal(run.controller.currentPeerModel(SESSION), undefined, "disposal withdraws the model");
});

test("a reentrant title callback cannot roll back a pending flush or its newer model", async () => {
  let accept = false;
  let nestedAt = 0;
  let nested = false;
  const observedModels: (string | undefined)[] = [];
  const run = await createRun({
    acceptIdentity: () => accept,
    onTitle: (id, title, controller) => {
      observedModels.push(controller.currentPeerModel(id));
      if (title === "First" && !nested) {
        nested = true;
        controller.acceptClaudeStatusLine({
          session_id: id,
          relayStartedAtMs: nestedAt,
          session_name: "Nested",
          model_id: SONNET,
        });
      }
    },
  });

  const firstAt = await tick();
  nestedAt = await tick();
  run.sample(SESSION, firstAt, { session_name: "First", model_id: OPUS });
  run.hook("SessionStart", { source: "startup", relayStartedAtMs: await tick() });
  accept = true;
  run.controller.observeOwnedStartup();

  assert.equal(nested, true, "the staged flush exercised the reentrant callback");
  assert.deepEqual(run.titles, [[SESSION, "First"], [SESSION, "Nested"]]);
  assert.deepEqual(observedModels, [OPUS, SONNET], "each callback observes its own committed model");
  assert.equal(run.controller.currentPeerModel(SESSION), SONNET, "the older outer flush cannot win");
});

test("stamped ends retain only later successor evidence and unstamped losses hold nothing", () => {
  let now = 100;
  const events: NativeClaudeStatusLineEffect[] = [];
  const effects = recordingEffects(events);
  const ledger = new NativeClaudeStatusLineLedger({ now: () => now });
  const first = liveBinding(SESSION);
  const successor = liveBinding(OTHER_SESSION);

  ledger.accept({ session_id: SESSION, relayStartedAtMs: 10, session_name: "First", model_id: OPUS }, first, effects);
  assert.equal(ledger.currentModel(SESSION, -1, first), OPUS);

  // Stage a successor while the first conversation is still the live binding.
  ledger.accept({ session_id: OTHER_SESSION, relayStartedAtMs: 20, session_name: "Successor", model_id: SONNET }, first, effects);
  ledger.fence(15, SESSION);
  assert.equal(ledger.currentModel(SESSION, -1, first), undefined);
  ledger.flush(successor, effects);
  assert.equal(ledger.currentModel(OTHER_SESSION, -1, successor), SONNET,
    "a successor sample after the stamped end survives the fence");

  now = 30;
  ledger.accept({ session_id: OTHER_SESSION, relayStartedAtMs: 30, session_name: "Newer successor", model_id: OPUS }, successor, effects);
  ledger.fence(25, SESSION);
  assert.equal(ledger.currentModel(OTHER_SESSION, 30, successor), undefined, "the loss time hides evidence at its own stamp");
  assert.equal(ledger.currentModel(OTHER_SESSION, 29, successor), OPUS,
    "a later sample for another conversation survives an older stamped end");

  ledger.fence();
  assert.equal(ledger.currentModel(OTHER_SESSION, -1, successor), undefined, "an unstamped loss clears the model");
  assert.deepEqual(events.map((event) => event.title), ["First", "Successor", "Newer successor"]);
  ledger.dispose();
});

test("transcript cutoff requires a fresh model and disposal closes the ledger", () => {
  const events: NativeClaudeStatusLineEffect[] = [];
  const effects = recordingEffects(events);
  const ledger = new NativeClaudeStatusLineLedger({ now: () => 100 });
  const binding = liveBinding(SESSION);

  ledger.accept({ session_id: SESSION, relayStartedAtMs: 10, session_name: "Before", model_id: OPUS }, binding, effects);
  assert.equal(ledger.currentModel(SESSION, -1, binding), OPUS);
  ledger.transcriptChanged(20);
  assert.equal(ledger.currentModel(SESSION, -1, binding), undefined);

  ledger.accept({ session_id: SESSION, relayStartedAtMs: 15, session_name: "Old transcript", model_id: SONNET }, binding, effects);
  assert.equal(ledger.currentModel(SESSION, -1, binding), undefined,
    "a title may advance, but its model cannot cross the transcript cutoff");
  ledger.accept({ session_id: SESSION, relayStartedAtMs: 25, session_name: "Fresh transcript", model_id: SONNET }, binding, effects);
  assert.equal(ledger.currentModel(SESSION, -1, binding), SONNET);

  ledger.dispose();
  assert.equal(ledger.currentModel(SESSION, -1, binding), undefined);
  ledger.accept({ session_id: SESSION, relayStartedAtMs: 30, session_name: "After dispose", model_id: OPUS }, binding, effects);
  assert.equal(ledger.currentModel(SESSION, -1, binding), undefined);
  assert.deepEqual(events.map((event) => event.title), ["Before", "Old transcript", "Fresh transcript"]);
});
