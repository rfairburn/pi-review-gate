/**
 * #682/#911: the host-side Windows Claude helpers the ordinary managed launch
 * still uses, built from already-landed parts.
 *
 * Native Windows Claude has one callback and continuity path: the ordinary
 * ConPTY launch carrying the seed-bound protected attach route, whose
 * authenticated hook announces the daemon pipe that the direct Node sender
 * writes once. No PowerShell launch or callback supervisor exists.
 *
 * ## What this module provides
 *
 * - **Trusted PowerShell.** {@linkcode resolveWindowsClaudePowerShell} uses the
 *   existing fixed-system-path resolver (`resolveTrustedSystemPowerShell`:
 *   the inherited `SystemRoot`/`WINDIR`, never PATH or the cwd) and admits only
 *   the exact System32 Windows PowerShell 5.1 shape the version runner and the
 *   continuation transcript reader validate (`pwsh.exe` or any other answer is
 *   refused). It is a bounded same-user trust assumption, not a signature or
 *   owner proof.
 * - **The exact version runner.** {@linkcode createWindowsClaudeVersionRunnerForHost}
 *   builds the reviewed exact-image `--version` runner
 *   (./native-windows-claude-version-runner) over that path, for the native CLI
 *   launcher's Windows probe. No trusted PowerShell means no runner, and the probe
 *   then refuses `runner-unavailable` and starts nothing.
 * - **The helper environment.** {@linkcode buildWindowsClaudePowerShellHelperEnvironment}
 *   is the allowlisted environment of a host-side PowerShell helper (the
 *   continuation transcript reader): the version probe's system allowlist
 *   (`SystemRoot`, `SystemDrive`, `windir`, `TEMP`, `TMP`; every other
 *   libuv-required name pinned empty) with only `USERPROFILE` set to this
 *   same-user host process's own value (stock PowerShell 5.1 does not start
 *   with it blank). No provider, credential, hook, bootstrap, or route marker
 *   value reaches it; a host environment carrying the native hook bootstrap
 *   marker, or a missing or malformed value, yields no environment.
 * - **Target trust.** {@linkcode proveWindowsClaudeTargetTrust} is the caller's
 *   prior verification the version probe relies on (it re-proves no ownership
 *   or ACL itself): with the existing trusted DACL helper policy only, every
 *   ancestor of the exact canonical `claude.exe` (drive root first) must be a
 *   real directory no untrusted principal can rewrite or replace entries in,
 *   and the file itself one no untrusted principal can modify, replace, or
 *   re-permission — the Windows counterpart of the macOS trusted-path rule.
 *   It proves a same-user trust boundary, not publisher provenance: no code
 *   signature is checked (as on Linux and macOS). Anything unprovable refuses,
 *   and the launch then proceeds without callback.
 *
 * ## Trust boundary (accepted, stated)
 *
 * The approved same-user boundary only: the runner's suspended-image check does
 * not sandbox, or defend against, an attacker running as the same user.
 */
import { lstatSync, type BigIntStats } from "node:fs";

import type { PeerStatePermissionPolicy } from "./network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "./network/peer-state-permissions";
import { resolveTrustedSystemPowerShell } from "./network/peer-state-windows-permissions";
import { validatePowerShellPath } from "./native-windows-claude-powershell-path";
import {
  buildWindowsClaudeVersionEnvironment,
  windowsClaudeTargetAncestors,
  type WindowsExactImageVersionRunner,
} from "./native-windows-claude-version-probe";
import {
  buildWindowsClaudeVersionRunnerHelperEnvironment,
  createWindowsClaudeVersionRunner,
  type WindowsClaudeVersionRunnerSpawn,
} from "./native-windows-claude-version-runner";

/** The one host platform these helpers serve. */
export const WINDOWS_CLAUDE_CALLBACK_PLATFORM: NodeJS.Platform = "win32";

/** Resolver seam: an absolute candidate path, or `null`/`undefined` when none resolves. */
export type WindowsClaudePowerShellResolver = () => string | null | undefined;

/**
 * The trusted System32 Windows PowerShell 5.1 path, or `undefined`. Never
 * throws; any resolver failure or shape mismatch is `undefined`.
 */
export function resolveWindowsClaudePowerShell(
  resolve: WindowsClaudePowerShellResolver = resolveTrustedSystemPowerShell,
): string | undefined {
  try {
    const candidate = resolve();
    return typeof candidate === "string" ? validatePowerShellPath(candidate) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The reviewed exact-image version runner over the trusted PowerShell path, or
 * `undefined` when no trusted PowerShell resolves. Nothing is spawned until the
 * probe invokes `run`. Never throws.
 */
export function createWindowsClaudeVersionRunnerForHost(options: {
  readonly resolvePowerShell?: WindowsClaudePowerShellResolver;
  /** Test seam only; production uses the runner's own direct spawn. */
  readonly spawn?: WindowsClaudeVersionRunnerSpawn;
  /** Test seam only; production reads `process.env.USERPROFILE` per run. */
  readonly userProfile?: () => string | undefined;
} = {}): WindowsExactImageVersionRunner | undefined {
  const powershellPath = resolveWindowsClaudePowerShell(options.resolvePowerShell);
  if (powershellPath === undefined) return undefined;
  try {
    return createWindowsClaudeVersionRunner({
      powershellPath,
      ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
      ...(options.userProfile === undefined ? {} : { userProfile: options.userProfile }),
    });
  } catch {
    return undefined;
  }
}

/**
 * The allowlisted environment of a host-side Windows Claude PowerShell helper
 * (see the module header), or `undefined` when the host environment cannot
 * supply it. Never throws.
 */
export function buildWindowsClaudePowerShellHelperEnvironment(
  hostEnvironment: NodeJS.ProcessEnv,
  userProfile: unknown,
): Readonly<Record<string, string>> | undefined {
  try {
    const allowlisted = buildWindowsClaudeVersionEnvironment(hostEnvironment);
    return allowlisted === null ? undefined : buildWindowsClaudeVersionRunnerHelperEnvironment(allowlisted, userProfile);
  } catch {
    return undefined;
  }
}

/** No-follow `lstat` seam (tests only); production uses `node:fs` `lstatSync`. */
export type WindowsClaudeTrustLstat = (path: string) => BigIntStats;

function sameObject(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * #682: prove, with the EXISTING Windows permission policy only, that no
 * untrusted principal can replace the exact canonical Claude executable `file`
 * or any component of its path (see the module header). Top-down from the
 * drive root: each ancestor must be a real directory (never a link or
 * junction) that passes `assertReplacementProtectedAncestor` and is still the
 * same object afterwards; then the file must be a real regular file that
 * passes `assertProtectedExecutable` and is still the same object. A policy
 * lacking either proof proves nothing. Only an admitted drive-absolute direct
 * `.exe` path is considered. Never throws.
 */
export function proveWindowsClaudeTargetTrust(
  file: string,
  options: {
    readonly permissions?: PeerStatePermissionPolicy;
    readonly lstat?: WindowsClaudeTrustLstat;
  } = {},
): boolean {
  try {
    const ancestors = windowsClaudeTargetAncestors(file);
    if (ancestors === null) return false;
    const permissions = options.permissions ?? createPeerStatePermissionPolicy({ platform: "win32" });
    const observe = options.lstat ?? ((path: string): BigIntStats => lstatSync(path, { bigint: true }));
    const ancestorProof = permissions.assertReplacementProtectedAncestor;
    const fileProof = permissions.assertProtectedExecutable;
    if (typeof ancestorProof !== "function" || typeof fileProof !== "function") return false;
    for (const component of [...ancestors, file]) {
      const isFile = component === file;
      const before = observe(component);
      if (before.isSymbolicLink() || (isFile ? !before.isFile() : !before.isDirectory())) return false;
      if (isFile) fileProof.call(permissions, component);
      else ancestorProof.call(permissions, component);
      const after = observe(component);
      if (after.isSymbolicLink() || (isFile ? !after.isFile() : !after.isDirectory()) || !sameObject(before, after)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
