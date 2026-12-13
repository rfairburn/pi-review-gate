import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { runPromptProcess } from "../adapters/process";
import { expandUserPath } from "./profiles";
import type { CloneFailureReason, WorkspaceClone } from "./workspace-creation";

type CloneResult = { ok: true; workspace: string } | { ok: false; reason: CloneFailureReason };

/** The manager supplies a validated request. Git owns the destination and decides success. */
export async function prepareWorkspaceClone(
  workspace: string,
  { clone: { url, branch } }: WorkspaceClone,
  signal: AbortSignal,
): Promise<CloneResult> {
  if (signal.aborted) return { ok: false, reason: "cancelled" };
  const destination = resolve(expandUserPath(workspace));
  try {
    mkdirSync(dirname(destination), { recursive: true });
  } catch {
    return { ok: false, reason: "destination" };
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never",
  };
  // Keep the owner's authentication and Git configuration, without inheriting a different worktree.
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|TRACE.*|CURL_VERBOSE)$/i.test(key)) {
      delete env[key];
    }
  }
  try {
    const result = await runPromptProcess({
      command: "git",
      args: ["clone", ...(branch ? ["--branch", branch] : []), "--", url, destination],
      cwd: process.cwd(),
      env,
      signal,
      timeoutMs: 300_000,
      prompt: "",
      maxRetainedOutputBytes: 0,
    });
    if (result.aborted) return { ok: false, reason: "cancelled" };
    if (result.timedOut) return { ok: false, reason: "timeout" };
    return result.code === 0 ? { ok: true, workspace: destination } : { ok: false, reason: "git" };
  } catch {
    return { ok: false, reason: "git" };
  }
}
