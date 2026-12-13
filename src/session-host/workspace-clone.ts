import { mkdirSync } from "node:fs";
import { delimiter, dirname, isAbsolute, resolve, win32 } from "node:path";
import { awaitProviderPreparation, PREPARATION_CANCELLED, runPromptProcess } from "../adapters/process";
import { isWindowsRootRelative, resolveApplicationCommand } from "../application-command";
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
    // Never let the startup directory supply Git before workspace trust is established.
    const windows = process.platform === "win32";
    const pathKey = windows
      ? Object.keys(env).sort().find(key => key.toUpperCase() === "PATH") ?? "Path"
      : "PATH";
    env[pathKey] = (env[pathKey] ?? "").split(delimiter)
      .map(entry => windows ? entry.replace(/^"([^"]*)"$/u, "$1") : entry)
      .filter(entry => isAbsolute(entry) && (!windows || !isWindowsRootRelative(win32.normalize(entry))))
      .join(delimiter);
    const cwd = process.cwd();
    const timeoutMs = 300_000;
    const deadline = performance.now() + timeoutMs;
    // Pass cwd so discovery preserves '..' following a symlink in PATH.
    const command = await awaitProviderPreparation(
      resolveApplicationCommand(windows ? "git.exe" : "git", { PATH: env[pathKey] }, process.platform, cwd),
      AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    );
    if (signal.aborted) return { ok: false, reason: "cancelled" };
    const remaining = Math.ceil(deadline - performance.now());
    if (command === PREPARATION_CANCELLED || remaining <= 0) return { ok: false, reason: "timeout" };
    if (!command) return { ok: false, reason: "git" };
    const result = await runPromptProcess({
      command,
      args: ["clone", ...(branch ? ["--branch", branch] : []), "--", url, destination],
      cwd: windows ? dirname(command) : cwd,
      env,
      signal,
      timeoutMs: remaining,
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
