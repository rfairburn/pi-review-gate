/**
 * Owner side of the optional Saved catalog exchange on ONE roster channel.
 *
 * The exchange is a third injected owner capability: a view factory plus a live
 * delete-exposure policy callback, supplied together or not at all. It creates at
 * most ONE ephemeral view, lazily, after the first authorized Saved request, and
 * disposes it with the channel; it keeps no catalog registry, history, or queue.
 * Every request is admitted only on the exact proved peer with the current
 * receiving grant, for the EXACT owner run of the live subscription (an empty
 * roster is fine; no row, selection, focus, or native tuple is needed), and with
 * a fresh value of the channel's shared monotonic Saved sequence.
 *
 * One operation is pending per channel: a newer read may supersede an older read,
 * while a resume or delete is never superseded, cancelled, or replayed. Delete is
 * admitted only while the live policy says it is exposed. The provider's guard
 * repeats independent authorization, not that preference decision; completed
 * deletion is reported truthfully under the still-current transport and run
 * authorization.
 *
 * Everything that belongs to that exchange lives here: the view, the admission
 * order, the one pending operation and its abort signal, the one window transfer,
 * and the bounded outbox (one accepted result, one waiting refusal, and one
 * coalesced policy publication read live at dispatch). The channel binding keeps
 * the handshake, the grant, the run, the send slot, and the fairness between
 * frame families; it is consulted only through {@link RosterExchangeAuthority}
 * and {@link RosterExchangeSlot}. Nothing here fences or closes the channel.
 *
 * The authorizer, the policy, the factory, the view, and abort listeners are
 * owner code and may reenter this exchange. After each of them, object identity
 * and the send slot are re-checked before anything is changed or written.
 */

import {
  isOwnerSavedCatalogView,
  isOwnerSavedDeleteFacts,
  isOwnerSavedResumeFacts,
  isOwnerSavedWindowFacts,
  type OwnerRemoteHistoryDeletePolicy,
  type OwnerSavedAuthorizationGuard,
  type OwnerSavedCatalogView,
  type OwnerSavedCatalogViewFactory,
  type OwnerSavedDeleteFacts,
  type OwnerSavedEntry,
  type OwnerSavedResumeFacts,
  type OwnerSavedWindowFacts,
  type OwnerSavedWindowOutcome,
} from "./peer-saved";
import type { RosterExchangeAuthority, RosterExchangeSlot } from "./roster-bridge-host-exchange";
import {
  buildRosterBridgeSavedWindowTransfer,
  encodeRosterBridgeFrame,
  isRosterBridgeProtocolError,
  type RosterBridgeBounds,
  type RosterBridgeSavedDeleteRequestFrame,
  type RosterBridgeSavedFrame,
  type RosterBridgeSavedRequestFrame,
  type RosterBridgeSavedResumeRequestFrame,
} from "./roster-bridge-protocol";

/** Fixed diagnostic codes of this exchange. Never a row, path, key, or exception. */
export type OwnerSavedDiagnosticCode =
  | "saved_accepted"
  | "saved_refused"
  | "saved_reply_dropped"
  | "saved_window_sent"
  | "saved_policy_sent";

export type OwnerSavedDiagnosticSink = (
  code: OwnerSavedDiagnosticCode | "send_failed",
  extra?: { readonly rows: number; readonly pages: number },
) => void;

/** The validated Saved provider pair, captured once at host construction. */
export interface SavedProviders {
  readonly createView: OwnerSavedCatalogViewFactory;
  readonly deleteExposed: OwnerRemoteHistoryDeletePolicy;
}

type SavedMutationFrame = RosterBridgeSavedResumeRequestFrame | RosterBridgeSavedDeleteRequestFrame;
type SavedReadFrame = Exclude<RosterBridgeSavedRequestFrame, SavedMutationFrame>;

interface SavedRead {
  readonly kind: "read";
  readonly frame: SavedReadFrame;
  /** Fires only when a newer read supersedes this read or its subscription ends. */
  readonly controller: AbortController;
}

/** A resume or delete. It has no abort signal because nothing may cancel it. */
interface SavedMutation {
  readonly kind: "mutation";
  readonly frame: SavedMutationFrame;
}

type SavedOp = SavedRead | SavedMutation;

/** One in-flight window sharing the channel's single send slot. */
interface SavedTransfer {
  readonly op: SavedRead;
  readonly frames: readonly Buffer[];
  readonly rows: number;
  readonly pages: number;
  index: number;
}

/**
 * Validate the all-or-nothing provider pair: a view without a live delete policy
 * (or the reverse) is a partial configuration and is refused rather than
 * defaulted. `null` means neither exists.
 */
export function captureSavedProviders(
  createView: OwnerSavedCatalogViewFactory | undefined,
  deleteExposed: OwnerRemoteHistoryDeletePolicy | undefined,
): SavedProviders | null {
  if (createView === undefined && deleteExposed === undefined) return null;
  if (typeof createView !== "function" || typeof deleteExposed !== "function") {
    throw new TypeError("roster metadata host requires a Saved view factory and a live delete policy together");
  }
  return Object.freeze({ createView, deleteExposed });
}

function isMutationFrame(frame: RosterBridgeSavedRequestFrame): frame is SavedMutationFrame {
  return frame.type === "saved_resume_request" || frame.type === "saved_delete_request";
}

/** The window must describe exactly what this request asked for. */
function windowAnswers(
  frame: SavedReadFrame,
  facts: Extract<OwnerSavedWindowFacts, { readonly kind: "window" }>,
): boolean {
  if (facts.hostRunId !== frame.hostRunId) return false;
  // A search keeps its catalog; a window keeps its catalog AND result.
  if (frame.type !== "saved_list_request" && facts.catalogId !== frame.catalogId) return false;
  if (frame.type === "saved_window_request" && facts.resultId !== frame.resultId) return false;
  if (facts.offset !== frame.offset) return false;
  return facts.entries.length === Math.min(frame.count, facts.total - facts.offset);
}

export class OwnerSavedExchange {
  readonly #providers: SavedProviders;
  readonly #authority: RosterExchangeAuthority;
  readonly #slot: RosterExchangeSlot;
  readonly #bounds: RosterBridgeBounds;
  readonly #diagnostic: OwnerSavedDiagnosticSink;

  /**
   * The shared anti-replay high-water. An ADMISSION fence only: advancing it never
   * cancels or drops an operation already accepted. Outlives every subscription.
   */
  #sequence = 0;
  /** The ONE lazily created catalog view, and whether it may still be created. */
  #view: OwnerSavedCatalogView | null = null;
  #viewDisposed = false;
  /** The ONE pending operation, if any. Never a queue. */
  #op: SavedOp | null = null;
  /** The one in-flight window transfer, if any. */
  #transfer: SavedTransfer | null = null;
  /**
   * The accepted operation's one fixed result waiting for the send slot. The
   * operation stays pending until this is handed to the transport, so at most one
   * ever waits and a newer request meanwhile is refused `busy`.
   */
  #result: { readonly op: SavedOp; readonly bytes: Buffer } | null = null;
  /** At most one pre-invocation refusal waiting for the send slot. */
  #refusal: Buffer | null = null;
  /** A coalesced policy publication, read live at dispatch. */
  #policyDirty = false;
  /** Bumped by each policy dispatch so a stale reentrant read never wins. */
  #policyGeneration = 0;
  /** The last policy description handed to the transport for the current run. */
  #policySent: { readonly hostRunId: string; readonly deleteExposed: boolean } | null = null;

  constructor(
    providers: SavedProviders,
    authority: RosterExchangeAuthority,
    slot: RosterExchangeSlot,
    bounds: RosterBridgeBounds,
    diagnostic: OwnerSavedDiagnosticSink,
  ) {
    this.#providers = providers;
    this.#authority = authority;
    this.#slot = slot;
    this.#bounds = bounds;
    this.#diagnostic = diagnostic;
  }

  // -------------------------------------------------------- binding-facing

  /**
   * Admit one request from a live, unfenced, post-hello channel, answer it with a
   * fixed refusal, or say nothing.
   *
   * An unauthorized request gets no write at all. The shared sequence is then
   * compared and consumed, so a replay is refused before any provider work. A
   * newer read supersedes an older read, and anything else that collides is
   * refused `busy` without touching the accepted operation or its eventual
   * result. Each delete/prepare reads the owner's current policy once, here:
   * later preference changes do not revoke that request, while the independent
   * binding, run, and grant proofs stay live.
   */
  accept(frame: RosterBridgeSavedRequestFrame): void {
    if (!this.#authority.bindingAuthorized()) {
      this.#diagnostic("saved_refused");
      return;
    }
    if (frame.sequence <= this.#sequence) {
      // A previous or duplicated attempt number: refused before any provider call,
      // and the high-water is unchanged.
      this.#refuse(frame, "duplicate");
      return;
    }
    // Consumed now, whichever answer follows.
    this.#sequence = frame.sequence;
    const mutation = isMutationFrame(frame);
    const { hostRunId } = frame;
    if (this.#op !== null && (mutation || this.#op.kind === "mutation")) {
      this.#refuse(frame, "busy");
      return;
    }
    if (!this.#authority.runCurrent(hostRunId)) {
      this.#refuse(frame, "stale");
      return;
    }
    if (frame.type === "saved_delete_request") {
      const exposed = this.#readDeleteExposed();
      // The policy and authorizer callbacks are arbitrary owner code: re-prove the
      // binding after them before any write, and report the run honestly.
      if (!this.#authority.bindingAuthorized()) {
        this.#diagnostic("saved_refused");
        return;
      }
      if (!this.#authority.runCurrent(hostRunId)) {
        this.#refuse(frame, "stale");
        return;
      }
      if (!exposed) {
        // A capability, a stale viewer description, or a confirmation never
        // overrides the live server policy.
        this.#refuse(frame, "policy");
        return;
      }
    }
    const view = this.#ensureView();
    // The factory is arbitrary owner code too.
    if (!this.#authority.bindingAuthorized()) {
      this.#diagnostic("saved_refused");
      return;
    }
    if (view === null) {
      this.#refuse(frame, "admission");
      return;
    }
    // Read again: every callout above may have admitted another operation.
    const active = this.#pending();
    if (active !== null) {
      if (mutation || active.kind === "mutation") {
        this.#refuse(frame, "busy");
        return;
      }
      // A newer read supersedes the older READ only: its signal fires and its
      // transfer is discarded. Abort listeners are owner code, so re-prove after.
      this.#abortRead();
      if (!this.#authority.bindingAuthorized()) {
        this.#diagnostic("saved_refused");
        return;
      }
      if (this.#pending() !== null) {
        this.#refuse(frame, "busy");
        return;
      }
    }
    if (!this.#authority.runCurrent(hostRunId)) {
      this.#refuse(frame, "stale");
      return;
    }
    const op: SavedOp = isMutationFrame(frame)
      ? Object.freeze({ kind: "mutation", frame })
      : Object.freeze({ kind: "read", frame, controller: new AbortController() });
    this.#op = op;
    this.#diagnostic("saved_accepted");
    this.#invoke(view, op);
  }

  /**
   * The described delete policy may be out of date. It is read again when the send
   * slot next serves this exchange; waking the slot is the caller's decision.
   */
  markPolicyStale(): void {
    this.#policyDirty = true;
  }

  /**
   * Whether a frame could be served now. Fixed answers and the policy need no
   * subscription (a refusal can answer a request made before one); a window does.
   */
  hasWork(subscribed: boolean): boolean {
    return this.#result !== null
      || this.#refusal !== null
      || this.#policyDirty
      || (subscribed && this.#transfer !== null);
  }

  /**
   * Serve one frame through the free send slot: the accepted operation's result,
   * then one waiting refusal, then one policy publication, then the next window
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
   * The subscription ended. Reads are tied to its run, so they end with it. An
   * accepted resume or delete is NOT touched: it keeps running under the owner's
   * own lifecycle and its answer waits for the exact run to be current. Also kept
   * are the sequence high-water, a refusal still waiting to be written, and a
   * policy notification the next published run will answer.
   */
  retireSubscription(): void {
    this.#policySent = null;
    this.#abortRead();
  }

  /**
   * The channel stops answering. This is delivery bookkeeping only: an accepted
   * resume or delete keeps running and its result is dropped. The view is released
   * separately, by {@link disposeView}, once the binding has told the viewer.
   */
  endDelivery(): void {
    this.retireSubscription();
    this.#op = null;
    this.#result = null;
    this.#refusal = null;
    this.#policyDirty = false;
  }

  /**
   * Release the one view and never create another. Disposal releases read and
   * resource state only and never cancels accepted resume or delete work.
   */
  disposeView(): void {
    const view = this.#view;
    this.#view = null;
    this.#viewDisposed = true;
    if (view !== null) this.#releaseView(view);
  }

  // ------------------------------------------------------------- live facts

  /** The pending operation, read afresh after owner code may have replaced it. */
  #pending(): SavedOp | null {
    return this.#op;
  }

  /** The LIVE server delete exposure. Non-`true` or throwing means OFF. */
  #readDeleteExposed(): boolean {
    try {
      return this.#providers.deleteExposed() === true;
    } catch {
      return false;
    }
  }

  /** An answer whose proof was lost: withheld from a live peer, or too late for a gone one. */
  #reportWithheld(): void {
    this.#diagnostic(this.#authority.bindingLive() ? "saved_refused" : "saved_reply_dropped");
  }

  // --------------------------------------------------------------- the view

  /** Lazily create the ONE view. Null when unavailable or retired. */
  #ensureView(): OwnerSavedCatalogView | null {
    if (this.#view !== null) return this.#view;
    if (this.#viewDisposed) return null;
    let created: unknown;
    try {
      created = this.#providers.createView();
    } catch {
      return null;
    }
    if (!isOwnerSavedCatalogView(created)) return null;
    return this.#adoptView(created);
  }

  /**
   * Install a created view, unless the channel retired or another view was
   * installed reentrantly during the factory call: then this extra one is
   * released and never used.
   */
  #adoptView(created: OwnerSavedCatalogView): OwnerSavedCatalogView | null {
    if (this.#viewDisposed || this.#view !== null) {
      this.#releaseView(created);
      return this.#view;
    }
    this.#view = created;
    return created;
  }

  #releaseView(view: OwnerSavedCatalogView): void {
    try {
      view.dispose();
    } catch {
      // Disposal is best effort.
    }
  }

  // ---------------------------------------------------------- provider work

  /**
   * Reach the view from a detached continuation, after one last live proof, and
   * hand it a reusable guard for its own later checks. Live authorization remains
   * required before provider work and protected effects, including trash/unlink;
   * the delete preference was decided once at admission. A read must also not be
   * superseded. A rejected or throwing provider is honestly `unknown`.
   */
  #invoke(view: OwnerSavedCatalogView, op: SavedOp): void {
    const { hostRunId } = op.frame;
    const guard: OwnerSavedAuthorizationGuard = op.kind === "read"
      ? () => this.#op === op && this.#authority.runAuthorized(hostRunId) && this.#op === op
      : () => this.#authority.runAuthorized(hostRunId);
    void Promise.resolve()
      .then(() => {
        if (this.#op !== op || !guard()) {
          this.#complete(op, { kind: "unknown" });
          return undefined;
        }
        const answer = op.kind === "read" ? this.#read(view, op, guard) : this.#mutate(view, op.frame, guard);
        return answer.then(
          (facts) => this.#complete(op, facts),
          () => this.#complete(op, { kind: "unknown" }),
        );
      })
      // A synchronous provider throw or an unexpected fault still settles the
      // operation honestly and frees the channel's one Saved operation.
      .catch(() => this.#complete(op, { kind: "unknown" }));
  }

  /** Call exactly the read the frame names, with exactly its fields. */
  #read(view: OwnerSavedCatalogView, op: SavedRead, guard: OwnerSavedAuthorizationGuard): Promise<unknown> {
    const { frame } = op;
    const { signal } = op.controller;
    const { hostRunId, offset, count } = frame;
    switch (frame.type) {
      case "saved_list_request":
        return Promise.resolve(view.list(
          Object.freeze({ hostRunId, query: frame.query, offset, count }), signal, guard,
        ));
      case "saved_search_request":
        return Promise.resolve(view.search(
          Object.freeze({ hostRunId, catalogId: frame.catalogId, query: frame.query, offset, count }), signal, guard,
        ));
      case "saved_window_request":
        return Promise.resolve(view.window(
          Object.freeze({ hostRunId, catalogId: frame.catalogId, resultId: frame.resultId, offset, count }), signal, guard,
        ));
    }
  }

  /** Call exactly the resume or delete the frame names, with exactly its fields. */
  #mutate(
    view: OwnerSavedCatalogView,
    frame: SavedMutationFrame,
    guard: OwnerSavedAuthorizationGuard,
  ): Promise<unknown> {
    const { hostRunId, catalogId, resultId, entryId } = frame;
    return frame.type === "saved_resume_request"
      ? Promise.resolve(view.resume(Object.freeze({ hostRunId, catalogId, resultId, entryId }), guard))
      : Promise.resolve(view.remove(
        Object.freeze({ hostRunId, catalogId, resultId, entryId, confirmed: frame.confirmed }), guard,
      ));
  }

  /**
   * Supersede or abandon the pending READ, if any, and discard the transfer.
   * Never touches a pending resume or delete, or its waiting result.
   */
  #abortRead(): void {
    this.#transfer = null;
    const op = this.#op;
    if (op === null || op.kind !== "read") return;
    this.#op = null;
    if (this.#result?.op === op) this.#result = null;
    try {
      op.controller.abort();
    } catch {
      // An abort listener's failure changes nothing here.
    }
  }

  /** Answer one settled operation, unless it was superseded, abandoned, or already answered. */
  #complete(op: SavedOp, facts: unknown): void {
    if (this.#op !== op) return;
    if (!this.#authority.bindingLive()) {
      this.#op = null;
      this.#diagnostic("saved_reply_dropped");
      return;
    }
    if (op.kind === "read") this.#completeRead(op, facts);
    else this.#completeMutation(op, facts);
  }

  /**
   * Answer one completed read: a validated, coherent window becomes one bounded
   * transfer on the shared send slot; anything else becomes one fixed result.
   */
  #completeRead(op: SavedRead, facts: unknown): void {
    const { frame } = op;
    if (!this.#authority.bindingAuthorized()) {
      if (this.#op === op) this.#op = null;
      this.#reportWithheld();
      return;
    }
    // The authorizer is owner code and may have superseded or retired this read.
    if (this.#op !== op) return;
    if (!this.#authority.runCurrent(frame.hostRunId)) {
      this.#queueWindowResult(op, { kind: "refused", reason: "stale" });
      return;
    }
    if (!isOwnerSavedWindowFacts(facts)) {
      this.#queueWindowResult(op, { kind: "unknown" });
      return;
    }
    if (facts.kind !== "window") {
      this.#queueWindowResult(op, facts);
      return;
    }
    if (!windowAnswers(frame, facts)) {
      // A window for another run, catalog, result, or offset, or one that silently
      // returned fewer rows than it had, is never forwarded.
      this.#queueWindowResult(op, { kind: "unknown" });
      return;
    }
    let built: ReturnType<typeof buildRosterBridgeSavedWindowTransfer>;
    try {
      built = buildRosterBridgeSavedWindowTransfer({
        requestId: frame.requestId,
        hostRunId: frame.hostRunId,
        catalogId: facts.catalogId,
        resultId: facts.resultId,
        total: facts.total,
        issueCount: facts.issueCount,
        offset: facts.offset,
        // Copied field by field: exactly the closed entry shape, nothing more.
        entries: facts.entries.map((entry): OwnerSavedEntry => ({
          entryId: entry.entryId,
          sessionId: entry.sessionId,
          file: entry.file,
          caption: entry.caption,
          cwd: entry.cwd,
        })),
        bounds: this.#bounds,
      });
    } catch (error) {
      this.#queueWindowResult(op,
        isRosterBridgeProtocolError(error) && error.code === "row_unrepresentable"
          ? { kind: "refused", reason: "unrepresentable" }
          : { kind: "unknown" });
      return;
    }
    this.#transfer = { op, frames: built.frames, rows: built.rows, pages: built.pageCount, index: 0 };
    this.#slot.wake();
  }

  /**
   * Answer one completed resume or delete. Delivery (checked when the result is
   * actually written) needs the still-current transport, binding, and run
   * authorization — and NOT the current delete policy: an operation that already
   * completed is reported truthfully, and is never cancelled, rolled back,
   * retried, or re-run here.
   */
  #completeMutation(op: SavedMutation, facts: unknown): void {
    const { requestId, hostRunId, type } = op.frame;
    if (type === "saved_resume_request") {
      let outcome: OwnerSavedResumeFacts = isOwnerSavedResumeFacts(facts) ? facts : { kind: "unknown" };
      // A start in another run is never reported as this request's.
      if (outcome.kind === "started" && outcome.hostRunId !== hostRunId) outcome = { kind: "unknown" };
      this.#queueResult(op, { type: "saved_resume_result", requestId, outcome });
      return;
    }
    const outcome: OwnerSavedDeleteFacts = isOwnerSavedDeleteFacts(facts) ? facts : { kind: "unknown" };
    this.#queueResult(op, { type: "saved_delete_result", requestId, outcome });
  }

  // --------------------------------------------------------- queued answers

  #queueWindowResult(op: SavedRead, outcome: OwnerSavedWindowOutcome): void {
    this.#queueResult(op, { type: "saved_window_result", requestId: op.frame.requestId, outcome });
  }

  /** Queue the accepted operation's own fixed result, or drop an unencodable one. */
  #queueResult(op: SavedOp, frame: RosterBridgeSavedFrame): void {
    const bytes = this.#encode(frame);
    if (bytes !== null) this.#result = { op, bytes };
    else if (this.#op === op) this.#op = null;
    this.#slot.wake();
  }

  /**
   * Queue one fixed pre-invocation refusal for exactly this request id. At most
   * one waits for the shared send slot; while it waits, any further refusal is
   * dropped (the requester then learns `unknown` from its own finite deadline), so
   * a flood of rejected requests can never accumulate writes.
   */
  #refuse(
    frame: RosterBridgeSavedRequestFrame,
    reason: "admission" | "duplicate" | "stale" | "busy" | "policy",
  ): void {
    this.#diagnostic("saved_refused");
    if (this.#refusal !== null) {
      this.#diagnostic("saved_reply_dropped");
      return;
    }
    const { requestId } = frame;
    let refusal: RosterBridgeSavedFrame;
    switch (frame.type) {
      case "saved_resume_request":
        refusal = { type: "saved_resume_result", requestId, outcome: { kind: "refused", reason } };
        break;
      case "saved_delete_request":
        refusal = { type: "saved_delete_result", requestId, outcome: { kind: "refused", reason } };
        break;
      default:
        // Delete policy never applies to a read.
        refusal = {
          type: "saved_window_result",
          requestId,
          outcome: { kind: "refused", reason: reason === "policy" ? "admission" : reason },
        };
    }
    const bytes = this.#encode(refusal);
    if (bytes === null) return;
    this.#refusal = bytes;
    this.#slot.wake();
  }

  /** Encode one control frame, or null (with a diagnostic) when it cannot be. */
  #encode(frame: RosterBridgeSavedFrame): Buffer | null {
    try {
      return encodeRosterBridgeFrame(frame, this.#bounds);
    } catch {
      this.#diagnostic("saved_reply_dropped");
      return null;
    }
  }

  // ---------------------------------------------------------------- serving

  /**
   * Write one fixed answer. A failed write drops that one answer and never claims
   * the operation did not happen; no frame behind it depends on it, so the
   * channel's work resumes.
   */
  #sendControl(bytes: Buffer, onFailed?: () => void): "yielded" {
    this.#slot.send(bytes, (written) => {
      if (!written) {
        onFailed?.();
        this.#diagnostic("saved_reply_dropped");
      }
      return "resume";
    });
    return "yielded";
  }

  /**
   * Authorization is re-proved at the actual write: a read is answered under the
   * binding's, a resume or delete additionally needs its exact run to still be
   * current. An item a reentrant pump claimed meanwhile is left to it. The
   * operation is released as its result is handed to the transport.
   */
  #serveResult(result: { readonly op: SavedOp; readonly bytes: Buffer }): "yielded" | "continue" {
    const { op } = result;
    const deliverable = op.kind === "mutation"
      ? this.#authority.runAuthorized(op.frame.hostRunId)
      : this.#authority.bindingAuthorized();
    if (this.#slot.busy() || this.#result !== result) return "yielded";
    this.#result = null;
    if (this.#op === op) this.#op = null;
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
   * Dispatch one coalesced policy publication for the current run: only when that
   * run has a complete published snapshot. The live policy is read HERE, at the
   * actual write, under a fresh generation: a reentrant notification during that
   * read or the authorizer callout supersedes this dispatch (it never writes the
   * older value), and an unchanged value is not re-sent. Description only — the
   * live policy itself is re-checked on every delete.
   */
  #servePolicy(): "yielded" | "continue" {
    this.#policyDirty = false;
    const hostRunId = this.#authority.publishedRun();
    if (hostRunId === null) return "continue";
    this.#policyGeneration += 1;
    const generation = this.#policyGeneration;
    const deleteExposed = this.#readDeleteExposed();
    // A nested dispatch already handled a newer read: this one is obsolete.
    if (generation !== this.#policyGeneration) return "yielded";
    if (this.#slot.busy()) {
      // Still the current publication, but other work (for example a roster
      // transfer the policy callback triggered) took the slot meanwhile: keep the
      // publication queued so it is dispatched, read fresh, once the slot frees.
      this.#policyDirty = true;
      return "yielded";
    }
    const authorized = this.#authority.runAuthorized(hostRunId) && this.#authority.publishedRun() === hostRunId;
    if (generation !== this.#policyGeneration) return "yielded";
    if (this.#slot.busy()) {
      this.#policyDirty = true;
      return "yielded";
    }
    // Unauthorized: nothing is described. Re-notified meanwhile: the next turn
    // dispatches a fresh read instead of this possibly older one.
    if (!authorized || this.#policyDirty) return "continue";
    const sent = this.#policySent;
    if (sent !== null && sent.hostRunId === hostRunId && sent.deleteExposed === deleteExposed) return "continue";
    const bytes = this.#encode({ type: "saved_policy", hostRunId, deleteExposed });
    if (bytes === null) return "continue";
    const record = Object.freeze({ hostRunId, deleteExposed });
    this.#policySent = record;
    this.#sendControl(bytes, () => {
      if (this.#policySent === record) this.#policySent = null;
    });
    this.#diagnostic("saved_policy_sent");
    return "yielded";
  }

  /**
   * Send the next frame of the one in-flight window. The transport, binding, and
   * exact run are re-proved immediately before EVERY frame; a lost proof discards
   * the rest of this window silently (no frame is written), and the requester
   * learns `unknown` from its own finite deadline. The operation is released once
   * the final frame is handed to the transport.
   */
  #serveTransfer(transfer: SavedTransfer): "yielded" | "continue" {
    if (!this.#authority.runAuthorized(transfer.op.frame.hostRunId)) {
      if (this.#transfer === transfer) this.#endTransfer(transfer);
      this.#diagnostic("saved_reply_dropped");
      return "continue";
    }
    // The authorizer is owner code: it may have replaced this transfer or claimed
    // the send slot. Whoever holds the slot now resumes the work when it settles.
    if (this.#slot.busy() || this.#transfer !== transfer) return "yielded";
    if (transfer.index === transfer.frames.length - 1 && this.#op === transfer.op) this.#op = null;
    this.#slot.send(transfer.frames[transfer.index], (written) => {
      // Superseded or retired while writing; this write still frees the slot.
      if (this.#transfer !== transfer) return "resume";
      if (!written) {
        this.#endTransfer(transfer);
        this.#diagnostic("send_failed");
        // A failed write breaks ordering for every frame behind it, exactly as
        // for a roster frame.
        return "abort-channel";
      }
      transfer.index += 1;
      if (transfer.index === transfer.frames.length) {
        this.#transfer = null;
        this.#diagnostic("saved_window_sent", { rows: transfer.rows, pages: transfer.pages });
      }
      return "resume";
    });
    return "yielded";
  }

  /** Drop the rest of one window and the read it was answering. */
  #endTransfer(transfer: SavedTransfer): void {
    this.#transfer = null;
    if (this.#op === transfer.op) this.#op = null;
  }
}
