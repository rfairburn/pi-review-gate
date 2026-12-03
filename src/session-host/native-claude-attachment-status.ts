/**
 * Live foreground status of an ATTACHED native Claude conversation (#912).
 *
 * When a saved conversation's exact provider UUID is already running as a
 * Claude Code daemon background job, the host attaches to that job instead of
 * launching a provider run it owns. An attachment has no owned PTY, no hook
 * lane, and no status-reporter connection, so the row has none of the usual
 * foreground sources: what it CAN state comes only from an exact daemon census
 * of that one job. This module turns those readings into the sidebar foreground
 * slice and owns the refresh cadence that keeps it current.
 *
 * It is deliberately independent of the rest of the host: it imports nothing,
 * spawns nothing, opens nothing, and depends on no as-yet-unlanded helper type.
 * The caller supplies one trusted `read(signal)` that answers for the exact
 * live job it already bound, and takes back only the projection below.
 *
 * ## What the CALLER owns (this module proves none of it)
 *
 * - The exact daemon census query itself: which job is the exact current
 *   provider UUID in the recorded workspace, and what that job reports. This
 *   module never discovers, matches, lists, or adopts a job, and never launches,
 *   attaches, resumes, stops, or signals anything. Each query carries its own
 *   bound and answers `unavailable` when that bound expires; this module only
 *   spaces the queries, it does not deadline them.
 * - Liveness. The cadence runs only while the caller keeps this run's signal
 *   un-aborted, so the caller stops it the moment the attachment retires or the
 *   current provider UUID changes. Retirement and UUID change are expressed as
 *   an abort and nothing else: a new attachment gets a NEW run, whose first
 *   sample is its own.
 * - Which projection the host publishes, and every other field of its status
 *   update. In particular this module never claims a background task or shell
 *   count: a daemon job snapshot says nothing about them, so the projection
 *   carries none and the caller leaves its existing counts untouched.
 *
 * ## Honesty rules this module enforces
 *
 * - Only a positively reported state becomes a foreground claim. `idle`,
 *   `busy`, and `waiting` are the provider's own closed values; anything else —
 *   an unavailable answer, a thrown or rejected query, a malformed or unknown
 *   shape — is unknown, and unknown projects nulls. Unknown NEVER becomes
 *   Ready/idle, and a quiet or late query never fabricates one.
 * - The latest valid observation drives `busy`/`pendingInput`. While the
 *   provider cannot report, the projection is nulls (unknown) rather than a
 *   retained stale claim, exactly as an exit or disconnect collapses these
 *   fields to null elsewhere in the host.
 * - A `waiting` job is stopped on input: `busy: false` beside
 *   `pendingInput: true`, the same stopped-on-input foreground the host uses for
 *   any session awaiting a human. It is not an idle claim.
 * - A waiting reason is a concise FIXED string the caller chose (a provider
 *   state code, not prose). It is bounded to one short line and control
 *   characters are stripped; it is carried only beside `waiting`, and nothing
 *   here reads, retains, or echoes transcript, prompt, tool, or job output.
 * - Reads are strictly serial: at most one query is in flight, and the next one
 *   starts no sooner than the interval. The cadence is bounded below and above
 *   so a caller-supplied interval can neither hot-loop nor stall the row. That
 *   ceiling bounds only the SPACING between queries: a query that never settles
 *   holds the last published sample for as long as the caller keeps the run
 *   alive, so each census query carries its own deadline and answers
 *   `unavailable` when that deadline expires.
 * - A result that lands after this run's signal aborts is dropped: nothing is
 *   published for an attachment the caller has already retired, and no further
 *   query is started. The run also stops on that abort even if the query has
 *   not settled yet — the signal is handed to the query so it can stop its own
 *   work, and the caller is never held by a query that does not. The abort is
 *   observed from the moment the query is invoked, so a query that retires the
 *   attachment itself cannot publish its own answer either.
 * - A projection is published only when it actually changes, so a steady state
 *   or a run of failed reads stays one notice instead of spamming the row.
 * - A query or callback that throws is contained: the returned promise settles
 *   normally, a failed read becomes an unknown projection, and the cadence
 *   continues. A host callback that rejects asynchronously is consumed the same
 *   way, so it can neither surface as an unhandled rejection nor stall the row.
 *   This monitor can never fail the host that started it.
 */

/** The closed foreground states the provider reports for one exact live job. */
export type ClaudeAttachmentForegroundState = "idle" | "busy" | "waiting";

/**
 * One reading of the exact live job the caller bound: either the job's own
 * foreground state — with an optional concise fixed reason while `waiting` — or
 * a plain statement that the provider could not report it.
 */
export type ClaudeAttachmentStatusReading =
  | {
    readonly state: ClaudeAttachmentForegroundState;
    /** Caller-chosen fixed reason for `waiting`; never provider or user output. */
    readonly waitingReason?: string;
  }
  | { readonly state: "unavailable" };

/**
 * The foreground slice a host may publish for an attachment. Nulls mean
 * unknown, never Ready and never zero. There are deliberately no background
 * task or shell fields: a daemon job snapshot evidences none, so absence is how
 * "this source claims nothing about background work" is expressed.
 */
export interface ClaudeAttachmentForegroundStatus {
  /** True while the job reports work in the foreground, false when it reports itself idle, null when unknown. */
  readonly busy: boolean | null;
  /** True while the job is stopped awaiting a human, false when it is not, null when unknown. */
  readonly pendingInput: boolean | null;
  /** Bounded fixed reason beside `pendingInput`; null unless positively reported. */
  readonly waitingReason: string | null;
}

/** Default refresh spacing for one live attachment. */
export const CLAUDE_ATTACHMENT_STATUS_DEFAULT_INTERVAL_MS = 2_000;

/** Floor on the refresh spacing: a caller cannot turn this into a hot loop. */
export const CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS = 50;

/** Ceiling on the spacing between queries. It bounds no sample's age: an
 * unsettled query holds the last published projection until the caller aborts
 * this run, so each query must carry its own deadline (see the header). */
export const CLAUDE_ATTACHMENT_STATUS_MAX_INTERVAL_MS = 60_000;

/** Hard bound on one published waiting reason, in characters. */
export const MAX_CLAUDE_ATTACHMENT_WAITING_REASON_CHARS = 96;

/** The one projection of "the provider cannot report", reused as a value. */
const UNKNOWN_STATUS: ClaudeAttachmentForegroundStatus = Object.freeze({
  busy: null,
  pendingInput: null,
  waitingReason: null,
});

/** The one reading of "the provider cannot report", reused as a value. */
const UNAVAILABLE_READING: ClaudeAttachmentStatusReading = Object.freeze({ state: "unavailable" });

/** Options for {@linkcode observeClaudeAttachmentStatus}. */
export interface ClaudeAttachmentStatusObserverOptions {
  /**
   * Reads the exact live job this run is bound to. It receives this run's
   * signal so an in-flight query can be cancelled with the attachment, and its
   * result — or its throw — is never trusted beyond the closed shape above.
   */
  readonly read: (signal: AbortSignal) => ClaudeAttachmentStatusReading | Promise<ClaudeAttachmentStatusReading>;
  /** Receives every CHANGED projection, newest first, and nothing after an abort. */
  readonly onStatus: (status: ClaudeAttachmentForegroundStatus) => void;
  /** Aborts this run: retirement of the attachment or a changed provider UUID. */
  readonly signal: AbortSignal;
  /** Refresh spacing, clamped into [{@link CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS}, {@link CLAUDE_ATTACHMENT_STATUS_MAX_INTERVAL_MS}]. */
  readonly intervalMs?: number;
}

/**
 * Project one provider reading onto the foreground slice a host may publish.
 * Every state this provider did not positively report — unavailable, malformed,
 * unknown, absent — projects nulls, which is unknown and never Ready.
 */
export function projectClaudeAttachmentForeground(
  reading: ClaudeAttachmentStatusReading | null | undefined,
): ClaudeAttachmentForegroundStatus {
  if (reading === null || reading === undefined) return UNKNOWN_STATUS;
  switch (reading.state) {
    case "busy":
      return { busy: true, pendingInput: false, waitingReason: null };
    case "waiting":
      return { busy: false, pendingInput: true, waitingReason: sanitizeWaitingReason(reading.waitingReason) };
    case "idle":
      return { busy: false, pendingInput: false, waitingReason: null };
    default:
      return UNKNOWN_STATUS;
  }
}

/**
 * Watch one exact attached Claude job and publish its foreground status.
 *
 * The first read starts immediately, so a live job is projected without waiting
 * a whole interval; after it, reads run strictly one at a time, spaced by the
 * clamped interval, and only CHANGED projections are published. The returned
 * promise settles when this run's signal aborts — including mid-read, whose
 * late result is dropped even if the query itself never settles — and it never
 * rejects, whatever the query or the callback does.
 */
export async function observeClaudeAttachmentStatus(
  options: ClaudeAttachmentStatusObserverOptions,
): Promise<void> {
  const read = options?.read;
  const onStatus = options?.onStatus;
  const signal = options?.signal;
  // A misconfigured run is a programming error, not a provider state: it
  // publishes nothing rather than inventing a claim.
  if (typeof read !== "function" || typeof onStatus !== "function" || !isAbortSignal(signal)) return;
  const intervalMs = clampInterval(options?.intervalMs);

  let published: ClaudeAttachmentForegroundStatus | null = null;
  while (!signal.aborted) {
    const reading = await settleRead(read, signal);
    // A late answer never survives the abort that retired this attachment: the
    // abort may have landed in the same turn as a settled query, before this
    // continuation ran, and then this run publishes nothing.
    if (reading === ABORTED || signal.aborted) return;
    const status = projectClaudeAttachmentForeground(reading);
    if (!sameStatus(status, published)) {
      published = status;
      // A host callback that throws is contained here, and one that returns a
      // rejected promise is consumed below: the projection was already recorded
      // as published, so neither is retried into a loop or escapes this run.
      try {
        void Promise.resolve(onStatus(status)).catch(() => {});
      } catch {
        // Nothing to retry; the projection stands and the cadence continues.
      }
    }
    if (signal.aborted) return;
    if (await pause(intervalMs, signal)) return;
  }
}

/** Sentinel for "this run's signal aborted before the query settled". */
const ABORTED = Symbol("claude-attachment-status-aborted");

/**
 * Await one query under this run's signal. The query is given the same signal
 * so it can stop its own work; if it does not settle, the abort still ends this
 * run, and whatever the query answers afterwards is discarded here. The abort
 * listener is installed BEFORE the query is invoked, so a query that aborts
 * this run synchronously and then never settles cannot wedge the run.
 */
function settleRead(
  read: (signal: AbortSignal) => ClaudeAttachmentStatusReading | Promise<ClaudeAttachmentStatusReading>,
  signal: AbortSignal,
): Promise<ClaudeAttachmentStatusReading | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise((resolve) => {
    const settle = (value: ClaudeAttachmentStatusReading | typeof ABORTED): void => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = (): void => settle(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    const work = readForeground(read, signal);
    void work.then((reading) => settle(reading), () => settle(UNAVAILABLE_READING));
  });
}

/** Run one query, containing every throw and reducing any shape to the closed reading. */
async function readForeground(
  read: (signal: AbortSignal) => ClaudeAttachmentStatusReading | Promise<ClaudeAttachmentStatusReading>,
  signal: AbortSignal,
): Promise<ClaudeAttachmentStatusReading> {
  try {
    return normalizeReading(await read(signal));
  } catch {
    return UNAVAILABLE_READING;
  }
}

/** Accept only the closed reading shape; every other value is "cannot report". */
function normalizeReading(value: unknown): ClaudeAttachmentStatusReading {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return UNAVAILABLE_READING;
  const state = (value as { readonly state?: unknown }).state;
  if (state === "unavailable") return UNAVAILABLE_READING;
  if (state !== "idle" && state !== "busy" && state !== "waiting") return UNAVAILABLE_READING;
  const reason = (value as { readonly waitingReason?: unknown }).waitingReason;
  if (state !== "waiting" || typeof reason !== "string") return { state };
  return { state, waitingReason: reason };
}

/**
 * Bound one waiting reason to a single short line. This is a length and control
 * character guard only: the caller still owes the fixed-string contract, and
 * nothing here inspects, translates, or stores the wording.
 */
function sanitizeWaitingReason(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return null;
  if (collapsed.length <= MAX_CLAUDE_ATTACHMENT_WAITING_REASON_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_CLAUDE_ATTACHMENT_WAITING_REASON_CHARS - 1)}…`;
}

function sameStatus(left: ClaudeAttachmentForegroundStatus, right: ClaudeAttachmentForegroundStatus | null): boolean {
  return right !== null
    && left.busy === right.busy
    && left.pendingInput === right.pendingInput
    && left.waitingReason === right.waitingReason;
}

function clampInterval(intervalMs: number | undefined): number {
  if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    return CLAUDE_ATTACHMENT_STATUS_DEFAULT_INTERVAL_MS;
  }
  return Math.min(CLAUDE_ATTACHMENT_STATUS_MAX_INTERVAL_MS, Math.max(CLAUDE_ATTACHMENT_STATUS_MIN_INTERVAL_MS, intervalMs));
}

/** Abortable spacing wait: resolves true when the abort arrived first. */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(true);
      return;
    }
    const settle = (aborted: boolean): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(aborted);
    };
    const onAbort = (): void => settle(true);
    const timer = setTimeout(() => settle(false), Math.max(1, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === "object" && value !== null && "aborted" in value && "addEventListener" in value;
}
