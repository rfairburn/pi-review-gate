/**
 * Native Windows self-checks for the per-case ownership teardown shared by the
 * marked Claude relay proofs (#918): an open named-pipe connection is joined
 * before teardown completes, and a case canceled while broker setup is still
 * pending refuses new work and closes the late listener. No fixture root,
 * store call, or relay launch is involved: each check drives the case's own
 * teardown directly and also registers it with node:test as a fallback.
 * Fixture contract and the acceptance command live in
 * ./session-host-native-claude-attach-route-windows-relay-native-support.
 */
import assert from "node:assert/strict";
import * as net from "node:net";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";

import {
  ACK, NativeRelayCase, SESSION_START, compiled, native, pipeName, relayEnvironment,
} from "./session-host-native-claude-attach-route-windows-relay-native-support";
import { waitForProcessClose } from "./helpers/owned-fixture-root";

/** A case whose single teardown the check runs itself; node:test runs it only if the check did not. */
function detachedCase(t: TestContext): { relayCase: NativeRelayCase; diagnostics: string[]; teardown: () => Promise<void> } {
  const hooks: Array<() => void | Promise<void>> = [];
  const diagnostics: string[] = [];
  const relayCase = new NativeRelayCase({ after: (fn) => { hooks.push(fn); }, diagnostic: (line) => { diagnostics.push(line); } });
  assert.equal(hooks.length, 1, "the case registers exactly one teardown at construction");
  let running: Promise<void> | undefined;
  // Called synchronously, so the case is marked closing before anything else runs.
  const teardown = (): Promise<void> => (running ??= Promise.resolve(hooks[0]!()));
  t.after(() => teardown());
  return { relayCase, diagnostics, teardown };
}

/**
 * Resolves on connect and rejects on the connection's error. The socket's close
 * is bound before use, and a bounded destroy-and-join fallback is registered
 * before the caller can await or assert anything, so an unexpected connection
 * that fails an assertion is still confirmed closed.
 */
function dial(t: TestContext, pipe: string): { socket: net.Socket; connected: Promise<void>; closed: Promise<void> } {
  const socket = net.createConnection({ path: pipe });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const connected = new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  socket.on("error", () => undefined);
  t.after(async () => {
    socket.destroy();
    assert.equal(await waitForProcessClose(closed), true, `probe socket did not close: ${pipe}`);
  });
  return { socket, connected, closed };
}

test("native relay case teardown joins an open broker connection before it completes", native, async (t) => {
  const { relayCase, diagnostics, teardown } = detachedCase(t);
  const pipe = pipeName();
  const broker = await relayCase.broker(pipe, ACK);
  const client = dial(t, pipe);
  await client.connected;
  // The broker's answer proves it accepted this connection, which stays open.
  const answered = new Promise<Buffer>((resolve) => client.socket.once("data", resolve));
  client.socket.write('{"probe":true}\n');
  assert.deepEqual(await answered, ACK);
  assert.equal(broker.connections, 1);
  assert.deepEqual(broker.lines, ['{"probe":true}']);

  await teardown();
  assert.deepEqual(diagnostics, [], "every owned resource confirmed closed; no root was owned");
  assert.equal(await waitForProcessClose(client.closed), true, "the client observed the broker closing its connection");
  const late = dial(t, pipe);
  await assert.rejects(late.connected, "the broker's pipe no longer accepts connections");
  assert.equal(await waitForProcessClose(late.closed), true);
  await assert.rejects(relayCase.broker(pipeName(), ACK), /tearing down/u);
});

test("a canceled native relay case refuses new work and closes a broker whose listen was pending", native, async (t) => {
  const { relayCase, diagnostics, teardown } = detachedCase(t);
  const pipe = pipeName();
  const pending = relayCase.broker(pipe, ACK);
  // Cancellation begins before the broker's listen settles.
  const tearing = teardown();
  await assert.rejects(pending, /tearing down/u);
  await tearing;
  assert.deepEqual(diagnostics, [], "the late listener confirmed closed");
  const late = dial(t, pipe);
  await assert.rejects(late.connected, "the late listener was closed, not leaked");
  assert.equal(await waitForProcessClose(late.closed), true);
  await assert.rejects(relayCase.runChild([compiled("native-hook-relay")], relayEnvironment(), SESSION_START), /tearing down/u);
  await assert.rejects(relayCase.stateRoot(), /tearing down/u);
  await assert.rejects(relayCase.createdSeed("unused-state-root"), /tearing down/u);
  assert.throws(() => relayCase.mcpRelay({ input: new PassThrough(), connect: (socketPath) => net.createConnection({ path: socketPath }) }), /tearing down/u);
});
