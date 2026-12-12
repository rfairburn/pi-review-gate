#!/usr/bin/env node
"use strict";
/*
 * peer-routes-smoke.cjs — disposable 3-machine smoke for issue #788
 * (Network toggles + host relay), run as one independent process per machine
 * against the compiled dist-test PeerCoordinator. The hub owns the SSH
 * transport: it initiates one reverse forward to each spoke, so each spoke
 * gets a spoke-local loopback port that dials the hub's listener.
 *
 * SAFE USAGE
 * - Disposable only: each run creates its own 0700 temp agent dir (owned,
 *   removed on every exit path) and exposes only one synthetic fixture row.
 * - Loopback only: the hub binds 127.0.0.1; spokes dial 127.0.0.1.
 * - Consent automation is bounded to EXACT peer fingerprints: after printing
 *   its own `PRG788 <role> FINGERPRINT <fp>` line, the process accepts pasted peer
 *   fingerprints on stdin (one per line, EXACT case-sensitive 43-char
 *   base64url; no normalization). A consent whose fingerprint is not in
 *   that set is denied. Approvals carry a null endpoint, so fingerprints
 *   are the only trust binding — never run this where an untrusted peer
 *   can pair. Each run pre-initializes its disposable identity
 *   (openPeerStateStore.initializeIdentity) before coordinator start, so
 *   the printed fingerprint is real immediately.
 * - stdin protocol: one fingerprint per line; the driver MUST load the
 *   expected fingerprints before sending `go`; `go` releases the spoke's
 *   peer-connect; `stop` is a graceful clean stop (same teardown as
 *   SIGINT/SIGTERM and the deadline). Keep stdin open until stopping.
 * - One run-wide cancellation: stop (stdin `stop`, SIGINT/SIGTERM), the
 *   lifetime deadline, or stdin close cancels EVERY pending stage at once;
 *   each spoke's relayed-row wait and owner operation observe it, then the
 *   shared cleanup path closes the coordinator and removes the temp dir.
 *   Success is never reported when the deadline expired before
 *   verification completed.
 * - The verified owner operation proves BOTH directions: each spoke sends a
 *   create request carrying a unique correlation token (in the workspace
 *   field) to the OTHER spoke's relayed host. The remote FAKE owner-create
 *   provider emits its receipt only after verifying stillAuthorized(), the
 *   exact owner run, and the fixture workspace prefix, echoing the token
 *   and run in the facts; a failed proof returns `unconfirmed` (which the
 *   requester rejects). The requester accepts only owner-result +
 *   facts.kind=started + matching hostRunId + matching token, so a refusal
 *   or `unknown` from the bridge itself can never pass. Nothing is
 *   launched, deleted, closed, or resumed.
 * - Each spoke also uses the real SessionPeerDirectory and three synthetic
 *   harness endpoints to send all nine ordered pairs over the relay. The hub
 *   forwards without enabling its own inter-session communication. This tests
 *   routing and attribution only. No actual CLI or inference is involved.
 * - Bounded lifetime: --timeout-ms (default 600000) is the backstop; the
 *   hub and BOTH spokes stay up after `OK` until the driver stops them.
 *
 * PREPARE (once, in a source checkout — the runtime bundle itself has no
 * package manifest, TypeScript config, or source tree and cannot build):
 *   npm ci && npm run build:test
 *   Assemble <bundle>/ with dist-test/src/, node_modules/ (from that npm ci),
 *   scripts/session-host-state-directory.cjs, and this
 *   tests/peer-routes-smoke.cjs; copy <bundle>/ to all three hosts and run
 *   it there directly with node.
 * RUN (operator/driver shell, inside <bundle>/ on each host)
 *   hub:     node tests/peer-routes-smoke.cjs --role hub --bind-port 45887
 *   hub:     ssh -N -S none -o ForkAfterAuthentication=no -o ExitOnForwardFailure=yes -R 127.0.0.1:45901:127.0.0.1:45887 user@SPOKE_A
 *   hub:     ssh -N -S none -o ForkAfterAuthentication=no -o ExitOnForwardFailure=yes -R 127.0.0.1:45902:127.0.0.1:45887 user@SPOKE_B
 *     Keep both forwards foreground or driver-managed child processes the
 *     driver can terminate; do not detach them or share a control socket. Each spoke's sshd must
 *     bind the forward loopback-only: GatewayPorts yes can override the
 *     requested 127.0.0.1 into a wildcard bind, so verify loopback-only
 *     binding on each spoke before starting. ExitOnForwardFailure=yes makes
 *     a failed bind visible instead of looking ready.
 *   spoke-a: node tests/peer-routes-smoke.cjs --role spoke --spoke-id a --hub-port 45901
 *   spoke-b: node tests/peer-routes-smoke.cjs --role spoke --spoke-id b --hub-port 45902
 *   Load both spoke fingerprints on the hub's stdin and the hub fingerprint
 *   on each spoke's stdin. Wait for the hub's `LISTEN` and the fingerprint
 *   acknowledgments on all three processes before sending `go` to either spoke.
 *   Accept only after both `PRG788 spoke-a OK` and `PRG788 spoke-b OK`;
 *   the owner-side receipts are logged by the target spokes.
 *   Teardown: send `stop` to all three node processes (or SIGTERM), check
 *   their exit statuses, THEN terminate both SSH forward processes so the
 *   spoke-side ports are released — stopping only node leaves them bound.
 * Deploy bundle per host (layout-relative paths matter; see PREPARE): node;
 * dist-test/src/ (built in the source checkout by `npm run build:test`);
 * the FULL lockfile-installed node_modules (from `npm ci` on the repository
 * package-lock.json — the coordinator's runtime dependency tree reaches
 * beyond ws, @peculiar/x509, and reflect-metadata, so do not hand-pick
 * dependency subtrees); scripts/session-host-state-directory.cjs (required
 * at runtime by the compiled state-directory code, resolved as
 * <bundle>/scripts/ relative to dist-test/); and this script at
 * <bundle>/tests/peer-routes-smoke.cjs. Beyond these the harness itself
 * uses only Node builtins.
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const TOGGLES = [
	["bidirectionalSyncEnabled", "peer-bidirectional-sync"],
	["relayHostsEnabled", "peer-relay-hosts"],
	["allowHostRelay", "peer-allow-host-relay"],
];
const HUB_LABEL = "prg788-hub";
const FIXTURE_WORKSPACE = "/prg788/disposable";
const FINGERPRINT_RE = /^[A-Za-z0-9_-]{43}$/;
const rowId = (role) => `prg788-${role}`;
const log = (line) => process.stdout.write(`${line}\n`);

function parseArgs(argv) {
	const o = { role: null, spokeId: null, bindPort: null, hubPort: null, timeoutMs: 600_000 };
	const val = (i, name) => { const v = argv[i + 1]; if (v === undefined || /^--/.test(v)) throw new Error(`missing ${name}`); return v; };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--help") { o.role = "help"; }
		else if (a === "--role") { o.role = val(i, a); i += 1; }
		else if (a === "--spoke-id") { o.spokeId = val(i, a); i += 1; }
		else if (a === "--bind-port") { o.bindPort = Number(val(i, a)); i += 1; }
		else if (a === "--hub-port") { o.hubPort = Number(val(i, a)); i += 1; }
		else if (a === "--timeout-ms") { o.timeoutMs = Number(val(i, a)); i += 1; }
		else throw new Error(`unknown argument ${a}`);
	}
	if (o.role === "help") return o;
	assert.ok(o.role === "hub" || o.role === "spoke", "--role hub|spoke required (see --help)");
	if (o.role === "hub") assert.ok(Number.isInteger(o.bindPort), "--bind-port required");
	else {
		assert.ok(o.spokeId === "a" || o.spokeId === "b", "--spoke-id a|b required");
		assert.ok(Number.isInteger(o.hubPort), "--hub-port required");
	}
	return o;
}

function ownedTempRun(tag) {
	const nonce = crypto.randomBytes(6).toString("hex");
	const root = path.join(fs.realpathSync(os.tmpdir()), `prg788-${tag}-${nonce}`);
	fs.mkdirSync(root, { mode: 0o700 });
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir, { mode: 0o700 });
	return { nonce, root, agentDir: fs.realpathSync(agentDir) };
}

function ownedInventory(role, nonce) {
	const hostRunId = `prg788-run-${crypto.randomBytes(4).toString("hex")}`;
	const snapshot = Object.freeze({
		hostRunId, revision: 1,
		rows: Object.freeze([Object.freeze({
			id: rowId(role), label: rowId(role), workspace: FIXTURE_WORKSPACE,
			agentDir: "/prg788/disposable-agent", lifecycle: "alive", busy: null,
			pendingInput: null, inputSurface: false,
			nativeSession: Object.freeze({ sessionId: `prg788-${role}-${nonce}`, epoch: 1, name: rowId(role) }),
			backgroundTasks: null, backgroundShells: null, activeTasks: null,
			activeShells: null, hasLiveProcess: true, activity: Object.freeze([]),
		})]),
	});
	return { hostRunId, watchInventory: (listener) => { listener(snapshot); return { snapshot, unsubscribe() {} }; } };
}

async function main() {
	let o;
	try {
		o = parseArgs(process.argv.slice(2));
	} catch (error) {
		log(`PRG788 FAIL ${error.message}`);
		return 2;
	}
	if (o.role === "help") { log("usage: --role hub --bind-port N | --role spoke --spoke-id a|b --hub-port N [--timeout-ms N] — full contract in the file header"); return 0; }
	const role = o.role === "hub" ? "hub" : `spoke-${o.spokeId}`;
	const run = ownedTempRun(role);
	const expected = new Set();
	const seen = new Set();
	let okPrinted = false;

	// One run-wide cancellation: every stage races stopSignal; the shared
	// finally performs teardown once, whatever the cause.
	let stopResolve = () => {};
	const stopSignal = new Promise((resolve) => { stopResolve = resolve; });
	let stopped = false;
	const stop = (reason) => {
		if (stopped) return;
		stopped = true;
		stopResolve(reason);
		if (reason !== "stdout failed") log(`PRG788 ${role} stop: ${reason}`);
	};
	process.stdout.on("error", () => {
		process.exitCode = 1;
		stop("stdout failed");
	});
	const cancelled = stopSignal.then((reason) => { throw new Error(`cancelled: ${reason}`); });
	void cancelled.catch(() => {}); // Stop can arrive before the first race is installed.
	const timer = setTimeout(() => stop(`deadline ${o.timeoutMs}ms expired`), o.timeoutMs);
	// Ref'd keepalive so a settled-but-not-yet-torn-down run cannot exit the
	// event loop before the shared cleanup path (and finally) completes.
	const keepalive = setInterval(() => {}, 1_000);
	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop(signal));

	const bus = { listeners: new Set(), onChange(l) { bus.listeners.add(l); return () => bus.listeners.delete(l); }, emit(s) { for (const l of [...bus.listeners]) l(s); } };
	const waitFor = (predicate, message) => {
		if (stopped) return cancelled;
		const coordinatorRead = () => coordinator.read();
		if (predicate(coordinatorRead())) return Promise.resolve(coordinatorRead());
		return new Promise((resolve, reject) => {
			let done = false;
			const off = bus.onChange(() => {
				if (done) return;
				const snapshot = coordinatorRead();
				if (predicate(snapshot)) { done = true; off(); resolve(snapshot); }
			});
			stopSignal.then((reason) => {
				if (done) return;
				done = true;
				off();
				reject(new Error(`cancelled waiting for ${message}: ${reason}`));
			});
			const raced = coordinatorRead();
			if (!done && predicate(raced)) { done = true; off(); resolve(raced); }
		});
	};
	const inventory = ownedInventory(role, run.nonce);
	let rl;
	let coordinator;
	let pumpOff = () => {};
	let goResolve = () => {};
	const goArrived = new Promise((resolve) => { goResolve = resolve; });
	// The fake owner-create provider: the receipt (token + owner run) is
	// emitted ONLY after this provider itself verified authorization, the
	// exact run, and the fixture workspace prefix. A failed proof returns
	// `unconfirmed`, so the requester's exact-receipt check fails. The
	// token echo in `rowId` is a harness-defined receipt, not a product
	// row claim; nothing is launched.
	const createOwnedSession = async (request, stillAuthorized) => {
		const proofed = stillAuthorized() === true
			&& request.hostRunId === inventory.hostRunId
			&& typeof request.workspace === "string"
			&& request.workspace.startsWith(`${FIXTURE_WORKSPACE}/`);
		const token = proofed ? request.workspace.slice(FIXTURE_WORKSPACE.length + 1) : "";
		log(`PRG788 ${role} owner-create receipt run=${inventory.hostRunId} token=${token === "" ? "<invalid>" : token} proofed=${proofed}`);
		return proofed
			? { kind: "started", hostRunId: inventory.hostRunId, rowId: token }
			: { kind: "unconfirmed" };
	};

	try {
		rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
		rl.on("line", (text) => {
			if (stopped) return;
			if (text === "go") { goResolve(); return; }
			if (text === "stop") { stop("stdin stop"); return; }
			if (FINGERPRINT_RE.test(text)) { expected.add(text); log(`PRG788 ${role} expected fingerprint accepted`); }
		});
		rl.on("close", () => stop("stdin closed"));
		const distTest = path.join(__dirname, "..", "dist-test", "src", "session-host", "network");
		if (!fs.existsSync(path.join(distTest, "peer-coordinator.js"))) throw new Error("missing dist-test module; build it in a source checkout (`npm ci && npm run build:test`) and assemble/deploy the runtime bundle per this script's header PREPARE section");
		const { createPeerCoordinator } = require(path.join(distTest, "peer-coordinator.js"));
		// Pre-initialize the disposable receiving identity so the printed
		// fingerprint is exact before any pairing starts.
		const { openPeerStateStoreWithPermissions } = require(path.join(distTest, "peer-state-store.js"));
		const { createPeerStatePermissionPolicy } = require(path.join(distTest, "peer-state-permissions.js"));
		const stateStore = openPeerStateStoreWithPermissions({ agentDir: run.agentDir, permissions: createPeerStatePermissionPolicy() });
		const initialization = stateStore.initializeIdentity(role);
		try {
			const identity = await Promise.race([initialization, cancelled]);
			log(`PRG788 ${role} FINGERPRINT ${identity.key.fingerprint} (paste peer fingerprints on stdin, then 'go' for spokes; 'stop' ends the run)`);
		} finally {
			stateStore.close();
			await initialization.catch(() => {}); // The race already reports initialization errors.
		}
		const { SessionPeerDirectory } = require(path.join(distTest, "..", "session-peer-directory.js"));
		const harnesses = ["pi", "claude", "codex"];
		const received = new Set();
		const directory = new SessionPeerDirectory({
			network: () => coordinator.readSessionMessaging(),
			rows: () => harnesses.map(backend => ({
				backend, id: backend, label: role, workspace: FIXTURE_WORKSPACE,
				lifecycle: "alive", hasLiveProcess: true, busy: false,
			})),
			runId: () => inventory.hostRunId,
			target: id => ({
				conversationId: run.nonce + id, harness: id, sessionName: role, current: () => !stopped, available: true,
				deliver: async ({ from, message }) => {
					const pair = from.harness + "-" + id;
					if (stopped || from.sessionName === role || message !== pair || received.has(pair)) return "refused";
					received.add(pair);
					return "accepted";
				},
			}),
		});
		coordinator = createPeerCoordinator({
			onSessionMessage: (from, request, signal) => directory.receive(from, request, signal),
			agentDir: run.agentDir, inventory,
			onChange: bus.emit,
			onIncomingConsentArrival: () => bus.emit(coordinator.read()),
			createOwnedSession,
		});
		pumpOff = bus.onChange((snapshot) => {
			for (const consent of snapshot.consents) {
				if (seen.has(consent.id)) continue;
				seen.add(consent.id);
				const approve = expected.has(consent.fingerprint);
				coordinator.decideConsent(consent.id, approve ? "approve" : "deny");
				log(`PRG788 ${role} consent ${consent.kind} ${consent.fingerprint}: ${approve ? "approve" : "deny"}`);
			}
		});
		await Promise.race([coordinator.start(), cancelled]);
		if (o.role === "spoke") {
			await Promise.race([coordinator.perform({ type: "peer-inter-session-communication", enabled: true }), cancelled]);
			assert.ok(coordinator.readSessionMessaging(), "spoke messaging unavailable");
		} else {
			assert.equal(coordinator.readSessionMessaging(), undefined);
		}
		const applyToggles = async () => {
			for (const [, commandType] of TOGGLES) {
				await Promise.race([
					coordinator.perform({ type: commandType, enabled: commandType !== "peer-relay-hosts" || o.role === "hub" }),
					cancelled,
				]);
			}
			const settings = (await waitFor((s) => s.settings !== null && TOGGLES.every(([k]) => typeof s.settings[k] === "boolean"), "toggle read-back")).settings;
			for (const [key] of TOGGLES) {
				const want = key !== "relayHostsEnabled" || o.role === "hub";
				assert.equal(settings[key], want, `read-back mismatch ${key}`);
			}
		};
		// Symmetric relay verification: each spoke checks the OTHER spoke's
		// fixture row under a relayed host and proves the far provider ran by
		// a token- and run-correlated owner receipt.
		const verifyAgainstOtherSpoke = async () => {
			const otherRole = o.spokeId === "a" ? "spoke-b" : "spoke-a";
			const other = rowId(otherRole);
			const relayed = await waitFor(
				(s) => (s.hosts ?? []).some((h) => h.relayLabel === HUB_LABEL && (h.roster?.rows ?? []).some((r) => r.id === other)),
				`relayed ${other} host`,
			);
			const host = relayed.hosts.find((h) => h.relayLabel === HUB_LABEL && (h.roster?.rows ?? []).some((r) => r.id === other));
			log(`PRG788 ${role} sees ${other} via relayLabel=${host.relayLabel}`);
			if (typeof coordinator.ownerCreate?.createSession !== "function") {
				throw new Error("the coordinator exposes no ownerCreate.createSession — the real owner op cannot be attempted");
			}
			const token = `prg788-${role}-${crypto.randomBytes(4).toString("hex")}`;
			const result = await Promise.race([
				coordinator.ownerCreate.createSession(
					{ hostId: host.id, hostRunId: host.roster.hostRunId, workspace: `${FIXTURE_WORKSPACE}/${token}` },
					{ stillCurrent: () => !stopped },
				),
				cancelled,
			]);
			assert.equal(result.kind, "owner-result", `owner op did not reach the owner (kind=${result.kind})`);
			const facts = result.facts;
			assert.equal(facts?.kind, "started", `owner did not return the expected receipt (facts.kind=${facts?.kind})`);
			assert.equal(facts.hostRunId, host.roster.hostRunId, "owner receipt run does not match the observed owner run");
			assert.equal(facts.rowId, token, "owner receipt does not correlate with this request");
			log(`PRG788 ${role} correlated owner receipt from ${other} verified (run=${facts.hostRunId})`);
			// Roster visibility can precede the second reverse consent. Wait for discovery only.
			let peers;
			do {
				const listing = await Promise.race([directory.client("pi", () => !stopped).peers(), cancelled]);
				peers = listing.peers.filter(peer => peer.sessionName === otherRole);
				if (peers.length === 3) break;
				await Promise.race([new Promise(resolve => setTimeout(resolve, 100)), cancelled]);
			} while (!stopped);
			assert.deepEqual(peers.map(peer => peer.harness).sort(), [...harnesses].sort());
			for (const sender of harnesses) {
				const client = directory.client(sender, () => !stopped);
				for (const peer of peers) {
					assert.equal(peer.hostId, coordinator.readSessionMessaging().destination(host.id));
					const request = { hostId: peer.hostId, sessionId: peer.sessionId, message: sender + "-" + peer.harness };
					assert.equal(await Promise.race([client.send(request), cancelled]), "accepted");
				}
			}
			log(`PRG1020 ${role} all 9 synthetic harness pairs accepted by ${otherRole}`);
		};
		if (o.role === "hub") {
			await Promise.race([
				coordinator.perform({ type: "peer-listener", enabled: true, host: "127.0.0.1", port: String(o.bindPort) }),
				cancelled,
			]);
			const listening = await waitFor((s) => s.listener.state === "listening", "listener");
			await applyToggles();
			// LISTEN means the hub is configured for the first exchange
			// (toggles applied and read back), not merely that the port bound.
			log(`PRG788 ${role} LISTEN 127.0.0.1:${listening.listener.port}`);
			await waitFor((s) => (s.hosts ?? []).filter((h) => h.state === "connected").length >= 2, "two connected spokes");
		} else {
			await Promise.race([
				coordinator.perform({ type: "peer-add", label: HUB_LABEL, host: "127.0.0.1", port: String(o.hubPort) }),
				cancelled,
			]);
			const hostId = coordinator.read().hosts.find((h) => h.label === HUB_LABEL).id;
			// Wait for the stdin handshake (hub fingerprint pasted, then `go`)
			// before dialing, so the server-key consent is approved the moment
			// it arrives instead of deadlocking the consent window.
			await Promise.race([goArrived, cancelled]);
			if (stopped) await cancelled;
			const connecting = coordinator.perform({ type: "peer-connect", hostId });
			await waitFor((s) => (s.hosts ?? []).some((h) => h.id === hostId && h.state === "connected"), "hub connection");
			await Promise.race([connecting, cancelled]);
			await applyToggles();
			await verifyAgainstOtherSpoke();
		}
		if (stopped) await cancelled;
		okPrinted = true;
		log(`PRG788 ${role} OK (staying up until stdin 'stop', signal, or deadline)`);
		await stopSignal;
		return okPrinted ? 0 : 1;
	} catch (error) {
		log(`PRG788 ${role} FAIL ${error && error.message ? error.message : String(error)}`);
		return 1;
	} finally {
		clearTimeout(timer);
		if (rl) rl.close();
		pumpOff();
		if (coordinator) {
			try {
				await coordinator.close();
			} catch (error) {
				log(`PRG788 ${role} FAIL close error: ${error && error.message ? error.message : String(error)}`);
				process.exitCode = 1;
			}
		}
		fs.rmSync(run.root, { recursive: true, force: true });
		clearInterval(keepalive);
	}
}

main()
	.then((code) => process.exit(code !== 0 ? code : (process.exitCode ?? 0)))
	.catch((error) => {
		process.stderr.write(`PRG788 uncaught: ${error && error.stack ? error.stack : String(error)}\n`);
		process.exit(1);
	});
