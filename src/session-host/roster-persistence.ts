import { REPLACE_ATTEMPTS, REPLACE_RETRY_MS } from "../replace-file";
import { logApplicationEvent, type ApplicationEvent } from "./application-events";
import { pruneNativeManagedAssociations } from "./native-managed-association-store";
import {
  fitRosterToLimits,
  sessionHostStateDir,
  type HostStateHandle,
  type RosterOmissions,
  type StoredRoster,
  type StoredRosterEntry,
} from "./roster-store";

/** What one roster publication attempt achieved. */
export type RosterPersistOutcome = "persisted" | "unchanged" | "disabled" | "failed" | "deferred";

/** The canonical projection, built by the roster's owner on each read. */
export interface RosterProjection {
  readonly roster: StoredRoster;
  readonly inactive: ReadonlySet<StoredRosterEntry>;
}

/** The two sidebar notices used by roster publication. */
export interface RosterPersistenceSidebar {
  showError(message: string): void;
  updateError(shown: string, next: string | undefined): void;
}

/** The association-store operation, kept behind a narrow testable capability. */
export type RosterAssociationPruner = (
  stateRoot: string,
  retainedSlotIds: ReadonlySet<string>,
  stillCurrent: () => boolean,
) => Promise<unknown>;

/**
 * Live, read-only ports. These reads do not transfer ownership of the canonical
 * roster, its records, the host handle, or the remote expiry state.
 */
export interface RosterPersistencePorts {
  readonly handle: () => HostStateHandle | undefined;
  readonly projection: () => RosterProjection;
  /** Runs after the disabled/error checks and before projection construction. */
  readonly beforeProjection: () => void;
  readonly localSlotIds: () => readonly string[];
  readonly agentDir: () => string | undefined;
  readonly sidebar: () => RosterPersistenceSidebar | undefined;
  readonly shutdownRequested: () => boolean;
  /** Emits the existing terminal bell when Main's live bell policy allows it. */
  readonly bell: () => void;
  readonly redraw: () => void;
  readonly awaitRemovedSlotHandoffs?: (retained: ReadonlySet<string>) => Promise<void> | undefined;
  /** Defaults to the production association store; tests can observe decisions. */
  readonly pruneAssociations?: RosterAssociationPruner;
  /** Defaults to the existing timer; tests can drive retries deterministically. */
  readonly schedule?: (callback: () => void, milliseconds: number) => unknown;
}

interface RosterSave {
  readonly roster: StoredRoster;
  readonly serialized: string;
  attempts: number;
}

const ROSTER_SAVE_FAILURE_MESSAGE = "The session roster could not be saved; these rows will not be restored after a restart";

/** #1292: what the full roster left out, for the sidebar notice. */
function rosterLimitMessage(omissions: RosterOmissions): string {
  const entries = (count: number, kind: string): string => `${count} ${kind} ${count === 1 ? "entry" : "entries"}`;
  const omitted = [
    ...(omissions.active === 0 ? [] : [entries(omissions.active, "active")]),
    ...(omissions.inactive === 0 ? [] : [entries(omissions.inactive, "inactive")]),
  ].join(" and ");
  return `The saved session roster is full: ${omitted} will not be restored after a restart. Remove sessions you no longer need`;
}

/**
 * One host's committed-roster publication owner.
 *
 * The roster owner holds the canonical records and the projection that describes
 * them, and Main holds the host handle. This owner alone owns the
 * durable-publication baseline, fitted and serialized projection, omission
 * notices, refused-save retry lifetime, and the authority fence for association
 * pruning. The ports are deliberately semantic: a live handle and live
 * slot/projection reads, not a second mutable roster or a private-state façade.
 */
export class RosterPersistence {
  private lastPersistedRoster = "";
  private rosterPruneGeneration = 0;
  private lastPrunedSlotMembership: string | undefined;
  private rosterSaveFailureNoted = false;
  /** The newest roster whose Windows refusal is waiting for another attempt. */
  private refusedRosterSave: RosterSave | undefined;
  private rosterOmissions: RosterOmissions | undefined;
  private rosterProblemNoted = false;
  private readonly pruneAssociations: RosterAssociationPruner;

  constructor(private readonly ports: RosterPersistencePorts) {
    this.pruneAssociations = ports.pruneAssociations ?? pruneNativeManagedAssociations;
  }

  /** The current omission counts for Main's persistent header. */
  omissions(): RosterOmissions | undefined {
    return this.rosterOmissions;
  }

  /** Whether shutdown must keep draining a refused roster save. */
  hasPendingSave(): boolean {
    return this.refusedRosterSave !== undefined;
  }

  /** Baseline the already-read projection without fitting or expiry changes. */
  seed(): void {
    this.lastPersistedRoster = JSON.stringify(this.ports.projection().roster);
  }

  /**
   * The startup read authorizes pruning only when it actually supplied a
   * roster and did not report a store problem.
   */
  pruneAfterRead(): void {
    const state = this.ports.handle();
    if (state === undefined || state.roster === undefined || state.problem !== undefined) return;
    this.pruneCommittedRosterAssociations();
  }

  /**
   * Publish only a changed fitted projection. A malformed or unwritable store
   * disables persistence before any projection or expiry work is entered.
   */
  persist(): RosterPersistOutcome {
    const handle = this.ports.handle();
    if (handle === undefined) return "disabled";
    if (handle.problem !== undefined) {
      if (!this.rosterProblemNoted) {
        const sidebar = this.ports.sidebar();
        if (sidebar) {
          this.rosterProblemNoted = true;
          sidebar.showError(handle.problem);
          this.ports.redraw();
        }
      }
      return "disabled";
    }
    this.ports.beforeProjection();
    const { roster: full, inactive } = this.ports.projection();
    const { roster: projection, omitted, diagnostics } = fitRosterToLimits(full, inactive);
    this.noteRosterOmissions(omitted, diagnostics);
    const serialized = JSON.stringify(projection);
    // The durable document already holds exactly this state.
    if (serialized === this.lastPersistedRoster) {
      this.refusedRosterSave = undefined;
      // A removed slot that the size limits had left out changes no document
      // (#1292). Without an earlier prune, no read or commit has authorized one.
      if (this.lastPrunedSlotMembership !== undefined) this.pruneCommittedRosterAssociations();
      return "unchanged";
    }
    return this.saveRoster(handle, { roster: projection, serialized, attempts: 0 }) ? "persisted" : "failed";
  }

  /** Announce a full roster (#1292), preserving the existing notice ordering. */
  private noteRosterOmissions(omissions: RosterOmissions, diagnostics?: ApplicationEvent): void {
    const before = this.rosterOmissions ?? { inactive: 0, active: 0 };
    if (before.active === omissions.active && before.inactive === omissions.inactive) return;
    if (diagnostics) logApplicationEvent(diagnostics);
    const total = omissions.active + omissions.inactive;
    this.rosterOmissions = total === 0 ? undefined : omissions;
    if (omissions.active > before.active || total > before.active + before.inactive) {
      this.ports.sidebar()?.showError(rosterLimitMessage(omissions));
      this.ports.bell();
    } else {
      this.ports.sidebar()?.updateError(
        rosterLimitMessage(before),
        total === 0 ? undefined : rosterLimitMessage(omissions),
      );
    }
    this.ports.redraw();
  }

  /**
   * One attempt to save `save`, replacing any older roster still waiting.
   * A refusal because another process has the file open is tried again shortly,
   * without blocking the interface, and is reported only when it lasts.
   */
  private saveRoster(handle: HostStateHandle, save: RosterSave): boolean {
    this.refusedRosterSave = undefined;
    if (handle.persist(save.roster)) {
      this.lastPersistedRoster = save.serialized;
      this.pruneCommittedRosterAssociations();
      return true;
    }
    save.attempts += 1;
    if (handle.saveRefused === true && save.attempts < REPLACE_ATTEMPTS) {
      this.refusedRosterSave = save;
      const retry = (): void => {
        if (this.refusedRosterSave === save) this.saveRoster(handle, save);
      };
      const schedule = this.ports.schedule;
      if (schedule !== undefined) schedule(retry, REPLACE_RETRY_MS);
      else setTimeout(retry, REPLACE_RETRY_MS);
    } else if (!this.rosterSaveFailureNoted) {
      const sidebar = this.ports.sidebar();
      if (sidebar && !this.ports.shutdownRequested()) {
        this.rosterSaveFailureNoted = true;
        sidebar.showError(ROSTER_SAVE_FAILURE_MESSAGE);
        this.ports.redraw();
      }
    }
    return false;
  }

  /**
   * Only a positively read or successfully committed roster authorizes removal.
   * A slot left out by the size limits remains in this canonical membership.
   */
  private pruneCommittedRosterAssociations(): void {
    const state = this.ports.handle();
    const agentDir = this.ports.agentDir();
    if (state === undefined || state.problem !== undefined || typeof agentDir !== "string" || agentDir === "") return;
    const ids = [...this.ports.localSlotIds()].sort();
    const membership = JSON.stringify(ids);
    if (this.lastPrunedSlotMembership === membership) return;
    this.lastPrunedSlotMembership = membership;
    const generation = ++this.rosterPruneGeneration;
    const stillCurrent = (): boolean => !this.ports.shutdownRequested()
      && this.ports.handle() === state && this.rosterPruneGeneration === generation;
    void (async () => {
      const retained = new Set(ids);
      const awaitRemovedSlotHandoffs = this.ports.awaitRemovedSlotHandoffs;
      await awaitRemovedSlotHandoffs?.(retained);
      if (stillCurrent()) {
        const pruneAssociations = this.pruneAssociations;
        await pruneAssociations(sessionHostStateDir(agentDir), retained, stillCurrent);
      }
    })().catch(() => {
      if (stillCurrent()) this.lastPrunedSlotMembership = undefined;
    });
  }
}
