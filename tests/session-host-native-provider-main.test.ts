/**
 * Main-level wiring tests for native provider hosting (issue #277 host-UI
 * slice): the host injects ONE native interactive launcher into the manager it
 * opened, offers that host's targets to the New form, and carries the operator's
 * explicit provider choice through the sidebar action into the owned create.
 *
 * Everything runs through the real controller with the synthetic Main harness:
 * no real provider CLI, no real review-gate configuration, no PTY, and no
 * network. The default harness offers no native target, which is also the
 * regression that keeps every existing Pi behaviour byte-identical.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  SidebarController,
  type SidebarAction,
  type SidebarNativeCliTarget,
} from "../src/session-host/sidebar";
import {
  createHarness,
  nextTurn,
  plain,
  ready,
  type FakeManager,
} from "./helpers/session-host-main-harness";

const ENTER = "\r";
const DOWN = "\x1b[B";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";

const TARGETS: readonly SidebarNativeCliTarget[] = [
  { id: "claude", backend: "claude", label: "Claude Code (default)" },
  { id: "codex", backend: "codex", label: "Codex CLI (default)" },
  { id: "external:review-box", backend: "codex", label: "review-box (Codex CLI)" },
];

interface LaunchCall {
  readonly backend: string;
  readonly workspace: string;
  readonly targetId?: string;
  readonly envKeys: string[];
}

/** A recording synthetic launcher: it never resolves a real executable. */
function recordingHosting(calls: LaunchCall[]) {
  return () => ({
    targets: TARGETS,
    launch: async (backend: "claude" | "codex", request: {
      workspace: string;
      env: NodeJS.ProcessEnv;
      targetId?: string;
    }) => {
      calls.push({
        backend,
        workspace: request.workspace,
        ...(request.targetId === undefined ? {} : { targetId: request.targetId }),
        envKeys: Object.keys(request.env),
      });
      return {
        file: `/synthetic/${backend}`,
        args: backend === "codex" ? ["--no-daemon"] : [],
        env: { ...request.env, PWD: request.workspace },
        cwd: request.workspace,
      };
    },
  });
}

/** True when the last written frame marks the named New-form control as focused. */
function focusedFormLine(harness: ReturnType<typeof createHarness>, name: string): boolean {
  return (harness.writer.frames.at(-1)?.frame.lines ?? []).some((line) =>
    line.replace(/\x1b\[[0-9;]*m/g, "").includes(`> ${name} `));
}

/** Open the New form, let its fresh probe settle, choose the nth native provider choice, and submit. */
async function submitNativeNew(harness: ReturnType<typeof createHarness>, workspace: string, cycles: number): Promise<void> {
  harness.terminal.emitInput(ENTER); // the selected New session row
  // Native choices exist only after this form's fresh launch probe settles.
  await nextTurn();
  harness.terminal.emitInput("\x15"); // replace any retained draft
  await nextTurn();
  // The New form opens with the Path focused and draws Host, then Provider,
  // then Workspace: Shift+Tab walks back over the drawn controls until the
  // Provider line owns the form's one focus.
  for (let step = 0; step < 4 && !focusedFormLine(harness, "Provider"); step += 1) {
    harness.terminal.emitInput(SHIFT_TAB);
    await nextTurn();
  }
  for (let index = 0; index < cycles; index += 1) {
    harness.terminal.emitInput(DOWN);
    await nextTurn();
  }
  // Tab follows the drawn order back into the Path field.
  for (let step = 0; step < 4 && !focusedFormLine(harness, "Path"); step += 1) {
    harness.terminal.emitInput(TAB);
    await nextTurn();
  }
  harness.terminal.emitInput(workspace);
  harness.terminal.emitInput(ENTER); // move to Create session
  harness.terminal.emitInput(ENTER);
}

test("a host with no native hosting injects no launcher and draws no Provider line", async () => {
  const harness = createHarness();
  const manager: FakeManager = await ready(harness);
  assert.equal(manager.options.nativeCliLaunch, undefined,
    "without native hosting the manager keeps its exact pre-native options");

  harness.terminal.emitInput(ENTER); // open the New form
  await nextTurn();
  const opened = plain(harness.writer.frames.at(-1)?.frame);
  assert.match(opened, /New session/);
  assert.equal(/Provider\s+\[/u.test(opened), false, "no offered target means no provider control");

  harness.terminal.emitInput("\x15");
  harness.terminal.emitInput("/plain/pi/workspace");
  harness.terminal.emitInput(ENTER); // move to Create session
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  assert.deepEqual(manager.createOptions.at(-1), { workspace: "/plain/pi/workspace" },
    "the ordinary New submission is still the exact existing Pi create");
});

test("the host wires one native launcher into the manager and offers its targets in the New form", async () => {
  const calls: LaunchCall[] = [];
  const harness = createHarness({}, { nativeCliHosting: recordingHosting(calls) });
  const manager: FakeManager = await ready(harness);
  assert.equal(typeof manager.options.nativeCliLaunch, "function",
    "the manager the host opened receives exactly one native interactive launcher");

  harness.terminal.emitInput(ENTER); // open the New form
  await nextTurn();
  const opened = plain(harness.writer.frames.at(-1)?.frame);
  assert.match(opened, /Provider\s+\[\s*Pi\s*\]/u, "the form offers the provider choice, defaulting to Pi");
  assert.doesNotMatch(opened, /Claude Code/, "Pi stays the default; no target is preselected");

  // The wired callback is the host's own launcher: the backend, target id, and
  // workspace the manager forwards arrive unchanged, and the descriptor returns.
  const launch = manager.options.nativeCliLaunch!;
  const descriptor = await launch("codex", {
    workspace: "/srv/app",
    env: { PATH: "/synthetic/bin" },
    targetId: "external:review-box",
  });
  assert.deepEqual(calls.at(-1), {
    backend: "codex",
    workspace: "/srv/app",
    targetId: "external:review-box",
    envKeys: ["PATH"],
  });
  assert.deepEqual(descriptor.args, ["--no-daemon"]);
  assert.equal(descriptor.cwd, "/srv/app");
});

test("the New form's provider choice reaches the owned create as backend plus target", async () => {
  const calls: LaunchCall[] = [];
  const harness = createHarness({}, { nativeCliHosting: recordingHosting(calls) });
  const manager: FakeManager = await ready(harness);

  await submitNativeNew(harness, "/native/claude/workspace", 1);
  await nextTurn();
  assert.deepEqual(manager.createOptions.at(-1), {
    workspace: "/native/claude/workspace",
    backend: "claude",
    nativeCliTarget: "claude",
  }, "the explicit provider choice is forwarded, never dropped or defaulted back to Pi");

  const nativeRow = manager.views.at(-1)!;
  assert.equal(nativeRow.backend, "claude");
  assert.equal(nativeRow.nativeSession, null, "a native row reports no Pi conversation identity");
  await nextTurn();
  const roster = plain(harness.writer.frames.at(-1)?.frame);
  assert.match(roster, /\nClaude +│[^\n]*\n> Claude unknown \|/, "the roster card names the provider honestly");
  assert.match(roster, /Claude unknown \| input unknown/, "and its telemetry stays unknown, never idle");
  assert.ok(calls.length > 0 && calls.every((call) => call.workspace === process.cwd()),
    "the synthetic manager owns the row; the host's launcher saw only pure probes at the startup cwd");
});

test("a default target selection carries its exact id and a later New still defaults to Pi", async () => {
  const calls: LaunchCall[] = [];
  const harness = createHarness({}, { nativeCliHosting: recordingHosting(calls) });
  const manager: FakeManager = await ready(harness);

  await submitNativeNew(harness, "/srv/box", 2); // Pi -> claude -> codex
  await nextTurn();
  assert.deepEqual(manager.createOptions.at(-1), {
    workspace: "/srv/box",
    backend: "codex",
    nativeCliTarget: "codex",
  });

  // Back to the roster and open New again: the provider resets to Pi.
  harness.terminal.emitInput("\x1b[1;3D"); // toggle the sidebar roster into focus
  await nextTurn();
  harness.terminal.emitInput(DOWN); // first row -> Saved conversations
  harness.terminal.emitInput(DOWN); // -> New session
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  await nextTurn();
  assert.match(plain(harness.writer.frames.at(-1)?.frame), /Provider\s+\[\s*Pi\s*\]/u,
    "a native choice is never remembered as the next form's default");

  harness.terminal.emitInput("\x15");
  harness.terminal.emitInput("/plain/second");
  harness.terminal.emitInput(ENTER); // move to Create session
  harness.terminal.emitInput(ENTER);
  await nextTurn();
  assert.deepEqual(manager.createOptions.at(-1), { workspace: "/plain/second" },
    "the following create is the ordinary Pi create with no provider fields");
});

test("a configured named worker profile is never a local NEW choice and a forged one is refused (#493)", async () => {
  const calls: LaunchCall[] = [];
  let dispatch: ((action: SidebarAction) => void) | undefined;
  let offered: readonly SidebarNativeCliTarget[] | undefined;
  let fresh: boolean | undefined;
  const harness = createHarness({}, {
    nativeCliHosting: recordingHosting(calls),
    createSidebar: (sidebarOptions) => {
      dispatch = sidebarOptions?.onAction;
      offered = sidebarOptions?.nativeCliTargets;
      fresh = sidebarOptions?.freshNativeTargets;
      return new SidebarController(sidebarOptions);
    },
  });
  const manager: FakeManager = await ready(harness);
  // No static list reaches the New form at all: it only ever offers what the
  // fresh probe found, and the probe covers only the defaults-only projection.
  assert.equal(offered, undefined, "no unprobed static native choice is handed to the sidebar");
  assert.equal(fresh, true, "the New form asks Main for fresh native choices");

  // Pi -> claude -> codex -> back to Pi: no third native choice exists.
  await submitNativeNew(harness, "/srv/box", 3);
  assert.deepEqual([...new Set(calls.map((call) => call.targetId))].sort(), ["claude", "codex"],
    "the probe asks the launcher about the Claude and Codex default targets only");
  await nextTurn();
  assert.deepEqual(manager.createOptions.at(-1), { workspace: "/srv/box" },
    "the bounded cycle wraps to Pi; the named profile is never a choice");
  const plainFrame = plain(harness.writer.frames.at(-1)?.frame);
  assert.doesNotMatch(plainFrame, /review-box/);

  // A forged local create naming the profile is refused at the host's NEW gate:
  // no create, no default target, no other backend, and no Pi fallback.
  const before = manager.createOptions.length;
  assert.ok(dispatch !== undefined);
  dispatch({ type: "create", requestId: 9001, workspace: "/srv/forged", backend: "codex", nativeCliTarget: "external:review-box" });
  await nextTurn();
  await nextTurn();
  assert.equal(manager.createOptions.length, before, "the forged NEW request never reaches the manager");
  assert.ok(calls.every((call) => call.targetId !== "external:review-box"), "and never reaches the launcher");
});
