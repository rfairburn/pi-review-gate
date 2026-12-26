/**
 * Viewer side of the authenticated roster metadata channel (issue #478).
 *
 * This module projects an owner's roster into display-ready rows for a remote
 * sidebar over one already-authenticated {@link PeerByteChannel}. It is
 * constructed explicitly by the client process: importing it creates no socket,
 * listener, timer, or store, and nothing is sent until `attach` is called. It
 * never becomes a second roster — the owner's manager is authoritative and this
 * projection is explicitly non-authoritative, so a remote sidebar can render the
 * same facts it renders locally while every action still belongs to the owner.
 *
 * Ordering is fixed: the message handler is installed before the hello is sent,
 * so a prompt acknowledgement cannot be missed; the viewer subscribes only after
 * `hello_ack`; and the owner sends nothing eagerly. The handler is registered
 * first because the transport preserves message boundaries, not because any
 * polling would notice a missed frame.
 *
 * Rows are published atomically and only from a complete, validated
 * `snapshot_begin`/`snapshot_page`/`snapshot_end` sequence: identifiers, page
 * indices, row counts, aggregate size, and duplicate row ids are all checked,
 * and a partial or invalid transfer never becomes current. Unknown and absent
 * owner facts stay unknown — a lost channel, an unavailable source, or a refused
 * request marks the observations not current and never manufactures an empty,
 * idle, or zero-count roster.
 *
 * The projection distinguishes three states: `empty` (no snapshot has ever
 * completed), `current` (the live subscription's last complete snapshot is
 * authoritative now), and `stale` (the rows are last-observed only). A complete
 * snapshot with zero rows is `current` with no rows, which is a real fact and not
 * the same thing as knowing nothing.
 *
 * Explicit resync retires the old subscription, waits for its stop
 * acknowledgement, and starts a fresh subscription identifier that is accepted
 * even when the owner's current revision is unchanged: freshness is recovered by
 * re-subscribing, never by requiring an owner mutation. Retirement is one shared
 * operation: overlapping resyncs and a stop racing a resync join the outstanding
 * retirement instead of replacing its acknowledgement, stop records its intent
 * synchronously so no waiting continuation can start another subscription, frames
 * already admitted for the retiring identifier are discarded as noise rather than
 * failing the channel, and a subscription this side abandoned on its own is still
 * named to the owner before any replacement — if the owner never confirms, the
 * channel is closed instead of reused. The owner run is pinned per subscription, so
 * another run is adoptable only across a fresh subscription boundary. There is no
 * reconnect, retry, backoff, or heartbeat policy here, and no claim that a resolved
 * send means the peer received anything. Every asynchronous send owns its rejection,
 * because the transport only catches synchronous handler throws.
 *
 * The same channel also carries the optional owner Close exchange, only when the
 * owner's acknowledgement retained {@link ROSTER_BRIDGE_CLOSE_CAPABILITY}.
 * {@link RosterBridgeViewer.closeSession} generates its own fresh request id and
 * answers with one fixed result union: an owner-reported fact set, a positively
 * not-sent refusal (no bytes ever handed to the transport), or `unknown`. A
 * resolved send is never an exit, a lost reply is never "never happened", and
 * nothing is queued, replayed, or optimistically removed from the projection: only
 * a later complete snapshot can change the rows.
 *
 * The optional ROWLESS create exchange rides the same channel, and only when the
 * owner acknowledged {@link ROSTER_BRIDGE_CREATE_CAPABILITY}.
 * {@link RosterBridgeViewer.createSession} needs no row, selection, viewer, or
 * native tuple: it names the exact owner run and one canonical workspace, uses one
 * fresh correlation id and one strictly increasing per-channel attempt number, and
 * answers with the same three-way fixed result union. One create is in flight per
 * channel and a second is refused rather than queued, evicted, or retargeted; a
 * lost reply or an elapsed deadline is `unknown` and is never retried, replayed,
 * cancelled, or turned into a local row.
 *
 * The optional Saved catalog exchange rides the same channel, and only when the
 * caller explicitly offered and the owner acknowledged
 * {@link ROSTER_BRIDGE_SAVED_CAPABILITY}. {@link RosterBridgeViewer.saved} names
 * the exact current owner run of this live subscription (an empty roster is
 * fine), uses one fresh correlation id and the channel's shared strictly
 * increasing Saved attempt number, and answers with the same three-way fixed
 * result union. One Saved operation is pending per channel: a newer read
 * supersedes an older read (which settles `unknown`), while a resume or delete is
 * never superseded, and anything else is refused `busy` before submission. A
 * window is accepted only when it matches this side's own pending request (same
 * run; same catalog for search; same catalog and result for window; same offset),
 * states a coherent full total, makes progress, and arrives as an exact
 * begin/page/end sequence with unique ids inside the existing bounds; anything
 * else fails closed. The owner's delete policy is only described here
 * (`saved.policy`), starts unknown, and returns to unknown whenever the
 * subscription or channel ends; it never grants anything.
 *
 * The optional owner NATIVE lane rides the same channel, and only when the owner
 * acknowledged {@link ROSTER_BRIDGE_NATIVE_CAPABILITY}. The owner's advertised
 * target catalog commits with each complete snapshot
 * (`projection.nativeCliTargets`), so a catalog is never held beside another run's
 * rows, and it returns to `null` the moment the subscription or channel ends: a
 * reconnect, resync, run replacement, or loss must earn a fresh one rather than
 * reusing the previous run's choices. Rows the owner types carry its closed
 * `backend` identity; absence stays the legacy Pi row and a backend is never
 * inferred from a label. {@link RosterBridgeViewer.createNativeSession} names one
 * exact advertised backend and target id and answers with the same three-way result
 * union as the Pi create, sharing its one in-flight slot and its one monotonic
 * per-channel attempt number, so the two lanes cannot run beside each other or
 * bypass each other's ordering. A target the owner never advertised is refused
 * before submission, and no outcome ever creates, selects, focuses, or defaults a
 * local row.
 *
 * The optional native AVAILABILITY description ({@link
 * ROSTER_BRIDGE_NATIVE_AVAILABILITY_CAPABILITY}) only says how that catalog was
 * produced: acknowledged beside the native lane, each committed catalog is the
 * owner's fresh launch probe at publication; otherwise it is configuration-only
 * with unknown availability. It adds no frame, field, store, or poll here — a
 * fresher catalog is earned only by the existing explicit {@link
 * RosterBridgeViewer.resync} — and it never relaxes any create admission check.
 *
 * The optional Review-settings lane rides the same authenticated channel, and
 * only when this viewer explicitly offered
 * {@link ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY} and the owner acknowledged
 * it. {@link RosterBridgeViewer.reviewSettings} names one exact current owner
 * run and sends one opaque, bounded UTF-8 JSON envelope (`load` carries none;
 * `save` carries exactly the caller's bytes). Every answer is the same three-way
 * fixed union as the other owner exchanges: an owner result, a positively
 * `not-sent` refusal (no bytes reached the transport), or `unknown` after a
 * write was invoked, a reply was lost, or a deadline elapsed. One request is
 * outstanding per channel and per-binding sequence numbers never replay. A load
 * answer is a complete begin/chunk/end transfer whose exact byte count and
 * SHA-256 must match before any payload is handed to the caller; an incomplete,
 * duplicated, reordered, or mismatched transfer never becomes data. The
 * owner-run-scoped `reviewSettings.policy` is a description only, starts
 * unknown, and returns to unknown with the subscription or channel; it is never
 * authority and the owner checks its live opt-in independently for both
 * operations.
 */

import { createHash, randomUUID } from "node:crypto";
import { logApplicationEvent } from "../application-events";
import type { PeerByteChannel } from "./channel";
import type { PeerKey } from "./identity";
import {
  ownerFailureReason,
  propagationLevel,
  stalenessReason,
  viewerFailureReason,
  type NetworkEventReason,
} from "./network-events";
import type { OwnerCloseRequest, PeerCloseResult } from "./peer-close";
import type { OwnerRecoverRequest, PeerRecoverResult } from "./peer-recover";
import {
  isOwnerCreateWorkspace,
  findRemoteNativeCliTarget,
  type OwnerCreateRequest,
  type OwnerSessionSpawnRequest,
  captureOwnerSessionSpawn,
  readOwnerCreationField,
  type OwnerNativeCreateRequest,
  type PeerCreateResult,
  type RemoteNativeCliTarget,
} from "./peer-create";
import type { WorkspaceClone } from "../workspace-creation";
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
  type PeerSavedResult,
  type PeerSavedSendOptions,
} from "./peer-saved";
import type {
  OwnerCodexRenameRequest,
  OwnerRenameRequest,
  PeerCodexRenameResult,
  PeerRenameOptions,
  PeerRenameResult,
} from "./peer-rename";
import { isOwnerCodexRenameRowStillCurrent, isOwnerRenameTupleStillCurrent } from "./peer-rename";
import type { RemoteSessionMetadata } from "./roster-metadata";
import { parseHostObservation, type HostObservation } from "../host-observation";
import { isNativeCliBackend, isNativeCliTargetId } from "../session-backend";
import {
  REVIEW_SETTINGS_EMPTY_SHA256,
  ReviewSettingsPayloadAssembler,
  encodeReviewSettingsEnvelope,
  isReviewSettingsJsonPayload,
  reviewSettingsPayloadLimit,
  type OwnerReviewSettingsPolicyState,
  type PeerReviewSettingsLoadOutcome,
  type PeerReviewSettingsLoadRequest,
  type PeerReviewSettingsResult,
  type PeerReviewSettingsSaveOutcome,
  type PeerReviewSettingsSaveRequest,
  type PeerReviewSettingsSendOptions,
} from "./peer-review-settings";
import {
  ROSTER_BRIDGE_CLOSE_CAPABILITY,
  ROSTER_BRIDGE_RECOVER_CAPABILITY,
  ROSTER_BRIDGE_CREATE_CAPABILITY,
  ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY,
  ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY,
  ROSTER_BRIDGE_CREATE_WORKSPACE_LANES,
  ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY,
  ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY,
  SESSION_SPAWN_FRAGMENT_BYTES,
  type RosterBridgeSessionSpawnResultFrame,
  ROSTER_BRIDGE_NATIVE_AVAILABILITY_CAPABILITY,
  ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY,
  ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY,
  ROSTER_BRIDGE_CALLBACK_PAUSE_MINOR,
  ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY,
  ROSTER_BRIDGE_HOST_OBSERVATION_MINOR,
  ROSTER_BRIDGE_NATIVE_CAPABILITY,
  ROSTER_BRIDGE_NATIVE_NAME_CAPABILITY,
  ROSTER_BRIDGE_RENAME_CAPABILITY,
  ROSTER_BRIDGE_MAJOR,
  ROSTER_BRIDGE_LEGACY_HELLO_CAPABILITIES,
  ROSTER_BRIDGE_MINOR,
  ROSTER_BRIDGE_RECOVER_MINOR,
  ROSTER_BRIDGE_REQUIRED_CAPABILITY,
  ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY,
  ROSTER_BRIDGE_SAVED_CAPABILITY,
  ROSTER_BRIDGE_SERVICE,
  decodeRosterBridgeFrame,
  decodeRosterBridgeSavedEntryText,
  encodeRosterBridgeFrame,
  isRosterBridgeIdentifier,
  resolveRosterBridgeBounds,
  reviewRosterBridgeHelloAck,
  type RosterBridgeBounds,
  type RosterBridgeCloseResultFrame,
  type RosterBridgeCreateResultFrame,
  type RosterBridgeNativeCreateResultFrame,
  type RosterBridgeNativeRenameRequestFrame,
  type RosterBridgeNativeRenameResultFrame,
  type RosterBridgeRenameRequestFrame,
  type RosterBridgeRenameResultFrame,
  type RosterBridgeErrorCode,
  type RosterBridgeFrame,
  type RosterBridgeSavedDeleteResultFrame,
  type RosterBridgeSavedPolicyFrame,
  type RosterBridgeSavedRequestFrame,
  type RosterBridgeSavedResumeResultFrame,
  type RosterBridgeSavedWindowBeginFrame,
  type RosterBridgeSavedWindowEndFrame,
  type RosterBridgeSavedWindowFragmentFrame,
  type RosterBridgeSavedWindowPageFrame,
  type RosterBridgeSavedWindowResultFrame,
  type RosterBridgeReviewSettingsFrame,
} from "./roster-bridge-protocol";

/** Whether the projected rows are authoritative now, known to be absent, or merely last seen. */
export type RosterBridgeProjectionState = "empty" | "current" | "stale";

/** Why the projection is not current. Local diagnostic only; never carries owner content. */
export type RosterBridgeStalenessReason =
  | "subscribing"
  | "handshake-refused"
  | "handshake-timeout"
  | "source-unavailable"
  | "authorization-refused"
  | "run-changed"
  | "transfer-failed"
  | "revision-regression"
  | "protocol-violation"
  | "channel-closed"
  | "stopped"
  | "owner-error";

export interface RosterBridgeProjection {
  readonly state: RosterBridgeProjectionState;
  /**
   * Rows of the last complete snapshot. In `stale` these are last-observed rows
   * and must not be presented as current; in `empty` no snapshot has ever
   * completed, which is distinct from a complete snapshot that had zero rows.
   */
  readonly rows: readonly RemoteSessionMetadata[];
  /** Owner run identity of the published snapshot, or null when none was published. */
  readonly hostRunId: string | null;
  /** Revision of the published snapshot, or null when none was published. */
  readonly revision: number | null;
  /** Subscription that produced the published snapshot. */
  readonly subscriptionId: string | null;
  /**
   * The owner's advertised native launch targets, exactly as the LAST COMPLETE
   * snapshot committed them, or `null` when no complete snapshot ever carried a
   * catalog (including a channel that never negotiated the native lane).
   *
   * These are descriptive only: they name what the owner offered, they grant
   * nothing, and they belong to the same run and revision as the rows beside them.
   * When the projection is not `current` they are last-observed facts and must not
   * be offered as choices; a stale, empty, or replaced observation, a new owner run,
   * or a lost channel returns them to `null`. A requester selects one of these
   * exact descriptors or asks for nothing — its own configured native targets are
   * never addressed here, and nothing is ever defaulted.
   */
  readonly nativeCliTargets: readonly RemoteNativeCliTarget[] | null;
  /** Owner-reported observation from the same complete snapshot, if negotiated. */
  readonly hostObservation?: HostObservation | null;
  readonly reason: RosterBridgeStalenessReason | null;
}

/** Fixed local failure codes. Never a frame, row, path, or exception detail. */
export type RosterBridgeViewerErrorCode =
  | "stopped"
  | "refused"
  | "timeout"
  | "send-failed"
  | "transfer-failed"
  | "protocol-violation"
  | "channel-closed"
  | "already-subscribed"
  | "not-ready";

const VIEWER_ERROR_MESSAGES: Record<RosterBridgeViewerErrorCode, string> = {
  stopped: "roster metadata viewer was stopped",
  refused: "roster metadata owner refused the request",
  timeout: "roster metadata transfer did not complete in time",
  "send-failed": "roster metadata send failed",
  "transfer-failed": "roster metadata transfer failed",
  "protocol-violation": "roster metadata protocol violation",
  "channel-closed": "roster metadata channel closed",
  "already-subscribed": "roster metadata viewer already has a subscription",
  "not-ready": "roster metadata viewer handshake is not ready",
};

export class RosterBridgeViewerError extends Error {
  readonly code: RosterBridgeViewerErrorCode;

  constructor(code: RosterBridgeViewerErrorCode) {
    super(VIEWER_ERROR_MESSAGES[code]);
    this.name = "RosterBridgeViewerError";
    this.code = code;
  }
}

export function isRosterBridgeViewerError(value: unknown): value is RosterBridgeViewerError {
  return value instanceof RosterBridgeViewerError;
}

/** Fixed diagnostic codes. Never a row, label, key, frame, or exception. */
export type RosterBridgeViewerDiagnosticCode =
  | "hello_accepted"
  | "hello_refused"
  | "subscribed"
  | "unsubscribed"
  | "snapshot_published"
  | "snapshot_rejected"
  | "owner_error"
  | "protocol_violation"
  | "send_failed"
  | "channel_closed"
  | "viewer_stopped";

export interface RosterBridgeViewerDiagnostic {
  readonly code: RosterBridgeViewerDiagnosticCode;
  readonly role: "viewer";
  readonly rowCount?: number;
}

export type RosterBridgeViewerDiagnosticSink = (event: RosterBridgeViewerDiagnostic) => void;

export interface RosterBridgeViewerOptions {
  /** An authenticated channel to a peer running the roster metadata owner. */
  readonly channel: PeerByteChannel;
  readonly bounds?: Partial<RosterBridgeBounds>;
  /** Optional capability identifiers to offer; unknown ones grant nothing. */
  readonly capabilities?: readonly string[];
  readonly onProjection?: (projection: RosterBridgeProjection) => void;
  readonly onDiagnostic?: RosterBridgeViewerDiagnosticSink;
  /**
   * Notified when the owner's described Saved delete policy changes, including
   * back to `undefined` (unknown) when the subscription or channel ends. A plain
   * callback on the existing consumer, never an observer registry, and never
   * authority: the owner re-checks its live policy on every delete.
   */
  readonly onSavedPolicy?: (policy: OwnerSavedPolicy | undefined) => void;
  /**
   * Notified when the owner's described Review-settings opt-in changes,
   * including back to `undefined` (unknown) when the subscription or channel
   * ends. A plain callback on the existing consumer, never an observer registry,
   * and never authority: the owner re-reads its live opt-in for every request.
   */
  readonly onReviewSettingsPolicy?: (policy: OwnerReviewSettingsPolicyState | undefined) => void;
}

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

export interface RosterBridgeViewer {
  /** Exact verified identity of the owner this projection came from. */
  readonly peerKey: PeerKey;
  /** Current projection. Never a live view of owner state. */
  readonly projection: RosterBridgeProjection;
  readonly subscriptionId: string | null;
  /**
   * Optional capabilities this owner acknowledged for this channel. Read-only:
   * an acknowledgement states what the owner can honour, and never grants this
   * side any authority of its own.
   */
  readonly capabilities: readonly string[];
  /** True only when this owner acknowledged the optional Close capability. */
  readonly supportsClose: boolean;
  /** True only when this owner acknowledged saved-row recovery (#922). Optional for older fakes. */
  readonly supportsRecover?: boolean;
  /** True only when this owner acknowledged the optional create capability. */
  readonly supportsCreate: boolean;
  /**
   * True only when this owner acknowledged the optional NATIVE lane: it really
   * holds a native create provider AND an explicit target catalog. Descriptive
   * only — it grants nothing, and a specific target is only ever one this owner
   * published in a complete snapshot this side still holds as current.
   */
  readonly supportsNative: boolean;
  /** True only when this owner acknowledged the independent host-observation lane. */
  readonly supportsHostObservation?: boolean;
  /**
   * True only when this owner acknowledged native AVAILABILITY beside the native
   * lane: its catalog comes from a fresh read-only launch probe per snapshot.
   * False means a configuration-only catalog whose availability is unknown.
   * Descriptive only — never a grant, never per-target state. Optional so older or
   * fake viewers stay representable; absence means unknown.
   */
  readonly supportsNativeAvailability?: boolean;
  /**
   * #822: the owner acknowledged the per-row callback-delivery state. Optional so
   * older or fake viewers stay representable; absence means not negotiated.
   */
  readonly supportsCallbackHealth?: boolean;
  /** #1060: the owner acknowledged `paused` as a state of that field. Optional for the same reason. */
  readonly supportsCallbackPause?: boolean;
  /**
   * True while ANY owner request this viewer submitted (a create of either lane or
   * a prompted spawn, a close, a rename of either lane, or a Saved operation) is
   * still outstanding. A caller that would retire this subscription (an explicit
   * resync) must not do so while it is true: the owner answers several of those
   * requests only on the subscription they were made under. Descriptive only;
   * optional so older or fake viewers stay representable.
   */
  readonly ownerRequestInFlight?: boolean;
  readonly supportsRename: boolean;
  renameSession(request: OwnerRenameRequest, options?: PeerRenameOptions): Promise<PeerRenameResult>;
  /**
   * True only when this owner acknowledged the separate exact Codex rename lane.
   * Descriptive only; a rename also needs a current matching selection.
   */
  readonly supportsNativeName: boolean;
  /** Ask the owner to rename the exact selected Codex thread; no fallback. */
  renameCodexSession(
    request: OwnerCodexRenameRequest,
    options?: PeerRenameOptions,
  ): Promise<PeerCodexRenameResult>;
  /** Resolves on `hello_ack`; rejects on refusal, protocol failure, or channel loss. */
  readonly hello: Promise<void>;
  /** Subscribes and resolves with that subscription's first complete snapshot. */
  subscribe(): Promise<RosterBridgeProjection>;
  /**
   * Stops the current subscription, waits for its acknowledgement, and starts a
   * fresh subscription identifier. Works even when the owner's current revision
   * equals the last published one.
   */
  resync(): Promise<RosterBridgeProjection>;
  /**
   * Ask this owner to close exactly one of its rows through the shared owner
   * provider. Never throws and never surfaces a raw error: the fixed result says
   * what is actually known, and only a later complete snapshot can change the
   * projected rows.
   *
   * `options.stillCurrent` is this caller's own last-instant fence over the
   * destination, pin, and epoch its request was authorized against. It is
   * evaluated synchronously immediately before the bytes are handed to the
   * transport, so a queued request whose destination changed in the meantime is
   * never submitted.
   */
  closeSession(
    request: OwnerCloseRequest,
    options?: { readonly stillCurrent?: () => boolean },
  ): Promise<PeerCloseResult>;
  /**
   * Ask this owner to reopen one row's own saved conversation in its own slot
   * (#922). Same guarantees and same last-instant fence as {@link closeSession}.
   */
  recoverSession?(
    request: OwnerRecoverRequest,
    options?: { readonly stillCurrent?: () => boolean },
  ): Promise<PeerRecoverResult>;
  /**
   * Ask this owner to create one blank child in exactly one of its runs through
   * the shared owner provider. Never throws and never surfaces a raw error: the
   * fixed result says what is actually known, and no local row, selection, or
   * focus is ever created by it.
   *
   * `options.stillCurrent` is this caller's own last-instant fence over the
   * written form destination, run, and workspace its request was built from. It
   * is evaluated synchronously immediately before the bytes are handed to the
   * transport, so a queued request whose form was replaced in the meantime is
   * never submitted.
   */
  createSession(
    request: OwnerCreateRequest,
    options?: { readonly stillCurrent?: () => boolean },
  ): Promise<PeerCreateResult>;
  readonly supportsSessionSpawn?: boolean;
  /**
   * True only when this owner acknowledged destination workspace creation
   * (`roster-create-workspace-v1`) beside at least one acknowledged creation lane.
   * It applies to every acknowledged creation lane; descriptive only, never a
   * grant. Optional so older or fake viewers stay representable; absence means
   * unsupported, and a creation request is then never sent.
   */
  readonly supportsCreateWorkspace?: boolean;
  /**
   * True only when this owner acknowledged the Git clone destination
   * (`roster-clone-workspace-v1`) beside workspace creation and a creation lane.
   * Descriptive only; absence means unsupported and a clone request is never sent.
   */
  readonly supportsCloneWorkspace?: boolean;
  spawnSession?(
    request: OwnerSessionSpawnRequest,
    options?: { readonly stillCurrent?: () => boolean },
  ): Promise<PeerCreateResult>;
  /**
   * Ask this owner to create one NATIVE child in exactly one of its runs, naming
   * one exact target from the catalog this owner advertised.
   *
   * The same three-way fixed result union, the same honesty rules, and — by design
   * — the SAME one-in-flight slot and the SAME monotonic per-channel attempt number
   * as {@link RosterBridgeViewer.createSession}: a native create cannot be submitted
   * beside a Pi create on this channel, and neither lane can reuse an attempt
   * number or bypass the other's ordering. A target this owner never advertised in
   * a current complete snapshot is refused before submission; nothing falls back to
   * a default target, the other backend, or a Pi create, and no local row,
   * selection, or focus is produced by any outcome.
   */
  createNativeSession(
    request: OwnerNativeCreateRequest,
    options?: { readonly stillCurrent?: () => boolean },
  ): Promise<PeerCreateResult>;
  /**
   * The optional Saved catalog surface. Optional on this interface so older or
   * test viewers without it remain representable; a real viewer always supplies
   * it, and `saved.supported` says whether this owner acknowledged it.
   */
  readonly saved?: RosterBridgeSavedViewer;
  /**
   * The optional owner Review-settings surface. Optional on this interface so
   * older or test viewers without it remain representable; a real viewer always
   * supplies it, and `reviewSettings.supported` says whether this owner
   * acknowledged it.
   */
  readonly reviewSettings?: RosterBridgeReviewSettingsViewer;
  /** Idempotent: unsubscribes, discards any partial transfer, and detaches. */
  stop(): Promise<void>;
  onProjection(listener: (projection: RosterBridgeProjection) => void): () => void;
}

/** Queued viewer control sends. Control traffic is hello, subscribe, unsubscribe, close, create, and errors. */
const MAX_QUEUED_VIEWER_SENDS = 4;

/**
 * Optional capabilities this viewer knows and offers. Offering one grants
 * nothing: it only makes the owner's acknowledgement possible, and the owner
 * narrows it further to what it can really honour. Create is deliberately NOT in
 * this default set: a caller opts in explicitly, so nothing on the existing lane
 * changes for a viewer that never asks.
 */
const DEFAULT_OFFERED_CAPABILITIES: readonly string[] = Object.freeze([
  ROSTER_BRIDGE_CLOSE_CAPABILITY,
]);

/** One outstanding close: its own deadline, and the one settlement it may have. */
interface PendingClose {
  readonly requestId: string;
  readonly rowId: string;
  readonly settle: (result: PeerCloseResult) => void;
  timer: NodeJS.Timeout | null;
}

/** One outstanding recovery (#922), kept exactly like a close. */
interface PendingRecover {
  readonly rowId: string;
  readonly settle: (result: PeerRecoverResult) => void;
  timer: NodeJS.Timeout | null;
}

/**
 * The ONE outstanding create on this channel, whichever lane asked for it. Its
 * attempt number is retained so a result that names another owner run can never be
 * reported as this request's, and its lane is retained so a Pi result can never
 * settle a native request or the reverse.
 */
interface PendingCreate {
  readonly requestId: string;
  readonly hostRunId: string;
  readonly sequence: number;
  readonly resultType: "create_result" | "create_native_result" | "spawn_result";
  /** This request asked the owner to clone; only it may be answered `clone-failed`. */
  readonly clone: boolean;
  readonly settle: (result: PeerCreateResult) => void;
  timer: NodeJS.Timeout | null;
}

/** A creation choice this side has already read once into owned immutable data. */
type ReadCreation = true | WorkspaceClone | undefined;

interface PendingRename {
  readonly frame: RosterBridgeRenameRequestFrame;
  readonly deadlineAt: number;
  readonly settle: (result: PeerRenameResult) => void;
  timer: NodeJS.Timeout | null;
}

interface PendingNativeRename {
  readonly frame: RosterBridgeNativeRenameRequestFrame;
  readonly deadlineAt: number;
  readonly settle: (result: PeerCodexRenameResult) => void;
  timer: NodeJS.Timeout | null;
}

type SavedRequestKind = "list" | "search" | "window" | "resume" | "delete";

type PeerSavedAnyResult =
  | PeerSavedResult<OwnerSavedWindowFacts>
  | PeerSavedResult<OwnerSavedResumeFacts>
  | PeerSavedResult<OwnerSavedDeleteFacts>;

/** A window being staged for the one pending read; never published partially. */
interface SavedPartialWindow {
  readonly hostRunId: string;
  readonly catalogId: string;
  readonly resultId: string;
  readonly total: number;
  readonly issueCount: number;
  readonly offset: number;
  readonly rows: number;
  readonly pageCount: number;
  entries: OwnerSavedEntry[];
  ids: Set<string>;
  pageIndex: number;
  bytes: number;
  /** One oversized entry being reassembled from consecutive fragments, if any. */
  fragment: { readonly parts: number; next: number; texts: string[]; bytes: number } | null;
}

/**
 * The ONE outstanding Saved operation on this channel. `deadlineAt` is checked
 * directly at the write boundary and on every arriving frame, so a delayed timer
 * dispatch can never let an expired request be submitted or settled late.
 */
interface PendingSaved {
  readonly requestId: string;
  readonly kind: SavedRequestKind;
  readonly hostRunId: string;
  readonly catalogId: string | null;
  readonly resultId: string | null;
  readonly offset: number;
  readonly count: number;
  readonly settle: (result: PeerSavedAnyResult) => void;
  timer: NodeJS.Timeout | null;
  deadlineAt: number;
  window: SavedPartialWindow | null;
}

type ReviewSettingsRequestKind = "load" | "save";

type PeerReviewSettingsAnyResult =
  | PeerReviewSettingsResult<PeerReviewSettingsLoadOutcome>
  | PeerReviewSettingsResult<PeerReviewSettingsSaveOutcome>;

/**
 * The ONE outstanding Review-settings request on this channel. Its request id,
 * operation, and exact run are retained so a reply from another request, lane,
 * or run can never settle it, and its deadline is checked at the write boundary
 * and on every arriving frame.
 */
interface PendingReviewSettings {
  readonly requestId: string;
  readonly kind: ReviewSettingsRequestKind;
  readonly hostRunId: string;
  readonly settle: (result: PeerReviewSettingsAnyResult) => void;
  timer: NodeJS.Timeout | null;
  deadlineAt: number;
  /** True once any frame of this request has reached the transport boundary. */
  submitted: boolean;
  /** True once the save end frame has reached the transport boundary. */
  saveEndSubmitted: boolean;
  /** The owner's one inbound load payload transfer, once its begin arrived. */
  assembly: ReviewSettingsPayloadAssembler | null;
}

function isSavedReadKind(kind: SavedRequestKind): boolean {
  return kind === "list" || kind === "search" || kind === "window";
}

/** Why a write was refused before it was handed to the transport. */
type ViewerSendRefusal = "not-ready" | "target-unavailable";

type ViewerSendOutcome =
  | { readonly ok: true }
  /** No bytes were handed to the transport: nothing was submitted. */
  | { readonly ok: false; readonly sent: false; readonly reason: ViewerSendRefusal }
  /** The transport write was invoked, so acceptance can no longer be excluded. */
  | { readonly ok: false; readonly sent: true };

/**
 * One last-instant decision, evaluated synchronously inside the write that is
 * about to call `channel.send`. Refusing here is positive proof of a
 * pre-submission lifetime end: the transport was never invoked.
 */
type ViewerSendGate = () => { readonly allow: true } | { readonly allow: false; readonly reason: ViewerSendRefusal };

type ViewerState = "awaiting_ack" | "ready" | "subscribed" | "failed" | "detached";

interface PartialTransfer {
  readonly transferId: string;
  readonly startedAt: number;
  readonly hostRunId: string;
  readonly revision: number;
  readonly totalRows: number;
  readonly pageCount: number;
  rows: RemoteSessionMetadata[];
  ids: Set<string>;
  pageIndex: number;
  bytes: number;
  /** Sequential observation fragments belonging to this exact transfer. */
  observationParts: Buffer[];
  observationComplete: boolean;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // A rejection nobody is waiting on yet must never surface as an unhandled
  // rejection: the caller learns the outcome through the projection regardless.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function wireCodeToReason(code: RosterBridgeErrorCode): RosterBridgeStalenessReason {
  switch (code) {
    case "unavailable":
      return "source-unavailable";
    case "not_authorized":
      return "authorization-refused";
    case "run_changed":
      return "run-changed";
    case "protocol_violation":
    case "bad_frame":
      return "protocol-violation";
    default:
      return "transfer-failed";
  }
}

function wireCodeToViewerError(code: RosterBridgeErrorCode): RosterBridgeViewerErrorCode {
  switch (code) {
    case "unavailable":
    case "not_authorized":
      return "refused";
    case "protocol_violation":
    case "bad_frame":
      return "protocol-violation";
    default:
      return "transfer-failed";
  }
}

/**
 * Strict local validation of one close request before anything is encoded. Both
 * owner identifiers must be carryable opaque identifiers and the confirmation
 * must be a real boolean: nothing else is ever submitted.
 */
function isCloseRequest(value: unknown, bounds: RosterBridgeBounds): value is OwnerCloseRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!isRosterBridgeIdentifier(record.hostRunId, bounds)) return false;
  if (!isRosterBridgeIdentifier(record.rowId, bounds)) return false;
  return typeof record.confirmed === "boolean";
}

/**
 * Strict local validation of one create request before anything is encoded. The
 * owner run must be a carryable opaque identifier and the workspace must be the
 * canonical single-line text the New form can hold; nothing is trimmed, resolved,
 * rewritten, or truncated, and no path syntax is interpreted.
 */
function isCreateRequest(value: unknown, bounds: RosterBridgeBounds): value is OwnerCreateRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!isRosterBridgeIdentifier(record.hostRunId, bounds)) return false;
  return isOwnerCreateWorkspace(record.workspace);
}

/**
 * One locally acceptable native create request: the same run and workspace rules
 * as a Pi create, plus one exact native backend and target id. This is only a
 * shape check — the owner's advertised catalog decides whether the target exists,
 * and nothing here defaults, aliases, or falls back.
 */
function isNativeCreateRequest(value: unknown, bounds: RosterBridgeBounds): value is OwnerNativeCreateRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!isRosterBridgeIdentifier(record.hostRunId, bounds)) return false;
  if (!isOwnerCreateWorkspace(record.workspace)) return false;
  if (!isNativeCliBackend(record.backend)) return false;
  return isNativeCliTargetId(record.targetId);
}

class ViewerBinding implements RosterBridgeViewer {
  readonly peerKey: PeerKey;

  readonly #channel: PeerByteChannel;
  readonly #bounds: RosterBridgeBounds;
  readonly #offeredCapabilities: readonly string[];
  /** The flags of exactly the capabilities offered here because the hello has no room to name them. */
  readonly #offeredMinor: number;
  readonly #listeners = new Set<(projection: RosterBridgeProjection) => void>();
  readonly #diagnostic: (code: RosterBridgeViewerDiagnosticCode, rowCount?: number) => void;
  readonly #helloDeferred = deferred<void>();
  #projection: RosterBridgeProjection;
  #detach: (() => void) | null = null;
  #state: ViewerState = "awaiting_ack";
  #subscriptionId: string | null = null;
  #subscribedAt = 0;
  #transfer: PartialTransfer | null = null;
  #firstSnapshot: Deferred<RosterBridgeProjection> | null = null;
  /**
   * Subscription whose `unsubscribe` is outstanding. Its identifier is remembered
   * until the owner confirms, so frames the owner had already admitted are
   * discarded as retirement noise rather than mistaken for a protocol violation,
   * and so a locally forced retirement can be confirmed before any replacement.
   */
  #retiringId: string | null = null;
  /** Shared barrier for the outstanding retirement; concurrent callers join it. */
  #retirement: Promise<void> | null = null;
  #retirementAck: Deferred<void> | null = null;
  #retirementTimer: NodeJS.Timeout | null = null;
  /**
   * Every unconfirmed retirement fails closed. An owner that never acknowledges may
   * still hold that subscription, so the channel is closed instead of being reused
   * for a second subscription it would refuse, whether the retirement began as an
   * explicit stop, a resync, or a transfer this side gave up on.
   */
  #retirementFailClosed = false;
  /** Terminal stop intent, recorded synchronously so no continuation can resubscribe. */
  #stopRequested = false;
  /**
   * Owner run pinned for the live subscription. Another run is adoptable only on a
   * fresh subscription, never as a mid-subscription surprise.
   */
  #subscriptionRun: string | null = null;
  /** Optional capabilities the owner acknowledged for this channel. Read-only. */
  #capabilities: readonly string[] = Object.freeze([]);
  /** Outstanding closes by this side's own request id, and the per-row fence. */
  readonly #pendingCloses = new Map<string, PendingClose>();
  readonly #pendingCloseRows = new Map<string, string>();
  readonly #pendingRecoveries = new Map<string, PendingRecover>();
  /** The one outstanding create on this channel, if any. */
  #pendingCreate: PendingCreate | null = null;
  /**
   * This channel's monotonic anti-replay high-water. It advances once per attempt
   * and is never rewound or reused, so no request number is ever sent twice on one
   * channel even after a failed or timed-out attempt. A new channel starts at 0.
   */
  #createSequence = 0;
  #pendingRename: PendingRename | null = null;
  #renameSequence = 0;
  /**
   * The Codex rename lane's own one outstanding request and its own
   * monotonic anti-replay high-water. They are deliberately separate from the Pi
   * rename's so a Codex rename never queues behind a Pi rename and
   * neither lane can consume, replay, or invalidate the other's attempt number.
   */
  #pendingNativeRename: PendingNativeRename | null = null;
  #nativeRenameSequence = 0;
  /** The ONE outstanding Saved operation on this channel, if any. */
  #pendingSaved: PendingSaved | null = null;
  /**
   * This channel's shared Saved anti-replay high-water: advanced once per attempt
   * and never rewound or reused. A new channel starts at 0.
   */
  #savedSequence = 0;
  /** Described owner delete policy for the current run; `undefined` is unknown. */
  #savedPolicy: OwnerSavedPolicy | undefined = undefined;
  readonly #onSavedPolicy: ((policy: OwnerSavedPolicy | undefined) => void) | undefined;
  readonly saved: RosterBridgeSavedViewer;
  /** The ONE outstanding Review-settings request, if any. Never a queue. */
  #pendingReviewSettings: PendingReviewSettings | null = null;
  /** This channel's monotonic Review-settings request high-water. */
  #reviewSettingsSequence = 0;
  /** Described owner opt-in for the current run; `undefined` is unknown. */
  #reviewSettingsPolicy: OwnerReviewSettingsPolicyState | undefined = undefined;
  readonly #onReviewSettingsPolicy:
    ((policy: OwnerReviewSettingsPolicyState | undefined) => void) | undefined;
  readonly reviewSettings: RosterBridgeReviewSettingsViewer;
  #helloSettled = false;
  #lastComplete: { readonly hostRunId: string; readonly revision: number; readonly subscriptionId: string } | null = null;
  #startTimer: NodeJS.Timeout | null = null;
  #idleTimer: NodeJS.Timeout | null = null;
  #handshakeTimer: NodeJS.Timeout | null = null;
  #sendTail: Promise<void> = Promise.resolve();
  #queuedSends = 0;
  #stopPromise: Promise<void> | null = null;

  constructor(
    options: RosterBridgeViewerOptions,
    bounds: RosterBridgeBounds,
    diagnostic: (code: RosterBridgeViewerDiagnosticCode, rowCount?: number) => void,
  ) {
    this.#channel = options.channel;
    this.#bounds = bounds;
    this.#diagnostic = diagnostic;
    this.peerKey = options.channel.peerKey;
    this.#onSavedPolicy = typeof options.onSavedPolicy === "function" ? options.onSavedPolicy : undefined;
    this.#onReviewSettingsPolicy = typeof options.onReviewSettingsPolicy === "function"
      ? options.onReviewSettingsPolicy
      : undefined;
    const binding = this;
    this.saved = Object.freeze({
      get supported(): boolean {
        return binding.#savedSupported();
      },
      get policy(): OwnerSavedPolicy | undefined {
        return binding.#savedPolicy;
      },
      list: (request: OwnerSavedListRequest, options?: PeerSavedSendOptions) =>
        binding.#submitSaved<OwnerSavedWindowFacts>("list", request, options),
      search: (request: OwnerSavedSearchRequest, options?: PeerSavedSendOptions) =>
        binding.#submitSaved<OwnerSavedWindowFacts>("search", request, options),
      window: (request: OwnerSavedWindowRequest, options?: PeerSavedSendOptions) =>
        binding.#submitSaved<OwnerSavedWindowFacts>("window", request, options),
      resume: (request: OwnerSavedResumeRequest, options?: PeerSavedSendOptions) =>
        binding.#submitSaved<OwnerSavedResumeFacts>("resume", request, options),
      remove: (request: OwnerSavedDeleteRequest, options?: PeerSavedSendOptions) =>
        binding.#submitSaved<OwnerSavedDeleteFacts>("delete", request, options),
    });
    this.reviewSettings = Object.freeze({
      get supported(): boolean {
        return binding.#reviewSettingsSupported();
      },
      get policy(): OwnerReviewSettingsPolicyState | undefined {
        return binding.#reviewSettingsPolicy;
      },
      load: (request: PeerReviewSettingsLoadRequest, options?: PeerReviewSettingsSendOptions) =>
        binding.#submitReviewSettings<PeerReviewSettingsLoadOutcome>("load", request, options),
      save: (request: PeerReviewSettingsSaveRequest, options?: PeerReviewSettingsSendOptions) =>
        binding.#submitReviewSettings<PeerReviewSettingsSaveOutcome>("save", request, options),
    });
    const extra = options.capabilities === undefined ? [] : [...new Set(options.capabilities)];
    // The required baseline and every capability this implementation knows are
    // offered first, and the list is deduplicated: a caller that repeats one must
    // not produce a frame the encoder refuses.
    const offered = [...new Set([ROSTER_BRIDGE_REQUIRED_CAPABILITY, ...DEFAULT_OFFERED_CAPABILITIES, ...extra])];
    // An earlier owner refuses a longer hello, so recovery then moves to the minor,
    // and the callback pause (#1060) after it if the hello is still too long. An
    // earlier owner reads any nonzero minor as recovery, so a pause that cannot be
    // named and has no recovery beside it is not offered: it then shows as `down`.
    let named = offered;
    let minor = ROSTER_BRIDGE_MINOR;
    if (named.length > ROSTER_BRIDGE_LEGACY_HELLO_CAPABILITIES && named.includes(ROSTER_BRIDGE_RECOVER_CAPABILITY)) {
      named = named.filter((capability) => capability !== ROSTER_BRIDGE_RECOVER_CAPABILITY);
      minor |= ROSTER_BRIDGE_RECOVER_MINOR;
    }
    if (named.length > ROSTER_BRIDGE_LEGACY_HELLO_CAPABILITIES && named.includes(ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY)) {
      named = named.filter((capability) => capability !== ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY);
      if (minor !== ROSTER_BRIDGE_MINOR) minor |= ROSTER_BRIDGE_CALLBACK_PAUSE_MINOR;
    }
    // #1344: a full hello moves host observation to its own minor flag only
    // beside recovery. Without that carrier it is omitted rather than risking
    // an older owner's recovery interpretation.
    if (named.length > ROSTER_BRIDGE_LEGACY_HELLO_CAPABILITIES
      && named.includes(ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY)) {
      named = named.filter((capability) => capability !== ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY);
      if (minor !== ROSTER_BRIDGE_MINOR) minor |= ROSTER_BRIDGE_HOST_OBSERVATION_MINOR;
    }
    this.#offeredMinor = minor;
    this.#offeredCapabilities = Object.freeze(named);
    this.#projection = Object.freeze({
      state: "empty" as RosterBridgeProjectionState,
      rows: Object.freeze([]) as readonly RemoteSessionMetadata[],
      hostRunId: null,
      revision: null,
      subscriptionId: null,
      nativeCliTargets: null,
      hostObservation: null,
      reason: null,
    });
    if (typeof options.onProjection === "function") this.#listeners.add(options.onProjection);
    // Handler first, hello second: an acknowledgement that arrives immediately
    // must not be missed. Nothing else is sent until the owner acknowledges.
    this.#detach = options.channel.onMessage((bytes) => this.#onMessage(bytes));
    void options.channel.closed.then(() => {
      this.#diagnostic("channel_closed");
      this.#onChannelClosed();
    }, () => {
      this.#onChannelClosed();
    });
    this.#handshakeTimer = this.#arm(null, bounds.handshakeTimeoutMs, () => {
      this.#handshakeTimer = null;
      if (this.#state !== "awaiting_ack") return;
      this.#diagnostic("hello_refused");
      this.#state = "failed";
      this.#setProjection({ state: "stale", reason: "handshake-timeout" });
      this.#rejectHello(new RosterBridgeViewerError("timeout"));
    });
    this.#sendControl({
      type: "hello",
      service: ROSTER_BRIDGE_SERVICE,
      major: ROSTER_BRIDGE_MAJOR,
      minor: this.#offeredMinor,
      capabilities: this.#offeredCapabilities,
    }).catch(() => {
      if (this.#state !== "awaiting_ack") return;
      this.#state = "failed";
      this.#setProjection({ state: "stale", reason: "handshake-refused" });
      this.#rejectHello(new RosterBridgeViewerError("send-failed"));
    });
  }

  get projection(): RosterBridgeProjection {
    return this.#projection;
  }

  get subscriptionId(): string | null {
    return this.#subscriptionId;
  }

  get capabilities(): readonly string[] {
    return this.#capabilities;
  }

  get supportsClose(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_CLOSE_CAPABILITY);
  }

  get supportsRecover(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_RECOVER_CAPABILITY);
  }

  get supportsSessionSpawn(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY);
  }

  get supportsCreate(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_CREATE_CAPABILITY);
  }

  get supportsCreateWorkspace(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY)
      && this.#capabilities.some((capability) => ROSTER_BRIDGE_CREATE_WORKSPACE_LANES.includes(capability));
  }

  get supportsCloneWorkspace(): boolean {
    return this.supportsCreateWorkspace && this.#capabilities.includes(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY);
  }

  /**
   * Creation intent is sent only where it was negotiated and is never dropped: a
   * clone without clone support is never sent as a mkdir or plain create.
   */
  #creationSupported(creation: ReadCreation): boolean {
    return creation === undefined || (creation === true ? this.supportsCreateWorkspace : this.supportsCloneWorkspace);
  }

  /** A clone may take the owner's whole fixed Git budget; nothing else waits that long. */
  #createDeadline(clone: boolean): number {
    return clone ? this.#bounds.cloneResultTimeoutMs : this.#bounds.createResultTimeoutMs;
  }

  get supportsNative(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_NATIVE_CAPABILITY);
  }

  get supportsHostObservation(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY);
  }

  /** #822: the owner acknowledged the per-row callback-delivery state. */
  get supportsCallbackHealth(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY);
  }

  /** #1060: the owner acknowledged `paused` as a state of that field. */
  get supportsCallbackPause(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY);
  }

  get supportsNativeAvailability(): boolean {
    // The acknowledgement review already refuses availability without the native
    // lane; both are read again so this can never describe a missing catalog.
    return this.#capabilities.includes(ROSTER_BRIDGE_NATIVE_CAPABILITY)
      && this.#capabilities.includes(ROSTER_BRIDGE_NATIVE_AVAILABILITY_CAPABILITY);
  }

  get ownerRequestInFlight(): boolean {
    return this.#pendingCreate !== null
      || this.#pendingCloses.size > 0
      || this.#pendingRecoveries.size > 0
      || this.#pendingRename !== null
      || this.#pendingNativeRename !== null
      || this.#pendingSaved !== null
      || this.#pendingReviewSettings !== null;
  }

  get supportsRename(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_RENAME_CAPABILITY);
  }

  get supportsNativeName(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_NATIVE_NAME_CAPABILITY);
  }

  get hello(): Promise<void> {
    return this.#helloDeferred.promise;
  }

  onProjection(listener: (projection: RosterBridgeProjection) => void): () => void {
    if (typeof listener !== "function") return () => undefined;
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  subscribe(): Promise<RosterBridgeProjection> {
    const refusal = this.#refusal();
    if (refusal !== null) return Promise.reject(refusal);
    if (this.#state === "subscribed") return Promise.reject(new RosterBridgeViewerError("already-subscribed"));
    return this.#awaitRetirement().then(() => {
      const late = this.#refusal();
      if (late !== null) throw late;
      if (this.#state === "subscribed") throw new RosterBridgeViewerError("already-subscribed");
      return this.#helloDeferred.promise.then(() => this.#startSubscription());
    });
  }

  resync(): Promise<RosterBridgeProjection> {
    const refusal = this.#refusal();
    if (refusal !== null) return Promise.reject(refusal);
    // Overlapping resyncs join the same retirement instead of replacing its
    // acknowledgement, so every caller settles on one unsubscribe.
    return this.#beginRetirement("graceful", undefined, "stopped").then(() => {
      const late = this.#refusal();
      if (late !== null) throw late;
      if (this.#state === "awaiting_ack") return this.#helloDeferred.promise.then(() => this.#startSubscription());
      if (this.#state !== "ready") throw new RosterBridgeViewerError("not-ready");
      return this.#startSubscription();
    });
  }

  /**
   * Ask the owner to close exactly one of its rows through its own provider.
   *
   * Every refusal before the transport write is positively `not-sent`; once
   * `send` has been invoked the only honest answers are the owner's own facts or
   * `unknown`. Each call uses its own fresh request id, and the pending entry is
   * settled exactly once by a matching result, the finite deadline, or channel
   * loss — never by an unsolicited, stale, or duplicated reply, and never by a
   * replay. Rows are not touched here: only a later complete snapshot can change
   * the projection.
   *
   * A write that is still queued when this request's lifetime ends (deadline,
   * stop, channel loss, or a failed caller fence) is invalidated at the dispatch
   * boundary and never reaches the transport, so a delayed drain can never
   * deliver a destructive request after its own lifetime.
   */
  closeSession(
    request: OwnerCloseRequest,
    options: { readonly stillCurrent?: () => boolean } = {},
  ): Promise<PeerCloseResult> {
    const refusal = this.#closeRefusal();
    if (refusal !== null) return Promise.resolve(refusal);
    // The owner acknowledged no Close support for this channel, so no close frame
    // exists to send at all.
    if (!this.supportsClose) return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    if (!isCloseRequest(request, this.#bounds)) {
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    // One in-flight close per row, and a bounded pending map: a duplicate or an
    // overflow is refused here rather than queued behind live work.
    if (this.#pendingCloseRows.has(request.rowId)) return Promise.resolve({ kind: "not-sent", reason: "busy" });
    if (this.#pendingCloses.size >= this.#bounds.maxSnapshotRows) {
      return Promise.resolve({ kind: "not-sent", reason: "row-limit" });
    }
    const requestId = randomUUID();
    const outcome = deferred<PeerCloseResult>();
    const pending: PendingClose = {
      requestId,
      rowId: request.rowId,
      settle: (result) => outcome.resolve(result),
      timer: null,
    };
    this.#pendingCloses.set(requestId, pending);
    this.#pendingCloseRows.set(request.rowId, requestId);
    pending.timer = this.#arm(null, this.#bounds.closeResultTimeoutMs, () => {
      pending.timer = null;
      // A silent owner is unobservable, not "never happened": the row may already
      // be stopping, and nothing is re-sent on its behalf.
      this.#settleClose(requestId, { kind: "unknown" });
    });
    const stillCurrent = options.stillCurrent;
    // The lifetime latch: this exact request must still be outstanding, this
    // viewer must not have stopped or failed, and the caller's own destination /
    // pin / epoch fence must still hold — all checked synchronously inside the
    // write that is about to call `channel.send`.
    const gate: ViewerSendGate = () => {
      if (this.#stopRequested || this.#state === "detached" || this.#state === "failed") {
        return { allow: false, reason: "not-ready" };
      }
      if (this.#pendingCloses.get(requestId) !== pending) {
        return { allow: false, reason: "not-ready" };
      }
      if (stillCurrent !== undefined) {
        try {
          if (stillCurrent() !== true) return { allow: false, reason: "target-unavailable" };
        } catch {
          // An unavailable fence decision is no decision at all.
          return { allow: false, reason: "target-unavailable" };
        }
      }
      return { allow: true };
    };
    void this.#queueSend({
      type: "close_request",
      requestId,
      hostRunId: request.hostRunId,
      rowId: request.rowId,
      confirmed: request.confirmed,
    }, gate).then((written) => {
      if (written.ok) return;
      if (!written.sent) {
        // Positive proof this request never reached the transport.
        this.#settleClose(requestId, { kind: "not-sent", reason: written.reason });
        return;
      }
      // The write was invoked and then rejected: the owner may still have accepted
      // it, so no outcome is established either way.
      this.#settleClose(requestId, { kind: "unknown" });
    });
    return outcome.promise;
  }

  recoverSession(
    request: OwnerRecoverRequest,
    options: { readonly stillCurrent?: () => boolean } = {},
  ): Promise<PeerRecoverResult> {
    if (this.#controlRefusalReason() !== null) return Promise.resolve({ kind: "not-sent", reason: "not-ready" });
    if (!this.supportsRecover) return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    if (!isRosterBridgeIdentifier(request?.hostRunId, this.#bounds)
      || !isRosterBridgeIdentifier(request?.rowId, this.#bounds)) {
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    if ([...this.#pendingRecoveries.values()].some((entry) => entry.rowId === request.rowId)) {
      return Promise.resolve({ kind: "not-sent", reason: "busy" });
    }
    if (this.#pendingRecoveries.size >= this.#bounds.maxSnapshotRows) {
      return Promise.resolve({ kind: "not-sent", reason: "row-limit" });
    }
    const requestId = randomUUID();
    const outcome = deferred<PeerRecoverResult>();
    const pending: PendingRecover = { rowId: request.rowId, settle: (result) => outcome.resolve(result), timer: null };
    this.#pendingRecoveries.set(requestId, pending);
    pending.timer = this.#arm(null, this.#bounds.recoverResultTimeoutMs, () => {
      pending.timer = null;
      // The owner may still finish reopening the row; nothing is sent again.
      this.#settleRecover(requestId, { kind: "unknown" });
    });
    const gate: ViewerSendGate = () => {
      if (this.#stopRequested || this.#state === "detached" || this.#state === "failed"
        || this.#pendingRecoveries.get(requestId) !== pending) {
        return { allow: false, reason: "not-ready" };
      }
      try {
        if (options.stillCurrent !== undefined && options.stillCurrent() !== true) {
          return { allow: false, reason: "target-unavailable" };
        }
      } catch {
        return { allow: false, reason: "target-unavailable" };
      }
      return { allow: true };
    };
    void this.#queueSend({
      type: "recover_request",
      requestId,
      hostRunId: request.hostRunId,
      rowId: request.rowId,
    }, gate).then((written) => {
      if (written.ok) return;
      this.#settleRecover(requestId, written.sent ? { kind: "unknown" } : { kind: "not-sent", reason: written.reason });
    });
    return outcome.promise;
  }

  #settleRecover(requestId: string, result: PeerRecoverResult): void {
    const pending = this.#pendingRecoveries.get(requestId);
    if (pending === undefined) return;
    this.#pendingRecoveries.delete(requestId);
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.timer = null;
    pending.settle(result);
  }

  /** The single reason this viewer cannot submit a protected control request now, or null. */
  #controlRefusalReason(): "not-ready" | "awaiting-ack" | null {
    if (this.#stopRequested || this.#state === "detached") return "not-ready";
    if (this.#state === "failed") return "not-ready";
    // Before the acknowledgement there is no negotiated capability at all, so
    // nothing may be submitted: this is the pre-handshake "no eligible channel".
    if (this.#state === "awaiting_ack") return "awaiting-ack";
    return null;
  }

  /** The single reason this viewer cannot submit a close now, or null. */
  #closeRefusal(): PeerCloseResult | null {
    return this.#controlRefusalReason() === null ? null : { kind: "not-sent", reason: "not-ready" };
  }

  /** The single reason this viewer cannot submit a create now, or null. */
  #createRefusal(): PeerCreateResult | null {
    return this.#controlRefusalReason() === null ? null : { kind: "not-sent", reason: "not-ready" };
  }

  /**
   * One owner answer, matched only by the request id THIS side generated. An
   * unsolicited, duplicated, foreign, or already-timed-out reply resolves nothing
   * and is dropped: it can never settle another operation or fail the channel.
   */
  #onCloseResult(frame: RosterBridgeCloseResultFrame): void {
    if (!this.#pendingCloses.has(frame.requestId)) return;
    this.#settleClose(frame.requestId, { kind: "owner-result", facts: frame.outcome });
  }

  /** Settle one pending close exactly once and release its timer and fences. */
  #settleClose(requestId: string, result: PeerCloseResult): void {
    const pending = this.#pendingCloses.get(requestId);
    if (pending === undefined) return;
    this.#pendingCloses.delete(requestId);
    if (this.#pendingCloseRows.get(pending.rowId) === requestId) this.#pendingCloseRows.delete(pending.rowId);
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.settle(result);
  }

  /** Every outstanding close or recovery becomes unknown: lost channels are never replayed. */
  #settleAllCloses(): void {
    for (const requestId of [...this.#pendingCloses.keys()]) {
      this.#settleClose(requestId, { kind: "unknown" });
    }
    for (const requestId of [...this.#pendingRecoveries.keys()]) {
      this.#settleRecover(requestId, { kind: "unknown" });
    }
  }

  /**
   * Ask this owner to create one blank child in exactly one of its runs.
   *
   * Every refusal before the transport write is positively `not-sent`; once
   * `send` has been invoked the only honest answers are the owner's own facts or
   * `unknown`. One create is in flight per channel: a second is refused with
   * `busy` rather than queued, evicted, or retargeted. Each attempt takes the next
   * number from this channel's monotonic high-water, which is advanced before the
   * write is queued and never rewound, so a request number is never reused.
   *
   * Nothing local is created, selected, or focused here: only the owner's own
   * result describes what its manager did, and only a later complete snapshot can
   * change the projected rows.
   */
  createSession(
    input: OwnerCreateRequest,
    options: { readonly stillCurrent?: () => boolean } = {},
  ): Promise<PeerCreateResult> {
    const refusal = this.#createRefusal();
    if (refusal !== null) return Promise.resolve(refusal);
    // The owner acknowledged no create support for this channel, so no create
    // frame exists to send at all.
    if (!this.supportsCreate) return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    // The creation field and the destination are each read exactly once: this one
    // snapshot is validated, negotiated, correlated, and encoded, so a clone can
    // never target an unvalidated path.
    const read = readOwnerCreationField(input);
    if (read === null) return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    const { creation } = read;
    const request = Object.freeze({ hostRunId: input.hostRunId, workspace: input.workspace });
    if (!isCreateRequest(request, this.#bounds)) {
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    if (!this.#creationSupported(creation)) {
      return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    }
    if (this.#pendingCreate !== null) return Promise.resolve({ kind: "not-sent", reason: "busy" });
    if (this.#createSequence >= Number.MAX_SAFE_INTEGER) {
      // The scalar is exhausted: nothing further may be submitted on this channel.
      return Promise.resolve({ kind: "not-sent", reason: "limit" });
    }
    const sequence = this.#createSequence + 1;
    // Advanced now and never rewound: this attempt owns its number even if the
    // write below is refused or the request later times out, so no later attempt
    // can reuse it and no owner can mistake it for the one already seen.
    this.#createSequence = sequence;
    const requestId = randomUUID();
    const outcome = deferred<PeerCreateResult>();
    const pending: PendingCreate = {
      requestId,
      hostRunId: request.hostRunId,
      sequence,
      resultType: "create_result",
      clone: typeof creation === "object",
      settle: (result) => outcome.resolve(result),
      timer: null,
    };
    this.#pendingCreate = pending;
    pending.timer = this.#arm(null, this.#createDeadline(pending.clone), () => {
      pending.timer = null;
      // A silent owner is unobservable, not "never happened": a child may already
      // exist, and nothing is re-sent, cancelled, or replayed on its behalf.
      this.#settleCreate(pending, { kind: "unknown" });
    });
    const stillCurrent = options.stillCurrent;
    // The lifetime latch: this exact create must still be outstanding, this viewer
    // must not have stopped or failed, and the caller's own written-form fence
    // must still hold — all checked synchronously inside the write that is about
    // to call `channel.send`.
    const gate: ViewerSendGate = () => {
      if (this.#stopRequested || this.#state === "detached" || this.#state === "failed") {
        return { allow: false, reason: "not-ready" };
      }
      if (this.#pendingCreate !== pending) return { allow: false, reason: "not-ready" };
      if (stillCurrent !== undefined) {
        try {
          if (stillCurrent() !== true) return { allow: false, reason: "target-unavailable" };
        } catch {
          // An unavailable fence decision is no decision at all.
          return { allow: false, reason: "target-unavailable" };
        }
      }
      return { allow: true };
    };
    void this.#queueSend({
      type: "create_request",
      requestId,
      hostRunId: request.hostRunId,
      workspace: request.workspace,
      sequence,
      // Emitted only as `true` or the exact clone copy: a noncreating request keeps
      // the legacy bytes.
      ...(creation === undefined ? {} : { createWorkspace: creation }),
    }, gate).then((written) => {
      if (written.ok) return;
      if (!written.sent) {
        // Positive proof this request never reached the transport.
        this.#settleCreate(pending, { kind: "not-sent", reason: written.reason });
        return;
      }
      // The write was invoked and then rejected: the owner may still have accepted
      // it, so no outcome is established either way.
      this.#settleCreate(pending, { kind: "unknown" });
    });
    return outcome.promise;
  }

  /** Stream one fragment at a time through the existing ordered control writer.
   * There is no queued batch, retry, cancellation, filesystem access, or fallback.
   * Once ANY frame was handed off, even a later local refusal is unknown.
   */
  spawnSession(
    request: OwnerSessionSpawnRequest,
    options: { readonly stillCurrent?: () => boolean } = {},
  ): Promise<PeerCreateResult> {
    const refusal = this.#createRefusal();
    if (refusal !== null) return Promise.resolve(refusal);
    if (!this.supportsSessionSpawn) return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    // Capture exact immutable values before validation and the first async boundary.
    const input = captureOwnerSessionSpawn(request);
    if (input === null) return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    const { payload: captured, creation } = input;
    if (!this.#creationSupported(creation)) {
      return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    }
    const runCurrent = (): boolean => this.#projection.state === "current"
      && this.#projection.hostRunId === captured.hostRunId;
    if (!runCurrent()) return Promise.resolve({ kind: "not-sent", reason: "target-unavailable" });
    if (this.#pendingCreate !== null) return Promise.resolve({ kind: "not-sent", reason: "busy" });
    if (this.#createSequence >= Number.MAX_SAFE_INTEGER) return Promise.resolve({ kind: "not-sent", reason: "limit" });
    let payload: Buffer;
    try { payload = Buffer.from(JSON.stringify(captured), "utf8"); }
    catch { return Promise.resolve({ kind: "not-sent", reason: "invalid-request" }); }
    const outcome = deferred<PeerCreateResult>();
    const pending: PendingCreate = {
      requestId: randomUUID(), hostRunId: captured.hostRunId,
      sequence: ++this.#createSequence, resultType: "spawn_result",
      clone: typeof creation === "object",
      settle: result => outcome.resolve(result), timer: null,
    };
    this.#pendingCreate = pending;
    pending.timer = this.#arm(null, this.#createDeadline(pending.clone), () => {
      pending.timer = null;
      this.#settleCreate(pending, { kind: "unknown" });
    });
    const sendLifetimeCurrent = (): boolean => this.#pendingCreate === pending && !this.#stopRequested
      && this.#state !== "detached" && this.#state !== "failed";
    const gate: ViewerSendGate = () => {
      if (!sendLifetimeCurrent()) return { allow: false, reason: "not-ready" };
      try {
        if (options.stillCurrent !== undefined && options.stillCurrent() !== true) {
          return { allow: false, reason: "target-unavailable" };
        }
      } catch { return { allow: false, reason: "target-unavailable" }; }
      // The arbitrary caller proof may synchronously stop this viewer and settle
      // the request while its projection still names the old current run.
      if (!sendLifetimeCurrent()) return { allow: false, reason: "not-ready" };
      return runCurrent() ? { allow: true } : { allow: false, reason: "target-unavailable" };
    };
    void (async () => {
      let sent = false;
      const send = async (frame: RosterBridgeFrame): Promise<boolean> => {
        const written = await this.#queueSend(frame, gate);
        if (written.ok) { sent = true; return true; }
        if (sent || written.sent) this.#settleCreate(pending, { kind: "unknown" });
        else this.#settleCreate(pending, { kind: "not-sent", reason: written.reason });
        return false;
      };
      if (!await send({ type: "spawn_begin", requestId: pending.requestId,
        hostRunId: captured.hostRunId, sequence: pending.sequence,
        bytes: payload.length, sha256: createHash("sha256").update(payload).digest("hex") })) return;
      // Respect smaller negotiated frame bounds too. Base64 has a 4/3 expansion;
      // leave ample room for the fixed envelope, never truncate payload data.
      const size = Math.min(SESSION_SPAWN_FRAGMENT_BYTES, Math.floor((this.#bounds.maxFrameBytes - 512) * 3 / 4));
      if (size < 1) { this.#settleCreate(pending, { kind: "unknown" }); return; }
      let chunks = 0;
      for (let offset = 0; offset < payload.length; offset += size) {
        if (!await send({ type: "spawn_chunk", requestId: pending.requestId, index: chunks++,
          data: payload.subarray(offset, offset + size).toString("base64") })) return;
      }
      await send({ type: "spawn_end", requestId: pending.requestId, chunks });
    })().catch(() => this.#settleCreate(pending, { kind: "unknown" }));
    return outcome.promise;
  }

  /** True only for a CURRENT complete observation of the exact run and target.
   * No stale catalog, substituted backend, or requester-side id is authority.
   */
  #nativeTargetAdvertised(request: OwnerNativeCreateRequest): boolean {
    const projection = this.#projection;
    if (projection.state !== "current") return false;
    if (projection.hostRunId !== request.hostRunId) return false;
    return findRemoteNativeCliTarget(
      projection.nativeCliTargets,
      request.backend,
      request.targetId,
    ) !== null;
  }

  /**
   * Ask this owner to create one NATIVE child in exactly one of its runs.
   *
   * Identical honesty rules to the Pi create, and deliberately the SAME one
   * outstanding create and the SAME monotonic per-channel attempt number: a native
   * attempt consumes the next number whether or not it is submitted, and a second
   * create of either kind is refused `busy` rather than queued. The selected target
   * must be one this owner advertised in the current complete snapshot, proved at
   * admission and again synchronously inside the write that calls `channel.send`.
   */
  createNativeSession(
    input: OwnerNativeCreateRequest,
    options: { readonly stillCurrent?: () => boolean } = {},
  ): Promise<PeerCreateResult> {
    const refusal = this.#createRefusal();
    if (refusal !== null) return Promise.resolve(refusal);
    // The owner acknowledged no native lane for this channel, so no native create
    // frame exists to send at all — and a Pi create is never attempted in its place.
    if (!this.supportsNative) return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    const read = readOwnerCreationField(input);
    if (read === null) return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    const { creation } = read;
    // One snapshot of the run, destination, and target is validated, correlated,
    // encoded, and re-proved against the catalog at the send gate.
    const request = Object.freeze({
      hostRunId: input.hostRunId, workspace: input.workspace,
      backend: input.backend, targetId: input.targetId,
    });
    if (!isNativeCreateRequest(request, this.#bounds)) {
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    if (!this.#creationSupported(creation)) {
      return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    }
    // The only target this side may ever name is one the owner itself advertised.
    if (!this.#nativeTargetAdvertised(request)) {
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    if (this.#pendingCreate !== null) return Promise.resolve({ kind: "not-sent", reason: "busy" });
    if (this.#createSequence >= Number.MAX_SAFE_INTEGER) {
      return Promise.resolve({ kind: "not-sent", reason: "limit" });
    }
    const sequence = this.#createSequence + 1;
    // Advanced now and never rewound, on the counter the Pi create shares: this
    // attempt owns its number even if the write is refused or the request times out.
    this.#createSequence = sequence;
    const requestId = randomUUID();
    const outcome = deferred<PeerCreateResult>();
    const pending: PendingCreate = {
      requestId,
      hostRunId: request.hostRunId,
      sequence,
      resultType: "create_native_result",
      clone: typeof creation === "object",
      settle: (result) => outcome.resolve(result),
      timer: null,
    };
    this.#pendingCreate = pending;
    pending.timer = this.#arm(null, this.#createDeadline(pending.clone), () => {
      pending.timer = null;
      // A silent owner is unobservable, not "never happened": a child may already
      // exist, and nothing is re-sent, cancelled, or replayed on its behalf.
      this.#settleCreate(pending, { kind: "unknown" });
    });
    const stillCurrent = options.stillCurrent;
    const gate: ViewerSendGate = () => {
      if (this.#stopRequested || this.#state === "detached" || this.#state === "failed") {
        return { allow: false, reason: "not-ready" };
      }
      if (this.#pendingCreate !== pending) return { allow: false, reason: "not-ready" };
      if (stillCurrent !== undefined) {
        try {
          if (stillCurrent() !== true) return { allow: false, reason: "target-unavailable" };
        } catch {
          // An unavailable fence decision is no decision at all.
          return { allow: false, reason: "target-unavailable" };
        }
      }
      // Re-proved after the caller's arbitrary callback: the owner's advertised
      // catalog may have been replaced while this request waited.
      return this.#nativeTargetAdvertised(request)
        ? { allow: true }
        : { allow: false, reason: "target-unavailable" };
    };
    void this.#queueSend({
      type: "create_native_request",
      requestId,
      hostRunId: request.hostRunId,
      workspace: request.workspace,
      backend: request.backend,
      targetId: request.targetId,
      sequence,
      ...(creation === undefined ? {} : { createWorkspace: creation }),
    }, gate).then((written) => {
      if (written.ok) return;
      if (!written.sent) {
        // Positive proof this request never reached the transport.
        this.#settleCreate(pending, { kind: "not-sent", reason: written.reason });
        return;
      }
      // The write was invoked and then rejected: the owner may still have accepted
      // it, so no outcome is established either way.
      this.#settleCreate(pending, { kind: "unknown" });
    });
    return outcome.promise;
  }

  /**
   * One owner answer, matched only by the request id THIS side generated AND by
   * the lane that asked. An unsolicited, duplicated, foreign, already-timed-out,
   * or lane-crossing reply resolves nothing and is dropped, and a `started` fact
   * that names another owner run can never be reported as a result of this request.
   */
  #onCreateResult(
    frame: RosterBridgeCreateResultFrame | RosterBridgeNativeCreateResultFrame | RosterBridgeSessionSpawnResultFrame,
  ): void {
    if (frame.outcome.kind === "workspace-missing"
      && !this.#capabilities.includes(ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY)) {
      this.#protocolFailure();
      return;
    }
    if (frame.outcome.kind === "clone-failed" && !this.supportsCloneWorkspace) {
      // A clone failure exists only on a channel that negotiated clones.
      this.#protocolFailure();
      return;
    }
    const pending = this.#pendingCreate;
    if (pending === null || pending.requestId !== frame.requestId) return;
    if (pending.resultType !== frame.type) {
      // A Pi create is never answered by a native result and the reverse: the
      // requester correlated one specific operation, and an answer on the other
      // lane establishes nothing about this one.
      return;
    }
    const facts = frame.outcome;
    if ((facts.kind === "clone-failed" && !pending.clone)
      || (facts.kind === "workspace-missing" && pending.clone)) {
      // A result that contradicts the request's creation choice establishes nothing
      // about it, and the owner broke the negotiated contract: a clone failure for a
      // noncloning request, or the existing-workspace refusal for a clone.
      this.#settleCreate(pending, { kind: "unknown" });
      this.#protocolFailure();
      return;
    }
    if (frame.type === "spawn_result" && (this.#projection.state !== "current"
      || this.#projection.hostRunId !== pending.hostRunId)) {
      this.#settleCreate(pending, { kind: "unknown" }); return;
    }
    if (facts.kind === "started" && facts.hostRunId !== pending.hostRunId) {
      // The request named one exact run; an answer about another run establishes
      // nothing about this one.
      this.#settleCreate(pending, { kind: "unknown" });
      return;
    }
    this.#settleCreate(pending, { kind: "owner-result", facts });
  }

  /** Settle the one outstanding create exactly once and release its timer. */
  #settleCreate(pending: PendingCreate, result: PeerCreateResult): void {
    if (this.#pendingCreate !== pending) return;
    this.#pendingCreate = null;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.settle(result);
  }

  /** Every outstanding create becomes unknown: lost channels are never replayed. */
  #settleAllCreates(): void {
    const pending = this.#pendingCreate;
    if (pending !== null) this.#settleCreate(pending, { kind: "unknown" });
  }

  // ----------------------------------------------------------------- rename

  #renameTargetCurrent(request: OwnerRenameRequest): boolean {
    if (this.#stopRequested || this.#state !== "subscribed" || this.#projection.state !== "current"
      || this.#projection.hostRunId !== request.hostRunId) return false;
    const row = this.#projection.rows.find((candidate) => candidate.id === request.rowId);
    return isOwnerRenameTupleStillCurrent(row?.nativeSession, request);
  }

  renameSession(request: OwnerRenameRequest, options: PeerRenameOptions = {}): Promise<PeerRenameResult> {
    if (this.#controlRefusalReason() !== null) return Promise.resolve({ kind: "not-sent", reason: "not-ready" });
    if (!this.supportsRename) return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    if (this.#pendingRename !== null) return Promise.resolve({ kind: "not-sent", reason: "busy" });
    if (this.#renameSequence >= Number.MAX_SAFE_INTEGER) return Promise.resolve({ kind: "not-sent", reason: "limit" });
    let frame: RosterBridgeRenameRequestFrame;
    try {
      frame = Object.freeze({ ...request, type: "rename_request", requestId: randomUUID(), sequence: this.#renameSequence + 1 });
      // The wire owns all identifier/native/name validation; no parallel rules.
      encodeRosterBridgeFrame(frame, this.#bounds);
      if (!this.#renameTargetCurrent(frame)) return Promise.resolve({ kind: "not-sent", reason: "target-unavailable" });
    } catch { return Promise.resolve({ kind: "not-sent", reason: "invalid-request" }); }
    this.#renameSequence = frame.sequence;
    const outcome = deferred<PeerRenameResult>();
    const pending: PendingRename = {
      frame, deadlineAt: Date.now() + this.#bounds.renameResultTimeoutMs,
      settle: (result) => outcome.resolve(result), timer: null,
    };
    this.#pendingRename = pending;
    pending.timer = this.#arm(null, this.#bounds.renameResultTimeoutMs, () => this.#settleRename(pending, { kind: "unknown" }));
    const gate: ViewerSendGate = () => {
      if (this.#pendingRename !== pending || Date.now() >= pending.deadlineAt) return { allow: false, reason: "not-ready" };
      try {
        if (options.stillCurrent !== undefined && options.stillCurrent() !== true) {
          return { allow: false, reason: "target-unavailable" };
        }
      } catch { return { allow: false, reason: "target-unavailable" }; }
      // Re-prove after the caller's arbitrary synchronous callback.
      return this.#pendingRename === pending && Date.now() < pending.deadlineAt && this.#renameTargetCurrent(frame)
        ? { allow: true } : { allow: false, reason: "target-unavailable" };
    };
    void this.#queueSend(frame, gate).then((written) => {
      if (!written.ok) this.#settleRename(pending, written.sent
        ? { kind: "unknown" } : { kind: "not-sent", reason: written.reason });
    });
    return outcome.promise;
  }

  #onRenameResult(frame: RosterBridgeRenameResultFrame): void {
    const pending = this.#pendingRename;
    if (pending === null || pending.frame.requestId !== frame.requestId) return;
    const result: PeerRenameResult = Date.now() < pending.deadlineAt && this.#renameTargetCurrent(pending.frame)
      ? { kind: "owner-result", facts: frame.outcome } : { kind: "unknown" };
    this.#settleRename(pending, result);
  }

  #settleRename(pending: PendingRename, result: PeerRenameResult): void {
    if (this.#pendingRename !== pending) return;
    this.#pendingRename = null;
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.timer = null;
    pending.settle(result);
  }

  #settleAllRenames(): void {
    if (this.#pendingRename !== null) this.#settleRename(this.#pendingRename, { kind: "unknown" });
  }

  // ------------------------------------------------- exact Codex rename

  /**
   * A current complete roster must still name the exact run, row and Codex
   * selection the request was built for. Never substitute a newer selection.
   */
  #nativeRenameTargetCurrent(request: OwnerCodexRenameRequest): boolean {
    if (this.#stopRequested || this.#state !== "subscribed" || this.#projection.state !== "current"
      || this.#projection.hostRunId !== request.hostRunId) return false;
    const row = this.#projection.rows.find((candidate) => candidate.id === request.rowId);
    return isOwnerCodexRenameRowStillCurrent(row, request);
  }

  renameCodexSession(
    request: OwnerCodexRenameRequest,
    options: PeerRenameOptions = {},
  ): Promise<PeerCodexRenameResult> {
    if (this.#controlRefusalReason() !== null) return Promise.resolve({ kind: "not-sent", reason: "not-ready" });
    // Without the new capability there is no request to send, including no
    // fallback to Pi rename or the retired caption route.
    if (!this.supportsNativeName) {
      return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    }
    if (this.#pendingNativeRename !== null) return Promise.resolve({ kind: "not-sent", reason: "busy" });
    if (this.#nativeRenameSequence >= Number.MAX_SAFE_INTEGER) {
      return Promise.resolve({ kind: "not-sent", reason: "limit" });
    }
    let frame: RosterBridgeNativeRenameRequestFrame;
    try {
      frame = Object.freeze({
        type: "rename_native_request" as const,
        hostRunId: request.hostRunId,
        rowId: request.rowId,
        backend: request.backend,
        nativeNameSelection: request.nativeNameSelection,
        name: request.name,
        requestId: randomUUID(),
        sequence: this.#nativeRenameSequence + 1,
      });
      // The wire owns all identifier, token and name rules.
      encodeRosterBridgeFrame(frame, this.#bounds);
      if (!this.#nativeRenameTargetCurrent(frame)) {
        return Promise.resolve({ kind: "not-sent", reason: "target-unavailable" });
      }
    } catch { return Promise.resolve({ kind: "not-sent", reason: "invalid-request" }); }
    this.#nativeRenameSequence = frame.sequence;
    const outcome = deferred<PeerCodexRenameResult>();
    const pending: PendingNativeRename = {
      frame, deadlineAt: Date.now() + this.#bounds.renameResultTimeoutMs,
      settle: (result) => outcome.resolve(result), timer: null,
    };
    this.#pendingNativeRename = pending;
    pending.timer = this.#arm(null, this.#bounds.renameResultTimeoutMs, () => {
      // A silent owner is unobservable, not "nothing happened": the rename may
      // already be applied, and nothing is re-sent, cancelled, or replayed.
      this.#settleNativeRename(pending, { kind: "unknown" });
    });
    const gate: ViewerSendGate = () => {
      if (this.#pendingNativeRename !== pending || Date.now() >= pending.deadlineAt) {
        return { allow: false, reason: "not-ready" };
      }
      try {
        if (options.stillCurrent !== undefined && options.stillCurrent() !== true) {
          return { allow: false, reason: "target-unavailable" };
        }
      } catch { return { allow: false, reason: "target-unavailable" }; }
      // Re-prove after the caller's arbitrary synchronous callback.
      return this.#pendingNativeRename === pending && Date.now() < pending.deadlineAt
        && this.#nativeRenameTargetCurrent(frame)
        ? { allow: true } : { allow: false, reason: "target-unavailable" };
    };
    void this.#queueSend(frame, gate).then((written) => {
      if (!written.ok) {
        this.#settleNativeRename(pending, written.sent
          ? { kind: "unknown" } : { kind: "not-sent", reason: written.reason });
      }
    });
    return outcome.promise;
  }

  #onNativeRenameResult(frame: RosterBridgeNativeRenameResultFrame): void {
    const pending = this.#pendingNativeRename;
    if (pending === null || pending.frame.requestId !== frame.requestId) return;
    // An answer from a destination this side no longer observes is not this one's:
    // the outcome is unobservable, never retargeted onto a newer row or run.
    const result: PeerCodexRenameResult = Date.now() < pending.deadlineAt
      && this.#nativeRenameTargetCurrent(pending.frame)
      ? { kind: "owner-result", facts: frame.outcome } : { kind: "unknown" };
    this.#settleNativeRename(pending, result);
  }

  #settleNativeRename(pending: PendingNativeRename, result: PeerCodexRenameResult): void {
    if (this.#pendingNativeRename !== pending) return;
    this.#pendingNativeRename = null;
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.timer = null;
    pending.settle(result);
  }

  #settleAllNativeRenames(): void {
    if (this.#pendingNativeRename !== null) {
      this.#settleNativeRename(this.#pendingNativeRename, { kind: "unknown" });
    }
  }

  // ------------------------------------------------------------------ saved

  #savedSupported(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_SAVED_CAPABILITY);
  }

  /**
   * The exact owner run this side currently observes: a live subscription whose
   * own complete snapshot (possibly with zero rows) named this run. A run is never
   * guessed, substituted, or carried across a subscription boundary.
   */
  #savedRunCurrent(hostRunId: string): boolean {
    const last = this.#lastComplete;
    return this.#state === "subscribed"
      && this.#subscriptionId !== null
      && this.#subscriptionRun === hostRunId
      && last !== null
      && last.subscriptionId === this.#subscriptionId
      && last.hostRunId === hostRunId;
  }

  /**
   * Strict local validation of one Saved request before anything is encoded.
   * Identifiers must be carryable opaque ids, the query must be well-formed
   * Unicode (never trimmed or normalized), offsets are safe non-negative
   * integers, and a window size is 1..maxSnapshotRows.
   */
  #readSavedRequest(kind: SavedRequestKind, request: unknown): RosterBridgeSavedRequestFrame | null {
    if (typeof request !== "object" || request === null || Array.isArray(request)) return null;
    const record = request as Record<string, unknown>;
    const id = (key: string): string | null => {
      const value = record[key];
      return isRosterBridgeIdentifier(value, this.#bounds) ? value : null;
    };
    const hostRunId = id("hostRunId");
    if (hostRunId === null) return null;
    const offset = record.offset;
    const count = record.count;
    const windowOk = (): boolean => isOwnerSavedScalar(offset)
      && typeof count === "number"
      && Number.isSafeInteger(count)
      && count >= 1
      && count <= this.#bounds.maxSnapshotRows;
    // Placeholder correlation values; the real ones are filled in at submission.
    const requestId = "pending";
    const sequence = 1;
    switch (kind) {
      case "list": {
        const query = record.query;
        if (!isOwnerSavedQuery(query) || !windowOk()) return null;
        return {
          type: "saved_list_request", requestId, hostRunId, query,
          offset: offset as number, count: count as number, sequence,
        };
      }
      case "search": {
        const catalogId = id("catalogId");
        const query = record.query;
        if (catalogId === null || !isOwnerSavedQuery(query) || !windowOk()) return null;
        return {
          type: "saved_search_request", requestId, hostRunId, catalogId, query,
          offset: offset as number, count: count as number, sequence,
        };
      }
      case "window": {
        const catalogId = id("catalogId");
        const resultId = id("resultId");
        if (catalogId === null || resultId === null || !windowOk()) return null;
        return {
          type: "saved_window_request", requestId, hostRunId, catalogId, resultId,
          offset: offset as number, count: count as number, sequence,
        };
      }
      case "resume": {
        const catalogId = id("catalogId");
        const resultId = id("resultId");
        const entryId = id("entryId");
        if (catalogId === null || resultId === null || entryId === null) return null;
        return { type: "saved_resume_request", requestId, hostRunId, catalogId, resultId, entryId, sequence };
      }
      case "delete": {
        const catalogId = id("catalogId");
        const resultId = id("resultId");
        const entryId = id("entryId");
        const confirmed = record.confirmed;
        if (catalogId === null || resultId === null || entryId === null || typeof confirmed !== "boolean") return null;
        return {
          type: "saved_delete_request", requestId, hostRunId, catalogId, resultId, entryId, confirmed, sequence,
        };
      }
      default:
        return null;
    }
  }

  /**
   * Submit one Saved request. Every refusal before the transport write is
   * positively `not-sent`; once `send` was invoked the only honest answers are the
   * owner's own outcome or `unknown`. A newer read supersedes an older read (which
   * settles `unknown`); a pending resume or delete is never superseded, so any
   * colliding request is refused `busy` without being queued. Each attempt takes
   * the next number from the channel's shared Saved high-water, which is never
   * rewound, and nothing is ever retried, replayed, or cancelled.
   */
  #submitSaved<Outcome>(
    kind: SavedRequestKind,
    request: unknown,
    options: PeerSavedSendOptions | undefined,
  ): Promise<PeerSavedResult<Outcome>> {
    if (this.#controlRefusalReason() !== null) return Promise.resolve({ kind: "not-sent", reason: "not-ready" });
    if (!this.#savedSupported()) return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    const shape = this.#readSavedRequest(kind, request);
    if (shape === null) return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    if (!this.#savedRunCurrent(shape.hostRunId)) return Promise.resolve({ kind: "not-sent", reason: "target-unavailable" });
    const existing = this.#pendingSaved;
    if (existing !== null && !(isSavedReadKind(kind) && isSavedReadKind(existing.kind))) {
      return Promise.resolve({ kind: "not-sent", reason: "busy" });
    }
    if (this.#savedSequence >= Number.MAX_SAFE_INTEGER) return Promise.resolve({ kind: "not-sent", reason: "limit" });
    const sequence = this.#savedSequence + 1;
    const requestId = randomUUID();
    const frame: RosterBridgeSavedRequestFrame = { ...shape, requestId, sequence };
    try {
      // The ONLY size bound on a query is that this one frame fits the lane.
      encodeRosterBridgeFrame(frame, this.#bounds);
    } catch {
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    // The older read is superseded: it can no longer settle with owner data.
    if (existing !== null) this.#settleSaved(existing, { kind: "unknown" });
    // Advanced now and never rewound, whatever happens to this attempt.
    this.#savedSequence = sequence;
    const outcome = deferred<PeerSavedResult<Outcome>>();
    const pending: PendingSaved = {
      requestId,
      kind,
      hostRunId: shape.hostRunId,
      catalogId: shape.type === "saved_list_request" ? null : shape.catalogId,
      resultId: shape.type === "saved_list_request" || shape.type === "saved_search_request" ? null : shape.resultId,
      offset: "offset" in shape ? shape.offset : 0,
      count: "count" in shape ? shape.count : 0,
      // The pending kind fixes which outcome shape can reach this settlement.
      settle: (result) => outcome.resolve(result as unknown as PeerSavedResult<Outcome>),
      timer: null,
      deadlineAt: 0,
      window: null,
    };
    this.#pendingSaved = pending;
    // The same patience class as Create for the first answer; never a retry.
    this.#armSavedDeadline(pending, this.#bounds.createResultTimeoutMs);
    const stillCurrent = options?.stillCurrent;
    const lifetime = (): ViewerSendRefusal | null => {
      if (this.#stopRequested || this.#state === "detached" || this.#state === "failed") return "not-ready";
      if (this.#pendingSaved !== pending) return "not-ready";
      // Checked directly, not only through the timer: a delayed timer dispatch can
      // never let an expired request reach the transport.
      if (Date.now() > pending.deadlineAt) return "not-ready";
      if (!this.#savedRunCurrent(pending.hostRunId)) return "target-unavailable";
      return null;
    };
    const gate: ViewerSendGate = () => {
      const before = lifetime();
      if (before !== null) return { allow: false, reason: before };
      if (stillCurrent !== undefined) {
        try {
          if (stillCurrent() !== true) return { allow: false, reason: "target-unavailable" };
        } catch {
          return { allow: false, reason: "target-unavailable" };
        }
        // The caller's fence is arbitrary code: re-prove this side's own facts after it.
        const after = lifetime();
        if (after !== null) return { allow: false, reason: after };
      }
      return { allow: true };
    };
    void this.#queueSend(frame, gate).then((written) => {
      if (written.ok) return;
      if (!written.sent) {
        this.#settleSaved(pending, { kind: "not-sent", reason: written.reason });
        return;
      }
      // Invoked and then rejected: the owner may still have accepted it.
      this.#settleSaved(pending, { kind: "unknown" });
    });
    return outcome.promise;
  }

  #armSavedDeadline(pending: PendingSaved, ms: number): void {
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.deadlineAt = Date.now() + ms;
    pending.timer = this.#arm(null, ms, () => {
      pending.timer = null;
      // Requester patience only: the owner's operation is not cancelled, and
      // nothing is re-sent on its behalf.
      this.#settleSaved(pending, { kind: "unknown" });
    });
  }

  /** Settle the one pending Saved operation exactly once and release its timer. */
  #settleSaved(pending: PendingSaved, result: PeerSavedAnyResult): void {
    if (this.#pendingSaved !== pending) return;
    this.#pendingSaved = null;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.window = null;
    pending.settle(result);
  }

  /** Lost channels and stops are never replayed: the pending operation is unknown. */
  #settleAllSaved(): void {
    const pending = this.#pendingSaved;
    if (pending !== null) this.#settleSaved(pending, { kind: "unknown" });
  }

  /**
   * The live subscription ended: its run is no longer observed, so a pending read
   * (which the owner abandons with that subscription) is unknown and the policy
   * description returns to unknown. A pending resume or delete keeps waiting for
   * its own correlated answer or deadline.
   */
  #endSavedObservation(): void {
    const pending = this.#pendingSaved;
    if (pending !== null && isSavedReadKind(pending.kind)) this.#settleSaved(pending, { kind: "unknown" });
    this.#setSavedPolicy(undefined);
  }

  #setSavedPolicy(policy: OwnerSavedPolicy | undefined): void {
    const previous = this.#savedPolicy;
    if (previous === policy) return;
    if (previous !== undefined
      && policy !== undefined
      && previous.hostRunId === policy.hostRunId
      && previous.deleteExposed === policy.deleteExposed) return;
    this.#savedPolicy = policy;
    const listener = this.#onSavedPolicy;
    if (listener === undefined) return;
    try {
      listener(policy);
    } catch {
      // A presentation callback is never load-bearing.
    }
  }

  /** The pending operation this frame answers, if it is still in its lifetime. */
  #savedTarget(requestId: string): PendingSaved | null {
    const pending = this.#pendingSaved;
    // Unsolicited, foreign, superseded, or already-settled ids resolve nothing.
    if (pending === null || pending.requestId !== requestId) return null;
    if (Date.now() > pending.deadlineAt) {
      // Expired even if its timer has not been dispatched yet.
      this.#settleSaved(pending, { kind: "unknown" });
      return null;
    }
    return pending;
  }

  /** Incoherent data for this side's own pending request fails closed. */
  #savedViolation(pending: PendingSaved): void {
    this.#settleSaved(pending, { kind: "unknown" });
    this.#protocolFailure();
  }

  #onSavedFrame(frame:
    | RosterBridgeSavedWindowResultFrame
    | RosterBridgeSavedWindowBeginFrame
    | RosterBridgeSavedWindowPageFrame
    | RosterBridgeSavedWindowFragmentFrame
    | RosterBridgeSavedWindowEndFrame
    | RosterBridgeSavedResumeResultFrame
    | RosterBridgeSavedDeleteResultFrame
    | RosterBridgeSavedPolicyFrame): void {
    if (frame.type === "saved_policy") {
      // A description for a run this side does not currently observe is stale
      // and is dropped; it can never become the current description.
      if (!this.#savedRunCurrent(frame.hostRunId)) return;
      this.#setSavedPolicy(Object.freeze({ hostRunId: frame.hostRunId, deleteExposed: frame.deleteExposed }));
      return;
    }
    const pending = this.#savedTarget(frame.requestId);
    if (pending === null) return;
    switch (frame.type) {
      case "saved_window_result":
        if (!isSavedReadKind(pending.kind)) {
          this.#savedViolation(pending);
          return;
        }
        // A fixed answer, before or instead of a transfer; nothing staged survives.
        this.#settleSaved(pending, { kind: "owner-result", outcome: frame.outcome });
        return;
      case "saved_window_begin":
        this.#onSavedWindowBegin(pending, frame);
        return;
      case "saved_window_page":
        this.#onSavedWindowPage(pending, frame);
        return;
      case "saved_window_fragment":
        this.#onSavedWindowFragment(pending, frame);
        return;
      case "saved_window_end":
        this.#onSavedWindowEnd(pending, frame);
        return;
      case "saved_resume_result": {
        if (pending.kind !== "resume") {
          this.#savedViolation(pending);
          return;
        }
        const facts = frame.outcome;
        if (facts.kind === "started" && facts.hostRunId !== pending.hostRunId) {
          // An answer about another run establishes nothing about this request.
          this.#settleSaved(pending, { kind: "unknown" });
          return;
        }
        this.#settleSaved(pending, { kind: "owner-result", outcome: facts });
        return;
      }
      case "saved_delete_result":
        if (pending.kind !== "delete") {
          this.#savedViolation(pending);
          return;
        }
        this.#settleSaved(pending, { kind: "owner-result", outcome: frame.outcome });
        return;
      default:
        return;
    }
  }

  #onSavedWindowBegin(pending: PendingSaved, frame: RosterBridgeSavedWindowBeginFrame): void {
    if (!isSavedReadKind(pending.kind) || pending.window !== null) {
      this.#savedViolation(pending);
      return;
    }
    if (frame.hostRunId !== pending.hostRunId
      // A search keeps its catalog; a window keeps its catalog AND result. A list
      // may legitimately name a fresh catalog and result.
      || (pending.kind !== "list" && frame.catalogId !== pending.catalogId)
      || (pending.kind === "window" && frame.resultId !== pending.resultId)
      || frame.offset !== pending.offset
      || frame.rows > pending.count
      // A non-empty remainder must make progress: a response can never present a
      // non-empty result as an empty window.
      || (frame.offset < frame.total && frame.rows === 0)) {
      this.#savedViolation(pending);
      return;
    }
    pending.window = {
      hostRunId: frame.hostRunId,
      catalogId: frame.catalogId,
      resultId: frame.resultId,
      total: frame.total,
      issueCount: frame.issueCount,
      offset: frame.offset,
      rows: frame.rows,
      pageCount: frame.pageCount,
      entries: [],
      ids: new Set<string>(),
      pageIndex: 0,
      bytes: 0,
      fragment: null,
    };
    this.#armSavedDeadline(pending, this.#bounds.transferIdleTimeoutMs);
  }

  /**
   * One part of one oversized entry. Parts must arrive consecutively at the next
   * page index, exactly in order, with no page in between; the assembled text is
   * bounded by this side's own window byte budget at every part and must decode
   * to exactly one canonical, valid, not-yet-seen entry. Nothing is published
   * until the whole window completes.
   */
  #onSavedWindowFragment(pending: PendingSaved, frame: RosterBridgeSavedWindowFragmentFrame): void {
    const window = pending.window;
    if (window === null || frame.pageIndex !== window.pageIndex || frame.pageIndex >= window.pageCount) {
      this.#savedViolation(pending);
      return;
    }
    let fragment = window.fragment;
    if (fragment === null) {
      if (frame.part !== 0 || window.entries.length >= window.rows) {
        this.#savedViolation(pending);
        return;
      }
      fragment = { parts: frame.parts, next: 0, texts: [], bytes: 0 };
    } else if (frame.parts !== fragment.parts || frame.part !== fragment.next) {
      this.#savedViolation(pending);
      return;
    }
    const bytes = fragment.bytes + Buffer.byteLength(frame.text, "utf8");
    if (window.bytes + bytes > this.#bounds.maxSnapshotBytes) {
      // Beyond this side's own window budget: nothing staged is ever used.
      this.#settleSaved(pending, { kind: "unknown" });
      return;
    }
    fragment.texts.push(frame.text);
    fragment.bytes = bytes;
    fragment.next += 1;
    window.fragment = fragment;
    window.pageIndex += 1;
    if (fragment.next === fragment.parts) {
      window.fragment = null;
      let entry: OwnerSavedEntry;
      try {
        entry = decodeRosterBridgeSavedEntryText(fragment.texts.join(""), this.#bounds);
      } catch {
        this.#savedViolation(pending);
        return;
      }
      if (window.ids.has(entry.entryId)) {
        this.#savedViolation(pending);
        return;
      }
      window.entries.push(entry);
      window.ids.add(entry.entryId);
      window.bytes += fragment.bytes;
    }
    this.#armSavedDeadline(pending, this.#bounds.transferIdleTimeoutMs);
  }

  #onSavedWindowPage(pending: PendingSaved, frame: RosterBridgeSavedWindowPageFrame): void {
    const window = pending.window;
    if (window === null
      || window.fragment !== null
      || frame.pageIndex !== window.pageIndex
      || frame.pageIndex >= window.pageCount
      || frame.entries.length === 0) {
      this.#savedViolation(pending);
      return;
    }
    const fresh = new Set<string>();
    let bytes = window.bytes;
    for (const entry of frame.entries) {
      if (window.entries.length + fresh.size >= window.rows
        || window.ids.has(entry.entryId)
        || fresh.has(entry.entryId)) {
        this.#savedViolation(pending);
        return;
      }
      fresh.add(entry.entryId);
      bytes += Buffer.byteLength(JSON.stringify(entry), "utf8");
    }
    if (bytes > this.#bounds.maxSnapshotBytes) {
      // Beyond this side's own aggregate bound: nothing staged is ever used.
      this.#settleSaved(pending, { kind: "unknown" });
      return;
    }
    for (const entry of frame.entries) {
      window.entries.push(entry);
      window.ids.add(entry.entryId);
    }
    window.bytes = bytes;
    window.pageIndex += 1;
    this.#armSavedDeadline(pending, this.#bounds.transferIdleTimeoutMs);
  }

  #onSavedWindowEnd(pending: PendingSaved, frame: RosterBridgeSavedWindowEndFrame): void {
    const window = pending.window;
    if (window === null
      || window.fragment !== null
      || frame.rows !== window.rows
      || frame.pageCount !== window.pageCount
      || window.pageIndex !== window.pageCount
      || window.entries.length !== window.rows) {
      this.#savedViolation(pending);
      return;
    }
    const facts: OwnerSavedWindowFacts = Object.freeze({
      kind: "window" as const,
      hostRunId: window.hostRunId,
      catalogId: window.catalogId,
      resultId: window.resultId,
      total: window.total,
      issueCount: window.issueCount,
      offset: window.offset,
      entries: Object.freeze([...window.entries]),
    });
    this.#settleSaved(pending, { kind: "owner-result", outcome: facts });
  }

  // ------------------------------------------------------- review settings

  #reviewSettingsSupported(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY);
  }

  /** The exact owner run of the live subscription this side still observes. */
  #reviewSettingsRunCurrent(hostRunId: string): boolean {
    const last = this.#lastComplete;
    return this.#state === "subscribed"
      && this.#subscriptionId !== null
      && this.#subscriptionRun === hostRunId
      && last !== null
      && last.subscriptionId === this.#subscriptionId
      && last.hostRunId === hostRunId;
  }

  /**
   * Submit one Review-settings request. Every refusal before the transport write
   * is positively `not-sent`; once `send` was invoked the only honest answers
   * are the owner's own result or `unknown`. One request is outstanding per
   * channel, and each attempt consumes this channel's next monotonic number even
   * if it is refused or times out, so no request number is ever reused.
   */
  #submitReviewSettings<Outcome>(
    kind: ReviewSettingsRequestKind,
    request: unknown,
    options: PeerReviewSettingsSendOptions | undefined,
  ): Promise<PeerReviewSettingsResult<Outcome>> {
    if (this.#controlRefusalReason() !== null) {
      return Promise.resolve({ kind: "not-sent", reason: "not-ready" });
    }
    if (!this.#reviewSettingsSupported()) {
      return Promise.resolve({ kind: "not-sent", reason: "capability-unsupported" });
    }
    if (typeof request !== "object" || request === null || Array.isArray(request)) {
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    const record = request as Record<string, unknown>;
    if (!isRosterBridgeIdentifier(record.hostRunId, this.#bounds)) {
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    const hostRunId = record.hostRunId;
    if (!this.#reviewSettingsRunCurrent(hostRunId)) {
      return Promise.resolve({ kind: "not-sent", reason: "target-unavailable" });
    }
    if (this.#pendingReviewSettings !== null) {
      return Promise.resolve({ kind: "not-sent", reason: "busy" });
    }
    if (this.#reviewSettingsSequence >= Number.MAX_SAFE_INTEGER) {
      return Promise.resolve({ kind: "not-sent", reason: "limit" });
    }
    let payloadChunks: readonly Buffer[] = [];
    let payloadBytes = 0;
    let payloadSha256 = REVIEW_SETTINGS_EMPTY_SHA256;
    if (kind === "save") {
      if (!(record.payload instanceof Uint8Array)) {
        return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
      }
      // Refuse an over-limit value before copying or fragmenting it. A tiny
      // negotiated frame size can make one fragment one byte, so this check is
      // what keeps a rejected save from becoming unbounded allocation work.
      if (record.payload.length > reviewSettingsPayloadLimit(this.#bounds.maxFrameBytes)) {
        return Promise.resolve({ kind: "not-sent", reason: "limit" });
      }
      const payload = Uint8Array.from(record.payload);
      // The envelope is only validated as a bounded UTF-8 JSON value; no field is
      // read here, and the owner's independent data layer interprets it later.
      if (!isReviewSettingsJsonPayload(payload)) {
        return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
      }
      const envelope = encodeReviewSettingsEnvelope(payload, this.#bounds.maxFrameBytes);
      if (envelope === null) return Promise.resolve({ kind: "not-sent", reason: "limit" });
      payloadChunks = envelope.chunks;
      payloadBytes = envelope.bytes;
      payloadSha256 = envelope.sha256;
    } else if (Object.prototype.hasOwnProperty.call(record, "payload")) {
      // A load carries no request payload at all; a supplied one is never ignored
      // or silently forwarded as a save.
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    const sequence = this.#reviewSettingsSequence + 1;
    // The request ID is the canonical decimal sequence on this lane, so a
    // higher sequence can never reopen a retired ID or contradict an earlier
    // answer for that ID.
    const requestId = String(sequence);
    const begin: RosterBridgeReviewSettingsFrame = kind === "load"
      ? {
        type: "review_settings_begin",
        requestId,
        hostRunId,
        operation: "load",
        sequence,
        bytes: 0,
        sha256: REVIEW_SETTINGS_EMPTY_SHA256,
      }
      : {
        type: "review_settings_begin",
        requestId,
        hostRunId,
        operation: "save",
        sequence,
        bytes: payloadBytes,
        sha256: payloadSha256,
      };
    try {
      // The announcement alone must fit the lane before the attempt consumes a
      // request number or arms a deadline.
      encodeRosterBridgeFrame(begin, this.#bounds);
    } catch {
      return Promise.resolve({ kind: "not-sent", reason: "invalid-request" });
    }
    this.#reviewSettingsSequence = sequence;
    const outcome = deferred<PeerReviewSettingsResult<Outcome>>();
    const pending: PendingReviewSettings = {
      requestId,
      kind,
      hostRunId,
      settle: (result) => outcome.resolve(result as unknown as PeerReviewSettingsResult<Outcome>),
      timer: null,
      deadlineAt: 0,
      submitted: false,
      saveEndSubmitted: false,
      assembly: null,
    };
    this.#pendingReviewSettings = pending;
    this.#armReviewSettingsDeadline(pending, this.#bounds.createResultTimeoutMs);
    const stillCurrent = options?.stillCurrent;
    const lifetime = (): ViewerSendRefusal | null => {
      if (this.#stopRequested || this.#state === "detached" || this.#state === "failed") return "not-ready";
      if (this.#pendingReviewSettings !== pending) return "not-ready";
      if (Date.now() > pending.deadlineAt) return "not-ready";
      if (!this.#reviewSettingsRunCurrent(pending.hostRunId)) return "target-unavailable";
      return null;
    };
    const gate: ViewerSendGate = () => {
      const before = lifetime();
      if (before !== null) return { allow: false, reason: before };
      if (stillCurrent !== undefined) {
        try {
          if (stillCurrent() !== true) return { allow: false, reason: "target-unavailable" };
        } catch {
          return { allow: false, reason: "target-unavailable" };
        }
        // The caller's fence is arbitrary code: re-prove this side's own facts.
        const after = lifetime();
        if (after !== null) return { allow: false, reason: after };
      }
      return { allow: true };
    };
    void (async () => {
      const send = async (frame: RosterBridgeReviewSettingsFrame): Promise<boolean> => {
        const written = await this.#queueSend(frame, gate, () => {
          pending.submitted = true;
          if (frame.type === "review_settings_end") pending.saveEndSubmitted = true;
        });
        if (written.ok) return true;
        this.#settleReviewSettings(
          pending,
          written.sent || pending.submitted
            ? { kind: "unknown" }
            : { kind: "not-sent", reason: written.reason },
        );
        return false;
      };
      if (!await send(begin)) return;
      if (kind === "load") return;
      let index = 0;
      for (const part of payloadChunks) {
        if (!await send({
          type: "review_settings_chunk",
          requestId,
          index: index++,
          data: part.toString("base64"),
        })) return;
      }
      await send({ type: "review_settings_end", requestId, chunks: index });
    })().catch(() => this.#settleReviewSettingsUnobserved(pending));
    return outcome.promise;
  }

  #armReviewSettingsDeadline(pending: PendingReviewSettings, ms: number): void {
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.deadlineAt = Date.now() + ms;
    pending.timer = this.#arm(null, ms, () => {
      pending.timer = null;
      // Requester patience only: the owner's operation is not cancelled, and
      // nothing is re-sent, replayed, or reconnected on its behalf.
      this.#settleReviewSettingsUnobserved(pending);
    });
  }

  /** Settle the one pending request exactly once and release its timer/assembly. */
  #settleReviewSettings(pending: PendingReviewSettings, result: PeerReviewSettingsAnyResult): void {
    if (this.#pendingReviewSettings !== pending) return;
    this.#pendingReviewSettings = null;
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.assembly = null;
    pending.settle(result);
  }

  /**
   * Settle a request whose last observable event was not a peer answer. Before
   * any frame reached the transport boundary this is positive proof nothing was
   * submitted; after that boundary the only honest answer is unknown.
   */
  #settleReviewSettingsUnobserved(pending: PendingReviewSettings): void {
    this.#settleReviewSettings(pending, pending.submitted
      ? { kind: "unknown" }
      : { kind: "not-sent", reason: "not-ready" });
  }

  /** Lost channels, stops, and subscription ends are never replayed. */
  #settleAllReviewSettings(): void {
    const pending = this.#pendingReviewSettings;
    if (pending !== null) this.#settleReviewSettingsUnobserved(pending);
  }

  /** The live subscription ended: its run is no longer observed on this side. */
  #endReviewSettingsObservation(): void {
    this.#settleAllReviewSettings();
    this.#setReviewSettingsPolicy(undefined);
  }

  #setReviewSettingsPolicy(policy: OwnerReviewSettingsPolicyState | undefined): void {
    const previous = this.#reviewSettingsPolicy;
    if (previous === policy) return;
    if (previous !== undefined
      && policy !== undefined
      && previous.hostRunId === policy.hostRunId
      && previous.enabled === policy.enabled) return;
    this.#reviewSettingsPolicy = policy;
    const listener = this.#onReviewSettingsPolicy;
    if (listener === undefined) return;
    try {
      listener(policy);
    } catch {
      // A presentation callback is never load-bearing.
    }
  }

  /** The pending request this frame answers, if it is still in its lifetime. */
  #reviewSettingsTarget(requestId: string): PendingReviewSettings | null {
    const pending = this.#pendingReviewSettings;
    // A reply that arrives before this request reached the transport boundary
    // cannot be an answer to it.
    if (pending === null || !pending.submitted || pending.requestId !== requestId) return null;
    if (Date.now() > pending.deadlineAt) {
      this.#settleReviewSettingsUnobserved(pending);
      return null;
    }
    return pending;
  }

  /** Incoherent data for this side's own pending request fails closed. */
  #reviewSettingsViolation(pending: PendingReviewSettings): void {
    this.#settleReviewSettings(pending, { kind: "unknown" });
    this.#protocolFailure();
  }

  #onReviewSettingsFrame(frame: RosterBridgeReviewSettingsFrame): void {
    if (frame.type === "review_settings_policy") {
      // A description for a run this side does not currently observe is stale
      // and is dropped; it can never become the current description.
      if (!this.#reviewSettingsRunCurrent(frame.hostRunId)) return;
      this.#setReviewSettingsPolicy(Object.freeze({
        hostRunId: frame.hostRunId,
        enabled: frame.enabled,
      }));
      return;
    }
    const pending = this.#reviewSettingsTarget(frame.requestId);
    if (pending === null) return;
    switch (frame.type) {
      case "review_settings_result":
        if (frame.outcome.kind === "accepted" && (pending.kind === "load" || !pending.saveEndSubmitted)) {
          // A successful load is carried by its payload transfer only, and a
          // save acceptance cannot predate the save end reaching the transport.
          this.#reviewSettingsViolation(pending);
          return;
        }
        if (frame.outcome.kind === "refused") {
          this.#settleReviewSettings(pending, {
            kind: "owner-result",
            outcome: { kind: "refused", reason: frame.outcome.reason },
          });
          return;
        }
        this.#settleReviewSettings(pending, {
          kind: "owner-result",
          // The protocol already copied and froze the bounded receipt; carry it
          // so a confirmed save can report exactly what it auto-disabled.
          outcome: frame.outcome.kind === "accepted" && frame.outcome.receipt !== undefined
            ? { kind: "accepted", receipt: frame.outcome.receipt }
            : { kind: frame.outcome.kind },
        });
        return;
      case "review_settings_payload_begin":
        this.#onReviewSettingsPayloadBegin(pending, frame);
        return;
      case "review_settings_payload_chunk":
        this.#onReviewSettingsPayloadChunk(pending, frame);
        return;
      case "review_settings_payload_end":
        this.#onReviewSettingsPayloadEnd(pending, frame);
        return;
      default:
        return;
    }
  }

  #onReviewSettingsPayloadBegin(
    pending: PendingReviewSettings,
    frame: Extract<RosterBridgeReviewSettingsFrame, { type: "review_settings_payload_begin" }>,
  ): void {
    if (pending.kind !== "load"
      || pending.assembly !== null
      || frame.hostRunId !== pending.hostRunId
      || frame.bytes > reviewSettingsPayloadLimit(this.#bounds.maxFrameBytes)) {
      this.#reviewSettingsViolation(pending);
      return;
    }
    const assembly = ReviewSettingsPayloadAssembler.begin(frame.bytes, frame.sha256);
    if (assembly === null) {
      this.#reviewSettingsViolation(pending);
      return;
    }
    pending.assembly = assembly;
    this.#armReviewSettingsDeadline(pending, this.#bounds.transferIdleTimeoutMs);
  }

  #onReviewSettingsPayloadChunk(
    pending: PendingReviewSettings,
    frame: Extract<RosterBridgeReviewSettingsFrame, { type: "review_settings_payload_chunk" }>,
  ): void {
    const assembly = pending.assembly;
    if (pending.kind !== "load" || assembly === null || !assembly.add(frame.index, frame.data)) {
      this.#reviewSettingsViolation(pending);
      return;
    }
    this.#armReviewSettingsDeadline(pending, this.#bounds.transferIdleTimeoutMs);
  }

  #onReviewSettingsPayloadEnd(
    pending: PendingReviewSettings,
    frame: Extract<RosterBridgeReviewSettingsFrame, { type: "review_settings_payload_end" }>,
  ): void {
    const assembly = pending.assembly;
    if (pending.kind !== "load" || assembly === null) {
      this.#reviewSettingsViolation(pending);
      return;
    }
    const payload = assembly.complete(frame.chunks);
    if (payload === null || !isReviewSettingsJsonPayload(payload)) {
      this.#reviewSettingsViolation(pending);
      return;
    }
    this.#settleReviewSettings(pending, {
      kind: "owner-result",
      outcome: { kind: "loaded", payload },
    });
  }

  stop(): Promise<void> {
    if (this.#stopPromise !== null) return this.#stopPromise;
    // Recorded synchronously: a resync already waiting on a retirement cannot
    // start another subscription once stop has been requested.
    this.#stopRequested = true;
    // Every outstanding close settles honestly as unknown before any await: a
    // stopped viewer cannot observe an owner's answer, and nothing is replayed.
    this.#settleAllCloses();
    this.#settleAllCreates();
    this.#settleAllRenames();
    this.#settleAllNativeRenames();
    this.#settleAllSaved();
    this.#setSavedPolicy(undefined);
    this.#settleAllReviewSettings();
    this.#setReviewSettingsPolicy(undefined);
    const wasAwaitingAck = this.#state === "awaiting_ack";
    this.#stopPromise = this.#awaitRetirement()
      .then(() => this.#beginRetirement("graceful", undefined, "stopped"))
      .then(() => {
        // Evaluated after the retirement settles: transport loss or a fail-closed
        // close can happen while stop is waiting, and that terminal reason survives.
        // A later stop is local bookkeeping, not a clean unsubscribe.
        const alreadyDetached = this.#state === "detached";
        this.#detachNow();
        this.#state = "detached";
        this.#diagnostic("viewer_stopped");
        // Last-observed rows stay visible as explicitly not current. Stopping ends
        // metadata delivery; it never clears the roster to empty or idle.
        if (!alreadyDetached) {
          if (this.#projection.revision !== null) this.#setProjection({ state: "stale", reason: "stopped" });
          else this.#setProjection({ state: "empty", reason: "stopped" });
        }
        const pending = this.#firstSnapshot;
        this.#firstSnapshot = null;
        pending?.reject(new RosterBridgeViewerError("stopped"));
        // A hello that never received its acknowledgement has to settle here: the
        // handler is detached, so nothing else will ever resolve or reject it, and
        // every operation chained to it would wait forever on a stopped viewer.
        if (wasAwaitingAck) this.#rejectHello(new RosterBridgeViewerError("stopped"));
      });
    return this.#stopPromise;
  }

  /** The single reason this viewer cannot start a subscription, or null. */
  #refusal(): RosterBridgeViewerError | null {
    if (this.#stopRequested || this.#state === "detached") return new RosterBridgeViewerError("stopped");
    if (this.#state === "failed") return new RosterBridgeViewerError("refused");
    return null;
  }

  /** Join the outstanding retirement, if any. Never rejects. */
  #awaitRetirement(): Promise<void> {
    return this.#retirement ?? Promise.resolve();
  }

  /** The hello settles exactly once: ack, refusal, timeout, loss, and stop share it. */
  #resolveHello(): void {
    if (this.#helloSettled) return;
    this.#helloSettled = true;
    this.#helloDeferred.resolve();
  }

  #rejectHello(error: RosterBridgeViewerError): void {
    if (this.#helloSettled) return;
    this.#helloSettled = true;
    this.#helloDeferred.reject(error);
  }

  #startSubscription(): Promise<RosterBridgeProjection> {
    const refusal = this.#refusal();
    if (refusal !== null) return Promise.reject(refusal);
    if (this.#state !== "ready") return Promise.reject(new RosterBridgeViewerError("not-ready"));
    const subscriptionId = randomUUID();
    this.#subscriptionId = subscriptionId;
    this.#subscribedAt = performance.now();
    // A fresh subscription is the only boundary at which another owner run may be
    // adopted; the pin is set by the first accepted snapshot of this subscription.
    this.#subscriptionRun = null;
    this.#transfer = null;
    this.#state = "subscribed";
    const outcome = deferred<RosterBridgeProjection>();
    this.#firstSnapshot = outcome;
    if (this.#projection.revision === null) this.#setProjection({ state: "empty", reason: "subscribing", subscriptionId });
    this.#armStartTimer();
    this.#diagnostic("subscribed");
    void this.#sendControl({ type: "subscribe", subscriptionId }).catch(() => {
      if (this.#subscriptionId !== subscriptionId) return;
      this.#abandonSubscription("transfer-failed", new RosterBridgeViewerError("send-failed"));
    });
    return outcome.promise;
  }

  /**
   * Retire the live subscription: discard any staged transfer, tell the owner
   * which subscription to release, and wait (bounded) for its confirmation.
   *
   * Concurrent callers join the one outstanding retirement rather than replacing
   * its acknowledgement or timer, and the retiring identifier stays remembered
   * until then, so snapshot frames the owner had already admitted before the
   * unsubscribe are discarded as noise instead of failing the channel.
   *
   * `graceful` is an explicit stop or resync. `local-failure` is a transfer this
   * side gave up on: the owner is told, and if it never confirms, the channel is
   * closed rather than reused for a subscription it would refuse. A
   * `owner-confirmed` end needs no notice at all.
   */
  #beginRetirement(
    kind: "graceful" | "local-failure" | "owner-confirmed",
    failure: RosterBridgeViewerError | undefined,
    reason: RosterBridgeStalenessReason,
  ): Promise<void> {
    // Whatever path ends the subscription, its run is no longer observed here.
    this.#endSavedObservation();
    this.#endReviewSettingsObservation();
    if (this.#retirement !== null) return this.#retirement;
    if (this.#state !== "subscribed" || this.#subscriptionId === null) {
      this.#transfer = null;
      this.#clearTransferTimers();
      if (this.#state !== "detached") this.#markNotCurrent(reason);
      return Promise.resolve();
    }
    const subscriptionId = this.#subscriptionId;
    this.#subscriptionId = null;
    this.#subscriptionRun = null;
    this.#transfer = null;
    this.#clearTransferTimers();
    this.#state = "ready";
    // The snapshot of a subscription being retired stops being authoritative the
    // moment the retirement starts, not when its acknowledgement arrives: the
    // window in between must never be presented as current.
    this.#markNotCurrent(reason);
    const pending = this.#firstSnapshot;
    this.#firstSnapshot = null;
    pending?.reject(failure ?? new RosterBridgeViewerError("stopped"));
    if (kind === "owner-confirmed") {
      // The owner ended this subscription itself: nothing to notify and nothing to
      // wait for, so a later explicit resync may start immediately.
      this.#diagnostic("unsubscribed");
      return Promise.resolve();
    }
    this.#retiringId = subscriptionId;
    // No retirement is trusted without the owner's confirmation, whichever path
    // started it: an unacknowledged one ends the channel rather than being reused.
    this.#retirementFailClosed = true;
    const ack = deferred<void>();
    this.#retirement = ack.promise;
    this.#retirementAck = ack;
    this.#retirementTimer = this.#arm(null, this.#bounds.stopAckTimeoutMs, () => {
      this.#retirementTimer = null;
      this.#completeRetirement(false);
    });
    void this.#sendControl({ type: "unsubscribe", subscriptionId }).catch(() => {
      this.#completeRetirement(false);
    });
    return ack.promise;
  }

  #completeRetirement(acknowledged: boolean): void {
    if (this.#retirement === null) return;
    const failClosed = this.#retirementFailClosed;
    this.#retiringId = null;
    this.#retirementFailClosed = false;
    this.#clearRetirementTimer();
    const ack = this.#retirementAck;
    this.#retirementAck = null;
    this.#retirement = null;
    if (acknowledged) this.#diagnostic("unsubscribed");
    // The barrier settles before anything else so no waiter can be stranded by a
    // later teardown or fail-closed close.
    ack?.resolve();
    if (this.#state === "ready" && this.#subscriptionId === null && !acknowledged) {
      // Without a confirmation this side cannot claim a clean stop: report the loss
      // of certainty rather than a stop the owner never acknowledged, and never an
      // empty roster.
      this.#markNotCurrent("channel-closed");
    }
    if (!acknowledged && failClosed) {
      // The owner was never told this subscription is gone, so reusing the channel
      // could collide with a watch it still considers live. End the metadata
      // session through the channel's bounded API instead of resuming, and let the
      // projection report transport loss rather than a clean stop it never saw.
      this.#detachHandler();
      if (this.#state === "ready" || this.#state === "subscribed") this.#state = "detached";
      void this.#channel.close().catch(() => undefined);
    }
  }

  #onMessage(bytes: Buffer): void {
    if (this.#state === "detached") return;
    let frame: RosterBridgeFrame;
    try {
      frame = decodeRosterBridgeFrame(bytes, this.#bounds);
    } catch {
      this.#protocolFailure();
      return;
    }
    try {
      this.#handle(frame);
    } catch {
      this.#protocolFailure();
    }
  }

  #handle(frame: RosterBridgeFrame): void {
    switch (frame.type) {
      case "hello_ack":
        this.#onHelloAck(frame);
        return;
      case "snapshot_begin":
        this.#onSnapshotBegin(frame);
        return;
      case "snapshot_page":
        this.#onSnapshotPage(frame);
        return;
      case "snapshot_observation":
        this.#onSnapshotObservation(frame);
        return;
      case "snapshot_end":
        this.#onSnapshotEnd(frame);
        return;
      case "unsubscribed":
        if (this.#retiringId !== null && frame.subscriptionId === this.#retiringId) {
          this.#completeRetirement(true);
        }
        return;
      case "error":
        this.#onOwnerError(frame.code, frame.subscriptionId);
        return;
      case "close_result":
        this.#onCloseResult(frame);
        return;
      case "recover_result":
        this.#settleRecover(frame.requestId, { kind: "owner-result", facts: frame.outcome });
        return;
      case "spawn_result":
        if (!this.supportsSessionSpawn) { this.#protocolFailure(); return; }
        this.#onCreateResult(frame);
        return;
      case "create_result":
        this.#onCreateResult(frame);
        return;
      case "create_native_result":
        if (!this.supportsNative) {
          // Never acknowledged for this channel: outside the negotiated protocol.
          this.#protocolFailure();
          return;
        }
        this.#onCreateResult(frame);
        return;
      case "rename_result":
        if (!this.supportsRename) this.#protocolFailure();
        else this.#onRenameResult(frame);
        return;
      case "rename_native_result":
        if (!this.supportsNativeName) {
          // Never acknowledged for this channel: outside the negotiated protocol.
          this.#protocolFailure();
          return;
        }
        this.#onNativeRenameResult(frame);
        return;
      case "saved_window_result":
      case "saved_window_begin":
      case "saved_window_page":
      case "saved_window_fragment":
      case "saved_window_end":
      case "saved_resume_result":
      case "saved_delete_result":
      case "saved_policy":
        if (!this.#savedSupported()) {
          // Never acknowledged for this channel: outside the negotiated protocol.
          this.#protocolFailure();
          return;
        }
        this.#onSavedFrame(frame);
        return;
      case "review_settings_result":
      case "review_settings_payload_begin":
      case "review_settings_payload_chunk":
      case "review_settings_payload_end":
      case "review_settings_policy":
        if (!this.#reviewSettingsSupported()) {
          // Never acknowledged for this channel: outside the negotiated protocol.
          this.#protocolFailure();
          return;
        }
        this.#onReviewSettingsFrame(frame);
        return;
      default:
        // The viewer sends hello, subscribe, unsubscribe, close, create, and
        // errors; receiving one of those (or any other frame) means the peer is
        // not speaking this protocol.
        this.#protocolFailure();
    }
  }

  #onHelloAck(frame: Extract<RosterBridgeFrame, { type: "hello_ack" }>): void {
    if (this.#state !== "awaiting_ack") {
      this.#protocolFailure();
      return;
    }
    this.#clearHandshakeTimer();
    const verdict = reviewRosterBridgeHelloAck(frame, {
      capabilities: this.#offeredCapabilities, minor: this.#offeredMinor,
    });
    if (!verdict.ok) {
      this.#diagnostic("hello_refused");
      this.#state = "failed";
      this.#setProjection({ state: "stale", reason: "handshake-refused" });
      this.#helloDeferred.reject(new RosterBridgeViewerError("refused"));
      return;
    }
    this.#state = "ready";
    this.#diagnostic("hello_accepted");
    // The acknowledgement's capability set is what this channel may ever assume.
    // Nothing is enabled by it beyond protocol support, and it is never widened.
    this.#capabilities = Object.freeze([
      ...verdict.capabilities,
      ...((verdict.minor & ROSTER_BRIDGE_RECOVER_MINOR) !== 0 ? [ROSTER_BRIDGE_RECOVER_CAPABILITY] : []),
      ...((verdict.minor & ROSTER_BRIDGE_CALLBACK_PAUSE_MINOR) !== 0 ? [ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY] : []),
      ...((verdict.minor & ROSTER_BRIDGE_HOST_OBSERVATION_MINOR) !== 0
        ? [ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY]
        : []),
    ]);
    this.#resolveHello();
  }

  /**
   * Frames for a subscription being retired are retirement noise: the owner may
   * have admitted them before its unsubscribe arrived. They are discarded, never
   * treated as a protocol violation, and never published.
   */
  #isRetiringNoise(subscriptionId: string): boolean {
    return this.#retiringId !== null && subscriptionId === this.#retiringId;
  }

  #onSnapshotBegin(frame: Extract<RosterBridgeFrame, { type: "snapshot_begin" }>): void {
    if (this.#isRetiringNoise(frame.subscriptionId)) return;
    if (this.#state !== "subscribed" || frame.subscriptionId !== this.#subscriptionId) return;
    if (this.#transfer !== null) {
      this.#protocolFailure();
      return;
    }
    const verdict = this.#acceptsCandidate(frame.hostRunId, frame.revision);
    if (!verdict.ok) {
      this.#diagnostic("snapshot_rejected");
      this.#abandonSubscription(verdict.reason, new RosterBridgeViewerError("transfer-failed"));
      return;
    }
    this.#subscriptionRun = frame.hostRunId;
    this.#transfer = {
      transferId: frame.transferId,
      startedAt: performance.now(),
      hostRunId: frame.hostRunId,
      revision: frame.revision,
      totalRows: frame.totalRows,
      pageCount: frame.pageCount,
      rows: [],
      ids: new Set<string>(),
      pageIndex: 0,
      bytes: 0,
      observationParts: [],
      observationComplete: false,
    };
    this.#armIdleTimer();
  }

  #onSnapshotPage(frame: Extract<RosterBridgeFrame, { type: "snapshot_page" }>): void {
    const transfer = this.#transfer;
    if (this.#isRetiringNoise(frame.subscriptionId)) return;
    if (this.#state !== "subscribed" || frame.subscriptionId !== this.#subscriptionId) return;
    if (!this.supportsNativeName && frame.rows.some((row) => row.nativeNameSelection !== undefined)) {
      this.#protocolFailure();
      return;
    }
    if (!this.supportsNative) {
      for (const row of frame.rows) {
        if (row.backend !== undefined) {
          // A typed backend identity on a channel that never negotiated the native
          // lane is an extension this side did not agree to, not a fact to drop on
          // the floor: the whole subscription fails closed before ANY of this page
          // is staged, so an unnegotiated owner cannot widen the row schema. A
          // legacy page without the key is unaffected.
          this.#protocolFailure();
          return;
        }
      }
    }
    if (!this.supportsRecover && frame.rows.some((row) => row.recovery !== undefined)) {
      this.#protocolFailure();
      return;
    }
    if (!this.supportsCallbackHealth) {
      for (const row of frame.rows) {
        if (row.callbackDelivery !== undefined) {
          // #822: the same rule as the typed backend above. A callback-delivery
          // state on a channel that never acknowledged the callback-health lane is
          // an extension this side did not agree to: the subscription fails closed
          // before ANY of this page is staged.
          this.#protocolFailure();
          return;
        }
      }
    }
    if (!this.supportsCallbackPause && frame.rows.some((row) => row.callbackDelivery?.state === "paused")) {
      // #1060: a state this channel never agreed to is refused the same way.
      this.#protocolFailure();
      return;
    }
    if (transfer === null
      || frame.transferId !== transfer.transferId
      || transfer.observationParts.length > 0
      || frame.pageIndex !== transfer.pageIndex
      || frame.pageIndex >= transfer.pageCount) {
      // Out-of-order, duplicated, or foreign-transfer pages cannot be applied to
      // an atomic snapshot, so the whole transfer fails instead of landing
      // partially.
      this.#protocolFailure();
      return;
    }
    let bytes = transfer.bytes;
    const rows = [...transfer.rows];
    const ids = new Set(transfer.ids);
    for (const row of frame.rows) {
      if (rows.length >= transfer.totalRows || ids.has(row.id)) {
        this.#protocolFailure();
        return;
      }
      ids.add(row.id);
      bytes += Buffer.byteLength(JSON.stringify(row), "utf8");
      if (bytes > this.#bounds.maxSnapshotBytes) {
        transfer.bytes = bytes;
        this.#abandonSubscription("transfer-failed", new RosterBridgeViewerError("transfer-failed"));
        return;
      }
      rows.push(row);
    }
    transfer.rows = rows;
    transfer.ids = ids;
    transfer.bytes = bytes;
    transfer.pageIndex += 1;
    this.#armIdleTimer();
  }

  #onSnapshotObservation(frame: Extract<RosterBridgeFrame, { type: "snapshot_observation" }>): void {
    const transfer = this.#transfer;
    if (this.#isRetiringNoise(frame.subscriptionId)) return;
    if (this.#state !== "subscribed" || frame.subscriptionId !== this.#subscriptionId) return;
    if (!this.supportsHostObservation || transfer === null
      || frame.transferId !== transfer.transferId
      || transfer.observationComplete
      || frame.partIndex !== transfer.observationParts.length) {
      // An unnegotiated, duplicated, reordered, or foreign-transfer fragment is
      // never allowed to become a partial owner observation.
      this.#protocolFailure();
      return;
    }
    const data = Buffer.from(frame.data, "base64");
    const bytes = transfer.bytes + data.length;
    if (bytes > this.#bounds.maxSnapshotBytes) {
      transfer.bytes = bytes;
      this.#abandonSubscription("transfer-failed", new RosterBridgeViewerError("transfer-failed"));
      return;
    }
    transfer.observationParts.push(data);
    transfer.observationComplete = frame.last;
    transfer.bytes = bytes;
    this.#armIdleTimer();
  }

  #onSnapshotEnd(frame: Extract<RosterBridgeFrame, { type: "snapshot_end" }>): void {
    const transfer = this.#transfer;
    if (this.#isRetiringNoise(frame.subscriptionId)) return;
    if (this.#state !== "subscribed" || frame.subscriptionId !== this.#subscriptionId) return;
    if (!this.supportsNative && frame.nativeCliTargets !== undefined) {
      // Same rule as a typed row above: a native catalog arriving without the
      // negotiated lane is refused as a protocol violation rather than silently
      // ignored, so an unnegotiated peer can never test whether this side adopted
      // an extension it never offered.
      this.#protocolFailure();
      return;
    }
    if (!this.supportsHostObservation && frame.hostObservation !== undefined) {
      this.#protocolFailure();
      return;
    }
    if (transfer === null || frame.transferId !== transfer.transferId) {
      this.#protocolFailure();
      return;
    }
    if (frame.hostObservation !== undefined && transfer.observationParts.length > 0) {
      this.#protocolFailure();
      return;
    }
    if (transfer.observationParts.length > 0 && !transfer.observationComplete) {
      this.#diagnostic("snapshot_rejected");
      this.#abandonSubscription("transfer-failed", new RosterBridgeViewerError("transfer-failed"));
      return;
    }
    if (frame.revision !== transfer.revision
      || frame.totalRows !== transfer.totalRows
      || transfer.pageIndex !== transfer.pageCount
      || transfer.rows.length !== transfer.totalRows) {
      // An incomplete or inconsistent transfer never becomes current: the staged
      // rows are discarded rather than published as a partial roster.
      this.#diagnostic("snapshot_rejected");
      this.#abandonSubscription("transfer-failed", new RosterBridgeViewerError("transfer-failed"));
      return;
    }

    let hostObservation: HostObservation | null = null;
    if (frame.hostObservation !== undefined) {
      hostObservation = frame.hostObservation;
      const bytes = transfer.bytes + Buffer.byteLength(JSON.stringify(hostObservation), "utf8");
      if (bytes > this.#bounds.maxSnapshotBytes) {
        transfer.bytes = bytes;
        this.#abandonSubscription("transfer-failed", new RosterBridgeViewerError("transfer-failed"));
        return;
      }
      transfer.bytes = bytes;
    } else if (transfer.observationParts.length > 0) {
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(transfer.observationParts));
        hostObservation = parseHostObservation(JSON.parse(text)) ?? null;
        if (hostObservation === null) throw new Error("invalid observation");
      } catch {
        this.#protocolFailure();
        return;
      }
    }

    const subscriptionId = this.#subscriptionId;
    const rows = Object.freeze([...transfer.rows]);
    this.#transfer = null;
    this.#clearTransferTimers();
    const first = this.#lastComplete?.subscriptionId !== subscriptionId;
    const durationMs = performance.now() - transfer.startedAt;
    logApplicationEvent({
      event: "network.roster", outcome: "received", ...this.#rosterIds(transfer),
      ...propagationLevel(first, rows.length !== this.#projection.rows.length),
      entries: rows.length, bytes: transfer.bytes, durationMs,
      ...(first ? { waitMs: transfer.startedAt - this.#subscribedAt } : {}),
    });
    this.#lastComplete = { hostRunId: transfer.hostRunId, revision: transfer.revision, subscriptionId };
    // Native targets and the observation commit here and nowhere else: both
    // belong to these exact rows, this run, and this revision. An unnegotiated
    // channel already failed closed above, so a snapshot that carried neither
    // honestly publishes null instead of keeping the previous choices alive.
    const advertised = this.supportsNative && frame.nativeCliTargets !== undefined
      ? Object.freeze([...frame.nativeCliTargets])
      : null;
    this.#setProjection({
      state: "current",
      rows,
      hostRunId: transfer.hostRunId,
      revision: transfer.revision,
      subscriptionId,
      nativeCliTargets: advertised,
      hostObservation,
      reason: null,
    });
    this.#diagnostic("snapshot_published", rows.length);
    const pending = this.#firstSnapshot;
    this.#firstSnapshot = null;
    pending?.resolve(this.#projection);
  }

  #onOwnerError(code: RosterBridgeErrorCode, subscriptionId: string | undefined): void {
    if (this.#retiringId !== null && subscriptionId === this.#retiringId) {
      // The owner answered about the subscription being retired. That is its
      // confirmation, and it must not be dropped for no longer matching a live
      // subscription the viewer has already given up.
      this.#diagnostic("owner_error");
      this.#completeRetirement(true);
      return;
    }
    if (subscriptionId !== undefined && subscriptionId !== this.#subscriptionId) return;
    const reason = wireCodeToReason(code);
    this.#diagnostic("owner_error");
    if (this.#state === "awaiting_ack") {
      this.#clearHandshakeTimer();
      this.#state = "failed";
      this.#setProjection({ state: "stale", reason: "handshake-refused" });
      this.#rejectHello(new RosterBridgeViewerError("refused"));
      return;
    }
    if (this.#state === "subscribed") {
      // The owner ended the subscription on its own side and retired its watch, so
      // no unsubscribe is owed for it and no barrier blocks a later resync.
      this.#abandonSubscription(reason, new RosterBridgeViewerError(wireCodeToViewerError(code)), "owner-confirmed",
        ownerFailureReason(code));
      return;
    }
    if (this.#projection.revision !== null) this.#setProjection({ state: "stale", reason });
  }

  /**
   * End the live subscription locally, discarding any partial transfer. Metadata
   * only: sessions are never stopped. A locally forced end still names the
   * subscription to the owner and gates any replacement on that confirmation,
   * because forgetting the identifier would leave the owner's watch running and
   * make the next subscription a second one it must refuse.
   */
  #abandonSubscription(
    reason: RosterBridgeStalenessReason,
    error: RosterBridgeViewerError,
    kind: "local-failure" | "owner-confirmed" = "local-failure",
    // A timeout or failed write is more specific than the projection's own reason.
    observed: NetworkEventReason = error.code === "timeout" || error.code === "send-failed"
      ? viewerFailureReason(error.code) : stalenessReason(reason),
  ): void {
    if (this.#state === "subscribed") {
      const transfer = this.#transfer;
      logApplicationEvent({
        event: "network.roster", level: "warn", outcome: "failed", reason: observed, ...this.#rosterIds(transfer),
        durationMs: performance.now() - (transfer?.startedAt ?? this.#subscribedAt),
        ...(transfer === null ? {} : {
          entries: transfer.rows.length, omitted: transfer.totalRows - transfer.rows.length,
          bytes: transfer.bytes, limitBytes: this.#bounds.maxSnapshotBytes,
        }),
      });
    }
    void this.#beginRetirement(kind, error, reason);
    if (this.#state === "subscribed") this.#state = "ready";
  }

  /** The owner logs the same transfer, subscription, run, and revision for what it sent. */
  #rosterIds(transfer: PartialTransfer | null) {
    return {
      ownerId: this.#channel.peerKey.keyId, parentId: this.#subscriptionId ?? undefined,
      ...(transfer === null ? {} : {
        correlationId: transfer.transferId, hostRunId: transfer.hostRunId, revision: transfer.revision,
      }),
    };
  }

  /** Keep the last rows and say plainly that they are no longer authoritative. */
  #markNotCurrent(reason: RosterBridgeStalenessReason): void {
    if (this.#projection.revision === null) this.#setProjection({ state: "empty", reason, subscriptionId: null });
    else this.#setProjection({ state: "stale", reason, subscriptionId: null });
  }

  #protocolFailure(): void {
    if (this.#state === "detached") return;
    this.#diagnostic("protocol_violation");
    void this.#sendControl({ type: "error", code: "bad_frame" }).catch(() => undefined);
    this.#abandonSubscription("protocol-violation", new RosterBridgeViewerError("protocol-violation"));
    if (this.#state === "awaiting_ack") {
      this.#clearHandshakeTimer();
      this.#state = "failed";
      this.#setProjection({ state: "stale", reason: "protocol-violation" });
      this.#rejectHello(new RosterBridgeViewerError("protocol-violation"));
    }
    // Closing the channel through its existing bounded API is what makes an
    // unfixable protocol failure observable even when the error frame above
    // could not be written.
    void this.#channel.close().catch(() => undefined);
  }

  #onChannelClosed(): void {
    if (this.#state === "detached") return;
    this.#clearTransferTimers();
    this.#clearHandshakeTimer();
    // Transport loss is the owner's answer for any retirement still outstanding:
    // the barrier settles so every waiting subscribe, resync, or stop settles too.
    this.#settleRetirement();
    // A lost channel never answers an outstanding close: no outcome is
    // established, and nothing is replayed or guessed at.
    this.#settleAllCloses();
    this.#settleAllCreates();
    this.#settleAllRenames();
    this.#settleAllNativeRenames();
    this.#settleAllSaved();
    this.#setSavedPolicy(undefined);
    this.#settleAllReviewSettings();
    this.#setReviewSettingsPolicy(undefined);
    this.#transfer = null;
    this.#subscriptionId = null;
    this.#subscriptionRun = null;
    this.#detachHandler();
    // Rows are retained as explicitly not current: a lost channel is never an
    // empty roster.
    if (this.#projection.revision === null) this.#setProjection({ state: "empty", reason: "channel-closed" });
    else this.#setProjection({ state: "stale", reason: "channel-closed" });
    this.#state = "detached";
    const pending = this.#firstSnapshot;
    this.#firstSnapshot = null;
    pending?.reject(new RosterBridgeViewerError("channel-closed"));
    this.#rejectHello(new RosterBridgeViewerError("channel-closed"));
  }

  /** Release any outstanding retirement barrier without implying confirmation. */
  #settleRetirement(): void {
    this.#clearRetirementTimer();
    const ack = this.#retirementAck;
    this.#retirementAck = null;
    this.#retirement = null;
    this.#retiringId = null;
    this.#retirementFailClosed = false;
    ack?.resolve();
  }

  #setProjection(update: {
    readonly state: RosterBridgeProjectionState;
    readonly reason: RosterBridgeStalenessReason | null;
    readonly rows?: readonly RemoteSessionMetadata[];
    readonly hostRunId?: string | null;
    readonly revision?: number | null;
    readonly subscriptionId?: string | null;
    readonly nativeCliTargets?: readonly RemoteNativeCliTarget[] | null;
    readonly hostObservation?: HostObservation | null;
  }): void {
    const previous = this.#projection;
    const next = Object.freeze({
      state: update.state,
      rows: update.rows ?? previous.rows,
      hostRunId: update.hostRunId ?? previous.hostRunId,
      revision: update.revision ?? previous.revision,
      subscriptionId: update.subscriptionId === undefined ? previous.subscriptionId : update.subscriptionId,
      // A native catalog belongs to one live complete observation. It ends in the
      // same update that ends that observation, so a current projection without one
      // always means the owner advertised none. Last-observed rows may stay.
      nativeCliTargets: update.state !== "current" ? null
        : update.nativeCliTargets === undefined ? previous.nativeCliTargets : update.nativeCliTargets,
      // The observation is scoped to the same complete snapshot as the rows and
      // native catalog. A stale/empty update clears it; a current update that
      // omitted it means the owner reported no observation for this snapshot.
      hostObservation: update.state !== "current" ? null
        : update.hostObservation === undefined ? previous.hostObservation ?? null : update.hostObservation,
      reason: update.reason,
    });
    this.#projection = next;
    for (const listener of [...this.#listeners]) {
      try {
        listener(next);
      } catch {
        // A presentation callback is never load-bearing for the projection.
      }
    }
  }

  /**
   * Freshness rule for a candidate snapshot.
   *
   * The owner run is pinned for the lifetime of one subscription: another run
   * arriving mid-subscription is refused rather than adopted, because accepting it
   * would let a peer present a stale run as current and step around the regression
   * guard below. Only a fresh subscription adopts another run, which is exactly the
   * boundary an explicit resync creates.
   *
   * Within one run, a later snapshot of the same subscription must be strictly
   * newer, while a snapshot published to a fresh subscription may carry the same
   * revision: an explicit resync recovers freshness without requiring an owner
   * mutation. A lower revision is a regression and is refused.
   */
  #acceptsCandidate(
    hostRunId: string,
    revision: number,
  ): { readonly ok: true; readonly reason: null } | { readonly ok: false; readonly reason: RosterBridgeStalenessReason } {
    if (this.#subscriptionRun !== null && hostRunId !== this.#subscriptionRun) {
      return { ok: false, reason: "run-changed" };
    }
    const last = this.#lastComplete;
    if (last === null) return { ok: true, reason: null };
    if (hostRunId !== last.hostRunId) {
      // Reachable only on a subscription that has not pinned a run yet, that is,
      // after a fresh subscribe or resync.
      return { ok: true, reason: null };
    }
    if (this.#subscriptionId !== last.subscriptionId) {
      return revision >= last.revision
        ? { ok: true, reason: null }
        : { ok: false, reason: "revision-regression" };
    }
    return revision > last.revision
      ? { ok: true, reason: null }
      : { ok: false, reason: "revision-regression" };
  }

  #sendControl(frame: RosterBridgeFrame): Promise<void> {
    return this.#queueSend(frame).then((outcome) => {
      if (outcome.ok) return;
      throw new RosterBridgeViewerError("send-failed");
    });
  }

  /**
   * One ordered control write, reported honestly: `ok` means the bytes were
   * admitted to the socket (never that the peer acted on them), and a failure says
   * whether `channel.send` was actually invoked, because that is the boundary
   * between "positively not submitted" and "acceptance cannot be excluded".
   *
   * `gate` is evaluated inside the write that is about to call `channel.send`, so
   * a request whose own lifetime ended while it was queued is discarded instead
   * of being delivered late.
   */
  #queueSend(
    frame: RosterBridgeFrame,
    gate?: ViewerSendGate,
    onSubmit?: () => void,
  ): Promise<ViewerSendOutcome> {
    if (this.#state === "detached") {
      return Promise.resolve<ViewerSendOutcome>({ ok: false, sent: false, reason: "not-ready" });
    }
    if (this.#queuedSends >= MAX_QUEUED_VIEWER_SENDS) {
      // Control traffic is tiny and sequential by design; a backlog means the
      // channel is not draining, so nothing further is queued.
      this.#diagnostic("send_failed");
      return Promise.resolve<ViewerSendOutcome>({ ok: false, sent: false, reason: "not-ready" });
    }
    this.#queuedSends += 1;
    const write = (): Promise<ViewerSendOutcome> => {
      if (this.#state === "detached") {
        // A write that has not started by the time this viewer detached is never
        // submitted, so its caller can honestly report a pre-submission refusal.
        return Promise.resolve<ViewerSendOutcome>({ ok: false, sent: false, reason: "not-ready" });
      }
      if (gate !== undefined) {
        const decision = gate();
        if (!decision.allow) {
          this.#diagnostic("send_failed");
          return Promise.resolve<ViewerSendOutcome>({ ok: false, sent: false, reason: decision.reason });
        }
      }
      let bytes: Buffer;
      try {
        bytes = encodeRosterBridgeFrame(frame, this.#bounds);
      } catch {
        this.#diagnostic("send_failed");
        return Promise.resolve<ViewerSendOutcome>({ ok: false, sent: false, reason: "not-ready" });
      }
      let written: Promise<void>;
      try {
        // The exact transport boundary: this marker is set after every gate and
        // encoding check and immediately before the write is actually invoked.
        onSubmit?.();
        written = this.#channel.send(bytes);
      } catch {
        // The write was invoked even though it refused immediately; a conservative
        // caller must not claim the bytes were never offered to the transport.
        this.#diagnostic("send_failed");
        return Promise.resolve<ViewerSendOutcome>({ ok: false, sent: true });
      }
      // Resolution means the bytes were admitted to the socket, nothing more.
      return written.then<ViewerSendOutcome, ViewerSendOutcome>(
        () => ({ ok: true }),
        () => {
          this.#diagnostic("send_failed");
          return { ok: false, sent: true };
        },
      );
    };
    const result = this.#sendTail.then(write, write);
    this.#sendTail = result.then(() => undefined, () => undefined);
    const release = (): void => {
      this.#queuedSends = Math.max(0, this.#queuedSends - 1);
    };
    void result.then(release, release);
    return result;
  }

  #arm(current: NodeJS.Timeout | null, ms: number, onElapsed: () => void): NodeJS.Timeout {
    if (current !== null) clearTimeout(current);
    const timer = setTimeout(onElapsed, ms);
    timer.unref?.();
    return timer;
  }

  #armStartTimer(): void {
    this.#startTimer = this.#arm(this.#startTimer, this.#bounds.snapshotStartTimeoutMs, () => {
      this.#startTimer = null;
      if (this.#state !== "subscribed" || this.#transfer !== null) return;
      this.#diagnostic("snapshot_rejected");
      this.#abandonSubscription("transfer-failed", new RosterBridgeViewerError("timeout"));
    });
  }

  #armIdleTimer(): void {
    this.#idleTimer = this.#arm(this.#idleTimer, this.#bounds.transferIdleTimeoutMs, () => {
      this.#idleTimer = null;
      if (this.#state !== "subscribed" || this.#transfer === null) return;
      this.#diagnostic("snapshot_rejected");
      // A stalled partial transfer is discarded whole; rows staged so far are
      // never published.
      this.#abandonSubscription("transfer-failed", new RosterBridgeViewerError("timeout"));
    });
  }

  #clearTransferTimers(): void {
    if (this.#startTimer !== null) {
      clearTimeout(this.#startTimer);
      this.#startTimer = null;
    }
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  #clearHandshakeTimer(): void {
    if (this.#handshakeTimer === null) return;
    clearTimeout(this.#handshakeTimer);
    this.#handshakeTimer = null;
  }

  #clearRetirementTimer(): void {
    if (this.#retirementTimer === null) return;
    clearTimeout(this.#retirementTimer);
    this.#retirementTimer = null;
  }

  #detachHandler(): void {
    const detach = this.#detach;
    this.#detach = null;
    if (detach === null) return;
    try {
      detach();
    } catch {
      // Detaching is best effort.
    }
  }

  #detachNow(): void {
    this.#clearTransferTimers();
    this.#clearHandshakeTimer();
    // No barrier may outlive the handler: whoever is waiting has to settle.
    this.#settleRetirement();
    // Nor may a close: a detached viewer observes no owner answer.
    this.#settleAllCloses();
    this.#settleAllCreates();
    this.#settleAllRenames();
    this.#settleAllNativeRenames();
    this.#settleAllSaved();
    this.#setSavedPolicy(undefined);
    this.#settleAllReviewSettings();
    this.#setReviewSettingsPolicy(undefined);
    this.#detachHandler();
  }
}

/**
 * Attach a roster metadata viewer to one authenticated channel. The owner's
 * exact verified identity is available on the returned viewer so a caller can key
 * its own display state by identity rather than by any name seen on the wire.
 * Nothing is sent beyond the hello until {@link RosterBridgeViewer.subscribe} or
 * {@link RosterBridgeViewer.resync} is called, and
 * {@link RosterBridgeViewer.stop} releases the handler, timers, and partial
 * transfer references.
 */
export function attachRosterBridgeViewer(options: RosterBridgeViewerOptions): RosterBridgeViewer {
  if (options === null || typeof options !== "object") throw new TypeError("roster metadata viewer requires options");
  if (options.channel === null || typeof options.channel !== "object" || typeof options.channel.onMessage !== "function") {
    throw new TypeError("roster metadata viewer requires a peer byte channel");
  }
  const bounds = resolveRosterBridgeBounds(options.bounds);
  let diagnosticsEnabled = true;
  const diagnostic = (code: RosterBridgeViewerDiagnosticCode, rowCount?: number): void => {
    if (!diagnosticsEnabled || options.onDiagnostic === undefined) return;
    try {
      options.onDiagnostic({
        code,
        role: "viewer",
        ...(rowCount === undefined ? {} : { rowCount }),
      });
    } catch {
      diagnosticsEnabled = false;
    }
  };
  return new ViewerBinding(options, bounds, diagnostic);
}
