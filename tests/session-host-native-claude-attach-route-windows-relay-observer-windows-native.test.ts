/**
 * Native Windows proofs that the marked Claude observer relay CLI authenticates
 * from the current protected route (#911/#912): a cold argv-marked run, a
 * rearmed route, and a route beneath a Modify-granting operator parent (#923).
 * Fixture contract, ownership, and the acceptance command live in
 * ./session-host-native-claude-attach-route-windows-relay-native-support.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import test from "node:test";

import { CLAUDE_ATTACH_ROUTE_ARG, CLAUDE_HOOK_PROVIDER_TIMEOUT_MS } from "../src/session-host/native-hook-relay";
import { NATIVE_HOOK_BOOTSTRAP_ENV } from "../src/session-host/native-hook-protocol";
import {
  ACK, GENERATION, NEXT_GENERATION, NativeRelayCase, OBSOLETE_GENERATION, SECRET_CANARY, SESSION_START, STATUS_INSTANCE,
  assertQuiet, compiled, credentials, ms, native, pipeName, relayEnvironment, seedFile, token,
} from "./session-host-native-claude-attach-route-windows-relay-native-support";

shareWindowsAclHelper();

test("real Windows observer CLI: a cold argv-marked run authenticates from the current route only, and a rearmed route moves it", native, async (t) => {
  const relayCase = new NativeRelayCase(t);
  const stateRoot = await relayCase.stateRoot();
  const seed = await relayCase.createdSeed(stateRoot);
  const first = credentials();
  await relayCase.publish(stateRoot, seed, first, 1);
  const current = await relayCase.broker(first.pipe, ACK);
  // The previous host generation's inline credential, still in the child's
  // environment, names a live pipe of its own: it must never be dialed.
  const obsoletePipe = pipeName();
  const obsolete = await relayCase.broker(obsoletePipe, ACK);
  const obsoleteToken = token();
  const env = relayEnvironment({
    [NATIVE_HOOK_BOOTSTRAP_ENV]: JSON.stringify({
      version: 1, socketPath: obsoletePipe, generation: OBSOLETE_GENERATION, instanceId: STATUS_INSTANCE, backend: "claude", token: obsoleteToken,
    }),
  });
  const seedPath = seedFile(stateRoot, seed);
  const timings: string[] = [];

  const cold = await relayCase.runChild([compiled("native-hook-relay"), CLAUDE_ATTACH_ROUTE_ARG, seedPath], env, SESSION_START);
  assertQuiet(cold, [first.statusToken, obsoleteToken, SECRET_CANARY, seed.secret], "cold run");
  assert.equal(current.lines.length, 1, "exactly one frame reached the current route's broker");
  const frame = JSON.parse(current.lines[0]!) as Record<string, unknown>;
  assert.equal(frame.type, "native_hook_event");
  assert.equal(frame.hook_event_name, "SessionStart");
  assert.equal(frame.token, first.statusToken, "authenticated with the route's own status credential");
  assert.equal(frame.generation, GENERATION);
  assert.equal(frame.instanceId, STATUS_INSTANCE);
  assert.equal(Object.hasOwn(frame, "claude_windows_daemon_announcement"), false, "no announcement was offered, so none rides");
  assert.equal(obsolete.connections, 0, "the obsolete inline credential is never used");
  assert.ok(cold.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS, `cold process wall ${ms(cold.wallMs)} inside the provider ceiling`);
  timings.push(`cold observer CLI (spawn to exit): ${ms(cold.wallMs)}`);

  // Rearm: the store republishes this launch for the next host generation on a
  // new pipe. The previous generation's broker stays up and must hear nothing.
  const next = credentials(NEXT_GENERATION);
  await relayCase.publish(stateRoot, seed, next, 2);
  const rearmedBroker = await relayCase.broker(next.pipe, ACK);
  // Preserve Windows' normal system variables. Node 24 can abort during its
  // RNG initialization with these blank, before it loads the relay at all.
  const rearmed = await relayCase.runChild([compiled("native-hook-relay"), CLAUDE_ATTACH_ROUTE_ARG, seedPath], env, SESSION_START);
  assertQuiet(rearmed, [next.statusToken, first.statusToken, obsoleteToken, SECRET_CANARY, seed.secret], "rearmed run");
  assert.equal(rearmedBroker.lines.length, 1);
  const rearmedFrame = JSON.parse(rearmedBroker.lines[0]!) as Record<string, unknown>;
  assert.equal(rearmedFrame.token, next.statusToken);
  assert.equal(rearmedFrame.generation, NEXT_GENERATION);
  assert.equal(current.lines.length, 1, "the previous generation's broker heard nothing more");
  assert.equal(obsolete.connections, 0);
  assert.ok(rearmed.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS);
  timings.push(`rearmed observer CLI (spawn to exit): ${ms(rearmed.wallMs)}`);
  for (const line of timings) t.diagnostic(line);
});

test("real Windows observer CLI: a protected route beneath a Modify-granting operator parent authenticates within the deadline", native, async (t) => {
  const relayCase = new NativeRelayCase(t);
  const stateRoot = await relayCase.stateRootBeneathModifyParent();
  const seed = await relayCase.createdSeed(stateRoot);
  const c = credentials();
  await relayCase.publish(stateRoot, seed, c, 1);
  const current = await relayCase.broker(c.pipe, ACK);
  const run = await relayCase.runChild(
    [compiled("native-hook-relay"), CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)],
    relayEnvironment(), SESSION_START,
  );
  assertQuiet(run, [c.statusToken, SECRET_CANARY, seed.secret], "operator-parent run");
  assert.equal(current.lines.length, 1, "exactly one frame reached the current route's broker");
  const frame = JSON.parse(current.lines[0]!) as Record<string, unknown>;
  assert.equal(frame.token, c.statusToken, "authenticated with the route's own credential");
  // The relay's read contract is unchanged here: the bounded argv reader proves
  // the pair's path, size, identity, stamps, and document binding without
  // attesting any DACL, and an operator-managed parent that grants Modify is not
  // consulted. This is the deadline evidence that the existing reader still
  // authenticates beneath such a parent inside Claude's provider ceiling.
  assert.ok(run.wallMs < CLAUDE_HOOK_PROVIDER_TIMEOUT_MS,
    `operator-parent wall ${ms(run.wallMs)} inside the provider ceiling`);
  t.diagnostic(`operator-parent observer CLI (spawn to exit): ${ms(run.wallMs)}`);
});
