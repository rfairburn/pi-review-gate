/**
 * INERT Windows joint launch fence (`native-windows-joint-launch-fence.ts`).
 *
 * Portable cases (every platform) pin the exact closed fixture spec and its
 * root-first plan, refusals of unsupported and foreign inputs before any
 * spawn, the rendered helper's native surface (read-only opens, no execute,
 * no write/delete/rename/descriptor/process API), and the Node supervisor
 * against a scripted fake helper: the owner is asked once, only after every
 * descriptor classified and every pin matched, and its grant only releases
 * the read-only recheck.
 *
 * Native cases (`skip` off Windows) run the real trusted System32 Windows
 * PowerShell 5.1 helper against ONE dedicated owned synthetic fixture per
 * case: a private directory created private at creation through the shared
 * state-directory creator beneath a parent the unmodified ancestry policy
 * proves, holding a synthetic PE image (never executed) and an exact state
 * root with three lane trees whose files are protected by the unmodified
 * file protector. Content is fixed nonsecret JSON. No provider, account,
 * token, route store, lease, launcher, or global setting is involved, nothing
 * outside the owned directory is modified, and the owned directory is
 * removed after each case.
 *
 * Directed suite, run by its explicit path rather than the top-level CI glob.
 * Windows focused command (after `npm run build:test`):
 *   node scripts/test-scratch.cjs -- node --test --test-concurrency=1 --test-timeout=600000 dist-test/tests/directed/session-host-native-windows-joint-launch-fence.test.js
 */
import assert from "node:assert/strict";
import { execFileSync, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  appendFileSync, closeSync, existsSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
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
  WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE,
  WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES,
  WINDOWS_JOINT_LAUNCH_FENCE_MAX_DEADLINE_MS,
  WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT,
  WINDOWS_JOINT_LAUNCH_FENCE_WATCHDOG_EXIT,
  WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE,
  WINDOWS_JOINT_LAUNCH_FENCE_STALL_MARKER,
  buildWindowsJointLaunchFenceLaunch,
  planWindowsJointLaunchFence,
  proveWindowsJointLaunchFence,
  windowsJointLaunchFenceAuthorization,
  type WindowsJointLaunchFenceHeldView,
  type WindowsJointLaunchFenceHelperHost,
  type WindowsJointLaunchFenceOptions,
  type WindowsJointLaunchFenceOwnerGrant,
  type WindowsJointLaunchFenceProbe,
  type WindowsJointLaunchFenceResult,
  type WindowsJointLaunchFenceSpawn,
  type WindowsJointLaunchFenceSpec,
} from "../../src/session-host/native-windows-joint-launch-fence";
import { createPeerStatePermissionPolicy } from "../../src/session-host/network/peer-state-permissions";
import { syntheticClaudeImage } from "../native-windows-claude-synthetic-image";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

const IS_WINDOWS = process.platform === "win32";
const native = { skip: IS_WINDOWS ? false : "native NTFS proof requires a Windows host; a POSIX skip is not Windows evidence" };
const PS_PATH = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const AUTHENTICATED_USERS = "S-1-5-11";
const LAYOUT = [".claude-plugin", ".claude-plugin\\plugin.json", "hooks", "hooks\\hooks.json"] as const;

/* ---------------------------------------------------------------- portable */

const OWNED = "C:\\fixtures\\owned";
const ROOT = `${OWNED}\\state`;
const LEASE = `${ROOT}\\lease`;
const IMAGE = `${OWNED}\\image\\pinned.exe`;

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };

function portableSpec(observer: "plugin" | "settings" = "plugin"): Mutable<WindowsJointLaunchFenceSpec> {
  const observerPath = observer === "plugin" ? `${LEASE}\\observer` : `${LEASE}\\observer.json`;
  const review = `${LEASE}\\review`;
  const mcp = `${LEASE}\\mcp.json`;
  const tree = [
    LEASE,
    observerPath,
    ...(observer === "plugin" ? LAYOUT.map((relative) => `${observerPath}\\${relative}`) : []),
    review,
    ...LAYOUT.map((relative) => `${review}\\${relative}`),
    mcp,
  ];
  return {
    image: { path: IMAGE, dev: "1234", ino: "99", size: "4096" },
    stateRoot: { path: ROOT, dev: "1234", ino: "98" },
    lanes: {
      observer: { kind: observer, path: observerPath },
      review: { kind: "plugin", path: review },
      mcp: { kind: "mcp-config", path: mcp },
    },
    objects: tree.map((path, index) => ({ path, dev: "1234", ino: String(100 + index) })),
  } as Mutable<WindowsJointLaunchFenceSpec>;
}

test("plan: exact closed tree, root-first, roles, pins, and listed nonempty anchors", () => {
  const plan = planWindowsJointLaunchFence(portableSpec());
  assert.ok(plan !== null);
  const rows = plan.entries.map((entry) => [entry.path, entry.role, entry.parent]);
  assert.deepEqual(rows.slice(0, 7), [
    ["C:\\", "ancestor", -1],
    ["C:\\fixtures", "ancestor", 0],
    [OWNED, "ancestor", 1],
    [`${OWNED}\\image`, "ancestor", 2],
    [IMAGE, "image", 3],
    [ROOT, "state-root", 2],
    [LEASE, "lane-dir", 5],
  ]);
  assert.equal(plan.entries.length, 6 + 12, "six chain objects, then the twelve lane-tree objects");
  for (const [index, entry] of plan.entries.entries()) assert.ok(entry.parent < index, `${entry.path} follows its parent`);
  const lease = plan.entries.find((entry) => entry.path === LEASE)!;
  assert.deepEqual(lease.children, ["mcp.json", "observer", "review"]);
  assert.deepEqual(plan.entries.find((entry) => entry.path === `${LEASE}\\observer`)!.children, [".claude-plugin", "hooks"]);
  assert.deepEqual(plan.entries.find((entry) => entry.path === `${LEASE}\\observer\\hooks`)!.children, ["hooks.json"]);
  assert.equal(plan.entries.find((entry) => entry.path === ROOT)!.children, undefined, "the state root is not listed");
  assert.deepEqual(plan.entries.find((entry) => entry.path === IMAGE)!.pin, { dev: "1234", ino: "99", size: "4096" });
  assert.equal(plan.entries[0]!.pin, undefined, "ancestors are held and classified, not pinned");
  const settings = planWindowsJointLaunchFence(portableSpec("settings"));
  assert.ok(settings !== null);
  assert.equal(settings.entries.find((entry) => entry.path === `${LEASE}\\observer.json`)!.role, "lane-file");
});

test("plan: unsupported and foreign inputs refuse", () => {
  const variants: Array<[string, (spec: Mutable<WindowsJointLaunchFenceSpec>) => unknown]> = [
    ["extra top-level key", (spec) => ({ ...spec, extra: 1 })],
    ["missing object", (spec) => ({ ...spec, objects: spec.objects.slice(1) })],
    ["extra object", (spec) => ({ ...spec, objects: [...spec.objects, { path: `${LEASE}\\other.json`, dev: "1", ino: "2" }] })],
    ["duplicate object", (spec) => ({ ...spec, objects: [...spec.objects.slice(0, -1), spec.objects[0]] })],
    ["object outside the root", (spec) => ({ ...spec, objects: [...spec.objects.slice(0, -1), { path: "C:\\elsewhere\\mcp.json", dev: "1", ino: "2" }] })],
    ["lane outside the root", (spec) => ({ ...spec, lanes: { ...spec.lanes, mcp: { kind: "mcp-config", path: "C:\\elsewhere\\mcp.json" } } })],
    ["lane inside another lane", (spec) => ({ ...spec, lanes: { ...spec.lanes, mcp: { kind: "mcp-config", path: `${LEASE}\\review\\mcp.json` } } })],
    ["same lane twice", (spec) => ({ ...spec, lanes: { ...spec.lanes, observer: { kind: "plugin", path: `${LEASE}\\review` } } })],
    ["wrong lane kind", (spec) => ({ ...spec, lanes: { ...spec.lanes, review: { kind: "settings", path: `${LEASE}\\review` } } })],
    ["settings lane not json", (spec) => ({ ...spec, lanes: { ...spec.lanes, mcp: { kind: "mcp-config", path: `${LEASE}\\mcp.txt` } } })],
    ["image beneath the state root", (spec) => ({ ...spec, image: { ...spec.image, path: `${ROOT}\\pinned.exe` } })],
    ["image not an exe", (spec) => ({ ...spec, image: { ...spec.image, path: `${OWNED}\\image\\pinned.dll` } })],
    ["image too small", (spec) => ({ ...spec, image: { ...spec.image, size: "12" } })],
    ["image pin non-canonical", (spec) => ({ ...spec, image: { ...spec.image, ino: "007" } })],
    ["image pin zero ino", (spec) => ({ ...spec, image: { ...spec.image, ino: "0" } })],
    ["dev beyond 32 bits", (spec) => ({ ...spec, stateRoot: { ...spec.stateRoot, dev: "4294967296" } })],
    ["drive-root state root", (spec) => ({ ...spec, stateRoot: { ...spec.stateRoot, path: "C:\\" } })],
    ["lowercase drive", (spec) => ({ ...spec, stateRoot: { ...spec.stateRoot, path: "c:\\fixtures\\owned\\state" } })],
    ["UNC root", (spec) => ({ ...spec, stateRoot: { ...spec.stateRoot, path: "\\\\server\\share\\state" } })],
    ["dot segment", (spec) => ({ ...spec, image: { ...spec.image, path: `${OWNED}\\.\\image\\pinned.exe` } })],
    ["trailing separator", (spec) => ({ ...spec, stateRoot: { ...spec.stateRoot, path: `${ROOT}\\` } })],
    ["forward slash", (spec) => ({ ...spec, image: { ...spec.image, path: "C:/fixtures/owned/image/pinned.exe" } })],
    ["unknown pin key", (spec) => ({ ...spec, stateRoot: { ...spec.stateRoot, size: "1" } })],
    ["accessor", (spec) => ({ ...spec, image: Object.defineProperty({ path: IMAGE, dev: "1", ino: "2" }, "size", { get: () => "4096", enumerable: true }) })],
    ["proxy", (spec) => new Proxy(spec, {})],
    ["array spec", () => []],
    ["null", () => null],
  ];
  for (const [label, mutate] of variants) {
    assert.equal(planWindowsJointLaunchFence(mutate(portableSpec())), null, label);
  }
});

function noSpawn(): WindowsJointLaunchFenceSpawn {
  return () => assert.fail("nothing may start for a refused request");
}

const grantAll: WindowsJointLaunchFenceOwnerGrant = () => true;
const OPTIONS: WindowsJointLaunchFenceOptions = { deadlineMs: 10_000, ownerGrant: grantAll };
/** A substitute helper host for the fake child only; the real spawn always resolves its own. */
const FAKE_HOST: WindowsJointLaunchFenceHelperHost = { powershellPath: PS_PATH, helperEnvironment: {}, dev: "1", ino: "1" };

test("requests refuse before any spawn and carry no launch authority", async () => {
  const probe: WindowsJointLaunchFenceProbe = { platform: "win32", spawn: noSpawn(), helperHost: FAKE_HOST };
  const notStarted = (reason: string): WindowsJointLaunchFenceResult => ({ status: "refused", reason, helper: "not-started" } as WindowsJointLaunchFenceResult);
  const spec = portableSpec() as WindowsJointLaunchFenceSpec;
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, OPTIONS, { ...probe, platform: "linux" }), notStarted("unsupported-platform"));
  // Options are admitted only as own enumerable data properties: no accessor runs, nothing inherited counts.
  let getterCalls = 0;
  const accessorOptions = { ...OPTIONS, get deadlineMs(): number { getterCalls += 1; throw new Error("read"); } };
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, accessorOptions, probe), notStarted("invalid-request"));
  const accessorGrant = Object.defineProperty({ deadlineMs: 10_000 }, "ownerGrant", { enumerable: true, get: () => { getterCalls += 1; throw new Error("read"); } });
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, accessorGrant as never, probe), notStarted("invalid-request"));
  const accessorSignal = Object.defineProperty({ ...OPTIONS }, "signal", { enumerable: true, get: () => { getterCalls += 1; throw new Error("read"); } });
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, accessorSignal as never, probe), notStarted("invalid-request"));
  assert.equal(getterCalls, 0, "no option accessor was executed");
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, Object.create(OPTIONS), probe), notStarted("invalid-request"));
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, new Proxy({ ...OPTIONS }, {}), probe), notStarted("invalid-request"));
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, null as never, probe), notStarted("invalid-request"));
  for (const deadlineMs of [0, -1, 1.5, WINDOWS_JOINT_LAUNCH_FENCE_MAX_DEADLINE_MS + 1, Number.NaN]) {
    assert.deepEqual(await proveWindowsJointLaunchFence(spec, { ...OPTIONS, deadlineMs }, probe), notStarted("invalid-request"));
  }
  // A caller can never select the interpreter or its environment, even one that passes the shape check.
  const foreign = "D:\\foreign\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, { ...OPTIONS, powershellPath: foreign } as never, probe), notStarted("invalid-request"));
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, { ...OPTIONS, helperEnvironment: {} } as never, probe), notStarted("invalid-request"));
  // A substitute host only ever accompanies a fake spawn, and is validated like a real one.
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, OPTIONS, { platform: "win32", helperHost: { ...FAKE_HOST, powershellPath: foreign } }), notStarted("invalid-request"));
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, OPTIONS, { ...probe, helperHost: { ...FAKE_HOST, powershellPath: "C:\\tools\\powershell.exe" } }), notStarted("invalid-request"));
  // The pinned image may not be the helper interpreter: by name (any case) or by identity (an alias).
  const helperAsImage = { ...spec, image: { ...spec.image, path: PS_PATH.toUpperCase() } };
  assert.ok(planWindowsJointLaunchFence(helperAsImage) !== null, "lexically admissible on its own");
  assert.deepEqual(await proveWindowsJointLaunchFence(helperAsImage, OPTIONS, probe), notStarted("invalid-request"));
  const aliasOfHelper = { ...spec, image: { ...spec.image, dev: FAKE_HOST.dev, ino: FAKE_HOST.ino } };
  assert.deepEqual(await proveWindowsJointLaunchFence(aliasOfHelper, OPTIONS, probe), notStarted("invalid-request"));
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, OPTIONS, { ...probe, closeFault: false as never }), notStarted("invalid-request"));
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, { ...OPTIONS, ownerGrant: true as never }, probe), notStarted("invalid-request"));
  assert.deepEqual(await proveWindowsJointLaunchFence({ ...spec, objects: [] }, OPTIONS, probe), notStarted("invalid-request"));
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, OPTIONS, { ...probe, stall: { at: "elsewhere" as never, ms: 1 } }), notStarted("invalid-request"));
  // Only a genuine, unshadowed native signal is accepted; no member of a forged or shadowed one runs.
  const forgedSignal = Object.create(AbortSignal.prototype) as AbortSignal;
  const shadowedSignal = Object.defineProperty(new AbortController().signal, "aborted", {
    get: () => { getterCalls += 1; throw new Error("read"); },
  });
  const shadowedListener = Object.defineProperty(new AbortController().signal, "addEventListener", {
    value: () => { getterCalls += 1; throw new Error("listen"); },
  });
  for (const signal of [forgedSignal, shadowedSignal, shadowedListener, new Proxy(new AbortController().signal, {}), { aborted: false }]) {
    assert.deepEqual(await proveWindowsJointLaunchFence(spec, { ...OPTIONS, signal: signal as AbortSignal }, probe), notStarted("invalid-request"));
  }
  assert.equal(getterCalls, 0, "no forged or shadowed signal member was executed");
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await proveWindowsJointLaunchFence(spec, { ...OPTIONS, signal: aborted.signal }, probe), notStarted("cancelled"));
});

test("rendered helper: read-only no-delete-sharing opens of every object, by-handle facts, and no write, delete, rename, descriptor, execute, or process API", () => {
  const plan = planWindowsJointLaunchFence(portableSpec())!;
  const launch = buildWindowsJointLaunchFenceLaunch(PS_PATH, plan, 5_000, "a".repeat(32), undefined, 123_456.5);
  const source = launch.source;
  assert.ok(/^[\t\n\r -~]+$/u.test(source));
  assert.deepEqual(launch.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.ok(`"${PS_PATH}" ${launch.args.join(" ")}`.length <= 8_192);
  assert.equal(launch.startupFrame.subarray(0, 18).toString("ascii"), `PRG-WJF1 ${String(source.length).padStart(8, "0")}\n`);
  // Exactly two open shapes: directories share READ|WRITE, files share READ; neither shares DELETE.
  assert.ok(source.includes("if($Kinds[$ix] -ceq 'd'){$acc=0x1200A1;$sh=3;$fl=0x02200000}else{$acc=0x120089;$sh=1;$fl=0x00200000}"));
  assert.equal((source.match(/CreateFileW\(/gu) ?? []).length, 1, "exactly one open call");
  assert.ok(source.includes("$h=$K::CreateFileW((JfW $want),$acc,$sh,$Z,3,$fl,$Z)"));
  // By-handle facts, listing, and descriptor only.
  for (const call of ["GetFileInformationByHandle(", "GetFinalPathNameByHandleW(", "GetSecurityInfo($h,1,7", "NtQueryDirectoryFile($h,", "GetVolumeInformationByHandleW("]) {
    assert.ok(source.includes(call), call);
  }
  // The independent watchdog is armed before the first open, at the same cutoff, and can only end THIS helper.
  assert.ok(source.indexOf("$Watchdog=JfArmWatchdog") < source.indexOf("$h=$K::CreateFileW("), "armed before any handle is opened");
  assert.ok(source.includes("$il.Emit([Reflection.Emit.OpCodes]::Call,$K.GetMethod('GetCurrentProcess'))"));
  assert.equal((source.match(/TerminateProcess/gu) ?? []).length, 2, "one definition and one emitted self-call");
  assert.ok(source.includes(`[int]${WINDOWS_JOINT_LAUNCH_FENCE_WATCHDOG_EXIT}`));
  assert.ok(source.includes("[Threading.Timer]::new($cb,$null,$left,-1)"));
  assert.ok(source.includes("[GC]::KeepAlive($Watchdog)\nexit 0"));
  for (const forbidden of [
    "WriteFile", "DeleteFile", "MoveFile", "ReplaceFile", "CreateHardLink", "CopyFile", "SetSecurityInfo", "SetNamedSecurityInfo",
    "SetFileSecurity", "SetKernelObjectSecurity", "SetAccessControl", "SetFileInformationByHandle", "NtSetInformationFile",
    "NtCreateFile", "RemoveDirectory", "Remove-Item", "icacls", "SetEndOfFile", "Add-Type", "FileDisposition", "Truncate",
    "CreateProcess", "ResumeThread", "Start-Process", "Invoke-Expression", "OpenProcess", "ShellExecute", "WinExec",
    "LoadLibrary", "FlushFileBuffers", "0x40000000", "0x10000000", "0x20000000",
  ]) {
    assert.equal(source.includes(forbidden), false, forbidden);
  }
  // The shared absolute cutoff, a bounded LF-terminated grant frame, and one edge.
  assert.ok(source.includes("$CutoffMs=[double]'123456.500'"));
  assert.ok(source.includes("JfAwait 'RECHECK' $Line"));
  assert.equal(source.includes("ReadLine"), false);
  assert.ok(source.includes("if($task.Result -ne 1){JfRefuse 'auth-eof'};if($one[0] -eq [char]10){break}"));
  // Every recheck step is bounded by the cutoff; release is checked before the closing record.
  assert.ok(source.includes("JfDeadline\n@{F=$f;Id=$id;Sd=$sd;Sha=$sha}}"));
  assert.ok(source.includes("if(-not (JfRelease)){JfRefuse 'release'}\nJfLine ('RELEASED N='+$Count)"));
  assert.ok(WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE.includes("JfAwait '__EDGE__' $Line"));
  // A failed close is never reported ok: the first pass's failure is retained for the refusal record.
  assert.ok(source.includes("if(-not $K::CloseHandle($h)){$script:CloseFailed=$true}"));
  assert.ok(source.includes("$r='ok';if($script:CloseFailed){$r='failed'}"));
  // The after-grant pause is capped by the remaining absolute budget, then the cutoff refuses.
  assert.ok(source.includes("$ms=[int][Math]::Min([double]0,[double][Math]::Max(0,(JfLeft)));[Threading.Thread]::Sleep($ms);JfDeadline"));
  assert.ok(source.includes("if('0' -ceq '1'){$Owned.Add($Z)}"), "no fault injected by default");
  const faulted = buildWindowsJointLaunchFenceLaunch(PS_PATH, plan, 5_000, "a".repeat(32), { at: "after-grant", ms: 60_000 }, 1, true).source;
  assert.ok(faulted.includes("if('1' -ceq '1'){$Owned.Add($Z)}"));
  assert.ok(faulted.includes("[Math]::Min([double]60000,[double][Math]::Max(0,(JfLeft)))"));
  for (const cutoff of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    assert.throws(() => buildWindowsJointLaunchFenceLaunch(PS_PATH, plan, 5_000, "a".repeat(32), undefined, cutoff));
  }
});

/* ---------------------------------------------------------- fake helper */

const SID = "S-1-5-21-1000-2000-3000-1001";

function ace(sid: string, inherit = 0) {
  return { sid, aceType: "allow", rights: 0x1f01ff, inherit, propagate: 0, inherited: false };
}

function evidenceFor(role: string, size: number, parentExists: boolean) {
  const dir = role !== "image" && role !== "lane-file";
  const ancestor = role === "ancestor";
  const aces = ancestor ? [ace("S-1-5-18", 3), ace("S-1-5-32-544", 3)] : [ace(SID, dir ? 3 : 0), ace("S-1-5-18", dir ? 3 : 0), ace("S-1-5-32-544", dir ? 3 : 0)];
  return {
    isDirectory: dir, isReparsePoint: false, fileLength: dir ? 0 : size, ownerSid: ancestor ? "S-1-5-18" : SID, daclPresent: true,
    daclProtected: !ancestor, daclAceCount: aces.length, daclAllowCount: aces.length, daclDenyCount: 0, daclOtherCount: 0, aces,
    parentExists, parentIsReparsePoint: false,
  };
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

function heldRecords(spec: WindowsJointLaunchFenceSpec, tamper?: (records: Record<string, unknown>[]) => void): string {
  const plan = planWindowsJointLaunchFence(spec)!;
  const records: Record<string, unknown>[] = plan.entries.map((entry, index) => {
    const file = entry.role === "image" || entry.role === "lane-file";
    const size = entry.role === "image" ? 4096 : file ? 20 : 0;
    return {
      dev: entry.pin?.dev ?? "1234",
      ino: entry.pin?.ino ?? String(10 + index),
      fileId: `1234:${String(index).padStart(32, "0").replace(/^0/u, "a")}`,
      links: 1,
      size: String(size),
      sha256: file ? "ab".repeat(32) : "",
      evidence: evidenceFor(entry.role, size, entry.parent >= 0),
    };
  });
  tamper?.(records);
  return `HELD SID=${SID} N=${plan.entries.length} EV=${b64(records)}`;
}

interface FakeScript {
  held?: () => string[];
  checked?: (heldBody: string) => string[];
  released?: () => string[];
  exit?: number | "hang";
}

interface FakeRun {
  spawn: WindowsJointLaunchFenceSpawn;
  lines: string[];
  killed: () => boolean;
  stdinEnded: () => boolean;
}

/** A scripted fake helper speaking the record protocol; it never touches the filesystem. */
function fakeHelper(spec: WindowsJointLaunchFenceSpec, script: FakeScript = {}): FakeRun {
  const lines: string[] = [];
  let killed = false;
  let ended = false;
  const spawn: WindowsJointLaunchFenceSpawn = () => {
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdin, stdout, stderr, pid: 4242 });
    let closed = false;
    let nonce = "";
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
    const write = (bodies: string[]): void => {
      if (bodies.length > 0) stdout.write(bodies.map((body) => `PRG-WJF1 ${nonce} ${body}\n`).join(""));
    };
    const refuse = (stage: string): void => {
      write([`REFUSED ${stage} RELEASE=ok CODE=00000000`]);
      close(WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT, null);
    };
    let buffer = "";
    let frameDone = false;
    let heldBody = "";
    let granted = false;
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("ascii");
      if (!frameDone) {
        const header = /^PRG-WJF1 ([0-9]{8})\n/u.exec(buffer);
        if (header === null) return;
        const length = Number(header[1]);
        if (buffer.length < header[0].length + length) return;
        const source = buffer.slice(header[0].length, header[0].length + length);
        nonce = /\$Nonce='([0-9a-f]{32})'/u.exec(source)![1]!;
        buffer = buffer.slice(header[0].length + length);
        frameDone = true;
        const held = script.held?.() ?? [heldRecords(spec)];
        heldBody = held[held.length - 1] ?? "";
        write(held);
      }
      const newline = buffer.indexOf("\n");
      if (newline >= 0 && !closed && !granted) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        lines.push(line);
        if (line !== windowsJointLaunchFenceAuthorization(nonce, heldBody)) return refuse("auth-mismatch");
        granted = true;
        const checked = script.checked?.(heldBody) ?? [heldBody.replace(/^HELD /u, "CHECKED ")];
        write(checked);
        write(script.released?.() ?? [`RELEASED N=${planWindowsJointLaunchFence(spec)!.entries.length}`]);
        if (script.exit === "hang") return;
        close(script.exit ?? 0, null);
      }
    });
    stdin.on("finish", () => {
      ended = true;
      if (!closed && !granted) refuse("auth-eof");
    });
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  return { spawn, lines, killed: () => killed, stdinEnded: () => ended };
}

const fakeProbe = (run: FakeRun, extra: WindowsJointLaunchFenceProbe = {}): WindowsJointLaunchFenceProbe => ({
  platform: "win32", spawn: run.spawn, helperHost: FAKE_HOST, ...extra,
});

test("supervisor: one classified hold, one owner decision, one digest-bound recheck grant, then rechecked-and-released", async () => {
  const spec = portableSpec() as WindowsJointLaunchFenceSpec;
  const run = fakeHelper(spec);
  const views: WindowsJointLaunchFenceHeldView[] = [];
  const result = await proveWindowsJointLaunchFence(spec, { ...OPTIONS, ownerGrant: (view) => { views.push(view); return true; } }, fakeProbe(run));
  assert.equal(result.status, "rechecked-and-released", JSON.stringify(result));
  if (result.status !== "rechecked-and-released") return;
  assert.equal(views.length, 1, "the owner is asked exactly once");
  assert.equal(views[0]!.objects.length, planWindowsJointLaunchFence(spec)!.entries.length);
  assert.ok(Object.isFrozen(views[0]!.objects));
  assert.equal(run.lines.length, 1, "exactly one grant line");
  assert.match(run.lines[0]!, /^AUTH RECHECK [0-9a-f]{64}$/u);
  assert.equal(result.helper, "closed");
  assert.equal(result.objects.find((object) => object.role === "image")!.ino, "99");
  assert.ok(result.heldAfterMs >= 0 && result.settledAfterMs >= result.heldAfterMs);
});

test("supervisor: a HELD record delivered at the cutoff never starts the decision", async () => {
  const spec = portableSpec() as WindowsJointLaunchFenceSpec;
  let clock = 0;
  let asked = 0;
  // The helper's HELD record is processed exactly at the kill point (deadline - 400 ms).
  const run = fakeHelper(spec, { held: () => { clock = OPTIONS.deadlineMs - 400; return [heldRecords(spec)]; } });
  const result = await proveWindowsJointLaunchFence(spec, {
    ...OPTIONS, ownerGrant: () => { asked += 1; return true; },
  }, fakeProbe(run, { now: () => clock }));
  assert.equal(result.status === "refused" && result.reason, "deadline", JSON.stringify(result));
  assert.equal(asked, 0, "the owner was never asked");
  assert.deepEqual(run.lines, [], "no grant was sent");
  assert.equal(run.killed(), true, "the exact owned child was killed");
});

test("supervisor: a declined, throwing, or non-boolean owner decision never grants; the helper refuses at its wait", async () => {
  const spec = portableSpec() as WindowsJointLaunchFenceSpec;
  for (const ownerGrant of [
    () => false, () => { throw new Error("no"); }, () => Promise.reject(new Error("no")), () => "true" as never, async () => 1 as never,
  ] as WindowsJointLaunchFenceOwnerGrant[]) {
    const run = fakeHelper(spec);
    const result = await proveWindowsJointLaunchFence(spec, { ...OPTIONS, ownerGrant }, fakeProbe(run));
    assert.deepEqual(result, { status: "refused", reason: "declined", helper: "closed", helperStage: "auth-eof", helperRelease: "ok", kernelCode: "00000000" });
    assert.equal(run.lines.length, 0);
    assert.equal(run.stdinEnded(), true);
  }
});

test("supervisor: a hold that does not classify or match the pins is never offered to the owner", async () => {
  const spec = portableSpec() as WindowsJointLaunchFenceSpec;
  const tampered: Array<[string, (records: Record<string, unknown>[]) => void]> = [
    ["foreign image pin", (records) => { records[4]!.ino = "100000"; }],
    ["broadened lane file", (records) => {
      const evidence = records.at(-1)!.evidence as ReturnType<typeof evidenceFor>;
      evidence.aces.push(ace(AUTHENTICATED_USERS));
      evidence.daclAceCount += 1;
      evidence.daclAllowCount += 1;
    }],
    ["extra link on a lane file", (records) => { records.at(-1)!.links = 2; }],
    ["directory hash", (records) => { records[0]!.sha256 = "ab".repeat(32); }],
    ["unknown key", (records) => { records[0]!.extra = 1; }],
    ["unprotected state root", (records) => { (records[5]!.evidence as { daclProtected: boolean }).daclProtected = false; }],
  ];
  for (const [label, tamper] of tampered) {
    let asked = 0;
    const run = fakeHelper(spec, { held: () => [heldRecords(spec, tamper)] });
    const result = await proveWindowsJointLaunchFence(spec, { ...OPTIONS, ownerGrant: () => { asked += 1; return true; } }, fakeProbe(run));
    assert.equal(asked, 0, label);
    assert.equal(result.status, "refused", label);
    assert.equal(result.status === "refused" && result.reason, "unprovable", label);
    assert.equal(run.lines.length, 0, label);
  }
  // Two records before the decision (a buffered duplicate) refuse before the owner is asked.
  let asked = 0;
  const run = fakeHelper(spec, { held: () => [heldRecords(spec), heldRecords(spec)] });
  const result = await proveWindowsJointLaunchFence(spec, { ...OPTIONS, ownerGrant: () => { asked += 1; return true; } }, fakeProbe(run));
  assert.equal(asked, 0);
  assert.equal(result.status === "refused" && result.reason, "unprovable");
});

test("supervisor: a CHECKED record that differs from the hold, or a missing RELEASED record, is unprovable", async () => {
  const spec = portableSpec() as WindowsJointLaunchFenceSpec;
  const changed = heldRecords(spec, (records) => { records.at(-1)!.sha256 = "cd".repeat(32); }).replace(/^HELD /u, "CHECKED ");
  for (const script of [
    { checked: () => [changed] },
    { released: () => [] },
    { released: () => ["RELEASED N=1"] },
    { exit: 3 },
  ] as FakeScript[]) {
    const run = fakeHelper(spec, script);
    const result = await proveWindowsJointLaunchFence(spec, OPTIONS, fakeProbe(run));
    assert.equal(result.status, "refused", JSON.stringify(script));
    assert.equal(result.status === "refused" && result.reason, "unprovable", JSON.stringify(script));
  }
});

test("supervisor: cancel during the decision withholds the grant; a hung helper is killed at the budget", async () => {
  const spec = portableSpec() as WindowsJointLaunchFenceSpec;
  const controller = new AbortController();
  const run = fakeHelper(spec);
  let decisionSignal: AbortSignal | undefined;
  const result = await proveWindowsJointLaunchFence(spec, {
    ...OPTIONS,
    signal: controller.signal,
    ownerGrant: (_view, signal) => {
      decisionSignal = signal;
      setImmediate(() => controller.abort());
      return new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 200));
    },
  }, fakeProbe(run));
  assert.deepEqual(result, { status: "refused", reason: "cancelled", helper: "closed", helperStage: "auth-eof", helperRelease: "ok", kernelCode: "00000000" });
  assert.equal(run.lines.length, 0, "the late grant was never sent");
  assert.equal(decisionSignal?.aborted, true);

  const hung = fakeHelper(spec, { exit: "hang" });
  const started = performance.now();
  const late = await proveWindowsJointLaunchFence(spec, { ...OPTIONS, deadlineMs: 400 }, fakeProbe(hung));
  assert.ok(performance.now() - started < 1_500);
  assert.equal(late.status === "refused" && late.reason, "deadline");
  assert.equal(hung.killed(), true);

  const never = fakeHelper(spec);
  const expired = await proveWindowsJointLaunchFence(spec, { ...OPTIONS, deadlineMs: 400, ownerGrant: () => new Promise<boolean>(() => undefined) }, fakeProbe(never));
  assert.equal(expired.status === "refused" && expired.reason, "deadline");
  assert.equal(never.lines.length, 0);
});

test("exit code range, stage vocabulary, and stall marker are reserved", () => {
  assert.equal(WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT, WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 1);
  assert.equal(WINDOWS_JOINT_LAUNCH_FENCE_WATCHDOG_EXIT, WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 3);
  assert.ok(WINDOWS_JOINT_LAUNCH_FENCE_STALL_MARKER.startsWith("PRG-WJF1"));
  assert.equal(new Set(WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES).size, WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES.length);
  for (const stage of WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES) assert.match(stage, /^[a-z][a-z-]{0,40}$/u);
  // Every stage literal the helper source can emit is in the vocabulary
  // (object checks also in their `recheck-` form).
  const known = WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES as readonly string[];
  for (const match of WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE.matchAll(/JfRefuse '([a-z-]+)'/gu)) assert.ok(known.includes(match[1]!), match[1]);
  const objectStages = [...WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE.matchAll(/JfRefuse \(\$x\+'([a-z-]+)'\)/gu)].map((match) => match[1]!);
  assert.ok(objectStages.length >= 12);
  for (const stage of objectStages) {
    assert.ok(known.includes(stage), stage);
    assert.ok(known.includes(`recheck-${stage}`), `recheck-${stage}`);
  }
});

/* ------------------------------------------------------------------ native */

const policy = createPeerStatePermissionPolicy({ platform: "win32" });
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
    if (proveWindowsNativeMcpAncestry(canonical, policy) === "proven") return (verifiedParent = canonical);
  }
  return assert.fail("the unmodified policy proved neither the temporary directory nor LOCALAPPDATA");
}

interface NativeFixture {
  owned: string;
  imageDir: string;
  image: string;
  imageBytes: Buffer;
  root: string;
  lease: string;
  observer: string;
  review: string;
  mcp: string;
  /** Every lane file with its fixed content. */
  files: Map<string, Buffer>;
  /** Every lane directory. */
  dirs: string[];
  spec: WindowsJointLaunchFenceSpec;
}

function privateDir(path: string): void {
  assert.deepEqual(creator.createPrivateStateDirectory(path), { outcome: "created-protected" }, path);
}

function privateFile(path: string, content: Buffer): void {
  writeFileSync(path, "", { flag: "wx" });
  policy.protectCreatedFile(path);
  writeFileSync(path, content);
  policy.assertPrivateFile(path);
}

function pinOf(path: string): { path: string; dev: string; ino: string } {
  const stats = lstatSync(path, { bigint: true });
  return { path, dev: String(stats.dev), ino: String(stats.ino) };
}

function nativeFixture(t: { after(fn: () => void): void }, observerKind: "plugin" | "settings" = "plugin"): NativeFixture {
  const owned = join(provenParent(), `prg-wjf-${randomBytes(6).toString("hex")}`);
  privateDir(owned);
  t.after(() => {
    rmSync(owned, { recursive: true, force: true });
    assert.equal(existsSync(owned), false, "the owned fixture was removed");
  });
  assert.equal(realpathSync.native(owned), owned, "the owned directory is spelled canonically");
  const imageDir = join(owned, "image");
  privateDir(imageDir);
  const image = join(imageDir, "pinned.exe");
  const imageBytes = syntheticClaudeImage("fixture 0.0.0\n", "[]\n");
  writeFileSync(image, imageBytes, { flag: "wx" });
  const root = join(owned, "state");
  privateDir(root);
  const lease = join(root, "lease");
  privateDir(lease);
  const files = new Map<string, Buffer>();
  const dirs = [lease];
  const plugin = (dir: string, name: string): void => {
    privateDir(dir);
    dirs.push(dir);
    privateDir(join(dir, ".claude-plugin"));
    privateDir(join(dir, "hooks"));
    dirs.push(join(dir, ".claude-plugin"), join(dir, "hooks"));
    const manifest = Buffer.from(`{"name":"${name}","version":"0.0.0","description":"fixture"}\n`, "ascii");
    const hooks = Buffer.from("{\"hooks\":{}}\n", "ascii");
    privateFile(join(dir, ".claude-plugin", "plugin.json"), manifest);
    privateFile(join(dir, "hooks", "hooks.json"), hooks);
    files.set(join(dir, ".claude-plugin", "plugin.json"), manifest).set(join(dir, "hooks", "hooks.json"), hooks);
  };
  const observer = join(lease, observerKind === "plugin" ? "observer" : "observer.json");
  if (observerKind === "plugin") plugin(observer, "prg-observer-fixture");
  else {
    const settings = Buffer.from("{\"hooks\":{}}\n", "ascii");
    privateFile(observer, settings);
    files.set(observer, settings);
  }
  const review = join(lease, "review");
  plugin(review, "prg-review-fixture");
  const mcp = join(lease, "mcp.json");
  const mcpBytes = Buffer.from("{\"mcpServers\":{}}\n", "ascii");
  privateFile(mcp, mcpBytes);
  files.set(mcp, mcpBytes);
  const objects = [...dirs, ...files.keys()].map(pinOf);
  const imageStats = lstatSync(image, { bigint: true });
  const spec: WindowsJointLaunchFenceSpec = {
    image: { path: image, dev: String(imageStats.dev), ino: String(imageStats.ino), size: String(imageStats.size) },
    stateRoot: pinOf(root),
    lanes: {
      observer: { kind: observerKind, path: observer },
      review: { kind: "plugin", path: review },
      mcp: { kind: "mcp-config", path: mcp },
    },
    objects,
  };
  assert.ok(planWindowsJointLaunchFence(spec) !== null, "the native fixture spec is admitted");
  return { owned, imageDir, image, imageBytes, root, lease, observer, review, mcp, files, dirs, spec };
}

/** Options for the real helper: the module resolves the trusted interpreter and environment itself. */
function helperOptions(ownerGrant: WindowsJointLaunchFenceOwnerGrant, extra: Partial<WindowsJointLaunchFenceOptions> = {}): WindowsJointLaunchFenceOptions {
  assert.ok(resolveWindowsClaudePowerShell() !== undefined, "the trusted interpreter resolves on this host");
  assert.ok(buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE) !== undefined, "the allowlisted environment builds");
  return { deadlineMs: WINDOWS_JOINT_LAUNCH_FENCE_MAX_DEADLINE_MS, ownerGrant, ...extra };
}

interface ObservedChild {
  closed: boolean;
  done: Promise<void>;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  /** Every stdin write after the startup frame (the grant line, if any). */
  writes: string[];
  file: string;
}

/** The real helper spawn, observed only: exit, close, and every stdin write after the startup frame. */
function observed(): { spawn: WindowsJointLaunchFenceSpawn; allClosed: () => boolean; count: () => number; closedPromise: () => Promise<void>; children: ObservedChild[] } {
  const children: ObservedChild[] = [];
  const spawn: WindowsJointLaunchFenceSpawn = (file: string, args: readonly string[], options: SpawnOptions) => {
    const child = nodeSpawn(file, [...args], options);
    const entry: ObservedChild = { closed: false, done: Promise.resolve(), writes: [], file };
    entry.done = new Promise<void>((resolve) => child.once("close", () => { entry.closed = true; resolve(); }));
    child.once("exit", (code, signal) => { entry.exit = { code, signal }; });
    const stdin = child.stdin!;
    const write = stdin.write.bind(stdin) as (chunk: unknown, ...rest: unknown[]) => boolean;
    let first = true;
    (stdin as unknown as { write: (chunk: unknown, ...rest: unknown[]) => boolean }).write = (chunk, ...rest) => {
      if (!first) entry.writes.push(Buffer.isBuffer(chunk) ? chunk.toString("latin1") : String(chunk));
      first = false;
      return write(chunk, ...rest);
    };
    children.push(entry);
    return child;
  };
  return {
    spawn,
    allClosed: () => children.every((child) => child.closed),
    count: () => children.length,
    closedPromise: async () => { await Promise.all(children.map((child) => child.done)); },
    children,
  };
}

function attempt(action: () => void): string {
  try {
    action();
    return "succeeded";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "failed";
  }
}

function refusal(result: WindowsJointLaunchFenceResult): Extract<WindowsJointLaunchFenceResult, { status: "refused" }> {
  assert.equal(result.status, "refused", JSON.stringify(result));
  if (result.status !== "refused") throw new Error("unreachable");
  return result;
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

/**
 * Actual release proof, after the result: every held file now opens for
 * write and every held lane directory, the state root, and the image
 * directory can be renamed (and are renamed back) — impossible while any
 * helper handle without write/delete sharing remained open.
 */
function assertReleased(fixture: NativeFixture): void {
  for (const path of [fixture.image, ...fixture.files.keys()]) {
    assert.equal(attempt(() => closeSync(openSync(path, "r+"))), "succeeded", `write open after release: ${path}`);
  }
  for (const dir of [fixture.review, fixture.lease, fixture.root, fixture.imageDir]) {
    const moved = `${dir}-released`;
    assert.equal(attempt(() => renameSync(dir, moved)), "succeeded", `rename after release: ${dir}`);
    renameSync(moved, dir);
  }
}

test("native: the pinned image and all three lane trees are held jointly; reads succeed, writes and renames are refused, the recheck passes, and every handle is released", native, async (t) => {
  const fixture = nativeFixture(t);
  const spawn = observed();
  const outcomes: Record<string, string> = {};
  const reads: string[] = [];
  let decidedAt = 0;
  const started = performance.now();
  const result = await proveWindowsJointLaunchFence(fixture.spec, helperOptions((view) => {
    decidedAt = performance.now();
    assert.equal(view.objects.length, planWindowsJointLaunchFence(fixture.spec)!.entries.length);
    // Read allowed through the helper's READ sharing, for every held file and the image.
    for (const [path, bytes] of fixture.files) {
      assert.deepEqual(readFileSync(path), bytes, path);
      reads.push(path);
    }
    assert.deepEqual(readFileSync(fixture.image), fixture.imageBytes);
    reads.push(fixture.image);
    // Writes, appends, renames, and deletes are refused while all handles are held.
    for (const path of [fixture.image, ...fixture.files.keys()]) {
      outcomes[`write ${path}`] = attempt(() => closeSync(openSync(path, "r+")));
      outcomes[`append ${path}`] = attempt(() => appendFileSync(path, "x"));
      outcomes[`rename ${path}`] = attempt(() => renameSync(path, `${path}.moved`));
      outcomes[`unlink ${path}`] = attempt(() => unlinkSync(path));
    }
    for (const dir of [...fixture.dirs, fixture.root, fixture.imageDir]) {
      outcomes[`rename ${dir}`] = attempt(() => renameSync(dir, `${dir}-moved`));
    }
    return true;
  }), { spawn: spawn.spawn });
  const finished = performance.now();
  t.diagnostic(`held-handle attempts: ${JSON.stringify(Object.fromEntries(Object.entries(outcomes).map(([key, value]) => [key.replace(fixture.owned, "<owned>"), value])))}`);
  for (const [name, outcome] of Object.entries(outcomes)) assert.notEqual(outcome, "succeeded", name);
  assert.equal(reads.length, fixture.files.size + 1);
  assert.equal(result.status, "rechecked-and-released", JSON.stringify(result));
  if (result.status !== "rechecked-and-released") return;
  assert.equal(spawn.count(), 1);
  assert.equal(spawn.allClosed(), true, "the helper closed before the proof resolved");
  const plan = planWindowsJointLaunchFence(fixture.spec)!;
  assert.deepEqual(result.objects.map((object) => object.path), plan.entries.map((entry) => entry.path), "every object, root-first");
  assert.equal(result.objects[0]!.path, `${fixture.owned[0]}:\\`, "held from the drive root");
  const image = result.objects.find((object) => object.role === "image")!;
  assert.equal(image.ino, fixture.spec.image.ino);
  assert.equal(image.size, String(fixture.imageBytes.length));
  for (const object of result.objects.filter((entry) => entry.role === "lane-file")) {
    assert.equal(object.links, 1);
    assert.equal(object.sha256, createHash("sha256").update(fixture.files.get(object.path)!).digest("hex"), object.path);
  }
  assertReleased(fixture);
  t.diagnostic(`objects held: ${result.objects.length}; entry->HELD ${result.heldAfterMs.toFixed(0)} ms; decision at ${(decidedAt - started).toFixed(0)} ms; entry->helper close ${result.settledAfterMs.toFixed(0)} ms; total ${(finished - started).toFixed(0)} ms`);
});

test("native: the settings-file observer variant is held and rechecked", native, async (t) => {
  const fixture = nativeFixture(t, "settings");
  const started = performance.now();
  const result = await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => true));
  assert.equal(result.status, "rechecked-and-released", JSON.stringify(result));
  if (result.status === "rechecked-and-released") {
    assert.equal(result.objects.find((object) => object.path === fixture.observer)!.role, "lane-file");
    t.diagnostic(`settings variant: ${result.objects.length} objects; total ${(performance.now() - started).toFixed(0)} ms`);
  }
  assertReleased(fixture);
});

test("native: hard links made to a held lane file or to the held image at the grant are refused by the final recheck", native, async (t) => {
  for (const target of ["lane-file", "image"] as const) {
    const fixture = nativeFixture(t);
    const source = target === "image" ? fixture.image : fixture.mcp;
    // Outside every listed lane directory, so only the link count can reveal it.
    const alias = join(fixture.root, `alias-${target}`);
    let link = "";
    const result = await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => {
      link = attempt(() => linkSync(source, alias));
      return true;
    }));
    t.diagnostic(`${target} hard link at grant: ${link}`);
    assert.equal(link, "succeeded", "share modes do not exclude hard-link creation (measured)");
    const refused = refusal(result);
    assert.equal(refused.reason, "helper-refused");
    assert.equal(refused.helperStage, "recheck-links");
    assert.equal(refused.helperRelease, "ok");
    assert.equal(refused.helper, "closed");
    unlinkSync(alias);
    assertReleased(fixture);
  }
});

test("native: a descriptor broadened at the grant on a lane file, a lane directory, or the state root is refused by the final recheck", native, async (t) => {
  for (const which of ["file", "dir", "root"] as const) {
    const fixture = nativeFixture(t);
    const target = which === "file" ? fixture.mcp : which === "dir" ? fixture.review : fixture.root;
    let changed = false;
    const result = await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => {
      changed = broaden(target, "(R)");
      return true;
    }));
    t.diagnostic(`${which} descriptor broadened at grant: ${changed}`);
    assert.equal(changed, true, "share modes do not exclude a descriptor write (measured)");
    const refused = refusal(result);
    assert.equal(refused.helperStage, "recheck-descriptor", which);
    assert.equal(refused.helperRelease, "ok");
    assertReleased(fixture);
  }
});

test("native: a broadened descriptor before the hold is never offered to the owner", native, async (t) => {
  const fixture = nativeFixture(t);
  assert.equal(broaden(fixture.mcp, "(R)"), true);
  let asked = 0;
  const result = refusal(await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => { asked += 1; return true; })));
  assert.equal(asked, 0);
  assert.equal(result.reason, "unprovable");
  assert.equal(result.helperStage, "auth-eof", "the helper refused at its wait after Node withheld the grant");
  assert.equal(result.helperRelease, "ok");
  assertReleased(fixture);
});

test("native: a new child name in a held lane directory is not prevented, and the final listing refuses it", native, async (t) => {
  const fixture = nativeFixture(t);
  let created = "";
  const result = await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => {
    created = attempt(() => writeFileSync(join(fixture.review, "extra.json"), "{}", { flag: "wx" }));
    return true;
  }));
  t.diagnostic(`child created inside held lane directory: ${created}`);
  assert.equal(created, "succeeded", "directory sharing is not a child-name exclusion");
  assert.equal(refusal(result).helperStage, "recheck-children");
  assertReleased(fixture);
});

test("native: a stale identity pin, a case alias, and a junction are refused before any decision", native, async (t) => {
  // Stale pin: same bytes, different object at the pinned path.
  const stale = nativeFixture(t);
  const bytes = readFileSync(stale.mcp);
  // Moved outside every listed lane directory, so only the pin can reveal it.
  renameSync(stale.mcp, join(stale.root, "mcp.json.old"));
  writeFileSync(stale.mcp, "", { flag: "wx" });
  policy.protectCreatedFile(stale.mcp);
  writeFileSync(stale.mcp, bytes);
  // Case alias of a component whose parent (the state root) is not listed.
  const alias = nativeFixture(t);
  const aliasLease = join(alias.root, "LEASE");
  const aliasSpec = JSON.parse(JSON.stringify(alias.spec).split(alias.lease.replaceAll("\\", "\\\\")).join(aliasLease.replaceAll("\\", "\\\\"))) as WindowsJointLaunchFenceSpec;
  // Junction standing in for the lease directory.
  const junctioned = nativeFixture(t);
  const junction = join(junctioned.root, "junction");
  symlinkSync(junctioned.lease, junction, "junction");
  const junctionSpec = JSON.parse(JSON.stringify(junctioned.spec).split(junctioned.lease.replaceAll("\\", "\\\\")).join(junction.replaceAll("\\", "\\\\"))) as WindowsJointLaunchFenceSpec;
  for (const [label, spec, stage] of [
    ["stale pin", stale.spec, "pin"],
    ["case alias", aliasSpec, "final-path"],
    ["junction", junctionSpec, "reparse"],
  ] as const) {
    let asked = 0;
    const result = refusal(await proveWindowsJointLaunchFence(spec, helperOptions(() => { asked += 1; return true; })));
    assert.equal(asked, 0, label);
    assert.equal(result.reason, "helper-refused", label);
    assert.equal(result.helperStage, stage, label);
    assert.equal(result.helperRelease, "ok", label);
  }
  unlinkSync(junction);
  for (const fixture of [alias, junctioned]) assertReleased(fixture);
});

test("native: a declined grant, a cancel during the decision, a cancel after the grant, and an expired decision all refuse and release", native, async (t) => {
  {
    const fixture = nativeFixture(t);
    const result = refusal(await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => false)));
    assert.deepEqual([result.reason, result.helperStage, result.helperRelease, result.helper], ["declined", "auth-eof", "ok", "closed"]);
    assertReleased(fixture);
  }
  {
    const fixture = nativeFixture(t);
    const controller = new AbortController();
    const result = refusal(await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => {
      controller.abort();
      return true;
    }, { signal: controller.signal })));
    assert.deepEqual([result.reason, result.helperStage, result.helperRelease, result.helper], ["cancelled", "auth-eof", "ok", "closed"]);
    assertReleased(fixture);
  }
  {
    const fixture = nativeFixture(t);
    const controller = new AbortController();
    const spawn = observed();
    let stalled = false;
    const result = refusal(await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => true, { signal: controller.signal }), {
      spawn: spawn.spawn,
      stall: { at: "after-grant", ms: 4_000 },
      onStall: () => { stalled = true; controller.abort(); },
    }));
    assert.equal(stalled, true, "the abort arrived after the grant was consumed");
    assert.equal(result.reason, "cancelled");
    await spawn.closedPromise();
    assert.equal(spawn.allClosed(), true, "the killed helper closed");
    assertReleased(fixture);
  }
  {
    // Expiry while the owner decision is pending and every handle is held.
    const fixture = nativeFixture(t);
    const spawn = observed();
    const deadlineMs = 8_000;
    const started = performance.now();
    let viewSize = 0;
    let heldWrite = "";
    let decisionAborted = false;
    let lateGrantAt = 0;
    let lateGrant: Promise<void> = Promise.resolve();
    const result = refusal(await proveWindowsJointLaunchFence(fixture.spec, helperOptions((view, signal) => {
      viewSize = view.objects.length;
      heldWrite = attempt(() => closeSync(openSync(fixture.mcp, "r+")));
      signal.addEventListener("abort", () => { decisionAborted = true; });
      // A grant that arrives after the kill point (deadline - 400 ms) but before the deadline.
      const answer = new Promise<boolean>((resolve) => setTimeout(() => {
        lateGrantAt = performance.now() - started;
        resolve(true);
      }, Math.max(0, started + deadlineMs - 200 - performance.now())));
      lateGrant = answer.then(() => undefined);
      return answer;
    }, { deadlineMs }), { spawn: spawn.spawn }));
    const elapsed = performance.now() - started;
    await lateGrant;
    await spawn.closedPromise();
    const child = spawn.children[0]!;
    t.diagnostic(`expired decision: HELD reached with ${viewSize} objects, write while held: ${heldWrite}; settled after ${elapsed.toFixed(0)} ms (deadline ${deadlineMs} ms); late grant answered at ${lateGrantAt.toFixed(0)} ms; helper exit ${JSON.stringify(child.exit)}; stdin writes after the frame: ${child.writes.length}; result ${JSON.stringify(result)}`);
    assert.equal(viewSize, planWindowsJointLaunchFence(fixture.spec)!.entries.length, "every object was held when the owner was asked");
    assert.notEqual(heldWrite, "succeeded", "the handles were held while the decision was pending");
    assert.equal(result.reason, "deadline");
    assert.ok(elapsed <= deadlineMs + 250, "settled by the deadline fixed at entry");
    assert.equal(decisionAborted, true, "the pending decision was aborted");
    assert.ok(lateGrantAt > deadlineMs - 400, "the grant arrived after the kill point");
    assert.equal(child.writes.some((line) => line.includes("AUTH")), false, "no late grant was sent");
    assert.equal(child.closed, true);
    assertReleased(fixture);
  }
});

test("native: a failed explicit close is reported as a failed release, on the success path and on a refusal path", native, async (t) => {
  for (const [label, grant, stage] of [["after the recheck", true, "release"], ["after a declined grant", false, "auth-eof"]] as const) {
    const fixture = nativeFixture(t);
    const spawn = observed();
    const result = refusal(await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => grant), { spawn: spawn.spawn, closeFault: true }));
    await spawn.closedPromise();
    t.diagnostic(`${label}: ${JSON.stringify(result)}; helper exit ${JSON.stringify(spawn.children[0]!.exit)}`);
    assert.equal(result.helperStage, stage, label);
    assert.equal(result.helperRelease, "failed", label);
    assert.equal(result.helper, "closed", label);
    assert.deepEqual(spawn.children[0]!.exit, { code: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT, signal: null }, label);
    // Every real handle was still closed despite the injected failing entry.
    assertReleased(fixture);
  }
});

test("native: a parent blocked past its kill point cannot extend the hold; with a capped pause or a blocked native call, the held set is released by the helper itself before the parent can run", native, async (t) => {
  for (const at of ["after-grant", "after-grant-blocked-io"] as const) {
    const fixture = nativeFixture(t);
    const spawn = observed();
    const deadlineMs = 8_000;
    const started = performance.now();
    let blockedUntil = 0;
    let writeWhileParentBlocked = "not attempted";
    const result = refusal(await proveWindowsJointLaunchFence(fixture.spec, helperOptions(() => true, { deadlineMs }), {
      spawn: spawn.spawn,
      stall: { at, ms: 60_000 },
      onStall: () => {
        // The parent's event loop is blocked across its kill point and its
        // deadline: neither timer can run, so only the helper can end the hold.
        blockedUntil = started + deadlineMs + 2_500;
        while (performance.now() < blockedUntil) { /* delayed parent */ }
        // Still inside the blocked callback: the kill timer has not run yet.
        writeWhileParentBlocked = attempt(() => closeSync(openSync(fixture.mcp, "r+")));
      },
    }));
    await spawn.closedPromise();
    const exit = spawn.children[0]!.exit;
    t.diagnostic(`${at}: write open while the parent was still blocked: ${writeWhileParentBlocked}; helper exit ${JSON.stringify(exit)}; result ${JSON.stringify(result)}; total ${(performance.now() - started).toFixed(0)} ms`);
    assert.ok(blockedUntil > 0, "the helper reached the pause holding the consumed grant");
    assert.equal(writeWhileParentBlocked, "succeeded", "the held set was released before the parent could kill the helper");
    assert.equal(result.reason, "deadline");
    assert.equal(exit?.signal, null, "the helper ended itself; it was not killed");
    if (at === "after-grant-blocked-io") {
      assert.equal(exit?.code, WINDOWS_JOINT_LAUNCH_FENCE_WATCHDOG_EXIT, "only the watchdog can end a blocked native call");
    } else {
      // The capped pause and the watchdog share the cutoff; either self-exit is correct.
      assert.ok(exit?.code === WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT || exit?.code === WINDOWS_JOINT_LAUNCH_FENCE_WATCHDOG_EXIT, String(exit?.code));
    }
    assertReleased(fixture);
  }
});

test("native: a pinned image that is the trusted helper interpreter, by path or by identity, is refused before any spawn", native, async (t) => {
  const fixture = nativeFixture(t);
  const interpreter = resolveWindowsClaudePowerShell();
  assert.ok(interpreter !== undefined);
  const stats = statSync(interpreter, { bigint: true });
  const byPath: WindowsJointLaunchFenceSpec = { ...fixture.spec, image: { path: interpreter, dev: String(stats.dev), ino: String(stats.ino), size: String(stats.size) } };
  const byIdentity: WindowsJointLaunchFenceSpec = { ...fixture.spec, image: { ...fixture.spec.image, dev: String(stats.dev), ino: String(stats.ino) } };
  for (const [label, spec] of [["by path", byPath], ["by identity", byIdentity]] as const) {
    assert.ok(planWindowsJointLaunchFence(spec) !== null, `${label}: the spec alone is admissible, so only the helper check refuses it`);
    let asked = 0;
    const result = await proveWindowsJointLaunchFence(spec, helperOptions(() => { asked += 1; return true; }), { spawn: noSpawn() });
    assert.deepEqual(result, { status: "refused", reason: "invalid-request", helper: "not-started" }, label);
    assert.equal(asked, 0, label);
  }
});
