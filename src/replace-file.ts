import { rename, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Publish a closed, synced temporary file over `path`.
 *
 * Windows refuses the rename while another process, such as a virus scanner or
 * indexer, has the destination open. That usually clears in milliseconds, so it
 * is retried on the same bounds as durable execution records
 * (`src/execution/durable-write.ts`): five attempts, 50 ms apart. Every other
 * platform and error fails at once. The caller still owns the temporary file
 * when this rejects.
 */
export async function replaceFile(temporary: string, path: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(temporary, path);
      return;
    } catch (error) {
      const code = fileErrorCode(error);
      if (process.platform !== "win32" || attempt >= 5
        || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      if ((await stat(path).catch(() => undefined))?.isDirectory()) throw error;
      await delay(50);
    }
  }
}

/** A system error's code, such as `EPERM`; never its message, which names private paths. */
export function fileErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && /^E[A-Z0-9_]{1,31}$/.test(code) ? code : undefined;
}

/** Shared by every harness: the automatic review state was not written. */
export function reviewStateSaveNotice(error?: unknown): string {
  const code = fileErrorCode(error);
  return `review gate: automatic review state could not be saved${code ? ` (${code})` : ""}; recovery is not confirmed`;
}
