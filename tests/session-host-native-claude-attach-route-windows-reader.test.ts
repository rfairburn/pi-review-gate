/**
 * Portable contract tests for the bounded Windows attach-route reader's
 * supervisor (#911/#912): request validation, the one exact helper launch, the
 * accepted-record rules, and the absolute deadline — including a helper that
 * never reports `close`. Every child here is a fake driven through the
 * reader's spawn seam with `platform: "win32"`, so nothing here proves NTFS,
 * DACL, or handle behavior; the native suite
 * (`session-host-native-claude-attach-route-windows-reader-windows-native`)
 * does that with the real trusted helper.
 */
import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS,
  readNativeClaudeAttachRouteWindowsBounded as read,
  type NativeClaudeAttachWindowsReadOptions,
  type NativeClaudeAttachWindowsReadProbe,
} from "../src/session-host/native-claude-attach-route-windows-reader";

const LAUNCH_ID = "0123456789abcdef0123456789abcdef";
const SEED = `C:\\state\\native-claude-attach-route\\${LAUNCH_ID}.seed.json`;
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const HELPER_ENV: Readonly<Record<string, string>> = Object.freeze({ SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\someone" });
const options: NativeClaudeAttachWindowsReadOptions = { deadlineMs: 1_000, powershellPath: POWERSHELL, helperEnvironment: HELPER_ENV };

/** A fake helper child: real streams, counted `kill`/`unref`, and no automatic `close`. */
interface FakeChild extends EventEmitter {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  kills: number;
  unrefs: number;
  kill(): boolean;
  unref(): void;
}

function fakeChild(onKill?: (child: FakeChild) => void): FakeChild {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kills: 0, unrefs: 0,
  }) as FakeChild;
  child.kill = () => {
    child.kills++;
    onKill?.(child);
    return true;
  };
  child.unref = () => { child.unrefs++; };
  return child;
}

interface Launch {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
  frame: string;
}

/** A spawn seam recording every launch and the startup frame written to the child's stdin. */
function spawner(make: () => FakeChild, afterSpawn?: (child: FakeChild, launch: Launch) => void) {
  const launches: Launch[] = [];
  const children: FakeChild[] = [];
  const probe: NativeClaudeAttachWindowsReadProbe = {
    platform: "win32",
    spawn: (file, args, spawnOptions) => {
      const child = make();
      const launch: Launch = { file, args: [...args], options: spawnOptions, frame: "" };
      launches.push(launch);
      children.push(child);
      child.stdin.on("data", (chunk: Buffer) => { launch.frame += chunk.toString("latin1"); });
      queueMicrotask(() => {
        child.emit("spawn");
        afterSpawn?.(child, launch);
      });
      return child as unknown as ChildProcess;
    },
  };
  return { probe, launches, children };
}

/** Close the fake child as a real one would: stdout at EOF, then `close`. */
function closeWith(child: FakeChild, code: number | null, signal: NodeJS.Signals | null, stdout = ""): void {
  if (stdout.length > 0) child.stdout.write(stdout);
  child.stdout.end();
  child.stdout.resume();
  child.stdout.once("end", () => setImmediate(() => child.emit("close", code, signal)));
}

/** The per-run nonce, recovered from the helper source in the startup frame. */
function nonceOf(launch: Launch): string {
  const match = /\$Nonce='([0-9a-f]{32})'/u.exec(launch.frame);
  assert.ok(match, "the startup frame carries the per-run nonce");
  return match[1]!;
}

test("reader: unsupported platforms and invalid requests never start a helper", async () => {
  const spawn = () => assert.fail("unexpected spawn");
  for (const platform of ["linux", "darwin"] as const) {
    assert.deepEqual(await read(SEED, options, { platform, spawn }), { status: "refused", reason: "unsupported-platform" });
  }
  const probe = { platform: "win32", spawn } as const;
  const invalid = { status: "refused", reason: "invalid-request" };
  for (const path of [
    "", SEED.slice(1), `${SEED}.bak`, `${SEED}\\`, SEED.replace("\\state", ""), SEED.replace("C:", "c:"),
    SEED.replace("native-claude-attach-route", "other-dir"), SEED.replace(LAUNCH_ID, "not-hex"),
    SEED.replace(".seed.json", ".json"), SEED.toUpperCase(), `\\\\server\\share\\state\\native-claude-attach-route\\${LAUNCH_ID}.seed.json`,
    `C:\\state\\..\\native-claude-attach-route\\${LAUNCH_ID}.seed.json`,
  ]) {
    assert.deepEqual(await read(path, options, probe), invalid, path);
  }
  for (const deadlineMs of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS + 1]) {
    assert.deepEqual(await read(SEED, { ...options, deadlineMs }, probe), invalid, String(deadlineMs));
  }
  for (const powershellPath of ["", "powershell.exe", "C:\\Tools\\powershell.exe", "C:\\Program Files\\PowerShell\\7\\pwsh.exe"]) {
    assert.deepEqual(await read(SEED, { ...options, powershellPath }, probe), invalid, powershellPath);
  }
  for (const helperEnvironment of [null, [], { PATH: 1 }] as unknown[]) {
    assert.deepEqual(await read(SEED, { ...options, helperEnvironment } as never, probe), invalid);
  }
  assert.deepEqual(await read(SEED, undefined as never, probe), invalid);
  assert.deepEqual(await read(SEED, { ...options, deadlineMs: 1_000 }, { ...probe, stall: { at: "nowhere" as never, ms: 1 } }), invalid);
});

test("reader: exactly one trusted helper launch, with no path, launch id, or secret in argv", async () => {
  const run = spawner(() => fakeChild(), (child) => setTimeout(() => closeWith(child, 0, null, "not a record\n"), 5));
  assert.deepEqual(await read(SEED, options, run.probe), { status: "refused", reason: "unavailable" });
  assert.equal(run.launches.length, 1);
  const [launch] = run.launches;
  assert.equal(launch!.file, POWERSHELL);
  assert.deepEqual(launch!.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.equal(launch!.args.length, 5);
  for (const arg of launch!.args) {
    assert.equal(arg.includes(LAUNCH_ID) || arg.includes("state"), false, "no path or launch id reaches argv");
  }
  assert.deepEqual(launch!.options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(launch!.options.windowsHide, true);
  assert.equal(launch!.options.detached, false);
  assert.equal(launch!.options.shell, false);
  assert.equal(launch!.options.cwd, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0");
  assert.deepEqual(launch!.options.env, { ...HELPER_ENV }, "exactly the caller's allowlisted environment");
  // The bootstrap admits only FullLanguage and a pinned, framed source.
  const bootstrap = Buffer.from(launch!.args[4]!, "base64").toString("utf16le");
  assert.match(bootstrap, /FullLanguage/u);
  assert.match(bootstrap, /SHA256/u);
  // The framed source on private stdin: paths only as base64 UTF-16LE, every
  // open is OPEN_EXISTING with the open-reparse-point flag, and no write,
  // protection, rename, delete, or directory-listing primitive is declared.
  const frame = launch!.frame;
  assert.match(frame, /^PRG-WAR1 [0-9]{8}\n/u);
  assert.equal(frame.includes(LAUNCH_ID) || frame.includes("native-claude-attach-route"), false, "paths travel encoded");
  assert.ok(frame.includes(Buffer.from(SEED, "utf16le").toString("base64")), "the exact seed path is in the chain");
  const opens = [...frame.matchAll(/CreateFileW\(\(RrW \$want\),(0x[0-9a-f]+),([0-9]+),\$Z,([0-9]+),(0x[0-9a-f]+),\$Z\)/gu)];
  assert.equal(opens.length, 2, "one directory open and one leaf open");
  for (const [, access, share, disposition, flags] of opens) {
    assert.equal(access, "0x120081", "read data, read attributes, read control, synchronize only");
    assert.equal(disposition, "3", "OPEN_EXISTING only");
    assert.ok((Number(flags) & 0x0020_0000) !== 0, "FILE_FLAG_OPEN_REPARSE_POINT on every open");
    assert.equal(Number(share) & 0x4, 0, "no delete sharing");
  }
  for (const forbidden of [
    "WriteFile", "SetSecurityInfo", "SetFileSecurity", "SetAccessControl", "SetOwner", "DeleteFile", "MoveFile", "CreateDirectory",
    "SetFileInformationByHandle", "FindFirstFile", "Get-ChildItem", "Set-Content", "Remove-Item", "Add-Type", "Out-File",
  ]) {
    assert.equal(frame.includes(forbidden), false, forbidden);
  }
  assert.equal(run.children[0]!.unrefs, 0);
});

test("reader: only a nonce-bound record from a clean close is considered, and every other close refuses", async () => {
  const cases: Array<[string, (child: FakeChild, launch: Launch) => void]> = [
    ["wrong nonce", (child) => closeWith(child, 0, null, `PRG-WAR1 ${"f".repeat(32)} OK SID=S-1-5-18 EV= SEED= ROUTE=\n`)],
    ["refusal record", (child, launch) => closeWith(child, 0x5041_5201, null, `PRG-WAR1 ${nonceOf(launch)} REFUSED open\n`)],
    ["empty evidence", (child, launch) => closeWith(child, 0, null, `PRG-WAR1 ${nonceOf(launch)} OK SID=S-1-5-18 EV= SEED= ROUTE=\n`)],
    ["non-zero exit", (child, launch) => closeWith(child, 1, null, `PRG-WAR1 ${nonceOf(launch)} OK SID=S-1-5-18 EV= SEED= ROUTE=\n`)],
    ["signalled", (child) => closeWith(child, null, "SIGTERM")],
    ["trailing output", (child, launch) => closeWith(child, 0, null, `PRG-WAR1 ${nonceOf(launch)} OK SID=S-1-5-18 EV= SEED= ROUTE=\nextra\n`)],
    ["non-ascii", (child, launch) => closeWith(child, 0, null, `PRG-WAR1 ${nonceOf(launch)} OK SID=S-1-5-18 EV=\u00e9 SEED= ROUTE=\n`)],
    ["spawn error", (child) => {
      child.emit("error", new Error("ENOENT"));
      child.emit("close", -4058, null);
    }],
  ];
  for (const [label, behave] of cases) {
    const run = spawner(() => fakeChild(), (child, launch) => setTimeout(() => behave(child, launch), 5));
    assert.deepEqual(await read(SEED, options, run.probe), { status: "refused", reason: "unavailable" }, label);
    assert.equal(run.launches.length, 1, label);
  }
  const throwing: NativeClaudeAttachWindowsReadProbe = { platform: "win32", spawn: () => { throw new Error("spawn failed"); } };
  assert.deepEqual(await read(SEED, options, throwing), { status: "refused", reason: "unavailable" });
  const streamless: NativeClaudeAttachWindowsReadProbe = {
    platform: "win32",
    spawn: () => Object.assign(new EventEmitter(), { stdin: null, stdout: null, stderr: null, kill: () => true }) as unknown as ChildProcess,
  };
  assert.deepEqual(await read(SEED, options, streamless), { status: "refused", reason: "unavailable" });
});

test("reader: an output overrun kills the exact child and is discarded", async () => {
  const run = spawner(() => fakeChild((child) => setImmediate(() => closeWith(child, null, "SIGTERM"))),
    (child) => child.stdout.write(Buffer.alloc(256 * 1024 + 1, 0x41)));
  assert.deepEqual(await read(SEED, options, run.probe), { status: "refused", reason: "unavailable" });
  assert.equal(run.children[0]!.kills, 1);
});

test("reader: a helper that outlives its budget is killed, and a close before the deadline is still a deadline refusal", async () => {
  const run = spawner(() => fakeChild((child) => setTimeout(() => closeWith(child, null, "SIGTERM"), 10)));
  const started = performance.now();
  assert.deepEqual(await read(SEED, { ...options, deadlineMs: 400 }, run.probe), { status: "refused", reason: "deadline" });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 400 + 100, `resolved by the deadline (${Math.round(elapsed)} ms)`);
  const child = run.children[0]!;
  assert.equal(child.kills, 1, "the exact owned child was terminated at budget expiry");
  assert.equal(child.unrefs, 0, "a child that closed in time keeps its normal settlement");
});

test("reader: a helper that never closes cannot retain caller handles after refusal", async () => {
  // This child deliberately never emits `close`, even when killed, so the
  // regression does not depend on how quickly Windows reports an exit.
  const run = spawner(() => fakeChild(), (child) => child.stdout.write("PRG-WAR1 partial"));
  const started = performance.now();
  const result = await read(SEED, { ...options, deadlineMs: 150 }, run.probe);
  const elapsed = performance.now() - started;
  assert.deepEqual(result, { status: "refused", reason: "deadline" }, "never a clean-exit or loaded claim");
  assert.ok(elapsed < 150 + 100, `resolved by the absolute deadline (${Math.round(elapsed)} ms)`);
  const child = run.children[0]!;
  assert.ok(child.kills > 0, "termination of the exact owned child was attempted");
  assert.equal(child.unrefs, 1, "the caller released its process reference exactly once");
  assert.ok(child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed, "every owned pipe was destroyed");
  // A late close or late output after the refusal changes nothing and throws nothing.
  child.emit("close", 0, null);
  assert.equal(run.launches.length, 1);
});
