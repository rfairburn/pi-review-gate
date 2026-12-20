import type { BigIntStats } from "node:fs";
import { lstat, type FileHandle } from "node:fs/promises";

/**
 * A device or file id that survives JSON without rounding: ids that fit a
 * JavaScript number stay numbers, and larger ones (NTFS assigns them) are
 * decimal strings. Canonical, so strict equality compares exact ids. Same stored
 * form as `SourceIdentityComponent`, which also refuses zero and rounded ids.
 */
export type FileId = number | string;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_UINT64 = 18446744073709551615n;

export function fileIdOf(value: bigint): FileId {
  // Node's bigint stats are signed: an id with the top bit set arrives negative.
  const id = BigInt.asUintN(64, value);
  return id <= MAX_SAFE ? Number(id) : id.toString(10);
}

/**
 * A stored id this or an earlier version could have written. Earlier versions
 * stored every id as a number, so a large one is already rounded.
 */
export function isStoredFileId(value: unknown): value is FileId {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0;
  if (typeof value !== "string" || !/^[1-9][0-9]{15,19}$/.test(value)) return false;
  const exact = BigInt(value);
  return exact > MAX_SAFE && exact <= MAX_UINT64;
}

/**
 * Exact equality, except that an id an earlier version already rounded can only
 * be compared rounded; treating it as different would report every such file in
 * an older record as modified.
 */
export function sameFileId(actual: FileId, expected: FileId): boolean {
  if (actual === expected) return true;
  const [rounded, exact] = typeof actual === "number" ? [actual, expected] : [expected, actual];
  return typeof rounded === "number" && !Number.isSafeInteger(rounded)
    && typeof exact === "string" && Number(exact) === rounded;
}

/** The stat fields file identities use, with exact ids and Node's own numeric times. */
export interface ExactFileStat {
  dev: FileId;
  ino: FileId;
  mode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Node's own conversion, so times equal `Stats.mtimeMs` and stored records. */
function milliseconds(ns: bigint): number {
  const remainder = ((ns % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
  return Number((ns - remainder) / 1_000_000_000n) * 1000 + Number(remainder) / 1e6;
}

function exactFileStat(stat: BigIntStats): ExactFileStat {
  return {
    dev: fileIdOf(stat.dev),
    ino: fileIdOf(stat.ino),
    mode: Number(stat.mode),
    size: Number(stat.size),
    mtimeMs: milliseconds(stat.mtimeNs),
    ctimeMs: milliseconds(stat.ctimeNs),
    isFile: () => stat.isFile(),
    isDirectory: () => stat.isDirectory(),
    isSymbolicLink: () => stat.isSymbolicLink(),
  };
}

export async function lstatExact(path: string): Promise<ExactFileStat> {
  return exactFileStat(await lstat(path, { bigint: true }));
}

export async function handleStatExact(handle: Pick<FileHandle, "stat">): Promise<ExactFileStat> {
  return exactFileStat(await handle.stat({ bigint: true }));
}
