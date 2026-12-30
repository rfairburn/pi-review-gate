/**
 * Git blob object identity shared by checkpoint records and wave landing.
 * Leaf module: no internal imports.
 */

import { createHash } from "node:crypto";

/** Exact Git blob object id for raw bytes under the repository's format. */
export function blobObjectId(format: "sha1" | "sha256", bytes: Buffer): string {
  const hash = createHash(format);
  hash.update(`blob ${bytes.length}`);
  hash.update("\0");
  hash.update(bytes);
  return hash.digest("hex");
}
