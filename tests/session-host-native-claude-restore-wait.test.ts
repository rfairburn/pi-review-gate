import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { normalizeConfig } from "../src/config";
import {
  createNativeClaudeAttachSeed,
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  readNativeClaudeAttachRouteForLaunch,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachPublicationHooks,
  type NativeClaudeAttachRoute,
} from "../src/session-host/native-claude-attach-routing-store";
import {
  CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION,
  resolveNativeClaudeDaemonAttach,
  type NativeClaudeDaemonAttachOutcome,
  type NativeClaudeDaemonAttachRequest,
  type NativeClaudeExecutableIdentity,
} from "../src/session-host/native-claude-daemon-attach";
import { CLAUDE_INBOX_PROVABLE_PLATFORMS } from "../src/session-host/native-claude-inbox-delivery";
import type { NativeHookBootstrap } from "../src/session-host/native-hook-protocol";
import type { NativeMcpBootstrap } from "../src/session-host/native-mcp-protocol";
import {
  CLAUDE_RESTORE_WAIT_DEADLINE_MS,
  CLAUDE_RESTORE_WAIT_INTERVAL_MS,
  createNativeCliLauncher,
  NativeClaudeDaemonRestoreError,
  type ClaudeRestoreWaitSleep,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
} from "../src/session-host/native-cli-launch";

/**
 * #953: the bounded startup-restore wait of an automatic Claude restoration
 * whose fresh, trusted inventory still finds the exact remembered conversation
 * open as an interactive Claude session in the exact remembered workspace.
 *
 * Hermetic: the provider's inventory is a closed fake that answers a scripted
 * sequence, the wait's clock and step are injected so no test ever sleeps for
 * wall-clock 45 seconds, and the "executable" is a link to this test's own
 * Node image that is never executed. No Claude process, provider, credential,
 * configuration, or conversation is touched, and nothing here claims live
 * provider behavior.
 *
 * These cases drive the POSIX probe of the shared wait. The same wait on the
 * Windows saved-slot path — same notice, cadence, bound, and cancellation, with
 * the Windows same-profile job read as its probe — is covered in
 * ./session-host-native-cli-windows-attach-route-launch.test.ts, and the
 * row-level opt-in and cancellation are covered in
 * ./session-host-native-cli-instances.test.ts.
 */

const UUID = "0f8e2a4c-6b1d-4c3e-9a7f-5d2b8c1e4a60";
const OTHER = "1a9f3b5d-7c2e-4d4f-8b6a-6e3c9d2f5b71";
/** Two logical owners, so a re-laning of the same conversation is observable. */
const OWNER_BEFORE = "2b8e4c6a-8d1f-4e50-9a2b-7c4d8e1a3b60";
const OWNER_AFTER = "3c9f5d7b-9e2a-4f61-8b3c-8d5e9f2b4c71";
/** The MCP lane name a fully armed restoration carries; never connected to. */
const MCP_SERVER_NAME = `pi_review_gate_${"d".repeat(32)}`;

/** The wait's POSIX rules are host rules; the fixture image is the host's own. */
const HOST_PLATFORM: NodeJS.Platform | undefined
  = CLAUDE_INBOX_PROVABLE_PLATFORMS.includes(process.platform) ? process.platform : undefined;
const hostOnly = { skip: HOST_PLATFORM === undefined ? "needs a Linux or macOS host: the host-native image fixture drives inventory eligibility" : false };

const interactive = (sessionId: string, workspace: string): NativeClaudeDaemonAttachOutcome =>
  ({ outcome: "exact-interactive-session", sessionId, workspace });
const noLive: NativeClaudeDaemonAttachOutcome = { outcome: "no-matching-live-job", reason: "no-entry" };
const unavailable = (reason: string): NativeClaudeDaemonAttachOutcome =>
  ({ outcome: "unavailable", reason } as NativeClaudeDaemonAttachOutcome);
const liveJob = (sessionId: string, workspace: string): NativeClaudeDaemonAttachOutcome =>
  ({
    outcome: "exact-live-job", sessionId, workspace, pid: 500,
    selector: { kind: "short-id", value: sessionId.slice(0, 8) },
    providerStatus: "busy", providerState: "working",
  } as NativeClaudeDaemonAttachOutcome);

interface Harness {
  readonly root: string;
  readonly workspace: string;
  readonly bin: string;
  readonly file: string;
  readonly probes: NativeClaudeDaemonAttachRequest[];
  readonly steps: number[];
  readonly notices: () => number;
  readonly launch: (options: {
    readonly answers: readonly NativeClaudeDaemonAttachOutcome[];
    readonly wait?: { readonly onWaiting?: () => void; readonly signal?: AbortSignal };
    readonly timing?: { readonly intervalMs?: number; readonly deadlineMs?: number };
    /** Use the production clock and step with the test's own interval and bound. */
    readonly realTiming?: boolean;
    /** `false` asks for a fresh launch: the request carries no resume at all. */
    readonly resume?: boolean;
    /** Drive the launcher's real POSIX attach-route store for this launch. */
    readonly attach?: { readonly route: RouteFixture };
    readonly onProbe?: (index: number, signal: AbortSignal | undefined) => void | Promise<void>;
    /** Replace the scripted answer of one probe, e.g. to hold it open or issue a real live job. */
    readonly inventory?: (index: number, query: NativeClaudeDaemonAttachRequest) => Promise<NativeClaudeDaemonAttachOutcome>;
    readonly onStep?: (index: number) => void;
  }) => Promise<NativeCliLaunchDescriptor>;
  readonly refusal: (options: Parameters<Harness["launch"]>[0]) => Promise<Error>;
}

/** A synthetic status-hook bootstrap of this fixture, never connected to. */
function statusBootstrap(): NativeHookBootstrap {
  return {
    version: 1,
    socketPath: "/tmp/prg-synthetic-status-broker.sock",
    generation: "22222222-2222-4222-8222-222222222222",
    instanceId: "11111111-1111-4111-8111-111111111111",
    backend: "claude",
    token: "b".repeat(64),
  };
}

/** A synthetic MCP continuity bootstrap on the status bootstrap's own endpoint. */
function continuityMcpBootstrap(): NativeMcpBootstrap {
  const status = statusBootstrap();
  return {
    version: 1, type: "native_mcp_bootstrap", socketPath: status.socketPath, generation: status.generation,
    instanceId: "44444444-4444-4444-8444-444444444444", backend: "claude", token: "c".repeat(64), claudeContinuity: true,
  };
}

/**
 * The real POSIX attach-route store of one remembered restoration: a seed this
 * fixture published, plus the saved binding the attach path reuses. A test
 * republishes it to make the binding change while the row waits.
 */
interface RouteFixture {
  readonly stateRoot: string;
  readonly slotId: string;
  readonly launchId: string;
  publish: (target: {
    readonly providerConversationId: string;
    readonly ownerConversationId?: string;
    readonly inboxSocketPath?: string;
    readonly statusLineOrdering?: boolean;
  }, hooks?: NativeClaudeAttachPublicationHooks) => Promise<number>;
  read: () => Promise<NativeClaudeAttachRoute | undefined>;
  entries: () => Promise<string[]>;
}

async function routeFixture(root: string, workspace: string, slotId: string): Promise<RouteFixture> {
  const stateRoot = join(root, "state");
  await mkdir(stateRoot, { mode: 0o700 });
  await chmod(stateRoot, 0o700);
  const created = await createNativeClaudeAttachSeed(stateRoot);
  assert.equal(created.status, "created", "the fixture publishes its own seed");
  const seed = created.seed;
  return {
    stateRoot,
    slotId,
    launchId: seed.launchId,
    publish: async (target, hooks) => {
      const status = statusBootstrap();
      const result = await writeNativeClaudeAttachRoute(stateRoot, seed, {
        workspace,
        slotId,
        providerConversationId: target.providerConversationId,
        ...(target.ownerConversationId === undefined ? {} : { ownerConversationId: target.ownerConversationId }),
        mcpBootstrap: continuityMcpBootstrap(),
        statusBootstrap: target.statusLineOrdering === true ? { ...status, claudeStatusLineOrdering: true } : status,
        ...(target.inboxSocketPath === undefined ? {} : {
          inbox: {
            sessionId: target.providerConversationId,
            socketPath: target.inboxSocketPath,
            hookToken: "d".repeat(64),
          },
        }),
      }, hooks ?? {});
      assert.equal(result.status, "published", `the fixture route published: ${JSON.stringify(result)}`);
      return result.revision;
    },    read: async () => {
      const loaded = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId);
      return loaded.status === "loaded" ? loaded.route : undefined;
    },
    entries: async () => (await readdir(join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME))).sort(),
  };
}

async function harness(): Promise<Harness & { cleanup: () => Promise<void> }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "claude-restore-wait-")));
  const bin = join(root, "bin");
  const workspace = join(root, "workspace");
  await mkdir(bin, { recursive: true });
  await mkdir(workspace);
  // A real host-native image under the provider's name, never executed.
  const file = join(bin, "claude");
  await symlink(process.execPath, file);
  const probes: NativeClaudeDaemonAttachRequest[] = [];
  const steps: number[] = [];
  const notices = { count: 0 };
  let inFlight = 0;
  let maxInFlight = 0;

  const launch: Harness["launch"] = async (options) => {
    const answers = [...options.answers];
    const base = probes.length;
    const clock = { now: 0 };
    const sleep: ClaudeRestoreWaitSleep = async (ms, signal) => {
      options.onStep?.(steps.length);
      steps.push(ms);
      clock.now += ms;
      return signal.aborted ? "aborted" : "waited";
    };
    const launcher = createNativeCliLauncher(normalizeConfig({}), {
      platform: HOST_PLATFORM,
      claudeDaemonRestore: true,
      claudeRestoreWaitTiming: options.realTiming === true
        ? {
          intervalMs: options.timing?.intervalMs ?? 5_000,
          deadlineMs: options.timing?.deadlineMs ?? 45_000,
        }
        : {
          intervalMs: options.timing?.intervalMs ?? 5_000,
          deadlineMs: options.timing?.deadlineMs ?? 45_000,
          clock: () => clock.now,
          sleep,
        },
      claudeDaemonInventory: async (query: NativeClaudeDaemonAttachRequest) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        probes.push(query);
        // Every hook sees this launch's own probe index, so a scripted launch that
        // follows another one on the same fixture is not shifted by it.
        const index = probes.length - 1 - base;
        try {
          await options.onProbe?.(index, query.signal);
          if (options.inventory !== undefined) return await options.inventory(index, query);
          const next = answers.shift();
          if (next === undefined) throw new Error("the scripted inventory answers are exhausted");
          return next;
        } finally {
          inFlight -= 1;
        }
      },
    });
    const request: NativeCliLaunchRequest = {
      workspace,
      env: { PATH: bin },
      targetId: "claude",
      ...(options.resume === false ? {} : { resumeConversationId: UUID }),
      ...(options.attach === undefined ? {} : {
        nativeHook: { bootstrap: statusBootstrap() },
        nativeMcp: { bootstrap: continuityMcpBootstrap(), serverName: MCP_SERVER_NAME },
        claudeAttachRouting: { stateRoot: options.attach.route.stateRoot, slotId: options.attach.route.slotId,
          launchId: options.attach.route.launchId },
      }),
      ...(options.wait === undefined ? {} : {
        claudeRestoreWait: {
          onWaiting: () => {
            notices.count += 1;
            options.wait?.onWaiting?.();
          },
          signal: options.wait?.signal ?? new AbortController().signal,
        },
      }),
    };
    try {
      return await launcher("claude", request);
    } finally {
      if (probes.length > 0) assert.equal(maxInFlight, 1, "one row never runs two inventory probes at once");
    }
  };

  const refusal: Harness["refusal"] = async (options) => {
    try {
      await launch(options);
    } catch (caught) {
      assert.ok(caught instanceof Error, "a refusal is an Error");
      assert.ok(!caught.message.includes(UUID), "a refusal never carries the conversation id");
      return caught;
    }
    throw new Error("expected the launch to be refused");
  };

  return {
    root, workspace, bin, file, probes, steps, notices: () => notices.count, launch, refusal,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function restoreError(error: Error, reason: string): void {
  assert.ok(error instanceof NativeClaudeDaemonRestoreError, `expected a daemon restore error, got ${error.message}`);
  assert.equal(error.reason, reason);
}

test("#953 without the owner's opt-in an interactive session is refused at once, with no wait and no notice", hostOnly, async () => {
  const run = await harness();
  try {
    const error = await run.refusal({ answers: [interactive(UUID, run.workspace)] });
    // The unchanged pre-existing answer for a live session this host cannot
    // attach: the same refusal, with no new refusal and no new wait.
    restoreError(error, "inventory-unavailable");
    assert.equal(run.probes.length, 1, "the single fresh read is the whole story");
    assert.deepEqual(run.steps, [], "no wait step was ever scheduled");
    assert.equal(run.notices(), 0, "no waiting notice without the opt-in");
  } finally {
    await run.cleanup();
  }
});

test("unconfirmed inventory cleanup refuses an exact POSIX resume even without a saved route", hostOnly, async () => {
  const run = await harness();
  try {
    // The automatic startup restore (with the wait) and the Retry-shaped request (without it).
    for (const wait of [{}, undefined]) {
      const error = await run.refusal({ answers: [unavailable("inventory-cleanup-unconfirmed")], ...(wait === undefined ? {} : { wait }) });
      restoreError(error, "inventory-cleanup-unconfirmed");
    }
    assert.equal(run.probes.length, 2, "each request read the inventory once");
    assert.deepEqual(run.steps, [], "and neither waited or polled again");
  } finally {
    await run.cleanup();
  }
});

test("#953 the opted-in restoration waits with fresh checks, then resumes exactly the same conversation", hostOnly, async () => {
  const run = await harness();
  try {
    const descriptor = await run.launch({
      answers: [interactive(UUID, run.workspace), interactive(UUID, run.workspace), noLive],
      wait: {},
    });
    assert.equal(run.notices(), 1, "the one-shot notice fires exactly once");
    assert.deepEqual(run.steps, [5_000, 5_000], "one fresh check per fixed interval, in sequence");
    assert.equal(run.probes.length, 3, "the initial read plus one check per step");
    // Every check is a fresh admission of the same exact session and workspace,
    // against the launcher's own resolved executable and its re-stat'd identity.
    const resolved = await realpath(run.file);
    const image = await stat(resolved, { bigint: true });
    assert.equal(run.probes.length >= 2, true, "the initial read plus at least one recheck");
    for (const probe of run.probes) {
      assert.equal(probe.sessionId, UUID);
      assert.equal(probe.workspace, run.workspace);
      assert.equal(probe.cwd, run.workspace);
      assert.equal(probe.file, resolved, "the same exact executable every time");
      assert.equal(probe.identity.dev, image.dev, "the executable's identity is observed for this probe");
      assert.equal(probe.identity.ino, image.ino);
    }
    assert.notEqual(run.probes[0], run.probes[1], "a recheck is a new admission, not a cached request");
    assert.deepEqual([descriptor.args.at(-2), descriptor.args.at(-1)], ["--resume", UUID]);
    assert.equal(descriptor.cwd, run.workspace);
    assert.ok(!descriptor.args.includes("attach"), "never a bare attach");
    assert.ok(!descriptor.args.includes("--session-id"), "never a fresh conversation");
  } finally {
    await run.cleanup();
  }
});

test("#953 a wait that ends with the session still open is bounded, ends unavailable, and starts nothing", hostOnly, async () => {
  const run = await harness();
  try {
    const still = interactive(UUID, run.workspace);
    const error = await run.refusal({
      answers: Array.from({ length: 10 }, () => still),
      wait: {},
      timing: { intervalMs: 5_000, deadlineMs: 45_000 },
    });
    restoreError(error, "interactive-session-open");
    assert.equal(run.notices(), 1);
    assert.equal(run.steps.length, 9, "45s / 5s: nine steps, and the ninth reaches the row's bound");
    assert.equal(run.probes.length, 9, "the initial read plus eight rechecks — the bound is reached before the ninth starts");
    assert.deepEqual(run.steps, Array.from({ length: 9 }, () => CLAUDE_RESTORE_WAIT_INTERVAL_MS));
    assert.equal(CLAUDE_RESTORE_WAIT_DEADLINE_MS, 45_000);
  } finally {
    await run.cleanup();
  }
});

test("#953 the last step is capped to the time that is left and the bound is checked before any probe starts", hostOnly, async () => {
  const run = await harness();
  try {
    const still = interactive(UUID, run.workspace);
    const error = await run.refusal({
      answers: Array.from({ length: 6 }, () => still),
      wait: {},
      timing: { intervalMs: 5_000, deadlineMs: 12_000 },
    });
    restoreError(error, "interactive-session-open");
    // Two full steps, then a step capped to the two seconds that remain. That
    // step uses the row's bound up, so no check is started after it: the wait
    // never overruns its bound by a whole interval plus a probe.
    assert.deepEqual(run.steps, [5_000, 5_000, 2_000], "no step is ever scheduled past the row's bound");
    assert.equal(run.probes.length, 3, "the initial read and two rechecks, and no probe at or after the bound");
    assert.equal(run.notices(), 1);
  } finally {
    await run.cleanup();
  }
});

test("#953 a probe still running when the bound is reached is ended, and its answer is never a launch", hostOnly, async () => {
  const run = await harness();
  try {
    let held: AbortSignal | undefined;
    const error = await run.refusal({
      answers: [],
      wait: {},
      // The waiter's own production clock and step on a compressed scale, so the
      // probe is genuinely still open when the row's bound arrives.
      realTiming: true,
      timing: { intervalMs: 20, deadlineMs: 80 },
      onProbe: (index, signal) => {
        if (index >= 1) held = signal;
      },
      inventory: async (index, query) => {
        if (index === 0) return interactive(UUID, run.workspace);
        const signal = query.signal;
        // Answers nothing on its own: only the row's bound can end it.
        return await new Promise<NativeClaudeDaemonAttachOutcome>((_resolve, reject) => {
          const stop = (): void => reject(new Error("the held probe was ended by the row's bound"));
          if (signal?.aborted === true) stop();
          else signal?.addEventListener("abort", stop, { once: true });
          setTimeout(stop, 20_000);
        });
      },
    });
    restoreError(error, "interactive-session-open");
    assert.ok(held !== undefined, "every probe runs under the waiter's own signal");
    assert.equal(held!.aborted, true, "the bound ended the in-flight probe instead of being waited out");
    assert.equal(run.probes.length, 2, "the initial read and the one probe the bound ended");
    assert.equal(run.notices(), 1, "the row still reported the wait it is in");
  } finally {
    await run.cleanup();
  }
});

test("#953 an unproven or mismatched recheck never becomes a POSIX legacy resume", hostOnly, async () => {
  for (const [reason, expected] of [
    ["inventory-failed", "inventory-unavailable"],
    ["inventory-timeout", "inventory-unavailable"],
    ["unverified-build", "inventory-unavailable"],
    ["ambiguous-session", "inventory-unavailable"],
    ["session-not-attachable", "inventory-unavailable"],
    ["inventory-cleanup-unconfirmed", "inventory-cleanup-unconfirmed"],
    ["workspace-mismatch", "workspace-mismatch"],
  ] as const) {
    const run = await harness();
    try {
      const error = await run.refusal({
        answers: [interactive(UUID, run.workspace), unavailable(reason)],
        wait: {},
      });
      restoreError(error, expected);
      assert.equal(run.probes.length, 2, "the wait stops at the first unproven answer");
      assert.deepEqual(run.steps, [5_000]);
      assert.equal(run.notices(), 1);
    } finally {
      await run.cleanup();
    }
  }
});

test("#953 a session that became a live background job still goes through the existing attach admission", hostOnly, async () => {
  const run = await harness();
  try {
    // The exact job is now attachable, but this launch armed no durable route, so
    // the EXISTING admission refuses it. The point is what does NOT happen: the
    // wait never turns a live job into an ordinary `--resume`.
    const error = await run.refusal({
      answers: [interactive(UUID, run.workspace), liveJob(UUID, run.workspace)],
      wait: {},
    });
    restoreError(error, "managed-route-unavailable");
    assert.equal(run.probes.length, 2);
    assert.equal(run.notices(), 1);
  } finally {
    await run.cleanup();
  }
});

test("#953 a cancelled wait stops probing and never spawns, whatever the answer was", hostOnly, async () => {
  for (const when of ["during-step", "during-probe"] as const) {
    const run = await harness();
    const controller = new AbortController();
    try {
      const error = await run.refusal({
        answers: Array.from({ length: 8 }, () => interactive(UUID, run.workspace)),
        wait: { signal: controller.signal },
        onStep: (index) => {
          if (when === "during-step" && index === 0) controller.abort();
        },
        onProbe: (index) => {
          if (when === "during-probe" && index === 1) controller.abort();
        },
      });
      if (when === "during-step") {
        // The step itself is what a Stop interrupts, so no second check runs.
        assert.match(error.message, /cancelled/u);
        assert.equal(run.probes.length, 1);
        assert.deepEqual(run.steps, [5_000]);
      } else {
        assert.match(error.message, /cancelled/u);
        assert.equal(run.probes.length, 2, "the in-flight answer is observed, and nothing follows it");
      }
      assert.equal(run.notices(), 1);
    } finally {
      controller.abort();
      await run.cleanup();
    }
  }
});

test("#953 a bound of exactly one step reaches expiry before the next check is started", hostOnly, async () => {
  const run = await harness();
  try {
    const error = await run.refusal({
      answers: [interactive(UUID, run.workspace)],
      wait: {},
      timing: { intervalMs: 5_000, deadlineMs: 5_000 },
    });
    restoreError(error, "interactive-session-open");
    assert.deepEqual(run.steps, [5_000], "one step, capped to the whole bound");
    assert.equal(run.probes.length, 1, "the bound is checked before a probe, so a row never starts a check it cannot honor");
    assert.equal(run.notices(), 1);
  } finally {
    await run.cleanup();
  }
});

test("#953 a conversation the inventory never listed stays the ordinary exact resume", hostOnly, async () => {
  const run = await harness();
  try {
    const descriptor = await run.launch({ answers: [noLive] });
    assert.deepEqual([descriptor.args.at(-2), descriptor.args.at(-1)], ["--resume", UUID]);
    assert.deepEqual(run.steps, [], "an absent conversation never enters the wait");
    assert.equal(run.notices(), 0);
    assert.equal(run.probes.length, 1);
    const other = await run.launch({ answers: [noLive], wait: {} });
    assert.deepEqual(other.args.at(-1), UUID, "the opt-in changes nothing for a conversation that is not open");
  } finally {
    await run.cleanup();
  }
});

test("#953 a fresh launch and a deliberate resume without the opt-in never enter the wait", hostOnly, async () => {
  const run = await harness();
  try {
    // A fresh New of the same target with the SAME opt-in present: there is no
    // remembered conversation to wait for, so nothing is consulted at all.
    const fresh = await run.launch({
      answers: [noLive],
      resume: false,
      wait: {},
    });
    assert.ok(!fresh.args.includes("--resume"), "a fresh launch carries no resume");
    assert.equal(run.probes.length, 0, "a fresh launch never consults the inventory");
    assert.deepEqual(run.steps, []);
    assert.equal(run.notices(), 0);
    // A deliberate (non-opt-in) resume of the same conversation keeps the
    // immediate refusal of the first case: the wait is only ever the roster's own.
    const deliberate = await harness();
    try {
      const error = await deliberate.refusal({ answers: [interactive(UUID, deliberate.workspace)] });
      restoreError(error, "inventory-unavailable");
      assert.equal(deliberate.probes.length, 1);
      assert.deepEqual(deliberate.steps, []);
      assert.equal(deliberate.notices(), 0);
    } finally {
      await deliberate.cleanup();
    }
  } finally {
    await run.cleanup();
  }
});

// --- #953: a delayed answer is admitted exactly as freshly as a first one ---

/** The image grammar the resolver admits, used only through a synthetic runner. */
const ISSUED_FILE = "/opt/claude/versions/2.1.334";
const ISSUED_IDENTITY: NativeClaudeExecutableIdentity = { dev: 64769n, ino: 123456n };
const SHORT = UUID.slice(0, 8);

function inventoryRows(workspace: string, sessionId: string): string {
  return `${JSON.stringify([{
    pid: 4242, id: SHORT, cwd: workspace, kind: "background", startedAt: 1_796_000_000_000,
    sessionId, name: "restored", status: "idle", state: "done",
  }], null, 2)}\n`;
}

/**
 * One genuinely issued `exact-live-job` of the exact conversation: the real
 * resolver with a synthetic provider inventory and configuration observation,
 * so a delayed attach is offered the same proof a fresh answer carries. The
 * provider is never executed and no lane is connected to.
 */
async function issuedLiveJob(query: NativeClaudeDaemonAttachRequest, configDir: string): Promise<NativeClaudeDaemonAttachOutcome> {
  const outcome = await resolveNativeClaudeDaemonAttach({
    ...query,
    file: ISSUED_FILE,
    identity: ISSUED_IDENTITY,
    env: { ...query.env, CLAUDE_CONFIG_DIR: configDir },
    configObserver: async () => "synthetic-config-fingerprint",
    runner: async (_file, args) => args.length === 1 && args[0] === "--version"
      ? { kind: "completed", image: "image-a", stdout: `${CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION} (Claude Code)\n` }
      : { kind: "completed", image: "image-a", stdout: inventoryRows(query.workspace, query.sessionId) },
  });
  assert.equal(outcome.outcome, "exact-live-job", `the fixture live job must resolve: ${JSON.stringify(outcome)}`);
  return outcome;
}

/** Release every lease a descriptor owns, so the fixture leaves nothing staged. */
async function releaseLeases(descriptor: NativeCliLaunchDescriptor): Promise<void> {
  if (descriptor.nativeHook?.observation === "prepared") await descriptor.nativeHook.lease.cleanup();
  if (descriptor.nativeMcp?.mcp === "prepared") await descriptor.nativeMcp.lease.cleanup();
}

test("#953 a delayed affirmative live answer runs the whole POSIX attach admission, and a rebound binding survives none of it", hostOnly, async () => {
  const run = await harness();
  try {
    const configDir = join(run.root, "claude-config");
    await mkdir(configDir);
    const route = await routeFixture(run.root, run.workspace, "slot-953");
    const published = await route.publish({
      providerConversationId: UUID, ownerConversationId: OWNER_BEFORE, inboxSocketPath: "/tmp/prg-953-inbox-before.sock",
    });
    const saved = await route.read();
    assert.ok(saved !== undefined && saved.revision === published, "the restoration has a saved binding to reuse");
    const entries = await route.entries();

    // Positive control: with the binding unchanged, the waited row attaches.
    const attached = await run.launch({
      answers: [interactive(UUID, run.workspace)],
      wait: {},
      attach: { route },
      inventory: async (index, query) => index === 0
        ? interactive(UUID, run.workspace)
        : await issuedLiveJob(query, configDir),
    });
    assert.equal(run.notices(), 1, "the waited row reported its one-shot notice once");
    try {
      assert.deepEqual(attached.args, ["attach", SHORT], "the existing attach invocation, unchanged");
      assert.equal(attached.claudeAttachRouting?.attached, true);
      assert.equal(attached.claudeAttachRouting?.conversationId, UUID);
      assert.equal(attached.claudeAttachRouting?.ownerConversationId, OWNER_BEFORE, "the saved owner is carried forward");
      const republished = await route.read();
      assert.equal(republished?.revision, published + 1, "the attach republishes the saved slot once");
    } finally {
      await releaseLeases(attached);
    }

    // Another publisher rebinds the exact saved slot WHILE this row waits. The
    // affirmative live answer that follows is refused: no descriptor, and no
    // route write over the newer binding.
    let rebound: number | undefined;
    const noticesBeforeRebind = run.notices();
    const error = await run.refusal({
      answers: [interactive(UUID, run.workspace)],
      wait: {},
      attach: { route },
      onProbe: async (index) => {
        if (index === 1) {
          rebound = await route.publish({
            providerConversationId: OTHER, ownerConversationId: OWNER_AFTER, inboxSocketPath: "/tmp/prg-953-inbox-after.sock",
          });
        }
      },
      inventory: async (index, query) => index === 0
        ? interactive(UUID, run.workspace)
        : await issuedLiveJob(query, configDir),
    });
    restoreError(error, "managed-route-unavailable");
    assert.equal(run.notices() - noticesBeforeRebind, 1, "the waiting row reported its one-shot notice");
    assert.ok(rebound !== undefined && rebound > published + 1, "the rebind happened during the wait");
    let after = await route.read();
    assert.equal(after?.revision, rebound, "the launcher wrote no route over the rebound binding");
    assert.equal(after?.providerConversationId, OTHER, "the newer binding is left exactly as its publisher left it");
    assert.deepEqual(await route.entries(), entries, "the refused launch added nothing to the route store");

    // The subtler rebind: the SAME conversation, a different owner and inbox.
    // Target equality alone is not enough to reuse a stale lane.
    const sameTarget = await route.publish({
      providerConversationId: UUID, ownerConversationId: OWNER_BEFORE, inboxSocketPath: "/tmp/prg-953-inbox-before.sock",
    });
    let relaned: number | undefined;
    const relanedError = await run.refusal({
      answers: [interactive(UUID, run.workspace)],
      wait: {},
      attach: { route },
      onProbe: async (index) => {
        if (index === 1) {
          relaned = await route.publish({
            providerConversationId: UUID, ownerConversationId: OWNER_AFTER, inboxSocketPath: "/tmp/prg-953-inbox-after.sock",
          });
        }
      },
      inventory: async (index, query) => index === 0
        ? interactive(UUID, run.workspace)
        : await issuedLiveJob(query, configDir),
    });
    restoreError(relanedError, "managed-route-unavailable");
    after = await route.read();
    assert.equal(after?.revision, relaned, `the re-laned binding (from revision ${sameTarget}) is untouched`);
    assert.equal(after?.ownerConversationId, OWNER_AFTER);
    assert.deepEqual(await route.entries(), entries, "still nothing added to the route store");
  } finally {
    await run.cleanup();
  }
});

test("#953 a replaced or retargeted executable is never launched from a pre-wait observation", hostOnly, async () => {
  // Replaced image: the same path, a different inode. The check that refuses it
  // runs INSIDE the probe the row raced, on both sides of the read, so a stalled
  // attribution can only ever stall that raced probe, never the row's bound.
  const replaced = await harness();
  try {
    const error = await replaced.refusal({
      answers: [interactive(UUID, replaced.workspace), noLive],
      wait: {},
      onProbe: async (index) => {
        if (index !== 1) return;
        await rm(replaced.file);
        await writeFile(replaced.file, "#!/bin/sh\necho never invoked\n");
        await chmod(replaced.file, 0o755);
      },
    });
    restoreError(error, "inventory-unavailable");
    assert.equal(replaced.probes.length, 2, "the affirmative answer arrived, and the read's own attribution refused it");
    assert.deepEqual(replaced.steps, [CLAUDE_RESTORE_WAIT_INTERVAL_MS], "and the row never polled again afterwards");
    assert.equal(replaced.notices(), 1);
  } finally {
    await replaced.cleanup();
  }

  // Retargeted image: the same inode reached through another path, so the
  // configured target no longer resolves to the executable this launch admitted
  // while the identity check alone would still pass.
  const retargeted = await harness();
  try {
    const error = await retargeted.refusal({
      answers: [interactive(UUID, retargeted.workspace), noLive],
      wait: {},
      onProbe: async (index) => {
        if (index !== 1) return;
        const twin = join(retargeted.bin, "twin");
        await link(await realpath(retargeted.file), twin);
        await rm(retargeted.file);
        await symlink(twin, retargeted.file);
      },
    });
    restoreError(error, "inventory-unavailable");
    assert.equal(retargeted.probes.length, 2);
    assert.deepEqual(retargeted.steps, [CLAUDE_RESTORE_WAIT_INTERVAL_MS]);
    assert.equal(retargeted.notices(), 1);
  } finally {
    await retargeted.cleanup();
  }
});

test("#953 a delayed read whose image is replaced while it is in flight authorizes nothing", hostOnly, async () => {
  // A cleanup that could not be confirmed keeps its veto through the image change.
  for (const [answer, expected] of [[noLive, "inventory-unavailable"],
    [unavailable("inventory-cleanup-unconfirmed"), "inventory-cleanup-unconfirmed"]] as const) {
    const run = await harness();
    let enteredProbe!: () => void;
    const inFlight = new Promise<void>((resolve) => { enteredProbe = resolve; });
    let answerRead!: () => void;
    const replaced = new Promise<void>((resolve) => { answerRead = resolve; });
    try {
      // Gated: the second read is held open until the fixture has replaced the
      // image behind the exact canonical pathname, so the affirmative answer it
      // eventually returns was produced by a read of the admitted image while the
      // target that exists now is a different one. The probe re-resolves and then
      // takes its identity observation last, so that answer is refused here.
      const refusal = run.refusal({
        answers: [interactive(UUID, run.workspace)],
        wait: {},
        onProbe: async (index) => {
          if (index === 1) enteredProbe();
        },
        inventory: async (index) => {
          if (index === 0) return interactive(UUID, run.workspace);
          await replaced;
          return answer;
        },
      });
      await inFlight;
      await rm(run.file);
      await writeFile(run.file, "#!/bin/sh\necho never invoked\n");
      await chmod(run.file, 0o755);
      answerRead();
      const error = await refusal;
      restoreError(error, expected);
      assert.equal(run.probes.length, 2, "the answer was refused where it was read");
      assert.deepEqual(run.steps, [CLAUDE_RESTORE_WAIT_INTERVAL_MS], "and no further check was scheduled");
      assert.equal(run.notices(), 1);
    } finally {
      answerRead();
      await run.cleanup();
    }
  }
});

test("#953 an image that disappears during a delayed read is refused by that read's own attribution", hostOnly, async () => {
  const run = await harness();
  try {
    const error = await run.refusal({
      answers: [interactive(UUID, run.workspace), noLive],
      wait: {},
      // The fixture-owned image is gone by the time the read that this probe ran
      // comes back: the identity the probe must compare against cannot even be
      // observed, so its affirmative answer is discarded inside the probe.
      onProbe: async (index) => {
        if (index !== 1) return;
        await rm(run.file);
      },
    });
    restoreError(error, "inventory-unavailable");
    assert.equal(run.probes.length, 2, "the answer was refused where it was observed");
    assert.deepEqual(run.steps, [CLAUDE_RESTORE_WAIT_INTERVAL_MS], "and no further check was scheduled");
    assert.equal(run.notices(), 1);
  } finally {
    await run.cleanup();
  }
});

test("#953 an image replaced before a check is refused before any further inventory command runs", hostOnly, async () => {
  const run = await harness();
  try {
    const error = await run.refusal({
      answers: [interactive(UUID, run.workspace)],
      wait: {},
      // The fixture-owned image is replaced while the row waits, BEFORE the next
      // check is attempted: that check never reaches the provider at all.
      onProbe: async (index) => {
        if (index !== 0) return;
        await rm(run.file);
        await writeFile(run.file, "#!/bin/sh\necho never invoked\n");
        await chmod(run.file, 0o755);
      },
    });
    restoreError(error, "inventory-unavailable");
    assert.equal(run.probes.length, 1, "the refused check asked the provider nothing");
    assert.equal(run.notices(), 1);
  } finally {
    await run.cleanup();
  }
});

test("#953 a delayed closed-conversation answer carries the saved owner only while the saved binding is unchanged", hostOnly, async () => {
  const run = await harness();
  try {
    const route = await routeFixture(run.root, run.workspace, "slot-953");
    await route.publish({ providerConversationId: UUID, ownerConversationId: OWNER_BEFORE, inboxSocketPath: "/tmp/prg-953-inbox-before.sock" });

    // Positive: the conversation closed and the binding is the one this launch
    // read, so the exact `--resume` runs and the saved owner is carried forward.
    const resumed = await run.launch({
      answers: [interactive(UUID, run.workspace), noLive],
      wait: {},
      attach: { route },
    });
    try {
      assert.deepEqual([resumed.args.at(-2), resumed.args.at(-1)], ["--resume", UUID], "the same exact remembered conversation");
      const marker = resumed.env.PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE;
      assert.ok(marker !== undefined, "the resumed launch arms its own route under a new seed");
      const armedLaunchId = basename(marker).replace(/\.seed\.json$/u, "");
      const armed = await readNativeClaudeAttachRouteForLaunch(route.stateRoot, armedLaunchId);
      assert.ok(armed.status === "loaded", "the armed route is the launch's own committed route");
      assert.equal(armed.route.providerConversationId, UUID);
      assert.equal(armed.route.ownerConversationId, OWNER_BEFORE, "the confirmed saved owner is carried forward");
      assert.notEqual(armed.route.launchId, route.launchId, "a delayed resume never rewrites the saved slot");
    } finally {
      await releaseLeases(resumed);
    }

    // Negative: the same answer, but the binding was rebound while the row
    // waited. Nothing is composed, and no owner is carried into a new route.
    const entries = await route.entries();
    let rebound: number | undefined;
    const error = await run.refusal({
      answers: [interactive(UUID, run.workspace), noLive],
      wait: {},
      attach: { route },
      onProbe: async (index) => {
        if (index === 1) {
          rebound = await route.publish({
            providerConversationId: OTHER, ownerConversationId: OWNER_AFTER, inboxSocketPath: "/tmp/prg-953-inbox-after.sock",
          });
        }
      },
    });
    restoreError(error, "managed-route-unavailable");
    assert.ok(rebound !== undefined);
    const after = await route.read();
    assert.equal(after?.revision, rebound, "the rebound binding is left exactly as its publisher left it");
    assert.deepEqual(await route.entries(), entries, "the refused resume armed no new route");
  } finally {
    await run.cleanup();
  }
});

test("#953 a publication that commits while the delayed attach's write is queued is never overwritten", hostOnly, async () => {
  const run = await harness();
  try {
    const configDir = join(run.root, "claude-config");
    await mkdir(configDir);
    const route = await routeFixture(run.root, run.workspace, "slot-953");
    await route.publish({ providerConversationId: UUID, ownerConversationId: OWNER_BEFORE, inboxSocketPath: "/tmp/prg-953-inbox-before.sock" });
    const entries = await route.entries();

    // A competing publication takes the store's serialized turn and holds it
    // after its own prior-state read, just before its commit. While it holds
    // that turn, this launch reads the OLD binding — so the launcher's own
    // confirmation cannot be what stops it. The competitor always commits
    // shortly after, so the refusal can only come from the store's own fence.
    let holding = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const competing = route.publish(
      { providerConversationId: OTHER, ownerConversationId: OWNER_AFTER, inboxSocketPath: "/tmp/prg-953-inbox-after.sock" },
      { beforeCommit: async () => { holding = true; await gate; } },
    );
    setTimeout(() => release(), 60);

    let sequenced = false;
    const error = await run.refusal({
      answers: [interactive(UUID, run.workspace)],
      wait: {},
      attach: { route },
      inventory: async (index, query) => {
        if (index === 0) return interactive(UUID, run.workspace);
        if (!sequenced) {
          sequenced = true;
          for (let attempt = 0; attempt < 400 && holding === false; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
          assert.equal(holding, true, "the competing publication holds the store's turn before committing");
        }
        return await issuedLiveJob(query, configDir);
      },
    });
    restoreError(error, "managed-route-unavailable");
    const revision = await competing;
    const after = await route.read();
    assert.equal(after?.revision, revision, "the newer publication survives: this launch wrote nothing over it");
    assert.equal(after?.providerConversationId, OTHER, "the newer binding is left exactly as its publisher left it");
    assert.deepEqual(await route.entries(), entries, "the refused attach added nothing to the route store");
  } finally {
    await run.cleanup();
  }
});

test("#953 the bound settles a wait whose probe ignores its cancellation", hostOnly, async () => {
  const run = await harness();
  let releaseProbe!: (answer: NativeClaudeDaemonAttachOutcome) => void;
  // A probe that never looks at its signal: a route read or an executable
  // resolution that takes no signal at all. Only the row's own bound, racing the
  // probe, can settle it — and the affirmative answer it eventually returns must
  // authorize nothing.
  const held = new Promise<NativeClaudeDaemonAttachOutcome>((resolve) => {
    releaseProbe = resolve;
  });
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    const error = await run.refusal({
      answers: [interactive(UUID, run.workspace)],
      wait: {},
      realTiming: true,
      timing: { intervalMs: 20, deadlineMs: 80 },
      inventory: async (index) => {
        if (index === 0) return interactive(UUID, run.workspace);
        watchdog = setTimeout(() => releaseProbe(noLive), 20_000);
        return await held;
      },
    });
    restoreError(error, "interactive-session-open");
    assert.equal(run.notices(), 1, "the row waited exactly once");
    assert.equal(run.probes.length, 2, "the interrupted probe never started another check");
  } finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    releaseProbe(noLive);
    await run.cleanup();
  }
});

test("#953 a row stopped before the wait begins never announces that it is waiting", hostOnly, async () => {
  const run = await harness();
  try {
    const controller = new AbortController();
    controller.abort();
    const error = await run.refusal({
      answers: [interactive(UUID, run.workspace)],
      wait: { signal: controller.signal },
    });
    assert.match(error.message, /restore wait was cancelled$/, "a row that is already gone is simply cancelled");
    assert.equal(run.notices(), 0, "it never announces that it is waiting");
    assert.equal(run.probes.length, 1, "and it never started a check");
    assert.deepEqual(run.steps, [], "and no step was ever scheduled");
  } finally {
    await run.cleanup();
  }
});
