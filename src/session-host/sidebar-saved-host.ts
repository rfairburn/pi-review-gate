/**
 * The Saved picker's one Host choice: which destinations it can name, which one
 * it names, and the newest live delete policy Main reported for it.
 *
 * The choice is identity only. Labels, runs, and support are always read from
 * the destinations the caller passes, so nothing here can outlive a snapshot,
 * connect, retry, or retarget. Pure: no drawing, actions, or sidebar import.
 */
import { PEER_LABEL_MAX_CODEPOINTS } from "./sidebar-peer-form-rules";
import {
  REMOTE_SAVED_DISCONNECTED_NOTICE,
  REMOTE_SAVED_NO_RUN_NOTICE,
  REMOTE_SAVED_UNSUPPORTED_NOTICE,
} from "./sidebar-saved-types";
import { sanitizeBounded } from "./sidebar-text";

export const SAVED_LOCAL_HOST_LABEL = "Local";

/** One destination of the attached Network snapshot, in snapshot order. */
export interface SavedDestination {
  readonly id: string;
  readonly label: string;
  /** Exact observed owner run, or null when none was observed. */
  readonly hostRunId: string | null;
  readonly connected: boolean;
  /** The OWNER's own description; absent from a coordinator without the Saved provider. */
  readonly saved?: { readonly supported?: boolean; readonly deleteExposed?: boolean | null };
}

/** Undefined while no Network snapshot is attached at all. */
export type SavedDestinations = readonly SavedDestination[] | undefined;

/** One Host choice the picker's Host line can name. */
export interface SavedHostOption {
  readonly kind: "local" | "remote";
  readonly hostId: string;
  readonly label: string;
  readonly hostRunId: string | null;
  readonly connected: boolean;
  readonly supported: boolean;
  readonly deleteExposed: boolean | null;
}

/** An option that can be asked something now: connected, Saved-capable, and on an observed run. */
export type UsableSavedHost = SavedHostOption & { readonly kind: "remote"; readonly hostRunId: string };

/**
 * The chosen Host. `label` is a bounded display copy kept for a destination a
 * later observation stopped listing; it is never identity.
 */
export type SavedHostIdentity =
  | { readonly kind: "local" }
  | { readonly kind: "remote"; readonly hostId: string; readonly label: string };

const LOCAL_HOST: SavedHostIdentity = { kind: "local" };

const LOCAL_OPTION: SavedHostOption = {
  kind: "local", hostId: "", label: SAVED_LOCAL_HOST_LABEL, hostRunId: null,
  connected: true, supported: true, deleteExposed: null,
};

function hostKey(host: { readonly kind: "local" } | { readonly kind: "remote"; readonly hostId: string }): string {
  return host.kind === "local" ? "local" : `remote:${host.hostId}`;
}

export function isUsableSavedHost(option: SavedHostOption | undefined): option is UsableSavedHost {
  return option !== undefined && option.kind === "remote" && option.connected && option.supported
    && typeof option.hostRunId === "string" && option.hostRunId.length > 0;
}

/** Fixed body text for a remote choice that cannot be asked anything. */
export function unusableSavedHostText(option: SavedHostOption | undefined): string | undefined {
  if (option === undefined || option.kind !== "remote" || !option.connected) return REMOTE_SAVED_DISCONNECTED_NOTICE;
  if (!option.supported) return REMOTE_SAVED_UNSUPPORTED_NOTICE;
  if (option.hostRunId === null || option.hostRunId.length === 0) return REMOTE_SAVED_NO_RUN_NOTICE;
  return undefined;
}

export class SavedHostChoice {
  private host: SavedHostIdentity = LOCAL_HOST;
  /** Newest live owner delete exposure Main reported for one exact host and run. */
  private policy:
    | { readonly hostId: string; readonly hostRunId: string; readonly deleteExposed: boolean | null }
    | undefined;

  get chosen(): SavedHostIdentity {
    return this.host;
  }

  /** Back to Local, with no policy fact kept for an earlier choice. */
  reset(): void {
    this.host = LOCAL_HOST;
    this.policy = undefined;
  }

  choose(option: SavedHostOption): void {
    this.host = option.kind === "local" ? LOCAL_HOST
      : { kind: "remote", hostId: option.hostId, label: option.label };
  }

  isChosen(option: SavedHostOption): boolean {
    return hostKey(option) === hostKey(this.host);
  }

  /**
   * Local first, then every connected destination its owner describes with the
   * Saved facts. An owner described as unsupported stays an honest unsupported
   * choice; one without any Saved description is not offered. A destination
   * already chosen stays listed after it disconnects or vanishes, so nothing
   * silently falls back to Local. This viewer's own settings are never consulted.
   */
  options(destinations: SavedDestinations): SavedHostOption[] {
    const options: SavedHostOption[] = [LOCAL_OPTION];
    const chosen = this.host;
    let chosenListed = false;
    for (const destination of destinations ?? []) {
      const chosenHere = chosen.kind === "remote" && destination.id === chosen.hostId;
      if (!chosenHere && (!destination.connected || destination.saved === undefined)) continue;
      if (chosenHere) chosenListed = true;
      const supported = destination.saved?.supported === true;
      const policy = this.policy;
      const exposure = chosenHere && policy !== undefined && policy.hostId === destination.id
        && destination.hostRunId !== null && policy.hostRunId === destination.hostRunId
        ? policy.deleteExposed
        : destination.saved?.deleteExposed ?? null;
      options.push({
        kind: "remote",
        hostId: destination.id,
        label: sanitizeBounded(destination.label, PEER_LABEL_MAX_CODEPOINTS),
        hostRunId: destination.hostRunId,
        connected: destination.connected,
        supported,
        // An unsupported destination exposes nothing, whatever else it reports.
        deleteExposed: supported ? exposure : null,
      });
    }
    if (chosen.kind === "remote" && !chosenListed) {
      options.push({
        kind: "remote", hostId: chosen.hostId, label: chosen.label, hostRunId: null,
        connected: false, supported: false, deleteExposed: null,
      });
    }
    return options;
  }

  /** The chosen Host as the fresh option list describes it. */
  current(destinations: SavedDestinations): SavedHostOption | undefined {
    return this.options(destinations).find((option) => this.isChosen(option));
  }

  /** The next choice in either direction; undefined when there is nothing else to name. */
  neighbour(destinations: SavedDestinations, direction: 1 | -1): SavedHostOption | undefined {
    const options = this.options(destinations);
    if (options.length < 2) return undefined;
    const index = options.findIndex((option) => this.isChosen(option));
    return index < 0 ? options[0] : options[(index + direction + options.length) % options.length];
  }

  /**
   * The Host line exists only while a snapshot is attached and it has something
   * to offer: a Saved-capable destination, or a remote choice already made.
   */
  offered(destinations: SavedDestinations): boolean {
    if (destinations === undefined) return false;
    return this.host.kind === "remote"
      || this.options(destinations).some((option) => option.kind === "remote" && option.supported);
  }

  /** Identity of the drawn option list and its current choice. */
  optionsKey(destinations: SavedDestinations): string {
    return JSON.stringify([
      this.options(destinations).map((option) => [
        hostKey(option), option.label, option.hostRunId, option.connected, option.supported, option.deleteExposed,
      ]),
      hostKey(this.host),
    ]);
  }

  /** Accept a live policy fact for the chosen Host only. It describes; it never permits. */
  reportPolicy(hostId: string, hostRunId: string, deleteExposed: boolean | null): boolean {
    if (this.host.kind !== "remote" || this.host.hostId !== hostId
      || typeof hostRunId !== "string" || hostRunId.length === 0
      || (deleteExposed !== true && deleteExposed !== false && deleteExposed !== null)) return false;
    this.policy = Object.freeze({ hostId, hostRunId, deleteExposed });
    return true;
  }

  /** A newer snapshot that reports a concrete exposure supersedes the earlier policy fact. */
  supersedePolicy(destinations: SavedDestinations): void {
    const policy = this.policy;
    if (policy === undefined) return;
    const reported = destinations?.find((destination) => destination.id === policy.hostId)?.saved?.deleteExposed;
    if (reported === true || reported === false) this.policy = undefined;
  }
}
