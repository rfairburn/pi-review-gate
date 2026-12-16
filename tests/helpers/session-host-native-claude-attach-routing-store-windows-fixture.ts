/**
 * Shared fixture for the native Windows proofs of the hosted Claude attach
 * route store's explicit Windows storage opt-in (#912 storage foundation).
 *
 * The proofs are split across the top-level
 * `session-host-native-claude-attach-routing-store-*-windows-native.test.ts`
 * files, each run as its own node:test file process; this module is their one
 * canonical support. Its module-level state (the verified fixture parent, that
 * selection's diagnostic, and the fixture paths requiring preservation) is
 * therefore per process, and every case still creates and removes its own
 * fresh owned root.
 *
 * Every case runs the production store against the UNMODIFIED production
 * Windows permission policy (`createPeerStatePermissionPolicy({ platform:
 * "win32" })`, the trusted DACL helper) and real NTFS objects under a fresh
 * owned root that this test creates privately through the shared
 * state-directory creator (a protected DACL at `CreateDirectoryW` time) and
 * removes. Nothing outside that root is modified. Every Windows DACL proof and
 * the one protection step go through the policy's handle-bound artifact methods
 * (`assertPrivateArtifactDirectory`, `assertPrivateArtifactFile`,
 * `protectCreatedArtifactFile`), each named with the complete identity of an
 * object a descriptor has open, so a case also names another object's identity to
 * prove the helper refuses without mutating either descriptor. Every case skips
 * on other platforms: a non-Windows run proves nothing about NTFS.
 *
 * Fixture parent. The store proves only the objects it owns — its state root,
 * its store directory, and its entries — so the owned root is created beneath
 * the first local parent where the unmodified store itself proves a fresh
 * protected probe root (created and removed by this test): the host
 * `LOCALAPPDATA`, else the runner's temporary directory. No candidate proving is
 * a failure, never a skip. Only the policy-seam cases (an observing or refusing
 * staging protection) override one method; every other verdict stays the
 * policy's own. One case grants a broad modify right on a synthetic parent this
 * test created (never on any real operator-managed directory) to prove that a
 * privately protected state root beneath an operator-style parent works, while
 * unsafe product artifacts under it still refuse.
 *
 * Scratch refusals. Every probe root and every case root registers its own
 * entry with the existing test-scratch refusal helper
 * (scripts/test-scratch-refusal.cjs) BEFORE its allocation is attempted. The
 * entry is resolved only after the exact allocation is confirmed removed, or
 * when the creator positively reports that nothing was created (`failed`). An
 * `existing` or `created-unverified` creation, an ambiguous nested fixture
 * directory, or a removal that throws or leaves the path behind keeps the entry
 * unresolved, so a wrapped run (scripts/test-scratch.cjs) retains its
 * invocation root — which holds a fallback-temp fixture parent — instead of
 * deleting the evidence. Run as a script, this module is the synthetic driver
 * for the wrapped fallback-temp regressions in
 * ../session-host-native-claude-attach-route-windows-relay-native-teardown-windows-native.test.ts.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import nodeTest, { type TestContext, type TestOptions } from "node:test";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachRoutePath,
  nativeClaudeAttachSeedPath,
  readNativeClaudeAttachSeed,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../../src/session-host/native-claude-attach-routing-store";
import type { PeerStatePermissionPolicy, WindowsPrivateArtifactIdentity } from "../../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../../src/session-host/network/peer-state-permissions";
import { inspectPeerStateAcl, verifyPrivateAclEvidence } from "../../src/session-host/network/peer-state-windows-permissions";
import { waitForProcessClose } from "./owned-fixture-root";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};
const { signalCleanupRefusal } = createRequire(__filename)(
  resolve(__dirname, "../../../scripts/test-scratch-refusal.cjs"),
) as { signalCleanupRefusal(reason?: string): () => void };

const IS_WINDOWS = process.platform === "win32";
export const native = { skip: IS_WINDOWS ? false : "native NTFS proof requires a Windows host; a POSIX skip is not Windows evidence" };
const AUTHENTICATED_USERS = "S-1-5-11";
export const PROVIDER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const PIPE = `\\\\.\\pipe\\prg-st-${"0123456789abcdef".repeat(2)}`;
const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
export const NEXT_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
export const WORKSPACE = "C:\\work\\project";

export const production = (): PeerStatePermissionPolicy => createPeerStatePermissionPolicy({ platform: "win32" });

function icacls(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is unavailable on this Windows host");
  return join(systemRoot, "System32", "icacls.exe");
}

/** Grant Authenticated Users an extra right on one of this test's own objects. */
export function broaden(target: string, grant: string): void {
  execFileSync(icacls(), [target, "/grant", `*${AUTHENTICATED_USERS}:${grant}`], { stdio: "ignore", timeout: 30_000, windowsHide: true });
}

let verifiedParent: string | undefined;
/** How each fixture-parent candidate fared, for the round-trip case's diagnostic and the failure message. */
export const parentSelection: string[] = [];
const PROBE_LAUNCH_ID = "0123456789abcdef0123456789abcdef";

/** One fixture directory's identity, recorded only for a canonical real directory. */
export interface FixtureDirectoryIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Confirms `path` is a real, canonically spelled directory and, when
 * `expected` is given, still the exact directory recorded earlier. Shared by
 * both fixture families before any removal; anything else fails, so the
 * caller's refusal stays pending.
 */
export function verifyFixtureDirectory(path: string, expected?: FixtureDirectoryIdentity): FixtureDirectoryIdentity {
  const current = lstatSync(path, { bigint: true });
  assert.ok(current.isDirectory() && !current.isSymbolicLink()
    && (expected === undefined || (current.dev === expected.dev && current.ino === expected.ino))
    && realpathSync.native(path) === path, `fixture ownership unconfirmed: ${path}`);
  return { dev: current.dev, ino: current.ino };
}

/**
 * A strict no-entry lookup: only a lookup that reports the path missing passes.
 * An unreadable path (any other lookup error) or any entry fails, so a creator
 * `failed` or a removal is never taken as absence without this proof.
 */
export function assertFixtureAbsent(path: string): void {
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `fixture path is not confirmed absent: ${path}`);
}

/**
 * Whether the UNMODIFIED production store proves a fresh protected state root
 * beneath `parent`: a probe root and state root this test creates private at
 * creation, one read-only store call (`absent` is reachable only after the
 * store's complete state-root fence accepted), then removal of exactly that
 * probe root. Returns the store's own verdict. A definite creator `failed`
 * (nothing was created) rejects only this candidate, so the next parent is
 * still tried; an `existing` or `created-unverified` probe path is never
 * adopted or removed and stops the selection (fail closed). The probe's
 * scratch refusal is registered before its creation and resolved only by that
 * definite `failed` or by the confirmed removal of exactly this probe.
 */
async function storeVerdictBeneath(parent: string): Promise<string> {
  const probe = join(parent, `prg-attach-win-probe-${randomBytes(6).toString("hex")}`);
  const resolveProbeRefusal = signalCleanupRefusal(`route-store fixture parent probe pending: ${probe}`);
  const made = creator.createPrivateStateDirectory(probe);
  if (made.outcome === "failed") {
    assertFixtureAbsent(probe);
    resolveProbeRefusal();
    return `probe creation failed:${made.reason ?? "?"}`;
  }
  if (made.outcome !== "created-protected") {
    return assert.fail(`probe root ${made.outcome} (${made.reason ?? "?"}): neither adopted nor removed`);
  }
  const probeIdentity = verifyFixtureDirectory(probe);
  const stateRoot = join(probe, "session-host");
  const madeState = creator.createPrivateStateDirectory(stateRoot);
  if (madeState.outcome !== "created-protected" && madeState.outcome !== "failed") {
    return assert.fail(`probe state root ${madeState.outcome} (${madeState.reason ?? "?"}): neither adopted nor removed; containing probe left in place`);
  }
  const stateIdentity = madeState.outcome === "created-protected" ? verifyFixtureDirectory(stateRoot) : undefined;
  try {
    if (madeState.outcome === "failed") return `probe state root creation failed:${madeState.reason ?? "?"}`;
    const read = await readNativeClaudeAttachSeed(stateRoot, PROBE_LAUNCH_ID, {}, storage(production()));
    assert.deepEqual(entries(stateRoot), [], "the probe read wrote nothing");
    return read.status === "absent" ? "absent" : `${read.status}:${"reason" in read ? read.reason : "?"}`;
  } finally {
    // Only the exact directories this probe proved it created (identity and
    // canonical path revalidated after the read's await), and only while empty:
    // unexpected contents or a replacement fail the cleanup instead of being
    // deleted, and only a strict no-entry lookup resolves the refusal.
    verifyFixtureDirectory(probe, probeIdentity);
    if (stateIdentity !== undefined) {
      verifyFixtureDirectory(stateRoot, stateIdentity);
      rmdirSync(stateRoot);
    }
    assertFixtureAbsent(stateRoot);
    verifyFixtureDirectory(probe, probeIdentity);
    rmdirSync(probe);
    assertFixtureAbsent(probe);
    resolveProbeRefusal();
  }
}

/**
 * The first local parent beneath which the unmodified production store itself
 * proves a fresh protected state root: the host LOCALAPPDATA, else the runner's
 * temporary directory. The store consults nothing above its own state root, so a
 * candidate is admitted on the store's own verdict alone; LOCALAPPDATA is still
 * tried first because the production DACL helper (Windows PowerShell) writes into
 * its inherited `%TEMP%` on every call, and a quiet parent keeps each proof
 * stable. No candidate proving is a failure, never a skip.
 */
async function provenParent(): Promise<string> {
  if (verifiedParent !== undefined) return verifiedParent;
  parentSelection.length = 0;
  for (const [label, candidate] of [["LOCALAPPDATA", process.env.LOCALAPPDATA], ["temporary directory", tmpdir()]] as const) {
    if (typeof candidate !== "string" || candidate.length === 0) {
      parentSelection.push(`${label}: unset`);
      continue;
    }
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      parentSelection.push(`${label}: unresolvable`);
      continue;
    }
    const verdict = await storeVerdictBeneath(canonical);
    parentSelection.push(`${label}: store ${verdict}`);
    if (verdict === "absent") {
      verifiedParent = canonical;
      return canonical;
    }
  }
  return assert.fail(`no verified local fixture parent: the unmodified store proved a fresh protected root beneath neither LOCALAPPDATA nor the temporary directory (${parentSelection.join("; ")})`);
}

/**
 * Nested fixture paths whose creation or move is pending or was not proven;
 * their containing owned root is retained, never deleted. Every nested
 * creation and move marks its path(s) here BEFORE its first filesystem
 * operation or ownership check, and clears the mark only once the verified
 * receipt is recorded (or the original receipt transferred), so any exception
 * or ambiguous outcome in between leaves the root and its refusal in place.
 */
const fixturePathsRequiringPreservation = new Set<string>();
/**
 * Case roots whose teardown has not run yet, each with the store operations a
 * case registered against it ({@link trackFixtureOperation}) and the identity
 * receipt of every nested directory the case expressly created beneath it
 * ({@link createFixtureDirectory}, {@link makeFixtureDirectory}, moved only by
 * {@link renameFixtureDirectory}). Product-generated contents (the store
 * directory, its entries, and anything the store creates) are never receipted:
 * they stay opaque. Each such root holds its own unresolved scratch refusal.
 */
interface LiveOwnedRoot {
  readonly operations: Set<Promise<unknown>>;
  readonly directories: Map<string, FixtureDirectoryIdentity>;
}
const liveOwnedRoots = new Map<string, LiveOwnedRoot>();

/** The live owned root strictly containing `path` (or equal to it when `allowRoot`). */
function liveOwnerOf(path: string, allowRoot = false): LiveOwnedRoot | undefined {
  for (const [root, owned] of liveOwnedRoots) {
    if ((allowRoot && path === root) || path.startsWith(root + sep)) return owned;
  }
  return undefined;
}

/**
 * Record the receipt of one nested directory this case expressly created. A
 * path outside every live owned root records its own unresolved refusal.
 */
function recordFixtureDirectory(path: string): void {
  const owner = liveOwnerOf(path);
  if (owner === undefined) {
    signalCleanupRefusal(`route-store nested fixture directory outside any owned root: ${path}`);
    assert.fail(`no live owned fixture root contains ${path}`);
  }
  owner.directories.set(path, verifyFixtureDirectory(path));
}
/** Each tracked case's body, keyed by its test context, settled when the body itself finishes. */
const caseBodies = new WeakMap<object, Promise<void>>();

/**
 * The route-store shards' `test`: an ordinary node:test case (same title and
 * options) whose body is registered before it starts. node:test can run a
 * case's after hooks once it times out without stopping the body's promise, so
 * {@link ownedRoot}'s teardown joins this body, under its existing bounded
 * wait, before any removal or refusal resolution.
 */
export function trackedNativeTest(title: string, options: TestOptions, body: (t: TestContext) => Promise<void>): void {
  void nodeTest(title, options, async (t) => {
    let finish!: () => void;
    caseBodies.set(t, new Promise<void>((resolveBody) => { finish = resolveBody; }));
    try {
      await body(t);
    } finally {
      finish();
    }
  });
}

/**
 * A fresh root created private at creation beneath `parent`, removed after the
 * case. Its scratch refusal is registered before the allocation and resolved
 * only by a definite creator `failed` or the confirmed removal of this root.
 * Teardown stays in retain mode until the created root's canonical spelling and
 * identity are recorded; it then joins the case body (for cases declared with
 * {@link trackedNativeTest}) and every tracked store operation under a
 * bounded wait and revalidates that identity and canonical path immediately
 * before a non-forced recursive removal. An ambiguous creation, an unconfirmed
 * canonical path, a pending operation, a preserved nested path, a missing,
 * replaced, or non-canonical root, an expressly created nested directory that
 * no longer matches its receipt, or a failed removal keeps the refusal.
 */
export async function ownedRoot(t: { after(fn: () => void | Promise<void>): void; readonly signal?: AbortSignal }): Promise<string> {
  const parent = await provenParent();
  // A case canceled while the parent was being proven allocates nothing.
  t.signal?.throwIfAborted();
  const root = join(parent, `prg-attach-win-${randomBytes(6).toString("hex")}`);
  const resolveRootRefusal = signalCleanupRefusal(`route-store fixture root cleanup pending: ${root}`);
  const made = creator.createPrivateStateDirectory(root);
  if (made.outcome === "failed") {
    assertFixtureAbsent(root);
    resolveRootRefusal();
  }
  assert.deepEqual(made, { outcome: "created-protected" });
  const operations = new Set<Promise<unknown>>();
  const directories = new Map<string, FixtureDirectoryIdentity>();
  liveOwnedRoots.set(root, { operations, directories });
  /** Recorded only once canonical ownership is confirmed; until then teardown retains. */
  let identity: { readonly dev: bigint; readonly ino: bigint } | undefined;
  t.after(async () => {
    // The case body first (a timed-out body may still be using the fixture),
    // then every explicitly tracked operation, under one bounded wait.
    const settlement = (caseBodies.get(t) ?? Promise.resolve()).then(() => Promise.allSettled(operations));
    const settled = await waitForProcessClose(settlement);
    liveOwnedRoots.delete(root);
    assert.ok(settled, `the case body or a tracked store operation did not settle; owned root and refusal retained: ${root}`);
    const preserve = [...fixturePathsRequiringPreservation].filter((path) => path.startsWith(root + sep));
    if (preserve.length > 0) {
      for (const path of preserve) fixturePathsRequiringPreservation.delete(path);
      return; // The fixture assertion reported why this tree must be retained; its refusal stays unresolved.
    }
    if (identity === undefined) return; // Canonical ownership was never confirmed (already a failure): retained.
    const current = lstatSync(root, { bigint: true, throwIfNoEntry: false });
    assert.ok(current !== undefined && current.isDirectory() && !current.isSymbolicLink()
      && current.dev === identity.dev && current.ino === identity.ino && realpathSync.native(root) === root,
    `the owned root is missing, replaced, or non-canonical; refusal retained: ${root}`);
    // Every expressly created nested directory must still be the exact
    // directory recorded for its current path before anything is removed.
    for (const [path, receipt] of directories) {
      verifyFixtureDirectory(path, receipt);
    }
    rmSync(root, { recursive: true, force: false });
    assertFixtureAbsent(root);
    resolveRootRefusal();
  });
  assert.equal(realpathSync.native(root), root, "the owned root is spelled canonically");
  const created = lstatSync(root, { bigint: true });
  assert.ok(created.isDirectory() && !created.isSymbolicLink(), "the owned root is a real directory");
  identity = { dev: created.dev, ino: created.ino };
  return root;
}

/**
 * Registers one store operation the case has just started (call it in the
 * same synchronous turn, so where the operation yields is unchanged) with the
 * live owned root that contains `path`. That root's teardown joins it under a
 * bounded wait and retains the root and its refusal if it does not settle. A
 * path outside every live owned root records an unresolved refusal and throws.
 */
export function trackFixtureOperation<T>(path: string, operation: Promise<T>): Promise<T> {
  const owner = liveOwnerOf(path, true);
  if (owner === undefined) {
    signalCleanupRefusal(`route-store operation outside any owned root: ${path}`);
    throw new Error(`no live owned fixture root contains ${path}`);
  }
  owner.operations.add(operation);
  operation.catch(() => undefined);
  return operation;
}

/** A separately protected state directory created private at creation. */
export function protectedDirectory(parent: string, name = "session-host"): string {
  const path = join(parent, name);
  createFixtureDirectory(path);
  return path;
}

/**
 * Create one nested fixture directory private at creation. Any outcome other
 * than `created-protected` marks the path so its containing owned root is left
 * in place (never adopted or deleted), with that root's scratch refusal still
 * unresolved, and fails the case. A path outside every live owned root records
 * its own unresolved refusal instead. A created directory's identity receipt
 * is recorded with its owned root and revalidated before that root's removal.
 */
export function createFixtureDirectory(path: string): void {
  fixturePathsRequiringPreservation.add(path);
  const made = creator.createPrivateStateDirectory(path);
  if (made.outcome !== "created-protected") {
    if (liveOwnerOf(path) === undefined) {
      signalCleanupRefusal(`route-store nested fixture directory outside any owned root: ${path}`);
    }
    assert.fail(`fixture directory ${path}: ${made.outcome} (${made.reason ?? "?"}); containing fixture left in place`);
  }
  recordFixtureDirectory(path);
  fixturePathsRequiringPreservation.delete(path);
}

/**
 * Create one plain (inheriting) nested fixture directory with a non-recursive
 * `mkdirSync` (an existing path throws) and record its identity receipt with
 * its owned root, like {@link createFixtureDirectory}. The path is marked for
 * preservation first and cleared only once its receipt is recorded, so an
 * occupied target or an unverifiable result retains the root and its refusal.
 */
export function makeFixtureDirectory(path: string): void {
  fixturePathsRequiringPreservation.add(path);
  if (liveOwnerOf(path) === undefined) {
    signalCleanupRefusal(`route-store nested fixture directory outside any owned root: ${path}`);
    assert.fail(`no live owned fixture root contains ${path}`);
  }
  mkdirSync(path);
  recordFixtureDirectory(path);
  fixturePathsRequiringPreservation.delete(path);
}

/**
 * The one intentional move of an expressly created nested directory: `from`
 * must still match its receipt, `to` must be a fresh path in the same owned
 * root, and after the rename `to` must be that exact directory. The original
 * receipt (and those of directories it contains) then moves to the new path, so
 * teardown keeps revalidating the original directory rather than adopting
 * whatever later appears at `from`. Both paths are marked for preservation
 * first and cleared only after the transfer, so any mismatch, occupied
 * destination, or failed rename leaves the root and its refusal retained.
 */
export function renameFixtureDirectory(from: string, to: string): void {
  fixturePathsRequiringPreservation.add(from);
  fixturePathsRequiringPreservation.add(to);
  const owner = liveOwnerOf(from);
  const receipt = owner?.directories.get(from);
  assert.ok(owner !== undefined && receipt !== undefined && liveOwnerOf(to) === owner,
    `${from} is not a receipted fixture directory movable to ${to} in the same owned root`);
  verifyFixtureDirectory(from, receipt);
  assertFixtureAbsent(to);
  renameSync(from, to);
  finishFixtureDirectoryMove(from, to, owner, receipt);
}

function finishFixtureDirectoryMove(
  from: string,
  to: string,
  owner: LiveOwnedRoot,
  receipt: FixtureDirectoryIdentity,
): void {
  verifyFixtureDirectory(to, receipt);
  for (const [path, identity] of [...owner.directories]) {
    if (path === from || path.startsWith(from + sep)) {
      owner.directories.delete(path);
      owner.directories.set(to + path.slice(from.length), identity);
    }
  }
  fixturePathsRequiringPreservation.delete(from);
  fixturePathsRequiringPreservation.delete(to);
}

/**
 * #1055 variant for swaps that race a pending route-store read. Because the
 * read now awaits its directory proofs and holds the exact handle open across
 * them, a rename of an ancestor can briefly find the path busy (EPERM) while
 * a proof handle is still open. This retries only the rename itself, yielding
 * to the event loop between attempts so the read can close its handles; every
 * ownership verification and the receipt transfer are exactly those of
 * {@link renameFixtureDirectory}, so a swap that never lands still leaves the
 * root and its refusal retained.
 */
export async function renameFixtureDirectoryWhenMovable(
  from: string,
  to: string,
  attempts = 1000,
  delayMs = 2,
): Promise<void> {
  fixturePathsRequiringPreservation.add(from);
  fixturePathsRequiringPreservation.add(to);
  const owner = liveOwnerOf(from);
  const receipt = owner?.directories.get(from);
  assert.ok(owner !== undefined && receipt !== undefined && liveOwnerOf(to) === owner,
    `${from} is not a receipted fixture directory movable to ${to} in the same owned root`);
  verifyFixtureDirectory(from, receipt);
  assertFixtureAbsent(to);
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== "EPERM" || attempt >= attempts) throw error;
      await new Promise((resolve) => { setTimeout(resolve, delayMs); });
    }
  }
  finishFixtureDirectoryMove(from, to, owner, receipt);
}

/**
 * The production policy with exactly one staging-protection seam replaced (an
 * observer or a refusal) on the handle-bound artifact method; every other method,
 * including the other two artifact methods, stays the production verdict. #1055:
 * the store awaits `protectCreatedArtifactFileAsync` when the policy offers it,
 * so the seam covers both forms and takes effect whichever form the store
 * exercises.
 */
export function stagingSeamPolicy(protectCreatedArtifactFile: (path: string, expected: WindowsPrivateArtifactIdentity) => void): PeerStatePermissionPolicy {
  return {
    ...production(),
    protectCreatedArtifactFile,
    protectCreatedArtifactFileAsync: async (path, expected) => { protectCreatedArtifactFile(path, expected); },
  };
}

export function storage(policy: PeerStatePermissionPolicy): NativeClaudeAttachStorageOptions {
  return { windowsPermissions: policy };
}

export function routeInput(overrides: Record<string, unknown> = {}): NativeClaudeAttachRouteInput {
  return {
    workspace: WORKSPACE,
    slotId: "slot-1",
    providerConversationId: PROVIDER_ID,
    mcpBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, type: "native_mcp_bootstrap", socketPath: PIPE, generation: GENERATION,
      instanceId: "11111111-2222-4333-8444-555555555555", backend: "claude", token: "a".repeat(64),
    },
    statusBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, socketPath: PIPE, generation: GENERATION,
      instanceId: "22222222-3333-4444-8555-666666666666", backend: "claude", token: "b".repeat(64),
    },
    ...overrides,
  } as NativeClaudeAttachRouteInput;
}

export function nextGeneration(): NativeClaudeAttachRouteInput {
  const input = routeInput();
  return {
    ...input,
    mcpBootstrap: { ...input.mcpBootstrap, generation: NEXT_GENERATION },
    statusBootstrap: { ...input.statusBootstrap, generation: NEXT_GENERATION },
  };
}

export function storeDir(stateRoot: string): string {
  return join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
}

export function entries(directory: string): string[] {
  return existsSync(directory) ? readdirSync(directory).sort() : [];
}

export function seedFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachSeedPath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

export function routeFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachRoutePath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

export function assertPrivate(target: string, kind: "dir" | "file"): void {
  const observed = inspectPeerStateAcl(target);
  assert.ok(observed !== null, "the native helper must observe this test's own object");
  assert.equal(verifyPrivateAclEvidence(observed.evidence, observed.currentSid, kind), true, `${kind} carries a protected private DACL`);
}

export async function createdSeed(stateRoot: string, options: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachSeed> {
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, options);
  assert.equal(created.status, "created", JSON.stringify(created));
  if (created.status !== "created") throw new Error("unreachable");
  return created.seed;
}

/** Bytes and identities of every store entry, to prove a refusal wrote nothing. */
export function snapshot(directory: string): Array<[string, string, bigint, bigint]> {
  return entries(directory).map((name) => {
    const path = join(directory, name);
    const stats = lstatSync(path, { bigint: true });
    return [name, stats.isFile() ? readFileSync(path).toString("base64") : "<non-file>", stats.ino, stats.mtimeNs];
  });
}

/** Synthetic values only: no real pipe, token, or provider conversation. */
export const DAEMON_ENDPOINT = "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox";
export const DAEMON_TOKEN = "synthetic-daemon-token-0123456789";
export const NEXT_PROVIDER_ID = "6a1f3e2d-4b5c-4d6e-8f70-819a2b3c4d5e";

export function daemonInbox(overrides: Record<string, unknown> = {}): NonNullable<NativeClaudeAttachRouteInput["windowsDaemonInbox"]> {
  return { sessionId: PROVIDER_ID, endpoint: DAEMON_ENDPOINT, hookToken: DAEMON_TOKEN, ...overrides } as
    NonNullable<NativeClaudeAttachRouteInput["windowsDaemonInbox"]>;
}

/**
 * Synthetic driver for the wrapped fallback-temp regressions (#918 follow-up),
 * run only as `node <this compiled module> wrapped-case clean|retain <sentinel> <content>` beneath
 * scripts/test-scratch.cjs with LOCALAPPDATA unset, so the fixture parent is
 * the wrapper's own temporary directory. It drives the real helper path above
 * (parent probe, owned root, nested fixture directory, teardown) and writes
 * one synthetic sentinel into the owned root. `retain` pre-creates one
 * synthetic nested directory, so the helper's own creation reports it
 * `existing` and the containing root must be retained with its refusal.
 */
async function wrappedCaseDriver(scenario: string | undefined, sentinel: string | undefined, content: string | undefined): Promise<void> {
  if ((scenario !== "clean" && scenario !== "retain") || !sentinel || content === undefined) {
    throw new Error("usage: wrapped-case clean|retain <sentinel> <content>");
  }
  const hooks: Array<() => void | Promise<void>> = [];
  const root = await ownedRoot({ after: (fn) => { hooks.push(fn); } });
  const scratch = process.env.PI_TEST_SCRATCH_ROOT ?? "";
  const scratchIdentity = lstatSync(scratch, { bigint: true });
  process.stdout.write(`SCRATCH=${scratch}\nSCRATCH_ID=${scratchIdentity.dev}:${scratchIdentity.ino}\nROOT=${root}\nPARENT=${parentSelection.join("; ")}\n`);
  writeFileSync(join(root, sentinel), content, { flag: "wx" });
  let failed = false;
  if (scenario === "retain") {
    const ambiguous = join(root, "synthetic-existing");
    mkdirSync(ambiguous);
    try {
      createFixtureDirectory(ambiguous);
    } catch (error) {
      failed = true;
      process.stdout.write(`FIXTURE_REFUSED=${(error instanceof Error ? error.message : String(error)).split("\n")[0]}\n`);
    }
  }
  for (const hook of hooks) await hook();
  process.stdout.write(`ROOT_PRESENT=${existsSync(root)}\n`);
  // This driver starts no asynchronous subprocess; the store's helper processes
  // are synchronous and were joined by the calls that started them.
  process.stdout.write("DESCENDANTS=settled\n");
  if (failed) process.exitCode = 1;
}

/**
 * `held-body` scenario of the same driver: one real {@link trackedNativeTest}
 * case owns a root, writes the sentinel, and then never settles, so node:test
 * times it out (2 s) and runs its after hooks while the body is still pending
 * — the shape of a timed-out case whose store operation is still running. The
 * root's teardown must wait for that body under its bounded settlement wait
 * and then retain the root and leave its refusal pending. The body holds only
 * a bare promise (no handle or subprocess), so nothing outlives the process.
 *
 * Before the timed case is registered, the driver proves the fixture parent
 * once through the real {@link provenParent}: a cold proof (its store probe
 * reads and the Windows PowerShell DACL helper calls) can otherwise consume
 * the case's whole 2 s timeout before {@link ownedRoot} allocates anything,
 * and the timed-out case would report neither SCRATCH nor ROOT and prove
 * nothing. The cache this real proof records is exactly what the timed case's
 * own {@link ownedRoot} call then takes, so the root is still created and
 * aborted on within the timed case. A setup failure rejects before any case
 * or exit evidence is registered, so the driver exits nonzero with no
 * SCRATCH/ROOT marker, sentinel, or settlement claim, and with whatever
 * cleanup its own probe proofs already performed.
 */
async function heldBodyDriver(sentinel: string | undefined, content: string | undefined): Promise<void> {
  if (!sentinel || content === undefined) throw new Error("usage: wrapped-case held-body <sentinel> <content>");
  await provenParent();
  let root: string | undefined;
  process.once("exit", () => {
    writeSync(1, `EXIT_MS=${Number(process.hrtime.bigint()) / 1e6}\nROOT_PRESENT=${root !== undefined && existsSync(root)}\n`);
    // The held body is a bare promise and the store's helper processes are
    // synchronous, so no subprocess of this driver can outlive it.
    writeSync(1, "DESCENDANTS=settled\n");
  });
  trackedNativeTest("synthetic held route-store case body", { timeout: 2_000 }, async (t) => {
    // Registered first, so it runs (and stamps) just before the root's own
    // teardown; node:test does not report that teardown's message for a case
    // that already timed out, so the elapsed wait is the observable evidence.
    t.after(() => { writeSync(1, `TEARDOWN_STARTED_MS=${Number(process.hrtime.bigint()) / 1e6}\n`); });
    root = await ownedRoot(t);
    const scratch = process.env.PI_TEST_SCRATCH_ROOT ?? "";
    const scratchIdentity = lstatSync(scratch, { bigint: true });
    writeSync(1, `\nSCRATCH=${scratch}\nSCRATCH_ID=${scratchIdentity.dev}:${scratchIdentity.ino}\nROOT=${root}\n`);
    writeFileSync(join(root, sentinel), content, { flag: "wx" });
    writeSync(1, "BODY_HELD=true\n");
    await new Promise<void>(() => undefined);
  });
}

if (require.main === module) {
  if (process.argv[2] !== "wrapped-case") throw new Error("usage: wrapped-case clean|retain|held-body <sentinel> <content>");
  if (process.argv[3] === "held-body") void heldBodyDriver(process.argv[4], process.argv[5]).catch((error: unknown) => {
    process.stderr.write(`held route-store driver setup failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
  else void wrappedCaseDriver(process.argv[3], process.argv[4], process.argv[5]).catch((error: unknown) => {
    process.stderr.write(`wrapped route-store driver failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
