import type { HostPaneRect } from "./compositor";
import {
  isOwnerSavedDeleteFacts,
  isOwnerSavedResumeFacts,
  isOwnerSavedWindowFacts,
  type OwnerSavedDeleteFacts,
  type OwnerSavedResumeFacts,
  type OwnerSavedWindowFacts,
  type PeerSavedController,
  type PeerSavedResult,
} from "./network/peer-saved";
import type {
  PeerSavedUiDeleteIntent,
  PeerSavedUiDeletePrepareIntent,
  PeerSavedUiListIntent,
  PeerSavedUiResumeIntent,
  PeerSavedUiSearchIntent,
  PeerSavedUiWindowIntent,
} from "./peer-ui-protocol";
import {
  REMOTE_SAVED_OTHER_RUN_NOTICE,
  REMOTE_SAVED_UNWRITTEN_NOTICE,
  type SidebarController,
} from "./sidebar";
import {
  REMOTE_SAVED_BUSY_MESSAGE,
  REMOTE_SAVED_CONFIRMATION_CHANGED_MESSAGE,
  REMOTE_SAVED_CONTROLLER_MISSING_MESSAGE,
  REMOTE_SAVED_RESUME_COMPLETED_MESSAGE,
  remoteSavedDeleteNotice,
  remoteSavedReadNotice,
  remoteSavedResumeNotice,
  settleRemoteSavedPromise,
} from "./remote-saved-outcomes";

/** The three remote Saved read intents (latest-unsent-only; never a mutation). */
type RemoteSavedReadIntent =
  | PeerSavedUiListIntent
  | PeerSavedUiSearchIntent
  | PeerSavedUiWindowIntent;

/** The three remote Saved entry intents that need an actually-written admission. */
export type RemoteSavedEntryIntent =
  | PeerSavedUiResumeIntent
  | PeerSavedUiDeletePrepareIntent
  | PeerSavedUiDeleteIntent;

/**
 * Main consumes an exact written receipt before dispatch. Only this frozen
 * intent, geometry and epoch can be re-proved at write time; neither a render
 * nor a returned owner result can create a new admission.
 */
export interface RemoteSavedAdmission {
  readonly intent: RemoteSavedEntryIntent;
  readonly terminalCols: number;
  readonly terminalRows: number;
  readonly pane: HostPaneRect;
  readonly epoch: number;
}

/** The ONE submitted remote Saved request per destination (the raw channel's one pending). */
interface RemoteSavedInflight {
  readonly hostId: string;
  readonly requestId: number;
}

/** The live Sidebar surface needed by remote Saved read and entry scheduling. */
export type RemoteSavedOperationsSidebar = Pick<
  SidebarController,
  | "savedRemoteContext"
  | "completeRemoteSavedWindow"
  | "failRemoteSavedRead"
  | "retireUnsentRemoteSavedRead"
  | "completeRemoteSavedResume"
  | "failRemoteSavedResume"
  | "completeRemoteSavedDeletePrepare"
  | "completeRemoteSavedDelete"
  | "savedDeleteConfirmationActive"
  | "showError"
>;

/** Live collaborators owned by Main; none is captured as a stale Sidebar or coordinator. */
interface RemoteSavedOperationsDependencies {
  readonly sidebar: () => RemoteSavedOperationsSidebar | undefined;
  readonly shutdownRequested: () => boolean;
  readonly ownerSavedController: () => PeerSavedController | undefined;
  readonly scheduleRedraw: () => void;
  /** Main consumes the receipt and marks the high-water at the same instant. */
  readonly admitEntry: (
    intent: RemoteSavedEntryIntent,
    markAdmitted: (requestId: number) => void,
  ) => RemoteSavedAdmission | undefined;
  /** Main re-proves geometry and Sidebar ownership around the private slot check. */
  readonly admissionStillCurrent: (
    admission: RemoteSavedAdmission,
    slotCurrent: () => boolean,
  ) => boolean;
  /** Main stages the started row and returns its identity-checked rollback. */
  readonly stageStarted: (
    intent: PeerSavedUiResumeIntent,
    facts: { readonly hostRunId: string; readonly rowId: string },
  ) => () => void;
  /** Main owns prepared-target identity while opening the confirmation. */
  readonly prepareDelete: (
    sidebar: RemoteSavedOperationsSidebar,
    intent: PeerSavedUiDeletePrepareIntent,
  ) => void;
  readonly relayout: () => void;
}

/**
 * One per-Main owner for remote Saved reads, entries, and their shared
 * per-destination slots. The map, queued read, and slot lifecycle stay private.
 */
interface RemoteSavedOperations {
  handleRead(intent: RemoteSavedReadIntent): void;
  handleEntry(intent: RemoteSavedEntryIntent): void;
  dismiss(pickerId: number): void;
  dispose(): void;
}

/** Build the single remote Saved operation owner for one Main invocation. */
export function createRemoteSavedOperations(
  dependencies: RemoteSavedOperationsDependencies,
): RemoteSavedOperations {
  // Keep collaborator calls as plain function calls. Sidebar and controller
  // methods below are still invoked on their actual receiver objects.
  const getSidebar = dependencies.sidebar;
  const isShutdownRequested = dependencies.shutdownRequested;
  const lookupOwnerSavedController = dependencies.ownerSavedController;
  const scheduleRedraw = dependencies.scheduleRedraw;
  const admitEntry = dependencies.admitEntry;
  const admissionStillCurrent = dependencies.admissionStillCurrent;
  const stageStarted = dependencies.stageStarted;
  const prepareDelete = dependencies.prepareDelete;
  const relayout = dependencies.relayout;

  /**
   * The ONE submitted remote Saved request per destination, by identity. The
   * raw metadata channel keeps one Saved operation pending, so Main never
   * hands a destination a second request while one is outstanding; a different
   * destination (a new picker) is never blocked by another host's accepted work.
   */
  const inflight = new Map<string, RemoteSavedInflight>();
  /**
   * The newest UNSENT remote read for the current picker, globally at most one.
   * A newer read replaces it (the replaced one is retired silently in the
   * Sidebar); it is never a queue, and a mutation is never parked here.
   */
  let queuedRead: RemoteSavedReadIntent | undefined;
  /** Highest Sidebar entry request id already consumed by Main's admission. */
  let lastAdmittedRequestId = 0;

  function hasInflight(hostId: string): boolean {
    return inflight.has(hostId);
  }

  /** Whether this exact record still owns the destination's slot. */
  function isInflight(hostId: string, record: RemoteSavedInflight): boolean {
    return inflight.get(hostId) === record;
  }

  /** Create and retain the frozen identity shared by read and entry dispatch. */
  function beginInflight(hostId: string, requestId: number): RemoteSavedInflight {
    const record: RemoteSavedInflight = Object.freeze({ hostId, requestId });
    inflight.set(hostId, record);
    return record;
  }

  /** Forget one destination's in-flight slot, by identity only. */
  function releaseInflight(record: RemoteSavedInflight): void {
    if (inflight.get(record.hostId) === record) inflight.delete(record.hostId);
  }

  /** The Sidebar still owns this exact outstanding read for the open remote picker. */
  function readOwned(intent: RemoteSavedReadIntent): boolean {
    if (isShutdownRequested()) return false;
    const context = getSidebar()?.savedRemoteContext();
    if (context === undefined) return false;
    if (context.pickerId !== intent.pickerId || context.revision !== intent.revision
      || context.hostId !== intent.hostId || context.hostRunId !== intent.hostRunId) return false;
    if (!context.pendingReads.includes(intent.requestId)) return false;
    if (intent.type === "saved-remote-search" && context.catalogId !== intent.catalogId) return false;
    if (intent.type === "saved-remote-window"
      && (context.catalogId !== intent.catalogId || context.resultId !== intent.resultId)) return false;
    return true;
  }

  /**
   * One remote read intent from the open picker. Only the newest UNSENT read is
   * kept (a replaced one is retired silently in the Sidebar, never answered or
   * claimed cancelled); a destination with a request in flight receives nothing
   * more until that request settles; a read for another destination is never
   * blocked by this one's accepted work.
   */
  function handleRead(intent: RemoteSavedReadIntent): void {
    const activeSidebar = getSidebar();
    if (activeSidebar === undefined || isShutdownRequested()) return;
    if (!readOwned(intent)) return;
    const controller = lookupOwnerSavedController();
    if (controller === undefined) {
      activeSidebar.failRemoteSavedRead(intent.requestId, REMOTE_SAVED_CONTROLLER_MISSING_MESSAGE);
      scheduleRedraw();
      return;
    }
    const replaced = queuedRead;
    queuedRead = undefined;
    if (replaced !== undefined && replaced.requestId !== intent.requestId) {
      activeSidebar.retireUnsentRemoteSavedRead(replaced.requestId);
    }
    if (hasInflight(intent.hostId)) {
      queuedRead = intent;
      return;
    }
    dispatchRead(intent, controller);
  }

  /** Hand one read to the controller with its logical-ownership proof. */
  function dispatchRead(intent: RemoteSavedReadIntent, controller: PeerSavedController): void {
    const record = beginInflight(intent.hostId, intent.requestId);
    const options = Object.freeze({
      stillCurrent: (): boolean => {
        try {
          return isInflight(intent.hostId, record) && readOwned(intent);
        } catch {
          return false;
        }
      },
    });
    // Each request is a closed, frozen copy of exactly the owner request fields:
    // the picker/request ids, revision, or any display string never travel.
    settleRemoteSavedPromise<OwnerSavedWindowFacts>(() => {
      if (intent.type === "saved-remote-list") {
        return controller.list(Object.freeze({
          hostId: intent.hostId, hostRunId: intent.hostRunId,
          query: intent.query, offset: intent.offset, count: intent.count,
        }), options);
      }
      if (intent.type === "saved-remote-search") {
        return controller.search(Object.freeze({
          hostId: intent.hostId, hostRunId: intent.hostRunId, catalogId: intent.catalogId,
          query: intent.query, offset: intent.offset, count: intent.count,
        }), options);
      }
      return controller.window(Object.freeze({
        hostId: intent.hostId, hostRunId: intent.hostRunId, catalogId: intent.catalogId,
        resultId: intent.resultId, offset: intent.offset, count: intent.count,
      }), options);
    }, (result) => settleRead(record, intent, result));
  }

  /**
   * One read settled. Main's own in-flight slot is released FIRST (the Sidebar
   * may synchronously emit a follow-up window or a relist), then the Sidebar
   * applies or retires exactly this request, then the newest still-owned unsent
   * read is dispatched once. A failed read is never replayed.
   */
  function settleRead(
    record: RemoteSavedInflight,
    intent: RemoteSavedReadIntent,
    result: PeerSavedResult<OwnerSavedWindowFacts>,
  ): void {
    releaseInflight(record);
    const activeSidebar = getSidebar();
    if (isShutdownRequested() || activeSidebar === undefined) return;
    const facts = result.kind === "owner-result" && isOwnerSavedWindowFacts(result.outcome) ? result.outcome : undefined;
    if (facts !== undefined && facts.kind === "window") {
      activeSidebar.completeRemoteSavedWindow(intent.requestId, facts);
    } else {
      activeSidebar.failRemoteSavedRead(intent.requestId, remoteSavedReadNotice(result, facts));
    }
    dispatchQueuedRead();
    scheduleRedraw();
  }

  /** Dispatch the newest unsent read once, only while the Sidebar still owns it. */
  function dispatchQueuedRead(): void {
    const queued = queuedRead;
    if (queued === undefined || isShutdownRequested()) return;
    if (!readOwned(queued)) {
      queuedRead = undefined;
      getSidebar()?.retireUnsentRemoteSavedRead(queued.requestId);
      return;
    }
    if (hasInflight(queued.hostId)) return;
    queuedRead = undefined;
    const controller = lookupOwnerSavedController();
    if (controller === undefined) {
      getSidebar()?.failRemoteSavedRead(queued.requestId, REMOTE_SAVED_CONTROLLER_MISSING_MESSAGE);
      return;
    }
    dispatchRead(queued, controller);
  }

  /** A refused entry intent: one fixed notice on that same request, nothing sent. */
  function refuseEntry(intent: RemoteSavedEntryIntent, message: string): void {
    const activeSidebar = getSidebar();
    if (activeSidebar === undefined) return;
    try {
      if (intent.type === "saved-remote-resume") activeSidebar.failRemoteSavedResume(intent.requestId, message);
      else if (intent.type === "saved-remote-delete-prepare") {
        activeSidebar.completeRemoteSavedDeletePrepare(intent.requestId, false, message);
      } else {
        activeSidebar.completeRemoteSavedDelete(intent.requestId, message, false);
      }
    } catch {
      // A notice failure never escapes into the Sidebar's emit.
    }
    scheduleRedraw();
  }

  /**
   * One deliberate Resume, Delete-prepare, or confirmed Delete. Main performs
   * the one-shot receipt admission; this owner owns the high-water, controller,
   * shared slot, dispatch, and settlement path.
   */
  function handleEntry(intent: RemoteSavedEntryIntent): void {
    const activeSidebar = getSidebar();
    if (activeSidebar === undefined || isShutdownRequested()) return;
    // An already admitted request id is a duplicate (a held key or a replayed
    // DTO): it is ignored without touching that request's legitimate ownership.
    if (!Number.isSafeInteger(intent.requestId) || intent.requestId <= lastAdmittedRequestId) return;
    const admission = admitEntry(intent, (requestId) => {
      // Main calls this at receipt consumption, immediately before freezing the
      // admission, preserving the original high-water update boundary.
      lastAdmittedRequestId = requestId;
    });
    if (admission === undefined) {
      refuseEntry(intent, intent.type === "saved-remote-delete"
        ? REMOTE_SAVED_CONFIRMATION_CHANGED_MESSAGE
        : REMOTE_SAVED_UNWRITTEN_NOTICE);
      return;
    }
    const controller = lookupOwnerSavedController();
    if (controller === undefined) {
      refuseEntry(intent, REMOTE_SAVED_CONTROLLER_MISSING_MESSAGE);
      return;
    }
    if (hasInflight(intent.hostId)) {
      refuseEntry(intent, REMOTE_SAVED_BUSY_MESSAGE);
      return;
    }
    dispatchEntry(admission, controller);
  }

  /** Hand one consumed admission to the controller with its queued-write proof. */
  function dispatchEntry(admission: RemoteSavedAdmission, controller: PeerSavedController): void {
    const intent = admission.intent;
    const record = beginInflight(intent.hostId, intent.requestId);
    const options = Object.freeze({
      stillCurrent: (): boolean => {
        try {
          return admissionStillCurrent(admission, () => isInflight(admission.intent.hostId, record));
        } catch {
          return false;
        }
      },
    });
    const target = Object.freeze({
      hostId: intent.hostId,
      hostRunId: intent.hostRunId,
      catalogId: intent.catalogId,
      resultId: intent.resultId,
      entryId: intent.entryId,
    });
    if (intent.type === "saved-remote-resume") {
      settleRemoteSavedPromise<OwnerSavedResumeFacts>(
        () => controller.resume(target, options),
        (result) => settleEntry(record, (sidebar) => applyResumeResult(sidebar, intent, result)),
      );
      return;
    }
    const confirmed = intent.type === "saved-remote-delete";
    settleRemoteSavedPromise<OwnerSavedDeleteFacts>(
      () => controller.remove(Object.freeze({ ...target, confirmed }), options),
      (result) => settleEntry(record, (sidebar) => confirmed
        ? applyDeleteResult(sidebar, intent, result)
        : applyDeletePrepareResult(sidebar, intent, result)),
    );
  }

  /** Release before any Sidebar reentry, then preserve the existing settlement order. */
  function settleEntry(
    record: RemoteSavedInflight,
    apply: (activeSidebar: RemoteSavedOperationsSidebar) => void,
  ): void {
    releaseInflight(record);
    const activeSidebar = getSidebar();
    if (isShutdownRequested() || activeSidebar === undefined) return;
    apply(activeSidebar);
    dispatchQueuedRead();
    relayout();
    scheduleRedraw();
  }

  /** Apply one settled Resume, including Main's guarded started-row staging. */
  function applyResumeResult(
    activeSidebar: RemoteSavedOperationsSidebar,
    intent: PeerSavedUiResumeIntent,
    result: PeerSavedResult<OwnerSavedResumeFacts>,
  ): void {
    const facts = result.kind === "owner-result" && isOwnerSavedResumeFacts(result.outcome) ? result.outcome : undefined;
    if (facts !== undefined && facts.kind === "started") {
      if (facts.hostRunId !== intent.hostRunId) {
        if (!activeSidebar.failRemoteSavedResume(intent.requestId, REMOTE_SAVED_OTHER_RUN_NOTICE)) {
          activeSidebar.showError(REMOTE_SAVED_OTHER_RUN_NOTICE);
        }
      } else {
        const rollback = stageStarted(intent, facts);
        let accepted = false;
        try {
          accepted = activeSidebar.completeRemoteSavedResume(intent.requestId, {
            hostRunId: facts.hostRunId,
            rowId: facts.rowId,
          });
        } catch {
          accepted = false;
        }
        if (!accepted) {
          rollback();
          activeSidebar.showError(REMOTE_SAVED_RESUME_COMPLETED_MESSAGE);
        }
      }
    } else {
      const message = remoteSavedResumeNotice(result, facts);
      const accepted = activeSidebar.failRemoteSavedResume(intent.requestId, message);
      if (!accepted && result.kind !== "not-sent"
        && (facts === undefined || facts.kind === "unconfirmed" || facts.kind === "unknown")) {
        activeSidebar.showError(message);
      }
    }
  }

  /** Apply one settled Delete-prepare through Main's prepared-target owner. */
  function applyDeletePrepareResult(
    activeSidebar: RemoteSavedOperationsSidebar,
    intent: PeerSavedUiDeletePrepareIntent,
    result: PeerSavedResult<OwnerSavedDeleteFacts>,
  ): void {
    const facts = result.kind === "owner-result" && isOwnerSavedDeleteFacts(result.outcome) ? result.outcome : undefined;
    if (facts !== undefined && facts.kind === "confirmation-required") {
      prepareDelete(activeSidebar, intent);
    } else {
      activeSidebar.completeRemoteSavedDeletePrepare(intent.requestId, false, remoteSavedDeleteNotice(result, facts));
    }
  }

  /** Apply one settled confirmed Delete with the existing late-notice rules. */
  function applyDeleteResult(
    activeSidebar: RemoteSavedOperationsSidebar,
    intent: PeerSavedUiDeleteIntent,
    result: PeerSavedResult<OwnerSavedDeleteFacts>,
  ): void {
    const facts = result.kind === "owner-result" && isOwnerSavedDeleteFacts(result.outcome) ? result.outcome : undefined;
    const deleted = facts !== undefined && facts.kind === "deleted";
    const message = facts !== undefined && facts.kind === "deleted"
      ? facts.method === "trash" ? "Saved conversation moved to trash" : "Saved conversation permanently deleted"
      : remoteSavedDeleteNotice(result, facts);
    let accepted = false;
    try {
      accepted = activeSidebar.completeRemoteSavedDelete(intent.requestId, message, deleted);
    } catch {
      accepted = false;
    }
    if (!accepted && (deleted || result.kind === "unknown" || facts === undefined
      || facts.kind === "unconfirmed" || facts.kind === "unknown")) {
      activeSidebar.showError(message);
    }
  }

  /** Drop only this picker's unsent read reference on the existing dismissal path. */
  function dismiss(pickerId: number): void {
    if (queuedRead?.pickerId === pickerId) queuedRead = undefined;
  }

  /** Drop unsent and slot state at Main's existing disposal point; do not cancel sent work. */
  function dispose(): void {
    queuedRead = undefined;
    inflight.clear();
  }

  return {
    handleRead,
    handleEntry,
    dismiss,
    dispose,
  };
}
