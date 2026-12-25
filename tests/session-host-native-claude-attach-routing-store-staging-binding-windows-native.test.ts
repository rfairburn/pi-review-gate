/**
 * Native Windows route-store proofs (#912 storage foundation): handle-bound
 * artifact identity, cross-seed and forged-seed binding, and staging protection
 * or replacement before commit.
 *
 * One of the route-store shards that run as separate node:test files. The shared
 * fixture, production policy, and ownership teardown live in the one canonical
 * support module tests/helpers/session-host-native-claude-attach-routing-store-windows-fixture.ts,
 * which documents the fixture contract.
 */
// First: it must see the launch functions before the store's imports do.
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

import {
  readNativeClaudeAttachRoute,
  readNativeClaudeAttachRouteForLaunch,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachSeed,
} from "../src/session-host/native-claude-attach-routing-store";
import type { WindowsPrivateArtifactIdentity } from "../src/session-host/network/peer-state-permission-policy";
import { inspectPeerStateAcl, verifyPrivateAclEvidence } from "../src/session-host/network/peer-state-windows-permissions";
import {
  native,
  PROVIDER_ID,
  production,
  broaden,
  ownedRoot,
  protectedDirectory,
  stagingSeamPolicy,
  storage,
  routeInput,
  nextGeneration,
  storeDir,
  seedFile,
  routeFile,
  assertPrivate,
  createdSeed,
  snapshot,
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";
import { trackedNativeTest as test } from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

shareWindowsAclHelper();

test("real Windows: an artifact DACL operation named with another object's identity refuses and mutates nothing", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const real = production();
  const observed = (path: string): unknown => {
    const seen = inspectPeerStateAcl(path);
    assert.ok(seen !== null, "the native helper observes this test's own object");
    const { entryCount: _entries, ...descriptor } = seen.evidence;
    return descriptor;
  };
  const created = (name: string): { path: string; identity: WindowsPrivateArtifactIdentity } => {
    const path = join(stateRoot, name);
    const fd = openSync(path, "wx");
    try {
      const { dev, ino } = fstatSync(fd, { bigint: true });
      return { path, identity: { dev, ino } };
    } finally {
      closeSync(fd);
    }
  };

  // Two of this test's own objects: a deliberately broad target, and one other
  // object that really is private. The bound op must refuse when it is named with
  // an identity that is not the object its own handle opened.
  const target = created("artifact-target.bin");
  const other = created("artifact-other.bin");
  real.protectCreatedArtifactFile!(other.path, other.identity);
  broaden(target.path, "(R)");
  assert.equal(verifyPrivateAclEvidence(inspectPeerStateAcl(target.path)!.evidence,
    inspectPeerStateAcl(target.path)!.currentSid, "file"), false, "the target starts broad");
  const targetBefore = observed(target.path);
  const otherBefore = observed(other.path);

  // Protection named with the other object's identity must refuse, and neither
  // descriptor may move: not the target the pathname names, and not the object
  // whose identity was supplied.
  assert.throws(() => real.protectCreatedArtifactFile!(target.path, other.identity));
  assert.deepEqual(observed(target.path), targetBefore, "the target's DACL was not written");
  assert.deepEqual(observed(other.path), otherBefore, "the object with the supplied identity was not written either");

  // The inspection side is the same: a mismatched identity proves nothing.
  assert.throws(() => real.assertPrivateArtifactFile!(target.path, other.identity));
  assert.deepEqual(observed(target.path), targetBefore, "the inspection wrote nothing");
  assert.deepEqual(observed(other.path), otherBefore, "and it touched no other object");

  // The bound op still does its job when named with the exact identity.
  const fresh = created("artifact-fresh.bin");
  real.protectCreatedArtifactFile!(fresh.path, fresh.identity);
  assertPrivate(fresh.path, "file");
});

test("real Windows: cross-seed mismatch, a forged seed, and a Windows inbox are refused without byte writes", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const real = production();
  const options = storage(real);
  const directory = storeDir(stateRoot);
  const owner = await createdSeed(stateRoot, options);
  const other = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, owner, routeInput(), {}, options), { status: "published", revision: 1 });

  // A private, correctly protected copy of the owner's route under the other
  // launch's route name: bound to another seed, so never that launch's route.
  const planted = routeFile(stateRoot, other);
  const fd = openSync(planted, "wx");
  try {
    assert.equal(fstatSync(fd).size, 0);
    real.protectCreatedFile(planted);
    const bytes = readFileSync(routeFile(stateRoot, owner));
    writeSync(fd, bytes, 0, bytes.length, 0);
  } finally {
    closeSync(fd);
  }
  assertPrivate(planted, "file");
  let before = snapshot(directory);
  assert.deepEqual(await readNativeClaudeAttachRouteForLaunch(stateRoot, other.launchId, {}, options),
    { status: "unavailable", reason: "launch-mismatch" });
  assert.equal(await readNativeClaudeAttachRoute(seedFile(stateRoot, other), {}, options), undefined);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, other, routeInput(), {}, options),
    { status: "refused", reason: "launch-mismatch" });
  assert.deepEqual(snapshot(directory), before, "the mismatched entry was neither replaced nor adopted");

  // A seed object that is not the durable seed (another launch's secret).
  const forged: NativeClaudeAttachSeed = { ...owner, secret: other.secret };
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, forged, nextGeneration(), {}, options),
    { status: "refused", reason: "seed-mismatch" });
  assert.deepEqual(snapshot(directory), before);

  // A Windows route never carries the POSIX-shaped inbox announcement.
  const inbox = { sessionId: PROVIDER_ID, socketPath: "/tmp/prg-claude-inbox.sock", hookToken: "c0ffee".repeat(8) };
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, owner, routeInput({ inbox }), {}, options),
    { status: "refused", reason: "invalid-route" });
  assert.deepEqual(snapshot(directory), before);

  // The owner's own route is still exactly its own.
  before = snapshot(directory);
  const owned = await readNativeClaudeAttachRouteForLaunch(stateRoot, owner.launchId, {}, options);
  assert.equal(owned.status === "loaded" ? owned.route.launchId : undefined, owner.launchId);
  assert.deepEqual(snapshot(directory), before);
});

test("real Windows: a refused staging protection or a replaced staging entry never commits and leaves no secret", native, async (t) => {
  const root = await ownedRoot(t);
  const stateRoot = protectedDirectory(root);
  const directory = storeDir(stateRoot);
  // The production policy with an observing staging protection: every staging
  // entry must still be empty when its private DACL is set.
  const sizesAtProtection: number[] = [];
  const options = storage(stagingSeamPolicy((path, expected) => {
    sizesAtProtection.push(statSync(path).size);
    production().protectCreatedArtifactFile!(path, expected);
  }));
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options), { status: "published", revision: 1 });
  assert.ok(sizesAtProtection.length === 2 && sizesAtProtection.every((size) => size === 0), "every staging entry was protected while empty");
  const before = snapshot(directory);

  // The policy refuses to protect the new staging entry: no byte is written,
  // and the empty entry this call created is removed by its own identity.
  const refusing = stagingSeamPolicy(() => {
    throw new Error("fixture refusal");
  });
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {}, storage(refusing)),
    { status: "failed", reason: "publication-failed" });
  assert.deepEqual(snapshot(directory), before, "no staging residue and no route change");

  // The staging DACL is broadened right after real protection: the store must
  // stop before writing any byte to it, and nothing is published.
  let broadenedAfterProtection = false;
  let stagedBytes: number | undefined;
  const changed = stagingSeamPolicy((path, expected) => {
    production().protectCreatedArtifactFile!(path, expected);
    broaden(path, "(R)");
    broadenedAfterProtection = true;
  });
  const rejected = await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {
    beforeCommit: (path) => {
      stagedBytes = statSync(path).size;
    },
  }, storage(changed));
  assert.equal(broadenedAfterProtection, true);
  assert.equal(stagedBytes, undefined, "staging stopped before writing to a broadened entry");
  assert.deepEqual(rejected, { status: "failed", reason: "publication-failed" });
  assert.deepEqual(snapshot(directory), before, "the broadened empty staging entry was removed and the route is unchanged");

  // A byte-identical replacement of the staging entry before commit is never
  // committed and never cleaned up as if it were this call's file.
  let replacement: string | undefined;
  const result = await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {
    beforeCommit: (temporary) => {
      const bytes = readFileSync(temporary);
      unlinkSync(temporary);
      const fd = openSync(temporary, "wx");
      try {
        production().protectCreatedFile(temporary);
        writeSync(fd, bytes, 0, bytes.length, 0);
      } finally {
        closeSync(fd);
      }
      replacement = temporary;
    },
  }, options);
  assert.deepEqual(result, { status: "refused", reason: "unsafe-path" });
  assert.ok(replacement !== undefined && existsSync(replacement), "the replacement is left untouched");
  unlinkSync(replacement!);
  assert.deepEqual(snapshot(directory), before);
});
