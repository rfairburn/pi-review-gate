/**
 * #911 real Windows native MCP broker-to-relay acceptance (Codex startup
 * catalog and continuity capacity): bad credentials, a first-open protocol
 * violation, and a withdrawn startup catalog fail closed.
 * One real Windows case per file (#935). The owned production-protected
 * fixture (withNativeCodexFixture), scope, secret hygiene, and the acceptance
 * command live in ./session-host-native-mcp-windows-relay-native-support.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type * as net from "node:net";
import test from "node:test";

import { NativeMcpRecoveringLane } from "../src/session-host/native-mcp-relay";
import { NATIVE_MCP_ERROR } from "../src/session-host/native-mcp-stdio";
import {
  CodexEndpoint, EXIT_DEADLINE_MS, NOT_SENT, PROOF_DEADLINE_MS, REPLY_DEADLINE_MS, bounded, native, waitFor,
  withNativeCodexFixture,
} from "./session-host-native-mcp-windows-relay-native-support";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

test("#911 real Windows: bad credentials, a first-open protocol violation, and a withdrawn startup catalog fail closed with nothing dispatched", native, async () => {
  await withNativeCodexFixture(async (context) => {
    const endpoint = new CodexEndpoint();
    const registration = context.register(endpoint);
    const { bootstrap } = registration;
    const staged = await context.stage(bootstrap);

    // Bad credentials: a protected launch whose bootstrap carries an unregistered token. Its catalog
    // is valid, but the broker's silent refusal suppresses the startup fallback.
    const decoyToken = randomBytes(32).toString("hex");
    const decoy = await context.stage({ ...bootstrap, token: decoyToken });
    const refusedDials: net.Socket[] = [];
    const refusedClient = context.client([bootstrap.token, decoyToken]);
    const refused = context.startRelay(decoy.bootstrapFile, refusedClient, (address) => context.dial(address, refusedDials));
    const refusedLane = await bounded(refused.started, PROOF_DEADLINE_MS, "bad-credential relay startup");
    assert.ok(refusedLane instanceof NativeMcpRecoveringLane);
    await refusedClient.initialize(REPLY_DEADLINE_MS);
    // State, not events, so an already-fired close cannot be missed: a dial that wrote its hello
    // and was then destroyed is one whose silent broker refusal the relay has observed.
    await waitFor(() => refusedDials.some((socket) => socket.bytesWritten > 0 && socket.destroyed),
      "the broker's silent refusal reached the relay", REPLY_DEADLINE_MS);
    refusedClient.list("startup-list");
    assert.equal((await refusedClient.response("startup-list", PROOF_DEADLINE_MS)).error?.code, NATIVE_MCP_ERROR.internalError,
      "a refusal keeps the startup discovery failure");
    assert.equal(refusedLane.startupCatalogServed, false);
    refusedClient.call("refused-call");
    assert.match((await refusedClient.response("refused-call", REPLY_DEADLINE_MS)).result.content[0].text, NOT_SENT);
    assert.equal(context.counts().activeConnections, 0, "no bad-credential connection was admitted");
    refusedClient.input.end();
    assert.deepEqual(await bounded(refused.outcome, EXIT_DEADLINE_MS, "bad-credential relay exit"),
      { status: "ended", reason: "input_ended", laneClosedFirst: false });

    // Protocol: a pipe that answers the hello with something other than ready ends the relay at its first open.
    let scriptedHellos = 0;
    const scripted = await context.scriptedPipe((socket) => socket.once("data", () => {
      scriptedHellos += 1;
      socket.end(`{"version":1,"type":"nope"}\n`);
    }));
    const protocolClient = context.client([bootstrap.token]);
    const protocol = context.startRelay(staged.bootstrapFile, protocolClient, () => context.dial(scripted, []));
    assert.deepEqual(await bounded(protocol.outcome, PROOF_DEADLINE_MS, "protocol relay exit"), { status: "protocol" });
    assert.equal(scriptedHellos, 1, "exactly one open was attempted");
    assert.deepEqual(protocolClient.frames, [], "the client was answered nothing");

    // Withdrawn: the host withdraws the catalog after relay startup, before the first listing.
    const proxy = await context.holdingProxy(context.broker.socketPath);
    const withdrawnClient = context.client([bootstrap.token]);
    const withdrawn = context.startRelay(staged.bootstrapFile, withdrawnClient, () => context.dial(proxy.address, []));
    const withdrawnLane = await bounded(withdrawn.started, PROOF_DEADLINE_MS, "withdrawn-catalog relay startup");
    assert.ok(withdrawnLane instanceof NativeMcpRecoveringLane);
    await withdrawnClient.initialize(REPLY_DEADLINE_MS);
    await waitFor(() => context.counts().activeConnections === 1, "held first ready", REPLY_DEADLINE_MS);
    assert.equal(staged.lease.withdrawStartupCatalog!(), true, "the lease withdrew its staged catalog");
    assert.equal(fs.existsSync(staged.catalogFile), false);
    withdrawnClient.list("startup-list");
    assert.equal((await withdrawnClient.response("startup-list", PROOF_DEADLINE_MS)).error?.code, NATIVE_MCP_ERROR.internalError,
      "a withdrawn catalog is re-verified away before it could answer");
    assert.equal(withdrawnLane.startupCatalogServed, false);
    assert.deepEqual(proxy.relayFrameTypes(), ["native_mcp_hello"], "no request crossed before ready");
    withdrawnClient.input.end();
    assert.deepEqual(await bounded(withdrawn.outcome, EXIT_DEADLINE_MS, "withdrawn-catalog relay exit"),
      { status: "ended", reason: "input_ended", laneClosedFirst: false });

    assert.equal(endpoint.listCalls + endpoint.calls.length, 0, "no denial path ever reached the owner");
    await waitFor(() => context.counts().activeConnections === 0, "every lane closed", REPLY_DEADLINE_MS);
    await context.cleanupLease(decoy);
    await context.cleanupLease(staged);
    assert.deepEqual(fs.readdirSync(context.fixture), []);
  });
});
