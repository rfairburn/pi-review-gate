import { isOwnerCloseFacts, type OwnerCloseFacts, type PeerCloseResult } from "./network/peer-close";
import type { PeerUiSnapshot } from "./peer-ui-protocol";

/** Shared by Main's own refusals and the settled-result notices below. */
export const REMOTE_CLOSE_UNSUPPORTED_MESSAGE =
  "This host cannot ask another host to close a session";
export const REMOTE_CLOSE_BUSY_MESSAGE =
  "That remote session already has a close in progress";

/** The minimal owner identity one remote Close is about. */
interface RemoteCloseTarget {
  readonly hostId: string;
  readonly hostRunId: string;
  readonly rowId: string;
}

/** One bounded remote Close attempt, frozen for its notices and its marker. */
export interface RemoteCloseAttempt extends RemoteCloseTarget {
  /** Bounded display title of the row this attempt was about. */
  readonly title: string;
  /** True only for a deliberately confirmed request. */
  readonly confirmed: boolean;
  /** True only when this side's drawn facts positively showed complete idleness. */
  readonly cachedIdle: boolean;
}

/**
 * One Main's remote Close bookkeeping: which targets have a request on its way,
 * and which need a deliberate confirmation next time. It sends, draws, and
 * authorizes nothing; Main keeps every frame, receipt, and controller decision.
 */
export class RemoteCloseTracker {
  /** Remote targets with a close request already on its way to the owner. */
  readonly #attempts = new Set<string>();
  /**
   * Per-target owner-confirmation reminders (never authority). The observed
   * roster/run/host identity bounds this set; there is deliberately no fixed
   * cap that could evict a still-valid target's reminder.
   *
   * Each is a bounded, ephemeral per-target reminder that the owner reported it
   * was not idle after an unconfirmed request this side believed was idle. It
   * never authorizes anything and never sets `confirmed` by itself: the next
   * deliberate request for the same owner run/row must be confirmed on a WRITTEN
   * dialog.
   */
  readonly #markers = new Map<string, RemoteCloseTarget>();

  isInFlight(target: RemoteCloseTarget): boolean {
    return this.#attempts.has(targetKey(target));
  }

  /**
   * Claims the target and returns the key that {@link end} releases, or
   * `undefined` when a request for it is already in flight.
   */
  begin(target: RemoteCloseTarget): string | undefined {
    const key = targetKey(target);
    if (this.#attempts.has(key)) return undefined;
    this.#attempts.add(key);
    return key;
  }

  end(key: string): void {
    this.#attempts.delete(key);
  }

  needsConfirmation(target: RemoteCloseTarget): boolean {
    return this.#markers.has(targetKey(target));
  }

  clearConfirmation(target: RemoteCloseTarget): void {
    this.#markers.delete(targetKey(target));
  }

  /**
   * Records one settled owner fact without touching any local row, manager,
   * slot, task, or saved conversation. The owner's own roster projection is the
   * only thing that can remove or retain a remote row, so this only maintains
   * the bounded confirmation reminder and returns the notice to report.
   */
  recordResult(attempt: RemoteCloseAttempt, result: PeerCloseResult): string {
    const facts = result.kind === "owner-result" && isOwnerCloseFacts(result.facts)
      ? result.facts
      : undefined;
    if (facts?.kind === "confirmation-required") {
      // Only this explicit owner fact, and only after an unconfirmed request this
      // side believed was idle, arms the next deliberate confirmation. The marker
      // never confirms anything by itself and never opens a dialog on its own.
      if (!attempt.confirmed && attempt.cachedIdle) this.#requireConfirmation(attempt);
    } else if (facts !== undefined) {
      this.clearConfirmation(attempt);
    }
    return resultNotice(attempt, result);
  }

  /**
   * Drops reminders this host can positively see no longer apply: its owner
   * host is gone from a complete observation, its owner run was replaced (even
   * while that run's rows are unavailable), its row is gone from that run, or
   * the row settled. Positive absence and settlement are the ONLY reasons to
   * prune; the observed hosts/runs/rows themselves bound the set, so an older
   * target's still-valid reminder is never silently discarded to make room. An
   * unobserved roster (null rows) on the SAME run is not evidence either way
   * and leaves its reminder alone.
   */
  reconcile(snapshot: PeerUiSnapshot): void {
    if (this.#markers.size === 0) return;
    const hosts = snapshot.hosts;
    if (hosts === null) return;
    for (const [key, marker] of [...this.#markers]) {
      const host = hosts.find((candidate) => candidate.id === marker.hostId);
      if (host === undefined) {
        // A complete observation without this destination: positively gone.
        this.#markers.delete(key);
        continue;
      }
      // The owner-run fence applies even while the rows are unavailable: a
      // reconnect's `rows: null, hostRunId: null` or a replaced run can never
      // inherit the previous run's reminder.
      if ((host.roster.hostRunId ?? null) !== marker.hostRunId) {
        this.#markers.delete(key);
        continue;
      }
      const rows = host.roster.rows;
      if (rows === null) continue;
      const row = rows.find((candidate) => candidate.id === marker.rowId);
      if (row === undefined || row.lifecycle === "exited"
        || (row.lifecycle === "error" && row.hasLiveProcess === false)) {
        this.#markers.delete(key);
      }
    }
  }

  clear(): void {
    this.#markers.clear();
    this.#attempts.clear();
  }

  #requireConfirmation(target: RemoteCloseTarget): void {
    const key = targetKey(target);
    if (this.#markers.has(key)) return;
    this.#markers.set(key, {
      hostId: target.hostId,
      hostRunId: target.hostRunId,
      rowId: target.rowId,
    });
  }
}

function targetKey(target: RemoteCloseTarget): string {
  return JSON.stringify([target.hostId, target.hostRunId, target.rowId]);
}

/** Fixed, truthful notice for one settled owner result (never a retry claim). */
function resultNotice(attempt: RemoteCloseAttempt, result: PeerCloseResult): string {
  if (result.kind === "owner-result") {
    const facts: OwnerCloseFacts | undefined = isOwnerCloseFacts(result.facts) ? result.facts : undefined;
    if (facts === undefined) return unknownNotice(attempt);
    switch (facts.kind) {
      case "removed":
        return `Remote session removed by its host: ${attempt.title}`;
      case "stopped-retained":
        return `Remote session stopped but its host kept the row: ${attempt.title}`;
      case "confirmation-required":
        return `The remote host needs confirmation before stopping that session: ${attempt.title}`;
      case "unconfirmed":
        return `The remote host could not confirm stopping that session; the row is retained: ${attempt.title}`;
      case "refused":
        return `The remote host did not accept that close; nothing was stopped: ${attempt.title}`;
      case "busy":
        return `${REMOTE_CLOSE_BUSY_MESSAGE}: ${attempt.title}`;
      case "unknown":
        return unknownNotice(attempt);
    }
  }
  if (result.kind === "not-sent") {
    switch (result.reason) {
      case "capability-unsupported":
        return REMOTE_CLOSE_UNSUPPORTED_MESSAGE;
      case "not-ready":
        return `That destination is not ready; no close was sent: ${attempt.title}`;
      case "invalid-request":
        return `The close request could not be represented; nothing was sent: ${attempt.title}`;
      case "target-unavailable":
        return `That remote session is no longer addressable; no close was sent: ${attempt.title}`;
      case "busy":
        return `${REMOTE_CLOSE_BUSY_MESSAGE}: ${attempt.title}`;
      case "row-limit":
        return `Too many remote closes are already in progress; no close was sent: ${attempt.title}`;
    }
  }
  return unknownNotice(attempt);
}

function unknownNotice(attempt: RemoteCloseAttempt): string {
  return `The remote close result is unknown; nothing was re-sent: ${attempt.title}`;
}
