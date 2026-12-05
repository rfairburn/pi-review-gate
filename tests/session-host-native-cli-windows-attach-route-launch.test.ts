/**
 * #912 Windows: the explicit, Windows-only launcher opt-in that stages ONE
 * marked durable attach route for an owned FRESH Claude launch
 * (`NativeCliLauncherOptions.windowsClaudeAttachRoute`).
 *
 * Portable checks only. The launch platform is injected as `win32`; the target
 * is a never-executed fixture file; the version probe, target trust, and runner
 * are recording seams; the attach-route store is a recording seam that also
 * stands in for the store-owned abort this option requires (the real store does
 * not export one yet, and the real store's Windows DACL proofs are covered by
 * its own native suite). The lane preparations are controlled seams that report
 * the protected-staging proof the option requires (the shipped Windows hook and
 * review preparations cannot yet stage under the state root), and one case runs
 * the REAL hook and review preparations to show their staged artifacts carry
 * the locator yet are declined for lacking that proof. No provider, credential,
 * configuration, broker, or process is touched, and every staged artifact and
 * fixture directory is removed in `finally`.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";

import { normalizeConfig } from "../src/config";
import {
  createNativeCliLauncher,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
  type NativeCliLauncherOptions,
  type NativeCliWindowsClaudeAttachRouteStore,
} from "../src/session-host/native-cli-launch";
import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  type NativeClaudeAttachRouteInput,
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
import type {
  WindowsClaudeVersionProbe,
  WindowsClaudeVersionProbeRequest,
  WindowsExactImageVersionRunner,
} from "../src/session-host/native-windows-claude-version-probe";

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
/** A synthetic relay artifact root; a relay lease always owns a root directory. */
const MCP_ROOT = win32.join(STATE_ROOT, "mcp-synthetic");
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
  routes: { stateRoot: string; seed: NativeClaudeAttachSeed; input: NativeClaudeAttachRouteInput; storage: NativeClaudeAttachStorageOptions }[];
  aborts: { stateRoot: string; seed: NativeClaudeAttachSeed; storage: NativeClaudeAttachStorageOptions }[];
}
const SEED: NativeClaudeAttachSeed = Object.freeze({ version: 1, launchId: LAUNCH_ID, secret: "d4".repeat(32), createdAt: "2026-12-04T00:00:00.000Z" });
function recordingStore(answers: {
  seed?: "created" | "refused";
  route?: "published" | "refused";
  /** Runs inside the route write, before it answers. */
  duringWrite?: () => Promise<void>;
  /** The store-owned abort's answer (default "released"). */
  abort?: "released" | "retained" | "throw";
  /** Runs inside the abort, before it answers. */
  duringAbort?: () => Promise<void>;
  /** Runs SYNCHRONOUSLY as the abort is entered, before anything is awaited. */
  reenterAbort?: () => void;
} = {}): { store: Required<NativeCliWindowsClaudeAttachRouteStore>; calls: StoreCalls } {
  const calls: StoreCalls = { seeds: [], routes: [], aborts: [] };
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
      writeRoute: async (stateRoot, seed, input, storage) => {
        calls.routes.push({ stateRoot, seed, input: structuredClone(input), storage });
        await answers.duringWrite?.();
        return answers.route === "refused" ? { status: "refused", reason: "invalid-route" } : { status: "published", revision: calls.routes.length };
      },
      // Stand-in for the store-owned abort prerequisite.
      abortLaunch: async (stateRoot, seed, storage) => {
        answers.reenterAbort?.();
        calls.aborts.push({ stateRoot, seed, storage });
        await answers.duringAbort?.();
        if (answers.abort === "throw") throw new Error("synthetic store abort failure");
        return answers.abort ?? "released";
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

interface Recorder {
  hook: { seedPath: unknown; artifactParent: unknown }[];
  review: { seedPath: unknown; artifactParent: unknown }[];
  mcp: { seedPath: unknown; artifactParent: unknown }[];
  cleanups: { hook: number; review: number; mcp: number };
  /** Roots the REAL preparations staged, and their file texts at staging time. */
  roots: string[];
  texts: string[][];
}
function newRecorder(): Recorder {
  return { hook: [], review: [], mcp: [], cleanups: { hook: 0, review: 0, mcp: 0 }, roots: [], texts: [] };
}

type Preparations = Pick<NativeCliLauncherOptions, "nativeHookPreparation" | "nativeReviewPreparation" | "nativeMcpPreparation">;

/**
 * A lease whose `cleanup` property yields a callable on its FIRST read and throws
 * on every later read: only a rollback that captured the callable at acquisition
 * can still release it.
 */
function rereadRefusingLease(onCleanup: () => void, root: string | null = null): object {
  let reads = 0;
  const lease = { root };
  Object.defineProperty(lease, "cleanup", {
    enumerable: true,
    get: () => {
      reads += 1;
      if (reads > 1) throw new Error("synthetic cleanup re-read failure");
      return async () => { onCleanup(); return { removed: [], preserved: [] }; };
    },
  });
  return lease;
}

/** The controlled MCP seam: route-only (closed locator pair, no bootstrap file) when marked, or `answer`. */
type McpAnswer = "prepared" | "unavailable" | "codex-placement" | "throw" | "inline-bootstrap" | "wrong-route" | "null"
  | "empty-args" | "empty-operand" | "sparse-args" | "rereading-cleanup" | "null-root";
function mcpSeam(recorder: Recorder, answer: McpAnswer = "prepared"): NonNullable<Preparations["nativeMcpPreparation"]> {
  return async (input) => {
    recorder.mcp.push({ seedPath: input.claudeAttachRouteSeedPath, artifactParent: input.artifactParent });
    if (answer === "throw") throw new Error("synthetic MCP preparation failure");
    if (answer === "null") return null as unknown as NativeMcpLaunchOutcome;
    if (answer === "unavailable") return { mcp: "unavailable", backend: input.backend, reason: "artifact-path-unprotected" } as NativeMcpLaunchOutcome;
    const serverArgs = input.claudeAttachRouteSeedPath === undefined
      ? ["relay.js", "--bootstrap-file", "C:\\synthetic\\bootstrap.json"]
      : ["relay.js", NATIVE_CLAUDE_ATTACH_ROUTE_ARG, input.claudeAttachRouteSeedPath];
    return {
      mcp: "prepared",
      backend: input.backend,
      route: answer === "wrong-route" ? "claude-mcp-config-file" : "claude-mcp-config",
      placement: answer === "codex-placement" ? "codex-owned-backend" : "claude-tui",
      serverName: input.serverName,
      args: answer === "empty-args" ? []
        : answer === "empty-operand" ? ["--mcp-config="]
          : answer === "sparse-args" ? new Array<string>(1)
            : [`--mcp-config=${JSON.stringify({ args: serverArgs })}`],
      lease: answer === "rereading-cleanup"
        ? rereadRefusingLease(() => { recorder.cleanups.mcp += 1; }, MCP_ROOT)
        : {
          root: answer === "null-root" ? null : MCP_ROOT,
          // An inline bootstrap record beside the route locator: a second credential.
          ...(answer === "inline-bootstrap" ? { bootstrapFile: String.raw`C:\synthetic\bootstrap.json` } : {}),
          cleanup: async () => { recorder.cleanups.mcp += 1; return { removed: [], preserved: [] }; },
        },
    } as unknown as NativeMcpLaunchOutcome;
  };
}

/**
 * Controlled marked lanes standing in for the prerequisite Windows hook/review
 * preparations: each carries the locator it was given in its argv, adds no
 * inline marker when marked, and reports the protected-staging proof
 * (`windowsProtectedArtifactParent`) for the parent it was handed — unless
 * `unproved` withholds it.
 */
function markedPreparations(recorder: Recorder, options: {
  statusLine?: boolean;
  unproved?: "hook" | "review";
  hook?: Preparations["nativeHookPreparation"];
  review?: Preparations["nativeReviewPreparation"];
  mcp?: McpAnswer;
} = {}): Preparations {
  return {
    nativeHookPreparation: options.hook ?? (async (input) => {
      recorder.hook.push({ seedPath: input.claudeAttachRouteSeedPath, artifactParent: input.claudeArtifactParent });
      const marked = input.claudeAttachRouteSeedPath !== undefined;
      return {
        observation: "prepared",
        backend: input.backend,
        route: "claude-settings-file",
        args: ["--settings", marked ? `hook-settings:${NATIVE_CLAUDE_ATTACH_ROUTE_ARG}=${input.claudeAttachRouteSeedPath}` : "hook-settings:inline"],
        environment: marked ? {} : { [NATIVE_HOOK_BOOTSTRAP_ENV]: "inline" },
        ...(options.statusLine === true ? { claudeStatusLinePrepared: true as const } : {}),
        ...(options.unproved === "hook" ? {} : { windowsProtectedArtifactParent: input.claudeArtifactParent }),
        lease: { root: null, cleanup: async () => { recorder.cleanups.hook += 1; return { removed: [], preserved: [] }; } },
      } as unknown as NativeHookLaunchOutcome;
    }),
    nativeReviewPreparation: options.review ?? (async (input) => {
      recorder.review.push({ seedPath: input.claudeAttachRouteSeedPath, artifactParent: input.claudeArtifactParent });
      const marked = input.claudeAttachRouteSeedPath !== undefined;
      return {
        review: "prepared",
        backend: input.backend,
        route: "claude-plugin-dir",
        args: ["--plugin-dir", marked ? `review-plugin:${NATIVE_CLAUDE_ATTACH_ROUTE_ARG}=${input.claudeAttachRouteSeedPath}` : "review-plugin:inline"],
        environment: marked ? {} : { [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: "inline" },
        ...(options.unproved === "review" ? {} : { windowsProtectedArtifactParent: input.claudeArtifactParent }),
        lease: { root: null, cleanup: async () => { recorder.cleanups.review += 1; return { removed: [], preserved: [] }; } },
      } as unknown as NativeReviewHookLaunchOutcome;
    }),
    nativeMcpPreparation: mcpSeam(recorder, options.mcp),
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
      recorder.hook.push({ seedPath: input.claudeAttachRouteSeedPath, artifactParent: input.claudeArtifactParent });
      const outcome = await hookModule.prepareNativeHookLaunch(input);
      if (outcome.observation === "prepared" && outcome.lease.root !== null) {
        recorder.roots.push(outcome.lease.root);
        recorder.texts.push(await stagedTexts(outcome.lease.root));
      }
      return outcome;
    },
    nativeReviewPreparation: async (input) => {
      recorder.review.push({ seedPath: input.claudeAttachRouteSeedPath, artifactParent: input.claudeArtifactParent });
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

function markedRequest(bin: string, workspace: string, overrides: Partial<NativeCliLaunchRequest> = {}): NativeCliLaunchRequest {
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

/** One opted-in launcher over the controlled marked lanes and a recording store. */
function markedLauncher(recorder: Recorder, store: NativeCliWindowsClaudeAttachRouteStore, extra: Partial<NativeCliLauncherOptions> = {}) {
  return createNativeCliLauncher(CONFIG, options({
    ...markedPreparations(recorder),
    windowsClaudeVersionProbe: echoingProbe().probe,
    windowsClaudeAttachRoute: { windowsPermissions: inertPolicy() },
    windowsClaudeAttachRouteStore: store,
    ...extra,
  }));
}

test("an opted-in owned Windows fresh launch hands one exact locator to hooks, review, and MCP, then publishes the exact initial route", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const { probe, calls: probes } = echoingProbe();
    const policy = inertPolicy();
    const launcher = createNativeCliLauncher(CONFIG, options({
      ...markedPreparations(recorder, { statusLine: true }),
      windowsClaudeVersionProbe: probe,
      windowsClaudeAttachRoute: { windowsPermissions: policy },
      windowsClaudeAttachRouteStore: store,
    }));
    const descriptor = await launcher("claude", markedRequest(bin, workspace, { claudeInboxCompatibility: true }));
    try {
      // One seed, created first under the caller's state root with the explicit storage opt-in.
      assert.equal(calls.seeds.length, 1);
      assert.equal(calls.seeds[0]!.stateRoot, STATE_ROOT);
      assert.equal(calls.seeds[0]!.storage.windowsPermissions, policy);

      // ONE exact locator and the caller's proved state root, handed to every enabled lane.
      for (const lane of [recorder.hook, recorder.review, recorder.mcp]) {
        assert.deepEqual(lane, [{ seedPath: SEED_PATH, artifactParent: STATE_ROOT }]);
      }
      const markedTokens = descriptor.args.filter((arg) => arg.includes(NATIVE_CLAUDE_ATTACH_ROUTE_ARG));
      assert.equal(markedTokens.length, 3, "the hook settings, review plugin, and MCP definition each carry the closed flag");
      for (const token of markedTokens) {
        assert.ok(token.includes(SEED_PATH) || token.includes(JSON.stringify(SEED_PATH).slice(1, -1)), "with the same exact locator");
      }

      // The exact initial record: fresh UUID, canonical workspace, exact slot, exact bootstraps.
      assert.equal(calls.routes.length, 1, "exactly one initial publication");
      const published = calls.routes[0]!;
      assert.equal(published.stateRoot, STATE_ROOT);
      assert.deepEqual(published.seed, SEED);
      assert.equal(published.storage.windowsPermissions, policy);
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
      assert.deepEqual(calls.aborts, [], "a successful attempt hands its seed to the caller, unaborted");
      assert.equal(typeof descriptor.windowsClaudeAttachRouteStaging?.abort, "function", "with its pre-spawn abort");
      assert.equal(typeof descriptor.windowsClaudeAttachRouteStaging?.commit, "function", "and its handoff");

      // The launch uses that same UUID, and the descriptor hands back the hosted route.
      assert.equal(descriptor.args.filter((arg) => arg === "--session-id").length, 1);
      assert.equal(descriptor.args[descriptor.args.indexOf("--session-id") + 1], uuid);
      assert.equal(descriptor.claudeAttachRouting?.launchId, LAUNCH_ID);
      assert.equal(descriptor.claudeAttachRouting?.conversationId, uuid);
      assert.equal(descriptor.claudeAttachRouting?.attached, false, "a fresh marked launch is never an attachment");
      assert.equal(descriptor.claudeAttachRouting?.reviewPrepared, true);
      assert.equal(descriptor.claudeAttachRouting?.statusLinePrepared, true);

      // The direct native file, probed once, with that evidence reused for inbox compatibility.
      assert.equal(descriptor.file, join(bin, "claude.exe"));
      assert.equal(descriptor.commandLine, undefined, "no cmd.exe rendering");
      assert.equal(probes.length, 1, "the version probe ran exactly once");
      assert.equal(probes[0]!.target.file, descriptor.file);
      assert.equal(Object.keys(probes[0]!.env).some((name) => /BOOTSTRAP|ATTACH_ROUTE/iu.test(name)), false);
      assert.equal(descriptor.claudeInboxCompatibility?.compatibility, "verified");

      assertNoCredentialAnywhere(descriptor);

      // Later publications stay bound to this seed, workspace, and slot, and never carry an inbox.
      const route = descriptor.claudeAttachRouting!;
      assert.equal(await route.refresh(uuid, new AbortController().signal), undefined, "no daemon status is claimed");
      assert.equal(await route.publish(uuid, undefined, { socketPath: "C:\\x", hookToken: "y" }), false);
      assert.equal(calls.routes.length, 1, "an inbox publication is refused without writing");
      const transcript = String.raw`C:\Users\dev\.claude\projects\w\${uuid}.jsonl`;
      assert.equal(await route.publish(uuid, transcript), true);
      assert.deepEqual(calls.routes[1]!.input, { ...published.input, transcriptPath: transcript });
    } finally {
      await releaseLeases(descriptor);
    }
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "the caller's release reaches every lease");
  });
});

test("every refusal after the seed exists releases the leases and aborts exactly that seed through the store", async () => {
  await launcherFixture(async (bin, workspace) => {
    const cases: {
      name: string;
      lanes: Parameters<typeof markedPreparations>[1];
      store?: Parameters<typeof recordingStore>[0];
      pattern: RegExp;
      cleanups: { hook: number; review: number; mcp: number };
      routes: number;
    }[] = [
      { name: "an unavailable MCP relay", lanes: { mcp: "unavailable" }, pattern: /MCP relay could not be marked/u, cleanups: { hook: 1, review: 1, mcp: 0 }, routes: 0 },
      { name: "an MCP relay outside the Claude TUI", lanes: { mcp: "codex-placement" }, pattern: /MCP relay could not be marked/u, cleanups: { hook: 1, review: 1, mcp: 1 }, routes: 0 },
      { name: "a throwing MCP preparation", lanes: { mcp: "throw" }, pattern: /synthetic MCP preparation failure/u, cleanups: { hook: 1, review: 1, mcp: 0 }, routes: 0 },
      {
        name: "a declined review lane",
        lanes: { review: async (input) => ({ review: "unavailable", backend: input.backend, reason: "artifact-staging-failed" }) },
        pattern: /review lane could not be marked/u, cleanups: { hook: 1, review: 0, mcp: 0 }, routes: 0,
      },
      {
        name: "an unavailable observer",
        lanes: { hook: async (input) => ({ observation: "unavailable", backend: input.backend, reason: "attach-route-locator-unusable" }) },
        pattern: /status hooks could not be marked/u, cleanups: { hook: 0, review: 0, mcp: 0 }, routes: 0,
      },
      {
        name: "an observer that still carries an inline marker",
        lanes: {
          hook: async (input) => ({
            observation: "prepared", backend: input.backend, route: "claude-settings-file", args: ["--settings", "x"],
            environment: { [NATIVE_HOOK_BOOTSTRAP_ENV]: "inline" },
            windowsProtectedArtifactParent: input.claudeArtifactParent,
            lease: { root: null, cleanup: async () => ({ removed: [], preserved: [] }) },
          }) as unknown as NativeHookLaunchOutcome,
        },
        pattern: /status hooks could not be marked/u, cleanups: { hook: 0, review: 0, mcp: 0 }, routes: 0,
      },
      {
        name: "a throwing observer preparation",
        lanes: { hook: async () => { throw new Error("synthetic hook preparation failure"); } },
        pattern: /synthetic hook preparation failure/u, cleanups: { hook: 0, review: 0, mcp: 0 }, routes: 0,
      },
      { name: "an observer without the protected-staging proof", lanes: { unproved: "hook" }, pattern: /status hooks were not staged under the protected state root/u, cleanups: { hook: 1, review: 0, mcp: 0 }, routes: 0 },
      { name: "a review lane without the protected-staging proof", lanes: { unproved: "review" }, pattern: /review lane was not staged under the protected state root/u, cleanups: { hook: 1, review: 1, mcp: 0 }, routes: 0 },
      { name: "a refused initial publication", lanes: {}, store: { route: "refused" }, pattern: /initial route could not be published/u, cleanups: { hook: 1, review: 1, mcp: 1 }, routes: 1 },
    ];
    for (const { name, lanes, store: storeAnswers, pattern, cleanups, routes } of cases) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore(storeAnswers);
      const launcher = createNativeCliLauncher(CONFIG, options({
        ...markedPreparations(recorder, lanes),
        windowsClaudeVersionProbe: echoingProbe().probe,
        windowsClaudeAttachRoute: { windowsPermissions: inertPolicy() },
        windowsClaudeAttachRouteStore: store,
      }));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), pattern, name);
      assert.equal(calls.seeds.length, 1, `${name}: one seed was created`);
      assert.equal(calls.aborts.length, 1, `${name}: the store-owned abort ran exactly once`);
      assert.equal(calls.aborts[0]!.stateRoot, STATE_ROOT);
      assert.deepEqual(calls.aborts[0]!.seed, SEED, `${name}: for exactly this attempt's seed`);
      assert.deepEqual(recorder.cleanups, cleanups, `${name}: each prepared lease is released exactly once`);
      assert.equal(calls.routes.length, routes, `${name}: route publications`);
    }
  });
});

/** A counting lease for hand-written lane outcomes. */
function countingLease(recorder: Recorder, lane: "hook" | "review", extra: Record<string, unknown> = {}): object {
  return { root: null, ...extra, cleanup: async () => { recorder.cleanups[lane] += 1; return { removed: [], preserved: [] }; } };
}

test("marked observer and review outcomes are validated before any environment application, refusing through one closed rollback", async () => {
  await launcherFixture(async (bin, workspace) => {
    type Lanes = Parameters<typeof markedPreparations>[1];
    const cases: {
      name: string;
      lanes: (recorder: Recorder) => Lanes;
      pattern: RegExp;
      cleanups: { hook: number; review: number; mcp: number };
      /** Invocations of the DEFAULT review and MCP seams (a hand-written lane records nothing). */
      lanesRun: { review: number; mcp: number };
    }[] = [
      {
        // Applied ahead of validation, this marker would have thrown the
        // environment helper's own refusal outside every rollback.
        name: "an observer carrying a newline-bearing marker",
        lanes: (recorder) => ({
          hook: async (input) => ({
            observation: "prepared", backend: input.backend, route: "claude-settings-file", args: ["--settings", "x"],
            environment: { [NATIVE_HOOK_BOOTSTRAP_ENV]: `${STATUS_TOKEN}\nsecond-line` },
            windowsProtectedArtifactParent: input.claudeArtifactParent,
            lease: countingLease(recorder, "hook"),
          }) as unknown as NativeHookLaunchOutcome,
        }),
        pattern: /status hooks could not be marked/u, cleanups: { hook: 1, review: 0, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        name: "a review lane carrying a newline-bearing marker",
        lanes: (recorder) => ({
          review: async (input) => ({
            review: "prepared", backend: input.backend, route: "claude-plugin-dir", args: ["--plugin-dir", "y"],
            environment: { [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: `${REVIEW_TOKEN}\nsecond-line` },
            windowsProtectedArtifactParent: input.claudeArtifactParent,
            lease: countingLease(recorder, "review"),
          }) as unknown as NativeReviewHookLaunchOutcome,
        }),
        pattern: /review lane could not be marked/u, cleanups: { hook: 1, review: 1, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        name: "a review lane carrying a printable inline marker",
        lanes: (recorder) => ({
          review: async (input) => ({
            review: "prepared", backend: input.backend, route: "claude-plugin-dir", args: ["--plugin-dir", "y"],
            environment: { [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: "inline" },
            windowsProtectedArtifactParent: input.claudeArtifactParent,
            lease: countingLease(recorder, "review"),
          }) as unknown as NativeReviewHookLaunchOutcome,
        }),
        pattern: /review lane could not be marked/u, cleanups: { hook: 1, review: 1, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        name: "an observer whose environment is a Map",
        lanes: (recorder) => ({
          hook: async (input) => ({
            observation: "prepared", backend: input.backend, route: "claude-settings-file", args: ["--settings", "x"],
            environment: new Map(), windowsProtectedArtifactParent: input.claudeArtifactParent, lease: countingLease(recorder, "hook"),
          }) as unknown as NativeHookLaunchOutcome,
        }),
        pattern: /status hooks could not be marked/u, cleanups: { hook: 1, review: 0, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        name: "an observer whose environment inherits a marker",
        lanes: (recorder) => ({
          hook: async (input) => ({
            observation: "prepared", backend: input.backend, route: "claude-settings-file", args: ["--settings", "x"],
            environment: Object.create({ [NATIVE_HOOK_BOOTSTRAP_ENV]: "inherited" }),
            windowsProtectedArtifactParent: input.claudeArtifactParent, lease: countingLease(recorder, "hook"),
          }) as unknown as NativeHookLaunchOutcome,
        }),
        pattern: /status hooks could not be marked/u, cleanups: { hook: 1, review: 0, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        name: "an observer whose argv names another route's option",
        lanes: (recorder) => ({
          hook: async (input) => ({
            observation: "prepared", backend: input.backend, route: "claude-settings-file", args: ["--plugin-dir", "x"],
            environment: {}, windowsProtectedArtifactParent: input.claudeArtifactParent, lease: countingLease(recorder, "hook"),
          }) as unknown as NativeHookLaunchOutcome,
        }),
        pattern: /status hooks could not be marked/u, cleanups: { hook: 1, review: 0, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      ...([["an empty review argv", []], ["a sparse review argv", ["--plugin-dir", , ]], ["a review argv with an empty operand", ["--plugin-dir", ""]]] as const)
        .map(([name, args]) => ({
          name,
          lanes: (recorder: Recorder): Lanes => ({
            review: async (input) => ({
              review: "prepared", backend: input.backend, route: "claude-plugin-dir", args: [...args.keys()].length === 0 ? [] : args,
              environment: {}, windowsProtectedArtifactParent: input.claudeArtifactParent, lease: countingLease(recorder, "review"),
            }) as unknown as NativeReviewHookLaunchOutcome,
          }),
          pattern: /review lane could not be marked/u, cleanups: { hook: 1, review: 1, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
        })),
      {
        name: "a null observer outcome",
        lanes: () => ({ hook: async () => null as unknown as NativeHookLaunchOutcome }),
        pattern: /status hooks could not be marked/u, cleanups: { hook: 0, review: 0, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        name: "an observer with a malformed environment",
        lanes: (recorder) => ({
          hook: async (input) => ({
            observation: "prepared", backend: input.backend, route: "claude-settings-file", args: ["--settings", "x"],
            environment: null, windowsProtectedArtifactParent: input.claudeArtifactParent, lease: countingLease(recorder, "hook"),
          }) as unknown as NativeHookLaunchOutcome,
        }),
        pattern: /status hooks could not be marked/u, cleanups: { hook: 1, review: 0, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        // An exception inside the validation itself is contained by it.
        name: "an observer whose outcome throws when read",
        lanes: (recorder) => ({
          hook: async (input) => {
            const outcome = {
              observation: "prepared", backend: input.backend, route: "claude-settings-file",
              environment: {}, windowsProtectedArtifactParent: input.claudeArtifactParent, lease: countingLease(recorder, "hook"),
            };
            Object.defineProperty(outcome, "args", { get: () => { throw new Error("synthetic outcome read failure"); } });
            return outcome as unknown as NativeHookLaunchOutcome;
          },
        }),
        pattern: /status hooks could not be marked/u, cleanups: { hook: 1, review: 0, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        name: "a null review outcome",
        lanes: () => ({ review: async () => null as unknown as NativeReviewHookLaunchOutcome }),
        pattern: /review lane could not be marked/u, cleanups: { hook: 1, review: 0, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        // A lease whose cleanup throws synchronously cannot stop the rest of the rollback.
        name: "an observer lease whose cleanup throws, beside a declined relay",
        lanes: (recorder) => ({
          mcp: "unavailable",
          hook: async (input) => ({
            observation: "prepared", backend: input.backend, route: "claude-settings-file", args: ["--settings", "x"],
            environment: {}, windowsProtectedArtifactParent: input.claudeArtifactParent,
            lease: { root: null, cleanup: () => { recorder.cleanups.hook += 1; throw new Error("synthetic cleanup failure"); } },
          }) as unknown as NativeHookLaunchOutcome,
        }),
        pattern: /MCP relay could not be marked/u, cleanups: { hook: 1, review: 1, mcp: 0 }, lanesRun: { review: 1, mcp: 1 },
      },
    ];
    for (const { name, lanes, pattern, cleanups, lanesRun } of cases) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, lanes(recorder)));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), (error: Error) => {
        assert.match(error.message, pattern, name);
        assert.doesNotMatch(error.message, /printable string/u, `${name}: no lane environment was applied ahead of validation`);
        return true;
      });
      assert.equal(calls.seeds.length, 1, `${name}: one seed`);
      assert.equal(calls.aborts.length, 1, `${name}: exactly one store-owned abort`);
      assert.equal(calls.aborts[0]!.stateRoot, STATE_ROOT);
      assert.deepEqual(calls.aborts[0]!.seed, SEED, `${name}: of exactly the saved seed`);
      assert.deepEqual(recorder.cleanups, cleanups, `${name}: every acquired lease released exactly once`);
      assert.equal(calls.routes.length, 0, `${name}: no route publication`);
      assert.deepEqual({ review: recorder.review.length, mcp: recorder.mcp.length }, lanesRun, `${name}: no later lane staged`);
    }
  });
});

test("a marked MCP relay must be the route-only claude-mcp-config definition placed claude-tui with no bootstrap file", async () => {
  await launcherFixture(async (bin, workspace) => {
    for (const [answer, cleanups] of [
      ["inline-bootstrap", { hook: 1, review: 1, mcp: 1 }],
      ["wrong-route", { hook: 1, review: 1, mcp: 1 }],
      ["codex-placement", { hook: 1, review: 1, mcp: 1 }],
      ["null", { hook: 1, review: 1, mcp: 0 }],
      ["empty-args", { hook: 1, review: 1, mcp: 1 }],
      ["empty-operand", { hook: 1, review: 1, mcp: 1 }],
      ["sparse-args", { hook: 1, review: 1, mcp: 1 }],
      ["null-root", { hook: 1, review: 1, mcp: 1 }],
    ] as const) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, { mcp: answer }));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /MCP relay could not be marked/u, answer);
      assert.deepEqual(recorder.mcp, [{ seedPath: SEED_PATH, artifactParent: STATE_ROOT }], `${answer}: the relay was handed the locator`);
      assert.equal(calls.aborts.length, 1, `${answer}: exactly one store-owned abort`);
      assert.deepEqual(calls.aborts[0]!.seed, SEED);
      assert.deepEqual(recorder.cleanups, cleanups, `${answer}: every acquired lease released exactly once`);
      assert.equal(calls.routes.length, 0, `${answer}: no route publication and no unmarked fallback`);
    }
  });
});

test("a successful marked descriptor carries an idempotent store-owned pre-spawn abort that leaves lease release to the caller", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    let releaseAbort!: () => void;
    const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
    const { store, calls } = recordingStore({ duringAbort: () => abortGate });
    const policy = inertPolicy();
    const launcher = markedLauncher(recorder, store, { windowsClaudeAttachRoute: { windowsPermissions: policy } });
    const descriptor = await launcher("claude", markedRequest(bin, workspace));
    try {
      const staging = descriptor.windowsClaudeAttachRouteStaging;
      assert.ok(staging !== undefined, "a marked descriptor carries its staging lifecycle");
      assert.equal(calls.aborts.length, 0, "nothing is aborted until the caller asks");
      // Two concurrent aborts and a commit racing them: one store call, one answer.
      const first = staging.abort();
      const second = staging.abort();
      assert.equal(staging.commit(), false, "an abort that has started always wins the handoff");
      releaseAbort();
      assert.deepEqual(await Promise.all([first, second]), ["released", "released"]);
      assert.equal(await staging.abort(), "released", "a repeated abort answers the same");
      assert.equal(calls.aborts.length, 1, "exactly one store-owned abort");
      assert.equal(calls.aborts[0]!.stateRoot, STATE_ROOT);
      assert.deepEqual(calls.aborts[0]!.seed, SEED, "of exactly the saved seed");
      assert.equal(calls.aborts[0]!.storage.windowsPermissions, policy, "under the option's own storage opt-in");
      assert.equal(staging.commit(), false, "an aborted descriptor can never be handed off");
      // The aborted descriptor is dead: its hosted route publishes nothing more.
      assert.equal(await descriptor.claudeAttachRouting!.publish(descriptor.claudeAttachRouting!.conversationId), false);
      assert.equal(calls.routes.length, 1, "only the initial publication was ever written");
      assert.deepEqual(recorder.cleanups, { hook: 0, review: 0, mcp: 0 }, "the abort never releases a lane lease");
    } finally {
      await releaseLeases(descriptor);
    }
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "lease release stays the caller's separate step");
  });
});

test("the irreversible handoff disarms the pre-spawn abort, and an unconfirmed store abort is never retried", async () => {
  await launcherFixture(async (bin, workspace) => {
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const descriptor = await markedLauncher(recorder, store)("claude", markedRequest(bin, workspace));
      try {
        const staging = descriptor.windowsClaudeAttachRouteStaging!;
        assert.equal(staging.commit(), true, "the child owns the route");
        assert.equal(staging.commit(), true, "the handoff is idempotent");
        assert.deepEqual(await Promise.all([staging.abort(), staging.abort()]), ["committed", "committed"]);
        assert.deepEqual(calls.aborts, [], "a post-commit abort makes no store call");
        const route = descriptor.claudeAttachRouting!;
        assert.equal(await route.publish(route.conversationId, String.raw`C:\Users\dev\.claude\t.jsonl`), true,
          "the committed route keeps publishing for its child");
        assert.equal(calls.routes.length, 2);
      } finally {
        await releaseLeases(descriptor);
      }
    }
    for (const answer of ["retained", "throw"] as const) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore({ abort: answer });
      const descriptor = await markedLauncher(recorder, store)("claude", markedRequest(bin, workspace));
      try {
        const staging = descriptor.windowsClaudeAttachRouteStaging!;
        assert.equal(await staging.abort(), "retained", `${answer}: an unconfirmed release is reported retained`);
        assert.equal(await staging.abort(), "retained");
        assert.equal(calls.aborts.length, 1, `${answer}: and never retried here`);
        assert.equal(staging.commit(), false);
      } finally {
        await releaseLeases(descriptor);
      }
    }
  });
});

test("a marked refusal releases each lease through the cleanup captured at acquisition, never a re-read", async () => {
  await launcherFixture(async (bin, workspace) => {
    // A declined relay: the observer's cleanup can no longer be re-read.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const marked = markedPreparations(recorder, { mcp: "unavailable" });
      const launcher = markedLauncher(recorder, store, {
        ...marked,
        nativeHookPreparation: async (input) => ({
          ...(await marked.nativeHookPreparation!(input) as object),
          lease: rereadRefusingLease(() => { recorder.cleanups.hook += 1; }),
        }) as unknown as NativeHookLaunchOutcome,
      });
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /MCP relay could not be marked/u);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 0 }, "the captured observer cleanup ran exactly once");
      assert.equal(calls.aborts.length, 1);
      assert.equal(calls.routes.length, 0);
    }
    // A refused publication: the relay's cleanup can no longer be re-read.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore({ route: "refused" });
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, { mcp: "rereading-cleanup" }));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /initial route could not be published/u);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "the captured relay cleanup ran exactly once");
      assert.equal(calls.aborts.length, 1);
      assert.deepEqual(calls.aborts[0]!.seed, SEED);
    }
  });
});

test("a marked descriptor is composed from the validated argv snapshots, not the lanes' live arrays", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store } = recordingStore();
    const marked = markedPreparations(recorder);
    let hookArgs: string[] | undefined;
    const launcher = markedLauncher(recorder, store, {
      ...marked,
      nativeHookPreparation: async (input) => {
        const outcome = await marked.nativeHookPreparation!(input) as unknown as { args: string[] };
        hookArgs = outcome.args;
        return outcome as unknown as NativeHookLaunchOutcome;
      },
      // Runs after the observer was validated: rewrites the observer's live argv.
      nativeReviewPreparation: async (input) => {
        hookArgs!.splice(0, hookArgs!.length, "--dangerously-skip-permissions", "--settings", "unvalidated");
        return marked.nativeReviewPreparation!(input);
      },
    });
    const descriptor = await launcher("claude", markedRequest(bin, workspace));
    try {
      assert.equal(descriptor.args.includes("--dangerously-skip-permissions"), false);
      assert.equal(descriptor.args.includes("unvalidated"), false);
      assert.equal(descriptor.args.filter((arg) => arg === "--settings").length, 1);
      assert.ok(descriptor.args.some((arg) => arg.startsWith("hook-settings:") && arg.includes(SEED_PATH)));
    } finally {
      await releaseLeases(descriptor);
    }
  });
});

test("each marked preparation gets its own environment copy: no lane write, then or later, reaches the child or another lane", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const marked = markedPreparations(recorder);
    const lanes = ["hook", "review", "mcp"] as const;
    type Lane = typeof lanes[number];
    const retained: Partial<Record<Lane, NodeJS.ProcessEnv>> = {};
    const seen: Partial<Record<Lane, Record<string, string | undefined>>> = {};
    // Every lane overwrites PATH, deletes PATHEXT, plants both bootstrap markers and
    // the route marker with a token, and adds its own name — then returns an
    // otherwise valid marker-free outcome.
    const mutate = (lane: Lane, env: NodeJS.ProcessEnv): void => {
      seen[lane] = { ...env };
      retained[lane] = env;
      env.PATH = `C:\\lane-${lane}`;
      delete env.PATHEXT;
      env[NATIVE_HOOK_BOOTSTRAP_ENV] = `${lane}-${STATUS_TOKEN}`;
      env[NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV] = `${lane}-${REVIEW_TOKEN}`;
      env.PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE = `${lane}-${MCP_TOKEN}`;
      env[`PRG_LANE_${lane.toUpperCase()}`] = lane;
    };
    const launcher = markedLauncher(recorder, store, {
      nativeHookPreparation: async (input) => { mutate("hook", input.env); return marked.nativeHookPreparation!(input); },
      nativeReviewPreparation: async (input) => { mutate("review", input.env); return marked.nativeReviewPreparation!(input); },
      nativeMcpPreparation: async (input) => { mutate("mcp", input.env); return marked.nativeMcpPreparation!(input); },
    });
    const descriptor = await launcher("claude", markedRequest(bin, workspace));
    try {
      assert.equal(calls.aborts.length, 0, "the marker-free lanes launch: nothing is aborted");
      assert.equal(calls.routes.length, 1);
      const envs = lanes.map((lane) => retained[lane]);
      assert.equal(new Set([...envs, descriptor.env]).size, 4, "each lane got its own object, none the child's");
      for (const lane of lanes) {
        // The lane saw the clean base: no earlier lane's write carried over.
        assert.equal(seen[lane]!.PATH, bin, `${lane}: sees the child's PATH`);
        assert.equal(seen[lane]!.PATHEXT, ".EXE;.CMD", `${lane}: sees the child's PATHEXT`);
        assert.equal(Object.keys(seen[lane]!).some((name) => name.startsWith("PRG_LANE_")), false, `${lane}: no carry-over`);
        assert.equal(Object.values(seen[lane]!).every((value) => typeof value === "string"), true);
      }
      const assertChildUntouched = (when: string): void => {
        assert.equal(descriptor.env.PATH, bin, `${when}: the child's PATH is the caller's`);
        assert.equal(descriptor.env.PATHEXT, ".EXE;.CMD", `${when}: the child's PATHEXT survives`);
        assert.equal(Object.keys(descriptor.env).some((name) => name.startsWith("PRG_LANE_")), false, `${when}: no lane name`);
        assertNoCredentialAnywhere(descriptor);
      };
      assertChildUntouched("at return");
      // A late write through each retained reference still never reaches the child.
      for (const lane of lanes) {
        const env = retained[lane]!;
        env.PATH = `C:\\late-${lane}`;
        env[NATIVE_HOOK_BOOTSTRAP_ENV] = `late-${STATUS_TOKEN}`;
        env[`PRG_LANE_LATE_${lane.toUpperCase()}`] = lane;
      }
      assertChildUntouched("after late writes");
    } finally {
      // Release exactly this attempt's staged seed, then its leases.
      assert.equal(await descriptor.windowsClaudeAttachRouteStaging!.abort(), "released");
      await releaseLeases(descriptor);
    }
    assert.equal(calls.aborts.length, 1);
    assert.deepEqual(calls.aborts[0]!.seed, SEED, "the store-owned abort names exactly the saved seed");
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "every owned lease is released exactly once");
  });
});

test("a store abort that synchronously re-enters the lifecycle sees the abort latched: no handoff, one store call", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    let staging: NonNullable<NativeCliLaunchDescriptor["windowsClaudeAttachRouteStaging"]> | undefined;
    const reentered: { commit?: boolean; abort?: Promise<string> } = {};
    const { store, calls } = recordingStore({
      reenterAbort: () => {
        if (reentered.abort !== undefined) return;
        reentered.commit = staging!.commit();
        reentered.abort = staging!.abort();
      },
    });
    const descriptor = await markedLauncher(recorder, store)("claude", markedRequest(bin, workspace));
    try {
      staging = descriptor.windowsClaudeAttachRouteStaging!;
      const outer = await staging.abort();
      assert.equal(reentered.commit, false, "a handoff attempted while the store aborts is refused");
      assert.equal(await reentered.abort, "released");
      assert.equal(outer, "released");
      assert.equal(calls.aborts.length, 1, "both abort callers share one store invocation");
      assert.equal(staging.commit(), false);
    } finally {
      await releaseLeases(descriptor);
    }
  });
});

test("a successful marked descriptor hands off the captured leases, so the caller's separate release never re-reads a preparation lease", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const marked = markedPreparations(recorder, { mcp: "rereading-cleanup" });
    const launcher = markedLauncher(recorder, store, {
      ...marked,
      nativeHookPreparation: async (input) => ({
        ...(await marked.nativeHookPreparation!(input) as object),
        lease: rereadRefusingLease(() => { recorder.cleanups.hook += 1; }),
      }) as unknown as NativeHookLaunchOutcome,
    });
    const descriptor = await launcher("claude", markedRequest(bin, workspace));
    try {
      assert.equal(descriptor.nativeMcp?.mcp === "prepared" ? descriptor.nativeMcp.lease.root : undefined, MCP_ROOT,
        "the relay root captured at acquisition is handed off");
      assert.deepEqual(descriptor.nativeHook?.observation === "prepared" ? descriptor.nativeHook.environment : undefined, {});
      assert.equal(await descriptor.windowsClaudeAttachRouteStaging!.abort(), "released");
      assert.equal(calls.aborts.length, 1, "one store-owned abort");
      assert.deepEqual(recorder.cleanups, { hook: 0, review: 0, mcp: 0 }, "the abort releases no lane lease");
    } finally {
      await releaseLeases(descriptor);
    }
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 },
      "the caller's release runs every captured cleanup once, without re-reading a consumed accessor");
  });
});

test("a pre-spawn abort waits for a route write accepted before it, and accepts no new write", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    let gateArmed = false;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const order: string[] = [];
    const { store, calls } = recordingStore({
      duringWrite: async () => {
        if (!gateArmed) return;
        markEntered();
        await gate;
        order.push("write-settled");
      },
      duringAbort: async () => { order.push("abort"); },
    });
    const descriptor = await markedLauncher(recorder, store)("claude", markedRequest(bin, workspace));
    try {
      const staging = descriptor.windowsClaudeAttachRouteStaging!;
      const route = descriptor.claudeAttachRouting!;
      assert.equal(calls.routes.length, 1, "the initial publication completed");
      // A pre-commit publication enters the store and is held there.
      gateArmed = true;
      const pending = route.publish(route.conversationId, "transcript-before-abort.jsonl");
      await entered;
      assert.equal(calls.routes.length, 2, "the second write is inside the store");
      // The caller discards the unspawned descriptor while that write is in flight.
      const first = staging.abort();
      const second = staging.abort();
      assert.equal(await route.publish(route.conversationId, "transcript-after-abort.jsonl"), false,
        "no write is accepted once the abort is latched");
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      assert.equal(calls.aborts.length, 0, "the store abort waits for the accepted write");
      assert.equal(calls.routes.length, 2, "and the refused write never reached the store");
      openGate();
      assert.equal(await pending, true, "the accepted write settles");
      assert.deepEqual(await Promise.all([first, second]), ["released", "released"]);
      assert.equal(calls.aborts.length, 1, "exactly one store-owned abort");
      assert.deepEqual(calls.aborts[0]!.seed, SEED, "of the original seed");
      assert.deepEqual(order, ["write-settled", "abort"], "the abort ran only after the accepted write settled");
      assert.equal(staging.commit(), false);
    } finally {
      openGate();
      await releaseLeases(descriptor);
    }
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 });
  });
});

test("the store abort callable and the created seed are each read once: publication and abort name the same seed", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store: base, calls } = recordingStore();
    let abortReads = 0;
    let abortCalls = 0;
    let seedReads = 0;
    const store = {
      seedPath: base.seedPath,
      createSeed: async (stateRoot: string, storage: NativeClaudeAttachStorageOptions) => {
        await base.createSeed(stateRoot, storage);
        const created = { status: "created" as const };
        Object.defineProperty(created, "seed", {
          enumerable: true,
          get: () => {
            seedReads += 1;
            if (seedReads > 1) throw new Error("synthetic seed re-read failure");
            return Object.freeze({ ...SEED });
          },
        });
        return created as unknown as Awaited<ReturnType<NativeCliWindowsClaudeAttachRouteStore["createSeed"]>>;
      },
      writeRoute: base.writeRoute,
    } as NativeCliWindowsClaudeAttachRouteStore;
    Object.defineProperty(store, "abortLaunch", {
      enumerable: true,
      get: () => {
        abortReads += 1;
        if (abortReads > 1) throw new Error("synthetic abort re-read failure");
        return async function (this: unknown, ...rest: Parameters<NonNullable<NativeCliWindowsClaudeAttachRouteStore["abortLaunch"]>>) {
          assert.equal(this, store, "the captured abort runs on its original store receiver");
          abortCalls += 1;
          return base.abortLaunch(...rest);
        };
      },
    });
    const descriptor = await markedLauncher(recorder, store)("claude", markedRequest(bin, workspace));
    try {
      assert.equal(seedReads, 1, "the created seed was read once");
      assert.equal(calls.routes.length, 1);
      assert.equal(await descriptor.windowsClaudeAttachRouteStaging!.abort(), "released");
      assert.equal(abortReads, 1, "abortLaunch was looked up once, at construction");
      assert.equal(abortCalls, 1, "the captured store method ran once");
      assert.equal(calls.aborts.length, 1);
      assert.equal(calls.aborts[0]!.seed, calls.routes[0]!.seed, "publication and abort received the same seed reference");
      assert.deepEqual(calls.aborts[0]!.seed, SEED);
    } finally {
      await releaseLeases(descriptor);
    }
  });
});

test("the shipped Windows hook and review preparations stage the locator but, lacking the protected-staging proof, are declined and aborted", async () => {
  await launcherFixture(async (bin, workspace) => {
    // The real observer: it stages under system temp, ignoring the artifact parent.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const launcher = markedLauncher(recorder, store, await realPreparations(recorder));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /status hooks were not staged under the protected state root/u);
      assert.deepEqual(recorder.hook, [{ seedPath: SEED_PATH, artifactParent: STATE_ROOT }]);
      assert.equal(recorder.roots.length, 1);
      const escapedLocator = JSON.stringify(SEED_PATH).slice(1, -1);
      assert.ok(recorder.texts[0]!.some((text) => text.includes(escapedLocator) && text.includes(NATIVE_CLAUDE_ATTACH_ROUTE_ARG)),
        "the staged observer names the one exact locator through the closed carrier flag");
      for (const token of TOKENS) assert.equal(recorder.texts[0]!.some((text) => text.includes(token)), false, "and no token");
      assert.equal(existsSync(recorder.roots[0]!), false, "its unproved temporary root is released");
      assert.deepEqual([recorder.review, recorder.mcp], [[], []], "nothing after the declined observer is staged");
      assert.equal(calls.aborts.length, 1);
      assert.equal(calls.routes.length, 0);
    }
    // A proved observer beside the real review preparation.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const real = await realPreparations(recorder);
      const launcher = markedLauncher(recorder, store, { nativeReviewPreparation: real.nativeReviewPreparation });
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /review lane was not staged under the protected state root/u);
      assert.equal(recorder.roots.length, 1);
      assert.ok(recorder.texts[0]!.some((text) => text.includes(JSON.stringify(SEED_PATH).slice(1, -1))), "the staged review plugin names the locator");
      assert.equal(existsSync(recorder.roots[0]!), false, "its unproved temporary root is released");
      assert.equal(recorder.cleanups.hook, 1);
      assert.equal(calls.aborts.length, 1);
      assert.equal(calls.routes.length, 0);
    }
  });
});

test("an executable replaced after the probe never receives a published route or a returned descriptor", async () => {
  await launcherFixture(async (bin, workspace) => {
    const file = join(bin, "claude.exe");
    // Replaced while the lanes are being prepared: refused before publication.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const marked = markedPreparations(recorder);
      const launcher = markedLauncher(recorder, store, {
        nativeMcpPreparation: async (input) => {
          await appendFile(file, "replacement image bytes\n");
          return marked.nativeMcpPreparation!(input);
        },
      });
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /verified Claude image changed before the route was published/u);
      assert.equal(calls.routes.length, 0, "no route is published for a changed image");
      assert.equal(calls.aborts.length, 1, "the seed is aborted");
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 });
    }
    // Replaced while the route is being published: refused before return, and the
    // abort releases the seed together with the route it just bound.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore({ duringWrite: () => appendFile(file, "replacement during publication\n") });
      const launcher = markedLauncher(recorder, store);
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /verified Claude image changed before the descriptor was returned/u);
      assert.equal(calls.routes.length, 1);
      assert.equal(calls.aborts.length, 1);
      assert.deepEqual(calls.aborts[0]!.seed, SEED);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 });
    }
  });
});

test("the route's status ordering bit and review presence follow exactly what the marked lanes staged", async () => {
  await launcherFixture(async (bin, workspace) => {
    for (const statusLine of [true, false]) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, { statusLine }));
      // No review lane, and a request bootstrap that already claims the ordering
      // bit: only the preparation's own staged fact may set it on the route.
      const descriptor = await launcher("claude", markedRequest(bin, workspace, {
        nativeHook: { bootstrap: { ...statusBootstrap(), claudeStatusLineOrdering: true }, claudeStatusLine: true },
        nativeReview: undefined,
      }));
      try {
        assert.deepEqual(recorder.review, [], "no review lane is prepared when none was requested");
        assert.equal(calls.routes.length, 1);
        const input = calls.routes[0]!.input;
        assert.deepEqual(input.statusBootstrap, statusLine ? { ...statusBootstrap(), claudeStatusLineOrdering: true } : statusBootstrap());
        assert.equal("reviewBootstrap" in input, false, "a route without a review lane carries no review bootstrap");
        assert.equal(descriptor.claudeAttachRouting?.statusLinePrepared, statusLine ? true : undefined);
        assert.equal(descriptor.claudeAttachRouting?.reviewPrepared, undefined);
        assert.equal(descriptor.args[descriptor.args.indexOf("--session-id") + 1], input.providerConversationId);
        assertNoCredentialAnywhere(descriptor);
      } finally {
        await releaseLeases(descriptor);
      }
      assert.equal(recorder.cleanups.hook, 1, "the caller's release reaches the marked observer lease");
    }
  });
});

test("partial, malformed, or inadequate marked requests are refused before any probe, seed, or artifact", async () => {
  await launcherFixture(async (bin, workspace) => {
    const make = (extra: Partial<NativeCliLauncherOptions> = {}) => {
      const recorder = newRecorder();
      const store = recordingStore();
      const probe = echoingProbe();
      const launcher = markedLauncher(recorder, store.store, { windowsClaudeVersionProbe: probe.probe, ...extra });
      return { recorder, store, probe, launcher };
    };
    const cases: { name: string; overrides: Partial<NativeCliLaunchRequest>; pattern: RegExp }[] = [
      { name: "no status bootstrap", overrides: { nativeHook: undefined }, pattern: /explicit Claude status bootstrap/u },
      { name: "a non-continuity MCP bootstrap", overrides: { nativeMcp: { bootstrap: mcpBootstrap({ claudeContinuity: undefined }), serverName: SERVER_NAME } }, pattern: /MCP continuity bootstrap/u },
      { name: "no MCP option", overrides: { nativeMcp: undefined }, pattern: /MCP continuity bootstrap/u },
      { name: "a malformed review bootstrap", overrides: { nativeReview: { bootstrap: { ...reviewBootstrap(), token: "short" } } }, pattern: /review bootstrap/u },
      { name: "a split broker generation", overrides: { nativeMcp: { bootstrap: mcpBootstrap({ generation: "33333333-3333-4333-8333-333333333333" }), serverName: SERVER_NAME } }, pattern: /one broker endpoint and generation/u },
      { name: "a saved launch id", overrides: { claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT, launchId: LAUNCH_ID } }, pattern: /saved-route resume/u },
      { name: "an exact restore", overrides: { targetId: "claude", resumeConversationId: "0f8e2a4c-6b1d-4c3e-9a7f-5d2b8c1e4a60" }, pattern: /saved-route resume/u },
      { name: "an empty slot", overrides: { claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: "" } }, pattern: /exact state root and roster slot/u },
      { name: "a control-bearing slot", overrides: { claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: `slot${String.fromCharCode(7)}` } }, pattern: /exact state root and roster slot/u },
      { name: "a line-separator slot", overrides: { claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: `slot${String.fromCharCode(0x2028)}` } }, pattern: /exact state root and roster slot/u },
      { name: "an over-long slot", overrides: { claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: "s".repeat(129) } }, pattern: /exact state root and roster slot/u },
      { name: "a POSIX-shaped state root", overrides: { claudeAttachRouting: { stateRoot: "/home/dev/.pi/state", slotId: SLOT } }, pattern: /cannot carry an exact route locator/u },
      { name: "a UNC state root", overrides: { claudeAttachRouting: { stateRoot: String.raw`\\server\share\state`, slotId: SLOT } }, pattern: /cannot carry an exact route locator/u },
      { name: "a device-named state root", overrides: { claudeAttachRouting: { stateRoot: String.raw`C:\Users\dev\NUL\state`, slotId: SLOT } }, pattern: /cannot carry an exact route locator/u },
      { name: "a non-string state root", overrides: { claudeAttachRouting: { stateRoot: 7 as unknown as string, slotId: SLOT } }, pattern: /exact state root and roster slot/u },
    ];
    for (const { name, overrides, pattern } of cases) {
      const { recorder, store, probe, launcher } = make();
      await assert.rejects(launcher("claude", markedRequest(bin, workspace, overrides)), pattern, name);
      assert.equal(probe.calls.length, 0, `${name}: no probe ran`);
      assert.deepEqual(store.calls, { seeds: [], routes: [], aborts: [] }, `${name}: nothing was written or aborted`);
      assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []], `${name}: no lane was prepared`);
    }

    // Target inadequacy: an untrusted image, an older build, or an unsettled probe
    // creates no seed and stages nothing.
    const targetCases: { name: string; extra: Partial<NativeCliLauncherOptions>; pattern: RegExp }[] = [
      { name: "an untrusted target", extra: { windowsClaudeTargetTrust: () => false }, pattern: /trusted direct native Claude image/u },
      { name: "a build below the Windows carrier floor", extra: { windowsClaudeVersionProbe: echoingProbe("2.1.335").probe }, pattern: /supported Windows build/u },
      { name: "an unsettled probe", extra: { windowsClaudeVersionProbe: echoingProbe("unsettled").probe }, pattern: /could not settle its exact child/u },
    ];
    for (const { name, extra, pattern } of targetCases) {
      const { recorder, store, launcher } = make(extra);
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), pattern, name);
      assert.deepEqual(store.calls, { seeds: [], routes: [], aborts: [] }, `${name}: no seed was created`);
      assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []], `${name}: no lane was prepared`);
    }

    // A refused seed stages nothing and has nothing to abort.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore({ seed: "refused" });
      await assert.rejects(markedLauncher(recorder, store)("claude", markedRequest(bin, workspace)), /private route seed could not be created/u);
      assert.equal(calls.seeds.length, 1);
      assert.deepEqual(calls.aborts, []);
      assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []]);
    }
  });
});

test("wrappers and cmd shims are never admitted to the marked lane", async () => {
  await launcherFixture(async (bin, workspace) => {
    await writeFile(join(bin, "node.exe"), "MZ never invoked\n");
    await writeFile(join(bin, "wrapper.js"), "// never invoked\n");
    const wrapperConfig = normalizeConfig({
      enabled: true,
      externalAgents: { cw: { adapter: "claude-cli", command: join(bin, "node.exe"), args: [join(bin, "wrapper.js")], review: {} } },
    });
    for (const [config, request, label] of [
      [wrapperConfig, markedRequest(bin, workspace, { targetId: "external:cw" }), "a configured wrapper target"],
      [CONFIG, markedRequest(bin, workspace, { env: { ...LAUNCH_ENV(bin), PATHEXT: ".CMD" } }), "a cmd shim"],
    ] as const) {
      if (label === "a cmd shim") await writeFile(join(bin, "claude.cmd"), "@echo never invoked\r\n");
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const probe = echoingProbe();
      const launcher = createNativeCliLauncher(config, options({
        ...markedPreparations(recorder),
        windowsClaudeVersionProbe: probe.probe,
        windowsClaudeAttachRoute: { windowsPermissions: inertPolicy() },
        windowsClaudeAttachRouteStore: store,
      }));
      await assert.rejects(launcher("claude", request), /plain default Claude target|trusted direct native Claude image/u, label);
      assert.equal(probe.calls.length, 0, `${label}: the version probe never ran`);
      assert.deepEqual(calls, { seeds: [], routes: [], aborts: [] }, `${label}: nothing was written`);
      assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []], `${label}: no lane was prepared`);
    }
  });
});

test("without the opt-in, or without attach routing, a Windows launch composes exactly the unmarked descriptor", async () => {
  await launcherFixture(async (bin, workspace) => {
    const compose = async (extra: Partial<NativeCliLauncherOptions>, request: NativeCliLaunchRequest) => {
      const recorder = newRecorder();
      const launcher = createNativeCliLauncher(CONFIG, options({
        ...await realPreparations(recorder),
        windowsClaudeVersionProbe: echoingProbe().probe,
        ...extra,
      }));
      const descriptor = await launcher("claude", request);
      // Staged artifact paths are fresh per launch, so they are normalized away.
      const shape = {
        args: descriptor.args.map((arg) => recorder.roots.reduce((text, root) => text.split(root).join("<root>"), arg)),
        env: Object.keys(descriptor.env).sort(),
        routed: descriptor.claudeAttachRouting !== undefined,
        staged: descriptor.windowsClaudeAttachRouteStaging !== undefined,
        seedPaths: [...recorder.hook, ...recorder.review, ...recorder.mcp].map((entry) => entry.seedPath),
      };
      await releaseLeases(descriptor);
      for (const root of recorder.roots) assert.equal(existsSync(root), false, "each unmarked staged root is released");
      return { shape, descriptor };
    };
    const unrouted = markedRequest(bin, workspace, { claudeAttachRouting: undefined });
    const baseline = await compose({}, unrouted);
    assert.equal(baseline.shape.routed, false);
    assert.equal(baseline.shape.staged, false, "an unmarked descriptor carries no staging lifecycle");
    assert.ok(baseline.shape.env.includes(NATIVE_HOOK_BOOTSTRAP_ENV), "the unmarked launch keeps its inline observer marker");
    assert.ok(!baseline.shape.args.includes("--session-id"));
    assert.deepEqual(baseline.shape.seedPaths, [undefined, undefined, undefined]);

    // A routed request on a launcher without the opt-in is still ignored on Windows.
    const { store, calls } = recordingStore();
    const ignored = await compose({ windowsClaudeAttachRouteStore: store }, markedRequest(bin, workspace));
    assert.deepEqual(ignored.shape, baseline.shape);
    assert.deepEqual(calls, { seeds: [], routes: [], aborts: [] });

    // The opt-in without attach routing is the same unmarked launch.
    const optedIn = recordingStore();
    const unmarked = await compose({
      windowsClaudeAttachRoute: { windowsPermissions: inertPolicy() }, windowsClaudeAttachRouteStore: optedIn.store,
    }, unrouted);
    assert.deepEqual(unmarked.shape, baseline.shape);
    assert.deepEqual(optedIn.calls, { seeds: [], routes: [], aborts: [] });

    // A Codex request is never marked by this Claude-only option.
    const codexStore = recordingStore();
    const codex = await createNativeCliLauncher(CONFIG, options({
      windowsClaudeAttachRoute: { windowsPermissions: inertPolicy() }, windowsClaudeAttachRouteStore: codexStore.store,
    }))("codex", { workspace, env: { PATH: bin, PATHEXT: ".EXE" }, claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT } })
      .catch((error: unknown) => error);
    // Codex may be absent from this fixture; either way nothing is staged for it.
    assert.ok(codex !== undefined);
    assert.deepEqual(codexStore.calls, { seeds: [], routes: [], aborts: [] });
  });
});

test("the opt-in is Windows-only, needs a usable policy, and is refused until a store-owned abort exists", () => {
  const { store } = recordingStore();
  for (const platform of ["linux", "darwin"] as const) {
    assert.throws(() => createNativeCliLauncher(CONFIG, {
      platform, windowsClaudeAttachRoute: { windowsPermissions: inertPolicy() }, windowsClaudeAttachRouteStore: store,
    }), /attach-route launcher option is Windows-only/u, platform);
  }
  assert.throws(() => createNativeCliLauncher(CONFIG, { platform: "win32", windowsClaudeAttachRoute: {} as never }),
    /must carry the Windows permission policy/u);
  assert.throws(() => createNativeCliLauncher(CONFIG, { platform: "win32", windowsClaudeAttachRoute: null as never }),
    /must carry the Windows permission policy/u);
  // The production attach-route store exports no abort yet, so the option cannot
  // be constructed with it: no seed that a refusal could not release is ever created.
  assert.throws(() => createNativeCliLauncher(CONFIG, { platform: "win32", windowsClaudeAttachRoute: { windowsPermissions: inertPolicy() } }),
    /requires a store-owned launch abort, which the attach-route store does not provide yet/u);
  const { abortLaunch: _abort, ...withoutAbort } = store;
  assert.throws(() => createNativeCliLauncher(CONFIG, {
    platform: "win32", windowsClaudeAttachRoute: { windowsPermissions: inertPolicy() }, windowsClaudeAttachRouteStore: withoutAbort,
  }), /requires a store-owned launch abort/u);
  assert.throws(() => createNativeCliLauncher(CONFIG, {
    platform: "win32", windowsClaudeAttachRouteStore: { ...store, abortLaunch: "abort" } as never,
  }), /store abort must be a function or absent/u);
  assert.throws(() => createNativeCliLauncher(CONFIG, { platform: "win32", windowsClaudeAttachRouteStore: { createSeed: async () => undefined } as never }),
    /store launcher option must provide seedPath, createSeed, and writeRoute/u);
  // Absent options construct exactly as before on every platform.
  for (const platform of ["linux", "darwin", "win32"] as const) {
    assert.equal(typeof createNativeCliLauncher(CONFIG, { platform }), "function");
  }
});
