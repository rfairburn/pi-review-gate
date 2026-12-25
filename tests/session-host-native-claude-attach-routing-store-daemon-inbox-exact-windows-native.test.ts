/**
 * Native Windows route-store proofs (#912 storage foundation): an exact Windows
 * daemon inbox candidate: restart-readable, kept across a same-UUID rearm, and
 * withheld after a UUID change.
 *
 * One of the route-store shards that run as separate node:test files. The shared
 * fixture, production policy, and ownership teardown live in the one canonical
 * support module tests/helpers/session-host-native-claude-attach-routing-store-windows-fixture.ts,
 * which documents the fixture contract.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { lstatSync, readFileSync } from "node:fs";

import {
  nativeClaudeAttachRouteFromVerifiedWindowsBytes,
  readNativeClaudeAttachRoute,
  readNativeClaudeAttachRouteForLaunch,
  rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox,
  writeNativeClaudeAttachRoute,
} from "../src/session-host/native-claude-attach-routing-store";
import {
  native,
  NEXT_GENERATION,
  production,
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
  DAEMON_TOKEN,
  NEXT_PROVIDER_ID,
  daemonInbox,
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";
import { trackedNativeTest as test } from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

shareWindowsAclHelper();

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
