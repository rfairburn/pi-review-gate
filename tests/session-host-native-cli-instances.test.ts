import assert from "node:assert/strict";
import * as workspaceClone from "../src/session-host/workspace-clone";
import { createPrivateKey, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";

import {
  InstanceManager,
  isMissingWorkspaceRefusal,
  isNativeViewerNativeCliInputSource,
  MAX_NATIVE_CLI_TARGET_CHARS as MANAGER_MAX_NATIVE_CLI_TARGET_CHARS,
  type CreateInstanceOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type NativeCliLaunch,
  type NativeCliLaunchRequest,
  type NativeInstanceView,
  type NativeViewerInputRequest,
  type StatusRegistrar,
} from "../src/session-host/instances";
import {
  NODE_OPTIONS_RESTORE_ENV,
  SESSION_HOST_BOOTSTRAP_ENV,
  type NativeLaunchDescriptor,
} from "../src/session-host/launch";
import { SESSION_HOST_STARTUP_REQUEST_ENV, SESSION_HOST_TITLE_COLUMNS_ENV } from "../src/session-host/startup-request";
import {
  MAX_NATIVE_CLI_TARGET_CHARS,
  sessionBackendDisplayLabel,
  type NativeCliBackend,
} from "../src/session-host/session-backend";
import { createLocalOwningHostService, savedDeletionOwnedSessions, type OwningHostManager } from "../src/session-host/owning-host-service";
import { isWorkspaceDirectoryMissing } from "../src/session-host/profiles";
import { admitSavedSession, listSavedSessions, type SavedSessionAdmission } from "../src/session-host/saved-sessions";
import { plantDirectoryLinkSync } from "./helpers/directory-link";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";

/**
 * Focused component coverage for per-row native CLI hosting (issue 277 core
 * manager slice).
 *
 * EVIDENCE SCOPE: every child here is a synthetic PTY and every launch
 * descriptor comes from an injected test provider. Nothing in this file runs a
 * real Claude or Codex binary, reads or writes any provider's real
 * configuration, credentials, or conversations, or proves a real provider TUI's
 * rendering behavior. What it does prove is the manager contract: the injected
 * full interactive descriptor is spawned verbatim with no Pi registration,
 * bootstrap, preload, startup payload, title token, framing, or Pi setup; input,
 * resize, backpressure, stop, and settlement stay addressed to the one owned
 * handle; every provider field stays truthfully unknown; and the Pi launch path,
 * its framing fail-closed rule, and its unknown-Pi saved-session safety are
 * unchanged.
 */

const HOST_TOKEN_KEYS = [
  SESSION_HOST_BOOTSTRAP_ENV,
  SESSION_HOST_STARTUP_REQUEST_ENV,
  SESSION_HOST_TITLE_COLUMNS_ENV,
  NODE_OPTIONS_RESTORE_ENV,
] as const;

/** One synthetic owned child that records exactly what its owner did to it. */
class SpyPty implements InstancePty {
  static #nextPid = 710_000;
  readonly pid: number;
  cols: number;
  rows: number;
  readonly spawnDescriptor: InstanceSpawnDescriptor;
  readonly writes: (string | Buffer)[] = [];
  readonly killSignals: string[] = [];
  /** How many real arguments each kill() call carried, in call order. */
  readonly killArgumentCounts: number[] = [];
  readonly resizes: { cols: number; rows: number }[] = [];
  pauseCount = 0;
  resumeCount = 0;
  exited = false;
  /** Provider children in these fixtures settle on SIGTERM unless a case says otherwise. */
  exitsOnSignal: "SIGTERM" | "SIGKILL" | "none" = "SIGTERM";
  readonly #dataListeners: ((data: string) => void)[] = [];
  readonly #exitListeners: ((event: { exitCode: number; signal?: number }) => void)[] = [];
  readonly #errorListeners: ((error: Error) => void)[] = [];

  constructor(descriptor: InstanceSpawnDescriptor) {
    this.pid = SpyPty.#nextPid += 1;
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
    this.spawnDescriptor = descriptor;
  }

  onData(listener: (data: string) => void): { dispose(): void } {
    this.#dataListeners.push(listener);
    return { dispose: () => { const i = this.#dataListeners.indexOf(listener); if (i >= 0) this.#dataListeners.splice(i, 1); } };
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exitListeners.push(listener);
    return { dispose: () => { const i = this.#exitListeners.indexOf(listener); if (i >= 0) this.#exitListeners.splice(i, 1); } };
  }

  on(eventName: "error", listener: (error: Error) => void): void {
    assert.equal(eventName, "error");
    this.#errorListeners.push(listener);
  }

  removeListener(eventName: "error", listener: (error: Error) => void): void {
    assert.equal(eventName, "error");
    const i = this.#errorListeners.indexOf(listener);
    if (i >= 0) this.#errorListeners.splice(i, 1);
  }

  write(data: string | Buffer): void {
    this.writes.push(data);
  }

  resize(columns: number, rows: number): void {
    this.resizes.push({ cols: columns, rows });
    this.cols = columns;
    this.rows = rows;
  }

  kill(...args: [] | [signal?: string]): void {
    this.killArgumentCounts.push(args.length);
    const name = args[0] ?? "SIGHUP";
    this.killSignals.push(name);
    if (!this.exited && this.exitsOnSignal === name) this.emitExit(name === "SIGKILL" ? 9 : 15);
  }

  pause(): void { this.pauseCount += 1; }
  resume(): void { this.resumeCount += 1; }

  emitData(data: string): void { for (const listener of [...this.#dataListeners]) listener(data); }

  emitExit(exitCode: number, signal?: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener({ exitCode, signal });
  }
}

/** A registrar that records every request, so a native row's silence is provable. */
class RecordingRegistrar implements StatusRegistrar {
  readonly requests: { instanceId: string }[] = [];
  readonly releases: string[] = [];

  register(instanceId: string, _handlers: InstanceStatusHandlers): InstanceStatusRegistration {
    this.requests.push({ instanceId });
    return {
      bootstrap: {
        version: 1,
        socketPath: `/synthetic/${instanceId}.sock`,
        // The production registration token shape, so a Pi row's bootstrap keeps
        // the exact shape the real broker's registration allows.
        token: randomBytes(32).toString("hex"),
        instanceId,
        generation: randomUUID(),
      },
      release: () => { this.releases.push(instanceId); },
    };
  }
}

interface NativeHarness {
  root: string;
  packageRoot: string;
  piExecutable: string;
  agentDir: string;
  workspace: string;
  workspace2: string;
  env: NodeJS.ProcessEnv;
  manager: InstanceManager;
  registrar: RecordingRegistrar;
  spawned: SpyPty[];
  providerCalls: { backend: NativeCliBackend; request: NativeCliLaunchRequest }[];
}

interface NativeHarnessOptions {
  provider?: NativeCliLaunch;
  envExtras?: NodeJS.ProcessEnv;
  onChange?: (instanceId: string) => void;
}

/**
 * A real InstanceManager over synthetic fixtures: a package fixture good enough
 * for the unchanged Pi launch path, a temp-rooted Pi agent directory, and an
 * injected native CLI provider that records what it was asked for.
 */
function makeNativeHarness(label: string, options: NativeHarnessOptions = {}): NativeHarness {
  const root = realpathSync(mkdtempSync(join(process.cwd(), `.prg-native-cli-${label}-`)));
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src", "session-host"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// Synthetic gate-extension fixture; never imported or executed.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "reporter.js"), "// Synthetic reporter fixture; never imported or executed.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "bootstrap-preload.js"), "// Synthetic inert preload fixture; not the production preload.\n", "utf8");
  const piExecutable = join(root, "bin", "mock-pi");
  mkdirSync(join(piExecutable, ".."), { recursive: true });
  writeFileSync(piExecutable, "#!/usr/bin/env node\n\"use strict\";\n// Synthetic inert Node CLI fixture for descriptor-only manager tests.\n", "utf8");
  chmodSync(piExecutable, 0o755);

  const agentDir = join(root, "native-agent");
  mkdirSync(agentDir, { recursive: true });
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const workspace = join(root, "workspace-alpha");
  const workspace2 = join(root, "workspace-beta");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(workspace2, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    ...options.envExtras,
  };
  const registrar = new RecordingRegistrar();
  const spawned: SpyPty[] = [];
  const providerCalls: { backend: NativeCliBackend; request: NativeCliLaunchRequest }[] = [];
  const provider: NativeCliLaunch = options.provider ?? ((backend, request) => {
    providerCalls.push({ backend, request: { ...request, env: { ...request.env } } });
    return {
      file: `/synthetic/bin/${backend}`,
      args: ["--interactive"],
      env: { PATH: "/synthetic/bin", HOME: env.HOME, [`${backend.toUpperCase()}_CONFIG_DIR`]: join(root, `provider-config-${backend}`) },
      cwd: request.workspace,
    };
  });
  const manager = new InstanceManager({
    packageRoot,
    piExecutable,
    statusRegistrar: registrar,
    env,
    args: [],
    nativeCliLaunch: provider,
    ...(options.onChange === undefined ? {} : { onChange: options.onChange }),
    ptyFactory: (descriptor) => {
      const pty = new SpyPty(descriptor);
      spawned.push(pty);
      return pty;
    },
  });
  return { root, packageRoot, piExecutable, agentDir, workspace, workspace2, env, manager, registrar, spawned, providerCalls };
}

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Bound a promise that must finish on its own. If it does not, `release` is run
 * first so a hung dependency cannot keep the process alive, and the wait fails.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string, release?: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          release?.();
          reject(new Error(`timed out: ${what}`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Wait for an asynchronous surface/frame fact without asserting on a race. */
async function untilFrame(surfaceText: () => string, pattern: RegExp, what: string): Promise<string> {
  const deadline = Date.now() + 4000;
  for (;;) {
    const text = surfaceText();
    if (pattern.test(text)) return text;
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await sleep(20);
  }
}

function viewOf(manager: InstanceManager, id: string): NativeInstanceView {
  const view = manager.list().find((row) => row.id === id);
  assert.ok(view, "the row must exist");
  return view;
}

function lastPty(harness: NativeHarness): SpyPty {
  const pty = harness.spawned.at(-1);
  assert.ok(pty, "a launched row owns its PTY");
  return pty;
}

test("a native CLI row spawns the injected interactive descriptor verbatim with no Pi registration, bootstrap, framing, or Pi setup", async () => {
  const providerEnv = { PATH: "/synthetic/bin", CLAUDE_CONFIG_DIR: "/synthetic/home/.claude", NODE_OPTIONS: "--max-old-space-size=256" };
  let seenRequest: NativeCliLaunchRequest | undefined;
  const harness = makeNativeHarness("launch", {
    provider: (backend, request) => {
      seenRequest = request;
      return { file: `/synthetic/bin/${backend}`, args: ["--interactive", "--model", "opus"], env: providerEnv, cwd: request.workspace };
    },
  });
  try {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" });

    // The provider was asked for exactly this row's canonical workspace.
    assert.ok(seenRequest);
    assert.equal(seenRequest.workspace, realpathSync(harness.workspace));
    assert.equal(Object.hasOwn(seenRequest, "targetId"), false, "no target is invented when the caller gave none");
    assert.deepEqual(seenRequest.env, harness.env, "the provider gets a copy of the manager's environment snapshot");
    assert.deepEqual(harness.providerCalls, [], "the default harness provider never ran");

    // The descriptor is applied verbatim: file, argv, cwd, and environment.
    const pty = lastPty(harness);
    assert.equal(pty.spawnDescriptor.file, "/synthetic/bin/claude");
    assert.deepEqual(pty.spawnDescriptor.args, ["--interactive", "--model", "opus"]);
    assert.equal(pty.spawnDescriptor.cwd, realpathSync(harness.workspace));
    assert.deepEqual(pty.spawnDescriptor.env, providerEnv, "the child environment is the provider's, unchanged and unadded-to");
    assert.equal(pty.spawnDescriptor.env.NODE_OPTIONS, "--max-old-space-size=256", "the manager never rewrites NODE_OPTIONS for a provider child");
    assert.deepEqual(providerEnv, { PATH: "/synthetic/bin", CLAUDE_CONFIG_DIR: "/synthetic/home/.claude", NODE_OPTIONS: "--max-old-space-size=256" },
      "the provider's own env object is never mutated");
    for (const key of HOST_TOKEN_KEYS) {
      assert.equal(Object.hasOwn(pty.spawnDescriptor.env, key), false, `${key} never reaches a native CLI child`);
    }
    assert.equal(pty.spawnDescriptor.args.some((arg) => arg === "--extension" || arg.startsWith("--session")), false,
      "no Pi extension or session argument is composed for a provider child");

    // No status registration exists at all, so no bootstrap token exists either.
    assert.deepEqual(harness.registrar.requests, [], "a native CLI row is never registered with the status broker");

    // The row is a truthful, independent, unknown-status row with a stable label.
    const view = viewOf(harness.manager, id);
    assert.equal(view.backend, "claude");
    assert.equal(view.label, sessionBackendDisplayLabel("claude"));
    assert.equal(view.lifecycle, "alive");
    assert.equal(view.hasLiveProcess, true);
    assert.equal(view.nativeSession, null, "no Pi native conversation is claimed");
    assert.equal(view.busy, null);
    assert.equal(view.pendingInput, null);
    assert.equal(view.inputSurface, false);
    assert.equal(view.backgroundTasks, null);
    assert.equal(view.backgroundShells, null);
    assert.equal(view.activeTasks, null);
    assert.equal(view.activeShells, null);
    assert.deepEqual(view.activity, []);
    assert.equal(view.workspace, realpathSync(harness.workspace));

    // The Pi agent directory is recorded for host ownership bookkeeping only, and
    // no Pi setup ran for this row: nothing was published into the shared root.
    assert.equal(view.agentDir, realpathSync(harness.agentDir));
    assert.deepEqual(readdirSync(harness.agentDir), [], "a native CLI row performs no Pi agent-directory setup");

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("Pi, Claude, and Codex rows in one manager keep separate PTYs, registrations, environments, and recorded backends", async () => {
  const harness = makeNativeHarness("three-backends");
  try {
    const piId = await harness.manager.create({ workspace: harness.workspace });
    const claudeId = await harness.manager.create({ workspace: harness.workspace, backend: "claude" });
    const codexId = await harness.manager.create({ workspace: harness.workspace2, backend: "codex" });

    assert.equal(harness.registrar.requests.length, 1, "only the Pi row is registered");
    assert.equal(harness.registrar.requests[0]?.instanceId, piId);
    assert.equal(harness.spawned.length, 3);
    const [piPty, claudePty, codexPty] = harness.spawned;
    assert.ok(piPty && claudePty && codexPty);
    assert.notEqual(piPty.pid, claudePty.pid);
    assert.notEqual(claudePty.pid, codexPty.pid);

    assert.ok(piPty.spawnDescriptor.env[SESSION_HOST_BOOTSTRAP_ENV], "the Pi child still receives its one-shot bootstrap");
    if (process.platform === "win32") {
      // Windows runs the canonical Pi CLI through the host Node executable:
      // the descriptor's file is exactly process.execPath and its argv is the
      // exact piExecutable prefix followed by both --extension path pairs,
      // reporter first. The native rows below stay unregistered regardless.
      assert.equal(piPty.spawnDescriptor.file, process.execPath,
        "Windows runs the Pi CLI through the host Node executable");
      assert.deepEqual(piPty.spawnDescriptor.args.slice(0, 5), [
        harness.piExecutable,
        "--extension", join(harness.packageRoot, "dist", "src", "session-host", "reporter.js"),
        "--extension", join(harness.packageRoot, "dist", "src", "index.js"),
      ], "the Windows Pi launch path is the host Node executable, the exact canonical CLI, and both extension pairs");
    } else {
      assert.deepEqual(piPty.spawnDescriptor.args.slice(0, 4), [
        "--extension", join(harness.packageRoot, "dist", "src", "session-host", "reporter.js"),
        "--extension", join(harness.packageRoot, "dist", "src", "index.js"),
      ], "the Pi launch path is unchanged");
    }
    for (const nativePty of [claudePty, codexPty]) {
      for (const key of HOST_TOKEN_KEYS) {
        assert.equal(Object.hasOwn(nativePty.spawnDescriptor.env, key), false);
      }
    }
    assert.equal(claudePty.spawnDescriptor.file, "/synthetic/bin/claude");
    assert.equal(codexPty.spawnDescriptor.file, "/synthetic/bin/codex");
    assert.equal(claudePty.spawnDescriptor.cwd, realpathSync(harness.workspace));
    assert.equal(codexPty.spawnDescriptor.cwd, realpathSync(harness.workspace2), "each native row uses its own explicitly selected workspace");

    const views = harness.manager.list();
    assert.equal(views.length, 3);
    assert.equal(Object.hasOwn(views.find((v) => v.id === piId) ?? {}, "backend"), false, "an unrecorded Pi row keeps the compatible view shape");
    assert.equal(viewOf(harness.manager, claudeId).backend, "claude");
    assert.equal(viewOf(harness.manager, codexId).backend, "codex");
    assert.equal(viewOf(harness.manager, codexId).label, sessionBackendDisplayLabel("codex"));

    // Output and input never cross rows.
    claudePty.emitData("claude output\r\n");
    const claudeSurface = harness.manager.surface(claudeId);
    assert.ok(claudeSurface);
    await untilFrame(
      () => claudeSurface.frame().lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")).join("\n"),
      /claude output/,
      "the addressed row renders its own child's bytes",
    );
    const codexSurface = harness.manager.surface(codexId);
    assert.ok(codexSurface);
    assert.equal(codexSurface.frame().lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim()).join(""), "",
      "a sibling's bytes never render into another row");
    harness.manager.write(codexId, "echo hi\r");
    assert.deepEqual(codexPty.writes, ["echo hi\r"]);
    assert.deepEqual(claudePty.writes, []);

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("every owned row takes raw input: a native row and a Pi row in the SAME manager both receive the caller's bytes", async () => {
  const harness = makeNativeHarness("raw-input-isolation");
  try {
    const nativeId = await harness.manager.create({ workspace: harness.workspace, backend: "claude" });
    const nativePty = lastPty(harness);
    harness.manager.write(nativeId, "ls -la\r");
    harness.manager.write(nativeId, Buffer.from([0x1b, 0x5b, 0x41]));
    assert.deepEqual(nativePty.writes, ["ls -la\r", Buffer.from([0x1b, 0x5b, 0x41])],
      "a native CLI row receives raw bytes, exactly as a Pi row does");
    assert.equal(viewOf(harness.manager, nativeId).lifecycle, "alive");

    // The Pi row in the SAME manager now takes the identical raw path: the exact
    // bytes, in order, with no encoder, no fence, and no readiness refusal.
    const piId = await harness.manager.create({ workspace: harness.workspace });
    assert.deepEqual(harness.registrar.requests, [{ instanceId: piId }],
      "a Pi registration passes no registration option at all");
    harness.manager.write(piId, "ls\r");
    harness.manager.write(piId, Buffer.from("echo\r", "utf8"));
    const piPty = harness.spawned.at(-1);
    assert.ok(piPty, "the Pi row owns its PTY");
    assert.deepEqual(piPty.writes, ["ls\r", Buffer.from("echo\r", "utf8")],
      "the Pi child receives exactly the caller's bytes, in order");
    assert.equal(piPty.writes.map((write) => write.toString("utf8")).join("").includes("prg-ni-v2;"), false,
      "no input-origin frame is ever written to a Pi child");

    // The strict viewer seam still fences a hosted row against its OWN
    // process-incarnation scope: a forged Pi-shaped source is refused before any
    // byte, so raw input is never an unauthenticated back door into a child.
    const viewer = harness.manager.openViewer({ hostRunId: "run-1", nativeClipboardSink: () => undefined });
    assert.ok(viewer);
    assert.equal(harness.manager.updateViewer(viewer.viewerId, { sessionId: nativeId, cols: 80, rows: 24 }).applied, true);
    const nativeScope = harness.manager.readViewerInputSource(viewer.viewerId);
    assert.ok(nativeScope !== undefined && isNativeViewerNativeCliInputSource(nativeScope),
      "a native row mints its own hosted input scope, never a Pi one");
    assert.equal(Object.hasOwn(nativeScope, "registrationIdentity"), false);
    assert.equal(Object.hasOwn(nativeScope, "nativeSession"), false);
    const forgedSource = {
      hostRunId: "run-1", viewerId: viewer.viewerId, viewerRevision: viewer.revision + 1, rowId: nativeId,
      nativeSession: { sessionId: "synthetic-native-conversation", epoch: 1 },
      geometry: { cols: 80, rows: 24, revision: 1 },
      registrationIdentity: "identity", registrationGeneration: "generation", sourceToken: "nvst1-forged",
    };
    const inputModes = {
      kittyFlags: 0, applicationCursorKeys: false, applicationKeypad: false, bracketedPaste: false,
      mouseTracking: "none", modifyOtherKeys: 0, mouseEncoding: "default",
    };
    const result = harness.manager.writeViewerInput(viewer.viewerId, {
      expectedSource: forgedSource, expectedInputModes: inputModes, data: "ls\r",
    } as unknown as NativeViewerInputRequest);
    assert.deepEqual(result, { status: "refused", reason: "stale-source" });
    assert.deepEqual(nativePty.writes.slice(2), [], "the refused viewer dispatch wrote nothing");

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("addressed resize and per-row geometry reach only the addressed native row", async () => {
  const harness = makeNativeHarness("resize");
  try {
    const idA = await harness.manager.create({ workspace: harness.workspace, backend: "claude" });
    const idB = await harness.manager.create({ workspace: harness.workspace2, backend: "codex" });
    const ptyA = harness.spawned[0]!;
    const ptyB = harness.spawned[1]!;

    assert.equal(harness.manager.resizeInstance(idA, 132, 43), true);
    assert.deepEqual(ptyA.resizes, [{ cols: 132, rows: 43 }]);
    assert.deepEqual(ptyB.resizes, [], "a sibling native row is never resized");
    assert.deepEqual(harness.manager.instanceGeometry(idA), { cols: 132, rows: 43, revision: 1 });
    assert.deepEqual(harness.manager.instanceGeometry(idB), { cols: 80, rows: 24, revision: 0 });

    // Per-viewer participation sizes the addressed row only.
    const viewer = harness.manager.openViewer();
    assert.ok(viewer);
    assert.equal(harness.manager.updateViewer(viewer.viewerId, { sessionId: idB, cols: 100, rows: 30 }).applied, true);
    assert.deepEqual(ptyB.resizes, [{ cols: 100, rows: 30 }]);
    assert.deepEqual(ptyA.resizes, [{ cols: 132, rows: 43 }]);

    // A finished row is reported, never guessed at.
    ptyA.emitExit(0);
    assert.equal(harness.manager.resizeInstance(idA, 90, 20), false);
    assert.deepEqual(ptyA.resizes, [{ cols: 132, rows: 43 }]);

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("native rows report unknown activity, always require explicit stop confirmation, and settle only on their own exit", async () => {
  const harness = makeNativeHarness("settlement");
  try {
    const idA = await harness.manager.create({ workspace: harness.workspace, backend: "claude" });
    const idB = await harness.manager.create({ workspace: harness.workspace2, backend: "codex" });
    const ptyA = harness.spawned[0]!;
    const ptyB = harness.spawned[1]!;
    ptyA.exitsOnSignal = "SIGTERM";
    ptyB.exitsOnSignal = "SIGTERM";

    // No telemetry exists for a provider child, so nothing is inferred.
    assert.equal(await harness.manager.refreshActivity(idA), "disconnected", "a native row has no live status client to ask");
    assert.deepEqual(await harness.manager.stop(idA, { confirmed: false }), { status: "confirmation-required", forced: false });
    assert.deepEqual(ptyA.killSignals, [], "an unconfirmed stop never signals a provider child");

    // Explicit confirmation uses the existing owned-handle ladder.
    const stopA = harness.manager.stop(idA, { confirmed: true });
    if (process.platform === "win32") {
      // A native CLI row owns no status registration, so Windows grace has
      // neither a graceful shutdown request nor a PTY signal to wait on: the
      // ladder waits out the grace window for this child's own exit event.
      // Deliver that exit as the causal stop evidence — no sleep, no signal.
      assert.equal(ptyA.exited, false, "Windows grace leaves the provider child live");
      assert.deepEqual(ptyA.killSignals, [], "Windows grace sends no signal of any kind");
      assert.deepEqual(ptyA.killArgumentCounts, [], "and the owned handle received no kill() call");
      ptyA.emitExit(15);
    }
    assert.deepEqual(await stopA, { status: "exited", forced: false });
    if (process.platform === "win32") {
      assert.deepEqual(ptyA.killSignals, [], "a graceful Windows stop never reaches the forced owned-handle kill");
      assert.deepEqual(ptyA.killArgumentCounts, [], "and it received no kill() call at all");
    } else {
      assert.deepEqual(ptyA.killSignals, ["SIGTERM"]);
    }
    const exited = viewOf(harness.manager, idA);
    assert.equal(exited.lifecycle, "exited");
    assert.equal(exited.exitCode, 15);
    assert.equal(exited.hasLiveProcess, false);

    // The sibling row is untouched by its sibling's settlement.
    const sibling = viewOf(harness.manager, idB);
    assert.equal(sibling.lifecycle, "alive");
    assert.equal(sibling.hasLiveProcess, true);
    assert.deepEqual(ptyB.killSignals, [], "stopping one row never signals another row's handle");
    assert.equal(harness.manager.hasLiveProcesses(), true);
    assert.equal(harness.manager.closeExited(idB), false, "a live row is never removable");
    assert.equal(harness.manager.closeExited(idA), true);
    assert.equal(harness.manager.list().length, 1);

    // A child that ignores SIGTERM escalates to the owned handle's SIGKILL and
    // stays "remaining" until its own exit event actually arrives.
    const idC = await harness.manager.create({ workspace: harness.workspace, backend: "codex" });
    const ptyC = lastPty(harness);
    ptyC.exitsOnSignal = "none";
    const shutdown = harness.manager.shutdown({ graceMs: 40, killMs: 40 });
    if (process.platform === "win32") {
      // Yield one turn so shutdown has passed its in-flight-creates wait and
      // entered the stop ladder: the live sibling is now genuinely inside
      // its grace window with no PTY signal sent, and its own exit event
      // settles it there. The hung row C below receives the forced
      // zero-argument owned-handle call instead.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(ptyB.exited, false, "Windows grace leaves the live sibling live");
      assert.deepEqual(ptyB.killSignals, [], "Windows grace signals no provider child");
      assert.deepEqual(ptyB.killArgumentCounts, [], "and the owned handle received no kill() call");
      ptyB.emitExit(15);
    }
    const result = await shutdown;
    assert.deepEqual(result.forcedIds, [idC], "only the still-owned child was force-escalated");
    assert.deepEqual(result.remainingIds, [idC], "a force attempt is never a settlement");
    if (process.platform === "win32") {
      assert.deepEqual(ptyC.killArgumentCounts, [0],
        "the hung child is forced exactly once by the owned handle's zero-argument kill(), not a POSIX signal");
    } else {
      assert.deepEqual(ptyC.killSignals, ["SIGTERM", "SIGKILL"]);
    }
    assert.equal(viewOf(harness.manager, idC).hasLiveProcess, true);
    assert.equal(harness.manager.closeExited(idC), false);
    ptyC.emitExit(137, 9);
    assert.equal(viewOf(harness.manager, idC).lifecycle, "exited");
    assert.equal(harness.manager.closeExited(idC), true);
    assert.equal(harness.manager.hasLiveProcesses(), false);
    // The manager-wide shutdown settled the other native row through the same
    // owned-handle ladder, and only its own exit event ended it.
    if (process.platform === "win32") {
      assert.deepEqual(ptyB.killSignals, [], "a Windows sibling settles on its own exit event, never a signal");
      assert.deepEqual(ptyB.killArgumentCounts, [], "and the owned handle received no kill() call");
    } else {
      assert.deepEqual(ptyB.killSignals, ["SIGTERM"], "a provider child that exits on SIGTERM never needs escalation");
    }
    assert.equal(viewOf(harness.manager, idB).lifecycle, "exited");

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a native row refuses Pi rename and Pi control truthfully and never enters a Pi path", async () => {
  const harness = makeNativeHarness("unsupported-control");
  try {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" });
    const rename = await harness.manager.rename(id, {
      expectedSessionId: "synthetic-conversation", expectedSessionEpoch: 1, name: "a new name",
    });
    assert.notEqual(rename.status, "renamed", "there is no Pi conversation to rename");
    assert.equal(rename.status, "disconnected", "a native row has no authenticated Pi control channel at all");
    assert.deepEqual(harness.registrar.requests, [], "the refusal never created a registration to rename through");
    assert.equal(viewOf(harness.manager, id).lifecycle, "alive", "an unsupported control is a refusal, never a row failure");
    assert.equal(viewOf(harness.manager, id).label, sessionBackendDisplayLabel("claude"),
      "the stable provider label is not replaced by a name that was never observed");
    assert.deepEqual(lastPty(harness).writes, [], "nothing was typed into the provider child");

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("native rows are excluded from the Pi saved-session census while unknown Pi rows keep refusing", async () => {
  const harness = makeNativeHarness("census");
  try {
    const nativeId = await harness.manager.create({ workspace: harness.workspace, backend: "claude" });
    assert.ok(nativeId);
    // A live provider child with no Pi binding contributes nothing at all — not
    // even the unknown-binding placeholder — because it owns no Pi conversation.
    assert.deepEqual(harness.manager.ownedLiveSessions(), []);
    assert.deepEqual(savedDeletionOwnedSessions(harness.manager), []);

    // An unknown Pi row still contributes both its current binding and the
    // placeholder: the fail-closed rule is unchanged.
    const piId = await harness.manager.create({ workspace: harness.workspace2 });
    assert.ok(piId);
    assert.deepEqual(harness.manager.ownedLiveSessions(), [{ kind: "current" }]);
    assert.deepEqual(savedDeletionOwnedSessions(harness.manager), [{ kind: "current" }, {}]);

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a configured native launch target is forwarded unchanged and is never applied to a Pi row", async () => {
  const harness = makeNativeHarness("target");
  try {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "codex", nativeCliTarget: "shared-codex-staging" });
    assert.equal(viewOf(harness.manager, id).backend, "codex");
    const call = harness.providerCalls.at(-1);
    assert.ok(call);
    assert.equal(call.request.targetId, "shared-codex-staging", "the operator's explicit selection reaches the provider unchanged");

    // A Pi launch has no target to select: the explicit choice is refused, never
    // silently ignored, and nothing is posted or spawned.
    await assert.rejects(
      harness.manager.create({ workspace: harness.workspace, nativeCliTarget: "shared-codex-staging" }),
      /only valid for a native CLI backend/,
    );
    await assert.rejects(
      harness.manager.create({ workspace: harness.workspace, backend: "pi", nativeCliTarget: "shared-codex-staging" }),
      /only valid for a native CLI backend/,
    );
    // Malformed selections are refused too, before any provider runs. A space is
    // legal in an opaque id; an empty, multiline, or oversized one is not.
    for (const bad of ["", "line\nbreak", "x".repeat(200)]) {
      await assert.rejects(
        harness.manager.create({ workspace: harness.workspace, backend: "claude", nativeCliTarget: bad }),
        /launch target must be bounded single-line text/,
      );
    }
    assert.equal(harness.providerCalls.length, 1, "no refusal reached the provider");
    assert.equal(harness.spawned.length, 1, "no refusal posted a child");
    assert.equal(harness.manager.list().length, 1, "no refusal posted a row");

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("the native target-id bound is the shared one: exactly 128 characters start and one over never reaches the provider", async () => {
  const harness = makeNativeHarness("target-bound");
  try {
    // The manager validates against the bound `session-backend.ts` owns, and the
    // sidebar offers against the same value, so a drawn choice is launchable.
    assert.equal(MANAGER_MAX_NATIVE_CLI_TARGET_CHARS, MAX_NATIVE_CLI_TARGET_CHARS,
      "the manager's historical re-export is the shared bound, not a second copy");
    const atBound = "t".repeat(MAX_NATIVE_CLI_TARGET_CHARS);
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude", nativeCliTarget: atBound });
    assert.equal(viewOf(harness.manager, id).backend, "claude");
    assert.equal(harness.providerCalls.at(-1)?.request.targetId, atBound, "the id at the bound reaches the provider unchanged");

    // One character over the bound, and the C1 control characters the sidebar
    // must drop too, stay refused before the provider runs.
    for (const bad of ["t".repeat(MAX_NATIVE_CLI_TARGET_CHARS + 1), "claude\u0080", "claude\u009f", "claude\u007f"]) {
      await assert.rejects(
        harness.manager.create({ workspace: harness.workspace, backend: "claude", nativeCliTarget: bad }),
        /launch target must be bounded single-line text/,
      );
    }
    assert.equal(harness.providerCalls.length, 1, "no boundary refusal reached the provider");
    assert.equal(harness.spawned.length, 1, "no boundary refusal spawned a child");
    assert.equal(harness.manager.list().length, 1, "no boundary refusal posted a row");

    // An untyped caller with no options at all still gets the bounded create
    // refusal, exactly as before the native target option existed.
    await assert.rejects(
      harness.manager.create(undefined as unknown as CreateInstanceOptions),
      /create requires an explicit workspace directory/,
    );
    assert.equal(harness.manager.list().length, 1, "an optionless create posts no row");
    assert.equal(harness.spawned.length, 1, "an optionless create spawns nothing");
    assert.equal(harness.providerCalls.length, 1, "an optionless create never reaches the provider");

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("unsupported Pi inputs, an unknown backend, and a host without a provider are all refused before any row exists", async () => {
  const harness = makeNativeHarness("refusals");
  const savedAgentDir = join(harness.root, "saved-agent");
  mkdirSync(join(savedAgentDir, "sessions", "proj"), { recursive: true });
  writeFileSync(
    join(savedAgentDir, "sessions", "proj", "one.jsonl"),
    `${JSON.stringify({ type: "session", version: 3, id: "saved-native-refusal", timestamp: "2025-01-01T00:00:00.000Z", cwd: harness.workspace })}\n`,
    "utf8",
  );
  const catalog = await listSavedSessions({
    agentDir: savedAgentDir,
    listAll: async (sessionDir: string) => readdirSync(sessionDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = join(sessionDir, entry.name);
        const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0]!) as { id: string; cwd: string };
        return { path: file, id: header.id, cwd: header.cwd };
      }),
  });
  const row = catalog.rows.find((candidate) => candidate.id === "saved-native-refusal");
  assert.ok(row);
  const admitted = admitSavedSession(catalog, row, { ownedLiveSessions: [] });
  assert.equal(admitted.status, "admitted");
  const admission = (admitted as { admission: SavedSessionAdmission }).admission;

  try {
    const refusals: CreateInstanceOptions[] = [
      { workspace: harness.workspace, backend: "claude", savedSession: admission },
      // A native startup request is admitted since #493 (see the native spawn tests),
      // but never combined with a resume or a separate label.
      {
        workspace: harness.workspace, backend: "claude", nativeCliTarget: "claude",
        nativeResumeConversationId: "0190a5c8-2b4e-7f00-8a00-000000000001",
        initialRequest: { title: "t", prompt: "do the thing" },
      },
      { workspace: harness.workspace, backend: "codex", label: "separate", initialRequest: { title: "t", prompt: "do the thing" } },
      { workspace: harness.workspace, backend: "codex", profile: join(harness.root, "legacy-profile") },
      { workspace: harness.workspace, backend: "kittens" as never },
      { workspace: harness.workspace, backend: "" as never },
    ];
    for (const options of refusals) {
      await assert.rejects(harness.manager.create(options), (error: Error) => error instanceof Error);
    }
    assert.equal(harness.manager.list().length, 0, "a refused creation posts no row");
    assert.equal(harness.spawned.length, 0, "a refused creation spawns nothing");
    assert.equal(harness.providerCalls.length, 0, "a refused creation never reaches the provider");
    assert.deepEqual(harness.registrar.requests, []);

    // A host with no provider refuses the backend instead of falling back to Pi.
    const noProvider = new InstanceManager({
      packageRoot: harness.packageRoot,
      piExecutable: harness.piExecutable,
      statusRegistrar: harness.registrar,
      env: harness.env,
      args: [],
      ptyFactory: (descriptor) => { const pty = new SpyPty(descriptor); harness.spawned.push(pty); return pty; },
    });
    await assert.rejects(noProvider.create({ workspace: harness.workspace, backend: "claude" }), /no native CLI launch provider/);
    assert.equal(harness.manager.list().length, 0);
    assert.equal(harness.spawned.length, 0);
    // The same host still creates Pi rows exactly as before.
    const piId = await noProvider.create({ workspace: harness.workspace });
    assert.equal(viewOf(noProvider, piId).lifecycle, "alive");
    await noProvider.dispose();

    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("an unusable provider result, a foreign cwd, or a stop during a pending provider fails the row closed without a child", async () => {
  const harness = makeNativeHarness("provider-failures");
  try {
    // A provider answer that is not a descriptor at all.
    const nullManager = new InstanceManager({
      packageRoot: harness.packageRoot,
      piExecutable: harness.piExecutable,
      statusRegistrar: harness.registrar,
      env: harness.env,
      nativeCliLaunch: () => null as unknown as NativeLaunchDescriptor,
      ptyFactory: (descriptor) => { const pty = new SpyPty(descriptor); harness.spawned.push(pty); return pty; },
    });
    const nullId = await nullManager.create({ workspace: harness.workspace, backend: "claude" });
    const nullView = viewOf(nullManager, nullId);
    assert.equal(nullView.lifecycle, "error");
    assert.equal(nullView.hasLiveProcess, false);
    assert.equal(nullManager.closeError(nullId), true, "a never-spawned failed launch is removable once its cleanup settled");
    await nullManager.dispose();

    // A descriptor whose cwd is not this row's selected workspace.
    const foreignManager = new InstanceManager({
      packageRoot: harness.packageRoot,
      piExecutable: harness.piExecutable,
      statusRegistrar: harness.registrar,
      env: harness.env,
      nativeCliLaunch: () => ({ file: "/synthetic/bin/claude", args: [], env: {}, cwd: harness.workspace2 }),
      ptyFactory: (descriptor) => { const pty = new SpyPty(descriptor); harness.spawned.push(pty); return pty; },
    });
    const foreignId = await foreignManager.create({ workspace: harness.workspace, backend: "claude" });
    assert.equal(viewOf(foreignManager, foreignId).lifecycle, "error");
    assert.equal(harness.spawned.length, 0, "a descriptor for another workspace never spawns");
    await foreignManager.dispose();

    // A workspace that does not exist is refused before the provider runs.
    const missingManager = new InstanceManager({
      packageRoot: harness.packageRoot,
      piExecutable: harness.piExecutable,
      statusRegistrar: harness.registrar,
      env: harness.env,
      nativeCliLaunch: () => { throw new Error("the provider must never run for a missing workspace"); },
      ptyFactory: (descriptor) => { const pty = new SpyPty(descriptor); harness.spawned.push(pty); return pty; },
    });
    const missingId = await missingManager.create({ workspace: join(harness.root, "does-not-exist"), backend: "codex" });
    assert.equal(viewOf(missingManager, missingId).lifecycle, "error");
    assert.equal(harness.spawned.length, 0);
    await missingManager.dispose();

    // A provider that never answers must never hold the host away from stopping
    // its existing children. Shutdown aborts the unspawned creation, still runs the
    // owned stop ladder for the live sibling, and completes while the provider is
    // unresolved; the provider's late answer then creates nothing.
    let releaseProvider: (() => void) | undefined;
    const unresolved = new Promise<void>((resolve) => { releaseProvider = resolve; });
    let providerInvocations = 0;
    const stoppingManager = new InstanceManager({
      packageRoot: harness.packageRoot,
      piExecutable: harness.piExecutable,
      statusRegistrar: harness.registrar,
      env: harness.env,
      nativeCliLaunch: async () => {
        providerInvocations += 1;
        if (providerInvocations === 1) {
          return { file: "/synthetic/bin/claude", args: [], env: {}, cwd: harness.workspace };
        }
        // Never answers while the host shuts down, then rejects late: a late
        // rejection must be consumed, never surfaced and never spawned.
        await unresolved;
        throw new Error("the provider answered after this host already shut down");
      },
      ptyFactory: (descriptor) => { const pty = new SpyPty(descriptor); harness.spawned.push(pty); return pty; },
    });
    const siblingId = await stoppingManager.create({ workspace: harness.workspace, backend: "claude" });
    const siblingPty = lastPty(harness);
    assert.equal(viewOf(stoppingManager, siblingId).lifecycle, "alive");

    const pendingCreate = stoppingManager.create({ workspace: harness.workspace2, backend: "codex" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.spawned.length, 1, "the unresolved creation owns no child yet");

    const stoppingShutdown = stoppingManager.shutdown({ graceMs: 20, killMs: 20 });
    if (process.platform === "win32") {
      // Shutdown first settles the aborted in-flight create, then enters the
      // stop ladder. Wait for that create the same bounded way (the provider
      // itself stays unresolved), yield one turn, and only then is the live
      // sibling genuinely inside its grace window with no PTY signal sent;
      // its own exit event settles it there.
      await withTimeout(pendingCreate, 3000, "the pending create settles on the shutdown notice", releaseProvider);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(siblingPty.exited, false, "Windows grace leaves the live sibling live");
      assert.deepEqual(siblingPty.killSignals, [], "Windows grace signals no provider child");
      assert.deepEqual(siblingPty.killArgumentCounts, [], "and the owned handle received no kill() call");
      siblingPty.emitExit(15);
    }
    const shutdownResult = await withTimeout(
      stoppingShutdown,
      3000,
      "shutdown completes while the provider stays unresolved",
      releaseProvider,
    );
    const pendingId = await pendingCreate;
    assert.deepEqual(shutdownResult, { forcedIds: [], remainingIds: [] });
    if (process.platform === "win32") {
      assert.deepEqual(siblingPty.killSignals, [],
        "the live sibling settled on its own exit event: Windows grace sent no signal");
      assert.deepEqual(siblingPty.killArgumentCounts, [], "and the owned handle received no kill() call");
    } else {
      assert.deepEqual(siblingPty.killSignals, ["SIGTERM"],
        "the live sibling still reached its owned stop ladder");
    }
    assert.equal(viewOf(stoppingManager, siblingId).lifecycle, "exited");
    assert.equal(viewOf(stoppingManager, pendingId).lifecycle, "error",
      "the aborted creation reports a truthful error row and owns no child");
    assert.equal(harness.spawned.length, 1, "the aborted creation never spawned");

    // The late provider answer (here a rejection) is consumed and spawns nothing.
    releaseProvider!();
    await sleep(20);
    assert.equal(harness.spawned.length, 1, "a provider that answers after shutdown spawns nothing");
    assert.equal(viewOf(stoppingManager, pendingId).lifecycle, "error");

    // The same holds for a late fulfillment: the descriptor is discarded.
    let releaseSecond: (() => void) | undefined;
    const secondUnresolved = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const lateFulfill = new InstanceManager({
      packageRoot: harness.packageRoot,
      piExecutable: harness.piExecutable,
      statusRegistrar: harness.registrar,
      env: harness.env,
      nativeCliLaunch: async () => {
        await secondUnresolved;
        return { file: "/synthetic/bin/codex", args: [], env: {}, cwd: harness.workspace };
      },
      ptyFactory: (descriptor) => { const pty = new SpyPty(descriptor); harness.spawned.push(pty); return pty; },
    });
    const lateId = lateFulfill.create({ workspace: harness.workspace, backend: "codex" });
    await new Promise((resolve) => setImmediate(resolve));
    await withTimeout(lateFulfill.dispose(), 3000, "dispose completes while the provider stays unresolved", releaseSecond);
    const lateRowId = await lateId;
    assert.equal(harness.spawned.length, 1, "a late fulfillment is discarded, never spawned");
    assert.equal(viewOf(lateFulfill, lateRowId).lifecycle, "error");
    releaseSecond!();
    await sleep(20);
    assert.equal(harness.spawned.length, 1, "the provider settling after disposal still spawns nothing");

    // Host capability tokens a provider left in its environment are stripped.
    const dirtyManager = new InstanceManager({
      packageRoot: harness.packageRoot,
      piExecutable: harness.piExecutable,
      statusRegistrar: harness.registrar,
      env: { ...harness.env, [SESSION_HOST_BOOTSTRAP_ENV]: "stale-bootstrap" },
      nativeCliLaunch: () => ({
        file: "/synthetic/bin/claude",
        args: [],
        env: {
          PATH: "/synthetic/bin",
          [SESSION_HOST_BOOTSTRAP_ENV]: "stale",
          [SESSION_HOST_STARTUP_REQUEST_ENV]: "stale",
          [SESSION_HOST_TITLE_COLUMNS_ENV]: "40",
          [NODE_OPTIONS_RESTORE_ENV]: "stale",
          CLAUDE_CONFIG_DIR: "/synthetic/home/.claude",
        },
        cwd: harness.workspace,
      }),
      ptyFactory: (descriptor) => { const pty = new SpyPty(descriptor); harness.spawned.push(pty); return pty; },
    });
    const dirtyId = await dirtyManager.create({ workspace: harness.workspace, backend: "claude" });
    const dirtyPty = harness.spawned.at(-1)!;
    for (const key of HOST_TOKEN_KEYS) {
      assert.equal(Object.hasOwn(dirtyPty.spawnDescriptor.env, key), false, `${key} is stripped even when the provider carries it`);
    }
    assert.equal(dirtyPty.spawnDescriptor.env.PATH, "/synthetic/bin");
    assert.equal(dirtyPty.spawnDescriptor.env.CLAUDE_CONFIG_DIR, "/synthetic/home/.claude", "provider configuration is never touched");
    assert.equal(viewOf(dirtyManager, dirtyId).lifecycle, "alive");
    await dirtyManager.dispose();
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The native workspace accepts exactly the host's shared Pi spellings.
//
// A native row and a Pi row are the same host's rows, so the SAME resolver
// decides what a workspace spelling means: a leading bare `~`/`~/`, the process
// working directory for a relative spelling, and the canonical real path on
// success. Nothing here resolves through a shell, and nothing expands an
// environment variable or a `~otheruser` form — those stay the invoking shell's
// business for both backends.
// ---------------------------------------------------------------------------

test("a native row accepts absolute, relative, and symlink workspace spellings as one canonical directory", async () => {
  const harness = makeNativeHarness("workspace-spellings");
  try {
    const canonical = realpathSync(harness.workspace);
    const link = join(harness.root, "workspace-link");
    plantDirectoryLinkSync(harness.workspace, link);
    const relativeSpelling = relative(process.cwd(), harness.workspace);
    assert.ok(!isAbsolute(relativeSpelling), "the fixture spelling really is relative to this process");

    for (const [label, input] of [
      ["absolute", harness.workspace],
      ["relative to the process working directory", relativeSpelling],
      ["symlink", link],
    ] as const) {
      const id = await withTimeout(
        harness.manager.create({ workspace: input, backend: "claude" }),
        5000,
        `native ${label} create`,
      );
      const call = harness.providerCalls.at(-1);
      assert.ok(call, `${label}: the provider was asked for this row`);
      assert.equal(call.request.workspace, canonical,
        `${label}: the provider receives the one canonical directory, never the raw spelling`);
      assert.equal(viewOf(harness.manager, id).workspace, canonical,
        `${label}: the row records the canonical directory`);
      assert.equal(harness.spawned.at(-1)?.spawnDescriptor.cwd, canonical,
        `${label}: the child is anchored at the canonical directory`);
    }
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a tilde native workspace is expanded by the host's own resolver before the provider runs", async () => {
  const seen: string[] = [];
  const harness = makeNativeHarness("workspace-tilde", {
    provider: (_backend, request) => {
      seen.push(request.workspace);
      throw new Error("synthetic provider refusal; nothing spawns");
    },
  });
  try {
    const home = realpathSync(homedir());
    const bareId = await withTimeout(
      harness.manager.create({ workspace: "~", backend: "claude" }),
      5000,
      "tilde native create",
    );
    assert.deepEqual(seen, [home],
      "a bare ~ is the home directory this host itself resolves, and the provider sees that path");
    assert.equal(harness.spawned.length, 0, "the refusing provider spawned no child");
    assert.equal(viewOf(harness.manager, bareId).lifecycle, "error");

    // A ~-prefixed path that does not exist is refused by the same resolver,
    // before the provider is ever consulted: no shell did any of this work.
    const missingId = await withTimeout(
      harness.manager.create({ workspace: `~/.prg-native-missing-${randomUUID()}`, backend: "claude" }),
      5000,
      "missing tilde native create",
    );
    assert.equal(seen.length, 1, "an unresolvable workspace never reaches the provider");
    assert.equal(harness.spawned.length, 0, "no child exists for an unresolvable workspace");
    assert.equal(viewOf(harness.manager, missingId).lifecycle, "error");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a native workspace that is a file or does not exist is refused before the provider runs", async () => {
  const harness = makeNativeHarness("workspace-refusals");
  try {
    const filePath = join(harness.root, "not-a-directory");
    writeFileSync(filePath, "fixture file; never a workspace\n", "utf8");
    for (const [label, input] of [
      ["a regular file", filePath],
      ["a missing directory", join(harness.root, "no-such-directory")],
    ] as const) {
      const id = await withTimeout(
        harness.manager.create({ workspace: input, backend: "claude" }),
        5000,
        `native ${label} create`,
      );
      assert.equal(harness.providerCalls.length, 0, `${label}: the provider is never asked`);
      assert.equal(harness.spawned.length, 0, `${label}: no child is ever spawned`);
      assert.equal(viewOf(harness.manager, id).lifecycle, "error",
        `${label}: the row reports the bounded launch error and nothing else`);
    }
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Opt-in destination workspace creation (issue #493): one ordinary recursive
// mkdir inside this host's own launch preparation, through the SAME shared
// resolver, for Pi and native rows alike. Absence and `false` never create.
// ---------------------------------------------------------------------------

test("createWorkspace creates nested missing directories and launches Pi, Claude, and Codex normally", async () => {
  const harness = makeNativeHarness("create-workspace-kinds");
  try {
    for (const backend of [undefined, "claude", "codex"] as const) {
      const label = backend ?? "pi";
      const target = join(harness.root, `fresh-${label}`, "nested", "deeper");
      assert.equal(existsSync(join(harness.root, `fresh-${label}`)), false);
      const id = await withTimeout(
        harness.manager.create({ workspace: target, createWorkspace: true, ...(backend === undefined ? {} : { backend }) }),
        5000,
        `${label} creating create`,
      );
      assert.ok(statSync(target).isDirectory(), `${label}: the nested workspace now exists`);
      assert.deepEqual(readdirSync(target), [], `${label}: the created workspace is empty (no config, agent, or Git entry)`);
      const canonical = realpathSync(target);
      assert.equal(viewOf(harness.manager, id).workspace, canonical, `${label}: the row records the canonical directory`);
      assert.equal(harness.spawned.at(-1)?.spawnDescriptor.cwd, canonical, `${label}: the child is anchored there`);
      assert.notEqual(viewOf(harness.manager, id).lifecycle, "error", `${label}: the launch proceeds normally`);
    }
    assert.equal(harness.spawned.length, 3);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("createWorkspace reuses an existing directory unchanged and keeps relative/tilde spellings on the shared resolver", async () => {
  const harness = makeNativeHarness("create-workspace-existing");
  try {
    const marker = join(harness.workspace, "keep.txt");
    writeFileSync(marker, "unchanged\n", "utf8");
    const before = statSync(harness.workspace);
    for (const backend of [undefined, "claude"] as const) {
      await withTimeout(harness.manager.create({
        workspace: harness.workspace, createWorkspace: true, ...(backend === undefined ? {} : { backend }),
      }), 5000, "existing create");
    }
    const after = statSync(harness.workspace);
    assert.equal(after.ino, before.ino, "the same directory is reused");
    assert.equal(after.mode, before.mode, "no permission change");
    assert.deepEqual(readdirSync(harness.workspace), ["keep.txt"]);
    assert.equal(readFileSync(marker, "utf8"), "unchanged\n");

    // A relative spelling creates under this process's working directory for both kinds.
    for (const backend of [undefined, "claude"] as const) {
      const absolute = join(harness.root, `relative-${backend ?? "pi"}`, "child");
      const relativeSpelling = relative(process.cwd(), absolute);
      assert.ok(!isAbsolute(relativeSpelling));
      await withTimeout(harness.manager.create({
        workspace: relativeSpelling, createWorkspace: true, ...(backend === undefined ? {} : { backend }),
      }), 5000, "relative create");
      assert.equal(harness.spawned.at(-1)?.spawnDescriptor.cwd, realpathSync(absolute));
    }
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("without createWorkspace (absent or false) a missing workspace fails for every kind and nothing is created", async () => {
  const harness = makeNativeHarness("create-workspace-default-off");
  try {
    for (const backend of [undefined, "claude", "codex"] as const) {
      for (const createWorkspace of [undefined, false] as const) {
        const parent = join(harness.root, `absent-${backend ?? "pi"}-${String(createWorkspace)}`);
        const id = await withTimeout(harness.manager.create({
          workspace: join(parent, "nested"),
          ...(createWorkspace === undefined ? {} : { createWorkspace }),
          ...(backend === undefined ? {} : { backend }),
        }), 5000, "default-off create");
        assert.equal(viewOf(harness.manager, id).lifecycle, "error");
        assert.equal(existsSync(parent), false, "no directory or parent was created");
      }
    }
    assert.equal(harness.spawned.length, 0, "no child for a missing workspace");
    assert.equal(harness.providerCalls.length, 0, "the native provider was never asked");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("createWorkspace onto a regular file, or under one, is an ordinary launch failure with no child and no change", async () => {
  const harness = makeNativeHarness("create-workspace-file");
  try {
    const file = join(harness.root, "regular-file");
    writeFileSync(file, "a file, never a workspace\n", "utf8");
    for (const backend of [undefined, "claude", "codex"] as const) {
      for (const workspace of [file, join(file, "under")]) {
        const id = await withTimeout(harness.manager.create({
          workspace, createWorkspace: true, ...(backend === undefined ? {} : { backend }),
        }), 5000, "file create");
        assert.equal(viewOf(harness.manager, id).lifecycle, "error");
        assert.equal(viewOf(harness.manager, id).error, "session-host: instance launch preparation failed");
      }
    }
    assert.equal(readFileSync(file, "utf8"), "a file, never a workspace\n", "the file is untouched");
    assert.equal(harness.spawned.length, 0);
    assert.equal(harness.providerCalls.length, 0);
    assert.equal(harness.registrar.requests.length, 0, "no status registration exists for a failed preparation");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("createWorkspace must be an exact boolean and is refused beside a native resume, before any row exists", async () => {
  const harness = makeNativeHarness("create-workspace-validation");
  try {
    const target = join(harness.root, "never-created");
    await assert.rejects(
      harness.manager.create({ workspace: target, createWorkspace: "yes" as unknown as boolean }),
      /create-workspace option must be a boolean/,
    );
    await assert.rejects(
      harness.manager.create({
        workspace: target, backend: "claude", createWorkspace: true,
        nativeResumeConversationId: randomUUID(),
      }),
      /native conversation resume cannot be combined with workspace creation/,
    );
    assert.equal(existsSync(target), false);
    assert.deepEqual(harness.manager.list(), [], "no row was posted for a refused option");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #919: the owning host's deliberate blank New opts in (a caller-scoped
// create control, never a CreateInstanceOptions field) to refusing a POSITIVELY
// missing noncreating workspace before any row is posted. Everything else keeps
// the unchanged create and its ordinary launch checks.
// ---------------------------------------------------------------------------

test("#919 refuseMissingWorkspace refuses a positively missing workspace for Pi, Claude, and Codex before any row, change, directory, or launch", async () => {
  const changes: string[] = [];
  const harness = makeNativeHarness("refuse-missing", { onChange: (id) => changes.push(id) });
  try {
    const tildeMissing = `~/.prg-919-missing-${randomUUID()}`;
    for (const backend of [undefined, "claude", "codex"] as const) {
      const label = backend ?? "pi";
      const parent = join(harness.root, `absent-${label}`);
      const relativeMissing = relative(process.cwd(), join(harness.root, `absent-relative-${label}`, "child"));
      assert.ok(!isAbsolute(relativeMissing));
      for (const workspace of [join(parent, "nested"), relativeMissing, tildeMissing]) {
        for (const createWorkspace of [undefined, false] as const) {
          let refusal: unknown;
          try {
            await withTimeout(harness.manager.create({
              workspace,
              ...(createWorkspace === undefined ? {} : { createWorkspace }),
              ...(backend === undefined ? {} : { backend }),
            }, { refuseMissingWorkspace: true }), 5000, `${label} refusing create`);
          } catch (error) {
            refusal = error;
          }
          assert.ok(isMissingWorkspaceRefusal(refusal), `${label} ${workspace}: the typed missing-workspace refusal`);
          assert.equal((refusal as Error).message.includes(harness.root), false, "the refusal names no path");
        }
      }
      assert.equal(existsSync(parent), false, `${label}: no directory or parent was created`);
      assert.equal(existsSync(join(harness.root, `absent-relative-${label}`)), false, `${label}: no relative directory was created`);
    }
    assert.equal(existsSync(join(homedir(), tildeMissing.slice(2))), false, "no home-relative directory was created");
    assert.deepEqual(harness.manager.list(), [], "no starting, error, or live row was ever posted");
    assert.deepEqual(changes, [], "no change notification was delivered for a refusal");
    assert.equal(harness.spawned.length, 0, "no child was spawned");
    assert.equal(harness.providerCalls.length, 0, "the native provider was never asked");
    assert.equal(harness.registrar.requests.length, 0, "no status registration exists");
    assert.equal(isMissingWorkspaceRefusal(new Error("session-host: the requested workspace does not exist; nothing was started")), false,
      "message text never qualifies an error as the refusal");
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("#919 refuseMissingWorkspace keeps a valid launch and a checked creation unchanged for Pi, Claude, and Codex", async () => {
  const harness = makeNativeHarness("refuse-missing-controls");
  try {
    for (const backend of [undefined, "claude", "codex"] as const) {
      const label = backend ?? "pi";
      const existing = await withTimeout(harness.manager.create({
        workspace: harness.workspace, ...(backend === undefined ? {} : { backend }),
      }, { refuseMissingWorkspace: true }), 5000, `${label} existing create`);
      assert.notEqual(viewOf(harness.manager, existing).lifecycle, "error", `${label}: a clean existing directory launches`);
      assert.equal(harness.spawned.at(-1)?.spawnDescriptor.cwd, realpathSync(harness.workspace));

      const target = join(harness.root, `checked-${label}`, "nested");
      const created = await withTimeout(harness.manager.create({
        workspace: target, createWorkspace: true, ...(backend === undefined ? {} : { backend }),
      }, { refuseMissingWorkspace: true }), 5000, `${label} checked create`);
      assert.ok(statSync(target).isDirectory(), `${label}: the checked creation still creates the workspace`);
      assert.notEqual(viewOf(harness.manager, created).lifecycle, "error", `${label}: and launches there`);
      assert.equal(harness.spawned.at(-1)?.spawnDescriptor.cwd, realpathSync(target));
    }
    assert.equal(harness.spawned.length, 6);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("#919 refuseMissingWorkspace leaves a regular file, a path under one, and an inaccessible path on the ordinary launch failure", async () => {
  const harness = makeNativeHarness("refuse-missing-other");
  const locked = join(harness.root, "locked");
  try {
    const file = join(harness.root, "regular-file");
    writeFileSync(file, "a file, never a workspace\n", "utf8");
    const underFile = join(file, "under");
    const cases: string[] = [file, underFile];
    // An unreadable parent makes stat fail with EACCES, never ENOENT. Exercise
    // Unix mode bits only when getuid is available and the user is unprivileged.
    const unprivileged = typeof process.getuid === "function" && process.getuid() !== 0;
    if (unprivileged) {
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      cases.push(join(locked, "inside"));
    }
    for (const backend of [undefined, "claude", "codex"] as const) {
      for (const workspace of cases) {
        if (process.platform === "win32" && workspace === underFile) {
          // Windows exception for the under-file spelling: the Windows kernel
          // reports a path under a regular file as ENOENT, not the POSIX
          // ENOTDIR, so the #919 preflight — which answers true only for the
          // exact ENOENT from the workspace stat itself — positively answers
          // here and the control refuses the launch instead of posting the
          // ordinary error row. Assert the host truth, then the typed refusal
          // with the roster unchanged, then the same ordinary error row for
          // this same path with the control explicitly off. The regular file
          // and every POSIX path keep using the control exactly as before.
          let statError: unknown;
          try {
            statSync(underFile);
          } catch (error) {
            statError = error;
          }
          assert.ok(statError instanceof Error, `${backend ?? "pi"}: the Windows under-file stat throws`);
          assert.equal((statError as NodeJS.ErrnoException).code, "ENOENT",
            `${backend ?? "pi"}: Windows reports the under-file spelling as a stat ENOENT, not ENOTDIR`);
          const rosterBefore = harness.manager.list().length;
          let refusal: unknown;
          try {
            await withTimeout(harness.manager.create({
              workspace: underFile, ...(backend === undefined ? {} : { backend }),
            }, { refuseMissingWorkspace: true }), 5000, "Windows under-file refusal");
          } catch (error) {
            refusal = error;
          }
          assert.ok(isMissingWorkspaceRefusal(refusal),
            `${backend ?? "pi"}: the Windows under-file spelling is the typed missing-workspace refusal`);
          assert.equal(harness.manager.list().length, rosterBefore, "the refusal posts no row");
          const underId = await withTimeout(harness.manager.create({
            workspace: underFile, ...(backend === undefined ? {} : { backend }),
          }, { refuseMissingWorkspace: false }), 5000, "ordinary failure create");
          assert.equal(viewOf(harness.manager, underId).lifecycle, "error", `${backend ?? "pi"} ${underFile}: the existing error row`);
          assert.equal(viewOf(harness.manager, underId).error, "session-host: instance launch preparation failed");
          continue;
        }
        const id = await withTimeout(harness.manager.create({
          workspace, ...(backend === undefined ? {} : { backend }),
        }, { refuseMissingWorkspace: true }), 5000, "ordinary failure create");
        assert.equal(viewOf(harness.manager, id).lifecycle, "error", `${backend ?? "pi"} ${workspace}: the existing error row`);
        assert.equal(viewOf(harness.manager, id).error, "session-host: instance launch preparation failed");
      }
    }
    assert.equal(harness.manager.list().length, 3 * cases.length, "each ordinary failure still posts its error row");
    assert.equal(readFileSync(file, "utf8"), "a file, never a workspace\n");
    assert.equal(harness.spawned.length, 0);
    assert.equal(harness.providerCalls.length, 0);
    await disposeInstanceManager(harness.manager);
  } finally {
    if (existsSync(locked)) chmodSync(locked, 0o700);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("#919 the owning host's startNewSession seam reports missing-workspace with no row; startSession keeps the existing error row", async () => {
  const harness = makeNativeHarness("start-new-session");
  try {
    const service = createLocalOwningHostService({
      createManager: () => harness.manager as unknown as OwningHostManager,
      teardownRequested: () => false,
    });
    service.openManager({ packageRoot: harness.packageRoot } as Parameters<typeof service.openManager>[0]);
    const absent = join(harness.root, "absent", "nested");
    for (const backend of [undefined, "claude", "codex"] as const) {
      assert.deepEqual(await withTimeout(service.startNewSession({
        workspace: absent, ...(backend === undefined ? {} : { backend }),
      }), 5000, "new missing"), { status: "missing-workspace" }, `${backend ?? "pi"}: the typed New outcome`);
    }
    assert.deepEqual(harness.manager.list(), [], "a refused New posted no row");
    assert.equal(existsSync(join(harness.root, "absent")), false, "and created no directory");
    assert.equal(harness.spawned.length + harness.providerCalls.length, 0, "and launched nothing");

    const started = await withTimeout(service.startNewSession({ workspace: harness.workspace, backend: "claude" }), 5000, "new existing");
    assert.equal(started.status, "started", "a clean existing directory still starts");
    const checkedTarget = join(harness.root, "checked", "nested");
    const checked = await withTimeout(service.startNewSession({ workspace: checkedTarget, backend: "claude", createWorkspace: true }),
      5000, "new checked");
    assert.equal(checked.status, "started", "a checked creation still creates and starts");
    assert.ok(statSync(checkedTarget).isDirectory());

    const ordinary = await withTimeout(service.startSession({ workspace: absent, backend: "claude" }), 5000, "ordinary start");
    assert.deepEqual(ordinary, { status: "not-ready" }, "the general start seam keeps its error-row outcome");
    assert.equal(harness.manager.list().filter((row) => row.lifecycle === "error").length, 1);
    assert.equal(existsSync(join(harness.root, "absent")), false);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("#919 a failure to resolve the workspace spelling is never a missing workspace: startNewSession keeps the ordinary error row", async () => {
  const harness = makeNativeHarness("start-new-session-unresolvable");
  const realCwd = process.cwd;
  try {
    const service = createLocalOwningHostService({
      createManager: () => harness.manager as unknown as OwningHostManager,
      teardownRequested: () => false,
    });
    service.openManager({ packageRoot: harness.packageRoot } as Parameters<typeof service.openManager>[0]);
    const relativeMissing = relative(realCwd.call(process), join(harness.root, "absent-relative", "child"));
    assert.ok(!isAbsolute(relativeMissing));
    assert.equal(isWorkspaceDirectoryMissing(relativeMissing), true, "with a resolvable cwd the spelling is positively missing");
    const outcomes: unknown[] = [];
    for (const backend of [undefined, "claude"] as const) {
      // Absolute resolution of a relative spelling reads the process working
      // directory; make that read fail with an ENOENT-coded error, as for a
      // deleted cwd. That is a resolution failure, never a stat answer.
      process.cwd = () => {
        throw Object.assign(new Error("synthetic unresolvable working directory"), { code: "ENOENT" });
      };
      try {
        assert.equal(isWorkspaceDirectoryMissing(relativeMissing), false, "a resolution failure answers false");
        outcomes.push(await withTimeout(service.startNewSession({
          workspace: relativeMissing, ...(backend === undefined ? {} : { backend }),
        }), 5000, `${backend ?? "pi"} unresolvable new`));
      } finally {
        process.cwd = realCwd;
      }
    }
    assert.deepEqual(outcomes, [{ status: "not-ready" }, { status: "not-ready" }],
      "the unresolvable spelling takes the unchanged create, not the missing-workspace refusal");
    const rows = harness.manager.list();
    assert.equal(rows.length, 2, "each create still posts its ordinary row");
    assert.ok(rows.every((row) => row.lifecycle === "error"), "and each row reports the ordinary launch error");
    assert.equal(existsSync(join(harness.root, "absent-relative")), false, "nothing was created");
    assert.equal(harness.spawned.length + harness.providerCalls.length, 0, "and nothing was launched");
    await disposeInstanceManager(harness.manager);
  } finally {
    process.cwd = realCwd;
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("#919 without the control a missing workspace keeps its existing error row", async () => {
  const harness = makeNativeHarness("refuse-missing-absent-control");
  try {
    for (const controls of [undefined, {}, { refuseMissingWorkspace: false }] as const) {
      const id = await withTimeout(harness.manager.create({ workspace: join(harness.root, "absent") }, controls),
        5000, "uncontrolled create");
      assert.equal(viewOf(harness.manager, id).lifecycle, "error");
    }
    assert.equal(existsSync(join(harness.root, "absent")), false);
    await disposeInstanceManager(harness.manager);
  } finally {
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("#953 the restore wait is admitted only for one exact Claude resume, reaches the provider with its own signal, and a shutdown cancels it", async () => {
  const uuid = randomUUID();
  let notices = 0;
  let seenSignal: AbortSignal | undefined;
  let providerCalls = 0;
  let releaseProvider!: () => void;
  const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });
  const harness = makeNativeHarness("restore-wait", {
    provider: async (backend, request) => {
      providerCalls += 1;
      const wait = request.claudeRestoreWait;
      seenSignal = wait?.signal;
      wait?.onWaiting();
      // The real wait ends the moment its row's signal aborts; this fake mirrors
      // only that, so a cancelled launch can never return a descriptor.
      await new Promise<void>((resolve) => {
        if (wait?.signal === undefined || wait.signal.aborted) return resolve();
        wait.signal.addEventListener("abort", () => resolve(), { once: true });
        void providerGate.then(() => resolve());
      });
      if (wait?.signal.aborted === true) throw new Error("synthetic restore wait was cancelled");
      return {
        file: "/synthetic/bin/claude", args: ["--resume", uuid], env: { PATH: "/synthetic/bin" }, cwd: request.workspace,
      };
    },
  });
  const refuse: CreateInstanceOptions[] = [
    // A fresh Claude start waits for nothing.
    { workspace: harness.workspace, backend: "claude", claudeRestoreWait: { onWaiting: () => undefined } },
    // Another backend never does.
    { workspace: harness.workspace, backend: "codex", claudeRestoreWait: { onWaiting: () => undefined } },
    // A notice that is not a function is refused beside an exact resume.
    { workspace: harness.workspace, backend: "claude", nativeResumeConversationId: uuid, claudeRestoreWait: {} as { onWaiting: () => void } },
  ];
  try {
    for (const options of refuse) {
      await assert.rejects(harness.manager.create(options), /restore wait/u);
    }
    assert.deepEqual(harness.manager.list(), [], "a refused option posts no row");
    assert.equal(harness.spawned.length, 0, "and spawns nothing");
    assert.equal(providerCalls, 0, "and never reaches the provider");

    // Admitted: the notice and THIS row's own signal are the only things that
    // reach the provider.
    const created = harness.manager.create({
      workspace: harness.workspace, backend: "claude", nativeResumeConversationId: uuid,
      claudeRestoreWait: { onWaiting: () => { notices += 1; } },
    });
    for (let attempt = 0; attempt < 40 && seenSignal === undefined; attempt += 1) await sleep(5);
    assert.equal(notices, 1, "the owner's one-shot notice fired");
    assert.ok(seenSignal !== undefined, "the request carried a cancellation signal");
    assert.equal(seenSignal.aborted, false, "the wait is live while the row is starting");
    assert.equal(harness.manager.list().length, 1, "the waiting row is an ordinary managed row");
    assert.equal(harness.manager.list()[0]?.lifecycle, "starting");
    assert.equal(harness.spawned.length, 0, "and nothing has been spawned yet");

    // Teardown cancels the outstanding wait; the late answer spawns nothing.
    await harness.manager.dispose();
    assert.equal(seenSignal.aborted, true, "teardown aborts this row's own wait");
    releaseProvider();
    await created.catch(() => undefined);
    assert.equal(harness.spawned.length, 0, "a provider that answers after teardown spawns nothing");
    const rows = harness.manager.list();
    assert.ok(rows.every((row) => row.lifecycle !== "alive"), "and no row is reported alive");
  } finally {
    releaseProvider();
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("clone refusal, revoked authority and Stop never reach provider launch", async t => {
  const harness = makeNativeHarness("clone-fences");
  const createWorkspace = { clone: { url: "git@host:team/repo" } };
  const workspace = harness.workspace;
  const request = { workspace, backend: "claude" as const, createWorkspace };
  let mode = "failure";
  let current = true;
  t.mock.method(workspaceClone, "prepareWorkspaceClone", async (_path: string, _request: unknown, signal: AbortSignal) => {
    if (mode === "failure") return { ok: false, reason: "git" };
    if (mode === "revoke") current = false;
    if (mode === "stop") await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return { ok: true, workspace };
  });
  try {
    await assert.rejects(harness.manager.create({ ...request, nativeResumeConversationId: randomUUID() }));
    for (mode of ["failure", "revoke", "stop"]) {
      current = true;
      const pending = harness.manager.create(request, { cloneStillAuthorized: () => current });
      if (mode === "stop") {
        const row = harness.manager.list().find(row => row.lifecycle === "starting")!;
        assert.equal((await harness.manager.stop(row.id, { confirmed: false })).status, "confirmation-required");
        await harness.manager.stop(row.id, { confirmed: true });
      }
      const row = viewOf(harness.manager, await pending);
      assert.equal(row.lifecycle, "error");
      assert.equal(row.cloneFailure, mode === "failure" ? "git" : "cancelled");
      assert.doesNotMatch(row.error!, /git@host/);
    }
    assert.equal(harness.spawned.length, 0);
    assert.equal(harness.providerCalls.length, 0);
    assert.equal(harness.registrar.requests.length, 0);
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("a lost authorization aborts an in-progress checkout without waiting for Git", async t => {
  const harness = makeNativeHarness("clone-revocation");
  let current = true;
  let aborted = false;
  t.mock.method(workspaceClone, "prepareWorkspaceClone", async (_path: string, _request: unknown, signal: AbortSignal) => {
    current = false;
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 5000);
      signal.addEventListener("abort", () => {
        aborted = true;
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
    return { ok: false, reason: "cancelled" };
  });
  try {
    const id = await harness.manager.create({
      workspace: harness.workspace, createWorkspace: { clone: { url: "git@host:project" } },
    }, { cloneStillAuthorized: () => current });
    assert.equal(aborted, true);
    assert.equal(viewOf(harness.manager, id).cloneFailure, "cancelled");
    assert.equal(harness.spawned.length, 0);
  } finally {
    await disposeInstanceManager(harness.manager);
    rmSync(harness.root, { recursive: true, force: true });
  }
});

test("New Session clones over HTTPS with host Git and launches at the checkout root", { timeout: 60_000 }, async () => {
  const harness = makeNativeHarness("https-clone");
  const savedEnv = { ...process.env };
  let server: import("node:https").Server | undefined;
  try {
    // A private CA file and a read-only, in-memory dumb HTTP remote. No
    // credential helper or rewrite from the caller's personal config is used.
    await import("reflect-metadata");
    const x509 = await import("@peculiar/x509");
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: randomBytes(16).toString("hex"), name: "CN=localhost", keys,
      notBefore: new Date(Date.now() - 60_000), notAfter: new Date(Date.now() + 3600_000),
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      extensions: [new x509.SubjectAlternativeNameExtension([{ type: "ip", value: "127.0.0.1" }])],
    }, crypto as unknown as Parameters<typeof x509.X509CertificateGenerator.createSelfSigned>[1]);
    const pem = cert.toString("pem");
    const key = createPrivateKey({ key: Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
      format: "der", type: "pkcs8" });
    const ca = join(harness.root, "ca.pem");
    writeFileSync(ca, pem);
    const config = join(harness.root, "gitconfig");
    for (const k of Object.keys(process.env)) if (/^(GIT_|https?_proxy$|all_proxy$)/i.test(k)) delete process.env[k];
    Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: config, NO_PROXY: "127.0.0.1" });
    const repo = harness.workspace;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, timeout: 10_000, stdio: "pipe" });
    git("config", "--file", config, "http.sslCAInfo", ca);
    git("init", "--initial-branch=trunk");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(repo, "message"), "from Git");
    git("add", "message");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "fixture");
    git("tag", "v1");
    git("update-server-info");
    const files = new Map<string, Buffer>();
    const add = (name: string) => files.set("/repo.git/" + name, readFileSync(join(repo, ".git", name)));
    add("HEAD");
    add("info/refs");
    for (const name of readdirSync(join(repo, ".git", "objects"), { recursive: true, encoding: "utf8" })) {
      const object = name.replaceAll("\\", "/");
      if (/^[0-9a-f]{2}\/[0-9a-f]+$/.test(object)) add("objects/" + object);
    }
    server = createServer({ key: key.export({ format: "pem", type: "pkcs8" }), cert: pem }, (req, res) => {
      const file = files.get(req.url!.split("?")[0]);
      res.writeHead(file ? 200 : 404, { "Content-Type": "text/plain" });
      res.end(file);
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = "https://127.0.0.1:" + address.port + "/repo.git";
    for (const backend of [undefined, "claude", "codex"] as const) {
      const workspace = join(harness.root, "clone 日本語", backend ?? "pi");
      const clone = backend === "claude" ? { url, branch: "v1" } : { url };
      if (backend === "codex") mkdirSync(workspace);
      const id = await harness.manager.create({ workspace, backend, createWorkspace: { clone } }, { refuseMissingWorkspace: true });
      const row = viewOf(harness.manager, id);
      assert.equal(row.lifecycle, "alive", row.error);
      const descriptor = lastPty(harness).spawnDescriptor;
      assert.equal(row.workspace, realpathSync(workspace));
      assert.equal(descriptor.cwd, row.workspace);
      assert.equal(descriptor.env.PWD, row.workspace);
      assert.equal(readFileSync(join(workspace, "message"), "utf8"), "from Git");
      const head = readFileSync(join(workspace, ".git", "HEAD"), "utf8").trim();
      if (backend === "claude") assert.match(head, /^[0-9a-f]{40,64}$/);
      else assert.equal(head, "ref: refs/heads/trunk");
      const refused = await harness.manager.create({ workspace, backend, createWorkspace: { clone } });
      assert.equal(viewOf(harness.manager, refused).cloneFailure, "git");
      assert.equal(readFileSync(join(workspace, "message"), "utf8"), "from Git");
    }
    assert.equal(harness.spawned.length, 3);

    const missingBranch = await harness.manager.create({
      workspace: join(harness.root, "clone 日本語", "missing-branch"),
      createWorkspace: { clone: { url, branch: "absent" } },
    });
    assert.equal(viewOf(harness.manager, missingBranch).cloneFailure, "git");
    assert.equal(harness.spawned.length, 3, "a failed Git command never launches a child");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    try {
      await harness.manager.dispose();
    } finally {
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server!.close(() => resolve()));
      }
    }
    rmSync(harness.root, { recursive: true, force: true });
  }
});
