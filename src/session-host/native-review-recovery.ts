import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { SessionStateStore } from "../session-state";
import { applyNativeReviewIntakeDeltas } from "./native-review-observations";
import { createSessionHostStateDirectoryAsync, sessionHostStateDir } from "./roster-store";

export interface NativeReviewRecovery {
  readonly agentDir: string;
  readonly verified: (sessionId: string) => boolean;
}

// The roster owner excludes other hosts in this agent directory. Two live
// lanes within it must not independently advance the same sidecar revision.
const owners = new Map<string, symbol>();

export class ReviewDirectoryUnavailable extends Error {}

async function reviewDirectory(path: string, shared: boolean): Promise<void> {
  // As for the live lane, a failed platform creator may still leave an
  // ordinary directory usable. Inspect the result, never repair permissions.
  const creation = await createSessionHostStateDirectoryAsync(path);
  if (creation.outcome === "failed") {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw new ReviewDirectoryUnavailable();
    });
  }
  const stat = await lstat(path);
  // The shared roster directory may be searchable. Only the conversation
  // leaf holds review data, and it must be private.
  if (!stat.isDirectory() || await realpath(path) !== path || (process.platform !== "win32"
    && (stat.uid !== process.getuid?.() || (stat.mode & (shared ? 0o022 : 0o077)) !== 0))) {
    throw new ReviewDirectoryUnavailable();
  }
}

/** Raw records and the sidecar share a stable root outside the per-run
 * directory. No path, checkpoint namespace or owner comes from saved data. */
export async function acquireReviewStore(recovery: NativeReviewRecovery, backend: string, sessionId: string, workspace: string) {
  const cwd = await realpath(workspace);
  const root = sessionHostStateDir(await realpath(recovery.agentDir));
  const key = createHash("sha256").update(JSON.stringify([backend, sessionId, cwd])).digest("hex");
  const agentDir = join(root, `primary-review-${key}`);
  if (owners.has(agentDir)) throw new Error("review already owned");
  const token = Symbol();
  owners.set(agentDir, token);
  const release = () => { if (owners.get(agentDir) === token) owners.delete(agentDir); };
  try {
    await reviewDirectory(root, true);
    await reviewDirectory(agentDir, false);
    const store = new SessionStateStore({ sessionFile: join(agentDir, "primary"), sessionId, cwd }, undefined,
      applyNativeReviewIntakeDeltas);
    const stat = await lstat(store.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("unsafe review state");
    const scope = { agentDir, sessionId };
    // A provisional prompt may arm new work, but cannot read a previous
    // conversation's request, findings or baseline on the strength of its ID.
    if (stat && !recovery.verified(sessionId)) throw new Error("unverified review identity");
    const restored = stat ? await store.restore(cwd, scope, { retainPrimaryReview: true }) : undefined;
    if (stat && (!restored || !recovery.verified(sessionId))) throw new Error("review ownership lost");
    return { scope, store, restored, release };
  } catch (error) {
    release();
    throw error;
  }
}

export type NativeReviewStore = Awaited<ReturnType<typeof acquireReviewStore>>;
