/**
 * #682/#911/#921: the host-side Windows Claude helpers the managed launch still
 * uses — the trusted PowerShell resolver and path validator, the exact version
 * runner factory, the allowlisted PowerShell helper environment, the exact
 * executable's own target trust (no operator-ancestor ACL inspection), the
 * launcher's Windows probe step, and the probe's launcher adapter. No
 * PowerShell launch or callback supervisor exists.
 *
 * Portable checks only: every process is a fake injected through a spawn seam,
 * every probe is a recording seam, and no PowerShell, Claude, provider, pipe,
 * or credential is touched. Real Windows acceptance of this composition is
 * separate work. Every fixture is removed in `finally`.
 */

import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import type { BigIntStats } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { normalizeConfig } from "../src/config";
import { CLAUDE_INBOX_MIN_CLI_VERSION } from "../src/session-host/native-claude-inbox-delivery";
import {
  composeWindowsClaudeInboxCompatibility,
  createNativeCliLauncher,
  type NativeCliLauncherOptions,
} from "../src/session-host/native-cli-launch";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import {
  classifyProtectedExecutableAclEvidence,
  type WindowsAclAceEvidence,
  type WindowsAclEvidence,
} from "../src/session-host/network/peer-state-windows-permissions";
import type { NativeHookBootstrap } from "../src/session-host/native-hook-protocol";
import type { NativeHookLaunchOutcome } from "../src/session-host/native-hook-launch-prep";
import type { NativeMcpLaunchOutcome } from "../src/session-host/native-mcp-launch-prep";
import type { NativeMcpBootstrap } from "../src/session-host/native-mcp-protocol";
import { NATIVE_MCP_SERVER_NAME_PREFIX } from "../src/session-host/native-mcp-server-name";
import {
  WINDOWS_CLAUDE_CALLBACK_PLATFORM,
  buildWindowsClaudePowerShellHelperEnvironment,
  createWindowsClaudeVersionRunnerForHost,
  proveWindowsClaudeTargetTrust,
  proveWindowsClaudeTargetTrustAsync,
  resolveWindowsClaudePowerShell,
} from "../src/session-host/native-windows-claude-host-composition";
import { validatePowerShellPath } from "../src/session-host/native-windows-claude-powershell-path";
import {
  WINDOWS_CLAUDE_VERSION_PROBE_CLEANUP_MS,
  WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
  WINDOWS_CLAUDE_VERSION_PROBE_TIMEOUT_MS,
  buildWindowsClaudeVersionEnvironment,
  probeWindowsClaudeInboxCompatibility,
  windowsClaudeTargetAncestors,
  type WindowsClaudeVersionOutcome,
  type WindowsClaudeVersionProbe,
  type WindowsClaudeVersionProbeRequest,
  type WindowsExactImageRunSpec,
  type WindowsExactImageVersionRunner,
  type WindowsExecutableIdentity,
} from "../src/session-host/native-windows-claude-version-probe";

const POWERSHELL = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
const PWSH = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\pwsh.exe`;
const DIR = String.raw`C:\Users\dev\AppData\Local\Programs\Claude`;
const FILE = `${DIR}\\claude.exe`;
const ROW = "11111111-1111-4111-8111-111111111111";
const PROFILE = String.raw`C:\Users\dev`;
const SUPPORTED = CLAUDE_INBOX_MIN_CLI_VERSION;
/** Synthetic same-user host environment; every value is fabricated test input. */
const HOST_ENV: NodeJS.ProcessEnv = Object.freeze({
  SystemRoot: String.raw`C:\Windows`,
  SystemDrive: "C:",
  windir: String.raw`C:\Windows`,
  TEMP: String.raw`C:\Users\dev\AppData\Local\Temp`,
  TMP: String.raw`C:\Users\dev\AppData\Local\Temp`,
  USERPROFILE: PROFILE,
  PATH: String.raw`C:\Windows\System32;C:\Users\dev\evil`,
  ANTHROPIC_API_KEY: "synthetic-provider-credential-never-forwarded",
  CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth-never-forwarded",
});
const IDENTITY: WindowsExecutableIdentity = Object.freeze({
  dev: 3_221_225_473n, ino: 0x0001_0000_0000_2345n, size: 8192n,
  mtimeNs: 1_700_000_000_123_456_700n, ctimeNs: 1_700_000_100_000_000_000n,
});

/* ----------------------------------------------------------- PowerShell */

test("only the exact System32 Windows PowerShell 5.1 path is trusted; anything else is no PowerShell", () => {
  assert.equal(resolveWindowsClaudePowerShell(() => POWERSHELL), POWERSHELL);
  assert.equal(resolveWindowsClaudePowerShell(() => PWSH), undefined, "PowerShell 7 is not the reviewed host");
  assert.equal(resolveWindowsClaudePowerShell(() => null), undefined);
  assert.equal(resolveWindowsClaudePowerShell(() => undefined), undefined);
  assert.equal(resolveWindowsClaudePowerShell(() => "powershell.exe"), undefined, "never a bare name");
  assert.equal(resolveWindowsClaudePowerShell(() => String.raw`C:\Tools\powershell.exe`), undefined);
  assert.equal(resolveWindowsClaudePowerShell(() => { throw new Error("synthetic resolver failure"); }), undefined);
  assert.equal(WINDOWS_CLAUDE_CALLBACK_PLATFORM, "win32");
});

/* ------------------------------------------------------- version runner */

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kills = 0;
  kill(): boolean {
    this.kills += 1;
    return true;
  }
}

function runSpec(): WindowsExactImageRunSpec {
  const ancestors = windowsClaudeTargetAncestors(FILE)!;
  const chain = ancestors.map((_path, index) => Object.freeze({ dev: IDENTITY.dev, ino: BigInt(100 + index), birthtimeNs: 1_500_000_000_000_000_000n + BigInt(index) * 100n }));
  return Object.freeze({
    file: FILE,
    args: Object.freeze(["--version"]),
    cwd: DIR,
    env: buildWindowsClaudeVersionEnvironment(HOST_ENV)!,
    image: Object.freeze({ ...IDENTITY, birthtimeNs: 1_600_000_000_000_000_000n }),
    cwdIdentity: chain[chain.length - 1]!,
    ancestorIdentities: Object.freeze(chain),
  });
}

test("the host version runner is the reviewed exact-image runner over the trusted PowerShell, or nothing", async () => {
  let spawns = 0;
  const neverSpawn = (): ChildProcess => { spawns += 1; throw new Error("unreachable"); };
  assert.equal(createWindowsClaudeVersionRunnerForHost({ resolvePowerShell: () => null, spawn: neverSpawn }), undefined);
  assert.equal(createWindowsClaudeVersionRunnerForHost({ resolvePowerShell: () => PWSH, spawn: neverSpawn }), undefined);
  assert.equal(spawns, 0, "no PowerShell, no runner, nothing started");

  const calls: Array<{ file: string; args: readonly string[]; options: SpawnOptions }> = [];
  const runner = createWindowsClaudeVersionRunnerForHost({
    resolvePowerShell: () => POWERSHELL,
    userProfile: () => PROFILE,
    spawn: (file, args, options) => {
      calls.push({ file, args: [...args], options });
      const child = new FakeChild();
      // Node reports no process was created: an `error` before `spawn`.
      setImmediate(() => child.emit("error", new Error("synthetic ENOENT")));
      return child as unknown as ChildProcess;
    },
  });
  assert.ok(runner);
  assert.equal(runner.binding, "exact-image-no-fallback");
  const receipt = await runner.run(runSpec(), {
    deadline: 5_000, cleanupMs: WINDOWS_CLAUDE_VERSION_PROBE_CLEANUP_MS, maxOutputBytes: WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
  }, () => 0);
  assert.equal(receipt.exactChild, "not-created");
  assert.equal(calls.length, 1, "one direct spawn");
  const [{ file, args, options }] = calls;
  assert.equal(file, POWERSHELL, "the trusted PowerShell file itself");
  assert.ok(args.includes("-NoProfile") && args.includes("-EncodedCommand"));
  assert.equal(options.shell, false);
  assert.equal(options.detached, false);
  assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
  assert.deepEqual(options.env, { ...buildWindowsClaudeVersionEnvironment(HOST_ENV)!, USERPROFILE: PROFILE },
    "the allowlist plus the helper-only same-user USERPROFILE");
});

/* ------------------------------------------------- helper environment */

test("the PowerShell path validator accepts only the trusted canonical System32 shape", () => {
  const rejects = (fn: () => unknown): void => { assert.throws(fn); };
  assert.equal(validatePowerShellPath(POWERSHELL), POWERSHELL);
  assert.equal(validatePowerShellPath(String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\POWERSHELL.EXE`),
    String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\POWERSHELL.EXE`);
  rejects(() => validatePowerShellPath(String.raw`C:\Temp\powershell.exe`));
  rejects(() => validatePowerShellPath("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"));
  rejects(() => validatePowerShellPath(PWSH));
  rejects(() => validatePowerShellPath(`${POWERSHELL}\u0000`));
  rejects(() => validatePowerShellPath(`${POWERSHELL}\uD800`));
  rejects(() => validatePowerShellPath(42 as unknown as string));
});

test("the PowerShell helper environment is the allowlist plus the same-user helper USERPROFILE, or nothing", () => {
  const env = buildWindowsClaudePowerShellHelperEnvironment(HOST_ENV, PROFILE);
  assert.deepEqual(env, { ...buildWindowsClaudeVersionEnvironment(HOST_ENV)!, USERPROFILE: PROFILE });
  assert.equal((env as Record<string, string> | undefined)?.PATH, "", "no host PATH");
  assert.ok(!JSON.stringify(env).includes("synthetic-"), "no provider or credential value");
  assert.equal(buildWindowsClaudePowerShellHelperEnvironment(HOST_ENV, undefined), undefined);
  assert.equal(buildWindowsClaudePowerShellHelperEnvironment(HOST_ENV, "relative\\profile"), undefined);
  assert.equal(buildWindowsClaudePowerShellHelperEnvironment({ ...HOST_ENV, SystemRoot: undefined }, PROFILE), undefined);
  assert.equal(buildWindowsClaudePowerShellHelperEnvironment({ ...HOST_ENV, Pi_Review_Gate_Native_Hook_Bootstrap: "{}" }, PROFILE), undefined,
    "a host carrying a hook bootstrap marker in any casing composes nothing");
});

/* ------------------------------------------------------- probe adapter */

function recordingProbe(answer: WindowsClaudeVersionOutcome | (() => Promise<WindowsClaudeVersionOutcome>)): {
  probe: WindowsClaudeVersionProbe;
  calls: WindowsClaudeVersionProbeRequest[];
} {
  const calls: WindowsClaudeVersionProbeRequest[] = [];
  const probe: WindowsClaudeVersionProbe = async (request) => {
    calls.push(request);
    return typeof answer === "function" ? answer() : answer;
  };
  return { probe, calls };
}

const LIFECYCLE = Object.freeze({ launch: "suspended-image-name-matched", exactChild: "exited-clean", descendants: "witnessed-empty" } as const);
const evidence = (version: string, file = FILE): WindowsClaudeVersionOutcome =>
  Object.freeze({ evidence: "version", version, rowId: ROW, file, identity: IDENTITY, lifecycle: LIFECYCLE });
const RUNNER: WindowsExactImageVersionRunner = Object.freeze({
  binding: "exact-image-no-fallback" as const,
  run: async () => Object.freeze({ exactChild: "not-created" as const }),
});

test("the probe adapter probes the exact file, its own fingerprint, the row, and the supplied runner; only exact supported evidence verifies, carrying the version only", async () => {
  const { probe, calls } = recordingProbe(evidence(SUPPORTED));
  const identities: string[] = [];
  const outcome = await probeWindowsClaudeInboxCompatibility({
    file: FILE, rowId: ROW, env: HOST_ENV, runner: RUNNER, probe,
    identity: async (file) => { identities.push(file); return IDENTITY; },
  });
  assert.deepEqual(outcome, { compatibility: "verified", version: SUPPORTED });
  assert.equal("windowsImage" in outcome, false, "the image identity is checked here and never carried in the receipt");
  assert.ok(Object.isFrozen(outcome));
  assert.deepEqual(identities, [FILE]);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.deepEqual({ ...call!.target }, { route: "direct-native-exe", rowId: ROW, file: FILE, identity: IDENTITY });
  assert.equal(call!.deps?.runner, RUNNER, "the supplied exact-image runner");
  assert.ok(call!.deps!.timeoutMs! > 0 && call!.deps!.timeoutMs! <= WINDOWS_CLAUDE_VERSION_PROBE_TIMEOUT_MS);
  assert.deepEqual(Object.keys(call!.deps!).sort(), ["runner", "timeoutMs"], "production seams otherwise");
  assert.equal(call!.env, HOST_ENV);
  assert.equal(call!.isCurrent(), true);

  const otherImage: WindowsClaudeVersionOutcome = { ...evidence(SUPPORTED) as Extract<WindowsClaudeVersionOutcome, { evidence: "version" }>, identity: { ...IDENTITY, ino: IDENTITY.ino + 1n } };
  const cases: Array<[string, WindowsClaudeVersionOutcome, string]> = [
    ["newer stable", evidence("2.2.0"), "verified"],
    ["below the floor", evidence("2.1.329"), "version-unsupported"],
    ["malformed", evidence("2.01.331"), "version-unrecognized"],
    ["another file", evidence(SUPPORTED, String.raw`C:\Other\claude.exe`), "version-unavailable"],
    ["another image", otherImage, "version-unavailable"],
    ["refused unrecognized", { evidence: "refused", reason: "version-unrecognized", process: "exact-child-exited", descendants: "witnessed-empty" }, "version-unrecognized"],
    ["refused unsupported", { evidence: "refused", reason: "version-unsupported", process: "exact-child-exited", descendants: "witnessed-empty" }, "version-unsupported"],
    ["no runner", { evidence: "refused", reason: "runner-unavailable", process: "none" }, "version-unavailable"],
    ["launch unverified", { evidence: "refused", reason: "launch-unverified", process: "exact-child-exited", descendants: "witnessed-empty" }, "version-unavailable"],
    ["teardown unproven", { evidence: "refused", reason: "teardown-unproven", process: "exact-child-exited", descendants: "unproven" }, "version-unavailable"],
  ];
  for (const [label, answer, expected] of cases) {
    const result = await probeWindowsClaudeInboxCompatibility({
      file: FILE, rowId: ROW, env: HOST_ENV, runner: RUNNER, probe: recordingProbe(answer).probe, identity: async () => IDENTITY,
    });
    if (expected === "verified") assert.equal(result.compatibility, "verified", label);
    else assert.deepEqual(result, { compatibility: "declined", reason: expected }, label);
  }
});

test("the probe adapter reports an unsettled or unknowable probe as unsettled, never as a decline", async () => {
  const unsettled: Array<[string, WindowsClaudeVersionProbe]> = [
    ["cleanup unconfirmed", recordingProbe({ evidence: "unsettled", reason: "cleanup-unconfirmed", descendants: "unproven" }).probe],
    ["spawn uncertain", recordingProbe({ evidence: "unsettled", reason: "spawn-uncertain", descendants: "unproven" }).probe],
    ["a throwing probe", async () => { throw new Error("synthetic"); }],
    ["a malformed answer", async () => null as unknown as WindowsClaudeVersionOutcome],
  ];
  for (const [label, probe] of unsettled) {
    assert.deepEqual(
      await probeWindowsClaudeInboxCompatibility({ file: FILE, rowId: ROW, env: HOST_ENV, runner: RUNNER, probe, identity: async () => IDENTITY }),
      { compatibility: "unsettled" },
      label,
    );
  }
});

test("the probe adapter starts nothing without the file's own fingerprint or without a runner", async () => {
  const { probe, calls } = recordingProbe(evidence(SUPPORTED));
  for (const identity of [async () => undefined, async () => { throw new Error("synthetic"); }, async () => ({ ...IDENTITY, ctimeNs: 0n })]) {
    assert.deepEqual(
      await probeWindowsClaudeInboxCompatibility({ file: FILE, rowId: ROW, env: HOST_ENV, runner: RUNNER, probe, identity }),
      { compatibility: "declined", reason: "version-unavailable" },
    );
  }
  assert.equal(calls.length, 0, "no fingerprint, no probe");
  // The real probe with no runner refuses before any filesystem access.
  assert.deepEqual(
    await probeWindowsClaudeInboxCompatibility({ file: FILE, rowId: ROW, env: HOST_ENV, runner: undefined, identity: async () => IDENTITY }),
    { compatibility: "declined", reason: "version-unavailable" },
  );
});

/* ---------------------------------------------------------- target trust */

const CURRENT_SID = "S-1-5-21-1000-1000-1000-1001";
const SYSTEM_SID = "S-1-5-18";
const USERS_SID = "S-1-5-32-545";
const READ_EXECUTE = 0x0012_00a9;
const FULL = 0x001f_01ff;

function aclFile(overrides: Partial<WindowsAclEvidence> = {}): WindowsAclEvidence {
  const aces: WindowsAclAceEvidence[] = overrides.aces ?? [
    { sid: CURRENT_SID, aceType: "allow", rights: FULL, inherit: 0, propagate: 0, inherited: true },
    { sid: SYSTEM_SID, aceType: "allow", rights: FULL, inherit: 0, propagate: 0, inherited: true },
    { sid: USERS_SID, aceType: "allow", rights: READ_EXECUTE, inherit: 0, propagate: 0, inherited: true },
  ];
  const deny = aces.filter((entry) => entry.aceType === "deny").length;
  return {
    isDirectory: false, isReparsePoint: false, entryCount: -1, fileLength: 4096, ownerSid: CURRENT_SID,
    daclPresent: true, daclProtected: false, daclAceCount: aces.length, daclAllowCount: aces.length - deny,
    daclDenyCount: deny, daclOtherCount: 0, aces, parentExists: true, parentIsReparsePoint: false,
    ...overrides,
  };
}

test("a protected executable admits read/execute for untrusted principals and refuses any write, replacement, or permission right", () => {
  assert.equal(classifyProtectedExecutableAclEvidence(aclFile(), CURRENT_SID), null);
  assert.equal(classifyProtectedExecutableAclEvidence(aclFile({ ownerSid: "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464" }), CURRENT_SID), null,
    "a TrustedInstaller-owned install");
  const users = (rights: number, extra: Partial<WindowsAclAceEvidence> = {}): WindowsAclAceEvidence[] => [
    { sid: CURRENT_SID, aceType: "allow", rights: FULL, inherit: 0, propagate: 0, inherited: true },
    { sid: USERS_SID, aceType: "allow", rights, inherit: 0, propagate: 0, inherited: true, ...extra },
  ];
  const refusals: Array<[string, WindowsAclEvidence, string]> = [
    ["a directory", aclFile({ isDirectory: true }), "unsafe-object"],
    ["a reparse point", aclFile({ isReparsePoint: true }), "unsafe-object"],
    ["a null DACL", aclFile({ daclPresent: false }), "unsafe-permissions"],
    ["a foreign owner", aclFile({ ownerSid: "S-1-5-21-9-9-9-2002" }), "foreign-owner"],
    ["untrusted write", aclFile({ aces: users(READ_EXECUTE | 0x2) }), "unsafe-permissions"],
    ["untrusted append", aclFile({ aces: users(READ_EXECUTE | 0x4) }), "unsafe-permissions"],
    ["untrusted delete", aclFile({ aces: users(READ_EXECUTE | 0x0001_0000) }), "unsafe-permissions"],
    ["untrusted change permissions", aclFile({ aces: users(READ_EXECUTE | 0x0004_0000) }), "unsafe-permissions"],
    ["untrusted full control", aclFile({ aces: users(FULL) }), "unsafe-permissions"],
    ["a deny entry", aclFile({ aces: users(READ_EXECUTE, { aceType: "deny" }) }), "unsafe-permissions"],
    ["an incomplete enumeration", aclFile({ daclOtherCount: 1, daclAceCount: 3 }), "protection-unsupported"],
  ];
  for (const [label, item, reason] of refusals) {
    assert.equal(classifyProtectedExecutableAclEvidence(item, CURRENT_SID), reason, label);
  }
});

interface FakeStat { kind: "dir" | "file" | "link"; ino: bigint }

/** The exact executable and every component above it, as the removed walk saw them. */
function trustPaths(): string[] {
  return [...windowsClaudeTargetAncestors(FILE)!, FILE];
}

/**
 * A recording trust fixture. Every ancestor is present as a plain directory, and
 * the ancestor proof RECORDS ITS CALL AND THROWS: #921 removed the operator-
 * ancestor ACL walk, so any call to it is a regression that cannot pass silently.
 */
function trustHarness(): {
  readonly stats: Map<string, FakeStat>;
  readonly calls: string[];
  readonly observed: string[];
  readonly permissions: PeerStatePermissionPolicy;
  readonly lstat: (path: string) => BigIntStats;
} {
  const stats = new Map<string, FakeStat>();
  for (const [index, path] of trustPaths().entries()) {
    stats.set(path, { kind: path === FILE ? "file" : "dir", ino: BigInt(index + 1) });
  }
  const calls: string[] = [];
  const refuse = (): never => { throw new Error("unused proof"); };
  const permissions: PeerStatePermissionPolicy = {
    assertOwnerControlledDirectory: refuse,
    assertPrivateDirectory: refuse,
    protectCreatedDirectory: refuse,
    assertPrivateFile: refuse,
    protectCreatedFile: refuse,
    assertReplacementProtectedAncestor: (path): never => {
      calls.push(`ancestor ${path}`);
      throw new Error("synthetic ancestor proof must never be consulted");
    },
    assertProtectedExecutable: (path) => { calls.push(`file ${path}`); },
  };
  const observed: string[] = [];
  const lstat = (path: string): BigIntStats => {
    observed.push(path);
    const stat = stats.get(path);
    if (stat === undefined) throw Object.assign(new Error("synthetic ENOENT"), { code: "ENOENT" });
    return {
      dev: 1n, ino: stat.ino, birthtimeNs: 5n, ctimeNs: 6n,
      isFile: () => stat.kind === "file", isDirectory: () => stat.kind === "dir", isSymbolicLink: () => stat.kind === "link",
    } as unknown as BigIntStats;
  };
  return { stats, calls, observed, permissions, lstat };
}

test("#921 target trust proves the exact executable's own permissions and nothing else", () => {
  const h = trustHarness();
  assert.equal(proveWindowsClaudeTargetTrust(FILE, { permissions: h.permissions, lstat: h.lstat }), true);
  assert.deepEqual(h.calls, [`file ${FILE}`], "only the executable's own proof runs; no ancestor proof is consulted");
  assert.deepEqual(h.observed, [FILE, FILE], "only the executable is observed, before and after its proof");
});

test("#921 an unsafe, missing, or unclassifiable ancestor directory changes no admission decision", () => {
  const admitted = (label: string, mutate: (t: ReturnType<typeof trustHarness>) => Parameters<typeof proveWindowsClaudeTargetTrust>[1]): void => {
    const t = trustHarness();
    assert.equal(proveWindowsClaudeTargetTrust(FILE, mutate(t)), true, label);
    assert.deepEqual(t.calls, [`file ${FILE}`], `${label}: no ancestor ACL proof ran`);
    assert.deepEqual(t.observed, [FILE, FILE], `${label}: no ancestor was observed at all`);
  };
  // The fixture's ancestor proof records and throws, so this is the direct
  // statement that a parent's ACL is never inspected on this path.
  admitted("an ancestor whose ACL proof would refuse", (t) => ({ lstat: t.lstat, permissions: t.permissions }));
  admitted("a policy without any ancestor proof", (t) => ({
    lstat: t.lstat,
    permissions: { ...t.permissions, assertReplacementProtectedAncestor: undefined },
  }));
  admitted("a link or junction standing where an ancestor was", (t) => {
    t.stats.set(DIR, { kind: "link", ino: 99n });
    return { lstat: t.lstat, permissions: t.permissions };
  });
  admitted("a missing immediate parent", (t) => {
    t.stats.delete(DIR);
    return { lstat: t.lstat, permissions: t.permissions };
  });
  admitted("a missing drive root", (t) => {
    t.stats.delete("C:\\");
    return { lstat: t.lstat, permissions: t.permissions };
  });
});

test("the exact executable's own proof still refuses links, replacements, shims, and unadmitted paths", () => {
  const refused = (label: string, mutate: (t: ReturnType<typeof trustHarness>) => Parameters<typeof proveWindowsClaudeTargetTrust>[1], file = FILE): void => {
    const t = trustHarness();
    assert.equal(proveWindowsClaudeTargetTrust(file, mutate(t)), false, label);
  };
  refused("a policy refusal on the file", (t) => ({
    lstat: t.lstat, permissions: { ...t.permissions, assertProtectedExecutable: () => { throw new Error("synthetic refusal"); } },
  }));
  refused("a policy without the executable proof", (t) => ({
    lstat: t.lstat, permissions: { ...t.permissions, assertProtectedExecutable: undefined },
  }));
  refused("a linked target", (t) => { t.stats.set(FILE, { kind: "link", ino: 99n }); return { lstat: t.lstat, permissions: t.permissions }; });
  refused("a target replaced during its proof", (t) => ({
    lstat: t.lstat,
    permissions: { ...t.permissions, assertProtectedExecutable: () => { t.stats.set(FILE, { kind: "file", ino: 77n }); } },
  }));
  refused("a missing target", (t) => { t.stats.delete(FILE); return { lstat: t.lstat, permissions: t.permissions }; });
  refused("a shim", (t) => ({ lstat: t.lstat, permissions: t.permissions }), `${DIR}\\claude.cmd`);
  refused("a relative path", (t) => ({ lstat: t.lstat, permissions: t.permissions }), "claude.exe");
});

/* ------------------------------------------- #1055 awaited target trust */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * #1055: the recording trust fixture with the executable proof placed on the
 * sync member, the async member, both, or neither; the optional delay stands
 * in for the real helper's round trip. Every form records the identical call
 * label at the identical point and observes the identical paths, so a run
 * through the sync member and a run through the awaited member must produce
 * identical evidence and identical verdicts.
 */
function trustHarness1055(
  members: "sync" | "async" | "both" | "neither",
  behavior: "accept" | "refuse" | "replace" = "accept",
  delayMs = 0,
): ReturnType<typeof trustHarness> {
  const h = trustHarness();
  const verdict = (): void => {
    if (behavior === "refuse") throw new Error("synthetic refusal");
    if (behavior === "replace") h.stats.set(FILE, { kind: "file", ino: 77n });
  };
  const permissions: PeerStatePermissionPolicy = {
    ...h.permissions,
    assertProtectedExecutable: undefined,
    assertProtectedExecutableAsync: undefined,
  };
  if (members === "sync" || members === "both") {
    permissions.assertProtectedExecutable = (path: string): void => {
      h.calls.push(`file ${path}`);
      verdict();
    };
  }
  if (members === "async" || members === "both") {
    permissions.assertProtectedExecutableAsync = async (path: string): Promise<void> => {
      h.calls.push(`file ${path}`);
      if (delayMs > 0) await sleep(delayMs);
      verdict();
    };
  }
  return { ...h, permissions };
}

test("#1055 the awaited trust proof matches the sync proof's outcomes, calls, and observations", async () => {
  // [label, members, behavior, sync-proof expectation, awaited-proof expectation].
  // An async-only policy is the sync proof's existing missing-member refusal
  // (the sync proof has no async fallback); every other shape must answer
  // identically through both members, with identical recorded evidence.
  const cases: ReadonlyArray<readonly [string, "sync" | "async" | "both" | "neither", "accept" | "refuse" | "replace", boolean, boolean]> = [
    ["an accepted proof", "sync", "accept", true, true],
    ["an accepted proof through the async member", "async", "accept", false, true],
    ["an accepted proof with both members", "both", "accept", true, true],
    ["a refused proof", "sync", "refuse", false, false],
    ["a rejected awaited proof", "async", "refuse", false, false],
    ["a refusal with both members", "both", "refuse", false, false],
    ["an object replaced during the sync proof", "sync", "replace", false, false],
    ["an object replaced during the awaited proof", "async", "replace", false, false],
    ["a policy with neither member proves nothing", "neither", "accept", false, false],
  ];
  for (const [label, members, behavior, syncExpected, asyncExpected] of cases) {
    const s = trustHarness1055(members, behavior);
    const a = trustHarness1055(members, behavior, 180);
    assert.equal(proveWindowsClaudeTargetTrust(FILE, { permissions: s.permissions, lstat: s.lstat }), syncExpected, `${label}: sync`);
    assert.equal(await proveWindowsClaudeTargetTrustAsync(FILE, { permissions: a.permissions, lstat: a.lstat }), asyncExpected, `${label}: awaited`);
    if (members === "async") {
      assert.deepEqual(s.calls, [], `${label}: the sync proof consults no async-only policy`);
      assert.deepEqual(s.observed, [], `${label}: the sync proof observes nothing for an async-only policy`);
      assert.deepEqual(a.calls, [`file ${FILE}`], `${label}: the awaited proof ran exactly once`);
      assert.deepEqual(a.observed, behavior === "refuse" ? [FILE] : [FILE, FILE],
        `${label}: the awaited proof observes before the proof, and after it only when the proof did not fail`);
    } else {
      assert.deepEqual(a.calls, s.calls, `${label}: identical policy calls`);
      assert.deepEqual(a.observed, s.observed, `${label}: identical before/after observations`);
    }
  }
  // With both members present the awaited one is used: the sync member here
  // is a trap that would record a second call and throw.
  const trap = trustHarness1055("both", "accept", 180);
  trap.permissions.assertProtectedExecutable = (): never => { throw new Error("the sync member must not run when the async one exists"); };
  assert.equal(await proveWindowsClaudeTargetTrustAsync(FILE, { permissions: trap.permissions, lstat: trap.lstat }), true,
    "a policy offering both members proves through the awaited member");
  assert.deepEqual(trap.calls, [`file ${FILE}`], "exactly the one awaited proof ran");
});

test("#1055 the awaited trust proof keeps the sync admission refusals and never rejects", async () => {
  const h = trustHarness1055("async", "accept");
  for (const [label, file] of [["a shim", `${DIR}\\claude.cmd`], ["a relative path", "claude.exe"]] as const) {
    assert.equal(await proveWindowsClaudeTargetTrustAsync(file, { permissions: h.permissions, lstat: h.lstat }), false, label);
  }
  assert.deepEqual(h.calls, [], "an unadmitted path consults no policy");
  assert.deepEqual(h.observed, [], "an unadmitted path is never observed");
  // A rejecting member and a missing member both resolve to false; neither
  // rejects, and no diagnostic escapes.
  const rejected = trustHarness1055("async", "refuse");
  assert.equal(await proveWindowsClaudeTargetTrustAsync(FILE, { permissions: rejected.permissions, lstat: rejected.lstat }), false);
  const none = trustHarness1055("neither");
  assert.equal(await proveWindowsClaudeTargetTrustAsync(FILE, { permissions: none.permissions, lstat: none.lstat }), false);
});

test("#1055 the awaited trust proof keeps the host event loop running during the helper round trip", async () => {
  const h = trustHarness1055("async", "accept", 250);
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 10);
  let unrelatedFired = 0;
  const unrelated = new Promise<void>((resolve) => { setTimeout(() => { unrelatedFired += 1; resolve(); }, 30); });
  const started = Date.now();
  const trusted = await proveWindowsClaudeTargetTrustAsync(FILE, { permissions: h.permissions, lstat: h.lstat });
  clearInterval(ticker);
  await unrelated;
  assert.equal(trusted, true);
  assert.ok(Date.now() - started >= 240, "the proof really awaited the delayed helper round trip");
  assert.ok(ticks >= 10, `the 10 ms ticker fired ${ticks} times during the delayed proof`);
  assert.equal(unrelatedFired, 1, "an unrelated timer settles while the proof is awaited");
});

/* -------------------------------------------------------- launcher step */

test("the launcher's Windows step declines a shim or an untrusted target before any runner and passes only the factory's exact-image runner", async () => {
  let factoryCalls = 0;
  const factory = (): WindowsExactImageVersionRunner => { factoryCalls += 1; return RUNNER; };
  const trusted: string[] = [];
  const targetTrust = (file: string): boolean => { trusted.push(file); return true; };
  const { probe, calls } = recordingProbe(evidence(SUPPORTED));
  for (const shim of [`${DIR}\\claude.cmd`, `${DIR}\\claude.BAT`]) {
    assert.deepEqual(
      await composeWindowsClaudeInboxCompatibility({ file: shim, rowId: ROW, env: HOST_ENV, runnerFactory: factory, targetTrust, probe }),
      { compatibility: "declined", reason: "version-unavailable" },
    );
  }
  assert.equal(trusted.length, 0);
  for (const untrusted of [() => false, () => { throw new Error("synthetic"); }]) {
    assert.deepEqual(
      await composeWindowsClaudeInboxCompatibility({
        file: FILE, rowId: ROW, env: HOST_ENV, runnerFactory: factory, targetTrust: untrusted, probe, identity: async () => IDENTITY,
      }),
      { compatibility: "declined", reason: "version-unavailable" },
      "an unproven target is never probed",
    );
  }
  assert.equal(factoryCalls, 0);
  assert.equal(calls.length, 0, "no shim or unproven target is ever probed");

  const verified = await composeWindowsClaudeInboxCompatibility({
    file: FILE, rowId: ROW, env: HOST_ENV, runnerFactory: factory, targetTrust, probe, identity: async () => IDENTITY,
  });
  assert.deepEqual(verified, { compatibility: "verified", version: SUPPORTED });
  assert.deepEqual(trusted, [FILE], "the exact file's trust is proved first");
  assert.equal(factoryCalls, 1, "one runner per eligible probe");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.deps?.runner, RUNNER, "exactly the factory's exact-image runner");
  assert.equal(calls[0]!.target.file, FILE, "the descriptor's own direct file");
  assert.equal(calls[0]!.target.rowId, ROW);

  // A factory that throws or finds no PowerShell leaves no runner: nothing starts.
  for (const runnerFactory of [() => undefined, () => { throw new Error("synthetic"); }]) {
    assert.deepEqual(
      await composeWindowsClaudeInboxCompatibility({ file: FILE, rowId: ROW, env: HOST_ENV, runnerFactory, targetTrust, identity: async () => IDENTITY }),
      { compatibility: "declined", reason: "version-unavailable" },
    );
  }
});

test("#1055 the Windows step awaits an async targetTrust, refuses a false or rejected answer, and keeps the sync seam", async () => {
  let factoryCalls = 0;
  const factory = (): WindowsExactImageVersionRunner => { factoryCalls += 1; return RUNNER; };
  const { probe, calls } = recordingProbe(evidence(SUPPORTED));
  const trusted: string[] = [];
  const trust = async (file: string): Promise<boolean> => {
    trusted.push(file);
    await sleep(250);
    return true;
  };
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 10);
  const verified = await composeWindowsClaudeInboxCompatibility({
    file: FILE, rowId: ROW, env: HOST_ENV, runnerFactory: factory, targetTrust: trust, probe, identity: async () => IDENTITY,
  });
  clearInterval(ticker);
  assert.deepEqual(verified, { compatibility: "verified", version: SUPPORTED }, "an awaited trusted answer proceeds to the one runner");
  assert.ok(ticks >= 10, `the host event loop kept servicing timers during the awaited proof (${ticks} ticks)`);
  assert.deepEqual(trusted, [FILE]);
  assert.equal(factoryCalls, 1);
  assert.equal(calls.length, 1);
  for (const untrusted of [async () => false, async () => { throw new Error("synthetic rejection"); }]) {
    assert.deepEqual(
      await composeWindowsClaudeInboxCompatibility({
        file: FILE, rowId: ROW, env: HOST_ENV, runnerFactory: factory, targetTrust: untrusted, probe, identity: async () => IDENTITY,
      }),
      { compatibility: "declined", reason: "version-unavailable" },
      "a false or rejected awaited answer is untrusted exactly as a sync one",
    );
  }
  // The option seam keeps accepting plain sync proof functions unchanged.
  const syncTrusted: string[] = [];
  assert.deepEqual(
    await composeWindowsClaudeInboxCompatibility({
      file: FILE, rowId: ROW, env: HOST_ENV, runnerFactory: factory,
      targetTrust: (file) => { syncTrusted.push(file); return true; }, probe, identity: async () => IDENTITY,
    }),
    { compatibility: "verified", version: SUPPORTED },
  );
  assert.deepEqual(syncTrusted, [FILE]);
});

/* ------------------------------------------------------ launcher (win32) */

const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
function hookBootstrap(): NativeHookBootstrap {
  return {
    version: 1,
    socketPath: "/tmp/prg-synthetic-status-broker.sock",
    generation: "22222222-2222-4222-8222-222222222222",
    instanceId: ROW,
    backend: "claude",
    token: TOKEN,
  };
}
function mcpOption() {
  return {
    bootstrap: {
      version: 1,
      type: "native_mcp_bootstrap",
      socketPath: "/tmp/prg-synthetic-status-broker.sock",
      generation: "33333333-3333-4333-8333-333333333333",
      instanceId: ROW,
      backend: "claude",
      token: "b".repeat(64),
    } as NativeMcpBootstrap,
    serverName: `${NATIVE_MCP_SERVER_NAME_PREFIX}${"0".repeat(32)}`,
  };
}

/** Controlled prepared hook and MCP leases, counting each cleanup. */
function controlledPreparation() {
  const cleanups = { hook: 0, mcp: 0 };
  const hookPreparation: NonNullable<NativeCliLauncherOptions["nativeHookPreparation"]> = async (input) => ({
    observation: "prepared",
    backend: input.backend,
    route: "claude-settings-file",
    args: ["--settings", "C:\\synthetic\\hook-settings.json"],
    environment: {},
    lease: { root: null, cleanup: async () => { cleanups.hook += 1; return { removed: [], preserved: [] }; } },
  }) as unknown as NativeHookLaunchOutcome;
  const mcpPreparation: NonNullable<NativeCliLauncherOptions["nativeMcpPreparation"]> = async (input) => ({
    mcp: "prepared",
    backend: input.backend,
    route: "claude-mcp-config-file",
    placement: "claude-tui",
    serverName: input.serverName,
    args: ["--mcp-config", "C:\\synthetic\\mcp.json"],
    lease: { cleanup: async () => { cleanups.mcp += 1; } },
  }) as unknown as NativeMcpLaunchOutcome;
  return { cleanups, hookPreparation, mcpPreparation };
}

/** A probe seam that answers exact evidence for exactly the request it received. */
function echoingProbe(answer: "version" | "unsettled"): { probe: WindowsClaudeVersionProbe; calls: WindowsClaudeVersionProbeRequest[] } {
  const calls: WindowsClaudeVersionProbeRequest[] = [];
  const probe: WindowsClaudeVersionProbe = async (request) => {
    calls.push(request);
    return answer === "unsettled"
      ? { evidence: "unsettled", reason: "cleanup-unconfirmed", descendants: "unproven" }
      : { evidence: "version", version: SUPPORTED, rowId: request.target.rowId, file: request.target.file, identity: request.target.identity, lifecycle: LIFECYCLE };
  };
  return { probe, calls };
}

async function launcherFixture(run: (bin: string, workspace: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-windows-claude-host-composition-")));
  try {
    const bin = join(root, "bin");
    const workspace = join(root, "workspace");
    await mkdir(bin, { recursive: true });
    await mkdir(workspace, { recursive: true });
    for (const name of ["claude.exe", "codex.exe"]) {
      await writeFile(join(bin, name), "MZ never invoked\n");
      await chmod(join(bin, name), 0o755);
    }
    await run(bin, workspace);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const LAUNCH_ENV = (bin: string): NodeJS.ProcessEnv => ({ PATH: bin, PATHEXT: ".EXE;.CMD" });

test("an eligible Windows launch probes the exact direct file and returns its direct descriptor with the verified version receipt", async () => {
  await launcherFixture(async (bin, workspace) => {
    const { cleanups, hookPreparation, mcpPreparation } = controlledPreparation();
    const { probe, calls } = echoingProbe("version");
    const trusted: string[] = [];
    let factoryCalls = 0;
    const launcher = createNativeCliLauncher(normalizeConfig({ enabled: true, externalAgents: {} }), {
      platform: "win32",
      nativeHookPreparation: hookPreparation,
      nativeMcpPreparation: mcpPreparation,
      windowsClaudeTargetTrust: (file) => { trusted.push(file); return true; },
      windowsClaudeVersionRunner: () => { factoryCalls += 1; return RUNNER; },
      windowsClaudeVersionProbe: probe,
    });
    const descriptor = await launcher("claude", {
      workspace, env: LAUNCH_ENV(bin), nativeHook: { bootstrap: hookBootstrap() }, nativeMcp: mcpOption(),
      claudeInboxCompatibility: true, claudeInboxRequiresNativeMcp: true,
    });
    const file = join(bin, "claude.exe");
    assert.equal(descriptor.file, file, "the direct native file itself");
    assert.equal(descriptor.commandLine, undefined, "no cmd.exe rendering");
    assert.deepEqual(descriptor.args, ["--settings", "C:\\synthetic\\hook-settings.json", "--mcp-config", "C:\\synthetic\\mcp.json"]);
    assert.deepEqual(descriptor.claudeInboxCompatibility, { compatibility: "verified", version: SUPPORTED },
      "the descriptor receipt names the verified version only");
    assert.deepEqual(trusted, [file], "the exact descriptor file's trust was proved");
    assert.equal(factoryCalls, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.target.file, descriptor.file, "the probed file is the spawned file");
    assert.equal(calls[0]!.target.rowId, ROW);
    assert.equal(calls[0]!.deps?.runner, RUNNER);
    assert.equal(Object.keys(calls[0]!.env).some((name) => /NATIVE_HOOK_BOOTSTRAP/iu.test(name)), false, "no hook marker reaches the probe");
    assert.deepEqual(cleanups, { hook: 0, mcp: 0 }, "the caller owns both leases");
  });
});

test("an unsettled Windows probe refuses the launch attempt, returns no descriptor, and rolls back both prepared leases", async () => {
  await launcherFixture(async (bin, workspace) => {
    const { cleanups, hookPreparation, mcpPreparation } = controlledPreparation();
    const { probe, calls } = echoingProbe("unsettled");
    const launcher = createNativeCliLauncher(normalizeConfig({ enabled: true, externalAgents: {} }), {
      platform: "win32",
      nativeHookPreparation: hookPreparation,
      nativeMcpPreparation: mcpPreparation,
      windowsClaudeTargetTrust: () => true,
      windowsClaudeVersionRunner: () => RUNNER,
      windowsClaudeVersionProbe: probe,
    });
    await assert.rejects(launcher("claude", {
      workspace, env: LAUNCH_ENV(bin), nativeHook: { bootstrap: hookBootstrap() }, nativeMcp: mcpOption(),
      claudeInboxCompatibility: true, claudeInboxRequiresNativeMcp: true,
    }), /version probe could not settle its exact child, so this launch attempt is refused/u);
    assert.equal(calls.length, 1);
    assert.deepEqual(cleanups, { hook: 1, mcp: 1 }, "each prepared lease is cleaned up exactly once");
  });
});

test("an ineligible or unproven Windows Claude launch runs no probe and no runner, and launches normally", async () => {
  await launcherFixture(async (bin, workspace) => {
    const { cleanups, hookPreparation, mcpPreparation } = controlledPreparation();
    let factoryCalls = 0;
    const trusted: string[] = [];
    const { probe, calls } = echoingProbe("version");
    const make = (trust: boolean) => createNativeCliLauncher(normalizeConfig({ enabled: true, externalAgents: {} }), {
      platform: "win32",
      nativeHookPreparation: hookPreparation,
      nativeMcpPreparation: mcpPreparation,
      windowsClaudeTargetTrust: (file) => { trusted.push(file); return trust; },
      windowsClaudeVersionRunner: () => { factoryCalls += 1; return RUNNER; },
      windowsClaudeVersionProbe: probe,
    });
    const launcher = make(true);
    const env = LAUNCH_ENV(bin);

    const unhooked = await launcher("claude", { workspace, env, claudeInboxCompatibility: true });
    assert.deepEqual(unhooked.claudeInboxCompatibility, { compatibility: "declined", reason: "status-hook-not-prepared" });
    assert.equal(unhooked.file, join(bin, "claude.exe"), "the ordinary direct launch");
    assert.equal(unhooked.commandLine, undefined);

    // A prepared hook without the managed MCP option is declined deterministically.
    const noLane = await launcher("claude", {
      workspace, env, nativeHook: { bootstrap: hookBootstrap() }, claudeInboxCompatibility: true, claudeInboxRequiresNativeMcp: true,
    });
    assert.equal(noLane.nativeHook?.observation, "prepared");
    assert.deepEqual(noLane.claudeInboxCompatibility, { compatibility: "declined", reason: "native-mcp-not-prepared" });
    // Windows callbacks exist only beside the managed lane even without the lane scope.
    const hooksOnly = await launcher("claude", { workspace, env, nativeHook: { bootstrap: hookBootstrap() }, claudeInboxCompatibility: true });
    assert.deepEqual(hooksOnly.claudeInboxCompatibility, { compatibility: "declined", reason: "native-mcp-not-prepared" });

    const codex = await launcher("codex", { workspace, env, claudeInboxCompatibility: true });
    assert.deepEqual(codex.claudeInboxCompatibility, { compatibility: "declined", reason: "not-claude-backend" });
    const unrequested = await launcher("claude", { workspace, env, nativeHook: { bootstrap: hookBootstrap() }, nativeMcp: mcpOption() });
    assert.equal("claudeInboxCompatibility" in unrequested, false);
    assert.equal(trusted.length, 0, "no trust proof for an ineligible request");

    // A native PATH candidate whose trust cannot be proved never reaches the runner
    // or custody: it is declined and launches normally, owning its leases.
    const untrusted = await make(false)("claude", {
      workspace, env, nativeHook: { bootstrap: hookBootstrap() }, nativeMcp: mcpOption(),
      claudeInboxCompatibility: true, claudeInboxRequiresNativeMcp: true,
    });
    assert.deepEqual(untrusted.claudeInboxCompatibility, { compatibility: "declined", reason: "version-unavailable" });
    assert.equal(untrusted.file, join(bin, "claude.exe"));
    assert.deepEqual(trusted, [join(bin, "claude.exe")]);
    assert.equal(calls.length, 0, "no probe ran");
    assert.equal(factoryCalls, 0, "no runner was built");
    assert.deepEqual(cleanups, { hook: 0, mcp: 0 }, "a clean decline leaves every lease with the caller");

    const options = (extra: Partial<NativeCliLauncherOptions>) => () => createNativeCliLauncher(normalizeConfig({ enabled: true, externalAgents: {} }), extra);
    assert.throws(options({ windowsClaudeVersionProbe: "probe" as unknown as WindowsClaudeVersionProbe }), /Windows Claude version probe launcher option must be a function/);
    assert.throws(options({ windowsClaudeVersionRunner: {} as unknown as () => WindowsExactImageVersionRunner }), /Windows Claude version runner launcher option must be a function/);
    assert.throws(options({ windowsClaudeTargetTrust: 1 as unknown as () => boolean }), /Windows Claude target trust launcher option must be a function/);
    assert.throws(options({ nativeHookPreparation: {} as never }), /native hook preparation launcher option must be a function/);
    assert.throws(options({ nativeMcpPreparation: {} as never }), /native MCP preparation launcher option must be a function/);
  });
});
