/**
 * Focused fixtures for the protected peer state store tests (issue #480).
 *
 * `createPosixTestPolicy()` below is a REAL, test-only implementation of the shared
 * `PeerStatePermissionPolicy` seam: it inspects the actual file type, owner UID
 * and permission bits of the synthetic fixtures created by each test. It is NOT
 * the product platform policy and proves nothing about Windows ACL enforcement;
 * those cases belong to the platform/permissions task and its native fixture, or
 * opt in to `createPeerProtectionTestPolicy()`, which delegates to the genuine
 * platform policy on Windows and is this same POSIX policy everywhere else.
 */

import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";

export type PeerStatePolicyOperation =
	| "assertOwnerControlledDirectory"
	| "assertPrivateDirectory"
	| "protectCreatedDirectory"
	| "assertPrivateFile"
	| "protectCreatedFile";

export interface RecordedPolicyCall {
	readonly operation: PeerStatePolicyOperation;
	readonly path: string;
	/** Observed byte size for file operations; the store must protect before writing. */
	readonly size: number | undefined;
}

export interface PeerStateTestPolicy extends PeerStatePermissionPolicy {
	readonly calls: RecordedPolicyCall[];
	/** Injected refusal predicate; called after the real check passed. */
	fail: ((call: RecordedPolicyCall) => boolean) | null;
}

function refuse(): never {
	throw new Error("peer state protection refused");
}

function ownerUid(): number {
	const getuid = process.getuid;
	// On Windows there is no POSIX owner; this test policy refuses everything and
	// must never be presented as native Windows protection.
	if (typeof getuid !== "function") refuse();
	return getuid.call(process);
}

function requireRealDirectory(path: string, expectedUid: number): Stats {
	const stats = lstatSync(path);
	if (stats.isSymbolicLink() || !stats.isDirectory()) refuse();
	if (stats.uid !== expectedUid) refuse();
	return stats;
}

function requireRealFile(path: string, expectedUid: number): Stats {
	const stats = lstatSync(path);
	if (stats.isSymbolicLink() || !stats.isFile()) refuse();
	if (stats.uid !== expectedUid) refuse();
	return stats;
}

/**
 * Real POSIX policy used only by focused tests. `ownerUid` may be overridden to
 * exercise the ownership branch against a synthetic expected account.
 */
export function createPosixTestPolicy(options: { ownerUid?: number } = {}): PeerStateTestPolicy {
	const expectedUid = options.ownerUid ?? ownerUid();
	const calls: RecordedPolicyCall[] = [];
	const policy: PeerStateTestPolicy = {
		calls,
		fail: null,
		assertOwnerControlledDirectory(path) {
			const stats = requireRealDirectory(path, expectedUid);
			if ((stats.mode & 0o022) !== 0) refuse();
			record({ operation: "assertOwnerControlledDirectory", path, size: undefined });
		},
		assertPrivateDirectory(path) {
			const stats = requireRealDirectory(path, expectedUid);
			const mode = stats.mode & 0o777;
			if ((mode & 0o077) !== 0 || (mode & 0o700) !== 0o700) refuse();
			record({ operation: "assertPrivateDirectory", path, size: undefined });
		},
		protectCreatedDirectory(path) {
			requireRealDirectory(path, expectedUid);
			chmodSync(path, 0o700);
			const stats = requireRealDirectory(path, expectedUid);
			if ((stats.mode & 0o777) !== 0o700) refuse();
			record({ operation: "protectCreatedDirectory", path, size: undefined });
		},
		assertPrivateFile(path) {
			const stats = requireRealFile(path, expectedUid);
			const mode = stats.mode & 0o777;
			if ((mode & 0o077) !== 0 || (mode & 0o600) !== 0o600) refuse();
			record({ operation: "assertPrivateFile", path, size: stats.size });
		},
		protectCreatedFile(path) {
			const before = requireRealFile(path, expectedUid);
			// Ownership receipt only: this fresh object must still be empty.
			chmodSync(path, 0o600);
			const stats = requireRealFile(path, expectedUid);
			if ((stats.mode & 0o777) !== 0o600) refuse();
			record({ operation: "protectCreatedFile", path, size: before.size });
		},
	};

	function record(call: RecordedPolicyCall): void {
		calls.push(call);
		if (policy.fail !== null && policy.fail(call)) refuse();
	}

	return policy;
}

/**
 * Shared recording policy for the injected protection seam (issue #833).
 *
 * POSIX keeps the existing real `createPosixTestPolicy()` unchanged. On
 * Windows the store under test receives the genuine
 * `createPeerStatePermissionPolicy()`: every one of the five mandatory
 * operations performs its real native check or protection FIRST, and only
 * then records the call with the same `.calls`/`.fail` contract and injects
 * the test's refusal as the exact same error the POSIX fixture throws. The
 * recorded `protectCreatedFile` size is the file's before-protection size,
 * and `assertPrivateFile` records the real size of the verified private
 * file, so pre-write protection stays provable natively. A native refusal
 * records nothing, exactly like a POSIX refusal. Every other native policy
 * capability is forwarded unchanged with the native policy as the method
 * receiver.
 */
export function createPeerProtectionTestPolicy(): PeerStateTestPolicy {
	if (process.platform !== "win32") return createPosixTestPolicy();
	const native = createPeerStatePermissionPolicy();
	const calls: RecordedPolicyCall[] = [];
	const wrapper: PeerStateTestPolicy = {
		calls,
		fail: null,
		assertOwnerControlledDirectory(path) {
			native.assertOwnerControlledDirectory(path);
			record({ operation: "assertOwnerControlledDirectory", path, size: undefined });
		},
		assertPrivateDirectory(path) {
			native.assertPrivateDirectory(path);
			record({ operation: "assertPrivateDirectory", path, size: undefined });
		},
		protectCreatedDirectory(path) {
			native.protectCreatedDirectory(path);
			record({ operation: "protectCreatedDirectory", path, size: undefined });
		},
		assertPrivateFile(path) {
			native.assertPrivateFile(path);
			// The native ACL proof passed; record the real protected size.
			record({ operation: "assertPrivateFile", path, size: lstatSync(path).size });
		},
		protectCreatedFile(path) {
			// Before-protection size: the store writes no secret byte until
			// this call returns, so a recorded size of zero proves the real
			// native protection ran against the still-empty temporary.
			const beforeSize = lstatSync(path).size;
			native.protectCreatedFile(path);
			record({ operation: "protectCreatedFile", path, size: beforeSize });
		},
	};
	function record(call: RecordedPolicyCall): void {
		calls.push(call);
		if (wrapper.fail !== null && wrapper.fail(call)) throw new Error("peer state protection refused");
	}
	for (const key of Object.keys(native)) {
		if (key in wrapper) continue;
		const method = (native as unknown as Record<string, unknown>)[key];
		if (typeof method !== "function") continue;
		(wrapper as unknown as Record<string, unknown>)[key] = (...args: unknown[]): unknown =>
			(method as (...rest: unknown[]) => unknown).call(native, ...args);
	}
	return wrapper;
}

let nativePeerProtection = false;

/**
 * Run one case with the genuine Windows protection policy behind every
 * {@link createPeerCoordinatorTestPolicy}. Call it first in the case. The
 * top-level cases of a file run one after another, so it reaches no other case.
 */
export function useNativePeerProtection(t: { after(fn: () => void): void }): void {
	nativePeerProtection = true;
	t.after(() => { nativePeerProtection = false; });
}

/**
 * Permission seam for tests above the stores: pairing, consent, routing, and
 * roster behaviour of whole coordinators.
 *
 * Each native check starts a PowerShell child, and one coordinator pair makes
 * about fifty of them, so on Windows this policy checks the real object type and
 * records or refuses exactly like {@link createPeerProtectionTestPolicy}, but
 * does not prove its ACL, and it replaces documents with an ordinary rename. It
 * says nothing about Windows protection. That is proved on real NTFS objects by the store and permission suites
 * (`session-host-peer-state-permissions-windows-native`,
 * `session-host-network-peer-state-default`,
 * `session-host-network-peer-preferences-store`,
 * `session-host-network-peer-stores-windows-live-replacement`) and, for two
 * complete coordinators, by the paired remote New case in `session-host-main`.
 * A case that calls {@link useNativePeerProtection} gets the native policy here
 * too; every coordinator case Windows CI schedules for that proof does.
 */
export function createPeerCoordinatorTestPolicy(): PeerStateTestPolicy {
	if (process.platform !== "win32") return createPosixTestPolicy();
	if (nativePeerProtection) return createPeerProtectionTestPolicy();
	const calls: RecordedPolicyCall[] = [];
	const check = (operation: PeerStatePolicyOperation, kind: "directory" | "file") => (path: string): void => {
		const stats = lstatSync(path);
		if (stats.isSymbolicLink() || !(kind === "directory" ? stats.isDirectory() : stats.isFile())) refuse();
		const call = { operation, path, size: kind === "file" ? stats.size : undefined };
		calls.push(call);
		if (policy.fail !== null && policy.fail(call)) refuse();
	};
	const policy: PeerStateTestPolicy = {
		calls,
		fail: null,
		assertOwnerControlledDirectory: check("assertOwnerControlledDirectory", "directory"),
		assertPrivateDirectory: check("assertPrivateDirectory", "directory"),
		protectCreatedDirectory: check("protectCreatedDirectory", "directory"),
		assertPrivateFile: check("assertPrivateFile", "file"),
		protectCreatedFile: check("protectCreatedFile", "file"),
		replaceExistingFile(request) {
			renameSync(join(request.directory, request.sourceName), join(request.directory, request.destinationName));
			return true;
		},
	};
	return policy;
}

export interface AgentDirFixture {
	readonly root: string;
	/** Lexical agent directory path (may contain platform symlinked parents). */
	readonly agentDir: string;
	/** Canonical real agent directory, matching what the store uses. */
	readonly canonicalAgentDir: string;
	readonly sessionHostDir: string;
	readonly peersDir: string;
	readonly statePath: string;
}

/** Synthetic, positively owned agent directory; removed by the test's finalizer. */
export function createAgentDirFixture(t: TestContext): AgentDirFixture {
	const root = mkdtempSync(join(tmpdir(), "prg-peer-state-"));
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
	});
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { mode: 0o700 });
	const canonicalAgentDir = realpathSync(agentDir);
	const sessionHostDir = join(canonicalAgentDir, "session-host");
	return {
		root,
		agentDir,
		canonicalAgentDir,
		sessionHostDir,
		peersDir: join(sessionHostDir, "peers"),
		statePath: join(sessionHostDir, "peers", "state.json"),
	};
}
