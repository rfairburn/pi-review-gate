/**
 * Shared fixture for the native Windows proofs of the hosted Claude attach
 * route store's explicit Windows storage opt-in (#912 storage foundation).
 *
 * The proofs are split across the top-level
 * `session-host-native-claude-attach-routing-store-*-windows-native.test.ts`
 * files, each run as its own node:test file process; this module is their one
 * canonical support. Its module-level state (the verified fixture parent, that
 * selection's diagnostic, and the fixture paths requiring preservation) is
 * therefore per process, and every case still creates and removes its own
 * fresh owned root.
 *
 * Every case runs the production store against the UNMODIFIED production
 * Windows permission policy (`createPeerStatePermissionPolicy({ platform:
 * "win32" })`, the trusted DACL helper) and real NTFS objects under a fresh
 * owned root that this test creates privately through the shared
 * state-directory creator (a protected DACL at `CreateDirectoryW` time) and
 * removes. Nothing outside that root is modified. Every Windows DACL proof and
 * the one protection step go through the policy's handle-bound artifact methods
 * (`assertPrivateArtifactDirectory`, `assertPrivateArtifactFile`,
 * `protectCreatedArtifactFile`), each named with the complete identity of an
 * object a descriptor has open, so a case also names another object's identity to
 * prove the helper refuses without mutating either descriptor. Every case skips
 * on other platforms: a non-Windows run proves nothing about NTFS.
 *
 * Fixture parent. The store proves only the objects it owns — its state root,
 * its store directory, and its entries — so the owned root is created beneath
 * the first local parent where the unmodified store itself proves a fresh
 * protected probe root (created and removed by this test): the host
 * `LOCALAPPDATA`, else the runner's temporary directory. No candidate proving is
 * a failure, never a skip. Only the policy-seam cases (an observing or refusing
 * staging protection) override one method; every other verdict stays the
 * policy's own. One case grants a broad modify right on a synthetic parent this
 * test created (never on any real operator-managed directory) to prove that a
 * privately protected state root beneath an operator-style parent works, while
 * unsafe product artifacts under it still refuse.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachRoutePath,
  nativeClaudeAttachSeedPath,
  readNativeClaudeAttachSeed,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../../src/session-host/native-claude-attach-routing-store";
import type { PeerStatePermissionPolicy, WindowsPrivateArtifactIdentity } from "../../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../../src/session-host/network/peer-state-permissions";
import { inspectPeerStateAcl, verifyPrivateAclEvidence } from "../../src/session-host/network/peer-state-windows-permissions";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

const IS_WINDOWS = process.platform === "win32";
export const native = { skip: IS_WINDOWS ? false : "native NTFS proof requires a Windows host; a POSIX skip is not Windows evidence" };
const AUTHENTICATED_USERS = "S-1-5-11";
export const PROVIDER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const PIPE = `\\\\.\\pipe\\prg-st-${"0123456789abcdef".repeat(2)}`;
const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
export const NEXT_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
export const WORKSPACE = "C:\\work\\project";

export const production = (): PeerStatePermissionPolicy => createPeerStatePermissionPolicy({ platform: "win32" });

function icacls(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is unavailable on this Windows host");
  return join(systemRoot, "System32", "icacls.exe");
}

/** Grant Authenticated Users an extra right on one of this test's own objects. */
export function broaden(target: string, grant: string): void {
  execFileSync(icacls(), [target, "/grant", `*${AUTHENTICATED_USERS}:${grant}`], { stdio: "ignore", timeout: 30_000, windowsHide: true });
}

let verifiedParent: string | undefined;
/** How each fixture-parent candidate fared, for the round-trip case's diagnostic and the failure message. */
export const parentSelection: string[] = [];
const PROBE_LAUNCH_ID = "0123456789abcdef0123456789abcdef";

/**
 * Whether the UNMODIFIED production store proves a fresh protected state root
 * beneath `parent`: a probe root and state root this test creates private at
 * creation, one read-only store call (`absent` is reachable only after the
 * store's complete state-root fence accepted), then removal of exactly that
 * probe root. Returns the store's own verdict. A definite creator `failed`
 * (nothing was created) rejects only this candidate, so the next parent is
 * still tried; an `existing` or `created-unverified` probe path is never
 * adopted or removed and stops the selection (fail closed).
 */
async function storeVerdictBeneath(parent: string): Promise<string> {
  const probe = join(parent, `prg-attach-win-probe-${randomBytes(6).toString("hex")}`);
  const made = creator.createPrivateStateDirectory(probe);
  if (made.outcome === "failed") return `probe creation failed:${made.reason ?? "?"}`;
  if (made.outcome !== "created-protected") {
    return assert.fail(`probe root ${made.outcome} (${made.reason ?? "?"}): neither adopted nor removed`);
  }
  const stateRoot = join(probe, "session-host");
  const madeState = creator.createPrivateStateDirectory(stateRoot);
  if (madeState.outcome !== "created-protected" && madeState.outcome !== "failed") {
    return assert.fail(`probe state root ${madeState.outcome} (${madeState.reason ?? "?"}): neither adopted nor removed; containing probe left in place`);
  }
  try {
    if (madeState.outcome === "failed") return `probe state root creation failed:${madeState.reason ?? "?"}`;
    const read = await readNativeClaudeAttachSeed(stateRoot, PROBE_LAUNCH_ID, {}, storage(production()));
    assert.deepEqual(entries(stateRoot), [], "the probe read wrote nothing");
    return read.status === "absent" ? "absent" : `${read.status}:${"reason" in read ? read.reason : "?"}`;
  } finally {
    // Only the exact directories this probe proved it created, and only while
    // empty: unexpected contents fail the cleanup instead of being deleted.
    if (madeState.outcome === "created-protected") rmdirSync(stateRoot);
    rmdirSync(probe);
    assert.equal(existsSync(probe), false, "the probe root was removed");
  }
}

/**
 * The first local parent beneath which the unmodified production store itself
 * proves a fresh protected state root: the host LOCALAPPDATA, else the runner's
 * temporary directory. The store consults nothing above its own state root, so a
 * candidate is admitted on the store's own verdict alone; LOCALAPPDATA is still
 * tried first because the production DACL helper (Windows PowerShell) writes into
 * its inherited `%TEMP%` on every call, and a quiet parent keeps each proof
 * stable. No candidate proving is a failure, never a skip.
 */
async function provenParent(): Promise<string> {
  if (verifiedParent !== undefined) return verifiedParent;
  parentSelection.length = 0;
  for (const [label, candidate] of [["LOCALAPPDATA", process.env.LOCALAPPDATA], ["temporary directory", tmpdir()]] as const) {
    if (typeof candidate !== "string" || candidate.length === 0) {
      parentSelection.push(`${label}: unset`);
      continue;
    }
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      parentSelection.push(`${label}: unresolvable`);
      continue;
    }
    const verdict = await storeVerdictBeneath(canonical);
    parentSelection.push(`${label}: store ${verdict}`);
    if (verdict === "absent") {
      verifiedParent = canonical;
      return canonical;
    }
  }
  return assert.fail(`no verified local fixture parent: the unmodified store proved a fresh protected root beneath neither LOCALAPPDATA nor the temporary directory (${parentSelection.join("; ")})`);
}

/** Nested fixture paths whose creation was not proven; their containing owned root is retained, never deleted. */
const fixturePathsRequiringPreservation = new Set<string>();

/** A fresh root created private at creation beneath `parent`, removed after the case. */
export async function ownedRoot(t: { after(fn: () => void): void }): Promise<string> {
  const parent = await provenParent();
  const root = join(parent, `prg-attach-win-${randomBytes(6).toString("hex")}`);
  assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
  t.after(() => {
    const preserve = [...fixturePathsRequiringPreservation].find((path) => path.startsWith(root + sep));
    if (preserve !== undefined) {
      fixturePathsRequiringPreservation.delete(preserve);
      return; // The fixture assertion reported why this tree must be retained.
    }
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false, "the owned root was removed");
  });
  assert.equal(realpathSync.native(root), root, "the owned root is spelled canonically");
  return root;
}

/** A separately protected state directory created private at creation. */
export function protectedDirectory(parent: string, name = "session-host"): string {
  const path = join(parent, name);
  createFixtureDirectory(path);
  return path;
}

/**
 * Create one nested fixture directory private at creation. Any outcome other
 * than `created-protected` marks the path so its containing owned root is left
 * in place (never adopted or deleted) and fails the case.
 */
export function createFixtureDirectory(path: string): void {
  const made = creator.createPrivateStateDirectory(path);
  if (made.outcome !== "created-protected") {
    fixturePathsRequiringPreservation.add(path);
    assert.fail(`fixture directory ${path}: ${made.outcome} (${made.reason ?? "?"}); containing fixture left in place`);
  }
}

/**
 * The production policy with exactly one staging-protection seam replaced (an
 * observer or a refusal) on the handle-bound artifact method; every other method,
 * including the other two artifact methods, stays the production verdict.
 */
export function stagingSeamPolicy(protectCreatedArtifactFile: (path: string, expected: WindowsPrivateArtifactIdentity) => void): PeerStatePermissionPolicy {
  return { ...production(), protectCreatedArtifactFile };
}

export function storage(policy: PeerStatePermissionPolicy): NativeClaudeAttachStorageOptions {
  return { windowsPermissions: policy };
}

export function routeInput(overrides: Record<string, unknown> = {}): NativeClaudeAttachRouteInput {
  return {
    workspace: WORKSPACE,
    slotId: "slot-1",
    providerConversationId: PROVIDER_ID,
    mcpBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, type: "native_mcp_bootstrap", socketPath: PIPE, generation: GENERATION,
      instanceId: "11111111-2222-4333-8444-555555555555", backend: "claude", token: "a".repeat(64),
    },
    statusBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, socketPath: PIPE, generation: GENERATION,
      instanceId: "22222222-3333-4444-8555-666666666666", backend: "claude", token: "b".repeat(64),
    },
    ...overrides,
  } as NativeClaudeAttachRouteInput;
}

export function nextGeneration(): NativeClaudeAttachRouteInput {
  const input = routeInput();
  return {
    ...input,
    mcpBootstrap: { ...input.mcpBootstrap, generation: NEXT_GENERATION },
    statusBootstrap: { ...input.statusBootstrap, generation: NEXT_GENERATION },
  };
}

export function storeDir(stateRoot: string): string {
  return join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
}

export function entries(directory: string): string[] {
  return existsSync(directory) ? readdirSync(directory).sort() : [];
}

export function seedFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachSeedPath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

export function routeFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachRoutePath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

export function assertPrivate(target: string, kind: "dir" | "file"): void {
  const observed = inspectPeerStateAcl(target);
  assert.ok(observed !== null, "the native helper must observe this test's own object");
  assert.equal(verifyPrivateAclEvidence(observed.evidence, observed.currentSid, kind), true, `${kind} carries a protected private DACL`);
}

export async function createdSeed(stateRoot: string, options: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachSeed> {
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, options);
  assert.equal(created.status, "created", JSON.stringify(created));
  if (created.status !== "created") throw new Error("unreachable");
  return created.seed;
}

/** Bytes and identities of every store entry, to prove a refusal wrote nothing. */
export function snapshot(directory: string): Array<[string, string, bigint, bigint]> {
  return entries(directory).map((name) => {
    const path = join(directory, name);
    const stats = lstatSync(path, { bigint: true });
    return [name, stats.isFile() ? readFileSync(path).toString("base64") : "<non-file>", stats.ino, stats.mtimeNs];
  });
}

/** Synthetic values only: no real pipe, token, or provider conversation. */
export const DAEMON_ENDPOINT = "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox";
export const DAEMON_TOKEN = "synthetic-daemon-token-0123456789";
export const NEXT_PROVIDER_ID = "6a1f3e2d-4b5c-4d6e-8f70-819a2b3c4d5e";

export function daemonInbox(overrides: Record<string, unknown> = {}): NonNullable<NativeClaudeAttachRouteInput["windowsDaemonInbox"]> {
  return { sessionId: PROVIDER_ID, endpoint: DAEMON_ENDPOINT, hookToken: DAEMON_TOKEN, ...overrides } as
    NonNullable<NativeClaudeAttachRouteInput["windowsDaemonInbox"]>;
}
