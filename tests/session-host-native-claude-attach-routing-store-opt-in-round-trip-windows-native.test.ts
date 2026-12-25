/**
 * Native Windows route-store proofs (#912 storage foundation): explicit Windows
 * opt-in, unavailable pre-spawn rollback, and the end-to-end publish, reload,
 * and rearm round trip.
 *
 * One of the route-store shards that run as separate node:test files. The shared
 * fixture, production policy, and ownership teardown live in the one canonical
 * support module tests/helpers/session-host-native-claude-attach-routing-store-windows-fixture.ts,
 * which documents the fixture contract.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper, useOneShotAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { lstatSync } from "node:fs";

import {
  createNativeClaudeAttachSeed,
  nativeClaudeAttachProtectionSupport,
  nativeClaudeAttachWindowsPreSpawnRollbackSupport,
  readNativeClaudeAttachRoute,
  readNativeClaudeAttachRouteForLaunch,
  readNativeClaudeAttachSeed,
  writeNativeClaudeAttachRoute,
} from "../src/session-host/native-claude-attach-routing-store";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import {
  native,
  PROVIDER_ID,
  NEXT_GENERATION,
  WORKSPACE,
  production,
  parentSelection,
  ownedRoot,
  protectedDirectory,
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
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";
import { trackedNativeTest as test } from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

shareWindowsAclHelper();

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
  useOneShotAclHelper(t); // production's one process per check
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
