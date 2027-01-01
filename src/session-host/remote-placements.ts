import { isRoutedPeerHostId } from "./peer-destination-id";
import type { PeerUiHost, PeerUiSnapshot } from "./peer-ui-protocol";
import type { RemotePresentationIdentity } from "./presentation-roster";
import {
  isValidRosterRemoteHostId,
  isValidRosterRemoteOwnerId,
  type RemoteRosterEntry,
} from "./roster-store";

/**
 * How long a paired host must keep one roster current before a remembered card it
 * does not list counts as gone (#1292). A host that just started lists its sessions
 * one by one as it restores them, so an early roster is no proof.
 */
export const REMOTE_ROSTER_SETTLE_MS = 15 * 60_000;
/** Days an absent remote card keeps its position after its owner last listed it (#1292). */
export const REMOTE_PLACEMENT_EXPIRY_DAYS = 30;

/** The two clocks placement evidence is measured with. */
export interface RosterClock {
  /** Monotonic milliseconds of this process. */
  now(): number;
  /** Today, in whole days since the Unix epoch. */
  today(): number;
}

export const SYSTEM_ROSTER_CLOCK: RosterClock = Object.freeze({
  now: () => performance.now(),
  today: () => Math.floor(Date.now() / 86_400_000),
});

/**
 * The remote positions of the canonical sequence. Only the sequence's own owner
 * supplies it: this module decides which remote cards still hold a position, and
 * never sees or moves a local one.
 */
export interface RemotePositions {
  /** The remembered remote identities, in canonical order. */
  identities(): readonly RemotePresentationIdentity[];
  /** Append one first-seen identity. Returns whether a position was added. */
  remember(identity: RemotePresentationIdentity): boolean;
  forget(identity: RemotePresentationIdentity): void;
}

/** One remote card's exact current owner run and row. */
export interface RemoteCardKey {
  readonly hostId: string;
  readonly hostRunId: string | null;
  readonly rowId: string;
}

/**
 * One remote card's CURRENT runtime placement binding (#477): the presentation
 * identity this host remembers for it, plus the exact owner run and row id of
 * the card that carries it right now. It is derived from the current peer UI
 * snapshot on every read, never stored, and never a second roster: the runtime
 * pair stays the selection, input, and action target, and the identity is only
 * a position.
 */
interface RemotePlacementBinding {
  readonly identity: RemotePresentationIdentity;
  readonly card: RemoteCardKey;
}

/** One projected remote roster row, typed through the peer UI DTO boundary. */
type RemoteRosterRow = NonNullable<PeerUiHost["roster"]["rows"]>[number];

interface ListedCard {
  readonly hostRunId: string | null;
  readonly active: boolean;
}

/** Collision-free key of one remote presentation identity (never persisted). */
function identityKeyOf(identity: RemotePresentationIdentity): string {
  return JSON.stringify(["remote", identity.hostId, identity.owner.kind, identity.owner.id]);
}

/** Collision-free key of one remote runtime card identity (never persisted). */
function cardKeyOf(card: RemoteCardKey): string {
  return JSON.stringify(["remote", card.hostId, card.hostRunId, card.rowId]);
}

/** The exact owner run of one host's last complete roster observation. */
function observedRosterRunId(host: PeerUiHost): string | null {
  const value = host.roster.hostRunId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Whether one local or remote row's session has ended, rather than starting or running. */
export function rowEnded(row: { readonly hasLiveProcess: boolean; readonly lifecycle: string }): boolean {
  return !row.hasLiveProcess && (row.lifecycle === "exited" || row.lifecycle === "error");
}

/**
 * The presentation identity one currently projected remote row carries.
 *
 * A row whose owner negotiated the roster-slot capability names the owner's
 * already-durable slot, which is exactly why it keeps its position across the
 * owner's absence, reconnect, and restart. An older owner names no slot, so
 * the identity is a JSON tuple naming BOTH the exact observed owner run and
 * the row id: a row id reused on a new owner run is a DIFFERENT identity and
 * is appended as a new card, never aliased onto the old one. The host part is
 * this viewer's own saved-destination handle. Nothing is matched by label,
 * workspace path, or conversation, and an identity outside the store's bounds
 * is not remembered at all rather than guessed into a position.
 */
function identityOfRow(
  hostId: string,
  hostRunId: string | null,
  row: RemoteRosterRow,
): RemotePresentationIdentity | undefined {
  if (!isValidRosterRemoteHostId(hostId)) return undefined;
  const durableSlot = row.rosterSlotId;
  if (durableSlot !== undefined) {
    if (!isValidRosterRemoteOwnerId(durableSlot)) return undefined;
    return { kind: "remote", hostId, owner: { kind: "slot", id: durableSlot } };
  }
  if (typeof row.id !== "string" || row.id.length === 0) return undefined;
  // `null` and the string "null" render differently in JSON, so the tuple is
  // injective over (owner run or none) x row id.
  const legacyRuntimeId = JSON.stringify([hostRunId, row.id]);
  if (!isValidRosterRemoteOwnerId(legacyRuntimeId)) return undefined;
  return { kind: "remote", hostId, owner: { kind: "runtime", id: legacyRuntimeId } };
}

/**
 * Every remote card one snapshot lists, by presentation identity: the owner run
 * it was observed in, and whether it is active (its owner is current and its
 * session has not ended). Derived on each read and never stored.
 */
function listedCards(snapshot: PeerUiSnapshot | undefined): Map<string, ListedCard> {
  const listed = new Map<string, ListedCard>();
  for (const host of snapshot?.hosts ?? []) {
    const hostRunId = observedRosterRunId(host);
    for (const row of host.roster.rows ?? []) {
      const identity = identityOfRow(host.id, hostRunId, row);
      if (identity === undefined) continue;
      const key = identityKeyOf(identity);
      const active = listed.get(key)?.active === true || (host.roster.state !== "stale" && !rowEnded(row));
      listed.set(key, { hostRunId, active });
    }
  }
  return listed;
}

/**
 * Which remote cards hold a position in this host's roster, and the evidence
 * that lets one go: how long each paired run has been current, the day each card
 * was last listed, and the daily wait before anything expires.
 */
export class RemotePlacements {
  /** Since when each paired host's CURRENT run has been continuously current here (#1292). */
  private readonly currentSince = new Map<string, { readonly hostRunId: string; readonly since: number }>();
  /** The day each remembered card was last listed by its current owner, by identity key (#1292). */
  private readonly lastSeenDays = new Map<string, number>();
  /** When this run first checked for expired cards on the current day (#1292). */
  private expiryWait: { readonly day: number; readonly since: number } | undefined;

  constructor(
    private readonly positions: RemotePositions,
    /** The peer UI snapshot this host currently shows, read live. */
    private readonly snapshot: () => PeerUiSnapshot | undefined,
    private readonly clock: RosterClock,
  ) {}

  /** Take back one position and its recorded day from the stored roster. */
  recall(entry: RemoteRosterEntry): void {
    const identity = { kind: "remote" as const, hostId: entry.hostId, owner: { kind: entry.owner.kind, id: entry.owner.id } };
    this.positions.remember(identity);
    if (entry.lastSeenDay !== undefined) this.lastSeenDays.set(identityKeyOf(identity), entry.lastSeenDay);
  }

  /** Start counting now for entries stored before the day was recorded. */
  dateUndated(): void {
    const today = this.clock.today();
    for (const identity of this.positions.identities()) {
      const key = identityKeyOf(identity);
      if (!this.lastSeenDays.has(key)) this.lastSeenDays.set(key, today);
    }
  }

  /**
   * Bring the remote positions up to date with the cards the given snapshot
   * shows, called only AFTER the sidebar accepted that same snapshot, so a
   * rebuild the sidebar refused never spends the first observation of an
   * identity the next accepted snapshot still shows. New identities append in
   * arrival (source) order; an already observed one is never re-appended, moved,
   * or reordered.
   *
   * An absent card keeps its position until its session is known to be gone
   * (#1292): losing a host, or restarting either side, proves nothing. It is gone
   * when
   * - its host is neither listed, nor saved, nor one that can return under the
   *   same id through another host;
   * - its host is current and the card names an owner run and row, which a later
   *   roster can never bring back;
   * - its host is current and dropped the card within the run that listed it; or
   * - its host has been current for {@link REMOTE_ROSTER_SETTLE_MS} without it.
   *
   * One whose host never returns expires instead ({@link forgetExpired}).
   * Returns whether any position was added or forgotten.
   */
  observe(snapshot: PeerUiSnapshot, previous: PeerUiSnapshot | undefined): boolean {
    const hosts = snapshot.hosts;
    // `null` means the saved destinations are not loaded: nothing is known yet.
    if (hosts === null) return false;
    let changed = false;
    const currentRuns = this.trackCurrentRuns(hosts);
    const known = new Set([...hosts, ...(snapshot.savedHosts ?? [])].map((host) => host.id));
    const listed = listedCards(snapshot);
    const listedBefore = listedCards(previous);
    for (const identity of this.positions.identities()) {
      const { hostId, owner } = identity;
      const key = identityKeyOf(identity);
      if (listed.has(key)) continue;
      const current = currentRuns.get(hostId);
      const gone = current === undefined
        ? !known.has(hostId) && !isRoutedPeerHostId(hostId)
        : owner.kind === "runtime" || current.settled || listedBefore.get(key)?.hostRunId === current.hostRunId;
      if (!gone) continue;
      this.forget(identity, key);
      changed = true;
    }
    for (const host of hosts) {
      const rows = host.roster.rows;
      // `null` means no complete observation: not an empty roster, and no
      // evidence about any identity this host already remembers.
      if (rows === null) continue;
      const hostRunId = observedRosterRunId(host);
      for (const row of rows) {
        const identity = identityOfRow(host.id, hostRunId, row);
        if (identity === undefined) continue;
        if (this.positions.remember(identity)) changed = true;
        // At most one write a day: only the day is kept.
        const key = identityKeyOf(identity);
        const today = this.clock.today();
        if (host.roster.state === "current" && (this.lastSeenDays.get(key) ?? -1) < today) {
          this.lastSeenDays.set(key, today);
          changed = true;
        }
      }
    }
    // Checked on every snapshot: on a viewer with no session of its own, nothing
    // else would check again once the day's wait is over.
    return this.forgetExpired() || changed;
  }

  /**
   * Forget every absent card its owner has not listed for
   * {@link REMOTE_PLACEMENT_EXPIRY_DAYS}. Each day starts with time for paired hosts
   * to reconnect, so a viewer that was itself closed or asleep for that long, or
   * whose clock was just corrected, loses nothing. Returns whether any was forgotten.
   */
  forgetExpired(): boolean {
    if ((this.snapshot()?.hosts ?? null) === null) return false;
    const now = this.clock.now();
    const today = this.clock.today();
    if (this.expiryWait?.day !== today) this.expiryWait = { day: today, since: now };
    if (now - this.expiryWait.since < REMOTE_ROSTER_SETTLE_MS) return false;
    let changed = false;
    const oldest = today - REMOTE_PLACEMENT_EXPIRY_DAYS;
    let listed: Map<string, ListedCard> | undefined;
    for (const identity of this.positions.identities()) {
      const key = identityKeyOf(identity);
      if ((this.lastSeenDays.get(key) ?? oldest) >= oldest) continue;
      listed ??= listedCards(this.snapshot());
      if (listed.has(key)) continue;
      this.forget(identity, key);
      changed = true;
    }
    return changed;
  }

  /**
   * How each remembered card is stored, read against the one snapshot current
   * when the projection begins: durable identity and last-listed day only, and
   * whether its session is active now.
   */
  projector(): (identity: RemotePresentationIdentity) => { readonly entry: RemoteRosterEntry; readonly active: boolean } {
    const listed = listedCards(this.snapshot());
    return (identity) => {
      const key = identityKeyOf(identity);
      const lastSeenDay = this.lastSeenDays.get(key);
      return {
        entry: {
          kind: "remote",
          hostId: identity.hostId,
          owner: { kind: identity.owner.kind, id: identity.owner.id },
          ...(lastSeenDay === undefined ? {} : { lastSeenDay }),
        },
        active: listed.get(key)?.active === true,
      };
    };
  }

  /** The exact current card of each remembered identity, or nothing while it is absent or ambiguous. */
  cardResolver(): (identity: RemotePresentationIdentity) => RemoteCardKey | undefined {
    const bindings = this.bindings();
    return (identity) => bindings.get(identityKeyOf(identity))?.card;
  }

  /** The presentation identity the exact current owner run and row carries, when unambiguous. */
  identityFor(card: RemoteCardKey): RemotePresentationIdentity | undefined {
    const wanted = cardKeyOf(card);
    let identity: RemotePresentationIdentity | undefined;
    for (const binding of this.bindings().values()) {
      if (cardKeyOf(binding.card) === wanted) identity = binding.identity;
    }
    return identity;
  }

  private forget(identity: RemotePresentationIdentity, key: string): void {
    this.positions.forget(identity);
    this.lastSeenDays.delete(key);
  }

  /** Restart the settle clock of every host whose current run changed or went away. */
  private trackCurrentRuns(
    hosts: readonly PeerUiHost[],
  ): ReadonlyMap<string, { readonly hostRunId: string; readonly settled: boolean }> {
    const now = this.clock.now();
    const currentRuns = new Map<string, { readonly hostRunId: string; readonly settled: boolean }>();
    for (const host of hosts) {
      const hostRunId = observedRosterRunId(host);
      if (host.roster.state !== "current" || host.roster.rows === null || hostRunId === null) continue;
      let current = this.currentSince.get(host.id);
      if (current?.hostRunId !== hostRunId) {
        current = { hostRunId, since: now };
        this.currentSince.set(host.id, current);
      }
      currentRuns.set(host.id, { hostRunId, settled: now - current.since >= REMOTE_ROSTER_SETTLE_MS });
    }
    for (const hostId of [...this.currentSince.keys()]) {
      if (!currentRuns.has(hostId)) this.currentSince.delete(hostId);
    }
    return currentRuns;
  }

  /**
   * Every unambiguous mapping between a remote presentation identity and the
   * exact runtime card carrying it right now, derived from the CURRENT snapshot
   * on this read and never stored. Two visible rows of one owner that name the
   * same durable slot are ambiguous: neither one is guessed, converted to the
   * other, or used to retarget a move, so that identity simply has no runtime
   * binding while both live cards keep behaving exactly as before.
   */
  private bindings(): ReadonlyMap<string, RemotePlacementBinding> {
    const byIdentity = new Map<string, RemotePlacementBinding>();
    const ambiguous = new Set<string>();
    for (const host of this.snapshot()?.hosts ?? []) {
      const rows = host.roster.rows;
      if (rows === null) continue;
      const hostRunId = observedRosterRunId(host);
      for (const row of rows) {
        const identity = identityOfRow(host.id, hostRunId, row);
        if (identity === undefined) continue;
        const key = identityKeyOf(identity);
        if (ambiguous.has(key)) continue;
        if (byIdentity.has(key)) {
          // A duplicate durable slot: refuse the placement binding entirely
          // rather than pick one of the two rows.
          byIdentity.delete(key);
          ambiguous.add(key);
          continue;
        }
        byIdentity.set(key, { identity, card: { hostId: identity.hostId, hostRunId, rowId: row.id } });
      }
    }
    return byIdentity;
  }
}
