/**
 * Focused tests for the InstanceManager's host-side Pi copy routing (#933).
 *
 * Evidence scope: children are synthetic PTYs whose output is an ordinary string,
 * and a copy is one standard OSC 52 sequence the child emitted into that output.
 * These cases prove that the host parses the sequence on the row's OWN terminal
 * surface, attributes the copy to the row's last accepted input, applies the
 * live-record / registration / stop / lifecycle / native-tuple fence at delivery
 * time, and delivers to exactly one recipient — and that no copy, payload, or
 * escape-sequence text ever reaches a frame or a view. They make no claim about
 * the real broker's socket authentication, a real terminal's OSC 52 permission, or
 * any physical clipboard — none of those is touched here.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  InstanceManager,
  type CreateInstanceOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusBootstrap,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type InstanceStatusUpdate,
  type PtyFactory,
  type StatusRegistrar,
} from "../src/session-host/instances";
import { NativeAgentRegistry, ProfileRegistry } from "../src/session-host/profiles";
import type { NativeClipboardEvent } from "../src/session-host/native-clipboard";
import type { SessionHostNativeSession } from "../src/session-host/protocol";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";

const ESC = "\x1b";
const BEL = "\x07";

function makeTestRoot(label: string): string {
  return realpathSync(mkdtempSync(join(process.cwd(), `.prg-native-clipboard-${label}-`)));
}

/** One standard OSC 52 clipboard copy, exactly as a hosted Pi child writes it. */
function osc52(encoded: string, selection = "c"): string {
  return `${ESC}]52;${selection};${encoded}${BEL}`;
}

function encodedText(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

type CopyEvent = Extract<NativeClipboardEvent, { kind: "copy" }>;

function copyEvent(text: string, sessionId: string, sessionEpoch: number): CopyEvent {
  return { kind: "copy", encoded: encodedText(text), sessionId, sessionEpoch };
}

type Route = (instanceId: string, event: NativeClipboardEvent) => void;

function settle(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Wait for an asynchronous fact without asserting on a race. */
async function untilTrue(read: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (read()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await sleep(10);
  }
}

class FakePty implements InstancePty {
  static #nextPid = 910_000;
  readonly pid: number;
  cols: number;
  rows: number;
  /** The exact descriptor this child was launched with, for env assertions. */
  readonly spawnDescriptor: InstanceSpawnDescriptor;
  readonly killSignals: string[] = [];
  readonly writes: (string | Buffer)[] = [];
  /** Production stop paths signal the child; this fake can model a stubborn one. */
  exitsOnKill = true;
  #exited = false;
  readonly #dataListeners: ((data: string) => void)[] = [];
  readonly #exitListeners: ((event: { exitCode: number; signal?: number }) => void)[] = [];
  readonly #errorListeners: ((error: Error) => void)[] = [];

  constructor(descriptor: InstanceSpawnDescriptor) {
    this.pid = FakePty.#nextPid += 1;
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
    this.spawnDescriptor = descriptor;
  }

  onData(listener: (data: string) => void): { dispose(): void } {
    this.#dataListeners.push(listener);
    return {
      dispose: () => {
        const index = this.#dataListeners.indexOf(listener);
        if (index >= 0) this.#dataListeners.splice(index, 1);
      },
    };
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exitListeners.push(listener);
    return {
      dispose: () => {
        const index = this.#exitListeners.indexOf(listener);
        if (index >= 0) this.#exitListeners.splice(index, 1);
      },
    };
  }

  on(_eventName: "error", listener: (error: Error) => void): unknown {
    this.#errorListeners.push(listener);
    return this;
  }

  removeListener(_eventName: "error", listener: (error: Error) => void): unknown {
    const index = this.#errorListeners.indexOf(listener);
    if (index >= 0) this.#errorListeners.splice(index, 1);
    return this;
  }

  write(data: string | Buffer): void { this.writes.push(data); }
  resize(cols: number, rows: number): void { this.cols = cols; this.rows = rows; }

  kill(signal?: string): void {
    this.killSignals.push(signal ?? "SIGTERM");
    if (this.exitsOnKill) this.emitExit(0);
  }

  pause(): void {}
  resume(): void {}

  emitData(data: string): void {
    for (const listener of [...this.#dataListeners]) listener(data);
  }

  emitExit(exitCode = 0): void {
    if (this.#exited) return;
    this.#exited = true;
    for (const listener of [...this.#exitListeners]) listener({ exitCode, signal: 0 });
  }
}

interface RegistrarRow {
  readonly instanceId: string;
  readonly bootstrap: InstanceStatusBootstrap;
  readonly handlers: InstanceStatusHandlers;
  released: boolean;
}

class FakeRegistrar implements StatusRegistrar {
  readonly rows: RegistrarRow[] = [];
  generation = randomUUID();

  register(instanceId: string, handlers: InstanceStatusHandlers): InstanceStatusRegistration {
    const bootstrap: InstanceStatusBootstrap = {
      version: 1,
      socketPath: `/synthetic/${instanceId}.sock`,
      // Production tokens are 32 random bytes in hex.
      token: randomBytes(32).toString("hex"),
      instanceId,
      generation: this.generation,
    };
    const row: RegistrarRow = { instanceId, bootstrap, handlers, released: false };
    this.rows.push(row);
    return { bootstrap, release: () => { row.released = true; } };
  }

  rowFor(instanceId: string): RegistrarRow {
    const row = this.rows.find((candidate) => candidate.instanceId === instanceId);
    assert.ok(row, `registrar has no row for ${instanceId}`);
    return row;
  }
}

interface Harness {
  root: string;
  workspace: string;
  registrar: FakeRegistrar;
  spawned: FakePty[];
  routes: { instanceId: string; event: NativeClipboardEvent }[];
  manager: InstanceManager;
  close(): Promise<void>;
}

function makeHarness(label: string, options: { route?: Route; nativeSetup?: boolean } = {}): Harness {
  const root = makeTestRoot(label);
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src", "session-host"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// inert fixture\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "reporter.js"), "// inert fixture\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "bootstrap-preload.js"), "// inert fixture\n", "utf8");
  for (const skill of [
    "pi-review-gate-orchestrator",
    "pi-review-gate-execution",
    "pi-review-gate-research",
    "pi-review-gate-completion",
  ]) {
    const dir = join(packageRoot, "skills", skill);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `${skill}/SKILL.md\n`, "utf8");
  }
  const references = join(packageRoot, "skills", "pi-review-gate-orchestrator", "references");
  mkdirSync(references, { recursive: true });
  writeFileSync(join(references, "recovery.md"), "recovery\n", "utf8");
  const piExecutable = join(root, "bin", "mock-pi");
  mkdirSync(join(piExecutable, ".."), { recursive: true });
  writeFileSync(piExecutable, "#!/usr/bin/env node\n\"use strict\";\n", "utf8");
  chmodSync(piExecutable, 0o755);
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });

  const registrar = new FakeRegistrar();
  const spawned: FakePty[] = [];
  const ptyFactory: PtyFactory = (descriptor) => {
    const pty = new FakePty(descriptor);
    spawned.push(pty);
    return pty;
  };
  const routes: { instanceId: string; event: NativeClipboardEvent }[] = [];
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root };
  delete env.PI_REVIEW_GATE_RUNTIME_ROLE;
  delete env.PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG;
  if (options.nativeSetup === true) {
    // Native setup resolves the caller-owned native agent directories from this env.
    const agentDir = join(root, "native-agent");
    const sessionDir = join(agentDir, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    env.PI_CODING_AGENT_DIR = agentDir;
    env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
  }
  const manager = new InstanceManager({
    packageRoot,
    piExecutable,
    statusRegistrar: registrar,
    nativeSetup: options.nativeSetup === true,
    profileRegistry: options.nativeSetup === true
      ? new NativeAgentRegistry({ env })
      : new ProfileRegistry({ stateRoot: join(root, "state") }),
    args: [],
    env,
    ptyFactory,
    ...(options.route === undefined ? {} : { onNativeClipboard: options.route }),
  });
  return {
    root,
    workspace,
    registrar,
    spawned,
    routes,
    manager,
    async close() {
      await disposeInstanceManager(manager);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

interface Row {
  readonly id: string;
  readonly pty: FakePty;
  readonly bootstrap: InstanceStatusBootstrap;
}

async function createRow(harness: Harness, sessionId: string | null, epoch = 1): Promise<Row> {
  const id = await harness.manager.create({ workspace: harness.workspace } satisfies CreateInstanceOptions);
  const pty = harness.spawned.at(-1);
  assert.ok(pty, "creating a row spawns its owned child");
  const row = harness.registrar.rowFor(id);
  if (sessionId !== null) {
    row.handlers.onStatus(statusWith(sessionId, epoch));
  }
  await settle();
  return { id, pty, bootstrap: row.bootstrap };
}

function statusWith(sessionId: string, epoch: number): InstanceStatusUpdate {
  const nativeSession: SessionHostNativeSession = { sessionId, epoch, name: `Conversation ${sessionId}` };
  return { busy: false, pendingInput: false, inputSurface: true, activity: [], nativeSession };
}

/**
 * Emit one OSC 52 copy from this row's own child output, then let the surface parse
 * it. The row's last accepted input is the whole recipient decision, so a copy is
 * always preceded by the input that caused it.
 */
async function sendCopy(harness: Harness, row: Row, text: string): Promise<void> {
  row.pty.emitData(osc52(encodedText(text)));
  await harness.manager.surface(row.id)?.flush();
  await settle();
}

function rendered(harness: Harness, id: string): string {
  return harness.manager.surface(id)?.frame().lines.join("\n") ?? "";
}

test("a hosted Pi copy routes once to its exact live row and never reaches frame text", async () => {
  const harness = makeHarness("route", { route: (instanceId, event) => harness.routes.push({ instanceId, event }) });
  try {
    const row = await createRow(harness, "conversation-alpha");
    // The host accepted owner input on this row, so the row's own owner route is the
    // only recipient a copy from this row can have.
    harness.manager.write(row.id, "ls\r");
    const text = "selected\ttext\nsecond line — ünïcödé";
    await sendCopy(harness, row, text);
    assert.deepEqual(harness.routes, [{
      instanceId: row.id,
      event: copyEvent(text, "conversation-alpha", 1),
    }], "the copy reaches the existing host route with the row's current tuple");
    const frame = rendered(harness, row.id);
    assert.ok(!frame.includes("selected"), "the copied text never becomes frame text");
    assert.ok(!frame.includes("]52;"), "the OSC 52 sequence never becomes frame text");
    // The bytes the host wrote are exactly the caller's: no framing, no capsule.
    assert.deepEqual(row.pty.writes, ["ls\r"], "owner input reaches the child raw");
  } finally {
    await harness.close();
  }
});

test("a copy with no accepted input routes nothing and never falls back to anyone", async () => {
  const harness = makeHarness("no-origin", { route: (instanceId, event) => harness.routes.push({ instanceId, event }) });
  try {
    const row = await createRow(harness, "conversation-alpha");
    await sendCopy(harness, row, "copied without any input");
    assert.equal(harness.routes.length, 0,
      "a copy this host never caused has no recipient, and no owner fallback is invented");
    assert.equal(harness.manager.list().find((view) => view.id === row.id)?.lifecycle, "alive",
      "an unroutable copy never disturbs the row");
    // The later input does establish the route, and only the later copy follows it.
    harness.manager.write(row.id, "a");
    await sendCopy(harness, row, "copied after input");
    assert.equal(harness.routes.length, 1, "exactly the copy with a known origin delivered");
    const delivered = harness.routes[0]!.event;
    assert.equal(delivered.kind, "copy", "only a copy event is ever delivered");
    assert.equal(Buffer.from(delivered.encoded, "base64").toString("utf8"), "copied after input");
  } finally {
    await harness.close();
  }
});

test("a copy is attributed to the conversation the reporter currently reports", async () => {
  const harness = makeHarness("moving-tuple", { route: (instanceId, event) => harness.routes.push({ instanceId, event }) });
  try {
    const row = await createRow(harness, "conversation-alpha");
    harness.manager.write(row.id, "a");
    // The tuple the host publishes is the reporter's, never a child claim: the copy
    // names whatever the row is actually in at delivery time.
    harness.registrar.rowFor(row.id).handlers.onStatus(statusWith("conversation-beta", 2));
    await settle();
    await sendCopy(harness, row, "attributed to the current tuple");
    assert.deepEqual(harness.routes, [{
      instanceId: row.id,
      event: copyEvent("attributed to the current tuple", "conversation-beta", 2),
    }], "the delivered event names the conversation the row is actually in");
  } finally {
    await harness.close();
  }
});

test("a row with no observed native conversation routes nothing", async () => {
  const harness = makeHarness("no-tuple", { route: (instanceId, event) => harness.routes.push({ instanceId, event }) });
  try {
    const row = await createRow(harness, null);
    harness.manager.write(row.id, "a");
    await sendCopy(harness, row, "before the first status");
    assert.equal(harness.routes.length, 0,
      "with no reported conversation there is no session to attribute the copy to");
    assert.equal(harness.manager.list().find((view) => view.id === row.id)?.lifecycle, "alive");
  } finally {
    await harness.close();
  }
});

test("an exited child, a closed row, shutdown, and dispose all stop routing", async () => {
  const harness = makeHarness("lifecycle", { route: (instanceId, event) => harness.routes.push({ instanceId, event }) });
  try {
    const row = await createRow(harness, "conversation-alpha");
    harness.manager.write(row.id, "a");
    await sendCopy(harness, row, "while alive");
    assert.equal(harness.routes.length, 1, "routing works while the owned child is alive");

    row.pty.emitExit(0);
    await settle();
    await sendCopy(harness, row, "after exit");
    assert.equal(harness.routes.length, 1, "an exited owned process routes nothing");

    assert.equal(harness.manager.closeExited(row.id), true);
    row.pty.emitData(osc52(encodedText("after close")));
    await settle();
    assert.equal(harness.routes.length, 1, "a closed row's late child output routes nothing");

    const next = await createRow(harness, "conversation-beta");
    harness.manager.write(next.id, "a");
    await sendCopy(harness, next, "beta");
    assert.equal(harness.routes.length, 2, "the live row still routes before shutdown");
    await harness.manager.shutdown();
    await sendCopy(harness, next, "beta after shutdown");
    assert.equal(harness.routes.length, 2, "a stopping manager routes nothing");
    await disposeInstanceManager(harness.manager);
    next.pty.emitData(osc52(encodedText("beta after dispose")));
    await settle();
    assert.equal(harness.routes.length, 2, "a disposed manager routes nothing");
    rmSync(harness.root, { recursive: true, force: true });
  } catch (error) {
    rmSync(harness.root, { recursive: true, force: true });
    throw error;
  }
});

test("a row whose stop admission is closed routes nothing", async () => {
  const harness = makeHarness("stop-admission", { route: (instanceId, event) => harness.routes.push({ instanceId, event }) });
  try {
    const row = await createRow(harness, "conversation-alpha");
    harness.manager.write(row.id, "a");
    row.pty.exitsOnKill = false;
    const stopping = harness.manager.stop(row.id, { confirmed: true });
    await sendCopy(harness, row, "while stopping");
    assert.equal(harness.routes.length, 0, "closed stop admission routes nothing");
    // The stop's own signal arrives on its own schedule; wait for it rather than
    // asserting on a race, then let the child answer it.
    await untilTrue(() => row.pty.killSignals.length > 0, "the owned stop path engaged this child");
    row.pty.exitsOnKill = true;
    row.pty.emitExit(0);
    const stopResult = await stopping;
    assert.notEqual(stopResult.status, "unavailable", "the confirmed stop was accepted for this live row");
    await harness.close();
  } catch (error) {
    rmSync(harness.root, { recursive: true, force: true });
    throw error;
  }
});

test("without a host route the copy stays swallowed and the row is unaffected", async () => {
  const harness = makeHarness("no-route");
  try {
    const row = await createRow(harness, "conversation-alpha");
    harness.manager.write(row.id, "a");
    row.pty.emitData("visible output\n");
    await sendCopy(harness, row, "ignored");
    assert.equal(harness.routes.length, 0, "harness.routes stays empty");
    const view = harness.manager.list().find((candidate) => candidate.id === row.id);
    assert.equal(view?.lifecycle, "alive", "the row keeps running");
    const frame = rendered(harness, row.id);
    assert.ok(frame.includes("visible output"), "ordinary parsing is unchanged");
    assert.ok(!frame.includes("ignored"), "the copied text never renders");
    // Query replies still return only to this row's own child.
    row.pty.emitData(`${ESC}[?u`);
    await harness.manager.surface(row.id)?.flush();
    assert.ok(
      row.pty.writes.some((write) => String(write).includes("[?0u")),
      "the surface's query reply still goes back to its own child",
    );
    assert.ok(!rendered(harness, row.id).includes("?u"), "the reply never renders");
  } finally {
    await harness.close();
  }
});

test("a throwing host route is contained and the row keeps parsing", async () => {
  const harness = makeHarness("throwing-route", {
    route: () => {
      throw new Error("synthetic host clipboard failure");
    },
  });
  try {
    const row = await createRow(harness, "conversation-alpha");
    harness.manager.write(row.id, "a");
    await sendCopy(harness, row, "boom");
    row.pty.emitData("still parsing\n");
    await harness.manager.surface(row.id)?.flush();
    assert.ok(rendered(harness, row.id).includes("still parsing"), "parsing survives the host failure");
    assert.equal(harness.manager.list().find((view) => view.id === row.id)?.lifecycle, "alive");
    assert.deepEqual(row.pty.writes.filter((write) => String(write).includes("boom")), [],
      "a failed route never becomes child input");
  } finally {
    await harness.close();
  }
});

test("a malformed, oversized, or non-clipboard OSC 52 is refused whole and routes nothing", async () => {
  const harness = makeHarness("malformed", { route: (instanceId, event) => harness.routes.push({ instanceId, event }) });
  try {
    const row = await createRow(harness, "conversation-alpha");
    harness.manager.write(row.id, "a");
    const refusals: string[] = [
      // A clipboard query: this host never answers one.
      `${ESC}]52;c;?${BEL}`,
      // Not canonical base64.
      `${ESC}]52;c;not_base64!!${BEL}`,
      // Valid base64 that is not UTF-8 text.
      `${ESC}]52;c;/8A=${BEL}`,
      // An empty payload.
      `${ESC}]52;c;${BEL}`,
      // Above the closed text bound: refused whole, never truncated.
      osc52("A".repeat(200_000)),
      // A second selection field is not one standard copy request.
      `${ESC}]52;c;c;${encodedText("two fields")}${BEL}`,
    ];
    for (const sequence of refusals) {
      row.pty.emitData(sequence);
      await harness.manager.surface(row.id)?.flush();
      await settle();
    }
    assert.equal(harness.routes.length, 0, "no malformed OSC 52 becomes a delivered copy");
    assert.equal(harness.manager.list().find((view) => view.id === row.id)?.lifecycle, "alive");
    row.pty.emitData("still parsing\n");
    await harness.manager.surface(row.id)?.flush();
    assert.ok(rendered(harness, row.id).includes("still parsing"), "the parser keeps working afterwards");
  } finally {
    await harness.close();
  }
});

test("a stray in-child capsule is swallowed and never becomes a copy", async () => {
  const harness = makeHarness("stray-capsule", { route: (instanceId, event) => harness.routes.push({ instanceId, event }) });
  try {
    const row = await createRow(harness, "conversation-alpha");
    harness.manager.write(row.id, "a");
    // The child-side bridge is gone. If any older component ever emitted its capsule
    // anyway, the host must simply parse it as output: no receiver, no route, no
    // rendering, and no effect on the row.
    row.pty.emitData(`${ESC}]777;prg-native-copy-v1;alpha;1;${encodedText("legacy capsule")}$$${BEL}`);
    row.pty.emitData(`${ESC}]777;prg-native-clipboard-origin;alpha;2;${encodedText("capsule copy")};{"kind":"local"};3$$${BEL}`);
    await harness.manager.surface(row.id)?.flush();
    await settle();
    assert.equal(harness.routes.length, 0, "a capsule is not a copy source any more");
    const frame = rendered(harness, row.id);
    assert.ok(!frame.includes("legacy capsule") && !frame.includes("capsule copy"),
      "a stray capsule never becomes frame text");
    assert.equal(harness.manager.list().find((view) => view.id === row.id)?.lifecycle, "alive");
  } finally {
    await harness.close();
  }
});

test("one row's copy never routes through a sibling row's receiver", async () => {
  const harness = makeHarness("sibling", { route: (instanceId, event) => harness.routes.push({ instanceId, event }) });
  try {
    const first = await createRow(harness, "conversation-one");
    const second = await createRow(harness, "conversation-two");
    harness.manager.write(second.id, "a");
    await sendCopy(harness, first, "copied in the row that never received input");
    assert.equal(harness.routes.length, 0,
      "a copy from a row with no accepted input never borrows a sibling's origin");
    harness.manager.write(first.id, "a");
    await sendCopy(harness, first, "copied in the first row");
    assert.deepEqual(harness.routes, [{
      instanceId: first.id,
      event: copyEvent("copied in the first row", "conversation-one", 1),
    }], "the copy is addressed to the row whose own child emitted it");
    await sendCopy(harness, second, "copied in the second row");
    assert.equal(harness.routes.length, 2);
    assert.equal(harness.routes[1]!.instanceId, second.id, "the sibling keeps its own delivery");
  } finally {
    await harness.close();
  }
});

test("a native-setup launch always supplies the static OSC 52 capture flag", async () => {
  const harness = makeHarness("capture-env", { nativeSetup: true });
  try {
    const id = await harness.manager.create({ workspace: harness.workspace } satisfies CreateInstanceOptions);
    const descriptor = harness.spawned.at(-1)?.spawnDescriptor;
    assert.ok(descriptor, "the native-setup row spawned its child");
    assert.equal(descriptor.env.PI_CLIPBOARD_OSC52, "1",
      "the launched Pi is told to emit its copy as OSC 52 for the host to capture");
    assert.equal(Object.hasOwn(harness.registrar.rowFor(id).bootstrap, "inputOriginFraming"), false,
      "a Pi row asks for no input framing in its bootstrap");
  } finally {
    await harness.close();
  }
});
