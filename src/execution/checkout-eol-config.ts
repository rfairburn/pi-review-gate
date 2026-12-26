import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { settleReadOnlyChild } from "../capture";
import { isCleanupUnconfirmed } from "../checkpoint/errors";
import { GIT_NO_LOCKS_ENV, isAbortError } from "./wave-validation";

const execFileAsync = promisify(execFile);

/** The effective line-ending configuration of one Git checkout. */
export interface CheckoutEolConfig {
  /** `true`, `false`, or `input` (as interpreted by Git). */
  readonly autocrlf: string;
  /** `core.eol` as Git reports it, or `native` by default. */
  readonly eol: string;
}

/** Read the two effective EOL settings before using Git in owned scratch. */
export async function readCheckoutEolConfig(
  sourceRoot: string,
  signal?: AbortSignal,
): Promise<Readonly<CheckoutEolConfig>> {
  throwIfAborted(signal);
  const probe = (args: string[], maxBuffer = 64 * 1024) => settleReadOnlyChild(execFileAsync("git", ["config", ...args], {
    cwd: sourceRoot, env: configProbeEnv(), signal, timeout: 30_000, maxBuffer,
  }));
  let stdout = "";
  try {
    ({ stdout } = await probe(["--get-regexp", "--null", "^core\\.(autocrlf|eol)$"]));
  } catch (error) {
    if (signal?.aborted || isAbortError(error) || isCleanupUnconfirmed(error)) throw error;
    // Exit 1 with no output means neither key was set.
    const result = error as { code?: unknown; stdout?: string } | undefined;
    if (result?.code !== 1 || result.stdout) throw eolConfigProbeError(sourceRoot, error);
  }

  // Git lists entries by precedence. A bare key has no LF and differs from
  // an explicit empty value (`key\n`).
  let autocrlf = "false";
  let eol = "native";
  for (const record of stdout.split("\0")) {
    const boundary = record.indexOf("\n");
    const key = (boundary < 0 ? record : record.slice(0, boundary)).toLowerCase();
    const value = boundary < 0 ? null : record.slice(boundary + 1);
    if (key === "core.autocrlf") autocrlf = value ?? "true";
    if (key === "core.eol") eol = value ?? "native";
  }

  const folded = autocrlf.toLowerCase();
  if (folded === "true" || folded === "false" || folded === "input") return Object.freeze({ autocrlf: folded, eol });
  // Git's typed read handles boolean synonyms and rejects invalid values.
  try {
    const { stdout } = await probe(["--type=bool", "--get", "core.autocrlf"], 1024);
    const parsed = stdout.trim().toLowerCase();
    if (parsed === "true" || parsed === "false") return Object.freeze({ autocrlf: parsed, eol });
  } catch (error) {
    if (signal?.aborted || isAbortError(error) || isCleanupUnconfirmed(error)) throw error;
  }
  throw eolConfigProbeError(sourceRoot, `core.autocrlf has the value "${autocrlf}", which Git does not accept`);
}

/** `GIT_CONFIG` redirects this command but not add/checkout. Preserve other layers. */
function configProbeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_NO_LOCKS_ENV };
  const redirects = (key: string): boolean =>
    process.platform === "win32" ? key.toUpperCase() === "GIT_CONFIG" : key === "GIT_CONFIG";
  for (const key of Object.keys(env)) {
    if (redirects(key)) delete env[key];
  }
  return env;
}

function eolConfigProbeError(sourceRoot: string, cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `Unable to determine the effective line-ending configuration of "${sourceRoot}" (${reason}). `
    + `Refusing to guess the checkout's Git end-of-line behavior.`,
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error("Operation cancelled.");
  error.name = "AbortError";
  throw error;
}
