/** Faults for the staged and parent-directory handles of one atomic publication. */
export interface PublicationHandleFaultPlan {
  failWrite?: Error;
  failSync?: Error;
  failClose?: Error;
  failDirSync?: Error;
  failDirClose?: Error;
}

/**
 * Wraps the real FileHandles a test hands to a production writer. Each stage is
 * added to `attempts` when it is called and to `completed` after the real call
 * succeeds; a planned fault throws between the two, so the real call never runs.
 *
 * Callers keep the filesystem patching, what they record about each open, and
 * any staged `chmod`, because those differ between writers.
 */
export function publicationHandleFaults(
  plan: PublicationHandleFaultPlan,
  attempts: string[],
  completed: string[],
) {
  const trackedHandles: Array<{ real: any; productionClosed: boolean }> = [];

  const stage = async (name: string, fault: Error | undefined, run: () => Promise<unknown>): Promise<void> => {
    attempts.push(name);
    if (fault) throw fault;
    await run();
    completed.push(name);
  };

  /** Returns the real close, which also records that production closed the handle. */
  const track = (real: any): (() => Promise<void>) => {
    const tracked = { real, productionClosed: false };
    trackedHandles.push(tracked);
    return async () => {
      await real.close();
      tracked.productionClosed = true;
    };
  };

  return {
    wrapStaged(real: any) {
      const closeReal = track(real);
      return {
        writeFile: (data: unknown, encoding?: string) =>
          stage("write", plan.failWrite, () => real.writeFile(data, encoding)),
        sync: () => stage("sync", plan.failSync, () => real.sync()),
        close: () => stage("close", plan.failClose, closeReal),
      };
    },

    async openDirectory(openReal: () => Promise<any>) {
      // Windows directory handles/fsync are not portable. On that host these
      // tests check call ordering and fault tolerance with a mock, not native fsync.
      const real = process.platform === "win32"
        ? { sync: async () => undefined, close: async () => undefined }
        : await openReal();
      const closeReal = track(real);
      return {
        sync: () => stage("dir-sync", plan.failDirSync, () => real.sync()),
        close: () => stage("dir-close", plan.failDirClose, closeReal),
      };
    },

    /**
     * Close every real handle production did not close, bypassing the faults.
     * An injected close fault throws before the real close, so without this the
     * descriptor would be left to GC-closing (DEP0137).
     */
    async closeRemaining(): Promise<void> {
      await Promise.all(trackedHandles.map((tracked) => {
        if (tracked.productionClosed) return Promise.resolve();
        tracked.productionClosed = true; // one genuine close attempt, success or not
        return tracked.real.close().catch(() => undefined);
      }));
    },
  };
}
