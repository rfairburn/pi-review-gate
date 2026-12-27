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
      if (attempt >= REPLACE_ATTEMPTS || !isRefusedReplace(error)) throw error;
      if ((await stat(path).catch(() => undefined))?.isDirectory()) throw error;
      await delay(REPLACE_RETRY_MS);
    }
  }
}

export const REPLACE_ATTEMPTS = 5;
export const REPLACE_RETRY_MS = 50;

/** Windows refused a rename, as it does while another process has the destination open. */
export function isRefusedReplace(error: unknown): boolean {
  const code = fileErrorCode(error);
  return process.platform === "win32" && (error as NodeJS.ErrnoException).syscall === "rename"
    && (code === "EPERM" || code === "EBUSY" || code === "EACCES");
}

/**
 * Run a synchronous save that ends in a rename, and run all of it again while
 * Windows refuses that rename, on the bounds of {@link replaceFile}. Checks the
 * save makes right before its rename are therefore repeated for every attempt.
 * The wait between attempts never blocks the thread.
 */
export async function retryRefusedReplace<T>(save: () => T): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return save();
    } catch (error) {
      if (attempt >= REPLACE_ATTEMPTS || !isRefusedReplace(error)) throw error;
      await delay(REPLACE_RETRY_MS);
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
