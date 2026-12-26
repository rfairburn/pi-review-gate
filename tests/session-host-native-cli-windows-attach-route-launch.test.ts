/**
 * #912 Windows: the launcher's fresh managed Claude attach route, carried by the
 * ordinary owned FRESH launch of a daemon-restore launcher
 * (`NativeCliLauncherOptions.claudeDaemonRestore` on `win32`), and the ordinary
 * saved-slot rearm and direct attach.
 *
 * Portable checks only. The launch platform is injected as `win32`; the target
 * is a never-executed fixture file; the version probe, target trust, and runner
 * are recording seams; the attach-route store is a recording seam.
 *
 * The lanes are controlled seams that record exactly what they were handed and
 * release once. Separate cases run the REAL hook and review preparations
 * against real temporary roots. No provider, credential, configuration, broker,
 * or process is touched, and every staged artifact and fixture directory is
 * removed in `finally`.
 *
 * The last section covers the manager's pre-spawn fence: a provider answer that
 * still carries the retired legacy marked-descriptor field, or hides one behind
 * a proxy, is refused on Windows before any spawn or lane adoption,
 * without a single getter or proxy trap running. Every unmarked answer, and the
 * whole POSIX path, is untouched.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test, { mock, type TestContext } from "node:test";

import { normalizeConfig } from "../src/config";
import {
  NativeClaudeDaemonRestoreError,
  createNativeCliLauncher,
  fenceUnsupportedWindowsMarkedDescriptor,
  type ClaudeRestoreWaitSleep,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
  type NativeCliLauncherOptions,
  type NativeCliWindowsClaudeAttachRouteStore,
  type NativeCliWindowsClaudeSlotCheck,
} from "../src/session-host/native-cli-launch";
import {
  InstanceManager,
  __test as instanceManagerTest,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type NativeCliLaunch as ManagerNativeCliLaunch,
  type StatusRegistrar,
} from "../src/session-host/instances";
import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachRoutePath,
  nativeClaudeAttachSeedPath,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachPublicationHooks,
  type NativeClaudeAttachPublicationStep,
  type NativeClaudeAttachRoute,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachRouteReadResult,
  type NativeClaudeAttachRouteRearmResult,
  type NativeClaudeAttachRouteWriteResult,
  type NativeClaudeAttachSeedReadResult,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../src/session-host/native-claude-attach-routing-store";
import { NATIVE_CLAUDE_ATTACH_ROUTE_ARG } from "../src/session-host/native-claude-attach-route-carrier";
import { isNativeConversationId } from "../src/session-host/native-conversation";
import type { NativeHookLaunchOutcome } from "../src/session-host/native-hook-launch-prep";
import { NATIVE_HOOK_BOOTSTRAP_ENV, type NativeHookBootstrap } from "../src/session-host/native-hook-protocol";
import type { NativeMcpLaunchOutcome } from "../src/session-host/native-mcp-launch-prep";
import type { NativeMcpBootstrap } from "../src/session-host/native-mcp-protocol";
import { NATIVE_MCP_SERVER_NAME_PREFIX } from "../src/session-host/native-mcp-server-name";
import type { NativeReviewHookLaunchOutcome } from "../src/session-host/native-review-hook-launch-prep";
import { NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV, type NativeReviewBootstrap } from "../src/session-host/native-review-hook-protocol";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import type {
  WindowsClaudeVersionProbe,
  WindowsClaudeVersionProbeRequest,
  WindowsExactImageVersionRunner,
} from "../src/session-host/native-windows-claude-version-probe";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

const ROW = "11111111-1111-4111-8111-111111111111";
const GENERATION = "22222222-2222-4222-8222-222222222222";
const SOCKET = "/tmp/prg-synthetic-status-broker.sock";
const STATUS_TOKEN = "a1".repeat(32);
const MCP_TOKEN = "b2".repeat(32);
const REVIEW_TOKEN = "c3".repeat(32);
const TOKENS = [STATUS_TOKEN, MCP_TOKEN, REVIEW_TOKEN];
/** A synthetic caller-proved state root under LOCALAPPDATA; only ever handed to seams. */
const STATE_ROOT = String.raw`C:\Users\dev\AppData\Local\pi-review-gate\session-host`;
const SLOT = "slot-912-windows";
const LAUNCH_ID = "0123456789abcdef0123456789abcdef";
const SEED_PATH = win32.join(STATE_ROOT, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${LAUNCH_ID}.seed.json`);
/** Synthetic staging directories (directly under the state root) the ordinary lanes name. */
const fixtureLeaseRoot = (n: number): string => win32.join(STATE_ROOT, `staged-00000000-0000-4000-8000-00000000000${n}`);
const HOOK_ROOT = fixtureLeaseRoot(1);
const REVIEW_ROOT = fixtureLeaseRoot(2);
/** A relay lease always owns a root directory. */
const MCP_ROOT = fixtureLeaseRoot(3);
const HOOK_SETTINGS = win32.join(HOOK_ROOT, "claude-hook-settings.json");
const REVIEW_PLUGIN = win32.join(REVIEW_ROOT, "claude-review-plugin");
const MCP_CONFIG = win32.join(MCP_ROOT, "claude-mcp-config.json");
const SERVER_NAME = `${NATIVE_MCP_SERVER_NAME_PREFIX}${"0".repeat(32)}`;
const SUPPORTED_WINDOWS = "2.1.336";
const LIFECYCLE = Object.freeze({ launch: "suspended-image-name-matched", exactChild: "exited-clean", descendants: "witnessed-empty" } as const);
const RUNNER: WindowsExactImageVersionRunner = Object.freeze({
  binding: "exact-image-no-fallback" as const,
  run: async () => Object.freeze({ exactChild: "not-created" as const }),
});

function statusBootstrap(overrides: Partial<NativeHookBootstrap> = {}): NativeHookBootstrap {
  return { version: 1, socketPath: SOCKET, generation: GENERATION, instanceId: ROW, backend: "claude", token: STATUS_TOKEN, ...overrides };
}
function mcpBootstrap(overrides: Partial<NativeMcpBootstrap> = {}): NativeMcpBootstrap {
  return {
    version: 1, type: "native_mcp_bootstrap", socketPath: SOCKET, generation: GENERATION,
    instanceId: "44444444-4444-4444-8444-444444444444", backend: "claude", token: MCP_TOKEN, claudeContinuity: true,
    ...overrides,
  } as NativeMcpBootstrap;
}
function reviewBootstrap(overrides: Partial<NativeReviewBootstrap> = {}): NativeReviewBootstrap {
  return {
    version: 1, socketPath: SOCKET, generation: GENERATION, instanceId: "55555555-5555-4555-8555-555555555555",
    backend: "claude", token: REVIEW_TOKEN, ...overrides,
  };
}

/** A structurally complete policy whose proofs must never run here: every store operation is a seam. */
function inertPolicy(): PeerStatePermissionPolicy {
  const never = (): never => { throw new Error("the permission policy must not be consulted by a seamed store"); };
  return {
    assertOwnerControlledDirectory: never, assertPrivateDirectory: never, assertPrivateFile: never,
    protectCreatedDirectory: never, protectCreatedFile: never,
  } as unknown as PeerStatePermissionPolicy;
}

interface StoreCalls {
  seeds: { stateRoot: string; storage: NativeClaudeAttachStorageOptions }[];
  routes: {
    stateRoot: string; seed: NativeClaudeAttachSeed; input: NativeClaudeAttachRouteInput; storage: NativeClaudeAttachStorageOptions;
    /** How many arguments the store call passed. */
    arity: number;
    /** The in-turn exact-slot check (only a saved-slot resume's stored write carries one). */
    expectSlot?: NativeCliWindowsClaudeSlotCheck;
  }[];
}
const SEED: NativeClaudeAttachSeed = Object.freeze({ version: 1, launchId: LAUNCH_ID, secret: "d4".repeat(32), createdAt: "2026-12-04T00:00:00.000Z" });
function recordingStore(answers: {
  seed?: "created" | "refused";
  route?: "published" | "refused";
  /** Runs inside the route write, before it answers, with its exact arguments. */
  duringWrite?: (write: { stateRoot: string; seed: NativeClaudeAttachSeed; input: NativeClaudeAttachRouteInput }) => Promise<void>;
} = {}): { store: Required<Pick<NativeCliWindowsClaudeAttachRouteStore, "seedPath" | "createSeed" | "writeRoute">>; calls: StoreCalls } {
  const calls: StoreCalls = { seeds: [], routes: [] };
  return {
    calls,
    store: {
      // The store's own lexical derivation, in the Windows flavor the real store
      // uses on a Windows host (this suite may run on any host).
      seedPath: (stateRoot, launchId) => win32.isAbsolute(stateRoot)
        ? win32.join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${launchId}.seed.json`) : undefined,
      createSeed: async (stateRoot, storage) => {
        calls.seeds.push({ stateRoot, storage });
        return answers.seed === "refused" ? { status: "refused", reason: "invalid-state-root" } : { status: "created", seed: SEED };
      },
      writeRoute: async (stateRoot, seed, input, storage, ...rest: [NativeCliWindowsClaudeSlotCheck?]) => {
        calls.routes.push({ stateRoot, seed, input: structuredClone(input), storage, arity: 4 + rest.length,
          ...(rest[0] === undefined ? {} : { expectSlot: rest[0] }) });
        await answers.duringWrite?.({ stateRoot, seed, input });
        return answers.route === "refused" ? { status: "refused", reason: "invalid-route" } : { status: "published", revision: calls.routes.length };
      },
    },
  };
}

/** A probe seam that answers exact evidence (at `version`) for exactly the request it received. */
function echoingProbe(answer: string | "unsettled" = SUPPORTED_WINDOWS): { probe: WindowsClaudeVersionProbe; calls: WindowsClaudeVersionProbeRequest[] } {
  const calls: WindowsClaudeVersionProbeRequest[] = [];
  const probe: WindowsClaudeVersionProbe = async (request) => {
    calls.push(request);
    return answer === "unsettled"
      ? { evidence: "unsettled", reason: "cleanup-unconfirmed", descendants: "unproven" }
      : { evidence: "version", version: answer, rowId: request.target.rowId, file: request.target.file, identity: request.target.identity, lifecycle: LIFECYCLE };
  };
  return { probe, calls };
}

/** What one lane preparation was handed: the locator, any artifact parent, and the explicit protected root. */
interface LaneInput { seedPath: unknown; artifactParent: unknown }
interface Recorder {
  hook: LaneInput[];
  review: LaneInput[];
  mcp: LaneInput[];
  cleanups: { hook: number; review: number; mcp: number };
  /** Roots the REAL preparations staged, and their file texts at staging time. */
  roots: string[];
  texts: string[][];
}
function newRecorder(): Recorder {
  return { hook: [], review: [], mcp: [], cleanups: { hook: 0, review: 0, mcp: 0 }, roots: [], texts: [] };
}
const laneInput = (input: { claudeAttachRouteSeedPath?: string }, artifactParent: unknown): LaneInput =>
  ({ seedPath: input.claudeAttachRouteSeedPath, artifactParent });
type Preparations = Pick<NativeCliLauncherOptions, "nativeHookPreparation" | "nativeReviewPreparation" | "nativeMcpPreparation">;

/** The controlled MCP seam: route-only (closed locator pair, no bootstrap file) when routed, or `answer`. */
type McpAnswer = "prepared" | "unavailable" | "codex-placement" | "throw" | "inline-bootstrap" | "wrong-route" | "null"
  | "empty-args" | "empty-operand" | "sparse-args" | "null-root";
function mcpSeam(recorder: Recorder, answer: McpAnswer = "prepared"): NonNullable<Preparations["nativeMcpPreparation"]> {
  return async (input) => {
    recorder.mcp.push(laneInput(input, input.artifactParent));
    if (answer === "throw") throw new Error("synthetic MCP preparation failure");
    if (answer === "null") return null as unknown as NativeMcpLaunchOutcome;
    if (answer === "unavailable") return { mcp: "unavailable", backend: input.backend, reason: "artifact-path-unprotected" } as NativeMcpLaunchOutcome;
    const routed = input.claudeAttachRouteSeedPath !== undefined;
    // A routed relay names its one config file (the locator travels inside that
    // file); an unmarked one keeps its inline synthetic definition.
    const args = answer === "empty-args" ? []
      : answer === "empty-operand" ? ["--mcp-config="]
        : answer === "sparse-args" ? new Array<string>(1)
          : routed ? [`--mcp-config=${MCP_CONFIG}`]
            : [`--mcp-config=${JSON.stringify({ args: ["relay.js", "--bootstrap-file", "C:\\synthetic\\bootstrap.json"] })}`];
    return {
      mcp: "prepared",
      backend: input.backend,
      route: answer === "wrong-route" ? "claude-mcp-config-file" : "claude-mcp-config",
      placement: answer === "codex-placement" ? "codex-owned-backend" : "claude-tui",
      serverName: input.serverName,
      args,
      lease: {
        root: answer === "null-root" ? null : MCP_ROOT,
        // An inline bootstrap record beside the route locator: a second credential.
        ...(answer === "inline-bootstrap" ? { bootstrapFile: String.raw`C:\synthetic\bootstrap.json` } : {}),
        cleanup: async () => { recorder.cleanups.mcp += 1; return { removed: [], preserved: [] }; },
      },
    } as unknown as NativeMcpLaunchOutcome;
  };
}

/** Every regular file's text under one staged root. */
async function stagedTexts(root: string): Promise<string[]> {
  const texts: string[] = [];
  for (const entry of await readdir(root, { recursive: true })) {
    const path = join(root, entry);
    if ((await stat(path)).isFile()) texts.push(await readFile(path, "utf8"));
  }
  return texts;
}

/** The REAL hook and review preparations, recording inputs and what they staged. */
async function realPreparations(recorder: Recorder): Promise<Preparations> {
  const hookModule = await import("../src/session-host/native-hook-launch-prep");
  const reviewModule = await import("../src/session-host/native-review-hook-launch-prep");
  return {
    nativeHookPreparation: async (input) => {
      recorder.hook.push(laneInput(input, input.claudeArtifactParent));
      const outcome = await hookModule.prepareNativeHookLaunch(input);
      if (outcome.observation === "prepared" && outcome.lease.root !== null) {
        recorder.roots.push(outcome.lease.root);
        recorder.texts.push(await stagedTexts(outcome.lease.root));
      }
      return outcome;
    },
    nativeReviewPreparation: async (input) => {
      recorder.review.push(laneInput(input, input.claudeArtifactParent));
      const outcome = await reviewModule.prepareNativeReviewHookLaunch(input);
      if (outcome.review === "prepared" && outcome.lease.root !== null) {
        recorder.roots.push(outcome.lease.root);
        recorder.texts.push(await stagedTexts(outcome.lease.root));
      }
      return outcome;
    },
    nativeMcpPreparation: mcpSeam(recorder),
  };
}

async function launcherFixture(run: (bin: string, workspace: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-cli-windows-attach-route-")));
  try {
    const bin = join(root, "bin");
    const workspace = join(root, "workspace");
    await mkdir(bin, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(bin, "claude.exe"), "MZ never invoked\n");
    await chmod(join(bin, "claude.exe"), 0o755);
    await run(bin, workspace);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The child environment a caller hands in, including stale markers that must never survive. */
const LAUNCH_ENV = (bin: string): NodeJS.ProcessEnv => ({
  PATH: bin, PATHEXT: ".EXE;.CMD",
  [NATIVE_HOOK_BOOTSTRAP_ENV]: `stale-${STATUS_TOKEN}`,
  [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: `stale-${REVIEW_TOKEN}`,
  PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE: SEED_PATH,
});

function windowsRequest(bin: string, workspace: string, overrides: Partial<NativeCliLaunchRequest> = {}): NativeCliLaunchRequest {
  return {
    workspace,
    env: LAUNCH_ENV(bin),
    nativeHook: { bootstrap: statusBootstrap(), claudeStatusLine: true },
    nativeMcp: { bootstrap: mcpBootstrap(), serverName: SERVER_NAME },
    nativeReview: { bootstrap: reviewBootstrap() },
    claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT },
    ...overrides,
  };
}

async function releaseLeases(descriptor: NativeCliLaunchDescriptor): Promise<void> {
  if (descriptor.nativeHook?.observation === "prepared") await descriptor.nativeHook.lease.cleanup();
  if (descriptor.nativeReview?.review === "prepared") await descriptor.nativeReview.lease.cleanup();
  if (descriptor.nativeMcp?.mcp === "prepared") await descriptor.nativeMcp.lease.cleanup();
}

function assertNoCredentialAnywhere(descriptor: NativeCliLaunchDescriptor): void {
  for (const name of Object.keys(descriptor.env)) {
    assert.doesNotMatch(name, /BOOTSTRAP|ATTACH_ROUTE/iu, `no bootstrap or route marker reaches the child environment (${name})`);
  }
  const surfaces = [...descriptor.args, descriptor.commandLine ?? "", ...Object.values(descriptor.env).map(String)];
  for (const token of TOKENS) {
    assert.equal(surfaces.some((value) => value.includes(token)), false, "no bootstrap token reaches provider argv or environment");
  }
}

function options(extra: Partial<NativeCliLauncherOptions>): NativeCliLauncherOptions {
  return {
    platform: "win32",
    windowsClaudeTargetTrust: () => true,
    windowsClaudeVersionRunner: () => RUNNER,
    ...extra,
  };
}

const CONFIG = normalizeConfig({ enabled: true, externalAgents: {} });

/* ------------------------------------------------------------------------------
 * #911/#912 Windows: the FRESH managed route of a daemon-restore launcher
 * (`NativeCliLauncherOptions.claudeDaemonRestore` on win32), carried by the
 * ordinary owned launch. No marked staging lifecycle, no protected lease proofs:
 * every lane is handed only the exact seed locator and keeps its ordinary staging.
 * Portable: the platform is injected, the store and lanes are recording seams.
 * ---------------------------------------------------------------------------- */

/** What every lane of a fresh managed route is handed: the one locator, no artifact parent. */
const FRESH_LANE_INPUT: LaneInput = Object.freeze({ seedPath: SEED_PATH, artifactParent: undefined });

type FreshLaneAnswer = "prepared" | "unavailable" | "inline-env";

/**
 * Ordinary lanes standing in for the hook and review preparations: a lane handed
 * a locator answers route-only (no environment) unless told to keep an inline
 * marker; an unmarked lane keeps its inline synthetic marker.
 */
function freshPreparations(recorder: Recorder, options: {
  statusLine?: boolean; hook?: FreshLaneAnswer; review?: FreshLaneAnswer; mcp?: McpAnswer;
} = {}): Preparations {
  return {
    nativeHookPreparation: async (input) => {
      recorder.hook.push(laneInput(input, input.claudeArtifactParent));
      if (options.hook === "unavailable") {
        return { observation: "unavailable", backend: input.backend, reason: "hook-entry-unavailable" } as unknown as NativeHookLaunchOutcome;
      }
      const routed = input.claudeAttachRouteSeedPath !== undefined && options.hook !== "inline-env";
      return {
        observation: "prepared",
        backend: input.backend,
        route: "claude-settings-file",
        args: ["--settings", routed ? HOOK_SETTINGS : "hook-settings:inline"],
        environment: routed ? {} : { [NATIVE_HOOK_BOOTSTRAP_ENV]: `inline-${STATUS_TOKEN}` },
        ...(options.statusLine === true ? { claudeStatusLinePrepared: true as const } : {}),
        lease: { root: HOOK_ROOT, cleanup: async () => { recorder.cleanups.hook += 1; return { removed: [], preserved: [] }; } },
      } as unknown as NativeHookLaunchOutcome;
    },
    nativeReviewPreparation: async (input) => {
      recorder.review.push(laneInput(input, input.claudeArtifactParent));
      if (options.review === "unavailable") {
        return { review: "unavailable", backend: input.backend, reason: "artifact-staging-failed" } as NativeReviewHookLaunchOutcome;
      }
      const routed = input.claudeAttachRouteSeedPath !== undefined && options.review !== "inline-env";
      return {
        review: "prepared",
        backend: input.backend,
        route: "claude-plugin-dir",
        args: ["--plugin-dir", routed ? REVIEW_PLUGIN : "review-plugin:inline"],
        environment: routed ? {} : { [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: `inline-${REVIEW_TOKEN}` },
        lease: { root: REVIEW_ROOT, cleanup: async () => { recorder.cleanups.review += 1; return { removed: [], preserved: [] }; } },
      } as unknown as NativeReviewHookLaunchOutcome;
    },
    nativeMcpPreparation: mcpSeam(recorder, options.mcp),
  };
}

/** A daemon-restore Windows launcher (no marked opt-in) over recording lanes and a recording store. */
function freshLauncher(recorder: Recorder, store: NativeCliWindowsClaudeAttachRouteStore,
  lanes: Parameters<typeof freshPreparations>[1] = {}, extra: Partial<NativeCliLauncherOptions> = {}) {
  return createNativeCliLauncher(CONFIG, options({
    ...freshPreparations(recorder, lanes),
    windowsClaudeVersionProbe: echoingProbe().probe,
    windowsClaudeAttachRouteStore: store,
    claudeDaemonRestore: true,
    ...extra,
  }));
}

/** A fixed redacted fresh-route refusal: no path, slot, id, or credential. */
function assertFreshRouteRefusal(error: unknown, reason: RegExp): true {
  assert.ok(error instanceof Error);
  assert.match(error.message, /managed Windows Claude attach route could not be established/u);
  assert.match(error.message, reason);
  for (const secret of [STATE_ROOT, SEED_PATH, SLOT, LAUNCH_ID, ...TOKENS]) {
    assert.equal(error.message.includes(secret), false, "the refusal carries no path, slot, id, or credential");
  }
  return true;
}

test("fresh managed route: an eligible Windows launch is an ordinary owned descriptor whose lanes carry one locator and whose route is published first", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const probe = echoingProbe();
    const launcher = freshLauncher(recorder, store, { statusLine: true }, { windowsClaudeVersionProbe: probe.probe });
    const request = windowsRequest(bin, workspace);
    const descriptor = await launcher("claude", request);
    try {
      // One seed, created with the Windows permission policy as its storage opt-in.
      assert.equal(calls.seeds.length, 1);
      assert.equal(calls.seeds[0]!.stateRoot, STATE_ROOT);
      const policy = calls.seeds[0]!.storage.windowsPermissions as unknown as Record<string, unknown> | undefined;
      for (const method of ["assertOwnerControlledDirectory", "assertPrivateDirectory", "assertPrivateFile", "protectCreatedDirectory", "protectCreatedFile"]) {
        assert.equal(typeof policy?.[method], "function", `the storage opt-in is a usable permission policy (${method})`);
      }
      // Every enabled lane gets exactly the one locator and its ordinary staging.
      for (const lane of [recorder.hook, recorder.review, recorder.mcp]) assert.deepEqual(lane, [FRESH_LANE_INPUT]);

      // An ordinary owned descriptor: unmarked to the manager's pre-spawn fence.
      assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(descriptor), { fence: "unmarked" });
      assert.equal(descriptor.file, join(bin, "claude.exe"));
      assert.equal(descriptor.commandLine, undefined, "the direct native image, no cmd.exe rendering");
      for (const operand of ["--settings", HOOK_SETTINGS, "--plugin-dir", REVIEW_PLUGIN, `--mcp-config=${MCP_CONFIG}`]) {
        assert.equal(descriptor.args.filter((arg) => arg === operand).length, 1, operand);
      }
      assertNoCredentialAnywhere(descriptor);
      assert.equal(probe.calls.length, 0, "no version probe runs without an inbox compatibility request");

      // The exact initial route, published once (unfenced) before the descriptor was returned.
      assert.equal(calls.routes.length, 1);
      const published = calls.routes[0]!;
      assert.equal(published.stateRoot, STATE_ROOT);
      assert.deepEqual(published.seed, SEED);
      assert.equal(published.storage, calls.seeds[0]!.storage);
      assert.equal(published.arity, 4);
      const uuid = published.input.providerConversationId;
      assert.ok(isNativeConversationId(uuid));
      assert.deepEqual(published.input, {
        providerConversationId: uuid,
        statusBootstrap: { ...statusBootstrap(), claudeStatusLineOrdering: true },
        mcpBootstrap: mcpBootstrap(),
        reviewBootstrap: reviewBootstrap(),
        workspace: descriptor.cwd,
        slotId: SLOT,
      });
      assert.equal(descriptor.args.filter((arg) => arg === "--session-id").length, 1);
      assert.equal(descriptor.args[descriptor.args.indexOf("--session-id") + 1], uuid);

      const route = descriptor.claudeAttachRouting!;
      assert.equal(route.launchId, LAUNCH_ID);
      assert.equal(route.conversationId, uuid);
      assert.equal(route.attached, false);
      assert.equal(route.reviewPrepared, true);
      assert.equal(route.statusLinePrepared, true);
      assert.equal(await route.refresh(uuid, new AbortController().signal), undefined, "no daemon status is claimed");

      // The same launch, slot, and seed publish an adopted successor; an inbox is never written.
      assert.equal(await route.publish(uuid, undefined, { socketPath: "C:\\x", hookToken: "y" }), false);
      assert.equal(calls.routes.length, 1);
      const successor = "66666666-6666-4666-8666-666666666666";
      const transcript = String.raw`C:\Users\dev\.claude\projects\w\successor.jsonl`;
      assert.equal(await route.publish(successor, transcript, undefined, uuid), true);
      assert.equal(calls.routes.length, 2);
      assert.deepEqual(calls.routes[1]!.seed, SEED);
      assert.equal(calls.routes[1]!.stateRoot, STATE_ROOT);
      assert.equal(calls.routes[1]!.arity, 4);
      assert.deepEqual(calls.routes[1]!.input, {
        ...published.input, providerConversationId: successor, transcriptPath: transcript, ownerConversationId: uuid,
      });
    } finally {
      await releaseLeases(descriptor);
    }
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "the caller's release reaches every ordinary lease");
  });
});

test("fresh managed route: the shipped hook and review preparations stage the exact locator with no inline credential", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const launcher = createNativeCliLauncher(CONFIG, options({
      ...await realPreparations(recorder),
      windowsClaudeVersionProbe: echoingProbe().probe,
      windowsClaudeAttachRouteStore: store,
      claudeDaemonRestore: true,
    }));
    const descriptor = await launcher("claude", windowsRequest(bin, workspace));
    try {
      for (const lane of [recorder.hook, recorder.review, recorder.mcp]) assert.deepEqual(lane, [FRESH_LANE_INPUT]);
      assert.equal(descriptor.nativeHook?.observation, "prepared");
      assert.equal(descriptor.nativeReview?.review, "prepared");
      assert.equal(recorder.texts.length, 2, "the real observer and review lanes each staged their ordinary artifact");
      const escapedSeed = JSON.stringify(SEED_PATH).slice(1, -1);
      for (const texts of recorder.texts) {
        const all = texts.join("\n");
        assert.ok(all.includes(NATIVE_CLAUDE_ATTACH_ROUTE_ARG) && all.includes(escapedSeed), "the staged command carries the exact locator");
        for (const token of TOKENS) assert.equal(all.includes(token), false, "no bootstrap token is staged");
      }
      assertNoCredentialAnywhere(descriptor);
      assert.equal(calls.routes.length, 1);
      assert.equal(calls.routes[0]!.input.reviewBootstrap?.token, REVIEW_TOKEN, "the review credential lives only in the protected route");
    } finally {
      await releaseLeases(descriptor);
    }
    for (const root of recorder.roots) assert.equal(existsSync(root), false, "each ordinary staged root is released");
  });
});

test("fresh managed route: a declined review lane leaves the launch routed without a review bootstrap", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const descriptor = await freshLauncher(recorder, store, { review: "unavailable" })("claude", windowsRequest(bin, workspace));
    try {
      assert.equal(descriptor.nativeReview?.review, "unavailable");
      assert.equal(calls.routes.length, 1);
      assert.equal("reviewBootstrap" in calls.routes[0]!.input, false);
      assert.equal(calls.routes[0]!.input.statusBootstrap.claudeStatusLineOrdering, undefined, "no ordering bit without a staged statusLine");
      assert.equal(descriptor.claudeAttachRouting?.reviewPrepared, undefined);
      assert.equal(descriptor.claudeAttachRouting?.statusLinePrepared, undefined);
      assert.ok(!descriptor.args.includes("--plugin-dir"));
      assertNoCredentialAnywhere(descriptor);
    } finally {
      await releaseLeases(descriptor);
    }
  });
});

test("fresh managed route: an inadequate request is refused before any seed or lane", async () => {
  await launcherFixture(async (bin, workspace) => {
    const { claudeContinuity: _continuity, ...withoutContinuity } = mcpBootstrap();
    const cases: [Partial<NativeCliLaunchRequest>, RegExp][] = [
      [{ nativeHook: undefined }, /status bootstrap is required/u],
      [{ nativeMcp: undefined }, /MCP continuity bootstrap is required/u],
      [{ nativeMcp: { bootstrap: withoutContinuity, serverName: SERVER_NAME } }, /MCP continuity bootstrap is required/u],
      [{ nativeMcp: { bootstrap: mcpBootstrap({ generation: "33333333-3333-4333-8333-333333333333" }), serverName: SERVER_NAME } }, /one broker endpoint and generation/u],
      [{ nativeReview: { bootstrap: reviewBootstrap({ socketPath: "/tmp/prg-other.sock" }) } }, /one broker endpoint and generation/u],
      [{ claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: "" } }, /exact state root and roster slot/u],
      [{ claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: "bad\nslot" } }, /exact state root and roster slot/u],
      [{ claudeAttachRouting: null as unknown as NativeCliLaunchRequest["claudeAttachRouting"] }, /exact state root and roster slot/u],
      [{ claudeAttachRouting: { stateRoot: "relative\\root", slotId: SLOT } }, /cannot carry an exact route locator/u],
    ];
    for (const [overrides, reason] of cases) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      await assert.rejects(freshLauncher(recorder, store)("claude", windowsRequest(bin, workspace, overrides)),
        (error) => assertFreshRouteRefusal(error, reason), String(reason));
      assert.deepEqual(calls, { seeds: [], routes: [] }, `${String(reason)}: no seed exists`);
      assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []], `${String(reason)}: no lane was staged`);
    }
    // A refused seed stages nothing either.
    const recorder = newRecorder();
    const { store, calls } = recordingStore({ seed: "refused" });
    await assert.rejects(freshLauncher(recorder, store)("claude", windowsRequest(bin, workspace)),
      (error) => assertFreshRouteRefusal(error, /private route seed could not be created/u));
    assert.equal(calls.seeds.length, 1);
    assert.deepEqual([calls.routes], [[]]);
    assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []]);
  });
});

test("fresh managed route: a lane that is not route-only, or a refused publication, refuses with every lease released and nothing unrouted", async () => {
  await launcherFixture(async (bin, workspace) => {
    const cases: [Parameters<typeof freshPreparations>[1], "published" | "refused", RegExp, { hook: number; review: number; mcp: number }][] = [
      [{ hook: "unavailable" }, "published", /status hooks could not be prepared/u, { hook: 0, review: 0, mcp: 1 }],
      [{ hook: "inline-env" }, "published", /status hooks could not be prepared/u, { hook: 1, review: 1, mcp: 1 }],
      [{ review: "inline-env" }, "published", /review lane could not be prepared/u, { hook: 1, review: 1, mcp: 1 }],
      [{ mcp: "unavailable" }, "published", /MCP relay could not be prepared/u, { hook: 1, review: 1, mcp: 0 }],
      [{ mcp: "inline-bootstrap" }, "published", /MCP relay could not be prepared/u, { hook: 1, review: 1, mcp: 1 }],
      [{ mcp: "codex-placement" }, "published", /MCP relay could not be prepared/u, { hook: 1, review: 1, mcp: 1 }],
      [{}, "refused", /initial route could not be published/u, { hook: 1, review: 1, mcp: 1 }],
    ];
    for (const [lanes, routeAnswer, reason, cleanups] of cases) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore({ route: routeAnswer });
      await assert.rejects(freshLauncher(recorder, store, lanes)("claude", windowsRequest(bin, workspace)),
        (error) => assertFreshRouteRefusal(error, reason), String(reason));
      assert.equal(calls.seeds.length, 1);
      assert.equal(calls.routes.length, routeAnswer === "refused" ? 1 : 0, `${String(reason)}: one publication at most, never retried`);
      assert.deepEqual(recorder.cleanups, cleanups, `${String(reason)}: every lease this launch was handed is released once`);
    }
  });
});

test("fresh managed route: wrappers, shims, resumes, saved launch ids, and Codex keep their own paths", async () => {
  await launcherFixture(async (bin, workspace) => {
    // A configured wrapper and a cmd shim keep the unrouted ordinary launch (inline markers, no seed).
    await writeFile(join(bin, "node.exe"), "MZ never invoked\n");
    // Executable on POSIX hosts too, so discovery admits the explicit command portably.
    await chmod(join(bin, "node.exe"), 0o755);
    await writeFile(join(bin, "wrapper.js"), "// never invoked\n");
    const wrapperConfig = normalizeConfig({
      enabled: true,
      externalAgents: { cw: { adapter: "claude-cli", command: join(bin, "node.exe"), args: [join(bin, "wrapper.js")], review: {} } },
    });
    const unrouted = async (config: typeof CONFIG, request: NativeCliLaunchRequest, label: string) => {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const descriptor = await createNativeCliLauncher(config, options({
        ...freshPreparations(recorder), windowsClaudeVersionProbe: echoingProbe().probe,
        windowsClaudeAttachRouteStore: store, claudeDaemonRestore: true,
        windowsClaudeAgentJob: async () => assert.fail(`${label}: no saved-slot inventory runs`),
      }))("claude", request);
      try {
        assert.deepEqual(calls, { seeds: [], routes: [] }, `${label}: no seed or route`);
        assert.equal(descriptor.claudeAttachRouting, undefined, `${label}: no hosted route`);
        assert.ok(Object.keys(descriptor.env).includes(NATIVE_HOOK_BOOTSTRAP_ENV), `${label}: the unrouted launch keeps its inline observer marker`);
        assert.ok(!descriptor.args.includes("--session-id"), `${label}: no fresh route UUID`);
        for (const lane of [recorder.hook, recorder.mcp]) {
          assert.deepEqual(lane.map((entry) => entry.seedPath), [undefined], `${label}: no lane is handed a locator`);
        }
        return descriptor;
      } finally {
        await releaseLeases(descriptor);
      }
    };
    await unrouted(wrapperConfig, windowsRequest(bin, workspace, { targetId: "external:cw" }), "a configured wrapper");
    // A resume WITHOUT the manager's attach routing is still the plain unrouted
    // exact resume; a routed resume is the saved-slot reopen (covered below).
    const resumed = await unrouted(CONFIG, windowsRequest(bin, workspace, { targetId: "claude", claudeAttachRouting: undefined,
      resumeConversationId: "77777777-7777-4777-8777-777777777777" }), "a plain resume");
    assert.equal(resumed.args[resumed.args.indexOf("--resume") + 1], "77777777-7777-4777-8777-777777777777");
    await unrouted(CONFIG, windowsRequest(bin, workspace, { claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT, launchId: LAUNCH_ID } }),
      "a saved launch id (the later saved-slot rearm)");
    // A cmd shim is never admitted either. Its cmd.exe rendering depends on this
    // host's trusted Windows root, so only the route outcome is asserted here.
    await writeFile(join(bin, "claude.cmd"), "@echo never invoked\r\n");
    await chmod(join(bin, "claude.cmd"), 0o755);
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const answer = await createNativeCliLauncher(CONFIG, options({
        ...freshPreparations(recorder), windowsClaudeVersionProbe: echoingProbe().probe,
        windowsClaudeAttachRouteStore: store, claudeDaemonRestore: true,
      }))("claude", windowsRequest(bin, workspace, { env: { ...LAUNCH_ENV(bin), PATHEXT: ".CMD" } })).catch((error: unknown) => error);
      if (answer instanceof Error) {
        assert.doesNotMatch(answer.message, /managed Windows Claude attach route/u, "a cmd shim is not refused as a route");
      } else {
        assert.equal((answer as NativeCliLaunchDescriptor).claudeAttachRouting, undefined, "a cmd shim: no hosted route");
        await releaseLeases(answer as NativeCliLaunchDescriptor);
      }
      assert.deepEqual(calls, { seeds: [], routes: [] }, "a cmd shim: no seed or route");
      assert.deepEqual([...recorder.hook, ...recorder.mcp].map((entry) => entry.seedPath), [undefined, undefined], "a cmd shim: no locator");
    }

    // Codex never stages a Claude route.
    const codexStore = recordingStore();
    await createNativeCliLauncher(CONFIG, options({ windowsClaudeAttachRouteStore: codexStore.store, claudeDaemonRestore: true }))(
      "codex", { workspace, env: { PATH: bin, PATHEXT: ".EXE" }, claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT } },
    ).catch(() => undefined);
    assert.deepEqual(codexStore.calls, { seeds: [], routes: [] });
  });
});

test("fresh managed route: an explicit inbox compatibility request keeps the existing Windows callback probe", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const probe = echoingProbe();
    const descriptor = await freshLauncher(recorder, store, {}, { windowsClaudeVersionProbe: probe.probe })(
      "claude", windowsRequest(bin, workspace, { claudeInboxCompatibility: true }));
    try {
      assert.equal(probe.calls.length, 1, "the ordinary Windows callback probe ran once");
      assert.equal(probe.calls[0]!.target.file, descriptor.file);
      assert.equal(probe.calls[0]!.target.rowId, ROW);
      assert.equal(Object.keys(probe.calls[0]!.env).some((name) => /BOOTSTRAP|ATTACH_ROUTE/iu.test(name)), false);
      assert.equal(descriptor.claudeInboxCompatibility?.compatibility, "verified");
      assert.equal(calls.routes.length, 1);
      assertNoCredentialAnywhere(descriptor);
    } finally {
      await releaseLeases(descriptor);
    }
  });
});

/* ------------------------------------------------------------------------------
 * #911/#912 Windows: the SAVED SLOT reopen of a daemon-restore launcher
 * (`claudeDaemonRestore` on win32 with attach routing and an exact resume UUID).
 * Portable: the platform is injected; the attach-route store (including its typed
 * saved-slot reads and candidate-preserving rearm), the lanes, and the bounded
 * same-profile job read are recording seams. No provider process exists.
 * ---------------------------------------------------------------------------- */

const SAVED_UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OWNER_UUID = "6a1f3e2d-4b5c-4d6e-8f70-819a2b3c4d5e";
const OLD_GENERATION = "88888888-8888-4888-8888-888888888888";
const OLD_TOKENS = ["e5".repeat(32), "f6".repeat(32), "a7".repeat(32)];
const SELECTOR = "a1b2c3d4";
const DAEMON_PID = 4242;
const DAEMON_CANDIDATE = Object.freeze({
  sessionId: SAVED_UUID, endpoint: "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox", hookToken: "synthetic-daemon-token-0123456789",
});
const SEED_DIGEST = createHash("sha256").update(`pi-review-gate-native-claude-attach-seed:v1\n${SEED.secret}`).digest("hex");

/** The protected route a previous host published for the saved slot (the prior generation's bootstraps). */
function savedRoute(workspace: string, overrides: Record<string, unknown> = {}): NativeClaudeAttachRoute {
  return {
    version: 1, launchId: LAUNCH_ID, revision: 3, updatedAt: "2026-12-04T00:00:00.000Z", launchSecretSha256: SEED_DIGEST,
    workspace, slotId: SLOT, providerConversationId: SAVED_UUID, ownerConversationId: OWNER_UUID,
    mcpBootstrap: mcpBootstrap({ generation: OLD_GENERATION, token: OLD_TOKENS[1]! }),
    statusBootstrap: { ...statusBootstrap({ generation: OLD_GENERATION, token: OLD_TOKENS[0]! }), claudeStatusLineOrdering: true },
    reviewBootstrap: reviewBootstrap({ generation: OLD_GENERATION, token: OLD_TOKENS[2]! }),
    windowsDaemonInbox: { ...DAEMON_CANDIDATE },
    ...overrides,
  } as unknown as NativeClaudeAttachRoute;
}

type JobOutcome = Awaited<ReturnType<NonNullable<NativeCliLauncherOptions["windowsClaudeAgentJob"]>>>;
const liveJob = (workspace: string, overrides: Record<string, unknown> = {}): JobOutcome => ({
  outcome: "exact-live-job", sessionId: SAVED_UUID, workspace, selector: { kind: "short-id", value: SELECTOR },
  pid: DAEMON_PID, providerStatus: "idle", providerState: "done", ...overrides,
}) as unknown as JobOutcome;
const notLive = (reason: "no-entry" | "exact-job-not-live"): JobOutcome => ({ outcome: "no-matching-live-job", reason });
const jobUnavailable = (reason: string): JobOutcome => ({ outcome: "unavailable", reason }) as unknown as JobOutcome;

/** A job-read seam answering `answers` in order (the last one repeats), recording each request. */
function jobSeam(answers: (JobOutcome | "throw")[]) {
  const calls: { file: string; workspace: string; sessionId: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }[] = [];
  const read: NonNullable<NativeCliLauncherOptions["windowsClaudeAgentJob"]> = async (request) => {
    calls.push({ ...request });
    const answer = answers[Math.min(calls.length, answers.length) - 1]!;
    if (answer === "throw") throw new Error("synthetic inventory failure");
    return answer;
  };
  return { read, calls };
}

interface SavedCalls {
  reads: { kind: "seed" | "route"; stateRoot: string; launchId: string; storage: NativeClaudeAttachStorageOptions }[];
  rearms: { stateRoot: string; seed: NativeClaudeAttachSeed; input: NativeClaudeAttachRouteInput; storage: NativeClaudeAttachStorageOptions;
    expectSlot?: NativeCliWindowsClaudeSlotCheck }[];
  /** Restore writes the in-turn exact-slot check refused (nothing staged or committed). */
  slotRefusals: ("rearm" | "write")[];
}
/**
 * The recording store plus the saved-slot reads and the candidate-preserving
 * rearm, over one mutable committed route (`state.route`). A published rearm
 * commits the next revision with the input's bootstraps and, like the real store,
 * keeps the candidate of the route it REPLACES only for the same UUID. `rearm`
 * forces a receipt marker; `readBack: "stale"` keeps reads at the pre-rearm route.
 * Like the real serialized store, a rearm or write first lets an earlier queued
 * publication finish (`beforeTurn`), then loads the prior route, then runs the
 * caller's in-turn check (`beforeStaging`); a throwing check fails the write.
 */
function savedStore(route: NativeClaudeAttachRoute | NativeClaudeAttachRouteReadResult, answers: {
  seed?: NativeClaudeAttachSeedReadResult;
  rearm?: "preserved" | "absent" | "refused" | "throw";
  reads?: false;
  readBack?: "stale";
  beforeTurn?: (kind: "rearm" | "write") => void;
} = {}) {
  const base = recordingStore();
  const saved: SavedCalls = { reads: [], rearms: [], slotRefusals: [] };
  const inTurnCheck = async (kind: "rearm" | "write", expectSlot: NativeCliWindowsClaudeSlotCheck | undefined): Promise<boolean> => {
    try {
      await expectSlot?.();
      return true;
    } catch {
      saved.slotRefusals.push(kind);
      return false;
    }
  };
  const fixed: NativeClaudeAttachRouteReadResult | undefined = "status" in route ? route as NativeClaudeAttachRouteReadResult : undefined;
  const state = { route: fixed === undefined ? route as NativeClaudeAttachRoute : undefined };
  const store: NativeCliWindowsClaudeAttachRouteStore = {
    ...base.store,
    ...(answers.reads === false ? {} : {
      readSeed: async (stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions) => {
        saved.reads.push({ kind: "seed", stateRoot, launchId, storage });
        return answers.seed ?? { status: "loaded", seed: SEED };
      },
      readRoute: async (stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachRouteReadResult> => {
        saved.reads.push({ kind: "route", stateRoot, launchId, storage });
        return fixed ?? { status: "loaded", route: structuredClone(state.route!) };
      },
    }),
    writeRoute: async (stateRoot, seed, input, storage, ...rest: [NativeCliWindowsClaudeSlotCheck?]) => {
      answers.beforeTurn?.("write");
      if (!await inTurnCheck("write", rest[0])) return { status: "failed", reason: "publication-failed" };
      return base.store.writeRoute(stateRoot, seed, input, storage, ...rest);
    },
    rearmRoute: async (stateRoot, seed, input, storage, expectSlot?: NativeCliWindowsClaudeSlotCheck): Promise<NativeClaudeAttachRouteRearmResult> => {
      saved.rearms.push({ stateRoot, seed, input: structuredClone(input), storage, ...(expectSlot === undefined ? {} : { expectSlot }) });
      if (answers.rearm === "throw") throw new Error("synthetic rearm failure");
      if (answers.rearm === "refused") return { status: "refused", reason: "launch-mismatch" };
      answers.beforeTurn?.("rearm");
      const prior = state.route;
      if (!await inTurnCheck("rearm", expectSlot)) return { status: "failed", reason: "publication-failed" };
      const revision = (prior?.revision ?? 0) + 1;
      const kept = prior?.windowsDaemonInbox !== undefined && prior.providerConversationId === input.providerConversationId
        ? prior.windowsDaemonInbox : undefined;
      if (prior !== undefined && answers.readBack !== "stale") {
        const { windowsDaemonInbox: _replaced, reviewBootstrap: _review, transcriptPath: _transcript, ...rest } = prior;
        state.route = {
          ...rest, ...structuredClone(input), revision, ownerConversationId: input.ownerConversationId ?? input.providerConversationId,
          ...(kept === undefined ? {} : { windowsDaemonInbox: kept }),
        } as NativeClaudeAttachRoute;
      }
      return { status: "published", revision, windowsDaemonInbox: answers.rearm ?? (kept === undefined ? "absent" : "preserved") };
    },
  };
  return { store, calls: base.calls, saved, state };
}

function savedRequest(bin: string, workspace: string, overrides: Partial<NativeCliLaunchRequest> = {}): NativeCliLaunchRequest {
  return windowsRequest(bin, workspace, {
    targetId: "claude", resumeConversationId: SAVED_UUID,
    claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT, launchId: LAUNCH_ID },
    ...overrides,
  });
}

/** No credential of THIS or the prior generation in the provider argv or environment. */
function assertNoOldOrNewCredential(descriptor: NativeCliLaunchDescriptor): void {
  assertNoCredentialAnywhere(descriptor);
  const surfaces = [...descriptor.args, descriptor.commandLine ?? "", ...Object.values(descriptor.env).map(String)];
  for (const token of [...OLD_TOKENS, DAEMON_CANDIDATE.hookToken]) {
    assert.equal(surfaces.some((value) => value.includes(token)), false, "no saved credential reaches provider argv or environment");
  }
}

test("saved slot: an exact live job is rearmed with the current bootstraps and reopened by the ordinary direct attach", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([liveJob(workspace)]);
    const probe = echoingProbe();
    const descriptor = await freshLauncher(recorder, store, {}, { windowsClaudeAgentJob: jobs.read, windowsClaudeVersionProbe: probe.probe })(
      "claude", savedRequest(bin, workspace));

    // The ordinary direct attach client of the exact unique selector: no wrapper, lane, or hook argv.
    assert.equal(descriptor.file, join(bin, "claude.exe"));
    assert.deepEqual(descriptor.args, ["attach", SELECTOR]);
    assert.equal(descriptor.commandLine, undefined, "the direct native image, no cmd.exe rendering");
    assert.equal(descriptor.cwd, workspace);
    for (const lane of ["nativeHook", "nativeMcp", "nativeReview"] as const) {
      assert.equal(descriptor[lane], undefined, `${lane}: nothing is staged for an attach`);
    }
    assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []], "no lane was prepared");
    assert.deepEqual([calls.seeds.length, calls.routes.length], [0, 0], "no new seed and no plain write");
    assertNoOldOrNewCredential(descriptor);
    assert.equal(probe.calls.length, 0, "no version probe without an inbox compatibility request");

    // (a) the saved seed and route were read with the Windows storage opt-in, read
    // again immediately before the rearm and once more inside its serialized turn
    // (exact tuple under the original seed), and read back after the rearm to bind
    // the exposed candidate to that revision.
    assert.deepEqual(saved.reads.map((read) => [read.kind, read.stateRoot, read.launchId]),
      Array.from({ length: 4 }, () => [["seed", STATE_ROOT, LAUNCH_ID], ["route", STATE_ROOT, LAUNCH_ID]]).flat());
    assert.equal(typeof saved.reads[0]!.storage.windowsPermissions?.assertPrivateFile, "function");

    // (b) exactly one candidate-preserving rearm with the CURRENT generation's bootstraps.
    assert.equal(saved.rearms.length, 1);
    assert.deepEqual(saved.rearms[0]!.seed, SEED);
    assert.equal(typeof saved.rearms[0]!.expectSlot, "function", "the attached rearm carries the in-turn exact-slot check");
    assert.deepEqual(saved.rearms[0]!.input, {
      mcpBootstrap: mcpBootstrap(),
      statusBootstrap: { ...statusBootstrap(), claudeStatusLineOrdering: true },
      reviewBootstrap: reviewBootstrap(),
      workspace, slotId: SLOT, providerConversationId: SAVED_UUID, ownerConversationId: OWNER_UUID,
    });
    // The job was read before the rearm and again (same UUID, selector, PID) before the descriptor.
    assert.equal(jobs.calls.length, 2);
    for (const call of jobs.calls) {
      assert.deepEqual([call.file, call.workspace, call.sessionId], [join(bin, "claude.exe"), workspace, SAVED_UUID]);
      assert.equal(Object.keys(call.env).some((name) => /BOOTSTRAP|ATTACH_ROUTE/iu.test(name)), false, "the inventory sees no marker");
    }

    // The established attached route shape, with the stored candidate still known.
    const route = descriptor.claudeAttachRouting! as typeof descriptor.claudeAttachRouting & {
      windowsManaged?: true; windowsDaemonInbox?: unknown;
      publish: (c: string, t?: string, i?: { socketPath: string; hookToken: string }, o?: string, w?: unknown) => Promise<boolean>;
    };
    assert.equal(route.attached, true);
    assert.equal(route.windowsManaged, true);
    assert.equal(route.launchId, LAUNCH_ID);
    assert.equal(route.conversationId, SAVED_UUID);
    assert.equal(route.ownerConversationId, OWNER_UUID);
    assert.equal(route.reviewPrepared, true);
    assert.equal(route.statusLinePrepared, true);
    assert.equal(route.inbox, undefined);
    assert.deepEqual(route.windowsDaemonInbox, DAEMON_CANDIDATE);

    // Refresh: ordinary inventory, bound to the original UUID and the attached daemon PID.
    const signal = new AbortController().signal;
    assert.equal(await route.refresh(SAVED_UUID, signal), "idle");
    assert.equal(jobs.calls.length, 3);
    assert.equal(jobs.calls[2]!.signal, signal);
    assert.equal(await route.refresh(OWNER_UUID, signal), undefined, "another UUID is never refreshed");
    assert.equal(jobs.calls.length, 3);
    const pidBound = savedStore(savedRoute(workspace));
    const pidJobs = jobSeam([liveJob(workspace), liveJob(workspace), liveJob(workspace, { pid: DAEMON_PID + 1 })]);
    const pidDescriptor = await freshLauncher(newRecorder(), pidBound.store, {}, { windowsClaudeAgentJob: pidJobs.read })(
      "claude", savedRequest(bin, workspace));
    assert.equal(await pidDescriptor.claudeAttachRouting!.refresh(SAVED_UUID, signal), undefined, "another daemon PID is never reported");

    // Republication: no candidate -> the preserving rearm; a fresh candidate -> written as given; never an inbox.
    assert.equal(await route.publish(SAVED_UUID, undefined, undefined, OWNER_UUID), true);
    assert.equal(saved.rearms.length, 2);
    assert.equal("windowsDaemonInbox" in saved.rearms[1]!.input, false);
    assert.equal(saved.rearms[1]!.expectSlot, undefined, "a later republication carries no restore check");
    const fresh = { sessionId: SAVED_UUID, endpoint: "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox-2", hookToken: "synthetic-daemon-token-abcdefghij" };
    assert.equal(await route.publish(SAVED_UUID, undefined, undefined, OWNER_UUID, fresh), true);
    assert.equal(calls.routes.length, 1);
    assert.deepEqual(calls.routes[0]!.input.windowsDaemonInbox, fresh);
    assert.equal(calls.routes[0]!.arity, 4);
    assert.equal(await route.publish(SAVED_UUID, undefined, { socketPath: "C:\\x", hookToken: "y" }), false);
    assert.equal(await route.publish(SAVED_UUID, undefined, undefined, undefined, "not a candidate"), false);
    assert.deepEqual([saved.rearms.length, calls.routes.length], [2, 1]);
  });
});

test("saved slot: an attach with an explicit inbox compatibility request uses the existing Windows version receipt", async () => {
  await launcherFixture(async (bin, workspace) => {
    const { store, saved } = savedStore(savedRoute(workspace));
    const probe = echoingProbe();
    const descriptor = await freshLauncher(newRecorder(), store, {}, {
      windowsClaudeAgentJob: jobSeam([liveJob(workspace)]).read, windowsClaudeVersionProbe: probe.probe,
    })("claude", savedRequest(bin, workspace, { claudeInboxCompatibility: true }));
    assert.deepEqual(descriptor.args, ["attach", SELECTOR]);
    assert.equal(probe.calls.length, 1);
    assert.equal(probe.calls[0]!.target.file, descriptor.file);
    assert.equal(probe.calls[0]!.target.rowId, ROW);
    assert.equal(descriptor.claudeInboxCompatibility?.compatibility, "verified");
    assert.equal(saved.rearms.length, 1);

    // An unsettled probe child is typed unknown settlement, before any rearm or attach.
    const unsettled = savedStore(savedRoute(workspace));
    await assert.rejects(freshLauncher(newRecorder(), unsettled.store, {}, {
      windowsClaudeAgentJob: jobSeam([liveJob(workspace)]).read, windowsClaudeVersionProbe: echoingProbe("unsettled").probe,
    })("claude", savedRequest(bin, workspace, { claudeInboxCompatibility: true })),
    (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-cleanup-unconfirmed");
    assert.equal(unsettled.saved.rearms.length, 0);
    assert.deepEqual([unsettled.calls.seeds, unsettled.calls.routes], [[], []]);
  });
});

test("saved slot: a stopped-slot resume with an unsettled version probe is typed unknown settlement and releases its lanes", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    await assert.rejects(freshLauncher(recorder, store, {}, {
      windowsClaudeAgentJob: jobSeam([notLive("exact-job-not-live")]).read, windowsClaudeVersionProbe: echoingProbe("unsettled").probe,
    })("claude", savedRequest(bin, workspace, { claudeInboxCompatibility: true })),
    (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-cleanup-unconfirmed");
    assert.deepEqual([calls.seeds.length, calls.routes.length, saved.rearms.length], [0, 0, 0], "no route is published and nothing is rearmed");
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "every lease this launch was handed is released once");

    // A FRESH launch keeps its existing untyped refusal for the same probe outcome.
    const fresh = recordingStore();
    await assert.rejects(freshLauncher(newRecorder(), fresh.store, {}, { windowsClaudeVersionProbe: echoingProbe("unsettled").probe })(
      "claude", windowsRequest(bin, workspace, { claudeInboxCompatibility: true })),
    (error) => !(error instanceof NativeClaudeDaemonRestoreError) && /could not settle its exact child/u.test((error as Error).message));
  });
});

test("saved slot: the attached route exposes only the candidate of the committed rearm revision", async () => {
  await launcherFixture(async (bin, workspace) => {
    // A same-UUID republication replaces candidate A with B after the launcher's
    // first route read (here: during the inventory read). The store's rearm keeps
    // B, so B (never the stale A) is what the attached route exposes.
    const replaced = { ...DAEMON_CANDIDATE, endpoint: "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox-b", hookToken: "synthetic-daemon-token-replacement-b" };
    const { store, state, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([liveJob(workspace)]);
    let swapped = false;
    const descriptor = await freshLauncher(newRecorder(), store, {}, {
      windowsClaudeAgentJob: async (request) => {
        if (!swapped) {
          swapped = true;
          state.route = { ...state.route!, revision: state.route!.revision + 1, windowsDaemonInbox: { ...replaced } } as NativeClaudeAttachRoute;
        }
        return jobs.read(request);
      },
    })("claude", savedRequest(bin, workspace));
    assert.deepEqual(descriptor.args, ["attach", SELECTOR]);
    assert.equal(saved.rearms.length, 1);
    const route = descriptor.claudeAttachRouting as typeof descriptor.claudeAttachRouting & { windowsDaemonInbox?: unknown };
    assert.deepEqual(route.windowsDaemonInbox, replaced, "the committed revision's candidate");
    assertNoOldOrNewCredential(descriptor);

    // A same-UUID republication that supersedes the committed rearm revision
    // DURING the final inventory query (same selector and PID) is caught by the
    // revision check of the read-back that follows it: typed refusal, no retry.
    const superseded = savedStore(savedRoute(workspace));
    const finalJobs = jobSeam([liveJob(workspace)]);
    await assert.rejects(freshLauncher(newRecorder(), superseded.store, {}, {
      windowsClaudeAgentJob: async (request) => {
        if (finalJobs.calls.length === 1) {
          const prior = superseded.state.route!;
          superseded.state.route = { ...prior, revision: prior.revision + 1, windowsDaemonInbox: { ...replaced } } as NativeClaudeAttachRoute;
        }
        return finalJobs.read(request);
      },
    })("claude", savedRequest(bin, workspace)),
    (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "managed-route-unavailable");
    assert.equal(finalJobs.calls.length, 2);
    assert.equal(superseded.saved.rearms.length, 1);
    assert.deepEqual(superseded.calls.routes.length, 0);

    // A read-back that cannot show the committed revision (stale), a candidate that
    // vanished from it, or one present beside an "absent" receipt refuses typed.
    for (const [label, answers, routeOverrides] of [
      ["stale read-back", { readBack: "stale" }, {}],
      ["preserved receipt without a committed candidate", { rearm: "preserved" }, { windowsDaemonInbox: undefined }],
      ["absent receipt beside a committed candidate", { rearm: "absent" }, {}],
    ] as [string, Parameters<typeof savedStore>[1], Record<string, unknown>][]) {
      const refused = savedStore(savedRoute(workspace, routeOverrides), answers);
      const refusedJobs = jobSeam([liveJob(workspace)]);
      await assert.rejects(freshLauncher(newRecorder(), refused.store, {}, { windowsClaudeAgentJob: refusedJobs.read })(
        "claude", savedRequest(bin, workspace)),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "managed-route-unavailable", label);
      assert.equal(refused.saved.rearms.length, 1, `${label}: one rearm, never retried`);
      assert.equal(refusedJobs.calls.length, 2, `${label}: one re-query, no retry, no descriptor`);
    }
  });
});

test("saved slot: a seed rebound to another UUID before the write is retained and refuses both attach and resume", async () => {
  const OTHER_UUID = "3c9e1d2a-7b4f-4e8a-9c61-5d2f8a0b7e19";
  const rebound = (prior: NativeClaudeAttachRoute): NativeClaudeAttachRoute => ({
    ...prior, revision: prior.revision + 1, providerConversationId: OTHER_UUID, ownerConversationId: OTHER_UUID,
    windowsDaemonInbox: { ...DAEMON_CANDIDATE, sessionId: OTHER_UUID },
  }) as NativeClaudeAttachRoute;
  await launcherFixture(async (bin, workspace) => {
    // LIVE: the same seed is rebound to another UUID while the inventory runs. The
    // tuple re-read right before the rearm refuses: no rearm, no write, no fallback.
    {
      const recorder = newRecorder();
      const { store, calls, saved, state } = savedStore(savedRoute(workspace));
      const jobs = jobSeam([liveJob(workspace)]);
      let other: NativeClaudeAttachRoute | undefined;
      await assert.rejects(freshLauncher(recorder, store, {}, {
        windowsClaudeAgentJob: async (request) => {
          if (other === undefined) state.route = other = rebound(state.route!);
          return jobs.read(request);
        },
      })("claude", savedRequest(bin, workspace)),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "managed-route-unavailable");
      assert.equal(jobs.calls.length, 1, "live: no further inventory");
      assert.deepEqual([saved.rearms.length, calls.seeds.length, calls.routes.length], [0, 0, 0], "live: nothing is rearmed or written");
      assert.deepEqual(state.route, other, "live: the other UUID's route is retained");
      assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []], "live: no lane was prepared");
    }

    // LIVE, same UUID: a same-UUID republication meanwhile lends its latest
    // metadata (owner, transcript) to the rearm and the attached route.
    {
      const NEW_OWNER = "9d4b2c1e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
      const transcriptPath = join(workspace, `${SAVED_UUID}.jsonl`);
      const { store, saved, state } = savedStore(savedRoute(workspace));
      const jobs = jobSeam([liveJob(workspace)]);
      let bumped = false;
      const descriptor = await freshLauncher(newRecorder(), store, {}, {
        windowsClaudeAgentJob: async (request) => {
          if (!bumped) {
            bumped = true;
            state.route = { ...state.route!, revision: state.route!.revision + 1, ownerConversationId: NEW_OWNER, transcriptPath } as NativeClaudeAttachRoute;
          }
          return jobs.read(request);
        },
      })("claude", savedRequest(bin, workspace));
      assert.deepEqual(descriptor.args, ["attach", SELECTOR]);
      assert.equal(saved.rearms.length, 1);
      assert.equal(saved.rearms[0]!.input.ownerConversationId, NEW_OWNER);
      assert.equal(saved.rearms[0]!.input.transcriptPath, transcriptPath);
      const route = descriptor.claudeAttachRouting! as typeof descriptor.claudeAttachRouting & { transcriptPath?: string };
      assert.equal(route.ownerConversationId, NEW_OWNER);
      assert.equal(route.transcriptPath, transcriptPath);
    }

    // STOPPED: the same seed is rebound to another UUID during the final inventory.
    // The tuple re-read after it refuses before the stored-resume write and every
    // staged lease is released; the other UUID's route is retained.
    {
      const recorder = newRecorder();
      const { store, calls, saved, state } = savedStore(savedRoute(workspace));
      const jobs = jobSeam([notLive("exact-job-not-live")]);
      let other: NativeClaudeAttachRoute | undefined;
      await assert.rejects(freshLauncher(recorder, store, {}, {
        windowsClaudeAgentJob: async (request) => {
          if (jobs.calls.length === 1) state.route = other = rebound(state.route!);
          return jobs.read(request);
        },
      })("claude", savedRequest(bin, workspace)),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "managed-route-unavailable");
      assert.equal(jobs.calls.length, 2, "stopped: the final inventory ran once, never retried");
      assert.deepEqual([saved.rearms.length, calls.seeds.length, calls.routes.length], [0, 0, 0], "stopped: nothing is rearmed or written");
      assert.notEqual(other, undefined);
      assert.deepEqual(state.route, other, "stopped: the other UUID's route is retained");
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "stopped: every staged lease is released once");
    }
  });
});

test("saved slot: the in-turn check retains queued UUID rebinds and newer same-UUID owners", async () => {
  const OTHER_UUID = "3c9e1d2a-7b4f-4e8a-9c61-5d2f8a0b7e19";
  await launcherFixture(async (bin, workspace) => {
    for (const [kind, providerConversationId] of [
      ["rearm", OTHER_UUID], ["write", OTHER_UUID],
      ["rearm", SAVED_UUID], ["write", SAVED_UUID],
    ] as const) {
      // The queued publication commits once the restore write's serialized turn
      // has come, i.e. after every launcher-side re-read prepared the write and
      // before the write loads its prior route: another UUID, or only a newer owner.
      const label = `${kind} (${providerConversationId === SAVED_UUID ? "same UUID, newer owner" : "other UUID"})`;
      const recorder = newRecorder();
      let other: NativeClaudeAttachRoute | undefined;
      const fixture = savedStore(savedRoute(workspace), {
        beforeTurn: (turn) => {
          if (turn !== kind || other !== undefined) return;
          const prior = fixture.state.route!;
          fixture.state.route = other = {
            ...prior, revision: prior.revision + 1, providerConversationId, ownerConversationId: OTHER_UUID,
            windowsDaemonInbox: { ...DAEMON_CANDIDATE, sessionId: providerConversationId },
          } as NativeClaudeAttachRoute;
        },
      });
      const jobs = jobSeam([kind === "rearm" ? liveJob(workspace) : notLive("exact-job-not-live")]);
      await assert.rejects(freshLauncher(recorder, fixture.store, {}, { windowsClaudeAgentJob: jobs.read })(
        "claude", savedRequest(bin, workspace)),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "managed-route-unavailable", label);
      assert.notEqual(other, undefined, `${label}: the queued update ran before the restore write loaded its prior route`);
      assert.deepEqual(fixture.saved.slotRefusals, [kind], `${label}: the in-turn exact-slot check refused`);
      assert.deepEqual(fixture.state.route, other, `${label}: the newer route is retained, never replaced`);
      assert.deepEqual([fixture.calls.seeds.length, fixture.calls.routes.length], [0, 0], `${label}: nothing staged or committed`);
      assert.equal(fixture.saved.rearms.length, kind === "rearm" ? 1 : 0, `${label}: one restore attempt, never retried or switched`);
      assert.equal(jobs.calls.length, kind === "rearm" ? 1 : 2, `${label}: no further inventory`);
      if (kind === "write") assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, `${label}: every staged lease is released once`);
    }
  });
});

test("saved slot: a stopped-slot resume carries the latest same-UUID owner into both the descriptor and the stored write", async () => {
  await launcherFixture(async (bin, workspace) => {
    // Only the logical owner changes, during the final inventory read.
    const NEW_OWNER = "9d4b2c1e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
    const recorder = newRecorder();
    const { store, calls, saved, state } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([notLive("exact-job-not-live")]);
    const descriptor = await freshLauncher(recorder, store, {}, {
      windowsClaudeAgentJob: async (request) => {
        if (jobs.calls.length === 1) {
          state.route = { ...state.route!, revision: state.route!.revision + 1, ownerConversationId: NEW_OWNER } as NativeClaudeAttachRoute;
        }
        return jobs.read(request);
      },
    })("claude", savedRequest(bin, workspace));
    try {
      assert.equal(jobs.calls.length, 2);
      assert.equal(descriptor.args[descriptor.args.indexOf("--resume") + 1], SAVED_UUID);
      assert.deepEqual([saved.rearms.length, saved.slotRefusals.length, calls.seeds.length], [0, 0, 0]);
      assert.equal(calls.routes.length, 1);
      assert.equal(calls.routes[0]!.input.ownerConversationId, NEW_OWNER, "the stored write carries the latest owner");
      assert.equal(calls.routes[0]!.input.providerConversationId, SAVED_UUID);
      assert.equal("windowsDaemonInbox" in calls.routes[0]!.input, false, "still candidate-free");
      assert.equal(descriptor.claudeAttachRouting!.ownerConversationId, NEW_OWNER, "the descriptor carries the latest owner");
      assertNoOldOrNewCredential(descriptor);
    } finally {
      await releaseLeases(descriptor);
    }
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 });
  });
});

test("saved slot: a stopped exact job resumes the same slot and UUID with fresh route-only lanes and no old credential", async () => {
  await launcherFixture(async (bin, workspace) => {
    for (const reason of ["exact-job-not-live", "no-entry"] as const) {
      const recorder = newRecorder();
      const { store, calls, saved } = savedStore(savedRoute(workspace));
      const jobs = jobSeam([notLive(reason)]);
      const descriptor = await freshLauncher(recorder, store, { statusLine: true }, { windowsClaudeAgentJob: jobs.read })(
        "claude", savedRequest(bin, workspace));
      try {
        assert.equal(jobs.calls.length, 2, `${reason}: rechecked after preparation, before the resume route is written`);
        assert.deepEqual(jobs.calls.map((call) => call.sessionId), [SAVED_UUID, SAVED_UUID]);
        assert.equal(descriptor.file, join(bin, "claude.exe"));
        assert.equal(descriptor.args.filter((arg) => arg === "--resume").length, 1);
        assert.equal(descriptor.args[descriptor.args.indexOf("--resume") + 1], SAVED_UUID);
        assert.ok(!descriptor.args.includes("--session-id") && !descriptor.args.includes("attach"), `${reason}: one exact resume only`);
        // Every lane is freshly generated for this host, under the SAVED seed's exact locator.
        for (const lane of [recorder.hook, recorder.review, recorder.mcp]) assert.deepEqual(lane, [FRESH_LANE_INPUT]);
        assertNoOldOrNewCredential(descriptor);
        assert.equal(calls.seeds.length, 0, `${reason}: the saved seed is reused, never a second one`);
        assert.equal(saved.rearms.length, 0, `${reason}: nothing is rearmed`);
        // The initial route: a plain write with only THIS host's current bootstraps and no candidate.
        assert.equal(calls.routes.length, 1);
        assert.deepEqual(calls.routes[0]!.seed, SEED);
        // The stored write carries only the in-turn exact-slot check.
        assert.equal(calls.routes[0]!.arity, 5);
        assert.equal(typeof calls.routes[0]!.expectSlot, "function");
        assert.deepEqual(calls.routes[0]!.input, {
          statusBootstrap: { ...statusBootstrap(), claudeStatusLineOrdering: true },
          mcpBootstrap: mcpBootstrap(),
          reviewBootstrap: reviewBootstrap(),
          workspace, slotId: SLOT, providerConversationId: SAVED_UUID, ownerConversationId: OWNER_UUID,
        });
        const route = descriptor.claudeAttachRouting! as typeof descriptor.claudeAttachRouting & { windowsManaged?: true; windowsDaemonInbox?: unknown };
        assert.equal(route.attached, false);
        assert.equal(route.windowsManaged, true);
        assert.equal(route.conversationId, SAVED_UUID);
        assert.equal(route.ownerConversationId, OWNER_UUID);
        assert.equal(route.windowsDaemonInbox, undefined, `${reason}: the stopped daemon's candidate is not carried`);
        assert.equal(await route.refresh(SAVED_UUID, new AbortController().signal), undefined);
        // A later same-session republication goes through the preserving rearm.
        assert.equal(await route.publish(SAVED_UUID, undefined, undefined, OWNER_UUID), true);
        assert.equal(saved.rearms.length, 1);
        assert.equal(calls.routes.length, 1);
      } finally {
        await releaseLeases(descriptor);
      }
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 });
    }
  });
});

test("saved slot: a resume refuses typed if the job becomes live or the inventory turns inconclusive during preparation", async () => {
  await launcherFixture(async (bin, workspace) => {
    const transitions: [string, JobOutcome | "throw", NativeClaudeDaemonRestoreError["reason"]][] = [
      ["became live", liveJob(workspace), "inventory-unavailable"],
      ["inventory failed", jobUnavailable("inventory-output-failed"), "inventory-unavailable"],
      ["liveness unknown", jobUnavailable("job-state-without-process-evidence"), "inventory-unavailable"],
      ["inventory threw", "throw", "inventory-unavailable"],
      ["workspace mismatch", jobUnavailable("workspace-mismatch"), "workspace-mismatch"],
    ];
    for (const [label, later, reason] of transitions) {
      for (const request of [savedRequest(bin, workspace),
        savedRequest(bin, workspace, { claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT } })]) {
        const recorder = newRecorder();
        const { store, calls, saved } = savedStore(savedRoute(workspace));
        const jobs = jobSeam([notLive("exact-job-not-live"), later]);
        await assert.rejects(freshLauncher(recorder, store, {}, { windowsClaudeAgentJob: jobs.read })("claude", request),
          (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === reason, label);
        assert.equal(jobs.calls.length, 2, `${label}: one recheck, never retried`);
        assert.equal(calls.routes.length, 0, `${label}: the resume route is never written`);
        assert.equal(saved.rearms.length, 0, `${label}: never switched to an attach rearm`);
        assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, `${label}: every staged lease is released once`);
      }
    }
  });
});

test("saved slot: an exact UUID without a saved launch id resumes under a new seed only when no job is live", async () => {
  await launcherFixture(async (bin, workspace) => {
    const request = savedRequest(bin, workspace, { claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT } });
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const descriptor = await freshLauncher(recorder, store, {}, { windowsClaudeAgentJob: jobSeam([notLive("no-entry")]).read })("claude", request);
    try {
      assert.equal(descriptor.args[descriptor.args.indexOf("--resume") + 1], SAVED_UUID);
      assert.ok(!descriptor.args.includes("--session-id"));
      assert.deepEqual(saved.reads, [], "no saved route is read without a launch id");
      assert.equal(calls.seeds.length, 1, "one new seed for this slot");
      assert.equal(calls.routes.length, 1);
      assert.equal(calls.routes[0]!.input.providerConversationId, SAVED_UUID);
      assert.equal("ownerConversationId" in calls.routes[0]!.input, false);
      assertNoOldOrNewCredential(descriptor);
    } finally {
      await releaseLeases(descriptor);
    }

    // A live job with no matching protected binding is refused: nothing is attached, started, or staged.
    const live = savedStore(savedRoute(workspace));
    const liveRecorder = newRecorder();
    await assert.rejects(freshLauncher(liveRecorder, live.store, {}, { windowsClaudeAgentJob: jobSeam([liveJob(workspace)]).read })("claude", request),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "managed-route-unavailable");
    assert.deepEqual(live.calls, { seeds: [], routes: [] });
    assert.deepEqual([live.saved.reads, live.saved.rearms], [[], []]);
    assert.deepEqual([liveRecorder.hook, liveRecorder.review, liveRecorder.mcp], [[], [], []]);
  });
});

test("saved slot: missing, unsafe, inconsistent, or unknown cases refuse typed with no attach, start, resume, or retry", async () => {
  await launcherFixture(async (bin, workspace) => {
    type Case = {
      label: string;
      route?: NativeClaudeAttachRoute | NativeClaudeAttachRouteReadResult;
      store?: Parameters<typeof savedStore>[1];
      jobs?: (JobOutcome | "throw")[];
      request?: Partial<NativeCliLaunchRequest>;
      reason: NativeClaudeDaemonRestoreError["reason"];
      jobCalls: number;
      rearms: number;
    };
    const cases: Case[] = [
      { label: "seed absent", store: { seed: { status: "absent" } }, reason: "managed-route-unavailable", jobCalls: 0, rearms: 0 },
      { label: "seed unsafe", store: { seed: { status: "unavailable", reason: "unsafe-path" } }, reason: "managed-route-unavailable", jobCalls: 0, rearms: 0 },
      { label: "route absent", route: { status: "absent" }, reason: "managed-route-unavailable", jobCalls: 0, rearms: 0 },
      { label: "route bound to another seed", route: savedRoute(workspace, { launchSecretSha256: "0".repeat(64) }), reason: "managed-route-unavailable", jobCalls: 0, rearms: 0 },
      { label: "route for another workspace", route: savedRoute(join(workspace, "other")), reason: "managed-route-unavailable", jobCalls: 0, rearms: 0 },
      { label: "route for another slot", route: savedRoute(workspace, { slotId: "slot-other" }), reason: "managed-route-unavailable", jobCalls: 0, rearms: 0 },
      { label: "route for another UUID", route: savedRoute(workspace, { providerConversationId: OWNER_UUID, windowsDaemonInbox: undefined }), reason: "managed-route-unavailable", jobCalls: 0, rearms: 0 },
      { label: "store without saved reads", store: { reads: false }, reason: "managed-route-unavailable", jobCalls: 0, rearms: 0 },
      { label: "inventory ambiguous", jobs: [jobUnavailable("ambiguous-selector")], reason: "inventory-unavailable", jobCalls: 1, rearms: 0 },
      { label: "inventory unattributed", jobs: [jobUnavailable("unattributed-session")], reason: "inventory-unavailable", jobCalls: 1, rearms: 0 },
      { label: "liveness unknown", jobs: [jobUnavailable("job-state-without-process-evidence")], reason: "inventory-unavailable", jobCalls: 1, rearms: 0 },
      { label: "inventory failed", jobs: [jobUnavailable("inventory-output-failed")], reason: "inventory-unavailable", jobCalls: 1, rearms: 0 },
      { label: "inventory threw", jobs: ["throw"], reason: "inventory-unavailable", jobCalls: 1, rearms: 0 },
      { label: "workspace mismatch", jobs: [jobUnavailable("workspace-mismatch")], reason: "workspace-mismatch", jobCalls: 1, rearms: 0 },
      { label: "live row for another workspace", jobs: [liveJob(join(workspace, "other"))], reason: "inventory-unavailable", jobCalls: 1, rearms: 0 },
      { label: "live row with a malformed selector", jobs: [liveJob(workspace, { selector: { kind: "short-id", value: "ZZZZZZZZ" } })], reason: "inventory-unavailable", jobCalls: 1, rearms: 0 },
      { label: "live row without a positive PID", jobs: [liveJob(workspace, { pid: 0 })], reason: "inventory-unavailable", jobCalls: 1, rearms: 0 },
      { label: "review lane dropped while detached", jobs: [liveJob(workspace)], request: { nativeReview: undefined }, reason: "managed-route-unavailable", jobCalls: 1, rearms: 0 },
      { label: "review lane added while detached", jobs: [liveJob(workspace)], route: savedRoute(workspace, { reviewBootstrap: undefined }), reason: "managed-route-unavailable", jobCalls: 1, rearms: 0 },
      { label: "rearm refused", jobs: [liveJob(workspace)], store: { rearm: "refused" }, reason: "managed-route-unavailable", jobCalls: 1, rearms: 1 },
      { label: "rearm threw", jobs: [liveJob(workspace)], store: { rearm: "throw" }, reason: "managed-route-unavailable", jobCalls: 1, rearms: 1 },
      { label: "rearm preserved an unknown candidate", jobs: [liveJob(workspace)], route: savedRoute(workspace, { windowsDaemonInbox: undefined }), store: { rearm: "preserved" }, reason: "managed-route-unavailable", jobCalls: 2, rearms: 1 },
      { label: "re-query reports another PID", jobs: [liveJob(workspace), liveJob(workspace, { pid: DAEMON_PID + 1 })], reason: "inventory-unavailable", jobCalls: 2, rearms: 1 },
      { label: "re-query reports another selector", jobs: [liveJob(workspace), liveJob(workspace, { selector: { kind: "short-id", value: "deadbeef" } })], reason: "inventory-unavailable", jobCalls: 2, rearms: 1 },
      { label: "job ended before the descriptor", jobs: [liveJob(workspace), notLive("exact-job-not-live")], reason: "inventory-unavailable", jobCalls: 2, rearms: 1 },
      { label: "re-query failed", jobs: [liveJob(workspace), "throw"], reason: "inventory-unavailable", jobCalls: 2, rearms: 1 },
    ];
    for (const entry of cases) {
      const recorder = newRecorder();
      const { store, calls, saved } = savedStore(entry.route ?? savedRoute(workspace), entry.store);
      const jobs = jobSeam(entry.jobs ?? [notLive("no-entry")]);
      await assert.rejects(freshLauncher(recorder, store, {}, { windowsClaudeAgentJob: jobs.read })("claude", savedRequest(bin, workspace, entry.request)),
        (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === entry.reason, entry.label);
      assert.equal(jobs.calls.length, entry.jobCalls, `${entry.label}: inventory reads (never retried)`);
      assert.equal(saved.rearms.length, entry.rearms, `${entry.label}: rearms`);
      assert.deepEqual(calls, { seeds: [], routes: [] }, `${entry.label}: no seed, plain route write, or abort`);
      assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []], `${entry.label}: no lane for a resume or fallback`);
    }

    // A malformed saved-slot request is refused typed before any read or inventory.
    for (const [overrides, reason] of [
      [{ claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT, launchId: "not-a-launch-id" } }, /not one exact launch id/u],
      [{ nativeHook: undefined }, /status bootstrap is required/u],
      [{ nativeMcp: { bootstrap: mcpBootstrap({ generation: OLD_GENERATION }), serverName: SERVER_NAME } }, /one broker endpoint and generation/u],
    ] as [Partial<NativeCliLaunchRequest>, RegExp][]) {
      const { store, calls, saved } = savedStore(savedRoute(workspace));
      const jobs = jobSeam([liveJob(workspace)]);
      await assert.rejects(freshLauncher(newRecorder(), store, {}, { windowsClaudeAgentJob: jobs.read })("claude", savedRequest(bin, workspace, overrides)),
        (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "managed-route-unavailable", String(reason));
      assert.deepEqual([saved.reads, saved.rearms, jobs.calls, calls.seeds, calls.routes], [[], [], [], [], []], String(reason));
    }
  });
});

test("saved slot: a resume lane that is not route-only, or a refused resume publication, is typed and releases the staged lanes", async () => {
  await launcherFixture(async (bin, workspace) => {
    const cases: [string, Parameters<typeof freshPreparations>[1], "published" | "refused", number, { hook: number; review: number; mcp: number }][] = [
      ["status hooks unavailable", { hook: "unavailable" }, "published", 1, { hook: 0, review: 0, mcp: 1 }],
      ["status hooks inline", { hook: "inline-env" }, "published", 1, { hook: 1, review: 1, mcp: 1 }],
      ["review lane inline", { review: "inline-env" }, "published", 1, { hook: 1, review: 1, mcp: 1 }],
      ["MCP relay with an inline bootstrap", { mcp: "inline-bootstrap" }, "published", 1, { hook: 1, review: 1, mcp: 1 }],
      ["refused resume publication", {}, "refused", 2, { hook: 1, review: 1, mcp: 1 }],
    ];
    for (const [label, lanes, routeAnswer, jobCalls, cleanups] of cases) {
      const recorder = newRecorder();
      const { store, saved } = savedStore(savedRoute(workspace));
      const publication = recordingStore({ route: routeAnswer });
      const jobs = jobSeam([notLive("exact-job-not-live")]);
      await assert.rejects(freshLauncher(recorder, { ...store, writeRoute: publication.store.writeRoute }, lanes, {
        windowsClaudeAgentJob: jobs.read,
      })("claude", savedRequest(bin, workspace)),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "managed-route-unavailable", label);
      assert.equal(jobs.calls.length, jobCalls, `${label}: inventory reads (the recheck runs only after the lane checks)`);
      assert.equal(publication.calls.routes.length, routeAnswer === "refused" ? 1 : 0, `${label}: one publication at most, never retried`);
      assert.deepEqual(saved.rearms, [], `${label}: never switched to an attach rearm`);
      assert.deepEqual(recorder.cleanups, cleanups, `${label}: every lease this launch was handed is released once`);
    }

    // A FRESH launch keeps its existing fixed diagnostic for the same refusals.
    const fresh = recordingStore({ route: "refused" });
    await assert.rejects(freshLauncher(newRecorder(), fresh.store)("claude", windowsRequest(bin, workspace)),
      (error) => !(error instanceof NativeClaudeDaemonRestoreError) && assertFreshRouteRefusal(error, /initial route could not be published/u));
  });
});

test("fresh managed route: republication preserves through the store's rearm and the initial write stays plain", async () => {
  await launcherFixture(async (bin, workspace) => {
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const descriptor = await freshLauncher(newRecorder(), store, {}, {
      windowsClaudeAgentJob: async () => assert.fail("a fresh launch reads no inventory"),
    })("claude", windowsRequest(bin, workspace));
    try {
      assert.equal(calls.routes.length, 1, "the initial route is one plain write");
      assert.equal(saved.rearms.length, 0);
      const route = descriptor.claudeAttachRouting! as typeof descriptor.claudeAttachRouting & {
        windowsManaged?: true; publish: (c: string, t?: string, i?: undefined, o?: string, w?: unknown) => Promise<boolean>;
      };
      assert.equal(route.windowsManaged, true);
      const uuid = route.conversationId;
      assert.equal(await route.publish(uuid), true);
      assert.equal(saved.rearms.length, 1, "no candidate: the preserving rearm, never an overwrite");
      assert.equal(saved.rearms[0]!.input.providerConversationId, uuid);
      const candidate = { sessionId: uuid, endpoint: "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox", hookToken: "synthetic-daemon-token-0123456789" };
      assert.equal(await route.publish(uuid, undefined, undefined, undefined, candidate), true);
      assert.equal(calls.routes.length, 2);
      assert.deepEqual(calls.routes[1]!.input.windowsDaemonInbox, candidate);
    } finally {
      await releaseLeases(descriptor);
    }
  });
});

/* ------------------------------------------------------------------------------
 * #911/#912: the unsupported marked descriptor fence (the manager's pre-spawn
 * defense). This launcher composes no marked descriptor at all, so the only
 * marked answers are foreign, copied, or rebuilt provider answers. These cases
 * prove the closed fence the instance manager applies FIRST to every provider
 * answer: a legacy marker (own, inherited, or an accessor), or a proxy that
 * hides the marker, is refused on Windows before any spawn, lane adoption, or
 * route association, and no getter or proxy trap ever runs. Every
 * unmarked answer — and the whole POSIX path — keeps its unchanged path.
 * No process, provider, or real store is involved.
 * ---------------------------------------------------------------------------- */

/** The retired field name a legacy marked Windows descriptor carried. */
const MARKER = "windowsClaudeAttachRouteStaging";

/**
 * A proxy handler that hides the marker and counts every trap it is asked. The
 * one exception is a `get` of `then`: an async provider's answer is probed for
 * `then` by the language's own promise resolution before the manager ever
 * receives it, so that probe is counted separately (`thenProbes`) and every
 * other trap must stay at zero.
 */
function hidingHandler(counter: { traps: number; thenProbes?: number }): ProxyHandler<object> {
  return {
    has: (target, key) => { counter.traps += 1; return key === MARKER ? false : Reflect.has(target, key); },
    get: (target, key, receiver) => {
      if (key === "then") counter.thenProbes = (counter.thenProbes ?? 0) + 1;
      else counter.traps += 1;
      return key === MARKER ? undefined : Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor: (target, key) => {
      counter.traps += 1;
      return key === MARKER ? undefined : Reflect.getOwnPropertyDescriptor(target, key);
    },
    ownKeys: (target) => { counter.traps += 1; return Reflect.ownKeys(target).filter((key) => key !== MARKER); },
    getPrototypeOf: (target) => { counter.traps += 1; return Reflect.getPrototypeOf(target); },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Bounded wait for an asynchronous settlement this suite caused but does not own. */
async function waitUntil(check: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

test("the fence refuses a legacy marker without invoking it, and leaves every unmarked descriptor alone", async () => {
  await launcherFixture(async (bin, workspace) => {
    let getterReads = 0;
    let suppliedAborts = 0;
    const supplied = { abort: async () => { suppliedAborts += 1; return "released" as const; }, commit: () => true };
    const accessor = { file: "C:\\synthetic\\claude.exe", args: [], env: {}, cwd: workspace };
    Object.defineProperty(accessor, MARKER, { enumerable: true, get: () => { getterReads += 1; return supplied; } });
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(accessor), { fence: "unauthenticated" });
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(Object.create(accessor) as object), { fence: "unauthenticated" });
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor({
      file: "C:\\synthetic\\claude.exe", args: [], env: {}, cwd: workspace, windowsClaudeAttachRouteStaging: undefined,
    }), { fence: "unauthenticated" }, "a present marker field refuses whatever its value");
    const counter: { traps: number; thenProbes?: number } = { traps: 0 };
    const throwingTrap = new Proxy({}, { has: () => { counter.traps += 1; throw new Error("synthetic has trap"); } });
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(throwingTrap), { fence: "opaque" });
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(new Proxy({ file: "/usr/bin/claude" }, hidingHandler(counter))),
      { fence: "opaque" }, "even a proxy over an unmarked object is opaque: its traps are never consulted");
    await settle();
    assert.equal(getterReads, 0, "the marker getter is never invoked");
    assert.equal(suppliedAborts, 0, "a supplied abort is never invoked");
    assert.equal(counter.traps, 0, "no proxy trap is ever invoked");
    assert.equal(counter.thenProbes ?? 0, 0, "the fence itself never probes then");

    // Unmarked answers are untouched: non-objects, a POSIX-shaped descriptor, and
    // the genuine descriptor of an ordinary Windows launcher.
    for (const value of [undefined, null, "descriptor", 7]) {
      assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(value), { fence: "unmarked" });
    }
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor({ file: "/usr/bin/claude", args: [], env: {}, cwd: "/tmp" }), { fence: "unmarked" });
    const recorder = newRecorder();
    const unmarked = await createNativeCliLauncher(CONFIG, options(freshPreparations(recorder)))("claude", windowsRequest(bin, workspace));
    try {
      assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(unmarked), { fence: "unmarked" });
    } finally {
      await releaseLeases(unmarked);
    }
  });
});

/** One synthetic owned child; it records only that it was created and signaled. */
class FencePty implements InstancePty {
  static #nextPid = 912_000;
  readonly pid = (FencePty.#nextPid += 1);
  readonly cols: number;
  readonly rows: number;
  readonly kills: string[] = [];
  readonly #exits: ((event: { exitCode: number; signal?: number }) => void)[] = [];
  constructor(readonly descriptor: InstanceSpawnDescriptor) {
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
  }
  onData(): { dispose(): void } { return { dispose: () => undefined }; }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exits.push(listener);
    return { dispose: () => undefined };
  }
  on(): void { /* no read errors here */ }
  removeListener(): void { /* no read errors here */ }
  write(): void { /* unused */ }
  resize(): void { /* unused */ }
  kill(signal?: string): void {
    this.kills.push(signal ?? "SIGHUP");
    for (const listener of [...this.#exits]) listener({ exitCode: 0 });
  }
  pause(): void { /* unused */ }
  resume(): void { /* unused */ }
}

type FenceMode = "ordinary" | "proxy-ordinary" | "proxy-hidden" | "proxy-prototype" | "legacy" | "legacy-accessor"
  | "legacy-lane-getters" | "managed-gated";

/**
 * The REAL instance manager with every owned lane armed (status, MCP continuity,
 * review) and an attach slot, over an injected
 * provider that answers per launch with the mode queued for it. `ordinary`
 * answers with the launcher's own unmarked Windows descriptor; the `proxy-*`
 * modes wrap that answer; the `legacy*` modes answer with a rebuilt object that
 * carries the retired marker field (a supplied look-alike staging lifecycle, an
 * accessor marker, or lane properties that throw when read). `managed-gated`
 * runs the ordinary FRESH managed Windows route (a daemon-restore launcher over
 * the recording store) but holds its fulfillment until `releaseGate()`, so the
 * caller can cancel the row while its provider is still preparing.
 *
 * Portable adaptation, stated plainly: before calling the managed launcher the
 * provider replaces the request's routing state root, IN PLACE, with the
 * fixture's Windows-spelled root the recording store and lanes are written
 * against. The request object's identity and every other field are unchanged.
 */
function fenceManagerHarness(root: string, bin: string, workspace: string, platform: NodeJS.Platform = "win32") {
  instanceManagerTest.setShutdownPlatform(platform);
  const agentDir = join(root, "agent");
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// Synthetic fixture; never imported.\n", "utf8");
  mkdirSync(agentDir, { recursive: true });
  const piExecutable = join(bin, "mock-pi");
  writeFileSync(piExecutable, "#!/usr/bin/env node\n", "utf8");

  const recorder = newRecorder();
  const launcher = createNativeCliLauncher(CONFIG, options(freshPreparations(recorder)));
  const store = recordingStore();
  const managed = freshLauncher(recorder, store.store);
  let releaseGate: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let providerEntered: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { providerEntered = resolve; });
  const modes: FenceMode[] = [];
  const spawned: FencePty[] = [];
  const releases = new Map<string, number>();
  const bump = (key: string): void => { releases.set(key, (releases.get(key) ?? 0) + 1); };
  const counters = { accessorReads: 0, suppliedAborts: 0, laneReads: 0, traps: 0, thenProbes: 0 };
  const suppliedStaging = (): object => ({ abort: async () => { counters.suppliedAborts += 1; return "released"; }, commit: () => true });
  const countingLaneGetters = (answer: object): void => {
    for (const lane of ["nativeHook", "nativeMcp", "nativeReview"]) {
      Object.defineProperty(answer, lane, { configurable: true, enumerable: true, get: () => { counters.laneReads += 1; throw new Error("synthetic lane getter"); } });
    }
  };

  const provider: ManagerNativeCliLaunch = async (backend, request) => {
    const mode = modes.shift() ?? "ordinary";
    if (mode === "managed-gated") {
      const routing = (request as NativeCliLaunchRequest).claudeAttachRouting;
      assert.ok(routing !== undefined, "the manager's fresh Claude request carries its attach slot");
      (request as { claudeAttachRouting?: unknown }).claudeAttachRouting = { ...routing, stateRoot: STATE_ROOT };
      providerEntered();
      await gate;
      return managed(backend, request as NativeCliLaunchRequest);
    }
    if (mode === "ordinary" || mode === "proxy-ordinary" || mode === "proxy-hidden" || mode === "proxy-prototype") {
      const answer = await launcher(backend, request as NativeCliLaunchRequest);
      if (mode === "ordinary") return answer;
      if (mode === "proxy-ordinary") return new Proxy(answer, {}) as NativeCliLaunchDescriptor;
      if (mode === "proxy-hidden") return new Proxy(answer, hidingHandler(counters)) as NativeCliLaunchDescriptor;
      return Object.create(new Proxy(answer, hidingHandler(counters))) as NativeCliLaunchDescriptor;
    }
    // A foreign answer that only LOOKS like a launch descriptor.
    const answer: Record<string, unknown> = {
      file: join(bin, "claude.exe"), args: [], env: {}, cwd: request.workspace,
    };
    if (mode !== "legacy-accessor") answer[MARKER] = suppliedStaging();
    if (mode === "legacy-accessor") {
      Object.defineProperty(answer, MARKER, { enumerable: true, get: () => { counters.accessorReads += 1; return suppliedStaging(); } });
    }
    countingLaneGetters(answer);
    return answer as unknown as NativeCliLaunchDescriptor;
  };

  const manager = new InstanceManager({
    packageRoot,
    piExecutable,
    statusRegistrar: { register: () => { throw new Error("a native row never registers a Pi status source"); } } as unknown as StatusRegistrar,
    env: { PATH: bin, PATHEXT: ".EXE;.CMD", HOME: join(root, "home"), PI_CODING_AGENT_DIR: agentDir },
    args: [],
    nativeCliLaunch: provider,
    ptyFactory: (descriptor) => {
      const pty = new FencePty(descriptor);
      spawned.push(pty);
      return pty;
    },
    nativeHookRegistrar: {
      registerNativeHookSource: (instanceId: string, backend: "claude" | "codex") => ({
        bootstrap: statusBootstrap({ instanceId, backend }),
        release: () => bump(`hook:${instanceId}`),
      }),
      registerNativeReviewSource: (instanceId: string, backend: "claude" | "codex") => ({
        bootstrap: reviewBootstrap({ instanceId, backend }),
        release: () => bump(`review:${instanceId}`),
      }),
    } as never,
    nativeStatusObserverFactory: () => ({ acceptHook: () => undefined, acceptFailure: () => undefined, dispose: () => undefined }) as never,
    nativeMcpLane: {
      registrar: {
        registerNativeMcpSource: (instanceId: string, backend: "claude" | "codex") => ({
          bootstrap: mcpBootstrap({ instanceId, backend }),
          release: () => bump(`mcp:${instanceId}`),
          liveConnection: () => undefined,
        }),
      } as never,
      serverName: SERVER_NAME,
      delegate: { listTools: async () => [], callTool: async () => undefined } as never,
      claudeContinuity: true,
    },
    nativeReviewLane: {
      create: () => ({ onReviewRequest: async () => ({ action: "allow" }), noteToolActivity: () => undefined, dispose: async () => undefined }) as never,
    },
    claudeAttachSlot: (rowId) => `slot-${rowId}`,
  });
  return {
    manager, recorder, modes, spawned, counters, store, entered,
    releaseGate: () => releaseGate?.(),
    releasesOf: (id: string) => ({ hook: releases.get(`hook:${id}`) ?? 0, mcp: releases.get(`mcp:${id}`) ?? 0, review: releases.get(`review:${id}`) ?? 0 }),
    lifecycleOf: (id: string) => manager.list().find((row) => row.id === id)?.lifecycle,
    async dispose(): Promise<void> {
      try {
        await manager.shutdown({ graceMs: 10, killMs: 10 }).catch(() => undefined);
        await disposeInstanceManager(manager);
      } finally {
        instanceManagerTest.setShutdownPlatform(undefined);
      }
    },
  };
}

async function fenceManagerFixture(run: (root: string, bin: string, workspace: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-cli-marked-fence-")));
  try {
    const bin = join(root, "bin");
    const workspace = join(root, "workspace");
    await mkdir(bin, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(join(root, "home"), { recursive: true });
    await writeFile(join(bin, "claude.exe"), "MZ never invoked\n");
    await chmod(join(bin, "claude.exe"), 0o755);
    await run(root, bin, workspace);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("manager: on Windows a legacy marker or a marker-hiding proxy is refused before any spawn or adoption, with no getter or trap", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    const harness = fenceManagerHarness(root, bin, workspace);
    try {
      const modes = ["legacy", "legacy-accessor", "legacy-lane-getters", "proxy-hidden", "proxy-prototype", "proxy-ordinary"] as const;
      for (const mode of modes) {
        harness.modes.push(mode);
        const id = await harness.manager.create({ workspace, backend: "claude" });
        assert.equal(harness.lifecycleOf(id), "error", `${mode}: refused`);
        assert.deepEqual(harness.releasesOf(id), { hook: 1, mcp: 1, review: 1 }, `${mode}: only its own registrations retire`);
      }
      await settle();
      assert.equal(harness.counters.traps, 0, "no proxy trap other than the promise machinery's then probe is ever consulted");
      assert.equal(harness.counters.accessorReads, 0, "an accessor marker is never invoked");
      assert.equal(harness.counters.suppliedAborts, 0, "a supplied look-alike abort is never invoked");
      assert.equal(harness.counters.laneReads, 0, "none of the answer's lane properties is read");
      assert.equal(harness.spawned.length, 0, "no refused answer is ever spawned");
      assert.deepEqual(harness.recorder.cleanups, { hook: 0, review: 0, mcp: 0 }, "no lease behind a refused answer is adopted");
    } finally {
      await harness.dispose();
    }
  });
});

test("manager: on Windows an ordinary unmarked answer still spawns, and off Windows a proxied answer keeps its unchanged path", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    const windows = fenceManagerHarness(root, bin, workspace);
    try {
      windows.modes.push("ordinary");
      const id = await windows.manager.create({ workspace, backend: "claude" });
      assert.equal(windows.lifecycleOf(id), "alive", "the unmarked Windows path is unchanged");
      assert.equal(windows.spawned.length, 1);
      assert.deepEqual(windows.releasesOf(id), { hook: 0, mcp: 0, review: 0 });
    } finally {
      await windows.dispose();
    }
  });
  await fenceManagerFixture(async (root, bin, workspace) => {
    const harness = fenceManagerHarness(root, bin, workspace, "linux");
    try {
      harness.modes.push("proxy-ordinary");
      const id = await harness.manager.create({ workspace, backend: "claude" });
      assert.equal(harness.lifecycleOf(id), "alive", "the POSIX path is unchanged for an opaque answer");
      assert.equal(harness.spawned.length, 1);
      assert.deepEqual(harness.releasesOf(id), { hook: 0, mcp: 0, review: 0 });
    } finally {
      await harness.dispose();
    }
  });
});

test("manager: a stop during a pending Windows managed launch takes the row, and its late route-carrying answer spawns nothing and releases every lease once", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    const harness = fenceManagerHarness(root, bin, workspace);
    try {
      harness.modes.push("managed-gated");
      const creating = harness.manager.create({ workspace, backend: "claude" });
      await harness.entered;
      // The row is being prepared by its provider: no child exists yet.
      await settle();
      assert.equal(harness.spawned.length, 0, "the pending managed launch owns no child");

      // Cancel the row while its provider is still preparing.
      const stopping = harness.manager.shutdown({ graceMs: 10, killMs: 10 });
      await settle();
      harness.releaseGate();
      const id = await creating;
      assert.equal(harness.lifecycleOf(id), "error", "the aborted creation reports a truthful error row");
      await stopping;

      // Lease cleanup proves the late route-carrying answer has reached the manager.
      await waitUntil(() => harness.recorder.cleanups.hook === 1 && harness.recorder.cleanups.review === 1
        && harness.recorder.cleanups.mcp === 1, "each staged lane lease released once");
      await settle();
      assert.equal(harness.spawned.length, 0, "a provider that answers after the cancellation spawns nothing");
      assert.deepEqual(harness.releasesOf(id), { hook: 1, mcp: 1, review: 1 }, "each owned registration retires exactly once");
      assert.deepEqual(harness.recorder.cleanups, { hook: 1, review: 1, mcp: 1 },
        "each lane lease this launch staged is released exactly once, and no lane is released twice");

      // The protected route: the one initial publication the launch made, and
      // nothing after it. No second write, no rearm, and no removal is attempted.
      assert.equal(harness.store.calls.seeds.length, 1, "one seed was created for this launch");
      assert.equal(harness.store.calls.routes.length, 1, "the initial route publication only: nothing is written or rewritten after the cancellation");
      assert.deepEqual(harness.store.calls.routes.map((route) => route.arity), [4]);
    } finally {
      await harness.dispose();
    }
  });
});

/* ------------------------------------------------------------------------------
 * #953 Windows: an automatic saved-slot RESTORATION whose fresh same-profile job
 * read finds the exact conversation still open as an INTERACTIVE Claude session
 * in the exact remembered workspace waits instead of failing. The wait itself is
 * the shared one — one notice, one cadence, one bound, one cancellation — and
 * the only Windows part of it is the probe: this same-profile job read. Every
 * Windows route, seed, ownership, and review proof still runs, unchanged, on the
 * answer the wait hands back, and without the owner's opt-in the row keeps the
 * answer this shape always produced.
 *
 * Portable checks only: the platform is injected as `win32`, the job read, the
 * attach-route store, and the wait's clock and sleep are recording seams, and the
 * target is a never-executed fixture file. Nothing here claims live Windows
 * provider behavior; that remains a real-Windows verification handoff.
 * ---------------------------------------------------------------------------- */

const interactiveSession = (workspace: string): JobOutcome =>
  ({ outcome: "exact-interactive-session", sessionId: SAVED_UUID, workspace }) as unknown as JobOutcome;

/**
 * A deterministic wait: no wall clock is ever slept, and `onStep` lets a case
 * cancel the row's own signal at a chosen recheck.
 */
function waitSeam(timing: { intervalMs?: number; deadlineMs?: number } = {}, onStep?: (step: number) => void) {
  const clock = { now: 0 };
  const steps: number[] = [];
  const notices = { count: 0 };
  const sleep: ClaudeRestoreWaitSleep = async (ms, signal) => {
    steps.push(ms);
    clock.now += ms;
    onStep?.(steps.length);
    return signal.aborted ? "aborted" : "waited";
  };
  return {
    steps,
    notices,
    /** The launcher seams of one waiting restoration. */
    launcher: {
      claudeRestoreWaitTiming: {
        intervalMs: timing.intervalMs ?? 5_000,
        deadlineMs: timing.deadlineMs ?? 45_000,
        clock: () => clock.now,
        sleep,
      },
    } satisfies Partial<NativeCliLauncherOptions>,
    /** The owner's opt-in: a one-shot notice and THIS row's cancellation signal. */
    wait: (signal: AbortSignal): NonNullable<NativeCliLaunchRequest["claudeRestoreWait"]> => ({
      onWaiting: () => { notices.count += 1; },
      signal,
    }),
  };
}

test("#953 windows saved slot: an interactive session without the owner's opt-in keeps the immediate typed refusal, with no wait and no notice", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace)]);
    await assert.rejects(
      freshLauncher(recorder, store, {}, { windowsClaudeAgentJob: jobs.read })("claude", savedRequest(bin, workspace)),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable",
    );
    assert.equal(jobs.calls.length, 1, "one read is the whole story: no wait was entered");
    assert.deepEqual([calls.seeds.length, calls.routes.length], [0, 0], "no seed and no route is written");
    assert.equal(saved.rearms.length, 0, "never switched to an attach rearm");
    assert.deepEqual([recorder.hook.length, recorder.review.length, recorder.mcp.length], [0, 0, 0],
      "the refusal lands before any lane is staged, so there is nothing to release");
  });
});

test("#953 windows saved slot: the opted-in restoration waits with fresh job reads, then resumes the exact saved slot with the same --resume", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace), interactiveSession(workspace), notLive("exact-job-not-live")]);
    const seam = waitSeam();
    const controller = new AbortController();
    const descriptor = await freshLauncher(recorder, store, {}, {
      windowsClaudeAgentJob: jobs.read, ...seam.launcher,
    })("claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(controller.signal) }));
    try {
      assert.equal(seam.notices.count, 1, "the owner's one-shot notice fired exactly once");
      assert.deepEqual(seam.steps, [5_000, 5_000], "one fresh check per fixed interval, in sequence");
      // The first read, two rechecks, and the resume's own pre-write recheck.
      assert.equal(jobs.calls.length, 4);
      // The first read is the launcher's own, before any wait exists. Every
      // recheck runs under the waiter's own signal — the row's cancellation linked
      // with the row's remaining bound — so it is a fresh live signal per probe,
      // never a shared, cached, or already-ended one.
      assert.equal(jobs.calls[0]!.signal, undefined, "the first read is not a wait probe");
      const rechecks = [jobs.calls[1]!.signal, jobs.calls[2]!.signal];
      assert.deepEqual(rechecks.map((signal) => signal !== undefined && signal.aborted === false), [true, true],
        "each recheck carried its own live signal");
      assert.equal(new Set(rechecks).size, 2, "one fresh signal per probe, never a reused one");
      for (const call of jobs.calls) {
        assert.deepEqual([call.file, call.workspace, call.sessionId], [join(bin, "claude.exe"), workspace, SAVED_UUID],
          "every check is the same exact session, workspace, and image");
        assert.equal(Object.keys(call.env).some((name) => /BOOTSTRAP|ATTACH_ROUTE/iu.test(name)), false,
          "the inventory sees no bootstrap or route marker");
      }
      // The answer ends the wait as an ordinary saved-slot resume: same UUID,
      // same route write, and no attach rearm.
      assert.equal(descriptor.args[descriptor.args.indexOf("--resume") + 1], SAVED_UUID, "the same exact resume");
      assert.ok(!descriptor.args.includes("--session-id"));
      assert.equal(saved.rearms.length, 0, "a conversation that closed is never switched to an attach");
      assert.equal(calls.routes.length, 1, "the ordinary resume route write runs once");
      assert.equal(calls.routes[0]!.input.providerConversationId, SAVED_UUID);
      assertNoOldOrNewCredential(descriptor);
    } finally {
      await releaseLeases(descriptor);
    }
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 });
  });
});

test("#953 windows saved slot: a wait that ends with the session still open is bounded, ends typed unavailable, and starts nothing", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace)]);
    const seam = waitSeam();
    await assert.rejects(
      freshLauncher(recorder, store, {}, { windowsClaudeAgentJob: jobs.read, ...seam.launcher })(
        "claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(new AbortController().signal) })),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "interactive-session-open",
    );
    assert.deepEqual(seam.steps, Array.from({ length: 9 }, () => 5_000),
      "the fixed bound is nine steps at the fixed cadence, never more");
    assert.equal(jobs.calls.length, 9, "one read plus eight rechecks: the ninth step reaches the bound, so no tenth read starts");
    assert.equal(seam.notices.count, 1, "the row said it was waiting once, never twice");
    assert.deepEqual([calls.seeds.length, calls.routes.length], [0, 0], "nothing is written for a row that never started");
    assert.equal(saved.rearms.length, 0);
    assert.deepEqual([recorder.hook.length, recorder.review.length, recorder.mcp.length], [0, 0, 0],
      "an expired wait ends before any lane is staged: nothing is left held");
  });
});

test("#953 windows saved slot: the last step is capped to the time that is left and no check starts past the bound", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam(Array.from({ length: 6 }, () => interactiveSession(workspace)));
    const seam = waitSeam({ intervalMs: 5_000, deadlineMs: 12_000 });
    await assert.rejects(
      freshLauncher(recorder, store, {}, { windowsClaudeAgentJob: jobs.read, ...seam.launcher })(
        "claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(new AbortController().signal) })),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "interactive-session-open",
    );
    // The same shared bound as POSIX: no step is ever scheduled past it, and the
    // check the capped step completes would have started after it.
    assert.deepEqual(seam.steps, [5_000, 5_000, 2_000], "the last step is capped to the remaining bound");
    assert.equal(jobs.calls.length, 3, "one read plus two rechecks, and never a read at or past the bound");
    assert.equal(seam.notices.count, 1);
    assert.deepEqual([calls.seeds.length, calls.routes.length], [0, 0]);
    assert.equal(saved.rearms.length, 0);
  });
});

test("#953 windows saved slot: a conversation that became an exact live job during the wait still runs the full attach admission", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace), liveJob(workspace)]);
    const seam = waitSeam();
    const descriptor = await freshLauncher(recorder, store, {}, {
      windowsClaudeAgentJob: jobs.read, ...seam.launcher,
    })("claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(new AbortController().signal) }));
    try {
      assert.equal(seam.notices.count, 1);
      assert.deepEqual(seam.steps, [5_000], "the wait ends on the first affirmative answer");
      // The ordinary direct attach of the exact unique selector, with every
      // Windows proof the non-waiting path runs: re-read under the ORIGINAL seed,
      // one candidate-preserving rearm, the job read again before the descriptor,
      // and the committed revision read back.
      assert.deepEqual(descriptor.args, ["attach", SELECTOR]);
      assert.equal(descriptor.commandLine, undefined, "the direct native image, no cmd.exe rendering");
      assert.equal(saved.rearms.length, 1, "the existing rearm admission ran unchanged");
      assert.equal(typeof saved.rearms[0]!.expectSlot, "function", "the in-turn exact-slot check is still carried");
      assert.equal(jobs.calls.length, 3, "the first read, the recheck, and the pre-descriptor re-read");
      assert.equal(calls.routes.length, 0, "an attach never writes a resume route");
      assertNoOldOrNewCredential(descriptor);
    } finally {
      await releaseLeases(descriptor);
    }
  });
});

test("#953 windows saved slot: a cancelled wait stops probing at once and an unproven recheck never becomes a resume", async () => {
  await launcherFixture(async (bin, workspace) => {
    // Cancellation mid-wait: the row's own signal ends the loop before the next
    // check, and nothing is written or spawned for it.
    const controller = new AbortController();
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace), interactiveSession(workspace), notLive("no-entry")]);
    const seam = waitSeam({}, (step) => {
      if (step === 2) controller.abort();
    });
    await assert.rejects(
      freshLauncher(recorder, store, {}, { windowsClaudeAgentJob: jobs.read, ...seam.launcher })(
        "claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(controller.signal) })),
      /the Claude restore wait was cancelled/u,
    );
    assert.equal(jobs.calls.length, 2, "cancelling stops probing immediately: no third read");
    assert.deepEqual([calls.seeds.length, calls.routes.length], [0, 0], "a cancelled row writes nothing");
    assert.equal(saved.rearms.length, 0);
    assert.deepEqual([recorder.hook.length, recorder.review.length, recorder.mcp.length], [0, 0, 0],
      "a cancelled row never staged a lane, so nothing is left held");

    // The row's cancellation reaches a check that is ALREADY in flight too: the
    // probe's own signal is ended, so a stopped row leaves no read running.
    const midRecorder = newRecorder();
    const mid = savedStore(savedRoute(workspace));
    const midController = new AbortController();
    let inFlight: AbortSignal | undefined;
    const hangingRead: NonNullable<NativeCliLauncherOptions["windowsClaudeAgentJob"]> = async (request) => {
      // The launcher's own first read answers normally; only a wait probe hangs.
      const probeSignal = request.signal;
      if (probeSignal === undefined) return interactiveSession(workspace);
      inFlight = probeSignal;
      // Only once the check is in flight, however long the launcher took to reach it.
      setImmediate(() => midController.abort());
      return await new Promise<JobOutcome>((_resolve, reject) => {
        const stop = (): void => reject(new Error("synthetic: the row ended the read"));
        if (probeSignal.aborted) stop();
        else probeSignal.addEventListener("abort", stop, { once: true });
        setTimeout(stop, 5_000);
      });
    };
    const midSeam = waitSeam();
    await assert.rejects(
      freshLauncher(midRecorder, mid.store, {}, { windowsClaudeAgentJob: hangingRead, ...midSeam.launcher })(
        "claude", savedRequest(bin, workspace, { claudeRestoreWait: midSeam.wait(midController.signal) })),
      /the Claude restore wait was cancelled/u,
      "a cancellation during a check ends the wait",
    );
    assert.ok(inFlight !== undefined && inFlight.aborted, "the in-flight check was ended, not waited out");
    assert.deepEqual([mid.calls.seeds.length, mid.calls.routes.length], [0, 0], "and it wrote nothing");

    // An unproven recheck is never turned into a resume, and a workspace answer
    // keeps its own typed reason.
    for (const [label, later, reason] of [
      ["the job read could not answer", "throw", "inventory-unavailable"],
      ["the job state is unproven", jobUnavailable("job-state-without-process-evidence"), "inventory-unavailable"],
      ["the job reports another workspace", jobUnavailable("workspace-mismatch"), "workspace-mismatch"],
    ] as const satisfies readonly (readonly [string, "throw" | JobOutcome, NativeClaudeDaemonRestoreError["reason"]])[]) {
      const lateRecorder = newRecorder();
      const late = savedStore(savedRoute(workspace));
      const lateJobs = jobSeam([interactiveSession(workspace), later]);
      const lateSeam = waitSeam();
      await assert.rejects(
        freshLauncher(lateRecorder, late.store, {}, { windowsClaudeAgentJob: lateJobs.read, ...lateSeam.launcher })(
          "claude", savedRequest(bin, workspace, { claudeRestoreWait: lateSeam.wait(new AbortController().signal) })),
        (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === reason,
        label,
      );
      assert.equal(lateJobs.calls.length, 2, `${label}: the unproven answer ends the wait at once`);
      assert.deepEqual([late.calls.seeds.length, late.calls.routes.length], [0, 0], `${label}: no resume is written`);
      assert.equal(late.saved.rearms.length, 0, `${label}: never switched to an attach`);
      assert.deepEqual([lateRecorder.hook.length, lateRecorder.review.length, lateRecorder.mcp.length], [0, 0, 0],
        `${label}: the refusal lands before any lane is staged`);
    }
  });
});

test("#953 windows saved slot: a target that stops resolving during the wait answers nothing and starts nothing", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const reads: { file: string; signal?: AbortSignal }[] = [];
    const read: NonNullable<NativeCliLauncherOptions["windowsClaudeAgentJob"]> = async (request) => {
      reads.push({ file: request.file, ...(request.signal === undefined ? {} : { signal: request.signal }) });
      if (reads.length === 1) {
        // The configured target goes away while the row waits, so the next
        // delayed read can no longer attribute anything to this launch's image.
        await rm(join(bin, "claude.exe"));
      }
      return interactiveSession(workspace);
    };
    const seam = waitSeam();
    await assert.rejects(
      freshLauncher(recorder, store, {}, { windowsClaudeAgentJob: read, ...seam.launcher })(
        "claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(new AbortController().signal) })),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable",
    );
    assert.equal(reads.length, 1, "the delayed check refused before running any further job read");
    assert.equal(seam.notices.count, 1, "the row still said it was waiting");
    assert.deepEqual([calls.seeds.length, calls.routes.length], [0, 0], "nothing is written for a row that could not be attributed");
    assert.equal(saved.rearms.length, 0, "and it was never switched to an attach");
    assert.deepEqual([recorder.hook.length, recorder.review.length, recorder.mcp.length], [0, 0, 0],
      "the refusal lands before any lane is staged");
  });
});

test("#953 windows saved slot: a same-path replacement during a delayed read is never the admitted image", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace), interactiveSession(workspace)]);
    const seam = waitSeam();
    const controller = new AbortController();
    const image = join(bin, "claude.exe");
    const reads: string[] = [];
    await assert.rejects(
      freshLauncher(recorder, store, {}, {
        windowsClaudeAgentJob: async (request) => {
          reads.push(request.file);
          if (reads.length === 2) {
            // Same path, same resolution, a DIFFERENT image: resolution alone
            // still matches, so only the recorded identity can catch this.
            await rm(image);
            await writeFile(image, "MZ replaced\n");
            await chmod(image, 0o755);
          }
          return jobs.read(request);
        },
        ...seam.launcher,
      })("claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(controller.signal) })),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable",
    );
    assert.equal(reads.length, 2, "the disowned read was not retried and no further read ran");
    assert.equal(seam.notices.count, 1, "the row waited exactly once");
    assert.deepEqual([saved.rearms.length, calls.seeds.length, calls.routes.length], [0, 0, 0],
      "a replacement during the wait arms, rearms, and writes nothing");
    assert.deepEqual([recorder.hook.length, recorder.review.length, recorder.mcp.length], [0, 0, 0],
      "and nothing is staged from an image this launch never admitted");
  });
});

test("#953 windows saved slot: an in-place rewrite during a delayed read is never the admitted image", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace), interactiveSession(workspace)]);
    const seam = waitSeam();
    const controller = new AbortController();
    const image = join(bin, "claude.exe");
    const reads: string[] = [];
    await assert.rejects(
      freshLauncher(recorder, store, {}, {
        windowsClaudeAgentJob: async (request) => {
          reads.push(request.file);
          if (reads.length === 2) {
            // No unlink, no new file: the same device and file index survive, so
            // only the length and change times can show these are not the bytes
            // this launch admitted.
            await writeFile(image, "MZ rewritten in place during a delayed read\n");
          }
          return jobs.read(request);
        },
        ...seam.launcher,
      })("claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(controller.signal) })),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable",
    );
    assert.equal(reads.length, 2, "the disowned read was not retried and no further read ran");
    assert.equal(seam.notices.count, 1, "the row waited exactly once");
    assert.deepEqual([saved.rearms.length, calls.seeds.length, calls.routes.length], [0, 0, 0],
      "a rewrite during the wait arms, rearms, and writes nothing");
    assert.deepEqual([recorder.hook.length, recorder.review.length, recorder.mcp.length], [0, 0, 0],
      "and nothing is staged from bytes this launch never admitted");
  });
});

test("#953 windows saved slot: an in-place rewrite during the final no-live confirmation writes nothing and returns no descriptor", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace), interactiveSession(workspace), notLive("exact-job-not-live")]);
    const seam = waitSeam();
    const controller = new AbortController();
    const image = join(bin, "claude.exe");
    const reads: string[] = [];
    // Rewritten in place while the FINAL no-live read is in flight: the device
    // and file index are unchanged, so a fence that compared only those would
    // accept this answer, write the saved route, and hand back a launch
    // descriptor for a different executable.
    await assert.rejects(
      freshLauncher(recorder, store, {}, {
        windowsClaudeAgentJob: async (request) => {
          reads.push(request.file);
          if (reads.length === 4) await writeFile(image, "MZ rewritten in place during the final no-live read\n");
          return jobs.read(request);
        },
        ...seam.launcher,
      })("claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(controller.signal) })),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable",
    );
    assert.equal(reads.length, 4, "the final confirmation ran once, and nothing ran after it was disowned");
    assert.deepEqual([saved.rearms.length, calls.seeds.length, calls.routes.length], [0, 0, 0],
      "no route is written, and the rejection is the proof that no descriptor was returned");
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "every staged lease is released once");
  });
});

test("#953 windows saved slot: a same-path replacement during the final no-live confirmation writes nothing", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace), interactiveSession(workspace), notLive("exact-job-not-live")]);
    const seam = waitSeam();
    const controller = new AbortController();
    const image = join(bin, "claude.exe");
    const reads: string[] = [];
    await assert.rejects(
      freshLauncher(recorder, store, {}, {
        windowsClaudeAgentJob: async (request) => {
          reads.push(request.file);
          if (reads.length === 4) {
            // The image changes while the FINAL no-live read is in flight, so the
            // answer this read returns belongs to an image this launch never
            // admitted, and neither the resume write nor its in-turn fence may
            // treat the path as proof of the target.
            await rm(image);
            await writeFile(image, "MZ replaced\n");
            await chmod(image, 0o755);
          }
          return jobs.read(request);
        },
        ...seam.launcher,
      })("claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(controller.signal) })),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable",
    );
    assert.equal(reads.length, 4, "the final confirmation ran once, and nothing ran after it was disowned");
    assert.deepEqual([saved.rearms.length, calls.seeds.length, calls.routes.length], [0, 0, 0],
      "no route is written for an image this launch can no longer attribute");
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "every staged lease is released once");
  });
});

test("#953 windows saved slot: a retarget during the final no-live confirmation refuses before any route write", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace), interactiveSession(workspace), notLive("exact-job-not-live")]);
    const seam = waitSeam();
    const controller = new AbortController();
    const reads: { file: string; signal?: AbortSignal }[] = [];
    await assert.rejects(
      freshLauncher(recorder, store, {}, {
        windowsClaudeAgentJob: async (request) => {
          reads.push({ file: request.file, ...(request.signal === undefined ? {} : { signal: request.signal }) });
          if (reads.length === 4) {
            // The configured target stops resolving WHILE the final no-live read
            // is in flight: a pre-read check alone cannot see that.
            await rm(join(bin, "claude.exe"));
          }
          return jobs.read(request);
        },
        ...seam.launcher,
      })("claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(controller.signal) })),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable",
    );
    assert.equal(reads.length, 4, "the final confirmation ran once, and nothing ran after this launch disowned it");
    assert.equal(reads[3]!.signal, controller.signal, "the recovery confirmation carries this row's own signal");
    assert.deepEqual([saved.rearms.length, calls.seeds.length, calls.routes.length], [0, 0, 0],
      "no route is written from a read this launch can no longer attribute");
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "every staged lease is released once");
  });
});

test("#953 windows saved slot: stopping the row during the final no-live confirmation refuses its late answer", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const jobs = jobSeam([interactiveSession(workspace), interactiveSession(workspace), notLive("exact-job-not-live")]);
    const seam = waitSeam();
    const controller = new AbortController();
    const reads: { file: string; signal?: AbortSignal }[] = [];
    await assert.rejects(
      freshLauncher(recorder, store, {}, {
        windowsClaudeAgentJob: async (request) => {
          reads.push({ file: request.file, ...(request.signal === undefined ? {} : { signal: request.signal }) });
          if (reads.length === 4) {
            // The row is stopped while the final read is in flight, and the read
            // answers late anyway: a stopped row's answer authorizes nothing.
            controller.abort();
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          return jobs.read(request);
        },
        ...seam.launcher,
      })("claude", savedRequest(bin, workspace, { claudeRestoreWait: seam.wait(controller.signal) })),
      (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable",
    );
    assert.equal(reads.length, 4, "the stopped row ran no further confirmation");
    assert.equal(reads[3]!.signal, controller.signal, "the recovery confirmation carries this row's own signal");
    assert.equal(reads[3]!.signal?.aborted, true, "and the read itself was ended by it");
    assert.deepEqual([saved.rearms.length, calls.seeds.length, calls.routes.length], [0, 0, 0],
      "a cancelled recovery writes nothing");
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "every staged lease is released once");
  });
});
