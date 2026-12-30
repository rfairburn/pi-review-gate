/**
 * Owner side of the authenticated roster metadata channel (issue #478).
 *
 * This module turns one already-authenticated {@link PeerByteChannel} into a
 * metadata-only view of the host's authoritative inventory. It is constructed
 * explicitly by the host process and is never imported by the extension entry
 * point, the session host, the sidebar, instances, or the owning-host service:
 * importing this file creates no socket, listener, timer, store, or subscription,
 * and an idle host stays idle.
 *
 * Authority stays exactly where it was. The only owner capability used here is
 * the injected service's read-only inventory watch over the one manager, so this
 * module holds no rows of its own, is never a second roster, and never starts,
 * stops, writes, resizes, or closes a session from that watch. The optional
 * close provider is a SEPARATE injected callback supplied by the owner's Main
 * process, which already owns the only manager, roster, and row-removal path:
 * this bridge only forwards one request to it and reports its fixed facts back.
 * The optional create provider is the same kind of separate injected callback:
 * it is handed one exact owner run and one canonical workspace plus a minimal
 * re-proof, and this bridge only forwards the request and reports the fixed facts
 * back. Neither provider is wrapped or emulated here, and neither needs a selected
 * or displayed row, a viewer, a native conversation tuple, or a local prompt.
 * Stopping a subscription, fencing a channel, or losing the transport changes
 * metadata delivery only; it never cancels, rolls back, or reports an exit for a
 * close or a create the owner already accepted, and it never claims such an
 * operation exited because this binding is gone.
 *
 * Identity is the exact `channel.peerKey` proved by the live TLS handshake. A
 * friendly label and any key claimed in a frame are display data, never
 * identity, and are never compared as authority. The owner authorizer is a
 * trusted synchronous callback over that exact key and is evaluated when a
 * request is handled and again immediately before every protected write,
 * including a page or end frame queued earlier. `false` and a thrown exception
 * both mean authorization is unavailable. Refusal fences further metadata on
 * that channel and ends its subscription; it does not add a new
 * channel-revocation policy, and the transport's existing revoke behavior is
 * unchanged.
 *
 * Every update is one complete authoritative snapshot, never a delta, so a
 * revision jump is normal and only a same-run regression is invalid. One
 * transfer is in flight per channel and at most one newer snapshot is retained
 * as pending newest-wins work, which bounds change pressure without claiming to
 * replicate an event history. A source change that lands while the watch is
 * being installed is retained and delivered after the install snapshot instead
 * of overwriting it.
 *
 * Rows may additionally carry the owner's already-durable roster slot as
 * optional presentation metadata (#477). This bridge neither stores nor derives
 * that slot: it comes from the source snapshot's own rows, which the owning-host
 * service reads live from the host's roster authority, and it is projected only
 * on a channel that acknowledged the roster-slot capability. Nothing about it
 * changes row identity, selection, subscription, or action routing.
 *
 * A resolved `send()` means the bytes were admitted to the socket, not that the
 * peer received them, and a write admitted before a stop cannot be recalled.
 * Nothing here claims remote receipt. Every asynchronous send is owned, because
 * the transport only catches synchronous handler throws. A write belonging to a
 * cancelled transfer still resumes the work that replaced it once it settles,
 * because that write is what was holding the channel's single send slot. A control
 * write that fails outright is treated as an abort the peer never saw: the binding
 * retires its inventory watch, stops answering the channel, and closes it through the
 * channel's own bounded API, so a viewer can never be left presenting a retired
 * snapshot as current because its terminal frame was unwritable.
 *
 * The optional Saved catalog exchange is a THIRD injected owner capability: a
 * view factory plus a live delete-exposure policy callback, supplied together or
 * not at all. This binding creates at most ONE ephemeral view, lazily, after the
 * first authorized Saved request, and disposes it when the binding finishes; it
 * keeps no catalog registry, history, or queue of its own. Every Saved request is
 * admitted only on the exact proved peer key with the current receiving grant,
 * for the EXACT owner run of this binding's live subscription (an empty roster is
 * fine; no row, selection, focus, or native tuple is needed), and with a fresh
 * value of the channel's shared monotonic Saved sequence. One Saved operation is
 * pending per channel: a newer read may supersede an older read, while a resume
 * or delete is never superseded, cancelled, or replayed. EVERY Saved write —
 * window frames, the accepted operation's fixed result, refusals, and policy
 * publications — takes the roster's single send slot, and the Saved family
 * alternates fairly with roster frames. While the slot is held, Saved control
 * work is bounded: one accepted result, one waiting refusal (further refusals are
 * dropped), and one coalesced policy publication read live at dispatch. Delete is
 * admitted only while the live policy says it is exposed. The provider's guard
 * repeats independent authorization, not that preference decision; completed
 * deletion is reported truthfully under the still-current transport and run
 * authorization.
 *
 * The optional Review-settings exchange is a fourth injected owner capability: a
 * single load/save provider plus the owner's live remote-configuration opt-in
 * callback, supplied together or not at all. This binding stores no settings
 * value, reads no configuration, and interprets no envelope field: it carries
 * one bounded UTF-8 JSON payload in each direction and nothing more. The
 * capability is acknowledged only when both callbacks exist, and every load and
 * every save independently re-reads the live opt-in, the exact current owner
 * run, and the exact proved peer's current receiving grant before the provider
 * is reached and again before any reply is written. One request is outstanding
 * per channel; a fresh per-binding sequence number is required, and duplicate or
 * stale requests never reach the provider. Save payloads are assembled only
 * from an exact ordered begin/chunk/end transfer of matching bytes and SHA-256,
 * and incomplete or mismatched assembly is discarded rather than dispatched.
 * The provider's reusable guard lets later owner work re-prove the same live
 * facts; it is never a lease and never persistence. The described
 * `review_settings_policy` frame is owner-run-scoped and read live at dispatch;
 * it is never authority.
 */

import { createHash, randomUUID, type Hash } from "node:crypto";
import type {
  OwningHostInventorySnapshot,
  OwningHostInventoryWatch,
  OwningHostService,
} from "../owning-host-service";
import { logApplicationEvent, type ApplicationEvent } from "../application-events";
import type { PeerByteChannel } from "./channel";
import type { PeerKey } from "./identity";
import { ownerFailureReason, propagationLevel } from "./network-events";
import {
  isOwnerCloseFacts,
  type OwnerCloseFacts,
  type OwnerCloseHandler,
  type OwnerCloseRequest,
} from "./peer-close";
import { isOwnerRecoverFacts, type OwnerRecoverFacts, type OwnerRecoverHandler } from "./peer-recover";
import {
  copyOwnerCreateFacts,
  type OwnerCreateFacts,
  type OwnerCreateHandler,
  type OwnerSessionSpawnHandler,
  type OwnerSessionSpawnRequest,
  captureOwnerSessionSpawn,
  type OwnerCreateRequest,
  copyRemoteNativeCliTargets,
  findRemoteNativeCliTarget,
  type OwnerNativeCliTargetSource,
  type OwnerNativeCreateHandler,
  type OwnerNativeCreateRequest,
  type RemoteNativeCliTarget,
} from "./peer-create";
import {
  isOwnerCodexRenameFacts,
  isOwnerCodexRenameRowStillCurrent,
  isOwnerRenameFacts,
  type OwnerCodexRenameFacts,
  type OwnerCodexRenameHandler,
  type OwnerCodexRenameRequest,
  type OwnerRenameFacts,
  type OwnerRenameHandler,
  type OwnerRenameRequest,
} from "./peer-rename";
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
import { isRemoteSessionMetadataError, toRemoteSessionMetadata, type RemoteSessionMetadata } from "./roster-metadata";
import { parseHostObservation, type HostObservation } from "../host-observation";
import type { NativeCliBackend } from "../session-backend";
import type { WorkspaceClone } from "../workspace-creation";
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
import {
  ROSTER_BRIDGE_CLOSE_CAPABILITY,
  ROSTER_BRIDGE_RECOVER_CAPABILITY,
  ROSTER_BRIDGE_CREATE_CAPABILITY,
  ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY,
  ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY,
  ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_LANES,
  ROSTER_BRIDGE_CREATE_WORKSPACE_LANES,
  ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY,
  ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY,
  type RosterBridgeSessionSpawnFrame,
  ROSTER_BRIDGE_NATIVE_AVAILABILITY_CAPABILITY,
  ROSTER_BRIDGE_NATIVE_CAPABILITY,
  ROSTER_BRIDGE_NATIVE_NAME_CAPABILITY,
  ROSTER_BRIDGE_NATIVE_STATUS_CAPABILITY,
  ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY,
  ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY,
  ROSTER_BRIDGE_CALLBACK_PAUSE_MINOR,
  ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY,
  ROSTER_BRIDGE_HOST_OBSERVATION_MINOR,
  ROSTER_BRIDGE_RENAME_CAPABILITY,
  ROSTER_BRIDGE_MAJOR,
  ROSTER_BRIDGE_MINOR,
  ROSTER_BRIDGE_RECOVER_MINOR,
  ROSTER_BRIDGE_REQUIRED_CAPABILITY,
  ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY,
  ROSTER_BRIDGE_ROSTER_SLOT_CAPABILITY,
  ROSTER_BRIDGE_SAVED_CAPABILITY,
  ROSTER_BRIDGE_SERVICE,
  buildRosterBridgeSavedWindowTransfer,
  buildRosterBridgeTransfer,
  decodeRosterBridgeFrame,
  encodeRosterBridgeFrame,
  isRosterBridgeProtocolError,
  negotiateRosterBridgeHello,
  resolveRosterBridgeBounds,
  rosterBridgeNativeCatalogMaxEntries,
  rosterBridgeWireCodeForFailure,
  type RosterBridgeBounds,
  type RosterBridgeCloseRequestFrame,
  type RosterBridgeRecoverRequestFrame,
  type RosterBridgeCreateRequestFrame,
  type RosterBridgeNativeCreateRequestFrame,
  type RosterBridgeNativeRenameRequestFrame,
  type RosterBridgeRenameRequestFrame,
  type RosterBridgeErrorCode,
  type RosterBridgeFrame,
  type RosterBridgeHelloFrame,
  type RosterBridgeSavedRequestFrame,
  type RosterBridgeReviewSettingsBeginFrame,
  type RosterBridgeReviewSettingsFrame,
} from "./roster-bridge-protocol";

/**
 * The only owner capability this bridge needs: the one manager's read-only live
 * inventory watch, which also carries the snapshot captured at installation.
 * No read loop, no polling, and no second listing path is ever used here.
 */
export type RosterBridgeInventorySource = Pick<OwningHostService, "watchInventory">;

/**
 * Trusted synchronous authorization decision for one exact verified peer key.
 * Return `true` to allow metadata; `false` or a thrown exception means no
 * metadata may be written. It is called on each request and before each
 * protected write, so a revocation takes effect before the next frame.
 */
export type RosterBridgeAuthorizer = (peerKey: PeerKey) => boolean;

/** Fixed diagnostic codes. Never a row, path, label, key, frame, or exception. */
export type RosterBridgeOwnerDiagnosticCode =
  | "hello_accepted"
  | "hello_refused"
  | "subscribed"
  | "unsubscribed"
  | "snapshot_published"
  | "snapshot_pending_replaced"
  | "snapshot_failed"
  | "authorization_refused"
  | "source_unavailable"
  | "run_changed"
  | "protocol_violation"
  | "send_failed"
  | "channel_closed"
  | "binding_stopped"
  | "close_accepted"
  | "close_refused"
  | "close_reply_dropped"
  | "recover_accepted"
  | "recover_refused"
  | "recover_reply_dropped"
  | "create_accepted"
  | "create_refused"
  | "create_reply_dropped"
  | "rename_reply_dropped"
  | "saved_accepted"
  | "saved_refused"
  | "saved_reply_dropped"
  | "saved_window_sent"
  | "saved_policy_sent"
  | "review_settings_accepted"
  | "review_settings_refused"
  | "review_settings_reply_dropped"
  | "review_settings_payload_sent"
  | "review_settings_policy_sent";

export interface RosterBridgeOwnerDiagnostic {
  readonly code: RosterBridgeOwnerDiagnosticCode;
  readonly role: "owner";
  readonly rows?: number;
  readonly pages?: number;
}

export type RosterBridgeOwnerDiagnosticSink = (event: RosterBridgeOwnerDiagnostic) => void;

export interface RosterBridgeHostOptions {
  /** The host's one authoritative inventory source (the owning-host service). */
  readonly inventory: RosterBridgeInventorySource;
  /** Required explicit policy: no authorizer means no metadata is ever written. */
  readonly authorizePeer: RosterBridgeAuthorizer;
  /**
   * The owner's ONE close provider, supplied by Main, which already owns the only
   * manager, roster, and row-removal path. Absent means this host never
   * acknowledges or accepts the Close capability and behaves exactly as a
   * metadata-only host does. Supplying it grants nothing by itself: every request
   * is reauthorized against the current proved peer key and directional
   * receiving grant before this handler can be reached.
   */
  readonly closeOwnedSession?: OwnerCloseHandler;
  /**
   * The owner's one exact-slot recovery provider (#922), under the same rules as
   * Close: absent means the capability is never acknowledged, and every request is
   * reauthorized before it is reached.
   */
  readonly recoverOwnedSession?: OwnerRecoverHandler;
  /**
   * The owner's ONE rowless create provider, supplied by Main, which already owns
   * the only manager, run identity, and launch path. Absent means this host never
   * acknowledges or accepts the create capability and behaves exactly as a
   * metadata-and-close host does. Supplying it grants nothing by itself: every
   * request is reauthorized against the current proved peer key and directional
   * receiving grant immediately before this handler is reached, and the handler is
   * handed a minimal re-proof for its own last-instant check.
   */
  readonly createOwnedSession?: OwnerCreateHandler;
  /** Optional exact prompted launch provider on the SAME create lane. Main owns
   * launcher selection/delivery and must explicitly refuse unsupported launches. */
  readonly spawnOwnedSession?: OwnerSessionSpawnHandler;
  /** Optional verified native rename provider; absence never acknowledges support. */
  readonly renameOwnedSession?: OwnerRenameHandler;
  /**
   * The owner's ONE native create provider, supplied by Main, which already owns
   * the only manager, run identity, and launch path (it will apply its own
   * existing `startSession({ workspace, backend, nativeCliTarget })` semantics).
   *
   * It is paired with {@link RosterBridgeHostOptions.nativeCliTargets}: supplying
   * exactly one of the two is refused at construction, and supplying neither keeps
   * this host byte-for-byte the metadata/close/create/rename/Saved host it was.
   * Supplying them grants nothing by itself: the native lane is acknowledged only
   * for a peer that offered it, and every request is reauthorized against the
   * current proved peer key and directional receiving grant immediately before the
   * handler is reached, with the handler handed the same minimal re-proof the Pi
   * create uses for its own last-instant check.
   */
  readonly nativeCreateOwnedSession?: OwnerNativeCreateHandler;
  /**
   * The owner's live native target catalog reader: the explicit list of targets
   * this host really advertises, read from its own existing configuration. It is
   * never stored, mirrored, polled, or cached by this bridge, and it is never
   * called to resolve or launch anything — only to state, and to re-prove, exactly
   * which owner targets exist right now. A throw or a malformed entry is a refusal
   * to advertise, never a partial catalog.
   *
   * It may answer synchronously or with a promise. An asynchronous answer is
   * awaited within the existing deadline of the operation it serves (the snapshot
   * start deadline for a publication, the create result deadline for a native
   * create), and the binding, subscription, run, and grant are re-proved after it
   * settles, so a late answer can never commit a snapshot for a retired scope or
   * launch a target for a replaced run.
   */
  readonly nativeCliTargets?: OwnerNativeCliTargetSource;
  /**
   * The owner's explicit declaration that {@link RosterBridgeHostOptions.nativeCliTargets}
   * performs a FRESH read-only launch probe on every read (#493). Only `true`
   * acknowledges {@link ROSTER_BRIDGE_NATIVE_AVAILABILITY_CAPABILITY}, and only beside
   * the native lane. Absent or `false` keeps the catalog configuration-only, which a
   * viewer describes as unknown availability.
   *
   * It is a description of the provider, never a permission, a grant, a target
   * state, or a reason to skip any re-proof; it changes nothing about which
   * targets are read, launched, or refused. `true` without the native pair, or any
   * non-boolean value, is refused at construction.
   */
  readonly nativeCliAvailability?: boolean;
  /**
   * OWNER side: a fresh, read-only machine observation supplied by Main. It is
   * sampled independently for every roster transfer, including an explicit
   * resync, and is never derived from a viewer or from native target state.
   * Absence keeps the legacy metadata lane unchanged; this option does not
   * require or imply a native create provider or target catalog.
   */
  readonly hostObservation?: (force?: boolean) => Promise<HostObservation>;
  /**
   * The owner's explicit declaration (#493) that EVERY creation provider supplied
   * here — {@link RosterBridgeHostOptions.createOwnedSession},
   * {@link RosterBridgeHostOptions.nativeCreateOwnedSession}, and
   * {@link RosterBridgeHostOptions.spawnOwnedSession} — honors the optional
   * `createWorkspace` request field. Only `true` acknowledges
   * {@link ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY}, and only beside at least one
   * creation lane acknowledged on the same channel. Absent or `false`: the
   * capability is never acknowledged and a `createWorkspace: true` request is a
   * protocol violation that reaches no provider. It is implementation support
   * only, never a permission or grant. A non-boolean value, or `true` without any
   * creation provider, is refused at construction.
   */
  readonly createWorkspaceSupported?: boolean;
  /** The blank or native New providers can report the fixed workspace-missing fact. */
  readonly createWorkspaceResultSupported?: boolean;
  /**
   * The owner's explicit declaration (#857) that EVERY creation provider supplied
   * here honors the exact nested `createWorkspace: { clone: { url, branch? } }`
   * request within its own fixed Git budget and may answer the fixed
   * `clone-failed` fact. Only `true` acknowledges
   * {@link ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY}, and only beside acknowledged
   * workspace creation. Absent or `false`: a clone request is a protocol violation
   * that reaches no provider and is never served as a plain or mkdir create. A
   * non-boolean value, or `true` without `createWorkspaceSupported: true`, is
   * refused at construction.
   */
  readonly cloneWorkspaceSupported?: boolean;
  /**
   * The exact-thread Codex provider, never the legacy host-caption handler.
   * The channel must negotiate it beside the native row/backend lane; the live
   * grant and latest observed selection are re-proved at every guard call.
   */
  readonly renameCodexOwnedSession?: OwnerCodexRenameHandler;
  /**
   * The owner's Saved catalog view factory, supplied by Main together with
   * {@link RosterBridgeHostOptions.remoteHistoryDeleteExposed}. Supplying exactly
   * one of the two is refused at construction; supplying neither keeps this host
   * byte-for-byte a metadata/close/create host that never acknowledges Saved.
   * The factory is called at most once per channel binding, lazily, after an
   * authorized Saved request.
   */
  readonly savedCatalogView?: OwnerSavedCatalogViewFactory;
  /**
   * The owner/server's LIVE remote-history delete exposure. It is read once at
   * admission of each delete/prepare, and for policy publication; `false`, a throw,
   * or any non-`true` value means no delete exposure or acceptance. There is no
   * permissive default here.
   */
  readonly remoteHistoryDeleteExposed?: OwnerRemoteHistoryDeletePolicy;
  /**
   * The owner's ONE Review-settings load/save provider, supplied together with
   * {@link RosterBridgeHostOptions.remoteReviewSettingsExposed}. Supplying
   * exactly one of the two is refused at construction; supplying neither keeps
   * this host a legacy lane that never acknowledges the exchange. The provider
   * receives only the operation, the exact owner run, the authenticated peer
   * from this bound channel, and (for save) the exact payload bytes. It is
   * never handed a settings key interpretation, and this bridge stores nothing.
   */
  readonly reviewSettingsProvider?: OwnerReviewSettingsHandler;
  /**
   * The owner's LIVE remote Review-settings opt-in. It is read once at each
   * load/save admission, before the provider is invoked, before every reply or
   * payload frame, and for the descriptive policy publication. `false`, a
   * throw, or any non-`true` value means disabled. It never grants a save by
   * itself and is never cached.
   */
  readonly remoteReviewSettingsExposed?: OwnerReviewSettingsPolicy;
  readonly bounds?: Partial<RosterBridgeBounds>;
  readonly onDiagnostic?: RosterBridgeOwnerDiagnosticSink;
}

/** The validated Saved provider pair, captured once at host construction. */
interface SavedProviders {
  readonly createView: OwnerSavedCatalogViewFactory;
  readonly deleteExposed: OwnerRemoteHistoryDeletePolicy;
}

/**
 * The validated native provider pair, captured once at host construction.
 * Both halves or neither: a create provider with no catalog (or a catalog with no
 * provider) is a partial configuration and is refused rather than defaulted.
 */
interface NativeProviders {
  readonly create: OwnerNativeCreateHandler;
  readonly targets: OwnerNativeCliTargetSource;
  /** The owner's explicit fresh-probe declaration; description only. */
  readonly probesAvailability: boolean;
}

/** The validated Review-settings provider pair, captured at host construction. */
interface ReviewSettingsProviders {
  readonly handle: OwnerReviewSettingsHandler;
  readonly exposed: OwnerReviewSettingsPolicy;
}

/** One attached channel. Stopping it ends metadata delivery and nothing else. */
export interface RosterBridgeChannelBinding {
  /** Exact verified peer identity of this channel. */
  readonly peerKey: PeerKey;
  /** Bounded display label from the certificate; never identity or authority. */
  readonly label: string | null;
  readonly subscriptionId: string | null;
  readonly subscribed: boolean;
  /** Cancel transfers, retire the source watch, and detach. Idempotent. */
  stop(): Promise<void>;
  /** Resolves once this binding is finished (stopped, fenced, or channel closed). */
  readonly closed: Promise<void>;
}

export interface RosterBridgeHost {
  /**
   * Attach one admitted application channel. Call this synchronously from
   * `onAppChannel`: the message handler is installed before this function
   * returns and the owner sends nothing until the viewer says hello.
   */
  attach(channel: PeerByteChannel): RosterBridgeChannelBinding;
  readonly activeBindingCount: number;
  readonly activeSubscriptionCount: number;
  /** Stop every binding's metadata delivery. Never closes a session. */
  stopAll(): Promise<void>;
  /**
   * Re-read the live delete policy and publish it to every existing binding that
   * negotiated Saved and has a current owner run. Description only: each new
   * delete/prepare is independently gated at owner admission. Optional so hosts
   * and test doubles without Saved remain representable.
   */
  notifySavedPolicy?(): void;
  /**
   * Re-read the live Review-settings opt-in and publish it to every existing
   * binding that negotiated the exchange and has a current owner run.
   * Description only: every new load/save independently re-reads the live
   * opt-in at admission and again before any reply.
   */
  notifyReviewSettingsPolicy?(): void;
}

/** What the one pending Saved operation on a channel is. */
type SavedOpKind = "read" | "resume" | "delete";

interface SavedOp {
  readonly kind: SavedOpKind;
  readonly frame: RosterBridgeSavedRequestFrame;
  /** Fires only when a newer read supersedes this read or the binding goes away. */
  readonly controller: AbortController | null;
}

/** One in-flight Saved window transfer sharing the roster's single send slot. */
interface SavedTransfer {
  readonly op: SavedOp;
  readonly hostRunId: string;
  readonly frames: readonly Buffer[];
  readonly rows: number;
  readonly pageCount: number;
  index: number;
}

/** The ONE owner Review-settings request on a channel. Never a queue or cache. */
interface ReviewSettingsOp {
  readonly kind: ReviewSettingsOperation;
  readonly requestId: string;
  readonly hostRunId: string;
  /** The exact subscription lifetime that admitted this operation. */
  readonly subscriptionGeneration: number;
}

/**
 * Bounded correlation for save requests whose begin was refused or whose
 * assembly was retired. Their already queued fragments must be discarded, not
 * treated as a protocol violation that fences the shared roster channel.
 */
const MAX_DISCARDED_REVIEW_SETTINGS_SAVES = 8;

/** One announced save payload being assembled; only its exact end dispatches. */
interface ReviewSettingsAssembly {
  readonly op: ReviewSettingsOp;
  readonly assembler: ReviewSettingsPayloadAssembler;
  timer: NodeJS.Timeout;
}

/** One in-flight owner load payload sharing the roster's single send slot. */
interface ReviewSettingsTransfer {
  readonly op: ReviewSettingsOp;
  readonly hostRunId: string;
  readonly frames: readonly Buffer[];
  index: number;
}

function isSavedRead(frame: RosterBridgeSavedRequestFrame): boolean {
  return frame.type === "saved_list_request"
    || frame.type === "saved_search_request"
    || frame.type === "saved_window_request";
}

type OwnerState = "awaiting_hello" | "ready" | "subscribed" | "finished";

interface InFlightTransfer {
  readonly frames: readonly Buffer[];
  readonly transferId: string;
  readonly hostRunId: string;
  readonly revision: number;
  readonly totalRows: number;
  readonly pageCount: number;
  readonly rowBytes: number;
  readonly startedAt: number;
  /** How long this observation waited before its transfer could start. */
  readonly waitMs: number;
  index: number;
}

/** Encoded rows only: what the snapshot byte budget and the viewer both count. */
function encodedRowBytes(rows: readonly RemoteSessionMetadata[]): number {
  return rows.reduce((total, row) => total + Buffer.byteLength(JSON.stringify(row), "utf8"), 0);
}

/** Size facts about a snapshot that could not be sent. */
type SnapshotFailureFacts = Pick<ApplicationEvent,
  "correlationId" | "revision" | "entries" | "limitEntries" | "bytes" | "limitBytes" | "durationMs">;

/**
 * The ONE create this channel owns, whichever lane asked for it.
 *
 * Both lanes report the same closed fact set, so the only per-lane facts are which
 * result frame answers and — for a native create — the exact advertised descriptor
 * to re-prove immediately before the provider is invoked. It is bookkeeping for
 * one operation, never a queue, history, or replay cache.
 */
interface InFlightCreate {
  readonly requestId: string;
  readonly hostRunId: string;
  readonly resultType: "create_result" | "create_native_result" | "spawn_result";
  /** Native only: the exact owner-advertised backend and target id this names. */
  readonly descriptor: { readonly backend: NativeCliBackend; readonly targetId: string } | null;
  /**
   * This request asked for a negotiated clone; only it may be answered
   * `clone-failed`. Set once at admission (for a prompted spawn, when its complete
   * payload is admitted) and never cleared.
   */
  clone?: true;
}

/** Optional facts must settle well before the viewer's snapshot-start deadline. */
const HOST_OBSERVATION_READ_TIMEOUT_MS = 3_000;

class OwnerBinding implements RosterBridgeChannelBinding {
  readonly peerKey: PeerKey;
  readonly label: string | null;

  readonly #channel: PeerByteChannel;
  readonly #options: RosterBridgeHostOptions;
  readonly #bounds: RosterBridgeBounds;
  readonly #diagnostic: (code: RosterBridgeOwnerDiagnosticCode, extra?: { rows?: number; pages?: number }) => void;
  readonly #closed: Promise<void>;
  #resolveClosed: () => void = () => undefined;
  #detach: (() => void) | null = null;
  #helloTimer: NodeJS.Timeout | null = null;
  #state: OwnerState = "awaiting_hello";
  #fenced = false;
  #fenceCode: RosterBridgeErrorCode = "bad_frame";
  /**
   * Optional capabilities acknowledged for this channel. The Close capability is
   * included only when the peer offered it AND this owner really holds its close
   * provider, and the create capability only when it really holds its create
   * provider, so a provider-less owner never widens anything.
   */
  #capabilities: readonly string[] = Object.freeze([]);
  /**
   * In-flight close requests by request id, plus the per-row fence that makes a
   * duplicate answerable without a second ladder. Both are bounded by the
   * existing roster row bound and are never an execution queue.
   */
  readonly #inflightCloses = new Set<string>();
  readonly #closeRows = new Set<string>();
  /** In-flight recoveries, request id to row id, bounded like the closes. */
  readonly #inflightRecoveries = new Map<string, string>();
  /**
   * The ONE in-flight create on this channel, plus this channel's monotonic
   * anti-replay high-water. They are two scalars, not a request history, replay
   * cache, queue, or authority registry: a sequence at or below the high-water is
   * refused before any provider is invoked, whether its request is still in flight
   * or already completed, and a second create while one is in flight is refused
   * rather than queued, evicted, or retargeted.
   *
   * The high-water is an ADMISSION fence only. It never invalidates an operation
   * this binding already accepted: a later request that advances or is refused on
   * that scalar neither cancels the earlier child nor drops its fixed result.
   */
  #inflightCreate: InFlightCreate | null = null;
  /** Only incomplete assembly is timed out; accepted provider work is never cancelled. */
  #spawnAssembly: {
    readonly inflight: InFlightCreate;
    readonly bytes: number;
    readonly sha256: string;
    readonly hash: Hash;
    readonly parts: Buffer[];
    received: number;
    timer: NodeJS.Timeout;
  } | null = null;
  #createSequence = 0;
  /** One operation and one anti-replay admission high-water, never a queue. */
  #inflightRename: { readonly requestId: string } | null = null;
  #renameSequence = 0;
  /**
   * The Codex lane's one operation and anti-replay high-water are separate from
   * Pi rename: neither lane can consume, replay, or invalidate the other's attempt.
   */
  #inflightNativeRename: { readonly requestId: string } | null = null;
  #nativeRenameSequence = 0;
  #nativeNameInventory: OwningHostInventorySnapshot | null = null;
  /** The validated Saved provider pair, or null when this host has none. */
  readonly #saved: SavedProviders | null;
  /**
   * The validated native provider pair, or null when this host has none. Like
   * Saved, both halves arrive together; neither grants anything by itself.
   */
  readonly #native: NativeProviders | null;
  /**
   * The channel's shared Saved anti-replay high-water. An ADMISSION fence only:
   * advancing it never cancels or drops an operation already accepted.
   */
  #savedSequence = 0;
  /** The ONE pending Saved operation on this channel, if any. Never a queue. */
  #savedOp: SavedOp | null = null;
  /** The one in-flight Saved window transfer, if any. */
  #savedTransfer: SavedTransfer | null = null;
  /** Fair interleaving: true when the Saved transfer has the next send-slot turn. */
  #savedTurn = false;
  /** This binding's ONE lazily created catalog view, disposed when it finishes. */
  #savedView: OwnerSavedCatalogView | null = null;
  #savedViewDisposed = false;
  /**
   * The bounded Saved control outbox. Every Saved write takes the roster's ONE
   * send slot, so nothing here is written while another frame is outstanding:
   * - `#savedResult`: the accepted operation's own fixed result (at most one,
   *   because the operation keeps the channel's one Saved slot until its result
   *   is handed to the transport);
   * - `#savedRefusal`: at most one pre-invocation refusal; further refusals while
   *   it waits are dropped (the requester learns `unknown` from its own deadline);
   * - `#savedPolicyDirty`: a coalesced policy publication, read fresh at dispatch.
   */
  #savedResult: {
    readonly op: SavedOp;
    readonly hostRunId: string;
    readonly requireRun: boolean;
    readonly bytes: Buffer;
  } | null = null;
  #savedRefusal: Buffer | null = null;
  #savedPolicyDirty = false;
  /** Bumped by each policy dispatch so a stale reentrant read never wins. */
  #policyGeneration = 0;
  /** The last policy description handed to the transport for the current run. */
  #policySent: { readonly hostRunId: string; readonly deleteExposed: boolean } | null = null;
  /** The validated Review-settings provider pair, or null when this host has none. */
  readonly #reviewSettings: ReviewSettingsProviders | null;
  /** This channel's monotonic Review-settings admission high-water. */
  #reviewSettingsSequence = 0;
  /** The ONE accepted Review-settings request, if any. Never a queue. */
  #reviewSettingsOp: ReviewSettingsOp | null = null;
  /**
   * Owner provider work may outlive reply state and subscription retirement.
   * It keeps this binding's single provider admission slot occupied until the
   * invocation actually settles, so repeated resyncs cannot accumulate work.
   */
  #reviewSettingsProviderActive = false;
  /** The one save payload being assembled, if any. */
  #reviewSettingsAssembly: ReviewSettingsAssembly | null = null;
  /** The one owner load payload transfer, if any. */
  #reviewSettingsTransfer: ReviewSettingsTransfer | null = null;
  /** The accepted operation's one fixed result waiting for the send slot. */
  #reviewSettingsResult: { readonly op: ReviewSettingsOp; readonly bytes: Buffer } | null = null;
  /** At most one pre-invocation refusal waiting for the send slot. */
  #reviewSettingsRefusal: Buffer | null = null;
  /** A coalesced Review-settings policy publication, read live at dispatch. */
  #reviewSettingsPolicyDirty = false;
  /** Bumped by each Review-settings policy dispatch so a stale read never wins. */
  #reviewSettingsPolicyGeneration = 0;
  /** The last opt-in description handed to the transport for the current run. */
  #reviewSettingsPolicySent: { readonly hostRunId: string; readonly enabled: boolean } | null = null;
  /** Bounded FIFO of save request ids whose continuations are now discarded. */
  readonly #discardedReviewSettingsSaves = new Set<string>();
  readonly #discardedReviewSettingsSaveOrder: string[] = [];
  /** Fair turn flag for the Review-settings family on the shared send slot. */
  #reviewSettingsTurn = false;
  /** Which auxiliary family wrote last, so neither can starve the other. */
  #auxiliaryLast: "saved" | "review-settings" | null = null;
  #installing = false;
  #installUnavailable = false;
  #subscriptionRun: string | null = null;
  #subscriptionId: string | null = null;
  // undefined until the first transfer, null when the optional read failed.
  #subscriptionObservation: HostObservation | null | undefined;
  // First subscriptions on separate channels share the source's coalescing
  // window. A later subscription after retirement is an explicit resync and
  // must bypass that window so its observation is fresh.
  #observationSubscriptionStarted = false;
  /**
   * Owner-local lifetime number of the live subscription: advanced when one is
   * installed AND when one retires, so two subscriptions of the same run (or a
   * viewer that reuses a subscription id) are never the same lifetime. A native
   * create is fenced to the exact lifetime that admitted it. A scalar, not a history.
   */
  #subscriptionGeneration = 0;
  #watch: OwningHostInventoryWatch | null = null;
  #transfer: InFlightTransfer | null = null;
  /**
   * The ONE snapshot whose native catalog is being read asynchronously, scoped to
   * the subscription and run it was started for. While it exists no other roster
   * transfer starts (newer observations wait as the single newest-wins pending
   * snapshot), and retiring the subscription clears it, so a probe that settles
   * afterwards can never commit a snapshot for a scope this binding left. It is a
   * marker for one read in progress, never a catalog cache.
   */
  #preparing: { readonly subscriptionId: string; readonly hostRunId: string } | null = null;
  #pending: OwningHostInventorySnapshot | null = null;
  #sending = false;
  #publishedRun: string | null = null;
  #publishedRevision = 0;
  #publishedRows = 0;
  /** When each owner snapshot reached this binding, so its real delay is measurable. */
  readonly #observedAt = new WeakMap<OwningHostInventorySnapshot, number>();
  #stopPromise: Promise<void> | null = null;
  #closeRequested = false;

  constructor(
    channel: PeerByteChannel,
    options: RosterBridgeHostOptions,
    bounds: RosterBridgeBounds,
    diagnostic: (code: RosterBridgeOwnerDiagnosticCode, extra?: { rows?: number; pages?: number }) => void,
    onFinished: () => void,
    saved: SavedProviders | null,
    native: NativeProviders | null,
    reviewSettings: ReviewSettingsProviders | null,
  ) {
    this.#channel = channel;
    this.#options = options;
    this.#saved = saved;
    this.#native = native;
    this.#reviewSettings = reviewSettings;
    this.#bounds = bounds;
    this.#diagnostic = diagnostic;
    this.peerKey = channel.peerKey;
    this.label = channel.label;
    this.#closed = new Promise<void>((resolve) => {
      this.#resolveClosed = resolve;
    });
    // The handler goes on first so no early frame can be missed, and the hello
    // guard is a finite deadline rather than an unbounded wait.
    this.#detach = channel.onMessage((bytes) => this.#onMessage(bytes));
    this.#helloTimer = setTimeout(() => {
      this.#helloTimer = null;
      if (this.#state !== "awaiting_hello") return;
      this.#diagnostic("hello_refused");
      this.#sendControl({ type: "error", code: "protocol_violation" });
      void this.#finish("hello_timeout");
    }, bounds.helloTimeoutMs);
    this.#helloTimer.unref?.();
    void channel.closed.then(() => {
      this.#diagnostic("channel_closed");
      void this.#finish("channel_closed");
      onFinished();
    }, () => {
      void this.#finish("channel_closed");
      onFinished();
    });
  }

  get subscriptionId(): string | null {
    return this.#subscriptionId;
  }

  get subscribed(): boolean {
    return this.#state === "subscribed";
  }

  get closed(): Promise<void> {
    return this.#closed;
  }

  stop(): Promise<void> {
    return this.#finish("stopped");
  }

  #onMessage(bytes: Buffer): void {
    // Synchronous by contract: every asynchronous step owns its own rejection,
    // because the transport only contains a throw from this handler.
    if (this.#state === "finished") return;
    let frame: RosterBridgeFrame;
    try {
      frame = decodeRosterBridgeFrame(bytes, this.#bounds);
    } catch {
      this.#violation();
      return;
    }
    try {
      this.#handle(frame);
    } catch {
      this.#violation();
    }
  }

  #handle(frame: RosterBridgeFrame): void {
    switch (frame.type) {
      case "hello":
        this.#onHello(frame);
        return;
      case "subscribe":
        this.#onSubscribe(frame.subscriptionId);
        return;
      case "unsubscribe":
        if (this.#state === "awaiting_hello" || this.#fenced) this.#refuse();
        else this.#onUnsubscribe(frame.subscriptionId);
        return;
      case "close_request":
        this.#onCloseRequest(frame);
        return;
      case "recover_request":
        this.#onRecoverRequest(frame);
        return;
      case "spawn_begin":
      case "spawn_chunk":
      case "spawn_end":
        this.#onSessionSpawnFrame(frame);
        return;
      case "create_request":
        this.#onCreateRequest(frame);
        return;
      case "create_native_request":
        this.#onNativeCreateRequest(frame);
        return;
      case "rename_request":
        this.#onRenameRequest(frame);
        return;
      case "rename_native_request":
        this.#onNativeRenameRequest(frame);
        return;
      case "saved_list_request":
      case "saved_search_request":
      case "saved_window_request":
      case "saved_resume_request":
      case "saved_delete_request":
        this.#onSavedRequest(frame);
        return;
      case "review_settings_begin":
        this.#onReviewSettingsBegin(frame);
        return;
      case "review_settings_chunk":
      case "review_settings_end":
        this.#onReviewSettingsContinuation(frame);
        return;
      default:
        // A frame this side did not ask for (its own ack, an unknown type, or a
        // second hello) is a protocol violation, answered once.
        this.#violation();
    }
  }

  #onHello(frame: RosterBridgeHelloFrame): void {
    if (this.#state !== "awaiting_hello") {
      this.#violation();
      return;
    }
    this.#clearHelloTimer();
    const decision = negotiateRosterBridgeHello(frame);
    if (!decision.ok) {
      this.#diagnostic("hello_refused");
      this.#sendControl({ type: "error", code: decision.code });
      this.#fence(decision.code);
      return;
    }
    if (!this.#authorized()) {
      this.#diagnostic("authorization_refused");
      this.#sendControl({ type: "error", code: "not_authorized" });
      this.#fence("not_authorized");
      return;
    }
    this.#state = "ready";
    this.#diagnostic("hello_accepted");
    // The acknowledgement carries no roster content. Nothing else is sent until
    // the viewer subscribes: the owner is never eager. It states the capability
    // set in force for this session: the required baseline this owner implements,
    // plus only the optional capabilities both sides offered AND this owner can
    // really honour. Negotiation can only narrow what either side assumes.
    const { acknowledged, recoverByMinor, pauseByMinor, observationByMinor } =
      this.#helloAcknowledgement(frame, decision);
    this.#capabilities = Object.freeze([
      ...acknowledged,
      ...(recoverByMinor ? [ROSTER_BRIDGE_RECOVER_CAPABILITY] : []),
      ...(pauseByMinor ? [ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY] : []),
      ...(observationByMinor ? [ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY] : []),
    ]);
    this.#sendControl({
      type: "hello_ack",
      service: ROSTER_BRIDGE_SERVICE,
      major: ROSTER_BRIDGE_MAJOR,
      minor: ROSTER_BRIDGE_MINOR | (recoverByMinor ? ROSTER_BRIDGE_RECOVER_MINOR : 0)
        | (pauseByMinor ? ROSTER_BRIDGE_CALLBACK_PAUSE_MINOR : 0)
        | (observationByMinor ? ROSTER_BRIDGE_HOST_OBSERVATION_MINOR : 0),
      capabilities: Object.freeze([ROSTER_BRIDGE_REQUIRED_CAPABILITY, ...acknowledged]),
    });
  }

  /**
   * What this owner acknowledges of an accepted hello: the optional capabilities to
   * name, in order, and the ones answered only through the minor. Policy only: it
   * sends nothing and changes no session state.
   */
  #helloAcknowledgement(
    frame: RosterBridgeHelloFrame,
    decision: { readonly capabilities: readonly string[] },
  ): {
    readonly acknowledged: readonly string[];
    readonly recoverByMinor: boolean;
    readonly pauseByMinor: boolean;
    readonly observationByMinor: boolean;
  } {
    const acknowledged = decision.capabilities.filter((capability) => {
      if (capability === ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY) {
        // Decided below, once the creation lanes it depends on are known.
        return false;
      }
      if (capability === ROSTER_BRIDGE_CLOSE_CAPABILITY) {
        return typeof this.#options.closeOwnedSession === "function";
      }
      if (capability === ROSTER_BRIDGE_RECOVER_CAPABILITY) {
        return typeof this.#options.recoverOwnedSession === "function";
      }
      if (capability === ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY) {
        return typeof this.#options.spawnOwnedSession === "function";
      }
      if (capability === ROSTER_BRIDGE_CREATE_CAPABILITY) {
        return typeof this.#options.createOwnedSession === "function";
      }
      if (capability === ROSTER_BRIDGE_NATIVE_CAPABILITY) {
        // Implementation support only, and the strictest of the trio: a real
        // injected native create provider AND an explicit target catalog reader,
        // both captured at construction. A host with no native launch capability
        // never widens anything, and acknowledging the lane states no authority,
        // no available target, and no permission for this peer.
        return this.#native !== null;
      }
      if (capability === ROSTER_BRIDGE_NATIVE_AVAILABILITY_CAPABILITY) {
        // Description of the native catalog only, so it exists only beside that
        // lane on this very channel, and only when the owner explicitly declared
        // that its provider freshly probes launchability. It never authorizes a
        // target and never relaxes the per-create re-read and re-proof.
        return this.#native !== null
          && this.#native.probesAvailability
          && decision.capabilities.includes(ROSTER_BRIDGE_NATIVE_CAPABILITY);
      }
      if (capability === ROSTER_BRIDGE_RENAME_CAPABILITY) {
        return typeof this.#options.renameOwnedSession === "function";
      }
      if (capability === ROSTER_BRIDGE_NATIVE_NAME_CAPABILITY) {
        return this.#native !== null
          && decision.capabilities.includes(ROSTER_BRIDGE_NATIVE_CAPABILITY)
          && typeof this.#options.renameCodexOwnedSession === "function";
      }
      if (capability === ROSTER_BRIDGE_SAVED_CAPABILITY) {
        // Implementation support only: a real view factory AND a live policy
        // callback. Delete exposure itself is decided per request, live.
        return this.#saved !== null;
      }
      if (capability === ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY) {
        // Implementation support only: a real load/save provider AND a live
        // opt-in callback. The live opt-in itself is re-read for every request.
        return this.#reviewSettings !== null;
      }
      if (capability === ROSTER_BRIDGE_ROSTER_SLOT_CAPABILITY) {
        // Presentation metadata only. This owner honours it by projecting the
        // slot its own roster authority already holds for a row, and by
        // honestly omitting the field for a row with no slot. It is never
        // authority, never a second identity, and never a routing target.
        return true;
      }
      if (capability === ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY) {
        // #822: display metadata only, and this owner can always honour it: a row
        // carries the state exactly while its callback channel is degraded or paused
        // and omits it otherwise. It grants nothing and states nothing about the viewer.
        return true;
      }
      if (capability === ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY) {
        // #1060: one more state of that same field, so never without it.
        return decision.capabilities.includes(ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY);
      }
      if (capability === ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY) {
        // Observation is independent of native support: a Pi-only owner can
        // honestly report its own machine facts when Main supplied the reader.
        return typeof this.#options.hostObservation === "function";
      }
      if (capability === ROSTER_BRIDGE_NATIVE_STATUS_CAPABILITY) {
        // Observation metadata only, and this owner can always honour it honestly:
        // a row carries a declaration exactly when its own observer made one, and a
        // row without one omits the field. Acknowledging it states no capability of
        // the viewer, no provider coverage, and no permission — and it never widens
        // a row that has nothing to say.
        return true;
      }
      return false;
    });
    // Destination workspace creation is implementation support honored on EVERY
    // creation lane this owner acknowledges, so it exists only with the owner's
    // explicit declaration and beside at least one lane actually acknowledged on
    // this channel. It never widens a lane and grants nothing.
    if (decision.capabilities.includes(ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY)
      && this.#options.createWorkspaceSupported === true
      && acknowledged.some((capability) => ROSTER_BRIDGE_CREATE_WORKSPACE_LANES.includes(capability))) {
      acknowledged.push(ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY);
    }
    // A clone rides the workspace-creation field, so it exists only beside that
    // acknowledgement (which itself required a creation lane) and with the owner's
    // own explicit clone declaration.
    if (decision.capabilities.includes(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY)
      && this.#options.cloneWorkspaceSupported === true
      && acknowledged.includes(ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY)) {
      acknowledged.push(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY);
    }
    if (decision.capabilities.includes(ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY)
      && this.#options.createWorkspaceResultSupported === true
      && acknowledged.some((capability) => ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_LANES.includes(capability))) {
      acknowledged.push(ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY);
    }
    // Recovery offered by the hello's minor is acknowledged the same way (#922).
    const recoverByMinor = (frame.minor & ROSTER_BRIDGE_RECOVER_MINOR) !== 0
      && !acknowledged.includes(ROSTER_BRIDGE_RECOVER_CAPABILITY)
      && typeof this.#options.recoverOwnedSession === "function";
    // A pause (#1060) is its own flag there, and never without the field it widens.
    const pauseByMinor = (frame.minor & ROSTER_BRIDGE_CALLBACK_PAUSE_MINOR) !== 0
      && !acknowledged.includes(ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY)
      && acknowledged.includes(ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY);
    // A minor-only observation offer needs recovery as its legacy carrier. A
    // named recovery acknowledgement is also sufficient for newer peers.
    const observationByMinor = (frame.minor & ROSTER_BRIDGE_HOST_OBSERVATION_MINOR) !== 0
      && !acknowledged.includes(ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY)
      && typeof this.#options.hostObservation === "function"
      && ((frame.minor & ROSTER_BRIDGE_RECOVER_MINOR) !== 0
        || acknowledged.includes(ROSTER_BRIDGE_RECOVER_CAPABILITY));
    return { acknowledged, recoverByMinor, pauseByMinor, observationByMinor };
  }

  #onSubscribe(subscriptionId: string): void {
    if (this.#state === "finished") return;
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    if (this.#state === "awaiting_hello") {
      this.#violation();
      return;
    }
    if (this.#state === "subscribed") {
      // One metadata subscription per channel; the viewer must stop the current
      // subscription before starting another.
      this.#sendControl({
        type: "error",
        code: "too_many_subscriptions",
        subscriptionId: this.#subscriptionId ?? undefined,
      });
      this.#diagnostic("protocol_violation");
      return;
    }
    if (!this.#authorized()) {
      this.#diagnostic("authorization_refused");
      this.#sendControl({ type: "error", code: "not_authorized" });
      this.#fence("not_authorized");
      return;
    }
    // The source can notify this listener before `watchInventory()` returns, with
    // a change newer than the snapshot it is about to hand back. That observation
    // is retained as pending work rather than dropped or allowed to overwrite the
    // install snapshot, which is delivered first.
    this.#installing = true;
    this.#installUnavailable = false;
    let watch: OwningHostInventoryWatch | undefined;
    try {
      watch = this.#options.inventory.watchInventory((snapshot) => this.#onInventory(snapshot));
    } catch {
      watch = undefined;
    } finally {
      this.#installing = false;
    }
    if (watch === undefined || this.#installUnavailable) {
      // Unobservable inventory is a terminal failure for this attempt, never an
      // empty or idle snapshot. A later explicit subscription may recover.
      if (watch !== undefined) {
        try {
          watch.unsubscribe();
        } catch {
          // Retirement is best effort.
        }
      }
      this.#pending = null;
      this.#diagnostic("source_unavailable");
      this.#sendControl({ type: "error", code: "unavailable" });
      this.#logFailure("unavailable", { parentId: subscriptionId });
      return;
    }
    this.#observedAt.set(watch.snapshot, performance.now());
    this.#watch = watch;
    this.#subscriptionId = subscriptionId;
    this.#subscriptionGeneration += 1;
    this.#subscriptionRun = watch.snapshot.hostRunId;
    if (this.#nativeNameNegotiated()) {
      const pending = this.#pending;
      this.#nativeNameInventory = pending !== null
        && (pending.hostRunId !== watch.snapshot.hostRunId || pending.revision > watch.snapshot.revision)
        ? pending : watch.snapshot;
    }
    this.#state = "subscribed";
    this.#publishedRun = null;
    this.#publishedRevision = 0;
    this.#diagnostic("subscribed");
    // The install snapshot goes first; anything retained during installation is
    // published afterwards as a newer complete snapshot.
    this.#beginTransfer(watch.snapshot);
    void this.#drain();
  }

  #onUnsubscribe(subscriptionId: string): void {
    if (this.#state === "subscribed" && subscriptionId === this.#subscriptionId) {
      this.#retireSubscription();
      this.#state = "ready";
      this.#diagnostic("unsubscribed");
    }
    // Idempotent acknowledgement: an already-retired or unknown subscription is
    // confirmed without touching anything else. No session is affected either
    // way, and the channel stays open for an explicit fresh subscription.
    this.#sendControl({ type: "unsubscribed", subscriptionId });
  }

  // -------------------------------------------------------------------- close

  /**
   * Answer one close request with the owner's ONE provider, or not at all.
   *
   * Admission is decided here and now: the capability must have been negotiated
   * for this channel (which already required a real provider), the channel must
   * not be fenced or pre-hello, and the EXACT proved peer key must still carry
   * this owner's current directional receiving grant. Only then is the provider
   * reached, with the exact owner run, row, and confirmation the request named.
   *
   * The provider is invoked from a detached continuation on purpose: a long
   * owner stop must never block the ordered metadata receive path, so other
   * rows' requests, acknowledgements, and snapshots keep flowing while Main owns
   * the operation. There is one in-flight close per row and per request id; a
   * duplicate is answered with a fixed fact instead of being queued.
   */
  #onCloseRequest(frame: RosterBridgeCloseRequestFrame): void {
    if (this.#state === "finished") return;
    const handler = this.#options.closeOwnedSession;
    if (handler === undefined || !this.#capabilities.includes(ROSTER_BRIDGE_CLOSE_CAPABILITY)) {
      // Nothing was acknowledged for this channel, so a close frame is outside the
      // negotiated protocol: it is refused exactly like any other unexpected frame
      // and never reaches an authority.
      this.#violation();
      return;
    }
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    if (this.#state === "awaiting_hello") {
      this.#violation();
      return;
    }
    if (!this.#authorized()) {
      // No callback and no write: an unauthorized request establishes nothing, and
      // the requester learns `unknown` from its own finite deadline rather than a
      // fabricated refusal or stop.
      this.#diagnostic("close_refused");
      return;
    }
    if (this.#inflightCloses.has(frame.requestId) || this.#closeRows.has(frame.rowId)) {
      // Already being handled: answer the fixed fact, never a second ladder and
      // never an execution queue behind the live one.
      this.#writeCloseResult(frame.requestId, { kind: "busy" });
      return;
    }
    if (this.#inflightCloses.size >= this.#bounds.maxSnapshotRows) {
      // Bounded by the existing roster row bound. Overflow is refused rather than
      // queued, evicted, or retargeted, and nothing was stopped or signalled.
      this.#writeCloseResult(frame.requestId, { kind: "refused" });
      return;
    }
    const request: OwnerCloseRequest = Object.freeze({
      hostRunId: frame.hostRunId,
      rowId: frame.rowId,
      confirmed: frame.confirmed,
    });
    this.#inflightCloses.add(frame.requestId);
    this.#closeRows.add(frame.rowId);
    this.#diagnostic("close_accepted");
    // A rejected or throwing provider, and a value that is not one of the fixed
    // fact sets, are all honestly `unknown`: nothing here can invent an exit, a
    // removal, or a retention, and nothing is retried.
    void Promise.resolve()
      .then(() => handler(request))
      .then(
        (facts) => this.#completeClose(frame.requestId, frame.rowId, isOwnerCloseFacts(facts) ? facts : { kind: "unknown" }),
        () => this.#completeClose(frame.requestId, frame.rowId, { kind: "unknown" }),
      );
  }

  /**
   * Answer one completed close. Authorization is re-proved immediately before the
   * reply is written, so a Revoke, a closed channel, or a fenced binding that
   * happened while Main was working drops the reply truthfully. The operation
   * itself is never cancelled, rolled back, or reported as an exit: Main's own
   * row-stop lifecycle owns it, and this binding only ever owns network delivery.
   */
  #completeClose(requestId: string, rowId: string, facts: OwnerCloseFacts): void {
    // A request abandoned by teardown is no longer this binding's to answer.
    if (!this.#inflightCloses.delete(requestId)) return;
    this.#closeRows.delete(rowId);
    if (this.#state === "finished" || this.#fenced) {
      this.#diagnostic("close_reply_dropped");
      return;
    }
    if (!this.#authorized()) {
      this.#diagnostic("close_refused");
      return;
    }
    this.#writeCloseResult(requestId, facts);
  }

  /**
   * Write one fixed result. A result that cannot be written is simply dropped: it
   * never fences the metadata channel, never closes the transport, and never
   * claims the operation did not happen. A resolved write means the bytes were
   * admitted, never that any row stopped.
   */
  #writeCloseResult(requestId: string, facts: OwnerCloseFacts): void {
    this.#writeResult({ type: "close_result", requestId, outcome: facts }, "close_reply_dropped");
  }

  // ------------------------------------------------------------------ recover

  /** One saved-row recovery (#922), admitted, fenced, and answered exactly like Close. */
  #onRecoverRequest(frame: RosterBridgeRecoverRequestFrame): void {
    const handler = this.#options.recoverOwnedSession;
    if (handler === undefined || !this.#capabilities.includes(ROSTER_BRIDGE_RECOVER_CAPABILITY)) {
      this.#violation();
      return;
    }
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    if (this.#state === "awaiting_hello") {
      this.#violation();
      return;
    }
    if (!this.#authorized()) {
      this.#diagnostic("recover_refused");
      return;
    }
    if (this.#inflightRecoveries.has(frame.requestId)
      || [...this.#inflightRecoveries.values()].includes(frame.rowId)) {
      this.#writeRecoverResult(frame.requestId, { kind: "busy" });
      return;
    }
    if (this.#inflightRecoveries.size >= this.#bounds.maxSnapshotRows) {
      this.#writeRecoverResult(frame.requestId, { kind: "refused" });
      return;
    }
    this.#inflightRecoveries.set(frame.requestId, frame.rowId);
    this.#diagnostic("recover_accepted");
    const request = Object.freeze({ hostRunId: frame.hostRunId, rowId: frame.rowId });
    const stillAuthorized = (): boolean => this.#state !== "finished" && !this.#fenced && this.#authorized();
    void Promise.resolve()
      .then(() => handler(request, stillAuthorized))
      .then(
        (facts) => this.#completeRecover(frame.requestId, isOwnerRecoverFacts(facts) ? facts : { kind: "unknown" }),
        () => this.#completeRecover(frame.requestId, { kind: "unknown" }),
      );
  }

  /** A lost channel or grant drops the answer; the owner's own work is never undone. */
  #completeRecover(requestId: string, facts: OwnerRecoverFacts): void {
    if (!this.#inflightRecoveries.delete(requestId)) return;
    if (this.#state === "finished" || this.#fenced) {
      this.#diagnostic("recover_reply_dropped");
      return;
    }
    if (!this.#authorized()) {
      this.#diagnostic("recover_refused");
      return;
    }
    this.#writeRecoverResult(requestId, facts);
  }

  #writeRecoverResult(requestId: string, facts: OwnerRecoverFacts): void {
    this.#writeResult({ type: "recover_result", requestId, outcome: facts }, "recover_reply_dropped");
  }

  // ------------------------------------------------------------------- create

  /**
   * Answer one rowless create request with the owner's ONE provider, or not at all.
   *
   * Admission is decided here and now: the capability must have been negotiated
   * for this channel (which already required a real provider), the channel must
   * not be fenced or pre-hello, and the EXACT proved peer key must still carry this
   * owner's current directional receiving grant. The per-channel monotonic
   * sequence is then compared against the high-water and consumed, so a duplicated
   * or older request — whether still in flight or already completed — is answered
   * `refused` without ever reaching the provider, and a second create while one is
   * live is refused rather than queued.
   *
   * The provider is invoked from a detached continuation on purpose: a manager
   * create must never block the ordered metadata receive path, so other requests,
   * acknowledgements, and snapshots keep flowing while Main owns the operation.
   * Authorization is re-proved immediately before that invocation — not merely
   * before the queued continuation — and the provider is handed the same minimal
   * re-proof so it can check once more immediately before it starts anything.
   *
   * The sequence high-water decides ADMISSION only. It is never a newest-dispatch
   * fence for work already accepted, so a later request cannot cancel this child or
   * drop this request's result.
   */
  #onCreateRequest(frame: RosterBridgeCreateRequestFrame): void {
    if (this.#state === "finished") return;
    const handler = this.#options.createOwnedSession;
    if (handler === undefined || !this.#capabilities.includes(ROSTER_BRIDGE_CREATE_CAPABILITY)) {
      // Nothing was acknowledged for this channel, so a create frame is outside the
      // negotiated protocol: it is refused exactly like any other unexpected frame
      // and never reaches an authority.
      this.#violation();
      return;
    }
    if (!this.#creationNegotiated(frame.createWorkspace)) {
      // A creation request outside the negotiated protocol is never ignored and
      // never served as a plain create: it is a violation that reaches no provider.
      this.#violation();
      return;
    }
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    if (this.#state === "awaiting_hello") {
      this.#violation();
      return;
    }
    if (!this.#createStillAuthorized()) {
      // No callback and no write: an unauthorized request establishes nothing, and
      // the requester learns `unknown` from its own finite deadline rather than a
      // fabricated refusal or a created child. The same check re-proves this
      // binding's lifecycle after the authorizer callout, so an authorizer that
      // retires it while returning `true` cannot reach any result write either.
      this.#diagnostic("create_refused");
      return;
    }
    if (this.#isLiveCloneReplay(frame.requestId)) return;
    if (frame.sequence <= this.#createSequence) {
      // A previous or duplicated attempt number. Refused before any provider call,
      // and the high-water is unchanged, so nothing can be replayed.
      this.#writeCreateResult("create_result", frame.requestId, { kind: "refused" });
      return;
    }
    // The attempt number is consumed now, whichever answer follows: it is a scalar
    // high-water, not a history, and a fresh higher number is a fresh attempt.
    this.#createSequence = frame.sequence;
    if (this.#inflightCreate !== null) {
      // One create per channel. A second is refused, never queued, evicted, or
      // retargeted, and nothing was started for it.
      this.#writeCreateResult("create_result", frame.requestId, { kind: "refused" });
      return;
    }
    const request: OwnerCreateRequest = Object.freeze({
      hostRunId: frame.hostRunId,
      workspace: frame.workspace,
      ...(frame.createWorkspace === undefined ? {} : { createWorkspace: frame.createWorkspace }),
    });
    const inflight: InFlightCreate = {
      requestId: frame.requestId,
      hostRunId: frame.hostRunId,
      resultType: "create_result",
      descriptor: null,
      ...(typeof frame.createWorkspace === "object" ? { clone: true as const } : {}),
    };
    this.#inflightCreate = inflight;
    this.#diagnostic("create_accepted");
    // The minimal re-proof handed to the provider: the current proved key, the
    // current receiving grant, and this live binding, checked again by the owner
    // immediately before it starts anything. It is a check, never a lease.
    //
    // The injected authorizer is arbitrary code and may itself retire this binding
    // (a Revoke that also drops the channel, a teardown, a replacement) while still
    // returning `true`. The lifecycle is therefore re-proved AFTER that callout as
    // well as before it, so a create never starts for a binding that retired during
    // its own final authorization.
    const stillAuthorized = (): boolean => this.#createStillAuthorized();
    void Promise.resolve()
      .then(() => {
        // Re-proved inside the detached continuation, immediately before the call:
        // a Revoke, a replacement, or a teardown that landed while this was queued
        // means the provider is never reached and nothing is claimed either way.
        if (!stillAuthorized()) {
          this.#completeCreate(inflight, { kind: "unknown" }, false);
          return;
        }
        // The provider is invoked directly in THIS continuation, immediately after
        // its authorization check, so no extra microtask can slip a revoke or a
        // binding retirement between the check and the call. A synchronous throw
        // from the provider still reaches the outer `.catch` below, which settles
        // the request honestly and releases the one-in-flight bookkeeping.
        return handler(request, stillAuthorized).then(
          (facts) => this.#completeCreate(inflight, copyOwnerCreateFacts(facts) ?? { kind: "unknown" }, true),
          () => this.#completeCreate(inflight, { kind: "unknown" }, true),
        );
      })
      .catch(() => {
        // Nothing above may leave an accepted request stranded: an unexpected fault
        // still completes it honestly and releases the one-in-flight bookkeeping.
        this.#completeCreate(inflight, { kind: "unknown" }, false);
      });
  }

  /**
   * A fresh runtime read of this binding's lifecycle. It is a separate method so a
   * recheck after the injected authorizer still reads the CURRENT state: TypeScript
   * would otherwise keep the earlier narrowing and treat the comparison as
   * impossible.
   */
  /** True only when this channel negotiated destination workspace creation. */
  #createWorkspaceNegotiated(): boolean {
    return this.#options.createWorkspaceSupported === true
      && this.#capabilities.includes(ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY);
  }

  /**
   * A frame on ANY creation lane that carries the request id of the clone this
   * channel is still running. That clone's one true result is still owed by its
   * own continuation, and `refused` would falsely claim nothing was created, so
   * the replay is ignored: no answer, no provider call, and no attempt number is
   * consumed. On a clone-negotiated channel the same holds for the id a prompted
   * spawn reserved while its payload is still assembling: that payload may yet
   * prove to be a clone, so a competing blank/native reply could already be a
   * false claim. (Replayed prompted frames for a live clone id are ignored by the
   * prompted lane itself.)
   */
  #isLiveCloneReplay(requestId: string): boolean {
    const inflight = this.#inflightCreate;
    if (inflight === null || inflight.requestId !== requestId) return false;
    const live = inflight.clone === true
      || (this.#spawnAssembly?.inflight === inflight && this.#cloneWorkspaceNegotiated());
    if (!live) return false;
    this.#diagnostic("create_refused");
    return true;
  }

  /** True only when this channel also negotiated the Git clone destination. */
  #cloneWorkspaceNegotiated(): boolean {
    return this.#createWorkspaceNegotiated()
      && this.#options.cloneWorkspaceSupported === true
      && this.#capabilities.includes(ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY);
  }

  /**
   * One decoded creation choice is inside the negotiated protocol: absent is the
   * legacy create, `true` needs workspace creation, and a clone needs both.
   */
  #creationNegotiated(creation: true | WorkspaceClone | undefined): boolean {
    return creation === undefined || (creation === true ? this.#createWorkspaceNegotiated() : this.#cloneWorkspaceNegotiated());
  }

  /**
   * Whether this binding can still carry owner work. This deliberately does not
   * require a subscription: create and control lanes can be live while ready.
   */
  #bindingIsLive(): boolean {
    return this.#state !== "finished" && !this.#fenced;
  }

  /** Live binding and current grant, re-proved after the synchronous callout. */
  #bindingAuthorized(): boolean {
    if (!this.#bindingIsLive()) return false;
    if (!this.#authorized()) return false;
    return this.#bindingIsLive();
  }

  /** The exact run of the current subscribed, unfenced lifetime. */
  #runIsCurrent(hostRunId: string): boolean {
    return this.#state === "subscribed" && !this.#fenced && this.#subscriptionRun === hostRunId;
  }

  /** Current run and binding grant, re-proved around one authorizer callout. */
  #runAuthorized(hostRunId: string): boolean {
    if (!this.#runIsCurrent(hostRunId)) return false;
    if (!this.#bindingAuthorized()) return false;
    return this.#runIsCurrent(hostRunId);
  }

  /** Exact run and subscription lifetime, without an authorization callout. */
  #runGenerationIsCurrent(hostRunId: string, generation: number): boolean {
    return this.#subscriptionGeneration === generation && this.#runIsCurrent(hostRunId);
  }

  /** Current run, grant, and exact subscription lifetime around one callout. */
  #runGenerationAuthorized(hostRunId: string, generation: number): boolean {
    if (!this.#runGenerationIsCurrent(hostRunId, generation)) return false;
    if (!this.#runAuthorized(hostRunId)) return false;
    return this.#runGenerationIsCurrent(hostRunId, generation);
  }

  #createBindingIsLive(): boolean {
    return this.#bindingIsLive();
  }

  /**
   * The create-side re-proof: this binding is live and unfenced BOTH before and
   * after the injected authorizer runs. The second check is what makes a Revoke,
   * teardown, or replacement that happens inside that callout fail closed.
   */
  #createStillAuthorized(): boolean {
    return this.#bindingAuthorized();
  }

  /**
   * Answer one completed create. Authorization is re-proved immediately before the
   * reply is written, so a Revoke, a closed channel, or a fenced binding that
   * happened while Main was working drops the reply truthfully. The operation
   * itself is never cancelled, rolled back, retried, or reported as a stop: Main's
   * own launch lifecycle owns it, and this binding only ever owns network delivery.
   *
   * A `started` fact that does not name the EXACT owner run the request named is
   * never forwarded: this channel may not report another run's child.
   */
  #completeCreate(
    inflight: InFlightCreate,
    facts: OwnerCreateFacts,
    ownerEstablished: boolean,
  ): void {
    // A request abandoned by teardown is no longer this binding's to answer.
    if (this.#inflightCreate !== inflight) return;
    this.#inflightCreate = null;
    if (this.#state === "finished" || this.#fenced) {
      this.#diagnostic("create_reply_dropped");
      return;
    }
    // A binding that retired inside the authorizer's own callout can no longer
    // write a result at all; one that is merely unauthorized reports the refusal.
    const authorized = inflight.resultType === "create_native_result" || inflight.resultType === "spawn_result"
      // The native lane also re-proves its own exact run: a reply about a run this
      // channel no longer subscribes to is not this request's answer.
      ? this.#nativeCreateStillAuthorized(inflight.hostRunId)
      : this.#createStillAuthorized();
    if (!authorized) {
      this.#diagnostic(!this.#createBindingIsLive() ? "create_reply_dropped" : "create_refused");
      return;
    }
    if (facts.kind === "started" && facts.hostRunId !== inflight.hostRunId) {
      // The answer belongs to another run, so this request's outcome is
      // unobservable rather than a claimed child of the run it named.
      this.#writeCreateResult(inflight.resultType, inflight.requestId, { kind: "unknown" });
      return;
    }
    if ((facts.kind === "clone-failed" && (inflight.clone !== true || !this.#cloneWorkspaceNegotiated()))
      || (facts.kind === "workspace-missing" && inflight.clone === true)) {
      // A result that contradicts the request's creation choice establishes nothing
      // and is never forwarded: a clone failure answers only an admitted clone while
      // clones are still negotiated, and the existing-workspace refusal never
      // describes an attempted clone.
      this.#writeCreateResult(inflight.resultType, inflight.requestId, { kind: "unknown" });
      return;
    }
    if (!ownerEstablished && facts.kind !== "unknown") {
      // A re-proof that failed before the owner's provider was reached establishes
      // nothing about this owner's state.
      this.#writeCreateResult(inflight.resultType, inflight.requestId, { kind: "unknown" });
      return;
    }
    this.#writeCreateResult(inflight.resultType, inflight.requestId, facts);
  }

  /**
   * Write one fixed create result on the frame its own request used, or drop it
   * without touching the channel. A Pi create is never answered on the native
   * frame and the reverse, because the requester correlates by request id only and
   * a lane-crossing answer would be a claim this side cannot support.
   */
  #writeCreateResult(
    resultType: "create_result" | "create_native_result" | "spawn_result",
    requestId: string,
    facts: OwnerCreateFacts,
  ): void {
    const outcome: OwnerCreateFacts = facts.kind !== "workspace-missing" ? facts
      : resultType === "spawn_result" ? { kind: "unknown" }
      : this.#capabilities.includes(ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY) ? facts
      : { kind: "refused" };
    this.#writeResult({ type: resultType, requestId, outcome }, "create_reply_dropped");
  }

  // ------------------------------------------------------- prompted create

  #discardSpawnAssembly(): void {
    if (this.#spawnAssembly === null) return;
    clearTimeout(this.#spawnAssembly.timer);
    this.#spawnAssembly = null;
  }

  #onSessionSpawnFrame(frame: RosterBridgeSessionSpawnFrame): void {
    if (this.#state === "finished") return;
    const handler = this.#options.spawnOwnedSession;
    if (handler === undefined || !this.#capabilities.includes(ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY)) {
      this.#violation(); return;
    }
    if (!this.#createStillAuthorized()) {
      if (this.#spawnAssembly?.inflight === this.#inflightCreate) this.#inflightCreate = null;
      this.#discardSpawnAssembly();
      // No reply can establish an unauthorized outcome.
      return;
    }
    if (frame.type === "spawn_begin") {
      // Never answer an active request's replay with a no-effect claim. A second
      // begin during assembly (including changed metadata) invalidates that stream.
      // Already accepted owner work remains its own lifecycle, never cancelled.
      if (this.#inflightCreate?.requestId === frame.requestId) {
        if (this.#spawnAssembly !== null) { this.#discardSpawnAssembly(); this.#violation(); }
        return;
      }
      if (frame.sequence <= this.#createSequence) {
        this.#writeCreateResult("spawn_result", frame.requestId, { kind: "refused" }); return;
      }
      this.#createSequence = frame.sequence;
      if (!this.#nativeCreateStillAuthorized(frame.hostRunId)) return;
      if (this.#inflightCreate !== null) {
        this.#writeCreateResult("spawn_result", frame.requestId, { kind: "refused" }); return;
      }
      const inflight: InFlightCreate = { requestId: frame.requestId, hostRunId: frame.hostRunId,
        resultType: "spawn_result", descriptor: null };
      this.#inflightCreate = inflight;
      const timer = setTimeout(() => {
        if (this.#spawnAssembly?.inflight !== inflight) return;
        this.#discardSpawnAssembly();
        if (this.#inflightCreate === inflight) this.#inflightCreate = null;
        // Incomplete submission is unknown; never invoke, retry, or fabricate a result.
      }, this.#bounds.createResultTimeoutMs);
      timer.unref();
      this.#spawnAssembly = { inflight, bytes: frame.bytes, sha256: frame.sha256,
        hash: createHash("sha256"), parts: [], received: 0, timer };
      return;
    }
    const assembly = this.#spawnAssembly;
    if (assembly === null && this.#inflightCreate?.clone === true
      && this.#inflightCreate.requestId === frame.requestId) {
      // A replayed chunk or end of the admitted clone still running here: its one
      // true result is owed by that clone's continuation. Ignore it, exactly like
      // the replayed header; never a violation, refusal, or second provider call.
      this.#diagnostic("create_refused");
      return;
    }
    if (assembly === null || assembly.inflight.requestId !== frame.requestId) {
      this.#violation(); return;
    }
    const inflight = assembly.inflight;
    if (!this.#nativeCreateStillAuthorized(inflight.hostRunId)) {
      this.#discardSpawnAssembly();
      if (this.#inflightCreate === inflight) this.#inflightCreate = null;
      return;
    }
    if (frame.type === "spawn_chunk") {
      const part = Buffer.from(frame.data, "base64");
      if (frame.index !== assembly.parts.length || part.length > assembly.bytes - assembly.received) {
        this.#discardSpawnAssembly(); this.#violation(); return;
      }
      assembly.received += part.length;
      assembly.hash.update(part);
      assembly.parts.push(part);
      return;
    }
    this.#discardSpawnAssembly();
    if (frame.chunks !== assembly.parts.length || assembly.received !== assembly.bytes
      || assembly.hash.digest("hex") !== assembly.sha256) {
      this.#violation(); return;
    }
    let value: unknown;
    try {
      // Fatal UTF-8 decoding avoids replacing corrupt bytes with a different prompt.
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(assembly.parts)));
    } catch { this.#violation(); return; }
    const captured = captureOwnerSessionSpawn(value);
    if (captured === null || captured.payload.hostRunId !== inflight.hostRunId) {
      this.#violation(); return;
    }
    // A creation request outside the negotiated protocol is a violation, never
    // ignored; an explicit `false` is the exact noncreating request and is dropped.
    const { payload, creation } = captured;
    if (!this.#creationNegotiated(creation)) {
      this.#violation(); return;
    }
    const request: OwnerSessionSpawnRequest = Object.freeze({
      hostRunId: payload.hostRunId,
      kind: payload.kind,
      workspace: payload.workspace,
      title: payload.title,
      prompt: payload.prompt,
      ...(creation === undefined ? {} : { createWorkspace: creation }),
    });
    // The in-flight slot was reserved at `spawn_begin`, before the payload said
    // whether it is a clone; only a negotiated clone may be answered as one.
    if (typeof creation === "object") inflight.clone = true;
    const stillAuthorized = (): boolean => this.#nativeCreateStillAuthorized(request.hostRunId);
    this.#diagnostic("create_accepted");
    void Promise.resolve().then(() => {
      if (!stillAuthorized()) { this.#completeCreate(inflight, { kind: "unknown" }, false); return; }
      return handler(request, stillAuthorized).then(
        facts => this.#completeCreate(inflight, copyOwnerCreateFacts(facts) ?? { kind: "unknown" }, true),
        () => this.#completeCreate(inflight, { kind: "unknown" }, true),
      );
    }).catch(() => this.#completeCreate(inflight, { kind: "unknown" }, false));
  }

  // ---------------------------------------------------------- native create

  /** True only when this channel negotiated the native lane AND this host has it. */
  #nativeNegotiated(): boolean {
    return this.#native !== null && this.#capabilities.includes(ROSTER_BRIDGE_NATIVE_CAPABILITY);
  }

  /**
   * Read and validate the owner's OWN current advertised native target catalog.
   *
   * `null` means this owner cannot represent its native targets right now: no
   * provider, a throw or rejection from the owner's own reader, a non-array, an
   * over-long catalog beyond the frame-derived loop guard, one malformed entry, or
   * an asynchronous answer that did not settle within `deadlineMs`. That is a
   * coherent refusal, never a partial, empty, or best-effort catalog, and nothing
   * is cached from a previous read.
   *
   * A synchronous provider answers synchronously (the original configuration-only
   * shape, byte-for-byte unchanged in timing); an asynchronous one yields a promise
   * that never rejects. The deadline is the caller's EXISTING operation deadline,
   * never a new tunable, and a late settlement after it is simply ignored. Every
   * caller re-proves its own scope after awaiting the promise.
   *
   * The guard is the existing complete-frame byte bound expressed as an entry
   * count, never the per-page row bound: this catalog describes the owner's own
   * configured targets, so how many rows fit one snapshot page says nothing about
   * how many targets it may advertise. Whether the catalog can actually be carried
   * is settled by the encoded `snapshot_end` frame.
   */
  #readNativeTargets(
    deadlineMs: number,
  ): readonly RemoteNativeCliTarget[] | null | Promise<readonly RemoteNativeCliTarget[] | null> {
    const native = this.#native;
    if (native === null) return null;
    const maxEntries = rosterBridgeNativeCatalogMaxEntries(this.#bounds);
    let value: unknown;
    let then: unknown;
    try {
      value = native.targets();
      then = typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as { then?: unknown }).then
        : undefined;
    } catch {
      return null;
    }
    if (typeof then !== "function") return copyRemoteNativeCliTargets(value, maxEntries);
    const thenable = value as PromiseLike<unknown>;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (catalog: readonly RemoteNativeCliTarget[] | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(catalog);
      };
      const timer = setTimeout(() => finish(null), deadlineMs);
      timer.unref?.();
      try {
        Promise.resolve(thenable).then(
          (resolved) => finish(copyRemoteNativeCliTargets(resolved, maxEntries)),
          () => finish(null),
        );
      } catch {
        finish(null);
      }
    });
  }

  /** True only when this channel negotiated the independent observation lane. */
  #hostObservationNegotiated(): boolean {
    return typeof this.#options.hostObservation === "function"
      && this.#capabilities.includes(ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY);
  }

  /**
   * Sample Main's owner observation for one transfer, with its shorter optional
   * facts deadline. A throw, rejection, timeout, or malformed value means that
   * this optional description is absent; it never fabricates a viewer value and
   * never changes the native catalog's own all-or-nothing rules.
   */
  #readHostObservation(
    deadlineMs: number,
    force = false,
  ): HostObservation | null | Promise<HostObservation | null> {
    const source = this.#options.hostObservation;
    if (source === undefined || !this.#hostObservationNegotiated()) return null;
    const parse = (input: unknown): HostObservation | null => {
      try {
        return parseHostObservation(input) ?? null;
      } catch {
        return null;
      }
    };
    let value: unknown;
    let then: unknown;
    try {
      value = source(force);
      then = typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as { then?: unknown }).then
        : undefined;
    } catch {
      return null;
    }
    if (typeof then !== "function") return parse(value);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (observation: HostObservation | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(observation);
      };
      const timer = setTimeout(() => finish(null), deadlineMs);
      timer.unref?.();
      try {
        Promise.resolve(value as PromiseLike<unknown>).then(
          (resolved) => finish(parse(resolved)),
          () => finish(null),
        );
      } catch {
        finish(null);
      }
    });
  }

  /**
   * The native lane's exact-run fence, on the same subscription facts the rename
   * and Saved lanes already use: a live, unfenced subscription that names THIS
   * run. `#subscriptionRun` is set only while a watch is installed and nulled when
   * the subscription retires — which is exactly what a run replacement does — so a
   * request naming another run, or naming this channel's own run after that
   * subscription was retired, fails here instead of reaching a provider.
   */
  #nativeRunIsCurrent(hostRunId: string): boolean {
    return this.#runIsCurrent(hostRunId);
  }

  /**
   * The native create's full re-proof: live binding, live subscription naming the
   * requested run, and the current directional grant — with the lifecycle and run
   * re-proved AFTER the arbitrary authorizer callout as well, so a Revoke, a
   * teardown, or a run replacement that happens inside that callout fails closed.
   */
  #nativeCreateStillAuthorized(hostRunId: string): boolean {
    return this.#runAuthorized(hostRunId);
  }

  /**
   * The native create's pre-invocation re-proof: everything
   * {@link #nativeCreateStillAuthorized} proves, plus the EXACT subscription
   * lifetime that admitted the request, checked before and after the authorizer
   * callout. A probe that settles after its subscription was replaced — even by a
   * new subscription to the same run — never reaches the provider.
   */
  #nativeCreateStillInLifetime(hostRunId: string, generation: number): boolean {
    return this.#runGenerationAuthorized(hostRunId, generation);
  }

  /**
   * Answer one native create request with the owner's ONE native provider, or not
   * at all.
   *
   * Admission is decided here and now, on the same rules and with the SAME scalars
   * as the Pi create plus one native-specific fact: the native lane must have been
   * negotiated for this channel (which already required a real provider and
   * catalog), the channel must not be fenced or pre-hello, the EXACT proved peer key
   * must still carry this owner's current directional receiving grant, and the
   * request must name the run this channel's live subscription actually observes.
   * The shared monotonic sequence is then compared and CONSUMED before any
   * target-dependent refusal, so a request refused because its target was
   * unavailable, or because another create was in flight, cannot come back and
   * succeed later — and a lower attempt number on either lane stays inadmissible.
   * The request's backend and target id must match one descriptor in the owner's
   * OWN current advertised catalog as a pair; an unknown id, an id owned by the
   * other backend, or a catalog this owner cannot read is refused before any
   * provider work, with no fallback to a default target, the other backend, or Pi.
   *
   * One exception is deliberate: the exact frame of the operation this binding has
   * already accepted is ignored rather than answered. Its original result is still
   * owed, and a second, competing `refused` on the same correlation would claim
   * nothing was created while the provider may still be creating it.
   *
   * Inside the detached continuation the authorization and the exact run are
   * proved again, the owner's catalog is read ONCE (awaiting a fresh probe within
   * the existing create deadline when the provider is asynchronous), and the
   * authorization, run, and exact advertised descriptor are proved AGAIN after that
   * callout, immediately before the provider is invoked — so a target withdrawn, a
   * grant revoked, or a run replaced after admission or during the probe never
   * launches.
   */
  #onNativeCreateRequest(frame: RosterBridgeNativeCreateRequestFrame): void {
    if (this.#state === "finished") return;
    const handler = this.#native?.create;
    if (handler === undefined || !this.#nativeNegotiated()) {
      // Nothing was acknowledged for this channel, so a native create frame is
      // outside the negotiated protocol: refused exactly like any other unexpected
      // frame, and it never reaches an authority or falls back to a Pi create.
      this.#violation();
      return;
    }
    if (!this.#creationNegotiated(frame.createWorkspace)) {
      // Outside the negotiated protocol: never ignored, never served without it.
      this.#violation();
      return;
    }
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    if (this.#state === "awaiting_hello") {
      this.#violation();
      return;
    }
    if (!this.#createStillAuthorized()) {
      // No callback and no write: an unauthorized request establishes nothing, and
      // the requester learns `unknown` from its own finite deadline rather than a
      // fabricated refusal or a created child.
      this.#diagnostic("create_refused");
      return;
    }
    if (!this.#nativeRunIsCurrent(frame.hostRunId)) {
      // The request names a run this channel does not currently observe: a foreign
      // run id, or this channel's own subscription retired — which is exactly what
      // a run replacement does — between the request being queued and arriving here.
      // No callback and no write, for the same reason as an unauthorized request:
      // this binding cannot speak about another run, and nothing here may claim the
      // request was never seen either.
      this.#diagnostic("create_refused");
      return;
    }
    if (this.#isLiveCloneReplay(frame.requestId)) return;
    if (frame.sequence <= this.#createSequence) {
      if (this.#inflightCreate !== null
        && this.#inflightCreate.resultType === "create_native_result"
        && this.#inflightCreate.requestId === frame.requestId) {
        // The very frame of the native operation this binding already accepted,
        // delivered again. Its one true result is still owed by the original
        // continuation, so answering here would be a competing claim about an
        // operation that may already have produced a child. Ignored: no second
        // answer, no second provider call, and the attempt number stays consumed.
        this.#diagnostic("create_refused");
        return;
      }
      // A previous or duplicated attempt number on EITHER lane. Refused before any
      // provider call, and the high-water is unchanged, so nothing can be replayed.
      this.#writeCreateResult("create_native_result", frame.requestId, { kind: "refused" });
      return;
    }
    // Consumed now, whichever answer follows: one channel-wide scalar, shared with
    // the Pi create, so a native attempt cannot reuse a Pi attempt's number. This
    // happens BEFORE every target-dependent refusal, so a target that is unavailable
    // now and available later cannot turn the same consumed attempt into a launch.
    this.#createSequence = frame.sequence;
    // The owner's own catalog is read ONCE per create, immediately before the
    // provider would be invoked (below), so a fresh launch probe is awaited exactly
    // once and its answer is the one the launch decision acts on. The one in-flight
    // slot is reserved first, so a probe in progress is never run beside another
    // create and a replay of this frame is ignored rather than answered twice.
    if (this.#inflightCreate !== null) {
      // One create per channel, across both lanes. A second is refused, never
      // queued, evicted, retargeted, or run beside the first.
      this.#writeCreateResult("create_native_result", frame.requestId, { kind: "refused" });
      return;
    }
    const request: OwnerNativeCreateRequest = Object.freeze({
      hostRunId: frame.hostRunId,
      workspace: frame.workspace,
      backend: frame.backend,
      targetId: frame.targetId,
      ...(frame.createWorkspace === undefined ? {} : { createWorkspace: frame.createWorkspace }),
    });
    const descriptor = Object.freeze({ backend: frame.backend, targetId: frame.targetId });
    // The exact subscription lifetime that admitted this request (live: the run
    // check above required a subscription). Unsubscribing and subscribing again to
    // the SAME run — through any viewer implementation — ends that lifetime.
    const generation = this.#subscriptionGeneration;
    const inflight: InFlightCreate = {
      requestId: frame.requestId,
      hostRunId: frame.hostRunId,
      resultType: "create_native_result",
      descriptor,
      ...(typeof frame.createWorkspace === "object" ? { clone: true as const } : {}),
    };
    this.#inflightCreate = inflight;
    // The provider's own re-proof carries the same lifetime fence, so Main's
    // last-instant check also refuses a request whose subscription was replaced.
    const stillAuthorized = (): boolean => this.#nativeCreateStillInLifetime(request.hostRunId, generation);
    void Promise.resolve()
      .then(async () => {
        // Re-proved inside the detached continuation, before the catalog callout:
        // a Revoke, a replacement, a run change, or a teardown that landed while
        // this was queued means neither the catalog nor the provider is reached.
        if (!stillAuthorized()) {
          this.#completeCreate(inflight, { kind: "unknown" }, false);
          return;
        }
        // The owner's own current catalog is the only thing that can authorize this
        // target: a requester's configured id, a label match, or a backend-only
        // match is never enough. A synchronous reader answers at once; a fresh probe
        // is awaited within the existing create deadline. A catalog this owner
        // cannot read, a probe that did not settle in time, or a target it no
        // longer lists is a positive pre-invocation establishment, so `refused` is
        // truthful and nothing ran.
        const read = this.#readNativeTargets(this.#bounds.createResultTimeoutMs);
        const current = read instanceof Promise ? await read : read;
        // A teardown that abandoned this request while the probe ran owns nothing
        // more here: no result, no provider call.
        if (this.#inflightCreate !== inflight) return;
        // The catalog read is arbitrary owner code (and possibly an await): it may
        // revoke this peer's grant, retire this binding, or replace the owner run
        // while still returning a catalog that names the requested target. Those
        // facts are re-proved before the catalog is even consulted.
        if (!stillAuthorized()) {
          this.#diagnostic("create_refused");
          this.#completeCreate(inflight, { kind: "unknown" }, false);
          return;
        }
        if (current === null || findRemoteNativeCliTarget(current, descriptor.backend, descriptor.targetId) === null) {
          this.#diagnostic("create_refused");
          this.#completeCreate(inflight, { kind: "refused" }, true);
          return;
        }
        this.#diagnostic("create_accepted");
        // Re-proved once more as the very last thing before the provider, in the
        // same synchronous turn as its invocation, so a provider never runs for a
        // request the owner no longer authorizes, on a run it no longer observes.
        if (!stillAuthorized()) {
          this.#diagnostic("create_refused");
          this.#completeCreate(inflight, { kind: "unknown" }, false);
          return;
        }
        return handler(request, stillAuthorized).then(
          (facts) => this.#completeCreate(inflight, copyOwnerCreateFacts(facts) ?? { kind: "unknown" }, true),
          () => this.#completeCreate(inflight, { kind: "unknown" }, true),
        );
      })
      .catch(() => {
        // Nothing above may leave an accepted request stranded: an unexpected fault
        // still completes it honestly and releases the one-in-flight bookkeeping.
        this.#completeCreate(inflight, { kind: "unknown" }, false);
      });
  }

  /**
   * Write one fixed result frame. A result that cannot be written is simply
   * dropped: it never fences the metadata channel, never closes the transport, and
   * never claims the operation did not happen. A resolved write means the bytes
   * were admitted, never that the peer acted on them.
   */
  #writeResult(frame: RosterBridgeFrame, droppedDiagnostic: RosterBridgeOwnerDiagnosticCode): void {
    let bytes: Buffer;
    try {
      bytes = encodeRosterBridgeFrame(frame, this.#bounds);
    } catch {
      this.#diagnostic(droppedDiagnostic);
      return;
    }
    let written: Promise<void>;
    try {
      written = this.#channel.send(bytes);
    } catch {
      this.#diagnostic(droppedDiagnostic);
      return;
    }
    void written.catch(() => {
      this.#diagnostic(droppedDiagnostic);
    });
  }

  // ------------------------------------------------------------------- rename

  #renameStillAuthorized(hostRunId: string): boolean {
    return this.#runAuthorized(hostRunId);
  }

  #onRenameRequest(frame: RosterBridgeRenameRequestFrame): void {
    if (this.#state === "finished") return;
    const handler = this.#options.renameOwnedSession;
    if (handler === undefined || !this.#capabilities.includes(ROSTER_BRIDGE_RENAME_CAPABILITY)) {
      this.#violation();
      return;
    }
    if (!this.#renameStillAuthorized(frame.hostRunId)) return;
    const reply = (facts: OwnerRenameFacts): void => {
      if (this.#renameStillAuthorized(frame.hostRunId)) {
        this.#writeResult({ type: "rename_result", requestId: frame.requestId, outcome: facts }, "rename_reply_dropped");
      } else {
        this.#diagnostic("rename_reply_dropped");
      }
    };
    // A replay of the pending correlation must not settle that accepted work
    // with a fabricated no-op refusal. Its original result remains the answer.
    if (this.#inflightRename?.requestId === frame.requestId) return;
    if (frame.sequence <= this.#renameSequence) {
      reply({ kind: "refused" });
      return;
    }
    this.#renameSequence = frame.sequence;
    if (this.#inflightRename !== null) {
      reply({ kind: "busy" });
      return;
    }
    const inflight = { requestId: frame.requestId };
    this.#inflightRename = inflight;
    const request: OwnerRenameRequest = Object.freeze({
      hostRunId: frame.hostRunId, rowId: frame.rowId,
      expectedSessionId: frame.expectedSessionId,
      expectedSessionEpoch: frame.expectedSessionEpoch, name: frame.name,
    });
    const stillAuthorized = (): boolean => this.#renameStillAuthorized(frame.hostRunId);
    // Owner work survives a lost channel. Only delivery belongs to this binding.
    void Promise.resolve().then(async () => {
      let facts: OwnerRenameFacts = { kind: "unknown" };
      try {
        if (stillAuthorized()) {
          const result = await handler(request, stillAuthorized);
          if (isOwnerRenameFacts(result)) facts = result;
        }
      } catch { /* An invoked failure cannot prove a no-op. */ }
      if (this.#inflightRename !== inflight) return;
      this.#inflightRename = null;
      reply(facts);
    }).catch(() => {
      if (this.#inflightRename === inflight) this.#inflightRename = null;
    });
  }

  // -------------------------------------------------- exact Codex rename

  /** True only when this channel negotiated the exact Codex rename lane. */
  #nativeNameNegotiated(): boolean {
    return this.#capabilities.includes(ROSTER_BRIDGE_NATIVE_NAME_CAPABILITY);
  }

  #nativeRenameStillAuthorized(hostRunId: string, generation: number): boolean {
    return this.#runGenerationAuthorized(hostRunId, generation);
  }

  #nativeRenameSelectionCurrent(request: OwnerCodexRenameRequest): boolean {
    const snapshot = this.#nativeNameInventory;
    return snapshot?.hostRunId === request.hostRunId && isOwnerCodexRenameRowStillCurrent(
      snapshot.rows.find((row) => row.id === request.rowId), request,
    );
  }

  /**
   * One deliberate rename of an exact Codex selection on this owner.
   *
   * The exchange mirrors the Pi rename's admission shape — a strictly increasing
   * channel-wide attempt number, one in-flight operation, and one fixed result —
   * while sharing NONE of its state, and it never reaches the Pi conversation
   * rename: this frame carries no Pi tuple and this binding holds no path from
   * it to `rename`. A frame on a channel that never negotiated the lane is a
   * protocol violation, so an old or capability-narrower peer keeps exactly the
   * lane it negotiated.
   */
  #onNativeRenameRequest(frame: RosterBridgeNativeRenameRequestFrame): void {
    if (this.#state === "finished") return;
    const handler = this.#options.renameCodexOwnedSession;
    if (typeof handler !== "function" || !this.#nativeNameNegotiated()) {
      this.#violation();
      return;
    }
    const generation = this.#subscriptionGeneration;
    const channelAuthorized = (): boolean => this.#nativeRenameStillAuthorized(frame.hostRunId, generation);
    if (!channelAuthorized()) return;
    const reply = (facts: OwnerCodexRenameFacts): void => {
      if (channelAuthorized()) {
        this.#writeResult(
          { type: "rename_native_result", requestId: frame.requestId, outcome: facts },
          "rename_reply_dropped",
        );
      } else {
        this.#diagnostic("rename_reply_dropped");
      }
    };
    // A replay of the pending correlation must not settle that accepted work with
    // a fabricated refusal; its original result remains the only answer.
    if (this.#inflightNativeRename?.requestId === frame.requestId) return;
    if (frame.sequence <= this.#nativeRenameSequence) {
      reply({ kind: "refused" });
      return;
    }
    this.#nativeRenameSequence = frame.sequence;
    if (this.#inflightNativeRename !== null) {
      // One Codex rename per channel. A second is refused, never queued,
      // evicted, retargeted, or run beside the first.
      reply({ kind: "refused" });
      return;
    }
    const inflight = { requestId: frame.requestId };
    this.#inflightNativeRename = inflight;
    const request: OwnerCodexRenameRequest = Object.freeze({
      hostRunId: frame.hostRunId,
      rowId: frame.rowId,
      backend: frame.backend,
      nativeNameSelection: frame.nativeNameSelection,
      name: frame.name,
    });
    const stillAuthorized = (): boolean => channelAuthorized()
      && this.#inflightNativeRename === inflight && this.#nativeRenameSelectionCurrent(request);
    // No cancellation of an addressed write; a later re-proof stops a write not yet addressed.
    void Promise.resolve().then(async () => {
      let facts: OwnerCodexRenameFacts = { kind: "unknown" };
      try {
        if (stillAuthorized()) {
          const result = await handler(request, stillAuthorized);
          if (isOwnerCodexRenameFacts(result)) {
            const observed = { kind: result.kind };
            if (isOwnerCodexRenameFacts(observed)) facts = observed;
          }
        } else facts = { kind: "refused" };
      } catch { /* An invoked failure cannot prove a no-op. */ }
      if (this.#inflightNativeRename !== inflight) return;
      this.#inflightNativeRename = null;
      reply(facts);
    }).catch(() => {
      if (this.#inflightNativeRename === inflight) this.#inflightNativeRename = null;
    });
  }

  // -------------------------------------------------------------------- saved

  /**
   * Re-read the live delete policy and publish it for this binding's current run.
   * Called by the owning host's `notifySavedPolicy()`; it is description only.
   * The publication is coalesced and dispatched through the shared send slot,
   * reading the live policy at the moment it is actually written.
   */
  notifySavedPolicy(): void {
    if (!this.#savedNegotiated()) return;
    this.#savedPolicyDirty = true;
    this.#drain();
  }

  #savedNegotiated(): boolean {
    return this.#saved !== null && this.#capabilities.includes(ROSTER_BRIDGE_SAVED_CAPABILITY);
  }

  /**
   * The exact owner run of this binding's LIVE subscription, read fresh. That run
   * comes from the owner's own inventory watch, so an empty roster qualifies and
   * no row, selection, focus, or native tuple is ever consulted.
   */
  #savedRunCurrent(hostRunId: string): boolean {
    return this.#runIsCurrent(hostRunId);
  }

  /** Binding live and authorized, re-proved after the injected authorizer callout. */
  #savedBindingAuthorized(): boolean {
    return this.#bindingAuthorized();
  }

  /** Transport, binding, and exact current-run re-proof, repeated after the callout. */
  #savedStillAuthorized(hostRunId: string): boolean {
    return this.#runAuthorized(hostRunId);
  }

  /** The LIVE server delete exposure. Absent, non-`true`, or throwing means OFF. */
  #readDeleteExposed(): boolean {
    const saved = this.#saved;
    if (saved === null) return false;
    try {
      return saved.deleteExposed() === true;
    } catch {
      return false;
    }
  }

  /**
   * Admit one Saved request, answer it with a fixed refusal, or say nothing.
   *
   * Admission mirrors create: negotiated capability, unfenced post-hello channel,
   * and the EXACT proved key with the current receiving grant (an unauthorized
   * request gets no write at all). The shared sequence is then compared and
   * consumed, so a replay is refused before any provider work. One Saved
   * operation is pending per channel: a newer read supersedes an older read, and
   * anything else that collides is refused `busy` without touching the accepted
   * operation or its eventual result. The request must name the exact run of this
   * binding's live subscription. Each delete/prepare reads the owner's current
   * policy once at admission. Later preference changes do not revoke that
   * request; independent binding, run, and grant proofs remain live after callouts.
   */
  #onSavedRequest(frame: RosterBridgeSavedRequestFrame): void {
    if (this.#state === "finished") return;
    if (!this.#savedNegotiated()) {
      // Never acknowledged for this channel: outside the negotiated protocol.
      this.#violation();
      return;
    }
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    if (this.#state === "awaiting_hello") {
      this.#violation();
      return;
    }
    if (!this.#savedBindingAuthorized()) {
      this.#diagnostic("saved_refused");
      return;
    }
    if (frame.sequence <= this.#savedSequence) {
      // A previous or duplicated attempt number: refused before any provider call,
      // and the high-water is unchanged.
      this.#writeSavedRefusal(frame, "duplicate");
      return;
    }
    // Consumed now, whichever answer follows. Admission only: it never cancels or
    // drops an operation this binding already accepted.
    this.#savedSequence = frame.sequence;
    const read = isSavedRead(frame);
    const hostRunId = frame.hostRunId;
    if (this.#savedOp !== null && !(read && this.#savedOp.kind === "read")) {
      this.#writeSavedRefusal(frame, "busy");
      return;
    }
    if (!this.#savedRunCurrent(hostRunId)) {
      this.#writeSavedRefusal(frame, "stale");
      return;
    }
    if (frame.type === "saved_delete_request") {
      const exposed = this.#readDeleteExposed();
      // The policy and authorizer callbacks are arbitrary owner code: re-prove the
      // binding after them before any write, and report the run honestly.
      if (!this.#savedBindingAuthorized()) {
        this.#diagnostic("saved_refused");
        return;
      }
      if (!this.#savedRunCurrent(hostRunId)) {
        this.#writeSavedRefusal(frame, "stale");
        return;
      }
      if (!exposed) {
        // A capability, a stale viewer description, or a confirmation never
        // overrides the live server policy.
        this.#writeSavedRefusal(frame, "policy");
        return;
      }
    }
    const view = this.#ensureSavedView();
    // The factory is arbitrary owner code too.
    if (!this.#savedBindingAuthorized()) {
      this.#diagnostic("saved_refused");
      return;
    }
    if (view === null) {
      this.#writeSavedRefusal(frame, "admission");
      return;
    }
    if (this.#savedOp !== null) {
      if (!read || this.#savedOp.kind !== "read") {
        this.#writeSavedRefusal(frame, "busy");
        return;
      }
      // A newer read supersedes the older READ only: its signal fires and its
      // transfer is discarded. Abort listeners are owner code, so re-prove after.
      this.#abortSavedRead();
      if (!this.#savedBindingAuthorized()) {
        this.#diagnostic("saved_refused");
        return;
      }
      if (this.#savedOp !== null) {
        this.#writeSavedRefusal(frame, "busy");
        return;
      }
    }
    if (!this.#savedRunCurrent(hostRunId)) {
      this.#writeSavedRefusal(frame, "stale");
      return;
    }
    const kind: SavedOpKind = read ? "read" : frame.type === "saved_resume_request" ? "resume" : "delete";
    const op: SavedOp = Object.freeze({ kind, frame, controller: read ? new AbortController() : null });
    this.#savedOp = op;
    this.#diagnostic("saved_accepted");
    // Live independent authorization remains required before provider work and
    // protected effects, including trash/unlink. Delete preference was decided
    // once above, not leased or re-read here. A read must also not be superseded.
    const guard: OwnerSavedAuthorizationGuard = kind === "read"
      ? () => this.#savedOp === op && this.#savedStillAuthorized(hostRunId) && this.#savedOp === op
      : () => this.#savedStillAuthorized(hostRunId);
    void Promise.resolve()
      .then(() => {
        // Re-proved inside the detached continuation, immediately before the call.
        if (this.#savedOp !== op || !guard()) {
          this.#completeSaved(op, { kind: "unknown" }, false);
          return undefined;
        }
        return this.#invokeSaved(view, op, guard).then(
          (facts) => this.#completeSaved(op, facts, true),
          () => this.#completeSaved(op, { kind: "unknown" }, true),
        );
      })
      .catch(() => {
        // A synchronous provider throw or an unexpected fault still settles the
        // operation honestly and frees the channel's one Saved slot.
        this.#completeSaved(op, { kind: "unknown" }, false);
      });
  }

  /** Call exactly the provider operation the frame names, with exactly its fields. */
  #invokeSaved(view: OwnerSavedCatalogView, op: SavedOp, guard: OwnerSavedAuthorizationGuard): Promise<unknown> {
    const frame = op.frame;
    const signal = (op.controller ?? new AbortController()).signal;
    switch (frame.type) {
      case "saved_list_request":
        return Promise.resolve(view.list(Object.freeze({
          hostRunId: frame.hostRunId,
          query: frame.query,
          offset: frame.offset,
          count: frame.count,
        }), signal, guard));
      case "saved_search_request":
        return Promise.resolve(view.search(Object.freeze({
          hostRunId: frame.hostRunId,
          catalogId: frame.catalogId,
          query: frame.query,
          offset: frame.offset,
          count: frame.count,
        }), signal, guard));
      case "saved_window_request":
        return Promise.resolve(view.window(Object.freeze({
          hostRunId: frame.hostRunId,
          catalogId: frame.catalogId,
          resultId: frame.resultId,
          offset: frame.offset,
          count: frame.count,
        }), signal, guard));
      case "saved_resume_request":
        return Promise.resolve(view.resume(Object.freeze({
          hostRunId: frame.hostRunId,
          catalogId: frame.catalogId,
          resultId: frame.resultId,
          entryId: frame.entryId,
        }), guard));
      case "saved_delete_request":
        return Promise.resolve(view.remove(Object.freeze({
          hostRunId: frame.hostRunId,
          catalogId: frame.catalogId,
          resultId: frame.resultId,
          entryId: frame.entryId,
          confirmed: frame.confirmed,
        }), guard));
      default:
        return Promise.resolve({ kind: "unknown" });
    }
  }

  /** Lazily create this binding's ONE view. Null when unavailable or retired. */
  #ensureSavedView(): OwnerSavedCatalogView | null {
    if (this.#savedView !== null) return this.#savedView;
    const saved = this.#saved;
    // A provider callback can retire this binding reentrantly. Read afresh on
    // each call rather than carrying TypeScript's pre-callback state narrowing.
    const isFinished = (): boolean => this.#state === "finished";
    if (saved === null || this.#savedViewDisposed || isFinished()) return null;
    let created: unknown;
    try {
      created = saved.createView();
    } catch {
      return null;
    }
    if (!isOwnerSavedCatalogView(created)) return null;
    if (isFinished() || this.#savedViewDisposed || this.#savedView !== null) {
      // The binding retired (or a view was installed reentrantly) during the
      // factory call: this extra view is released and never used.
      try {
        created.dispose();
      } catch {
        // Disposal is best effort.
      }
      return this.#savedViewDisposed || isFinished() ? null : this.#savedView;
    }
    this.#savedView = created;
    return created;
  }

  /**
   * Supersede or abandon the pending READ, if any, and discard its transfer.
   * Never touches a pending resume or delete.
   */
  #abortSavedRead(): void {
    this.#savedTransfer = null;
    const op = this.#savedOp;
    if (op === null || op.kind !== "read") return;
    this.#savedOp = null;
    // A read's own queued answer is superseded with it; a write's never is.
    if (this.#savedResult !== null && this.#savedResult.op === op) this.#savedResult = null;
    try {
      op.controller?.abort();
    } catch {
      // An abort listener's failure changes nothing here.
    }
  }

  #completeSaved(op: SavedOp, facts: unknown, providerReturned: boolean): void {
    // Superseded, abandoned by teardown, or already answered: not this binding's.
    if (this.#savedOp !== op) return;
    if (op.kind === "read") this.#completeSavedRead(op, facts, providerReturned);
    else this.#completeSavedWrite(op, facts, providerReturned);
  }

  /**
   * Answer one completed read: a validated, coherent window becomes one bounded
   * transfer on the shared send slot; anything else becomes one fixed result.
   */
  #completeSavedRead(op: SavedOp, facts: unknown, providerReturned: boolean): void {
    const frame = op.frame;
    if (this.#state === "finished" || this.#fenced) {
      this.#savedOp = null;
      this.#diagnostic("saved_reply_dropped");
      return;
    }
    if (!this.#savedBindingAuthorized()) {
      if (this.#savedOp === op) this.#savedOp = null;
      this.#diagnostic(this.#createBindingIsLive() ? "saved_refused" : "saved_reply_dropped");
      return;
    }
    // The authorizer is owner code and may have superseded or retired this read.
    if (this.#savedOp !== op) return;
    if (!this.#savedRunCurrent(frame.hostRunId)) {
      this.#queueSavedWindowResult(op, { kind: "refused", reason: "stale" });
      return;
    }
    if (!providerReturned || !isOwnerSavedWindowFacts(facts)) {
      this.#queueSavedWindowResult(op, { kind: "unknown" });
      return;
    }
    if (facts.kind !== "window") {
      this.#queueSavedWindowResult(op, facts);
      return;
    }
    if (!this.#savedWindowCoherent(frame, facts)) {
      // A window for another run, catalog, result, or offset, or one that silently
      // returned fewer rows than it had, is never forwarded.
      this.#queueSavedWindowResult(op, { kind: "unknown" });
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
      this.#queueSavedWindowResult(op,
        isRosterBridgeProtocolError(error) && error.code === "row_unrepresentable"
          ? { kind: "refused", reason: "unrepresentable" }
          : { kind: "unknown" });
      return;
    }
    this.#savedTransfer = {
      op,
      hostRunId: frame.hostRunId,
      frames: built.frames,
      rows: built.rows,
      pageCount: built.pageCount,
      index: 0,
    };
    this.#drain();
  }

  /** The window must describe exactly what this request asked for. */
  #savedWindowCoherent(
    frame: RosterBridgeSavedRequestFrame,
    facts: Extract<OwnerSavedWindowFacts, { readonly kind: "window" }>,
  ): boolean {
    if (frame.type === "saved_resume_request" || frame.type === "saved_delete_request") return false;
    if (facts.hostRunId !== frame.hostRunId) return false;
    // A search keeps its catalog; a window keeps its catalog AND result.
    if (frame.type !== "saved_list_request" && facts.catalogId !== frame.catalogId) return false;
    if (frame.type === "saved_window_request" && facts.resultId !== frame.resultId) return false;
    if (facts.offset !== frame.offset) return false;
    return facts.entries.length === Math.min(frame.count, facts.total - facts.offset);
  }

  /**
   * Answer one completed resume or delete. Delivery (checked when the result is
   * actually written) needs the still-current transport, binding, and run
   * authorization — and NOT the current delete policy: an operation that already
   * completed is reported truthfully, and is never cancelled, rolled back,
   * retried, or re-run here.
   */
  #completeSavedWrite(op: SavedOp, facts: unknown, providerReturned: boolean): void {
    const frame = op.frame;
    if (this.#state === "finished" || this.#fenced) {
      this.#savedOp = null;
      this.#diagnostic("saved_reply_dropped");
      return;
    }
    if (frame.type === "saved_resume_request") {
      let outcome: OwnerSavedResumeFacts = isOwnerSavedResumeFacts(facts) ? facts : { kind: "unknown" };
      // A start in another run is never reported as this request's.
      if (outcome.kind === "started" && outcome.hostRunId !== frame.hostRunId) outcome = { kind: "unknown" };
      if (!providerReturned && outcome.kind !== "unknown") outcome = { kind: "unknown" };
      this.#queueSavedResult(op, { type: "saved_resume_result", requestId: frame.requestId, outcome });
      return;
    }
    if (frame.type === "saved_delete_request") {
      let outcome: OwnerSavedDeleteFacts = isOwnerSavedDeleteFacts(facts) ? facts : { kind: "unknown" };
      if (!providerReturned && outcome.kind !== "unknown") outcome = { kind: "unknown" };
      this.#queueSavedResult(op, { type: "saved_delete_result", requestId: frame.requestId, outcome });
      return;
    }
    this.#savedOp = null;
  }

  #queueSavedWindowResult(op: SavedOp, outcome: OwnerSavedWindowOutcome): void {
    this.#queueSavedResult(op, { type: "saved_window_result", requestId: op.frame.requestId, outcome });
  }

  /** Encode one Saved control frame, or null (with a diagnostic) when it cannot be. */
  #encodeSaved(frame: RosterBridgeFrame): Buffer | null {
    try {
      return encodeRosterBridgeFrame(frame, this.#bounds);
    } catch {
      this.#diagnostic("saved_reply_dropped");
      return null;
    }
  }

  /**
   * Queue the accepted operation's own fixed result for the shared send slot. The
   * operation keeps the channel's one Saved slot until this result is handed to
   * the transport, so at most one such result ever waits and a newer request in
   * the meantime is refused `busy` rather than accumulating writes.
   */
  #queueSavedResult(op: SavedOp, frame: RosterBridgeFrame): void {
    const bytes = this.#encodeSaved(frame);
    if (bytes === null) {
      if (this.#savedOp === op) this.#savedOp = null;
      this.#drain();
      return;
    }
    // Reads are answered under transport/binding authorization; a resume or
    // delete result additionally needs its exact run to still be current.
    this.#savedResult = { op, hostRunId: op.frame.hostRunId, requireRun: op.kind !== "read", bytes };
    this.#drain();
  }

  /**
   * Queue one fixed pre-invocation refusal for exactly this request id. At most
   * one refusal waits for the shared send slot; while it waits, any further
   * refusal is dropped (the requester then learns `unknown` from its own finite
   * deadline), so a flood of rejected requests can never accumulate writes.
   */
  #writeSavedRefusal(
    frame: RosterBridgeSavedRequestFrame,
    reason: "admission" | "duplicate" | "stale" | "busy" | "policy",
  ): void {
    this.#diagnostic("saved_refused");
    if (this.#savedRefusal !== null) {
      this.#diagnostic("saved_reply_dropped");
      return;
    }
    let refusal: RosterBridgeFrame;
    switch (frame.type) {
      case "saved_resume_request":
        refusal = { type: "saved_resume_result", requestId: frame.requestId, outcome: { kind: "refused", reason } };
        break;
      case "saved_delete_request":
        refusal = { type: "saved_delete_result", requestId: frame.requestId, outcome: { kind: "refused", reason } };
        break;
      default:
        // Delete policy never applies to a read.
        refusal = {
          type: "saved_window_result",
          requestId: frame.requestId,
          outcome: { kind: "refused", reason: reason === "policy" ? "admission" : reason },
        };
    }
    const bytes = this.#encodeSaved(refusal);
    if (bytes === null) return;
    this.#savedRefusal = bytes;
    this.#drain();
  }

  #savedControlPending(): boolean {
    return this.#savedResult !== null || this.#savedRefusal !== null || this.#savedPolicyDirty;
  }

  /**
   * Write the next Saved control frame through the shared send slot: the
   * accepted operation's result first, then the one waiting refusal, then a
   * coalesced policy publication. Authorization (and, for a resume/delete
   * result, the exact run) is re-proved at the actual write; because the
   * authorizer is owner code, an item that another reentrant pump claimed in the
   * meantime is left to it.
   */
  #pumpSavedControl(): void {
    const result = this.#savedResult;
    if (result !== null) {
      const deliverable = result.requireRun
        ? this.#savedStillAuthorized(result.hostRunId)
        : this.#savedBindingAuthorized();
      if (this.#sending || this.#savedResult !== result) return;
      this.#savedResult = null;
      // The operation's slot is released as its result is handed to the transport.
      if (this.#savedOp === result.op) this.#savedOp = null;
      if (!deliverable) {
        this.#diagnostic(this.#createBindingIsLive() ? "saved_refused" : "saved_reply_dropped");
        void this.#pump();
        return;
      }
      this.#sendSavedControl(result.bytes, () => this.#diagnostic("saved_reply_dropped"));
      return;
    }
    const refusal = this.#savedRefusal;
    if (refusal !== null) {
      const deliverable = this.#savedBindingAuthorized();
      if (this.#sending || this.#savedRefusal !== refusal) return;
      this.#savedRefusal = null;
      if (!deliverable) {
        this.#diagnostic(this.#createBindingIsLive() ? "saved_refused" : "saved_reply_dropped");
        void this.#pump();
        return;
      }
      this.#sendSavedControl(refusal, () => this.#diagnostic("saved_reply_dropped"));
      return;
    }
    if (this.#savedPolicyDirty) this.#dispatchSavedPolicy();
  }

  /**
   * One Saved control write holding the shared send slot. A failed write drops
   * that one answer — exactly as a Close or Create result write does — and never
   * claims the operation did not happen; the slot is released either way.
   */
  #sendSavedControl(bytes: Buffer, onFailed: () => void): void {
    this.#sending = true;
    this.#savedTurn = false;
    this.#auxiliaryLast = "saved";
    let written: Promise<void>;
    try {
      written = this.#channel.send(bytes);
    } catch {
      written = Promise.reject(new Error("send rejected"));
    }
    void written.then(() => {
      this.#sending = false;
      this.#drain();
    }, () => {
      this.#sending = false;
      onFailed();
      this.#drain();
    });
  }

  /**
   * Send the next frame of the one in-flight Saved window through the roster's
   * single send slot. The transport, binding, and exact run are re-proved
   * immediately before EVERY frame; a lost proof discards the rest of this window
   * silently (no frame is written), and the requester learns `unknown` from its
   * own finite deadline. The channel's one Saved slot is released once the final
   * frame is handed to the transport.
   */
  #pumpSaved(transfer: SavedTransfer): void {
    if (transfer.index >= transfer.frames.length) {
      if (this.#savedTransfer === transfer) this.#savedTransfer = null;
      void this.#pump();
      return;
    }
    if (!this.#savedStillAuthorized(transfer.hostRunId)) {
      if (this.#savedTransfer === transfer) {
        this.#savedTransfer = null;
        if (this.#savedOp === transfer.op) this.#savedOp = null;
      }
      this.#diagnostic("saved_reply_dropped");
      void this.#pump();
      return;
    }
    // The authorizer is owner code: it may have replaced this transfer or claimed
    // the send slot. Whoever holds the slot now resumes the work when it settles.
    if (this.#sending || this.#savedTransfer !== transfer) return;
    const bytes = transfer.frames[transfer.index];
    if (transfer.index === transfer.frames.length - 1 && this.#savedOp === transfer.op) this.#savedOp = null;
    this.#sending = true;
    this.#savedTurn = false;
    this.#auxiliaryLast = "saved";
    let written: Promise<void>;
    try {
      written = this.#channel.send(bytes);
    } catch {
      written = Promise.reject(new Error("send rejected"));
    }
    void written.then(() => {
      this.#sending = false;
      if (this.#savedTransfer !== transfer) {
        // Superseded or retired while writing; this write still frees the slot.
        this.#drain();
        return;
      }
      transfer.index += 1;
      if (transfer.index >= transfer.frames.length) {
        this.#savedTransfer = null;
        this.#diagnostic("saved_window_sent", { rows: transfer.rows, pages: transfer.pageCount });
      }
      this.#drain();
    }, () => {
      this.#sending = false;
      if (this.#savedTransfer !== transfer) {
        this.#drain();
        return;
      }
      this.#savedTransfer = null;
      if (this.#savedOp === transfer.op) this.#savedOp = null;
      this.#diagnostic("send_failed");
      // A failed write breaks ordering for every frame behind it, exactly as for a
      // roster frame: the channel is closed through its bounded API.
      this.#terminateSubscription("send_failed", "send_failed", { closeChannel: true });
    });
  }

  /**
   * Dispatch one coalesced policy publication for this binding's current run: only
   * when Saved was negotiated, the subscription is live, and its run has a
   * complete published snapshot. The live policy is read HERE, at the actual
   * write, under a fresh generation: a reentrant notification during that read or
   * the authorizer callout supersedes this dispatch (it never writes the older
   * value), and an unchanged value is not re-sent. Description only — the server
   * re-checks the live policy itself on every delete.
   */
  #dispatchSavedPolicy(): void {
    this.#savedPolicyDirty = false;
    const hostRunId = this.#subscriptionRun;
    if (!this.#savedNegotiated()
      || hostRunId === null
      || !this.#savedRunCurrent(hostRunId)
      || this.#publishedRun !== hostRunId) {
      void this.#pump();
      return;
    }
    this.#policyGeneration += 1;
    const generation = this.#policyGeneration;
    const deleteExposed = this.#readDeleteExposed();
    // A nested dispatch already handled a newer read: this one is obsolete.
    if (generation !== this.#policyGeneration) return;
    if (this.#sending) {
      // Still the current publication, but other work (for example a roster
      // transfer the policy callback triggered) took the slot meanwhile: keep the
      // publication queued so it is dispatched, read fresh, once the slot frees.
      this.#savedPolicyDirty = true;
      return;
    }
    const authorized = this.#savedStillAuthorized(hostRunId) && this.#publishedRun === hostRunId;
    if (generation !== this.#policyGeneration) return;
    if (this.#sending) {
      this.#savedPolicyDirty = true;
      return;
    }
    if (!authorized || this.#savedPolicyDirty) {
      // Unauthorized: nothing is described. Re-notified meanwhile: the pump
      // dispatches a fresh read instead of this possibly older one.
      void this.#pump();
      return;
    }
    const sent = this.#policySent;
    if (sent !== null && sent.hostRunId === hostRunId && sent.deleteExposed === deleteExposed) {
      void this.#pump();
      return;
    }
    const bytes = this.#encodeSaved({ type: "saved_policy", hostRunId, deleteExposed });
    if (bytes === null) {
      void this.#pump();
      return;
    }
    const record = Object.freeze({ hostRunId, deleteExposed });
    this.#policySent = record;
    this.#sendSavedControl(bytes, () => {
      if (this.#policySent === record) this.#policySent = null;
      this.#diagnostic("saved_reply_dropped");
    });
    this.#diagnostic("saved_policy_sent");
  }

  // -------------------------------------------------------- review settings

  /**
   * Re-read the live Review-settings opt-in and publish it for this binding's
   * current run. Description only; every request remains independently gated.
   */
  notifyReviewSettingsPolicy(): void {
    if (!this.#reviewSettingsNegotiated()) return;
    this.#reviewSettingsPolicyDirty = true;
    void this.#drain();
  }

  #reviewSettingsNegotiated(): boolean {
    return this.#reviewSettings !== null
      && this.#capabilities.includes(ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY);
  }

  #reviewSettingsRunCurrent(hostRunId: string): boolean {
    return this.#runIsCurrent(hostRunId);
  }

  /** Binding live and authorized, re-proved after the injected authorizer callout. */
  #reviewSettingsBindingAuthorized(): boolean {
    return this.#bindingAuthorized();
  }

  /** Live run and binding grant, with both re-proved around owner callbacks. */
  #reviewSettingsRunAuthorized(hostRunId: string): boolean {
    return this.#runAuthorized(hostRunId);
  }

  /**
   * The complete reusable live proof: the exact run, the exact proved peer's
   * current receiving grant, and the owner's live opt-in — with the lifecycle,
   * run, and grant re-proved after each arbitrary owner callback. It can be
   * retained by the provider for a later publication point; it is never a lease.
   */
  #reviewSettingsStillAuthorized(hostRunId: string, generation: number): boolean {
    // Keep the opt-in read and second binding proof between these lifetime
    // checks. A same-run resubscribe during either callback must not skip them.
    if (this.#subscriptionGeneration !== generation) return false;
    if (!this.#reviewSettingsRunAuthorized(hostRunId)) return false;
    if (!this.#readReviewSettingsEnabled()) return false;
    if (!this.#reviewSettingsBindingAuthorized()) return false;
    return this.#runGenerationIsCurrent(hostRunId, generation);
  }

  /** The LIVE opt-in. Absent, non-`true`, or throwing means disabled. */
  #readReviewSettingsEnabled(): boolean {
    const reviewSettings = this.#reviewSettings;
    if (reviewSettings === null) return false;
    try {
      return reviewSettings.exposed() === true;
    } catch {
      return false;
    }
  }

  /**
   * Admit one Review-settings request. The same closed admission rules apply to
   * load and save independently: negotiated capability, unfenced post-hello
   * channel, exact proved peer with the current grant, a fresh per-binding
   * sequence, the exact run of this binding's live subscription, and the live
   * opt-in. Only then is the provider reached (load) or its save assembly opened.
   * A duplicate, stale, busy, or opted-out request is answered with one fixed
   * refusal and never reaches the provider.
   */
  #onReviewSettingsBegin(frame: RosterBridgeReviewSettingsBeginFrame): void {
    if (this.#state === "finished") return;
    if (!this.#reviewSettingsNegotiated()) {
      // Never acknowledged for this channel: outside the negotiated protocol.
      this.#violation();
      return;
    }
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    if (this.#state === "awaiting_hello") {
      this.#violation();
      return;
    }
    if (frame.requestId !== String(frame.sequence)) {
      // This lane's request ID is exactly the canonical decimal sequence; a
      // mismatched pair could otherwise reopen an ID that already has an answer.
      this.#violation();
      return;
    }
    // Consume fresh IDs even when the live grant is unavailable. A denied
    // request must never become a fresh attempt when that grant returns.
    const fresh = frame.sequence > this.#reviewSettingsSequence;
    if (fresh) this.#reviewSettingsSequence = frame.sequence;
    const generation = this.#subscriptionGeneration;
    if (!this.#reviewSettingsBindingAuthorized()) {
      if (frame.operation === "save") this.#discardReviewSettingsSave(frame.requestId);
      this.#diagnostic("review_settings_refused");
      return;
    }
    const active = this.#reviewSettingsOp;
    if (active !== null && active.requestId === frame.requestId) {
      // A conflicting begin for the one active request. While its save payload is
      // still being assembled the owner has not run anything, so abort that
      // assembly and answer this request with one honest refusal. Once the
      // provider has been invoked, a duplicate begin must stay silent: a
      // contradictory refusal for the same request id would be a false claim
      // about work that may already be in progress.
      if (active.kind === "save" && this.#reviewSettingsAssembly?.op === active) {
        this.#discardReviewSettingsAssembly();
        this.#reviewSettingsOp = null;
        this.#writeReviewSettingsRefusal(frame.requestId, "duplicate");
      }
      return;
    }
    if (!fresh) {
      if (frame.operation === "save") this.#discardReviewSettingsSave(frame.requestId);
      return;
    }
    if (this.#reviewSettingsOp !== null || this.#reviewSettingsProviderActive) {
      if (frame.operation === "save") this.#discardReviewSettingsSave(frame.requestId);
      this.#writeReviewSettingsRefusal(frame.requestId, "busy");
      return;
    }
    if (!this.#reviewSettingsRunCurrent(frame.hostRunId)) {
      if (frame.operation === "save") this.#discardReviewSettingsSave(frame.requestId);
      this.#writeReviewSettingsRefusal(frame.requestId, "stale");
      return;
    }
    if (!this.#readReviewSettingsEnabled()) {
      // The live opt-in is checked for every operation, independently of any
      // previously advertised policy description.
      if (frame.operation === "save") this.#discardReviewSettingsSave(frame.requestId);
      this.#writeReviewSettingsRefusal(frame.requestId, "policy");
      return;
    }
    if (!this.#reviewSettingsStillAuthorized(frame.hostRunId, generation)
      || this.#reviewSettingsSequence !== frame.sequence
      || this.#reviewSettingsOp !== null
      || this.#reviewSettingsProviderActive) {
      if (frame.operation === "save") this.#discardReviewSettingsSave(frame.requestId);
      this.#diagnostic("review_settings_refused");
      return;
    }
    this.#forgetDiscardedReviewSettingsSave(frame.requestId);
    const op: ReviewSettingsOp = Object.freeze({
      kind: frame.operation,
      requestId: frame.requestId,
      hostRunId: frame.hostRunId,
      subscriptionGeneration: generation,
    });
    this.#reviewSettingsOp = op;
    if (frame.operation === "load") {
      this.#diagnostic("review_settings_accepted");
      this.#invokeReviewSettings(op, Object.freeze({
        kind: "load",
        hostRunId: frame.hostRunId,
        peerKey: this.#reviewSettingsPeerKey(),
      }));
      return;
    }
    const assembler = ReviewSettingsPayloadAssembler.begin(frame.bytes, frame.sha256);
    if (assembler === null) {
      this.#reviewSettingsOp = null;
      if (frame.operation === "save") this.#discardReviewSettingsSave(frame.requestId);
      this.#violation();
      return;
    }
    const timer = setTimeout(() => {
      if (this.#reviewSettingsAssembly?.op !== op) return;
      this.#discardReviewSettingsAssembly();
      if (this.#reviewSettingsOp === op) this.#reviewSettingsOp = null;
      // Incomplete submission is unobservable; no provider is reached and no
      // fabricated answer is written. The requester learns `unknown` on its own
      // finite deadline.
    }, this.#bounds.createResultTimeoutMs);
    timer.unref?.();
    this.#reviewSettingsAssembly = { op, assembler, timer };
    this.#diagnostic("review_settings_accepted");
  }

  /**
   * Continue the one announced save payload. Only the exact ordered fragments
   * and then the exact announced count/size/digest can dispatch; a duplicate,
   * out-of-order, oversized, stale, or no-longer-opt-in transfer is discarded
   * before the provider is reached.
   */
  #onReviewSettingsContinuation(
    frame: Extract<RosterBridgeReviewSettingsFrame, { type: "review_settings_chunk" | "review_settings_end" }>,
  ): void {
    if (this.#state === "finished") return;
    if (!this.#reviewSettingsNegotiated()) {
      this.#violation();
      return;
    }
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    if (this.#state === "awaiting_hello") {
      this.#violation();
      return;
    }
    const assembly = this.#reviewSettingsAssembly;
    if (assembly === null || assembly.op.requestId !== frame.requestId) {
      // A refused begin, an aborted duplicate, an opted-out assembly, an expired
      // assembly, or a retired save may still have ordered fragments in flight.
      // Those are discarded by bounded request-id correlation; they are not a
      // protocol violation and never fence the shared roster channel.
      if (this.#isDiscardedReviewSettingsSave(frame.requestId)) return;
      this.#violation();
      return;
    }
    const op = assembly.op;
    const authorized = this.#reviewSettingsStillAuthorized(op.hostRunId, op.subscriptionGeneration);
    if (this.#reviewSettingsAssembly !== assembly || this.#reviewSettingsOp !== op) return;
    if (!authorized) {
      this.#discardReviewSettingsAssembly();
      if (this.#reviewSettingsOp === op) this.#reviewSettingsOp = null;
      this.#diagnostic("review_settings_refused");
      return;
    }
    if (frame.type === "review_settings_chunk") {
      if (assembly.assembler.add(frame.index, frame.data)) return;
      this.#discardReviewSettingsAssembly();
      if (this.#reviewSettingsOp === op) this.#reviewSettingsOp = null;
      this.#violation();
      return;
    }
    this.#discardReviewSettingsAssembly();
    const payload = assembly.assembler.complete(frame.chunks);
    if (payload === null || !isReviewSettingsJsonPayload(payload)) {
      if (this.#reviewSettingsOp === op) this.#reviewSettingsOp = null;
      this.#violation();
      return;
    }
    this.#invokeReviewSettings(op, Object.freeze({
      kind: "save",
      hostRunId: op.hostRunId,
      peerKey: this.#reviewSettingsPeerKey(),
      payload,
    }));
  }

  /** The authenticated peer identity as data for one provider request. */
  #reviewSettingsPeerKey(): { readonly keyId: string; readonly fingerprint: string } {
    return Object.freeze({
      keyId: this.peerKey.keyId,
      fingerprint: this.peerKey.fingerprint,
    });
  }

  /**
   * Reach the owner's one provider from a detached continuation, after one last
   * live proof, and hand it a reusable guard for its own later checks. A rejected
   * or throwing provider is honestly `unknown`; nothing is retried or replayed.
   */
  #invokeReviewSettings(op: ReviewSettingsOp, request: OwnerReviewSettingsRequest): void {
    const handler = this.#reviewSettings?.handle;
    if (handler === undefined) {
      this.#completeReviewSettings(op, { kind: "unknown" }, false);
      return;
    }
    const stillAuthorized: OwnerReviewSettingsGuard = () =>
      this.#reviewSettingsStillAuthorized(op.hostRunId, op.subscriptionGeneration);
    void Promise.resolve()
      .then(async () => {
        if (this.#reviewSettingsOp !== op) return;
        const authorized = stillAuthorized();
        if (this.#reviewSettingsOp !== op) return;
        if (!authorized) {
          this.#completeReviewSettings(op, { kind: "unknown" }, false);
          return;
        }
        this.#reviewSettingsProviderActive = true;
        let facts: OwnerReviewSettingsFacts = { kind: "unknown" };
        try {
          const answer = await handler(request, stillAuthorized);
          if (isOwnerReviewSettingsFacts(answer)) facts = answer;
        } catch {
          // An invoked failure does not establish a positive result.
        } finally {
          this.#reviewSettingsProviderActive = false;
        }
        this.#completeReviewSettings(op, facts, true);
      })
      .catch(() => this.#completeReviewSettings(op, { kind: "unknown" }, false));
  }

  /**
   * Answer one completed operation. The live grant, exact run, and live opt-in
   * are re-proved immediately before any result or payload frame is queued. A
   * load is answered only by its complete bounded payload transfer; a fixed
   * `accepted` result exists only for a save.
   */
  #completeReviewSettings(
    op: ReviewSettingsOp,
    facts: OwnerReviewSettingsFacts,
    providerReturned: boolean,
  ): void {
    if (this.#reviewSettingsOp !== op) return;
    if (this.#state === "finished" || this.#fenced) {
      this.#reviewSettingsOp = null;
      this.#diagnostic("review_settings_reply_dropped");
      return;
    }
    const authorized = this.#reviewSettingsStillAuthorized(op.hostRunId, op.subscriptionGeneration);
    if (this.#reviewSettingsOp !== op) return;
    if (!authorized) {
      this.#releaseReviewSettingsOp(op);
      this.#diagnostic(this.#createBindingIsLive() ? "review_settings_refused" : "review_settings_reply_dropped");
      return;
    }
    if (!providerReturned || !isOwnerReviewSettingsFacts(facts)) {
      this.#queueReviewSettingsResult(op, { kind: "unknown" });
      return;
    }
    if (op.kind === "load") {
      if (facts.kind === "refused") {
        this.#queueReviewSettingsResult(op, { kind: "refused", reason: facts.reason });
        return;
      }
      if (facts.kind !== "accepted" || facts.payload === undefined) {
        // A load is answered only by a payload transfer, so an acceptance that
        // carries a save receipt instead (or nothing) is not this lane's answer.
        this.#queueReviewSettingsResult(op, { kind: "unknown" });
        return;
      }
      const envelope = encodeReviewSettingsEnvelope(facts.payload, this.#bounds.maxFrameBytes);
      if (envelope === null) {
        this.#queueReviewSettingsResult(op, { kind: "refused", reason: "limit" });
        return;
      }
      const frames: Buffer[] = [];
      try {
        frames.push(this.#encodeReviewSettings({
          type: "review_settings_payload_begin",
          requestId: op.requestId,
          hostRunId: op.hostRunId,
          bytes: envelope.bytes,
          sha256: envelope.sha256,
        }, true));
        let index = 0;
        for (const part of envelope.chunks) {
          frames.push(this.#encodeReviewSettings({
            type: "review_settings_payload_chunk",
            requestId: op.requestId,
            index: index++,
            data: part.toString("base64"),
          }, true));
        }
        frames.push(this.#encodeReviewSettings({
          type: "review_settings_payload_end",
          requestId: op.requestId,
          chunks: index,
        }, true));
      } catch {
        this.#queueReviewSettingsResult(op, { kind: "unknown" });
        return;
      }
      this.#reviewSettingsTransfer = {
        op,
        hostRunId: op.hostRunId,
        frames: Object.freeze(frames),
        index: 0,
      };
      void this.#drain();
      return;
    }
    if (facts.kind === "accepted" && facts.payload !== undefined) {
      // A save answer never carries a payload; a provider that supplies one has
      // produced something this lane cannot represent.
      this.#queueReviewSettingsResult(op, { kind: "unknown" });
      return;
    }
    if (facts.kind === "accepted") {
      // A save acceptance is fitted to this channel's actual result budget, so
      // a receipt that does not fit degrades into its exact remainder count
      // instead of dropping the whole confirmed result.
      this.#queueReviewSettingsSaveAcceptance(op, facts.receipt);
      return;
    }
    this.#queueReviewSettingsResult(op, facts.kind === "refused"
      ? { kind: "refused", reason: facts.reason }
      : { kind: "unknown" });
  }

  #encodeReviewSettings(
    frame: RosterBridgeReviewSettingsFrame | RosterBridgeFrame,
    report = false,
  ): Buffer {
    try {
      return encodeRosterBridgeFrame(frame, this.#bounds);
    } catch (error) {
      if (report) this.#diagnostic("review_settings_reply_dropped");
      throw error;
    }
  }

  /** Queue one fixed result for the accepted operation's shared send slot. */
  #queueReviewSettingsResult(op: ReviewSettingsOp, outcome: ReviewSettingsOutcome): void {
    const bytes = this.#encodeReviewSettingsOutcome(op, outcome);
    if (bytes === null) {
      this.#releaseReviewSettingsOp(op);
      void this.#drain();
      return;
    }
    this.#reviewSettingsResult = { op, bytes };
    void this.#drain();
  }

  /**
   * Encode one result frame exactly as this channel would send it, or null when
   * it cannot fit the negotiated frame bound. A fitted save acceptance is
   * measured through this same path, so the receipt that is queued is the one
   * that actually fits.
   */
  #encodeReviewSettingsOutcome(op: ReviewSettingsOp, outcome: ReviewSettingsOutcome): Buffer | null {
    try {
      return this.#encodeReviewSettings({
        type: "review_settings_result",
        requestId: op.requestId,
        outcome,
      });
    } catch {
      return null;
    }
  }

  /**
   * Queue one positively confirmed save acceptance whose receipt is fitted to
   * the real encoded result budget. The exact total is preserved: every identity
   * that does not fit becomes part of `additionalDisabledCount`, down to a
   * count-only receipt. If not even that fits, the result is dropped rather than
   * reported as a clean success, so a confirmed auto-disable is never hidden and
   * the requester honestly learns `unknown` from its own deadline.
   */
  #queueReviewSettingsSaveAcceptance(
    op: ReviewSettingsOp,
    receipt: ReviewSettingsSaveReceipt | undefined,
  ): void {
    if (receipt === undefined) {
      this.#queueReviewSettingsResult(op, { kind: "accepted" });
      return;
    }
    const total = receipt.disabledTaskIds.length + receipt.additionalDisabledCount;
    for (let listed = receipt.disabledTaskIds.length; listed >= 0; listed--) {
      const outcome: ReviewSettingsOutcome = {
        kind: "accepted",
        receipt: {
          disabledTaskIds: receipt.disabledTaskIds.slice(0, listed),
          additionalDisabledCount: total - listed,
        },
      };
      const bytes = this.#encodeReviewSettingsOutcome(op, outcome);
      if (bytes === null) continue;
      this.#reviewSettingsResult = { op, bytes };
      void this.#drain();
      return;
    }
    this.#releaseReviewSettingsOp(op);
    void this.#drain();
  }

  /**
   * Queue one fixed pre-invocation refusal for exactly this request id. At most
   * one waits for the shared send slot; further refusals are dropped rather than
   * accumulated, and the requester then learns `unknown` from its own deadline.
   */
  #writeReviewSettingsRefusal(
    requestId: string,
    reason: ReviewSettingsRefusalReason,
  ): void {
    this.#diagnostic("review_settings_refused");
    if (this.#reviewSettingsRefusal !== null) {
      this.#diagnostic("review_settings_reply_dropped");
      return;
    }
    let bytes: Buffer;
    try {
      bytes = this.#encodeReviewSettings({
        type: "review_settings_result",
        requestId,
        outcome: { kind: "refused", reason },
      });
    } catch {
      return;
    }
    this.#reviewSettingsRefusal = bytes;
    void this.#drain();
  }

  #discardReviewSettingsAssembly(): void {
    const assembly = this.#reviewSettingsAssembly;
    if (assembly === null) return;
    clearTimeout(assembly.timer);
    this.#reviewSettingsAssembly = null;
    // A save whose assembly was retired may still have ordered fragments in
    // flight. Remember its id (bounded) so those fragments are discarded rather
    // than fencing the shared roster channel.
    if (assembly.op.kind === "save") this.#discardReviewSettingsSave(assembly.op.requestId);
  }

  #discardReviewSettingsSave(requestId: string): void {
    if (this.#discardedReviewSettingsSaves.has(requestId)) return;
    this.#discardedReviewSettingsSaves.add(requestId);
    this.#discardedReviewSettingsSaveOrder.push(requestId);
    while (this.#discardedReviewSettingsSaveOrder.length > MAX_DISCARDED_REVIEW_SETTINGS_SAVES) {
      const oldest = this.#discardedReviewSettingsSaveOrder.shift();
      if (oldest !== undefined) this.#discardedReviewSettingsSaves.delete(oldest);
    }
  }

  #isDiscardedReviewSettingsSave(requestId: string): boolean {
    return this.#discardedReviewSettingsSaves.has(requestId);
  }

  #forgetDiscardedReviewSettingsSave(requestId: string): void {
    if (!this.#discardedReviewSettingsSaves.delete(requestId)) return;
    const index = this.#discardedReviewSettingsSaveOrder.indexOf(requestId);
    if (index >= 0) this.#discardedReviewSettingsSaveOrder.splice(index, 1);
  }

  /** Release every delivery-side reference to one finished/abandoned operation. */
  #releaseReviewSettingsOp(op: ReviewSettingsOp): void {
    if (op.kind === "save") this.#discardReviewSettingsSave(op.requestId);
    if (this.#reviewSettingsOp === op) this.#reviewSettingsOp = null;
    if (this.#reviewSettingsAssembly?.op === op) this.#discardReviewSettingsAssembly();
    if (this.#reviewSettingsTransfer?.op === op) this.#reviewSettingsTransfer = null;
    if (this.#reviewSettingsResult?.op === op) this.#reviewSettingsResult = null;
  }

  #reviewSettingsControlPending(): boolean {
    return this.#reviewSettingsResult !== null
      || this.#reviewSettingsRefusal !== null
      || this.#reviewSettingsPolicyDirty;
  }

  /**
   * Write the next Review-settings control frame through the shared send slot:
   * the accepted operation's result first, then one waiting refusal, then one
   * coalesced live policy publication. The live grant/run/opt-in are re-proved at
   * the actual write, and a result released by teardown meanwhile is left alone.
   */
  #pumpReviewSettingsControl(): void {
    const result = this.#reviewSettingsResult;
    if (result !== null) {
      const deliverable = this.#reviewSettingsStillAuthorized(
        result.op.hostRunId,
        result.op.subscriptionGeneration,
      );
      if (this.#sending || this.#reviewSettingsResult !== result) return;
      this.#reviewSettingsResult = null;
      if (this.#reviewSettingsOp === result.op) this.#releaseReviewSettingsOp(result.op);
      if (!deliverable) {
        this.#diagnostic(this.#createBindingIsLive() ? "review_settings_refused" : "review_settings_reply_dropped");
        void this.#pump();
        return;
      }
      this.#sendReviewSettingsControl(result.bytes, () => this.#diagnostic("review_settings_reply_dropped"));
      return;
    }
    const refusal = this.#reviewSettingsRefusal;
    if (refusal !== null) {
      const deliverable = this.#reviewSettingsBindingAuthorized();
      if (this.#sending || this.#reviewSettingsRefusal !== refusal) return;
      this.#reviewSettingsRefusal = null;
      if (!deliverable) {
        this.#diagnostic(this.#createBindingIsLive() ? "review_settings_refused" : "review_settings_reply_dropped");
        void this.#pump();
        return;
      }
      this.#sendReviewSettingsControl(refusal, () => this.#diagnostic("review_settings_reply_dropped"));
      return;
    }
    if (this.#reviewSettingsPolicyDirty) this.#dispatchReviewSettingsPolicy();
  }

  /** One Review-settings control write holding the shared send slot. */
  #sendReviewSettingsControl(bytes: Buffer, onFailed: () => void): void {
    this.#sending = true;
    this.#reviewSettingsTurn = false;
    this.#auxiliaryLast = "review-settings";
    let written: Promise<void>;
    try {
      written = this.#channel.send(bytes);
    } catch {
      written = Promise.reject(new Error("send rejected"));
    }
    void written.then(() => {
      this.#sending = false;
      void this.#drain();
    }, () => {
      this.#sending = false;
      onFailed();
      void this.#drain();
    });
  }

  /**
   * Send the next frame of the one in-flight owner load payload through the
   * shared send slot. The live grant, exact run, and live opt-in are re-proved
   * before EVERY frame; losing any of them discards the rest of the payload
   * without writing a frame, and the requester learns `unknown` from its own
   * deadline. The channel's one request slot is released once the final frame is
   * handed to the transport.
   */
  #pumpReviewSettingsTransfer(transfer: ReviewSettingsTransfer): void {
    if (transfer.index >= transfer.frames.length) {
      if (this.#reviewSettingsTransfer === transfer) this.#reviewSettingsTransfer = null;
      this.#diagnostic("review_settings_payload_sent");
      void this.#pump();
      return;
    }
    if (!this.#reviewSettingsStillAuthorized(transfer.hostRunId, transfer.op.subscriptionGeneration)) {
      if (this.#reviewSettingsTransfer === transfer) {
        this.#reviewSettingsTransfer = null;
        if (this.#reviewSettingsOp === transfer.op) this.#reviewSettingsOp = null;
      }
      this.#diagnostic("review_settings_reply_dropped");
      void this.#pump();
      return;
    }
    if (this.#sending || this.#reviewSettingsTransfer !== transfer) return;
    if (transfer.index === transfer.frames.length - 1 && this.#reviewSettingsOp === transfer.op) {
      this.#reviewSettingsOp = null;
    }
    this.#sending = true;
    this.#reviewSettingsTurn = false;
    this.#auxiliaryLast = "review-settings";
    let written: Promise<void>;
    try {
      written = this.#channel.send(transfer.frames[transfer.index]);
    } catch {
      written = Promise.reject(new Error("send rejected"));
    }
    void written.then(() => {
      this.#sending = false;
      if (this.#reviewSettingsTransfer !== transfer) {
        void this.#drain();
        return;
      }
      transfer.index += 1;
      if (transfer.index >= transfer.frames.length) {
        this.#reviewSettingsTransfer = null;
        this.#diagnostic("review_settings_payload_sent");
      }
      void this.#drain();
    }, () => {
      this.#sending = false;
      if (this.#reviewSettingsTransfer !== transfer) {
        void this.#drain();
        return;
      }
      this.#reviewSettingsTransfer = null;
      if (this.#reviewSettingsOp === transfer.op) this.#reviewSettingsOp = null;
      this.#diagnostic("send_failed");
      // A failed settings frame breaks ordering for every frame behind it, exactly
      // as for a roster or Saved frame: close through the bounded API.
      this.#terminateSubscription("send_failed", "send_failed", { closeChannel: true });
    });
  }

  /**
   * Dispatch one coalesced opt-in publication for this binding's current run:
   * only when the exchange was negotiated, the subscription is live, and its run
   * has a complete published snapshot. The live opt-in is read HERE, at the
   * actual write, under a fresh generation, so a reentrant notification during
   * that read or the authorizer callout supersedes this dispatch and never
   * publishes the older value. It is a description, never authority.
   */
  #dispatchReviewSettingsPolicy(): void {
    this.#reviewSettingsPolicyDirty = false;
    const hostRunId = this.#subscriptionRun;
    if (!this.#reviewSettingsNegotiated()
      || hostRunId === null
      || !this.#reviewSettingsRunCurrent(hostRunId)
      || this.#publishedRun !== hostRunId) {
      void this.#pump();
      return;
    }
    this.#reviewSettingsPolicyGeneration += 1;
    const generation = this.#reviewSettingsPolicyGeneration;
    const enabled = this.#readReviewSettingsEnabled();
    if (generation !== this.#reviewSettingsPolicyGeneration) return;
    if (this.#sending) {
      this.#reviewSettingsPolicyDirty = true;
      return;
    }
    // Policy publication describes even a disabled opt-in, so it needs the live
    // binding and exact run, but not the opt-in value itself.
    const authorized = this.#reviewSettingsRunAuthorized(hostRunId) && this.#publishedRun === hostRunId;
    if (generation !== this.#reviewSettingsPolicyGeneration) return;
    if (this.#sending) {
      this.#reviewSettingsPolicyDirty = true;
      return;
    }
    if (!authorized || this.#reviewSettingsPolicyDirty) {
      void this.#pump();
      return;
    }
    const sent = this.#reviewSettingsPolicySent;
    if (sent !== null && sent.hostRunId === hostRunId && sent.enabled === enabled) {
      void this.#pump();
      return;
    }
    let bytes: Buffer;
    try {
      bytes = this.#encodeReviewSettings({
        type: "review_settings_policy",
        hostRunId,
        enabled,
      });
    } catch {
      void this.#pump();
      return;
    }
    const record = Object.freeze({ hostRunId, enabled });
    this.#reviewSettingsPolicySent = record;
    this.#sendReviewSettingsControl(bytes, () => {
      if (this.#reviewSettingsPolicySent === record) this.#reviewSettingsPolicySent = null;
      this.#diagnostic("review_settings_reply_dropped");
    });
    this.#diagnostic("review_settings_policy_sent");
  }

  #onInventory(snapshot: OwningHostInventorySnapshot | undefined): void {
    if (snapshot !== undefined) this.#observedAt.set(snapshot, performance.now());
    if (this.#installing) {
      // Nothing is published or sent yet: retain the newest observation (or the
      // unavailability) for the subscription that is about to be installed.
      if (snapshot === undefined) this.#installUnavailable = true;
      else if (this.#pending === null || snapshot.revision > this.#pending.revision) this.#pending = snapshot;
      return;
    }
    if (this.#state !== "subscribed") return;
    if (snapshot === undefined) {
      this.#terminateSubscription("unavailable", "source_unavailable");
      return;
    }
    if (this.#subscriptionRun !== null && snapshot.hostRunId !== this.#subscriptionRun) {
      // Rows from two manager runs can never be blended into one roster.
      this.#terminateSubscription("run_changed", "run_changed");
      return;
    }
    // Admission uses the newest owner observation even if it has not yet been
    // published (e.g. the outgoing transfer or a catalog probe is held).
    if (this.#nativeNameNegotiated()
      && (this.#nativeNameInventory === null || snapshot.revision > this.#nativeNameInventory.revision)) {
      this.#nativeNameInventory = snapshot;
    }
    if (snapshot.hostRunId === this.#publishedRun && snapshot.revision <= this.#publishedRevision) return;
    if (this.#pending !== null && snapshot.revision <= this.#pending.revision) return;
    const replaced = this.#pending !== null;
    this.#pending = snapshot;
    if (replaced) this.#diagnostic("snapshot_pending_replaced");
    // With no transfer in flight this newer snapshot starts immediately; with one
    // in flight it waits as the single newest-wins pending snapshot.
    void this.#drain();
  }

  /**
   * Move work forward: start the newest retained snapshot when nothing is in
   * flight, then continue the in-flight transfer one guarded frame at a time.
   * A transfer that could not be built has already reported its terminal
   * failure, so this simply has nothing to send.
   */
  #drain(): void {
    if (this.#sending) return;
    if (this.#state === "finished" || this.#fenced) return;
    if (this.#state === "subscribed" && this.#transfer === null && this.#preparing === null) {
      const pending = this.#pending;
      if (pending !== null) {
        this.#pending = null;
        this.#beginTransfer(pending);
      }
    }
    // Always reach the pump: Saved-only work (a window, a fixed result, a policy
    // publication) must progress even when no roster transfer or snapshot waits.
    // With no Saved work the pump finds nothing and the roster path is unchanged.
    void this.#pump();
  }

  #beginTransfer(snapshot: OwningHostInventorySnapshot): void {
    if (this.#state !== "subscribed") return;
    if (this.#transfer !== null) return;
    if (this.#preparing !== null) {
      // A catalog/observation read is in progress for this subscription: keep the
      // newer observation as the single newest-wins pending snapshot instead of
      // losing it.
      if (this.#pending === null || snapshot.revision > this.#pending.revision) this.#pending = snapshot;
      return;
    }
    const subscriptionId = this.#subscriptionId;
    if (subscriptionId === null) return;
    const rows = this.#projectRows(snapshot);
    if (rows === null) return;
    const nativeRead = this.#nativeNegotiated();
    const observationRead = this.#hostObservationNegotiated();
    if (!nativeRead && !observationRead) {
      this.#buildTransfer(subscriptionId, snapshot, rows, null, false);
      return;
    }
    // Sample once per subscription (including an explicit resync). Ordinary
    // busy/idle pushes must not wait on disk probes or start new processes.
    const catalog = nativeRead ? this.#readNativeTargets(this.#bounds.snapshotStartTimeoutMs) : null;
    let observation: HostObservation | null | Promise<HostObservation | null> = this.#subscriptionObservation ?? null;
    if (this.#subscriptionObservation === undefined && observationRead) {
      const force = this.#observationSubscriptionStarted;
      this.#observationSubscriptionStarted = true;
      observation = this.#readHostObservation(Math.min(
        HOST_OBSERVATION_READ_TIMEOUT_MS,
        Math.floor(this.#bounds.snapshotStartTimeoutMs / 2),
      ), force);
    }
    if (!(catalog instanceof Promise) && !(observation instanceof Promise)) {
      this.#buildTransfer(subscriptionId, snapshot, rows, catalog, nativeRead, observation);
      return;
    }
    // Either asynchronous read holds the one preparation slot. The send slot
    // stays free for Saved work, and the answer commits only if this exact
    // subscription and run are still live when both answers have settled.
    const preparing = Object.freeze({ subscriptionId, hostRunId: snapshot.hostRunId });
    this.#preparing = preparing;
    void Promise.all([Promise.resolve(catalog), Promise.resolve(observation)]).then(([resolvedCatalog, resolvedObservation]) => {
      this.#completePreparedTransfer(preparing, snapshot, rows, resolvedCatalog, resolvedObservation, nativeRead);
    });
  }

  /**
   * Commit asynchronously read native/observation facts, or nothing. The scope
   * is re-proved first: a retired, replaced, or fenced subscription (the
   * retirement already cleared the marker), or another run, commits nothing. A
   * newer observation of the SAME run retains newest-wins behavior: its rows
   * are published with the catalog and machine observation just read for this
   * transfer. Machine facts are not revision-scoped, and the grant is re-proved
   * by the pump before every frame.
   */
  #completePreparedTransfer(
    preparing: { readonly subscriptionId: string; readonly hostRunId: string },
    snapshot: OwningHostInventorySnapshot,
    rows: RemoteSessionMetadata[],
    catalog: readonly RemoteNativeCliTarget[] | null,
    observation: HostObservation | null,
    nativeRead: boolean,
  ): void {
    if (this.#preparing !== preparing) return;
    this.#preparing = null;
    if (this.#state !== "subscribed"
      || this.#fenced
      || this.#subscriptionId !== preparing.subscriptionId
      || this.#subscriptionRun !== preparing.hostRunId
      || snapshot.hostRunId !== preparing.hostRunId) {
      this.#drain();
      return;
    }
    let source = snapshot;
    let sourceRows: RemoteSessionMetadata[] | null = rows;
    const newer = this.#pending;
    if (newer !== null && newer.hostRunId === preparing.hostRunId && newer.revision > snapshot.revision) {
      this.#pending = null;
      source = newer;
      sourceRows = this.#projectRows(newer);
      if (sourceRows === null) return;
    }
    this.#buildTransfer(preparing.subscriptionId, source, sourceRows, catalog, nativeRead, observation);
    this.#drain();
  }

  /**
   * Project one owner snapshot onto the wire DTO, or terminate the subscription
   * through the existing path and answer `null`.
   */
  #projectRows(snapshot: OwningHostInventorySnapshot): RemoteSessionMetadata[] | null {
    try {
      // The DTO allowlist is the only way onto the wire: no spread of the owner
      // view, so no agent directory, current file, or other private field.
      // The owner's durable roster slot rides only on a channel that negotiated
      // it; every other peer receives the pre-#477 row shape unchanged. The typed
      // backend identity rides only on a channel that negotiated the native lane,
      // and it copies what the owner row already reports — it is never derived
      // from a label or an absence of Pi telemetry.
      const carryRosterSlots = this.#capabilities.includes(ROSTER_BRIDGE_ROSTER_SLOT_CAPABILITY);
      const carryBackend = this.#nativeNegotiated();
      // The owner row's own applicability declaration rides its own negotiated lane,
      // and it is copied exactly: a row whose observer declared nothing omits the
      // field, so a viewer keeps its unchanged unknown rendering for that row.
      const carryStatusSupport = this.#capabilities.includes(ROSTER_BRIDGE_NATIVE_STATUS_CAPABILITY);
      // #822: the callback state rides only its own negotiated lane.
      const carryCallbackDelivery = this.#capabilities.includes(ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY);
      const carryCallbackPause = this.#capabilities.includes(ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY);
      const carryRecovery = this.#capabilities.includes(ROSTER_BRIDGE_RECOVER_CAPABILITY);
      // Remembered sessions with no process are listed only where a viewer can act
      // on them; every other viewer keeps receiving real rows alone.
      const rows = carryRecovery ? [...snapshot.rows, ...snapshot.unavailableRows ?? []] : snapshot.rows;
      return rows.map((row) => toRemoteSessionMetadata(
        row,
        {
          rosterSlotId: carryRosterSlots,
          backend: carryBackend,
          nativeNameSelection: this.#nativeNameNegotiated(),
          statusSupport: carryStatusSupport,
          callbackDelivery: carryCallbackDelivery,
          callbackPause: carryCallbackPause,
          recovery: carryRecovery,
        },
      ));
    } catch (error) {
      this.#terminateSubscription(isRemoteSessionMetadataError(error) ? "row_unrepresentable" : "bad_frame", "snapshot_failed", {
        facts: { revision: snapshot.revision, entries: snapshot.rows.length },
      });
      return null;
    }
  }

  /**
   * Build the one in-flight transfer from projected rows and, on a negotiated
   * native lane, the catalog read for it (`null` there refuses the snapshot whole).
   */
  #buildTransfer(
    subscriptionId: string,
    snapshot: OwningHostInventorySnapshot,
    rows: RemoteSessionMetadata[],
    catalog: readonly RemoteNativeCliTarget[] | null,
    nativeRead = this.#nativeNegotiated(),
    observation: HostObservation | null = null,
  ): void {
    this.#subscriptionObservation = observation;
    let nativeCliTargets: readonly RemoteNativeCliTarget[] | null = null;
    if (nativeRead) {
      if (catalog === null) {
        this.#terminateSubscription("row_unrepresentable", "snapshot_failed", {
          facts: { revision: snapshot.revision, entries: rows.length },
        });
        return;
      }
      // The catalog rides the `snapshot_end` frame, so its transport ceiling is
      // that frame's bound — not the page bound and not a row count. This early
      // check only names the honest `snapshot_too_large` code for a catalog that
      // cannot fit a frame on its own; the authoritative all-or-nothing check is
      // the encoded end frame inside the transfer builder below, so a catalog
      // whose frame overhead no longer fits still refuses the whole snapshot.
      const catalogBytes = Buffer.byteLength(JSON.stringify(catalog), "utf8");
      if (catalogBytes > this.#bounds.maxFrameBytes) {
        this.#terminateSubscription("snapshot_too_large", "snapshot_failed", {
          facts: { revision: snapshot.revision, bytes: catalogBytes, limitBytes: this.#bounds.maxFrameBytes },
        });
        return;
      }
      nativeCliTargets = catalog;
    }
    const startedAt = performance.now();
    try {
      const built = buildRosterBridgeTransfer({
        subscriptionId,
        transferId: randomUUID(),
        hostRunId: snapshot.hostRunId,
        revision: snapshot.revision,
        rows,
        bounds: this.#bounds,
        ...(nativeCliTargets === null ? {} : { nativeCliTargets }),
        ...(observation === null ? {} : { hostObservation: observation }),
      });
      this.#transfer = {
        frames: built.frames,
        transferId: built.transferId,
        hostRunId: built.hostRunId,
        revision: built.revision,
        totalRows: built.totalRows,
        pageCount: built.pageCount,
        rowBytes: encodedRowBytes(rows),
        startedAt,
        waitMs: startedAt - (this.#observedAt.get(snapshot) ?? startedAt),
        index: 0,
      };
    } catch (error) {
      const code = isRosterBridgeProtocolError(error)
        ? rosterBridgeWireCodeForFailure(error.code)
        : "bad_frame";
      this.#terminateSubscription(code, "snapshot_failed", {
        facts: {
          revision: snapshot.revision, entries: rows.length, limitEntries: this.#bounds.maxSnapshotRows,
          bytes: encodedRowBytes(rows),
          limitBytes: this.#bounds.maxSnapshotBytes,
        },
      });
    }
  }

  /**
   * Send the next frame of the one in-flight transfer, guarded immediately before
   * it. The roster transfer and an optional Saved window share this ONE send slot;
   * when both have frames waiting they alternate one frame at a time, so neither
   * can starve the other and no second queue exists. With no Saved window the
   * roster path is exactly what it always was.
   */
  #pump(): void {
    if (this.#sending) return;
    if (this.#state === "finished" || this.#fenced) return;
    const subscribed = this.#state === "subscribed";
    const transfer = subscribed ? this.#transfer : null;
    if (transfer !== null && transfer.index >= transfer.frames.length) {
      this.#transfer = null;
      const firstPublication = this.#publishedRun === null;
      this.#publishedRun = transfer.hostRunId;
      this.#publishedRevision = transfer.revision;
      const durationMs = performance.now() - transfer.startedAt;
      // Every frame was admitted to the socket; only the viewer's own record says it arrived.
      logApplicationEvent({
        event: "network.roster", outcome: "sent",
        ...propagationLevel(firstPublication, transfer.totalRows !== this.#publishedRows),
        peerId: this.#channel.peerKey.keyId, hostRunId: transfer.hostRunId, parentId: this.#subscriptionId ?? undefined,
        correlationId: transfer.transferId, revision: transfer.revision,
        entries: transfer.totalRows, bytes: transfer.rowBytes, durationMs, waitMs: transfer.waitMs,
      });
      this.#publishedRows = transfer.totalRows;
      this.#diagnostic("snapshot_published", { rows: transfer.totalRows, pages: transfer.pageCount });
      const pending = this.#pending;
      this.#pending = null;
      if (pending !== null) this.#beginTransfer(pending);
      // The first complete snapshot of a subscription is when the viewer learns
      // the current run, so the Saved policy description for that run follows it
      // through this same slot. Later roster publications are never Saved
      // authority and publish nothing.
      if (firstPublication && this.#savedNegotiated()) this.#savedPolicyDirty = true;
      // The same first complete snapshot teaches the viewer the current run, so a
      // negotiated Review-settings opt-in description for that run follows it.
      if (firstPublication && this.#reviewSettingsNegotiated()) this.#reviewSettingsPolicyDirty = true;
      void this.#pump();
      return;
    }
    // The Saved family (its bounded control outbox, then its window transfer)
    // alternates with the roster transfer one frame at a time. Saved control
    // frames do not need a subscription (a refusal can answer a request made
    // before one); a Saved window does.
    const savedTransfer = subscribed ? this.#savedTransfer : null;
    const savedControl = this.#savedControlPending();
    const reviewSettingsTransfer = subscribed ? this.#reviewSettingsTransfer : null;
    const reviewSettingsControl = this.#reviewSettingsControlPending();
    const savedReady = (savedControl || savedTransfer !== null) && (transfer === null || this.#savedTurn);
    const reviewSettingsReady = (reviewSettingsControl || reviewSettingsTransfer !== null)
      && (transfer === null || this.#reviewSettingsTurn);
    // The two auxiliary families alternate one frame at a time, both with the
    // roster transfer and with each other, so neither can starve the other or the
    // roster. With only one family waiting this is exactly its old path.
    const serveReviewSettings = reviewSettingsReady
      && (!savedReady || this.#auxiliaryLast !== "review-settings");
    if (serveReviewSettings) {
      if (reviewSettingsControl) this.#pumpReviewSettingsControl();
      else if (reviewSettingsTransfer !== null) this.#pumpReviewSettingsTransfer(reviewSettingsTransfer);
      return;
    }
    if (savedReady) {
      if (savedControl) this.#pumpSavedControl();
      else if (savedTransfer !== null) this.#pumpSaved(savedTransfer);
      return;
    }
    if (transfer === null) return;
    // Authorization is re-checked before every protected write, including a
    // page or end frame queued before a revocation.
    if (!this.#authorized()) {
      this.#diagnostic("authorization_refused");
      this.#terminateSubscription("not_authorized", "authorization_refused");
      return;
    }
    // The authorizer is owner code: it may reenter the pump (for example through
    // a Saved policy notification) and take the slot, or retire this transfer.
    // Whoever now owns the slot resumes this work when its write settles.
    if (this.#sending
      || this.#state !== "subscribed"
      || this.#fenced
      || this.#transfer !== transfer) return;
    this.#sending = true;
    this.#savedTurn = true;
    this.#reviewSettingsTurn = true;
    let written: Promise<void>;
    try {
      written = this.#channel.send(transfer.frames[transfer.index]);
    } catch {
      written = Promise.reject(new Error("send rejected"));
    }
    void written.then(() => {
      this.#sending = false;
      // A stop, unsubscribe, or replacement during the write cancels the rest
      // of this transfer; a write already admitted to the socket cannot be
      // recalled and is not claimed as delivered.
      if (this.#state !== "subscribed" || this.#transfer !== transfer) {
        // The flag that kept a replacement's first frame queued is only now free,
        // so the surviving work has to be picked up here rather than waiting for a
        // timeout on the other side.
        this.#drain();
        return;
      }
      transfer.index += 1;
      void this.#pump();
    }, () => {
      this.#sending = false;
      if (this.#transfer !== transfer) {
        // Same reason for the rejection path: this write belongs to a cancelled
        // transfer, but its completion is what unblocks whatever replaced it.
        this.#drain();
        return;
      }
      this.#transfer = null;
      this.#pending = null;
      this.#diagnostic("send_failed");
      this.#terminateSubscription("send_failed", "send_failed", {
        closeChannel: true,
        facts: {
          correlationId: transfer.transferId, revision: transfer.revision, entries: transfer.totalRows,
          bytes: transfer.rowBytes, durationMs: performance.now() - transfer.startedAt,
        },
      });
    });
  }

  /** End the subscription, cancel queued transfers, and retire the source watch once. */
  #retireSubscription(): void {
    this.#transfer = null;
    // A catalog read in progress belongs to this subscription only: whatever it
    // answers later is never committed for a later scope.
    this.#preparing = null;
    this.#pending = null;
    this.#subscriptionRun = null;
    this.#nativeNameInventory = null;
    const watch = this.#watch;
    // Clearing the reference is what makes this once-only per watch: a later
    // explicit subscription installs a new watch with its own retirement.
    this.#watch = null;
    this.#subscriptionId = null;
    this.#subscriptionObservation = undefined;
    this.#subscriptionGeneration += 1;
    if (watch !== null) {
      try {
        watch.unsubscribe();
      } catch {
        // Retirement is best effort and never load-bearing for a session.
      }
    }
    // Saved reads are tied to the live subscription's run, so they end with it.
    // An accepted resume or delete is NOT touched: it keeps running under the
    // owner's own lifecycle. The next subscription republishes its own policy.
    this.#policySent = null;
    this.#abortSavedRead();
    // A Review-settings request names the exact live run, so its delivery state
    // ends with that subscription. The owner's provider is never cancelled; a
    // completion that arrives later has no matching operation and is ignored.
    this.#reviewSettingsPolicySent = null;
    this.#reviewSettingsPolicyDirty = false;
    this.#discardReviewSettingsAssembly();
    const reviewSettingsOp = this.#reviewSettingsOp;
    if (reviewSettingsOp?.kind === "save") {
      this.#discardReviewSettingsSave(reviewSettingsOp.requestId);
    }
    this.#reviewSettingsOp = null;
    this.#reviewSettingsTransfer = null;
    this.#reviewSettingsResult = null;
    this.#reviewSettingsTurn = false;
  }

  #terminateSubscription(
    code: RosterBridgeErrorCode,
    diagnostic: RosterBridgeOwnerDiagnosticCode,
    options: { readonly closeChannel?: boolean; readonly facts?: SnapshotFailureFacts } = {},
  ): void {
    if (this.#state === "finished") return;
    const subscriptionId = this.#subscriptionId;
    this.#logFailure(code, { ...options.facts, parentId: subscriptionId ?? undefined, hostRunId: this.#subscriptionRun ?? undefined });
    this.#retireSubscription();
    this.#diagnostic(diagnostic);
    if (code === "not_authorized") this.#fenced = true;
    if (this.#state === "subscribed") this.#state = "ready";
    if (subscriptionId !== null) {
      this.#sendControl({ type: "error", code, subscriptionId });
    } else {
      this.#sendControl({ type: "error", code });
    }
    // A failed write is not proof the peer saw the abort, so a transport-level
    // failure also closes the protocol channel through its bounded API.
    if (options.closeChannel === true) void this.#closeChannel();
  }

  #logFailure(code: RosterBridgeErrorCode, facts: Omit<ApplicationEvent, "event">): void {
    logApplicationEvent({
      event: "network.roster", level: "warn", outcome: code === "not_authorized" ? "rejected" : "failed",
      reason: ownerFailureReason(code), peerId: this.#channel.peerKey.keyId, ...facts,
    });
  }

  #violation(): void {
    if (this.#state === "finished") return;
    this.#diagnostic("protocol_violation");
    this.#sendControl({ type: "error", code: "bad_frame" });
    this.#fence("bad_frame", { closeChannel: true });
  }

  /** Answer a request on a fenced channel with the same fixed refusal, and nothing else. */
  #refuse(): void {
    if (this.#state === "finished") return;
    this.#sendControl({ type: "error", code: this.#fenceCode });
  }

  /** Stop answering this channel. Metadata only: sessions and the transport stay as they are. */
  #fence(code: RosterBridgeErrorCode, options: { readonly closeChannel?: boolean } = {}): void {
    this.#logFailure(code, { parentId: this.#subscriptionId ?? undefined, hostRunId: this.#subscriptionRun ?? undefined });
    this.#fenced = true;
    this.#fenceCode = code;
    this.#retireSubscription();
    void this.#finish("fenced", options);
  }

  #finish(reason: string, options: { readonly closeChannel?: boolean } = {}): Promise<void> {
    if (this.#stopPromise !== null) return this.#stopPromise;
    this.#stopPromise = (async () => {
      this.#clearHelloTimer();
      const subscriptionId = this.#subscriptionId;
      this.#retireSubscription();
      // Close bookkeeping is network-delivery bookkeeping only. Clearing it does
      // not cancel, roll back, or await the owner's operation: an accepted close
      // keeps running under Main's existing row-stop lifecycle, and its result is
      // dropped rather than claimed after this binding is gone.
      this.#inflightCloses.clear();
      this.#closeRows.clear();
      this.#inflightRecoveries.clear();
      // Create bookkeeping is network-delivery bookkeeping only, for the same
      // reason: an accepted create keeps running under Main's launch lifecycle, and
      // its result is dropped rather than claimed after this binding is gone.
      this.#discardSpawnAssembly();
      this.#inflightCreate = null;
      this.#inflightRename = null;
      // Saved bookkeeping is network-delivery bookkeeping too: a pending resume or
      // delete keeps running under the owner's lifecycle and its result is dropped.
      this.#savedOp = null;
      this.#savedTransfer = null;
      this.#savedResult = null;
      this.#savedRefusal = null;
      this.#savedPolicyDirty = false;
      // Review-settings bookkeeping is delivery-only too: a provider already
      // running keeps its own lifecycle, and its answer is dropped here.
      this.#discardReviewSettingsAssembly();
      this.#reviewSettingsOp = null;
      this.#reviewSettingsTransfer = null;
      this.#reviewSettingsResult = null;
      this.#reviewSettingsRefusal = null;
      this.#reviewSettingsPolicyDirty = false;
      this.#reviewSettingsPolicySent = null;
      this.#discardedReviewSettingsSaves.clear();
      this.#discardedReviewSettingsSaveOrder.length = 0;
      if (this.#state !== "finished") {
        // An owner-initiated stop tells the viewer its observations are no
        // longer current; it never fabricates an empty roster.
        if (subscriptionId !== null && reason === "stopped") {
          this.#sendControl({ type: "error", code: "unavailable", subscriptionId });
        }
        this.#state = "finished";
        if (reason === "stopped") this.#diagnostic("binding_stopped");
      }
      // The binding owns its one view and releases it here. Disposal releases
      // read/resource state only and never cancels accepted resume/delete work.
      const view = this.#savedView;
      this.#savedView = null;
      this.#savedViewDisposed = true;
      if (view !== null) {
        try {
          view.dispose();
        } catch {
          // Disposal is best effort.
        }
      }
      const detach = this.#detach;
      this.#detach = null;
      if (detach !== null) {
        try {
          detach();
        } catch {
          // Detaching is best effort.
        }
      }
      this.#resolveClosed();
      if (options.closeChannel === true) await this.#closeChannel();
    })();
    return this.#stopPromise;
  }

  async #closeChannel(): Promise<void> {
    if (this.#closeRequested) return;
    // Closing is requested by several teardown paths (a failed data write, a failed
    // control write, an explicit stop) and is performed exactly once through the
    // channel's own bounded API.
    this.#closeRequested = true;
    try {
      await this.#channel.close();
    } catch {
      // The channel is already gone; the transport owns its own diagnostics.
    }
  }

  #authorized(): boolean {
    if (this.#fenced) return false;
    try {
      return this.#options.authorizePeer(this.#channel.peerKey) === true;
    } catch {
      // An unavailable authorization decision is no decision at all.
      return false;
    }
  }

  #sendControl(frame: RosterBridgeFrame): void {
    // Control frames carry no roster content. A failure to write one is recorded
    // and owned; it is never reported as a peer-visible notification.
    const writeFailed = (): void => {
      this.#diagnostic("send_failed");
      // A frame the peer never received is not a notification. If this binding has
      // already retired the subscription, silence would leave the viewer presenting
      // a retired snapshot as current with no transfer timer left to notice, so the
      // session ends here and the channel is closed through its bounded API: the
      // viewer then observes transport loss rather than indefinite false freshness.
      this.#fenced = true;
      this.#retireSubscription();
      void this.#finish("send_failed", { closeChannel: true });
      void this.#closeChannel();
    };
    let bytes: Buffer;
    try {
      bytes = encodeRosterBridgeFrame(frame, this.#bounds);
    } catch {
      writeFailed();
      return;
    }
    let written: Promise<void>;
    try {
      written = this.#channel.send(bytes);
    } catch {
      writeFailed();
      return;
    }
    void written.catch(writeFailed);
  }

  #clearHelloTimer(): void {
    if (this.#helloTimer === null) return;
    clearTimeout(this.#helloTimer);
    this.#helloTimer = null;
  }
}

/**
 * Create the owner side of the metadata bridge. Nothing happens until
 * {@link RosterBridgeHost.attach} is called with an admitted channel, and
 * nothing on that channel is readable until the viewer says hello, passes the
 * injected authorization, and subscribes.
 */
export function createRosterBridgeHost(options: RosterBridgeHostOptions): RosterBridgeHost {
  if (options === null || typeof options !== "object") throw new TypeError("roster metadata host requires options");
  if (typeof options.inventory?.watchInventory !== "function") {
    throw new TypeError("roster metadata host requires an inventory watch source");
  }
  if (typeof options.authorizePeer !== "function") {
    // No implicit policy: without an explicit authorizer no metadata is written.
    throw new TypeError("roster metadata host requires an explicit peer authorizer");
  }
  if (options.spawnOwnedSession !== undefined && typeof options.spawnOwnedSession !== "function") {
    throw new TypeError("roster metadata host requires a callable prompted spawn provider");
  }
  if (options.recoverOwnedSession !== undefined && typeof options.recoverOwnedSession !== "function") {
    throw new TypeError("roster metadata host requires a callable recovery provider");
  }
  if (options.hostObservation !== undefined && typeof options.hostObservation !== "function") {
    throw new TypeError("roster metadata host requires a callable host observation provider");
  }
  if (options.renameOwnedSession !== undefined && typeof options.renameOwnedSession !== "function") {
    throw new TypeError("roster metadata host requires a callable rename provider");
  }
  if (options.renameCodexOwnedSession !== undefined
    && typeof options.renameCodexOwnedSession !== "function") {
    throw new TypeError("roster metadata host requires a callable Codex rename provider");
  }
  // The Saved pair is all-or-nothing: a view without a live delete policy (or the
  // reverse) is a partial configuration and is refused rather than defaulted.
  const savedView = options.savedCatalogView;
  const savedPolicy = options.remoteHistoryDeleteExposed;
  let saved: SavedProviders | null = null;
  if (savedView !== undefined || savedPolicy !== undefined) {
    if (typeof savedView !== "function" || typeof savedPolicy !== "function") {
      throw new TypeError("roster metadata host requires a Saved view factory and a live delete policy together");
    }
    saved = Object.freeze({ createView: savedView, deleteExposed: savedPolicy });
  }
  // The Review-settings pair is all-or-nothing for the same reason: a provider
  // without a live opt-in (or the reverse) could not honour the lane honestly.
  const reviewSettingsProvider = options.reviewSettingsProvider;
  const reviewSettingsPolicy = options.remoteReviewSettingsExposed;
  let reviewSettings: ReviewSettingsProviders | null = null;
  if (reviewSettingsProvider !== undefined || reviewSettingsPolicy !== undefined) {
    if (typeof reviewSettingsProvider !== "function" || typeof reviewSettingsPolicy !== "function") {
      throw new TypeError(
        "roster metadata host requires a Review-settings provider and a live remote opt-in together",
      );
    }
    reviewSettings = Object.freeze({ handle: reviewSettingsProvider, exposed: reviewSettingsPolicy });
  }
  // The native pair is all-or-nothing, exactly like Saved: a create provider with
  // no explicit catalog (or the reverse) is a partial configuration and is refused
  // rather than defaulted, so a host can never acknowledge a lane it cannot honour.
  const nativeCreate = options.nativeCreateOwnedSession;
  const nativeTargets = options.nativeCliTargets;
  const nativeAvailability = options.nativeCliAvailability;
  if (nativeAvailability !== undefined && typeof nativeAvailability !== "boolean") {
    throw new TypeError("roster metadata host requires a boolean native availability declaration");
  }
  let native: NativeProviders | null = null;
  if (nativeCreate !== undefined || nativeTargets !== undefined) {
    if (typeof nativeCreate !== "function" || typeof nativeTargets !== "function") {
      throw new TypeError("roster metadata host requires a native create provider and an explicit target catalog together");
    }
    native = Object.freeze({
      create: nativeCreate,
      targets: nativeTargets,
      probesAvailability: nativeAvailability === true,
    });
  } else if (nativeAvailability === true) {
    // A probing declaration describes a provider; without one it describes nothing.
    throw new TypeError("roster metadata host native availability requires the native provider pair");
  }
  // Workspace creation describes the creation providers, so it needs at least one.
  const createWorkspaceSupported = options.createWorkspaceSupported;
  if (createWorkspaceSupported !== undefined && typeof createWorkspaceSupported !== "boolean") {
    throw new TypeError("roster metadata host requires a boolean workspace-creation declaration");
  }
  if (createWorkspaceSupported === true && options.createOwnedSession === undefined
    && options.spawnOwnedSession === undefined && native === null) {
    throw new TypeError("roster metadata host workspace creation requires a creation provider");
  }
  if (options.createWorkspaceResultSupported !== undefined && typeof options.createWorkspaceResultSupported !== "boolean") {
    throw new TypeError("roster metadata host requires a boolean workspace-result declaration");
  }
  if (options.createWorkspaceResultSupported === true && options.createOwnedSession === undefined && native === null) {
    throw new TypeError("roster metadata host workspace results require a New session provider");
  }
  if (options.cloneWorkspaceSupported !== undefined && typeof options.cloneWorkspaceSupported !== "boolean") {
    throw new TypeError("roster metadata host requires a boolean clone declaration");
  }
  if (options.cloneWorkspaceSupported === true && createWorkspaceSupported !== true) {
    // A clone rides the workspace-creation field and its creation providers.
    throw new TypeError("roster metadata host clone support requires workspace creation");
  }
  const bounds = resolveRosterBridgeBounds(options.bounds);
  const bindings = new Set<OwnerBinding>();
  let diagnosticsEnabled = true;
  const diagnostic = (code: RosterBridgeOwnerDiagnosticCode, extra?: { rows?: number; pages?: number }): void => {
    if (!diagnosticsEnabled || options.onDiagnostic === undefined) return;
    try {
      options.onDiagnostic({
        code,
        role: "owner",
        ...(extra?.rows === undefined ? {} : { rows: extra.rows }),
        ...(extra?.pages === undefined ? {} : { pages: extra.pages }),
      });
    } catch {
      diagnosticsEnabled = false;
    }
  };

  const host: RosterBridgeHost = {
    attach(channel: PeerByteChannel): RosterBridgeChannelBinding {
      if (channel === null || typeof channel !== "object" || typeof channel.onMessage !== "function") {
        throw new TypeError("roster metadata host requires a peer byte channel");
      }
      const binding = new OwnerBinding(channel, options, bounds, diagnostic, () => {
        bindings.delete(binding);
      }, saved, native, reviewSettings);
      bindings.add(binding);
      void binding.closed.then(() => {
        bindings.delete(binding);
      });
      return binding;
    },
    get activeBindingCount() {
      return bindings.size;
    },
    get activeSubscriptionCount() {
      let count = 0;
      for (const binding of bindings) if (binding.subscribed) count += 1;
      return count;
    },
    async stopAll(): Promise<void> {
      const current = [...bindings];
      bindings.clear();
      await Promise.allSettled(current.map((binding) => binding.stop()));
    },
    notifySavedPolicy(): void {
      if (saved === null) return;
      // The EXISTING bindings only: no registry, observer list, or replay.
      for (const binding of [...bindings]) {
        try {
          binding.notifySavedPolicy();
        } catch {
          // One binding's failure never blocks another's publication.
        }
      }
    },
    notifyReviewSettingsPolicy(): void {
      if (reviewSettings === null) return;
      // Existing bindings only, description only, and never a replay.
      for (const binding of [...bindings]) {
        try {
          binding.notifyReviewSettingsPolicy();
        } catch {
          // One binding's failure never blocks another's publication.
        }
      }
    },
  };
  return host;
}
