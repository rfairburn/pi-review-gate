/**
 * Bounded one-shot relay entrypoint for native provider command hooks.
 *
 * The provider runs this module as a short-lived child under its own documented
 * command hook. It reads exactly one strict-UTF-8, size-bounded JSON document
 * from stdin, selects only the closed metadata allowlist from
 * ./native-hook-protocol, authenticates with the fresh per-owned-launch
 * bootstrap carried in NATIVE_HOOK_BOOTSTRAP_ENV, sends one frame to the
 * existing local status broker, waits for one fixed-size acknowledgement, and
 * closes. There is no retry, queue, replay, adoption, stdout, permission-control
 * JSON, or diagnostic output: the observer never authorizes, denies, or blocks
 * the provider operation, and every failure exit is zero.
 *
 * Deadlines cover the stdin read, connect, and acknowledgement separately, so a
 * stuck provider/broker cannot leave a hook process alive indefinitely. If the
 * broker is unreachable the loss is silent: this lane has no heartbeat and no
 * way to report a delivery that never happened. Provider stdin text is selected
 * BEFORE any wire encoding, so question/answer/prompt text, tool arguments or
 * results, transcript lines, terminal output, and arbitrary hook fields never
 * enter a frame. For Stop/SubagentStop only, the whole `background_tasks`
 * array is validated once and projected to `background_counts` plus, when every
 * active entry was identifiable, `background_members`; for PostToolUse only, a
 * result that actually launched background work projects one
 * `background_started` id and kind. The raw array, its
 * descriptions/commands/IDs, and any `tool_response` body never cross the wire,
 * and an invalid or oversized snapshot becomes an explicit authenticated failure
 * rather than a partial/zero count.
 * When an active entry could not be keyed to an id, `background_members` is
 * omitted and the closed `background_unidentified_kinds` categories are projected
 * instead, so a consumer withdraws exactly the categories whose membership is
 * unkeyable rather than the whole census.
 *
 * #682: for a Claude root `SessionStart` only, the inbox socket path and hook
 * token Claude places in this hook's ENVIRONMENT are selected by
 * ./native-claude-inbox-announcement and ride as one optional attachment inside
 * the same authenticated frame. An absent/invalid announcement, or one that
 * would push the frame past its unchanged bound, is simply not attached; the
 * ordinary event is always still sent, and the outcome never mentions it.
 *
 * #682 Windows: the inbox values above are never packed into broker traffic
 * on Windows (that platform is outside the announcement's provable set).
 * Instead, for an eligible Windows Claude root `SessionStart` only, one
 * bounded sibling branch (./native-windows-claude-hook-relay) runs alongside
 * the unchanged broker exchange: it requires the per-run hook marker matching
 * this exact bootstrap, proves the supervisor on the marker's local hook pipe
 * through the existing proof-before-record client, and only then writes one
 * record. No active host issues that marker yet, so the branch is dormant. Its
 * closed result is separate and never reflected into the relay outcome; it has
 * no retry and ends inside the hook timeout.
 *
 * #912 durable attach route: a Claude conversation that outlives its host — a
 * daemon background job still running when the host restarts — keeps the hook
 * command the previous host installed, and the bootstrap that host injected into
 * the provider's environment names a broker endpoint and token that died with
 * it. An opted-in hook environment therefore additionally carries the EXACT
 * path of one private durable route file the CURRENT host maintains
 * (`CLAUDE_ATTACH_ROUTE_ENV`), and this relay then authenticates only with that
 * route's fresh observer bootstrap. The route file is read and validated by the
 * canonical storage reader, which this module reaches only through the injected
 * `readClaudeAttachRoute` seam and never imports. A marked route that is
 * missing, unreadable, expired, malformed, or carries no usable Claude observer
 * bootstrap delivers NOTHING: the obsolete inline bootstrap is never a fallback,
 * because dialing a live broker with a dead host's token is exactly the
 * stale-generation traffic the broker refuses, and reusing it here would hide a
 * broken route behind an unauthenticated observer. The marker's path, the
 * route's contents, and every token never enter an outcome, stdout/stderr, or
 * any other path. A non-Claude inline bootstrap is the Codex lane and never
 * consults the route at all.
 *
 * #911/#912 Windows argv route read: a pointer that arrived as the closed
 * Windows argv locator on a Windows launch (and only that pointer) is read by
 * the production entrypoint through the bounded native helper
 * (./native-claude-attach-route-windows-relay-read) instead of the canonical
 * store reader, with the trusted System32 PowerShell and the allowlisted helper
 * environment. That attempt runs under ONE absolute deadline fixed from the
 * relay's start ({@link CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS}): the route
 * read gets {@link CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS}, and stdin,
 * connect, and acknowledgement keep their marked budgets capped at what remains.
 * A refused, stale, or late read delivers nothing, exactly like every other
 * marked route; a connect or acknowledgement observed after the deadline sends
 * or accepts nothing. Such an attempt never runs the #682 direct-custody
 * sibling branch (its own budget sits outside this deadline, and the route's
 * credential is not that branch's to use); its daemon announcement rides the
 * ordinary frame as described below. The environment marker, the unmarked
 * lane, and the provider ceiling are unchanged.
 *
 * #911/#912 Windows daemon announcement: when — and only when — this attempt's
 * credentials came from a durable route reached through the CLOSED Windows argv
 * locator on a Windows launch, and the ordinary selection produced a Claude
 * root `SessionStart`, the daemon inbox this hook's own environment announces
 * (./native-windows-claude-daemon-inbox-announcement) rides as the separate
 * `claude_windows_daemon_announcement` attachment of that same authenticated
 * frame, read back only through that module's opaque accessor. It is a second
 * optional attachment, never a second lane: the #682 POSIX attachment keeps its
 * own selection and precedence, the Windows direct custody sibling branch is
 * not run for such an attempt (it keeps running beside the exchange for every
 * other attempt exactly as before), and one frame carries at most one of
 * the two families. An absent or malformed announcement, an unmarked or
 * environment-marked route, a non-Windows launch, a subagent, or a statusLine
 * run attaches nothing; an attachment that would push the frame past its
 * unchanged byte bound is dropped rather than the ordinary event, and the
 * outcome never mentions any of it. Like every other credential here, the
 * announced pipe address and hook token come only from this child's
 * environment — never provider stdin — and never enter an outcome, stdout,
 * stderr, or argv.
 */

import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import {
  readClaudeInboxAnnouncement,
  selectClaudeInboxAnnouncement,
} from "./native-claude-inbox-announcement";
import type { NativeCliBackend } from "./session-backend";
import {
  CLAUDE_STATUS_LINE_RELAY_ARG,
  MAX_CLAUDE_STATUS_LINE_STDIN_BYTES,
  MAX_NATIVE_HOOK_ACK_BYTES,
  MAX_NATIVE_HOOK_STDIN_BYTES,
  NATIVE_HOOK_BOOTSTRAP_ENV,
  decodeNativeHookAck,
  encodeNativeHookFrame,
  nativeHookMonotonicMs,
  nativeHookRelayStampApplies,
  parseNativeHookBootstrap,
  parseNativeHookBootstrapEnv,
  sanitizeNativeHookProviderInput,
  selectClaudeStatusLineMetadata,
  type ClaudeStatusLineFrame,
  type NativeHookAnnouncedEventFrame,
  type NativeHookBootstrap,
  type NativeHookEventFrame,
  type NativeHookEventMetadata,
  type NativeHookFailureFrame,
  type NativeHookFailureReason,
  type NativeHookFrame,
  type NativeHookWindowsClaudeDaemonAnnouncedEventFrame,
} from "./native-hook-protocol";
import {
  readWindowsClaudeDaemonInboxAnnouncement,
  selectWindowsClaudeDaemonInboxAnnouncement,
} from "./native-windows-claude-daemon-inbox-announcement";
import {
  relayWindowsClaudeRootSessionStart,
  type WindowsClaudeHookRelayOptions,
  type WindowsClaudeHookRelayResult,
} from "./native-windows-claude-hook-relay";

/** Upper bound for the provider's stdin document read, in milliseconds. */
export const NATIVE_HOOK_STDIN_TIMEOUT_MS = 1500;
/** Upper bound for establishing the local broker connection, in milliseconds. */
export const NATIVE_HOOK_CONNECT_TIMEOUT_MS = 1500;
/** Upper bound for reading the one fixed-size acknowledgement, in milliseconds. */
export const NATIVE_HOOK_ACK_TIMEOUT_MS = 1500;

export type NativeHookRelayStatus =
  | "accepted"
  | "rejected"
  | "unconfigured"
  | "unreachable"
  | "ack-timeout"
  | "ack-invalid"
  | "closed"
  | "error";

/** Observed relay outcome; contains no provider text, token, or path. */
export interface NativeHookRelayOutcome {
  readonly status: NativeHookRelayStatus;
  /** Which closed frame family was sent, when a bootstrap authenticated the source. */
  readonly delivered?: "event" | "failure" | "claude-status-line";
  /** Closed failure reason that was reported, when applicable. */
  readonly failure?: NativeHookFailureReason;
}

/** Narrow injectable seams for tests; production uses process stdin and net.connect. */
export interface NativeHookRelayOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: NodeJS.ReadableStream;
  readonly connect?: (socketPath: string) => Socket;
  /** Selected by the fixed statusLine command argument, never by provider stdin. */
  readonly claudeStatusLine?: boolean;
  /**
   * #912: this child's own argv (`process.argv.slice(2)` shape). With no value
   * the real process argv is read, exactly as the statusLine selection always
   * did; tests inject their own to exercise the closed locator pair.
   */
  readonly argv?: readonly string[];
  /**
   * #912: this child's platform, as the host resolved it for the launch. Only
   * the argv locator consults it (that channel exists for a Windows provider
   * fork and nowhere else); the environment marker keeps the platform-blind
   * behavior it always had. With no value the real platform is used.
   */
  readonly platform?: NodeJS.Platform;
  readonly timeouts?: {
    readonly stdinMs?: number;
    readonly connectMs?: number;
    readonly ackMs?: number;
    /**
     * #912: bound on one durable attach-route read; `0` or less never expires.
     * A Windows argv-marked read is additionally capped by that attempt's one
     * absolute deadline ({@link CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS}).
     */
    readonly routeMs?: number;
    /**
     * #911/#912 test seam: a SHORTER absolute Windows argv deadline. It can
     * only narrow {@link CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS}; a larger or
     * non-positive value keeps that constant.
     */
    readonly windowsArgvTotalMs?: number;
  };
  /**
   * #912 seam for the durable attach route: the canonical storage reader
   * (`readNativeClaudeAttachRoute`) for the exact path the route marker names.
   * Wiring it is the host's decision; with no reader injected a marked route is
   * simply unusable and this relay delivers nothing at all.
   */
  readonly readClaudeAttachRoute?: ReadClaudeAttachRoute;
  /**
   * #682 test seams for the Windows sibling branch only. `observe` receives
   * its separate closed result; nothing about it enters the relay outcome.
   */
  readonly windowsClaudeHook?: WindowsClaudeHookRelayOptions & {
    readonly observe?: (result: WindowsClaudeHookRelayResult) => void;
  };
}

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
 * this child the host's per-launch environment, so the same route pointer can
 * arrive as the closed pair `--claude-attach-route <exact seed path>` in the
 * argv of the command the host generated for it. The name is restated here for
 * the same reason the marker above is: this one-shot child's dependency closure
 * stays what it was (a focused test pins the two spellings together).
 */
export const CLAUDE_ATTACH_ROUTE_ARG = "--claude-attach-route";

/**
 * Upper bound for one durable-route read, in milliseconds. Deliberately small:
 * the marked path's whole stage sequence must finish inside the provider's own
 * command-hook ceiling (see {@link CLAUDE_HOOK_PROVIDER_TIMEOUT_MS}), and this
 * read is the one stage that lane added.
 */
export const CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS = 250;

/**
 * The provider's own command-hook ceiling for this lane, in milliseconds — the
 * value the host writes into the generated hook configuration as
 * `NATIVE_HOOK_TIMEOUT_SECONDS` (./native-hook-launch-prep). It is restated
 * here rather than imported so this one-shot child's dependency closure stays
 * what it was; the focused budget test fails if the two ever disagree.
 */
export const CLAUDE_HOOK_PROVIDER_TIMEOUT_MS = 5_000;

/**
 * The marked path's own stage budgets. The legacy (unmarked) path keeps
 * {@link NATIVE_HOOK_STDIN_TIMEOUT_MS}, {@link NATIVE_HOOK_CONNECT_TIMEOUT_MS}
 * and {@link NATIVE_HOOK_ACK_TIMEOUT_MS} exactly as they were; a relay that
 * consulted a durable route runs these instead, so route read plus stdin plus
 * connect plus acknowledgement stays under the provider ceiling with room for
 * Node startup, module load, and exit.
 */
export const CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS = 1_200;
export const CLAUDE_HOOK_MARKED_CONNECT_BUDGET_MS = 1_200;
export const CLAUDE_HOOK_MARKED_ACK_BUDGET_MS = 1_200;

/**
 * #911/#912 Windows: the bounded attempt one route read gets when — and only
 * when — the pointer arrived as the closed Windows argv locator on a Windows
 * launch. A cold read there is one trusted native helper child (measured on the
 * reviewed native fixture at about 1.25–1.28 s from a fresh Node process), which
 * {@link CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS} cannot carry. The value is
 * `NATIVE_CLAUDE_ATTACH_WINDOWS_RELAY_READ_BUDGET_MS`
 * (./native-claude-attach-route-windows-relay-read), restated so this child's
 * static dependency closure stays what it was; a focused test pins the two.
 * Every other marker keeps {@link CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS}.
 */
export const CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS = 2_200;

/**
 * #911/#912 Windows: the ONE absolute deadline of a Windows argv-marked
 * attempt, measured on the `performance.now()` clock from the moment the relay
 * began (sampled beside `relayStartedAtMs`, which stays the frame's stamp). The
 * route read, the stdin read, the connect, and the acknowledgement all run
 * inside it: each stage keeps its own marked budget above but is capped at what
 * remains of this deadline when the stage starts, and a stage that would start
 * after it does not start (no dial, no frame). The remaining
 * {@link CLAUDE_HOOK_PROVIDER_TIMEOUT_MS} minus this value (1 s) is the room for
 * Node startup and module load before the relay begins and for exit after it —
 * the provider ceiling itself is unchanged. Unmarked and environment-marked
 * attempts never use it.
 */
export const CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS = 4_000;

/** Largest route-pointer value this hook will hand to the canonical reader. */
const MAX_CLAUDE_ATTACH_ROUTE_PATH_BYTES = 4096;

/**
 * The closed projection of one durable attach route as the OBSERVER lane
 * consumes it: `hook` is the current host's fresh observer bootstrap and
 * `generation` the current host generation that bootstrap was issued under. The
 * sibling review lane reads `review` from the same record
 * (./native-review-hook-relay). The canonical reader/validator lives in the
 * storage lane; here a route is only ever a SOURCE of credentials, never an
 * authority of its own, so every credential taken from it is re-validated with
 * this module's own strict bootstrap parser.
 */
export interface NativeClaudeAttachRoute {
  readonly generation?: string;
  readonly hook?: NativeHookBootstrap;
}

/**
 * The canonical route-reader seam: the marker's exact path in, a validated
 * route or nothing out. The host wires the storage lane's
 * `readNativeClaudeAttachRoute`; tests inject their own. A route the reader
 * cannot validate must come back as nothing, never as a partial record.
 */
export type ReadClaudeAttachRoute = (
  routePath: string,
  /** Always supplied by this relay; optional only so a reader may ignore it. */
  context?: ClaudeAttachRouteReadContext,
) => NativeClaudeAttachRoute | undefined | Promise<NativeClaudeAttachRoute | undefined>;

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
 * The platform this attempt resolves its Windows-only channels against: the
 * host's own value when it passed one, the real platform otherwise. The argv
 * route locator and the Windows daemon announcement below read it only through
 * here, so one attempt can never classify itself as two different platforms.
 */
function relayPlatform(options: NativeHookRelayOptions): NodeJS.Platform {
  return options.platform ?? process.platform;
}

/** Marker state. Only the branch that reads the route ever holds its path. */
type ClaudeAttachRouteMarker =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "path"; readonly path: string; readonly channel: ClaudeAttachRouteReadContext["channel"] };

/** Outcome of one route read, closed and path-free. */
type ClaudeAttachRouteRead =
  | { readonly kind: "legacy" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "route"; readonly route: NativeClaudeAttachRoute };

/** What this child's own argv says about its durable route. */
export type NativeHookRelayArgvRoute =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "path"; readonly path: string };

/**
 * The closed shape of this child's own argv: the fixed statusLine flag, and the
 * fixed route-locator flag with exactly one operand, each at most once, in any
 * order, and nothing else.
 *
 * A marked invocation is held to that shape exactly. A locator that appears
 * twice, arrives without its operand or with something that is another flag
 * rather than a path, is spelled `--claude-attach-route=<value>`, or shares the
 * command line with a token this child was never given is `invalid` — never
 * `absent`, and never a locator read out of a command line that means something
 * else. A marked child whose invocation is not exactly the closed shape delivers
 * nothing: it is not reinterpreted as the unmarked lane, whose only credentials
 * are a previous host generation's, and it is not reinterpreted as a statusLine
 * run either, because an unexpected token means this is not the command the host
 * generated.
 */
export function selectNativeHookRelayInvocation(argv: readonly string[]): {
  readonly claudeStatusLine: boolean;
  readonly route: NativeHookRelayArgvRoute;
} {
  let statusLine = false;
  let route: NativeHookRelayArgvRoute = { kind: "absent" };
  let unknown = 0;
  for (let index = 0; index < argv.length;) {
    const token = argv[index];
    if (token === CLAUDE_STATUS_LINE_RELAY_ARG) {
      if (statusLine) unknown += 1;
      else statusLine = true;
      index += 1;
      continue;
    }
    if (token === CLAUDE_ATTACH_ROUTE_ARG) {
      const operand: string | undefined = argv[index + 1];
      // An operand that is missing, empty, or another flag is not a pointer.
      if (route.kind !== "absent" || !operand || operand.startsWith("--")) route = { kind: "invalid" };
      else route = { kind: "path", path: operand };
      index += 2;
      continue;
    }
    // `--claude-attach-route=<value>` is not this channel's closed pair form.
    // Recognizing it here keeps a near-miss from being silently ignored.
    if (token.startsWith(`${CLAUDE_ATTACH_ROUTE_ARG}=`)) route = { kind: "invalid" };
    unknown += 1;
    index += 1;
  }
  // Any token outside the closed shape poisons a marked invocation: the pointer
  // could belong to a different command, and nothing here guesses.
  if (route.kind !== "absent" && unknown !== 0) route = { kind: "invalid" };
  return { claudeStatusLine: statusLine && unknown === 0 && route.kind !== "invalid", route };
}

/**
 * Classifies one pointer value. Only the pointer's own shape is checked here —
 * absolute, bounded, control-free — because that is all this side can honestly
 * prove before handing the exact path to the canonical reader, which owns the
 * ownership, permission, regular-file, and content validation.
 */
function classifyRoutePointer(value: unknown): ClaudeAttachRouteMarker {
  if (typeof value !== "string" || value.length === 0
    || Buffer.byteLength(value, "utf8") > MAX_CLAUDE_ATTACH_ROUTE_PATH_BYTES
    || !isAbsolute(value) || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)) return { kind: "invalid" };
  return { kind: "path", path: value, channel: "environment" };
}

/**
 * The one route marker of this attempt, from the two channels a host may use.
 * They are deliberately NOT symmetric, because they are not the same channel:
 *
 * - the per-launch environment marker keeps exactly the classification it always
 *   had (absolute, bounded, control-free), so no launch that works today changes;
 * - the argv locator is the Windows fork's channel, so it is held to what that
 *   channel can carry: a Windows launch, and the store's own seed spelling,
 *   validated by the same carrier rule the host applied when it generated the
 *   command. Anything else is `invalid`: this child was marked, and a marked
 *   child with no usable route delivers nothing.
 *
 * At most one channel may speak for a launch: two pointers is a conflict, never
 * a precedence or a merge.
 */
async function selectClaudeAttachRouteMarker(
  env: NodeJS.ProcessEnv,
  fromArgv: NativeHookRelayArgvRoute,
  platform: NodeJS.Platform,
): Promise<ClaudeAttachRouteMarker> {
  const fromEnvironment = env[CLAUDE_ATTACH_ROUTE_ENV];
  if (fromEnvironment === undefined) {
    if (fromArgv.kind === "absent") return { kind: "absent" };
    if (fromArgv.kind === "invalid") return { kind: "invalid" };
    // Loaded only for an argv-marked call, so an ordinary hook child does not
    // pull the route store's module graph into a run that never consults it.
    const { resolveNativeClaudeAttachRouteCarrier } = await import("./native-claude-attach-route-carrier");
    const carrier = resolveNativeClaudeAttachRouteCarrier({ platform, attachRouteSeedPath: fromArgv.path });
    return carrier.carrier === "ready" ? { kind: "path", path: carrier.seedPath, channel: "windows-argv" } : { kind: "invalid" };
  }
  if (fromArgv.kind !== "absent") return { kind: "invalid" };
  return classifyRoutePointer(fromEnvironment);
}

/**
 * Reads the durable route behind the marker under its own bounded deadline.
 * Never throws and never leaves an unhandled rejection: every failure — an
 * unusable marker, no wired reader, a throw, a rejection, or an expired
 * deadline — is the closed `unavailable`, which the caller reads as "marked but
 * unusable" and answers by delivering nothing.
 *
 * The deadline timer is deliberately NOT unref'd, unlike this relay's socket
 * and stdin timers: this read happens before any stream or socket handle exists,
 * so an async reader that never settles and holds no handle would otherwise let
 * this short-lived child exit early and silently instead of running the deadline
 * into its closed outcome. It is cleared the moment the read or the deadline
 * wins, so it never keeps the process alive past this attempt.
 */
async function readClaudeAttachRoute(
  marker: ClaudeAttachRouteMarker,
  options: NativeHookRelayOptions,
  windowsArgvDeadlineAtMs: number | undefined,
): Promise<ClaudeAttachRouteRead> {
  if (marker.kind === "absent") return { kind: "legacy" };
  const readRoute = options.readClaudeAttachRoute;
  if (marker.kind !== "path" || readRoute === undefined) return { kind: "unavailable" };
  let timeoutMs = options.timeouts?.routeMs
    ?? (marker.channel === "windows-argv" ? CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS : CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS);
  let readDeadlineAtMs: number | undefined;
  if (marker.channel === "windows-argv") {
    // A Windows argv-marked read is always bounded, and never past the
    // attempt's one absolute deadline: with nothing left, no read starts. The
    // read's own absolute deadline is derived from that one deadline on the
    // same clock (one sample), never re-based on a second reading.
    if (windowsArgvDeadlineAtMs === undefined || !Number.isFinite(windowsArgvDeadlineAtMs)) return { kind: "unavailable" };
    const readStartedAtMs = performance.now();
    timeoutMs = Math.floor(Math.min(timeoutMs > 0 ? timeoutMs : Number.POSITIVE_INFINITY, windowsArgvDeadlineAtMs - readStartedAtMs));
    if (!(timeoutMs >= 1)) return { kind: "unavailable" };
    readDeadlineAtMs = Math.min(windowsArgvDeadlineAtMs, readStartedAtMs + timeoutMs);
  }
  let pending: Promise<NativeClaudeAttachRoute | undefined>;
  try {
    pending = Promise.resolve(readRoute(marker.path, {
      channel: marker.channel,
      deadlineMs: timeoutMs > 0 ? Math.floor(timeoutMs) : 0,
      ...(readDeadlineAtMs === undefined ? {} : { deadlineAtMs: readDeadlineAtMs }),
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
          timer = setTimeout(() => resolve(undefined), readDeadlineAtMs === undefined
            ? timeoutMs
            : Math.max(0, readDeadlineAtMs - performance.now()));
        }),
      ])
      : await pending;
    // A Windows argv route observed at or after its deadline is late, even if
    // a delayed event loop let it win the race against the timer.
    if (readDeadlineAtMs !== undefined && !(performance.now() < readDeadlineAtMs)) return { kind: "unavailable" };
    return route === undefined ? { kind: "unavailable" } : { kind: "route", route };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The bootstrap this relay authenticates with, or `undefined` for "deliver
 * nothing".
 *
 * - No route marker: exactly the pre-#912 lane, inline bootstrap only.
 * - A non-Claude inline bootstrap: the Codex lane, for which the Claude route is
 *   not a channel and whose behavior is unchanged, marker or no marker.
 * - A marked route: every credential comes only from the validated route,
 *   re-parsed here. A valid inline Claude bootstrap contributes exactly one
 *   non-credential bit — the ordering flag of the launch that staged this
 *   hook's command — and is never a fallback credential, so a broken route can
 *   resurrect nothing.
 *
 * `windowsArgvRoute` is the one non-credential fact the rest of this relay needs
 * about HOW a usable route was reached: true only when this attempt's Claude
 * bootstrap came from a route named by the closed Windows argv locator on a
 * Windows launch (the carrier rule that made that locator usable already refuses
 * every other platform, and an invalid or conflicted locator stopped this
 * attempt above). The per-launch environment marker and the unmarked inline lane
 * keep `false`, so the Windows daemon attachment stays confined to the one
 * channel it was designed for without this lane re-deriving the marker.
 */
async function resolveHookBootstrap(
  env: NodeJS.ProcessEnv,
  options: NativeHookRelayOptions,
  attemptStartedAtMs: number,
): Promise<{
  readonly bootstrap: NativeHookBootstrap | undefined;
  readonly routeConsulted: boolean;
  readonly windowsArgvRoute: boolean;
  /** The one absolute deadline of a Windows argv-marked attempt; absent for every other attempt. */
  readonly windowsArgvDeadlineAtMs?: number;
}> {
  const inline = parseNativeHookBootstrapEnv(env[NATIVE_HOOK_BOOTSTRAP_ENV]);
  const argvRoute = selectNativeHookRelayInvocation(options.argv ?? process.argv.slice(2)).route;
  // The Codex lane's shortcut applies only to a child this host did NOT mark in
  // its own command line: a marked invocation is examined first, so a broken or
  // foreign locator cannot be bypassed by an inherited non-Claude marker.
  if (argvRoute.kind === "absent" && inline !== undefined && inline.backend !== "claude") {
    return { bootstrap: inline, routeConsulted: false, windowsArgvRoute: false };
  }
  const marker = await selectClaudeAttachRouteMarker(env, argvRoute, relayPlatform(options));
  // Fixed from the relay's own start (on the `performance.now()` clock the
  // Windows reader also uses), so module loading counts against it.
  const windowsArgvDeadlineAtMs = marker.kind === "path" && marker.channel === "windows-argv"
    ? attemptStartedAtMs + windowsArgvTotalBudgetMs(options)
    : undefined;
  const read = await readClaudeAttachRoute(marker, options, windowsArgvDeadlineAtMs);
  if (read.kind === "legacy") return { bootstrap: inline, routeConsulted: false, windowsArgvRoute: false };
  if (read.kind !== "route") return { bootstrap: undefined, routeConsulted: true, windowsArgvRoute: false };
  const hook = parseNativeHookBootstrap(read.route.hook);
  if (hook === undefined || hook.backend !== "claude") {
    return { bootstrap: undefined, routeConsulted: true, windowsArgvRoute: false };
  }
  // A route that disagrees about which host generation issued its own
  // credential is malformed, not merely old.
  if (read.route.generation !== undefined && read.route.generation !== hook.generation) {
    return { bootstrap: undefined, routeConsulted: true, windowsArgvRoute: false };
  }
  // `claudeStatusLineOrdering` describes the hook this surviving job actually
  // runs — whether its own launch staged the statusLine command — and a fresh
  // broker registration says nothing about that. So the flag is carried over
  // from the valid inline Claude bootstrap while the endpoint, token,
  // generation, and instance id come exclusively from the route: a fresh
  // registration can neither disable ordering for a job that has a status line
  // nor enable it for an older job that never staged one.
  // An argv-marked child carries no trustworthy inline value at all: whatever
  // sits in this child's environment belongs to some other launch, so the
  // ordering bit is not taken from it either.
  if (inline === undefined || argvRoute.kind !== "absent") {
    // A locator that got this far was genuine: an invalid, conflicted, or
    // non-Windows one stopped this attempt above, so this is the closed pair.
    return {
      bootstrap: hook,
      routeConsulted: true,
      windowsArgvRoute: argvRoute.kind === "path",
      ...(windowsArgvDeadlineAtMs === undefined ? {} : { windowsArgvDeadlineAtMs }),
    };
  }
  const { claudeStatusLineOrdering: _fromRoute, ...credentials } = hook;
  return {
    bootstrap: inline.claudeStatusLineOrdering === true
      ? { ...credentials, claudeStatusLineOrdering: true }
      : credentials,
    routeConsulted: true,
    windowsArgvRoute: false,
  };
}

/**
 * The stage budgets this attempt runs under.
 *
 * An attempt that consulted a durable route is a longer process than the legacy
 * one, and the provider's command-hook timeout is a ceiling on the WHOLE child,
 * not on any one stage: the route read, the stdin read, the connect, and the
 * acknowledgement run sequentially inside it. So the marked path trades its own
 * narrower stage budgets for the added read, and the sum — plus Node startup —
 * stays inside {@link CLAUDE_HOOK_PROVIDER_TIMEOUT_MS}. An attempt that never
 * consulted a route keeps the original constants and an unchanged clock.
 * Explicit caller-supplied stage timeouts always win over either default.
 */
function stageBudgetOptions(
  options: NativeHookRelayOptions,
  routeConsulted: boolean,
  windowsArgvDeadlineAtMs: number | undefined,
): RelayStages {
  if (!routeConsulted) return options;
  return {
    ...options,
    timeouts: {
      ...options.timeouts,
      stdinMs: options.timeouts?.stdinMs ?? CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS,
      connectMs: options.timeouts?.connectMs ?? CLAUDE_HOOK_MARKED_CONNECT_BUDGET_MS,
      ackMs: options.timeouts?.ackMs ?? CLAUDE_HOOK_MARKED_ACK_BUDGET_MS,
    },
    ...(windowsArgvDeadlineAtMs === undefined ? {} : { windowsArgvDeadlineAtMs }),
  };
}

/**
 * The options one attempt's stages run under. `windowsArgvDeadlineAtMs` is set
 * only by {@link stageBudgetOptions} for a Windows argv-marked attempt; every
 * other attempt runs exactly the stage budgets it always had.
 */
type RelayStages = NativeHookRelayOptions & { readonly windowsArgvDeadlineAtMs?: number };

/** The Windows argv attempt's total budget: the constant, or a narrower test value. */
function windowsArgvTotalBudgetMs(options: NativeHookRelayOptions): number {
  const narrowed = options.timeouts?.windowsArgvTotalMs;
  return typeof narrowed === "number" && Number.isFinite(narrowed) && narrowed > 0
    ? Math.min(narrowed, CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS)
    : CLAUDE_HOOK_WINDOWS_ARGV_TOTAL_BUDGET_MS;
}

/** True once a Windows argv attempt's one absolute deadline has passed; never for any other attempt. */
function windowsArgvDeadlinePassed(deadlineAtMs: number | undefined): boolean {
  return deadlineAtMs !== undefined && !(performance.now() < deadlineAtMs);
}

/**
 * One stage's budget: its own value, capped at what remains of the attempt's
 * absolute Windows argv deadline when there is one (never negative). With no
 * such deadline the stage budget is returned unchanged.
 */
function cappedStageMs(stageMs: number, deadlineAtMs: number | undefined): number {
  if (deadlineAtMs === undefined) return stageMs;
  return Math.max(0, Math.min(stageMs, deadlineAtMs - performance.now()));
}

type StdinReadResult =
  | { readonly kind: "bytes"; readonly bytes: Buffer }
  | { readonly kind: "too-large" }
  | { readonly kind: "timeout" }
  | { readonly kind: "unavailable" };

function readBoundedStdin(
  stream: NodeJS.ReadableStream,
  limitBytes: number,
  timeoutMs: number,
): Promise<StdinReadResult> {
  return new Promise<StdinReadResult>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      stream.removeListener("close", onClose);
    };
    const finish = (result: StdinReadResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (result.kind !== "bytes") {
        try {
          (stream as { destroy?: () => void }).destroy?.();
        } catch {
          // The read is already over; a stream teardown error is not observable here.
        }
      }
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += bytes.length;
      if (total > limitBytes) {
        finish({ kind: "too-large" });
        return;
      }
      // Copy the bounded chunk so a larger caller-owned buffer cannot be
      // retained through a subarray view.
      chunks.push(Buffer.from(bytes));
    };
    const onEnd = (): void => finish({ kind: "bytes", bytes: Buffer.concat(chunks, total) });
    const onError = (): void => finish({ kind: "unavailable" });
    const onClose = (): void => {
      // A close without a preceding end means the provider stdin was truncated.
      if (!settled) finish({ kind: "unavailable" });
    };

    timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    timer.unref?.();
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    stream.once("close", onClose);
    try {
      (stream as { resume?: () => void }).resume?.();
    } catch {
      finish({ kind: "unavailable" });
    }
  });
}

function eventFrame(
  bootstrap: NativeHookBootstrap,
  metadata: NativeHookEventMetadata,
): NativeHookEventFrame {
  return {
    version: 1,
    type: "native_hook_event",
    instanceId: bootstrap.instanceId,
    generation: bootstrap.generation,
    backend: bootstrap.backend,
    token: bootstrap.token,
    ...metadata,
  };
}

/**
 * #682: the same event frame plus the optional inbox attachment, or `undefined`.
 * Selection is the announcement helper's own (Claude backend, root
 * `SessionStart`, supported platform, sender socket-path/token rules) over this
 * hook process's inherited environment; nothing here reads stdin text, probes a
 * version, or touches the inbox. The values go only into this one authenticated
 * broker frame: never into an outcome, stdout/stderr, or any other path.
 */
function announcedEventFrame(
  frame: NativeHookEventFrame,
  metadata: NativeHookEventMetadata,
  env: NodeJS.ProcessEnv,
): NativeHookAnnouncedEventFrame | undefined {
  try {
    const candidate = selectClaudeInboxAnnouncement(frame.backend, metadata, env);
    if (candidate === undefined) return undefined;
    const announced = readClaudeInboxAnnouncement(candidate);
    if (announced === undefined || announced.sessionId !== metadata.session_id) return undefined;
    return {
      ...frame,
      claude_inbox_announcement: { socket_path: announced.socketPath, hook_token: announced.hookToken },
    };
  } catch {
    // The attachment is optional: a failure here never costs the ordinary event.
    return undefined;
  }
}

/**
 * #911/#912: the same event frame plus the optional Windows daemon inbox
 * attachment, or `undefined`. Selection is entirely the Windows announcement
 * helper's own (Claude backend, root `SessionStart`, `win32`, the canonical
 * lowercase conversation id, the proven `\\.\pipe\LOCAL\<segment>` endpoint and
 * bounded opaque token) over this hook process's inherited environment and the
 * platform this attempt already resolved its Windows-only channels against; the
 * caller decides whether this attempt may ask at all. Nothing here reads stdin
 * text, probes a version, opens or proves the announced pipe, or grants a send
 * capability. The announced values leave only through that module's owner-only
 * accessor and go only into this one authenticated broker frame: never into an
 * outcome, stdout/stderr, argv, or any other path.
 */
function windowsDaemonAnnouncedEventFrame(
  frame: NativeHookEventFrame,
  metadata: NativeHookEventMetadata,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NativeHookWindowsClaudeDaemonAnnouncedEventFrame | undefined {
  try {
    const candidate = selectWindowsClaudeDaemonInboxAnnouncement(frame.backend, metadata, env, platform);
    if (candidate === undefined) return undefined;
    const announced = readWindowsClaudeDaemonInboxAnnouncement(candidate);
    // The candidate carries its own session id; one that is not this frame's own
    // session is not this event's announcement, and nothing is attached.
    if (announced === undefined || announced.sessionId !== metadata.session_id) return undefined;
    return {
      ...frame,
      claude_windows_daemon_announcement: { endpoint: announced.endpoint, hook_token: announced.hookToken },
    };
  } catch {
    // Optional like its #682 sibling: a failure here never costs the ordinary event.
    return undefined;
  }
}

function failureFrame(bootstrap: NativeHookBootstrap, reason: NativeHookFailureReason): NativeHookFailureFrame {
  return {
    version: 1,
    type: "native_hook_failure",
    instanceId: bootstrap.instanceId,
    generation: bootstrap.generation,
    backend: bootstrap.backend,
    token: bootstrap.token,
    reason,
  };
}

/**
 * Drops the Claude-only workspace and background projections for a backend whose provider
 * issues no such ids. The Codex selection and wire shape stay exactly as they
 * were before this lane existed, and the broker's strict decoder never has to
 * refuse an otherwise valid Codex event because a Claude-shaped field rode
 * along.
 */
function projectSelectedMetadata(
  metadata: NativeHookEventMetadata,
  backend: NativeCliBackend,
): NativeHookEventMetadata {
  if (backend === "claude") return metadata;
  const {
    cwd: _claudeCwd,
    background_started: _claudeStarted,
    background_members: _claudeMembers,
    background_unidentified_kinds: _claudeKindGaps,
    ...rest
  } = metadata;
  return rest;
}

function exchange(
  line: string,
  socketPath: string,
  options: NativeHookRelayOptions,
  timeoutMs: { readonly connect: number; readonly ack: number; readonly deadlineAtMs?: number },
): Promise<NativeHookRelayStatus> {
  // A Windows argv-marked attempt whose one deadline already passed dials
  // nothing: no broker ever sees a frame the provider has stopped waiting for.
  if (timeoutMs.deadlineAtMs !== undefined && cappedStageMs(timeoutMs.connect, timeoutMs.deadlineAtMs) <= 0) {
    return Promise.resolve("unreachable");
  }
  let socket: Socket;
  try {
    socket = options.connect?.(socketPath) ?? createConnection({ path: socketPath });
  } catch {
    return Promise.resolve("unreachable");
  }
  return new Promise<NativeHookRelayStatus>((resolve) => {
    let settled = false;
    let received = Buffer.alloc(0);
    let connectTimer: NodeJS.Timeout | undefined;
    let ackTimer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      if (ackTimer) {
        clearTimeout(ackTimer);
        ackTimer = undefined;
      }
      socket.removeListener("data", onData);
      socket.removeListener("close", onClose);
      socket.removeListener("error", onError);
    };
    const finish = (status: NativeHookRelayStatus, destroy: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (destroy) {
        try {
          socket.destroy();
        } catch {
          // The observed outcome is already settled.
        }
      }
      resolve(status);
    };
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      if (received.length + chunk.length > MAX_NATIVE_HOOK_ACK_BYTES) {
        finish("ack-invalid", true);
        return;
      }
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(0x0a);
      if (newline === -1) return;
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(received.subarray(0, newline));
      } catch {
        finish("ack-invalid", true);
        return;
      }
      // An acknowledgement observed after a Windows argv attempt's deadline is
      // not accepted, even if a delayed event loop delivered it before the timer.
      if (windowsArgvDeadlinePassed(timeoutMs.deadlineAtMs)) {
        finish("ack-timeout", true);
        return;
      }
      const ack = decodeNativeHookAck(text);
      finish(ack ? (ack.accepted ? "accepted" : "rejected") : "ack-invalid", true);
    };
    const onError = (): void => finish("unreachable", true);
    const onClose = (): void => {
      if (!settled) finish("closed", false);
    };

    try {
      socket.setNoDelay?.(true);
    } catch {
      // Optional transport tuning only.
    }
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.once("connect", () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      if (settled) return;
      // A connect observed after a Windows argv attempt's deadline sends
      // nothing, even if a delayed event loop ran it before the connect timer.
      if (windowsArgvDeadlinePassed(timeoutMs.deadlineAtMs)) {
        finish("unreachable", true);
        return;
      }
      try {
        socket.write(line);
      } catch {
        finish("unreachable", true);
        return;
      }
      ackTimer = setTimeout(() => finish("ack-timeout", true), cappedStageMs(timeoutMs.ack, timeoutMs.deadlineAtMs));
      ackTimer.unref?.();
    });
    connectTimer = setTimeout(() => finish("unreachable", true), cappedStageMs(timeoutMs.connect, timeoutMs.deadlineAtMs));
    connectTimer.unref?.();
  });
}

/**
 * True only for the event-frame shape whose optional attachment is the Windows
 * daemon announcement. The two attachment families fall back in DIFFERENT
 * orders, so this lane asks which one it is actually holding rather than
 * treating an attachment as one interchangeable thing: #682's POSIX attachment
 * outranks the display-only stamp (a landed test pins that precedence), while a
 * Windows announcement never buys its place by costing the ordinary event its
 * ordering stamp.
 */
function carriesWindowsClaudeDaemonAttachment(
  frame: NativeHookFrame,
): frame is NativeHookWindowsClaudeDaemonAnnouncedEventFrame {
  return frame.type === "native_hook_event"
    && Object.hasOwn(frame, "claude_windows_daemon_announcement");
}

async function deliver(
  bootstrap: NativeHookBootstrap,
  frame: NativeHookFrame,
  delivered: NonNullable<NativeHookRelayOutcome["delivered"]>,
  failure: NativeHookFailureReason | undefined,
  options: RelayStages,
  withoutAttachment?: NativeHookEventFrame,
): Promise<NativeHookRelayOutcome> {
  let line: string;
  try {
    line = encodeNativeHookFrame(frame);
  } catch {
    // #911/#912: a Windows daemon announcement is the first thing dropped, BEFORE
    // the display-only stamp is touched. The ordinary Windows event keeps its
    // ordering stamp and loses the announcement: a host reads that stamp to tell
    // a stale lifecycle edge from a fresh one, while the announced pipe is only
    // ever optional proof beside it. This retry goes back to the original frame,
    // stamp included, and the #682 POSIX precedence below is left exactly as it
    // was because a POSIX-attached frame never carries this field.
    if (withoutAttachment !== undefined && carriesWindowsClaudeDaemonAttachment(frame)) {
      return deliver(bootstrap, withoutAttachment, delivered, failure, options);
    }
    if (frame.type === "native_hook_event" && frame.hook_event_name === "SessionStart"
      && frame.source !== "resume" && frame.relayStartedAtMs !== undefined) {
      // The display-only stamp must not cost a lifecycle edge or an inbox
      // attachment that would have fit without it. Resume already carried a
      // stamp for its lifecycle consumers; leave it alone.
      const { relayStartedAtMs: _stamp, ...unstamped } = frame;
      return deliver(bootstrap, unstamped, delivered, failure, options, withoutAttachment);
    }
    // An optional inbox attachment that still does not fit is dropped, never
    // the ordinary event it rode on.
    if (withoutAttachment !== undefined) return deliver(bootstrap, withoutAttachment, delivered, failure, options);
    // An admitted metadata combination that cannot fit the closed frame bound
    // is still a bounded source failure, not a partial/truncated frame.
    // A refused snapshot's boundary metadata is bounded metadata too: when the
    // boundary-carrying failure frame itself cannot fit, the observer is told the
    // ordinary bounded-source loss instead of a frame that would be truncated.
    if (delivered === "event" || failure === "background-snapshot-rejected") {
      return deliver(bootstrap, failureFrame(bootstrap, "input-too-large"), "failure", "input-too-large", options);
    }
    return { status: "error", delivered, ...(failure === undefined ? {} : { failure }) };
  }
  const status = await exchange(line, bootstrap.socketPath, options, {
    connect: options.timeouts?.connectMs ?? NATIVE_HOOK_CONNECT_TIMEOUT_MS,
    ack: options.timeouts?.ackMs ?? NATIVE_HOOK_ACK_TIMEOUT_MS,
    ...(options.windowsArgvDeadlineAtMs === undefined ? {} : { deadlineAtMs: options.windowsArgvDeadlineAtMs }),
  });
  return { status, delivered, ...(failure === undefined ? {} : { failure }) };
}

/**
 * #682: the Windows sibling branch. Never rejects; its result goes only to the
 * optional test observer and is never merged into the broker relay outcome.
 */
async function windowsClaudeHookBranch(
  bootstrap: NativeHookBootstrap,
  metadata: NativeHookEventMetadata,
  env: NodeJS.ProcessEnv,
  options: NativeHookRelayOptions,
): Promise<void> {
  try {
    const { observe, ...branchOptions } = options.windowsClaudeHook ?? {};
    const result = await relayWindowsClaudeRootSessionStart(bootstrap, metadata, env, branchOptions);
    observe?.(result);
  } catch {
    // Separate outcome: a branch or observer failure never affects the ordinary relay.
  }
}

/**
 * Runs one relay attempt. Exported for focused tests; the genuine process
 * entrypoint below is the only automatic invocation.
 */
export async function runNativeHookRelay(options: NativeHookRelayOptions = {}): Promise<NativeHookRelayOutcome> {
  // #839: read before anything else, so a frame's stamp is never later than the
  // moment this relay began; a host can then tell an edge that started during an
  // earlier activation from one that started after it, whenever it arrives.
  const relayStartedAtMs = nativeHookMonotonicMs();
  // #911/#912: the Windows argv attempt's deadline clock — the same
  // `performance.now()` clock the bounded Windows reader runs on, so one
  // absolute deadline passes through unchanged. The machine-wide stamp above
  // stays the frame's clock.
  const attemptStartedAtMs = performance.now();
  try {
    const env = options.env ?? process.env;
    // #912: one resolution decides which credentials this attempt may use. When
    // the durable route is marked it is the only source; when it is not, this is
    // the pre-#912 inline lane. `undefined` means "no authenticated source":
    // nothing is dialed and nothing is reported.
    const resolved = await resolveHookBootstrap(env, options, attemptStartedAtMs);
    if (!resolved.bootstrap) return { status: "unconfigured" };
    const bootstrap = resolved.bootstrap;
    // An attempt that consulted a durable route runs this attempt's own stage
    // budgets, so route read + stdin + connect + acknowledgement stay inside the
    // provider's command-hook ceiling. Every other attempt keeps the constants it
    // always had.
    const stages = stageBudgetOptions(options, resolved.routeConsulted, resolved.windowsArgvDeadlineAtMs);

    // The statusLine role comes from this child's own argv (the fixed flag, and
    // nothing else in it); an explicit option overrides it for tests.
    if (options.claudeStatusLine ?? selectNativeHookRelayInvocation(options.argv ?? process.argv.slice(2)).claudeStatusLine) {
      if (bootstrap.backend !== "claude") return { status: "unconfigured" };
      const read = await readBoundedStdin(stages.stdin ?? process.stdin, MAX_CLAUDE_STATUS_LINE_STDIN_BYTES,
        cappedStageMs(stages.timeouts?.stdinMs ?? NATIVE_HOOK_STDIN_TIMEOUT_MS, stages.windowsArgvDeadlineAtMs));
      if (read.kind !== "bytes") return { status: "error" };
      // Parsing, input bounds and transport loss on this command never produce a
      // hook-failure frame, including when the document looks like hook stdin.
      const selected = selectClaudeStatusLineMetadata(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes)));
      if (selected === undefined) return { status: "error" };
      const frame: ClaudeStatusLineFrame = {
        version: 1, type: "claude_status_line", backend: "claude", instanceId: bootstrap.instanceId,
        generation: bootstrap.generation, token: bootstrap.token, relayStartedAtMs, ...selected,
      };
      return await deliver(bootstrap, frame, "claude-status-line", undefined, stages);
    }

    const stdin = stages.stdin ?? process.stdin;
    const read = await readBoundedStdin(
      stdin,
      MAX_NATIVE_HOOK_STDIN_BYTES,
      cappedStageMs(stages.timeouts?.stdinMs ?? NATIVE_HOOK_STDIN_TIMEOUT_MS, stages.windowsArgvDeadlineAtMs),
    );
    if (read.kind === "timeout") return deliver(bootstrap, failureFrame(bootstrap, "input-timeout"), "failure", "input-timeout", stages);
    if (read.kind === "unavailable") return deliver(bootstrap, failureFrame(bootstrap, "input-unavailable"), "failure", "input-unavailable", stages);
    if (read.kind === "too-large") return deliver(bootstrap, failureFrame(bootstrap, "input-too-large"), "failure", "input-too-large", stages);

    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
    } catch {
      return deliver(bootstrap, failureFrame(bootstrap, "input-not-utf8"), "failure", "input-not-utf8", stages);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return deliver(bootstrap, failureFrame(bootstrap, "input-malformed"), "failure", "input-malformed", stages);
    }
    const selected = sanitizeNativeHookProviderInput(parsed, bootstrap.backend);
    if (!selected.ok) {
      // A Claude source whose Stop-family snapshot alone was refused reports that
      // one closed reason beside the refused boundary's own validated metadata, so
      // its observer can withdraw what that boundary spoke for without treating the
      // boundary as an event whose kind it never saw. Every other failure of this
      // source, and every other backend, keeps the ordinary reason and no metadata.
      // Nothing is delivered in any case: a refused array is refused whole wherever
      // it arrives.
      const rejectedSnapshotBoundary = selected.rejectedSnapshotBoundary;
      if (bootstrap.backend === "claude" && rejectedSnapshotBoundary !== undefined) {
        const reason = "background-snapshot-rejected";
        return deliver(bootstrap, {
          ...failureFrame(bootstrap, reason),
          rejectedSnapshotBoundary,
        }, "failure", reason, stages);
      }
      return deliver(bootstrap, failureFrame(bootstrap, selected.reason), "failure", selected.reason, stages);
    }
    // Selection already returned only closed metadata; build the auth fields
    // last so no selected value can overwrite them.
    const metadata = projectSelectedMetadata(selected.metadata, bootstrap.backend);
    const base = eventFrame(bootstrap, metadata);
    const needsTitleOrdering = metadata.hook_event_name === "SessionStart" && metadata.source !== "resume";
    const frame: NativeHookEventFrame = (!needsTitleOrdering || bootstrap.claudeStatusLineOrdering === true)
      && nativeHookRelayStampApplies(bootstrap.backend, metadata)
      ? { ...base, relayStartedAtMs }
      : base;
    // #682 selects first and keeps its exact behavior. The Windows daemon
    // announcement is this attempt's only other attachment, is asked about only
    // when the #682 family produced nothing (so one frame can never carry both
    // families), and only for an attempt whose credentials came from the closed
    // Windows argv route locator: an inline, unmarked, or environment-marked
    // route, any other platform, a subagent, a statusLine run, or an unusable
    // announcement attaches nothing at all.
    const announced = announcedEventFrame(frame, metadata, env);
    const windowsDaemon = announced === undefined && resolved.windowsArgvRoute
      ? windowsDaemonAnnouncedEventFrame(frame, metadata, env, relayPlatform(options))
      : undefined;
    const attachment = announced ?? windowsDaemon;
    // The ordinary broker exchange starts first and is unchanged; the Windows
    // sibling branch only runs beside it and both settle before the hook exits.
    // An attachment that cannot fit the unchanged frame bound is dropped by the
    // same path that drops #682's, never the event it rode on.
    const ordinary = attachment === undefined
      ? deliver(bootstrap, frame, "event", undefined, stages)
      : deliver(bootstrap, attachment, "event", undefined, stages, frame);
    // A Windows argv-marked attempt never hands its route credential to the
    // separate direct-custody branch: that branch has its own budget outside
    // this attempt's one deadline, and the route-backed daemon announcement
    // already rides the ordinary frame. Every other attempt runs it unchanged.
    const [outcome] = await Promise.all([
      ordinary,
      resolved.windowsArgvRoute ? Promise.resolve() : windowsClaudeHookBranch(bootstrap, metadata, env, stages),
    ]);
    return outcome;
  } catch {
    // No provider text, token, or path is ever included in an outcome.
    return { status: "error" };
  }
}

/**
 * The provider command hook invokes this compiled module directly. Always exit
 * zero and never write stdout/stderr: a hook observer must not authorize,
 * deny, or block the native operation even when its own delivery failed.
 */
if (require.main === module) {
  const argv = process.argv.slice(2);
  void runNativeHookRelay({
    argv,
    claudeStatusLine: selectNativeHookRelayInvocation(argv).claudeStatusLine,
    readClaudeAttachRoute: async (seedPath, context) => {
      // #911/#912: the closed Windows argv locator reads through the bounded
      // native helper under this read's own budget; the environment marker
      // keeps the canonical store reader. Neither ever falls back to the other.
      const route = context?.channel === "windows-argv"
        ? await (await import("./native-claude-attach-route-windows-relay-read"))
          .readNativeClaudeAttachRouteForWindowsRelay(seedPath, { deadlineAtMs: context.deadlineAtMs ?? Number.NaN })
        : await (await import("./native-claude-attach-routing-store")).readNativeClaudeAttachRoute(seedPath);
      return route === undefined ? undefined : { hook: route.statusBootstrap, generation: route.statusBootstrap.generation };
    },
  }).then(
    () => process.exit(0),
    () => process.exit(0),
  );
}
