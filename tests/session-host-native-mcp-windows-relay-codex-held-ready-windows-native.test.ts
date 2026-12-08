/**
 * #911 real Windows native MCP broker-to-relay acceptance (Codex startup
 * catalog and continuity capacity): a held first broker ready keeps the
 * protected startup catalog session.
 * One real Windows case per file (#935). The owned production-protected
 * fixture (withNativeCodexFixture), scope, secret hygiene, and the acceptance
 * command live in ./session-host-native-mcp-windows-relay-native-support.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import type * as net from "node:net";
import test from "node:test";

import { NativeMcpRecoveringLane } from "../src/session-host/native-mcp-relay";
import {
  BROKER_TOOLS, CodexEndpoint, EXIT_DEADLINE_MS, NOT_SENT, PROOF_DEADLINE_MS, RAN, REPLY_DEADLINE_MS, STARTUP_TOOLS, THREAD_A,
  bounded, native, waitFor, withNativeCodexFixture,
} from "./session-host-native-mcp-windows-relay-native-support";

test("#911 real Windows: a held first broker ready keeps the protected startup catalog session; nothing is dispatched before ready, then exactly one call", native, async () => {
  await withNativeCodexFixture(async (context) => {
    const endpoint = new CodexEndpoint();
    const registration = context.register(endpoint);
    const staged = await context.stage(registration.bootstrap);
    const proxy = await context.holdingProxy(context.broker.socketPath);
    const dials: net.Socket[] = [];
    const client = context.client([registration.bootstrap.token]);
    // The production trust rule approves the broker's pipe; only then is the dial sent through the holding proxy.
    const relay = context.startRelay(staged.bootstrapFile, client, () => context.dial(proxy.address, dials));
    const lane = await bounded(relay.started, PROOF_DEADLINE_MS, "relay startup through the production readers");
    assert.ok(lane instanceof NativeMcpRecoveringLane);
    await client.initialize(REPLY_DEADLINE_MS);
    await waitFor(() => context.counts().activeConnections === 1, "the hello was admitted; its ready is withheld", REPLY_DEADLINE_MS);
    assert.equal(lane.connected, false);

    // The first listing cannot acquire the held broker: the original staged catalog answers it.
    client.list("startup-list");
    const startup = await client.response("startup-list", PROOF_DEADLINE_MS);
    assert.equal(startup.error, undefined, "no startup error that would make the client end this server");
    assert.deepEqual(startup.result.tools, STARTUP_TOOLS, "exactly the launch's original staged catalog");
    assert.equal(lane.startupCatalogServed, true);
    assert.equal(endpoint.listCalls, 0, "the owner was never reached");
    assert.deepEqual(proxy.relayFrameTypes(), ["native_mcp_hello"], "no request crossed the pipe before ready");

    // A call before ready waits, bounded, for the authenticated broker and is answered "not sent".
    client.call("early-call");
    assert.match((await client.response("early-call", REPLY_DEADLINE_MS)).result.content[0].text, NOT_SENT);
    assert.equal(endpoint.calls.length, 0, "nothing was dispatched before ready");
    assert.deepEqual(proxy.relayFrameTypes(), ["native_mcp_hello"]);

    // The late ready arrives on the same first pipe connection: rediscovery is announced, nothing is replayed.
    proxy.release();
    await waitFor(() => lane.connected, "the late ready was adopted", REPLY_DEADLINE_MS);
    await waitFor(() => client.notified("notifications/tools/list_changed"), "rediscovery announced", REPLY_DEADLINE_MS);
    assert.equal(dials.length, 1, "the same relay leg; no redial");
    assert.equal(lane.recoveries, 0);
    assert.equal(endpoint.listCalls + endpoint.calls.length, 0, "neither the listing nor the early call was replayed");

    // Exactly one call reaches the owner through the broker's named pipe.
    client.call("call", { task: "x" });
    assert.deepEqual((await client.response("call", REPLY_DEADLINE_MS)).result, RAN);
    assert.deepEqual(endpoint.calls, [{ name: "SubtasksStart", arguments: { task: "x" }, threadId: THREAD_A }]);
    assert.deepEqual(proxy.relayRequestOps(), ["call"]);

    // A later listing is the ordinary live path: the broker's own answer.
    client.list("relist");
    assert.deepEqual((await client.response("relist", REPLY_DEADLINE_MS)).result.tools, BROKER_TOOLS);
    assert.equal(endpoint.listCalls, 1);
    assert.equal(endpoint.calls.length, 1);

    client.input.end();
    assert.deepEqual(await bounded(relay.outcome, EXIT_DEADLINE_MS, "relay exit after input end"),
      { status: "ended", reason: "input_ended", laneClosedFirst: false });
    await waitFor(() => context.counts().activeConnections === 0, "the broker observed the lane close", REPLY_DEADLINE_MS);
    assert.equal(fs.existsSync(staged.catalogFile), true, "the relay never consumes the catalog; the lease removes it");
    assert.equal(fs.existsSync(staged.bootstrapFile), true, "a continuity bootstrap is never consumed");
    await context.cleanupLease(staged);
    assert.deepEqual(fs.readdirSync(context.fixture), []);
  });
});
