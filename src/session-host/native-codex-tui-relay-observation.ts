/**
 * #796: everything the private Codex TUI relay knows about ONE connection
 * generation from watching it.
 *
 * The transport (`native-codex-tui-relay.ts`) hands this object each chunk
 * before forwarding it and reports plain socket facts. In return it learns only
 * which write would prove a TUI reply forwarded, and whether a close is worth
 * waiting a moment for. This object holds no socket and cannot write, so
 * nothing it concludes, withdraws, or loses can change what is forwarded.
 *
 * It owns, for that one generation and nothing longer:
 *
 * - intake: client bytes seen before the upgrade are retained under the metadata
 *   budget and replayed, in order, when following starts. Following ends for
 *   good on a withdrawal, a detach, or the close;
 * - the event log: one id, a strictly increasing sequence, and synchronous
 *   delivery. Detaching silences it; a withdrawal does not, so the generation's
 *   end is still reported;
 * - evidence about the generation itself: metadata loss, which side closed
 *   first, which chunks were lost on the way to their peer, and the two
 *   conclusions drawn from it, below.
 *
 * ## Conclusions
 *
 * - `input-responses-forwarded` is appended when the backend-bound write of the
 *   chunk that completed a reply succeeds, unless an earlier backend-bound chunk
 *   of the generation was lost or the generation already closed.
 * - `generation-closed` carries `clientMetadataComplete: true` only when the
 *   relay can attest that it projected the whole generation: the tap stayed
 *   enabled with no metadata-unavailable notice of any scope, the genuine
 *   initialize came first with no earlier request, the TUI's close signal came
 *   first (its WebSocket Close frame or EOF before any backend Close frame or
 *   EOF), both readable sides reached orderly EOF and both sockets' writes
 *   drained (no socket error, relay stop, handshake failure, or teardown
 *   before the peer's own close, which is awaited only briefly), both
 *   scanners stopped at a frame boundary, and every request in either
 *   direction was answered (and nothing scanned was dropped unforwarded). It
 *   is an attestation about this relay's own view, never a provider fact. A
 *   close where scanned bytes may never have reached their peer (dropped
 *   because the destination no longer accepted writes, a failed write, or a
 *   write still undrained at teardown) carries `forwardingIncomplete: true`
 *   instead.
 */

import type { NativeCodexTuiRelayRootEdgeNotice } from "./native-codex-root-item-projection";
import { RelayTrafficCorrelation } from "./native-codex-tui-relay-correlation";
import { WebSocketFrameScanner } from "./native-codex-tui-relay-frame-scanner";
import type {
  NativeCodexTuiRelayGenerationCloseReason,
  NativeCodexTuiRelayMetadataEvent,
  NativeCodexTuiRelayMetadataUnavailableReason,
  NativeCodexTuiRelayProjection,
} from "./native-codex-tui-relay-metadata";

/** One end of a relayed generation. */
export type RelaySide = "client" | "backend";

/** Receive-only owner sinks. The owner contains any consumer throw. */
export interface RelayObservationSinks {
  readonly metadata: (event: NativeCodexTuiRelayMetadataEvent) => void;
  /** The owner's private capture edge, or null when this relay has none. */
  readonly rootItem: ((notice: NativeCodexTuiRelayRootEdgeNotice) => void) | null;
  /** #1220: the owner's private accepted-steer signal, or null when this relay has none. */
  readonly acceptedUserSteer: ((threadId: string, turnId: string) => void) | null;
}

/** What only the sockets can say about a generation at the moment it closes. */
export interface RelayTransportEnd {
  /** Every forwarded chunk's write callback has completed. */
  readonly writesSettled: boolean;
  /** No socket error, and both sockets finished reading and writing. */
  readonly orderly: boolean;
}

/** Where client and backend bytes go: kept for a later replay, followed, or ignored. */
type Intake =
  | { readonly phase: "retaining"; readonly chunks: Buffer[]; bytes: number; overflowed: boolean }
  | {
      readonly phase: "following";
      readonly correlation: RelayTrafficCorrelation;
      readonly client: WebSocketFrameScanner;
      readonly backend: WebSocketFrameScanner;
    }
  | { readonly phase: "ended" };

const INTAKE_ENDED: Intake = Object.freeze({ phase: "ended" });

export class RelayGenerationObservation {
  readonly #connectionId: string;
  readonly #metadataMaxMessageBytes: number;
  readonly #sinks: RelayObservationSinks;

  #intake: Intake;
  /** False once detached: nothing more is appended, whatever still runs. */
  #attached: boolean;
  #withdrawn = false;
  #closed = false;
  #sequence = 0;
  /** #911: the sequence of the latest `input-response` this generation projected. */
  #latestReply: number | undefined;
  /** Close completeness only: some metadata-unavailable notice (any scope) was appended. */
  #metadataLoss = false;
  /**
   * Destinations some chunk may never have reached (sticky). A backend loss also
   * ends every later reply receipt: the reply's earlier fragments may be the
   * ones lost.
   */
  readonly #lostToward = new Set<RelaySide>();
  /** Close completeness only: each side whose readable half reached orderly EOF. */
  readonly #ended = new Set<RelaySide>();
  /**
   * Close completeness only: the side whose close signal came FIRST, ordered
   * across both directions and both kinds of signal (a scanned WebSocket Close
   * frame or a readable orderly EOF).
   */
  #closeInitiator: RelaySide | undefined;

  constructor(options: {
    readonly connectionId: string;
    readonly metadataMaxMessageBytes: number;
    /** False when the owner detached its tap before this generation began. */
    readonly attached: boolean;
    readonly sinks: RelayObservationSinks;
  }) {
    this.#connectionId = options.connectionId;
    this.#metadataMaxMessageBytes = options.metadataMaxMessageBytes;
    this.#attached = options.attached;
    this.#sinks = options.sinks;
    this.#intake = options.attached ? { phase: "retaining", chunks: [], bytes: 0, overflowed: false } : INTAKE_ENDED;
  }

  /* ------------------------------------------------------- traffic, in order */

  /**
   * Observe one client chunk about to be forwarded. Before {@link start} it is
   * only retained. Returns the sequence of the last TUI reply this chunk
   * completed, for {@link replyForwarded} once the chunk's write succeeds.
   */
  clientChunk(chunk: Buffer): number | undefined {
    const intake = this.#intake;
    if (intake.phase === "retaining") {
      // Once a whole chunk is omitted the retained bytes may end inside a frame,
      // so none of them can be replayed: start() withdraws instead.
      if (intake.overflowed || chunk.length === 0) return undefined;
      if (intake.bytes + chunk.length > this.#metadataMaxMessageBytes) {
        intake.overflowed = true;
        return undefined;
      }
      intake.chunks.push(Buffer.from(chunk));
      intake.bytes += chunk.length;
      return undefined;
    }
    if (intake.phase === "ended") return undefined;
    const earlierReply = this.#latestReply;
    intake.client.observe(chunk);
    if (intake.client.closeFrameSeen()) this.#closeInitiator ??= "client";
    return this.#latestReply === earlierReply ? undefined : this.#latestReply;
  }

  /** Observe one backend chunk about to be forwarded to the TUI. */
  backendChunk(chunk: Buffer): void {
    const intake = this.#intake;
    if (intake.phase !== "following") return;
    intake.backend.observe(chunk);
    if (intake.backend.closeFrameSeen()) this.#closeInitiator ??= "backend";
  }

  /**
   * The backend accepted the upgrade: follow both directions from here, after
   * replaying the client bytes already forwarded ahead of it.
   */
  start(compressionNegotiated: boolean): void {
    const retained = this.#intake;
    if (retained.phase !== "retaining") return;
    const withdrawOrReport = (
      scope: "connection" | "message",
      reason: NativeCodexTuiRelayMetadataUnavailableReason,
    ): void => {
      // Message-scope notices keep the tap alive; connection-scope retires it.
      if (scope === "connection") this.#withdraw(reason);
      else this.#append({ kind: "metadata-unavailable", scope: "message", reason });
    };
    const correlation = new RelayTrafficCorrelation(
      { append: (projection) => this.#append(projection), position: () => this.#sequence },
      this.#sinks.rootItem,
      this.#sinks.acceptedUserSteer,
    );
    // A scanner can still be inside a chunk when its generation stops following,
    // so each decoded message is admitted on its own.
    const client = new WebSocketFrameScanner(true, this.#metadataMaxMessageBytes, (text, isWellFormedText) => {
      if (this.#intake.phase === "following") correlation.observeClientToBackend(text, isWellFormedText);
    }, withdrawOrReport);
    const backend = new WebSocketFrameScanner(false, this.#metadataMaxMessageBytes, (text, isWellFormedText) => {
      if (this.#intake.phase === "following") correlation.observeBackendToClient(text, isWellFormedText);
    }, withdrawOrReport);
    this.#intake = { phase: "following", correlation, client, backend };

    if (compressionNegotiated) this.#withdraw("compressed-stream");
    if (retained.overflowed) this.#withdraw("message-oversize");
    for (const chunk of retained.chunks) {
      if (!this.#following()) return;
      client.observe(chunk);
    }
  }

  /* ----------------------------------------------------------- socket facts */

  /** `side` finished sending: its readable half reached orderly EOF. */
  sideEnded(side: RelaySide): void {
    this.#ended.add(side);
    this.#closeInitiator ??= side;
  }

  /** A chunk bound for `side` was dropped, or its write failed. */
  chunkLost(side: RelaySide): void {
    this.#lostToward.add(side);
  }

  /** The backend-bound write of the chunk that completed `replyThrough` succeeded. */
  replyForwarded(replyThrough: number): void {
    // #911: writes complete in order, so this acknowledges every reply scanned
    // through here, but only while no earlier fragment can be missing.
    if (this.#closed || this.#lostToward.has("backend")) return;
    this.#append({ kind: "input-responses-forwarded", replyThrough });
  }

  /* -------------------------------------------------------------- lifecycle */

  /** Remove observation only. Nothing is reported, and nothing ever is again. */
  detach(): void {
    if (!this.#attached) return;
    this.#attached = false;
    this.#stopFollowing();
  }

  /**
   * Everything the close attestation needs except both sockets' own orderly
   * close: the TUI's close signal first, and a complete, quiescent projection at
   * a frame boundary in both directions.
   */
  attestableSoFar(): boolean {
    const intake = this.#intake;
    return intake.phase === "following" && !this.#metadataLoss && this.#closeInitiator === "client"
      && intake.correlation.quiescent() && intake.client.atFrameBoundary() && intake.backend.atFrameBoundary();
  }

  /** The generation ended. Reported once, before its correlation state is dropped. */
  close(reason: NativeCodexTuiRelayGenerationCloseReason, transport: RelayTransportEnd): void {
    if (this.#closed) return;
    this.#closed = true;
    // A forwarded chunk still undrained at teardown may never arrive.
    const forwardingIncomplete = !transport.writesSettled || this.#lostToward.size > 0;
    const clientMetadataComplete = (reason === "client-closed" || reason === "backend-closed")
      && !forwardingIncomplete && transport.orderly
      && this.#ended.has("client") && this.#ended.has("backend")
      && this.attestableSoFar();
    this.#append({
      kind: "generation-closed",
      reason,
      ...(clientMetadataComplete ? { clientMetadataComplete } : {}),
      ...(forwardingIncomplete ? { forwardingIncomplete } : {}),
    });
    this.#intake = INTAKE_ENDED;
  }

  /* ----------------------------------------- owner queries, generation-fenced */

  peerModel(connectionId: string, threadId: string): string | undefined {
    return this.#provenCorrelation(connectionId)?.correlation.peerModel(threadId);
  }

  peerTurnStartClear(connectionId: string, threadId: string): boolean {
    const proven = this.#provenCorrelation(connectionId);
    return proven !== undefined && proven.client.atFrameBoundary() && proven.correlation.peerTurnStartClear(threadId);
  }

  /* -------------------------------------------------------------- internals */

  /** This generation's live correlation, only while nothing it should have read was lost. */
  #provenCorrelation(connectionId: string): Extract<Intake, { phase: "following" }> | undefined {
    const intake = this.#intake;
    return this.#connectionId === connectionId && intake.phase === "following" && !this.#metadataLoss
      ? intake
      : undefined;
  }

  #following(): boolean {
    return this.#intake.phase === "following";
  }

  /**
   * Retire metadata for the whole generation: an undecodable stream or a frame
   * the scanner could not follow means later messages can no longer be
   * correlated. Only the closed reason crosses the boundary, and forwarding is
   * never affected.
   */
  #withdraw(reason: NativeCodexTuiRelayMetadataUnavailableReason): void {
    if (this.#withdrawn || !this.#attached) return;
    this.#withdrawn = true;
    this.#stopFollowing();
    this.#append({ kind: "metadata-unavailable", scope: "connection", reason });
  }

  #stopFollowing(): void {
    const intake = this.#intake;
    this.#intake = INTAKE_ENDED;
    if (intake.phase !== "following") return;
    intake.client.disable();
    intake.backend.disable();
  }

  #append(projection: NativeCodexTuiRelayProjection): void {
    if (!this.#attached) return;
    if (projection.kind === "metadata-unavailable") this.#metadataLoss = true;
    this.#sequence += 1;
    if (projection.kind === "input-response") this.#latestReply = this.#sequence;
    // Frozen: a consumer cannot mutate a delivered projection.
    this.#sinks.metadata(Object.freeze({
      ...projection,
      connectionId: this.#connectionId,
      sequence: this.#sequence,
    }));
  }
}
