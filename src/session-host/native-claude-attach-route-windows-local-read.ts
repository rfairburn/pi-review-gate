import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { win32 } from "node:path";
import { resolveNativeClaudeAttachRouteCarrier } from "./native-claude-attach-route-carrier";
import {
  MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES,
  MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES,
  nativeClaudeAttachRouteFromVerifiedWindowsBytes,
  nativeClaudeAttachRoutePath,
  nativeClaudeAttachSeedPath,
  type NativeClaudeAttachRoute,
} from "./native-claude-attach-routing-store";

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && b.nlink === 1n;
}

async function readLocal(path: string, limit: number, current: () => boolean) {
  if (!current() || await realpath(path) !== path || !current()) return undefined;
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(limit) || !current()) return undefined;
  const file = await open(path, "r");
  try {
    if (!sameFile(before, await file.stat({ bigint: true })) || !current()) return undefined;
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset);
      if (read.bytesRead === 0 || !current()) return undefined;
      offset += read.bytesRead;
    }
    return sameFile(before, await file.stat({ bigint: true })) ? { before, bytes } : undefined;
  } finally {
    await file.close();
  }
}

/**
 * The ordinary Windows relay reads its exact protected, seed-bound route without
 * starting PowerShell inside Claude's hook deadline. The writer's private ACLs
 * protect the store; this reader checks the path, size, identity and document
 * binding but does not independently attest the ACL or hold parent directories.
 * A missing, changed, invalid, or late pair never uses inline credentials.
 */
export async function readLocalWindowsClaudeAttachRoute(
  seedPath: string, deadlineAtMs: number, signal?: AbortSignal,
): Promise<NativeClaudeAttachRoute | undefined> {
  const current = (): boolean => signal?.aborted !== true && performance.now() < deadlineAtMs;
  if (process.platform !== "win32" || !Number.isFinite(deadlineAtMs) || !current()) return undefined;
  try {
    const carrier = resolveNativeClaudeAttachRouteCarrier({ platform: "win32", attachRouteSeedPath: seedPath });
    if (carrier.carrier !== "ready" || carrier.seedPath !== seedPath) return undefined;
    const launchId = /^([a-f0-9]{32})\.seed\.json$/u.exec(win32.basename(seedPath))?.[1];
    if (launchId === undefined) return undefined;
    const root = win32.dirname(win32.dirname(seedPath));
    const path = nativeClaudeAttachRoutePath(root, launchId);
    if (path === undefined || nativeClaudeAttachSeedPath(root, launchId) !== seedPath) return undefined;
    const seed = await readLocal(seedPath, MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES, current);
    if (seed === undefined) return undefined;
    const route = await readLocal(path, MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES, current);
    if (route === undefined || !current()) return undefined;
    if (!sameFile(seed.before, await lstat(seedPath, { bigint: true }))
      || !sameFile(route.before, await lstat(path, { bigint: true })) || !current()) return undefined;
    return nativeClaudeAttachRouteFromVerifiedWindowsBytes(launchId, seed.bytes, route.bytes);
  } catch {
    return undefined;
  }
}
