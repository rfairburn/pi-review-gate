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
 * The optional Saved catalog exchange and the optional Review-settings exchange are
 * a third and a fourth injected owner capability, each supplied as a provider pair
 * or not at all. Each belongs to its own per-channel owner, in
 * `roster-bridge-host-saved` and `roster-bridge-host-review-settings`. This binding
 * acknowledges either capability only when both of its callbacks exist, supplies
 * that owner with live facts about this channel, and schedules its frames on the one
 * send slot, where the two exchanges and the roster alternate one frame at a time;
 * it holds none of their request, answer, view, or policy state.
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
import type { OwnerRemoteHistoryDeletePolicy, OwnerSavedCatalogViewFactory } from "./peer-saved";
import { isRemoteSessionMetadataError, toRemoteSessionMetadata, type RemoteSessionMetadata } from "./roster-metadata";
import { parseHostObservation, type HostObservation } from "../host-observation";
import type { NativeCliBackend } from "../session-backend";
import type { WorkspaceClone } from "../workspace-creation";
import type { OwnerReviewSettingsHandler, OwnerReviewSettingsPolicy } from "./peer-review-settings";
import type { RosterExchangeAuthority, RosterExchangeSlot } from "./roster-bridge-host-exchange";
import {
  OwnerReviewSettingsExchange,
  captureReviewSettingsProviders,
  type OwnerReviewSettingsDiagnosticCode,
  type ReviewSettingsProviders,
} from "./roster-bridge-host-review-settings";
import {
  OwnerSavedExchange,
  captureSavedProviders,
  type OwnerSavedDiagnosticCode,
  type SavedProviders,
} from "./roster-bridge-host-saved";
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
  type RosterBridgeReviewSettingsChunkFrame,
  type RosterBridgeReviewSettingsEndFrame,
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
  | OwnerSavedDiagnosticCode
  | OwnerReviewSettingsDiagnosticCode;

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
  /**
   * The validated native provider pair, or null when this host has none. Like
   * Saved, both halves arrive together; neither grants anything by itself.
   */
  readonly #native: NativeProviders | null;
  /** The validated Saved provider pair, or null when this host has none. */
  readonly #savedProviders: SavedProviders | null;
  /** This channel's Saved exchange, or null while it is not negotiated. */
  #saved: OwnerSavedExchange | null = null;
  /** Fair turn flag for the Saved family on the shared send slot. */
  #savedTurn = false;
  /** The validated Review-settings provider pair, or null when this host has none. */
  readonly #reviewSettingsProviders: ReviewSettingsProviders | null;
  /** This channel's Review-settings exchange, or null while it is not negotiated. */
  #reviewSettings: OwnerReviewSettingsExchange | null = null;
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
    savedProviders: SavedProviders | null,
    native: NativeProviders | null,
    reviewSettingsProviders: ReviewSettingsProviders | null,
  ) {
    this.#channel = channel;
    this.#options = options;
    this.#savedProviders = savedProviders;
    this.#native = native;
    this.#reviewSettingsProviders = reviewSettingsProviders;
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
      case "review_settings_chunk":
      case "review_settings_end":
        this.#onReviewSettingsFrame(frame);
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
    this.#saved = this.#openSaved();
    this.#reviewSettings = this.#openReviewSettings();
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
        return this.#savedProviders !== null;
      }
      if (capability === ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY) {
        // Implementation support only: a real load/save provider AND a live
        // opt-in callback. The live opt-in itself is re-read for every request.
        return this.#reviewSettingsProviders !== null;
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

  // -------------------------------------------------------- shared exchanges

  /** The live facts about this channel that an optional exchange may ask for. */
  #exchangeAuthority(): RosterExchangeAuthority {
    return {
      bindingLive: () => this.#bindingIsLive(),
      bindingAuthorized: () => this.#bindingAuthorized(),
      runCurrent: (hostRunId) => this.#runIsCurrent(hostRunId),
      runAuthorized: (hostRunId) => this.#runAuthorized(hostRunId),
      publishedRun: () => {
        const hostRunId = this.#subscriptionRun;
        return hostRunId !== null && this.#runIsCurrent(hostRunId) && this.#publishedRun === hostRunId
          ? hostRunId
          : null;
      },
    };
  }

  /** The one send slot, as one exchange family may use it. */
  #exchangeSlot(family: "saved" | "review-settings"): RosterExchangeSlot {
    return {
      busy: () => this.#sending,
      send: (bytes, settled) => this.#sendExchange(family, bytes, settled),
      wake: () => this.#drain(),
    };
  }

  /** One exchange write holding the shared send slot; it uses up that family's turn. */
  #sendExchange(
    family: "saved" | "review-settings",
    bytes: Buffer,
    settled: (written: boolean) => "resume" | "abort-channel",
  ): void {
    this.#sending = true;
    if (family === "saved") this.#savedTurn = false;
    else this.#reviewSettingsTurn = false;
    this.#auxiliaryLast = family;
    let written: Promise<void>;
    try {
      written = this.#channel.send(bytes);
    } catch {
      written = Promise.reject(new Error("send rejected"));
    }
    const settle = (delivered: boolean): void => {
      this.#sending = false;
      if (settled(delivered) === "resume") {
        this.#drain();
        return;
      }
      // The frames behind a lost one have no meaning: close through the bounded
      // API, exactly as for a roster frame, and send nothing queued first.
      this.#terminateSubscription("send_failed", "send_failed", { closeChannel: true });
    };
    void written.then(() => settle(true), () => settle(false));
  }

  // -------------------------------------------------------------------- saved

  /** This channel's exchange, only where the capability was acknowledged. */
  #openSaved(): OwnerSavedExchange | null {
    const providers = this.#savedProviders;
    if (providers === null || !this.#capabilities.includes(ROSTER_BRIDGE_SAVED_CAPABILITY)) return null;
    return new OwnerSavedExchange(
      providers,
      this.#exchangeAuthority(),
      this.#exchangeSlot("saved"),
      this.#bounds,
      (code, extra) => this.#diagnostic(code, extra),
    );
  }

  /**
   * Re-read the live delete policy and publish it for this binding's current run.
   * Called by the owning host's `notifySavedPolicy()`; it is description only.
   */
  notifySavedPolicy(): void {
    if (this.#saved === null) return;
    this.#saved.markPolicyStale();
    this.#drain();
  }

  #onSavedRequest(frame: RosterBridgeSavedRequestFrame): void {
    if (this.#state === "finished") return;
    if (this.#saved === null) {
      // Before hello, or never acknowledged for this channel: outside the
      // negotiated protocol.
      this.#violation();
      return;
    }
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    this.#saved.accept(frame);
  }

  // -------------------------------------------------------- review settings

  /** This channel's exchange, only where the capability was acknowledged. */
  #openReviewSettings(): OwnerReviewSettingsExchange | null {
    const providers = this.#reviewSettingsProviders;
    if (providers === null || !this.#capabilities.includes(ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY)) return null;
    return new OwnerReviewSettingsExchange(
      providers,
      {
        ...this.#exchangeAuthority(),
        peerKey: this.peerKey,
        generation: () => this.#subscriptionGeneration,
      },
      this.#exchangeSlot("review-settings"),
      this.#bounds,
      (code) => this.#diagnostic(code),
    );
  }

  /**
   * Re-read the live Review-settings opt-in and publish it for this binding's
   * current run. Description only; every request remains independently gated.
   */
  notifyReviewSettingsPolicy(): void {
    if (this.#reviewSettings === null) return;
    this.#reviewSettings.markPolicyStale();
    this.#drain();
  }

  #onReviewSettingsFrame(
    frame:
      | RosterBridgeReviewSettingsBeginFrame
      | RosterBridgeReviewSettingsChunkFrame
      | RosterBridgeReviewSettingsEndFrame,
  ): void {
    if (this.#state === "finished") return;
    if (this.#reviewSettings === null) {
      // Before hello, or never acknowledged for this channel: outside the
      // negotiated protocol.
      this.#violation();
      return;
    }
    if (this.#fenced) {
      this.#refuse();
      return;
    }
    if (this.#reviewSettings.accept(frame) === "violation") this.#violation();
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
      if (firstPublication) this.#saved?.markPolicyStale();
      // The same first complete snapshot teaches the viewer the current run, so a
      // negotiated Review-settings opt-in description for that run follows it.
      if (firstPublication) this.#reviewSettings?.markPolicyStale();
      void this.#pump();
      return;
    }
    // Each exchange alternates with the roster transfer one frame at a time, and
    // decides for itself which of its frames need a live subscription.
    const saved = this.#saved;
    const reviewSettings = this.#reviewSettings;
    const savedReady = saved !== null
      && saved.hasWork(subscribed)
      && (transfer === null || this.#savedTurn);
    const reviewSettingsReady = reviewSettings !== null
      && reviewSettings.hasWork(subscribed)
      && (transfer === null || this.#reviewSettingsTurn);
    // The two auxiliary families alternate one frame at a time, both with the
    // roster transfer and with each other, so neither can starve the other or the
    // roster. With only one family waiting this is exactly its old path.
    const serveReviewSettings = reviewSettingsReady
      && (!savedReady || this.#auxiliaryLast !== "review-settings");
    if (serveReviewSettings) {
      if (reviewSettings.serve() === "continue") this.#pump();
      return;
    }
    if (savedReady) {
      if (saved.serve() === "continue") this.#pump();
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
    // Each exchange decides what of its own work ends with the subscription. The
    // next subscription republishes its own policies.
    this.#saved?.retireSubscription();
    this.#reviewSettings?.retireSubscription();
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
      // Exchange bookkeeping is network-delivery bookkeeping too: accepted owner
      // work keeps running under the owner's lifecycle and its result is dropped.
      this.#saved?.endDelivery();
      this.#reviewSettings?.dispose();
      if (this.#state !== "finished") {
        // An owner-initiated stop tells the viewer its observations are no
        // longer current; it never fabricates an empty roster.
        if (subscriptionId !== null && reason === "stopped") {
          this.#sendControl({ type: "error", code: "unavailable", subscriptionId });
        }
        this.#state = "finished";
        if (reason === "stopped") this.#diagnostic("binding_stopped");
      }
      this.#saved?.disposeView();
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
  const saved = captureSavedProviders(options.savedCatalogView, options.remoteHistoryDeleteExposed);
  // The Review-settings pair is all-or-nothing for the same reason.
  const reviewSettings = captureReviewSettingsProviders(
    options.reviewSettingsProvider,
    options.remoteReviewSettingsExposed,
  );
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
