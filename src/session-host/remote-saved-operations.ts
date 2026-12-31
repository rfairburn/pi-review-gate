import {
  isOwnerSavedWindowFacts,
  type OwnerSavedWindowFacts,
  type PeerSavedController,
  type PeerSavedResult,
} from "./network/peer-saved";
import type {
  PeerSavedUiListIntent,
  PeerSavedUiSearchIntent,
  PeerSavedUiWindowIntent,
} from "./peer-ui-protocol";
import type { SidebarController } from "./sidebar";
import {
  REMOTE_SAVED_CONTROLLER_MISSING_MESSAGE,
  remoteSavedReadNotice,
  settleRemoteSavedPromise,
} from "./remote-saved-outcomes";

/** The three remote Saved read intents (latest-unsent-only; never a mutation). */
export type RemoteSavedReadIntent =
  | PeerSavedUiListIntent
  | PeerSavedUiSearchIntent
  | PeerSavedUiWindowIntent;

/** The ONE submitted remote Saved request per destination (the raw channel's one pending). */
export interface RemoteSavedInflight {
  readonly hostId: string;
  readonly requestId: number;
}

/** The live Sidebar surface needed by remote Saved read scheduling. */
export type RemoteSavedOperationsSidebar = Pick<
  SidebarController,
  | "savedRemoteContext"
  | "completeRemoteSavedWindow"
  | "failRemoteSavedRead"
  | "retireUnsentRemoteSavedRead"
>;

/** Live collaborators owned by Main; none is captured as a stale Sidebar or coordinator. */
export interface RemoteSavedOperationsDependencies {
  readonly sidebar: () => RemoteSavedOperationsSidebar | undefined;
  readonly shutdownRequested: () => boolean;
  readonly ownerSavedController: () => PeerSavedController | undefined;
  readonly scheduleRedraw: () => void;
}

/**
 * One per-Main owner for remote Saved reads and the per-destination slots they
 * share with entry operations. The map stays private: Main's entry path gets
 * only slot, record-identity, record-creation, and identity-checked release
 * operations. Entry admission, dispatch, and effects remain in Main for now.
 */
export interface RemoteSavedOperations {
  handleRead(intent: RemoteSavedReadIntent): void;
  dispatchQueuedRead(): void;
  dismiss(pickerId: number): void;
  dispose(): void;
  hasInflight(hostId: string): boolean;
  isInflight(hostId: string, record: RemoteSavedInflight): boolean;
  beginInflight(hostId: string, requestId: number): RemoteSavedInflight;
  releaseInflight(record: RemoteSavedInflight): void;
}

/** Build the single remote Saved read/slot owner for one Main invocation. */
export function createRemoteSavedOperations(
  dependencies: RemoteSavedOperationsDependencies,
): RemoteSavedOperations {
  // Keep collaborator calls as plain function calls. Sidebar and controller
  // methods below are still invoked on their actual receiver objects.
  const getSidebar = dependencies.sidebar;
  const isShutdownRequested = dependencies.shutdownRequested;
  const lookupOwnerSavedController = dependencies.ownerSavedController;
  const scheduleRedraw = dependencies.scheduleRedraw;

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
    dispatchQueuedRead,
    dismiss,
    dispose,
    hasInflight,
    isInflight,
    beginInflight,
    releaseInflight,
  };
}
