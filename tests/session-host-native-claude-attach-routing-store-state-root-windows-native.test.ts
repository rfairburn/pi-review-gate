/**
 * Native Windows route-store proofs (#912 storage foundation): state-root
 * acceptance and refusal: a replacement private root, a protected root beneath
 * an operator Modify parent, and unprotected, junction, or non-canonical roots.
 *
 * One of the route-store shards that run as separate node:test files. The shared
 * fixture, production policy, and ownership teardown live in the one canonical
 * support module tests/helpers/session-host-native-claude-attach-routing-store-windows-fixture.ts,
 * which documents the fixture contract.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { linkSync, lstatSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachSeedPath,
  readNativeClaudeAttachRoute,
  readNativeClaudeAttachRouteForLaunch,
  writeNativeClaudeAttachRoute,
} from "../src/session-host/native-claude-attach-routing-store";
import type { PeerStatePermissionPolicy, WindowsPrivateArtifactIdentity } from "../src/session-host/network/peer-state-permission-policy";
import { inspectPeerStateAcl, verifyPrivateAclEvidence, type WindowsAclEvidence } from "../src/session-host/network/peer-state-windows-permissions";
import {
  native,
  production,
  broaden,
  ownedRoot,
  protectedDirectory,
  createFixtureDirectory,
  makeFixtureDirectory,
  renameFixtureDirectoryWhenMovable,
  storage,
  routeInput,
  nextGeneration,
  storeDir,
  entries,
  seedFile,
  routeFile,
  assertPrivate,
  createdSeed,
  snapshot,
  trackFixtureOperation,
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";
import { trackedNativeTest as test } from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

shareWindowsAclHelper();

test("real Windows: a replacement private state root is refused even when the original store directory keeps its identity", native, async (t) => {
  const root = await ownedRoot(t);
  const ancestor = join(root, "replacement-ancestor");
  makeFixtureDirectory(ancestor);
  const stateRoot = protectedDirectory(ancestor);
  const directory = storeDir(stateRoot);
  const real = production();
  const options = storage(real);
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options), { status: "published", revision: 1 });
  const before = snapshot(directory);
  const storeIdentity = lstatSync(directory, { bigint: true }).ino;

  // Production verdicts throughout; the policy only records which objects it
  // is asked about before and after the swap, and marks when an awaited
  // directory proof has fully returned its production verdict.
  let swapped = false;
  const beforeSwap: string[] = [];
  const afterSwap: string[] = [];
  const record = (entry: string): void => {
    (swapped ? afterSwap : beforeSwap).push(entry);
  };
  const observeDirectory = (path: string, expected: WindowsPrivateArtifactIdentity): void => {
    record(`dir:${path}`);
    real.assertPrivateArtifactDirectory!(path, expected);
  };
  const observeFile = (path: string, expected: WindowsPrivateArtifactIdentity): void => {
    record(`file:${path}`);
    real.assertPrivateArtifactFile!(path, expected);
  };
  const policy: PeerStatePermissionPolicy = {
    ...real,
    assertPrivateArtifactDirectory: observeDirectory,
    assertPrivateArtifactFile: observeFile,
    assertPrivateArtifactDirectoryAsync: async (path, expected) => {
      record(`dir:${path}`);
      await real.assertPrivateArtifactDirectoryAsync!(path, expected);
    },
    assertPrivateArtifactFileAsync: async (path, expected) => { observeFile(path, expected); },
  };
  const waitFor = async (check: () => boolean, what: string): Promise<void> => {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      if (check()) return;
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    return assert.fail(`timed out waiting for ${what}`);
  };
  // The read proves the state root and the store directory (now awaited) and
  // then looks up its seed. It is held at that lookup, where it has no handle
  // open, until the replacement has landed, so it can never finish first. The
  // renames still retry, because another program can briefly hold a path. The
  // state root path then names
  // another genuinely private directory, and the original store directory,
  // keeping its identity, has been moved into it. The read is registered with
  // the owned root in the same synchronous turn as its start.
  const seedPath = nativeClaudeAttachSeedPath(stateRoot, seed.launchId)!;
  const fsp = createRequire(__filename)("node:fs/promises") as typeof import("node:fs/promises");
  const realLstat = fsp.lstat;
  let held = false;
  let releaseRead!: () => void;
  const replaced = new Promise<void>((resolve) => { releaseRead = resolve; });
  t.mock.method(fsp, "lstat", (async (...args: Parameters<typeof realLstat>) => {
    if (args[0] === seedPath && !held) { held = true; await replaced; }
    return realLstat(...args);
  }) as typeof realLstat);
  const pending = trackFixtureOperation(root, readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, storage(policy)));
  const displaced = join(ancestor, "displaced-root");
  try {
    await waitFor(() => held, "the read to reach its seed lookup");
    assert.ok(beforeSwap.includes(`dir:${stateRoot}`) && beforeSwap.includes(`dir:${directory}`),
      "the state root and store directory were proven before the swap");
    await renameFixtureDirectoryWhenMovable(stateRoot, displaced);
    // The replacement has begun: the recorded split moves to `afterSwap` from
    // here, so every proof of the read's remaining path is judged against the
    // replacement root.
    swapped = true;
    createFixtureDirectory(stateRoot);
    const movedStore = join(displaced, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(movedStore, directory);
        break;
      } catch (error) {
        // The read may be observing the store directory right now; the move
        // lands in the next handle-free gap.
        if ((error as { code?: string }).code !== "EPERM" || attempt >= 1000) throw error;
        await new Promise((resolve) => { setTimeout(resolve, 2); });
      }
    }
  } finally { releaseRead(); }
  const read = await pending;

  assert.deepEqual(read, { status: "unavailable", reason: "changed-while-reading" });
  assertPrivate(stateRoot, "dir");
  assert.equal(lstatSync(directory, { bigint: true }).ino, storeIdentity, "the store directory kept its identity");
  assert.equal(afterSwap.includes(`dir:${directory}`), false, "no store-directory proof was accepted under the replacement root");
  // A file proof may still be recorded after the retried swap lands: it is
  // bound to the handle of the original file object, never to content under
  // the replacement root, and the store-directory pin above is what refuses
  // adoption — which is exactly why the read ends `changed-while-reading`
  // with nothing written.
  assert.deepEqual(snapshot(directory), before, "nothing was written");
  assert.deepEqual(entries(displaced), [], "the displaced original root holds nothing else");
});

test("real Windows: a protected state root beneath an operator Modify parent works, while an unprotected state root, a junction, or a non-canonical spelling is refused", native, async (t) => {
  const root = await ownedRoot(t);
  const options = storage(production());

  // A synthetic sandbox-style operator parent: this test's own parent directory
  // is granted modify rights for a broad principal, which is exactly the
  // ancestor shape the store used to inspect and classify. The store consults
  // nothing above its own state root, so a privately protected state root
  // beneath that parent publishes, reloads, and rearms.
  const operatorParent = join(root, "operator-parent");
  makeFixtureDirectory(operatorParent);
  broaden(operatorParent, "(OI)(CI)M");
  const parentBefore = inspectPeerStateAcl(operatorParent);
  assert.ok(parentBefore !== null, "the native helper observes this test's own parent");
  assert.equal(verifyPrivateAclEvidence(parentBefore.evidence, parentBefore.currentSid, "dir"), false,
    "the parent really is broad: this is the ancestor shape the store no longer classifies");
  const underOperator = protectedDirectory(operatorParent);
  const accepted = await createdSeed(underOperator, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(underOperator, accepted, routeInput(), {}, options),
    { status: "published", revision: 1 });
  const loaded = await readNativeClaudeAttachRouteForLaunch(underOperator, accepted.launchId, {}, options);
  assert.equal(loaded.status, "loaded");
  assert.deepEqual(await readNativeClaudeAttachRoute(seedFile(underOperator, accepted), {}, options),
    loaded.status === "loaded" ? loaded.route : undefined, "the inherited seed path resolves the same route");
  assert.deepEqual(await writeNativeClaudeAttachRoute(underOperator, accepted, nextGeneration(), {}, options),
    { status: "published", revision: 2 });

  // Nothing was repaired or re-ACL'd: the parent is left exactly as this test
  // broadened it (its descriptor; only its entry count legitimately changed), and
  // every app-owned object still proves its own private DACL.
  const parentAfter = inspectPeerStateAcl(operatorParent);
  assert.ok(parentAfter !== null);
  const descriptorOf = (evidence: WindowsAclEvidence): unknown => {
    const { entryCount: _entries, ...descriptor } = evidence;
    return descriptor;
  };
  assert.deepEqual(descriptorOf(parentAfter.evidence), descriptorOf(parentBefore.evidence),
    "the store never touched the operator parent's DACL");
  assertPrivate(underOperator, "dir");
  assertPrivate(storeDir(underOperator), "dir");
  assertPrivate(seedFile(underOperator, accepted), "file");
  assertPrivate(routeFile(underOperator, accepted), "file");
  assert.deepEqual(entries(storeDir(underOperator)), [`${accepted.launchId}.json`, `${accepted.launchId}.seed.json`].sort());

  // Unsafe product artifacts under that same parent still refuse. First a second
  // name for an otherwise private route (hard link): refused while it exists, and
  // the route loads again once this test removes the link it made.
  const route = routeFile(underOperator, accepted);
  let before = snapshot(storeDir(underOperator));
  const alias = join(root, "operator-route-alias.json");
  linkSync(route, alias);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(underOperator, accepted.launchId, {}, options),
    { status: "unavailable", reason: "unsafe-path" });
  unlinkSync(alias);
  assert.equal((await readNativeClaudeAttachRouteForLaunch(underOperator, accepted.launchId, {}, options)).status, "loaded",
    "removing the extra name leaves the route exactly as loadable as before");

  // Then a broadened route DACL: never returned, never rewritten, never published
  // over, and never repaired.
  before = snapshot(storeDir(underOperator));
  broaden(route, "(R)");
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(underOperator, accepted.launchId, {}, options),
    { status: "unavailable", reason: "unsafe-path" });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(underOperator, accepted), {}, options), undefined);
  assert.deepEqual(await writeNativeClaudeAttachRoute(underOperator, accepted, routeInput(), {}, options),
    { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(snapshot(storeDir(underOperator)), before, "an unsafe artifact wrote nothing");
  const broadenedRoute = inspectPeerStateAcl(route);
  assert.ok(broadenedRoute !== null);
  assert.equal(verifyPrivateAclEvidence(broadenedRoute.evidence, broadenedRoute.currentSid, "file"), false,
    "the unsafe artifact was left broad, never re-ACL'd or repaired");

  // A state root that only inherits privacy (no protected DACL of its own).
  const inherited = join(root, "inherited");
  makeFixtureDirectory(inherited);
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
