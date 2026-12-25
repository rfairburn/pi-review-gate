/**
 * Native Windows route-store proofs (#1055): the store's seed and route write
 * and read paths await the permission policy's async artifact members when it
 * offers them, so the ~400-850 ms DACL helper round trips do not stall the
 * session host event loop. Every awaited run must produce the SAME outcome,
 * the SAME proof sequence, and the SAME fixed refusals as the sync members —
 * across success, refusal, changed-object-after-proof, and missing-member
 * cases — with the directory proof still naming the open handle's identity
 * and the post-proof re-observation still following the proof.
 *
 * One of the route-store shards that run as separate node:test files. The
 * shared fixture, production policy, and ownership teardown live in the
 * canonical support module
 * tests/helpers/session-host-native-claude-attach-routing-store-windows-fixture.ts,
 * which documents the fixture contract. Every policy here is the production
 * policy with recording (and, in the awaited forms, delayed) wrappers around
 * exactly the three artifact members. Most cases are about when and in what
 * order those members run, so their bodies check only that the path still names
 * the identity the store passed. The sync and fully awaited runs of the first
 * case, the event loop case, and the sync-then-awaited and mid-proof change
 * cases keep the real DACL helper for every proof: a change right after an
 * instant proof can share its file-time tick, and the store then reuses that
 * proof instead of repeating it. The partial run waits in every directory proof,
 * which keeps its directory changes on separate ticks.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import fs from "node:fs";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, utimesSync, type PathLike } from "node:fs";
import { basename } from "node:path";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  createNativeClaudeAttachSeed,
  readNativeClaudeAttachRouteForLaunch,
  readNativeClaudeAttachSeed,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../src/session-host/native-claude-attach-routing-store";
import type {
  PeerStatePermissionPolicy,
  WindowsPrivateArtifactIdentity,
} from "../src/session-host/network/peer-state-permission-policy";
import {
  entries,
  native,
  nextGeneration,
  ownedRoot,
  production,
  protectedDirectory,
  routeInput,
  storage,
  storeDir,
  trackedNativeTest as test,
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

shareWindowsAclHelper();

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A proof call reduced to a run-independent label: the member and the entry it names. */
function proofName(path: string): string {
  const name = basename(path);
  if (name.includes(".tmp.")) return "staging";
  if (name.endsWith(".seed.json")) return "seed";
  if (name.endsWith(".json")) return "route";
  // The state root and the store directory keep their fixed names.
  return name;
}

interface ProofRecorder {
  readonly calls: string[];
  sawAsync: boolean;
  /** Proof calls that ran through the SYNC member — each is a blocking helper round trip. */
  readonly syncCalls: string[];
  /** Count of awaited directory proofs whose handle-bound identity was verified mid-proof. */
  handleIdentitiesMatched: number;
  /** Handle-state observations captured around awaited proofs of the probe path. */
  readonly probes: number[];
  /** The first identity-binding mismatch, reported after the operation instead of throwing mid-proof. */
  handleIdentityMismatch: string | undefined;
}

function recorder(): ProofRecorder {
  return { calls: [], sawAsync: false, syncCalls: [], probes: [], handleIdentitiesMatched: 0, handleIdentityMismatch: undefined };
}

/** The production policy always offers these; bind them so the wrappers below call exact functions. */
function requiredArtifactMethod<M extends "assertPrivateArtifactDirectory" | "assertPrivateArtifactFile" | "protectCreatedArtifactFile">(
  policy: PeerStatePermissionPolicy, member: M,
): NonNullable<PeerStatePermissionPolicy[M]> {
  const proof = policy[member];
  if (typeof proof !== "function") throw new Error(`the production policy must offer ${member}`);
  return proof.bind(policy) as NonNullable<PeerStatePermissionPolicy[M]>;
}

/**
 * The production policy with the three artifact members wrapped for recording.
 * `form` selects the members exercised: "sync" has no async members at all
 * (the store must fall back to the sync members), "async" offers all three,
 * and "partial" offers the directory and protection awaits but withholds the
 * file await (per-member fallback). `reject` refuses inside the wrapper;
 * `mutateAfterProof` changes the proven object's change time AFTER the real
 * production proof, which only the store's post-proof re-observation can
 * catch; `bindCheck` opens its own handle on the directory DURING the awaited
 * proof and requires the proof to name exactly that handle's identity.
 */
function recordingPolicy(
  rec: ProofRecorder,
  options: {
    readonly form: "sync" | "async" | "partial";
    readonly delayMs?: number;
    readonly reject?: boolean;
    readonly mutateAfterProof?: "directory" | "file";
    readonly bindCheck?: boolean;
    /** Run the production DACL helper for every proof instead of the identity check. */
    readonly realDacl?: boolean;
    /** Refuse only the store directory's own proof, so earlier proofs succeed. */
    readonly rejectStoreDirectory?: boolean;
    /** Called (at proof start and after the delay) around every awaited proof of this exact path. */
    readonly probePath?: string;
    readonly probe?: (phase: "start" | "after-delay") => void;
  },
): PeerStatePermissionPolicy {
  const base = production();
  const identityOnly = (path: string, expected: WindowsPrivateArtifactIdentity): void => {
    const named = lstatSync(path, { bigint: true });
    if (named.dev !== expected.dev || named.ino !== expected.ino) throw new Error("the proof names another object");
  };
  const body = (member: "assertPrivateArtifactDirectory" | "assertPrivateArtifactFile" | "protectCreatedArtifactFile") => {
    const real = requiredArtifactMethod(base, member);
    return options.realDacl === true ? real : identityOnly;
  };
  const baseDir = body("assertPrivateArtifactDirectory");
  const baseFile = body("assertPrivateArtifactFile");
  const baseProtect = body("protectCreatedArtifactFile");
  const delay = options.delayMs ?? 0;
  const note = (member: string, path: string, awaited: boolean): void => {
    rec.calls.push(`${member} ${proofName(path)}`);
    if (awaited) rec.sawAsync = true;
    else rec.syncCalls.push(`${member} ${proofName(path)}`);
  };
  const dirBody = (path: string, expected: WindowsPrivateArtifactIdentity): void => {
    if (options.reject === true
      || (options.rejectStoreDirectory === true && proofName(path) === NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME)) {
      throw new Error("synthetic refusal");
    }
    baseDir(path, expected);
    if (options.mutateAfterProof === "directory" && proofName(path) === NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME) {
      utimesSync(path, new Date(), new Date());
    }
  };
  const fileBody = (path: string, expected: WindowsPrivateArtifactIdentity): void => {
    if (options.reject === true) throw new Error("synthetic refusal");
    baseFile(path, expected);
    if (options.mutateAfterProof === "file" && proofName(path) === "staging") {
      utimesSync(path, new Date(), new Date());
    }
  };
  const protectBody = (path: string, expected: WindowsPrivateArtifactIdentity): void => {
    if (options.reject === true) throw new Error("synthetic refusal");
    baseProtect(path, expected);
  };
  const bind = (path: string, expected: WindowsPrivateArtifactIdentity): void => {
    // Runs while the store's own directory handle is still open across its
    // await: an independently opened handle must report exactly the identity
    // the proof was given, so the proof names the open object, not a later
    // pathname resolution. A mismatch is recorded (not thrown) so the case
    // reports it after the operation instead of as a mid-proof refusal.
    let fd: number | undefined;
    try {
      fd = openSync(path, fsConstants.O_RDONLY);
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isDirectory() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
        rec.handleIdentityMismatch ??= `${proofName(path)}: proof named ${expected.dev}:${expected.ino}, `
          + `the open handle reports ${opened.dev}:${opened.ino}`;
        return;
      }
      rec.handleIdentitiesMatched += 1;
    } catch {
      rec.handleIdentityMismatch ??= `${proofName(path)}: the directory could not be opened mid-proof`;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // The witness handle only.
        }
      }
    }
  };
  const policy: PeerStatePermissionPolicy = {
    ...base,
    assertPrivateArtifactDirectory: (path, expected) => { note("dir", path, false); dirBody(path, expected); },
    assertPrivateArtifactFile: (path, expected) => { note("file", path, false); fileBody(path, expected); },
    protectCreatedArtifactFile: (path, expected) => { note("protect", path, false); protectBody(path, expected); },
    // Every awaited artifact member is replaced, never inherited: the "sync"
    // form offers none at all, so the store must fall back to the wrapped
    // sync members, and the awaited forms exercise only these wrappers.
    assertPrivateArtifactDirectoryAsync: undefined,
    assertPrivateArtifactFileAsync: undefined,
    protectCreatedArtifactFileAsync: undefined,
  };
  if (options.form !== "sync") {
    const awaited = (member: string, body: (path: string, expected: WindowsPrivateArtifactIdentity) => void) =>
      async (path: string, expected: WindowsPrivateArtifactIdentity): Promise<void> => {
        note(member, path, true);
        const probe = options.probePath !== undefined && path === options.probePath ? options.probe : undefined;
        probe?.("start");
        if (delay > 0) await sleep(delay);
        probe?.("after-delay");
        if (options.bindCheck === true && member === "dir") bind(path, expected);
        body(path, expected);
      };
    policy.assertPrivateArtifactDirectoryAsync = awaited("dir", dirBody);
    policy.protectCreatedArtifactFileAsync = awaited("protect", protectBody);
    if (options.form === "async") policy.assertPrivateArtifactFileAsync = awaited("file", fileBody);
  }
  return policy;
}

/** The same publish-and-read sequence every form must answer identically. */
async function exerciseSequence(
  stateRoot: string,
  options: NativeClaudeAttachStorageOptions,
): Promise<string[]> {
  const outcomes: string[] = [];
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, options);
  outcomes.push(`seed:${created.status}${"reason" in created ? `:${created.reason}` : ""}`);
  if (created.status !== "created") return outcomes;
  const seed: NativeClaudeAttachSeed = created.seed;
  const first = await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options);
  outcomes.push(`write:${first.status}${"reason" in first ? `:${first.reason}` : ""}`);
  const seedRead = await readNativeClaudeAttachSeed(stateRoot, seed.launchId, {}, options);
  outcomes.push(`seedRead:${seedRead.status}${"reason" in seedRead ? `:${seedRead.reason}` : ""}`);
  const routeRead = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options);
  outcomes.push(`routeRead:${routeRead.status}${"reason" in routeRead ? `:${routeRead.reason}` : ""}`);
  const second = await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {}, options);
  outcomes.push(`rearm:${second.status}${"reason" in second ? `:${second.reason}` : ""}`);
  const reloaded = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options);
  outcomes.push(`reloaded:${reloaded.status}`);
  return outcomes;
}

test("real Windows: awaited artifact proofs publish, read, and rearm with the sync form's outcomes and proof sequence", native, async (t) => {
  const syncRoot = await ownedRoot(t);
  const syncStateRoot = protectedDirectory(syncRoot);
  const syncRec = recorder();
  const syncOutcomes = await exerciseSequence(syncStateRoot, storage(recordingPolicy(syncRec, { form: "sync", realDacl: true })));

  const asyncRoot = await ownedRoot(t);
  const asyncStateRoot = protectedDirectory(asyncRoot);
  const asyncRec = recorder();
  const asyncOutcomes = await exerciseSequence(asyncStateRoot,
    storage(recordingPolicy(asyncRec, { form: "async", delayMs: 180, realDacl: true })));

  const partialRoot = await ownedRoot(t);
  const partialStateRoot = protectedDirectory(partialRoot);
  const partialRec = recorder();
  const partialOutcomes = await exerciseSequence(partialStateRoot,
    storage(recordingPolicy(partialRec, { form: "partial", delayMs: 180 })));

  assert.ok(syncOutcomes.length === 6 && syncOutcomes.every((outcome) => /:(created|published|loaded)$/.test(outcome)),
    `the sync form must succeed end to end: ${syncOutcomes.join(", ")}`);
  assert.deepEqual(asyncOutcomes, syncOutcomes, "the awaited form answers every step exactly like the sync form");
  assert.deepEqual(partialOutcomes, syncOutcomes, "per-member fallback answers every step exactly like the sync form");
  assert.ok(syncRec.calls.length >= 10, `the sequence really ran many artifact proofs: ${syncRec.calls.length}`);
  assert.deepEqual(asyncRec.calls, syncRec.calls, "identical proof sequence, and no proof was skipped or reordered");
  assert.deepEqual(partialRec.calls, syncRec.calls, "the partial policy proves the same steps in the same order");
  assert.equal(syncRec.sawAsync, false, "the sync-only policy never consulted an async member");
  assert.equal(asyncRec.sawAsync, true, "the awaited members were actually used");
  assert.equal(partialRec.sawAsync, true, "the offered awaited members were used, the withheld one fell back per member");
  // Every proof of the fully awaited run went through an async member: no
  // helper round trip ran on the event loop, not even the fences that follow
  // this call's own directory mutations.
  assert.deepEqual(asyncRec.syncCalls, [], "the fully awaited sequence ran no helper round trip synchronously");
  // The partial run withheld only the file member, so only file proofs may
  // fall back to the synchronous helper.
  assert.ok(partialRec.syncCalls.length > 0
    && partialRec.syncCalls.every((call) => call.startsWith("file ")),
  `the partial sequence fell back synchronously only for the withheld file member: ${partialRec.syncCalls.join(", ")}`);
  // Nothing was left behind in either store directory.
  const syncNames = entries(storeDir(syncStateRoot));
  const asyncNames = entries(storeDir(asyncStateRoot));
  assert.equal(syncNames.length, 2);
  assert.deepEqual(asyncNames.map((name) => name.replace(/[0-9a-f]{32}/gu, "<id>")),
    syncNames.map((name) => name.replace(/[0-9a-f]{32}/gu, "<id>")), "identical surviving entries, no staging residue");
});

test("real Windows: the awaited proofs keep the host event loop running during the helper round trips", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const rec = recorder();
  const options = storage(recordingPolicy(rec, { form: "async", delayMs: 250, realDacl: true }));
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 10);
  let unrelatedFired = 0;
  const unrelated = new Promise<void>((resolve) => { setTimeout(() => { unrelatedFired += 1; resolve(); }, 40); });
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, options);
  assert.equal(created.status, "created", JSON.stringify(created));
  const written = await writeNativeClaudeAttachRoute(stateRoot, created.seed, routeInput(), {}, options);
  clearInterval(ticker);
  await unrelated;
  assert.deepEqual(written, { status: "published", revision: 1 });
  assert.ok(rec.sawAsync && rec.calls.length >= 10, `many proofs were awaited: ${rec.calls.length}`);
  assert.deepEqual(rec.syncCalls, [], "not one helper round trip ran synchronously while the host was working");
  assert.ok(ticks >= 20, `the 10 ms ticker fired ${ticks} times while the proofs were awaited`);
  assert.equal(unrelatedFired, 1, "an unrelated timer settles while the proofs are awaited");
});

test("real Windows: the store's own directory handle is open across the awaited proof and closed after success and after refusal", native, async (t) => {
  // Track the descriptors THIS PROCESS opens on the store directory path. The
  // DACL helper is a child process and the fixture opens nothing here, so
  // every tracked handle is the store's own observation handle. The store
  // compiles to CommonJS property calls on the real node:fs module object —
  // the default import is that exact object — so mocking it sees the store's
  // openSync. Closeness is judged from the OS, not from a close mock: the
  // store closes some descriptors through a promisified `close` whose
  // reference predates any mock, so a tracked fd is alive only when fstat
  // still answers AND it still names the current store directory itself
  // (which also rejects recycled numbers now naming some other object).
  const fsModule = fs;
  const originalOpen = fsModule.openSync;
  const openedDirectoryFds = new Set<number>();
  let directoryOpens = 0;
  let directory = "";
  t.mock.method(fsModule, "openSync", ((path: PathLike | number, ...rest: unknown[]): number => {
    const fd = (originalOpen as (p: PathLike | number, ...a: unknown[]) => number)(path, ...rest);
    if (path === directory) {
      openedDirectoryFds.add(fd);
      directoryOpens += 1;
    }
    return fd;
  }) as unknown as typeof fsModule.openSync);
  const aliveDirectoryHandles = (): number[] => {
    const alive: number[] = [];
    let expected: { dev: bigint; ino: bigint };
    try {
      const named = lstatSync(directory, { bigint: true });
      expected = { dev: named.dev, ino: named.ino };
    } catch {
      return alive;
    }
    for (const fd of openedDirectoryFds) {
      try {
        const stats = fstatSync(fd, { bigint: true });
        if (stats.isDirectory() && stats.dev === expected.dev && stats.ino === expected.ino) alive.push(fd);
      } catch {
        // Closed: the descriptor is gone.
      }
    }
    return alive;
  };

  // Success: every awaited proof of the store directory — including the ones
  // that follow this call's own create, link, and unlink — starts and ends
  // its round trip while the store's own handle for that very directory is
  // open, and a successful operation leaves none of them open.
  const successRoot = await ownedRoot(t);
  directory = storeDir(successRoot);
  const successRec = recorder();
  const successOptions = storage(recordingPolicy(successRec, {
    form: "async", delayMs: 200, probePath: directory, probe: () => { successRec.probes.push(aliveDirectoryHandles().length); },
  }));
  const created = await createNativeClaudeAttachSeed(successRoot, {}, successOptions);
  assert.equal(created.status, "created", JSON.stringify(created));
  const written = await writeNativeClaudeAttachRoute(successRoot, created.seed, routeInput(), {}, successOptions);
  assert.deepEqual(written, { status: "published", revision: 1 });
  assert.ok(directoryOpens >= 4, `the store really opened its directory through the tracked path: ${directoryOpens}`);
  assert.ok(successRec.probes.length >= 6, `many awaited proofs of the store directory were probed: ${successRec.probes.length}`);
  assert.ok(successRec.probes.every((count) => count >= 1),
    `the store's own directory handle was open at the start and after the delay of every awaited proof: ${successRec.probes.join(",")}`);
  assert.deepEqual(aliveDirectoryHandles(), [], "a successful publish leaves no store directory handle open");

  // Refusal: the proof of the store directory itself refuses mid-round-trip
  // (with its handle open); the refusal propagates, and no handle leaks.
  const refusalRoot = await ownedRoot(t);
  directory = storeDir(refusalRoot);
  const refusalRec = recorder();
  const refusalOptions = storage(recordingPolicy(refusalRec, {
    form: "async", delayMs: 200, rejectStoreDirectory: true,
    probePath: directory, probe: () => { refusalRec.probes.push(aliveDirectoryHandles().length); },
  }));
  const refused = await createNativeClaudeAttachSeed(refusalRoot, {}, refusalOptions);
  assert.notEqual(refused.status, "created", "the synthetic refusal really refused the publication");
  assert.ok(refusalRec.probes.length >= 1 && refusalRec.probes.every((count) => count >= 1),
    "the refused proof also ran while the store's own handle was open");
  assert.deepEqual(aliveDirectoryHandles(), [], "a refused operation leaves no store directory handle open");
});

test("real Windows: one unrelated entry change during an awaited directory proof is proven again, not refused", native, async (t) => {
  // The host's own roster write (a temp file plus rename in the state root)
  // or a second overlapping launch (an entry in the store directory) can land
  // while an awaited proof runs — impossible under the old blocking proofs.
  // The same object with a moved change time re-proves the whole fence (up
  // to the bound) instead of refusing; sync and awaited forms repeat alike.
  for (const which of ["state root", "store directory"] as const) {
    const stateRoot = protectedDirectory(await ownedRoot(t));
    const target = which === "state root" ? stateRoot : storeDir(stateRoot);
    const rec = recorder();
    let moved = false;
    const options = storage(recordingPolicy(rec, {
      form: "async", delayMs: 150, probePath: target,
      probe: () => {
        if (moved) return;
        moved = true;
        utimesSync(target, new Date(), new Date());
      },
    }));
    const created = await createNativeClaudeAttachSeed(stateRoot, {}, options);
    assert.equal(moved, true, `${which}: the change landed during an awaited proof`);
    assert.equal(created.status, "created", `${which}: ${JSON.stringify(created)}`);
    assert.deepEqual(rec.syncCalls, [], `${which}: the repeated proof was awaited too`);
  }
});

test("real Windows: the awaited directory proof names the identity its open handle reported", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const rec = recorder();
  const options = storage(recordingPolicy(rec, { form: "async", delayMs: 200, bindCheck: true }));
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, options);
  assert.equal(rec.handleIdentityMismatch, undefined, "every awaited directory proof named its open handle's identity");
  assert.equal(created.status, "created", JSON.stringify(created));
  // The state root and the store directory each carry at least one fresh
  // awaited directory proof whose handle-bound identity was checked against
  // an independently opened handle DURING the awaited round trip.
  assert.ok(rec.handleIdentitiesMatched >= 2,
    `at least the state root and the store directory were identity-checked mid-proof: ${rec.handleIdentitiesMatched}`);
});

test("real Windows: a refusal or a mid-proof change during an awaited proof refuses exactly as with the sync member", native, async (t) => {
  const cases: ReadonlyArray<readonly [string, { readonly reject?: boolean; readonly mutateAfterProof?: "directory" | "file" }]> = [
    ["refusal", { reject: true }],
    ["directory changed after the proof", { mutateAfterProof: "directory" }],
    ["staging file changed after the proof", { mutateAfterProof: "file" }],
  ];
  for (const [label, extra] of cases) {
    const syncRoot = await ownedRoot(t);
    const syncStateRoot = protectedDirectory(syncRoot);
    const syncRec = recorder();
    const syncCreated = await createNativeClaudeAttachSeed(syncStateRoot, {},
      storage(recordingPolicy(syncRec, { form: "sync", realDacl: true, ...extra })));
    const asyncRoot = await ownedRoot(t);
    const asyncStateRoot = protectedDirectory(asyncRoot);
    const asyncRec = recorder();
    const asyncCreated = await createNativeClaudeAttachSeed(asyncStateRoot, {},
      storage(recordingPolicy(asyncRec, { form: "async", delayMs: 180, realDacl: true, ...extra })));
    assert.deepEqual(asyncCreated, syncCreated, `${label}: the awaited refusal is the sync refusal`);
    assert.notEqual(syncCreated.status, "created", `${label}: the case really refuses`);
    assert.deepEqual(asyncRec.calls, syncRec.calls, `${label}: identical proof sequence up to the refusal`);
    assert.equal(asyncRec.sawAsync, true, `${label}: the awaited member really ran`);
    // A refusal wrote nothing different into either store directory.
    assert.deepEqual(entries(storeDir(asyncStateRoot)), entries(storeDir(syncStateRoot)), `${label}: identical surviving entries`);
  }
});

test("real Windows: records published through sync members read back through awaited members unchanged", native, async (t) => {
  // Missing-member and mixed coverage on one tree: everything is published
  // with a sync-only policy (no async member exists), then read and republished
  // with the awaited policy. The awaited read proves the same objects and
  // returns the same record; the awaited republication leaves one route entry.
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const syncOnly = storage(recordingPolicy(recorder(), { form: "sync", realDacl: true }));
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, syncOnly);
  assert.equal(created.status, "created", JSON.stringify(created));
  if (created.status !== "created") return;
  const seed = created.seed;
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, syncOnly),
    { status: "published", revision: 1 });
  const rec = recorder();
  const awaited = storage(recordingPolicy(rec, { form: "async", delayMs: 180, realDacl: true }));
  const loaded = await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, awaited);
  assert.equal(loaded.status, "loaded");
  if (loaded.status !== "loaded") return;
  assert.equal(loaded.route.revision, 1);
  assert.equal(loaded.route.workspace, routeInput().workspace);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {}, awaited),
    { status: "published", revision: 2 });
  assert.deepEqual(entries(storeDir(stateRoot)), [`${seed.launchId}.json`, `${seed.launchId}.seed.json`].sort(),
    "one route and one seed, no staging residue");
  assert.ok(rec.sawAsync, "the awaited members proved the sync-published records");
  assert.equal(loaded.route.providerConversationId, routeInput().providerConversationId);
});
