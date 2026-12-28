/**
 * The durable attach-route machinery the one-shot Claude relays share (#1408):
 * the closed route constants, the one marker rule, the one bounded read, and
 * the production reader choice. The observer relay (./native-hook-relay), the
 * review relay (./native-review-hook-relay), the MCP relay (./native-mcp-relay)
 * and the argv carrier (./native-claude-attach-route-carrier) all take the
 * spellings and bounds from here.
 *
 * This module stays a leaf. Its only static runtime import is `node:path`; the
 * carrier, the store, and the local Windows reader load lazily, and only for an
 * attempt whose marker actually needs them, so an ordinary hook child never
 * pulls the route store's module graph into a run that never consults it.
 *
 * What each relay keeps for itself: its own argv grammar, its default read
 * timeout and its timeout policy (passed in as a
 * {@link ClaudeAttachRouteReadBudget}), the re-validation of the bootstrap a
 * route carries, and what it does with a marked route it cannot use.
 */

import { isAbsolute } from "node:path";
import type { NativeClaudeAttachRoute } from "./native-claude-attach-routing-store";

/**
 * #912: the child-environment marker whose value is the EXACT path of the
 * current host's private durable attach-route file. Its presence is the hook's
 * whole opt-in, and the previous host's inline bootstrap stays in the same
 * environment unused. It carries a path only — never a token, endpoint, or
 * generation — and, like every other hook marker, the shared capability
 * sanitizer must drop it from inherited child environments (./launch) so a
 * stale value can never authenticate a later launch.
 */
export const CLAUDE_ATTACH_ROUTE_ENV = "PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE";

/**
 * #912 Windows: the argv locator. A hosted Windows provider fork does not hand
 * its child the host's per-launch environment, so the same route pointer can
 * arrive as the closed pair `--claude-attach-route <exact seed path>` in the
 * argv of the command the host generated for it. No caller chooses a flag name
 * and no second spelling exists.
 */
export const CLAUDE_ATTACH_ROUTE_ARG = "--claude-attach-route";

/**
 * #911/#912 Windows: the bounded attempt one route read gets when — and only
 * when — the pointer arrived as the closed Windows argv locator on a Windows
 * launch. The value was sized for a cold native route read measured on the
 * reviewed fixture at about 1.25–1.28 s from a fresh Node process, which the
 * hook relays' environment-marker timeouts cannot carry; the production
 * entrypoints read the exact seed through the direct local Node reader
 * (./native-claude-attach-route-windows-local-read) inside it.
 */
export const CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS = 2_200;

/** Largest route pointer a generated command may carry or a relay will read. */
export const MAX_CLAUDE_ATTACH_ROUTE_PATH_BYTES = 4096;

/** Control characters and the line separators a shell or provider could split on. */
export const CLAUDE_ATTACH_ROUTE_DISALLOWED_CHARACTERS = /[\u0000-\u001f\u007f\u2028\u2029]/u;

/**
 * #911/#912: which closed channel named the pointer, and the whole-millisecond
 * budget this one read must finish inside. `windows-argv` is set only for the
 * closed argv locator on a Windows launch, after the carrier rule accepted it
 * and no environment marker conflicted; the per-launch environment marker is
 * always `environment`. The production entrypoint selects its reader from this
 * and nothing else, and never falls back from one reader to the other.
 */
export interface ClaudeAttachRouteReadContext {
  readonly channel: "environment" | "windows-argv";
  /** The read's bound in whole milliseconds; `0` means this read has no bound of its own. */
  readonly deadlineMs: number;
  /**
   * `windows-argv` only: the same bound as ONE absolute deadline on the
   * `performance.now()` clock, fixed before the reader is invoked (so a lazy
   * import inside the reader counts against it). The relay refuses any result
   * observed at or after it.
   */
  readonly deadlineAtMs?: number;
}

/**
 * The canonical route-reader seam: the marker's exact path in, one lane's
 * projection of a validated route or nothing out. A route the reader cannot
 * validate must come back as nothing, never as a partial record.
 */
export type ClaudeAttachRouteReader<Route> = (
  routePath: string,
  /** Always supplied by the relays; optional only so a reader may ignore it. */
  context?: ClaudeAttachRouteReadContext,
) => Route | undefined | Promise<Route | undefined>;

/** What a relay's own argv grammar says about its durable route. */
export type ClaudeAttachRouteArgv =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "path"; readonly path: string };

/** Marker state. Only the branch that reads the route ever holds its path. */
export type ClaudeAttachRouteMarker =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "path"; readonly path: string; readonly channel: ClaudeAttachRouteReadContext["channel"] };

/** Outcome of one route read, closed and path-free. */
export type ClaudeAttachRouteRead<Route> =
  | { readonly kind: "legacy" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "route"; readonly route: Route };

/** One read's timing, decided by the relay that owns the attempt. */
export interface ClaudeAttachRouteReadBudget {
  /** The read's bound; anything not above zero never expires. */
  readonly timeoutMs: number;
  /** The absolute `performance.now()` deadline at or after which a result is late. */
  readonly deadlineAtMs?: number;
  /**
   * The timer delay, sampled once the reader has been invoked, for a read that
   * must end at an absolute deadline. Without it the timer runs `timeoutMs`.
   */
  readonly timerMs?: () => number;
}

/**
 * Classifies one environment pointer value. Only the pointer's own shape is
 * checked here — absolute, bounded, control-free — because that is all this
 * side can honestly prove before handing the exact path to the canonical
 * reader, which owns the ownership, permission, regular-file, and content
 * validation.
 */
function classifyRoutePointer(value: unknown): ClaudeAttachRouteMarker {
  if (typeof value !== "string" || value.length === 0
    || Buffer.byteLength(value, "utf8") > MAX_CLAUDE_ATTACH_ROUTE_PATH_BYTES
    || !isAbsolute(value) || CLAUDE_ATTACH_ROUTE_DISALLOWED_CHARACTERS.test(value)) return { kind: "invalid" };
  return { kind: "path", path: value, channel: "environment" };
}

/**
 * The one route marker of an attempt, from the two channels a host may use.
 * They are deliberately NOT symmetric, because they are not the same channel:
 *
 * - the per-launch environment marker keeps exactly the classification it always
 *   had (absolute, bounded, control-free), so no launch that works today changes;
 * - the argv locator is the Windows fork's channel, so it is held to what that
 *   channel can carry: a Windows launch, and the store's own seed spelling,
 *   validated by the same carrier rule the host applied when it generated the
 *   command. Anything else is `invalid`: this child was marked, and a marked
 *   child with no usable route never returns to its inline bootstrap.
 *
 * At most one channel may speak for a launch: two pointers is a conflict, never
 * a precedence or a merge.
 */
export async function selectClaudeAttachRouteMarker(
  env: NodeJS.ProcessEnv,
  fromArgv: ClaudeAttachRouteArgv,
  platform: NodeJS.Platform,
): Promise<ClaudeAttachRouteMarker> {
  const fromEnvironment = env[CLAUDE_ATTACH_ROUTE_ENV];
  if (fromEnvironment === undefined) {
    if (fromArgv.kind !== "path") return { kind: fromArgv.kind };
    // Loaded only for an argv-marked call (see the module contract).
    const { resolveNativeClaudeAttachRouteCarrier } = await import("./native-claude-attach-route-carrier");
    const carrier = resolveNativeClaudeAttachRouteCarrier({ platform, attachRouteSeedPath: fromArgv.path });
    return carrier.carrier === "ready" ? { kind: "path", path: carrier.seedPath, channel: "windows-argv" } : { kind: "invalid" };
  }
  if (fromArgv.kind !== "absent") return { kind: "invalid" };
  return classifyRoutePointer(fromEnvironment);
}

/**
 * Reads the durable route behind the marker under the calling relay's budget.
 * Never throws and never leaves an unhandled rejection: every failure — an
 * unusable marker, no wired reader, a refused budget (`undefined`, so no read
 * starts), a throw, a rejection, or an expired deadline — is the closed
 * `unavailable`, which the caller reads as "marked but unusable".
 *
 * The deadline timer is deliberately NOT unref'd, unlike the relays' socket and
 * stdin timers: this read happens before any stream or socket handle exists, so
 * an async reader that never settles and holds no handle would otherwise let
 * the short-lived child exit early instead of running the deadline into its
 * closed outcome. For the review relay that would be an exit zero with NOTHING
 * written — a turn the provider could not tell apart from a quiet allow. It is
 * cleared the moment the read or the deadline wins, so it never keeps the
 * process alive past the attempt.
 */
export async function readBoundedClaudeAttachRoute<Route>(
  marker: ClaudeAttachRouteMarker,
  readRoute: ClaudeAttachRouteReader<Route> | undefined,
  budgetFor: (channel: ClaudeAttachRouteReadContext["channel"]) => ClaudeAttachRouteReadBudget | undefined,
): Promise<ClaudeAttachRouteRead<Route>> {
  if (marker.kind === "absent") return { kind: "legacy" };
  if (marker.kind !== "path" || readRoute === undefined) return { kind: "unavailable" };
  const budget = budgetFor(marker.channel);
  if (budget === undefined) return { kind: "unavailable" };
  const { timeoutMs, deadlineAtMs } = budget;
  let pending: Promise<Route | undefined>;
  try {
    pending = Promise.resolve(readRoute(marker.path, {
      channel: marker.channel,
      deadlineMs: timeoutMs > 0 ? Math.floor(timeoutMs) : 0,
      ...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
    }));
  } catch {
    return { kind: "unavailable" };
  }
  // A rejection that lands after the deadline already won is still handled.
  pending = pending.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  try {
    const route = timeoutMs > 0
      ? await Promise.race([
        pending,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), budget.timerMs?.() ?? timeoutMs);
        }),
      ])
      : await pending;
    // A route observed at or after its absolute deadline is late, even if a
    // delayed event loop let it win the race against the timer.
    if (deadlineAtMs !== undefined && !(performance.now() < deadlineAtMs)) return { kind: "unavailable" };
    return route === undefined ? { kind: "unavailable" } : { kind: "route", route };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The hook relays' production reader. The Windows argv locator reads its exact
 * local store without spawning a helper under the provider's hook ceiling; the
 * environment marker keeps the canonical store reader. Neither falls back.
 */
export async function readProductionClaudeAttachRoute(
  seedPath: string,
  context: ClaudeAttachRouteReadContext | undefined,
): Promise<NativeClaudeAttachRoute | undefined> {
  return context?.channel === "windows-argv"
    ? (await import("./native-claude-attach-route-windows-local-read"))
      .readLocalWindowsClaudeAttachRoute(seedPath, context.deadlineAtMs ?? Number.NaN)
    : (await import("./native-claude-attach-routing-store")).readNativeClaudeAttachRoute(seedPath);
}
