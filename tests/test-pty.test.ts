/** The shared terminal helper: what it shows, how its waits end, and that no child outlives it (#1314). */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import test from "node:test";
import { signalOwnedChild, withPty, type PtyOptions, type TestPty } from "./helpers/test-pty";

/** Ends a stray child if cleanup ever regresses. */
const LAST_RESORT = "setTimeout(() => process.exit(99), 120_000);";
const IGNORE_SIGNALS = "process.on('SIGHUP', () => {}); process.on('SIGTERM', () => {});";

/** A Node child with only the variables Node needs to start. */
function child(source: string, extra: { env?: NodeJS.ProcessEnv; limitMs?: number } = {}): PtyOptions {
  return {
    file: process.execPath,
    args: ["-e", `${LAST_RESORT} process.stdin.setRawMode(true); ${source}`],
    cwd: tmpdir(),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...extra.env },
    limitMs: extra.limitMs ?? 60_000,
  };
}

const ready = (pty: TestPty): Promise<void> => pty.waitFor("the child", () => pty.fresh().includes("ready"), 30_000);

function assertGone(pid: number): void {
  assert.ok(pid > 1, `the child reported its pid: ${pid}`);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the exact child is gone");
}

/** A server whose connections each close only when the process holding them ends. */
async function processWitness(t: { after(callback: () => void): void }): Promise<{ hold: string; closed: Promise<unknown>[] }> {
  const closed: Promise<unknown>[] = [];
  const server = createServer((socket: Socket) => {
    // A killed process can reset its connection instead of ending it.
    socket.on("error", () => undefined);
    socket.resume();
    closed.push(new Promise((resolve) => socket.once("close", resolve)));
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { hold: `${LAST_RESORT} ${IGNORE_SIGNALS} require('net').connect(${port}, '127.0.0.1');`, closed };
}

const startHelper = (source: string): string =>
  `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(source)}], { stdio: 'inherit' });`;

test("a child that exits by itself reports its own exit code and gets no signal", { timeout: 90_000 }, async () => {
  let pty!: TestPty;
  await withPty(child("process.stdin.on('data', () => process.exit(7)); process.stdout.write('ready');"), async (opened) => {
    pty = opened;
    await ready(pty);
    await pty.send("q", 0);
    assert.deepEqual(await pty.waitForExit(30_000), { exitCode: 7 });
    await assert.rejects(pty.send("q", 0), /exited before the next input/);
  });
  assertGone(pty.pid);
});

test("a failure right after the spawn still stops the child and is the error reported", { timeout: 90_000 }, async () => {
  let pty!: TestPty;
  await assert.rejects(withPty(child("process.stdout.write('ready');"), (opened) => {
    pty = opened;
    throw new Error("setup failed");
  }), { message: "setup failed" });
  assert.ok(pty.exit, "the child's exit was observed");
  assertGone(pty.pid);
});

test("a timeout stops a child and its helper that both ignore hangup and termination", { timeout: 120_000 }, async (t) => {
  const { hold, closed } = await processWitness(t);
  let pty!: TestPty;
  await assert.rejects(withPty(child(`${hold} ${startHelper(hold)}`), async (opened) => {
    pty = opened;
    await pty.waitFor("both processes", () => closed.length === 2, 30_000);
    await pty.waitFor("text that never comes", () => pty.fresh().includes("never"), 50);
  }), /timed out waiting for text that never comes/);
  assert.ok(pty.exit, "the child's exit was observed");
  if (process.platform !== "win32") assert.equal(pty.exit.signal, 9, "only SIGKILL ends it");
  assertGone(pty.pid);
  await Promise.all(closed);
});

test("a helper left behind by a child that exited is stopped", { timeout: 120_000 }, async (t) => {
  const { hold, closed } = await processWitness(t);
  await withPty(child(`${startHelper(hold)} process.stdin.on('data', () => process.exit(0));`), async (pty) => {
    await pty.waitFor("the helper", () => closed.length === 1, 30_000);
    await pty.send("q", 0);
    // On Windows the console stays open, and the exit unreported, until the helper is gone too.
    if (process.platform !== "win32") assert.deepEqual(await pty.waitForExit(30_000), { exitCode: 0 });
  });
  await Promise.all(closed);
});

test("a child still in the test's own process group is signalled alone", { timeout: 60_000 }, async () => {
  // An ordinary child shares this process's group, as a terminal child does until
  // it has started its own session. Signalling that group would end this test.
  const shared = spawn(process.execPath, ["-e", LAST_RESORT], { stdio: "ignore" });
  try {
    const exited = once(shared, "exit");
    signalOwnedChild(shared.pid!, "SIGTERM");
    await exited;
    assertGone(shared.pid!);
  } finally {
    shared.kill("SIGKILL");
  }
  for (const pid of [0, 1, -1, Number.NaN]) {
    assert.throws(() => signalOwnedChild(pid, "SIGTERM"), /refusing to signal/);
  }
});

test("waits end at their own timeout, at the session limit, and when the child exits", { timeout: 90_000 }, async () => {
  const quitOnInput = "process.stdin.on('data', () => process.exit(0)); process.stdout.write('ready');";
  await withPty(child(quitOnInput), async (pty) => {
    await ready(pty);
    assert.equal(await pty.until(() => false, 20), false, "a condition that never holds");
    await assert.rejects(pty.until(() => { throw new Error("broken check"); }, 30_000), /broken check/);
    await pty.send("q", 0);
    await assert.rejects(pty.waitFor("more output", () => false, 60_000), /the child exited .* before more output/);
  });
  await assert.rejects(withPty(child(quitOnInput, { limitMs: 100 }), async (pty) => {
    assert.equal(await pty.until(() => false, 60_000), false, "the session limit caps a longer wait");
    await pty.settle(1);
  }), /exceeded its 100ms limit/);
});

test("the screen shows what is drawn now, and fresh text only what came after the last input", { timeout: 90_000 }, async () => {
  const draw = (first: string, second: string): string =>
    `process.stdout.write('\\x1b[H\\x1b[K${first}\\x1b[2;1H\\x1b[K${second}');`;
  await withPty(child(`process.stdin.on('data', () => { ${draw("  one", "> two")} }); ${draw("> one", "  two")}`), async (pty) => {
    await pty.waitFor("the first menu", () => pty.screen()[1] === "  two", 30_000);
    assert.equal(pty.screen()[0], "> one");
    await pty.send("j", 0);
    await pty.waitFor("the second menu", () => pty.screen()[1] === "> two", 30_000);
    assert.equal(pty.screen()[0], "  one");
    assert.equal(pty.screen().length, 40);
    assert.ok(!pty.fresh().includes("> one"), pty.fresh());
  });
});

test("the child sees only the environment it was given", { timeout: 90_000 }, async (t) => {
  process.env.PRG_TEST_PTY_CANARY = "leaked";
  t.after(() => { delete process.env.PRG_TEST_PTY_CANARY; });
  const show = "const e = process.env; process.stdout.write([e.PRG_TEST_PTY_CANARY, e.UNSET, e.GIVEN, e.TERM, process.stdout.columns].join('|') + '|ready');";
  await withPty(child(show, { env: { GIVEN: "given", UNSET: undefined } }), async (pty) => {
    await ready(pty);
    assert.equal(pty.screen()[0], "||given|xterm-256color|120|ready");
  });
});
