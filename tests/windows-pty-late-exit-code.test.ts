/** Windows can report a terminal's exit before its exit code; see `onExitWithCode` (#1369). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { resolveTrustedSystemPowerShell } from "../src/session-host/network/peer-state-windows-permissions";
import { closeExitedOwnedConptyReader, type NativePtyExit, type NativePtyHandle, type NativePtyModule } from "./helpers/session-host-native-windows-harness";
import { onExitWithCode } from "./helpers/windows-pty-exit";

/** A stand-in terminal whose exit event and exit code arrive when the test says. */
function fakePty(agent: { exitCode?: unknown } | undefined) {
  let listener: ((event: NativePtyExit) => void) | undefined;
  return {
    _agent: agent,
    onExit(next: (event: NativePtyExit) => void) {
      listener = next;
      return { dispose: () => { listener = undefined; } };
    },
    exit(event: object) { listener?.(event as NativePtyExit); },
  };
}

test("an exit event that has a code, or a terminal with no late code to read, is passed on at once", () => {
  for (const [agent, event] of [[{ exitCode: 9 }, { exitCode: 3 }], [undefined, {}]] as const) {
    const pty = fakePty(agent);
    const seen: object[] = [];
    onExitWithCode(pty, (exit) => seen.push(exit));
    pty.exit(event);
    assert.deepEqual(seen, [event]);
  }
});

test("a late exit code is passed on unchanged, whatever it is", async () => {
  for (const code of [0, 1, null]) {
    const agent: { exitCode?: unknown } = {};
    const pty = fakePty(agent);
    const seen: object[] = [];
    onExitWithCode(pty, (exit) => seen.push(exit));
    pty.exit({ signal: 0 });
    await delay(30);
    assert.deepEqual(seen, [], "nothing is reported while the code is missing");
    agent.exitCode = code;
    await delay(100);
    assert.deepEqual(seen, [{ signal: 0, exitCode: code }]);
  }
});

test("a code that never arrives stays missing, and a disposed listener hears nothing", async () => {
  const seen: NativePtyExit[] = [];
  const silent = fakePty({});
  onExitWithCode(silent, (exit) => seen.push(exit), 40);
  silent.exit({});
  const disposed = fakePty({});
  const subscription = onExitWithCode(disposed, () => assert.fail("a disposed listener was called"), 40);
  disposed.exit({});
  subscription.dispose();
  await delay(200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.exitCode, undefined);
});

test("a real terminal that closes before its process ends still yields the exact exit code", {
  skip: process.platform === "win32" ? false : "only Windows reports the exit and its code separately",
  timeout: 120_000,
}, async (t) => {
  const { spawn } = require("@lydell/node-pty") as NativePtyModule;
  const root = mkdtempSync(join(tmpdir(), "prg-late-exit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const go = join(root, "go");
  for (const code of [0, 3]) {
    const marker = `${go}-${code}`;
    const child = `
      process.on("SIGHUP", () => {});
      setInterval(() => { if (require("fs").existsSync(${JSON.stringify(marker)})) process.exit(${code}); }, 5);
      setTimeout(() => process.exit(99), 60000);
      process.stdout.write("ready");`;
    const pty: NativePtyHandle = spawn(process.execPath, ["-e", child], {
      name: "xterm-256color", cols: 80, rows: 24, cwd: process.cwd(), env: process.env, encoding: "utf8", useConptyDll: true,
    });
    let output = "";
    let raw: NativePtyExit | undefined;
    let exit: NativePtyExit | undefined;
    pty.onData((data) => { output += data; });
    pty.onExit((event) => { raw = event; });
    onExitWithCode(pty, (event) => { exit = event; });
    try {
      await until(() => output.includes("ready"), "the child started");
      process.kill(consoleHostOf(process.pid));
      await until(() => raw !== undefined, "the terminal reported its exit");
      assert.equal(raw!.exitCode, undefined, "the exit was reported before the child ended");
      assert.equal(exit, undefined);
    } finally {
      writeFileSync(marker, "");
    }
    await until(() => exit !== undefined, "the exit code arrived");
    assert.equal(exit!.exitCode, code);
    await closeExitedOwnedConptyReader(pty);
  }
});

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, what);
    await delay(5);
  }
}

/** The one console host this test process started for its terminal. */
function consoleHostOf(parent: number): number {
  const powershell = resolveTrustedSystemPowerShell();
  assert.ok(powershell, "Windows PowerShell is available");
  const ids = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${parent} AND Name='OpenConsole.exe'" | ForEach-Object ProcessId`,
  ], { encoding: "utf8", windowsHide: true }).trim().split(/\s+/);
  assert.equal(ids.length, 1, "exactly one console host belongs to this test");
  const id = Number(ids[0]);
  assert.ok(Number.isInteger(id) && id > 0);
  return id;
}
