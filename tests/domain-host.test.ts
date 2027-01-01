/**
 * The physical terminal's owner on its own (#796): which device call each
 * lifecycle step makes, in which order, and what it refuses. The devices are
 * in-memory fakes that write one shared log, so no TTY, PTY, or process exists.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import test from "node:test";

import type { ComposedHostFrame } from "../src/session-host/compositor";
import { createOuterTerminal, type OuterTerminalDevices } from "../src/session-host/outer-terminal";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/** Lets every already-settled await in the owner continue. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const FRAME = {} as ComposedHostFrame;

/** Device steps a case can gate, fail, or hook. Names match the log entries. */
type Step = "observer.create" | "terminal.create" | "writer.create" | "writer.start" | "writer.close"
  | "terminal.start" | "terminal.drain" | "terminal.stop" | "terminal.write" | "observer.dispose" | "modes.release";

function createRig() {
  const log: string[] = [];
  const hooks = new Map<Step, () => void>();
  const gates = new Map<Step, Promise<void>>();
  const step = (name: Step, label: string = name): void => {
    log.push(label);
    hooks.get(name)?.();
  };

  const terminal = {
    columns: 100 as number,
    rows: 30 as number,
    kittyProtocolActive: false,
    modifyOtherKeysActive: false,
    onInput: undefined as ((data: string) => void) | undefined,
    onResize: undefined as (() => void) | undefined,
    start(onInput: (data: string) => void, onResize: () => void): void {
      this.onInput = onInput;
      this.onResize = onResize;
      step("terminal.start");
    },
    stop: (): void => step("terminal.stop"),
    drainInput: async (): Promise<void> => {
      step("terminal.drain");
      await gates.get("terminal.drain");
    },
    write: (data: string): void => step("terminal.write", `write:${JSON.stringify(data)}`),
  };

  class FakeWriter {
    pending = false;
    flushed = true;
    readonly refreshes: (() => void)[] = [];
    constructor(readonly id: number, readonly graphics: boolean | undefined, readonly onError: () => void) {}
    start(): void { step("writer.start", `writer${this.id}.start`); }
    submit(_frame: ComposedHostFrame, cols: number, rows: number): void { log.push(`writer${this.id}.submit:${cols}x${rows}`); }
    hasPendingFrame(): boolean { return this.pending; }
    requestFrameRefresh(refresh: () => void): void { this.refreshes.push(refresh); }
    invalidate(): void { log.push(`writer${this.id}.invalidate`); }
    async close(): Promise<boolean> {
      step("writer.close", `writer${this.id}.close`);
      await gates.get("writer.close");
      return this.flushed;
    }
  }
  const writers: FakeWriter[] = [];

  const observer = {
    flags: 0,
    fed: [] as string[],
    report: undefined as ((flags: number) => void) | undefined,
    wait: async (): Promise<number> => observer.flags,
    feed: (data: string | Buffer): void => { observer.fed.push(data.toString()); },
    dispose: (): void => step("observer.dispose"),
  };

  const stdin = new EventEmitter() as EventEmitter & { readableEnded?: boolean };
  const stdout = new Writable({ write: (_chunk, _encoding, done) => done() });
  const devices: OuterTerminalDevices = {
    stdin,
    stdout,
    createTerminal: () => { step("terminal.create"); return terminal; },
    createObserver: (options) => {
      step("observer.create");
      observer.report = options.onChange;
      return observer;
    },
    createWriter: (_output, options) => {
      step("writer.create");
      const writer = new FakeWriter(writers.length + 1, options.graphicsEnabled, () => options.onError?.(new Error("sink")));
      writers.push(writer);
      return writer;
    },
  };

  const host = {
    stopping: false,
    stops: [] as boolean[],
    inputs: [] as string[],
    resizes: 0,
    modesReleased: true,
  };
  const outer = createOuterTerminal({
    devices,
    stopping: () => host.stopping,
    // The same latch-then-abort order as the host's own shutdown request.
    requestStop: (failed) => {
      host.stopping = true;
      host.stops.push(failed);
      outer.abortEditor();
    },
    input: (data) => { host.inputs.push(data); },
    resized: () => { host.resizes += 1; },
    keyboardChanged: () => { log.push("keyboard"); },
    releaseModes: (policy) => {
      step("modes.release", `modes.release:${policy}`);
      return host.modesReleased;
    },
    handoff: {
      beginning: () => { log.push("handoff.beginning"); },
      framesForgotten: () => { log.push("handoff.framesForgotten"); },
      resumed: () => { log.push("handoff.resumed"); },
      ended: () => { log.push(`handoff.ended:editing=${outer.facts().editing}`); },
    },
  });

  return {
    log, hooks, gates, terminal, writers, observer, stdin, stdout, host, outer,
    /** Runs the whole startup and forgets what it logged. */
    started() {
      outer.open();
      outer.prepare({ graphics: true });
      assert.equal(outer.start(), true);
      log.length = 0;
      return this;
    },
    fail(name: Step): void {
      hooks.set(name, () => { throw new Error(`synthetic ${name}`); });
    },
  };
}

const RESTORED = ["modes.release:attempt-all", "observer.dispose", "terminal.drain", "terminal.stop", "writer1.close"];

// --- Startup. ---

test("startup creates, prepares, and starts each device once, in order", () => {
  const { log, outer, writers } = createRig();
  assert.deepEqual(outer.facts(), { opened: false, started: false, editing: false });
  assert.deepEqual(outer.size(), { cols: 80, rows: 24 }, "nothing is opened, so there is no real size");

  outer.open();
  assert.deepEqual(outer.size(), { cols: 100, rows: 30 });
  assert.equal(outer.acceptsFrames(), false, "no writer yet");
  outer.prepare({ graphics: true });
  assert.equal(outer.acceptsFrames(), true);
  assert.equal(outer.isLive(), false, "a prepared terminal is not started");
  assert.equal(outer.start(), true);

  assert.equal(outer.isLive(), true);
  assert.equal(writers[0]?.graphics, true);
  assert.deepEqual(log,
    ["observer.create", "terminal.create", "writer.create", "writer1.start", "terminal.start"]);
});

test("a startup step out of order, repeated, or after close touches no device", async () => {
  const { log, outer } = createRig();
  const outOfOrder = /startup is out of order/;
  assert.throws(() => outer.prepare({ graphics: false }), outOfOrder);
  assert.throws(() => outer.start(), outOfOrder);
  await assert.rejects(outer.settleKeyboard(), /not open/);
  outer.open();
  assert.throws(() => outer.open(), outOfOrder);
  assert.throws(() => outer.start(), outOfOrder);
  assert.deepEqual(log, ["observer.create", "terminal.create"]);

  await outer.close();
  log.length = 0;
  assert.throws(() => outer.prepare({ graphics: false }), outOfOrder);
  assert.deepEqual(log, []);
});

test("closing undoes exactly as much as startup reached", async (t) => {
  await t.test("nothing was opened", async () => {
    const rig = createRig();
    assert.equal(await rig.outer.close(), true);
    assert.deepEqual(rig.log, []);
  });
  await t.test("the terminal could not be created", async () => {
    const rig = createRig();
    rig.fail("terminal.create");
    assert.throws(() => rig.outer.open(), /synthetic/);
    assert.equal(rig.outer.facts().opened, false);
    rig.log.length = 0;
    assert.equal(await rig.outer.close(), true);
    assert.deepEqual(rig.log, ["observer.dispose"]);
  });
  await t.test("the writer could not be created", async () => {
    const rig = createRig();
    rig.fail("writer.create");
    rig.outer.open();
    assert.throws(() => rig.outer.prepare({ graphics: false }), /synthetic/);
    rig.log.length = 0;
    assert.equal(await rig.outer.close(), true);
    assert.deepEqual(rig.log, ["observer.dispose"]);
  });
  await t.test("a stop arrived while the writer started", async () => {
    const rig = createRig();
    rig.hooks.set("writer.start", () => { rig.host.stopping = true; });
    rig.outer.open();
    rig.outer.prepare({ graphics: false });
    assert.equal(rig.outer.start(), false);
    rig.log.length = 0;
    assert.equal(await rig.outer.close(), true);
    assert.deepEqual(rig.log, ["observer.dispose", "writer1.close"], "an untouched terminal is not stopped");
    assert.equal(rig.stdin.listenerCount("data"), 0);
  });
  await t.test("the terminal failed halfway through its start", async () => {
    const rig = createRig();
    rig.fail("terminal.start");
    rig.outer.open();
    rig.outer.prepare({ graphics: false });
    assert.throws(() => rig.outer.start(), /synthetic/);
    assert.equal(rig.outer.isLive(), false);
    rig.log.length = 0;
    assert.equal(await rig.outer.close(), true);
    assert.deepEqual(rig.log, ["observer.dispose", "terminal.drain", "terminal.stop", "writer1.close"],
      "the modes were never enabled, but the terminal may have been changed");
  });
});

// --- Streams and keyboard. ---

test("the stream watch outlives the terminal and reports an end and an error differently", async () => {
  const { host, outer, stdin, stdout } = createRig();
  outer.watchStreams();
  assert.equal(outer.inputEnded(), false);
  stdin.readableEnded = true;
  assert.equal(outer.inputEnded(), true);
  await outer.close();
  stdin.emit("end");
  stdout.emit("error", new Error("synthetic"));
  assert.deepEqual(host.stops, [false, true]);

  assert.equal(outer.unwatchStreams(), true);
  assert.equal(stdin.listenerCount("end") + stdout.listenerCount("error"), 0);
});

test("a failed stream removal is reported and does not keep the other listener", () => {
  const { outer, stdin, stdout } = createRig();
  outer.watchStreams();
  stdin.removeListener = () => { throw new Error("synthetic"); };
  assert.equal(outer.unwatchStreams(), false);
  assert.equal(stdout.listenerCount("error"), 0);
});

test("keyboard flags count only while the terminal really uses the Kitty protocol", async () => {
  const { log, observer, outer, terminal } = createRig().started();
  observer.report?.(31);
  assert.deepEqual(log, ["keyboard"]);
  assert.equal(outer.keyboardFlags(), 0);
  terminal.kittyProtocolActive = true;
  assert.equal(outer.keyboardFlags(), 7, "only the flags sessions know about");
  observer.flags = 9;
  await outer.settleKeyboard();
  assert.equal(outer.keyboardFlags(), 1);
});

// --- Output. ---

test("a control sequence is refused, written, or reported as failed", () => {
  const rig = createRig();
  rig.outer.open();
  rig.outer.prepare({ graphics: false });
  assert.equal(rig.outer.write("x"), "refused");
  assert.equal(rig.outer.start(), true);
  rig.log.length = 0;
  assert.equal(rig.outer.copy("aGk="), "written");
  rig.outer.ring();
  assert.deepEqual(rig.log, [`write:${JSON.stringify("\x1b]52;c;aGk=\x07")}`, `write:${JSON.stringify("\x07")}`]);
  rig.fail("terminal.write");
  assert.equal(rig.outer.write("x"), "failed");
  assert.doesNotThrow(() => rig.outer.ring());
  assert.deepEqual(rig.host.stops, [], "what a failed write means is the caller's decision");
});

test("a frame needs a writer and keeps the size it was composed for", () => {
  const { log, outer, terminal } = createRig();
  outer.open();
  assert.throws(() => outer.submit(FRAME, outer.size(), () => {}), /no frame writer/);
  outer.prepare({ graphics: false });
  log.length = 0;
  const size = outer.beginFrame();
  terminal.columns = 40;
  outer.submit(FRAME, size, () => {});
  terminal.columns = Number.NaN;
  terminal.rows = 5000;
  assert.deepEqual(outer.size(), { cols: 80, rows: 1000 });
  assert.deepEqual(log, ["writer1.submit:100x30"]);
});

test("content changes share one refresh of a waiting frame until a composition covers them", () => {
  const { outer, writers } = createRig().started();
  const writer = writers[0]!;
  let redraws = 0;
  const redraw = (): void => { redraws += 1; };

  assert.equal(outer.deferToPendingFrame(redraw), false, "nothing is waiting, so the caller redraws now");
  writer.pending = true;
  assert.equal(outer.deferToPendingFrame(redraw), true);
  assert.equal(outer.deferToPendingFrame(redraw), true);
  assert.equal(writer.refreshes.length, 1);
  writer.refreshes[0]!();
  assert.equal(redraws, 1);
  writer.refreshes[0]!();
  assert.equal(redraws, 1, "a served request is over");

  outer.deferToPendingFrame(redraw);
  outer.beginFrame();
  writer.refreshes[1]!();
  assert.equal(redraws, 1, "the composition already drew the change");
});

test("a refresh asked of a retired writer neither covers nor redraws the next one", async () => {
  const { outer, writers } = createRig().started();
  let redraws = 0;
  const redraw = (): void => { redraws += 1; };
  writers[0]!.pending = true;
  outer.deferToPendingFrame(redraw);
  await outer.lendToEditor(async () => undefined);

  writers[1]!.pending = true;
  assert.equal(outer.deferToPendingFrame(redraw), true);
  assert.equal(writers[1]!.refreshes.length, 1);
  writers[0]!.refreshes[0]!();
  assert.equal(redraws, 0);
  writers[1]!.refreshes[0]!();
  assert.equal(redraws, 1);
});

// --- The external editor. ---

test("a handoff settles output, lends the terminal, and comes back with a new writer", async () => {
  const { host, log, observer, outer, stdin, terminal, writers } = createRig().started();
  const result = await outer.lendToEditor(async (signal) => {
    log.push("editor");
    assert.equal(signal.aborted, false);
    assert.deepEqual(outer.facts(), { opened: true, started: false, editing: true });
    assert.equal(outer.acceptsFrames(), false);
    assert.equal(outer.write("x"), "refused");
    terminal.onInput?.("typed in the editor");
    stdin.emit("data", "reply to the editor");
    terminal.onResize?.();
    return "edited";
  });

  assert.equal(result, "edited");
  assert.deepEqual(log, [
    "handoff.beginning", "terminal.drain", "handoff.framesForgotten", "writer1.close",
    "modes.release:stop-on-failure", "terminal.stop", "editor",
    "writer.create", "writer2.start", "terminal.start", "handoff.resumed", "handoff.ended:editing=false",
  ]);
  assert.equal(writers[1]?.graphics, true);
  assert.equal(outer.isLive(), true);
  assert.deepEqual(host.inputs, []);
  assert.deepEqual(observer.fed, []);
  assert.equal(host.resizes, 1, "a reflow counts even while an editor has the terminal");
  terminal.onInput?.("typed");
  stdin.emit("data", Buffer.from("reply"));
  assert.deepEqual(host.inputs, ["typed"]);
  assert.deepEqual(observer.fed, ["reply"]);
});

test("a failing editor still gives the terminal back", async () => {
  const { host, log, outer } = createRig().started();
  await assert.rejects(outer.lendToEditor(async () => { throw new Error("editor failed"); }), /editor failed/);
  assert.deepEqual(log.slice(-3), ["terminal.start", "handoff.resumed", "handoff.ended:editing=false"]);
  assert.equal(outer.isLive(), true);
  assert.deepEqual(host.stops, []);
});

test("a second editor is refused and leaves the running handoff alone", async () => {
  const { log, outer } = createRig().started();
  const unavailable = /external editor handoff is unavailable/;
  const result = await outer.lendToEditor(async () => {
    const before = log.length;
    await assert.rejects(outer.lendToEditor(async () => "second"), unavailable);
    assert.equal(log.length, before);
    assert.equal(outer.facts().editing, true);
    return "first";
  });
  assert.equal(result, "first");
  assert.equal(outer.isLive(), true);
});

test("no editor starts before the terminal does or once the host is stopping", async () => {
  const rig = createRig();
  rig.outer.open();
  rig.outer.prepare({ graphics: false });
  rig.log.length = 0;
  const run = async (): Promise<string> => { rig.log.push("editor"); return "x"; };
  await assert.rejects(rig.outer.lendToEditor(run), /handoff is unavailable/);
  rig.outer.start();
  rig.host.stopping = true;
  rig.log.length = 0;
  await assert.rejects(rig.outer.lendToEditor(run), /handoff is unavailable/);
  assert.deepEqual(rig.log, []);
});

test("a handoff that cannot settle its own side never runs the editor and stops the host", async (t) => {
  const cases: [string, (rig: ReturnType<typeof createRig>) => void, RegExp, string][] = [
    ["the writer did not flush", (rig) => { rig.writers[0]!.flushed = false; }, /could not settle terminal output/, "writer1.close"],
    ["the writer threw", (rig) => rig.fail("writer.close"), /could not settle terminal output/, "writer1.close"],
    ["a reporting mode remains", (rig) => { rig.host.modesReleased = false; }, /terminal handoff failed/, "modes.release:stop-on-failure"],
    ["the terminal did not stop", (rig) => rig.fail("terminal.stop"), /terminal handoff failed/, "terminal.stop"],
  ];
  for (const [name, arrange, message, last] of cases) {
    await t.test(name, async () => {
      const rig = createRig().started();
      arrange(rig);
      await assert.rejects(rig.outer.lendToEditor(async () => { rig.log.push("editor"); return "x"; }), message);
      assert.equal(rig.log.at(-1), last, "nothing is restarted on the way out");
      assert.deepEqual(rig.host.stops, [true]);
      assert.equal(rig.outer.facts().editing, false);
    });
  }
});

test("a terminal that does not come back stops the host", async (t) => {
  await t.test("its start fails", async () => {
    const rig = createRig().started();
    rig.fail("terminal.start");
    assert.equal(await rig.outer.lendToEditor(async () => "edited"), "edited");
    assert.deepEqual(rig.host.stops, [true]);
    assert.equal(rig.outer.isLive(), false);
    assert.equal(rig.log.at(-1), "terminal.start", "neither resumed nor ended is announced");
  });
  await t.test("the new writer's start already stopped the host", async () => {
    const rig = createRig().started();
    rig.hooks.set("writer.start", () => rig.writers[1]!.onError());
    await rig.outer.lendToEditor(async () => "edited");
    assert.equal(rig.log.at(-1), "writer2.start", "the terminal is not started for a stopping host");
    assert.equal(rig.outer.isLive(), false);
  });
});

// --- Shutdown against the editor. ---

test("a stop before the terminal was lent ends the handoff at its next step", async (t) => {
  for (const [gate, last] of [["terminal.drain", "terminal.drain"], ["writer.close", "writer1.close"]] as const) {
    await t.test(`while waiting for ${gate}`, async () => {
      const rig = createRig().started();
      const waiting = deferred<void>();
      rig.gates.set(gate, waiting.promise);
      const handoff = rig.outer.lendToEditor(async () => { rig.log.push("editor"); return "x"; });
      await settle();
      rig.host.stopping = true;
      rig.outer.abortEditor();
      const closed = rig.outer.close();
      await settle();
      assert.equal(rig.log.at(-1), last, "closing waits for the handoff");
      rig.gates.clear();
      waiting.resolve();
      assert.equal(await handoff, undefined);
      assert.equal(await closed, true);
      const restored = gate === "terminal.drain" ? RESTORED : RESTORED.slice(0, -1);
      assert.deepEqual(rig.log.slice(-restored.length), restored,
        "the still-started terminal is restored once, and a retired writer is not closed again");
      assert.equal(rig.log.includes("editor"), false);
    });
  }
});

test("a stop aborts the running editor, drops its result, and never restarts the terminal", async () => {
  const rig = createRig().started();
  const ended = deferred<void>();
  let aborted = false;
  const handoff = rig.outer.lendToEditor(async (signal) => {
    signal.addEventListener("abort", () => { aborted = true; });
    await ended.promise;
    return "too late";
  });
  await settle();
  rig.log.length = 0;
  rig.host.stopping = true;
  rig.outer.abortEditor();
  assert.equal(aborted, true);
  const closed = rig.outer.close();
  await settle();
  assert.deepEqual(rig.log, [], "nothing touches the terminal while the editor may still use it");

  ended.resolve();
  assert.equal(await handoff, undefined);
  assert.equal(await closed, true);
  assert.deepEqual(rig.log, ["observer.dispose", "terminal.drain", "terminal.stop"],
    "no writer exists, and the modes were released before the terminal was lent");
});

test("a synchronous editor abort failure still lets shutdown join the handoff", async (t) => {
  const rig = createRig().started();
  const ended = deferred<void>();
  const task = rig.outer.lendToEditor(async () => {
    await ended.promise;
    return "late";
  });
  await settle();
  rig.host.stopping = true;
  const abort = t.mock.method(AbortController.prototype, "abort", () => {
    throw new Error("scripted synchronous abort failure");
  });
  try {
    assert.doesNotThrow(() => rig.outer.abortEditor());
    assert.equal(abort.mock.callCount(), 1);
  } finally {
    abort.mock.restore();
    const closed = rig.outer.close();
    ended.resolve();
    assert.equal(await task, undefined);
    assert.equal(await closed, true);
  }
});

test("aborting without a running editor does nothing to the next one", async () => {
  const { outer } = createRig().started();
  outer.abortEditor();
  assert.equal(await outer.lendToEditor(async (signal) => String(signal.aborted)), "false");
});

// --- Teardown. ---

test("closing restores the terminal before it closes the writer, and only once", async () => {
  const { log, outer, stdin } = createRig().started();
  const first = outer.close();
  assert.equal(outer.close(), first);
  assert.equal(await first, true);
  assert.deepEqual(log, RESTORED);
  assert.equal(stdin.listenerCount("data"), 0);
  assert.equal(outer.write("x"), "refused");
});

test("one failed teardown step is reported and skips none of the others", async (t) => {
  for (const name of ["observer.dispose", "terminal.drain", "terminal.stop", "writer.close"] as const) {
    await t.test(name, async () => {
      const rig = createRig().started();
      rig.fail(name);
      assert.equal(await rig.outer.close(), false);
      assert.deepEqual(rig.log, RESTORED);
      assert.equal(rig.outer.isLive(), false);
    });
  }
  await t.test("a reporting mode remains", async () => {
    const rig = createRig().started();
    rig.host.modesReleased = false;
    assert.equal(await rig.outer.close(), false);
    assert.deepEqual(rig.log, RESTORED);
  });
  await t.test("the writer could not flush", async () => {
    const rig = createRig().started();
    rig.writers[0]!.flushed = false;
    assert.equal(await rig.outer.close(), false);
    assert.deepEqual(rig.log, RESTORED);
  });
  await t.test("the keyboard listener could not be removed", async () => {
    const rig = createRig().started();
    rig.stdin.removeListener = () => { throw new Error("synthetic"); };
    assert.equal(await rig.outer.close(), false);
    assert.deepEqual(rig.log, RESTORED);
  });
});
