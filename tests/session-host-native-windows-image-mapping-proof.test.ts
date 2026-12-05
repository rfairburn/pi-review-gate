/**
 * #911/#912 Windows slice: the INACTIVE kernel-attested running-image proof
 * (`NtQueryInformationProcess(ProcessImageFileMapping = 44)`).
 *
 * Portable cases (every platform) pin the pin grammar, the rendered helper
 * launch and its query-only native surface, the closed-record classifier,
 * and the Node-side deadline/cleanup through injected spawn seams; they run
 * no PowerShell.
 *
 * Native cases (`skip` off Windows) run the real trusted System32 Windows
 * PowerShell 5.1 helper against ONE harmless synthetic child this test starts
 * from a copy of System32 `cmd.exe` in its own canonical temporary directory
 * (it waits on its private stdin and is ended by this test): no provider,
 * account, credential, Claude process, memory read, signal to a foreign
 * process, or pipe is involved. They prove: the exact process and its held
 * image are `image-bound`; a byte-identical separate copy, and a
 * byte-identical file placed at the image's original path after the running
 * image was renamed away, are `image-unbound`; the renamed original is still
 * `image-bound`; a wrong creation time or fingerprint refuses before any
 * query; an exited process refuses; and every helper has exited before its
 * proof resolves.
 */

import assert from "node:assert/strict";
import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test, { afterEach } from "node:test";

import {
  buildWindowsClaudeCustodySupervisorEnvironment,
  resolveWindowsClaudePowerShell,
} from "../src/session-host/native-windows-claude-host-composition";
import * as proofModule from "../src/session-host/native-windows-image-mapping-proof";
import {
  WINDOWS_IMAGE_MAPPING_PIN_FIELDS,
  WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC,
  WINDOWS_IMAGE_MAPPING_PROOF_CLASS,
  WINDOWS_IMAGE_MAPPING_PROOF_HELPER_REFUSALS,
  WINDOWS_IMAGE_MAPPING_PROOF_REFUSALS,
  WINDOWS_IMAGE_MAPPING_PROOF_REFUSED_EXIT,
  WINDOWS_IMAGE_MAPPING_PROOF_SOURCE_TEMPLATE,
  WINDOWS_IMAGE_MAPPING_PROOF_BOOTSTRAP_TEMPLATE,
  buildWindowsImageMappingProofLaunch,
  classifyWindowsImageMappingProofExit,
  createWindowsImageMappingProver,
  parseWindowsImageMappingPin,
  type WindowsImageMappingPin,
  type WindowsImageMappingProof,
  type WindowsImageMappingProofSpawn,
  type WindowsImageMappingProver,
} from "../src/session-host/native-windows-image-mapping-proof";

const NOT_WINDOWS = process.platform !== "win32";
const PROJECT_ROOT = path.join(__dirname, "..", "..");
const MODULE_SOURCE_PATH = path.join(PROJECT_ROOT, "src", "session-host", "native-windows-image-mapping-proof.ts");
const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NONCE = "0123456789abcdef0123456789abcdef";
const EPOCH_TICKS = 116_444_736_000_000_000n;

/* Synthetic, inert values only. */
function basePin(): Record<string, string> {
  return {
    pid: "4242",
    createdTicks: "134000000000000000",
    imagePath: "C:\\Program Files\\Synthetic\\fixture.exe",
    imageDev: "4294967295",
    imageIno: "18446744073709551615",
    imageSize: "123456",
    imageMtimeNs: "1700000000123456700",
    imageCtimeNs: "1700000000123456800",
    imageBirthTicks: "133000000000000000",
  };
}

/* ------------------------------------------------------------------ portable */

test("pin: the exact process instance and image fingerprint are required, with no coercion", () => {
  const pin = parseWindowsImageMappingPin(basePin());
  assert.ok(pin !== null);
  assert.ok(Object.isFrozen(pin));
  assert.equal(Object.getPrototypeOf(pin), Object.prototype);
  assert.deepEqual({ ...pin }, basePin());
  assert.deepEqual([...WINDOWS_IMAGE_MAPPING_PIN_FIELDS].sort(), Object.keys(basePin()).sort());

  const refusedPins: Array<Record<string, unknown> | unknown> = [
    null, "pin", [], 42,
    { ...basePin(), extra: "1" },
    (() => { const p: Record<string, unknown> = basePin(); delete p["imageDev"]; return p; })(),
    { ...basePin(), pid: 4242 },
    { ...basePin(), pid: "0" },
    { ...basePin(), pid: "04242" },
    { ...basePin(), pid: "2147483648" },
    { ...basePin(), createdTicks: "0" },
    { ...basePin(), createdTicks: "9223372036854775808" },
    { ...basePin(), imagePath: "c:\\Program Files\\Synthetic\\fixture.exe" },
    { ...basePin(), imagePath: "C:\\fixture.exe" },
    { ...basePin(), imagePath: "C:\\Program Files\\Synthetic\\fixture.dll" },
    { ...basePin(), imagePath: "\\\\?\\C:\\Program Files\\Synthetic\\fixture.exe" },
    { ...basePin(), imagePath: "\\\\server\\share\\x\\fixture.exe" },
    { ...basePin(), imagePath: "C:\\Program Files\\Synthetic\\fixture.exe:ads.exe" },
    { ...basePin(), imagePath: "C:\\Program Files\\Synthetic\\..\\fixture.exe" },
    { ...basePin(), imageDev: "4294967296" },
    { ...basePin(), imageDev: "-1" },
    { ...basePin(), imageIno: "0" },
    { ...basePin(), imageIno: "18446744073709551616" },
    { ...basePin(), imageSize: "0" },
    { ...basePin(), imageMtimeNs: "1700000000123456701" },
    { ...basePin(), imageCtimeNs: "0" },
    { ...basePin(), imageBirthTicks: "134000000000000001" },
  ];
  for (const candidate of refusedPins) assert.equal(parseWindowsImageMappingPin(candidate), null, JSON.stringify(candidate));

  // Inherited fields and accessors are never read.
  let read = false;
  const accessor = basePin() as Record<string, unknown>;
  delete accessor["pid"];
  Object.defineProperty(accessor, "pid", { enumerable: true, get: () => { read = true; return "4242"; } });
  assert.equal(parseWindowsImageMappingPin(accessor), null);
  assert.equal(read, false);
  const inherited = Object.create(basePin()) as Record<string, string>;
  assert.equal(parseWindowsImageMappingPin(inherited), null);
});

test("launch: a fixed SHA-pinned bootstrap with one private ASCII source carrying the exact expectations", () => {
  const launch = buildWindowsImageMappingProofLaunch({ powershellPath: PS, pin: basePin(), budgetMs: 5_000, nonce: NONCE });
  assert.equal(launch.file, PS);
  assert.deepEqual(launch.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  const bootstrap = Buffer.from(launch.args[4]!, "base64").toString("utf16le");
  assert.ok(bootstrap.includes(launch.sourceSha256));
  assert.ok(bootstrap.includes("FullLanguage"));
  assert.match(launch.sourceSha256, /^[0-9a-f]{64}$/u);
  const header = launch.startupFrame.subarray(0, WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC.length + 9).toString("ascii");
  assert.equal(header, `${WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC}${String(launch.source.length).padStart(8, "0")}\n`);
  assert.equal(launch.startupFrame.subarray(header.length).toString("ascii"), launch.source);
  assert.match(launch.source, /^[\t\n\r -~]+$/u);
  assert.ok(!/__[A-Z0-9_]+__/u.test(launch.source));
  // Creation and fingerprint are compared exactly; libuv nanoseconds become FILETIME ticks.
  assert.ok(launch.source.includes("$ExpCreated='134000000000000000'"));
  assert.ok(launch.source.includes(`$ExpM='${1700000000123456700n / 100n + EPOCH_TICKS}'`));
  assert.ok(launch.source.includes(`$ExpC='${1700000000123456800n / 100n + EPOCH_TICKS}'`));
  assert.ok(launch.source.includes("$ExpV='4294967295'"));
  assert.ok(launch.source.includes("$ExpI='18446744073709551615'"));
  assert.ok(launch.source.includes("$ExpB='133000000000000000'"));
  assert.ok(launch.source.includes(Buffer.from(basePin()["imagePath"]!, "utf16le").toString("base64")));
  assert.ok(!launch.source.includes("Program Files"), "the path travels only as base64");

  for (const bad of [
    { pin: { ...basePin(), pid: "0" } },
    { nonce: "XYZ" },
    { budgetMs: 0 },
    { budgetMs: 600_001 },
    { powershellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
  ]) {
    assert.throws(() => buildWindowsImageMappingProofLaunch({ powershellPath: PS, pin: basePin(), budgetMs: 5_000, nonce: NONCE, ...bad }));
  }
});

test("source: query-only native surface with exact access masks and exact STATUS_SUCCESS", () => {
  const source = WINDOWS_IMAGE_MAPPING_PROOF_SOURCE_TEMPLATE;
  assert.equal(WINDOWS_IMAGE_MAPPING_PROOF_CLASS, 44);
  // The class, the pointer-sized input buffer, and no ReturnLength.
  assert.ok(source.includes("$N::NtQueryInformationProcess($Hp,__CLASS__,[IntPtr[]]@($Hf),8,$Z)"));
  assert.ok(source.includes("[IntPtr]::Size -ne 8 -or -not [Environment]::Is64BitOperatingSystem -or -not [Environment]::Is64BitProcess"));
  // Only exact zero proves; the measured STATUS_UNSUCCESSFUL is `image-unbound`, everything else `image-query`.
  assert.ok(source.includes("if($Status -ne 0){if($Status -eq -1073741823){ImRefuse 'image-unbound'};ImRefuse 'image-query'}"));
  assert.equal(0xc0000001 - 0x1_0000_0000, -1073741823);
  // PROCESS_QUERY_INFORMATION | SYNCHRONIZE: no VM, thread, token, duplicate, terminate, or debug right.
  assert.ok(source.includes("$K::OpenProcess(0x00100400,$false,$Pid0)"));
  assert.equal(source.match(/OpenProcess\(/gu)?.length, 1);
  // FILE_EXECUTE | SYNCHRONIZE | FILE_READ_ATTRIBUTES, READ-only sharing, OPEN_EXISTING, OPEN_REPARSE_POINT.
  assert.ok(source.includes("$K::CreateFileW((ImW $Leaf),0x001000A0,1,$Z,3,0x00200000,$Z)"));
  // Ancestors: local drive first, then each directory from the root down, held without following its
  // final reparse point (OPEN_REPARSE_POINT | BACKUP_SEMANTICS) and without write or delete sharing.
  assert.ok(source.includes("if($K::GetDriveTypeW((ImW (ImS $Anc[0]))) -notin @(2,3,6)){ImRefuse 'image-ancestor'}"));
  assert.ok(source.includes("$K::CreateFileW((ImW $Want),0x00100081,1,$Z,3,0x02200000,$Z)"));
  assert.ok(source.includes("($Dir.A -band 0x450) -ne 0x10"));
  assert.ok(source.indexOf("foreach($Enc in $Anc)") < source.indexOf("$Leaf='\\\\?\\'+$Path"), "ancestors are held before the leaf open");
  assert.ok(source.includes("$F0.V -cne $Vol"), "the image is on the root's volume");
  assert.equal(source.match(/CreateFileW\(/gu)?.length, 2);
  // Only a zero-timeout state check on the target.
  assert.ok(source.includes("$K::WaitForSingleObject($h,0) -eq 0x102"));
  // Exactly these native entry points, and nothing else.
  const declared = [...source.matchAll(/ImDef \$T[KQ] '([a-z0-9]+\.dll)' '([A-Za-z]+)'/gu)].map((m) => `${m[1]}!${m[2]}`).sort();
  assert.deepEqual(declared, [
    "kernel32.dll!CloseHandle",
    "kernel32.dll!CreateFileW",
    "kernel32.dll!GetDriveTypeW",
    "kernel32.dll!GetFileInformationByHandle",
    "kernel32.dll!GetFileInformationByHandleEx",
    "kernel32.dll!GetFileType",
    "kernel32.dll!GetFinalPathNameByHandleW",
    "kernel32.dll!GetProcessId",
    "kernel32.dll!GetProcessTimes",
    "kernel32.dll!OpenProcess",
    "kernel32.dll!WaitForSingleObject",
    "ntdll.dll!NtQueryInformationProcess",
  ]);
  for (const text of [source, WINDOWS_IMAGE_MAPPING_PROOF_BOOTSTRAP_TEMPLATE]) {
    for (const absent of [
      "ReadProcessMemory", "NtReadVirtualMemory", "WriteProcessMemory", "OpenProcessToken", "AdjustTokenPrivileges",
      "SeDebug", "DebugActiveProcess", "TerminateProcess", "NtSetInformationProcess", "DuplicateHandle", "WriteFile",
      "CreateNamedPipe", "ConnectNamedPipe", "CallNamedPipe", "NamedPipe", "Add-Type", "Invoke-Expression",
      "Stop-Process", "Get-Credential", "Start-Process", "Diagnostics.Process]",
    ]) {
      assert.ok(!text.includes(absent), `the helper must not name ${absent}`);
    }
  }
  // Every refusal the source can emit is a declared helper refusal.
  const emitted = new Set([...source.matchAll(/ImRefuse '([a-z-]+)'/gu)].map((m) => m[1]));
  emitted.add("release");
  emitted.add("unexpected");
  assert.deepEqual([...emitted].sort(), [...WINDOWS_IMAGE_MAPPING_PROOF_HELPER_REFUSALS].sort());
});

function exitOf(body: string, code: number | null, overrides: Partial<{ nonce: string; signal: string | null; stdout: Buffer }> = {}) {
  const pin = parseWindowsImageMappingPin(basePin())!;
  return {
    stdout: overrides.stdout ?? Buffer.from(`${WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC}${overrides.nonce ?? NONCE} ${body}\n`, "ascii"),
    code,
    signal: overrides.signal ?? null,
    nonce: NONCE,
    pin,
  };
}

const PROVED_BODY = "PROVED P=4242 C=134000000000000000";

test("classifier: only the exact nonce-bound PROVED echo with exit 0 is image-bound", () => {
  const bound = classifyWindowsImageMappingProofExit(exitOf(PROVED_BODY, 0));
  assert.equal(bound.outcome, "image-bound");
  assert.ok(bound.outcome === "image-bound" && Object.isFrozen(bound) && bound.pin.pid === "4242");
  assert.deepEqual(Object.keys(bound).sort(), ["outcome", "pin"]);

  const noRecord: WindowsImageMappingProof = { outcome: "refused", refusal: "no-record" };
  for (const exit of [
    exitOf(PROVED_BODY, 1),
    exitOf(PROVED_BODY, WINDOWS_IMAGE_MAPPING_PROOF_REFUSED_EXIT),
    exitOf(PROVED_BODY, null),
    exitOf(PROVED_BODY, 0, { signal: "SIGTERM" }),
    exitOf(PROVED_BODY, 0, { nonce: "ffffffffffffffffffffffffffffffff" }),
    exitOf("PROVED P=4243 C=134000000000000000", 0),
    exitOf("PROVED P=4242 C=134000000000000001", 0),
    exitOf(`${PROVED_BODY} extra`, 0),
    exitOf("OK", 0),
    exitOf("", 0, { stdout: Buffer.alloc(0) }),
    exitOf("", 0, { stdout: Buffer.from(`${WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC}${NONCE} ${PROVED_BODY}\nmore\n`) }),
    exitOf("", 0, { stdout: Buffer.from(`${WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC}${NONCE} ${PROVED_BODY}`) }),
    exitOf("", 0, { stdout: Buffer.from(`${WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC}${NONCE} ${PROVED_BODY}\r\n`) }),
    exitOf("REFUSED image-unbound", 0),
    exitOf("REFUSED not-a-stage", WINDOWS_IMAGE_MAPPING_PROOF_REFUSED_EXIT),
    exitOf("REFUSED invalid-pin", WINDOWS_IMAGE_MAPPING_PROOF_REFUSED_EXIT),
  ]) {
    assert.deepEqual(classifyWindowsImageMappingProofExit(exit), noRecord, exit.stdout.toString("latin1"));
  }
  for (const stage of WINDOWS_IMAGE_MAPPING_PROOF_HELPER_REFUSALS) {
    assert.deepEqual(classifyWindowsImageMappingProofExit(exitOf(`REFUSED ${stage}`, WINDOWS_IMAGE_MAPPING_PROOF_REFUSED_EXIT)),
      { outcome: "refused", refusal: stage });
  }
  // A PROVED record can never be accepted for a different (or malformed) pin.
  assert.deepEqual(classifyWindowsImageMappingProofExit({ ...exitOf(PROVED_BODY, 0), pin: { ...basePin(), pid: "0" } as unknown as WindowsImageMappingPin }), noRecord);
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

const provedRecord = (): Buffer => Buffer.from(`${WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC}${NONCE} ${PROVED_BODY}\n`, "ascii");

function closingSpawn(record: Buffer, code: number, beforeClose = (): void => undefined): WindowsImageMappingProofSpawn {
  return () => {
    const child = fakeChild();
    setImmediate(() => {
      child.emit("spawn");
      (child.stdout as PassThrough).end(record);
      (child.stdout as PassThrough).resume();
      setImmediate(() => {
        beforeClose();
        child.emit("exit", code, null);
        child.emit("close", code, null);
      });
    });
    return child;
  };
}

test("prover: the exact helper is killed at the hard deadline and the outcome refuses", async () => {
  const spawned: Array<{ file: string; options: SpawnOptions; child: FakeChild }> = [];
  const hang: WindowsImageMappingProofSpawn = (file, _args, options) => {
    const child = fakeChild((self) => setImmediate(() => { self.emit("exit", null, "SIGTERM"); self.emit("close", null, "SIGTERM"); }));
    setImmediate(() => child.emit("spawn"));
    spawned.push({ file, options, child });
    return child;
  };
  const prover = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    spawn: hang, nonce: () => NONCE, timeoutMs: 50, cleanupMs: 500 });
  assert.deepEqual(await prover.prove(basePin()), { outcome: "refused", refusal: "deadline" });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.file, PS);
  assert.deepEqual(spawned[0]!.options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(spawned[0]!.options.shell, false);
  assert.equal(spawned[0]!.options.detached, false);
  assert.equal(spawned[0]!.options.windowsHide, true);
  assert.deepEqual(spawned[0]!.options.env, { SystemRoot: "C:\\Windows" });
  assert.equal(spawned[0]!.child.killed, true);

  // A child that ignores the kill still resolves after the cleanup bound.
  const stubborn: WindowsImageMappingProofSpawn = () => {
    const child = fakeChild();
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  const stubbornProver = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}), spawn: stubborn,
    nonce: () => NONCE, timeoutMs: 20, cleanupMs: 20 });
  assert.deepEqual(await stubbornProver.prove(basePin()), { outcome: "refused", refusal: "deadline" });
});

test("prover: a valid close observed after the absolute deadline refuses; the same exit in time is bound", async () => {
  let late = false;
  const lateProver = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}),
    spawn: closingSpawn(provedRecord(), 0, () => { late = true; }), nonce: () => NONCE, timeoutMs: 10_000,
    now: () => (late ? 10_001 : 0) });
  assert.deepEqual(await lateProver.prove(basePin()), { outcome: "refused", refusal: "deadline" });
  const onTime = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}),
    spawn: closingSpawn(provedRecord(), 0), nonce: () => NONCE, timeoutMs: 10_000, now: () => 0 });
  assert.equal((await onTime.prove(basePin())).outcome, "image-bound");
  const refusal = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}),
    spawn: closingSpawn(Buffer.from(`${WINDOWS_IMAGE_MAPPING_PROOF_BOOT_MAGIC}${NONCE} REFUSED image-unbound\n`), WINDOWS_IMAGE_MAPPING_PROOF_REFUSED_EXIT),
    nonce: () => NONCE, timeoutMs: 10_000, now: () => 0 });
  assert.deepEqual(await refusal.prove(basePin()), { outcome: "refused", refusal: "image-unbound" });
});

test("prover: invalid pin, unavailable environment, failed spawn, and over-cap stdout all refuse", async () => {
  let spawns = 0;
  const counting: WindowsImageMappingProofSpawn = (...args) => { spawns += 1; return closingSpawn(provedRecord(), 0)(...args); };
  const prover = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}), spawn: counting, nonce: () => NONCE });
  assert.deepEqual(await prover.prove({ ...basePin(), pid: "0" }), { outcome: "refused", refusal: "invalid-pin" });
  assert.deepEqual(await prover.prove(null), { outcome: "refused", refusal: "invalid-pin" });
  const noEnv = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => undefined, spawn: counting });
  assert.deepEqual(await noEnv.prove(basePin()), { outcome: "refused", refusal: "unavailable" });
  assert.equal(spawns, 0, "nothing is spawned for an invalid pin or an unavailable environment");

  const throwing = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}),
    spawn: () => { throw new Error("spawn failed"); } });
  assert.deepEqual(await throwing.prove(basePin()), { outcome: "refused", refusal: "unavailable" });
  const erroring = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}), spawn: () => {
    const child = fakeChild();
    setImmediate(() => child.emit("error", new Error("ENOENT")));
    return child;
  } });
  assert.deepEqual(await erroring.prove(basePin()), { outcome: "refused", refusal: "unavailable" });

  const flood: WindowsImageMappingProofSpawn = () => {
    const child = fakeChild((self) => setImmediate(() => { self.emit("exit", null, "SIGTERM"); self.emit("close", null, "SIGTERM"); }));
    setImmediate(() => { child.emit("spawn"); (child.stdout as PassThrough).write(Buffer.alloc(1024, 0x41)); });
    return child;
  };
  const flooded = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}), spawn: flood,
    nonce: () => NONCE, timeoutMs: 5_000, cleanupMs: 500 });
  assert.deepEqual(await flooded.prove(basePin()), { outcome: "refused", refusal: "no-record" });
  assert.throws(() => createWindowsImageMappingProver({ powershellPath: "C:\\pwsh.exe", helperEnvironment: () => ({}) }));
  assert.throws(() => createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}), timeoutMs: 0 }));
});

test("prover: off Windows the default launcher refuses before any spawn; a revoked proxy pin is a structured refusal", async () => {
  let envReads = 0;
  const offWindows = createWindowsImageMappingProver({ powershellPath: PS,
    helperEnvironment: () => { envReads += 1; return undefined; }, platform: "linux" });
  assert.deepEqual(await offWindows.prove(basePin()), { outcome: "refused", refusal: "unavailable" });
  assert.equal(envReads, 0, "the disable-only override refuses before the environment is read");
  // The injected spawn seam stays available to portable tests on any platform.
  const injected = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}), platform: "linux",
    spawn: closingSpawn(provedRecord(), 0), nonce: () => NONCE, now: () => 0 });
  assert.equal((await injected.prove(basePin())).outcome, "image-bound");

  const { proxy, revoke } = Proxy.revocable(basePin(), {});
  revoke();
  assert.equal(parseWindowsImageMappingPin(proxy), null);
  assert.throws(() => buildWindowsImageMappingProofLaunch({ powershellPath: PS, pin: proxy, budgetMs: 5_000, nonce: NONCE }), /pin malformed/u);
  let spawns = 0;
  const counting: WindowsImageMappingProofSpawn = (...args) => { spawns += 1; return closingSpawn(provedRecord(), 0)(...args); };
  const prover = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}), spawn: counting, nonce: () => NONCE });
  let pending: Promise<WindowsImageMappingProof> | undefined;
  assert.doesNotThrow(() => { pending = prover.prove(proxy); });
  assert.deepEqual(await pending, { outcome: "refused", refusal: "invalid-pin" });
  assert.equal(spawns, 0);
  assert.deepEqual(classifyWindowsImageMappingProofExit({ ...exitOf(PROVED_BODY, 0), pin: proxy as unknown as WindowsImageMappingPin }),
    { outcome: "refused", refusal: "no-record" });
});

test("prover: on a real non-Windows host the default prover refuses without spawning, even told win32", { skip: !NOT_WINDOWS }, async () => {
  // The environment callback returns `undefined`, so even a regression could start nothing.
  let envReads = 0;
  const helperEnvironment = (): undefined => { envReads += 1; return undefined; };
  for (const platform of [undefined, "win32", "linux"]) {
    const prover = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment,
      ...(platform === undefined ? {} : { platform }) });
    assert.deepEqual(await prover.prove(basePin()), { outcome: "refused", refusal: "unavailable" }, String(platform));
  }
  assert.equal(envReads, 0, "the real launcher is never reached off Windows");
});

/** A clock whose `failAt`-th read (1-based) throws; every other read is 0. */
function throwingClock(failAt: number): { now: () => number; reads: () => number } {
  let count = 0;
  return {
    now: () => {
      count += 1;
      if (count === failAt) throw new Error("clock failed");
      return 0;
    },
    reads: () => count,
  };
}

test("prover: a throwing post-spawn clock abandons the exact child; a throwing close-time clock refuses", async () => {
  // Second read (after spawn, handlers installed): kill the exact child, never send the frame.
  const spawned: FakeChild[] = [];
  const hang: WindowsImageMappingProofSpawn = () => {
    const child = fakeChild((self) => setImmediate(() => { self.emit("exit", null, "SIGTERM"); self.emit("close", null, "SIGTERM"); }));
    setImmediate(() => child.emit("spawn"));
    spawned.push(child);
    return child;
  };
  const second = throwingClock(2);
  const early = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}), spawn: hang,
    nonce: () => NONCE, timeoutMs: 10_000, cleanupMs: 500, now: second.now });
  let pending: Promise<WindowsImageMappingProof> | undefined;
  assert.doesNotThrow(() => { pending = early.prove(basePin()); });
  assert.deepEqual(await pending, { outcome: "refused", refusal: "deadline" });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.killed, true, "the exact owned child is killed");
  assert.equal(spawned[0]!.stdin!.writableEnded, false, "the startup frame was never sent");

  // Third read (at close), with an otherwise valid PROVED close: refused, never bound.
  const third = throwingClock(3);
  const late = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}),
    spawn: closingSpawn(provedRecord(), 0), nonce: () => NONCE, timeoutMs: 10_000, now: third.now });
  assert.deepEqual(await late.prove(basePin()), { outcome: "refused", refusal: "deadline" });
  assert.equal(third.reads(), 3);

  // A first-read failure refuses before anything is spawned.
  let spawns = 0;
  const first = throwingClock(1);
  const never = createWindowsImageMappingProver({ powershellPath: PS, helperEnvironment: () => ({}),
    spawn: (...args) => { spawns += 1; return closingSpawn(provedRecord(), 0)(...args); }, nonce: () => NONCE, now: first.now });
  assert.deepEqual(await never.prove(basePin()), { outcome: "refused", refusal: "unavailable" });
  assert.equal(spawns, 0);
});

test("inert: closed outcome surface, no send or attach authority, and no product caller", () => {
  assert.deepEqual(
    Object.entries(proofModule).filter(([, value]) => typeof value === "function").map(([name]) => name).sort(),
    [
      "buildWindowsImageMappingProofLaunch",
      "classifyWindowsImageMappingProofExit",
      "createWindowsImageMappingProver",
      "parseWindowsImageMappingPin",
    ],
  );
  for (const refusal of WINDOWS_IMAGE_MAPPING_PROOF_REFUSALS) {
    assert.ok(!/^(ok|proved|sent|sent-unconfirmed|delivered|image-bound)$/u.test(refusal), refusal);
  }
  const moduleText = readFileSync(MODULE_SOURCE_PATH, "utf8");
  const imports = [...moduleText.matchAll(/^import [\s\S]*? from "([^"]+)";\r?$/gmu)].map((m) => m[1]).sort();
  assert.deepEqual(imports, [
    "./native-windows-claude-custody-scripts",
    "./native-windows-image-binding-source",
    "node:child_process",
    "node:crypto",
  ]);
  // Composed from the shared binding component, the query-only source is byte-for-byte the
  // source this primitive had before the split (update deliberately, never incidentally).
  assert.equal(
    createHash("sha256").update(WINDOWS_IMAGE_MAPPING_PROOF_SOURCE_TEMPLATE).digest("hex"),
    "6ff288c5980cff212e3da9f54c1fcc9d126d2913f82242800c9dd1bd06d2fc46",
  );
  const sharedText = readFileSync(path.join(PROJECT_ROOT, "src", "session-host", "native-windows-image-binding-source.ts"), "utf8");
  for (const absent of ["WriteFile", "GetNamedPipeServerProcessId", "CancelIoEx", "Token"]) {
    assert.ok(!sharedText.includes(absent), `the shared binding component must not name ${absent}`);
  }
  for (const absent of ["inbox-borrowed", "InboxBorrowed", "WriteFile", "SupBorrowed", "net.connect", "createConnection", "Token"]) {
    assert.ok(!moduleText.includes(absent), `the proof module must not name ${absent}`);
  }
  for (const file of listTs(path.join(PROJECT_ROOT, "src"))) {
    if (file === MODULE_SOURCE_PATH) continue;
    const text = readFileSync(file, "utf8");
    assert.ok(!text.includes("native-windows-image-mapping-proof"), `${file} must not import the inactive proof`);
    assert.ok(!text.includes("createWindowsImageMappingProver"), `${file} must not wire the inactive proof`);
  }
});

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTs(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/* -------------------------------------------------------------------- native */

/** One owned fixture child, with its settlement tracked from the moment it was created. */
interface Fixture {
  readonly child: ChildProcess;
  readonly settled: Promise<void>;
  isSettled(): boolean;
}

const FIXTURE_STEP_MS = 5_000;
const dirs: string[] = [];
const fixtures: Fixture[] = [];

/**
 * End every owned fixture (each wait bounded), then remove every owned scratch
 * directory, even when a fixture failed to spawn or would not settle. Returns
 * the PIDs (or `unspawned`) that did not settle, for the caller to report.
 */
async function teardown(): Promise<string[]> {
  const leftovers: string[] = [];
  for (const fixture of fixtures.splice(0)) {
    if (!(await endFixture(fixture))) leftovers.push(String(fixture.child.pid ?? "unspawned"));
  }
  for (const dir of dirs.splice(0).reverse()) await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  return leftovers;
}

afterEach(async () => {
  assert.deepEqual(await teardown(), [], "every owned fixture settled");
});

async function canonicalDir(): Promise<string> {
  const base = realpathSync.native(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(base, "prg-wim-"));
  dirs.push(dir);
  return realpathSync.native(dir);
}

/** True when `promise` settles within `ms`; never waits longer. */
async function within(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * End one owned fixture: close its stdin (it exits by itself), kill the exact
 * owned child only if it has not settled, and bound each wait separately.
 * A fixture that never spawned is already settled. True when settled.
 */
async function endFixture(fixture: Fixture, stepMs = FIXTURE_STEP_MS): Promise<boolean> {
  if (fixture.isSettled()) return true;
  try { fixture.child.stdin?.end(); } catch { /* the kill below still applies */ }
  if (await within(fixture.settled, stepMs)) return true;
  try { fixture.child.kill(); } catch { /* already gone */ }
  return within(fixture.settled, stepMs);
}

/**
 * Start one harmless fixture child from `image`: `cmd /d /q /k` waiting on
 * its private stdin. It is tracked before `spawn`, and it counts as settled on
 * `close`, or on `error` when no process was ever created (a failed spawn
 * need not emit `exit`).
 */
async function startFixture(image: string): Promise<Fixture> {
  const child = nodeSpawn(image, ["/d", "/q", "/k"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
  let done = false;
  const settled = new Promise<void>((resolve) => {
    const settle = (): void => { done = true; resolve(); };
    child.once("close", settle);
    child.once("error", () => { if (child.pid === undefined) settle(); });
  });
  const fixture: Fixture = Object.freeze({ child, settled, isSettled: () => done });
  fixtures.push(fixture);
  child.stdout?.resume();
  child.stderr?.resume();
  child.stdin?.on("error", () => { /* a failed spawn destroys stdin */ });
  await new Promise<void>((resolve, reject) => { child.once("spawn", () => resolve()); child.once("error", reject); });
  assert.ok(Number.isSafeInteger(child.pid));
  return fixture;
}

/** Kernel creation FILETIME of an owned fixture, read once through Windows PowerShell 5.1. */
async function creationTicks(powershellPath: string, pid: number): Promise<string> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(powershellPath, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      `[Console]::Out.Write((Get-Process -Id ${pid}).StartTime.ToFileTimeUtc())`],
    { timeout: 30_000, windowsHide: true }, (error, out) => (error ? reject(error) : resolve(out)));
  });
  assert.match(stdout, /^[1-9][0-9]{0,18}$/u);
  return stdout;
}

async function pinFor(pid: number, created: string, image: string): Promise<Record<string, string>> {
  const stat = await fs.stat(image, { bigint: true });
  return {
    pid: String(pid),
    createdTicks: created,
    imagePath: image,
    imageDev: String(stat.dev),
    imageIno: String(stat.ino),
    imageSize: String(stat.size),
    imageMtimeNs: String(stat.mtimeNs),
    imageCtimeNs: String(stat.ctimeNs),
    imageBirthTicks: String(stat.birthtimeNs / 100n + EPOCH_TICKS),
  };
}

function observedProver(): { prover: WindowsImageMappingProver; helpers: ChildProcess[]; powershellPath: string } {
  const powershellPath = resolveWindowsClaudePowerShell();
  assert.ok(powershellPath !== undefined, "trusted System32 Windows PowerShell 5.1 is required on native Windows");
  const helpers: ChildProcess[] = [];
  const prover = createWindowsImageMappingProver({
    powershellPath,
    helperEnvironment: () => buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE),
    spawn: (file, args, options) => {
      const child = nodeSpawn(file, [...args], options);
      helpers.push(child);
      return child;
    },
  });
  return { prover, helpers, powershellPath };
}

function assertSettled(helpers: readonly ChildProcess[], expected: number): void {
  assert.equal(helpers.length, expected, "one helper per proof");
  for (const child of helpers) assert.ok(child.exitCode !== null || child.signalCode !== null, "every helper exited before its proof resolved");
}

const NATIVE_TIMEOUT = { skip: NOT_WINDOWS, timeout: 240_000 } as const;

test("native: the exact running image is bound; byte-identical copies and same-path replacement are not", NATIVE_TIMEOUT, async () => {
  const { prover, helpers, powershellPath } = observedProver();
  const dir = await canonicalDir();
  const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  const imageA = path.join(dir, "fixture-a.exe");
  const imageB = path.join(dir, "fixture-b.exe");
  const moved = path.join(dir, "fixture-a-moved.exe");
  await fs.copyFile(system, imageA);
  await fs.copyFile(imageA, imageB);
  assert.ok((await fs.readFile(imageA)).equals(await fs.readFile(imageB)), "the separate copy is byte-identical");

  const fixture = await startFixture(imageA);
  const child = fixture.child;
  const created = await creationTicks(powershellPath, child.pid!);

  const exact = await prover.prove(await pinFor(child.pid!, created, imageA));
  assert.equal(exact.outcome, "image-bound", JSON.stringify(exact));
  assert.deepEqual(await prover.prove(await pinFor(child.pid!, created, imageB)), { outcome: "refused", refusal: "image-unbound" });

  // A real local junction ancestor redirecting to the image's directory refuses at the ancestor walk,
  // before the leaf is ever opened through it (the fingerprint below is otherwise exact).
  const junctionParent = await canonicalDir();
  const junction = path.join(junctionParent, "redirected");
  await fs.symlink(dir, junction, "junction");
  const junctionPin = { ...(await pinFor(child.pid!, created, imageA)), imagePath: path.join(junction, "fixture-a.exe") };
  assert.ok(parseWindowsImageMappingPin(junctionPin) !== null, "the junction pin is lexically admissible");
  assert.deepEqual(await prover.prove(junctionPin), { outcome: "refused", refusal: "image-ancestor" });

  // Pinned creation and fingerprint are enforced before any query.
  const wrongCreated = await pinFor(child.pid!, String(BigInt(created) + 1n), imageA);
  assert.deepEqual(await prover.prove(wrongCreated), { outcome: "refused", refusal: "process-created" });
  const wrongPrint = { ...(await pinFor(child.pid!, created, imageA)) };
  wrongPrint["imageMtimeNs"] = String(BigInt(wrongPrint["imageMtimeNs"]!) + 100n);
  assert.deepEqual(await prover.prove(wrongPrint), { outcome: "refused", refusal: "image-fingerprint" });

  // Same-path, byte-identical replacement: the running image renamed away and the separate copy
  // (created before the fixture started) renamed into its place. Its birth must predate the
  // process, so the refusal below is the kernel's answer, not the pin's birth-order check.
  await fs.rename(imageA, moved);
  await fs.rename(imageB, imageA);
  assert.ok((await fs.readFile(imageA)).equals(await fs.readFile(moved)));
  const replacementPin = await pinFor(child.pid!, created, imageA);
  assert.ok(BigInt(replacementPin["imageBirthTicks"]!) <= BigInt(created), "the replacement predates the process");
  assert.notEqual(replacementPin["imageIno"], (await pinFor(child.pid!, created, moved))["imageIno"], "a different file");
  assert.ok(parseWindowsImageMappingPin(replacementPin) !== null, "the replacement pin reaches the query");
  assert.deepEqual(await prover.prove(replacementPin), { outcome: "refused", refusal: "image-unbound" });
  assert.equal((await prover.prove(await pinFor(child.pid!, created, moved))).outcome, "image-bound");
  // A hard-link alias is the same file object, so it proves too (identity, not path).
  const alias = path.join(dir, "fixture-a-alias.exe");
  await fs.link(moved, alias);
  assert.equal((await prover.prove(await pinFor(child.pid!, created, alias))).outcome, "image-bound");
  assert.equal(child.exitCode, null, "the fixture was only queried, never signalled");

  // After the owned fixture exits, the same pin refuses.
  const movedPin = await pinFor(child.pid!, created, moved);
  assert.equal(await endFixture(fixture), true, "the owned fixture settled");
  const afterExit = await prover.prove(movedPin);
  assert.equal(afterExit.outcome, "refused");
  assert.ok(afterExit.outcome === "refused" && ["process-open", "process-exited", "process-created"].includes(afterExit.refusal), JSON.stringify(afterExit));
  assertSettled(helpers, 9);
});

test("native: an unavailable environment or invalid pin refuses without spawning", NATIVE_TIMEOUT, async () => {
  const powershellPath = resolveWindowsClaudePowerShell();
  assert.ok(powershellPath !== undefined);
  const noEnvironment = createWindowsImageMappingProver({ powershellPath, helperEnvironment: () => undefined });
  assert.deepEqual(await noEnvironment.prove(basePin()), { outcome: "refused", refusal: "unavailable" });
  const { prover, helpers } = observedProver();
  assert.deepEqual(await prover.prove({ ...basePin(), imagePath: "relative\\fixture.exe" }), { outcome: "refused", refusal: "invalid-pin" });
  assertSettled(helpers, 0);
});

test("fixture teardown: a failed spawn settles and still removes the owned scratch directory", async () => {
  const dir = await canonicalDir();
  await assert.rejects(startFixture(path.join(dir, "missing-fixture.exe")));
  assert.equal(fixtures.length, 1);
  assert.equal(await within(fixtures[0]!.settled, FIXTURE_STEP_MS), true, "a failed spawn settles without exit");
  assert.deepEqual(await teardown(), []);
  await assert.rejects(fs.stat(dir), { code: "ENOENT" });
});

test("fixture teardown: a child that never settles is bounded, killed once, and reported", async () => {
  let kills = 0;
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), pid: 1, kill: () => { kills += 1; return true; } }) as unknown as ChildProcess;
  const stuck: Fixture = { child, settled: new Promise<void>(() => undefined), isSettled: () => false };
  const started = Date.now();
  assert.equal(await endFixture(stuck, 20), false);
  assert.equal(kills, 1);
  assert.ok(Date.now() - started < 2_000, "each wait is bounded");
});
