/**
 * Windows-only recovery for a contended wave-owner lease publication (issue #833).
 *
 * A wave-owner heartbeat or release commits through the shared durable
 * replace writer: an owned, exclusively created, fsynced staged file renamed
 * into place with the launcher's bounded contention retries. On Windows that
 * rename can keep failing EPERM/EBUSY/EACCES for the whole retry budget while
 * an ordinary reader still holds wave-owner.json open — a live controller
 * then loses heartbeats for a reason recovery can legitimately answer: an
 * open reader, not an unsafe disk state.
 *
 * This module arms the durable-write recovery seam for exactly one situation:
 * the bounded rename attempts exhausted with a verified contention code, and
 * the existing destination is proven to be this writer's own active lease —
 * same waveId, instanceId, hostPid, and acquiredAt, status active, and this
 * very process is that host. The initial receipt is captured before the
 * first rename attempt: the bound directory's identity
 * from an open directory handle — a Windows path stat can omit the volume
 * ID, so a path stat only ever checks type and reparse state, never dev —
 * and the destination's identity proven from an open descriptor whose bytes
 * were read through that same descriptor, each ownership read bounded to
 * the size that same descriptor already proved rather than driven to an
 * unbounded EOF by a destination that grows during the contention, so the
 * body proof and the identity receipt describe one object. The failed
 * rename attempts can outlast that initial proof, and an in-place rewrite
 * of the destination can replace this controller's lease bytes with a
 * different valid lease while preserving the file object's identity —
 * something no identity comparison can see — so immediately before the
 * one native replace the complete destination proof is re-run through
 * fresh handles and must reproduce the initial receipt: the same
 * handle-derived directory and destination identities, compared
 * handle-to-handle, and bytes that again prove this controller's own
 * active lease. The staged identity and exact body come from the original
 * exclusive creation handle inside durable-write.
 *
 * The commit is at most one directory-relative `FileRenameInfoEx` replace
 * (NT class 65, flags 3) issued exactly once by the fixed trusted system
 * interpreter already reused from the Network peer stores
 * (`windowsNativeReplaceExistingFile`), which re-proves directory, source,
 * and destination identities through one bound handle immediately before the
 * replace and proves the staged object at the destination name immediately
 * after it. This module then re-proves the staged file itself — handle-derived
 * identity, single link, exact size, and exact bytes — and re-validates the
 * destination's active ownership — fresh handle receipts matching the
 * initial identities and bounded bytes again proving this controller's own
 * active lease — as the last check immediately before the helper call, and
 * runs that same staged proof on the destination name immediately after a
 * committed replace; success is reported only when every proof holds.
 *
 * Everything else stays exactly as it was: POSIX, exclusive acquisition,
 * unrelated durable writes, and every unverified, unrelated, uncertain, or
 * unsupported outcome fall back only to today's error reporting — the
 * original rename error, never a reported success. A replacement refused
 * before its native call — including one whose pre-native ownership
 * revalidation finds the destination bytes no longer proving this
 * controller's own active lease, or the directory or destination identity
 * no longer matching the initial receipt — leaves the old lease bytes in
 * place; once the native call may have happened, the new lease may already
 * be visible even though the write reports failure. There is no dev
 * comparison between two different
 * objects sampled through lstat and fstat — identity is only ever compared
 * handle-to-handle, and the fresh handle receipts taken for the pre-native
 * revalidation are compared only against the initial handle receipts — no
 * retry loop is added, no rename follows the one native replace, no
 * deletion of a staged name this call can no longer prove, and no helper
 * startup on a successful normal rename.
 */
import { fstatSync, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { basename, dirname } from "node:path";

import type {
  DurableWriteOptions,
  WindowsContendedReplaceReceipt,
  WindowsContendedReplaceStagedFacts,
} from "./durable-write";
import type { WaveOwnerLease } from "./wave-owner";
import type { WindowsPrivateArtifactIdentity } from "../session-host/network/peer-state-permission-policy";
import { windowsNativeReplaceExistingFile } from "../session-host/network/windows-native-peer-replacement";

/** Upper bound on the lease body this recovery is willing to read and parse. */
const MAX_LEASE_BODY_BYTES = 64 * 1024;

/**
 * True only when the destination bytes are exactly this controller's own
 * active lease: a valid version-1 lease, still active, naming the same
 * waveId, instanceId, hostPid, and acquiredAt as the lease being published,
 * with this very process as that host. A released, corrupt, foreign, or
 * dead-controller lease is never eligible — the recovery replaces only the
 * live owner's own record.
 */
function provesOwnActiveLease(body: string, publishing: WaveOwnerLease): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object") return false;
  const existing = parsed as Partial<WaveOwnerLease>;
  return existing.version === 1
    && existing.status === "active"
    && existing.waveId === publishing.waveId
    && existing.instanceId === publishing.instanceId
    && existing.hostPid === publishing.hostPid
    && existing.hostPid === process.pid
    && existing.acquiredAt === publishing.acquiredAt
    && typeof existing.heartbeatAt === "string";
}

function artifactIdentity(stats: BigIntStats): WindowsPrivateArtifactIdentity {
  return { dev: stats.dev, ino: stats.ino };
}

/**
 * The per-write recovery options for one wave-owner replace publication.
 * Non-Windows writers get an empty options object, so the shared durable
 * writer performs no extra call and arms no seam at all there.
 */
export function windowsWaveOwnerReplacementOptions(path: string, lease: WaveOwnerLease): DurableWriteOptions {
  if (process.platform !== "win32") return {};
  const directory = dirname(path);
  const destinationName = basename(path);
  return {
    windowsContendedReplace: {
      captureContendedReplace: () => captureOwnerReceipt(path, lease),
      commitContendedReplace: (receipt, staged) =>
        commitVerifiedReplacement(path, directory, destinationName, lease, receipt, staged),
    },
  };
}

/**
 * Prove the bound directory and the existing destination: neither is a
 * reparse point, the destination is a single-linked regular file within
 * the size bound, and the bytes read through that same open descriptor —
 * bounded to the size that descriptor proved, never read to an unbounded
 * EOF — are this controller's own active lease. This runs once before any
 * rename is attempted and once more immediately before the one native
 * replace, whose fresh receipts are then compared handle-to-handle
 * against the initial ones. Both returned
 * identities come from open handles, never from a path stat's dev: on NTFS
 * a path stat can report dev=0 while a handle reports the volume ID (the
 * `readSourceRootIdentity` pattern), and the helper's request requires
 * positive identities that its own bound handle then re-proves. Returns
 * undefined for "this write recovers nothing".
 */
async function captureOwnerReceipt(
  path: string,
  lease: WaveOwnerLease,
): Promise<WindowsContendedReplaceReceipt | undefined> {
  const directory = dirname(path);
  // The path stat rejects reparse points and wrong types only; the identity
  // itself is taken from an open handle because a Windows path stat can
  // report an incomplete (dev=0) volume identity.
  const directoryStats = await lstat(directory, { bigint: true }).catch(() => undefined);
  if (directoryStats === undefined || directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) return undefined;
  let directoryHandle: FileHandle | undefined;
  let directoryIdentity: WindowsPrivateArtifactIdentity | undefined;
  try {
    directoryHandle = await open(directory, "r");
    const dir = fstatSync(directoryHandle.fd, { bigint: true });
    if (!dir.isDirectory() || dir.dev <= 0n || dir.ino <= 0n
      || dir.ino !== directoryStats.ino
      || (directoryStats.dev !== 0n && directoryStats.dev !== dir.dev)) return undefined;
    directoryIdentity = artifactIdentity(dir);
  } catch {
    return undefined;
  } finally {
    if (directoryHandle) await directoryHandle.close().catch(() => undefined);
  }
  if (directoryIdentity === undefined) return undefined;
  const before = await lstat(path, { bigint: true }).catch(() => undefined);
  if (before === undefined || before.isSymbolicLink() || !before.isFile()) return undefined;
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "r");
    const opened = fstatSync(handle.fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n
      || opened.size <= 0n || opened.size > BigInt(MAX_LEASE_BODY_BYTES)) return undefined;
    const body = await readBoundedLeaseBody(handle, opened.size);
    if (body === undefined) return undefined;
    if (!provesOwnActiveLease(body, lease)) return undefined;
    return {
      directoryIdentity,
      destinationIdentity: artifactIdentity(opened),
    };
  } catch {
    return undefined;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

/**
 * Read exactly `size` bytes — the size already proven through this same
 * open descriptor — with positional reads through that descriptor, so a
 * destination that grows without bound during the contention can never
 * drive an unbounded read-to-EOF. Then re-stat the same descriptor: a
 * file whose size moved while being read, or that truncated short of
 * `size`, does not describe one stable object for the body proof, so the
 * receipt fails closed.
 */
async function readBoundedLeaseBody(handle: FileHandle, size: bigint): Promise<string | undefined> {
  const buffer = Buffer.alloc(Number(size));
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead <= 0) return undefined;
    offset += bytesRead;
  }
  if (fstatSync(handle.fd, { bigint: true }).size !== size) return undefined;
  return buffer.toString("utf8");
}

/**
 * The last commit attempt: re-prove this call's staged file through an open
 * handle (closing it before the helper starts), then re-validate the
 * destination's active ownership through fresh handles as the very last
 * check before the native call: the complete initial destination proof
 * re-runs and must reproduce the receipt captured before the first
 * rename — the same handle-derived directory and destination identities,
 * and bounded bytes that still prove this controller's own active lease.
 * An in-place rewrite of the destination while the rename retries were
 * failing preserves the file object's identity while replacing its bytes
 * with a foreign lease, so identity alone cannot see the substitution and
 * the body proof refuses it. Then issue one directory-relative class-65
 * flags-3 replace exactly once through the reused trusted helper, and run
 * the same staged proof on the destination name. Any refusal, unsupported
 * API, child failure, timeout, or identity, size, link, or body mismatch
 * is false: the caller sees the original contention error and never a
 * claimed success. A refusal before the native call leaves the old lease
 * in place; if the result after the native call is uncertain, the new
 * lease may already be visible. No rename follows this call in either
 * outcome, and no retry loop is introduced here.
 */
async function commitVerifiedReplacement(
  path: string,
  directory: string,
  destinationName: string,
  publishing: WaveOwnerLease,
  receipt: WindowsContendedReplaceReceipt,
  staged: WindowsContendedReplaceStagedFacts,
): Promise<boolean> {
  if (!(await provesStagedObject(staged.path, staged))) return false;
  if (!(await provesStillOwnActiveLease(path, publishing, receipt))) return false;
  const replaced = windowsNativeReplaceExistingFile({
    directory,
    directoryIdentity: receipt.directoryIdentity,
    sourceName: basename(staged.path),
    sourceIdentity: staged.identity,
    sourceSizeBytes: staged.sizeBytes,
    destinationName,
    destinationIdentity: receipt.destinationIdentity,
  });
  if (!replaced) return false;
  return await provesStagedObject(path, staged);
}

/**
 * The pre-native ownership revalidation: re-run the complete initial
 * destination proof through fresh handles and require it to reproduce the
 * initial receipt. A fresh captureOwnerReceipt must succeed against the
 * destination's current bytes — still a bounded read through an open
 * descriptor of this controller's own active lease — and both fresh
 * handle-derived identities, for the bound directory and for the existing
 * destination, must equal the identities captured before the first rename
 * attempt, compared handle-to-handle. Any identity mismatch, or an
 * unprovable, foreign, released, or dead-controller lease body, fails
 * closed before the native call.
 */
async function provesStillOwnActiveLease(
  path: string,
  publishing: WaveOwnerLease,
  receipt: WindowsContendedReplaceReceipt,
): Promise<boolean> {
  const current = await captureOwnerReceipt(path, publishing);
  if (current === undefined) return false;
  return provesSameHandleIdentity(current.directoryIdentity, receipt.directoryIdentity)
    && provesSameHandleIdentity(current.destinationIdentity, receipt.destinationIdentity);
}

/** Compare two artifact identities that were each taken from an open handle. */
function provesSameHandleIdentity(
  current: WindowsPrivateArtifactIdentity,
  original: WindowsPrivateArtifactIdentity,
): boolean {
  return current.dev === original.dev && current.ino === original.ino;
}

/**
 * Prove that `path` currently resolves to this call's staged object: the
 * path stat only rejects reparse points and non-files, and an open handle
 * then proves a single-linked regular file whose handle-derived identity,
 * exact size, and exact bytes match the staged facts. Only fstat results
 * are compared with the creation handle's fstat identity.
 */
async function provesStagedObject(
  path: string,
  staged: WindowsContendedReplaceStagedFacts,
): Promise<boolean> {
  const named = await lstat(path, { bigint: true }).catch(() => undefined);
  if (named === undefined || named.isSymbolicLink() || !named.isFile()) return false;
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "r");
    const opened = fstatSync(handle.fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n
      || opened.dev !== staged.identity.dev || opened.ino !== staged.identity.ino
      || opened.size !== BigInt(staged.sizeBytes)) return false;
    return (await handle.readFile()).equals(Buffer.from(staged.body, "utf8"));
  } catch {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}
