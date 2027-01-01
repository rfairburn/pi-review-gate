/**
 * Viewer side of the optional Review-settings exchange on ONE roster channel.
 *
 * The exchange names one exact current owner run and sends one opaque, bounded
 * UTF-8 JSON envelope (`load` carries none; `save` carries exactly the caller's
 * bytes). Every answer is one fixed union: an owner result, a positively
 * `not-sent` refusal (no bytes reached the transport), or `unknown` after a write
 * was invoked, a reply was lost, or a deadline elapsed. One request is
 * outstanding per channel and its sequence numbers never replay.
 *
 * A load answer is a complete begin/chunk/end transfer whose exact byte count and
 * SHA-256 must match before any payload is handed to the caller; an incomplete,
 * duplicated, reordered, or mismatched transfer never becomes data. The
 * owner-run-scoped policy is a description only, starts unknown, and returns to
 * unknown with the subscription or channel; it is never authority and the owner
 * checks its live opt-in independently for both operations.
 *
 * Everything that belongs to that exchange lives here: request validation, the
 * request number, the one pending request with its submission progress and
 * deadline, the inbound payload, and the described policy. The channel binding
 * keeps negotiation, the run, the ordered send queue (one frame of a save waits
 * there at a time, so every other request keeps its turn), and every decision to
 * fail the channel; it is consulted only through {@link ViewerExchangeAuthority}
 * and {@link ViewerExchangeSend}.
 */

import {
  REVIEW_SETTINGS_EMPTY_SHA256,
  ReviewSettingsPayloadAssembler,
  encodeReviewSettingsEnvelope,
  isReviewSettingsJsonPayload,
  reviewSettingsPayloadLimit,
  type OwnerReviewSettingsPolicyState,
  type PeerReviewSettingsLoadOutcome,
  type PeerReviewSettingsLoadRequest,
  type PeerReviewSettingsNotSentReason,
  type PeerReviewSettingsResult,
  type PeerReviewSettingsSaveOutcome,
  type PeerReviewSettingsSaveRequest,
  type PeerReviewSettingsSendOptions,
  type ReviewSettingsEnvelopeParts,
} from "./peer-review-settings";
import {
  ViewerRequestDeadline,
  viewerAnswer,
  viewerRequestGate,
  type ViewerExchangeAuthority,
  type ViewerExchangeSend,
  type ViewerExchangeVerdict,
} from "./roster-bridge-client-exchange";
import {
  encodeRosterBridgeFrame,
  isRosterBridgeIdentifier,
  type RosterBridgeBounds,
  type RosterBridgeReviewSettingsBeginFrame,
  type RosterBridgeReviewSettingsChunkFrame,
  type RosterBridgeReviewSettingsEndFrame,
  type RosterBridgeReviewSettingsFrame,
  type RosterBridgeReviewSettingsPayloadBeginFrame,
  type RosterBridgeReviewSettingsPayloadChunkFrame,
  type RosterBridgeReviewSettingsPayloadEndFrame,
  type RosterBridgeReviewSettingsResultFrame,
} from "./roster-bridge-protocol";

/**
 * The viewer's optional Review-settings surface. Every method never throws and
 * never surfaces a raw error: it answers `owner-result`, a positively
 * `not-sent` refusal, or `unknown`. `options.stillCurrent` is the caller's own
 * last-instant fence, evaluated synchronously at each transport write boundary.
 * The policy getter is descriptive only and grants nothing.
 */
export interface RosterBridgeReviewSettingsViewer {
  /** True only when this owner acknowledged the optional Review-settings lane. */
  readonly supported: boolean;
  /**
   * The owner's last described opt-in for the current run, or `undefined` while
   * unknown (initially, and after any subscription or channel end). It is a
   * description, never authority; the owner checks its live opt-in itself for
   * both load and save.
   */
  readonly policy: OwnerReviewSettingsPolicyState | undefined;
  load(
    request: PeerReviewSettingsLoadRequest,
    options?: PeerReviewSettingsSendOptions,
  ): Promise<PeerReviewSettingsResult<PeerReviewSettingsLoadOutcome>>;
  save(
    request: PeerReviewSettingsSaveRequest,
    options?: PeerReviewSettingsSendOptions,
  ): Promise<PeerReviewSettingsResult<PeerReviewSettingsSaveOutcome>>;
}

type ReviewSettingsRequestFrame =
  | RosterBridgeReviewSettingsBeginFrame
  | RosterBridgeReviewSettingsChunkFrame
  | RosterBridgeReviewSettingsEndFrame;

/** Every Review-settings frame an owner may send. */
export type ReviewSettingsOwnerFrame = Exclude<RosterBridgeReviewSettingsFrame, ReviewSettingsRequestFrame>;

type ReviewSettingsPayloadFrame =
  | RosterBridgeReviewSettingsPayloadBeginFrame
  | RosterBridgeReviewSettingsPayloadChunkFrame
  | RosterBridgeReviewSettingsPayloadEndFrame;

/** A settlement that carries nothing from the owner, so it fits both operations. */
type ReviewSettingsUnanswered = Exclude<PeerReviewSettingsResult<never>, { readonly kind: "owner-result" }>;

interface ReviewSettingsAttempt<Outcome> {
  readonly begin: RosterBridgeReviewSettingsBeginFrame;
  readonly deadline: ViewerRequestDeadline;
  readonly settle: (result: PeerReviewSettingsResult<Outcome>) => void;
  /** True once any frame of this request has reached the transport boundary. */
  submitted: boolean;
}

interface PendingLoad extends ReviewSettingsAttempt<PeerReviewSettingsLoadOutcome> {
  readonly operation: "load";
  /** The owner's one inbound payload transfer, once its begin arrived. */
  assembly: ReviewSettingsPayloadAssembler | null;
}

interface PendingSave extends ReviewSettingsAttempt<PeerReviewSettingsSaveOutcome> {
  readonly operation: "save";
  /** True once the end frame has reached the transport boundary. */
  endSubmitted: boolean;
}

type PendingRequest = PendingLoad | PendingSave;

type Checked<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly refusal: ReviewSettingsUnanswered };

function refuse(reason: PeerReviewSettingsNotSentReason): { readonly ok: false; readonly refusal: ReviewSettingsUnanswered } {
  return { ok: false, refusal: { kind: "not-sent", reason } };
}

/**
 * The envelope is only validated as a bounded UTF-8 JSON value; no field is read
 * here, and the owner's independent data layer interprets it later.
 */
function checkSavePayload(value: unknown, maxFrameBytes: number): Checked<ReviewSettingsEnvelopeParts> {
  if (!(value instanceof Uint8Array)) return refuse("invalid-request");
  // Refuse an over-limit value before copying or fragmenting it. A tiny
  // negotiated frame size can make one fragment one byte, so this check is what
  // keeps a rejected save from becoming unbounded allocation work.
  if (value.length > reviewSettingsPayloadLimit(maxFrameBytes)) return refuse("limit");
  const payload = Uint8Array.from(value);
  if (!isReviewSettingsJsonPayload(payload)) return refuse("invalid-request");
  const envelope = encodeReviewSettingsEnvelope(payload, maxFrameBytes);
  return envelope === null ? refuse("limit") : { ok: true, value: envelope };
}

/** One save in wire order; each fragment is encoded only when its turn comes. */
function* saveFrames(
  begin: RosterBridgeReviewSettingsBeginFrame,
  chunks: readonly Buffer[],
): Generator<ReviewSettingsRequestFrame> {
  const requestId = begin.requestId;
  yield begin;
  for (const [index, part] of chunks.entries()) {
    yield { type: "review_settings_chunk", requestId, index, data: part.toString("base64") };
  }
  yield { type: "review_settings_end", requestId, chunks: chunks.length };
}

export class ViewerReviewSettingsExchange {
  /** The callable surface handed to this viewer's consumers. */
  readonly viewer: RosterBridgeReviewSettingsViewer;

  readonly #authority: ViewerExchangeAuthority;
  readonly #send: ViewerExchangeSend;
  readonly #bounds: RosterBridgeBounds;
  readonly #onPolicy: ((policy: OwnerReviewSettingsPolicyState | undefined) => void) | undefined;
  /** The ONE outstanding Review-settings request, if any. Never a queue. */
  #pending: PendingRequest | null = null;
  /** This channel's monotonic Review-settings request high-water. */
  #sequence = 0;
  /** Described owner opt-in for the current run; `undefined` is unknown. */
  #policy: OwnerReviewSettingsPolicyState | undefined = undefined;

  constructor(
    authority: ViewerExchangeAuthority,
    send: ViewerExchangeSend,
    bounds: RosterBridgeBounds,
    onPolicy: ((policy: OwnerReviewSettingsPolicyState | undefined) => void) | undefined,
  ) {
    this.#authority = authority;
    this.#send = send;
    this.#bounds = bounds;
    this.#onPolicy = typeof onPolicy === "function" ? onPolicy : undefined;
    const currentPolicy = (): OwnerReviewSettingsPolicyState | undefined => this.#policy;
    this.viewer = Object.freeze({
      get supported(): boolean {
        return authority.granted();
      },
      get policy(): OwnerReviewSettingsPolicyState | undefined {
        return currentPolicy();
      },
      load: (request: PeerReviewSettingsLoadRequest, options?: PeerReviewSettingsSendOptions) =>
        this.#load(request, options),
      save: (request: PeerReviewSettingsSaveRequest, options?: PeerReviewSettingsSendOptions) =>
        this.#save(request, options),
    });
  }

  /** One request is waiting for its answer or its deadline. */
  get inFlight(): boolean {
    return this.#pending !== null;
  }

  /** Take one owner frame. The caller has already proved the capability. */
  receive(frame: ReviewSettingsOwnerFrame): ViewerExchangeVerdict {
    if (frame.type === "review_settings_policy") {
      // A description for a run this side does not currently observe is stale
      // and is dropped; it can never become the current description.
      if (this.#authority.runCurrent(frame.hostRunId)) {
        this.#describe(Object.freeze({ hostRunId: frame.hostRunId, enabled: frame.enabled }));
      }
      return "handled";
    }
    const pending = this.#pending;
    // A reply that arrives before this request reached the transport boundary
    // cannot be an answer to it.
    if (pending === null || !pending.submitted || pending.begin.requestId !== frame.requestId) return "handled";
    if (pending.deadline.expired()) {
      this.#abandon(pending);
      return "handled";
    }
    if (frame.type === "review_settings_result") return this.#receiveResult(pending, frame);
    return pending.operation === "load" ? this.#receivePayload(pending, frame) : this.#violation(pending);
  }

  /**
   * The live subscription or the whole channel ended, so this request's run is no
   * longer observed. Nothing is ever replayed. Repeatable: the authority, not this
   * exchange, refuses everything submitted afterwards.
   */
  endObservation(): void {
    const pending = this.#pending;
    if (pending !== null) this.#abandon(pending);
    this.#describe(undefined);
  }

  #load(
    request: unknown,
    options: PeerReviewSettingsSendOptions | undefined,
  ): Promise<PeerReviewSettingsResult<PeerReviewSettingsLoadOutcome>> {
    const admitted = this.#admit(request);
    if (!admitted.ok) return Promise.resolve(admitted.refusal);
    const { record, hostRunId } = admitted.value;
    // A load carries no request payload at all; a supplied one is never ignored
    // or silently forwarded as a save.
    if (Object.prototype.hasOwnProperty.call(record, "payload")) {
      return Promise.resolve(refuse("invalid-request").refusal);
    }
    const begin = this.#announce("load", hostRunId, { bytes: 0, sha256: REVIEW_SETTINGS_EMPTY_SHA256 });
    if (!begin.ok) return Promise.resolve(begin.refusal);
    const answer = viewerAnswer<PeerReviewSettingsResult<PeerReviewSettingsLoadOutcome>>();
    const pending: PendingLoad = {
      operation: "load",
      begin: begin.value,
      deadline: new ViewerRequestDeadline(() => this.#abandon(pending)),
      settle: answer.settle,
      submitted: false,
      assembly: null,
    };
    this.#open(pending, [begin.value], options);
    return answer.promise;
  }

  #save(
    request: unknown,
    options: PeerReviewSettingsSendOptions | undefined,
  ): Promise<PeerReviewSettingsResult<PeerReviewSettingsSaveOutcome>> {
    const admitted = this.#admit(request);
    if (!admitted.ok) return Promise.resolve(admitted.refusal);
    const { record, hostRunId } = admitted.value;
    const envelope = checkSavePayload(record.payload, this.#bounds.maxFrameBytes);
    if (!envelope.ok) return Promise.resolve(envelope.refusal);
    const begin = this.#announce("save", hostRunId, envelope.value);
    if (!begin.ok) return Promise.resolve(begin.refusal);
    const answer = viewerAnswer<PeerReviewSettingsResult<PeerReviewSettingsSaveOutcome>>();
    const pending: PendingSave = {
      operation: "save",
      begin: begin.value,
      deadline: new ViewerRequestDeadline(() => this.#abandon(pending)),
      settle: answer.settle,
      submitted: false,
      endSubmitted: false,
    };
    this.#open(pending, saveFrames(begin.value, envelope.value.chunks), options);
    return answer.promise;
  }

  /** The checks both operations share. Nothing is changed by any of them. */
  #admit(request: unknown): Checked<{ readonly record: Record<string, unknown>; readonly hostRunId: string }> {
    if (!this.#authority.admitting()) return refuse("not-ready");
    if (!this.#authority.granted()) return refuse("capability-unsupported");
    if (typeof request !== "object" || request === null || Array.isArray(request)) return refuse("invalid-request");
    const record = request as Record<string, unknown>;
    const hostRunId = record.hostRunId;
    if (!isRosterBridgeIdentifier(hostRunId, this.#bounds)) return refuse("invalid-request");
    if (!this.#authority.runCurrent(hostRunId)) return refuse("target-unavailable");
    if (this.#pending !== null) return refuse("busy");
    if (this.#sequence >= Number.MAX_SAFE_INTEGER) return refuse("limit");
    return { ok: true, value: { record, hostRunId } };
  }

  /**
   * The announcement for the next request number. It alone must fit the lane
   * before the attempt consumes that number or arms a deadline.
   */
  #announce(
    operation: "load" | "save",
    hostRunId: string,
    payload: { readonly bytes: number; readonly sha256: string },
  ): Checked<RosterBridgeReviewSettingsBeginFrame> {
    const sequence = this.#sequence + 1;
    const begin: RosterBridgeReviewSettingsBeginFrame = {
      type: "review_settings_begin",
      // The request ID is the canonical decimal sequence on this lane, so a
      // higher sequence can never reopen a retired ID or contradict an earlier
      // answer for that ID.
      requestId: String(sequence),
      hostRunId,
      operation,
      sequence,
      bytes: payload.bytes,
      sha256: payload.sha256,
    };
    try {
      encodeRosterBridgeFrame(begin, this.#bounds);
    } catch {
      return refuse("invalid-request");
    }
    return { ok: true, value: begin };
  }

  /**
   * Install one request and hand its frames to the binding one at a time. Its
   * number is consumed now, even if it is refused or times out, so no request
   * number is ever reused.
   */
  #open(
    pending: PendingRequest,
    frames: Iterable<ReviewSettingsRequestFrame>,
    options: PeerReviewSettingsSendOptions | undefined,
  ): void {
    this.#sequence = pending.begin.sequence;
    this.#pending = pending;
    pending.deadline.arm(this.#bounds.createResultTimeoutMs);
    const gate = viewerRequestGate(this.#authority, {
      hostRunId: pending.begin.hostRunId,
      deadline: pending.deadline,
      outstanding: () => this.#pending === pending,
    }, options?.stillCurrent);
    const send = async (frame: ReviewSettingsRequestFrame): Promise<boolean> => {
      const written = await this.#send(frame, gate, () => {
        pending.submitted = true;
        if (pending.operation === "save" && frame.type === "review_settings_end") pending.endSubmitted = true;
      });
      if (written.ok) return true;
      // A rejected write was still invoked, so acceptance cannot be excluded.
      if (written.sent) pending.submitted = true;
      this.#abandon(pending, written.sent ? undefined : written.reason);
      return false;
    };
    void (async () => {
      for (const frame of frames) {
        if (!await send(frame)) return;
      }
    })().catch(() => this.#abandon(pending));
  }

  #receiveResult(pending: PendingRequest, frame: RosterBridgeReviewSettingsResultFrame): ViewerExchangeVerdict {
    const outcome = frame.outcome;
    if (outcome.kind === "accepted") {
      // A successful load is carried by its payload transfer only, and a save
      // acceptance cannot predate the save end reaching the transport.
      if (pending.operation === "load" || !pending.endSubmitted) return this.#violation(pending);
      // The protocol already copied and froze the bounded receipt; carry it so a
      // confirmed save can report exactly what it auto-disabled.
      if (this.#retire(pending)) {
        pending.settle({
          kind: "owner-result",
          outcome: outcome.receipt === undefined ? { kind: "accepted" } : { kind: "accepted", receipt: outcome.receipt },
        });
      }
      return "handled";
    }
    if (this.#retire(pending)) {
      pending.settle({
        kind: "owner-result",
        outcome: outcome.kind === "refused" ? { kind: "refused", reason: outcome.reason } : { kind: "unknown" },
      });
    }
    return "handled";
  }

  #receivePayload(pending: PendingLoad, frame: ReviewSettingsPayloadFrame): ViewerExchangeVerdict {
    const assembly = pending.assembly;
    if (frame.type === "review_settings_payload_begin") {
      if (assembly !== null
        || frame.hostRunId !== pending.begin.hostRunId
        || frame.bytes > reviewSettingsPayloadLimit(this.#bounds.maxFrameBytes)) return this.#violation(pending);
      pending.assembly = ReviewSettingsPayloadAssembler.begin(frame.bytes, frame.sha256);
      if (pending.assembly === null) return this.#violation(pending);
    } else if (assembly === null) {
      return this.#violation(pending);
    } else if (frame.type === "review_settings_payload_chunk") {
      if (!assembly.add(frame.index, frame.data)) return this.#violation(pending);
    } else {
      const payload = assembly.complete(frame.chunks);
      if (payload === null || !isReviewSettingsJsonPayload(payload)) return this.#violation(pending);
      if (this.#retire(pending)) pending.settle({ kind: "owner-result", outcome: { kind: "loaded", payload } });
      return "handled";
    }
    pending.deadline.arm(this.#bounds.transferIdleTimeoutMs);
    return "handled";
  }

  /** Release the one pending request; false when it was already settled. */
  #retire(pending: PendingRequest): boolean {
    if (this.#pending !== pending) return false;
    this.#pending = null;
    pending.deadline.release();
    if (pending.operation === "load") pending.assembly = null;
    return true;
  }

  /**
   * Settle a request whose last observable event was not a peer answer. Before
   * any frame reached the transport boundary this is positive proof nothing was
   * submitted; after that boundary the only honest answer is unknown.
   */
  #abandon(pending: PendingRequest, reason: PeerReviewSettingsNotSentReason = "not-ready"): void {
    if (!this.#retire(pending)) return;
    pending.settle(pending.submitted ? { kind: "unknown" } : { kind: "not-sent", reason });
  }

  /** Incoherent data for this side's own submitted request fails closed. */
  #violation(pending: PendingRequest): ViewerExchangeVerdict {
    this.#abandon(pending);
    return "violation";
  }

  #describe(policy: OwnerReviewSettingsPolicyState | undefined): void {
    const previous = this.#policy;
    if (previous?.hostRunId === policy?.hostRunId && previous?.enabled === policy?.enabled) return;
    this.#policy = policy;
    const listener = this.#onPolicy;
    if (listener === undefined) return;
    try {
      listener(policy);
    } catch {
      // A presentation callback is never load-bearing.
    }
  }
}
