// Issue #833: the scoped recording call-through behind the application-command
// traversal cases' proof that the resolver hands the REAL filesystem its exact
// UNCLEANED candidate spelling.
//
// `resolveApplicationCommand` tests each candidate with `stat` and an X_OK
// `access` from `node:fs/promises`, and deliberately never collapses a `..`
// that follows a symlinked directory. A returned path alone cannot prove the
// spelling the filesystem actually received, so the test wraps exactly those
// two real functions: every call's first argument is recorded, the real
// function is then invoked with the original arguments untouched, and its
// result or rejection passes through unchanged. Nothing here emulates the
// filesystem, rewrites an argument, or replaces a result; the originals are
// reinstalled by `restore()`, which the calling test must run in a `finally`,
// so the patch is scoped to the resolutions under test.
//
// Why `require` and not `import * as`: the compiled production modules import
// `{ access, stat } from "node:fs/promises"`, which is CommonJS-emitted as a
// property lookup on the live `require("node:fs/promises")` exports object at
// every call. Replacing properties on that same live object is therefore what
// the production calls go through. An `import * as` namespace would be a
// copied object the production module never consults, and would record
// nothing.
import type { access, stat } from "node:fs/promises";

export interface RealFilesystemSpellingRecord {
  /** The first argument of every observed real `fs.promises.stat` call, exactly as handed over. */
  readonly statPaths: readonly unknown[];
  /** The first argument of every observed real `fs.promises.access` call, exactly as handed over. */
  readonly accessPaths: readonly unknown[];
  /** Reinstall the original `stat` and `access`. Idempotent; call it from a `finally`. */
  restore(): void;
}

/**
 * Start recording the real `fs.promises.stat` and `fs.promises.access` calls
 * made until `restore()` runs. Each wrapped call forwards to the original
 * function with the original arguments and returns or throws exactly what the
 * original returned or threw.
 */
export function recordRealFilesystemSpellings(): RealFilesystemSpellingRecord {
  const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises");
  const realStat = fsPromises.stat;
  const realAccess = fsPromises.access;
  const statPaths: unknown[] = [];
  const accessPaths: unknown[] = [];
  const forward = (target: unknown) => (...args: unknown[]): unknown =>
    (target as (...forwarded: unknown[]) => unknown)(...args);
  fsPromises.stat = ((...args: unknown[]): unknown => {
    statPaths.push(args[0]);
    return forward(realStat)(...args);
  }) as unknown as typeof stat;
  fsPromises.access = ((...args: unknown[]): unknown => {
    accessPaths.push(args[0]);
    return forward(realAccess)(...args);
  }) as unknown as typeof access;
  let restored = false;
  return {
    statPaths,
    accessPaths,
    restore(): void {
      if (restored) return;
      restored = true;
      fsPromises.stat = realStat;
      fsPromises.access = realAccess;
    },
  };
}
