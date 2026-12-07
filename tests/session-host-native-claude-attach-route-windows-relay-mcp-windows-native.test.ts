/**
 * Native Windows proof that the exported MCP relay, with its production default
 * reader, authenticates the hello from the current protected route and dials
 * nothing for a missing route (#911/#912). Fixture contract, ownership, and the
 * acceptance command live in
 * ./session-host-native-claude-attach-route-windows-relay-native-support.
 */
import assert from "node:assert/strict";
import * as net from "node:net";
import { PassThrough } from "node:stream";
import test from "node:test";

import { CLAUDE_ATTACH_ROUTE_ARG } from "../src/session-host/native-hook-relay";
import {
  GENERATION, NativeRelayCase, credentials, ms, native, seedFile,
} from "./session-host-native-claude-attach-route-windows-relay-native-support";

test("real Windows MCP relay: the production reader authenticates the hello from the current route, and a missing route dials nothing", native, async (t) => {
  const relayCase = new NativeRelayCase(t);
  const stateRoot = await relayCase.stateRoot();
  const seed = await relayCase.createdSeed(stateRoot);
  const c = credentials();
  await relayCase.publish(stateRoot, seed, c, 1);
  const current = await relayCase.broker(c.pipe, "hang-up");
  const dialed: string[] = [];
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const started = performance.now();
  const relay = relayCase.mcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)], env: {}, input, output,
    recovery: { initialDelayMs: 5_000, maxDelayMs: 5_000, maxConsecutiveFailures: 1 },
    connect: (socketPath) => { dialed.push(socketPath); return net.createConnection({ path: socketPath }); },
  });
  const deadline = performance.now() + 10_000;
  while (current.lines.length === 0 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  const helloMs = performance.now() - started;
  input.end();
  assert.equal((await relay).status, "ended");
  assert.deepEqual(dialed, [c.pipe], "only the current route's endpoint");
  const hello = JSON.parse(current.lines[0]!) as Record<string, unknown>;
  assert.equal(hello.type, "native_mcp_hello");
  assert.equal(hello.token, c.mcpToken);
  assert.equal(hello.generation, GENERATION);
  t.diagnostic(`MCP startup read to hello: ${ms(helloMs)}`);

  const routeless = await relayCase.createdSeed(stateRoot);
  const refusedDials: string[] = [];
  const refusedInput = new PassThrough();
  const refusedOutput = new PassThrough();
  refusedOutput.resume();
  const refused = relayCase.mcpRelay({
    argv: [CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, routeless)], env: {}, input: refusedInput, output: refusedOutput,
    recovery: { initialDelayMs: 5_000, maxDelayMs: 5_000, maxConsecutiveFailures: 1 },
    connect: (socketPath) => { refusedDials.push(socketPath); return net.createConnection({ path: socketPath }); },
  });
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  refusedInput.end();
  assert.equal((await refused).status, "ended");
  assert.deepEqual(refusedDials, [], "a missing route dials nothing");
  assert.equal(current.connections, 1);
});
