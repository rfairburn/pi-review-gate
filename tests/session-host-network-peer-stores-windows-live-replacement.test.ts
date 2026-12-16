/**
 * Windows existing-file replacement proof for both protected Network stores
 * (issue #833): the peer state store and the sidebar preferences store.
 *
 * Every case drives the real public store APIs against synthetic, positively
 * owned agent-directory fixtures through the shared recording protection
 * policy, which on Windows runs the genuine
 * `createPeerStatePermissionPolicy()` for all five mandatory protection
 * operations before it records a call. Nothing mocks or replaces native
 * publication: both stores publish through their own protected-temporary
 * rename-into-place path on the real native filesystem.
 *
 * The reader cases are the live-reader contract of the Windows existing-file
 * replacement fix: a real Node reader opened on the committed destination
 * BEFORE a later save stays open across that successful save, keeps reading
 * its own previous bytes for its whole lifetime, and never blocks or is
 * blocked by independent fresh opens, which read the replacement. Each save
 * also proves the published document and its directory private — real
 * security descriptors on Windows, mode bits elsewhere — and leaves exactly
 * one document with no stale temporary.
 *
 * The refusal cases are the fail-closed fence: when the destination is
 * substituted out-of-band (the handle's owned destination receipt is lost),
 * the next publication refuses with the store's fixed error before creating
 * or protecting any temporary, the substituted bytes are never overwritten,
 * the handle permanently loses authority, and a fresh handle treats the
 * substituted content as unavailable rather than repairing or defaulting it.
 *
 * No case skips on win32; the identical assertions run in the Linux full
 * suite, where POSIX rename semantics make the reader contract native too.
 */

import assert from "node:assert/strict";
import {
	closeSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
	generatePeerIdentity,
	isPeerTransportError,
	type AcceptedPeerRecord,
	type DirectionalGrantRecord,
	type OwnedPeerIdentity,
} from "../src/session-host/network/index";
import {
	PEER_PREFERENCES_DIRNAME,
	PEER_PREFERENCES_FILENAME,
	isPeerPreferencesError,
	openPeerPreferencesStoreWithPermissions,
	type PeerDestination,
	type PeerPreferences,
} from "../src/session-host/network/peer-preferences-store";
import {
	PEER_STATE_FILENAME,
	openPeerStateStoreWithPermissions,
	type PeerStateStore,
} from "../src/session-host/network/peer-state-store";
import { inspectPeerStateAcl, verifyPrivateAclEvidence } from "../src/session-host/network/peer-state-windows-permissions";
import {
	createAgentDirFixture,
	createPeerProtectionTestPolicy,
	type AgentDirFixture,
} from "./session-host-network-peer-state-fixtures";

const FIXED_TRUST_MESSAGE = "injected peer trust store failed";
const SUBSTITUTED_BODY = '{"tampered":true}\n';
const ACCEPTED_AT = 1_700_000_000_000;
const GRANTED_AT = 1_700_000_000_001;

function assertFixedTrustRefusal(fn: () => unknown, message: string): void {
	assert.throws(fn, (error: unknown) => {
		assert.ok(isPeerTransportError(error), `${message}: fixed peer error`);
		assert.equal((error as { code?: string }).code, "TRUST_STORE_FAILED", message);
		assert.equal((error as Error).message, FIXED_TRUST_MESSAGE, `${message}: fixed safe message`);
		return true;
	}, message);
}

function preferencesDir(fixture: AgentDirFixture): string {
	return join(fixture.sessionHostDir, PEER_PREFERENCES_DIRNAME);
}

function preferencesPath(fixture: AgentDirFixture): string {
	return join(preferencesDir(fixture), PEER_PREFERENCES_FILENAME);
}

/** Windows only: the object's real security descriptor is private to this account. */
function assertNativePrivate(target: string, kind: "dir" | "file"): void {
	const observed = inspectPeerStateAcl(target);
	assert.ok(observed !== null, "the native helper observes this test's own fixture");
	assert.equal(verifyPrivateAclEvidence(observed.evidence, observed.currentSid, kind), true,
		`the published ${kind} has a genuinely private security descriptor`);
}

/** Real privacy on the host's own terms, plus the published document's single link. */
function assertDocumentPrivacy(documentPath: string, documentDir: string): void {
	if (process.platform === "win32") {
		// Host mode bits say nothing about Windows privacy: prove both real descriptors.
		assertNativePrivate(documentPath, "file");
		assertNativePrivate(documentDir, "dir");
	} else {
		assert.equal(lstatSync(documentPath).mode & 0o777, 0o600);
		assert.equal(lstatSync(documentDir).mode & 0o777, 0o700);
	}
	assert.equal(lstatSync(documentPath).nlink, 1, "the replacement left exactly one link to the published document");
}

/**
 * A real Node reader on one committed destination. `snapshot()` re-reads the
 * whole current content through this same preexisting descriptor, so repeated
 * snapshots equal across a save prove the handle kept its own file.
 */
function openReader(path: string): { snapshot(): Buffer; close(): void } {
	const fd = openSync(path, "r");
	return {
		snapshot() {
			const size = Number(fstatSync(fd, { bigint: true }).size);
			const buffer = Buffer.alloc(size);
			let offset = 0;
			while (offset < size) {
				const read = readSync(fd, buffer, offset, size - offset, offset);
				if (read <= 0) break;
				offset += read;
			}
			return buffer.subarray(0, offset);
		},
		close() {
			try {
				closeSync(fd);
			} catch {
				// Already closed by an earlier teardown; never masks a failed assertion.
			}
		},
	};
}

/** Replace a committed document with a foreign file that cannot alias its identity. */
function substituteDestination(fixture: AgentDirFixture, path: string): void {
	const owned = lstatSync(path, { bigint: true });
	// Renamed, not unlinked: a freed inode may be handed to the next create,
	// and the stores fence the destination only by bigint dev+ino.
	renameSync(path, join(fixture.root, "moved-original.json"));
	writeFileSync(path, SUBSTITUTED_BODY, { flag: "wx", mode: 0o600 });
	const foreign = lstatSync(path, { bigint: true });
	assert.ok(foreign.dev !== owned.dev || foreign.ino !== owned.ino,
		"the fixture really substituted the owned destination");
}

/** Count of protected temporaries the recording policy has observed so far. */
function protectedTemporaries(calls: readonly { operation: string }[]): number {
	return calls.filter((call) => call.operation === "protectCreatedFile").length;
}

function acceptedFor(peer: OwnedPeerIdentity, receiver: OwnedPeerIdentity): AcceptedPeerRecord {
	return { key: peer.key, label: peer.label, acceptedAt: ACCEPTED_AT, receiverKeyId: receiver.key.keyId };
}

function grantFor(peer: OwnedPeerIdentity, receiver: OwnedPeerIdentity): DirectionalGrantRecord {
	return {
		peerKeyId: peer.key.keyId,
		direction: "peer->host",
		capability: "app",
		grantedAt: GRANTED_AT,
		receiverKeyId: receiver.key.keyId,
	};
}

function destination(id: string, overrides: Partial<PeerDestination> = {}): PeerDestination {
	return {
		id,
		label: `Host ${id}`,
		host: "127.0.0.1",
		port: 40_001,
		previouslyConnected: true,
		reconnectSuppressed: false,
		...overrides,
	};
}

function samplePreferences(): PeerPreferences {
	return {
		hosting: { enabled: true, bindHost: "127.0.0.1", bindPort: 40_000 },
		autoReconnect: true,
		bellEnabled: true,
		viewerNativeInputEnabled: true,
		remoteHistoryDeleteEnabled: true,
		remoteReviewSettingsEnabled: false,
		destinations: [destination("alpha")],
	};
}

function openStore(
	t: TestContext,
	agentDir: string,
	permissions = createPeerProtectionTestPolicy(),
): PeerStateStore {
	const store = openPeerStateStoreWithPermissions({ agentDir, permissions });
	t.after(() => store.close());
	return store;
}

test("a live peer state reader keeps the previous document while a later publication replaces it", async (t) => {
	const fixture = createAgentDirFixture(t);
	const policy = createPeerProtectionTestPolicy();
	const store = openStore(t, fixture.agentDir, policy);
	const identity = await store.initializeIdentity("replacement-host");
	assert.notEqual(store.identity, null, "the initialized handle has an identity");
	const peer = await generatePeerIdentity("replacement-peer");

	// First replacement of the existing document, with no reader held yet.
	store.acceptedPeers.set(acceptedFor(peer, identity));

	// A real Node reader exists BEFORE the save under test and stays open through it.
	const reader = openReader(fixture.statePath);
	t.after(() => reader.close());
	const oldBytes = reader.snapshot();

	// Existing-file save while that reader is open: this publication must succeed.
	store.grants.set(grantFor(peer, identity));

	// The preexisting reader keeps its own bytes; fresh opens see the replacement.
	assert.deepEqual(reader.snapshot(), oldBytes, "the preexisting reader keeps reading the previous document");
	const fresh = readFileSync(fixture.statePath);
	assert.notDeepEqual(fresh, oldBytes, "an independent fresh open reads the updated contents");
	const oldDocument = JSON.parse(oldBytes.toString("utf8")) as { accepted: unknown[]; grants: unknown[] };
	const freshDocument = JSON.parse(fresh.toString("utf8")) as {
		accepted: unknown[];
		grants: { peerKeyId: string; direction: string; capability: string; grantedAt: number; receiverKeyId: string }[];
	};
	assert.equal(oldDocument.accepted.length, 1);
	assert.deepEqual(oldDocument.grants, [], "the previous document predates the grant");
	assert.equal(freshDocument.accepted.length, 1);
	assert.deepEqual(freshDocument.grants, [{
		peerKeyId: peer.key.keyId,
		direction: "peer->host",
		capability: "app",
		grantedAt: GRANTED_AT,
		receiverKeyId: identity.key.keyId,
	}], "the fresh open reads the newly published grant");

	// Verified privacy and no stale temporary after the successful replacement.
	assert.deepEqual(readdirSync(fixture.peersDir), [PEER_STATE_FILENAME], "one document, no stale temporary");
	assertDocumentPrivacy(fixture.statePath, fixture.peersDir);

	// The live handle and a fresh handle both report the replacement.
	const snapshot = store.readTrustSnapshot();
	assert.equal(snapshot?.acceptedPeers.length, 1);
	assert.equal(snapshot?.grants.length, 1);
	store.close();
	const reopened = openStore(t, fixture.agentDir);
	assert.equal(reopened.acceptedPeers.get(peer.key.keyId)?.label, "replacement-peer");
	assert.equal(reopened.grants.get(peer.key.keyId)?.grantedAt, GRANTED_AT);
	assert.equal(reopened.acceptedPeers.get(peer.key.keyId)?.acceptedAt, ACCEPTED_AT);
});

test("a live preferences reader keeps the previous document while a later publication replaces it", (t) => {
	const fixture = createAgentDirFixture(t);
	const policy = createPeerProtectionTestPolicy();
	const store = openPeerPreferencesStoreWithPermissions({
		agentDir: fixture.agentDir,
		permissions: policy,
	});
	t.after(() => store.close());
	const path = preferencesPath(fixture);

	store.write(samplePreferences());
	// First replacement of the existing document, with no reader held yet.
	store.write({ ...samplePreferences(), bellEnabled: false });

	// A real Node reader exists BEFORE the save under test and stays open through it.
	const reader = openReader(path);
	t.after(() => reader.close());
	const oldBytes = reader.snapshot();

	// Existing-file save while that reader is open: this publication must succeed.
	store.write({ ...samplePreferences(), bellEnabled: false, autoReconnect: false });

	// The preexisting reader keeps its own bytes; fresh opens see the replacement.
	assert.deepEqual(reader.snapshot(), oldBytes, "the preexisting reader keeps reading the previous document");
	const fresh = readFileSync(path);
	assert.notDeepEqual(fresh, oldBytes, "an independent fresh open reads the updated contents");
	const oldDocument = JSON.parse(oldBytes.toString("utf8")) as { autoReconnect: boolean; bellEnabled: boolean };
	const freshDocument = JSON.parse(fresh.toString("utf8")) as { autoReconnect: boolean; bellEnabled: boolean };
	assert.equal(oldDocument.autoReconnect, true, "the previous document still carries Auto on");
	assert.equal(oldDocument.bellEnabled, false, "the previous document carries the first replacement");
	assert.equal(freshDocument.autoReconnect, false, "the fresh open reads the newer Auto off");
	assert.equal(freshDocument.bellEnabled, false, "the fresh open carries the newer document's flag");

	// Verified privacy and no stale temporary after the successful replacement.
	assert.deepEqual(readdirSync(preferencesDir(fixture)), [PEER_PREFERENCES_FILENAME], "one document, no stale temporary");
	assertDocumentPrivacy(path, preferencesDir(fixture));

	// The live handle and a fresh handle both report the replacement.
	assert.equal(store.read()?.autoReconnect, false);
	assert.equal(store.read()?.bellEnabled, false);
	store.close();
	const reopened = openPeerPreferencesStoreWithPermissions({
		agentDir: fixture.agentDir,
		permissions: createPeerProtectionTestPolicy(),
	});
	t.after(() => reopened.close());
	assert.equal(reopened.read()?.autoReconnect, false);
	assert.equal(reopened.read()?.bellEnabled, false);
	assert.equal(reopened.read()?.hosting.bindPort, 40_000);
});

test("a peer state publication refuses a substituted destination and never overwrites it", async (t) => {
	const fixture = createAgentDirFixture(t);
	const policy = createPeerProtectionTestPolicy();
	const store = openStore(t, fixture.agentDir, policy);
	const identity = await store.initializeIdentity("substituted-host");
	const peer = await generatePeerIdentity("substituted-peer");
	store.acceptedPeers.set(acceptedFor(peer, identity));
	const protectedBefore = protectedTemporaries(policy.calls);

	// Ownership loss: the committed destination moves away — kept allocated
	// outside the store directory — and a foreign file with a provably
	// different identity takes its name. The store must notice through its
	// own receipt fence.
	substituteDestination(fixture, fixture.statePath);

	assertFixedTrustRefusal(
		() => store.grants.set(grantFor(peer, identity)),
		"the substituted destination is never overwritten",
	);
	assert.equal(readFileSync(fixture.statePath, "utf8"), SUBSTITUTED_BODY, "the substituted file keeps its own bytes");
	assert.deepEqual(readdirSync(fixture.peersDir), [PEER_STATE_FILENAME], "the refused publication created no temporary");
	assert.equal(protectedTemporaries(policy.calls), protectedBefore, "the refusal precedes any new temporary protection");

	// The handle lost authority permanently: reads and mutations keep refusing.
	assertFixedTrustRefusal(() => store.readTrustSnapshot(), "the poisoned handle keeps refusing reads");
	assertFixedTrustRefusal(() => store.acceptedPeers.get(peer.key.keyId), "the poisoned handle keeps refusing every read");
	assertFixedTrustRefusal(() => store.acceptedPeers.set(acceptedFor(peer, identity)), "the poisoned handle keeps refusing mutations");
	store.close();

	// A fresh handle treats the substituted content as unavailable storage:
	// it is never repaired, defaulted, or rewritten by opening.
	assertFixedTrustRefusal(() => {
		const reopened = openPeerStateStoreWithPermissions({
			agentDir: fixture.agentDir,
			permissions: createPeerProtectionTestPolicy(),
		});
		reopened.close();
	}, "a fresh handle refuses the substituted document instead of adopting it");
	assert.equal(readFileSync(fixture.statePath, "utf8"), SUBSTITUTED_BODY, "the refused open left the substituted bytes alone");
	assert.deepEqual(readdirSync(fixture.peersDir), [PEER_STATE_FILENAME], "the refused open created no temporary");
});

test("a preferences publication refuses a substituted destination and never overwrites it", (t) => {
	const fixture = createAgentDirFixture(t);
	const policy = createPeerProtectionTestPolicy();
	const store = openPeerPreferencesStoreWithPermissions({
		agentDir: fixture.agentDir,
		permissions: policy,
	});
	t.after(() => store.close());
	const path = preferencesPath(fixture);

	store.write(samplePreferences());
	const protectedBefore = protectedTemporaries(policy.calls);

	// Ownership loss: the committed destination moves away — kept allocated
	// outside the store directory — and a foreign file with a provably
	// different identity takes its name. The store must notice through its
	// own receipt fence.
	substituteDestination(fixture, path);

	assert.throws(() => store.write({ ...samplePreferences(), autoReconnect: false }), (error: unknown) => (
		isPeerPreferencesError(error)
		&& error.code === "PEER_PREFERENCES_WRITE_FAILED"
		&& error.message === "peer sidebar preferences could not be saved"
	), "the substituted destination is never overwritten");
	assert.equal(readFileSync(path, "utf8"), SUBSTITUTED_BODY, "the substituted file keeps its own bytes");
	assert.deepEqual(readdirSync(preferencesDir(fixture)), [PEER_PREFERENCES_FILENAME], "the refused publication created no temporary");
	assert.equal(protectedTemporaries(policy.calls), protectedBefore, "the refusal precedes any new temporary protection");

	// The handle lost authority permanently: reads and writes keep refusing.
	assert.throws(() => store.read(), (error: unknown) => (
		isPeerPreferencesError(error)
		&& error.code === "PEER_PREFERENCES_UNAVAILABLE"
		&& error.message === "peer sidebar preferences are unavailable"
	), "the poisoned handle keeps refusing reads");
	assert.throws(() => store.write(samplePreferences()), (error: unknown) => (
		isPeerPreferencesError(error) && error.code === "PEER_PREFERENCES_UNAVAILABLE"
	), "the poisoned handle keeps refusing writes");
	store.close();

	// A fresh handle treats the substituted content as unavailable storage:
	// it is never repaired, defaulted, or rewritten by opening.
	assert.throws(() => {
		const reopened = openPeerPreferencesStoreWithPermissions({
			agentDir: fixture.agentDir,
			permissions: createPeerProtectionTestPolicy(),
		});
		reopened.close();
	}, (error: unknown) => (
		isPeerPreferencesError(error) && error.code === "PEER_PREFERENCES_UNAVAILABLE"
	), "a fresh handle refuses the substituted document instead of adopting it");
	assert.equal(readFileSync(path, "utf8"), SUBSTITUTED_BODY, "the refused open left the substituted bytes alone");
	assert.deepEqual(readdirSync(preferencesDir(fixture)), [PEER_PREFERENCES_FILENAME], "the refused open created no temporary");
});
