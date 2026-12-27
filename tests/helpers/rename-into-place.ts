import type * as nodeFs from "node:fs";

/**
 * Windows refuses to rename over a file another process has open, which happens
 * when a fake worker publishes a receipt while its parent is claiming the last
 * one. Retry as the product's own receipt writer does (`replaceStaged` in
 * `src/execution/durable-write.ts`); other platforms and errors fail at once.
 */
function renameIntoPlace(fs: typeof nodeFs, from: string, to: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const contended = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (process.platform !== "win32" || !contended || attempt >= 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** The function as source text, to call inside a generated fake worker script. */
export const RENAME_INTO_PLACE_SOURCE = `(${renameIntoPlace.toString()})`;
