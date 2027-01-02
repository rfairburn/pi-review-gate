/**
 * #796: the closed metadata vocabulary of the private Codex TUI relay.
 *
 * Types only. A {@link NativeCodexTuiRelayProjection} is what a traffic reader
 * may say; the generation observation (`native-codex-tui-relay-observation.ts`)
 * is the only place that turns one into a delivered
 * {@link NativeCodexTuiRelayMetadataEvent} by assigning its generation id and
 * sequence. The relay re-exports these public names.
 */

/** Closed reasons the tap stops projecting metadata. */
export type NativeCodexTuiRelayMetadataUnavailableReason =
  | "compressed-stream"
  | "frame-protocol-invalid"
  | "message-oversize"
  | "json-unreadable"
  | "correlation-overflow";

/** Closed reasons one connection generation ended. */
export type NativeCodexTuiRelayGenerationCloseReason =
  | "client-closed"
  | "backend-closed"
  | "backend-handshake-rejected"
  | "handshake-timeout"
  | "preflight-overflow"
  | "relay-stopped";

export type NativeCodexTuiRelayToolCategory =
  | "command"
  | "file-change"
  | "mcp-tool"
  | "dynamic-tool"
  | "web-search";

export type NativeCodexTuiRelayThreadOrigin = "thread-start" | "thread-resume" | "thread-fork";

/** The closed operator-input request surface (see the allowlist constant). */
export type NativeCodexTuiRelayInputRequestMethod =
  | "item/commandExecution/requestApproval"
  | "item/fileChange/requestApproval"
  | "item/permissions/requestApproval"
  | "item/tool/requestUserInput"
  | "mcpServer/elicitation/request";

/**
 * `native-helper` marks a request id with a known native helper prefix. It is a
 * fact about the id, not a judgement about the session.
 */
export type NativeCodexTuiRelayRequestIdKind = "native" | "native-helper";

interface NativeCodexTuiRelayEventBase {
  /** Opaque id of one connection generation; the consumer's fence. */
  readonly connectionId: string;
  /** Strictly increasing within one generation. */
  readonly sequence: number;
}

/** The connection ran a genuine native TUI `initialize`. */
export interface NativeCodexTuiRelayGenuineInitializeEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "genuine-tui-initialize";
  readonly clientName: string;
  /** The `requiredHumanApproval` capability the TUI itself asked for. */
  readonly humanApprovalRequired: boolean;
}

/**
 * #682: the owned backend's own response to THIS connection's genuine TUI
 * `initialize`, correlated by that request's id. `backendVersion` is present
 * only for a successful result whose `userAgent` carried a stable numeric
 * triple; an error response or an unreadable/absent version omits it. It is a
 * self-report of the exact backend this relay fronts, never an attestation
 * that the version is supported: the consumer decides that.
 */
export interface NativeCodexTuiRelayBackendInitializeEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "backend-initialize";
  readonly backendVersion?: string;
  /**
   * Present (only ever `true`) when this answer is the backend's genuine success
   * reply to the genuine initialize, correlated by its id, on well-formed text,
   * and the connection carried NO client frame of any kind (request,
   * notification, reply, or unreadable bytes) before that initialize, nor any
   * later request reusing its id. Independent of whether a version was readable.
   */
  readonly correlated?: true;
}

/**
 * This connection's own successful thread RPC named a thread. A CANDIDATE only:
 * not a root selection and not proof of the row's primary session.
 */
export interface NativeCodexTuiRelayThreadCandidateEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "thread-candidate";
  readonly origin: NativeCodexTuiRelayThreadOrigin;
  readonly requestIdKind: NativeCodexTuiRelayRequestIdKind;
  readonly threadId: string;
  /**
   * For `thread-resume` and `thread-fork` only: the request's OWN original
   * `params.threadId` (the thread the TUI asked to resume, or forked from),
   * paired with this exact successful response. It is never copied from the
   * response and is absent when the request named no bounded id. An id only:
   * no other request parameter is retained or projected.
   */
  readonly requestedThreadId?: string;
  readonly parentThreadId?: string;
  readonly ephemeral?: boolean;
  /**
   * For `thread-resume` only: the closed `thread.status.type` the backend
   * reported in this exact successful resume response (its live-resume state
   * at that moment), or absent when it was missing or unrecognized. A closed
   * enum only; `activeFlags` and every other status field are not projected.
   */
  readonly threadStatus?: NativeCodexTuiRelayThreadStatus;
}

/** Closed provider thread status discriminator (`thread.status.type`). */
export type NativeCodexTuiRelayThreadStatus = "idle" | "active" | "notLoaded" | "systemError";

/** Closed provider turn status (`Turn.status`). */
export type NativeCodexTuiRelayTurnStatus = "completed" | "interrupted" | "failed" | "inProgress";

/**
 * The resume anchor's latest turn: this connection's own successful native
 * `thread/turns/list` whose request asked for `sortDirection: "desc"` from
 * EXACTLY the `turnsBackwardsCursor` the backend returned in this connection's
 * latest successful exact, non-helper `thread/resume` of the same thread. The
 * provider documents that this first page includes the turn the cursor
 * identifies, and the genuine 0.171 TUI's reconnect issues exactly this request
 * right after its `excludeTurns` resume, so the page's FIRST turn is the
 * newest turn the backend knew at that resume. Only that turn's id and closed
 * status are projected (never items, text, or another turn), at most once per
 * resume. The relay compares the cursor by digest only and never parses it.
 * Only the item-free shape counts: a resume whose `thread.turns` is not an
 * empty list, a list request without `itemsView: "notLoaded"`, or a page with
 * any turn carrying an item projects nothing.
 */
export interface NativeCodexTuiRelayResumeAnchorTurnEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "resume-anchor-turn";
  readonly threadId: string;
  readonly turnId: string;
  readonly status: NativeCodexTuiRelayTurnStatus;
}

/**
 * A live `thread/status/changed` notification on this connection: the thread
 * id and the closed `status.type` only, or no status when it was missing or
 * unrecognized (a gap a consumer must not read as idle). `activeFlags` and
 * every other field are not projected; the RPC lane keeps authority over them.
 */
export interface NativeCodexTuiRelayThreadStatusEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "thread-status";
  readonly threadId?: string;
  readonly status?: NativeCodexTuiRelayThreadStatus;
}

/**
 * This connection's own successful `turn/start` correlated the request's
 * ORIGINAL `params.threadId` with the returned turn id. A WORK TARGET only.
 */
export interface NativeCodexTuiRelayTurnWorkTargetEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-work-target";
  readonly requestIdKind: NativeCodexTuiRelayRequestIdKind;
  readonly threadId: string;
  readonly turnId: string;
  /**
   * Request-order evidence (#682): the `sequence` of the last event this
   * generation emitted through the correlated `turn/start` request's own input
   * projection (0 when none). Any event with a greater sequence is from a
   * later frame, whatever order the replies arrive in. The relay always
   * supplies it; a consumer treats its absence as order not proven.
   */
  readonly requestAfterSequence?: number;
}

/**
 * #911: the JSON type of a backend request's id. JSON-RPC treats the number
 * `7` and the string `"7"` as different ids, so `requestId` (the id's text)
 * correlates a request with its reply only together with this type.
 */
export type NativeCodexTuiRelayRequestIdType = "number" | "string";

/** The backend asked the TUI something (approval, question, elicitation). */
export interface NativeCodexTuiRelayInputRequestEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "input-request";
  readonly requestId: string;
  /** #911: always supplied by the relay; a consumer treats absence as its own untyped key. */
  readonly requestIdType?: NativeCodexTuiRelayRequestIdType;
  readonly method: NativeCodexTuiRelayInputRequestMethod;
  readonly threadId?: string;
}

/**
 * The TUI itself replied to that server request. Only the presence of an error
 * is reported; the reply's content is never read.
 */
export interface NativeCodexTuiRelayInputResponseEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "input-response";
  /**
   * #911: the relay projects a reply when it scans it, before its write to the
   * backend completes, and always sets this. The reply reached the backend only
   * once a later `input-responses-forwarded` covers this event's `sequence`.
   */
  readonly forwardingPending?: true;
  readonly requestId: string;
  /** #911: the answered request's id type (see {@link NativeCodexTuiRelayRequestIdType}). */
  readonly requestIdType?: NativeCodexTuiRelayRequestIdType;
  readonly method: NativeCodexTuiRelayInputRequestMethod;
  readonly hasError: boolean;
}

/**
 * #911: every client-to-backend chunk up to and including the one that carried
 * the `input-response` with sequence `replyThrough` was written to the backend
 * successfully (its write callback completed without error), and no earlier
 * backend-bound write of this generation failed. Socket writes complete in
 * order, so it acknowledges every reply scanned at or before that sequence. It
 * is emitted only while the generation is still open; a reply whose write
 * never completed before the close is never acknowledged.
 */
export interface NativeCodexTuiRelayInputResponsesForwardedEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "input-responses-forwarded";
  readonly replyThrough: number;
}

/**
 * #911: closed reasons this generation's operator-input balance can no longer
 * be proved. `request-uncorrelated`: an allowlisted request whose id the relay
 * cannot key or prove fresh (its id history is full); `request-ambiguous`: a
 * backend request reusing an open id, or an operator request reusing any
 * backend request id already seen on this generation; `reply-malformed`: the
 * TUI's reply to an open operator request was not a well-formed JSON-RPC
 * response (no `method`, exactly one of `result`/`error`, an `error` that is
 * an object with an integer `code` and a string `message`, `jsonrpc` absent or
 * `"2.0"`, well-formed text);
 * `reply-unmatched`: a TUI reply naming no request this relay saw open (or an
 * unreadable id), including a second reply to one already answered.
 */
export type NativeCodexTuiRelayInputUncertainReason =
  | "request-uncorrelated"
  | "request-ambiguous"
  | "reply-malformed"
  | "reply-unmatched";

/**
 * #911: payload-free evidence that the TUI may hold, or may have dropped,
 * operator input the relay could not account for exactly. It names no thread
 * or content, never changes forwarding, and means only that a consumer must
 * stop treating this generation's request/response balance as proved. A TUI
 * reply positively matched to a non-operator backend request is never
 * reported.
 *
 * Only a `reply-malformed` for the one open operator request its id matched
 * also names that request's correlation (`requestId`, `requestIdType`, and
 * `method`, exactly as its `input-request` carried them), so a consumer can
 * keep that request's own attribution instead of treating the doubt as
 * unattributable. Every other uncertainty names no request.
 */
export interface NativeCodexTuiRelayInputUncertainEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "input-uncertain";
  readonly reason: NativeCodexTuiRelayInputUncertainReason;
  readonly requestId?: string;
  readonly requestIdType?: NativeCodexTuiRelayRequestIdType;
  readonly method?: NativeCodexTuiRelayInputRequestMethod;
}

/** A typed item started or completed on this connection. */
export interface NativeCodexTuiRelayItemPhaseEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "item-phase";
  readonly phase: "started" | "completed";
  readonly itemKind: string;
  readonly itemId: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly toolCategory?: NativeCodexTuiRelayToolCategory;
}

/**
 * A completed backend `agentMessage` item carrying asynchronous questions
 * (`delivery: "async"` plus a fully readable `questions` array, possibly empty:
 * the native queue ignores an empty list, which still completes that item's
 * question set). It is
 * NOT a server request and has no reply frame: the native TUI registers the
 * questions from the completed item under `itemId` and keys each one by its
 * index. Only the item id, the envelope's thread/turn ids, and the question count
 * are projected — never a title, an option, or any other text.
 */
export interface NativeCodexTuiRelayAsyncQuestionsEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "async-questions";
  readonly itemId: string;
  readonly questionCount: number;
  readonly threadId?: string;
  readonly turnId?: string;
}

/** One answered async question named by a committed native reply envelope. */
export interface NativeCodexTuiRelayAsyncQuestionAnswer {
  /** The asking `agentMessage` item id. */
  readonly itemId: string;
  /**
   * The question's index inside that item. Absent when the reply named the whole
   * item (the older native whole-message reply identity).
   */
  readonly index?: number;
}

/**
 * A committed backend `userMessage` item whose content is exactly the native
 * async-question reply envelope. Only the answered question identities are
 * projected; the question and answer strings are parsed transiently and dropped.
 */
export interface NativeCodexTuiRelayAsyncQuestionReplyEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "async-question-reply";
  readonly answers: readonly NativeCodexTuiRelayAsyncQuestionAnswer[];
  readonly threadId?: string;
  readonly turnId?: string;
}

/**
 * A completed item that could have published async questions (`questions`) or
 * committed a reply to them (`user-input`) could not be read in full. It is an
 * input-knowledge gap for that thread only, never a statement that nothing is
 * pending.
 */
export interface NativeCodexTuiRelayAsyncInputUnreadableEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "async-input-unreadable";
  readonly source: "questions" | "user-input";
  /**
   * For `questions` only: the asking item's bounded id when it was readable, so
   * the gap is scoped to that item. Absent when the id itself was unreadable.
   */
  readonly itemId?: string;
  readonly threadId?: string;
  readonly turnId?: string;
}

/**
 * This connection's own client `turn/start` or `turn/steer` REQUEST carried
 * non-empty model input that is NOT exactly the native async-question reply
 * envelope (an ordinary prompt), or input this tap could not read in full.
 *
 * The native TUI clears its unanswered async question queue when it submits an
 * ordinary model prompt, so this is emitted when the client frame is observed —
 * never on the backend's acknowledgement or error — and it means only that the
 * questions held BEFORE this submission may have been dropped locally. It is
 * not proof that any question was dropped (one still in flight toward the TUI
 * was not), not an answer, not a root selection, and not a reply or control.
 * Only the request's ORIGINAL `params.threadId` and its id kind are projected;
 * the input itself is read transiently and dropped.
 */
export interface NativeCodexTuiRelayOrdinaryInputEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "ordinary-input";
  readonly requestIdKind: NativeCodexTuiRelayRequestIdKind;
  readonly threadId?: string;
  /** Exact expected turn on a readable ordinary steer; never a dismissal receipt. */
  readonly steerTurnId?: string;
}

/**
 * A live `turn/completed` notification whose turn reached a terminal status.
 * The native TUI retires its remaining async questions on exactly this event; it
 * is a queue retirement, never a human answer.
 */
export interface NativeCodexTuiRelayTurnTerminalEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-terminal";
  readonly threadId: string;
  readonly turnId: string;
  readonly status: "completed" | "interrupted" | "failed";
}

/**
 * A live `turn/started` notification named a thread and the turn that started
 * on it. Who started the turn is not claimed: it is thread activity, not a root
 * selection and not this connection's own work.
 */
export interface NativeCodexTuiRelayTurnStartedEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-started";
  readonly threadId: string;
  readonly turnId: string;
}

/**
 * This connection's own client `turn/interrupt` REQUEST (a stop request),
 * projected when the client frame is observed — before the relay forwards it
 * and independent of the backend's acknowledgement or error. Only the request's
 * ORIGINAL bounded `params.threadId`/`params.turnId` and its id kind are
 * projected; either is absent when unreadable, never guessed.
 */
export interface NativeCodexTuiRelayTurnInterruptRequestEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-interrupt-request";
  readonly requestIdKind: NativeCodexTuiRelayRequestIdKind;
  readonly threadId?: string;
  readonly turnId?: string;
}

/**
 * A `turn/started` or `turn/completed` notification could not be read in full
 * (missing or unbounded ids, or a completion status outside the known closed
 * set). A turn-lifecycle knowledge gap for that thread (or, without a readable
 * thread id, any thread), never a statement that nothing changed.
 */
export interface NativeCodexTuiRelayTurnLifecycleUnreadableEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "turn-lifecycle-unreadable";
  readonly method: "turn/started" | "turn/completed";
  readonly threadId?: string;
}

/** Metadata was withdrawn; forwarding is unaffected. */
export interface NativeCodexTuiRelayMetadataUnavailableEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "metadata-unavailable";
  readonly scope: "connection" | "message";
  readonly reason: NativeCodexTuiRelayMetadataUnavailableReason;
}

/** One connection generation ended. */
export interface NativeCodexTuiRelayGenerationClosedEvent extends NativeCodexTuiRelayEventBase {
  readonly kind: "generation-closed";
  readonly reason: NativeCodexTuiRelayGenerationCloseReason;
  /**
   * Present (and only ever `true`) when this relay can attest that it projected
   * the generation's COMPLETE client metadata through to its end: the tap
   * stayed enabled with no metadata loss of any scope, the genuine initialize
   * was observed first, the TUI's close signal came first (its WebSocket Close
   * frame or EOF before any backend Close frame or EOF), BOTH readable sides
   * reached orderly EOF and BOTH sockets' writes drained (no socket error,
   * relay stop, handshake failure, or early teardown), both
   * frame scanners stopped at a frame boundary, and no request in either
   * direction was left unanswered. It names nothing and carries no payload.
   */
  readonly clientMetadataComplete?: true;
  /**
   * Present (only ever `true`) when some scanned bytes may never have reached
   * their peer: they arrived after their destination stopped accepting writes,
   * their write failed, or they were still buffered (undrained) when the
   * generation was torn down. No idle or empty-queue evidence may be carried
   * across this close; stop evidence they carried still counts.
   */
  readonly forwardingIncomplete?: true;
}

/** The complete closed metadata surface. There is no raw-frame callback. */
export type NativeCodexTuiRelayMetadataEvent =
  | NativeCodexTuiRelayGenuineInitializeEvent
  | NativeCodexTuiRelayBackendInitializeEvent
  | NativeCodexTuiRelayThreadCandidateEvent
  | NativeCodexTuiRelayResumeAnchorTurnEvent
  | NativeCodexTuiRelayThreadStatusEvent
  | NativeCodexTuiRelayTurnWorkTargetEvent
  | NativeCodexTuiRelayInputRequestEvent
  | NativeCodexTuiRelayInputResponseEvent
  | NativeCodexTuiRelayInputResponsesForwardedEvent
  | NativeCodexTuiRelayInputUncertainEvent
  | NativeCodexTuiRelayItemPhaseEvent
  | NativeCodexTuiRelayAsyncQuestionsEvent
  | NativeCodexTuiRelayAsyncQuestionReplyEvent
  | NativeCodexTuiRelayAsyncInputUnreadableEvent
  | NativeCodexTuiRelayOrdinaryInputEvent
  | NativeCodexTuiRelayTurnTerminalEvent
  | NativeCodexTuiRelayTurnStartedEvent
  | NativeCodexTuiRelayTurnInterruptRequestEvent
  | NativeCodexTuiRelayTurnLifecycleUnreadableEvent
  | NativeCodexTuiRelayMetadataUnavailableEvent
  | NativeCodexTuiRelayGenerationClosedEvent;

type WithoutGeneration<Event> = Event extends NativeCodexTuiRelayEventBase
  ? Omit<Event, keyof NativeCodexTuiRelayEventBase>
  : never;

/** One event before its generation assigns the id and sequence. */
export type NativeCodexTuiRelayProjection = WithoutGeneration<NativeCodexTuiRelayMetadataEvent>;
