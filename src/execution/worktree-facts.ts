import { unlessUnconfirmed } from "../checkpoint/errors";

/**
 * What one Git process says about a detached worker worktree. Every worker
 * launch and commit checks these facts, and each Git launch is slow on Windows.
 */
export interface DetachedWorktreeFacts {
  /** `--show-toplevel`, as Git printed it. */
  topLevel: string;
  /** `--git-common-dir`, as Git printed it (possibly relative to the worktree). */
  commonDir: string;
  /** The commit HEAD names. */
  head: string;
}

/**
 * Read the facts in one process. Undefined unless Git gave exactly one line per
 * question and HEAD is detached: the caller then asks each question on its own,
 * which keeps the specific refusal for whatever is wrong.
 */
export async function readDetachedWorktreeFacts(
  gitOut: (args: string[]) => Promise<string>,
): Promise<DetachedWorktreeFacts | undefined> {
  const out = await gitOut([
    "rev-parse", "--show-toplevel", "--git-common-dir", "HEAD", "--symbolic-full-name", "HEAD",
  ]).catch(unlessUnconfirmed(""));
  const [topLevel, commonDir, head, headName, ...rest] = out.split(/\r?\n/u);
  if (!topLevel || !commonDir || rest.length > 0 || headName !== "HEAD") return undefined;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head ?? "")) return undefined;
  return { topLevel, commonDir, head: head! };
}
