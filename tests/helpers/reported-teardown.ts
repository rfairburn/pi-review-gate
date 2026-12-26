import { rm } from "node:fs/promises";

export type TeardownStep = readonly [label: string, run: () => unknown];

/**
 * Run every teardown step in order, then remove the test's own directory.
 *
 * A failed step never stops the later ones, and every failure is reported. The
 * removal retries for a bounded time because Windows can release a directory
 * shortly after the process that used it has exited; it is no substitute for
 * stopping that process. A directory that stays is named.
 */
export async function reportedTeardown(root: string, steps: readonly TeardownStep[],
  remove: (path: string) => Promise<void> = (path) => rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })): Promise<void> {
  const errors: Error[] = [];
  for (const [label, run] of [...steps, [`removal of ${root} (left behind)`, () => remove(root)] as const]) {
    try {
      await run();
    } catch (cause) {
      errors.push(new Error(`${label} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }));
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, `Test teardown failed: ${errors.map(({ message }) => message).join("; ")}`);
}
