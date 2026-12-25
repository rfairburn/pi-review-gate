/**
 * Native Windows route-store proofs (#912 storage foundation): a preserving
 * rearm takes the daemon inbox candidate only from the exact protected route it
 * replaces.
 *
 * One of the route-store shards that run as separate node:test files. The shared
 * fixture, production policy, and ownership teardown live in the one canonical
 * support module tests/helpers/session-host-native-claude-attach-routing-store-windows-fixture.ts,
 * which documents the fixture contract.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

import {
  readNativeClaudeAttachRouteForLaunch,
  rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox,
  writeNativeClaudeAttachRoute,
} from "../src/session-host/native-claude-attach-routing-store";
import {
  native,
  production,
  ownedRoot,
  protectedDirectory,
  storage,
  routeInput,
  nextGeneration,
  storeDir,
  entries,
  routeFile,
  createdSeed,
  DAEMON_TOKEN,
  daemonInbox,
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";
import { trackedNativeTest as test } from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

shareWindowsAclHelper();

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
