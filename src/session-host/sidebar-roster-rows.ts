/**
 * What the left roster lists, as pure values: the validated copy of each row
 * Main hands over, the projection of local rows, paired hosts' rows, and host
 * rows into one ordered list, and the identities that decide whether a drawn
 * row still names the same target. Nothing here holds state or reads a clock.
 */
import { isSavedRowRecovery, type SavedRowRecovery } from "./network/peer-recover";
import type { PeerUiHost } from "./peer-ui-protocol";
import { isValidNativeSessionId, isValidRenameName } from "./protocol";
import { isSessionBackend } from "./session-backend";
import {
  LIFECYCLE_VALUES,
  copyCallbackDeliveryFields,
  copyStatusSupportFields,
  sanitizeCount,
} from "./sidebar-dto-fields";
import type { SidebarPeerHost } from "./sidebar-peer-snapshot";
import type {
  SidebarItem,
  SidebarMainOwnerKey,
  SidebarRemoteEntry,
  SidebarRemoteRosterRow,
} from "./sidebar-roster-types";
import type { TerminalDiagnosticsWarningView } from "./terminal-diagnostics";

export const ENTRY_NEW_KEY = "new";
const ENTRY_QUIT_KEY = "quit";
const ENTRY_SAVED_KEY = "saved";
/** The single grouped Settings entry (#613); its submenus reuse existing panes. */
const ENTRY_SETTINGS_KEY = "settings";
const ENTRY_DIAGNOSTICS_KEY = "terminal-diagnostics";
/** Namespace of projected remote cards; never a local item id namespace. */
const REMOTE_ENTRY_KEY_PREFIX = "remote:";
const ITEM_KEY_PREFIX = "item:";

export interface RosterEntry {
  /** Internal key; real item ids are namespaced with "item:" to stay unique. */
  readonly key: string;
  readonly kind:
    | "item"
    | "remote"
    | "saved"
    | "new"
    | "quit"
    | "settings"
    | "diagnostics";
  readonly item?: SidebarItem;
  /** Structured remote facts; present only for kind "remote". */
  readonly remote?: SidebarRemoteEntry;
  /** Warning snapshot rendered by a `diagnostics` entry (display and clear fence). */
  readonly warning?: TerminalDiagnosticsWarningView;
}

/**
 * Stable composite key for one remote card: owner host id plus owner row id,
 * length-prefixed so two different (host, row) pairs can never share a key even
 * when either value contains separators. The structured `SidebarRemoteEntry`
 * fields remain the authority for what a card names; this key is only map,
 * expansion, and selection identity.
 */
export function remoteRosterEntryKey(hostId: string, rowId: string): string {
  return `${REMOTE_ENTRY_KEY_PREFIX}${hostId.length}:${hostId}:${rowId}`;
}

/** Exact native-session tuple/epoch identity, or null when none was observed. */
function remoteNativeSessionIdentity(row: SidebarRemoteRosterRow): readonly [string, number] | null {
  const native = row.nativeSession;
  return native === null ? null : [native.sessionId, native.epoch];
}

/**
 * True when a captured remote card still names the same owner target: the same
 * host, the same exact (or absent) owner run, the same owner row id, the same
 * lifecycle/process observation, the same confirmed recovery offer, the same
 * native-session tuple/epoch, and the same current-vs-stale observation. Display-only facts (activity, counts,
 * error text) are not target identity.
 */
function sameRemoteEntry(a: SidebarRemoteEntry, b: SidebarRemoteEntry): boolean {
  return a.hostId === b.hostId
    && a.hostRunId === b.hostRunId
    && a.rosterState === b.rosterState
    && a.hostLabel === b.hostLabel
    && a.relayLabel === b.relayLabel
    && a.row.id === b.row.id
    && a.row.lifecycle === b.row.lifecycle
    && a.row.hasLiveProcess === b.row.hasLiveProcess
    && remoteRecoveryOffer(a) === remoteRecoveryOffer(b)
    && JSON.stringify(remoteNativeSessionIdentity(a.row))
      === JSON.stringify(remoteNativeSessionIdentity(b.row));
}

/**
 * #922: the recovery a paired card offers: exactly what its owner confirmed, only
 * on a current observation of one exact run and never on a row with a live process.
 */
export function remoteRecoveryOffer(remote: SidebarRemoteEntry): SavedRowRecovery | undefined {
  return remote.rosterState === "current" && remote.hostRunId !== null && remote.row.hasLiveProcess !== true
    && isSavedRowRecovery(remote.row.recovery) ? remote.row.recovery : undefined;
}

function remoteEntryActivationIdentity(entryKey: string, remote: SidebarRemoteEntry): readonly unknown[] {
  return [entryKey, "remote", remote.hostId, remote.hostRunId, remote.rosterState,
    remote.hostLabel, remote.relayLabel ?? null, remote.row.id, remote.row.lifecycle, remote.row.hasLiveProcess,
    remoteRecoveryOffer(remote) ?? null,
    remoteNativeSessionIdentity(remote.row)];
}

// updateItems rebuilds bounded DTO snapshots even when their content is
// unchanged; a skipped frame may keep the prior emitted map active. Compare
// the activation identity and safety state, not display/telemetry metadata.
export function sameRosterEntry(a: RosterEntry, b: RosterEntry): boolean {
  if (a.key !== b.key || a.kind !== b.kind) return false;
  if (a.kind === "remote" || b.kind === "remote") {
    return a.remote !== undefined && b.remote !== undefined && sameRemoteEntry(a.remote, b.remote);
  }
  if (a.item === undefined || b.item === undefined) return a.item === b.item;
  return a.item.id === b.item.id
    && a.item.lifecycle === b.item.lifecycle
    && (a.item.unavailable === true) === (b.item.unavailable === true)
    // #912: the dedicated Retry offer changes the drawn card, so what matters is
    // the EFFECTIVE eligibility (flag AND backend AND state), not the raw flag:
    // an offer that appeared or was withdrawn since the drawn frame is a
    // different activation target, never the same one retargeted.
    && offersNativeRowRetry(a.item) === offersNativeRowRetry(b.item)
    && a.item.hasLiveProcess === b.item.hasLiveProcess
    && (a.item.lifecycle !== "exited"
      || (a.item.nativeSession?.sessionId === b.item.nativeSession?.sessionId
        && a.item.nativeSession?.epoch === b.item.nativeSession?.epoch));
}

export function rosterActivationIdentity(entry: RosterEntry): readonly unknown[] {
  if (entry.kind === "remote" && entry.remote !== undefined) {
    return remoteEntryActivationIdentity(entry.key, entry.remote);
  }
  const item = entry.item;
  return item === undefined
    ? [entry.key, entry.kind]
    : [entry.key, entry.kind, item.id, item.lifecycle, item.unavailable === true,
      offersNativeRowRetry(item),
      item.hasLiveProcess, item.lifecycle === "exited"
        ? [item.nativeSession?.sessionId ?? null, item.nativeSession?.epoch ?? null]
        : null];
}

/**
 * Collision-safe identity of one left-roster session card as a canonical owner
 * key. Every part is length-prefixed, so a local item id, an owner host id, an
 * owner row id, and the exact owner run can never be confused with one another
 * (host `a` + row `bc` and host `ab` + row `c` are different identities, and one
 * local id cannot impersonate a remote pair). A different owner run is a
 * different identity: a reconnected owner's card is the same card only while its
 * run matches exactly, `null` included.
 */
function sessionOrderKey(owner: SidebarMainOwnerKey): string {
  if (owner.kind === "local") return `l${owner.id.length}:${owner.id}`;
  const run = owner.hostRunId ?? "";
  return `r${owner.hostId.length}:${owner.hostId}:${owner.rowId.length}:${owner.rowId}`
    + `${owner.hostRunId === null ? "n" : "r"}${run.length}:${run}`;
}

/** The canonical owner key one session card names; undefined for a non-session row. */
function sessionOwnerKey(entry: RosterEntry | undefined): SidebarMainOwnerKey | undefined {
  if (entry === undefined) return undefined;
  if (entry.kind === "item" && entry.item !== undefined) return { kind: "local", id: entry.item.id };
  if (entry.kind === "remote" && entry.remote !== undefined) {
    return {
      kind: "remote",
      hostId: entry.remote.hostId,
      hostRunId: entry.remote.hostRunId,
      rowId: entry.remote.row.id,
    };
  }
  return undefined;
}

/** True only for a left-roster SESSION card (a local row or a projected remote card). */
export function isSessionRosterEntry(entry: RosterEntry | undefined): boolean {
  return entry !== undefined && (entry.kind === "item" || entry.kind === "remote");
}

/**
 * The key of the LAST session card of one roster projection, or undefined when
 * it holds none. Host action, Network, and diagnostic rows never participate:
 * they keep their own relative order after every session card, so the end of
 * the session list is never the end of the drawn list.
 */
export function sessionListTailKey(entries: readonly RosterEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (isSessionRosterEntry(entries[index])) return entries[index].key;
  }
  return undefined;
}

/**
 * Validates one element of Main's read-only order view. Anything malformed is
 * ignored rather than guessed: a missing or wrong-typed part can never be
 * defaulted into an identity that reorders a real card.
 */
function normalizeSessionOrderKey(value: unknown): SidebarMainOwnerKey | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const owner = value as Record<string, unknown>;
  if (owner.kind === "local") {
    return typeof owner.id === "string" && owner.id.length > 0
      ? { kind: "local", id: owner.id }
      : undefined;
  }
  if (owner.kind === "remote") {
    if (typeof owner.hostId !== "string" || owner.hostId.length === 0) return undefined;
    if (typeof owner.rowId !== "string" || owner.rowId.length === 0) return undefined;
    if (owner.hostRunId !== null && typeof owner.hostRunId !== "string") return undefined;
    return {
      kind: "remote",
      hostId: owner.hostId,
      hostRunId: owner.hostRunId as string | null,
      rowId: owner.rowId,
    };
  }
  return undefined;
}

export function requiresQuitConfirmation(item: SidebarItem): boolean {
  return (
    item.lifecycle === "starting" ||
    item.lifecycle === "alive" ||
    item.hasLiveProcess === true
  );
}

/**
 * #912, #922: the ONE eligibility rule for the dedicated exact-slot recovery, the
 * same for every backend. Main is the authority that a row's exact saved
 * conversation can be reopened, and it marks exactly those rows. The sidebar's own
 * guard keeps the offer honest about what it may draw and act on: a flagged row
 * that is live or starting keeps its existing behavior exactly, so a mis-set flag
 * can never make a live row look stopped or replace a real process.
 */
export function offersNativeRowRetry(item: SidebarItem): boolean {
  return item.retryNativeRestore === true
    // Fail closed on an owned process: only a row this host positively reports
    // as holding no live PTY is offered, so the dedicated action can never be
    // aimed at a running session.
    && item.hasLiveProcess !== true
    && (item.unavailable === true || item.lifecycle === "exited");
}

/**
 * Complete idleness, positively observed: every activity category and modal
 * input known-false or known-zero. Unknown (null) states or counts are never
 * idle. The caller already established hasLiveProcess === true. This reads the
 * conservative OWNERSHIP channel, deliberately not the displayed
 * activity-intent counts: retained cleanup/recovery work still requires
 * confirmation before a stop or removal.
 */
export function isCompleteIdle(item: {
  readonly busy: boolean | null;
  readonly pendingInput: boolean | null;
  readonly inputSurface: boolean;
  readonly backgroundTasks?: number | null;
  readonly backgroundShells?: number | null;
}): boolean {
  return (
    item.busy === false &&
    item.pendingInput === false &&
    item.inputSurface === false &&
    sanitizeCount(item.backgroundTasks) === 0 &&
    sanitizeCount(item.backgroundShells) === 0
  );
}

export function copyRosterItem(item: SidebarItem): SidebarItem {
  if (typeof item !== "object" || item === null) {
    throw new Error("SidebarItem must be an object");
  }
  if (typeof item.id !== "string" || item.id.length === 0) {
    throw new Error("SidebarItem.id must be a nonempty string");
  }
  if (typeof item.lifecycle !== "string" || !LIFECYCLE_VALUES.has(item.lifecycle)) {
    throw new Error(
      `SidebarItem.lifecycle must be a known lifecycle, got ${JSON.stringify(item.lifecycle)}`,
    );
  }
  if (item.busy !== null && typeof item.busy !== "boolean") {
    throw new Error("SidebarItem.busy must be a boolean or null");
  }
  if (item.pendingInput !== null && typeof item.pendingInput !== "boolean") {
    throw new Error("SidebarItem.pendingInput must be a boolean or null");
  }
  if (typeof item.inputSurface !== "boolean") {
    throw new Error("SidebarItem.inputSurface must be a boolean");
  }
  if (item.hasLiveProcess !== undefined && typeof item.hasLiveProcess !== "boolean") {
    throw new Error("SidebarItem.hasLiveProcess must be a boolean when provided");
  }
  return {
    id: item.id,
    label: typeof item.label === "string" ? item.label : "",
    workspace: typeof item.workspace === "string" ? item.workspace : "",
    agentDir: typeof item.agentDir === "string" ? item.agentDir : "",
    lifecycle: item.lifecycle,
    ...(typeof item.hasLiveProcess === "boolean" ? { hasLiveProcess: item.hasLiveProcess } : {}),
    ...(item.unavailable === true ? { unavailable: true } : {}),
    ...(isSessionBackend(item.backend) ? { backend: item.backend } : {}),
    ...(item.retryNativeRestore === true ? { retryNativeRestore: true } : {}),
    ...(item.restoreWaiting === true ? { restoreWaiting: true } : {}),
    busy: item.busy,
    pendingInput: item.pendingInput,
    inputSurface: item.inputSurface,
    activity: Array.isArray(item.activity) ? [...item.activity] : [],
    ...(item.nativeSession === null ? { nativeSession: null }
      : item.nativeSession && isValidNativeSessionId(item.nativeSession.sessionId)
        && Number.isSafeInteger(item.nativeSession.epoch) && item.nativeSession.epoch > 0
        && isValidRenameName(item.nativeSession.name)
        ? { nativeSession: { ...item.nativeSession } }
        : {}),
    ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}),
    backgroundTasks: sanitizeCount(item.backgroundTasks),
    backgroundShells: sanitizeCount(item.backgroundShells),
    activeTasks: sanitizeCount(item.activeTasks),
    activeShells: sanitizeCount(item.activeShells),
    ...copyStatusSupportFields(item.statusSupport),
    ...copyCallbackDeliveryFields(item.callbackDelivery),
  };
}

/**
 * The exact opaque owner-run id the coordinator reported for this host's row
 * projection, read with a safe optional presence/type check so an older DTO or
 * a test fake stays backward compatible. The value is returned exactly as
 * observed (never normalized, defaulted, or guessed); anything else is null.
 */
export function peerHostRosterRunId(host: PeerUiHost): string | null {
  const roster = host.roster as SidebarPeerHost["roster"];
  const value = roster.hostRunId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The local item id one entry key names, or undefined for every other row. */
export function itemIdOfKey(key: string): string | undefined {
  return key.startsWith(ITEM_KEY_PREFIX) ? key.slice(ITEM_KEY_PREFIX.length) : undefined;
}

/** Everything one rebuild of the list is derived from. */
export interface RosterSources {
  readonly items: readonly SidebarItem[];
  readonly hosts: readonly PeerUiHost[];
  readonly warning: TerminalDiagnosticsWarningView | undefined;
  /** One defensive read of Main's order view: runtime identities, never slots. */
  readonly readOrder: () => readonly SidebarMainOwnerKey[];
  readonly settingsOffered: () => boolean;
}

/** The complete list in committed order: session cards first, then the host's own rows. */
export function projectRoster(sources: RosterSources): RosterEntry[] {
  return [
    ...inSessionOrder([
      ...sources.items.map((item): RosterEntry => ({ key: ITEM_KEY_PREFIX + item.id, kind: "item", item })),
      // Remote cards are a display projection of the SAME attached peer
      // snapshot the Network pane renders. Local rows keep their existing order
      // and the projection preserves the DTO's host order and each host's own
      // row order: no sorting, deduplication, cache, or new authority.
      ...projectRemoteRows(sources.hosts),
    ], sources.readOrder()),
    // Non-session rows keep their existing relative order AFTER every session
    // card, whatever the session order is: they are never reordered, grouped,
    // or moved by a move mode, a drag, or Main's order view.
    ...(sources.warning === undefined
      ? []
      : [{ key: ENTRY_DIAGNOSTICS_KEY, kind: "diagnostics" as const, warning: sources.warning }]),
    { key: ENTRY_SAVED_KEY, kind: "saved" },
    { key: ENTRY_NEW_KEY, kind: "new" },
    // ONE grouped Settings entry (#613): Theme, Network, and Host shortcuts are
    // its submenus. It appears exactly when at least one of them is available
    // under its own authority, and it sits between New session and Quit host, so
    // the destructive host action stays the LAST row.
    ...(sources.settingsOffered() ? [{ key: ENTRY_SETTINGS_KEY, kind: "settings" as const }] : []),
    { key: ENTRY_QUIT_KEY, kind: "quit" },
  ];
}

/**
 * Places the named identities that have a card in the view's order. Identities
 * it names without a card add nothing (a card is never invented), and cards it
 * does not name — a first-observed row, a card whose owner run changed — keep
 * their existing source order after the named ones.
 */
function inSessionOrder(sessions: RosterEntry[], view: readonly SidebarMainOwnerKey[]): RosterEntry[] {
  if (view.length === 0) return sessions;
  const byOwner = new Map<string, RosterEntry>();
  for (const entry of sessions) {
    const owner = sessionOwnerKey(entry);
    if (owner === undefined) continue;
    const key = sessionOrderKey(owner);
    if (!byOwner.has(key)) byOwner.set(key, entry);
  }
  const ordered: RosterEntry[] = [];
  const placed = new Set<string>();
  for (const owner of view) {
    const entry = byOwner.get(sessionOrderKey(owner));
    if (entry === undefined || placed.has(entry.key)) continue;
    placed.add(entry.key);
    ordered.push(entry);
  }
  for (const entry of sessions) {
    if (!placed.has(entry.key)) ordered.push(entry);
  }
  return ordered;
}

/** One defensive read of a host order view; anything unusable means "no reordering". */
export function readSessionOrder(read: (() => unknown) | undefined): readonly SidebarMainOwnerKey[] {
  if (read === undefined) return [];
  const keys: SidebarMainOwnerKey[] = [];
  try {
    const value = read();
    if (!Array.isArray(value)) return [];
    for (const candidate of value) {
      const owner = normalizeSessionOrderKey(candidate);
      if (owner !== undefined) keys.push(owner);
    }
  } catch {
    // A failing host view is not permission to invent an order, and it can
    // never break a rebuild or partially reorder it: the source order stands.
    return [];
  }
  return keys;
}

/**
 * One typed card per observed remote roster row. `rows: null` means "no
 * complete observation" and contributes no cards at all; a `stale` host
 * projection is marked stale rather than refreshed, reconnected, or guessed.
 */
function projectRemoteRows(hosts: readonly PeerUiHost[]): RosterEntry[] {
  const entries: RosterEntry[] = [];
  for (const host of hosts) {
    const rows = host.roster.rows;
    if (rows === null) continue;
    const rosterState: "current" | "stale" = host.roster.state === "stale" ? "stale" : "current";
    const hostRunId = peerHostRosterRunId(host);
    for (const row of rows) {
      entries.push({
        key: remoteRosterEntryKey(host.id, row.id),
        kind: "remote",
        remote: {
          hostId: host.id,
          hostLabel: host.label,
          hostRunId,
          rosterState,
          row,
          ...(host.relayLabel === undefined ? {} : { relayLabel: host.relayLabel }),
          ...(host.roster.backendReported === false ? { backendReported: false } : {}),
        },
      });
    }
  }
  return entries;
}

/** The committed order as one comparable value: a map drawn under another order is stale. */
export function rosterSignature(entries: readonly RosterEntry[]): string {
  return JSON.stringify(entries.map((entry) => entry.key));
}

/**
 * Collision-safe signature of the listed session cards and their owner runs,
 * whatever their order. It is only compared with the baseline an unfinished
 * move or press started from; it never stores an order or becomes a second
 * roster.
 */
export function sessionMembership(entries: readonly RosterEntry[]): string {
  const keys: string[] = [];
  for (const entry of entries) {
    const owner = sessionOwnerKey(entry);
    if (owner !== undefined) keys.push(sessionOrderKey(owner));
  }
  keys.sort();
  return keys.map((key) => `${key.length}:${key}`).join("");
}

/** The frozen runtime identity of one session card: its key and its exact owner. */
export interface SessionCardId {
  readonly key: string;
  readonly orderKey: string;
}

export function sessionCardId(entry: RosterEntry | undefined): SessionCardId | undefined {
  const owner = sessionOwnerKey(entry);
  return entry === undefined || owner === undefined ? undefined : { key: entry.key, orderKey: sessionOrderKey(owner) };
}

/** The owner one frozen card identity still names in this list, or undefined. */
export function liveSessionOwner(entries: readonly RosterEntry[], id: SessionCardId): SidebarMainOwnerKey | undefined {
  const owner = sessionOwnerKey(entries.find((candidate) => candidate.key === id.key));
  return owner !== undefined && sessionOrderKey(owner) === id.orderKey ? owner : undefined;
}
