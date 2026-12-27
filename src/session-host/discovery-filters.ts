/**
 * Shared input filters for the SessionPeers and SessionHosts discovery tools
 * (#1342, #1344).
 *
 * One table per tool drives both its JSON input schema and its strict parser,
 * so the two accept the same names. Every filter is optional, given filters are
 * combined with AND, and a fact the listing does not carry never satisfies a
 * filter on that fact. Filters only narrow a listing: they grant nothing, and
 * an entry's labels stay descriptive data.
 *
 * This module is pure and imports neither tool, so both can import it.
 */

import { isRecord } from "../record-guard";
import { MAX_PEER_DESTINATION_ID_CHARS, isValidPeerDestinationId } from "./peer-destination-id";
import { SESSION_BACKENDS, isSessionBackend, type SessionBackend } from "./session-backend";
import { isSessionPeerHostId, type SessionPeer } from "./session-peer";

/** Every `process.platform` value Node defines. */
export const HOST_PLATFORMS: readonly NodeJS.Platform[] = Object.freeze([
  "aix", "android", "cygwin", "darwin", "freebsd", "haiku", "linux", "netbsd", "openbsd", "sunos", "win32",
]);

/** Every `process.arch` value Node defines. */
export const HOST_ARCHES: readonly NodeJS.Architecture[] = Object.freeze([
  "arm", "arm64", "ia32", "loong64", "mips", "mipsel", "ppc", "ppc64", "riscv64", "s390", "s390x", "x64",
]);

const PEER_ACTIVITIES: readonly SessionPeer["activity"][] = Object.freeze(["idle", "busy", "background", "unknown"]);

interface CommonFilters {
  /** Case-insensitive substring of the host's display name. */
  readonly hostName?: string;
  readonly hostId?: string;
  /** true: only the caller's own host. false: only other hosts. */
  readonly own?: boolean;
  readonly harness?: SessionBackend;
}

export interface PeerFilters extends CommonFilters {
  /** Case-insensitive substring of the peer's workspace. */
  readonly workspace?: string;
  /** Case-insensitive substring of the peer's session name. */
  readonly sessionName?: string;
  readonly available?: boolean;
  readonly activity?: SessionPeer["activity"];
}

export interface HostFilters extends CommonFilters {
  /** SessionSpawn host id. The caller's own host has none, so this selects only remote hosts. */
  readonly id?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
}

/** The facts about one host that {@link matchesHost} reads. */
export interface FilterableHost {
  readonly label?: string;
  readonly id?: string;
  readonly hostId?: string;
  readonly kinds: readonly SessionBackend[];
  readonly platform?: string;
  readonly arch?: string;
}

interface FilterSpec {
  readonly schema: Readonly<Record<string, unknown>>;
  readonly accepts: (value: unknown) => boolean;
  /** Completes "<name> must be ..." in an input error. */
  readonly expected: string;
}

type FilterSpecs<Filters> = { readonly [Name in keyof Filters]-?: FilterSpec };

function textFilter(maxLength: number, description: string): FilterSpec {
  return {
    schema: { type: "string", minLength: 1, maxLength, description },
    accepts: (value) => typeof value === "string" && value.length > 0 && value.length <= maxLength,
    expected: `a nonempty string of at most ${maxLength} characters`,
  };
}

function enumFilter(values: readonly string[], description: string, accepts?: (value: unknown) => boolean): FilterSpec {
  return {
    schema: { type: "string", enum: [...values], description },
    accepts: accepts ?? ((value) => typeof value === "string" && values.includes(value)),
    expected: `one of ${values.join(", ")}`,
  };
}

function booleanFilter(description: string): FilterSpec {
  return {
    schema: { type: "boolean", description },
    accepts: (value) => typeof value === "boolean",
    expected: "true or false",
  };
}

function commonSpecs(harnessDescription: string): FilterSpecs<CommonFilters> {
  return {
    hostName: textFilter(256, "Only hosts whose display name contains this text, ignoring case."),
    hostId: {
      schema: {
        type: "string", minLength: 45, maxLength: 45, pattern: "^h_[A-Za-z0-9_-]{43}$",
        description: "Only the host with this exact hostId.",
      },
      accepts: isSessionPeerHostId,
      expected: "an exact hostId from SessionPeers, SessionHosts, or a received peer message",
    },
    own: booleanFilter("true: only this session's own host. false: only other hosts."),
    harness: enumFilter(SESSION_BACKENDS, harnessDescription, isSessionBackend),
  };
}

const PEER_SPECS: FilterSpecs<PeerFilters> = {
  ...commonSpecs("Only peers running in this harness."),
  workspace: textFilter(1024, "Only peers whose workspace contains this text, ignoring case."),
  sessionName: textFilter(256, "Only peers whose session name contains this text, ignoring case."),
  available: booleanFilter("Only peers that do (true) or do not (false) currently accept live messages."),
  activity: enumFilter(PEER_ACTIVITIES, "Only peers with this activity. background: idle foreground with active background tasks or shells. idle: idle foreground with both counts confirmed zero."),
};

const HOST_SPECS: FilterSpecs<HostFilters> = {
  ...commonSpecs("Only hosts currently observed to offer this session kind."),
  id: {
    schema: {
      type: "string", minLength: 1, maxLength: MAX_PEER_DESTINATION_ID_CHARS,
      description: "Only the remote host with this exact SessionSpawn host id. Never matches this session's own host.",
    },
    accepts: isValidPeerDestinationId,
    expected: "an exact host id from SessionHosts",
  },
  platform: enumFilter(HOST_PLATFORMS, "Only hosts reporting this Node process.platform value."),
  arch: enumFilter(HOST_ARCHES, "Only hosts with this native OS architecture, independent of the Node binary."),
};

function filtersSchema(specs: Readonly<Record<string, FilterSpec>>): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(specs).map(([name, spec]) => [name, structuredClone(spec.schema)])),
  };
}

function parseFilters(toolName: string, specs: Readonly<Record<string, FilterSpec>>, value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${toolName} input is invalid: expected an object of optional filters.`);
  const filters: Record<string, unknown> = {};
  for (const [name, filter] of Object.entries(value)) {
    if (!Object.hasOwn(specs, name)) {
      throw new Error(`${toolName} input is invalid: unknown filter ${JSON.stringify(name)}. Accepted filters: ${Object.keys(specs).join(", ")}.`);
    }
    // An in-process caller's explicit undefined is the same as an omitted filter.
    if (filter === undefined) continue;
    const spec = specs[name]!;
    if (!spec.accepts(filter)) throw new Error(`${toolName} input is invalid: ${name} must be ${spec.expected}.`);
    filters[name] = filter;
  }
  return filters;
}

/** Fresh JSON input schema for SessionPeers. */
export function peerFiltersSchema(): Record<string, unknown> {
  return filtersSchema(PEER_SPECS);
}

/** Fresh JSON input schema for SessionHosts. */
export function hostFiltersSchema(): Record<string, unknown> {
  return filtersSchema(HOST_SPECS);
}

/** Validated copy of SessionPeers input. Omitted input means no filters; anything invalid throws a model-facing Error. */
export function parsePeerFilters(value: unknown): PeerFilters {
  return parseFilters("SessionPeers", PEER_SPECS, value) as PeerFilters;
}

/** Validated copy of SessionHosts input. Omitted input means no filters; anything invalid throws a model-facing Error. */
export function parseHostFilters(value: unknown): HostFilters {
  return parseFilters("SessionHosts", HOST_SPECS, value) as HostFilters;
}

function equals<T>(filter: T | undefined, fact: T | undefined): boolean {
  return filter === undefined || filter === fact;
}

function contains(filter: string | undefined, fact: string | undefined): boolean {
  return filter === undefined || (fact !== undefined && fact.toLowerCase().includes(filter.toLowerCase()));
}

/**
 * Whether a peer satisfies every given filter. Without `ownHostId` nothing is
 * known about which host is the caller's, so neither value of `own` matches.
 * Pass a peer already normalized by `normalizeSessionPeerActivity`, so that an
 * idle row without confirmed zero background counts reads as `unknown`.
 */
export function matchesPeer(filters: PeerFilters, peer: SessionPeer, ownHostId?: string): boolean {
  return contains(filters.hostName, peer.hostName)
    && equals(filters.hostId, peer.hostId)
    && equals(filters.own, ownHostId === undefined ? undefined : peer.hostId === ownHostId)
    && equals(filters.harness, peer.harness)
    && contains(filters.workspace, peer.workspace)
    && contains(filters.sessionName, peer.sessionName)
    && equals(filters.available, peer.available)
    && equals(filters.activity, peer.activity);
}

/** Whether a host satisfies every given filter. `own` says whether it is the caller's own host. */
export function matchesHost(filters: HostFilters, host: FilterableHost, own: boolean): boolean {
  return contains(filters.hostName, host.label)
    && equals(filters.hostId, host.hostId)
    && equals(filters.own, own)
    && (filters.harness === undefined || host.kinds.includes(filters.harness))
    && equals(filters.id, own ? undefined : host.id)
    && equals<string>(filters.platform, host.platform)
    && equals<string>(filters.arch, host.arch);
}
