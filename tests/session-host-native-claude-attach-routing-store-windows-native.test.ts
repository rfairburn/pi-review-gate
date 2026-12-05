/**
 * Native Windows proofs for the hosted Claude attach route store's explicit
 * Windows storage opt-in (#912 storage foundation).
 *
 * Every case runs the production store against the UNMODIFIED production
 * Windows permission policy (`createPeerStatePermissionPolicy({ platform:
 * "win32" })`, the trusted DACL helper) and real NTFS objects under a fresh
 * owned root that this test creates privately through the shared
 * state-directory creator (a protected DACL at `CreateDirectoryW` time) and
 * removes. Nothing outside that root is modified. Every case skips on other
 * platforms: a non-Windows run proves nothing about NTFS.
 *
 * Fixture parent. The store requires the whole chain from the drive root down
 * to the state root to pass the reviewed ancestry walk with every component's
 * identity and change time stable across each proof, so the owned root is
 * created beneath the first local parent where the unmodified store itself
 * proves a fresh protected probe root (created and removed by this test): the
 * host `LOCALAPPDATA`, else the runner's temporary directory. A temporary
 * directory the production DACL helper writes into on every call can pass the
 * walk alone yet never the store's fence. No candidate proving is a failure,
 * never a skip. Only the policy-seam cases (an observing or refusing staging
 * protection) override one method; every other verdict stays the policy's own.
 * A host whose stock temporary directory the store cannot prove is exercised as
 * its own negative case.
 *
 * Windows acceptance job command:
 *   node --test --test-concurrency=1 --test-timeout=600000 dist-test/tests/session-host-native-claude-attach-routing-store-windows-native.test.js
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import test from "node:test";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachProtectionSupport,
  nativeClaudeAttachRouteFromVerifiedWindowsBytes,
  nativeClaudeAttachRoutePath,
  nativeClaudeAttachSeedPath,
  nativeClaudeAttachWindowsPreSpawnRollbackSupport,
  readNativeClaudeAttachRoute,
  readNativeClaudeAttachRouteForLaunch,
  readNativeClaudeAttachSeed,
  rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachPublicationHooks,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../src/session-host/native-claude-attach-routing-store";
import { proveWindowsNativeMcpAncestry } from "../src/session-host/native-mcp-relay";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import { inspectPeerStateAcl, verifyPrivateAclEvidence } from "../src/session-host/network/peer-state-windows-permissions";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

const IS_WINDOWS = process.platform === "win32";
const native = { skip: IS_WINDOWS ? false : "native NTFS proof requires a Windows host; a POSIX skip is not Windows evidence" };
const AUTHENTICATED_USERS = "S-1-5-11";
const PROVIDER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const PIPE = `\\\\.\\pipe\\prg-st-${"0123456789abcdef".repeat(2)}`;
const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
const NEXT_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
const WORKSPACE = "C:\\work\\project";

const production = (): PeerStatePermissionPolicy => createPeerStatePermissionPolicy({ platform: "win32" });

function icacls(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is unavailable on this Windows host");
  return join(systemRoot, "System32", "icacls.exe");
}

/** Grant Authenticated Users an extra right on one of this test's own objects. */
function broaden(target: string, grant: string): void {
  execFileSync(icacls(), [target, "/grant", `*${AUTHENTICATED_USERS}:${grant}`], { stdio: "ignore", timeout: 30_000, windowsHide: true });
}

let verifiedParent: string | undefined;
/** How each fixture-parent candidate fared, for the round-trip case's diagnostic and the failure message. */
const parentSelection: string[] = [];
const PROBE_LAUNCH_ID = "0123456789abcdef0123456789abcdef";

/**
 * Whether the UNMODIFIED production store proves a fresh protected state root
 * beneath `parent`: a probe root and state root this test creates private at
 * creation, one read-only store call (`absent` is reachable only after the
 * store's complete state-root fence accepted), then removal of exactly that
 * probe root. Returns the store's own verdict. A definite creator `failed`
 * (nothing was created) rejects only this candidate, so the next parent is
 * still tried; an `existing` or `created-unverified` probe path is never
 * adopted or removed and stops the selection (fail closed).
 */
async function storeVerdictBeneath(parent: string): Promise<string> {
  const probe = join(parent, `prg-attach-win-probe-${randomBytes(6).toString("hex")}`);
  const made = creator.createPrivateStateDirectory(probe);
  if (made.outcome === "failed") return `probe creation failed:${made.reason ?? "?"}`;
  if (made.outcome !== "created-protected") {
    return assert.fail(`probe root ${made.outcome} (${made.reason ?? "?"}): neither adopted nor removed`);
  }
  const stateRoot = join(probe, "session-host");
  const madeState = creator.createPrivateStateDirectory(stateRoot);
  if (madeState.outcome !== "created-protected" && madeState.outcome !== "failed") {
    return assert.fail(`probe state root ${madeState.outcome} (${madeState.reason ?? "?"}): neither adopted nor removed; containing probe left in place`);
  }
  try {
    if (madeState.outcome === "failed") return `probe state root creation failed:${madeState.reason ?? "?"}`;
    const read = await readNativeClaudeAttachSeed(stateRoot, PROBE_LAUNCH_ID, {}, storage(production()));
    assert.deepEqual(entries(stateRoot), [], "the probe read wrote nothing");
    return read.status === "absent" ? "absent" : `${read.status}:${"reason" in read ? read.reason : "?"}`;
  } finally {
    // Only the exact directories this probe proved it created, and only while
    // empty: unexpected contents fail the cleanup instead of being deleted.
    if (madeState.outcome === "created-protected") rmdirSync(stateRoot);
    rmdirSync(probe);
    assert.equal(existsSync(probe), false, "the probe root was removed");
  }
}

/**
 * The first local parent beneath which the unmodified production store itself
 * proves a fresh protected state root: the host LOCALAPPDATA, else the runner's
 * temporary directory. The shared ancestry walk alone is not enough: the store's
 * fence also requires every component's identity AND change time to stay stable
 * across each proof, and the production DACL helper (Windows PowerShell)
 * writes into its inherited `%TEMP%` on every call, so a parent that is that
 * temporary directory moves under every proof and the store refuses it
 * (`invalid-state-root`) even where the walk alone proves it. The same-profile
 * LOCALAPPDATA is therefore tried first; either candidate is admitted only on
 * the store's own verdict. No candidate proving is a failure, never a skip.
 */
async function provenParent(): Promise<string> {
  if (verifiedParent !== undefined) return verifiedParent;
  const real = production();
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
    // The walk is a cheap precondition: no probe directory is created beneath a
    // parent whose ancestry is already unprovable.
    const ancestry = proveWindowsNativeMcpAncestry(canonical, real);
    if (ancestry !== "proven") {
      parentSelection.push(`${label}: ancestry ${ancestry}`);
      continue;
    }
    const verdict = await storeVerdictBeneath(canonical);
    parentSelection.push(`${label}: ancestry proven, store ${verdict}`);
    if (verdict === "absent") {
      verifiedParent = canonical;
      return canonical;
    }
  }
  return assert.fail(`no verified local fixture parent: the unmodified store proved a fresh protected root beneath neither LOCALAPPDATA nor the temporary directory (${parentSelection.join("; ")})`);
}

/** Nested fixture paths whose creation was not proven; their containing owned root is retained, never deleted. */
const fixturePathsRequiringPreservation = new Set<string>();

/** A fresh root created private at creation beneath `parent`, removed after the case. */
async function ownedRoot(t: { after(fn: () => void): void }, explicitParent?: string): Promise<string> {
  const parent = explicitParent ?? await provenParent();
  const root = join(parent, `prg-attach-win-${randomBytes(6).toString("hex")}`);
  assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
  t.after(() => {
    const preserve = [...fixturePathsRequiringPreservation].find((path) => path.startsWith(root + sep));
    if (preserve !== undefined) {
      fixturePathsRequiringPreservation.delete(preserve);
      return; // The fixture assertion reported why this tree must be retained.
    }
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false, "the owned root was removed");
  });
  assert.equal(realpathSync.native(root), root, "the owned root is spelled canonically");
  return root;
}

/** A separately protected state directory created private at creation. */
function protectedDirectory(parent: string, name = "session-host"): string {
  const path = join(parent, name);
  createFixtureDirectory(path);
  return path;
}

/**
 * Create one nested fixture directory private at creation. Any outcome other
 * than `created-protected` marks the path so its containing owned root is left
 * in place (never adopted or deleted) and fails the case.
 */
function createFixtureDirectory(path: string): void {
  const made = creator.createPrivateStateDirectory(path);
  if (made.outcome !== "created-protected") {
    fixturePathsRequiringPreservation.add(path);
    assert.fail(`fixture directory ${path}: ${made.outcome} (${made.reason ?? "?"}); containing fixture left in place`);
  }
}

/**
 * The production policy with exactly one staging-protection seam replaced (an
 * observer or a refusal); every other method is the production verdict.
 */
function stagingSeamPolicy(protectCreatedFile: (path: string) => void): PeerStatePermissionPolicy {
  const real = production();
  return {
    assertOwnerControlledDirectory: (path) => real.assertOwnerControlledDirectory(path),
    assertReplacementProtectedAncestor: (path) => real.assertReplacementProtectedAncestor!(path),
    assertPrivateDirectory: (path) => real.assertPrivateDirectory(path),
    assertPrivateFile: (path) => real.assertPrivateFile(path),
    protectCreatedDirectory: (path) => real.protectCreatedDirectory(path),
    protectCreatedFile,
  };
}

function storage(policy: PeerStatePermissionPolicy): NativeClaudeAttachStorageOptions {
  return { windowsPermissions: policy };
}

function routeInput(overrides: Record<string, unknown> = {}): NativeClaudeAttachRouteInput {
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

function nextGeneration(): NativeClaudeAttachRouteInput {
  const input = routeInput();
  return {
    ...input,
    mcpBootstrap: { ...input.mcpBootstrap, generation: NEXT_GENERATION },
    statusBootstrap: { ...input.statusBootstrap, generation: NEXT_GENERATION },
  };
}

function storeDir(stateRoot: string): string {
  return join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
}

function entries(directory: string): string[] {
  return existsSync(directory) ? readdirSync(directory).sort() : [];
}

function seedFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachSeedPath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

function routeFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachRoutePath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

function assertPrivate(target: string, kind: "dir" | "file"): void {
  const observed = inspectPeerStateAcl(target);
  assert.ok(observed !== null, "the native helper must observe this test's own object");
  assert.equal(verifyPrivateAclEvidence(observed.evidence, observed.currentSid, kind), true, `${kind} carries a protected private DACL`);
}

async function createdSeed(stateRoot: string, options: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachSeed> {
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, options);
  assert.equal(created.status, "created", JSON.stringify(created));
  if (created.status !== "created") throw new Error("unreachable");
  return created.seed;
}

/** Bytes and identities of every store entry, to prove a refusal wrote nothing. */
function snapshot(directory: string): Array<[string, string, bigint, bigint]> {
  return entries(directory).map((name) => {
    const path = join(directory, name);
    const stats = lstatSync(path, { bigint: true });
    return [name, stats.isFile() ? readFileSync(path).toString("base64") : "<non-file>", stats.ino, stats.mtimeNs];
  });
}

test("real Windows: production opt-in stays off and the store refuses without an explicit policy", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  assert.equal(nativeClaudeAttachProtectionSupport(), "unverifiable");
  assert.equal(nativeClaudeAttachProtectionSupport("win32", storage(production())), "verifiable");
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot), { status: "refused", reason: "unsupported-platform" });
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot, {}, { windowsPermissions: {} as PeerStatePermissionPolicy }),
    { status: "refused", reason: "unsupported-platform" });
  assert.deepEqual(entries(stateRoot), []);
});

test("real Windows: pre-spawn rollback is unavailable and leaves protected records untouched", native, async (t) => {
  const stateRoot = protectedDirectory(await ownedRoot(t));
  const options = storage(production());
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options),
    { status: "published", revision: 1 });
  const before = snapshot(storeDir(stateRoot));
  assert.deepEqual(nativeClaudeAttachWindowsPreSpawnRollbackSupport(), { status: "refused", reason: "rollback-proof-unavailable" });
  assert.deepEqual(snapshot(storeDir(stateRoot)), before);
});

test("real Windows: a separately protected state root publishes, reloads, and rearms seed and route", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  // The unmodified production policy, end to end.
  const options = storage(production());

  const seed = await createdSeed(stateRoot, options);
  assertPrivate(storeDir(stateRoot), "dir");
  assertPrivate(seedFile(stateRoot, seed), "file");
  assert.equal(lstatSync(seedFile(stateRoot, seed), { bigint: true }).nlink, 1n, "the published seed keeps one name");
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, seed.launchId, {}, options), { status: "loaded", seed });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options), { status: "absent" });

  let stagedPrivately = false;
  const first = await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {
    beforeCommit: (temporary) => {
      assertPrivate(temporary, "file");
      stagedPrivately = true;
    },
  }, options);
  assert.deepEqual(first, { status: "published", revision: 1 });
  assert.equal(stagedPrivately, true);
  assertPrivate(routeFile(stateRoot, seed), "file");

  const loaded = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options);
  assert.equal(loaded.status, "loaded");
  if (loaded.status !== "loaded") throw new Error("unreachable");
  assert.equal(loaded.route.revision, 1);
  assert.equal(loaded.route.workspace, WORKSPACE);
  assert.equal(loaded.route.providerConversationId, PROVIDER_ID);
  assert.equal(loaded.route.ownerConversationId, PROVIDER_ID);
  assert.deepEqual(loaded.route.mcpBootstrap, routeInput().mcpBootstrap);

  // The relay contract: the inherited seed path alone, with the same opt-in.
  const relayed = await readNativeClaudeAttachRoute(seedFile(stateRoot, seed), {}, options);
  assert.deepEqual(relayed, loaded.route);
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)), undefined, "no opt-in, no route");

  // Rearm: one atomic single-entry replacement, never a second route name.
  const second = await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {}, options);
  assert.deepEqual(second, { status: "published", revision: 2 });
  const reloaded = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options);
  assert.equal(reloaded.status === "loaded" ? reloaded.route.mcpBootstrap.generation : undefined, NEXT_GENERATION);
  assert.deepEqual(entries(storeDir(stateRoot)), [`${seed.launchId}.json`, `${seed.launchId}.seed.json`].sort(), "no staging residue");
  t.diagnostic(`verified fixture parent selection: ${parentSelection.join("; ")}`);
});

test("real Windows: a protected state root beneath an unprovable stock temporary directory is refused without writes", native, async (t) => {
  const temporary = realpathSync.native(tmpdir());
  const real = production();
  const ancestry = proveWindowsNativeMcpAncestry(temporary, real);
  if (ancestry === "proven" && await storeVerdictBeneath(temporary) === "absent") {
    // Nothing to refuse here: the unmodified store proves a fresh protected
    // root beneath this runner's temporary directory.
    t.diagnostic("the store proves a protected root beneath the temporary directory on this host; no stock-Temp refusal to exercise");
    return;
  }
  // Either the temporary ancestry lets another principal replace an entry (for
  // example a stock Temp granting write and delete), or the walk alone proves it
  // but the store's stamp-stable fence cannot (the DACL helper's own writes to
  // its inherited `%TEMP%` move that directory's change time under every
  // proof). Either way a state root beneath it is refused even though the root
  // and the state root themselves are privately protected.
  t.diagnostic(`temporary directory ancestry: ${ancestry}`);
  const root = await ownedRoot(t, temporary);
  const stateRoot = protectedDirectory(root);
  assertPrivate(stateRoot, "dir");
  const options = storage(real);
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot, {}, options), { status: "refused", reason: "invalid-state-root" });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, "0123456789abcdef0123456789abcdef", {}, options),
    { status: "unavailable", reason: "invalid-state-root" });
  assert.deepEqual(entries(stateRoot), []);
});

test("real Windows: an ancestor that loses replacement protection mid-call refuses staging, publication, and the read result", native, async (t) => {
  const root = await ownedRoot(t);
  const options = storage(production());

  // Read fence: the ancestor is broadened after the entry check, during the
  // first bounded read, so the read reports nothing.
  const readAncestor = join(root, "read-ancestor");
  mkdirSync(readAncestor);
  const readRoot = protectedDirectory(readAncestor);
  const readSeed = await createdSeed(readRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(readRoot, readSeed, routeInput(), {}, options), { status: "published", revision: 1 });
  let broadenedDuringRead = false;
  const read = await readNativeClaudeAttachRouteForLaunch(readRoot, readSeed.launchId, {
    afterRead: () => {
      if (broadenedDuringRead) return;
      broaden(readAncestor, "(OI)(CI)M");
      broadenedDuringRead = true;
    },
  }, options);
  assert.equal(broadenedDuringRead, true);
  assert.deepEqual(read, { status: "unavailable", reason: "changed-while-reading" });

  // Staging and publication fences: the ancestor is broadened after the entry
  // check and the existing-state validation, before staging.
  const writeAncestor = join(root, "write-ancestor");
  mkdirSync(writeAncestor);
  const writeRoot = protectedDirectory(writeAncestor);
  const writeSeed = await createdSeed(writeRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(writeRoot, writeSeed, routeInput(), {}, options), { status: "published", revision: 1 });
  const before = snapshot(storeDir(writeRoot));
  let broadenedBeforeStaging = false;
  const refused = await writeNativeClaudeAttachRoute(writeRoot, writeSeed, nextGeneration(), {
    beforeStaging: () => {
      broaden(writeAncestor, "(OI)(CI)M");
      broadenedBeforeStaging = true;
    },
    beforeCommit: () => assert.fail("no staging entry may exist under a broadened ancestor"),
  }, options);
  assert.equal(broadenedBeforeStaging, true);
  assert.deepEqual(refused, { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(snapshot(storeDir(writeRoot)), before, "neither staging nor publication happened");
});

test("real Windows: an ancestor DACL change during a retried ancestry proof is refused, never reported as absence", native, async (t) => {
  const root = await ownedRoot(t);
  const ancestor = join(root, "final-ancestor");
  mkdirSync(ancestor);
  const stateRoot = protectedDirectory(ancestor);
  const real = production();
  // Production verdicts throughout; two observers only. While the state root is
  // proven private, an allowed read ACE (still replacement-protected) moves the
  // ancestor's change time, so the state-root fence's recheck of every accepted
  // stamp sees the change and retries the whole fence, whose ancestry walk must
  // prove the ancestor afresh. That proof is the real one, and the ancestor is
  // broadened to Modify before it returns, so the state root itself is refused.
  let armed = false;
  let broadened = false;
  let checksAfterArming = 0;
  const policy: PeerStatePermissionPolicy = {
    assertOwnerControlledDirectory: (path) => real.assertOwnerControlledDirectory(path),
    assertReplacementProtectedAncestor: (path) => {
      real.assertReplacementProtectedAncestor!(path);
      if (!armed || path !== ancestor) return;
      checksAfterArming += 1;
      if (!broadened) {
        broaden(ancestor, "(OI)(CI)M");
        broadened = true;
      }
    },
    assertPrivateDirectory: (path) => {
      real.assertPrivateDirectory(path);
      if (path === stateRoot && !armed) {
        broaden(ancestor, "R");
        armed = true;
      }
    },
    assertPrivateFile: (path) => real.assertPrivateFile(path),
    protectCreatedDirectory: (path) => real.protectCreatedDirectory(path),
    protectCreatedFile: (path) => real.protectCreatedFile(path),
  };
  const read = await readNativeClaudeAttachSeed(stateRoot, "0123456789abcdef0123456789abcdef", {}, storage(policy));
  assert.equal(armed, true);
  assert.equal(broadened, true, "the retried ancestry proof ran and the ancestor changed during it");
  assert.equal(checksAfterArming, 1, "the changed verdict was not accepted; its retry was refused by the real proof");
  assert.deepEqual(read, { status: "unavailable", reason: "invalid-state-root" });
  assert.deepEqual(entries(stateRoot), [], "nothing was created");
});

test("real Windows: a higher ancestor invalidated during the pre-write store-directory proof stops staging before any byte", native, async (t) => {
  const root = await ownedRoot(t);
  const ancestor = join(root, "pre-write-ancestor");
  mkdirSync(ancestor);
  const stateRoot = protectedDirectory(ancestor);
  const directory = storeDir(stateRoot);
  const real = production();
  const options = storage(real);
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options), { status: "published", revision: 1 });
  const committed = routeFile(stateRoot, seed);
  const committedBytes = readFileSync(committed);
  const before = snapshot(directory);

  // Production verdicts throughout; two observers only. The staging entry's own
  // private-file proof arms the fixture, so the next store-directory proof is
  // the one inside the fence immediately before the first byte is written. That
  // proof is the real one and accepts; only after it does this test's own
  // ancestor (above the state root, so its change moves no stamp the target
  // proof looks at) lose replacement protection.
  let armed = false;
  let broadened = false;
  let staging: string | undefined;
  let reachedCommit = false;
  const policy: PeerStatePermissionPolicy = {
    assertOwnerControlledDirectory: (path) => real.assertOwnerControlledDirectory(path),
    assertReplacementProtectedAncestor: (path) => real.assertReplacementProtectedAncestor!(path),
    assertPrivateDirectory: (path) => {
      real.assertPrivateDirectory(path);
      if (armed && !broadened && path === directory) {
        broaden(ancestor, "(OI)(CI)M");
        broadened = true;
      }
    },
    assertPrivateFile: (path) => {
      real.assertPrivateFile(path);
      if (!armed && basename(path).includes(".tmp.")) {
        staging = path;
        armed = true;
      }
    },
    protectCreatedDirectory: (path) => real.protectCreatedDirectory(path),
    protectCreatedFile: (path) => real.protectCreatedFile(path),
  };
  const refused = await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {
    beforeCommit: () => {
      reachedCommit = true;
    },
  }, storage(policy));
  assert.equal(armed, true, "the staging entry was proven private");
  assert.equal(broadened, true, "the pre-write store-directory proof ran and accepted before the ancestor changed");
  assert.equal(reachedCommit, false, "staging stopped at the pre-write fence");
  assert.deepEqual(refused, { status: "failed", reason: "publication-failed" });

  // Cleanup is conservative: with the ancestry no longer provable the store
  // cannot prove the staging name is still its own, so it leaves it — empty.
  // The committed route is exactly the prior one.
  assert.ok(staging !== undefined);
  const residue = entries(directory).filter((name) => !before.some(([kept]) => kept === name));
  assert.deepEqual(residue, [basename(staging)], "only this call's own staging entry remains");
  const retained = join(directory, residue[0]!);
  const stats = lstatSync(retained, { bigint: true });
  assert.equal(stats.isFile() && !stats.isSymbolicLink(), true);
  assert.equal(stats.size, 0n, "no secret byte was written to the staging entry");
  unlinkSync(retained);
  assert.deepEqual(readFileSync(committed), committedBytes, "the committed route is untouched");
  assert.deepEqual(snapshot(directory), before, "only this call's own empty staging entry was settled");
});

test("real Windows: a replacement private state root is refused even when the original store directory keeps its identity", native, async (t) => {
  const root = await ownedRoot(t);
  const ancestor = join(root, "replacement-ancestor");
  mkdirSync(ancestor);
  const stateRoot = protectedDirectory(ancestor);
  const directory = storeDir(stateRoot);
  const real = production();
  const options = storage(real);
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options), { status: "published", revision: 1 });
  const before = snapshot(directory);
  const storeIdentity = lstatSync(directory, { bigint: true }).ino;

  // Production verdicts throughout; the policy only records which objects it
  // is asked about before and after the swap.
  let swapped = false;
  const beforeSwap: string[] = [];
  const afterSwap: string[] = [];
  const record = (entry: string): void => {
    (swapped ? afterSwap : beforeSwap).push(entry);
  };
  const policy: PeerStatePermissionPolicy = {
    assertOwnerControlledDirectory: (path) => {
      record(`owner:${path}`);
      real.assertOwnerControlledDirectory(path);
    },
    assertReplacementProtectedAncestor: (path) => {
      record(`ancestor:${path}`);
      real.assertReplacementProtectedAncestor!(path);
    },
    assertPrivateDirectory: (path) => {
      record(`dir:${path}`);
      real.assertPrivateDirectory(path);
    },
    assertPrivateFile: (path) => {
      record(`file:${path}`);
      real.assertPrivateFile(path);
    },
    protectCreatedDirectory: (path) => real.protectCreatedDirectory(path),
    protectCreatedFile: (path) => real.protectCreatedFile(path),
  };
  // The read's synchronous prefix proves the state root and the store
  // directory; its first await then separates those proofs from the seed
  // reader's own store-directory fence. In that gap (no descriptor is open) the
  // state root is replaced by another genuinely private directory and the
  // original store directory, keeping its identity, is moved into it.
  const pending = readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, storage(policy));
  assert.ok(beforeSwap.includes(`dir:${stateRoot}`) && beforeSwap.includes(`dir:${directory}`),
    "the original state root and store directory were proven before the swap");
  const displaced = join(ancestor, "displaced-root");
  renameSync(stateRoot, displaced);
  createFixtureDirectory(stateRoot);
  renameSync(join(displaced, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME), directory);
  swapped = true;
  const read = await pending;

  assert.deepEqual(read, { status: "unavailable", reason: "changed-while-reading" });
  assertPrivate(stateRoot, "dir");
  assert.equal(lstatSync(directory, { bigint: true }).ino, storeIdentity, "the store directory kept its identity");
  assert.ok(afterSwap.includes(`dir:${stateRoot}`), "the replacement root was itself proven private");
  assert.equal(afterSwap.includes(`dir:${directory}`), false, "no store-directory proof was accepted under the replacement root");
  assert.equal(afterSwap.some((entry) => entry.startsWith("file:")), false, "no entry was inspected through the replacement root");
  assert.deepEqual(snapshot(directory), before, "nothing was written");
  assert.deepEqual(entries(displaced), [], "the displaced original root holds nothing else");
});

test("real Windows: a seed whose final name loses its private DACL is never returned and never repaired", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const real = production();
  // Production verdicts throughout; the final `.seed.json` name (never the
  // staging name) is broadened immediately before its first private proof.
  let finalChecks = 0;
  let finalPath: string | undefined;
  const policy: PeerStatePermissionPolicy = {
    assertOwnerControlledDirectory: (path) => real.assertOwnerControlledDirectory(path),
    assertReplacementProtectedAncestor: (path) => real.assertReplacementProtectedAncestor!(path),
    assertPrivateDirectory: (path) => real.assertPrivateDirectory(path),
    assertPrivateFile: (path) => {
      if (path.endsWith(".seed.json")) {
        finalChecks += 1;
        if (finalPath === undefined) {
          finalPath = path;
          broaden(path, "(R)");
        }
      }
      real.assertPrivateFile(path);
    },
    protectCreatedDirectory: (path) => real.protectCreatedDirectory(path),
    protectCreatedFile: (path) => real.protectCreatedFile(path),
  };
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, storage(policy));
  assert.deepEqual(created, { status: "failed", reason: "publication-failed" }, "no seed is returned");
  assert.equal(finalChecks, 1, "the final name was proven after publication");
  assert.ok(finalPath !== undefined);
  assert.deepEqual(entries(storeDir(stateRoot)), [basename(finalPath)], "the final entry stays; the staging name is gone");
  const stats = lstatSync(finalPath, { bigint: true });
  assert.equal(stats.isFile() && stats.nlink === 1n, true);
  const observed = inspectPeerStateAcl(finalPath);
  assert.ok(observed !== null);
  assert.equal(verifyPrivateAclEvidence(observed.evidence, observed.currentSid, "file"), false, "the broadened entry was not repaired");
  const launchId = basename(finalPath).slice(0, -".seed.json".length);
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, launchId, {}, storage(real)),
    { status: "unavailable", reason: "unsafe-path" });
});

test("real Windows: an untrusted parent, an unprotected state root, a junction, or a non-canonical spelling is refused without writes", native, async (t) => {
  const root = await ownedRoot(t);
  const options = storage(production());

  // A parent that becomes broad: the same state root is accepted while no other
  // principal can replace it, and refused once one can, with nothing written.
  const broad = join(root, "broad");
  mkdirSync(broad);
  const underBroad = protectedDirectory(broad);
  const accepted = await createdSeed(underBroad, options);
  const acceptedEntries = entries(storeDir(underBroad));
  assert.deepEqual(acceptedEntries, [`${accepted.launchId}.seed.json`]);
  broaden(broad, "(OI)(CI)M");
  assert.deepEqual(await createNativeClaudeAttachSeed(underBroad, {}, options), { status: "refused", reason: "invalid-state-root" });
  assert.deepEqual(await readNativeClaudeAttachSeed(underBroad, accepted.launchId, {}, options),
    { status: "unavailable", reason: "invalid-state-root" });
  assert.deepEqual(await writeNativeClaudeAttachRoute(underBroad, accepted, routeInput(), {}, options),
    { status: "refused", reason: "invalid-state-root" });
  assert.deepEqual(entries(storeDir(underBroad)), acceptedEntries);

  // A state root that only inherits privacy (no protected DACL of its own).
  const inherited = join(root, "inherited");
  mkdirSync(inherited);
  assert.deepEqual(await createNativeClaudeAttachSeed(inherited, {}, options), { status: "refused", reason: "invalid-state-root" });
  assert.deepEqual(entries(inherited), []);

  // The real state root reached through a junction, a lower-case drive letter,
  // or a trailing separator: never the store's spelling.
  const stateRoot = protectedDirectory(root);
  const junction = join(root, "junction");
  symlinkSync(stateRoot, junction, "junction");
  const variants = [junction, `${stateRoot[0]!.toLowerCase()}${stateRoot.slice(1)}`, `${stateRoot}\\`];
  for (const variant of variants) {
    assert.deepEqual(await createNativeClaudeAttachSeed(variant, {}, options), { status: "refused", reason: "invalid-state-root" }, variant);
  }
  assert.deepEqual(entries(stateRoot), [], "nothing was written through any alias");
});

test("real Windows: DACL, representation, and junction changes after publication fail closed without writes", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const options = storage(production());
  const directory = storeDir(stateRoot);

  // A broadened route DACL: refused by both readers and never rewritten.
  const broadened = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, broadened, routeInput(), {}, options), { status: "published", revision: 1 });
  broaden(routeFile(stateRoot, broadened), "(R)");
  let before = snapshot(directory);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, broadened.launchId, {}, options),
    { status: "unavailable", reason: "unsafe-path" });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, broadened), {}, options), undefined);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, broadened, nextGeneration(), {}, options),
    { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(snapshot(directory), before, "a refused publication wrote nothing");

  // A second name for the route (hard link): refused while it exists.
  const linked = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, linked, routeInput(), {}, options), { status: "published", revision: 1 });
  const alias = join(root, "route-alias.json");
  linkSync(routeFile(stateRoot, linked), alias);
  before = snapshot(directory);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, linked.launchId, {}, options),
    { status: "unavailable", reason: "unsafe-path" });
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, linked, nextGeneration(), {}, options),
    { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(snapshot(directory), before);
  unlinkSync(alias);
  assert.equal((await readNativeClaudeAttachRouteForLaunch(stateRoot, linked.launchId, {}, options)).status, "loaded");

  // A directory where the route should be: refused, never followed.
  const shaped = await createdSeed(stateRoot, options);
  mkdirSync(routeFile(stateRoot, shaped));
  before = snapshot(directory);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, shaped.launchId, {}, options),
    { status: "unavailable", reason: "unsafe-path" });
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, shaped, routeInput(), {}, options),
    { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(snapshot(directory), before);

  // The store directory swapped for a junction to the real (moved) directory:
  // every entry point refuses and nothing is written through the junction.
  const moved = join(stateRoot, "moved-store");
  renameSync(directory, moved);
  symlinkSync(moved, directory, "junction");
  const movedBefore = snapshot(moved);
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, linked.launchId, {}, options), { status: "unavailable", reason: "unsafe-path" });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, linked.launchId, {}, options),
    { status: "unavailable", reason: "unsafe-path" });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, linked), {}, options), undefined);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, linked, nextGeneration(), {}, options),
    { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot, {}, options), { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(snapshot(moved), movedBefore, "nothing reached the junction target");
  unlinkSync(directory);
  renameSync(moved, directory);

  // A broadened store directory refuses every launch in it.
  broaden(directory, "(OI)(CI)(R)");
  before = snapshot(directory);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, linked.launchId, {}, options),
    { status: "unavailable", reason: "unsafe-path" });
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, linked, nextGeneration(), {}, options),
    { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(snapshot(directory), before);

  // And a broadened state root refuses before the store is consulted.
  broaden(stateRoot, "(R)");
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, linked.launchId, {}, options),
    { status: "unavailable", reason: "invalid-state-root" });
  assert.deepEqual(snapshot(directory), before);
});

test("real Windows: cross-seed mismatch, a forged seed, and a Windows inbox are refused without byte writes", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const real = production();
  const options = storage(real);
  const directory = storeDir(stateRoot);
  const owner = await createdSeed(stateRoot, options);
  const other = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, owner, routeInput(), {}, options), { status: "published", revision: 1 });

  // A private, correctly protected copy of the owner's route under the other
  // launch's route name: bound to another seed, so never that launch's route.
  const planted = routeFile(stateRoot, other);
  const fd = openSync(planted, "wx");
  try {
    assert.equal(fstatSync(fd).size, 0);
    real.protectCreatedFile(planted);
    const bytes = readFileSync(routeFile(stateRoot, owner));
    writeSync(fd, bytes, 0, bytes.length, 0);
  } finally {
    closeSync(fd);
  }
  assertPrivate(planted, "file");
  let before = snapshot(directory);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, other.launchId, {}, options),
    { status: "unavailable", reason: "launch-mismatch" });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, other), {}, options), undefined);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, other, routeInput(), {}, options),
    { status: "refused", reason: "launch-mismatch" });
  assert.deepEqual(snapshot(directory), before, "the mismatched entry was neither replaced nor adopted");

  // A seed object that is not the durable seed (another launch's secret).
  const forged: NativeClaudeAttachSeed = { ...owner, secret: other.secret };
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, forged, nextGeneration(), {}, options),
    { status: "refused", reason: "seed-mismatch" });
  assert.deepEqual(snapshot(directory), before);

  // A Windows route never carries the POSIX-shaped inbox announcement.
  const inbox = { sessionId: PROVIDER_ID, socketPath: "/tmp/prg-claude-inbox.sock", hookToken: "c0ffee".repeat(8) };
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, owner, routeInput({ inbox }), {}, options),
    { status: "refused", reason: "invalid-route" });
  assert.deepEqual(snapshot(directory), before);

  // The owner's own route is still exactly its own.
  before = snapshot(directory);
  const owned = await readNativeClaudeAttachRouteForLaunch(stateRoot, owner.launchId, {}, options);
  assert.equal(owned.status === "loaded" ? owned.route.launchId : undefined, owner.launchId);
  assert.deepEqual(snapshot(directory), before);
});

test("real Windows: a refused staging protection or a replaced staging entry never commits and leaves no secret", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const directory = storeDir(stateRoot);
  // The production policy with an observing staging protection: every staging
  // entry must still be empty when its private DACL is set.
  const sizesAtProtection: number[] = [];
  const options = storage(stagingSeamPolicy((path) => {
    sizesAtProtection.push(statSync(path).size);
    production().protectCreatedFile(path);
  }));
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options), { status: "published", revision: 1 });
  assert.ok(sizesAtProtection.length === 2 && sizesAtProtection.every((size) => size === 0), "every staging entry was protected while empty");
  const before = snapshot(directory);

  // The policy refuses to protect the new staging entry: no byte is written,
  // and the empty entry this call created is removed by its own identity.
  const refusing = stagingSeamPolicy(() => {
    throw new Error("fixture refusal");
  });
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {}, storage(refusing)),
    { status: "failed", reason: "publication-failed" });
  assert.deepEqual(snapshot(directory), before, "no staging residue and no route change");

  // The staging DACL is broadened right after real protection: the store must
  // stop before writing any byte to it, and nothing is published.
  let broadenedAfterProtection = false;
  let stagedBytes: number | undefined;
  const changed = stagingSeamPolicy((path) => {
    production().protectCreatedFile(path);
    broaden(path, "(R)");
    broadenedAfterProtection = true;
  });
  const rejected = await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {
    beforeCommit: (path) => {
      stagedBytes = statSync(path).size;
    },
  }, storage(changed));
  assert.equal(broadenedAfterProtection, true);
  assert.equal(stagedBytes, undefined, "staging stopped before writing to a broadened entry");
  assert.deepEqual(rejected, { status: "failed", reason: "publication-failed" });
  assert.deepEqual(snapshot(directory), before, "the broadened empty staging entry was removed and the route is unchanged");

  // A byte-identical replacement of the staging entry before commit is never
  // committed and never cleaned up as if it were this call's file.
  let replacement: string | undefined;
  const result = await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {
    beforeCommit: (temporary) => {
      const bytes = readFileSync(temporary);
      unlinkSync(temporary);
      const fd = openSync(temporary, "wx");
      try {
        production().protectCreatedFile(temporary);
        writeSync(fd, bytes, 0, bytes.length, 0);
      } finally {
        closeSync(fd);
      }
      replacement = temporary;
    },
  }, options);
  assert.deepEqual(result, { status: "refused", reason: "unsafe-path" });
  assert.ok(replacement !== undefined && existsSync(replacement), "the replacement is left untouched");
  unlinkSync(replacement!);
  assert.deepEqual(snapshot(directory), before);
});
/** Synthetic values only: no real pipe, token, or provider conversation. */
const DAEMON_ENDPOINT = "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox";
const DAEMON_TOKEN = "synthetic-daemon-token-0123456789";
const NEXT_PROVIDER_ID = "6a1f3e2d-4b5c-4d6e-8f70-819a2b3c4d5e";

function daemonInbox(overrides: Record<string, unknown> = {}): NonNullable<NativeClaudeAttachRouteInput["windowsDaemonInbox"]> {
  return { sessionId: PROVIDER_ID, endpoint: DAEMON_ENDPOINT, hookToken: DAEMON_TOKEN, ...overrides } as
    NonNullable<NativeClaudeAttachRouteInput["windowsDaemonInbox"]>;
}

test("real Windows: an exact daemon inbox candidate is restart-readable, kept across a same-UUID rearm, and withheld after a UUID change", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const directory = storeDir(stateRoot);
  const seed = await createdSeed(stateRoot, storage(production()));

  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ windowsDaemonInbox: daemonInbox() }), {},
    storage(production())), { status: "published", revision: 1 });
  assertPrivate(routeFile(stateRoot, seed), "file");
  assert.equal(lstatSync(routeFile(stateRoot, seed), { bigint: true }).nlink, 1n);

  // Restart-readable: a fresh policy instance and a fresh call (no proof reuse)
  // load the exact candidate through the host's typed launch read.
  const restarted = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, storage(production()));
  assert.equal(restarted.status, "loaded");
  if (restarted.status !== "loaded") throw new Error("unreachable");
  assert.deepEqual(restarted.route.windowsDaemonInbox, daemonInbox());
  assert.equal(restarted.route.inbox, undefined, "the POSIX family is never synthesized from the Windows one");
  // Without the explicit opt-in nothing is read.
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
    { status: "unavailable", reason: "unsupported-platform" });
  // The inherited relay projection validates the document but never carries the candidate.
  const relayed = await readNativeClaudeAttachRoute(seedFile(stateRoot, seed), {}, storage(production()));
  assert.ok(relayed !== undefined);
  assert.equal("windowsDaemonInbox" in relayed!, false, "the relay projection withholds the candidate");
  const { windowsDaemonInbox: _stored, ...expectedProjection } = restarted.route;
  assert.deepEqual(relayed, expectedProjection);
  // So does the bounded reader's pure validator over the same protected bytes.
  const projected = nativeClaudeAttachRouteFromVerifiedWindowsBytes(seed.launchId,
    readFileSync(seedFile(stateRoot, seed)), readFileSync(routeFile(stateRoot, seed)));
  assert.deepEqual(projected, expectedProjection);

  // Same-UUID rearm: the store preserves the candidate from the exact protected
  // prior route it replaces; the generation advances and the candidate is kept.
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, seed, nextGeneration(), {},
    storage(production())), { status: "published", revision: 2, windowsDaemonInbox: "preserved" });
  const rearmed = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, storage(production()));
  assert.equal(rearmed.status, "loaded");
  if (rearmed.status !== "loaded") throw new Error("unreachable");
  assert.equal(rearmed.route.revision, 2);
  assert.equal(rearmed.route.statusBootstrap.generation, NEXT_GENERATION);
  assert.equal(rearmed.route.mcpBootstrap.generation, NEXT_GENERATION);
  assert.deepEqual(rearmed.route.windowsDaemonInbox, daemonInbox());

  // A provider UUID change: the store refuses the previous conversation's
  // candidate outright if a caller supplies it, and a preserving rearm withholds it.
  const before = snapshot(directory);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed,
    { ...nextGeneration(), providerConversationId: NEXT_PROVIDER_ID, windowsDaemonInbox: daemonInbox() }, {}, storage(production())),
  { status: "refused", reason: "invalid-route" });
  assert.deepEqual(snapshot(directory), before, "the stale candidate wrote nothing");
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, seed,
    { ...nextGeneration(), providerConversationId: NEXT_PROVIDER_ID }, {}, storage(production())),
  { status: "published", revision: 3, windowsDaemonInbox: "absent" });
  const moved = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, storage(production()));
  assert.equal(moved.status, "loaded");
  if (moved.status !== "loaded") throw new Error("unreachable");
  assert.equal(moved.route.providerConversationId, NEXT_PROVIDER_ID);
  assert.equal(moved.route.windowsDaemonInbox, undefined, "no candidate or UUID is inherited");
  assert.equal(readFileSync(routeFile(stateRoot, seed), "utf8").includes(DAEMON_TOKEN), false, "the stale token left the route");

  // A republish never inherits implicitly: omitting the candidate drops it.
  const other = await createdSeed(stateRoot, storage(production()));
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, other, routeInput({ windowsDaemonInbox: daemonInbox() }), {},
    storage(production())), { status: "published", revision: 1 });
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, other, nextGeneration(), {}, storage(production())),
    { status: "published", revision: 2 });
  const dropped = await readNativeClaudeAttachRouteForLaunch(stateRoot, other.launchId, {}, storage(production()));
  assert.equal(dropped.status === "loaded" ? dropped.route.windowsDaemonInbox : "unloaded", undefined);
  assert.deepEqual(entries(directory), [
    `${other.launchId}.json`, `${other.launchId}.seed.json`, `${seed.launchId}.json`, `${seed.launchId}.seed.json`,
  ].sort(), "no staging residue");
});

test("real Windows: a preserving rearm takes the candidate only from the exact protected route it replaces", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const directory = storeDir(stateRoot);
  const options = storage(production());
  const tokenB = "synthetic-daemon-token-launch-b-9876";

  // The operation is Windows-opt-in only and never accepts a caller candidate.
  const a = await createdSeed(stateRoot, options);
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, a, nextGeneration()),
    { status: "refused", reason: "unsupported-platform" });
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, a,
    { ...nextGeneration(), windowsDaemonInbox: daemonInbox() }, {}, options), { status: "refused", reason: "invalid-route" });
  assert.deepEqual(entries(directory), [`${a.launchId}.seed.json`], "neither refusal wrote anything");

  // Two launches with the SAME workspace, slot, and provider UUID: launch A's
  // candidate never moves into launch B's route, whatever B's caller holds.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, a, routeInput({ windowsDaemonInbox: daemonInbox() }), {}, options),
    { status: "published", revision: 1 });
  const b = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, b, routeInput(), {}, options), { status: "published", revision: 1 });
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, b, nextGeneration(), {}, options),
    { status: "published", revision: 2, windowsDaemonInbox: "absent" });
  const bRoute = await readNativeClaudeAttachRouteForLaunch(stateRoot, b.launchId, {}, options);
  assert.equal(bRoute.status === "loaded" ? bRoute.route.windowsDaemonInbox : "unloaded", undefined);
  assert.equal(readFileSync(routeFile(stateRoot, b), "utf8").includes(DAEMON_TOKEN), false, "A's token never reached B's route");
  // B's own fresh candidate is preserved for B, and A keeps exactly its own.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, b, { ...nextGeneration(), windowsDaemonInbox: daemonInbox({ hookToken: tokenB }) },
    {}, options), { status: "published", revision: 3 });
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, b, routeInput(), {}, options),
    { status: "published", revision: 4, windowsDaemonInbox: "preserved" });
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, a, nextGeneration(), {}, options),
    { status: "published", revision: 2, windowsDaemonInbox: "preserved" });
  const aRoute = await readNativeClaudeAttachRouteForLaunch(stateRoot, a.launchId, {}, options);
  const bAgain = await readNativeClaudeAttachRouteForLaunch(stateRoot, b.launchId, {}, options);
  assert.deepEqual(aRoute.status === "loaded" ? aRoute.route.windowsDaemonInbox : undefined, daemonInbox());
  assert.deepEqual(bAgain.status === "loaded" ? bAgain.route.windowsDaemonInbox : undefined, daemonInbox({ hookToken: tokenB }));

  // An older snapshot never wins: after A's caller read candidate one, a fresh
  // announcement replaced it; the preserving rearm keeps the CURRENT one.
  const staleSnapshot = aRoute.status === "loaded" ? aRoute.route.windowsDaemonInbox : undefined;
  assert.deepEqual(staleSnapshot, daemonInbox());
  const fresher = "synthetic-daemon-token-fresher-0001";
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, a, { ...nextGeneration(), windowsDaemonInbox: daemonInbox({ hookToken: fresher }) },
    {}, options), { status: "published", revision: 3 });
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, a, routeInput(), {}, options),
    { status: "published", revision: 4, windowsDaemonInbox: "preserved" });
  const current = await readNativeClaudeAttachRouteForLaunch(stateRoot, a.launchId, {}, options);
  assert.deepEqual(current.status === "loaded" ? current.route.windowsDaemonInbox : undefined, daemonInbox({ hookToken: fresher }));
  assert.equal(readFileSync(routeFile(stateRoot, a), "utf8").includes(DAEMON_TOKEN), false, "the older candidate was not re-published");

  // A candidate replaced AFTER the preserving rearm read the prior route (the
  // prepared bytes of another valid publication swapped in, DACL kept): the
  // commit fence refuses, and the replacement is neither overwritten nor
  // re-published under the old candidate.
  const replacement = readFileSync(routeFile(stateRoot, a));
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, a, { ...routeInput(), windowsDaemonInbox: daemonInbox() }, {}, options),
    { status: "published", revision: 5 });
  let swapped = false;
  const raced = await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, a, nextGeneration(), {
    beforeCommit: () => {
      writeFileSync(routeFile(stateRoot, a), replacement);
      swapped = true;
    },
  }, options);
  assert.equal(swapped, true);
  assert.deepEqual(raced, { status: "refused", reason: "unsafe-path" });
  assert.equal(readFileSync(routeFile(stateRoot, a)).equals(replacement), true, "the replaced route is left exactly as found");
  assert.deepEqual(entries(directory), [
    `${a.launchId}.json`, `${a.launchId}.seed.json`, `${b.launchId}.json`, `${b.launchId}.seed.json`,
  ].sort(), "no staging residue");
});

test("real Windows: malformed, POSIX-shaped, foreign, tampered, or unprotected daemon inbox candidates refuse without writes", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const directory = storeDir(stateRoot);
  const real = production();
  const options = storage(real);
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ windowsDaemonInbox: daemonInbox() }), {}, options),
    { status: "published", revision: 1 });
  const honest = readFileSync(routeFile(stateRoot, seed));
  const seedBytes = readFileSync(seedFile(stateRoot, seed));
  let before = snapshot(directory);

  // Input refusals: only the established closed LOCAL endpoint, bounded token,
  // and exact canonical session grammar for this route's own UUID.
  const refusedCandidates: unknown[] = [
    daemonInbox({ endpoint: "/tmp/prg-claude-inbox.sock" }),
    daemonInbox({ endpoint: "\\\\.\\pipe\\prg-not-local" }),
    daemonInbox({ endpoint: "\\\\.\\pipe\\local\\prg-lowercase" }),
    daemonInbox({ endpoint: "\\\\.\\pipe\\LOCAL\\a\\b" }),
    daemonInbox({ endpoint: "\\\\.\\pipe\\LOCAL\\trailing." }),
    daemonInbox({ endpoint: `${DAEMON_ENDPOINT}\n` }),
    daemonInbox({ hookToken: "short" }),
    daemonInbox({ hookToken: "has space-0123456789" }),
    daemonInbox({ hookToken: "x".repeat(4097) }),
    daemonInbox({ sessionId: PROVIDER_ID.toUpperCase() }),
    daemonInbox({ sessionId: NEXT_PROVIDER_ID }),
    { endpoint: DAEMON_ENDPOINT, hookToken: DAEMON_TOKEN },
    { ...daemonInbox(), extra: 1 },
    { sessionId: PROVIDER_ID, socketPath: DAEMON_ENDPOINT, hookToken: DAEMON_TOKEN },
  ];
  for (const candidate of refusedCandidates) {
    assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ windowsDaemonInbox: candidate }), {}, options),
      { status: "refused", reason: "invalid-route" });
  }
  // The two inbox families never coexist in one route.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({
    windowsDaemonInbox: daemonInbox(),
    inbox: { sessionId: PROVIDER_ID, socketPath: "/tmp/prg-claude-inbox.sock", hookToken: "c0ffee".repeat(8) },
  }), {}, options), { status: "refused", reason: "invalid-route" });
  // The Windows family requires the canonical lowercase UUID spelling, even
  // when an uppercase route UUID and candidate agree with each other.
  const upper = PROVIDER_ID.toUpperCase();
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({
    providerConversationId: upper, windowsDaemonInbox: daemonInbox({ sessionId: upper }),
  }), {}, options), { status: "refused", reason: "invalid-route" });
  assert.deepEqual(snapshot(directory), before, "no refused candidate wrote anything");

  // Synthetic tamper of the protected document, in place (the private DACL is
  // kept): another valid token breaks integrity, a POSIX-shaped endpoint or an
  // escaped duplicate member is malformed. Every reader refuses, the bounded
  // validator refuses, a republish refuses, and nothing is repaired.
  const honestText = honest.toString("utf8");
  assert.ok(honestText.includes(`"hookToken":"${DAEMON_TOKEN}"`));
  const tampered: Array<[string, string]> = [
    [honestText.replace(DAEMON_TOKEN, "synthetic-daemon-token-replaced00"), "integrity-mismatch"],
    [honestText.replace(JSON.stringify(DAEMON_ENDPOINT), JSON.stringify("/tmp/prg-claude-inbox.sock")), "malformed"],
    [honestText.replace(`"hookToken":"${DAEMON_TOKEN}"`, `"hookToken":"${DAEMON_TOKEN}","\\u0068ookToken":"${DAEMON_TOKEN}"`), "malformed"],
    [honestText.replace(`"endpoint":`, `"socketPath":`), "malformed"],
  ];
  for (const [text, reason] of tampered) {
    assert.notEqual(text, honestText);
    writeFileSync(routeFile(stateRoot, seed), text);
    assertPrivate(routeFile(stateRoot, seed), "file");
    before = snapshot(directory);
    assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options), { status: "unavailable", reason });
    assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed), {}, options), undefined);
    assert.equal(nativeClaudeAttachRouteFromVerifiedWindowsBytes(seed.launchId, seedBytes, Buffer.from(text, "utf8")), undefined);
    assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, { ...nextGeneration(), windowsDaemonInbox: daemonInbox() }, {}, options),
      { status: "refused", reason });
    assert.deepEqual(snapshot(directory), before, "a tampered route is never rewritten");
  }
  writeFileSync(routeFile(stateRoot, seed), honest);
  assert.equal((await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options)).status, "loaded");

  // A foreign route: the owner's protected candidate-bearing route planted
  // under another launch's name is bound to another seed and never adopted.
  const other = await createdSeed(stateRoot, options);
  const planted = routeFile(stateRoot, other);
  const fd = openSync(planted, "wx");
  try {
    real.protectCreatedFile(planted);
    writeSync(fd, honest, 0, honest.length, 0);
  } finally {
    closeSync(fd);
  }
  before = snapshot(directory);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, other.launchId, {}, options),
    { status: "unavailable", reason: "launch-mismatch" });
  assert.equal(nativeClaudeAttachRouteFromVerifiedWindowsBytes(other.launchId, readFileSync(seedFile(stateRoot, other)), honest), undefined);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, other, routeInput({ windowsDaemonInbox: daemonInbox() }), {}, options),
    { status: "refused", reason: "launch-mismatch" });
  assert.deepEqual(snapshot(directory), before);

  // An unprotected (broadened) candidate-bearing route is refused, not repaired.
  broaden(routeFile(stateRoot, seed), "(R)");
  before = snapshot(directory);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options), { status: "unavailable", reason: "unsafe-path" });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed), {}, options), undefined);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, { ...nextGeneration(), windowsDaemonInbox: daemonInbox() }, {}, options),
    { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(snapshot(directory), before);
});
