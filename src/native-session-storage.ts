import { lstatSync, mkdirSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { basename, dirname, join, normalize, parse, resolve, sep } from "node:path";
import { syncDirectoryBestEffort } from "./file-publication";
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

function directoryIdentity(path: string): BigIntStats {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || info.ino <= 0n) throw storageError();
  return info;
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

  // The public live manager must agree on directory, workspace, and session
  // identity. An explicit session file outside the manager's storage, or a
  // missing previously named/restored transcript, cannot authorize creation.
  // Pi's public SessionManager#getSessionDir/getHeader supply these facts;
  // newSession derives the basename from that exact header (Pi v1.8.0,
  // packages/coding-agent/src/core/session-manager.ts). The installed-Pi
  // tool-denial sandbox regressions exercise this gate before any message.
  const manager = fact(context, "sessionManager");
  const sessionDir = readLive(manager, "getSessionDir");
  const header = readLive(manager, "getHeader");
  const timestamp = fact(header, "timestamp");
  if (normalize(identity.sessionFile) !== identity.sessionFile || /[\x00-\x1f\x7f]/u.test(identity.sessionFile)
    || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/iu.test(identity.sessionId)
    || typeof sessionDir !== "string" || sessionDir.length === 0 || resolve(sessionDir) !== parent
    || readLive(manager, "getSessionFile") !== identity.sessionFile
    || readLive(manager, "getSessionId") !== identity.sessionId || readLive(manager, "getCwd") !== identity.cwd
    || fact(header, "type") !== "session" || fact(header, "id") !== identity.sessionId || fact(header, "cwd") !== identity.cwd
    || typeof timestamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(timestamp)
    || basename(identity.sessionFile) !== `${timestamp.replace(/[:.]/g, "-")}_${identity.sessionId}.jsonl`) {
    throw storageError();
  }

  const root = parse(parent).root;
  const chain: Array<{ path: string; identity: BigIntStats }> = [{ path: root, identity: directoryIdentity(root) }];
  const unchanged = () => {
    for (const { path, identity } of chain) {
      const current = directoryIdentity(path);
      if (current.dev !== identity.dev || current.ino !== identity.ino) throw storageError();
    }
  };
  let dir = root;
  let systemAlias: { path: string; target: string } | undefined;
  const createdParents: string[] = [];
  for (const component of parent.slice(root.length).split(sep).filter(Boolean)) {
    const next = join(dir, component);
    // These macOS aliases are part of the system directory layout. No other
    // symlink can redirect creation, including a custom storage component.
    if (process.platform === "darwin" && dir === root && (next === "/var" || next === "/tmp")) {
      const target = `/private${next}`;
      if (realpathSync(next) === target) {
        chain.push({ path: "/private", identity: directoryIdentity("/private") });
        chain.push({ path: target, identity: directoryIdentity(target) });
        systemAlias = { path: next, target };
        dir = target;
        continue;
      }
    }
    let info: BigIntStats;
    try {
      info = directoryIdentity(next);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      unchanged();
      try {
        mkdirSync(next, { mode: 0o700 });
        createdParents.push(dir);
      } catch (mkdirError) {
        if (!hasCode(mkdirError, "EEXIST")) throw mkdirError;
      }
      info = directoryIdentity(next);
    }
    chain.push({ path: next, identity: info });
    dir = next;
  }
  unchanged();
  for (const createdParent of createdParents.reverse()) {
    unchanged();
    await syncDirectoryBestEffort(createdParent);
  }
  unchanged();
  if (systemAlias && realpathSync(systemAlias.path) !== systemAlias.target) throw storageError();
}
