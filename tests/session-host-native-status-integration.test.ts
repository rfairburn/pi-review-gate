/**
 * End-to-end synthetic integration for the LANDED native status pipeline
 * (issue #277 activation slice).
 *
 * One stretch of this file exercises the real components together, in process:
 * the REAL {@link InstanceManager}, the REAL local {@link createStatusBroker}
 * listener on a REAL bound Unix socket, the REAL
 * {@link createNativeStatusObserver} factory with the REAL acquisition
 * controllers behind it, the REAL {@link runNativeHookRelay} entrypoint and the
 * REAL closed hook protocol/codec, and a REAL owned temporary provider JSONL
 * file that the controllers watch and read.
 *
 * What stays synthetic, on purpose: every child is a fake PTY, every launch
 * descriptor comes from a fake provider (which retains the request's
 * `nativeHook.bootstrap` faithfully and returns a `prepared` outcome carrying a
 * lease it owns), and the relay runs IN-PROCESS with a fixture environment that
 * carries only this run's own bootstrap. No real Claude or Codex binary, no
 * provider authentication, configuration, model, or permission state, no real
 * `Main`, no role-environment clearing, and no Windows ConPTY path. Live
 * provider delivery and runtime clipboard are therefore NOT claimed here.
 * One retirement case is additionally scheduled natively on the Windows CI
 * stop ladder (#833) with every child still a fake PTY: no ConPTY and no
 * real provider binary there either. What is claimed is that the landed
 * pieces behave as one pipeline when the owner arms them.
 */

import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test, { afterEach } from "node:test";

import {
  createStatusBroker,
  type NativeHookStatusBroker,
} from "../src/session-host/broker";
import {
  InstanceManager,
  type CreateInstanceOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type NativeCliLaunch,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
  type NativeInstanceView,
  type StatusRegistrar,
} from "../src/session-host/instances";
import { createNativeStatusObserver, createNativeStatusObserverFactory } from "../src/session-host/native-observer-factory";
import type {
  NativeHookArtifactCleanup,
  NativeHookArtifactLease,
} from "../src/session-host/native-hook-launch-prep";
import {
  NATIVE_HOOK_BOOTSTRAP_ENV,
  encodeNativeHookBootstrapEnv,
  nativeHookMonotonicMs,
  type NativeHookBootstrap,
} from "../src/session-host/native-hook-protocol";
import { runNativeHookRelay, type NativeHookRelayOutcome } from "../src/session-host/native-hook-relay";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";

/* ----------------------------------------------------------------- fixtures */

const SECRET_PROMPT = "SECRET-PROMPT-TEXT";
const SECRET_TOOL_INPUT = "SECRET-TOOL-INPUT-JSON";
const SECRET_AGENT_MESSAGE = "SECRET-LAST-AGENT-MESSAGE";
const SECRET_DECLINE_TEXT = "SECRET-DECLINED-QUESTION-RESULT-TEXT";

const ownedDirectories: string[] = [];
/** Any broker still listening when a test ends would hold the runner open. */
const openBrokers = new Set<NativeHookStatusBroker>();

afterEach(async () => {
  for (const broker of [...openBrokers]) {
    try {
      await broker.dispose();
    } catch {
      // A broker's own teardown refusal cannot mask a test assertion.
    }
    openBrokers.delete(broker);
  }
  // Only directories this file created are removed; nothing provider-owned is.
  for (const dir of ownedDirectories.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Cleanup never masks an assertion; an owned tree that survived is reported
      // by the harness's own leak check, not by a thrown teardown.
    }
  }
});

/**
 * An owned, SHORT root: the broker's Unix socket path has a tight OS bound, and
 * it creates its own private transport directory below whatever root is given.
 * Test-specific trees therefore live as subdirectories of this one.
 */
function makeOwnedRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prg-ns-")));
  ownedDirectories.push(root);
  return root;
}

/** The inert gate-package fixture the manager expects; never imported or run. */
function makePackageFixture(root: string): { packageRoot: string; piExecutable: string; home: string; agentDir: string } {
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src", "session-host"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// Synthetic gate-extension fixture.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "reporter.js"), "// Synthetic reporter fixture.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "bootstrap-preload.js"), "// Synthetic inert preload fixture.\n", "utf8");
  const piExecutable = join(root, "bin", "mock-pi");
  mkdirSync(join(piExecutable, ".."), { recursive: true });
  writeFileSync(piExecutable, "#!/usr/bin/env node\n\"use strict\";\n", "utf8");
  chmodSync(piExecutable, 0o755);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const agentDir = join(root, "native-agent");
  mkdirSync(agentDir, { recursive: true });
  return { packageRoot, piExecutable, home, agentDir };
}

/**
 * A fake PTY that records the real argument list of every kill() call and
 * settles on its actual owner's operation: the SIGTERM grace fallback on
 * POSIX, and - only where the case opted this exact PTY in just before its
 * stop - the zero-argument owned-handle force on Windows.
 */
class FakePty implements InstancePty {
  static #nextPid = 780_000;
  readonly pid: number;
  cols: number;
  rows: number;
  readonly spawnDescriptor: InstanceSpawnDescriptor;
  /**
   * The exact argument list of every kill() call, never a synthesized
   * signal name: [] is the zero-argument Windows owned-handle force,
   * [undefined] an explicit undefined argument, and POSIX records the
   * signal string the manager actually passed.
   */
  readonly killArguments: (string | undefined)[][] = [];
  /**
   * Opt-in per PTY, disabled by default. Only the exact stopped row of the
   * Windows retirement case enables this just before its stop, so that the
   * forced step's zero-argument kill() settles this fixture the way the
   * real node-pty owned-handle force settles its child. Every other PTY
   * keeps the original SIGTERM-only behavior on every platform.
   */
  exitOnZeroArgumentKill = false;
  exited = false;
  readonly #exitListeners: ((event: { exitCode: number; signal?: number }) => void)[] = [];

  constructor(descriptor: InstanceSpawnDescriptor) {
    this.pid = FakePty.#nextPid += 1;
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
    this.spawnDescriptor = descriptor;
  }

  onData(_listener: (data: string) => void): { dispose(): void } { return { dispose: () => undefined }; }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exitListeners.push(listener);
    return { dispose: () => undefined };
  }

  on(_eventName: "error", _listener: (error: Error) => void): void { /* recorded by absence */ }
  removeListener(_eventName: "error", _listener: (error: Error) => void): void { /* no-op */ }
  write(_data: string | Buffer): void { /* nothing is written to a hosted row here */ }
  resize(_columns: number, _rows: number): void { /* not exercised */ }
  pause(): void { /* not exercised */ }
  resume(): void { /* not exercised */ }

  kill(...args: (string | undefined)[]): void {
    this.killArguments.push([...args]);
    if (this.exited) return;
    // POSIX grace settles the child on SIGTERM. The Windows forced
    // owned-handle operation is kill() with no argument, but this fixture
    // settles on it only where the case opted this exact PTY in just
    // before the stop; every other PTY ignores a zero-argument kill
    // exactly as it always did.
    if (args.length === 0) {
      if (this.exitOnZeroArgumentKill) this.emitExit(1);
    } else if (args[0] === "SIGTERM") this.emitExit(143);
  }

  emitExit(exitCode: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener({ exitCode });
  }
}

/** The Pi-family registrar. A hosted provider row must never appear in it. */
class PiRegistrar implements StatusRegistrar {
  readonly requests: string[] = [];

  register(instanceId: string, _handlers: InstanceStatusHandlers): InstanceStatusRegistration {
    this.requests.push(instanceId);
    return {
      bootstrap: {
        version: 1,
        socketPath: "/synthetic/pi.sock",
        token: "0".repeat(64),
        instanceId,
        generation: "00000000-0000-4000-8000-000000000000",
      },
      release: () => undefined,
    };
  }
}

/** The staged-artifact handle a `prepared` launch outcome transfers to the owner. */
class OwnedLease implements NativeHookArtifactLease {
  readonly root: string;
  cleanupCount = 0;

  constructor(root: string) {
    this.root = root;
  }

  cleanup(): Promise<NativeHookArtifactCleanup> {
    this.cleanupCount += 1;
    return Promise.resolve({ removed: [this.root], preserved: [] });
  }
}

/* ------------------------------------------------------------- the harness */

interface Harness {
  readonly root: string;
  readonly workspace: string;
  readonly manager: InstanceManager;
  readonly broker: NativeHookStatusBroker;
  readonly piRegistrar: PiRegistrar;
  readonly providerRequests: { backend: NativeCliBackend; request: NativeCliLaunchRequest }[];
  readonly leases: OwnedLease[];
  readonly spawned: FakePty[];
  readonly order: string[];
  /** Every row view this manager published, in the order it changed. */
  viewsOf(id: string): NativeInstanceView[];
  view(id: string): NativeInstanceView;
  /** Resolves on the first published view of `id` that satisfies `matches`. */
  waitView(id: string, matches: (view: NativeInstanceView) => boolean, what: string): Promise<NativeInstanceView>;
  /** One in-process relay delivery for one bootstrap, as the provider's hook would. */
  relay(bootstrap: NativeHookBootstrap, providerStdin: unknown): Promise<NativeHookRelayOutcome>;
  /** One raw relay delivery whose stdin is not valid provider JSON. */
  relayRaw(bootstrap: NativeHookBootstrap, stdinText: string): Promise<NativeHookRelayOutcome>;
  create(backend: NativeCliBackend): Promise<string>;
  dispose(): Promise<void>;
}

async function makeHarness(claudeStatusLine = false): Promise<Harness> {
  const root = makeOwnedRoot();
  const { packageRoot, piExecutable, home, agentDir } = makePackageFixture(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });

  const broker = await createStatusBroker({ socketRoot: root });
  openBrokers.add(broker);
  const piRegistrar = new PiRegistrar();
  const providerRequests: Harness["providerRequests"] = [];
  const leases: OwnedLease[] = [];
  const spawned: FakePty[] = [];
  const order: string[] = [];
  const published = new Map<string, NativeInstanceView[]>();
  const waiters: { id: string; matches: (view: NativeInstanceView) => boolean; resolve: (view: NativeInstanceView) => void }[] = [];

  // The fake interactive provider behaves like the real launcher adapter: it
  // retains the request's bootstrap, and when one was armed it composes the
  // prepared args/environment into the descriptor and hands back the lease it
  // staged, so the owner - not this fake - decides when those files go away.
  const provider: NativeCliLaunch = (backend, request): NativeCliLaunchDescriptor => {
    order.push("provider");
    providerRequests.push({ backend, request: { ...request, env: { ...request.env } } });
    const bootstrap = request.nativeHook?.bootstrap;
    const lease = bootstrap === undefined ? undefined : new OwnedLease(join(root, `staged-${backend}`));
    if (lease !== undefined) leases.push(lease);
    const env: NodeJS.ProcessEnv = { ...request.env, HOME: home, PATH: "/usr/bin:/bin" };
    const args = ["--interactive"];
    if (bootstrap !== undefined && lease !== undefined) {
      env[NATIVE_HOOK_BOOTSTRAP_ENV] = "<prepared-by-this-launch>";
      args.push("--hooks-file", lease.root);
    }
    const descriptor: NativeCliLaunchDescriptor = {
      file: `/synthetic/bin/${backend}`,
      args,
      env,
      cwd: request.workspace,
      ...(bootstrap === undefined || lease === undefined
        ? {}
        : {
          nativeHook: {
            observation: "prepared" as const,
            backend,
            route: backend === "claude" ? "claude-settings-file" as const : "codex-session-start" as const,
            args: ["--hooks-file", lease.root],
            environment: { [NATIVE_HOOK_BOOTSTRAP_ENV]: "<prepared-by-this-launch>" },
            ...(request.nativeHook?.claudeStatusLine === true ? { claudeStatusLinePrepared: true as const } : {}),
            lease,
          },
        }),
    };
    return descriptor;
  };

  const manager = new InstanceManager({
    packageRoot,
    piExecutable,
    statusRegistrar: piRegistrar,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: agentDir },
    args: [],
    nativeCliLaunch: provider,
    // The two optional owner-side seams, exactly as a hosting Main supplies them.
    nativeHookRegistrar: broker,
    nativeStatusObserverFactory: claudeStatusLine
      ? createNativeStatusObserverFactory({ claudeStatusLine: true })
      : createNativeStatusObserver,
    onChange: (id) => {
      const view = manager.list().find((candidate) => candidate.id === id);
      if (view === undefined) return;
      const history = published.get(id) ?? [];
      history.push(view);
      published.set(id, history);
      for (const waiter of waiters.filter((candidate) => candidate.id === id && candidate.matches(view))) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(view);
      }
    },
    ptyFactory: (descriptor) => {
      order.push("spawn");
      const pty = new FakePty(descriptor);
      spawned.push(pty);
      return pty;
    },
  });

  const latest = (id: string): NativeInstanceView => {
    const view = manager.list().find((candidate) => candidate.id === id);
    assert.ok(view, "the owned row exists");
    return view;
  };

  return {
    root,
    workspace,
    manager,
    broker,
    piRegistrar,
    providerRequests,
    leases,
    spawned,
    order,
    viewsOf: (id) => [latest(id), ...(published.get(id) ?? [])],
    view: latest,
    waitView: (id, matches, what) => new Promise<NativeInstanceView>((resolve, reject) => {
      const current = latest(id);
      if (matches(current)) return resolve(current);
      const timer = setTimeout(() => {
        reject(new Error(`timed out waiting for ${what}; latest view: ${JSON.stringify(latest(id))}`));
      }, 5000);
      timer.unref?.();
      waiters.push({
        id,
        matches,
        resolve: (view) => { clearTimeout(timer); resolve(view); },
      });
    }),
    relay: (bootstrap, providerStdin) => runNativeHookRelay({
      env: { [NATIVE_HOOK_BOOTSTRAP_ENV]: encodeNativeHookBootstrapEnv(bootstrap) },
      stdin: Readable.from([Buffer.from(JSON.stringify(providerStdin), "utf8")]),
    }),
    relayRaw: (bootstrap, stdinText) => runNativeHookRelay({
      env: { [NATIVE_HOOK_BOOTSTRAP_ENV]: encodeNativeHookBootstrapEnv(bootstrap) },
      stdin: Readable.from([Buffer.from(stdinText, "utf8")]),
    }),
    create: (backend) => manager.create({ workspace, backend } as CreateInstanceOptions),
    dispose: async () => { await disposeInstanceManager(manager); openBrokers.delete(broker); await broker.dispose(); },
  };
}

/** The bootstrap this row's own launch was armed with. */
function bootstrapOf(harness: Harness, index = 0): NativeHookBootstrap {
  const bootstrap = harness.providerRequests[index]?.request.nativeHook?.bootstrap;
  assert.ok(bootstrap, "the armed launch carries its own fresh bootstrap");
  return bootstrap;
}

/** One provider transcript file inside this harness's owned tree. */
function transcriptFile(harness: Harness, name: string): string {
  const dir = join(harness.root, "transcripts");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, "", "utf8");
  return path;
}

const claudeHook = (
  transcript: string,
  sessionId: string,
  hookEventName: string,
  extra: Record<string, unknown> = {},
) => ({
  hook_event_name: hookEventName,
  session_id: sessionId,
  transcript_path: transcript,
  // Real provider payloads carry these; the closed sanitizer must drop them.
  prompt: SECRET_PROMPT,
  tool_input: { command: SECRET_TOOL_INPUT },
  ...extra,
});

const claudeSummaryRow = (fields: Record<string, unknown> = {}) => `${JSON.stringify({
  type: "system",
  subtype: "stop_hook_summary",
  hookEventName: "Stop",
  isSidechain: false,
  preventedContinuation: true,
  hookErrors: [],
  hookAdditionalContext: [],
  ...fields,
})}\n`;

/**
 * The persisted ROOT tool-result row of a question the user DECLINED: no
 * `toolUseResult` envelope at all, only the structured `tool_result` block inside
 * `message.content`, exactly as the provider writes it when no Post hook ran.
 */
const claudeDeclinedToolResultRow = (sessionId: string, requestId: string): string => `${JSON.stringify({
  type: "user",
  sessionId,
  isSidechain: false,
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: requestId, content: SECRET_DECLINE_TEXT, is_error: true }],
  },
  uuid: `declined-${requestId}`,
  timestamp: "2026-01-02T03:04:06.000Z",
})}\n`;

/**
 * Fixture text of one provider background completion notification. The member id
 * is the provider's own task-registry key - the same namespace a successful
 * launch result and a root membership snapshot report - and none of this text,
 * the output path, or the summary may ever resurface on a row view.
 */
const TASK_ID = "synthetic-shell-id";
const TASK_TOOL_USE_ID = "synthetic-bash-tool-id";
const TASK_OUTPUT_FILE = "/synthetic/output";
const TASK_SUMMARY = "[synthetic]";

/**
 * The provider's OWN persisted completion record for one background member: a
 * `queue-operation` `enqueue` row in this run's own root session whose `content`
 * carries the native `task-notification` envelope - the shape the installed
 * provider writes when a background job finishes, persisted BEFORE that
 * notification is handed to the model, so before any answer, decline, or next
 * prompt. Only the `task-id` and `status` tags are ever readable from it.
 */
const claudeQueuedTaskCompletionRow = (sessionId: string, taskId: string): string => `${JSON.stringify({
  type: "queue-operation",
  operation: "enqueue",
  sessionId,
  timestamp: "2026-01-02T03:04:05.000Z",
  content: [
    "<task-notification>",
    `<task-id>${taskId}</task-id>`,
    `<tool-use-id>${TASK_TOOL_USE_ID}</tool-use-id>`,
    `<output-file>${TASK_OUTPUT_FILE}</output-file>`,
    "<status>completed</status>",
    `<summary>${TASK_SUMMARY}</summary>`,
    "</task-notification>",
  ].join("\n"),
})}\n`;

test("managed Claude uses only the statusLine name for the proved restored visit, including delivery before proof", async () => {
  const harness = await makeHarness(true);
  const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const titleRow = (sessionId: string, customTitle: string) => `${JSON.stringify({ type: "custom-title", sessionId, customTitle })}\n`;
  try {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude", nativeResumeConversationId: a });
    assert.equal(harness.providerRequests[0]?.request.nativeHook?.claudeStatusLine, true);
    const bootstrap = bootstrapOf(harness);
    const transcript = transcriptFile(harness, "title-a.jsonl");
    const otherTranscript = transcriptFile(harness, "title-b.jsonl");
    appendFileSync(transcript, titleRow(a, "Private transcript title"));
    const env = { [NATIVE_HOOK_BOOTSTRAP_ENV]: encodeNativeHookBootstrapEnv(bootstrap) };
    const statusLine = (sessionId: string, name?: string) => runNativeHookRelay({
      claudeStatusLine: true, env, stdin: Readable.from([JSON.stringify({
        session_id: sessionId, session_name: name, transcript_path: transcript, prompt: SECRET_PROMPT,
      })]),
    });
    const restore = (path: string, sessionId: string) => claudeHook(path, sessionId, "SessionStart", {
      source: "resume", cwd: harness.workspace,
    });
    const orderedBootstrap = { ...bootstrap, claudeStatusLineOrdering: true as const };
    const orderedEnv = { [NATIVE_HOOK_BOOTSTRAP_ENV]: encodeNativeHookBootstrapEnv(orderedBootstrap) };
    const holdRelay = (claudeStatusLine: boolean, ordered = false) => {
      const stdin = new PassThrough();
      const outcome = runNativeHookRelay({ claudeStatusLine, env: ordered ? orderedEnv : env, stdin });
      return { finish: (record: object) => { stdin.end(JSON.stringify(record)); return outcome; } };
    };
    const advanceClock = async () => {
      const floor = nativeHookMonotonicMs();
      while (nativeHookMonotonicMs() <= floor) await delay(1);
    };

    // A callback which cannot be attributed to the expected restore earns no title.
    assert.equal((await statusLine(b, "Foreign title")).status, "accepted");
    await harness.relay(bootstrap, restore(otherTranscript, b));
    assert.equal(harness.view(id).label, "Claude");

    // The callback starts and finishes before the proving relay even begins.
    assert.equal((await statusLine(a, "Provider restored title")).status, "accepted");
    assert.equal(harness.view(id).label, "Claude", "statusLine cannot prove identity on its own");
    await advanceClock();
    const delayedRestoreTitle = holdRelay(true);
    await advanceClock();
    assert.equal((await harness.relay(bootstrap, restore(transcript, a))).status, "accepted");
    assert.equal(harness.view(id).label, "Provider restored title");
    assert.equal((await delayedRestoreTitle.finish({ session_id: a, session_name: "Restored title delivered late" })).status, "accepted");
    assert.equal(harness.view(id).label, "Restored title delivered late");
    assert.deepEqual(harness.manager.readNativeConversationIdentity(id), { targetId: "claude", conversationId: a });
    const beforeBadCallback = harness.view(id);
    await advanceClock();
    assert.equal((await statusLine(a, "Invalid\nname")).status, "accepted", "the relay withholds the title but delivers the model observation");
    assert.equal(harness.view(id).label, "Restored title delivered late");
    assert.deepEqual(harness.view(id), beforeBadCallback, "invalid statusLine metadata neither withdraws identity nor makes a status gap");

    const earlierA = holdRelay(true);
    await advanceClock();
    // The fixture has no MCP lane. Hold an independently stamped delivery from
    // the first A visit until after the second A visit has been proved and named.
    const staleEndA = holdRelay(false, true);
    const delayedEndA = holdRelay(false);
    await advanceClock();
    const delayedStartB = holdRelay(false);
    await advanceClock();
    assert.equal((await statusLine(b, "Provider B title")).status, "accepted");
    assert.equal(harness.view(id).label, "Restored title delivered late", "the successor title does not move identity");
    assert.equal((await delayedEndA.finish(claudeHook(transcript, a, "SessionEnd", { reason: "resume" }))).status, "accepted");
    assert.equal(harness.view(id).label, "Claude", "the old root ended; the successor is not yet proved");
    assert.equal((await delayedStartB.finish(restore(otherTranscript, b))).status, "accepted");
    assert.equal(harness.view(id).label, "Provider B title", "a delayed end cannot erase a newer staged title for the proved successor");
    await advanceClock();
    await statusLine(a, "Not the live root");
    assert.equal(harness.view(id).label, "Provider B title");

    await advanceClock();
    assert.equal((await harness.relay(orderedBootstrap, restore(transcript, a))).status, "accepted");
    assert.equal(harness.view(id).label, "Claude", "no title carried from the previous A visit");
    await advanceClock();
    assert.equal((await earlierA.finish({ session_id: a, session_name: "Delayed previous A" })).status, "accepted");
    assert.equal(harness.view(id).label, "Claude", "same UUID does not make an earlier visit's callback current");
    const olderRename = holdRelay(true);
    await advanceClock();
    await statusLine(a, "Newer A title");
    assert.equal((await olderRename.finish({ session_id: a, session_name: "Old A title" })).status, "accepted");
    assert.equal(harness.view(id).label, "Newer A title");
    assert.equal((await staleEndA.finish(claudeHook(transcript, a, "SessionEnd", { reason: "resume" }))).status,
      "accepted", "the authenticated end reached the observer");
    assert.equal(harness.view(id).label, "Newer A title", "an earlier A visit cannot clear the current A title");
    assert.deepEqual(harness.manager.readNativeConversationIdentity(id), { targetId: "claude", conversationId: a });

    await advanceClock();
    const titleAcrossCompact = holdRelay(true);
    await advanceClock();
    assert.equal((await harness.relay({ ...bootstrap, claudeStatusLineOrdering: true },
      claudeHook(transcript, a, "SessionStart", { source: "compact", cwd: harness.workspace }))).status, "accepted");
    assert.equal((await titleAcrossCompact.finish({ session_id: a, session_name: "Same visit across compaction" })).status, "accepted");
    assert.equal(harness.view(id).label, "Same visit across compaction");

    await advanceClock();
    const inFlightName = holdRelay(true);
    await advanceClock();
    await statusLine(a);
    await inFlightName.finish({ session_id: a, session_name: "Name from before omission" });
    assert.equal(harness.view(id).label, "Claude", "omission withdraws the title and fences earlier named callbacks");
    assert.ok(!harness.viewsOf(id).some((view) => ["Private transcript title", "Foreign title", "Delayed previous A",
      "Old A title", "Name from before omission", "Not the live root"].includes(view.label)));
    await advanceClock();
    await statusLine(a, "Current A title before end");
    assert.equal(harness.view(id).label, "Current A title before end");
    await advanceClock();
    assert.equal((await harness.relay(orderedBootstrap, claudeHook(transcript, a, "SessionEnd", { reason: "resume" }))).status, "accepted");
    assert.equal(harness.view(id).label, "Claude", "the current visit's own end withdraws its title");
    assert.deepEqual(harness.manager.readNativeConversationIdentity(id), { targetId: "claude" });
    await advanceClock();
    assert.equal((await harness.relay(orderedBootstrap, restore(transcript, a))).status, "accepted");
    await advanceClock();
    await statusLine(a, "Current A title before invalidation");
    assert.equal(harness.view(id).label, "Current A title before invalidation");
    const capture = harness.manager.nativeStatusCapture(id);
    assert.ok(capture);
    capture.invalidate();
    assert.equal((await statusLine(a, "Retired generation title")).status, "accepted", "the broker source is still registered");
    assert.equal(harness.view(id).label, "Claude", "a retired observer generation cannot project a title");
    await harness.manager.stop(id, { confirmed: true });
    assert.notEqual((await statusLine(a, "Retired run title")).status, "accepted");
    assert.equal(harness.view(id).label, "Claude");
  } finally {
    await harness.dispose();
  }
});

test("managed Claude can stage a title before the first exact startup proof", async () => {
  const harness = await makeHarness(true);
  try {
    const id = await harness.create("claude");
    const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const bootstrap = { ...bootstrapOf(harness), claudeStatusLineOrdering: true as const };
    const transcript = transcriptFile(harness, "title-startup.jsonl");
    const title = await runNativeHookRelay({
      claudeStatusLine: true,
      env: { [NATIVE_HOOK_BOOTSTRAP_ENV]: encodeNativeHookBootstrapEnv(bootstrap) },
      stdin: Readable.from([JSON.stringify({ session_id: sessionId, session_name: "Startup title" })]),
    });
    assert.equal(title.status, "accepted");
    assert.equal(harness.view(id).label, "Claude");
    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, sessionId, "SessionStart", {
      source: "startup", cwd: harness.workspace,
    }))).status, "accepted");
    assert.equal(harness.view(id).label, "Startup title");
  } finally {
    await harness.dispose();
  }
});

test("a freshly spawned Claude row is known idle before any provider hook, and the provider's own boundary keeps it there", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("claude");

    // Nothing was relayed, no transcript was opened, and nothing was typed. The
    // evidence is the spawn the manager itself performed.
    const fresh = harness.view(id);
    assert.equal(fresh.busy, false);
    assert.equal(fresh.pendingInput, false);
    assert.equal(fresh.activeTasks, 0);
    assert.equal(fresh.activeShells, 0);
    assert.deepEqual(fresh.activity, ["Ready"]);

    const transcript = transcriptFile(harness, "claude-fresh.jsonl");
    const bootstrap = bootstrapOf(harness);
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "SessionStart", { source: "startup" }));
    const boundary = harness.view(id);
    assert.equal(boundary.busy, false, "the provider's own start does not blank the known baseline");
    assert.deepEqual(boundary.activity, ["Ready"]);
    assert.equal(boundary.activeTasks, 0);

    // Real work still takes over normally, and the provider's own numbers replace
    // the launch-time zeros.
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-1" }));
    const running = await harness.waitView(id, (view) => view.busy === true, "the accepted root turn");
    assert.deepEqual(running.activity, ["Working"]);
    assert.equal(running.pendingInput, false);

    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "Stop", {
      prompt_id: "p-1",
      background_tasks: [{ id: "shell-1", description: SECRET_AGENT_MESSAGE, type: "shell", status: "running", backgrounded: true }],
    }));
    const stopped = harness.view(id);
    assert.equal(stopped.activeShells, 1, "the root Stop snapshot supersedes the launch baseline");
    assert.equal(stopped.activeTasks, 0);
  } finally {
    await harness.dispose();
  }
});

test("a declined question clears pending input from its persisted tool_result, with no Post hook", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("claude");
    const transcript = transcriptFile(harness, "claude-declined.jsonl");
    const bootstrap = bootstrapOf(harness);
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "SessionStart", { source: "startup" }));
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-1" }));
    await harness.waitView(id, (view) => view.busy === true, "the running root turn");

    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "PreToolUse", {
      prompt_id: "p-1", tool_name: "AskUserQuestion", tool_use_id: "q-1",
    }));
    const asked = await harness.waitView(id, (view) => view.pendingInput === true, "the open question request");
    // Nothing else in this turn has an open request, so this question IS what the
    // provider is stopped on: the published foreground is the stopped-on-input
    // `false` the host uses for any session waiting on a human, while the observed
    // turn underneath it is kept and returns when the request closes.
    assert.equal(asked.busy, false, "a lone open root question publishes waiting, not running");

    // The user declined. No Post hook ever ran for this request; the provider's
    // own persisted tool_result for that exact identity is the terminal evidence.
    appendFileSync(transcript, claudeDeclinedToolResultRow("sess-a", "q-1"), "utf8");
    const cleared = await harness.waitView(id, (view) => view.pendingInput === false, "the persisted tool_result closed the request");
    assert.equal(cleared.busy, true, "closing a declined question is not a turn end");
    assert.deepEqual(cleared.activity, ["Working"]);

    // Nothing about the result crosses the row's public surface.
    assert.ok(!JSON.stringify(harness.manager.list()).includes(SECRET_DECLINE_TEXT));
    assert.ok(!JSON.stringify(harness.manager.list()).includes(transcript));
  } finally {
    await harness.dispose();
  }
});

/* ------------------------------------------------------------------ tests */

test("activation: the real broker's fresh bootstrap is registered before the provider and the spawn, and the prepared lease is retained", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("claude");

    // The provider runs before the raw spawn, and the bootstrap it received can
    // only exist if this row's registration was already issued: so registration,
    // then provider, then child, in that order, with no child whose source is
    // not already bound to this exact row.
    assert.deepEqual(harness.order, ["provider", "spawn"]);
    assert.equal(harness.providerRequests.length, 1);
    assert.deepEqual(harness.piRegistrar.requests, [], "a hosted provider row never joins the Pi family");

    const bootstrap = bootstrapOf(harness);
    assert.equal(bootstrap.backend, "claude");
    assert.equal(bootstrap.instanceId, id, "the bootstrap names exactly this row");
    assert.equal(bootstrap.socketPath, harness.broker.socketPath, "the bootstrap names the host's ONE existing broker listener");
    assert.equal(bootstrap.generation, harness.broker.generation);
    assert.match(bootstrap.token, /^[0-9a-f]{64}$/);

    // The provider kept the bootstrap it was given and staged files for it; the
    // child is live, so nothing may be cleaned up yet.
    assert.equal(harness.leases.length, 1);
    assert.equal(harness.leases[0]!.cleanupCount, 0);
    assert.equal(harness.spawned.length, 1);

    // The row's own child is live and the host launched it, so its baseline is
    // already known before any provider hook, any transcript read, or any prompt:
    // idle, nothing pending, nothing backgrounded. The source's own declaration is
    // published at activation alongside it.
    const view = harness.view(id);
    assert.equal(view.backend, "claude");
    assert.equal(view.lifecycle, "alive");
    assert.equal(view.busy, false, "a run the host just started is known idle, not unknown");
    assert.equal(view.pendingInput, false);
    assert.equal(view.activeTasks, 0, "a brand-new provider process has no background work to report");
    assert.equal(view.activeShells, 0);
    assert.deepEqual(view.activity, ["Ready"]);
    assert.deepEqual(view.statusSupport, {
      agent: "supported", input: "supported", tasks: "supported", shells: "supported", activity: "supported",
    });
    assert.equal(view.nativeSession, null, "a hosted provider row reports no Pi conversation tuple");
  } finally {
    await harness.dispose();
  }
});

test("a real Claude turn: hook lane publishes running, the tool TYPE, and the question census on the exact owned row", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("claude");
    const transcript = transcriptFile(harness, "claude-session.jsonl");
    const bootstrap = bootstrapOf(harness);

    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "SessionStart", { source: "startup" }))).status, "accepted");
    // The provider restating this process's own boundary neither invents nor
    // loses the idle claim the host already stated from its spawn: the row does
    // not blink through unknown while the provider catches up.
    const boundary = harness.view(id);
    assert.equal(boundary.busy, false);
    assert.deepEqual(boundary.activity, ["Ready"]);

    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-1" }))).status, "accepted");
    const running = await harness.waitView(id, (view) => view.busy === true, "the accepted root turn");
    assert.deepEqual(running.activity, ["Working"]);
    assert.equal(running.pendingInput, false, "the observed fresh scope establishes no pending question before any request");

    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "PreToolUse", { prompt_id: "p-1", tool_name: "Bash", tool_use_id: "t-1" }))).status, "accepted");
    const tool = await harness.waitView(id, (view) => view.activity[0] === "bash", "the observed tool TYPE");
    assert.equal(tool.busy, true);

    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "PreToolUse", {
      prompt_id: "p-1", tool_name: "AskUserQuestion", tool_use_id: "q-1",
    }))).status, "accepted");
    const asked = await harness.waitView(id, (view) => view.pendingInput === true, "the open question request");
    assert.equal(asked.busy, true);

    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "PostToolUse", {
      prompt_id: "p-1", tool_name: "AskUserQuestion", tool_use_id: "q-1",
    }))).status, "accepted");
    const answered = await harness.waitView(id, (view) => view.pendingInput === false, "the definitively closed question");
    assert.equal(answered.busy, true, "closing a question does not end the turn");

    // Nothing a provider names may travel on this lane: the row's whole public
    // surface stays free of prompt, tool, and answer content.
    const serialized = JSON.stringify(harness.manager.list());
    for (const secret of [SECRET_PROMPT, SECRET_TOOL_INPUT, transcript]) {
      assert.ok(!serialized.includes(secret), "the row view carries no provider content or path");
    }
  } finally {
    await harness.dispose();
  }
});

test("background membership: a real Bash launch counts one shell, its own persisted completion row settles it while a question stays pending, and host ownership never moves", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("claude");
    const transcript = transcriptFile(harness, "claude-background-membership.jsonl");
    const bootstrap = bootstrapOf(harness);

    // The host owns this spawn, so this run's census starts from a positively
    // known EMPTY set - and the row's OWNERSHIP pair, which only a Pi child can
    // state, starts unknown and stays unknown for every provider number below.
    const fresh = harness.view(id);
    assert.equal(fresh.activeTasks, 0);
    assert.equal(fresh.activeShells, 0);
    assert.equal(fresh.backgroundTasks, null, "a hosted provider child owns no Pi background work");
    assert.equal(fresh.backgroundShells, null);

    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "SessionStart", { source: "startup" }));
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-1" }));
    await harness.waitView(id, (view) => view.busy === true, "the running root turn");

    // A backgrounding INTENT is not a launch: the opening call claims a tool TYPE
    // and adds no member.
    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "PreToolUse", {
      prompt_id: "p-1", tool_name: "Bash", tool_use_id: TASK_TOOL_USE_ID,
    }))).status, "accepted");
    const intent = harness.view(id);
    assert.equal(intent.activity[0], "bash");
    assert.equal(intent.activeShells, 0, "a PreToolUse intent is never a member");

    // The provider's own successful result names the task-registry id of the shell
    // it actually started, and only that verified pairing counts as membership.
    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "PostToolUse", {
      prompt_id: "p-1", tool_name: "Bash", tool_use_id: TASK_TOOL_USE_ID,
      tool_response: { backgroundTaskId: TASK_ID },
    }))).status, "accepted");
    const launched = await harness.waitView(id, (view) => view.activeShells === 1, "the confirmed shell launch joined the census");
    assert.equal(launched.activeTasks, 0);
    assert.equal(launched.busy, true);
    assert.equal(launched.pendingInput, false);
    assert.equal(launched.backgroundShells, null, "the provider's number never becomes this host's ownership");

    // The Bash request closed with its own result, so the question that opens next
    // is the provider's current block: waiting, beside a census that stays live.
    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "PreToolUse", {
      prompt_id: "p-1", tool_name: "AskUserQuestion", tool_use_id: "q-1",
    }))).status, "accepted");
    const asked = await harness.waitView(id, (view) => view.pendingInput === true, "the open question request");
    assert.equal(asked.busy, false, "the standing question publishes waiting, not running");
    assert.deepEqual(asked.activity, ["bash"]);
    assert.equal(asked.activeShells, 1, "a paused foreground says nothing about the running shell");

    // The shell finishes while the row still waits on that question: no Stop, no
    // answer, no decline, and no next prompt happened. The one fact is the
    // provider's own structured completion row in this run's bound root session,
    // read by the real bounded tail of this run's own bound file.
    appendFileSync(transcript, claudeQueuedTaskCompletionRow("sess-a", TASK_ID), "utf8");
    const settled = await harness.waitView(id, (view) => view.activeShells === 0, "the persisted completion row settled this exact shell");
    assert.equal(settled.activeTasks, 0);
    assert.equal(settled.pendingInput, true, "the settlement says nothing about the standing question");
    assert.equal(settled.busy, false, "the row is still waiting on the question it was waiting on");
    assert.deepEqual(settled.activity, ["bash"], "a settlement invents no foreground claim");

    // The user declines: the persisted tool_result for that exact identity closes
    // the request, and the observed turn underneath the pause returns - a running
    // row, never a fabricated Ready.
    appendFileSync(transcript, claudeDeclinedToolResultRow("sess-a", "q-1"), "utf8");
    const closed = await harness.waitView(id, (view) => view.pendingInput === false, "the persisted tool_result closed the question");
    assert.equal(closed.busy, true, "closing the standing question restores the observed running foreground");
    assert.deepEqual(closed.activity, ["bash"]);
    assert.equal(closed.activeShells, 0, "a settled shell stays settled");

    // The turn still ends only on its own evidence: this observer's Stop is a
    // boundary, and Ready comes from the summary persisted after the relay's ACK.
    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "Stop", { prompt_id: "p-1" }))).status, "accepted");
    // A boundary is not a completion, and it is not a withdrawal either: the row
    // keeps the observed running foreground and its settled shell census until the
    // summary the source actually persisted closes the turn.
    assert.equal(harness.view(id).busy, true, "this observer's own Stop hook is never proof of Ready");
    appendFileSync(transcript, claudeSummaryRow(), "utf8");
    const ready = await harness.waitView(id, (view) => view.busy === false, "the source-confirmed root turn end");
    assert.deepEqual(ready.activity, ["Ready"]);
    assert.equal(ready.pendingInput, false);
    assert.equal(ready.activeTasks, 0, "the exact empty census survives its own turn end");
    assert.equal(ready.activeShells, 0);

    // Across every view this row ever carried, the provider's display-only numbers
    // never became the host's ownership pair, and nothing the provider or the
    // notification named travels on this lane.
    for (const view of harness.viewsOf(id)) {
      assert.equal(view.backgroundTasks, null, "no provider count ever became Pi ownership");
      assert.equal(view.backgroundShells, null, "no provider count ever became Pi ownership");
    }
    const serialized = JSON.stringify(harness.manager.list());
    for (const secret of [
      SECRET_PROMPT, SECRET_TOOL_INPUT, transcript,
      TASK_ID, TASK_TOOL_USE_ID, TASK_OUTPUT_FILE, TASK_SUMMARY, "<task-notification>",
    ]) {
      assert.ok(!serialized.includes(secret), "the row view carries no provider content, path, or member id");
    }
  } finally {
    await harness.dispose();
  }
});

test("Claude Ready comes only from the persisted root summary appended after the relay's ACK", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("claude");
    const transcript = transcriptFile(harness, "claude-session.jsonl");
    const bootstrap = bootstrapOf(harness);
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "SessionStart"));
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-1" }));
    await harness.waitView(id, (view) => view.busy === true, "the running root turn");

    // A summary that already predates this turn is history: the barrier is the
    // file's size at the synchronous moment of this run's own Stop callback, so
    // an older row can never close the turn that is ending now.
    appendFileSync(transcript, claudeSummaryRow(), "utf8");

    // The root Stop carries this provider harness's own background snapshot. Its
    // callback runs SYNCHRONOUSLY inside the broker before the ACK, so the
    // transcript barrier is this file's size at this instant - and the summary
    // for this turn can only be appended after the relay returns.
    const stop = await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "Stop", {
      prompt_id: "p-1",
      background_tasks: [
        { id: "task-1", description: SECRET_AGENT_MESSAGE, type: "agent", status: "running", backgrounded: true },
        { id: "task-2", description: SECRET_AGENT_MESSAGE, type: "agent", status: "pending", backgrounded: true },
        { id: "shell-1", description: SECRET_AGENT_MESSAGE, type: "shell", status: "running", backgrounded: true },
        // Not background work: a foreground task and an already-settled one.
        { id: "task-3", description: SECRET_AGENT_MESSAGE, type: "agent", status: "running", backgrounded: false },
        { id: "task-4", description: SECRET_AGENT_MESSAGE, type: "agent", status: "completed", backgrounded: true },
      ],
    }));
    assert.equal(stop.status, "accepted");
    assert.equal(stop.delivered, "event", "the whole snapshot validated; it was not silently dropped");
    const stopped = harness.view(id);
    // The Stop carries the counts and marks a candidate boundary: never Ready or
    // idle, and it neither invents nor erases the running turn this source
    // observed, nor its tool TYPE.
    assert.equal(stopped.busy, true, "this observer's own Stop hook is never proof of Ready or idle");
    assert.deepEqual(stopped.activity, ["Working"]);
    assert.equal(stopped.activeTasks, 2, "the root Stop snapshot is a real observed count");
    assert.equal(stopped.activeShells, 1);

    appendFileSync(transcript, claudeSummaryRow(), "utf8");
    const ready = await harness.waitView(id, (view) => view.busy === false, "the source-confirmed root turn end");
    assert.deepEqual(ready.activity, ["Ready"]);
    assert.equal(ready.activeTasks, 2, "the published snapshot survives its own turn end");
    assert.equal(ready.activeShells, 1);
    assert.ok(!JSON.stringify(ready).includes(SECRET_AGENT_MESSAGE));
  } finally {
    await harness.dispose();
  }
});

// Controlled Claude 2.1.333 hook/journal replay. The mid-turn sequence was
// observed in headless automatic compaction after Read. The idle case is a
// controlled replay on transcript-confirmed Ready, not a live idle reproduction.
const COMPACT_SESSION = "0a31efe0-0011-4b70-a457-a51a00be7ce1";
const OTHER_COMPACT_SESSION = "82322d10-0011-4b70-a457-a51a00be7ce1";
const compactRow = (fields: Record<string, unknown>) => `${JSON.stringify({
  sessionId: COMPACT_SESSION, isSidechain: false, ...fields,
})}\n`;
const compactPromptRow = compactRow({ type: "user", message: { role: "user", content: SECRET_PROMPT } });
const compactSummary = {
  type: "user", isCompactSummary: true, isVisibleInTranscriptOnly: true,
  message: { role: "user", content: SECRET_AGENT_MESSAGE },
};
const compactBoundary = compactRow({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto" } });

/**
 * An in-pane `/resume`, replayed from a Claude Code 2.1.358 session on Linux: the hook
 * order, the `/resume` command's own prompt id on both boundary hooks, and rows whose
 * `sessionId` is the resumed conversation while `session_id` stays the launch session.
 */
function inPaneResumeCase(title: string, warm: boolean): void {
  test(title, async () => {
    const harness = await makeHarness();
    try {
      const id = await harness.create("claude");
      const bootstrap = bootstrapOf(harness);
      const launched = { session: COMPACT_SESSION, path: transcriptFile(harness, "launched.jsonl") };
      const resumed = { session: OTHER_COMPACT_SESSION, path: transcriptFile(harness, "resumed.jsonl") };
      const hook = async (at: typeof launched, name: string, extra: Record<string, unknown> = {}) => {
        const outcome = await harness.relay(bootstrap, claudeHook(at.path, at.session, name, { cwd: harness.workspace, ...extra }));
        assert.equal(outcome.delivered, "event", name);
      };
      const row = (at: typeof launched, fields: Record<string, unknown>) => appendFileSync(at.path, `${JSON.stringify({
        sessionId: at.session, session_id: launched.session, isSidechain: false, ...fields,
      })}\n`);
      const summary = (at: typeof launched) => appendFileSync(at.path, claudeSummaryRow({
        sessionId: at.session, session_id: launched.session, hookEventName: undefined, isSidechain: false,
        preventedContinuation: false, failedHookErrorIndexes: [],
      }));
      const turn = async (at: typeof launched, prompt_id: string) => {
        await hook(at, "UserPromptSubmit", { prompt_id });
        assert.equal(harness.view(id).busy, true);
        appendFileSync(at.path, `${JSON.stringify({ type: "user", sessionId: at.session, isSidechain: false,
          promptId: prompt_id, message: { role: "user", content: SECRET_PROMPT } })}\n`);
        const tool = { tool_name: "Bash", tool_use_id: `tool-${prompt_id}`, prompt_id };
        await hook(at, "PreToolUse", tool);
        assert.deepEqual(harness.view(id).activity, ["bash"]);
        row(at, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: tool.tool_use_id, name: "Bash" }] } });
        await hook(at, "PostToolUse", tool);
        row(at, { type: "user", promptId: prompt_id, message: { role: "user", content: [{ type: "tool_result", tool_use_id: tool.tool_use_id }] } });
        row(at, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: SECRET_AGENT_MESSAGE }] } });
        await hook(at, "Stop", { prompt_id, background_tasks: [] });
        assert.equal(harness.view(id).busy, true, "Stop alone is not the end");
        summary(at);
        assertIdle(await harness.waitView(id, (view) => view.busy === false, `the end of ${prompt_id}`));
      };
      // Every fact the card needs for `Claude idle | input none`, and both counts.
      const assertIdle = (view: NativeInstanceView) => {
        assert.deepEqual([view.busy, view.pendingInput, view.activity, view.activeTasks, view.activeShells],
          [false, false, ["Ready"], 0, 0]);
      };
      // The resumed conversation has history, which must never read as current work.
      row(resumed, { type: "user", message: { role: "user", content: SECRET_PROMPT } });
      row(resumed, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: SECRET_AGENT_MESSAGE }] } });
      summary(resumed);

      await hook(launched, "SessionStart", { source: "startup" });
      assertIdle(harness.view(id));
      if (warm) await turn(launched, "warm-up");

      const before = harness.viewsOf(id).length;
      await hook(launched, "SessionEnd", { reason: "resume", prompt_id: "resume-command" });
      assertIdle(harness.view(id));
      await hook(resumed, "SessionStart", { source: "resume", prompt_id: "resume-command" });
      assertIdle(harness.view(id));
      await turn(resumed, "first");
      await turn(resumed, "second");
      assert.ok(harness.viewsOf(id).slice(before).every((view) => view.busy !== null && view.pendingInput === false
        && view.activeTasks === 0 && view.activeShells === 0), "no field was ever unknown");

      // And back to the launch conversation.
      await hook(resumed, "SessionEnd", { reason: "resume", prompt_id: "resume-command-2" });
      await hook(launched, "SessionStart", { source: "resume", prompt_id: "resume-command-2" });
      assertIdle(harness.view(id));
      await turn(launched, "back");

      // Rows after /clear keep the launch session too, so its turns settle the same way.
      const cleared = { session: "77777777-7777-4777-8777-777777777777", path: transcriptFile(harness, "cleared.jsonl") };
      await hook(launched, "SessionEnd", { reason: "clear", prompt_id: "clear-command" });
      await hook(cleared, "SessionStart", { source: "clear", prompt_id: "clear-command" });
      await turn(cleared, "after-clear");

      // /branch: the same end as /resume, then a start with source fork.
      const branched = { session: "88888888-8888-4888-8888-888888888888", path: transcriptFile(harness, "branched.jsonl") };
      const beforeBranch = harness.viewsOf(id).length;
      await hook(cleared, "SessionEnd", { reason: "resume", prompt_id: "branch-command" });
      assertIdle(harness.view(id));
      await hook(branched, "SessionStart", { source: "fork", prompt_id: "branch-command" });
      assertIdle(harness.view(id));
      await turn(branched, "after-branch");
      assert.ok(harness.viewsOf(id).slice(beforeBranch).every((view) => view.busy !== null), "/branch never shows unknown");
    } finally {
      await harness.dispose();
    }
  });
}
inPaneResumeCase("#790 an in-pane /resume before any prompt stays idle, and the next turn runs and settles", false);
inPaneResumeCase("#790 an in-pane /resume after a finished turn stays idle, and the next turn runs and settles", true);

async function claudeCompactionTurn(harness: Harness, idle: boolean, keyFirstPrompt = true) {
  const id = await harness.create("claude");
  const transcript = transcriptFile(harness, "compaction.jsonl");
  const bootstrap = bootstrapOf(harness);
  const hook = async (name: string, extra: Record<string, unknown> = {}) => {
    const outcome = await harness.relay(bootstrap, claudeHook(transcript, COMPACT_SESSION, name, extra));
    assert.equal(outcome.status, "accepted", `${name} reached the broker`);
    return outcome;
  };
  const start = (extra: Record<string, unknown> = {}) =>
    hook("SessionStart", { source: "compact", cwd: harness.workspace, ...extra });
  const pre = (extra: Record<string, unknown> = {}) => hook("PreCompact", { trigger: "auto", ...extra });
  const stop = (prompt_id?: string) => hook("Stop", { prompt_id, background_tasks: [] });
  const finish = (prompt_id?: string) => appendFileSync(transcript, claudeSummaryRow({
    sessionId: COMPACT_SESSION, promptId: prompt_id,
  }));
  const prompt = async (prompt_id?: string) => {
    assert.equal((await hook("UserPromptSubmit", { prompt_id })).delivered, "event");
    appendFileSync(transcript, compactPromptRow);
  };
  await hook("SessionStart", { source: "startup", cwd: harness.workspace });
  const firstPromptId = keyFirstPrompt ? "first" : undefined;
  await prompt(firstPromptId);
  const read = { tool_name: "Read", tool_use_id: "read-1", prompt_id: firstPromptId };
  await hook("PreToolUse", read);
  await hook("PostToolUse", read);
  assert.equal(harness.view(id).busy, true);
  assert.deepEqual(harness.view(id).activity, ["read"]);
  if (idle) {
    await stop(firstPromptId);
    assert.equal(harness.view(id).busy, true, "the fixture is not idle on Stop alone");
    finish(firstPromptId);
    const ready = await harness.waitView(id, (view) => view.busy === false, "transcript-confirmed Ready");
    assert.deepEqual(ready.activity, ["Ready"]);
    assert.equal(ready.pendingInput, false, "the sidebar has both facts required to render idle");
  }
  return { id, transcript, bootstrap, hook, start, pre, stop, finish, prompt };
}

function autoCompactionCase(title: string, idle: boolean, launchSession: Record<string, unknown> = {}): void {
  const summaryRow = compactRow({ ...compactSummary, ...launchSession });
  const boundaryRow = compactRow({ ...JSON.parse(compactBoundary) as object, ...launchSession });
  test(title, async () => {
    const harness = await makeHarness();
    try {
      const turn = await claudeCompactionTurn(harness, idle);
      const before = harness.viewsOf(turn.id).length;
      const assertForeground = (view: NativeInstanceView) => {
        assert.equal(view.busy, !idle);
        assert.equal(view.pendingInput, false);
        assert.deepEqual(view.activity, idle ? ["Ready"] : ["read"]);
      };
      assert.equal((await turn.pre({ custom_instructions: SECRET_PROMPT })).delivered, "event");
      assert.equal((await turn.start()).delivered, "event");
      assertForeground(harness.view(turn.id)); // includes the synchronous start callback

      // The provider's PostCompact is not registered. Its own journal flushes
      // the ordinary tool result, then the compact boundary, attachments, and
      // finally the transcript-only user summary (not marked isMeta).
      const result = idle ? "" : compactRow({ type: "user", message: {
        role: "user", content: [{ type: "tool_result", tool_use_id: "read-1", content: SECRET_TOOL_INPUT }],
      } });
      appendFileSync(turn.transcript, `${result}${boundaryRow}${compactRow({
        type: "attachment", attachment: { type: "compact_file_reference" },
      })}`);
      if (idle) {
        // A separate append also exercises matching across read windows. The
        // ordinary watched title update confirms that the status scan reached
        // each append; no Stop/title hydration is armed for these writes.
        const appendThrough = async (data: string, customTitle: string) => {
          appendFileSync(turn.transcript, data + compactRow({ type: "custom-title", customTitle }));
          await harness.waitView(turn.id, (view) => view.label === customTitle, "the watched append to be read");
        };
        await appendThrough("", "Compaction boundary read");
        await appendThrough(summaryRow, "Compaction summary read");
        assertForeground(harness.view(turn.id));
      } else {
        appendFileSync(turn.transcript, summaryRow);
        await turn.stop("first");
        assertForeground(harness.view(turn.id)); // Stop is not a terminal witness
        turn.finish("first");
        await harness.waitView(turn.id, (view) => view.busy === false, "the same turn's persisted Stop witness");
      }
      assert.ok(harness.viewsOf(turn.id).slice(before).every((view) => view.busy !== null),
        "no intermediate published row withdrew the foreground");
      await turn.prompt("next");
      assert.equal(harness.view(turn.id).busy, true);
      assert.deepEqual(harness.view(turn.id).activity, ["Working"]);
      await turn.stop("next");
      assert.equal(harness.view(turn.id).busy, true);
      turn.finish("next");
      const ready = await harness.waitView(turn.id, (view) => view.busy === false, "the next turn's terminal witness");
      assert.equal(ready.pendingInput, false);
      assert.deepEqual(ready.activity, ["Ready"]);
    } finally {
      await harness.dispose();
    }
  });
}
autoCompactionCase("#770 auto-compaction preserves the observed running Read foreground", false);
autoCompactionCase("#770 auto-compaction preserves the observed transcript-confirmed idle foreground", true);
// After an in-pane /resume the provider's rows keep the launch session in `session_id` (#790).
autoCompactionCase("#770 auto-compaction preserves the observed transcript-confirmed idle foreground with an in-pane resumed conversation's row fields",
  true, { session_id: OTHER_COMPACT_SESSION });

// Claude writes the prompt's own row after its hook, so a compaction that opens the
// turn finds that row above the position the hook recorded.
function openingCompactionCase(title: string, rowPromptId: string, early: boolean): void {
  test(title, async () => {
    const harness = await makeHarness();
    try {
      const turn = await claudeCompactionTurn(harness, true);
      const before = harness.viewsOf(turn.id).length;
      const promptRow = compactRow({ type: "user", promptId: rowPromptId, message: { role: "user", content: SECRET_PROMPT } });
      await turn.hook("UserPromptSubmit", { prompt_id: "opening" });
      if (early) appendFileSync(turn.transcript, promptRow);
      await turn.pre({ prompt_id: "opening" });
      if (!early) appendFileSync(turn.transcript, promptRow);
      if (rowPromptId !== "opening") {
        await harness.waitView(turn.id, (view) => view.busy === null, "an unreported prompt is still newer work");
        return;
      }
      await turn.start({ prompt_id: "opening" });
      appendFileSync(turn.transcript, compactBoundary + compactRow(compactSummary)
        + compactRow({ type: "custom-title", customTitle: "Opening compaction read" }));
      await harness.waitView(turn.id, (view) => view.label === "Opening compaction read", "the compaction rows to be read");
      assert.equal(harness.view(turn.id).busy, true);
      await turn.stop("opening");
      turn.finish("opening");
      const ready = await harness.waitView(turn.id, (view) => view.busy === false, "the turn's own witness");
      assert.deepEqual([ready.pendingInput, ready.activity], [false, ["Ready"]]);
      assert.ok(harness.viewsOf(turn.id).slice(before).every((view) => view.busy !== null), "never unknown");
    } finally {
      await harness.dispose();
    }
  });
}
openingCompactionCase("#770 auto-compaction at the start of a turn, with a prompt row written before PreCompact, keeps it running until it settles", "opening", true);
openingCompactionCase("#770 auto-compaction at the start of a turn, with a prompt row written after PreCompact, keeps it running until it settles", "opening", false);
openingCompactionCase("#770 auto-compaction at the start of a turn, with a prompt row written of another prompt, still withdraws the turn", "unreported", false);

// Claude 2.1.358 compacts an idle conversation shortly before its prompt cache
// expires, under a new prompt id that no UserPromptSubmit reported. Its summary row
// carries that id too, between bookkeeping rows and a closing notice.
test("#1281 idle compaction under a new prompt id keeps the row idle", async (t) => {
  const idleRows = compactRow({ type: "pr-link" }) + compactBoundary
    + compactRow({ ...compactSummary, promptId: "idle-compaction" })
    + compactRow({ type: "attachment", attachment: { type: "environment" } })
    + compactRow({ type: "system", subtype: "informational", tag: "compacted_while_away", isMeta: false });
  for (const variant of ["idle", "missed prompt", "conflicting pair prompt ids", "running turn"] as const) {
    await t.test(variant, async () => {
      const harness = await makeHarness();
      try {
        const turn = await claudeCompactionTurn(harness, variant !== "running turn");
        const before = harness.viewsOf(turn.id).length;
        await turn.pre({ prompt_id: "idle-compaction" });
        await turn.start({ prompt_id: variant === "conflicting pair prompt ids" ? "another" : "idle-compaction" });
        if (variant === "conflicting pair prompt ids" || variant === "running turn") {
          assert.equal(harness.view(turn.id).busy, null, "an unproved compaction carries nothing");
          return;
        }
        assert.equal(harness.view(turn.id).busy, false, "the start hook itself keeps the row idle");
        appendFileSync(turn.transcript, idleRows + (variant === "missed prompt" ? compactPromptRow : "")
          + compactRow({ type: "custom-title", customTitle: "Idle compaction read" }));
        await harness.waitView(turn.id, (view) => view.label === "Idle compaction read", "the compaction rows to be read");
        if (variant === "missed prompt") {
          assert.equal(harness.view(turn.id).busy, null, "a prompt the hooks never reported still ends the idle claim");
          return;
        }
        assert.ok(harness.viewsOf(turn.id).slice(before).every((view) => view.busy === false && view.pendingInput === false),
          "no intermediate published row left idle");
        assert.deepEqual(harness.view(turn.id).activity, ["Ready"]);
        await turn.prompt("next");
        assert.equal(harness.view(turn.id).busy, true);
        await turn.stop("next");
        turn.finish("next");
        await harness.waitView(turn.id, (view) => view.busy === false, "the next turn's terminal witness");
      } finally {
        await harness.dispose();
      }
    });
  }
});

test("#770 a persisted Stop summary cannot finish an uncorroborated compact carry", async (t) => {
  for (const journal of ["", compactBoundary]) {
    await t.test(journal ? "missing compact summary" : "missing both compact records", async () => {
      const harness = await makeHarness();
      try {
        const turn = await claudeCompactionTurn(harness, false);
        await turn.pre();
        await turn.start();
        if (journal) appendFileSync(turn.transcript, journal);
        const before = harness.viewsOf(turn.id).length;
        await turn.stop("first");
        assert.equal(harness.view(turn.id).busy, true, "neither Stop alone nor quietness disproves the carry");
        turn.finish("first");
        await harness.waitView(turn.id, (view) => view.busy === null, "the incomplete compact journal");
        assert.ok(harness.viewsOf(turn.id).slice(before).every((view) => view.busy !== false));

        await turn.prompt("next");
        assert.equal(harness.view(turn.id).busy, true);
        await turn.stop("next");
        turn.finish("next");
        await harness.waitView(turn.id, (view) => view.busy === false, "the next turn's own witness");
      } finally {
        await harness.dispose();
      }
    });
  }
});

test("#770 an unread genuine prompt below the Stop barrier still defeats compaction continuity", async () => {
  const harness = await makeHarness();
  try {
    const turn = await claudeCompactionTurn(harness, false);
    await turn.pre();
    await turn.start();
    // A real root prompt missed by the hook lane is interleaved with valid
    // compaction rows. Even if Stop sizes the file before the watcher reads,
    // none of these unread bytes can disappear below the new witness barrier.
    appendFileSync(turn.transcript, compactBoundary + compactRow(compactSummary) + compactPromptRow);
    await turn.stop("first");
    turn.finish("first");
    const unknown = await harness.waitView(turn.id, (view) => view.busy === null, "the missed root prompt");
    assert.deepEqual(unknown.activity, []);
    await turn.pre();
    await turn.start();
    assert.equal(harness.view(turn.id).busy, null, "replayed proof cannot restore unknown");
  } finally {
    await harness.dispose();
  }
});

test("#770 hook and transcript gaps withdraw compaction continuity", async (t) => {
  for (const gap of ["hook", "transcript", "idle transcript"] as const) {
    await t.test(gap, async () => {
      const harness = await makeHarness();
      try {
        const turn = await claudeCompactionTurn(harness, gap !== "transcript");
        await turn.pre();
        if (gap === "hook") {
          const failure = await harness.relayRaw(turn.bootstrap, "{bad hook input");
          assert.equal(failure.delivered, "failure");
        } else {
          await turn.start();
          assert.equal(harness.view(turn.id).busy, gap === "transcript");
          appendFileSync(turn.transcript, compactBoundary + compactRow(compactSummary));
          if (gap === "idle transcript") {
            const customTitle = "Compaction read before removal";
            appendFileSync(turn.transcript, compactRow({ type: "custom-title", customTitle }));
            const ready = await harness.waitView(turn.id, (view) => view.label === customTitle, "the watched summary");
            assert.equal(ready.busy, false);
            rmSync(turn.transcript);
          } else {
            appendFileSync(turn.transcript, "{bad journal row\n");
          }
        }
        await harness.waitView(turn.id, (view) => view.busy === null, "withdrawal on real observation gap");
        await turn.start();
        assert.equal(harness.view(turn.id).busy, null, "a compact start cannot replay the claim after loss");
      } finally {
        await harness.dispose();
      }
    });
  }
});

test("#770 only a once-matched auto hook on the same owned root and file can preserve foreground", async (t) => {
  const cases = ["no PreCompact", "no trigger", "manual", "malformed", "child", "foreign session", "other file",
    "other owner", "unaccepted child start", "other start file", "other start session", "newer prompt", "old prompt id",
    "conflicting pair prompt ids", "session end", "paused on input", "replaced", "truncated", "second start", "manual journal boundary", "unmarked summary"] as const;
  for (const variant of cases) {
    await t.test(variant, async () => {
      const harness = await makeHarness();
      try {
        const turn = await claudeCompactionTurn(harness, false, variant !== "conflicting pair prompt ids");
        const other = join(harness.root, "other.jsonl");
        let startExtra: Record<string, unknown> = {};
        switch (variant) {
          case "no PreCompact": break;
          case "no trigger": await turn.pre({ trigger: undefined }); break;
          case "manual": await turn.pre({ trigger: "manual" }); break;
          case "malformed":
            await turn.pre();
            assert.equal((await turn.pre({ trigger: "AUTO" })).delivered, "event");
            break;
          case "child": await turn.pre({ agent_id: "child" }); break;
          case "foreign session": await turn.pre({ session_id: OTHER_COMPACT_SESSION }); break;
          case "other file": await turn.pre({ transcript_path: other }); break;
          case "other owner":
            await harness.create("claude");
            assert.equal((await harness.relay(bootstrapOf(harness, 1), claudeHook(turn.transcript, COMPACT_SESSION, "PreCompact", {
              trigger: "auto",
            }))).status, "accepted");
            break;
          case "unaccepted child start":
            await turn.pre({ agent_id: "child" });
            await turn.start({ agent_id: "child" });
            assert.equal(harness.view(turn.id).busy, true);
            break;
          case "other start file": await turn.pre(); startExtra = { transcript_path: other }; break;
          case "other start session": await turn.pre(); startExtra = { session_id: OTHER_COMPACT_SESSION }; break;
          case "newer prompt": await turn.pre(); await turn.prompt("newer"); break;
          case "old prompt id": await turn.prompt("newer"); await turn.pre({ prompt_id: "first" }); break;
          case "conflicting pair prompt ids":
            assert.equal((await turn.pre({ prompt_id: "pre-attempt" })).delivered, "event");
            assert.equal(harness.view(turn.id).busy, true, "the first hook by itself does not change foreground");
            startExtra = { prompt_id: "different-attempt" };
            break;
          case "session end": await turn.pre(); await turn.hook("SessionEnd"); break;
          case "paused on input":
            await turn.hook("PreToolUse", { tool_name: "AskUserQuestion", tool_use_id: "question-1" });
            assert.equal(harness.view(turn.id).busy, false, "a paused question is not proof of rest");
            assert.equal(harness.view(turn.id).pendingInput, true);
            await turn.pre();
            assert.equal(harness.view(turn.id).pendingInput, true, "PreCompact itself does not settle a question");
            break;
          case "replaced":
            await turn.pre();
            renameSync(turn.transcript, other);
            writeFileSync(turn.transcript, compactPromptRow); // same path and size, different file
            break;
          case "truncated": await turn.pre(); truncateSync(turn.transcript, 0); break;
          case "second start":
            await turn.pre();
            await turn.start();
            assert.equal(harness.view(turn.id).busy, true);
            break;
          case "manual journal boundary": case "unmarked summary": await turn.pre(); break;
        }
        // An observation without proof must not itself rebind or degrade the running row.
        if (variant === "malformed" || variant === "child"
          || variant === "foreign session" || variant === "other file") {
          assert.equal(harness.view(turn.id).busy, true);
          assert.deepEqual(harness.view(turn.id).activity, ["read"]);
        }
        await turn.start(startExtra);
        if (variant === "manual journal boundary" || variant === "unmarked summary") {
          assert.equal(harness.view(turn.id).busy, true);
          const records = variant === "manual journal boundary"
            ? compactRow({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "manual" } })
              + compactRow(compactSummary)
            : compactBoundary + compactRow({ ...compactSummary, isVisibleInTranscriptOnly: undefined });
          appendFileSync(turn.transcript, records);
          await harness.waitView(turn.id, (view) => view.busy === null, "unproved compact journal shape");
        }
        assert.equal(harness.view(turn.id).busy, null);
        assert.deepEqual(harness.view(turn.id).activity, []);
      } finally {
        await harness.dispose();
      }
    });
  }
});

test("an inconclusive root summary is neither Ready nor idle, and the same live observer recovers on fresh data", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("claude");
    const transcript = transcriptFile(harness, "claude-session.jsonl");
    const bootstrap = bootstrapOf(harness);
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "SessionStart"));
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-1" }));
    await harness.waitView(id, (view) => view.busy === true, "the running root turn");

    // Publish a real root snapshot first, so the read that has to decide the
    // inconclusive summary leaves an observable fact of its own behind.
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "Stop", {
      prompt_id: "p-1",
      background_tasks: [{ id: "task-1", description: SECRET_AGENT_MESSAGE, type: "agent", status: "running", backgrounded: true }],
    }));
    await harness.waitView(id, (view) => view.activeTasks === 1, "the root Stop snapshot");
    // The only idle view this row ever carried so far is the host's launch
    // baseline, published before the turn began.
    const idleViewsBefore = harness.viewsOf(id).filter((view) => view.busy === false).length;

    // One batch: a summary whose `preventedContinuation: false` sits alongside a
    // nonempty `hookErrors` array (blocking and nonblocking outcomes mixed, so the
    // turn is undecidable rather than terminal), plus the end of the running task.
    // Nothing else in this run ends that task, so the count reaching zero is the
    // observable proof that THIS window was actually read and decided - before any
    // newer prompt can retire the armed read.
    appendFileSync(transcript, `${claudeSummaryRow({ preventedContinuation: false, hookErrors: [SECRET_AGENT_MESSAGE] })}${JSON.stringify({
      type: "attachment",
      attachment: { type: "task_status", taskId: "task-1", taskType: "local_agent", status: "completed" },
    })}\n`, "utf8");
    await harness.waitView(id, (view) => view.activeTasks === 0, "the appended summary batch was read and decided");

    assert.equal(harness.viewsOf(id).filter((view) => view.busy === false).length, idleViewsBefore,
      "an undecidable summary never became Ready, and nothing published since the Stop claimed it either");

    // The same live observer recovers on the next accepted root turn.
    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-2" }))).status, "accepted");
    const resumed = await harness.waitView(id, (view) => view.busy === true && view.activity[0] === "Working", "the next accepted root turn");
    assert.equal(resumed.activeTasks, 0, "new root work says nothing about background tasks");
  } finally {
    await harness.dispose();
  }
});

test("a lost hook is a gap that recovers on the same alive observer, not a retired capture", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("claude");
    const transcript = transcriptFile(harness, "claude-session.jsonl");
    const bootstrap = bootstrapOf(harness);
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "SessionStart"));
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-1" }));
    await harness.waitView(id, (view) => view.busy === true, "the running root turn");

    // The provider's hook ran but its stdin was unusable: the relay reports one
    // closed failure, and the supported observations collapse to unknown.
    const gap = await harness.relayRaw(bootstrap, "this is not provider json");
    assert.equal(gap.status, "accepted");
    assert.equal(gap.delivered, "failure");
    const degraded = await harness.waitView(id, (view) => view.busy === null, "the withdrawn foreground");
    assert.equal(degraded.pendingInput, null);
    assert.deepEqual(degraded.activity, []);

    // The run, its registration, and its observer are all still alive: fenced
    // fresh data from this same run publishes again on the same row.
    assert.equal((await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-2" }))).status, "accepted");
    const recovered = await harness.waitView(id, (view) => view.busy === true, "recovery from the gap");
    assert.equal(recovered.lifecycle, "alive");
    assert.equal(harness.leases[0]!.cleanupCount, 0, "a live child still owns the files it was told to read");
  } finally {
    await harness.dispose();
  }
});

test("retiring the run releases the registration, invalidates the capture, and a late file or hook restores nothing", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("claude");
    const transcript = transcriptFile(harness, "claude-session.jsonl");
    const bootstrap = bootstrapOf(harness);
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "SessionStart"));
    await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-1" }));
    await harness.waitView(id, (view) => view.busy === true, "the running root turn");

    // Only this exact row's own PTY opts into the Windows forced
    // zero-argument kill exit, and only just before this stop; every other
    // PTY in this file keeps the original SIGTERM-only behavior.
    if (process.platform === "win32") harness.spawned[0]!.exitOnZeroArgumentKill = true;
    const retired = await harness.manager.stop(id, { confirmed: true });
    assert.equal(retired.status, "exited", "the forced exit of the row's own PTY settles the stop as exited");
    // The stop retired the callbacks immediately: this run's own token is now
    // refused by the broker, and nothing is queued or retried for it.
    const late = await harness.relay(bootstrap, claudeHook(transcript, "sess-a", "Stop", { prompt_id: "p-1" }));
    assert.notEqual(late.status, "accepted", "a released native registration cannot be delivered to again");

    // The child's real exit is what releases the staged files - not the stop call.
    const pty = harness.spawned[0]!;
    // The stop's real ladder settled this row's OWN PTY. On Windows the
    // grace window passes with no PTY signal at all and the forced step is
    // exactly one zero-argument kill() - the recorded list is [] and never
    // [undefined] - whose own exit event settles the row. On POSIX the
    // unchanged grace fallback is SIGTERM alone.
    if (process.platform === "win32") {
      assert.deepEqual(pty.killArguments, [[]], "Windows forced the exact owned PTY with exactly one zero-argument kill() and no signal argument");
    } else {
      assert.deepEqual(pty.killArguments, [["SIGTERM"]], "POSIX settled the exact owned PTY with its SIGTERM grace signal alone");
    }
    await harness.waitView(id, (view) => view.lifecycle === "exited", "the row's own settlement");
    assert.equal(harness.leases[0]!.cleanupCount, 1, "the settled child's staged files are released once");

    // A late summary in the watched file, and a late event for another live row,
    // cannot revive the retired capture: the exited row stays truthful. The
    // observer was disposed at retirement, so this drains its machinery rather
    // than waiting on a timer that a retry would have to use.
    appendFileSync(transcript, claudeSummaryRow(), "utf8");
    for (let turn = 0; turn < 10; turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const exited = harness.view(id);
    assert.equal(exited.lifecycle, "exited");
    assert.equal(exited.busy, null, "an exited run never becomes Ready");
    assert.deepEqual(exited.activity, []);
  } finally {
    await harness.dispose();
  }
});

test("observations reach only the exact owned row: a sibling row's hook changes nothing here", async () => {
  const harness = await makeHarness();
  try {
    const first = await harness.create("claude");
    const second = await harness.create("claude");
    const transcript = transcriptFile(harness, "claude-session.jsonl");
    const firstBootstrap = bootstrapOf(harness, 0);

    await harness.relay(firstBootstrap, claudeHook(transcript, "sess-a", "SessionStart"));
    await harness.relay(firstBootstrap, claudeHook(transcript, "sess-a", "UserPromptSubmit", { prompt_id: "p-1" }));
    await harness.waitView(first, (view) => view.busy === true, "the first row's running turn");

    const other = harness.view(second);
    assert.equal(other.busy, false, "another row stays on its own launch baseline");
    assert.equal(other.activeTasks, 0);
    assert.deepEqual(other.activity, ["Ready"]);
    assert.deepEqual(other.statusSupport, harness.view(first).statusSupport,
      "each row declares its own source's applicability independently");

    // A foreign bootstrap for a row that is not this one's can never route here:
    // the broker authenticates the source, and the manager re-proves the record.
    const otherBootstrap = bootstrapOf(harness, 1);
    assert.notEqual(otherBootstrap.instanceId, firstBootstrap.instanceId);
    assert.notEqual(otherBootstrap.token, firstBootstrap.token);
  } finally {
    await harness.dispose();
  }
});

test("a real Codex turn: the owned rollout's persisted root records drive Running then Ready, with N/A census categories", async () => {
  const harness = await makeHarness();
  try {
    const id = await harness.create("codex");
    const thread = "11111111-1111-4111-8111-111111111111";
    const transcript = transcriptFile(harness, `rollout-2026-01-02T03-04-05-${thread}.jsonl`);
    const bootstrap = bootstrapOf(harness);

    let ordinal = 0;
    const row = (payload: Record<string, unknown>) => `${JSON.stringify({
      timestamp: "2026-01-02T03:04:05.000Z",
      ordinal: (ordinal += 1),
      ...payload,
    })}\n`;
    // The provider's own head record: it corroborates the thread named by the
    // canonical rollout basename, and it predates this run's SessionStart hook.
    appendFileSync(transcript, row({
      type: "session_meta",
      payload: {
        session_id: "lineage-1",
        id: thread,
        timestamp: "2026-01-02T03:04:05",
        cwd: "/synthetic/work",
        originator: "test-harness",
        cli_version: "0.167.2",
        source: "cli",
        model_provider: null,
        base_instructions: null,
      },
    }), "utf8");

    assert.equal((await harness.relay(bootstrap, {
      hook_event_name: "SessionStart",
      session_id: "lineage-1",
      transcript_path: transcript,
      source: "startup",
      prompt: SECRET_PROMPT,
    })).status, "accepted");

    // Fresh records after the bind floor are the only ones that can attest the
    // turn running now.
    appendFileSync(transcript, row({
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-1", root_turn_id: "turn-1", model_context_window: null },
    }), "utf8");
    const running = await harness.waitView(id, (view) => view.busy === true, "the persisted root task_started");
    assert.equal(running.lifecycle, "alive");

    appendFileSync(transcript, row({
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-1",
        root_turn_id: "turn-1",
        last_agent_message: SECRET_AGENT_MESSAGE,
      },
    }), "utf8");
    const ready = await harness.waitView(id, (view) => view.busy === false, "the durable root task_complete");
    assert.ok(ready.activity.length <= 1, "the published activity stays bounded and sanitized");
    assert.ok(!JSON.stringify(harness.manager.list()).includes(SECRET_AGENT_MESSAGE));
    assert.ok(!JSON.stringify(harness.manager.list()).includes(transcript));

    // The categories this route cannot report are a positive N/A, never a zero,
    // and never an unknown that a later hook could "recover" into a guess.
    assert.deepEqual(ready.statusSupport, {
      agent: "supported", input: "unsupported", tasks: "unsupported", shells: "unsupported", activity: "supported",
    });
    assert.equal(ready.pendingInput, null);
    assert.equal(ready.activeTasks, null);
    assert.equal(ready.activeShells, null);
  } finally {
    await harness.dispose();
  }
});
