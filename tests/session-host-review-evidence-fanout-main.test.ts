/**
 * #1215: Main's owner-side fanout of a saved Primary evidence method.
 *
 * A real Main (synthetic terminal, writer, manager, and broker) with a real
 * saved settings file. The Save is made the two ways an owner
 * can receive one: keys in its own Settings pane, and the remote editor through
 * the owner provider Main hands its peer coordinator. Only the lane's
 * coordinator is replaced, so each test controls when a lane answers and with
 * what; what a real coordinator does with the config is its own suite's subject.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { ReviewGateConfig } from "../src/config";
import type { StatusBroker } from "../src/session-host/broker";
import type { NativeReviewCoordinatorHandle, NativeReviewLaneOwner } from "../src/session-host/instances";
import type { UiContext } from "../src/settings/ui";

type Listener = (config: ReviewGateConfig) => Promise<readonly string[]>;
const lanes: { answer: Listener; heard: boolean[] }[] = [];

// Replace only the coordinator constructor, before Main loads the lane owner.
const loader = Module as unknown as { _load: (request: string, ...args: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (request, ...args) {
  const real = originalLoad.call(this, request, ...args) as Record<string, unknown>;
  if (request !== "./native-review-coordinator") return real;
  return {
    ...real,
    createNativeReviewCoordinator: (deps: { subscribeEvidenceSettings(listener: Listener): () => void }): NativeReviewCoordinatorHandle => {
      const lane = { answer: (async () => []) as Listener, heard: [] as boolean[] };
      lanes.push(lane);
      const unsubscribe = deps.subscribeEvidenceSettings((config) => {
        lane.heard.push(config.review?.evidence?.primaryToolOnly === true);
        return lane.answer(config);
      });
      return { onReviewRequest: async () => ({ action: "allow" }), noteToolActivity: () => undefined,
        dispose: async () => { unsubscribe(); } };
    },
  };
};
const { openRemoteReviewSettings } = require("../src/session-host/remote-review-settings-viewer") as typeof import("../src/session-host/remote-review-settings-viewer");
const { ALT_LEFT, ENTER, ESC, FakePeerCoordinator, closeWithSignal, createHarness, nextTurn, plain, ready } =
  require("./helpers/session-host-main-harness") as typeof import("./helpers/session-host-main-harness");
loader._load = originalLoad;

const DOWN = "\x1b[B";
const WARNING = "WARNING: collected review evidence was cleared";

async function ownerMain(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prg-review-evidence-")));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  for (const dir of [home, agentDir]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(agentDir, "keybindings.json"), "{}");
  const configPath = join(agentDir, "review-gate.json");
  writeFileSync(configPath, JSON.stringify({ enabled: true, review: { activeReviewers: [], primaryClaudeCodeEnabled: true } }));
  const peer = new FakePeerCoordinator();
  // It only has to carry the native hook and review families; the synthetic
  // manager registers no child, so nothing here is ever called but dispose.
  const unused = () => { throw new Error("no child is registered in this test"); };
  const broker = { socketPath: "/synthetic/socket", generation: "synthetic-generation", register: unused,
    registerNativeHookSource: unused, registerNativeReviewSource: unused, dispose: async () => undefined } as unknown as StatusBroker;
  const harness = createHarness({ env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home } }, {
    createBroker: async () => broker,
    nativeCliHosting: () => ({
      targets: [{ id: "claude", backend: "claude", label: "Claude Code (default)" }],
      launch: async (backend, request) => ({ file: `/synthetic/${backend}`, args: [], env: { ...request.env }, cwd: request.workspace }),
    }),
    createSessionSetup: () => ({ nativeSetup: true, nativeAgentDir: agentDir,
      profileRegistry: { prepare: () => { throw new Error("no session is prepared in this test"); } } }),
    openHostState: ({ hostId }) => ({ status: "opened", state: {
      agentDir, hostId, ownershipPath: join(agentDir, "synthetic-owner"), roster: undefined, problem: undefined,
      persist: () => true, release: () => true,
    } }),
    loadReviewSettingsChoices: async () => ({ scoped: [], tools: [], warnings: [], modelScope: { source: "none", patterns: [] } }),
    createPeerCoordinator: (options) => { peer.options = options; return peer; },
  });
  t.after(async () => {
    assert.equal(await closeWithSignal(harness), 0, "Main settled");
    rmSync(root, { recursive: true, force: true });
  });
  const manager = await ready(harness);
  harness.terminal.setSize(140, 40);
  await nextTurn();

  lanes.length = 0;
  const owner = manager.options.nativeReviewLane as NativeReviewLaneOwner;
  for (const rowId of ["row-a", "row-b"]) {
    assert.ok(owner.create({ rowId, backend: "claude", workspace: "/synthetic", checkpointAgentDir: "/synthetic/checkpoint" }));
  }
  const text = () => plain(harness.writer.frames.at(-1)?.frame);
  const press = async (data: string) => { harness.terminal.emitInput(data); await nextTurn(); await nextTurn(); };
  const until = async (done: () => boolean, what: string) => {
    for (const deadline = Date.now() + 10_000; !done(); await new Promise((resolve) => setTimeout(resolve, 2))) {
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}:\n${text()}`);
    }
  };
  /** Highlight a drawn row by its label, then open it. */
  const choose = async (label: string) => {
    const drawn = () => text().split("\n").some((line) => line.split("│").some((part) => /^\s*[>→] /.test(part) && part.trimStart().slice(2).startsWith(label)));
    for (let step = 0; step < 80 && !drawn(); step += 1) await press(DOWN);
    assert.ok(drawn(), `no highlighted row ${label}:\n${text()}`);
    await press(ENTER);
  };
  return {
    harness, manager, peer, text, press, until, choose,
    saved: () => JSON.parse(readFileSync(configPath, "utf8")).review.evidence?.primaryToolOnly as boolean | undefined,
    /** Toggle the Primary method in the owner's own pane, then end the open. */
    async editLocally(end: "Save changes" | "Cancel") {
      if (harness.sidebar?.focus === "main") await press(ALT_LEFT);
      await choose("Settings");
      await choose("Review settings");
      await until(() => text().includes("Operating mode"), "the settings root");
      await choose("Reviewers");
      await choose("Evidence methods");
      await choose("Primary / top-level");
      await press(ESC);
      await press(ESC);
      await choose(end);
      await until(() => text().includes("theme: Dark"), "the grouped Settings menu");
    },
  };
}

test("#1215 a local Save reaches both live lanes, waits for neither, and warns only in the owner's sidebar", async (t) => {
  const main = await ownerMain(t);
  let finishReview!: (warnings: readonly string[]) => void;
  lanes[0]!.answer = () => new Promise((resolve) => { finishReview = resolve; });
  lanes[1]!.answer = async () => [WARNING];

  await main.editLocally("Cancel");
  assert.deepEqual(lanes.map(({ heard }) => heard), [[], []], "Cancel signals nothing");
  await main.press(ESC);

  await main.editLocally("Save changes");
  assert.equal(main.saved(), true);
  assert.deepEqual(lanes.map(({ heard }) => heard), [[true], [true]], "the Save finished while one lane is still reviewing");
  assert.match(main.text(), /WARNING: Review settings saved\./, "the Settings menu keeps the evidence receipt");
  await main.press(ESC);
  await main.until(() => main.text().replace(/[\s│]+/g, "").includes("!WARNING:collected"), "the lane's warning in the roster");

  // The reviewing lane answers with the same warning: one line, not two.
  finishReview([WARNING]);
  await nextTurn();
  await main.press("");
  assert.ok(!main.text().includes("2 review evidence"), main.text());
  assert.deepEqual(main.manager.writes, [], "nothing was typed into any session");
});

test("#1215 a remote Save on this owner reaches its live lanes and shows in the header when the sidebar is hidden", async (t) => {
  const main = await ownerMain(t);
  const provider = main.peer.options?.reviewSettingsProvider;
  assert.ok(provider, "Main hands its coordinator the owner provider");
  lanes[0]!.answer = async () => [WARNING];
  lanes[1]!.answer = async () => { throw new Error("private detail"); };
  // Hide the sidebar pane, so only the header can carry the notice.
  if (main.harness.sidebar?.visible) await main.press(ALT_LEFT);
  if (main.harness.sidebar?.visible) await main.press(ALT_LEFT);
  assert.equal(main.harness.sidebar?.visible, false);

  const remote = async (steps: (string | undefined)[]) => {
    const notices: string[] = [];
    const ui: UiContext = {
      select: async (_title, rows) => {
        const step = steps.shift();
        return step === undefined ? undefined : rows.find((row) => row.startsWith(step)) ?? assert.fail(`no row ${step}`);
      },
      confirm: async () => false,
      notify: (message) => { notices.push(message); },
    };
    const request = { hostRunId: "run-1", peerKey: { keyId: "peer-a", fingerprint: "fp" } };
    await openRemoteReviewSettings({
      label: "owner", ui,
      load: async () => {
        const facts = await provider({ ...request, kind: "load" }, () => true);
        assert.ok(facts.kind === "accepted" && facts.payload);
        return { kind: "owner-result", outcome: { kind: "loaded", payload: facts.payload } };
      },
      save: async (payload) => {
        const facts = await provider({ ...request, kind: "save", payload }, () => true);
        assert.deepEqual(facts, { kind: "accepted" }, "no lane text crosses to the requester");
        return { kind: "owner-result", outcome: { kind: "accepted" } };
      },
    });
    return notices;
  };
  const evidence = (row: string) => ["Reviewers", "Evidence methods", row, undefined, undefined];

  await remote([...evidence("Primary / top-level"), "Cancel"]);
  await remote([...evidence("Isolated worktree"), "Save changes"]);
  assert.deepEqual(lanes.map(({ heard }) => heard), [[], []], "Cancel and another method signal nothing");

  const notices = await remote([...evidence("Primary / top-level"), "Save changes"]);
  assert.equal(main.saved(), true);
  assert.deepEqual(lanes.map(({ heard }) => heard), [[true], [true]]);
  assert.ok(!notices.some((notice) => notice.includes(WARNING)), "the lane warning is the owner's, not the requester's");
  assert.match(notices.at(-1)!, /^WARNING: Review settings saved\./);
  await main.until(() => main.text().split("\n")[0]!.includes("2 review evidence warnings: WARNING:"), "both warnings in the header");
  assert.ok(!main.text().includes("private detail"));

  await remote([...evidence("Primary / top-level"), "Save changes"]);
  assert.deepEqual(lanes.map(({ heard }) => heard), [[true, false], [true, false]], "the reverse change is signalled too");
  assert.deepEqual(main.manager.writes, [], "nothing was typed into any session");
});
