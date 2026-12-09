/**
 * #912: the ordinary Windows Claude Code background-job read.
 *
 * The Windows counterpart of `resolveNativeClaudeDaemonAttach`
 * (./native-claude-daemon-attach) for an ordinary Windows launch: one fixed
 * `agents --json --all` command for the caller's already resolved native
 * Claude `.exe`, the shared row contract (./native-claude-agents-inventory-rows),
 * and the exact UUID/workspace/short-id binding. The launcher
 * (./native-cli-launch) is its one product caller, through
 * {@linkcode readWindowsClaudeAgentJob}; it uses a live answer only for the one
 * exact session it already owns (the original slot), and anything else —
 * ambiguity, a failed or unrecognized read, missing process evidence — is
 * unknown and refused, never a Resume.
 *
 * Live Windows facts this encodes (observed on the exact Windows native
 * 2.1.336 build, and claimed for no other build): `claude agents --json --all`
 * returns a row for the background job with the exact canonical Windows `cwd`,
 * the session UUID, an eight-hex short id (the advertised `claude attach`
 * argument), and a positive `pid` with `kind: "background"`,
 * `status: "idle"`, `state: "done"` while that process is alive. The default
 * configuration file is `%USERPROFILE%\.claude.json` unless
 * `CLAUDE_CONFIG_DIR` is set to a nonempty value. A background creation is
 * briefly reported with `state: "working"` and NO `pid` and NO `status`,
 * before the `pid` and `status` appear; after an explicit stop the row is
 * `state: "done"` with no `pid` and no `status`.
 *
 * - **Fixed invocation.** Exactly one frozen argv
 *   ({@linkcode WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS}) runs, directly with no
 *   shell, in the caller's workspace, bounded by
 *   {@linkcode WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS} and
 *   {@linkcode WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES}. A request
 *   carries no argv, command string, or shell.
 * - **Same profile, no secrets.** The child environment is the reviewed probe
 *   allowlist plus exactly the one name the selected configuration depends on
 *   (`CLAUDE_CONFIG_DIR` or `USERPROFILE`), chosen from validated environment
 *   names only, plus the workspace `PWD`. No provider, credential, hook,
 *   custody, or bootstrap value is copied, and a source carrying either hook
 *   family's bootstrap marker is refused. The selected `.claude.json` must
 *   already exist as a nonempty file, because an inventory query on an
 *   uninitialized configuration can create one.
 * - **Selection.** Only an exact `sessionId` match counts, under the exact
 *   expected workspace compared ORDINALLY (Windows path case is never folded);
 *   the selector is that row's eight-hex short id, one-to-one with it. A second
 *   row for the session (or a case variant of it), a second row for the short
 *   id, or a row without a `sessionId` is ambiguity, refused. A `pid` with a
 *   documented `status` is the live-process evidence — the observed live
 *   Windows row carries `state: "done"` beside its process, so the state
 *   string never overrides a live `pid`. A row with neither is ended only for
 *   a safely-classified terminal state (`done` or `stopped`); for `working`,
 *   `blocked`, or `failed` it is `job-state-without-process-evidence`, never
 *   proof that a job stopped and never an ordinary resume.
 *   One `interactive` row for the exact session in the exact workspace is the
 *   shared row contract's positive answer that Claude still reports that
 *   conversation open (#953): it is typed apart from every other
 *   not-attachable shape, and it is never an attach, never a resume, and never
 *   a claim that the conversation closed.
 * - **No derived readiness.** Every field the provider printed about the
 *   matched row is handed on unchanged (`pid`, `providerStatus`,
 *   `providerState`), and the consumer decides what they mean.
 * - **Liveness only.** A reported `pid` is checked with signal 0 for
 *   liveness. That is not a process-identity, image, or ownership claim.
 *
 * {@linkcode WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION} is the one
 * Windows build on which this row shape, the canonical Windows `cwd`, the
 * eight-hex selector, and configuration non-mutation were observed; it is
 * deliberately its own floor rather than the POSIX one.
 *
 * Every failure is a closed code; nothing throws, and no raw provider output,
 * stderr, environment value, or session name ever appears in an outcome.
 */
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";

import {
  CLAUDE_SESSION_UUID,
  PROVIDER_STATES,
  PROVIDER_STATUSES,
  PROVIDER_WAITING_FOR,
  hasOwn,
  own,
  parseClaudeAgentsInventoryRows,
  type NativeClaudeAgentsInventoryRow,
  type NativeClaudeProviderState,
  type NativeClaudeProviderStatus,
  type NativeClaudeProviderWaitingFor,
} from "./native-claude-agents-inventory-rows";
import { isStableCliVersionAtLeast } from "./native-cli-version-floor";
import { WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS } from "./native-windows-claude-agents-inventory-args";
import {
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
  buildWindowsClaudeDaemonInventoryEnvironment,
  selectWindowsClaudeDaemonConfig,
  windowsClaudeDaemonDirectoryPath,
  type WindowsClaudeDaemonConfigWatch,
} from "./native-windows-claude-daemon-inventory-shape";

/* --------------------------------------------------------------- constants */

/** The exact argv of the Windows inventory read (the args module's frozen array, re-exported). */
export { WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS };

/** The output bound, path admission, and configuration binding, re-exported from the shape module. */
export {
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
  buildWindowsClaudeDaemonInventoryEnvironment,
  selectWindowsClaudeDaemonConfig,
  windowsClaudeDaemonDirectoryPath,
};
export type { WindowsClaudeDaemonConfigWatch };

/**
 * The verified Windows capability floor: the one stable build on which this row
 * shape, the canonical Windows `cwd`, the eight-hex selector, and the
 * configuration non-mutation were observed on Windows (2.1.336). It is
 * deliberately its own floor rather than the POSIX one: a build never observed
 * on Windows is not admitted by an observation made on another platform.
 */
export const WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION = "2.1.336";

/** True for an exact observed version string the Windows floor admits. */
export function isWindowsClaudeDaemonInventorySupportedVersion(version: unknown): boolean {
  return isStableCliVersionAtLeast(version, WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION);
}

/** Wall-clock bound for one inventory command. */
export const WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS = 10_000;

/* ---------------------------------------------------------------- outcomes */

/** Closed reasons no live job exists for the exact session (authoritative). */
export type WindowsClaudeDaemonNoLiveJobReason =
  /** No row carries the exact session UUID, and every row is attributed. */
  | "no-entry"
  /** The exact background row exists, in the expected workspace, ended with no live process. */
  | "exact-job-not-live";

/** Closed reasons the read cannot authoritatively answer (never "absent"). */
export type WindowsClaudeDaemonUnavailableReason =
  /** A request field failed validation, or the configuration basis could not be bound. */
  | "invalid-request"
  /** Not Windows; nothing was started. */
  | "unsupported-platform"
  /** The caller's signal was aborted. */
  | "aborted"
  /** The selected `.claude.json` is absent, empty, or not a regular file. */
  | "config-uninitialized"
  /** The inventory command failed, timed out, overflowed, or the reported PID is not live. */
  | "inventory-output-failed"
  /** The inventory stdout is not one JSON array of rows in the observed shape. */
  | "inventory-unrecognized"
  /** More than one row carries the session UUID, or a case variant of it. */
  | "ambiguous-session"
  /** More than one row carries the matched row's short id. */
  | "ambiguous-selector"
  /** A row without a `sessionId` exists; it could be the requested session. */
  | "unattributed-session"
  /** The exact session UUID is listed under a different `cwd` (case is never folded). */
  | "workspace-mismatch"
  /** The exact session is listed, but not as a background job with a short id. */
  | "session-not-attachable"
  /** A `working`, `blocked`, or `failed` row carries no `pid` and no `status`: never "stopped". */
  | "job-state-without-process-evidence";

/**
 * The classifier's positive answer about the provider's own row: the exact
 * session under the exact workspace, its one short-id selector, and the facts
 * the provider printed beside it.
 */
export interface WindowsClaudeExactLiveJob {
  readonly outcome: "exact-live-job";
  readonly sessionId: string;
  /** The exact expected workspace, equal to the row's `cwd` (ordinal equality). */
  readonly workspace: string;
  readonly selector: { readonly kind: "short-id"; readonly value: string };
  readonly pid: number;
  readonly providerStatus: NativeClaudeProviderStatus;
  readonly providerState: NativeClaudeProviderState;
  /** Present only when the provider printed it beside `status: "waiting"`. */
  readonly waitingFor?: NativeClaudeProviderWaitingFor;
  /** The row's own printed start time in Unix milliseconds, when the provider printed one. */
  readonly startedAtMs?: number;
}

/**
 * #953: exactly one row carries the exact session UUID, it is an `interactive`
 * conversation, and it is listed in the exact expected workspace (ordinal
 * equality). That is a positive observation that Claude still holds this
 * conversation open in a terminal — not an attachable background job, and not
 * an absence — so it is typed apart from `session-not-attachable` (which stays
 * every other not-attachable shape) and apart from `no-matching-live-job`. It
 * carries no selector, no PID, and no process-evidence claim, and it can never
 * render an attach invocation or a resume.
 */
export interface WindowsClaudeExactInteractiveSession {
  readonly outcome: "exact-interactive-session";
  readonly sessionId: string;
  /** The exact expected workspace, equal to the row's `cwd`. */
  readonly workspace: string;
}

export type WindowsClaudeDaemonInventoryOutcome =
  | WindowsClaudeExactLiveJob
  | WindowsClaudeExactInteractiveSession
  | { readonly outcome: "no-matching-live-job"; readonly reason: WindowsClaudeDaemonNoLiveJobReason }
  | { readonly outcome: "unavailable"; readonly reason: WindowsClaudeDaemonUnavailableReason };

function unavailable(reason: WindowsClaudeDaemonUnavailableReason): WindowsClaudeDaemonInventoryOutcome {
  return Object.freeze({ outcome: "unavailable", reason });
}

function noLiveJob(reason: WindowsClaudeDaemonNoLiveJobReason): WindowsClaudeDaemonInventoryOutcome {
  return Object.freeze({ outcome: "no-matching-live-job", reason });
}

/**
 * Read the provider's exact same-profile job for an ordinary Windows launch.
 * The caller supplies its already resolved executable and canonical workspace.
 * This does not attest to the executable, selector, or PID across a later
 * attach. It runs only the bounded inventory command; a failed query or a PID
 * no longer reporting live is unknown, never a Resume.
 */
export async function readWindowsClaudeAgentJob(request: {
  readonly file: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<WindowsClaudeDaemonInventoryOutcome> {
  if (process.platform !== "win32") return unavailable("unsupported-platform");
  if (request.signal?.aborted) return unavailable("aborted");
  if (!/^[A-Za-z]:\\[^\r\n\0]+\.exe$/iu.test(request.file) || !CLAUDE_SESSION_UUID.test(request.sessionId)
    || windowsClaudeDaemonDirectoryPath(request.workspace) === null) return unavailable("invalid-request");
  const config = selectWindowsClaudeDaemonConfig(request.env);
  if (config === null) return unavailable("invalid-request");
  const env = buildWindowsClaudeDaemonInventoryEnvironment(request.env, config);
  if (env === null) return unavailable("invalid-request");
  // Claude can create configuration on an inventory query if it is not initialized.
  const file = await lstat(config.file).catch(() => undefined);
  if (!file?.isFile() || file.size === 0) return unavailable("config-uninitialized");
  if (request.signal?.aborted) return unavailable("aborted");
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(request.file, [...WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS], {
        cwd: request.workspace,
        env: { ...env, PWD: request.workspace },
        signal: request.signal,
        shell: false,
        windowsHide: true,
        encoding: "utf8",
        timeout: WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS,
        maxBuffer: WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
      }, (error, output) => error === null ? resolve(output) : reject(error));
    });
    if (request.signal?.aborted) return unavailable("aborted");
    const job = classifyWindowsNativeClaudeAgentsInventory(stdout, request);
    if (job.outcome === "exact-live-job") {
      if (job.pid <= 1 || job.pid === process.pid) return unavailable("inventory-unrecognized");
      process.kill(job.pid, 0); // Liveness only, no signal or process identity claim.
    }
    return job;
  } catch {
    return unavailable(request.signal?.aborted ? "aborted" : "inventory-output-failed");
  }
}

/* ------------------------------------------------------------- classifier */

/**
 * Classify one `claude agents --json --all` stdout against an exact session
 * UUID and canonical Windows workspace, with the Windows process-evidence rule.
 * Pure; exported for tests. {@linkcode readWindowsClaudeAgentJob} applies it to
 * one bounded inventory run and adds only the signal-0 liveness check.
 */
export function classifyWindowsNativeClaudeAgentsInventory(
  stdout: string,
  target: { readonly sessionId: string; readonly workspace: string },
): WindowsClaudeDaemonInventoryOutcome {
  let sessionId: unknown;
  let workspace: unknown;
  try {
    ({ sessionId, workspace } = target);
  } catch {
    return unavailable("invalid-request");
  }
  if (typeof sessionId !== "string" || !CLAUDE_SESSION_UUID.test(sessionId)
    || windowsClaudeDaemonDirectoryPath(workspace) === null) {
    return unavailable("invalid-request");
  }
  const rows = parseClaudeAgentsInventoryRows(stdout);
  if (rows === undefined) return unavailable("inventory-unrecognized");
  // A row without a session UUID cannot be ruled out as the requested session.
  if (rows.some((row) => row.sessionId === undefined)) return unavailable("unattributed-session");

  const matches: NativeClaudeAgentsInventoryRow[] = [];
  for (const row of rows) {
    if (row.sessionId === sessionId) matches.push(row);
    else if (row.sessionId?.toLowerCase() === sessionId) return unavailable("ambiguous-session");
  }
  if (matches.length === 0) return noLiveJob("no-entry");
  if (matches.length > 1) return unavailable("ambiguous-session");
  const row = matches[0]!;

  const cwd = own(row.raw, "cwd");
  if (typeof cwd !== "string" || cwd.length === 0) return unavailable("inventory-unrecognized");
  // Ordinal equality only: Windows path case is never folded.
  if (cwd !== workspace) return unavailable("workspace-mismatch");

  // #953: one interactive row for the exact UUID in the exact workspace is a
  // positive "Claude still reports it open" observation, typed apart from the
  // generic not-attachable refusal. Every rule above (attribution, single
  // match, exact workspace) already held; nothing below the interactive branch
  // is reached for it, and every other not-attachable shape keeps its existing
  // answer unchanged.
  if (row.kind === "interactive") {
    return Object.freeze({ outcome: "exact-interactive-session", sessionId, workspace });
  }
  if (row.kind !== "background" || row.id === undefined) return unavailable("session-not-attachable");
  const shortId = row.id;
  if (rows.filter((other) => other.id === shortId).length !== 1) return unavailable("ambiguous-selector");

  const state = own(row.raw, "state");
  if (typeof state !== "string" || !PROVIDER_STATES.has(state)) return unavailable("inventory-unrecognized");

  const hasPid = hasOwn(row.raw, "pid");
  const hasStatus = hasOwn(row.raw, "status");
  const hasWaitingFor = hasOwn(row.raw, "waitingFor");
  if (!hasPid && !hasStatus) {
    if (hasWaitingFor) return unavailable("inventory-unrecognized");
    // Observed on Windows 2.1.336: a just created background job is briefly
    // reported as `working` with neither `pid` nor `status`, before its
    // `pid` and `status` appear. Such a row proves nothing about a
    // process, so it is never "stopped" and never an ordinary resume; only a
    // safely-classified terminal state counts as ended.
    return state === "done" || state === "stopped"
      ? noLiveJob("exact-job-not-live")
      : unavailable("job-state-without-process-evidence");
  }
  const pid = own(row.raw, "pid");
  const status = own(row.raw, "status");
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return unavailable("inventory-unrecognized");
  if (typeof status !== "string" || !PROVIDER_STATUSES.has(status)) return unavailable("inventory-unrecognized");
  const waitingFor = own(row.raw, "waitingFor");
  if (hasWaitingFor
    && (status !== "waiting" || typeof waitingFor !== "string" || !PROVIDER_WAITING_FOR.has(waitingFor))) {
    return unavailable("inventory-unrecognized");
  }
  // The start time the provider printed for this row is a provider fact; a
  // malformed one is an unknown shape.
  const startedAt = own(row.raw, "startedAt");
  if (hasOwn(row.raw, "startedAt")
    && (typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) || startedAt <= 0)) {
    return unavailable("inventory-unrecognized");
  }

  // A positive `pid` with a documented `status` is the live-process evidence:
  // the observed live Windows row carries `state: "done"` beside its process,
  // and an exact successor row right after a handoff carries `state: "blocked"`
  // beside `status: "idle"`. Neither field is ever collapsed into the other, and
  // neither one alone is turned into a readiness or a stopped verdict here.
  return Object.freeze({
    outcome: "exact-live-job",
    sessionId,
    workspace,
    selector: Object.freeze({ kind: "short-id" as const, value: shortId }),
    pid,
    providerStatus: status as NativeClaudeProviderStatus,
    providerState: state as NativeClaudeProviderState,
    ...(typeof waitingFor === "string" ? { waitingFor: waitingFor as NativeClaudeProviderWaitingFor } : {}),
    ...(typeof startedAt === "number" ? { startedAtMs: startedAt } : {}),
  });
}
