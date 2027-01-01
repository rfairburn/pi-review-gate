/**
 * What a remote Saved picker may act on: the one drawn frame with its written
 * receipt, and the entry operations frozen from it.
 *
 * Authority is tied to a view epoch that only ever increases. A selection,
 * query, result, Host, run, or eviction change advances it, so a frame or an
 * operation from before the change stays powerless even when every value later
 * compares equal again. Retiring authority never cancels work the owner already
 * accepted. Pure state: the picker passes its live facts with every question.
 */
import type { PeerSavedUiAction } from "./peer-ui-protocol";
import type { RemoteSavedResult } from "./sidebar-remote-saved-result";
import type { SidebarSavedPickerPresentation, SidebarSavedRow } from "./sidebar-saved-types";

/** The three remote actions that name one entry and need a written frame. */
export type RemoteSavedEntryIntent = Extract<PeerSavedUiAction, {
  readonly type: "saved-remote-resume" | "saved-remote-delete-prepare" | "saved-remote-delete";
}>;

/** The remote picker as it is now. Everything drawn or frozen must still match it. */
export interface RemoteSavedFacts {
  readonly pickerId: number;
  readonly revision: number;
  readonly selectedIndex: number;
  readonly hostId: string;
  readonly hostLabel: string;
  /** The observed owner run, only while that owner can be asked something. */
  readonly hostRunId: string | undefined;
  readonly deleteExposed: boolean;
  readonly result: RemoteSavedResult;
}

/**
 * One frozen entry operation (Resume, Delete-prepare, or the Delete it confirms):
 * the exact picker, query revision, destination, run, owner handles, the absolute
 * index it was drawn at, the drawn frame token, and the display row the operator
 * saw (text only, never identity).
 */
export interface RemoteSavedOperation {
  readonly pickerId: number;
  readonly requestId: number;
  readonly revision: number;
  readonly hostId: string;
  readonly hostRunId: string;
  readonly catalogId: string;
  readonly resultId: string;
  readonly entryId: string;
  /** Absolute result index of the acted-on entry (a press may name a non-selected drawn row). */
  readonly index: number;
  /** The selection when the operation was frozen; a press never moves it. */
  readonly selectedIndex: number;
  readonly viewEpoch: number;
  readonly renderToken: number;
  readonly row: SidebarSavedRow;
  readonly hostLabel: string;
}

/** The current picker frame candidate; `written` only after Main's own receipt. */
export interface RemoteSavedFrame {
  readonly identity: string;
  readonly presentation: SidebarSavedPickerPresentation;
  written: boolean;
}

/** The handles of one operation as the intent Main transports. */
export function remoteSavedIntentFields(operation: RemoteSavedOperation): Omit<RemoteSavedEntryIntent, "type"> {
  return {
    pickerId: operation.pickerId,
    requestId: operation.requestId,
    revision: operation.revision,
    hostId: operation.hostId,
    hostRunId: operation.hostRunId,
    catalogId: operation.catalogId,
    resultId: operation.resultId,
    entryId: operation.entryId,
    renderToken: operation.renderToken,
  };
}

export class RemoteSavedAuthority {
  private epoch = 0;
  private frame: RemoteSavedFrame | undefined;
  private nextToken = 1;
  /** Deliberate Resume in flight; late results are fenced by the exact request. */
  private resume: RemoteSavedOperation | undefined;
  /** Delete prepare awaiting the owner's answer (never a confirmation). */
  private prepare: RemoteSavedOperation | undefined;
  /** Frozen Delete target while its confirmation is open. */
  private target: RemoteSavedOperation | undefined;
  /** The confirmed Delete that was emitted and still awaits its outcome. */
  private confirmed: RemoteSavedOperation | undefined;

  get resuming(): boolean {
    return this.resume !== undefined;
  }

  get preparing(): boolean {
    return this.prepare !== undefined;
  }

  get deleteTarget(): RemoteSavedOperation | undefined {
    return this.target;
  }

  get deleting(): boolean {
    return this.confirmed !== undefined;
  }

  get busy(): boolean {
    return this.resuming || this.preparing || this.target !== undefined || this.deleting;
  }

  /**
   * The view changed for good: the drawn frame and every frozen operation lose
   * their UI authority, and an unanswered Delete prepare is dropped. A pending
   * Resume keeps only its duplicate fence, so its late reply selects nothing.
   */
  retireView(): void {
    this.epoch += 1;
    this.frame = undefined;
    this.prepare = undefined;
  }

  /** Release every UI ownership; accepted owner work is never cancelled. */
  reset(): void {
    this.resume = undefined;
    this.closeDelete();
    this.retireView();
  }

  // --- The drawn frame and its receipt. ---

  /** Start a render with no current frame; the previous one is handed back for an identical redraw. */
  beginFrame(): RemoteSavedFrame | undefined {
    const previous = this.frame;
    this.frame = undefined;
    return previous;
  }

  forgetFrame(): void {
    this.frame = undefined;
  }

  /**
   * Record one complete drawn frame. An identical redraw keeps the previous
   * frame, so an ordinary repaint never revokes an earned receipt; anything else
   * mints a new token that starts unwritten.
   */
  drawFrame(
    drawn: Omit<SidebarSavedPickerPresentation, "renderToken" | "viewEpoch">,
    previous: RemoteSavedFrame | undefined,
  ): number {
    const identity = JSON.stringify([
      this.epoch, drawn.pickerId, drawn.revision, drawn.hostId, drawn.hostRunId, drawn.catalogId, drawn.resultId,
      drawn.total, drawn.selectedIndex, drawn.selectedEntryId ?? null, drawn.deleteExposed, drawn.cols, drawn.rows,
      drawn.drawn.map((row) => [row.paneRow, row.index, row.entryId]),
    ]);
    this.frame = previous !== undefined && previous.identity === identity ? previous : {
      identity,
      presentation: Object.freeze({
        ...drawn, renderToken: this.nextToken++, viewEpoch: this.epoch, drawn: Object.freeze(drawn.drawn),
      }),
      written: false,
    };
    return this.frame.presentation.renderToken;
  }

  /** Drop the drawn frame once a row it drew was evicted; refetched rows never revive it. */
  dropEvictedFrame(result: RemoteSavedResult): boolean {
    if (this.frame === undefined || this.rowsRetained(this.frame, result)) return false;
    this.frame = undefined;
    return true;
  }

  /** The drawn frame, only while it still describes the picker exactly. */
  currentFrame(facts: RemoteSavedFacts | undefined, renderToken?: number): RemoteSavedFrame | undefined {
    const frame = this.frame;
    if (frame === undefined || facts === undefined
      || (renderToken !== undefined && frame.presentation.renderToken !== renderToken)) return undefined;
    const { presentation } = frame;
    const { catalog, result, loading } = facts.result;
    if (presentation.viewEpoch !== this.epoch
      || presentation.pickerId !== facts.pickerId || presentation.revision !== facts.revision
      || presentation.hostId !== facts.hostId || presentation.hostRunId !== facts.hostRunId
      || presentation.deleteExposed !== facts.deleteExposed
      || presentation.selectedIndex !== facts.selectedIndex) return undefined;
    if (loading || catalog === undefined || result === undefined
      || catalog.hostRunId !== presentation.hostRunId || catalog.catalogId !== presentation.catalogId
      || result.resultId !== presentation.resultId || result.total !== presentation.total) return undefined;
    return this.rowsRetained(frame, facts.result) ? frame : undefined;
  }

  /** The same frame, only after Main reported it as actually written. */
  writtenFrame(facts: RemoteSavedFacts | undefined, renderToken?: number): RemoteSavedFrame | undefined {
    const frame = this.currentFrame(facts, renderToken);
    return frame?.written === true ? frame : undefined;
  }

  settleFrame(facts: RemoteSavedFacts | undefined, renderToken: number): boolean {
    const frame = this.currentFrame(facts, renderToken);
    if (frame === undefined) return false;
    frame.written = true;
    return true;
  }

  // --- Operations frozen from a written frame. ---

  /**
   * Freeze one entry of the written frame: its selected row (keyboard) or another
   * row it drew (a press). `loading` is a placeholder, never actionable; a request
   * id is consumed only when an operation is actually frozen.
   */
  freeze(
    index: number,
    facts: RemoteSavedFacts,
    nextRequestId: () => number,
  ): RemoteSavedOperation | "loading" | "unwritten" {
    const cached = facts.result.rowAt(index);
    if (cached === undefined) return "loading";
    const frame = this.writtenFrame(facts);
    if (frame === undefined) return "unwritten";
    const { presentation } = frame;
    const drawn = presentation.drawn.find((row) => row.index === index);
    if (drawn === undefined || drawn.entryId !== cached.entryId) return "loading";
    return Object.freeze({
      pickerId: presentation.pickerId,
      requestId: nextRequestId(),
      revision: presentation.revision,
      hostId: presentation.hostId,
      hostRunId: presentation.hostRunId,
      catalogId: presentation.catalogId,
      resultId: presentation.resultId,
      entryId: cached.entryId,
      index,
      selectedIndex: facts.selectedIndex,
      viewEpoch: this.epoch,
      renderToken: presentation.renderToken,
      row: cached.row,
      hostLabel: facts.hostLabel,
    });
  }

  /** Nothing the operation was frozen under has changed since, even if it later changed back. */
  owns(operation: RemoteSavedOperation, facts: RemoteSavedFacts | undefined): boolean {
    if (facts === undefined || operation.viewEpoch !== this.epoch) return false;
    const { catalog, result } = facts.result;
    return facts.hostId === operation.hostId && facts.hostRunId === operation.hostRunId
      && facts.pickerId === operation.pickerId && facts.revision === operation.revision
      && facts.selectedIndex === operation.selectedIndex
      && catalog?.hostRunId === operation.hostRunId && catalog.catalogId === operation.catalogId
      && result?.resultId === operation.resultId
      && facts.result.rowAt(operation.index)?.entryId === operation.entryId;
  }

  /** The pending operation this exact intent was emitted from. */
  pending(intent: RemoteSavedEntryIntent): RemoteSavedOperation | undefined {
    const operation = intent.type === "saved-remote-resume" ? this.resume
      : intent.type === "saved-remote-delete-prepare" ? this.prepare : this.confirmed;
    return operation !== undefined && operation.requestId === intent.requestId
      && operation.pickerId === intent.pickerId && operation.revision === intent.revision
      && operation.hostId === intent.hostId && operation.hostRunId === intent.hostRunId
      && operation.catalogId === intent.catalogId && operation.resultId === intent.resultId
      && operation.entryId === intent.entryId && operation.renderToken === intent.renderToken
      ? operation : undefined;
  }

  beginResume(operation: RemoteSavedOperation): void {
    this.resume = operation;
  }

  settleResume(requestId: number): RemoteSavedOperation | undefined {
    const operation = this.resume;
    if (operation?.requestId !== requestId) return undefined;
    this.resume = undefined;
    return operation;
  }

  beginPrepare(operation: RemoteSavedOperation): void {
    this.prepare = operation;
  }

  settlePrepare(requestId: number): RemoteSavedOperation | undefined {
    const operation = this.prepare;
    if (operation?.requestId !== requestId) return undefined;
    this.prepare = undefined;
    return operation;
  }

  openDelete(target: RemoteSavedOperation): void {
    this.target = target;
    this.confirmed = undefined;
  }

  /** The frozen target plus its own request id and written dialog token: the one confirmed Delete. */
  confirmDelete(target: RemoteSavedOperation, requestId: number, renderToken: number): RemoteSavedOperation {
    const operation = Object.freeze({ ...target, requestId, renderToken });
    this.confirmed = operation;
    return operation;
  }

  confirmedDelete(requestId: number): RemoteSavedOperation | undefined {
    return this.confirmed?.requestId === requestId ? this.confirmed : undefined;
  }

  /** Every frozen fact of the confirmed Delete except its request and token is still the target's. */
  confirms(operation: RemoteSavedOperation): boolean {
    const target = this.target;
    return target !== undefined && target.pickerId === operation.pickerId && target.revision === operation.revision
      && target.hostId === operation.hostId && target.hostRunId === operation.hostRunId
      && target.catalogId === operation.catalogId && target.resultId === operation.resultId
      && target.entryId === operation.entryId && target.index === operation.index
      && target.selectedIndex === operation.selectedIndex && target.viewEpoch === operation.viewEpoch;
  }

  closeDelete(): void {
    this.target = undefined;
    this.confirmed = undefined;
  }

  private rowsRetained(frame: RemoteSavedFrame, result: RemoteSavedResult): boolean {
    return frame.presentation.drawn.every((drawn) => result.rowAt(drawn.index)?.entryId === drawn.entryId);
  }
}
