/**
 * #912: the inert coordinator that composes ONE genuine native held-workspace
 * observation, the exact saved private route, and the one-use selector
 * commitment into a fully validated held attach-client attempt — and then
 * refuses to dispatch it, because no private interactive transport has yet
 * been bound to the real held Claude context.
 *
 * ## Dispatch blocker (why this coordinator never starts a client)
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
 * The private interactive ConPTY transport proves terminal separation and a
 * separate pre-resume grant for a synthetic client. It does not yet launch a
 * client from the held Claude context. This coordinator renders that context
 * without a selector, using only the fixed `attach` prefix, and discards it.
 * Keep the refusal until the native transport uses the exact pinned context,
 * consumes the selector on its authenticated private channel, and revalidates
 * the current attempt at the actual pre-resume edge. The deadline below is
 * the original inventory freshness instant, not a new transport budget.
 *
 * ## What this module does (all inert)
 *
 * 1. Admits a detached snapshot of the caller's input, refuses off Windows or
 *    for anything but the host-resolved trusted System32 PowerShell, and checks
 *    cancellation and the caller's synchronous owner veto.
 * 2. Bounds all work by the observation's REAL freshness instant
 *    (`windowsNativeClaudeAttachSelectorFreshUntil`, selector-free): an
 *    observation already stale, or without a minimum startup window left, is
 *    refused before any route read; each read's deadline is capped so it can
 *    never consume that window.
 * 3. Reads the saved route only through the bounded Windows reader
 *    (`readNativeClaudeAttachRouteWindowsBounded`): one trusted helper child per
 *    read, at most two reads (mint and commit), no probe seam, and a helper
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
 *    and refuses with `selector-transport-unavailable`.
 *
 * It writes no configuration, republishes no route, contacts no daemon, takes
 * no ownership, never stops anything, and never falls back to Resume: a
 * no-process row or an unknown observation is refused by the commitment before
 * any route read. Every refusal is a closed literal and carries no selector,
 * route, path, token, or configuration value. Every outcome after the mint is
 * final for that observation (`spent: true`).
 */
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
  /** The committed route's bootstrap generation is not the one the caller expects. */
  | "generation-mismatch"
  /** The pinned configuration selection is not the one the caller expects. */
  | "config-mismatch"
  /** The grant's pinned held context does not match its own bound facts, or the reviewed renderer refused it. */
  | "context-mismatch"
  /** Too little of the freshness window remains for a startup window. */
  | "budget"
  /**
   * Every check passed, but no private selector transport and pre-resume veto
   * exist in the held attach-client boundary (see the module header): nothing
   * is dispatched.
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

/* ----------------------------------------------------------------- helpers */

function refused(reason: WindowsClaudeHeldAttachAttemptRefusal, spent: boolean): WindowsClaudeHeldAttachAttemptResult {
  return Object.freeze({ status: "refused", reason, spent });
}

const ROUTE_UNAVAILABLE: NativeClaudeAttachRouteReadResult = Object.freeze({ status: "unavailable", reason: "unreadable" });

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Exactly `true` from the caller's veto; anything else (including a throw) is a changed owner. */
function ownerCurrent(isCurrent: () => boolean): boolean {
  try {
    return isCurrent() === true;
  } catch {
    return false;
  }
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

/**
 * Validate one genuine native held-workspace observation into a held
 * attach-client attempt and refuse to dispatch it (see the module header).
 * Never throws, never rejects, and never starts anything.
 */
export async function attemptWindowsClaudeHeldAttachClient(
  input: WindowsClaudeHeldAttachAttemptInput,
): Promise<WindowsClaudeHeldAttachAttemptResult> {
  let spent = false;
  try {
    const admitted = admit(input);
    if (admitted === null) return refused("invalid-input", false);
    if (process.platform !== "win32" || admitted.powershellPath !== resolveTrustedSystemPowerShell()) {
      return refused("unsupported-platform", false);
    }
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

    // Each read is capped so it can never consume the startup window.
    let reads = 0;
    const readRoute: WindowsClaudeAttachSelectorRouteReader = async (launchId) => {
      reads += 1;
      if (reads > WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MAX_ROUTE_READS || launchId !== target.launchId) return ROUTE_UNAVAILABLE;
      if (freshUntil === undefined || aborted(signal)) return ROUTE_UNAVAILABLE;
      const cap = Math.floor(freshUntil - WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS - performance.now());
      if (cap < 1) return ROUTE_UNAVAILABLE;
      const read = await readNativeClaudeAttachRouteWindowsBounded(admitted.seedPath, {
        deadlineMs: Math.min(NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS, cap),
        powershellPath: admitted.powershellPath,
        helperEnvironment,
      });
      return read.status === "loaded" ? Object.freeze({ status: "loaded", route: read.route }) : ROUTE_UNAVAILABLE;
    };

    const minted = await mintWindowsNativeClaudeAttachSelectorCommitment({ observation: admitted.observation, target, readRoute });
    // Only an earlier mint from this exact observation spent it; every other mint refusal left it unminted.
    if (minted.status !== "minted") return refused(minted.reason, minted.reason === "already-minted");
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
    // The private interactive transport still lacks a bound held Claude client.
    return refused("selector-transport-unavailable", spent);
  } catch {
    return refused("invalid-input", spent);
  }
}
