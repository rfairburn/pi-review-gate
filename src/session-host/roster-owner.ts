import type { NativeInstanceView } from "./instances";
import { isNativeConversationId } from "./native-conversation";
import type { OwningHostManager, RosterRowRecovery } from "./owning-host-service";
import type { PeerUiSnapshot } from "./peer-ui-protocol";
import { PresentationRoster, type PresentationIdentity } from "./presentation-roster";
import { isValidNativeSessionId } from "./protocol";
import { RemotePlacements, SYSTEM_ROSTER_CLOCK, rowEnded, type RosterClock } from "./remote-placements";
import type { RosterProjection } from "./roster-persistence";
import type { RosterRetryTarget } from "./roster-retry";
import {
  ROSTER_STORE_VERSION,
  isLocalRosterEntry,
  isValidRosterName,
  isValidRosterWorkspace,
  type RosterEntry,
  type StoredRoster,
  type StoredRosterEntry,
} from "./roster-store";
import {
  isNativeCliBackend,
  isNativeCliTargetId,
  sessionBackendDisplayLabel,
  type SessionBackend,
} from "./session-backend";
import type { SidebarMainOwnerKey } from "./sidebar";

/**
 * One remembered sidebar roster slot. `slotId` is stable for the slot across
 * native /new and /resume identity changes; `rowId` is the current manager row
 * id when this slot owns a live manager row, and is absent for a remembered
 * conversation that could not be restored (visible as a bounded error row
 * instead of a silently started fresh session). Identity fields stay optional:
 * a row that never reported native metadata, or a conversation that could not be
 * restarted, is still a remembered slot.
 *
 * These records never leave {@link RosterOwner}; callers get frozen copies.
 */
interface RosterRecord {
  readonly slotId: string;
  rowId?: string;
  sessionId?: string;
  workspace?: string;
  name?: string;
  persistence?: "saved" | "unsaved" | "unknown";
  /**
   * The provider backend this slot's row was created with, present only for an
   * explicit native row. Absence is Pi. Identity only: a native slot carries no
   * executable, no environment, and no credential.
   */
  backend?: SessionBackend;
  /**
   * Native slots only (issue #277): the exact configured launch-target id the row
   * was launched with. Owner-private restart identity, revalidated against this
   * host's CURRENT configured targets before any restoration; never a Pi field.
   */
  nativeTargetId?: string;
  /**
   * Native slots only (issue #277): the last exact provider conversation UUID the
   * manager may durably remember for this slot's row. Owner-private restart
   * identity; never a Pi `sessionId`, name, or persistence fact, never a caption,
   * and never part of a public, peer, or network view.
   */
  nativeConversationId?: string;
  claudeAttachLaunchId?: string;
  /**
   * Claude slots only: the bounded projection of the last title the manager
   * accepted from this slot's own verified current-title path for exactly
   * `nativeConversationId`. Kept only while that slot's backend, conversation
   * UUID, launch target, and workspace stay the ones it was recorded with; any
   * change or withdrawal of those forgets it. The field stays owner-private;
   * only the proof-gated display label can appear in the roster projection.
   */
  claudeTitle?: string;
  /**
   * Memory only, never persisted: this run created this slot's current row to
   * reopen its remembered conversation, so a settled exit before that
   * conversation was proved is presented as unavailable.
   */
  restoreAttempted?: boolean;
  /**
   * Memory only, never persisted (#953): this run's automatic restoration is
   * waiting for Claude to close the exact conversation its fresh, trusted
   * inventory still reports open in the remembered workspace. It is an explicit
   * PRESENTATION reason for the row's own card — never an error, never
   * `unavailableReason`, and never a claim about the old process — and it is
   * cleared when that row's launch settles.
   */
  restoreWaiting?: true;
  /** Bounded truthful reason this remembered conversation is not restorable. */
  unavailableReason?: string;
  /**
   * Memory only (#922): why the last Resume or Retry of this slot did not
   * complete, kept while its stopped row is still the current one.
   */
  recoveryProblem?: string;
}

/** A frozen copy of one slot's facts at the time of the read. */
export type RosterSlot = Readonly<RosterRecord>;

/** What a restore decision needs to know about one remembered conversation. */
export type RememberedConversation = Pick<RosterSlot, "sessionId" | "workspace" | "persistence" | "backend"
  | "nativeTargetId" | "nativeConversationId" | "claudeAttachLaunchId">;

/** One card to draw, in canonical order. What it looks like is the caller's. */
export type RosterCard =
  /** A manager row in its remembered slot. */
  | {
      readonly kind: "session";
      readonly view: NativeInstanceView;
      readonly label: string;
      /** #953: this row's automatic restoration is waiting for Claude. */
      readonly restoreWaiting: boolean;
      /** The row stopped and its slot can reopen its exact conversation. */
      readonly reopenable: boolean;
      readonly recoveryProblem: string | undefined;
    }
  /** A restored row that settled before its own run proved the conversation (#277). */
  | {
      readonly kind: "unproved";
      readonly view: NativeInstanceView;
      readonly slot: RosterSlot;
      readonly reopenable: boolean;
      readonly reason: string;
    }
  /** A remembered conversation with no row. */
  | { readonly kind: "unavailable"; readonly slot: RosterSlot; readonly reopenable: boolean }
  /** A manager row no slot is bound to. */
  | { readonly kind: "unbound"; readonly view: NativeInstanceView };

/** The manager reads the roster needs; it starts, stops, and closes nothing. */
export type RosterManagerReads = Pick<OwningHostManager, "list" | "readNativeConversationIdentity"
  | "hasProvedNativeConversation" | "readVerifiedClaudeTitle" | "receivedUserInput">;

/** Facts owned elsewhere in the host, each read live. */
export interface RosterOwnerPorts {
  readonly manager: () => RosterManagerReads | undefined;
  /** The peer UI snapshot this host currently shows. */
  readonly peerSnapshot: () => PeerUiSnapshot | undefined;
  /** The local row this host displays, if any. */
  readonly displayedRow: () => string | undefined;
  /** Whether a Resume or Retry of this sidebar row is in flight. */
  readonly reopening: (itemId: string) => boolean;
  /** Defaults to this process's clocks; tests can drive settling and expiry. */
  readonly clock?: RosterClock;
}

/**
 * One attempt to reopen one slot's exact saved conversation in that same slot.
 * It is bound to the slot, conversation, and row it was opened for, so a later
 * step can tell that any of them has changed.
 */
export interface SlotReopening {
  readonly slotId: string;
  /** The one saved conversation this attempt may reopen. */
  readonly identity: string;
  readonly backend: SessionBackend | undefined;
  /** The settled row being replaced, or undefined for a slot with no row. */
  readonly replacedRow: string | undefined;
  /** Whether the same slot still holds that conversation and that settled row. */
  unchanged(): boolean;
  /** The remembered conversation as it is now. */
  conversation(): RememberedConversation;
  /** Say why this attempt did not complete, unless the slot has since been replaced. */
  keepProblem(reason: string): void;
  /** Present the slot as unavailable for `reason` while it has no row. */
  presentUnavailable(reason: string): void;
  /** The replaced row is closed: retire its id and leave the slot without a row. */
  vacate(): void;
  /** This slot's next row reopens the conversation. */
  begin(): void;
  /** Run the synchronous part of a create whose new row takes this slot. */
  adoptDuring<T>(create: () => T): T;
  /** The slot's row now. */
  currentRow(): string | undefined;
}

const UNAVAILABLE_ROW_PREFIX = "roster-error:";

/** The sidebar row id of a remembered slot that has no manager row. */
export function unavailableRowId(slotId: string): string {
  return `${UNAVAILABLE_ROW_PREFIX}${slotId}`;
}

export function slotIdFromUnavailableRowId(id: string): string | undefined {
  if (!id.startsWith(UNAVAILABLE_ROW_PREFIX)) return undefined;
  const slotId = id.slice(UNAVAILABLE_ROW_PREFIX.length);
  return slotId.length > 0 ? slotId : undefined;
}

/**
 * The one saved conversation this slot can reopen, for every backend, or
 * undefined when it remembers none exactly. A Pi conversation that was never
 * saved has nothing to reopen; the catalog still decides everything else.
 */
function savedIdentity(record: RosterSlot): string | undefined {
  if (typeof record.workspace !== "string") return undefined;
  if (isNativeCliBackend(record.backend)) {
    return isNativeConversationId(record.nativeConversationId) && isNativeCliTargetId(record.nativeTargetId)
      ? record.nativeConversationId : undefined;
  }
  return isValidNativeSessionId(record.sessionId) && record.persistence !== "unsaved" ? record.sessionId : undefined;
}

function claudeRestoreReason(problem: NativeInstanceView["claudeRestoreProblem"]): string | undefined {
  if (problem === "managed-route-unavailable") return "Claude is running this conversation in Agents view, but this host has no route to it. It was left running.";
  if (problem === "workspace-mismatch") return "The live Claude job reports a different workspace. It was left running and the saved slot was kept.";
  if (problem === "inventory-unavailable" || problem === "inventory-cleanup-unconfirmed") return "Claude’s background inventory is unavailable; no duplicate session was started.";
  // #953: the bounded wait ended with Claude still holding the conversation
  // open (or an unproven answer), so nothing was started and Retry stays.
  if (problem === "interactive-session-open") return "Claude still reports this conversation open; it was not restarted.";
  return undefined;
}

function unprovedRestoreReason(record: RosterSlot, view: NativeInstanceView): string {
  return record.unavailableReason ?? claudeRestoreReason(view.claudeRestoreProblem) ?? record.recoveryProblem
    ?? (isNativeCliBackend(view.backend)
      ? `This ${sessionBackendDisplayLabel(view.backend)} conversation could not be restored; it was not replaced`
      : "This conversation could not be restored; it was not replaced");
}

/** One stored local entry as a fresh record. */
function recordOf(entry: RosterEntry): RosterRecord {
  return {
    slotId: entry.slotId,
    ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
    ...(entry.workspace !== undefined ? { workspace: entry.workspace } : {}),
    ...(entry.name !== undefined ? { name: entry.name } : {}),
    ...(entry.persistence !== undefined ? { persistence: entry.persistence } : {}),
    ...(entry.backend !== undefined ? { backend: entry.backend } : {}),
    ...(isNativeCliBackend(entry.backend) && entry.nativeTargetId !== undefined
      ? { nativeTargetId: entry.nativeTargetId } : {}),
    ...(isNativeCliBackend(entry.backend) && entry.nativeConversationId !== undefined
      ? { nativeConversationId: entry.nativeConversationId } : {}),
    ...(entry.claudeAttachLaunchId === undefined ? {} : { claudeAttachLaunchId: entry.claudeAttachLaunchId }),
    ...(entry.claudeTitle === undefined ? {} : { claudeTitle: entry.claudeTitle }),
  };
}

/**
 * One record in its stored shape. A slot with no authenticated conversation id or
 * no known workspace is still stored (it can only ever restore as an unavailable
 * error entry), and a display-only name outside the native bound is dropped
 * rather than making the whole roster unpublishable.
 */
function storedEntryOf(record: RosterSlot): RosterEntry {
  return {
    slotId: record.slotId,
    ...(record.sessionId !== undefined && isValidNativeSessionId(record.sessionId)
      ? { sessionId: record.sessionId } : {}),
    ...(record.workspace !== undefined && isValidRosterWorkspace(record.workspace) ? { workspace: record.workspace } : {}),
    ...(record.name !== undefined && isValidRosterName(record.name) ? { name: record.name } : {}),
    ...(record.persistence !== undefined ? { persistence: record.persistence } : {}),
    ...(record.backend === undefined ? {} : { backend: record.backend }),
    // Owner-private native restart identity, only on a native slot and only
    // in the exact validated shapes the store accepts.
    ...(isNativeCliBackend(record.backend) && isNativeCliTargetId(record.nativeTargetId)
      ? { nativeTargetId: record.nativeTargetId } : {}),
    ...(isNativeCliBackend(record.backend) && isNativeConversationId(record.nativeConversationId)
      ? { nativeConversationId: record.nativeConversationId } : {}),
    ...(record.backend === "claude" && record.claudeAttachLaunchId !== undefined
      ? { claudeAttachLaunchId: record.claudeAttachLaunchId } : {}),
    // The private title fallback travels only with the exact restorable saved
    // identity it describes: the Claude UUID, its workspace, and its target.
    ...(record.backend === "claude" && isNativeConversationId(record.nativeConversationId)
      && record.workspace !== undefined && isValidRosterWorkspace(record.workspace)
      && isNativeCliTargetId(record.nativeTargetId)
      && record.claudeTitle !== undefined && isValidRosterName(record.claudeTitle)
      ? { claudeTitle: record.claudeTitle } : {}),
  };
}

/**
 * The one owner of this host's canonical roster (#331, #477): every remembered
 * local slot and remote card in sidebar order, which manager row each slot holds,
 * which slot an in-flight create will fill, and the remembered active slot.
 *
 * It decides how rows are adopted, replaced, kept, and forgotten. It never
 * starts, stops, or closes a session, draws nothing, and saves nothing: the host
 * performs those and reports back here. Every displayed, persisted, and ordered
 * view is derived from this state on the read itself.
 */
export class RosterOwner {
  /** The ONE canonical presentation sequence (#477); its iteration order IS the sidebar order. */
  private readonly sequence = new PresentationRoster<RosterRecord>();
  /** This run's manager row id -> remembered LOCAL slot. A runtime binding only, never an order. */
  private readonly rowSlots = new Map<string, string>();
  /** The manager rows of the last reconciliation, without retired ones. */
  private rows: readonly NativeInstanceView[] = [];
  /**
   * Successful removals are terminal for this host id. A delayed roster
   * notification must not resurrect a detached row.
   */
  private readonly retiredRows = new Set<string>();
  /**
   * Set for exactly the synchronous stretch of one create that continues an
   * existing slot (startup restore or exited-row restart), so the row inserted by
   * that call is adopted into the reserved slot instead of appending a new one.
   * Nothing can interleave inside that stretch.
   */
  private reservedSlot: string | undefined;
  private rememberedActiveSlot: string | undefined;
  private reconciling = false;
  private reconcileQueued = false;
  private announcedRecovery = "[]";
  private readonly remote: RemotePlacements;

  constructor(private readonly ports: RosterOwnerPorts) {
    this.remote = new RemotePlacements({
      identities: () => this.sequence.entries().flatMap((entry) => entry.kind === "remote" ? [entry.identity] : []),
      remember: (identity) => this.sequence.rememberRemote(identity),
      forget: (identity) => { this.sequence.deleteRemote(identity); },
    }, ports.peerSnapshot, ports.clock ?? SYSTEM_ROSTER_CLOCK);
  }

  // --- Stored roster ---

  /**
   * Seed the canonical sequence from the roster observed at open: local records
   * and remote presentation identities in the document's own order, which IS the
   * remembered mixed order. `baseline` runs once the sequence matches the
   * document and before entries from before the last-listed day was recorded
   * start counting now, so the next save writes that.
   */
  hydrate(stored: StoredRoster | undefined, baseline: () => void): void {
    for (const entry of stored?.entries ?? []) {
      if (entry.kind === "remote") this.remote.recall(entry);
      else if (this.sequence.getLocal(entry.slotId) === undefined) this.sequence.setLocal(recordOf(entry));
    }
    this.rememberedActiveSlot = stored?.activeSlotId;
    baseline();
    this.remote.dateUndated();
  }

  /**
   * The stored form of the canonical sequence: EVERY entry of the one mixed order,
   * in that order. `inactive` names the entries to leave out first if the roster
   * is too large.
   */
  projection(): RosterProjection {
    const entries: StoredRosterEntry[] = [];
    const inactive = new Set<StoredRosterEntry>();
    const projectRemote = this.remote.projector();
    for (const item of this.sequence.entries()) {
      if (item.kind === "remote") {
        const { entry, active } = projectRemote(item.identity);
        entries.push(entry);
        if (!active) inactive.add(entry);
        continue;
      }
      const entry = storedEntryOf(item.record);
      entries.push(entry);
      if (this.slotInactive(item.record)) inactive.add(entry);
    }
    const displayed = this.ports.displayedRow();
    const activeSlotId = displayed !== undefined ? this.rowSlots.get(displayed) : this.rememberedActiveSlot;
    const active = activeSlotId !== undefined && entries.some((entry) => isLocalRosterEntry(entry) && entry.slotId === activeSlotId)
      ? { activeSlotId }
      : {};
    return { roster: { version: ROSTER_STORE_VERSION, entries, ...active }, inactive };
  }

  /** Every remembered local slot, in canonical order. */
  slotIds(): readonly string[] {
    return this.sequence.localRecords().map((record) => record.slotId);
  }

  // --- Reconciliation with the manager's rows ---

  /**
   * Admit one reconciliation pass. A request that arrives during a pass, or while
   * a row is being replaced, runs once afterwards through `later` instead.
   * Returns whether `pass` ran now.
   */
  reconcile(pass: () => void, later: () => void): boolean {
    if (this.reconciling) {
      if (!this.reconcileQueued) {
        this.reconcileQueued = true;
        queueMicrotask(() => {
          this.reconcileQueued = false;
          later();
        });
      }
      return false;
    }
    this.reconciling = true;
    try { pass(); } finally { this.reconciling = false; }
    return true;
  }

  /**
   * Close a row whose slot must outlive it. The manager reports the closure
   * synchronously, and reconciling then would forget the slot with its row.
   */
  withoutReconciling<T>(transition: () => T): T {
    const wasReconciling = this.reconciling;
    this.reconciling = true;
    try { return transition(); } finally { this.reconciling = wasReconciling; }
  }

  /**
   * Adopt every current manager row into its remembered slot and refresh that
   * slot's last-observed CURRENT conversation identity from the LATEST row in
   * manager order. A slot whose current row left the roster was deliberately
   * removed and is forgotten; a slot with no row stays remembered and renders
   * as a bounded error row at its own remembered position. Only LOCAL entries of
   * the canonical sequence are touched here: a remembered remote card is never
   * adopted, dropped, or reordered by local manager activity.
   */
  adopt(listing: readonly NativeInstanceView[]): void {
    this.rows = listing.filter((view) => !this.retiredRows.has(view.id));
    const byRow = new Map(this.rows.map((view) => [view.id, view]));
    const assigned = new Map<string, NativeInstanceView>();
    for (const view of this.rows) {
      const slotId = this.slotForRow(view.id);
      if (this.sequence.getLocal(slotId) === undefined) this.sequence.setLocal({ slotId });
      this.rowSlots.set(view.id, slotId);
      assigned.set(slotId, view);
    }
    for (const [slotId, view] of assigned) {
      const record = this.sequence.getLocal(slotId);
      if (record !== undefined) this.observeRow(record, view);
    }
    for (const record of this.sequence.localRecords()) {
      if (record.rowId === undefined || byRow.has(record.rowId)) continue;
      this.sequence.deleteLocal(record.slotId);
    }
    // Row mappings only exist for current rows; a replaced or removed row's
    // mapping is dropped so a stale id can never claim a slot again.
    for (const rowId of [...this.rowSlots.keys()]) {
      if (!byRow.has(rowId)) this.rowSlots.delete(rowId);
    }
  }

  /** One manager row as last reconciled. */
  row(rowId: string): NativeInstanceView | undefined {
    return this.rows.find((view) => view.id === rowId);
  }

  /** Whether a row is still listed and was not removed since. */
  selectable(rowId: string): boolean {
    return this.row(rowId) !== undefined && !this.retiredRows.has(rowId);
  }

  // --- Slot bindings ---

  /**
   * The ONE deterministic durable-slot rule of this host, applied to a row the
   * manager currently lists: the slot already bound to that row while its
   * remembered record still exists, else the slot reserved for an in-flight
   * create that continues an existing slot (startup restore or an exited-row
   * restart), else the row's own id — which is exactly the new slot this host
   * mints for that row. The read-only inventory accessor and {@link adopt} share
   * this one rule, so the first negotiated observation of a new row already
   * carries the slot this host adopts and persists for it. Nothing is guessed by
   * label, workspace path, or conversation.
   */
  slotForRow(rowId: string): string {
    const reserved = this.rowSlots.get(rowId) ?? this.reservedSlot;
    if (reserved !== undefined && this.sequence.getLocal(reserved) !== undefined) return reserved;
    return rowId;
  }

  /** The slot a row was adopted into, even if that slot has since taken another row. */
  adoptedSlot(rowId: string): string | undefined {
    return this.rowSlots.get(rowId);
  }

  /** The slot that holds exactly this row now. */
  slotHolding(rowId: string): string | undefined {
    const slotId = this.rowSlots.get(rowId);
    return slotId !== undefined && this.sequence.getLocal(slotId)?.rowId === rowId ? slotId : undefined;
  }

  /** The remembered slot one sidebar row, drawn or unavailable, stands for. */
  slotOfItem(itemId: string): string | undefined {
    const slotId = slotIdFromUnavailableRowId(itemId) ?? this.rowSlots.get(itemId);
    return slotId !== undefined && this.has(slotId) ? slotId : undefined;
  }

  has(slotId: string): boolean {
    return this.sequence.getLocal(slotId) !== undefined;
  }

  /** The manager row one slot holds now. */
  rowOfSlot(slotId: string): string | undefined {
    return this.sequence.getLocal(slotId)?.rowId;
  }

  /** Whether a slot is remembered with no manager row. */
  withoutRow(slotId: string): boolean {
    const record = this.sequence.getLocal(slotId);
    return record !== undefined && record.rowId === undefined;
  }

  // --- Remembered active slot ---

  /** Remember the slot of a row the user chose to display. */
  rememberActiveRow(rowId: string): void {
    this.rememberedActiveSlot = this.rowSlots.get(rowId);
  }

  rememberActiveSlot(slotId: string): void {
    this.rememberedActiveSlot = slotId;
  }

  forgetActive(): void {
    this.rememberedActiveSlot = undefined;
  }

  // --- Startup restoration ---

  /** A remembered conversation may not be restored: keep its slot, with the reason. */
  refuseRestore(slotId: string, reason: string): void {
    const record = this.sequence.getLocal(slotId);
    if (record === undefined) return;
    record.rowId = undefined;
    record.unavailableReason = reason;
  }

  /**
   * This slot's next row reopens a saved conversation, so its settlement before
   * proof is presented as unavailable, not as a plain exit.
   */
  beginRestore(slotId: string): void {
    const record = this.sequence.getLocal(slotId);
    if (record !== undefined) record.restoreAttempted = true;
  }

  /** #953: the slot's restoration waits for Claude to close the conversation. */
  noteRestoreWaiting(slotId: string): void {
    const record = this.sequence.getLocal(slotId);
    if (record !== undefined) record.restoreWaiting = true;
  }

  /** The waiting launch settled. Returns whether the slot was still shown as waiting. */
  endRestoreWaiting(slotId: string): boolean {
    const record = this.sequence.getLocal(slotId);
    if (record === undefined || record.restoreWaiting === undefined) return false;
    record.restoreWaiting = undefined;
    return true;
  }

  /** A restore launch failed: explain the slot, unless a row stands for it. */
  noteRestoreFailed(slotId: string, reason: string): void {
    const record = this.sequence.getLocal(slotId);
    if (record !== undefined && record.rowId === undefined) record.unavailableReason = reason;
  }

  /** Run the synchronous part of a create whose new row takes `slotId`. */
  adoptDuring<T>(slotId: string, create: () => T): T {
    this.reservedSlot = slotId;
    try { return create(); } finally { this.reservedSlot = undefined; }
  }

  // --- Reopening and removal ---

  /** The saved conversation one slot remembers exactly. */
  savedIdentityOf(slotId: string): string | undefined {
    const record = this.sequence.getLocal(slotId);
    return record === undefined ? undefined : savedIdentity(record);
  }

  /** Open one attempt to reopen a sidebar row's slot, or nothing when it remembers no exact conversation. */
  reopen(itemId: string): SlotReopening | undefined {
    const slotId = this.slotOfItem(itemId);
    const record = slotId === undefined ? undefined : this.sequence.getLocal(slotId);
    const identity = record === undefined ? undefined : savedIdentity(record);
    if (record === undefined || identity === undefined) return undefined;
    const replacedRow = record.rowId;
    const current = (): boolean => this.sequence.getLocal(record.slotId) === record;
    return {
      slotId: record.slotId,
      identity,
      backend: record.backend,
      replacedRow,
      unchanged: () => {
        if (!current() || record.rowId !== replacedRow || savedIdentity(record) !== identity) return false;
        if (replacedRow === undefined) return slotIdFromUnavailableRowId(itemId) === record.slotId;
        const view = this.ports.manager()?.list().find((entry) => entry.id === replacedRow);
        return replacedRow === itemId && view !== undefined
          && (view.lifecycle === "exited" && view.hasLiveProcess === false || this.restoredRowUnproved(record, view));
      },
      conversation: () => Object.freeze({ ...record }),
      keepProblem: (reason) => {
        if (!current()) return;
        record.recoveryProblem = reason;
        if (record.rowId === undefined) record.unavailableReason = reason;
      },
      presentUnavailable: (reason) => { record.unavailableReason = reason; },
      vacate: () => {
        if (replacedRow === undefined) return;
        this.retiredRows.add(replacedRow);
        this.rowSlots.delete(replacedRow);
        record.rowId = undefined;
      },
      begin: () => {
        record.recoveryProblem = undefined;
        record.restoreAttempted = true;
      },
      adoptDuring: (create) => this.adoptDuring(record.slotId, create),
      currentRow: () => record.rowId,
    };
  }

  /**
   * Whether an automatic recheck may reopen a slot that was started for
   * `identity`, and through which sidebar row (#953, #922).
   */
  retryTarget(slotId: string, identity: string): RosterRetryTarget {
    const manager = this.ports.manager();
    const record = this.sequence.getLocal(slotId);
    if (manager === undefined || record === undefined || savedIdentity(record) !== identity) return { kind: "ended" };
    // Another slot remembers the same conversation, and may be where a user just closed it.
    if (this.sequence.localRecords().some((other) => other !== record && other.backend === record.backend
      && savedIdentity(other) === identity)) return { kind: "ended" };
    try {
      const view = record.rowId === undefined ? undefined : manager.list().find((entry) => entry.id === record.rowId);
      if (view === undefined) {
        return record.rowId === undefined && record.unavailableReason !== undefined
          ? { kind: "ready", itemId: unavailableRowId(slotId) } : { kind: "waiting" };
      }
      if (this.rowProvedConversation(view) === true
        || view.claudeRestoreProblem === "inventory-cleanup-unconfirmed") return { kind: "ended" };
      if (!this.restoredRowUnproved(record, view)) return { kind: "waiting" };
      // Ctrl+D or /quit during startup looks like any other early exit, so once
      // someone typed into the row only a deliberate Retry reopens it.
      return manager.receivedUserInput?.(view.id) === true ? { kind: "ended" } : { kind: "ready", itemId: view.id };
    } catch {
      return { kind: "ended" };
    }
  }

  /**
   * Replace a stopped row with an already running one. The stable slot of the old
   * row — its id, its remembered position, and its active mapping — passes to the
   * replacement only once `close` confirms the removal, so restarting A in an A,B
   * roster never reorders it to B,A. A refused or thrown close changes nothing.
   */
  replaceRow(
    oldRow: string,
    replacementRow: string | undefined,
    close: () => boolean,
  ): { readonly removed: boolean; readonly transferred: boolean } {
    const oldSlot = this.rowSlots.get(oldRow);
    const replacementSlot = replacementRow === undefined ? undefined : this.rowSlots.get(replacementRow);
    const replacement = replacementSlot === undefined ? undefined : this.sequence.getLocal(replacementSlot);
    if (replacementRow === undefined || oldSlot === undefined || replacementSlot === undefined || replacementSlot === oldSlot
      || replacement === undefined || this.sequence.getLocal(oldSlot) === undefined) {
      const removed = this.withoutReconciling(close);
      if (removed) this.retire(oldRow);
      return { removed, transferred: false };
    }
    let removed = false;
    this.withoutReconciling(() => {
      // Closing the old row publishes the inventory. The replacement already names
      // the old slot there, or a paired viewer would see the session disappear and
      // drop its place (#1292).
      this.rowSlots.set(replacementRow, oldSlot);
      try { removed = close(); } finally {
        if (!removed) this.rowSlots.set(replacementRow, replacementSlot);
      }
    });
    if (!removed) return { removed, transferred: false };
    this.retire(oldRow);
    // Updating an existing canonical entry keeps its original remembered
    // position; the replacement's own appended slot is dropped at the same
    // moment, and no remote entry moves.
    this.sequence.setLocal({ ...replacement, slotId: oldSlot, rowId: replacementRow });
    this.sequence.deleteLocal(replacementSlot);
    this.rowSlots.delete(oldRow);
    if (this.rememberedActiveSlot === replacementSlot) this.rememberedActiveSlot = oldSlot;
    return { removed, transferred: true };
  }

  /** The manager removed this row for good; no later listing may bring it back. */
  retire(rowId: string): void {
    this.retiredRows.add(rowId);
  }

  /**
   * Forget one remembered entry that has no manager row. A live or exited row is
   * removed through its own manager-owned path, so its slot is refused here.
   */
  forgetUnavailable(slotId: string): boolean {
    if (!this.withoutRow(slotId)) return false;
    this.sequence.deleteLocal(slotId);
    if (this.rememberedActiveSlot === slotId) this.rememberedActiveSlot = undefined;
    return true;
  }

  // --- Order ---

  /**
   * The sidebar's read-only view of the ONE canonical order: only the runtime
   * identities this host actually holds right now, in canonical sequence. A
   * remembered local slot contributes its current manager row, or the bounded
   * unavailable row it actually draws; a slot still awaiting its restore attempt
   * draws nothing and is named by nothing. A remembered remote identity
   * contributes its current exact runtime card, or nothing while that card is
   * absent. No second runtime-order map exists.
   */
  order(): SidebarMainOwnerKey[] {
    const cardOf = this.remote.cardResolver();
    const keys: SidebarMainOwnerKey[] = [];
    for (const entry of this.sequence.entries()) {
      if (entry.kind === "remote") {
        const card = cardOf(entry.identity);
        if (card !== undefined) keys.push({ kind: "remote", ...card });
        continue;
      }
      const { rowId, slotId, unavailableReason } = entry.record;
      if (rowId !== undefined) {
        if (this.row(rowId) !== undefined) keys.push({ kind: "local", id: rowId });
      } else if (unavailableReason !== undefined) keys.push({ kind: "local", id: unavailableRowId(slotId) });
    }
    return keys;
  }

  /**
   * Move one card before or after another (#477). Both are revalidated against the
   * exact CURRENT local or remote runtime identity first; a card this host cannot
   * map refuses, and a refusal leaves the order untouched. Placement only: nothing
   * is selected, started, or stopped.
   */
  reorder(source: SidebarMainOwnerKey, target: SidebarMainOwnerKey, placement: "before" | "after"): boolean {
    const sourceIdentity = this.identityOfCard(source);
    const targetIdentity = this.identityOfCard(target);
    return sourceIdentity !== undefined && targetIdentity !== undefined
      && this.sequence.move(sourceIdentity, targetIdentity, placement);
  }

  /** Take in an accepted peer snapshot. Returns whether any remote position was added or forgotten. */
  observePeers(snapshot: PeerUiSnapshot, previous: PeerUiSnapshot | undefined): boolean {
    return this.remote.observe(snapshot, previous);
  }

  /** Forget remote cards whose owner never returned. */
  forgetExpiredPlacements(): void {
    this.remote.forgetExpired();
  }

  // --- Presentation facts ---

  /**
   * The cards to draw at their stable remembered positions: each remembered slot
   * contributes either its current manager row or, when it has none, its bounded
   * unavailable row. A slot still awaiting its restore attempt is simply not drawn
   * yet; a live manager row is never hidden.
   */
  cards(): readonly RosterCard[] {
    const byRow = new Map(this.rows.map((view) => [view.id, view]));
    const emitted = new Set<string>();
    const cards: RosterCard[] = [];
    for (const record of this.sequence.localRecords()) {
      const view = record.rowId === undefined ? undefined : byRow.get(record.rowId);
      if (view !== undefined) {
        if (emitted.has(view.id)) continue;
        emitted.add(view.id);
        cards.push(this.rowCard(record, view));
        continue;
      }
      if (record.rowId !== undefined || record.unavailableReason === undefined) continue;
      cards.push({ kind: "unavailable", slot: Object.freeze({ ...record }), reopenable: savedIdentity(record) !== undefined });
    }
    // Safety net: a manager row without a remembered slot is still drawn.
    for (const view of this.rows) {
      if (!emitted.has(view.id)) cards.push({ kind: "unbound", view });
    }
    return cards;
  }

  /**
   * The manager's display label unless a Claude row has proved the exact saved
   * conversation its bound slot remembers a title for, and has no fresh title.
   * Inventory watches capture before this host reconciles its slots on manager
   * change. Recheck the workspace, target and conversation here, rather than
   * assuming slot reconciliation has already removed a stale title.
   */
  labelFor(view: NativeInstanceView): string {
    if (view.backend !== "claude" || view.label !== sessionBackendDisplayLabel("claude")) return view.label;
    const record = this.recordOfRow(view.id);
    const remembered = record?.claudeTitle;
    const manager = this.ports.manager();
    if (record === undefined || remembered === undefined || record.backend !== "claude"
      || record.rowId !== view.id || record.workspace !== view.workspace
      || manager?.hasProvedNativeConversation?.(view.id) !== true) {
      return view.label;
    }
    const identity = manager.readNativeConversationIdentity?.(view.id);
    if (identity?.conversationId === undefined || identity.conversationId !== record.nativeConversationId
      || identity.targetId !== record.nativeTargetId || manager.readVerifiedClaudeTitle?.(view.id) !== undefined) {
      return view.label;
    }
    return remembered;
  }

  /** What a listed row's own slot can reopen, and why its last attempt did not complete (#922). */
  recoveryFor(view: NativeInstanceView): RosterRowRecovery | undefined {
    const record = this.recordOfRow(view.id);
    return record === undefined ? undefined : this.rowRecovery(record, view);
  }

  /** Remembered sessions with no manager row that a viewer may ask this host to retry (#922). */
  reopenableWithoutRow(listedSlots: ReadonlySet<string>): readonly (RosterSlot
    & { readonly workspace: string; readonly unavailableReason: string })[] {
    return this.sequence.localRecords().flatMap((record) => {
      const { slotId, workspace, unavailableReason } = record;
      if (listedSlots.has(slotId) || unavailableReason === undefined
        || workspace === undefined || savedIdentity(record) === undefined) return [];
      return [Object.freeze({ ...record, workspace, unavailableReason })];
    });
  }

  /**
   * Whether any slot's recovery facts differ from the last time this was asked.
   * They are this host's own, so a change in them alone reaches inventory watchers
   * only when the host says so.
   */
  recoveryChanged(): boolean {
    const byRow = new Map(this.rows.map((view) => [view.id, view]));
    const facts = JSON.stringify(this.sequence.localRecords().flatMap((record) => {
      const view = record.rowId === undefined ? undefined : byRow.get(record.rowId);
      const fact = view !== undefined ? this.rowRecovery(record, view)
        : record.unavailableReason !== undefined && savedIdentity(record) !== undefined
          ? { action: "retry", reason: record.unavailableReason } : undefined;
      return fact === undefined ? [] : [[record.slotId, view?.id, fact.action, fact.reason]];
    }));
    if (facts === this.announcedRecovery) return false;
    this.announcedRecovery = facts;
    return true;
  }

  // --- Internal decisions ---

  private recordOfRow(rowId: string): RosterRecord | undefined {
    const slotId = this.rowSlots.get(rowId);
    return slotId === undefined ? undefined : this.sequence.getLocal(slotId);
  }

  private rowCard(record: RosterRecord, view: NativeInstanceView): RosterCard {
    if (this.restoredRowUnproved(record, view)) {
      return {
        kind: "unproved",
        view,
        slot: Object.freeze({ ...record }),
        reopenable: savedIdentity(record) !== undefined,
        reason: unprovedRestoreReason(record, view),
      };
    }
    return {
      kind: "session",
      view,
      label: this.labelFor(view),
      // #953: the one row this run's restoration is waiting on, and only while its
      // own launch is still preparing.
      restoreWaiting: record.restoreWaiting === true && view.backend === "claude"
        && view.lifecycle === "starting" && view.hasLiveProcess !== true,
      reopenable: view.lifecycle === "exited" && view.hasLiveProcess === false && savedIdentity(record) !== undefined,
      recoveryProblem: record.recoveryProblem,
    };
  }

  /** Refresh one slot from the row it now holds. */
  private observeRow(record: RosterRecord, view: NativeInstanceView): void {
    record.rowId = view.id;
    record.unavailableReason = undefined;
    // An earlier attempt's reason ends with the session that proves its conversation.
    if (record.recoveryProblem !== undefined && view.hasLiveProcess === true
      && this.rowProvedConversation(view) === true) record.recoveryProblem = undefined;
    // A remembered Claude title belongs to the exact backend and workspace it was
    // recorded under; any change there forgets it (target and UUID are fenced below).
    if (record.claudeTitle !== undefined && (view.backend !== record.backend
      || (view.workspace.length > 0 && view.workspace !== record.workspace))) delete record.claudeTitle;
    if (view.workspace.length > 0) record.workspace = view.workspace;
    // The row's own recorded backend, never a guess: an unrecorded row keeps
    // no backend field, so the persisted roster stays byte-identical for Pi.
    if (view.backend !== undefined) record.backend = view.backend;
    if (isNativeCliBackend(view.backend)) this.syncNativeRestartIdentity(record, view.id);
    const observed = view.nativeSession ?? view.lastNativeSession;
    if (observed !== undefined && observed !== null && isValidNativeSessionId(observed.sessionId)) {
      record.sessionId = observed.sessionId;
      record.persistence = observed.persistence ?? "unknown";
      // A name outside the native display bound is dropped instead of making
      // the whole roster unpublishable.
      if (isValidRosterName(observed.name)) record.name = observed.name;
      else delete record.name;
    }
  }

  /**
   * Refresh one native slot's owner-private restart identity from the manager's
   * own record of its CURRENT row (issue #277). A manager without the accessor,
   * or one that no longer answers for the row, changes nothing, so a remembered
   * identity is never wiped by a missing read. When the row answers without a
   * conversation id, the previously remembered id was positively withdrawn and
   * is forgotten rather than kept stale. Nothing here touches the Pi `sessionId`,
   * name, or persistence fields, and it does not remember a native row label.
   */
  private syncNativeRestartIdentity(record: RosterRecord, rowId: string): void {
    const manager = this.ports.manager();
    if (manager === undefined || typeof manager.readNativeConversationIdentity !== "function") return;
    const identity = manager.readNativeConversationIdentity(rowId);
    if (identity === undefined) return;
    const previousTarget = record.nativeTargetId;
    const previousConversation = record.nativeConversationId;
    if (isNativeCliTargetId(identity.targetId)) record.nativeTargetId = identity.targetId;
    if (identity.claudeAttachLaunchId !== undefined) record.claudeAttachLaunchId = identity.claudeAttachLaunchId;
    if (identity.conversationId !== undefined && isNativeConversationId(identity.conversationId)) {
      record.nativeConversationId = identity.conversationId;
    } else {
      delete record.nativeConversationId;
    }
    this.syncRememberedClaudeTitle(record, rowId, previousTarget, previousConversation);
  }

  /**
   * Keep one Claude slot's private title fallback bound to its exact saved
   * identity. A changed or withdrawn conversation UUID or launch target forgets it,
   * so it is never reused for another conversation; otherwise only a title the
   * manager currently holds as verified for that same proved UUID replaces it. A
   * missing, pending, or nameless provider sample, a startup or Stop title reset,
   * and an exited row all leave the last verified title as it was.
   */
  private syncRememberedClaudeTitle(
    record: RosterRecord,
    rowId: string,
    previousTarget: string | undefined,
    previousConversation: string | undefined,
  ): void {
    if (record.backend !== "claude" || record.nativeConversationId === undefined
      || record.nativeConversationId !== previousConversation || record.nativeTargetId !== previousTarget) {
      delete record.claudeTitle;
    }
    if (record.backend !== "claude") return;
    const verified = this.ports.manager()?.readVerifiedClaudeTitle?.(rowId);
    if (verified !== undefined && verified.conversationId === record.nativeConversationId
      && isValidRosterName(verified.label)) {
      record.claudeTitle = verified.label;
    }
  }

  /**
   * Whether one row created by this run to reopen its slot's conversation settled
   * before its own run proved that conversation (issues #277 and #922). Read at
   * presentation time, never cached: a refused or failed resume whose process is
   * gone is unavailable, while a row still starting, alive, or waiting on the
   * provider's own authentication or trust prompt is never judged here, and a row
   * that proved its conversation and then exited is an ordinary exited row.
   */
  private restoredRowUnproved(record: RosterRecord, view: NativeInstanceView): boolean {
    if (record.restoreAttempted !== true) return false;
    if (view.hasLiveProcess !== false || (view.lifecycle !== "exited" && view.lifecycle !== "error")) return false;
    return this.rowProvedConversation(view) === false;
  }

  /**
   * Whether this row's own run proved the conversation it holds: the provider
   * identity for Claude and Codex, Pi's own authenticated session report for Pi.
   * Undefined when this manager cannot say.
   */
  private rowProvedConversation(view: NativeInstanceView): boolean | undefined {
    if (!isNativeCliBackend(view.backend)) return (view.nativeSession ?? view.lastNativeSession ?? undefined) !== undefined;
    return this.ports.manager()?.hasProvedNativeConversation?.(view.id);
  }

  /** The exact-slot action a settled row offers and why its last attempt did not complete (#922). */
  private rowRecovery(record: RosterRecord, view: NativeInstanceView): RosterRowRecovery | undefined {
    const unproved = this.restoredRowUnproved(record, view);
    if (!unproved && (view.lifecycle !== "exited" || view.hasLiveProcess !== false)) return undefined;
    if (savedIdentity(record) === undefined) return undefined;
    const reason = unproved ? unprovedRestoreReason(record, view) : record.recoveryProblem;
    return { action: unproved ? "retry" : "resume", ...(reason === undefined ? {} : { reason }) };
  }

  /**
   * Whether one remembered local slot has no running session: its row ended, or
   * its conversation could not be restored. A slot still awaiting its restore
   * attempt, or being resumed or retried, is active.
   */
  private slotInactive(record: RosterRecord): boolean {
    if (this.ports.reopening(record.rowId ?? unavailableRowId(record.slotId))) return false;
    if (record.rowId === undefined) return record.unavailableReason !== undefined;
    const view = this.row(record.rowId);
    return view !== undefined && rowEnded(view);
  }

  /**
   * The canonical presentation identity one CURRENT runtime sidebar card names,
   * revalidated against this host's own facts: a current local row (or the
   * bounded unavailable row this host actually draws), or a remote card of the
   * exact current owner run and row that has an unambiguous placement binding.
   * No source index, label, or stale identity is ever accepted.
   */
  private identityOfCard(card: SidebarMainOwnerKey): PresentationIdentity | undefined {
    if (card.kind === "remote") return this.remote.identityFor(card);
    const unavailableSlot = slotIdFromUnavailableRowId(card.id);
    if (unavailableSlot !== undefined) {
      return this.withoutRow(unavailableSlot) ? { kind: "local", slotId: unavailableSlot } : undefined;
    }
    if (!this.selectable(card.id)) return undefined;
    const slotId = this.slotForRow(card.id);
    return this.has(slotId) ? { kind: "local", slotId } : undefined;
  }
}
