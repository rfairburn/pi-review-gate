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
import assert from "node:assert/strict";
import { linkSync, lstatSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  createNativeClaudeAttachSeed,
  readNativeClaudeAttachRoute,
  readNativeClaudeAttachRouteForLaunch,
  writeNativeClaudeAttachRoute,
} from "../src/session-host/native-claude-attach-routing-store";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { inspectPeerStateAcl, verifyPrivateAclEvidence, type WindowsAclEvidence } from "../src/session-host/network/peer-state-windows-permissions";
import {
  native,
  production,
  broaden,
  ownedRoot,
  protectedDirectory,
  createFixtureDirectory,
  makeFixtureDirectory,
  renameFixtureDirectory,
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
  // is asked about before and after the swap.
  let swapped = false;
  const beforeSwap: string[] = [];
  const afterSwap: string[] = [];
  const record = (entry: string): void => {
    (swapped ? afterSwap : beforeSwap).push(entry);
  };
  const policy: PeerStatePermissionPolicy = {
    ...real,
    assertPrivateArtifactDirectory: (path, expected) => {
      record(`dir:${path}`);
      real.assertPrivateArtifactDirectory!(path, expected);
    },
    assertPrivateArtifactFile: (path, expected) => {
      record(`file:${path}`);
      real.assertPrivateArtifactFile!(path, expected);
    },
  };
  // The read's synchronous prefix proves the state root and the store
  // directory; its first await then separates those proofs from the seed
  // reader's own store-directory fence. In that gap (no descriptor is open) the
  // state root is replaced by another genuinely private directory and the
  // original store directory, keeping its identity, is moved into it. The read
  // is registered with the owned root in the same synchronous turn, so a
  // failing step before the await cannot let teardown remove the root while
  // the read is still pending.
  const pending = trackFixtureOperation(root, readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, storage(policy)));
  assert.ok(beforeSwap.includes(`dir:${stateRoot}`) && beforeSwap.includes(`dir:${directory}`),
    "the original state root and store directory were proven before the swap");
  const displaced = join(ancestor, "displaced-root");
  renameFixtureDirectory(stateRoot, displaced);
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
