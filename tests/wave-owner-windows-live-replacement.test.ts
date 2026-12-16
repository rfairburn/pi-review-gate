/**
 * Windows live-reader and wrong-owner regression controls for wave ownership.
 *
 * Every case drives only the public surface of `src/execution/wave-owner.ts`
 * (`acquireWaveOwner`, `heartbeatWaveOwner`, `inspectWaveOwner`,
 * `releaseWaveOwner`, `waveOwnerPath`) against real temporary directories on
 * the real native filesystem. No case delays, retries, injects faults, or
 * reaches through a production test-only seam: the contention under test is
 * produced by one genuine `fs.promises.open` reader handle held open across
 * real publications, exactly as a live reader process would hold the
 * committed `wave-owner.json` while the controller heartbeats and releases.
 * The one scoped exception is the wrong-owner case's in-place mutation
 * regression: `t.mock.method` wraps the real `fs.promises.rename` with a
 * strict passthrough that mutates the committed document in place exactly
 * once, only after the first genuine contended rename failure on that same
 * owned target while a fresh reader holds the current committed document,
 * and the mock is restored before the case ends.
 *
 * The live-reader case is the existing-file replacement contract. On Windows
 * the durable writer's existing bounded rename attempts fail with contention
 * (EPERM) while an ordinary reader holds the committed document, so against
 * the pre-fix publication path this case fails at its first contended
 * heartbeat — it is a genuine red control against the blocked writes, not a
 * claim that the old behavior was correct. With the approved production
 * change (a replacement attempted only after those existing bounded rename
 * attempts failed with contention) the same publications commit: the held
 * handle keeps reading its own original bytes and stays bound to its own file
 * object identity, while every fresh open reads the replacement document, so
 * the path shows the current lease status, values, and a replacement file
 * identity.
 *
 * The uncontended publications that bracket the contended section are the
 * negative controls: exclusive acquisition is unchanged, so a live claimant
 * refuses while the owner is active; after the release a fresh claim and
 * ordinary uncontented publications still commit through the same directory
 * while the old reader is still held. The aggregate checks require exactly
 * one committed document with no staging remnants.
 *
 * The wrong-owner case covers the clobber risk the replacement fallback
 * introduces: a foreign valid active owner genuinely replaces the original
 * on disk before the original's release, and a contended live reader is
 * held on the committed foreign document. The stale original owner's
 * heartbeat and release must both refuse, leaving the committed foreign
 * bytes, bigint file identity, live ownership, and single-entry directory
 * untouched - an unsafe fallback that blindly overwrote a foreign active
 * lease would survive a plain acquisition-refusal check but fails here.
 * The foreign owner's own contended heartbeat then commits, which is what
 * keeps this case red against the pre-fix blocked writes.
 * Finally, the same case proves the fallback's ownership revalidation
 * against an in-place substitution. The fallback-committed heartbeat above
 * moved the committed path to a new file object that liveReader no longer
 * binds, so a fresh reader is opened on the current committed document and
 * held across the foreign owner's release; after the first genuine
 * contended rename failure the committed lease is rewritten in place to a
 * different valid active lease (same bigint file identity, different
 * instanceId), the remaining bounded rename attempts still fail, and the
 * fallback must refuse its native replace: the release rejects, the
 * mutated foreign bytes and their unchanged file identity stay committed,
 * the reader bound to the mutated object sees exactly the mutated bytes,
 * liveReader keeps the older replaced object's bytes, and no staging
 * remnant survives the refusal.
 *
 * Both cases are Windows-only by explicit skip; no POSIX behavior changes,
 * and these assertions never run on a POSIX host. The whole file is
 * scheduled unconditionally as one bounded step in the windows-shell job;
 * the two declared titles are bound by this file's entry in
 * .github/windows-test-coverage.json.
 */

import assert from "node:assert/strict";
import { promises as fsPromises } from "node:fs";
import { mkdtemp, open, readFile, readdir, rm, stat, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  acquireWaveOwner,
  heartbeatWaveOwner,
  inspectWaveOwner,
  releaseWaveOwner,
  waveOwnerPath,
  type WaveOwnerLease,
} from "../src/execution/wave-owner";

/**
 * Re-reads the whole current content of one committed document through one
 * preexisting descriptor, so repeated snapshots that stay byte-identical
 * across publications prove the handle kept its own file object.
 */
async function snapshot(reader: FileHandle): Promise<Buffer> {
  const size = Number((await reader.stat({ bigint: true })).size);
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await reader.read(buffer, offset, size - offset, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

function parseLease(bytes: Buffer): WaveOwnerLease {
  return JSON.parse(bytes.toString("utf8")) as WaveOwnerLease;
}

test(
  "a live reader on the wave owner document keeps the original bytes across real heartbeat and release publications",
  { skip: process.platform !== "win32" },
  async () => {
    const waveRoot = await mkdtemp(join(tmpdir(), "wave-owner-windows-live-"));
    const path = waveOwnerPath(waveRoot);
    let reader: FileHandle | undefined;
    try {
      const lease = await acquireWaveOwner(waveRoot, "wave-owner-windows-live-replacement");
      assert.equal((await inspectWaveOwner(waveRoot)).status, "live");

      // Negative control before the contended section: with no reader held,
      // an ordinary heartbeat still commits. This does not identify which
      // publication mechanism was used; that the replacement runs only after
      // rename contention is for the production change to prove.
      await heartbeatWaveOwner(waveRoot, lease);
      const controlBytes = await readFile(path);
      const controlIdentity = await stat(path, { bigint: true });
      assert.equal(parseLease(controlBytes).heartbeatAt, lease.heartbeatAt,
        "the uncontented heartbeat is visible at the committed path");

      // The contended live reader: one real ordinary fs.promises.open handle
      // on the committed document, held open across every publication below.
      reader = await open(path, "r");
      const originalBytes = await snapshot(reader);
      const readerIdentity = await reader.stat({ bigint: true });
      const originalDocument = parseLease(originalBytes);
      assert.deepEqual(originalBytes, controlBytes, "the reader opens exactly the committed bytes");
      assert.equal(readerIdentity.ino, controlIdentity.ino, "the reader opens exactly the committed file object");
      assert.equal(originalDocument.status, "active");
      assert.equal(originalDocument.instanceId, lease.instanceId);
      assert.equal(originalDocument.hostPid, process.pid);

      // Exclusive acquisition unchanged while the owner is active: a second
      // claim refuses and leaves the committed document byte- and
      // identity-untouched with no staging remnant.
      await assert.rejects(() => acquireWaveOwner(waveRoot, "wave-owner-locked-out"),
        /Cannot acquire wave ownership/, "a live active owner blocks an exclusive contender");
      assert.deepEqual(await readFile(path), controlBytes, "the refused claim never wrote the committed path");
      assert.equal((await stat(path, { bigint: true })).ino, readerIdentity.ino,
        "the refused claim never replaced the committed file object");
      assert.deepEqual(await readdir(waveRoot), ["wave-owner.json"], "the refused claim staged nothing");

      // A real heartbeat while the reader is held. The pre-fix Windows
      // publication fails here with EPERM after its bounded rename
      // contention retries; the approved replacement-after-contention commits.
      await heartbeatWaveOwner(waveRoot, lease);
      const heartbeatBytes = await readFile(path);
      const heartbeatDocument = parseLease(heartbeatBytes);
      const heartbeatIdentity = await stat(path, { bigint: true });
      assert.equal(heartbeatDocument.status, "active");
      assert.equal(heartbeatDocument.waveId, lease.waveId);
      assert.equal(heartbeatDocument.instanceId, lease.instanceId);
      assert.equal(heartbeatDocument.hostPid, process.pid);
      assert.equal(heartbeatDocument.acquiredAt, lease.acquiredAt);
      assert.equal(heartbeatDocument.heartbeatAt, lease.heartbeatAt);
      assert.ok(heartbeatDocument.heartbeatAt >= originalDocument.heartbeatAt,
        "the heartbeat timestamp never moves backwards");
      assert.equal((await inspectWaveOwner(waveRoot)).status, "live");
      assert.notEqual(heartbeatIdentity.ino, readerIdentity.ino,
        "the heartbeat replaced the committed document with a new file object");

      // The held handle keeps its own original bytes and its own file object.
      assert.deepEqual(await snapshot(reader), originalBytes,
        "the preexisting reader keeps reading the previous document");
      assert.equal((await reader.stat({ bigint: true })).ino, readerIdentity.ino,
        "the reader stayed bound to its original file object");

      // An independent release, still while the same reader is held.
      await releaseWaveOwner(waveRoot, lease);
      const releasedBytes = await readFile(path);
      const releasedDocument = parseLease(releasedBytes);
      const releasedIdentity = await stat(path, { bigint: true });
      assert.equal(releasedDocument.status, "released");
      assert.equal(releasedDocument.releasedAt, lease.releasedAt);
      assert.equal(releasedDocument.heartbeatAt, lease.releasedAt);
      assert.equal(releasedDocument.instanceId, lease.instanceId);
      assert.notDeepEqual(releasedBytes, originalBytes, "the release replaced the committed bytes");
      assert.notEqual(releasedIdentity.ino, heartbeatIdentity.ino,
        "the release replaced the committed document with a new file object");
      assert.notEqual(releasedIdentity.ino, readerIdentity.ino);
      assert.equal((await inspectWaveOwner(waveRoot)).status, "released");
      assert.deepEqual(await snapshot(reader), originalBytes,
        "the preexisting reader still keeps its own bytes across the release");
      assert.equal((await reader.stat({ bigint: true })).ino, readerIdentity.ino);

      // Negative controls after the contended section, while the original
      // reader is still held: after the release, exclusive acquisition and
      // the ordinary uncontented rename path still work in the same
      // directory. The claim unlinks the released record and re-claims; the
      // held reader never sees any of it.
      const nextOwner = await acquireWaveOwner(waveRoot, "wave-owner-windows-live-replacement");
      assert.notEqual(nextOwner.instanceId, lease.instanceId, "the released lease does not block a fresh claim");
      await heartbeatWaveOwner(waveRoot, nextOwner);
      const current = await inspectWaveOwner(waveRoot);
      assert.equal(current.status, "live");
      assert.equal(current.lease?.instanceId, nextOwner.instanceId);
      assert.equal(current.lease?.heartbeatAt, nextOwner.heartbeatAt);

      // Aggregate checks: one committed document, no staging remnants, and
      // the original reader's view never advanced past its own bytes.
      assert.deepEqual(await readdir(waveRoot), ["wave-owner.json"],
        "one committed document and no staging remnants survive the contended cycle");
      assert.deepEqual(await snapshot(reader), originalBytes);
      assert.equal((await reader.stat({ bigint: true })).ino, readerIdentity.ino);
    } finally {
      await reader?.close();
      await rm(waveRoot, { recursive: true, force: true });
    }
  },
);

test(
  "a stale wave owner publication refuses against a committed foreign owner while a contended reader holds the document",
  { skip: process.platform !== "win32" },
  async (t) => {
    const waveRoot = await mkdtemp(join(tmpdir(), "wave-owner-windows-wrong-owner-"));
    const path = waveOwnerPath(waveRoot);
    let reader: FileHandle | undefined;
    try {
      const original = await acquireWaveOwner(waveRoot, "wave-owner-windows-wrong-owner");

      // A foreign valid active owner replaces the original before the
      // original's release: the committed document now names a different
      // instance, and a real contended reader is held on that document.
      await unlink(path);
      const foreign = await acquireWaveOwner(waveRoot, "wave-owner-windows-foreign");
      assert.notEqual(foreign.instanceId, original.instanceId, "the foreign owner is a distinct valid claim");
      const liveReader = await open(path, "r");
      reader = liveReader;
      const foreignBytes = await snapshot(liveReader);
      const foreignIdentity = await liveReader.stat({ bigint: true });
      assert.equal(parseLease(foreignBytes).instanceId, foreign.instanceId);
      assert.equal(parseLease(foreignBytes).status, "active");

      const assertForeignUntouched = async (): Promise<void> => {
        assert.deepEqual(await readFile(path), foreignBytes, "the committed foreign bytes stayed untouched");
        const current = await stat(path, { bigint: true });
        assert.equal(current.ino, foreignIdentity.ino, "the committed foreign file identity stayed untouched");
        assert.equal(current.dev, foreignIdentity.dev);
        assert.deepEqual(await snapshot(liveReader), foreignBytes, "the contended reader still holds its own bytes");
        assert.deepEqual(await readdir(waveRoot), ["wave-owner.json"], "the refusal staged no remnant");
        const ownership = await inspectWaveOwner(waveRoot);
        assert.equal(ownership.status, "live");
        assert.equal(ownership.lease?.instanceId, foreign.instanceId, "the foreign owner remains the live owner");
      };

      // Heartbeat first: releaseWaveOwner marks the in-memory lease
      // released, and an already-released lease would publish nothing at
      // all, so a later stale-heartbeat refusal could not be observed.
      // A stale publication must refuse against the committed foreign
      // owner's live lease, whatever diagnostic the refusal carries.
      await assert.rejects(() => heartbeatWaveOwner(waveRoot, original));
      await assertForeignUntouched();
      await assert.rejects(() => releaseWaveOwner(waveRoot, original));
      await assertForeignUntouched();

      // Red control against the pre-fix code, which fails this contended
      // publication with EPERM once its bounded rename contention retries
      // are exhausted: the rightful foreign owner can still publish, the
      // committed path advances through a new file object, and the held
      // reader keeps its own bytes.
      await heartbeatWaveOwner(waveRoot, foreign);
      assert.equal(parseLease(await readFile(path)).instanceId, foreign.instanceId);
      assert.notEqual((await stat(path, { bigint: true })).ino, foreignIdentity.ino,
        "the foreign owner's heartbeat replaced the committed document");
      assert.deepEqual(await snapshot(liveReader), foreignBytes,
        "the preexisting reader still keeps its own bytes across the owner's publication");
      assert.deepEqual(await readdir(waveRoot), ["wave-owner.json"],
        "one committed document and no staging remnants survive the case");

      // Regression for the fallback's pre-native ownership revalidation.
      // The heartbeat above replaced the committed document with a new
      // file object that liveReader no longer binds, so a fresh reader is
      // held on the current committed object: the foreign owner's release
      // then contends exactly like the heartbeat above, and after the
      // first genuine contended rename failure the committed lease is
      // rewritten IN PLACE to a different valid active lease - same file
      // object identity, different instanceId - by a strict rename
      // passthrough mock scoped to this one publication. The fallback's
      // initial receipt passed against the pre-mutation document, so only
      // the revalidation immediately before the native replace can see
      // the substitution; the release must refuse and leave the mutated
      // foreign bytes committed.
      const beforeMutation = await stat(path, { bigint: true });
      const committedBeforeMutation = await readFile(path);
      assert.equal(parseLease(committedBeforeMutation).instanceId, foreign.instanceId,
        "the fallback-committed heartbeat document names the foreign owner");

      // The held liveReader is bound to the object the heartbeat replaced;
      // hold a fresh reader on the current committed object so the
      // release below really is contended at rename time.
      const currentReader = await open(path, "r");
      assert.equal((await currentReader.stat({ bigint: true })).ino, beforeMutation.ino,
        "the contending reader holds the current committed file object");

      // A valid active lease foreign to the publishing owner: every other
      // compared field matches, so only the instanceId distinguishes it.
      const intruder: WaveOwnerLease = {
        version: 1,
        waveId: foreign.waveId,
        instanceId: "mutated-in-place-foreign-instance",
        hostPid: process.pid,
        acquiredAt: foreign.acquiredAt,
        heartbeatAt: foreign.heartbeatAt,
        status: "active",
      };
      const intruderBytes = Buffer.from(`${JSON.stringify(intruder, null, 2)}\n`, "utf8");

      const realRename = fsPromises.rename;
      let mutated = false;
      const contendedRename = t.mock.method(fsPromises, "rename",
        async (...renameArgs: Parameters<typeof fsPromises.rename>): Promise<void> => {
          const [from, to] = renameArgs;
          try {
            await realRename(from, to);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (!mutated && to === path
              && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
              // One genuine contended failure on this owned target under
              // the held reader: rewrite the committed lease in place -
              // same file object, a different valid active lease - exactly
              // as a foreign writer racing the retries would.
              const writer = await open(path, "r+");
              try {
                await writer.write(intruderBytes, 0, intruderBytes.length, 0);
                await writer.truncate(intruderBytes.length);
              } finally {
                await writer.close();
              }
              mutated = true;
            }
            throw error;
          }
        });
      try {
        // The mutated destination must refuse this owner's publication:
        // the release reports the original contended rename error, and the
        // fallback never issues its native replace over the foreign lease.
        await assert.rejects(
          () => releaseWaveOwner(waveRoot, foreign),
          (error: unknown) =>
            ["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""),
          "the refused replacement surfaces the original contended rename error",
        );
        assert.ok(mutated, "the in-place mutation ran after the first genuine contended rename");
        assert.ok(contendedRename.mock.callCount() >= 5,
          "every bounded rename attempt ran against the contended target");

        const afterRefusal = await stat(path, { bigint: true });
        assert.equal(afterRefusal.ino, beforeMutation.ino,
          "the in-place mutation preserved the committed file object identity");
        assert.equal(afterRefusal.dev, beforeMutation.dev);
        const committedAfter = await readFile(path);
        assert.deepEqual(committedAfter, intruderBytes,
          "the refused fallback left the mutated foreign lease bytes committed");
        assert.notDeepEqual(committedAfter, committedBeforeMutation,
          "the mutation really replaced the committed bytes");
        const ownership = await inspectWaveOwner(waveRoot);
        assert.equal(ownership.status, "live");
        assert.equal(ownership.lease?.instanceId, intruder.instanceId,
          "the mutated foreign lease remains the live ownership record");
        assert.deepEqual(await snapshot(currentReader), intruderBytes,
          "the contending reader is bound to the object mutated in place");
        assert.equal((await currentReader.stat({ bigint: true })).ino, beforeMutation.ino,
          "the contending reader stayed bound to the current committed file object");
        assert.deepEqual(await snapshot(liveReader), foreignBytes,
          "the original reader still holds the older replaced object's bytes");
        assert.deepEqual(await readdir(waveRoot), ["wave-owner.json"],
          "the refused fallback cleaned its staged temp and left one committed document");
      } finally {
        t.mock.restoreAll();
        await currentReader.close();
      }
    } finally {
      await reader?.close();
      await rm(waveRoot, { recursive: true, force: true });
    }
  },
);
