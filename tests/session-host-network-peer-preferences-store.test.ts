/**
 * Focused coverage for the protected sidebar preferences document (#482).
 *
 * The default permission policy is the real POSIX test-only implementation shared
 * with the peer state tests: it inspects actual file types, owner and mode bits of
 * the synthetic fixture, and can inject a refusal. It proves nothing about native
 * Windows ACL enforcement. The cases that pass
 * `createPeerProtectionTestPolicy()` (issue #833) run that same policy on POSIX
 * and the genuine platform policy, with real ACL checks, on Windows. The three
 * data-refusal cases seed genuinely protected private bytes on Windows, so the
 * refusal is proven to come from the document itself and not from missing
 * privacy. The symlinked-document case refuses a real link through its exact
 * unsafe-object receipt, and only a local Windows EPERM creation refusal
 * skips it.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
	DEFAULT_PEER_PREFERENCES,
	MAX_PEER_DESTINATIONS,
	PEER_PREFERENCES_VERSION,
	isPeerPreferencesError,
	openPeerPreferencesStoreWithPermissions,
	validatePeerPreferences,
	type PeerDestination,
	type PeerPreferences,
	type PeerPreferencesStore,
} from "../src/session-host/network/peer-preferences-store";
import {
	classifyPrivateAclEvidence,
	inspectPeerStateAcl,
	verifyPrivateAclEvidence,
	type WindowsAclAceEvidence,
} from "../src/session-host/network/peer-state-windows-permissions";
import { peerStorageDiagnostic, type PeerStorageDiagnostic } from "../src/session-host/network/peer-storage-diagnostics";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";
import {
	createAgentDirFixture,
	createPeerCoordinatorTestPolicy,
	createPeerProtectionTestPolicy,
	createPosixTestPolicy,
	type AgentDirFixture,
	type PeerStateTestPolicy,
} from "./session-host-network-peer-state-fixtures";
import { shareWindowsAclHelper, useOneShotAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

function preferencesDir(fixture: AgentDirFixture): string {
	return join(fixture.sessionHostDir, "peer-preferences");
}

function preferencesPath(fixture: AgentDirFixture): string {
	return join(preferencesDir(fixture), "preferences.json");
}

function openStore(fixture: AgentDirFixture, storePolicy = createPosixTestPolicy()): PeerPreferencesStore {
	const store = openPeerPreferencesStoreWithPermissions({
		agentDir: fixture.agentDir,
		permissions: storePolicy,
	});
	return store;
}

/** Windows only: the object's real security descriptor is private to this account. */
function assertNativePrivate(target: string, kind: "dir" | "file"): void {
	const observed = inspectPeerStateAcl(target);
	assert.ok(observed !== null, "the native helper observes this test's own fixture");
	assert.equal(verifyPrivateAclEvidence(observed.evidence, observed.currentSid, kind), true,
		`the saved ${kind} has a genuinely private security descriptor`);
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
		bellEnabled: false,
		viewerNativeInputEnabled: true,
		remoteHistoryDeleteEnabled: true,
		remoteReviewSettingsEnabled: false,
		destinations: [destination("alpha"), destination("beta", { reconnectSuppressed: true })],
	};
}

/**
 * A complete, valid version-1 document exactly as a build from before the two
 * optional default-on flags existed wrote it: neither flag key is present.
 */
function legacyDocumentText(): string {
	return `${JSON.stringify({
		version: 1,
		hosting: { enabled: false, bindHost: "127.0.0.1", bindPort: 40_000 },
		autoReconnect: true,
		bellEnabled: false,
		destinations: [destination("alpha")],
	})}\n`;
}

function writeRawDocument(fixture: AgentDirFixture, text: string): string {
	mkdirSync(fixture.sessionHostDir, { mode: 0o700 });
	mkdirSync(preferencesDir(fixture), { mode: 0o700 });
	const path = preferencesPath(fixture);
	writeFileSync(path, text, { mode: 0o600 });
	return path;
}

function unavailableRefusal(error: unknown): boolean {
	return isPeerPreferencesError(error) && error.code === "PEER_PREFERENCES_UNAVAILABLE";
}

test("an absent document reads as null and creates no directory, file, key, or socket", (t) => {
	const fixture = createAgentDirFixture(t);
	const store = openStore(fixture, createPeerProtectionTestPolicy());
	assert.equal(store.read(), null);
	assert.equal(existsSync(preferencesDir(fixture)), false);
	assert.equal(existsSync(fixture.sessionHostDir), false);
	store.close();
});

test("defaults are frozen: hosting and Auto off; bell, remote input/copy, and history deletion on; remote review configuration off", () => {
	assert.equal(Object.isFrozen(DEFAULT_PEER_PREFERENCES), true);
	assert.equal(Object.isFrozen(DEFAULT_PEER_PREFERENCES.hosting), true);
	assert.equal(DEFAULT_PEER_PREFERENCES.hosting.enabled, false);
	assert.equal(DEFAULT_PEER_PREFERENCES.autoReconnect, false);
	assert.equal(DEFAULT_PEER_PREFERENCES.bellEnabled, true);
	// A genuinely new installation is default ON for both deliberately changed flags.
	assert.equal(DEFAULT_PEER_PREFERENCES.viewerNativeInputEnabled, true);
	assert.equal(DEFAULT_PEER_PREFERENCES.remoteHistoryDeleteEnabled, true);
	// Remote configuration of Review settings is a deliberate opt-in, never on by default.
	assert.equal(DEFAULT_PEER_PREFERENCES.remoteReviewSettingsEnabled, false);
	const validated = validatePeerPreferences(DEFAULT_PEER_PREFERENCES);
	assert.notEqual(validated, DEFAULT_PEER_PREFERENCES);
	assert.equal(Object.isFrozen(validated), true);
});

test("a saved document is protected before the first byte and survives a fresh handle", (t) => {
	useOneShotAclHelper(t); // production's one process per check
	const fixture = createAgentDirFixture(t);
	const policy = createPeerProtectionTestPolicy();
	const store = openStore(fixture, policy);
	store.write(samplePreferences());

	const protection = policy.calls.filter((call) => call.operation === "protectCreatedFile");
	assert.ok(protection.length > 0);
	assert.equal(protection[0]?.size, 0, "protection is established on the still-empty temporary");
	const fileStats = lstatSync(preferencesPath(fixture));
	if (process.platform === "win32") {
		// Host mode bits say nothing about Windows privacy: prove both real descriptors.
		assertNativePrivate(preferencesPath(fixture), "file");
		assertNativePrivate(preferencesDir(fixture), "dir");
	} else {
		assert.equal(fileStats.mode & 0o777, 0o600);
		const dirStats = lstatSync(preferencesDir(fixture));
		assert.equal(dirStats.mode & 0o777, 0o700);
	}
	assert.equal(fileStats.nlink, 1, "the first publication retires its owned temporary link");
	assert.deepEqual(readdirSync(preferencesDir(fixture)), ["preferences.json"]);

	const read = store.read();
	assert.ok(read);
	assert.deepEqual(read, {
		hosting: { enabled: true, bindHost: "127.0.0.1", bindPort: 40_000 },
		autoReconnect: true,
		bellEnabled: false,
		viewerNativeInputEnabled: true,
		remoteHistoryDeleteEnabled: true,
		remoteReviewSettingsEnabled: false,
		// The #788 Network opt-ins are always reported as their effective value.
		bidirectionalSyncEnabled: false,
		relayHostsEnabled: false,
		allowHostRelay: false,
		// The #1020 inter-session communication opt-in is reported the same way.
		interSessionCommunicationEnabled: false,
		destinations: [destination("alpha"), destination("beta", { reconnectSuppressed: true })],
	});
	assert.equal(Object.isFrozen(read), true);
	assert.equal(Object.isFrozen(read.destinations), true);
	assert.equal(Object.isFrozen(read.destinations[0]), true);
	assert.throws(() => {
		(read as { bellEnabled: boolean }).bellEnabled = true;
	}, TypeError);

	store.close();
	const reopened = openStore(fixture, createPeerProtectionTestPolicy());
	assert.deepEqual(reopened.read(), read);
	reopened.close();
});

test("saving settings is independent of identity and the key/trust directory", (t) => {
	const fixture = createAgentDirFixture(t);
	const store = openStore(fixture, createPeerCoordinatorTestPolicy());
	store.write({
		...DEFAULT_PEER_PREFERENCES,
		bellEnabled: false,
		autoReconnect: true,
	});
	assert.equal(existsSync(fixture.peersDir), false);
	assert.equal(existsSync(fixture.statePath), false);
	assert.equal(existsSync(preferencesPath(fixture)), true);
	const raw = JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as Record<string, unknown>;
	assert.equal(raw.version, PEER_PREFERENCES_VERSION);
	assert.equal(raw.bellEnabled, false);
	assert.equal(raw.autoReconnect, true);
	store.close();
});

test("unknown, malformed, or unsafe documents are refused untouched and never defaulted", (t) => {
	const cases: Array<{ name: string; text: string }> = [
		{ name: "invalid json", text: "{ not json" },
		{ name: "unknown version", text: JSON.stringify({ ...samplePreferences(), version: 2 }) },
		{ name: "unknown top-level field", text: JSON.stringify({ ...samplePreferences(), version: 1, extra: true }) },
		{
			name: "enabled hosting without an explicit endpoint",
			text: JSON.stringify({
				...samplePreferences(),
				version: 1,
				hosting: { enabled: true, bindHost: null, bindPort: null },
			}),
		},
		{
			name: "duplicate destination ids",
			text: JSON.stringify({
				...samplePreferences(),
				version: 1,
				destinations: [destination("same"), destination("same")],
			}),
		},
		{
			name: "destination port out of range",
			text: JSON.stringify({
				...samplePreferences(),
				version: 1,
				destinations: [destination("alpha", { port: 0 })],
			}),
		},
		{
			name: "destination label is not display-safe",
			text: JSON.stringify({
				...samplePreferences(),
				version: 1,
				destinations: [destination("alpha", { label: "bad\nlabel" })],
			}),
		},
		{
			name: "unknown destination field",
			text: JSON.stringify({
				...samplePreferences(),
				version: 1,
				destinations: [{ ...destination("alpha"), authority: "trusted" }],
			}),
		},
		// A PRESENT optional default-on flag must be a real boolean: a malformed value
		// is never read as "absent" (on) and the document is never repaired.
		...([null, "false", "true", 0, 1, {}, []] as const).flatMap((value) => [
			{
				name: `viewerNativeInputEnabled ${JSON.stringify(value)}`,
				text: JSON.stringify({ ...samplePreferences(), version: 1, viewerNativeInputEnabled: value }),
			},
			{
				name: `remoteHistoryDeleteEnabled ${JSON.stringify(value)}`,
				text: JSON.stringify({ ...samplePreferences(), version: 1, remoteHistoryDeleteEnabled: value }),
			},
			{
				name: `remoteReviewSettingsEnabled ${JSON.stringify(value)}`,
				text: JSON.stringify({ ...samplePreferences(), version: 1, remoteReviewSettingsEnabled: value }),
			},
		]),
		{
			name: "a flag under an unknown spelling",
			text: JSON.stringify({ ...samplePreferences(), version: 1, viewerInputEnabled: false }),
		},
		{
			name: "valid flags but an unknown version",
			text: JSON.stringify({
				...samplePreferences(),
				version: 2,
				viewerNativeInputEnabled: false,
				remoteHistoryDeleteEnabled: false,
				remoteReviewSettingsEnabled: true,
			}),
		},
	];

	// Windows shares one genuinely protected fixture across the whole case:
	// a valid document is published through the real store under the
	// recording native policy, the preferences directory and the file are
	// proven private once from their real security descriptors, and then
	// every scenario replaces only its bytes in place on the same inode.
	// Each refusing open still passes the private-directory and private-file
	// steps first, so the per-scenario receipts below show that the data is what
	// was refused. Repeating the native proof on the same object for every
	// scenario would only add a PowerShell launch per step. POSIX keeps its raw
	// mode-bit fixture per scenario, unchanged.
	const shared = process.platform === "win32" ? createAgentDirFixture(t) : undefined;
	if (shared !== undefined) seedProtectedRefusalFixture(shared, cases[0]?.text ?? "");
	for (const testCase of cases) {
		const fixture = shared ?? createAgentDirFixture(t);
		let path = preferencesPath(fixture);
		if (shared !== undefined) writeFileSync(path, testCase.text);
		else path = writeRawDocument(fixture, testCase.text);
		const before = readFileSync(path);
		const policy = createPeerCoordinatorTestPolicy();
		assert.throws(() => {
			const store = openStore(fixture, policy);
			store.close();
		}, unavailableRefusal, testCase.name);
		assertChecksPassedBeforeDataRefusal(policy, fixture, path);
		assert.deepEqual(readFileSync(path), before, `${testCase.name}: the refused document is untouched`);
		assert.deepEqual(readdirSync(preferencesDir(fixture)), ["preferences.json"], testCase.name);
	}
});

/** The Windows well-known NULL SID: a fixed placeholder with no real
 * account behind it — never Everyone, Users, or any logon-capable principal. */
const NULL_SID = "S-1-0-0";

function systemIcacls(): string {
	const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
	assert.ok(systemRoot !== undefined && systemRoot !== "", "SystemRoot is available on Windows");
	return join(systemRoot, "System32", "icacls.exe");
}

function proveRealProtectedTarget(target: string): { dev: bigint; ino: bigint } {
	const stats = lstatSync(target, { bigint: true });
	assert.equal(stats.isSymbolicLink(), false, "the refusal target is not a link");
	assert.ok(stats.isDirectory(), "the refusal target is a real directory");
	return { dev: stats.dev, ino: stats.ino };
}

/**
 * Windows only: makes the exact protected `peer-preferences` directory fail
 * the real native private check and returns its exact restore, following the
 * verified `refuseOwnerControlledParent` pattern from
 * `tests/session-host-network-peer-coordinator.test.ts` on this store's own
 * preferences directory. A chmod cannot change an ACL, so the refusal is
 * produced natively with one non-inheriting explicit allow write-data
 * (WD, numeric 2) ACE for the NULL SID, applied through the fixed system
 * `icacls.exe` with bounded arguments to only the fixture's canonical,
 * positively identified, real protected preferences directory. Before the
 * grant and again before the removal the exact same directory is re-proven
 * by unchanged bigint dev+ino and no link; the original descriptor must
 * start genuinely private under the real native private proof and carry no
 * NULL SID; the added ACE is observed from the native descriptor evidence
 * (explicit allow, rights 2, no inherit or propagate flags, not inherited)
 * and the real native private proof classifies it as `unsafe-permissions`.
 * Removal runs on failure paths too, only on the same verified directory,
 * only because the original descriptor carried no NULL SID, and the
 * restored ACE set must deep-equal the original. Errors are never
 * suppressed.
 */
function refusePrivatePreferencesDirectory(fixture: AgentDirFixture): () => void {
	const directory = preferencesDir(fixture);
	const baseline = proveRealProtectedTarget(directory);
	const before = inspectPeerStateAcl(directory);
	assert.ok(before !== null, "the native helper observes this test's own fixture");
	assert.equal(classifyPrivateAclEvidence(before.evidence, before.currentSid, "dir"), null,
		"the preferences directory starts genuinely private under the real native policy");
	assert.equal(before.evidence.aces.some((ace) => ace.sid === NULL_SID), false,
		"the original preferences descriptor carries no NULL SID");
	const originalAces = before.evidence.aces.map((ace) => ({ ...ace }));
	const sameDirectory = (): void => {
		assert.deepEqual(proveRealProtectedTarget(directory), baseline,
			"the refusal target is still the same real protected non-link directory");
	};
	const remove = (): void => {
		sameDirectory();
		// The original descriptor carried no NULL SID (proven above), so
		// removing every NULL SID grant restores exactly that state.
		execFileSync(systemIcacls(), [directory, "/remove:g", `*${NULL_SID}`], { stdio: "ignore", timeout: 30_000, windowsHide: true });
		sameDirectory();
		const restored = inspectPeerStateAcl(directory);
		assert.ok(restored !== null);
		assert.equal(restored.evidence.aces.some((ace) => ace.sid === NULL_SID), false,
			"the NULL SID grant is gone from the exact same directory");
		assert.deepEqual(restored.evidence.aces, originalAces, "the original private preferences ACL is fully restored");
		assert.equal(classifyPrivateAclEvidence(restored.evidence, restored.currentSid, "dir"), null,
			"the preferences directory is genuinely private again");
	};
	try {
		execFileSync(systemIcacls(), [directory, "/grant", `*${NULL_SID}:(WD)`], { stdio: "ignore", timeout: 30_000, windowsHide: true });
		sameDirectory();
		const granted = inspectPeerStateAcl(directory);
		assert.ok(granted !== null);
		const nullSid = granted.evidence.aces.filter((ace) => ace.sid === NULL_SID);
		assert.equal(nullSid.length, 1, "exactly one NULL SID ACE was added");
		const expected: WindowsAclAceEvidence = { sid: NULL_SID, aceType: "allow", rights: 2, inherit: 0, propagate: 0, inherited: false };
		assert.deepEqual(nullSid[0], expected, "the grant is one non-inheriting explicit allow write-data ACE");
		assert.equal(classifyPrivateAclEvidence(granted.evidence, granted.currentSid, "dir"), "unsafe-permissions",
			"the real native private proof classifies the granted preferences directory as unsafe permissions");
	} catch (error) {
		remove();
		throw error;
	}
	return remove;
}

test("a dedicated directory without its document, or a non-private one, is unavailable", (t) => {
	const windows = process.platform === "win32";

	// Windows seeds through the real protected store first, so the only thing
	// missing is the document itself; POSIX keeps its original synthetic setup.
	const missingDocument = createAgentDirFixture(t);
	if (windows) {
		const seed = openStore(missingDocument, createPeerProtectionTestPolicy());
		seed.write(samplePreferences());
		seed.close();
		unlinkSync(preferencesPath(missingDocument));
	} else {
		mkdirSync(missingDocument.sessionHostDir, { mode: 0o700 });
		mkdirSync(preferencesDir(missingDocument), { mode: 0o700 });
	}
	const missingChecks = createPeerProtectionTestPolicy();
	let missingDiagnostic: PeerStorageDiagnostic | null = null;
	assert.throws(() => openStore(missingDocument, missingChecks), (error: unknown) => {
		missingDiagnostic = peerStorageDiagnostic(error);
		return unavailableRefusal(error);
	});
	assert.deepEqual(readdirSync(preferencesDir(missingDocument)), []);
	if (windows) {
		// The refusal is the missing document, not a protection gap: the
		// recording policy records a check only after the genuine native
		// policy passed it, so both real directory proofs ran to completion.
		assert.deepEqual(missingChecks.calls.map((call) => [call.operation, call.path]), [
			["assertOwnerControlledDirectory", missingDocument.sessionHostDir],
			["assertPrivateDirectory", preferencesDir(missingDocument)],
		], "the real native directory proofs both passed on the refusing open");
		assert.deepEqual(missingDiagnostic, { reason: "missing-initialized", object: "preferences-document" },
			"the refusal reason is the document missing from an initialized directory");
	}

	const publicDirectory = createAgentDirFixture(t);
	const policy = createPeerProtectionTestPolicy();
	const store = openStore(publicDirectory, policy);
	store.write(samplePreferences());
	store.close();
	if (windows) {
		// A chmod cannot change an ACL: the refusal is produced natively on
		// this exact private preferences directory and fully restored after.
		const restoreDirectory = refusePrivatePreferencesDirectory(publicDirectory);
		try {
			const reopened = createPeerProtectionTestPolicy();
			let publicDiagnostic: PeerStorageDiagnostic | null = null;
			// A second handle must refuse a directory that is no longer private.
			assert.throws(() => openStore(publicDirectory, reopened), (error: unknown) => {
				publicDiagnostic = peerStorageDiagnostic(error);
				return unavailableRefusal(error);
			});
			// The owner-controlled parent still passes; the refusal is the
			// preferences directory's own real private check, so the recording
			// policy records nothing past the parent.
			assert.deepEqual(reopened.calls.map((call) => [call.operation, call.path]), [
				["assertOwnerControlledDirectory", publicDirectory.sessionHostDir],
			], "the refusal happened on the preferences directory's real native private check");
			assert.deepEqual(publicDiagnostic, { reason: "unsafe-permissions", object: "peer-preferences" },
				"the refusal reason is the real unsafe native permissions");
		} finally {
			restoreDirectory();
		}
	} else {
		// A second handle must refuse a directory that is no longer private.
		chmodSync(preferencesDir(publicDirectory), 0o755);
		assert.throws(() => openStore(publicDirectory), unavailableRefusal);
		chmodSync(preferencesDir(publicDirectory), 0o700);
	}
});

test("a symlinked document is refused rather than followed", (t) => {
	const fixture = createAgentDirFixture(t);
	// The committed document is published through the real protected store
	// on every platform before anything links it: the seed open, write, and
	// close are mandatory and precede the capability probe below.
	const store = openStore(fixture, createPeerProtectionTestPolicy());
	store.write(samplePreferences());
	store.close();
	// Only the exact local Windows EPERM file-symlink creation refusal
	// skips the link half of this case. POSIX and GitHub Actions always
	// plant and refuse the real link; every other probe outcome throws.
	if (!canCreateTestSymlink(t, "file")) return;
	const path = preferencesPath(fixture);
	const target = join(fixture.root, "elsewhere.json");
	writeFileSync(target, JSON.stringify({ ...samplePreferences(), version: 1 }), { mode: 0o600 });
	unlinkSync(path);
	symlinkSync(target, path);
	assert.equal(lstatSync(path).isSymbolicLink(), true, "the refusal target is a real file symlink");
	let linkDiagnostic: PeerStorageDiagnostic | null = null;
	assert.throws(() => openStore(fixture, createPeerProtectionTestPolicy()), (error: unknown) => {
		linkDiagnostic = peerStorageDiagnostic(error);
		return unavailableRefusal(error);
	});
	// The receipt names the linked document as the unsafe object, so an
	// unrelated permission error can never pass in its place.
	assert.deepEqual(linkDiagnostic, { reason: "unsafe-object", object: "preferences-document" },
		"the refusal reason is the real symlinked document");
});

test("a failed first write leaves no document and no protected temporary", (t) => {
	const fixture = createAgentDirFixture(t);
	const policy = createPeerProtectionTestPolicy();
	policy.fail = (call) => call.operation === "protectCreatedFile";
	const store = openStore(fixture, policy);
	assert.throws(() => store.write(samplePreferences()), (error) => (
		isPeerPreferencesError(error) && error.code === "PEER_PREFERENCES_WRITE_FAILED"
	));
	assert.equal(existsSync(preferencesPath(fixture)), false);
	assert.deepEqual(readdirSync(preferencesDir(fixture)), []);
	assert.equal(store.read(), null);

	// Once the transient failure is gone, the same handle saves into the exact
	// directory it created and protected (#1409).
	const created = lstatSync(preferencesDir(fixture), { bigint: true });
	policy.fail = null;
	store.write(samplePreferences());
	const reused = lstatSync(preferencesDir(fixture), { bigint: true });
	assert.deepEqual([reused.dev, reused.ino], [created.dev, created.ino], "the retry reuses its own directory");
	assert.equal(policy.calls.filter((call) => call.operation === "protectCreatedDirectory").length, 1);
	assert.ok(policy.calls.some((call) => call.operation === "assertPrivateDirectory" && call.path === preferencesDir(fixture)),
		"the retry proves its directory is still private");
	assert.deepEqual(readdirSync(preferencesDir(fixture)), ["preferences.json"]);
	const saved = store.read();
	assert.equal(saved?.bellEnabled, false);
	store.close();
	const reopened = openStore(fixture, createPeerProtectionTestPolicy());
	assert.deepEqual(reopened.read(), saved);
	reopened.close();
});

/** Fail one first save after its directory was created and protected, then clear the failure. */
function failFirstSave(
	fixture: AgentDirFixture,
	policy: PeerStateTestPolicy,
	operation: "protectCreatedDirectory" | "protectCreatedFile" = "protectCreatedFile",
): PeerPreferencesStore {
	const store = openStore(fixture, policy);
	policy.fail = (call) => call.operation === operation;
	assert.throws(() => store.write(samplePreferences()), isPeerPreferencesError);
	policy.fail = null;
	assert.deepEqual(readdirSync(preferencesDir(fixture)), []);
	return store;
}

function assertSaveRefused(store: PeerPreferencesStore, expected: PeerStorageDiagnostic | null, name: string): void {
	let diagnostic: PeerStorageDiagnostic | null = null;
	assert.throws(() => store.write(samplePreferences()), (error: unknown) => {
		diagnostic = peerStorageDiagnostic(error);
		return isPeerPreferencesError(error) && error.code === "PEER_PREFERENCES_WRITE_FAILED";
	}, name);
	assert.deepEqual(diagnostic, expected, name);
}

test("a retried first save never adopts a directory or document it did not create (#1409)", (t) => {
	const changed: PeerStorageDiagnostic = { reason: "changed", object: "peer-preferences" };

	const replaced = createAgentDirFixture(t);
	let store = failFirstSave(replaced, createPeerCoordinatorTestPolicy());
	const directory = preferencesDir(replaced);
	// Moved aside, not removed, so the replacement cannot reuse its inode.
	const aside = join(replaced.root, "aside");
	renameSync(directory, aside);
	mkdirSync(directory, { mode: 0o700 });
	assertSaveRefused(store, changed, "a replacement directory");
	assert.deepEqual(readdirSync(directory), [], "nothing is written into the replacement");
	rmdirSync(directory);
	// A junction needs no privilege on Windows; POSIX ignores the type.
	symlinkSync(aside, directory, "junction");
	assertSaveRefused(store, changed, "a link to its own directory");
	assert.deepEqual(readdirSync(aside), [], "nothing is written through the link");
	store.close();

	const unprotected = createAgentDirFixture(t);
	store = failFirstSave(unprotected, createPeerCoordinatorTestPolicy(), "protectCreatedDirectory");
	assertSaveRefused(store, changed, "a directory whose protection was never confirmed");
	assert.deepEqual(readdirSync(preferencesDir(unprotected)), []);
	store.close();

	const winner = createAgentDirFixture(t);
	store = failFirstSave(winner, createPeerCoordinatorTestPolicy());
	writeFileSync(preferencesPath(winner), "another writer", { mode: 0o600 });
	assertSaveRefused(store, null, "a document that appeared meanwhile");
	assert.equal(readFileSync(preferencesPath(winner), "utf8"), "another writer");
	assert.deepEqual(readdirSync(preferencesDir(winner)), ["preferences.json"], "no temporary is left");
	store.close();

	// A removed directory is created again, exclusively, as on any first save.
	const removed = createAgentDirFixture(t);
	const removedPolicy = createPeerCoordinatorTestPolicy();
	store = failFirstSave(removed, removedPolicy);
	rmdirSync(preferencesDir(removed));
	store.write(samplePreferences());
	assert.equal(removedPolicy.calls.filter((call) => call.operation === "protectCreatedDirectory").length, 2);
	assert.deepEqual(readdirSync(preferencesDir(removed)), ["preferences.json"]);
	store.close();
});

test("a retried first save refuses its own directory once it is no longer private (#1409)", (t) => {
	const fixture = createAgentDirFixture(t);
	const store = failFirstSave(fixture, createPeerProtectionTestPolicy());
	const directory = preferencesDir(fixture);
	let restore = (): void => chmodSync(directory, 0o700);
	if (process.platform === "win32") restore = refusePrivatePreferencesDirectory(fixture);
	else chmodSync(directory, 0o755);
	try {
		assertSaveRefused(store, {
			// The POSIX test policy refuses without a fixed reason of its own.
			reason: process.platform === "win32" ? "unsafe-permissions" : "protection-unsupported",
			object: "peer-preferences",
		}, "a directory that is no longer private");
		assert.deepEqual(readdirSync(directory), []);
	} finally {
		restore();
	}
	store.close();
});

test("a failed replacement keeps the committed document and the handle usable", (t) => {
	const fixture = createAgentDirFixture(t);
	const policy = createPeerProtectionTestPolicy();
	const store = openStore(fixture, policy);
	store.write(samplePreferences());
	const committed = readFileSync(preferencesPath(fixture));

	policy.fail = (call) => call.operation === "protectCreatedFile";
	assert.throws(() => store.write({ ...samplePreferences(), bellEnabled: true }), isPeerPreferencesError);
	assert.deepEqual(readFileSync(preferencesPath(fixture)), committed, "the committed document is intact");
	assert.equal(store.read()?.bellEnabled, false, "memory never claims an unsaved value");

	policy.fail = null;
	store.write({ ...samplePreferences(), bellEnabled: true });
	assert.equal(store.read()?.bellEnabled, true);
	assert.equal((JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as { bellEnabled: boolean }).bellEnabled, true);
	store.close();
});

test("caller-built values are validated and bounded before any publication", (t) => {
	const fixture = createAgentDirFixture(t);
	const store = openStore(fixture, createPeerCoordinatorTestPolicy());
	assert.throws(() => validatePeerPreferences(null), TypeError);
	assert.throws(() => validatePeerPreferences({ ...samplePreferences(), bellEnabled: "yes" }), TypeError);
	assert.throws(() => validatePeerPreferences({
		...samplePreferences(),
		destinations: [destination("alpha", { host: "bad host" })],
	}), TypeError);
	assert.throws(() => store.write({
		...DEFAULT_PEER_PREFERENCES,
		destinations: [destination("alpha", { port: 0 })],
	}), TypeError);
	assert.equal(existsSync(preferencesPath(fixture)), false, "invalid input is never published");

	const many: PeerDestination[] = [];
	for (let index = 0; index < MAX_PEER_DESTINATIONS; index += 1) many.push(destination(`host-${index}`));
	const bounded = validatePeerPreferences({ ...DEFAULT_PEER_PREFERENCES, destinations: many });
	assert.equal(bounded.destinations.length, MAX_PEER_DESTINATIONS);
	assert.throws(() => validatePeerPreferences({
		...DEFAULT_PEER_PREFERENCES,
		destinations: [...many, destination("one-too-many")],
	}), TypeError);

	// A detached immutable copy: later mutation of the caller's object is invisible.
	const source = samplePreferences();
	const validated = validatePeerPreferences(source);
	(source.destinations as PeerDestination[]).push(destination("late"));
	assert.equal(validated.destinations.length, 2);
	assert.equal(Object.isFrozen(validated.destinations[0]), true);
	store.close();
});

/**
 * Publish a protected document through the real store first, then replace only its
 * bytes in place (same inode and protection), exactly as an older build left it.
 */
function writeProtectedDocumentBytes(
	fixture: AgentDirFixture,
	text: string,
	storePolicy = createPosixTestPolicy(),
): string {
	const seed = openStore(fixture, storePolicy);
	seed.write(samplePreferences());
	seed.close();
	const path = preferencesPath(fixture);
	writeFileSync(path, text);
	return path;
}

/**
 * Windows only: seed one genuinely protected fixture whose bytes the case
 * then replaces per scenario. A valid document is published through the
 * real store under the recording native policy, only its bytes are then
 * replaced in place, and the preferences directory and the file are proven
 * private from their real security descriptors. Only those bytes change between
 * scenarios, so a refusal can only come from what the scenario wrote.
 */
function seedProtectedRefusalFixture(fixture: AgentDirFixture, text: string): string {
	const path = writeProtectedDocumentBytes(fixture, text, createPeerProtectionTestPolicy());
	assertNativePrivate(preferencesDir(fixture), "dir");
	assertNativePrivate(path, "file");
	return path;
}

/**
 * Windows only: positive proof that the refusal under test came from the
 * document's own bytes rather than a missing privacy check. The recording
 * policy records only a step that passed, so these three receipts show the
 * state directory, the preferences directory, and this exact document passed
 * the injected policy before the parse refused.
 * The policy must be one no earlier open used, so every receipt here belongs
 * to the refusing open itself.
 */
function assertChecksPassedBeforeDataRefusal(
	policy: PeerStateTestPolicy,
	fixture: AgentDirFixture,
	path: string,
): void {
	if (process.platform !== "win32") return;
	for (const [operation, target] of [
		["assertOwnerControlledDirectory", fixture.sessionHostDir],
		["assertPrivateDirectory", preferencesDir(fixture)],
		["assertPrivateFile", path],
	] as const) {
		assert.ok(
			policy.calls.some((call) => call.operation === operation && call.path === target),
			`the ${operation} check passed before the intended data refusal`,
		);
	}
}

test("an otherwise valid legacy document without the optional flags reads them as their defaults, untouched", (t) => {
	const fixture = createAgentDirFixture(t);
	const path = writeProtectedDocumentBytes(fixture, legacyDocumentText(), createPeerCoordinatorTestPolicy());
	const before = readFileSync(path);
	const store = openStore(fixture, createPeerCoordinatorTestPolicy());
	const read = store.read();
	assert.ok(read);
	assert.equal(read.viewerNativeInputEnabled, true, "absent viewer input/copy is the default-on value");
	assert.equal(read.remoteHistoryDeleteEnabled, true, "absent history-deletion policy is the default-on value");
	assert.equal(read.remoteReviewSettingsEnabled, false, "absent remote review configuration is the default-off value");
	assert.equal(read.bellEnabled, false, "every existing legacy field is preserved");
	assert.equal(read.autoReconnect, true);
	assert.deepEqual(read.destinations, [destination("alpha")]);
	assert.deepEqual(readFileSync(path), before, "reading never repairs or rewrites the legacy document");

	// An unrelated change keeps the sparse version-1 shape: still no flag keys.
	store.write({ ...read, bellEnabled: true });
	const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	assert.equal(raw.version, PEER_PREFERENCES_VERSION);
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "viewerNativeInputEnabled"), false);
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteHistoryDeleteEnabled"), false);
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteReviewSettingsEnabled"), false);
	assert.equal(store.read()?.viewerNativeInputEnabled, true);
	assert.equal(store.read()?.remoteHistoryDeleteEnabled, true);
	assert.equal(store.read()?.remoteReviewSettingsEnabled, false);
	store.close();
});

test("an explicit Off for each flag is written, independent, and survives a fresh handle", (t) => {
	const fixture = createAgentDirFixture(t);
	const store = openStore(fixture, createPeerCoordinatorTestPolicy());
	store.write({ ...samplePreferences(), viewerNativeInputEnabled: false });
	let raw = JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as Record<string, unknown>;
	assert.equal(raw.viewerNativeInputEnabled, false, "only an explicit Off is persisted");
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteHistoryDeleteEnabled"), false,
		"the independent owner policy stays at its absent default-on shape");
	store.close();

	const reopened = openStore(fixture, createPeerCoordinatorTestPolicy());
	const restarted = reopened.read();
	assert.equal(restarted?.viewerNativeInputEnabled, false, "explicit viewer Off is remembered across restarts");
	assert.equal(restarted?.remoteHistoryDeleteEnabled, true);
	assert.ok(restarted);
	reopened.write({ ...restarted, remoteHistoryDeleteEnabled: false });
	raw = JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as Record<string, unknown>;
	assert.equal(raw.viewerNativeInputEnabled, false, "an unrelated owner-policy change keeps the viewer Off");
	assert.equal(raw.remoteHistoryDeleteEnabled, false);
	reopened.close();

	const third = openStore(fixture, createPeerCoordinatorTestPolicy());
	assert.equal(third.read()?.viewerNativeInputEnabled, false);
	assert.equal(third.read()?.remoteHistoryDeleteEnabled, false, "explicit owner Off is remembered across restarts");
	// Turning both back on returns to the sparse shape, still a valid document.
	const current = third.read();
	assert.ok(current);
	third.write({ ...current, viewerNativeInputEnabled: true, remoteHistoryDeleteEnabled: true });
	raw = JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as Record<string, unknown>;
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "viewerNativeInputEnabled"), false);
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteHistoryDeleteEnabled"), false);
	third.close();
});

test("an explicitly written true flag is also valid and on", (t) => {
	const fixture = createAgentDirFixture(t);
	writeProtectedDocumentBytes(fixture, JSON.stringify({
		...samplePreferences(),
		version: 1,
		viewerNativeInputEnabled: true,
		remoteHistoryDeleteEnabled: true,
		remoteReviewSettingsEnabled: true,
	}), createPeerCoordinatorTestPolicy());
	const store = openStore(fixture, createPeerCoordinatorTestPolicy());
	assert.equal(store.read()?.viewerNativeInputEnabled, true);
	assert.equal(store.read()?.remoteHistoryDeleteEnabled, true);
	assert.equal(store.read()?.remoteReviewSettingsEnabled, true);
	store.close();
});

test("the remote review opt-in is Off when absent, writes only an explicit On, and returns to sparse form", (t) => {
	const fixture = createAgentDirFixture(t);
	const store = openStore(fixture, createPeerCoordinatorTestPolicy());
	store.write(samplePreferences());
	let raw = JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as Record<string, unknown>;
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteReviewSettingsEnabled"), false,
		"the default-off opt-in leaves no field in the document");
	assert.equal(store.read()?.remoteReviewSettingsEnabled, false);
	// Enabling is a deliberate sparse On, independent of the default-on flags.
	const current = store.read();
	assert.ok(current);
	store.write({ ...current, remoteReviewSettingsEnabled: true });
	raw = JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as Record<string, unknown>;
	assert.equal(raw.remoteReviewSettingsEnabled, true, "only an explicit On is persisted");
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "viewerNativeInputEnabled"), false);
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteHistoryDeleteEnabled"), false);
	assert.equal(store.read()?.remoteReviewSettingsEnabled, true);
	store.close();

	const reopened = openStore(fixture, createPeerCoordinatorTestPolicy());
	assert.equal(reopened.read()?.remoteReviewSettingsEnabled, true, "the explicit On survives a fresh handle");
	const restarted = reopened.read();
	assert.ok(restarted);
	reopened.write({ ...restarted, remoteReviewSettingsEnabled: false });
	raw = JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as Record<string, unknown>;
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteReviewSettingsEnabled"), false,
		"turning Off returns to the sparse absent shape");
	assert.equal(reopened.read()?.remoteReviewSettingsEnabled, false);
	reopened.close();
});

test("a failed replacement never claims an unsaved flag change in memory", (t) => {
	const fixture = createAgentDirFixture(t);
	const policy = createPeerCoordinatorTestPolicy();
	const store = openStore(fixture, policy);
	store.write(samplePreferences());
	const committed = readFileSync(preferencesPath(fixture));
	policy.fail = (call) => call.operation === "protectCreatedFile";
	assert.throws(() => store.write({ ...samplePreferences(), viewerNativeInputEnabled: false }), isPeerPreferencesError);
	assert.throws(() => store.write({ ...samplePreferences(), remoteHistoryDeleteEnabled: false }), isPeerPreferencesError);
	assert.throws(() => store.write({ ...samplePreferences(), remoteReviewSettingsEnabled: true }), isPeerPreferencesError);
	assert.deepEqual(readFileSync(preferencesPath(fixture)), committed);
	assert.equal(store.read()?.viewerNativeInputEnabled, true);
	assert.equal(store.read()?.remoteHistoryDeleteEnabled, true);
	assert.equal(store.read()?.remoteReviewSettingsEnabled, false);
	store.close();
});

test("caller-built values must carry every flag as a real boolean", (t) => {
	const fixture = createAgentDirFixture(t);
	const store = openStore(fixture, createPeerCoordinatorTestPolicy());
	const withoutViewer: Record<string, unknown> = { ...samplePreferences() };
	delete withoutViewer.viewerNativeInputEnabled;
	const withoutHistory: Record<string, unknown> = { ...samplePreferences() };
	delete withoutHistory.remoteHistoryDeleteEnabled;
	const withoutRemoteReview: Record<string, unknown> = { ...samplePreferences() };
	delete withoutRemoteReview.remoteReviewSettingsEnabled;
	// Absence is a programmer error for an in-memory value, never a silent default.
	assert.throws(() => validatePeerPreferences(withoutViewer), TypeError);
	assert.throws(() => validatePeerPreferences(withoutHistory), TypeError);
	assert.throws(() => validatePeerPreferences(withoutRemoteReview), TypeError);
	assert.throws(() => validatePeerPreferences({ ...samplePreferences(), viewerNativeInputEnabled: "false" }), TypeError);
	assert.throws(() => validatePeerPreferences({ ...samplePreferences(), remoteHistoryDeleteEnabled: null }), TypeError);
	assert.throws(() => validatePeerPreferences({ ...samplePreferences(), remoteReviewSettingsEnabled: "true" }), TypeError);
	assert.throws(() => store.write(withoutViewer as unknown as PeerPreferences), TypeError);
	assert.equal(existsSync(preferencesPath(fixture)), false, "invalid input is never published");
	store.close();
});

const NETWORK_OPT_INS = [
	"bidirectionalSyncEnabled",
	"relayHostsEnabled",
	"allowHostRelay",
	"interSessionCommunicationEnabled",
] as const;

test("the Network opt-ins default Off and are absent from defaults-only documents (#788)", (t) => {
	for (const key of NETWORK_OPT_INS) assert.equal(DEFAULT_PEER_PREFERENCES[key], false, key);
	const fixture = createAgentDirFixture(t);
	const path = writeProtectedDocumentBytes(fixture, legacyDocumentText(), createPeerCoordinatorTestPolicy());
	const before = readFileSync(path);
	const store = openStore(fixture, createPeerCoordinatorTestPolicy());
	const read = store.read();
	assert.ok(read);
	for (const key of NETWORK_OPT_INS) assert.equal(read[key], false, `absent ${key} reads Off`);
	assert.deepEqual(readFileSync(path), before, "reading never rewrites the older document");
	// An unrelated save while every opt-in is Off keeps the older field set exactly.
	store.write({ ...read, bellEnabled: true });
	const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	assert.deepEqual(Object.keys(raw).sort(), ["autoReconnect", "bellEnabled", "destinations", "hosting", "version"]);
	store.close();
});

test("each Network opt-in round trips independently as a sparse explicit On (#788)", (t) => {
	const fixture = createAgentDirFixture(t);
	let store = openStore(fixture, createPeerCoordinatorTestPolicy());
	store.write(samplePreferences());
	const baseline = readFileSync(preferencesPath(fixture));
	for (const key of NETWORK_OPT_INS) {
		const current = store.read();
		assert.ok(current);
		store.write({ ...current, [key]: true });
		let raw = JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as Record<string, unknown>;
		assert.equal(raw[key], true, `${key} On is written`);
		for (const other of NETWORK_OPT_INS) {
			if (other !== key) assert.equal(Object.prototype.hasOwnProperty.call(raw, other), false, `${key} leaves ${other} absent`);
		}
		assert.equal(Object.prototype.hasOwnProperty.call(raw, "remoteReviewSettingsEnabled"), false);
		store.close();
		const reopened = openStore(fixture, createPeerCoordinatorTestPolicy());
		const restarted = reopened.read();
		assert.ok(restarted);
		assert.equal(restarted[key], true, `${key} On survives a fresh handle`);
		for (const other of NETWORK_OPT_INS) if (other !== key) assert.equal(restarted[other], false);
		reopened.write({ ...restarted, [key]: false });
		raw = JSON.parse(readFileSync(preferencesPath(fixture), "utf8")) as Record<string, unknown>;
		assert.equal(Object.prototype.hasOwnProperty.call(raw, key), false, `${key} Off returns to the sparse shape`);
		assert.deepEqual(readFileSync(preferencesPath(fixture)), baseline, "all Off is byte-identical to before");
		reopened.close();
		store = openStore(fixture, createPeerCoordinatorTestPolicy());
	}
	store.close();
});

test("all three Network opt-ins On round trip together (#788)", (t) => {
	const fixture = createAgentDirFixture(t);
	const store = openStore(fixture, createPeerCoordinatorTestPolicy());
	store.write({ ...samplePreferences(), bidirectionalSyncEnabled: true, relayHostsEnabled: true, allowHostRelay: true });
	store.close();
	const reopened = openStore(fixture, createPeerCoordinatorTestPolicy());
	const read = reopened.read();
	assert.ok(read);
	assert.deepEqual([read.bidirectionalSyncEnabled, read.relayHostsEnabled, read.allowHostRelay], [true, true, true]);
	assert.equal(read.remoteReviewSettingsEnabled, false, "no other opt-in is implied");
	assert.equal(read.interSessionCommunicationEnabled, false, "inter-session communication is never implied");
	reopened.close();
});

test("the inter-session communication opt-in mirrors allowHostRelay: Off by default, sparse On, strict read (#1020)", (t) => {
	assert.equal(DEFAULT_PEER_PREFERENCES.interSessionCommunicationEnabled, false);
	const fixture = createAgentDirFixture(t);
	// An explicit false in a document is a valid, Off value (never a refusal).
	const explicitOff = `${JSON.stringify({ ...JSON.parse(legacyDocumentText()), interSessionCommunicationEnabled: false })}\n`;
	const policy = createPeerProtectionTestPolicy();
	const path = writeProtectedDocumentBytes(fixture, explicitOff, policy);
	if (process.platform === "win32") {
		// Host mode bits say nothing about Windows privacy: the seeded
		// document and its directory are proven private for real.
		assertNativePrivate(preferencesDir(fixture), "dir");
		assertNativePrivate(path, "file");
	}
	let store = openStore(fixture, policy);
	const read = store.read();
	assert.ok(read);
	assert.equal(read.interSessionCommunicationEnabled, false);
	// Writing On persists exactly that one key and implies no other opt-in.
	store.write({ ...read, interSessionCommunicationEnabled: true });
	let raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	assert.equal(raw.interSessionCommunicationEnabled, true);
	for (const other of ["bidirectionalSyncEnabled", "relayHostsEnabled", "allowHostRelay", "remoteReviewSettingsEnabled"]) {
		assert.equal(Object.prototype.hasOwnProperty.call(raw, other), false, `${other} stays absent`);
	}
	store.close();
	store = openStore(fixture, policy);
	const restarted = store.read();
	assert.ok(restarted);
	assert.equal(restarted.interSessionCommunicationEnabled, true, "On survives a fresh handle");
	assert.equal(restarted.allowHostRelay, false);
	// Off is omitted rather than written as an explicit false.
	store.write({ ...restarted, interSessionCommunicationEnabled: false });
	raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	assert.equal(Object.prototype.hasOwnProperty.call(raw, "interSessionCommunicationEnabled"), false);
	assert.deepEqual(Object.keys(raw).sort(), ["autoReconnect", "bellEnabled", "destinations", "hosting", "version"]);
	store.close();
	// A present non-boolean refuses the whole document untouched. On
	// Windows this reuses the protected document proven above: each
	// scenario replaces only its bytes in place on the same inode, and
	// every refusing open re-runs the native checks recorded below.
	// POSIX builds a fresh raw fixture per scenario, unchanged.
	for (const value of ["true", null, 1, {}]) {
		const text = `${JSON.stringify({ ...JSON.parse(legacyDocumentText()), interSessionCommunicationEnabled: value })}\n`;
		const bad = process.platform === "win32" ? fixture : createAgentDirFixture(t);
		let badPath = preferencesPath(bad);
		if (process.platform === "win32") writeFileSync(badPath, text);
		else badPath = writeRawDocument(bad, text);
		const before = readFileSync(badPath);
		const badPolicy = createPeerProtectionTestPolicy();
		assert.throws(() => openStore(bad, badPolicy).close(), unavailableRefusal, JSON.stringify(value));
		assertChecksPassedBeforeDataRefusal(badPolicy, bad, badPath);
		assert.deepEqual(readFileSync(badPath), before);
	}
});

test("an older caller-built value without the Network opt-ins stays valid and Off (#788)", () => {
	// Exactly the pre-#788 in-memory shape: no new keys at all.
	const older: PeerPreferences = samplePreferences();
	for (const key of NETWORK_OPT_INS) assert.equal(Object.prototype.hasOwnProperty.call(older, key), false);
	const validated = validatePeerPreferences(older);
	for (const key of NETWORK_OPT_INS) assert.equal(validated[key], false);
	for (const key of NETWORK_OPT_INS) {
		for (const bad of ["true", null, 1]) {
			assert.throws(() => validatePeerPreferences({ ...older, [key]: bad }), TypeError, `${key} ${String(bad)}`);
		}
	}
});

test("a document with a malformed Network opt-in is refused untouched (#788)", (t) => {
	// Windows shares one genuinely protected fixture across all twelve
	// scenarios, proven private once and then replaced only in its bytes
	// in place per scenario; each refusing open passes the recorded
	// type checks first. POSIX keeps its raw fixture per scenario, unchanged.
	const shared = process.platform === "win32" ? createAgentDirFixture(t) : undefined;
	if (shared !== undefined) seedProtectedRefusalFixture(shared, legacyDocumentText());
	for (const key of NETWORK_OPT_INS) {
		for (const value of ["true", null, 0]) {
			const fixture = shared ?? createAgentDirFixture(t);
			const text = `${JSON.stringify({ ...JSON.parse(legacyDocumentText()), [key]: value })}\n`;
			let path = preferencesPath(fixture);
			if (shared !== undefined) writeFileSync(path, text);
			else path = writeRawDocument(fixture, text);
			const before = readFileSync(path);
			const policy = createPeerCoordinatorTestPolicy();
			assert.throws(() => {
				const store = openStore(fixture, policy);
				store.close();
			}, unavailableRefusal, `${key} ${JSON.stringify(value)}`);
			assertChecksPassedBeforeDataRefusal(policy, fixture, path);
			assert.deepEqual(readFileSync(path), before);
		}
	}
});
