/**
 * #911 real Windows native MCP broker-to-relay acceptance (Codex startup
 * catalog and continuity capacity): with all 16 authenticated Codex slots
 * held, capacity is temporary and evicts nobody.
 * One real Windows case per file (#935). The owned production-protected
 * fixture (withNativeCodexFixture), scope, secret hygiene, and the acceptance
 * command live in ./session-host-native-mcp-windows-relay-native-support.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type * as net from "node:net";
import test from "node:test";

import { __test as brokerTest } from "../src/session-host/broker";
import { encodeNativeMcpHello } from "../src/session-host/native-mcp-protocol";
import { NativeMcpRecoveringLane } from "../src/session-host/native-mcp-relay";
import {
  BROKER_TOOLS, CodexEndpoint, EXIT_DEADLINE_MS, NOT_SENT, PROOF_DEADLINE_MS, RAN, RECOVERY, REPLY_DEADLINE_MS, STARTUP_TOOLS,
  THREAD_A, bounded, native, variantHello, waitFor, withNativeCodexFixture, type RawPipeClient,
} from "./session-host-native-mcp-windows-relay-native-support";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

async function settle(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test("#911 real Windows: with all 16 authenticated Codex slots held, capacity is temporary and evicts nobody; one freed slot serves the same relay session exactly one call", native, async () => {
  await withNativeCodexFixture(async (context) => {
    const limit = brokerTest.nativeMcpCodexConnectionLimit;
    assert.equal(limit, 16, "the fixed concurrent bound of a Codex registration");
    const endpoint = new CodexEndpoint();
    const registration = context.register(endpoint);
    const { bootstrap } = registration;
    const staged = await context.stage(bootstrap);

    // Fill every authenticated slot over the real named pipe.
    const incumbents: RawPipeClient[] = [];
    for (let index = 0; index < limit; index += 1) incumbents.push(await context.authenticate(bootstrap));
    assert.equal(context.counts().activeConnections, limit);
    const beyond = await context.helloUntilClosed(encodeNativeMcpHello(bootstrap), "a valid hello beyond the bound");
    assert.deepEqual(beyond.frames, [{ version: 1, type: "native_mcp_capacity" }], "one capacity frame, never ready");
    // Bad credentials at the bound are refused silently: no capacity frame reveals the registration.
    const badToken = await context.helloUntilClosed(variantHello(bootstrap, { token: randomBytes(32).toString("hex") }), "a wrong token at the bound");
    assert.deepEqual(badToken.frames, [], "a wrong token closes silently");
    const stale = await context.helloUntilClosed(variantHello(bootstrap, { generation: randomUUID() }), "a stale generation at the bound");
    assert.deepEqual(stale.frames, [], "a stale generation closes silently");

    // The relay dials the broker's real pipe itself; the seam only records each production dial.
    const dials: net.Socket[] = [];
    const client = context.client([bootstrap.token]);
    const relay = context.startRelay(staged.bootstrapFile, client, (address) => context.dial(address, dials));
    const lane = await bounded(relay.started, PROOF_DEADLINE_MS, "relay startup through the production readers");
    assert.ok(lane instanceof NativeMcpRecoveringLane);
    // Before any tools request (so no failed discovery can be what keeps rechecks running), the
    // capacity answers must outlast the ordinary failure budget. Generic failures would make the
    // lane dormant after maxConsecutiveFailures attempts, with no further dial.
    await waitFor(() => dials.length >= RECOVERY.maxConsecutiveFailures + 1,
      "capacity answers are retried past the ordinary failure budget", REPLY_DEADLINE_MS);
    assert.equal(lane.dormant, false, "capacity is never counted toward the burst");
    assert.equal(lane.isClosed, false);
    assert.equal(lane.connected, false);
    assert.equal(endpoint.listCalls + endpoint.calls.length, 0);
    await client.initialize(REPLY_DEADLINE_MS);

    // Capacity is temporary: the first listing gets the original staged catalog, and nothing is dispatched.
    client.list("startup-list");
    const startup = await client.response("startup-list", PROOF_DEADLINE_MS);
    assert.equal(startup.error, undefined);
    assert.deepEqual(startup.result.tools, STARTUP_TOOLS, "exactly the launch's original staged catalog");
    assert.equal(lane.startupCatalogServed, true);
    client.call("early-call");
    assert.match((await client.response("early-call", REPLY_DEADLINE_MS)).result.content[0].text, NOT_SENT);
    assert.equal(endpoint.listCalls + endpoint.calls.length, 0, "nothing was dispatched while saturated");
    const dialsAfterAnswer = dials.length;
    await waitFor(() => dials.length >= dialsAfterAnswer + 3, "capped rechecks continue while saturated", REPLY_DEADLINE_MS);
    assert.equal(lane.connected, false);
    assert.equal(lane.isClosed, false, "capacity never ends the relay");
    assert.equal(lane.dormant, false, "capacity never exhausts the recovery burst");
    assert.equal(lane.startupFailure, undefined);
    assert.equal(incumbents.some((incumbent) => incumbent.closed), false, "no incumbent was evicted");
    assert.equal(context.counts().activeConnections, limit);

    // Free one slot: the same relay session takes it, announces rediscovery, and stops rechecking.
    incumbents[0]!.socket.destroy();
    await waitFor(() => lane.connected, "the freed slot was taken by the waiting relay", REPLY_DEADLINE_MS);
    await waitFor(() => client.notified("notifications/tools/list_changed"), "rediscovery announced", REPLY_DEADLINE_MS);
    assert.ok(lane.recoveries >= 1, "a later attempt, not the first, connected");
    assert.equal(context.counts().activeConnections, limit, "the relay holds exactly the freed slot");
    assert.equal(incumbents.slice(1).some((incumbent) => incumbent.closed), false, "the other incumbents were not evicted");
    const dialsAtConnect = dials.length;
    await settle(4 * RECOVERY.maxDelayMs);
    assert.equal(dials.length, dialsAtConnect, "rechecks stop once a live lane exists");

    // Exactly one call reaches the owner; a later listing is the broker's own answer.
    client.call("call", { task: "after-capacity" });
    assert.deepEqual((await client.response("call", REPLY_DEADLINE_MS)).result, RAN);
    assert.deepEqual(endpoint.calls, [{ name: "SubtasksStart", arguments: { task: "after-capacity" }, threadId: THREAD_A }]);
    client.list("relist");
    assert.deepEqual((await client.response("relist", REPLY_DEADLINE_MS)).result.tools, BROKER_TOOLS);
    assert.equal(endpoint.listCalls, 1);

    // The bound still holds with the relay inside it, and the relay is not displaced by a newcomer.
    const later = await context.helloUntilClosed(encodeNativeMcpHello(bootstrap), "a valid hello at the bound again");
    assert.deepEqual(later.frames, [{ version: 1, type: "native_mcp_capacity" }]);
    assert.equal(lane.connected, true);
    assert.equal(endpoint.calls.length, 1, "nothing was replayed");

    client.input.end();
    assert.deepEqual(await bounded(relay.outcome, EXIT_DEADLINE_MS, "relay exit after input end"),
      { status: "ended", reason: "input_ended", laneClosedFirst: false });
    for (const incumbent of incumbents) incumbent.socket.destroy();
    await waitFor(() => context.counts().activeConnections === 0, "every connection closed", REPLY_DEADLINE_MS);
    await context.cleanupLease(staged);
    assert.deepEqual(fs.readdirSync(context.fixture), []);
  });
});
