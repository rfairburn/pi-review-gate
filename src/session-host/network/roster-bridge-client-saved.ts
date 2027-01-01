/**
 * Viewer side of the optional Saved catalog exchange on ONE roster channel.
 *
 * The exchange names the exact current owner run of the live subscription (an
 * empty roster is fine), uses one fresh correlation id and this channel's shared
 * strictly increasing Saved attempt number, and answers with one fixed result
 * union: the owner's own outcome, a positively not-sent refusal, or `unknown`.
 * One operation is pending per channel: a newer read supersedes an older read
 * (which settles `unknown`), while a resume or delete is never superseded, and
 * anything else is refused `busy` before submission.
 *
 * A window is accepted only when it matches this side's own pending request (same
 * run; same catalog for search; same catalog and result for window; same offset),
 * states a coherent full total, makes progress, and arrives as an exact
 * begin/page/end sequence with unique ids inside the existing bounds; anything
 * else fails closed. The owner's delete policy is only described here, starts
 * unknown, and returns to unknown whenever the subscription or channel ends; it
 * never grants anything.
 *
 * Everything that belongs to that exchange lives here: request validation, the
 * attempt number, the one pending operation and its deadline, the staged window,
 * and the described policy. The channel binding keeps negotiation, the run, the
 * ordered send queue, and every decision to fail the channel; it is consulted
 * only through {@link ViewerExchangeAuthority} and {@link ViewerExchangeSend}.
 */

import { randomUUID } from "node:crypto";
import {
  isOwnerSavedQuery,
  isOwnerSavedScalar,
  type OwnerSavedDeleteFacts,
  type OwnerSavedDeleteRequest,
  type OwnerSavedEntry,
  type OwnerSavedListRequest,
  type OwnerSavedPolicy,
  type OwnerSavedResumeFacts,
  type OwnerSavedResumeRequest,
  type OwnerSavedSearchRequest,
  type OwnerSavedWindowFacts,
  type OwnerSavedWindowRequest,
  type PeerSavedNotSentReason,
  type PeerSavedResult,
  type PeerSavedSendOptions,
} from "./peer-saved";
import {
  ViewerRequestDeadline,
  viewerAnswer,
  viewerRequestGate,
  type ViewerExchangeAuthority,
  type ViewerExchangeSend,
  type ViewerExchangeVerdict,
} from "./roster-bridge-client-exchange";
import {
  decodeRosterBridgeSavedEntryText,
  encodeRosterBridgeFrame,
  isRosterBridgeIdentifier,
  type RosterBridgeBounds,
  type RosterBridgeSavedDeleteRequestFrame,
  type RosterBridgeSavedFrame,
  type RosterBridgeSavedRequestFrame,
  type RosterBridgeSavedResumeRequestFrame,
  type RosterBridgeSavedWindowBeginFrame,
  type RosterBridgeSavedWindowEndFrame,
  type RosterBridgeSavedWindowFragmentFrame,
  type RosterBridgeSavedWindowPageFrame,
} from "./roster-bridge-protocol";

/**
 * The viewer's optional Saved catalog surface. Every method never throws and
 * never surfaces a raw error: it answers `owner-result`, a positively `not-sent`
 * refusal, or `unknown`. `options.stillCurrent` is the caller's own last-instant
 * fence, evaluated synchronously at the transport write boundary. The two
 * getters are descriptive only and grant nothing.
 */
export interface RosterBridgeSavedViewer {
  /** True only when this owner acknowledged the optional Saved capability. */
  readonly supported: boolean;
  /**
   * The owner's last described delete exposure for the current run, or
   * `undefined` while unknown (initially, and after any subscription or channel
   * end). Unknown means Delete stays hidden.
   */
  readonly policy: OwnerSavedPolicy | undefined;
  list(request: OwnerSavedListRequest, options?: PeerSavedSendOptions): Promise<PeerSavedResult<OwnerSavedWindowFacts>>;
  search(request: OwnerSavedSearchRequest, options?: PeerSavedSendOptions): Promise<PeerSavedResult<OwnerSavedWindowFacts>>;
  window(request: OwnerSavedWindowRequest, options?: PeerSavedSendOptions): Promise<PeerSavedResult<OwnerSavedWindowFacts>>;
  resume(request: OwnerSavedResumeRequest, options?: PeerSavedSendOptions): Promise<PeerSavedResult<OwnerSavedResumeFacts>>;
  remove(request: OwnerSavedDeleteRequest, options?: PeerSavedSendOptions): Promise<PeerSavedResult<OwnerSavedDeleteFacts>>;
}

/** Every Saved frame an owner may send. */
export type SavedOwnerFrame = Exclude<RosterBridgeSavedFrame, RosterBridgeSavedRequestFrame>;

type SavedMutationFrame = RosterBridgeSavedResumeRequestFrame | RosterBridgeSavedDeleteRequestFrame;
type SavedReadFrame = Exclude<RosterBridgeSavedRequestFrame, SavedMutationFrame>;
type SavedTransferFrame =
  | RosterBridgeSavedWindowBeginFrame
  | RosterBridgeSavedWindowPageFrame
  | RosterBridgeSavedWindowFragmentFrame
  | RosterBridgeSavedWindowEndFrame;

/** A settlement that carries nothing from the owner, so it fits every operation. */
type SavedUnanswered = Exclude<PeerSavedResult<never>, { readonly kind: "owner-result" }>;

interface SavedAttempt<Frame extends RosterBridgeSavedRequestFrame, Facts> {
  readonly frame: Frame;
  readonly deadline: ViewerRequestDeadline;
  readonly settle: (result: PeerSavedResult<Facts>) => void;
}

interface SavedRead extends SavedAttempt<SavedReadFrame, OwnerSavedWindowFacts> {
  readonly kind: "read";
  /** The window being staged for this read, once its begin arrived. */
  assembly: SavedWindowAssembly | null;
}

interface SavedResume extends SavedAttempt<RosterBridgeSavedResumeRequestFrame, OwnerSavedResumeFacts> {
  readonly kind: "resume";
}

interface SavedDelete extends SavedAttempt<RosterBridgeSavedDeleteRequestFrame, OwnerSavedDeleteFacts> {
  readonly kind: "delete";
}

type SavedPending = SavedRead | SavedResume | SavedDelete;

/** Placeholder correlation values; the real ones are filled in at submission. */
const UNSUBMITTED = Object.freeze({ requestId: "pending", sequence: 1 });

function isMutationFrame(frame: RosterBridgeSavedRequestFrame): frame is SavedMutationFrame {
  return frame.type === "saved_resume_request" || frame.type === "saved_delete_request";
}

function savedNotSent(reason: PeerSavedNotSentReason): SavedUnanswered {
  return { kind: "not-sent", reason };
}

/**
 * Strict local validation of one Saved request before anything is encoded.
 * Identifiers must be carryable opaque ids, the query must be well-formed
 * Unicode (never trimmed or normalized), offsets are safe non-negative integers,
 * and a window size is 1..maxSnapshotRows.
 */
class SavedRequestReader {
  readonly #record: Record<string, unknown>;
  readonly #bounds: RosterBridgeBounds;

  readonly #hostRunId: string;
  readonly #offset: unknown;
  readonly #count: unknown;

  private constructor(record: Record<string, unknown>, bounds: RosterBridgeBounds, hostRunId: string) {
    this.#hostRunId = hostRunId;
    // Preserve the request getter order for all operations, even mutations.
    this.#offset = record.offset;
    this.#count = record.count;
    this.#record = record;
    this.#bounds = bounds;
  }

  static of(request: unknown, bounds: RosterBridgeBounds): SavedRequestReader | null {
    if (typeof request !== "object" || request === null || Array.isArray(request)) return null;
    const record = request as Record<string, unknown>;
    const hostRunId = record.hostRunId;
    return isRosterBridgeIdentifier(hostRunId, bounds) ? new SavedRequestReader(record, bounds, hostRunId) : null;
  }

  list(): SavedReadFrame | null {
    const hostRunId = this.#hostRunId;
    const query = this.#record.query;
    const range = this.#range();
    if (range === null || !isOwnerSavedQuery(query)) return null;
    return { type: "saved_list_request", requestId: UNSUBMITTED.requestId, hostRunId, query, ...range, sequence: UNSUBMITTED.sequence };
  }

  search(): SavedReadFrame | null {
    const hostRunId = this.#hostRunId;
    const catalogId = this.#id("catalogId");
    const query = this.#record.query;
    const range = this.#range();
    if (catalogId === null || range === null || !isOwnerSavedQuery(query)) return null;
    return { type: "saved_search_request", requestId: UNSUBMITTED.requestId, hostRunId, catalogId, query, ...range, sequence: UNSUBMITTED.sequence };
  }

  window(): SavedReadFrame | null {
    const hostRunId = this.#hostRunId;
    const catalogId = this.#id("catalogId");
    const resultId = this.#id("resultId");
    const range = this.#range();
    if (catalogId === null || resultId === null || range === null) return null;
    return { type: "saved_window_request", requestId: UNSUBMITTED.requestId, hostRunId, catalogId, resultId, ...range, sequence: UNSUBMITTED.sequence };
  }

  resume(): RosterBridgeSavedResumeRequestFrame | null {
    const entry = this.#entry();
    return entry === null ? null : { type: "saved_resume_request", requestId: UNSUBMITTED.requestId, ...entry, sequence: UNSUBMITTED.sequence };
  }

  remove(): RosterBridgeSavedDeleteRequestFrame | null {
    const entry = this.#entry();
    const confirmed = this.#record.confirmed;
    if (entry === null || typeof confirmed !== "boolean") return null;
    return { type: "saved_delete_request", requestId: UNSUBMITTED.requestId, ...entry, confirmed, sequence: UNSUBMITTED.sequence };
  }

  #id(key: string): string | null {
    const value = this.#record[key];
    return isRosterBridgeIdentifier(value, this.#bounds) ? value : null;
  }

  #range(): { readonly offset: number; readonly count: number } | null {
    const offset = this.#offset;
    const count = this.#count;
    if (!isOwnerSavedScalar(offset) || !isOwnerSavedScalar(count)) return null;
    return count >= 1 && count <= this.#bounds.maxSnapshotRows ? { offset, count } : null;
  }

  #entry(): {
    readonly hostRunId: string;
    readonly catalogId: string;
    readonly resultId: string;
    readonly entryId: string;
  } | null {
    const hostRunId = this.#hostRunId;
    const catalogId = this.#id("catalogId");
    const resultId = this.#id("resultId");
    const entryId = this.#id("entryId");
    if (catalogId === null || resultId === null || entryId === null) return null;
    return { hostRunId, catalogId, resultId, entryId };
  }
}

/** `over-budget` is beyond this side's own window byte budget, not a peer fault. */
type SavedStaging = "staged" | "incoherent" | "over-budget";

/**
 * One window being staged for one read. It is published only whole: until
 * {@link complete} returns facts, nothing staged is visible to anyone, and any
 * refused step is final for this assembly.
 */
class SavedWindowAssembly {
  readonly #begin: RosterBridgeSavedWindowBeginFrame;
  readonly #bounds: RosterBridgeBounds;
  readonly #entries: OwnerSavedEntry[] = [];
  readonly #ids = new Set<string>();
  #pageIndex = 0;
  #bytes = 0;
  /** One oversized entry being reassembled from consecutive fragments, if any. */
  #fragment: { readonly parts: number; readonly texts: string[]; bytes: number } | null = null;

  private constructor(begin: RosterBridgeSavedWindowBeginFrame, bounds: RosterBridgeBounds) {
    this.#begin = begin;
    this.#bounds = bounds;
  }

  /** Start the window this exact read asked for, or null when it is another one. */
  static begin(
    request: SavedReadFrame,
    begin: RosterBridgeSavedWindowBeginFrame,
    bounds: RosterBridgeBounds,
  ): SavedWindowAssembly | null {
    if (begin.hostRunId !== request.hostRunId
      // A search keeps its catalog; a window keeps its catalog AND result. A list
      // may legitimately name a fresh catalog and result.
      || (request.type !== "saved_list_request" && begin.catalogId !== request.catalogId)
      || (request.type === "saved_window_request" && begin.resultId !== request.resultId)
      || begin.offset !== request.offset
      || begin.rows > request.count
      // A non-empty remainder must make progress: a response can never present a
      // non-empty result as an empty window.
      || (begin.offset < begin.total && begin.rows === 0)) return null;
    return new SavedWindowAssembly(begin, bounds);
  }

  page(frame: RosterBridgeSavedWindowPageFrame): SavedStaging {
    if (this.#fragment !== null || !this.#nextPage(frame.pageIndex) || frame.entries.length === 0) return "incoherent";
    const fresh = new Set<string>();
    let bytes = this.#bytes;
    for (const entry of frame.entries) {
      if (this.#entries.length + fresh.size >= this.#begin.rows
        || this.#ids.has(entry.entryId)
        || fresh.has(entry.entryId)) return "incoherent";
      fresh.add(entry.entryId);
      bytes += Buffer.byteLength(JSON.stringify(entry), "utf8");
    }
    if (bytes > this.#bounds.maxSnapshotBytes) return "over-budget";
    for (const entry of frame.entries) this.#stage(entry);
    this.#bytes = bytes;
    this.#pageIndex += 1;
    return "staged";
  }

  /**
   * One part of one oversized entry. Parts must arrive consecutively at the next
   * page index, exactly in order, with no page in between; the assembled text is
   * bounded by this side's own window byte budget at every part and must decode
   * to exactly one canonical, valid, not-yet-seen entry.
   */
  fragment(frame: RosterBridgeSavedWindowFragmentFrame): SavedStaging {
    if (!this.#nextPage(frame.pageIndex)) return "incoherent";
    const fragment = this.#fragment ?? { parts: frame.parts, texts: [], bytes: 0 };
    if (frame.parts !== fragment.parts
      || frame.part !== fragment.texts.length
      || this.#entries.length >= this.#begin.rows) return "incoherent";
    const bytes = fragment.bytes + Buffer.byteLength(frame.text, "utf8");
    if (this.#bytes + bytes > this.#bounds.maxSnapshotBytes) return "over-budget";
    fragment.texts.push(frame.text);
    fragment.bytes = bytes;
    this.#fragment = fragment;
    this.#pageIndex += 1;
    if (fragment.texts.length < fragment.parts) return "staged";
    this.#fragment = null;
    let entry: OwnerSavedEntry;
    try {
      entry = decodeRosterBridgeSavedEntryText(fragment.texts.join(""), this.#bounds);
    } catch {
      return "incoherent";
    }
    if (this.#ids.has(entry.entryId)) return "incoherent";
    this.#stage(entry);
    this.#bytes += bytes;
    return "staged";
  }

  /** The whole window, or null when anything announced is missing or different. */
  complete(frame: RosterBridgeSavedWindowEndFrame): OwnerSavedWindowFacts | null {
    const begin = this.#begin;
    if (this.#fragment !== null
      || frame.rows !== begin.rows
      || frame.pageCount !== begin.pageCount
      || this.#pageIndex !== begin.pageCount
      || this.#entries.length !== begin.rows) return null;
    return Object.freeze({
      kind: "window" as const,
      hostRunId: begin.hostRunId,
      catalogId: begin.catalogId,
      resultId: begin.resultId,
      total: begin.total,
      issueCount: begin.issueCount,
      offset: begin.offset,
      entries: Object.freeze([...this.#entries]),
    });
  }

  #nextPage(pageIndex: number): boolean {
    return pageIndex === this.#pageIndex && pageIndex < this.#begin.pageCount;
  }

  #stage(entry: OwnerSavedEntry): void {
    this.#entries.push(entry);
    this.#ids.add(entry.entryId);
  }
}

export class ViewerSavedExchange {
  /** The callable surface handed to this viewer's consumers. */
  readonly viewer: RosterBridgeSavedViewer;

  readonly #authority: ViewerExchangeAuthority;
  readonly #send: ViewerExchangeSend;
  readonly #bounds: RosterBridgeBounds;
  readonly #onPolicy: ((policy: OwnerSavedPolicy | undefined) => void) | undefined;
  /** The ONE outstanding Saved operation on this channel, if any. */
  #pending: SavedPending | null = null;
  /**
   * This channel's shared Saved anti-replay high-water: advanced once per attempt
   * and never rewound or reused. A new channel starts at 0.
   */
  #sequence = 0;
  /** Described owner delete policy for the current run; `undefined` is unknown. */
  #policy: OwnerSavedPolicy | undefined = undefined;

  constructor(
    authority: ViewerExchangeAuthority,
    send: ViewerExchangeSend,
    bounds: RosterBridgeBounds,
    onPolicy: ((policy: OwnerSavedPolicy | undefined) => void) | undefined,
  ) {
    this.#authority = authority;
    this.#send = send;
    this.#bounds = bounds;
    this.#onPolicy = typeof onPolicy === "function" ? onPolicy : undefined;
    const currentPolicy = (): OwnerSavedPolicy | undefined => this.#policy;
    const read = (frame: (reader: SavedRequestReader) => SavedReadFrame | null) =>
      (request: unknown, options?: PeerSavedSendOptions) =>
        this.#submit<SavedReadFrame, OwnerSavedWindowFacts>(request, frame, options,
          (attempt) => ({ ...attempt, kind: "read", assembly: null }));
    this.viewer = Object.freeze({
      get supported(): boolean {
        return authority.granted();
      },
      get policy(): OwnerSavedPolicy | undefined {
        return currentPolicy();
      },
      list: read((reader) => reader.list()),
      search: read((reader) => reader.search()),
      window: read((reader) => reader.window()),
      resume: (request: OwnerSavedResumeRequest, options?: PeerSavedSendOptions) =>
        this.#submit<RosterBridgeSavedResumeRequestFrame, OwnerSavedResumeFacts>(request,
          (reader) => reader.resume(), options, (attempt) => ({ ...attempt, kind: "resume" })),
      remove: (request: OwnerSavedDeleteRequest, options?: PeerSavedSendOptions) =>
        this.#submit<RosterBridgeSavedDeleteRequestFrame, OwnerSavedDeleteFacts>(request,
          (reader) => reader.remove(), options, (attempt) => ({ ...attempt, kind: "delete" })),
    });
  }

  /** One operation is waiting for its answer or its deadline. */
  get inFlight(): boolean {
    return this.#pending !== null;
  }

  /** Take one owner frame. The caller has already proved the capability. */
  receive(frame: SavedOwnerFrame): ViewerExchangeVerdict {
    if (frame.type === "saved_policy") {
      // A description for a run this side does not currently observe is stale
      // and is dropped; it can never become the current description.
      if (this.#authority.runCurrent(frame.hostRunId)) {
        this.#describe(Object.freeze({ hostRunId: frame.hostRunId, deleteExposed: frame.deleteExposed }));
      }
      return "handled";
    }
    const pending = this.#pending;
    // Unsolicited, foreign, superseded, or already-settled ids resolve nothing.
    if (pending === null || pending.frame.requestId !== frame.requestId) return "handled";
    if (pending.deadline.expired()) {
      // Expired even if its timer has not been dispatched yet.
      this.#abandon(pending);
      return "handled";
    }
    switch (frame.type) {
      case "saved_resume_result": {
        if (pending.kind !== "resume") return this.#violation(pending);
        const facts = frame.outcome;
        // An answer about another run establishes nothing about this request.
        if (facts.kind === "started" && facts.hostRunId !== pending.frame.hostRunId) this.#abandon(pending);
        else if (this.#retire(pending)) pending.settle({ kind: "owner-result", outcome: facts });
        return "handled";
      }
      case "saved_delete_result":
        if (pending.kind !== "delete") return this.#violation(pending);
        if (this.#retire(pending)) pending.settle({ kind: "owner-result", outcome: frame.outcome });
        return "handled";
      case "saved_window_result":
        if (pending.kind !== "read") return this.#violation(pending);
        // A fixed answer, before or instead of a transfer; nothing staged survives.
        if (this.#retire(pending)) pending.settle({ kind: "owner-result", outcome: frame.outcome });
        return "handled";
      default:
        return pending.kind === "read" ? this.#receiveTransfer(pending, frame) : this.#violation(pending);
    }
  }

  /**
   * The live subscription ended: its run is no longer observed, so a pending read
   * (which the owner abandons with that subscription) is unknown and the policy
   * description returns to unknown. A pending resume or delete keeps waiting for
   * its own correlated answer or deadline.
   */
  endObservation(): void {
    const pending = this.#pending;
    if (pending?.kind === "read") this.#abandon(pending);
    this.#describe(undefined);
  }

  /**
   * The channel was lost or stopped. Nothing is ever replayed, so whatever is
   * pending is unknown. Repeatable: the authority, not this exchange, refuses
   * everything submitted afterwards.
   */
  endChannel(): void {
    const pending = this.#pending;
    if (pending !== null) this.#abandon(pending);
    this.#describe(undefined);
  }

  /**
   * Submit one Saved request. Every refusal before the transport write is
   * positively `not-sent`; once the transport was invoked the only honest answers
   * are the owner's own outcome or `unknown`. A newer read supersedes an older
   * read (which settles `unknown`); a pending resume or delete is never
   * superseded, so any colliding request is refused `busy` without being queued.
   * Nothing is ever retried, replayed, or cancelled.
   */
  #submit<Frame extends RosterBridgeSavedRequestFrame, Facts>(
    request: unknown,
    read: (reader: SavedRequestReader) => Frame | null,
    options: PeerSavedSendOptions | undefined,
    open: (attempt: SavedAttempt<Frame, Facts>) => SavedPending,
  ): Promise<PeerSavedResult<Facts>> {
    if (!this.#authority.admitting()) return Promise.resolve(savedNotSent("not-ready"));
    if (!this.#authority.granted()) return Promise.resolve(savedNotSent("capability-unsupported"));
    const reader = SavedRequestReader.of(request, this.#bounds);
    const draft = reader === null ? null : read(reader);
    if (draft === null) return Promise.resolve(savedNotSent("invalid-request"));
    if (!this.#authority.runCurrent(draft.hostRunId)) return Promise.resolve(savedNotSent("target-unavailable"));
    const existing = this.#pending;
    if (existing !== null && (existing.kind !== "read" || isMutationFrame(draft))) {
      return Promise.resolve(savedNotSent("busy"));
    }
    if (this.#sequence >= Number.MAX_SAFE_INTEGER) return Promise.resolve(savedNotSent("limit"));
    const sequence = this.#sequence + 1;
    const frame: Frame = { ...draft, requestId: randomUUID(), sequence };
    try {
      // The ONLY size bound on a query is that this one frame fits the lane.
      encodeRosterBridgeFrame(frame, this.#bounds);
    } catch {
      return Promise.resolve(savedNotSent("invalid-request"));
    }
    // The older read is superseded: it can no longer settle with owner data.
    if (existing !== null) this.#abandon(existing);
    // Advanced now and never rewound, whatever happens to this attempt.
    this.#sequence = sequence;
    const answer = viewerAnswer<PeerSavedResult<Facts>>();
    const pending: SavedPending = open({
      frame,
      deadline: new ViewerRequestDeadline(() => this.#abandon(pending)),
      settle: answer.settle,
    });
    this.#pending = pending;
    // The same patience class as Create for the first answer; never a retry.
    pending.deadline.arm(this.#bounds.createResultTimeoutMs);
    const gate = viewerRequestGate(this.#authority, {
      hostRunId: frame.hostRunId,
      deadline: pending.deadline,
      outstanding: () => this.#pending === pending,
    }, options?.stillCurrent);
    void this.#send(frame, gate).then((written) => {
      if (written.ok) return;
      // Invoked and then rejected: the owner may still have accepted it.
      this.#abandon(pending, written.sent ? { kind: "unknown" } : savedNotSent(written.reason));
    });
    return answer.promise;
  }

  #receiveTransfer(pending: SavedRead, frame: SavedTransferFrame): ViewerExchangeVerdict {
    let assembly = pending.assembly;
    let staging: SavedStaging = "staged";
    if (frame.type === "saved_window_begin") {
      if (assembly !== null) return this.#violation(pending);
      assembly = SavedWindowAssembly.begin(pending.frame, frame, this.#bounds);
      if (assembly === null) return this.#violation(pending);
      pending.assembly = assembly;
    } else if (assembly === null) {
      return this.#violation(pending);
    } else if (frame.type === "saved_window_end") {
      const facts = assembly.complete(frame);
      if (facts === null) return this.#violation(pending);
      if (this.#retire(pending)) pending.settle({ kind: "owner-result", outcome: facts });
      return "handled";
    } else {
      staging = frame.type === "saved_window_page" ? assembly.page(frame) : assembly.fragment(frame);
    }
    if (staging === "incoherent") return this.#violation(pending);
    if (staging === "over-budget") this.#abandon(pending);
    else pending.deadline.arm(this.#bounds.transferIdleTimeoutMs);
    return "handled";
  }

  /** Release the one pending operation; false when it was already settled. */
  #retire(pending: SavedPending): boolean {
    if (this.#pending !== pending) return false;
    this.#pending = null;
    pending.deadline.release();
    if (pending.kind === "read") pending.assembly = null;
    return true;
  }

  /** Settle without any owner data: unknown unless nothing was ever submitted. */
  #abandon(pending: SavedPending, result: SavedUnanswered = { kind: "unknown" }): void {
    if (this.#retire(pending)) pending.settle(result);
  }

  /** Incoherent data for this side's own pending request fails closed. */
  #violation(pending: SavedPending): ViewerExchangeVerdict {
    this.#abandon(pending);
    return "violation";
  }

  #describe(policy: OwnerSavedPolicy | undefined): void {
    const previous = this.#policy;
    if (previous?.hostRunId === policy?.hostRunId && previous?.deleteExposed === policy?.deleteExposed) return;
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
