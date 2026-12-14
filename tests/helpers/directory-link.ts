// Issue #833: shared fixture primitive for the workspace-alias cases that must
// plant a genuine DIRECTORY link (an ancestor or workspace alias, never a leaf
// file link), in an async and a synchronous twin for the sync cases. On
// win32 the default directory-symlink creation reproducibly fails EPERM
// under the unprivileged runner account, so those cases could not
// run natively; a junction is the real unprivileged reparse-point form there.
// A junction carries the exact lstat symlink identity the products observe and
// realpath resolves it to its exact target, so every case keeps its original
// POSIX directory-symlink semantics on macOS and Linux and proves the same
// behavior natively on Windows. Every planted or retargeted link is verified
// through lstat and exact realpath before the case proceeds, so a swallowed
// setup failure can never masquerade as a passing refusal.
import assert from "node:assert/strict";
import { lstatSync, realpathSync, symlinkSync } from "node:fs";
import { lstat, realpath, symlink } from "node:fs/promises";

/** The `node:fs` symlink type that plants a genuine directory link here: a
 * real junction on win32, the ordinary directory symlink elsewhere. */
function directoryLinkType(): "junction" | "dir" {
  return process.platform === "win32" ? "junction" : "dir";
}

async function verifyDirectoryLink(target: string, link: string): Promise<void> {
  assert.ok((await lstat(link)).isSymbolicLink(), `the planted directory link is installed: ${link}`);
  assert.equal(await realpath(link), await realpath(target),
    `the directory link resolves to its exact target: ${link}`);
}

function verifyDirectoryLinkSync(target: string, link: string): void {
  assert.ok(lstatSync(link).isSymbolicLink(), `the planted directory link is installed: ${link}`);
  assert.equal(realpathSync(link), realpathSync(target),
    `the directory link resolves to its exact target: ${link}`);
}

/** Plant a genuine directory link at `link` pointing at the absolute real
 * directory `target`, verified through lstat and exact realpath. Retargeting
 * stays the caller's own removal — each case keeps its fail-closed removal of
 * the old link entry, which must not silently disappear — followed by this
 * verified plant of the new target. */
export async function plantDirectoryLink(target: string, link: string): Promise<void> {
  await symlink(target, link, directoryLinkType());
  await verifyDirectoryLink(target, link);
}

/** Synchronous twin of plantDirectoryLink for the sync cases: it plants the
 * same genuine directory link at the new `link` pathname (exclusive — the
 * creation fails on any existing entry) and verifies it through lstat and
 * exact realpath before the caller proceeds. */
export function plantDirectoryLinkSync(target: string, link: string): void {
  symlinkSync(target, link, directoryLinkType());
  verifyDirectoryLinkSync(target, link);
}
