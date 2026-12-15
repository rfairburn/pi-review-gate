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
 * - **Target trust.** {@linkcode proveWindowsClaudeTargetTrust} (and its
 *   awaited form {@linkcode proveWindowsClaudeTargetTrustAsync}, Refs #1055,
 *   which runs the identical checks with only the helper round trip awaited)
 *   is the caller's prior verification the version probe relies on (it
 *   re-proves no ownership or ACL itself): with the existing trusted DACL
 *   helper policy only, the exact
 *   canonical `claude.exe` must be a real regular file (never a link or
 *   junction) that no untrusted principal can modify, replace, or re-permission,
 *   and must still be that same object afterwards. Admission no longer walks the
 *   path or reads any ancestor's ACL: the security descriptors of
 *   operator-managed ancestor directories are never read and the principals
 *   holding rights on them are never classified or excepted, exactly as the
 *   documented Windows native artifact policy states
 *   (docs/security-model.md, "Windows native credential storage"). A sandbox or
 *   installer grant on a launch-artifact parent is therefore not by itself a
 *   reason to refuse. The accepted residual risk is stated there too: a
 *   principal that can replace or redirect an ancestor directory can redirect
 *   access to the executable. It proves a same-user trust boundary over the
 *   file itself, not publisher provenance: no code signature is checked (as on
 *   Linux and macOS). Anything unprovable refuses, and the launch then proceeds
 *   without callback.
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
 * #682/#921: prove, with the EXISTING Windows permission policy only, that no
 * untrusted principal can modify, replace, or re-permission the exact canonical
 * Claude executable `file` itself (see the module header). The file must be a
 * real regular file (never a link or junction) that passes
 * `assertProtectedExecutable` and is still the same object afterwards. A policy
 * lacking that proof proves nothing.
 *
 * #921 removed the operator-ancestor half of this proof: this function walks no
 * path component above the executable, stats none of them, and never consults
 * `assertReplacementProtectedAncestor`, so no ancestor descriptor is read and no
 * ancestor principal is classified. The only path handling left here is the
 * admitted-pathname shape gate (`windowsClaudeTargetAncestors` answers `null`
 * for anything but a normalized drive-absolute direct `.exe`), which is pure
 * pathname validation on `file` itself.
 *
 * Stated precisely, because the boundary is narrow: while the file's own proof
 * runs, the shared DACL helper records the IMMEDIATE parent's existence and
 * reparse-point attribute in the evidence it returns about the file, and that
 * descriptor is never read (the executable classifier does not use the field).
 * The separate version probe's ancestor identity chain (lstat device/index/
 * birthtime, ./native-windows-claude-version-probe) is unchanged and is not an
 * ACL check. Never throws.
 */
export function proveWindowsClaudeTargetTrust(
  file: string,
  options: {
    readonly permissions?: PeerStatePermissionPolicy;
    readonly lstat?: WindowsClaudeTrustLstat;
  } = {},
): boolean {
  try {
    // Pathname admission only: a normalized drive-absolute direct `.exe`. This
    // reads no directory and proves nothing about one.
    if (windowsClaudeTargetAncestors(file) === null) return false;
    const permissions = options.permissions ?? createPeerStatePermissionPolicy({ platform: "win32" });
    const observe = options.lstat ?? ((path: string): BigIntStats => lstatSync(path, { bigint: true }));
    const fileProof = permissions.assertProtectedExecutable;
    if (typeof fileProof !== "function") return false;
    const before = observe(file);
    if (before.isSymbolicLink() || !before.isFile()) return false;
    fileProof.call(permissions, file);
    const after = observe(file);
    if (after.isSymbolicLink() || !after.isFile() || !sameObject(before, after)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * #1055: the awaited form of {@linkcode proveWindowsClaudeTargetTrust} for
 * launch preparation that must keep the host event loop running while the
 * DACL helper works. It runs the SAME pathname admission, the same before and
 * after same-object observations, and the same fixed refusals as the sync
 * proof; only the helper round trip differs: `assertProtectedExecutableAsync`
 * is awaited when the policy offers it, and the sync member is called when it
 * does not. A policy with neither member proves nothing, exactly as the sync
 * proof's missing-member refusal. Never throws and the returned promise never
 * rejects: admission, shape, a refused or rejected proof, a changed object,
 * or a missing member all resolve to `false`, and no diagnostic ever leaves
 * this function.
 */
export async function proveWindowsClaudeTargetTrustAsync(
  file: string,
  options: {
    readonly permissions?: PeerStatePermissionPolicy;
    readonly lstat?: WindowsClaudeTrustLstat;
  } = {},
): Promise<boolean> {
  try {
    // Pathname admission only, exactly as the sync proof: a normalized
    // drive-absolute direct `.exe`. This reads no directory and proves
    // nothing about one.
    if (windowsClaudeTargetAncestors(file) === null) return false;
    const permissions = options.permissions ?? createPeerStatePermissionPolicy({ platform: "win32" });
    const observe = options.lstat ?? ((path: string): BigIntStats => lstatSync(path, { bigint: true }));
    const asyncFileProof = permissions.assertProtectedExecutableAsync;
    const syncFileProof = permissions.assertProtectedExecutable;
    if (typeof asyncFileProof !== "function" && typeof syncFileProof !== "function") return false;
    const before = observe(file);
    if (before.isSymbolicLink() || !before.isFile()) return false;
    if (typeof asyncFileProof === "function") await asyncFileProof.call(permissions, file);
    else (syncFileProof as (path: string) => void).call(permissions, file);
    const after = observe(file);
    if (after.isSymbolicLink() || !after.isFile() || !sameObject(before, after)) return false;
    return true;
  } catch {
    return false;
  }
}
