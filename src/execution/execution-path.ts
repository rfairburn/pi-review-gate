import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/**
 * A resolved path key, or undefined when the value cannot name a path.
 *
 * A recorded path containing a parent segment (`..`) is refused outright:
 * `resolve()` erases both the parent segment and any symlink it passed through,
 * so `alias/../wave` would be keyed as `wave` and certified absent while the
 * path the record actually names resolves somewhere else entirely. Neither
 * comparison identity nor positive absence may be inferred from such a path.
 */
export function executionPathKey(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const separators = process.platform === "win32" ? /[\\/]/ : /\//;
  if (value.split(separators).includes("..")) return undefined;
  try {
    return resolve(value);
  } catch {
    return undefined;
  }
}

/**
 * Positive absence only, and only for the recorded path itself: `lstat` (never
 * `stat`, so a symlink leaf — dangling or not — is an existing entry) reports
 * ENOENT, and every existing ancestor of that path is a real directory. The
 * ancestor walk matters: a leaf `ENOENT` below a dangling or otherwise
 * unresolved symlink ancestor says only that the symlink does not currently
 * resolve, and a real nearest parent can itself be reached through a higher
 * redirected symlink — in both cases the recorded work may still exist at the
 * link's target, which is a path-obscured reference, not a collected artifact.
 * A genuinely reclaimed parent (the parent directory itself is gone) still
 * walks up to its real existing directory ancestors and reconciles. `ENOTDIR`,
 * `EACCES`, and any
 * other I/O failure are never evidence of absence, matching the ownership
 * guard's discipline for artifact cleanup.
 */
export async function isExecutionPathPositivelyAbsent(path: unknown): Promise<boolean> {
  if (typeof path !== "string" || path.length === 0) return false;
  let target = executionPathKey(path);
  if (target === undefined) return false;
  try {
    await lstat(target);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return false;
  }
  let foundDirectory = false;
  for (;;) {
    const parent = dirname(target);
    if (parent === target) return foundDirectory;
    try {
      // Any symlink (live or dangling) or non-directory anywhere on the way up
      // leaves the recorded path's absence unexplained, so it is never treated
      // as collected work.
      const parentEntry = await lstat(parent);
      if (!parentEntry.isDirectory() || parentEntry.isSymbolicLink()) return false;
      foundDirectory = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      // Below the first existing ancestor the chain is fully accounted for; an
      // ancestor vanishing after one was already seen is an unexplained race.
      if (foundDirectory || code !== "ENOENT") return false;
    }
    target = parent;
  }
}
