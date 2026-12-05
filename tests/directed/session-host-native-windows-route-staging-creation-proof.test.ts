/**
 * INERT Windows route staging creation proof
 * (`native-windows-route-staging-creation-proof.ts`).
 *
 * Portable cases (every platform) pin the lexical plan, request refusals
 * before any spawn, the rendered helper's native surface (no delete, no
 * descriptor write, no fallback rename/link), and the Node supervisor's
 * authorization edges against a scripted fake helper: one exact digest per
 * edge, sent only after classification, never after abort, an elapsed
 * deadline, a duplicated or out-of-order record, or unclassifiable evidence.
 *
 * Native cases (`skip` off Windows) run the real trusted System32 Windows
 * PowerShell 5.1 helper against ONE dedicated owned synthetic fixture per
 * case: a fresh private directory created private at creation through the
 * shared state-directory creator beneath a parent the unmodified ancestry
 * policy proves, holding a private fixture root. The payload is a fixed
 * nonsecret byte string. No provider, account, token, route store, launcher,
 * or global setting is involved, and nothing outside the owned directory is
 * modified; the owned directory (including any file the helper conservatively
 * retained) is removed after the case.
 *
 * Directed suite, run by its explicit path rather than the top-level CI glob.
 * Windows focused command (after `npm run build:test`):
 *   node scripts/test-scratch.cjs -- node --test --test-concurrency=1 --test-timeout=600000 dist-test/tests/directed/session-host-native-windows-route-staging-creation-proof.test.js
 */
import assert from "node:assert/strict";
import { execFileSync, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  closeSync, existsSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { proveWindowsNativeMcpAncestry } from "../../src/session-host/native-mcp-relay";
import {
  buildWindowsClaudeCustodySupervisorEnvironment,
  resolveWindowsClaudePowerShell,
} from "../../src/session-host/native-windows-claude-host-composition";
import {
  WINDOWS_ROUTE_STAGING_CREATION_FAIL_BASE,
  WINDOWS_ROUTE_STAGING_CREATION_MAX_BYTES,
  WINDOWS_ROUTE_STAGING_CREATION_MAX_DEADLINE_MS,
  WINDOWS_ROUTE_STAGING_CREATION_REFUSED_EXIT,
  WINDOWS_ROUTE_STAGING_CREATION_SOURCE_TEMPLATE,
  WINDOWS_ROUTE_STAGING_CREATION_STALL_MARKER,
  buildWindowsRouteStagingCreationLaunch,
  planWindowsRouteStagingCreation,
  proveWindowsRouteStagingCreation,
  windowsRouteStagingCreationAuthorization,
  type WindowsRouteStagingCreationOptions,
  type WindowsRouteStagingCreationProbe,
  type WindowsRouteStagingCreationResult,
  type WindowsRouteStagingCreationSpawn,
} from "../../src/session-host/native-windows-route-staging-creation-proof";
import type { PeerStatePermissionPolicy } from "../../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../../src/session-host/network/peer-state-permissions";
import { inspectPeerStateAcl, verifyPrivateAclEvidence } from "../../src/session-host/network/peer-state-windows-permissions";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

const IS_WINDOWS = process.platform === "win32";
const native = { skip: IS_WINDOWS ? false : "native NTFS proof requires a Windows host; a POSIX skip is not Windows evidence" };
/** Fixed, nonsecret fixture payload. */
const FIXED_BYTES = Buffer.from("{\"fixture\":\"prg-route-staging-creation\",\"secret\":false}\n", "ascii");
const LAUNCH_ID = "0123456789abcdef0123456789abcdef";
const AUTHENTICATED_USERS = "S-1-5-11";
const PS_PATH = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

/* ---------------------------------------------------------------- portable */

test("plan: exact canonical root, closed names, full chain; non-canonical spellings refuse", () => {
  const plan = planWindowsRouteStagingCreation("C:\\fixtures\\owned\\root", LAUNCH_ID);
  assert.ok(plan !== null);
  assert.deepEqual(plan.chain, ["C:\\", "C:\\fixtures", "C:\\fixtures\\owned", "C:\\fixtures\\owned\\root"]);
  assert.equal(plan.stagingName, `${LAUNCH_ID}.stage`);
  assert.equal(plan.finalName, `${LAUNCH_ID}.json`);
  assert.equal(plan.finalPath, `C:\\fixtures\\owned\\root\\${LAUNCH_ID}.json`);
  for (const root of [
    "C:\\", "c:\\fixtures\\root", "\\\\server\\share\\root", "\\\\?\\C:\\fixtures\\root", "C:\\fixtures\\..\\root",
    "C:\\fixtures\\.\\root", "C:\\fixtures\\root.", "C:\\fixtures\\root ", "C:\\fixtures\\CON", "C:\\fixtures\\root:stream",
    "C:\\fixtures\\root\\", "C:/fixtures/root", "C:\\fixtures\\\\root", "relative\\root", "",
  ]) {
    assert.equal(planWindowsRouteStagingCreation(root, LAUNCH_ID), null, root);
  }
  for (const id of [LAUNCH_ID.toUpperCase(), LAUNCH_ID.slice(1), `${LAUNCH_ID}0`, "../x", 7, undefined]) {
    assert.equal(planWindowsRouteStagingCreation("C:\\fixtures\\root", id), null, String(id));
  }
});

function noSpawn(): WindowsRouteStagingCreationSpawn {
  return () => assert.fail("nothing may start for a refused request");
}

const OPTIONS: WindowsRouteStagingCreationOptions = { deadlineMs: 10_000, powershellPath: PS_PATH, helperEnvironment: {} };
const REQUEST = { fixtureRoot: "C:\\fixtures\\root", launchId: LAUNCH_ID, bytes: FIXED_BYTES };

test("requests refuse before any spawn", async () => {
  const probe: WindowsRouteStagingCreationProbe = { platform: "win32", spawn: noSpawn() };
  const untouched = (reason: string): WindowsRouteStagingCreationResult => ({ status: "refused", reason, fixture: "untouched" } as WindowsRouteStagingCreationResult);
  assert.deepEqual(await proveWindowsRouteStagingCreation(REQUEST, OPTIONS, { ...probe, platform: "linux" }), untouched("unsupported-platform"));
  for (const deadlineMs of [0, -1, 1.5, WINDOWS_ROUTE_STAGING_CREATION_MAX_DEADLINE_MS + 1, Number.NaN]) {
    assert.deepEqual(await proveWindowsRouteStagingCreation(REQUEST, { ...OPTIONS, deadlineMs }, probe), untouched("invalid-request"));
  }
  assert.deepEqual(await proveWindowsRouteStagingCreation(REQUEST, { ...OPTIONS, powershellPath: "C:\\tools\\powershell.exe" }, probe), untouched("invalid-request"));
  assert.deepEqual(await proveWindowsRouteStagingCreation(REQUEST, { ...OPTIONS, helperEnvironment: { A: 1 } as never }, probe), untouched("invalid-request"));
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(WINDOWS_ROUTE_STAGING_CREATION_MAX_BYTES + 1), "text" as never]) {
    assert.deepEqual(await proveWindowsRouteStagingCreation({ ...REQUEST, bytes }, OPTIONS, probe), untouched("invalid-request"));
  }
  assert.deepEqual(await proveWindowsRouteStagingCreation({ ...REQUEST, fixtureRoot: "C:\\" }, OPTIONS, probe), untouched("invalid-request"));
  assert.deepEqual(await proveWindowsRouteStagingCreation({ ...REQUEST, launchId: "X" }, OPTIONS, probe), untouched("invalid-request"));
  for (const authorizationFault of [
    { edge: "CREATE", mode: "duplicate-previous" }, { edge: "PUBLISH", mode: "wrong-edge" }, { edge: "OTHER", mode: "omit" },
    { edge: "WRITE", mode: "valid" },
  ] as const) {
    assert.deepEqual(await proveWindowsRouteStagingCreation(REQUEST, OPTIONS, { ...probe, authorizationFault } as never), untouched("invalid-request"));
  }
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await proveWindowsRouteStagingCreation(REQUEST, { ...OPTIONS, signal: aborted.signal }, probe), untouched("cancelled"));
});

test("rendered helper: one held chain, relative CREATE_NEW with the canonical descriptor, handle rename without replace, and no delete, descriptor write, link, or fallback", () => {
  const plan = planWindowsRouteStagingCreation(REQUEST.fixtureRoot, LAUNCH_ID)!;
  const launch = buildWindowsRouteStagingCreationLaunch(PS_PATH, plan, FIXED_BYTES, 5_000, "a".repeat(32), undefined, 123_456.5);
  assert.ok(/^[\t\n\r -~]+$/u.test(launch.source));
  assert.deepEqual(launch.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.ok(`"${PS_PATH}" ${launch.args.join(" ")}`.length <= 8_192);
  const header = launch.startupFrame.subarray(0, 18).toString("ascii");
  assert.equal(header, `PRG-WRS1 ${String(launch.source.length).padStart(8, "0")}\n`);
  const bootstrap = Buffer.from(launch.args[4]!, "base64").toString("utf16le");
  assert.ok(bootstrap.includes(createHash("sha256").update(launch.source, "ascii").digest("hex")));
  const source = launch.source;
  // Creation relative to the held root, CREATE_NEW, share 0, no-follow, with the SD at creation.
  assert.match(source, /\$T::NtCreateFile\(\$Hout,0x130083,\$Oa,\$Io,\$Z,0x80,0,2,0x200060,\$Z,0\)/u);
  assert.match(source, /GetBytes\(\$RootH\.ToInt64\(\)\)\.CopyTo\(\$Oa,8\)/u);
  assert.match(source, /'O:'\+\$Sid\+'D:P\(A;;FA;;;'\+\$Sid\+'\)\(A;;FA;;;SY\)\(A;;FA;;;BA\)'/u);
  // Publication only by the held handle (FileRenameInformation = 10), ReplaceIfExists = FALSE
  // (zeroed buffer), RootDirectory = NULL, simple name; the NTSTATUS is returned directly.
  assert.match(source, /\$T::NtSetInformationFile\(\$H,\$Io2,\$Ri,\$Ri\.Length,10\)/u);
  assert.equal((source.match(/NtSetInformationFile\(/gu) ?? []).length, 1);
  assert.match(source, /\$Ri=\[byte\[\]\]::new\(24\+\$Fn\.Length\)/u);
  // Every chain component, no delete sharing.
  assert.match(source, /CreateFileW\(\(RsW \$want\),0x1200A1,3,\$Z,3,0x02200000,\$Z\)/u);
  for (const forbidden of [
    "DeleteFile", "MoveFile", "ReplaceFile", "CreateHardLink", "CopyFile", "SetSecurityInfo", "SetNamedSecurityInfo",
    "SetFileSecurity", "SetKernelObjectSecurity", "SetAccessControl", "SetFileInformationByHandle", "RemoveDirectory",
    "Remove-Item", "icacls", "SetEndOfFile", "Add-Type", "FileDispositionInfo", "Truncate",
  ]) {
    assert.equal(source.includes(forbidden), false, forbidden);
  }
  // Payload is the fixed bytes, base64, and nothing else variable but paths/names (UTF-16 base64).
  assert.ok(source.includes(FIXED_BYTES.toString("base64")));
  assert.throws(() => buildWindowsRouteStagingCreationLaunch(PS_PATH, plan, FIXED_BYTES, 5_000, "a".repeat(32), { at: "elsewhere" as never, ms: 1 }, 1));
  for (const cutoff of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    assert.throws(() => buildWindowsRouteStagingCreationLaunch(PS_PATH, plan, FIXED_BYTES, 5_000, "a".repeat(32), undefined, cutoff));
  }
  // The parent's absolute cutoff is carried verbatim and checked immediately
  // before every mutating call, after its buffers are prepared.
  assert.ok(source.includes("$CutoffMs=[double]'123456.500'"));
  assert.ok(source.includes("function RsDeadline{if((RsNowMs) -ge $CutoffMs "));
  for (const call of ["$St=$T::NtCreateFile(", "$ok=$K::WriteFile(", "$ok=$K::FlushFileBuffers(", "$St=$T::NtSetInformationFile("]) {
    assert.ok(source.includes(`RsDeadline\n${call}`), call);
  }
  // Authorization frames: bounded, LF-terminated, EOF mid-frame refuses.
  assert.equal(source.includes("ReadLine"), false);
  assert.ok(source.includes("$BootIn.ReadAsync($one,0,1)"));
  assert.ok(source.includes("if($task.Result -ne 1){RsRefuse 'auth-eof'};if($one[0] -eq [char]10){break}"));
  assert.ok(WINDOWS_ROUTE_STAGING_CREATION_SOURCE_TEMPLATE.includes("RsAwait 'CREATE'"));
});

/* ---------------------------------------------------------- fake helper */

const SID = "S-1-5-21-1000-2000-3000-1001";

function ace(sid: string, inherit = 0) {
  return { sid, aceType: "allow", rights: 0x1f01ff, inherit, propagate: 0, inherited: false };
}

function directoryEvidence(index: number, last: boolean) {
  const aces = last ? [ace(SID, 3), ace("S-1-5-18", 3), ace("S-1-5-32-544", 3)] : [ace("S-1-5-18", 3), ace("S-1-5-32-544", 3)];
  return {
    isDirectory: true, isReparsePoint: false, fileLength: 0, ownerSid: last ? SID : "S-1-5-18", daclPresent: true,
    daclProtected: last, daclAceCount: aces.length, daclAllowCount: aces.length, daclDenyCount: 0, daclOtherCount: 0, aces,
    parentExists: index > 0, parentIsReparsePoint: false,
  };
}

function fileEvidence(length: number, owner = SID) {
  const aces = [ace(SID), ace("S-1-5-18"), ace("S-1-5-32-544")];
  return {
    isDirectory: false, isReparsePoint: false, fileLength: length, ownerSid: owner, daclPresent: true, daclProtected: true,
    daclAceCount: 3, daclAllowCount: 3, daclDenyCount: 0, daclOtherCount: 0, aces, parentExists: true, parentIsReparsePoint: false,
  };
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");
const FILE_ID = "1234567890:00112233445566778899aabbccddeeff";

interface FakeScript {
  /** Record bodies by phase; a function may return several bodies (or none). */
  chain?: () => string[];
  protectedRecord?: () => string[];
  staged?: () => string[];
  published?: () => string[];
  /** Override the close after the last record: exit code, or "hang" to stay open until killed. */
  exit?: number | "hang";
}

interface FakeRun {
  spawn: WindowsRouteStagingCreationSpawn;
  /** Every stdin line after the startup frame. */
  lines: string[];
  nonce: () => string;
  killed: () => boolean;
  stdinEnded: () => boolean;
}

/** A scripted fake helper speaking the record protocol; it never touches the filesystem. */
function fakeHelper(script: FakeScript = {}): FakeRun {
  const lines: string[] = [];
  let nonce = "";
  let killed = false;
  let ended = false;
  const spawn: WindowsRouteStagingCreationSpawn = () => {
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdin, stdout, stderr, pid: 4242 });
    let closed = false;
    const close = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (closed) return;
      closed = true;
      stdout.end();
      stderr.end();
      stdout.once("end", () => setImmediate(() => child.emit("close", code, signal)));
      stdout.resume();
    };
    (child as { kill: () => boolean }).kill = () => {
      killed = true;
      close(null, "SIGTERM");
      return true;
    };
    (child as { unref: () => void }).unref = () => undefined;
    const emit = (body: string): void => { stdout.write(`PRG-WRS1 ${nonce} ${body}\n`); };
    const refuse = (stage: string, retained: string): void => {
      emit(`REFUSED ${stage} RETAINED=${retained} CODE=00000000`);
      close(WINDOWS_ROUTE_STAGING_CREATION_REFUSED_EXIT, null);
    };
    let buffer = "";
    let frameDone = false;
    let phase = 0;
    let lastBody = "";
    const edges = ["CREATE", "WRITE", "PUBLISH"] as const;
    const retainedAt = ["none", "staging", "staging"];
    const phases = [
      script.chain ?? (() => [`CHAIN SID=${SID} EV=${b64(REQUEST_CHAIN.map((_, index) => directoryEvidence(index, index === REQUEST_CHAIN.length - 1)))}`]),
      script.protectedRecord ?? (() => [`PROTECTED ID=${FILE_ID} EV=${b64(fileEvidence(0))}`]),
      script.staged ?? (() => [`STAGED ID=${FILE_ID} SIZE=${FIXED_BYTES.length} EV=${b64(fileEvidence(FIXED_BYTES.length))}`]),
      script.published ?? (() => [`PUBLISHED ID=${FILE_ID} SIZE=${FIXED_BYTES.length} EV=${b64(fileEvidence(FIXED_BYTES.length))}`]),
    ];
    const runPhase = (): void => {
      const bodies = phases[phase]!();
      // One stdout write per phase, so several records arrive coalesced.
      if (bodies.length > 0) stdout.write(bodies.map((body) => `PRG-WRS1 ${nonce} ${body}\n`).join(""));
      lastBody = bodies[bodies.length - 1] ?? "";
      if (phase === 3) {
        if (script.exit === "hang") return;
        close(script.exit ?? 0, null);
      }
    };
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("ascii");
      if (!frameDone) {
        const header = /^PRG-WRS1 ([0-9]{8})\n/u.exec(buffer);
        if (header === null) return;
        const length = Number(header[1]);
        if (buffer.length < header[0].length + length) return;
        const source = buffer.slice(header[0].length, header[0].length + length);
        nonce = /\$Nonce='([0-9a-f]{32})'/u.exec(source)![1]!;
        buffer = buffer.slice(header[0].length + length);
        frameDone = true;
        runPhase();
      }
      let newline = buffer.indexOf("\n");
      while (newline >= 0 && !closed) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        lines.push(line);
        const edge = edges[phase]!;
        if (line !== windowsRouteStagingCreationAuthorization(edge, nonce, lastBody)) {
          refuse("auth-mismatch", retainedAt[phase]!);
          return;
        }
        phase += 1;
        runPhase();
        newline = buffer.indexOf("\n");
      }
    });
    stdin.on("finish", () => {
      ended = true;
      if (!closed && phase < 3) refuse("auth-eof", retainedAt[phase]!);
    });
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  return { spawn, lines, nonce: () => nonce, killed: () => killed, stdinEnded: () => ended };
}

const REQUEST_CHAIN = planWindowsRouteStagingCreation(REQUEST.fixtureRoot, LAUNCH_ID)!.chain;
const fakeProbe = (run: FakeRun, extra: WindowsRouteStagingCreationProbe = {}): WindowsRouteStagingCreationProbe => ({
  platform: "win32", spawn: run.spawn, ...extra,
});

test("supervisor: exactly one digest-bound authorization per classified record, in order, then a published result", async () => {
  const run = fakeHelper();
  const kinds: string[] = [];
  const result = await proveWindowsRouteStagingCreation(REQUEST, OPTIONS, fakeProbe(run, { observeRecord: (kind) => kinds.push(kind) }));
  assert.deepEqual(result, {
    status: "published",
    identity: { volumeSerial: "1234567890", fileId: "00112233445566778899aabbccddeeff" },
    byteLength: FIXED_BYTES.length,
    finalPath: `${REQUEST.fixtureRoot}\\${LAUNCH_ID}.json`,
  });
  assert.deepEqual(kinds, ["CHAIN", "PROTECTED", "STAGED"]);
  assert.deepEqual(run.lines.map((line) => line.split(" ")[1]), ["CREATE", "WRITE", "PUBLISH"]);
  assert.equal(run.stdinEnded(), true);
});

test("supervisor: unclassifiable evidence is never authorized and the helper's closed record settles the fixture", async () => {
  const cases: Array<[FakeScript, string, string]> = [
    // Root not private (unprotected DACL).
    [{ chain: () => [`CHAIN SID=${SID} EV=${b64(REQUEST_CHAIN.map((_, index) => ({ ...directoryEvidence(index, index === REQUEST_CHAIN.length - 1), daclProtected: false })))}`] }, "untouched", "auth-eof"],
    // Truncated chain walk.
    [{ chain: () => [`CHAIN SID=${SID} EV=${b64(REQUEST_CHAIN.slice(1).map((_, index) => directoryEvidence(index, index === REQUEST_CHAIN.length - 2)))}`] }, "untouched", "auth-eof"],
    // Ancestor writable by Authenticated Users.
    [{ chain: () => [`CHAIN SID=${SID} EV=${b64(REQUEST_CHAIN.map((_, index) => {
      const evidence = directoryEvidence(index, index === REQUEST_CHAIN.length - 1);
      if (index !== 1) return evidence;
      return { ...evidence, aces: [...evidence.aces, { ...ace(AUTHENTICATED_USERS), rights: 0x1301bf }], daclAceCount: 3, daclAllowCount: 3 };
    }))}`] }, "untouched", "auth-eof"],
    // Staging file owned by someone else.
    [{ protectedRecord: () => [`PROTECTED ID=${FILE_ID} EV=${b64(fileEvidence(0, "S-1-5-32-544"))}`] }, "retained-staging", "auth-eof"],
    // Staging file not empty at protection.
    [{ protectedRecord: () => [`PROTECTED ID=${FILE_ID} EV=${b64(fileEvidence(3))}`] }, "retained-staging", "auth-eof"],
    // Identity changed between records.
    [{ staged: () => [`STAGED ID=1:ffeeddccbbaa99887766554433221100 SIZE=${FIXED_BYTES.length} EV=${b64(fileEvidence(FIXED_BYTES.length))}`] }, "retained-staging", "auth-eof"],
    // Duplicated record.
    [{ protectedRecord: () => [`PROTECTED ID=${FILE_ID} EV=${b64(fileEvidence(0))}`, `PROTECTED ID=${FILE_ID} EV=${b64(fileEvidence(0))}`] }, "retained-staging", "auth-eof"],
  ];
  for (const [script, fixture, stage] of cases) {
    const run = fakeHelper(script);
    const result = await proveWindowsRouteStagingCreation(REQUEST, OPTIONS, fakeProbe(run));
    assert.equal(result.status, "refused");
    if (result.status !== "refused") continue;
    assert.equal(result.reason, "unprovable");
    assert.equal(result.fixture, fixture);
    assert.equal(result.helperStage, stage);
  }
});

test("supervisor: a buffered duplicate STAGED proof never receives a PUBLISH grant", async () => {
  const body = `STAGED ID=${FILE_ID} SIZE=${FIXED_BYTES.length} EV=${b64(fileEvidence(FIXED_BYTES.length))}`;
  const run = fakeHelper({ staged: () => [body, body] });
  const result = await proveWindowsRouteStagingCreation(REQUEST, OPTIONS, fakeProbe(run));
  assert.equal(result.status, "refused");
  if (result.status !== "refused") return;
  assert.equal(result.reason, "unprovable");
  assert.equal(result.fixture, "retained-staging");
  assert.deepEqual(run.lines.map((line) => line.split(" ")[1]), ["CREATE", "WRITE"]);
});

test("supervisor: a published record with a different descriptor or a non-zero exit is not a publication", async () => {
  const changed = fakeHelper({ published: () => [`PUBLISHED ID=${FILE_ID} SIZE=${FIXED_BYTES.length} EV=${b64({ ...fileEvidence(FIXED_BYTES.length), aces: [ace(SID), ace("S-1-5-18")], daclAceCount: 2, daclAllowCount: 2 })}`] });
  const first = await proveWindowsRouteStagingCreation(REQUEST, OPTIONS, fakeProbe(changed));
  assert.equal(first.status, "refused");
  assert.equal(first.status === "refused" && first.fixture, "uncertain");
  const misExit = fakeHelper({ exit: 3 });
  const second = await proveWindowsRouteStagingCreation(REQUEST, OPTIONS, fakeProbe(misExit));
  assert.deepEqual(second, { status: "refused", reason: "unprovable", fixture: "uncertain" });
});

test("supervisor: abort before the edge withholds it; an elapsed deadline before the edge withholds it", async () => {
  const controller = new AbortController();
  const aborted = fakeHelper();
  const cancelled = await proveWindowsRouteStagingCreation(REQUEST, { ...OPTIONS, signal: controller.signal },
    fakeProbe(aborted, { observeRecord: (kind) => { if (kind === "CHAIN") controller.abort(); } }));
  assert.equal(cancelled.status, "refused");
  assert.equal(cancelled.status === "refused" && cancelled.reason, "cancelled");
  assert.equal(cancelled.status === "refused" && cancelled.fixture, "untouched");
  assert.deepEqual(aborted.lines, []);
  assert.equal(aborted.killed(), false, "no grant was sent, so EOF alone withholds the edge");

  const afterGrant = new AbortController();
  const granted = fakeHelper();
  const killedAfterGrant = await proveWindowsRouteStagingCreation(REQUEST, { ...OPTIONS, signal: afterGrant.signal },
    fakeProbe(granted, { observeRecord: (kind) => { if (kind === "STAGED") afterGrant.abort(); } }));
  assert.deepEqual(killedAfterGrant, { status: "refused", reason: "cancelled", fixture: "uncertain" });
  assert.equal(granted.killed(), true, "a possibly consumed grant is stopped by killing the exact owned child");
  assert.deepEqual(granted.lines.map((line) => line.split(" ")[1]), ["CREATE", "WRITE"]);

  // An earlier listener on the shared signal cannot suppress the cancellation.
  const suppressed = new AbortController();
  suppressed.signal.addEventListener("abort", (event) => { event.stopImmediatePropagation(); });
  const grantedSuppressed = fakeHelper();
  const killedDespiteSuppression = await proveWindowsRouteStagingCreation(REQUEST, { ...OPTIONS, signal: suppressed.signal },
    fakeProbe(grantedSuppressed, { observeRecord: (kind) => { if (kind === "STAGED") suppressed.abort(); } }));
  assert.deepEqual(killedDespiteSuppression, { status: "refused", reason: "cancelled", fixture: "uncertain" });
  assert.equal(grantedSuppressed.killed(), true, "stopImmediatePropagation by an earlier listener did not suppress the kill");

  let skew = 0;
  const late = fakeHelper();
  const expired = await proveWindowsRouteStagingCreation(REQUEST, OPTIONS, fakeProbe(late, {
    now: () => performance.now() + skew,
    observeRecord: (kind) => { if (kind === "PROTECTED") skew = 60_000; },
  }));
  assert.equal(expired.status, "refused");
  assert.equal(expired.status === "refused" && expired.reason, "deadline");
  assert.equal(expired.status === "refused" && expired.fixture, "uncertain");
  assert.deepEqual(late.lines.map((line) => line.split(" ")[1]), ["CREATE"]);
});

test("supervisor: authorization faults only ever send non-matching lines", async () => {
  for (const [edge, mode, fixture, stage] of [
    ["CREATE", "omit", "untouched", "auth-eof"],
    ["CREATE", "stale-digest", "untouched", "auth-mismatch"],
    ["CREATE", "wrong-edge", "untouched", "auth-mismatch"],
    ["WRITE", "duplicate-previous", "retained-staging", "auth-mismatch"],
    ["PUBLISH", "stale-digest", "retained-staging", "auth-mismatch"],
    ["CREATE", "unterminated", "untouched", "auth-eof"],
    ["PUBLISH", "unterminated", "retained-staging", "auth-eof"],
  ] as const) {
    const run = fakeHelper();
    const result = await proveWindowsRouteStagingCreation(REQUEST, OPTIONS, fakeProbe(run, { authorizationFault: { edge, mode } }));
    assert.deepEqual(result, { status: "refused", reason: "helper-refused", fixture, helperStage: stage, kernelCode: "00000000" }, `${edge} ${mode}`);
  }
});

test("supervisor: a hung helper is killed at the budget and the result resolves by the deadline", async () => {
  const run = fakeHelper({ exit: "hang" });
  const started = performance.now();
  const result = await proveWindowsRouteStagingCreation(REQUEST, { ...OPTIONS, deadlineMs: 400 }, fakeProbe(run));
  assert.ok(performance.now() - started < 1_500);
  assert.equal(result.status, "refused");
  assert.equal(result.status === "refused" && result.reason, "deadline");
  assert.equal(run.killed(), true);
});

/* ------------------------------------------------------------------ native */

const production = (): PeerStatePermissionPolicy => createPeerStatePermissionPolicy({ platform: "win32" });
let verifiedParent: string | undefined;

function provenParent(): string {
  if (verifiedParent !== undefined) return verifiedParent;
  for (const candidate of [tmpdir(), process.env.LOCALAPPDATA]) {
    if (!candidate) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      continue;
    }
    if (proveWindowsNativeMcpAncestry(canonical, production()) === "proven") return (verifiedParent = canonical);
  }
  return assert.fail("the unmodified policy proved neither the temporary directory nor LOCALAPPDATA");
}

interface Fixture {
  /** The owned private directory (removed after the case). */
  owned: string;
  /** The private fixture root inside it. */
  root: string;
  staging: string;
  final: string;
}

function ownedFixture(t: { after(fn: () => void): void; diagnostic(message: string): void }): Fixture {
  const owned = join(provenParent(), `prg-wrs-${randomBytes(6).toString("hex")}`);
  assert.deepEqual(creator.createPrivateStateDirectory(owned), { outcome: "created-protected" });
  t.after(() => {
    rmSync(owned, { recursive: true, force: true });
    assert.equal(existsSync(owned), false, "the owned fixture was removed");
  });
  assert.equal(realpathSync.native(owned), owned, "the owned directory is spelled canonically");
  const root = join(owned, "fixture");
  assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
  return { owned, root, staging: join(root, `${LAUNCH_ID}.stage`), final: join(root, `${LAUNCH_ID}.json`) };
}

function helperOptions(signal?: AbortSignal): WindowsRouteStagingCreationOptions {
  const powershellPath = resolveWindowsClaudePowerShell();
  const helperEnvironment = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
  assert.ok(powershellPath !== undefined && helperEnvironment !== undefined, "trusted helper prerequisites are available");
  return { deadlineMs: WINDOWS_ROUTE_STAGING_CREATION_MAX_DEADLINE_MS, powershellPath, helperEnvironment, ...(signal ? { signal } : {}) };
}

/** The real helper spawn, observed only: every launched child must have closed before the proof resolves. */
function observed(): { spawn: WindowsRouteStagingCreationSpawn; allClosed: () => boolean; count: () => number } {
  const children: { closed: boolean }[] = [];
  const spawn: WindowsRouteStagingCreationSpawn = (file: string, args: readonly string[], options: SpawnOptions) => {
    const child = nodeSpawn(file, [...args], options);
    const entry = { closed: false };
    children.push(entry);
    child.once("close", () => { entry.closed = true; });
    return child;
  };
  return { spawn, allClosed: () => children.every((child) => child.closed), count: () => children.length };
}

function icacls(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is unavailable on this Windows host");
  return join(systemRoot, "System32", "icacls.exe");
}

/** Grant Authenticated Users an extra right on one of this test's own objects; true when icacls succeeded. */
function broaden(target: string, grant: string): boolean {
  try {
    execFileSync(icacls(), [target, "/grant", `*${AUTHENTICATED_USERS}:${grant}`], { stdio: "ignore", timeout: 30_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function refusal(result: WindowsRouteStagingCreationResult): Extract<WindowsRouteStagingCreationResult, { status: "refused" }> {
  assert.equal(result.status, "refused", JSON.stringify(result));
  if (result.status !== "refused") throw new Error("unreachable");
  return result;
}

/** Low 64 bits of the little-endian 128-bit NTFS file id (test-side corroboration only). */
function fileIndexOf(fileId: string): bigint {
  return Buffer.from(fileId, "hex").readBigUInt64LE(0);
}

function attempt(action: () => void): string {
  try {
    action();
    return "succeeded";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "failed";
  }
}

test("native: exact creation-held publication of the fixed bytes under the proved private root", native, async (t) => {
  const fixture = ownedFixture(t);
  const spawn = observed();
  const chainLengths: number[] = [];
  const result = await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(), {
    spawn: spawn.spawn,
    observeRecord: (kind, evidence) => { if (kind === "CHAIN") chainLengths.push(evidence.length); },
  });
  assert.equal(result.status, "published", JSON.stringify(result));
  if (result.status !== "published") return;
  assert.equal(spawn.count(), 1);
  assert.equal(spawn.allClosed(), true, "the helper closed before the proof resolved");
  assert.deepEqual(chainLengths, [fixture.root.split("\\").length], "every component from the drive root was held");
  assert.equal(result.finalPath, fixture.final);
  assert.equal(result.byteLength, FIXED_BYTES.length);
  // Test-side corroboration after the fact (never authority): the published
  // name holds the bytes, is the object the helper reported, is private, and
  // the staging name is gone.
  assert.deepEqual(readFileSync(fixture.final), FIXED_BYTES);
  const stats = lstatSync(fixture.final, { bigint: true });
  assert.equal(stats.nlink, 1n);
  assert.equal(stats.ino, fileIndexOf(result.identity.fileId));
  assert.equal(existsSync(fixture.staging), false);
  const acl = inspectPeerStateAcl(fixture.final);
  assert.ok(acl !== null && verifyPrivateAclEvidence(acl.evidence, acl.currentSid, "file"));
  t.diagnostic(`published identity ${result.identity.volumeSerial}:${result.identity.fileId}`);
});

test("native: an existing staging name (same bytes) is a collision and is never adopted", native, async (t) => {
  const fixture = ownedFixture(t);
  writeFileSync(fixture.staging, FIXED_BYTES, { flag: "wx" });
  const before = lstatSync(fixture.staging, { bigint: true });
  const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions()));
  assert.equal(result.reason, "helper-refused");
  assert.equal(result.helperStage, "create-collision");
  assert.equal(result.kernelCode, "c0000035", "STATUS_OBJECT_NAME_COLLISION");
  assert.equal(result.fixture, "untouched");
  const after = lstatSync(fixture.staging, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.deepEqual(readFileSync(fixture.staging), FIXED_BYTES);
  assert.equal(existsSync(fixture.final), false);
});

test("native: an existing final name (same bytes) refuses the rebind; the substitute is untouched and the own staging file is retained", native, async (t) => {
  const fixture = ownedFixture(t);
  writeFileSync(fixture.final, FIXED_BYTES, { flag: "wx" });
  const before = lstatSync(fixture.final, { bigint: true });
  const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions()));
  assert.equal(result.reason, "helper-refused");
  assert.equal(result.helperStage, "rebind-collision", JSON.stringify(result));
  assert.equal(result.fixture, "retained-staging");
  assert.equal(result.kernelCode, "c0000035", "the held-handle rename reports STATUS_OBJECT_NAME_COLLISION");
  const after = lstatSync(fixture.final, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(existsSync(fixture.staging), true, "the own staging file is retained conservatively, never deleted");
});

test("native: while the creation handle is held, write, rename, delete, and substitution of the staging object are denied", native, async (t) => {
  const fixture = ownedFixture(t);
  const outcomes: Record<string, string> = {};
  const result = await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(), {
    stall: { at: "after-create", ms: 2_500 },
    onStall: () => {
      outcomes.openWrite = attempt(() => closeSync(openSync(fixture.staging, "r+")));
      outcomes.openRead = attempt(() => closeSync(openSync(fixture.staging, "r")));
      outcomes.rename = attempt(() => renameSync(fixture.staging, join(fixture.root, "moved")));
      outcomes.unlink = attempt(() => unlinkSync(fixture.staging));
      outcomes.replace = attempt(() => writeFileSync(fixture.staging, FIXED_BYTES));
    },
  });
  t.diagnostic(`held-handle attempts: ${JSON.stringify(outcomes)}`);
  assert.deepEqual(Object.keys(outcomes).sort(), ["openRead", "openWrite", "rename", "replace", "unlink"], "the stall callback ran every attempt");
  for (const [name, outcome] of Object.entries(outcomes)) assert.notEqual(outcome, "succeeded", name);
  assert.equal(result.status, "published", JSON.stringify(result));
  assert.deepEqual(readFileSync(fixture.final), FIXED_BYTES);
  assert.equal(existsSync(join(fixture.root, "moved")), false);
});

test("native: a hard link made to the held staging object is never published", native, async (t) => {
  const fixture = ownedFixture(t);
  const alias = join(fixture.root, "alias");
  let link = "";
  const result = await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(), {
    stall: { at: "after-create", ms: 2_500 },
    onStall: () => { link = attempt(() => linkSync(fixture.staging, alias)); },
  });
  t.diagnostic(`hard link attempt: ${link}`);
  assert.notEqual(link, "", "the stall callback ran the hard-link attempt");
  if (link === "succeeded") {
    const refused = refusal(result);
    assert.equal(refused.helperStage, "file-identity-changed");
    assert.equal(refused.fixture, "retained-staging");
    assert.equal(existsSync(fixture.final), false);
  } else {
    assert.equal(result.status, "published", JSON.stringify(result));
  }
});

test("native: a same-byte substitute created at the final name before publication is refused, never claimed", native, async (t) => {
  const fixture = ownedFixture(t);
  let substitute: bigint | undefined;
  const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(), {
    stall: { at: "before-publish", ms: 2_500 },
    onStall: () => {
      writeFileSync(fixture.final, FIXED_BYTES, { flag: "wx" });
      substitute = lstatSync(fixture.final, { bigint: true }).ino;
    },
  }));
  assert.equal(result.helperStage, "rebind-collision");
  assert.equal(result.kernelCode, "c0000035");
  assert.equal(result.fixture, "retained-staging");
  assert.equal(lstatSync(fixture.final, { bigint: true }).ino, substitute);
  assert.equal(existsSync(fixture.staging), true);
});

test("native: a descriptor change on the held staging object or the root before the next edge refuses", native, async (t) => {
  for (const target of ["staging", "root"] as const) {
    const fixture = ownedFixture(t);
    let changed = false;
    const result = await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(), {
      stall: { at: "after-create", ms: 3_000 },
      onStall: () => { changed = broaden(target === "staging" ? fixture.staging : fixture.root, "(R)"); },
    });
    t.diagnostic(`${target} descriptor change applied: ${changed}`);
    if (!changed) {
      assert.equal(result.status, "published", JSON.stringify(result));
      continue;
    }
    const refused = refusal(result);
    assert.equal(refused.helperStage, target === "staging" ? "file-descriptor-changed" : "chain-descriptor-changed");
    assert.equal(refused.fixture, "retained-staging");
    assert.equal(existsSync(fixture.final), false);
  }
});

test("native: a broadened root, a broadened ancestor, a case variant, and a junction root refuse before creation", native, async (t) => {
  const broadRoot = ownedFixture(t);
  assert.equal(broaden(broadRoot.root, "(R)"), true);
  const ancestor = ownedFixture(t);
  assert.equal(broaden(ancestor.owned, "(OI)(CI)(M)"), true);
  const variant = ownedFixture(t);
  const junctioned = ownedFixture(t);
  const junction = join(junctioned.owned, "junction");
  symlinkSync(junctioned.root, junction, "junction");
  const cases: Array<[string, string, string, string]> = [
    ["broadened root", broadRoot.root, "unprovable", "auth-eof"],
    ["broadened ancestor", ancestor.root, "unprovable", "auth-eof"],
    ["case variant", join(variant.owned, "FIXTURE"), "helper-refused", "chain-final-path"],
    ["junction root", junction, "helper-refused", "chain-reparse"],
  ];
  for (const [label, root, reason, stage] of cases) {
    const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions()));
    assert.equal(result.reason, reason, label);
    assert.equal(result.helperStage, stage, label);
    assert.equal(result.fixture, "untouched", label);
  }
  for (const fixture of [broadRoot, ancestor, variant, junctioned]) {
    assert.equal(existsSync(fixture.staging), false);
    assert.equal(existsSync(fixture.final), false);
  }
});

test("native: abort, EOF, stale, and duplicate authorizations before an edge refuse with the actual retained state", native, async (t) => {
  {
    const fixture = ownedFixture(t);
    const controller = new AbortController();
    const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(controller.signal), {
      observeRecord: (kind) => { if (kind === "CHAIN") controller.abort(); },
    }));
    assert.equal(result.reason, "cancelled");
    assert.equal(result.fixture, "untouched");
    assert.equal(existsSync(fixture.staging), false);
  }
  for (const [edge, mode, stage, fixtureState] of [
    ["CREATE", "omit", "auth-eof", "untouched"],
    ["CREATE", "stale-digest", "auth-mismatch", "untouched"],
    ["WRITE", "duplicate-previous", "auth-mismatch", "retained-staging"],
    ["PUBLISH", "stale-digest", "auth-mismatch", "retained-staging"],
  ] as const) {
    const fixture = ownedFixture(t);
    const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(), {
      authorizationFault: { edge, mode },
    }));
    assert.equal(result.reason, "helper-refused", `${edge} ${mode}`);
    assert.equal(result.helperStage, stage, `${edge} ${mode}`);
    assert.equal(result.fixture, fixtureState, `${edge} ${mode}`);
    assert.equal(existsSync(fixture.staging), fixtureState === "retained-staging");
    assert.equal(existsSync(fixture.final), false);
    if (fixtureState === "retained-staging") {
      // Retained, never written past the edge it was refused at.
      assert.equal(lstatSync(fixture.staging).size, edge === "WRITE" ? 0 : FIXED_BYTES.length);
    }
  }
});

test("native: abort while the helper holds a consumed PUBLISH grant kills it before the rename; the final name is never created", native, async (t) => {
  const fixture = ownedFixture(t);
  const controller = new AbortController();
  let aborted = false;
  const spawn = observed();
  const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(controller.signal), {
    spawn: spawn.spawn,
    stall: { at: "before-publish", ms: 4_000 },
    onStall: () => { aborted = true; controller.abort(); },
  }));
  assert.equal(aborted, true, "the abort happened after the PUBLISH grant was consumed");
  assert.equal(result.reason, "cancelled");
  assert.equal(result.fixture, "uncertain", "a killed helper settles nothing");
  // Outlast the helper's stall: had it survived, it would have renamed by now.
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  assert.equal(spawn.allClosed(), true);
  assert.equal(existsSync(fixture.final), false, "the final name was not created");
  assert.equal(existsSync(fixture.staging), true, "the own staging file is retained conservatively");
});

test("native: an earlier abort listener calling stopImmediatePropagation cannot let a consumed PUBLISH grant reach the rename", native, async (t) => {
  const fixture = ownedFixture(t);
  const controller = new AbortController();
  let suppressedBy = 0;
  // Registered BEFORE the proof subscribes, so a plain listener would never run.
  controller.signal.addEventListener("abort", (event) => { suppressedBy += 1; event.stopImmediatePropagation(); });
  let aborted = false;
  const spawn = observed();
  const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(controller.signal), {
    spawn: spawn.spawn,
    stall: { at: "before-publish", ms: 4_000 },
    onStall: () => { aborted = true; controller.abort(); },
  }));
  assert.equal(aborted, true, "the abort happened after the PUBLISH grant was consumed");
  assert.equal(suppressedBy, 1, "the earlier listener ran and stopped immediate propagation");
  assert.equal(result.reason, "cancelled");
  assert.equal(result.fixture, "uncertain", "a killed helper settles nothing");
  // Outlast the helper's stall: had it survived, it would have renamed by now.
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  assert.equal(spawn.allClosed(), true);
  assert.equal(existsSync(fixture.final), false, "the blocked final name was not created");
  assert.equal(existsSync(fixture.staging), true, "the own staging file is retained conservatively");
});

test("native: an exact CREATE grant without its LF terminator followed by EOF creates nothing", native, async (t) => {
  const fixture = ownedFixture(t);
  const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, helperOptions(), {
    authorizationFault: { edge: "CREATE", mode: "unterminated" },
  }));
  assert.equal(result.reason, "helper-refused");
  assert.equal(result.helperStage, "auth-eof");
  assert.equal(result.fixture, "untouched");
  assert.equal(existsSync(fixture.staging), false);
  assert.equal(existsSync(fixture.final), false);
});

test("native: a parent delayed past its absolute cutoff while the helper holds the PUBLISH grant cannot get the rename", native, async (t) => {
  const fixture = ownedFixture(t);
  const deadlineMs = 12_000;
  const started = performance.now();
  let blockedUntil = 0;
  const result = refusal(await proveWindowsRouteStagingCreation({ fixtureRoot: fixture.root, launchId: LAUNCH_ID, bytes: FIXED_BYTES }, { ...helperOptions(), deadlineMs }, {
    // The helper wakes 150 ms AFTER the parent's cutoff — inside the budget it
    // would have had if it counted from its own (later) start.
    stall: { at: "before-publish", ms: 150, afterCutoff: true },
    onStall: () => {
      // The parent's event loop is blocked across the cutoff, so neither its
      // kill timer nor its deadline timer can run before the helper acts.
      blockedUntil = started + deadlineMs + 2_500;
      while (performance.now() < blockedUntil) { /* delayed parent */ }
    },
  }));
  assert.ok(blockedUntil > 0, "the helper reached the stall while holding the PUBLISH grant");
  assert.equal(result.reason, "deadline");
  assert.equal(existsSync(fixture.final), false, "the helper refused at the shared absolute cutoff; no rename happened");
  assert.equal(existsSync(fixture.staging), true);
});

test("exit code range and stall marker are reserved", () => {
  assert.equal(WINDOWS_ROUTE_STAGING_CREATION_REFUSED_EXIT, WINDOWS_ROUTE_STAGING_CREATION_FAIL_BASE + 1);
  assert.ok(WINDOWS_ROUTE_STAGING_CREATION_STALL_MARKER.startsWith("PRG-WRS1"));
});
