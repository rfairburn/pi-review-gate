/**
 * #736 slice 2: bounded relay entrypoint for the BLOCKING native review hook.
 *
 * The provider runs this compiled module as a short-lived command hook child on
 * its `Stop` and `UserPromptSubmit` events: `node <this entry> <Event>`. It
 * reads exactly one strict-UTF-8, size-bounded JSON document from stdin,
 * selects only the closed allowlist from ./native-review-hook-protocol,
 * authenticates with the fresh per-owned-launch bootstrap carried in
 * NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV, sends one request line to the host's ONE
 * existing local status broker (POSIX Unix socket or Windows named pipe — the
 * same address and the same `net` connect path on every platform, with no shell
 * feature, POSIX signal, or path-joining assumption), and waits for the host's
 * single answer frame.
 * Claude post-tool hooks take a separate path: project only bounded root tool
 * evidence, wait briefly for a receipt, and exit silently on every outcome.
 * That ONE line is the whole request, reviewed assistant text included: nothing
 * is half-sent, the complete line is size-checked against this family's own
 * request bound before it reaches the socket, and the broker validates the
 * complete line before it reserves anything.
 *
 * `argv[2]` is the provider event name and is only a CROSS-CHECK against stdin's
 * own `hook_event_name`: a disagreement is a closed failure, never a guess.
 *
 * Unlike the observe-only hook relay, this one's answer changes what the
 * provider does with the turn, so its output contract is the provider's own:
 *
 *   - allow, no notice      -> no stdout
 *   - allow with a notice   -> {"systemMessage":"…"}
 *   - block                 -> {"decision":"block","reason":"…"} (+ systemMessage)
 *   - any failure           -> {"systemMessage":"pi-review-gate: automatic
 *                              review unavailable for this turn (reason); this
 *                              turn was not reviewed."}
 *   - abandoned wait        -> no stdout at all (see the two guards below)
 *
 * Every path exits zero. A relay failure NEVER emits a decision: reporting an
 * unavailable review as a block would loop the same turn forever, so the
 * transport degrades to "this turn was not reviewed" and lets the provider
 * proceed. The token and the bootstrap are never printed, echoed, or included
 * in any diagnostic.
 *
 * Deadlines cover the stdin read and the connect separately, and there is
 * deliberately NO deadline on the wait for the verdict: the provider's own
 * command-hook timeout governs it, and it kills this child (closing the socket,
 * which aborts the host's review) when the user presses Esc or the wait runs
 * out. What that timeout CANNOT do is guarantee this child dies with the hook:
 * verified live on Windows, the provider runs a command hook through
 * `cmd.exe /C`, its timeout kills only `cmd.exe`, and this Node relay is left
 * ORPHANED — holding a broker connection the host believes it is answering,
 * forever. So the wait for the verdict is additionally watched two ways, both
 * of which abandon the wait rather than end it with a verdict: a parent-liveness
 * probe (the provider process that spawned this hook is gone), and a backstop
 * deadline a minute inside NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS. Either one
 * destroys the held socket — which is what tells the host to abort its review —
 * and exits zero WITHOUT writing anything, because a notice for a turn nobody is
 * waiting for has no reader left. There is still no retry, queue, replay, or
 * second request.
 *
 * #912 durable attach route: a Claude conversation that outlives its host — a
 * daemon background job still running when the host restarts — keeps the hook
 * command the previous host installed, and the review bootstrap that host
 * injected into the provider's environment names a broker endpoint and token
 * that died with it. An opted-in hook environment therefore additionally
 * carries the EXACT path of one private durable route file the CURRENT host
 * maintains (`CLAUDE_ATTACH_ROUTE_ENV`, the same marker the observer lane
 * reads), and this relay then authenticates only with that route's fresh review
 * bootstrap (`review`). The route file is read and validated by the canonical
 * storage reader, which this module reaches only through the injected
 * `readClaudeAttachRoute` seam and never imports.
 *
 * Fail closed, in the provider's own vocabulary: a marked route that is
 * missing, unreadable, expired, malformed, or carries no usable Claude review
 * bootstrap is exactly `unconfigured` — the standard "this turn was not
 * reviewed" notice, never an allow and never a block. The obsolete inline
 * review bootstrap is never a fallback: the answer this relay accepts changes
 * what the provider does with a turn, so a dead host's credential must not be
 * able to speak for the current host's review gate. A non-Claude inline
 * bootstrap is the Codex lane and never consults the route at all.
 *
 * #911/#912 Windows argv route read: a pointer that arrived as the closed
 * Windows argv locator on a Windows launch (and only that pointer) is read by
 * the production entrypoint through the direct local Node reader
 * (./native-claude-attach-route-windows-local-read), with no helper process and
 * no environment or inline fallback, under
 * {@link CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS}. A refused, stale, or
 * late read is the same `unconfigured` notice as every other unusable marked
 * route; the environment marker, the unmarked lane, and this lane's ceilings
 * are unchanged.
 */

import { createHash } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import {
  EVIDENCE_TEXT_TRUNCATION_MARKER,
  MAX_OBSERVED_CONTENT_CHARS,
  OMITTED_DIFF_EVIDENCE,
  boundedStructuredDetail,
  clipMiddle,
  projectObservedToolEvidence,
  retainedPositions,
} from "../evidence";
import { redactSensitiveText, redactSensitiveValue } from "../redaction";
import { isRecord } from "../record-guard";
import type {
  ClaudeReviewEvidenceTool,
  ClaudeReviewToolEventName,
  NativeReviewBootstrap,
  NativeReviewServerFrame,
  NativeReviewToolObservation,
  NativeReviewUnavailableReason,
} from "./native-review-hook-protocol";
import {
  CLAUDE_REVIEW_EVIDENCE_ADAPTER,
  claudeReviewIdentityEvidence,
  MAX_NATIVE_REVIEW_REQUEST_FRAME_BYTES,
  MAX_NATIVE_REVIEW_RESPONSE_FRAME_BYTES,
  MAX_NATIVE_REVIEW_STDIN_BYTES,
  NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV,
  NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS,
  NATIVE_REVIEW_TOOL_OBSERVATION_ACK,
  decodeNativeReviewClientFrame,
  decodeNativeReviewServerFrame,
  encodeNativeReviewRequestFrame,
  encodeNativeReviewToolObservation,
  hasClaudeReviewToolEvidence,
  isClaudeReviewChildAgentId,
  isClaudeReviewRootPayload,
  isClaudeReviewToolEventName,
  isClaudeReviewToolIdentity,
  isClaudeReviewToolName,
  isNativeReviewHookEventName,
  parseNativeReviewBootstrap,
  parseNativeReviewBootstrapEnv,
  redactNativeReviewToolObservation,
  sanitizeNativeReviewProviderInput,
} from "./native-review-hook-protocol";
import {
  parseClaudeReviewManagedToolName,
  projectClaudeManagedToolInput,
  projectClaudeManagedToolResult,
} from "./native-review-managed-evidence";
import { isNativeHookShellLaunchTool } from "./native-hook-protocol";

/** Upper bound for the provider's stdin document read, in milliseconds. */
export const NATIVE_REVIEW_HOOK_STDIN_TIMEOUT_MS = 1500;
/** Upper bound for establishing the local broker connection, in milliseconds. */
export const NATIVE_REVIEW_HOOK_CONNECT_TIMEOUT_MS = 1500;
/** Total time for the one-shot connect, write and receipt, never a review wait. */
export const CLAUDE_REVIEW_TOOL_RECEIPT_TIMEOUT_MS = 750;

/**
 * How often the held wait asks whether the provider process that ran this hook
 * is still there. It is a liveness check on a process that normally outlives
 * the whole wait, so it is cheap and coarse by design: the only thing it can
 * change is abandoning a wait that would otherwise never be answered.
 */
export const NATIVE_REVIEW_HOOK_PARENT_POLL_MS = 400;

/**
 * #912: the child-environment marker whose value is the EXACT path of the
 * current host's private durable attach-route file — the same marker the
 * observer lane reads. Its presence is the hook's whole opt-in, and the
 * previous host's inline review bootstrap stays in the same environment unused.
 * It carries a path only — never a token, endpoint, or generation — and, like
 * every other hook marker, the shared capability sanitizer must drop it from
 * inherited child environments (./launch) so a stale value can never
 * authenticate a later launch.
 */
export const CLAUDE_ATTACH_ROUTE_ENV = "PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE";

/**
 * #912 Windows: the argv locator — the same pointer, in the closed pair
 * `--claude-attach-route <exact seed path>`, for a child whose hosted provider
 * fork dropped the per-launch environment. Restated here for the same reason the
 * marker above is: this one-shot child's dependency closure stays what it was
 * (a focused test pins the two spellings together).
 */
export const CLAUDE_ATTACH_ROUTE_ARG = "--claude-attach-route";

/**
 * Upper bound for one durable-route read, in milliseconds. This lane's provider
 * ceiling is `NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS` (one hour, with the relay's own
 * backstop a full minute inside it), so unlike the observer lane — whose whole
 * stage sequence must finish inside a five-second command hook — this read costs
 * nothing the held wait was not already allowed.
 */
export const CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS = 1000;

/**
 * #911/#912 Windows: the bounded attempt one route read gets when — and only
 * when — the pointer arrived as the closed Windows argv locator on a Windows
 * launch. The value was sized for a cold native route read measured on the
 * reviewed fixture at about 1.25–1.28 s from a fresh Node process, which
 * {@link CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS} cannot carry; the production
 * entrypoint reads the exact seed through the direct local Node reader
 * (./native-claude-attach-route-windows-local-read) inside it. This lane's own
 * ceiling (`NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS`, with the relay's backstop a
 * minute inside it) is unchanged and dwarfs it. The observer, review, and MCP
 * relays each restate this value; a focused test pins the three. A
 * Windows argv read is always bounded: a non-positive `routeMs` override does
 * not unbound it.
 */
export const CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS = 2_200;

/** Largest route-pointer value this hook will hand to the canonical reader. */
const MAX_CLAUDE_ATTACH_ROUTE_PATH_BYTES = 4096;

/**
 * The closed projection of one durable attach route as the REVIEW lane
 * consumes it: `review` is the current host's fresh review bootstrap and
 * `generation` the current host generation it was issued under. The observer
 * lane reads `hook` from the same record (./native-hook-relay). The canonical
 * reader/validator lives in the storage lane; here a route is only ever a
 * SOURCE of credentials, never an authority of its own, so the credential this
 * lane takes from it is re-validated with this module's own strict parser.
 */
export interface NativeClaudeAttachRoute {
  readonly generation?: string;
  readonly review?: NativeReviewBootstrap;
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
export type NativeReviewHookRelayArgvRoute =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "path"; readonly path: string };

/**
 * The closed shape of this child's own argv when it carries a route pointer:
 * exactly the provider event name, the fixed locator flag, and exactly one
 * operand that is a path rather than another flag — nothing else, and in that
 * order, because this is the command the host generated and the provider
 * reproduces verbatim.
 *
 * Anything else that mentions the locator is `invalid`, never `absent`: a marker
 * in the wrong slot, spelled `--claude-attach-route=<value>`, doubled, missing
 * its operand, or sharing the command line with an unexpected token means this
 * child WAS marked and its pointer cannot be trusted. A marked child with no
 * usable route is the standard not-reviewed notice — never a silent return to
 * the previous host generation's inline review bootstrap.
 */
export function selectNativeReviewHookRelayArgvRoute(argv: readonly string[]): NativeReviewHookRelayArgvRoute {
  // Unmarked invocations are untouched by this rule, exactly as before.
  if (!argv.some((token) => token === CLAUDE_ATTACH_ROUTE_ARG || token.startsWith(`${CLAUDE_ATTACH_ROUTE_ARG}=`))) {
    return { kind: "absent" };
  }
  const [event, flag, operand] = argv;
  if (argv.length !== 3 || flag !== CLAUDE_ATTACH_ROUTE_ARG || !operand || operand.startsWith("--")
    || (!isNativeReviewHookEventName(event) && !isClaudeReviewToolEventName(event))) return { kind: "invalid" };
  return { kind: "path", path: operand };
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
 *   child with no usable route is the standard not-reviewed notice.
 *
 * At most one channel may speak for a launch: two pointers is a conflict, never
 * a precedence or a merge.
 */
async function selectClaudeAttachRouteMarker(
  env: NodeJS.ProcessEnv,
  fromArgv: NativeReviewHookRelayArgvRoute,
  platform: NodeJS.Platform,
): Promise<ClaudeAttachRouteMarker> {
  const fromEnvironment = env[CLAUDE_ATTACH_ROUTE_ENV];
  if (fromEnvironment === undefined) {
    if (fromArgv.kind === "absent") return { kind: "absent" };
    if (fromArgv.kind === "invalid") return { kind: "invalid" };
    // Loaded only for an argv-marked call, so an ordinary review child does not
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
 * unusable" and answers with the standard not-reviewed notice.
 *
 * The deadline timer is deliberately NOT unref'd, unlike this relay's connect,
 * poll, and backstop timers: this read happens before any stream or socket
 * handle exists, so an async reader that never settles and holds no handle would
 * otherwise let this short-lived child exit zero with NOTHING written — a turn
 * the provider could not tell apart from a quiet allow. It is cleared the moment
 * the read or the deadline wins, so it never keeps the process alive past this
 * attempt.
 */
async function readClaudeAttachRoute(
  marker: ClaudeAttachRouteMarker,
  options: NativeReviewHookRelayOptions,
): Promise<ClaudeAttachRouteRead> {
  if (marker.kind === "absent") return { kind: "legacy" };
  const readRoute = options.readClaudeAttachRoute;
  if (marker.kind !== "path" || readRoute === undefined) return { kind: "unavailable" };
  const windowsArgv = marker.channel === "windows-argv";
  const requestedMs = options.timeouts?.routeMs
    ?? (windowsArgv ? CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS : CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS);
  // A Windows argv read is always bounded; every other read keeps its option.
  const timeoutMs = windowsArgv && !(requestedMs > 0) ? CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS : requestedMs;
  // The read's one absolute deadline, fixed before the reader is invoked.
  const readDeadlineAtMs = windowsArgv ? performance.now() + timeoutMs : undefined;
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
          timer = setTimeout(() => resolve(undefined), timeoutMs);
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
 * The review bootstrap this relay authenticates with, or `undefined` for
 * "no authenticated review source".
 *
 * - No route marker: exactly the pre-#912 lane, inline bootstrap only.
 * - A non-Claude inline bootstrap: the Codex lane, for which the Claude route is
 *   not a channel and whose behavior is unchanged, marker or no marker.
 * - A marked route: the route's fresh Claude review bootstrap, re-validated
 *   here, and nothing else. The inline value is never consulted again, so a
 *   broken route can neither resurrect an obsolete credential nor invent a
 *   review authority the current host never issued.
 */
async function resolveReviewBootstrap(
  env: NodeJS.ProcessEnv,
  options: NativeReviewHookRelayOptions,
): Promise<NativeReviewBootstrap | undefined> {
  const inline = parseNativeReviewBootstrapEnv(env[NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]);
  const argvRoute = selectNativeReviewHookRelayArgvRoute(options.argv ?? process.argv.slice(2));
  // The Codex lane's shortcut applies only to a child this host did NOT mark in
  // its own command line: a marked invocation is examined first, so a broken or
  // foreign locator cannot be bypassed by an inherited non-Claude marker.
  if (argvRoute.kind === "absent" && inline !== undefined && inline.backend !== "claude") return inline;
  const marker = await selectClaudeAttachRouteMarker(env, argvRoute, options.platform ?? process.platform);
  const read = await readClaudeAttachRoute(marker, options);
  if (read.kind === "legacy") return inline;
  if (read.kind !== "route") return undefined;
  const review = parseNativeReviewBootstrap(read.route.review);
  if (review === undefined || review.backend !== "claude") return undefined;
  // A route that disagrees about which host generation issued its own
  // credential is malformed, not merely old.
  if (read.route.generation !== undefined && read.route.generation !== review.generation) return undefined;
  return review;
}

/**
 * The relay's own backstop on the held wait: the provider's hook timeout minus a
 * minute. This is NOT a review timeout — a legitimate review is allowed to run
 * right up to the provider's ceiling — it is the orphan guard for the case the
 * provider's timeout cannot reach, where the hook's shell died and this child
 * was left holding the connection. It is strictly longer than any host-side
 * review deadline, so a review the host is still working on is never abandoned
 * by the relay.
 */
export const NATIVE_REVIEW_HOOK_RELAY_DEADLINE_MS = NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS * 1000 - 60_000;

/** The one notice shown to the user when no verdict could be obtained. */
export function nativeReviewUnavailableMessage(reason: NativeReviewUnavailableReason): string {
  return `pi-review-gate: automatic review unavailable for this turn (${reason}); this turn was not reviewed.`;
}

/**
 * Observed relay outcome. It carries the closed reason for a failure and, for a
 * delivered answer, that answer's own closed shape — never provider text, a
 * token, a path, or the block reason itself.
 *
 * The one outcome with NO `reason` is a wait this relay abandoned because its
 * provider parent died or its own backstop fired: nothing was written, so there
 * is no notice this value could account for.
 */
export interface NativeReviewHookRelayOutcome {
  readonly status: "allow" | "block" | "unavailable" | "observation-acknowledged";
  /** The closed reason, when no verdict was obtained. */
  readonly reason?: NativeReviewUnavailableReason;
}

/** Narrow injectable seams for tests; production uses process stdin/stdout and net.connect. */
export interface NativeReviewHookRelayOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly connect?: (socketPath: string) => Socket;
  /** The provider event name from argv[2]; absence reads the real `process.argv`. */
  readonly event?: string;
  /**
   * #912: this child's own argv (`process.argv.slice(2)` shape, event name
   * first). With no value the real process argv is read; tests inject their own
   * to exercise the closed route-locator pair.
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
    readonly toolReceiptMs?: number;
    /** #912: bound on one durable attach-route read; `0` or less never expires. */
    readonly routeMs?: number;
  };
  /**
   * #912 seam for the durable attach route: the canonical storage reader
   * (`readNativeClaudeAttachRoute`) for the exact path the route marker names.
   * Wiring it is the host's decision; with no reader injected a marked route is
   * simply unusable, and this relay reports the standard not-reviewed notice
   * rather than ever deciding a turn.
   */
  readonly readClaudeAttachRoute?: ReadClaudeAttachRoute;
  /**
   * Injectable seams for the two guards on the held wait. Production supplies
   * none of them and uses the real `process.ppid` probe and the constants above.
   */
  readonly watchdog?: {
    /**
     * True while the process that spawned this hook is still alive. It is called
     * on an interval, never on the response path, and a throw is read as
     * "alive": a guard that cannot prove the parent is gone must never abandon a
     * review the host is still working on.
     */
    readonly isParentAlive?: () => boolean;
    /** Poll interval in milliseconds; `0` or less never polls. */
    readonly pollMs?: number;
    /** Backstop in milliseconds; `0` or less never fires. */
    readonly deadlineMs?: number;
  };
}

/**
 * The real parent-liveness probe. `process.ppid` is captured once, at relay
 * start, and the parent is gone when either signal says so:
 *
 * - `process.kill(initialPpid, 0)` throws ESRCH — no such process. EPERM means
 *   the process exists and this one may not signal it, which is ALIVE, and any
 *   other errno proves nothing, so only ESRCH abandons the wait.
 * - `process.ppid` no longer equals that captured value — on POSIX a child whose
 *   parent died is reparented, which is exactly the orphan this guard exists for.
 */
function createParentLivenessProbe(): () => boolean {
  const initialPpid = process.ppid;
  return (): boolean => {
    if (process.ppid !== initialPpid) return false;
    try {
      process.kill(initialPpid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
}

type StdinReadResult =
  | { readonly kind: "bytes"; readonly bytes: Buffer }
  | { readonly kind: "too-large" }
  | { readonly kind: "timeout" }
  | { readonly kind: "unavailable" };

/**
 * What the held wait can end as: the host's answer, one closed transport
 * failure the user is told about, or `abandoned` — this relay's own guard fired,
 * so the wait is over, the host has been told by the hangup, and there is
 * nobody left to receive a notice.
 */
type ExchangeResult =
  | { readonly failure: NativeReviewUnavailableReason }
  | { readonly frame: NativeReviewServerFrame; readonly acknowledge?: (error?: Error | null) => void }
  | { readonly abandoned: true };

/**
 * The same bounded stdin reader the observer relay uses: read at most
 * `limitBytes`, never retain a caller-owned buffer through a subarray view, and
 * treat a close without `end` as truncation rather than as data.
 */
function readBoundedStdin(
  stream: NodeJS.ReadableStream,
  limitBytes: number,
  timeoutMs: number,
): Promise<StdinReadResult> {
  return new Promise<StdinReadResult>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let ended = false;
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
    const onEnd = (): void => {
      ended = true;
      finish({ kind: "bytes", bytes: Buffer.concat(chunks, total) });
    };
    const onError = (): void => finish({ kind: "unavailable" });
    const onClose = (): void => {
      // A close without a preceding end means the provider stdin was truncated.
      if (!ended) finish({ kind: "unavailable" });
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

type ClipCallback = (key?: string) => void;
type FieldSelector = (value: unknown, lost: () => void, onClip?: ClipCallback) => unknown;
type ToolFields = Readonly<Record<string, FieldSelector>>;

function selectText(max: number, clipOversized = false): FieldSelector {
  return (value, lost, onClip) => {
    // Never clip unredacted text mid-secret. Tagged media is excluded by the
    // tool selectors; also omit binary controls and encoded media URLs in
    // otherwise text-only fields. When enabled, oversized text keeps both
    // ends after redaction; the shared projector owns the final evidence budget.
    if (typeof value !== "string"
      || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u2028\u2029]/u.test(value)
      || /\bdata:[^\s,]*;base64,/iu.test(value)) {
      lost();
      return undefined;
    }
    const clip = (text: string): string => clipMiddle(text, max, () => {
      lost();
      onClip?.();
    });
    if (value.length <= max) {
      if (!clipOversized) return value;
      const redacted = redactSensitiveText(value);
      // Keep short raw commands available to the shared classifier. Only a
      // redaction-driven overflow needs the diagnostic head/tail projection.
      return redacted.length <= max ? value : clip(redacted);
    }
    if (!clipOversized) {
      lost();
      return undefined;
    }
    return clip(redactSensitiveText(value));
  };
}

const fieldText = selectText(MAX_OBSERVED_CONTENT_CHARS);
const clippedFieldText = selectText(MAX_OBSERVED_CONTENT_CHARS, true);
// The provider frame is already bounded. Validate file text before clipping,
// leaving room for the full path and JSON framing in the call. A missing
// part of the body does not make the independently retained path untrusted.
const frameText = selectText(MAX_NATIVE_REVIEW_STDIN_BYTES);
// Bound all the edit arguments together below. Clipping old and new strings
// separately first would make the final gap count an intermediate excerpt.
const fileInputText: FieldSelector = (value, lost, onClip) => {
  const text = frameText(value, lost);
  if (typeof text === "string" && text.length > MAX_OBSERVED_CONTENT_CHARS) {
    lost();
    onClip?.();
  }
  return text;
};
const fileText: FieldSelector = (value, lost) => {
  const text = frameText(value, lost);
  if (typeof text !== "string" || text.length <= MAX_OBSERVED_CONTENT_CHARS) return text;
  lost();
  return boundedStructuredDetail(redactSensitiveText(text), MAX_OBSERVED_CONTENT_CHARS - 1_000);
};
const fieldNumber: FieldSelector = (value, lost) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  lost();
  return undefined;
};
const fieldBoolean: FieldSelector = (value, lost) => {
  if (typeof value === "boolean") return value;
  lost();
  return undefined;
};

function selectFields(
  fields: ToolFields,
  value: unknown,
  lost: () => void,
  onClip?: ClipCallback,
): Record<string, unknown> | undefined {
  if (!isRecord(value) || Array.isArray(value)) { lost(); return undefined; }
  const selected: Record<string, unknown> = {};
  for (const [key, select] of Object.entries(fields)) {
    if (!Object.hasOwn(value, key)) continue;
    const retained = select(value[key], lost, onClip ? () => onClip(key) : undefined);
    if (retained !== undefined) selected[key] = retained;
  }
  if (Object.keys(selected).length > 0) return selected;
  lost();
  return undefined;
}

const fieldObject = (fields: ToolFields): FieldSelector => (value, lost, onClip) => selectFields(fields, value, lost, onClip);
const fieldList = (item: FieldSelector, keep?: number): FieldSelector => (value, lost, onClip) => {
  if (!Array.isArray(value)) { lost(); return undefined; }
  const retained: unknown[] = [];
  // Keep a slot for one explicit omitted-range marker so the tail survives
  // instead of being silently discarded by the old head-only projection.
  const limit = keep ?? (value.length > 20 ? 18 : 20);
  for (const position of retainedPositions(value.length, limit)) {
    if (typeof position === "string") {
      lost();
      onClip?.();
      retained.push(position);
      continue;
    }
    const selected = item(value[position], lost, onClip);
    if (selected !== undefined) retained.push(selected);
  }
  return retained;
};

const editFields = { old_string: fileInputText, new_string: fileInputText, replace_all: fieldBoolean };
/** Decides only whether the call was observed whole, by the generic list and text bounds. */
const patchList = fieldList(fieldObject({
  oldStart: fieldNumber, oldLines: fieldNumber, newStart: fieldNumber, newLines: fieldNumber, lines: fieldList(fieldText),
}));
/** Encoded room for one diff inside the shared projector's result detail. */
const MAX_PATCH_DETAIL_CHARS = 48_000;

/**
 * #1222: Claude's structured hunks as one unified diff text, since the generic
 * list cap keeps only 20 lines of a hunk. Redact the complete diff before
 * bounding it, so even a single oversized line has a useful head and tail.
 */
function unifiedPatch(patch: readonly unknown[], lost: () => void): { diff?: string; diffOmitted?: string } {
  const hunks: string[] = [];
  let unreadable = false;
  for (const hunk of patch) {
    if (!isRecord(hunk) || ![hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines].every(Number.isSafeInteger)
      || !Array.isArray(hunk.lines) || !hunk.lines.every((line) => typeof line === "string")) return { diffOmitted: OMITTED_DIFF_EVIDENCE };
    const lines = (hunk.lines as string[]).map((line) =>
      frameText(line, () => { unreadable = true; }) ?? `${line.slice(0, 1)}[line not captured]`);
    hunks.push([`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...lines].join("\n"));
  }
  const diff = boundedStructuredDetail(redactSensitiveText(hunks.join("\n")), MAX_PATCH_DETAIL_CHARS, lost);
  return { diff: diff as string, ...(unreadable ? { diffOmitted: "some lines not captured: unreadable" } : {}) };
}
const searchFields = { pattern: fieldText, path: fieldText };
const matches = { filenames: fieldList(fieldText), numFiles: fieldNumber, truncated: fieldBoolean };

/** Explicit SDK tool fields, not recursive copying (including for unfamiliar tools or fields). */
const shellInput = { command: clippedFieldText, timeout: fieldNumber, run_in_background: fieldBoolean };
const toolFields: Record<ClaudeReviewEvidenceTool, { input: ToolFields; output?: ToolFields }> = {
  Bash: { input: shellInput },
  PowerShell: { input: shellInput },
  Read: { input: { file_path: fieldText, offset: fieldNumber, limit: fieldNumber, pages: fieldText } },
  Write: {
    input: { file_path: fieldText, content: fileInputText },
    output: { type: fieldText, filePath: fieldText, content: fileText, structuredPatch: patchList, userModified: fieldBoolean },
  },
  Edit: {
    input: { file_path: fieldText, ...editFields },
    output: { filePath: fieldText, oldString: fileText, newString: fileText, structuredPatch: patchList, replaceAll: fieldBoolean, userModified: fieldBoolean },
  },
  MultiEdit: {
    input: { file_path: fieldText, edits: fieldList(fieldObject(editFields)) },
    output: { filePath: fieldText, structuredPatch: patchList, userModified: fieldBoolean },
  },
  NotebookEdit: {
    input: { notebook_path: fieldText, cell_id: fieldText, new_source: fileInputText, cell_type: fieldText, edit_mode: fieldText },
    output: { cell_id: fieldText, old_source: fileText, new_source: fileText, cell_type: fieldText, language: fieldText, edit_mode: fieldText, error: clippedFieldText },
  },
  Glob: { input: searchFields, output: { ...matches, totalMatches: fieldNumber, countIsComplete: fieldBoolean } },
  Grep: {
    input: { ...searchFields, glob: fieldText, type: fieldText, output_mode: fieldText, head_limit: fieldNumber, offset: fieldNumber },
    output: { ...matches, mode: fieldText, content: fileText, numLines: fieldNumber, numMatches: fieldNumber },
  },
  WebFetch: {
    input: { url: fieldText, prompt: fieldText },
    output: { url: fieldText, code: fieldNumber, codeText: fieldText, result: clippedFieldText },
  },
  WebSearch: {
    input: { query: fieldText, allowed_domains: fieldList(fieldText), blocked_domains: fieldList(fieldText) },
    output: { query: fieldText, results: fieldList((value, lost) => typeof value === "string"
      ? fieldText(value, lost)
      : selectFields({ content: fieldList(fieldObject({ title: fieldText, url: fieldText })) }, value, lost)) },
  },
};

function selectBashResult(value: unknown, error: unknown, isError: boolean, lost: () => void): string | undefined {
  const output: string[] = [];
  if (isRecord(value) && !Array.isArray(value)) {
    if ((Object.hasOwn(value, "isImage") && value.isImage !== false) || Object.hasOwn(value, "structuredContent")) {
      // A typed media/structured result is not a textual Bash result.
      lost();
    } else {
      for (const key of ["stdout", "stderr"]) {
        if (!Object.hasOwn(value, key)) continue;
        const selected = clippedFieldText(value[key], lost);
        if (typeof selected === "string") output.push(`${key}:\n${selected}`);
      }
    }
    if (value.interrupted === true || Object.hasOwn(value, "backgroundTaskId")
      || Object.hasOwn(value, "persistedOutputPath") || Object.hasOwn(value, "rawOutputPath")) lost();
    if (!output.length) lost();
  } else if (!isError || value !== undefined) lost();
  if (isError) {
    const selected = clippedFieldText(error, lost);
    if (typeof selected === "string") output.push(`error:\n${selected}`);
  }
  // Preserve both streams with explicit boundaries as canonical textual tool
  // output. The shared projector performs the actual evidence redaction/caps.
  return output.length ? output.join("\n") : undefined;
}

const JSON_OMIT = Symbol("omitted-json-value");

const delegatedInputFields: ToolFields = {
  description: clippedFieldText,
  prompt: clippedFieldText,
  subagent_type: clippedFieldText,
  model: clippedFieldText,
  run_in_background: fieldBoolean,
};
const delegatedTaskInputFields: ToolFields = {
  name: clippedFieldText,
  mode: clippedFieldText,
  isolation: clippedFieldText,
};
const delegatedResultFields: ToolFields = {
  agentId: clippedFieldText,
  agentType: clippedFieldText,
  taskId: clippedFieldText,
  status: clippedFieldText,
  description: clippedFieldText,
  prompt: clippedFieldText,
  report: clippedFieldText,
  totalToolUseCount: fieldNumber,
  totalDurationMs: fieldNumber,
  totalTokens: fieldNumber,
  content: delegatedContent,
  output: delegatedContent,
};

function delegatedContent(value: unknown, lost: () => void, onClip?: ClipCallback): unknown {
  if (typeof value === "string") return clippedFieldText(value, lost, onClip);
  if (!Array.isArray(value)) {
    lost();
    return undefined;
  }
  const content: string[] = [];
  for (const position of retainedPositions(value.length, 20)) {
    if (typeof position === "string") {
      lost();
      content.push(position);
      continue;
    }
    const block = value[position];
    if (typeof block === "string") {
      const text = clippedFieldText(block, lost, onClip);
      if (typeof text === "string") content.push(text);
      continue;
    }
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
      lost();
      continue;
    }
    const text = clippedFieldText(block.text, lost, onClip);
    if (typeof text === "string") content.push(text);
  }
  // Keep the result object-shaped for the wire verifier. A top-level content
  // array would otherwise be formatted as bare text and rejected there. The
  // final text selector redacts before clipping and names the omitted range.
  return clippedFieldText(content.join("\n"), lost, onClip);
}

function selectDelegatedFields(fields: ToolFields, value: unknown, lost: () => void): Record<string, unknown> | undefined {
  const selected = selectFields(fields, value, lost);
  if (isRecord(value) && !Array.isArray(value)) {
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(fields, key)) lost();
    }
  }
  return selected;
}

function selectDelegatedResult(response: unknown, lost: () => void): unknown {
  if (typeof response === "string") {
    const report = clippedFieldText(response, lost);
    return report === undefined ? undefined : { report };
  }
  if (Array.isArray(response)) return { content: delegatedContent(response, lost) };
  if (!isRecord(response)) {
    lost();
    return undefined;
  }
  return selectDelegatedFields(delegatedResultFields, response, lost);
}

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value) as unknown;
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function isMediaMime(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const mime = value.toLowerCase();
  return /^(image|audio|video)(?:\/|$)/u.test(mime)
    || /^(application\/(pdf|octet-stream)|pdf)(?:;|$)/u.test(mime);
}

function isMediaJson(value: Record<string, unknown>): boolean {
  const type = Object.getOwnPropertyDescriptor(value, "type")?.value;
  return (typeof type === "string" && /^(image|audio|video|document|pdf)$/iu.test(type.toLowerCase()))
    || ["mimeType", "mediaType", "media_type"].some((key) => isMediaMime(Object.getOwnPropertyDescriptor(value, key)?.value))
    || ["base64", "blob", "bytes", "buffer", "imageBytes", "contentBytes"].some((key) => Object.hasOwn(value, key));
}

function sensitiveJsonKey(key: string): boolean {
  const assignment = `${JSON.stringify(key)}: null`;
  return redactSensitiveText(assignment) !== assignment;
}

function omitJsonKey(key: string, media: boolean, value: unknown): boolean {
  const normalized = key.toLowerCase();
  if (normalized === "transcript_path" || normalized === "agent_transcript_path" || normalized === "transcriptpath") return true;
  if (["base64", "blob", "bytes", "buffer", "imagebytes", "contentbytes"].includes(normalized)) return true;
  if (media && ["data", "content"].includes(normalized)) return true;
  return normalized === "data" && typeof value === "string" && /^data:.*;base64,/iu.test(value);
}

/** Copy only JSON-shaped, bounded tool data; never recursively retain media or provider transcripts. */
function projectJsonValue(
  input: unknown,
  lost: () => void,
  depth = 0,
  media = false,
  onClip?: ClipCallback,
): unknown {
  if (input === null || typeof input === "boolean") return input;
  if (typeof input === "number") return Number.isFinite(input) ? input : (lost(), JSON_OMIT);
  if (typeof input === "string") return clippedFieldText(input, lost, onClip) ?? JSON_OMIT;
  if (depth >= 6 || input === undefined || (typeof input !== "object" && typeof input !== "function")) {
    lost();
    return JSON_OMIT;
  }
  if (Array.isArray(input)) {
    if (input.length > 20) lost();
    const result: unknown[] = [];
    // Reserve a slot for the shared omission marker before reading values.
    // This keeps provider-controlled wide arrays bounded during projection;
    // the shared formatter still owns the final evidence rendering.
    const positions = retainedPositions(input.length, input.length > 20 ? 18 : 20);
    for (const position of positions) {
      if (typeof position === "string") {
        lost();
        result.push(position);
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(input, String(position));
      if (!descriptor) continue;
      if (!("value" in descriptor)) {
        lost();
        continue;
      }
      const projected = projectJsonValue(descriptor.value, lost, depth + 1, media, onClip);
      if (projected !== JSON_OMIT) result.push(projected);
    }
    return result;
  }
  if (!isPlainJsonRecord(input)) {
    lost();
    return JSON_OMIT;
  }
  let mediaHere = media;
  try {
    mediaHere = media || isMediaJson(input);
  } catch {
    lost();
    return JSON_OMIT;
  }
  const result: Record<string, unknown> = {};
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(input);
  } catch {
    lost();
    return JSON_OMIT;
  }
  if (keys.length > 30) lost();
  const positions = retainedPositions(keys.length, keys.length > 30 ? 28 : 30);
  for (const position of positions) {
    if (typeof position === "string") {
      lost();
      result[EVIDENCE_TEXT_TRUNCATION_MARKER.trimStart()] = position;
      continue;
    }
    const key = keys[position];
    if (key === undefined) continue;
    if (typeof key !== "string") {
      lost();
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor?.enumerable) continue;
    if (!("value" in descriptor)) {
      lost();
      continue;
    }
    if (omitJsonKey(key, mediaHere, descriptor.value)) {
      lost();
      continue;
    }
    if (sensitiveJsonKey(key)) {
      result[key] = "[REDACTED]";
      continue;
    }
    const projected = projectJsonValue(descriptor.value, lost, depth + 1, mediaHere, onClip);
    if (projected !== JSON_OMIT) result[key] = projected;
  }
  return result;
}

function projectMcpInput(input: unknown, lost: () => void): Record<string, unknown> | undefined {
  try {
    const projected = projectJsonValue(input, lost);
    const bounded = boundMcpProjectedJson(projected, lost);
    const value = typeof bounded === "string" ? { input: bounded } : bounded;
    if (!isPlainJsonRecord(value)) return undefined;
    // The shared input formatter treats these aliases as plaintext commands.
    // Wrap only those MCP inputs; ordinary arguments retain their shape while
    // this lane has its own JSON-safe fallback for the non-shell wire check.
    const commandAlias = ["command", "cmd", "script", "chars"]
      .some((key) => typeof value[key] === "string");
    return commandAlias ? { input: value } : value;
  } catch {
    lost();
    return undefined;
  }
}

const MAX_MCP_PROJECTED_JSON_CHARS = MAX_OBSERVED_CONTENT_CHARS * 2;

/** Keep an oversized MCP payload's redacted head and tail ahead of Pi's ingress
 * budget, which otherwise spends its room on the first long entries. The
 * shared projector still formats the single resulting value and owns the wire
 * evidence rendering; this is not a second evidence field. */
function boundMcpProjectedJson(value: unknown, lost: () => void): unknown {
  if (value === undefined || value === JSON_OMIT) return value;
  let encoded: string;
  try {
    encoded = JSON.stringify(redactSensitiveValue(value), null, 2) ?? "";
  } catch {
    lost();
    return undefined;
  }
  if (encoded.length <= MAX_MCP_PROJECTED_JSON_CHARS) return value;
  // The shared structured projector redacts strings again. Decode escaped
  // newlines immediately after redaction markers first, so ASSIGNMENT_RE cannot
  // consume the escaped newline and the safe text following it.
  const diagnostic = encoded.replace(/(\[REDACTED\])\\n/g, "$1\n");
  return clipMiddle(diagnostic, MAX_OBSERVED_CONTENT_CHARS, lost);
}

function projectMcpResult(response: unknown, lost: () => void): unknown {
  try {
    if (response === undefined) {
      lost();
      return undefined;
    }
    if (typeof response === "string") {
      const output = clippedFieldText(response, lost);
      return output === undefined ? undefined : { output };
    }
    if (response === null || Array.isArray(response) || !isRecord(response)) {
      const projected = projectJsonValue(response, lost);
      return projected === JSON_OMIT ? undefined
        : { payload: boundMcpProjectedJson(projected, lost) };
    }
    if (isMediaJson(response)) {
      const projected = projectJsonValue(response, lost);
      if (projected === JSON_OMIT) return undefined;
      const bounded = boundMcpProjectedJson(projected, lost);
      return typeof bounded === "string" ? { payload: bounded } : bounded;
    }
    const content = Object.getOwnPropertyDescriptor(response, "content");
    const structured = Object.getOwnPropertyDescriptor(response, "structuredContent");
    if (!content && !structured) {
      const projected = projectJsonValue(response, lost);
      if (projected === JSON_OMIT) return undefined;
      const bounded = boundMcpProjectedJson(projected, lost);
      return typeof bounded === "string" ? { payload: bounded } : bounded;
    }
    // MCP's transport envelope is not additional tool evidence. Project only
    // its payload, never isError/error or unrelated provider metadata. The
    // payload wrapper keeps the canonical detail JSON-shaped for verification.
    const result: Record<string, unknown> = {};
    if (content?.enumerable && "value" in content) {
      const projected = projectJsonValue(content.value, lost);
      if (projected !== JSON_OMIT) {
        result.payload = boundMcpProjectedJson(projected, lost);
      }
    }
    if (structured?.enumerable && "value" in structured) {
      const projected = projectJsonValue(structured.value, lost);
      if (projected !== JSON_OMIT) {
        result.structuredContent = boundMcpProjectedJson(projected, lost);
      }
    }
    return Object.keys(result).length === 0 ? undefined : result;
  } catch {
    lost();
    return undefined;
  }
}

type ObservedToolProjection = ReturnType<typeof projectObservedToolEvidence>;

/** Keep the summary derived from the exact bounded detail that will cross the
 * wire. The shared formatter can clip a structured detail after deriving its
 * first summary; reprojecting the retained JSON makes both canonical displays
 * verifiable at ingress without retaining a second/raw representation. */
function stabilizeClippedProjection(
  projected: ObservedToolProjection,
  common: { toolName: string; adapter: string; observationId: string },
  stage: "start" | "end",
  isError?: boolean,
): ObservedToolProjection {
  const detail = projected.event.detail;
  if (!projected.incomplete || detail === undefined
    || !/\[\.\.\. truncated: (?:characters|entries|items) \d+-\d+ of \d+ omitted \.\.\.\]|fields \d+-\d+ of \d+ omitted|\[\.\.\. truncated \.\.\.\]/u.test(detail)) return projected;
  try {
    const decoded: unknown = JSON.parse(detail);
    if (!isRecord(decoded) || Array.isArray(decoded)) return projected;
    const again = stage === "start"
      ? projectObservedToolEvidence({ ...common, stage, toolInput: decoded })
      : projectObservedToolEvidence({ ...common, stage, result: decoded, isError });
    if (again.event.detail !== detail) return projected;
    return { ...projected, event: { ...projected.event, summary: again.event.summary } };
  } catch {
    return projected;
  }
}

function projectClaudeToolObservation(
  value: unknown,
  event: ClaudeReviewToolEventName,
): NativeReviewToolObservation | undefined {
  if (!isRecord(value) || value.hook_event_name !== event) return undefined;
  const { session_id: sessionId, tool_use_id: toolId, tool_name: toolName } = value;
  if (!isClaudeReviewToolIdentity(sessionId) || !isClaudeReviewToolIdentity(toolId, 200)
    || !isClaudeReviewToolName(toolName)) return undefined;
  const parentToolUseId = value.parent_tool_use_id;
  const hasParent = parentToolUseId !== null && parentToolUseId !== undefined;
  if (hasParent && !isClaudeReviewChildAgentId(parentToolUseId)) return undefined;
  let childAgentId: string | undefined;
  let turnId: unknown;
  if (Object.hasOwn(value, "agent_id")) {
    if (!isClaudeReviewChildAgentId(value.agent_id)) return undefined;
    childAgentId = value.agent_id;
  } else if (hasParent) {
    // Some SDK hook envelopes expose only the parent call. It is still a
    // child scope, never a reason to reclassify the operation as root.
    childAgentId = parentToolUseId;
  } else if (!isClaudeReviewRootPayload(value)) {
    return undefined;
  }
  if (childAgentId === undefined) {
    turnId = value.prompt_id;
    if (!isClaudeReviewToolIdentity(turnId)) return undefined;
  } else {
    const promptId = value.prompt_id;
    const fallbackTurnId = value.turn_id;
    if ((promptId !== undefined && !isClaudeReviewToolIdentity(promptId))
      || (fallbackTurnId !== undefined && !isClaudeReviewToolIdentity(fallbackTurnId))
      || (promptId !== undefined && fallbackTurnId !== undefined && promptId !== fallbackTurnId)) return undefined;
    turnId = promptId ?? fallbackTurnId;
    if (!isClaudeReviewToolIdentity(turnId)) return undefined;
  }
  const response = value.tool_response;
  // #961: an MCP result envelope can report failure on PostToolUse through its
  // explicit error bit. Managed failures remain identity-only below; other MCP
  // results use the bounded projection without copying the transport envelope.
  const isError = event === "PostToolUseFailure" || (toolName.startsWith("mcp__")
    && isRecord(response) && !Array.isArray(response) && response.isError === true);
  // #1222: an interrupted or still-running shell command has no final outcome,
  // even though its hook event is the success one.
  const outcome = !isError && isNativeHookShellLaunchTool(toolName) && isRecord(response)
    && (response.interrupted === true || response.backgroundTaskId != null) ? undefined : isError;
  // #961: every call is named by its exact tool name, call id, and genuine
  // observed outcome (the event it arrived on): a missing result is the fixed
  // identity-only result. A start is never synthesized: an uncaptured input
  // stays absent, so a same-turn response still withholds a possible
  // prior-exchange tail instead of treating an identity as an established start.
  type Edge = NativeReviewToolObservation["result"];
  const identityResult = claudeReviewIdentityEvidence(toolName, toolId, outcome);
  const edges = (call: Edge, result: Edge) => ({
    ...(call !== undefined ? { call } : {}),
    result: result ?? identityResult,
  });
  const managed = parseClaudeReviewManagedToolName(toolName);
  const delegated = (toolName === "Agent" || toolName === "Task") && managed === undefined;
  const thirdPartyMcp = toolName.startsWith("mcp__") && managed === undefined;
  // Unknown tools remain identity/outcome only. Agent/Task and third-party MCP
  // use the explicit bounded projections below; no recursive provider copy.
  if (!hasClaudeReviewToolEvidence(toolName) && managed === undefined && !delegated && !thirdPartyMcp) {
    return {
      sessionId, turnId, toolId,
      ...(childAgentId === undefined ? {} : { childAgentId }),
      result: identityResult, incomplete: true,
    };
  }

  let incomplete = false;
  const lost = (): void => { incomplete = true; };
  const common = { toolName, adapter: CLAUDE_REVIEW_EVIDENCE_ADAPTER, observationId: toolId };
  const projectStart = (toolInput: Record<string, unknown>) => stabilizeClippedProjection(
    projectObservedToolEvidence({ ...common, stage: "start", toolInput }), common, "start",
  );
  const projectEnd = (result: unknown) => stabilizeClippedProjection(
    projectObservedToolEvidence({ ...common, stage: "end", result, isError: outcome }), common, "end", outcome,
  );
  const finish = (
    call: ReturnType<typeof projectObservedToolEvidence> | undefined,
    end: ReturnType<typeof projectObservedToolEvidence> | undefined,
    alwaysIncomplete = false,
  ) => ({
    sessionId, turnId, toolId,
    ...(childAgentId === undefined ? {} : { childAgentId }),
    ...edges(call?.event, end?.event),
    ...(!alwaysIncomplete && call && end && !incomplete && !call.incomplete && !end.incomplete ? {} : { incomplete: true }),
  });
  if (managed !== undefined) {
    // Review Gate's own MCP tools: exact schema projections, never a recursive copy.
    const managedInput = projectClaudeManagedToolInput(managed.tool, value.tool_input, lost);
    // #857: the raw input identifies a SessionSpawn clone, whose response text is withheld.
    const managedResult = projectClaudeManagedToolResult(managed.tool, response, isError, lost, value.tool_input);
    const call = managedInput === undefined ? undefined : projectObservedToolEvidence({ ...common, stage: "start", toolInput: managedInput });
    const end = managedResult === undefined ? undefined
      : projectObservedToolEvidence({ ...common, stage: "end", result: managedResult, isError });
    // Always incomplete: a managed result is a status summary by design, so it
    // never forms a reviewable pair or changes Tools-only review eligibility.
    return finish(call, end, true);
  }
  if (delegated) {
    const fields = { ...delegatedInputFields, ...(toolName === "Task" ? delegatedTaskInputFields : {}) };
    const toolInput = selectDelegatedFields(fields, value.tool_input, lost);
    const call = toolInput === undefined ? undefined : projectStart(toolInput);
    let result: unknown;
    if (isError) {
      const error = clippedFieldText(value.error, lost);
      result = error === undefined ? selectDelegatedResult(response, lost) : { error };
    } else {
      result = selectDelegatedResult(response, lost);
    }
    const end = result === undefined ? undefined : projectEnd(result);
    return finish(call, end);
  }
  if (thirdPartyMcp) {
    const toolInput = projectMcpInput(value.tool_input, lost);
    const call = toolInput === undefined ? undefined : projectStart(toolInput);
    let result: unknown;
    if (isError) {
      const error = clippedFieldText(value.error, lost);
      result = error === undefined ? projectMcpResult(response, lost) : error;
    } else {
      result = projectMcpResult(response, lost);
    }
    const end = result === undefined ? undefined : projectEnd(result);
    return finish(call, end);
  }
  if (!hasClaudeReviewToolEvidence(toolName)) {
    return finish(undefined, undefined);
  }
  const fields = toolFields[toolName];

  let clippedInput = false;
  let clippedOutput = false;
  let toolInput = selectFields(fields.input, value.tool_input, lost, () => { clippedInput = true; });
  const shell = isNativeHookShellLaunchTool(toolName);
  if (toolName === "MultiEdit" && toolInput && !clippedInput
    && JSON.stringify(redactSensitiveValue(toolInput), null, 2).length > MAX_OBSERVED_CONTENT_CHARS) {
    clippedInput = true;
    lost();
  }
  if (clippedInput && !shell && toolInput) {
    const pathKey = toolName === "NotebookEdit" ? "notebook_path" : "file_path";
    const { [pathKey]: path, ...body } = toolInput;
    const identity = path === undefined ? {} : { [pathKey]: path };
    const room = MAX_OBSERVED_CONTENT_CHARS - JSON.stringify(identity, null, 2).length;
    const bound = (candidate: Record<string, unknown>): unknown =>
      boundedStructuredDetail(redactSensitiveValue(candidate), Math.max(1_000, room));
    let bounded = bound(body);
    const rawEdits = isRecord(value.tool_input) ? value.tool_input.edits : undefined;
    if (toolName === "MultiEdit" && Array.isArray(rawEdits)) {
      // Even fewer than twenty large edits can exhaust the detail budget even after each
      // string is clipped. Reselect from the original list with fewer entries
      // so the marker still describes the full list and both ends survive.
      for (const keep of [12, 8, 4, 2]) {
        if (isRecord(bounded)) break;
        if (rawEdits.length <= keep) continue;
        const edits = fieldList(fieldObject(editFields), keep)(rawEdits, lost);
        bounded = bound({ ...body, edits });
      }
    }
    if (isRecord(bounded)) {
      toolInput = { ...identity, ...bounded };
      clippedInput = false; // Only the body was shortened; the path is exact.
    }
  }
  if (shell && typeof toolInput?.command !== "string") lost();
  const project = projectEnd;
  let result: unknown;
  if (shell) result = selectBashResult(response, value.error, isError, lost);
  else if (isError) result = clippedFieldText(value.error, lost);
  else if (toolName === "Read") {
    if (isRecord(response) && response.type === "text") {
      const file = selectFields({
        filePath: fieldText, content: fileText, numLines: fieldNumber, startLine: fieldNumber, totalLines: fieldNumber,
      }, response.file, lost);
      if (file) result = { type: "text", file };
      if (typeof file?.content !== "string" || (isRecord(response.file) && response.file.truncatedByTokenCap === true)) lost();
    } else lost(); // image, PDF, notebook cells, etc. are never copied
  } else if (toolName === "Write" && (!isRecord(response) || (response.type !== "create" && response.type !== "update"))) {
    // The SDK defines exactly two textual Write results. A media or unknown
    // discriminator must not turn an opaque string into reviewable content.
    lost();
  } else if (fields.output) {
    const selected = selectFields(fields.output, response, lost, toolName === "Glob" || toolName === "Grep"
      ? () => { clippedOutput = true; } : undefined);
    // An empty patch can also mean the provider omitted the diff. Compare
    // returned text before redaction, without forwarding the old file.
    if (toolName === "Write" && selected?.type === "update" && typeof selected.content === "string"
      && isRecord(response) && response.content === selected.content && typeof response.originalFile === "string") {
      selected.contentUnchanged = response.originalFile === selected.content;
    }
    // The same fields the Codex lane uses for a provider's unified diff. An
    // empty patch stays an empty list: it can also mean an omitted diff.
    if (selected && isRecord(response) && Array.isArray(response.structuredPatch) && response.structuredPatch.length > 0) {
      // Near the size limit, the listed form still decides completeness, so a
      // shorter or trimmed diff text cannot make an oversized result look whole.
      if (JSON.stringify(selected, null, 2).length > MAX_PATCH_DETAIL_CHARS - 8_000 && project(selected).incomplete) lost();
      delete selected.structuredPatch;
      Object.assign(selected, unifiedPatch(response.structuredPatch, lost));
    }
    result = selected;
    if (isRecord(response) && (response.truncated === true || response.countIsComplete === false)) lost();
  }

  if (clippedOutput && isRecord(result)) {
    // A wide result list has its own omitted-range marker. Bound the already
    // selected object after redaction so the shared projector cannot spend its
    // remaining budget on the head and discard the marker and tail.
    const bounded = boundedStructuredDetail(redactSensitiveValue(result), MAX_OBSERVED_CONTENT_CHARS, lost);
    if (isRecord(bounded)) result = bounded;
    else lost();
  }
  const call = toolInput === undefined ? undefined : projectStart(toolInput);
  if (clippedInput && call) {
    // A clipped input is display evidence only. In particular, do not let
    // shell-write or path classification promote a clipped command/path to authority.
    call.event = { ...call.event, candidatePaths: [], riskSignals: [] };
  }
  let end = result === undefined && !isError ? undefined : project(result);
  if (end?.incomplete && isRecord(result) && result.diff !== undefined) {
    // Too large together: keep the actual diff over the whole texts beside it.
    const { content: _content, oldString: _oldString, newString: _newString, ...compact } = result;
    lost();
    end = project(compact);
    if (end.incomplete) {
      const { diff: _diff, ...bare } = compact;
      end = project({ ...bare, diffOmitted: OMITTED_DIFF_EVIDENCE });
    }
  }
  return finish(call, end);
}

/** No held exchange: even a silent or hostile peer can only cost a short receipt wait. */
function exchangeObservation(
  line: string,
  socketPath: string,
  options: NativeReviewHookRelayOptions,
  isParentAlive: () => boolean,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = options.connect?.(socketPath) ?? createConnection({ path: socketPath });
    const ack = Buffer.from(NATIVE_REVIEW_TOOL_OBSERVATION_ACK, "utf8");
    let matched = 0;
    let settled = false;
    const finish = (acknowledged: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(acknowledged);
    };
    const timer = setTimeout(() => finish(false), options.timeouts?.toolReceiptMs ?? CLAUDE_REVIEW_TOOL_RECEIPT_TIMEOUT_MS);
    socket.on("error", () => finish(false));
    socket.once("close", () => finish(false));
    socket.once("connect", () => {
      try {
        if (!isParentAlive()) { finish(false); return; }
        socket.write(line);
      } catch { finish(false); }
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (chunk.length > ack.length - matched || !chunk.equals(ack.subarray(matched, matched + chunk.length))) {
        finish(false);
        return;
      }
      matched += chunk.length;
      if (matched === ack.length) finish(true);
    });
  });
}

async function runClaudeToolObservation(
  event: ClaudeReviewToolEventName,
  bootstrap: NativeReviewBootstrap | undefined,
  options: NativeReviewHookRelayOptions,
  isParentAlive: () => boolean,
): Promise<NativeReviewHookRelayOutcome> {
  const dropped = { status: "unavailable" } as const;
  try {
    if (bootstrap?.backend !== "claude") return dropped;
    const read = await readBoundedStdin(
      options.stdin ?? process.stdin, MAX_NATIVE_REVIEW_STDIN_BYTES,
      options.timeouts?.stdinMs ?? NATIVE_REVIEW_HOOK_STDIN_TIMEOUT_MS,
    );
    if (read.kind !== "bytes") return dropped;
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes));
    const observation = projectClaudeToolObservation(parsed, event);
    if (!observation) return dropped;
    const { call, result, ...identity } = observation;
    // #961: the projection always names a result edge, so the tool name and
    // its genuine outcome (including an MCP envelope's error bit) are known; a
    // fallback never turns a failure into a success.
    const toolName = (call ?? result)?.toolName;
    const identityResult = toolName === undefined ? undefined
      : claudeReviewIdentityEvidence(
        toolName, identity.toolId, event === "PostToolUseFailure" || result?.isError,
      );
    // Encoding alone only checks the unauthenticated shape. Verify the exact
    // candidate with the broker's redacting decoder too, so an edge that the
    // host would reject cannot strand the observation instead of falling back.
    const deliverable = (candidate: NativeReviewToolObservation): string | undefined => {
      const candidateLine = encodeNativeReviewToolObservation(bootstrap, candidate);
      if (candidateLine === undefined) return undefined;
      const decoded = decodeNativeReviewClientFrame(candidateLine);
      return decoded?.kind === "observation" && redactNativeReviewToolObservation(decoded.frame) !== undefined
        ? candidateLine : undefined;
    };
    const line = deliverable(observation)
      // If combined evidence is over the wire bound or contains an unsafe
      // field, keep a usable edge if possible, name the outcome by identity,
      // never synthesize a start, and never imply completeness.
      ?? (call ? deliverable({ ...identity, call, result: identityResult, incomplete: true }) : undefined)
      ?? (result ? deliverable({ ...identity, result, incomplete: true }) : undefined)
      ?? deliverable({ ...identity, result: identityResult, incomplete: true })
      ?? deliverable({ ...identity, incomplete: true });
    if (!line || !await exchangeObservation(line, bootstrap.socketPath, options, isParentAlive)) return dropped;
    return { status: "observation-acknowledged" };
  } catch {
    return dropped;
  }
}

/**
 * The provider's decision-JSON stdout for one answer frame. An allow with a
 * notice is the only non-empty allow output; a block always carries its reason,
 * which is the text the provider feeds back to its model.
 */
function providerStdoutFor(frame: NativeReviewServerFrame): string {
  if (frame.type === "native_review_error") {
    return `${JSON.stringify({ systemMessage: nativeReviewUnavailableMessage(frame.code) })}\n`;
  }
  if (frame.action === "block") {
    return `${JSON.stringify({
      decision: "block",
      reason: frame.reason ?? "",
      ...(frame.userMessage === undefined ? {} : { systemMessage: frame.userMessage }),
    })}\n`;
  }
  if (frame.userMessage === undefined) return "";
  return `${JSON.stringify({ systemMessage: frame.userMessage })}\n`;
}

/** The unavailable notice, as the exact stdout line the provider receives. */
function unavailableStdoutFor(reason: NativeReviewUnavailableReason): string {
  return `${JSON.stringify({ systemMessage: nativeReviewUnavailableMessage(reason) })}\n`;
}

/**
 * Sends the one request line and waits for the one answer frame. There is no
 * response deadline: the provider's hook timeout governs the wait, and a closed
 * socket (killed hook, broker gone) resolves to `closed` so the caller prints
 * the "not reviewed" notice instead. `frame` is present only for a frame this
 * family's strict decoder accepted.
 *
 * The two guards of the held wait live here, because this is the only stretch
 * where the relay is waiting on somebody else: while the request is outstanding
 * an unref'd poll asks whether the provider parent still exists and an unref'd
 * backstop timer bounds the wait a minute inside the provider's own hook timeout.
 * Either one resolving is `abandoned` — the socket is destroyed first, so the
 * host sees the hang-up and aborts the review it was running — and the caller
 * writes NOTHING for it: the reader of this hook's stdout is gone.
 *
 * `isParentAlive` is built by the caller, at relay entry, so its parent identity
 * predates the stdin read this point is reached through.
 */
function exchange(
  line: string,
  socketPath: string,
  options: NativeReviewHookRelayOptions,
  isParentAlive: () => boolean,
): Promise<ExchangeResult> {
  let socket: Socket;
  try {
    socket = options.connect?.(socketPath) ?? createConnection({ path: socketPath });
  } catch {
    return Promise.resolve({ failure: "unreachable" });
  }
  return new Promise((resolve) => {
    let settled = false;
    let received = Buffer.alloc(0);
    let connectTimer: NodeJS.Timeout | undefined;
    let pollTimer: NodeJS.Timeout | undefined;
    let backstopTimer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (backstopTimer) {
        clearTimeout(backstopTimer);
        backstopTimer = undefined;
      }
      socket.removeListener("data", onData);
      socket.removeListener("close", onClose);
      socket.removeListener("error", onError);
    };
    const finish = (
      result: ExchangeResult,
      destroy: boolean,
    ): void => {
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
      resolve(result);
    };
    // The abandonment path: `finish` destroys the held connection before the wait
    // resolves, which is what tells the broker to abort the review it was running
    // — exactly the hangup a provider that killed its own hook produces.
    const abandon = (): void => finish({ abandoned: true }, true);
    const probeParent = (): void => {
      let alive = true;
      try {
        alive = isParentAlive();
      } catch {
        // A probe that cannot answer is not proof the parent is gone.
        alive = true;
      }
      if (!alive) abandon();
    };

    const onData = (chunk: Buffer): void => {
      // #736 review pass 2: the interval is not the only boundary. A broker that
      // answers quickly can put a verdict on this socket before the first poll
      // ever runs, and a verdict written for a provider that is already gone is a
      // decision nobody asked for. So the parent is checked at the boundary where
      // a verdict would be accepted, and an orphaned relay abandons instead.
      probeParent();
      if (settled) return;
      if (received.length + chunk.length > MAX_NATIVE_REVIEW_RESPONSE_FRAME_BYTES) {
        // An answer that cannot fit this family's own bound is not an answer.
        finish({ failure: "response-invalid" }, true);
        return;
      }
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(0x0a);
      if (newline === -1) return;
      let text: string;
      try {
        // Strict UTF-8: a malformed answer frame is never decoded leniently.
        text = new TextDecoder("utf-8", { fatal: true }).decode(received.subarray(0, newline));
      } catch {
        finish({ failure: "response-invalid" }, true);
        return;
      }
      let frame: NativeReviewServerFrame | undefined;
      try {
        frame = decodeNativeReviewServerFrame(text);
      } catch {
        frame = undefined;
      }
      if (frame?.type === "native_review_response" && frame.action === "block") {
        // Only successful stdout completion acknowledges transport handoff.
        // The broker bounds the remaining socket lifetime; never wait on a
        // second answer, nor keep a child alive for a lost receipt.
        socket.on("error", () => socket.destroy());
        socket.unref();
        const digest = createHash("sha256").update(received.subarray(0, newline + 1)).digest();
        finish({ frame, acknowledge(error) {
          if (error || socket.destroyed || !socket.writable) return void socket.destroy();
          socket.ref();
          socket.end(digest, () => socket.destroy());
        } }, false);
        return;
      }
      finish(frame === undefined ? { failure: "response-invalid" } : { frame }, true);
    };
    const onError = (): void => finish({ failure: "unreachable" }, true);
    const onClose = (): void => finish({ failure: "closed" }, false);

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
      // #736 review pass 2: the other boundary. A connect and a reply can both
      // land between the stdin read finishing and the first poll, so nothing is
      // sent to the host until the parent this relay speaks for is known to be
      // there to receive the answer.
      probeParent();
      if (settled) return;
      try {
        socket.write(line);
      } catch {
        finish({ failure: "unreachable" }, true);
      }
    });
    connectTimer = setTimeout(
      () => finish({ failure: "unreachable" }, true),
      options.timeouts?.connectMs ?? NATIVE_REVIEW_HOOK_CONNECT_TIMEOUT_MS,
    );
    connectTimer.unref?.();

    const pollMs = options.watchdog?.pollMs ?? NATIVE_REVIEW_HOOK_PARENT_POLL_MS;
    if (pollMs > 0) {
      pollTimer = setInterval(probeParent, pollMs);
      // Neither guard may keep this short-lived child alive on its own.
      pollTimer.unref?.();
    }
    const backstopMs = options.watchdog?.deadlineMs ?? NATIVE_REVIEW_HOOK_RELAY_DEADLINE_MS;
    if (backstopMs > 0) {
      backstopTimer = setTimeout(abandon, backstopMs);
      backstopTimer.unref?.();
    }
  });
}

/**
 * Runs one relay attempt. Exported for focused tests; the genuine process
 * entrypoint below is the only automatic invocation. It writes the provider's
 * stdout itself and never throws, never blocks on its own failure, and never
 * prints a token or a path.
 */
export async function runNativeReviewHookRelay(
  options: NativeReviewHookRelayOptions = {},
): Promise<NativeReviewHookRelayOutcome> {
  // #736 review pass 1: the parent identity is captured HERE, as the first act
  // of this relay, before the first await. The stdin read is an await, and on
  // POSIX a parent that dies during it reparents this child — so a probe built
  // later would capture the REPLACEMENT parent as its baseline and never see the
  // orphaning, which is the exact case this guard exists for.
  const isParentAlive = options.watchdog?.isParentAlive ?? createParentLivenessProbe();
  const fail = (reason: NativeReviewUnavailableReason): NativeReviewHookRelayOutcome => {
    return emit(options, { status: "unavailable", reason }, unavailableStdoutFor(reason));
  };
  try {
    const env = options.env ?? process.env;
    const argvEvent = options.event ?? (options.argv ?? process.argv.slice(2))[0];
    // #912: one resolution decides which credentials this attempt may use. When
    // the durable route is marked it is the only source; when it is not, this is
    // the pre-#912 inline lane. `undefined` means no authenticated review
    // source, which is the standard not-reviewed notice and never a decision.
    const bootstrap = await resolveReviewBootstrap(env, options);
    if (isClaudeReviewToolEventName(argvEvent)) return runClaudeToolObservation(argvEvent, bootstrap, options, isParentAlive);
    if (!bootstrap) return fail("unconfigured");
    if (!isNativeReviewHookEventName(argvEvent)) return fail("event-mismatch");

    const read = await readBoundedStdin(
      options.stdin ?? process.stdin,
      MAX_NATIVE_REVIEW_STDIN_BYTES,
      options.timeouts?.stdinMs ?? NATIVE_REVIEW_HOOK_STDIN_TIMEOUT_MS,
    );
    if (read.kind === "timeout") return fail("input-timeout");
    if (read.kind === "unavailable") return fail("input-unavailable");
    if (read.kind === "too-large") return fail("input-too-large");

    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
    } catch {
      return fail("input-not-utf8");
    }
    let parsed: unknown;
    try {
      // `.trim()` tolerates only the trailing newline/CRLF a provider may append
      // after the JSON document; a malformed document is still a closed failure.
      parsed = JSON.parse(text.trim());
    } catch {
      return fail("input-malformed");
    }
    const selected = sanitizeNativeReviewProviderInput(parsed, bootstrap.backend);
    if (!selected.ok) return fail(selected.reason);
    // The cross-check: the event the provider invoked this hook for must be the
    // event its own document names. Never one or the other alone.
    if (selected.selection.event !== argvEvent) return fail("event-mismatch");

    // ONE line is the whole request — reviewed assistant text included. Auth
    // fields are built last so no selected value can overwrite them, and the
    // whole line is size-checked before anything is sent.
    let line: string;
    try {
      line = encodeNativeReviewRequestFrame({
        ...selected.selection,
        version: 1,
        type: "native_review_request",
        instanceId: bootstrap.instanceId,
        generation: bootstrap.generation,
        backend: bootstrap.backend,
        token: bootstrap.token,
      });
    } catch {
      // An admitted selection that cannot fit the closed frame bound is a
      // bounded transport failure, never a partially sent frame.
      return fail("input-too-large");
    }
    if (Buffer.byteLength(line, "utf8") > MAX_NATIVE_REVIEW_REQUEST_FRAME_BYTES) {
      return fail("input-too-large");
    }

    const answered = await exchange(line, bootstrap.socketPath, options, isParentAlive);
    if ("abandoned" in answered) {
      // The provider that ran this hook is gone, or the wait outlived the hook
      // that spawned it. The held socket is already destroyed, so the host
      // aborts the review it was running; this child writes nothing at all —
      // there is no reader left for a notice — and exits zero.
      return { status: "unavailable" };
    }
    if ("failure" in answered) return fail(answered.failure);
    const frame = answered.frame;
    // The provider's stdout for a delivered answer comes from the answer itself,
    // so the mapping and the reported outcome can never disagree.
    if (frame.type === "native_review_error") {
      return emit(options, { status: "unavailable", reason: frame.code }, providerStdoutFor(frame));
    }
    return emit(options, { status: frame.action }, providerStdoutFor(frame), answered.acknowledge);
  } catch {
    // No provider text, token, or path is ever included in an outcome, and a
    // relay's own unexpected failure is never a block.
    return fail("error");
  }
}

/** Streams this relay already guards against asynchronous write failures. */
const guardedStdout = new WeakSet<NodeJS.WritableStream>();

/**
 * Installs the asynchronous stdout error guard once, before anything is written.
 *
 * A provider that stops reading closes the pipe, and Node reports that as an
 * `error` event on the stream — asynchronously, so no surrounding `try/catch`
 * can see it. An unhandled `EPIPE` would end this hook child with a nonzero
 * exit, which is the one outcome its contract forbids. Swallowing it is the
 * correct reading: a verdict or notice the provider never read is a turn this
 * relay did not review, exactly like every other transport failure, and it is
 * never retried or turned into a decision.
 */
function guardStdout(stream: NodeJS.WritableStream): void {
  if (guardedStdout.has(stream)) return;
  guardedStdout.add(stream);
  // A test double may supply a bare writer, so the guard is installed only where
  // the stream can actually report an asynchronous error.
  if (typeof (stream as { on?: unknown }).on === "function") {
    (stream as { on(event: "error", listener: () => void): unknown }).on("error", () => undefined);
  }
}

function emit(
  options: NativeReviewHookRelayOptions,
  outcome: NativeReviewHookRelayOutcome,
  stdoutText: string,
  acknowledge?: (error?: Error | null) => void,
): NativeReviewHookRelayOutcome {
  const stream = options.stdout ?? process.stdout;
  guardStdout(stream);
  try {
    if (acknowledge) stream.write(stdoutText, acknowledge);
    else if (stdoutText.length > 0) stream.write(stdoutText);
  } catch {
    acknowledge?.(new Error("stdout failed"));
    // A provider stdout that fails synchronously is the same closed pipe: the
    // provider sees no decision, which is the same as an unavailable review.
  }
  return outcome;
}

/**
 * The provider command hook invokes this compiled module directly:
 * `node <this entry> <Stop|UserPromptSubmit>`. Always exit zero — including on
 * every failure — and never emit a decision the host did not give.
 *
 * Exit is never forced. A backpressured piped stdout keeps the loop alive until
 * its writes settle, so the complete decision line reaches the provider even
 * when it is slow to read; the provider's own hook timeout remains the outer
 * deadline. The asynchronous stdout error guard above is what makes a provider
 * that stops reading a clean exit rather than a crash.
 */
if (require.main === module) {
  const finish = (): void => {
    process.exitCode = 0;
  };
  void runNativeReviewHookRelay({ readClaudeAttachRoute: async (seedPath, context) => {
    // The Windows argv locator uses a bounded local read, not a helper. The
    // environment marker keeps the canonical store reader. Neither falls back.
    const route = context?.channel === "windows-argv"
      ? await (await import("./native-claude-attach-route-windows-local-read"))
        .readLocalWindowsClaudeAttachRoute(seedPath, context.deadlineAtMs ?? Number.NaN)
      : await (await import("./native-claude-attach-routing-store")).readNativeClaudeAttachRoute(seedPath);
    return route === undefined ? undefined : { review: route.reviewBootstrap, generation: route.statusBootstrap.generation };
  } }).then(finish, finish);
}
