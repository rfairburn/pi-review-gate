import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { basename, dirname, join, normalize, resolve } from "node:path";
import type { SessionPersistenceIdentity } from "./session-state";

function fact(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

function readLive(owner: unknown, name: string): unknown {
  const method = fact(owner, name);
  return typeof method === "function" ? method.call(owner) : undefined;
}

function hasCode(error: unknown, code: string): boolean {
  return fact(error, "code") === code;
}

function storageError(): Error {
  return new Error("the missing Pi session directory could not be prepared safely");
}

/**
 * Pi 1.8 leaves session storage uncreated until its first message. Review Gate
 * needs its sibling sidecar earlier (including for a first-action /subtask-add).
 * Prepare only Pi's own live directory for a newly named conversation. For a
 * restored conversation or an already-existing directory, the old sidecar
 * behavior applies unchanged; the generic writer still never creates parents.
 */
export async function prepareNativeSessionStorage(context: unknown, identity: SessionPersistenceIdentity): Promise<void> {
  // Pi can preserve the relative spelling of a custom sessionDir. Resolve it
  // exactly as the sidecar writer (and Pi) open it, from the process cwd.
  const parent = dirname(resolve(identity.sessionFile));
  try {
    if (statSync(parent).isDirectory()) return;
    throw storageError();
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }

  // The native runner exposes its actual SessionManager on the live context.
  // In the published Pi v1.8.0 SessionManager, `flushed` is false for a new
  // conversation and true on loading a transcript, even a header-only file.
  // `isPersisted()` describes the storage mode, not whether the file was
  // written. Require the observed native field to be explicitly false; an
  // unsupported/ambiguous manager or a loaded session may not create storage.
  // The public manager must also agree on directory, workspace and identity.
  // Pi's public SessionManager#getSessionDir/getHeader supply these facts;
  // newSession derives the basename from that exact header (Pi v1.8.0,
  // packages/coding-agent/src/core/session-manager.ts). The installed-Pi
  // tool-denial sandbox regressions exercise this gate before any message.
  const manager = fact(context, "sessionManager");
  const sessionDir = readLive(manager, "getSessionDir");
  const header = readLive(manager, "getHeader");
  const timestamp = fact(header, "timestamp");
  if (typeof manager !== "object" || manager === null
    || Object.getOwnPropertyDescriptor(manager, "flushed")?.value !== false
    || normalize(identity.sessionFile) !== identity.sessionFile || /[\x00-\x1f\x7f]/u.test(identity.sessionFile)
    || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/iu.test(identity.sessionId)
    || typeof sessionDir !== "string" || sessionDir.length === 0 || resolve(sessionDir) !== parent
    || readLive(manager, "getSessionFile") !== identity.sessionFile
    || readLive(manager, "getSessionId") !== identity.sessionId || readLive(manager, "getCwd") !== identity.cwd
    || fact(header, "type") !== "session" || fact(header, "id") !== identity.sessionId || fact(header, "cwd") !== identity.cwd
    || typeof timestamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(timestamp)
    || basename(identity.sessionFile) !== `${timestamp.replace(/[:.]/g, "-")}_${identity.sessionId}.jsonl`) {
    throw storageError();
  }

  const scripts = join(__dirname, "..", "..", "scripts");
  if (process.platform === "win32") {
    const { prepareWindowsNativeSessionDirectory } = require(join(scripts, "native-session-storage-windows.cjs")) as {
      prepareWindowsNativeSessionDirectory(target: string): void;
    };
    prepareWindowsNativeSessionDirectory(parent);
  } else if (process.platform === "linux" || process.platform === "darwin") {
    // The child may change its own cwd; the live extension must never do so.
    // No ambient Node preload or custom executable participates in custody.
    const result = spawnSync(process.execPath, [join(scripts, "native-session-storage-posix.cjs")], {
      cwd: "/", env: { NODE_DISABLE_COMPILE_CACHE: "1" }, input: JSON.stringify(parent),
      stdio: ["pipe", "ignore", "ignore"], timeout: 10_000,
    });
    if (result.error || result.signal || result.status !== 0) throw storageError();
  } else throw storageError();
}
