import assert from "node:assert/strict";
import type { BigIntStats, Stats } from "node:fs";

/**
 * Give every file an exact 64-bit id above 2^53, such that all of them round to
 * ONE JavaScript number. NTFS can assign such ids but a test cannot ask it to, so
 * the ids are substituted here, on every platform. Covered: `lstatSync`,
 * `fstatSync`, the promise `lstat`, and `stat` on promise-opened handles.
 *
 * Distinct real files keep distinct exact ids and one file keeps its id across
 * path and handle stats: the substitute is keyed by the real bigint ino alone,
 * because an NTFS path stat can omit the volume id, and fixtures use one volume.
 * Everything else in a stat stays real, unless `tieChangeTimes` gives every file
 * one change time, as files written within one clock tick have. A reader comparing number-valued ids
 * therefore sees every file as the same file.
 */
export const ROUNDED_FILE_ID_BASE = 2n ** 60n;
/** Near 2^60 doubles are 256 apart below and above, so offsets under 128 round down. */
const MAX_ROUNDED_IDS = 127;
const TIED_CHANGE_TIME_MS = 1_700_000_000_000;

type AnyStats = Stats | BigIntStats;
type Restore = () => void;

const fs = require("node:fs") as typeof import("node:fs");
const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises");

function replace(target: object, name: string, wrap: (original: (...args: any[]) => any) => (...args: any[]) => any): Restore {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  assert.ok(descriptor && typeof descriptor.value === "function", `cannot substitute ${name}`);
  const original = descriptor.value.bind(target) as (...args: any[]) => any;
  Object.defineProperty(target, name, { ...descriptor, value: wrap(original) });
  return () => Object.defineProperty(target, name, descriptor);
}

export function roundFileIds({ tieChangeTimes = false } = {}): Restore {
  const ids = new Map<bigint, bigint>();
  const substitute = <T extends AnyStats | undefined>(stats: T): T => {
    if (stats === undefined) return stats;
    if (tieChangeTimes) {
      stats.ctimeMs = typeof stats.ctimeMs === "bigint" ? BigInt(TIED_CHANGE_TIME_MS) : TIED_CHANGE_TIME_MS;
      if ("ctimeNs" in stats) stats.ctimeNs = BigInt(TIED_CHANGE_TIME_MS) * 1_000_000n;
    }
    if (typeof stats.ino === "bigint") {
      const key = stats.ino;
      let id = ids.get(key);
      if (id === undefined) {
        assert.ok(ids.size < MAX_ROUNDED_IDS, "too many files for one rounded id");
        id = ROUNDED_FILE_ID_BASE + BigInt(ids.size + 1);
        ids.set(key, id);
      }
      (stats as BigIntStats).ino = id;
    } else {
      (stats as Stats).ino = Number(ROUNDED_FILE_ID_BASE);
    }
    return stats;
  };
  const sync = (original: (...args: any[]) => any) => (...args: any[]) => substitute(original(...args));
  const promised = (original: (...args: any[]) => any) => async (...args: any[]) => substitute(await original(...args));
  const restores = [
    replace(fs, "lstatSync", sync),
    replace(fs, "fstatSync", sync),
    replace(fsPromises, "lstat", promised),
    replace(fsPromises, "open", (original) => async (...args) => {
      const handle = await original(...args);
      const stat = handle.stat.bind(handle);
      handle.stat = async (...options: any[]) => substitute(await stat(...options));
      return handle;
    }),
  ];
  return () => { for (const restore of restores.reverse()) restore(); };
}
