/**
 * The roster's vocabulary: the rows Main hands over, the drawn highlights Main
 * may ask about, and the closed set of requests a roster row can make. Types
 * only. `sidebar` re-exports the public ones, so callers keep one import.
 */
import type { NativeCallbackDeliveryState } from "./native-callback-delivery-state";
import type { NativeStatusSupportMap } from "./native-status";
import type { PeerUiHost } from "./peer-ui-protocol";
import type { SessionHostNativeSession } from "./protocol";
import type { NativeCliBackend, SessionBackend } from "./session-backend";

/** One roster row: a top-level snapshot of one host-owned instance. */
export interface SidebarItem {
  readonly id: string;
  readonly label: string;
  readonly workspace: string;
  readonly agentDir: string;
  readonly lifecycle: "starting" | "alive" | "exited" | "error";
  /** True only while the host still owns the instance's native process handle. */
  readonly hasLiveProcess?: boolean;
  /**
   * True only for a remembered conversation that owns no process and cannot be
   * restarted (its row is a bounded placeholder, not a session). Such an entry
   * is never activatable: Enter must not change focus or input ownership.
   */
  readonly unavailable?: boolean;
  /**
   * Which provider backend this row belongs to (issue #277). Absence means the
   * review-gate-managed Pi child, exactly as for every row drawn before native
   * CLI hosting; a value outside the closed backend set is dropped, never
   * guessed. This is display identity ONLY: a native row never reports a Pi
   * native conversation, and its agent/input/activity telemetry stays unknown.
   */
  readonly backend?: SessionBackend;
  /**
   * #912, #922: present (only ever `true`) exactly when Main itself marked this
   * row, of any backend, as one whose exact saved conversation it can reopen in
   * the same slot: a restore that settled unavailable, or a session that stopped.
   * Main is the sole authority for that fact; the sidebar never infers it from a
   * label, an activity phrase, a lifecycle, or its own failure notice. A value
   * other than `true` is dropped, and an unflagged row keeps its own behavior.
   */
  readonly retryNativeRestore?: true;
  /**
   * #953: present (only ever `true`) exactly when Main is holding this row as
   * the ONE automatic Claude restoration that is waiting for Claude to close the
   * exact conversation it still reports open. It is a PRESENTATION fact only:
   * the row stays the same managed row with the same launch owner, it is never
   * `unavailable`, never an error, and never a claim that the old process is
   * gone or that this host owns or runs anything. Main is the sole authority;
   * the sidebar never infers waiting from a label, an activity phrase, or a
   * lifecycle, and a value other than `true` is dropped.
   */
  readonly restoreWaiting?: true;
  /** true/false when observed; null means unknown (never rendered as false). */
  readonly busy: boolean | null;
  readonly pendingInput: boolean | null;
  readonly inputSurface: boolean;
  /** Generic top-level activity lines; at most 2 are rendered, sanitized. */
  readonly activity: readonly string[];
	/** Last validated canonical native conversation identity and display name. */
	readonly nativeSession?: SessionHostNativeSession | null;
  readonly exitCode?: number;
  /**
   * Observed OWNERSHIP count of unsettled background task work from
   * protocol/backend telemetry: active/queued logical work plus every retained
   * cleanup/recovery anchor. Only a nonnegative safe integer is accepted;
   * anything else (including absence) is stored and rendered as unknown, never
   * inferred as zero. This conservative channel gates stop/remove confirmation;
   * it is never used for the displayed activity number.
   */
  readonly backgroundTasks?: number | null;
  /** Observed ownership count of background shell jobs not yet confirmed settled. */
  readonly backgroundShells?: number | null;
  /**
   * Observed ACTIVITY-INTENT count of admitted/running background task work.
   * Same honesty rules as backgroundTasks: anything but a nonnegative safe
   * integer is unknown, never zero. This is the number the card displays and
   * the state behind the running/idle line; an absent value is unknown, never
   * a fallback to the ownership count.
   */
  readonly activeTasks?: number | null;
  /** Observed activity-intent count of starting/running background shells. */
  readonly activeShells?: number | null;
  /**
   * The row's own declared per-category applicability (native status slice). Absence
   * means no declaration, which is the unchanged legacy path: every unreported
   * category renders `unknown`, exactly as before this field existed, and only a
   * Pi row's observer could ever be silent in this way today. A POSITIVE
   * `unsupported` category renders not-applicable instead, and is never read as 0,
   * `false`, or idle anywhere — least of all by the stop/idle gate, which keeps
   * reading the conservative ownership pair above.
   */
  readonly statusSupport?: NativeStatusSupportMap;
  /**
   * #822: present only while the row's managed-subtask callback channel is
   * degraded or paused. The card shows it as one extra line under the background counts.
   */
  readonly callbackDelivery?: NativeCallbackDeliveryState;
}

/**
 * One remote roster row exactly as the coordinator projected it. This is the
 * SAME display DTO the Network pane renders, never a private owner view.
 */
export type SidebarRemoteRosterRow = NonNullable<PeerUiHost["roster"]["rows"]>[number];

/**
 * Structured identity and display facts of one remote card projected into the
 * LEFT roster. It is derived from the attached `PeerUiSnapshot` during entry
 * rebuild and is not another manager, authority, or cache: `hostId` and the
 * row are DTO values, `hostLabel` is the owner's sanitized friendly label, and
 * `hostRunId` is the exact opaque owner run the coordinator reported for this
 * host's projection — or `null` when an older DTO/fake carries none. Nothing
 * here is normalized, defaulted, or guessed.
 */
export interface SidebarRemoteEntry {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly hostRunId: string | null;
  readonly rosterState: "current" | "stale";
  readonly row: SidebarRemoteRosterRow;
  /**
   * Display label of the machine this logical host is reached through (#788),
   * copied from `PeerUiHost.relayLabel`. Absent means a direct host. Display
   * only: never identity, a route choice, or authority.
   */
  readonly relayLabel?: string;
  /**
   * Copied from `PeerUiHost.roster.backendReported`, only when `false`: a row
   * without a `backend` then has an unknown harness instead of being Pi. Display
   * only: never identity or authority.
   */
  readonly backendReported?: boolean;
}

/**
 * Structured identity of the conversation Main is ACTUALLY displaying. It is
 * deliberately independent of the left-roster highlight: Main marks the real
 * content owner here, and a remote owner can never be mistaken for a local
 * item id (or vice versa). `hostRunId` is the exact observed owner run or
 * `null` when no run was observed.
 */
export type SidebarMainOwnerKey =
  | { readonly kind: "local"; readonly id: string }
  | {
      readonly kind: "remote";
      readonly hostId: string;
      readonly hostRunId: string | null;
      readonly rowId: string;
    };

/**
 * One written left-roster highlight of a remote card, captured at render time.
 *
 * This is deliberately NOT the sidebar's activation identity, authorization
 * key, or content key: those embed the native conversation tuple, lifecycle,
 * labels, and stream identity, and a Close needs none of them. It carries only
 * the minimal owner target ({hostId, hostRunId, rowId}), the drawn row/geometry
 * of the complete highlighted card, its display labels, and the condensed local
 * preflight facts of that same drawn row.
 */
export interface SidebarRemoteCloseRow {
  /** Local saved-destination handle of the owner host. */
  readonly hostId: string;
  /** Exact observed owner run, or null when the projection carries none. */
  readonly hostRunId: string | null;
  /** Exact owner row id within that run. */
  readonly rowId: string;
  /** Pane row and complete card height this render actually drew. */
  readonly row: number;
  readonly height: number;
  /** Pane geometry the card was drawn in. */
  readonly cols: number;
  readonly rows: number;
  /** Focus domain of that render; only a roster-owned highlight can act. */
  readonly focus: SidebarFocus;
  /** Drawn lifecycle/process observation of this same row. */
  readonly lifecycle: SidebarItem["lifecycle"];
  readonly hasLiveProcess: boolean;
  /** Existing complete-idle preflight over this same drawn row's facts. */
  readonly idle: boolean;
  /** Bounded display title of the drawn card (UI only, never identity). */
  readonly title: string;
  /** Bounded display friendly label of the owner host (UI only). */
  readonly hostLabel: string;
}

/**
 * One completely drawn remote highlight eligible for a name edit, captured at
 * render time: the minimal owner target, the row's OBSERVED native conversation
 * tuple, and the drawn row/geometry. Nothing here is authority — the owner
 * revalidates its own row and tuple — and no local id is ever present.
 */
export interface SidebarRemoteEditRow {
  readonly hostId: string;
  /** Exact observed owner run; empty/absent runs never produce this record. */
  readonly hostRunId: string;
  readonly rowId: string;
  /** Observed native conversation tuple of that same drawn row. */
  readonly nativeSessionId: string;
  readonly nativeSessionEpoch: number;
  /** Pane row and complete card height this render actually drew. */
  readonly row: number;
  readonly height: number;
  /** Pane geometry the card was drawn in. */
  readonly cols: number;
  readonly rows: number;
  /** Focus domain of that render; only a roster-owned highlight can act. */
  readonly focus: SidebarFocus;
  /** Drawn title of this same row (UI text only, never identity). */
  readonly title: string;
  /** Bounded owner host label (UI text only). */
  readonly hostLabel: string;
}

/**
 * One completely drawn remote native Edit highlight: the owner target, observed
 * backend, Codex selection if applicable, and drawn geometry. It carries no Pi
 * conversation tuple and grants no owner authority.
 */
export interface SidebarRemoteNativeEditRow {
  readonly hostId: string;
  /** Exact observed owner run; empty/absent runs never produce this record. */
  readonly hostRunId: string;
  readonly rowId: string;
  /** Native backend this side OBSERVED on that same drawn row. */
  readonly backend: NativeCliBackend;
  /** Exact opaque selection of that drawn Codex row; absent for Claude. */
  readonly nativeNameSelection?: string;
  /** Pane row and complete card height this render actually drew. */
  readonly row: number;
  readonly height: number;
  /** Pane geometry the card was drawn in. */
  readonly cols: number;
  readonly rows: number;
  /** Focus domain of that render; only a roster-owned highlight can act. */
  readonly focus: SidebarFocus;
  /** Drawn title of this same row (UI text only, never identity). */
  readonly title: string;
  /** Bounded owner host label (UI text only). */
  readonly hostLabel: string;
}

export type SidebarFocus = "main" | "sidebar" | "form" | "confirm";

/** One wheel notch: -1 reveals earlier entries, +1 reveals later ones. */
export type SidebarScrollDirection = -1 | 1;

/** Everything one roster row, key, or card gesture may ask Main to do. */
export type SidebarRosterAction =
  | { readonly type: "select"; readonly id: string }
  /**
   * Ordinary Enter/normal left press on one projected remote roster card.
   * `hostRunId` is the exact opaque owner run observed when that card was
   * projected, or `null` when the DTO carried none. It is a display-selection
   * intent for Main only: never a local select, resume, create, stop, remove,
   * rename, quit, consent, connect, or trust change.
   */
  | {
      readonly type: "select-remote";
      readonly hostId: string;
      readonly hostRunId: string | null;
      readonly rowId: string;
    }
  /**
   * One COMMITTED left-roster session reorder: the exact runtime identity of the
   * moved card, the exact runtime identity of the destination card, and which
   * side of that destination the moved card lands on. It is the only order
   * action this module can emit, it is emitted exactly once per deliberate
   * commit, and it names no select, activation, stop, removal, creation, quit,
   * or lifecycle intent — the displayed Main owner, work/live status, and every
   * session's ownership are untouched by a reorder.
   *
   * Identities are runtime keys (local item id, or owner host + exact owner run +
   * owner row), never roster slots: the sidebar keeps no order store of its own,
   * never re-derives a target from a row index, and Main owns revalidation,
   * mapping to its canonical roster, and persistence.
   */
  | {
      readonly type: "reorder-session";
      readonly source: SidebarMainOwnerKey;
      readonly target: SidebarMainOwnerKey;
      readonly placement: "before" | "after";
    }
  | { readonly type: "remove"; readonly id: string }
  /**
   * Ordinary `d`/Delete on the remote card the left roster actually drew as its
   * complete highlight. It names the owner's frozen run and row and nothing
   * else: it is not a local stop/removal, not a confirmation, and not authority.
   * Main independently proves that this exact row is the written highlight
   * before it asks the owner anything.
   */
  | {
      readonly type: "remote-close-request";
      readonly hostId: string;
      readonly hostRunId: string | null;
      readonly rowId: string;
    }
  /**
   * Ordinary `E` on one remote card the last roster render drew whole, only
   * while its owner currently reports rename support, the roster observation is
   * current, and the row's native conversation tuple was observed. It names the
   * exact owner target plus that native tuple and nothing else: it is never a
   * local `edit`, never carries a local item id, and grants no authority. Main
   * independently proves the written highlight before it opens the editor.
   */
  | {
      readonly type: "edit-remote";
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly nativeSessionId: string;
      readonly nativeSessionEpoch: number;
    }
  | { readonly type: "resume-row"; readonly requestId: number; readonly id: string }
  | { readonly type: "resume-row-cancel"; readonly requestId: number }
  /**
   * #912, #922: one deliberate Resume or Retry of the EXACT saved conversation
   * Main itself flagged with `retryNativeRestore` after its row settled
   * unavailable or stopped. It names only that row's id and this request id: it is never a
   * `select`, never a Pi exited-row `resume-row`, never a create, stop, remove,
   * or quit, and it asks for no focus or activation change. Main owns admission,
   * the fresh exact-conversation proof, and whatever happens to the placeholder —
   * the sidebar removes no row, changes no selection, and keeps the row
   * highlighted while the request is outstanding.
   */
  | { readonly type: "retry-native-row"; readonly requestId: number; readonly id: string }
  /**
   * Retire one outstanding `retry-native-row` intent (navigation, hide, another
   * activation, a vanished row, or shutdown). It is the retry family's OWN cancel
   * so Main aborts exactly that request and can never mistake it for an exited-row
   * `resume-row-cancel`: it cancels no launch, stops nothing, and removes no row.
   */
  | { readonly type: "retry-native-row-cancel"; readonly requestId: number }
  /**
   * #922: one deliberate Resume or Retry of a paired host's row that its owner
   * says it can reopen. The owner performs it in that row's own slot; this side
   * types nothing into any provider pane and changes no selection until it settles.
   */
  | {
      readonly type: "recover-remote";
      readonly requestId: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
    }
  /**
   * Stop an owned live session and remove its row. confirmed:false is a
   * known-idle request the parent revalidates with fresh idle state;
   * confirmed:true followed a deliberate confirmation of the frozen target.
   */
  | { readonly type: "stop-remove"; readonly id: string; readonly confirmed: boolean }
  /** Detach only this sidebar's own content/input view (#474); never a stop, removal, or Quit. */
  | { readonly type: "detach-view" }
  | { readonly type: "edit"; readonly id: string; readonly nativeSession: SessionHostNativeSession }
  | { readonly type: "edit-owned-codex"; readonly id: string }
  /**
   * One deliberate `E` on a remote card whose owner row is a NATIVE CLI row. It
   * names the drawn exact owner target and that row's OBSERVED backend, and
   * deliberately NO native conversation tuple: a native row has none, so this
   * intent can never be answered by a Pi conversation rename. Main independently
   * proves the written highlight, and the owner revalidates its own row.
   */
  | {
      readonly type: "edit-remote-native";
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly backend: NativeCliBackend;
      /** Present only for a proved, rename-capable Codex selection. */
      readonly nativeNameSelection?: string;
    }
  /**
   * Clear the host-owned terminal diagnostics warning the user actually saw
   * (#428): warning events up to `throughCount`, and a persistence failure only
   * when it was displayed. Never deletes, rotates, or resets the log.
   */
  | { readonly type: "terminal-diagnostics-clear"; readonly throughCount: number; readonly failureShown: boolean };
