/**
 * Native Windows proof that the marked Claude review relay CLI authenticates a
 * Stop from the current protected route's review credential, and that a seed
 * without a route dials nothing (#911/#912). Fixture contract, ownership, and
 * the acceptance command live in
 * ./session-host-native-claude-attach-route-windows-relay-native-support.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import test from "node:test";

import { CLAUDE_ATTACH_ROUTE_ARG } from "../src/session-host/native-hook-relay";
import {
  ALLOW, GENERATION, NativeRelayCase, REVIEW_INSTANCE, SECRET_CANARY, STOP_INPUT,
  compiled, credentials, ms, native, relayEnvironment, seedFile,
} from "./session-host-native-claude-attach-route-windows-relay-native-support";

shareWindowsAclHelper();

test("real Windows review CLI: an argv-marked Stop authenticates from the current route's review credential", native, async (t) => {
  const relayCase = new NativeRelayCase(t);
  const stateRoot = await relayCase.stateRoot();
  const seed = await relayCase.createdSeed(stateRoot);
  const c = credentials();
  await relayCase.publish(stateRoot, seed, c, 1);
  const current = await relayCase.broker(c.pipe, ALLOW);
  const run = await relayCase.runChild([compiled("native-review-hook-relay"), "Stop", CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)],
    relayEnvironment(), STOP_INPUT);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(current.lines.length, 1, "one review request reached the current route's broker");
  const request = JSON.parse(current.lines[0]!) as Record<string, unknown>;
  assert.equal(request.type, "native_review_request");
  assert.equal(request.token, c.reviewToken);
  assert.equal(request.generation, GENERATION);
  assert.equal(request.instanceId, REVIEW_INSTANCE);
  for (const secret of [c.reviewToken, c.statusToken, SECRET_CANARY, seed.secret]) {
    assert.equal(`${run.stdout}${run.stderr}`.includes(secret), false, "no secret in output");
  }
  t.diagnostic(`cold review CLI (spawn to exit): ${ms(run.wallMs)}`);
  // A seed with no route: the standard not-reviewed notice, nothing dialed.
  const routeless = await relayCase.createdSeed(stateRoot);
  const refused = await relayCase.runChild([compiled("native-review-hook-relay"), "Stop", CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, routeless)],
    relayEnvironment(), STOP_INPUT);
  assert.equal(refused.code, 0);
  assert.match(refused.stdout, /automatic review unavailable for this turn \(unconfigured\)/u);
  assert.equal(current.connections, 1, "the refused attempt dialed nothing");
});
