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
 * to the state root to pass the reviewed ancestry walk, so the owned root is
 * created beneath the first verified local parent whose ancestry the unmodified
 * policy proves: the runner's temporary directory, else the host
 * `LOCALAPPDATA` (the same proven fallback the Windows native MCP lane uses
 * when a stock `Temp` is too broad). No candidate proving is a failure, never a
 * skip. Only the policy-seam cases (an observing or refusing staging
 * protection) override one method; every other verdict stays the policy's own.
 * A host whose stock temporary directory cannot be proven is exercised as its
 * own negative case.
 *
 * Windows acceptance job command:
 *   node --test --test-concurrency=1 --test-timeout=600000 dist-test/tests/session-host-native-claude-attach-routing-store-windows-native.test.js
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
  writeNativeClaudeAttachRouteWithPublicationFence,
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

/**
 * The first verified local parent whose whole ancestry the unmodified policy
 * proves: the runner's temporary directory, else the host LOCALAPPDATA.
 */
function provenParent(): string {
  if (verifiedParent !== undefined) return verifiedParent;
  const real = production();
  const tried: string[] = [];
  for (const candidate of [tmpdir(), process.env.LOCALAPPDATA]) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      continue;
    }
    const verdict = proveWindowsNativeMcpAncestry(canonical, real);
    tried.push(verdict);
    if (verdict === "proven") {
      verifiedParent = canonical;
      return canonical;
    }
  }
  return assert.fail(`no verified local fixture parent: the unmodified policy proved neither the temporary directory nor LOCALAPPDATA (${tried.join(", ")})`);
}

/** A fresh root created private at creation beneath `parent`, removed after the case. */
function ownedRoot(t: { after(fn: () => void): void }, parent: string = provenParent()): string {
  const root = join(parent, `prg-attach-win-${randomBytes(6).toString("hex")}`);
  assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false, "the owned root was removed");
  });
  assert.equal(realpathSync.native(root), root, "the owned root is spelled canonically");
  return root;
}

/** A separately protected state directory created private at creation. */
function protectedDirectory(parent: string, name = "session-host"): string {
  const path = join(parent, name);
  assert.deepEqual(creator.createPrivateStateDirectory(path), { outcome: "created-protected" });
  return path;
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
  const root = ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  assert.equal(nativeClaudeAttachProtectionSupport(), "unverifiable");
  assert.equal(nativeClaudeAttachProtectionSupport("win32", storage(production())), "verifiable");
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot), { status: "refused", reason: "unsupported-platform" });
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot, {}, { windowsPermissions: {} as PeerStatePermissionPolicy }),
    { status: "refused", reason: "unsupported-platform" });
  assert.deepEqual(entries(stateRoot), []);
});

test("real Windows: pre-spawn rollback is unavailable and leaves protected records untouched", native, async (t) => {
  const stateRoot = protectedDirectory(ownedRoot(t));
  const options = storage(production());
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options),
    { status: "published", revision: 1 });
  const before = snapshot(storeDir(stateRoot));
  assert.deepEqual(nativeClaudeAttachWindowsPreSpawnRollbackSupport(), { status: "refused", reason: "rollback-proof-unavailable" });
  assert.deepEqual(snapshot(storeDir(stateRoot)), before);
});

test("real Windows: a separately protected state root publishes, reloads, and rearms seed and route", native, async (t) => {
  const root = ownedRoot(t);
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
  t.diagnostic(`verified fixture parent: ${provenParent() === realpathSync.native(tmpdir()) ? "temporary directory" : "LOCALAPPDATA"}`);
});

test("real Windows: a protected state root beneath an unprovable stock temporary directory is refused without writes", native, async (t) => {
  const temporary = realpathSync.native(tmpdir());
  const real = production();
  if (proveWindowsNativeMcpAncestry(temporary, real) === "proven") {
    // Nothing to refuse here: this runner's temporary ancestry is provable, and
    // the round-trip case above already runs beneath it.
    t.diagnostic("the temporary directory ancestry is provable on this host; no stock-Temp refusal to exercise");
    return;
  }
  // The temporary ancestry lets another principal replace an entry (for example
  // a stock Temp granting write and delete): a state root beneath it is refused
  // even though the root and the state root themselves are privately protected.
  const root = ownedRoot(t, temporary);
  const stateRoot = protectedDirectory(root);
  assertPrivate(stateRoot, "dir");
  const options = storage(real);
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot, {}, options), { status: "refused", reason: "invalid-state-root" });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, "0123456789abcdef0123456789abcdef", {}, options),
    { status: "unavailable", reason: "invalid-state-root" });
  assert.deepEqual(entries(stateRoot), []);
});

test("real Windows: an ancestor that loses replacement protection mid-call refuses staging, publication, and the read result", native, async (t) => {
  const root = ownedRoot(t);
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
  const root = ownedRoot(t);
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
  const root = ownedRoot(t);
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
  const root = ownedRoot(t);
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
  assert.deepEqual(creator.createPrivateStateDirectory(stateRoot), { outcome: "created-protected" });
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
  const root = ownedRoot(t);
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
  const root = ownedRoot(t);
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
  const root = ownedRoot(t);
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
  const root = ownedRoot(t);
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
  const root = ownedRoot(t);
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

/**
 * The store honors a fence only by claiming the marked launcher's private
 * registration of an initial write (`claimInitialWindowsRouteFence`). These
 * store-level fault-injection cases have no launcher, so each one mocks that
 * claim lookup for its own test only (`t.mock`, restored after the case) to
 * hand a test fence through; one case restores the real lookup and proves an
 * unregistered callable is refused without being invoked.
 */
const launcherModule = require("../src/session-host/native-cli-launch") as typeof import("../src/session-host/native-cli-launch");
const realClaim = launcherModule.claimInitialWindowsRouteFence;
function injectFences(t: { mock: { method: typeof test.mock.method } }): { restore(): void } {
  const mocked = t.mock.method(launcherModule, "claimInitialWindowsRouteFence",
    ((fence: unknown) => (typeof fence === "function" ? fence : undefined)) as typeof realClaim);
  return { restore: () => mocked.mock.restore() };
}

/** The fenced write with `fence` (claimable only under {@link injectFences}). */
function fencedWrite(
  stateRoot: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput, fence: () => boolean,
  hooks: NativeClaudeAttachPublicationHooks = {}, options: NativeClaudeAttachStorageOptions = {},
): ReturnType<typeof writeNativeClaudeAttachRouteWithPublicationFence> {
  return writeNativeClaudeAttachRouteWithPublicationFence(stateRoot, seed, input, fence, hooks, options);
}
const refusedByFence = { status: "refused", reason: "publication-fenced" };

test("real Windows: a publication fence is re-evaluated inside the serialized write before the directory, staging, body write, and commit", native, async (t) => {
  const stateRoot = protectedDirectory(ownedRoot(t));
  const directory = storeDir(stateRoot);
  const options = storage(production());
  const fenced = fencedWrite;
  const injected = injectFences(t);

  // An allowing fence runs at exactly the four storage edges, each after the
  // awaited step (and test hook) before it.
  const seed = await createdSeed(stateRoot, options);
  const order: string[] = [];
  assert.deepEqual(await fenced(stateRoot, seed, routeInput(), () => { order.push("fence"); return true; }, {
    beforeStaging: () => { order.push("beforeStaging"); },
    beforeCommit: () => { order.push("beforeCommit"); },
  }, options), { status: "published", revision: 1 });
  assert.deepEqual(order, ["fence", "beforeStaging", "fence", "fence", "beforeCommit", "fence"],
    "entry, staging create, body write, commit");
  const published = snapshot(directory);

  // Queue turn: while an earlier write for the same route holds the queue the
  // fence is not consulted; a revocation after enqueue refuses at the entry edge.
  {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let allowed = true;
    let calls = 0;
    const holder = writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {
      beforeStaging: async () => {
        await gate;
        throw new Error("synthetic queue holder refusal");
      },
    }, options);
    const queued = fenced(stateRoot, seed, nextGeneration(), () => { calls += 1; return allowed; }, {
      beforeStaging: () => assert.fail("a write refused at its queue turn never reaches staging"),
    }, options);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 0, "the fence waits for this write's queue turn");
    allowed = false;
    open();
    assert.deepEqual(await holder, { status: "failed", reason: "publication-failed" });
    assert.deepEqual(await queued, refusedByFence);
    assert.equal(calls, 1, "refused at the entry edge");
    assert.deepEqual(snapshot(directory), published, "nothing was mutated");
  }

  // Before staging, for a fresh seed's first publication: no staging entry is
  // created and no route exists afterwards.
  {
    const fresh = await createdSeed(stateRoot, options);
    const before = snapshot(directory);
    let allowed = true;
    let calls = 0;
    assert.deepEqual(await fenced(stateRoot, fresh, routeInput(), () => { calls += 1; return allowed; }, {
      beforeStaging: () => { allowed = false; },
      beforeCommit: () => assert.fail("no staging entry is created after a refused fence"),
    }, options), refusedByFence);
    assert.equal(calls, 2, "refused at the staging edge");
    assert.equal(existsSync(routeFile(stateRoot, fresh)), false, "no route was committed");
    assert.deepEqual(snapshot(directory), before, "the seed is untouched and nothing was staged");
  }

  // Before commit: after the staging write and every commit-time identity
  // check. Only this call's own staging entry is removed; the seed stays.
  {
    const fresh = await createdSeed(stateRoot, options);
    const before = snapshot(directory);
    let allowed = true;
    let calls = 0;
    let staged: string | undefined;
    assert.deepEqual(await fenced(stateRoot, fresh, routeInput(), () => { calls += 1; return allowed; }, {
      beforeCommit: (temporary) => {
        assert.equal(existsSync(temporary), true);
        staged = temporary;
        allowed = false;
      },
    }, options), refusedByFence);
    assert.equal(calls, 4, "refused at the commit edge");
    assert.ok(staged !== undefined && !existsSync(staged), "this call's own staging entry was removed");
    assert.equal(existsSync(routeFile(stateRoot, fresh)), false, "no route was committed");
    assert.deepEqual(snapshot(directory), before, "the seed is untouched");
  }

  // The commit edge in front of an existing route: the prior route stays intact.
  {
    let allowed = true;
    assert.deepEqual(await fenced(stateRoot, seed, nextGeneration(), () => allowed, {
      beforeCommit: () => { allowed = false; },
    }, options), refusedByFence);
    const loaded = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options);
    assert.equal(loaded.status === "loaded" ? loaded.route.revision : undefined, 1);
    assert.equal(loaded.status === "loaded" ? loaded.route.mcpBootstrap.generation : undefined, GENERATION);
  }

  // A throwing fence or any answer but `true` refuses, carrying nothing onward.
  const settled = snapshot(directory);
  for (const [name, fence] of [
    ["a throwing fence", () => { throw new Error("synthetic fence text must not surface"); }],
    ["a truthy number", () => 1],
    ["a truthy object", () => ({})],
    ["not a function", "allowed"],
  ] as const) {
    const result = await fenced(stateRoot, seed, nextGeneration(), fence as unknown as () => boolean, {}, options);
    assert.deepEqual(result, refusedByFence, name);
    assert.deepEqual(snapshot(directory), settled, name);
  }
  // With the REAL claim lookup (unmocked), a callable no marked launcher
  // registered for this exact write is refused without ever being invoked.
  injected.restore();
  assert.equal(launcherModule.claimInitialWindowsRouteFence, realClaim, "the real lookup is in place");
  let rawConsulted = false;
  for (const [name, guard] of [
    ["an unregistered function", () => { rawConsulted = true; return true; }],
    ["a look-alike object", Object.freeze(Object.create(null) as object)],
  ] as const) {
    const result = await writeNativeClaudeAttachRouteWithPublicationFence(stateRoot, seed, nextGeneration(),
      guard as unknown as () => boolean, {}, options);
    assert.deepEqual(result, refusedByFence, name);
  }
  assert.equal(rawConsulted, false, "an unregistered callback is never activated");
  assert.deepEqual(snapshot(directory), settled);
  // Without the explicit Windows opt-in nothing is consulted or written.
  let consulted = false;
  assert.deepEqual(await fenced(stateRoot, seed, nextGeneration(), () => { consulted = true; return true; }),
    { status: "refused", reason: "unsupported-platform" });
  assert.equal(consulted, false);
  assert.deepEqual(snapshot(directory), settled);
});

/** Create one protected private file at `path` holding `bytes` (this test's own object). */
function plantProtected(path: string, bytes: Buffer): void {
  const fd = openSync(path, "wx");
  try {
    production().protectCreatedFile(path);
    writeSync(fd, bytes, 0, bytes.length, 0);
  } finally {
    closeSync(fd);
  }
}

test("real Windows: guard code that replaces a checked identity or broadens a directory and still answers true never commits", native, async (t) => {
  injectFences(t);
  const stateRoot = protectedDirectory(ownedRoot(t));
  const directory = storeDir(stateRoot);
  const options = storage(production());

  // A fresh seed's first publication: at the commit edge (the 4th evaluation)
  // the guard plants an entry at the absent target, then allows. The store's
  // callback-free recheck sees the target is no longer absent and refuses; the
  // planted entry is never overwritten and only the own staging entry goes.
  {
    const seed = await createdSeed(stateRoot, options);
    const target = routeFile(stateRoot, seed);
    const plantedBytes = Buffer.from("synthetic planted entry\n", "utf8");
    let calls = 0;
    let staged: string | undefined;
    const result = await fencedWrite(stateRoot, seed, routeInput(), () => {
      calls += 1;
      if (calls === 4) plantProtected(target, plantedBytes);
      return true;
    }, { beforeCommit: (temporary) => { staged = temporary; } }, options);
    assert.deepEqual(result, { status: "refused", reason: "unsafe-path" });
    assert.equal(calls, 4);
    assert.ok(readFileSync(target).equals(plantedBytes), "the replacement at the target is untouched");
    assert.ok(staged !== undefined && !existsSync(staged), "only this call's own staging entry was removed");
    assert.equal(entries(directory).some((name) => name.includes(".tmp.")), false);
    unlinkSync(target);
  }

  // In front of a committed route: at the commit edge the guard replaces the
  // seed with a byte-identical protected copy, then allows. The recheck refuses;
  // the replacement seed and the committed route are left exactly as they are.
  {
    const seed = await createdSeed(stateRoot, options);
    assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options), { status: "published", revision: 1 });
    const seedPath = seedFile(stateRoot, seed);
    const route = readFileSync(routeFile(stateRoot, seed));
    let replacement: bigint | undefined;
    let calls = 0;
    const result = await fencedWrite(stateRoot, seed, nextGeneration(), () => {
      calls += 1;
      if (calls === 4) {
        const bytes = readFileSync(seedPath);
        unlinkSync(seedPath);
        plantProtected(seedPath, bytes);
        replacement = lstatSync(seedPath, { bigint: true }).ino;
      }
      return true;
    }, {}, options);
    assert.deepEqual(result, { status: "refused", reason: "unsafe-path" });
    assert.equal(calls, 4);
    assert.equal(lstatSync(seedPath, { bigint: true }).ino, replacement, "the replacement seed is untouched");
    assert.ok(readFileSync(routeFile(stateRoot, seed)).equals(route), "the committed route is unchanged");
    assert.equal(entries(directory).some((name) => name.includes(".tmp.")), false);
  }

  // In front of a committed route: at the commit edge the guard broadens the
  // store directory, or an ancestor (the state root), IN PLACE (same object
  // identity, wider DACL), then allows. The callback-free recheck compares the
  // exact accepted component stamps, so it refuses without running policy code;
  // no new revision is committed, and because the directory no longer proves
  // private the exact-owned cleanup leaves this call's staging entry alone.
  for (const [name, broadened] of [
    ["the store directory", (root: string) => storeDir(root)],
    ["an ancestor", (root: string) => root],
  ] as const) {
    const root = protectedDirectory(ownedRoot(t));
    const seed = await createdSeed(root, options);
    assert.deepEqual(await writeNativeClaudeAttachRoute(root, seed, routeInput(), {}, options), { status: "published", revision: 1 }, name);
    const route = readFileSync(routeFile(root, seed));
    let calls = 0;
    let staged: string | undefined;
    const result = await fencedWrite(root, seed, nextGeneration(), () => {
      calls += 1;
      if (calls === 4) broaden(broadened(root), "(R)");
      return true;
    }, { beforeCommit: (temporary) => { staged = temporary; } }, options);
    assert.deepEqual(result, { status: "refused", reason: "unsafe-path" }, name);
    assert.equal(calls, 4, name);
    assert.ok(readFileSync(routeFile(root, seed)).equals(route), `${name}: no new revision was committed`);
    assert.ok(staged !== undefined && existsSync(staged), `${name}: an entry in a directory that no longer proves private is left alone`);
  }
});

test("real Windows: a stale seed proof stops the next fenced staging mutation", native, async (t) => {
  injectFences(t);
  const stateRoot = protectedDirectory(ownedRoot(t));
  // At the staging-create edge (2nd evaluation) or the body-write edge (3rd),
  // the guard changes the verified seed IN PLACE (same object, same bytes, new
  // times) and still allows. The store's callback-free recheck compares the
  // seed against the exact stamp it loaded, so the staging entry is never
  // created (edge 2) or never receives a route byte (edge 3).
  for (const edge of [2, 3]) {
    let protectedRouteEntries = 0;
    let reachedBeforeCommit = false;
    const options = storage(stagingSeamPolicy((path) => {
      production().protectCreatedFile(path);
      if (/^[0-9a-f]{32}\.json\.tmp\./u.test(basename(path))) protectedRouteEntries += 1;
    }));
    const seed = await createdSeed(stateRoot, options);
    const seedPath = seedFile(stateRoot, seed);
    const seedBytes = readFileSync(seedPath);
    let calls = 0;
    const result = await fencedWrite(stateRoot, seed, routeInput(), () => {
      if (++calls === edge) {
        const later = new Date(Date.now() + 120_000);
        utimesSync(seedPath, later, later);
      }
      return true;
    }, { beforeCommit: () => { reachedBeforeCommit = true; } }, options);
    assert.deepEqual(result, { status: "refused", reason: "unsafe-path" }, `edge ${edge}`);
    assert.equal(calls, edge, `edge ${edge}: no later evaluation`);
    assert.equal(protectedRouteEntries, edge === 2 ? 0 : 1, `edge ${edge}: the staging create was ${edge === 2 ? "never reached" : "the last step"}`);
    assert.equal(reachedBeforeCommit, false, `edge ${edge}: no body was written`);
    assert.ok(readFileSync(seedPath).equals(seedBytes), `edge ${edge}: the store did not alter the seed bytes`);
    assert.equal(existsSync(routeFile(stateRoot, seed)), false, `edge ${edge}: no route was committed`);
    assert.equal(entries(storeDir(stateRoot)).some((name) => name.includes(".tmp.")), false, `edge ${edge}: no staging residue`);
  }
});

test("real Windows: a staging permission helper that revokes the guard stops the publication before any route byte is written", native, async (t) => {
  injectFences(t);
  const stateRoot = protectedDirectory(ownedRoot(t));
  const directory = storeDir(stateRoot);
  let allowed = true;
  let revokedIn: string | undefined;
  // The production policy, except that protecting a ROUTE staging entry also
  // revokes the guard's authority (as a synchronous helper invalidating a lease
  // or the pinned image would). Seed staging is protected unchanged.
  const options = storage(stagingSeamPolicy((path) => {
    production().protectCreatedFile(path);
    if (/^[0-9a-f]{32}\.json\.tmp\./u.test(basename(path))) {
      revokedIn = path;
      allowed = false;
    }
  }));
  const seed = await createdSeed(stateRoot, options);
  const before = snapshot(directory);
  const sizesAtRefusal: number[] = [];
  let calls = 0;
  let committed = false;
  const result = await fencedWrite(stateRoot, seed, routeInput(), () => {
    calls += 1;
    if (!allowed && revokedIn !== undefined) sizesAtRefusal.push(statSync(revokedIn).size);
    return allowed;
  }, { beforeCommit: () => { committed = true; } }, options);
  assert.deepEqual(result, refusedByFence);
  assert.equal(calls, 3, "refused at the body-write edge, after the staging permission helpers");
  assert.deepEqual(sizesAtRefusal, [0], "the staging entry was still empty when the guard refused");
  assert.equal(committed, false, "the write, sync, and commit steps were never reached");
  assert.ok(revokedIn !== undefined && !existsSync(revokedIn), "the empty own staging entry was removed");
  assert.equal(existsSync(routeFile(stateRoot, seed)), false, "no route was committed");
  assert.deepEqual(snapshot(directory), before, "the seed is untouched and nothing remains");
});

test("real Windows: a guard that changes the empty staging entry in place and refuses at the body edge leaves that entry alone", native, async (t) => {
  injectFences(t);
  const stateRoot = protectedDirectory(ownedRoot(t));
  const directory = storeDir(stateRoot);
  const options = storage(production());
  const seed = await createdSeed(stateRoot, options);
  const seedPath = seedFile(stateRoot, seed);
  const seedBytes = readFileSync(seedPath);
  const seedIno = lstatSync(seedPath, { bigint: true }).ino;
  let calls = 0;
  let changed: string | undefined;
  let committed = false;
  // At the body-write edge (the 3rd evaluation) the guard touches the empty
  // staging entry in place (same inode, new times) and refuses. The refusal
  // must not refresh the recorded stamp, so the exact-owned cleanup no longer
  // recognizes the changed entry and leaves it where it is.
  const result = await fencedWrite(stateRoot, seed, routeInput(), () => {
    calls += 1;
    if (calls === 3) {
      const staging = entries(directory).filter((name) => name.includes(".json.tmp."));
      assert.equal(staging.length, 1, "exactly this call's staging entry exists");
      changed = join(directory, staging[0]!);
      const later = new Date(Date.now() + 120_000);
      utimesSync(changed, later, later);
      return false;
    }
    return true;
  }, { beforeCommit: () => { committed = true; } }, options);
  assert.deepEqual(result, refusedByFence);
  assert.equal(calls, 3);
  assert.equal(committed, false);
  assert.ok(changed !== undefined && existsSync(changed), "the entry changed after the recorded stamp is left in place");
  assert.equal(statSync(changed).size, 0, "no route byte was written into it");
  assert.ok(readFileSync(seedPath).equals(seedBytes), "the seed bytes are intact");
  assert.equal(lstatSync(seedPath, { bigint: true }).ino, seedIno, "the seed object is intact");
  assert.equal(existsSync(routeFile(stateRoot, seed)), false, "no route was committed");
  unlinkSync(changed);
});

/* ------------------------------------------- Windows daemon inbox lane (#912) */

/** Synthetic values only: no real pipe, token, or provider conversation. */
const DAEMON_ENDPOINT = "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox";
const DAEMON_TOKEN = "synthetic-daemon-token-0123456789";
const NEXT_PROVIDER_ID = "6a1f3e2d-4b5c-4d6e-8f70-819a2b3c4d5e";

function daemonInbox(overrides: Record<string, unknown> = {}): NonNullable<NativeClaudeAttachRouteInput["windowsDaemonInbox"]> {
  return { sessionId: PROVIDER_ID, endpoint: DAEMON_ENDPOINT, hookToken: DAEMON_TOKEN, ...overrides } as
    NonNullable<NativeClaudeAttachRouteInput["windowsDaemonInbox"]>;
}

test("real Windows: an exact daemon inbox candidate is restart-readable, kept across a same-UUID rearm, and withheld after a UUID change", native, async (t) => {
  const root = ownedRoot(t);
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
  const root = ownedRoot(t);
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
  const root = ownedRoot(t);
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
