/**
 * Native Windows route-store proofs (#912 storage foundation): dACL fences: a
 * seed final name loosened before its proof, a store directory loosened across
 * its proof, and DACL, representation, and junction changes after publication.
 *
 * One of the route-store shards that run as separate node:test files. The shared
 * fixture, production policy, and ownership teardown live in the one canonical
 * support module tests/helpers/session-host-native-claude-attach-routing-store-windows-fixture.ts,
 * which documents the fixture contract.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";

import {
  createNativeClaudeAttachSeed,
  readNativeClaudeAttachRoute,
  readNativeClaudeAttachRouteForLaunch,
  readNativeClaudeAttachSeed,
  writeNativeClaudeAttachRoute,
} from "../src/session-host/native-claude-attach-routing-store";
import type { PeerStatePermissionPolicy, WindowsPrivateArtifactIdentity } from "../src/session-host/network/peer-state-permission-policy";
import { inspectPeerStateAcl, verifyPrivateAclEvidence } from "../src/session-host/network/peer-state-windows-permissions";
import {
  native,
  production,
  broaden,
  ownedRoot,
  protectedDirectory,
  storage,
  routeInput,
  nextGeneration,
  storeDir,
  entries,
  seedFile,
  routeFile,
  createdSeed,
  snapshot,
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";
import { trackedNativeTest as test } from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

shareWindowsAclHelper();

test("real Windows: a seed whose final name loses its private DACL is never returned and never repaired", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const real = production();
  // Production verdicts throughout; the final `.seed.json` name (never the
  // staging name) is broadened immediately before its first private proof.
  let finalChecks = 0;
  let finalPath: string | undefined;
  const observeFinalFile = (path: string, expected: WindowsPrivateArtifactIdentity): void => {
    if (path.endsWith(".seed.json")) {
      finalChecks += 1;
      if (finalPath === undefined) {
        finalPath = path;
        broaden(path, "(R)");
      }
    }
    real.assertPrivateArtifactFile!(path, expected);
  };
  // #1055: the store awaits the async member when the policy offers it, so
  // this observer covers both forms and fires on whichever the store uses.
  const policy: PeerStatePermissionPolicy = {
    ...real,
    assertPrivateArtifactFile: observeFinalFile,
    assertPrivateArtifactFileAsync: async (path, expected) => { observeFinalFile(path, expected); },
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

test("real Windows: a store directory loosened across its private proof stops the publication at that fence", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const directory = storeDir(stateRoot);
  const real = production();
  const options = storage(real);
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options), { status: "published", revision: 1 });
  const committed = routeFile(stateRoot, seed);
  const committedBytes = readFileSync(committed);
  const before = snapshot(directory);

  // Production verdicts throughout; one observer only. The store directory's DACL
  // is loosened immediately after its own private verdict returns, inside the
  // publication's pre-staging fence: that verdict may not be accepted, and the
  // publication must stop before any staging entry is created under a directory
  // another principal can now write into.
  let broadened = false;
  const observeDirectory = (path: string, expected: WindowsPrivateArtifactIdentity): void => {
    real.assertPrivateArtifactDirectory!(path, expected);
    if (path === directory && !broadened) {
      broaden(directory, "(OI)(CI)(R)");
      broadened = true;
    }
  };
  // #1055: both forms carry the observer; the store's awaited directory proof
  // is the one that runs first, and its verdict may not be accepted.
  const policy: PeerStatePermissionPolicy = {
    ...real,
    assertPrivateArtifactDirectory: observeDirectory,
    assertPrivateArtifactDirectoryAsync: async (path, expected) => { observeDirectory(path, expected); },
  };
  let stagingAttempted = false;
  const refused = await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {
    beforeStaging: () => {
      stagingAttempted = true;
    },
  }, storage(policy));

  assert.equal(broadened, true, "the store directory lost its private DACL during the publication's fence");
  assert.deepEqual(refused, { status: "refused", reason: "unsafe-path" });
  assert.equal(stagingAttempted, false, "nothing was staged once the store directory lost its private DACL");
  assert.deepEqual(snapshot(directory), before, "nothing was published");
  assert.deepEqual(readFileSync(committed), committedBytes, "the committed route is untouched");
  const loosened = inspectPeerStateAcl(directory);
  assert.ok(loosened !== null);
  assert.equal(verifyPrivateAclEvidence(loosened.evidence, loosened.currentSid, "dir"), false,
    "the loosened store directory was left as found, never repaired");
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
