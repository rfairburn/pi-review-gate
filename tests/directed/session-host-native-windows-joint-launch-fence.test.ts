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
 * proves, holding a synthetic PE image and an exact state root with three
 * lane trees whose files are protected by the unmodified file protector.
 * Content is fixed nonsecret JSON. No provider, account, token, route store,
 * lease, launcher, or global setting is involved, nothing outside the owned
 * directory is modified, and the owned directory is removed after each case.
 *
 * The query-only cases (`native: ...`) exercise the unchanged production
 * helper: the synthetic image is held as a file and NEVER executed.
 *
 * The test-only fixture cases (`fixture ...` portable, `native fixture: ...`
 * native) use the private helper `tests/native-windows-joint-suspended-fixture.ts`,
 * which reuses that helper's sealed prefix in the same process and DOES create
 * the synthetic image suspended: the positive case resumes and executes it once
 * (it only writes an owned sentinel to a private pipe and exits 0); the veto
 * case terminates it without ever resuming it. Only the shared generated
 * synthetic PE (`tests/native-windows-claude-synthetic-image.ts`) is ever
 * created; no real Claude executable, provider, or credential is involved.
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
import {
  SUSPENDED_FIXTURE_CLEANUP_MS,
  SUSPENDED_FIXTURE_MAX_DEADLINE_MS,
  SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT,
  SUSPENDED_FIXTURE_STAGES,
  SUSPENDED_FIXTURE_SUFFIX_TEMPLATE,
  SUSPENDED_FIXTURE_VETOED_EXIT,
  composeSuspendedFixtureLaunch,
  observeGenuinePromiseRejection,
  runSuspendedFixture,
  spliceSuspendedFixtureSource,
  suspendedFixtureArtifacts,
  suspendedFixtureVote,
  type SuspendedFixtureLaunch,
  type SuspendedFixtureOptions,
  type SuspendedFixtureResult,
  type SuspendedFixtureView,
} from "../native-windows-joint-suspended-fixture";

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

function nativeFixture(
  t: { after(fn: () => void): void },
  observerKind: "plugin" | "settings" = "plugin",
  syntheticImage: Buffer = syntheticClaudeImage("fixture 0.0.0\n", "[]\n"),
): NativeFixture {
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
  const imageBytes = syntheticImage;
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

/* ------------------------- test-only fixture: one held set across one suspended create and one resume */

const FIXTURE_SENTINEL = "0123456789abcdef";
const FIXTURE_ART = suspendedFixtureArtifacts(FIXTURE_SENTINEL);
const FIXTURE_CLIENT = "CLIENT PID=4321 CT=133000000000000000 SUSPEND=1 JOB=1 TOTAL=1";

function fixtureSpec(): WindowsJointLaunchFenceSpec {
  const spec = portableSpec();
  spec.image.size = String(FIXTURE_ART.image.length);
  return spec as WindowsJointLaunchFenceSpec;
}

/** A HELD record whose image object carries the fixture image's full length and digest. */
function fixtureHeld(spec: WindowsJointLaunchFenceSpec, tamper?: (records: Record<string, unknown>[]) => void): string {
  const imageAt = planWindowsJointLaunchFence(spec)!.entries.findIndex((entry) => entry.role === "image");
  return heldRecords(spec, (records) => {
    const image = records[imageAt]!;
    image.size = String(FIXTURE_ART.image.length);
    image.sha256 = FIXTURE_ART.imageSha256;
    (image.evidence as { fileLength: number }).fileLength = FIXTURE_ART.image.length;
    tamper?.(records);
  });
}

interface FixtureFakeContext {
  nonce: string;
  heldBody: string;
  /** The native resume cutoff the fake reads back from the rendered source. */
  resumeEndQpc: number;
  count: number;
}

interface FixtureFakeStep {
  lines: string[];
  exit?: number | "hang";
}

interface FixtureFakeScript {
  held?: (spec: WindowsJointLaunchFenceSpec) => string[];
  afterCreate?: (ctx: FixtureFakeContext) => FixtureFakeStep;
  afterDecision?: (ctx: FixtureFakeContext, decision: "grant" | "veto") => FixtureFakeStep;
}

interface FixtureFakeRun {
  spawn: WindowsJointLaunchFenceSpawn;
  /** Every stdin line after the startup frame. */
  lines: string[];
  ended: () => boolean;
  killed: () => boolean;
  source: () => string;
}

function settledLine(kind: string, stage: string, resumed: 0 | 1, child: string, job = "empty", check = "skipped", release = "ok"): string {
  return `SETTLED ${kind} ${stage} RESUMED=${resumed} COUNT=${resumed} CHILD=${child} JOB=${job} CHECK=${check} RELEASE=${release} CODE=00000000`;
}

/** The exact veto settlement: the final held recheck (CHECKED, byte-identical to HELD) before `SETTLED vetoed ... CHECK=ok`. */
function vetoedTail(ctx: FixtureFakeContext): string[] {
  return [ctx.heldBody.replace(/^HELD /u, "CHECKED "), settledLine("vetoed", "decide", 0, "terminated", "empty", "ok")];
}

function grantedTail(ctx: FixtureFakeContext, resumedAt = ctx.resumeEndQpc - 5_000): string[] {
  return [
    `RESUMED PID=4321 CT=133000000000000000 PREV=1 COUNT=1 T=${resumedAt.toFixed(3)}`,
    `EXITED CODE=0 BYTES=${FIXTURE_ART.stdout.length} OUT=${FIXTURE_ART.stdoutSha256} JOB=empty TOTAL=1`,
    ctx.heldBody.replace(/^HELD /u, "CHECKED "),
    `RELEASED N=${ctx.count}`,
  ];
}

/** A scripted fake of the composed fixture helper; it never touches the filesystem or starts anything. */
function fixtureFake(spec: WindowsJointLaunchFenceSpec, script: FixtureFakeScript = {}): FixtureFakeRun {
  const lines: string[] = [];
  let ended = false;
  let killed = false;
  let source = "";
  const count = planWindowsJointLaunchFence(spec)!.entries.length;
  const spawn: WindowsJointLaunchFenceSpawn = () => {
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
    (child as { kill: () => boolean }).kill = () => { killed = true; close(null, "SIGTERM"); return true; };
    (child as { unref: () => void }).unref = () => undefined;
    const ctx: FixtureFakeContext = { nonce: "", heldBody: "", resumeEndQpc: 0, count };
    const write = (bodies: string[]): void => {
      if (bodies.length > 0) stdout.write(bodies.map((body) => `PRG-WJF1 ${ctx.nonce} ${body}\n`).join(""));
    };
    const step = (result: FixtureFakeStep): void => {
      write(result.lines);
      if (result.exit !== undefined && result.exit !== "hang") close(result.exit, null);
    };
    let buffer = "";
    let frameDone = false;
    let phase: "create" | "decide" | "done" = "create";
    let decisionLine: string | undefined;
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("ascii");
      if (!frameDone) {
        const header = /^PRG-WJF1 ([0-9]{8})\n/u.exec(buffer);
        if (header === null || buffer.length < header[0].length + Number(header[1])) return;
        source = buffer.slice(header[0].length, header[0].length + Number(header[1]));
        buffer = buffer.slice(header[0].length + Number(header[1]));
        frameDone = true;
        ctx.nonce = /\$Nonce='([0-9a-f]{32})'/u.exec(source)![1]!;
        ctx.resumeEndQpc = Number(/\$CutoffMs=\[double\]'([0-9.]+)'/u.exec(source)![1]) - SUSPENDED_FIXTURE_CLEANUP_MS;
        const held = script.held?.(spec) ?? [fixtureHeld(spec)];
        ctx.heldBody = held[held.length - 1] ?? "";
        write(held);
      }
      let newline = buffer.indexOf("\n");
      while (newline >= 0 && !closed) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        lines.push(line);
        if (phase === "create") {
          if (line !== suspendedFixtureVote("AUTH", "CREATE", ctx.nonce, ctx.heldBody)) {
            write(["REFUSED auth-mismatch RELEASE=ok CODE=00000000"]);
            close(WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT, null);
            return;
          }
          phase = "decide";
          step(script.afterCreate?.(ctx) ?? { lines: [FIXTURE_CLIENT] });
        } else if (phase === "decide" && decisionLine === undefined) {
          decisionLine = line;
        } else {
          phase = "done";
          write([settledLine("refused", "fixture-residual", 0, "terminated")]);
          close(SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT, null);
          return;
        }
        newline = buffer.indexOf("\n");
      }
    });
    stdin.on("finish", () => {
      ended = true;
      if (closed) return;
      if (phase === "create") {
        write(["REFUSED auth-eof RELEASE=ok CODE=00000000"]);
        close(WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT, null);
        return;
      }
      if (phase !== "decide") return;
      phase = "done";
      const grant = suspendedFixtureVote("AUTH", "RESUME", ctx.nonce, FIXTURE_CLIENT);
      const veto = suspendedFixtureVote("VETO", "RESUME", ctx.nonce, FIXTURE_CLIENT);
      if (decisionLine !== grant && decisionLine !== veto) {
        write([settledLine("refused", decisionLine === undefined ? "fixture-decide-eof" : "fixture-decide-mismatch", 0, "terminated")]);
        close(SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT, null);
        return;
      }
      const decision = decisionLine === grant ? "grant" : "veto";
      step(script.afterDecision?.(ctx, decision) ?? (decision === "grant"
        ? { lines: grantedTail(ctx), exit: 0 }
        : { lines: vetoedTail(ctx), exit: SUSPENDED_FIXTURE_VETOED_EXIT }));
    });
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  return { spawn, lines, ended: () => ended, killed: () => killed, source: () => source };
}

const fixtureProbe = (run: FixtureFakeRun) => ({ platform: "win32" as const, spawn: run.spawn, helperHost: FAKE_HOST });
const fixtureOptions = (decide: SuspendedFixtureOptions["decide"] = () => true): SuspendedFixtureOptions => ({ deadlineMs: 10_000, sentinel: FIXTURE_SENTINEL, decide });

test("fixture artifacts: the only image is the known synthetic PE, selected by a 16-hex sentinel, read whole through the held prefix", () => {
  assert.ok(FIXTURE_ART.image.length >= 64 && FIXTURE_ART.image.length <= 64 * 1024);
  assert.deepEqual(FIXTURE_ART.image, syntheticClaudeImage(`prg-wjf-sentinel ${FIXTURE_SENTINEL}\n`, "[]\n"));
  assert.equal(FIXTURE_ART.stdout.toString("ascii"), `prg-wjf-sentinel ${FIXTURE_SENTINEL}\n`);
  assert.equal(FIXTURE_ART.imageSha256, createHash("sha256").update(FIXTURE_ART.image).digest("hex"));
  for (const bad of ["", "0123456789ABCDEF", "0123456789abcde", "../x", 7 as never]) assert.throws(() => suspendedFixtureArtifacts(bad));
});

test("fixture composition: the sealed production prefix is reused byte-for-byte at one pinned boundary, with re-pinned bootstrap length and SHA", () => {
  const spec = fixtureSpec();
  const plan = planWindowsJointLaunchFence(spec)!;
  const nonce = "b".repeat(32);
  const launch = composeSuspendedFixtureLaunch(PS_PATH, spec, 9_000, nonce, 123_456.5, FIXTURE_SENTINEL);
  // The builder takes only a sentinel: a supplied artifact object (caller-chosen pins) is refused before rendering.
  assert.throws(() => composeSuspendedFixtureLaunch(PS_PATH, spec, 9_000, nonce, 123_456.5, FIXTURE_ART as never), /sentinel/u);
  assert.throws(() => composeSuspendedFixtureLaunch(PS_PATH, spec, 9_000, nonce, 123_456.5, "'+(evil)+'"), /sentinel/u);
  const base = buildWindowsJointLaunchFenceLaunch(PS_PATH, plan, 9_000, nonce, undefined, 123_456.5);
  assert.equal(launch.baseSource, base.source, "composed from the unchanged production render");
  const boundary = "\nJfAwait 'RECHECK' $Line\n";
  const prefix = base.source.slice(0, base.source.indexOf(boundary));
  assert.ok(launch.source.startsWith(`${prefix}\n`), "every open, check, watchdog, and the HELD emission are kept byte-for-byte");
  assert.equal(launch.source.includes("JfAwait 'RECHECK'"), false, "the published recheck edge is not reachable");
  assert.equal(launch.source.split("JfAwait 'CREATE' $Line").length - 1, 1, "one CREATE vote over the exact HELD line");
  // The startup frame pins the composed source; the bootstrap pins its length and SHA.
  const sha = createHash("sha256").update(launch.source, "ascii").digest("hex");
  assert.deepEqual(launch.startupFrame, Buffer.concat([Buffer.from(`PRG-WJF1 ${String(launch.source.length).padStart(8, "0")}\n`, "ascii"), Buffer.from(launch.source, "ascii")]));
  const bootstrap = Buffer.from(launch.args[4]!, "base64").toString("utf16le");
  const baseBootstrap = Buffer.from(base.args[4]!, "base64").toString("utf16le");
  assert.ok(bootstrap.includes(`if($BootLen -ne ${launch.source.length}){JfBootFail 55}`));
  assert.ok(bootstrap.includes(`-cne '${sha}'){JfBootFail 57}`));
  const baseSha = createHash("sha256").update(base.source, "ascii").digest("hex");
  assert.equal(
    bootstrap,
    baseBootstrap.replace(`-ne ${base.source.length})`, `-ne ${launch.source.length})`).replace(baseSha, sha),
    "only the two pins differ from the production bootstrap",
  );
  assert.deepEqual(launch.args.slice(0, 4), base.args.slice(0, 4));
  assert.equal(launch.file, base.file);
  assert.equal(launch.cwd, base.cwd);
  // The funnel replaces the refusal path BEFORE the interop, the CREATE vote, any job, or any create.
  const source = launch.source;
  const funnel = source.indexOf("function JfRefuse([string]$stage){if($JxS.Rechecking)");
  // PowerShell variables are case-insensitive and dynamically scoped: no suffix local may shadow the prefix's
  // interop types or zero handle that `JfState`/`JfRelease` read (measured: a local `$t` broke `$T::NtQueryDirectoryFile`).
  assert.deepEqual(SUSPENDED_FIXTURE_SUFFIX_TEMPLATE.match(/\$(?:k|a|t|z)=/giu), null);
  assert.ok(funnel > prefix.length, "the funnel is part of the suffix");
  for (const later of ["DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgJx')", "JfAwait 'CREATE' $Line", "$JX::CreateJobObjectW(", "$JX::CreateProcessW("]) {
    assert.ok(source.indexOf(later) > funnel, later);
  }
  // One open call in total (the prefix's): nothing is reopened by path; no PID/handle reopen API at all.
  assert.equal(source.split("CreateFileW(").length - 1, 1);
  for (const forbidden of [
    "OpenProcess", "OpenThread", "DuplicateHandle", "ShellExecute", "WinExec", "Start-Process", "Invoke-Expression", "Add-Type",
    "WriteFile", "DeleteFile", "MoveFile", "SetSecurityInfo", "SetFileInformationByHandle", "LoadLibrary", "-EncodedCommand",
  ]) {
    assert.equal(source.slice(prefix.length).includes(forbidden), false, forbidden);
  }
  // Exactly one create, suspended, job-listed, one-entry handle list, canonical app path, fixed command line.
  assert.equal(source.split("$JX::CreateProcessW(").length - 1, 1);
  // CREATE_SUSPENDED | DETACHED_PROCESS | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT: no console host joins the job.
  assert.ok(source.includes("$JxMade=$JX::CreateProcessW((JfW $JxImg),(JfW $JxCmd),$Z,$Z,$true,0x0008040C,$JxEnv,$null,$JxSi,$JxPi)"));
  assert.ok(source.includes("$JxCmd='\"'+$JxImg+'\" --version'"));
  assert.ok(source.includes("[IntPtr]0x2000D,$jl,[IntPtr]8") && source.includes("[IntPtr]0x20002,$hb,[IntPtr]8"));
  assert.ok(source.includes("[BitConverter]::ToUInt32($JxLimR,16) -eq 0x2000"), "KILL_ON_JOB_CLOSE read back");
  // Full held recheck immediately before the create, before the resume, and before the release.
  const order = (a: string, b: string): void => assert.ok(source.indexOf(a) >= 0 && source.indexOf(a) < source.indexOf(b), `${a} < ${b}`);
  order("$JxAl=JxAttr $JxS.Wr", "$JxR1=JxRecheckAll");
  order("$JxR1=JxRecheckAll", "$JxS.Maybe=$true");
  order("$JxS.Maybe=$true", "$JxMade=$JX::CreateProcessW(");
  order("$JxDecision=JxDecide $JxClient", "$JxR2=JxRecheckAll");
  order("$JxR2=JxRecheckAll", "$JxA2=JxAdmit");
  order("$JxA2=JxAdmit", "$JX::ResumeThread($JxS.T)");
  order("$JX::ResumeThread($JxS.T)", "$JxR3=JxRecheckAll");
  order("$JxR3=JxRecheckAll", "if(-not (JfRelease)){JfRefuse 'release'}");
  assert.equal(source.split("$JX::ResumeThread(").length - 1, 1, "exactly one resume call site");
  // A veto settles the child, then rechecks every held object and emits CHECKED, before the release and the receipt.
  const settle = source.slice(source.indexOf("function JxSettle("), source.indexOf("function JfRefuse([string]$stage){if($JxS.Rechecking)"));
  const inSettle = (a: string, b: string): void => assert.ok(settle.indexOf(a) >= 0 && settle.indexOf(a) < settle.indexOf(b), `settle: ${a} < ${b}`);
  inSettle("$JxTd=JxTeardown", "if($kind -ceq 'vetoed'){$JxS.Rechecking=$true");
  inSettle("$rs=JxRecheckAll", "if($chk -ceq 'ok'){try{JfLine $cl}");
  inSettle("if($chk -ceq 'ok'){try{JfLine $cl}", "try{[void](JfRelease)}");
  inSettle("if($chk -cne 'ok'){$kind='refused';$stage=$JxS.RecheckStage}", "try{[void](JfRelease)}");
  inSettle("try{[void](JfRelease)}", "' CHECK='+$chk+'");
  assert.ok(source.includes("if($JxS.Rechecking){$JxS.RecheckStage=$stage;throw 'jx-recheck'}"), "a refusal during the veto recheck is caught, not an exit before release");
  assert.ok(source.includes("if($JxPrev -ne 1){JxSettle 'uncertain' 'fixture-resume'}"));
  assert.ok(source.includes("if((JxSuspend $JxS.T) -cne '1'){return 'not-suspended'}"));
  assert.ok(source.includes("if($task.Result -ne 0){JfRefuse 'fixture-residual'}"), "control sealed at EOF before the resume");
  assert.ok(source.includes("$JxS.Maybe -and -not $JxS.Created"), "a create that may have happened is never reported not-created");
  assert.ok(source.includes(`$st.F.S -ceq '${FIXTURE_ART.image.length}' -and $st.Sha -ceq '${FIXTURE_ART.imageSha256}'`));
  assert.ok(source.includes(`$JxOut.Length -ne ${FIXTURE_ART.stdout.length} -or $JxOsha -cne '${FIXTURE_ART.stdoutSha256}'`));
  // The splice refuses an ambiguous or missing boundary and a changed tail.
  assert.throws(() => spliceSuspendedFixtureSource(base.source.replace(boundary, "\n"), "x"));
  assert.throws(() => spliceSuspendedFixtureSource(`${base.source}${boundary}exit 0`, "x"));
  assert.throws(() => spliceSuspendedFixtureSource(base.source.replace("JfStall 'after-grant'", "JfStall 'other'"), "x"));
  assert.throws(() => spliceSuspendedFixtureSource(base.source.replace("JfLine $Line\nJfAwait", "JfAwait"), "x"));
});

test("fixture composition: only a spec is re-planned canonically; structural plans, forged pins, and wrong image sizes are refused before rendering", () => {
  const spec = fixtureSpec();
  const plan = planWindowsJointLaunchFence(spec)!;
  const nonce = "c".repeat(32);
  const compose = (input: unknown, sentinel: string = FIXTURE_SENTINEL): SuspendedFixtureLaunch =>
    composeSuspendedFixtureLaunch(PS_PATH, input as WindowsJointLaunchFenceSpec, 9_000, nonce, 123_456.5, sentinel);
  const imageAt = plan.entries.findIndex((entry) => entry.role === "image");
  const withImagePin = (pin: Record<string, string>) => ({
    entries: plan.entries.map((entry, index) => (index === imageAt ? { ...entry, pin: { ...entry.pin, ...pin } } : entry)),
  });
  // An already-validated canonical plan object, a structural copy of it, and plans carrying literal-injecting pins
  // are all caller-chosen plans: never rendered.
  for (const [label, input] of [
    ["canonical plan object", plan],
    ["structural plan copy", { entries: plan.entries.map((entry) => ({ ...entry })) }],
    ["structural plan with forged size pin", withImagePin({ size: "'+(evil)+'" })],
    ["structural plan with forged dev pin", withImagePin({ dev: "1'+(evil)+'" })],
    ["structural plan with forged ino pin", withImagePin({ ino: "'+(evil)+'" })],
    ["plan-shaped spec", { ...spec, entries: plan.entries }],
    ["spec with forged dev pin", { ...spec, image: { ...spec.image, dev: "'+(evil)+'" } }],
    ["spec with forged size pin", { ...spec, image: { ...spec.image, size: `${FIXTURE_ART.image.length}'+(evil)+'` } }],
    ["proxied spec", new Proxy(spec, {})],
  ] as const) {
    assert.throws(() => compose(input), /^Error: plan$/u, label);
  }
  // The canonical plan must pin exactly the known synthetic PE's length; any other (even valid) size is refused.
  for (const size of [String(FIXTURE_ART.image.length + 1), String(FIXTURE_ART.image.length - 1), portableSpec().image.size]) {
    assert.throws(() => compose({ ...spec, image: { ...spec.image, size } }), /^Error: image size$/u, size);
  }
  // A sentinel is validated before the spec; forged synthetic bytes are never an input.
  assert.throws(() => compose(spec, FIXTURE_ART.image as never), /sentinel/u);
  assert.throws(() => compose(plan, "nope"), /sentinel/u);
  // The positive known-source output: the canonical plan's render, pinned to artifacts derived from the sentinel only.
  const launch = compose(spec);
  const base = buildWindowsJointLaunchFenceLaunch(PS_PATH, plan, 9_000, nonce, undefined, 123_456.5);
  assert.equal(launch.baseSource, base.source);
  assert.deepEqual(compose(JSON.parse(JSON.stringify(spec))), launch, "deterministic from the spec alone");
  assert.ok(launch.source.includes(`$st.F.S -ceq '${FIXTURE_ART.image.length}' -and $st.Sha -ceq '${FIXTURE_ART.imageSha256}'`));
  assert.ok(launch.source.includes(`$JxOut.Length -ne ${FIXTURE_ART.stdout.length} -or $JxOsha -cne '${FIXTURE_ART.stdoutSha256}'`));
  assert.equal(launch.source.includes("evil"), false);
  const other = suspendedFixtureArtifacts("fedcba9876543210");
  if (other.image.length === FIXTURE_ART.image.length) {
    const second = compose(spec, "fedcba9876543210");
    assert.ok(second.source.includes(`$st.Sha -ceq '${other.imageSha256}'`) && !second.source.includes(FIXTURE_ART.imageSha256));
  }
});

test("fixture stages: every literal the suffix can refuse or settle with is in the closed vocabulary", () => {
  const known = [...WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES, ...SUSPENDED_FIXTURE_STAGES] as readonly string[];
  for (const match of SUSPENDED_FIXTURE_SUFFIX_TEMPLATE.matchAll(/JfRefuse '([a-z-]+)'/gu)) assert.ok(known.includes(match[1]!), match[1]);
  for (const match of SUSPENDED_FIXTURE_SUFFIX_TEMPLATE.matchAll(/JxSettle '[a-z]+' '([a-z-]+)'/gu)) assert.ok(known.includes(match[1]!), match[1]);
  const admit = SUSPENDED_FIXTURE_SUFFIX_TEMPLATE.slice(
    SUSPENDED_FIXTURE_SUFFIX_TEMPLATE.indexOf("function JxAdmit{"),
    SUSPENDED_FIXTURE_SUFFIX_TEMPLATE.indexOf("function JxDecide("),
  );
  const reasons = [...admit.matchAll(/return '([a-z-]+)'\}/gu)].map((match) => match[1]!);
  assert.equal(reasons.length, 7, "every admission refusal reason");
  for (const reason of reasons) assert.ok(known.includes(`fixture-client-${reason}`), reason);
});

test("fixture requests refuse before any spawn", async () => {
  const spec = fixtureSpec();
  const probe = { platform: "win32" as const, spawn: noSpawn(), helperHost: FAKE_HOST };
  const notStarted = (reason: string): SuspendedFixtureResult => ({ status: "not-created", reason, helper: "not-started" } as SuspendedFixtureResult);
  assert.deepEqual(await runSuspendedFixture(spec, fixtureOptions(), { ...probe, platform: "linux" }), notStarted("unsupported-platform"));
  assert.deepEqual(await runSuspendedFixture(spec, fixtureOptions(), { platform: "win32", helperHost: FAKE_HOST }), notStarted("invalid-request"));
  for (const deadlineMs of [5_999, SUSPENDED_FIXTURE_MAX_DEADLINE_MS + 1, 1.5]) {
    assert.deepEqual(await runSuspendedFixture(spec, { ...fixtureOptions(), deadlineMs }, probe), notStarted("invalid-request"));
  }
  assert.deepEqual(await runSuspendedFixture(spec, { ...fixtureOptions(), sentinel: "nope" }, probe), notStarted("invalid-request"));
  assert.deepEqual(await runSuspendedFixture(spec, { ...fixtureOptions(), decide: true as never }, probe), notStarted("invalid-request"));
  assert.deepEqual(await runSuspendedFixture(spec, { ...fixtureOptions(), extra: 1 } as never, probe), notStarted("invalid-request"));
  // The spec must pin exactly the fixture image's length; an arbitrary binary is never admitted.
  assert.deepEqual(await runSuspendedFixture(portableSpec() as WindowsJointLaunchFenceSpec, fixtureOptions(), probe), notStarted("invalid-request"));
  const helperAsImage = { ...spec, image: { ...spec.image, dev: FAKE_HOST.dev, ino: FAKE_HOST.ino } };
  assert.deepEqual(await runSuspendedFixture(helperAsImage, fixtureOptions(), probe), notStarted("invalid-request"));
});

test("fixture supervisor: classified hold, one CREATE vote, one synchronous owner grant over the admitted suspended child, one sealed RESUME vote, exited", async () => {
  const spec = fixtureSpec();
  const run = fixtureFake(spec);
  const views: SuspendedFixtureView[] = [];
  const result = await runSuspendedFixture(spec, fixtureOptions((view) => { views.push(view); return true; }), fixtureProbe(run));
  assert.equal(result.status, "exited", JSON.stringify(result));
  if (result.status !== "exited") return;
  assert.equal(views.length, 1);
  assert.deepEqual(views[0]!.client, { pid: "4321", creation: "133000000000000000" });
  assert.equal(views[0]!.objects.length, planWindowsJointLaunchFence(spec)!.entries.length);
  assert.equal(run.lines.length, 2);
  assert.match(run.lines[0]!, /^AUTH CREATE [0-9a-f]{64}$/u);
  assert.match(run.lines[1]!, /^AUTH RESUME [0-9a-f]{64}$/u);
  assert.equal(run.ended(), true, "stdin sealed after the single decision");
  assert.equal(result.stdoutSha256, FIXTURE_ART.stdoutSha256);
  assert.equal(result.objects.find((object) => object.role === "image")!.sha256, FIXTURE_ART.imageSha256);
});

test("fixture supervisor: a false, throwing, or asynchronous owner decision vetoes after the suspended create; no resume", async () => {
  const spec = fixtureSpec();
  for (const decide of [() => false, () => { throw new Error("no"); }, () => Promise.resolve(true) as never, () => 1 as never]) {
    const run = fixtureFake(spec);
    const result = await runSuspendedFixture(spec, fixtureOptions(decide), fixtureProbe(run));
    assert.equal(result.status, "vetoed", JSON.stringify(result));
    assert.match(run.lines[1]!, /^VETO RESUME [0-9a-f]{64}$/u);
    assert.equal(run.ended(), true);
  }
});

test("fixture supervisor: a rejected genuine Promise is an immediate veto, observed without adoption: no resume vote, the exact veto receipt, no unhandled rejection", async () => {
  const spec = fixtureSpec();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    let speciesReads = 0;
    let constructorReads = 0;
    let thenCalls = 0;
    // A genuine Promise subclass whose species and prototype `constructor` run code: neither may be invoked.
    class HostilePromise extends Promise<unknown> {}
    Object.defineProperty(HostilePromise, Symbol.species, { get: () => { speciesReads += 1; return Promise; }, configurable: true });
    Object.defineProperty(HostilePromise.prototype, "constructor", { get: () => { constructorReads += 1; return HostilePromise; }, configurable: true });
    const hostile: unknown[] = [];
    const writableConstructor = { value: HostilePromise, writable: true, enumerable: false, configurable: false };
    const writablePromises: object[] = [];
    const cases: readonly (readonly [string, () => unknown])[] = [
      ["Promise.reject", () => Promise.reject(new Error("owner rejected"))],
      ["frozen rejected Promise", () => Object.freeze(Promise.reject(new Error("frozen")))],
      // Immutable genuine promises whose descriptors already establish a code-free species: observed without mutation.
      ["non-configurable undefined constructor", () => Object.defineProperty(Promise.reject(new Error("owner rejected")), "constructor", { value: undefined })],
      ["non-configurable intrinsic constructor", () => Object.defineProperty(Promise.reject(new Error("intrinsic")), "constructor", { value: Promise })],
      ["read-only constructor with no species", () => Object.defineProperty(Promise.reject(new Error("default species")),
        "constructor", { value: Object.create(null) })],
      ["read-only constructor with intrinsic data species", () => Object.defineProperty(Promise.reject(new Error("data species")),
        "constructor", { value: { [Symbol.species]: Promise } })],
      ["frozen with a code-free foreign prototype", () => Object.freeze(Object.setPrototypeOf(Promise.reject(new Error("proto")), Object.create(Promise.prototype)))],
      ["rejected Promise subclass", () => { const value = HostilePromise.reject(new Error("subclass")); hostile.push(value); return value; }],
      // A non-configurable but writable foreign constructor: its value is pinned for the call and the exact descriptor restored.
      ["rejected Promise with a non-configurable writable constructor", () => {
        const promise = Object.defineProperty(Promise.reject(new Error("writable constructor")), "constructor", writableConstructor);
        writablePromises.push(promise);
        return promise;
      }],
      ["fulfilled Promise", () => Promise.resolve(true)],
      // The fulfillment value gains a throwing `then` getter after the owner returns: it is never forwarded or looked up.
      ["fulfilled Promise with a late then getter", () => {
        const payload = {};
        const promise = Promise.resolve(payload);
        Object.defineProperty(payload, "then", { get: () => { thenCalls += 1; throw new Error("then read"); } });
        return promise;
      }],
      ["thenable", () => ({ then: () => { thenCalls += 1; } })],
      ["false", () => false],
      ["throw", () => { throw new Error("no"); }],
      ["wrong type", () => "true"],
    ];
    for (const [label, make] of cases) {
      const run = fixtureFake(spec);
      let asked = 0;
      const result = await runSuspendedFixture(spec, fixtureOptions((() => {
        asked += 1;
        return make();
      }) as SuspendedFixtureOptions["decide"]), fixtureProbe(run));
      assert.deepEqual(result, { status: "vetoed", helper: "closed", client: { pid: "4321", creation: "133000000000000000" } }, label);
      assert.equal(asked, 1, `${label}: one synchronous owner call`);
      assert.equal(run.lines.length, 2, `${label}: one CREATE vote and one sealed decision`);
      assert.match(run.lines[1]!, /^VETO RESUME [0-9a-f]{64}$/u, label);
      assert.equal(run.lines.some((line) => line.startsWith("AUTH RESUME")), false, `${label}: no resume authorization`);
      assert.equal(run.ended(), true, `${label}: stdin sealed`);
    }
    // Let any pending rejection tracking run before asserting nothing surfaced.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, [], "no owner rejection is ever unhandled");
    assert.equal(speciesReads, 0, "the subclass species getter is never invoked");
    assert.equal(constructorReads, 0, "the subclass constructor getter is never invoked");
    assert.equal(thenCalls, 0, "a thenable's then is never invoked");
    assert.equal(hostile.length, 1);
    for (const value of hostile) assert.equal(Object.hasOwn(value as object, "constructor"), false, "no residue on the owner's promise");
    assert.equal(writablePromises.length, 1);
    assert.deepEqual(Object.getOwnPropertyDescriptor(writablePromises[0]!, "constructor"), writableConstructor, "the exact constructor descriptor is restored");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("fixture owner-result observer: genuine promises are observed only where no owner code runs; the rest is an explicit unobservable veto", () => {
  let speciesReads = 0;
  let constructorReads = 0;
  let trapCalls = 0;
  let thenCalls = 0;
  class HostilePromise extends Promise<unknown> {}
  Object.defineProperty(HostilePromise, Symbol.species, { get: () => { speciesReads += 1; return Promise; }, configurable: true });
  Object.defineProperty(HostilePromise.prototype, "constructor", { get: () => { constructorReads += 1; return HostilePromise; }, configurable: true });
  const counting = <T extends object>(target: T): T => new Proxy(target, {
    get: (...args) => { trapCalls += 1; return Reflect.get(...args); },
    getOwnPropertyDescriptor: (...args) => { trapCalls += 1; return Reflect.getOwnPropertyDescriptor(...args); },
    getPrototypeOf: (...args) => { trapCalls += 1; return Reflect.getPrototypeOf(...args); },
    defineProperty: (...args) => { trapCalls += 1; return Reflect.defineProperty(...args); },
  });
  const extensibleHostile = HostilePromise.resolve(1);
  const writableDescriptor = { value: HostilePromise, writable: true, enumerable: false, configurable: false };
  const frozenWritable = Object.preventExtensions(Object.defineProperty(Promise.resolve(1), "constructor", writableDescriptor));
  // Fulfilled values only: the unobservable cases below must not create a real unhandled rejection in this test.
  const cases: readonly (readonly [string, unknown, string])[] = [
    ["literal true", true, "not-promise"],
    ["wrong type", "true", "not-promise"],
    ["thenable", { then: () => { thenCalls += 1; } }, "not-promise"],
    ["proxied promise", counting(Promise.resolve(1)), "not-promise"],
    ["plain", Promise.resolve(1), "observed"],
    ["frozen", Object.freeze(Promise.resolve(1)), "observed"],
    ["non-configurable undefined constructor", Object.defineProperty(Promise.resolve(1), "constructor", { value: undefined }), "observed"],
    ["non-configurable intrinsic constructor", Object.defineProperty(Promise.resolve(1), "constructor", { value: Promise }), "observed"],
    ["read-only constructor with no species", Object.defineProperty(Promise.resolve(1), "constructor", { value: Object.create(null) }), "observed"],
    ["read-only constructor with intrinsic data species", Object.defineProperty(Promise.resolve(1), "constructor", { value: { [Symbol.species]: Promise } }), "observed"],
    ["read-only constructor with a species getter", Object.defineProperty(Promise.resolve(1), "constructor", { value: Object.defineProperty({}, Symbol.species, { get: () => { speciesReads += 1; return Promise; } }) }), "unobservable"],
    ["frozen null-prototype promise", Object.freeze(Object.setPrototypeOf(Promise.resolve(1), null)), "observed"],
    ["extensible hostile subclass (pinned, restored)", extensibleHostile, "observed"],
    ["frozen hostile subclass", Object.freeze(HostilePromise.resolve(1)), "unobservable"],
    ["non-configurable constructor getter", Object.defineProperty(Promise.resolve(1), "constructor", { get: () => { constructorReads += 1; return Promise; } }), "unobservable"],
    ["non-extensible, non-configurable writable foreign constructor (pinned, restored)", frozenWritable, "observed"],
    ["non-configurable read-only foreign constructor", Object.defineProperty(Promise.resolve(1), "constructor", { value: HostilePromise }), "unobservable"],
    ["frozen with a proxied prototype", Object.freeze(Object.setPrototypeOf(Promise.resolve(1), counting(Object.create(Promise.prototype)))), "unobservable"],
  ];
  for (const [label, value, expected] of cases) assert.equal(observeGenuinePromiseRejection(value), expected, label);
  assert.equal(Object.hasOwn(extensibleHostile, "constructor"), false, "the pinned constructor is removed again");
  assert.deepEqual(Object.getOwnPropertyDescriptor(frozenWritable, "constructor"), writableDescriptor, "the writable constructor descriptor is restored exactly");
  assert.equal(speciesReads, 0, "no species getter runs");
  assert.equal(constructorReads, 0, "no constructor getter runs");
  assert.equal(trapCalls, 0, "no proxy trap runs");
  assert.equal(thenCalls, 0, "no user then runs");
});

test("fixture supervisor: a literal true returned after the resume cutoff is sealed as a veto; no AUTH RESUME is written", async () => {
  const spec = fixtureSpec();
  // deadlineMs 10_000 on the injected clock: kill point 9_600 (the fixture's 400 ms kill reserve), resume cutoff 4_000 earlier.
  const resumeEnd = 10_000 - 400 - SUSPENDED_FIXTURE_CLEANUP_MS;
  for (const lateBy of [0, 1, 500]) {
    let clock = 0;
    let asked = 0;
    const run = fixtureFake(spec);
    const result = await runSuspendedFixture(spec, fixtureOptions(() => { asked += 1; clock = resumeEnd + lateBy; return true; }), { ...fixtureProbe(run), now: () => clock });
    const label = `true returned ${lateBy} ms at/after the cutoff`;
    assert.deepEqual(result, { status: "vetoed", helper: "closed", client: { pid: "4321", creation: "133000000000000000" } }, label);
    assert.equal(asked, 1, label);
    assert.equal(run.lines.length, 2, label);
    assert.match(run.lines[1]!, /^VETO RESUME [0-9a-f]{64}$/u, label);
    assert.equal(run.lines.some((line) => line.startsWith("AUTH RESUME")), false, `${label}: no resume authorization`);
    assert.equal(run.ended(), true, label);
  }
  // Control: the same synchronous true returned just before the cutoff still grants.
  let clock = 0;
  const run = fixtureFake(spec);
  const granted = await runSuspendedFixture(spec, fixtureOptions(() => { clock = resumeEnd - 1; return true; }), { ...fixtureProbe(run), now: () => clock });
  assert.equal(granted.status, "exited", JSON.stringify(granted));
  assert.match(run.lines[1]!, /^AUTH RESUME [0-9a-f]{64}$/u);
});

test("fixture supervisor: a hold that misses the fixture image digest or does not classify never gets a CREATE vote", async () => {
  const spec = fixtureSpec();
  const imageAt = planWindowsJointLaunchFence(spec)!.entries.findIndex((entry) => entry.role === "image");
  for (const held of [
    () => [heldRecords(spec, (records) => { records[imageAt]!.size = String(FIXTURE_ART.image.length); (records[imageAt]!.evidence as { fileLength: number }).fileLength = FIXTURE_ART.image.length; })],
    () => [fixtureHeld(spec, (records) => { records.at(-1)!.links = 2; })],
    () => [fixtureHeld(spec), fixtureHeld(spec)],
    () => [`${fixtureHeld(spec)}x`],
  ]) {
    let asked = 0;
    const run = fixtureFake(spec, { held });
    const result = await runSuspendedFixture(spec, fixtureOptions(() => { asked += 1; return true; }), fixtureProbe(run));
    assert.equal(result.status, "not-created", JSON.stringify(result));
    assert.equal(result.status === "not-created" && result.reason, "unprovable");
    assert.equal(asked, 0);
    assert.deepEqual(run.lines, [], "no vote was written");
  }
});

test("fixture supervisor: one closed pre-create refusal after the vote is not-created; wrong, duplicated, late, missing, or unclosed records after it are uncertain", async () => {
  const spec = fixtureSpec();
  const refusedAfterVote = fixtureFake(spec, { afterCreate: () => ({ lines: ["REFUSED fixture-create RELEASE=ok CODE=00000002"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) });
  assert.deepEqual(await runSuspendedFixture(spec, fixtureOptions(), fixtureProbe(refusedAfterVote)), {
    status: "not-created", reason: "helper-refused", helper: "closed", helperStage: "fixture-create", helperRelease: "ok",
  });
  const cases: Array<[string, FixtureFakeScript, number]> = [
    ["unknown record after the vote", { afterCreate: () => ({ lines: ["BOGUS"], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, 0],
    ["transport loss after the vote", { afterCreate: () => ({ lines: [], exit: 1 }) }, 0],
    ["closed pre-create refusal with the wrong exit", { afterCreate: () => ({ lines: ["REFUSED fixture-create RELEASE=ok CODE=00000000"], exit: 0 }) }, 0],
    ["unknown refusal stage", { afterCreate: () => ({ lines: ["REFUSED fixture-elsewhere RELEASE=ok CODE=00000000"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) }, 0],
    ["client then a pre-create refusal", { afterDecision: () => ({ lines: ["REFUSED fixture-create RELEASE=ok CODE=00000000"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) }, 1],
    ["duplicated client", { afterCreate: () => ({ lines: [FIXTURE_CLIENT, FIXTURE_CLIENT] }) }, 0],
    ["duplicated resume", { afterDecision: (ctx) => { const tail = grantedTail(ctx); return { lines: [tail[0]!, ...tail], exit: 0 }; } }, 1],
    ["late resume", { afterDecision: (ctx) => ({ lines: grantedTail(ctx, ctx.resumeEndQpc + 1), exit: 0 }) }, 1],
    ["missing exit record", { afterDecision: (ctx) => ({ lines: grantedTail(ctx).filter((line) => !line.startsWith("EXITED")), exit: 0 }) }, 1],
    ["wrong sentinel digest", { afterDecision: (ctx) => ({ lines: grantedTail(ctx).map((line) => line.replace(FIXTURE_ART.stdoutSha256, "0".repeat(64))), exit: 0 }) }, 1],
    ["missing release record", { afterDecision: (ctx) => ({ lines: grantedTail(ctx).slice(0, 3), exit: 0 }) }, 1],
    ["transport loss after the grant", { afterDecision: (ctx) => ({ lines: grantedTail(ctx).slice(0, 1), exit: 1 }) }, 1],
    ["settled with an unproven job", { afterDecision: () => ({ lines: [settledLine("refused", "fixture-exit-timeout", 1, "unknown", "unknown")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, 1],
    ["settled uncertain resume", { afterDecision: () => ({ lines: [settledLine("uncertain", "fixture-resume", 0, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT + 1 }) }, 1],
    ["resumed flag contradicting the records", { afterDecision: () => ({ lines: [settledLine("refused", "fixture-stdout", 1, "exited")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, 1],
    ["success records with a refusal exit", { afterDecision: (ctx) => ({ lines: grantedTail(ctx), exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, 1],
  ];
  for (const [label, script, decisions] of cases) {
    let asked = 0;
    const run = fixtureFake(spec, script);
    const result = await runSuspendedFixture(spec, fixtureOptions(() => { asked += 1; return true; }), fixtureProbe(run));
    assert.equal(result.status, "uncertain", `${label}: ${JSON.stringify(result)}`);
    assert.ok(asked <= 1 && (decisions === 0 || asked === 1), label);
    assert.match(run.lines[0]!, /^AUTH CREATE /u, `${label}: the vote had been written`);
  }
  // A veto reported without the exact settlement, with a resume, without the final held recheck proof, or from any
  // stage but `decide`, is never accepted as a veto.
  const checked = (ctx: FixtureFakeContext): string => ctx.heldBody.replace(/^HELD /u, "CHECKED ");
  const vetoCases: Array<[string, (ctx: FixtureFakeContext) => string[]]> = [
    ["unproven child", (ctx) => [checked(ctx), settledLine("vetoed", "decide", 0, "unknown", "empty", "ok")]],
    ["resumed", (ctx) => [checked(ctx), settledLine("vetoed", "decide", 1, "terminated", "empty", "ok")]],
    ["no CHECKED record", () => [settledLine("vetoed", "decide", 0, "terminated", "empty", "ok")]],
    ["recheck skipped", (ctx) => [checked(ctx), settledLine("vetoed", "decide", 0, "terminated", "empty", "skipped")]],
    ["recheck failed", (ctx) => [checked(ctx), settledLine("vetoed", "decide", 0, "terminated", "empty", "failed")]],
    ["CHECKED differing from HELD", () => [
      fixtureHeld(spec, (records) => { records.at(-1)!.sha256 = "cd".repeat(32); }).replace(/^HELD /u, "CHECKED "),
      settledLine("vetoed", "decide", 0, "terminated", "empty", "ok"),
    ]],
    ["CHECKED after SETTLED", (ctx) => [settledLine("vetoed", "decide", 0, "terminated", "empty", "ok"), checked(ctx)]],
    ["wrong veto stage", (ctx) => [checked(ctx), settledLine("vetoed", "fixture-resume", 0, "terminated", "empty", "ok")]],
    ["veto stage from the pre-create phase", (ctx) => [checked(ctx), settledLine("vetoed", "fixture-create", 0, "terminated", "empty", "ok")]],
    ["release failed", (ctx) => [checked(ctx), settledLine("vetoed", "decide", 0, "terminated", "empty", "ok", "failed")]],
  ];
  for (const [label, lines] of vetoCases) {
    const run = fixtureFake(spec, { afterDecision: (ctx) => ({ lines: lines(ctx), exit: SUSPENDED_FIXTURE_VETOED_EXIT }) });
    const result = await runSuspendedFixture(spec, fixtureOptions(() => false), fixtureProbe(run));
    assert.equal(result.status, "uncertain", `${label}: ${JSON.stringify(result)}`);
  }
  // A veto whose final held recheck failed is a settled refusal naming that stage, never a veto.
  const vetoRecheckFailed = fixtureFake(spec, { afterDecision: () => ({ lines: [settledLine("refused", "recheck-descriptor", 0, "terminated", "empty", "failed")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) });
  assert.deepEqual(await runSuspendedFixture(spec, fixtureOptions(() => false), fixtureProbe(vetoRecheckFailed)), {
    status: "refused-settled", helper: "closed", stage: "recheck-descriptor", resumed: false, child: "terminated", helperRelease: "ok", kernelCode: "00000000",
  });
  // Terminal receipts from a phase the run never reached are uncertain, never not-created or settled.
  const wrongPhase: Array<[string, FixtureFakeScript, boolean]> = [
    ["resume-stage refusal before any CLIENT", { afterCreate: () => ({ lines: ["REFUSED fixture-resume RELEASE=ok CODE=00000000"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) }, true],
    ["post-resume refusal before any CLIENT", { afterCreate: () => ({ lines: ["REFUSED fixture-stdout RELEASE=ok CODE=00000000"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) }, true],
    ["decision refusal before any CLIENT", { afterCreate: () => ({ lines: ["REFUSED fixture-decide-eof RELEASE=ok CODE=00000000"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) }, true],
    ["post-resume settled stage without a resume", { afterDecision: () => ({ lines: [settledLine("refused", "fixture-stdout", 0, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, false],
    ["pre-create settled stage after CLIENT", { afterDecision: () => ({ lines: [settledLine("refused", "fixture-create-deadline", 0, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, false],
    ["decision settled stage after a resume", { afterDecision: (ctx) => ({ lines: [grantedTail(ctx)[0]!, settledLine("refused", "fixture-decide-eof", 1, "exited")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["decision settled stage before any CLIENT", { afterCreate: () => ({ lines: [settledLine("refused", "fixture-decide-eof", 0, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["re-admission refusal after veto", { afterDecision: () => ({ lines: [settledLine("refused", "fixture-client-not-suspended", 0, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, false],
    ["veto recheck failure on grant", { afterDecision: () => ({ lines: [settledLine("refused", "recheck-descriptor", 0, "terminated", "empty", "failed")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["exit timeout after EXITED", { afterDecision: (ctx) => ({ lines: [...grantedTail(ctx).slice(0, 2), settledLine("refused", "fixture-exit-timeout", 1, "exited")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["release refusal before CHECKED", { afterDecision: (ctx) => ({ lines: [...grantedTail(ctx).slice(0, 2), settledLine("refused", "release", 1, "exited", "empty", "skipped", "failed")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["release refusal claiming release succeeded", { afterDecision: (ctx) => ({ lines: [...grantedTail(ctx).slice(0, 3), settledLine("refused", "release", 1, "exited")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["stdout refusal claiming termination after exit zero", { afterDecision: (ctx) => ({ lines: [grantedTail(ctx)[0]!, settledLine("refused", "fixture-stdout", 1, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["job-settle refusal claiming termination after exit zero", { afterDecision: (ctx) => ({ lines: [grantedTail(ctx)[0]!, settledLine("refused", "fixture-job-settle", 1, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["failed veto recheck after CHECKED", { afterDecision: (ctx) => ({ lines: [checked(ctx), settledLine("refused", "recheck-descriptor", 0, "terminated", "empty", "failed")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, false],
    ["terminated child after EXITED", { afterDecision: (ctx) => ({ lines: [...grantedTail(ctx).slice(0, 2), settledLine("refused", "recheck-descriptor", 1, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["deadline settled before any CLIENT",{ afterCreate: () => ({ lines: [settledLine("refused", "deadline", 0, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
  ];
  for (const [label, script, grant] of wrongPhase) {
    const run = fixtureFake(spec, script);
    const result = await runSuspendedFixture(spec, fixtureOptions(() => grant), fixtureProbe(run));
    assert.equal(result.status, "uncertain", `${label}: ${JSON.stringify(result)}`);
  }
  // Valid refusals stay accepted at the milestone they belong to.
  const validLate: Array<[string, (ctx: FixtureFakeContext) => string[], string, "ok" | "failed"]> = [
    ["recheck failure after EXITED", (ctx) => [...grantedTail(ctx).slice(0, 2), settledLine("refused", "recheck-descriptor", 1, "exited")], "recheck-descriptor", "ok"],
    ["release failure after the grant's CHECKED", (ctx) => [...grantedTail(ctx).slice(0, 3), settledLine("refused", "release", 1, "exited", "empty", "skipped", "failed")], "release", "failed"],
  ];
  for (const [label, lines, stage, release] of validLate) {
    const run = fixtureFake(spec, { afterDecision: (ctx) => ({ lines: lines(ctx), exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) });
    assert.deepEqual(await runSuspendedFixture(spec, fixtureOptions(), fixtureProbe(run)), {
      status: "refused-settled", helper: "closed", stage, resumed: true, child: "exited", helperRelease: release, kernelCode: "00000000",
    }, label);
  }
  // A created child refused at admission before any CLIENT is settled (never resumed), not uncertain.
  const admissionRefused = fixtureFake(spec, { afterCreate: () => ({ lines: [settledLine("refused", "fixture-client-not-suspended", 0, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) });
  assert.deepEqual(await runSuspendedFixture(spec, fixtureOptions(), fixtureProbe(admissionRefused)), {
    status: "refused-settled", helper: "closed", stage: "fixture-client-not-suspended", resumed: false, child: "terminated", helperRelease: "ok", kernelCode: "00000000",
  });
  // A closed exact post-create refusal (after a resume) is reported as settled, with the resume.
  const refusedSettled = fixtureFake(spec, { afterDecision: (ctx) => ({ lines: [grantedTail(ctx)[0]!, settledLine("refused", "fixture-stdout", 1, "exited")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) });
  assert.deepEqual(await runSuspendedFixture(spec, fixtureOptions(), fixtureProbe(refusedSettled)), {
    status: "refused-settled", helper: "closed", stage: "fixture-stdout", resumed: true, child: "exited", helperRelease: "ok", kernelCode: "00000000",
  });
});

test("native fixture: one held set across one suspended synthetic create and one resume: exact exit, owned sentinel stdout, settled job, rechecked and released", native, async (t) => {
  const sentinel = randomBytes(8).toString("hex");
  const artifacts = suspendedFixtureArtifacts(sentinel);
  const fixture = nativeFixture(t, "plugin", artifacts.image);
  const spawn = observed();
  const outcomes: Record<string, string> = {};
  let view: SuspendedFixtureView | undefined;
  const started = performance.now();
  const result = await runSuspendedFixture(fixture.spec, {
    deadlineMs: SUSPENDED_FIXTURE_MAX_DEADLINE_MS,
    sentinel,
    decide: (seen) => {
      view = seen;
      // The child is created and suspended; every held object is still held.
      outcomes["write image"] = attempt(() => closeSync(openSync(fixture.image, "r+")));
      outcomes["write mcp"] = attempt(() => closeSync(openSync(fixture.mcp, "r+")));
      outcomes["rename image dir"] = attempt(() => renameSync(fixture.imageDir, `${fixture.imageDir}-moved`));
      outcomes["rename review"] = attempt(() => renameSync(fixture.review, `${fixture.review}-moved`));
      return true;
    },
  }, { spawn: spawn.spawn });
  const elapsed = performance.now() - started;
  await spawn.closedPromise();
  t.diagnostic(`suspended fixture: ${JSON.stringify(result.status === "exited" ? { ...result, objects: result.objects.length } : result)}; held attempts ${JSON.stringify(outcomes)}; helper exit ${JSON.stringify(spawn.children[0]?.exit)}; ${elapsed.toFixed(0)} ms`);
  assert.equal(result.status, "exited", JSON.stringify(result));
  if (result.status !== "exited") return;
  for (const [name, outcome] of Object.entries(outcomes)) assert.notEqual(outcome, "succeeded", name);
  assert.ok(view !== undefined && view.client.pid === result.client.pid);
  assert.equal(spawn.count(), 1, "one trusted helper process for the hold, the create, and the resume");
  assert.deepEqual(spawn.children[0]!.exit, { code: 0, signal: null });
  assert.equal(result.stdoutSha256, artifacts.stdoutSha256);
  assert.equal(result.objects.find((object) => object.role === "image")!.sha256, artifacts.imageSha256);
  assert.ok(elapsed <= SUSPENDED_FIXTURE_MAX_DEADLINE_MS + 250);
  assertReleased(fixture);
});

test("native fixture: a veto after the suspended create terminates the child without resume and releases the held set", native, async (t) => {
  const sentinel = randomBytes(8).toString("hex");
  const artifacts = suspendedFixtureArtifacts(sentinel);
  const fixture = nativeFixture(t, "plugin", artifacts.image);
  const spawn = observed();
  let asked = 0;
  let heldWrite = "";
  const result = await runSuspendedFixture(fixture.spec, {
    deadlineMs: SUSPENDED_FIXTURE_MAX_DEADLINE_MS,
    sentinel,
    decide: () => {
      asked += 1;
      heldWrite = attempt(() => closeSync(openSync(fixture.image, "r+")));
      return false;
    },
  }, { spawn: spawn.spawn });
  await spawn.closedPromise();
  t.diagnostic(`veto: ${JSON.stringify(result)}; write while held ${heldWrite}; helper exit ${JSON.stringify(spawn.children[0]?.exit)}`);
  assert.equal(result.status, "vetoed", JSON.stringify(result));
  assert.equal(asked, 1);
  assert.notEqual(heldWrite, "succeeded");
  assert.deepEqual(spawn.children[0]!.exit, { code: SUSPENDED_FIXTURE_VETOED_EXIT, signal: null });
  assert.match(spawn.children[0]!.writes.join(""), /VETO RESUME [0-9a-f]{64}\n/u);
  assert.equal(spawn.children[0]!.writes.join("").includes("AUTH RESUME"), false, "no resume vote was ever written");
  assertReleased(fixture);
});
