/**
 * The bounded defensive copy the session-host sidebar takes of each attached
 * Network snapshot. The module is pure and imports nothing from the sidebar,
 * which keeps the copied snapshot, its reconciliation, and every label, policy,
 * and action drawn from it.
 */
import { parseHostObservation } from "./host-observation";
import { isSavedRowRecovery } from "./network/peer-recover";
import { isNativeNameSelection } from "./network/peer-rename";
import { MAX_PEER_DESTINATIONS } from "./peer-destination-id";
import {
  PEER_UI_STORAGE_OBJECTS,
  PEER_UI_STORAGE_REASONS,
  type PeerUiConsent,
  type PeerUiHost,
  type PeerUiHostNativeCli,
  type PeerUiHostSaved,
  type PeerUiSettings,
  type PeerUiSnapshot,
  type PeerUiStorage,
  type PeerUiStorageObject,
  type PeerUiStorageProblem,
  type PeerUiStorageReason,
  type PeerUiStorageRepair,
  type PeerUiStorageTarget,
  type PeerUiTrustedPeer,
} from "./peer-ui-protocol";
import { isValidNativeSessionId } from "./protocol";
import { isNativeCliBackend } from "./session-backend";
import {
  LIFECYCLE_VALUES,
  PEER_PORT_MAX,
  copyCallbackDeliveryFields,
  copyStatusSupportFields,
  normalizeNativeCliTargets,
  sanitizeCount,
} from "./sidebar-dto-fields";

/** Bounded display copies of coordinator DTO lists (render is bounded anyway). */
const PEER_MAX_HOSTS = MAX_PEER_DESTINATIONS;
const PEER_MAX_TRUSTED_PEERS = 32;
export const PEER_MAX_CONSENTS = 8;
const PEER_MAX_ROSTER_ROWS = 64;

/** One remote roster row exactly as the coordinator projected it (display only). */
type PeerRosterRow = NonNullable<PeerUiHost["roster"]["rows"]>[number];

/**
 * Bounded defensive copies of the coordinator's display DTOs. Nothing here
 * performs IO, resolves paths, or invents facts: a malformed nested entry is
 * dropped instead of being coerced into a plausible one, and absent
 * observations stay unknown (`null`).
 */
function displayObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function displayText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function displayOptionalText(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : undefined;
}

function displayBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function displayObservation(value: unknown): boolean | null {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function displayNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function displayPersistence(value: unknown): "saved" | "unsaved" | "unknown" | undefined {
  return value === "saved" || value === "unsaved" || value === "unknown" ? value : undefined;
}

function displayPort(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= PEER_PORT_MAX
    ? value
    : undefined;
}

function copyPeerSettings(value: unknown): PeerUiSettings | null {
  if (value === null || value === undefined) return null;
  const source = displayObject(value);
  if (source === undefined) return null;
  const hostingEnabled = displayBoolean(source.hostingEnabled);
  const autoReconnect = displayBoolean(source.autoReconnect);
  const bellEnabled = displayBoolean(source.bellEnabled);
  const viewerNativeInputEnabled = displayBoolean(source.viewerNativeInputEnabled);
  const remoteHistoryDeleteEnabled = displayBoolean(source.remoteHistoryDeleteEnabled);
  // Optional owner opt-in: an older/test DTO that does not carry it is never
  // treated as On, and its absence must not turn every other saved row unknown.
  const remoteReviewSettingsEnabled = source.remoteReviewSettingsEnabled === undefined
    ? undefined
    : displayBoolean(source.remoteReviewSettingsEnabled);
  // The Network opt-ins (#788) follow the same optional rule: absent or malformed
  // stays absent (drawn unavailable, never On), and never unknowns other rows.
  const bidirectionalSyncEnabled = displayBoolean(source.bidirectionalSyncEnabled);
  const relayHostsEnabled = displayBoolean(source.relayHostsEnabled);
  const allowHostRelay = displayBoolean(source.allowHostRelay);
  const interSessionCommunicationEnabled = displayBoolean(source.interSessionCommunicationEnabled);
  const bindHost = displayText(source.bindHost);
  const bindPort = source.bindPort === null ? null : displayPort(source.bindPort);
  // Every setting is a real boolean or the whole settings fact is unknown: a
  // missing flag is never displayed (or acted on) as its default. The optional
  // owner opt-in is deliberately excluded: an older DTO still shows every
  // independent setting it really carried.
  if (hostingEnabled === undefined || autoReconnect === undefined || bellEnabled === undefined
    || viewerNativeInputEnabled === undefined || remoteHistoryDeleteEnabled === undefined
    || bindHost === undefined || bindPort === undefined) return null;
  return {
    hostingEnabled,
    bindHost,
    bindPort,
    autoReconnect,
    bellEnabled,
    viewerNativeInputEnabled,
    remoteHistoryDeleteEnabled,
    ...(remoteReviewSettingsEnabled === undefined ? {} : { remoteReviewSettingsEnabled }),
    ...(bidirectionalSyncEnabled === undefined ? {} : { bidirectionalSyncEnabled }),
    ...(relayHostsEnabled === undefined ? {} : { relayHostsEnabled }),
    ...(allowHostRelay === undefined ? {} : { allowHostRelay }),
    ...(interSessionCommunicationEnabled === undefined ? {} : { interSessionCommunicationEnabled }),
  };
}

function copyPeerRosterRow(value: unknown): PeerRosterRow | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const id = displayText(source.id);
  const label = displayText(source.label);
  const workspace = displayText(source.workspace);
  const lifecycle = displayText(source.lifecycle);
  const hasLiveProcess = displayBoolean(source.hasLiveProcess);
  const inputSurface = displayBoolean(source.inputSurface);
  if (id === undefined || id.length === 0 || label === undefined || workspace === undefined
    || lifecycle === undefined || !LIFECYCLE_VALUES.has(lifecycle)
    || hasLiveProcess === undefined || inputSurface === undefined) return null;
  const nativeValue = displayObject(source.nativeSession);
  const persistence = nativeValue === undefined ? undefined : displayPersistence(nativeValue.persistence);
  const nativeSession = nativeValue === undefined ? null
    : isValidNativeSessionId(displayText(nativeValue.sessionId) ?? "")
      && Number.isSafeInteger(nativeValue.epoch) && (nativeValue.epoch as number) > 0
      && typeof nativeValue.name === "string" && nativeValue.name.length > 0
      ? {
        sessionId: nativeValue.sessionId as string,
        epoch: nativeValue.epoch as number,
        name: nativeValue.name,
        ...(persistence === undefined ? {} : { persistence }),
      }
      : null;
  return {
    id,
    label,
    workspace,
    lifecycle: lifecycle as PeerRosterRow["lifecycle"],
    hasLiveProcess,
    busy: displayObservation(source.busy),
    pendingInput: displayObservation(source.pendingInput),
    inputSurface,
    activity: Array.isArray(source.activity)
      ? source.activity.filter((line): line is string => typeof line === "string")
      : [],
    nativeSession,
    backgroundTasks: sanitizeCount(source.backgroundTasks),
    backgroundShells: sanitizeCount(source.backgroundShells),
    activeTasks: sanitizeCount(source.activeTasks),
    activeShells: sanitizeCount(source.activeShells),
    // The owner's typed backend identity, kept ONLY when the owner itself reported
    // a native CLI backend for this row. Absence, `pi`, and any foreign value stay
    // absent: a backend is never inferred from a caption, a native conversation, a
    // missing status, or this host's own configuration.
    ...(isNativeCliBackend(source.backend) ? { backend: source.backend } : {}),
    ...(source.backend === "codex" && isNativeNameSelection(source.nativeNameSelection)
      ? { nativeNameSelection: source.nativeNameSelection } : {}),
    // The owner's own applicability declaration, kept only when the owner stated
    // one. Absence stays absence, so a legacy owner's rows keep the unchanged
    // unknown rendering, and nothing here ever declares a category unreportable on
    // an owner's behalf.
    ...copyStatusSupportFields(source.statusSupport),
    // #822: the owner's callback-delivery state, only when it sent one.
    ...copyCallbackDeliveryFields(source.callbackDelivery),
    // #922: the recovery its owner confirmed, and the durable slot a recovered row keeps.
    ...(isSavedRowRecovery(source.recovery) ? { recovery: source.recovery } : {}),
    ...(displayText(source.rosterSlotId) ? { rosterSlotId: displayText(source.rosterSlotId) } : {}),
    ...(displayNumber(source.exitCode) === undefined ? {} : { exitCode: displayNumber(source.exitCode) }),
    ...(displayText(source.error) === undefined ? {} : { error: displayText(source.error) }),
  };
}

/**
 * A copied host plus the optional owner-run identity the coordinator may report
 * alongside its roster projection. Older DTOs and fakes omit it; absence and
 * `null` both mean "not observed" and never a fabricated run identity.
 */
export type SidebarPeerHost = PeerUiHost & {
  readonly roster: PeerUiHost["roster"] & { readonly hostRunId?: string | null };
};

function copyPeerHost(value: unknown): SidebarPeerHost | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const id = displayText(source.id);
  const label = displayText(source.label);
  const host = displayText(source.host);
  const port = displayPort(source.port);
  const state = displayText(source.state);
  const fingerprint = displayOptionalText(source.fingerprint);
  const message = displayOptionalText(source.message);
  const reconnectSuppressed = displayBoolean(source.reconnectSuppressed);
  const previouslyConnected = displayBoolean(source.previouslyConnected);
  const renameSupported = displayBoolean(source.renameSupported);
  const rosterValue = displayObject(source.roster);
  const rosterState = displayText(rosterValue?.state);
  const backendReported = displayBoolean(rosterValue?.backendReported);
  const rowsValue = rosterValue?.rows;
  const rosterRun = displayOptionalText(rosterValue?.hostRunId);
  // Optional Saved description: kept only when both facts are well formed. A
  // missing or malformed value is "not supported", never a guessed capability.
  const savedValue = displayObject(source.saved);
  const savedSupported = displayBoolean(savedValue?.supported);
  const savedDeleteExposed = savedValue?.deleteExposed === null
    ? null
    : displayBoolean(savedValue?.deleteExposed);
  const saved: PeerUiHostSaved | undefined = savedSupported !== undefined && savedDeleteExposed !== undefined
    ? { supported: savedSupported, deleteExposed: savedDeleteExposed }
    : undefined;
  // Optional native-lane description: kept only when BOTH facts are well formed.
  // A missing or malformed value is "no native choice for this destination", never
  // a guessed capability and never this host's own configured targets.
  const nativeValue = displayObject(source.nativeCli);
  const nativeSupported = displayBoolean(nativeValue?.supported);
  let nativeCli: PeerUiHostNativeCli | undefined;
  if (nativeValue !== undefined && nativeSupported !== undefined) {
    const availability = nativeValue.availability === "probed" || nativeValue.availability === "unknown"
      ? nativeValue.availability
      : undefined;
    nativeCli = {
      supported: nativeSupported,
      targets: nativeSupported ? normalizeNativeCliTargets(nativeValue.targets) : [],
      // Kept only as one of its two closed values; anything else is absent (unknown).
      ...(availability === undefined ? {} : { availability }),
    };
  }
  // Optional descriptive blank Pi create support; absent or malformed stays absent.
  const createSupported = displayBoolean(source.createSupported);
  // Optional descriptive destination workspace-creation support (#493). Only a
  // well-formed boolean is kept; absent or malformed stays absent, which every
  // reader treats as NOT supported.
  const createWorkspaceSupported = displayBoolean(source.createWorkspaceSupported);
  // Optional descriptive destination Git-clone support (#857). Same rule: only
  // a well-formed boolean is kept; absent or malformed means NOT supported.
  const cloneWorkspaceSupported = displayBoolean(source.cloneWorkspaceSupported);
  // Separate Codex rename capability. Nothing is ever inferred from the roster.
  const nativeNameSupported = displayBoolean(source.nativeNameSupported);
  // Preserve the same validated owner observation used by the negotiated
  // roster. Malformed or absent observations remain unavailable, never zero.
  const hostObservation = source.hostObservation === null
    ? null
    : source.hostObservation === undefined ? undefined : parseHostObservation(source.hostObservation) ?? null;
  // Optional relay route label (#788): kept only as nonempty text. Display only.
  const relayLabel = displayText(source.relayLabel);
  if (id === undefined || id.length === 0 || label === undefined || host === undefined
    || port === undefined || state === undefined
    || fingerprint === undefined || message === undefined
    || reconnectSuppressed === undefined || previouslyConnected === undefined
    || rosterState === undefined) return null;
  if (state !== "disconnected" && state !== "connecting" && state !== "pairing"
    && state !== "connected" && state !== "retrying" && state !== "error") return null;
  if (rosterState !== "never" && rosterState !== "current" && rosterState !== "stale") return null;
  let rows: readonly PeerRosterRow[] | null = null;
  if (rowsValue !== null && rowsValue !== undefined) {
    if (!Array.isArray(rowsValue)) return null;
    const accepted: PeerRosterRow[] = [];
    for (const candidate of rowsValue.slice(0, PEER_MAX_ROSTER_ROWS)) {
      const row = copyPeerRosterRow(candidate);
      if (row !== null) accepted.push(row);
    }
    rows = accepted;
  }
  return {
    id,
    label,
    host,
    port,
    state: state as PeerUiHost["state"],
    fingerprint,
    message,
    reconnectSuppressed,
    previouslyConnected,
    roster: {
      state: rosterState,
      rows,
      // Preserved only when the coordinator actually reports a nonempty run id.
      ...(typeof rosterRun === "string" && rosterRun.length > 0 ? { hostRunId: rosterRun } : {}),
      // Display only; absent or malformed stays absent, which means reported.
      ...(backendReported === undefined ? {} : { backendReported }),
    },
    ...(saved === undefined ? {} : { saved }),
    ...(renameSupported === undefined ? {} : { renameSupported }),
    ...(createSupported === undefined ? {} : { createSupported }),
    ...(createWorkspaceSupported === undefined ? {} : { createWorkspaceSupported }),
    ...(cloneWorkspaceSupported === undefined ? {} : { cloneWorkspaceSupported }),
    ...(nativeCli === undefined ? {} : { nativeCli }),
    ...(nativeNameSupported === undefined ? {} : { nativeNameSupported }),
    ...(hostObservation === undefined ? {} : { hostObservation }),
    ...(relayLabel === undefined || relayLabel.length === 0 ? {} : { relayLabel }),
  };
}

function copyPeerTrustedPeer(value: unknown): PeerUiTrustedPeer | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const id = displayText(source.id);
  const label = displayText(source.label);
  const fingerprint = displayText(source.fingerprint);
  const hasInboundGrant = displayBoolean(source.hasInboundGrant);
  if (id === undefined || id.length === 0 || label === undefined
    || fingerprint === undefined || hasInboundGrant === undefined) return null;
  return { id, label, fingerprint, hasInboundGrant };
}

function copyPeerConsent(value: unknown): PeerUiConsent | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const id = displayText(source.id);
  const kind = displayText(source.kind);
  const label = displayText(source.label);
  const fingerprint = displayText(source.fingerprint);
  const endpoint = displayOptionalText(source.endpoint);
  const requestedAt = displayNumber(source.requestedAt);
  const expiresAt = displayNumber(source.expiresAt);
  if (id === undefined || id.length === 0 || label === undefined || fingerprint === undefined
    || endpoint === undefined || requestedAt === undefined || expiresAt === undefined) return null;
  if (kind !== "incoming" && kind !== "server-key") return null;
  return { id, kind, label, fingerprint, endpoint, requestedAt, expiresAt };
}

function displayStorageReason(value: unknown): PeerUiStorageReason | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && (PEER_UI_STORAGE_REASONS as readonly string[]).includes(value)
    ? value as PeerUiStorageReason
    : undefined;
}

function displayStorageObject(value: unknown): PeerUiStorageObject | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && (PEER_UI_STORAGE_OBJECTS as readonly string[]).includes(value)
    ? value as PeerUiStorageObject
    : undefined;
}

/**
 * Validates the optional storage fact. Every field is a closed vocabulary: a
 * malformed repair description is never an offer, and a malformed fact is
 * dropped as a whole rather than half-shown.
 */
function copyPeerStorage(value: unknown): PeerUiStorage | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const platform = source.platform === "windows" || source.platform === "posix" ? source.platform : undefined;
  if (platform === undefined || !Array.isArray(source.problems)) return null;
  const problems: PeerUiStorageProblem[] = [];
  for (const candidate of source.problems.slice(0, 8)) {
    const problem = displayObject(candidate);
    const store = problem?.store === "settings" || problem?.store === "trust" ? problem.store : undefined;
    const reason = displayStorageReason(problem?.reason);
    const object = displayStorageObject(problem?.object);
    if (store === undefined || reason === undefined || object === undefined) return null;
    problems.push({ store, reason, object });
  }
  const repairSource = displayObject(source.repair);
  const state = displayText(repairSource?.state);
  let repair: PeerUiStorageRepair;
  switch (state) {
    case "none":
    case "unchecked":
    case "unsupported":
    case "nothing-to-repair":
    case "busy":
      repair = { state };
      break;
    case "blocked": {
      const target = displayStorageObject(repairSource?.target);
      const reason = displayStorageReason(repairSource?.reason);
      if (target === undefined || target === null || reason === undefined) return null;
      repair = { state, target, reason };
      break;
    }
    case "offered": {
      const generation = repairSource?.generation;
      const targetsValue = repairSource?.targets;
      if (typeof generation !== "number" || !Number.isSafeInteger(generation) || !Array.isArray(targetsValue)
        || targetsValue.length !== PEER_UI_STORAGE_OBJECTS.length) return null;
      const targets: PeerUiStorageTarget[] = [];
      for (const [index, candidate] of targetsValue.entries()) {
        const entry = displayObject(candidate);
        const target = displayStorageObject(entry?.target);
        const status = entry?.status;
        const reason = displayStorageReason(entry?.reason);
        // The fixed parent-first order is part of what the confirmation shows.
        if (target !== PEER_UI_STORAGE_OBJECTS[index] || reason === undefined
          || (status !== "absent" && status !== "protected" && status !== "repairable"
            && status !== "refused" && status !== "not-assessed")) return null;
        targets.push({ target, status, reason });
      }
      if (!targets.some((target) => target.status === "repairable")
        || targets.some((target) => target.status === "refused")) return null;
      repair = { state, generation, targets };
      break;
    }
    case "restart-required": {
      const outcome = repairSource?.outcome;
      const prior = displayBoolean(repairSource?.priorExposurePossible);
      if ((outcome !== "repaired" && outcome !== "partial") || prior === undefined) return null;
      repair = { state, outcome, priorExposurePossible: prior };
      break;
    }
    default:
      return null;
  }
  return { platform, problems, repair };
}

function copyPeerList<T>(value: unknown, max: number, copy: (entry: unknown) => T | null): readonly T[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  const accepted: T[] = [];
  for (const candidate of value.slice(0, max)) {
    const item = copy(candidate);
    if (item !== null) accepted.push(item);
  }
  return accepted;
}

/**
 * Validates and copies one attached network snapshot. A snapshot that is not
 * object-shaped is refused loudly; malformed nested rows are dropped so a
 * hostile or buggy producer cannot fabricate a host, grant, or request. A
 * `null` settings/hosts/trusted list stays `null` (unavailable/unknown), never
 * an empty list that would read as "none".
 */
export function copyPeerSnapshot(value: PeerUiSnapshot): PeerUiSnapshot {
  const source = displayObject(value);
  if (source === undefined) {
    throw new Error("SidebarController.setPeerUiSnapshot expects a PeerUiSnapshot");
  }
  const revision = displayNumber(source.revision);
  const status = displayText(source.status);
  const listener = displayObject(source.listener);
  const listenerState = displayText(listener?.state);
  const listenerHost = displayOptionalText(listener?.host);
  const listenerPort = listener?.port === null || listener?.port === undefined
    ? null
    : displayPort(listener?.port);
  const listenerMessage = displayOptionalText(listener?.message);
  const identityFingerprint = displayOptionalText(source.identityFingerprint);
  const notice = displayOptionalText(source.notice);
  if (revision === undefined || status === undefined
    || (status !== "loading" && status !== "ready" && status !== "unavailable")
    || listener === undefined || listenerState === undefined
    || (listenerState !== "off" && listenerState !== "starting"
      && listenerState !== "listening" && listenerState !== "error")
    || listenerHost === undefined || listenerPort === undefined || listenerMessage === undefined
    || identityFingerprint === undefined || notice === undefined) {
    throw new Error("SidebarController.setPeerUiSnapshot expects a complete PeerUiSnapshot");
  }
  const storage = source.storage === null || source.storage === undefined ? null : copyPeerStorage(source.storage);
  return {
    revision,
    status,
    ...(storage === null ? {} : { storage }),
    settings: copyPeerSettings(source.settings),
    identityFingerprint,
    listener: {
      state: listenerState,
      host: listenerHost,
      port: listenerPort,
      message: listenerMessage,
    },
    hosts: copyPeerList(source.hosts, PEER_MAX_HOSTS, copyPeerHost),
    // Optional saved direct destinations (#788): kept only when the coordinator
    // sent a real list; absent, null, or malformed means "hosts are the saved ones".
    ...(Array.isArray(source.savedHosts)
      ? { savedHosts: copyPeerList(source.savedHosts, PEER_MAX_HOSTS, copyPeerHost) ?? [] }
      : {}),
    trustedPeers: copyPeerList(source.trustedPeers, PEER_MAX_TRUSTED_PEERS, copyPeerTrustedPeer),
    consents: copyPeerList(source.consents, PEER_MAX_CONSENTS, copyPeerConsent) ?? [],
    notice,
  };
}
