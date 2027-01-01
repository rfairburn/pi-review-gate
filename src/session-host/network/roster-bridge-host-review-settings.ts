/**
 * Owner side of the optional Review-settings exchange on ONE roster channel.
 *
 * The exchange is a fourth injected owner capability: a single load/save
 * provider plus the owner's live remote-configuration opt-in callback, supplied
 * together or not at all. It stores no settings value, reads no configuration,
 * and interprets no envelope field: it carries one bounded UTF-8 JSON payload in
 * each direction and nothing more. Every load and every save independently
 * re-reads the live opt-in, the exact current owner run, and the exact proved
 * peer's current receiving grant before the provider is reached and again before
 * any reply is written. One request is outstanding per channel; a fresh
 * per-channel sequence number is required, and duplicate or stale requests never
 * reach the provider. Save payloads are assembled only from an exact ordered
 * begin/chunk/end transfer of matching bytes and SHA-256, and incomplete or
 * mismatched assembly is discarded rather than dispatched. The provider's
 * reusable guard lets later owner work re-prove the same live facts; it is never
 * a lease and never persistence. The described `review_settings_policy` frame is
 * owner-run-scoped and read live at dispatch; it is never authority.
 *
 * Everything that belongs to that exchange lives here: admission order, the save
 * assembly and its deadline, the one provider slot, the one waiting answer of
 * each kind, and what outlives a subscription. The channel binding keeps the
 * handshake, the grant, the run, the send slot, and the fairness between frame
 * families. It is consulted only through {@link ReviewSettingsAuthority} and
 * {@link RosterExchangeSlot}; a decision that is the binding's to act on (a
 * protocol violation, more work for the pump, a broken channel) is returned to
 * it, never performed here.
 *
 * The authorizer, the opt-in, and the provider are owner code and may reenter
 * this exchange. After each of them, object identity and the send slot are
 * re-checked before anything is changed or written.
 */

import type { PeerKey } from "./identity";
import {
  ReviewSettingsPayloadAssembler,
  encodeReviewSettingsEnvelope,
  isOwnerReviewSettingsFacts,
  isReviewSettingsJsonPayload,
  type OwnerReviewSettingsFacts,
  type OwnerReviewSettingsGuard,
  type OwnerReviewSettingsHandler,
  type OwnerReviewSettingsPolicy,
  type OwnerReviewSettingsRequest,
  type ReviewSettingsOperation,
  type ReviewSettingsOutcome,
  type ReviewSettingsRefusalReason,
  type ReviewSettingsSaveReceipt,
} from "./peer-review-settings";
import type { RosterExchangeAuthority, RosterExchangeSlot } from "./roster-bridge-host-exchange";
import {
  encodeRosterBridgeFrame,
  type RosterBridgeBounds,
  type RosterBridgeReviewSettingsBeginFrame,
  type RosterBridgeReviewSettingsChunkFrame,
  type RosterBridgeReviewSettingsEndFrame,
  type RosterBridgeReviewSettingsFrame,
} from "./roster-bridge-protocol";

/** Fixed diagnostic codes of this exchange. Never a payload, key, or exception. */
export type OwnerReviewSettingsDiagnosticCode =
  | "review_settings_accepted"
  | "review_settings_refused"
  | "review_settings_reply_dropped"
  | "review_settings_payload_sent"
  | "review_settings_policy_sent";

/** The validated Review-settings provider pair, captured at host construction. */
export interface ReviewSettingsProviders {
  readonly handle: OwnerReviewSettingsHandler;
  readonly exposed: OwnerReviewSettingsPolicy;
}

/**
 * The shared channel facts plus the two this exchange also needs. The only answer
 * ever kept is the generation that admitted a request, which is what pins that
 * request to its own subscription lifetime.
 */
export interface ReviewSettingsAuthority extends RosterExchangeAuthority {
  /** The authenticated peer of the bound channel; never a frame field. */
  readonly peerKey: PeerKey;
  /** Lifetime number of the subscription; two of the same run never share one. */
  generation(): number;
}

/** The ONE owner Review-settings request on a channel. Never a queue or cache. */
interface ReviewSettingsOp {
  readonly kind: ReviewSettingsOperation;
  readonly requestId: string;
  readonly hostRunId: string;
  /** The exact subscription lifetime that admitted this operation. */
  readonly subscriptionGeneration: number;
}

/** One announced save payload being assembled; only its exact end dispatches. */
interface ReviewSettingsAssembly {
  readonly op: ReviewSettingsOp;
  readonly assembler: ReviewSettingsPayloadAssembler;
  readonly timer: NodeJS.Timeout;
}

/** One in-flight owner load payload sharing the channel's single send slot. */
interface ReviewSettingsTransfer {
  readonly op: ReviewSettingsOp;
  readonly frames: readonly Buffer[];
  index: number;
}

/**
 * Bounded correlation for save requests whose begin was refused or whose
 * assembly was retired. Their already queued fragments must be discarded, not
 * treated as a protocol violation that fences the shared roster channel.
 */
const MAX_DISCARDED_SAVES = 8;

/**
 * Validate the all-or-nothing provider pair: a provider without a live opt-in (or
 * the reverse) could not honour the lane honestly. `null` means neither exists.
 */
export function captureReviewSettingsProviders(
  provider: OwnerReviewSettingsHandler | undefined,
  exposed: OwnerReviewSettingsPolicy | undefined,
): ReviewSettingsProviders | null {
  if (provider === undefined && exposed === undefined) return null;
  if (typeof provider !== "function" || typeof exposed !== "function") {
    throw new TypeError(
      "roster metadata host requires a Review-settings provider and a live remote opt-in together",
    );
  }
  return Object.freeze({ handle: provider, exposed });
}

export class OwnerReviewSettingsExchange {
  readonly #providers: ReviewSettingsProviders;
  readonly #authority: ReviewSettingsAuthority;
  readonly #slot: RosterExchangeSlot;
  readonly #bounds: RosterBridgeBounds;
  readonly #diagnostic: (code: OwnerReviewSettingsDiagnosticCode | "send_failed") => void;

  /** Monotonic admission high-water. Outlives every subscription. */
  #sequence = 0;
  /** The ONE accepted request, if any. Never a queue. */
  #op: ReviewSettingsOp | null = null;
  /**
   * Owner provider work may outlive reply state and subscription retirement.
   * It keeps this channel's single provider admission slot occupied until the
   * invocation actually settles, so repeated resyncs cannot accumulate work.
   */
  #providerActive = false;
  /** The one save payload being assembled, if any. */
  #assembly: ReviewSettingsAssembly | null = null;
  /** The one owner load payload transfer, if any. */
  #transfer: ReviewSettingsTransfer | null = null;
  /** The accepted operation's one fixed result waiting for the send slot. */
  #result: { readonly op: ReviewSettingsOp; readonly bytes: Buffer } | null = null;
  /** At most one pre-invocation refusal waiting for the send slot. */
  #refusal: Buffer | null = null;
  /** A coalesced policy publication, read live at dispatch. */
  #policyDirty = false;
  /** Bumped by each policy dispatch so a stale reentrant read never wins. */
  #policyGeneration = 0;
  /** The last opt-in description handed to the transport for the current run. */
  #policySent: { readonly hostRunId: string; readonly enabled: boolean } | null = null;
  /** Save request ids whose continuations are discarded, oldest first. */
  readonly #discardedSaves = new Set<string>();

  constructor(
    providers: ReviewSettingsProviders,
    authority: ReviewSettingsAuthority,
    slot: RosterExchangeSlot,
    bounds: RosterBridgeBounds,
    diagnostic: (code: OwnerReviewSettingsDiagnosticCode | "send_failed") => void,
  ) {
    this.#providers = providers;
    this.#authority = authority;
    this.#slot = slot;
    this.#bounds = bounds;
    this.#diagnostic = diagnostic;
  }

  // -------------------------------------------------------- binding-facing

  /**
   * Take one request frame from a live, unfenced, post-hello channel. A
   * `"violation"` means the peer broke the protocol; nothing else here ever
   * fences the shared channel.
   */
  accept(
    frame:
      | RosterBridgeReviewSettingsBeginFrame
      | RosterBridgeReviewSettingsChunkFrame
      | RosterBridgeReviewSettingsEndFrame,
  ): "handled" | "violation" {
    return frame.type === "review_settings_begin" ? this.#begin(frame) : this.#continueSave(frame);
  }

  /**
   * The described opt-in may be out of date. It is read again when the send slot
   * next serves this exchange; waking the slot is the caller's decision.
   */
  markPolicyStale(): void {
    this.#policyDirty = true;
  }

  /**
   * Whether a frame could be served now. Fixed answers and the policy need no
   * subscription (a refusal can answer a request made before one); a load payload
   * does.
   */
  hasWork(subscribed: boolean): boolean {
    return this.#controlPending() || (subscribed && this.#transfer !== null);
  }

  /**
   * Serve one frame through the free send slot: the accepted operation's result,
   * then one waiting refusal, then one policy publication, then the next payload
   * frame. `"continue"` means the slot was not needed and other work may run.
   */
  serve(): "yielded" | "continue" {
    if (this.#result !== null) return this.#serveResult(this.#result);
    if (this.#refusal !== null) return this.#serveRefusal(this.#refusal);
    if (this.#policyDirty) return this.#servePolicy();
    if (this.#transfer !== null) return this.#serveTransfer(this.#transfer);
    return "yielded";
  }

  /**
   * The subscription ended. A request names the exact live run, so its delivery
   * state ends here. What is deliberately kept: the sequence high-water (a retired
   * request can never become fresh), a refusal still waiting to be written, and
   * the provider slot — the owner's provider is never cancelled, so it stays
   * occupied until that invocation settles, and its late answer matches nothing.
   */
  retireSubscription(): void {
    this.#policySent = null;
    this.#policyDirty = false;
    this.#discardAssembly();
    const op = this.#op;
    if (op?.kind === "save") this.#discardSave(op.requestId);
    this.#op = null;
    this.#transfer = null;
    this.#result = null;
  }

  /**
   * The channel ended. This is delivery bookkeeping only: a provider already
   * running keeps its own lifecycle, and its answer is dropped.
   */
  dispose(): void {
    this.retireSubscription();
    this.#refusal = null;
    this.#discardedSaves.clear();
  }

  // ------------------------------------------------------------ live proof

  /**
   * The complete reusable live proof: the exact run, the exact proved peer's
   * current receiving grant, and the owner's live opt-in — with the lifecycle,
   * run, and grant re-proved after each arbitrary owner callback. It can be
   * retained by the provider for a later publication point; it is never a lease.
   */
  #stillAuthorized(op: Pick<ReviewSettingsOp, "hostRunId" | "subscriptionGeneration">): boolean {
    // Keep the opt-in read and second binding proof between these lifetime
    // checks. A same-run resubscribe during either callback must not skip them.
    const authority = this.#authority;
    if (authority.generation() !== op.subscriptionGeneration) return false;
    if (!authority.runAuthorized(op.hostRunId)) return false;
    if (!this.#readEnabled()) return false;
    if (!authority.bindingAuthorized()) return false;
    return authority.generation() === op.subscriptionGeneration && authority.runCurrent(op.hostRunId);
  }

  /** The LIVE opt-in. Non-`true` or throwing means disabled. */
  #readEnabled(): boolean {
    try {
      return this.#providers.exposed() === true;
    } catch {
      return false;
    }
  }

  /** An answer whose proof was lost: withheld from a live peer, or too late for a gone one. */
  #reportWithheld(): void {
    this.#diagnostic(this.#authority.bindingLive() ? "review_settings_refused" : "review_settings_reply_dropped");
  }

  // ------------------------------------------------------------- admission

  /**
   * Admit one request. The same closed admission rules apply to load and save
   * independently: exact proved peer with the current grant, a fresh per-channel
   * sequence, the exact run of the live subscription, and the live opt-in. Only
   * then is the provider reached (load) or its save assembly opened. A duplicate,
   * stale, busy, or opted-out request is answered with one fixed refusal and
   * never reaches the provider.
   */
  #begin(frame: RosterBridgeReviewSettingsBeginFrame): "handled" | "violation" {
    // This lane's request ID is exactly the canonical decimal sequence; a
    // mismatched pair could otherwise reopen an ID that already has an answer.
    if (frame.requestId !== String(frame.sequence)) return "violation";
    // Consume fresh IDs even when the live grant is unavailable. A denied
    // request must never become a fresh attempt when that grant returns.
    const fresh = frame.sequence > this.#sequence;
    if (fresh) this.#sequence = frame.sequence;
    const subscriptionGeneration = this.#authority.generation();
    if (!this.#authority.bindingAuthorized()) {
      this.#discardBegin(frame);
      this.#diagnostic("review_settings_refused");
      return "handled";
    }
    const active = this.#op;
    if (active !== null && active.requestId === frame.requestId) {
      // A conflicting begin for the one active request. While its save payload is
      // still being assembled the owner has not run anything, so abort that
      // assembly and answer this request with one honest refusal. Once the
      // provider has been invoked, a duplicate begin must stay silent: a
      // contradictory refusal for the same request id would be a false claim
      // about work that may already be in progress.
      if (this.#assembly?.op === active) {
        this.#discardAssembly();
        this.#op = null;
        this.#refuse(frame.requestId, "duplicate");
      }
      return "handled";
    }
    if (!fresh) {
      this.#discardBegin(frame);
      return "handled";
    }
    if (this.#op !== null || this.#providerActive) return this.#refuseBegin(frame, "busy");
    if (!this.#authority.runCurrent(frame.hostRunId)) return this.#refuseBegin(frame, "stale");
    // The live opt-in is checked for every operation, independently of any
    // previously advertised policy description.
    if (!this.#readEnabled()) return this.#refuseBegin(frame, "policy");
    const op: ReviewSettingsOp = Object.freeze({
      kind: frame.operation,
      requestId: frame.requestId,
      hostRunId: frame.hostRunId,
      subscriptionGeneration,
    });
    if (!this.#stillAuthorized(op)
      || this.#sequence !== frame.sequence
      || this.#op !== null
      || this.#providerActive) {
      this.#discardBegin(frame);
      this.#diagnostic("review_settings_refused");
      return "handled";
    }
    this.#discardedSaves.delete(op.requestId);
    this.#op = op;
    if (op.kind === "load") {
      this.#diagnostic("review_settings_accepted");
      this.#invoke(op, Object.freeze({
        kind: "load",
        hostRunId: op.hostRunId,
        peerKey: this.#peerKey(),
      }));
      return "handled";
    }
    const assembler = ReviewSettingsPayloadAssembler.begin(frame.bytes, frame.sha256);
    if (assembler === null) {
      this.#op = null;
      this.#discardSave(op.requestId);
      return "violation";
    }
    const timer = setTimeout(() => {
      if (this.#assembly?.op !== op) return;
      this.#abandonAssembly(op);
      // Incomplete submission is unobservable; no provider is reached and no
      // fabricated answer is written. The requester learns `unknown` on its own
      // finite deadline.
    }, this.#bounds.createResultTimeoutMs);
    timer.unref?.();
    this.#assembly = { op, assembler, timer };
    this.#diagnostic("review_settings_accepted");
    return "handled";
  }

  /**
   * Continue the one announced save payload. Only the exact ordered fragments
   * and then the exact announced count/size/digest can dispatch; a duplicate,
   * out-of-order, oversized, stale, or no-longer-opt-in transfer is discarded
   * before the provider is reached.
   */
  #continueSave(
    frame: RosterBridgeReviewSettingsChunkFrame | RosterBridgeReviewSettingsEndFrame,
  ): "handled" | "violation" {
    const assembly = this.#assembly;
    if (assembly === null || assembly.op.requestId !== frame.requestId) {
      // A refused begin, an aborted duplicate, an opted-out assembly, an expired
      // assembly, or a retired save may still have ordered fragments in flight.
      // Those are discarded by bounded request-id correlation; they are not a
      // protocol violation and never fence the shared roster channel.
      return this.#discardedSaves.has(frame.requestId) ? "handled" : "violation";
    }
    const { op, assembler } = assembly;
    const authorized = this.#stillAuthorized(op);
    if (this.#assembly !== assembly || this.#op !== op) return "handled";
    if (!authorized) {
      this.#abandonAssembly(op);
      this.#diagnostic("review_settings_refused");
      return "handled";
    }
    if (frame.type === "review_settings_chunk") {
      if (assembler.add(frame.index, frame.data)) return "handled";
      this.#abandonAssembly(op);
      return "violation";
    }
    this.#discardAssembly();
    const payload = assembler.complete(frame.chunks);
    if (payload === null || !isReviewSettingsJsonPayload(payload)) {
      this.#op = null;
      return "violation";
    }
    this.#invoke(op, Object.freeze({
      kind: "save",
      hostRunId: op.hostRunId,
      peerKey: this.#peerKey(),
      payload,
    }));
    return "handled";
  }

  /** The authenticated peer identity as data for one provider request. */
  #peerKey(): PeerKey {
    const { keyId, fingerprint } = this.#authority.peerKey;
    return Object.freeze({ keyId, fingerprint });
  }

  /** Answer a begin that was not admitted, and let its fragments drain harmlessly. */
  #refuseBegin(frame: RosterBridgeReviewSettingsBeginFrame, reason: ReviewSettingsRefusalReason): "handled" {
    this.#discardBegin(frame);
    this.#refuse(frame.requestId, reason);
    return "handled";
  }

  #discardBegin(frame: RosterBridgeReviewSettingsBeginFrame): void {
    if (frame.operation === "save") this.#discardSave(frame.requestId);
  }

  #discardSave(requestId: string): void {
    this.#discardedSaves.add(requestId);
    for (const oldest of this.#discardedSaves) {
      if (this.#discardedSaves.size <= MAX_DISCARDED_SAVES) return;
      this.#discardedSaves.delete(oldest);
    }
  }

  /**
   * Stop assembling. A save whose assembly was retired may still have ordered
   * fragments in flight, so its id is remembered (bounded) and those fragments
   * are discarded rather than fencing the shared roster channel.
   */
  #discardAssembly(): void {
    const assembly = this.#assembly;
    if (assembly === null) return;
    clearTimeout(assembly.timer);
    this.#assembly = null;
    this.#discardSave(assembly.op.requestId);
  }

  /** End a save that never reached the provider, together with its assembly. */
  #abandonAssembly(op: ReviewSettingsOp): void {
    this.#discardAssembly();
    if (this.#op === op) this.#op = null;
  }

  // -------------------------------------------------------- provider work

  /**
   * Reach the owner's one provider from a detached continuation, after one last
   * live proof, and hand it a reusable guard for its own later checks. A rejected
   * or throwing provider is honestly `unknown`; nothing is retried or replayed.
   */
  #invoke(op: ReviewSettingsOp, request: OwnerReviewSettingsRequest): void {
    const handler = this.#providers.handle;
    const stillAuthorized: OwnerReviewSettingsGuard = () => this.#stillAuthorized(op);
    void Promise.resolve()
      .then(async () => {
        if (this.#op !== op) return;
        const authorized = stillAuthorized();
        if (this.#op !== op) return;
        if (!authorized) {
          this.#complete(op, { kind: "unknown" }, false);
          return;
        }
        this.#providerActive = true;
        let facts: OwnerReviewSettingsFacts = { kind: "unknown" };
        try {
          const answer = await handler(request, stillAuthorized);
          if (isOwnerReviewSettingsFacts(answer)) facts = answer;
        } catch {
          // An invoked failure does not establish a positive result.
        } finally {
          this.#providerActive = false;
        }
        this.#complete(op, facts, true);
      })
      .catch(() => this.#complete(op, { kind: "unknown" }, false));
  }

  /**
   * Answer one completed operation. The live grant, exact run, and live opt-in
   * are re-proved immediately before any result or payload frame is queued. A
   * load is answered only by its complete bounded payload transfer; a fixed
   * `accepted` result exists only for a save.
   */
  #complete(op: ReviewSettingsOp, facts: OwnerReviewSettingsFacts, providerReturned: boolean): void {
    if (this.#op !== op) return;
    if (!this.#authority.bindingLive()) {
      this.#op = null;
      this.#diagnostic("review_settings_reply_dropped");
      return;
    }
    const authorized = this.#stillAuthorized(op);
    if (this.#op !== op) return;
    if (!authorized) {
      this.#release(op);
      this.#reportWithheld();
      return;
    }
    if (!providerReturned || !isOwnerReviewSettingsFacts(facts)) {
      this.#queueResult(op, { kind: "unknown" });
      return;
    }
    if (facts.kind === "refused") {
      this.#queueResult(op, { kind: "refused", reason: facts.reason });
      return;
    }
    // A load is answered only by a payload transfer, so an acceptance that
    // carries a save receipt instead (or nothing) is not this lane's answer. A
    // save answer never carries a payload, for the same reason.
    if (facts.kind !== "accepted" || (op.kind === "load") !== (facts.payload !== undefined)) {
      this.#queueResult(op, { kind: "unknown" });
      return;
    }
    if (facts.payload !== undefined) this.#queuePayload(op, facts.payload);
    else this.#queueSaveAcceptance(op, facts.receipt);
  }

  // ------------------------------------------------------- queued answers

  /** Queue one complete load payload, or one fixed result when it cannot be carried. */
  #queuePayload(op: ReviewSettingsOp, payload: Uint8Array): void {
    const envelope = encodeReviewSettingsEnvelope(payload, this.#bounds.maxFrameBytes);
    if (envelope === null) {
      this.#queueResult(op, { kind: "refused", reason: "limit" });
      return;
    }
    const { requestId, hostRunId } = op;
    const frames: Buffer[] = [];
    try {
      frames.push(this.#encode({
        type: "review_settings_payload_begin",
        requestId,
        hostRunId,
        bytes: envelope.bytes,
        sha256: envelope.sha256,
      }));
      envelope.chunks.forEach((part, index) => {
        frames.push(this.#encode({
          type: "review_settings_payload_chunk",
          requestId,
          index,
          data: part.toString("base64"),
        }));
      });
      frames.push(this.#encode({
        type: "review_settings_payload_end",
        requestId,
        chunks: envelope.chunks.length,
      }));
    } catch {
      this.#diagnostic("review_settings_reply_dropped");
      this.#queueResult(op, { kind: "unknown" });
      return;
    }
    this.#transfer = { op, frames: Object.freeze(frames), index: 0 };
    this.#slot.wake();
  }

  /** Queue one fixed result for the accepted operation, or drop an unencodable one. */
  #queueResult(op: ReviewSettingsOp, outcome: ReviewSettingsOutcome): void {
    const bytes = this.#encodeResult(op.requestId, outcome);
    if (bytes === null) this.#release(op);
    else this.#result = { op, bytes };
    this.#slot.wake();
  }

  /**
   * Queue one positively confirmed save acceptance whose receipt is fitted to
   * the real encoded result budget. The exact total is preserved: every identity
   * that does not fit becomes part of `additionalDisabledCount`, down to a
   * count-only receipt. If not even that fits, the result is dropped rather than
   * reported as a clean success, so a confirmed auto-disable is never hidden and
   * the requester honestly learns `unknown` from its own deadline.
   */
  #queueSaveAcceptance(op: ReviewSettingsOp, receipt: ReviewSettingsSaveReceipt | undefined): void {
    if (receipt === undefined) {
      this.#queueResult(op, { kind: "accepted" });
      return;
    }
    const total = receipt.disabledTaskIds.length + receipt.additionalDisabledCount;
    for (let listed = receipt.disabledTaskIds.length; listed >= 0; listed--) {
      const bytes = this.#encodeResult(op.requestId, {
        kind: "accepted",
        receipt: {
          disabledTaskIds: receipt.disabledTaskIds.slice(0, listed),
          additionalDisabledCount: total - listed,
        },
      });
      if (bytes === null) continue;
      this.#result = { op, bytes };
      this.#slot.wake();
      return;
    }
    this.#release(op);
    this.#slot.wake();
  }

  /**
   * Queue one fixed pre-invocation refusal for exactly this request id. At most
   * one waits for the shared send slot; further refusals are dropped rather than
   * accumulated, and the requester then learns `unknown` from its own deadline.
   */
  #refuse(requestId: string, reason: ReviewSettingsRefusalReason): void {
    this.#diagnostic("review_settings_refused");
    if (this.#refusal !== null) {
      this.#diagnostic("review_settings_reply_dropped");
      return;
    }
    const bytes = this.#encodeResult(requestId, { kind: "refused", reason });
    if (bytes === null) return;
    this.#refusal = bytes;
    this.#slot.wake();
  }

  #encode(frame: RosterBridgeReviewSettingsFrame): Buffer {
    return encodeRosterBridgeFrame(frame, this.#bounds);
  }

  /**
   * Encode one result frame exactly as this channel would send it, or null when
   * it cannot fit the negotiated frame bound. A fitted save acceptance is
   * measured through this same path, so the receipt that is queued is the one
   * that actually fits.
   */
  #encodeResult(requestId: string, outcome: ReviewSettingsOutcome): Buffer | null {
    try {
      return this.#encode({ type: "review_settings_result", requestId, outcome });
    } catch {
      return null;
    }
  }

  /** Release every delivery-side reference to one finished/abandoned operation. */
  #release(op: ReviewSettingsOp): void {
    if (op.kind === "save") this.#discardSave(op.requestId);
    if (this.#op === op) this.#op = null;
    if (this.#assembly?.op === op) this.#discardAssembly();
    if (this.#transfer?.op === op) this.#transfer = null;
    if (this.#result?.op === op) this.#result = null;
  }

  // -------------------------------------------------------------- serving

  #controlPending(): boolean {
    return this.#result !== null || this.#refusal !== null || this.#policyDirty;
  }

  /**
   * Write one fixed answer. A failed write drops that one answer and nothing
   * else: no frame behind it depends on it, so the channel's work resumes.
   */
  #sendControl(bytes: Buffer, onFailed?: () => void): "yielded" {
    this.#slot.send(bytes, (written) => {
      if (!written) {
        onFailed?.();
        this.#diagnostic("review_settings_reply_dropped");
      }
      return "resume";
    });
    return "yielded";
  }

  /**
   * The grant, run, and opt-in are re-proved at the actual write, and a result
   * released by teardown meanwhile is left alone. The request slot is released as
   * its result is handed to the transport.
   */
  #serveResult(result: { readonly op: ReviewSettingsOp; readonly bytes: Buffer }): "yielded" | "continue" {
    const deliverable = this.#stillAuthorized(result.op);
    if (this.#slot.busy() || this.#result !== result) return "yielded";
    this.#result = null;
    if (this.#op === result.op) this.#release(result.op);
    if (!deliverable) {
      this.#reportWithheld();
      return "continue";
    }
    return this.#sendControl(result.bytes);
  }

  #serveRefusal(refusal: Buffer): "yielded" | "continue" {
    const deliverable = this.#authority.bindingAuthorized();
    if (this.#slot.busy() || this.#refusal !== refusal) return "yielded";
    this.#refusal = null;
    if (!deliverable) {
      this.#reportWithheld();
      return "continue";
    }
    return this.#sendControl(refusal);
  }

  /**
   * Dispatch one coalesced opt-in publication for the current run: only when that
   * run has a complete published snapshot. The live opt-in is read HERE, at the
   * actual write, under a fresh generation, so a reentrant notification during
   * that read or the authorizer callout supersedes this dispatch and never
   * publishes the older value. It is a description, never authority.
   */
  #servePolicy(): "yielded" | "continue" {
    this.#policyDirty = false;
    const hostRunId = this.#authority.publishedRun();
    if (hostRunId === null) return "continue";
    this.#policyGeneration += 1;
    const generation = this.#policyGeneration;
    const enabled = this.#readEnabled();
    if (generation !== this.#policyGeneration) return "yielded";
    if (this.#slot.busy()) {
      this.#policyDirty = true;
      return "yielded";
    }
    // Policy publication describes even a disabled opt-in, so it needs the live
    // binding and exact run, but not the opt-in value itself.
    const authorized = this.#authority.runAuthorized(hostRunId) && this.#authority.publishedRun() === hostRunId;
    if (generation !== this.#policyGeneration) return "yielded";
    if (this.#slot.busy()) {
      this.#policyDirty = true;
      return "yielded";
    }
    if (!authorized || this.#policyDirty) return "continue";
    const sent = this.#policySent;
    if (sent !== null && sent.hostRunId === hostRunId && sent.enabled === enabled) return "continue";
    let bytes: Buffer;
    try {
      bytes = this.#encode({ type: "review_settings_policy", hostRunId, enabled });
    } catch {
      return "continue";
    }
    const record = Object.freeze({ hostRunId, enabled });
    this.#policySent = record;
    this.#sendControl(bytes, () => {
      if (this.#policySent === record) this.#policySent = null;
    });
    this.#diagnostic("review_settings_policy_sent");
    return "yielded";
  }

  /**
   * Send the next frame of the one in-flight owner load payload. The live grant,
   * exact run, and live opt-in are re-proved before EVERY frame; losing any of
   * them discards the rest of the payload without writing a frame, and the
   * requester learns `unknown` from its own deadline. The channel's one request
   * slot is released once the final frame is handed to the transport.
   */
  #serveTransfer(transfer: ReviewSettingsTransfer): "yielded" | "continue" {
    if (!this.#stillAuthorized(transfer.op)) {
      if (this.#transfer === transfer) this.#endTransfer(transfer);
      this.#diagnostic("review_settings_reply_dropped");
      return "continue";
    }
    if (this.#slot.busy() || this.#transfer !== transfer) return "yielded";
    if (transfer.index === transfer.frames.length - 1 && this.#op === transfer.op) this.#op = null;
    this.#slot.send(transfer.frames[transfer.index], (written) => {
      // Retired while writing; this write still frees the slot for other work.
      if (this.#transfer !== transfer) return "resume";
      if (!written) {
        this.#endTransfer(transfer);
        this.#diagnostic("send_failed");
        // A failed settings frame breaks ordering for every frame behind it,
        // exactly as for a roster or Saved frame.
        return "abort-channel";
      }
      transfer.index += 1;
      if (transfer.index === transfer.frames.length) {
        this.#transfer = null;
        this.#diagnostic("review_settings_payload_sent");
      }
      return "resume";
    });
    return "yielded";
  }

  /** Drop the rest of one payload and the request it was answering. */
  #endTransfer(transfer: ReviewSettingsTransfer): void {
    this.#transfer = null;
    if (this.#op === transfer.op) this.#op = null;
  }
}
