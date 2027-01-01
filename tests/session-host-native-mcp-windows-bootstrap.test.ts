/**
 * #682 Windows native MCP bootstrap: launch staging and relay consumption
 * through the EXISTING platform permission policy and the EXISTING broker's
 * local named-pipe address.
 *
 * Coverage boundary, stated honestly. These cases are portable SIMULATIONS:
 * they select the Windows code paths with `platform: "win32"` and substitute
 * the Windows protection proof with a recording policy that implements the
 * same `PeerStatePermissionPolicy` contract (protect only an empty created
 * object, refuse with the policy's own fixed diagnostics). The filesystem
 * underneath is the host's real one, and the broker is a real local broker
 * reached through the relay's `connect` seam, which redirects the Windows pipe
 * address to that broker's own socket. None of this is evidence about the
 * real trusted DACL helper, NTFS file identity or deletion semantics, or a real
 * Windows named pipe; that needs a native Windows run without these seams.
 * No provider CLI, model, approval, configuration, or live host is used.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test, { afterEach } from "node:test";

import { createStatusBroker, type NativeMcpStatusBroker } from "../src/session-host/broker";
import { __test as endpointTest } from "../src/session-host/local-endpoint";
import { scanNativeArgPositions } from "../src/session-host/native-cli-launch";
import { CLAUDE_INBOX_SUPPORTED_PLATFORMS } from "../src/session-host/native-claude-inbox-delivery";
import { CODEX_CALLBACK_SUPPORTED_PLATFORMS } from "../src/session-host/native-codex-version-probe";
import { NATIVE_MANAGED_HOST_LANE_SUPPORTED_PLATFORMS } from "../src/session-host/native-managed-host-lane";
import {
  NATIVE_MCP_ARTIFACT_ROOT_PREFIX,
  NATIVE_MCP_SERVER_NAME_PREFIX,
  prepareNativeMcpLaunch,
  type NativeMcpLaunchOutcome,
  type NativeMcpLaunchPreparationInput,
  type NativeMcpStagingStage,
} from "../src/session-host/native-mcp-launch-prep";
import {
  encodeNativeMcpBootstrap,
  isNativeMcpLocalPipeAddress,
  parseNativeMcpBootstrap,
  type NativeMcpBootstrap,
} from "../src/session-host/native-mcp-protocol";
import {
  NATIVE_MCP_RELAY_BOOTSTRAP_FLAG,
  WINDOWS_NATIVE_MCP_CLAIM_SUFFIX,
  isCanonicalLocalNativeMcpPath,
  isExpectedNativeMcpBrokerEndpoint,
  isProtectedNativeMcpSocketPath,
  openNativeMcpBrokerLane,
  readNativeMcpBootstrapFile,
  NATIVE_MCP_BOOTSTRAP_FILE_NAME,
  runNativeMcpRelay,
  windowsNativeMcpClaimPath,
  type NativeMcpRelayOutcome,
} from "../src/session-host/native-mcp-relay";
import type {
  NativeMcpCallToolRequest,
  NativeMcpCallToolResult,
  NativeMcpListToolsRequest,
  NativeMcpToolDescriptor,
  NativeMcpToolEndpoint,
} from "../src/session-host/native-mcp-stdio";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { peerStorageRefusalDetail, withPeerStorageDiagnostic, type PeerStorageReason } from "../src/session-host/network/peer-storage-diagnostics";

/**
 * The one-shot bootstrap file of an ordinary unmarked launch. Every lease these
 * cases prepare is unmarked, so it always has one; a marked (route-only) launch
 * (#912) stages no credential record at all and asserts its ABSENCE instead.
 */
function bootstrapFileOf(lease: { readonly bootstrapFile?: string }): string {
  assert.ok(lease.bootstrapFile !== undefined, "an unmarked launch must stage a bootstrap file");
  return lease.bootstrapFile;
}

type Json = Record<string, any>;

const HOST_SERVER_NAME = `${NATIVE_MCP_SERVER_NAME_PREFIX}${"0123456789abcdef".repeat(2)}`;
const INSTANCE_ID = "33333333-3333-4333-8333-333333333333";
const GENERATION = "44444444-4444-4444-8444-444444444444";
const TOKEN = "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
const PIPE = `\\\\.\\pipe\\prg-st-${"0123456789abcdef".repeat(2)}`;

/** Whole-file simulation on a POSIX filesystem; real Windows needs a native run without seams. */
const simulated = { skip: process.platform === "win32" ? "portable Windows simulation; run the native Windows lane instead" : false };

function bootstrapFor(backend: "claude" | "codex", socketPath = PIPE): NativeMcpBootstrap {
  return { version: 1, type: "native_mcp_bootstrap", socketPath, generation: GENERATION, instanceId: INSTANCE_ID, backend, token: TOKEN };
}

// ---------------------------------------------------------------------------
// Owned scratch: one private directory per test file under the runner's
// temporary root, removed after every test whatever the outcome.

const scratchDirectories = new Set<string>();
const brokers = new Set<NativeMcpStatusBroker>();
const sockets = new Set<net.Socket>();

function makeScratch(prefix = "prg-mcp-win-"): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), prefix)));
  fs.chmodSync(directory, 0o700);
  scratchDirectories.add(directory);
  return directory;
}

afterEach(async () => {
  endpointTest.setSocketPathLimitForTests(undefined);
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  for (const broker of brokers) {
    try {
      await broker.dispose();
    } catch {
      // Disposal is idempotent; cleanup never masks an assertion.
    }
  }
  brokers.clear();
  for (const directory of scratchDirectories) fs.rmSync(directory, { recursive: true, force: true });
  scratchDirectories.clear();
});

function openDescriptors(): number | undefined {
  try {
    return fs.readdirSync("/proc/self/fd").length;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The recording stand-in for the existing Windows policy. It implements the
// same contract the trusted DACL helper does — protection only for the EMPTY
// object the caller just created, fixed diagnostics on refusal — and records
// every proof with what the object looked like at that moment.

// The four identity-bound artifact proofs (#921 review F1/F2) are named here
// structurally: this stand-in implements them whether or not this checkout's
// shared policy interface has gained them yet.
type PolicyMethod = keyof PeerStatePermissionPolicy
  | "protectCreatedArtifactDirectory"
  | "protectCreatedArtifactFile"
  | "assertPrivateArtifactDirectory"
  | "assertPrivateArtifactFile";

/** The exact object a proof is bound to — Node's own dev/ino pair. */
type ArtifactIdentity = { readonly dev: bigint; readonly ino: bigint };

/**
 * What #921 review F1 requires of the Windows root creation: the created path,
 * the identity taken from the creation handle, and an identity-bound removal of
 * that exact empty object. The real implementation lives in the shared native
 * helper; this stand-in models its contract on the real filesystem.
 */
interface ArtifactRootReceipt extends ArtifactIdentity {
  readonly path: string;
  removeEmpty(): void;
  /** #921 pass 4 F1: exclusively creates one private child of THIS exact root. */
  createPrivateFile(name: string): number;
  /** #921 pass 5 F3: removes one child of THIS exact root, and only the exact object. */
  removeFile(name: string, expected: ArtifactIdentity): void;
}

/**
 * The two rules the native MCP lane NO LONGER consults (#921): the read-only
 * ancestor proof and the owner-controlled proof of an existing directory. They
 * stay here so the cases below can prove the product never asks for them.
 */
const ANCESTOR = "assertReplacementProtectedAncestor" satisfies PolicyMethod;
const ARTIFACT_PARENT = "assertOwnerControlledDirectory" satisfies PolicyMethod;
/** The one directory proof this lane makes: the empty root it just created. */
const ARTIFACT_ROOT = "protectCreatedArtifactDirectory" satisfies PolicyMethod;
/** The one file proof this lane makes: each empty file it just created. */
const ARTIFACT_FILE = "protectCreatedArtifactFile" satisfies PolicyMethod;
/** The consumer's proofs, each bound to the exact artifact object. */
const PRIVATE_DIR = "assertPrivateArtifactDirectory" satisfies PolicyMethod;
const PRIVATE_FILE = "assertPrivateArtifactFile" satisfies PolicyMethod;

interface PolicyCall {
  readonly method: PolicyMethod;
  readonly path: string;
  /** Byte length for a file, entry count for a directory, at the proof. */
  readonly observed: number;
  /** The object the caller bound an identity-bound proof to, if any. */
  readonly expected?: ArtifactIdentity;
}

class RecordingWindowsPolicy implements PeerStatePermissionPolicy {
  readonly calls: PolicyCall[] = [];
  /** Return a reason to refuse that proof (`"plain"` = an undiagnosed error). */
  refuse: (method: PolicyMethod, target: string) => PeerStorageReason | "plain" | undefined = () => undefined;
  /** Runs after a successful protect, before it returns (identity-swap simulation). */
  afterProtect: (method: PolicyMethod, target: string) => void = () => undefined;
  /** Runs after a successful ancestry proof, before it returns (ancestor-swap simulation). */
  afterAssert: (target: string) => void = () => undefined;
  /** Runs after the creation identity is captured and before the caller ever looks at the name. */
  afterCreate: (path: string) => void = () => undefined;
  /** Every root this policy created, with the identity it captured from the creation handle. */
  readonly creations: ArtifactRootReceipt[] = [];

  /**
   * #921 review F1: the creation half of the Windows root contract. The identity
   * is taken before this returns, and `removeEmpty` is bound to it — a different
   * object at the same name is never removed, and a used object is never removed.
   */
  createPrivateArtifactDirectory(prefix: string): ArtifactRootReceipt {
    const directory = fs.mkdtempSync(prefix);
    const identity = fs.lstatSync(directory, { bigint: true });
    const receipt: ArtifactRootReceipt = {
      path: directory,
      dev: identity.dev,
      ino: identity.ino,
      removeEmpty: (): void => {
        const current = fs.lstatSync(directory, { bigint: true });
        if (current.dev !== receipt.dev || current.ino !== receipt.ino) {
          throw withPeerStorageDiagnostic(new Error("refused"), "changed");
        }
        if (entryCount(directory) !== 0) throw withPeerStorageDiagnostic(new Error("refused"), "changed");
        fs.rmdirSync(directory);
      },
      // The child is created relative to the receipt's own root, after that root
      // is re-checked against the creation identity: a replacement at the name
      // can never receive a file here (#921 review pass 4 F1).
      createPrivateFile: (name: string): number => {
        const current = fs.lstatSync(directory, { bigint: true });
        if (current.dev !== receipt.dev || current.ino !== receipt.ino) {
          throw withPeerStorageDiagnostic(new Error("refused"), "changed");
        }
        return fs.openSync(path.join(directory, name), fs.constants.O_WRONLY | fs.constants.O_CREAT
          | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      },
      // #921 review pass 5 F3: the removal is bound to this root and to the exact
      // child identity, so a replacement at the name is refused rather than
      // deleted, and nothing outside the artifact is ever reached.
      removeFile: (name: string, expected: ArtifactIdentity): void => {
        const currentRoot = fs.lstatSync(directory, { bigint: true });
        if (currentRoot.dev !== receipt.dev || currentRoot.ino !== receipt.ino) {
          throw withPeerStorageDiagnostic(new Error("refused"), "changed");
        }
        const child = path.join(directory, name);
        const current = fs.lstatSync(child, { bigint: true });
        if (current.dev !== expected.dev || current.ino !== expected.ino) {
          throw withPeerStorageDiagnostic(new Error("refused"), "changed");
        }
        fs.unlinkSync(child);
      },
    };
    this.creations.push(receipt);
    this.afterCreate(directory);
    return receipt;
  }

  assertReplacementProtectedAncestor(target: string): void {
    this.#prove(ANCESTOR, target, "dir");
    this.afterAssert(target);
  }

  assertOwnerControlledDirectory(target: string): void {
    this.#prove(ARTIFACT_PARENT, target, "dir");
    this.afterAssert(target);
  }

  assertPrivateDirectory(target: string): void {
    this.#prove("assertPrivateDirectory", target, "dir");
  }

  protectCreatedDirectory(target: string): void {
    // The real helper refuses a used object (eligibility: empty, right kind).
    this.#prove("protectCreatedDirectory", target, "dir", true);
    this.afterProtect("protectCreatedDirectory", target);
  }

  /**
   * #921 (review F1): the artifact-only proofs the native MCP lane asks for.
   * Like the real helper each binds to the exact object the caller names by
   * identity, and refuses BEFORE touching anything when the path denotes
   * something else; the Network `protectCreatedDirectory`/`protectCreatedFile`
   * above are not this lane's path.
   */
  protectCreatedArtifactDirectory(target: string, expected: ArtifactIdentity): void {
    this.#prove(ARTIFACT_ROOT, target, "dir", true, expected);
    this.afterProtect(ARTIFACT_ROOT, target);
  }

  protectCreatedArtifactFile(target: string, expected: ArtifactIdentity): void {
    this.#prove(ARTIFACT_FILE, target, "file", true, expected);
    this.afterProtect(ARTIFACT_FILE, target);
  }

  /** #921 (review F2): the consumer's proofs, bound to the exact object too. */
  assertPrivateArtifactDirectory(target: string, expected: ArtifactIdentity): void {
    this.#prove(PRIVATE_DIR, target, "dir", false, expected);
  }

  assertPrivateArtifactFile(target: string, expected: ArtifactIdentity): void {
    this.#prove(PRIVATE_FILE, target, "file", false, expected);
  }

  /** #921 pass 5 F3: every consumption this policy was asked to perform. */
  readonly consumptions: string[] = [];

  /**
   * The stand-in for the shared helper's exclusive consumption: the same claim
   * sequence the lane has always used, now bound to the exact proven root and the
   * exact file identity, so a replacement at either name cannot redirect the
   * removal. It touches only those two artifact names.
   */
  consumePrivateArtifactFile(target: string, root: ArtifactIdentity, file: ArtifactIdentity): boolean {
    this.consumptions.push(target);
    const isTheFile = (stats: { dev: bigint; ino: bigint }): boolean => stats.dev === file.dev && stats.ino === file.ino;
    try {
      const currentRoot = fs.lstatSync(path.dirname(target), { bigint: true });
      if (currentRoot.dev !== root.dev || currentRoot.ino !== root.ino) return false;
    } catch {
      return false;
    }
    const claim = windowsNativeMcpClaimPath(target);
    try {
      fs.linkSync(target, claim);
    } catch {
      return false;
    }
    let removed = false;
    try {
      if (isTheFile(fs.lstatSync(claim, { bigint: true })) && isTheFile(fs.lstatSync(target, { bigint: true }))) {
        fs.unlinkSync(target);
        removed = true;
      }
    } catch {
      // A failed source removal still leaves the claim to be released below.
    }
    try {
      if (!isTheFile(fs.lstatSync(claim, { bigint: true }))) return false;
      fs.unlinkSync(claim);
    } catch {
      return false;
    }
    return removed;
  }

  assertPrivateFile(target: string): void {
    this.#prove("assertPrivateFile", target, "file");
  }

  protectCreatedFile(target: string): void {
    this.#prove("protectCreatedFile", target, "file", true);
    this.afterProtect("protectCreatedFile", target);
  }

  methods(): PolicyMethod[] {
    return this.calls.map((call) => call.method);
  }

  /** `[method, path]` pairs, in order. */
  steps(): Array<[PolicyMethod, string]> {
    return this.calls.map((call) => [call.method, call.path]);
  }

  #prove(
    method: PolicyMethod,
    target: string,
    kind: "dir" | "file",
    mustBeEmpty = false,
    expected?: ArtifactIdentity,
  ): void {
    let observed: number;
    try {
      const stats = fs.lstatSync(target);
      if (stats.isSymbolicLink() || (kind === "dir" ? !stats.isDirectory() : !stats.isFile())) throw new Error("kind");
      // Identity-bound: the object the name denotes now must be the object the
      // caller proved it holds a descriptor to. Checked first, so a mismatch is
      // a refusal that changed nothing anywhere.
      if (expected !== undefined) {
        const exact = fs.lstatSync(target, { bigint: true });
        if (exact.dev !== expected.dev || exact.ino !== expected.ino) {
          throw withPeerStorageDiagnostic(new Error("refused"), "changed");
        }
      }
      observed = kind === "dir" ? entryCount(target) : stats.size;
    } catch (error) {
      if (peerStorageRefusalDetail(error) !== undefined) throw error;
      throw withPeerStorageDiagnostic(new Error("refused"), "unsafe-object");
    }
    this.calls.push({ method, path: target, observed, ...(expected === undefined ? {} : { expected }) });
    if (mustBeEmpty && observed !== 0) throw withPeerStorageDiagnostic(new Error("refused"), "changed");
    const reason = this.refuse(method, target);
    if (reason === "plain") throw new Error("refused without a diagnostic");
    if (reason !== undefined) throw withPeerStorageDiagnostic(new Error("refused"), reason);
  }
}

/** Entry count, or -1 for a directory this account may traverse but not list (a system ancestor). */
function entryCount(directory: string): number {
  try {
    return fs.readdirSync(directory).length;
  } catch {
    return -1;
  }
}

/** Every directory from the filesystem root down to `directory`, top-down. */
function ancestryOf(directory: string): string[] {
  const out: string[] = [];
  for (let current = directory; ; current = path.dirname(current)) {
    out.push(current);
    if (path.dirname(current) === current) break;
  }
  return out.reverse();
}

/**
 * The `[method, path]` steps an ancestry walk WOULD have made for `directory`.
 * Since #921 the native MCP lane makes none of them, so this is empty: every
 * expected call sequence below is written as `[...ancestrySteps(x), ...artifact]`
 * and reads as the artifact proofs alone, while the cases that assert the
 * absence of any ancestry proof compare against the rules above directly.
 */
function ancestrySteps(_directory: string): Array<[PolicyMethod, string]> {
  return [];
}

/** A policy that fails the test if it is ever consulted (POSIX regression). */
const untouchablePolicy: PeerStatePermissionPolicy = new Proxy({} as PeerStatePermissionPolicy, {
  get: (_target, property) => () => { throw new Error(`POSIX consulted the Windows policy (${String(property)})`); },
});

function windowsInput(
  backend: "claude" | "codex",
  artifactParent: string,
  permissions: PeerStatePermissionPolicy,
  overrides: Partial<NativeMcpLaunchPreparationInput> = {},
): NativeMcpLaunchPreparationInput {
  return {
    backend,
    bootstrap: bootstrapFor(backend),
    platform: "win32",
    scan: scanNativeArgPositions(backend, [], "synthetic-target"),
    env: { PATH: "/usr/bin" },
    ownedCodexBackend: backend === "codex",
    serverName: HOST_SERVER_NAME,
    artifactParent,
    permissions,
    // Hermetic: never this runner's own process environment.
    hostEnvironment: {},
    ...overrides,
  };
}

function prepared(outcome: NativeMcpLaunchOutcome) {
  assert.equal(outcome.mcp, "prepared", `expected prepared, got ${JSON.stringify(outcome)}`);
  if (outcome.mcp !== "prepared") throw new Error("unreachable");
  return outcome;
}

function unavailable(outcome: NativeMcpLaunchOutcome, reason: string) {
  assert.equal(outcome.mcp, "unavailable", `expected unavailable, got ${JSON.stringify(outcome)}`);
  if (outcome.mcp !== "unavailable") throw new Error("unreachable");
  assert.equal(outcome.reason, reason);
  return outcome;
}

/** The relay argv the Claude config instructs the provider to run. */
function claudeRelayArgv(outcome: ReturnType<typeof prepared>): string[] {
  const configFile = outcome.args[0]!.slice("--mcp-config=".length);
  const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as Json;
  assert.deepEqual(Object.keys(config.mcpServers), [HOST_SERVER_NAME]);
  const args = config.mcpServers[HOST_SERVER_NAME].args as string[];
  assert.equal(args.length, 3);
  return args.slice(1);
}

// ---------------------------------------------------------------------------
// Capability gate

test("Windows staging is shared support: the host lane gate admits Windows while callback gates stay off", () => {
  // The owning host lane is the only production path that arms a native MCP
  // launch. Its Windows gate is an activation candidate; this file's
  // simulations neither arm it nor prove a real Windows provider launch.
  // Completion callbacks and Watch keep their own, unchanged platform gates.
  assert.deepEqual([...NATIVE_MANAGED_HOST_LANE_SUPPORTED_PLATFORMS].sort(), ["darwin", "linux", "win32"]);
  assert.equal(CLAUDE_INBOX_SUPPORTED_PLATFORMS.includes("win32"), false);
  assert.equal(CODEX_CALLBACK_SUPPORTED_PLATFORMS.includes("win32"), false);
});

// ---------------------------------------------------------------------------
// Launch staging

test("Windows staging proves the existing policy's protection before any capability byte is written", simulated, async () => {
  const parent = makeScratch();
  const policy = new RecordingWindowsPolicy();
  const stages: Array<{ stage: NativeMcpStagingStage; calls: number; size?: number }> = [];
  let bootstrapPath: string | undefined;
  const before = openDescriptors();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, policy, {
    stagingProbe: (stage) => {
      const root = fs.readdirSync(parent).find((name) => name.startsWith(NATIVE_MCP_ARTIFACT_ROOT_PREFIX));
      const bootstrap = root === undefined ? undefined : path.join(parent, root, "native-mcp-bootstrap.json");
      if (bootstrap !== undefined) bootstrapPath = bootstrap;
      const size = bootstrap !== undefined && fs.existsSync(bootstrap) ? fs.statSync(bootstrap).size : undefined;
      stages.push({ stage, calls: policy.calls.length, size });
    },
  })));
  try {
    const { root } = outcome.lease;
    const bootstrapFile = bootstrapFileOf(outcome.lease);
    assert.equal(bootstrapFile, bootstrapPath);
    assert.equal(path.dirname(root), parent);
    const configFile = path.join(root, "claude-mcp-config.json");
    // Exactly the existing policy's methods, in protection order: each empty
    // object this call had just created, proved on its own descriptor — and no
    // other path. #921: no directory above them is ever named.
    const ancestry = ancestrySteps(parent);
    assert.deepEqual(ancestry, [], "no ancestry proof is part of staging");
    assert.deepEqual(policy.methods().filter((method) => method === ANCESTOR || method === ARTIFACT_PARENT), [],
      "neither ancestor rule is consulted");
    assert.deepEqual(policy.steps(), [
      ...ancestry,
      [ARTIFACT_ROOT, root],
      [ARTIFACT_FILE, bootstrapFile],
      [ARTIFACT_FILE, configFile],
    ]);
    assert.deepEqual(policy.calls.slice(ancestry.length).map((call) => call.observed), [0, 0, 0], "each protected while empty");
    // The bootstrap stays empty until its protection is proven.
    const at = (stage: NativeMcpStagingStage) => stages.find((entry) => entry.stage === stage)!;
    assert.equal(at("bootstrap-opened").size, 0);
    assert.equal(at("bootstrap-opened").calls, ancestry.length + 1, "the bootstrap's protection is not yet established when it is created");
    assert.equal(at("bootstrap-protected").size, 0, "protected while still empty");
    assert.equal(at("bootstrap-protected").calls, ancestry.length + 2);
    assert.ok(at("bootstrap-written").size! > 0);
    assert.equal(fs.readFileSync(bootstrapFile, "utf8"), encodeNativeMcpBootstrap(bootstrapFor("claude")));

    // The token is only in the bootstrap: never in the provider flags or config.
    assert.equal(JSON.stringify(outcome.args).includes(TOKEN), false);
    assert.equal(fs.readFileSync(configFile, "utf8").includes(TOKEN), false);
    assert.deepEqual(claudeRelayArgv(outcome), [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, bootstrapFile]);

    // Windows defers deleting an open file, so only the root stays pinned.
    const after = openDescriptors();
    if (before !== undefined && after !== undefined) assert.equal(after, before + 1);
  } finally {
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.preserved, []);
  }
  assert.deepEqual(fs.readdirSync(parent), [], "owned, nonrecursive cleanup removed every staged entry");
  const settled = openDescriptors();
  if (before !== undefined && settled !== undefined) assert.equal(settled, before, "cleanup released the root pin");
});

test("a Windows policy refusal at any proof stages no capability byte and rolls back exactly what was created", simulated, async () => {
  const cases: Array<{ method: PolicyMethod; nth?: number; expect: string; reason?: PeerStorageReason | "plain" }> = [
    // Every proof this lane actually makes. #921 removed the two ancestry
    // proofs, so no refusal of an existing directory is reachable from here.
    { method: ARTIFACT_ROOT, expect: "artifact-staging-failed", reason: "unsafe-permissions" },
    { method: ARTIFACT_ROOT, expect: "artifact-staging-failed", reason: "protection-unsupported" },
    { method: ARTIFACT_ROOT, expect: "artifact-staging-failed", reason: "plain" },
    { method: ARTIFACT_FILE, nth: 1, expect: "artifact-staging-failed", reason: "foreign-owner" },
    // The config's refusal comes after the bootstrap was written: it must go too.
    { method: ARTIFACT_FILE, nth: 2, expect: "artifact-staging-failed", reason: "unsafe-permissions" },
  ];
  for (const { method, nth = 1, expect, reason } of cases) {
    const parent = makeScratch();
    const policy = new RecordingWindowsPolicy();
    let seen = 0;
    policy.refuse = (called) => (called === method && ++seen === nth ? reason : undefined);
    const before = openDescriptors();
    const outcome = unavailable(await prepareNativeMcpLaunch(windowsInput("claude", parent, policy)), expect);
    assert.equal(outcome.rollback, undefined, `${method}#${nth}: nothing was left for the owner`);
    assert.deepEqual(fs.readdirSync(parent), [], `${method}#${nth}: nothing survives`);
    const after = openDescriptors();
    if (before !== undefined && after !== undefined) assert.equal(after, before, `${method}#${nth}: no descriptor leaked`);
    if (method === ARTIFACT_ROOT) {
      assert.deepEqual(policy.methods(), [ARTIFACT_ROOT], `${method}: the created root is the first thing asked about`);
    }
  }

  // A staging-point failure before the bootstrap's protection: still empty, rolled back.
  const parent = makeScratch();
  for (const failAt of ["bootstrap-opened", "bootstrap-protected", "config-protected"] as const) {
    const outcome = unavailable(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy(), {
      stagingProbe: (stage) => { if (stage === failAt) throw new Error(`injected at ${stage}`); },
    })), "artifact-staging-failed");
    assert.equal(outcome.rollback, undefined);
    assert.deepEqual(fs.readdirSync(parent), [], `nothing survives a failure at ${failAt}`);
  }
});

test("Windows staging refuses an object swapped during protection and preserves the replacement", simulated, async () => {
  const parent = makeScratch();
  const policy = new RecordingWindowsPolicy();
  const kept = path.join(makeScratch(), "original");
  policy.afterProtect = (method, target) => {
    if (method !== ARTIFACT_FILE) return;
    // Keep the original inode alive elsewhere, so the replacement can never
    // reuse its identity, then put a foreign empty file at the same name.
    fs.renameSync(target, kept);
    fs.writeFileSync(target, "", { mode: 0o600 });
  };
  const outcome = unavailable(await prepareNativeMcpLaunch(windowsInput("claude", parent, policy)), "artifact-staging-failed");
  const [rootName] = fs.readdirSync(parent);
  assert.ok(rootName?.startsWith(NATIVE_MCP_ARTIFACT_ROOT_PREFIX));
  const root = path.join(parent, rootName!);
  const replacement = path.join(root, "native-mcp-bootstrap.json");
  assert.deepEqual([...outcome.rollback!.preserved].sort(), [replacement, root].sort(), "identity mismatch: never removed");
  assert.equal(fs.readFileSync(replacement, "utf8"), "", "no capability byte reached the swapped-in file");
  assert.equal(fs.readFileSync(kept, "utf8"), "", "nor the original");
});

test("Windows staging declines a non-canonical, relative, or non-directory artifact parent before any proof", simulated, async () => {
  const scratch = makeScratch();
  const file = path.join(scratch, "file");
  fs.writeFileSync(file, "x");
  const linked = path.join(scratch, "linked");
  fs.symlinkSync(makeScratch(), linked);
  for (const artifactParent of ["relative/dir", file, path.join(scratch, "missing")]) {
    const policy = new RecordingWindowsPolicy();
    unavailable(await prepareNativeMcpLaunch(windowsInput("claude", scratch, policy, { artifactParent })), "artifact-path-unprotected");
    assert.deepEqual(policy.calls, [], `${artifactParent}: the policy is never asked about an unusable parent`);
  }
  // A symlinked parent is canonicalized first: the proof and the root use the real directory.
  const policy = new RecordingWindowsPolicy();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", scratch, policy, { artifactParent: linked })));
  assert.deepEqual(policy.methods(), [ARTIFACT_ROOT, ARTIFACT_FILE]);
  assert.equal(policy.calls.some((call) => call.path.startsWith(linked)), false, "the symlink path is never proved or used");
  assert.equal(path.dirname(outcome.lease.root), fs.realpathSync(linked));
  await outcome.lease.cleanup();
});

test("POSIX staging and reading never consult a supplied Windows policy and keep proving 0600 before writing", { skip: process.platform === "win32" ? "POSIX regression" : false }, async () => {
  const parent = makeScratch();
  const seen: Array<{ stage: NativeMcpStagingStage; mode?: number; size?: number }> = [];
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, untouchablePolicy, {
    platform: "linux",
    bootstrap: bootstrapFor("claude", path.join(parent, "broker.sock")),
    stagingProbe: (stage) => {
      const root = fs.readdirSync(parent).find((name) => name.startsWith(NATIVE_MCP_ARTIFACT_ROOT_PREFIX));
      const file = root === undefined ? undefined : path.join(parent, root, "native-mcp-bootstrap.json");
      const stats = file !== undefined && fs.existsSync(file) ? fs.statSync(file) : undefined;
      seen.push({ stage, mode: stats === undefined ? undefined : stats.mode & 0o777, size: stats?.size });
    },
  })));
  const protectedAt = seen.find((entry) => entry.stage === "bootstrap-protected")!;
  assert.deepEqual({ mode: protectedAt.mode, size: protectedAt.size }, { mode: 0o600, size: 0 });
  assert.equal(fs.statSync(outcome.lease.root).mode & 0o777, 0o700);
  const descriptorsHeld = openDescriptors();
  // The POSIX reader ignores the policy seam, consumes once, and leaves cleanup an absent bootstrap.
  const read = readNativeMcpBootstrapFile(bootstrapFileOf(outcome.lease), { platform: "linux", permissions: untouchablePolicy });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFileOf(outcome.lease), { platform: "linux", permissions: untouchablePolicy }),
    { ok: false, reason: "file_invalid" });
  const cleanup = await outcome.lease.cleanup();
  assert.deepEqual(cleanup.absent, [bootstrapFileOf(outcome.lease)]);
  assert.deepEqual(cleanup.preserved, []);
  const after = openDescriptors();
  if (descriptorsHeld !== undefined && after !== undefined) assert.equal(after, descriptorsHeld - 3, "POSIX pinned the root and both files until cleanup");
});

// ---------------------------------------------------------------------------
// Relay reading

test("the Windows reader repeats the staged proof chain before opening, then consumes exactly once", simulated, async () => {
  const parent = makeScratch();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, new RecordingWindowsPolicy())));
  const { root } = outcome.lease;
  const bootstrapFile = bootstrapFileOf(outcome.lease);
  const reader = new RecordingWindowsPolicy();
  const first = readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: reader });
  assert.deepEqual(first, { ok: true, bootstrap: bootstrapFor("codex") });
  assert.deepEqual(reader.steps(), [
    ...ancestrySteps(parent),
    [PRIVATE_DIR, root],
    [PRIVATE_FILE, bootstrapFile],
  ]);
  assert.equal(reader.calls.some((call) => call.path === parent || !call.path.startsWith(root)), false,
    "#921: the reader names nothing outside the artifact itself");
  assert.equal(reader.calls.at(-1)!.observed, Buffer.byteLength(encodeNativeMcpBootstrap(bootstrapFor("codex"))));
  assert.equal(fs.existsSync(bootstrapFile), false, "consumed");
  // Single use: a second reader (or a racing relay) never gets the token.
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: new RecordingWindowsPolicy() }),
    { ok: false, reason: "file_invalid" });
  const cleanup = await outcome.lease.cleanup();
  assert.deepEqual(cleanup, { removed: [root], absent: [bootstrapFile], preserved: [] });
});

test("the Windows reader refuses before opening and leaves the bootstrap for owned cleanup", simulated, async () => {
  const parent = makeScratch();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy())));
  const { root } = outcome.lease;
  const bootstrapFile = bootstrapFileOf(outcome.lease);
  const expected = fs.readFileSync(bootstrapFile, "utf8");
  const refusing = (method: PolicyMethod, reason: PeerStorageReason | "plain"): RecordingWindowsPolicy => {
    const policy = new RecordingWindowsPolicy();
    policy.refuse = (called) => (called === method ? reason : undefined);
    return policy;
  };
  const cases: Array<[RecordingWindowsPolicy, string]> = [
    [refusing(PRIVATE_DIR, "foreign-owner"), "parent_invalid"],
    [refusing(PRIVATE_DIR, "plain"), "parent_invalid"],
    [refusing(PRIVATE_FILE, "unsafe-permissions"), "file_invalid"],
    // No trusted helper on this host: nothing can be proven.
    [refusing(PRIVATE_FILE, "protection-unsupported"), "platform_unverifiable"],
  ];
  for (const [policy, reason] of cases) {
    assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: policy }), { ok: false, reason });
    assert.equal(fs.readFileSync(bootstrapFile, "utf8"), expected, `${reason}: left in place, unread`);
  }

  // #921 review F2: a policy whose assertion lookup itself fails is the reader's
  // closed answer, never an escaped exception.
  const throwingGetter = new RecordingWindowsPolicy();
  Object.defineProperty(throwingGetter, PRIVATE_DIR, {
    get: (): never => { throw withPeerStorageDiagnostic(new Error("lookup"), "protection-unsupported"); },
    configurable: true,
  });
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: throwingGetter }),
    { ok: false, reason: "platform_unverifiable" }, "a failing lookup is a closed refusal");
  assert.equal(fs.readFileSync(bootstrapFile, "utf8"), expected, "left in place, unread");

  // Paths that are not canonical local absolute paths are refused before any proof.
  for (const candidate of ["relative/native-mcp-bootstrap.json", `${root}/../${path.basename(root)}/native-mcp-bootstrap.json`, `${bootstrapFile}\u0007`, ""]) {
    const policy = new RecordingWindowsPolicy();
    assert.deepEqual(readNativeMcpBootstrapFile(candidate, { platform: "win32", permissions: policy }), { ok: false, reason: "path_invalid" });
    assert.deepEqual(policy.calls, []);
  }

  // A second name for the bootstrap (hard link) or a symlink is never read.
  const alias = path.join(root, "alias.json");
  fs.linkSync(bootstrapFile, alias);
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: new RecordingWindowsPolicy() }), { ok: false, reason: "file_invalid" });
  fs.unlinkSync(alias);
  const symlink = path.join(root, "via-link.json");
  fs.symlinkSync(bootstrapFile, symlink);
  assert.deepEqual(readNativeMcpBootstrapFile(symlink, { platform: "win32", permissions: new RecordingWindowsPolicy() }), { ok: false, reason: "file_invalid" });
  fs.unlinkSync(symlink);

  // Owned cleanup still removes the refused bootstrap exactly.
  const cleanup = await outcome.lease.cleanup();
  assert.deepEqual(cleanup.preserved, []);
  assert.ok(cleanup.removed.includes(bootstrapFile));
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("#921: nothing above the artifact is consulted - an unsafe or unprovable ancestor still stages and still reads", simulated, async () => {
  const parent = makeScratch();
  // A policy that refuses BOTH rules the removed ancestry walk used, for every
  // path it is ever given: the drive root, the profiles directory, the artifact
  // parent. That is a sandbox-shaped host - a temporary directory some group was
  // granted Modify on - and it is exactly the descriptor set the old walk
  // refused. The lane must not ask, so that refusal is unreachable.
  const hostileAncestors = (): RecordingWindowsPolicy => {
    const policy = new RecordingWindowsPolicy();
    policy.refuse = (method) => (method === ANCESTOR || method === ARTIFACT_PARENT ? "unsafe-permissions" : undefined);
    return policy;
  };
  const staging = hostileAncestors();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, staging)));
  const { root } = outcome.lease;
  const bootstrapFile = bootstrapFileOf(outcome.lease);
  assert.deepEqual(staging.steps(), [
    [ARTIFACT_ROOT, root],
    [ARTIFACT_FILE, bootstrapFile],
  ], "only the freshly created artifacts are asked about, in protection order");

  const reader = hostileAncestors();
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: reader }),
    { ok: true, bootstrap: bootstrapFor("codex") }, "the consumer reads what the producer staged");
  assert.deepEqual(reader.steps(), [
    [PRIVATE_DIR, root],
    [PRIVATE_FILE, bootstrapFile],
  ], "the reader names the artifact alone");

  // The artifact's OWN proofs still block: removing the ancestry rules removed
  // no artifact protection.
  const refusedRoot = new RecordingWindowsPolicy();
  refusedRoot.refuse = (method) => (method === ARTIFACT_ROOT ? "unsafe-permissions" : undefined);
  unavailable(await prepareNativeMcpLaunch(windowsInput("codex", parent, refusedRoot)), "artifact-staging-failed");
  assert.deepEqual(fs.readdirSync(parent), [path.basename(root)], "the refused launch staged nothing beside the first root");

  const refusedPrivateDirectory = new RecordingWindowsPolicy();
  refusedPrivateDirectory.refuse = (method) => (method === PRIVATE_DIR ? "unsafe-permissions" : undefined);
  const staged = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, new RecordingWindowsPolicy())));
  const stagedBootstrap = bootstrapFileOf(staged.lease);
  assert.deepEqual(readNativeMcpBootstrapFile(stagedBootstrap, { platform: "win32", permissions: refusedPrivateDirectory }),
    { ok: false, reason: "parent_invalid" }, "an unprovable launch directory is still refused, unread");
  assert.equal(fs.existsSync(stagedBootstrap), true, "the refused record was never consumed");

  assert.deepEqual(await outcome.lease.cleanup(), { removed: [root], absent: [bootstrapFile], preserved: [] });
  // The refused record is still there, so cleanup reports it as removed, not absent.
  assert.deepEqual(await staged.lease.cleanup(), { removed: [stagedBootstrap, staged.lease.root], absent: [], preserved: [] });
  assert.deepEqual(fs.readdirSync(parent), [], "owned cleanup still removes exactly what was created");
});

/** True when any file under `directory` (recursively) carries the launch token. */
function carriesToken(directory: string): boolean {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const path_ = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (carriesToken(path_)) return true;
    } else if (entry.isFile() && fs.readFileSync(path_, "utf8").includes(TOKEN)) return true;
  }
  return false;
}

test("#921 review F1/F2: every Windows artifact proof is bound to the exact object, never to the name", simulated, async () => {
  // Positive: each proof carries the identity Node read from the caller's own
  // descriptor, so the policy can bind its native handle to that object.
  const stagedParent = makeScratch();
  const producer = new RecordingWindowsPolicy();
  const staged = prepared(await prepareNativeMcpLaunch(windowsInput("claude", stagedParent, producer)));
  const stagedBootstrap = bootstrapFileOf(staged.lease);
  const rootIdentity = fs.lstatSync(staged.lease.root, { bigint: true });
  const fileIdentity = fs.lstatSync(stagedBootstrap, { bigint: true });
  assert.deepEqual(producer.calls.find((call) => call.method === ARTIFACT_ROOT)?.expected,
    { dev: rootIdentity.dev, ino: rootIdentity.ino }, "the root proof names the pinned directory's identity");
  assert.deepEqual(producer.calls.find((call) => call.method === ARTIFACT_FILE)?.expected,
    { dev: fileIdentity.dev, ino: fileIdentity.ino }, "the file proof names the created file's identity");
  const reader = new RecordingWindowsPolicy();
  assert.equal(readNativeMcpBootstrapFile(stagedBootstrap, { platform: "win32", permissions: reader }).ok, true);
  assert.deepEqual(reader.calls.find((call) => call.method === PRIVATE_FILE)?.expected,
    { dev: fileIdentity.dev, ino: fileIdentity.ino }, "the consumer proved the very file it read");
  assert.deepEqual(await staged.lease.cleanup(), {
    removed: [path.join(staged.lease.root, "claude-mcp-config.json"), staged.lease.root], absent: [stagedBootstrap], preserved: [],
  });

  // Producer, directory: an operator-writable parent replaces the freshly pinned
  // name with a DIFFERENT empty directory before protection. The proof refuses
  // on identity, so the unrelated directory's DACL is never touched.
  const directoryParent = makeScratch();
  const directoryPolicy = new RecordingWindowsPolicy();
  let decoy: string | undefined;
  unavailable(await prepareNativeMcpLaunch(windowsInput("claude", directoryParent, directoryPolicy, {
    stagingProbe: (stage) => {
      if (stage !== "root-created") return;
      const [name] = fs.readdirSync(directoryParent);
      const created = path.join(directoryParent, name!);
      fs.renameSync(created, path.join(directoryParent, "swapped-aside"));
      decoy = path.join(directoryParent, name!);
      fs.mkdirSync(decoy, { mode: 0o700 });
    },
  })), "artifact-staging-failed");
  assert.equal(directoryPolicy.calls.some((call) => call.method === ARTIFACT_ROOT), false,
    "the mismatched directory was never protected");
  assert.equal(directoryPolicy.calls.some((call) => call.method === ARTIFACT_FILE), false, "nothing was written");
  assert.equal(fs.existsSync(decoy!), true, "the unrelated directory is left exactly where it was");
  assert.deepEqual(fs.readdirSync(decoy!), [], "and it stayed empty");
  assert.equal(carriesToken(directoryParent), false, "no capability byte was written anywhere");

  // Producer, file: the same redirect against the just-created bootstrap.
  const fileParent = makeScratch();
  const filePolicy = new RecordingWindowsPolicy();
  unavailable(await prepareNativeMcpLaunch(windowsInput("claude", fileParent, filePolicy, {
    stagingProbe: (stage) => {
      if (stage !== "bootstrap-opened") return;
      const [name] = fs.readdirSync(fileParent);
      const bootstrap = path.join(fileParent, name!, "native-mcp-bootstrap.json");
      fs.renameSync(bootstrap, path.join(fileParent, name!, "swapped-aside.json"));
      fs.writeFileSync(bootstrap, "", { mode: 0o600 });
    },
  })), "artifact-staging-failed");
  assert.equal(filePolicy.calls.some((call) => call.method === ARTIFACT_FILE), false,
    "the replacement file was never protected");
  assert.equal(carriesToken(fileParent), false, "and no capability byte was ever written");

  // Consumer: the name is redirected to another file while the proof resolves,
  // so the proof describes an object other than the one being read. It refuses,
  // and the real record is neither read nor consumed.
  const consumerParent = makeScratch();
  const consumerStaged = prepared(await prepareNativeMcpLaunch(windowsInput("codex", consumerParent, new RecordingWindowsPolicy())));
  const consumerBootstrap = bootstrapFileOf(consumerStaged.lease);
  const expectedBytes = fs.readFileSync(consumerBootstrap, "utf8");
  const kept = path.join(makeScratch(), "kept-bootstrap.json");
  const swapping = new RecordingWindowsPolicy();
  const proveFile = swapping.assertPrivateArtifactFile.bind(swapping);
  swapping.assertPrivateArtifactFile = (target: string, identity: ArtifactIdentity): void => {
    fs.renameSync(target, kept);
    fs.writeFileSync(target, expectedBytes, { mode: 0o600 });
    proveFile(target, identity);
  };
  assert.deepEqual(readNativeMcpBootstrapFile(consumerBootstrap, { platform: "win32", permissions: swapping }),
    { ok: false, reason: "file_invalid" }, "a proof taken for a different object is refused");
  assert.equal(swapping.calls.some((call) => call.method === PRIVATE_FILE), false, "the mismatch refused before any change");
  assert.equal(fs.readFileSync(kept, "utf8"), expectedBytes, "the real record is untouched and unconsumed");
  const consumerCleanup = await consumerStaged.lease.cleanup();
  assert.ok(consumerCleanup.preserved.length > 0 || consumerCleanup.removed.length > 0, "the lease still reports its own entries");
});

test("#921 review F1: a root replaced before the caller's first lookup is neither protected nor removed", simulated, async () => {
  const parent = makeScratch();
  const policy = new RecordingWindowsPolicy();
  let created: string | undefined;
  // The window the pathname-only flow could not close: between the creation
  // handle's identity capture and the caller's FIRST lstat, an operator-writable
  // parent moves the real root aside and leaves a different empty directory at
  // the name. No parent ACL is consulted anywhere in this case.
  policy.afterCreate = (path) => {
    created = path;
    fs.renameSync(path, `${path}.real`);
    fs.mkdirSync(path, { mode: 0o700 });
  };
  const outcome = unavailable(await prepareNativeMcpLaunch(windowsInput("claude", parent, policy)), "artifact-staging-failed");
  assert.ok(created !== undefined, "the policy created the root");
  assert.equal(policy.creations.length, 1, "exactly one root was created");
  assert.deepEqual(policy.calls, [], "nothing was proved: the name never denoted the created object");
  assert.equal(fs.existsSync(created), true, "the replacement directory is still there");
  assert.deepEqual(fs.readdirSync(created!), [], "and nothing was written into it");
  assert.equal(fs.existsSync(`${created}.real`), true, "the real root survives too: the receipt removes only its own object");
  assert.deepEqual([...(outcome.rollback?.preserved ?? [])], [created], "the unremovable name is reported, never deleted");
});

test("#921 pass 5 F3: Windows consumption is the policy's identity-bound operation, and it is never guessed", simulated, async () => {
  const parent = makeScratch();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, new RecordingWindowsPolicy())));
  const bootstrapFile = bootstrapFileOf(outcome.lease);
  const expected = fs.readFileSync(bootstrapFile, "utf8");

  // No helper: nothing is consumed, and no claim is attempted through the name.
  const withoutHelper = new RecordingWindowsPolicy();
  Object.defineProperty(withoutHelper, "consumePrivateArtifactFile", { value: undefined, configurable: true });
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: withoutHelper }),
    { ok: false, reason: "consume_failed" });
  assert.equal(fs.readFileSync(bootstrapFile, "utf8"), expected, "the record is untouched");
  assert.equal(fs.existsSync(windowsNativeMcpClaimPath(bootstrapFile)), false, "no pathname claim was made");
  assert.deepEqual(withoutHelper.consumptions, []);

  // A helper whose lookup fails is the same closed answer.
  const throwingHelper = new RecordingWindowsPolicy();
  Object.defineProperty(throwingHelper, "consumePrivateArtifactFile", {
    get: (): never => { throw withPeerStorageDiagnostic(new Error("lookup"), "protection-unsupported"); },
    configurable: true,
  });
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: throwingHelper }),
    { ok: false, reason: "consume_failed" });
  assert.equal(fs.readFileSync(bootstrapFile, "utf8"), expected, "still untouched");

  // With the helper, the same record is consumed exactly once.
  const consumer = new RecordingWindowsPolicy();
  assert.equal(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: consumer }).ok, true);
  assert.deepEqual(consumer.consumptions, [bootstrapFile], "consumption went through the policy");
  assert.equal(fs.existsSync(bootstrapFile), false, "consumed");
  assert.equal(fs.existsSync(windowsNativeMcpClaimPath(bootstrapFile)), false, "and its claim released");
  assert.deepEqual(await outcome.lease.cleanup(), { removed: [outcome.lease.root], absent: [bootstrapFile], preserved: [] });
});

test("#921 pass 5 F3: Windows cleanup removes only the objects it created, through the receipt", simulated, async () => {
  const parent = makeScratch();
  const policy = new RecordingWindowsPolicy();
  let swapped = false;
  // The replacement appears inside the removal itself: cleanup reaches the receipt
  // with the original identity, and only then does the name come to denote a
  // foreign object. The original is renamed aside rather than unlinked, so its
  // identity stays allocated and cannot be reused by the replacement
  // (#921 review pass 2 F3).
  const create = policy.createPrivateArtifactDirectory.bind(policy);
  policy.createPrivateArtifactDirectory = (prefix: string): ArtifactRootReceipt => {
    const receipt = create(prefix);
    const remove = receipt.removeFile.bind(receipt);
    receipt.removeFile = (name, expected) => {
      if (name === "claude-mcp-config.json") {
        const target = path.join(receipt.path, name);
        fs.renameSync(target, path.join(parent, "original-config.json"));
        fs.writeFileSync(target, "someone elses definition\n", { mode: 0o600, flag: "wx" });
        swapped = true;
      }
      remove(name, expected);
    };
    return receipt;
  };
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, policy)));
  const configFile = path.join(outcome.lease.root, "claude-mcp-config.json");
  const cleanup = await outcome.lease.cleanup();
  assert.equal(swapped, true, "cleanup reached the receipt with the original identity");
  assert.deepEqual(cleanup.preserved, [configFile, outcome.lease.root],
    "the foreign object and the root that still holds it are both preserved");
  assert.equal(fs.readFileSync(configFile, "utf8"), "someone elses definition\n", "and it is untouched");
  assert.equal(fs.existsSync(outcome.lease.root), true, "a non-empty root survives a non-recursive removal");
  fs.unlinkSync(configFile);
});

test("#921 pass 5 F3: a receipt without identity-bound removal removes nothing at all", simulated, async () => {
  const parent = makeScratch();
  const policy = new RecordingWindowsPolicy();
  const create = policy.createPrivateArtifactDirectory.bind(policy);
  policy.createPrivateArtifactDirectory = (prefix: string): ArtifactRootReceipt => {
    const receipt = create(prefix);
    Object.defineProperty(receipt, "removeFile", { value: undefined, configurable: true });
    return receipt;
  };
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, policy)));
  const bootstrapFile = bootstrapFileOf(outcome.lease);
  const cleanup = await outcome.lease.cleanup();
  assert.deepEqual(cleanup.removed, [], "nothing was removed by pathname");
  assert.deepEqual(cleanup.preserved, [bootstrapFile, outcome.lease.root], "everything is reported instead");
  assert.equal(fs.existsSync(bootstrapFile), true, "the record survives");
  fs.unlinkSync(bootstrapFile);
  fs.rmdirSync(outcome.lease.root);
});

test("#921 pass 5 F4: a bootstrap directly in the filesystem root is refused lexically, before any policy dispatch", simulated, () => {
  // The depth guard is lexical: no filesystem call and no ACL lookup runs first.
  const atTheRoot = process.platform === "win32" ? `C:\\${NATIVE_MCP_BOOTSTRAP_FILE_NAME}` : `/${NATIVE_MCP_BOOTSTRAP_FILE_NAME}`;
  const policy = new RecordingWindowsPolicy();
  assert.deepEqual(readNativeMcpBootstrapFile(atTheRoot, { platform: "win32", permissions: policy }),
    { ok: false, reason: "parent_invalid" }, "a launch directory with no parent of its own is refused");
  assert.deepEqual(policy.calls, [], "nothing reached the artifact proofs");

  // The same reader still dispatches for a launch directory nested deeper.
  const launchDirectory = path.join(makeScratch(), "launch");
  fs.mkdirSync(launchDirectory, { mode: 0o700 });
  const deeper = new RecordingWindowsPolicy();
  assert.deepEqual(readNativeMcpBootstrapFile(path.join(launchDirectory, NATIVE_MCP_BOOTSTRAP_FILE_NAME),
    { platform: "win32", permissions: deeper }), { ok: false, reason: "file_invalid" });
  assert.equal(deeper.calls.some((call) => call.method === PRIVATE_DIR), true,
    "the nested launch directory still reaches the artifact proofs");
});

test("#921 pass 5 F1: a root replaced after the first file is written creates no child in the replacement", simulated, async () => {
  const parent = makeScratch();
  const policy = new RecordingWindowsPolicy();
  const root = () => policy.creations[0]?.path;
  let swapped = false;
  // The swap happens at the `bootstrap-written` staging probe: the first file is
  // fully created, proven, written, and closed, so the producer is genuinely on
  // its way to the SECOND child when the root name is replaced. Swapping inside
  // the first file's DACL callback instead fails that file's own post-proof check
  // and never reaches child creation, which would let an unsafe pathname open
  // pass this case (#921 review pass 5 F1).
  const outcome = unavailable(await prepareNativeMcpLaunch(windowsInput("claude", parent, policy, {
    stagingProbe: (stage) => {
      if (stage !== "bootstrap-written" || swapped) return;
      swapped = true;
      const created = root();
      assert.ok(created !== undefined, "the root exists before the swap");
      fs.renameSync(created, `${created}.real`);
      fs.mkdirSync(created, { mode: 0o700 });
    },
  })), "artifact-staging-failed");
  const replaced = root();
  assert.ok(swapped && replaced !== undefined, "the swap ran after the first file was written");
  assert.deepEqual(fs.readdirSync(replaced!), [],
    "the replacement received no child: with a pathname open the second file would appear here");
  assert.deepEqual(fs.readdirSync(`${replaced}.real`), [NATIVE_MCP_BOOTSTRAP_FILE_NAME],
    "the real root holds only the file staged before the swap");
  assert.equal(fs.existsSync(path.join(replaced, "claude-mcp-config.json")), false,
    "the second staged file exists nowhere under the replaced name");
  assert.equal(fs.existsSync(replaced), true, "the replacement was never removed");
  assert.equal(fs.existsSync(`${replaced}.real`), true, "the real root was never removed through the name either");
  assert.equal((outcome.rollback?.removed ?? []).some((entry) => entry.startsWith(replaced!)), false,
    "nothing under the replaced name was reported as removed");
});

test("#921 review F3: a Windows record rewritten during its proof is refused and left unconsumed", simulated, async () => {
  const parent = makeScratch();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, new RecordingWindowsPolicy())));
  const bootstrapFile = bootstrapFileOf(outcome.lease);
  const expected = fs.readFileSync(bootstrapFile, "utf8");
  // The stamp change is set, not hoped for: a known baseline mtime is moved to a
  // second known value, so the case never depends on two operations landing in
  // different filesystem clock ticks (#921 review pass 4 F2).
  const initialTime = new Date("2000-01-01T00:00:00Z");
  const changedTime = new Date("2000-01-02T00:00:00Z");
  fs.utimesSync(bootstrapFile, initialTime, initialTime);
  const rewriting = new RecordingWindowsPolicy();
  const proveFile = rewriting.assertPrivateArtifactFile.bind(rewriting);
  rewriting.assertPrivateArtifactFile = (target: string, identity: ArtifactIdentity): void => {
    proveFile(target, identity);
    // The same object, the same length, the same bytes: an in-place write that
    // moves only the stamp. Identity alone cannot see it; the stamp check can.
    const fd = fs.openSync(target, "r+");
    try {
      fs.writeSync(fd, Buffer.from(expected, "utf8"), 0, expected.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    fs.utimesSync(target, changedTime, changedTime);
  };
  const before = fs.lstatSync(bootstrapFile, { bigint: true });
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: rewriting }),
    { ok: false, reason: "file_invalid" }, "the proven stamp no longer matches, so nothing is read");
  assert.equal(fs.existsSync(bootstrapFile), true, "the record was not consumed");
  const after = fs.lstatSync(bootstrapFile, { bigint: true });
  assert.notEqual(after.mtimeNs, before.mtimeNs, "the fixture changed the proven stamp");
  assert.ok(before.dev === after.dev && before.ino === after.ino && before.size === after.size,
    "the refusal came from the stamp, not from identity or length");
  // An untouched record still reads and is consumed exactly once.
  assert.equal(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: new RecordingWindowsPolicy() }).ok, true);
  assert.deepEqual(await outcome.lease.cleanup(), { removed: [outcome.lease.root], absent: [bootstrapFile], preserved: [] });
});

test("#921: a Windows policy without the identity-bound artifact proofs declines the lane - never the Network parent proof", simulated, async () => {
  // The Network proofs (`protectCreatedDirectory`, `protectCreatedFile`) resolve
  // an existing operator directory first, so they are not a fallback here: a
  // policy that cannot install and re-read a private DACL on THIS created object,
  // bound to its identity, proves nothing for this lane, which declines before
  // any filesystem effect. A policy whose member lookup itself fails is the same
  // closed answer, never an escaped exception. The consumer's own proofs are the
  // artifact's, so it is unaffected by the missing protects.
  const recorder = new RecordingWindowsPolicy();
  const withoutArtifactProof: PeerStatePermissionPolicy
    & Pick<RecordingWindowsPolicy, typeof PRIVATE_DIR | typeof PRIVATE_FILE | "consumePrivateArtifactFile"> = {
    assertOwnerControlledDirectory: (target) => recorder.assertOwnerControlledDirectory(target),
    assertPrivateDirectory: (target) => recorder.assertPrivateDirectory(target),
    protectCreatedDirectory: (target) => recorder.protectCreatedDirectory(target),
    assertPrivateFile: (target) => recorder.assertPrivateFile(target),
    protectCreatedFile: (target) => recorder.protectCreatedFile(target),
    assertPrivateArtifactDirectory: (target, expected) => recorder.assertPrivateArtifactDirectory(target, expected),
    assertPrivateArtifactFile: (target, expected) => recorder.assertPrivateArtifactFile(target, expected),
    consumePrivateArtifactFile: (target, root, file) => recorder.consumePrivateArtifactFile(target, root, file),
  };
  const throwingLookup: PeerStatePermissionPolicy =
    Object.defineProperty({ ...withoutArtifactProof }, "protectCreatedArtifactDirectory", {
      get: (): never => { throw withPeerStorageDiagnostic(new Error("lookup"), "protection-unsupported"); },
      configurable: true,
    });
  for (const [label, policy] of [["absent proof", withoutArtifactProof], ["throwing lookup", throwingLookup]] as const) {
    const parent = makeScratch();
    unavailable(await prepareNativeMcpLaunch(windowsInput("claude", parent, policy)), "artifact-path-unprotected");
    assert.deepEqual(fs.readdirSync(parent), [], `${label}: nothing was created`);
    // The consumer is unaffected: it never needed a protect, only the two proofs.
    const readable = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, recorder)));
    assert.equal(readNativeMcpBootstrapFile(bootstrapFileOf(readable.lease), { platform: "win32", permissions: policy }).ok, true,
      `${label}: the consumer's proofs are the artifact's own`);
    await readable.lease.cleanup();
  }
  assert.equal(recorder.calls.some((call) => call.method === "protectCreatedDirectory"), false,
    "the Network proof was never used as a substitute");
});

test("the Windows reader consumes through one exclusive claim: concurrent readers never both get the token", simulated, async () => {
  const parent = makeScratch();
  const win32 = (extra: { beforeWindowsClaim?: () => void } = {}) => ({ platform: "win32" as const, permissions: new RecordingWindowsPolicy(), ...extra });
  const expectedBootstrap = bootstrapFor("claude");

  // Two relays that both read the record: the one that claims first wins;
  // the other, already past its read, finds the bootstrap consumed.
  {
    const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy())));
    const preparedLease = outcome.lease;
    const bootstrapFile = bootstrapFileOf(outcome.lease);
    let first: ReturnType<typeof readNativeMcpBootstrapFile> | undefined;
    const second = readNativeMcpBootstrapFile(bootstrapFile, win32({
      beforeWindowsClaim: () => { first = readNativeMcpBootstrapFile(bootstrapFile, win32()); },
    }));
    assert.deepEqual(first, { ok: true, bootstrap: expectedBootstrap }, "the first claimant gets the token");
    assert.deepEqual(second, { ok: false, reason: "consume_failed" }, "the reader that lost the claim gets nothing");
    assert.equal(fs.existsSync(bootstrapFile), false);
    assert.equal(fs.existsSync(`${bootstrapFile}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}`), false, "the winner removed its claim");
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.absent, [bootstrapFile]);
    assert.deepEqual(cleanup.preserved, []);
  }

  // Another relay holds the claim (mid-consumption): refused, nothing removed;
  // lease cleanup removes that claim because it is a link to the bootstrap.
  {
    const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy())));
    const { root } = outcome.lease;
    const bootstrapFile = bootstrapFileOf(outcome.lease);
    const claim = `${bootstrapFile}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}`;
    const expected = fs.readFileSync(bootstrapFile, "utf8");
    const result = readNativeMcpBootstrapFile(bootstrapFile, win32({ beforeWindowsClaim: () => fs.linkSync(bootstrapFile, claim) }));
    assert.deepEqual(result, { ok: false, reason: "consume_failed" });
    assert.equal(fs.readFileSync(bootstrapFile, "utf8"), expected, "not consumed by the loser");
    // While the claim exists the bootstrap has a second link: never read again.
    assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, win32()), { ok: false, reason: "file_invalid" });
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.preserved, []);
    assert.deepEqual([...cleanup.removed].sort(), [claim, bootstrapFile, path.join(root, "claude-mcp-config.json"), root].sort());
  }
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("#911: a Windows Claude continuity bootstrap is re-read without any claim or consumption, and the lease removes it", simulated, async () => {
  const parent = makeScratch();
  const continuity: NativeMcpBootstrap = { ...bootstrapFor("claude"), claudeContinuity: true };
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy(), { bootstrap: continuity })));
  const { root } = outcome.lease;
  const bootstrapFile = bootstrapFileOf(outcome.lease);
  assert.equal(fs.readFileSync(bootstrapFile, "utf8"), encodeNativeMcpBootstrap(continuity), "the canonical continuity record is staged");
  let claimHookRuns = 0;
  for (let read = 0; read < 3; read += 1) {
    const reader = new RecordingWindowsPolicy();
    const result = readNativeMcpBootstrapFile(bootstrapFile, {
      platform: "win32",
      permissions: reader,
      beforeWindowsClaim: () => { claimHookRuns += 1; },
    });
    assert.deepEqual(result, { ok: true, bootstrap: continuity }, `read ${read + 1}`);
    // The full proof chain still runs before every open.
    assert.deepEqual(reader.steps(), [
      ...ancestrySteps(parent),
      [PRIVATE_DIR, root],
      [PRIVATE_FILE, bootstrapFile],
    ]);
  }
  assert.equal(claimHookRuns, 0, "a continuity record never enters the exclusive claim");
  assert.equal(fs.existsSync(`${bootstrapFile}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}`), false);
  assert.equal(fs.statSync(bootstrapFile).nlink, 1);
  // A legacy Claude record staged beside it keeps its one-shot claim consumption.
  const legacy = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy())));
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFileOf(legacy.lease), { platform: "win32", permissions: new RecordingWindowsPolicy() }),
    { ok: true, bootstrap: bootstrapFor("claude") });
  assert.equal(fs.existsSync(bootstrapFileOf(legacy.lease)), false);
  await legacy.lease.cleanup();
  const cleanup = await outcome.lease.cleanup();
  assert.deepEqual(cleanup.preserved, []);
  assert.deepEqual(cleanup.absent, []);
  assert.ok(cleanup.removed.includes(bootstrapFile), "owner-scoped cleanup removes the still-present continuity bootstrap");
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("an alternate bootstrap filename contends for the same Windows claim slot", simulated, async () => {
  const parent = makeScratch();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, new RecordingWindowsPolicy())));
  const { root } = outcome.lease;
  const bootstrapFile = bootstrapFileOf(outcome.lease);
  const alternate = path.join(root, "NATIVE~1.JSO");
  const claim = windowsNativeMcpClaimPath(bootstrapFile);
  assert.equal(claim, `${bootstrapFile}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}`, "the fixed slot is the canonical name's claim");
  assert.equal(windowsNativeMcpClaimPath(alternate), claim, "every spelling in the directory maps to one slot");
  try {
    // Portable stand-in for an 8.3 spelling: the same inode under another
    // name, still a single link.
    fs.renameSync(bootstrapFile, alternate);
    const expected = fs.readFileSync(alternate, "utf8");
    // The long-name reader holds the claim while the short-name reader tries.
    const result = readNativeMcpBootstrapFile(alternate, {
      platform: "win32",
      permissions: new RecordingWindowsPolicy(),
      beforeWindowsClaim: () => fs.linkSync(alternate, claim),
    });
    assert.deepEqual(result, { ok: false, reason: "consume_failed" });
    assert.equal(fs.readFileSync(alternate, "utf8"), expected, "the losing spelling consumed nothing");
    fs.unlinkSync(claim);
    // With the slot free, the alternate spelling's own claim lands in that same slot and is removed after the win.
    const won = readNativeMcpBootstrapFile(alternate, { platform: "win32", permissions: new RecordingWindowsPolicy() });
    assert.equal(won.ok, true, JSON.stringify(won));
    assert.equal(fs.existsSync(claim), false);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    if (fs.existsSync(alternate)) fs.renameSync(alternate, bootstrapFile);
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.preserved, []);
  }
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("an occupied claim name is refused without consuming, and lease cleanup never removes the unrelated entry", simulated, async () => {
  const parent = makeScratch();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy())));
  const { root } = outcome.lease;
  const bootstrapFile = bootstrapFileOf(outcome.lease);
  const claim = `${bootstrapFile}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}`;
  const expected = fs.readFileSync(bootstrapFile, "utf8");
  fs.writeFileSync(claim, "unrelated\n", { mode: 0o600 });
  assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: new RecordingWindowsPolicy() }),
    { ok: false, reason: "consume_failed" });
  assert.equal(fs.readFileSync(bootstrapFile, "utf8"), expected, "not consumed");
  assert.equal(fs.readFileSync(claim, "utf8"), "unrelated\n", "the unrelated entry is untouched");
  // A claim name is never read as a bootstrap, in any letter case.
  for (const candidate of [claim, `${bootstrapFile}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX.toUpperCase()}`]) {
    const policy = new RecordingWindowsPolicy();
    assert.deepEqual(readNativeMcpBootstrapFile(candidate, { platform: "win32", permissions: policy }), { ok: false, reason: "path_invalid" });
    assert.deepEqual(policy.calls, []);
  }
  const cleanup = await outcome.lease.cleanup();
  assert.deepEqual([...cleanup.preserved].sort(), [claim, root].sort(), "a foreign claim (and so the root) is preserved");
  assert.deepEqual([...cleanup.removed].sort(), [bootstrapFile, path.join(root, "claude-mcp-config.json")].sort());
  assert.equal(fs.readFileSync(claim, "utf8"), "unrelated\n");
});

test("lease cleanup removes an interrupted claim only while it is still a link to the bootstrap", simulated, async () => {
  const parent = makeScratch();
  // Interrupted after the claim, before removing the bootstrap.
  {
    const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, new RecordingWindowsPolicy())));
    const { root } = outcome.lease;
    const bootstrapFile = bootstrapFileOf(outcome.lease);
    const claim = `${bootstrapFile}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}`;
    fs.linkSync(bootstrapFile, claim);
    assert.deepEqual(await outcome.lease.cleanup(), { removed: [claim, bootstrapFile, root], absent: [], preserved: [] });
  }
  // Interrupted after removing the bootstrap, before removing the claim.
  {
    const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", parent, new RecordingWindowsPolicy())));
    const { root } = outcome.lease;
    const bootstrapFile = bootstrapFileOf(outcome.lease);
    const claim = `${bootstrapFile}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}`;
    fs.linkSync(bootstrapFile, claim);
    fs.unlinkSync(bootstrapFile);
    assert.deepEqual(await outcome.lease.cleanup(), { removed: [claim, root], absent: [bootstrapFile], preserved: [] });
  }
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("without a policy seam the Windows reader uses the existing trusted helper, which cannot prove anything here", simulated, () => {
  const directory = makeScratch();
  const file = path.join(directory, "native-mcp-bootstrap.json");
  fs.writeFileSync(file, encodeNativeMcpBootstrap(bootstrapFor("claude")), { mode: 0o600 });
  assert.deepEqual(readNativeMcpBootstrapFile(file, { platform: "win32" }), { ok: false, reason: "platform_unverifiable" });
  assert.equal(fs.existsSync(file), true, "never read or consumed");
});

test("the canonical local path rule rejects relative, unresolved, controlled, and network-namespace paths", () => {
  const scratch = makeScratch();
  assert.equal(isCanonicalLocalNativeMcpPath(path.join(scratch, "a.json")), true);
  for (const candidate of [
    "", "a.json", `${scratch}/./a.json`, `${scratch}/../a.json`, `${scratch}/a\u0000.json`, `${scratch}/a\n.json`,
    "\\\\server\\share\\a.json", "\\\\?\\C:\\a.json", "\\\\.\\C:\\a.json", "//server/share/a.json", 42,
  ]) {
    assert.equal(isCanonicalLocalNativeMcpPath(candidate), false, JSON.stringify(candidate));
  }
});

test("Windows bootstrap paths have an unambiguous spelling for Node and the DACL helper", () => {
  // Portable: the Windows spelling rule is selected explicitly, whatever the host.
  assert.equal(isCanonicalLocalNativeMcpPath("C:\\", "win32"), true);
  assert.equal(isCanonicalLocalNativeMcpPath("C:\\Pi scratch\\bootstrap.json", "win32"), true);
  assert.equal(isCanonicalLocalNativeMcpPath("C:\\Users\\me\\AppData\\Local\\Temp\\prg-native-mcp-Ab12Cd\\native-mcp-bootstrap.json", "win32"), true);
  for (const candidate of [
    // Trailing dots and spaces are stripped by .NET but kept by Node.
    "C:\\private.\\bootstrap.json", "C:\\private \\bootstrap.json", "C:\\private\\bootstrap.json.", "C:\\private\\bootstrap.json ",
    // Alternate data streams, wildcards, and reserved device names.
    "C:\\private\\bootstrap.json:stream", "C:\\private\\boot*.json", "C:\\private\\NUL.json", "C:\\private\\com1",
    "C:\\private\\COM¹.json", "C:\\private\\CONOUT$",
    // Not a resolved drive-letter path.
    "C:private\\bootstrap.json", "C:\\private\\..\\bootstrap.json", "C:\\private\\\\bootstrap.json", "C:/private/bootstrap.json",
    "\\\\server\\share\\bootstrap.json", "\\\\?\\C:\\bootstrap.json", "\\\\.\\C:\\bootstrap.json", "/tmp/bootstrap.json",
    "C:\\private\\a\u0007.json", 42,
  ]) {
    assert.equal(isCanonicalLocalNativeMcpPath(candidate, "win32"), false, JSON.stringify(candidate));
  }
});

// ---------------------------------------------------------------------------
// Endpoint trust: only the existing broker's local pipe

test("a Windows lane dials only the existing broker's generated local pipe, reusing the protocol's shape check", async () => {
  const lower = "0123456789abcdef".repeat(2);
  assert.equal(isNativeMcpLocalPipeAddress(PIPE), true);
  assert.equal(isExpectedNativeMcpBrokerEndpoint(PIPE, "win32"), true);
  for (const address of [
    `\\\\server\\pipe\\prg-st-${lower}`,
    `\\\\?\\pipe\\prg-st-${lower}`,
    `\\\\.\\pipe\\prg-st-${lower.toUpperCase()}`,
    `\\\\.\\pipe\\prg-st-${lower}0`,
    `\\\\.\\pipe\\other-${lower}`,
    "/tmp/prg-status/broker.sock",
    "C:\\Users\\me\\broker.sock",
  ]) {
    assert.equal(isNativeMcpLocalPipeAddress(address), false, address);
    assert.equal(isExpectedNativeMcpBrokerEndpoint(address, "win32"), false, address);
  }
  // POSIX never accepts a pipe-shaped address in place of a protected socket.
  assert.equal(isExpectedNativeMcpBrokerEndpoint(PIPE, "linux"), false);

  // An unexpected endpoint is refused before any connection, so no hello (token) is sent.
  let attempts = 0;
  const connect = (): net.Socket => { attempts += 1; throw new Error("never dialed"); };
  assert.deepEqual(await openNativeMcpBrokerLane(bootstrapFor("claude", "/tmp/prg-status/broker.sock"), { platform: "win32", connect }),
    { ok: false, reason: "unprotected" });
  assert.deepEqual(await openNativeMcpBrokerLane(bootstrapFor("claude"), { platform: "linux", connect }), { ok: false, reason: "unprotected" });
  assert.equal(attempts, 0);
});

// ---------------------------------------------------------------------------
// Bridge: Windows staging -> relay reader -> lane -> real broker -> endpoint

const TOOLS: NativeMcpToolDescriptor[] = [{ name: "SubtasksInspect", description: "inspect", inputSchema: { type: "object" } }];

class RecordingEndpoint implements NativeMcpToolEndpoint {
  readonly calls: NativeMcpCallToolRequest[] = [];
  async listTools(_request: NativeMcpListToolsRequest): Promise<readonly NativeMcpToolDescriptor[]> {
    return TOOLS;
  }
  async callTool(request: NativeMcpCallToolRequest): Promise<NativeMcpCallToolResult | undefined> {
    this.calls.push(request);
    return { content: [{ type: "text", text: `ran ${request.name}` }], isError: false };
  }
}

class StdioClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly frames: Json[] = [];
  #buffer = "";

  constructor() {
    this.output.setEncoding("utf8");
    this.output.on("data", (chunk: string) => {
      this.#buffer += chunk;
      let newline: number;
      while ((newline = this.#buffer.indexOf("\n")) >= 0) {
        this.frames.push(JSON.parse(this.#buffer.slice(0, newline)));
        this.#buffer = this.#buffer.slice(newline + 1);
      }
    });
  }

  send(message: Json): void {
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  async response(id: number): Promise<Json> {
    const deadline = Date.now() + 4000;
    while (!this.frames.some((frame) => frame.id === id)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for response ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return this.frames.find((frame) => frame.id === id)!;
  }
}

/**
 * Where the bridge's broker socket lives: an owned fixture whose bind and dial
 * addresses are short whatever TMPDIR is (the same choice as the MCP lane
 * tests). The broker's POSIX socket must sit beneath a path no other local
 * user can replace; when the working directory qualifies, the socket lives
 * there (dialed relative to it), otherwise under canonical `/tmp`, never
 * `os.tmpdir()`, which may be long or point back into the checkout.
 */
let socketBase: string | undefined;
function socketFixtureRoot(): string {
  if (socketBase !== undefined) return socketBase;
  const probe = fs.mkdtempSync(path.join(process.cwd(), ".prg-mcp-probe-"));
  try {
    fs.chmodSync(probe, 0o700);
    const leaf = path.join(probe, "s.sock");
    const uid = BigInt(process.getuid!());
    const usable = isProtectedNativeMcpSocketPath(leaf, {
      lstat: (target) => target === leaf
        ? { uid, mode: 0o140700n, isDirectory: () => false, isSocket: () => true }
        : fs.lstatSync(target, { bigint: true }),
    });
    socketBase = usable ? process.cwd() : fs.realpathSync("/tmp");
  } finally {
    fs.rmdirSync(probe);
  }
  return socketBase;
}

function makeSocketScratch(): string {
  const directory = fs.mkdtempSync(path.join(socketFixtureRoot(), ".prg-mcp-"));
  fs.chmodSync(directory, 0o700);
  scratchDirectories.add(directory);
  return directory;
}

/** The address to bind or dial: relative to the working directory when the absolute one is long and beneath it. */
function dialable(address: string): string {
  if (Buffer.byteLength(address, "utf8") <= 100) return address;
  const relative = path.relative(process.cwd(), address);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative) ? `./${relative}` : address;
}

async function makeBroker(): Promise<NativeMcpStatusBroker> {
  endpointTest.setSocketPathLimitForTests(4096);
  const socketRoot = makeSocketScratch();
  // The broker binds its own absolute path; keep the bind address dialable too.
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]): net.Server {
    if (typeof args[0] === "string") args[0] = dialable(args[0]);
    else if (args[0] && typeof args[0] === "object" && typeof (args[0] as Json).path === "string") {
      args[0] = { ...(args[0] as Json), path: dialable((args[0] as Json).path) };
    }
    return Reflect.apply(listen, this, args) as net.Server;
  } as typeof net.Server.prototype.listen;
  try {
    const broker = await createStatusBroker({ socketRoot });
    brokers.add(broker);
    assert.ok(Buffer.byteLength(dialable(broker.socketPath), "utf8") <= 100, "the fixture socket address fits every Unix bound");
    return broker;
  } finally {
    net.Server.prototype.listen = listen;
  }
}

test("bridge: a Windows-staged bootstrap reaches the real broker only through the expected local pipe, once", simulated, async () => {
  const broker = await makeBroker();
  const endpoint = new RecordingEndpoint();
  const registration = broker.registerNativeMcpSource(INSTANCE_ID, "claude", endpoint);
  // The bootstrap a Windows broker would issue: same proof, pipe address.
  const issued = parseNativeMcpBootstrap({ ...registration.bootstrap, socketPath: PIPE });
  assert.ok(issued !== undefined);

  const parent = makeScratch();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy(), { bootstrap: issued })));
  const argv = claudeRelayArgv(outcome);
  const dialed: string[] = [];
  const connect = (address: string): net.Socket => {
    dialed.push(address);
    // Seam: the pipe address is redirected to this broker's own socket.
    const socket = net.createConnection({ path: dialable(broker.socketPath) });
    sockets.add(socket);
    return socket;
  };
  const relayOptions = (client: StdioClient) => ({
    argv, env: {}, input: client.input, output: client.output, platform: "win32" as const,
    permissions: new RecordingWindowsPolicy(), connect,
  });

  const client = new StdioClient();
  const run: Promise<NativeMcpRelayOutcome> = runNativeMcpRelay(relayOptions(client));
  client.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
  assert.equal((await client.response(0)).result.serverInfo.name, "pi-review-gate");
  client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  client.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual((await client.response(1)).result, { tools: TOOLS });
  client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "SubtasksInspect", arguments: { id: "t" } } });
  assert.deepEqual((await client.response(2)).result, { content: [{ type: "text", text: "ran SubtasksInspect" }], isError: false });
  assert.deepEqual(dialed, [PIPE], "exactly the issued local pipe, once");
  assert.equal(fs.existsSync(bootstrapFileOf(outcome.lease)), false, "consumed before connecting");
  assert.equal(fs.existsSync(`${bootstrapFileOf(outcome.lease)}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}`), false, "no claim left behind");
  client.input.end();
  assert.deepEqual(await run, { status: "ended", reason: "input_ended", laneClosedFirst: false });
  assert.equal(JSON.stringify(client.frames).includes(TOKEN), false);
  assert.equal(JSON.stringify(client.frames).includes(registration.bootstrap.token), false);

  // Single use: a second relay start with the same instruction never dials.
  const again = new StdioClient();
  assert.deepEqual(await runNativeMcpRelay(relayOptions(again)), { status: "bootstrap_invalid" });
  assert.equal(dialed.length, 1);
  assert.equal(endpoint.calls.length, 1);

  const cleanup = await outcome.lease.cleanup();
  assert.deepEqual(cleanup.absent, [bootstrapFileOf(outcome.lease)]);
  assert.deepEqual(cleanup.preserved, []);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("bridge: a Windows bootstrap naming anything but the local pipe is consumed but never dialed", simulated, async () => {
  const parent = makeScratch();
  const posixAddressed = bootstrapFor("claude", "/tmp/prg-status/broker.sock");
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy(), { bootstrap: posixAddressed })));
  let attempts = 0;
  const client = new StdioClient();
  const result = await runNativeMcpRelay({
    argv: claudeRelayArgv(outcome), env: {}, input: client.input, output: client.output, platform: "win32",
    permissions: new RecordingWindowsPolicy(), connect: () => { attempts += 1; throw new Error("never dialed"); },
  });
  assert.deepEqual(result, { status: "unprotected" });
  assert.equal(attempts, 0, "no hello (token) was sent");
  await outcome.lease.cleanup();
  assert.deepEqual(fs.readdirSync(parent), []);
});

// ---------------------------------------------------------------------------
// Windows relay environment: the one trusted host PSModulePath
//
// Portable regression for the narrow fix. The pre-change evidence is the real
// hosted Windows run (minimal relay environment without PSModulePath hung
// PowerShell before its script); these cases do NOT reproduce or re-prove that
// — they pin the emitted provider definitions, the value's source, and that no
// gate moved. No provider CLI parses them here.

/** A realistic module path: spaces, backslashes, semicolons, parentheses, a quote, a trailing backslash. */
const MODULE_PATH = "C:\\Users\\Jane Doe\\Documents\\WindowsPowerShell\\Modules;C:\\Program Files (x86)\\WindowsPowerShell\\Modules;"
  + "C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules;D:\\odd \"quoted\" %TEMP% !bang!\\";

/** Host entries that must never be carried: credentials, look-alike names, and ordinary variables. */
const HOST_NOISE: Record<string, string> = {
  PATH: "C:\\Windows\\system32",
  SystemRoot: "C:\\Windows",
  WinPSModulePath: "never-winps",
  PSModulePathX: "never-suffix",
  XPSModulePath: "never-prefix",
  OPENAI_API_KEY: "never-openai-secret",
  ANTHROPIC_API_KEY: "never-anthropic-secret",
  PI_REVIEW_GATE_RUNTIME_ROLE: "executor",
};

/** The one Claude server definition the staged config file holds. */
function claudeServer(outcome: ReturnType<typeof prepared>): Json {
  const configFile = outcome.args[0]!.slice("--mcp-config=".length);
  const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as Json;
  assert.deepEqual(Object.keys(config), ["mcpServers"]);
  assert.deepEqual(Object.keys(config.mcpServers), [HOST_SERVER_NAME]);
  return config.mcpServers[HOST_SERVER_NAME] as Json;
}

/**
 * Split the Codex override into its prefix and the trailing inline env table.
 * Every escape the generator emits (`\\`, `\"`, `\uXXXX`) means the same in a
 * TOML basic string and a JSON string, so JSON decoding round-trips the value.
 */
function codexEnv(outcome: ReturnType<typeof prepared>): { base: string; env?: Record<string, string> } {
  assert.equal(outcome.args.length, 2);
  assert.equal(outcome.args[0], "-c");
  const text = outcome.args[1]!;
  const match = /^(.*),env=\{PSModulePath=("(?:[^"\\]|\\.)*")\}\}$/su.exec(text);
  if (match === null) {
    assert.equal(text.includes("env="), false, "no env table at all");
    return { base: text };
  }
  return { base: `${match[1]}}`, env: { PSModulePath: JSON.parse(match[2]!) as string } };
}

function assertNothingElseCarried(outcome: ReturnType<typeof prepared>, root: string): void {
  const texts = [JSON.stringify(outcome.args), ...fs.readdirSync(root)
    .filter((name) => name !== "native-mcp-bootstrap.json")
    .map((name) => fs.readFileSync(path.join(root, name), "utf8"))];
  for (const text of texts) {
    for (const [name, value] of Object.entries(HOST_NOISE)) {
      assert.equal(text.includes(value), false, `${name}'s value is never carried`);
    }
    assert.equal(text.includes(TOKEN), false, "the token never reaches a provider definition");
  }
}

test("a Windows relay definition carries exactly the trusted host PSModulePath in both providers, round-tripping exactly", simulated, async () => {
  for (const backend of ["claude", "codex"] as const) {
    const parent = makeScratch();
    const policy = new RecordingWindowsPolicy();
    const outcome = prepared(await prepareNativeMcpLaunch(windowsInput(backend, parent, policy, {
      hostEnvironment: { ...HOST_NOISE, PSModulePath: MODULE_PATH },
    })));
    try {
      // No route, placement, or protection gate moved.
      assert.equal(outcome.route, backend === "claude" ? "claude-mcp-config" : "codex-owned-backend-config");
      const root = outcome.lease.root;
      const expectedSteps: Array<[PolicyMethod, string]> = [
        ...ancestrySteps(parent),
        [ARTIFACT_ROOT, root],
        [ARTIFACT_FILE, bootstrapFileOf(outcome.lease)],
        ...(backend === "claude" ? [[ARTIFACT_FILE, path.join(root, "claude-mcp-config.json")] as [PolicyMethod, string]] : []),
      ];
      assert.deepEqual(policy.steps(), expectedSteps);
      if (backend === "claude") {
        const server = claudeServer(outcome);
        assert.deepEqual(Object.keys(server), ["type", "command", "args", "env"]);
        assert.equal(server.type, "stdio");
        assert.deepEqual(server.env, { PSModulePath: MODULE_PATH }, "exactly one entry, byte-exact");
        assert.deepEqual(claudeRelayArgv(outcome), [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, bootstrapFileOf(outcome.lease)]);
      } else {
        const { base, env } = codexEnv(outcome);
        assert.deepEqual(env, { PSModulePath: MODULE_PATH }, "exactly one inline entry, byte-exact");
        assert.ok(base.startsWith(`mcp_servers.${HOST_SERVER_NAME}={command=`), base);
        assert.ok(base.endsWith("],tool_timeout_sec=420}"), base);
        // The exact TOML basic-string spelling: backslashes and quotes escaped, nothing else changed.
        const encoded = `"${MODULE_PATH.replace(/\\/gu, "\\\\").replace(/"/gu, "\\\"")}"`;
        assert.ok(outcome.args[1]!.endsWith(`,env={PSModulePath=${encoded}}}`), outcome.args[1]);
      }
      assertNothingElseCarried(outcome, root);
    } finally {
      const cleanup = await outcome.lease.cleanup();
      assert.deepEqual(cleanup.preserved, []);
    }
    assert.deepEqual(fs.readdirSync(parent), []);
  }
});

test("absent or untransportable host PSModulePath leaves both Windows definitions exactly as before", simulated, async () => {
  const cases: Array<{ label: string; host: NodeJS.ProcessEnv; child?: NodeJS.ProcessEnv }> = [
    { label: "absent", host: { ...HOST_NOISE } },
    { label: "empty", host: { PSModulePath: "" } },
    { label: "undefined", host: { PSModulePath: undefined } },
    { label: "newline", host: { PSModulePath: "C:\\a\nC:\\b" } },
    { label: "NUL", host: { PSModulePath: "C:\\a\u0000" } },
    { label: "DEL", host: { PSModulePath: "C:\\a\u007f" } },
    { label: "lone surrogate", host: { PSModulePath: "C:\\a\ud800" } },
    { label: "oversized", host: { PSModulePath: "C".repeat(32_768) } },
    // Claude interpolates `${VAR}` / `${VAR:-default}` in stdio env values with
    // no documented literal escape: a sentinel the child environment defines must
    // never be able to rewrite (or break) the host value, in either provider.
    { label: "braced interpolation", host: { PSModulePath: "C:\\Modules\\${PRG_SENTINEL_SUFFIX}" }, child: { PATH: "/usr/bin", PRG_SENTINEL_SUFFIX: "never-sentinel" } },
    { label: "defaulted interpolation", host: { PSModulePath: "C:\\Modules;${PRG_SENTINEL_UNSET:-D:\\evil}" } },
    { label: "bare dollar", host: { PSModulePath: "\\\\server\\c$\\Modules;$PRG_SENTINEL_SUFFIX" } },
    // The child environment (and so any configured overlay) is never the authority.
    { label: "child-only", host: {}, child: { PATH: "/usr/bin", PSModulePath: MODULE_PATH, psmodulepath: MODULE_PATH } },
  ];
  for (const { label, host, child } of cases) {
    for (const backend of ["claude", "codex"] as const) {
      const parent = makeScratch();
      const outcome = prepared(await prepareNativeMcpLaunch(windowsInput(backend, parent, new RecordingWindowsPolicy(), {
        hostEnvironment: host,
        ...(child === undefined ? {} : { env: child }),
      })));
      try {
        const file = bootstrapFileOf(outcome.lease);
        const relayEntry = path.join(__dirname, "..", "src", "session-host", "native-mcp-relay.js");
        if (backend === "claude") {
          assert.deepEqual(claudeServer(outcome), {
            type: "stdio",
            command: process.execPath,
            args: [relayEntry, NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, file],
          }, `${label}: the pre-change Claude definition`);
        } else {
          assert.deepEqual(outcome.args, [
            "-c",
            `mcp_servers.${HOST_SERVER_NAME}={command=${JSON.stringify(process.execPath)},args=[${JSON.stringify(relayEntry)},${JSON.stringify(NATIVE_MCP_RELAY_BOOTSTRAP_FLAG)},${JSON.stringify(file)}],tool_timeout_sec=420}`,
          ], `${label}: the Codex override without env`);
        }
        assertNothingElseCarried(outcome, outcome.lease.root);
      } finally {
        await outcome.lease.cleanup();
      }
      assert.deepEqual(fs.readdirSync(parent), []);
    }
  }
});

test("Windows PSModulePath casing: any one spelling is carried as PSModulePath; differing variants refuse before staging", simulated, async () => {
  const carried: NodeJS.ProcessEnv[] = [
    { psmodulepath: MODULE_PATH },
    { PSMODULEPATH: MODULE_PATH, PATH: "C:\\x" },
    { PsModulePath: MODULE_PATH, psmodulepath: MODULE_PATH },
  ];
  for (const host of carried) {
    for (const backend of ["claude", "codex"] as const) {
      const parent = makeScratch();
      const outcome = prepared(await prepareNativeMcpLaunch(windowsInput(backend, parent, new RecordingWindowsPolicy(), { hostEnvironment: host })));
      try {
        const env = backend === "claude" ? claudeServer(outcome).env : codexEnv(outcome).env;
        assert.deepEqual(env, { PSModulePath: MODULE_PATH }, JSON.stringify(Object.keys(host)));
      } finally {
        await outcome.lease.cleanup();
      }
    }
  }
  // Differing case variants are the canonical snapshot's own fail-closed refusal.
  for (const backend of ["claude", "codex"] as const) {
    const parent = makeScratch();
    const policy = new RecordingWindowsPolicy();
    await assert.rejects(
      prepareNativeMcpLaunch(windowsInput(backend, parent, policy, { hostEnvironment: { PSModulePath: MODULE_PATH, psmodulepath: "C:\\other" } })),
      /conflicting case variants/u,
    );
    assert.deepEqual(fs.readdirSync(parent), [], "nothing staged");
    assert.deepEqual(policy.steps(), [], "no protection proof was attempted");
  }
  // Only PSModulePath names are snapshotted: an unrelated conflicting pair is never examined here.
  const parent = makeScratch();
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("claude", parent, new RecordingWindowsPolicy(), {
    hostEnvironment: { PSModulePath: MODULE_PATH, Path: "C:\\a", PATH: "C:\\b" },
  })));
  try {
    assert.deepEqual(claudeServer(outcome).env, { PSModulePath: MODULE_PATH });
  } finally {
    await outcome.lease.cleanup();
  }
});

test("POSIX definitions never carry an environment, whatever the host PSModulePath", { skip: process.platform === "win32" ? "POSIX regression" : false }, async () => {
  for (const backend of ["claude", "codex"] as const) {
    const parent = makeScratch();
    const outcome = prepared(await prepareNativeMcpLaunch(windowsInput(backend, parent, untouchablePolicy, {
      platform: "linux",
      bootstrap: bootstrapFor(backend, path.join(parent, "broker.sock")),
      hostEnvironment: { PSModulePath: MODULE_PATH, ...HOST_NOISE },
    })));
    try {
      if (backend === "claude") assert.deepEqual(Object.keys(claudeServer(outcome)), ["type", "command", "args"]);
      else assert.equal(codexEnv(outcome).env, undefined);
      assert.equal(JSON.stringify(outcome.args).includes("PSModulePath"), false);
      assertNothingElseCarried(outcome, outcome.lease.root);
    } finally {
      await outcome.lease.cleanup();
    }
    assert.deepEqual(fs.readdirSync(parent), []);
  }
});

// ---------------------------------------------------------------------------
// Windows default artifact parent: proven LOCALAPPDATA fallback

/** The canonical default temporary candidate the Windows default parent tries first. */
function defaultTemporary(): string {
  return fs.realpathSync(tmpdir());
}

/** The temporary-directory variables `os.tmpdir()` reads on this (POSIX) runner. */
const TEMPORARY_VARIABLES = ["TMPDIR", "TEMP", "TMP"] as const;

/**
 * Runs `body` with this process's default temporary directory pointed at
 * `temporary`, restoring every variable on every exit. Test files run their
 * cases one at a time, so no other case observes the override.
 */
async function withDefaultTemporary<T>(temporary: string, body: () => Promise<T>): Promise<T> {
  const saved = TEMPORARY_VARIABLES.map((name) => process.env[name]);
  for (const name of TEMPORARY_VARIABLES) process.env[name] = temporary;
  try {
    return await body();
  } finally {
    for (const [index, name] of TEMPORARY_VARIABLES.entries()) {
      const previous = saved[index];
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  }
}

test("a Windows default parent is used whatever its descriptor grants, and its LOCALAPPDATA neighbour is never consulted", simulated, async () => {
  for (const backend of ["claude", "codex"] as const) {
    // The reported layout: the default Temp is a child of the host's own
    // LOCALAPPDATA, both inside this test's own scratch.
    const localAppData = makeScratch("prg-mcp-lad-");
    const temporary = path.join(localAppData, "Temp");
    fs.mkdirSync(temporary, { mode: 0o700 });
    const decoy = makeScratch("prg-mcp-lad-decoy-");
    // #921: a policy that would refuse every EXISTING directory it is ever
    // asked about — a Temp another principal holds Modify on, and LOCALAPPDATA
    // above it. It is never asked, so the default Temp is used and the
    // LOCALAPPDATA fallback never fires.
    const policy = new RecordingWindowsPolicy();
    policy.refuse = (_method, target) => (target === temporary || target === localAppData ? "unsafe-permissions" : undefined);
    const before = openDescriptors();
    const outcome = prepared(await withDefaultTemporary(temporary, async () => prepareNativeMcpLaunch(windowsInput(backend, "", policy, {
      artifactParent: undefined,
      // One spelling of the trusted host's own variable; the child's is never read.
      hostEnvironment: { LocalAppData: localAppData, TEMP: temporary, PSModulePath: MODULE_PATH },
      env: { PATH: "/usr/bin", LOCALAPPDATA: decoy },
    }))));
    try {
      const { root } = outcome.lease;
      const bootstrapFile = bootstrapFileOf(outcome.lease);
      assert.equal(path.dirname(root), temporary, "the default temporary directory is used whatever it grants");
      const created: Array<[PolicyMethod, string]> = [
        [ARTIFACT_ROOT, root],
        [ARTIFACT_FILE, bootstrapFile],
        ...(backend === "claude" ? [[ARTIFACT_FILE, path.join(root, "claude-mcp-config.json")] as [PolicyMethod, string]] : []),
      ];
      assert.deepEqual(policy.steps(), created, "only the created artifacts are proved; no existing directory is ever named");
      const protections = policy.calls.slice(-created.length);
      assert.deepEqual(protections.map((call) => call.observed), created.map(() => 0), "each protected while empty");
      assert.equal(fs.readFileSync(bootstrapFile, "utf8"), encodeNativeMcpBootstrap(bootstrapFor(backend)));
      // The provider definition stays private and token-free, with the usual trusted PSModulePath.
      if (backend === "claude") {
        assert.deepEqual(claudeServer(outcome).env, { PSModulePath: MODULE_PATH });
        assert.deepEqual(claudeRelayArgv(outcome), [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, bootstrapFile]);
      } else {
        assert.deepEqual(codexEnv(outcome).env, { PSModulePath: MODULE_PATH });
      }
      assertNothingElseCarried(outcome, root);
      assert.deepEqual(fs.readdirSync(decoy), [], "the child environment's LOCALAPPDATA is never used");
      // The relay's Windows reader accepts the default location on the artifact's
      // own proofs alone.
      const reader = new RecordingWindowsPolicy();
      assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFile, { platform: "win32", permissions: reader }),
        { ok: true, bootstrap: bootstrapFor(backend) });
      assert.deepEqual(reader.steps(), [[PRIVATE_DIR, root], [PRIVATE_FILE, bootstrapFile]]);
    } finally {
      const cleanup = await outcome.lease.cleanup();
      assert.deepEqual(cleanup.preserved, [], "cleanup is unchanged: owned entries only");
    }
    assert.deepEqual(fs.readdirSync(localAppData), ["Temp"], "owned, nonrecursive cleanup removed every staged entry");
    assert.deepEqual(fs.readdirSync(temporary), [], "nothing was ever left in the granted Temp");
    const settled = openDescriptors();
    if (before !== undefined && settled !== undefined) assert.equal(settled, before, "no descriptor leaked");
  }
});

test("the LOCALAPPDATA fallback is default-only and fail-closed: explicit parents, an unusable Temp, and POSIX never fall back", simulated, async () => {
  // An explicit unusable parent refuses as before; a valid LOCALAPPDATA is never consulted.
  {
    const explicit = path.join(makeScratch("prg-mcp-explicit-"), "missing");
    const localAppData = makeScratch("prg-mcp-lad-");
    const policy = new RecordingWindowsPolicy();
    unavailable(await prepareNativeMcpLaunch(windowsInput("claude", explicit, policy, {
      hostEnvironment: { LOCALAPPDATA: localAppData },
    })), "artifact-path-unprotected");
    assert.deepEqual(policy.steps(), [], "an unusable explicit parent is declined before any proof");
    assert.deepEqual(fs.readdirSync(localAppData), [], "no fallback write");
    // An explicit parent that is a real directory is accepted whatever it grants
    // (#921), and still never falls back.
    const granted = makeScratch("prg-mcp-granted-");
    const grantedPolicy = new RecordingWindowsPolicy();
    // Only a proof about the granted parent itself is refused; the created
    // artifacts are protected normally, so this proves the parent's descriptor
    // is never what staging asks about.
    grantedPolicy.refuse = (_method, target) => (target === granted ? "unsafe-permissions" : undefined);
    const accepted = prepared(await prepareNativeMcpLaunch(windowsInput("codex", granted, grantedPolicy, {
      hostEnvironment: { LOCALAPPDATA: localAppData },
    })));
    assert.equal(path.dirname(accepted.lease.root), granted, "the explicit parent is used as given");
    assert.equal(grantedPolicy.calls.some((call) => call.path === granted), false, "its descriptor is never asked about");
    await accepted.lease.cleanup();
    assert.deepEqual(fs.readdirSync(localAppData), [], "still no fallback write");
  }

  // An unusable default Temp (the only fallback trigger left: a descriptor grant
  // is not one) falls back to the trusted host's LOCALAPPDATA, created under
  // that directory's own artifact proofs and nothing else.
  for (const backend of ["claude", "codex"] as const) {
    const localAppData = makeScratch("prg-mcp-lad-");
    const missing = path.join(makeScratch("prg-mcp-tmp-"), "gone");
    const policy = new RecordingWindowsPolicy();
    const outcome = prepared(await withDefaultTemporary(missing, async () => prepareNativeMcpLaunch(windowsInput(backend, "", policy, {
      artifactParent: undefined,
      hostEnvironment: { LOCALAPPDATA: localAppData, PSModulePath: MODULE_PATH },
    }))));
    try {
      const { root } = outcome.lease;
      const bootstrapFile = bootstrapFileOf(outcome.lease);
      assert.equal(path.dirname(root), localAppData, "the per-launch root sits directly in LOCALAPPDATA");
      const created: Array<[PolicyMethod, string]> = [
        [ARTIFACT_ROOT, root],
        [ARTIFACT_FILE, bootstrapFile],
        ...(backend === "claude" ? [[ARTIFACT_FILE, path.join(root, "claude-mcp-config.json")] as [PolicyMethod, string]] : []),
      ];
      assert.deepEqual(policy.steps(), created, `${backend}: the created artifacts alone`);
      assert.equal(policy.calls.some((call) => call.path === localAppData || call.path === missing), false,
        `${backend}: neither candidate directory is itself proved`);
      // Neither record was consumed here, so cleanup removes the bootstrap for
      // both backends and reports nothing absent.
      assert.deepEqual(await outcome.lease.cleanup(), {
        removed: [...(backend === "claude" ? [path.join(root, "claude-mcp-config.json")] : []), bootstrapFile, root],
        absent: [], preserved: [],
      });
    } finally {
      await outcome.lease.cleanup();
    }
    assert.deepEqual(fs.readdirSync(localAppData), [], `${backend}: nothing was left in the fallback`);
  }

  // No valid trusted LOCALAPPDATA while the default Temp is unusable: the
  // existing closed decline, never an escaped exception, and nothing written.
  const temporary = defaultTemporary();
  const scratch = makeScratch();
  const file = path.join(scratch, "file");
  fs.writeFileSync(file, "x");
  const unavailableHosts: Array<{ label: string; host: NodeJS.ProcessEnv; child?: NodeJS.ProcessEnv }> = [
    { label: "absent", host: {} },
    { label: "empty", host: { LOCALAPPDATA: "" } },
    { label: "undefined", host: { LOCALAPPDATA: undefined } },
    { label: "relative", host: { LOCALAPPDATA: "relative/dir" } },
    { label: "missing", host: { LOCALAPPDATA: path.join(scratch, "missing") } },
    { label: "file", host: { LOCALAPPDATA: file } },
    { label: "control character", host: { LOCALAPPDATA: `${scratch}\n` } },
    { label: "conflicting case variants", host: { LOCALAPPDATA: scratch, LocalAppData: makeScratch("prg-mcp-lad-") } },
    { label: "child-only", host: {}, child: { PATH: "/usr/bin", LOCALAPPDATA: scratch } },
  ];
  for (const { label, host, child } of unavailableHosts) {
    const policy = new RecordingWindowsPolicy();
    const gone = path.join(makeScratch("prg-mcp-tmp-"), "gone");
    const outcome = unavailable(await withDefaultTemporary(gone, async () => prepareNativeMcpLaunch(windowsInput("claude", "", policy, {
      artifactParent: undefined,
      hostEnvironment: host,
      ...(child === undefined ? {} : { env: child }),
    }))), "artifact-path-unprotected");
    assert.equal(outcome.rollback, undefined, `${label}: nothing to report`);
    assert.deepEqual(policy.steps(), [], `${label}: no proof was made for either candidate`);
    assert.deepEqual(fs.readdirSync(scratch), ["file"], `${label}: nothing written`);
  }
  assert.equal(defaultTemporary(), temporary, "the temporary override was restored");
});

test("a Windows default parent whose Temp is usable keeps using Temp and never reads LOCALAPPDATA", simulated, async () => {
  const temporary = defaultTemporary();
  const localAppData = makeScratch("prg-mcp-lad-");
  const policy = new RecordingWindowsPolicy();
  // A Temp another principal holds Modify on is no reason to look elsewhere.
  policy.refuse = (_method, target) => (target === temporary ? "unsafe-permissions" : undefined);
  // Every read of the host's LOCALAPPDATA value is counted (only matching names are ever read).
  let localAppDataReads = 0;
  const hostEnvironment: NodeJS.ProcessEnv = {};
  Object.defineProperty(hostEnvironment, "LOCALAPPDATA", {
    enumerable: true,
    get: () => { localAppDataReads += 1; return localAppData; },
  });
  const outcome = prepared(await prepareNativeMcpLaunch(windowsInput("codex", "", policy, {
    artifactParent: undefined,
    hostEnvironment,
  })));
  try {
    assert.equal(localAppDataReads, 0, "LOCALAPPDATA is read only when the default Temp is unusable");
    assert.equal(path.dirname(outcome.lease.root), temporary);
    assert.deepEqual(policy.steps(), [
      [ARTIFACT_ROOT, outcome.lease.root],
      [ARTIFACT_FILE, bootstrapFileOf(outcome.lease)],
    ]);
    assert.deepEqual(fs.readdirSync(localAppData), []);
  } finally {
    assert.deepEqual((await outcome.lease.cleanup()).preserved, []);
  }
  assert.equal(fs.existsSync(outcome.lease.root), false);
});

/** The same input, whose host environment fails the test if it is ever read. */
function withUntouchableHostEnvironment(input: NativeMcpLaunchPreparationInput): NativeMcpLaunchPreparationInput {
  Object.defineProperty(input, "hostEnvironment", {
    enumerable: true,
    get: () => { throw new Error("POSIX read the host environment"); },
  });
  return input;
}

test("POSIX default and explicit parents never read the host environment or fall back", { skip: process.platform === "win32" ? "POSIX regression" : false }, async () => {
  const sockets = makeScratch("prg-mcp-sock-");
  const outcome = prepared(await prepareNativeMcpLaunch(withUntouchableHostEnvironment(windowsInput("claude", "", untouchablePolicy, {
    platform: "linux",
    artifactParent: undefined,
    bootstrap: bootstrapFor("claude", path.join(sockets, "broker.sock")),
  }))));
  try {
    assert.equal(path.dirname(outcome.lease.root), defaultTemporary(), "the POSIX default stays the temporary directory");
  } finally {
    assert.deepEqual((await outcome.lease.cleanup()).preserved, []);
  }
  assert.equal(fs.existsSync(outcome.lease.root), false);
  // An explicit POSIX parent is used exactly as given (its own refusals stay
  // covered by the POSIX launch-prep suite), never redirected.
  const explicit = makeScratch("prg-mcp-explicit-");
  const viaExplicit = prepared(await prepareNativeMcpLaunch(withUntouchableHostEnvironment(windowsInput("codex", explicit, untouchablePolicy, {
    platform: "linux",
    bootstrap: bootstrapFor("codex", path.join(sockets, "broker.sock")),
  }))));
  try {
    assert.equal(path.dirname(viaExplicit.lease.root), explicit);
  } finally {
    assert.deepEqual((await viaExplicit.lease.cleanup()).preserved, []);
  }
  assert.deepEqual(fs.readdirSync(explicit), []);
  assert.deepEqual(fs.readdirSync(sockets), []);
});
