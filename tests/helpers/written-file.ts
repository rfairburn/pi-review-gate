import { statSync } from "node:fs";

/**
 * Whether another process has finished creating `path` and written to it.
 *
 * `writeFileSync` creates the file before its bytes land, so a reader that waits
 * only for the file to exist can read it empty: `JSON.parse("")` throws, and
 * `Number("")` is a process ID of 0. Wait on this before reading a short file
 * that another process writes in one call.
 */
export function hasContent(path: string): boolean {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats !== undefined && stats.size > 0;
}
