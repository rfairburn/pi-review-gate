/**
 * Negotiation regressions for the opt-in `pi-peer-routes-messaging-v1`
 * extension of the routes transport over real loopback TLS: every old-peer
 * combination keeps its exact previous outcome, and a negotiated pair carries
 * one live request end to end.
 *
 * Every fixture is synthetic and bound to an owned loopback port. Each
 * listener, client, and route instance is closed by the test or `t.after`.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
	APP_SUBPROTOCOL,
	ROUTES_MESSAGING_SUBPROTOCOL,
	ROUTES_SUBPROTOCOL,
	createInMemoryAcceptedPeerStore,
	createInMemoryDirectionalGrantStore,
	createPeerHost,
	isPeerTransportError,
	peerAppLaneForSubprotocol,
	type OwnedPeerIdentity,
	type PeerAppChannel,
	type PeerClient,
	type PeerHostOptions,
} from "../src/session-host/network/index";
import { PeerRoutes } from "../src/session-host/network/peer-routes";
import { sessionPeerHostId, type SessionPeerRequest } from "../src/session-host/session-peer";
import { deferred, newIdentity, rawTlsExchange, startClient, startHost, upgradeRequestText, withTimeout, type HostFixture } from "./session-host-network-helpers";

function isCode(code: string): (error: unknown) => boolean {
	return (error: unknown) => isPeerTransportError(error) && error.code === code;
}

function pinnedServerKey(): never {
	throw new Error("remembered");
}

async function pairedHost(
	t: TestContext,
	options: Omit<PeerHostOptions, "identity" | "acceptedPeers" | "grants" | "onPairingRequest">,
): Promise<{ fixture: HostFixture; client: PeerClient; clientIdentity: OwnedPeerIdentity; hostIdentity: OwnedPeerIdentity }> {
	const hostIdentity = await newIdentity("B-laptop");
	const clientIdentity = await newIdentity("A-phone");
	const fixture = await startHost(t, {
		identity: hostIdentity,
		onPairingRequest: (request) => {
			request.approve();
		},
		...options,
	});
	const { client } = startClient(t, clientIdentity);
	const result = await client.pair({ port: fixture.port, approveServerKey: () => "accept" });
	assert.equal(result.ok, true);
	return { fixture, client, clientIdentity, hostIdentity };
}

test("messaging subprotocol is distinct, never a lane, and its options require routes", async (t) => {
	assert.equal(ROUTES_MESSAGING_SUBPROTOCOL, "pi-peer-routes-messaging-v1");
	assert.notEqual(ROUTES_MESSAGING_SUBPROTOCOL, ROUTES_SUBPROTOCOL);
	assert.equal(peerAppLaneForSubprotocol(ROUTES_MESSAGING_SUBPROTOCOL), null);
	const hostIdentity = await newIdentity("B-laptop");
	for (const options of [{ messaging: true }, { routes: true, messaging: "yes" }]) {
		assert.throws(
			() =>
				createPeerHost({
					identity: hostIdentity,
					acceptedPeers: createInMemoryAcceptedPeerStore(),
					grants: createInMemoryDirectionalGrantStore(),
					...(options as object),
				}),
			isCode("INVALID_ARGUMENT"),
		);
	}
	const { fixture, client } = await pairedHost(t, { routes: true, messaging: true, onAppChannel: () => undefined });
	await assert.rejects(
		client.connectApp({ port: fixture.port, messaging: true, approveServerKey: pinnedServerKey }),
		isCode("INVALID_ARGUMENT"),
	);
	await assert.rejects(
		client.connectApp({ port: fixture.port, routes: true, messaging: 1 as unknown as boolean, approveServerKey: pinnedServerKey }),
		isCode("INVALID_ARGUMENT"),
	);
	assert.equal(client.activeOperationCount, 0);
	assert.equal(fixture.stats.upgrades, 0);
});

test("every old-peer combination keeps its previous negotiated outcome", async (t) => {
	const cases = [
		{ host: { routes: true, messaging: true }, client: { routes: true, messaging: true }, routes: true, messaging: true },
		{ host: { routes: true }, client: { routes: true, messaging: true }, routes: true, messaging: false },
		{ host: {}, client: { routes: true, messaging: true }, routes: false, messaging: false },
		{ host: { routes: true, messaging: true }, client: { routes: true }, routes: true, messaging: false },
		{ host: { routes: true, messaging: true }, client: {}, routes: false, messaging: false },
	];
	for (const entry of cases) {
		const hostSide = deferred<PeerAppChannel>();
		const { fixture, client } = await pairedHost(t, { ...entry.host, onAppChannel: (channel) => hostSide.resolve(channel) });
		const channel = await client.connectApp({ port: fixture.port, ...entry.client, approveServerKey: pinnedServerKey });
		const server = await withTimeout(hostSide.promise, 3000, "channel never reached onAppChannel");
		for (const end of [channel, server]) {
			assert.equal(end.lane, "app");
			assert.equal(end.routes === true, entry.routes, JSON.stringify(entry));
			assert.equal(end.messaging === true, entry.messaging, JSON.stringify(entry));
			if (!entry.messaging) assert.equal("messaging" in end, false);
			if (!entry.routes) assert.equal("routes" in end, false);
		}
		await channel.close();
		await withTimeout(server.closed, 3000, "channel did not settle");
	}
});

test("raw upgrades select messaging only when offered to an opted-in host", async (t) => {
	const routesOnly = await pairedHost(t, { routes: true, onAppChannel: () => undefined });
	const messagingHost = await pairedHost(t, { routes: true, messaging: true, onAppChannel: () => undefined });
	const exchange = (port: number, identity: OwnedPeerIdentity, protocol: string) =>
		rawTlsExchange({ port, identity, request: upgradeRequestText({ protocol }), timeoutMs: 400 });
	const fullOffer = `${ROUTES_MESSAGING_SUBPROTOCOL}, ${ROUTES_SUBPROTOCOL}, ${APP_SUBPROTOCOL}`;
	const selected = (text: string, protocol: string) =>
		assert.match(text, new RegExp(`sec-websocket-protocol: ${protocol}\\r\\n`, "i"));

	selected((await exchange(routesOnly.fixture.port, routesOnly.clientIdentity, fullOffer)).text, ROUTES_SUBPROTOCOL);
	selected((await exchange(messagingHost.fixture.port, messagingHost.clientIdentity, fullOffer)).text, ROUTES_MESSAGING_SUBPROTOCOL);
	const routesOffer = `${ROUTES_SUBPROTOCOL}, ${APP_SUBPROTOCOL}`;
	selected((await exchange(messagingHost.fixture.port, messagingHost.clientIdentity, routesOffer)).text, ROUTES_SUBPROTOCOL);
	const alone = await exchange(routesOnly.fixture.port, routesOnly.clientIdentity, ROUTES_MESSAGING_SUBPROTOCOL);
	assert.match(alone.text, /^HTTP\/1\.1 400/);
	// The same pairing and grant gates apply.
	const stranger = await newIdentity("Stranger");
	assert.match((await exchange(messagingHost.fixture.port, stranger, fullOffer)).text, /^HTTP\/1\.1 403/);
});

test("a negotiated pair carries one request end to end over real TLS", async (t) => {
	const hostSide = deferred<PeerAppChannel>();
	const { fixture, client, clientIdentity, hostIdentity } = await pairedHost(t, {
		routes: true,
		messaging: true,
		onAppChannel: (channel) => hostSide.resolve(channel),
	});
	const received: Array<{ from: string; request: SessionPeerRequest }> = [];
	const make = (own: OwnedPeerIdentity, remote: OwnedPeerIdentity) =>
		new PeerRoutes({
			ownKey: own.key,
			label: "Node",
			authorize: (peer) => peer.keyId === remote.key.keyId,
			requestReverse: () => undefined,
			accept: (channel) => void channel.close(),
			changed: () => undefined,
			onMessage: async (from, request) => {
				received.push({ from, request });
				return { type: "send", result: "accepted" };
			},
		});
	const clientRoutes = make(clientIdentity, hostIdentity);
	const hostRoutes = make(hostIdentity, clientIdentity);
	for (const routes of [clientRoutes, hostRoutes]) {
		routes.configure({ bidirectionalSyncEnabled: true, relayHostsEnabled: false, allowHostRelay: false });
	}
	t.after(() => {
		clientRoutes.close();
		hostRoutes.close();
	});
	const channel = await client.connectApp({ port: fixture.port, routes: true, messaging: true, approveServerKey: pinnedServerKey });
	clientRoutes.attach(channel, true);
	hostRoutes.attach(await withTimeout(hostSide.promise, 3000, "host channel"), false);
	const hostHostId = sessionPeerHostId(hostIdentity.key.keyId);
	const clientHostId = sessionPeerHostId(clientIdentity.key.keyId);
	const deadline = Date.now() + 3000;
	while (!clientRoutes.messagingHosts().includes(hostHostId) && Date.now() < deadline) {
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
	}
	assert.deepEqual(clientRoutes.messagingHosts(), [hostHostId]);
	const envelope = {
		from: {
			hostId: clientHostId,
			sessionId: "s_" + "a".repeat(43),
			hostName: "A",
			sessionName: "A session",
			harness: "claude" as const,
			model: null,
			workspace: "/w",
			activity: "busy" as const,
			available: true,
		},
		to: { hostId: hostHostId, sessionId: "s_" + "b".repeat(43) },
		message: "hello over TLS",
		messageId: randomUUID(),
	};
	const response = await clientRoutes.message(hostHostId, { type: "send", envelope }, new AbortController().signal);
	assert.deepEqual(response, { type: "send", result: "accepted" });
	assert.equal(received.length, 1);
	assert.equal(received[0].from, clientHostId);
	await channel.close();
});
