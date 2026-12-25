import assert from "node:assert/strict";
import childProcess = require("node:child_process");
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import { CLAUDE_INBOX_MIN_CLI_VERSION } from "../src/session-host/native-claude-inbox-delivery";
import {
  CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
  CLAUDE_VERSION_PROBE_TIMEOUT_MS,
  probeClaudeInboxCompatibility,
  type NativeClaudeInboxCompatibilityOutcome,
  type NativeVersionCommandOptions,
  type NativeVersionCommandResult,
  type NativeVersionCommandRunner,
} from "../src/session-host/native-claude-version-probe";
import {
  createNativeCliLauncher,
  type NativeCliLauncherOptions,
} from "../src/session-host/native-cli-launch";
import { NATIVE_HOOK_BOOTSTRAP_ENV, type NativeHookBootstrap } from "../src/session-host/native-hook-protocol";
import { type NativeHookLaunchOutcome } from "../src/session-host/native-hook-launch-prep";
import {
  prepareNativeMcpLaunch,
  type NativeMcpLaunchOutcome,
  type NativeMcpLaunchPreparationInput,
} from "../src/session-host/native-mcp-launch-prep";
import type { NativeMcpBootstrap } from "../src/session-host/native-mcp-protocol";
import { NATIVE_MCP_SERVER_NAME_PREFIX } from "../src/session-host/native-mcp-server-name";
import {
  probeDarwinClaudeInboxCompatibility,
  type DarwinClaudeVersionOutcome,
  type DarwinClaudeVersionProbe,
  type DarwinClaudeVersionProbeRequest,
  type DarwinClaudeVersionRefusal,
} from "../src/session-host/native-darwin-claude-version-probe";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

/**
 * #682: explicitly requested Claude inbox compatibility evidence.
 *
 * Launcher cases inject a synthetic version runner, so no Claude process ever
 * runs and no provider prompt, configuration, or credential is touched. The
 * real bounded runner is exercised only against tiny `/bin/sh` fixtures under
 * the system temporary directory (Linux-only), never a provider CLI. Every
 * fixture and staged hook artifact is removed in `finally`.
 */

const SUPPORTED = CLAUDE_INBOX_MIN_CLI_VERSION;
const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

function bootstrapFor(backend: "claude" | "codex"): NativeHookBootstrap {
  return {
    version: 1,
    socketPath: "/tmp/prg-synthetic-status-broker.sock",
    generation: "22222222-2222-4222-8222-222222222222",
    instanceId: "11111111-1111-4111-8111-111111111111",
    backend,
    token: TOKEN,
  };
}

async function fixture(run: (root: string, bin: string, workspace: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-claude-version-probe-")));
  const bin = join(root, "bin");
  const workspace = join(root, "workspace");
  await mkdir(bin, { recursive: true });
  await mkdir(workspace, { recursive: true });
  try { await run(root, bin, workspace); }
  finally { await rm(root, { recursive: true, force: true }); }
}

async function script(path: string, body: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

/** A never-invoked executable: resolution only inspects filesystem evidence. */
const fakeExecutable = (path: string): Promise<void> => script(path, "echo never invoked; exit 3");

function configWith(externalAgents: Record<string, unknown>): ReviewGateConfig {
  return normalizeConfig({ enabled: true, externalAgents });
}

/**
 * The configured wrapper command for the ineligible-target controls. The
 * simulated POSIX launch platforms refuse a Windows host's backslash path
 * spelling, so on a Windows host the wrapper carries the bare name `claude`,
 * which the launch environment's isolated PATH bin still resolves to that
 * very same file.
 */
const wrapperCommand = (bin: string): string => process.platform === "win32" ? "claude" : join(bin, "claude");

interface RecordedCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly options: NativeVersionCommandOptions;
}

/** A synthetic runner that records every call and answers with a fixed result. */
function syntheticRunner(answer: NativeVersionCommandResult | (() => Promise<NativeVersionCommandResult>)): {
  runner: NativeVersionCommandRunner;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const runner: NativeVersionCommandRunner = async (file, args, options) => {
    calls.push({ file, args: [...args], options: { ...options, env: { ...options.env } } });
    return typeof answer === "function" ? answer() : answer;
  };
  return { runner, calls };
}

/** Synthetic runner answers: stdout here is test INPUT only. */
const completed = (stdout: string): NativeVersionCommandResult => ({ kind: "completed", stdout });

async function releaseHook(outcome: NativeHookLaunchOutcome | undefined): Promise<void> {
  if (outcome?.observation === "prepared") await outcome.lease.cleanup();
}

function declined(outcome: NativeClaudeInboxCompatibilityOutcome | undefined): string {
  assert.equal(outcome?.compatibility, "declined", `expected a declined outcome, got ${JSON.stringify(outcome)}`);
  if (outcome?.compatibility !== "declined") throw new Error("unreachable");
  return outcome.reason;
}

function launcherFor(runner: NativeVersionCommandRunner, extra: NativeCliLauncherOptions = {}, config = configWith({})) {
  return createNativeCliLauncher(config, { platform: "linux", claudeVersionCommandRunner: runner, ...extra });
}

test("an ordinary or false request runs no probe and composes the exact unrequested descriptor", async () => {
  await fixture(async (_root, bin, workspace) => {
    await fakeExecutable(join(bin, "claude"));
    const { runner, calls } = syntheticRunner(completed(`${SUPPORTED} (Claude Code)\n`));
    const launcher = launcherFor(runner);
    const plain = await launcher("claude", { workspace, env: { PATH: bin } });
    const off = await launcher("claude", { workspace, env: { PATH: bin }, claudeInboxCompatibility: false });
    assert.equal("claudeInboxCompatibility" in plain, false);
    assert.equal("claudeInboxCompatibility" in off, false);
    assert.deepEqual(off, plain);

    // An armed hook alone never implies a probe either.
    const hooked = await launcher("claude", { workspace, env: { PATH: bin }, nativeHook: { bootstrap: bootstrapFor("claude") } });
    try {
      assert.equal(hooked.nativeHook?.observation, "prepared");
      assert.equal("claudeInboxCompatibility" in hooked, false);
    } finally {
      await releaseHook(hooked.nativeHook);
    }
    assert.equal(calls.length, 0, "no request, no probe");
  });
});

test("a prepared Linux default Claude launch probes its exact canonical file once and verifies the supported version", async () => {
  await fixture(async (_root, bin, workspace) => {
    await fakeExecutable(join(bin, "claude"));
    const { runner, calls } = syntheticRunner(completed(`${SUPPORTED} (Claude Code)\n`));
    const launcher = launcherFor(runner);
    const env = { PATH: bin, HOME: "/operator/home" };
    const baseline = await launcher("claude", { workspace, env, nativeHook: { bootstrap: bootstrapFor("claude") } });
    try {
      const requested = await launcher("claude", {
        workspace, env, nativeHook: { bootstrap: bootstrapFor("claude") }, claudeInboxCompatibility: true,
      });
      try {
        assert.deepEqual(requested.claudeInboxCompatibility, { compatibility: "verified", version: SUPPORTED });
        assert.ok(Object.isFrozen(requested.claudeInboxCompatibility));

        assert.equal(calls.length, 1);
        const [call] = calls;
        assert.equal(call!.file, requested.file, "the probe runs the descriptor's own canonical file");
        assert.equal(call!.file, await realpath(join(bin, "claude")));
        assert.deepEqual(call!.args, ["--version"]);
        assert.equal(call!.options.cwd, requested.cwd);
        assert.equal(call!.options.timeoutMs, CLAUDE_VERSION_PROBE_TIMEOUT_MS);
        assert.equal(call!.options.maxOutputBytes, CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES);
        // No hook bootstrap marker or token reaches the probe in any form.
        assert.equal(Object.keys(call!.options.env).some((name) => /NATIVE_HOOK_BOOTSTRAP/iu.test(name)), false);
        assert.equal(Object.values(call!.options.env).some((value) => typeof value === "string" && value.includes(TOKEN)), false);
        assert.equal(call!.options.env.HOME, "/operator/home");

        // The launch itself is unchanged: same env (fresh marker included), same
        // argv shape (only the per-launch artifact path differs), same file/cwd.
        assert.equal(requested.file, baseline.file);
        assert.equal(requested.cwd, baseline.cwd);
        assert.deepEqual(requested.env, baseline.env);
        assert.ok(requested.env[NATIVE_HOOK_BOOTSTRAP_ENV]?.includes(TOKEN), "the child still receives its own marker");
        assert.equal(requested.nativeHook?.observation, "prepared");
        if (requested.nativeHook?.observation === "prepared") {
          assert.deepEqual(requested.args, [...requested.nativeHook.args]);
        }
        assert.equal(requested.args.length, baseline.args.length);
      } finally {
        await releaseHook(requested.nativeHook);
      }
    } finally {
      await releaseHook(baseline.nativeHook);
    }
  });
});

test("ineligible requests are declined without running anything", async () => {
  await fixture(async (_root, bin, workspace) => {
    await fakeExecutable(join(bin, "claude"));
    await fakeExecutable(join(bin, "codex"));
    const { runner, calls } = syntheticRunner(completed(`${SUPPORTED} (Claude Code)\n`));
    const config = configWith({ wrapper: { adapter: "claude-cli", command: wrapperCommand(bin), review: {} } });

    // Codex never probes.
    const codex = await launcherFor(runner, {}, config)("codex", { workspace, env: { PATH: bin }, claudeInboxCompatibility: true });
    assert.equal(declined(codex.claudeInboxCompatibility), "not-claude-backend");

    // macOS never reaches the Linux runner (#682): its eligible launches use
    // only the Darwin probe, covered below.

    // A configured command/wrapper target never probes, even for the very same file.
    const external = await launcherFor(runner, {}, config)("claude", {
      workspace, env: { PATH: bin }, targetId: "external:wrapper", nativeHook: { bootstrap: bootstrapFor("claude") }, claudeInboxCompatibility: true,
    });
    try {
      assert.equal(declined(external.claudeInboxCompatibility), "not-default-target");
    } finally {
      await releaseHook(external.nativeHook);
    }

    // No prepared status hook, no probe.
    const unhooked = await launcherFor(runner)("claude", { workspace, env: { PATH: bin }, claudeInboxCompatibility: true });
    assert.equal(declined(unhooked.claudeInboxCompatibility), "status-hook-not-prepared");
    const plain = await launcherFor(runner)("claude", { workspace, env: { PATH: bin } });
    const { claudeInboxCompatibility: _ignored, ...rest } = unhooked;
    assert.deepEqual(rest, plain, "a declined request changes nothing else");

    assert.equal(calls.length, 0);
  });
});

const MCP_SERVER_NAME = `${NATIVE_MCP_SERVER_NAME_PREFIX}${"0123456789abcdef".repeat(2)}`;
function mcpOptionFor(backend: "claude" | "codex") {
  return {
    bootstrap: {
      version: 1,
      type: "native_mcp_bootstrap",
      socketPath: "/tmp/prg-synthetic-status-broker.sock",
      generation: "33333333-3333-4333-8333-333333333333",
      instanceId: "11111111-1111-4111-8111-111111111111",
      backend,
      token: "b".repeat(64),
    } as NativeMcpBootstrap,
    serverName: MCP_SERVER_NAME,
  };
}

async function releaseMcp(outcome: NativeMcpLaunchOutcome | undefined): Promise<void> {
  if (outcome?.mcp === "prepared") await outcome.lease.cleanup();
}

test("a lane-scoped request probes only beside a prepared native MCP option; the standalone request is unchanged", async () => {
  await fixture(async (root, bin, workspace) => {
    await fakeExecutable(join(bin, "claude"));
    const { runner, calls } = syntheticRunner(completed(`${SUPPORTED} (Claude Code)\n`));
    // Only on a Windows host do the genuine relay preparations go through
    // the existing preparation seam with `platform: "win32"` (the precedent
    // in the prepared macOS case later in this file): a simulated Linux
    // preparation would run the POSIX protection walk on this host, which
    // needs private mode bits and a numeric uid a Windows host does not
    // have, so no relay in this test could ever prepare there. The seam
    // hands every preparation here to the genuine production
    // `prepareNativeMcpLaunch` on this host's own `win32` platform, where
    // the real trusted DACL policy stages the prepared launch under this
    // host's own default artifact parent; only the one intentionally
    // rejected request below additionally supplies its invalid tab-bearing
    // artifact-parent INPUT. A POSIX host passes nothing and stages exactly
    // as before; the simulated launch, its real hooks, the probe, and every
    // count and cleanup assertion are unchanged.
    let rejectedArtifactParent: string | undefined;
    const windowsRelayStaging = process.platform === "win32"
      ? {
        nativeMcpPreparation: (request: NativeMcpLaunchPreparationInput) => prepareNativeMcpLaunch({
          ...request,
          platform: "win32",
          ...(rejectedArtifactParent === undefined ? {} : { artifactParent: rejectedArtifactParent }),
        }),
      }
      : {};
    const launcher = launcherFor(runner, windowsRelayStaging);
    const base = { workspace, env: { PATH: bin }, claudeInboxCompatibility: true } as const;

    // Hooks prepared, no MCP option at all: declined without probing.
    const noMcp = await launcher("claude", { ...base, nativeHook: { bootstrap: bootstrapFor("claude") }, claudeInboxRequiresNativeMcp: true });
    try {
      assert.equal(noMcp.nativeHook?.observation, "prepared");
      assert.equal(declined(noMcp.claudeInboxCompatibility), "native-mcp-not-prepared");
    } finally {
      await releaseHook(noMcp.nativeHook);
    }
    assert.equal(calls.length, 0);

    // Hooks prepared, MCP requested but its preparation unavailable (an
    // artifact parent the relay refuses: a control character in its path):
    // declined without probing. On POSIX the refused parent is a real
    // fixture directory handed to the preparation through TMPDIR, so the
    // POSIX artifact-parent rule refuses a directory that actually exists.
    // A Windows file name cannot carry a control character, so there the
    // very same tab-bearing spelling is supplied, through the seam above,
    // to the real win32 preparation as an explicit `artifactParent` INPUT
    // for this one launch. Inspecting that preparation's validation: the
    // Windows artifact-parent rule tests the control-character range
    // [\u0000-\u001f\u007f] BEFORE it canonicalizes or stats anything, so the
    // refusal on this host is the control-character rule itself, never a
    // mere absence, and the exact production reason is asserted below.
    const unprotected = join(root, "open\ttmp");
    const original = process.env.TMPDIR;
    if (process.platform === "win32") rejectedArtifactParent = unprotected;
    else {
      await mkdir(unprotected, { mode: 0o700 });
      process.env.TMPDIR = unprotected;
    }
    let unavailable: Awaited<ReturnType<typeof launcher>> | undefined;
    try {
      unavailable = await launcher("claude", {
        ...base, nativeHook: { bootstrap: bootstrapFor("claude") }, nativeMcp: mcpOptionFor("claude"), claudeInboxRequiresNativeMcp: true,
      });
    } finally {
      rejectedArtifactParent = undefined;
      if (original === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = original;
    }
    try {
      assert.equal(unavailable.nativeHook?.observation, "prepared", "the hooks themselves were prepared");
      assert.equal(unavailable.nativeMcp?.mcp, "unavailable", JSON.stringify(unavailable.nativeMcp));
      if (unavailable.nativeMcp?.mcp !== "unavailable") throw new Error("unreachable");
      assert.equal(unavailable.nativeMcp.reason, "artifact-path-unprotected", "the refusal is the relay's artifact-parent rule");
      assert.equal(declined(unavailable.claudeInboxCompatibility), "native-mcp-not-prepared");
    } finally {
      await releaseHook(unavailable.nativeHook);
      await releaseMcp(unavailable.nativeMcp);
    }
    assert.equal(calls.length, 0, "no MCP relay, no probe");

    // A prepared MCP option: the scoped request probes exactly as the standalone one.
    const prepared = await launcher("claude", {
      ...base, nativeHook: { bootstrap: bootstrapFor("claude") }, nativeMcp: mcpOptionFor("claude"), claudeInboxRequiresNativeMcp: true,
    });
    try {
      assert.equal(prepared.nativeMcp?.mcp, "prepared", JSON.stringify(prepared.nativeMcp));
      assert.deepEqual(prepared.claudeInboxCompatibility, { compatibility: "verified", version: SUPPORTED });
    } finally {
      await releaseHook(prepared.nativeHook);
      await releaseMcp(prepared.nativeMcp);
    }
    assert.equal(calls.length, 1);

    // The standalone request (no scope) still probes without any MCP option.
    const standalone = await launcher("claude", { ...base, nativeHook: { bootstrap: bootstrapFor("claude") } });
    try {
      assert.deepEqual(standalone.claudeInboxCompatibility, { compatibility: "verified", version: SUPPORTED });
    } finally {
      await releaseHook(standalone.nativeHook);
    }
    assert.equal(calls.length, 2);

    // A malformed scope is refused before any work.
    await assert.rejects(launcher("claude", { ...base, claudeInboxRequiresNativeMcp: "yes" as unknown as boolean }),
      /native MCP scope must be a boolean/);
    assert.equal(calls.length, 2);
  });
});

test("unsupported, unrecognized, and failed probes decline compatibility without failing the launch", async () => {
  const cases: Array<{ label: string; answer: NativeVersionCommandResult | (() => Promise<NativeVersionCommandResult>); reason: string }> = [
    { label: "older version", answer: completed("2.1.329 (Claude Code)\n"), reason: "version-unsupported" },
    { label: "older minor", answer: completed("2.0.999 (Claude Code)\n"), reason: "version-unsupported" },
    { label: "older major", answer: completed("1.99.999 (Claude Code)\n"), reason: "version-unsupported" },
    { label: "leading zero", answer: completed("2.1.0331 (Claude Code)\n"), reason: "version-unrecognized" },
    { label: "build tag", answer: completed(`${SUPPORTED}+build (Claude Code)\n`), reason: "version-unrecognized" },
    { label: "v prefix", answer: completed(`v${SUPPORTED} (Claude Code)\n`), reason: "version-unrecognized" },
    { label: "two components", answer: completed("2.1 (Claude Code)\n"), reason: "version-unrecognized" },
    { label: "bare triple", answer: completed(`${SUPPORTED}\n`), reason: "version-unrecognized" },
    { label: "prerelease", answer: completed(`${SUPPORTED}-beta (Claude Code)\n`), reason: "version-unrecognized" },
    { label: "noise before", answer: completed(`node 24.1.0\n${SUPPORTED} (Claude Code)\n`), reason: "version-unrecognized" },
    { label: "empty", answer: completed(""), reason: "version-unrecognized" },
    { label: "abnormal exit", answer: { kind: "abnormal-exit" }, reason: "version-unavailable" },
    { label: "timeout", answer: { kind: "timeout" }, reason: "version-unavailable" },
    { label: "oversized", answer: { kind: "oversized" }, reason: "version-unavailable" },
    { label: "spawn failure", answer: { kind: "failed" }, reason: "version-unavailable" },
    { label: "runner rejects", answer: () => Promise.reject(new Error(`leaked ${TOKEN}`)), reason: "version-unavailable" },
  ];
  await fixture(async (_root, bin, workspace) => {
    await fakeExecutable(join(bin, "claude"));
    for (const { label, answer, reason } of cases) {
      const { runner, calls } = syntheticRunner(answer);
      const descriptor = await launcherFor(runner)("claude", {
        workspace, env: { PATH: bin }, nativeHook: { bootstrap: bootstrapFor("claude") }, claudeInboxCompatibility: true,
      });
      try {
        assert.equal(calls.length, 1, label);
        assert.equal(declined(descriptor.claudeInboxCompatibility), reason, label);
        assert.deepEqual(Object.keys(descriptor.claudeInboxCompatibility!).sort(), ["compatibility", "reason"], `${label}: no output is carried`);
        assert.equal(descriptor.nativeHook?.observation, "prepared", `${label}: the launch still succeeds`);
      } finally {
        await releaseHook(descriptor.nativeHook);
      }
    }
  });
});

test("malformed requests and runner options are refused before any work", async () => {
  await fixture(async (_root, bin, workspace) => {
    await fakeExecutable(join(bin, "claude"));
    const { runner, calls } = syntheticRunner(completed(`${SUPPORTED} (Claude Code)\n`));
    await assert.rejects(
      launcherFor(runner)("claude", { workspace, env: { PATH: bin }, claudeInboxCompatibility: "yes" as unknown as boolean }),
      /Claude inbox compatibility request must be a boolean or absent/u,
    );
    assert.throws(
      () => createNativeCliLauncher(configWith({}), { claudeVersionCommandRunner: "probe" as unknown as NativeVersionCommandRunner }),
      /Claude version command runner launcher option must be a function or absent/u,
    );
    assert.equal(calls.length, 0);
  });
});

const linuxOnly = {
  skip: process.platform !== "linux"
    ? "the real bounded runner is exercised on Linux only"
    : !existsSync("/usr/bin/python3")
      ? "the optional fixed-path direct-exec helper is unavailable"
      : false,
};

/** True once `pid` no longer exists or is only an unreaped zombie. */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return true;
  }
}

async function waitUntilGone(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    if (processGone(pid)) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  return processGone(pid);
}

async function helperPid(pidFile: string): Promise<number> {
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(Number.isInteger(pid) && pid > 1, "the fixture recorded its helper pid");
  return pid;
}

test("the real bounded probe passes only --version without a shell and classifies every exit", linuxOnly, async () => {
  await fixture(async (root, bin) => {
    const probe = (file: string) => probeClaudeInboxCompatibility({ file, env: { PATH: "/usr/bin:/bin" }, cwd: root });

    // Verified only when argv is exactly `--version`; stderr noise is ignored.
    const exact = join(bin, "exact");
    await script(exact, [
      `if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then echo "${SUPPORTED} (Claude Code)"; echo diagnostic >&2; exit 0; fi`,
      "exit 9",
    ].join("\n"));
    assert.deepEqual(await probe(exact), { compatibility: "verified", version: SUPPORTED });

    // Executable text WITHOUT a shebang would print the supported version if a
    // shell interpreted it (glibc execvp's ENOEXEC retry); the direct execve
    // probe never lets a shell run it, so it must decline.
    const noShebang = join(bin, "no-shebang");
    await writeFile(noShebang, `echo "${SUPPORTED} (Claude Code)"\n`);
    await chmod(noShebang, 0o755);
    assert.deepEqual(await probe(noShebang), { compatibility: "declined", reason: "version-unavailable" });

    // A non-executable file is never run either.
    const notExecutable = join(bin, "not-executable");
    await writeFile(notExecutable, `#!/bin/sh\necho "${SUPPORTED} (Claude Code)"\n`);
    await chmod(notExecutable, 0o644);
    assert.deepEqual(await probe(notExecutable), { compatibility: "declined", reason: "version-unavailable" });

    // The probe environment reaches the target exactly (via the private stdin payload).
    const envCheck = join(bin, "env-check");
    await script(envCheck, `if [ "\${PRG_PROBE_FIXTURE:-}" = "exact value" ]; then echo "${SUPPORTED} (Claude Code)"; exit 0; fi; exit 8`);
    assert.deepEqual(
      await probeClaudeInboxCompatibility({ file: envCheck, env: { PATH: "/usr/bin:/bin", PRG_PROBE_FIXTURE: "exact value" }, cwd: root }),
      { compatibility: "verified", version: SUPPORTED },
    );
    assert.deepEqual(await probe(envCheck), { compatibility: "declined", reason: "version-unavailable" });

    // A valid-looking answer with a nonzero status is never evidence.
    const failing = join(bin, "failing");
    await script(failing, `echo "${SUPPORTED} (Claude Code)"; exit 7`);
    assert.deepEqual(await probe(failing), { compatibility: "declined", reason: "version-unavailable" });

    const noisy = join(bin, "noisy");
    await script(noisy, `echo "launcher banner"; echo "${SUPPORTED} (Claude Code)"`);
    assert.deepEqual(await probe(noisy), { compatibility: "declined", reason: "version-unrecognized" });

    assert.deepEqual(await probe(join(bin, "missing")), { compatibility: "declined", reason: "version-unavailable" });
  });
});

test("exec failures decline through a normal helper exit, never an abort", linuxOnly, async (t) => {
  const tracedSpawn = t.mock.method(childProcess, "spawn");
  await fixture(async (root, bin) => {
    // A shebang naming a missing interpreter passes any header check, then
    // execve fails with ENOENT; the helper must exit normally (no SIGABRT, so
    // no core dump can hold the payload it read).
    const broken = join(bin, "broken-interpreter");
    await writeFile(broken, `#!${join(bin, "missing")}\necho "${SUPPORTED} (Claude Code)"\n`);
    await chmod(broken, 0o755);
    const noShebang = join(bin, "no-shebang");
    await writeFile(noShebang, `echo "${SUPPORTED} (Claude Code)"\n`);
    await chmod(noShebang, 0o755);
    for (const file of [broken, noShebang, join(bin, "absent")]) {
      assert.deepEqual(
        await probeClaudeInboxCompatibility({ file, env: { PRG_SECRET_LIKE: "never in argv" }, cwd: root }),
        { compatibility: "declined", reason: "version-unavailable" },
      );
    }
  });
  assert.equal(tracedSpawn.mock.calls.length, 3);
  for (const call of tracedSpawn.mock.calls) {
    const [command, argv, spawnOptions] = call.arguments as unknown as [string, string[], childProcess.SpawnOptions];
    assert.equal(command, "/usr/bin/python3", "the helper is a fixed path, never a PATH search");
    assert.equal(argv.some((arg) => arg.includes("never in argv")), false, "the probe env never reaches the helper argv");
    assert.deepEqual(spawnOptions.env, {}, "the helper starts with an empty environment");
    const child = call.result as childProcess.ChildProcess;
    assert.equal(child.signalCode, null, "no abort or other signal");
    assert.equal(child.exitCode, 126);
  }
});

/** A synthetic child for the mocked spawn: no process, helper, or provider ever runs. */
function syntheticChild() {
  const { EventEmitter } = require("node:events") as typeof import("node:events");
  const { PassThrough } = require("node:stream") as typeof import("node:stream");
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kills: 0,
    kill(): boolean { child.kills += 1; return true; },
    unref(): void { /* nothing to release */ },
  });
  return child;
}

const nextTurn = (): Promise<void> => new Promise((resolveTurn) => setImmediate(resolveTurn));

test("a stdout/stderr read error or a clean close past the monotonic deadline is never evidence", { skip: process.platform !== "linux" ? "the bounded runner is Linux-only" : false }, async (t) => {
  const answer = Buffer.from(`${SUPPORTED} (Claude Code)\n`);
  const children: Array<ReturnType<typeof syntheticChild>> = [];
  t.mock.method(childProcess, "spawn", () => {
    const child = syntheticChild();
    children.push(child);
    return child;
  });
  const now = t.mock.method(performance, "now");
  let clock = 1_000;
  now.mock.mockImplementation(() => clock);
  const probe = () => probeClaudeInboxCompatibility({ file: "/synthetic/claude", env: {}, cwd: "/" });

  // Control: a clean close inside the deadline verifies, so the harness is live.
  const control = probe();
  const controlChild = children.at(-1)!;
  controlChild.stdout.write(answer);
  await nextTurn();
  clock += CLAUDE_VERSION_PROBE_TIMEOUT_MS - 1;
  controlChild.emit("close", 0, null);
  assert.deepEqual(await control, { compatibility: "verified", version: SUPPORTED });

  // A clean-looking close observed after the deadline, before the timer fired.
  const late = probe();
  const lateChild = children.at(-1)!;
  lateChild.stdout.write(answer);
  await nextTurn();
  clock += CLAUDE_VERSION_PROBE_TIMEOUT_MS;
  lateChild.emit("close", 0, null);
  assert.deepEqual(await late, { compatibility: "declined", reason: "version-unavailable" });

  // A read error on either stream before settlement fails the probe and kills the child.
  for (const stream of ["stdout", "stderr"] as const) {
    const errored = probe();
    const erroredChild = children.at(-1)!;
    erroredChild.stdout.write(answer);
    await nextTurn();
    erroredChild[stream].emit("error", new Error("synthetic read failure"));
    erroredChild.emit("close", 0, null);
    assert.deepEqual(await errored, { compatibility: "declined", reason: "version-unavailable" }, stream);
    assert.equal(erroredChild.kills, 1, `${stream}: the child is killed`);
  }
});

test("an oversized probe stops its whole process group, including a helper it started", linuxOnly, async () => {
  await fixture(async (root, bin) => {
    const pidFile = join(root, "helper.pid");
    const chatty = join(bin, "chatty");
    // The helper is NOT the direct child: it is a background sibling left in the group.
    await script(chatty, `sleep 30 & echo $! > '${pidFile}'; exec yes`);
    const outcome = await probeClaudeInboxCompatibility({ file: chatty, env: { PATH: "/usr/bin:/bin" }, cwd: root });
    assert.deepEqual(outcome, { compatibility: "declined", reason: "version-unavailable" });
    const pid = await helperPid(pidFile);
    try {
      assert.ok(await waitUntilGone(pid, 3_000), "the helper does not outlive the decline");
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }

    // stderr counts against the same cap.
    const chattyErr = join(bin, "chatty-stderr");
    await script(chattyErr, "exec yes >&2");
    assert.deepEqual(
      await probeClaudeInboxCompatibility({ file: chattyErr, env: { PATH: "/usr/bin:/bin" }, cwd: root }),
      { compatibility: "declined", reason: "version-unavailable" },
    );
  });
});

test("a timed-out probe settles at its bound and stops the helper the direct child waits on", linuxOnly, async () => {
  await fixture(async (root, bin) => {
    const pidFile = join(root, "helper.pid");
    const waiter = join(bin, "waiter");
    // No `exec`: the shell stays the direct child and waits on its helper.
    await script(waiter, `sleep 30 & echo $! > '${pidFile}'; wait`);
    const started = Date.now();
    const outcome = await probeClaudeInboxCompatibility({ file: waiter, env: { PATH: "/usr/bin:/bin" }, cwd: root });
    const elapsed = Date.now() - started;
    assert.deepEqual(outcome, { compatibility: "declined", reason: "version-unavailable" });
    assert.ok(elapsed >= CLAUDE_VERSION_PROBE_TIMEOUT_MS - 100, "it waited for the bound");
    assert.ok(elapsed < CLAUDE_VERSION_PROBE_TIMEOUT_MS + 2_000, "and settled promptly after it");
    const pid = await helperPid(pidFile);
    try {
      assert.ok(await waitUntilGone(pid, 3_000), "the waited-on helper is stopped with the group");
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });
});

test("an end-to-end prepared launch with the real runner verifies only from the exact file, never the marker", linuxOnly, async () => {
  await fixture(async (_root, bin, workspace) => {
    // The fixture answers like the supported CLI unless it can see a hook marker.
    await script(join(bin, "claude"), [
      `if [ -n "\${${NATIVE_HOOK_BOOTSTRAP_ENV}:-}" ]; then echo leaked; exit 0; fi`,
      `if [ "$1" = "--version" ] && [ "$#" -eq 1 ]; then echo "${SUPPORTED} (Claude Code)"; exit 0; fi`,
      "exit 9",
    ].join("\n"));
    const launcher = createNativeCliLauncher(configWith({}), { platform: "linux" });
    const descriptor = await launcher("claude", {
      workspace, env: { PATH: bin }, nativeHook: { bootstrap: bootstrapFor("claude") }, claudeInboxCompatibility: true,
    });
    try {
      assert.deepEqual(descriptor.claudeInboxCompatibility, { compatibility: "verified", version: SUPPORTED });
    } finally {
      await releaseHook(descriptor.nativeHook);
    }

    // The same probe against an unsupported answer declines.
    const other = join(bin, "other-claude");
    await script(other, `echo "0.0.1 (Claude Code)"`);
    assert.deepEqual(
      await probeClaudeInboxCompatibility({ file: other, env: { PATH: bin }, cwd: workspace }),
      { compatibility: "declined", reason: "version-unsupported" },
    );
  });
});

test("#682: the Claude probe verifies the 2.1.330 floor and newer stable versions exactly as observed", async () => {
  assert.equal(SUPPORTED, "2.1.330");
  for (const version of [SUPPORTED, "2.1.331", "2.1.1000", "2.2.0", "3.0.0"]) {
    const { runner, calls } = syntheticRunner(completed(`${version} (Claude Code)\n`));
    assert.deepEqual(
      await probeClaudeInboxCompatibility({ file: "/synthetic/claude", env: { PATH: "/x" }, cwd: "/w", runner }),
      { compatibility: "verified", version },
      version,
    );
    assert.deepEqual(calls[0]!.args, ["--version"]);
  }
});

/** A recording Darwin probe seam; it never spawns. */
function syntheticDarwinProbe(answer: DarwinClaudeVersionOutcome | (() => Promise<DarwinClaudeVersionOutcome>)): {
  probe: DarwinClaudeVersionProbe;
  calls: DarwinClaudeVersionProbeRequest[];
} {
  const calls: DarwinClaudeVersionProbeRequest[] = [];
  const probe: DarwinClaudeVersionProbe = async (request) => {
    calls.push({ ...request, env: { ...request.env } });
    return typeof answer === "function" ? answer() : answer;
  };
  return { probe, calls };
}

const DARWIN_VERSION = "2.1.331";
const darwinVerified = (version = DARWIN_VERSION): DarwinClaudeVersionOutcome => ({ evidence: "version", version });

/** The one versioned native file the macOS default layout links to. */
async function darwinVersionedFile(root: string): Promise<string> {
  const versions = join(root, "versions");
  await mkdir(versions, { recursive: true });
  const exact = join(versions, DARWIN_VERSION);
  await fakeExecutable(exact);
  return realpath(exact);
}

/** The macOS default Claude layout: `bin/claude` links to one versioned native file. */
async function darwinLayout(root: string, bin: string): Promise<string> {
  const exact = await darwinVersionedFile(root);
  await symlink(exact, join(bin, "claude"));
  return exact;
}

test("#682: a prepared macOS default Claude launch uses only the Darwin probe, on the exact resolved file and its own identity", async (t) => {
  await fixture(async (root, bin, workspace) => {
    // Linux keeps its runner and never touches the Darwin probe.
    const linuxKeepsItsRunner = async (runner: NativeVersionCommandRunner, probe: DarwinClaudeVersionProbe): Promise<void> => {
      await fakeExecutable(join(bin, "claude"));
      const linux = await launcherFor(runner, { darwinClaudeVersionProbe: probe })("claude", {
        workspace, env: { PATH: bin }, nativeHook: { bootstrap: bootstrapFor("claude") }, claudeInboxCompatibility: true,
      });
      try {
        assert.deepEqual(linux.claudeInboxCompatibility, { compatibility: "verified", version: SUPPORTED });
      } finally {
        await releaseHook(linux.nativeHook);
      }
    };
    // This control needs no link, so it runs before the capability check: a
    // host without the symlink privilege still proves it before skipping.
    const linuxOnly = syntheticRunner(completed(`${SUPPORTED} (Claude Code)\n`));
    const darwinUnused = syntheticDarwinProbe(darwinVerified());
    await linuxKeepsItsRunner(linuxOnly.runner, darwinUnused.probe);
    assert.equal(linuxOnly.calls.length, 1);
    assert.equal(darwinUnused.calls.length, 0, "a Linux launch never runs the Darwin probe");
    await rm(join(bin, "claude"));

    if (!canCreateTestSymlink(t, "file")) return;
    const exact = await darwinLayout(root, bin);
    const { runner, calls: linuxCalls } = syntheticRunner(completed(`${SUPPORTED} (Claude Code)\n`));
    const { probe, calls } = syntheticDarwinProbe(darwinVerified());
    // This launch stages real relay artifacts, and the platform handed to that
    // staging decides which protection proof runs: the POSIX walk a simulated
    // Darwin preparation selects needs private mode bits and a numeric uid a
    // Windows host does not have, so there it can only decline the lane
    // (`artifact-path-unprotected`), and no eligible launch below ever probes.
    // Only that one staging call goes to the genuine production preparation on
    // this host's own `win32` platform, through the existing seam: the real
    // trusted DACL policy, this host's own default artifact parent, and the real
    // entry points, with no substituted policy and no weakened or simulated ACL.
    // The launch keeps simulating Darwin, so the Darwin probe it selects, the
    // exact linked file, the bootstrap marker, and every identity, environment,
    // and cleanup assertion below are unchanged. A POSIX host passes nothing and
    // stages exactly as before.
    const windowsRelayStaging = process.platform === "win32"
      ? { nativeMcpPreparation: (request: NativeMcpLaunchPreparationInput) => prepareNativeMcpLaunch({ ...request, platform: "win32" }) }
      : {};
    const launcher = launcherFor(runner, { platform: "darwin", darwinClaudeVersionProbe: probe, ...windowsRelayStaging });
    const env = { PATH: bin, HOME: "/Users/operator" };
    const baseline = await launcher("claude", { workspace, env, nativeHook: { bootstrap: bootstrapFor("claude") } });
    try {
      const requested = await launcher("claude", {
        workspace, env, nativeHook: { bootstrap: bootstrapFor("claude") }, nativeMcp: mcpOptionFor("claude"),
        claudeInboxCompatibility: true, claudeInboxRequiresNativeMcp: true,
      });
      try {
        assert.equal(requested.nativeMcp?.mcp, "prepared", JSON.stringify(requested.nativeMcp));
        assert.deepEqual(requested.claudeInboxCompatibility, { compatibility: "verified", version: DARWIN_VERSION });
        assert.ok(Object.isFrozen(requested.claudeInboxCompatibility));
        assert.equal(linuxCalls.length, 0, "never the Linux Python runner");
        assert.equal(calls.length, 1);
        const [call] = calls;
        assert.equal(call!.file, requested.file, "the descriptor's own spawned file");
        assert.equal(call!.file, exact, "the resolved versioned file, never the PATH link");
        const stats = lstatSync(exact, { bigint: true });
        assert.deepEqual(call!.identity, { dev: stats.dev, ino: stats.ino }, "identity of that exact file");
        assert.equal(call!.cwd, requested.cwd);
        assert.deepEqual(Object.keys(call!.deps ?? {}), ["timeoutMs"], "production seams; only the remaining whole-check bound");
        assert.ok(call!.deps!.timeoutMs! > 0 && call!.deps!.timeoutMs! <= CLAUDE_VERSION_PROBE_TIMEOUT_MS);
        assert.equal(Object.keys(call!.env).some((name) => /NATIVE_HOOK_BOOTSTRAP/iu.test(name)), false);
        assert.equal(Object.values(call!.env).some((value) => typeof value === "string" && value.includes(TOKEN)), false);
        assert.equal(call!.env.HOME, "/Users/operator");
        assert.ok(requested.env[NATIVE_HOOK_BOOTSTRAP_ENV]?.includes(TOKEN), "the child still receives its own marker");
        assert.equal(requested.file, baseline.file);
        assert.deepEqual(requested.env, baseline.env, "the launch itself is unchanged");
      } finally {
        await releaseHook(requested.nativeHook);
        await releaseMcp(requested.nativeMcp);
      }
    } finally {
      await releaseHook(baseline.nativeHook);
    }

    // The same Linux control after the macOS launch, over the shared recorders.
    await rm(join(bin, "claude"));
    await linuxKeepsItsRunner(runner, probe);
    assert.equal(linuxCalls.length, 1);
    assert.equal(calls.length, 1, "the Darwin probe ran only for the macOS launch");
  });
});

test("#682: ineligible macOS requests never run any probe", async () => {
  await fixture(async (root, bin, workspace) => {
    if (process.platform === "win32") {
      // This control proves only declines: no case asserts bin/claude's exact
      // link identity and no eligible macOS launch probes here, so the real
      // executable stands directly at bin/claude instead of the symlink an
      // unprivileged Windows account cannot create.
      await fakeExecutable(join(bin, "claude"));
    } else {
      await darwinLayout(root, bin);
    }
    const { runner, calls: linuxCalls } = syntheticRunner(completed(`${SUPPORTED} (Claude Code)\n`));
    const { probe, calls } = syntheticDarwinProbe(darwinVerified());
    const config = configWith({ wrapper: { adapter: "claude-cli", command: wrapperCommand(bin), review: {} } });
    const launcher = launcherFor(runner, { platform: "darwin", darwinClaudeVersionProbe: probe }, config);
    const hook = () => ({ nativeHook: { bootstrap: bootstrapFor("claude") } });

    const unhooked = await launcher("claude", { workspace, env: { PATH: bin }, claudeInboxCompatibility: true });
    assert.equal(declined(unhooked.claudeInboxCompatibility), "status-hook-not-prepared");
    const wrapper = await launcher("claude", { workspace, env: { PATH: bin }, targetId: "external:wrapper", ...hook(), claudeInboxCompatibility: true });
    try {
      assert.equal(declined(wrapper.claudeInboxCompatibility), "not-default-target");
    } finally {
      await releaseHook(wrapper.nativeHook);
    }
    const noLane = await launcher("claude", { workspace, env: { PATH: bin }, ...hook(), claudeInboxCompatibility: true, claudeInboxRequiresNativeMcp: true });
    try {
      assert.equal(declined(noLane.claudeInboxCompatibility), "native-mcp-not-prepared");
    } finally {
      await releaseHook(noLane.nativeHook);
    }
    // Unlike Linux, a standalone (hooks-only, not lane-scoped) macOS request is
    // declined too: macOS callbacks exist only beside a prepared managed MCP relay.
    const hooksOnly = await launcher("claude", { workspace, env: { PATH: bin }, ...hook(), claudeInboxCompatibility: true });
    try {
      assert.equal(hooksOnly.nativeHook?.observation, "prepared");
      assert.equal(declined(hooksOnly.claudeInboxCompatibility), "native-mcp-not-prepared");
    } finally {
      await releaseHook(hooksOnly.nativeHook);
    }
    await fakeExecutable(join(bin, "codex"));
    const codex = await launcher("codex", { workspace, env: { PATH: bin }, claudeInboxCompatibility: true });
    assert.equal(declined(codex.claudeInboxCompatibility), "not-claude-backend");
    const unrequested = await launcher("claude", { workspace, env: { PATH: bin }, ...hook() });
    try {
      assert.equal("claudeInboxCompatibility" in unrequested, false);
    } finally {
      await releaseHook(unrequested.nativeHook);
    }
    assert.equal(calls.length, 0);
    assert.equal(linuxCalls.length, 0);
    assert.throws(() => createNativeCliLauncher(configWith({}), { darwinClaudeVersionProbe: "probe" as unknown as DarwinClaudeVersionProbe }),
      /Darwin Claude version probe launcher option must be a function/);
  });
});

test("#682: Darwin probe outcomes map to fixed declines; only exact supported evidence verifies", async () => {
  await fixture(async (root, bin, workspace) => {
    // Every case here consumes the versioned file itself, so a Windows host
    // creates that same real file and passes its realpath directly, without
    // the unconsumed bin/claude symlink.
    const exact = process.platform === "win32" ? await darwinVersionedFile(root) : await darwinLayout(root, bin);
    const unavailable: DarwinClaudeVersionRefusal[] = [
      "unsupported-platform", "runtime-precondition-unproven", "invalid-request", "untrusted-path", "untrusted-target",
      "target-identity-mismatch", "non-native-executable", "target-changed", "spawn-failed", "timeout", "oversized",
      "abnormal-exit", "output-failed", "cleanup-unconfirmed",
    ];
    const cases: Array<[string, DarwinClaudeVersionOutcome | (() => Promise<DarwinClaudeVersionOutcome>), string]> = [
      ...unavailable.map((reason): [string, DarwinClaudeVersionOutcome, string] => [reason, { evidence: "refused", reason }, "version-unavailable"]),
      ["version-unrecognized", { evidence: "refused", reason: "version-unrecognized" }, "version-unrecognized"],
      ["version-unsupported", { evidence: "refused", reason: "version-unsupported" }, "version-unsupported"],
      ["older evidence is rechecked", darwinVerified("2.1.329"), "version-unsupported"],
      ["malformed evidence is rechecked", darwinVerified("2.01.331"), "version-unrecognized"],
      ["prerelease evidence is rechecked", darwinVerified("2.1.331-beta"), "version-unrecognized"],
      ["probe throws", async () => { throw new Error(TOKEN); }, "version-unavailable"],
      ["probe answers nonsense", async () => null as unknown as DarwinClaudeVersionOutcome, "version-unavailable"],
    ];
    for (const [label, answer, reason] of cases) {
      const { probe } = syntheticDarwinProbe(answer);
      const outcome = await probeDarwinClaudeInboxCompatibility({ file: exact, env: {}, cwd: workspace, probe });
      assert.equal(declined(outcome), reason, label);
      assert.equal(JSON.stringify(outcome).includes(TOKEN), false);
    }
    const newer = await probeDarwinClaudeInboxCompatibility({ file: exact, env: {}, cwd: workspace, probe: syntheticDarwinProbe(darwinVerified("2.2.0")).probe });
    assert.deepEqual(newer, { compatibility: "verified", version: "2.2.0" });

    // A stalled identity lookup is bounded by the whole-check deadline: it
    // declines, and its late answer never starts the probe.
    let answerLate!: (identity: { dev: bigint; ino: bigint }) => void;
    const stalledProbe = syntheticDarwinProbe(darwinVerified());
    const started = Date.now();
    const stalled = await probeDarwinClaudeInboxCompatibility({
      file: exact, env: {}, cwd: workspace, probe: stalledProbe.probe, timeoutMs: 100,
      identity: () => new Promise((resolve) => { answerLate = resolve; }),
    });
    assert.equal(declined(stalled), "version-unavailable");
    assert.ok(Date.now() - started < 2000, "settled at its bound");
    answerLate({ dev: 1n, ino: 2n });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(stalledProbe.calls.length, 0, "a late identity starts nothing");
    for (const timeoutMs of [0, -1, 1.5, CLAUDE_VERSION_PROBE_TIMEOUT_MS + 1]) {
      const outcome = await probeDarwinClaudeInboxCompatibility({ file: exact, env: {}, cwd: workspace, probe: stalledProbe.probe, timeoutMs });
      assert.equal(declined(outcome), "version-unavailable", `bound ${timeoutMs} is refused`);
    }
    assert.equal(stalledProbe.calls.length, 0);

    // No identity of the exact file, no probe.
    const { probe, calls } = syntheticDarwinProbe(darwinVerified());
    for (const identity of [async () => undefined, async () => { throw new Error("EACCES"); }, async () => ({ dev: 1n, ino: 0n })]) {
      const outcome = await probeDarwinClaudeInboxCompatibility({ file: exact, env: {}, cwd: workspace, probe, identity });
      assert.equal(declined(outcome), "version-unavailable");
    }
    const missing = await probeDarwinClaudeInboxCompatibility({ file: join(root, "absent"), env: {}, cwd: workspace, probe });
    assert.equal(declined(missing), "version-unavailable");
    const directory = await probeDarwinClaudeInboxCompatibility({ file: bin, env: {}, cwd: workspace, probe });
    assert.equal(declined(directory), "version-unavailable", "not a regular file");
    assert.equal(calls.length, 0);

    // The production probe declines this script fixture: off Darwin before
    // spawning anything, and on Darwin because it is no native Mach-O file.
    const production = await probeDarwinClaudeInboxCompatibility({ file: exact, env: {}, cwd: workspace });
    assert.equal(declined(production), "version-unavailable");
  });
});
