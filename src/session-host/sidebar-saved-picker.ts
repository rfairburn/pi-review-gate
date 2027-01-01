/**
 * The deliberate Saved-conversation picker (issue 323) for this host and for one
 * selected owner host: its query, selection, drawn rows, Host line, notices, and
 * the written delete confirmation.
 *
 * What may happen to a row is decided by the owner of that row's state:
 * {@link LocalSavedList} for this host, {@link RemoteSavedResult} and
 * {@link RemoteSavedAuthority} for a remote owner. Local and remote rows take
 * separate routes throughout, so neither can ever reach the other's actions.
 *
 * The sidebar stays the host. It owns pane focus and routing, paste framing, the
 * held-key fences, request ids, and the roster. The picker reaches all of that
 * through {@link SavedPickerHost}, imports nothing from the sidebar, and performs
 * no I/O. State is always recorded before an action is emitted, because the host
 * may answer synchronously.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, visibleWidth } from "pi-session-host-tui";

import type { NativeTextFieldRegion } from "../text-field-mouse";
import { LocalSavedList, type LocalSavedDeleteTarget, type LocalSavedDeletion } from "./sidebar-local-saved";
import { matchesShiftTab, validHitGeometry, wrapExactField, wrapHintLines, wrapRow } from "./sidebar-pane-support";
import { PEER_LABEL_MAX_CODEPOINTS } from "./sidebar-peer-form-rules";
import {
  openQueryInput,
  placeQueryInputCaret,
  queryInputKeyHint,
  queryInputMatcher,
  queryInputMatches,
  renderQueryInputLine,
} from "./sidebar-query-input";
import {
  RemoteSavedAuthority,
  remoteSavedIntentFields,
  type RemoteSavedEntryIntent,
  type RemoteSavedFacts,
  type RemoteSavedFrame,
  type RemoteSavedOperation,
} from "./sidebar-remote-saved-authority";
import { REMOTE_SAVED_PAGE_ROWS, RemoteSavedResult, type RemoteSavedListView } from "./sidebar-remote-saved-result";
import {
  isUsableSavedHost,
  SAVED_LOCAL_HOST_LABEL,
  SavedHostChoice,
  unusableSavedHostText,
  type SavedDestinations,
  type SavedHostOption,
} from "./sidebar-saved-host";
import {
  REMOTE_SAVED_DELETE_OFF_NOTICE,
  REMOTE_SAVED_HOST_CHANGED_NOTICE,
  REMOTE_SAVED_OTHER_RUN_NOTICE,
  REMOTE_SAVED_UNWRITTEN_NOTICE,
  type SidebarRemoteSavedContext,
  type SidebarRemoteSavedWindowFacts,
  type SidebarSavedAction,
  type SidebarSavedPickerAction,
  type SidebarSavedPickerHost,
  type SidebarSavedPickerPresentation,
  type SidebarSavedQueryInput,
  type SidebarSavedRow,
} from "./sidebar-saved-types";
import {
  appendSavedPaneTail,
  SAVED_CAPTION_MAX_CODEPOINTS,
  SAVED_WORKSPACE_MAX_CODEPOINTS,
  savedHostRow,
  savedListLine,
  savedNoticeLines,
  savedPaneLayout,
  savedQueryRow,
  savedVisibleTop,
  type SavedViewPaint,
} from "./sidebar-saved-view";
import { sanitizeBounded } from "./sidebar-text";
import type { SidebarThemeRole } from "./sidebar-theme";

const SAVED_NOTICE_MAX_CODEPOINTS = 300;
const ALREADY_STARTING_NOTICE = "A saved conversation is already starting";

type SavedDeleteKey = "app.session.delete" | "app.session.deleteNoninvasive";
type SavedPane = { lines: string[]; cursor?: { column: number; row: number } };

interface DisplayedSavedRow {
  readonly paneRow: number;
  readonly index: number;
  readonly entry: SidebarSavedRow;
  /**
   * Present ONLY for a row of the selected REMOTE owner: the opaque owner handles
   * that are its sole operation identity. A local row never carries it, and a
   * remote row is never matched to anything by its display id, file, or caption.
   */
  readonly remote?: {
    readonly hostId: string;
    readonly hostRunId: string;
    readonly catalogId: string;
    readonly resultId: string;
    readonly entryId: string;
  };
}

/** The rows one complete render drew whole; an undrawn or hidden row can never act. */
export interface DisplayedSavedRows {
  readonly cols: number;
  readonly rows: number;
  readonly entries: readonly DisplayedSavedRow[];
  /** Remote picker frame token of the render that drew these rows (remote only). */
  readonly renderToken?: number;
}

/**
 * The native query Input exactly as one complete render wrote it (#714): the
 * picker and Input instance it belonged to, the pane geometry, the written row,
 * and the Input's own rendered row.
 */
export interface DisplayedSavedQuery {
  readonly pickerId: number;
  readonly input: SidebarSavedQueryInput;
  readonly cols: number;
  readonly rows: number;
  readonly region: NativeTextFieldRegion;
  readonly source: string;
}

/** The Host line exactly as drawn. `optionKey` binds the option list the operator saw. */
export interface DisplayedSavedHost {
  readonly cols: number;
  readonly rows: number;
  readonly row: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly optionKey: string;
  readonly pickerId: number;
}

/** Every pointer target the last render drew. A captured map only acts while it still holds. */
export interface SavedPointerMap {
  readonly rows: DisplayedSavedRows | undefined;
  readonly query: DisplayedSavedQuery | undefined;
  readonly host: DisplayedSavedHost | undefined;
}

/** Where the sidebar's keyboard goes next. The picker has settled its own state first. */
export type SavedPickerTransition =
  /** The picker takes the form pane from whatever held it. */
  | { readonly to: "picker" }
  /** The delete confirmation takes confirm focus over the still-open picker. */
  | { readonly to: "delete" }
  /** The confirmation closes back to its picker. */
  | { readonly to: "list" }
  /** The picker closes to the roster. */
  | { readonly to: "roster" }
  /** The picker closes and Main shows the opened conversation. */
  | { readonly to: "opened-local"; readonly id: string }
  | { readonly to: "opened-remote"; readonly hostId: string; readonly hostRunId: string; readonly rowId: string };

/** What the picker borrows from the sidebar that hosts it. Values are read live, never copied. */
export interface SavedPickerHost {
  /** Which of the picker's two surfaces is visible and holds the keyboard. */
  surface(): "picker" | "delete" | "other";
  /** The form pane still belongs to the picker, whatever currently has focus. */
  ownsPane(): boolean;
  /** The picker or its confirmation is open at all. */
  isOpen(): boolean;
  destinations(): SavedDestinations;
  nextRequestId(): number;
  /** A bracketed paste is open, or its opener may be half-read. */
  pasteInProgress(): boolean;
  /** True when the chunk belongs to a bracketed paste and is opaque to every key. */
  routeBracketedPaste(data: string): boolean;
  /** The Escape just read was a key, not the start of a paste opener. */
  dropPasteCarry(): void;
  /** Held-key fences and reserved chords that outrank the picker's keys. True when one consumed the input. */
  consumeReservedInput(data: string, beforeToggle: () => void): boolean;
  /** Fence a key that just acted until its release or a fresh press. */
  claimHeldAction(matches: (data: string) => boolean): void;
  /** Fence the key that opens a conversation across its focus change to Main. */
  claimSubmit(matches: (data: string) => boolean): void;
  claimEscape(): void;
  transition(next: SavedPickerTransition): void;
  emit(action: SidebarSavedAction): void;
  invalidate(): void;
  /** The configured toggle chord as hint text. */
  toggleLabel(): string;
  paint(role: SidebarThemeRole): string;
  /** A painted confirmation frame; the picker checks beforehand that every line fits. */
  confirmFrame(header: string, body: readonly string[], hints: readonly string[], cols: number, rows: number): string[];
  renderTooSmall(cols: number, rows: number): { lines: string[] };
}

export class SavedPicker {
  private readonly local = new LocalSavedList();
  private readonly choice = new SavedHostChoice();
  private readonly authority = new RemoteSavedAuthority();
  /** Present exactly while the Host choice is remote. */
  private remote: RemoteSavedResult | undefined;
  /** Identity of the open picker. An actual Host change mints a new one. */
  private pickerId: number | undefined;
  private query: SidebarSavedQueryInput | undefined;
  private revision = 0;
  private queryNotice: string | undefined;
  /** True only while the Host line owns the picker's keyboard focus. */
  private hostFocused = false;
  /** Absolute index into the local rows or the remote owner's FULL result. */
  private selectedIndex = 0;
  private listTop = 0;
  /** Last drawn list height; sizes remote windows within their own bounds. */
  private listRows = REMOTE_SAVED_PAGE_ROWS;
  private error: string | undefined;
  /** Bounded notice for a failed or invalidated remote read (cleared on success). */
  private remoteNotice: string | undefined;
  private rowsDisplay: DisplayedSavedRows | undefined;
  private queryDisplay: DisplayedSavedQuery | undefined;
  private hostDisplay: DisplayedSavedHost | undefined;
  /** The last complete confirmation render; it confirms nothing until written. */
  private dialogToken: number | undefined;
  private dialogWritten = false;
  private nextDialogToken = 1;

  constructor(
    private readonly host: SavedPickerHost,
    private readonly createQuery: (() => SidebarSavedQueryInput) | undefined,
  ) {}

  // --- Lifecycle. ---

  /**
   * Opens on LOCAL with a blank query and requests a fresh listing. Nothing of an
   * earlier choice, its results, or its pending UI ownership survives. Highlighting
   * never touches any session; only an explicit confirm on a drawn row opens one.
   */
  open(): void {
    this.disposeQuery();
    this.host.transition({ to: "picker" });
    this.local.releaseOpen();
    this.resetLists();
    const requestId = this.host.nextRequestId();
    this.pickerId = requestId;
    this.revision = 0;
    this.openQuery();
    this.local.beginListing(requestId);
    this.host.emit({ type: "saved-list", requestId });
  }

  /**
   * Dismisses the picker to the roster. Cancelling an outstanding listing only
   * aborts that read; a pending open keeps running in the backend, and its late
   * result is fenced by its request id.
   */
  dismiss(): void {
    this.announceDismissal();
    this.local.releaseOpen();
    this.dispose();
    this.host.transition({ to: "roster" });
  }

  /** Release the native query and every row; focus and routing stay with the host. */
  dispose(): void {
    this.disposeQuery();
    this.pickerId = undefined;
    this.revision = 0;
    this.queryNotice = undefined;
    this.resetLists();
  }

  /** Another pane took over: its late open may no longer select anything. */
  releaseOpen(): void {
    this.local.releaseOpen();
  }

  /** Tell Main which picker retires. A remote one never reaches Main's local catalog route. */
  private announceDismissal(): void {
    const chosen = this.choice.chosen;
    if (this.pickerId !== undefined) {
      this.host.emit(chosen.kind === "remote"
        ? { type: "saved-remote-dismiss", pickerId: this.pickerId, hostId: chosen.hostId }
        : { type: "saved-dismiss", pickerId: this.pickerId });
    }
    const requestId = this.local.listingRequest;
    if (requestId !== undefined) {
      this.host.emit({ type: "saved-cancel", requestId });
      this.local.endListing();
    }
  }

  /** Back to an empty LOCAL list with no pending operation, notice, or drawn row. */
  private resetLists(): void {
    this.local.clear();
    this.choice.reset();
    this.hostFocused = false;
    this.remote = undefined;
    this.remoteNotice = undefined;
    this.authority.reset();
    this.error = undefined;
    this.selectedIndex = 0;
    this.listTop = 0;
    this.rowsDisplay = undefined;
    this.queryDisplay = undefined;
    this.invalidateDeleteDisplay();
  }

  private openQuery(): void {
    this.disposeQuery();
    const { input, notice } = openQueryInput(this.createQuery);
    this.query = input;
    this.queryNotice = notice;
  }

  private disposeQuery(): void {
    const input = this.query;
    this.query = undefined;
    this.queryDisplay = undefined;
    try { input?.dispose(); } catch { /* private query text is discarded even if UI cleanup fails */ }
  }

  // --- What Main may read. Facts only, never authority. ---

  get openPickerId(): number | undefined {
    return this.host.isOpen() ? this.pickerId : undefined;
  }

  get queryText(): string {
    return this.query?.getValue() ?? "";
  }

  get queryRevision(): number {
    return this.revision;
  }

  /** The open confirmation shows a remote owner's row. */
  get remoteDeleteOpen(): boolean {
    return this.authority.deleteTarget !== undefined;
  }

  /** The current Host choice, as the fresh option list describes it. */
  get chosenHost(): SidebarSavedPickerHost {
    const chosen = this.choice.chosen;
    if (chosen.kind === "local") return Object.freeze({ kind: "local" as const });
    const option = this.hostOption();
    return Object.freeze({
      kind: "remote" as const,
      hostId: chosen.hostId,
      label: option?.label ?? chosen.label,
      hostRunId: option?.hostRunId ?? null,
      connected: option?.connected === true,
      supported: option?.supported === true,
      deleteExposed: option?.deleteExposed ?? null,
    });
  }

  remoteContext(): SidebarRemoteSavedContext | undefined {
    const remote = this.openRemoteResult();
    const chosen = this.choice.chosen;
    if (remote === undefined || this.pickerId === undefined || chosen.kind !== "remote") return undefined;
    return Object.freeze({
      pickerId: this.pickerId,
      revision: this.revision,
      query: this.queryText,
      hostId: chosen.hostId,
      hostRunId: this.hostOption()?.hostRunId ?? null,
      catalogId: remote.catalog?.catalogId,
      resultId: remote.result?.resultId,
      total: remote.result?.total,
      issueCount: remote.result?.issueCount ?? 0,
      selectedIndex: this.selectedIndex,
      windows: remote.retained,
      pendingReads: remote.awaited,
    });
  }

  private hostOption(): SavedHostOption | undefined {
    return this.choice.current(this.host.destinations());
  }

  /** The remote result while its picker (or the picker's confirmation) owns the pane. */
  private openRemoteResult(): RemoteSavedResult | undefined {
    return this.pickerId !== undefined && this.host.isOpen() ? this.remote : undefined;
  }

  /** The remote picker as it is now, for every question about a frame or an operation. */
  private remoteFacts(): RemoteSavedFacts | undefined {
    const chosen = this.choice.chosen;
    if (chosen.kind !== "remote" || this.remote === undefined || this.pickerId === undefined) return undefined;
    const option = this.hostOption();
    return {
      pickerId: this.pickerId,
      revision: this.revision,
      selectedIndex: this.selectedIndex,
      hostId: chosen.hostId,
      hostLabel: option?.label ?? "",
      hostRunId: isUsableSavedHost(option) ? option.hostRunId : undefined,
      deleteExposed: option?.deleteExposed === true,
      result: this.remote,
    };
  }

  /** The same facts, only while the picker itself is the focused surface a frame describes. */
  private frameFacts(): RemoteSavedFacts | undefined {
    return this.host.surface() === "picker" ? this.remoteFacts() : undefined;
  }

  // --- Keys. ---

  handleInput(data: string): void {
    // The Host line (shown only when a remote choice exists) is reached with
    // standard Shift+Tab, recognized before the bracketed-paste carry exactly as
    // the New form's Host line is. Nothing is bypassed during a real paste.
    if (!this.host.pasteInProgress() && this.hostLineShown() && matchesShiftTab(data)
      && this.handleHostKey(data)) return;
    // Bracketed paste is opaque and never activates a row; a streamed body chunk
    // that merely equals a key must not dismiss or delete. The native Input still
    // owns insertion, except while the Host line owns focus: a paste never edits
    // a hidden query.
    if (this.host.routeBracketedPaste(data)) {
      if (!this.hostFocused) this.feedQuery(data);
      return;
    }
    if (this.host.consumeReservedInput(data, () => this.dismiss())) return;
    // While the Host line owns focus only its own selection gestures act.
    if (this.hostFocused && this.handleHostKey(data)) return;
    if (isKeyRelease(data)) return;
    const step = this.matches(data, "tui.select.up") ? -1 : this.matches(data, "tui.select.down") ? 1 : undefined;
    if (step !== undefined) {
      this.moveSelection(step);
      this.host.invalidate();
      return;
    }
    // Suppress repeats of host actions while preserving native Input editing repeats.
    if (isKeyRepeat(data)) {
      const actionRepeat = this.matches(data, "app.session.delete")
        || this.matches(data, "tui.select.confirm")
        || this.matches(data, "tui.select.cancel")
        || (this.queryText.length === 0 && this.matches(data, "app.session.deleteNoninvasive"));
      if (!actionRepeat) this.feedQuery(data);
      return;
    }
    if (this.matches(data, "app.session.delete")) {
      this.beginDeleteCheck("app.session.delete");
      return;
    }
    if (this.matches(data, "app.session.deleteNoninvasive")) {
      if (this.queryText.length !== 0) this.feedQuery(data);
      else this.beginDeleteCheck("app.session.deleteNoninvasive");
      return;
    }
    if (this.matches(data, "tui.select.confirm")) {
      if (this.remote !== undefined) this.activateRemoteRow(this.selectedIndex);
      else this.activateLocalRow();
      return;
    }
    if (this.matches(data, "tui.select.cancel")) {
      this.claimCancel(data);
      this.dismiss();
      return;
    }
    this.feedQuery(data);
  }

  /** One fresh key of the open confirmation; the host already consumed held and reserved keys. */
  handleDeleteInput(data: string): void {
    if (isKeyRepeat(data) || isKeyRelease(data)) return;
    if (this.matches(data, "tui.select.cancel")) {
      this.claimCancel(data);
      this.cancelDelete();
      return;
    }
    if (!this.dialogWritten || !this.matches(data, "tui.select.confirm")) return;
    // Closed discriminator: exactly one target exists while the dialog is open.
    const remoteTarget = this.authority.deleteTarget;
    if (remoteTarget !== undefined) this.confirmRemoteDelete(remoteTarget);
    else if (this.local.deleteTarget !== undefined) this.confirmLocalDelete(this.local.deleteTarget);
  }

  private matches(data: string, action: SidebarSavedPickerAction): boolean {
    return queryInputMatches(this.query, data, action);
  }

  /** Keep the key that triggered this action from acting again while it is held. */
  private claim(action: SidebarSavedPickerAction): void {
    this.host.claimHeldAction(queryInputMatcher(this.query, action));
  }

  private claimCancel(data: string): void {
    this.claim("tui.select.cancel");
    if (matchesKey(data, "escape")) this.host.claimEscape();
  }

  /** The confirm key's repeat and release must not reach the conversation it opens. */
  private claimOpen(): void {
    const confirm = queryInputMatcher(this.query, "tui.select.confirm");
    this.host.claimSubmit(confirm);
    this.host.claimHeldAction(confirm);
  }

  private feedQuery(data: string): void {
    const input = this.query;
    if (input === undefined) return;
    const before = input.getValue();
    try { input.handleInput(data); } catch { return; }
    const after = input.getValue();
    if (after !== before) {
      this.rowsDisplay = undefined;
      this.revision += 1;
      if (this.remote !== undefined) {
        // The OWNER matches the exact query text; this side never searches,
        // indexes, or filters anything itself.
        this.restartRemote(false);
      } else if (this.pickerId !== undefined) {
        this.host.emit({ type: "saved-search", pickerId: this.pickerId, revision: this.revision, query: after });
      }
    }
    this.host.invalidate();
  }

  private moveSelection(delta: 1 | -1): void {
    if (this.remote !== undefined) {
      // Absolute wrap over the FULL owner total; an uncached target is reached
      // through one bounded window read.
      const total = this.remote.result?.total ?? 0;
      if (total === 0) return;
      const next = (Math.min(this.selectedIndex, total - 1) + delta + total) % total;
      if (next !== this.selectedIndex) {
        this.selectedIndex = next;
        this.retireView();
      }
      this.coverRemote();
      return;
    }
    const count = this.local.rows.length;
    if (count > 0) this.selectedIndex = (this.selectedIndex + delta + count) % count;
  }

  // --- The Host line: Local by default, one host-owned selection. ---

  private hostLineShown(): boolean {
    return this.host.ownsPane() && this.choice.offered(this.host.destinations());
  }

  /**
   * One key while the Host line is reachable. Shift+Tab focuses it; while it owns
   * focus, Up/Left and Down/Right cycle the choice, Tab, Shift+Tab, or one fresh
   * Escape return to the query, and every other key is consumed so it can never
   * edit the query underneath. Mirrors the New form.
   */
  private handleHostKey(data: string): boolean {
    if (!this.hostLineShown()) {
      this.hostFocused = false;
      return false;
    }
    const fresh = !isKeyRelease(data) && !isKeyRepeat(data);
    if (!this.hostFocused && !matchesShiftTab(data)) return false;
    if (matchesKey(data, "tab") || matchesShiftTab(data)) {
      if (fresh) {
        this.hostFocused = !this.hostFocused;
        this.host.invalidate();
      }
      return true;
    }
    if (!fresh) return true;
    if (matchesKey(data, "escape")) {
      // Leaving the control is the picker's own back gesture: no dismissal, and
      // the still-held Escape keeps its fence.
      this.host.claimEscape();
      this.host.dropPasteCarry();
      this.hostFocused = false;
      this.host.invalidate();
      return true;
    }
    if (matchesKey(data, "up") || matchesKey(data, "left")) this.cycleHost(-1);
    else if (matchesKey(data, "down") || matchesKey(data, "right")) this.cycleHost(1);
    return true;
  }

  /** Cycle the one Host selection; never a connect, retry, or retarget. */
  private cycleHost(direction: 1 | -1): void {
    if (!this.host.ownsPane()) return;
    const next = this.choice.neighbour(this.host.destinations(), direction);
    if (next !== undefined) this.selectHost(next);
  }

  /**
   * One ACTUAL Host change. Selecting the same choice is a no-op. A different one
   * retires the previous picker identity through its own route, clears the query
   * and every result, mints a new identity, and lists the new choice once when it
   * can be asked at all. Work the old choice already accepted is never cancelled.
   */
  private selectHost(option: SavedHostOption): void {
    if (this.host.surface() !== "picker" || this.pickerId === undefined || this.choice.isChosen(option)) return;
    this.announceDismissal();
    const { hostFocused } = this;
    this.local.releaseOpen();
    this.resetLists();
    this.hostFocused = hostFocused;
    this.openQuery();
    const pickerId = this.host.nextRequestId();
    this.pickerId = pickerId;
    this.revision = 0;
    if (option.kind === "local") {
      this.local.beginListing(pickerId);
      this.host.emit({ type: "saved-list", requestId: pickerId });
    } else {
      this.choice.choose(option);
      this.remote = new RemoteSavedResult();
      this.restartRemote(true);
    }
    this.host.invalidate();
  }

  /**
   * The attached destinations changed. An open remote picker follows its Host's
   * connection, run, and live policy without relisting, retrying, or retargeting.
   */
  destinationsChanged(): void {
    this.choice.supersedePolicy(this.host.destinations());
    this.reconcileHost();
  }

  /**
   * Newest live OWNER delete exposure for the chosen destination and exact run. It
   * describes and never permits: Off or unknown hides the delete hints and refuses
   * new sends without retiring a preparation or confirmation, and an emitted
   * delete keeps its completion.
   */
  reportDeleteExposure(hostId: string, hostRunId: string, deleteExposed: boolean | null): boolean {
    if (!this.choice.reportPolicy(hostId, hostRunId, deleteExposed)) return false;
    this.reconcileHost();
    this.host.invalidate();
    return true;
  }

  /**
   * A disconnected, unsupported, or re-run destination retires every fact bound to
   * the old run and says so; a run that later returns revives none of it.
   */
  private reconcileHost(): void {
    if (this.pickerId === undefined || !this.host.isOpen()) return;
    if (this.hostFocused && !this.hostLineShown()) this.hostFocused = false;
    const { remote } = this;
    if (remote === undefined || remote.boundRun === undefined) return;
    const option = this.hostOption();
    if (isUsableSavedHost(option) && option.hostRunId === remote.boundRun) return;
    this.retireView();
    remote.unbind();
    this.rowsDisplay = undefined;
    if (this.authority.deleteTarget !== undefined && !this.authority.deleting) this.cancelDelete();
    this.remoteNotice = REMOTE_SAVED_HOST_CHANGED_NOTICE;
  }

  // --- Local listing, search, and open. ---

  /** Accept one listing only while that request still owns the open local picker. */
  completeListing(
    requestId: number,
    rows: readonly SidebarSavedRow[],
    issueCount: number,
    pickerId: number,
  ): boolean {
    if (!this.local.awaitsListing(requestId) || this.remote !== undefined
      || this.pickerId !== pickerId || !this.host.isOpen()) return false;
    this.local.acceptListing(rows, issueCount);
    this.rowsDisplay = undefined; // catalog replacement invalidates the display record
    this.error = this.error ?? this.queryNotice;
    this.clampLocalSelection();
    return true;
  }

  failListing(requestId: number, message: string): void {
    if (!this.local.awaitsListing(requestId)) return; // stale: ignore
    this.local.endListing();
    this.error = savedNotice(message);
    this.rowsDisplay = undefined;
  }

  /** Replace picker rows only for the exact current private-catalog query revision. */
  completeSearch(pickerId: number, revision: number, rows: readonly SidebarSavedRow[]): boolean {
    if (this.pickerId !== pickerId || this.revision !== revision || !this.host.ownsPane()
      || this.local.loading || this.remote !== undefined) return false;
    this.local.acceptSearch(rows);
    this.rowsDisplay = undefined;
    this.clampLocalSelection();
    this.host.invalidate();
    return true;
  }

  private clampLocalSelection(): void {
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.local.rows.length - 1));
  }

  /** The selected local row, only when the last complete render drew it whole. */
  private drawnLocalRow(): SidebarSavedRow | undefined {
    const row = this.local.rows[this.selectedIndex];
    return row !== undefined && this.rowsDisplay?.entries.some((drawn) =>
      drawn.index === this.selectedIndex && drawn.entry === row) === true ? row : undefined;
  }

  /** Deliberately opens the highlighted conversation; a pending open is never emitted twice. */
  private activateLocalRow(): void {
    if (this.remote !== undefined || this.local.loading) return;
    const row = this.drawnLocalRow();
    if (row === undefined) return;
    if (this.local.opening) {
      this.error = ALREADY_STARTING_NOTICE;
      return;
    }
    const requestId = this.host.nextRequestId();
    this.local.beginOpen(requestId);
    this.error = undefined;
    this.claimOpen();
    this.host.emit({ type: "saved-open", requestId, file: row.file, sessionId: row.id });
  }

  /**
   * Completes a deliberate open. The restored conversation becomes Main's input
   * owner only while the request still owns the open pane; a late completion never
   * steals ownership or visibility.
   */
  completeOpen(requestId: number, id: string): void {
    if (!this.local.settleOpen(requestId) || this.host.surface() !== "picker") return;
    this.error = undefined;
    if (this.pickerId !== undefined) this.host.emit({ type: "saved-dismiss", pickerId: this.pickerId });
    this.dispose();
    this.host.transition({ to: "opened-local", id });
  }

  failOpen(requestId: number, message: string): void {
    if (this.local.settleOpen(requestId) && this.host.surface() === "picker") this.error = savedNotice(message);
  }

  // --- Deletion: one owner check, one written confirmation, one confirmed request. ---

  private beginDeleteCheck(key: SavedDeleteKey): void {
    if (this.remote !== undefined) this.beginRemoteDeleteCheck(key);
    else this.beginLocalDeleteCheck(key);
  }

  private beginLocalDeleteCheck(key: SavedDeleteKey): void {
    const row = this.drawnLocalRow();
    if (!this.local.canStartDelete || row === undefined || this.pickerId === undefined) return;
    const check = this.local.beginDeleteCheck(row, {
      pickerId: this.pickerId,
      requestId: this.host.nextRequestId(),
      revision: this.revision,
    });
    this.rowsDisplay = undefined;
    this.error = undefined;
    this.claim(key);
    this.host.emit({ type: "saved-delete-prepare", ...deletionFields(check) });
  }

  /** A deletion preflight came from the exact selected row of this picker and query. */
  isDeletePreparationCurrent(request: LocalSavedDeletion): boolean {
    return this.local.isChecking(request) && this.ownsSelectedRow(request);
  }

  private ownsSelectedRow(request: LocalSavedDeletion): boolean {
    const row = this.local.rows[this.selectedIndex];
    return this.host.surface() === "picker" && this.remote === undefined
      && this.pickerId === request.pickerId && this.revision === request.revision
      && row?.id === request.id && row.file === request.file;
  }

  /** Confirmation-phase authority checked again by Main immediately before mutation. */
  isDeleteConfirmationCurrent(request: LocalSavedDeletion): boolean {
    return this.host.surface() === "delete" && this.dialogWritten
      && this.pickerId === request.pickerId && this.revision === request.revision
      && this.local.isConfirmed(request);
  }

  /** Main has rechecked the exact row and live-child guard synchronously. */
  completeDeleteCheck(requestId: number, allowed: boolean, message?: string): boolean {
    const check = this.local.settleDeleteCheck(requestId);
    if (check === undefined || !this.ownsSelectedRow(check)) return false;
    if (!allowed) {
      this.refuseDelete(message);
      return true;
    }
    this.local.openDelete(check);
    this.openDeleteDialog();
    return true;
  }

  private refuseDelete(message: string | undefined): void {
    this.error = savedNotice(message ?? "Saved conversation is not safe to delete");
    this.host.invalidate();
  }

  private openDeleteDialog(): void {
    this.invalidateDeleteDisplay();
    this.rowsDisplay = undefined;
    this.host.transition({ to: "delete" });
    this.host.invalidate();
  }

  private confirmLocalDelete(target: LocalSavedDeleteTarget): void {
    if (this.pickerId !== target.pickerId) return;
    this.local.confirmDelete(target);
    this.claim("tui.select.confirm");
    this.host.emit({ type: "saved-delete", ...deletionFields(target) });
  }

  /** Complete or refuse the one confirmed deletion while preserving the picker draft. */
  completeDelete(requestId: number, message: string, refresh: boolean): boolean {
    const operation = this.local.confirmedDelete(requestId);
    if (operation === undefined || !this.isDeleteConfirmationCurrent(operation)) return false;
    this.closeDeleteDialog();
    this.error = savedNotice(message);
    if (refresh) {
      const refreshId = this.host.nextRequestId();
      this.local.beginListing(refreshId);
      this.rowsDisplay = undefined;
      this.host.emit({ type: "saved-refresh", requestId: refreshId, pickerId: operation.pickerId });
    }
    this.host.invalidate();
    return true;
  }

  /** Release the dialog's UI ownership only; an emitted remote delete is never cancelled on its owner. */
  cancelDelete(): void {
    this.closeDeleteDialog();
    this.host.invalidate();
  }

  private closeDeleteDialog(): void {
    this.local.closeDelete();
    this.authority.closeDelete();
    this.invalidateDeleteDisplay();
    this.host.transition({ to: "list" });
  }

  // --- The confirmation's written receipt, shared by both targets. ---

  /** Opaque token of the last complete confirmation render. */
  get deleteRenderToken(): number | undefined {
    return this.dialogToken;
  }

  invalidateDeleteDisplay(): void {
    this.dialogWritten = false;
    this.dialogToken = undefined;
  }

  isDeleteRenderCurrent(token: number): boolean {
    const target = this.local.deleteTarget ?? this.authority.deleteTarget;
    return token === this.dialogToken && this.host.surface() === "delete"
      && target !== undefined && this.pickerId === target.pickerId && this.revision === target.revision;
  }

  /** Grant input authority only after Main's writer settles this exact render. */
  settleDeleteRender(token: number): boolean {
    if (!this.isDeleteRenderCurrent(token)) return false;
    this.dialogWritten = true;
    return true;
  }

  // --- Remote reads: each returned read becomes exactly one request. ---

  private listView(): RemoteSavedListView {
    return { selectedIndex: this.selectedIndex, listTop: this.listTop, listRows: this.listRows };
  }

  /** The remote view changed for good: its drawn frame and frozen operations lose authority. */
  private retireView(): void {
    this.authority.retireView();
    this.queryDisplay = undefined;
  }

  /** Ask the owner for the current query, after retiring the previous result and its reads. */
  private restartRemote(relist: boolean): void {
    const { remote, pickerId } = this;
    if (remote === undefined || pickerId === undefined) return;
    this.retireView();
    remote.dropResult();
    this.rowsDisplay = undefined;
    const option = this.hostOption();
    if (!isUsableSavedHost(option)) return;
    const read = remote.restart({
      requestId: this.host.nextRequestId(),
      revision: this.revision,
      hostRunId: option.hostRunId,
      listRows: this.listRows,
      relist,
    });
    const target = {
      pickerId, requestId: read.requestId, revision: read.revision, hostId: option.hostId,
      hostRunId: read.hostRunId,
    };
    const page = { query: this.queryText, offset: read.offset, count: read.count };
    if (read.kind === "search") {
      this.host.emit({ type: "saved-remote-search", ...target, catalogId: read.catalogId, ...page });
    } else {
      this.host.emit({ type: "saved-remote-list", ...target, ...page });
    }
  }

  /** Make the selection and the drawn rows reachable through at most one new window. */
  private coverRemote(): void {
    const { remote, pickerId } = this;
    const option = this.hostOption();
    if (remote === undefined || pickerId === undefined || !isUsableSavedHost(option)) return;
    const read = remote.cover({
      view: this.listView(),
      revision: this.revision,
      hostRunId: option.hostRunId,
      nextRequestId: () => this.host.nextRequestId(),
    });
    if (read === undefined) return;
    this.host.emit({
      type: "saved-remote-window", pickerId, requestId: read.requestId, revision: read.revision,
      hostId: option.hostId, hostRunId: read.hostRunId, catalogId: read.catalogId, resultId: read.resultId,
      offset: read.offset, count: read.count,
    });
  }

  /** Accept one owner window for the exact awaited read it answers; a refused reply changes no row. */
  completeRemoteWindow(requestId: number, facts: SidebarRemoteSavedWindowFacts): boolean {
    const remote = this.openRemoteResult();
    if (remote === undefined) return false;
    const option = this.hostOption();
    const reply = remote.accept(requestId, facts, {
      revision: this.revision,
      hostRunId: isUsableSavedHost(option) ? option.hostRunId : undefined,
      view: this.listView(),
    });
    if (reply.kind !== "accepted") {
      if (reply.kind === "refused" && reply.reason !== "superseded") {
        this.remoteNotice = reply.reason === "malformed"
          ? "The remote Saved list reply was not usable; nothing was changed"
          : REMOTE_SAVED_OTHER_RUN_NOTICE;
        this.host.invalidate();
      }
      return false;
    }
    this.selectedIndex = reply.selectedIndex;
    // Merely re-received data is never a grant: a new result or a lost selection
    // retires the view for good, and a frame whose rows were evicted is dropped.
    if (reply.replaced || reply.selectionLost) this.retireView();
    else if (this.authority.dropEvictedFrame(remote)) this.queryDisplay = undefined;
    this.remoteNotice = undefined;
    this.rowsDisplay = undefined;
    // One bounded follow-up window is a new read, never a retry of this one.
    if (reply.rows > 0) this.coverRemote();
    this.host.invalidate();
    return true;
  }

  failRemoteRead(requestId: number, message: string): boolean {
    if (this.openRemoteResult()?.retire(requestId) !== true) return false;
    this.remoteNotice = savedNotice(message);
    this.host.invalidate();
    return true;
  }

  /** Main never sent this read. It is forgotten silently, so its range can be asked for again. */
  retireUnsentRead(requestId: number): boolean {
    return this.remote?.retire(requestId) === true;
  }

  // --- The remote picker frame and Main's last-instant checks. ---

  capturePresentation(): SidebarSavedPickerPresentation | undefined {
    return this.authority.currentFrame(this.frameFacts())?.presentation;
  }

  isRenderCurrent(renderToken: number): boolean {
    return this.authority.currentFrame(this.frameFacts(), renderToken) !== undefined;
  }

  /** Main's ACTUAL-writer receipt; no Resume or Delete-prepare leaves a frame without it. */
  settleRender(renderToken: number): boolean {
    return this.authority.settleFrame(this.frameFacts(), renderToken);
  }

  /** Forget the drawn picker frame (covered, resized, hidden, or replaced). */
  invalidatePresentation(): void {
    this.authority.forgetFrame();
    this.queryDisplay = undefined;
  }

  /**
   * Re-proof for one UNSUBMITTED remote entry intent: its exact operation still
   * owns the picker AND the written receipt it came from still stands. Any
   * invalidation, resize, re-minted dialog token, or view change fails it for
   * good. It grants nothing and never cancels accepted owner work.
   */
  intentStillCurrent(intent: RemoteSavedEntryIntent): boolean {
    const operation = this.ownedOperation(intent);
    if (operation === undefined) return false;
    if (intent.type === "saved-remote-delete") {
      return this.authority.deleteTarget?.entryId === operation.entryId
        && this.dialogWritten && this.isDeleteRenderCurrent(intent.renderToken);
    }
    const written = this.authority.writtenFrame(this.frameFacts(), intent.renderToken);
    return written !== undefined && written.presentation.drawn.some((row) =>
      row.index === operation.index && row.entryId === operation.entryId);
  }

  /**
   * QUEUED-write re-proof for an intent Main already admitted from its own written
   * receipt. It ignores ONLY the per-render frame token and written flag, which an
   * identical repaint re-mints; it admits nothing by itself.
   */
  admittedIntentStillOwned(intent: RemoteSavedEntryIntent): boolean {
    const operation = this.ownedOperation(intent);
    return operation !== undefined
      && (intent.type !== "saved-remote-delete" || this.authority.confirms(operation));
  }

  /** The pending operation of this intent while its surface, policy, and every frozen fact still hold. */
  private ownedOperation(intent: RemoteSavedEntryIntent): RemoteSavedOperation | undefined {
    const operation = this.authority.pending(intent);
    const surface = intent.type === "saved-remote-delete" ? "delete" : "picker";
    if (operation === undefined || this.host.surface() !== surface || !this.host.ownsPane()) return undefined;
    const facts = this.remoteFacts();
    if (intent.type !== "saved-remote-resume" && facts?.deleteExposed !== true) return undefined;
    return this.authority.owns(operation, facts) ? operation : undefined;
  }

  // --- Remote Resume. ---

  /**
   * Freeze one operation from the written frame. A loading placeholder is silently
   * not actionable; an unwritten or changed frame refuses with a fixed notice.
   */
  private freezeRemoteRow(index: number): RemoteSavedOperation | undefined {
    const facts = this.remoteFacts();
    if (facts === undefined) return undefined;
    const frozen = this.authority.freeze(index, facts, () => this.host.nextRequestId());
    if (frozen === "unwritten") {
      this.error = REMOTE_SAVED_UNWRITTEN_NOTICE;
      this.host.invalidate();
    }
    return typeof frozen === "string" ? undefined : frozen;
  }

  /** Emits exactly one Resume; the OWNER performs it. Nothing local is opened. */
  private activateRemoteRow(index: number): void {
    if (this.remote === undefined || this.remote.loading || this.authority.preparing) return;
    if (this.authority.resuming) {
      this.error = ALREADY_STARTING_NOTICE;
      this.host.invalidate();
      return;
    }
    const operation = this.freezeRemoteRow(index);
    if (operation === undefined) return;
    this.authority.beginResume(operation);
    this.error = undefined;
    this.claimOpen();
    this.host.emit({ type: "saved-remote-resume", ...remoteSavedIntentFields(operation) });
  }

  /**
   * The OWNER created or selected its row. This side selects that exact run and row
   * ONLY while the exact request still owns the picker; a late reply finishes
   * nothing and never steals the pane or focus.
   */
  completeRemoteResume(requestId: number, facts: { readonly hostRunId: string; readonly rowId: string }): boolean {
    const operation = this.authority.settleResume(requestId);
    if (operation === undefined) return false;
    const owned = this.host.surface() === "picker" && this.authority.owns(operation, this.remoteFacts());
    if (typeof facts?.hostRunId !== "string" || facts.hostRunId !== operation.hostRunId
      || typeof facts.rowId !== "string" || facts.rowId.length === 0) {
      if (owned) {
        this.error = REMOTE_SAVED_OTHER_RUN_NOTICE;
        this.host.invalidate();
      }
      return false;
    }
    if (!owned) return false;
    this.host.emit({ type: "saved-remote-dismiss", pickerId: operation.pickerId, hostId: operation.hostId });
    this.dispose();
    this.host.transition({
      to: "opened-remote", hostId: operation.hostId, hostRunId: facts.hostRunId, rowId: facts.rowId,
    });
    return true;
  }

  failRemoteResume(requestId: number, message: string): boolean {
    const operation = this.authority.settleResume(requestId);
    if (operation === undefined || this.host.surface() !== "picker"
      || this.pickerId !== operation.pickerId) return false;
    this.error = savedNotice(message);
    this.host.invalidate();
    return true;
  }

  // --- Remote Delete. ---

  /** One owner prepare for the written selected row, refused unless the OWNER exposes remote delete. */
  private beginRemoteDeleteCheck(key: SavedDeleteKey): void {
    const { authority } = this;
    if (this.remote === undefined || this.remote.loading || authority.resuming || authority.preparing
      || authority.deleteTarget !== undefined) return;
    if (this.hostOption()?.deleteExposed !== true) {
      this.claim(key);
      this.error = REMOTE_SAVED_DELETE_OFF_NOTICE;
      this.host.invalidate();
      return;
    }
    const operation = this.freezeRemoteRow(this.selectedIndex);
    if (operation === undefined) return;
    authority.beginPrepare(operation);
    this.rowsDisplay = undefined;
    this.error = undefined;
    this.claim(key);
    this.host.emit({ type: "saved-remote-delete-prepare", ...remoteSavedIntentFields(operation) });
  }

  /** A prepare is never a confirmation: an allowed one only opens the written dialog. */
  completeRemoteDeletePrepare(requestId: number, allowed: boolean, message?: string): boolean {
    const operation = this.authority.settlePrepare(requestId);
    if (operation === undefined || this.host.surface() !== "picker"
      || !this.authority.owns(operation, this.remoteFacts())) return false;
    if (allowed !== true) {
      this.refuseDelete(message);
      return true;
    }
    this.invalidatePresentation();
    this.authority.openDelete(operation);
    this.openDeleteDialog();
    return true;
  }

  /**
   * An attempt while the owner's exposure is Off, or whose run or result changed,
   * closes with a fixed notice; an emitted delete is never sent twice.
   */
  private confirmRemoteDelete(target: RemoteSavedOperation): void {
    if (this.authority.deleting || this.pickerId !== target.pickerId) return;
    const facts = this.remoteFacts();
    const exposed = facts?.deleteExposed === true;
    if (!exposed || !this.authority.owns(target, facts)) {
      this.cancelDelete();
      this.error = exposed ? REMOTE_SAVED_HOST_CHANGED_NOTICE : REMOTE_SAVED_DELETE_OFF_NOTICE;
      return;
    }
    if (this.dialogToken === undefined) return;
    const operation = this.authority.confirmDelete(target, this.host.nextRequestId(), this.dialogToken);
    this.claim("tui.select.confirm");
    this.host.emit({ type: "saved-remote-delete", ...remoteSavedIntentFields(operation) });
  }

  /**
   * Complete the confirmed remote Delete while its dialog still owns the pane. The
   * live policy is deliberately not read again: an accepted delete keeps its
   * truthful completion. A deletion relists the owner (a new read, never a retry).
   */
  completeRemoteDelete(requestId: number, message: string, deleted: boolean): boolean {
    const operation = this.authority.confirmedDelete(requestId);
    if (operation === undefined || this.authority.deleteTarget === undefined || this.host.surface() !== "delete"
      || this.pickerId !== operation.pickerId || this.revision !== operation.revision) return false;
    this.closeDeleteDialog();
    this.error = savedNotice(message);
    if (deleted === true) this.restartRemote(true);
    this.host.invalidate();
    return true;
  }

  // --- Pointer targets. ---

  get pointerMap(): SavedPointerMap {
    return { rows: this.rowsDisplay, query: this.queryDisplay, host: this.hostDisplay };
  }

  /** A new form-slot render starts with no drawn row or query. */
  beginPaneFrame(): void {
    this.rowsDisplay = undefined;
    this.queryDisplay = undefined;
  }

  /** The Host line is no longer on screen. */
  forgetHostRow(): void {
    this.hostDisplay = undefined;
  }

  /** Acts on a fully drawn row: a local press also selects it, a remote one keeps the written selection. */
  activateRowAt(shown: DisplayedSavedRows | undefined, column: number, row: number, cols: number, rows: number): boolean {
    if (shown === undefined || shown.cols !== cols || shown.rows !== rows || this.host.surface() !== "picker"
      || !validHitGeometry(column, row, cols, rows)) return false;
    const displayed = shown.entries.find((candidate) => candidate.paneRow === row);
    if (displayed === undefined) return false;
    if (shown.renderToken !== undefined || displayed.remote !== undefined) {
      // A REMOTE drawn row acts only through the exact written picker frame that
      // drew it, and only on the same opaque owner entry.
      if (displayed.remote === undefined || shown.renderToken === undefined
        || this.authority.writtenFrame(this.frameFacts(), shown.renderToken) === undefined
        || this.remote?.rowAt(displayed.index)?.entryId !== displayed.remote.entryId) return false;
      if (this.hostFocused) {
        this.hostFocused = false;
        this.host.invalidate();
      }
      this.activateRemoteRow(displayed.index);
      return true;
    }
    if (this.remote !== undefined) return false;
    const index = this.local.rows.findIndex((candidate) => candidate.id === displayed.entry.id
      && candidate.file === displayed.entry.file);
    if (index < 0) return false;
    this.selectedIndex = index;
    this.activateLocalRow();
    return true;
  }

  /** A press on the drawn Host value cycles it; elsewhere on that row it only takes focus. */
  activateHostAt(shown: DisplayedSavedHost | undefined, column: number, row: number, cols: number, rows: number): boolean {
    if (shown === undefined || this.host.surface() !== "picker" || !validHitGeometry(column, row, cols, rows)
      || shown.cols !== cols || shown.rows !== rows || shown.row !== row || this.pickerId !== shown.pickerId
      || !this.hostLineShown() || shown.optionKey !== this.choice.optionsKey(this.host.destinations())) return false;
    if (column >= shown.valueStart && column < shown.valueEnd) {
      this.cycleHost(1);
      return true;
    }
    this.hostFocused = true;
    this.host.invalidate();
    return true;
  }

  /**
   * Places the native caret for a press on the written query row (#714). Refused
   * during a pending open or delete, during a paste, or when the Input's current
   * render is not that row. An accepted press takes focus back from the Host line.
   */
  placeCaretAt(shown: DisplayedSavedQuery | undefined, column: number, row: number, cols: number, rows: number): boolean {
    if (shown === undefined || this.host.surface() !== "picker" || !validHitGeometry(column, row, cols, rows)
      || shown.cols !== cols || shown.rows !== rows
      || this.query !== shown.input || this.pickerId !== shown.pickerId
      || this.host.pasteInProgress() || this.local.busy || this.authority.busy) return false;
    if (!placeQueryInputCaret(shown.input, shown.source, shown.region, column, row, cols, rows)) return false;
    this.hostFocused = false;
    this.host.invalidate();
    return true;
  }

  // --- Drawing. ---

  /**
   * The picker pane: canonical captions only, with truthful loading, empty,
   * unavailable, and partial notices and wrapped keyboard hints. A too-small pane
   * establishes no displayed row, so nothing can be opened from it.
   */
  render(cols: number, rows: number): SavedPane {
    this.beginPaneFrame();
    // Only a complete remote render below may re-establish a picker frame.
    const previousFrame = this.authority.beginFrame();
    // One Host choice for the whole frame: rendering the native query can reenter
    // and change the live choice, so this frame's remote state and Host identity
    // come from this one captured read.
    const chosen = this.choice.chosen;
    const { remote } = this;
    const remoteOption = remote === undefined ? undefined : this.hostOption();
    // The Host line is part of this picker only when a remote choice exists;
    // otherwise every row below is exactly the Local layout.
    const hostLine = this.hostLineShown();
    if (!hostLine) this.hostFocused = false;
    const queryLine = renderQueryInputLine(this.query, cols, savedQueryRow(hostLine));
    const layout = savedPaneLayout(
      cols, rows, hostLine,
      wrapHintLines(this.footerHints(hostLine, remote === undefined || remoteOption?.deleteExposed === true), cols),
      savedNoticeLines([this.error, ...(remote === undefined ? [] : [this.remoteNotice]), this.queryNotice], cols),
      remote !== undefined ? remote.result?.issueCount ?? 0 : this.local.loading ? 0 : this.local.issueCount,
    );
    if (layout === undefined) return this.host.renderTooSmall(cols, rows);
    const { header, listRows } = layout;
    this.listRows = listRows;
    const paint: SavedViewPaint = (role) => this.host.paint(role);

    const lines: string[] = [wrapRow(header, cols, this.host.paint("header"))];
    const hostCursor = hostLine ? this.renderHostRow(lines, remoteOption, cols, rows) : undefined;
    lines.push(queryLine.line);
    this.queryDisplay = this.query !== undefined && this.pickerId !== undefined && queryLine.mouseSource !== undefined
      ? Object.freeze({
        pickerId: this.pickerId,
        input: this.query,
        cols,
        rows,
        region: Object.freeze({ left: 0, top: lines.length - 1, width: cols, rows: 1, firstRow: 0, height: 1 }),
        source: queryLine.mouseSource,
      })
      : undefined;
    const drawnRows = remote !== undefined && chosen.kind === "remote"
      ? this.renderRemoteRows(remote, chosen.hostId, remoteOption, lines, listRows, cols, rows, previousFrame, paint)
      : this.renderLocalRows(lines, listRows, cols, rows, paint);
    // Details of the highlighted row, updated in the same frame as the highlight.
    // They stay blank while loading, empty, or failed, and until a remote
    // selection's actual owner row is cached: nothing is ever fabricated.
    const selectedRow = remote !== undefined
      ? (remote.result !== undefined && !remote.loading ? this.remote?.rowAt(this.selectedIndex)?.row : undefined)
      : this.local.loading ? undefined : this.local.rows[this.selectedIndex];
    appendSavedPaneTail(lines, layout, cols, rows, drawnRows, selectedRow, paint);
    return {
      lines,
      // While the Host line owns focus the hardware cursor belongs to it.
      cursor: this.hostFocused && hostCursor !== undefined ? hostCursor : queryLine.cursor,
    };
  }

  private footerHints(hostLine: boolean, deleteHints: boolean): string[] {
    const hint = (action: SidebarSavedPickerAction, fallback: string): string =>
      queryInputKeyHint(this.query, action, fallback);
    return [
      `${this.host.toggleLabel()} toggle / ${hint("tui.select.up", "up")}/${hint("tui.select.down", "down")} select`,
      `${hint("tui.select.confirm", "enter")} open / ${hint("tui.select.cancel", "esc")} back`,
      ...(deleteHints
        ? [`${hint("app.session.delete", "ctrl+d")} delete / ${hint("app.session.deleteNoninvasive", "ctrl+backspace")} empty`]
        : []),
      ...(hostLine ? ["shift+tab host"] : []),
    ];
  }

  /** Draw the Host line and record its value span; returns where its cursor sits. */
  private renderHostRow(
    lines: string[],
    remoteOption: SavedHostOption | undefined,
    cols: number,
    rows: number,
  ): { column: number; row: number } {
    const chosen = this.choice.chosen;
    const view = savedHostRow(
      this.hostFocused,
      chosen.kind === "local" ? SAVED_LOCAL_HOST_LABEL : remoteOption?.label ?? chosen.label,
      cols,
    );
    const row = lines.length;
    lines.push(wrapRow(view.text, cols));
    if (this.pickerId !== undefined) {
      this.hostDisplay = Object.freeze({
        cols,
        rows,
        row,
        valueStart: view.valueStart,
        valueEnd: view.valueEnd,
        optionKey: this.choice.optionsKey(this.host.destinations()),
        pickerId: this.pickerId,
      });
    }
    return { column: Math.min(view.valueEnd, cols - 1), row };
  }

  /** Keeps the highlighted row inside the list window; `count` is the full list either way. */
  private scrollTo(listRows: number, count: number): number {
    this.listTop = savedVisibleTop(this.listTop, this.selectedIndex, listRows, count);
    return this.listTop;
  }

  /** The local list body. Returns the rows used. */
  private renderLocalRows(lines: string[], listRows: number, cols: number, rows: number, paint: SavedViewPaint): number {
    const { rows: listed } = this.local;
    if (this.local.loading) {
      lines.push(savedListLine({ kind: "loading" }, cols, paint));
      return 1;
    }
    if (listed.length === 0) {
      // A failed listing never establishes an empty catalog; only a successful
      // issue-free empty one says "No saved conversations".
      if (this.error !== undefined) return 0;
      lines.push(savedListLine({ kind: "empty", query: this.queryText, issueCount: this.local.issueCount }, cols, paint));
      return 1;
    }
    const top = this.scrollTo(listRows, listed.length);
    const entries = listed.slice(top, top + listRows).map((row, offset): DisplayedSavedRow => {
      const index = top + offset;
      lines.push(savedListLine({ kind: "row", row, selected: index === this.selectedIndex }, cols, paint));
      return { paneRow: lines.length - 1, index, entry: row };
    });
    this.rowsDisplay = { cols, rows, entries };
    return entries.length;
  }

  /**
   * The remote list body: the honest unusable/loading/empty state, or the drawn
   * window of the owner result. Each index is the cached owner row through the SAME
   * renderer as a local row, or a loading placeholder that is never an actionable
   * row. Empty is claimed only when the owner's FULL total is zero. `hostId` is the
   * identity captured with this frame, never a live re-read. Returns the rows used.
   */
  private renderRemoteRows(
    remote: RemoteSavedResult,
    hostId: string,
    option: SavedHostOption | undefined,
    lines: string[],
    listRows: number,
    cols: number,
    rows: number,
    previousFrame: RemoteSavedFrame | undefined,
    paint: SavedViewPaint,
  ): number {
    const { catalog, result } = remote;
    if (result === undefined || catalog === undefined) {
      const unusable = unusableSavedHostText(option);
      if (remote.loading) lines.push(savedListLine({ kind: "loading" }, cols, paint));
      else if (unusable !== undefined) lines.push(savedListLine({ kind: "remote-unavailable", message: unusable }, cols, paint));
      else if (this.error === undefined && this.remoteNotice === undefined) lines.push(savedListLine({ kind: "not-loaded" }, cols, paint));
      else return 0;
      return 1;
    }
    if (result.total === 0) {
      lines.push(savedListLine({ kind: "empty", query: this.queryText, issueCount: result.issueCount }, cols, paint));
      return 1;
    }
    if (this.selectedIndex >= result.total) {
      this.selectedIndex = result.total - 1;
      this.retireView();
    }
    const selected = this.selectedIndex;
    const top = this.scrollTo(listRows, result.total);
    const entries: DisplayedSavedRow[] = [];
    const drawn: SidebarSavedPickerPresentation["drawn"][number][] = [];
    const end = Math.min(result.total, top + listRows);
    for (let index = top; index < end; index += 1) {
      const cached = this.remote?.rowAt(index);
      if (cached === undefined) {
        // A placeholder is not a row: no hit target, no details, no authority.
        lines.push(savedListLine({ kind: "placeholder", selected: index === selected }, cols, paint));
        continue;
      }
      drawn.push(Object.freeze({ paneRow: lines.length, index, entryId: cached.entryId }));
      entries.push({
        paneRow: lines.length,
        index,
        entry: cached.row,
        remote: Object.freeze({
          hostId, hostRunId: catalog.hostRunId, catalogId: catalog.catalogId,
          resultId: result.resultId, entryId: cached.entryId,
        }),
      });
      lines.push(savedListLine({ kind: "row", row: cached.row, selected: index === selected }, cols, paint));
    }
    // Exact draw-derived rows, bound to the frame token that drew them. Without a
    // usable owner there is no frame, and so no row to act on.
    const renderToken = isUsableSavedHost(option) && option.hostRunId === catalog.hostRunId
      && !remote.loading && this.pickerId !== undefined
      ? this.authority.drawFrame({
        pickerId: this.pickerId,
        revision: this.revision,
        hostId,
        hostRunId: catalog.hostRunId,
        catalogId: catalog.catalogId,
        resultId: result.resultId,
        total: result.total,
        selectedIndex: selected,
        selectedEntryId: this.remote?.rowAt(selected)?.entryId,
        deleteExposed: option.deleteExposed === true,
        cols,
        rows,
        drawn,
      }, previousFrame)
      : undefined;
    this.rowsDisplay = renderToken === undefined
      ? { cols, rows, entries: [] }
      : { cols, rows, entries, renderToken };
    return end - top;
  }

  /**
   * The confirmation for either target: the same text, warnings, and full-path fit,
   * plus the owner host's name for a remote row. Every complete render mints a new
   * token; a pane that cannot show the entire target mints none.
   */
  renderDelete(cols: number, rows: number): { lines: string[] } {
    this.invalidateDeleteDisplay();
    const remoteTarget = this.authority.deleteTarget;
    const target = this.local.deleteTarget ?? remoteTarget;
    const header = " Delete saved conversation? ";
    const hints = wrapHintLines([
      `${queryInputKeyHint(this.query, "tui.select.confirm", "enter")} confirm`,
      `${queryInputKeyHint(this.query, "tui.select.cancel", "esc")} cancel`,
    ], cols);
    const warnings = wrapHintLines([
      "Only this saved file is removed; the host will not stop any child.",
      "If trash fails, this file is permanently unlinked.",
    ], cols);
    if (target === undefined || hints === undefined || warnings === undefined || visibleWidth(header) > cols) {
      return this.host.renderTooSmall(cols, rows);
    }
    const file = sanitizeBounded(target.row.file, SAVED_WORKSPACE_MAX_CODEPOINTS);
    // The exact file path is the deletion identity and must remain complete;
    // the caption is only a short visual aid. Private session ids are omitted.
    if (file !== target.row.file) return this.host.renderTooSmall(cols, rows);
    const fields: string[] = [];
    for (const [prefix, text] of [
      ["Conversation: ", sanitizeBounded(target.row.caption, SAVED_CAPTION_MAX_CODEPOINTS)],
      ...(remoteTarget === undefined ? [] : [["Host: ", sanitizeBounded(remoteTarget.hostLabel, PEER_LABEL_MAX_CODEPOINTS)]]),
    ]) {
      const width = cols - visibleWidth(prefix);
      if (width < 1) return this.host.renderTooSmall(cols, rows);
      fields.push(`${prefix}${truncateToWidth(text, width, "...", true)}`);
    }
    fields.push(`Saved file: ${file}`);
    const available = rows - 1 - warnings.length - hints.length;
    const body: string[] = [];
    for (const field of fields) {
      const wrapped = wrapExactField(field, cols, available - body.length);
      if (wrapped === undefined) return this.host.renderTooSmall(cols, rows);
      body.push(...wrapped);
    }
    const lines = this.host.confirmFrame(header, [...body, ...warnings], hints, cols, rows);
    this.dialogToken = this.nextDialogToken++;
    return { lines };
  }
}

function savedNotice(message: string): string {
  return sanitizeBounded(message, SAVED_NOTICE_MAX_CODEPOINTS);
}

function deletionFields(deletion: LocalSavedDeletion): LocalSavedDeletion {
  const { pickerId, requestId, id, file, revision } = deletion;
  return { pickerId, requestId, id, file, revision };
}
