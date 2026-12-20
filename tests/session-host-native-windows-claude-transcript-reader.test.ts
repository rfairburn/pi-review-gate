/**
 * #911 Windows slice: the exact native-handle transcript reader behind
 * `readClaudeConversationContinuation` on native Windows.
 *
 * Portable cases (every platform) pin the lexical preflight, the rendered
 * helper launch, the closed-record classifier, the window framing, and the
 * Node-side deadline/cleanup through injected spawn seams; they run no
 * PowerShell.
 *
 * Native cases (`skip` off Windows) run the real trusted System32 Windows
 * PowerShell 5.1 helper against synthetic transcripts this test creates in
 * its own canonical temporary directory: no provider, account, credential,
 * or real Claude transcript is involved. They prove: a canonical direct path
 * admits the exact bounded continuation; a real junction ancestor, a hard-link
 * alias, a file identity mismatch, a numeric identity, a non-canonical or
 * invalid lexical path, and an unavailable proof all refuse; and every helper
 * has exited and released its handles once the read resolves.
 */

import assert from "node:assert/strict";
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test, { afterEach } from "node:test";

import {
  proveClaudeTranscriptWindowsIdentity,
  readClaudeConversationContinuation,
  type ClaudeConversationContinuationQuery,
} from "../src/session-host/native-claude-continuation";
import {
  buildWindowsClaudePowerShellHelperEnvironment,
  resolveWindowsClaudePowerShell,
} from "../src/session-host/native-windows-claude-host-composition";
import {
  WINDOWS_CLAUDE_TRANSCRIPT_MAX_WINDOW_BYTES,
  WINDOWS_CLAUDE_TRANSCRIPT_READER_BOOT_MAGIC,
  WINDOWS_CLAUDE_TRANSCRIPT_READER_REFUSED_EXIT,
  buildWindowsClaudeTranscriptReaderLaunch,
  classifyWindowsClaudeTranscriptReaderExit,
  createWindowsClaudeTranscriptReader,
  windowsClaudeTranscriptAncestors,
  windowsClaudeTranscriptRecords,
  type WindowsClaudeTranscriptReader,
  type WindowsClaudeTranscriptReaderSpawn,
  type WindowsClaudeTranscriptRequest,
} from "../src/session-host/native-windows-claude-transcript-reader";

const NATIVE = process.platform === "win32";
const NOT_WINDOWS = process.platform !== "win32";

const ORIGINAL = "0b9d6f1e-2c4a-4e8b-9f3d-7a1c5e2b8d40";
const FORK = "5e7a3c91-8d2f-4b6e-a1c0-3f9e8d7c6b52";
const OTHER_FORK = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const LAUNCH = NOW - 60_000;
const AT = "2026-12-03T11:59:30.250Z";
const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NONCE = "0123456789abcdef0123456789abcdef";
const FILE = `C:\\Users\\u\\.claude\\projects\\p\\${ORIGINAL}.jsonl`;
const IDENTITY = Object.freeze({ volumeSerial: "18446744073709551615", fileId: "00112233445566778899aabbccddeeff", creationTime: "133000000000000000" });
const OTHER_FILE_ID = "ffeeddccbbaa99887766554433221100";

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const continuedIn = (overrides: Record<string, unknown> = {}): string =>
  line({ type: "continued-in", timestamp: AT, sessionId: ORIGINAL, continuedInSessionId: FORK, ...overrides });
const ORDINARY = line({ type: "user", sessionId: ORIGINAL, timestamp: "2026-12-03T11:58:00.000Z", message: { role: "user", content: "hi" } })
  + line({ type: "assistant", sessionId: ORIGINAL, timestamp: "2026-12-03T11:58:05.000Z", message: { role: "assistant", content: "hello" } });

function query(transcriptPath: string, overrides: Partial<ClaudeConversationContinuationQuery> = {}): ClaudeConversationContinuationQuery {
  return { transcriptPath, fromSessionId: ORIGINAL, toSessionId: FORK, notBeforeMs: LAUNCH, nowMs: NOW, ...overrides };
}

/* ------------------------------------------------------------------ portable */

test("the lexical preflight admits only a strict ordinary uppercase drive-absolute path", () => {
  assert.deepEqual(windowsClaudeTranscriptAncestors(FILE), [
    "C:\\", "C:\\Users", "C:\\Users\\u", "C:\\Users\\u\\.claude", "C:\\Users\\u\\.claude\\projects", "C:\\Users\\u\\.claude\\projects\\p",
  ]);
  const refused: unknown[] = [
    42,
    undefined,
    `c:\\Users\\${ORIGINAL}.jsonl`,
    `C:/Users/${ORIGINAL}.jsonl`,
    `C:\\Users/${ORIGINAL}.jsonl`,
    `\\\\server\\share\\${ORIGINAL}.jsonl`,
    `\\\\?\\C:\\Users\\${ORIGINAL}.jsonl`,
    `\\\\.\\C:\\Users\\${ORIGINAL}.jsonl`,
    `C:\\Users\\${ORIGINAL}.jsonl:stream`,
    `C:\\Users\\${ORIGINAL}.jsonl::$DATA`,
    `C:\\Users.\\${ORIGINAL}.jsonl`,
    `C:\\Users \\${ORIGINAL}.jsonl`,
    `C:\\Users\\..\\${ORIGINAL}.jsonl`,
    `C:\\Users\\.\\${ORIGINAL}.jsonl`,
    `C:\\Users\\\\${ORIGINAL}.jsonl`,
    `C:\\NUL\\${ORIGINAL}.jsonl`,
    `C:\\con.txt\\${ORIGINAL}.jsonl`,
    `C:\\COM1\\${ORIGINAL}.jsonl`,
    `C:\\Users\\a*b\\${ORIGINAL}.jsonl`,
    `C:\\Users\\a\u0001b\\${ORIGINAL}.jsonl`,
    `C:\\Users\\\uD800\\${ORIGINAL}.jsonl`,
    `C:\\${ORIGINAL}.jsonl`,
    `C:\\`,
    `C:\\${"a".repeat(1000)}\\${ORIGINAL}.jsonl`,
    `C:\\Users\\${ORIGINAL}.jsonl\\`,
  ];
  for (const candidate of refused) assert.equal(windowsClaudeTranscriptAncestors(candidate), null, JSON.stringify(candidate));
});

test("the helper launch is a fixed SHA-pinned bootstrap with one private ASCII source frame", () => {
  const request: WindowsClaudeTranscriptRequest = { path: FILE, mode: "read", expectIdentity: IDENTITY };
  const launch = buildWindowsClaudeTranscriptReaderLaunch({ powershellPath: PS, request, budgetMs: 5_000, nonce: NONCE });
  assert.equal(launch.file, PS);
  assert.deepEqual(launch.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.ok(launch.commandLineLength <= 8_192);
  const bootstrap = Buffer.from(launch.args[4]!, "base64").toString("utf16le");
  assert.ok(bootstrap.includes(launch.sourceSha256));
  assert.ok(bootstrap.includes(`-ne ${launch.source.length}`));
  assert.match(launch.source, /^[\t\n\r -~]+$/u);
  const header = launch.startupFrame.subarray(0, 18).toString("ascii");
  assert.equal(header, `${WINDOWS_CLAUDE_TRANSCRIPT_READER_BOOT_MAGIC}${String(launch.source.length).padStart(8, "0")}\n`);
  assert.equal(launch.startupFrame.subarray(18).toString("ascii"), launch.source);
  // The exact path travels only as UTF-16 base64; the identity fence is compiled in.
  assert.ok(!launch.source.includes(ORIGINAL));
  assert.ok(launch.source.includes(Buffer.from(FILE, "utf16le").toString("base64")));
  assert.ok(launch.source.includes(`$ExpF='${IDENTITY.fileId}'`));
  // The leaf is shared for reading only: no writer can hold it or open it while it is proved and read.
  assert.ok(launch.source.includes("$LeafH=$K::CreateFileW((TrW $Leaf),0x100081,1,"));
  assert.ok(launch.source.includes("-cnotin @('NTFS','ReFS')"));
  // Only the one leaf is ever opened for data; ancestors are opened with backup semantics and no follow.
  assert.equal(launch.source.match(/CreateFileW\(/gu)?.length, 2);
  assert.ok(launch.source.includes("0x02200000"));
  assert.ok(launch.source.includes("0x00200000"));
  assert.doesNotMatch(launch.source, /Add-Type|Out-File|Set-Content|Write-Host|Start-Process|Invoke-Expression|DeleteFile|MoveFile|WriteFile/u);
  for (const bad of [
    { powershellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
    { nonce: "XYZ" },
    { budgetMs: 0 },
    { request: { path: `c:\\Users\\${ORIGINAL}.jsonl`, mode: "read" } },
    { request: { path: FILE, mode: "write" } },
    { request: { path: FILE, mode: "read", maxWindowBytes: WINDOWS_CLAUDE_TRANSCRIPT_MAX_WINDOW_BYTES + 1 } },
    { request: { path: FILE, mode: "read", expectIdentity: { ...IDENTITY, fileId: "00112233445566778899AABBCCDDEEFF" } } },
    { request: { path: FILE, mode: "read", expectIdentity: { ...IDENTITY, volumeSerial: 1 } } },
    { request: { path: FILE, mode: "read", expectIdentity: { ...IDENTITY, fileId: "0".repeat(32) } } },
    { request: { path: FILE, mode: "read", expectIdentity: { ...IDENTITY, volumeSerial: "18446744073709551616" } } },
  ]) {
    assert.throws(() => buildWindowsClaudeTranscriptReaderLaunch({
      powershellPath: PS, request, budgetMs: 5_000, nonce: NONCE, ...bad,
    } as Parameters<typeof buildWindowsClaudeTranscriptReaderLaunch>[0]), JSON.stringify(bad));
  }
});

function okRecord(data: Buffer, overrides: { size?: number; start?: number; bound?: string; nonce?: string; id?: string } = {}): Buffer {
  const size = overrides.size ?? data.length;
  const id = overrides.id ?? `V=${IDENTITY.volumeSerial} F=${IDENTITY.fileId} B=${IDENTITY.creationTime}`;
  return Buffer.from(`PRG-WTR1 ${overrides.nonce ?? NONCE} OK ${id} S=${size} START=${overrides.start ?? 0} BOUND=${overrides.bound ?? "1"} DATA=${data.toString("base64")}\n`, "ascii");
}

test("only the exact nonce-bound record with exit 0 and a coherent window classifies", () => {
  const data = Buffer.from(ORDINARY + continuedIn());
  const read: WindowsClaudeTranscriptRequest = { path: FILE, mode: "read" };
  const exit = (stdout: Buffer, more: Partial<Parameters<typeof classifyWindowsClaudeTranscriptReaderExit>[0]> = {}) =>
    classifyWindowsClaudeTranscriptReaderExit({ stdout, code: 0, signal: null, nonce: NONCE, request: read, ...more });
  const good = exit(okRecord(data));
  assert.ok(good !== null && good.mode === "read");
  assert.deepEqual(good.window.identity, IDENTITY);
  assert.equal(good.window.bytes.equals(data), true);
  assert.equal(exit(okRecord(data), { request: { ...read, expectIdentity: IDENTITY } })?.mode, "read");

  assert.equal(exit(okRecord(data), { code: 1 }), null);
  assert.equal(exit(okRecord(data), { code: WINDOWS_CLAUDE_TRANSCRIPT_READER_REFUSED_EXIT }), null);
  assert.equal(exit(okRecord(data), { signal: "SIGTERM" }), null);
  assert.equal(exit(okRecord(data, { nonce: "f".repeat(32) })), null);
  assert.equal(exit(Buffer.concat([okRecord(data), Buffer.from("more\n")])), null);
  assert.equal(exit(okRecord(data).subarray(0, -1)), null);
  assert.equal(exit(okRecord(data, { size: data.length + 1 })), null);
  assert.equal(exit(okRecord(data, { bound: "0" })), null);
  assert.equal(exit(okRecord(data, { id: `V=1 F=${OTHER_FILE_ID} B=3` }), { request: { ...read, expectIdentity: IDENTITY } }), null);
  assert.equal(exit(okRecord(data, { id: `V=18446744073709551616 F=${OTHER_FILE_ID} B=3` })), null);
  assert.equal(exit(Buffer.from(`PRG-WTR1 ${NONCE} REFUSED leaf-name\n`), { code: WINDOWS_CLAUDE_TRANSCRIPT_READER_REFUSED_EXIT }), null);
  assert.equal(exit(Buffer.from(`PRG-WTR1 ${NONCE} ID V=1 F=${OTHER_FILE_ID} B=3\n`)), null, "an identity record never answers a read");
  assert.equal(exit(Buffer.from(`PRG-WTR1 ${NONCE} OK V=1 F=${OTHER_FILE_ID} B=3 S=4 START=0 BOUND=1 DATA=QUJD=\n`)), null, "non-canonical base64");

  // A window cut by the bound must start exactly at size - max.
  const small: WindowsClaudeTranscriptRequest = { path: FILE, mode: "read", maxWindowBytes: 8 };
  const tail = data.subarray(data.length - 8);
  assert.equal(exit(okRecord(tail, { size: data.length, start: data.length - 8, bound: "0" }), { request: small })?.mode, "read");
  assert.equal(exit(okRecord(tail, { size: data.length, start: data.length - 9, bound: "0" }), { request: small }), null);

  const identity = classifyWindowsClaudeTranscriptReaderExit({
    stdout: Buffer.from(`PRG-WTR1 ${NONCE} ID V=${IDENTITY.volumeSerial} F=${IDENTITY.fileId} B=${IDENTITY.creationTime}\n`),
    code: 0, signal: null, nonce: NONCE, request: { path: FILE, mode: "identity" },
  });
  assert.deepEqual(identity, { mode: "identity", identity: IDENTITY });
});

test("window framing keeps the existing boundary, partial, and fatal-decoding rules", () => {
  const window = (text: string | Buffer, boundaryAtWindowStart: boolean) => ({
    identity: IDENTITY, fileSize: 0, windowStart: 0, boundaryAtWindowStart, bytes: Buffer.from(text),
  });
  assert.deepEqual(windowsClaudeTranscriptRecords(window("a\nb\n", true)), ["a", "b"]);
  assert.deepEqual(windowsClaudeTranscriptRecords(window("cut\nb\n", false)), ["b"]);
  assert.deepEqual(windowsClaudeTranscriptRecords(window("", true)), []);
  assert.equal(windowsClaudeTranscriptRecords(window("a\nb", true)), null);
  assert.equal(windowsClaudeTranscriptRecords(window("no separator", false)), null);
  assert.equal(windowsClaudeTranscriptRecords(window(Buffer.from([0x7b, 0xff, 0x7d, 0x0a]), true)), null);
});

type FakeChild = ChildProcess & { readonly killed: boolean };

function fakeChild(onKill: (child: FakeChild) => void = () => undefined): FakeChild {
  const emitter = new EventEmitter() as FakeChild;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let killed = false;
  Object.assign(emitter, { stdin, stdout, stderr, kill: () => { killed = true; onKill(emitter); return true; } });
  Object.defineProperty(emitter, "killed", { get: () => killed });
  return emitter;
}

test("the Node side kills the exact helper at the hard deadline and returns no evidence", async () => {
  const spawned: Array<{ file: string; options: SpawnOptions; child: FakeChild }> = [];
  const spawn: WindowsClaudeTranscriptReaderSpawn = (file, _args, options) => {
    const child = fakeChild((self) => setImmediate(() => { self.emit("exit", null, "SIGTERM"); self.emit("close", null, "SIGTERM"); }));
    setImmediate(() => child.emit("spawn"));
    spawned.push({ file, options, child });
    return child;
  };
  const reader = createWindowsClaudeTranscriptReader({ powershellPath: PS, helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    spawn, nonce: () => NONCE, timeoutMs: 50, cleanupMs: 500 });
  assert.equal(await reader.read({ path: FILE, mode: "read" }), null);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.file, PS);
  assert.deepEqual(spawned[0]!.options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(spawned[0]!.options.shell, false);
  assert.equal(spawned[0]!.options.detached, false);
  assert.deepEqual(spawned[0]!.options.env, { SystemRoot: "C:\\Windows" });
  assert.equal(spawned[0]!.child.killed, true);

  // A record arriving with a good exit still needs `close` before the deadline.
  const late: WindowsClaudeTranscriptReaderSpawn = () => {
    const child = fakeChild((self) => setImmediate(() => self.emit("close", null, "SIGTERM")));
    setImmediate(() => { child.emit("spawn"); (child.stdout as PassThrough).write(okRecord(Buffer.from(continuedIn()))); });
    return child;
  };
  const lateReader = createWindowsClaudeTranscriptReader({ powershellPath: PS, helperEnvironment: () => ({}), spawn: late,
    nonce: () => NONCE, timeoutMs: 50, cleanupMs: 500 });
  assert.equal(await lateReader.read({ path: FILE, mode: "read" }), null);
});

test("a valid close observed after the absolute deadline is refused even before the kill timer runs", async () => {
  const valid = okRecord(Buffer.from(ORDINARY + continuedIn()));
  const closingSpawn = (beforeClose = (): void => undefined): WindowsClaudeTranscriptReaderSpawn => () => {
    const child = fakeChild();
    setImmediate(() => {
      child.emit("spawn");
      (child.stdout as PassThrough).end(valid);
      (child.stdout as PassThrough).resume();
      setImmediate(() => {
        assert.equal(child.killed, false, "the kill timer must not decide this case");
        assert.equal(child.stdout!.readableEnded, true);
        beforeClose();
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
    });
    return child;
  };
  // The clock reads 0 when the deadline is fixed and the 10 s kill timer is armed with its
  // full budget, then jumps past the deadline only immediately before `close` (a delayed
  // event loop): only the close-time deadline check can refuse this valid exit.
  let late = false;
  const lateClock = (): number => (late ? 10_001 : 0);
  const lateReader = createWindowsClaudeTranscriptReader({ powershellPath: PS, helperEnvironment: () => ({}),
    spawn: closingSpawn(() => { late = true; }), nonce: () => NONCE, timeoutMs: 10_000, now: lateClock });
  assert.equal(await lateReader.read({ path: FILE, mode: "read" }), null);
  // Control: the same exit observed in time is accepted, so the refusal above is the deadline's.
  const onTime = createWindowsClaudeTranscriptReader({ powershellPath: PS, helperEnvironment: () => ({}),
    spawn: closingSpawn(), nonce: () => NONCE, timeoutMs: 10_000, now: () => 0 });
  assert.equal((await onTime.read({ path: FILE, mode: "read" }))?.mode, "read");
});

test("an over-cap stdout is abandoned and an unavailable environment or path spawns nothing", async () => {
  let spawns = 0;
  const flood: WindowsClaudeTranscriptReaderSpawn = () => {
    spawns += 1;
    const child = fakeChild((self) => setImmediate(() => { self.emit("exit", null, "SIGTERM"); self.emit("close", null, "SIGTERM"); }));
    setImmediate(() => { child.emit("spawn"); (child.stdout as PassThrough).write(Buffer.alloc(1600 * 1024, 0x41)); });
    return child;
  };
  const reader = createWindowsClaudeTranscriptReader({ powershellPath: PS, helperEnvironment: () => ({}), spawn: flood,
    nonce: () => NONCE, timeoutMs: 5_000, cleanupMs: 500 });
  assert.equal(await reader.read({ path: FILE, mode: "read" }), null);
  assert.equal(spawns, 1);

  const noEnv = createWindowsClaudeTranscriptReader({ powershellPath: PS, helperEnvironment: () => undefined, spawn: flood });
  assert.equal(await noEnv.read({ path: FILE, mode: "read" }), null);
  assert.equal(await reader.read({ path: `C:/x/${ORIGINAL}.jsonl`, mode: "read" }), null);
  assert.equal(spawns, 1);
  assert.throws(() => createWindowsClaudeTranscriptReader({ powershellPath: "C:\\pwsh.exe", helperEnvironment: () => ({}) }));
});

test("off Windows the Windows identity fence and proof are refused, the POSIX path unchanged", { skip: NATIVE }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "prg-wtr-posix-"));
  try {
    const file = path.join(dir, `${ORIGINAL}.jsonl`);
    await fs.writeFile(file, ORDINARY + continuedIn());
    let reads = 0;
    const windowsReader: WindowsClaudeTranscriptReader = { read: async () => { reads += 1; return null; } };
    assert.equal(await readClaudeConversationContinuation(query(file), { windowsReader }), true);
    assert.equal(await readClaudeConversationContinuation(query(file, { expectWindowsIdentity: IDENTITY }), { windowsReader }), false);
    assert.equal(await proveClaudeTranscriptWindowsIdentity({ transcriptPath: file, fromSessionId: ORIGINAL }, { windowsReader }), undefined);
    assert.equal(reads, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------- native */

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0).reverse()) await fs.rm(dir, { recursive: true, force: true });
});

/** A fresh canonical (long-name, handle-reported) temporary directory. */
async function canonicalDir(): Promise<string> {
  const base = realpathSync.native(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(base, "prg-wtr-"));
  dirs.push(dir);
  return realpathSync.native(dir);
}

async function transcriptIn(dir: string, contents: string | Buffer, name = `${ORIGINAL}.jsonl`): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, contents);
  return file;
}

/**
 * The real host reader, wrapped so every spawned helper is observed: after a
 * read resolves its exact child must have exited.
 */
function observedHostReader(): { reader: WindowsClaudeTranscriptReader; children: ChildProcess[] } {
  const powershellPath = resolveWindowsClaudePowerShell();
  assert.ok(powershellPath !== undefined, "trusted System32 Windows PowerShell 5.1 is required on native Windows");
  const children: ChildProcess[] = [];
  const reader = createWindowsClaudeTranscriptReader({
    powershellPath,
    helperEnvironment: () => buildWindowsClaudePowerShellHelperEnvironment(process.env, process.env.USERPROFILE),
    spawn: (file, args, options) => {
      const child = nodeSpawn(file, [...args], options);
      children.push(child);
      return child;
    },
  });
  return { reader, children };
}

function assertSettled(children: readonly ChildProcess[], expected: number): void {
  assert.equal(children.length, expected, "one helper per read");
  for (const child of children) assert.ok(child.exitCode !== null || child.signalCode !== null, "every helper exited before its read resolved");
}

const NATIVE_TIMEOUT = { skip: NOT_WINDOWS, timeout: 180_000 } as const;

test("native: a canonical direct transcript admits the exact bounded continuation through the proved handle", NATIVE_TIMEOUT, async () => {
  const { reader, children } = observedHostReader();
  const dir = await canonicalDir();
  const file = await transcriptIn(dir, ORDINARY + continuedIn());
  assert.notEqual(windowsClaudeTranscriptAncestors(file), null, `canonical fixture path: ${file}`);

  assert.equal(await readClaudeConversationContinuation(query(file), { windowsReader: reader }), true);
  assert.equal(await readClaudeConversationContinuation(query(file, { toSessionId: OTHER_FORK }), { windowsReader: reader }), false);

  // Binding-time identity from a held handle, then the same fence at read time.
  const identity = await proveClaudeTranscriptWindowsIdentity({ transcriptPath: file, fromSessionId: ORIGINAL }, { windowsReader: reader });
  assert.ok(identity !== undefined);
  assert.match(identity.volumeSerial, /^[0-9]+$/u);
  assert.match(identity.fileId, /^[0-9a-f]{32}$/u);
  assert.match(identity.creationTime, /^[0-9]+$/u);
  assert.equal(await readClaudeConversationContinuation(query(file, { expectWindowsIdentity: identity }), { windowsReader: reader }), true);

  // A coherent append keeps the identity and the newest continuation still decides.
  await fs.appendFile(file, line({ type: "assistant", sessionId: ORIGINAL, text: "after" }));
  assert.equal(await readClaudeConversationContinuation(query(file, { expectWindowsIdentity: identity }), { windowsReader: reader }), true);
  await fs.appendFile(file, "{\"type\":\"continued-in\"");
  assert.equal(await readClaudeConversationContinuation(query(file, { expectWindowsIdentity: identity }), { windowsReader: reader }), false, "trailing partial");
  assertSettled(children, 6);

  // Every handle was released: the transcript and its directory can be renamed at once.
  await fs.rename(file, `${file}.moved`);
  await fs.rename(dir, `${dir}-moved`);
  dirs.push(`${dir}-moved`);
});

test("native: the bounded window reads its boundary evidence through the same handle", NATIVE_TIMEOUT, async () => {
  const { reader, children } = observedHostReader();
  const filler = line({ type: "assistant", text: "x".repeat(1000) });
  const repeats = Math.ceil((WINDOWS_CLAUDE_TRANSCRIPT_MAX_WINDOW_BYTES + 4096) / filler.length);
  const inside = await transcriptIn(await canonicalDir(), filler.repeat(repeats) + continuedIn());
  assert.equal(await readClaudeConversationContinuation(query(inside), { windowsReader: reader }), true);
  const outside = await transcriptIn(await canonicalDir(), continuedIn() + filler.repeat(repeats));
  assert.equal(await readClaudeConversationContinuation(query(outside), { windowsReader: reader }), false);
  const invalid = await transcriptIn(await canonicalDir(), Buffer.concat([
    Buffer.from(ORDINARY + continuedIn()), Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d, 0x0a]),
  ]));
  assert.equal(await readClaudeConversationContinuation(query(invalid), { windowsReader: reader }), false);

  // The continuation begins EXACTLY at fileSize - maxWindowBytes: kept only because the
  // byte before the window, read through the same handle, is a newline.
  const match = continuedIn();
  const padBase = line({ type: "assistant", text: "" }).length;
  const pad = line({ type: "assistant", text: "y".repeat(WINDOWS_CLAUDE_TRANSCRIPT_MAX_WINDOW_BYTES - match.length - padBase) });
  assert.equal(match.length + pad.length, WINDOWS_CLAUDE_TRANSCRIPT_MAX_WINDOW_BYTES);
  const atStart = await transcriptIn(await canonicalDir(), filler + match + pad);
  assert.equal(await readClaudeConversationContinuation(query(atStart), { windowsReader: reader }), true);
  // Same window bytes, but the byte before them is not a separator: the cut first record is dropped.
  const cut = await transcriptIn(await canonicalDir(), filler.slice(0, -1) + "x" + match + pad);
  assert.equal(await readClaudeConversationContinuation(query(cut), { windowsReader: reader }), false);
  assertSettled(children, 5);
});

test("native: an open writer refuses, and the proved handle admits no writer while it reads", NATIVE_TIMEOUT, async () => {
  const { reader, children } = observedHostReader();
  const file = await transcriptIn(await canonicalDir(), ORDINARY + continuedIn());
  // Overlapping write access: an append handle and a read/write handle held across the read.
  for (const flags of ["a", "r+"]) {
    const writer = await fs.open(file, flags);
    try {
      assert.equal(await readClaudeConversationContinuation(query(file), { windowsReader: reader }), false, flags);
      assert.equal(await proveClaudeTranscriptWindowsIdentity({ transcriptPath: file, fromSessionId: ORIGINAL }, { windowsReader: reader }), undefined, flags);
    } finally {
      await writer.close();
    }
  }
  // With the writer gone the same file is admitted again.
  assert.equal(await readClaudeConversationContinuation(query(file), { windowsReader: reader }), true);
  assertSettled(children, 5);
});

test("native: a real junction ancestor refuses without authority", NATIVE_TIMEOUT, async () => {
  const { reader, children } = observedHostReader();
  const realDir = await canonicalDir();
  await transcriptIn(realDir, ORDINARY + continuedIn());
  const outer = await canonicalDir();
  const junction = path.join(outer, "junction");
  await fs.symlink(realDir, junction, "junction");
  const through = path.join(junction, `${ORIGINAL}.jsonl`);
  assert.notEqual(windowsClaudeTranscriptAncestors(through), null, "lexically ordinary: only the handle proof can refuse it");
  assert.equal(await readClaudeConversationContinuation(query(through), { windowsReader: reader }), false);
  assert.equal(await proveClaudeTranscriptWindowsIdentity({ transcriptPath: through, fromSessionId: ORIGINAL }, { windowsReader: reader }), undefined);
  assertSettled(children, 2);
  await fs.unlink(junction);
});

test("native: a file identity mismatch or a hard-link alias refuses", NATIVE_TIMEOUT, async () => {
  const { reader, children } = observedHostReader();
  const dir = await canonicalDir();
  const file = await transcriptIn(dir, ORDINARY + continuedIn());
  const pinned = await proveClaudeTranscriptWindowsIdentity({ transcriptPath: file, fromSessionId: ORIGINAL }, { windowsReader: reader });
  assert.ok(pinned !== undefined);
  // Same path, replaced by a different file with the same bytes.
  await fs.rm(file);
  await transcriptIn(dir, ORDINARY + continuedIn());
  assert.equal(await readClaudeConversationContinuation(query(file, { expectWindowsIdentity: pinned }), { windowsReader: reader }), false);
  assert.equal(await readClaudeConversationContinuation(query(file, { expectWindowsIdentity: { ...pinned, fileId: OTHER_FILE_ID } }), { windowsReader: reader }), false);
  // Node's dev/ino is never coerced into the handle identity on Windows.
  const stats = await fs.stat(file, { bigint: true });
  assert.equal(await readClaudeConversationContinuation(query(file, { expectIdentity: { dev: stats.dev, ino: stats.ino } }), { windowsReader: reader }), false);
  // A second name for the same file is an alias, not the exact transcript.
  const aliasDir = await canonicalDir();
  const alias = path.join(aliasDir, `${ORIGINAL}.jsonl`);
  await fs.link(file, alias);
  assert.equal(await readClaudeConversationContinuation(query(alias), { windowsReader: reader }), false);
  assert.equal(await readClaudeConversationContinuation(query(file), { windowsReader: reader }), false);
  assertSettled(children, 5);
});

test("native: an invalid lexical or non-canonical path refuses", NATIVE_TIMEOUT, async () => {
  const { reader, children } = observedHostReader();
  const dir = await canonicalDir();
  const file = await transcriptIn(dir, ORDINARY + continuedIn());
  // Lexically refused: no helper starts.
  for (const variant of [file.replace(/\\/gu, "/"), `\\\\?\\${file}`, `${file[0]!.toLowerCase()}${file.slice(1)}`,
    `${dir}\\.\\${ORIGINAL}.jsonl`, `${dir}\\\\${ORIGINAL}.jsonl`]) {
    assert.equal(await readClaudeConversationContinuation(query(variant), { windowsReader: reader }), false, variant);
  }
  assertSettled(children, 0);
  // Lexically ordinary but not what the handle reports: a case variant of an ancestor.
  const base = path.basename(dir);
  const swapped = base === base.toUpperCase() ? base.toLowerCase() : base.toUpperCase();
  const caseVariant = path.join(path.dirname(dir), swapped, `${ORIGINAL}.jsonl`);
  assert.notEqual(windowsClaudeTranscriptAncestors(caseVariant), null);
  assert.equal(await readClaudeConversationContinuation(query(caseVariant), { windowsReader: reader }), false);
  // The reader itself never accepts a substitute leaf name either (the case-insensitive open succeeds).
  assert.equal(await reader.read({ path: file.replace(/\.jsonl$/u, ".JSONL"), mode: "read" }), null);
  // A directory at the exact name is not an ordinary file.
  const asDir = path.join(await canonicalDir(), `${ORIGINAL}.jsonl`);
  await fs.mkdir(asDir);
  assert.equal(await readClaudeConversationContinuation(query(asDir), { windowsReader: reader }), false);
  assertSettled(children, 3);
});

test("native: an unavailable proof refuses without authority", NATIVE_TIMEOUT, async () => {
  const file = await transcriptIn(await canonicalDir(), ORDINARY + continuedIn());
  const powershellPath = resolveWindowsClaudePowerShell();
  assert.ok(powershellPath !== undefined);
  let spawns = 0;
  const noEnvironment = createWindowsClaudeTranscriptReader({ powershellPath, helperEnvironment: () => undefined,
    spawn: () => { spawns += 1; throw new Error("must not spawn"); } });
  assert.equal(await readClaudeConversationContinuation(query(file), { windowsReader: noEnvironment }), false);
  assert.equal(spawns, 0);
  // A helper that cannot finish inside its deadline is killed and gives no evidence.
  const { children } = observedHostReader();
  const tooShort = createWindowsClaudeTranscriptReader({
    powershellPath,
    helperEnvironment: () => buildWindowsClaudePowerShellHelperEnvironment(process.env, process.env.USERPROFILE),
    timeoutMs: 1,
    spawn: (spawnFile, args, options) => {
      const child = nodeSpawn(spawnFile, [...args], options);
      children.push(child);
      return child;
    },
  });
  assert.equal(await readClaudeConversationContinuation(query(file), { windowsReader: tooShort }), false);
  assertSettled(children, 1);
});
