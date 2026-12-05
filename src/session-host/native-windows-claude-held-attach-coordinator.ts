/**
 * #912: the inert coordinator that composes ONE genuine native held-workspace
 * observation, the exact saved private route, and the one-use selector
 * commitment into a fully validated held attach-client attempt. Its existing
 * entry, {@linkcode attemptWindowsClaudeHeldAttachClient}, then refuses to
 * dispatch it; a separate explicit internal entry (last section below) hands
 * the issued grant to the separately reviewed private ConPTY adapter. No
 * product module imports either entry.
 *
 * ## Dispatch blocker (why the refusal-only entry never starts a client)
 *
 * The landed held attach-client boundary
 * (`native-windows-claude-held-context-attach-client`) renders the selector
 * into its wrapper source, which travels deflated in the wrapper's
 * `-EncodedCommand` argument. The caller's pseudoconsole spawn adapter therefore
 * receives it, and the selector is recoverable from the wrapper's own command
 * line by any process that can read it. That boundary also has no input
 * channel between client creation and resume, so a cancellation that arrives
 * during the wrapper's startup cannot veto a still-suspended client. The
 * reviewed contract forbids passing a raw or recoverable selector outside the
 * private commit and requires the caller's veto and cancellation through the
 * actual resume cutoff, so this coordinator stops at the handoff with the
 * closed refusal `selector-transport-unavailable` after every other check
 * passed. It never calls the launch boundary, never spawns, and never opens a
 * terminal.
 *
 * The refusal-only entry renders that context without a selector, using only
 * the fixed `attach` prefix, and discards it; it keeps the refusal for every
 * existing caller. The private held ConPTY adapter
 * (`native-windows-claude-held-attach-conpty`) is the reviewed transport that
 * uses the exact pinned context, consumes the selector only on its
 * authenticated private channel, and asks one final go/veto at the actual
 * pre-resume edge; only the explicit internal bridge entry composes it. The
 * deadline below is the original inventory freshness instant, not a new
 * transport budget.
 *
 * ## What this module does (shared by both entries; no product caller)
 *
 * 1. Admits a detached snapshot of the caller's input, refuses off Windows or
 *    for anything but the host-resolved trusted System32 PowerShell, reserves
 *    the exact observation (an overlapping attempt through either entry is
 *    refused `in-flight` before any veto or read, so one observation never
 *    costs more than two reads), and checks cancellation and the caller's
 *    synchronous owner veto.
 * 2. Bounds all work by the observation's REAL freshness instant
 *    (`windowsNativeClaudeAttachSelectorFreshUntil`, selector-free): an
 *    observation already stale, or without a minimum startup window left, is
 *    refused before any route read; each read's deadline is capped so it can
 *    never consume that window.
 * 3. Reads the saved route only through the bounded Windows reader
 *    (`readNativeClaudeAttachRouteWindowsBounded`): one trusted helper child per
 *    read, at most two reads (mint and commit), only of the requested launch's
 *    own seed (a seed naming another launch is refused `route-mismatch`
 *    before any read), no probe seam, and a helper
 *    environment built here from the host's own environment by the reviewed
 *    allowlist builder (never a caller-supplied one). There is no fallback to
 *    the slower store read or to any caller- or fixture-supplied route.
 * 4. Mints and commits the one-use commitment, rechecking cancellation and the
 *    owner veto after each, then compares the grant with the caller's exact
 *    tuple, expected route generation, and expected configuration selection.
 * 5. Validates the selector grammar separately. Renders the grant's pinned
 *    inventory context (no stat, re-observation, or re-derivation) through
 *    `buildWindowsClaudePrivateAttachContextSource`, without including an
 *    attach operand in the rendered data. Discards the result, and translates
 *    the freshness instant conservatively to an absolute counter deadline.
 * 6. Runs the final owner veto, then rechecks cancellation and the remaining
 *    window AFTER it (a veto that blocks past expiry or aborts cannot pass),
 *    and (the refusal-only entry) refuses with `selector-transport-unavailable`.
 *
 * It writes no configuration, republishes no route, contacts no daemon, takes
 * no ownership, never stops anything, and never falls back to Resume: a
 * no-process row or an unknown observation is refused by the commitment before
 * any route read. Every refusal is a closed literal and carries no selector,
 * route, path, token, or configuration value. Every outcome after the mint is
 * final for that observation (`spent: true`).
 *
 * ## The explicit internal bridge composition (opt-in, still inert)
 *
 * {@linkcode startWindowsClaudeHeldAttachBridge} is a SEPARATE, explicitly
 * named entry that no product module imports (only its tests call it). It runs
 * exactly the same steps 1–6 above — one shared implementation, the same two
 * bounded route reads, the same four owner vetoes and checks — and only where
 * {@linkcode attemptWindowsClaudeHeldAttachClient} refuses with
 * `selector-transport-unavailable` does it hand the ORIGINAL issued grant
 * object, privately and once, to the separately reviewed private ConPTY
 * adapter (`startWindowsClaudeHeldAttachConpty`), which claims and consumes it
 * (no copy, no replay). The refusal-only entry is unchanged and still never
 * starts anything.
 *
 * The adapter asks ONE final go/veto for the admitted suspended client. This
 * module answers it synchronously, once, from the host's synchronous
 * current-owner predicate (`isCurrent`, the explicit contract: exactly `true`
 * only while the caller's exact owner, run, slot, and route generation are
 * current; a throw, a Promise, or any other value is a changed owner), then the
 * caller's ACTUAL cancellation state (its signal and the adapter's own abort),
 * then the ORIGINAL freshness instant (the earlier of this module's translated
 * counter deadline and the adapter's own, never extended). A second ask is a
 * veto. No route is read for that decision: the two reads are the mint and the
 * commit, and nothing here claims the saved route stayed unchanged on disk
 * after them; current ownership is the host predicate's answer alone. There is
 * no third read, no fallback, no re-arm, and no second grant.
 *
 * Because this answer is synchronous and direct, the adapter asks it and
 * seals it in the SAME turn: it asks one deferred turn after the native
 * `CLIENT` report (a cancellation or ownership change already queued then runs
 * first, and the adapter re-reads the actual abort state and the cutoff before
 * asking), and writes the `GRANT` or `VETO` frame before any other code can
 * run, re-reading the abort state and the cutoff once more immediately before
 * the write. The current-owner predicate is therefore examined in the exact
 * seal turn: an ownership change that lands before it is a veto (no grant, no
 * `ResumeThread`) even without an abort, and none can land between this
 * answer and the write. The host is not required to abort on an ownership
 * change for this.
 *
 * The caller receives only a closed refusal, or the bridge's typed client
 * lifecycle: a `ready` promise that yields either an exact PTY adapter
 * (terminal data, input, resize, flow control, and `kill()` as the exact
 * detach; output that arrived before readiness is held, bounded, for the first
 * data listener) or a closed outcome, and a `settled` closed outcome (receipt kind,
 * Node decision, and whether a native resume was recorded). It never exposes
 * the grant, the selector, a route, a path, a token, the native launch receipt
 * (process ids, creation times, or counter stamps), or the settled receipt's
 * facts; it grants no sender authority and never stops a daemon.
 */
import { win32 } from "node:path";
import { performance } from "node:perf_hooks";

import {
  NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS,
  readNativeClaudeAttachRouteWindowsBounded,
} from "./native-claude-attach-route-windows-reader";
import type { NativeClaudeAttachRouteReadResult } from "./native-claude-attach-routing-store";
import {
  consumeWindowsNativeClaudeAttachSelectorCommitment,
  mintWindowsNativeClaudeAttachSelectorCommitment,
  windowsNativeClaudeAttachSelectorFreshUntil,
  type WindowsClaudeAttachClientAttemptGrant,
  type WindowsClaudeAttachSelectorCommitmentReason,
  type WindowsClaudeAttachSelectorCommitmentTarget,
  type WindowsClaudeAttachSelectorRouteReader,
} from "./native-windows-claude-attach-selector-commitment";
import {
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_PRE_READY_MAX,
  startWindowsClaudeHeldAttachConpty,
  windowsClaudeHeldAttachConptyResizePayload,
  type WindowsClaudeHeldAttachConptyBridge,
  type WindowsClaudeHeldAttachConptyKind,
  type WindowsClaudeHeldAttachConptyNodeDecision,
  type WindowsClaudeHeldAttachConptyOwner,
  type WindowsClaudeHeldAttachConptyPty,
  type WindowsClaudeHeldAttachConptyReady,
  type WindowsClaudeHeldAttachConptyReceipt,
} from "./native-windows-claude-held-attach-conpty";
import {
  WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_MAX_STARTUP_MS,
  buildWindowsClaudePrivateAttachContextSource,
} from "./native-windows-claude-held-context-attach-client";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS,
  type WindowsClaudeHeldConfigSpec,
  type WindowsClaudeHeldContextRunSpec,
} from "./native-windows-claude-held-context-contract";
import { CLAUDE_SHORT_JOB_ID } from "./native-claude-agents-inventory-rows";
import { buildWindowsClaudeCustodySupervisorEnvironment } from "./native-windows-claude-host-composition";
import { buildWindowsClaudeVersionRunnerHelperEnvironment } from "./native-windows-claude-version-runner";
import { resolveTrustedSystemPowerShell } from "./network/peer-state-windows-permissions";

/* --------------------------------------------------------------- constants */

/**
 * Smallest startup window (wrapper start through client resume) that must
 * remain inside the observation's freshness after every check. Route reads are
 * capped so they never consume it; less than this left is refused (`budget`).
 */
export const WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS = 1_500;

/** Route reads this coordinator performs per attempt: the commitment's mint read and its commit read. */
export const WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MAX_ROUTE_READS = 2;

/* ------------------------------------------------------------------- types */

/** Closed refusal reasons. None carries a selector, route, path, token, or configuration value. */
export type WindowsClaudeHeldAttachAttemptRefusal =
  /** A commitment refusal (mint or commit), passed through unchanged. */
  | WindowsClaudeAttachSelectorCommitmentReason
  /** Not a Windows host, or the trusted System32 PowerShell is not the one supplied. */
  | "unsupported-platform"
  /** The caller's synchronous owner veto did not answer exactly `true`. */
  | "owner-changed"
  /** The caller's signal was aborted. */
  | "aborted"
  /** Another attempt for this exact observation (through either entry) is still in progress; refused without I/O. */
  | "in-flight"
  /** The committed route's bootstrap generation is not the one the caller expects. */
  | "generation-mismatch"
  /** The pinned configuration selection is not the one the caller expects. */
  | "config-mismatch"
  /** The grant's pinned held context does not match its own bound facts, or the reviewed renderer refused it. */
  | "context-mismatch"
  /** Too little of the freshness window remains for a startup window. */
  | "budget"
  /**
   * Every check passed, and the refusal-only entry never dispatches (the held
   * attach-client boundary has no private selector transport or pre-resume
   * veto; see the module header). Never returned by the explicit bridge entry.
   */
  | "selector-transport-unavailable";

/** The exact saved private route source: the bounded Windows reader's seed for this launch. */
export interface WindowsClaudeHeldAttachRouteSource {
  /** The exact store seed path for the target's launch reference (the reader binds the route to it). */
  readonly seedPath: string;
}

/** The caller's expectations about its own current owner, compared after the commit. */
export interface WindowsClaudeHeldAttachExpectation {
  /** The exact host bootstrap generation the caller's current route names. */
  readonly bootstrapGeneration: string;
  /** The exact configuration selection this slot launches with. */
  readonly config: { readonly basis: WindowsClaudeHeldConfigSpec["basis"]; readonly dir: string };
}

export interface WindowsClaudeHeldAttachAttemptInput {
  /** The genuine native held-workspace observation (only its private retention is used). */
  readonly observation: unknown;
  /** The exact tuple this launch's attempt presents. */
  readonly target: WindowsClaudeAttachSelectorCommitmentTarget;
  readonly expected: WindowsClaudeHeldAttachExpectation;
  readonly route: WindowsClaudeHeldAttachRouteSource;
  /** Synchronous owner veto: exactly `true` while the caller's run, slot, and route generation are current. */
  readonly isCurrent: () => boolean;
  readonly signal?: AbortSignal;
  /** The host-resolved trusted System32 Windows PowerShell 5.1 (reader helper and renderer). */
  readonly powershellPath: string;
}

/** Nothing is ever started. `spent` is true once the observation's one commitment was minted. */
export type WindowsClaudeHeldAttachAttemptResult = {
  readonly status: "refused";
  readonly reason: WindowsClaudeHeldAttachAttemptRefusal;
  readonly spent: boolean;
};

/**
 * The explicit internal bridge entry's input: exactly the attempt's fields
 * plus an optional initial terminal size. No owner callback, progress hook,
 * grant, selector, route value, or helper environment is accepted.
 */
export interface WindowsClaudeHeldAttachBridgeInput extends WindowsClaudeHeldAttachAttemptInput {
  readonly cols?: number;
  readonly rows?: number;
}

/** The closed lifecycle outcome of one bridged attempt (no receipt facts, process ids, or timing). */
export interface WindowsClaudeHeldAttachBridgeOutcome {
  readonly kind: WindowsClaudeHeldAttachConptyKind;
  readonly decision: WindowsClaudeHeldAttachConptyNodeDecision;
  /** Whether the settled native record states a resume of the held client. */
  readonly resumed: boolean;
}

/** The exact client PTY of a resumed bridge. `kill()` is the exact detach; there is no process id. */
export interface WindowsClaudeHeldAttachBridgePty {
  readonly cols: number;
  readonly rows: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string | Buffer): void;
  resize(columns: number, rows: number): void;
  kill(): void;
  pause(): void;
  resume(): void;
  readonly pendingTerminalBytes: number;
  readonly settled: Promise<WindowsClaudeHeldAttachBridgeOutcome>;
}

export type WindowsClaudeHeldAttachBridgeReady =
  | { readonly kind: "resumed"; readonly pty: WindowsClaudeHeldAttachBridgePty }
  | { readonly kind: "unavailable"; readonly outcome: WindowsClaudeHeldAttachBridgeOutcome };

/**
 * A closed refusal before the adapter started (never `selector-transport-unavailable`), or the started
 * bridge's typed lifecycle. A started bridge has consumed the observation's commitment and the grant.
 */
export type WindowsClaudeHeldAttachBridgeResult =
  | WindowsClaudeHeldAttachAttemptResult
  | {
    readonly status: "bridged";
    readonly spent: true;
    readonly ready: Promise<WindowsClaudeHeldAttachBridgeReady>;
    readonly settled: Promise<WindowsClaudeHeldAttachBridgeOutcome>;
  };

/* ----------------------------------------------------------------- helpers */

function refused(reason: WindowsClaudeHeldAttachAttemptRefusal, spent: boolean): WindowsClaudeHeldAttachAttemptResult {
  return Object.freeze({ status: "refused", reason, spent });
}

const ROUTE_UNAVAILABLE: NativeClaudeAttachRouteReadResult = Object.freeze({ status: "unavailable", reason: "unreadable" });

/** A well-formed store seed file name (the bounded reader takes its launch from exactly this name). */
const SEED_FILE_NAME = /^[0-9a-f]{32}\.seed\.json$/u;

/**
 * Whether the seed path names a DIFFERENT launch than `launchId`. The bounded
 * reader derives the launch it reads from the seed's file name, not from the
 * requested launch, so this is checked lexically before any read. A malformed
 * seed path is left to the reader's own exact-chain refusal.
 */
function seedNamesOtherLaunch(seedPath: string, launchId: string): boolean {
  const name = win32.basename(seedPath);
  return SEED_FILE_NAME.test(name) && name !== `${launchId}.seed.json`;
}

/**
 * Observations with an attempt in progress through EITHER entry, by exact
 * object identity (as the commitment keys them). The commitment marks an
 * observation minted only after its first route read, so without this an
 * overlapping attempt could start a second mint read and the winner's commit
 * read would make three. Reserved before the first check, released when the
 * shared preparation returns (by then a minted observation is refused by the
 * commitment itself without I/O, and a pre-mint refusal leaves it unspent).
 */
const IN_FLIGHT_OBSERVATIONS = new WeakSet<object>();

/** Bounded route reads this module has issued in this process (diagnostic only). */
let routeReadsIssued = 0;

/** @internal Test observability only: the bounded route reads this module has issued in this process. */
export function windowsClaudeHeldAttachCoordinatorRouteReadsIssued(): number {
  return routeReadsIssued;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const promiseThen = Promise.prototype.then;
const ignoreRejection = (): void => undefined;

/**
 * Exactly `true` from the caller's synchronous veto; anything else (including
 * a throw or a Promise) is a changed owner. An accidentally returned native
 * Promise is never awaited and its value never used; it only gets a rejection
 * handler, so its rejection cannot crash the process before an owned client
 * reaches verified settlement.
 */
function ownerCurrent(isCurrent: () => boolean): boolean {
  let answer: unknown;
  try {
    answer = isCurrent();
  } catch {
    return false;
  }
  if (answer === true) return true;
  if (answer !== null && typeof answer === "object") {
    // The captured native `then` brand-checks: anything but a genuine Promise throws here and is simply a veto.
    try { Reflect.apply(promiseThen, answer, [undefined, ignoreRejection]); } catch { /* not a native Promise */ }
  }
  return false;
}

function aborted(signal: AbortSignal | undefined): boolean {
  try {
    return signal !== undefined && signal.aborted;
  } catch {
    return true;
  }
}

/** Own keys exactly `allowed` (no extra field is ever silently ignored). */
function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

interface AdmittedInput {
  readonly observation: object;
  readonly target: WindowsClaudeAttachSelectorCommitmentTarget;
  readonly bootstrapGeneration: string;
  readonly configBasis: WindowsClaudeHeldConfigSpec["basis"];
  readonly configDir: string;
  readonly seedPath: string;
  readonly isCurrent: () => boolean;
  readonly signal: AbortSignal | undefined;
  readonly powershellPath: string;
}

/** Read every caller field exactly once into a detached snapshot, or `null`. Throws nothing. */
function admit(input: unknown): AdmittedInput | null {
  try {
    if (!isRecord(input)) return null;
    const { observation, target, expected, route, isCurrent, signal, powershellPath } = input;
    if (observation === null || typeof observation !== "object") return null;
    if (!isRecord(target) || !isRecord(expected) || !isRecord(route)) return null;
    const { launchId, workspace, slotId, providerConversationId } = target;
    if (typeof launchId !== "string" || typeof workspace !== "string" || typeof slotId !== "string"
      || typeof providerConversationId !== "string") return null;
    const { bootstrapGeneration, config } = expected;
    if (typeof bootstrapGeneration !== "string" || bootstrapGeneration.length === 0 || !isRecord(config)) return null;
    const { basis, dir } = config;
    if ((basis !== "config-dir" && basis !== "user-profile") || typeof dir !== "string" || dir.length === 0) return null;
    // Exactly the seed: a caller-supplied helper environment (or anything else) is refused, never forwarded.
    if (!exactKeys(route, ["seedPath"])) return null;
    const { seedPath } = route;
    if (typeof seedPath !== "string" || seedPath.length === 0) return null;
    if (typeof isCurrent !== "function") return null;
    if (signal !== undefined && !(signal instanceof AbortSignal)) return null;
    if (typeof powershellPath !== "string" || powershellPath.length === 0) return null;
    return Object.freeze({
      observation,
      target: Object.freeze({ launchId, workspace, slotId, providerConversationId }),
      bootstrapGeneration,
      configBasis: basis,
      configDir: dir,
      seedPath,
      isCurrent: isCurrent as () => boolean,
      signal: signal as AbortSignal | undefined,
      powershellPath,
    });
  } catch {
    return null;
  }
}

/**
 * The pinned inventory spec, only when it matches the grant's bound facts.
 * The selector is validated separately and is never passed to the renderer.
 */
function heldSpecFromGrant(grant: WindowsClaudeAttachClientAttemptGrant): WindowsClaudeHeldContextRunSpec | null {
  const held = grant.heldContext;
  if (!isRecord(held)) return null;
  const inventoryArgs = WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS;
  if (held.leg !== "inventory" || held.cwdMode !== "held-workspace") return null;
  if (!Array.isArray(held.args) || held.args.length !== inventoryArgs.length
    || inventoryArgs.some((arg, index) => held.args[index] !== arg)) return null;
  if (held.workspace !== grant.workspace || held.cwd !== grant.workspace || held.file !== grant.image.file) return null;
  const image = held.image;
  if (String(image.dev) !== grant.image.dev || String(image.ino) !== grant.image.ino || String(image.size) !== grant.image.size
    || String(image.mtimeNs) !== grant.image.mtimeNs || String(image.ctimeNs) !== grant.image.ctimeNs
    || String(image.birthtimeNs) !== grant.image.birthtimeNs) return null;
  if (typeof grant.selector !== "string" || !CLAUDE_SHORT_JOB_ID.test(grant.selector)) return null;
  return held;
}

/** The shared performance counter in milliseconds (the launch boundary's own timebase). */
const counterNowMs = (): number => Number(process.hrtime.bigint()) / 1e6;

/**
 * Translate a `performance.now` instant into the counter timebase, never later
 * than the true instant: the counter is sampled BEFORE `performance.now`, so
 * the measured offset can only be smaller than the real one.
 */
function counterDeadlineFor(freshUntilMs: number): number {
  const counterBefore = counterNowMs();
  const performanceAfter = performance.now();
  return freshUntilMs + (counterBefore - performanceAfter);
}

/* -------------------------------------------------------------- coordinator */

/** Every check passed and the startup window is still open; nothing was started. */
interface PreparedHeldAttach {
  readonly status: "prepared";
  /** The exact object the commitment issued (never copied, rendered, or returned to a caller). */
  readonly grant: WindowsClaudeAttachClientAttemptGrant;
  /** The original freshness instant on the shared counter, never later than the true instant. */
  readonly counterDeadlineMs: number;
}

/**
 * The ONE shared implementation of steps 1–6 of the module header, used by both
 * entries (admission is each entry's own). Never throws, never rejects, and
 * never starts anything: the grant is returned only after the final owner veto,
 * the cancellation recheck, and the window recheck all passed. An overlapping
 * attempt for the same observation is refused (`in-flight`) before any check,
 * owner veto, or read.
 */
async function prepareHeldAttach(admitted: AdmittedInput): Promise<PreparedHeldAttach | WindowsClaudeHeldAttachAttemptResult> {
  try {
    if (process.platform !== "win32" || admitted.powershellPath !== resolveTrustedSystemPowerShell()) {
      return refused("unsupported-platform", false);
    }
    const observation = admitted.observation;
    if (IN_FLIGHT_OBSERVATIONS.has(observation)) return refused("in-flight", false);
    IN_FLIGHT_OBSERVATIONS.add(observation);
    try {
      return await prepareReserved(admitted);
    } finally {
      IN_FLIGHT_OBSERVATIONS.delete(observation);
    }
  } catch {
    return refused("invalid-input", false);
  }
}

/** Steps 1–6 for one reserved observation (only {@linkcode prepareHeldAttach} calls this). Never throws. */
async function prepareReserved(admitted: AdmittedInput): Promise<PreparedHeldAttach | WindowsClaudeHeldAttachAttemptResult> {
  let spent = false;
  try {
    const { target, isCurrent, signal } = admitted;
    if (aborted(signal)) return refused("aborted", false);
    if (!ownerCurrent(isCurrent)) return refused("owner-changed", false);

    // The observation's REAL freshness instant (selector-free). Without one the
    // commitment refuses below before any read; with one, a stale observation or
    // one without a startup window left is refused before the first read.
    const freshUntil = windowsNativeClaudeAttachSelectorFreshUntil(admitted.observation);
    if (freshUntil !== undefined) {
      const left = freshUntil - performance.now();
      if (!(left > 0)) return refused("stale", false);
      if (left < WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS) return refused("budget", false);
    }
    // The reviewed allowlisted helper environment, from the host's own environment only.
    const helperEnvironment = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
    if (helperEnvironment === undefined) return refused("route-unavailable", false);

    // Each read is bound to the requested launch's own seed (no protected read
    // of another launch) and capped so it can never consume the startup window.
    let reads = 0;
    let routeSourceMismatch = false;
    const readRoute: WindowsClaudeAttachSelectorRouteReader = async (launchId) => {
      reads += 1;
      if (reads > WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MAX_ROUTE_READS || launchId !== target.launchId) return ROUTE_UNAVAILABLE;
      if (seedNamesOtherLaunch(admitted.seedPath, launchId)) {
        routeSourceMismatch = true;
        return ROUTE_UNAVAILABLE;
      }
      if (freshUntil === undefined || aborted(signal)) return ROUTE_UNAVAILABLE;
      const cap = Math.floor(freshUntil - WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS - performance.now());
      if (cap < 1) return ROUTE_UNAVAILABLE;
      routeReadsIssued += 1;
      const read = await readNativeClaudeAttachRouteWindowsBounded(admitted.seedPath, {
        deadlineMs: Math.min(NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS, cap),
        powershellPath: admitted.powershellPath,
        helperEnvironment,
      });
      return read.status === "loaded" ? Object.freeze({ status: "loaded", route: read.route }) : ROUTE_UNAVAILABLE;
    };

    const minted = await mintWindowsNativeClaudeAttachSelectorCommitment({ observation: admitted.observation, target, readRoute });
    // Only an earlier mint from this exact observation spent it; every other mint refusal left it unminted.
    if (minted.status !== "minted") {
      // Another launch's well-formed seed is the closed route mismatch, refused without reading it.
      return refused(routeSourceMismatch ? "route-mismatch" : minted.reason, minted.reason === "already-minted");
    }
    spent = true;
    if (aborted(signal)) return refused("aborted", spent);
    if (!ownerCurrent(isCurrent)) return refused("owner-changed", spent);

    const committed = await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: minted.token });
    if (committed.status !== "committed") return refused(committed.reason, spent);
    const grant = committed.grant;
    if (aborted(signal)) return refused("aborted", spent);
    if (!ownerCurrent(isCurrent)) return refused("owner-changed", spent);
    if (grant.authority !== "client-attempt-only" || grant.launchId !== target.launchId || grant.slotId !== target.slotId
      || grant.sessionId !== target.providerConversationId || grant.workspace !== target.workspace) {
      return refused("context-mismatch", spent);
    }
    if (grant.bootstrapGeneration !== admitted.bootstrapGeneration) return refused("generation-mismatch", spent);
    if (grant.heldContext.config.basis !== admitted.configBasis || grant.heldContext.config.dir !== admitted.configDir) {
      return refused("config-mismatch", spent);
    }
    const spec = heldSpecFromGrant(grant);
    if (spec === null) return refused("context-mismatch", spent);

    // One absolute deadline on the launch boundary's own counter, never later
    // than the observation's freshness instant; a later sample cannot extend it.
    const freshUntilMs = grant.freshUntilMs;
    if (typeof freshUntilMs !== "number" || !Number.isFinite(freshUntilMs)) return refused("budget", spent);
    const counterDeadlineMs = counterDeadlineFor(freshUntilMs);
    const windowLeft = (): number => counterDeadlineMs - counterNowMs();
    if (!(windowLeft() >= WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS)
      || windowLeft() > WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_MAX_STARTUP_MS) return refused("budget", spent);
    // Keep the old wrapper's helper-profile admission, but never render an
    // encoded diagnostic command containing the selector on this path.
    try {
      const context = buildWindowsClaudePrivateAttachContextSource(spec);
      buildWindowsClaudeVersionRunnerHelperEnvironment(spec.env, process.env.USERPROFILE ?? "");
      if (context.cwd !== target.workspace) return refused("context-mismatch", spent);
    } catch {
      return refused("context-mismatch", spent);
    }

    // Final owner veto, then cancellation and the absolute window AFTER it: a
    // veto that aborts, or blocks past expiry and then answers true, cannot pass.
    if (!ownerCurrent(isCurrent)) return refused("owner-changed", spent);
    if (aborted(signal)) return refused("aborted", spent);
    if (!(windowLeft() >= WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS)) return refused("budget", spent);
    return Object.freeze({ status: "prepared", grant, counterDeadlineMs });
  } catch {
    return refused("invalid-input", spent);
  }
}

/**
 * Validate one genuine native held-workspace observation into a held
 * attach-client attempt and refuse to dispatch it (see the module header).
 * Never throws, never rejects, and never starts anything.
 */
export async function attemptWindowsClaudeHeldAttachClient(
  input: WindowsClaudeHeldAttachAttemptInput,
): Promise<WindowsClaudeHeldAttachAttemptResult> {
  try {
    const admitted = admit(input);
    if (admitted === null) return refused("invalid-input", false);
    const prepared = await prepareHeldAttach(admitted);
    if (prepared.status !== "prepared") return prepared;
    // This entry never dispatches: the issued grant is dropped unclaimed here.
    return refused("selector-transport-unavailable", true);
  } catch {
    return refused("invalid-input", false);
  }
}

/* ----------------------------------------------------- explicit bridge entry */

const BRIDGE_INPUT_KEYS: readonly string[] = Object.freeze([
  "observation", "target", "expected", "route", "isCurrent", "signal", "powershellPath", "cols", "rows",
]);

/** The attempt admission plus the optional terminal size; any other own key is refused. Throws nothing. */
function admitBridge(input: unknown): { readonly core: AdmittedInput; readonly size?: { readonly cols: number; readonly rows: number } } | null {
  try {
    if (!isRecord(input) || Object.keys(input).some((key) => !BRIDGE_INPUT_KEYS.includes(key))) return null;
    const { cols, rows } = input;
    let size: { readonly cols: number; readonly rows: number } | undefined;
    if (cols !== undefined || rows !== undefined) {
      if (typeof cols !== "number" || typeof rows !== "number") return null;
      // The adapter's own size grammar, checked before any read so a bad size never spends the commitment.
      windowsClaudeHeldAttachConptyResizePayload(cols, rows);
      size = Object.freeze({ cols, rows });
    }
    const core = admit(input);
    if (core === null) return null;
    return Object.freeze(size === undefined ? { core } : { core, size });
  } catch {
    return null;
  }
}

/**
 * The adapter's ONE final go/veto for the admitted suspended client, answered
 * synchronously and once: the host's synchronous current-owner predicate
 * first, then the actual cancellation state, then the ORIGINAL freshness
 * instant (the earlier of this module's and the adapter's translated cutoff).
 * A second ask, a malformed report, or any throw is a veto. No route is read.
 */
function finalOwnerDecision(admitted: AdmittedInput, counterDeadlineMs: number): WindowsClaudeHeldAttachConptyOwner {
  let asked = false;
  return (report, control) => {
    if (asked) return "veto";
    asked = true;
    try {
      const adapterDeadlineMs = report.deadlineCounterMs;
      if (typeof adapterDeadlineMs !== "number" || !Number.isFinite(adapterDeadlineMs)) return "veto";
      const cutoffMs = Math.min(counterDeadlineMs, adapterDeadlineMs);
      if (!ownerCurrent(admitted.isCurrent)) return "veto";
      if (aborted(admitted.signal) || aborted(control.signal)) return "veto";
      return counterNowMs() < cutoffMs ? "grant" : "veto";
    } catch {
      return "veto";
    }
  };
}

const OUTCOME_UNCERTAIN: WindowsClaudeHeldAttachBridgeOutcome = Object.freeze({ kind: "uncertain", decision: "none", resumed: false });

/** Only the closed kind, the Node decision, and whether a resume was recorded; no facts, ids, or timing. */
function outcomeOf(receipt: WindowsClaudeHeldAttachConptyReceipt): WindowsClaudeHeldAttachBridgeOutcome {
  try {
    return Object.freeze({ kind: receipt.kind, decision: receipt.decision, resumed: receipt.facts.resumed === "1" });
  } catch {
    return OUTCOME_UNCERTAIN;
  }
}

/**
 * The exact client PTY without its process id or receipt: every method
 * delegates to the adapter's own, except terminal data, which goes through a
 * bounded startup handoff.
 *
 * The adapter resolves readiness and only then (one microtask later) drains
 * the already guarded output that arrived before readiness to the listeners it
 * has at that moment. Mapping readiness adds a hop, so a caller subscribing
 * right after awaiting this module's `ready` would subscribe after that drain.
 * This wrapper therefore subscribes to the adapter PTY synchronously while
 * readiness is being mapped (before the drain runs), holds everything that
 * arrives until the FIRST caller data listener subscribes, hands it that
 * output in order, and then streams live. More than the adapter's own
 * pre-ready bound held without a listener fails closed: the held output is
 * dropped, nothing more is delivered, and the session is detached exactly.
 */
function exactPty(pty: WindowsClaudeHeldAttachConptyPty, settled: Promise<WindowsClaudeHeldAttachBridgeOutcome>): WindowsClaudeHeldAttachBridgePty {
  const listeners = new Set<(data: string) => void>();
  let held: string[] | undefined = [];
  let heldBytes = 0;
  let overflowed = false;
  pty.onData((text) => {
    if (overflowed) return;
    if (held !== undefined) {
      heldBytes += Buffer.byteLength(text, "utf8");
      if (heldBytes > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_PRE_READY_MAX) {
        held = undefined;
        overflowed = true;
        pty.kill();
        return;
      }
      held.push(text);
      return;
    }
    for (const listener of [...listeners]) {
      try { listener(text); } catch { /* listener only */ }
    }
  });
  const onData = (listener: (data: string) => void): { dispose(): void } => {
    listeners.add(listener);
    const startup = held;
    if (startup !== undefined) {
      held = undefined;
      heldBytes = 0;
      for (const text of startup) {
        try { listener(text); } catch { /* listener only */ }
      }
    }
    return { dispose: () => { listeners.delete(listener); } };
  };
  return Object.freeze({
    get cols(): number { return pty.cols; },
    get rows(): number { return pty.rows; },
    onData,
    onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => pty.onExit(listener),
    write: (data: string | Buffer): void => { pty.write(data); },
    resize: (columns: number, rows: number): void => { pty.resize(columns, rows); },
    kill: (): void => { pty.kill(); },
    pause: (): void => { pty.pause(); },
    resume: (): void => { pty.resume(); },
    get pendingTerminalBytes(): number { return pty.pendingTerminalBytes; },
    settled,
  });
}

function readyOf(ready: WindowsClaudeHeldAttachConptyReady, settled: Promise<WindowsClaudeHeldAttachBridgeOutcome>): WindowsClaudeHeldAttachBridgeReady {
  return ready.kind === "resumed"
    ? Object.freeze({ kind: "resumed", pty: exactPty(ready.pty, settled) })
    : Object.freeze({ kind: "unavailable", outcome: outcomeOf(ready.receipt) });
}

/**
 * @internal The typed lifecycle of one started adapter bridge (exported only for
 * the deterministic startup-handoff test; it confers nothing the bridge's holder
 * lacks). The readiness mapping is attached here, synchronously, so it runs
 * before the adapter's pre-ready drain (see {@linkcode exactPty}).
 */
export function windowsClaudeHeldAttachBridgeLifecycle(bridge: WindowsClaudeHeldAttachConptyBridge): {
  readonly ready: Promise<WindowsClaudeHeldAttachBridgeReady>;
  readonly settled: Promise<WindowsClaudeHeldAttachBridgeOutcome>;
} {
  const settled = bridge.settled.then(outcomeOf, () => OUTCOME_UNCERTAIN);
  const ready = bridge.ready.then(
    (value) => readyOf(value, settled),
    () => Object.freeze({ kind: "unavailable" as const, outcome: OUTCOME_UNCERTAIN }),
  );
  return Object.freeze({ ready, settled });
}

/**
 * @internal The explicit, opt-in bridge composition (see the module header):
 * the same shared validation as {@linkcode attemptWindowsClaudeHeldAttachClient},
 * then the ORIGINAL issued grant is handed once to the private ConPTY adapter,
 * whose single final go/veto this module answers from the host's synchronous
 * current-owner predicate under the original freshness. Refuses (starting
 * nothing) exactly where the attempt refuses, for an unknown input key, or for
 * a malformed terminal size. Never throws or rejects; no product module calls it.
 */
export async function startWindowsClaudeHeldAttachBridge(input: WindowsClaudeHeldAttachBridgeInput): Promise<WindowsClaudeHeldAttachBridgeResult> {
  let spent = false;
  try {
    const admitted = admitBridge(input);
    if (admitted === null) return refused("invalid-input", false);
    const { core, size } = admitted;
    const prepared = await prepareHeldAttach(core);
    if (prepared.status !== "prepared") return prepared;
    spent = true;
    const { target } = core;
    const bridge = startWindowsClaudeHeldAttachConpty({
      grant: prepared.grant,
      expected: {
        launchId: target.launchId, workspace: target.workspace, slotId: target.slotId, providerConversationId: target.providerConversationId,
        bootstrapGeneration: core.bootstrapGeneration, config: { basis: core.configBasis, dir: core.configDir },
      },
      powershellPath: core.powershellPath,
      owner: finalOwnerDecision(core, prepared.counterDeadlineMs),
      ...(core.signal === undefined ? {} : { signal: core.signal }),
      ...(size === undefined ? {} : { cols: size.cols, rows: size.rows }),
    });
    const { ready, settled } = windowsClaudeHeldAttachBridgeLifecycle(bridge);
    return Object.freeze({ status: "bridged", spent: true, ready, settled });
  } catch {
    return refused("invalid-input", spent);
  }
}
