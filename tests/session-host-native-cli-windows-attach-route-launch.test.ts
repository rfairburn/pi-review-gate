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
 * its own native suite).
 *
 * Lane proofs. A marked lane is accepted only with the opaque Windows
 * launch-artifact lease proof it hands back (`windowsProtectedArtifact`), and a
 * portable suite cannot open a real lease. So the controlled lane seams issue
 * FIXTURE proofs from a fixture registry. The launcher has no verifier option
 * (it always calls the lease module's exported verifier), so this file mocks
 * that export, scoped to its own process: fixture proofs go to a fixture
 * verifier mirroring the lease verifier's admission (issued object, held lease
 * by reference, unreleased, exact lane, state root, and operand); every other
 * proof goes to the original verifier. Its limits, spelled out: it proves
 * nothing about NTFS protection, identity, expiry timing, or staged bytes —
 * those belong to the lease module's own native suites. Separate cases switch
 * fixture verification off, so the production verifier alone decides, and show
 * that the retired reported string, forged objects, and fixture proofs all
 * refuse there. The genuine cases (real Windows host only; each declared as a
 * required native case in `.github/windows-test-coverage.json` and run by the
 * Windows acceptance job) run the REAL hook, review, and MCP preparations
 * against a real protected state root with the production verifier, one of
 * them as a single chain and six through the real serialized store: genuine
 * leases, a synthetic never-executed provider descriptor, and no process. No provider, credential, configuration, broker, or process
 * is touched, and every staged artifact and fixture directory is removed in
 * `finally` (a real lease deletes nothing; its owned fixture parent is removed
 * after every lease is released).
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
  type NativeWindowsClaudeCustodyManagerRequest,
  type StatusRegistrar,
} from "../src/session-host/instances";
import {
  WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX,
  verifyWindowsLaunchArtifactProof,
  type WindowsLaunchArtifactLane,
} from "../src/session-host/native-windows-launch-artifact-lease";
import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachRoutePath,
  nativeClaudeAttachSeedPath,
  writeNativeClaudeAttachRoute,
  writeNativeClaudeAttachRouteWithPublicationFence,
  type NativeClaudeAttachPublicationFence,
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
/** Synthetic lease directories (directly under the state root) and the artifacts each fixture proof names. */
const fixtureLeaseRoot = (n: number): string => win32.join(STATE_ROOT, `${WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX}00000000-0000-4000-8000-00000000000${n}`);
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
    /** The publication fence handed to the store (only the initial write carries one), and how many arguments the call passed. */
    fence: NativeClaudeAttachPublicationFence | undefined; arity: number;
    /** The in-turn exact-slot check (only a saved-slot resume's stored write carries one). */
    expectSlot?: NativeCliWindowsClaudeSlotCheck;
  }[];
  aborts: { stateRoot: string; seed: NativeClaudeAttachSeed; storage: NativeClaudeAttachStorageOptions }[];
}
const SEED: NativeClaudeAttachSeed = Object.freeze({ version: 1, launchId: LAUNCH_ID, secret: "d4".repeat(32), createdAt: "2026-12-04T00:00:00.000Z" });
function recordingStore(answers: {
  seed?: "created" | "refused";
  route?: "published" | "refused";
  /** Runs inside the route write, before it answers; handed that write's publication fence, if any, and its exact arguments. */
  duringWrite?: (fence: NativeClaudeAttachPublicationFence | undefined,
    write: { stateRoot: string; seed: NativeClaudeAttachSeed; input: NativeClaudeAttachRouteInput }) => Promise<void>;
  /** The store-owned abort's answer (default "released"). */
  abort?: "released" | "retained" | "throw";
  /** Runs inside the abort, before it answers. */
  duringAbort?: () => Promise<void>;
  /** Runs SYNCHRONOUSLY as the abort is entered, before anything is awaited. */
  reenterAbort?: () => void;
} = {}): { store: Required<Pick<NativeCliWindowsClaudeAttachRouteStore, "seedPath" | "createSeed" | "writeRoute" | "abortLaunch">>; calls: StoreCalls } {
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
      writeRoute: async (stateRoot, seed, input, storage, ...rest: [NativeClaudeAttachPublicationFence?, NativeCliWindowsClaudeSlotCheck?]) => {
        const fence = rest[0];
        calls.routes.push({ stateRoot, seed, input: structuredClone(input), storage, fence, arity: 4 + rest.length,
          ...(rest[1] === undefined ? {} : { expectSlot: rest[1] }) });
        await answers.duringWrite?.(fence, { stateRoot, seed, input });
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

/** What one lane preparation was handed: the locator, any artifact parent, and the explicit protected root. */
interface LaneInput { seedPath: unknown; artifactParent: unknown; protectedRoot: unknown }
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
const laneInput = (input: { claudeAttachRouteSeedPath?: string; windowsProtectedArtifactStateRoot?: string }, artifactParent: unknown): LaneInput =>
  ({ seedPath: input.claudeAttachRouteSeedPath, artifactParent, protectedRoot: input.windowsProtectedArtifactStateRoot });
/** What every marked lane is handed: the one locator and the explicit protected root, never an artifact parent. */
const MARKED_LANE_INPUT: LaneInput = Object.freeze({ seedPath: SEED_PATH, artifactParent: undefined, protectedRoot: STATE_ROOT });

type Preparations = Pick<NativeCliLauncherOptions, "nativeHookPreparation" | "nativeReviewPreparation" | "nativeMcpPreparation">;

/** The lease verifier's shape (the launcher always calls the lease module's own export). */
type ProofVerifier = typeof verifyWindowsLaunchArtifactProof;

/**
 * FIXTURE lease proofs (see the header for their limits): opaque frozen
 * objects the fixture registry recognizes, each bound to the fixture lease
 * object that issued it, one lane, one state root, and one exact operand. A
 * fixture lease has its own idempotent `release()`, which revokes its proof and
 * answers one frozen receipt, as a real lease does; the fixture lane cleanups
 * release it and report that receipt in the producers' shapes.
 */
interface FixtureProofRecord {
  readonly lease: object;
  readonly lane: WindowsLaunchArtifactLane;
  readonly stateRoot: string;
  readonly operand: readonly string[];
  readonly releaseRegistered: () => NonNullable<ReturnType<ProofRelease>>;
  released: boolean;
}
type ProofRelease = typeof import("../src/session-host/native-windows-launch-artifact-lease").releaseWindowsLaunchArtifactProofLease;
const fixtureProofs = new WeakMap<object, FixtureProofRecord>();
interface FixtureArtifact {
  readonly artifact: { readonly lease: object; readonly proof: object };
  /** The fixture lease's own release (idempotent): revokes the proof, answers the receipt. */
  release(): object;
  /** Release calls so far. */
  releases(): number;
  /** The cleanup result the lane's producer would report for this lease, after releasing it. */
  laneCleanup(): object;
}
function fixtureArtifact(
  lane: WindowsLaunchArtifactLane, operand: readonly string[], stateRoot: string = STATE_ROOT,
  onRegistryRelease: () => void = () => undefined,
): FixtureArtifact {
  const path = operand.length === 2 ? operand[1]! : operand[0]!.slice(operand[0]!.indexOf("=") + 1);
  const root = win32.dirname(path);
  const receipt: NonNullable<ReturnType<ProofRelease>> = Object.freeze({
    lane, leaseName: win32.basename(root), complete: false, blocker: "held-identity-release-unavailable",
    removed: Object.freeze([] as string[]),
    entries: Object.freeze([
      Object.freeze({ entry: win32.basename(path), kind: "file" as const, state: "retained-intact" as const }),
      Object.freeze({ entry: ".", kind: "directory" as const, state: "retained-intact" as const }),
    ]),
  });
  let releases = 0;
  const release = (): typeof receipt => { releases += 1; record.released = true; return receipt; };
  const record: FixtureProofRecord = {
    lease: {}, lane, stateRoot, operand: Object.freeze([...operand]), released: false,
    releaseRegistered: () => { onRegistryRelease(); return release(); },
  };
  const lease = { fixtureLease: lane, release };
  (record as { lease: object }).lease = lease;
  const proof = Object.freeze(Object.create(null) as object);
  fixtureProofs.set(proof, record);
  return {
    artifact: Object.freeze({ lease, proof }),
    release,
    releases: () => releases,
    laneCleanup: () => {
      const released = release();
      return lane === "native-mcp-config"
        ? { removed: [], absent: [], preserved: [path, root] }
        : { removed: [], preserved: [path, root], windowsProtectedArtifactReceipt: released };
    },
  };
}
/** Mirrors the lease verifier's admission, for fixture proofs only. */
const fixtureVerifier: ProofVerifier = (proof, expected) => {
  const record = typeof proof === "object" && proof !== null ? fixtureProofs.get(proof) : undefined;
  if (record === undefined) return { ok: false, reason: "unrecognized-proof" };
  if (expected.lease !== record.lease) return { ok: false, reason: "lease-mismatch" };
  if (record.released) return { ok: false, reason: "released" };
  if (expected.lane !== record.lane) return { ok: false, reason: "lane-mismatch" };
  if (expected.stateRoot !== record.stateRoot) return { ok: false, reason: "root-mismatch" };
  if (expected.operand.length !== record.operand.length || expected.operand.some((token, index) => token !== record.operand[index])) {
    return { ok: false, reason: "operand-mismatch" };
  }
  return { ok: true };
};

/**
 * The launcher has NO verifier option: it always calls the lease module's
 * exported `verifyWindowsLaunchArtifactProof`. This suite mocks that export,
 * scoped to this test file's process: a proof the fixture registry issued is
 * judged by the fixture verifier while `fixtureVerification.enabled`; every
 * other proof (forged objects, and every genuine proof of the native case)
 * goes to the ORIGINAL verifier. Cases that must see the production verifier
 * alone switch fixture verification off.
 */
const leaseModule = require("../src/session-host/native-windows-launch-artifact-lease") as typeof import("../src/session-host/native-windows-launch-artifact-lease");
const launcherModule = require("../src/session-host/native-cli-launch") as typeof import("../src/session-host/native-cli-launch");
const originalVerifier: ProofVerifier = leaseModule.verifyWindowsLaunchArtifactProof;
const originalRelease: ProofRelease = leaseModule.releaseWindowsLaunchArtifactProofLease;
const fixtureVerification = { enabled: true };
mock.method(leaseModule, "verifyWindowsLaunchArtifactProof", ((proof, expected) =>
  fixtureVerification.enabled && typeof proof === "object" && proof !== null && fixtureProofs.has(proof)
    ? fixtureVerifier(proof, expected)
    : originalVerifier(proof, expected)) as ProofVerifier);
mock.method(leaseModule, "releaseWindowsLaunchArtifactProofLease", ((proof, lease) => {
  const record = typeof proof === "object" && proof !== null ? fixtureProofs.get(proof) : undefined;
  if (!fixtureVerification.enabled || record === undefined) return originalRelease(proof, lease);
  return record.lease === lease ? record.releaseRegistered() : undefined;
}) as ProofRelease);

/** One marked fixture lane outcome's tunable parts (defaults: a genuine fixture proof for exactly what is staged). */
interface FixtureLaneShape {
  /** The `windowsProtectedArtifact` field, or a replacement; `"absent"` omits it. */
  artifact?: (issued: FixtureArtifact) => unknown;
  /** Extra outcome fields (for example the retired `windowsProtectedArtifactParent` string). */
  extra?: Record<string, unknown>;
  /** The captured lease root (default: the fixture lease directory). */
  root?: string | null;
}

/** A marked observer outcome: `--settings` naming the fixture lease's settings file, proved for that exact operand. */
function fixtureHookOutcome(recorder: Recorder, input: { backend: string; windowsProtectedArtifactStateRoot?: string },
  shape: FixtureLaneShape = {}, statusLine = false): NativeHookLaunchOutcome {
  const args = ["--settings", HOOK_SETTINGS];
  const issued = fixtureArtifact("native-hook-observer", args, input.windowsProtectedArtifactStateRoot ?? "<no protected root>", () => { recorder.cleanups.hook += 1; });
  const artifact = shape.artifact === undefined ? issued.artifact : shape.artifact(issued);
  return {
    observation: "prepared",
    backend: input.backend,
    route: "claude-settings-file",
    args,
    environment: {},
    ...(statusLine ? { claudeStatusLinePrepared: true as const } : {}),
    ...(artifact === "absent" ? {} : { windowsProtectedArtifact: artifact }),
    ...shape.extra,
    lease: {
      root: shape.root === undefined ? HOOK_ROOT : shape.root,
      cleanup: async () => { recorder.cleanups.hook += 1; return issued.laneCleanup(); },
    },
  } as unknown as NativeHookLaunchOutcome;
}

/** A marked review outcome: `--plugin-dir` naming the fixture lease's plugin directory, proved for that exact operand. */
function fixtureReviewOutcome(recorder: Recorder, input: { backend: string; windowsProtectedArtifactStateRoot?: string },
  shape: FixtureLaneShape = {}): NativeReviewHookLaunchOutcome {
  const args = ["--plugin-dir", REVIEW_PLUGIN];
  const issued = fixtureArtifact("native-review-hook", args, input.windowsProtectedArtifactStateRoot ?? "<no protected root>", () => { recorder.cleanups.review += 1; });
  const artifact = shape.artifact === undefined ? issued.artifact : shape.artifact(issued);
  return {
    review: "prepared",
    backend: input.backend,
    route: "claude-plugin-dir",
    args,
    environment: {},
    ...(artifact === "absent" ? {} : { windowsProtectedArtifact: artifact }),
    ...shape.extra,
    lease: {
      root: shape.root === undefined ? REVIEW_ROOT : shape.root,
      cleanup: async () => { recorder.cleanups.review += 1; return issued.laneCleanup(); },
    },
  } as unknown as NativeReviewHookLaunchOutcome;
}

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
function mcpSeam(recorder: Recorder, answer: McpAnswer = "prepared", shape: FixtureLaneShape = {}): NonNullable<Preparations["nativeMcpPreparation"]> {
  return async (input) => {
    recorder.mcp.push(laneInput(input, input.artifactParent));
    if (answer === "throw") throw new Error("synthetic MCP preparation failure");
    if (answer === "null") return null as unknown as NativeMcpLaunchOutcome;
    if (answer === "unavailable") return { mcp: "unavailable", backend: input.backend, reason: "artifact-path-unprotected" } as NativeMcpLaunchOutcome;
    const marked = input.claudeAttachRouteSeedPath !== undefined;
    // A marked relay names its lease's one config file (the locator travels inside
    // that file); an unmarked one keeps its inline synthetic definition.
    const args = answer === "empty-args" ? []
      : answer === "empty-operand" ? ["--mcp-config="]
        : answer === "sparse-args" ? new Array<string>(1)
          : marked ? [`--mcp-config=${MCP_CONFIG}`]
            : [`--mcp-config=${JSON.stringify({ args: ["relay.js", "--bootstrap-file", "C:\\synthetic\\bootstrap.json"] })}`];
    const issued = fixtureArtifact("native-mcp-config", marked ? [`--mcp-config=${MCP_CONFIG}`] : args,
      input.windowsProtectedArtifactStateRoot ?? "<no protected root>", () => { recorder.cleanups.mcp += 1; });
    const artifact = !marked ? "absent" : shape.artifact === undefined ? issued.artifact : shape.artifact(issued);
    const root = answer === "null-root" ? null : shape.root === undefined ? MCP_ROOT : shape.root;
    return {
      mcp: "prepared",
      backend: input.backend,
      route: answer === "wrong-route" ? "claude-mcp-config-file" : "claude-mcp-config",
      placement: answer === "codex-placement" ? "codex-owned-backend" : "claude-tui",
      serverName: input.serverName,
      args,
      ...(artifact === "absent" ? {} : { windowsProtectedArtifact: artifact }),
      ...shape.extra,
      lease: answer === "rereading-cleanup"
        ? rereadRefusingLease(() => { recorder.cleanups.mcp += 1; issued.release(); }, MCP_ROOT)
        : {
          root,
          // An inline bootstrap record beside the route locator: a second credential.
          ...(answer === "inline-bootstrap" ? { bootstrapFile: String.raw`C:\synthetic\bootstrap.json` } : {}),
          cleanup: async () => { recorder.cleanups.mcp += 1; return issued.laneCleanup(); },
        },
    } as unknown as NativeMcpLaunchOutcome;
  };
}

/**
 * Controlled marked lanes standing in for the protected Windows hook, review,
 * and MCP preparations: a marked lane adds no inline marker, names its fixture
 * lease's artifact in its argv, and hands back a FIXTURE lease proof for
 * exactly that operand under the explicit protected root it was handed (none
 * without one). `unproved` instead reports only the retired
 * `windowsProtectedArtifactParent` string; `shapes` tamper with one lane.
 */
function markedPreparations(recorder: Recorder, options: {
  statusLine?: boolean;
  unproved?: "hook" | "review" | "mcp";
  shapes?: { hook?: FixtureLaneShape; review?: FixtureLaneShape; mcp?: FixtureLaneShape };
  hook?: Preparations["nativeHookPreparation"];
  review?: Preparations["nativeReviewPreparation"];
  mcp?: McpAnswer;
} = {}): Preparations {
  const shapeOf = (lane: "hook" | "review" | "mcp"): FixtureLaneShape => options.unproved === lane
    ? { artifact: () => "absent", extra: { windowsProtectedArtifactParent: STATE_ROOT } }
    : options.shapes?.[lane] ?? {};
  return {
    nativeHookPreparation: options.hook ?? (async (input) => {
      recorder.hook.push(laneInput(input, input.claudeArtifactParent));
      if (input.claudeAttachRouteSeedPath !== undefined) return fixtureHookOutcome(recorder, input, shapeOf("hook"), options.statusLine === true);
      return {
        observation: "prepared",
        backend: input.backend,
        route: "claude-settings-file",
        args: ["--settings", "hook-settings:inline"],
        environment: { [NATIVE_HOOK_BOOTSTRAP_ENV]: "inline" },
        lease: { root: null, cleanup: async () => { recorder.cleanups.hook += 1; return { removed: [], preserved: [] }; } },
      } as unknown as NativeHookLaunchOutcome;
    }),
    nativeReviewPreparation: options.review ?? (async (input) => {
      recorder.review.push(laneInput(input, input.claudeArtifactParent));
      if (input.claudeAttachRouteSeedPath !== undefined) return fixtureReviewOutcome(recorder, input, shapeOf("review"));
      return {
        review: "prepared",
        backend: input.backend,
        route: "claude-plugin-dir",
        args: ["--plugin-dir", "review-plugin:inline"],
        environment: { [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: "inline" },
        lease: { root: null, cleanup: async () => { recorder.cleanups.review += 1; return { removed: [], preserved: [] }; } },
      } as unknown as NativeReviewHookLaunchOutcome;
    }),
    nativeMcpPreparation: mcpSeam(recorder, options.mcp, shapeOf("mcp")),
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

/**
 * One opted-in launcher over the controlled marked lanes and a recording store,
 * whose fixture lane proofs the scoped verifier mock admits (see
 * `fixtureVerification`).
 */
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

      // ONE exact locator and the caller's state root as the explicit protected
      // root (never an artifact parent), handed to every enabled lane.
      for (const lane of [recorder.hook, recorder.review, recorder.mcp]) {
        assert.deepEqual(lane, [MARKED_LANE_INPUT]);
      }
      // The descriptor carries exactly the three proved lease operands, each once
      // (the locator itself travels inside the staged artifacts).
      for (const operand of ["--settings", HOOK_SETTINGS, "--plugin-dir", REVIEW_PLUGIN, `--mcp-config=${MCP_CONFIG}`]) {
        assert.equal(descriptor.args.filter((arg) => arg === operand).length, 1, operand);
      }
      assert.equal(descriptor.args.indexOf(HOOK_SETTINGS), descriptor.args.indexOf("--settings") + 1);
      assert.equal(descriptor.args.indexOf(REVIEW_PLUGIN), descriptor.args.indexOf("--plugin-dir") + 1);
      // Each marked lane result carries the exact lease and proof its check verified,
      // for the spawning host's own final dispatch verification.
      for (const [lane, result, operand] of [
        ["native-hook-observer", descriptor.nativeHook, ["--settings", HOOK_SETTINGS]],
        ["native-review-hook", descriptor.nativeReview, ["--plugin-dir", REVIEW_PLUGIN]],
        ["native-mcp-config", descriptor.nativeMcp, [`--mcp-config=${MCP_CONFIG}`]],
      ] as const) {
        const held = (result as { windowsProtectedArtifact?: { lease: unknown; proof: unknown } } | undefined)?.windowsProtectedArtifact;
        assert.ok(held !== undefined && Object.isFrozen(held), `${lane}: the proved artifact is handed on, frozen`);
        assert.deepEqual(fixtureVerifier(held.proof, { lease: held.lease as never, lane, stateRoot: STATE_ROOT, operand }), { ok: true });
        assert.deepEqual((result as { args: readonly string[] }).args, operand);
      }

      // The exact initial record: fresh UUID, canonical workspace, exact slot, exact bootstraps.
      assert.equal(calls.routes.length, 1, "exactly one initial publication");
      const published = calls.routes[0]!;
      assert.equal(published.stateRoot, STATE_ROOT);
      assert.deepEqual(published.seed, SEED);
      assert.equal(published.storage.windowsPermissions, policy);
      assert.equal(typeof published.fence, "function", "the initial write hands the store its publication fence");
      assert.equal(published.arity, 5);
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
      assert.equal(calls.routes[1]!.fence, undefined, "a later republication carries no fence");
      assert.equal(calls.routes[1]!.arity, 4, "and keeps the exact four-argument store call");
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
      { name: "an observer reporting only the retired parent string", lanes: { unproved: "hook" }, pattern: /status hooks were not staged under the protected state root/u, cleanups: { hook: 1, review: 0, mcp: 0 }, routes: 0 },
      { name: "a review lane reporting only the retired parent string", lanes: { unproved: "review" }, pattern: /review lane was not staged under the protected state root/u, cleanups: { hook: 1, review: 1, mcp: 0 }, routes: 0 },
      { name: "an MCP relay reporting only the retired parent string", lanes: { unproved: "mcp" }, pattern: /MCP relay was not staged under the protected state root/u, cleanups: { hook: 1, review: 1, mcp: 1 }, routes: 0 },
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
            environment: new Map(), lease: countingLease(recorder, "hook"),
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
            lease: countingLease(recorder, "hook"),
          }) as unknown as NativeHookLaunchOutcome,
        }),
        pattern: /status hooks could not be marked/u, cleanups: { hook: 1, review: 0, mcp: 0 }, lanesRun: { review: 0, mcp: 0 },
      },
      {
        name: "an observer whose argv names another route's option",
        lanes: (recorder) => ({
          hook: async (input) => ({
            observation: "prepared", backend: input.backend, route: "claude-settings-file", args: ["--plugin-dir", "x"],
            environment: {}, lease: countingLease(recorder, "hook"),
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
              environment: {}, lease: countingLease(recorder, "review"),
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
            environment: null, lease: countingLease(recorder, "hook"),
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
              environment: {}, lease: countingLease(recorder, "hook"),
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
        // A proved observer's unrelated wrapper cleanup must not run at all.
        name: "a proved observer whose wrapper cleanup would throw, beside a declined relay",
        lanes: (recorder) => ({
          mcp: "unavailable",
          // A fully proved observer, so the attempt reaches the relay before refusing.
          hook: async (input) => ({
            ...fixtureHookOutcome(recorder, input) as object,
            lease: { root: HOOK_ROOT, cleanup: () => { recorder.cleanups.hook += 10; throw new Error("untrusted cleanup must not run"); } },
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
      assert.deepEqual(recorder.mcp, [MARKED_LANE_INPUT], `${answer}: the relay was handed the locator`);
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

test("a marked refusal releases proved leases without invoking the captured preparation cleanup", async () => {
  await launcherFixture(async (bin, workspace) => {
    let observerCleanupCalls = 0;
    // A declined relay: the observer's cleanup can no longer be re-read.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const marked = markedPreparations(recorder, { mcp: "unavailable" });
      const launcher = markedLauncher(recorder, store, {
        ...marked,
        nativeHookPreparation: async (input) => ({
          ...(await marked.nativeHookPreparation!(input) as object),
          lease: rereadRefusingLease(() => { observerCleanupCalls += 1; }, HOOK_ROOT),
        }) as unknown as NativeHookLaunchOutcome,
      });
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /MCP relay could not be marked/u);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 0 }, "the registry released both proved leases once");
      assert.equal(observerCleanupCalls, 0, "the captured observer wrapper never runs after proof admission");
      assert.equal(calls.aborts.length, 1);
      assert.equal(calls.routes.length, 0);
    }
    // A refused publication: the relay's cleanup can no longer be re-read.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore({ route: "refused" });
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, { mcp: "rereading-cleanup" }));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /initial route could not be published/u);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "each proved lease released once");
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
      assert.deepEqual(descriptor.args.slice(descriptor.args.indexOf("--settings"), descriptor.args.indexOf("--settings") + 2), ["--settings", HOOK_SETTINGS]);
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

test("a successful marked descriptor hands off cleanup by authenticated proof, with no preparation method re-read", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const marked = markedPreparations(recorder, { mcp: "rereading-cleanup" });
    const launcher = markedLauncher(recorder, store, {
      ...marked,
      nativeHookPreparation: async (input) => ({
        ...(await marked.nativeHookPreparation!(input) as object),
        lease: rereadRefusingLease(() => { recorder.cleanups.hook += 1; }, HOOK_ROOT),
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
      "the caller releases each proved lease once, without re-reading a consumed accessor");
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

test("the shipped hook, review, and MCP preparations are handed the explicit protected root and decline an unprovable one with no fallback staging", async () => {
  // STATE_ROOT is synthetic: no lease can be opened under it on any host (off
  // Windows the protected request is refused outright), so each REAL lane
  // declines before any temporary-directory write, and the attempt is aborted.
  await launcherFixture(async (bin, workspace) => {
    const mcpModule = await import("../src/session-host/native-mcp-launch-prep");
    const cases: { name: string; lanes: (recorder: Recorder) => Promise<Preparations>; pattern: RegExp; staged: Partial<Record<"hook" | "review" | "mcp", number>> }[] = [
      {
        name: "the real observer",
        lanes: async (recorder) => ({ nativeHookPreparation: (await realPreparations(recorder)).nativeHookPreparation }),
        pattern: /status hooks could not be marked/u, staged: { hook: 1 },
      },
      {
        name: "the real review lane beside a fixture observer",
        lanes: async (recorder) => ({ nativeReviewPreparation: (await realPreparations(recorder)).nativeReviewPreparation }),
        pattern: /review lane could not be marked/u, staged: { hook: 1, review: 1 },
      },
      {
        name: "the real MCP relay beside fixture hook and review lanes",
        lanes: async (recorder) => ({
          nativeMcpPreparation: async (input) => {
            recorder.mcp.push(laneInput(input, input.artifactParent));
            return mcpModule.prepareNativeMcpLaunch(input);
          },
        }),
        pattern: /MCP relay could not be marked/u, staged: { hook: 1, review: 1, mcp: 1 },
      },
    ];
    for (const { name, lanes, pattern, staged } of cases) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const launcher = markedLauncher(recorder, store, await lanes(recorder));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), pattern, name);
      const handed = { hook: recorder.hook.length, review: recorder.review.length, mcp: recorder.mcp.length };
      assert.deepEqual(handed, { hook: 0, review: 0, mcp: 0, ...staged }, `${name}: lanes prepared`);
      for (const lane of [recorder.hook, recorder.review, recorder.mcp]) {
        for (const entry of lane) assert.deepEqual(entry, MARKED_LANE_INPUT, `${name}: the explicit protected root, never an artifact parent`);
      }
      assert.deepEqual(recorder.roots, [], `${name}: no prepared outcome carried a fallback temporary root (declined-lane temp writes are covered by the preparations' own suites)`);
      assert.equal(calls.aborts.length, 1, `${name}: the seed is aborted`);
      assert.equal(calls.routes.length, 0, `${name}: no route`);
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
    // Executable on POSIX hosts too, so discovery admits the explicit command portably.
    await chmod(join(bin, "node.exe"), 0o755);
    await writeFile(join(bin, "wrapper.js"), "// never invoked\n");
    const wrapperConfig = normalizeConfig({
      enabled: true,
      externalAgents: { cw: { adapter: "claude-cli", command: join(bin, "node.exe"), args: [join(bin, "wrapper.js")], review: {} } },
    });
    for (const [config, request, label] of [
      [wrapperConfig, markedRequest(bin, workspace, { targetId: "external:cw" }), "a configured wrapper target"],
      [CONFIG, markedRequest(bin, workspace, { env: { ...LAUNCH_ENV(bin), PATHEXT: ".CMD" } }), "a cmd shim"],
    ] as const) {
      if (label === "a cmd shim") {
        await writeFile(join(bin, "claude.cmd"), "@echo never invoked\r\n");
        await chmod(join(bin, "claude.cmd"), 0o755);
      }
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
        protectedRoots: [...recorder.hook, ...recorder.review, ...recorder.mcp].map((entry) => entry.protectedRoot),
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
    assert.deepEqual(baseline.shape.protectedRoots, [undefined, undefined, undefined], "no unmarked lane is handed a protected root");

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

/** A fixture proof the fixture verifier would accept for a DIFFERENT expectation. */
const OTHER_ROOT = String.raw`C:\Users\dev\AppData\Local\pi-review-gate\other-host`;

test("a forged, swapped, rebound, released, or accessor-borne lane proof never grants staging, on any lane", async () => {
  await launcherFixture(async (bin, workspace) => {
    type Lane = "hook" | "review" | "mcp";
    const laneRefusal: Record<Lane, RegExp> = {
      hook: /status hooks were not staged under the protected state root/u,
      review: /review lane was not staged under the protected state root/u,
      mcp: /MCP relay was not staged under the protected state root/u,
    };
    const laneCleanups: Record<Lane, { hook: number; review: number; mcp: number }> = {
      hook: { hook: 1, review: 0, mcp: 0 },
      review: { hook: 1, review: 1, mcp: 0 },
      mcp: { hook: 1, review: 1, mcp: 1 },
    };
    const hookOperand = ["--settings", HOOK_SETTINGS];
    const reviewOperand = ["--plugin-dir", REVIEW_PLUGIN];
    const mcpOperand = [`--mcp-config=${MCP_CONFIG}`];
    let accessorReads = 0;
    const counted = <T>(value: T): T => { accessorReads += 1; return value; };
    const cases: { name: string; lane: Lane; shape: FixtureLaneShape }[] = [
      { name: "forged lease and proof objects", lane: "hook", shape: { artifact: () => ({ lease: {}, proof: {} }) } },
      { name: "a proof with no lease", lane: "hook", shape: { artifact: (issued) => ({ proof: issued.artifact.proof }) } },
      { name: "a string proof", lane: "review", shape: { artifact: (issued) => ({ lease: issued.artifact.lease, proof: "proof" }) } },
      {
        name: "a genuine proof beside another lease object (swapped lease)", lane: "hook",
        shape: { artifact: (issued) => ({ lease: fixtureArtifact("native-hook-observer", hookOperand).artifact.lease, proof: issued.artifact.proof }) },
      },
      { name: "another lane's proof (swapped lane)", lane: "hook", shape: { artifact: () => fixtureArtifact("native-review-hook", hookOperand).artifact } },
      { name: "the observer's proof on the review lane", lane: "review", shape: { artifact: () => fixtureArtifact("native-hook-observer", reviewOperand).artifact } },
      { name: "the review proof on the relay", lane: "mcp", shape: { artifact: () => fixtureArtifact("native-review-hook", mcpOperand).artifact } },
      { name: "a proof rebound to another state root", lane: "mcp", shape: { artifact: () => fixtureArtifact("native-mcp-config", mcpOperand, OTHER_ROOT).artifact } },
      { name: "a proof rebound to another root on the observer", lane: "hook", shape: { artifact: () => fixtureArtifact("native-hook-observer", hookOperand, OTHER_ROOT).artifact } },
      {
        name: "a proof for another artifact than the argv names", lane: "review",
        shape: { artifact: () => fixtureArtifact("native-review-hook", ["--plugin-dir", win32.join(REVIEW_ROOT, "another-plugin")]).artifact },
      },
      { name: "a released (revoked) proof; genuine expiry is covered by the genuine chain", lane: "hook", shape: { artifact: (issued) => { issued.release(); return issued.artifact; } } },
      { name: "a released relay proof", lane: "mcp", shape: { artifact: (issued) => { issued.release(); return issued.artifact; } } },
      { name: "a captured cleanup root that is another lease", lane: "hook", shape: { root: REVIEW_ROOT } },
      { name: "a null captured cleanup root", lane: "review", shape: { root: null } },
      { name: "a captured relay root that is the state root itself", lane: "mcp", shape: { root: STATE_ROOT } },
      { name: "a proxy around the genuine artifact", lane: "hook", shape: { artifact: (issued) => new Proxy(issued.artifact, {}) } },
      { name: "an artifact inheriting the genuine fields", lane: "review", shape: { artifact: (issued) => Object.create(issued.artifact) as object } },
      {
        name: "an accessor-borne proof", lane: "mcp",
        shape: {
          artifact: (issued) => Object.defineProperty({ lease: issued.artifact.lease }, "proof", {
            enumerable: true, get: () => counted(issued.artifact.proof),
          }),
        },
      },
    ];
    for (const { name, lane, shape } of cases) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, { shapes: { [lane]: shape } }));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), laneRefusal[lane], name);
      assert.equal(calls.aborts.length, 1, `${name}: exactly one store-owned abort`);
      assert.deepEqual(calls.aborts[0]!.seed, SEED, `${name}: of exactly the saved seed`);
      assert.equal(calls.routes.length, 0, `${name}: no route publication and no fallback`);
      assert.deepEqual(recorder.cleanups, laneCleanups[lane], `${name}: every acquired lease released exactly once`);
    }
    // An accessor in place of the whole artifact is never invoked either.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, {
        hook: async (input) => {
          const outcome = fixtureHookOutcome(recorder, input, { artifact: () => "absent" });
          const genuine = fixtureArtifact("native-hook-observer", hookOperand, STATE_ROOT);
          return Object.defineProperty(outcome, "windowsProtectedArtifact", { enumerable: true, get: () => counted(genuine.artifact) });
        },
      }));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), laneRefusal.hook, "an accessor-borne artifact");
      assert.equal(calls.aborts.length, 1);
      assert.equal(calls.routes.length, 0);
    }
    assert.equal(accessorReads, 0, "no proof accessor was ever invoked");
  });
});

test("with fixture verification off the production verifier decides: retired strings, forged objects, and fixture proofs all refuse", async (t) => {
  await launcherFixture(async (bin, workspace) => {
    fixtureVerification.enabled = false;
    const verify = t.mock.method(leaseModule, "verifyWindowsLaunchArtifactProof");
    try {
      const cases: { name: string; lanes: Parameters<typeof markedPreparations>[1] }[] = [
        { name: "fixture proofs", lanes: {} },
        { name: "the retired parent string", lanes: { unproved: "hook" } },
        { name: "forged objects", lanes: { shapes: { hook: { artifact: () => Object.freeze({ lease: Object.freeze({}), proof: Object.freeze({}) }) } } } },
      ];
      for (const { name, lanes } of cases) {
        verify.mock.resetCalls();
        const recorder = newRecorder();
        const { store, calls } = recordingStore();
        const launcher = markedLauncher(recorder, store, markedPreparations(recorder, lanes));
        await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /status hooks were not staged under the protected state root/u, name);
        assert.equal(calls.aborts.length, 1, `${name}: aborted`);
        assert.equal(calls.routes.length, 0, `${name}: no route`);
        assert.deepEqual(recorder.cleanups, { hook: 1, review: 0, mcp: 0 }, `${name}: the observer lease is released`);
        if (name === "the retired parent string") {
          assert.equal(verify.mock.callCount(), 0, `${name}: nothing to verify`);
        } else {
          // The lease module's own verifier ran, for exactly this lane, root, and argv.
          assert.equal(verify.mock.callCount(), 1, `${name}: the production verifier ran once`);
          const [, expected] = verify.mock.calls[0]!.arguments;
          assert.equal(expected.lane, "native-hook-observer");
          assert.equal(expected.stateRoot, STATE_ROOT);
          assert.deepEqual(expected.operand, ["--settings", HOOK_SETTINGS]);
          assert.ok(Object.isFrozen(expected) && Object.isFrozen(expected.operand), `${name}: a frozen expectation`);
          assert.deepEqual(verify.mock.calls[0]!.result, { ok: false, reason: "unrecognized-proof" });
        }
      }
    } finally {
      verify.mock.restore();
      fixtureVerification.enabled = true;
    }
  });
  // There is no verifier option to substitute: an unknown option key changes nothing.
  assert.equal(Object.hasOwn(createNativeCliLauncher(CONFIG, { platform: "win32" }), "windowsLaunchArtifactProofVerifier"), false);
});

test("every lane proof is re-verified at the publication and descriptor boundaries: a later release fails closed", async (t) => {
  await launcherFixture(async (bin, workspace) => {
    // Released after its lane check, while a later lane prepares: refused before publication.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      let hookIssued: FixtureArtifact | undefined;
      const marked = markedPreparations(recorder, { shapes: { hook: { artifact: (issued) => { hookIssued = issued; return issued.artifact; } } } });
      const launcher = markedLauncher(recorder, store, {
        ...marked,
        nativeMcpPreparation: async (input) => { hookIssued!.release(); return marked.nativeMcpPreparation!(input); },
      });
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)),
        /protected lane artifact no longer proves before the route was published/u);
      assert.equal(calls.routes.length, 0, "a lease that stopped proving never receives a route");
      assert.equal(calls.aborts.length, 1);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 });
    }
    // Released while the route is being published: refused before return, and the
    // abort releases the seed with the route just bound to it.
    for (const lane of ["review", "mcp"] as const) {
      const recorder = newRecorder();
      let issued: FixtureArtifact | undefined;
      const { store, calls } = recordingStore({ duringWrite: async () => { issued?.release(); } });
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, {
        shapes: { [lane]: { artifact: (own: FixtureArtifact) => { issued = own; return own.artifact; } } },
      }));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)),
        /protected lane artifact no longer proves before the descriptor was returned/u, lane);
      assert.equal(calls.routes.length, 1, `${lane}: the route was published`);
      assert.equal(calls.aborts.length, 1, `${lane}: then aborted with its seed`);
      assert.deepEqual(calls.aborts[0]!.seed, SEED);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, `${lane}: every lease released once`);
    }
    // A verifier that throws, or answers anything but an own `ok: true`, proves nothing.
    for (const [name, verifier] of [
      ["a throwing verifier", (() => { throw new Error("synthetic verifier failure"); }) as ProofVerifier],
      ["a truthy non-true answer", (() => ({ ok: 1 })) as unknown as ProofVerifier],
      ["an inherited ok", (() => Object.create({ ok: true })) as unknown as ProofVerifier],
    ] as const) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const swapped = t.mock.method(leaseModule, "verifyWindowsLaunchArtifactProof", verifier);
      try {
        await assert.rejects(markedLauncher(recorder, store)("claude", markedRequest(bin, workspace)),
          /status hooks were not staged under the protected state root/u, name);
      } finally {
        swapped.mock.restore();
      }
      assert.equal(calls.aborts.length, 1, name);
      assert.equal(calls.routes.length, 0, name);
    }
  });
});

/**
 * Real Windows host only: the REAL hook, review, and MCP preparations against a
 * real protected state root (made by the production protected creator under a
 * disposable, exclusively created LOCALAPPDATA parent), checked by the
 * production verifier (no seam). The provider descriptor is synthetic and never
 * executed; the store, probe, and target trust stay recording seams. A real
 * lease deletes nothing on release, so teardown releases every lease first and
 * then removes exactly the owned parent, by its recorded identity.
 */
// The genuine Windows launch-artifact lease chain needs a real Windows host:
// each such case skips elsewhere through the inline guard the Windows coverage
// manifest contract recognizes, and is listed there as a required native case.

test("genuine chain: the real marked lanes' lease proofs compose one descriptor; swapped, released, or expired genuine proofs refuse", { skip: process.platform !== "win32" }, async (t) => {
  const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
    createPrivateStateDirectory: (target: string) => { outcome: string };
  };
  const hookModule = await import("../src/session-host/native-hook-launch-prep");
  const reviewModule = await import("../src/session-host/native-review-hook-launch-prep");
  const mcpModule = await import("../src/session-host/native-mcp-launch-prep");
  const localAppData = process.env.LOCALAPPDATA;
  if (typeof localAppData !== "string" || localAppData.length === 0) throw new Error("the genuine chain needs LOCALAPPDATA");
  const releases: Array<() => Promise<unknown>> = [];
  const tree = mkdtempSync(join(realpathSync.native(localAppData), "prg-ncl-"));
  const identity = lstatSync(tree, { bigint: true });
  assert.ok(!identity.isSymbolicLink() && identity.isDirectory());
  t.after(async () => {
    for (const release of releases) await release().catch(() => undefined);
    const current = lstatSync(tree, { bigint: true });
    assert.ok(!current.isSymbolicLink() && current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino);
    rmSync(tree, { recursive: true, force: false });
  });
  const stateRoot = join(tree, "state");
  assert.equal(creator.createPrivateStateDirectory(stateRoot).outcome, "created-protected");
  const entrypoints = { nodeExecutable: join(tree, "node.exe"), relayEntry: join(tree, "relay.js") };
  writeFileSync(entrypoints.nodeExecutable, "x");
  writeFileSync(entrypoints.relayEntry, "// never invoked\n");
  const seedPath = win32.join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${LAUNCH_ID}.seed.json`);

  /** The real preparations, with only the synthetic entrypoints injected, every lease registered for teardown. */
  const genuine = (tap: { hook?: (outcome: NativeHookLaunchOutcome) => void } = {}): Preparations => ({
    nativeHookPreparation: async (input) => {
      const outcome = await hookModule.prepareNativeHookLaunch({ ...input, entrypoints });
      if (outcome.observation === "prepared") releases.push(() => outcome.lease.cleanup());
      tap.hook?.(outcome);
      return outcome;
    },
    nativeReviewPreparation: async (input) => {
      const outcome = await reviewModule.prepareNativeReviewHookLaunch({ ...input, entrypoints });
      if (outcome.review === "prepared") releases.push(() => outcome.lease.cleanup());
      return outcome;
    },
    nativeMcpPreparation: async (input) => {
      const outcome = await mcpModule.prepareNativeMcpLaunch({ ...input, entrypoints });
      if (outcome.mcp === "prepared") releases.push(() => outcome.lease.cleanup());
      return outcome;
    },
  });
  const launcherOver = (preparations: Preparations, store: NativeCliWindowsClaudeAttachRouteStore) => createNativeCliLauncher(CONFIG, options({
    ...preparations,
    windowsClaudeVersionProbe: echoingProbe().probe,
    windowsClaudeAttachRoute: { windowsPermissions: inertPolicy() },
    windowsClaudeAttachRouteStore: store,
  }));
  const request = (bin: string, workspace: string): NativeCliLaunchRequest => markedRequest(bin, workspace, {
    claudeAttachRouting: { stateRoot, slotId: SLOT },
  });

  await launcherFixture(async (bin, workspace) => {
    // All three genuine proofs verify: one descriptor, composed from their operands.
    {
      const { store, calls } = recordingStore();
      const descriptor = await launcherOver(genuine(), store)("claude", request(bin, workspace));
      try {
        assert.equal(calls.routes.length, 1);
        assert.deepEqual(calls.aborts, []);
        const lanes = [
          ["native-hook-observer", descriptor.nativeHook],
          ["native-review-hook", descriptor.nativeReview],
          ["native-mcp-config", descriptor.nativeMcp],
        ] as const;
        const leaseNames = new Set<string>();
        for (const [lane, result] of lanes) {
          assert.ok(result !== undefined && "args" in result && result.windowsProtectedArtifact !== undefined, `${lane}: prepared and proved`);
          const held = result.windowsProtectedArtifact;
          assert.deepEqual(verifyWindowsLaunchArtifactProof(held.proof, { lease: held.lease, lane, stateRoot, operand: result.args }), { ok: true },
            `${lane}: the handed-on proof still verifies at return (the host re-verifies at spawn)`);
          assert.equal(result.lease.root, win32.join(stateRoot, held.lease.leaseName), `${lane}: the captured root is the lease directory`);
          leaseNames.add(held.lease.leaseName);
          for (const token of result.args) assert.equal(descriptor.args.filter((arg) => arg === token).length, 1, `${lane}: ${token}`);
        }
        assert.equal(leaseNames.size, 3, "three distinct leases");
        assert.deepEqual(readdirSync(stateRoot).sort(), [...leaseNames].sort(), "only the three leases exist under the state root");
        // The locator travels inside the staged artifacts; no token anywhere.
        const settings = descriptor.nativeHook?.observation === "prepared" ? descriptor.nativeHook.args : [];
        const mcp = descriptor.nativeMcp?.mcp === "prepared" ? descriptor.nativeMcp.args[0]! : "";
        for (const text of [readFileSync(settings[settings.length - 1]!, "utf8"), readFileSync(mcp.slice(mcp.indexOf("=") + 1), "utf8")]) {
          assert.ok(text.includes(JSON.stringify(seedPath).slice(1, -1)) && text.includes(NATIVE_CLAUDE_ATTACH_ROUTE_ARG));
          for (const token of TOKENS) assert.equal(text.includes(token), false);
        }
        assertNoCredentialAnywhere(descriptor);
      } finally {
        await releaseLeases(descriptor);
      }
      // Release is retention: each proof is revoked and nothing is deleted.
      const hook = descriptor.nativeHook?.observation === "prepared" ? descriptor.nativeHook : undefined;
      assert.ok(hook?.windowsProtectedArtifact !== undefined);
      assert.deepEqual(verifyWindowsLaunchArtifactProof(hook.windowsProtectedArtifact.proof, {
        lease: hook.windowsProtectedArtifact.lease, lane: "native-hook-observer", stateRoot, operand: hook.args,
      }), { ok: false, reason: "released" });
      assert.ok(existsSync(hook.args[hook.args.length - 1]!), "the released artifact is retained, not deleted");
    }
    // A genuine observer proof swapped onto the review lane refuses.
    {
      const { store, calls } = recordingStore();
      let observer: NativeHookLaunchOutcome | undefined;
      const real = genuine({ hook: (outcome) => { observer = outcome; } });
      const launcher = launcherOver({
        ...real,
        nativeReviewPreparation: async (input) => {
          const outcome = await real.nativeReviewPreparation!(input);
          const swapped = observer?.observation === "prepared" ? observer.windowsProtectedArtifact : undefined;
          return { ...outcome, windowsProtectedArtifact: swapped } as NativeReviewHookLaunchOutcome;
        },
      }, store);
      await assert.rejects(launcher("claude", request(bin, workspace)), /review lane was not staged under the protected state root/u);
      assert.equal(calls.aborts.length, 1);
      assert.equal(calls.routes.length, 0);
    }
    // A genuine proof released by a later step refuses before publication.
    {
      const { store, calls } = recordingStore();
      let observer: NativeHookLaunchOutcome | undefined;
      const real = genuine({ hook: (outcome) => { observer = outcome; } });
      const launcher = launcherOver({
        ...real,
        nativeMcpPreparation: async (input) => {
          if (observer?.observation === "prepared") observer.windowsProtectedArtifact?.lease.release();
          return real.nativeMcpPreparation!(input);
        },
      }, store);
      await assert.rejects(launcher("claude", request(bin, workspace)), /no longer proves before the route was published/u);
      assert.equal(calls.routes.length, 0);
      assert.equal(calls.aborts.length, 1);
    }
    // A genuine proof whose lease expires during publication refuses before return.
    {
      const realNow = performance.now.bind(performance);
      let offset = 0;
      const now = t.mock.method(performance, "now", () => realNow() + offset);
      try {
        const { store, calls } = recordingStore({ duringWrite: async () => { offset = 31 * 60_000; } });
        await assert.rejects(launcherOver(genuine(), store)("claude", request(bin, workspace)),
          /no longer proves before the descriptor was returned/u);
        assert.equal(calls.routes.length, 1);
        assert.equal(calls.aborts.length, 1);
      } finally {
        now.mock.restore();
      }
    }
  });
});

test("the image fence is the last guard at both boundaries: a replacement during a proof pass is never published or returned", async (t) => {
  await launcherFixture(async (bin, workspace) => {
    const file = join(bin, "claude.exe");
    // Verifications in order: three lane checks (1-3), the pre-publication pass
    // (4-6), and the pre-return pass (7-9). The image is replaced inside the first
    // verification of a boundary pass, after every earlier image check ran.
    for (const [label, trigger, pattern, routes] of [
      ["the pre-publication proof pass", 4, /verified Claude image changed before the route was published/u, 0],
      ["the pre-return proof pass", 7, /verified Claude image changed before the descriptor was returned/u, 1],
    ] as const) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const through = leaseModule.verifyWindowsLaunchArtifactProof;
      let count = 0;
      const counting = t.mock.method(leaseModule, "verifyWindowsLaunchArtifactProof", ((proof, expected) => {
        count += 1;
        if (count === trigger) appendFileSync(file, `replaced during ${label}\n`);
        return through(proof, expected);
      }) as ProofVerifier);
      try {
        await assert.rejects(markedLauncher(recorder, store)("claude", markedRequest(bin, workspace)), pattern, label);
      } finally {
        counting.mock.restore();
      }
      assert.equal(count, trigger + 2, `${label}: the whole proof pass ran, and the image fence after it`);
      assert.equal(calls.routes.length, routes, `${label}: route publications`);
      assert.equal(calls.aborts.length, 1, `${label}: the seed (and any route bound to it) is aborted`);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, `${label}: every lease released once`);
    }
  });
});

test("a proof revoked in a queued MCP callback cannot authorize the first route write", async (t) => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const preparations = markedPreparations(recorder, { shapes: { hook: {
      artifact: (issued) => { hookIssued = issued; return issued.artifact; },
    } } });
    let hookIssued: FixtureArtifact | undefined;
    let revocationQueued = false;
    let revoked = false;
    const through = leaseModule.verifyWindowsLaunchArtifactProof;
    const verifying = t.mock.method(leaseModule, "verifyWindowsLaunchArtifactProof", ((proof, expected) => {
      const result = through(proof, expected);
      if (expected.lane === "native-mcp-config" && result.ok && !revocationQueued) {
        revocationQueued = true;
        queueMicrotask(() => { hookIssued!.release(); revoked = true; });
      }
      return result;
    }) as ProofVerifier);
    try {
      await assert.rejects(markedLauncher(recorder, store, preparations)("claude", markedRequest(bin, workspace)),
        /no longer proves before the route was published/u);
    } finally {
      verifying.mock.restore();
    }
    assert.equal(revoked, true, "the queued revocation ran before the store call");
    assert.equal(calls.routes.length, 0);
    assert.equal(calls.aborts.length, 1);
    assert.deepEqual(calls.aborts[0]!.seed, SEED);
  });
});

test("the initial write's store-side fence answers current state: a revocation or image change inside the store call refuses", async (t) => {
  await launcherFixture(async (bin, workspace) => {
    const file = join(bin, "claude.exe");
    const through = leaseModule.verifyWindowsLaunchArtifactProof;
    // An allowing evaluation inside the store runs the whole proof pass, then the
    // image: lane checks (1-3), the pre-call pass (4-6), the store's own
    // evaluation (7-9), and the pre-return pass (10-12).
    {
      const recorder = newRecorder();
      let count = 0;
      let inside: { before: number; verdict: boolean; after: number } | undefined;
      let claims: unknown[] | undefined;
      const { store, calls } = recordingStore({
        duringWrite: async (fence, { stateRoot, seed, input }) => {
          // The launcher registered exactly this fence for exactly this write; the
          // store-side claim answers it once, and nothing else, without invoking it.
          const before0 = count;
          const claim = launcherModule.claimInitialWindowsRouteFence;
          claims = [
            claim(() => true, stateRoot, seed, input),
            claim(fence, `${stateRoot}`.concat("x"), seed, input),
            claim(fence, stateRoot, { ...seed }, input),
            claim(fence, stateRoot, seed, structuredClone(input)),
            claim(fence, stateRoot, seed, input),
            claim(fence, stateRoot, seed, input),
          ];
          assert.equal(count, before0, "claiming invokes no fence");
          const before = count;
          const verdict = fence!();
          inside = { before, verdict, after: count };
        },
      });
      const counting = t.mock.method(leaseModule, "verifyWindowsLaunchArtifactProof", ((proof, expected) => {
        count += 1;
        return through(proof, expected);
      }) as ProofVerifier);
      let descriptor: NativeCliLaunchDescriptor;
      try {
        descriptor = await markedLauncher(recorder, store)("claude", markedRequest(bin, workspace));
      } finally {
        counting.mock.restore();
      }
      try {
        assert.deepEqual(inside, { before: 6, verdict: true, after: 9 }, "the store-side evaluation verified every lane again");
        assert.equal(claims?.length, 6);
        assert.deepEqual(claims!.slice(0, 4), [undefined, undefined, undefined, undefined],
          "an unregistered callable, or another state root, seed, or input object, is never claimed");
        assert.equal(claims![4], calls.routes[0]!.fence, "the exact registration is claimed");
        assert.equal(claims![5], undefined, "a registration is claimed at most once");
        assert.equal(count, 12);
        assert.deepEqual(calls.aborts, []);
      } finally {
        await releaseLeases(descriptor);
      }
    }
    // A lane revoked inside the store call, after the pre-call check passed: the
    // fence refuses (stickily), and the attempt is refused even though this seam
    // ignores the verdict and answers "published".
    for (const lane of ["hook", "review", "mcp"] as const) {
      const recorder = newRecorder();
      let issued: FixtureArtifact | undefined;
      const verdicts: boolean[] = [];
      const { store, calls } = recordingStore({
        duringWrite: async (fence) => {
          issued!.release();
          verdicts.push(fence!(), fence!());
        },
      });
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, {
        shapes: { [lane]: { artifact: (own: FixtureArtifact) => { issued = own; return own.artifact; } } },
      }));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)),
        /protected lane artifact no longer proves before the route was published/u, lane);
      assert.deepEqual(verdicts, [false, false], `${lane}: refused, and the refusal is sticky`);
      assert.equal(calls.routes.length, 1, lane);
      assert.equal(calls.aborts.length, 1, `${lane}: one store-owned abort`);
      assert.deepEqual(calls.aborts[0]!.seed, SEED);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, `${lane}: every lease released once`);
    }
    // An image replaced during the store-side proof pass is refused only after
    // that whole pass: the image fence stays LAST.
    {
      const recorder = newRecorder();
      let count = 0;
      let trigger = -1;
      let observed: { verdict: boolean; after: number } | undefined;
      const { store, calls } = recordingStore({
        duringWrite: async (fence) => {
          trigger = count + 1;
          const verdict = fence!();
          observed = { verdict, after: count };
        },
      });
      const counting = t.mock.method(leaseModule, "verifyWindowsLaunchArtifactProof", ((proof, expected) => {
        count += 1;
        if (count === trigger) appendFileSync(file, "replaced during the store-side proof pass\n");
        return through(proof, expected);
      }) as ProofVerifier);
      try {
        await assert.rejects(markedLauncher(recorder, store)("claude", markedRequest(bin, workspace)),
          /verified Claude image changed before the route was published/u);
      } finally {
        counting.mock.restore();
      }
      assert.deepEqual(observed, { verdict: false, after: trigger + 2 }, "the whole proof pass ran before the image fence refused");
      assert.equal(calls.aborts.length, 1);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 });
    }
  });
});

/**
 * Real Windows host only: the genuine marked lanes and the REAL attach-route
 * store's serialized write (its Windows backend under the unmodified
 * production permission policy), through a seam that mirrors the production
 * store but adds the store's existing test hooks. The store has no owned abort
 * yet, so `abortLaunch` is a recording stand-in that deletes nothing (and
 * answers `"retained"`): a refused attempt's seed therefore stays, which also
 * proves nothing here deletes it. Teardown is the genuine chain's.
 */
const GENUINE_SERIALIZED_STORE_PROOF_REFUSAL = /no longer proves before the route was published/u;
const GENUINE_SERIALIZED_STORE_IMAGE_REFUSAL = /verified Claude image changed before the route was published/u;

/**
 * One genuine serialized-store chain: its own protected fixture tree directly
 * under LOCALAPPDATA (removed in `t.after`), genuine lanes, the real store,
 * and the closed-trace recorders every subcase reports through. Each subcase
 * is its own declared test (selectable alone by its exact title) over a fresh
 * chain, so no subcase depends on what an earlier one retained.
 *
 * Closed trace of one refused attempt (compared as a whole, so a divergence
 * reports every phase at once): the test hooks reached (and each revocation
 * completed), every store-side fence verdict with its lane-verification count,
 * how many launcher registrations the store claimed, the store's own resolved
 * write result, every permission-policy refusal (the pass-through recorder
 * still runs the production policy for every verdict), and the launcher's
 * refusal reduced to the expected pattern or else its full fixed text. The
 * ancestor-stamp changes across the attempt (drive root down to the store
 * directory) are reported as a diagnostic: they explain an identity refusal
 * but are not themselves asserted, since lane staging legitimately moves the
 * state root's stamp. The same stamps are also sampled immediately before and
 * after each claimed fence evaluation (one sample per evaluation, by fixed role
 * names only) and reported after settlement, never asserted: a changed role
 * means only that the two observations differed (an ancestor change around
 * the call, or a transient observation failure), not that an ancestor
 * necessarily changed during the proof pass itself; a quiet window is
 * inconclusive (the change, if any, raced before the window or was not
 * observable), and no sample stands in for any production decision.
 */
async function genuineSerializedStoreChain(t: TestContext) {
  const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
    createPrivateStateDirectory: (target: string) => { outcome: string };
  };
  const hookModule = await import("../src/session-host/native-hook-launch-prep");
  const reviewModule = await import("../src/session-host/native-review-hook-launch-prep");
  const mcpModule = await import("../src/session-host/native-mcp-launch-prep");
  const localAppData = process.env.LOCALAPPDATA;
  if (typeof localAppData !== "string" || localAppData.length === 0) throw new Error("the genuine chain needs LOCALAPPDATA");
  const localAppDataRoot = realpathSync.native(localAppData);
  const releases: Array<() => Promise<unknown>> = [];
  const tree = mkdtempSync(join(localAppDataRoot, "prg-ncl-"));
  const identity = lstatSync(tree, { bigint: true });
  assert.ok(!identity.isSymbolicLink() && identity.isDirectory());
  t.after(async () => {
    for (const release of releases) await release().catch(() => undefined);
    const current = lstatSync(tree, { bigint: true });
    assert.ok(!current.isSymbolicLink() && current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino);
    rmSync(tree, { recursive: true, force: false });
  });
  const stateRoot = join(tree, "state");
  assert.equal(creator.createPrivateStateDirectory(stateRoot).outcome, "created-protected");
  const entrypoints = { nodeExecutable: join(tree, "node.exe"), relayEntry: join(tree, "relay.js") };
  writeFileSync(entrypoints.nodeExecutable, "x");
  writeFileSync(entrypoints.relayEntry, "// never invoked\n");
  const policy = createPeerStatePermissionPolicy({ platform: "win32" });
  const storeDirectory = join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);

  /** The genuine lanes' handed-back proofs, captured so a scenario can revoke one and check them all afterwards. */
  type Proved = { lane: WindowsLaunchArtifactLane; held: { lease: { release(): unknown }; proof: object }; args: readonly string[] };
  const genuine = (proved: Proved[]): Preparations => {
    const capture = (lane: WindowsLaunchArtifactLane, outcome: unknown): void => {
      const value = outcome as { windowsProtectedArtifact?: Proved["held"]; args?: readonly string[] };
      if (value.windowsProtectedArtifact !== undefined && value.args !== undefined) {
        proved.push({ lane, held: value.windowsProtectedArtifact, args: [...value.args] });
      }
    };
    return {
      nativeHookPreparation: async (input) => {
        const outcome = await hookModule.prepareNativeHookLaunch({ ...input, entrypoints });
        if (outcome.observation === "prepared") releases.push(() => outcome.lease.cleanup());
        capture("native-hook-observer", outcome);
        return outcome;
      },
      nativeReviewPreparation: async (input) => {
        const outcome = await reviewModule.prepareNativeReviewHookLaunch({ ...input, entrypoints });
        if (outcome.review === "prepared") releases.push(() => outcome.lease.cleanup());
        capture("native-review-hook", outcome);
        return outcome;
      },
      nativeMcpPreparation: async (input) => {
        const outcome = await mcpModule.prepareNativeMcpLaunch({ ...input, entrypoints });
        if (outcome.mcp === "prepared") releases.push(() => outcome.lease.cleanup());
        capture("native-mcp-config", outcome);
        return outcome;
      },
    };
  };
  /**
   * The production store's exact calls (ordinary write, or the fenced write when
   * a fence is handed over), plus the store's own test hooks. With `holdQueue`,
   * an earlier ordinary write for the same route first occupies the per-route
   * queue (and then fails before staging, publishing nothing); `holdQueue` runs
   * after the fenced write is enqueued behind it and before its queue turn.
   * The handed fence is forwarded unchanged: the store claims the launcher's own
   * registration of it (observation, if any, is done by {@link verificationProbe}).
   * Every fenced write's own resolved result (or that it threw) is recorded,
   * and the store's own label of the step that stopped any write.
   */
  const realStore = (hooks: NativeClaudeAttachPublicationHooks, seams: { holdQueue?: () => void } = {}) => {
    const { holdQueue } = seams;
    const calls = {
      seeds: [] as NativeClaudeAttachSeed[], fenced: 0, aborts: [] as NativeClaudeAttachSeed[], results: [] as unknown[],
      steps: [] as NativeClaudeAttachPublicationStep[],
    };
    // The store's own diagnostic: the fixed label of the step that stopped a
    // write, reported only after that write's outcome and cleanup are settled.
    const traced: NativeClaudeAttachPublicationHooks = { ...hooks, onRefused: (step) => { calls.steps.push(step); } };
    const fencedWrite = async (root: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput,
      options: NativeClaudeAttachStorageOptions, fence: NativeClaudeAttachPublicationFence): Promise<NativeClaudeAttachRouteWriteResult> => {
      if (holdQueue === undefined) return writeNativeClaudeAttachRouteWithPublicationFence(root, seed, input, fence, traced, options);
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const holder = writeNativeClaudeAttachRoute(root, seed, input, {
        beforeStaging: async () => {
          await gate;
          throw new Error("synthetic queue holder refusal");
        },
      }, options);
      const queued = writeNativeClaudeAttachRouteWithPublicationFence(root, seed, input, fence, traced, options);
      holdQueue();
      open();
      assert.deepEqual(await holder, { status: "failed", reason: "publication-failed" }, "the queue holder published nothing");
      return queued;
    };
    const store: NativeCliWindowsClaudeAttachRouteStore = {
      seedPath: (root, launchId) => nativeClaudeAttachSeedPath(root, launchId),
      createSeed: async (root, options) => {
        const created = await createNativeClaudeAttachSeed(root, {}, options);
        if (created.status === "created") calls.seeds.push(created.seed);
        return created;
      },
      writeRoute: async (root, seed, input, options, handed) => {
        if (handed === undefined) return writeNativeClaudeAttachRoute(root, seed, input, traced, options);
        calls.fenced += 1;
        // Exactly the production adapter: the launcher's registered fence, forwarded as handed.
        try {
          const result = await fencedWrite(root, seed, input, options, handed);
          calls.results.push(result);
          return result;
        } catch (error) {
          calls.results.push({ threw: true });
          throw error;
        }
      },
      abortLaunch: async (_root, seed) => {
        calls.aborts.push(seed);
        return "retained";
      },
    };
    return { store, calls };
  };
  /**
   * A pass-through of the unmodified production policy (every verdict is still
   * the production helper's) that records each refusal it raises, labeled by
   * the store role of the path, never the path itself.
   */
  const tracedPolicy = (base: PeerStatePermissionPolicy = policy) => {
    const refusals: string[] = [];
    const label = (path: string): string => {
      if (path === stateRoot) return "state-root";
      if (path === storeDirectory) return "store-directory";
      if (win32.dirname(path) === storeDirectory) return /\.tmp\./u.test(win32.basename(path)) ? "store-staging" : "store-entry";
      if (path === tree) return "fixture-tree";
      if (path === localAppDataRoot) return "LOCALAPPDATA";
      // A higher ancestor by its depth below the drive root (the drive root is 0),
      // the same role names the ancestor-stamp diagnostic uses.
      if (stateRoot.toLowerCase().startsWith(`${path.toLowerCase().replace(/\\$/u, "")}\\`)) {
        return `ancestor-${path.split("\\").filter((part) => part.length > 0).length - 1}`;
      }
      return "other";
    };
    const traced = (method: string, check: (path: string) => void) => (path: string): void => {
      try {
        check(path);
      } catch (error) {
        refusals.push(`${method}:${label(path)}`);
        throw error;
      }
    };
    const wrapped = {
      assertOwnerControlledDirectory: traced("assertOwnerControlledDirectory", (path) => base.assertOwnerControlledDirectory(path)),
      ...(base.assertReplacementProtectedAncestor === undefined ? {} : {
        assertReplacementProtectedAncestor: traced("assertReplacementProtectedAncestor",
          (path: string) => base.assertReplacementProtectedAncestor!(path)),
      }),
      ...(base.assertProtectedExecutable === undefined ? {} : {
        assertProtectedExecutable: traced("assertProtectedExecutable", (path: string) => base.assertProtectedExecutable!(path)),
      }),
      assertPrivateDirectory: traced("assertPrivateDirectory", (path) => base.assertPrivateDirectory(path)),
      assertPrivateFile: traced("assertPrivateFile", (path) => base.assertPrivateFile(path)),
      protectCreatedDirectory: traced("protectCreatedDirectory", (path) => base.protectCreatedDirectory(path)),
      protectCreatedFile: traced("protectCreatedFile", (path) => base.protectCreatedFile(path)),
    } as PeerStatePermissionPolicy;
    return { policy: wrapped, refusals };
  };
  /** Every component from the drive root down to the store directory, by role, with its volume, index, and change time. */
  const ancestorStamps = (): Map<string, string> => {
    const components: string[] = [];
    for (let current = storeDirectory; ; current = win32.dirname(current)) {
      components.unshift(current);
      if (win32.dirname(current) === current) break;
    }
    const stamps = new Map<string, string>();
    components.forEach((component, index) => {
      const role = component === storeDirectory ? "store-directory" : component === stateRoot ? "state-root"
        : component === tree ? "fixture-tree" : component === localAppDataRoot ? "LOCALAPPDATA" : `ancestor-${index}`;
      try {
        const stats = lstatSync(component, { bigint: true });
        stamps.set(role, `${stats.dev}:${stats.ino}:${stats.ctimeNs}`);
      } catch {
        stamps.set(role, "missing");
      }
    });
    return stamps;
  };
  const changedRoles = (from: Map<string, string>, to: Map<string, string>): string[] =>
    [...to].filter(([role, stamp]) => from.get(role) !== stamp).map(([role]) => role);
  /** One claimed fence evaluation's window: its index, its verdict, and the fixed roles whose stamp changed inside it. */
  type InWindowSample = { evaluation: number; fence: "allowed" | "refused"; changed: string[]; quiet: boolean };
  const launcherOver = (preparations: Preparations, store: NativeCliWindowsClaudeAttachRouteStore,
    windowsPermissions: PeerStatePermissionPolicy = policy) => createNativeCliLauncher(CONFIG, options({
    ...preparations,
    windowsClaudeVersionProbe: echoingProbe().probe,
    windowsClaudeAttachRoute: { windowsPermissions },
    windowsClaudeAttachRouteStore: store,
  }));
  const request = (bin: string, workspace: string): NativeCliLaunchRequest => markedRequest(bin, workspace, {
    claudeAttachRouting: { stateRoot, slotId: SLOT },
  });
  const stagingEntries = (): string[] => readdirSync(storeDirectory).filter((name) => name.includes(".tmp."));
  /** A refused attempt: no route, the seed kept, no staging residue, one exact abort, and no lane authority left. */
  const assertRefusedWithoutRoute = (label: string, calls: ReturnType<typeof realStore>["calls"], proved: Proved[]): void => {
    assert.equal(calls.seeds.length, 1, `${label}: one seed`);
    const seed = calls.seeds[0]!;
    assert.equal(calls.fenced, 1, `${label}: one fenced initial write`);
    assert.equal(existsSync(nativeClaudeAttachRoutePath(stateRoot, seed.launchId)!), false, `${label}: no route was committed`);
    assert.equal(existsSync(nativeClaudeAttachSeedPath(stateRoot, seed.launchId)!), true, `${label}: the seed is not deleted`);
    assert.deepEqual(stagingEntries(), [], `${label}: no staging residue`);
    assert.equal(calls.aborts.length, 1, `${label}: exactly one store-owned abort`);
    assert.equal(calls.aborts[0], seed, `${label}: of exactly the created seed`);
    assert.equal(proved.length, 3, `${label}: three genuine lanes`);
    for (const { lane, held, args } of proved) {
      assert.deepEqual(verifyWindowsLaunchArtifactProof(held.proof, { lease: held.lease as never, lane, stateRoot, operand: args }),
        { ok: false, reason: "released" }, `${label}: ${lane} keeps no authority`);
    }
  };
  const leaseOf = (proved: Proved[], lane: WindowsLaunchArtifactLane): Proved["held"]["lease"] => {
    const found = proved.find((entry) => entry.lane === lane);
    assert.ok(found !== undefined, `${lane} was proved`);
    return found.held.lease;
  };

  /**
   * Counts every verification (the genuine preparations also verify their own
   * proofs, so totals are compared per fence evaluation, never absolutely) and
   * records each store-side fence evaluation: its verdict and how many lane
   * verifications it ran. `onVerify` sees the running count; `onEvaluate` sees
   * each verdict. Observation goes through a test-scoped mock of the store's
   * claim lookup that CALLS THROUGH to the real lookup (so only the launcher's
   * own registration of the exact initial write is ever claimed) and wraps the
   * claimed fence, forwarding the launcher's verdict unchanged. Diagnostic
   * only: each claimed evaluation's ancestor stamps are sampled immediately
   * before and after the call through, recording just the evaluation index,
   * whether the fence allowed or refused, the fixed role names that changed
   * inside that window, and whether the window was quiet.
   */
  const verificationProbe = (onVerify: (count: number) => void = () => undefined,
    onEvaluate: (verdict: boolean) => void = () => undefined) => {
    const through = leaseModule.verifyWindowsLaunchArtifactProof;
    const realClaim = launcherModule.claimInitialWindowsRouteFence;
    const state = {
      count: 0, claimed: 0, evaluations: [] as Array<{ verdict: boolean; verified: number }>,
      windows: [] as InWindowSample[],
    };
    const mocked = t.mock.method(leaseModule, "verifyWindowsLaunchArtifactProof", ((proof, expected) => {
      state.count += 1;
      onVerify(state.count);
      return through(proof, expected);
    }) as ProofVerifier);
    const claim = t.mock.method(launcherModule, "claimInitialWindowsRouteFence", ((fence, root, seed, input) => {
      const claimed = realClaim(fence, root, seed, input);
      if (claimed === undefined) return undefined;
      state.claimed += 1;
      return () => {
        const before = state.count;
        const opened = ancestorStamps();
        const verdict = claimed();
        const closed = ancestorStamps();
        state.evaluations.push({ verdict, verified: state.count - before });
        const changed = changedRoles(opened, closed);
        state.windows.push({
          evaluation: state.evaluations.length, fence: verdict ? "allowed" : "refused", changed, quiet: changed.length === 0,
        });
        onEvaluate(verdict);
        return verdict;
      };
    }) as typeof realClaim);
    return { state, restore: () => { mocked.mock.restore(); claim.mock.restore(); } };
  };
  const allowed = { verdict: true, verified: 3 };
  /**
   * The settled attempt's in-window samples as fixed diagnostic text. With
   * `hooks`, an expected test hook (for instance the revocation) that was never
   * reached is labeled distinctly, so a refusal that came before the intended
   * revocation is not read as that revocation's refusal.
   */
  const inWindowReport = (probe: ReturnType<typeof verificationProbe>,
    hooks?: { expected: readonly string[]; reached: readonly string[] }): string => {
    const missing = hooks === undefined ? [] : hooks.expected.filter((hook) => !hooks.reached.includes(hook));
    const report = {
      ...(hooks === undefined ? {} : {
        hooks: missing.length === 0 ? "expected-hooks-reached" : "expected-hook-not-reached",
        ...(missing.length === 0 ? {} : { missingHooks: missing }),
      }),
      samples: probe.state.windows,
    };
    return `in-window ancestor samples ${JSON.stringify(report)} (a quiet window is inconclusive: a pre-window race or an `
      + "unobservable change; samples decide nothing)";
  };

  /**
   * The refused attempt's safety post-conditions, observed (never asserted
   * here) right after it settles and before any teardown: whether a route was
   * committed, whether the seed is retained, the store directory's staging
   * residue, the store-owned aborts and whether they name exactly the created
   * seed, and each genuine lane's remaining authority.
   */
  const safetyObservations = (calls: ReturnType<typeof realStore>["calls"], proved: Proved[]) => {
    const seed = calls.seeds[0];
    return {
      seeds: calls.seeds.length,
      fencedWrites: calls.fenced,
      routeCommitted: seed === undefined ? "no seed" : existsSync(nativeClaudeAttachRoutePath(stateRoot, seed.launchId)!),
      seedRetained: seed === undefined ? "no seed" : existsSync(nativeClaudeAttachSeedPath(stateRoot, seed.launchId)!),
      stagingResidue: existsSync(storeDirectory) ? stagingEntries().length : "no store directory",
      aborts: calls.aborts.length,
      abortNamesTheSeed: seed !== undefined && calls.aborts.length === 1 && calls.aborts[0] === seed,
      laneAuthority: proved.map(({ lane, held, args }) => {
        const verdict = verifyWindowsLaunchArtifactProof(held.proof, { lease: held.lease as never, lane, stateRoot, operand: args });
        return `${lane}:${verdict.ok ? "ok" : verdict.reason}`;
      }).sort(),
    };
  };
  const refusedSafety = {
    seeds: 1,
    fencedWrites: 1,
    routeCommitted: false,
    seedRetained: true,
    stagingResidue: 0,
    aborts: 1,
    abortNamesTheSeed: true,
    laneAuthority: ["native-hook-observer:released", "native-mcp-config:released", "native-review-hook:released"],
  };

  /**
   * Run one attempt that must be refused, and compare its closed trace AND its
   * safety post-conditions with `expected` as one report, before anything else
   * is asserted (so a divergent trace still reports route absence, seed
   * retention, staging cleanup, and the exact abort before teardown). `hooks`
   * is the subcase's own record of the test hooks it reached (and of each
   * revocation it completed); `steps` (in the store result report) is the
   * store's own fixed label of the step that stopped the write; `atHook` (if
   * recorded) is the ancestor-stamp snapshot taken inside the revoking hook;
   * `observe` adds the subcase's own post-conditions with their expectation.
   */
  const refusedAttempt = async (label: string, attempt: {
    launch: () => Promise<NativeCliLaunchDescriptor>;
    probe: ReturnType<typeof verificationProbe>;
    calls: ReturnType<typeof realStore>["calls"];
    traced: ReturnType<typeof tracedPolicy>;
    proved: Proved[];
    hooks: readonly string[];
    atHook?: () => Map<string, string> | undefined;
    observe?: { actual: () => Record<string, unknown>; expected: Record<string, unknown> };
    pattern: RegExp;
    expected: {
      hooks: readonly string[];
      evaluations: ReadonlyArray<{ verdict: boolean; verified: number }>;
      store: readonly unknown[];
      steps: readonly NativeClaudeAttachPublicationStep[];
    };
  }): Promise<void> => {
    const start = ancestorStamps();
    let outcome: { readonly refusal: string } | { readonly descriptor: NativeCliLaunchDescriptor };
    try {
      outcome = { descriptor: await attempt.launch() };
    } catch (error) {
      outcome = { refusal: error instanceof Error ? error.message : String(error) };
    } finally {
      attempt.probe.restore();
    }
    const end = ancestorStamps();
    const atHook = attempt.atHook?.();
    const churn = {
      attempt: changedRoles(start, end),
      ...(atHook === undefined ? {} : { beforeHook: changedRoles(start, atHook), afterHook: changedRoles(atHook, end) }),
    };
    t.diagnostic(`${label}: ancestor stamps changed ${JSON.stringify(churn)}`);
    const inWindow = inWindowReport(attempt.probe, { expected: attempt.expected.hooks, reached: attempt.hooks });
    t.diagnostic(`${label}: ${inWindow}`);
    // Observed before any lease is released here, so a launch that wrongly
    // succeeded reports its live lane authority and committed route.
    const safety = safetyObservations(attempt.calls, attempt.proved);
    const observed = attempt.observe?.actual();
    if ("descriptor" in outcome) await releaseLeases(outcome.descriptor);
    const refusal = "refusal" in outcome ? outcome.refusal : "launched";
    assert.deepEqual({
      hooks: attempt.hooks,
      evaluations: attempt.probe.state.evaluations,
      claimed: attempt.probe.state.claimed,
      store: attempt.calls.results,
      steps: attempt.calls.steps,
      policyRefusals: attempt.traced.refusals,
      refusal: attempt.pattern.test(refusal) ? attempt.pattern.source : refusal,
      safety,
      ...(observed === undefined ? {} : { observed }),
    }, {
      ...attempt.expected,
      claimed: 1,
      policyRefusals: [],
      refusal: attempt.pattern.source,
      safety: refusedSafety,
      ...(attempt.observe === undefined ? {} : { observed: attempt.observe.expected }),
    }, `${label}: closed trace and safety report (ancestor stamps changed: ${JSON.stringify(churn)}; ${inWindow})`);
    assert.match(refusal, attempt.pattern, label);
  };
  const fenced = { status: "refused", reason: "publication-fenced" };

  return {
    stateRoot, storeDirectory, policy, genuine, realStore, tracedPolicy, ancestorStamps, launcherOver, request,
    stagingEntries, assertRefusedWithoutRoute, leaseOf, verificationProbe, allowed, refusedAttempt, fenced, inWindowReport,
  };
}

type GenuineSerializedStoreChain = Awaited<ReturnType<typeof genuineSerializedStoreChain>>;
type GenuineProved = Parameters<GenuineSerializedStoreChain["genuine"]>[0];

/** One declared subcase: a fresh genuine chain and launcher fixture. */
async function genuineSerializedStoreCase(t: TestContext,
  run: (chain: GenuineSerializedStoreChain, bin: string, workspace: string) => Promise<void>): Promise<void> {
  const chain = await genuineSerializedStoreChain(t);
  await launcherFixture((bin, workspace) => run(chain, bin, workspace));
}

// Sanity: an allowing fence through the real store publishes the initial
// route, the fence having verified all three lanes at each of the store's
// four edges.
test("genuine chain through the real serialized store: an allowing fence verifies all three lanes at each of the four edges and publishes the initial route", { skip: process.platform !== "win32" }, async (t) => {
  await genuineSerializedStoreCase(t, async (chain, bin, workspace) => {
    const proved: GenuineProved = [];
    const probe = chain.verificationProbe();
    const traced = chain.tracedPolicy();
    const { store, calls } = chain.realStore({});
    let descriptor: NativeCliLaunchDescriptor;
    try {
      descriptor = await chain.launcherOver(chain.genuine(proved), store, traced.policy)("claude", chain.request(bin, workspace));
    } finally {
      probe.restore();
      t.diagnostic(`allowing control: ${chain.inWindowReport(probe)}`);
    }
    try {
      assert.deepEqual({
        evaluations: probe.state.evaluations,
        claimed: probe.state.claimed,
        store: calls.results,
        steps: calls.steps,
        policyRefusals: traced.refusals,
      }, {
        evaluations: [chain.allowed, chain.allowed, chain.allowed, chain.allowed],
        claimed: 1,
        store: [{ status: "published", revision: 1 }],
        steps: [],
        policyRefusals: [],
      }, "entry, staging create, body write, and commit edges; the real lookup claimed the launcher's registration once");
      assert.equal(calls.fenced, 1);
      assert.deepEqual(calls.aborts, []);
      const route = nativeClaudeAttachRoutePath(chain.stateRoot, calls.seeds[0]!.launchId)!;
      assert.equal(existsSync(route), true, "the initial route is committed");
      assert.deepEqual(chain.stagingEntries(), []);
    } finally {
      await releaseLeases(descriptor);
    }
  });
});

// Each revocation is refused at the exact edge it precedes; the proof pass
// stops at the first lane that no longer proves (hook, review, mcp order).
// Revoked after this write is enqueued, before its queue turn: refused at the entry edge.
test("genuine chain through the real serialized store: revocation after queue entry is refused at the entry edge and commits no route", { skip: process.platform !== "win32" }, async (t) => {
  await genuineSerializedStoreCase(t, async (chain, bin, workspace) => {
    const proved: GenuineProved = [];
    const hooks: string[] = [];
    const probe = chain.verificationProbe();
    const traced = chain.tracedPolicy();
    const { store, calls } = chain.realStore({
      beforeStaging: () => { hooks.push("beforeStaging"); },
      beforeCommit: () => { hooks.push("beforeCommit"); },
    }, {
      holdQueue: () => {
        hooks.push("holdQueue");
        chain.leaseOf(proved, "native-hook-observer").release();
        hooks.push("released:native-hook-observer");
      },
    });
    await chain.refusedAttempt("queue entry", {
      launch: () => chain.launcherOver(chain.genuine(proved), store, traced.policy)("claude", chain.request(bin, workspace)),
      probe, calls, traced, proved, hooks, pattern: GENUINE_SERIALIZED_STORE_PROOF_REFUSAL,
      expected: {
        hooks: ["holdQueue", "released:native-hook-observer"],
        evaluations: [{ verdict: false, verified: 1 }],
        store: [chain.fenced],
        steps: ["entry-fence"],
      },
    });
    chain.assertRefusedWithoutRoute("queue entry", calls, proved);
  });
});

// Revoked during the store's pre-staging awaits: refused before the staging entry exists.
test("genuine chain through the real serialized store: revocation before staging is refused at the staging edge and commits no route", { skip: process.platform !== "win32" }, async (t) => {
  await genuineSerializedStoreCase(t, async (chain, bin, workspace) => {
    const proved: GenuineProved = [];
    const hooks: string[] = [];
    let atHook: Map<string, string> | undefined;
    const probe = chain.verificationProbe();
    const traced = chain.tracedPolicy();
    const { store, calls } = chain.realStore({
      beforeStaging: () => {
        hooks.push("beforeStaging");
        atHook = chain.ancestorStamps();
        chain.leaseOf(proved, "native-review-hook").release();
        hooks.push("released:native-review-hook");
      },
      beforeCommit: () => { hooks.push("beforeCommit"); },
    });
    await chain.refusedAttempt("before staging", {
      launch: () => chain.launcherOver(chain.genuine(proved), store, traced.policy)("claude", chain.request(bin, workspace)),
      probe, calls, traced, proved, hooks, atHook: () => atHook, pattern: GENUINE_SERIALIZED_STORE_PROOF_REFUSAL,
      expected: {
        hooks: ["beforeStaging", "released:native-review-hook"],
        evaluations: [chain.allowed, { verdict: false, verified: 2 }],
        store: [chain.fenced],
        steps: ["staging-create-fence"],
      },
    });
    assert.equal(hooks.includes("beforeCommit"), false, "no staging entry was created");
    chain.assertRefusedWithoutRoute("before staging", calls, proved);
  });
});

// Revoked after the staging write, before commit: only the store's own staging entry is removed.
test("genuine chain through the real serialized store: revocation before commit is refused at the commit edge and commits no route", { skip: process.platform !== "win32" }, async (t) => {
  await genuineSerializedStoreCase(t, async (chain, bin, workspace) => {
    const proved: GenuineProved = [];
    const hooks: string[] = [];
    let staged: string | undefined;
    let atHook: Map<string, string> | undefined;
    const probe = chain.verificationProbe();
    const traced = chain.tracedPolicy();
    const { store, calls } = chain.realStore({
      beforeCommit: (temporary) => {
        hooks.push("beforeCommit");
        staged = temporary;
        atHook = chain.ancestorStamps();
        chain.leaseOf(proved, "native-mcp-config").release();
        hooks.push("released:native-mcp-config");
      },
    });
    await chain.refusedAttempt("before commit", {
      launch: () => chain.launcherOver(chain.genuine(proved), store, traced.policy)("claude", chain.request(bin, workspace)),
      probe, calls, traced, proved, hooks, atHook: () => atHook, pattern: GENUINE_SERIALIZED_STORE_PROOF_REFUSAL,
      observe: {
        actual: () => ({ ownStagingRemoved: staged === undefined ? "not staged" : !existsSync(staged) }),
        expected: { ownStagingRemoved: true },
      },
      expected: {
        hooks: ["beforeCommit", "released:native-mcp-config"],
        evaluations: [chain.allowed, chain.allowed, chain.allowed, { verdict: false, verified: 3 }],
        store: [chain.fenced],
        steps: ["commit-fence"],
      },
    });
    assert.ok(staged !== undefined && !existsSync(staged), "the staging entry was removed by its owner");
    chain.assertRefusedWithoutRoute("before commit", calls, proved);
  });
});

// Revoked inside a STAGING PERMISSION HELPER (the production policy's
// protection of the route staging entry, which here also releases the
// review lease): refused at the body-write edge while the entry is still
// empty, so no route byte is ever written; only its own empty entry goes.
test("genuine chain through the real serialized store: revocation in a staging permission helper is refused at the body-write edge and commits no route", { skip: process.platform !== "win32" }, async (t) => {
  await genuineSerializedStoreCase(t, async (chain, bin, workspace) => {
    const proved: GenuineProved = [];
    const hooks: string[] = [];
    let stagedPath: string | undefined;
    let atHook: Map<string, string> | undefined;
    const sizes: Array<number | null> = [];
    const traced = chain.tracedPolicy();
    const base = traced.policy;
    const helperPolicy: PeerStatePermissionPolicy = {
      assertOwnerControlledDirectory: (path) => base.assertOwnerControlledDirectory(path),
      ...(base.assertReplacementProtectedAncestor === undefined ? {}
        : { assertReplacementProtectedAncestor: (path: string) => base.assertReplacementProtectedAncestor!(path) }),
      assertPrivateDirectory: (path) => base.assertPrivateDirectory(path),
      assertPrivateFile: (path) => base.assertPrivateFile(path),
      protectCreatedDirectory: (path) => base.protectCreatedDirectory(path),
      protectCreatedFile: (path) => {
        const result = base.protectCreatedFile(path);
        // Route staging only (`<launch>.json.tmp.<uuid>`); seed staging is unchanged.
        if (/^[0-9a-f]{32}\.json\.tmp\./u.test(win32.basename(path))) {
          hooks.push("protectCreatedFile:route-staging");
          stagedPath = path;
          atHook = chain.ancestorStamps();
          chain.leaseOf(proved, "native-review-hook").release();
          hooks.push("released:native-review-hook");
        }
        return result;
      },
    } as PeerStatePermissionPolicy;
    const probe = chain.verificationProbe(undefined, (verdict) => {
      if (!verdict) sizes.push(stagedPath !== undefined && existsSync(stagedPath) ? lstatSync(stagedPath).size : null);
    });
    const { store, calls } = chain.realStore({ beforeCommit: () => { hooks.push("beforeCommit"); } });
    await chain.refusedAttempt("staging permission helper", {
      launch: () => chain.launcherOver(chain.genuine(proved), store, helperPolicy)("claude", chain.request(bin, workspace)),
      probe, calls, traced, proved, hooks, atHook: () => atHook, pattern: GENUINE_SERIALIZED_STORE_PROOF_REFUSAL,
      observe: {
        actual: () => ({
          sizesAtRefusal: [...sizes],
          ownStagingRemoved: stagedPath === undefined ? "not staged" : !existsSync(stagedPath),
        }),
        expected: { sizesAtRefusal: [0], ownStagingRemoved: true },
      },
      expected: {
        hooks: ["protectCreatedFile:route-staging", "released:native-review-hook"],
        evaluations: [chain.allowed, chain.allowed, { verdict: false, verified: 2 }],
        store: [chain.fenced],
        steps: ["staging-write-fence"],
      },
    });
    assert.deepEqual(sizes, [0], "the staging entry was still empty when the guard refused");
    assert.equal(hooks.includes("beforeCommit"), false, "the write, sync, and commit steps were never reached");
    assert.ok(stagedPath !== undefined && !existsSync(stagedPath), "the empty own staging entry was removed");
    chain.assertRefusedWithoutRoute("staging permission helper", calls, proved);
  });
});

// The image replaced inside the FIRST lane verification of the commit edge's
// proof pass: that whole pass still runs, then the image fence refuses
// before the rename.
test("genuine chain through the real serialized store: an image replaced during the commit edge's proof pass is refused and commits no route", { skip: process.platform !== "win32" }, async (t) => {
  await genuineSerializedStoreCase(t, async (chain, bin, workspace) => {
    const proved: GenuineProved = [];
    const hooks: string[] = [];
    let armed = false;
    let atHook: Map<string, string> | undefined;
    const probe = chain.verificationProbe(() => {
      if (!armed) return;
      armed = false;
      appendFileSync(join(bin, "claude.exe"), "replaced during the commit edge\n");
      hooks.push("image-replaced");
    });
    const traced = chain.tracedPolicy();
    const { store, calls } = chain.realStore({
      beforeCommit: () => {
        hooks.push("beforeCommit");
        atHook = chain.ancestorStamps();
        armed = true;
      },
    });
    await chain.refusedAttempt("image at commit", {
      launch: () => chain.launcherOver(chain.genuine(proved), store, traced.policy)("claude", chain.request(bin, workspace)),
      probe, calls, traced, proved, hooks, atHook: () => atHook, pattern: GENUINE_SERIALIZED_STORE_IMAGE_REFUSAL,
      expected: {
        hooks: ["beforeCommit", "image-replaced"],
        evaluations: [chain.allowed, chain.allowed, chain.allowed, { verdict: false, verified: 3 }],
        store: [chain.fenced],
        steps: ["commit-fence"],
      },
    });
    chain.assertRefusedWithoutRoute("image at commit", calls, proved);
  });
});

test("a marked preparation never holds the composed base argv, and marked outcome argv is read as own data only", async () => {
  await launcherFixture(async (bin, workspace) => {
    // A preparation that tries to rewrite the base argv it was handed.
    {
      const recorder = newRecorder();
      const { store } = recordingStore();
      const marked = markedPreparations(recorder);
      const handed: unknown[] = [];
      const rewrite = (args: unknown): void => {
        handed.push(args);
        try {
          (args as string[]).push("--dangerously-skip-permissions", "--settings", "unvalidated");
        } catch {
          // A frozen array refuses the write.
        }
      };
      const launcher = markedLauncher(recorder, store, {
        ...marked,
        nativeHookPreparation: async (input) => {
          rewrite(input.args);
          const outcome = await marked.nativeHookPreparation!(input);
          // Later lanes run after the observer was validated; it retains the array.
          return outcome;
        },
        nativeMcpPreparation: async (input) => { rewrite(handed[0]); return marked.nativeMcpPreparation!(input); },
      });
      const descriptor = await launcher("claude", markedRequest(bin, workspace));
      try {
        assert.equal(handed.length, 2);
        assert.ok(Object.isFrozen(handed[0]) && (handed[0] as unknown[]).length === 0, "the observer was handed the private frozen empty base argv");
        assert.equal(descriptor.args.includes("--dangerously-skip-permissions"), false);
        assert.equal(descriptor.args.includes("unvalidated"), false);
        assert.equal(descriptor.args.filter((arg) => arg === "--settings").length, 1);
      } finally {
        await releaseLeases(descriptor);
      }
    }
    // Outcome argv that is accessor-backed or a proxy is refused without invoking anything.
    let reads = 0;
    const accessorElement = (): string[] => {
      const args = ["--settings"];
      Object.defineProperty(args, 1, { enumerable: true, get: () => { reads += 1; return HOOK_SETTINGS; } });
      return args;
    };
    const cases: { name: string; shape: (outcome: Record<string, unknown>) => void }[] = [
      { name: "an accessor-backed operand", shape: (outcome) => { outcome.args = accessorElement(); } },
      { name: "a proxy argv", shape: (outcome) => { outcome.args = new Proxy(["--settings", HOOK_SETTINGS], {}); } },
      {
        name: "an accessor-backed args property",
        shape: (outcome) => {
          delete outcome.args;
          Object.defineProperty(outcome, "args", { enumerable: true, get: () => { reads += 1; return ["--settings", HOOK_SETTINGS]; } });
        },
      },
    ];
    for (const { name, shape } of cases) {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const launcher = markedLauncher(recorder, store, markedPreparations(recorder, {
        hook: async (input) => {
          const outcome = fixtureHookOutcome(recorder, input) as unknown as Record<string, unknown>;
          shape(outcome);
          return outcome as unknown as NativeHookLaunchOutcome;
        },
      }));
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /status hooks could not be marked/u, name);
      assert.equal(calls.aborts.length, 1, `${name}: aborted`);
      assert.equal(calls.routes.length, 0, `${name}: no route`);
      assert.deepEqual(recorder.cleanups, { hook: 1, review: 0, mcp: 0 }, `${name}: the observer lease is released`);
    }
    assert.equal(reads, 0, "no argv accessor was ever invoked");
  });
});

test("cleanup authority is bound to the verified lease: an unrelated cleanup callable reporting the right root cannot stand in for it", async () => {
  await launcherFixture(async (bin, workspace) => {
    let unrelated = 0;
    let shadowed = 0;
    const unrelatedLease = { root: HOOK_ROOT, cleanup: async () => { unrelated += 1; return { removed: [String.raw`C:\elsewhere`], preserved: [] }; } };
    const withUnrelatedCleanup = (recorder: Recorder, capture: (issued: FixtureArtifact) => void): Preparations => markedPreparations(recorder, {
      hook: async (input) => ({
        ...fixtureHookOutcome(recorder, input, { artifact: (issued) => {
          Object.defineProperty(issued.artifact.lease, "release", { get: () => { shadowed += 1; throw new Error("untrusted release getter"); } });
          capture(issued);
          return issued.artifact;
        } }) as object,
        lease: unrelatedLease,
      }) as unknown as NativeHookLaunchOutcome,
    });
    // A successful descriptor: the handed-off cleanup releases the VERIFIED lease
    // itself and reports that lease's receipt, never the unrelated result.
    {
      const recorder = newRecorder();
      const { store } = recordingStore();
      let issued: FixtureArtifact | undefined;
      const descriptor = await markedLauncher(recorder, store, withUnrelatedCleanup(recorder, (own) => { issued = own; }))(
        "claude", markedRequest(bin, workspace));
      const hook = descriptor.nativeHook?.observation === "prepared" ? descriptor.nativeHook : undefined;
      assert.ok(hook !== undefined && issued !== undefined);
      assert.equal(issued.releases(), 0, "nothing is released before the caller's cleanup");
      const result = await hook.lease.cleanup();
      assert.equal(unrelated, 0, "a same-root callback is not cleanup authority");
      assert.equal(shadowed, 0, "cleanup never reads the lease's public release property");
      assert.equal(issued.releases(), 1, "the registry released the exact verified lease");
      const receipt = issued.release();
      assert.deepEqual(result, { removed: [], preserved: [HOOK_SETTINGS, HOOK_ROOT], windowsProtectedArtifactReceipt: receipt },
        "the result is derived from the verified lease's own receipt");
      assert.equal((result as { windowsProtectedArtifactReceipt?: unknown }).windowsProtectedArtifactReceipt, receipt);
      assert.deepEqual(fixtureVerifier(hook.windowsProtectedArtifact!.proof, {
        lease: hook.windowsProtectedArtifact!.lease, lane: "native-hook-observer", stateRoot: STATE_ROOT, operand: hook.args,
      }), { ok: false, reason: "released" }, "its proof is revoked");
      // The registry receipt is adapted separately for each lane.
      const review = descriptor.nativeReview?.review === "prepared" ? await descriptor.nativeReview.lease.cleanup() : undefined;
      const mcp = descriptor.nativeMcp?.mcp === "prepared" ? await descriptor.nativeMcp.lease.cleanup() : undefined;
      assert.equal(Object.isFrozen(review), true, "review gets its registry-derived result");
      assert.deepEqual(review, { removed: [], preserved: [REVIEW_PLUGIN, REVIEW_ROOT], windowsProtectedArtifactReceipt: (review as { windowsProtectedArtifactReceipt: unknown }).windowsProtectedArtifactReceipt });
      assert.equal(Object.isFrozen(mcp), true, "MCP gets its registry-derived result");
      assert.deepEqual(mcp, { removed: [], absent: [], preserved: [MCP_CONFIG, MCP_ROOT] });
      await descriptor.windowsClaudeAttachRouteStaging!.abort();
    }
    // A refused attempt: the rollback releases the verified lease too.
    {
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      let issued: FixtureArtifact | undefined;
      const launcher = markedLauncher(recorder, store, {
        ...withUnrelatedCleanup(recorder, (own) => { issued = own; }),
        nativeMcpPreparation: mcpSeam(recorder, "unavailable"),
      });
      await assert.rejects(launcher("claude", markedRequest(bin, workspace)), /MCP relay could not be marked/u);
      assert.ok(issued !== undefined && issued.releases() === 1, "rollback released the exact verified observer lease");
      assert.equal(unrelated, 0, "rollback never invokes a same-root callback for a proved lane");
      assert.equal(shadowed, 0);
      assert.equal(calls.aborts.length, 1);
    }
    // A root accessor is not admission evidence. An unproved lane instead uses
    // its captured cleanup callable exactly once, never reads the fake root.
    {
      let reads = 0;
      let cleaned = 0;
      const recorder = newRecorder();
      const { store, calls } = recordingStore();
      const preparations = markedPreparations(recorder, { hook: async (input) => ({
        ...fixtureHookOutcome(recorder, input),
        lease: { get root() { reads += 1; return HOOK_ROOT; }, cleanup: async () => { cleaned += 1; return { removed: [], preserved: [] }; } },
      }) as unknown as NativeHookLaunchOutcome });
      await assert.rejects(markedLauncher(recorder, store, preparations)("claude", markedRequest(bin, workspace)), /status hooks could not be marked/u);
      assert.equal(reads, 0);
      assert.equal(cleaned, 1);
      assert.equal(calls.routes.length, 0);
      assert.equal(calls.aborts.length, 1);
    }
  });
});

/* ------------------------------------------------------------------------- *
 * #911/#912: the unsupported marked descriptor fence                         *
 *                                                                           *
 * No host consumes a marked descriptor yet. These cases prove the closed     *
 * fence the instance manager applies FIRST to every provider answer: a       *
 * GENUINE marked descriptor (this launcher's own return, over the fixture    *
 * lanes and the recording store) answered for the manager's exact request    *
 * object is refused, its one pre-spawn abort is requested, and only the      *
 * lane outcomes the launcher captured are adopted; a copy, a proxy, an       *
 * accessor marker, or a reissued request is refused with no abort and none   *
 * of its lane properties read; every unmarked descriptor passes untouched.   *
 * No process, provider, or real store is involved.                           *
 * ------------------------------------------------------------------------- */

const MARKER = "windowsClaudeAttachRouteStaging";

/**
 * A proxy handler that hides the marker and counts every trap it is asked.
 * The one exception is a `get` of `then`: an async provider's answer is probed
 * for `then` by the language's own promise resolution before the manager ever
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

test("the fence authenticates a genuine marked descriptor by identity and exact request object, aborting once", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const launcher = markedLauncher(recorder, store);
    const request = markedRequest(bin, workspace);
    const descriptor = await launcher("claude", request);
    try {
      const staging = descriptor.windowsClaudeAttachRouteStaging!;
      // Mismatched requests never consume or use the brand: a structural copy, a
      // proxy of the very request, another request, and no request at all.
      for (const other of [{ ...request }, new Proxy(request, {}), markedRequest(bin, workspace), undefined, null]) {
        assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(descriptor, other), { fence: "unauthenticated" });
      }
      // Copies and inheriting objects are unauthenticated; proxies (hiding or not,
      // directly or on the prototype chain) are opaque, and their traps never run.
      for (const forged of [{ ...descriptor }, Object.create(descriptor) as object]) {
        assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(forged, request), { fence: "unauthenticated" });
      }
      const counter: { traps: number; thenProbes?: number } = { traps: 0 };
      for (const opaque of [new Proxy(descriptor, {}), new Proxy(descriptor, hidingHandler(counter)),
        Object.create(new Proxy(descriptor, hidingHandler(counter))) as object]) {
        assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(opaque, request), { fence: "opaque" });
      }
      assert.equal(counter.traps, 0, "no proxy trap is ever consulted");
      assert.equal(counter.thenProbes ?? 0, 0, "the fence itself never probes then");
      await settle();
      assert.equal(calls.aborts.length, 0, "no copy, proxy, or mismatched request ever reaches the store abort");
      assert.equal(staging.commit(), true, "the forged attempts left the genuine lifecycle untouched");
      assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(descriptor, request), { fence: "unauthenticated" },
        "even the exact pair hands out no abort or leases once a child owns the route");
      await settle();
      assert.equal(calls.aborts.length, 0);
      assert.equal(await staging.abort(), "committed", "and a committed descriptor answers committed");
    } finally {
      await releaseLeases(descriptor);
    }

    // The exact pair: authentic once, with the launcher's own lane outcomes, and
    // exactly one store-owned abort of exactly this seed.
    const second = newRecorder();
    const exact = recordingStore();
    const exactRequest = markedRequest(bin, workspace);
    const genuine = await markedLauncher(second, exact.store)("claude", exactRequest);
    const captured = { nativeHook: genuine.nativeHook, nativeMcp: genuine.nativeMcp, nativeReview: genuine.nativeReview };
    try {
      // Stripping the marker and replacing the lane properties on the genuine object
      // changes nothing: identity decides, and the lanes come from the launcher.
      delete (genuine as { windowsClaudeAttachRouteStaging?: unknown }).windowsClaudeAttachRouteStaging;
      let laneReads = 0;
      for (const lane of ["nativeHook", "nativeMcp", "nativeReview"]) {
        Object.defineProperty(genuine, lane, { configurable: true, get: () => { laneReads += 1; throw new Error("synthetic lane getter"); } });
      }
      const answer = fenceUnsupportedWindowsMarkedDescriptor(genuine, exactRequest);
      assert.equal(answer.fence, "authentic");
      const lanes = (answer as unknown as { lanes: Record<string, unknown> }).lanes;
      assert.ok(Object.isFrozen(lanes));
      assert.equal(lanes.nativeHook, captured.nativeHook, "the captured hook outcome, not the descriptor's property");
      assert.equal(lanes.nativeMcp, captured.nativeMcp);
      assert.equal(lanes.nativeReview, captured.nativeReview);
      assert.equal(laneReads, 0, "no lane getter of the answer is read");
      assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(genuine, exactRequest), { fence: "unauthenticated" },
        "a repeated fence refuses with no second abort and no lanes");
      await waitUntil(() => exact.calls.aborts.length === 1, "the authenticated store abort");
      await settle();
      assert.equal(exact.calls.aborts.length, 1, "exactly one store abort, never repeated");
      assert.deepEqual(exact.calls.aborts[0]!.seed, SEED);
      assert.equal(await genuine.claudeAttachRouting!.publish(genuine.claudeAttachRouting!.conversationId), false,
        "the refused descriptor's hosted route publishes nothing more");
      assert.equal(exact.calls.routes.length, 1);
      assert.deepEqual(second.cleanups, { hook: 0, review: 0, mcp: 0 }, "the fence never releases a lane lease itself");
    } finally {
      await releaseLeases(captured as NativeCliLaunchDescriptor);
    }
  });
});

test("the fence refuses an accessor or proxy marker without invoking it, and leaves every unmarked descriptor alone", async () => {
  await launcherFixture(async (bin, workspace) => {
    let getterReads = 0;
    let suppliedAborts = 0;
    const supplied = { abort: async () => { suppliedAborts += 1; return "released" as const; }, commit: () => true };
    const accessor = { file: "C:\\synthetic\\claude.exe", args: [], env: {}, cwd: workspace };
    Object.defineProperty(accessor, MARKER, { enumerable: true, get: () => { getterReads += 1; return supplied; } });
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(accessor, {}), { fence: "unauthenticated" });
    const inherited = Object.create(accessor) as object;
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(inherited, {}), { fence: "unauthenticated" });
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor({
      file: "C:\\synthetic\\claude.exe", args: [], env: {}, cwd: workspace, windowsClaudeAttachRouteStaging: undefined,
    }, {}), { fence: "unauthenticated" }, "a present marker field refuses whatever its value");
    const counter: { traps: number; thenProbes?: number } = { traps: 0 };
    const throwingTrap = new Proxy({}, { has: () => { counter.traps += 1; throw new Error("synthetic has trap"); } });
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(throwingTrap, {}), { fence: "opaque" });
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(new Proxy({ file: "/usr/bin/claude" }, hidingHandler(counter)), {}),
      { fence: "opaque" }, "even a proxy over an unmarked object is opaque: its traps are never consulted");
    await settle();
    assert.equal(getterReads, 0, "the marker getter is never invoked");
    assert.equal(suppliedAborts, 0, "a supplied abort is never invoked");
    assert.equal(counter.traps, 0, "no proxy trap is ever invoked");
    assert.equal(counter.thenProbes ?? 0, 0, "the fence itself never probes then");

    // Unmarked answers are untouched: non-objects, a POSIX-shaped descriptor, and the
    // genuine unmarked descriptor of a launcher without the opt-in.
    for (const value of [undefined, null, "descriptor", 7]) {
      assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(value, {}), { fence: "unmarked" });
    }
    assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor({ file: "/usr/bin/claude", args: [], env: {}, cwd: "/tmp" }, {}), { fence: "unmarked" });
    const recorder = newRecorder();
    const request = markedRequest(bin, workspace);
    const unmarked = await createNativeCliLauncher(CONFIG, options(markedPreparations(recorder)))("claude", request);
    try {
      assert.equal(unmarked.windowsClaudeAttachRouteStaging, undefined);
      assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(unmarked, request), { fence: "unmarked" });
    } finally {
      await releaseLeases(unmarked);
    }
  });
});

/** Bounded wait for a condition reached through queued work. */
async function waitUntil(check: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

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

type FenceMode = "ordinary" | "genuine" | "late" | "copy" | "reissued" | "accessor" | "genuine-lane-getters"
  | "genuine-committed" | "foreign-lanes" | "lane-getters" | "proxy-hidden" | "proxy-prototype" | "proxy-ordinary";

/**
 * The REAL instance manager with every owned lane armed (status, MCP continuity,
 * review), an attach slot, and a recording custody selection, over an injected
 * provider that answers per launch with the mode queued for it. `genuine` and
 * `late` return the marked launcher's own descriptor for the manager's exact
 * request object; `late` holds it until `releaseLate()`. `ordinary` answers with
 * a launcher WITHOUT the opt-in (the unchanged unmarked Windows descriptor), and
 * keeps that descriptor so `foreign-lanes` can reuse its live lane outcomes.
 *
 * Portable adaptation, stated plainly: before calling the marked launcher the
 * provider replaces the request's routing state root, IN PLACE on the manager's
 * own request object, with the fixture's Windows-spelled root (the fixture lane
 * leases live directly under it). The request object's identity is unchanged,
 * which is all the fence authenticates.
 */
function fenceManagerHarness(root: string, bin: string, workspace: string,
  storeAnswers: Parameters<typeof recordingStore>[0] = {}, platform: NodeJS.Platform = "win32") {
  instanceManagerTest.setShutdownPlatform(platform);
  const agentDir = join(root, "agent");
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// Synthetic fixture; never imported.\n", "utf8");
  mkdirSync(agentDir, { recursive: true });
  const piExecutable = join(bin, "mock-pi");
  writeFileSync(piExecutable, "#!/usr/bin/env node\n", "utf8");

  const recorder = newRecorder();
  const ordinaryRecorder = newRecorder();
  const { store, calls } = recordingStore(storeAnswers);
  const marked = markedLauncher(recorder, store);
  const ordinary = createNativeCliLauncher(CONFIG, options(markedPreparations(ordinaryRecorder)));
  const modes: FenceMode[] = [];
  const requests: NativeCliLaunchRequest[] = [];
  const genuineDescriptors: NativeCliLaunchDescriptor[] = [];
  const ordinaryDescriptors: NativeCliLaunchDescriptor[] = [];
  const spawned: FencePty[] = [];
  const selections: NativeWindowsClaudeCustodyManagerRequest[] = [];
  const releases = new Map<string, number>();
  const bump = (key: string): void => { releases.set(key, (releases.get(key) ?? 0) + 1); };
  const counters = { accessorReads: 0, suppliedAborts: 0, laneReads: 0, traps: 0, thenProbes: 0 };
  const suppliedStaging = (): object => ({ abort: async () => { counters.suppliedAborts += 1; return "released"; }, commit: () => true });
  const countingLaneGetters = (answer: object): void => {
    for (const lane of ["nativeHook", "nativeMcp", "nativeReview"]) {
      Object.defineProperty(answer, lane, { configurable: true, enumerable: true, get: () => { counters.laneReads += 1; throw new Error("synthetic lane getter"); } });
    }
  };
  let late: (() => void) | undefined;
  const lateGate = new Promise<void>((resolve) => { late = resolve; });

  const provider: ManagerNativeCliLaunch = async (backend, request) => {
    requests.push(request as NativeCliLaunchRequest);
    const mode = modes.shift() ?? "ordinary";
    if (mode === "ordinary" || mode === "proxy-ordinary") {
      const answer = await ordinary(backend, request as NativeCliLaunchRequest);
      ordinaryDescriptors.push(answer);
      return mode === "ordinary" ? answer : new Proxy(answer, {}) as NativeCliLaunchDescriptor;
    }
    if (mode === "accessor") {
      const answer = await ordinary(backend, request as NativeCliLaunchRequest);
      Object.defineProperty(answer, MARKER, { enumerable: true, get: () => { counters.accessorReads += 1; return suppliedStaging(); } });
      return answer;
    }
    if (mode === "foreign-lanes") {
      // Another live run's exact lane outcomes behind a marker this manager cannot authenticate.
      const other = ordinaryDescriptors[0]!;
      return { ...other, cwd: request.workspace, [MARKER]: suppliedStaging() } as unknown as NativeCliLaunchDescriptor;
    }
    if (mode === "lane-getters") {
      const answer = { file: join(bin, "claude.exe"), args: [], env: {}, cwd: request.workspace, [MARKER]: suppliedStaging() };
      countingLaneGetters(answer);
      return answer as unknown as NativeCliLaunchDescriptor;
    }
    const routing = (request as NativeCliLaunchRequest).claudeAttachRouting;
    assert.ok(routing !== undefined, "the manager's fresh Claude request carries its attach slot");
    (request as { claudeAttachRouting?: unknown }).claudeAttachRouting = { ...routing, stateRoot: STATE_ROOT };
    if (mode === "reissued") {
      const descriptor = await marked(backend, { ...(request as NativeCliLaunchRequest) });
      genuineDescriptors.push(descriptor);
      return descriptor;
    }
    const descriptor = await marked(backend, request as NativeCliLaunchRequest);
    genuineDescriptors.push(descriptor);
    if (mode === "copy") return { ...descriptor };
    if (mode === "proxy-hidden") return new Proxy(descriptor, hidingHandler(counters)) as NativeCliLaunchDescriptor;
    if (mode === "proxy-prototype") return Object.create(new Proxy(descriptor, hidingHandler(counters))) as NativeCliLaunchDescriptor;
    if (mode === "genuine-lane-getters") countingLaneGetters(descriptor);
    // A prior handoff, simulated without any child: the staging lifecycle records
    // that a child owns the route before the manager ever sees the answer.
    if (mode === "genuine-committed") assert.equal(descriptor.windowsClaudeAttachRouteStaging!.commit(), true);
    if (mode === "late") await lateGate;
    return descriptor;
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
    nativeWindowsClaudeCustody: {
      // Recorded and declined: an unrelated eligible row keeps its direct spawn.
      select: (request) => { selections.push(request); return undefined; },
      createAdapter: () => { throw new Error("no custody adapter is ever created here"); },
    },
  });
  return {
    manager, recorder, ordinaryRecorder, calls, modes, requests, genuineDescriptors, ordinaryDescriptors, spawned, selections, counters,
    releasesOf: (id: string) => ({ hook: releases.get(`hook:${id}`) ?? 0, mcp: releases.get(`mcp:${id}`) ?? 0, review: releases.get(`review:${id}`) ?? 0 }),
    lifecycleOf: (id: string) => manager.list().find((row) => row.id === id)?.lifecycle,
    releaseLate: () => late?.(),
    async dispose(): Promise<void> {
      late?.();
      try {
        // A short owned stop of any live synthetic child first, then disposal.
        await manager.shutdown({ graceMs: 10, killMs: 10 }).catch(() => undefined);
        await manager.dispose();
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

test("manager: a genuine marked descriptor is refused before any spawn, custody, or association, with one authenticated abort", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    // A store abort that has not answered yet must not hold the refusal.
    let releaseAbort!: () => void;
    const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
    const harness = fenceManagerHarness(root, bin, workspace, { duringAbort: () => abortGate });
    try {
      // An unrelated ordinary row first: the unchanged unmarked Windows direct spawn.
      harness.modes.push("ordinary");
      const otherId = await harness.manager.create({ workspace, backend: "claude" });
      assert.equal(harness.spawned.length, 1, "the unmarked descriptor keeps its direct spawn");
      assert.equal(harness.lifecycleOf(otherId), "alive");
      const otherSelections = harness.selections.length;
      assert.equal(otherSelections, process.platform === "win32" ? 1 : 0,
        "an eligible unmarked Windows row still consults the custody selection (host-spelled targets only)");

      harness.modes.push("genuine");
      const id = await harness.manager.create({ workspace, backend: "claude" });
      const request = harness.requests[1]!;
      const [descriptor] = harness.genuineDescriptors;
      assert.ok(descriptor?.windowsClaudeAttachRouteStaging !== undefined, "the provider answered a genuine marked descriptor");
      assert.ok(request.nativeHook !== undefined && request.nativeMcp !== undefined && request.nativeReview !== undefined);
      assert.equal(harness.lifecycleOf(id), "error", "a redacted pre-spawn refusal");
      assert.equal(harness.spawned.length, 1, "no PTY of the marked launch was ever requested");
      assert.equal(harness.selections.length, otherSelections, "custody is never consulted for it");
      assert.equal(harness.calls.routes.length, 1, "only the launcher's initial publication: no association republication");

      await waitUntil(() => harness.calls.aborts.length === 1, "the authenticated store abort");
      assert.deepEqual(harness.calls.aborts[0]!.seed, SEED);
      await waitUntil(() => harness.recorder.cleanups.hook === 1 && harness.recorder.cleanups.review === 1
        && harness.recorder.cleanups.mcp === 1, "the captured lane leases' release");
      assert.deepEqual(harness.releasesOf(id), { hook: 1, mcp: 1, review: 1 }, "exactly this run's three registrations retire");
      assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(descriptor, request), { fence: "unauthenticated" },
        "a repeated fence still refuses, with no second abort");
      releaseAbort();
      await settle();
      assert.equal(harness.calls.aborts.length, 1, "one abort, never retried");
      assert.deepEqual(harness.recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "each lease released once");

      // The unrelated row is untouched.
      assert.deepEqual(harness.releasesOf(otherId), { hook: 0, mcp: 0, review: 0 });
      assert.equal(harness.lifecycleOf(otherId), "alive");
      assert.deepEqual(harness.spawned[0]!.kills, []);
    } finally {
      releaseAbort();
      await harness.dispose();
    }
  });
});

test("manager: a genuine answer with throwing lane getters still aborts once and adopts only the launcher's captured leases", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    const harness = fenceManagerHarness(root, bin, workspace);
    try {
      harness.modes.push("genuine-lane-getters");
      const id = await harness.manager.create({ workspace, backend: "claude" });
      assert.equal(harness.lifecycleOf(id), "error");
      await waitUntil(() => harness.calls.aborts.length === 1, "the authenticated store abort");
      await waitUntil(() => harness.recorder.cleanups.hook === 1 && harness.recorder.cleanups.review === 1
        && harness.recorder.cleanups.mcp === 1, "the captured lane leases' release");
      await settle();
      assert.equal(harness.counters.laneReads, 0, "no lane getter of the answer is ever read");
      assert.equal(harness.calls.aborts.length, 1);
      assert.equal(harness.spawned.length, 0);
      assert.equal(harness.selections.length, 0);
      assert.deepEqual(harness.releasesOf(id), { hook: 1, mcp: 1, review: 1 });
    } finally {
      await harness.dispose();
    }
  });
});

test("manager: a prior marked handoff is refused without an abort or releasing its leases", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    const harness = fenceManagerHarness(root, bin, workspace);
    try {
      harness.modes.push("genuine-committed");
      const id = await harness.manager.create({ workspace, backend: "claude" });
      await settle();
      const [descriptor] = harness.genuineDescriptors;
      assert.equal(harness.lifecycleOf(id), "error", "refused");
      assert.equal(harness.spawned.length, 0, "never spawned");
      assert.equal(harness.selections.length, 0, "custody is never consulted");
      assert.equal(harness.calls.aborts.length, 0, "a committed attempt is never aborted");
      assert.deepEqual(harness.recorder.cleanups, { hook: 0, review: 0, mcp: 0 }, "the handed-off leases stay untouched");
      assert.deepEqual(harness.releasesOf(id), { hook: 1, mcp: 1, review: 1 }, "only the refused run's own registrations retire");
      assert.equal(descriptor!.windowsClaudeAttachRouteStaging!.commit(), true, "the handoff stands");
      assert.equal(await descriptor!.windowsClaudeAttachRouteStaging!.abort(), "committed");
    } finally {
      for (const descriptor of harness.genuineDescriptors) await releaseLeases(descriptor);
      await harness.dispose();
    }
  });
});

test("manager: a genuine marked answer arriving after disposal or shutdown is fenced too, aborting once without delaying either", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    // Late after disposal. A confirmed Stop of a preparing CLAUDE row is unchanged:
    // only an owned Codex preparation is cancellable, so a Claude row answers
    // "unavailable" and keeps waiting. The store answers the late abort "retained".
    {
      const harness = fenceManagerHarness(root, bin, workspace, { abort: "retained" });
      try {
        harness.modes.push("late");
        const creating = harness.manager.create({ workspace, backend: "claude" });
        await waitUntil(() => harness.genuineDescriptors.length === 1, "the genuine descriptor to be produced and held");
        const [row] = harness.manager.list();
        assert.deepEqual(await harness.manager.stop(row!.id, { confirmed: true }), { status: "unavailable", forced: false },
          "the existing preparing-Claude Stop answer is unchanged");
        await harness.manager.dispose();
        assert.equal(await creating, row!.id);
        assert.equal(harness.manager.list()[0]!.lifecycle, "error");
        assert.deepEqual(harness.releasesOf(row!.id), { hook: 1, mcp: 1, review: 1 });
        assert.equal(harness.calls.aborts.length, 0, "disposal settled while the provider still held its answer");
        harness.releaseLate();
        await waitUntil(() => harness.calls.aborts.length === 1, "the late authenticated store abort");
        await waitUntil(() => harness.recorder.cleanups.hook === 1 && harness.recorder.cleanups.review === 1
          && harness.recorder.cleanups.mcp === 1, "the late lane leases' release");
        await settle();
        assert.equal(harness.calls.aborts.length, 1, "a retained answer is reported by the store and never retried");
        assert.equal(harness.spawned.length, 0, "the late answer never spawns");
        assert.equal(harness.selections.length, 0);
        assert.equal(harness.calls.routes.length, 1);
        assert.deepEqual(harness.releasesOf(row!.id), { hook: 1, mcp: 1, review: 1 }, "no second retirement");
      } finally {
        await harness.dispose();
      }
    }
    // Late after shutdown, with a store abort that fails: contained, and shutdown never waits.
    {
      const harness = fenceManagerHarness(root, bin, workspace, { abort: "throw" });
      try {
        harness.modes.push("late");
        const creating = harness.manager.create({ workspace, backend: "claude" });
        await waitUntil(() => harness.genuineDescriptors.length === 1, "the genuine descriptor to be produced and held");
        await harness.manager.shutdown({ graceMs: 10, killMs: 10 });
        const id = await creating;
        assert.equal(harness.calls.aborts.length, 0, "shutdown settled while the provider still held its answer");
        harness.releaseLate();
        await waitUntil(() => harness.calls.aborts.length === 1, "the late authenticated store abort");
        await waitUntil(() => harness.recorder.cleanups.mcp === 1, "the late lane leases' release");
        await settle();
        assert.equal(harness.calls.aborts.length, 1, "a failed store abort is not retried");
        assert.equal(harness.spawned.length, 0);
        assert.deepEqual(harness.releasesOf(id), { hook: 1, mcp: 1, review: 1 });
      } finally {
        await harness.dispose();
      }
    }
  });
});

test("manager: unauthenticated marked answers are refused with no abort, no lane read or adoption, and no effect on another row", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    const harness = fenceManagerHarness(root, bin, workspace);
    try {
      harness.modes.push("ordinary");
      const otherId = await harness.manager.create({ workspace, backend: "claude" });
      assert.equal(harness.lifecycleOf(otherId), "alive");
      const otherSelections = harness.selections.length;
      const otherCleanups = { ...harness.ordinaryRecorder.cleanups };
      for (const mode of ["copy", "reissued", "accessor", "foreign-lanes", "lane-getters"] as const) {
        harness.modes.push(mode);
        const id = await harness.manager.create({ workspace, backend: "claude" });
        assert.equal(harness.lifecycleOf(id), "error", `${mode}: refused`);
        assert.equal(harness.spawned.length, 1, `${mode}: never spawned`);
        assert.deepEqual(harness.releasesOf(id), { hook: 1, mcp: 1, review: 1 }, `${mode}: only its own registrations retire`);
      }
      await settle();
      assert.equal(harness.calls.aborts.length, 0, "no unauthenticated marker reaches the store abort");
      assert.equal(harness.counters.accessorReads, 0, "the accessor marker is never read");
      assert.equal(harness.counters.suppliedAborts, 0, "a supplied abort is never invoked");
      assert.equal(harness.counters.laneReads, 0, "no lane getter of an unauthenticated answer is read");
      assert.equal(harness.selections.length, otherSelections, "custody is never consulted for a refused answer");
      assert.deepEqual(harness.ordinaryRecorder.cleanups, otherCleanups, "another run's reused leases are never released");
      assert.deepEqual(harness.recorder.cleanups, { hook: 0, review: 0, mcp: 0 },
        "the leases behind the copied and reissued answers were neither adopted nor released");
      // The genuine descriptors behind the copy and the reissued request keep their own
      // lifecycle and leases for their real owner: nothing here aborted or released them.
      for (const descriptor of harness.genuineDescriptors) {
        assert.equal(await descriptor.windowsClaudeAttachRouteStaging!.abort(), "released");
        await releaseLeases(descriptor);
      }
      assert.equal(harness.calls.aborts.length, 2);
      assert.deepEqual(harness.recorder.cleanups, { hook: 2, review: 2, mcp: 2 });
      assert.deepEqual(harness.releasesOf(otherId), { hook: 0, mcp: 0, review: 0 });
      assert.equal(harness.lifecycleOf(otherId), "alive");
      assert.deepEqual(harness.spawned[0]!.kills, []);
    } finally {
      await harness.dispose();
    }
  });
});

test("manager: on Windows a proxy that hides the marker is refused without any trap, adoption, custody, spawn, or abort", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    const harness = fenceManagerHarness(root, bin, workspace);
    try {
      for (const mode of ["proxy-hidden", "proxy-prototype", "proxy-ordinary"] as const) {
        harness.modes.push(mode);
        const id = await harness.manager.create({ workspace, backend: "claude" });
        assert.equal(harness.lifecycleOf(id), "error", `${mode}: refused`);
        assert.deepEqual(harness.releasesOf(id), { hook: 1, mcp: 1, review: 1 }, `${mode}: only its own registrations retire`);
      }
      await settle();
      assert.equal(harness.counters.traps, 0, "no proxy trap other than the promise machinery's then probe is ever consulted");
      assert.equal(harness.spawned.length, 0, "no proxied answer is spawned");
      assert.equal(harness.selections.length, 0, "custody is never consulted");
      assert.equal(harness.calls.aborts.length, 0, "an opaque answer carries no abort authority");
      assert.equal(harness.calls.routes.length, 2, "only the launcher's two initial publications: no route adoption");
      assert.deepEqual(harness.recorder.cleanups, { hook: 0, review: 0, mcp: 0 }, "no lease behind a proxy is adopted");
      for (const descriptor of harness.genuineDescriptors) {
        assert.equal(await descriptor.windowsClaudeAttachRouteStaging!.abort(), "released", "the real owner keeps its lifecycle");
        await releaseLeases(descriptor);
      }
    } finally {
      await harness.dispose();
    }
  });
});

test("manager: off Windows a proxied ordinary descriptor keeps its unchanged path", async () => {
  await fenceManagerFixture(async (root, bin, workspace) => {
    const harness = fenceManagerHarness(root, bin, workspace, {}, "linux");
    try {
      harness.modes.push("proxy-ordinary");
      const id = await harness.manager.create({ workspace, backend: "claude" });
      assert.equal(harness.lifecycleOf(id), "alive", "the POSIX path is unchanged for an opaque answer");
      assert.equal(harness.spawned.length, 1);
      assert.equal(harness.spawned[0]!.descriptor.file, harness.ordinaryDescriptors[0]!.file);
      assert.deepEqual(harness.releasesOf(id), { hook: 0, mcp: 0, review: 0 });
    } finally {
      await harness.dispose();
    }
  });
});

/* ------------------------------------------------------------------------------
 * #911/#912 Windows: the FRESH managed route of a daemon-restore launcher
 * (`NativeCliLauncherOptions.claudeDaemonRestore` on win32), carried by the
 * ordinary owned launch. No marked staging lifecycle, no protected lease proofs:
 * every lane is handed only the exact seed locator and keeps its ordinary staging.
 * Portable: the platform is injected, the store and lanes are recording seams.
 * ---------------------------------------------------------------------------- */

/** What every lane of a fresh managed route is handed: the one locator, no protected root, no artifact parent. */
const FRESH_LANE_INPUT: LaneInput = Object.freeze({ seedPath: SEED_PATH, artifactParent: undefined, protectedRoot: undefined });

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
    const request = markedRequest(bin, workspace);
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

      // An ordinary owned descriptor: no marked staging lifecycle, unmarked to the manager's fence.
      assert.equal(descriptor.windowsClaudeAttachRouteStaging, undefined);
      assert.deepEqual(fenceUnsupportedWindowsMarkedDescriptor(descriptor, request), { fence: "unmarked" });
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
      assert.equal(published.fence, undefined);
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
      assert.deepEqual(calls.aborts, [], "nothing is aborted or released through the store");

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
    const descriptor = await launcher("claude", markedRequest(bin, workspace));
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
    const descriptor = await freshLauncher(recorder, store, { review: "unavailable" })("claude", markedRequest(bin, workspace));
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
      await assert.rejects(freshLauncher(recorder, store)("claude", markedRequest(bin, workspace, overrides)),
        (error) => assertFreshRouteRefusal(error, reason), String(reason));
      assert.deepEqual(calls, { seeds: [], routes: [], aborts: [] }, `${String(reason)}: no seed exists`);
      assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []], `${String(reason)}: no lane was staged`);
    }
    // A refused seed stages nothing either.
    const recorder = newRecorder();
    const { store, calls } = recordingStore({ seed: "refused" });
    await assert.rejects(freshLauncher(recorder, store)("claude", markedRequest(bin, workspace)),
      (error) => assertFreshRouteRefusal(error, /private route seed could not be created/u));
    assert.equal(calls.seeds.length, 1);
    assert.deepEqual([calls.routes, calls.aborts], [[], []]);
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
      await assert.rejects(freshLauncher(recorder, store, lanes)("claude", markedRequest(bin, workspace)),
        (error) => assertFreshRouteRefusal(error, reason), String(reason));
      assert.equal(calls.seeds.length, 1);
      assert.equal(calls.routes.length, routeAnswer === "refused" ? 1 : 0, `${String(reason)}: one publication at most, never retried`);
      assert.deepEqual(calls.aborts, [], `${String(reason)}: the seed is retained by the store, never deleted here`);
      assert.deepEqual(recorder.cleanups, cleanups, `${String(reason)}: every lease this launch was handed is released once`);
    }
  });
});

test("fresh managed route: wrappers, shims, resumes, saved launch ids, Codex, and the marked opt-in keep their own paths", async () => {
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
        assert.deepEqual(calls, { seeds: [], routes: [], aborts: [] }, `${label}: no seed or route`);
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
    await unrouted(wrapperConfig, markedRequest(bin, workspace, { targetId: "external:cw" }), "a configured wrapper");
    // A resume WITHOUT the manager's attach routing is still the plain unrouted
    // exact resume; a routed resume is the saved-slot reopen (covered below).
    const resumed = await unrouted(CONFIG, markedRequest(bin, workspace, { targetId: "claude", claudeAttachRouting: undefined,
      resumeConversationId: "77777777-7777-4777-8777-777777777777" }), "a plain resume");
    assert.equal(resumed.args[resumed.args.indexOf("--resume") + 1], "77777777-7777-4777-8777-777777777777");
    await unrouted(CONFIG, markedRequest(bin, workspace, { claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT, launchId: LAUNCH_ID } }),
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
      }))("claude", markedRequest(bin, workspace, { env: { ...LAUNCH_ENV(bin), PATHEXT: ".CMD" } })).catch((error: unknown) => error);
      if (answer instanceof Error) {
        assert.doesNotMatch(answer.message, /managed Windows Claude attach route/u, "a cmd shim is not refused as a route");
      } else {
        assert.equal((answer as NativeCliLaunchDescriptor).claudeAttachRouting, undefined, "a cmd shim: no hosted route");
        await releaseLeases(answer as NativeCliLaunchDescriptor);
      }
      assert.deepEqual(calls, { seeds: [], routes: [], aborts: [] }, "a cmd shim: no seed or route");
      assert.deepEqual([...recorder.hook, ...recorder.mcp].map((entry) => entry.seedPath), [undefined, undefined], "a cmd shim: no locator");
    }

    // Codex never stages a Claude route.
    const codexStore = recordingStore();
    await createNativeCliLauncher(CONFIG, options({ windowsClaudeAttachRouteStore: codexStore.store, claudeDaemonRestore: true }))(
      "codex", { workspace, env: { PATH: bin, PATHEXT: ".EXE" }, claudeAttachRouting: { stateRoot: STATE_ROOT, slotId: SLOT } },
    ).catch(() => undefined);
    assert.deepEqual(codexStore.calls, { seeds: [], routes: [], aborts: [] });

    // The separate marked opt-in still owns its strict contract when both are supplied.
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const request = markedRequest(bin, workspace);
    const marked = await markedLauncher(recorder, store, { claudeDaemonRestore: true })("claude", request);
    try {
      for (const lane of [recorder.hook, recorder.review, recorder.mcp]) assert.deepEqual(lane, [MARKED_LANE_INPUT]);
      assert.equal(typeof marked.windowsClaudeAttachRouteStaging?.abort, "function");
      assert.equal(calls.routes.length, 1);
      assert.equal(typeof calls.routes[0]!.fence, "function");
      assert.equal(calls.routes[0]!.arity, 5);
      assert.equal(fenceUnsupportedWindowsMarkedDescriptor(marked, request).fence, "authentic");
    } finally {
      await releaseLeases(marked);
    }
  });
});

test("fresh managed route: an explicit inbox compatibility request keeps the existing Windows callback probe", async () => {
  await launcherFixture(async (bin, workspace) => {
    const recorder = newRecorder();
    const { store, calls } = recordingStore();
    const probe = echoingProbe();
    const descriptor = await freshLauncher(recorder, store, {}, { windowsClaudeVersionProbe: probe.probe })(
      "claude", markedRequest(bin, workspace, { claudeInboxCompatibility: true }));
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
    writeRoute: async (stateRoot, seed, input, storage, ...rest: [NativeClaudeAttachPublicationFence?, NativeCliWindowsClaudeSlotCheck?]) => {
      answers.beforeTurn?.("write");
      if (!await inTurnCheck("write", rest[1])) return { status: "failed", reason: "publication-failed" };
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
  return markedRequest(bin, workspace, {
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
    for (const lane of ["nativeHook", "nativeMcp", "nativeReview", "windowsClaudeAttachRouteStaging"] as const) {
      assert.equal(descriptor[lane], undefined, `${lane}: nothing is staged for an attach`);
    }
    assert.deepEqual([recorder.hook, recorder.review, recorder.mcp], [[], [], []], "no lane was prepared");
    assert.deepEqual([calls.seeds.length, calls.routes.length, calls.aborts.length], [0, 0, 0], "no new seed, no plain write, nothing aborted");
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
    (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable");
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
    (error) => error instanceof NativeClaudeDaemonRestoreError && error.reason === "inventory-unavailable");
    assert.deepEqual([calls.seeds.length, calls.routes.length, saved.rearms.length], [0, 0, 0], "no route is published and nothing is rearmed");
    assert.deepEqual(recorder.cleanups, { hook: 1, review: 1, mcp: 1 }, "every lease this launch was handed is released once");

    // A FRESH launch keeps its existing untyped refusal for the same probe outcome.
    const fresh = recordingStore();
    await assert.rejects(freshLauncher(newRecorder(), fresh.store, {}, { windowsClaudeVersionProbe: echoingProbe("unsettled").probe })(
      "claude", markedRequest(bin, workspace, { claudeInboxCompatibility: true })),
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
        // No fence; the stored write carries only the in-turn exact-slot check.
        assert.equal(calls.routes[0]!.arity, 6);
        assert.equal(calls.routes[0]!.fence, undefined);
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
    assert.deepEqual(live.calls, { seeds: [], routes: [], aborts: [] });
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
      assert.deepEqual(calls, { seeds: [], routes: [], aborts: [] }, `${entry.label}: no seed, plain route write, or abort`);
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
    await assert.rejects(freshLauncher(newRecorder(), fresh.store)("claude", markedRequest(bin, workspace)),
      (error) => !(error instanceof NativeClaudeDaemonRestoreError) && assertFreshRouteRefusal(error, /initial route could not be published/u));
  });
});

test("fresh managed route: republication preserves through the store's rearm and the initial write stays plain", async () => {
  await launcherFixture(async (bin, workspace) => {
    const { store, calls, saved } = savedStore(savedRoute(workspace));
    const descriptor = await freshLauncher(newRecorder(), store, {}, {
      windowsClaudeAgentJob: async () => assert.fail("a fresh launch reads no inventory"),
    })("claude", markedRequest(bin, workspace));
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
