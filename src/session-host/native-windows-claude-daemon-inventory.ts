/**
 * #912: Windows exact-image Claude Code background-job inventory foundation.
 *
 * ## What this module is
 *
 * The Windows counterpart of `resolveNativeClaudeDaemonAttach`
 * (./native-claude-daemon-attach) for ONE already-resolved, already-verified
 * direct native Claude `.exe`: the same two fixed commands, the same row
 * contract (./native-claude-agents-inventory-rows), the same exact
 * UUID/workspace/short-id binding, and one Windows-shaped answer. It is a
 * foundation, not an activation: nothing in the launcher, main, host
 * composition, or attach-route store imports it, it has no default runner, and
 * it never spawns anything itself — it calls no process API, runs no shell,
 * no PowerShell, no `cmd.exe`, no PATH search, and no installer. Its one
 * import from the held-context runner module is that module's reviewed-instance
 * check (see "Held-context observation" below); it never constructs a runner.
 *
 * Live Windows facts this encodes (observed on the exact Windows native
 * 2.1.336 build, and claimed for no other build): `claude agents --json --all`
 * returns a row for the background job with the exact canonical Windows `cwd`,
 * the session UUID, an eight-hex short id (the advertised `claude attach`
 * argument), and a positive `pid` whose image is exactly the probed executable,
 * with `kind: "background"`, `status: "idle"`, `state: "done"` while that
 * process is alive. Repeating the read on an initialized configuration wrote
 * nothing, while an unrelated active writer did move the selected
 * configuration's stamp. The default configuration file is
 * `%USERPROFILE%\.claude.json` unless `CLAUDE_CONFIG_DIR` is set to a nonempty
 * value. A background creation is briefly reported with `state: "working"` and
 * NO `pid` and NO `status`, before the exact image's `pid` and `status` appear;
 * after an explicit stop the row is `state: "done"` with no `pid` and no
 * `status`.
 *
 * ## Fixed invocations only
 *
 * Exactly two argv sets ever reach a runner, and both are built here from
 * frozen constants: `--version` and `agents --json --all`. A request carries no
 * argv, no command string, and no shell: there is nothing here to widen.
 *
 * ## The exact-image runner contract (reused, not re-invented)
 *
 * The runner seam is the reviewed Windows exact-image contract of
 * ./native-windows-claude-version-probe: a runner must declare
 * `binding: "exact-image-no-fallback"`, start exactly `spec.file` with exactly
 * `spec.args`, `spec.cwd`, and `spec.env` from held handles on the exact
 * executable and on every ancestor directory (opened without following a
 * reparse point and against rename or removal), create the child already
 * assigned to an owned kill-on-close non-breakaway job, require the suspended
 * child's native image name to equal the protected file's NT path before it
 * runs, and report `exited` only with that child's exit receipt, every owned
 * handle closed, and a kernel witness that the job is empty. This module
 * validates the answer with the probe's own receipt decoder and binding check
 * (`decodeWindowsDirectVersionRunReceipt`, `windowsExactImageRun`), so there is
 * one exact-image contract rather than two that can drift.
 *
 * With no runner, or a runner that does not declare that binding, this module
 * refuses `runner-unavailable` before it touches the filesystem: nothing is
 * started and nothing is claimed. Node's own `child_process.spawn` is not a
 * runner (it spawns by pathname after libuv's extension search and exposes no
 * owned job), and no PID, exit code, parent close, or stdio EOF is accepted as
 * proof that a process tree is gone.
 *
 * ## Windows positive facts, each proven here
 *
 * - **Image.** The target is a drive-absolute, already-normalized Win32 `.exe`
 *   with no UNC, device namespace, alternate data stream, `.`/`..`, trailing
 *   dot or space, reserved device name, 8.3 short-name alias, control
 *   character, or unpaired surrogate; every ancestor is observed without
 *   following as a directory; the target's no-follow facts equal the caller's
 *   verification-time fingerprint, the opened handle's facts equal those again,
 *   and the header is a 64-bit PE32+ console image. The chain is re-observed
 *   unchanged after each leg. The runner additionally holds every one of those
 *   objects open, non-reparse, and re-checks them before it resumes the child.
 * - **Build.** A `--version` leg of that exact image, in the exact official
 *   `<major>.<minor>.<patch> (Claude Code)` form, at or above
 *   {@linkcode WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION} — the one
 *   Windows build on which this row shape and its configuration non-mutation
 *   were observed. This floor is deliberately not the POSIX one: a build never
 *   observed on Windows is not admitted by an observation made elsewhere. The
 *   inventory runs only on the image the build check ran on.
 * - **Configuration.** The selected `.claude.json` is chosen from validated
 *   environment names only (never from a file read), must already exist as a
 *   nonempty regular file before anything runs, and is re-observed before the
 *   inventory and again after it: any change to it or to the watched
 *   configuration objects is `config-mutated`. The whole selected path is proven
 *   first — every component from the drive root down is a real directory on one
 *   volume and is its own real path, so a junction or symlink in the
 *   configuration's ancestry is `config-path-unproven`, never a pass — and
 *   watched directories contribute their change times, so a backup created
 *   inside an existing watched directory is a change too. Attach authority is
 *   bound to that observed configuration identity, not to its path: a replaced
 *   `.claude.json` at the same spelling invalidates the selection. Contents are
 *   never read, serialized, logged, or returned — only stamps. What this
 *   snapshot-and-compare does NOT do is prove which configuration the child
 *   actually opened, nor that the requested workspace is the directory its
 *   spelling names: it detects change, it does not hold or attest an object, and
 *   real-path equality does not clear every Windows reparse attribute. So the
 *   production entry point refuses with `inventory-context-unproven` before any
 *   observation or runner call, and the machinery above runs only through
 *   {@linkcode resolveWindowsNativeClaudeDaemonInventoryFixture}, which requires
 *   an injected filesystem and runner. A future producer must positively bind the
 *   local, non-reparse workspace and configuration and maintain that binding
 *   through the inventory read; the executable-only exact-image helper does not
 *   do that.
 * - **Selection.** Only an exact `sessionId` match counts, under the exact
 *   expected workspace compared ORDINALLY (Windows path case is never folded: a
 *   differently-cased `cwd` is a mismatch, and folding would assert that two
 *   spellings are the same workspace without proving it); the selector is that
 *   row's eight-hex short id, one-to-one with it. A `pid` with a documented
 *   `status` is the live-process evidence — the observed live Windows row
 *   carries `state: "done"` beside its process, so the state string never
 *   overrides a live `pid`. A row with neither is ended only for a
 *   safely-classified terminal state (`done` or `stopped`); for `working`,
 *   `blocked`, or `failed` it is `job-state-without-process-evidence`, because
 *   that is what a just created job prints while its process is starting: never
 *   proof that a job stopped, and never an ordinary resume. Initial provider
 *   startup prints the same way (`state: "working"` with no `pid`).
 * - **No derived readiness.** Every field the provider printed about the matched
 *   row is handed on unchanged, because the two do not always agree and neither
 *   one alone is the whole fact. Observed on Windows for a genuine exact
 *   successor job immediately after a handoff: its exact `pid` beside
 *   `state: "blocked"` and `status: "idle"`. This module therefore never turns
 *   `status: "idle"` into "ready" when the state contradicts it, never turns a
 *   state into a process, and never turns missing evidence into "stopped"; the
 *   consumer of a live row gets `pid`, `providerStatus`, and `providerState` and
 *   decides what they mean for its own status surface.
 * - **Age.** An issued selection renders an attach invocation only while it is
 *   at most {@linkcode WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS} old and the
 *   caller's current launch expectation still equals the one that produced it.
 *
 * ## Secrets and unsupported compositions
 *
 * The environment that reaches the target is the reviewed probe allowlist
 * (`buildWindowsClaudeVersionEnvironment`) plus exactly the one entry the
 * selected configuration depends on (`CLAUDE_CONFIG_DIR` or `USERPROFILE`).
 * Nothing else is copied: no provider, credential, hook, custody, or bootstrap
 * value, and a source environment carrying either hook family's bootstrap
 * marker is refused outright. A configuration basis this module cannot bind
 * exactly — a missing or malformed `SystemRoot`, a malformed
 * `CLAUDE_CONFIG_DIR`, no usable `USERPROFILE`, a UNC or device-namespace path,
 * or a hook marker — is `invalid-request` before anything runs. No live owner is
 * enumerated and no process is inspected: the only process fact is the `pid`
 * the provider printed in the matched row.
 *
 * ## One bounded window, and settlement
 *
 * One monotonic deadline ({@linkcode WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS}
 * by default) covers both legs, every filesystem observation, and every
 * configuration observation; a leg's own confirmation window ends at
 * `deadline + cleanupMs`. A caller `AbortSignal` is honoured at every boundary.
 * A leg that was already invoked is never reported as a clean cancellation or a
 * clean refusal: if the caller aborts or the window closes while a runner is in
 * flight, or a runner answers late, malformed, `unsettled`, or with an
 * uncertain start, the answer is `runner-unsettled` — the child's fate is
 * unknown, so no attach authority exists and the caller must not assume the
 * process tree is gone. Every other failure is a closed code; nothing throws,
 * and no raw provider output, stderr, environment value, or session name ever
 * appears in an outcome.
 *
 * ## Not yet proved (stated, not claimed)
 *
 * ### The process-incarnation receipt has a contract but no producer
 *
 * A callback that survives a handoff needs a positive fact that the PID it is
 * talking about is still the same live incarnation of the exact image — not a
 * recycled PID, and not the host's attachment terminal. This module therefore
 * exposes the narrow closed type and seam for it
 * ({@linkcode WindowsClaudeDaemonProcessIncarnation},
 * {@linkcode WindowsClaudeDaemonIncarnationProver}) together with every rule for
 * using it safely: the prover is asked about exactly the one PID a row that
 * already matched printed (never a broad owner enumeration), only against the
 * image fingerprint trusted before the query, and its answer is validated field
 * by field. A prover that reports this PID running some other image is a
 * contradiction about the trusted image, so the whole selection is refused
 * (`incarnation-image-mismatch`) rather than issued with the fact quietly
 * dropped. Everything else the prover can say is explicitly NOT published: a
 * kernel observation of a PID does not show that the process owns the matched
 * row, so no outcome carries a receipt, every receipt read returns
 * `incarnation-unproven`, and agreement between a provider's job timestamp and a
 * kernel creation timestamp is not turned into a callback credential. The PID and
 * the row's own printed start time stay available as the provider facts they
 * are. It is handed to the caller separately from any attach invocation, so a
 * host attachment PTY can never be mistaken for it.
 *
 * What this module does NOT do is invent one. It opens no process handle, reads
 * no kernel process table, and ships no prover, and no producer can issue a
 * row-bound receipt yet. A producer has to come from the same reviewed
 * exact-image runner variant — `OpenProcess` on that
 * one PID, `GetProcessTimes` for the kernel creation time, and
 * `QueryFullProcessImageNameW` for the native image name, each read from the
 * handle that call returned and matched against the protected file's NT path,
 * observed on real Windows before use. A local inbox pipe's owning PID
 * (`GetNamedPipeServerProcessId`) is a positive fact about that pipe's owner and
 * does not pin the image, so it is not accepted here as a substitute.
 *
 * The reviewed System32 PowerShell exact-image runner that the version probe
 * composes admits only `--version` and pins
 * `USERPROFILE` empty, so as it stands today it refuses to run
 * `agents --json --all` and reports `not-created`, which this module maps to
 * the clean refusal `runner-refused` with nothing started. A Windows inventory
 * therefore needs a reviewed runner variant that (a) admits exactly these two
 * fixed argv sets, (b) renders the configuration-bearing environment block
 * above, and (c) keeps the same held-handle, owned-job, witnessed-teardown
 * guarantees, observed on real Windows before any composition wires it. The
 * portable tests inject the platform, filesystem, and runner; they prove
 * neither the PowerShell script's behavior nor any live Claude build.
 *
 * ## Held-context observation (explicit, authority-free)
 *
 * The reviewed held-context runner
 * (./native-windows-claude-held-context-runner, contract
 * ./native-windows-claude-held-context-contract) is that variant for the
 * context it holds. It is consumed here by exactly two explicit entry points,
 * {@linkcode observeWindowsNativeClaudeHeldContextInventory} (the production
 * native filesystem, this host's platform and monotonic clock; a request that
 * tries to inject any of them is refused) and
 * {@linkcode observeWindowsNativeClaudeHeldContextInventoryFixture} (an
 * injected filesystem, labelled `source: "fixture"`). Nothing imports either
 * one, and neither replaces or relaxes the refused production resolver above
 * or the fixture preview.
 *
 * - **One driver.** The native entry accepts only a reviewed runner instance,
 *   as the runner module's own private registry reports it
 *   (`isReviewedWindowsClaudeHeldContextRunner`): one
 *   `createWindowsClaudeHeldContextRunner` created with its production spawn,
 *   counter, nonce, and helper-profile defaults, whose PowerShell path is
 *   (on Windows) exactly the host-resolved trusted System32 helper. A
 *   structural stub that only declares the binding, a copy, a reviewed runner
 *   built with an injected seam, or one naming any other shape-matching
 *   PowerShell path is `runner-unavailable` before anything is observed or
 *   invoked. This module imports only that check from the runner (the runner
 *   reads the shared shape module, not this one, so there is no cycle). The fixture entry accepts any runner declaring exactly the
 *   held-context binding (`windowsClaudeHeldContextRun`); the version-only
 *   `exact-image-no-fallback` runner and any generic runner are refused by
 *   both. There is no fallback to the older ABI.
 * - **One snapshot.** Both legs' specs are built from one observation: the
 *   original image verification (no-follow chain, caller fingerprint, opened
 *   handle, PE32+ console header), the selected configuration chosen from
 *   environment names only (no credential value is read) with its proven
 *   directory chain and existing nonempty `.claude.json`, and the requested
 *   canonical workspace chain plus one caller-named anchor entry directly
 *   inside it (validated as a single component, never discovered by listing).
 *   Every identity is bounded to what the runner renders exactly (u64 ids,
 *   FILETIME-exact times) or the context is `inventory-context-unproven`.
 *   The executable and every ancestor must also be their own canonical real
 *   path, spelled exactly as requested. Both legs share one deadline; after
 *   each leg the image chain (identities and canonical spelling), the
 *   configuration (stamp and the file's full held identity, birth time
 *   included), and the workspace chain and anchor are re-observed unchanged.
 *   Every observed fact is copied field by field where it is observed (a seam
 *   that reuses or mutates a stat object cannot move the baseline), and every
 *   clock sample must be finite and nondecreasing, or the observation is
 *   unknown (`runner-unsettled` once a leg was invoked).
 * - **Closed receipts only.** A leg counts only for the contract decoder's
 *   exact `exited` receipt with every owned handle closed, a witnessed-empty
 *   job, all three checkpoints, `authority: "none"`, and exactly the spec's
 *   held-object count, settled inside the cleanup budget without a
 *   cancellation, whose capture instant lies between the leg's start and the
 *   moment its answer arrived, and before the deadline. A late, cancelled, malformed, `unsettled`, or
 *   uncertain answer (or a wrong held count) is `runner-unsettled`;
 *   `context-lost` is `held-context-lost`. None of them is ever "stopped" or
 *   "absent".
 * - **No authority.** The answer's discriminant is `observation`, not
 *   `outcome`; it carries no short id, is never registered as issued (so the
 *   preview and incarnation gates refuse it), and its closed `limits` state
 *   that it authorizes no attach, Resume fallback, or sender, proves no child
 *   configuration use and no daemon workspace, and takes no daemon process
 *   action or ownership.
 *
 * - **Working directory (closed, required mode).** Each request names one
 *   `cwdMode`. `image-parent` launches both legs from the executable's held
 *   parent with no `PWD` (`limits.probeCwd: "image-parent"`).
 *   `held-workspace` requires `cwd` to be exactly (ordinal) the requested
 *   canonical `workspace` and launches both legs from that held workspace with
 *   exactly one added environment entry, `PWD` = that same workspace; the
 *   caller's own `PWD` (any casing) is never read or honored, and no other
 *   name is added (`limits.probeCwd: "held-workspace"`). A missing or other
 *   mode, or a `cwd` that is not exactly the mode's directory (a case variant,
 *   trailing separator, or any alias), is `invalid-request` before anything is
 *   observed or invoked. Each leg's receipt must report exactly the requested
 *   mode, or the leg is `runner-unsettled`: a held-workspace request is never
 *   answered by an image-parent run, or the reverse. Neither mode changes any
 *   other limit: no attach, Resume fallback, sender, child configuration use,
 *   daemon workspace, or daemon process claim.
 *
 * No real Claude CLI is run against this producer by its tests: they use
 * fakes and owned synthetic images only, and no live Claude parity or
 * compatibility is claimed.
 */
import { execFile } from "node:child_process";
import { lstat, open as openFile, realpath as resolveRealPath } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import {
  CLAUDE_SESSION_UUID,
  CLAUDE_SHORT_JOB_ID,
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
import {
  retainWindowsClaudeAttachSelector,
  type WindowsClaudeAttachSelectorRetention,
} from "./native-windows-claude-attach-selector-commitment";
import { WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS } from "./native-windows-claude-agents-inventory-args";
import {
  WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
  buildWindowsClaudeDaemonLegEnvironment,
  selectWindowsClaudeDaemonConfig,
  windowsClaudeDaemonDirectoryPath,
  type WindowsClaudeDaemonConfigWatch,
} from "./native-windows-claude-daemon-inventory-shape";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_ARGS,
  WINDOWS_CLAUDE_HELD_CONTEXT_CONFIG_BASENAME,
  decodeWindowsClaudeHeldContextRunReceipt,
  isWindowsClaudeHeldContextCwdMode,
  windowsClaudeHeldContextObjectCount,
  windowsClaudeHeldContextRun,
  windowsClaudeHeldWorkspaceLegEnvironment,
  type WindowsClaudeHeldContextCwdMode,
  type WindowsClaudeHeldContextEvidence,
  type WindowsClaudeHeldContextLeg,
  type WindowsClaudeHeldContextRunBounds,
  type WindowsClaudeHeldContextRunSpec,
  type WindowsClaudeHeldContextRunner,
} from "./native-windows-claude-held-context-contract";
import { isReviewedWindowsClaudeHeldContextRunner } from "./native-windows-claude-held-context-runner";
import {
  WINDOWS_CLAUDE_VERSION_ARGS,
  WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
  classifyWindowsNativeExecutable,
  decodeWindowsDirectVersionRunReceipt,
  windowsClaudeTargetAncestors,
  windowsExactImageRun,
  type WindowsDirectVersionRunBounds,
  type WindowsDirectVersionRunKind,
  type WindowsExecutableIdentity,
  type WindowsExactImageRunSpec,
  type WindowsExactImageVersionRunner,
  type WindowsExpectedDirectory,
  type WindowsFileFacts,
  type WindowsFileHandle,
  type WindowsProbeFileSystem,
} from "./native-windows-claude-version-probe";

/* --------------------------------------------------------------- constants */

/** The exact argv of the Windows inventory read (the shared inert module's frozen array, re-exported). */
export { WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS };

/**
 * The output and cleanup bounds, path admission, and configuration binding,
 * re-exported unchanged from the neutral shape module they moved to.
 */
export {
  WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
  buildWindowsClaudeDaemonLegEnvironment,
  selectWindowsClaudeDaemonConfig,
  windowsClaudeDaemonDirectoryPath,
};
export type { WindowsClaudeDaemonConfigWatch };

/** The exact argv of the build check (the shared exact-image runner's own constant). */
export const WINDOWS_CLAUDE_DAEMON_VERSION_ARGS: readonly string[] = WINDOWS_CLAUDE_VERSION_ARGS;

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

/** Default wall-clock bound for one whole resolution (build check plus inventory). */
export const WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS = 10_000;

/** Largest caller-supplied wall-clock bound accepted. */
export const WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_TIMEOUT_MS = 30_000;


/** How long an issued `exact-live-job` selection may be turned into an attach invocation. */
export const WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS = 5_000;

/** The exact official Claude Code `--version` stdout; same grammar as every other probe. */
const WINDOWS_CLAUDE_VERSION_STDOUT = /^(\d{1,6}\.\d{1,6}\.\d{1,6}) \(Claude Code\)\r?\n?$/u;

/** A JSON-safe decimal view of the exact image one outcome belongs to. */
export interface WindowsClaudeDaemonImageEvidence {
  readonly file: string;
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly birthtimeNs: string;
}

/** The lifecycle facts a runner had to report for the evidence to exist at all. */
export interface WindowsClaudeDaemonRunEvidence {
  readonly launch: "suspended-image-name-matched";
  readonly exactChild: "exited-clean";
  readonly ownedHandles: "closed";
  readonly descendants: "witnessed-empty";
}

const PROVEN_LIFECYCLE: WindowsClaudeDaemonRunEvidence = Object.freeze({
  launch: "suspended-image-name-matched",
  exactChild: "exited-clean",
  ownedHandles: "closed",
  descendants: "witnessed-empty",
});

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
  /** Not Windows, or no runner declaring the exact-image binding; nothing was started. */
  | "unsupported-platform"
  | "runner-unavailable"
  /** The caller's signal was already aborted, or aborted before any leg was admitted. */
  | "aborted"
  /** The one bounded window closed outside a leg: a check or observation ran past it. */
  | "timeout"
  /** The runner created no process at all (its own refusal or a failed start). */
  | "runner-refused"
  /** A leg was invoked and the exact child's fate is unknown: never assume teardown, never attach. */
  | "runner-unsettled"
  /** An ancestor is missing, a link or reparse, or not a directory. */
  | "untrusted-path"
  /** The target is missing, a link or reparse, or not a regular file. */
  | "untrusted-target"
  /** The target's no-follow or opened-handle facts differ from the caller's fingerprint. */
  | "target-identity-mismatch"
  /** The target is not a 64-bit PE32+ console executable image. */
  | "non-native-executable"
  /** An image-proof descriptor was still unconfirmed closed when the window closed. */
  | "target-descriptor-unsettled"
  /** The chain changed across a leg or between the two legs. */
  | "target-changed"
  /** The selected `.claude.json` is absent, empty, a link, or unobservable. */
  | "config-uninitialized"
  /** The selected configuration changed across a read. */
  | "config-mutated"
  /**
   * The selected configuration's complete path could not be positively proven
   * local, same-volume, and reparse-free (or the seam cannot observe real
   * paths). The inventory leg is refused rather than attempted on an unproven
   * path.
   */
  | "config-path-unproven"
  /**
   * The production entry point: no positive local, non-reparse, held binding of
   * the selected configuration and the requested workspace exists yet, so no
   * inventory is attempted and no attach authority is issued. The snapshot and
   * compare machinery in this module is a fixture-tested change detector, not
   * that proof; a real producer must supply the binding.
   */
  | "inventory-context-unproven"
  /** The exact image's `--version` is not the official stable form at or above the Windows floor. */
  | "unverified-build"
  /** A build-check leg failed. */
  | "version-timeout"
  | "version-oversized"
  | "version-abnormal-exit"
  | "version-output-failed"
  | "version-teardown-unproven"
  | "version-launch-unverified"
  /** An inventory leg failed. */
  | "inventory-timeout"
  | "inventory-oversized"
  | "inventory-abnormal-exit"
  | "inventory-output-failed"
  | "inventory-teardown-unproven"
  | "inventory-launch-unverified"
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
  | "job-state-without-process-evidence"
  /** A kernel-prover reported this PID running an image other than the trusted one. */
  | "incarnation-image-mismatch"
  /**
   * Held-context observation only: the requested workspace's complete path is
   * not positively a chain of real, reparse-free directories spelled exactly as
   * requested.
   */
  | "workspace-path-unproven"
  /**
   * Held-context observation only: the named workspace anchor is not one
   * existing, reparse-free file or directory directly inside the workspace.
   */
  | "workspace-anchor-unproven"
  /**
   * Held-context observation only: a leg's child settled exactly, but the
   * runner's after-settlement recheck of the held context failed. The child
   * is gone; what it observed is not evidence.
   */
  | "held-context-lost"
  /** An unexpected internal failure; no attach authority exists. */
  | "internal-failure";

/** The closed attach refusal vocabulary. */
export type WindowsClaudeDaemonAttachRefusal =
  | "not-an-issued-exact-live-job"
  | "selection-stale"
  | "launch-config-changed";

/**
 * The only outcome a fixture preview can describe. It is the classifier's
 * positive answer about the provider's own row, not proof of the workspace or
 * configuration binding a real attach would need.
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
  /**
   * The row's own printed start time in Unix milliseconds, when the provider
   * printed one. It is the row-bound fact a process-incarnation receipt has to
   * agree with; without it no kernel observation can be tied to this row.
   */
  readonly startedAtMs?: number;
  /** Absent from a pure classification, which proves no build: the admitted Windows build. */
  readonly providerVersion?: string;
  /** Absent from a pure classification: the exact image the evidence belongs to. */
  readonly image?: WindowsClaudeDaemonImageEvidence;
  /** Absent from a pure classification: what the exact-image runner had to prove. */
  readonly lifecycle?: WindowsClaudeDaemonRunEvidence;
}

export type WindowsClaudeDaemonInventoryOutcome =
  | WindowsClaudeExactLiveJob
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
 * Unlike the held-context API this does not attest to the executable, selector,
 * or PID across a later attach. It runs only the bounded inventory command; a
 * failed query or a PID no longer reporting live is unknown, never a Resume.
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
  const env = buildWindowsClaudeDaemonLegEnvironment(request.env, "inventory", config);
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
 * Pure; exported for tests. Its `exact-live-job` carries no launch context, no
 * admitted build, and no lifecycle proof, so only
 * {@linkcode resolveWindowsNativeClaudeDaemonInventory} can produce an outcome
 * that renders an attach invocation.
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
    // reported as `working` with neither `pid` nor `status`, before the exact
    // image's `pid` and `status` appear. Such a row proves nothing about a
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
  // The start time the provider printed for this row. It is a provider fact, and
  // it is the only fact the row itself offers that a later kernel observation
  // can be checked against, so a malformed one is an unknown shape.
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

/* --------------------------------------------------------------- request */

/** One exact Windows inventory request. */
export interface WindowsClaudeDaemonInventoryRequest {
  /** The exact resolved, canonical Claude `.exe` the launcher uses. */
  readonly file: string;
  /** The verification-time fingerprint the caller observed for `file`. */
  readonly identity: WindowsExecutableIdentity;
  /** Source environment; only the allowlist plus the selected configuration name is used. */
  readonly env: NodeJS.ProcessEnv;
  /** Must be exactly `file`'s own parent directory: the cwd the runner holds. */
  readonly cwd: string;
  /** The exact canonical lowercase session UUID this row owns. */
  readonly sessionId: string;
  /** The exact canonical absolute Windows workspace the session must be listed under. */
  readonly workspace: string;
  readonly signal?: AbortSignal;
  /** Whole-resolution bound; positive integer, at most {@linkcode WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Required in production: the exact-image, no-fallback runner. There is no default. */
  readonly runner?: WindowsExactImageVersionRunner;
  /** Test seam only (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Test seam only: the no-follow filesystem the chain and configuration are observed through. */
  readonly fs?: WindowsClaudeDaemonFileSystem;
  /** Test seam only: monotonic milliseconds (defaults to `performance.now`). */
  readonly clock?: () => number;
  /**
   * The only way an outcome can carry a process-incarnation receipt. There is
   * no built-in prover and none is implied: without one every result is
   * `incarnation-unproven` for a handoff callback. It is called at most once,
   * only about the PID of a row that already matched exactly, only with the
   * image fingerprint trusted before the query, and only inside the one bounded
   * window.
   */
  readonly incarnationProver?: WindowsClaudeDaemonIncarnationProver;
}

/** A request's launch-admission inputs, each read exactly once and validated. */
interface AdmittedRequest {
  readonly file: string;
  readonly ancestors: readonly string[];
  readonly identity: WindowsExecutableIdentity;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly platform: NodeJS.Platform;
  readonly runner: WindowsExactImageVersionRunner | undefined;
  readonly fs: WindowsClaudeDaemonFileSystem;
  readonly clock: () => number;
  readonly incarnationProver: WindowsClaudeDaemonInventoryRequest["incarnationProver"];
}

function copyIdentity(identity: unknown): WindowsExecutableIdentity | null {
  if (identity === null || typeof identity !== "object") return null;
  const { dev, ino, size, mtimeNs, ctimeNs } = identity as WindowsExecutableIdentity;
  const valid = typeof dev === "bigint" && typeof ino === "bigint" && typeof size === "bigint"
    && typeof mtimeNs === "bigint" && typeof ctimeNs === "bigint"
    && dev >= 0n && ino > 0n && size > 0n && mtimeNs >= 0n && ctimeNs > 0n;
  return valid ? Object.freeze({ dev, ino, size, mtimeNs, ctimeNs }) : null;
}

function snapshotRequest(request: unknown): AdmittedRequest | null {
  try {
    if (request === null || typeof request !== "object") return null;
    const {
      file, identity, env, cwd, sessionId, workspace, signal, timeoutMs, runner, platform, fs, clock,
      incarnationProver,
    } = request as Record<keyof WindowsClaudeDaemonInventoryRequest, unknown>;
    const ancestors = windowsClaudeTargetAncestors(file);
    const identityCopy = copyIdentity(identity);
    const bound = timeoutMs ?? WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS;
    const parent = ancestors === null ? null : ancestors[ancestors.length - 1]!;
    const workspacePath = windowsClaudeDaemonDirectoryPath(workspace);
    if (ancestors === null || identityCopy === null || parent === null
      || env === null || typeof env !== "object" || Array.isArray(env)
      || cwd !== parent
      || typeof sessionId !== "string" || !CLAUDE_SESSION_UUID.test(sessionId)
      || workspacePath === null
      || typeof bound !== "number" || !Number.isSafeInteger(bound) || bound <= 0
      || bound > WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_TIMEOUT_MS
      || (signal !== undefined && !(signal instanceof AbortSignal))
      || (runner !== undefined && (runner === null || typeof runner !== "object"))
      || (platform !== undefined && typeof platform !== "string")
      || (fs !== undefined && (fs === null || typeof fs !== "object"))
      || (clock !== undefined && typeof clock !== "function")
      || (incarnationProver !== undefined && typeof incarnationProver !== "function")) {
      return null;
    }
    return Object.freeze({
      file: file as string,
      ancestors: Object.freeze([...ancestors]),
      identity: identityCopy,
      env: env as NodeJS.ProcessEnv,
      cwd,
      sessionId,
      workspace: workspacePath,
      timeoutMs: bound,
      signal,
      platform: (platform ?? process.platform) as NodeJS.Platform,
      runner: runner as WindowsExactImageVersionRunner | undefined,
      fs: (fs ?? productionFileSystem) as WindowsClaudeDaemonFileSystem,
      clock: (clock ?? (() => performance.now())) as () => number,
      incarnationProver: incarnationProver as WindowsClaudeDaemonInventoryRequest["incarnationProver"],
    });
  } catch {
    // A throwing getter or proxy trap is a refusal, never an exception.
    return null;
  }
}

/* ------------------------------------------------------------ fs seam */

/**
 * The probe's filesystem seam plus the one call the configuration proof needs.
 * `realpath` resolves reparse points, so it is used only to prove that a path
 * is its own real path; a seam without it cannot supply that proof, and the
 * configuration is then refused rather than trusted.
 */
export interface WindowsClaudeDaemonFileSystem extends WindowsProbeFileSystem {
  readonly realpath?: (path: string) => Promise<string>;
}

function factsOf(stats: import("node:fs").BigIntStats): WindowsFileFacts {
  const kind = stats.isSymbolicLink() ? "link" : stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "other";
  return {
    kind, dev: stats.dev, ino: stats.ino, size: stats.size,
    mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs, birthtimeNs: stats.birthtimeNs,
  };
}

const productionFileSystem: WindowsClaudeDaemonFileSystem = {
  lstat: async (path) => factsOf(await lstat(path, { bigint: true })),
  realpath: async (path) => await resolveRealPath(path),
  open: async (path) => {
    const handle = await openFile(path, "r");
    return {
      stat: async () => factsOf(await handle.stat({ bigint: true })),
      read: async (position, length, checkDeadline) => {
        const buffer = Buffer.alloc(length);
        let filled = 0;
        while (filled < length) {
          checkDeadline?.();
          const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        return buffer.subarray(0, filled);
      },
      close: () => handle.close(),
    };
  },
};

/* ------------------------------------------------------------- utilities */

class Refusal {
  constructor(readonly reason: WindowsClaudeDaemonUnavailableReason) {}
}

function refuse(reason: WindowsClaudeDaemonUnavailableReason): never {
  throw new Refusal(reason);
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

const errnoOf = (error: unknown): string | undefined =>
  error !== null && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;

const sameDirectory = (a: WindowsFileFacts, b: WindowsFileFacts): boolean =>
  a.kind === b.kind && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;

const sameContent = (a: WindowsFileFacts, b: WindowsFileFacts): boolean =>
  sameDirectory(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

const decimal = (value: bigint): string => value.toString(10);

function imageEvidence(file: string, facts: WindowsFileFacts): WindowsClaudeDaemonImageEvidence {
  return Object.freeze({
    file,
    dev: decimal(facts.dev),
    ino: decimal(facts.ino),
    size: decimal(facts.size),
    mtimeNs: decimal(facts.mtimeNs),
    ctimeNs: decimal(facts.ctimeNs),
    birthtimeNs: decimal(facts.birthtimeNs),
  });
}

/* ------------------------------------------------------ chain observation */

interface ChainSnapshot {
  readonly ancestors: readonly WindowsFileFacts[];
  readonly target: WindowsFileFacts;
}

/** Observe every ancestor without following and the target; each failure is a closed refusal. */
async function observeChain(
  fs: WindowsProbeFileSystem,
  ancestors: readonly string[],
  file: string,
  checkWindow: () => void,
): Promise<ChainSnapshot> {
  const observed: WindowsFileFacts[] = [];
  for (const path of ancestors) {
    checkWindow();
    let facts: WindowsFileFacts;
    try { facts = await fs.lstat(path); } catch { refuse("untrusted-path"); }
    // A symlink, junction, or App Execution Alias reports as a link here; the
    // runner additionally opens it without following and requires its reparse
    // attribute to be clear.
    if (facts.kind !== "directory") refuse("untrusted-path");
    observed.push(facts);
  }
  checkWindow();
  let target: WindowsFileFacts;
  try { target = await fs.lstat(file); } catch { refuse("untrusted-target"); }
  if (target.kind !== "file") refuse("untrusted-target");
  return { ancestors: observed, target };
}

function unchanged(before: ChainSnapshot, after: ChainSnapshot): boolean {
  if (after.ancestors.length !== before.ancestors.length) return false;
  for (let index = 0; index < before.ancestors.length; index += 1) {
    if (!sameDirectory(before.ancestors[index]!, after.ancestors[index]!)) return false;
  }
  return sameContent(before.target, after.target);
}

/**
 * Prove the exact image once: the no-follow facts equal the caller's
 * fingerprint, the opened handle's facts equal them again, and the header is a
 * 64-bit PE32+ console executable image. The descriptor is closed before
 * anything is started, and a descriptor that will not close is a refusal.
 *
 * `owned` is the caller's handle on this proof's descriptor: it records that a
 * descriptor was acquired and whether its close was confirmed, so a caller that
 * abandons the proof at its deadline can tell an unconfirmed descriptor from a
 * settled one.
 */
async function proveImage(
  fs: WindowsClaudeDaemonFileSystem,
  file: string,
  chain: ChainSnapshot,
  identity: WindowsExecutableIdentity,
  checkWindow: () => void,
  owned: { handle: WindowsFileHandle | undefined; closed: boolean },
): Promise<void> {
  const observed = chain.target;
  if (observed.dev !== identity.dev || observed.ino !== identity.ino || observed.size !== identity.size
    || observed.mtimeNs !== identity.mtimeNs || observed.ctimeNs !== identity.ctimeNs) {
    refuse("target-identity-mismatch");
  }
  let handle: WindowsFileHandle;
  try { handle = await fs.open(file); } catch { refuse("untrusted-target"); }
  owned.handle = handle;
  owned.closed = false;
  try {
    checkWindow();
    let opened: WindowsFileFacts;
    try { opened = await handle.stat(); } catch { refuse("untrusted-target"); }
    checkWindow();
    if (!sameContent(opened, observed)) refuse("target-identity-mismatch");
    let format: Awaited<ReturnType<typeof classifyWindowsNativeExecutable>>;
    try {
      format = await classifyWindowsNativeExecutable((position, length) => {
        checkWindow();
        return handle.read(position, length, checkWindow);
      }, opened.size);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      format = null;
    }
    checkWindow();
    if (format === null) refuse("non-native-executable");
  } finally {
    try { await handle.close(); owned.closed = true; } catch { refuse("internal-failure"); }
  }
}

/**
 * The exact image, proven before anything is started and inside the same
 * bounded window as every other observation: a stalled open, stat, read, or
 * close cannot hold the request open, and while a descriptor this proof
 * acquired — or is still waiting to acquire — is unconfirmed, the refusal says
 * so rather than claiming a clean stop. Starting the proof inside `observe`
 * means a pending open is already inside the window when it closes. `null`
 * means proven; anything but a closed refusal is rethrown.
 */
async function proveImageInWindow(
  fs: WindowsClaudeDaemonFileSystem,
  file: string,
  chain: ChainSnapshot,
  identity: WindowsExecutableIdentity,
  checkWindow: () => void,
  observe: <T>(work: () => Promise<T>) => Promise<T>,
  cleanupMs: number,
): Promise<WindowsClaudeDaemonUnavailableReason | null> {
  const owned = { handle: undefined as WindowsFileHandle | undefined, closed: true };
  let imageProof: Promise<void> | undefined;
  try {
    await observe(() => {
      checkWindow();
      imageProof = proveImage(fs, file, chain, identity, checkWindow, owned);
      return imageProof;
    });
    return null;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const pending = imageProof;
    if (pending === undefined) throw error;
    const confirmed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), cleanupMs);
      // An open that never returned acquired nothing; one that returned late must
      // have closed what it acquired before this can be called settled.
      const done = (): void => { clearTimeout(timer); resolve(owned.handle === undefined || owned.closed); };
      pending.then(done, done);
    });
    return confirmed ? error.reason : "target-descriptor-unsettled";
  }
}

/* --------------------------------------------------------- config watch */

/**
 * The selected configuration directory as a complete component chain, drive
 * root first and the selected directory last — the same shape the executable
 * chain has, so both are walked the same way.
 */
function configPathChain(dir: string): string[] | null {
  if (windowsClaudeDaemonDirectoryPath(dir) === null) return null;
  const root = dir.slice(0, 3);
  const parts = dir.slice(3).split("\\");
  const chain = [root];
  for (let index = 1; index <= parts.length; index += 1) {
    chain.push(`${root}${parts.slice(0, index).join("\\")}`);
  }
  return chain;
}

/**
 * Prove that one path is not reached through a reparse point: it is its own
 * real path. A junction, symlink, or mount point resolves elsewhere, and a path
 * whose stored spelling differs is not the path that was proven, so both are
 * refusals. This is the only no-reparse observation available without opening
 * the object and asking the kernel; a seam that cannot make it proves nothing.
 */
async function realPathOf(
  fs: WindowsClaudeDaemonFileSystem,
  path: string,
  reason: WindowsClaudeDaemonUnavailableReason = "config-path-unproven",
): Promise<string> {
  if (typeof fs.realpath !== "function") refuse(reason);
  try {
    return await fs.realpath(path);
  } catch {
    refuse(reason);
  }
}

/**
 * Prove the complete selected configuration path: every component from the
 * drive root down to the selected directory exists as a real directory (never a
 * link or reparse), each is its own real path, and all of them live on one
 * volume. The returned stamp covers all of it, so a junction introduced later
 * is a change and not a silent pass.
 */
async function proveConfigPath(
  fs: WindowsClaudeDaemonFileSystem,
  chain: readonly string[],
  checkWindow: () => void,
  reason: WindowsClaudeDaemonUnavailableReason = "config-path-unproven",
): Promise<{ readonly stamp: string; readonly dev: bigint; readonly facts: readonly WindowsFileFacts[] }> {
  const parts: string[] = [];
  const observed: WindowsFileFacts[] = [];
  let volume: bigint | undefined;
  for (const path of chain) {
    checkWindow();
    let facts: WindowsFileFacts;
    try {
      facts = await fs.lstat(path);
    } catch {
      refuse(reason);
    }
    if (facts.kind !== "directory") refuse(reason);
    if ((await realPathOf(fs, path, reason)) !== path) refuse(reason);
    if (volume === undefined) volume = facts.dev;
    else if (facts.dev !== volume) refuse(reason);
    parts.push(`${decimal(facts.dev)}:${decimal(facts.ino)}:${decimal(facts.birthtimeNs)}`);
    observed.push(facts);
  }
  // The chain is never empty: it starts at the drive root.
  return { stamp: parts.join("|"), dev: volume as bigint, facts: observed };
}

/**
 * One stamp for the whole selected configuration: the proven path chain, the
 * selected file's own facts, and every other watched object. Directory change
 * times are part of it, so a backup created inside an existing watched
 * directory changes the stamp even though the directory itself stays. `undefined`
 * means the selected file is absent, empty, not a regular file, or unobservable;
 * an unprovable path is a refusal, never a pass.
 */
async function observeConfig(
  fs: WindowsClaudeDaemonFileSystem,
  watch: WindowsClaudeDaemonConfigWatch,
  checkWindow: () => void,
): Promise<string | undefined> {
  return (await observeConfigDetailed(fs, watch, checkWindow))?.stamp;
}

/** One configuration observation: its opaque stamp plus the facts the stamp was made from. */
interface ConfigObservation {
  readonly stamp: string;
  /** The proven directory chain, drive root first, the selected directory last. */
  readonly chain: readonly WindowsFileFacts[];
  /** The selected `.claude.json` itself. */
  readonly file: WindowsFileFacts;
}

/** {@linkcode observeConfig}, keeping the observed facts (never contents) for a held-context spec. */
async function observeConfigDetailed(
  fs: WindowsClaudeDaemonFileSystem,
  watch: WindowsClaudeDaemonConfigWatch,
  checkWindow: () => void,
): Promise<ConfigObservation | undefined> {
  try {
    const chain = configPathChain(watch.dir);
    if (chain === null) refuse("config-path-unproven");
    const proven = await proveConfigPath(fs, chain!, checkWindow);
    checkWindow();
    const file = await fs.lstat(watch.file);
    if (file.kind !== "file" || file.size === 0n) return undefined;
    if ((await realPathOf(fs, watch.file)) !== watch.file) refuse("config-path-unproven");
    if (file.dev !== proven.dev) refuse("config-path-unproven");
    const parts = [
      `path:${proven.stamp}`,
      `${decimal(file.dev)}:${decimal(file.ino)}:${decimal(file.size)}`
      + `:${decimal(file.mtimeNs)}:${decimal(file.ctimeNs)}`,
    ];
    for (const path of watch.others) {
      checkWindow();
      try {
        const state = await fs.lstat(path);
        if (state.kind !== "directory") refuse("config-path-unproven");
        if ((await realPathOf(fs, path)) !== path) refuse("config-path-unproven");
        parts.push(`${state.kind}:${decimal(state.dev)}:${decimal(state.ino)}:${decimal(state.birthtimeNs)}`
          + `:${decimal(state.mtimeNs)}:${decimal(state.ctimeNs)}`);
      } catch (error) {
        if (error instanceof Refusal) throw error;
        if (errnoOf(error) !== "ENOENT") return undefined;
        parts.push("absent");
      }
    }
    return Object.freeze({ stamp: parts.join("|"), chain: proven.facts, file });
  } catch (error) {
    if (error instanceof Refusal) throw error;
    return undefined;
  }
}

/* ------------------------------------------------------------ leg runner */

type Leg = "version" | "inventory";

const LEG_TIMEOUT: Readonly<Record<Leg, WindowsClaudeDaemonUnavailableReason>> = Object.freeze({
  version: "version-timeout",
  inventory: "inventory-timeout",
});

const LEG_LAUNCH_UNVERIFIED: Readonly<Record<Leg, WindowsClaudeDaemonUnavailableReason>> = Object.freeze({
  version: "version-launch-unverified",
  inventory: "inventory-launch-unverified",
});

const LEG_TEARDOWN: Readonly<Record<Leg, WindowsClaudeDaemonUnavailableReason>> = Object.freeze({
  version: "version-teardown-unproven",
  inventory: "inventory-teardown-unproven",
});

const LEG_FAILURE: Readonly<Record<Leg, Readonly<Record<Exclude<WindowsDirectVersionRunKind, "completed">, WindowsClaudeDaemonUnavailableReason>>>> = {
  version: {
    timeout: "version-timeout",
    oversized: "version-oversized",
    "abnormal-exit": "version-abnormal-exit",
    "output-failed": "version-output-failed",
  },
  inventory: {
    timeout: "inventory-timeout",
    oversized: "inventory-oversized",
    "abnormal-exit": "inventory-abnormal-exit",
    "output-failed": "inventory-output-failed",
  },
};

/** A settled leg: the exact child exited cleanly, its teardown was witnessed, and its stdout is kept. */
type LegOutcome =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly reason: WindowsClaudeDaemonUnavailableReason };

/**
 * Invoke one leg through the exact-image runner and settle its answer inside
 * `cleanupDeadline`, on the caller's monotonic `now`.
 *
 * A leg that was invoked is never reported as a clean cancellation: an abort, a
 * late answer, a malformed or `unsettled` receipt, or an uncertain start all
 * become `runner-unsettled`, because this module cannot prove the child is gone.
 * Only `not-created` (the runner's own refusal before any process existed) and
 * a terminated never-resumed child are clean refusals, and only when the
 * receipt finished decoding inside `cleanupDeadline` without a cancellation.
 */
async function runLeg(
  leg: Leg,
  run: WindowsExactImageVersionRunner["run"],
  spec: WindowsExactImageRunSpec,
  bounds: WindowsDirectVersionRunBounds,
  cleanupDeadline: number,
  now: () => number,
  signal: AbortSignal | undefined,
  state: { started: boolean },
): Promise<LegOutcome> {
  return settleLeg(
    leg, () => run(spec, bounds, now), decodeWindowsDirectVersionRunReceipt, bounds, cleanupDeadline, now, signal, state, false,
  );
}

/**
 * A decoded leg receipt in the shape both exact-image contracts share, plus
 * the held-context contract's `context-lost`. A decoder returns `null` for
 * anything it does not accept exactly.
 */
type SettledLegReceipt =
  | { readonly exactChild: "not-created" | "unsettled" | "spawn-uncertain" | "terminated-before-resume" | "context-lost" }
  | {
      readonly exactChild: "exited";
      readonly descendants: string;
      readonly kind: WindowsDirectVersionRunKind;
      readonly stdout: string;
      readonly outputBytes: number;
      readonly captureCompletedAt: number;
    };

/**
 * The one settlement rule for a leg, whichever exact-image contract started
 * it (see {@linkcode runLeg}). `invoke` hands the leg to its runner exactly
 * once; `decode` is that contract's own receipt decoder (plus, for the held
 * context, the spec's held-object count), run only inside the cleanup budget.
 *
 * With `captureBeforeReceipt` (the held-context contract), an exited receipt
 * must also report a capture instant no later than the moment its answer won
 * the race on the shared clock: the reviewed runner derives that instant from
 * its own `close` observation, so a later one is an impossible, malformed
 * receipt and the leg is `runner-unsettled`, never evidence.
 */
async function settleLeg(
  leg: Leg,
  invoke: () => unknown,
  decode: (answer: unknown) => SettledLegReceipt | null,
  bounds: WindowsDirectVersionRunBounds,
  cleanupDeadline: number,
  now: () => number,
  signal: AbortSignal | undefined,
  state: { started: boolean },
  captureBeforeReceipt: boolean,
): Promise<LegOutcome> {
  if (isAborted(signal)) return { ok: false, reason: "aborted" };
  const startedAt = now();
  if (!(startedAt < bounds.deadline)) return { ok: false, reason: LEG_TIMEOUT[leg] };
  state.started = true;
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(invoke());
  } catch {
    // The runner reported a start this module cannot exclude.
    return { ok: false, reason: "runner-unsettled" };
  }
  let dispose = (): void => undefined;
  const expired = new Promise<"expired">((resolve) => {
    const timer = setTimeout(() => resolve("expired"), Math.max(0, cleanupDeadline - now()));
    const onAbort = (): void => resolve("expired");
    // A cancellation that lands while the leg is being handed to the runner is
    // still this leg's cancellation: the listener cannot arrive after the event.
    if (signal?.aborted === true) queueMicrotask(onAbort);
    else signal?.addEventListener("abort", onAbort, { once: true });
    dispose = () => { clearTimeout(timer); if (signal !== undefined) signal.removeEventListener("abort", onAbort); };
  });
  let answer: unknown;
  try {
    answer = await Promise.race([pending, expired]);
  } catch {
    return { ok: false, reason: "runner-unsettled" };
  } finally {
    dispose();
  }
  if (answer === "expired") {
    // The caller aborted or the window closed while the leg was in flight.
    return { ok: false, reason: "runner-unsettled" };
  }
  // Settlement is judged on both sides of the decode: reading the receipt runs
  // caller-supplied accessors that neither the timer nor the abort listener can
  // interrupt, so a receipt that only finishes decoding after the cleanup
  // budget, or after a cancellation, is not evidence — even when it says
  // `not-created` — and the leg stays `runner-unsettled`.
  const receivedAt = now();
  if (isAborted(signal) || receivedAt > cleanupDeadline) return { ok: false, reason: "runner-unsettled" };
  let receipt: SettledLegReceipt | null;
  try {
    receipt = decode(answer);
  } catch {
    receipt = null;
  }
  if (isAborted(signal) || now() > cleanupDeadline) return { ok: false, reason: "runner-unsettled" };
  if (receipt === null || receipt.exactChild === "unsettled" || receipt.exactChild === "spawn-uncertain") {
    return { ok: false, reason: "runner-unsettled" };
  }
  if (receipt.exactChild === "not-created") return { ok: false, reason: "runner-refused" };
  if (receipt.exactChild === "terminated-before-resume") {
    return { ok: false, reason: LEG_LAUNCH_UNVERIFIED[leg] };
  }
  // The child settled exactly, but the held context did not survive to the
  // after-settlement recheck: nothing it printed is evidence.
  if (receipt.exactChild === "context-lost") return { ok: false, reason: "held-context-lost" };
  if (receipt.exactChild !== "exited") return { ok: false, reason: "runner-unsettled" };
  if (captureBeforeReceipt && !(receipt.captureCompletedAt <= receivedAt)) return { ok: false, reason: "runner-unsettled" };
  // An unproven teardown outranks whatever became of the output: a leg whose
  // descendants were not witnessed is never reported as an ordinary timeout,
  // oversized result, or exit, because the process tree may still be running.
  if (receipt.descendants !== "witnessed-empty") return { ok: false, reason: LEG_TEARDOWN[leg] };
  if (receipt.kind !== "completed") return { ok: false, reason: LEG_FAILURE[leg][receipt.kind] };
  if (receipt.captureCompletedAt < startedAt || receipt.captureCompletedAt >= bounds.deadline) {
    return { ok: false, reason: LEG_TIMEOUT[leg] };
  }
  const stdoutBytes = Buffer.byteLength(receipt.stdout, "utf8");
  if (stdoutBytes > bounds.maxOutputBytes || receipt.outputBytes > bounds.maxOutputBytes) {
    return { ok: false, reason: LEG_FAILURE[leg].oversized };
  }
  if (stdoutBytes > receipt.outputBytes) return { ok: false, reason: LEG_FAILURE[leg]["output-failed"] };
  return { ok: true, stdout: receipt.stdout };
}

/**
 * Resolve one Windows inventory request. Never rejects, never spawns, and never
 * throws: every failure is a closed code, and no raw output, path, or
 * environment value ever appears in an outcome.
 */
export async function resolveWindowsNativeClaudeDaemonInventory(
  request: WindowsClaudeDaemonInventoryRequest,
): Promise<WindowsClaudeDaemonInventoryOutcome> {
  return resolveRequest(request, false);
}

/**
 * Fixture entry point: runs the whole read against an injected filesystem and
 * runner so the resolver's logic stays testable while the positive context
 * binding is missing. It refuses any request that would touch the real
 * filesystem, is never a production route, and never runs a live provider.
 */
export async function resolveWindowsNativeClaudeDaemonInventoryFixture(
  request: WindowsClaudeDaemonInventoryRequest,
): Promise<WindowsClaudeDaemonInventoryOutcome> {
  return resolveRequest(request, true);
}

async function resolveRequest(
  request: WindowsClaudeDaemonInventoryRequest,
  fixture: boolean,
): Promise<WindowsClaudeDaemonInventoryOutcome> {
  const state = { started: false };
  try {
    return await resolve(request, state, fixture);
  } catch (error) {
    if (error instanceof Refusal) return unavailable(error.reason);
    // A leg may have been invoked before an unexpected internal failure.
    return unavailable(state.started ? "runner-unsettled" : "internal-failure");
  }
}

interface BoundedWindow {
  readonly checkWindow: () => void;
  readonly observe: <T>(work: () => Promise<T>) => Promise<T>;
}

/**
 * One absolute deadline shared by every asynchronous observation of a single
 * operation: a late or cancelled answer is never evidence, and nothing runs
 * after the window closes. Once the window closes the interruption is latched,
 * so a call that arrives late — including one made by work that was already
 * in flight — is refused at its next boundary instead of continuing. `observe`
 * never leaves a timer or a listener behind.
 */
function makeWindow(deadline: number, clock: () => number, signal?: AbortSignal): BoundedWindow {
  let interruption: "timeout" | "aborted" | undefined;
  const checkWindow = (): void => {
    if (interruption !== undefined) refuse(interruption);
    if (isAborted(signal)) refuse("aborted");
    if (clock() >= deadline) refuse("timeout");
  };
  const observe = async <T>(work: () => Promise<T>): Promise<T> => {
    if (isAborted(signal)) refuse("aborted");
    checkWindow();
    let dispose = (): void => undefined;
    const interrupted = new Promise<"timeout" | "aborted">((resolve) => {
      const interrupt = (reason: "timeout" | "aborted"): void => {
        interruption ??= reason;
        resolve(interruption);
      };
      const timer = setTimeout(() => interrupt("timeout"), Math.max(0, Math.ceil(deadline - clock())));
      const onAbort = (): void => interrupt("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
      dispose = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
    });
    try {
      const observed = await Promise.race([Promise.resolve().then(work).then((value) => ({ value })), interrupted]);
      if (observed === "aborted" || isAborted(signal)) refuse("aborted");
      if (observed === "timeout" || clock() >= deadline) refuse("timeout");
      return observed.value;
    } finally {
      dispose();
    }
  };
  return { checkWindow, observe };
}

async function resolve(
  request: WindowsClaudeDaemonInventoryRequest,
  state: { started: boolean },
  fixture: boolean,
): Promise<WindowsClaudeDaemonInventoryOutcome> {
  // Every request field is read exactly once, here; nothing below rereads the
  // caller's object, so a later mutation changes no launch authority.
  const admitted = snapshotRequest(request);
  if (admitted === null) return unavailable("invalid-request");
  const { file, ancestors, identity, env, cwd, sessionId, workspace, timeoutMs, signal, fs, clock, incarnationProver } = admitted;
  if (admitted.platform !== "win32") return unavailable("unsupported-platform");
  const run = windowsExactImageRun(admitted.runner);
  if (run === null) return unavailable("runner-unavailable");

  const watch = selectWindowsClaudeDaemonConfig(env);
  if (watch === null) return unavailable("invalid-request");
  const versionEnv = buildWindowsClaudeDaemonLegEnvironment(env, "version", watch);
  const inventoryEnv = buildWindowsClaudeDaemonLegEnvironment(env, "inventory", watch);
  if (versionEnv === null || inventoryEnv === null) return unavailable("invalid-request");
  // Nothing below can prove which configuration the child actually opened, nor
  // that the requested workspace is the directory its spelling names: equal
  // metadata snapshots and an ordinal string match detect change, they do not
  // bind. Until a producer supplies that binding, the production entry point
  // refuses here — before any filesystem observation and before any runner call.
  if (!fixture || fs === productionFileSystem) return unavailable("inventory-context-unproven");

  const deadline = clock() + timeoutMs;
  const cleanupMs = WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS;
  if (isAborted(signal)) return unavailable("aborted");
  // One bounded window for every observation of this request.
  const { checkWindow, observe } = makeWindow(deadline, clock, signal);

  const before = await observe(() => observeChain(fs, ancestors, file, checkWindow));

  const imageRefusal = await proveImageInWindow(fs, file, before, identity, checkWindow, observe, cleanupMs);
  if (imageRefusal !== null) return unavailable(imageRefusal);

  // Proven context: an initialized configuration on a proven path, observed
  // before any spawn.
  const configBefore = await observe(() => observeConfig(fs, watch, checkWindow));
  if (configBefore === undefined) return unavailable("config-uninitialized");
  const checkConfig = async (): Promise<void> => {
    const again = await observe(() => observeConfig(fs, watch, checkWindow));
    if (again !== configBefore) refuse("config-mutated");
  };
  const recheckChain = async (): Promise<void> => {
    const again = await observe(() => observeChain(fs, ancestors, file, checkWindow));
    if (!unchanged(before, again)) refuse("target-changed");
  };

  const cwdIdentity = before.ancestors[before.ancestors.length - 1]!;
  const ancestorIdentities: readonly WindowsExpectedDirectory[] = Object.freeze(before.ancestors.map((facts) =>
    Object.freeze({ dev: facts.dev, ino: facts.ino, birthtimeNs: facts.birthtimeNs })));
  const specFor = (args: readonly string[], targetEnv: Readonly<Record<string, string>>): WindowsExactImageRunSpec =>
    Object.freeze({
      file,
      args,
      cwd,
      env: targetEnv,
      image: Object.freeze({
        dev: before.target.dev,
        ino: before.target.ino,
        size: before.target.size,
        mtimeNs: before.target.mtimeNs,
        ctimeNs: before.target.ctimeNs,
        birthtimeNs: before.target.birthtimeNs,
      }),
      cwdIdentity: Object.freeze({
        dev: cwdIdentity.dev, ino: cwdIdentity.ino, birthtimeNs: cwdIdentity.birthtimeNs,
      }),
      ancestorIdentities,
    });

  // Build check first: the exact image must be a stable build at or above the
  // Windows floor, and only that same image may then read the inventory.
  const versionLeg = await runLeg(
    "version",
    run,
    specFor(WINDOWS_CLAUDE_DAEMON_VERSION_ARGS, versionEnv),
    Object.freeze({
      deadline,
      cleanupMs,
      maxOutputBytes: WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
    }),
    deadline + cleanupMs,
    clock,
    signal,
    state,
  );
  if (!versionLeg.ok) return unavailable(versionLeg.reason);
  const versionMatch = WINDOWS_CLAUDE_VERSION_STDOUT.exec(versionLeg.stdout);
  const version = versionMatch?.[1];
  if (version === undefined || !isWindowsClaudeDaemonInventorySupportedVersion(version)) {
    return unavailable("unverified-build");
  }
  const image = imageEvidence(file, before.target);
  if (isAborted(signal)) return unavailable("aborted");
  await recheckChain();
  await checkConfig();

  const inventoryLeg = await runLeg(
    "inventory",
    run,
    specFor(WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS, inventoryEnv),
    Object.freeze({
      deadline,
      cleanupMs,
      maxOutputBytes: WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
    }),
    deadline + cleanupMs,
    clock,
    signal,
    state,
  );
  if (!inventoryLeg.ok) return unavailable(inventoryLeg.reason);
  if (isAborted(signal)) return unavailable("aborted");
  await recheckChain();
  await checkConfig();

  // Decide on the live clock before publishing any classification (an absence
  // is evidence too) or issuing a selection.
  if (clock() >= deadline) return unavailable("inventory-timeout");
  const classified = classifyWindowsNativeClaudeAgentsInventory(inventoryLeg.stdout, { sessionId, workspace });
  if (classified.outcome !== "exact-live-job") return classified;
  // The optional kernel-pinned identity of exactly this PID. Asked only now,
  // only about this one PID, and only against the image trusted above. An
  // unanswerable prover leaves the inventory evidence intact and the incarnation
  // unproven; a prover that finds this PID running a different image contradicts
  // the trusted image, and that selection is refused rather than issued.
  const answered: IncarnationAnswer = incarnationProver === undefined
    ? { status: "unproven" }
    : await proveIncarnation(
      incarnationProver, classified.pid, file, image, classified.startedAtMs, observe,
    );
  if (answered.status === "image-mismatch") return unavailable("incarnation-image-mismatch");
  const issuedAtMs = clock();
  const outcome: WindowsClaudeExactLiveJob = Object.freeze({
    ...classified,
    providerVersion: version,
    image,
    lifecycle: PROVEN_LIFECYCLE,
  });
  ISSUED.set(outcome, Object.freeze({
    fs,
    file,
    identity: decimalIdentity(identity),
    cwd,
    workspace,
    sessionId,
    shortId: classified.selector.value,
    providerVersion: version,
    config: watch,
    configStamp: configBefore,
    env: inventoryEnv,
    image,
    issuedAtMs,
  }));
  return outcome;
}

/* ------------------------------------------------------------ attach view */

/** The decimal form of a fingerprint, for comparing two of them exactly. */
interface DecimalIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

function decimalIdentity(identity: WindowsExecutableIdentity): DecimalIdentity {
  return {
    dev: decimal(identity.dev),
    ino: decimal(identity.ino),
    size: decimal(identity.size),
    mtimeNs: decimal(identity.mtimeNs),
    ctimeNs: decimal(identity.ctimeNs),
  };
}

/** Private custody of an issued selection: the exact launch context it was proven under. */
interface IssuedSelection {
  /** The exact filesystem seam the selection was observed through. */
  readonly fs: WindowsClaudeDaemonFileSystem;
  readonly file: string;
  readonly identity: DecimalIdentity;
  readonly cwd: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly shortId: string;
  readonly providerVersion: string;
  readonly config: WindowsClaudeDaemonConfigWatch;
  /**
   * The configuration's observed identity at issue time: the proven path chain,
   * the selected file's facts, and every watched directory's change times, in one
   * opaque stamp. Authorization is bound to this identity, never to the path
   * alone, so a replacement `.claude.json` at the same path is not the
   * configuration this selection was proven against.
   */
  readonly configStamp: string;
  readonly env: Readonly<Record<string, string>>;
  readonly image: WindowsClaudeDaemonImageEvidence;
  readonly issuedAtMs: number;
}
const ISSUED = new WeakMap<object, IssuedSelection>();

/** The expected attach command in a fixture preview; not authority to spawn. */
export interface WindowsClaudeDaemonAttachInvocation {
  /** The same executable that produced the inventory. */
  readonly file: string;
  /** Exactly `["attach", <short id>]`. */
  readonly args: readonly string[];
  /** The same working directory the inventory held. */
  readonly cwd: string;
  /** The same allowlisted environment (system locations and the configuration name only). */
  readonly env: Readonly<Record<string, string>>;
  /** The selected configuration's identity: which basis, and which paths — never its contents. */
  readonly config: WindowsClaudeDaemonConfigWatch;
  /** The exact image the selection belongs to. */
  readonly image: WindowsClaudeDaemonImageEvidence;
}

/**
 * What the caller must still be able to prove about its own launch to use an
 * issued selection: the same executable, the same verification-time
 * fingerprint, the same held cwd, the same session and workspace, the same
 * supported environment, and the same selected configuration — re-observed as
 * the very object the inventory read, not merely a path with the same spelling.
 * Every field is re-validated here with the rules the resolution used, never
 * trusted as given.
 */
export interface WindowsClaudeDaemonLaunchExpectation {
  readonly file: string;
  readonly identity: WindowsExecutableIdentity;
  readonly cwd: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly env: NodeJS.ProcessEnv;
}

export type WindowsClaudeDaemonAttachInvocationResult =
  | { readonly status: "fixture-preview"; readonly invocation: WindowsClaudeDaemonAttachInvocation }
  | { readonly status: "refused"; readonly reason: WindowsClaudeDaemonAttachRefusal };

const refused = (reason: WindowsClaudeDaemonAttachRefusal): WindowsClaudeDaemonAttachInvocationResult =>
  Object.freeze({ status: "refused", reason });

function sameDecimalIdentity(observed: WindowsExecutableIdentity, issued: DecimalIdentity): boolean {
  const current = decimalIdentity(observed);
  return current.dev === issued.dev && current.ino === issued.ino && current.size === issued.size
    && current.mtimeNs === issued.mtimeNs && current.ctimeNs === issued.ctimeNs;
}

/** Exact equality of two sanitized leg environment plans: same names, same values. */
function samePlan(observed: Readonly<Record<string, string>>, issued: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(observed);
  if (keys.length !== Object.keys(issued).length) return false;
  return keys.every((key) => issued[key] === observed[key]);
}

/** Options for using an issued selection. */
export interface WindowsClaudeDaemonSelectionOptions {
  readonly expectation: WindowsClaudeDaemonLaunchExpectation;
  readonly clock?: () => number;
  /** The same fixture filesystem the selection was observed through. */
  readonly fs?: WindowsClaudeDaemonFileSystem;
}

/**
 * The expected attach argv for an `exact-live-job` this module issued in a
 * FIXTURE run, bound to the same executable, fingerprint, held cwd, session,
 * workspace, and selected configuration, while it is at most
 * {@linkcode WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS} old. It is a preview of
 * what a real selection would run, never authority to spawn it: the evidence
 * behind a fixture selection is synthetic, so the discriminant says
 * `fixture-preview`. Any other value — including a copy of an issued outcome — is
 * refused, as is a caller whose current launch expectation no longer matches the
 * one that produced the selection, and as is re-observing the configuration
 * through any filesystem seam other than the one the selection was observed
 * through. The previewed invocation carries no secret: its environment is the
 * allowlisted plan the configuration was read with, and its configuration is
 * named by path only.
 */
type Authorization =
  | { readonly ok: true; readonly issued: IssuedSelection }
  | { readonly ok: false; readonly reason: WindowsClaudeDaemonAttachRefusal };

/**
 * The shared gate every use of an issued selection passes through: the value is
 * one this module issued, from an admitted build, with a well-formed selector;
 * it is still inside its age bound; and the caller's current launch expectation
 * re-validated here still equals the launch the inventory was proven under.
 */
async function authorize(
  selection: WindowsClaudeDaemonInventoryOutcome,
  options: WindowsClaudeDaemonSelectionOptions,
): Promise<Authorization> {
  const issued = selection !== null && typeof selection === "object" ? ISSUED.get(selection) : undefined;
  if (issued === undefined
    || !isWindowsClaudeDaemonInventorySupportedVersion(issued.providerVersion)
    || !CLAUDE_SHORT_JOB_ID.test(issued.shortId)
    || issued.image.file !== issued.file
    || issued.configStamp.length === 0) {
    return { ok: false, reason: "not-an-issued-exact-live-job" };
  }
  let expectation: WindowsClaudeDaemonLaunchExpectation | undefined;
  let now: number | null;
  const clock = options.clock ?? (() => performance.now());
  try {
    expectation = options.expectation;
    const observed = clock();
    now = typeof observed === "number" && Number.isFinite(observed) ? observed : null;
  } catch {
    return { ok: false, reason: "launch-config-changed" };
  }
  if (now === null) return { ok: false, reason: "not-an-issued-exact-live-job" };
  const age = now - issued.issuedAtMs;
  if (age < 0 || age > WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS) return { ok: false, reason: "selection-stale" };
  if (expectation === null || expectation === undefined || typeof expectation !== "object") {
    return { ok: false, reason: "launch-config-changed" };
  }
  // Re-validate every expectation input with the resolution's own rules, then
  // require exact equality with what was proven.
  const ancestors = windowsClaudeTargetAncestors(expectation.file);
  const identity = copyIdentity(expectation.identity);
  const config = selectWindowsClaudeDaemonConfig(expectation.env);
  if (ancestors === null || identity === null || config === null
    || windowsClaudeDaemonDirectoryPath(expectation.workspace) === null
    || expectation.file !== issued.file
    || expectation.cwd !== issued.cwd
    || expectation.cwd !== ancestors[ancestors.length - 1]
    || expectation.workspace !== issued.workspace
    || expectation.sessionId !== issued.sessionId
    || !sameDecimalIdentity(identity, issued.identity)
    || config.basis !== issued.config.basis
    || config.dir !== issued.config.dir
    || config.file !== issued.config.file) {
    return { ok: false, reason: "launch-config-changed" };
  }
  // The same supported-environment admission the resolution applied, compared
  // only through the sanitized plan it produces: an environment that grew a
  // refused entry, or that no longer yields the same allowlisted plan, is no
  // longer the launch this selection was proven under. No value is ever reported.
  const plan = buildWindowsClaudeDaemonLegEnvironment(expectation.env, "inventory", issued.config);
  if (plan === null || !samePlan(plan, issued.env)) return { ok: false, reason: "launch-config-changed" };
  // The configuration is re-observed as an object, inside a window that cannot
  // outlive the selection itself: an absent, replaced, reparse-reached, or
  // otherwise changed configuration invalidates the selection.
  const { checkWindow, observe } = makeWindow(issued.issuedAtMs + WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS, clock);
  try {
    // The configuration can only be re-observed through the same seam the
    // selection was proven with. Without one, nothing has shown that the
    // selected configuration is still the object that was observed, so the
    // selection is not usable.
    const observedThrough = options.fs;
    if (observedThrough !== issued.fs) {
      return { ok: false, reason: "launch-config-changed" };
    }
    const stamp = await observe(() => observeConfig(observedThrough, issued.config, checkWindow));
    if (stamp === undefined || stamp !== issued.configStamp) return { ok: false, reason: "launch-config-changed" };
  } catch (error) {
    // The window closed while the configuration was being re-observed: the
    // selection is no longer fresh enough to act on.
    if (error instanceof Refusal) return { ok: false, reason: "selection-stale" };
    return { ok: false, reason: "launch-config-changed" };
  }
  return { ok: true, issued };
}

/** Preview the expected command for a fixture selection. Never authorizes attach. */
export async function previewWindowsClaudeDaemonAttachInvocationFixture(
  selection: WindowsClaudeDaemonInventoryOutcome,
  options: WindowsClaudeDaemonSelectionOptions,
): Promise<WindowsClaudeDaemonAttachInvocationResult> {
  const authorized = await authorize(selection, options);
  if (!authorized.ok) return refused(authorized.reason);
  const { issued } = authorized;
  return Object.freeze({
    status: "fixture-preview",
    invocation: Object.freeze({
      file: issued.file,
      args: Object.freeze(["attach", issued.shortId]),
      cwd: issued.cwd,
      env: issued.env,
      config: issued.config,
      image: issued.image,
    }),
  });
}

/* --------------------------------------- process-incarnation receipt */

/** The only binding a process-incarnation receipt can claim. */
export const WINDOWS_CLAUDE_DAEMON_INCARNATION_BINDING = "kernel-process-times-and-image-name" as const;

/** A canonical positive decimal FILETIME (100-ns ticks since 1601-01-01). */
const FILETIME_DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/u;
const FILETIME_MAX = 18_446_744_073_709_551_615n;

/**
 * The shape of a positive process-incarnation fact: the kernel's own creation
 * time for one PID, plus the image fingerprint that was trusted BEFORE the
 * query. A PID alone is not an identity (Windows reuses them); a host attachment
 * terminal is not a process identity at all.
 *
 * This is the shape a future row-bound producer would fill in. Nothing in this
 * repository can produce a value of it today: a kernel observation of a PID does
 * not show that the process owns the inventory row, so no outcome ever carries
 * one, and no callback may treat this shape as issued authority. The PID the row
 * printed stays available as the provider fact it is
 * ({@linkcode WindowsClaudeExactLiveJob.pid}).
 */
export interface WindowsClaudeDaemonProcessIncarnation {
  readonly binding: typeof WINDOWS_CLAUDE_DAEMON_INCARNATION_BINDING;
  /** The PID exactly as the matched inventory row printed it. */
  readonly pid: number;
  /**
   * The kernel creation time the prover read for this PID, in FILETIME 100-ns
   * ticks, canonical decimal. Reported by a prover; never published as authority.
   */
  readonly creationTimeFiletime: string;
  /** The image the prover had to find behind that PID, as trusted before the query. */
  readonly image: WindowsClaudeDaemonImageEvidence;
}

/**
 * What the prover is asked about: one PID, the image it must be running, and
 * the start time the matched row printed for it (`undefined` when the row
 * printed none). The printed time is provider metadata, not a kernel clock.
 */
export interface WindowsClaudeDaemonIncarnationTarget {
  readonly pid: number;
  readonly file: string;
  readonly image: WindowsClaudeDaemonImageEvidence;
  readonly startedAtMs: number | undefined;
}

/**
 * The producer seam. It must open exactly `target.pid`, read the kernel
 * creation time and the native image name from the handle it opened, and return
 * `undefined` unless both are positively known. Reporting an image that is not
 * `target.image` is a contradiction about the trusted image, not a missing fact:
 * it refuses the selection. It is never given a session, a workspace, a
 * configuration, or an environment: there is nothing here to enumerate and
 * nothing to leak.
 *
 * This module ships no implementation and cannot issue a row-bound receipt.
 * A handle-based read can establish the process's own image and creation time,
 * but cannot say which conversation it owns. On a live Windows Claude job,
 * `startedAt` was later than the kernel creation time. Neither equality nor a
 * tolerance between these clocks is evidence that a process owns the row.
 */
export type WindowsClaudeDaemonIncarnationProver = (
  target: WindowsClaudeDaemonIncarnationTarget,
) => Promise<WindowsClaudeDaemonProcessIncarnation | undefined>;

function sameImageEvidence(
  observed: WindowsClaudeDaemonImageEvidence | undefined,
  trusted: WindowsClaudeDaemonImageEvidence,
): boolean {
  return observed !== undefined
    && observed.file === trusted.file
    && observed.dev === trusted.dev
    && observed.ino === trusted.ino
    && observed.size === trusted.size
    && observed.mtimeNs === trusted.mtimeNs
    && observed.ctimeNs === trusted.ctimeNs
    && observed.birthtimeNs === trusted.birthtimeNs;
}

/** A structurally valid, standalone incarnation; `undefined` for anything else. */
function standaloneIncarnation(value: unknown): WindowsClaudeDaemonProcessIncarnation | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { binding, pid, creationTimeFiletime, image } = value as Partial<WindowsClaudeDaemonProcessIncarnation>;
  if (binding !== WINDOWS_CLAUDE_DAEMON_INCARNATION_BINDING) return undefined;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (typeof creationTimeFiletime !== "string" || !FILETIME_DECIMAL.test(creationTimeFiletime)) return undefined;
  const ticks = BigInt(creationTimeFiletime);
  if (ticks <= 0n || ticks > FILETIME_MAX) return undefined;
  if (image === null || typeof image !== "object") return undefined;
  const evidence: WindowsClaudeDaemonImageEvidence = Object.freeze({
    file: image.file, dev: image.dev, ino: image.ino, size: image.size,
    mtimeNs: image.mtimeNs, ctimeNs: image.ctimeNs, birthtimeNs: image.birthtimeNs,
  });
  const fields = [evidence.dev, evidence.ino, evidence.size, evidence.mtimeNs, evidence.ctimeNs, evidence.birthtimeNs];
  if (typeof evidence.file !== "string" || evidence.file.length === 0
    || !fields.every((field) => typeof field === "string" && FILETIME_DECIMAL.test(field))) return undefined;
  return Object.freeze({ binding, pid, creationTimeFiletime, image: evidence });
}

type IncarnationAnswer =
  | { readonly status: "unproven" }
  /** The prover found this PID running an image other than the trusted one. */
  | { readonly status: "image-mismatch" };

/**
 * Ask the prover about exactly one PID, inside the one bounded window, for the
 * two things a kernel observation can say about it: which image it is running,
 * and when the kernel says it was created.
 *
 * A contradictory image is a real finding and refuses the selection. A matching
 * answer is still not a receipt: nothing here proves that the process the kernel
 * described is the one the matched row is about — a row's own printed start time
 * is a provider claim about a job, not a kernel handle on a process — so every
 * matching answer leaves the incarnation explicitly unproven. No producer can
 * issue a row-bound receipt until something binds the kernel process to the row
 * itself; until then this module never publishes one, and a fixture that makes
 * the fields agree proves only that the fixture can make them agree.
 */
async function proveIncarnation(
  prover: WindowsClaudeDaemonIncarnationProver,
  pid: number,
  file: string,
  image: WindowsClaudeDaemonImageEvidence,
  startedAtMs: number | undefined,
  observe: <T>(work: () => Promise<T>) => Promise<T>,
): Promise<IncarnationAnswer> {
  const target: WindowsClaudeDaemonIncarnationTarget = Object.freeze({ pid, file, image, startedAtMs });
  let answer: unknown;
  try {
    answer = await observe(() => Promise.resolve().then(() => prover(target)).catch(() => undefined));
  } catch (error) {
    if (error instanceof Refusal) throw error;
    return { status: "unproven" };
  }
  const proven = standaloneIncarnation(answer);
  if (proven === undefined || proven.pid !== pid) return { status: "unproven" };
  if (!sameImageEvidence(proven.image, image)) return { status: "image-mismatch" };
  // A kernel observation of this PID is not proof that it owns the row.
  return { status: "unproven" };
}

export type WindowsClaudeDaemonIncarnationResult =
  /**
   * Reserved for a future row-bound producer. Nothing returns it today:
   * {@linkcode readWindowsClaudeDaemonProcessIncarnation} always refuses
   * `incarnation-unproven`, so no caller can hold a receipt as authority.
   */
  | { readonly status: "ready"; readonly incarnation: WindowsClaudeDaemonProcessIncarnation }
  | {
      readonly status: "refused";
      readonly reason: WindowsClaudeDaemonAttachRefusal | "incarnation-unproven";
    };

/**
 * The issued selection's process-incarnation receipt, for a holder that has to
 * prove its callback still belongs to the same live process across a handoff.
 * It passes the same gate as an attach invocation (issued, fresh, still the
 * caller's own launch, and still observed through the same configuration seam)
 * and refuses `incarnation-unproven`: nothing this module can obtain today binds
 * a kernel process to the matched row, so no receipt is ever published here. It
 * is deliberately not part of the attach invocation: an attachment terminal is
 * not a process identity, and a callback must not be able to mistake one for the
 * other.
 */
export async function readWindowsClaudeDaemonProcessIncarnation(
  selection: WindowsClaudeDaemonInventoryOutcome,
  options: WindowsClaudeDaemonSelectionOptions,
): Promise<WindowsClaudeDaemonIncarnationResult> {
  const authorized = await authorize(selection, options);
  if (!authorized.ok) return Object.freeze({ status: "refused", reason: authorized.reason });
  return Object.freeze({ status: "refused", reason: "incarnation-unproven" });
}

/**
 * Whether a later observation names the same process incarnation an inventory
 * issued: the same PID and the same kernel creation time behind the same image.
 * A recycled PID carries a different creation time, so equality here is what
 * distinguishes them. Pure; malformed input on either side is never equal.
 */
export function sameWindowsClaudeDaemonProcessIncarnation(observed: unknown, issued: unknown): boolean {
  const left = standaloneIncarnation(observed);
  const right = standaloneIncarnation(issued);
  if (left === undefined || right === undefined) return false;
  return left.pid === right.pid
    && left.creationTimeFiletime === right.creationTimeFiletime
    && sameImageEvidence(left.image, right.image);
}

/* --------------------------------------------- held-context observation */

/**
 * Where a held-context observation's filesystem facts came from: the
 * production native filesystem, or an injected fixture seam. Neither source
 * can issue a selection.
 */
export type WindowsClaudeHeldContextObservationSource = "native" | "fixture";

/**
 * What a held-context observation explicitly does NOT carry or prove. Every
 * value is a closed literal, so a consumer can never read one of them as a
 * grant.
 */
export interface WindowsClaudeHeldContextObservationLimits {
  /** No attach invocation, selector, or preview can be derived from it. */
  readonly attach: "not-authorized";
  /** A reported absence is not a Resume fallback. */
  readonly resumeFallback: "not-authorized";
  /** No callback, inbox, or borrowed-sender authority. */
  readonly sender: "not-authorized";
  /** The runner held the configuration; nothing shows the child opened or used it. */
  readonly childConfigUse: "unproven";
  /** Nothing shows a daemon's actual workspace is the held one. */
  readonly daemonWorkspace: "unproven";
  /** No daemon process was inspected, signalled, adopted, or owned. */
  readonly daemonProcess: "not-owned";
  /**
   * The requested and receipt-confirmed working-directory mode of both legs:
   * `image-parent` (the executable's parent, no `PWD`) or `held-workspace`
   * (the exact held workspace as cwd and as `PWD`). It describes the probe
   * children only and grants nothing.
   */
  readonly probeCwd: WindowsClaudeHeldContextCwdMode;
}

function heldObservationLimits(probeCwd: WindowsClaudeHeldContextCwdMode): WindowsClaudeHeldContextObservationLimits {
  return Object.freeze({
    attach: "not-authorized",
    resumeFallback: "not-authorized",
    sender: "not-authorized",
    childConfigUse: "unproven",
    daemonWorkspace: "unproven",
    daemonProcess: "not-owned",
    probeCwd,
  });
}

const HELD_OBSERVATION_LIMITS: Readonly<Record<WindowsClaudeHeldContextCwdMode, WindowsClaudeHeldContextObservationLimits>> = Object.freeze({
  "image-parent": heldObservationLimits("image-parent"),
  "held-workspace": heldObservationLimits("held-workspace"),
});

/**
 * What the provider printed about the exact session's row, with no short id
 * and therefore nothing an attach could be rendered from.
 */
export type WindowsClaudeHeldContextRow =
  | {
      /** The row printed a positive `pid` with a documented `status`: a provider fact, not a process proof. */
      readonly state: "process-printed";
      readonly pid: number;
      readonly providerStatus: NativeClaudeProviderStatus;
      readonly providerState: NativeClaudeProviderState;
      readonly waitingFor?: NativeClaudeProviderWaitingFor;
      readonly startedAtMs?: number;
    }
  | {
      /** No row for the session, or its exact row printed a terminal state with no process. */
      readonly state: "no-process-printed";
      readonly reason: WindowsClaudeDaemonNoLiveJobReason;
    };

/** One exact held-context observation: both legs' closed receipts and the classified row. */
export interface WindowsClaudeHeldContextInventoryObserved {
  readonly observation: "held-context-inventory";
  readonly source: WindowsClaudeHeldContextObservationSource;
  readonly authority: "none";
  readonly limits: WindowsClaudeHeldContextObservationLimits;
  readonly sessionId: string;
  readonly workspace: string;
  readonly row: WindowsClaudeHeldContextRow;
  /** The admitted Windows build the version leg of this same held image printed. */
  readonly providerVersion: string;
  readonly image: WindowsClaudeDaemonImageEvidence;
  readonly lifecycle: WindowsClaudeDaemonRunEvidence;
  /** Each leg's held-context evidence exactly as the receipt decoder returned it. */
  readonly heldContext: {
    readonly version: WindowsClaudeHeldContextEvidence;
    readonly inventory: WindowsClaudeHeldContextEvidence;
  };
}

/**
 * A held-context observation, or an unknown. The discriminant is
 * `observation`, never `outcome`: it is not a
 * {@linkcode WindowsClaudeDaemonInventoryOutcome}, it is never issued, and
 * the preview and incarnation gates refuse it. `unknown` covers every
 * missing, unsettled, malformed, late, cancelled, or stale answer: it is
 * never "stopped" and never "absent".
 */
export type WindowsClaudeHeldContextInventoryObservation =
  | WindowsClaudeHeldContextInventoryObserved
  | {
      readonly observation: "unknown";
      readonly source: WindowsClaudeHeldContextObservationSource;
      readonly authority: "none";
      readonly reason: WindowsClaudeDaemonUnavailableReason;
    };

/** One explicit held-context observation request (production native filesystem). */
export interface WindowsClaudeHeldContextInventoryRequest {
  /** The exact resolved, canonical Claude `.exe`. */
  readonly file: string;
  /** The caller's original verification-time fingerprint of `file`. */
  readonly identity: WindowsExecutableIdentity;
  /**
   * Source environment; only the allowlist plus the selected configuration
   * name is read. A `PWD` here is never read or honored in either mode.
   */
  readonly env: NodeJS.ProcessEnv;
  /** Required closed working-directory mode for both legs; there is no default. */
  readonly cwdMode: WindowsClaudeHeldContextCwdMode;
  /**
   * `image-parent`: exactly `file`'s own parent directory.
   * `held-workspace`: exactly (ordinal) `workspace`.
   */
  readonly cwd: string;
  readonly sessionId: string;
  /** The exact canonical local workspace directory. */
  readonly workspace: string;
  /**
   * One existing entry name directly inside `workspace` (a single validated
   * path component, never discovered by listing), which the runner holds so
   * the workspace stays non-empty.
   */
  readonly workspaceAnchor: string;
  /**
   * Required. The native entry accepts only a reviewed runner instance created
   * by `createWindowsClaudeHeldContextRunner` with its production defaults and
   * the host-resolved trusted PowerShell helper;
   * the fixture entry accepts any runner declaring exactly the held-context
   * binding. The version-only runner is refused by both.
   */
  readonly runner: WindowsClaudeHeldContextRunner;
  readonly signal?: AbortSignal;
  /** Whole-observation bound; positive integer, at most {@linkcode WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
}

/** The fixture twin: the same request over an injected filesystem, platform, and clock. */
export interface WindowsClaudeHeldContextInventoryFixtureRequest extends WindowsClaudeHeldContextInventoryRequest {
  /** Required: the fixture filesystem. The production filesystem is never a fixture seam. */
  readonly fs: WindowsClaudeDaemonFileSystem;
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Monotonic milliseconds; the runner's `now` and every bound use it. Defaults to `performance.now`. */
  readonly clock?: () => number;
}

interface AdmittedHeldRequest {
  readonly file: string;
  readonly ancestors: readonly string[];
  readonly identity: WindowsExecutableIdentity;
  readonly env: NodeJS.ProcessEnv;
  readonly cwdMode: WindowsClaudeHeldContextCwdMode;
  readonly cwd: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly anchorName: string;
  readonly anchorPath: string;
  readonly runner: unknown;
  readonly signal: AbortSignal | undefined;
  readonly timeoutMs: number;
  readonly fs: WindowsClaudeDaemonFileSystem;
  readonly platform: NodeJS.Platform;
  readonly clock: () => number;
}

const HELD_U64_MAX = 0xffff_ffff_ffff_ffffn;
const HELD_I64_MAX = 0x7fff_ffff_ffff_ffffn;
const HELD_FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n;

/** A volume serial, file id, or size the runner can render exactly. */
const heldU64 = (value: unknown): boolean => typeof value === "bigint" && value >= 0n && value <= HELD_U64_MAX;

/** Unix nanoseconds that convert to an exact, in-range FILETIME. */
function heldFiletime(value: unknown): boolean {
  if (typeof value !== "bigint" || value % 100n !== 0n) return false;
  const ticks = value / 100n + HELD_FILETIME_UNIX_EPOCH;
  return ticks >= 0n && ticks <= HELD_I64_MAX;
}

function heldDirectoryBounded(entry: WindowsExpectedDirectory): boolean {
  return heldU64(entry.dev) && heldU64(entry.ino) && entry.ino > 0n && heldFiletime(entry.birthtimeNs);
}

function heldFileBounded(entry: WindowsFileFacts | WindowsClaudeHeldContextRunSpec["image"]): boolean {
  return heldU64(entry.dev) && heldU64(entry.ino) && heldU64(entry.size) && entry.ino > 0n && entry.size > 0n
    && entry.ctimeNs > 0n && heldFiletime(entry.mtimeNs) && heldFiletime(entry.ctimeNs) && heldFiletime(entry.birthtimeNs);
}

/** One path component directly inside `workspace`, admitted by the runner's own rule. */
function heldAnchorPath(workspace: string, name: unknown): string | null {
  if (typeof name !== "string" || name.length === 0 || /[\\/]/u.test(name)) return null;
  const path = `${workspace}\\${name}`;
  return windowsClaudeDaemonDirectoryPath(path) === path ? path : null;
}

function snapshotHeldRequest(request: unknown, fixture: boolean): AdmittedHeldRequest | null {
  try {
    if (request === null || typeof request !== "object") return null;
    const {
      file, identity, env, cwdMode, cwd, sessionId, workspace, workspaceAnchor, runner, signal, timeoutMs, fs, platform, clock,
    } = request as Record<keyof WindowsClaudeHeldContextInventoryFixtureRequest, unknown>;
    // The production entry observes through the production native filesystem,
    // on this host's platform and monotonic clock; a request that tries to
    // inject any of them is refused rather than silently ignored. The fixture
    // entry requires its own filesystem and can never be handed the production one.
    if (fixture) {
      if (fs === undefined || fs === null || typeof fs !== "object" || fs === productionFileSystem) return null;
      if ((platform !== undefined && typeof platform !== "string") || (clock !== undefined && typeof clock !== "function")) return null;
    } else if (fs !== undefined || platform !== undefined || clock !== undefined) {
      return null;
    }
    const ancestors = windowsClaudeTargetAncestors(file);
    const identityCopy = copyIdentity(identity);
    const bound = timeoutMs ?? WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS;
    const workspacePath = windowsClaudeDaemonDirectoryPath(workspace);
    const anchorPath = workspacePath === null ? null : heldAnchorPath(workspacePath, workspaceAnchor);
    // The one directory each closed mode admits, compared ordinally: no alias, case variant, or separator variant.
    const modeCwd = ancestors === null || !isWindowsClaudeHeldContextCwdMode(cwdMode) ? null
      : cwdMode === "held-workspace" ? workspacePath : ancestors[ancestors.length - 1]!;
    if (ancestors === null || identityCopy === null || workspacePath === null || anchorPath === null
      || modeCwd === null || typeof cwd !== "string" || cwd !== modeCwd
      || !heldU64(identityCopy.dev) || !heldU64(identityCopy.ino) || !heldU64(identityCopy.size)
      || !heldFiletime(identityCopy.mtimeNs) || !heldFiletime(identityCopy.ctimeNs)
      || env === null || typeof env !== "object" || Array.isArray(env)
      || typeof sessionId !== "string" || !CLAUDE_SESSION_UUID.test(sessionId)
      || typeof bound !== "number" || !Number.isSafeInteger(bound) || bound <= 0
      || bound > WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_TIMEOUT_MS
      || (signal !== undefined && !(signal instanceof AbortSignal))) {
      return null;
    }
    return Object.freeze({
      file: file as string,
      ancestors: Object.freeze([...ancestors]),
      identity: identityCopy,
      env: env as NodeJS.ProcessEnv,
      cwdMode: cwdMode as WindowsClaudeHeldContextCwdMode,
      cwd: modeCwd,
      sessionId,
      workspace: workspacePath,
      anchorName: workspaceAnchor as string,
      anchorPath,
      runner,
      signal,
      timeoutMs: bound,
      fs: (fixture ? fs : productionFileSystem) as WindowsClaudeDaemonFileSystem,
      platform: (fixture ? platform ?? process.platform : process.platform) as NodeJS.Platform,
      clock: (fixture && clock !== undefined ? clock : () => performance.now()) as () => number,
    });
  } catch {
    // A throwing getter or proxy trap is a refusal, never an exception.
    return null;
  }
}

/**
 * Prove that the executable and every ancestor are their own canonical real
 * path, spelled exactly (ordinal) as the runner will hold them. A case-only
 * rename keeps every `lstat` identity yet changes the spelling the runner
 * binds, so identity alone is not enough. `changed` names the refusal for a
 * recheck; the first proof refuses as an untrusted path or target.
 */
async function proveCanonicalImageChain(
  fs: WindowsClaudeDaemonFileSystem,
  ancestors: readonly string[],
  file: string,
  checkWindow: () => void,
  changed?: WindowsClaudeDaemonUnavailableReason,
): Promise<void> {
  for (const path of ancestors) {
    checkWindow();
    const reason = changed ?? "untrusted-path";
    if ((await realPathOf(fs, path, reason)) !== path) refuse(reason);
  }
  checkWindow();
  const reason = changed ?? "untrusted-target";
  if ((await realPathOf(fs, file, reason)) !== file) refuse(reason);
}

/** The workspace chain and its anchor, as observed (never listed). */
interface WorkspaceObservation {
  readonly chain: readonly WindowsFileFacts[];
  readonly anchor: WindowsFileFacts;
}

/**
 * Prove the requested workspace: every component from the drive root down is
 * a real directory on one volume and its own real path, and the named anchor
 * is one existing, reparse-free file or directory directly inside it, on that
 * same volume. The runner re-proves all of it from its own held handles.
 */
async function observeWorkspace(
  fs: WindowsClaudeDaemonFileSystem,
  workspace: string,
  anchorPath: string,
  checkWindow: () => void,
): Promise<WorkspaceObservation> {
  const chain = configPathChain(workspace);
  if (chain === null) refuse("workspace-path-unproven");
  const proven = await proveConfigPath(fs, chain!, checkWindow, "workspace-path-unproven");
  checkWindow();
  let anchor: WindowsFileFacts;
  try {
    anchor = await fs.lstat(anchorPath);
  } catch {
    refuse("workspace-anchor-unproven");
  }
  if (anchor.kind !== "file" && anchor.kind !== "directory") refuse("workspace-anchor-unproven");
  if ((await realPathOf(fs, anchorPath, "workspace-anchor-unproven")) !== anchorPath) refuse("workspace-anchor-unproven");
  if (anchor.dev !== proven.dev) refuse("workspace-anchor-unproven");
  return { chain: proven.facts, anchor };
}

function sameWorkspace(before: WorkspaceObservation, after: WorkspaceObservation): boolean {
  if (before.chain.length !== after.chain.length) return false;
  for (let index = 0; index < before.chain.length; index += 1) {
    if (!sameDirectory(before.chain[index]!, after.chain[index]!)) return false;
  }
  return sameDirectory(before.anchor, after.anchor);
}

/**
 * A frozen field-by-field copy of one observation (never the seam's own
 * object), validated first: a kind outside the closed set or a non-bigint
 * number is malformed and throws, which every caller reads as unobservable
 * (never as a value that could serialize like the original stamp).
 */
function copyFacts(facts: WindowsFileFacts): WindowsFileFacts {
  const { kind, dev, ino, size, mtimeNs, ctimeNs, birthtimeNs } = facts;
  if ((kind !== "file" && kind !== "directory" && kind !== "link" && kind !== "other")
    || [dev, ino, size, mtimeNs, ctimeNs, birthtimeNs].some((value) => typeof value !== "bigint")) {
    throw new TypeError("Malformed held-context filesystem facts");
  }
  return Object.freeze({ kind, dev, ino, size, mtimeNs, ctimeNs, birthtimeNs });
}

/**
 * The held-context observation's view of a filesystem seam: every `lstat`
 * and opened-handle `stat` answer is copied, so retained baselines are the
 * values observed at that moment. `realpath` is passed through when present.
 */
function snapshottingFileSystem(source: WindowsClaudeDaemonFileSystem): WindowsClaudeDaemonFileSystem {
  const realpath = source.realpath;
  return {
    lstat: async (path) => copyFacts(await source.lstat(path)),
    ...(typeof realpath === "function" ? { realpath: (path: string) => realpath.call(source, path) } : {}),
    open: async (path) => {
      const handle = await source.open(path);
      return {
        stat: async () => copyFacts(await handle.stat()),
        read: (position, length, checkDeadline) => handle.read(position, length, checkDeadline),
        close: () => handle.close(),
      };
    },
  };
}

const directoryIdentityOf = (facts: WindowsFileFacts): WindowsExpectedDirectory =>
  Object.freeze({ dev: facts.dev, ino: facts.ino, birthtimeNs: facts.birthtimeNs });

/**
 * Observe one exact Windows inventory through the held-context runner, over
 * the production native filesystem. The answer is an authority-free
 * observation or an unknown; it is never an issued selection, never a Resume
 * fallback, and never a sender. Never rejects and never throws.
 */
export async function observeWindowsNativeClaudeHeldContextInventory(
  request: WindowsClaudeHeldContextInventoryRequest,
): Promise<WindowsClaudeHeldContextInventoryObservation> {
  return observeHeldRequest(request, false);
}

/**
 * The producer's one-shot provenance proofs: the exact retention object created
 * by one admitted native held-workspace observation, keyed by that exact frozen
 * observation object. A proof exists only between the producer's own creation
 * and its single handoff; the commitment module claims it once and can never
 * release its contents.
 */
const NATIVE_RETENTION_PROOFS = new WeakMap<object, WindowsClaudeAttachSelectorRetention>();

/**
 * Authenticate one exact producer-owned observation/retention handoff. Returns
 * only a boolean, deletes the proof on a match, and never returns the retention
 * record. A fabricated, copied, replayed, or mismatched pair is refused.
 */
export function claimWindowsNativeClaudeAttachSelectorRetention(observation: object, retention: unknown): boolean {
  const exact = NATIVE_RETENTION_PROOFS.get(observation);
  if (exact === undefined || exact !== retention) return false;
  NATIVE_RETENTION_PROOFS.delete(observation);
  return true;
}

/**
 * The fixture twin of {@linkcode observeWindowsNativeClaudeHeldContextInventory}:
 * the same machinery over an injected filesystem (required), platform, and
 * clock. It is labelled `source: "fixture"` and can issue nothing.
 */
export async function observeWindowsNativeClaudeHeldContextInventoryFixture(
  request: WindowsClaudeHeldContextInventoryFixtureRequest,
): Promise<WindowsClaudeHeldContextInventoryObservation> {
  return observeHeldRequest(request, true);
}

async function observeHeldRequest(request: unknown, fixture: boolean): Promise<WindowsClaudeHeldContextInventoryObservation> {
  const source: WindowsClaudeHeldContextObservationSource = fixture ? "fixture" : "native";
  const unknown = (reason: WindowsClaudeDaemonUnavailableReason): WindowsClaudeHeldContextInventoryObservation =>
    Object.freeze({ observation: "unknown", source, authority: "none", reason });
  const state = { started: false };
  try {
    return await observeHeld(request, fixture, source, unknown, state);
  } catch (error) {
    if (error instanceof Refusal) return unknown(error.reason);
    // A leg may have been invoked before an unexpected internal failure.
    return unknown(state.started ? "runner-unsettled" : "internal-failure");
  }
}

async function observeHeld(
  request: unknown,
  fixture: boolean,
  source: WindowsClaudeHeldContextObservationSource,
  unknown: (reason: WindowsClaudeDaemonUnavailableReason) => WindowsClaudeHeldContextInventoryObservation,
  state: { started: boolean },
): Promise<WindowsClaudeHeldContextInventoryObservation> {
  // Every request field is read exactly once, here.
  const admitted = snapshotHeldRequest(request, fixture);
  if (admitted === null) return unknown("invalid-request");
  const {
    file, ancestors, identity, env, cwdMode, cwd, sessionId, workspace, anchorName, anchorPath, timeoutMs, signal, fs: sourceFs, clock: readClock,
  } = admitted;
  // Every observed fact is copied at this boundary: a seam that reuses or later
  // mutates a stat object cannot move the baseline both legs were specified from.
  const fs = snapshottingFileSystem(sourceFs);
  // Every clock sample must be finite and nondecreasing: a reading that is not
  // cannot establish that the query is still inside its deadline.
  let lastClock = -Infinity;
  const clock = (): number => {
    const instant = readClock();
    if (typeof instant !== "number" || !Number.isFinite(instant) || instant < lastClock) {
      refuse(state.started ? "runner-unsettled" : "invalid-request");
    }
    lastClock = instant;
    return instant;
  };
  // Native evidence only from the reviewed native runner itself: a structurally
  // labelled stub could answer a well-shaped receipt without holding anything or
  // starting any child. Refused before any observation or invocation.
  if (!fixture && !isReviewedWindowsClaudeHeldContextRunner(admitted.runner)) {
    return unknown("runner-unavailable");
  }
  if (admitted.platform !== "win32") return unknown("unsupported-platform");
  // Only the held-context binding; the version-only runner and any generic runner are refused here.
  const run = windowsClaudeHeldContextRun(admitted.runner);
  if (run === null) return unknown("runner-unavailable");

  // Names first, from validated environment names only: no credential value is read.
  const watch = selectWindowsClaudeDaemonConfig(env);
  if (watch === null || watch.file !== `${watch.dir}\\${WINDOWS_CLAUDE_HELD_CONTEXT_CONFIG_BASENAME}`) {
    return unknown("invalid-request");
  }
  // The reviewed leg environment reads allowlisted names only (never the caller's PWD);
  // held-workspace adds exactly PWD = the validated workspace, from the workspace itself.
  const modeEnv = (leg: WindowsClaudeHeldContextLeg): Readonly<Record<string, string>> | null => {
    const base = buildWindowsClaudeDaemonLegEnvironment(env, leg, watch);
    return base === null || cwdMode === "image-parent" ? base : windowsClaudeHeldWorkspaceLegEnvironment(base, workspace);
  };
  const legEnv: Readonly<Record<WindowsClaudeHeldContextLeg, Readonly<Record<string, string>> | null>> = {
    version: modeEnv("version"),
    inventory: modeEnv("inventory"),
  };
  if (legEnv.version === null || legEnv.inventory === null) return unknown("invalid-request");

  const cleanupMs = WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS;
  if (isAborted(signal)) return unknown("aborted");
  const deadline = clock() + timeoutMs;
  // One bounded window for every observation and both legs.
  const { checkWindow, observe } = makeWindow(deadline, clock, signal);

  // The one original image verification snapshot both specs are built from.
  const before = await observe(() => observeChain(fs, ancestors, file, checkWindow));
  await observe(() => proveCanonicalImageChain(fs, ancestors, file, checkWindow));
  const imageRefusal = await proveImageInWindow(fs, file, before, identity, checkWindow, observe, cleanupMs);
  if (imageRefusal !== null) return unknown(imageRefusal);
  const config = await observe(() => observeConfigDetailed(fs, watch, checkWindow));
  if (config === undefined) return unknown("config-uninitialized");
  const space = await observe(() => observeWorkspace(fs, workspace, anchorPath, checkWindow));

  const image = Object.freeze({
    dev: before.target.dev,
    ino: before.target.ino,
    size: before.target.size,
    mtimeNs: before.target.mtimeNs,
    ctimeNs: before.target.ctimeNs,
    birthtimeNs: before.target.birthtimeNs,
  });
  const ancestorIdentities = Object.freeze(before.ancestors.map(directoryIdentityOf));
  const workspaceIdentities = Object.freeze(space.chain.map(directoryIdentityOf));
  const anchorIdentity = directoryIdentityOf(space.anchor);
  const configIdentities = Object.freeze(config.chain.map(directoryIdentityOf));
  const configFile = Object.freeze({
    dev: config.file.dev,
    ino: config.file.ino,
    size: config.file.size,
    mtimeNs: config.file.mtimeNs,
    ctimeNs: config.file.ctimeNs,
    birthtimeNs: config.file.birthtimeNs,
  });
  // Every value the runner must render is bounded here first: a fact it could
  // not express exactly is an unproven context, never a rounded one.
  if (!heldFileBounded(image) || !heldFileBounded(configFile) || !heldDirectoryBounded(anchorIdentity)
    || ![...ancestorIdentities, ...workspaceIdentities, ...configIdentities].every(heldDirectoryBounded)) {
    return unknown("inventory-context-unproven");
  }
  const expectedHeld = windowsClaudeHeldContextObjectCount(
    ancestorIdentities.length, workspaceIdentities.length, configIdentities.length,
  );
  const workspaceAnchor = Object.freeze({ name: anchorName, identity: anchorIdentity });
  const heldConfig = Object.freeze({
    basis: watch.basis,
    dir: watch.dir,
    file: watch.file,
    dirIdentities: configIdentities,
    fileIdentity: configFile,
  });
  const specFor = (leg: WindowsClaudeHeldContextLeg): WindowsClaudeHeldContextRunSpec => Object.freeze({
    leg,
    file,
    args: WINDOWS_CLAUDE_HELD_CONTEXT_ARGS[leg],
    cwdMode,
    cwd,
    env: legEnv[leg]!,
    verified: identity,
    image,
    ancestorIdentities,
    workspace,
    workspaceIdentities,
    workspaceAnchor,
    config: heldConfig,
  });

  const recheck = async (): Promise<void> => {
    const chain = await observe(() => observeChain(fs, ancestors, file, checkWindow));
    if (!unchanged(before, chain)) refuse("target-changed");
    await observe(() => proveCanonicalImageChain(fs, ancestors, file, checkWindow, "target-changed"));
    const again = await observe(() => observeConfigDetailed(fs, watch, checkWindow));
    // The full identity the runner bound (birth time included), not only the stamp.
    if (again === undefined || again.stamp !== config.stamp || !sameContent(again.file, config.file)) refuse("config-mutated");
    const spaceAgain = await observe(() => observeWorkspace(fs, workspace, anchorPath, checkWindow));
    if (!sameWorkspace(space, spaceAgain)) refuse("inventory-context-unproven");
  };

  const evidence: { version?: WindowsClaudeHeldContextEvidence; inventory?: WindowsClaudeHeldContextEvidence } = {};
  // The exact frozen spec each leg actually ran with (the retention pins the inventory one).
  const ranSpecs: { version?: WindowsClaudeHeldContextRunSpec; inventory?: WindowsClaudeHeldContextRunSpec } = {};
  const heldLeg = async (leg: WindowsClaudeHeldContextLeg, maxOutputBytes: number): Promise<LegOutcome> => {
    const spec = specFor(leg);
    ranSpecs[leg] = spec;
    const bounds: WindowsClaudeHeldContextRunBounds = Object.freeze({ deadline, cleanupMs, maxOutputBytes });
    let accepted: WindowsClaudeHeldContextEvidence | undefined;
    const decode = (answer: unknown): SettledLegReceipt | null => {
      const receipt = decodeWindowsClaudeHeldContextRunReceipt(answer);
      if (receipt === null || receipt.exactChild !== "exited") return receipt;
      // Only the exact closed shape for THIS spec: every held object, the requested
      // working-directory mode (never a downgrade or an upgrade), no authority.
      if (receipt.heldContext.heldObjects !== expectedHeld || receipt.heldContext.cwdMode !== cwdMode
        || receipt.heldContext.authority !== "none") return null;
      accepted = receipt.heldContext;
      return receipt;
    };
    const outcome = await settleLeg(
      leg, () => run(spec, bounds, clock, signal), decode, bounds, deadline + cleanupMs, clock, signal, state, true,
    );
    if (outcome.ok) {
      if (accepted === undefined) return { ok: false, reason: "runner-unsettled" };
      evidence[leg] = accepted;
    }
    return outcome;
  };

  // Build check first, on the exact held image; only that same image may then read the inventory.
  const versionLeg = await heldLeg("version", WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES);
  if (!versionLeg.ok) return unknown(versionLeg.reason);
  const version = WINDOWS_CLAUDE_VERSION_STDOUT.exec(versionLeg.stdout)?.[1];
  if (version === undefined || !isWindowsClaudeDaemonInventorySupportedVersion(version)) return unknown("unverified-build");
  if (isAborted(signal)) return unknown("aborted");
  await recheck();

  const inventoryLeg = await heldLeg("inventory", WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES);
  if (!inventoryLeg.ok) return unknown(inventoryLeg.reason);
  if (isAborted(signal)) return unknown("aborted");
  await recheck();

  // Decide on the live clock before publishing any classification: a late
  // answer is never evidence, including an absence.
  if (clock() >= deadline) return unknown("inventory-timeout");
  if (isAborted(signal)) return unknown("aborted");
  if (evidence.version === undefined || evidence.inventory === undefined) return unknown("runner-unsettled");
  const classified = classifyWindowsNativeClaudeAgentsInventory(inventoryLeg.stdout, { sessionId, workspace });
  if (classified.outcome === "unavailable") return unknown(classified.reason);
  const row: WindowsClaudeHeldContextRow = classified.outcome === "exact-live-job"
    ? Object.freeze({
      state: "process-printed" as const,
      pid: classified.pid,
      providerStatus: classified.providerStatus,
      providerState: classified.providerState,
      ...(classified.waitingFor === undefined ? {} : { waitingFor: classified.waitingFor }),
      ...(classified.startedAtMs === undefined ? {} : { startedAtMs: classified.startedAtMs }),
    })
    : Object.freeze({ state: "no-process-printed" as const, reason: classified.reason });
  // Parsing and classification are synchronous and may themselves cross the
  // deadline without any timer firing: sample the same clock again at publication.
  const publishedAt = clock();
  if (publishedAt >= deadline) return unknown("inventory-timeout");
  if (isAborted(signal)) return unknown("aborted");
  // Never registered as issued: the preview and incarnation gates refuse it.
  const observation: WindowsClaudeHeldContextInventoryObserved = Object.freeze({
    observation: "held-context-inventory",
    source,
    authority: "none",
    limits: HELD_OBSERVATION_LIMITS[cwdMode],
    sessionId,
    workspace,
    row,
    providerVersion: version,
    image: imageEvidence(file, before.target),
    lifecycle: PROVEN_LIFECYCLE,
    heldContext: Object.freeze({ version: evidence.version, inventory: evidence.inventory }),
  });
  // Retain the unique verified short selector in the attach-selector
  // commitment module's private state, ONLY for the native held-workspace
  // admitted mode with a live process row, so a later one-use client-attempt
  // commitment can bind it. The public observation above is unchanged and still
  // authority-free; a fixture, an image-parent run, a no-process row, and any
  // copy of this object retain nothing. There is no selector getter here.
  if (source === "native" && cwdMode === "held-workspace" && classified.outcome === "exact-live-job") {
    // The pinned context is the exact spec the accepted inventory leg ran with
    // and the runner held and rechecked: never a re-observation or a rebuild.
    const heldContext = ranSpecs.inventory;
    if (heldContext === undefined) return unknown("runner-unsettled");
    const retention: WindowsClaudeAttachSelectorRetention = Object.freeze({
      selector: classified.selector.value,
      sessionId,
      workspace,
      providerVersion: version,
      image: imageEvidence(file, before.target),
      configStamp: config.stamp,
      heldContext,
      issuedAtMs: publishedAt,
      maxAgeMs: WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS,
    });
    // The private proof authenticates this exact pair; the commitment module
    // claims it once and registers the selector in its own private state.
    NATIVE_RETENTION_PROOFS.set(observation, retention);
    await retainWindowsClaudeAttachSelector(observation, retention);
    // The private handoff yields; a late or cancelled result is not evidence.
    // The returned unknown is a different object, so it cannot reach the
    // selector registered for the (now discarded) observation above.
    if (clock() >= deadline) return unknown("inventory-timeout");
    if (isAborted(signal)) return unknown("aborted");
  }
  return observation;
}
