/**
 * #911/#912: the one adaptor between the Claude relay entrypoints
 * (./native-hook-relay, ./native-review-hook-relay, ./native-mcp-relay) and
 * the bounded Windows attach-route reader
 * (./native-claude-attach-route-windows-reader).
 *
 * Scope. A relay reaches this module ONLY for a route pointer that arrived as
 * the closed Windows argv locator pair (`--claude-attach-route <exact seed>`)
 * on a Windows launch, after its own carrier check accepted it and found no
 * conflicting environment marker. The per-launch environment marker (every
 * platform) keeps the canonical store reader exactly as before, and an
 * unmarked invocation never consults a route at all. Nothing here enables a
 * host or launcher opt-in, generates a locator, writes, repairs, or dials: it
 * turns one exact seed path and one absolute deadline into a validated route
 * or nothing.
 *
 * What it adds to the reader, and nothing else:
 *
 * - Platform: the real `process.platform` must be `win32`. A relay's own
 *   platform option (a host-resolved value tests use to drive the Windows
 *   branch elsewhere) never selects this reader.
 * - Pointer: the seed path is rechecked with the existing carrier grammar
 *   (`resolveNativeClaudeAttachRouteCarrier`, under `win32`) and must come back
 *   `ready` with the identical byte string. The reader then applies its own
 *   exact-chain rule again; nothing is normalized or repaired.
 * - Environment: the reviewed helper allowlist (the version probe's system
 *   names `SystemRoot`, `SystemDrive`, `windir`, `TEMP`, `TMP`, every other
 *   libuv-required name pinned empty, then `USERPROFILE` set to this same-user
 *   process's own drive-absolute value). Only allowlisted NAMES are selected
 *   from this process's environment, by name, before any value is read, so a
 *   provider credential, a hook or review bootstrap, a route marker, or any
 *   other inherited value is never read into, copied to, or placed in the
 *   helper's environment or argv. (The relay itself is a hook child, so its
 *   own environment may legitimately carry a hook bootstrap marker; selecting
 *   by name keeps that value out of the helper rather than refusing the read.)
 * - Interpreter: the fixed System32 Windows PowerShell 5.1 path, DERIVED purely
 *   from the allowlisted `SystemRoot` — which must be a canonical, local,
 *   drive-rooted directory spelling (never UNC, a device namespace, a relative
 *   path, forward slashes, or a trimmed component) — and admitted only in the
 *   exact shape the custody renderer validates (`validatePowerShellPath`). No
 *   PATH, cwd, or `pwsh.exe` alternative, and no filesystem call at all: there
 *   is no existence probe that could block on a network root. A missing
 *   executable is the helper launch's own refusal, inside the reader's budget.
 * - Deadline: ONE absolute monotonic deadline (`performance.now()` clock) that
 *   the CALLER fixed before its lazy import of this module, so module loading
 *   counts against it. What remains of it is computed immediately before the
 *   reader is invoked (nothing starts once it is spent) and the absolute value
 *   itself is handed to the reader on the same clock, which caps its own
 *   deadline with it and refuses to spawn once the read has entered its
 *   cleanup window — even when helper preparation was delayed. A result
 *   observed at or after the deadline is refused.
 * - Cancellation: an optional signal. Aborted before the spawn, nothing starts;
 *   aborted during the read, the reader terminates the exact owned helper.
 *
 * Every refusal — wrong platform, a pointer the carrier refuses, an unusable
 * system root or environment, an exhausted or invalid deadline, cancellation,
 * or any reader refusal — is `undefined`, with no reason, path, or secret
 * attached. There is no fallback of any kind: not the canonical store reader,
 * not another path, not an inline credential.
 */
import { win32 } from "node:path";

import {
  NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS,
  readNativeClaudeAttachRouteWindowsBounded,
  type NativeClaudeAttachWindowsReadProbe,
} from "./native-claude-attach-route-windows-reader";
import { resolveNativeClaudeAttachRouteCarrier } from "./native-claude-attach-route-carrier";
import type { NativeClaudeAttachRoute } from "./native-claude-attach-routing-store";
import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import {
  WINDOWS_CLAUDE_VERSION_ENV_PASSTHROUGH,
  buildWindowsClaudeVersionEnvironment,
} from "./native-windows-claude-version-probe";
import { buildWindowsClaudeVersionRunnerHelperEnvironment } from "./native-windows-claude-version-runner";

/**
 * The bounded attempt one Windows argv-marked relay gives a cold route read,
 * in milliseconds. Measured on the reviewed native Windows fixture, a cold
 * relay-shaped read (fresh Node process, module load, one helper) took about
 * 1.25–1.28 s, so the canonical POSIX observer budget (250 ms) cannot carry
 * it; 2.2 s leaves roughly 0.9 s of margin over that measurement while still
 * leaving the observer hook room for stdin, connect, and acknowledgement inside
 * its unchanged five-second provider ceiling. The relays restate this value
 * (their one-shot dependency closure stays what it was); a focused test pins
 * them together.
 */
export const NATIVE_CLAUDE_ATTACH_WINDOWS_RELAY_READ_BUDGET_MS = 2_200;

/** One read request from a relay. */
export interface NativeClaudeAttachWindowsRelayReadRequest {
  /**
   * Absolute deadline on the `performance.now()` clock, fixed by the relay
   * BEFORE it lazily imports this module. No helper starts once it has passed,
   * and no result observed at or after it is returned.
   */
  readonly deadlineAtMs: number;
  /** Aborts the read: before the spawn nothing starts; during it the owned helper is terminated. */
  readonly signal?: AbortSignal;
}

/** Test-only seams; production callers pass none. Each one narrows, never widens. */
export interface NativeClaudeAttachWindowsRelayReadSeams {
  /** Platform branch (production: the real `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Source of the allowlisted names and `USERPROFILE` (production: `process.env`). */
  readonly environment?: NodeJS.ProcessEnv;
  /** The reader's own observe/stall/spawn seams; every reader check still runs. */
  readonly probe?: NativeClaudeAttachWindowsReadProbe;
  /** Monotonic clock in milliseconds (production: `performance.now`); also handed to the reader. */
  readonly now?: () => number;
}

/** One path component Win32 names exactly: no separator, reserved character, control, or trimmed end. */
const ROOT_COMPONENT = /^[^\\/:*?"<>|\u0000-\u001f]+$/u;

/**
 * The fixed System32 Windows PowerShell 5.1 path under one validated
 * `SystemRoot`, or `undefined`. Pure string work: no filesystem call. The root
 * must be `X:\component[\component…]`, already canonical, with every component
 * a plain name (no `.`/`..`, no trailing dot or space).
 */
export function nativeClaudeAttachWindowsRelayPowerShellPath(systemRoot: unknown): string | undefined {
  try {
    if (typeof systemRoot !== "string" || systemRoot.length < 4 || systemRoot.length > 200) return undefined;
    if (!/^[A-Za-z]:\\/u.test(systemRoot) || win32.normalize(systemRoot) !== systemRoot) return undefined;
    const components = systemRoot.slice(3).split("\\");
    if (components.some((component) => !ROOT_COMPONENT.test(component) || component === "." || component === ".."
      || /[. ]$/u.test(component))) return undefined;
    return validatePowerShellPath(`${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`);
  } catch {
    return undefined;
  }
}

/**
 * The helper's allowlisted spawn environment, or `undefined`. Names are
 * enumerated and matched against the allowlist BEFORE any value is read, so
 * nothing outside it is ever extracted. Never throws.
 */
export function nativeClaudeAttachWindowsRelayHelperEnvironment(
  source: NodeJS.ProcessEnv,
): Readonly<Record<string, string>> | undefined {
  try {
    if (source === null || typeof source !== "object") return undefined;
    const allowed = new Set(WINDOWS_CLAUDE_VERSION_ENV_PASSTHROUGH.map((name) => name.toUpperCase()));
    const selected: Record<string, string | undefined> = {};
    let userProfile: string | undefined;
    let userProfileSeen = false;
    for (const key of Object.keys(source)) {
      const upper = key.toUpperCase();
      if (upper === "USERPROFILE") {
        // Two case variants of the one profile name are ambiguous, not a choice.
        const value = source[key];
        if (userProfileSeen && value !== userProfile) return undefined;
        userProfileSeen = true;
        userProfile = value;
        continue;
      }
      if (allowed.has(upper)) selected[key] = source[key];
    }
    const allowlisted = buildWindowsClaudeVersionEnvironment(selected);
    if (allowlisted === null) return undefined;
    return buildWindowsClaudeVersionRunnerHelperEnvironment(allowlisted, userProfile);
  } catch {
    return undefined;
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Read the current route behind ONE exact Windows argv seed before the
 * request's absolute deadline, or `undefined`. Never throws, never writes,
 * never touches the filesystem from Node, never falls back.
 */
export async function readNativeClaudeAttachRouteForWindowsRelay(
  seedPath: string,
  request: NativeClaudeAttachWindowsRelayReadRequest,
  seams: NativeClaudeAttachWindowsRelayReadSeams = {},
): Promise<NativeClaudeAttachRoute | undefined> {
  const now = seams.now ?? (() => performance.now());
  try {
    if ((seams.platform ?? process.platform) !== "win32") return undefined;
    const deadlineAtMs = request?.deadlineAtMs;
    if (typeof deadlineAtMs !== "number" || !Number.isFinite(deadlineAtMs)) return undefined;
    const signal = request.signal;
    if (signal !== undefined && !(signal instanceof AbortSignal)) return undefined;
    if (signal?.aborted === true) return undefined;
    const carrier = resolveNativeClaudeAttachRouteCarrier({ platform: "win32", attachRouteSeedPath: seedPath });
    if (carrier.carrier !== "ready" || carrier.seedPath !== seedPath) return undefined;
    const helperEnvironment = nativeClaudeAttachWindowsRelayHelperEnvironment(seams.environment ?? process.env);
    if (helperEnvironment === undefined) return undefined;
    const powershellPath = nativeClaudeAttachWindowsRelayPowerShellPath(helperEnvironment.SystemRoot);
    if (powershellPath === undefined) return undefined;
    // What remains of the caller's one deadline, computed immediately before
    // the helper is invoked: nothing starts once it is spent.
    const remaining = Math.min(NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS, Math.floor(deadlineAtMs - now()));
    if (!Number.isSafeInteger(remaining) || remaining < 1) return undefined;
    const result = await readNativeClaudeAttachRouteWindowsBounded(
      seedPath,
      { deadlineMs: remaining, deadlineAtMs, powershellPath, helperEnvironment, ...(signal === undefined ? {} : { signal }) },
      { ...seams.probe, now: seams.probe?.now ?? now, platform: seams.platform ?? process.platform },
    );
    // A route observed at or after the caller's deadline, or after
    // cancellation, is never returned.
    // (Re-read through a call: the signal may have aborted during the await.)
    if (result.status !== "loaded" || isAborted(signal) || !(now() < deadlineAtMs)) return undefined;
    return result.route;
  } catch {
    return undefined;
  }
}
