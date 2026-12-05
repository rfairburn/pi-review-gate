import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeTest from "node:test";

import { canonicalStableJson } from "../src/canonical-json";
import {
  MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES,
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT,
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  createNativeClaudeAttachSeed,
  isNativeClaudeAttachLaunchId,
  isNativeClaudeAttachRouteForSeed,
  isNativeClaudeAttachRouteForTarget,
  nativeClaudeAttachProtectionSupport,
  nativeClaudeAttachRoutePath,
  nativeClaudeAttachSeedPath,
  readNativeClaudeAttachRoute,
  readNativeClaudeAttachRouteForLaunch,
  readNativeClaudeAttachSeed,
  writeNativeClaudeAttachRoute,
  writeNativeClaudeAttachRouteWithPublicationFence,
  type NativeClaudeAttachPublicationHooks,
  type NativeClaudeAttachRoute,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
} from "../src/session-host/native-claude-attach-routing-store";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";

/**
 * Focused hermetic tests for the hosted Claude attach rendezvous store (#912
 * storage primitives). Every state root is a fresh disposable directory under an
 * owned scratch root outside the checkout; nothing touches a real Pi agent
 * directory, and no relay, manager, or process is involved.
 */

const SCRATCH_PARENT = realpathSync(tmpdir());
// Every positive filesystem case below requires the platform this store itself
// considers verifiable; the dedicated refusal case covers every platform outside
// that policy, so neither one branches on a specific operating system.
const SUPPORTED = nativeClaudeAttachProtectionSupport() === "verifiable";
const test = SUPPORTED ? nodeTest : nodeTest.skip;
const WORKSPACE = SUPPORTED ? "/work/project" : "C:\\work\\project";
const PROVIDER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const EARLIER_ID = "5a2f6b9e-3d1c-4a8f-9b7e-2c6d5e4f3a1b";
const OWNER_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const SOCKET = "/tmp/prg-broker-transport.sock";
const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
const NEXT_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
const MCP_INSTANCE = "11111111-2222-4333-8444-555555555555";
const HOOK_INSTANCE = "22222222-3333-4444-8555-666666666666";
const REVIEW_INSTANCE = "33333333-4444-4555-8666-777777777777";
const MCP_TOKEN = "a".repeat(64);
const HOOK_TOKEN = "b".repeat(64);
const REVIEW_TOKEN = "9".repeat(64);
const INBOX_SOCKET = "/tmp/prg-claude-inbox.sock";
const INBOX_TOKEN = "c0ffee".repeat(8);
const TRANSCRIPT = SUPPORTED ? `/work/provider/${PROVIDER_ID}.jsonl` : `C:\\work\\provider\\${PROVIDER_ID}.jsonl`;
const OTHER_LAUNCH_ID = "0123456789abcdef0123456789abcdef";
const SEED_DOMAIN = "pi-review-gate-native-claude-attach-seed:v1";

function makeStateRoot(t: { after(fn: () => void): void }): string {
  // A private, disposable fixture directly under the canonical temp directory.
  const root = mkdtempSync(join(SCRATCH_PARENT, "prg-native-claude-attach-routing-store-tests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, "session-host");
  mkdirSync(stateRoot, { mode: 0o700 });
  if (SUPPORTED) chmodSync(stateRoot, 0o700);
  return stateRoot;
}

function mcpBootstrap(overrides: Record<string, unknown> = {}): NativeClaudeAttachRouteInput["mcpBootstrap"] {
  return {
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    type: "native_mcp_bootstrap",
    socketPath: SOCKET,
    generation: GENERATION,
    instanceId: MCP_INSTANCE,
    backend: "claude",
    token: MCP_TOKEN,
    ...overrides,
  } as NativeClaudeAttachRouteInput["mcpBootstrap"];
}

function statusBootstrap(overrides: Record<string, unknown> = {}): NativeClaudeAttachRouteInput["statusBootstrap"] {
  return {
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    socketPath: SOCKET,
    generation: GENERATION,
    instanceId: HOOK_INSTANCE,
    backend: "claude",
    token: HOOK_TOKEN,
    ...overrides,
  } as NativeClaudeAttachRouteInput["statusBootstrap"];
}

function reviewBootstrap(overrides: Record<string, unknown> = {}): NativeClaudeAttachRouteInput["reviewBootstrap"] {
  return {
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    socketPath: SOCKET,
    generation: GENERATION,
    instanceId: REVIEW_INSTANCE,
    backend: "claude",
    token: REVIEW_TOKEN,
    ...overrides,
  } as NativeClaudeAttachRouteInput["reviewBootstrap"];
}

function inbox(overrides: Record<string, unknown> = {}): NonNullable<NativeClaudeAttachRouteInput["inbox"]> {
  return { sessionId: PROVIDER_ID, socketPath: INBOX_SOCKET, hookToken: INBOX_TOKEN, ...overrides } as NonNullable<NativeClaudeAttachRouteInput["inbox"]>;
}

function routeInput(overrides: Record<string, unknown> = {}): NativeClaudeAttachRouteInput {
  return {
    workspace: WORKSPACE,
    slotId: "slot-1",
    providerConversationId: PROVIDER_ID,
    mcpBootstrap: mcpBootstrap(),
    statusBootstrap: statusBootstrap(),
    ...overrides,
  };
}

/** Both native lanes of one host generation move together. */
function nextGeneration(): Record<string, unknown> {
  return {
    mcpBootstrap: mcpBootstrap({ generation: NEXT_GENERATION }),
    statusBootstrap: statusBootstrap({ generation: NEXT_GENERATION }),
  };
}

function storeDir(stateRoot: string): string {
  return join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
}

function storeEntries(stateRoot: string): string[] {
  return existsSync(storeDir(stateRoot)) ? readdirSync(storeDir(stateRoot)).sort() : [];
}

/** Directory contents, compared as a set (readdir order is not contractual). */
function assertEntries(stateRoot: string, names: string[]): void {
  assert.deepEqual(storeEntries(stateRoot), [...names].sort());
}

async function createdSeed(stateRoot: string): Promise<NativeClaudeAttachSeed> {
  const created = await createNativeClaudeAttachSeed(stateRoot);
  assert.equal(created.status, "created");
  if (created.status !== "created") throw new Error("unreachable");
  return created.seed;
}

async function published(stateRoot: string, seed: NativeClaudeAttachSeed, input = routeInput()): Promise<string> {
  const result = await writeNativeClaudeAttachRoute(stateRoot, seed, input);
  assert.deepEqual(result, { status: "published", revision: 1 });
  const path = nativeClaudeAttachRoutePath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

function seedFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachSeedPath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

function routeFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachRoutePath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

/** The stable part of a loaded route, with the dynamic fields split off. */
function stable(route: NativeClaudeAttachRoute): Record<string, unknown> {
  const { updatedAt, launchSecretSha256, ...rest } = route;
  assert.match(launchSecretSha256, /^[0-9a-f]{64}$/);
  assert.ok(updatedAt.length > 0 && updatedAt.length <= 64);
  return rest as unknown as Record<string, unknown>;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function writeSeedDocument(path: string, seed: NativeClaudeAttachSeed): void {
  writeFileSync(path, `${JSON.stringify({
    format: NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT, version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    launchId: seed.launchId, secret: seed.secret, createdAt: seed.createdAt,
  })}\n`, { mode: 0o600 });
}

/** A complete, honestly digested route document for `launchId`, bound to `secret`. */
function routeDocumentBody(launchId: string, secret: string, input: NativeClaudeAttachRouteInput, revision = 1): string {
  const unsigned = {
    format: NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT,
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    revision,
    launchId,
    launchSecretSha256: sha256(`${SEED_DOMAIN}\n${secret}`),
    workspace: input.workspace,
    slotId: input.slotId,
    providerConversationId: input.providerConversationId,
    mcpBootstrap: input.mcpBootstrap,
    statusBootstrap: input.statusBootstrap,
    updatedAt: new Date().toISOString(),
  };
  return `${JSON.stringify({ ...unsigned, integritySha256: sha256(canonicalStableJson(unsigned)) })}\n`;
}

/** Atomically give `path` a fresh inode holding `bytes`, so identity fences fire. */
function replaceFile(path: string, bytes: Buffer | string): void {
  const temporary = `${path}.fixture-replacement`;
  writeFileSync(temporary, bytes, { mode: 0o600 });
  renameSync(temporary, path);
}

/** Replace `path` with byte-identical content under a NEW inode, and return them. */
function replaceIdenticalBytes(path: string): Buffer {
  const bytes = readFileSync(path);
  unlinkSync(path);
  writeFileSync(path, bytes, { mode: 0o600 });
  return bytes;
}

/** Leftover staging entries: a refused publication must keep its own file. */
function stagingResidue(stateRoot: string): string[] {
  return storeEntries(stateRoot).filter((name) => name.includes(".tmp."));
}

/** A policy whose every method fails the case: proves it is never consulted. */
function untouchablePolicy(calls: string[]): PeerStatePermissionPolicy {
  const record = (name: string) => (): never => {
    calls.push(name);
    throw new Error(`${name} must not be consulted`);
  };
  return {
    assertOwnerControlledDirectory: record("assertOwnerControlledDirectory"),
    assertReplacementProtectedAncestor: record("assertReplacementProtectedAncestor"),
    assertPrivateDirectory: record("assertPrivateDirectory"),
    assertPrivateFile: record("assertPrivateFile"),
    protectCreatedDirectory: record("protectCreatedDirectory"),
    protectCreatedFile: record("protectCreatedFile"),
  };
}

nodeTest("privacy is claimed only on platforms this store can verify", () => {
  assert.equal(nativeClaudeAttachProtectionSupport("linux"), "verifiable");
  assert.equal(nativeClaudeAttachProtectionSupport("darwin"), "verifiable");
  for (const platform of ["win32", "freebsd", "openbsd", "netbsd", "sunos", "aix", "cygwin"] as NodeJS.Platform[]) {
    assert.equal(nativeClaudeAttachProtectionSupport(platform), "unverifiable", platform);
  }
  // Windows is verifiable only with the explicit policy opt-in; no other
  // platform becomes verifiable through it, and a non-policy value is no opt-in.
  const policy = untouchablePolicy([]);
  assert.equal(nativeClaudeAttachProtectionSupport("win32", { windowsPermissions: policy }), "verifiable");
  assert.equal(nativeClaudeAttachProtectionSupport("win32", { windowsPermissions: {} as PeerStatePermissionPolicy }), "unverifiable");
  for (const platform of ["freebsd", "openbsd", "netbsd", "sunos", "aix", "cygwin"] as NodeJS.Platform[]) {
    assert.equal(nativeClaudeAttachProtectionSupport(platform, { windowsPermissions: policy }), "unverifiable", platform);
  }
});

test("POSIX storage never consults a supplied Windows policy and keeps its exact behavior", async (t) => {
  const stateRoot = makeStateRoot(t);
  const calls: string[] = [];
  const options = { windowsPermissions: untouchablePolicy(calls) };
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, options);
  assert.equal(created.status, "created");
  if (created.status !== "created") throw new Error("unreachable");
  const seed = created.seed;
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, seed.launchId, {}, options), { status: "loaded", seed });
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ inbox: inbox() }), {}, options),
    { status: "published", revision: 1 });
  const loaded = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options);
  assert.equal(loaded.status === "loaded" ? loaded.route.inbox?.sessionId : undefined, PROVIDER_ID, "POSIX keeps storing the inbox");
  assert.deepEqual(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed), {}, options),
    loaded.status === "loaded" ? loaded.route : undefined);
  assert.equal(statSync(routeFile(stateRoot, seed)).mode & 0o777, 0o600);
  assert.deepEqual(calls, [], "the Windows policy was never consulted");
});

test("the publication-fenced write is Windows-only: POSIX storage refuses it without consulting the fence or writing", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const calls: string[] = [];
  let consulted = 0;
  for (const options of [undefined, { windowsPermissions: untouchablePolicy(calls) }]) {
    assert.deepEqual(await writeNativeClaudeAttachRouteWithPublicationFence(stateRoot, seed, routeInput(),
      () => { consulted += 1; return true; }, {}, options), { status: "refused", reason: "unsupported-platform" });
  }
  assert.equal(consulted, 0, "the fence was never consulted");
  assert.deepEqual(calls, [], "the Windows policy was never consulted");
  assert.equal(existsSync(routeFile(stateRoot, seed)), false, "nothing was written");
  // The ordinary POSIX publication is unchanged.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput()), { status: "published", revision: 1 });
});

test("POSIX storage refuses the separate Windows daemon inbox family and keeps its documents unchanged", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  // Synthetic values only.
  const candidate = {
    sessionId: PROVIDER_ID, endpoint: "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox", hookToken: "synthetic-daemon-token-0123456789",
  };
  for (const input of [routeInput({ windowsDaemonInbox: candidate }), routeInput({ inbox: inbox(), windowsDaemonInbox: candidate })]) {
    assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, input), { status: "refused", reason: "invalid-route" });
  }
  assert.equal(existsSync(routeFile(stateRoot, seed)), false, "nothing was written");
  const path = await published(stateRoot, seed, routeInput({ inbox: inbox() }));
  assert.equal(readFileSync(path, "utf8").includes("windowsDaemonInbox"), false, "POSIX documents never carry the Windows member");

  // An honestly digested document carrying the Windows member is not a POSIX route.
  const unsigned = {
    format: NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT,
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    revision: 1,
    launchId: seed.launchId,
    launchSecretSha256: sha256(`${SEED_DOMAIN}\n${seed.secret}`),
    workspace: WORKSPACE,
    slotId: "slot-1",
    providerConversationId: PROVIDER_ID,
    mcpBootstrap: mcpBootstrap(),
    statusBootstrap: statusBootstrap(),
    windowsDaemonInbox: candidate,
    updatedAt: new Date().toISOString(),
  };
  replaceFile(path, `${JSON.stringify({ ...unsigned, integritySha256: sha256(canonicalStableJson(unsigned)) })}\n`);
  const before = readFileSync(path);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId), { status: "unavailable", reason: "malformed" });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)), undefined);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput()), { status: "refused", reason: "malformed" });
  assert.equal(readFileSync(path).equals(before), true, "the refused document is left exactly as found");
});

nodeTest("an unverifiable platform refuses every entry point and writes nothing", { skip: SUPPORTED }, async (t) => {
  const stateRoot = makeStateRoot(t);
  // A value that is not a complete permission policy is no Windows opt-in.
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot, {}, { windowsPermissions: {} as PeerStatePermissionPolicy }),
    { status: "refused", reason: "unsupported-platform" });
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot), { status: "refused", reason: "unsupported-platform" });
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, OTHER_LAUNCH_ID), {
    status: "unavailable", reason: "unsupported-platform",
  });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, OTHER_LAUNCH_ID), {
    status: "unavailable", reason: "unsupported-platform",
  });
  assert.equal(await readNativeClaudeAttachRoute(join(storeDir(stateRoot), `${OTHER_LAUNCH_ID}.seed.json`)), undefined);
  const seed: NativeClaudeAttachSeed = {
    version: 1, launchId: OTHER_LAUNCH_ID, secret: "f".repeat(64), createdAt: new Date().toISOString(),
  };
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput()),
    { status: "refused", reason: "unsupported-platform" });
  assert.equal(existsSync(storeDir(stateRoot)), false);
});

test("a state root that is not provably private is refused and never written into", async (t) => {
  const stateRoot = makeStateRoot(t);
  if (SUPPORTED) chmodSync(stateRoot, 0o755);
  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot), { status: "refused", reason: "invalid-state-root" });
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, OTHER_LAUNCH_ID), {
    status: "unavailable", reason: "invalid-state-root",
  });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, OTHER_LAUNCH_ID), {
    status: "unavailable", reason: "invalid-state-root",
  });
  assert.equal(existsSync(storeDir(stateRoot)), false);
});

test("seed create and read round-trip a private immutable per-launch authority", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  assert.match(seed.launchId, /^[0-9a-f]{32}$/);
  assert.match(seed.secret, /^[0-9a-f]{64}$/);
  assert.equal(isNativeClaudeAttachLaunchId(seed.launchId), true);

  const path = seedFile(stateRoot, seed);
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, seed.launchId), { status: "loaded", seed });
  if (SUPPORTED) {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(storeDir(stateRoot)).mode & 0o777, 0o700);
    assert.equal(lstatSync(path).nlink, 1);
  }
  // Only the seed, with no staging residue.
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`]);

  // A second NEW launch adds its own reference and never touches the first.
  const second = await createdSeed(stateRoot);
  assert.notEqual(second.launchId, seed.launchId);
  assert.notEqual(second.secret, seed.secret);
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, seed.launchId), { status: "loaded", seed });
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`, `${second.launchId}.seed.json`]);
});

test("seed create refuses an unusable state root and creates nothing", async (t) => {
  const stateRoot = makeStateRoot(t);
  const missing = join(stateRoot, "absent");
  assert.deepEqual(await createNativeClaudeAttachSeed(missing), { status: "refused", reason: "invalid-state-root" });
  assert.deepEqual(await createNativeClaudeAttachSeed("relative/root"), { status: "refused", reason: "invalid-state-root" });
  const file = join(stateRoot, "a-file");
  writeFileSync(file, "x", { mode: 0o600 });
  assert.deepEqual(await createNativeClaudeAttachSeed(file), { status: "refused", reason: "invalid-state-root" });
  if (SUPPORTED) {
    const linked = join(stateRoot, "linked-root");
    symlinkSync(stateRoot, linked);
    assert.deepEqual(await createNativeClaudeAttachSeed(linked), { status: "refused", reason: "invalid-state-root" });
  }
  assert.equal(existsSync(storeDir(stateRoot)), false);
});

test("launch references are strict hex and never select a path", async (t) => {
  const stateRoot = makeStateRoot(t);
  for (const bad of ["", "0123456789abcdef0123456789abcde", OTHER_LAUNCH_ID.toUpperCase(), `${OTHER_LAUNCH_ID}0`,
    `${OTHER_LAUNCH_ID.slice(0, 31)}g`, `${OTHER_LAUNCH_ID}..`, "../../../etc/passwd", "x".repeat(32)]) {
    assert.equal(isNativeClaudeAttachLaunchId(bad), false, `must refuse ${JSON.stringify(bad)}`);
    assert.equal(nativeClaudeAttachSeedPath(stateRoot, bad), undefined);
    assert.equal(nativeClaudeAttachRoutePath(stateRoot, bad), undefined);
    assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, bad), { status: "unavailable", reason: "invalid-launch-id" });
    assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, bad), {
      status: "unavailable", reason: "invalid-launch-id",
    });
  }
  // Absence is only reported for a genuine miss, and reading creates nothing.
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, OTHER_LAUNCH_ID), { status: "absent" });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, OTHER_LAUNCH_ID), { status: "absent" });
  assert.equal(existsSync(storeDir(stateRoot)), false);
  assert.equal(await readNativeClaudeAttachRoute(join(storeDir(stateRoot), `${OTHER_LAUNCH_ID}.seed.json`)), undefined);
});

test("the inherited seed path resolves the live route across a host rearm", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const inherited = seedFile(stateRoot, seed);

  await published(stateRoot, seed);
  const first = await readNativeClaudeAttachRoute(inherited);
  assert.ok(first !== undefined);
  assert.equal(first.revision, 1);
  assert.equal(first.mcpBootstrap.generation, GENERATION);

  // The very same inherited reference now resolves the NEXT host generation.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(nextGeneration())),
    { status: "published", revision: 2 });
  const second = await readNativeClaudeAttachRoute(inherited);
  assert.ok(second !== undefined);
  assert.equal(second.revision, 2);
  assert.equal(second.mcpBootstrap.generation, NEXT_GENERATION);
  assert.equal(second.statusBootstrap.generation, NEXT_GENERATION);
  assert.notEqual(first.mcpBootstrap.generation, second.mcpBootstrap.generation);

  // The route path is not an inherited reference: only the seed path resolves.
  assert.equal(await readNativeClaudeAttachRoute(routeFile(stateRoot, seed)), undefined);

  // A copied pair outside the named store directory resolves nothing either: the
  // inherited reference must be the store's own derived seed path.
  const copied = join(stateRoot, "copied-pair");
  mkdirSync(copied, { mode: 0o700 });
  if (SUPPORTED) chmodSync(copied, 0o700);
  copyFileSync(inherited, join(copied, `${seed.launchId}.seed.json`));
  copyFileSync(routeFile(stateRoot, seed), join(copied, `${seed.launchId}.json`));
  assert.equal(await readNativeClaudeAttachRoute(join(copied, `${seed.launchId}.seed.json`)), undefined);

  // A missing seed resolves nothing, and an existing route without its authority
  // is a refusal, never ordinary absence.
  unlinkSync(inherited);
  assert.equal(existsSync(routeFile(stateRoot, seed)), true);
  assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
    { status: "unavailable", reason: "seed-absent" });
});

test("the inherited seed path refuses a missing, foreign, or mismatched seed", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const inherited = seedFile(stateRoot, seed);
  await published(stateRoot, seed);
  assert.notEqual(await readNativeClaudeAttachRoute(inherited), undefined);
  const durable = readFileSync(inherited);

  // A seed whose embedded reference is not the reference its path names.
  writeSeedDocument(inherited, { ...seed, launchId: OTHER_LAUNCH_ID });
  assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, seed.launchId),
    { status: "unavailable", reason: "launch-mismatch" });
  replaceFile(inherited, durable);
  assert.notEqual(await readNativeClaudeAttachRoute(inherited), undefined);

  // A seed holding a different secret no longer authorizes this route.
  writeSeedDocument(inherited, { ...seed, secret: "f".repeat(64) });
  assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
  replaceFile(inherited, durable);

  // A seed document that is not a seed document at all.
  writeFileSync(inherited, "not json\n", { mode: 0o600 });
  assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
  replaceFile(inherited, durable);
  assert.notEqual(await readNativeClaudeAttachRoute(inherited), undefined);

  // The route sibling is derived, never searched: another name is refused.
  assert.equal(await readNativeClaudeAttachRoute(join(storeDir(stateRoot), "other.seed.json")), undefined);
  assert.equal(await readNativeClaudeAttachRoute(join(storeDir(stateRoot), `${OTHER_LAUNCH_ID}.seed.json`)), undefined);
});

test("a state root reached through a symlinked ancestor is refused and the real root is untouched", async (t) => {
  const stateRoot = makeStateRoot(t);
  if (!SUPPORTED) return;
  const alias = join(dirname(stateRoot), "alias");
  symlinkSync(stateRoot, alias);
  const seed = await createdSeed(stateRoot);
  await published(stateRoot, seed);

  for (const bad of [alias, `${alias}/`, join(alias, ".")]) {
    assert.deepEqual(await createNativeClaudeAttachSeed(bad), { status: "refused", reason: "invalid-state-root" }, bad);
    assert.deepEqual(await readNativeClaudeAttachSeed(bad, seed.launchId),
      { status: "unavailable", reason: "invalid-state-root" }, bad);
    assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(bad, seed.launchId),
      { status: "unavailable", reason: "invalid-state-root" }, bad);
    assert.deepEqual(await writeNativeClaudeAttachRoute(bad, seed, routeInput({ slotId: "slot-2" })),
      { status: "refused", reason: "invalid-state-root" }, bad);
  }
  // Nothing was created or changed through the alias: the real root still holds
  // exactly the seed and the first revision of the route.
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`, `${seed.launchId}.json`]);
  assert.equal((await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)))?.revision, 1);
});

test("route publish and read round-trip the exact typed record across a rearm", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed);

  const loaded = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId);
  assert.equal(loaded.status, "loaded");
  if (loaded.status !== "loaded") throw new Error("unreachable");
  assert.deepEqual(stable(loaded.route), {
    version: 1,
    launchId: seed.launchId,
    revision: 1,
    workspace: WORKSPACE,
    slotId: "slot-1",
    providerConversationId: PROVIDER_ID,
    // No separately supplied logical owner means exact identity, never a wildcard.
    ownerConversationId: PROVIDER_ID,
    mcpBootstrap: mcpBootstrap(),
    statusBootstrap: statusBootstrap(),
  });

  if (SUPPORTED) {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(lstatSync(path).nlink, 1);
  }
  const firstIdentity = lstatSync(path, { bigint: true });

  // A rearm republishes the same reference with the new generation's markers.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({
    ...nextGeneration(),
    providerConversationId: OWNER_ID,
    statusBootstrap: statusBootstrap({ generation: NEXT_GENERATION, claudeStatusLineOrdering: true }),
  })), { status: "published", revision: 2 });
  const reopened = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId);
  assert.equal(reopened.status, "loaded");
  if (reopened.status !== "loaded") throw new Error("unreachable");
  assert.deepEqual(stable(reopened.route), {
    version: 1,
    launchId: seed.launchId,
    revision: 2,
    workspace: WORKSPACE,
    slotId: "slot-1",
    providerConversationId: OWNER_ID,
    ownerConversationId: OWNER_ID,
    mcpBootstrap: mcpBootstrap({ generation: NEXT_GENERATION }),
    statusBootstrap: statusBootstrap({ generation: NEXT_GENERATION, claudeStatusLineOrdering: true }),
  });
  assert.notEqual(lstatSync(path, { bigint: true }).ino, firstIdentity.ino);
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`, `${seed.launchId}.json`]);

  // The loaded value is detached: mutating it cannot change what is stored.
  (reopened.route.slotId as string) = "mutated";
  const again = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId);
  assert.equal(again.status === "loaded" && again.route.slotId, "slot-1");
});

test("optional owner, review, transcript, and inbox fields round-trip exactly", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  await published(stateRoot, seed, routeInput({
    ownerConversationId: OWNER_ID,
    reviewBootstrap: reviewBootstrap(),
    transcriptPath: TRANSCRIPT,
    inbox: inbox(),
  }));
  const route = await readNativeClaudeAttachRoute(seedFile(stateRoot, seed));
  assert.ok(route !== undefined);
  assert.deepEqual(stable(route), {
    version: 1,
    launchId: seed.launchId,
    revision: 1,
    workspace: WORKSPACE,
    slotId: "slot-1",
    providerConversationId: PROVIDER_ID,
    ownerConversationId: OWNER_ID,
    mcpBootstrap: mcpBootstrap(),
    statusBootstrap: statusBootstrap(),
    reviewBootstrap: reviewBootstrap(),
    transcriptPath: TRANSCRIPT,
    inbox: inbox(),
  });
  // The owner id is retained separately from the provider id across a rearm.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({
    ownerConversationId: OWNER_ID,
    providerConversationId: EARLIER_ID,
  })), { status: "published", revision: 2 });
  const after = await readNativeClaudeAttachRoute(seedFile(stateRoot, seed));
  assert.equal(after?.ownerConversationId, OWNER_ID);
  assert.equal(after?.providerConversationId, EARLIER_ID);
});

test("route publication refuses every incompatible input without touching the store", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const bad: NativeClaudeAttachRouteInput[] = [
    // A Codex registration can never be a hosted Claude route.
    routeInput({ mcpBootstrap: mcpBootstrap({ backend: "codex" }) }),
    routeInput({ statusBootstrap: statusBootstrap({ backend: "codex" }) }),
    routeInput({ reviewBootstrap: reviewBootstrap({ backend: "codex" }) }),
    // Two host generations in one route is exactly what this store prevents.
    routeInput({ mcpBootstrap: mcpBootstrap({ generation: "cccccccc-1111-4111-8111-111111111111" }) }),
    routeInput({ statusBootstrap: statusBootstrap({ generation: "dddddddd-1111-4111-8111-111111111111" }) }),
    routeInput({ reviewBootstrap: reviewBootstrap({ generation: "eeeeeeee-1111-4111-8111-111111111111" }) }),
    // A different broker endpoint is a different host generation too.
    routeInput({ mcpBootstrap: mcpBootstrap({ socketPath: "/tmp/prg-other.sock" }) }),
    routeInput({ reviewBootstrap: reviewBootstrap({ socketPath: "/tmp/prg-other.sock" }) }),
    // Malformed bootstraps: nothing half-validated is ever stored.
    routeInput({ mcpBootstrap: { ...mcpBootstrap(), extra: 1 } }),
    routeInput({ mcpBootstrap: { ...mcpBootstrap(), type: "native_hook_bootstrap" } }),
    routeInput({ mcpBootstrap: mcpBootstrap({ token: "not-a-token" }) }),
    routeInput({ statusBootstrap: statusBootstrap({ socketPath: "relative.sock" }) }),
    routeInput({ statusBootstrap: statusBootstrap({ instanceId: "not an id" }) }),
    // Tuple: every part is required, exact, and canonical.
    routeInput({ workspace: "work/project" }),
    routeInput({ workspace: `${WORKSPACE}/` }),
    routeInput({ workspace: "/work/../work/project" }),
    routeInput({ workspace: "" }),
    routeInput({ slotId: "" }),
    routeInput({ slotId: "slot\n1" }),
    routeInput({ slotId: "s".repeat(129) }),
    routeInput({ providerConversationId: "latest" }),
    routeInput({ providerConversationId: `${PROVIDER_ID} ` }),
    routeInput({ ownerConversationId: "original" }),
    routeInput({ ownerConversationId: `${OWNER_ID.toUpperCase()}x` }),
    // Transcript: only this conversation's own provider file name is accepted.
    routeInput({ transcriptPath: `/work/provider/${OWNER_ID}.jsonl` }),
    routeInput({ transcriptPath: `/work/provider/${PROVIDER_ID}.json` }),
    routeInput({ transcriptPath: `provider/${PROVIDER_ID}.jsonl` }),
    routeInput({ transcriptPath: `/work/provider/../provider/${PROVIDER_ID}.jsonl` }),
    routeInput({ transcriptPath: `/work/provider/${PROVIDER_ID}.jsonl/../../etc/passwd` }),
    // Inbox: a half pair, a malformed endpoint, or an extra field is refused.
    routeInput({ inbox: { sessionId: PROVIDER_ID, socketPath: INBOX_SOCKET } }),
    routeInput({ inbox: { sessionId: PROVIDER_ID, hookToken: INBOX_TOKEN } }),
    routeInput({ inbox: { socketPath: "inbox.sock", hookToken: INBOX_TOKEN } }),
    routeInput({ inbox: { sessionId: PROVIDER_ID, socketPath: `${INBOX_SOCKET}/`, hookToken: INBOX_TOKEN } }),
    routeInput({ inbox: { sessionId: PROVIDER_ID, socketPath: INBOX_SOCKET, hookToken: "" } }),
    routeInput({ inbox: { sessionId: PROVIDER_ID, socketPath: INBOX_SOCKET, hookToken: INBOX_TOKEN, extra: 1 } }),
    routeInput({ inbox: { socketPath: INBOX_SOCKET, hookToken: INBOX_TOKEN } }),
    // An announcement from another conversation is never re-labelled to this one.
    routeInput({ inbox: inbox({ sessionId: EARLIER_ID }) }),
    routeInput({ inbox: inbox({ sessionId: OWNER_ID }) }),
  ];
  for (const input of bad) {
    assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, input),
      { status: "refused", reason: "invalid-route" }, `must refuse ${JSON.stringify(Object.keys(input))}`);
  }
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`]);
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)), undefined);
});

test("an inbox from the previous conversation is refused after a provider UUID change", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  // The launch started as EARLIER_ID and announced its inbox there.
  await published(stateRoot, seed, routeInput({
    providerConversationId: EARLIER_ID,
    inbox: inbox({ sessionId: EARLIER_ID }),
  }));
  // Claude continued into a new provider UUID. The still-inherited announcement
  // belongs to the earlier conversation, so it must be refused, not re-labelled.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({
    providerConversationId: PROVIDER_ID,
    inbox: inbox({ sessionId: EARLIER_ID }),
  })), { status: "refused", reason: "invalid-route" });
  const stale = await readNativeClaudeAttachRoute(seedFile(stateRoot, seed));
  assert.equal(stale?.providerConversationId, EARLIER_ID);
  assert.deepEqual(stale?.inbox, { sessionId: EARLIER_ID, socketPath: INBOX_SOCKET, hookToken: INBOX_TOKEN });
  // The new conversation's own announcement is accepted.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({
    providerConversationId: PROVIDER_ID,
    inbox: inbox({ sessionId: PROVIDER_ID }),
  })), { status: "published", revision: 2 });
  const fresh = await readNativeClaudeAttachRoute(seedFile(stateRoot, seed));
  assert.deepEqual(fresh?.inbox, { sessionId: PROVIDER_ID, socketPath: INBOX_SOCKET, hookToken: INBOX_TOKEN });
});

test("route publication refuses an invalid seed object and an absent or tampered durable seed", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const badSeed = {
    version: 1,
    launchId: "zz",
    secret: seed.secret,
    createdAt: new Date().toISOString(),
  } as unknown as NativeClaudeAttachSeed;
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, badSeed, routeInput()),
    { status: "refused", reason: "invalid-seed" });
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, { ...seed, extra: 1 } as unknown as NativeClaudeAttachSeed,
    routeInput()), { status: "refused", reason: "invalid-seed" });

  // No durable seed: nothing is published for an unproved launch.
  const orphan = join(stateRoot, "orphan-root");
  mkdirSync(orphan, { mode: 0o700 });
  if (SUPPORTED) chmodSync(orphan, 0o700);
  assert.deepEqual(await writeNativeClaudeAttachRoute(orphan, seed, routeInput()),
    { status: "refused", reason: "seed-absent" });
  assertEntries(orphan, []);

  // The durable seed must still be exactly this seed.
  const file = seedFile(stateRoot, seed);
  const tampered = { ...seed, secret: "f".repeat(64) };
  writeSeedDocument(file, tampered);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput()),
    { status: "refused", reason: "seed-mismatch" });
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, tampered, routeInput()),
    { status: "published", revision: 1 });
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`, `${seed.launchId}.json`]);
});

test("removing or replacing the durable seed before commit refuses the commit", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed);
  const committed = readFileSync(path);
  const seedPath = seedFile(stateRoot, seed);
  const durableSeed = readFileSync(seedPath);

  for (const disturb of ["remove", "replace"] as const) {
    const result = await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-2" }), {
      beforeCommit: () => {
        if (disturb === "remove") unlinkSync(seedPath);
        else writeSeedDocument(seedPath, { ...seed, secret: "e".repeat(64) });
      },
    });
    assert.deepEqual(result, { status: "refused", reason: "unsafe-path" }, disturb);
    // The prior route is exactly what it was, and no staging entry was left.
    replaceFile(seedPath, durableSeed);
    assert.equal(readFileSync(path).equals(committed), true, disturb);
    assertEntries(stateRoot, [`${seed.launchId}.seed.json`, `${seed.launchId}.json`]);
  }
  const loaded = await readNativeClaudeAttachRoute(seedPath);
  assert.equal(loaded?.slotId, "slot-1");
});

test("a committed route bound to another seed is never replaced", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const other = await createdSeed(stateRoot);
  await published(stateRoot, seed);
  // A structurally valid, honestly digested route for `other`'s path, but bound
  // to `seed`'s authority: it is not this launch's entry to replace.
  const path = routeFile(stateRoot, other);
  const body = routeDocumentBody(other.launchId, seed.secret, routeInput());
  writeFileSync(path, body, { mode: 0o600 });
  const before = { ino: lstatSync(path, { bigint: true }).ino, bytes: readFileSync(path) };
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, other, routeInput()),
    { status: "refused", reason: "launch-mismatch" });
  assert.equal(lstatSync(path, { bigint: true }).ino, before.ino);
  assert.equal(readFileSync(path).equals(before.bytes), true);
  // Reading that path with `other`'s own authority reports the binding failure
  // through both entry points: a route is never returned without its seed.
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, other.launchId),
    { status: "unavailable", reason: "launch-mismatch" });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, other)), undefined);
  assertEntries(stateRoot, [
    `${seed.launchId}.seed.json`, `${seed.launchId}.json`,
    `${other.launchId}.seed.json`, `${other.launchId}.json`,
  ]);
});

test("a byte-identical replacement of the staging file is never committed", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed);
  const committed = readFileSync(path);

  // The route path: between validation and commit, this call's staging file is
  // replaced with byte-identical content under a NEW inode. The bytes match, so
  // only the recorded exclusive-create identity can catch it.
  let replacement: Buffer | undefined;
  const result = await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-2" }), {
    beforeCommit: (staged) => { replacement = replaceIdenticalBytes(staged); },
  });
  assert.deepEqual(result, { status: "refused", reason: "unsafe-path" });
  assert.equal(readFileSync(path).equals(committed), true);
  // The replacement is neither adopted nor cleaned up by this call.
  assert.ok(replacement !== undefined);
  const residue = stagingResidue(stateRoot);
  assert.equal(residue.length, 1);
  assert.equal(readFileSync(join(storeDir(stateRoot), residue[0]!)).equals(replacement), true);
  unlinkSync(join(storeDir(stateRoot), residue[0]!));
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`, `${seed.launchId}.json`]);

  // The seed path: the same substitution before the no-overwrite link must not
  // publish a seed the store did not create.
  const before = storeEntries(stateRoot);
  let seedReplacement: Buffer | undefined;
  const created = await createNativeClaudeAttachSeed(stateRoot, {
    beforeCommit: (staged) => { seedReplacement = replaceIdenticalBytes(staged); },
  });
  assert.deepEqual(created, { status: "refused", reason: "unsafe-path" });
  assert.ok(seedReplacement !== undefined);
  // No new seed exists, and the replacement is left for a human to inspect.
  assert.equal(storeEntries(stateRoot).filter((name) => name.endsWith(".seed.json")).length, 1);
  const leftovers = stagingResidue(stateRoot);
  assert.equal(leftovers.length, 1);
  assert.equal(readFileSync(join(storeDir(stateRoot), leftovers[0]!)).equals(seedReplacement), true);
  assert.deepEqual(storeEntries(stateRoot).filter((name) => !name.includes(".tmp.")), before);
  // A normal publication still works afterwards.
  assert.equal((await createNativeClaudeAttachSeed(stateRoot)).status, "created");
});

test("the refused-step diagnostic names the stopping step only after a write settles, and never changes its result", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const steps: string[] = [];
  const onRefused = (step: string): void => { steps.push(step); };
  // A publication reports nothing.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), { onRefused }),
    { status: "published", revision: 1 });
  assert.equal(steps.length, 0, "a publication reports no step");
  const path = routeFile(stateRoot, seed);
  const committed = readFileSync(path);

  // A staging entry replaced before commit fails the staging read-back; the
  // diagnostic is called once, after the call's own outcome is decided.
  let replacement: Buffer | undefined;
  let reportedBeforeSettled = false;
  let settled = false;
  const pending = writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-2" }), {
    beforeCommit: (staged) => { replacement = replaceIdenticalBytes(staged); },
    onRefused: (step) => { steps.push(step); reportedBeforeSettled = settled === false; },
  });
  assert.deepEqual(await pending.finally(() => { settled = true; }), { status: "refused", reason: "unsafe-path" });
  assert.deepEqual(steps, ["staging-readback:stamp"]);
  assert.equal(reportedBeforeSettled, true, "reported as part of the write, never later");
  assert.equal(readFileSync(path).equals(committed), true);
  const residue = stagingResidue(stateRoot);
  assert.equal(residue.length, 1);
  assert.equal(readFileSync(join(storeDir(stateRoot), residue[0]!)).equals(replacement!), true);
  unlinkSync(join(storeDir(stateRoot), residue[0]!));

  // A throwing test hook fails the write at that hook, its own staging removed.
  steps.length = 0;
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-3" }), {
    beforeCommit: () => { throw new Error("synthetic hook failure"); },
    onRefused,
  }), { status: "failed", reason: "publication-failed" });
  assert.deepEqual(steps, ["before-commit-hook"]);
  assert.deepEqual(stagingResidue(stateRoot), []);

  // A throwing diagnostic changes nothing.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-4" }), {
    beforeStaging: () => { throw new Error("synthetic hook failure"); },
    onRefused: () => { throw new Error("synthetic diagnostic failure"); },
  }), { status: "failed", reason: "publication-failed" });
  assert.equal(readFileSync(path).equals(committed), true);
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`, `${seed.launchId}.json`]);
});

test("a hostile refused-step diagnostic never changes a promised result and never holds the route queue", { timeout: 30_000 }, async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  // Every way of reaching `onRefused` other than an own data property: a
  // throwing accessor, an inherited function, and a proxy whose descriptor and
  // `onRefused` reads throw. None is ever read as a value or called.
  let hostileReads = 0;
  const inherited: string[] = [];
  const failBeforeStaging = (): never => { throw new Error("synthetic hook failure"); };
  const accessor = (extra: NativeClaudeAttachPublicationHooks = {}): NativeClaudeAttachPublicationHooks =>
    Object.defineProperty({ ...extra }, "onRefused", {
      enumerable: true,
      get: () => { hostileReads += 1; throw new Error("synthetic diagnostic getter failure"); },
    });
  const prototypeOnly = Object.assign(
    Object.create({ onRefused: (step: string): void => { inherited.push(step); } }) as NativeClaudeAttachPublicationHooks,
    { beforeStaging: failBeforeStaging },
  );
  const proxied = new Proxy<NativeClaudeAttachPublicationHooks>({ beforeStaging: failBeforeStaging }, {
    getOwnPropertyDescriptor: () => { throw new Error("synthetic descriptor failure"); },
    get: (target, key, receiver) => {
      if (key === "onRefused") {
        hostileReads += 1;
        throw new Error("synthetic diagnostic getter failure");
      }
      return Reflect.get(target, key, receiver) as unknown;
    },
  });

  // A publication never looks for a diagnostic.
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), accessor()),
    { status: "published", revision: 1 });
  assert.equal(hostileReads, 0, "a publication never reads the diagnostic");
  const path = routeFile(stateRoot, seed);

  // Non-publications queued ahead of an ordinary same-route write: each keeps
  // its own promised result, and the later write still gets its turn and
  // publishes. The first is a store refusal: a valid-shaped seed for the same
  // launch (so the same route queue) whose secret does not match the durable one.
  const mismatched: NativeClaudeAttachSeed = { ...seed, secret: "f".repeat(64) };
  const refusal = writeNativeClaudeAttachRoute(stateRoot, mismatched, routeInput({ slotId: "slot-2" }), accessor());
  const failures = [
    writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-2" }), accessor({ beforeStaging: failBeforeStaging })),
    writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-3" }), prototypeOnly),
    writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-4" }), proxied),
  ];
  const next = writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-5" }));
  assert.deepEqual(await refusal, { status: "refused", reason: "seed-mismatch" });
  for (const failed of failures) assert.deepEqual(await failed, { status: "failed", reason: "publication-failed" });
  assert.deepEqual(await next, { status: "published", revision: 2 });
  assert.equal(hostileReads, 0, "a hostile diagnostic is never read");
  assert.deepEqual(inherited, [], "an inherited diagnostic is never called");
  assert.equal((await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)))?.slotId, "slot-5");
  assert.equal(existsSync(path), true);
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`, `${seed.launchId}.json`]);

  // An own data-property diagnostic is still reported directly, once.
  const steps: string[] = [];
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-6" }), {
    beforeStaging: failBeforeStaging,
    onRefused: (step) => { steps.push(step); },
  }), { status: "failed", reason: "publication-failed" });
  assert.deepEqual(steps, ["before-staging-hook"]);
});

test("a staging entry whose stamps change without its bytes is never committed", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed);
  const committed = readFileSync(path);
  const seedPath = seedFile(stateRoot, seed);
  const durableSeed = readFileSync(seedPath);
  // A rewrite that keeps the bytes and the inode but moves the modification time
  // is still a different entry: only the content stamps prove what was validated.
  const past = new Date(Date.UTC(2000, 0, 1));
  const touch = (staged: string): void => utimesSync(staged, past, past);

  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-2" }),
    { beforeCommit: touch }), { status: "refused", reason: "unsafe-path" });
  assert.equal(readFileSync(path).equals(committed), true);
  assert.equal(readFileSync(seedPath).equals(durableSeed), true);
  assert.equal((await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)))?.revision, 1);

  assert.deepEqual(await createNativeClaudeAttachSeed(stateRoot, { beforeCommit: touch }),
    { status: "refused", reason: "unsafe-path" });
  assert.equal(readFileSync(seedPath).equals(durableSeed), true);
  assert.equal(readFileSync(path).equals(committed), true);
  // Exact-stamp cleanup cannot prove an entry whose stamps moved is still this
  // call's file, so each refusal leaves only its own staging name behind — never
  // adopted, never overwritten, and never read back as a stored record.
  assert.equal(stagingResidue(stateRoot).length, 2);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-2" })),
    { status: "published", revision: 2 });
  assert.equal(stagingResidue(stateRoot).length, 2);
  const loaded = await readNativeClaudeAttachRoute(seedFile(stateRoot, seed));
  assert.equal(loaded?.revision, 2);
  assert.equal(loaded?.slotId, "slot-2");
});

test("a seed whose staging link cannot be dropped is not reported as created", async (t) => {
  const stateRoot = makeStateRoot(t);
  const existing = await createdSeed(stateRoot);
  await published(stateRoot, existing);
  // Deterministic unlink failure for this call's staging name only: the store must
  // not report a rendezvous that its own reader would refuse for having two links.
  const nodeFs = require("node:fs") as typeof import("node:fs");
  const realUnlink = nodeFs.unlinkSync;
  let injected = 0;
  const failingUnlink = ((target: string, ...rest: unknown[]): void => {
    if (typeof target === "string" && target.includes(".tmp.") && target.startsWith(storeDir(stateRoot))) {
      injected += 1;
      const error = new Error("injected unlink failure") as NodeJS.ErrnoException;
      error.code = "EIO";
      throw error;
    }
    return realUnlink(target as string, ...(rest as []));
  }) as typeof nodeFs.unlinkSync;
  let created: Awaited<ReturnType<typeof createNativeClaudeAttachSeed>> | undefined;
  try {
    nodeFs.unlinkSync = failingUnlink;
    created = await createNativeClaudeAttachSeed(stateRoot);
  } finally {
    nodeFs.unlinkSync = realUnlink;
  }
  assert.ok(created !== undefined);
  assert.equal(injected > 0, true, "the injected unlink failure must have been reached");
  assert.notEqual(created.status, "created");
  assert.deepEqual(created, { status: "failed", reason: "publication-failed" });
  // The unproven seed is left untouched rather than claimed: it still has the
  // second link, so both readers refuse it, and the staging name survives.
  const seeds = storeEntries(stateRoot).filter((name) => name.endsWith(".seed.json"));
  assert.equal(seeds.length, 2);
  const orphanName = seeds.find((name) => name !== `${existing.launchId}.seed.json`)!;
  const orphanLaunchId = orphanName.slice(0, 32);
  assert.equal(lstatSync(join(storeDir(stateRoot), orphanName)).nlink, 2);
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, orphanLaunchId), {
    status: "unavailable", reason: "unsafe-path",
  });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, orphanLaunchId), {
    status: "unavailable", reason: "unsafe-path",
  });
  assert.equal(stagingResidue(stateRoot).length, 1);
  // The healthy launch is unaffected and a fresh one still works.
  assert.notEqual(await readNativeClaudeAttachRoute(seedFile(stateRoot, existing)), undefined);
  assert.equal((await createNativeClaudeAttachSeed(stateRoot)).status, "created");
});

test("route publication never overwrites an unsafe or foreign entry", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed);
  const honest = readFileSync(path, "utf8");
  const corrupted = honest.replace(/"integritySha256":"[0-9a-f]{64}"/u, `"integritySha256":"${"0".repeat(64)}"`);
  assert.notEqual(corrupted, honest);
  const unsafe: [string, string][] = [
    [corrupted, "integrity-mismatch"],
    ["not json at all\n", "malformed"],
    ["\ufeff{}\n", "malformed"],
    ["[]\n", "malformed"],
    [`{"format":"other","version":1}\n`, "malformed"],
    [`{"format":"${NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT}","version":2}\n`, "unsupported-version"],
    // A honestly digested record for another launch at this path is refused too.
    [routeDocumentBody(OTHER_LAUNCH_ID, seed.secret, routeInput()), "launch-mismatch"],
    // Unbounded nesting is refused by the schema, never walked by a serializer.
    [`${"[".repeat(2_000)}${"]".repeat(2_000)}\n`, "malformed"],
    [`${JSON.stringify({ ...routeInput(), inbox: ["x".repeat(64)] })}\n`, "malformed"],
  ];
  for (const [body, reason] of unsafe) {
    if (existsSync(path)) unlinkSync(path);
    writeFileSync(path, body, { mode: 0o600 });
    const before = { bytes: readFileSync(path), ino: lstatSync(path, { bigint: true }).ino };
    const result = await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput());
    assert.equal(result.status, "refused", reason);
    if (result.status === "refused") assert.equal(result.reason, reason);
    assert.equal(readFileSync(path).equals(before.bytes), true, `bytes must survive ${reason}`);
    assert.equal(lstatSync(path, { bigint: true }).ino, before.ino);
    // The relay reader refuses it too, without throwing.
    assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)), undefined, reason);
  }
  unlinkSync(path);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput()),
    { status: "published", revision: 1 });
});

test("a malformed record with unvalidated nesting is refused by readers without throwing", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed);
  const honest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  // Its own honest digest, plus unvalidated nesting inside an optional field.
  const junk = Array.from({ length: 12 }, (_, i) => ({ [`k${i}`]: ["v0", "v1", "v2"] }));
  const hostile = { ...honest, inbox: { ...inbox(), junk } };
  assert.ok(JSON.stringify(hostile).length < MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES);
  writeFileSync(path, `${JSON.stringify(hostile)}\n`, { mode: 0o600 });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)), undefined);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
    { status: "unavailable", reason: "malformed" });
  // The same shape under a core field is refused the same way.
  writeFileSync(path, `${JSON.stringify({ ...honest, slotId: junk })}\n`, { mode: 0o600 });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)), undefined);
  // Deep nesting under a core field is refused by the depth bound itself, so no
  // serializer is ever handed an unvalidated record.
  const deep = `${JSON.stringify({ ...honest, slotId: Array(200).fill([["x"]]) })}\n`;
  assert.ok(deep.length < MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES);
  writeFileSync(path, deep, { mode: 0o600 });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
    { status: "unavailable", reason: "malformed" });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)), undefined);
});

/** Insert `member` as an additional member immediately before `anchor`. */
function insertMember(text: string, anchor: string, member: string): string {
  const at = text.indexOf(anchor);
  assert.ok(at >= 0, `anchor ${anchor} must be present`);
  return `${text.slice(0, at)}${member},${text.slice(at)}`;
}

test("duplicate and escaped-equivalent members never parse, including nested credentials", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed, routeInput({ inbox: inbox() }));
  const honest = readFileSync(path, "utf8");
  const inherited = seedFile(stateRoot, seed);
  const token = JSON.stringify(MCP_TOKEN);
  assert.ok(honest.includes(token) && honest.includes(`"slotId":"slot-1"`));

  // `JSON.parse` keeps only the LAST of duplicate members, so every variant below
  // still yields the record this store wrote — with an honest digest — while the
  // document itself says something else. None of them is accepted.
  const ambiguous: [string, string][] = [
    // A repeated top-level member.
    ["duplicate top-level", insertMember(honest, '"revision":1', '"revision":1')],
    // The same member spelled with an escape: one key to JSON.parse, two in the text.
    ["escaped-equivalent top-level", insertMember(honest, '"revision":1', `"\\u0072evision":1`)],
    // A repeated credential inside the nested bootstrap object.
    ["duplicate nested token", insertMember(honest, `"token":${token}`, `"token":${token}`)],
    // The same nested credential, escape-spelled.
    ["escaped-equivalent nested token", insertMember(honest, `"token":${token}`, `"\\u0074oken":${token}`)],
    // A later duplicate that CHANGES the meaning of the record the reader sees.
    ["conflicting later member", insertMember(honest, '"mcpBootstrap":', '"slotId":"intruder",')],
  ];
  for (const [label, body] of ambiguous) {
    writeFileSync(path, body, { mode: 0o600 });
    assert.notEqual(body, honest, label);
    assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
      { status: "unavailable", reason: "malformed" }, label);
    assert.equal(await readNativeClaudeAttachRoute(inherited), undefined, label);
    // Publication refuses it too, without adopting or repairing it.
    assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput()),
      { status: "refused", reason: "malformed" }, label);
    assert.equal(readFileSync(path, "utf8"), body, label);
  }
  // The store's own bytes are what round-trips: an ordinary republish still works
  // once the ambiguous entry is gone, and its text is exactly its own encoding.
  unlinkSync(path);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ inbox: inbox() })),
    { status: "published", revision: 1 });
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(JSON.parse(readFileSync(path, "utf8"))) + "\n");
  assert.notEqual(await readNativeClaudeAttachRoute(inherited), undefined);
});

test("a seed document with duplicate or escaped-equivalent members never parses", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const inherited = seedFile(stateRoot, seed);
  await published(stateRoot, seed);
  const honest = readFileSync(inherited, "utf8");
  const secret = JSON.stringify(seed.secret);
  assert.ok(honest.includes(`"secret":${secret}`));
  const ambiguous: [string, string][] = [
    ["duplicate secret", insertMember(honest, `"secret":${secret}`, `"secret":${secret}`)],
    ["escaped-equivalent secret", insertMember(honest, `"secret":${secret}`, `"\\u0073ecret":${secret}`)],
    // A later duplicate that swaps which secret the reader would act on.
    ["conflicting later secret", insertMember(honest, '"createdAt":', `"secret":"${"f".repeat(64)}",`)],
  ];
  for (const [label, body] of ambiguous) {
    writeFileSync(inherited, body, { mode: 0o600 });
    assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, seed.launchId),
      { status: "unavailable", reason: "malformed" }, label);
    assert.equal(await readNativeClaudeAttachRoute(inherited), undefined, label);
    assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput()),
      { status: "refused", reason: "malformed" }, label);
    assert.equal(readFileSync(inherited, "utf8"), body, label);
  }
  // The store's own bytes parse again, and the route still resolves.
  writeFileSync(inherited, honest, { mode: 0o600 });
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, seed.launchId), { status: "loaded", seed });
  assert.notEqual(await readNativeClaudeAttachRoute(inherited), undefined);
});

test("an unverifiable store directory refuses the seed read without opening the entry", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  await published(stateRoot, seed);
  const seedPath = seedFile(stateRoot, seed);
  const dir = storeDir(stateRoot);
  const loaded = await readNativeClaudeAttachSeed(stateRoot, seed.launchId);
  assert.equal(loaded.status, "loaded");

  // The store directory is unsafe BEFORE the read starts. The seed must not be
  // opened at all: an entry that becomes private and loses that protection during
  // an awaited read can therefore never be handed back as authority.
  chmodSync(dir, 0o755);
  const promises = require("node:fs/promises") as { open: (...args: unknown[]) => Promise<unknown> };
  const realOpen = promises.open;
  const opened: unknown[] = [];
  promises.open = async (...args: unknown[]): Promise<unknown> => {
    opened.push(args[0]);
    return realOpen(...args);
  };
  let loosened: Awaited<ReturnType<typeof readNativeClaudeAttachSeed>> | undefined;
  try {
    loosened = await readNativeClaudeAttachSeed(stateRoot, seed.launchId);
  } finally {
    promises.open = realOpen;
    chmodSync(dir, 0o700);
  }
  assert.deepEqual(loosened, { status: "unavailable", reason: "unsafe-path" });
  assert.deepEqual(opened, [], "the seed entry must not be opened through an unverifiable store");

  // A symlinked store is refused the same way, again without opening anything.
  const outside = join(dirname(stateRoot), "outside-seed-store");
  mkdirSync(outside, { mode: 0o700 });
  chmodSync(outside, 0o700);
  renameSync(dir, `${dir}.real`);
  symlinkSync(outside, dir);
  const aliased = await readNativeClaudeAttachSeed(stateRoot, seed.launchId);
  assert.deepEqual(aliased, { status: "unavailable", reason: "unsafe-path" });
  assert.deepEqual(readdirSync(outside), []);
  unlinkSync(dir);
  renameSync(`${dir}.real`, dir);

  // Nothing was written or moved: the same read succeeds again.
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, seed.launchId), loaded);
  assert.notEqual(await readNativeClaudeAttachRoute(seedPath), undefined);
});

test("a store directory loosened during the awaited seed close is refused", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const seedPath = seedFile(stateRoot, seed);
  const dir = storeDir(stateRoot);
  const loaded = await readNativeClaudeAttachSeed(stateRoot, seed.launchId);
  assert.equal(loaded.status, "loaded");

  // The lower-level reader awaits the descriptor close after its last pathname and
  // directory check, so the race is injected exactly there: the mode loosens while
  // that close is being awaited.
  type OpenedHandle = { path: string | Buffer; close(): Promise<void> };
  const promises = require("node:fs/promises") as {
    open: (...args: unknown[]) => Promise<OpenedHandle>;
  };
  const realOpen = promises.open;
  let fired = 0;
  promises.open = async (opened: unknown, ...rest: unknown[]): Promise<OpenedHandle> => {
    const handle = await realOpen(opened, ...rest);
    if (opened === seedPath) {
      const realClose = handle.close.bind(handle);
      handle.close = async (): Promise<void> => {
        fired += 1;
        chmodSync(dir, 0o755);
        await realClose();
      };
    }
    return handle;
  };
  let result: Awaited<ReturnType<typeof readNativeClaudeAttachSeed>> | undefined;
  try {
    result = await readNativeClaudeAttachSeed(stateRoot, seed.launchId);
  } finally {
    promises.open = realOpen;
    chmodSync(dir, 0o700);
  }
  assert.equal(fired, 1, "the loosening must have landed inside the awaited close");
  assert.deepEqual(result, { status: "unavailable", reason: "changed-while-reading" });
  // Nothing was written: the entry and the private mode are intact, and the seed
  // reads again once the directory is the verified one.
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, seed.launchId), loaded);
});

test("unsafe route entries are refused by both readers and never followed", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed);
  const inherited = seedFile(stateRoot, seed);
  const route = await readNativeClaudeAttachRoute(inherited);
  assert.ok(route !== undefined);

  if (SUPPORTED) {
    // A symlink at the exact path is refused, and its target is never read.
    const elsewhere = join(stateRoot, "elsewhere.json");
    writeFileSync(elsewhere, readFileSync(path), { mode: 0o600 });
    const real = `${path}.real`;
    renameSync(path, real);
    symlinkSync(elsewhere, path);
    assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
    assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
      { status: "unavailable", reason: "unsafe-path" });
    unlinkSync(path);
    renameSync(real, path);
    assert.deepEqual(await readNativeClaudeAttachRoute(inherited), route);

    // A hard link (bytes reachable from another name) is refused.
    const hard = join(storeDir(stateRoot), "extra-link");
    linkSync(path, hard);
    assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
    unlinkSync(hard);
    assert.deepEqual(await readNativeClaudeAttachRoute(inherited), route);

    // Group or other access on the entry or its directory is refused.
    chmodSync(path, 0o644);
    assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
      { status: "unavailable", reason: "unsafe-path" });
    chmodSync(path, 0o600);
    assert.deepEqual(await readNativeClaudeAttachRoute(inherited), route);
    const dir = storeDir(stateRoot);
    const dirMode = statSync(dir).mode & 0o777;
    chmodSync(dir, 0o755);
    assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
      { status: "unavailable", reason: "unsafe-path" });
    assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
    chmodSync(dir, dirMode);
    assert.deepEqual(await readNativeClaudeAttachRoute(inherited), route);
  }

  // An oversized entry is refused before its bytes are used. It sits on a path
  // whose durable seed is present, so the read really reaches the size check.
  writeFileSync(path,
    `${JSON.stringify(routeInput({ slotId: "s".repeat(10_000) }))}${" ".repeat(MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES)}\n`,
    { mode: 0o600 });
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
    { status: "unavailable", reason: "oversized" });
  assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
  unlinkSync(path);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId), { status: "absent" });
});

test("a symlinked store directory fails closed, even for a missing leaf", async (t) => {
  const stateRoot = makeStateRoot(t);
  if (SUPPORTED) {
    const outside = join(dirname(stateRoot), "outside-store");
    mkdirSync(outside, { mode: 0o700 });
    chmodSync(outside, 0o700);
    symlinkSync(outside, storeDir(stateRoot));
    // A missing leaf inside a symlinked store is never reported as absence.
    assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, OTHER_LAUNCH_ID),
      { status: "unavailable", reason: "unsafe-path" });
    assert.deepEqual(await readNativeClaudeAttachSeed(stateRoot, OTHER_LAUNCH_ID),
      { status: "unavailable", reason: "unsafe-path" });
    assert.equal(await readNativeClaudeAttachRoute(join(storeDir(stateRoot), `${OTHER_LAUNCH_ID}.seed.json`)), undefined);
    const created = await createNativeClaudeAttachSeed(stateRoot);
    assert.deepEqual(created, { status: "refused", reason: "unsafe-path" });
    assert.deepEqual(readdirSync(outside), []);
    unlinkSync(storeDir(stateRoot));
  }
  const seed = await createdSeed(stateRoot);
  if (SUPPORTED) {
    await t.test("store directory that lost its private mode before staging", async () => {
      const dir = storeDir(stateRoot);
      const result = await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {
        beforeStaging: () => chmodSync(dir, 0o755),
      });
      assert.deepEqual(result, { status: "refused", reason: "unsafe-path" });
      assertEntries(stateRoot, [`${seed.launchId}.seed.json`]);
      chmodSync(dir, 0o700);
      assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput()),
        { status: "published", revision: 1 });
    });
    await t.test("seed publication refuses the same lost private mode", async () => {
      const dir = storeDir(stateRoot);
      chmodSync(dir, 0o777);
      const created = await createNativeClaudeAttachSeed(stateRoot);
      assert.deepEqual(created, { status: "refused", reason: "unsafe-path" });
      chmodSync(dir, 0o700);
      const recovered = await createNativeClaudeAttachSeed(stateRoot);
      assert.equal(recovered.status, "created");
    });
  }
});

test("an entry or directory changed during a read is refused, not returned stale", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  await published(stateRoot, seed);
  const inherited = seedFile(stateRoot, seed);
  const routePath = routeFile(stateRoot, seed);
  const loaded = await readNativeClaudeAttachRoute(inherited);
  assert.ok(loaded !== undefined);

  // The route is atomically replaced with the NEXT generation mid-read: the
  // previous generation's bootstrap must never come back from an open read.
  const republish = async (): Promise<void> => {
    await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(nextGeneration()));
  };
  for (const hook of ["afterOpen", "afterRead"] as const) {
    const result = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, { [hook]: republish });
    assert.deepEqual(result, { status: "unavailable", reason: "changed-while-reading" }, hook);
    await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput());
  }

  // The seed is atomically replaced mid-read: the relay resolves nothing at all.
  const durableSeed = readFileSync(inherited);
  for (const hook of ["afterOpen", "afterRead"] as const) {
    assert.equal(await readNativeClaudeAttachRoute(inherited, {
      [hook]: () => replaceFile(inherited, durableSeed),
    }), undefined, hook);
    assert.notEqual(await readNativeClaudeAttachRoute(inherited), undefined);
  }

  // The seed is removed or replaced while the ROUTE is being read: a route is
  // never returned on the authority of a seed that is no longer the verified one.
  for (const disturb of ["remove", "replace"] as const) {
    for (const hook of ["afterOpen", "afterRead"] as const) {
      const disturbSeed = (readPath: string): void => {
        if (readPath !== routePath) return;
        if (disturb === "remove") unlinkSync(inherited);
        else replaceFile(inherited, durableSeed);
      };
      const label = `${disturb} ${hook}`;
      assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, { [hook]: disturbSeed }),
        { status: "unavailable", reason: "changed-while-reading" }, label);
      writeFileSync(inherited, durableSeed, { mode: 0o600 });
      assert.equal(await readNativeClaudeAttachRoute(inherited, { [hook]: disturbSeed }), undefined, label);
      writeFileSync(inherited, durableSeed, { mode: 0o600 });
    }
  }
  assert.equal((await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId)).status, "loaded");

  if (SUPPORTED) {
    // The containing directory loosened mid-read is caught by the same fence.
    const dir = storeDir(stateRoot);
    const before = statSync(dir).mode & 0o777;
    assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {
      afterRead: () => chmodSync(dir, 0o755),
    }), { status: "unavailable", reason: "changed-while-reading" });
    chmodSync(dir, before);
    const settled = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId);
    assert.equal(settled.status, "loaded");
    if (settled.status === "loaded") {
      // Same content as the very first read; only the revision counter moved.
      assert.deepEqual({ ...stable(settled.route), revision: 1 }, { ...stable(loaded), revision: 1 });
    }
  }
  assert.equal(existsSync(routePath), true);
});

test("a target swapped between validation and commit refuses the commit", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed);
  const intruder = `${JSON.stringify({ ...routeInput(), slotId: "intruder" })}\n`;
  const result = await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ slotId: "slot-2" }), {
    beforeCommit: () => {
      // Another writer replaces the entry this save validated as its own.
      writeFileSync(path, intruder, { mode: 0o600 });
    },
  });
  assert.deepEqual(result, { status: "refused", reason: "unsafe-path" });
  // The commit never happened: the entry is still exactly what the other writer
  // left, not this save's (rejected) payload and not the previous record.
  assert.equal(readFileSync(path, "utf8"), intruder);
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)), undefined);
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`, `${seed.launchId}.json`]);
});

test("stored refusals never quote content or expose a token, secret, or path", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const path = await published(stateRoot, seed, routeInput({ inbox: inbox() }));
  const hostile = readFileSync(path, "utf8")
    .replace(/"integritySha256":"[0-9a-f]{64}"/u, `"integritySha256":"${"0".repeat(64)}"`);
  writeFileSync(path, hostile, { mode: 0o600 });
  const results: unknown[] = [
    await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput()),
    await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId),
    await readNativeClaudeAttachRoute(seedFile(stateRoot, seed)),
    await createNativeClaudeAttachSeed(join(stateRoot, "nope")),
    await readNativeClaudeAttachSeed(stateRoot, OTHER_LAUNCH_ID),
    await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ inbox: inbox({ sessionId: EARLIER_ID }) })),
    await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput({ transcriptPath: `/other/${PROVIDER_ID}.jsonl` })),
  ];
  const text = JSON.stringify(results);
  for (const secret of [MCP_TOKEN, HOOK_TOKEN, REVIEW_TOKEN, INBOX_TOKEN, seed.secret, SOCKET, INBOX_SOCKET,
    WORKSPACE, TRANSCRIPT, PROVIDER_ID]) {
    assert.equal(text.includes(secret), false, `refusal must not carry ${secret.slice(0, 8)}…`);
  }
  // And the malformed entry survives untouched for a human to inspect.
  assert.equal(existsSync(path), true);
});

test("attach tuple matching is exact and never widens on the retained owner id", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  await published(stateRoot, seed, routeInput({ ownerConversationId: OWNER_ID }));
  const route = await readNativeClaudeAttachRoute(seedFile(stateRoot, seed));
  assert.ok(route !== undefined);
  const target = { workspace: WORKSPACE, slotId: "slot-1", providerConversationId: PROVIDER_ID };
  assert.equal(isNativeClaudeAttachRouteForTarget(route, target), true);
  assert.equal(isNativeClaudeAttachRouteForTarget(route, { ...target, slotId: "slot-2" }), false);
  assert.equal(isNativeClaudeAttachRouteForTarget(route, { ...target, workspace: "/other" }), false);
  // The retained owner id never lets another provider conversation attach.
  assert.equal(isNativeClaudeAttachRouteForTarget(route, { ...target, providerConversationId: OWNER_ID }), false);
  assert.equal(isNativeClaudeAttachRouteForTarget(route, { workspace: WORKSPACE, slotId: "slot-1",
    providerConversationId: "" }), false);

  assert.equal(isNativeClaudeAttachRouteForSeed(route, seed), true);
  const other = await createdSeed(stateRoot);
  assert.equal(isNativeClaudeAttachRouteForSeed(route, other), false);
  assert.equal(isNativeClaudeAttachRouteForSeed(route, { ...seed, secret: "f".repeat(64) }), false);
});

test("a job launched without a rendezvous keeps reporting no route and creates nothing", async (t) => {
  const stateRoot = makeStateRoot(t);
  const seed = await createdSeed(stateRoot);
  const inherited = seedFile(stateRoot, seed);
  assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId), { status: "absent" });
  assertEntries(stateRoot, [`${seed.launchId}.seed.json`]);
  // And a route published for a different launch is never found under this one.
  const otherSeed = await createdSeed(stateRoot);
  await published(stateRoot, otherSeed);
  assert.equal((await readNativeClaudeAttachRoute(seedFile(stateRoot, otherSeed)))?.launchId, otherSeed.launchId);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId), { status: "absent" });
  assert.equal(await readNativeClaudeAttachRoute(inherited), undefined);
});
