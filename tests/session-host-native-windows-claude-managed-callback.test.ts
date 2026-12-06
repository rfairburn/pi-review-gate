/**
 * #911/#912 native Windows Claude callback — the single managed route.
 *
 * Native Windows Claude has exactly one callback and continuity path: the
 * ordinary ConPTY launch whose provider published the seed-bound protected
 * managed route (`claudeAttachRouting.windowsManaged`). Its authenticated root
 * hook announces the exact daemon pipe, and the direct Node pipe sender writes
 * each callback once. The former PowerShell launch/callback supervisor (#682)
 * is gone: no option, selection, adapter, or alternate sender exists.
 *
 * These tests compose the REAL {@linkcode InstanceManager} with portable fakes
 * only: a synthetic PTY, a fake hook registrar that captures the authenticated
 * event handlers, a synthetic Claude observer, and a minimal managed MCP lane
 * owner. The Windows host is simulated through the existing platform seams.
 *
 * EVIDENCE SCOPE: manager-side admission, binding, and refusal. Nothing real
 * is spawned, no pipe or provider is contacted, and no credential is used. The
 * managed-bind case runs only on win32 because the host mints the native pipe
 * sender there; it never dials that pipe. The
 * launcher-side route admission (fresh, exact saved-slot Attach/Resume, and
 * their refusals) is covered by session-host-native-cli-windows-attach-route-launch.
 */

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  InstanceManager,
  __test,
  type InstanceManagerOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
  type NativeStatusObserver,
  type NativeStatusObserverContext,
  type StatusRegistrar,
} from "../src/session-host/instances";
import type { NativeHookSourceHandlers } from "../src/session-host/broker";
import type { NativeHookBootstrap, NativeHookEvent } from "../src/session-host/native-hook-protocol";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import { setClaudeInboxPlatformForTests } from "../src/session-host/native-claude-inbox-delivery";
import { selectWindowsClaudeDaemonInboxAnnouncement } from "../src/session-host/native-windows-claude-daemon-inbox-announcement";
import { CLAUDE_INBOX_SOCKET_ENV, CLAUDE_INBOX_TOKEN_ENV } from "../src/session-host/native-claude-inbox-announcement";
import type { NativeMcpToolEndpoint } from "../src/session-host/native-mcp-stdio";

const TARGET_PATH = String.raw`C:\Program Files\Claude\claude.exe`;
const SUPPORTED = "2.1.337";
const SESSION_A = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const SESSION_B = "8e7d6c5b-4a39-4281-b7c6-d5e4f3a2b1c0";

/* -------------------------------------------------------------- fake PTY */

class SpyPty implements InstancePty {
  static #nextPid = 890_000;
  readonly pid: number;
  readonly spawnDescriptor: InstanceSpawnDescriptor;
  cols: number;
  rows: number;
  exited = false;
  readonly #exitListeners: ((event: { exitCode: number; signal?: number }) => void)[] = [];

  constructor(descriptor: InstanceSpawnDescriptor) {
    this.pid = SpyPty.#nextPid += 1;
    this.spawnDescriptor = descriptor;
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
  }

  onData(_listener: (data: string) => void): { dispose(): void } { return { dispose: () => undefined }; }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exitListeners.push(listener);
    return { dispose: () => undefined };
  }
  on(_eventName: "error", _listener: (error: Error) => void): void { /* unused */ }
  removeListener(_eventName: "error", _listener: (error: Error) => void): void { /* unused */ }
  write(_data: string | Buffer): void { /* unused */ }
  resize(cols: number, rows: number): void { this.cols = cols; this.rows = rows; }
  pause(): void { /* unused */ }
  resume(): void { /* unused */ }
  kill(_signal?: string): void { this.emitExit(0); }
  emitExit(exitCode: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener({ exitCode });
  }
}

/* --------------------------------------------------------------- observer */

/** Accepts identity like the real Claude observer: a root SessionStart in the row's workspace. */
class SpyObserver implements NativeStatusObserver {
  constructor(readonly context: NativeStatusObserverContext) {}
  acceptHook(event: NativeHookEvent): void {
    if (event.agent_id !== undefined) return;
    if (event.hook_event_name === "SessionStart" && typeof event.session_id === "string"
      && typeof event.cwd === "string" && existsSync(event.cwd) && realpathSync(event.cwd) === this.context.workspace) {
      this.context.emitConversationIdentity?.(event.session_id);
    }
  }
  acceptFailure(): void { /* unused */ }
  dispose(): void { /* unused */ }
}

class RecordingPiRegistrar implements StatusRegistrar {
  register(instanceId: string, _handlers: InstanceStatusHandlers): InstanceStatusRegistration {
    return {
      bootstrap: { version: 1, socketPath: `/synthetic/pi/${instanceId}.sock`, token: randomBytes(32).toString("hex"), instanceId, generation: randomUUID() },
      release: () => undefined,
    };
  }
}

/** A minimal managed MCP lane owner: registers, never dispatches a tool here. */
function laneOwner(): NonNullable<InstanceManagerOptions["nativeMcpLane"]> {
  const connection = Object.freeze({ relay: "synthetic-live-connection" });
  return {
    serverName: `pi_review_gate_${"0123456789abcdef".repeat(2)}`,
    registrar: {
      registerNativeMcpSource: (instanceId: string, backend: NativeCliBackend, _endpoint: NativeMcpToolEndpoint) => ({
        bootstrap: {
          version: 1,
          type: "native_mcp_bootstrap",
          socketPath: `/synthetic/native-mcp/${instanceId}.sock`,
          generation: randomUUID(),
          instanceId,
          backend,
          token: randomBytes(32).toString("hex"),
        },
        release: () => undefined,
        liveConnection: () => connection,
      }),
    },
    delegate: { listTools: async () => [], callTool: async () => undefined },
  } as unknown as NonNullable<InstanceManagerOptions["nativeMcpLane"]>;
}

/* ----------------------------------------------------------------- harness */

interface HarnessOptions {
  /** Whether the provider published the managed Windows route for this launch. */
  readonly windowsManaged: boolean;
  /** Whether the host supplies a roster slot (default: same as `windowsManaged`). */
  readonly slot?: boolean;
  /** The host platform both seams see (default win32). */
  readonly platform?: NodeJS.Platform;
  /** Extra (legacy, now unknown) manager options, passed through untyped. */
  readonly extraOptions?: Record<string, unknown>;
}

interface Harness {
  readonly workspace: string;
  readonly manager: InstanceManager;
  readonly spawned: SpyPty[];
  readonly providerRequests: NativeCliLaunchRequest[];
  readonly hookHandlers: Map<string, NativeHookSourceHandlers>;
  dispose(): Promise<void>;
}

const roots = new Set<string>();

function makeHarness(options: HarnessOptions): Harness {
  const platform = options.platform ?? "win32";
  __test.setShutdownPlatform(platform);
  setClaudeInboxPlatformForTests(platform);
  const root = realpathSync(mkdtempSync(join(tmpdir(), ".prg-wmc-")));
  roots.add(root);
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// Synthetic fixture; never imported.\n", "utf8");
  const piExecutable = join(root, "bin", "mock-pi");
  mkdirSync(join(piExecutable, ".."), { recursive: true });
  writeFileSync(piExecutable, "#!/usr/bin/env node\n", "utf8");
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  for (const dir of [agentDir, workspace]) mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), PI_CODING_AGENT_DIR: agentDir };

  const spawned: SpyPty[] = [];
  const providerRequests: NativeCliLaunchRequest[] = [];
  const hookHandlers = new Map<string, NativeHookSourceHandlers>();
  const slot = options.slot ?? options.windowsManaged;

  const managerOptions: InstanceManagerOptions = {
    packageRoot,
    piExecutable,
    statusRegistrar: new RecordingPiRegistrar(),
    env,
    args: [],
    nativeCliLaunch: (backend: NativeCliBackend, request: NativeCliLaunchRequest) => {
      providerRequests.push(request);
      const nativeHook = request.nativeHook === undefined ? undefined : {
        observation: "prepared", backend, route: "claude-settings-file", args: [], environment: {},
        lease: { root: null, cleanup: async () => ({ removed: [], preserved: [] }) },
      };
      const nativeMcp = request.nativeMcp === undefined ? undefined : {
        mcp: "prepared", backend, route: "claude-mcp-config-file", placement: "claude-tui",
        serverName: request.nativeMcp.serverName, args: [], lease: { cleanup: async () => undefined },
      };
      // Every eligibility fact the removed supervisor used to require: a verified
      // supported receipt of the exact direct `.exe`, the prepared root hook, and
      // the kept managed MCP lane. Only the managed route decides callbacks now.
      const claudeInboxCompatibility = request.claudeInboxCompatibility !== true ? undefined
        : Object.freeze({ compatibility: "verified", version: SUPPORTED });
      return {
        file: TARGET_PATH,
        args: ["--interactive"],
        env: { PATH: "/synthetic/bin", HOME: env.HOME },
        cwd: request.workspace,
        ...(nativeHook === undefined ? {} : { nativeHook: nativeHook as unknown as NativeCliLaunchDescriptor["nativeHook"] }),
        ...(nativeMcp === undefined ? {} : { nativeMcp: nativeMcp as unknown as NativeCliLaunchDescriptor["nativeMcp"] }),
        ...(options.windowsManaged ? { claudeAttachRouting: {
          launchId: "ab".repeat(16), conversationId: SESSION_A, attached: false, windowsManaged: true as const,
          refresh: async () => undefined, publish: async () => true,
        } } : {}),
        ...(claudeInboxCompatibility === undefined ? {} : {
          claudeInboxCompatibility: claudeInboxCompatibility as NativeCliLaunchDescriptor["claudeInboxCompatibility"],
        }),
      } satisfies NativeCliLaunchDescriptor;
    },
    nativeHookRegistrar: {
      registerNativeHookSource: (instanceId, backend, handlers) => {
        hookHandlers.set(instanceId, handlers);
        const bootstrap: NativeHookBootstrap = {
          version: 1,
          socketPath: `/synthetic/native/${instanceId}.sock`,
          generation: randomUUID(),
          instanceId,
          backend,
          token: randomBytes(32).toString("hex"),
        };
        return { bootstrap, release: () => undefined };
      },
    },
    nativeStatusObserverFactory: (context: NativeStatusObserverContext) => new SpyObserver(context),
    nativeClaudeInbox: true,
    nativeClaudeInboxRequiresMcpLane: true,
    ...(slot ? { claudeAttachSlot: () => "exact-managed-slot" } : {}),
    nativeMcpLane: laneOwner(),
    ptyFactory: (descriptor) => {
      const pty = new SpyPty(descriptor);
      spawned.push(pty);
      return pty;
    },
    ...(options.extraOptions ?? {}),
  };
  const manager = new InstanceManager(managerOptions);
  return {
    workspace: realpathSync(workspace),
    manager,
    spawned,
    providerRequests,
    hookHandlers,
    async dispose(): Promise<void> {
      try {
        await manager.dispose();
      } catch {
        // Contained.
      }
      __test.setShutdownPlatform(undefined);
      setClaudeInboxPlatformForTests(undefined);
      rmSync(root, { recursive: true, force: true });
      roots.delete(root);
      assert.equal(existsSync(root), false, "the private fixture root is removed");
    },
  };
}

function handlers(h: Harness, id: string): NativeHookSourceHandlers {
  const found = h.hookHandlers.get(id);
  assert.ok(found, "the row registered one native hook source");
  return found;
}

function rootStart(h: Harness, id: string, session: string): void {
  handlers(h, id).onEvent({
    backend: "claude", hook_event_name: "SessionStart", session_id: session, cwd: h.workspace, source: "startup",
  } as NativeHookEvent);
}

function offerDaemon(h: Harness, id: string, session: string): void {
  const candidate = selectWindowsClaudeDaemonInboxAnnouncement("claude", {
    hook_event_name: "SessionStart", session_id: session,
  }, {
    [CLAUDE_INBOX_SOCKET_ENV]: String.raw`\\.\pipe\LOCAL\prg-test-daemon`,
    [CLAUDE_INBOX_TOKEN_ENV]: "synthetic-test-credential",
  }, "win32");
  assert.ok(candidate, "the synthetic announcement is well formed");
  const accept = handlers(h, id).onWindowsClaudeDaemonInboxAnnouncement;
  assert.equal(typeof accept, "function");
  accept!(candidate);
}

async function settleIo(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------- tests */

test("an ordinary Windows managed Claude row binds only the authenticated exact daemon announcement", {
  skip: process.platform !== "win32",
}, async (t) => {
  const h = makeHarness({ windowsManaged: true });
  t.after(() => h.dispose());
  const id = await h.manager.create({ workspace: h.workspace, backend: "claude" });
  assert.equal(h.spawned.length, 1, "one ordinary ConPTY child");
  assert.equal(h.spawned[0]!.spawnDescriptor.file, TARGET_PATH, "the provider's exact direct target, no wrapper");
  assert.ok(h.providerRequests[0]!.claudeAttachRouting !== undefined, "the request named the exact roster slot");

  offerDaemon(h, id, SESSION_A);
  assert.equal(h.manager.nativeClaudeInboxSender(id), undefined, "an announcement with no proved root is not a binding");
  rootStart(h, id, SESSION_A);
  offerDaemon(h, id, SESSION_B);
  assert.equal(h.manager.nativeClaudeInboxSender(id), undefined, "the exact root may not lend its binding to another UUID");
  offerDaemon(h, id, SESSION_A);
  const sender = h.manager.nativeClaudeInboxSender(id);
  assert.ok(sender);
  assert.equal(sender.conversationId, SESSION_A);
  assert.equal(sender.isCurrent(), true);
  assert.equal(h.manager.nativeManagedClaudeInboxSender(id, SESSION_B), undefined, "no successor privilege for another UUID");
  h.spawned[0]!.emitExit(0);
  assert.equal(sender.isCurrent(), false);
  assert.equal(h.manager.nativeClaudeInboxSender(id), undefined);
});

test("a Windows row without the managed route keeps the ordinary direct spawn and never gets a callback sender", async () => {
  // Every fact the removed supervisor admitted on (verified receipt of a direct
  // `.exe`, prepared root hook, kept managed MCP lane) is present; only the
  // managed route is missing, as for a launch with no roster slot.
  for (const slot of [false, true]) {
    const h = makeHarness({ windowsManaged: false, slot });
    try {
      const id = await h.manager.create({ workspace: h.workspace, backend: "claude" });
      assert.equal(h.manager.list()[0]!.lifecycle, "alive", `slot=${slot}: the ordinary launch still runs`);
      assert.equal(h.spawned.length, 1, `slot=${slot}: exactly one ordinary child`);
      assert.equal(h.spawned[0]!.spawnDescriptor.file, TARGET_PATH, `slot=${slot}: the provider's exact target`);
      assert.deepEqual([...h.spawned[0]!.spawnDescriptor.args], ["--interactive"], `slot=${slot}: the provider's exact argv`);
      assert.equal(h.providerRequests[0]!.claudeInboxCompatibility, true, `slot=${slot}: eligibility was requested`);
      assert.deepEqual(h.manager.nativeClaudeInboxSenderLoss(id), { reason: "inbox-revoked" },
        `slot=${slot}: the verified receipt never becomes a sender transport`);

      rootStart(h, id, SESSION_A);
      offerDaemon(h, id, SESSION_A);
      await settleIo();
      assert.equal(h.manager.nativeClaudeInboxSender(id), undefined, `slot=${slot}: no callback sender`);
      assert.equal(h.manager.nativeManagedClaudeInboxSender(id, SESSION_A), undefined, `slot=${slot}: no managed sender`);
      assert.equal(h.manager.nativeManagedClaudeInboxSender(id, SESSION_B), undefined, `slot=${slot}: no successor sender`);
      h.spawned[0]!.emitExit(0);
      await settleIo();
      assert.equal(h.manager.closeExited(id), true, `slot=${slot}: the exited row is ordinary`);
    } finally {
      await h.dispose();
    }
  }
});

test("a leftover PowerShell supervisor option is inert: no selection, no second process, no sender", async () => {
  const selections: unknown[] = [];
  const legacy = {
    nativeWindowsClaudeCustody: {
      callbackOnly: true,
      select: (request: unknown) => {
        selections.push(request);
        return { powershellPath: String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, spawnSupervisor: () => { throw new Error("never"); } };
      },
    },
  };
  for (const windowsManaged of [false, true]) {
    const h = makeHarness({ windowsManaged, extraOptions: legacy });
    try {
      const id = await h.manager.create({ workspace: h.workspace, backend: "claude" });
      assert.equal(h.spawned.length, 1, `managed=${windowsManaged}: one ordinary child`);
      assert.equal(h.spawned[0]!.spawnDescriptor.file, TARGET_PATH, `managed=${windowsManaged}: never PowerShell`);
      if (!windowsManaged) {
        rootStart(h, id, SESSION_A);
        await settleIo();
        assert.equal(h.manager.nativeClaudeInboxSender(id), undefined, "no alternate Windows sender exists");
      }
      h.spawned[0]!.emitExit(0);
      await settleIo();
      assert.equal(h.spawned.length, 1, `managed=${windowsManaged}: no second process at exit either`);
    } finally {
      await h.dispose();
    }
  }
  assert.deepEqual(selections, [], "the removed composition is never consulted");
});

test("a non-Windows host keeps its own inbox path untouched", async (t) => {
  const h = makeHarness({ windowsManaged: false, platform: "linux" });
  t.after(() => h.dispose());
  const id = await h.manager.create({ workspace: h.workspace, backend: "claude" });
  assert.equal(h.spawned[0]!.spawnDescriptor.file, TARGET_PATH);
  assert.equal(typeof handlers(h, id).onClaudeInboxAnnouncement, "function", "the Linux announcement path is still registered");
  assert.notDeepEqual(h.manager.nativeClaudeInboxSenderLoss(id), { reason: "inbox-revoked" },
    "the Windows-only revocation never applies off Windows");
});
