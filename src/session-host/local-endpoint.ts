/**
 * The local address a status broker listens on, from preparation to close.
 *
 * POSIX owns one fresh private directory (mkdtemp, mode 0700) holding one Unix
 * socket (mode 0600), beneath a canonical caller-supplied socket root or the OS
 * temp directory. Windows owns one freshly generated public-Node named pipe;
 * its default ACLs are used because the public Node API does not expose a
 * restrictive security descriptor or local-only option.
 *
 * An endpoint never adopts, closes, or removes an address, directory, or entry
 * it did not create. It hands over accepted sockets and keeps none: whoever
 * listens must destroy them before {@link LocalEndpoint.close}, which waits for
 * the server to finish.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import os from "node:os";
import { isAbsolute, join } from "node:path";

import { createPayloadNamespaceIn, type PayloadNamespace } from "./payload-namespace";

/**
 * One single-use endpoint. Its owner calls `listen` once and `close` once,
 * also after a failed `listen`.
 */
export interface LocalEndpoint {
  /** Unix socket path or Windows named pipe; fixed from preparation. */
  readonly address: string;
  /** Binds the address and delivers every accepted socket to `onConnection`. */
  listen(onConnection: (socket: Socket) => void): Promise<void>;
  /** Creates one payload namespace; removing it is the caller's job, before `close`. */
  createPayloadNamespace(): PayloadNamespace;
  /**
   * Starts closing synchronously. Returns undefined when there is nothing to
   * close, and throws at once when the socket path cannot be staged safely.
   */
  close(): Promise<void> | undefined;
}

/**
 * Conservative cap on a POSIX socket path in UTF-8 bytes. macOS
 * Unix-socket addressing (sun_path 104 bytes including the terminating NUL)
 * only fits ~100 real path characters even though Linux allows 107; the
 * protocol's 2048-character bootstrap bound is never treated as an actual
 * socket limit here, and over-long roots fail with a clear diagnostic instead.
 */
const MAX_SOCKET_PATH_BYTES = 103;

/** Private temp directory name prefix for the transport (kept short: macOS sun_path is tiny). */
const TRANSPORT_DIR_PREFIX = "prg-st-";

/** Own socket filename inside the private transport directory (short: macOS sun_path is tiny). */
const SOCKET_FILENAME = "s.sock";

/** Cryptorandom namespace for one public-Node Windows local named pipe. */
const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\prg-st-";

const WINDOWS_PIPE_LISTEN_TIMEOUT_MS = 5000;
const WINDOWS_PIPE_CLOSE_TIMEOUT_MS = 5000;

/** Test-only override allows root-bound fixtures to express the same local path relatively. */
let socketPathLimitForTests: number | undefined;
let platformForTests: NodeJS.Platform | undefined;
let createServerForTests: (() => Server) | undefined;
let windowsPipeListenTimeoutForTests: number | undefined;
let windowsPipeCloseTimeoutForTests: number | undefined;

/**
 * Narrow seams for endpoint policy tests and root-bound socket fixtures. The
 * platform and path limit are read at preparation, the server factory and
 * listen timeout at listen, and the close timeout at each close.
 */
export const __test = Object.freeze({
  setSocketPathLimitForTests(limit: number | undefined): void {
    socketPathLimitForTests = limit;
  },
  setPlatformForTests(platform: NodeJS.Platform | undefined): void {
    platformForTests = platform;
  },
  setCreateServerForTests(factory: (() => Server) | undefined): void {
    createServerForTests = factory;
  },
  setWindowsPipeTimeoutsForTests(listenMs: number | undefined, closeMs: number | undefined): void {
    windowsPipeListenTimeoutForTests = listenMs;
    windowsPipeCloseTimeoutForTests = closeMs;
  },
});

/** Creates an unbound server whose failures never escape into the native process. */
function createContainedServer(): Server {
  const server = createServerForTests?.() ?? createServer();
  // A persistent error handler keeps server/listen failures controlled:
  // status-metadata failures must never affect the native PTY processes.
  server.on("error", () => {
    // Controlled: surfaced through listen/promise paths only, never thrown
    // into the native process, and nothing about it is logged.
  });
  return server;
}

/**
 * Canonicalizes the optional socket root: it must be an absolute, existing,
 * real directory. No creation, no adoption, no fallback ambiguity.
 */
function canonicalSocketRoot(socketRoot: string): string {
  if (!isAbsolute(socketRoot)) {
    throw new Error(
      `pi-review-gate: the session-host status socket root must be an absolute path: ${socketRoot}`,
    );
  }
  let stats;
  try {
    stats = statSync(socketRoot);
  } catch (error) {
    throw new Error(
      `pi-review-gate: the session-host status socket root must already exist as a directory: ${socketRoot} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!stats.isDirectory()) {
    throw new Error(
      `pi-review-gate: the session-host status socket root must be a directory: ${socketRoot}`,
    );
  }
  return realpathSync(socketRoot);
}

interface OwnedPathIdentity {
  dev: number;
  ino: number;
}

interface QuarantinedSocketPath {
  path: string;
  directory: string;
  directoryIdentity: OwnedPathIdentity;
  identity: OwnedPathIdentity;
  ownedSocket: boolean;
  directoryEntry: boolean;
}

interface SocketPathTeardown {
  guardIdentity: OwnedPathIdentity | undefined;
  quarantined: QuarantinedSocketPath[];
}

/** Best-effort removal of the exact socket inode created by this endpoint. */
function removeOwnSocketFile(socketPath: string, identity: OwnedPathIdentity): void {
  try {
    const stats = lstatSync(socketPath);
    if (stats.isSocket() && stats.dev === identity.dev && stats.ino === identity.ino) {
      unlinkSync(socketPath);
    }
  } catch {
    // Already absent (or raced): the cleanup goal is already satisfied.
  }
}

/** Removes this endpoint's exact directory inode only when empty. */
function removeOwnEmptyDirectory(dir: string, identity: OwnedPathIdentity): void {
  try {
    const stats = lstatSync(dir);
    if (stats.isDirectory() && stats.dev === identity.dev && stats.ino === identity.ino) {
      rmdirSync(dir);
    }
  } catch {
    // ENOTEMPTY, a replacement, or an already absent directory stays untouched.
  }
}

/** One Unix socket inside its own private transport directory. */
class PosixSocketEndpoint implements LocalEndpoint {
  readonly address: string;

  #transportDir: string;
  #transportIdentity: OwnedPathIdentity;
  #socketIdentity: OwnedPathIdentity | undefined;
  #server: Server | undefined;

  constructor(socketRoot: string) {
    const root = canonicalSocketRoot(socketRoot);
    // mkdtempSync creates a unique directory with mode 0700; re-assert the
    // private mode explicitly so the transport can never depend on a umask.
    const transportDir = mkdtempSync(join(root, TRANSPORT_DIR_PREFIX));
    const transportStats = lstatSync(transportDir);
    const transportIdentity: OwnedPathIdentity = {
      dev: transportStats.dev,
      ino: transportStats.ino,
    };
    chmodSync(transportDir, 0o700);
    const socketPath = join(transportDir, SOCKET_FILENAME);
    // macOS Unix-socket path length (~100 bytes of usable sun_path) is the
    // real limit, not the protocol's 2048-byte validation bound; fail clearly.
    if (Buffer.byteLength(socketPath, "utf8") > (socketPathLimitForTests ?? MAX_SOCKET_PATH_BYTES)) {
      removeOwnEmptyDirectory(transportDir, transportIdentity);
      throw new Error(
        `pi-review-gate: the session-host status socket path exceeds the ${MAX_SOCKET_PATH_BYTES}-byte OS Unix-socket limit; pass a shorter socketRoot`,
      );
    }
    let preexisting = false;
    try {
      lstatSync(socketPath);
      preexisting = true;
    } catch {
      // Expected: nothing exists yet in our fresh private directory.
    }
    if (preexisting) {
      // An anomaly in a dir we just created: never adopt or unlink it.
      removeOwnEmptyDirectory(transportDir, transportIdentity);
      throw new Error(
        `pi-review-gate: unexpected pre-existing entry at the session-host status socket path; refusing to adopt it`,
      );
    }
    this.address = socketPath;
    this.#transportDir = transportDir;
    this.#transportIdentity = transportIdentity;
  }

  /** Resolves after private socket permissions are verified. */
  async listen(onConnection: (socket: Socket) => void): Promise<void> {
    const server = createContainedServer();
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      const onceError = (error: NodeJS.ErrnoException) => {
        reject(new Error(`pi-review-gate: the session-host status broker could not listen (code ${error.code ?? "unknown"})`));
      };
      server.once("error", onceError);
      server.listen(this.address, () => {
        server.off("error", onceError);
        try {
          // The fresh private directory must contain only our socket; a
          // pre-existing entry at this path is an anomaly and is never adopted
          // or unlinked.
          const stats = lstatSync(this.address);
          if (!stats.isSocket()) {
            throw new Error(
              "pi-review-gate: the session-host status broker did not create its own stream socket",
            );
          }
          this.#socketIdentity = { dev: stats.dev, ino: stats.ino };
          chmodSync(this.address, 0o600);
          resolve();
        } catch (error) {
          reject(
            error instanceof Error
              ? error
              : new Error("pi-review-gate: the session-host status broker socket could not be prepared"),
          );
        }
      });
    });
    server.on("connection", onConnection);
  }

  createPayloadNamespace(): PayloadNamespace {
    return createPayloadNamespaceIn(this.#transportDir);
  }

  close(): Promise<void> {
    // Node/libuv unlinks the pathname used by server.listen() when close
    // finishes. Move any current occupant aside and install a directory guard
    // at that pathname first, so close cannot unlink an unknown replacement.
    const pathTeardown = this.#stageSocketPathTeardown();
    const server = this.#server;
    return new Promise<void>((resolve) => {
      if (server) {
        try {
          server.close((error) => {
            // The error (if any) is a cleanup-only condition.
            void error;
            resolve();
          });
        } catch {
          // No runtime close is in flight, so the guarded pathname is safe to restore.
          resolve();
        }
      } else {
        resolve();
      }
    }).then(() => {
      this.#finishSocketPathTeardown(pathTeardown);
      removeOwnEmptyDirectory(this.#transportDir, this.#transportIdentity);
    });
  }

  /**
   * Stages the listen pathname so Node's automatic close-time unlink cannot
   * target an entry that replaced our socket. The unknown occupant is moved
   * only within our private directory and restored after server.close().
   */
  #stageSocketPathTeardown(): SocketPathTeardown {
    const quarantined: QuarantinedSocketPath[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let occupant: ReturnType<typeof lstatSync> | undefined;
      try {
        occupant = lstatSync(this.address);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (occupant?.isDirectory()) {
        // Node's close-time unlink cannot remove a directory, so preserve an
        // unknown directory exactly where it is instead of quarantining it.
        return { guardIdentity: undefined, quarantined };
      }
      const occupied = occupant !== undefined;

      if (occupied) {
        const quarantineDir = mkdtempSync(join(this.#transportDir, ".dispose-"));
        const quarantineDirStats = lstatSync(quarantineDir);
        const quarantineDirIdentity = {
          dev: quarantineDirStats.dev,
          ino: quarantineDirStats.ino,
        };
        const quarantinePath = join(quarantineDir, "entry");
        try {
          renameSync(this.address, quarantinePath);
        } catch (error) {
          removeOwnEmptyDirectory(quarantineDir, quarantineDirIdentity);
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        const stats = lstatSync(quarantinePath);
        quarantined.push({
          path: quarantinePath,
          directory: quarantineDir,
          directoryIdentity: quarantineDirIdentity,
          identity: { dev: stats.dev, ino: stats.ino },
          ownedSocket: stats.isSocket()
            && this.#socketIdentity !== undefined
            && stats.dev === this.#socketIdentity.dev
            && stats.ino === this.#socketIdentity.ino,
          directoryEntry: stats.isDirectory(),
        });
      }

      try {
        mkdirSync(this.address, 0o700);
        const guard = lstatSync(this.address);
        return {
          guardIdentity: { dev: guard.dev, ino: guard.ino },
          quarantined,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        this.#restoreQuarantinedPaths(quarantined, false);
        throw error;
      }
    }
    this.#restoreQuarantinedPaths(quarantined, false);
    throw new Error("pi-review-gate: could not safely stage the session-host socket path for cleanup");
  }

  /** Restores unknown occupants; the endpoint's own old socket is removed after close. */
  #finishSocketPathTeardown(teardown: SocketPathTeardown): void {
    if (teardown.guardIdentity) {
      removeOwnEmptyDirectory(this.address, teardown.guardIdentity);
    }
    this.#restoreQuarantinedPaths(teardown.quarantined, true);
  }

  #restoreQuarantinedPaths(quarantined: QuarantinedSocketPath[], removeOwnedSocket: boolean): void {
    for (const entry of quarantined) {
      if (removeOwnedSocket && entry.ownedSocket) {
        removeOwnSocketFile(entry.path, entry.identity);
      }
    }
    for (const entry of quarantined) {
      if (removeOwnedSocket && entry.ownedSocket) continue;
      // Portable directory rename has no no-replace operation. If a directory
      // was observed only after the quarantine rename raced, leave it there.
      if (entry.directoryEntry) continue;
      try {
        // link is atomic and fails if the destination already exists; unlike
        // rename it can never replace a concurrent unknown entry.
        linkSync(entry.path, this.address);
        const source = lstatSync(entry.path);
        const destination = lstatSync(this.address);
        if (source.dev === entry.identity.dev
          && source.ino === entry.identity.ino
          && destination.dev === entry.identity.dev
          && destination.ino === entry.identity.ino) {
          unlinkSync(entry.path);
        }
      } catch {
        // Preserve the entry in quarantine if linking is unsupported or raced.
      }
    }
    for (const entry of quarantined) {
      removeOwnEmptyDirectory(entry.directory, entry.directoryIdentity);
    }
  }
}

/** One Windows named pipe; it has no filesystem entry to prepare or remove. */
class WindowsPipeEndpoint implements LocalEndpoint {
  readonly address = `${WINDOWS_PIPE_PREFIX}${randomBytes(16).toString("hex")}`;

  /**
   * Set only once listen succeeded in time. A failed listen never owns the
   * named pipe; in particular, a collision must not close a foreign server.
   */
  #boundServer: Server | undefined;
  #handleClosed = false;
  #lateCloseStarted = false;

  async listen(onConnection: (socket: Socket) => void): Promise<void> {
    const server = createContainedServer();
    server.on("close", () => {
      this.#handleClosed = true;
    });
    // Install the owner before listening so a late success after the bounded
    // listen deadline can be closed without admitting untracked clients.
    server.on("connection", onConnection);
    await this.#bind(server);
  }

  createPayloadNamespace(): PayloadNamespace {
    return createPayloadNamespaceIn(os.tmpdir());
  }

  close(): Promise<void> | undefined {
    const server = this.#boundServer;
    if (!server || this.#handleClosed) return undefined;
    const timeoutMs = windowsPipeCloseTimeoutForTests ?? WINDOWS_PIPE_CLOSE_TIMEOUT_MS;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(
          `pi-review-gate: the session-host named-pipe listen handle close timed out after ${timeoutMs}ms`,
        ));
      }, timeoutMs);
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!error || this.#handleClosed) {
          if (!error) this.#handleClosed = true;
          resolve();
          return;
        }
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
        reject(new Error(
          `pi-review-gate: the session-host named-pipe listen handle could not be closed (code ${code ?? "unknown"})`,
        ));
      };
      try {
        server.close((error) => finish(error));
      } catch (error) {
        finish(error);
      }
    });
  }

  /** Bounded Windows listen; a late success is closed through this server handle only. */
  async #bind(server: Server): Promise<void> {
    const timeoutMs = windowsPipeListenTimeoutForTests ?? WINDOWS_PIPE_LISTEN_TIMEOUT_MS;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout;
      const settleError = (error: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        server.off("error", onceError);
        reject(new Error(
          `pi-review-gate: the session-host named-pipe broker could not listen (code ${error.code ?? "unknown"})`,
        ));
      };
      const onceError = (error: NodeJS.ErrnoException) => settleError(error);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        server.off("error", onceError);
        if (server.listening) this.#closeLateHandle(server);
        reject(new Error(
          `pi-review-gate: the session-host named-pipe broker listen timed out after ${timeoutMs}ms`,
        ));
      }, timeoutMs);
      server.once("error", onceError);
      try {
        server.listen(this.address, () => {
          server.off("error", onceError);
          if (settled) {
            if (!this.#boundServer) this.#closeLateHandle(server);
            return;
          }
          settled = true;
          clearTimeout(timer);
          this.#boundServer = server;
          resolve();
        });
      } catch (error) {
        settleError(error instanceof Error ? error as NodeJS.ErrnoException : new Error("listen failed"));
      }
    });
  }

  /** Best-effort bounded close for a listen callback that arrived after its caller timed out. */
  #closeLateHandle(server: Server): void {
    if (this.#lateCloseStarted || this.#handleClosed) return;
    this.#lateCloseStarted = true;
    const timeoutMs = windowsPipeCloseTimeoutForTests ?? WINDOWS_PIPE_CLOSE_TIMEOUT_MS;
    let settled = false;
    const timer = setTimeout(() => { settled = true; }, timeoutMs);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!error) this.#handleClosed = true;
    };
    try {
      server.close(finish);
    } catch (error) {
      finish(error instanceof Error ? error : new Error("close failed"));
    }
  }
}

/**
 * Prepares one fresh endpoint for this platform without listening yet. Windows
 * ignores `socketRoot`; POSIX defaults it to the OS temp directory. A POSIX
 * preparation that is refused removes the directory it created.
 */
export function prepareLocalEndpoint(socketRoot?: string): LocalEndpoint {
  const platform = platformForTests ?? process.platform;
  return platform === "win32"
    ? new WindowsPipeEndpoint()
    : new PosixSocketEndpoint(socketRoot ?? os.tmpdir());
}
