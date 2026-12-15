/**
 * Focused portable tests for the awaited Windows helper round trip and the
 * async native-artifact policy surface (issue #1055).
 *
 * Every case here drives the real policy code through the injected
 * `resolveExecutable` / `execute` / `executeAsync` seams with canned helper
 * JSON — no real PowerShell is ever spawned, so the file runs unchanged on
 * Linux and Windows. The only real children are the deliberately harmless
 * `process.execPath` probes of the production async executor's own bounds.
 * The fixtures are recorded security-descriptor observations, not native NTFS
 * evidence; the native proof lives in the dedicated Windows native suite.
 */
import assert from "node:assert/strict";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { win32 } from "node:path";
import test from "node:test";
import { isPeerTransportError } from "../src/session-host/network/index";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { WindowsArtifactCreatedButUnverifiedError } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import { peerStorageRefusalDetail } from "../src/session-host/network/peer-storage-diagnostics";
import {
	productionWindowsAclExecutorAsync,
	type WindowsAclAceEvidence,
	type WindowsAclAsyncExecutor,
	type WindowsAclChildResult,
	type WindowsAclEvidence,
	type WindowsAclExecutor,
	type WindowsAclSpawnOptions,
} from "../src/session-host/network/peer-state-windows-permissions";

const FIXED_MESSAGE = "injected peer trust store failed";
const FAKE_EXECUTABLE = "/opt/fake-system/powershell.exe";
const ARTIFACT_PREFIX = "artifact-";
const CURRENT = "S-1-5-21-1111-2222-3333-1001";
const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
const FULL_CONTROL = 0x1000_0000;
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;

/* ------------------------------------------------------------------ *
 * Descriptor fixtures (the recorded-evidence shape the helper emits).
 * ------------------------------------------------------------------ */

function ace(sid: string, rights: number, overrides: Partial<WindowsAclAceEvidence> = {}): WindowsAclAceEvidence {
	return { sid, aceType: "allow", rights, inherit: 3, propagate: 0, inherited: false, ...overrides };
}

function evidence(overrides: Partial<WindowsAclEvidence> = {}): WindowsAclEvidence {
	const base: WindowsAclEvidence = {
		isDirectory: true,
		isReparsePoint: false,
		entryCount: 0,
		fileLength: 0,
		ownerSid: CURRENT,
		daclPresent: true,
		daclProtected: true,
		daclAceCount: 0,
		daclAllowCount: 0,
		daclDenyCount: 0,
		daclOtherCount: 0,
		aces: [
			ace(CURRENT, FULL_CONTROL),
			ace(SYSTEM, FULL_CONTROL, { inherited: true }),
			ace(ADMINISTRATORS, FULL_CONTROL, { inherited: true }),
		],
		parentExists: true,
		parentIsReparsePoint: false,
		...overrides,
	};
	const deny = base.aces.filter((entry) => entry.aceType === "deny").length;
	return {
		...base,
		daclAceCount: overrides.daclAceCount ?? base.aces.length,
		daclAllowCount: overrides.daclAllowCount ?? base.aces.length - deny,
		daclDenyCount: overrides.daclDenyCount ?? deny,
		daclOtherCount: overrides.daclOtherCount ?? 0,
	};
}

const PRIVATE_DIR = evidence();
const PRIVATE_FILE = evidence({ isDirectory: false, entryCount: -1, fileLength: 0 });
const FOREIGN_OWNER_DIR = evidence({ ownerSid: SYSTEM });
const FOREIGN_OWNER_FILE = evidence({ isDirectory: false, entryCount: -1, ownerSid: SYSTEM });
/**
 * A raw DACL reporting one unmodellable ACE type beyond the enumerated allow
 * entries: the shape parses, but the enumeration is incomplete, so the
 * classification — not the parser — refuses it.
 */
const UNPROVABLE_ACES = [
	ace(CURRENT, FULL_CONTROL),
	ace(SYSTEM, FULL_CONTROL, { inherited: true }),
	ace(ADMINISTRATORS, FULL_CONTROL, { inherited: true }),
	ace("S-1-5-21-9999-1000-1001", FULL_CONTROL),
];
const UNPROVABLE_DIR = evidence({ aces: UNPROVABLE_ACES, daclAceCount: 4, daclAllowCount: 3, daclDenyCount: 0, daclOtherCount: 1 });
const UNPROVABLE_FILE = evidence({ isDirectory: false, entryCount: -1, aces: UNPROVABLE_ACES, daclAceCount: 4, daclAllowCount: 3, daclDenyCount: 0, daclOtherCount: 1 });

function helperSuccess(fixture: WindowsAclEvidence): WindowsAclChildResult {
	return { status: 0, stdout: JSON.stringify({ v: 1, ok: true, currentSid: CURRENT, evidence: fixture }) };
}

function helperSuccessWithIdentity(fixture: WindowsAclEvidence, identity: { dev: bigint; ino: bigint }): WindowsAclChildResult {
	return {
		status: 0,
		stdout: JSON.stringify({
			v: 1,
			ok: true,
			currentSid: CURRENT,
			evidence: fixture,
			identity: { ino: String(identity.ino), volume: String(identity.dev) },
		}),
	};
}

/* ------------------------------------------------------------------ *
 * The shared sync/async comparison harness.
 * ------------------------------------------------------------------ */

interface HelperRequest {
	v: number;
	op: string;
	path: string;
	kind?: string;
	name?: string;
	artifact?: { dev: string; ino: string };
	file?: { dev: string; ino: string };
}

interface RecordedCall {
	file: string;
	args: readonly string[];
	options: WindowsAclSpawnOptions;
	request: HelperRequest;
}

interface ScenarioState {
	readonly root: string;
	readonly prefix: string;
	/** Real objects this run's fake helper created, so a failed run still cleans up. */
	readonly createdPaths: string[];
}

interface Scenario {
	name: string;
	respond(request: HelperRequest, state: ScenarioState): WindowsAclChildResult;
	sync(policy: PeerStatePermissionPolicy, state: ScenarioState): unknown;
	async(policy: PeerStatePermissionPolicy, state: ScenarioState): unknown;
}

type Outcome =
	| { readonly kind: "accepted"; readonly value: string }
	| { readonly kind: "refused"; readonly reason: string | undefined }
	| { readonly kind: "unverified"; readonly artifactPath: string };

function recordCall(record: RecordedCall[], file: string, args: readonly string[], options: WindowsAclSpawnOptions): HelperRequest {
	const request = JSON.parse(options.input) as HelperRequest;
	record.push({ file, args, options, request });
	return request;
}

/**
 * The recorded call with the per-run random data removed (the artifact UUID and
 * the helper-reported inode identity), so a sync run and an async run of the
 * same scenario must agree exactly on everything else: the executable, the
 * fixed argv, the bounds, the environment, and every request field.
 */
function normalizedCall(call: RecordedCall, root: string): Record<string, unknown> {
	const { path: requestPath, artifact, file, ...fields } = call.request;
	return {
		file: call.file,
		args: [...call.args],
		timeoutMs: call.options.timeoutMs,
		maxBufferBytes: call.options.maxBufferBytes,
		cwd: call.options.cwd,
		env: { ...call.options.env },
		request: {
			...fields,
			path: requestPath.split(root).join("<root>").replace(UUID_PATTERN, "<uuid>"),
			...(artifact === undefined ? {} : { artifact: "<identity>" }),
			...(file === undefined ? {} : { file: "<identity>" }),
		},
	};
}

function outcomeOf(error: unknown): Outcome {
	if (error instanceof WindowsArtifactCreatedButUnverifiedError) {
		const marker = error.artifactPath.lastIndexOf(ARTIFACT_PREFIX);
		const tail = marker >= 0 ? error.artifactPath.slice(marker) : "";
		return { kind: "unverified", artifactPath: tail.length > 0 ? tail.replace(UUID_PATTERN, "<uuid>") : "<path>" };
	}
	assert.ok(error instanceof Error && isPeerTransportError(error), `expected the fixed refusal, got ${String(error)}`);
	assert.equal(error.code, "TRUST_STORE_FAILED");
	assert.equal(error.message, FIXED_MESSAGE);
	const stack = `${error.message} ${error.stack ?? ""}`;
	assert.ok(!/EACCES|EPERM|ENOENT|ENOTDIR|S-1-|powershell|PRG_NATIVE_ARTIFACT_CREATED/u.test(stack), "raw native diagnostic leaked into the refusal");
	return { kind: "refused", reason: peerStorageRefusalDetail(error)?.reason };
}

function describeValue(value: unknown): string {
	if (typeof value === "number") return Number.isInteger(value) && value > 0 ? "descriptor" : String(value);
	if (typeof value === "string") return value;
	if (typeof value === "object" && value !== null && "path" in value) return "receipt";
	return String(value);
}

async function captureOutcome(run: () => unknown): Promise<Outcome> {
	try {
		return { kind: "accepted", value: describeValue(await run()) };
	} catch (error) {
		return outcomeOf(error);
	}
}

interface ScenarioRun {
	readonly calls: Record<string, unknown>[];
	readonly outcome: Outcome;
}

async function runScenario(scenario: Scenario, mode: "sync" | "async"): Promise<ScenarioRun> {
	const root = mkdtempSync(path.join(tmpdir(), "prg-peer-async-"));
	const state: ScenarioState = { root, prefix: path.join(root, ARTIFACT_PREFIX), createdPaths: [] };
	try {
		const record: RecordedCall[] = [];
		const respond = scenario.respond;
		const execute: WindowsAclExecutor = (file, args, options) => respond(recordCall(record, file, args, options), state);
		const executeAsync: WindowsAclAsyncExecutor = async (file, args, options) => {
			await new Promise<void>((resolve) => setImmediate(resolve));
			return respond(recordCall(record, file, args, options), state);
		};
		const policy = createPeerStatePermissionPolicy({
			platform: "win32",
			windows: mode === "async"
				? { resolveExecutable: () => FAKE_EXECUTABLE, executeAsync }
				: { resolveExecutable: () => FAKE_EXECUTABLE, execute },
		});
		const outcome = await captureOutcome(() => (mode === "async" ? scenario.async : scenario.sync)(policy, state));
		return { calls: record.map((call) => normalizedCall(call, root)), outcome };
	} finally {
		// A POSIX `win32.join` child path is a cwd-relative filename outside the
		// temp root, so remove every recorded object even after a failed run.
		for (const leftover of state.createdPaths) {
			try {
				unlinkSync(leftover);
			} catch { /* A directory, already removed, or never created. */ }
		}
		rmSync(root, { recursive: true, force: true });
	}
}

/** Run the scenario through both seams and prove the two paths cannot drift. */
async function compareSyncAsync(scenario: Scenario): Promise<ScenarioRun> {
	const syncRun = await runScenario(scenario, "sync");
	const asyncRun = await runScenario(scenario, "async");
	assert.ok(syncRun.calls.length > 0, `${scenario.name}: the scenario must actually reach the helper`);
	assert.deepEqual(asyncRun.calls, syncRun.calls, `${scenario.name}: the async members must send the identical request sequence and spawn parameters`);
	assert.deepEqual(asyncRun.outcome, syncRun.outcome, `${scenario.name}: the async members must accept or refuse identically`);
	return syncRun;
}

/** Collect the fixed refusal reason (or outcome class) of each sequential call. */
async function refusalSequence(calls: Array<() => unknown>): Promise<string> {
	const reasons: string[] = [];
	for (const call of calls) {
		try {
			await call();
			reasons.push("accepted");
		} catch (error) {
			const outcome = outcomeOf(error);
			reasons.push(outcome.kind === "refused" ? outcome.reason ?? "?" : outcome.kind);
		}
	}
	return reasons.join(",");
}

function identityOf(target: string): { dev: bigint; ino: bigint } {
	const stat = lstatSync(target, { bigint: true });
	return { dev: stat.dev, ino: stat.ino };
}

const IDENTITY = { dev: 7n, ino: 11n };
const ARTIFACT_DIR = "C:\\agent\\artifact";
const ARTIFACT_FILE = "C:\\agent\\artifact\\boot.json";
const EXECUTABLE = "C:\\agent\\bin\\claude.exe";
const RECEIPT_METHODS = ["createPrivateFile", "createPrivateFileAsync", "removeFile", "removeFileAsync", "removeEmpty", "removeEmptyAsync"] as const;

function assertFullReceipt(receipt: object): void {
	for (const method of RECEIPT_METHODS) {
		assert.equal(typeof (receipt as unknown as Record<string, unknown>)[method], "function", method);
	}
}

/* ------------------------------------------------------------------ *
 * Scenario: the full success flow, sync versus async.
 * ------------------------------------------------------------------ */

const fullSuccessScenario: Scenario = {
	name: "create, createPrivateFile, removeFile, removeEmpty",
	respond(request, state) {
		switch (request.op) {
			case "create": {
				// The fake helper really creates the object so the policy's own
				// lstat identity check runs against a real inode on any host.
				mkdirSync(request.path);
				state.createdPaths.push(request.path);
				return helperSuccessWithIdentity(PRIVATE_DIR, identityOf(request.path));
			}
			case "create-child": {
				const childPath = win32.join(request.path, request.name ?? "");
				writeFileSync(childPath, "");
				state.createdPaths.push(childPath);
				return helperSuccessWithIdentity(PRIVATE_FILE, identityOf(childPath));
			}
			case "remove-file":
				// The fake helper removes exactly what it created, including the
				// POSIX cwd-relative spelling of the win32-joined child path.
				unlinkSync(win32.join(request.path, request.name ?? ""));
				return { status: 0, stdout: "" };
			case "remove":
				rmdirSync(request.path);
				return { status: 0, stdout: "" };
			default:
				return { status: 0, stdout: "" };
		}
	},
	sync(policy, state) {
		const receipt = policy.createPrivateArtifactDirectory!(state.prefix);
		assertFullReceipt(receipt);
		const fd = receipt.createPrivateFile("boot.json");
		closeSync(fd);
		receipt.removeFile("boot.json", identityOf(win32.join(receipt.path, "boot.json")));
		receipt.removeEmpty();
		return "full";
	},
	async: async (policy, state) => {
		const receipt = await policy.createPrivateArtifactDirectoryAsync!(state.prefix);
		assertFullReceipt(receipt);
		const fd = await receipt.createPrivateFileAsync("boot.json");
		closeSync(fd);
		await receipt.removeFileAsync("boot.json", identityOf(win32.join(receipt.path, "boot.json")));
		await receipt.removeEmptyAsync();
		return "full";
	},
};

test("Windows fixtures: the async artifact receipt performs the identical success flow with the identical request sequence", async () => {
	const syncRun = await compareSyncAsync(fullSuccessScenario);
	const requestOf = (call: Record<string, unknown>): HelperRequest => call.request as HelperRequest;
	assert.deepEqual(syncRun.calls.map((call) => requestOf(call).op), ["create", "create-child", "remove-file", "remove"]);
	assert.equal(requestOf(syncRun.calls[0] ?? {}).kind, "dir");
	assert.equal(requestOf(syncRun.calls[1] ?? {}).kind, "dir");
	assert.equal(requestOf(syncRun.calls[1] ?? {}).name, "boot.json");
	assert.equal(typeof requestOf(syncRun.calls[1] ?? {}).artifact, "string", "the child request carries the root identity");
});

/* ------------------------------------------------------------------ *
 * Scenario: protect/assert artifact members, success.
 * ------------------------------------------------------------------ */

const protectAssertScenario: Scenario = {
	name: "protect and assert artifact members plus the executable proof",
	respond(request) {
		if (request.op !== "protect" && request.op !== "inspect") return { status: 3, stdout: "" };
		return helperSuccess(request.kind === "dir" ? PRIVATE_DIR : PRIVATE_FILE);
	},
	sync(policy) {
		policy.protectCreatedArtifactDirectory!(ARTIFACT_DIR, IDENTITY);
		policy.protectCreatedArtifactFile!(ARTIFACT_FILE, IDENTITY);
		policy.assertPrivateArtifactDirectory!(ARTIFACT_DIR, IDENTITY);
		policy.assertPrivateArtifactFile!(ARTIFACT_FILE, IDENTITY);
		policy.assertProtectedExecutable!(EXECUTABLE);
		return "accepted";
	},
	async: async (policy) => {
		await policy.protectCreatedArtifactDirectoryAsync!(ARTIFACT_DIR, IDENTITY);
		await policy.protectCreatedArtifactFileAsync!(ARTIFACT_FILE, IDENTITY);
		await policy.assertPrivateArtifactDirectoryAsync!(ARTIFACT_DIR, IDENTITY);
		await policy.assertPrivateArtifactFileAsync!(ARTIFACT_FILE, IDENTITY);
		await policy.assertProtectedExecutableAsync!(EXECUTABLE);
		return "accepted";
	},
};

test("Windows fixtures: the async protect/assert artifact members accept the same proofs with the same requests", async () => {
	const syncRun = await compareSyncAsync(protectAssertScenario);
	assert.deepEqual(syncRun.calls.map((call) => {
		const request = call.request as HelperRequest;
		return `${request.op}:${request.kind ?? "-"}:${request.path}`;
	}), [
		`protect:dir:${ARTIFACT_DIR}`,
		`protect:file:${ARTIFACT_FILE}`,
		`inspect:dir:${ARTIFACT_DIR}`,
		`inspect:file:${ARTIFACT_FILE}`,
		`inspect:-:${EXECUTABLE}`,
	]);
	assert.equal(syncRun.outcome.kind, "accepted");
});

/* ------------------------------------------------------------------ *
 * Scenarios: refusal classes, sync versus async.
 * ------------------------------------------------------------------ */

function artifactMemberSequence(policy: PeerStatePermissionPolicy, prefix: string, asyncMembers: boolean): Array<() => unknown> {
	return asyncMembers
		? [
			() => policy.assertPrivateArtifactDirectoryAsync!(ARTIFACT_DIR, IDENTITY),
			() => policy.protectCreatedArtifactFileAsync!(ARTIFACT_FILE, IDENTITY),
			() => policy.assertProtectedExecutableAsync!(EXECUTABLE),
			() => policy.createPrivateArtifactDirectoryAsync!(prefix),
		]
		: [
			() => policy.assertPrivateArtifactDirectory!(ARTIFACT_DIR, IDENTITY),
			() => policy.protectCreatedArtifactFile!(ARTIFACT_FILE, IDENTITY),
			() => policy.assertProtectedExecutable!(EXECUTABLE),
			() => policy.createPrivateArtifactDirectory!(prefix),
		];
}

function uniformResponseScenario(name: string, respond: (request: HelperRequest) => WindowsAclChildResult): Scenario {
	return {
		name,
		respond: (request) => respond(request),
		sync(policy, state) {
			return refusalSequence(artifactMemberSequence(policy, state.prefix, false));
		},
		async: async (policy, state) => refusalSequence(artifactMemberSequence(policy, state.prefix, true)),
	};
}

test("Windows fixtures: the async members refuse every helper exit class with the identical fixed reason", async () => {
	const expected: Record<number, string> = {
		3: "protection-unsupported,protection-unsupported,protection-unsupported,protection-unsupported",
		4: "changed,changed,changed,changed",
		5: "changed,changed,changed,changed",
		6: "unreadable,unreadable,unreadable,unreadable",
	};
	for (const status of [3, 4, 5, 6]) {
		const scenario = uniformResponseScenario(`helper exit ${status}`, () => ({ status, stdout: "" }));
		const syncRun = await compareSyncAsync(scenario);
		assert.equal(syncRun.outcome.kind, "accepted", `helper exit ${status}`);
		assert.equal((syncRun.outcome as { value: string }).value, expected[status], `helper exit ${status}`);
	}
});

test("Windows fixtures: malformed helper output is refused identically by the async members", async () => {
	const syncRun = await compareSyncAsync(uniformResponseScenario("malformed stdout", () => ({ status: 0, stdout: "Access is denied" })));
	assert.equal((syncRun.outcome as { value: string }).value, "protection-unsupported,protection-unsupported,protection-unsupported,protection-unsupported");
});

test("Windows fixtures: unprovable evidence is refused identically by the async members", async () => {
	const scenario = uniformResponseScenario("unprovable evidence", (request) => {
		if (request.op === "create") return helperSuccess(UNPROVABLE_DIR);
		if (request.kind === "dir") return helperSuccess(UNPROVABLE_DIR);
		return helperSuccess(UNPROVABLE_FILE);
	});
	const syncRun = await compareSyncAsync(scenario);
	// The create member reports the created-but-unverified leftover exactly as
	// the sync member does; the read-only members carry the fixed reason.
	assert.equal((syncRun.outcome as { value: string }).value, "protection-unsupported,protection-unsupported,protection-unsupported,unverified");
});

function createdScenario(name: string, createResponse: WindowsAclChildResult, removeResponse: WindowsAclChildResult): Scenario {
	return {
		name,
		respond(request) {
			if (request.op === "create") return createResponse;
			if (request.op === "remove") return removeResponse;
			return { status: 3, stdout: "" };
		},
		sync(policy, state) {
			policy.createPrivateArtifactDirectory!(state.prefix);
			return "accepted";
		},
		async: async (policy, state) => {
			await policy.createPrivateArtifactDirectoryAsync!(state.prefix);
			return "accepted";
		},
	};
}

test("Windows fixtures: created-but-unverified is reported identically with and without a successful cleanup", async () => {
	for (const [name, createResponse, removeResponse, expectedOutcome, expectedCalls] of [
		["no cleanup identity", helperSuccess(FOREIGN_OWNER_DIR), { status: 0, stdout: "" },
			{ kind: "unverified", artifactPath: `${ARTIFACT_PREFIX}<uuid>` }, "create"],
		["cleanup fails", helperSuccessWithIdentity(FOREIGN_OWNER_DIR, IDENTITY), { status: 6, stdout: "" },
			{ kind: "unverified", artifactPath: `${ARTIFACT_PREFIX}<uuid>` }, "create,remove"],
		["cleanup succeeds", helperSuccessWithIdentity(FOREIGN_OWNER_DIR, IDENTITY), { status: 0, stdout: "" },
			{ kind: "refused", reason: "foreign-owner" }, "create,remove"],
		["created marker with killed child", { status: null, stdout: "PRG_NATIVE_ARTIFACT_CREATED:" }, { status: 0, stdout: "" },
			{ kind: "unverified", artifactPath: `${ARTIFACT_PREFIX}<uuid>` }, "create"],
	] as Array<[string, WindowsAclChildResult, WindowsAclChildResult, Outcome, string]>) {
		const scenario = createdScenario(`created-but-unverified: ${name}`, createResponse, removeResponse);
		const syncRun = await compareSyncAsync(scenario);
		assert.deepEqual(syncRun.outcome, expectedOutcome, name);
		const ops = syncRun.calls.map((call) => (call.request as HelperRequest).op).join(",");
		assert.equal(ops, expectedCalls, name);
	}
});

test("Windows fixtures: a created child file is refused identically with and without a successful cleanup", async () => {
	for (const [name, childResponse, removeStatus, expectedKind, expectedOps] of [
		["cleanup succeeds", helperSuccessWithIdentity(FOREIGN_OWNER_FILE, IDENTITY), 0, "refused", "create,create-child,remove-file"],
		["cleanup fails", helperSuccessWithIdentity(FOREIGN_OWNER_FILE, IDENTITY), 6, "unverified", "create,create-child,remove-file"],
		["created marker with killed child", { status: null, stdout: "PRG_NATIVE_ARTIFACT_CREATED:" }, 0, "unverified", "create,create-child"],
	] as Array<[string, WindowsAclChildResult, number, Outcome["kind"], string]>) {
		const syncRun = await compareSyncAsync({
			name: `child file: ${name}`,
			respond(request) {
				if (request.op === "create") {
					mkdirSync(request.path);
					return helperSuccessWithIdentity(PRIVATE_DIR, identityOf(request.path));
				}
				if (request.op === "create-child") return childResponse;
				return { status: removeStatus, stdout: "" };
			},
			sync: (policy, state) => policy.createPrivateArtifactDirectory!(state.prefix).createPrivateFile("boot.json"),
			async: async (policy, state) => (await policy.createPrivateArtifactDirectoryAsync!(state.prefix)).createPrivateFileAsync("boot.json"),
		});
		assert.equal(syncRun.outcome.kind, expectedKind, name);
		assert.equal(syncRun.calls.map((call) => (call.request as HelperRequest).op).join(","), expectedOps, name);
	}
});

/* ------------------------------------------------------------------ *
 * The awaited round trip keeps the event loop running.
 * ------------------------------------------------------------------ */

test("the async round trip does not block the event loop while the helper child runs", async () => {
	const helperDelayMs = 300;
	const record: RecordedCall[] = [];
	const policy = createPeerStatePermissionPolicy({
		platform: "win32",
		windows: {
			resolveExecutable: () => FAKE_EXECUTABLE,
			executeAsync: async (file, args, options) => {
				recordCall(record, file, args, options);
				await new Promise<void>((resolve) => setTimeout(resolve, helperDelayMs));
				return helperSuccess(PRIVATE_DIR);
			},
		},
	});
	let ticks = 0;
	const ticker = setInterval(() => { ticks += 1; }, 20);
	let unrelatedSettledAt = 0;
	const unrelated = new Promise<void>((resolve) => setTimeout(() => { unrelatedSettledAt = Date.now(); resolve(); }, 40));
	const started = Date.now();
	try {
		await policy.assertPrivateArtifactDirectoryAsync!(ARTIFACT_DIR, IDENTITY);
	} finally {
		clearInterval(ticker);
	}
	const settledAt = Date.now();
	await unrelated;
	assert.equal(record.length, 1, "exactly one awaited helper round trip");
	assert.ok(settledAt - started >= helperDelayMs - 30, `the helper round trip must still have run (elapsed ${settledAt - started}ms)`);
	assert.ok(ticks >= 5, `the event loop must keep servicing timers while the helper child runs (ticks=${ticks})`);
	assert.ok(unrelatedSettledAt > started && unrelatedSettledAt < settledAt, "an unrelated promise must settle while the policy call is pending");
});

/* ------------------------------------------------------------------ *
 * The production async executor, exercised with real but harmless
 * `process.execPath` children (never PowerShell).
 * ------------------------------------------------------------------ */

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

function executorOptions(overrides: Partial<WindowsAclSpawnOptions> = {}): WindowsAclSpawnOptions {
	return {
		input: "async-executor-probe-request",
		timeoutMs: 5_000,
		maxBufferBytes: 64 * 1024,
		cwd: process.cwd(),
		env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1" },
		...overrides,
	};
}

async function assertNoChildRemains(pid: number): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		await sleep(20);
	}
	assert.fail(`the helper child ${pid} is still running after settlement`);
}

test("the production async executor returns status and UTF-8 stdout on a normal exit and delivers the stdin request", async () => {
	const result = await productionWindowsAclExecutorAsync(
		process.execPath,
		["-e", "process.stdout.write(require('node:fs').readFileSync(0, 'utf8') + '\\u00e9')"],
		executorOptions(),
	);
	assert.equal(result.status, 0);
	assert.equal(result.stdout, "async-executor-probe-request\u00e9");
});

test("the production async executor kills a hung child at the timeout bound and resolves status null", async () => {
	// Long enough for a loaded host to start Node and report the pid first.
	const timeoutMs = 2_000;
	const started = Date.now();
	const result = await productionWindowsAclExecutorAsync(
		process.execPath,
		["-e", "process.stdout.write(String(process.pid)); setTimeout(() => {}, 120000)"],
		executorOptions({ timeoutMs }),
	);
	const elapsed = Date.now() - started;
	assert.equal(result.status, null);
	assert.ok(elapsed >= timeoutMs - 30 && elapsed < 30_000, `the kill must happen at the bound (elapsed ${elapsed}ms)`);
	const pid = Number(result.stdout);
	assert.ok(Number.isSafeInteger(pid) && pid > 0, `the child must report its pid (stdout ${JSON.stringify(result.stdout)})`);
	await assertNoChildRemains(pid);
});

test("the production async executor kills a child at the stdout bound and resolves status null", async () => {
	const maxBufferBytes = 1_024;
	const pidRoot = mkdtempSync(path.join(tmpdir(), "prg-peer-async-pid-"));
	try {
		const pidFile = path.join(pidRoot, "child.pid");
		const result = await productionWindowsAclExecutorAsync(
			process.execPath,
			["-e", "require('node:fs').writeFileSync(process.env.PRG_TEST_PID_FILE, String(process.pid)); process.stdout.write('PRG_NATIVE_ARTIFACT_CREATED:'); process.stdout.write('x'.repeat(400000)); setTimeout(() => {}, 120000)"],
			executorOptions({ maxBufferBytes, env: { ...process.env, PRG_TEST_PID_FILE: pidFile } }),
		);
		assert.equal(result.status, null);
		// Like `spawnSync`, the executor keeps the output captured up to the
		// bound — including the created-object marker — and drops only the excess.
		assert.ok(result.stdout.startsWith("PRG_NATIVE_ARTIFACT_CREATED:"), `the captured prefix must survive the bound (stdout ${JSON.stringify(result.stdout.slice(0, 40))})`);
		assert.ok(result.stdout.length <= maxBufferBytes, `the retained stdout must stay bounded (${result.stdout.length} > ${maxBufferBytes})`);
		let pid = 0;
		for (let attempt = 0; attempt < 100 && pid === 0; attempt += 1) {
			if (existsSync(pidFile)) pid = Number(readFileSync(pidFile, "utf8"));
			else await sleep(20);
		}
		assert.ok(Number.isSafeInteger(pid) && pid > 0, "the child recorded its pid before flooding");
		await assertNoChildRemains(pid);
		unlinkSync(pidFile);
	} finally {
		rmSync(pidRoot, { recursive: true, force: true });
	}
});

test("the production async executor resolves status null for a missing executable instead of rejecting", async () => {
	const result = await productionWindowsAclExecutorAsync("prg-not-a-real-executable-9d2f", ["-e", "process.exit(0)"], executorOptions());
	assert.equal(result.status, null);
	assert.equal(result.stdout, "");
});
