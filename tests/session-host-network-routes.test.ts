/**
 * Focused regressions for the opt-in negotiated routes transport
 * (`pi-peer-routes-v1`) on the existing `/app` TLS listener: negotiation over
 * real TLS, every legacy combination, message bounds, and early delivery.
 *
 * Every fixture is synthetic, in-memory, and bound to an owned loopback port.
 * Each listener and socket is closed by `t.after`; no product state, keys,
 * files, or listeners outside the test process are touched.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import tls from "node:tls";
import type { TLSSocket } from "node:tls";
import test, { type TestContext } from "node:test";
import {
	APP_SUBPROTOCOL,
	CONTENT_SUBPROTOCOL,
	ROUTES_SUBPROTOCOL,
	ROUTE_PREFIX_BYTES,
	createPeerHost,
	createInMemoryAcceptedPeerStore,
	createInMemoryDirectionalGrantStore,
	isPeerTransportError,
	peerAppLaneForSubprotocol,
	peerMaxMessageBytes,
	DEFAULT_PEER_TRANSPORT_BOUNDS,
	type OwnedPeerIdentity,
	type PeerAppChannel,
	type PeerClient,
	type PeerHostOptions,
} from "../src/session-host/network/index";
import {
	deferred,
	maskedBinaryFrame,
	maskedFrame,
	newIdentity,
	rawTlsExchange,
	startClient,
	startHost,
	upgradeRequestText,
	withTimeout,
	type HostFixture,
} from "./session-host-network-helpers";

const MAX = DEFAULT_PEER_TRANSPORT_BOUNDS.maxWebSocketMessageBytes;
const ROUTES_OFFER = `${ROUTES_SUBPROTOCOL}, ${APP_SUBPROTOCOL}`;

function isCode(code: string): (error: unknown) => boolean {
	return (error: unknown) => isPeerTransportError(error) && error.code === code;
}

function delay(ms: number): Promise<void> {
	return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** A route-prefixed control message, as a peer would send `hello` at start. */
function controlMessage(value: unknown): Buffer {
	const prefix = Buffer.alloc(ROUTE_PREFIX_BYTES);
	prefix.writeUInt32BE(0xffffffff, 0);
	return Buffer.concat([prefix, Buffer.from(JSON.stringify(value), "utf8")]);
}

async function pairedHost(
	t: TestContext,
	options: Omit<PeerHostOptions, "identity" | "acceptedPeers" | "grants" | "onPairingRequest">,
): Promise<{ fixture: HostFixture; client: PeerClient; clientIdentity: OwnedPeerIdentity }> {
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
	return { fixture, client, clientIdentity };
}

/** The pinned remembered key must be used; a prompt here would be a regression. */
function pinnedServerKey(): never {
	throw new Error("remembered");
}

interface ParsedFrame {
	readonly opcode: number;
	readonly payload: Buffer;
}

/** Parse complete WebSocket frames (masked or not) from the front of `buffer`. */
function parseFrames(buffer: Buffer): { frames: ParsedFrame[]; rest: Buffer } {
	const frames: ParsedFrame[] = [];
	let offset = 0;
	for (;;) {
		if (buffer.length - offset < 2) break;
		const opcode = buffer[offset] & 0x0f;
		const masked = (buffer[offset + 1] & 0x80) !== 0;
		let length = buffer[offset + 1] & 0x7f;
		let cursor = offset + 2;
		if (length === 126) {
			if (buffer.length - cursor < 2) break;
			length = buffer.readUInt16BE(cursor);
			cursor += 2;
		} else if (length === 127) {
			if (buffer.length - cursor < 8) break;
			length = Number(buffer.readBigUInt64BE(cursor));
			cursor += 8;
		}
		const maskBytes = masked ? 4 : 0;
		if (buffer.length - cursor < maskBytes + length) break;
		const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
		cursor += maskBytes;
		const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
		if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
		frames.push({ opcode, payload });
		offset = cursor + length;
	}
	return { frames, rest: buffer.subarray(offset) };
}

/** Unmasked server-to-client frame. */
function serverFrame(opcode: number, payload: Buffer): Buffer {
	let header: Buffer;
	if (payload.length < 126) {
		header = Buffer.from([0x80 | opcode, payload.length]);
	} else if (payload.length < 65_536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 126;
		header.writeUInt16BE(payload.length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(payload.length), 2);
	}
	return Buffer.concat([header, payload]);
}

function closePayload(code: number): Buffer {
	const payload = Buffer.alloc(2);
	payload.writeUInt16BE(code, 0);
	return payload;
}

/** Collects frames from one owned raw socket and resolves the first close code. */
function frameReader(socket: TLSSocket, initial: Buffer = Buffer.alloc(0)) {
	let buffer = initial;
	const frames: ParsedFrame[] = [];
	const closeCode = deferred<number>();
	const pong = deferred<void>();
	const drain = (): void => {
		const parsed = parseFrames(buffer);
		buffer = Buffer.from(parsed.rest);
		for (const frame of parsed.frames) {
			frames.push(frame);
			if (frame.opcode === 0xa) pong.resolve();
			if (frame.opcode === 0x8) closeCode.resolve(frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005);
		}
	};
	socket.on("data", (chunk: Buffer) => {
		buffer = Buffer.concat([buffer, chunk]);
		drain();
	});
	drain();
	return { frames, closeCode: closeCode.promise, pong: pong.promise };
}

/** Owned raw WebSocket client offering an explicit protocol header value. */
async function openRawUpgrade(
	t: TestContext,
	port: number,
	identity: OwnedPeerIdentity,
	protocol: string,
): Promise<{ socket: TLSSocket; head: string; reader: ReturnType<typeof frameReader> }> {
	const socket = tls.connect({
		host: "127.0.0.1",
		port,
		cert: identity.certificatePem,
		key: identity.privateKeyPem,
		rejectUnauthorized: false,
	});
	t.after(() => socket.destroy());
	socket.on("error", () => {
		// Disposal is owned by t.after.
	});
	await withTimeout(
		new Promise<void>((resolve, reject) => {
			socket.once("secureConnect", resolve);
			socket.once("error", reject);
		}),
		3000,
		"raw TLS handshake timed out",
	);
	const { head, rest } = await withTimeout(
		new Promise<{ head: string; rest: Buffer }>((resolve, reject) => {
			let buffer = Buffer.alloc(0);
			const onData = (chunk: Buffer): void => {
				buffer = Buffer.concat([buffer, chunk]);
				const boundary = buffer.indexOf("\r\n\r\n");
				if (boundary < 0) return;
				socket.off("data", onData);
				resolve({
					head: buffer.subarray(0, boundary + 4).toString("utf8"),
					rest: Buffer.from(buffer.subarray(boundary + 4)),
				});
			};
			socket.on("data", onData);
			socket.once("close", () => reject(new Error("raw upgrade closed")));
			socket.write(upgradeRequestText({ protocol }));
		}),
		3000,
		"raw upgrade timed out",
	);
	assert.match(head, /^HTTP\/1\.1 101/);
	return { socket, head, reader: frameReader(socket, rest) };
}

interface FakeServerConnection {
	readonly offered: string | null;
	readonly socket: TLSSocket;
	readonly reader: ReturnType<typeof frameReader>;
}

/**
 * Owned fake routes host for client-side checks that need byte-exact control:
 * it answers the upgrade with the chosen protocol and writes any initial frames
 * in the very same write as the 101 response, so they reach the client's ws
 * as upgrade `head` before the caller could possibly register a handler.
 */
async function startFakeServer(
	t: TestContext,
	choose: (offered: string | null) => string,
	initialFrames: (offered: string | null) => Buffer[] = () => [],
): Promise<{ port: number; connections: Promise<FakeServerConnection>[] }> {
	const identity = await newIdentity("Fake-host");
	const sockets = new Set<TLSSocket>();
	const connections: Promise<FakeServerConnection>[] = [];
	const resolvers: Array<(connection: FakeServerConnection) => void> = [];
	for (let i = 0; i < 4; i += 1) {
		connections.push(new Promise<FakeServerConnection>((resolve) => resolvers.push(resolve)));
	}
	let next = 0;
	const server = tls.createServer(
		{ key: identity.privateKeyPem, cert: identity.certificatePem, requestCert: true, rejectUnauthorized: false },
		(socket: TLSSocket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.on("error", () => {
				// Disposal is owned by t.after.
			});
			let buffer = Buffer.alloc(0);
			const onData = (chunk: Buffer): void => {
				buffer = Buffer.concat([buffer, chunk]);
				const boundary = buffer.indexOf("\r\n\r\n");
				if (boundary < 0) return;
				socket.off("data", onData);
				const head = buffer.subarray(0, boundary).toString("utf8");
				const rest = Buffer.from(buffer.subarray(boundary + 4));
				const header = (name: string): string | null => {
					const match = new RegExp(`^${name}:\\s*(.*)$`, "im").exec(head);
					return match ? match[1].trim() : null;
				};
				const key = header("sec-websocket-key") ?? "";
				const offered = header("sec-websocket-protocol");
				const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
				const response =
					"HTTP/1.1 101 Switching Protocols\r\n" +
					"Upgrade: websocket\r\n" +
					"Connection: Upgrade\r\n" +
					`Sec-WebSocket-Accept: ${accept}\r\n` +
					`Sec-WebSocket-Protocol: ${choose(offered)}\r\n\r\n`;
				const reader = frameReader(socket, rest);
				// Answer a client close so the client's close code is the one it sent.
				void reader.closeCode.then((code) => {
					try {
						socket.end(serverFrame(0x8, closePayload(code)));
					} catch {
						// Already gone.
					}
				});
				socket.write(Buffer.concat([Buffer.from(response), ...initialFrames(offered)]));
				const resolve = resolvers[next++];
				resolve?.({ offered, socket, reader });
			};
			socket.on("data", onData);
		},
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	return { port: address.port, connections };
}

test("routes constants and bounds are fixed and routes is never a separate lane", () => {
	assert.equal(ROUTES_SUBPROTOCOL, "pi-peer-routes-v1");
	assert.equal(ROUTE_PREFIX_BYTES, 4);
	assert.equal(peerMaxMessageBytes(DEFAULT_PEER_TRANSPORT_BOUNDS, false), 65_536);
	assert.equal(peerMaxMessageBytes(DEFAULT_PEER_TRANSPORT_BOUNDS, true), 65_540);
	assert.equal(peerAppLaneForSubprotocol(ROUTES_SUBPROTOCOL), null);
	assert.notEqual(ROUTES_SUBPROTOCOL, CONTENT_SUBPROTOCOL);
});

test("routes options are validated and refused outside the app lane", async (t) => {
	const hostIdentity = await newIdentity("B-laptop");
	for (const routes of ["yes", 1, null]) {
		assert.throws(
			() =>
				createPeerHost({
					identity: hostIdentity,
					acceptedPeers: createInMemoryAcceptedPeerStore(),
					grants: createInMemoryDirectionalGrantStore(),
					routes: routes as unknown as boolean,
				}),
			isCode("INVALID_ARGUMENT"),
		);
	}
	const { fixture, client } = await pairedHost(t, { routes: true, onAppChannel: () => undefined });
	await assert.rejects(
		client.connectApp({ port: fixture.port, lane: "content", routes: true, approveServerKey: pinnedServerKey }),
		isCode("INVALID_ARGUMENT"),
	);
	await assert.rejects(
		client.connectApp({ port: fixture.port, routes: "true" as unknown as boolean, approveServerKey: pinnedServerKey }),
		isCode("INVALID_ARGUMENT"),
	);
	assert.equal(client.activeOperationCount, 0, "a refused option must not leak an operation reservation");
	assert.equal(fixture.stats.upgrades, 0);
});

test("routes client and routes host negotiate routes over real TLS with the prefixed bound", async (t) => {
	const hostSide = deferred<PeerAppChannel>();
	const contentChannels: PeerAppChannel[] = [];
	const { fixture, client, clientIdentity } = await pairedHost(t, {
		routes: true,
		onAppChannel: (channel) => {
			channel.onMessage((bytes) => {
				void channel.send(bytes).catch(() => {
					// Close races are expected.
				});
			});
			hostSide.resolve(channel);
		},
		onContentChannel: (channel) => {
			contentChannels.push(channel);
		},
	});
	const channel = await client.connectApp({ port: fixture.port, routes: true, approveServerKey: pinnedServerKey });
	assert.equal(channel.routes, true);
	assert.equal(channel.lane, "app");
	const server = await withTimeout(hostSide.promise, 3000, "routes channel never reached onAppChannel");
	assert.equal(server.routes, true);
	assert.equal(server.lane, "app");
	assert.equal(server.peerKey.keyId, clientIdentity.key.keyId);
	assert.equal(contentChannels.length, 0);

	const largest = Buffer.alloc(MAX + ROUTE_PREFIX_BYTES, 7);
	const echoed = deferred<Buffer>();
	channel.onMessage((bytes) => echoed.resolve(bytes));
	await channel.send(largest);
	const back = await withTimeout(echoed.promise, 3000, "the largest routes message was not echoed");
	assert.equal(back.length, MAX + ROUTE_PREFIX_BYTES);
	assert.ok(back.equals(largest));

	const oversized = Buffer.alloc(MAX + ROUTE_PREFIX_BYTES + 1);
	await assert.rejects(channel.send(oversized), isCode("MESSAGE_TOO_LARGE"));
	await assert.rejects(server.send(oversized), isCode("MESSAGE_TOO_LARGE"));

	await channel.close();
	await withTimeout(server.closed, 3000, "the routes channel did not settle after close");
	assert.equal(fixture.activeChannelCount, 0);
	assert.equal(client.activeOperationCount, 0);
});

test("a routes client and a legacy host keep the unchanged legacy app lane and bound", async (t) => {
	const hostSide = deferred<PeerAppChannel>();
	const { fixture, client } = await pairedHost(t, {
		onAppChannel: (channel) => {
			hostSide.resolve(channel);
		},
	});
	const channel = await client.connectApp({ port: fixture.port, routes: true, approveServerKey: pinnedServerKey });
	assert.equal(channel.lane, "app");
	assert.equal(channel.routes, undefined);
	assert.equal("routes" in channel, false);
	const server = await withTimeout(hostSide.promise, 3000, "legacy channel never opened");
	assert.equal("routes" in server, false);
	await assert.rejects(channel.send(Buffer.alloc(MAX + 1)), isCode("MESSAGE_TOO_LARGE"));
	await assert.rejects(server.send(Buffer.alloc(MAX + 1)), isCode("MESSAGE_TOO_LARGE"));
	const received = deferred<number>();
	server.onMessage((bytes) => received.resolve(bytes.length));
	await channel.send(Buffer.alloc(MAX));
	assert.equal(await withTimeout(received.promise, 3000, "legacy max message not delivered"), MAX);
	await channel.close();
	await withTimeout(server.closed, 3000, "legacy channel did not settle");
});

test("a legacy client and a routes host keep the legacy app and content lanes", async (t) => {
	const appSide = deferred<PeerAppChannel>();
	const contentSide = deferred<PeerAppChannel>();
	const { fixture, client } = await pairedHost(t, {
		routes: true,
		onAppChannel: (channel) => appSide.resolve(channel),
		onContentChannel: (channel) => contentSide.resolve(channel),
	});
	const app = await client.connectApp({ port: fixture.port, approveServerKey: pinnedServerKey });
	assert.equal(app.lane, "app");
	assert.equal("routes" in app, false);
	assert.equal("routes" in (await withTimeout(appSide.promise, 3000, "app never opened")), false);
	await assert.rejects(app.send(Buffer.alloc(MAX + 1)), isCode("MESSAGE_TOO_LARGE"));

	const content = await client.connectApp({ port: fixture.port, lane: "content", approveServerKey: pinnedServerKey });
	assert.equal(content.lane, "content");
	assert.equal("routes" in content, false);
	assert.equal((await withTimeout(contentSide.promise, 3000, "content never opened")).lane, "content");
	await app.close();
	await content.close();
});

test("raw upgrades select routes only on an opted-in host and never on a legacy host", async (t) => {
	const legacy = await pairedHost(t, { onAppChannel: () => undefined });
	const routesHost = await pairedHost(t, { routes: true, onAppChannel: () => undefined });
	const exchange = (port: number, identity: OwnedPeerIdentity, protocol: string) =>
		rawTlsExchange({ port, identity, request: upgradeRequestText({ protocol }), timeoutMs: 400 });

	const routesOnlyOnLegacy = await exchange(legacy.fixture.port, legacy.clientIdentity, ROUTES_SUBPROTOCOL);
	assert.match(routesOnlyOnLegacy.text, /^HTTP\/1\.1 400/);
	assert.match(routesOnlyOnLegacy.text, /unsupported_subprotocol/);

	const offerOnLegacy = await exchange(legacy.fixture.port, legacy.clientIdentity, ROUTES_OFFER);
	assert.match(offerOnLegacy.text, /^HTTP\/1\.1 101/);
	assert.match(offerOnLegacy.text, new RegExp(`sec-websocket-protocol: ${APP_SUBPROTOCOL}\\r\\n`, "i"));

	const offerOnRoutes = await exchange(routesHost.fixture.port, routesHost.clientIdentity, ROUTES_OFFER);
	assert.match(offerOnRoutes.text, new RegExp(`sec-websocket-protocol: ${ROUTES_SUBPROTOCOL}\\r\\n`, "i"));

	const routesOnly = await exchange(routesHost.fixture.port, routesHost.clientIdentity, ROUTES_SUBPROTOCOL);
	assert.match(routesOnly.text, new RegExp(`sec-websocket-protocol: ${ROUTES_SUBPROTOCOL}\\r\\n`, "i"));

	// Routes never bypasses the content opt-in: content alone on a host without a
	// content receiver is still refused.
	const contentOnRoutes = await exchange(routesHost.fixture.port, routesHost.clientIdentity, CONTENT_SUBPROTOCOL);
	assert.match(contentOnRoutes.text, /^HTTP\/1\.1 400/);

	// Routes passes exactly the same gates: an unpaired identity is refused.
	const stranger = await newIdentity("Stranger");
	const unpaired = await exchange(routesHost.fixture.port, stranger, ROUTES_OFFER);
	assert.match(unpaired.text, /^HTTP\/1\.1 403/);
});

test("host inbound bounds: routes admits the prefix, legacy keeps the exact bound", async (t) => {
	const received: number[] = [];
	const hostChannels: PeerAppChannel[] = [];
	const { fixture, clientIdentity } = await pairedHost(t, {
		routes: true,
		onAppChannel: (channel) => {
			hostChannels.push(channel);
			channel.onMessage((bytes) => received.push(bytes.length));
		},
	});

	const routes = await openRawUpgrade(t, fixture.port, clientIdentity, ROUTES_OFFER);
	assert.match(routes.head, new RegExp(`sec-websocket-protocol: ${ROUTES_SUBPROTOCOL}\\r\\n`, "i"));
	routes.socket.write(maskedBinaryFrame(Buffer.alloc(MAX + ROUTE_PREFIX_BYTES)));
	routes.socket.write(maskedBinaryFrame(Buffer.alloc(MAX + ROUTE_PREFIX_BYTES + 1)));
	assert.equal(await withTimeout(routes.reader.closeCode, 3000, "oversized routes message not refused"), 1009);
	assert.deepEqual(received, [MAX + ROUTE_PREFIX_BYTES]);

	const legacy = await openRawUpgrade(t, fixture.port, clientIdentity, APP_SUBPROTOCOL);
	assert.match(legacy.head, new RegExp(`sec-websocket-protocol: ${APP_SUBPROTOCOL}\\r\\n`, "i"));
	legacy.socket.write(maskedBinaryFrame(Buffer.alloc(MAX + 1)));
	assert.equal(await withTimeout(legacy.reader.closeCode, 3000, "oversized legacy message not refused"), 1009);
	assert.deepEqual(received, [MAX + ROUTE_PREFIX_BYTES]);
	assert.equal(hostChannels.length, 2);
	assert.equal(hostChannels[0].routes, true);
	assert.equal("routes" in hostChannels[1], false);
});

test("client offers routes first only when opted in and refuses an unoffered routes selection", async (t) => {
	const fake = await startFakeServer(t, () => ROUTES_SUBPROTOCOL);
	const clientIdentity = await newIdentity("A-phone");
	const { client } = startClient(t, clientIdentity);
	const channel = await client.connectApp({ port: fake.port, routes: true, approveServerKey: () => "accept" });
	assert.equal(channel.routes, true);
	// Exactly two protocols, routes preferred first; whitespace is not significant.
	assert.deepEqual(
		(await fake.connections[0]).offered?.split(",").map((value) => value.trim()),
		[ROUTES_SUBPROTOCOL, APP_SUBPROTOCOL],
	);
	await channel.close();

	await assert.rejects(
		client.connectApp({ port: fake.port, approveServerKey: () => "accept" }),
		isCode("APP_REFUSED"),
	);
	assert.equal((await fake.connections[1]).offered, APP_SUBPROTOCOL);
	assert.equal(client.activeOperationCount, 0);
});

test("client inbound bounds follow the negotiated protocol, not the offer", async (t) => {
	const fake = await startFakeServer(
		t,
		() => APP_SUBPROTOCOL,
		() => [],
	);
	const clientIdentity = await newIdentity("A-phone");
	const { client } = startClient(t, clientIdentity);
	for (const [index, opcode] of [0x2, 0x1].entries()) {
		const legacy = await client.connectApp({ port: fake.port, routes: true, approveServerKey: () => "accept" });
		assert.equal("routes" in legacy, false);
		const legacyReceived: number[] = [];
		legacy.onMessage((bytes) => legacyReceived.push(bytes.length));
		const legacyServer = await fake.connections[index];
		// One write, so ws parses the trailing valid frame before the close
		// handshake completes. Refusing either an oversized binary or text frame
		// must stop that trailing frame reaching the handler.
		legacyServer.socket.write(
			Buffer.concat([
				serverFrame(0x2, Buffer.alloc(MAX)),
				serverFrame(opcode, Buffer.alloc(MAX + 1)),
				serverFrame(0x2, Buffer.alloc(1)),
			]),
		);
		assert.equal(
			await withTimeout(legacyServer.reader.closeCode, 3000, "legacy client accepted an oversized message"),
			1009,
		);
		assert.equal((await withTimeout(legacy.closed, 3000, "legacy client channel did not settle")).code, 1009);
		assert.deepEqual(legacyReceived, [MAX]);
	}

	const routesFake = await startFakeServer(t, () => ROUTES_SUBPROTOCOL);
	const routes = await client.connectApp({ port: routesFake.port, routes: true, approveServerKey: () => "accept" });
	assert.equal(routes.routes, true);
	const routesReceived: number[] = [];
	routes.onMessage((bytes) => routesReceived.push(bytes.length));
	const routesServer = await routesFake.connections[0];
	routesServer.socket.write(serverFrame(0x2, Buffer.alloc(MAX + ROUTE_PREFIX_BYTES)));
	routesServer.socket.write(serverFrame(0x2, Buffer.alloc(MAX + ROUTE_PREFIX_BYTES + 1)));
	assert.equal(await withTimeout(routesServer.reader.closeCode, 3000, "routes client accepted an oversized message"), 1009);
	await withTimeout(routes.closed, 3000, "routes client channel did not settle");
	assert.deepEqual(routesReceived, [MAX + ROUTE_PREFIX_BYTES]);
	assert.equal(client.activeOperationCount, 0);
});

test("an early hello written with the 101 response reaches a late client handler in order", async (t) => {
	const hello = controlMessage({ type: "hello", label: "B-laptop", bidirectional: true, reverse: false, allowRelay: false });
	const roster = Buffer.concat([Buffer.alloc(ROUTE_PREFIX_BYTES), Buffer.from("roster")]);
	const fake = await startFakeServer(
		t,
		() => ROUTES_SUBPROTOCOL,
		() => [serverFrame(0x2, hello), serverFrame(0x2, roster)],
	);
	const { client } = startClient(t, await newIdentity("A-phone"));
	const channel = await client.connectApp({ port: fake.port, routes: true, approveServerKey: () => "accept" });
	await delay(50);
	const received: Buffer[] = [];
	const both = deferred<void>();
	channel.onMessage((bytes) => {
		received.push(bytes);
		if (received.length === 2) both.resolve();
	});
	await withTimeout(both.promise, 3000, "early messages were lost before the handler registered");
	assert.ok(received[0].equals(hello));
	assert.ok(received[1].equals(roster));
	await channel.close();
});

test("real hosts and clients both receive immediate hellos before their handlers register", async (t) => {
	const clientHello = controlMessage({ type: "hello", label: "Android", bidirectional: false, reverse: false, allowRelay: false });
	const hostHello = controlMessage({ type: "hello", label: "B-laptop", bidirectional: true, reverse: false, allowRelay: true });
	const hostReceived = deferred<Buffer[]>();
	const { fixture, client } = await pairedHost(t, {
		routes: true,
		onAppChannel: (channel) => {
			void channel.send(hostHello);
			void (async () => {
				await delay(50);
				const received: Buffer[] = [];
				channel.onMessage((bytes) => {
					received.push(bytes);
					if (received.length === 2) hostReceived.resolve(received);
				});
			})();
		},
	});
	const channel = await client.connectApp({ port: fixture.port, routes: true, approveServerKey: pinnedServerKey });
	await channel.send(clientHello);
	await channel.send(Buffer.from([0, 0, 0, 0, 1]));
	await delay(50);
	const fromHost = deferred<Buffer>();
	channel.onMessage((bytes) => fromHost.resolve(bytes));
	assert.ok((await withTimeout(fromHost.promise, 3000, "client lost the host hello")).equals(hostHello));
	const atHost = await withTimeout(hostReceived.promise, 3000, "host lost the client hello");
	assert.ok(atHost[0].equals(clientHello));
	assert.deepEqual([...atHost[1]], [0, 0, 0, 0, 1]);
	await channel.close();
});

test("early inbound buffering is bounded by count and bytes", async (t) => {
	const { fixture, clientIdentity } = await pairedHost(t, {
		routes: true,
		onAppChannel: () => {
			// Never registers a handler, so every message stays held.
		},
	});
	const byCount = await openRawUpgrade(t, fixture.port, clientIdentity, ROUTES_OFFER);
	const frames: Buffer[] = [];
	for (let i = 0; i < 257; i += 1) frames.push(maskedBinaryFrame(Buffer.from([i & 0xff])));
	byCount.socket.write(Buffer.concat(frames));
	assert.equal(await withTimeout(byCount.reader.closeCode, 3000, "early count bound not enforced"), 1008);

	const small = await pairedHost(t, {
		routes: true,
		bounds: { maxOutboundQueueBytes: 100_000 },
		onAppChannel: () => undefined,
	});
	const byBytes = await openRawUpgrade(t, small.fixture.port, small.clientIdentity, ROUTES_OFFER);
	byBytes.socket.write(maskedBinaryFrame(Buffer.alloc(MAX)));
	byBytes.socket.write(maskedBinaryFrame(Buffer.alloc(MAX)));
	assert.equal(await withTimeout(byBytes.reader.closeCode, 3000, "early byte bound not enforced"), 1008);

	// A legacy channel on the same host keeps its unbuffered semantics: no bound
	// closes it when its receiver never listens.
	const legacy = await openRawUpgrade(t, small.fixture.port, small.clientIdentity, APP_SUBPROTOCOL);
	legacy.socket.write(maskedBinaryFrame(Buffer.alloc(MAX)));
	legacy.socket.write(maskedBinaryFrame(Buffer.alloc(MAX)));
	legacy.socket.write(maskedFrame(0x9, Buffer.from("ping")));
	// Event-driven: a missing pong fails on the timeout without leaving timers.
	await withTimeout(legacy.reader.pong, 3000, "legacy channel stopped answering");
	assert.equal(legacy.reader.frames.some((frame) => frame.opcode === 0x8), false);
});

test("a legacy fallback validates frames sent with the 101 response against the exact legacy bound", async (t) => {
	const limit = 1024;
	let connection = 0;
	// The first connection sends an oversized legacy frame in the same write as
	// the 101 response, so it reaches the client before any channel exists; the
	// second sends a frame exactly at the bound.
	const fake = await startFakeServer(
		t,
		() => APP_SUBPROTOCOL,
		() => [serverFrame(0x2, Buffer.alloc(connection++ === 0 ? limit + 1 : limit))],
	);
	const { client } = startClient(t, await newIdentity("A-phone"), { bounds: { maxWebSocketMessageBytes: limit } });

	const oversized = client.connectApp({ port: fake.port, routes: true, approveServerKey: () => "accept" });
	const oversizedServer = await withTimeout(fake.connections[0], 3000, "fake server saw no connection");
	assert.equal(
		await withTimeout(oversizedServer.reader.closeCode, 3000, "an oversized early legacy frame was silently dropped"),
		1009,
	);
	// Depending on timing the open either fails or yields a channel that settles
	// with the same refusal; either way the frame is never delivered.
	const delivered: number[] = [];
	try {
		const channel = await oversized;
		assert.equal("routes" in channel, false);
		channel.onMessage((bytes) => delivered.push(bytes.length));
		assert.equal((await withTimeout(channel.closed, 3000, "oversized fallback did not settle")).code, 1009);
	} catch (error) {
		assert.ok(isPeerTransportError(error) && error.code === "APP_REFUSED");
	}
	assert.deepEqual(delivered, []);

	// A valid early legacy frame keeps legacy semantics: not held, not refused.
	const valid = await client.connectApp({ port: fake.port, routes: true, approveServerKey: () => "accept" });
	const validServer = await withTimeout(fake.connections[1], 3000, "fake server saw no second connection");
	await delay(50);
	const late: number[] = [];
	valid.onMessage((bytes) => late.push(bytes.length));
	await delay(50);
	assert.deepEqual(late, [], "a legacy channel must not replay early frames");
	assert.equal(validServer.reader.frames.some((frame) => frame.opcode === 0x8), false);
	await valid.close();
	assert.equal(client.activeOperationCount, 0);
});

test("held routes messages are discarded on close and a mid-flush close stops delivery", async (t) => {
	const hostChannels: PeerAppChannel[] = [];
	const opened: Array<(channel: PeerAppChannel) => void> = [];
	const { fixture, clientIdentity } = await pairedHost(t, {
		routes: true,
		onAppChannel: (channel) => {
			// Never registers a handler on open, so inbound messages stay held.
			hostChannels.push(channel);
			opened.shift()?.(channel);
		},
	});
	const nextChannel = (): Promise<PeerAppChannel> =>
		withTimeout(new Promise<PeerAppChannel>((resolve) => opened.push(resolve)), 3000, "routes channel never opened");

	// Closed before the first registration: a late handler receives nothing.
	const firstOpened = nextChannel();
	const first = await openRawUpgrade(t, fixture.port, clientIdentity, ROUTES_OFFER);
	const firstChannel = await firstOpened;
	first.socket.write(maskedBinaryFrame(controlMessage({ type: "remove", keyId: "AAAA" })));
	first.socket.write(maskedFrame(0x8, closePayload(1000)));
	await withTimeout(firstChannel.closed, 3000, "the routes channel did not settle on peer close");
	const lateDelivered: Buffer[] = [];
	firstChannel.onMessage((bytes) => lateDelivered.push(bytes));
	await delay(50);
	assert.deepEqual(lateDelivered, [], "a closed channel replayed a held message");

	// A handler that closes the channel during the flush stops later delivery.
	const secondOpened = nextChannel();
	const second = await openRawUpgrade(t, fixture.port, clientIdentity, ROUTES_OFFER);
	const secondChannel = await secondOpened;
	second.socket.write(maskedBinaryFrame(Buffer.from([0, 0, 0, 1, 1])));
	second.socket.write(maskedBinaryFrame(Buffer.from([0, 0, 0, 1, 2])));
	await delay(50);
	const flushed: number[] = [];
	secondChannel.onMessage((bytes) => {
		flushed.push(bytes[4]);
		void secondChannel.close();
	});
	assert.equal(await withTimeout(second.reader.closeCode, 3000, "mid-flush close was not sent"), 1000);
	assert.deepEqual(flushed, [1]);
	assert.equal(hostChannels.length, 2);
});
