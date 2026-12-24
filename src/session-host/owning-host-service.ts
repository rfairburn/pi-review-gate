import { randomUUID } from "node:crypto";
import { parseWorkspaceCreation, type CloneFailureReason } from "./workspace-creation";
import { NATIVE_CLI_DEFAULT_TARGET_IDS, isNativeCliBackend } from "./session-backend";
import {
  isValidNativeSessionId,
  type SessionSpawnInput,
  type SessionSpawnOutcome,
} from "./protocol";
import { isMissingWorkspaceRefusal } from "./instances";
import type {
  CreateInstanceControls,
  CreateInstanceOptions,
  GuardedSavedDeletionRefusalReason,
  GuardedSavedDeletionResult,
  GuardedSavedResumeRefusalReason,
  GuardedSavedResumeResult,
  InstanceManager,
  InstanceManagerOptions,
  NativeInstanceView,
  NativeViewerAnyInputSource,
  NativeViewerClipboardSink,
  NativeViewerInputRequest,
  NativeViewerInputResult,
  SavedMutationAuthorization,
  SessionGeometry,
  SessionViewerState,
  SessionViewerUpdate,
  SessionViewerUpdateResult,
  ViewerOpenOptions,
} from "./instances";
import type { SavedRowRecovery } from "./network/peer-recover";
import type { NativePersistenceReceipt } from "./native-persistence";
import type { NativeCodexNameEdit, NativeCodexNameEditResult } from "./native-codex-name-edit";
import type {
  TerminalCellRun,
  TerminalFrame,
  TerminalInputModes,
  TerminalLineStyles,
  TerminalSurface,
} from "./terminal-surface";
import type {
  TerminalGraphicsFallback,
  TerminalGraphicsFrame,
  TerminalGraphicsImage,
  TerminalGraphicsPlacement,
} from "./kitty-graphics";
import {
  admitSavedSession,
  validateSavedSessionDeletion,
  type OwnedLiveSession,
  type SavedSessionAdmissionResult,
  type SavedSessionCatalog,
  type SavedSessionDeletionRefusalReason,
  type SavedSessionRow,
} from "./saved-sessions";

/**
 * The local owning-host service boundary (issue #473).
 *
 * This module owns the UI-independent operations an owning session host performs
 * on its authoritative rows: opening the ONE session manager, starting a session
 * and truthfully classifying what actually came up, admitting an authenticated
 * background `SessionSpawn` request, reading the exact row/ownership facts that
 * saved-conversation deletion and exited-row restart depend on, and reporting
 * owned-child settlement evidence at teardown.
 *
 * It is deliberately NOT a second manager, session store, roster, or status
 * mirror. It holds one manager reference, so the same manager owns the same
 * session facts before and after this extraction. Presentation stays in the
 * sidebar host: focus, selection, drawn-frame mouse and
 * clipboard authorization, request generations, composition, roster slots, and
 * notices. Nothing here opens a listener, socket, or process of its own, and no
 * input lease or exclusive-controller policy is expressed: local displayed-owner
 * and copy provenance fences remain exactly where they are. Per-session viewer
 * facts (#474) are recorded once — on the manager — and this boundary only forwards
 * the addressed registration, update, and removal, so per-session geometry never
 * becomes a second store here. The strict viewer input seam (#481 interactive
 * path) is the same kind of forwarding boundary: the manager owns every input fact
 * and the single PTY write, this service adds only its own run fence (a source from
 * another host run is refused before the manager is consulted) and never keeps a
 * viewer, source, sink, queue, or timer of its own.
 *
 * The inventory snapshot and watch (#478) are a read-only observation of that
 * same manager: a snapshot is one copied read of `list()`, and a watch observes
 * changes through the manager's existing change hook. The one exception is a
 * host-signalled re-observation (#477): when the HOST's own roster-slot
 * authority settles after the manager change that published the rows, the host
 * asks for one more guarded capture so a watcher never keeps metadata an earlier
 * capture carried. That path reuses the same single listing and delivery code and
 * adds no cache, timer, polling, or stored slot state. This module holds no rows
 * of its own, keeps no shadow inventory between reads, adds no polling, no
 * repeating timer, no second listing path, and no network behavior, and never
 * starts, stops, writes, or resizes anything. The only deferred work it performs
 * is a single event-loop continuation that delivers a change it already
 * observed, after a bounded synchronous delivery pass. What crosses a network
 * boundary is decided by that boundary, not here.
 *
 * The selected-session content watch (#389) observes one row's native content
 * through that same manager and the same change hook: its row tuple, canonical
 * geometry, and the exact typed frame (`surface.frame()`, including generated
 * SGR, structured styles, the cursor, and every bounded typed graphics image,
 * placement, and fallback) and input modes (`surface.inputModes()`). It adds no
 * content manager, roster, transcript, or cache, does not strip graphics or
 * styles, and grants no input, clipboard, resize, or process authority: input
 * modes are an observation only.
 */

/** The one manager shape this host speaks to (the production `InstanceManager`). */
export type OwningHostManager = Pick<InstanceManager,
  | "list" | "surface" | "write" | "resize" | "hasLiveProcesses" | "create" | "rename" | "closeExited" | "shutdown" | "dispose" | "ownedLiveSessions"
  | "openViewer" | "viewerState" | "sessionViewers" | "updateViewer" | "closeViewer" | "instanceGeometry" | "setInitialGeometry"
> & Partial<Pick<InstanceManager, "stop" | "closeError"
  // The strict viewer input seam is an optional manager capability: a manager that
  // does not offer it is simply not an input path, never an inferred one.
  | "readViewerInputSource" | "writeViewerInput"
  // The guarded saved Resume/Delete primitives are optional the same way: a manager
  // without them is unavailable for guarded mutation, never served through the
  // older nonatomic admit/validate/start methods.
  | "startSavedSession" | "deleteSavedSession"
  // The owner-private native restart identity and its proof fact are optional the
  // same way: a manager without them simply remembers no provider conversation for
  // a native slot, so that slot can only ever come back as unavailable.
  | "readNativeConversationIdentity" | "hasProvedNativeConversation"
  // Optional the same way (#922): without it no exit is ever attributed to a user.
  | "receivedUserInput"
  // The owner-private verified Claude title read is optional the same way: without
  // it a Claude slot simply remembers no title fallback.
  | "readVerifiedClaudeTitle"
  // #1219: the owner-private live review hook facts are optional the same way, for
  // review settings presentation only: a manager without them reports no live
  // hosted review hook, never an inferred one.
  | "nativeReviewHooks"
  | "mayHaveCreatedNamedCodexThread" | "sessionPeerTarget">> & {
  // Local and peer Codex Edit share the manager's one single-use admission.
  openOwnedCodexNameEdit?(instanceId: string, expectedSelection?: string): NativeCodexNameEdit | undefined;
  submitOwnedCodexNameEdit?(
    admission: NativeCodexNameEdit, name: string, stillAuthorized?: () => boolean,
  ): Promise<NativeCodexNameEditResult>;
};

export type {
  GuardedSavedDeletionRefusalReason,
  GuardedSavedDeletionResult,
  GuardedSavedResumeRefusalReason,
  GuardedSavedResumeResult,
  SavedMutationAuthorization,
} from "./instances";

export type {
  NativeViewerAnyInputSource,
  NativeViewerClipboardReceipt,
  NativeViewerClipboardSink,
  NativeViewerInputGeometry,
  NativeViewerInputRefusal,
  NativeViewerInputRequest,
  NativeViewerInputResult,
  NativeViewerInputSource,
  NativeViewerInputTuple,
  NativeViewerNativeCliClipboardReceipt,
  NativeViewerNativeCliInputSource,
  NativeViewerStartupInputSource,
  SessionGeometry,
  SessionViewerRefusal,
  SessionViewerState,
  SessionViewerUpdate,
  SessionViewerUpdateResult,
} from "./instances";

export { isNativeViewerNativeCliClipboardReceipt } from "./instances";

/**
 * The NATIVE STATUS contract (native status slice), re-exported at the owning-host
 * boundary so a dependent host-side provider observer has ONE documented import
 * point for the vocabulary it submits and the seam it is handed: the applicability
 * declaration, the observation shape, the run-bound capture minted by
 * `InstanceManager.nativeStatusCapture`, and its result codes.
 *
 * This service adds no second seam, no queue, no cache, and no status mirror of its
 * own. The manager stays the only owner of every row fact, and these are exactly the
 * types it publishes; nothing here can address a row the manager would refuse.
 */
export type {
  NativeStatusCategory,
  NativeStatusObservation,
  NativeStatusRejectCode,
  NativeStatusSubmitResult,
  NativeStatusSupport,
  NativeStatusSupportMap,
} from "./native-status";
export type { NativeStatusCapture } from "./instances";

/**
 * Local-only options for registering one viewing surface on the host's one manager.
 * The caller can supply only its own surface's copy sink: the host run identity is
 * always this service's own run, never a caller's choice, so a consumer cannot
 * claim another host's scope.
 */
export interface OwningHostViewerOptions {
  readonly nativeClipboardSink?: NativeViewerClipboardSink;
}

/** The manager launch fence's refusal text for an already-owned conversation. */
const DUPLICATE_OWNED_MARKER = "already open in this host";

/** True only for the manager's own known-owned duplicate refusal. */
export function isDuplicateOwnedLaunchFailure(error: unknown): boolean {
  return error instanceof Error && error.message.includes(DUPLICATE_OWNED_MARKER);
}

/**
 * The host's owned live children plus pending saved-session reservations, as
 * deletion-safety data. Historical duplicate evidence does not establish the
 * current binding of a live child whose reporter disconnected or became
 * unavailable, so that case is represented by an entry with no binding at all.
 *
 * A row this host recorded as a native CLI child is excluded from that
 * unknown-binding placeholder: a Claude or Codex row never loads, reserves, or
 * rebinds a Pi conversation, so its absent Pi binding is not uncertainty about
 * one. A row with no recorded backend stays Pi, so an unknown Pi child keeps
 * refusing exactly as before.
 */
export function savedDeletionOwnedSessions(manager: OwningHostManager): readonly OwnedLiveSession[] {
  const owned = manager.ownedLiveSessions();
  // Historical duplicate evidence does not establish the current binding of
  // a live child whose reporter disconnected or became unavailable.
  return manager.list().some((view) => view.hasLiveProcess && !view.nativeSession && !isNativeCliBackend(view.backend))
    ? [...owned, {}]
    : owned;
}

/** Closed native admission refusal reasons a guarded Resume may report. */
const SAVED_RESUME_REFUSALS: ReadonlySet<GuardedSavedResumeRefusalReason> = new Set<GuardedSavedResumeRefusalReason>([
  "stale-catalog", "unknown-row", "missing-file", "not-a-regular-file", "symlink-file",
  "outside-sessions-root", "replaced-file", "malformed-header", "workspace-unavailable",
  "known-owned-duplicate", "not-authorized", "unavailable",
]);

/** Closed native deletion refusal reasons a guarded Delete may report. */
const SAVED_DELETION_REFUSALS: ReadonlySet<GuardedSavedDeletionRefusalReason> = new Set<GuardedSavedDeletionRefusalReason>([
  "stale-catalog", "unknown-row", "missing-file", "not-a-regular-file", "symlink-file",
  "outside-sessions-root", "replaced-file", "malformed-header", "known-owned-duplicate",
  "unknown-live-binding", "not-authorized", "unavailable",
]);

/**
 * Copy one manager Resume result into the closed outcome. Anything that is not
 * exactly a known shape is `unknown` — never a refusal, because a malformed
 * answer cannot prove that the create path was not invoked — and no extra field
 * (such as raw error text) survives the copy.
 */
function closedSavedResumeResult(value: unknown): GuardedSavedResumeResult {
  try {
    if (typeof value !== "object" || value === null) return { status: "unknown" };
    const candidate = value as { status?: unknown; reason?: unknown; id?: unknown };
    switch (candidate.status) {
      case "refused":
        return SAVED_RESUME_REFUSALS.has(candidate.reason as GuardedSavedResumeRefusalReason)
          ? { status: "refused", reason: candidate.reason as GuardedSavedResumeRefusalReason }
          : { status: "unknown" };
      case "started":
        return typeof candidate.id === "string" && candidate.id.length > 0
          ? { status: "started", id: candidate.id }
          : { status: "unknown" };
      case "not-ready":
        return { status: "not-ready" };
      case "failed":
        return { status: "failed" };
      case "duplicate":
        return { status: "duplicate" };
      default:
        return { status: "unknown" };
    }
  } catch {
    return { status: "unknown" };
  }
}

/**
 * Copy one manager Delete result into the closed outcome. A malformed answer is
 * `unknown`, never a refusal or a no-op claim, and no raw error text survives.
 */
function closedSavedDeletionResult(value: unknown): GuardedSavedDeletionResult {
  try {
    if (typeof value !== "object" || value === null) return { status: "unknown" };
    const candidate = value as {
      status?: unknown; reason?: unknown; method?: unknown;
      trashInvoked?: unknown; unlinkInvoked?: unknown; fallbackRefusal?: unknown;
    };
    switch (candidate.status) {
      case "refused":
        return SAVED_DELETION_REFUSALS.has(candidate.reason as GuardedSavedDeletionRefusalReason)
          ? { status: "refused", reason: candidate.reason as GuardedSavedDeletionRefusalReason }
          : { status: "unknown" };
      case "deleted":
        if (candidate.method === "trash") return { status: "deleted", method: "trash" };
        if (candidate.method === "unlink") return { status: "deleted", method: "unlink" };
        return { status: "unknown" };
      case "unconfirmed": {
        const trashInvoked = candidate.trashInvoked;
        const unlinkInvoked = candidate.unlinkInvoked;
        const fallbackRefusal = candidate.fallbackRefusal;
        if (typeof trashInvoked !== "boolean" || typeof unlinkInvoked !== "boolean"
          || (!trashInvoked && !unlinkInvoked)) return { status: "unknown" };
        if (fallbackRefusal !== undefined
          && !SAVED_DELETION_REFUSALS.has(fallbackRefusal as GuardedSavedDeletionRefusalReason)) {
          return { status: "unknown" };
        }
        return {
          status: "unconfirmed",
          trashInvoked,
          unlinkInvoked,
          ...(fallbackRefusal === undefined ? {} : { fallbackRefusal: fallbackRefusal as GuardedSavedDeletionRefusalReason }),
        };
      }
      default:
        return { status: "unknown" };
    }
  } catch {
    return { status: "unknown" };
  }
}

/** Exact deletion preflight for one catalog row, including owned binding data. */
export function validateOwnedSavedSessionDeletion(
  manager: OwningHostManager,
  catalog: SavedSessionCatalog,
  row: SavedSessionRow,
): SavedSessionDeletionRefusalReason | undefined {
  return validateSavedSessionDeletion(catalog, row, { ownedLiveSessions: savedDeletionOwnedSessions(manager) });
}

/**
 * Outcome of one host-initiated start. Every branch is what the host could
 * actually observe; none of them is a retry instruction.
 *
 * - `started`: the manager created a row that is genuinely launch-settled.
 * - `not-ready`: the create call resolved but its row is missing, errored, or
 *   still starting, so nothing usable came up.
 * - `failed`: the manager threw (or the row could not be observed at all).
 * - `duplicate`: the manager refused because the conversation is already open.
 * - `unavailable`: teardown began, or the manager this call started against is
 *   no longer the host's manager. A child may exist; no result is claimed.
 */
export type StartedSessionOutcome =
  | { readonly status: "clone-failed"; readonly reason: CloneFailureReason }
  | { readonly status: "started"; readonly id: string }
  | { readonly status: "not-ready" }
  | { readonly status: "failed" }
  | { readonly status: "duplicate" }
  | { readonly status: "unavailable" };

/**
 * The outcome of one deliberate blank New through
 * {@link OwningHostService.startNewSession} (issue #919): every
 * {@link StartedSessionOutcome}, plus `missing-workspace` — a noncreating
 * request whose workspace was positively missing (an exact `ENOENT` from the
 * shared resolver's own expansion and absolute meanings) before the manager
 * posted any row. That outcome means nothing was started, created, listed,
 * persisted, or notified; it is never reported for a checked creation.
 */
export type StartedNewSessionOutcome =
  | StartedSessionOutcome
  | { readonly status: "missing-workspace" };

/**
 * Owned-child settlement evidence gathered after the manager's own shutdown and
 * disposal. `settled: true` requires a query that actually answered; unknown
 * child state never authorizes releasing exclusive host ownership.
 */
export type OwnedChildSettlement =
  | { readonly settled: true; readonly remaining: number }
  | { readonly settled: false; readonly remaining: number };

/** The exact retained binding of one confirmed-exited row, plus its workspace. */
export interface ExitedResumeTarget {
  readonly workspace: string;
  readonly binding: NativePersistenceReceipt;
  readonly epoch: number;
}

/**
 * One immutable observation of the host's authoritative rows (#478).
 *
 * A snapshot is one copied read of the one manager's own listing, stamped with
 * the identity of the manager run it came from. `hostRunId` is minted once per
 * service/manager run and is never reused or reissued, so a consumer can tell a
 * finished run's rows from the current run's. `revision` is that run's capture
 * ordinal: every snapshot the run produces — read or watched — carries a
 * strictly greater revision than any earlier one from the same run, so an
 * out-of-order delivery is recognizable and can be rejected instead of silently
 * replacing newer facts. A revision is not a row count, a content digest, or a
 * cross-run sequence, and it never wraps: once the safe-integer ceiling is
 * reached the run reports no inventory rather than reusing a revision.
 */
export interface OwningHostInventorySnapshot {
  readonly hostRunId: string;
  readonly revision: number;
  readonly rows: readonly OwningHostInventoryRow[];
  /**
   * Remembered sessions that currently have no manager row (#922), present only
   * when there are some. They are separate from `rows` because they are not
   * sessions: only a viewer that negotiated recovery is shown them.
   */
  readonly unavailableRows?: readonly OwningHostInventoryRow[];
}

/** What the host confirms a stopped or unrestored row can do in its own slot (#922). */
export interface RosterRowRecovery {
  /** Absent when nothing can safely be attempted; the row is then only explained. */
  readonly action?: SavedRowRecovery;
  /** Bounded reason the last restore or recovery did not complete, when there is one. */
  readonly reason?: string;
}

/**
 * One copied inventory row: the manager's own row facts, plus that row's
 * durable roster slot when the host's roster authority has one for it and the
 * host supplied the read-only slot accessor (#477). The slot is presentation
 * metadata captured with the row, not stored slot state, and it never becomes
 * an identity: the row's own `id` inside this run stays the only selection,
 * input, and action target. The label may be the host's current presentation
 * label for that same row (#982), not a separate saved-title field.
 */
export type OwningHostInventoryRow = NativeInstanceView & {
  readonly rosterSlotId?: string;
  /** The manager's opaque Codex selection, copied with the row when present. */
  readonly nativeNameSelection?: string;
  /** The exact-slot recovery the host confirms for this row now (#922). */
  readonly recovery?: SavedRowRecovery;
  /** Why the row's last restore or recovery did not complete (#922). */
  readonly recoveryReason?: string;
};

/**
 * One live inventory watch. `snapshot` is the state captured when the watch was
 * installed; `unsubscribe()` retires it idempotently, and a retired watch is
 * never notified again, including by a notification already in flight.
 */
export interface OwningHostInventoryWatch {
  readonly snapshot: OwningHostInventorySnapshot;
  unsubscribe(): void;
}

/**
 * One watch's notification sink. `undefined` means the inventory is currently
 * unobservable (the host is closing, or the manager's listing threw); it is
 * never used for a host that genuinely has no rows.
 */
export type OwningHostInventoryListener = (snapshot: OwningHostInventorySnapshot | undefined) => void;

/** One live watch record; `active` gates delivery against reentrant retirement. */
interface InventoryWatchRecord {
  readonly id: number;
  readonly listener: OwningHostInventoryListener;
  active: boolean;
}

/**
 * One immutable observation of one row's native visible content (#389).
 *
 * Every fact is read from the ONE manager that owns the row: `sessionId` is the
 * manager row id, `nativeSession` is only the allowlisted native conversation
 * tuple (never a current-file, persistence, or agent-directory guard fact), and
 * `geometry`, `frame`, and `inputModes` are the canonical row geometry and that
 * row's own surface output. `hostRunId` reuses the inventory run identity, and
 * `sequence` is this run's capture ordinal for content: every snapshot a watch
 * receives carries a strictly greater sequence than the one it received before,
 * is never reused, and never wraps.
 *
 * A snapshot is a deep, frozen copy: mutating it cannot change the owner's
 * surface or another subscriber's snapshot. Graphics payloads are the canonical
 * base64 strings the surface already validated.
 */
export interface OwningHostSessionContentSnapshot {
  readonly hostRunId: string;
  /** The owning manager's row id this content belongs to. */
  readonly sessionId: string;
  /** Allowlisted native conversation tuple; null while unavailable/unknown. */
  readonly nativeSession: { readonly sessionId: string; readonly epoch: number } | null;
  readonly sequence: number;
  readonly geometry: SessionGeometry;
  readonly frame: TerminalFrame;
  readonly inputModes: TerminalInputModes;
}

/**
 * One content watch's notification sink. `undefined` means this row's content is
 * currently unobservable (missing row, missing surface or geometry, a throwing
 * read, or host teardown); it is never used for a fabricated empty frame or a
 * guessed size.
 */
export type OwningHostSessionContentListener = (snapshot: OwningHostSessionContentSnapshot | undefined) => void;

/**
 * One live content watch. `snapshot` is the content captured when the watch was
 * installed; `unsubscribe()` retires it idempotently, and a retired watch is
 * never notified again, including by a notification already in flight.
 */
export interface OwningHostSessionContentWatch {
  readonly snapshot: OwningHostSessionContentSnapshot;
  unsubscribe(): void;
}

/** One live content watch record, keyed by the row id it observes. */
interface SessionContentWatchRecord {
  readonly id: number;
  readonly sessionId: string;
  readonly listener: OwningHostSessionContentListener;
  active: boolean;
}

/**
 * Notification from one input-readiness watch (#500). `ready` is false only
 * while this row's surface holds a native synchronized redraw: the child has
 * begun a frame the viewer has not been shown yet. It is a wake-up carrying no
 * facts — the observer re-reads {@linkcode OwningHostInputReadinessWatch.isReady}
 * and its own fences. Receiving `true` grants no input, write, or session
 * authority.
 */
export type OwningHostInputReadinessListener = (ready: boolean) => void;

/**
 * One live input-readiness observation of one row's native redraw state.
 * Owner-local only: it never crosses a wire, grants nothing, and mutates
 * nothing. `isReady()` is a live read of the surface's current hold state, so
 * an observer never acts on a stale cached fact. A row with no surface answers
 * honestly — there is no redraw in flight to wait for — but an observation that
 * CANNOT answer (a retired watch, a surface whose hold state cannot be read, or
 * one whose wake-up observer could not be attached) THROWS instead of reporting
 * readiness: an unanswerable observation is never permission to skip the
 * deferral, and the endpoint fails closed on it. Readiness is never
 * authorization, and every real write still re-proves its own fences.
 * `unsubscribe()` is idempotent and a retired watch never notifies again.
 */
export interface OwningHostInputReadinessWatch {
  /**
   * `false` while a native redraw is held, `true` when the row has no surface to
   * wait on, and a THROW when this observation cannot answer at all.
   */
  isReady(): boolean;
  unsubscribe(): void;
}

/** The watches already selected for one affected row in one delivery pass. */
interface SessionContentDelivery {
  readonly sessionId: string;
  readonly watches: readonly SessionContentWatchRecord[];
}

/**
 * One live input-readiness watch record. `release` retires the surface observer
 * this watch installed for the surface it is currently attached to; a surface
 * swap (a row that lost its parse pipeline and got a new one) re-attaches.
 */
interface InputReadinessWatchRecord {
  readonly id: number;
  readonly sessionId: string;
  readonly listener: OwningHostInputReadinessListener;
  active: boolean;
  surface: TerminalSurface | undefined;
  release: (() => void) | undefined;
  /**
   * True while this watch's surface exists but its redraw-settled observer could not
   * be attached. A watch that can never be woken is an unanswerable observation, not a
   * ready one: reading it throws so the endpoint fails closed (#500).
   */
  observerFailed: boolean;
  /**
   * True while the manager cannot say which surface this row has at all (no manager,
   * teardown started, or a failing lookup). Kept apart from `observerFailed` so a
   * lookup that answers again clears only its own failure, and never erases a
   * still-broken observer (#500).
   */
  lookupFailed: boolean;
}

/**
 * One content capture attempt. `superseded` means a change to this same row
 * landed while the capture was reading, so the facts it could see may mix two
 * states; nothing is published and the retained change delivers a fresh capture.
 */
type SessionContentCapture =
  | { readonly status: "observed"; readonly snapshot: OwningHostSessionContentSnapshot }
  | { readonly status: "unavailable" }
  | { readonly status: "superseded" };

/**
 * Upper bound on consecutive re-delivery rounds after reentrant changes. A
 * watcher that mutates the manager from its own callback is a pathological
 * consumer; the bound keeps one such watcher from spinning the host inside a
 * single manager notification. Anything still retained when the bound is
 * exhausted gets one event-loop continuation, so a finite chain still lands.
 */
const MAX_INVENTORY_DELIVERY_ROUNDS = 8;

/**
 * Bounded synchronous re-capture attempts when an install's first capture is
 * superseded by a change to the same row. A fixture or manager that changes the
 * row on every read still refuses installation instead of looping.
 */
const MAX_CONTENT_CAPTURE_ATTEMPTS = 3;

/**
 * One live read of the host's existing roster authority for one row. Every
 * unusable answer — no accessor, a throw, a non-string, an empty string — is
 * honest absence, so a metadata read can never make an inventory unreadable and
 * can never invent a slot.
 */
function readRosterSlotId(
  rowId: string,
  rosterSlotIdFor: ((rowId: string) => string | undefined) | undefined,
): string | undefined {
  if (rosterSlotIdFor === undefined) return undefined;
  try {
    const value = rosterSlotIdFor(rowId);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Copy one manager listing into immutable snapshot rows. The manager's own
 * listing is already copied and frozen; copying again here keeps a snapshot
 * immune to a later in-place mutation of whatever the manager handed back,
 * without retaining anything after the snapshot is released.
 *
 * Each copied row additionally carries the host's roster slot for that row id
 * when the host's read-only accessor answers with one (#477). That value is
 * read live, once per row, from the host's existing authority: this module owns
 * no slot state, and a row whose slot cannot be read simply carries none. Main
 * can also supply the presentation label without giving the service any title
 * cache or access to the private facts that qualify it.
 */
function copyInventoryRows(
  rows: readonly NativeInstanceView[],
  rosterSlotIdFor: ((rowId: string) => string | undefined) | undefined,
  rosterLabelFor: ((row: NativeInstanceView) => string) | undefined,
  rosterRecoveryFor: ((row: NativeInstanceView) => RosterRowRecovery | undefined) | undefined,
): readonly OwningHostInventoryRow[] {
  return Object.freeze(rows.map((row) => {
    const rosterSlotId = readRosterSlotId(row.id, rosterSlotIdFor);
    let label = row.label;
    try { label = rosterLabelFor?.(row) ?? label; }
    catch { /* Unreadable presentation leaves the manager's own label intact. */ }
    let recovery: RosterRowRecovery | undefined;
    try { recovery = rosterRecoveryFor?.(row); }
    catch { /* Unreadable eligibility offers nothing. */ }
    return Object.freeze({
      ...row,
      label,
      activity: Array.isArray(row.activity) ? Object.freeze([...row.activity]) : row.activity,
      ...(rosterSlotId === undefined ? {} : { rosterSlotId }),
      ...(recovery?.action === undefined ? {} : { recovery: recovery.action }),
      ...(recovery?.reason === undefined ? {} : { recoveryReason: recovery.reason }),
    });
  }));
}

/** Writable mirror of one readonly frame fact, used only while copying it. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * Freeze a copied array while keeping the frame's declared mutable shape. The
 * runtime value really is frozen; only the declaration still says `string[]`.
 */
function frozenArray<T>(values: T[]): T[] {
  return Object.freeze(values) as unknown as T[];
}

/** Copy one style run, including its color records, so no surface state is shared. */
function copyCellRun(run: TerminalCellRun): TerminalCellRun {
  const copy: Mutable<TerminalCellRun> = { ...run };
  if (run.fg !== undefined) copy.fg = Object.freeze({ ...run.fg });
  if (run.bg !== undefined) copy.bg = Object.freeze({ ...run.bg });
  return Object.freeze(copy);
}

/** Copy one row's structured style runs. */
function copyLineStyles(line: TerminalLineStyles): TerminalLineStyles {
  return Object.freeze({ line: line.line, runs: Object.freeze(line.runs.map(copyCellRun)) });
}

/**
 * Copy every bounded typed graphics fact of one frame. The images, placements,
 * fallbacks, crops, and clips are all copied and frozen; base64 payloads are
 * canonical immutable strings, so they never need re-encoding or clipping.
 */
function copyGraphicsFrame(graphics: TerminalGraphicsFrame): TerminalGraphicsFrame {
  return Object.freeze({
    images: Object.freeze(graphics.images.map((image): TerminalGraphicsImage => Object.freeze({ ...image }))),
    placements: Object.freeze(graphics.placements.map((placement): TerminalGraphicsPlacement => Object.freeze({
      ...placement,
      crop: Object.freeze({ ...placement.crop }),
      clip: Object.freeze({ ...placement.clip }),
    }))),
    fallbacks: Object.freeze(graphics.fallbacks.map((fallback): TerminalGraphicsFallback => Object.freeze({
      ...fallback,
      clip: Object.freeze({ ...fallback.clip }),
    }))),
  });
}

/**
 * Deep-copy one surface frame into an immutable snapshot frame: lines, cursor,
 * styles with their runs and colors, and all graphics facts. A held synchronized
 * frame may share objects with other frames the surface returns; copying keeps a
 * subscriber's retained snapshot independent of the owner and of every other
 * subscriber.
 */
function copyTerminalFrame(frame: TerminalFrame): TerminalFrame {
  const lines = frozenArray([...frame.lines]);
  const cursor = Object.freeze({ ...frame.cursor });
  const styles = frame.styles === undefined
    ? undefined
    : frozenArray(frame.styles.map(copyLineStyles));
  const graphics = frame.graphics === undefined ? undefined : copyGraphicsFrame(frame.graphics);
  return Object.freeze({
    cols: frame.cols,
    rows: frame.rows,
    lines,
    cursor,
    ...(styles === undefined ? {} : { styles }),
    ...(graphics === undefined ? {} : { graphics }),
  });
}

/** Copy only the allowlisted native tuple; every private guard fact is dropped. */
function copyNativeSessionTuple(
  value: NativeInstanceView["nativeSession"],
): OwningHostSessionContentSnapshot["nativeSession"] {
  if (!value) return null;
  // The row's non-null tuple is the manager's own validated fact; this seam
  // copies exactly its two public fields and nothing else.
  return Object.freeze({ sessionId: value.sessionId, epoch: value.epoch });
}

export interface OwningHostServiceDependencies {
  readonly launchedAddress?: (rowId: string) => Promise<import("./session-peer").SessionPeerAddress | undefined>;
  /** Constructs the host's single manager (the production `InstanceManager`). */
  readonly createManager: (options: InstanceManagerOptions) => OwningHostManager;
  /**
   * The host's live teardown latch, read on demand and never copied here: this
   * module has no lifecycle state of its own to fall out of sync with Main.
   */
  readonly teardownRequested: () => boolean;
  /**
   * Narrow read-only view of the host's EXISTING roster-slot authority for one
   * manager row id (#477). The host owns every slot; this service keeps no slot
   * map, mirror, cache, or second roster, and never mutates anything. It asks
   * this accessor once per row of one capture, at capture time, and treats a
   * missing answer, a non-string, an empty string, or a throw as honest absence
   * — never as a guess from a label, path, or conversation. Absent (the default)
   * means no inventory row ever carries slot metadata, which is exactly the
   * pre-#477 behaviour.
   */
  readonly rosterSlotIdFor?: (rowId: string) => string | undefined;
  /** Main's display label for the exact row just listed; no selection or mutation. */
  readonly rosterLabelFor?: (row: NativeInstanceView) => string;
  /** Main's exact-slot recovery decision for the row just listed (#922). */
  readonly rosterRecoveryFor?: (row: NativeInstanceView) => RosterRowRecovery | undefined;
  /** Main's remembered sessions with no manager row, given the slots already listed (#922). */
  readonly rosterUnavailableRows?: (listedSlots: ReadonlySet<string>) => readonly OwningHostInventoryRow[];
}

export interface OwningHostService {
  /** The one manager this service opened, or undefined before it opened one. */
  readonly manager: OwningHostManager | undefined;
  /**
   * Open the host's only manager. A second open is refused fail closed: one
   * host, one authoritative manager, one set of session facts.
   */
  openManager(options: InstanceManagerOptions): OwningHostManager;
  /**
   * Current row for one id, or undefined. A throwing listing is an unknown row,
   * never a guess and never a poll.
   */
  readRow(id: string): NativeInstanceView | undefined;
  /**
   * The current authoritative inventory as one immutable snapshot (#478), or
   * undefined when no inventory can be observed: no manager opened yet, the host
   * is closing, the manager's listing threw, or another capture's listing is
   * still in flight for this run. An unreadable inventory is never reported as
   * an empty or idle one; a host with genuinely zero rows is a valid snapshot.
   * This is a fresh read of the one manager, never a cached mirror, and it is
   * never retried on the caller's behalf.
   */
  readInventorySnapshot(): OwningHostInventorySnapshot | undefined;
  /**
   * Install one live inventory watch over the same authoritative manager used by
   * `readInventorySnapshot`. The returned watch carries the snapshot captured at
   * installation and the watch is installed in that same synchronous operation,
   * so no change can slip between the read and the subscription and no duplicate
   * initial callback is needed. Every later manager change delivers a newer
   * snapshot, or `undefined` while the listing is unavailable. Returns undefined
   * and installs nothing when no snapshot can be captured, including when another
   * capture's listing is still in flight: no watch is installed on an observation
   * that cannot be ordered. `unsubscribe()` is
   * idempotent, one watcher's failure never reaches the host's own change hook
   * or another watcher, and losing a watch never affects a session.
   *
   * Delivery is serialized: a manager change that lands while a capture or a
   * delivery is in flight never overtakes it. It is retained and delivered as a
   * newer capture once the in-flight work unwinds, so a watcher is never handed
   * older rows after newer ones, and a change that lands during this install is
   * delivered to the new watch as its first notification.
   *
   * Throws only on a non-callable listener, which is a programmer error.
   */
  watchInventory(listener: OwningHostInventoryListener): OwningHostInventoryWatch | undefined;
  /**
   * Re-observe the inventory once and deliver it to the live inventory watches
   * (#477). This exists for one narrow reason: a roster-slot transfer is a fact
   * of the HOST's own roster authority, not of the manager, so it can settle
   * AFTER the manager change that already published the rows. Without one
   * coherent re-observation a watcher would keep the metadata an earlier capture
   * carried until some unrelated manager change happened to correct it.
   *
   * The caller signals this only when its own roster authority actually changed.
   * The service reads the one manager again through the SAME guarded capture and
   * delivery path a manager change uses — no cache, no second listing path, no
   * timer, no polling, and no stored slot state — and issues a strictly newer
   * revision for this run. With no live watch it captures nothing and consumes
   * no revision. It starts, stops, writes, and resizes nothing, and returns the
   * delivered snapshot, or undefined when nothing could be observed (no manager,
   * teardown started, or another capture's listing in flight).
   */
  notifyRosterAuthorityChange(): OwningHostInventorySnapshot | undefined;
  /**
   * Install one live content watch over the one manager that owns `sessionId`.
   * The returned watch carries the snapshot captured at installation, and the
   * watch is installed in that same synchronous operation, so no change can slip
   * between the capture and the subscription and no duplicate initial callback is
   * needed. Later manager changes for that row deliver a newer snapshot, or
   * `undefined` while the row's content is unobservable.
   *
   * Only the affected row is captured: a change to another row never reads this
   * row's surface, and with no content watch installed nothing calls
   * `surface.frame()` or `surface.inputModes()` at all. Every fact comes from the
   * same manager run: the row's allowlisted native tuple, its canonical
   * `instanceGeometry`, and its own surface frame and input modes. A frame whose
   * dimensions disagree with that canonical geometry is a mixed observation and
   * is reported as unavailable instead of being published.
   *
   * Returns undefined and installs nothing when no coherent snapshot can be
   * captured: no manager opened yet, host teardown, a missing or throwing row,
   * surface, geometry, frame, or input-mode read. This observation grants no
   * input, clipboard, resize, or process authority and never writes, spawns,
   * resizes, stops, or removes anything.
   *
   * `unsubscribe()` is idempotent, a retired watch is never notified again even
   * by a delivery already in flight, one watcher's failure never reaches the
   * host's own change hook or another watcher, and losing a watch never affects a
   * session. Delivery shares the inventory seam's ordering guarantees: a change
   * that lands during a capture or delivery is retained and delivered as a newer
   * capture once the in-flight work unwinds, and re-delivery is bounded with one
   * event-loop continuation for a still-retained change.
   *
   * Throws only on a non-callable listener, which is a programmer error.
   */
  watchSessionContent(
    sessionId: string,
    listener: OwningHostSessionContentListener,
  ): OwningHostSessionContentWatch | undefined;
  /**
   * Observe one row's native synchronized-redraw state so an owner can hold
   * completed input before its FIRST write instead of writing into a half-drawn
   * screen (#500). Optional: an implementation without this seam keeps today's
   * direct-write behavior.
   *
   * The watch carries a live readiness read and one wake-up per hold end,
   * including a hold that ends without changing anything visible (which a
   * content watch never reports). It is an owner-local observation only: it
   * crosses no wire, grants no authority, writes nothing, and never changes a
   * session, a viewer, or a surface. Returns undefined and installs nothing when
   * no manager is open or the host is closing; a retired watch never notifies.
   * An offered watch that cannot answer throws — see
   * {@linkcode OwningHostInputReadinessWatch.isReady} — and the endpoint treats
   * that as an unanswerable observation and refuses input.
   *
   * Throws only on a non-callable listener, which is a programmer error.
   */
  watchInputReadiness?(
    sessionId: string,
    listener: OwningHostInputReadinessListener,
  ): OwningHostInputReadinessWatch | undefined;
  /**
   * Start one session through the manager and classify the row that actually
   * came up. Never activates, focuses, or notifies anything: presentation reads
   * the outcome.
   */
  startSession(createOptions: CreateInstanceOptions, cloneStillAuthorized?: () => boolean): Promise<StartedSessionOutcome>;
  /**
   * The deliberate blank New seam (issue #919): exactly {@link startSession},
   * except the one manager create is asked to refuse a positively missing
   * noncreating workspace before it posts its starting row, which is reported as
   * `missing-workspace`. Pass only the New form's own options (workspace, and
   * optionally backend, native target, and `createWorkspace: true`); a checked
   * creation is unaffected. Saved and remembered restores, SessionSpawn, and
   * every other start keep {@link startSession}. A manager that does not
   * recognize the control simply performs the unchanged create.
   */
  startNewSession(createOptions: CreateInstanceOptions, cloneStillAuthorized?: () => boolean): Promise<StartedNewSessionOutcome>;
  /**
   * Admit and create one background sibling for an authenticated child request
   * on THIS host. The parent identity comes from the manager's own registration,
   * never from model input; the requested workspace, title, and prompt are
   * forwarded verbatim with no defaults and no retry. An omitted `kind` is the
   * unchanged legacy Pi create; an explicit native kind launches that backend's
   * default target only, through the same one manager create. A request naming
   * a `host` is never served here: routing to another host belongs to the
   * caller, and this boundary refuses it rather than launching locally. An
   * exact `createWorkspace: true` is forwarded to that one create, which ensures
   * the workspace exists on THIS host during its own launch preparation.
   *
   * An optional `parentStillCurrent` is the caller's exact parent proof (a routed
   * registration or a native MCP lane call). It is re-read last, after every
   * other admission and in the same synchronous stretch as the manager create
   * call, so nothing yields between that read and the row the create posts: a
   * proof that is false or throws refuses with `failed` and creates nothing. It
   * is never re-read after the create, so a child already admitted is never
   * withdrawn or reported as refused because the parent went stale afterwards.
   * Absent, the legacy admission is unchanged.
   */
  spawnRequestedChild(
    parentInstanceId: string,
    request: SessionSpawnInput,
    parentStillCurrent?: () => boolean,
  ): Promise<SessionSpawnOutcome>;
  /**
   * Mint one branded saved-conversation admission against the host's known-owned
   * live sessions. A throwing ownership read refuses; it never admits.
   */
  admitSavedConversation(catalog: SavedSessionCatalog, row: SavedSessionRow): SavedSessionAdmissionResult;
  /** Deletion preflight for one catalog row against the host's owned children. */
  validateSavedConversationDeletion(
    catalog: SavedSessionCatalog,
    row: SavedSessionRow,
  ): SavedSessionDeletionRefusalReason | undefined;
  /**
   * Guarded saved-conversation Resume through the one manager's atomic primitive
   * (for a later remote provider; the local admit/start path is unchanged).
   *
   * This boundary's own gates — an opened manager, the host teardown latch, a
   * callable guard, and a manager that offers the primitive — run BEFORE any
   * authorization. The manager then calls the wrapped guard exactly once: this
   * service's in-memory manager identity, the caller's `authorize`, and the
   * identity again. After it returns `true` only the manager's own facts, the
   * native admission, and the existing native create path run; no listing,
   * ownership read, teardown callback, or injected validation does.
   *
   * `refused` is the only outcome that precedes the create invocation. A create
   * that completed while the host began tearing down is `unknown` (as with
   * `startSession`, a child may exist). A manager without the primitive is
   * `unavailable`; there is no fallback to the nonatomic admit/start methods.
   */
  startSavedConversation(
    catalog: SavedSessionCatalog,
    row: SavedSessionRow,
    authorize: SavedMutationAuthorization,
  ): Promise<GuardedSavedResumeResult>;
  /**
   * Guarded saved-conversation Delete through the one manager's atomic primitive
   * (for a later remote provider; the local deletion path is unchanged).
   *
   * The same pre-authorization gates apply. The manager calls the wrapped guard
   * immediately before EACH native mutation stage (trash, then the unlink
   * fallback) and follows it only with its own facts and the native deletion
   * validation. `refused` means no trash or unlink handoff was invoked; `deleted`
   * is native success and is never suppressed by a later check; `unconfirmed`
   * says which handoffs may have run; `unknown` means the manager seam itself
   * could not be observed. There is no fallback to the nonatomic validate method.
   */
  deleteSavedConversation(
    catalog: SavedSessionCatalog,
    row: SavedSessionRow,
    authorize: SavedMutationAuthorization,
  ): GuardedSavedDeletionResult;
  /**
   * The exact current exited binding of one row, read fresh from the manager:
   * only an actual confirmed exit with no owned process qualifies. The retained
   * last-observed native binding is the restart target; a missing persistence
   * observation is unknown, never assumed unsaved.
   */
  readExitedResumeTarget(id: string): ExitedResumeTarget | undefined;
  /**
   * Positive settlement evidence for the host's owned children after teardown.
   * `fallbackRemaining` is the manager's own shutdown result when it answered.
   */
  observeOwnedChildSettlement(fallbackRemaining: number | undefined): OwnedChildSettlement;
  /**
   * Register one viewing surface on the one manager (#474). The surface is only a
   * display participant: it takes no input lease and excludes nobody. Returns
   * undefined when no manager is open or the host is already closing.
   *
   * The only option a caller may supply is its own surface's native copy sink; this
   * service always records its OWN run identity with the surface, so no caller can
   * claim another host run's viewer scope. A surface registered with no options
   * behaves exactly as before and can never take viewer input.
   */
  openViewer(options?: OwningHostViewerOptions): SessionViewerState | undefined;
  /** Current facts of one registered surface, or undefined once it is gone. */
  readViewer(viewerId: string): SessionViewerState | undefined;
  /** Every surface currently displaying one row, as copied facts. */
  readSessionViewers(sessionId: string): readonly SessionViewerState[];
  /**
   * Change one surface's content target and/or pane size. Only the sessions that
   * change could affect are recomputed, and only the manager's own rows are ever
   * resized. A refusal is truthful: `stale` means a newer change already won.
   */
  updateViewer(viewerId: string, update?: SessionViewerUpdate): SessionViewerUpdateResult;
  /** Retire one surface; the row it displayed keeps its last canonical size. */
  closeViewer(viewerId: string): boolean;
  /**
   * The manager's CURRENT immutable input scope for one surface (#481 interactive
   * path), or undefined when that surface cannot take viewer input right now: no
   * manager, host teardown, a manager without the seam, an unknown or retired
   * surface, a surface with no copy sink or no row, a row that is gone, finished,
   * stopping, or unregistered, a Pi row whose input framing was not requested or
   * whose readiness was never verified, or an unknown native conversation outside the
   * row's explicit, sticky startup phase. During that startup phase (before the
   * registration's first accepted status) the source is the tuple-less startup
   * variant; it is input-only and never a copy scope. A hosted provider CLI row
   * (backends `claude` and `codex`) instead yields the tuple-less `native-cli` source
   * naming its recorded backend, only while this host still owns its live PTY and
   * surface; it is bound to that process incarnation by an owner-private key, is
   * input-only, and never a copy scope.
   *
   * Reading is a pure fact read: nothing is written, queued, resized, spawned, or
   * armed, and the returned token describes those facts instead of granting
   * anything. Hand it back unchanged to {@linkcode writeViewerInput}.
   */
  readViewerInputSource(viewerId: string): NativeViewerAnyInputSource | undefined;
  /**
   * Write viewer-origin input through the one manager, fenced on the CURRENT facts
   * the caller observed. This boundary first requires the expected source to carry
   * THIS run's identity — a foreign or replayed run is refused before the manager is
   * consulted — and the manager then re-checks every fact, the row's current input
   * modes, and its own live ownership immediately before the single PTY write.
   *
   * Every refusal happens before any possible write; `unknown` means the handoff was
   * invoked and its result is genuinely uncertain. Nothing here retries, queues,
   * replays, resizes, spawns, stops, or activates anything, and no copy is routed by
   * this call.
   */
  writeViewerInput(viewerId: string, request: NativeViewerInputRequest): NativeViewerInputResult;
  /**
   * The manager's canonical content geometry for one row, or undefined for a row
   * this manager does not have. This is the manager's own fact, never a copy.
   */
  readSessionGeometry(id: string): SessionGeometry | undefined;
  /**
   * Adopt one host pane size as the initial-sizing rule for rows created later.
   * Resizes nothing that already exists.
   */
  setInitialGeometry(cols: number, rows: number): void;
}

class LocalOwningHostService implements OwningHostService {
  #manager: OwningHostManager | undefined;
  /** Opaque identity of this host's one manager run; minted once, never reused. */
  readonly #hostRunId: string = randomUUID();
  /** Highest revision this run has issued; strictly increasing, never reused. */
  #inventoryRevision = 0;
  readonly #inventoryWatches = new Map<number, InventoryWatchRecord>();
  readonly #contentWatches = new Map<number, SessionContentWatchRecord>();
  /** Live input-readiness watches, keyed by this service's own watch id. */
  readonly #readinessWatches = new Map<number, InputReadinessWatchRecord>();
  #nextWatchId = 1;
  /** Highest content sequence this run has issued; strictly increasing, never reused. */
  #contentSequence = 0;
  /** Nesting depth of guarded inventory work; changes inside it are retained. */
  #inventoryGuardDepth = 0;
  /**
   * Row ids whose manager change arrived inside a guarded capture or delivery.
   * Retaining the ids (not just a flag) is what lets the drain capture only the
   * rows that actually changed, and only for rows someone watches.
   */
  readonly #pendingChangedIds = new Set<string>();
  /** True while the drain loop owns delivery, so nested rounds join it instead of recursing. */
  #inventoryDraining = false;
  /** True while one capture's listing is in flight; overlapping captures are refused. */
  #inventoryCapturing = false;
  /** True while one content capture is in flight; overlapping captures are refused. */
  #contentCapturing = false;
  /** The row whose content capture is reading right now, if any. */
  #contentCaptureSessionId: string | undefined;
  /** A change to that same row landed while its capture was reading. */
  #contentCaptureSuperseded = false;
  /** True while the post-bound continuation for a retained change is queued. */
  #inventoryDrainScheduled = false;
  /** The host's own manager change hook, forwarded exactly once per change. */
  #hostOnChange: ((instanceId: string) => void) | undefined;

  constructor(readonly dependencies: OwningHostServiceDependencies) {}

  get manager(): OwningHostManager | undefined {
    return this.#manager;
  }

  openManager(options: InstanceManagerOptions): OwningHostManager {
    if (this.#manager !== undefined) {
      // One owning host owns one manager. A second one would mean two
      // authoritative sets of session facts, so refuse instead of adapting.
      throw new Error("this session host already owns a session manager");
    }
    // The observation seams (inventory and selected-session content) observe this
    // manager's existing change hook and then forward the host's own hook, so the
    // host keeps the callback it passed in and no second notification path is
    // created.
    this.#hostOnChange = options.onChange;
    const manager = this.dependencies.createManager({
      ...options,
      onChange: (instanceId: string) => this.#observeManagerChange(instanceId),
    });
    this.#manager = manager;
    return manager;
  }

  readRow(id: string): NativeInstanceView | undefined {
    const manager = this.#manager;
    if (manager === undefined) return undefined;
    try {
      return manager.list().find((candidate) => candidate.id === id);
    } catch {
      return undefined;
    }
  }

  readInventorySnapshot(): OwningHostInventorySnapshot | undefined {
    // Guarded so a change landing during this listing is retained for delivery
    // rather than interleaved, and so this capture cannot be overtaken.
    return this.#withInventoryGuard(() => this.#captureInventory());
  }

  watchInventory(listener: OwningHostInventoryListener): OwningHostInventoryWatch | undefined {
    if (typeof listener !== "function") {
      throw new TypeError("session-host: watchInventory requires a listener function");
    }
    // Capture and registration are one guarded operation. Nothing can change
    // between them without being retained, so no observation is lost, no
    // duplicate initial callback is required, and a change that lands while the
    // manager is still listing is delivered to this watch as its first
    // notification the moment it is registered.
    let record: InventoryWatchRecord | undefined;
    const snapshot = this.#withInventoryGuard((): OwningHostInventorySnapshot | undefined => {
      const captured = this.#captureInventory();
      if (captured === undefined) return undefined;
      const created: InventoryWatchRecord = { id: this.#nextWatchId++, listener, active: true };
      this.#inventoryWatches.set(created.id, created);
      record = created;
      return captured;
    });
    if (snapshot === undefined || record === undefined) return undefined;
    const watch = record;
    return Object.freeze({
      snapshot,
      unsubscribe: (): void => {
        // Idempotent, and a retired watch can never be re-added or re-notified.
        watch.active = false;
        if (this.#inventoryWatches.get(watch.id) === watch) this.#inventoryWatches.delete(watch.id);
      },
    });
  }

  notifyRosterAuthorityChange(): OwningHostInventorySnapshot | undefined {
    // With no live watch there is nothing to keep coherent, and — exactly as in
    // the manager-change path — no listing is taken and no revision is issued.
    if (this.#inventoryWatches.size === 0) return undefined;
    // One guarded capture and delivery over the one manager, on the same path a
    // manager change uses: a change landing inside it is retained for a newer
    // capture instead of overtaking this one, and a watcher is never handed an
    // older observation after a newer one.
    return this.#withInventoryGuard((): OwningHostInventorySnapshot | undefined => {
      const snapshot = this.#captureInventory();
      if (snapshot === undefined) return undefined;
      this.#notifyInventory(snapshot);
      return snapshot;
    });
  }

  watchSessionContent(
    sessionId: string,
    listener: OwningHostSessionContentListener,
  ): OwningHostSessionContentWatch | undefined {
    if (typeof listener !== "function") {
      throw new TypeError("session-host: watchSessionContent requires a listener function");
    }
    // Capture and registration are one guarded operation over the one manager, so
    // nothing can change between them without being retained, no duplicate
    // initial callback is required, and a change that lands while the capture is
    // reading is delivered to this watch as its first notification.
    let record: SessionContentWatchRecord | undefined;
    let initial: OwningHostSessionContentSnapshot | undefined;
    const snapshot = this.#withInventoryGuard((): OwningHostSessionContentSnapshot | undefined => {
      for (let attempt = 0; attempt < MAX_CONTENT_CAPTURE_ATTEMPTS; attempt += 1) {
        const captured = this.#captureSessionContent(sessionId);
        // A superseded attempt consumed no sequence and published nothing: the
        // retained change delivers a fresh capture, so re-read once synchronously
        // rather than installing a snapshot that could mix two row states.
        if (captured.status === "superseded") continue;
        if (captured.status === "unavailable") return undefined;
        initial = captured.snapshot;
        break;
      }
      if (initial === undefined) return undefined;
      const created: SessionContentWatchRecord = {
        id: this.#nextWatchId++,
        sessionId,
        listener,
        active: true,
      };
      this.#contentWatches.set(created.id, created);
      record = created;
      return initial;
    });
    if (snapshot === undefined || record === undefined) return undefined;
    const watch = record;
    return Object.freeze({
      snapshot,
      unsubscribe: (): void => {
        // Idempotent, and a retired watch can never be re-added or re-notified.
        watch.active = false;
        if (this.#contentWatches.get(watch.id) === watch) this.#contentWatches.delete(watch.id);
      },
    });
  }

  watchInputReadiness(
    sessionId: string,
    listener: OwningHostInputReadinessListener,
  ): OwningHostInputReadinessWatch | undefined {
    if (typeof listener !== "function") {
      throw new TypeError("session-host: watchInputReadiness requires a listener function");
    }
    if (this.#manager === undefined || this.dependencies.teardownRequested()) return undefined;
    const record: InputReadinessWatchRecord = {
      id: this.#nextWatchId++,
      sessionId,
      listener,
      active: true,
      surface: undefined,
      release: undefined,
    observerFailed: false,
    lookupFailed: false,
    };
    this.#readinessWatches.set(record.id, record);
    // Attach now so a hold that opened before this call is already observed, and
    // so no hold can end unnoticed between the read and the subscription.
    this.#attachReadinessSurface(record);
    return Object.freeze({
      isReady: (): boolean => {
        if (!record.active) {
          // A retired watch cannot answer for a live subscription. Reporting
          // "ready" here would be a guess, and a guess is not permission to write.
          throw new Error("session-host: input readiness observation is unavailable");
        }
        this.#attachReadinessSurface(record);
        return this.#readinessIsReady(record);
      },
      unsubscribe: (): void => {
        if (!record.active) return;
        record.active = false;
        if (this.#readinessWatches.get(record.id) === record) this.#readinessWatches.delete(record.id);
        this.#detachReadinessSurface(record);
      },
    });
  }

  /**
   * The watched row's current surface. `undefined` is the seam ANSWERING "this row has
   * no parse pipeline". A read that cannot be answered at all — the manager is gone,
   * teardown has started, or the manager itself refused the lookup — THROWS: "I cannot
   * tell" is not the same fact as "there is nothing to wait for", and turning one into
   * the other would make a broken observation into permission to write.
   */
  #readinessSurface(record: InputReadinessWatchRecord): TerminalSurface | undefined {
    const manager = this.#manager;
    if (manager === undefined || this.dependencies.teardownRequested()) {
      throw new Error("session-host: input readiness observation is unavailable");
    }
    return manager.surface(record.sessionId);
  }

  /**
   * Keep one watch attached to the surface its row actually has right now. A row
   * that lost or replaced its parse pipeline is re-attached (the old observer is
   * released first). A row with no surface has no redraw in flight to wait for, which
   * is the seam ANSWERING, not a failure. A surface whose observer cannot be attached
   * is a failure: the watch stays marked and every read of it throws, because an
   * observation that can never report is never permission to skip the deferral.
   */
  #attachReadinessSurface(record: InputReadinessWatchRecord): void {
    if (!record.active) return;
    let surface: TerminalSurface | undefined;
    try {
      surface = this.#readinessSurface(record);
    } catch {
      // The lookup itself failed. Release whatever observer this watch still holds —
      // an observer on a surface the service can no longer confirm is worthless — and
      // mark the watch failed, so every read of it throws until a lookup answers again.
      // Contained here: a registered watch never leaks its exception to the caller that
      // is only trying to keep it attached.
      this.#detachReadinessSurface(record);
      record.lookupFailed = true;
      return;
    }
    // The lookup answered, so the lookup failure no longer stands. Nothing else is
    // cleared here: an observer that could not be attached stays a failure until the
    // watch is re-attached to a surface, which the identity change below performs.
    record.lookupFailed = false;
    if (record.surface !== surface) {
      const release = record.release;
      record.surface = surface;
      record.release = undefined;
      try {
        release?.();
      } catch {
        // Contained: releasing an observation is never load-bearing for a row.
      }
      if (surface !== undefined) {
        try {
          const attach = surface.onRedrawSettled(() => this.#notifyReadinessWatch(record));
          record.release = typeof attach === "function" ? attach : undefined;
          record.observerFailed = typeof attach !== "function";
        } catch {
          record.release = undefined;
          record.observerFailed = true;
        }
      } else {
        // Nothing to observe on a row without a parse pipeline: an honest answer.
        record.observerFailed = false;
      }
    }
  }

  #detachReadinessSurface(record: InputReadinessWatchRecord): void {
    const release = record.release;
    record.surface = undefined;
    record.release = undefined;
    if (release === undefined) return;
    try {
      release();
    } catch {
      // Contained, exactly like a watch unsubscribe failure elsewhere here.
    }
  }

  /**
   * Live readiness of one watch: `false` only while its surface holds a redraw. A row
   * with no surface answers `true` — there is no redraw in flight to wait for. A
   * surface that reports `"unavailable"` (a failed parse or a disposed surface) and a
   * watch that cannot answer at all — a failed observer, or a manager whose surface
   * lookup cannot be answered — both THROW instead of guessing: an ungrounded pipeline
   * is never reported as a healthy surface with nothing in flight, so the endpoint
   * cancels what waits there rather than writing it.
   */
  #readinessIsReady(record: InputReadinessWatchRecord): boolean {
    if (record.observerFailed || record.lookupFailed) {
      throw new Error("session-host: input readiness observation is unavailable");
    }
    const surface = record.surface ?? this.#readinessSurface(record);
    if (surface === undefined) return true;
    // A failed or disposed pipeline and a surface that cannot answer both
    // propagate: ungroundable is never "ready".
    const state = surface.redrawState();
    if (state === "unavailable") {
      throw new Error("session-host: input readiness observation is unavailable");
    }
    return state === "clear";
  }

  /**
   * Whether one watch's hold is unchanged for the purpose of skipping a duplicate
   * notification. An unanswerable observation is NOT treated as "still held": the
   * caller notifies instead, and the endpoint fails closed on its own re-read.
   */
  #readinessStillHeld(record: InputReadinessWatchRecord): boolean {
    try {
      return this.#readinessIsReady(record) === false;
    } catch {
      return false;
    }
  }

  /** Deliver one readiness change to one live watch; listener failures stay contained. */
  #notifyReadinessWatch(record: InputReadinessWatchRecord): void {
    if (!record.active) return;
    let ready: boolean;
    try {
      ready = this.#readinessIsReady(record);
    } catch {
      // Wake anyway: the listener re-reads the seam itself and fails closed there,
      // so an unanswerable observation strands nothing.
      ready = false;
    }
    try {
      record.listener(ready);
    } catch {
      // Contained: readiness observation is never load-bearing for a row, a
      // session, or another watcher.
    }
  }

  /**
   * Re-attach and notify the readiness watches of changed rows. A manager change
   * is where a row's surface can appear, disappear, or change identity, and it is
   * also a fresh moment whose readiness must be reported even when the surface's
   * own hold-end observer cannot fire (for example a row that lost its pipeline
   * mid-hold). A watch whose surface is unchanged and still holding stays quiet:
   * the hold itself has not ended.
   */
  #notifyReadinessWatches(changedIds: readonly string[]): void {
    if (this.#readinessWatches.size === 0) return;
    for (const sessionId of changedIds) {
      for (const record of [...this.#readinessWatches.values()]) {
        if (!record.active || record.sessionId !== sessionId) continue;
        const previous = record.surface;
        this.#attachReadinessSurface(record);
        if (record.surface !== undefined && record.surface === previous && this.#readinessStillHeld(record)) {
          continue;
        }
        this.#notifyReadinessWatch(record);
      }
    }
  }

  startSession(createOptions: CreateInstanceOptions, cloneStillAuthorized?: () => boolean): Promise<StartedSessionOutcome> {
    return this.#startSession(createOptions, cloneStillAuthorized ? { cloneStillAuthorized } : undefined) as Promise<StartedSessionOutcome>;
  }

  startNewSession(createOptions: CreateInstanceOptions, cloneStillAuthorized?: () => boolean): Promise<StartedNewSessionOutcome> {
    return this.#startSession(createOptions, { refuseMissingWorkspace: true, ...(cloneStillAuthorized ? { cloneStillAuthorized } : {}) });
  }

  async #startSession(
    createOptions: CreateInstanceOptions,
    controls: CreateInstanceControls | undefined,
  ): Promise<StartedNewSessionOutcome> {
    const manager = this.#manager;
    if (manager === undefined || this.dependencies.teardownRequested()) return { status: "unavailable" };
    let id: string;
    try {
      // The ordinary start keeps its exact one-argument create call.
      id = await (controls === undefined ? manager.create(createOptions) : manager.create(createOptions, controls));
    } catch (error) {
      // Only the opted-in refusal, thrown before any row existed, is a missing
      // workspace; a teardown that began meanwhile still claims nothing.
      if (controls !== undefined && isMissingWorkspaceRefusal(error)) {
        return this.#manager !== manager || this.dependencies.teardownRequested()
          ? { status: "unavailable" }
          : { status: "missing-workspace" };
      }
      return isDuplicateOwnedLaunchFailure(error) ? { status: "duplicate" } : { status: "failed" };
    }
    // A create interrupted by host teardown may have launched a child that is
    // no longer observable here. Never claim a result for that case.
    if (this.#manager !== manager || this.dependencies.teardownRequested()) return { status: "unavailable" };
    let row: NativeInstanceView | undefined;
    try {
      row = manager.list().find((candidate) => candidate.id === id);
    } catch {
      // A deliberate New session has no requester to acknowledge: an unreadable
      // listing simply means no usable session came up for the operator.
      return { status: "failed" };
    }
    if (row?.lifecycle === "error" && row.cloneFailure !== undefined) {
      return { status: "clone-failed", reason: row.cloneFailure };
    }
    if (row === undefined || row.lifecycle === "error" || row.lifecycle === "starting") {
      return { status: "not-ready" };
    }
    return { status: "started", id };
  }

  async spawnRequestedChild(
    parentInstanceId: string,
    request: SessionSpawnInput,
    parentStillCurrent?: () => boolean,
  ): Promise<SessionSpawnOutcome> {
    const manager = this.#manager;
    if (manager === undefined || this.dependencies.teardownRequested()) return "failed";
    // An explicit destination host is never a local launch: nothing is created.
    if (request.host !== undefined) return "failed";
    const kind = request.kind;
    if (kind !== undefined && kind !== "pi" && !isNativeCliBackend(kind)) return "failed";
    let parent: NativeInstanceView | undefined;
    try {
      parent = manager.list().find((view) => view.id === parentInstanceId);
    } catch {
      return "failed";
    }
    if (!parent || parent.lifecycle !== "alive" || parent.hasLiveProcess !== true) return "failed";
    // The caller's parent proof is the LAST admission. Nothing below awaits before
    // the manager create posts its row synchronously, so a parent that fell, or a
    // request that was cancelled, before this read never admits a row, workspace,
    // or process.
    if (parentStillCurrent !== undefined) {
      let current = false;
      try {
        current = parentStillCurrent() === true;
      } catch {
        current = false;
      }
      if (!current) return "failed";
    }

    let childId: string;
    try {
      // Omitted or explicit `pi` is exactly the legacy Pi create. A native kind maps
      // ONLY to that backend's default target: no configured worker profile, no
      // other backend, and no Pi fallback when that launch cannot start.
      const createWorkspace = parseWorkspaceCreation(request.createWorkspace);
      const options: CreateInstanceOptions = {
        workspace: request.workspace,
        initialRequest: { title: request.title, prompt: request.prompt },
        ...(kind === undefined || kind === "pi"
          ? {}
          : { backend: kind, nativeCliTarget: NATIVE_CLI_DEFAULT_TARGET_IDS[kind] }),
        // Opt-in creation of this host's own workspace, inside the same one create;
        // absence and `false` keep the exact noncreating create options.
        ...(createWorkspace ? { createWorkspace } : {}),
      };
      childId = typeof createWorkspace === "object"
        ? await manager.create(options, {
            cloneStillAuthorized: () => this.#manager === manager && !this.dependencies.teardownRequested()
              && (!parentStillCurrent || parentStillCurrent() === true)
              && manager.list().some(row => row.id === parentInstanceId && row.lifecycle === "alive" && row.hasLiveProcess),
          })
        : await manager.create(options);
    } catch {
      return "failed";
    }
    // A create interrupted by host teardown may have launched a child that is
    // no longer observable here. Never report that case as a definite failure.
    if (this.#manager !== manager || this.dependencies.teardownRequested()) return "unknown";
    let child: NativeInstanceView | undefined;
    try {
      child = manager.list().find((view) => view.id === childId);
    } catch {
      return "unknown";
    }
    if (!child) return "unknown";
    // An errored launch is never a confirmed start. While it still owns a process —
    // a child whose wiring failed, or an unsettled owned Codex backend whose
    // readiness was refused before any TUI existed — or after a child of it already
    // ran, the request may or may not have been delivered. A named Codex preparation
    // may also have created a thread before the backend settled and without ever
    // starting a TUI. None of these is a definite no-effect `failed`.
    if (child.lifecycle === "error") {
      if (child.hasLiveProcess === true || child.exitCode !== undefined) return "unknown";
      if (child.cloneFailure !== undefined) return { outcome: "failed", cloneFailure: child.cloneFailure };
      if (kind === "codex") {
        try {
          if (manager.mayHaveCreatedNamedCodexThread?.(childId) === true) return "unknown";
        } catch {
          return "unknown";
        }
      }
      return "failed";
    }
    if (!child.hasLiveProcess && child.exitCode === undefined) return "failed";
    if (child.hasLiveProcess && this.dependencies.launchedAddress) {
      try {
        const address = await this.dependencies.launchedAddress(childId);
        if (address && this.#manager === manager && !this.dependencies.teardownRequested() && (!parentStillCurrent || parentStillCurrent())) {
          return { outcome: "started", address };
        }
      } catch { /* A missing optional address cannot undo an observed launch. */ }
    }
    return "started";
  }

  admitSavedConversation(catalog: SavedSessionCatalog, row: SavedSessionRow): SavedSessionAdmissionResult {
    const manager = this.#manager;
    if (manager === undefined) return { status: "refused", reason: "unknown-row" };
    try {
      return admitSavedSession(catalog, row, { ownedLiveSessions: manager.ownedLiveSessions() });
    } catch {
      return { status: "refused", reason: "unknown-row" };
    }
  }

  validateSavedConversationDeletion(
    catalog: SavedSessionCatalog,
    row: SavedSessionRow,
  ): SavedSessionDeletionRefusalReason | undefined {
    const manager = this.#manager;
    if (manager === undefined) return "unknown-live-binding";
    try {
      return validateOwnedSavedSessionDeletion(manager, catalog, row);
    } catch {
      return "unknown-live-binding";
    }
  }

  async startSavedConversation(
    catalog: SavedSessionCatalog,
    row: SavedSessionRow,
    authorize: SavedMutationAuthorization,
  ): Promise<GuardedSavedResumeResult> {
    const manager = this.#manager;
    if (manager === undefined || this.#teardownRequestedOrUnknown()) return { status: "refused", reason: "unavailable" };
    if (typeof authorize !== "function") return { status: "refused", reason: "not-authorized" };
    let start: OwningHostManager["startSavedSession"];
    try {
      start = manager.startSavedSession;
    } catch {
      start = undefined;
    }
    if (typeof start !== "function") return { status: "refused", reason: "unavailable" };
    let result: GuardedSavedResumeResult;
    try {
      result = closedSavedResumeResult(await start.call(manager, catalog, row, this.#savedMutationGuard(manager, authorize)));
    } catch {
      // The primitive threw somewhere this boundary cannot see: whether the create
      // path was invoked is unknown, so no refusal is claimed.
      return { status: "unknown" };
    }
    if (result.status === "started" || result.status === "not-ready") {
      // Read only after the protected invocation, exactly like startSession: a
      // create interrupted by teardown may own a child that is not observable here.
      if (this.#manager !== manager || this.#teardownRequestedOrUnknown()) return { status: "unknown" };
    }
    return result;
  }

  deleteSavedConversation(
    catalog: SavedSessionCatalog,
    row: SavedSessionRow,
    authorize: SavedMutationAuthorization,
  ): GuardedSavedDeletionResult {
    const manager = this.#manager;
    if (manager === undefined || this.#teardownRequestedOrUnknown()) return { status: "refused", reason: "unavailable" };
    if (typeof authorize !== "function") return { status: "refused", reason: "not-authorized" };
    let remove: OwningHostManager["deleteSavedSession"];
    try {
      remove = manager.deleteSavedSession;
    } catch {
      remove = undefined;
    }
    if (typeof remove !== "function") return { status: "refused", reason: "unavailable" };
    try {
      // No post-check: a native deletion that succeeded is reported as such even
      // if authorization or the host changed afterwards.
      return closedSavedDeletionResult(remove.call(manager, catalog, row, this.#savedMutationGuard(manager, authorize)));
    } catch {
      return { status: "unknown" };
    }
  }

  /**
   * The guard handed to the manager's atomic primitives: this service's own
   * in-memory manager identity around the caller's final authorization. It calls
   * no injected dependency (the teardown latch was read before the primitive), and
   * only an exact `true` from the caller authorizes.
   */
  #savedMutationGuard(manager: OwningHostManager, authorize: SavedMutationAuthorization): SavedMutationAuthorization {
    return (): boolean => {
      if (this.#manager !== manager) return false;
      let granted: unknown;
      try {
        granted = authorize();
      } catch {
        return false;
      }
      return granted === true && this.#manager === manager;
    };
  }

  /** The host teardown latch for the guarded primitives; an unreadable latch is closing. */
  #teardownRequestedOrUnknown(): boolean {
    try {
      return this.dependencies.teardownRequested();
    } catch {
      return true;
    }
  }

  readExitedResumeTarget(id: string): ExitedResumeTarget | undefined {
    const view = this.readRow(id);
    if (!view || view.lifecycle !== "exited" || view.hasLiveProcess !== false) return undefined;
    const retained = view.lastNativeSession;
    if (!retained || !isValidNativeSessionId(retained.sessionId)
      || !Number.isSafeInteger(retained.epoch) || retained.epoch < 1) return undefined;
    const persistence = retained.persistence === "saved" || retained.persistence === "unsaved"
      ? retained.persistence
      : "unknown";
    return { workspace: view.workspace, binding: { sessionId: retained.sessionId, persistence }, epoch: retained.epoch };
  }

  observeOwnedChildSettlement(fallbackRemaining: number | undefined): OwnedChildSettlement {
    const manager = this.#manager;
    if (manager === undefined) {
      // No manager was ever constructed: this host owns no child at all.
      return { settled: true, remaining: fallbackRemaining ?? 0 };
    }
    try {
      const liveViews = manager.list().filter((view) => view.hasLiveProcess);
      return { settled: true, remaining: liveViews.length };
    } catch {
      const remaining = fallbackRemaining ?? 0;
      try {
        const live = manager.hasLiveProcesses();
        return { settled: true, remaining: remaining === 0 && live ? 1 : remaining };
      } catch {
        // Both owned-child queries are unavailable: no positive settlement
        // evidence exists, so exclusive ownership is retained fail closed.
        return { settled: false, remaining };
      }
    }
  }

  /**
   * Run one observation so a manager change arriving inside it is retained
   * rather than interleaved. Only the outermost frame drains, so nested work
   * joins one delivery loop instead of recursing into another delivery.
   */
  #withInventoryGuard<T>(operation: () => T): T {
    this.#inventoryGuardDepth += 1;
    try {
      return operation();
    } finally {
      this.#inventoryGuardDepth -= 1;
      if (this.#inventoryGuardDepth === 0) this.#drainWatches();
    }
  }

  /**
   * Capture one immutable inventory observation from the one manager.
   *
   * A capture attempted while another capture's listing is still in flight for
   * this run is transiently unavailable. Two overlapping listings cannot be
   * ordered against each other — the older listing would otherwise be stamped
   * with a newer revision and delivered as fresher facts — so the attempt
   * reports no inventory instead of publishing an observation it cannot order.
   * Nothing is retried and no revision is consumed; the caller reads again once
   * the listing in flight has returned. A missing manager, a closing host, or a
   * throwing listing likewise yields undefined and consumes no revision.
   */
  #captureInventory(): OwningHostInventorySnapshot | undefined {
    if (this.#inventoryCapturing) return undefined;
    this.#inventoryCapturing = true;
    try {
      return this.#captureInventoryOnce();
    } finally {
      this.#inventoryCapturing = false;
    }
  }

  #captureInventoryOnce(): OwningHostInventorySnapshot | undefined {
    const manager = this.#manager;
    if (manager === undefined || this.dependencies.teardownRequested()) return undefined;
    let rows: readonly OwningHostInventoryRow[];
    try {
      rows = copyInventoryRows(manager.list(), this.dependencies.rosterSlotIdFor, this.dependencies.rosterLabelFor,
        this.dependencies.rosterRecoveryFor);
    } catch {
      // An unreadable listing is an unavailable inventory, never an empty one.
      return undefined;
    }
    let unavailableRows: readonly OwningHostInventoryRow[] = [];
    try {
      const listed = new Set(rows.flatMap((row) => row.rosterSlotId === undefined ? [] : [row.rosterSlotId]));
      unavailableRows = this.dependencies.rosterUnavailableRows?.(listed) ?? [];
    } catch {
      // Unreadable placeholders are simply not offered; the real rows stand.
    }
    // The revision is taken from the counter only after this listing returned, so
    // a capture can never publish or roll back a revision underneath a running
    // one. Past the safe-integer ceiling this run stops reporting inventory
    // rather than wrapping.
    const revision = this.#inventoryRevision + 1;
    if (!Number.isSafeInteger(revision)) return undefined;
    this.#inventoryRevision = revision;
    return Object.freeze({ hostRunId: this.#hostRunId, revision, rows,
      ...(unavailableRows.length === 0 ? {} : { unavailableRows: Object.freeze([...unavailableRows]) }) });
  }

  /**
   * Deliver one capture to every live watch. The live set is copied first, so a
   * watch installed by a callback — which already received its own initial
   * snapshot — never gets this in-flight notification, and a watch retired
   * mid-delivery is skipped rather than resurrected. Each listener is isolated:
   * one failure never reaches the manager, the host's own hook, or another
   * watcher, and never touches a session.
   */
  #notifyInventory(snapshot: OwningHostInventorySnapshot | undefined): void {
    for (const watch of [...this.#inventoryWatches.values()]) {
      if (!watch.active) continue;
      try {
        watch.listener(snapshot);
      } catch {
        // Contained: watch delivery is observation only and is never load-bearing
        // for a row, a launch, or the host's own refresh path.
      }
    }
  }

  /**
   * Capture one coherent content observation of one row from the one manager.
   *
   * The row listing is read first, then the row's canonical geometry, then its
   * own surface. The manager's change hook is the only synchronous reentrant
   * point in a capture, and it can only run from inside a manager call; a change
   * to this same row while the capture is reading is therefore reported as
   * superseded and never published, because the tuple, geometry, frame, and
   * input modes it could see may mix two states. A retained change delivers a
   * fresh capture once the guard unwinds.
   *
   * Every other failure is an honest unavailable observation: a missing or
   * throwing row, surface, or geometry read, a throwing frame or input-mode read,
   * host teardown, or an overlapping capture. A frame whose dimensions disagree
   * with the canonical geometry is a mixed observation too, so it is refused
   * rather than resized or padded. Nothing is fabricated, no fallback dimensions
   * are used, and no sequence is consumed by a refused attempt.
   */
  #captureSessionContent(sessionId: string): SessionContentCapture {
    if (this.#contentCapturing) return { status: "unavailable" };
    const manager = this.#manager;
    if (manager === undefined || this.dependencies.teardownRequested()) return { status: "unavailable" };
    this.#contentCapturing = true;
    this.#contentCaptureSessionId = sessionId;
    this.#contentCaptureSuperseded = false;
    try {
      let row: NativeInstanceView | undefined;
      try {
        row = manager.list().find((candidate) => candidate.id === sessionId);
      } catch {
        return { status: "unavailable" };
      }
      if (row === undefined) return { status: "unavailable" };
      if (this.#contentCaptureSuperseded) return { status: "superseded" };

      let geometry: SessionGeometry | undefined;
      try {
        geometry = manager.instanceGeometry(sessionId);
      } catch {
        return { status: "unavailable" };
      }
      if (geometry === undefined) return { status: "unavailable" };

      let surface: TerminalSurface | undefined;
      try {
        surface = manager.surface(sessionId);
      } catch {
        return { status: "unavailable" };
      }
      if (surface === undefined) return { status: "unavailable" };

      let observed: { readonly frame: TerminalFrame; readonly inputModes: TerminalInputModes } | undefined;
      try {
        // Mode facts are read from the same committed frame as `frame()`. Reading
        // `inputModes()` here would publish this surface's temporary mid-frame
        // mouse withholding as a mode fact of a frame that still shows mouse
        // reporting, which is exactly what made a live viewer refuse input it
        // should have been allowed to send (#500).
        observed = { frame: surface.frame(), inputModes: surface.publishedInputModes() };
      } catch {
        return { status: "unavailable" };
      }
      if (observed === undefined) return { status: "unavailable" };
      const { frame, inputModes } = observed;
      if (this.#contentCaptureSuperseded) return { status: "superseded" };
      // A teardown that began during the read leaves the row unobservable: do not
      // publish a snapshot for a host that is already closing.
      if (this.dependencies.teardownRequested()) return { status: "unavailable" };
      if (frame.cols !== geometry.cols || frame.rows !== geometry.rows) {
        // A frame at any other size is not this row's canonical content.
        return { status: "unavailable" };
      }

      // The sequence is taken only after every fact was read, so a capture can
      // never publish or roll back a sequence underneath a running one. Past the
      // safe-integer ceiling this run stops reporting content rather than wrapping.
      const sequence = this.#contentSequence + 1;
      if (!Number.isSafeInteger(sequence)) return { status: "unavailable" };
      this.#contentSequence = sequence;
      return {
        status: "observed",
        snapshot: Object.freeze({
          hostRunId: this.#hostRunId,
          sessionId,
          nativeSession: copyNativeSessionTuple(row.nativeSession),
          sequence,
          geometry: Object.freeze({
            cols: geometry.cols,
            rows: geometry.rows,
            revision: geometry.revision,
          }),
          frame: copyTerminalFrame(frame),
          inputModes: Object.freeze({
            kittyFlags: inputModes.kittyFlags,
            applicationCursorKeys: inputModes.applicationCursorKeys,
            applicationKeypad: inputModes.applicationKeypad,
            bracketedPaste: inputModes.bracketedPaste,
            mouseTracking: inputModes.mouseTracking,
            modifyOtherKeys: inputModes.modifyOtherKeys,
            mouseEncoding: inputModes.mouseEncoding,
          }),
        }),
      };
    } finally {
      this.#contentCapturing = false;
      this.#contentCaptureSessionId = undefined;
    }
  }

  /** Select the live watches of each changed row before anything is notified. */
  #planContentDeliveries(changedIds: readonly string[]): SessionContentDelivery[] {
    const planned: SessionContentDelivery[] = [];
    for (const sessionId of changedIds) {
      const watches = [...this.#contentWatches.values()]
        .filter((watch) => watch.sessionId === sessionId);
      if (watches.length > 0) planned.push({ sessionId, watches });
    }
    return planned;
  }

  /**
   * Capture each affected row once and deliver it to the watches selected for
   * that row. A retired watch is skipped at call time, even when it was retired
   * by another listener in this same pass, and each listener's failure stays
   * contained. Nothing is captured for a row nobody watches.
   */
  #deliverSessionContent(planned: readonly SessionContentDelivery[]): void {
    for (const { sessionId, watches } of planned) {
      // Every watch selected for this row was retired by a callback before its
      // turn: capture nothing for a row nobody observes.
      if (!watches.some((watch) => watch.active)) continue;
      const captured = this.#captureSessionContent(sessionId);
      // A same-row change landed during this capture: it is retained, so a newer
      // capture follows. Publishing this one could mix two row states.
      if (captured.status === "superseded") continue;
      const snapshot = captured.status === "observed" ? captured.snapshot : undefined;
      for (const watch of watches) {
        if (!watch.active) continue;
        try {
          watch.listener(snapshot);
        } catch {
          // Contained: content observation is never load-bearing for a row, a
          // launch, the host's own refresh path, or another watcher.
        }
      }
    }
  }

  /**
   * Deliver one manager change to the inventory and the affected content rows.
   * The affected watch sets are selected before any listener runs, so a watch
   * installed by a callback — which already captured its own initial snapshot —
   * never receives this in-flight notification. With no watch at all this does
   * no capture: no listing, no frame, no input modes.
   */
  #deliverChangedRows(changedIds: readonly string[]): void {
    const inventoryWatched = this.#inventoryWatches.size > 0;
    const planned = this.#planContentDeliveries(changedIds);
    const readinessWatched = this.#readinessWatches.size > 0;
    if (!inventoryWatched && planned.length === 0 && !readinessWatched) return;
    if (inventoryWatched) this.#notifyInventory(this.#captureInventory());
    this.#deliverSessionContent(planned);
    // Last, so a woken observer re-reads the newest observation rather than a
    // fact the same change is about to replace.
    if (readinessWatched) this.#notifyReadinessWatches(changedIds);
  }

  /**
   * The manager's single change hook. With no watchers this allocates no
   * snapshot at all — ordinary per-row change notifications stay as cheap as
   * they were before this seam existed — and the host's original hook runs
   * exactly once with its own exception behavior unchanged, still contained by
   * the manager itself, including for a retained change.
   */
  #observeManagerChange(instanceId: string): void {
    if (this.#inventoryGuardDepth > 0) {
      // A change landed inside a capture or a delivery. Retain which row changed:
      // the outermost frame delivers a newer capture once the in-flight work
      // unwinds, so no watcher is handed older facts after newer ones and no
      // revision or sequence is issued from two places at once. A change to the
      // row a capture is reading also marks that capture superseded.
      this.#pendingChangedIds.add(instanceId);
      if (instanceId === this.#contentCaptureSessionId) this.#contentCaptureSuperseded = true;
    } else {
      this.#withInventoryGuard(() => this.#deliverChangedRows([instanceId]));
    }
    this.#hostOnChange?.(instanceId);
  }

  /** True while a retained change has at least one live observer to deliver it to. */
  #hasDeliverablePendingChange(): boolean {
    // A completed drain leaves nothing retained: never queue a continuation for
    // an empty pending set, whatever watches still exist.
    if (this.#pendingChangedIds.size === 0) return false;
    if (this.#inventoryWatches.size > 0) return true;
    for (const sessionId of this.#pendingChangedIds) {
      for (const watch of this.#contentWatches.values()) {
        if (watch.sessionId === sessionId) return true;
      }
    }
    return false;
  }

  /**
   * Deliver what a reentrant change retained, once the outermost guarded
   * operation unwound. Each round is one fresh capture per interested observer,
   * so a watcher only ever moves forward, and only rows that actually changed
   * are captured. Rounds are bounded so a watcher that mutates the manager from
   * its own callback cannot spin the host inside one manager notification. A
   * change still retained when that bound is exhausted gets exactly one
   * event-loop continuation, so a finite chain of callback-driven mutations
   * reaches its final state without depending on an unrelated change, read, or
   * subscription. The continuation is one-shot per outstanding retained change —
   * never a poll, never a retry of a read that already answered — and the same
   * live-and-active watch checks apply, so a retired watch is never resurrected.
   */
  #drainWatches(): void {
    if (this.#pendingChangedIds.size === 0 || this.#inventoryDraining) return;
    this.#inventoryDraining = true;
    try {
      for (let round = 0;
        round < MAX_INVENTORY_DELIVERY_ROUNDS && this.#pendingChangedIds.size > 0;
        round += 1) {
        const changedIds = [...this.#pendingChangedIds];
        this.#pendingChangedIds.clear();
        const inventoryWatched = this.#inventoryWatches.size > 0;
        const planned = this.#planContentDeliveries(changedIds);
        if (!inventoryWatched && planned.length === 0) continue;
        // Guarded inline rather than through #withInventoryGuard, so this loop and
        // not a nested guard exit owns every round.
        this.#inventoryGuardDepth += 1;
        try {
          if (inventoryWatched) this.#notifyInventory(this.#captureInventory());
          this.#deliverSessionContent(planned);
        } finally {
          this.#inventoryGuardDepth -= 1;
        }
      }
    } finally {
      this.#inventoryDraining = false;
      if (this.#hasDeliverablePendingChange() && !this.#inventoryDrainScheduled) {
        this.#inventoryDrainScheduled = true;
        setImmediate(() => {
          this.#inventoryDrainScheduled = false;
          this.#drainWatches();
        });
      }
    }
  }

  openViewer(options?: OwningHostViewerOptions): SessionViewerState | undefined {
    const manager = this.#manager;
    if (manager === undefined || this.dependencies.teardownRequested()) return undefined;
    const viewerOptions: ViewerOpenOptions | undefined = options === undefined
      ? undefined
      : {
        // This host's own run identity, never a caller-selected one.
        hostRunId: this.#hostRunId,
        nativeClipboardSink: options.nativeClipboardSink,
      };
    try {
      return manager.openViewer(viewerOptions);
    } catch {
      return undefined;
    }
  }

  readViewer(viewerId: string): SessionViewerState | undefined {
    const manager = this.#manager;
    if (manager === undefined) return undefined;
    try {
      return manager.viewerState(viewerId);
    } catch {
      return undefined;
    }
  }

  readSessionViewers(sessionId: string): readonly SessionViewerState[] {
    const manager = this.#manager;
    if (manager === undefined) return [];
    try {
      return manager.sessionViewers(sessionId);
    } catch {
      return [];
    }
  }

  updateViewer(viewerId: string, update: SessionViewerUpdate = {}): SessionViewerUpdateResult {
    const manager = this.#manager;
    if (manager === undefined) return { applied: false, reason: "unknown-viewer" };
    try {
      return manager.updateViewer(viewerId, update);
    } catch {
      // A manager that cannot record a viewer fact cannot size a session either:
      // report the refusal instead of resizing anything on a guess.
      return { applied: false, reason: "unknown-viewer" };
    }
  }

  closeViewer(viewerId: string): boolean {
    const manager = this.#manager;
    if (manager === undefined) return false;
    try {
      return manager.closeViewer(viewerId);
    } catch {
      return false;
    }
  }

  readViewerInputSource(viewerId: string): NativeViewerAnyInputSource | undefined {
    const manager = this.#manager;
    // A manager without the seam, a throwing read, or a closing host is simply not
    // an input path; nothing is inferred and no provider is fabricated.
    if (manager === undefined || this.dependencies.teardownRequested()
      || typeof manager.readViewerInputSource !== "function") {
      return undefined;
    }
    try {
      return manager.readViewerInputSource(viewerId);
    } catch {
      return undefined;
    }
  }

  writeViewerInput(viewerId: string, request: NativeViewerInputRequest): NativeViewerInputResult {
    const manager = this.#manager;
    if (manager === undefined || this.dependencies.teardownRequested()) {
      return { status: "refused", reason: "unavailable" };
    }
    if (typeof manager.writeViewerInput !== "function") {
      return { status: "refused", reason: "unavailable" };
    }
    // The run fence belongs to this boundary: only the host run that minted the
    // source can spend it, and this service never accepts another run's identity.
    const candidate: unknown = request;
    if (typeof candidate !== "object" || candidate === null
      || !Object.hasOwn(candidate, "expectedSource")
      || !Object.hasOwn(candidate, "expectedInputModes")
      || !Object.hasOwn(candidate, "data")) {
      return { status: "refused", reason: "invalid-input" };
    }
    const expected = (candidate as { expectedSource: unknown }).expectedSource;
    const runId = typeof expected === "object" && expected !== null
      ? (expected as { hostRunId?: unknown }).hostRunId
      : undefined;
    if (runId !== this.#hostRunId) {
      return { status: "refused", reason: "stale-source" };
    }
    try {
      return manager.writeViewerInput(viewerId, request);
    } catch {
      // The manager threw somewhere inside an operation whose PTY handoff cannot be
      // observed from here: that is an unknown outcome, never a claimed refusal and
      // never a retry.
      return { status: "unknown" };
    }
  }

  readSessionGeometry(id: string): SessionGeometry | undefined {
    const manager = this.#manager;
    if (manager === undefined) return undefined;
    try {
      return manager.instanceGeometry(id);
    } catch {
      return undefined;
    }
  }

  setInitialGeometry(cols: number, rows: number): void {
    const manager = this.#manager;
    if (manager === undefined) return;
    try {
      manager.setInitialGeometry(cols, rows);
    } catch {
      // Teardown already closed the manager; nothing further is adopted.
    }
  }
}

/** Create the local owning-host service for one session host run. */
export function createLocalOwningHostService(
  dependencies: OwningHostServiceDependencies,
): OwningHostService {
  return new LocalOwningHostService(dependencies);
}
