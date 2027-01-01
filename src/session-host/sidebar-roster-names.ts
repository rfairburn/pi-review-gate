/**
 * Which paired-host rows accept a name edit, and the one truthful notice for
 * each that does not. Every answer reads the hosts it is given: support is never
 * inferred from a label, an endpoint, or a past success, and a stale observation
 * or a replaced owner run always refuses.
 */
import { isNativeNameSelection, isOwnerCodexRenameRowStillCurrent } from "./network/peer-rename";
import type { PeerUiHost } from "./peer-ui-protocol";
import { isValidNativeSessionId } from "./protocol";
import { isNativeCliBackend } from "./session-backend";
import type { SidebarRemoteEntry, SidebarRemoteNativeEditRow } from "./sidebar-roster-types";

/**
 * Fixed, bounded notices for a remote name edit this side refuses BEFORE
 * anything is sent: a row that is not the completely drawn current highlight,
 * an owner that does not offer renaming, a stale or run-replaced observation,
 * and a row whose native conversation was never observed. None claims an owner
 * outcome, a retry, a reconnect, a fallback rename, or a path.
 */
export const REMOTE_EDIT_NOT_DRAWN_NOTICE =
  "Highlight a completely displayed remote session row to edit its name";
export const REMOTE_EDIT_UNSUPPORTED_NOTICE =
  "That owner does not offer remote session renaming; no rename was requested";
export const REMOTE_EDIT_TARGET_CHANGED_NOTICE =
  "That remote session is disconnected, stale, or changed; no rename was requested";
export const REMOTE_EDIT_NO_RUN_NOTICE =
  "That remote session's owner run was not observed; no rename was requested";
export const REMOTE_EDIT_NO_NATIVE_NOTICE =
  "That remote session's native conversation was not observed; no rename was requested";
export const REMOTE_EDIT_STALE_NOTICE =
  "That remote session's roster is stale; no rename was requested";
export const REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE =
  "That owner does not offer remote Codex rename; nothing was sent";
const REMOTE_CODEX_NAME_NO_SELECTION_NOTICE =
  "That Codex selection is unavailable; no rename was requested";

/** One owner row's Pi conversation, named by the tuple that was observed on it. */
export interface RemotePiNameTarget {
  readonly hostId: string;
  readonly hostRunId: string;
  readonly rowId: string;
  readonly nativeSession: { readonly sessionId: string; readonly epoch: number };
}

/** One owner row of a native CLI, with its exact Codex selection when it has one. */
export type RemoteNativeNameTarget = Pick<SidebarRemoteNativeEditRow,
  "hostId" | "hostRunId" | "rowId" | "backend" | "nativeNameSelection">;

/**
 * The host that can rename one exact run's Pi conversations. Only a connected
 * destination whose current complete observation carries this exact run and
 * reports rename support qualifies.
 */
function remoteRenameHost(hosts: readonly PeerUiHost[], hostId: string, hostRunId: string): PeerUiHost | undefined {
  const host = hosts.find((candidate) => candidate.id === hostId);
  return host !== undefined && host.state === "connected" && host.renameSupported === true
    && host.roster.state === "current" && host.roster.hostRunId === hostRunId ? host : undefined;
}

/**
 * Whether these hosts still name this exact row, owner run, and native
 * conversation tuple. An open form is never silently retargeted to a sibling or
 * a newer row of the same label.
 */
export function isRemotePiNameTargetCurrent(hosts: readonly PeerUiHost[], target: RemotePiNameTarget): boolean {
  const native = remoteRenameHost(hosts, target.hostId, target.hostRunId)
    ?.roster.rows?.find((candidate) => candidate.id === target.rowId)?.nativeSession;
  return native !== undefined && native !== null
    && native.sessionId === target.nativeSession.sessionId
    && native.epoch === target.nativeSession.epoch;
}

/** Claude needs a current typed row; Codex also needs the exact negotiated selection. */
export function isRemoteNativeNameTargetCurrent(hosts: readonly PeerUiHost[], target: RemoteNativeNameTarget): boolean {
  const host = hosts.find((candidate) => candidate.id === target.hostId);
  if (host?.state !== "connected" || host.roster.state !== "current"
    || !target.hostRunId || host.roster.hostRunId !== target.hostRunId) return false;
  const row = host.roster.rows?.find((candidate) => candidate.id === target.rowId);
  if (target.backend === "claude") return row?.backend === "claude";
  return host.nativeNameSupported === true && isNativeNameSelection(target.nativeNameSelection)
    && isOwnerCodexRenameRowStillCurrent(row, { backend: target.backend, nativeNameSelection: target.nativeNameSelection });
}

/**
 * The Pi conversation one listed card offers for a name edit. A native CLI row
 * has none, whatever it reports; the backend is the owner's typed fact.
 */
export function remotePiNameTarget(hosts: readonly PeerUiHost[], remote: SidebarRemoteEntry): RemotePiNameTarget | undefined {
  const { hostId, hostRunId, row } = remote;
  if (remote.rosterState !== "current" || !hostRunId || isNativeCliBackend(row.backend) || row.nativeSession === null
    || remoteRenameHost(hosts, hostId, hostRunId) === undefined) return undefined;
  const { sessionId, epoch } = row.nativeSession;
  if (!isValidNativeSessionId(sessionId) || !Number.isSafeInteger(epoch) || epoch < 1) return undefined;
  return { hostId, hostRunId, rowId: row.id, nativeSession: { sessionId, epoch } };
}

/** The native CLI row one listed card offers to Edit, exactly as that card names it. */
export function remoteNativeNameTarget(hosts: readonly PeerUiHost[], remote: SidebarRemoteEntry): RemoteNativeNameTarget | undefined {
  const { hostId, hostRunId, row } = remote;
  if (remote.rosterState !== "current" || !hostRunId || !isNativeCliBackend(row.backend)) return undefined;
  const target: RemoteNativeNameTarget = {
    hostId,
    hostRunId,
    rowId: row.id,
    backend: row.backend,
    ...(row.nativeNameSelection === undefined ? {} : { nativeNameSelection: row.nativeNameSelection }),
  };
  return isRemoteNativeNameTargetCurrent(hosts, target) ? target : undefined;
}

/** Why `E` on this card asks nothing: the first missing fact, or a row that was not drawn whole. */
export function remoteNameRefusal(hosts: readonly PeerUiHost[], remote: SidebarRemoteEntry | undefined): string {
  if (remote === undefined) return REMOTE_EDIT_NOT_DRAWN_NOTICE;
  if (remote.rosterState !== "current") return REMOTE_EDIT_STALE_NOTICE;
  if (!remote.hostRunId) return REMOTE_EDIT_NO_RUN_NOTICE;
  const native = isNativeCliBackend(remote.row.backend);
  if (!native && remote.row.nativeSession === null) return REMOTE_EDIT_NO_NATIVE_NOTICE;
  const host = hosts.find((candidate) => candidate.id === remote.hostId);
  if (host === undefined || host.state !== "connected") return REMOTE_EDIT_TARGET_CHANGED_NOTICE;
  if (!native && host.renameSupported !== true) return REMOTE_EDIT_UNSUPPORTED_NOTICE;
  if (host.roster.state !== "current" || host.roster.hostRunId !== remote.hostRunId) {
    return REMOTE_EDIT_TARGET_CHANGED_NOTICE;
  }
  if (remote.row.backend === "codex") {
    if (host.nativeNameSupported !== true) return REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE;
    if (!isNativeNameSelection(remote.row.nativeNameSelection)) return REMOTE_CODEX_NAME_NO_SELECTION_NOTICE;
  }
  return REMOTE_EDIT_NOT_DRAWN_NOTICE;
}
