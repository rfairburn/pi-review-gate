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
 * The inbox-ConPTY variant cases (`conpty ...` portable, `native conpty fixture: ...`
 * native) use the same helper's closed second mode: the same canonical plan,
 * sealed prefix, synthetic PE pin, votes, and settlement, with the synthetic
 * image created suspended on a SYSTEM pseudoconsole (job + HPCON attributes, no
 * inheritance, no detached flags). The positive case proves the sentinel
 * exactly once inside one printable run (never joined across a possible cursor
 * move) after the console is closed to EOF; the veto case
 * proves the never-resumed child terminated, the console closed to EOF, and no
 * sentinel. The detached rendering is pinned to its reviewed template bytes.
 *
 * The lease-ring cases (`lease ring: ...` portable, `native lease ring: ...`
 * native) use the private TEST-ONLY adapter
 * `tests/native-windows-joint-lease-fence-adapter.ts`: three genuine staged
 * launch-artifact leases (settings observer, plugin review, attached MCP
 * config) on one owned protected state root are projected through the
 * existing held-layout read copy, composed into this helper's exact fixture
 * spec, and held in ONE real read-only pass whose single vote re-projects the
 * original lease references and compares every held object to the staged
 * layout. Nothing is executed (the synthetic image is only held as a file),
 * no provider is involved, and the result carries counts and timings only. It
 * measures one held pass; it does not replace or integrate any fenced store
 * edge or managed backend.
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
  statSync, symlinkSync, unlinkSync, writeFileSync, writeSync,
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
  type WindowsJointLaunchFenceHeldObject,
  type WindowsJointLaunchFenceHeldView,
  type WindowsJointLaunchFenceHelperHost,
  type WindowsJointLaunchFenceOptions,
  type WindowsJointLaunchFenceOwnerGrant,
  type WindowsJointLaunchFenceProbe,
  type WindowsJointLaunchFenceResult,
  type WindowsJointLaunchFenceSpawn,
  type WindowsJointLaunchFenceSpec,
} from "../../src/session-host/native-windows-joint-launch-fence";
import {
  WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION,
  WINDOWS_LAUNCH_ARTIFACT_MARKER,
  openWindowsLaunchArtifactLease,
  type WindowsLaunchArtifactEnvelope,
  type WindowsLaunchArtifactHeldLayout,
  type WindowsLaunchArtifactHeldLayoutEntry,
  type WindowsLaunchArtifactLease,
} from "../../src/session-host/native-windows-launch-artifact-lease";
import { createPeerStatePermissionPolicy } from "../../src/session-host/network/peer-state-permissions";
import { syntheticClaudeImage } from "../native-windows-claude-synthetic-image";
import {
  JOINT_LEASE_FENCE_DEADLINE_MS,
  JOINT_LEASE_ROLE_LANES,
  JOINT_LEASE_TTL_MARGIN_MS,
  composeJointLeaseRing,
  leasesOutlive,
  measureJointLeaseFence,
  pinFromHeld,
  jointLeaseVote,
  pinPath,
  reprojectedIdentically,
  type JointLeaseFenceMeasurement,
  type JointLeaseRef,
  type JointLeaseRole,
} from "../native-windows-joint-lease-fence-adapter";
import {
  CONPTY_STAGES_CREATED_BEFORE_CLIENT,
  CONPTY_STAGES_PRE_CREATE_AFTER_VOTE,
  SUSPENDED_FIXTURE_CLEANUP_MS,
  SUSPENDED_FIXTURE_CONPTY_CLOSE_MS,
  SUSPENDED_FIXTURE_CONPTY_COLS,
  SUSPENDED_FIXTURE_CONPTY_MAX_BYTES,
  SUSPENDED_FIXTURE_CONPTY_MAX_DA,
  SUSPENDED_FIXTURE_CONPTY_ROWS,
  SUSPENDED_FIXTURE_CONPTY_STAGES,
  SUSPENDED_FIXTURE_MAX_DEADLINE_MS,
  SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT,
  SUSPENDED_FIXTURE_STAGES,
  SUSPENDED_FIXTURE_SUFFIX_TEMPLATE,
  SUSPENDED_FIXTURE_UNCERTAIN_EXIT,
  SUSPENDED_FIXTURE_VETOED_EXIT,
  STAGES_CREATED_BEFORE_CLIENT,
  STAGES_PRE_CREATE_AFTER_VOTE,
  composeSuspendedFixtureConptyLaunch,
  composeSuspendedFixtureLaunch,
  observeGenuinePromiseRejection,
  runSuspendedFixture,
  runSuspendedFixtureConpty,
  spliceSuspendedFixtureSource,
  suspendedFixtureArtifacts,
  suspendedFixtureConptySuffixTemplate,
  suspendedFixtureVote,
  type SuspendedFixtureConptyResult,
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
  /** The CLIENT body the decision vote must be bound to (the profile's, set before `afterCreate`). */
  client: string;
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

/** What the scripted fake says in each console mode (the detached defaults are the original fake's exact behaviour). */
interface FixtureFakeProfile {
  createEdge: string;
  resumeEdge: string;
  client: () => string;
  /** The fake's own control refusal after CLIENT (decision EOF, mismatch, residual input). */
  control: (stage: string) => string;
  granted: (ctx: FixtureFakeContext) => string[];
  vetoed: (ctx: FixtureFakeContext) => string[];
}

const DETACHED_FAKE: FixtureFakeProfile = {
  createEdge: "CREATE",
  resumeEdge: "RESUME",
  client: () => FIXTURE_CLIENT,
  control: (stage) => settledLine("refused", stage, 0, "terminated"),
  granted: (ctx) => grantedTail(ctx),
  vetoed: vetoedTail,
};

/** A scripted fake of the composed fixture helper; it never touches the filesystem or starts anything. */
function fixtureFake(spec: WindowsJointLaunchFenceSpec, script: FixtureFakeScript = {}, profile: FixtureFakeProfile = DETACHED_FAKE): FixtureFakeRun {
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
    const ctx: FixtureFakeContext = { nonce: "", heldBody: "", resumeEndQpc: 0, count, client: "" };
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
          if (line !== suspendedFixtureVote("AUTH", profile.createEdge, ctx.nonce, ctx.heldBody)) {
            write(["REFUSED auth-mismatch RELEASE=ok CODE=00000000"]);
            close(WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT, null);
            return;
          }
          phase = "decide";
          ctx.client = profile.client();
          step(script.afterCreate?.(ctx) ?? { lines: [ctx.client] });
        } else if (phase === "decide" && decisionLine === undefined) {
          decisionLine = line;
        } else {
          phase = "done";
          write([profile.control("fixture-residual")]);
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
      const grant = suspendedFixtureVote("AUTH", profile.resumeEdge, ctx.nonce, ctx.client);
      const veto = suspendedFixtureVote("VETO", profile.resumeEdge, ctx.nonce, ctx.client);
      if (decisionLine !== grant && decisionLine !== veto) {
        write([profile.control(decisionLine === undefined ? "fixture-decide-eof" : "fixture-decide-mismatch")]);
        close(SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT, null);
        return;
      }
      const decision = decisionLine === grant ? "grant" : "veto";
      step(script.afterDecision?.(ctx, decision) ?? (decision === "grant"
        ? { lines: profile.granted(ctx), exit: 0 }
        : { lines: profile.vetoed(ctx), exit: SUSPENDED_FIXTURE_VETOED_EXIT }));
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

/** SHA-256 and length of the reviewed detached suffix template (f00f8ba), from its git blob: the ConPTY variant must not move it. */
const DETACHED_SUFFIX_TEMPLATE_SHA256 = "ac28fed2d100e667157ad4238940e30f54b58bb3633cf16815d8dbf42f4b5c8c";
const DETACHED_SUFFIX_TEMPLATE_LENGTH = 15_274;

test("fixture composition: the detached suffix and its rendering stay pinned to the reviewed bytes; no ConPTY text reaches it", () => {
  assert.equal(SUSPENDED_FIXTURE_SUFFIX_TEMPLATE.length, DETACHED_SUFFIX_TEMPLATE_LENGTH);
  assert.equal(createHash("sha256").update(SUSPENDED_FIXTURE_SUFFIX_TEMPLATE, "ascii").digest("hex"), DETACHED_SUFFIX_TEMPLATE_SHA256);
  const spec = fixtureSpec();
  const plan = planWindowsJointLaunchFence(spec)!;
  const nonce = "d".repeat(32);
  const base = buildWindowsJointLaunchFenceLaunch(PS_PATH, plan, 9_000, nonce, undefined, 123_456.5);
  // The old rendering, re-derived independently: the pinned template with the old fixed values, spliced onto the unchanged production render.
  const values: Record<string, string> = {
    CLEANUP_MS: "4000",
    TERM_CODE: String(WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 32),
    IMG_LEN: String(FIXTURE_ART.image.length),
    IMG_SHA: FIXTURE_ART.imageSha256,
    OUT_LEN: String(FIXTURE_ART.stdout.length),
    OUT_SHA: FIXTURE_ART.stdoutSha256,
    CREATE_EDGE: "CREATE",
    RESUME_EDGE: "RESUME",
  };
  const oldSuffix = SUSPENDED_FIXTURE_SUFFIX_TEMPLATE.replace(/__([A-Z0-9_]+)__/gu, (match, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`unexpected placeholder ${match}`);
    return value;
  }).trim();
  const launch = composeSuspendedFixtureLaunch(PS_PATH, spec, 9_000, nonce, 123_456.5, FIXTURE_SENTINEL);
  assert.equal(launch.source, spliceSuspendedFixtureSource(base.source, oldSuffix), "byte-identical to the old detached rendering");
  assert.equal(launch.baseSource, base.source);
  const suffix = launch.source.slice(base.source.indexOf("\nJfAwait 'RECHECK' $Line\n"));
  for (const text of ["CreatePseudoConsole", "ClosePseudoConsole", "0x20016", "CONSOLE", "PTY=", "CREATE-PTY", "RESUME-PTY", "JxPtyDown", "JxSentinel"]) {
    assert.equal(suffix.includes(text), false, text);
  }
  // The ConPTY render of the same inputs differs only after the shared prefix.
  const conpty = composeSuspendedFixtureConptyLaunch(PS_PATH, spec, 9_000, nonce, 123_456.5, FIXTURE_SENTINEL);
  assert.notEqual(conpty.source, launch.source);
  assert.equal(conpty.baseSource, launch.baseSource);
  assert.deepEqual(composeSuspendedFixtureLaunch(PS_PATH, spec, 9_000, nonce, 123_456.5, FIXTURE_SENTINEL), launch, "rendering the ConPTY variant leaves the detached one unchanged");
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

/* --------------------- test-only fixture, inbox-ConPTY variant: the same held set across one pseudoconsole create */

const PTY_SENTINEL_TEXT = `prg-wjf-sentinel ${FIXTURE_SENTINEL}`;
const PTY_SENTINEL_SHA = createHash("sha256").update(PTY_SENTINEL_TEXT, "ascii").digest("hex");
/** A helper-style stamp on the shared QPC clock, taken when the fake emits the record. */
const qpcStamp = (offsetMs = 0): string => (Number(process.hrtime.bigint()) / 1e6 + offsetMs).toFixed(3);

function ptySettledLine(kind: string, stage: string, resumed: 0 | 1, child: string, job = "empty", check = "skipped", release = "ok", pty = "closed", sentinel = "0"): string {
  return `${settledLine(kind, stage, resumed, child, job, check, release)} PTY=${pty} SENTINEL=${sentinel}`;
}

const ptyClient = (offsetMs = 0): string => `CLIENT PID=4321 CT=133000000000000000 SUSPEND=1 JOB=1 TOTAL=1 CONSOLE=pty T=${qpcStamp(offsetMs)}`;
const ptyResumed = (offsetMs = 0): string => `RESUMED PID=4321 CT=133000000000000000 PREV=1 COUNT=1 T=${qpcStamp(offsetMs)}`;
const ptyExited = (offsetMs = 0): string => `EXITED CODE=0 JOB=empty TOTAL=1 T=${qpcStamp(offsetMs)}`;
const ptyConsole = (out = PTY_SENTINEL_SHA, bytes = 212, offsetMs = 0): string =>
  `CONSOLE CLOSED=1 EOF=1 BYTES=${bytes} DA=1 SENTINEL=1 OUT=${out} CLOSEMS=12.5 T=${qpcStamp(offsetMs)}`;
const ptyChecked = (ctx: FixtureFakeContext): string => ctx.heldBody.replace(/^HELD /u, "CHECKED ");

/** The exact ConPTY grant tail; stamps are taken in emission order on the real clock. */
function ptyGrantedTail(ctx: FixtureFakeContext): string[] {
  return [ptyResumed(), ptyExited(), ptyConsole(), ptyChecked(ctx), `RELEASED N=${ctx.count}`];
}

const CONPTY_FAKE: FixtureFakeProfile = {
  createEdge: "CREATE-PTY",
  resumeEdge: "RESUME-PTY",
  client: () => ptyClient(),
  control: (stage) => ptySettledLine("refused", stage, 0, "terminated"),
  granted: ptyGrantedTail,
  vetoed: (ctx) => [ptyChecked(ctx), ptySettledLine("vetoed", "decide", 0, "terminated", "empty", "ok")],
};

const ptyFake = (spec: WindowsJointLaunchFenceSpec, script: FixtureFakeScript = {}): FixtureFakeRun => fixtureFake(spec, script, CONPTY_FAKE);

test("conpty composition: the same canonical plan and sealed prefix; one pseudoconsole create with only the job and HPCON attributes, no inheritance, no detached flags", () => {
  const spec = fixtureSpec();
  const plan = planWindowsJointLaunchFence(spec)!;
  const nonce = "e".repeat(32);
  const launch = composeSuspendedFixtureConptyLaunch(PS_PATH, spec, 9_000, nonce, 123_456.5, FIXTURE_SENTINEL);
  const base = buildWindowsJointLaunchFenceLaunch(PS_PATH, plan, 9_000, nonce, undefined, 123_456.5);
  assert.equal(launch.baseSource, base.source, "composed from the unchanged production render");
  const boundary = "\nJfAwait 'RECHECK' $Line\n";
  const prefix = base.source.slice(0, base.source.indexOf(boundary));
  assert.ok(launch.source.startsWith(`${prefix}\n`), "the sealed held prefix is kept byte-for-byte");
  assert.deepEqual(launch.args.slice(0, 4), base.args.slice(0, 4));
  assert.equal(launch.file, base.file);
  assert.equal(launch.cwd, base.cwd);
  const sha = createHash("sha256").update(launch.source, "ascii").digest("hex");
  const bootstrap = Buffer.from(launch.args[4]!, "base64").toString("utf16le");
  assert.ok(bootstrap.includes(`if($BootLen -ne ${launch.source.length}){JfBootFail 55}`) && bootstrap.includes(`-cne '${sha}'){JfBootFail 57}`));
  assert.deepEqual(launch.startupFrame, Buffer.concat([Buffer.from(`PRG-WJF1 ${String(launch.source.length).padStart(8, "0")}\n`, "ascii"), Buffer.from(launch.source, "ascii")]));
  // The same pre-render refusals as the detached composer: caller plans, forged pins, wrong sizes, bad sentinels.
  const compose = (input: unknown, sentinel: string = FIXTURE_SENTINEL): SuspendedFixtureLaunch =>
    composeSuspendedFixtureConptyLaunch(PS_PATH, input as WindowsJointLaunchFenceSpec, 9_000, nonce, 123_456.5, sentinel);
  assert.throws(() => compose(plan), /^Error: plan$/u);
  assert.throws(() => compose({ ...spec, image: { ...spec.image, dev: "'+(evil)+'" } }), /^Error: plan$/u);
  assert.throws(() => compose({ ...spec, image: { ...spec.image, size: String(FIXTURE_ART.image.length + 1) } }), /^Error: image size$/u);
  assert.throws(() => compose(spec, "'+(evil)+'"), /sentinel/u);
  assert.throws(() => compose(spec, FIXTURE_ART.image as never), /sentinel/u);
  assert.deepEqual(compose(JSON.parse(JSON.stringify(spec))), launch, "deterministic from the spec alone");

  const template = suspendedFixtureConptySuffixTemplate();
  assert.equal(template, suspendedFixtureConptySuffixTemplate(), "derived once, deterministically");
  assert.deepEqual(template.match(/\$(?:k|a|t|z)=/giu), null, "no suffix local shadows the prefix's interop types or zero handle");
  assert.ok(/^[\t\n -~]+$/u.test(template) && !template.includes("${") && !template.includes("`"));
  const suffix = launch.source.slice(prefix.length);
  const count = (needle: string): number => suffix.split(needle).length - 1;
  const order = (a: string, b: string): void => assert.ok(suffix.indexOf(a) >= 0 && suffix.indexOf(a) < suffix.indexOf(b), `${a} < ${b}`);
  // Edges and records are mode-bound.
  assert.equal(count("JfAwait 'CREATE-PTY' $Line"), 1);
  assert.equal(suffix.includes("JfAwait 'CREATE' $Line"), false);
  assert.ok(suffix.includes("$grant='AUTH RESUME-PTY '+(JfSha ('RESUME-PTY'+"));
  assert.ok(suffix.includes("$JxClient='CLIENT PID='+$JxS.Pid+' CT='+$JxS.Ct+' SUSPEND=1 JOB=1 TOTAL=1 CONSOLE=pty T='+$JxS.Tc"));
  // Exactly one create: explicit canonical image, fixed command line, bInheritHandles FALSE,
  // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT (no DETACHED_PROCESS, no CREATE_NO_WINDOW).
  assert.equal(count("$JX::CreateProcessW("), 1);
  assert.ok(suffix.includes("$JxMade=$JX::CreateProcessW((JfW $JxImg),(JfW $JxCmd),$Z,$Z,$false,0x00080404,$JxEnv,$null,$JxSi,$JxPi)"));
  assert.equal(0x00080404 & 0x00000008, 0, "no DETACHED_PROCESS");
  assert.equal(0x00080404 & 0x08000000, 0, "no CREATE_NO_WINDOW");
  assert.equal(0x00080404, 0x00000004 | 0x00000400 | 0x00080000);
  assert.ok(suffix.includes("$JxCmd='\"'+$JxImg+'\" --version'"));
  // STARTF_USESTDHANDLES with null standard handles; the attribute list is exactly the job and the HPCON.
  assert.ok(suffix.includes("[BitConverter]::GetBytes([int]0x100).CopyTo($JxSi,60);[BitConverter]::GetBytes($JxAl.ToInt64()).CopyTo($JxSi,104)"));
  assert.equal(suffix.includes("CopyTo($JxSi,80)") || suffix.includes("CopyTo($JxSi,88)") || suffix.includes("CopyTo($JxSi,96)"), false, "no standard handle is passed");
  assert.ok(suffix.includes("InitializeProcThreadAttributeList($al,2,0,$sz)"), "two attributes");
  assert.ok(suffix.includes("[IntPtr]0x2000D,$jl,[IntPtr]8") && suffix.includes("[IntPtr]0x20016,$pc,[IntPtr]8"));
  // The initialized list is registered at once and deleted by one routine on every path: after the create attempt,
  // and before any native memory is freed on a refusal between JxAttr and the create.
  assert.equal(count("$JX::DeleteProcThreadAttributeList("), 1);
  assert.ok(suffix.includes("InitializeProcThreadAttributeList($al,2,0,$sz)){return $Z};$JxS.Attr=$al"));
  assert.ok(suffix.includes("function JxDeleteAttr{if($null -ne $JxS -and $null -ne $JxS.Attr -and $JxS.Attr -ne $Z){$al=$JxS.Attr;$JxS.Attr=$Z;try{$JX::DeleteProcThreadAttributeList($al)}catch{$script:CloseFailed=$true}}}"));
  assert.ok(suffix.includes("function JxFree{JxDeleteAttr;foreach"));
  assert.ok(suffix.includes("\nJxDeleteAttr\nif(-not $JxMade)"));
  assert.ok(suffix.includes("Pc=$Z;Attr=$Z;Qr=$Z"));
  for (const absent of ["0x20002", "0x0008040C", "$JX::SetHandleInformation(", "JxAttr $JxS.Wr", "$JxS.Wr.ToInt64()", "JxClose $JxS.Wr", "$JxOut=JxDrain", "fixture-stdout"]) {
    assert.equal(suffix.includes(absent), false, absent);
  }
  assert.ok(suffix.includes("[BitConverter]::ToUInt32($JxLimR,16) -eq 0x2000"), "KILL_ON_JOB_CLOSE read back");
  // The inbox pseudoconsole: one create (build 17763+), console-side ends closed and checked, closed only on the background thunk.
  assert.equal(count("$JX::CreatePseudoConsole("), 1);
  assert.ok(suffix.includes(`$JX::CreatePseudoConsole((${SUSPENDED_FIXTURE_CONPTY_ROWS} -shl 16) -bor ${SUSPENDED_FIXTURE_CONPTY_COLS},$JxS.Qr,$JxS.Ow,0,$JxHpc)`));
  assert.ok(suffix.includes("[Environment]::OSVersion.Version.Build -lt 17763){JfRefuse 'fixture-pty'}"));
  assert.ok(suffix.includes("$JxQc=JxClose $JxS.Qr;$JxS.Qr=$Z;$JxOc=JxClose $JxS.Ow;$JxS.Ow=$Z"));
  assert.ok(suffix.includes("if(-not ($JxQc -and $JxOc)){JfRefuse 'fixture-pty'}"));
  assert.equal(count("ClosePseudoConsole"), 2, "one interop definition and one emitted thunk; never called on the main thread");
  assert.equal(count("$JX::ClosePseudoConsole("), 0);
  assert.ok(suffix.includes("$th.Start([object]$JxS.Pc);$JxS.Pc=$Z"));
  // Order: pseudoconsole, attribute list, full recheck, maybe-created, create; the same grant chain; then exit, console, sentinel, recheck.
  order("$JX::CreatePseudoConsole(", "$JxAl=JxAttr $JxS.Pc");
  order("$JxAl=JxAttr $JxS.Pc", "$JxR1=JxRecheckAll");
  assert.ok(suffix.includes("$JxR1=JxRecheckAll\nJfDeadline\nif((JfNowMs) -ge $JxRunEnd){JfRefuse 'fixture-create-deadline'}\n$JxS.Maybe=$true\n$JxMade=$JX::CreateProcessW("),
    "the full recheck, the deadline, and maybe-created immediately precede the single create");
  order("$JxDecision=JxDecide $JxClient", "$JxR2=JxRecheckAll");
  order("$JxR2=JxRecheckAll", "$JxA2=JxAdmit");
  order("$JxA2=JxAdmit", "$JX::ResumeThread($JxS.T)");
  assert.equal(count("$JX::ResumeThread("), 1, "exactly one resume call site");
  order("$JX::ResumeThread($JxS.T)", "if(-not (JxExitWait $JxExitEnd)){JfRefuse 'fixture-exit-timeout'}");
  order("if(-not (JxExitWait $JxExitEnd))", "if($JxJ.Total -ne 1)");
  order("if($JxJ.Total -ne 1)", "JfLine ('EXITED CODE=0 JOB=empty TOTAL=1 T='");
  order("JfLine ('EXITED CODE=0 JOB=empty TOTAL=1 T='", "if((JxPtyDown) -cne 'closed'){JfRefuse 'fixture-console'}");
  order("if((JxPtyDown) -cne 'closed'){JfRefuse 'fixture-console'}", "$JxSeen=JxSentinel;if($JxSeen -cne '1'){JfRefuse 'fixture-sentinel'}");
  order("$JxSeen=JxSentinel;if($JxSeen -cne '1'){JfRefuse 'fixture-sentinel'}", "JfLine ('CONSOLE CLOSED=1 EOF=1 BYTES='");
  order("JfLine ('CONSOLE CLOSED=1 EOF=1 BYTES='", "foreach($h in @($JxS.T,$JxS.P,$JxS.Job))");
  order("foreach($h in @($JxS.T,$JxS.P,$JxS.Job))", "if($JxCh.Count -ne 0){JfRefuse 'fixture-child-close'}");
  order("if($JxCh.Count -ne 0){JfRefuse 'fixture-child-close'}", "$JxR3=JxRecheckAll");
  order("$JxR3=JxRecheckAll", "if(-not (JfRelease)){JfRefuse 'release'}");
  // The close is concurrent with the drain, bounded, and requires the close to return AND EOF; a pending read end is never closed.
  const down = suffix.slice(suffix.indexOf("function JxPtyDown{"), suffix.indexOf("function JxSentinel{"));
  assert.ok(down.includes(`$end=[Math]::Min((JfNowMs)+${SUSPENDED_FIXTURE_CONPTY_CLOSE_MS},$CutoffMs-1000.0)`));
  assert.ok(down.includes("while($true){JxPump;if(-not $joined -and $th.Join(0))"));
  assert.ok(down.includes("if(-not $ok -or -not $joined -or -not $st.Eof -or $st.Failed -or (JfNowMs) -ge $end){$ok=$false}"));
  assert.ok(down.includes("elseif($JxS.Or -ne $Z){[void]$JxCh.Remove($JxS.Or);$script:CloseFailed=$true;$ok=$false}"));
  // Every settlement closes the console after the job is empty and before any owned handle; a failed close is never settled.
  const teardown = suffix.slice(suffix.indexOf("function JxTeardown{"), suffix.indexOf("function JxSettle("));
  // After a known create the teardown re-proves the one-member lifetime, not only an empty job.
  assert.ok(teardown.includes("$jr=JxEmpty $end;if($null -ne $jr -and (-not $JxS.Created -or $jr.Total -eq 1)){$job='empty'}else{$job='unknown';$ok=$false}"));
  assert.equal(teardown.includes("if($null -ne (JxEmpty $end)){$job='empty'}"), false);
  const inTeardown = (a: string, b: string): void => assert.ok(teardown.indexOf(a) >= 0 && teardown.indexOf(a) < teardown.indexOf(b), `teardown: ${a} < ${b}`);
  inTeardown("TerminateJobObject($JxS.Job,$JxTerm)", "JxEmpty $end");
  inTeardown("JxEmpty $end", "if((JxPtyDown) -ceq 'failed'){$ok=$false}");
  inTeardown("if((JxPtyDown) -ceq 'failed'){$ok=$false}", "foreach($h in @($JxCh.ToArray())){if(-not (JxClose $h)){$ok=$false}}");
  assert.ok(suffix.includes("if($JxS.Maybe -or $JxS.Created){JxSettle 'refused' $stage}\nif((JxPtyDown) -ceq 'failed'){$JxS.Maybe=$true;JxSettle 'uncertain' $stage}"),
    "a pre-create refusal with an unproven console close is uncertain, never REFUSED");
  assert.ok(suffix.includes("$JxSeen=JxSentinel;if(-not $JxS.ResumeAttempted -and $JxSeen -cne '0'){$kind='uncertain'}"));
  assert.ok(suffix.includes("' CODE='+$script:Code+' PTY='+$JxS.PtyRes+' SENTINEL='+$JxSeen)"));
  // The only console input is the fixed DA1 reply, bounded, never while stopping or closing.
  assert.equal(count("$JxS.PtyIn.Write("), 1);
  assert.ok(suffix.includes("$JxS.PtyIn.Write($JxDaReply,0,$JxDaReply.Length)"));
  assert.ok(suffix.includes("$JxDaReply=[Text.Encoding]::ASCII.GetBytes([string][char]27+'[?1;2c')"));
  assert.ok(suffix.includes(`while($JxS.Da -lt $da -and $JxS.Da -lt ${SUSPENDED_FIXTURE_CONPTY_MAX_DA})`));
  assert.ok(suffix.includes("if($JxS.Stopping -or $JxS.Closing -or $null -eq $JxS.PtyIn){continue}"));
  // VT handling on the closed, bounded transcript: inert escapes removed, every other escape breaks the printable run;
  // exact sentinel occurrence inside one run; any leftover escape is unprovable (behaviour: the conpty sentinel test).
  assert.ok(suffix.includes(`if($st.Bytes -gt ${SUSPENDED_FIXTURE_CONPTY_MAX_BYTES}){$st.Over=$true;continue}`));
  // Strict UTF-8: a malformed sequence, or a truncated one left in the decoder at EOF, makes the transcript unknown
  // while the pipe keeps draining for cleanup (grant and veto alike).
  assert.ok(suffix.includes("BadUtf8=$false;Bytes=0;Dec=[Text.UTF8Encoding]::new($false,$true).GetDecoder()"));
  assert.equal(suffix.includes("[Text.UTF8Encoding]::new($false,$false)"), false);
  assert.ok(suffix.includes("$st.Dec.GetChars($st.Buf,0,0,$st.Chars,0,$true)}catch{$st.BadUtf8=$true}};$st.Eof=$true"));
  assert.ok(suffix.includes("if($st.BadUtf8){continue};try{$c=$st.Dec.GetChars($st.Buf,0,$n,$st.Chars,0);[void]$st.Text.Append($st.Chars,0,$c)}catch{$st.BadUtf8=$true;continue}"));
  assert.ok(suffix.includes("if($JxS.PtyRes -cne 'closed' -or $null -eq $st -or $st.Over -or $st.BadUtf8){return 'x'}"));
  // One stripping pass over the original transcript; the replacement text is never scanned again.
  assert.equal(count("[regex]::Replace("), 1);
  assert.ok(suffix.includes("$vis=[regex]::Replace($st.Text.ToString(),'"));
  assert.ok(suffix.includes("',[Text.RegularExpressions.MatchEvaluator]{param($vm)if($vm.Groups['i'].Success){''}else{[string][char]10}})"));
  assert.equal(suffix.includes("[regex]::Replace($vis"), false, "no second pass over replaced text");
  assert.ok(suffix.includes(String.raw`if([regex]::IsMatch($vis,'[\x0e\x0f\x1b\x80-\x9f]')){return 'x'}`));
  assert.ok(suffix.includes(`'(?<![0-9A-Za-z-])${PTY_SENTINEL_TEXT}(?![0-9A-Za-z\\x08])'`));
  assert.ok(suffix.includes(`OUT='+(JfSha '${PTY_SENTINEL_TEXT}')+'`));
  assert.ok(suffix.includes(`$st.F.S -ceq '${FIXTURE_ART.image.length}' -and $st.Sha -ceq '${FIXTURE_ART.imageSha256}'`));
  // Nothing is reopened by path or PID; no other process, handle, write, or loader API.
  assert.equal(launch.source.split("CreateFileW(").length - 1, 1);
  for (const forbidden of [
    "OpenProcess", "OpenThread", "DuplicateHandle", "ShellExecute", "WinExec", "Start-Process", "Invoke-Expression", "Add-Type",
    "WriteFile", "DeleteFile", "MoveFile", "SetSecurityInfo", "SetFileInformationByHandle", "LoadLibrary", "-EncodedCommand", "conpty.dll", "OpenConsole",
  ]) {
    assert.equal(suffix.includes(forbidden), false, forbidden);
  }
});

test("conpty sentinel: the shipped patterns count the exact text only inside one printable run; a cursor move, reposition, overwrite, or leftover escape never yields a proof", () => {
  const launch = composeSuspendedFixtureConptyLaunch(PS_PATH, fixtureSpec(), 9_000, "e".repeat(32), 123_456.5, FIXTURE_SENTINEL);
  // The one shipped pass: the combined pattern over the ORIGINAL transcript and its exact evaluator (inert branch `i`
  // becomes empty, every other match a line feed).
  const evaluator = "[Text.RegularExpressions.MatchEvaluator]{param($vm)if($vm.Groups['i'].Success){''}else{[string][char]10}}";
  const stripAt = launch.source.indexOf("$vis=[regex]::Replace($st.Text.ToString(),'");
  const stripEnd = launch.source.indexOf(`',${evaluator})\n`, stripAt);
  assert.ok(stripAt >= 0 && stripEnd > stripAt, "the single stripping pass and its evaluator are in the composed source");
  const strip = launch.source.slice(stripAt + "$vis=[regex]::Replace($st.Text.ToString(),'".length, stripEnd);
  assert.equal(strip.includes("'"), false);
  assert.equal(launch.source.split("[regex]::Replace(").length - 1, 1, "no second pass reparses replacement text");
  const exact = /\$hit=\[regex\]::Matches\(\$vis,'([^']+)'\)\.Count/u.exec(launch.source)?.[1];
  const unknown = /if\(\[regex\]::IsMatch\(\$vis,'([^']+)'\)\)\{return 'x'\}/u.exec(launch.source)?.[1];
  assert.ok(exact !== undefined && unknown !== undefined, "the counting and unknown patterns are in the composed source");
  assert.equal(strip, "(?<i>" + String.raw`\x1b\[[0-9;:]*m|\x1b\[\?25[hl]|\x1b\][^\x00-\x1f\x7f-\x9f]*(?:\x07|\x1b\\)|\x1b[=>]` + ")|(?:"
    + String.raw`\x1b\[[0-?]*[ -/]*[@-~]|\x1b[78DEHMc]` + ")", "closed inert branch (text-only OSC payload, exact BEL or ESC \\ end), then the boundary branch");
  assert.equal(exact, `(?<![0-9A-Za-z-])${PTY_SENTINEL_TEXT}(?![0-9A-Za-z\\x08])`);
  assert.equal(unknown, String.raw`[\x0e\x0f\x1b\x80-\x9f]`);
  assert.equal(strip.includes("\\x1b[()]"), false, "charset designation is never stripped as inert");
  // JxSentinel's counting over the exact shipped patterns and evaluator (the .NET and ECMAScript syntax they use coincide:
  // ordered alternation, leftmost match, one left-to-right pass whose replacements are never rescanned).
  const count = (transcript: string): string => {
    const vis = transcript.replace(new RegExp(strip, "g"), (...args: unknown[]) => {
      const groups = args[args.length - 1] as Record<string, string | undefined>;
      return groups.i !== undefined ? "" : "\n";
    });
    if (new RegExp(unknown!).test(vis)) return "x";
    const all = vis.match(/prg-wjf-sentinel/g)?.length ?? 0;
    const hit = vis.match(new RegExp(exact!, "g"))?.length ?? 0;
    return all !== hit || hit > 9 ? "x" : String(hit);
  };
  const E = "\x1b";
  const head = "prg-wjf-sentinel";
  const nonce = FIXTURE_SENTINEL;
  const cases: Array<[string, string, string]> = [
    ["plain line", `${PTY_SENTINEL_TEXT}\r\n`, "1"],
    ["conhost-style framing around the line", `${E}[?25l${E}[2J${E}[m${E}[H${E}]0;C:\\fixture.exe\x07${PTY_SENTINEL_TEXT}\r\n${E}[?25h`, "1"],
    ["SGR inside the run", `prg-wjf-${E}[1msentinel ${nonce}${E}[0m\r\n`, "1"],
    ["no output", "\r\n", "0"],
    ["two copies", `${PTY_SENTINEL_TEXT}\r\n${PTY_SENTINEL_TEXT}\r\n`, "2"],
    ["cursor forward between the prefix and the nonce", `${head} ${E}[1C${nonce}\r\n`, "x"],
    ["cursor forward in place of the space", `${head}${E}[1C${nonce}\r\n`, "x"],
    ["absolute reposition before the nonce", `${head} ${E}[1;18H${nonce}\r\n`, "x"],
    ["cursor save and restore inside the nonce", `${head} ${nonce.slice(0, 4)}${E}7${nonce.slice(4)}\r\n`, "x"],
    ["character erase inside the nonce", `${head} ${nonce.slice(0, 4)}${E}[1X${nonce.slice(4)}\r\n`, "x"],
    ["screen switch between the prefix and the nonce", `${head} ${E}[?1049h${nonce}\r\n`, "x"],
    ["carriage return inside the run", `${head} \r${nonce}\r\n`, "x"],
    ["backspace right after the text", `${PTY_SENTINEL_TEXT}\x080\r\n`, "x"],
    ["a longer token", `${PTY_SENTINEL_TEXT}0\r\n`, "x"],
    ["unterminated OSC", `${E}]0;title${PTY_SENTINEL_TEXT}\r\n`, "x"],
    ["8-bit CSI", `\x9b1C${PTY_SENTINEL_TEXT}\r\n`, "x"],
    ["DEC graphics changes the sentinel glyphs", `${E}(0${PTY_SENTINEL_TEXT}${E}(B\r\n`, "x"],
    ["G1 designation", `${E})0${PTY_SENTINEL_TEXT}\r\n`, "x"],
    ["unsupported charset shift", `\x0e${PTY_SENTINEL_TEXT}\x0f\r\n`, "x"],
    ["sentinel in an unsupported 8-bit OSC", `\x9d0;${PTY_SENTINEL_TEXT}\x9c`, "x"],
    ["OSC ended by ESC backslash", `${E}]0;C:\\fixture.exe${E}\\${PTY_SENTINEL_TEXT}\r\n`, "1"],
    ["OSC with non-ASCII title text", `${E}]0;C:\\fixtur\u00e9.exe\x07${PTY_SENTINEL_TEXT}\r\n`, "1"],
    ["U+009C inside an OSC may end it before the sentinel", `${E}]0;t\x9c${PTY_SENTINEL_TEXT}\x07\r\n`, "x"],
    ["U+009C inside an OSC (veto: never a zero)", `${E}]0;t\x9c${PTY_SENTINEL_TEXT}\x07`, "x"],
    ["OSC cancelled by CAN prints the sentinel", `${E}]0;title\x18${PTY_SENTINEL_TEXT}\x07\r\n`, "x"],
    ["OSC cancelled by SUB prints the sentinel", `${E}]0;title\x1a${PTY_SENTINEL_TEXT}${E}\\\r\n`, "x"],
    ["C0 inside an otherwise empty OSC", `${E}]0;\r\n\x07\r\n`, "x"],
    ["DEL inside an OSC", `${E}]0;t\x7f\x07${PTY_SENTINEL_TEXT}\r\n`, "x"],
    ["embedded SGR in a malformed CSI never forms a cursor move", `${E}[1${E}[mC${PTY_SENTINEL_TEXT}\r\n`, "x"],
    ["removing an SGR never joins a lone ESC into a CSI", `${E}${E}[m[1C${PTY_SENTINEL_TEXT}\r\n`, "x"],
    ["removing an OSC never joins a lone ESC into a CSI", `${E}${E}]0;t\x07[1C${PTY_SENTINEL_TEXT}\r\n`, "x"],
  ];
  for (const [label, transcript, expected] of cases) assert.equal(count(transcript), expected, label);
});

test("conpty stages: every literal the derived suffix can refuse or settle with is in the closed ConPTY vocabulary; the detached vocabulary is unchanged", () => {
  const template = suspendedFixtureConptySuffixTemplate();
  const known = [...WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES, ...SUSPENDED_FIXTURE_STAGES, ...SUSPENDED_FIXTURE_CONPTY_STAGES] as readonly string[];
  const literals = [
    ...[...template.matchAll(/JfRefuse '([a-z-]+)'/gu)].map((match) => match[1]!),
    ...[...template.matchAll(/JxSettle '[a-z]+' '([a-z-]+)'/gu)].map((match) => match[1]!),
  ];
  for (const literal of literals) assert.ok(known.includes(literal), literal);
  for (const stage of SUSPENDED_FIXTURE_CONPTY_STAGES) {
    assert.ok(literals.includes(stage), `${stage} is emitted`);
    assert.equal((SUSPENDED_FIXTURE_STAGES as readonly string[]).includes(stage), false, `${stage} stays out of the detached vocabulary`);
  }
  assert.equal(literals.includes("fixture-stdout"), false, "no stdout pipe stage in the ConPTY suffix");
  assert.deepEqual(CONPTY_STAGES_PRE_CREATE_AFTER_VOTE, [...STAGES_PRE_CREATE_AFTER_VOTE, "fixture-pty"]);
  assert.equal(CONPTY_STAGES_CREATED_BEFORE_CLIENT.includes("fixture-pipe"), false);
  assert.ok(STAGES_CREATED_BEFORE_CLIENT.includes("fixture-pipe"), "detached keeps its post-create pipe close stage");
});

test("conpty requests refuse before any spawn", async () => {
  const spec = fixtureSpec();
  const probe = { platform: "win32" as const, spawn: noSpawn(), helperHost: FAKE_HOST };
  const notStarted = { status: "not-created", reason: "invalid-request", helper: "not-started" };
  assert.deepEqual(await runSuspendedFixtureConpty(spec, fixtureOptions(), { ...probe, platform: "linux" }), { ...notStarted, reason: "unsupported-platform" });
  assert.deepEqual(await runSuspendedFixtureConpty(spec, { ...fixtureOptions(), sentinel: "nope" }, probe), notStarted);
  assert.deepEqual(await runSuspendedFixtureConpty(spec, { ...fixtureOptions(), deadlineMs: SUSPENDED_FIXTURE_MAX_DEADLINE_MS + 1 }, probe), notStarted);
  assert.deepEqual(await runSuspendedFixtureConpty(portableSpec() as WindowsJointLaunchFenceSpec, fixtureOptions(), probe), notStarted);
  assert.deepEqual(await runSuspendedFixtureConpty(spec, { ...fixtureOptions(), extra: 1 } as never, probe), notStarted);
});

test("conpty supervisor: classified hold, one CREATE-PTY vote, one synchronous grant over the admitted child, exact exit, closed console with the sentinel once, rechecked and released", async () => {
  const spec = fixtureSpec();
  const run = ptyFake(spec);
  const views: SuspendedFixtureView[] = [];
  const result = await runSuspendedFixtureConpty(spec, fixtureOptions((view) => { views.push(view); return true; }), fixtureProbe(run));
  assert.equal(result.status, "exited", JSON.stringify(result));
  if (result.status !== "exited") return;
  assert.equal(views.length, 1);
  assert.deepEqual(views[0]!.client, { pid: "4321", creation: "133000000000000000" });
  assert.equal(run.lines.length, 2);
  assert.match(run.lines[0]!, /^AUTH CREATE-PTY [0-9a-f]{64}$/u);
  assert.match(run.lines[1]!, /^AUTH RESUME-PTY [0-9a-f]{64}$/u);
  assert.equal(run.ended(), true);
  assert.equal(result.sentinelSha256, PTY_SENTINEL_SHA);
  assert.deepEqual(result.console, { bytes: 212, daAnswered: 1, closeMs: 12.5 });
  assert.equal(result.objects.find((object) => object.role === "image")!.sha256, FIXTURE_ART.imageSha256);
  for (const key of ["heldMs", "createMs", "decideMs", "resumeMs", "exitMs", "consoleMs", "closeMs", "settleMs", "totalMs"] as const) {
    assert.equal(typeof result.timings[key], "number", key);
  }
  assert.ok(result.timings.createMs >= -1 && result.timings.exitMs! >= 0 && result.timings.consoleMs! >= 0);
  // The detached runner never accepts the ConPTY transcript, and the ConPTY runner never accepts the detached one.
  const crossDetached = await runSuspendedFixture(spec, fixtureOptions(), fixtureProbe(ptyFake(spec)));
  assert.equal(crossDetached.status, "not-created", "a detached CREATE vote is refused by a CREATE-PTY helper before anything exists");
  const crossConpty = await runSuspendedFixtureConpty(spec, fixtureOptions(), fixtureProbe(fixtureFake(spec)));
  assert.equal(crossConpty.status, "not-created", "a CREATE-PTY vote is refused by a detached helper before anything exists");
});

test("conpty supervisor: a false, throwing, asynchronous, or late owner decision vetoes; only the exact closed-console, sentinel-free veto receipt is accepted", async () => {
  const spec = fixtureSpec();
  for (const decide of [() => false, () => { throw new Error("no"); }, () => Promise.resolve(true) as never, () => Promise.reject(new Error("rejected")) as never, () => 1 as never]) {
    const run = ptyFake(spec);
    const result = await runSuspendedFixtureConpty(spec, fixtureOptions(decide), fixtureProbe(run));
    assert.equal(result.status, "vetoed", JSON.stringify(result));
    if (result.status !== "vetoed") continue;
    assert.deepEqual(result.client, { pid: "4321", creation: "133000000000000000" });
    assert.equal(typeof result.timings.settleMs, "number");
    assert.equal(result.timings.resumeMs, undefined, "no resume edge on a veto");
    assert.match(run.lines[1]!, /^VETO RESUME-PTY [0-9a-f]{64}$/u);
    assert.equal(run.lines.some((line) => line.startsWith("AUTH RESUME")), false);
    assert.equal(run.ended(), true);
  }
  // A literal true after the resume cutoff is sealed as a veto.
  const resumeEnd = 10_000 - 400 - SUSPENDED_FIXTURE_CLEANUP_MS;
  let clock = 0;
  const late = ptyFake(spec);
  const lateResult = await runSuspendedFixtureConpty(spec, fixtureOptions(() => { clock = resumeEnd; return true; }), { ...fixtureProbe(late), now: () => clock });
  assert.equal(lateResult.status, "vetoed", JSON.stringify(lateResult));
  assert.match(late.lines[1]!, /^VETO RESUME-PTY [0-9a-f]{64}$/u);
  // Veto receipts that do not prove the closed console, a sentinel-free transcript, and the exact settlement are uncertain.
  const vetoCases: Array<[string, (ctx: FixtureFakeContext) => string[], number]> = [
    ["console close failed", (ctx) => [ptyChecked(ctx), ptySettledLine("vetoed", "decide", 0, "terminated", "empty", "ok", "ok", "failed", "x")], SUSPENDED_FIXTURE_VETOED_EXIT],
    ["console never made", (ctx) => [ptyChecked(ctx), ptySettledLine("vetoed", "decide", 0, "terminated", "empty", "ok", "ok", "none")], SUSPENDED_FIXTURE_VETOED_EXIT],
    ["sentinel printed without a resume", (ctx) => [ptyChecked(ctx), ptySettledLine("vetoed", "decide", 0, "terminated", "empty", "ok", "ok", "closed", "1")], SUSPENDED_FIXTURE_VETOED_EXIT],
    ["unstrippable transcript", (ctx) => [ptyChecked(ctx), ptySettledLine("vetoed", "decide", 0, "terminated", "empty", "ok", "ok", "closed", "x")], SUSPENDED_FIXTURE_VETOED_EXIT],
    ["detached-format veto receipt", (ctx) => [ptyChecked(ctx), settledLine("vetoed", "decide", 0, "terminated", "empty", "ok")], SUSPENDED_FIXTURE_VETOED_EXIT],
    ["no CHECKED record", () => [ptySettledLine("vetoed", "decide", 0, "terminated", "empty", "ok")], SUSPENDED_FIXTURE_VETOED_EXIT],
    ["child not proven signalled", (ctx) => [ptyChecked(ctx), ptySettledLine("vetoed", "decide", 0, "unknown", "empty", "ok")], SUSPENDED_FIXTURE_VETOED_EXIT],
    ["job not proven empty", (ctx) => [ptyChecked(ctx), ptySettledLine("vetoed", "decide", 0, "terminated", "unknown", "ok")], SUSPENDED_FIXTURE_VETOED_EXIT],
    ["uncertain settlement", (ctx) => [ptyChecked(ctx), ptySettledLine("uncertain", "decide", 0, "terminated", "empty", "ok", "ok", "failed", "x")], SUSPENDED_FIXTURE_UNCERTAIN_EXIT],
    ["veto with a console record", (ctx) => [ptyConsole(), ptyChecked(ctx), ptySettledLine("vetoed", "decide", 0, "terminated", "empty", "ok")], SUSPENDED_FIXTURE_VETOED_EXIT],
  ];
  for (const [label, lines, exit] of vetoCases) {
    const run = ptyFake(spec, { afterDecision: (ctx) => ({ lines: lines(ctx), exit }) });
    const result = await runSuspendedFixtureConpty(spec, fixtureOptions(() => false), fixtureProbe(run));
    assert.equal(result.status, "uncertain", `${label}: ${JSON.stringify(result)}`);
  }
});

test("conpty supervisor: closed transcript contradictions after the CREATE-PTY vote are uncertain; only exact receipts are settled or not-created", async () => {
  const spec = fixtureSpec();
  const uncertainCases: Array<[string, FixtureFakeScript, boolean]> = [
    ["detached CLIENT body", { afterCreate: () => ({ lines: [FIXTURE_CLIENT] }) }, true],
    ["CLIENT stamped before the CREATE vote", { afterCreate: () => ({ lines: [ptyClient(-60_000)] }) }, true],
    ["CLIENT stamped after its receipt", { afterCreate: () => ({ lines: [ptyClient(60_000)] }) }, true],
    ["detached EXITED record", { afterDecision: (ctx) => ({ lines: [ptyResumed(), `EXITED CODE=0 BYTES=${FIXTURE_ART.stdout.length} OUT=${FIXTURE_ART.stdoutSha256} JOB=empty TOTAL=1`, ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["missing CONSOLE record", { afterDecision: (ctx) => ({ lines: ptyGrantedTail(ctx).filter((line) => !line.startsWith("CONSOLE")), exit: 0 }) }, true],
    ["CONSOLE before EXITED", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyConsole(), ptyExited(), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["duplicated CONSOLE", { afterDecision: (ctx) => { const tail = ptyGrantedTail(ctx); return { lines: [...tail.slice(0, 3), tail[2]!, ...tail.slice(3)], exit: 0 }; } }, true],
    ["wrong sentinel digest", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole("0".repeat(64)), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["console over the byte bound", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole(PTY_SENTINEL_SHA, SUSPENDED_FIXTURE_CONPTY_MAX_BYTES + 1), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["console too short to hold the sentinel", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole(PTY_SENTINEL_SHA, 1), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["console one byte short of the sentinel", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole(PTY_SENTINEL_SHA, PTY_SENTINEL_TEXT.length - 1), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["console close past its window", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole().replace("CLOSEMS=12.5", `CLOSEMS=${SUSPENDED_FIXTURE_CONPTY_CLOSE_MS}.1`), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["sentinel count other than one", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole().replace("SENTINEL=1", "SENTINEL=2"), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["console without EOF", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole().replace("EOF=1", "EOF=0"), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["too many DA1 replies", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole().replace("DA=1", `DA=${SUSPENDED_FIXTURE_CONPTY_MAX_DA + 1}`), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["RESUMED stamped before the decision vote", { afterDecision: (ctx) => ({ lines: [ptyResumed(-60_000), ptyExited(), ptyConsole(), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["EXITED stamped before RESUMED", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(-60_000), ptyConsole(), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["CONSOLE stamped after its receipt", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole(PTY_SENTINEL_SHA, 212, 60_000), ptyChecked(ctx), `RELEASED N=${ctx.count}`], exit: 0 }) }, true],
    ["success records with a refusal exit", { afterDecision: (ctx) => ({ lines: ptyGrantedTail(ctx), exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["detached-format settled refusal", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), settledLine("refused", "fixture-sentinel", 1, "exited")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["settled refusal with a failed console close", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptySettledLine("refused", "fixture-sentinel", 1, "exited", "empty", "skipped", "ok", "failed", "x")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["sentinel refusal claiming the proven count", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptySettledLine("refused", "fixture-sentinel", 1, "exited", "empty", "skipped", "ok", "closed", "1")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["sentinel refusal before EXITED", { afterDecision: () => ({ lines: [ptyResumed(), ptySettledLine("refused", "fixture-sentinel", 1, "exited", "empty", "skipped", "ok", "closed", "0")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["console-close refusal settled", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptySettledLine("refused", "fixture-console", 1, "exited", "empty", "skipped", "ok", "closed", "1")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["stdout stage in the ConPTY mode", { afterDecision: () => ({ lines: [ptyResumed(), ptySettledLine("refused", "fixture-stdout", 1, "exited", "empty", "skipped", "ok", "closed", "1")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["post-CONSOLE refusal without the proven sentinel", { afterDecision: (ctx) => ({ lines: [ptyResumed(), ptyExited(), ptyConsole(), ptySettledLine("refused", "recheck-descriptor", 1, "exited", "empty", "skipped", "ok", "closed", "0")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["never-resumed refusal with a printed sentinel", { afterDecision: () => ({ lines: [ptySettledLine("refused", "fixture-resume-deadline", 0, "terminated", "empty", "skipped", "ok", "closed", "1")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["post-create pipe stage before CLIENT", { afterCreate: () => ({ lines: [ptySettledLine("refused", "fixture-pipe", 0, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["admission refusal with an unproven console", { afterCreate: () => ({ lines: [ptySettledLine("refused", "fixture-client-not-suspended", 0, "terminated", "empty", "skipped", "ok", "failed", "x")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["uncertain pre-create console", { afterCreate: () => ({ lines: [ptySettledLine("uncertain", "fixture-attr", 0, "unknown", "empty", "skipped", "ok", "failed", "x")], exit: SUSPENDED_FIXTURE_UNCERTAIN_EXIT }) }, true],
    ["pre-create stdout refusal", { afterCreate: () => ({ lines: ["REFUSED fixture-stdout RELEASE=ok CODE=00000000"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) }, true],
    ["failed release after a possible create", { afterCreate: () => ({ lines: ["REFUSED fixture-create RELEASE=failed CODE=00000005"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) }, true],
    ["failed release on a pseudoconsole refusal", { afterCreate: () => ({ lines: ["REFUSED fixture-pty RELEASE=failed CODE=80070057"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) }, true],
    ["job-settle refusal with an empty but two-member lifetime", { afterDecision: () => ({ lines: [ptyResumed(), ptySettledLine("refused", "fixture-job-settle", 1, "exited", "empty", "skipped", "ok", "closed", "1").replace("CODE=00000000", "CODE=00000002")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["job-settle refusal with an unproven job", { afterDecision: () => ({ lines: [ptyResumed(), ptySettledLine("refused", "fixture-job-settle", 1, "exited", "empty", "skipped", "ok", "closed", "1").replace("CODE=00000000", "CODE=ffffffff")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    // Unknown console evidence or a failed handle close after a possible create is never a settled refusal.
    ["unstrippable transcript after EXITED", { afterDecision: () => ({ lines: [ptyResumed(), ptyExited(), ptySettledLine("refused", "fixture-sentinel", 1, "exited", "empty", "skipped", "ok", "closed", "x")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["unstrippable transcript after an exit timeout", { afterDecision: () => ({ lines: [ptyResumed(), ptySettledLine("refused", "fixture-exit-timeout", 1, "terminated", "empty", "skipped", "ok", "closed", "x")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["failed child-handle close after CONSOLE", { afterDecision: () => ({ lines: [ptyResumed(), ptyExited(), ptyConsole(), ptySettledLine("refused", "fixture-child-close", 1, "exited", "empty", "skipped", "failed", "closed", "1")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["failed held release after the grant's CHECKED", { afterDecision: (ctx) => ({ lines: [...ptyGrantedTail(ctx).slice(0, 4), ptySettledLine("refused", "release", 1, "exited", "empty", "skipped", "failed", "closed", "1")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["failed release with a sentinel refusal", { afterDecision: () => ({ lines: [ptyResumed(), ptyExited(), ptySettledLine("refused", "fixture-sentinel", 1, "exited", "empty", "skipped", "failed", "closed", "0")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["failed release on a never-resumed refusal", { afterDecision: () => ({ lines: [ptySettledLine("refused", "fixture-resume-deadline", 0, "terminated", "empty", "skipped", "failed")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
    ["failed release on an admission refusal before CLIENT", { afterCreate: () => ({ lines: [ptySettledLine("refused", "fixture-client-not-suspended", 0, "terminated", "empty", "skipped", "failed")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true],
  ];
  for (const [label, script, grant] of uncertainCases) {
    const run = ptyFake(spec, script);
    const result = await runSuspendedFixtureConpty(spec, fixtureOptions(() => grant), fixtureProbe(run));
    assert.equal(result.status, "uncertain", `${label}: ${JSON.stringify(result)}`);
    assert.match(run.lines[0]!, /^AUTH CREATE-PTY /u, `${label}: the vote had been written`);
  }
  // Exact receipts at the milestone they belong to.
  const refusedPty = ptyFake(spec, { afterCreate: () => ({ lines: ["REFUSED fixture-pty RELEASE=ok CODE=80070057"], exit: WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT }) });
  assert.deepEqual(await runSuspendedFixtureConpty(spec, fixtureOptions(), fixtureProbe(refusedPty)), {
    status: "not-created", reason: "helper-refused", helper: "closed", helperStage: "fixture-pty", helperRelease: "ok",
  });
  const settled: Array<[string, FixtureFakeScript, boolean, Record<string, unknown>]> = [
    ["sentinel refusal after EXITED", { afterDecision: () => ({ lines: [ptyResumed(), ptyExited(), ptySettledLine("refused", "fixture-sentinel", 1, "exited", "empty", "skipped", "ok", "closed", "0")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true,
      { stage: "fixture-sentinel", resumed: true, child: "exited", helperRelease: "ok" }],
    ["recheck failure after CONSOLE", { afterDecision: () => ({ lines: [ptyResumed(), ptyExited(), ptyConsole(), ptySettledLine("refused", "recheck-descriptor", 1, "exited", "empty", "skipped", "ok", "closed", "1")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true,
      { stage: "recheck-descriptor", resumed: true, child: "exited", helperRelease: "ok" }],
    ["exit timeout after the resume", { afterDecision: () => ({ lines: [ptyResumed(), ptySettledLine("refused", "fixture-exit-timeout", 1, "terminated", "empty", "skipped", "ok", "closed", "0")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true,
      { stage: "fixture-exit-timeout", resumed: true, child: "terminated", helperRelease: "ok" }],
    ["admission refusal before CLIENT", { afterCreate: () => ({ lines: [ptySettledLine("refused", "fixture-client-not-suspended", 0, "terminated")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, true,
      { stage: "fixture-client-not-suspended", resumed: false, child: "terminated", helperRelease: "ok" }],
    ["failed veto recheck", { afterDecision: () => ({ lines: [ptySettledLine("refused", "recheck-descriptor", 0, "terminated", "empty", "failed")], exit: SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT }) }, false,
      { stage: "recheck-descriptor", resumed: false, child: "terminated", helperRelease: "ok" }],
  ];
  for (const [label, script, grant, expected] of settled) {
    const run = ptyFake(spec, script);
    const result: SuspendedFixtureConptyResult = await runSuspendedFixtureConpty(spec, fixtureOptions(() => grant), fixtureProbe(run));
    assert.deepEqual(result, { status: "refused-settled", helper: "closed", kernelCode: "00000000", ...expected }, label);
  }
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

/* Native inbox-ConPTY variant. One trusted helper holds the exact image and all lane objects across a pseudoconsole
 * create of the generated synthetic PE; only owned fixture paths are written or renamed (and those attempts must fail
 * while held). These are feasibility receipts only: no managed readiness, no daemon or job survival, no real provider. */

function conptyDiagnostic(result: SuspendedFixtureConptyResult, elapsedMs: number, exit: unknown): string {
  const shown = result.status === "exited" ? { ...result, objects: result.objects.length } : result;
  return `conpty fixture: ${JSON.stringify(shown)}; helper exit ${JSON.stringify(exit)}; ${elapsedMs.toFixed(0)} ms in total. `
    + "Per-edge timings are separate from the PowerShell load and held prefix (heldMs) and from any serialized store fixture.";
}

test("native conpty fixture: one held set across one synthetic inbox-ConPTY suspended create and one resume: VT sentinel once, exit 0 on the exact handle, one-member job, console closed to EOF, rechecked and released", native, async (t) => {
  const sentinel = randomBytes(8).toString("hex");
  const artifacts = suspendedFixtureArtifacts(sentinel);
  const sentinelText = `prg-wjf-sentinel ${sentinel}`;
  const fixture = nativeFixture(t, "plugin", artifacts.image);
  const spawn = observed();
  const outcomes: Record<string, string> = {};
  let view: SuspendedFixtureView | undefined;
  const started = performance.now();
  const result = await runSuspendedFixtureConpty(fixture.spec, {
    deadlineMs: SUSPENDED_FIXTURE_MAX_DEADLINE_MS,
    sentinel,
    decide: (seen) => {
      view = seen;
      // The child exists suspended on the pseudoconsole; every held object is still held (owned fixture paths only).
      outcomes["write image"] = attempt(() => closeSync(openSync(fixture.image, "r+")));
      outcomes["write mcp"] = attempt(() => closeSync(openSync(fixture.mcp, "r+")));
      outcomes["rename image dir"] = attempt(() => renameSync(fixture.imageDir, `${fixture.imageDir}-moved`));
      outcomes["rename review"] = attempt(() => renameSync(fixture.review, `${fixture.review}-moved`));
      return true;
    },
  }, { spawn: spawn.spawn });
  const elapsed = performance.now() - started;
  await spawn.closedPromise();
  t.diagnostic(conptyDiagnostic(result, elapsed, spawn.children[0]?.exit));
  t.diagnostic(`held attempts ${JSON.stringify(outcomes)}`);
  assert.equal(result.status, "exited", JSON.stringify(result));
  if (result.status !== "exited") return;
  for (const [name, outcome] of Object.entries(outcomes)) assert.notEqual(outcome, "succeeded", name);
  assert.ok(view !== undefined && view.client.pid === result.client.pid);
  assert.equal(spawn.count(), 1, "one trusted helper process for the hold, the pseudoconsole create, and the resume");
  assert.deepEqual(spawn.children[0]!.exit, { code: 0, signal: null });
  assert.match(spawn.children[0]!.writes.join(""), /^AUTH CREATE-PTY [0-9a-f]{64}\nAUTH RESUME-PTY [0-9a-f]{64}\n$/u, "one create vote and one sealed resume vote");
  assert.equal(result.sentinelSha256, createHash("sha256").update(sentinelText, "ascii").digest("hex"));
  assert.ok(result.console.bytes >= sentinelText.length && result.console.bytes <= SUSPENDED_FIXTURE_CONPTY_MAX_BYTES, JSON.stringify(result.console));
  assert.ok(result.console.daAnswered >= 0 && result.console.daAnswered <= SUSPENDED_FIXTURE_CONPTY_MAX_DA);
  assert.ok(result.console.closeMs >= 0 && result.console.closeMs <= SUSPENDED_FIXTURE_CONPTY_CLOSE_MS);
  assert.deepEqual(result.objects.map((object) => object.path), planWindowsJointLaunchFence(fixture.spec)!.entries.map((entry) => entry.path));
  assert.equal(result.objects.find((object) => object.role === "image")!.sha256, artifacts.imageSha256);
  for (const key of ["heldMs", "createMs", "decideMs", "resumeMs", "exitMs", "consoleMs", "settleMs", "totalMs"] as const) {
    assert.ok(Number.isFinite(result.timings[key]) && result.timings[key]! >= 0, `${key}: ${result.timings[key]}`);
  }
  assert.ok(elapsed <= SUSPENDED_FIXTURE_MAX_DEADLINE_MS + 250, "the original 20 s cap holds");
  assertReleased(fixture);
});

test("native conpty fixture: a veto after the suspended pseudoconsole create terminates the never-resumed child, closes the console to EOF with no sentinel, and releases the held set", native, async (t) => {
  const sentinel = randomBytes(8).toString("hex");
  const artifacts = suspendedFixtureArtifacts(sentinel);
  const fixture = nativeFixture(t, "plugin", artifacts.image);
  const spawn = observed();
  let asked = 0;
  const outcomes: Record<string, string> = {};
  const started = performance.now();
  const result = await runSuspendedFixtureConpty(fixture.spec, {
    deadlineMs: SUSPENDED_FIXTURE_MAX_DEADLINE_MS,
    sentinel,
    decide: () => {
      asked += 1;
      outcomes["write image"] = attempt(() => closeSync(openSync(fixture.image, "r+")));
      outcomes["rename review"] = attempt(() => renameSync(fixture.review, `${fixture.review}-moved`));
      return false;
    },
  }, { spawn: spawn.spawn });
  const elapsed = performance.now() - started;
  await spawn.closedPromise();
  t.diagnostic(conptyDiagnostic(result, elapsed, spawn.children[0]?.exit));
  t.diagnostic(`held attempts ${JSON.stringify(outcomes)}`);
  assert.equal(result.status, "vetoed", JSON.stringify(result));
  if (result.status !== "vetoed") return;
  assert.equal(asked, 1);
  for (const [name, outcome] of Object.entries(outcomes)) assert.notEqual(outcome, "succeeded", name);
  assert.equal(spawn.count(), 1);
  assert.deepEqual(spawn.children[0]!.exit, { code: SUSPENDED_FIXTURE_VETOED_EXIT, signal: null });
  assert.match(spawn.children[0]!.writes.join(""), /^AUTH CREATE-PTY [0-9a-f]{64}\nVETO RESUME-PTY [0-9a-f]{64}\n$/u);
  assert.equal(spawn.children[0]!.writes.join("").includes("AUTH RESUME"), false, "no resume vote was ever written");
  assert.equal(result.timings.resumeMs, undefined, "no resume edge");
  assert.ok(Number.isFinite(result.timings.settleMs) && result.timings.settleMs >= 0);
  assert.ok(elapsed <= SUSPENDED_FIXTURE_MAX_DEADLINE_MS + 250, "the original 20 s cap holds");
  assertReleased(fixture);
});

/* ------------------------------------------- three staged leases, one held pass */

const LR_ROOT = `${OWNED}\\state`;
const LR_IMAGE = { path: IMAGE, dev: "1234", ino: "90", size: "4096" } as const;
const LR_STATE = { path: LR_ROOT, dev: "1234", ino: "91" } as const;
const LR_SETTINGS_TEXT = "{\"hooks\":{}}\n";
const LR_MANIFEST_TEXT = "{\"name\":\"example-plugin\",\"version\":\"1.0.0\",\"description\":\"synthetic example\"}\n";
const LR_HOOKS_TEXT = "{\"hooks\":{}}\n";
const LR_MCP_TEXT = "{\"mcpServers\":{}}\n";
const sha256Text = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

type LayoutEntry = Mutable<WindowsLaunchArtifactHeldLayoutEntry>;
type Layouts = Record<JointLeaseRole, Mutable<WindowsLaunchArtifactHeldLayout>>;

/** Three synthetic staged layouts on one root, in the exact shape the projection returns (plain, mutable copies). */
function syntheticLeaseLayouts(): Layouts {
  let next = 100;
  const make = (role: JointLeaseRole, index: number): Mutable<WindowsLaunchArtifactHeldLayout> => {
    const leaseName = `prg-launch-artifacts-00000000-0000-4000-8000-00000000000${index}`;
    const dir = `${LR_ROOT}\\${leaseName}`;
    const directory = (relative: string, children: string[]): LayoutEntry =>
      ({ relative, path: relative === "." ? dir : `${dir}\\${relative}`, kind: "directory", dev: "1234", ino: String(next++), children });
    const file = (relative: string, text: string): LayoutEntry =>
      ({ relative, path: `${dir}\\${relative}`, kind: "file", dev: "1234", ino: String(next++), size: String(Buffer.byteLength(text, "utf8")), sha256: sha256Text(text) });
    let entries: LayoutEntry[];
    let argv: string[];
    if (role === "review") {
      entries = [
        directory(".", ["example-plugin"]),
        directory("example-plugin", [".claude-plugin", "hooks"]),
        directory("example-plugin\\.claude-plugin", ["plugin.json"]),
        directory("example-plugin\\hooks", ["hooks.json"]),
        file("example-plugin\\.claude-plugin\\plugin.json", LR_MANIFEST_TEXT),
        file("example-plugin\\hooks\\hooks.json", LR_HOOKS_TEXT),
      ];
      argv = ["--plugin-dir", `${dir}\\example-plugin`];
    } else {
      const name = role === "observer" ? "example-settings.json" : "example-mcp.json";
      entries = [directory(".", [name]), file(name, role === "observer" ? LR_SETTINGS_TEXT : LR_MCP_TEXT)];
      argv = role === "observer" ? ["--settings", `${dir}\\${name}`] : [`--mcp-config=${dir}\\${name}`];
    }
    return {
      authority: "none",
      stateRoot: LR_ROOT,
      leaseName,
      lane: JOINT_LEASE_ROLE_LANES[role],
      argv,
      root: { dev: LR_STATE.dev, ino: LR_STATE.ino },
      entries,
      expiresAt: performance.now() + 600_000,
    };
  };
  return { observer: make("observer", 1), review: make("review", 2), mcp: make("mcp", 3) };
}

/** Handle-bound ancestor pins of the synthetic plan (drive root through the image directory). */
const LR_ANCESTORS: ReadonlyMap<string, { dev: string; ino: string }> = new Map([
  ["C:\\", { dev: "1234", ino: "10" }],
  ["C:\\fixtures", { dev: "1234", ino: "11" }],
  [OWNED, { dev: "1234", ino: "12" }],
  [`${OWNED}\\image`, { dev: "1234", ino: "13" }],
]);
const pinSyntheticAncestor = (path: string) => LR_ANCESTORS.get(path) ?? null;

const composeRing = (
  layouts: Layouts,
  image: Mutable<typeof LR_IMAGE> | Record<string, string> = { ...LR_IMAGE },
  stateRoot = { ...LR_STATE },
  pinAncestor: (path: string) => { dev: string; ino: string; size?: string } | null = pinSyntheticAncestor,
) => composeJointLeaseRing(layouts as never, stateRoot, image as never, pinAncestor, performance.now() + JOINT_LEASE_FENCE_DEADLINE_MS);

/** An independently built held view: the plan of a hand-built spec over the same synthetic data. */
function syntheticHeldView(layouts: Layouts): Mutable<WindowsJointLaunchFenceHeldObject>[] {
  const entries = Object.values(layouts).flatMap((layout) => layout.entries);
  const lanePath = (layout: Mutable<WindowsLaunchArtifactHeldLayout>) => layout.entries[1]!.path;
  const plan = planWindowsJointLaunchFence({
    image: { ...LR_IMAGE },
    stateRoot: { ...LR_STATE },
    lanes: {
      observer: { kind: "settings", path: lanePath(layouts.observer) },
      review: { kind: "plugin", path: lanePath(layouts.review) },
      mcp: { kind: "mcp-config", path: lanePath(layouts.mcp) },
    },
    objects: entries.map((entry) => ({ path: entry.path, dev: entry.dev, ino: entry.ino })),
  });
  assert.ok(plan !== null);
  return plan.entries.map((entry, index) => {
    const staged = entries.find((candidate) => candidate.path === entry.path);
    const fileId = `1234:${index.toString(16).padStart(32, "0")}`;
    if (entry.role === "ancestor") return { path: entry.path, role: entry.role, ...LR_ANCESTORS.get(entry.path)!, fileId, links: 1, size: "0", sha256: "" };
    if (entry.role === "image") return { path: entry.path, role: entry.role, dev: LR_IMAGE.dev, ino: LR_IMAGE.ino, fileId, links: 1, size: LR_IMAGE.size, sha256: "f".repeat(64) };
    if (entry.role === "state-root") return { path: entry.path, role: entry.role, dev: LR_STATE.dev, ino: LR_STATE.ino, fileId, links: 1, size: "0", sha256: "" };
    assert.ok(staged !== undefined, entry.path);
    return staged.kind === "file"
      ? { path: entry.path, role: entry.role, dev: staged.dev, ino: staged.ino, fileId, links: 1, size: staged.size, sha256: staged.sha256 }
      : { path: entry.path, role: entry.role, dev: staged.dev, ino: staged.ino, fileId, links: 1, size: "0", sha256: "" };
  });
}

test("lease ring: three staged layouts compose into the canonical plan, and only the exact held view matches", () => {
  const layouts = syntheticLeaseLayouts();
  const composed = composeRing(layouts);
  assert.equal(composed.ok, true, composed.ok ? undefined : composed.reason);
  if (!composed.ok) return;
  const { ring } = composed;
  // C:\, C:\fixtures, the owned directory, the image directory; the image; the state root; ten lane objects.
  assert.deepEqual([ring.heldObjects, ring.laneObjects, ring.laneFiles], [4 + 1 + 1 + 10, 10, 4]);
  const surface = JSON.stringify(ring);
  assert.equal(surface, JSON.stringify({ authority: "none", heldObjects: 16, laneObjects: 10, laneFiles: 4 }), "counts only on its face");
  const view = syntheticHeldView(layouts);
  assert.equal(ring.matches(view), true);
  const variants: Array<[string, (objects: Mutable<WindowsJointLaunchFenceHeldObject>[]) => unknown]> = [
    ["wrong digest", (objects) => { objects.find((object) => object.role === "lane-file")!.sha256 = sha256Text("other"); }],
    ["wrong size", (objects) => { objects.find((object) => object.role === "lane-file")!.size = "999"; }],
    ["wrong identity", (objects) => { objects.find((object) => object.role === "lane-dir")!.ino = "77777"; }],
    ["wrong ancestor identity", (objects) => { objects.find((object) => object.role === "ancestor" && object.path === OWNED)!.ino = "77777"; }],
    ["wrong ancestor volume", (objects) => { objects.find((object) => object.role === "ancestor")!.dev = "4321"; }],
    ["wrong volume", (objects) => { objects.find((object) => object.role === "lane-file")!.dev = "4321"; }],
    ["wrong image size", (objects) => { objects.find((object) => object.role === "image")!.size = "4097"; }],
    ["extra link", (objects) => { objects.find((object) => object.role === "lane-file")!.links = 2; }],
    ["role swapped", (objects) => { objects.find((object) => object.role === "lane-file")!.role = "lane-dir"; }],
    ["case alias", (objects) => { const object = objects.find((entry) => entry.role === "lane-file")!; object.path = object.path.toUpperCase(); }],
    ["duplicated file id", (objects) => { objects[objects.length - 1]!.fileId = objects[objects.length - 2]!.fileId; }],
    ["extra object", (objects) => { objects.push({ ...objects[objects.length - 1]!, path: `${LR_ROOT}\\extra.json`, fileId: "1234:ffff" }); }],
    ["missing object", (objects) => { objects.pop(); }],
    ["reordered", (objects) => { objects.reverse(); }],
  ];
  for (const [label, mutate] of variants) {
    const objects = syntheticHeldView(layouts);
    mutate(objects);
    assert.equal(ring.matches(objects), false, label);
  }
});

test("lease ring: misused digests, identities, extra objects, foreign shapes, and expiry refuse before any helper", () => {
  const variants: Array<[string, (layouts: Layouts) => void, string]> = [
    ["malformed digest", (l) => { (l.mcp.entries[1] as { sha256: string }).sha256 = "XYZ"; }, "layout-mismatch"],
    ["identity duplicated across leases", (l) => { l.mcp.entries[1]!.ino = l.observer.entries[1]!.ino; }, "layout-mismatch"],
    ["identity of the image", (l) => { l.review.entries[4]!.ino = LR_IMAGE.ino; }, "layout-mismatch"],
    ["identity of the state root", (l) => { l.review.entries[0]!.ino = LR_STATE.ino; }, "layout-mismatch"],
    ["cross-volume entry", (l) => { l.observer.entries[1]!.dev = "999"; }, "layout-mismatch"],
    ["volume beyond 32 bits", (l) => { l.review.entries[2]!.dev = "4294967296"; }, "layout-mismatch"],
    ["zero index", (l) => { l.mcp.entries[0]!.ino = "0"; }, "layout-mismatch"],
    ["extra staged object", (l) => {
      (l.review.entries[1] as { children: string[] }).children = [".claude-plugin", "commands", "hooks"];
      l.review.entries.push({ relative: "example-plugin\\commands", path: `${l.review.entries[1]!.path}\\commands`, kind: "directory", dev: "1234", ino: "5000", children: [] });
    }, "layout-mismatch"],
    ["child name without an entry", (l) => { (l.observer.entries[0] as { children: string[] }).children = ["example-settings.json", "other.json"]; }, "layout-mismatch"],
    ["missing lease-relative sentinel", (l) => { l.mcp.entries[0]!.relative = ""; }, "layout-mismatch"],
    ["separated MCP operand", (l) => { l.mcp.argv = ["--mcp-config", l.mcp.entries[1]!.path]; }, "layout-mismatch"],
    ["observer argv in another role", (l) => { l.observer.argv = ["--plugin-dir", l.observer.entries[1]!.path]; }, "layout-mismatch"],
    ["review layout in the observer role", (l) => { l.observer = { ...l.review, lane: "native-hook-observer" }; }, "layout-mismatch"],
    ["lane from another role", (l) => { l.mcp.lane = "native-hook-observer"; }, "layout-mismatch"],
    ["root identity differs", (l) => { l.review.root = { dev: "1234", ino: "92" }; }, "layout-mismatch"],
    ["another state-root spelling", (l) => { l.observer.stateRoot = LR_ROOT.toLowerCase(); }, "layout-mismatch"],
    ["authority claimed", (l) => { (l.observer as { authority: string }).authority = "proof"; }, "layout-mismatch"],
    ["foreign lease name", (l) => { l.mcp.leaseName = "foreign"; }, "layout-mismatch"],
    ["expiring inside the pass", (l) => { l.review.expiresAt = performance.now() + JOINT_LEASE_FENCE_DEADLINE_MS; }, "ttl-insufficient"],
  ];
  for (const [label, mutate, reason] of variants) {
    const layouts = syntheticLeaseLayouts();
    mutate(layouts);
    assert.deepEqual(composeRing(layouts), { ok: false, reason }, label);
  }
  assert.deepEqual(composeRing(syntheticLeaseLayouts(), { ...LR_IMAGE, dev: "4321" }), { ok: false, reason: "identity-unbound" }, "cross-volume image");
  const { size: _size, ...sizeless } = LR_IMAGE;
  assert.deepEqual(composeRing(syntheticLeaseLayouts(), sizeless), { ok: false, reason: "identity-unbound" }, "image without exact size");
  const ancestorVariants: Array<[string, (path: string) => { dev: string; ino: string; size?: string } | null, string]> = [
    ["unpinnable ancestor", (path) => (path === OWNED ? null : pinSyntheticAncestor(path)), "identity-unbound"],
    ["cross-volume ancestor", (path) => (path === "C:\\" ? { dev: "4321", ino: "10" } : pinSyntheticAncestor(path)), "identity-unbound"],
    ["zero ancestor index", (path) => (path === OWNED ? { dev: "1234", ino: "0" } : pinSyntheticAncestor(path)), "identity-unbound"],
    ["ancestor pinned as a file", (path) => (path === OWNED ? { dev: "1234", ino: "12", size: "1" } : pinSyntheticAncestor(path)), "identity-unbound"],
    ["ancestor aliasing the state root", (path) => (path === OWNED ? { dev: "1234", ino: LR_STATE.ino } : pinSyntheticAncestor(path)), "layout-mismatch"],
    ["two ancestors one object", (path) => (path === "C:\\fixtures" ? { dev: "1234", ino: "10" } : pinSyntheticAncestor(path)), "layout-mismatch"],
  ];
  for (const [label, pinAncestor, reason] of ancestorVariants) {
    assert.deepEqual(composeRing(syntheticLeaseLayouts(), { ...LR_IMAGE }, { ...LR_STATE }, pinAncestor), { ok: false, reason }, label);
  }
  const layouts = syntheticLeaseLayouts();
  const passEnd = performance.now() + JOINT_LEASE_FENCE_DEADLINE_MS;
  layouts.mcp.expiresAt = passEnd + JOINT_LEASE_TTL_MARGIN_MS;
  assert.equal(leasesOutlive(layouts as never, passEnd), false, "the margin is strict");
  layouts.mcp.expiresAt = passEnd + JOINT_LEASE_TTL_MARGIN_MS + 1;
  assert.equal(leasesOutlive(layouts as never, passEnd), true);
});

test("lease ring: handle pins bind through the reviewed identity rule and refuse what the helper cannot pin", () => {
  const held = { dev: 7n, ino: 42n, size: 4096n };
  const none = () => undefined;
  assert.deepEqual(pinFromHeld({ dev: 7n, ino: 42n }, held, none), { dev: "7", ino: "42", size: "4096" });
  assert.deepEqual(pinFromHeld({ dev: 7n, ino: 42n }, { dev: 7n, ino: 42n }, none), { dev: "7", ino: "42" });
  assert.deepEqual(pinFromHeld({ dev: 0n, ino: 42n }, held, () => ({ dev: 7n, ino: 42n })), { dev: "7", ino: "42", size: "4096" }, "a volume-less path stat corroborated by a reopened handle");
  assert.equal(pinFromHeld({ dev: 0n, ino: 42n }, held, none), null, "uncorroborated");
  assert.equal(pinFromHeld({ dev: 0n, ino: 42n }, held, () => ({ dev: 8n, ino: 42n })), null, "foreign witness");
  assert.equal(pinFromHeld({ dev: 7n, ino: 43n }, held, none), null, "foreign index");
  assert.equal(pinFromHeld({ dev: 8n, ino: 42n }, held, none), null, "cross-volume");
  assert.equal(pinFromHeld({ dev: 0n, ino: 42n }, { ...held, dev: 0n }, () => ({ dev: 0n, ino: 42n })), null, "zero volume");
  assert.equal(pinFromHeld({ dev: 7n, ino: 0n }, { ...held, ino: 0n }, none), null, "zero index");
  assert.equal(pinFromHeld({ dev: 1n << 32n, ino: 42n }, { ...held, dev: 1n << 32n }, none), null, "volume beyond 32 bits");
  assert.equal(pinFromHeld({ dev: 7n, ino: 1n << 64n }, { ...held, ino: 1n << 64n }, none), null, "index beyond 64 bits");
  assert.equal(pinFromHeld({ dev: 7n, ino: 42n }, { ...held, size: 0n }, none), null, "empty image");
  // Read-only, on this checkout's own objects: a directory pin carries no size; a file pin carries its exact size.
  const directory = pinPath(process.cwd(), "directory");
  assert.ok(directory !== null && directory.size === undefined && /^[1-9][0-9]*$/u.test(directory.ino));
  const manifest = pinPath(join(process.cwd(), "package.json"), "file");
  assert.ok(manifest !== null && manifest.size === String(statSync(join(process.cwd(), "package.json")).size));
  assert.equal(pinPath(process.cwd(), "file"), null, "wrong kind");
  assert.equal(pinPath(join(process.cwd(), `absent-${randomBytes(4).toString("hex")}`), "file"), null, "missing");
});

test("lease ring: the measured pass refuses non-own-data inputs and unrecognized references before any helper", async () => {
  const proof = (): object => Object.freeze(Object.create(null));
  const ref = (role: JointLeaseRole) => ({ lease: {}, proof: proof(), lane: JOINT_LEASE_ROLE_LANES[role], stateRoot: LR_ROOT, operand: ["--settings", `${LR_ROOT}\\x.json`] });
  const input = () => ({ stateRoot: LR_ROOT, image: IMAGE, observer: ref("observer"), review: ref("review"), mcp: ref("mcp") });
  const invalid: Array<[string, unknown, unknown?]> = [
    ["proxy", new Proxy(input(), {})],
    ["accessor", Object.defineProperty(input(), "image", { get: () => IMAGE, enumerable: true })],
    ["extra key", { ...input(), extra: 1 }],
    ["lane outside its role", { ...input(), review: { ...ref("review"), lane: "native-hook-observer" } }],
    ["root outside the input", { ...input(), mcp: { ...ref("mcp"), stateRoot: `${LR_ROOT}x` } }],
    ["the same reference twice", (() => { const value = input(); return { ...value, mcp: { ...value.observer, lane: "native-mcp-config" } }; })()],
    ["operand accessor", { ...input(), mcp: { ...ref("mcp"), operand: Object.defineProperty([], "0", { get: () => "x", enumerable: true }) } }],
    ["event accessor", input(), Object.defineProperty({}, "onHeld", { get: () => () => undefined, enumerable: true })],
    ["async event", input(), { onHeld: async () => undefined }],
    ["generator event", input(), { onHeld: function* () { yield undefined; } }],
    ["plain callback", input(), { onHeld: () => undefined }],
    ["unknown action", input(), { onHeld: "release-all" }],
    ["unknown event", input(), { onSpawn: () => undefined }],
  ];
  for (const [label, value, events] of invalid) {
    const result = await measureJointLeaseFence(value, events);
    assert.equal(result.authority, "none", label);
    assert.equal(result.refusal, "invalid-input", label);
    assert.deepEqual([result.helper, result.counts.helperSpawns, result.counts.votes], ["not-started", 0, 0], label);
  }
  // A void-returning callback that queues a revocation is refused before it runs or any helper starts.
  let queued = 0;
  let revoked = false;
  const deferred = await measureJointLeaseFence(input(), { onHeld: () => { queued += 1; queueMicrotask(() => { revoked = true; }); } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([deferred.refusal, deferred.helper, deferred.counts.helperSpawns, deferred.counts.votes, queued, revoked], ["invalid-input", "not-started", 0, 0, 0, false]);
  const unrecognized = await measureJointLeaseFence(input());
  assert.equal(unrecognized.refusal, IS_WINDOWS ? "lease-refused" : "unsupported-platform");
  assert.deepEqual([unrecognized.helper, unrecognized.counts.helperSpawns, unrecognized.timings.passMs], ["not-started", 0, 0]);
});

test("lease ring: the vote withholds the recheck from a deferred or failed fixture event before any lease check", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  try {
    let revoked = false;
    let staged = 0;
    let matched = 0;
    const stillStaged = (): boolean => { staged += 1; return !revoked; };
    const matches = (): boolean => { matched += 1; return true; };
    // The event schedules its invalidation for later and returns at once: the
    // leases still look staged at vote time, but the vote is withheld.
    const deferred = jointLeaseVote(() => new Promise<void>((resolve) => setImmediate(() => { revoked = true; resolve(); })), stillStaged, matches);
    assert.deepEqual(deferred, { grant: false, cause: "invalidated-at-hold" });
    assert.deepEqual([revoked, staged, matched], [false, 0, 0], "no lease check ran and no grant raced the pending invalidation");
    assert.deepEqual(jointLeaseVote(() => Promise.reject(new Error("fixture")), stillStaged, matches), { grant: false, cause: "invalidated-at-hold" });
    assert.deepEqual(jointLeaseVote(() => ({ then: () => undefined }), stillStaged, matches), { grant: false, cause: "invalidated-at-hold" }, "thenable");
    assert.deepEqual(jointLeaseVote(() => true, stillStaged, matches), { grant: false, cause: "invalidated-at-hold" }, "any returned value");
    assert.deepEqual(jointLeaseVote(() => { throw new Error("fixture"); }, stillStaged, matches), { grant: false, cause: "invalidated-at-hold" });
    assert.deepEqual([staged, matched], [0, 0]);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(revoked, true, "the deferred invalidation did run later");
    assert.deepEqual(rejections, [], "a rejected event promise is inert");
    // Synchronous events, then the lease and ring checks in order.
    assert.deepEqual(jointLeaseVote(() => undefined, () => false, matches), { grant: false, cause: "invalidated-at-hold" });
    assert.deepEqual(jointLeaseVote(undefined, () => true, () => false), { grant: false, cause: "ring-mismatch" });
    assert.deepEqual(jointLeaseVote(undefined, () => { throw new Error("fixture"); }, matches), { grant: false, cause: "invalidated-at-hold" });
    assert.deepEqual(jointLeaseVote(() => undefined, () => true, () => true), { grant: true });
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("lease ring: re-projection checks every lease deadline against one fresh timestamp after all three projections", () => {
  const layouts = syntheticLeaseLayouts();
  layouts.observer.expiresAt = 1_000;
  layouts.review.expiresAt = 5_000;
  layouts.mcp.expiresAt = 5_000;
  let clock = 900;
  const calls: string[] = [];
  const projectRole = (role: JointLeaseRole) => {
    calls.push(role);
    // The first lease's deadline passes while the final projection runs.
    if (role === "mcp") clock = 1_000;
    return structuredClone(layouts[role]) as never;
  };
  const now = (): number => { calls.push("now"); return clock; };
  assert.equal(reprojectedIdentically(layouts as never, projectRole, now), false, "the first lease expired during the sequence");
  assert.deepEqual(calls, ["observer", "review", "mcp", "now"], "one timestamp, after all three projections");
  clock = 900;
  assert.equal(reprojectedIdentically(layouts as never, (role) => structuredClone(layouts[role]) as never, () => 999), true);
  assert.equal(reprojectedIdentically(layouts as never, (role) => structuredClone(layouts[role]) as never, () => Number.NaN), false, "uncertain clock");
  assert.equal(reprojectedIdentically(layouts as never, (role) => (role === "review" ? null : structuredClone(layouts[role]) as never), () => 0), false, "revoked");
  assert.equal(reprojectedIdentically(layouts as never, (role) => ({ ...structuredClone(layouts[role]), leaseName: "changed" }) as never, () => 0), false, "changed");
  assert.equal(reprojectedIdentically(layouts as never, () => { throw new Error("fixture"); }, () => 0), false, "throw");
});

const LR_MARK = { marker: WINDOWS_LAUNCH_ARTIFACT_MARKER, classification: WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION } as const;
const LR_HANDLER = { type: "command", command: "C:\\Fixture\\node.exe", args: ["C:\\Fixture\\relay.js"], timeout: 5, onFailure: "continue" };
const LR_HOOK_MAP = { SessionStart: [{ hooks: [LR_HANDLER] }], Stop: [{ hooks: [LR_HANDLER] }] };
const LR_ENVELOPES: Record<JointLeaseRole, WindowsLaunchArtifactEnvelope> = {
  observer: { ...LR_MARK, kind: "claude-settings", name: "example-settings.json", text: `${JSON.stringify({ hooks: LR_HOOK_MAP })}\n` },
  review: {
    ...LR_MARK,
    kind: "claude-plugin",
    name: "example-plugin",
    manifest: `${JSON.stringify({ name: "example-plugin", version: "1.0.0", description: "synthetic example" })}\n`,
    hooks: `${JSON.stringify({ hooks: LR_HOOK_MAP })}\n`,
  },
  mcp: {
    ...LR_MARK,
    kind: "claude-mcp-config",
    name: "example-mcp.json",
    text: `${JSON.stringify({ mcpServers: { "pi-review-gate": { type: "stdio", command: "C:\\Fixture\\node.exe", args: ["C:\\Fixture\\relay.js"] } } })}\n`,
  },
};

interface LeaseRingFixture {
  owned: string;
  image: string;
  root: string;
  input: { stateRoot: string; image: string } & Record<JointLeaseRole, JointLeaseRef>;
  leases: Record<JointLeaseRole, WindowsLaunchArtifactLease>;
  /** Every staged lane file. */
  files: string[];
  stage(role: JointLeaseRole): JointLeaseRef;
}

/**
 * One owned protected fixture per case: a private directory beneath the proven
 * parent, the benign synthetic image, one exact private state root, and three
 * genuine leases staged on it. Afterwards every lease is released (nothing is
 * deleted by a lease) and exactly this owned directory is removed by identity.
 */
function leaseRingFixture(t: { after(fn: () => void): void }): LeaseRingFixture {
  const owned = join(provenParent(), `prg-wjl-${randomBytes(6).toString("hex")}`);
  privateDir(owned);
  const ownedIdentity = lstatSync(owned, { bigint: true });
  const opened: WindowsLaunchArtifactLease[] = [];
  t.after(() => {
    for (const lease of opened) lease.release();
    const current = lstatSync(owned, { bigint: true });
    assert.ok(!current.isSymbolicLink() && current.isDirectory() && current.dev === ownedIdentity.dev && current.ino === ownedIdentity.ino, "only the owned fixture");
    rmSync(owned, { recursive: true, force: false });
    assert.equal(existsSync(owned), false, "the owned fixture was removed");
  });
  assert.equal(realpathSync.native(owned), owned, "the owned directory is spelled canonically");
  const imageDir = join(owned, "image");
  privateDir(imageDir);
  const image = join(imageDir, "pinned.exe");
  writeFileSync(image, syntheticClaudeImage("fixture 0.0.0\n", "[]\n"), { flag: "wx" });
  const root = join(owned, "state");
  privateDir(root);
  const stage = (role: JointLeaseRole): JointLeaseRef => {
    const lane = JOINT_LEASE_ROLE_LANES[role];
    const open = openWindowsLaunchArtifactLease({ stateRoot: root, lane });
    assert.equal(open.ok, true, open.ok ? undefined : open.reason);
    if (!open.ok) throw new Error("unreachable");
    opened.push(open.lease);
    const staged = open.lease.stage(LR_ENVELOPES[role]);
    assert.equal(staged.ok, true, staged.ok ? undefined : staged.reason);
    if (!staged.ok) throw new Error("unreachable");
    return { lease: open.lease, proof: staged.proof, lane, stateRoot: root, operand: staged.operand };
  };
  const observer = stage("observer");
  const review = stage("review");
  const mcp = stage("mcp");
  const files = [
    observer.operand[1]!,
    join(review.operand[1]!, ".claude-plugin", "plugin.json"),
    join(review.operand[1]!, "hooks", "hooks.json"),
    mcp.operand[0]!.slice("--mcp-config=".length),
  ];
  return {
    owned, image, root, files, stage,
    input: { stateRoot: root, image, observer, review, mcp },
    leases: { observer: observer.lease, review: review.lease, mcp: mcp.lease },
  };
}

/** Counts and timings only; the owned path, identities, and digests never appear. */
function ringDiagnostic(setupMs: number, result: JointLeaseFenceMeasurement): string {
  const { counts, timings } = result;
  return `lease ring: setup+staging ${setupMs.toFixed(0)} ms; compose ${timings.composeMs} ms; measured pass ${timings.passMs} ms`
    + `${timings.heldAfterMs !== undefined ? `; entry->HELD ${timings.heldAfterMs} ms` : ""}${timings.settledAfterMs !== undefined ? `; entry->helper close ${timings.settledAfterMs} ms` : ""}`
    + `; held ${counts.heldObjects} (lane ${counts.laneObjects}, files ${counts.laneFiles}); helper spawns ${counts.helperSpawns}; votes ${counts.votes}`;
}

function assertRedacted(result: JointLeaseFenceMeasurement, fixture: LeaseRingFixture): void {
  const surface = JSON.stringify(result);
  assert.equal(result.authority, "none");
  for (const secret of [fixture.owned, fixture.root, ...Object.values(fixture.leases).map((lease) => lease.leaseName)]) {
    assert.equal(surface.includes(secret), false, "no path or lease name in the result");
  }
  assert.doesNotMatch(surface, /[0-9a-f]{64}/u, "no digest in the result");
  assert.deepEqual(Object.keys(result).sort(), ["authority", "counts", "helper", "outcome", "timings", ...(result.refusal ? ["refusal"] : []), ...(result.fenceRefusal ? ["fenceRefusal"] : []), ...(result.helperStage ? ["helperStage"] : [])].sort());
}

test("native lease ring: one fresh jointly held pass over three genuine staged leases (settings observer, plugin review, MCP) holds, rechecks, and releases", native, async (t) => {
  const setupStarted = performance.now();
  const fixture = leaseRingFixture(t);
  const setupMs = performance.now() - setupStarted;
  // The adapter's closed `probe-writes` action: a held lane file or the image that opens for write withholds the vote.
  const result = await measureJointLeaseFence(fixture.input, { onHeld: "probe-writes" });
  t.diagnostic(ringDiagnostic(setupMs, result));
  assert.equal(result.outcome, "held-rechecked-released", JSON.stringify(result));
  assert.equal(result.refusal, undefined);
  assert.equal(result.helper, "closed");
  // Image ancestors (drive root through the image directory), the image, the state root, and 2 + 6 + 2 lane objects.
  const heldObjects = fixture.owned.split("\\").length + 1 + 1 + 1 + 10;
  assert.deepEqual(result.counts, { leases: 3, heldObjects, laneObjects: 10, laneFiles: 4, helperSpawns: 1, trustedInterpreterSpawns: 1, votes: 1 });
  // Released: every held file opens for write again (the leases' own read handles share writing).
  for (const path of [...fixture.files, fixture.image]) assert.equal(attempt(() => closeSync(openSync(path, "r+"))), "succeeded", "write open after release");
  assert.ok(result.timings.passMs > 0 && result.timings.passMs <= JOINT_LEASE_FENCE_DEADLINE_MS + 1_000, "one bounded pass");
  assertRedacted(result, fixture);
});

test("native lease ring: an in-place changed lease and a foreign proof are refused before any helper starts", native, async (t) => {
  {
    const fixture = leaseRingFixture(t);
    const path = fixture.files[3]!;
    const before = lstatSync(path).size;
    const fd = openSync(path, "r+");
    try {
      writeSync(fd, "X", readFileSync(path, "utf8").indexOf("Fixture"));
    } finally {
      closeSync(fd);
    }
    assert.equal(lstatSync(path).size, before, "same size, same object, different bytes");
    const result = await measureJointLeaseFence(fixture.input);
    t.diagnostic(`changed: ${result.refusal}; spawns ${result.counts.helperSpawns}`);
    assert.deepEqual([result.outcome, result.refusal, result.helper, result.counts.helperSpawns, result.counts.votes], ["refused", "lease-refused", "not-started", 0, 0]);
    assertRedacted(result, fixture);
  }
  {
    const fixture = leaseRingFixture(t);
    const other = fixture.stage("observer");
    const swapped = await measureJointLeaseFence({ ...fixture.input, observer: { ...fixture.input.observer, proof: other.proof } });
    assert.deepEqual([swapped.refusal, swapped.counts.helperSpawns], ["lease-refused", 0], "a proof under a lease that did not issue it");
    const foreignOperand = await measureJointLeaseFence({ ...fixture.input, observer: { ...fixture.input.observer, operand: other.operand } });
    assert.deepEqual([foreignOperand.refusal, foreignOperand.counts.helperSpawns], ["lease-refused", 0], "another lease's argv under the original proof");
    assertRedacted(swapped, fixture);
  }
});

test("native lease ring: a lease revoked inside the hold is caught by the vote's re-projection; the helper declines, closes, and releases", native, async (t) => {
  const fixture = leaseRingFixture(t);
  // The adapter's closed `revoke-review` action releases exactly the original review lease, synchronously,
  // through its proof: a shadowing `release` member on the lease instance is never read.
  const reviewLease = fixture.leases.review;
  let releaseReads = 0;
  Object.defineProperty(reviewLease, "release", {
    configurable: true,
    get: () => { releaseReads += 1; throw new Error("unexpected lease member access"); },
  });
  const result = await measureJointLeaseFence(fixture.input, { onHeld: "revoke-review" }).finally(() => {
    Reflect.deleteProperty(reviewLease, "release");
  });
  assert.equal(releaseReads, 0, "the closed action never reads the lease's release member");
  t.diagnostic(ringDiagnostic(0, result));
  assert.deepEqual(fixture.leases.review.stage(LR_ENVELOPES.review), { ok: false, reason: "released" }, "the review lease was revoked");
  assert.deepEqual([result.outcome, result.refusal, result.fenceRefusal, result.helper], ["refused", "invalidated-at-hold", "declined", "closed"], JSON.stringify(result));
  assert.equal(result.helperStage, "auth-eof", "the helper refused at its wait; no recheck ran");
  assert.deepEqual([result.counts.helperSpawns, result.counts.trustedInterpreterSpawns, result.counts.votes], [1, 1, 1]);
  for (const path of [...fixture.files, fixture.image]) assert.equal(attempt(() => closeSync(openSync(path, "r+"))), "succeeded", "write open after release");
  assertRedacted(result, fixture);
});
