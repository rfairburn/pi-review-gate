/**
 * Native Windows proofs for the bounded, read-only attach-route reader
 * (`readNativeClaudeAttachRouteWindowsBounded`, #911/#912).
 *
 * Every case runs the shipped reader with the trusted production helper
 * options (the System32 Windows PowerShell 5.1 path from the host resolver and
 * the allowlisted helper environment) against real NTFS objects: ONE native
 * helper child per read opens the exact chain through held no-follow handles,
 * reads both leaves through them, and rechecks every handle before it reports.
 * Fixtures live under a fresh owned root created private at creation through
 * the shared state-directory creator and removed after the case, and are
 * published with the route store's own writer under the production policy. No
 * live provider, account, or network is involved, and nothing outside the
 * owned root is modified. Every case skips on other platforms.
 *
 * Fixture parent: the host temporary directory, else `LOCALAPPDATA`, whichever
 * the unmodified ancestry policy proves first. No candidate proving is a
 * failure, never a skip, and never a weakened proof.
 *
 * Only test seams are used: the reader's spawn seam (observed, never altered:
 * the real trusted helper still runs) and its stall seam (which only delays the
 * helper while it holds every handle). Every verdict is the reader's own.
 *
 * Windows acceptance job command:
 *   node --test --test-concurrency=1 --test-timeout=600000 dist-test/tests/session-host-native-claude-attach-route-windows-reader-windows-native.test.js
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS,
  NATIVE_CLAUDE_ATTACH_WINDOWS_READ_STALL_MARKER,
  readNativeClaudeAttachRouteWindowsBounded,
  type NativeClaudeAttachWindowsReadOptions,
  type NativeClaudeAttachWindowsReadProbe,
  type NativeClaudeAttachWindowsReadSpawn,
} from "../src/session-host/native-claude-attach-route-windows-reader";
import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachRoutePath,
  nativeClaudeAttachSeedPath,
  readNativeClaudeAttachRouteForLaunch,
  rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../src/session-host/native-claude-attach-routing-store";
import { proveWindowsNativeMcpAncestry } from "../src/session-host/native-mcp-relay";
import {
  buildWindowsClaudeCustodySupervisorEnvironment,
  resolveWindowsClaudePowerShell,
} from "../src/session-host/native-windows-claude-host-composition";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import { inspectPeerStateAcl, verifyPrivateAclEvidence } from "../src/session-host/network/peer-state-windows-permissions";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

const IS_WINDOWS = process.platform === "win32";
const native = { skip: IS_WINDOWS ? false : "native NTFS proof requires a Windows host; a POSIX skip is not Windows evidence" };
const AUTHENTICATED_USERS = "S-1-5-11";
const PROVIDER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const PIPE = `\\\\.\\pipe\\prg-st-${"0123456789abcdef".repeat(2)}`;
const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
const NEXT_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
const WORKSPACE = "C:\\work\\project";
const MCP_TOKEN = "a".repeat(64);
const STATUS_TOKEN = "b".repeat(64);
const DEADLINE_MS = NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS;

const production = (): PeerStatePermissionPolicy => createPeerStatePermissionPolicy({ platform: "win32" });
const storage = (): NativeClaudeAttachStorageOptions => ({ windowsPermissions: production() });

/** The trusted production helper options: the host resolver's interpreter and the allowlisted environment. */
function readerOptions(): NativeClaudeAttachWindowsReadOptions {
  const powershellPath = resolveWindowsClaudePowerShell();
  const helperEnvironment = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
  assert.ok(powershellPath !== undefined && helperEnvironment !== undefined, "trusted helper prerequisites are available");
  return { deadlineMs: DEADLINE_MS, powershellPath, helperEnvironment };
}

function icacls(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is unavailable on this Windows host");
  return join(systemRoot, "System32", "icacls.exe");
}

/** Grant Authenticated Users an extra right on one of this test's own objects. */
function broaden(target: string, grant: string): void {
  execFileSync(icacls(), [target, "/grant", `*${AUTHENTICATED_USERS}:${grant}`], { stdio: "ignore", timeout: 30_000, windowsHide: true });
}

let verifiedParent: string | undefined;

function provenParent(): string {
  if (verifiedParent !== undefined) return verifiedParent;
  for (const candidate of [tmpdir(), process.env.LOCALAPPDATA]) {
    if (!candidate) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      continue;
    }
    if (proveWindowsNativeMcpAncestry(canonical, production()) === "proven") return (verifiedParent = canonical);
  }
  return assert.fail("the unmodified policy proved neither the temporary directory nor LOCALAPPDATA");
}

/** A fresh root created private at creation beneath `parent`, removed after the case. */
function ownedRoot(t: { after(fn: () => void): void; diagnostic(message: string): void }, parent: string = provenParent()): string {
  const root = join(parent, `prg-attach-rd-${randomBytes(6).toString("hex")}`);
  assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
  t.after(() => {
    const started = performance.now();
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false, "the owned root was removed");
    t.diagnostic(`owned fixture root removed in ${ms(performance.now() - started)}`);
  });
  assert.equal(realpathSync.native(root), root, "the owned root is spelled canonically");
  return root;
}

function protectedDirectory(parent: string, name = "session-host"): string {
  const path = join(parent, name);
  assert.deepEqual(creator.createPrivateStateDirectory(path), { outcome: "created-protected" });
  return path;
}

function routeInput(slotId = "slot-1", generation = GENERATION): NativeClaudeAttachRouteInput {
  return {
    workspace: WORKSPACE,
    slotId,
    providerConversationId: PROVIDER_ID,
    mcpBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, type: "native_mcp_bootstrap", socketPath: PIPE, generation,
      instanceId: "11111111-2222-4333-8444-555555555555", backend: "claude", token: MCP_TOKEN,
    },
    statusBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, socketPath: PIPE, generation,
      instanceId: "22222222-3333-4444-8555-666666666666", backend: "claude", token: STATUS_TOKEN,
    },
  } as NativeClaudeAttachRouteInput;
}

function storeDir(stateRoot: string): string {
  return join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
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

async function createdSeed(stateRoot: string): Promise<NativeClaudeAttachSeed> {
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, storage());
  assert.equal(created.status, "created", JSON.stringify(created));
  if (created.status !== "created") throw new Error("unreachable");
  return created.seed;
}

async function published(stateRoot: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput, revision: number): Promise<void> {
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, input, {}, storage()), { status: "published", revision });
}

/** Bytes, identities, and stamps of every entry under `directory`, to prove nothing was written. */
function snapshot(directory: string): Array<[string, string, bigint, bigint, bigint]> {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).sort().map((name) => {
    const path = join(directory, name);
    const stats = lstatSync(path, { bigint: true });
    return [name, stats.isFile() ? readFileSync(path).toString("base64") : "<non-file>", stats.ino, stats.mtimeNs, stats.ctimeNs];
  });
}

function isPrivate(target: string, kind: "dir" | "file"): boolean {
  const observed = inspectPeerStateAcl(target);
  assert.ok(observed !== null, "the native helper must observe this test's own object");
  return verifyPrivateAclEvidence(observed.evidence, observed.currentSid, kind);
}

/** True while a process with this id exists. */
function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface HelperLaunch {
  args: readonly string[];
  pid: number | undefined;
  stderr: string;
  status: number | null;
  closed: boolean;
  elapsedMs: number;
  stalled: boolean;
}

/**
 * The real helper spawn, observed: argv, pid, stderr, exit status, close
 * state, duration, and the stall marker are recorded. The private stdout
 * receipt is never read here; the child is the production one, unaltered.
 */
function observedHelper(onStall?: () => void): { spawn: NativeClaudeAttachWindowsReadSpawn; launches: HelperLaunch[] } {
  const launches: HelperLaunch[] = [];
  const start: NativeClaudeAttachWindowsReadSpawn = (file, args, options) => {
    const started = performance.now();
    const child = spawn(file, [...args], options);
    const entry: HelperLaunch = { args: [...args], pid: child.pid, stderr: "", status: null, closed: false, elapsedMs: 0, stalled: false };
    launches.push(entry);
    child.stderr!.on("data", (chunk: Buffer) => {
      entry.stderr += chunk.toString();
      if (!entry.stalled && entry.stderr.includes(NATIVE_CLAUDE_ATTACH_WINDOWS_READ_STALL_MARKER)) {
        entry.stalled = true;
        onStall?.();
      }
    });
    child.once("close", (code) => {
      entry.closed = true;
      entry.status = code;
      entry.elapsedMs = performance.now() - started;
    });
    return child;
  };
  return { spawn: start, launches };
}

/** The receipt is private IPC; check argv and stderr, never the receipt. */
function assertNoSecretLeak(launches: readonly HelperLaunch[], seeds: readonly NativeClaudeAttachSeed[]): void {
  const secrets = [MCP_TOKEN, STATUS_TOKEN, ...seeds.map((seed) => seed.secret)];
  for (const launch of launches) {
    for (const secret of secrets) {
      assert.equal(launch.stderr.includes(secret), false, "no secret reaches stderr");
      assert.equal(launch.args.some((arg) => arg.includes(secret)), false, "no secret reaches argv");
    }
    for (const seed of seeds) {
      assert.equal(launch.args.some((arg) => arg.includes(seed.launchId)), false, "no launch reference or path reaches argv");
    }
  }
}

interface ColdRead {
  status: string;
  reason?: string;
  revision?: number;
  generation?: string;
  inProcessMs: number;
  sinceStartMs: number;
  wallMs: number;
}

/** One cold relay-shaped read in a fresh Node process with trusted options; it prints only status and timing. */
function coldChildRead(seedPath: string, seed: NativeClaudeAttachSeed): ColdRead {
  const module = join(__dirname, "..", "src", "session-host", "native-claude-attach-route-windows-reader.js");
  const composition = join(__dirname, "..", "src", "session-host", "native-windows-claude-host-composition.js");
  const script = [
    "const reader = require(process.argv[1]);",
    "const host = require(process.argv[4]);",
    "const started = performance.now();",
    "reader.readNativeClaudeAttachRouteWindowsBounded(process.argv[2], { deadlineMs: Number(process.argv[3]),",
    "  powershellPath: host.resolveWindowsClaudePowerShell(),",
    "  helperEnvironment: host.buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE) }).then((result) => {",
    "  const done = performance.now();",
    "  process.stdout.write(JSON.stringify({ status: result.status, revision: result.route?.revision,",
    "    generation: result.route?.statusBootstrap.generation, reason: result.reason,",
    "    inProcessMs: done - started, sinceStartMs: done }));",
    "});",
  ].join("\n");
  const started = performance.now();
  const child = spawnSync(process.execPath, ["-e", script, module, seedPath, String(DEADLINE_MS), composition], {
    encoding: "utf8", timeout: 60_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const wallMs = performance.now() - started;
  assert.equal(child.status, 0, "the cold child read exits cleanly");
  for (const secret of [MCP_TOKEN, STATUS_TOKEN, seed.secret]) {
    assert.equal(child.stdout.includes(secret) || child.stderr.includes(secret), false, "no secret reaches public output");
  }
  return { ...(JSON.parse(child.stdout) as Omit<ColdRead, "wallMs">), wallMs };
}

const ms = (value: number): string => `${Math.round(value)} ms`;

test("real Windows bounded reader: exact seeds A and B load within the deadline, rearm resolves the current generation, and cold timing is reported", native, async (t) => {
  const root = ownedRoot(t);
  const stateRoot = protectedDirectory(root, "session-hôte");
  const a = await createdSeed(stateRoot);
  const b = await createdSeed(stateRoot);
  await published(stateRoot, a, routeInput("slot-a"), 1);
  await published(stateRoot, b, routeInput("slot-b"), 1);
  const directory = storeDir(stateRoot);
  const before = snapshot(directory);
  const options = readerOptions();

  const observed = observedHelper();
  const probe: NativeClaudeAttachWindowsReadProbe = { spawn: observed.spawn };
  const timings: string[] = [];
  for (const [label, seed, slot] of [["A", a, "slot-a"], ["B", b, "slot-b"]] as const) {
    const started = performance.now();
    const result = await readNativeClaudeAttachRouteWindowsBounded(seedFile(stateRoot, seed), options, probe);
    const elapsed = performance.now() - started;
    assert.equal(result.status, "loaded", JSON.stringify(result.status === "refused" ? result : result.status));
    if (result.status !== "loaded") throw new Error("unreachable");
    // Exactly the store's own seed-bound read of this launch, never the sibling's.
    const reference = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, storage());
    assert.equal(reference.status, "loaded");
    assert.deepEqual(result.route, reference.status === "loaded" ? reference.route : undefined);
    assert.equal(result.route.launchId, seed.launchId);
    assert.equal(result.route.slotId, slot);
    assert.ok(elapsed < DEADLINE_MS, `the bounded read finished inside its deadline (${ms(elapsed)})`);
    timings.push(`in-process ${label}: ${ms(elapsed)} (helper ${ms(observed.launches.at(-1)!.elapsedMs)})`);
  }
  assert.equal(observed.launches.length, 2, "exactly one helper per read");
  assert.ok(observed.launches.every((launch) => launch.closed && launch.status === 0), "every helper child closed cleanly before use");

  // Cold relay-shaped reads: a fresh Node process, module load, one helper.
  const cold: Array<[string, ColdRead]> = [];
  const coldA = coldChildRead(seedFile(stateRoot, a), a);
  assert.equal(coldA.status, "loaded", JSON.stringify(coldA));
  assert.equal(coldA.revision, 1);
  assert.equal(coldA.generation, GENERATION);
  cold.push(["A", coldA]);
  const coldB = coldChildRead(seedFile(stateRoot, b), b);
  assert.equal(coldB.status, "loaded", JSON.stringify(coldB));
  assert.equal(coldB.revision, 1);
  assert.equal(coldB.generation, GENERATION);
  cold.push(["B", coldB]);

  // Rearm: A is republished for the next host generation; the next bounded
  // read resolves exactly that generation, and B is unaffected.
  await published(stateRoot, a, routeInput("slot-a", NEXT_GENERATION), 2);
  const rearmed = await readNativeClaudeAttachRouteWindowsBounded(seedFile(stateRoot, a), options, probe);
  assert.equal(rearmed.status === "loaded" ? rearmed.route.revision : undefined, 2);
  assert.equal(rearmed.status === "loaded" ? rearmed.route.statusBootstrap.generation : undefined, NEXT_GENERATION);
  assert.equal(rearmed.status === "loaded" ? rearmed.route.mcpBootstrap.generation : undefined, NEXT_GENERATION);
  const unchangedB = await readNativeClaudeAttachRouteWindowsBounded(seedFile(stateRoot, b), options, probe);
  assert.equal(unchangedB.status === "loaded" ? unchangedB.route.statusBootstrap.generation : undefined, GENERATION);
  const coldRearm = coldChildRead(seedFile(stateRoot, a), a);
  assert.equal(coldRearm.status, "loaded", JSON.stringify(coldRearm));
  assert.equal(coldRearm.revision, 2);
  assert.equal(coldRearm.generation, NEXT_GENERATION);
  cold.push(["A after rearm", coldRearm]);
  for (const [label, read] of cold) {
    assert.ok(read.inProcessMs < DEADLINE_MS, `cold ${label} read inside its deadline`);
    assert.ok(read.wallMs < DEADLINE_MS, `cold ${label} process wall time inside the deadline (${ms(read.wallMs)})`);
    timings.push(`cold child ${label} (loaded): read ${ms(read.inProcessMs)}, since process start ${ms(read.sinceStartMs)}, wall ${ms(read.wallMs)}`);
  }

  assertNoSecretLeak(observed.launches, [a, b]);
  assert.ok(observed.launches.every((launch) => !alive(launch.pid)), "no helper child outlived its read");
  const afterRearm = snapshot(directory);
  assert.deepEqual(afterRearm.map(([name]) => name), before.map(([name]) => name), "the reads created no entry");
  assert.deepEqual(afterRearm.find(([name]) => name === `${b.launchId}.json`), before.find(([name]) => name === `${b.launchId}.json`),
    "B's route was never written");
  assert.deepEqual(afterRearm.find(([name]) => name.startsWith(`${a.launchId}.seed`)), before.find(([name]) => name.startsWith(`${a.launchId}.seed`)),
    "the seed was never written");
  for (const line of timings) t.diagnostic(line);
});

test("real Windows bounded reader: missing, forged, prefix, hard-linked, junctioned, or broadened objects refuse without writes", native, async (t) => {
  const root = ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const directory = storeDir(stateRoot);
  const owner = await createdSeed(stateRoot);
  const other = await createdSeed(stateRoot);
  await published(stateRoot, owner, routeInput(), 1);
  const observed = observedHelper();
  const probe: NativeClaudeAttachWindowsReadProbe = { spawn: observed.spawn };
  const options = readerOptions();
  const read = (seedPath: string) => readNativeClaudeAttachRouteWindowsBounded(seedPath, options, probe);
  let before = snapshot(directory);

  // A seed without a route, and a launch with no seed at all: the helper's
  // exact no-follow open refuses, and nothing is resolved through any other name.
  assert.deepEqual(await read(seedFile(stateRoot, other)), { status: "refused", reason: "unavailable" });
  const unknown = nativeClaudeAttachSeedPath(stateRoot, randomBytes(16).toString("hex"));
  assert.ok(unknown !== undefined);
  assert.deepEqual(await read(unknown), { status: "refused", reason: "unavailable" });
  assert.equal(observed.launches.length, 2, "each missing leaf consumed exactly one helper launch");
  // Prefix, sibling, suffix, case, drive-case, and non-store spellings are not
  // the store's exact seed path: refused lexically, before any helper.
  const exact = seedFile(stateRoot, owner);
  for (const variant of [
    `${exact}.bak`, exact.slice(0, -1), exact.toUpperCase(), routeFile(stateRoot, owner),
    join(stateRoot, `${owner.launchId}.seed.json`), `${exact}\\`, `${exact[0]!.toLowerCase()}${exact.slice(1)}`,
  ]) {
    assert.deepEqual(await read(variant), { status: "refused", reason: "invalid-request" }, variant);
  }
  assert.equal(observed.launches.length, 2, "no helper starts for a non-exact spelling");

  // A forged pair: the exact seed and route bytes copied into another store-shaped
  // directory outside the protected state root.
  const forgedRoot = join(root, "forged");
  mkdirSync(join(forgedRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME), { recursive: true });
  const forgedSeed = nativeClaudeAttachSeedPath(forgedRoot, owner.launchId)!;
  copyFileSync(exact, forgedSeed);
  copyFileSync(routeFile(stateRoot, owner), nativeClaudeAttachRoutePath(forgedRoot, owner.launchId)!);
  assert.deepEqual(await read(forgedSeed), { status: "refused", reason: "unavailable" });

  // A private, correctly protected copy of the owner's route planted under the
  // other launch's route name: bound to another seed, never that launch's route.
  const planted = routeFile(stateRoot, other);
  const fd = openSync(planted, "wx");
  try {
    assert.equal(fstatSync(fd).size, 0);
    production().protectCreatedFile(planted);
    const bytes = readFileSync(routeFile(stateRoot, owner));
    writeSync(fd, bytes, 0, bytes.length, 0);
  } finally {
    closeSync(fd);
  }
  assert.equal(isPrivate(planted, "file"), true);
  before = snapshot(directory);
  assert.deepEqual(await read(seedFile(stateRoot, other)), { status: "refused", reason: "unavailable" });
  assert.deepEqual(snapshot(directory), before, "the planted entry was neither replaced nor adopted");

  // A second name for the route: the helper sees a link count above one on its
  // held handle and refuses.
  const launchesBeforeLink = observed.launches.length;
  const alias = join(root, "route-alias.json");
  linkSync(routeFile(stateRoot, owner), alias);
  assert.deepEqual(await read(exact), { status: "refused", reason: "unavailable" });
  assert.equal(observed.launches.length, launchesBeforeLink + 1, "a hard-linked leaf consumed one helper launch and still refused");
  unlinkSync(alias);
  assert.equal((await read(exact)).status, "loaded", "the exact route loads again once the alias is gone");

  // The store directory swapped for a junction to the real (moved) directory,
  // and the state root reached through a junction: refused, never followed.
  const moved = join(stateRoot, "moved-store");
  renameSync(directory, moved);
  symlinkSync(moved, directory, "junction");
  const movedBefore = snapshot(moved);
  assert.deepEqual(await read(exact), { status: "refused", reason: "unavailable" });
  assert.deepEqual(snapshot(moved), movedBefore, "nothing reached the junction target");
  unlinkSync(directory);
  renameSync(moved, directory);
  const rootJunction = join(root, "root-junction");
  symlinkSync(stateRoot, rootJunction, "junction");
  assert.deepEqual(await read(nativeClaudeAttachSeedPath(rootJunction, owner.launchId)!), { status: "refused", reason: "unavailable" });
  unlinkSync(rootJunction);
  assert.equal((await read(exact)).status, "loaded");

  // Untrusted DACLs: each broadened object refuses and is never repaired. Each
  // lives in its own launch or state root, since a broadening is permanent.
  before = snapshot(directory);
  broaden(routeFile(stateRoot, owner), "(R)");
  assert.deepEqual(await read(exact), { status: "refused", reason: "unavailable" });
  assert.equal(isPrivate(routeFile(stateRoot, owner), "file"), false, "the broadened route was not repaired");

  const seedRoot = protectedDirectory(root, "seed-broadened");
  const seedOwner = await createdSeed(seedRoot);
  await published(seedRoot, seedOwner, routeInput(), 1);
  broaden(seedFile(seedRoot, seedOwner), "(R)");
  assert.deepEqual(await read(seedFile(seedRoot, seedOwner)), { status: "refused", reason: "unavailable" });

  const storeRoot = protectedDirectory(root, "store-broadened");
  const storeOwner = await createdSeed(storeRoot);
  await published(storeRoot, storeOwner, routeInput(), 1);
  broaden(storeDir(storeRoot), "(OI)(CI)(R)");
  assert.deepEqual(await read(seedFile(storeRoot, storeOwner)), { status: "refused", reason: "unavailable" });

  const ancestor = join(root, "broad-ancestor");
  mkdirSync(ancestor);
  const ancestorRoot = protectedDirectory(ancestor);
  const ancestorOwner = await createdSeed(ancestorRoot);
  await published(ancestorRoot, ancestorOwner, routeInput(), 1);
  assert.equal((await read(seedFile(ancestorRoot, ancestorOwner))).status, "loaded", "accepted while no other principal can replace it");
  broaden(ancestor, "(OI)(CI)M");
  assert.deepEqual(await read(seedFile(ancestorRoot, ancestorOwner)), { status: "refused", reason: "unavailable" });

  assert.deepEqual(snapshot(directory).map(([name, bytes]) => [name, bytes]), before.map(([name, bytes]) => [name, bytes]),
    "no refusal wrote or replaced any byte");
  assertNoSecretLeak(observed.launches, [owner, other, seedOwner, storeOwner, ancestorOwner]);
  assert.ok(observed.launches.every((launch) => launch.closed && !alive(launch.pid)), "every helper child settled");
  t.diagnostic(`helper launches across the refusal cases: ${observed.launches.length}`);
});

test("real Windows bounded reader: sharing conflicts and an ancestor DACL change refuse", native, async (t) => {
  const ancestor = ownedRoot(t);
  const stateRoot = protectedDirectory(ancestor);
  const seed = await createdSeed(stateRoot);
  await published(stateRoot, seed, routeInput(), 1);
  const exact = seedFile(stateRoot, seed);
  const options = readerOptions();
  // Another handle that can write the route: the helper's read-only-sharing open is refused.
  const writer = openSync(routeFile(stateRoot, seed), "r+");
  try {
    assert.deepEqual(await readNativeClaudeAttachRouteWindowsBounded(exact, options), { status: "refused", reason: "unavailable" });
  } finally {
    closeSync(writer);
  }
  assert.equal((await readNativeClaudeAttachRouteWindowsBounded(exact, options)).status, "loaded");
  // An ancestor gains an ALLOWED read ACE after the leaf reads, before the
  // recheck: a fresh proof would accept it, but the held handle's descriptor
  // changed under the read, so this read refuses. A fresh read then accepts.
  let failure: unknown;
  const observed = observedHelper(() => {
    try { broaden(ancestor, "R"); } catch (error) { failure = error; }
  });
  const probe: NativeClaudeAttachWindowsReadProbe = { spawn: observed.spawn, stall: { at: "before-recheck", ms: 1_500 } };
  assert.deepEqual(await readNativeClaudeAttachRouteWindowsBounded(exact, options, probe), { status: "refused", reason: "unavailable" });
  assert.ok(observed.launches[0]?.stalled, "the edit ran after the leaf reads");
  assert.ifError(failure);
  assert.equal((await readNativeClaudeAttachRouteWindowsBounded(exact, options)).status, "loaded", "a fresh read accepts the new read-only ACE");
  assertNoSecretLeak(observed.launches, [seed]);
});

test("real Windows bounded reader: a stalled native helper refuses and settles", native, async (t) => {
  const stateRoot = protectedDirectory(ownedRoot(t));
  const seed = await createdSeed(stateRoot);
  await published(stateRoot, seed, routeInput(), 1);
  const exact = seedFile(stateRoot, seed);
  const options = readerOptions();
  const observed = observedHelper();
  const started = performance.now();
  const result = await readNativeClaudeAttachRouteWindowsBounded(exact, options, {
    spawn: observed.spawn, stall: { at: "after-open", ms: DEADLINE_MS * 2 },
  });
  const elapsed = performance.now() - started;
  assert.deepEqual(result, { status: "refused", reason: "deadline" });
  const launch = observed.launches[0];
  assert.ok(launch?.stalled && launch.closed, "the held-handle child was terminated and settled");
  assert.equal(launch.status === 0, false, "the terminated helper never reported a clean exit");
  assert.equal(alive(launch.pid), false, "the exact owned helper no longer exists");
  assert.ok(elapsed < DEADLINE_MS + 250, `refusal did not wait for the stall (${ms(elapsed)})`);
  t.diagnostic(`stalled helper refused after ${ms(elapsed)}`);
  // The killed helper released its handles: a fresh read opens the same leaves.
  assert.equal((await readNativeClaudeAttachRouteWindowsBounded(exact, options)).status, "loaded");
});

test("real Windows bounded reader: a protected daemon inbox candidate is verified with the route but never projected, and tamper refuses", native, async (t) => {
  // Synthetic values only: no real pipe, token, or provider conversation.
  const daemonInbox = {
    sessionId: PROVIDER_ID, endpoint: "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox", hookToken: "synthetic-daemon-token-0123456789",
  };
  const root = ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const directory = storeDir(stateRoot);
  const seed = await createdSeed(stateRoot);
  await published(stateRoot, seed, { ...routeInput(), windowsDaemonInbox: daemonInbox }, 1);
  const observed = observedHelper();
  const probe: NativeClaudeAttachWindowsReadProbe = { spawn: observed.spawn };
  const options = readerOptions();
  let before = snapshot(directory);

  // Both protected leaves are read and validated in full; the relay projection
  // equals the store's own seed-bound read minus the private candidate.
  const loaded = await readNativeClaudeAttachRouteWindowsBounded(seedFile(stateRoot, seed), options, probe);
  assert.equal(loaded.status, "loaded", JSON.stringify(loaded.status === "refused" ? loaded : loaded.status));
  if (loaded.status !== "loaded") throw new Error("unreachable");
  const reference = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, storage());
  assert.equal(reference.status, "loaded");
  if (reference.status !== "loaded") throw new Error("unreachable");
  assert.deepEqual(reference.route.windowsDaemonInbox, daemonInbox, "the host read keeps the exact candidate");
  const { windowsDaemonInbox: _withheld, ...projection } = reference.route;
  assert.deepEqual(loaded.route, projection);
  assert.equal("windowsDaemonInbox" in loaded.route, false);
  assert.equal(JSON.stringify(loaded).includes(daemonInbox.hookToken), false, "no candidate token in the relay result");
  assert.equal(JSON.stringify(loaded).includes("prg-synthetic-daemon-inbox"), false, "no candidate endpoint in the relay result");

  // Same-UUID preserving rearm (the store keeps the candidate from the exact
  // protected prior route): the next bounded read resolves the new generation,
  // still without the candidate.
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, seed,
    routeInput("slot-1", NEXT_GENERATION), {}, storage()), { status: "published", revision: 2, windowsDaemonInbox: "preserved" });
  const preserved = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, storage());
  assert.deepEqual(preserved.status === "loaded" ? preserved.route.windowsDaemonInbox : undefined, daemonInbox);
  const rearmed = await readNativeClaudeAttachRouteWindowsBounded(seedFile(stateRoot, seed), options, probe);
  assert.equal(rearmed.status === "loaded" ? rearmed.route.statusBootstrap.generation : undefined, NEXT_GENERATION);
  assert.equal(rearmed.status === "loaded" ? "windowsDaemonInbox" in rearmed.route : undefined, false);

  // Synthetic in-place tamper of the candidate (the private DACL is kept): the
  // strict bounded read refuses with its one fixed reason, and writes nothing.
  const honest = readFileSync(routeFile(stateRoot, seed));
  for (const text of [
    honest.toString("utf8").replace(daemonInbox.hookToken, "synthetic-daemon-token-replaced00"),
    honest.toString("utf8").replace(JSON.stringify(daemonInbox.endpoint), JSON.stringify("/tmp/prg-claude-inbox.sock")),
  ]) {
    writeFileSync(routeFile(stateRoot, seed), text);
    assert.equal(isPrivate(routeFile(stateRoot, seed), "file"), true);
    before = snapshot(directory);
    assert.deepEqual(await readNativeClaudeAttachRouteWindowsBounded(seedFile(stateRoot, seed), options, probe),
      { status: "refused", reason: "unavailable" });
    assert.deepEqual(snapshot(directory), before, "a refused bounded read wrote nothing");
  }
  writeFileSync(routeFile(stateRoot, seed), honest);
  assert.equal((await readNativeClaudeAttachRouteWindowsBounded(seedFile(stateRoot, seed), options, probe)).status, "loaded");

  assertNoSecretLeak(observed.launches, [seed]);
  for (const launch of observed.launches) {
    assert.equal(launch.stderr.includes(daemonInbox.hookToken), false, "no candidate token reaches stderr");
    assert.equal(launch.args.some((arg) => arg.includes(daemonInbox.hookToken) || arg.includes("prg-synthetic-daemon-inbox")), false,
      "no candidate value reaches argv");
  }
  assert.ok(observed.launches.every((launch) => launch.closed && !alive(launch.pid)), "no helper child outlived its read");
});
