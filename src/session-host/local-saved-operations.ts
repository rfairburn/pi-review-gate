/**
 * The LOCAL Saved backend of one Main: the branded catalog the open picker was
 * answered from, and the lifetime of every listing, open, and deletion asked of
 * it.
 *
 * The Sidebar owns what the picker shows (query, revision, selection, rows, and
 * which request it still awaits); this owner reads that live and never copies it.
 * It alone decides which catalog may authorize a search, an open, or a deletion.
 * Startup restore, slot recovery, row resume, and every remote Saved route list
 * their own catalogs and never reach this one.
 */
import {
  SAVED_ALREADY_OPEN_NOTICE,
  savedDeletionNotice,
  savedDeletionRefusalNotice,
  savedRefusalNotice,
} from "./local-saved-notices";
import { isDuplicateOwnedLaunchFailure, type OwningHostService } from "./owning-host-service";
import type { SavedSessionDeletionOptions, SavedSessionDeletionResult } from "./saved-deletion";
import {
  isSavedSessionCatalog,
  searchSavedSessions,
  type SavedSessionCatalog,
  type SavedSessionRow,
} from "./saved-sessions";
import type { SidebarController } from "./sidebar";
import type { SidebarLocalSavedAction, SidebarSavedRow } from "./sidebar-saved-types";

const SAVED_UNAVAILABLE = "Saved conversations are unavailable in this host";

/** The picker facts and completions this owner needs; nothing else of the Sidebar. */
export type LocalSavedPicker = Pick<
  SidebarController,
  | "savedPickerRequestId"
  | "savedQuery"
  | "savedQueryRevisionNumber"
  | "completeSavedList"
  | "failSavedList"
  | "completeSavedSearch"
  | "completeSavedOpen"
  | "failSavedOpen"
  | "isSavedDeletePreparationCurrent"
  | "completeSavedDeleteCheck"
  | "isSavedDeleteConfirmationCurrent"
  | "completeSavedDelete"
>;

/** The native inputs one local listing is made from. */
export interface LocalSavedCatalogInputs {
  readonly agentDir: string;
  readonly piExecutable: string;
  readonly expectedPiVersion: string;
}

/** What this host can do with saved conversations. */
export interface LocalSavedHost {
  /** Identity of the one live session manager. It is only compared, never used. */
  readonly owner: () => object | undefined;
  /** Undefined while the resolved Pi or its agent directory is unknown. */
  readonly catalogInputs: () => LocalSavedCatalogInputs | undefined;
  readonly listCatalog: (inputs: LocalSavedCatalogInputs & { readonly signal: AbortSignal }) => Promise<SavedSessionCatalog>;
  readonly sessions: Pick<
    OwningHostService,
    "admitSavedConversation" | "startSession" | "validateSavedConversationDeletion"
  >;
  readonly deleteFile: (file: string, options: SavedSessionDeletionOptions) => SavedSessionDeletionResult;
}

/** The drawn-frame proof and the named effects a Saved transition has on Main. */
export interface LocalSavedFrame {
  /** The delete confirmation the operator answered is the one actually on screen. */
  readonly provesDelete: () => boolean;
  readonly revokeDelete: () => void;
  readonly invalidatePointer: () => void;
  readonly redraw: () => void;
  readonly relayout: () => void;
  readonly syncRoster: () => void;
}

/** Main's own run state, read live at each decision. */
export interface LocalSavedLifecycle {
  readonly shutdownRequested: () => boolean;
  /** Sessions may be started: startup restore has settled. */
  readonly negotiated: () => boolean;
}

export interface LocalSavedPorts {
  readonly picker: () => LocalSavedPicker | undefined;
  readonly host: LocalSavedHost;
  readonly frame: LocalSavedFrame;
  readonly lifecycle: LocalSavedLifecycle;
  /** Main's one wording for a session that could not be started. */
  readonly startFailureNotice: string;
}

export interface LocalSavedOperations {
  handle(action: SidebarLocalSavedAction): void;
  /** Launch, in request order, the opens that arrived before sessions could start. */
  launchDeferredOpens(): void;
  /** Opens whose child start has not settled. Shutdown awaits them; nothing cancels them. */
  pendingOpens(): readonly Promise<void>[];
  /** First teardown step: from here no catalog can authorize an open or a deletion. */
  revokeCatalog(): void;
  /** Forget the opens that never launched and abort every outstanding listing. */
  dispose(): void;
}

/** The one catalog an open picker accepted, and the listing that produced it. */
interface CatalogBinding {
  readonly pickerId: number;
  readonly requestId: number;
  readonly catalog: SavedSessionCatalog;
}

type OpenTarget = Omit<Extract<SidebarLocalSavedAction, { type: "saved-open" }>, "type" | "requestId">;
type DeleteRequest = Extract<SidebarLocalSavedAction, { type: "saved-delete-prepare" | "saved-delete" }>;

/** Copy catalog rows into the picker's closed display DTO, preserving order. */
function displayRows(rows: readonly SavedSessionRow[]): SidebarSavedRow[] {
  return rows.map((row) => ({ id: row.id, file: row.file, caption: row.caption, cwd: row.cwd }));
}

/** The exact catalog row, only while the picker's current query still lists it. */
function queriedRow(
  catalog: SavedSessionCatalog,
  picker: LocalSavedPicker,
  id: string,
  file: string,
): SavedSessionRow | undefined {
  const row = catalog.rows.find((candidate) => candidate.id === id && candidate.file === file);
  return row !== undefined && searchSavedSessions(catalog, picker.savedQuery).includes(row) ? row : undefined;
}

/** Build the single local Saved owner for one Main invocation. */
export function createLocalSavedOperations(ports: LocalSavedPorts): LocalSavedOperations {
  const { host, frame, lifecycle } = ports;

  /** Absent from the moment a listing starts until the picker accepts its result. */
  let binding: CatalogBinding | undefined;
  const listings = new Map<number, AbortController>();
  const openTasks = new Set<Promise<void>>();
  const deferredOpens = new Map<number, OpenTarget>();

  function bindingOf(pickerId: number | undefined): CatalogBinding | undefined {
    return binding !== undefined && binding.pickerId === pickerId ? binding : undefined;
  }

  /** The picker's bound catalog, only when this process's own listing minted it. */
  function mintedBindingOf(pickerId: number): CatalogBinding | undefined {
    const bound = bindingOf(pickerId);
    return bound !== undefined && isSavedSessionCatalog(bound.catalog) ? bound : undefined;
  }

  function revokeCatalog(): void {
    binding = undefined;
  }

  function abortListings(): void {
    for (const controller of listings.values()) {
      try { controller.abort(); } catch { /* abort is best-effort */ }
    }
    listings.clear();
  }

  // --- Listing. ---

  /** List or refresh one open picker, retaining only its newest catalog. */
  function list(requestId: number, pickerId: number): void {
    const owner = host.owner();
    const picker = ports.picker();
    const inputs = host.catalogInputs();
    if (picker === undefined || lifecycle.shutdownRequested()) return;
    frame.revokeDelete();
    if (owner === undefined || inputs === undefined) {
      picker.failSavedList(requestId, SAVED_UNAVAILABLE);
      frame.redraw();
      return;
    }

    abortListings();
    revokeCatalog();
    frame.invalidatePointer();

    const controller = new AbortController();
    listings.set(requestId, controller);
    let listing: Promise<SavedSessionCatalog>;
    try {
      listing = host.listCatalog({ ...inputs, signal: controller.signal });
    } catch (error) {
      listing = Promise.reject(error);
    }
    const superseded = (): boolean => controller.signal.aborted || lifecycle.shutdownRequested()
      || host.owner() !== owner || ports.picker() !== picker || picker.savedPickerRequestId !== pickerId;
    void Promise.resolve(listing).then(
      (catalog) => {
        listings.delete(requestId);
        if (superseded()) return;
        const rows = displayRows(searchSavedSessions(catalog, picker.savedQuery));
        if (picker.completeSavedList(requestId, rows, catalog.issueCount, pickerId)) {
          binding = Object.freeze({ pickerId, requestId, catalog });
          frame.invalidatePointer();
        }
        frame.redraw();
      },
      () => {
        listings.delete(requestId);
        if (superseded()) return;
        picker.failSavedList(requestId, SAVED_UNAVAILABLE);
        frame.invalidatePointer();
        frame.redraw();
      },
    );
  }

  function cancelListing(requestId: number): void {
    const controller = listings.get(requestId);
    if (controller === undefined) return;
    listings.delete(requestId);
    try { controller.abort(); } catch { /* abort is best-effort */ }
  }

  /** Answer one query revision from the bound catalog. It never lists again. */
  function search(pickerId: number, revision: number, query: string): void {
    const picker = ports.picker();
    if (picker === undefined || picker.savedPickerRequestId !== pickerId
      || revision !== picker.savedQueryRevisionNumber || query !== picker.savedQuery) return;
    const bound = mintedBindingOf(pickerId);
    if (bound === undefined) return;
    frame.revokeDelete();
    const rows = displayRows(searchSavedSessions(bound.catalog, query));
    frame.invalidatePointer();
    picker.completeSavedSearch(pickerId, revision, rows);
    frame.redraw();
  }

  /** The picker closed. Its catalog and listings end; an admitted open does not. */
  function dismiss(pickerId: number): void {
    if (ports.picker()?.savedPickerRequestId !== pickerId) return;
    frame.revokeDelete();
    if (bindingOf(pickerId) !== undefined) revokeCatalog();
    abortListings();
    frame.invalidatePointer();
  }

  // --- Open. ---

  /**
   * Deliberate saved-conversation open (issue 323): revalidate the exact
   * catalog row against the live file and known-owned duplicates, then start
   * a NEW independently owned child with the exact branded per-child
   * --session admission. The active session is never touched; a successful
   * open activates the restored child as the Main input owner (the sidebar
   * emits select), with the pane's visibility unchanged.
   */
  function launchOpen(requestId: number, target: OpenTarget): void {
    const picker = ports.picker();
    if (host.owner() === undefined || picker === undefined || lifecycle.shutdownRequested()) return;
    const bound = bindingOf(picker.savedPickerRequestId);
    const row = bound === undefined ? undefined : queriedRow(bound.catalog, picker, target.sessionId, target.file);
    if (bound === undefined || row === undefined) {
      picker.failSavedOpen(requestId, "That saved conversation is no longer available; reopen the list");
      frame.redraw();
      return;
    }
    const admission = host.sessions.admitSavedConversation(bound.catalog, row);
    if (admission.status === "refused") {
      picker.failSavedOpen(requestId, savedRefusalNotice(admission.reason));
      frame.redraw();
      return;
    }
    const receipt = admission.admission;
    let task!: Promise<void>;
    task = (async () => {
      try {
        // The exact saved header cwd determines the workspace; the manager
        // refuses any conflicting explicit workspace and fences duplicates.
        const outcome = await host.sessions.startSession({ workspace: receipt.workspace, savedSession: receipt });
        // The child outlives its picker, so its result goes to the live one.
        const current = ports.picker();
        if (outcome.status === "unavailable" || lifecycle.shutdownRequested() || current === undefined) return;
        if (outcome.status === "failed" || outcome.status === "duplicate") {
          current.failSavedOpen(requestId,
            outcome.status === "duplicate" ? SAVED_ALREADY_OPEN_NOTICE : ports.startFailureNotice);
          frame.redraw();
          return;
        }
        // A successful Saved open activates the restored child as the Main
        // input owner; launch-error rows never reach this success path.
        if (outcome.status === "started") current.completeSavedOpen(requestId, outcome.id);
        else current.failSavedOpen(requestId, ports.startFailureNotice);
        frame.syncRoster();
        frame.relayout();
      } catch (error) {
        const current = ports.picker();
        if (lifecycle.shutdownRequested() || current === undefined) return;
        current.failSavedOpen(requestId,
          isDuplicateOwnedLaunchFailure(error) ? SAVED_ALREADY_OPEN_NOTICE : ports.startFailureNotice);
        frame.redraw();
      } finally {
        openTasks.delete(task);
      }
    })();
    openTasks.add(task);
  }

  function open(requestId: number, target: OpenTarget): void {
    if (host.owner() === undefined || ports.picker() === undefined) return;
    if (lifecycle.negotiated()) launchOpen(requestId, target);
    else deferredOpens.set(requestId, target);
    frame.redraw();
  }

  // --- Delete. ---

  /** Check the selected row before its confirmation opens. Nothing is mutated. */
  function prepareDelete(request: DeleteRequest): void {
    frame.revokeDelete();
    frame.invalidatePointer();
    const picker = ports.picker();
    if (picker !== undefined
      && picker.isSavedDeletePreparationCurrent(
        request.requestId, request.pickerId, request.id, request.file, request.revision,
      ) && picker.savedPickerRequestId === request.pickerId) {
      const refusal = deletionRefusal(picker, request);
      picker.completeSavedDeleteCheck(request.requestId, refusal === undefined, refusal ?? "");
    }
    frame.redraw();
  }

  function deletionRefusal(picker: LocalSavedPicker, request: DeleteRequest): string | undefined {
    const bound = host.owner() === undefined ? undefined : mintedBindingOf(request.pickerId);
    const row = bound === undefined ? undefined : queriedRow(bound.catalog, picker, request.id, request.file);
    if (bound === undefined || row === undefined) {
      return "The saved conversation is no longer available; reopen the picker";
    }
    const reason = host.sessions.validateSavedConversationDeletion(bound.catalog, row);
    return reason === undefined ? undefined : savedDeletionRefusalNotice(reason);
  }

  /** Delete the confirmed row, re-proving the whole authority before each mutation stage. */
  function confirmDelete(request: DeleteRequest): void {
    const picker = ports.picker();
    const owner = host.owner();
    if (picker === undefined || owner === undefined) return;
    const confirmed = (): boolean => picker.isSavedDeleteConfirmationCurrent(
      request.requestId, request.pickerId, request.id, request.file, request.revision,
    ) && frame.provesDelete();
    if (!confirmed()) return;
    const bound = mintedBindingOf(request.pickerId);
    if (bound === undefined) {
      picker.completeSavedDelete(request.requestId, "The saved list changed; no file was deleted", false);
      frame.redraw();
      return;
    }
    const { catalog } = bound;
    const row = queriedRow(catalog, picker, request.id, request.file);
    if (row === undefined) {
      picker.completeSavedDelete(request.requestId, "The selected saved conversation is no longer in this query; no file was deleted", false);
      frame.redraw();
      return;
    }
    const validate = (): string | undefined => {
      if (lifecycle.shutdownRequested() || host.owner() !== owner || ports.picker() !== picker
        || picker.savedPickerRequestId !== request.pickerId
        || !confirmed()
        || binding !== bound
        || !searchSavedSessions(catalog, picker.savedQuery).includes(row)) {
        return "stale-catalog";
      }
      return host.sessions.validateSavedConversationDeletion(catalog, row);
    };
    let result: SavedSessionDeletionResult;
    try {
      result = host.deleteFile(row.file, { validate });
    } catch {
      result = { ok: false, method: "unlink", error: "saved conversation could not be deleted" };
    }
    picker.completeSavedDelete(request.requestId, savedDeletionNotice(result), result.ok);
    frame.redraw();
  }

  return {
    handle(action) {
      switch (action.type) {
        case "saved-list":
          if (ports.picker()?.savedPickerRequestId !== action.requestId) return;
          list(action.requestId, action.requestId);
          frame.relayout();
          frame.redraw();
          return;
        case "saved-refresh":
          if (ports.picker()?.savedPickerRequestId !== action.pickerId) return;
          list(action.requestId, action.pickerId);
          frame.redraw();
          return;
        case "saved-search":
          search(action.pickerId, action.revision, action.query);
          return;
        case "saved-dismiss":
          dismiss(action.pickerId);
          return;
        case "saved-cancel":
          cancelListing(action.requestId);
          return;
        case "saved-open":
          open(action.requestId, { file: action.file, sessionId: action.sessionId });
          return;
        case "saved-delete-prepare":
          prepareDelete(action);
          return;
        case "saved-delete":
          confirmDelete(action);
          return;
      }
    },

    launchDeferredOpens() {
      for (const [requestId, target] of deferredOpens) launchOpen(requestId, target);
      deferredOpens.clear();
    },

    pendingOpens: () => [...openTasks],

    revokeCatalog,

    dispose() {
      deferredOpens.clear();
      abortListings();
    },
  };
}
