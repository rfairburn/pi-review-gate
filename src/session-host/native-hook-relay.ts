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
 */

import { createConnection, type Socket } from "node:net";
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
  };
  /**
   * #682 test seams for the Windows sibling branch only. `observe` receives
   * its separate closed result; nothing about it enters the relay outcome.
   */
  readonly windowsClaudeHook?: WindowsClaudeHookRelayOptions & {
    readonly observe?: (result: WindowsClaudeHookRelayResult) => void;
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
    const bootstrap = parseNativeHookBootstrapEnv(env[NATIVE_HOOK_BOOTSTRAP_ENV]);
    if (!bootstrap) return { status: "unconfigured" };

    if (options.claudeStatusLine === true) {
      if (bootstrap.backend !== "claude") return { status: "unconfigured" };
      const read = await readBoundedStdin(options.stdin ?? process.stdin, MAX_CLAUDE_STATUS_LINE_STDIN_BYTES,
        options.timeouts?.stdinMs ?? NATIVE_HOOK_STDIN_TIMEOUT_MS);
      if (read.kind !== "bytes") return { status: "error" };
      // Parsing, input bounds and transport loss on this command never produce a
      // hook-failure frame, including when the document looks like hook stdin.
      const selected = selectClaudeStatusLineMetadata(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes)));
      if (selected === undefined) return { status: "error" };
      const frame: ClaudeStatusLineFrame = {
        version: 1, type: "claude_status_line", backend: "claude", instanceId: bootstrap.instanceId,
        generation: bootstrap.generation, token: bootstrap.token, relayStartedAtMs, ...selected,
      };
      return await deliver(bootstrap, frame, "claude-status-line", undefined, options);
    }

    const stdin = options.stdin ?? process.stdin;
    const read = await readBoundedStdin(
      stdin,
      MAX_NATIVE_HOOK_STDIN_BYTES,
      options.timeouts?.stdinMs ?? NATIVE_HOOK_STDIN_TIMEOUT_MS,
    );
    if (read.kind === "timeout") return deliver(bootstrap, failureFrame(bootstrap, "input-timeout"), "failure", "input-timeout", options);
    if (read.kind === "unavailable") return deliver(bootstrap, failureFrame(bootstrap, "input-unavailable"), "failure", "input-unavailable", options);
    if (read.kind === "too-large") return deliver(bootstrap, failureFrame(bootstrap, "input-too-large"), "failure", "input-too-large", options);

    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
    } catch {
      return deliver(bootstrap, failureFrame(bootstrap, "input-not-utf8"), "failure", "input-not-utf8", options);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return deliver(bootstrap, failureFrame(bootstrap, "input-malformed"), "failure", "input-malformed", options);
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
        }, "failure", reason, options);
      }
      return deliver(bootstrap, failureFrame(bootstrap, selected.reason), "failure", selected.reason, options);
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
      ? deliver(bootstrap, frame, "event", undefined, options)
      : deliver(bootstrap, announced, "event", undefined, options, frame);
    const [outcome] = await Promise.all([ordinary, windowsClaudeHookBranch(bootstrap, metadata, env, options)]);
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
  void runNativeHookRelay({ claudeStatusLine: process.argv.length === 3 && process.argv[2] === CLAUDE_STATUS_LINE_RELAY_ARG }).then(
    () => process.exit(0),
    () => process.exit(0),
  );
}
