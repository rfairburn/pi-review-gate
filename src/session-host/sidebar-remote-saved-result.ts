/**
 * One remote owner's Saved result as bounded windows: the bound owner catalog,
 * its current result, the retained rows, and every read still awaited.
 *
 * This module decides whether a query lists or searches, which window a view
 * needs next, which windows to keep, and whether a reply may be used at all. It
 * sends nothing and knows no pane: the picker passes the view it draws and the
 * owner run it observes, and turns each returned read into one request. Nothing
 * accumulates a whole catalog, a history, or another host's rows.
 */
import { isOwnerSavedWindowFacts, type OwnerSavedEntry } from "./network/peer-saved";
import type { SidebarRemoteSavedWindowFacts, SidebarSavedRow } from "./sidebar-saved-types";
import { SAVED_CAPTION_MAX_CODEPOINTS, SAVED_WORKSPACE_MAX_CODEPOINTS, savedVisibleTop } from "./sidebar-saved-view";
import { sanitizeBounded } from "./sidebar-text";

/**
 * Window sizing reuses the EXISTING metadata-lane bounds instead of inventing a
 * business limit: a request asks for at least one lane page (`maxRowsPerPage`,
 * 32) and at most one transfer's row bound (`maxSnapshotRows`, 4096), otherwise
 * the drawn list height. The owner may still return a shorter honest prefix when
 * its byte budget is reached.
 */
export const REMOTE_SAVED_PAGE_ROWS = 32;
const REMOTE_SAVED_MAX_WINDOW_ROWS = 4096;
/** At most the current window and its neighbours are retained (no catalog accumulation). */
const REMOTE_SAVED_MAX_WINDOWS = 3;

/** One cached owner row: its opaque entry handle plus the exact display row. */
export interface RemoteSavedRow {
  readonly entryId: string;
  readonly row: SidebarSavedRow;
}

/** One bounded contiguous window of ONE owner result, at its absolute offset. */
interface RemoteSavedWindow {
  readonly offset: number;
  readonly rows: readonly RemoteSavedRow[];
}

/** The list window the picker draws, in absolute result indexes. */
export interface RemoteSavedListView {
  readonly selectedIndex: number;
  readonly listTop: number;
  readonly listRows: number;
}

interface RemoteSavedReadBase {
  readonly requestId: number;
  readonly revision: number;
  readonly hostRunId: string;
  readonly offset: number;
  readonly count: number;
}

/** One read this result asked for and still awaits. */
export type RemoteSavedRead = RemoteSavedReadBase & (
  | { readonly kind: "list" }
  | { readonly kind: "search"; readonly catalogId: string }
  | { readonly kind: "window"; readonly catalogId: string; readonly resultId: string }
);

/** What one reply did. Only an accepted reply changed any row. */
export type RemoteSavedReply =
  /** Not an awaited read of this query revision; nothing changed. */
  | { readonly kind: "unknown" }
  /** The read is answered, but its reply was unusable or no longer applies. */
  | { readonly kind: "refused"; readonly reason: "malformed" | "other-run" | "superseded" }
  | {
      readonly kind: "accepted";
      /** A new owner result replaced the previous one, even if the owner reused its handles. */
      readonly replaced: boolean;
      /** The selection, clamped when a new result is shorter. */
      readonly selectedIndex: number;
      /** The selected row was retained before this reply and is not any more. */
      readonly selectionLost: boolean;
      readonly rows: number;
    };

/**
 * The common picker row for one owner entry, copied by the rule a local row
 * uses: id and file exactly (display identity only, never resolved or opened),
 * caption and workspace bounded, an empty `cwd` left out as unavailable. Unlike
 * a local catalog copy no entry is ever dropped, because a window is positional.
 */
function displayRow(entry: OwnerSavedEntry): SidebarSavedRow {
  return {
    id: entry.sessionId,
    file: entry.file,
    caption: sanitizeBounded(entry.caption, SAVED_CAPTION_MAX_CODEPOINTS),
    ...(entry.cwd.length > 0 ? { cwd: sanitizeBounded(entry.cwd, SAVED_WORKSPACE_MAX_CODEPOINTS) } : {}),
  };
}

/** Window request size: the drawn list height within the lane's existing bounds. */
function windowCount(listRows: number): number {
  return Math.min(REMOTE_SAVED_MAX_WINDOW_ROWS, Math.max(REMOTE_SAVED_PAGE_ROWS, listRows));
}

export class RemoteSavedResult {
  /** Owner run the bound catalog (and any outstanding result read) belongs to. */
  private boundCatalog: { readonly hostRunId: string; readonly catalogId: string } | undefined;
  private current: {
    readonly resultId: string;
    readonly total: number;
    readonly issueCount: number;
  } | undefined;
  private windows: readonly RemoteSavedWindow[] = [];
  /** Outstanding list/search that defines the next result (newest only). */
  private resultRead: RemoteSavedRead | undefined;
  /** Outstanding window reads of the current result (bounded, newest last). */
  private windowReads: readonly RemoteSavedRead[] = [];

  get catalog(): { readonly hostRunId: string; readonly catalogId: string } | undefined {
    return this.boundCatalog;
  }

  get result(): { readonly resultId: string; readonly total: number; readonly issueCount: number } | undefined {
    return this.current;
  }

  /** A list or search is outstanding, so no result is current. */
  get loading(): boolean {
    return this.resultRead !== undefined;
  }

  /** The owner run everything here belongs to, once anything was asked. */
  get boundRun(): string | undefined {
    return this.boundCatalog?.hostRunId ?? this.resultRead?.hostRunId;
  }

  get retained(): readonly { readonly offset: number; readonly length: number }[] {
    return Object.freeze(this.windows.map((window) => Object.freeze({
      offset: window.offset,
      length: window.rows.length,
    })));
  }

  get awaited(): readonly number[] {
    return Object.freeze([
      ...(this.resultRead === undefined ? [] : [this.resultRead.requestId]),
      ...this.windowReads.map((read) => read.requestId),
    ]);
  }

  /** One cached owner row at an absolute result index, or undefined (loading). */
  rowAt(index: number): RemoteSavedRow | undefined {
    for (const window of this.windows) {
      const relative = index - window.offset;
      if (relative >= 0 && relative < window.rows.length) return window.rows[relative];
    }
    return undefined;
  }

  /** Forget the result, its rows, and every awaited read; the bound catalog can still be searched. */
  dropResult(): void {
    this.current = undefined;
    this.windows = [];
    this.windowReads = [];
    this.resultRead = undefined;
  }

  /** Forget everything bound to the old owner run. */
  unbind(): void {
    this.boundCatalog = undefined;
    this.dropResult();
  }

  /**
   * Ask for a new result: a search inside the bound catalog of the same run,
   * otherwise (or with `relist`) a fresh listing. The newest read is the first
   * submission of THAT query, never a retry of an earlier one.
   */
  restart(request: {
    readonly requestId: number;
    readonly revision: number;
    readonly hostRunId: string;
    readonly listRows: number;
    readonly relist: boolean;
  }): RemoteSavedRead {
    this.dropResult();
    const { requestId, revision, hostRunId } = request;
    const catalog = !request.relist && this.boundCatalog?.hostRunId === hostRunId ? this.boundCatalog : undefined;
    if (catalog === undefined) this.boundCatalog = undefined;
    const base = { requestId, revision, hostRunId, offset: 0, count: windowCount(request.listRows) };
    const read: RemoteSavedRead = Object.freeze(catalog === undefined
      ? { ...base, kind: "list" as const }
      : { ...base, kind: "search" as const, catalogId: catalog.catalogId });
    this.resultRead = read;
    return read;
  }

  /**
   * Make the selected row (first) and the drawn rows reachable through at most
   * one new window. The window is aligned to the request size; if that aligned
   * start is already cached (an earlier honest prefix was shorter), the read
   * starts AT the wanted index, so a short prefix can never repeat the same
   * window forever. Drawn-row reads never evict a window on screen and never
   * stack, so the follow-up chain is bounded; the selection is always reachable.
   * `nextRequestId` is consumed only when a window is actually needed.
   */
  cover(request: {
    readonly view: RemoteSavedListView;
    readonly revision: number;
    readonly hostRunId: string;
    readonly nextRequestId: () => number;
  }): Extract<RemoteSavedRead, { readonly kind: "window" }> | undefined {
    const { view, revision, hostRunId } = request;
    const result = this.current;
    const catalog = this.boundCatalog;
    if (result === undefined || catalog === undefined || this.resultRead !== undefined || result.total === 0
      || hostRunId !== catalog.hostRunId) return undefined;
    const target = this.missingIndex(view, result.total);
    if (target === undefined) return undefined;
    const count = windowCount(view.listRows);
    const aligned = Math.floor(target / count) * count;
    const offset = this.rowAt(aligned) === undefined ? aligned : target;
    if (this.windowReads.some((read) => read.offset === offset)) return undefined;
    const read = Object.freeze({
      requestId: request.nextRequestId(),
      kind: "window" as const,
      revision,
      hostRunId,
      catalogId: catalog.catalogId,
      resultId: result.resultId,
      offset,
      count,
    });
    this.windowReads = [...this.windowReads, read].slice(-REMOTE_SAVED_MAX_WINDOWS);
    return read;
  }

  /**
   * Use one reply for the EXACT awaited read it answers. The read is answered
   * either way, so a refused reply is never awaited again. `hostRunId` is the
   * run of the chosen owner while it can still be asked, or undefined.
   */
  accept(
    requestId: number,
    reply: unknown,
    request: {
      readonly revision: number;
      readonly hostRunId: string | undefined;
      readonly view: RemoteSavedListView;
    },
  ): RemoteSavedReply {
    const read = this.find(requestId);
    if (read === undefined || read.revision !== request.revision) return { kind: "unknown" };
    this.forget(read);
    if (!isOwnerSavedWindowFacts(reply) || reply.kind !== "window"
      || reply.entries.length > REMOTE_SAVED_MAX_WINDOW_ROWS) return { kind: "refused", reason: "malformed" };
    if (reply.hostRunId !== read.hostRunId) return { kind: "refused", reason: "other-run" };
    if (request.hostRunId !== read.hostRunId || !this.stillAnswers(read, reply)) {
      return { kind: "refused", reason: "superseded" };
    }
    const replaced = read.kind !== "window";
    let { selectedIndex } = request.view;
    if (replaced) {
      this.boundCatalog = Object.freeze({ hostRunId: reply.hostRunId, catalogId: reply.catalogId });
      this.current = Object.freeze({ resultId: reply.resultId, total: reply.total, issueCount: reply.issueCount });
      this.windows = [];
      this.windowReads = [];
      // The absolute selection is kept and only clamped when the result is shorter.
      if (selectedIndex >= reply.total) selectedIndex = Math.max(0, reply.total - 1);
    }
    const rows = reply.entries.map((entry) => Object.freeze({
      entryId: entry.entryId,
      row: Object.freeze(displayRow(entry)),
    }));
    const selectedBefore = this.rowAt(selectedIndex)?.entryId;
    if (rows.length > 0) this.retain({ offset: reply.offset, rows }, { ...request.view, selectedIndex });
    return {
      kind: "accepted",
      replaced,
      selectedIndex,
      selectionLost: selectedBefore !== undefined && this.rowAt(selectedIndex)?.entryId !== selectedBefore,
      rows: rows.length,
    };
  }

  /** Forget one failed or never-sent read, so its range can be asked for again. */
  retire(requestId: number): boolean {
    const read = this.find(requestId);
    if (read === undefined) return false;
    this.forget(read);
    return true;
  }

  private find(requestId: number): RemoteSavedRead | undefined {
    return this.resultRead?.requestId === requestId
      ? this.resultRead
      : this.windowReads.find((read) => read.requestId === requestId);
  }

  private forget(read: RemoteSavedRead): void {
    if (this.resultRead === read) this.resultRead = undefined;
    else this.windowReads = this.windowReads.filter((candidate) => candidate !== read);
  }

  /** A search must stay in its catalog, and a window in its exact catalog, result, and total. */
  private stillAnswers(read: RemoteSavedRead, reply: SidebarRemoteSavedWindowFacts): boolean {
    if (read.kind === "list") return true;
    if (read.kind === "search") return reply.catalogId === read.catalogId;
    const catalog = this.boundCatalog;
    const result = this.current;
    return catalog !== undefined && result !== undefined
      && catalog.catalogId === read.catalogId && result.resultId === read.resultId
      && reply.catalogId === catalog.catalogId && reply.resultId === result.resultId
      && reply.total === result.total;
  }

  /** The uncached row to ask for next: the selection, or else a drawn row that may displace a window. */
  private missingIndex(view: RemoteSavedListView, total: number): number | undefined {
    const selected = Math.min(view.selectedIndex, total - 1);
    if (this.rowAt(selected) === undefined) return selected;
    // Drawn-row follow-ups may only displace an OFF-screen window, so the chain
    // ends once every retained window is on screen: it is bounded.
    if (this.windowReads.length > 0 || (this.windows.length >= REMOTE_SAVED_MAX_WINDOWS
      && this.windows.every((window) => this.drawn(window, view)))) return undefined;
    const { first, end } = this.visibleRange(view);
    for (let index = first; index < end; index += 1) {
      if (this.rowAt(index) === undefined) return index;
    }
    return undefined;
  }

  /**
   * The rows the next render will draw: the drawn height from the scroll top that
   * always contains the selection, so a selection that moved since the last
   * render is never treated as off screen.
   */
  private visibleRange(view: RemoteSavedListView): { readonly first: number; readonly end: number } {
    const total = this.current?.total ?? 0;
    const listRows = Math.max(1, view.listRows);
    const first = savedVisibleTop(view.listTop, view.selectedIndex, listRows, total);
    return { first, end: Math.min(total, first + listRows) };
  }

  private drawn(window: RemoteSavedWindow, view: RemoteSavedListView): boolean {
    const { first, end } = this.visibleRange(view);
    return window.offset < end && window.offset + window.rows.length > first;
  }

  /**
   * Keep the newest window plus at most two others: windows on screen first, then
   * those nearest the selection. A window at the same offset, or one the newest
   * window fully covers, is dropped. Nothing is allocated from the owner's total.
   */
  private retain(window: RemoteSavedWindow, view: RemoteSavedListView): void {
    const end = window.offset + window.rows.length;
    const distance = (candidate: RemoteSavedWindow): number => {
      const last = candidate.offset + candidate.rows.length - 1;
      if (view.selectedIndex < candidate.offset) return candidate.offset - view.selectedIndex;
      return view.selectedIndex > last ? view.selectedIndex - last : 0;
    };
    const rank = (candidate: RemoteSavedWindow): number => (this.drawn(candidate, view) ? 0 : 1);
    const others = this.windows
      .filter((candidate) => candidate.offset !== window.offset
        && !(candidate.offset >= window.offset && candidate.offset + candidate.rows.length <= end))
      .sort((left, right) => rank(left) - rank(right) || distance(left) - distance(right));
    this.windows = [window, ...others.slice(0, REMOTE_SAVED_MAX_WINDOWS - 1)];
  }
}
