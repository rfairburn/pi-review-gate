import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

/** The form Windows generates for a short ("8.3") name, such as `SHORTN~1.TXT`. */
const GENERATED_SHORT_NAME = /^[^.]{1,6}~\d{1,6}(?:\.[^.]{1,3})?$/;

/**
 * `path` with each Windows short name replaced by the entry's full name, so two
 * spellings of one folder compare equal as text. Links are never followed: a
 * link keeps its own name, so a path cannot move into or out of a folder here.
 * Names that no longer exist are kept, and other platforms are unaffected.
 */
export function withoutShortNames(path: string): string {
  const absolute = resolve(path);
  if (process.platform !== "win32" || !absolute.includes("~")) return absolute;
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  const name = basename(absolute);
  return join(withoutShortNames(parent), GENERATED_SHORT_NAME.test(name) ? fullName(absolute, name) : name);
}

/** {@link relative}, for paths that may spell the same Windows folder two ways. */
export function relativeByFullName(from: string, to: string): string {
  return relative(withoutShortNames(from), withoutShortNames(to));
}

function fullName(path: string, name: string): string {
  try {
    return lstatSync(path).isSymbolicLink() ? name : basename(realpathSync.native(path));
  } catch {
    return name;
  }
}
