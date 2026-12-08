/**
 * Native Windows proof that the exported MCP relay, with its production default
 * reader, authenticates the hello from the current protected route and dials
 * nothing for a missing route (#911/#912). The runner runs, unchanged and with
 * its default reader selected, in an owned subprocess whose natural close is
 * the fixture's settlement evidence. Fixture contract, ownership, and the
 * acceptance command live in
 * ./session-host-native-claude-attach-route-windows-relay-native-support.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { CLAUDE_ATTACH_ROUTE_ARG } from "../src/session-host/native-hook-relay";
import {
  GENERATION, NativeRelayCase, credentials, mcpClockMs, ms, native, seedFile,
} from "./session-host-native-claude-attach-route-windows-relay-native-support";

test("real Windows MCP relay: the production reader authenticates the hello from the current route, and a missing route dials nothing", native, async (t) => {
  const relayCase = new NativeRelayCase(t);
  const stateRoot = await relayCase.stateRoot();
  const seed = await relayCase.createdSeed(stateRoot);
  const c = credentials();
  await relayCase.publish(stateRoot, seed, c, 1);
  const current = await relayCase.broker(c.pipe, "hang-up");
  const relay = relayCase.mcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)], env: {},
    recovery: { initialDelayMs: 5_000, maxDelayMs: 5_000, maxConsecutiveFailures: 1 },
  });
  // The window starts at the runner's invocation (stamped in the subprocess on
  // the shared Windows monotonic clock; the handshake itself is bounded) and
  // is judged by when the broker received the hello, recorded in its data
  // handler, so a line that lands during shutdown cannot pass late.
  const started = await relay.started;
  const deadline = started + 10_000;
  while (current.firstLineAtMs === undefined && mcpClockMs() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  const helloAt = current.firstLineAtMs;
  relay.end();
  const { outcome, dials: dialed } = await relay.result;
  assert.equal(outcome.status, "ended");
  assert.deepEqual(dialed, [c.pipe], "only the current route's endpoint");
  assert.ok(helloAt !== undefined && helloAt <= deadline, "the broker received the hello within 10 seconds of runner invocation");
  const hello = JSON.parse(current.lines[0]!) as Record<string, unknown>;
  assert.equal(hello.type, "native_mcp_hello");
  assert.equal(hello.token, c.mcpToken);
  assert.equal(hello.generation, GENERATION);
  t.diagnostic(`MCP startup read to hello: ${ms(helloAt - started)}`);

  const routeless = await relayCase.createdSeed(stateRoot);
  const refused = relayCase.mcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, routeless)], env: {},
    recovery: { initialDelayMs: 5_000, maxDelayMs: 5_000, maxConsecutiveFailures: 1 },
  });
  // The bounded handshake arrives only after the runner was invoked, so the
  // three-second no-dial observation starts after confirmed startup.
  await refused.started;
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  refused.end();
  const { outcome: refusedOutcome, dials: refusedDials } = await refused.result;
  assert.equal(refusedOutcome.status, "ended");
  assert.deepEqual(refusedDials, [], "a missing route dials nothing");
  assert.equal(current.connections, 1);
});
