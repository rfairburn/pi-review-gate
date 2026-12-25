/**
 * Native Windows route-store proofs (#912 storage foundation): malformed,
 * POSIX-shaped, foreign, tampered, or unprotected daemon inbox candidates
 * refuse without writes.
 *
 * One of the route-store shards that run as separate node:test files. The shared
 * fixture, production policy, and ownership teardown live in the one canonical
 * support module tests/helpers/session-host-native-claude-attach-routing-store-windows-fixture.ts,
 * which documents the fixture contract.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";

import {
  nativeClaudeAttachRouteFromVerifiedWindowsBytes,
  readNativeClaudeAttachRoute,
  readNativeClaudeAttachRouteForLaunch,
  writeNativeClaudeAttachRoute,
} from "../src/session-host/native-claude-attach-routing-store";
import {
  native,
  PROVIDER_ID,
  production,
  broaden,
  ownedRoot,
  protectedDirectory,
  storage,
  routeInput,
  nextGeneration,
  storeDir,
  seedFile,
  routeFile,
  assertPrivate,
  createdSeed,
  snapshot,
  DAEMON_ENDPOINT,
  DAEMON_TOKEN,
  NEXT_PROVIDER_ID,
  daemonInbox,
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";
import { trackedNativeTest as test } from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

shareWindowsAclHelper();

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
