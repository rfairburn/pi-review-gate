/**
 * One private SessionSpawn payload directory: its creation, exact identity, and
 * removal. The staged files inside it belong to ./payload, which checks the
 * same identity before it reads or discards anything.
 */

import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmdirSync } from "node:fs";
import { join } from "node:path";

import {
  encodeSessionHostPayloadDirectoryIdentity,
  type SessionHostPayloadDirectoryIdentity,
} from "./payload";

/** Per-registration private payload namespace beneath the endpoint's private parent. */
const PAYLOAD_DIR_PREFIX = "pl-";

export interface PayloadNamespace {
  readonly path: string;
  readonly identity: SessionHostPayloadDirectoryIdentity;
  /**
   * Removes only the directory created here, and only while it is empty and
   * unchanged. Never throws; a caller may retry once staged files are gone.
   */
  remove(): void;
}

/** Payload namespace cleanup uses the same exact identities as reads and startup handoff. */
function removeOwnEmptyPayloadDirectory(dir: string, identity: SessionHostPayloadDirectoryIdentity): void {
  try {
    const stats = lstatSync(dir, { bigint: true });
    if (stats.isDirectory() && !stats.isSymbolicLink()
      && stats.dev.toString() === identity.dev && stats.ino.toString() === identity.ino) {
      rmdirSync(dir);
    }
  } catch {
    // A changed, nonempty, unsafe, or missing namespace is never removed.
  }
}

/**
 * Creates one fresh private payload namespace beneath a canonical private
 * parent. POSIX re-asserts mode 0700; Windows uses the OS temp directory and
 * the existing default-ACL caveat (no custom ACL claim).
 */
export function createPayloadNamespaceIn(parent: string): PayloadNamespace {
  let created: string | undefined;
  let identity: SessionHostPayloadDirectoryIdentity | undefined;
  try {
    created = mkdtempSync(join(realpathSync(parent), PAYLOAD_DIR_PREFIX));
    const stats = lstatSync(created, { bigint: true });
    if (!stats.isDirectory()) throw new Error("payload namespace is not a directory");
    identity = encodeSessionHostPayloadDirectoryIdentity(stats);
    chmodSync(created, 0o700);
    const owned = { path: created, identity };
    return { ...owned, remove: () => removeOwnEmptyPayloadDirectory(owned.path, owned.identity) };
  } catch (error) {
    if (created !== undefined && identity !== undefined) removeOwnEmptyPayloadDirectory(created, identity);
    throw error;
  }
}
