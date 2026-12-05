/**
 * Native Windows NTFS proofs for the inert Windows launch-artifact lease (the
 * portable half is tests/launch-artifact-lease-envelope.test.ts).
 *
 * Every case uses the production DACL policy and the production protected
 * CreateDirectory creator; nothing is substituted. The production ancestry rule
 * refuses a host temporary directory that grants other principals write access,
 * so each case owns one uniquely named disposable tree directly under the
 * trusted host's LOCALAPPDATA, made through the protected creator. The lease
 * never deletes anything (its release reports a blocker instead), so each case
 * releases its leases and then removes exactly its own tree, by recorded
 * identity. Content is synthetic. Every case skips on other platforms: a
 * non-Windows run proves nothing about NTFS.
 *
 * These cases repeat the full ancestor proof, so they run in their own bounded
 * native Windows CI step beside the portable envelope suite, not in the native
 * storage step:
 *   node --test --test-concurrency=1 --test-timeout=120000 dist-test/tests/launch-artifact-lease-windows-native.test.js dist-test/tests/launch-artifact-lease-envelope.test.js
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";

import {
	WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION,
	WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX,
	WINDOWS_LAUNCH_ARTIFACT_MARKER,
	WINDOWS_LAUNCH_ARTIFACT_RELEASE_BLOCKER,
	openWindowsLaunchArtifactLease,
	projectWindowsLaunchArtifactHeldLayout,
	releaseWindowsLaunchArtifactProofLease,
	verifyWindowsLaunchArtifactProof,
	type WindowsLaunchArtifactEnvelope,
	type WindowsLaunchArtifactLane,
	type WindowsLaunchArtifactLease,
	type WindowsLaunchArtifactProof,
} from "../src/session-host/native-windows-launch-artifact-lease";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
	createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

const IS_WINDOWS = process.platform === "win32";
const SKIP = IS_WINDOWS ? false : "native NTFS proof requires a Windows host";

function icacls(): string {
	const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
	if (!systemRoot) throw new Error("SystemRoot is unavailable on this Windows host");
	return join(systemRoot, "System32", "icacls.exe");
}

const LEASE_MARK = { marker: WINDOWS_LAUNCH_ARTIFACT_MARKER, classification: WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION } as const;
const LEASE_HANDLER = { type: "command", command: "C:\\Fixture\\node.exe", args: ["C:\\Fixture\\relay.js"], timeout: 5, onFailure: "continue" };
const LEASE_HOOK_MAP = { SessionStart: [{ hooks: [LEASE_HANDLER] }], Stop: [{ hooks: [LEASE_HANDLER] }] };
const LEASE_SETTINGS_TEXT = `${JSON.stringify({ hooks: LEASE_HOOK_MAP })}\n`;
const LEASE_MANIFEST_TEXT = `${JSON.stringify({ name: "example-observer", version: "1.0.0", description: "synthetic example" })}\n`;
const LEASE_HOOKS_TEXT = `${JSON.stringify({ hooks: LEASE_HOOK_MAP })}\n`;
const LEASE_MCP_TEXT = `${JSON.stringify({ mcpServers: { "pi-review-gate": { type: "stdio", command: "C:\\Fixture\\node.exe", args: ["C:\\Fixture\\relay.js"] } } })}\n`;
const LEASE_SETTINGS: WindowsLaunchArtifactEnvelope = { ...LEASE_MARK, kind: "claude-settings", name: "example-settings.json", text: LEASE_SETTINGS_TEXT };
const LEASE_PLUGIN: WindowsLaunchArtifactEnvelope = {
	...LEASE_MARK,
	kind: "claude-plugin",
	name: "example-plugin",
	manifest: LEASE_MANIFEST_TEXT,
	hooks: LEASE_HOOKS_TEXT,
};
const LEASE_MCP: WindowsLaunchArtifactEnvelope = { ...LEASE_MARK, kind: "claude-mcp-config", name: "example-mcp.json", text: LEASE_MCP_TEXT };
const EVERYONE_READ = "*S-1-1-0:(R)";

interface LeaseFixture {
	readonly tree: string;
	stateRoot(): string;
	open(stateRoot: string, lane?: WindowsLaunchArtifactLane, ttlMs?: number): WindowsLaunchArtifactLease;
}

function leaseFixture(t: { after: (fn: () => void) => void }): LeaseFixture {
	const localAppData = process.env.LOCALAPPDATA;
	if (typeof localAppData !== "string" || localAppData.length === 0) throw new Error("native lease fixtures need LOCALAPPDATA");
	const tree = join(realpathSync.native(localAppData), `prg-wla-${randomUUID().slice(0, 8)}`);
	assert.equal(creator.createPrivateStateDirectory(tree).outcome, "created-protected");
	const identity = lstatSync(tree, { bigint: true });
	const leases: WindowsLaunchArtifactLease[] = [];
	t.after(() => {
		for (const lease of leases) lease.release();
		const current = lstatSync(tree, { bigint: true });
		// Only the exact tree this case created, never through a link.
		assert.ok(!current.isSymbolicLink() && current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino);
		rmSync(tree, { recursive: true, force: false });
	});
	return {
		tree,
		stateRoot() {
			const path = join(tree, `root-${randomUUID().slice(0, 8)}`);
			assert.equal(creator.createPrivateStateDirectory(path).outcome, "created-protected");
			return path;
		},
		open(stateRoot, lane = "native-hook-observer", ttlMs) {
			const result = openWindowsLaunchArtifactLease({ stateRoot, lane, ...(ttlMs === undefined ? {} : { ttlMs }) });
			assert.equal(result.ok, true, result.ok ? undefined : result.reason);
			if (!result.ok) throw new Error("unreachable");
			leases.push(result.lease);
			return result.lease;
		},
	};
}

function stageLease(lease: WindowsLaunchArtifactLease, envelope: WindowsLaunchArtifactEnvelope): { proof: WindowsLaunchArtifactProof; operand: readonly string[] } {
	const result = lease.stage(envelope);
	assert.equal(result.ok, true, result.ok ? undefined : result.reason);
	if (!result.ok) throw new Error("unreachable");
	return result;
}

function grantEveryoneRead(path: string): void {
	execFileSync(icacls(), [path, "/grant", EVERYONE_READ], { stdio: "ignore", timeout: 30_000, windowsHide: true });
}

/** An independently opened handle's complete identity, as decimal (a path stat may omit the volume). */
function heldDecimalIdentity(path: string): { dev: string; ino: string } {
	const fd = openSync(path, "r");
	try {
		const stats = fstatSync(fd, { bigint: true });
		return { dev: stats.dev.toString(10), ino: stats.ino.toString(10) };
	} finally {
		closeSync(fd);
	}
}

function sha256Of(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function assertDeepFrozen(value: unknown, at = "layout"): void {
	if (typeof value !== "object" || value === null) return;
	assert.ok(Object.isFrozen(value), `${at} is frozen`);
	for (const key of Reflect.ownKeys(value)) {
		assertDeepFrozen((value as Record<PropertyKey, unknown>)[key], `${at}.${String(key)}`);
	}
}

/** Run `body` under a controlled monotonic clock: `now(real, read)` answers each read. */
function withMonotonicClock<T>(now: (real: number, read: number) => number, body: () => T): { result: T; reads: number } {
	const { performance: clock } = require("node:perf_hooks") as typeof import("node:perf_hooks");
	const ownNow = Object.getOwnPropertyDescriptor(clock, "now");
	const realNow = clock.now.bind(clock);
	let reads = 0;
	Object.defineProperty(clock, "now", { configurable: true, writable: true, value: () => now(realNow(), reads++) });
	try {
		return { result: body(), reads };
	} finally {
		if (ownNow === undefined) delete (clock as { now?: unknown }).now;
		else Object.defineProperty(clock, "now", ownNow);
	}
}

test("native: launch artifact lease stages and proves one settings artifact, then retains it", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const stateRoot = fixture.stateRoot();
	const lease = fixture.open(stateRoot);
	assert.ok(lease.leaseName.startsWith(WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX));
	assert.deepEqual(readdirSync(stateRoot), [lease.leaseName]);
	// An accessor envelope refuses before any effect without running its getter,
	// and leaves the lease open for a valid stage.
	let reads = 0;
	const accessor = { ...LEASE_SETTINGS } as Record<string, unknown>;
	Object.defineProperty(accessor, "text", { enumerable: true, get: () => { reads += 1; return LEASE_SETTINGS_TEXT; } });
	assert.deepEqual(lease.stage(accessor as unknown as WindowsLaunchArtifactEnvelope), { ok: false, reason: "envelope-invalid" });
	assert.equal(reads, 0);
	assert.deepEqual(readdirSync(join(stateRoot, lease.leaseName)), []);
	const { proof, operand } = stageLease(lease, LEASE_SETTINGS);
	const expectedPath = join(stateRoot, lease.leaseName, "example-settings.json");
	assert.deepEqual(operand, ["--settings", expectedPath]);
	assert.equal(readFileSync(expectedPath, "utf8"), LEASE_SETTINGS_TEXT);
	assert.deepEqual(Object.keys(proof), []);
	assert.equal(JSON.stringify(proof), "{}");
	const lane = "native-hook-observer" as const;
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand: [...operand] }), { ok: true });
	assert.deepEqual(lease.stage(LEASE_SETTINGS), { ok: false, reason: "already-staged" });
	const projected = projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand: [...operand] });
	assert.equal(projected.ok, true, projected.ok ? undefined : projected.reason);
	if (!projected.ok) throw new Error("unreachable");
	assert.deepEqual(projected.layout.entries.map((entry) => [entry.relative, entry.kind]), [[".", "directory"], ["example-settings.json", "file"]]);

	const receipt = lease.release();
	assert.equal(receipt.complete, false);
	assert.equal(receipt.blocker, WINDOWS_LAUNCH_ARTIFACT_RELEASE_BLOCKER);
	assert.deepEqual(receipt.removed, []);
	assert.equal(receipt.leaseName, lease.leaseName);
	assert.deepEqual(receipt.entries, [
		{ entry: "example-settings.json", kind: "file", state: "retained-intact" },
		{ entry: ".", kind: "directory", state: "retained-intact" },
	]);
	assert.ok(!JSON.stringify(receipt).includes(stateRoot), "the receipt carries no absolute path");
	assert.equal(lease.release(), receipt, "release is idempotent");
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "released" });
	assert.deepEqual(projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "released" });
	assert.deepEqual(lease.stage(LEASE_SETTINGS), { ok: false, reason: "released" });
	// Nothing was deleted: cleanup is reported as blocked, not done.
	assert.equal(readFileSync(expectedPath, "utf8"), LEASE_SETTINGS_TEXT);
});

test("native: launch artifact lease proves a plugin directory with its nested dependencies", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const stateRoot = fixture.stateRoot();
	const lease = fixture.open(stateRoot, "native-review-hook");
	const { proof, operand } = stageLease(lease, LEASE_PLUGIN);
	const pluginRoot = join(stateRoot, lease.leaseName, "example-plugin");
	assert.deepEqual(operand, ["--plugin-dir", pluginRoot]);
	assert.deepEqual(readdirSync(pluginRoot).sort(), [".claude-plugin", "hooks"]);
	assert.equal(readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8"), LEASE_MANIFEST_TEXT);
	assert.equal(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8"), LEASE_HOOKS_TEXT);
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane: "native-review-hook", stateRoot, operand }), { ok: true });

	// The internal held-layout projection: an exact, deeply frozen, own-data read
	// copy of the recorded layout with no authority, no bytes, and no handle.
	const lane = "native-review-hook" as const;
	const leaseDir = join(stateRoot, lease.leaseName);
	const before = performance.now();
	const projected = projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand: [...operand] });
	assert.equal(projected.ok, true, projected.ok ? undefined : projected.reason);
	if (!projected.ok) throw new Error("unreachable");
	const { layout } = projected;
	const { expiresAt, ...rest } = layout;
	assert.equal(typeof expiresAt, "number");
	assert.ok(expiresAt > before && expiresAt <= before + 10 * 60_000, "the deadline is this process's monotonic lease deadline");
	assert.deepStrictEqual(rest, {
		authority: "none",
		stateRoot,
		leaseName: lease.leaseName,
		lane,
		argv: ["--plugin-dir", pluginRoot],
		root: heldDecimalIdentity(stateRoot),
		entries: [
			{ relative: ".", path: leaseDir, kind: "directory", ...heldDecimalIdentity(leaseDir), children: ["example-plugin"] },
			{ relative: "example-plugin", path: pluginRoot, kind: "directory", ...heldDecimalIdentity(pluginRoot), children: [".claude-plugin", "hooks"] },
			{
				relative: "example-plugin\\.claude-plugin",
				path: join(pluginRoot, ".claude-plugin"),
				kind: "directory",
				...heldDecimalIdentity(join(pluginRoot, ".claude-plugin")),
				children: ["plugin.json"],
			},
			{ relative: "example-plugin\\hooks", path: join(pluginRoot, "hooks"), kind: "directory", ...heldDecimalIdentity(join(pluginRoot, "hooks")), children: ["hooks.json"] },
			{
				relative: "example-plugin\\.claude-plugin\\plugin.json",
				path: join(pluginRoot, ".claude-plugin", "plugin.json"),
				kind: "file",
				...heldDecimalIdentity(join(pluginRoot, ".claude-plugin", "plugin.json")),
				size: String(Buffer.byteLength(LEASE_MANIFEST_TEXT, "utf8")),
				sha256: sha256Of(LEASE_MANIFEST_TEXT),
			},
			{
				relative: "example-plugin\\hooks\\hooks.json",
				path: join(pluginRoot, "hooks", "hooks.json"),
				kind: "file",
				...heldDecimalIdentity(join(pluginRoot, "hooks", "hooks.json")),
				size: String(Buffer.byteLength(LEASE_HOOKS_TEXT, "utf8")),
				sha256: sha256Of(LEASE_HOOKS_TEXT),
			},
		],
	});
	for (const identity of [layout.root, ...layout.entries]) {
		assert.match(identity.dev, /^[1-9][0-9]*$/u);
		assert.match(identity.ino, /^[1-9][0-9]*$/u);
	}
	assertDeepFrozen(layout);
	// A layout is never authority: not a proof, not a lease, not release authority.
	assert.deepEqual(verifyWindowsLaunchArtifactProof(layout, { lease, lane, stateRoot, operand }), { ok: false, reason: "unrecognized-proof" });
	assert.deepEqual(projectWindowsLaunchArtifactHeldLayout(layout, { lease, lane, stateRoot, operand }), { ok: false, reason: "unrecognized-proof" });
	assert.equal(releaseWindowsLaunchArtifactProofLease(layout as unknown as WindowsLaunchArtifactProof, lease), undefined);
	const asLease = layout as unknown as WindowsLaunchArtifactLease;
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease: asLease, lane, stateRoot, operand }), { ok: false, reason: "lease-mismatch" });
	// Each call is a fresh read copy, and projecting changed nothing.
	const again = projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand });
	assert.ok(again.ok && again.layout !== layout);
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: true });
	assert.deepEqual(lease.release().entries.map((entry) => [entry.entry, entry.state]), [
		["example-plugin\\hooks\\hooks.json", "retained-intact"],
		["example-plugin\\.claude-plugin\\plugin.json", "retained-intact"],
		["example-plugin\\hooks", "retained-intact"],
		["example-plugin\\.claude-plugin", "retained-intact"],
		["example-plugin", "retained-intact"],
		[".", "retained-intact"],
	]);
});

test("native: launch artifact MCP proof binds the single attached --mcp-config token", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const stateRoot = fixture.stateRoot();
	const lease = fixture.open(stateRoot, "native-mcp-config");
	const { proof, operand } = stageLease(lease, LEASE_MCP);
	const path = join(stateRoot, lease.leaseName, "example-mcp.json");
	assert.deepEqual(operand, [`--mcp-config=${path}`]);
	const lane = "native-mcp-config" as const;
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand: ["--mcp-config", path] }), { ok: false, reason: "operand-mismatch" });
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand: [`--mcp-config=${path}`, "--"] }), { ok: false, reason: "operand-mismatch" });
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand: [`--mcp-config=${path}`] }), { ok: true });
	assert.equal(projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand }).ok, true);
	// One byte edited in place: same size, same identity, different content.
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, "X", LEASE_MCP_TEXT.indexOf("Fixture"));
	} finally {
		closeSync(fd);
	}
	assert.equal(lstatSync(path).size, Buffer.byteLength(LEASE_MCP_TEXT, "utf8"));
	assert.deepEqual(projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
	// The projection did not poison the lease: verification reaches its own recheck.
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
	assert.deepEqual(projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "lease-failed" });
	lease.release();
});

test("native: launch artifact proof cannot be forged, copied, substituted from another lease, or rebound", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const stateRoot = fixture.stateRoot();
	const first = fixture.open(stateRoot);
	const second = fixture.open(stateRoot);
	const a = stageLease(first, LEASE_SETTINGS);
	const b = stageLease(second, LEASE_SETTINGS);
	const lane = "native-hook-observer" as const;
	// The second launch's proof AND its own matching operand, presented for the
	// first launch: refused by lease identity, not by any name or stamp.
	assert.deepEqual(verifyWindowsLaunchArtifactProof(b.proof, { lease: first, lane, stateRoot, operand: b.operand }), { ok: false, reason: "lease-mismatch" });
	assert.deepEqual(verifyWindowsLaunchArtifactProof(a.proof, { lease: second, lane, stateRoot, operand: a.operand }), { ok: false, reason: "lease-mismatch" });
	assert.deepEqual(verifyWindowsLaunchArtifactProof(a.proof, { lease: first, lane, stateRoot, operand: b.operand }), { ok: false, reason: "operand-mismatch" });
	for (const copy of [{ ...a.proof }, Object.create(a.proof), Object.assign(Object.create(null), a.proof), JSON.parse(JSON.stringify(a.proof))]) {
		assert.deepEqual(verifyWindowsLaunchArtifactProof(copy, { lease: first, lane, stateRoot, operand: a.operand }), { ok: false, reason: "unrecognized-proof" });
	}
	assert.deepEqual(verifyWindowsLaunchArtifactProof(a.proof, { lease: first, lane: "native-review-hook", stateRoot, operand: a.operand }), { ok: false, reason: "lane-mismatch" });
	assert.deepEqual(verifyWindowsLaunchArtifactProof(a.proof, { lease: first, lane, stateRoot: stateRoot.toUpperCase(), operand: a.operand }), { ok: false, reason: "root-mismatch" });
	assert.deepEqual(
		verifyWindowsLaunchArtifactProof(a.proof, { lease: first, lane, stateRoot, operand: [a.operand[0]!, a.operand[1]!.toUpperCase()] }),
		{ ok: false, reason: "operand-mismatch" },
	);
	assert.deepEqual(
		verifyWindowsLaunchArtifactProof(a.proof, { lease: first, lane, stateRoot, operand: ["--plugin-dir", a.operand[1]!] }),
		{ ok: false, reason: "operand-mismatch" },
	);
	// The lease cannot be rebuilt around caller state through its constructor.
	const Constructor = (first as unknown as { constructor: new (...args: unknown[]) => unknown }).constructor;
	assert.throws(() => new Constructor(Symbol("windows-launch-artifact-lease"), {}), TypeError);
	// Operands are compared against own data elements of an ordinary dense
	// array; no candidate method runs. A hole-only array of the right length and
	// wrong tokens with an overriding `some` both refuse.
	const holes = new Array(a.operand.length) as string[];
	assert.deepEqual(verifyWindowsLaunchArtifactProof(a.proof, { lease: first, lane, stateRoot, operand: holes }), { ok: false, reason: "operand-mismatch" });
	const overridden = Object.assign(["--settings", join(stateRoot, "elsewhere.json")], { some: () => false });
	assert.deepEqual(verifyWindowsLaunchArtifactProof(a.proof, { lease: first, lane, stateRoot, operand: overridden }), { ok: false, reason: "operand-mismatch" });
	const sparse = [a.operand[0]!] as string[];
	sparse.length = a.operand.length;
	assert.deepEqual(verifyWindowsLaunchArtifactProof(a.proof, { lease: first, lane, stateRoot, operand: sparse }), { ok: false, reason: "operand-mismatch" });
	// The expectation is copied from own data once: a getter refuses without
	// being invoked, even one that would return the matching value.
	let invoked = 0;
	const getterExpectation = Object.defineProperty({ lease: first, lane, stateRoot }, "operand", {
		enumerable: true,
		get: () => {
			invoked += 1;
			return a.operand;
		},
	});
	assert.deepEqual(
		verifyWindowsLaunchArtifactProof(a.proof, getterExpectation as unknown as Parameters<typeof verifyWindowsLaunchArtifactProof>[1]),
		{ ok: false, reason: "lease-mismatch" },
	);
	const proxiedExpectation = new Proxy({ lease: first, lane, stateRoot, operand: a.operand }, {
		get: (target, key) => {
			invoked += 1;
			return Reflect.get(target, key);
		},
	});
	assert.deepEqual(verifyWindowsLaunchArtifactProof(a.proof, proxiedExpectation), { ok: false, reason: "lease-mismatch" });
	assert.equal(invoked, 0);
	// The held-layout projection admits exactly what verification admits.
	const project = projectWindowsLaunchArtifactHeldLayout;
	assert.deepEqual(project(b.proof, { lease: first, lane, stateRoot, operand: b.operand }), { ok: false, reason: "lease-mismatch" });
	assert.deepEqual(project(a.proof, { lease: second, lane, stateRoot, operand: a.operand }), { ok: false, reason: "lease-mismatch" });
	for (const copy of [{ ...a.proof }, Object.create(a.proof), Object.assign(Object.create(null), a.proof), JSON.parse(JSON.stringify(a.proof)), "proof", undefined]) {
		assert.deepEqual(project(copy, { lease: first, lane, stateRoot, operand: a.operand }), { ok: false, reason: "unrecognized-proof" });
	}
	assert.deepEqual(project(a.proof, { lease: first, lane: "native-review-hook", stateRoot, operand: a.operand }), { ok: false, reason: "lane-mismatch" });
	assert.deepEqual(project(a.proof, { lease: first, lane, stateRoot: stateRoot.toUpperCase(), operand: a.operand }), { ok: false, reason: "root-mismatch" });
	assert.deepEqual(project(a.proof, { lease: first, lane, stateRoot, operand: b.operand }), { ok: false, reason: "operand-mismatch" });
	assert.deepEqual(project(a.proof, { lease: first, lane, stateRoot, operand: [a.operand[0]!, a.operand[1]!.toUpperCase()] }), { ok: false, reason: "operand-mismatch" });
	assert.deepEqual(project(a.proof, { lease: first, lane, stateRoot, operand: overridden }), { ok: false, reason: "operand-mismatch" });
	assert.deepEqual(project(a.proof, getterExpectation as unknown as Parameters<typeof project>[1]), { ok: false, reason: "lease-mismatch" });
	assert.deepEqual(project(a.proof, proxiedExpectation), { ok: false, reason: "lease-mismatch" });
	assert.equal(invoked, 0);
	const own = project(a.proof, { lease: first, lane, stateRoot, operand: a.operand });
	assert.ok(own.ok && own.layout.leaseName === first.leaseName && own.layout.leaseName !== second.leaseName);
	assert.deepEqual(own.layout.argv, a.operand);
	assert.deepEqual(verifyWindowsLaunchArtifactProof(a.proof, { lease: first, lane, stateRoot, operand: a.operand }), { ok: true });
	first.release();
	second.release();
});

test("native: launch artifact staging re-proves the root before any side effect", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const stateRoot = fixture.stateRoot();
	const lease = fixture.open(stateRoot);
	grantEveryoneRead(stateRoot);
	assert.deepEqual(lease.stage(LEASE_SETTINGS), { ok: false, reason: "root-unprotected" });
	assert.deepEqual(readdirSync(join(stateRoot, lease.leaseName)), [], "no payload was created");
	assert.deepEqual(lease.stage(LEASE_SETTINGS), { ok: false, reason: "lease-failed" });
	assert.deepEqual(lease.release().entries, [{ entry: ".", kind: "directory", state: "retained-intact" }]);
});

test("native: launch artifact proof refuses modified bytes, and stays refused", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const stateRoot = fixture.stateRoot();
	const lease = fixture.open(stateRoot);
	const { proof, operand } = stageLease(lease, LEASE_SETTINGS);
	const path = operand[1]!;
	appendFileSync(path, " ");
	const lane = "native-hook-observer" as const;
	// The read-only projection refuses without poisoning; verification then
	// reaches (and fails) its own recheck.
	assert.deepEqual(projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
	// Restoring the bytes does not revive a poisoned lease.
	writeFileSync(path, LEASE_SETTINGS_TEXT);
	assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "lease-failed" });
	assert.deepEqual(projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "lease-failed" });
	assert.deepEqual(lease.release().entries[0], { entry: "example-settings.json", kind: "file", state: "preserved-changed" });
	assert.equal(readFileSync(path, "utf8"), LEASE_SETTINGS_TEXT, "a modified entry is preserved, never deleted");
});

test("native: launch artifact proof refuses a replaced file or a hard link and preserves foreign entries", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const lane = "native-hook-observer" as const;
	{
		const stateRoot = fixture.stateRoot();
		const lease = fixture.open(stateRoot);
		const { proof, operand } = stageLease(lease, LEASE_SETTINGS);
		const path = operand[1]!;
		renameSync(path, join(stateRoot, lease.leaseName, "moved.json"));
		writeFileSync(path, LEASE_SETTINGS_TEXT);
		assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
		assert.deepEqual(lease.release().entries, [
			{ entry: "example-settings.json", kind: "file", state: "preserved-changed" },
			{ entry: ".", kind: "directory", state: "preserved-changed" },
		]);
		assert.deepEqual(readdirSync(join(stateRoot, lease.leaseName)).sort(), ["example-settings.json", "moved.json"]);
	}
	{
		const stateRoot = fixture.stateRoot();
		const lease = fixture.open(stateRoot);
		const { proof, operand } = stageLease(lease, LEASE_SETTINGS);
		const alias = join(stateRoot, "alias.json");
		linkSync(operand[1]!, alias);
		assert.deepEqual(projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
		assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
		lease.release();
		assert.equal(readFileSync(alias, "utf8"), LEASE_SETTINGS_TEXT);
	}
});

test("native: launch artifact proof refuses a planted junction or foreign entry inside a plugin directory", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const lane = "native-hook-observer" as const;
	{
		const stateRoot = fixture.stateRoot();
		const lease = fixture.open(stateRoot);
		const { proof, operand } = stageLease(lease, LEASE_PLUGIN);
		const pluginRoot = operand[1]!;
		mkdirSync(join(pluginRoot, "commands"));
		assert.deepEqual(projectWindowsLaunchArtifactHeldLayout(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
		assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
		assert.equal(lease.release().entries.find((entry) => entry.entry === "example-plugin")?.state, "preserved-changed");
		assert.ok(lstatSync(join(pluginRoot, "commands")).isDirectory(), "the foreign entry is untouched");
	}
	{
		const stateRoot = fixture.stateRoot();
		const lease = fixture.open(stateRoot);
		const { proof, operand } = stageLease(lease, LEASE_PLUGIN);
		const pluginRoot = operand[1]!;
		const elsewhere = join(stateRoot, "elsewhere");
		mkdirSync(elsewhere);
		// The held artifact handles pin their directory chain: NTFS refuses to
		// rename a directory while a file inside it is open.
		assert.throws(() => renameSync(join(pluginRoot, "hooks"), join(stateRoot, "moved-hooks")), (error: NodeJS.ErrnoException) =>
			error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY");
		const planted = join(pluginRoot, "agents");
		symlinkSync(elsewhere, planted, "junction");
		assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "changed" });
		assert.equal(lease.release().entries.find((entry) => entry.entry === "example-plugin")?.state, "preserved-changed");
		assert.ok(lstatSync(planted).isSymbolicLink(), "the junction is preserved, never followed or removed");
		assert.deepEqual(readdirSync(elsewhere), []);
	}
});

test("native: launch artifact proof refuses a plugin child planted while a later descendant is observed", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const stateRoot = fixture.stateRoot();
	const lease = fixture.open(stateRoot);
	const { proof, operand } = stageLease(lease, LEASE_PLUGIN);
	const pluginRoot = operand[1]!;
	const hooksFile = join(pluginRoot, "hooks", "hooks.json");
	const planted = join(pluginRoot, "commands");
	// The plugin directory's own observations have already passed when the last
	// recorded file is first observed. A child planted then normally also moves
	// the directory's change time, which the fence's stamp recheck sees; this
	// case models the stamp-preserving variant (for example a change time
	// written back through FileBasicInfo) by having the plugin directory's
	// pathname lstat keep reporting its pre-plant stats. The directory listing
	// is never interposed, so only the closing helper-free pass's exact child
	// set can refuse.
	const fsModule = require("node:fs") as { lstatSync: typeof lstatSync };
	const original = fsModule.lstatSync as unknown as (...inner: unknown[]) => unknown;
	let fired = false;
	let prePlant: unknown;
	fsModule.lstatSync = function plantingLstat(this: unknown, ...args: unknown[]) {
		if (!fired && String(args[0]) === hooksFile) {
			fired = true;
			prePlant = original.call(fsModule, pluginRoot, { bigint: true });
			mkdirSync(planted);
		}
		if (fired && String(args[0]) === pluginRoot) return prePlant;
		return original.apply(this, args);
	} as unknown as typeof fsModule.lstatSync;
	syncBuiltinESMExports();
	let verdict: ReturnType<typeof verifyWindowsLaunchArtifactProof>;
	try {
		verdict = verifyWindowsLaunchArtifactProof(proof, { lease, lane: "native-hook-observer", stateRoot, operand });
	} finally {
		fsModule.lstatSync = original as unknown as typeof fsModule.lstatSync;
		syncBuiltinESMExports();
	}
	assert.equal(fired, true, "the descendant observation ran");
	assert.deepEqual(verdict, { ok: false, reason: "changed" });
	assert.equal(lease.release().entries.find((entry) => entry.entry === "example-plugin")?.state, "preserved-changed");
	assert.ok(lstatSync(planted).isDirectory(), "the foreign entry is preserved");
});

test("native: launch artifact proof refuses a widened file, lease, or state-root DACL", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const lane = "native-hook-observer" as const;
	for (const target of ["file", "lease", "root"] as const) {
		const stateRoot = fixture.stateRoot();
		const lease = fixture.open(stateRoot);
		const { proof, operand } = stageLease(lease, LEASE_SETTINGS);
		grantEveryoneRead(target === "file" ? operand[1]! : target === "lease" ? join(stateRoot, lease.leaseName) : stateRoot);
		const expected = target === "root" ? "root-unprotected" : "unsafe-permissions";
		assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: expected }, target);
		lease.release();
	}
});

test("native: launch artifact lease refuses a junction, case-variant, or unprotected state root with no fallback", { skip: SKIP }, (t) => {
	const fixture = leaseFixture(t);
	const stateRoot = fixture.stateRoot();
	const junction = join(fixture.tree, `junction-${randomUUID().slice(0, 8)}`);
	symlinkSync(stateRoot, junction, "junction");
	const plain = join(fixture.tree, `plain-${randomUUID().slice(0, 8)}`);
	// Inherits the tree's grants, but carries no protected private DACL of its own.
	mkdirSync(plain);
	const variant = `${fixture.tree}\\${stateRoot.slice(fixture.tree.length + 1).toUpperCase()}`;
	const treeBefore = readdirSync(fixture.tree).sort();
	const cases: [string, string][] = [
		[junction, "root-unsafe-object"],
		[variant, "root-not-canonical"],
		[plain, "root-unprotected"],
		[join(stateRoot, "absent"), "root-unsafe-object"],
	];
	for (const [candidate, reason] of cases) {
		const result = openWindowsLaunchArtifactLease({ stateRoot: candidate, lane: "native-hook-observer" });
		assert.deepEqual(result, { ok: false, reason }, candidate);
	}
	assert.deepEqual(readdirSync(stateRoot), []);
	assert.deepEqual(readdirSync(plain), []);
	assert.deepEqual(readdirSync(fixture.tree).sort(), treeBefore);
});

test("native: launch artifact lease expiry refuses staging and verification and retains what exists", { skip: SKIP }, async (t) => {
	const fixture = leaseFixture(t);
	const lane = "native-hook-observer" as const;
	{
		const stateRoot = fixture.stateRoot();
		const lease = fixture.open(stateRoot, lane, 1);
		assert.deepEqual(lease.stage(LEASE_SETTINGS), { ok: false, reason: "expired" });
		assert.deepEqual(lease.release().entries, [{ entry: ".", kind: "directory", state: "retained-intact" }]);
	}
	{
		const stateRoot = fixture.stateRoot();
		const lease = fixture.open(stateRoot, lane, 30_000);
		const { proof, operand } = stageLease(lease, LEASE_SETTINGS);
		const expectation = { lease, lane, stateRoot, operand };
		// The projection refuses an expired lease on entry, and an expiry reached
		// during its pass, under a controlled clock; neither changes the lease.
		const late = withMonotonicClock((real) => real + 3_600_000, () => projectWindowsLaunchArtifactHeldLayout(proof, expectation));
		assert.deepEqual(late.result, { ok: false, reason: "expired" });
		const during = withMonotonicClock((real, read) => (read === 0 ? real : real + 3_600_000), () => projectWindowsLaunchArtifactHeldLayout(proof, expectation));
		assert.ok(during.reads >= 2, "the entry check saw an active lease and the closing check saw it expired");
		assert.deepEqual(during.result, { ok: false, reason: "expired" });
		assert.equal(projectWindowsLaunchArtifactHeldLayout(proof, expectation).ok, true);
		await new Promise((resolve) => setTimeout(resolve, lease.remainingMs() + 50));
		assert.deepEqual(projectWindowsLaunchArtifactHeldLayout(proof, expectation), { ok: false, reason: "expired" });
		assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane, stateRoot, operand }), { ok: false, reason: "expired" });
		assert.deepEqual(lease.release().entries[0], { entry: "example-settings.json", kind: "file", state: "retained-intact" });
	}
	for (const envelope of [LEASE_SETTINGS, LEASE_PLUGIN]) {
		// A controlled monotonic clock: the lease is active on entry to `stage`
		// and expired at every later deadline check, so the expiry falls inside
		// the initial chain proof (blocking native helpers). Nothing is created,
		// protected, or written after that.
		const stateRoot = fixture.stateRoot();
		const lease = fixture.open(stateRoot, lane, 60_000);
		const { performance: clock } = require("node:perf_hooks") as typeof import("node:perf_hooks");
		const ownNow = Object.getOwnPropertyDescriptor(clock, "now");
		const realNow = clock.now.bind(clock);
		let reads = 0;
		Object.defineProperty(clock, "now", {
			configurable: true,
			writable: true,
			value: () => (reads++ === 0 ? realNow() : realNow() + 3_600_000),
		});
		let result: ReturnType<WindowsLaunchArtifactLease["stage"]>;
		try {
			result = lease.stage(envelope);
		} finally {
			if (ownNow === undefined) delete (clock as { now?: unknown }).now;
			else Object.defineProperty(clock, "now", ownNow);
		}
		assert.ok(reads >= 2, "the entry check saw an active lease and a later check saw it expired");
		assert.deepEqual(result, { ok: false, reason: "expired" });
		assert.deepEqual(readdirSync(join(stateRoot, lease.leaseName)), [], "no payload was created after the deadline");
		assert.deepEqual(lease.release().entries, [{ entry: ".", kind: "directory", state: "retained-intact" }]);
	}
});
