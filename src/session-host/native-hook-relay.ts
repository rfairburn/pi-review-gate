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
} from "./native-hook-protocol";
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
  readonly timeouts?: {
    readonly stdinMs?: number;
    readonly connectMs?: number;
    readonly ackMs?: number;
    /** #912: bound on one durable attach-route read; `0` or less never expires. */
    readonly routeMs?: number;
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
) => NativeClaudeAttachRoute | undefined | Promise<NativeClaudeAttachRoute | undefined>;

/** Marker state. Only the branch that reads the route ever holds its path. */
type ClaudeAttachRouteMarker =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "path"; readonly path: string };

/** Outcome of one route read, closed and path-free. */
type ClaudeAttachRouteRead =
  | { readonly kind: "legacy" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "route"; readonly route: NativeClaudeAttachRoute };

/**
 * Classifies the route marker. Only the pointer's own shape is checked here —
 * absolute, bounded, control-free — because that is all this side can honestly
 * prove before handing the exact path to the canonical reader, which owns the
 * ownership, permission, regular-file, and content validation.
 */
function selectClaudeAttachRouteMarker(env: NodeJS.ProcessEnv): ClaudeAttachRouteMarker {
  const value = env[CLAUDE_ATTACH_ROUTE_ENV];
  if (value === undefined) return { kind: "absent" };
  if (typeof value !== "string" || value.length === 0
    || Buffer.byteLength(value, "utf8") > MAX_CLAUDE_ATTACH_ROUTE_PATH_BYTES
    || !isAbsolute(value) || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)) return { kind: "invalid" };
  return { kind: "path", path: value };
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
  env: NodeJS.ProcessEnv,
  options: NativeHookRelayOptions,
): Promise<ClaudeAttachRouteRead> {
  const marker = selectClaudeAttachRouteMarker(env);
  if (marker.kind === "absent") return { kind: "legacy" };
  const readRoute = options.readClaudeAttachRoute;
  if (marker.kind !== "path" || readRoute === undefined) return { kind: "unavailable" };
  let pending: Promise<NativeClaudeAttachRoute | undefined>;
  try {
    pending = Promise.resolve(readRoute(marker.path));
  } catch {
    return { kind: "unavailable" };
  }
  // A rejection that lands after the deadline already won is still handled.
  pending = pending.catch(() => undefined);
  const timeoutMs = options.timeouts?.routeMs ?? CLAUDE_ATTACH_ROUTE_READ_TIMEOUT_MS;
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
 */
async function resolveHookBootstrap(
  env: NodeJS.ProcessEnv,
  options: NativeHookRelayOptions,
): Promise<{ readonly bootstrap: NativeHookBootstrap | undefined; readonly routeConsulted: boolean }> {
  const inline = parseNativeHookBootstrapEnv(env[NATIVE_HOOK_BOOTSTRAP_ENV]);
  if (inline !== undefined && inline.backend !== "claude") return { bootstrap: inline, routeConsulted: false };
  const read = await readClaudeAttachRoute(env, options);
  if (read.kind === "legacy") return { bootstrap: inline, routeConsulted: false };
  if (read.kind !== "route") return { bootstrap: undefined, routeConsulted: true };
  const hook = parseNativeHookBootstrap(read.route.hook);
  if (hook === undefined || hook.backend !== "claude") return { bootstrap: undefined, routeConsulted: true };
  // A route that disagrees about which host generation issued its own
  // credential is malformed, not merely old.
  if (read.route.generation !== undefined && read.route.generation !== hook.generation) {
    return { bootstrap: undefined, routeConsulted: true };
  }
  // `claudeStatusLineOrdering` describes the hook this surviving job actually
  // runs — whether its own launch staged the statusLine command — and a fresh
  // broker registration says nothing about that. So the flag is carried over
  // from the valid inline Claude bootstrap while the endpoint, token,
  // generation, and instance id come exclusively from the route: a fresh
  // registration can neither disable ordering for a job that has a status line
  // nor enable it for an older job that never staged one.
  if (inline === undefined) return { bootstrap: hook, routeConsulted: true };
  const { claudeStatusLineOrdering: _fromRoute, ...credentials } = hook;
  return {
    bootstrap: inline.claudeStatusLineOrdering === true
      ? { ...credentials, claudeStatusLineOrdering: true }
      : credentials,
    routeConsulted: true,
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
): NativeHookRelayOptions {
  if (!routeConsulted) return options;
  return {
    ...options,
    timeouts: {
      ...options.timeouts,
      stdinMs: options.timeouts?.stdinMs ?? CLAUDE_HOOK_MARKED_STDIN_BUDGET_MS,
      connectMs: options.timeouts?.connectMs ?? CLAUDE_HOOK_MARKED_CONNECT_BUDGET_MS,
      ackMs: options.timeouts?.ackMs ?? CLAUDE_HOOK_MARKED_ACK_BUDGET_MS,
    },
  };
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
  timeoutMs: { readonly connect: number; readonly ack: number },
): Promise<NativeHookRelayStatus> {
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
      try {
        socket.write(line);
      } catch {
        finish("unreachable", true);
        return;
      }
      ackTimer = setTimeout(() => finish("ack-timeout", true), timeoutMs.ack);
      ackTimer.unref?.();
    });
    connectTimer = setTimeout(() => finish("unreachable", true), timeoutMs.connect);
    connectTimer.unref?.();
  });
}

async function deliver(
  bootstrap: NativeHookBootstrap,
  frame: NativeHookFrame,
  delivered: NonNullable<NativeHookRelayOutcome["delivered"]>,
  failure: NativeHookFailureReason | undefined,
  options: NativeHookRelayOptions,
  withoutAttachment?: NativeHookEventFrame,
): Promise<NativeHookRelayOutcome> {
  let line: string;
  try {
    line = encodeNativeHookFrame(frame);
  } catch {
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
  try {
    const env = options.env ?? process.env;
    // #912: one resolution decides which credentials this attempt may use. When
    // the durable route is marked it is the only source; when it is not, this is
    // the pre-#912 inline lane. `undefined` means "no authenticated source":
    // nothing is dialed and nothing is reported.
    const resolved = await resolveHookBootstrap(env, options);
    if (!resolved.bootstrap) return { status: "unconfigured" };
    const bootstrap = resolved.bootstrap;
    // An attempt that consulted a durable route runs this attempt's own stage
    // budgets, so route read + stdin + connect + acknowledgement stay inside the
    // provider's command-hook ceiling. Every other attempt keeps the constants it
    // always had.
    const stages = stageBudgetOptions(options, resolved.routeConsulted);

    if (options.claudeStatusLine === true) {
      if (bootstrap.backend !== "claude") return { status: "unconfigured" };
      const read = await readBoundedStdin(stages.stdin ?? process.stdin, MAX_CLAUDE_STATUS_LINE_STDIN_BYTES,
        stages.timeouts?.stdinMs ?? NATIVE_HOOK_STDIN_TIMEOUT_MS);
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
      stages.timeouts?.stdinMs ?? NATIVE_HOOK_STDIN_TIMEOUT_MS,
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
    const announced = announcedEventFrame(frame, metadata, env);
    // The ordinary broker exchange starts first and is unchanged; the Windows
    // sibling branch only runs beside it and both settle before the hook exits.
    const ordinary = announced === undefined
      ? deliver(bootstrap, frame, "event", undefined, stages)
      : deliver(bootstrap, announced, "event", undefined, stages, frame);
    const [outcome] = await Promise.all([ordinary, windowsClaudeHookBranch(bootstrap, metadata, env, stages)]);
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
  void runNativeHookRelay({
    claudeStatusLine: process.argv.length === 3 && process.argv[2] === CLAUDE_STATUS_LINE_RELAY_ARG,
    readClaudeAttachRoute: async (seedPath) => {
      const route = await (await import("./native-claude-attach-routing-store")).readNativeClaudeAttachRoute(seedPath);
      return route === undefined ? undefined : { hook: route.statusBootstrap, generation: route.statusBootstrap.generation };
    },
  }).then(
    () => process.exit(0),
    () => process.exit(0),
  );
}
