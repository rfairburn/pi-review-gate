/**
 * The LOCAL Saved list: the rows Main last listed, and the one listing, open, or
 * deletion this picker still waits for.
 *
 * Every outstanding request is answered by its exact request id at most once. A
 * deletion moves through three separate steps (checked, shown for confirmation,
 * confirmed) and each keeps the frozen row it started from, so no later list can
 * retarget it. Pure state: no drawing, actions, focus, or sidebar import.
 */
import type { SidebarSavedRow } from "./sidebar-saved-types";
import { SAVED_CAPTION_MAX_CODEPOINTS, SAVED_WORKSPACE_MAX_CODEPOINTS } from "./sidebar-saved-view";
import { sanitizeBounded } from "./sidebar-text";

/** The exact row, query, and picker one deletion was requested for. */
export interface LocalSavedDeletion {
  readonly pickerId: number;
  readonly requestId: number;
  readonly id: string;
  readonly file: string;
  readonly revision: number;
}

/** A deletion with the frozen display row its confirmation shows. */
export interface LocalSavedDeleteTarget extends LocalSavedDeletion {
  readonly row: SidebarSavedRow;
}

function sameDeletion(a: LocalSavedDeletion, b: LocalSavedDeletion): boolean {
  return a.requestId === b.requestId && a.pickerId === b.pickerId
    && a.id === b.id && a.file === b.file && a.revision === b.revision;
}

function acceptedRows(rows: readonly SidebarSavedRow[]): SidebarSavedRow[] {
  const accepted: SidebarSavedRow[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.id !== "string" || row.id.length === 0
      || typeof row.file !== "string" || row.file.length === 0
      || typeof row.caption !== "string") continue;
    accepted.push({
      id: row.id,
      file: row.file,
      caption: sanitizeBounded(row.caption, SAVED_CAPTION_MAX_CODEPOINTS),
      ...(typeof row.cwd === "string" && row.cwd.length > 0
        ? { cwd: sanitizeBounded(row.cwd, SAVED_WORKSPACE_MAX_CODEPOINTS) }
        : {}),
    });
  }
  return accepted;
}

export class LocalSavedList {
  private listed: readonly SidebarSavedRow[] = [];
  private issues = 0;
  /** Outstanding listing request (issue 323). */
  private listing: number | undefined;
  /** Deliberate open in flight; releasing it never stops the backend's work. */
  private openingRequest: number | undefined;
  private checking: LocalSavedDeleteTarget | undefined;
  private target: LocalSavedDeleteTarget | undefined;
  private confirmed: LocalSavedDeleteTarget | undefined;

  get rows(): readonly SidebarSavedRow[] {
    return this.listed;
  }

  get issueCount(): number {
    return this.issues;
  }

  get listingRequest(): number | undefined {
    return this.listing;
  }

  get loading(): boolean {
    return this.listing !== undefined;
  }

  get opening(): boolean {
    return this.openingRequest !== undefined;
  }

  /** The frozen row whose confirmation is open. */
  get deleteTarget(): LocalSavedDeleteTarget | undefined {
    return this.target;
  }

  /** An open or any deletion step is outstanding. */
  get busy(): boolean {
    return this.opening || this.checking !== undefined || this.target !== undefined || this.confirmed !== undefined;
  }

  /** Forget the rows and every deletion step. An outstanding listing or open keeps its own fence. */
  clear(): void {
    this.listed = [];
    this.issues = 0;
    this.checking = undefined;
    this.closeDelete();
  }

  // --- Listing. ---

  beginListing(requestId: number): void {
    this.listing = requestId;
  }

  awaitsListing(requestId: number): boolean {
    return this.listing === requestId;
  }

  /** Stop awaiting a failed or cancelled listing. */
  endListing(): void {
    this.listing = undefined;
  }

  acceptListing(rows: readonly SidebarSavedRow[], issueCount: number): void {
    this.listing = undefined;
    this.listed = acceptedRows(rows);
    this.issues = Number.isSafeInteger(issueCount) && issueCount > 0 ? issueCount : 0;
  }

  /** A query's rows replace the listed ones; the catalog's issue count still describes the catalog. */
  acceptSearch(rows: readonly SidebarSavedRow[]): void {
    this.listed = acceptedRows(rows);
  }

  // --- Open. ---

  beginOpen(requestId: number): void {
    this.openingRequest = requestId;
  }

  settleOpen(requestId: number): boolean {
    if (this.openingRequest !== requestId) return false;
    this.openingRequest = undefined;
    return true;
  }

  releaseOpen(): void {
    this.openingRequest = undefined;
  }

  // --- Delete: check, confirmation, confirmed operation. ---

  /** A deletion starts only while nothing else of this list is outstanding. */
  get canStartDelete(): boolean {
    return !this.loading && !this.opening && this.checking === undefined && this.target === undefined;
  }

  beginDeleteCheck(row: SidebarSavedRow, request: Omit<LocalSavedDeletion, "id" | "file">): LocalSavedDeleteTarget {
    this.checking = Object.freeze({ ...request, id: row.id, file: row.file, row: Object.freeze({ ...row }) });
    return this.checking;
  }

  isChecking(request: LocalSavedDeletion): boolean {
    return this.checking !== undefined && sameDeletion(this.checking, request);
  }

  /** Take the check this answer belongs to; each check is answered once. */
  settleDeleteCheck(requestId: number): LocalSavedDeleteTarget | undefined {
    const check = this.checking;
    if (check === undefined || check.requestId !== requestId) return undefined;
    this.checking = undefined;
    return check;
  }

  openDelete(target: LocalSavedDeleteTarget): void {
    this.target = target;
    this.confirmed = undefined;
  }

  confirmDelete(target: LocalSavedDeleteTarget): void {
    this.confirmed = target;
  }

  /** The confirmed deletion still is exactly the one its open confirmation shows. */
  isConfirmed(request: LocalSavedDeletion): boolean {
    return this.target !== undefined && this.confirmed !== undefined
      && sameDeletion(this.target, request) && sameDeletion(this.confirmed, request);
  }

  confirmedDelete(requestId: number): LocalSavedDeleteTarget | undefined {
    return this.confirmed?.requestId === requestId ? this.confirmed : undefined;
  }

  closeDelete(): void {
    this.target = undefined;
    this.confirmed = undefined;
  }
}
