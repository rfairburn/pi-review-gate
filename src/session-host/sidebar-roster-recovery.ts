/**
 * The roster's outstanding recovery requests and their replacement fences.
 *
 * At most one local row request can be outstanding across the whole roster, so
 * a held key, a second Enter, or a second click never stacks a second request
 * for the same row or races a retry against a resume. A paired host's recovery
 * is the separate, single remote request. Each settles once, by its own request
 * id, and a retired request settles nothing.
 */
import { offersNativeRowRetry } from "./sidebar-roster-rows";
import type { SidebarItem } from "./sidebar-roster-types";

/**
 * `resume` is the deliberate restart of an exited row; `retry` (#912) is the
 * dedicated recovery of the one exact row Main flagged.
 */
export interface RowRequest {
  readonly requestId: number;
  readonly id: string;
  readonly kind: "resume" | "retry";
}

/** #922: one recovery a paired host was asked for. */
export interface RemoteRecoveryRequest {
  readonly requestId: number;
  readonly hostId: string;
  readonly hostRunId: string;
  readonly rowId: string;
}

export class RosterRecovery {
  private row: RowRequest | undefined;
  /**
   * #912: Main's in-slot replacement fence for the one outstanding Retry. Main
   * may let the old placeholder leave its id for the duration of its create, so
   * the fence covers EVERY roster gap of that one request and dies with it. It
   * never covers an exited-row resume or any other row.
   */
  private retryFenced = false;
  private remote: RemoteRecoveryRequest | undefined;
  /**
   * Exited rows Main is about to remove because their replacement actually
   * started. Each is consumed by the disappearance it announces; explicit
   * removals and ordinary vanished rows are never listed here.
   */
  private readonly replaced = new Set<string>();

  get pendingRow(): RowRequest | undefined {
    return this.row;
  }

  get pendingRemote(): RemoteRecoveryRequest | undefined {
    return this.remote;
  }

  /** A newer choice, such as returning to Main, retires these; a Pi resume survives it. */
  get yieldsToNewerChoice(): boolean {
    return this.row?.kind === "retry" || this.remote !== undefined;
  }

  beginRow(request: RowRequest): void {
    this.row = request;
    this.retryFenced = false;
  }

  beginRemote(request: RemoteRecoveryRequest): void {
    this.remote = request;
  }

  /**
   * Retires both requests and returns the local one, whose own cancel action the
   * caller still owes Main. A paired owner keeps working on a request already
   * sent; only this side's claim to open the row when it settles is gone.
   */
  retire(): RowRequest | undefined {
    const row = this.row;
    this.remote = undefined;
    this.endRow();
    return row;
  }

  retireRemote(): void {
    this.remote = undefined;
  }

  /**
   * Whether the outstanding request outlived its row: a retry needs that exact
   * row still flagged, a resume needs it still a confirmed exit. A fenced Retry
   * is only settled or retired, never outlived.
   */
  outlivedBy(items: readonly SidebarItem[]): boolean {
    const row = this.row;
    return row !== undefined && !this.retryFenced && !items.some((item) => item.id === row.id && isRestartable(row, item));
  }

  /** True while Main's fence explains this row's absence, however often it recurs. */
  fencesGapOf(id: string): boolean {
    return this.retryFenced && this.row?.id === id;
  }

  /** Main announced it will replace this row. Only a listed row can be announced. */
  fence(id: string, listed: boolean): void {
    if (this.row?.kind === "retry" && this.row.id === id) this.retryFenced = true;
    else if (listed) this.replaced.add(id);
  }

  /** The announced replacement did not happen: ordinary rules apply again. */
  unfence(id: string): void {
    this.replaced.delete(id);
    if (this.row?.id === id) this.retryFenced = false;
  }

  /** Spends the announcement of one disappeared row; false when nobody announced it. */
  takeReplaced(id: string): boolean {
    return this.replaced.delete(id);
  }

  /** Forgets announcements whose row already left the roster. */
  pruneReplaced(items: readonly SidebarItem[]): void {
    const listed = new Set(items.map((item) => item.id));
    for (const id of [...this.replaced]) {
      if (!listed.has(id)) this.replaced.delete(id);
    }
  }

  /**
   * Main reports the live replacement of one row. The request is spent whatever
   * the answer; true only when that row is still what the request was made for —
   * or is absent inside its own fenced gap — and the replacement is an actual
   * live child of this host. `highlight` is where the operator stands now: a
   * newer choice always wins over a late settlement.
   */
  settleRow(
    settled: { readonly requestId: number; readonly id: string; readonly replacementId: string },
    items: readonly SidebarItem[],
    highlight: { readonly selectedId: string | undefined; readonly awaitedId: string | undefined },
  ): boolean {
    const row = this.row;
    if (row === undefined || row.requestId !== settled.requestId || row.id !== settled.id) return false;
    const fenced = this.retryFenced;
    this.endRow();
    const inFencedGap = fenced
      && !items.some((item) => item.id === row.id)
      && highlight.selectedId === undefined && highlight.awaitedId === row.id;
    const stillOnRow = highlight.selectedId === row.id
      && items.some((item) => item.id === row.id && isRestartable(row, item));
    return (inFencedGap || stillOnRow) && items.some((item) => item.id === settled.replacementId
      && item.lifecycle === "alive" && item.hasLiveProcess === true);
  }

  /** Ends the local request this id names, if it is still the outstanding one. */
  failRow(requestId: number): RowRequest | undefined {
    const row = this.row;
    if (row === undefined || row.requestId !== requestId) return undefined;
    this.endRow();
    return row;
  }

  /** Ends the paired host's request this id names, if it is still the outstanding one. */
  settleRemote(requestId: number): RemoteRecoveryRequest | undefined {
    const remote = this.remote;
    if (remote === undefined || remote.requestId !== requestId) return undefined;
    this.remote = undefined;
    return remote;
  }

  private endRow(): void {
    this.row = undefined;
    this.retryFenced = false;
  }
}

function isRestartable(request: RowRequest, item: SidebarItem): boolean {
  return request.kind === "retry"
    ? offersNativeRowRetry(item)
    : item.lifecycle === "exited" && item.hasLiveProcess !== true;
}
