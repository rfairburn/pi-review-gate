/**
 * Replacement-row readiness is a live observation, not a cached row fact.
 *
 * This owner keeps only the event-driven waiters and their deadlines. Row
 * facts remain with the owning host service and manager. Slot recovery
 * reads its captured manager directly, including at the final fence. Main remains responsible for dispatch, roster,
 * focus, persistence, and the final completion fence.
 */
import type { NativeInstanceView } from "./instances";
import { isValidNativeSessionId } from "./protocol";
import type { NativeCliBackend } from "./session-backend";

/** One bounded readiness deadline for a just-spawned replacement child. */
export const ROW_REPLACEMENT_READY_DEADLINE_MS = 60_000;

export type RowReplacementReadiness = "ready" | "pending" | "failed";

/** The manager capabilities needed to prove a native CLI replacement. */
export interface RowReplacementReadinessNativeManager {
  hasProvedNativeConversation?(id: string): boolean;
  readNativeConversationIdentity?(id: string): {
    readonly conversationId?: string;
  } | undefined;
}

interface ReplacementManager extends RowReplacementReadinessNativeManager {
  list(): readonly NativeInstanceView[];
}

/** Live, read-only capabilities supplied by the one owning host service. */
export interface RowReplacementReadinessHost {
  readonly manager?: RowReplacementReadinessNativeManager;
  readRow(id: string): NativeInstanceView | undefined;
}

/**
 * Pi and native CLI replacements have deliberately different proofs. The
 * backend is part of the request so a native row can never accidentally use
 * the Pi nativeSession predicate.
 */
export type RowReplacementReadinessRequest =
  | {
      readonly id: string;
      readonly backend: "pi";
      readonly expectedSessionId?: string;
    }
  | {
      readonly id: string;
      readonly backend: NativeCliBackend;
      readonly expectedConversationId: string;
    };

/**
 * Readiness of an exited-row Pi replacement: an owned live process AND a
 * genuine authenticated CURRENT conversation. PTY spawn, retained bindings,
 * reservations, and launch/name guesses are not readiness.
 */
export function rowReplacementReadiness(
  view: NativeInstanceView | undefined,
  expectedSessionId: string | undefined,
): RowReplacementReadiness {
  if (!view) return "failed";
  if (view.lifecycle === "error") return "failed";
  // Only a positively dead replacement child is an actual exit; missing or
  // unknown liveness is never accepted as one.
  if (view.lifecycle === "exited" && view.hasLiveProcess === false) return "failed";
  if (view.lifecycle !== "alive" || view.hasLiveProcess !== true) return "pending";
  const current = view.nativeSession;
  if (!current || !isValidNativeSessionId(current.sessionId)
    || !Number.isSafeInteger(current.epoch) || current.epoch < 1) {
    return "pending";
  }
  if (expectedSessionId !== undefined && current.sessionId !== expectedSessionId) return "failed";
  return "ready";
}

/**
 * Native CLI replacements use the manager's owner-private proof and exact
 * conversation identity, rather than the Pi row's nativeSession field.
 */
export function nativeRowReplacementReadiness(
  id: string,
  view: NativeInstanceView | undefined,
  expectedConversationId: string,
  manager: RowReplacementReadinessNativeManager | undefined,
): RowReplacementReadiness {
  if (view === undefined || view.lifecycle === "error" || view.lifecycle === "exited") return "failed";
  return view.lifecycle === "alive"
    && manager?.hasProvedNativeConversation?.(id) === true
    && manager?.readNativeConversationIdentity?.(id)?.conversationId === expectedConversationId
    ? "ready"
    : "pending";
}

export interface RowReplacementReadinessOwnerOptions {
  readonly host: RowReplacementReadinessHost;
  /** Live Main shutdown latch; never copied into the owner. */
  readonly shutdownRequested: () => boolean;
  /** Test seam for a bounded deadline; production uses the fixed 60 s bound. */
  readonly deadlineMs?: number;
}

/**
 * Owns replacement readiness reads, per-row event waiters, deadlines, and
 * forced shutdown settlement. It does not own rows, roster state, or UI
 * transitions; those remain with their existing authorities.
 */
export class RowReplacementReadinessOwner {
  readonly #host: RowReplacementReadinessHost;
  readonly #shutdownRequested: () => boolean;
  readonly #deadlineMs: number;
  readonly #waiters = new Map<string, Set<(forced: RowReplacementReadiness | undefined) => void>>();

  constructor(options: RowReplacementReadinessOwnerOptions) {
    const deadlineMs = options.deadlineMs ?? ROW_REPLACEMENT_READY_DEADLINE_MS;
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0) {
      throw new RangeError("replacement readiness deadline must be a non-negative safe integer");
    }
    this.#host = options.host;
    this.#shutdownRequested = options.shutdownRequested;
    this.#deadlineMs = deadlineMs;
  }

  /** Read the current row and decide readiness without retaining that row. */
  read(request: RowReplacementReadinessRequest, owner?: ReplacementManager): RowReplacementReadiness {
    // A manager listing failure must reach the final slot recovery catch, not
    // become a missing row followed by a second, possibly successful listing.
    const view = owner === undefined ? this.#host.readRow(request.id)
      : owner.list().find((row) => row.id === request.id);
    if (request.backend === "pi") {
      return rowReplacementReadiness(view, request.expectedSessionId);
    }
    return nativeRowReplacementReadiness(
      request.id,
      view,
      request.expectedConversationId,
      owner ?? this.#host.manager,
    );
  }

  /**
   * Wait for one replacement id. Registration precedes the first read so a
   * synchronous change during that read cannot be lost. A UI cancellation
   * does not settle this wait; only a readiness result, its deadline, or an
   * explicit shutdown settlement does.
   */
  wait(request: RowReplacementReadinessRequest, owner?: ReplacementManager): Promise<RowReplacementReadiness> {
    return new Promise<RowReplacementReadiness>((resolve) => {
      let finished = false;
      let timer: NodeJS.Timeout | undefined;
      const waiters = this.#waiters.get(request.id) ?? new Set<(forced: RowReplacementReadiness | undefined) => void>();
      this.#waiters.set(request.id, waiters);

      const finish = (outcome: RowReplacementReadiness): void => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        waiters.delete(notify);
        if (waiters.size === 0) this.#waiters.delete(request.id);
        resolve(outcome);
      };

      const notify = (forced: RowReplacementReadiness | undefined): void => {
        if (finished) return;
        if (forced !== undefined) {
          finish(forced);
          return;
        }
        let outcome: RowReplacementReadiness;
        try {
          outcome = this.read(request, owner);
        } catch {
          // A throwing metadata read fails the wait closed and releases its
          // listener and deadline through the same settlement path.
          outcome = "failed";
        }
        if (outcome !== "pending") finish(outcome);
      };

      waiters.add(notify);
      if (this.#shutdownRequested()) {
        finish("failed");
        return;
      }
      timer = setTimeout(() => finish("failed"), this.#deadlineMs);
      notify(undefined);
    });
  }

  /** Wake only waiters for the changed row; each waiter re-reads live state. */
  changed(id: string): void {
    const waiters = this.#waiters.get(id);
    if (waiters === undefined) return;
    for (const notify of [...waiters]) {
      try { notify(undefined); } catch { /* one waiter never disturbs the others */ }
    }
  }

  /** Forced settlement used only by shutdown, before restart tasks are awaited. */
  settle(outcome: RowReplacementReadiness): void {
    for (const waiters of [...this.#waiters.values()]) {
      for (const notify of [...waiters]) {
        try { notify(outcome); } catch { /* per-waiter shutdown settlement is best-effort */ }
      }
    }
  }
}
