/**
 * The rows of the sidebar's Network pane: which ones one snapshot and the local
 * drafts offer, what each one says, and the identity that binds a press to the
 * row the operator actually saw.
 *
 * Everything here is a pure projection of values that are passed in. Remote
 * roster rows stay metadata: nothing here turns one into a local session.
 */
import { truncateToWidth, visibleWidth } from "pi-session-host-tui";

import type {
  PeerUiConsent,
  PeerUiHost,
  PeerUiSettings,
  PeerUiSnapshot,
  PeerUiTrustedPeer,
} from "./peer-ui-protocol";
import { ITEM_LABEL_INPUT_MAX_CODEPOINTS } from "./sidebar-dto-fields";
import { orderedPeerConsents, peerConsentWindowText } from "./sidebar-peer-consent-review";
import type { PeerPaint } from "./sidebar-peer-dialog";
import type { PeerDraftValues } from "./sidebar-peer-drafts";
import {
  PEER_ADDRESS_MAX_CODEPOINTS,
  PEER_ENDPOINT_MAX_CODEPOINTS,
  PEER_FINGERPRINT_MAX_CODEPOINTS,
  PEER_LABEL_MAX_CODEPOINTS,
} from "./sidebar-peer-form-rules";
import { sanitizeBounded } from "./sidebar-text";

/** Bound of every one-line Network notice, error, or reported message. */
export const PEER_MESSAGE_MAX_CODEPOINTS = 300;
const PEER_WORKSPACE_MAX_CODEPOINTS = 4096;

/** One remote roster row exactly as the coordinator projected it (display only). */
export type PeerRosterRow = NonNullable<PeerUiHost["roster"]["rows"]>[number];

/** The field menu that replaces the network rows while it is open. */
export type PeerMenu = "add" | "edit";

/**
 * The semantic state one actionable network row's ordinary Enter action reads:
 * a flat list of primitives captured with the row when the pane renders it.
 *
 * Toggles act on the opposite of the state that was drawn, and Apply rows send
 * the local drafts that were shown, so a captured pointer target must bind the
 * intent itself and not merely the row's stable key. Otherwise a snapshot or a
 * draft change behind an unwritten frame could make a press run the opposite
 * action or send values the operator never saw. A press whose intent no longer
 * matches refuses instead of reinterpreting the row.
 */
type PeerPaneRowIntent = readonly (string | number | boolean | null)[];

/** The row kinds whose Enter action changes state rather than showing information. */
type PeerActionRowKind =
  | "toggle-hosting"
  | "edit-bind-host"
  | "edit-bind-port"
  | "apply-hosting"
  | "toggle-auto"
  | "toggle-bell"
  | "toggle-viewer-input"
  | "toggle-history-delete"
  | "toggle-remote-review-settings"
  | "toggle-bidirectional-sync"
  | "toggle-relay-hosts"
  | "toggle-allow-host-relay"
  | "toggle-inter-session-communication"
  | "repair-storage"
  | "add-host"
  | "edit-add-label"
  | "edit-add-host"
  | "edit-add-port"
  | "apply-add"
  | "edit-host-address"
  | "apply-edit-host";

/** Selectable network-panel rows; remote rows are a separate typed kind. */
export type PeerPaneRow =
  | {
      readonly kind: PeerActionRowKind;
      readonly key: string;
      readonly intent: PeerPaneRowIntent;
    }
  | { readonly kind: "host"; readonly key: string; readonly host: PeerUiHost }
  /** Drawn per-destination entry into that one destination's address edit. */
  | { readonly kind: "edit-host"; readonly key: string; readonly host: PeerUiHost }
  | { readonly kind: "trusted"; readonly key: string; readonly peer: PeerUiTrustedPeer }
  | { readonly kind: "consent"; readonly key: string; readonly consent: PeerUiConsent }
  | {
      readonly kind: "remote";
      readonly key: string;
      readonly hostId: string;
      readonly hostLabel: string;
      readonly rosterState: "current" | "stale";
      readonly row: PeerRosterRow;
      readonly relayLabel?: string;
      readonly backendReported?: boolean;
    };

export type PeerOptInRowKind =
  | "toggle-bidirectional-sync"
  | "toggle-relay-hosts"
  | "toggle-allow-host-relay"
  | "toggle-inter-session-communication";

export function isPeerOptInRowKind(kind: string): kind is PeerOptInRowKind {
  return kind === "toggle-bidirectional-sync" || kind === "toggle-relay-hosts" || kind === "toggle-allow-host-relay"
    || kind === "toggle-inter-session-communication";
}

export function peerPaneRowIdentity(row: PeerPaneRow): readonly unknown[] {
  switch (row.kind) {
    case "host":
      return [row.key, row.kind, row.host.id, row.host.state, row.host.roster.state,
        row.host.roster.rows === null ? null : row.host.roster.rows.length,
        row.host.reconnectSuppressed, row.host.previouslyConnected];
    // The drawn Edit address row names exactly one destination endpoint, so a
    // destination removed or re-addressed behind the written frame can never be
    // retargeted by a press that was captured for it.
    case "edit-host":
      return [row.key, row.kind, row.host.id, row.host.host, row.host.port];
    case "trusted":
      return [row.key, row.kind, row.peer.id, row.peer.hasInboundGrant];
    case "consent":
      return [row.key, row.kind, row.consent.id, row.consent.kind, row.consent.expiresAt];
    case "remote":
      return [row.key, row.kind, row.hostId, row.rosterState, row.row.id, row.row.lifecycle,
        row.row.hasLiveProcess];
    default:
      // Actionable rows bind their drawn semantic intent, so a captured pointer
      // target can never run the opposite or unseen action.
      return [row.key, row.kind, row.intent];
  }
}

/** True when a captured drawn row still names the same current pane target. */
export function samePeerPaneRow(a: PeerPaneRow, b: PeerPaneRow): boolean {
  return JSON.stringify(peerPaneRowIdentity(a)) === JSON.stringify(peerPaneRowIdentity(b));
}

/**
 * The hosts Network destination management draws and acts on (#788): the saved
 * direct destinations when the coordinator reports them separately, otherwise
 * the logical hosts (an older coordinator's single list). Owner operations never
 * use this; they always read `hosts`.
 */
export function peerManagedHosts(snapshot: PeerUiSnapshot): readonly PeerUiHost[] | null {
  return snapshot.savedHosts ?? snapshot.hosts;
}

/** A logical host with no endpoint of its own (`host: ""`, `port: 0`). */
function peerHostRouteOnly(host: PeerUiHost): boolean {
  return host.host.length === 0 && host.port === 0;
}

/**
 * Fixed text and wiring for the Network opt-in rows: the three #788 rows and
 * the #1020 inter-session communication opt-in. `scope` is optional fixed help
 * drawn on its own non-selectable line directly under the control, before any
 * activation: the longest variant that fits the pane width is used, and a row
 * whose scope cannot be drawn is incomplete and authorizes nothing. It is never
 * derived from session, host, or message data.
 */
export const PEER_NETWORK_OPT_IN_TEXT: Readonly<Record<PeerOptInRowKind, {
  readonly label: string;
  readonly compact: string;
  readonly setting: "bidirectionalSyncEnabled" | "relayHostsEnabled" | "allowHostRelay"
    | "interSessionCommunicationEnabled";
  readonly command: "peer-bidirectional-sync" | "peer-relay-hosts" | "peer-allow-host-relay"
    | "peer-inter-session-communication";
  readonly scope: readonly string[] | null;
  /**
   * Optional short request notice replacing the generic one, so a narrow pane
   * keeps room for the row and its scope help after a toggle.
   */
  readonly requested: string | null;
}>> = Object.freeze({
  "toggle-bidirectional-sync": Object.freeze({
    label: "Allow bidirectional host synchronization",
    compact: "Bidirectional sync",
    setting: "bidirectionalSyncEnabled",
    command: "peer-bidirectional-sync",
    scope: null,
    requested: null,
  }),
  "toggle-relay-hosts": Object.freeze({
    label: "Relay hosts from other machines",
    compact: "Relay hosts",
    setting: "relayHostsEnabled",
    command: "peer-relay-hosts",
    scope: null,
    requested: null,
  }),
  "toggle-allow-host-relay": Object.freeze({
    label: "Allow host relay",
    compact: "Host relay",
    setting: "allowHostRelay",
    command: "peer-allow-host-relay",
    scope: null,
    requested: null,
  }),
  "toggle-inter-session-communication": Object.freeze({
    label: "Allow inter-session communication",
    compact: "Inter-session comms",
    setting: "interSessionCommunicationEnabled",
    command: "peer-inter-session-communication",
    scope: Object.freeze([
      "Only top-level sessions on this host or over connections authorized in both directions",
      "Same host or two-way authorized connections only",
      "Same host or two-way authorized",
    ]),
    requested: "Inter-session change requested",
  }),
});

/** Indent of an opt-in row's scope help line, beneath the row's own text. */
export const PEER_SCOPE_HELP_INDENT = "    ";

/** Fixed scope-help variants for a Network pane row, or null when it has none. */
export function peerPaneRowScope(row: PeerPaneRow): readonly string[] | null {
  return isPeerOptInRowKind(row.kind) ? PEER_NETWORK_OPT_IN_TEXT[row.kind].scope : null;
}

/**
 * The semantic intent one actionable network row acts on, read at the moment
 * the row is built. Toggles flip the opposite of the drawn state and Apply rows
 * send the current local drafts, so availability, the drawn toggle states, and
 * the exact draft values are all part of what a press was allowed to do.
 */
function peerPaneRowIntent(
  kind: PeerActionRowKind,
  snapshot: PeerUiSnapshot,
  drafts: PeerDraftValues,
): PeerPaneRowIntent {
  const settings = snapshot.settings;
  const known = settings !== null;
  const { listen, add, edit } = drafts;
  switch (kind) {
    // Both hosting rows send the drawn listen endpoint together with the
    // opposite-or-remembered hosting state the row displayed.
    case "toggle-hosting":
    case "apply-hosting":
      return [kind, known, settings?.hostingEnabled ?? null, listen.host, listen.port];
    case "edit-bind-host":
      return [kind, known, listen.host];
    case "edit-bind-port":
      return [kind, known, listen.port];
    case "toggle-auto":
      return [kind, known, settings?.autoReconnect ?? null];
    case "toggle-bell":
      return [kind, known, settings?.bellEnabled ?? null];
    case "toggle-viewer-input":
      return [kind, known, settings?.viewerNativeInputEnabled ?? null];
    case "toggle-history-delete":
      return [kind, known, settings?.remoteHistoryDeleteEnabled ?? null];
    case "toggle-remote-review-settings":
      return [kind, known, settings?.remoteReviewSettingsEnabled ?? null];
    case "toggle-bidirectional-sync":
      return [kind, known, settings?.bidirectionalSyncEnabled ?? null];
    case "toggle-relay-hosts":
      return [kind, known, settings?.relayHostsEnabled ?? null];
    case "toggle-allow-host-relay":
      return [kind, known, settings?.allowHostRelay ?? null];
    case "toggle-inter-session-communication":
      return [kind, known, settings?.interSessionCommunicationEnabled ?? null];
    case "repair-storage": {
      // The row opens a review of exactly the offered assessment it drew.
      const repair = snapshot.storage?.repair;
      return repair?.state === "offered"
        ? [kind, repair.generation, JSON.stringify(repair.targets)]
        : [kind, null, null];
    }
    // Opening the menu shows the whole draft, so the whole draft is its intent.
    case "add-host":
    case "apply-add":
      return [kind, add.label, add.host, add.port];
    case "edit-add-label":
      return [kind, add.label];
    case "edit-add-host":
      return [kind, add.host];
    case "edit-add-port":
      return [kind, add.port];
    // The address-edit rows carry the frozen destination endpoint the form
    // drew, so a captured frame can only ever emit the edit it displayed.
    case "edit-host-address":
      return [kind, edit?.host ?? ""];
    case "apply-edit-host":
      return edit === undefined
        ? [kind, null]
        : [kind, edit.target.hostId, edit.target.host, edit.target.port, edit.host];
  }
}

/** Selectable network-panel rows, built fresh from the attached snapshot and drafts. */
export function peerPaneRows(
  snapshot: PeerUiSnapshot,
  drafts: PeerDraftValues,
  menu: PeerMenu | undefined,
): readonly PeerPaneRow[] {
  const actionRow = (kind: PeerActionRowKind): PeerPaneRow =>
    ({ key: kind, kind, intent: peerPaneRowIntent(kind, snapshot, drafts) });
  // The Add-destination menu is its own field menu: the draft's three fields
  // and one explicit Add action, reachable in any order like the Listen rows.
  if (menu === "add") {
    return (["edit-add-label", "edit-add-host", "edit-add-port", "apply-add"] as const).map(actionRow);
  }
  // The address edit is its own field menu on one frozen destination: the
  // address field and the single Save address and reconnect action. The port
  // is displayed as fixed and is never an editable row.
  if (menu === "edit") {
    return (["edit-host-address", "apply-edit-host"] as const).map(actionRow);
  }
  const rows: PeerPaneRow[] = [];
  // The storage repair row exists only while the coordinator offers it.
  if (snapshot.storage?.repair.state === "offered") rows.push(actionRow("repair-storage"));
  rows.push(...([
    "toggle-hosting",
    "edit-bind-host",
    "edit-bind-port",
    "apply-hosting",
    "toggle-auto",
    "toggle-bell",
    "toggle-viewer-input",
    "toggle-history-delete",
    "toggle-remote-review-settings",
    "toggle-bidirectional-sync",
    "toggle-relay-hosts",
    "toggle-allow-host-relay",
    "toggle-inter-session-communication",
    "add-host",
  ] as const).map(actionRow));
  // Destination management (#788) draws the saved direct destinations, which
  // the coordinator reports separately only when they diverge from the logical
  // hosts. Owner facts (the remote roster rows) always come from `hosts`.
  const logicalHosts = snapshot.hosts ?? [];
  const logicalById = new Map(logicalHosts.map((host) => [host.id, host] as const));
  const managedHosts = peerManagedHosts(snapshot) ?? [];
  const pushRemoteRows = (host: PeerUiHost): void => {
    const rosterRows = host.roster.rows;
    // rows === null is "no complete observation": never fabricate empty rows.
    if (rosterRows === null) return;
    const rosterState = host.roster.state === "stale" ? "stale" : "current";
    for (const row of rosterRows) {
      rows.push({
        key: `remote:${host.id}:${row.id}`,
        kind: "remote",
        hostId: host.id,
        hostLabel: host.label,
        rosterState,
        row,
        ...(host.relayLabel === undefined ? {} : { relayLabel: host.relayLabel }),
        ...(host.roster.backendReported === false ? { backendReported: false } : {}),
      });
    }
  };
  const shown = new Set<string>();
  for (const host of managedHosts) {
    rows.push({ key: `host:${host.id}`, kind: "host", host });
    // Each destination carries its own drawn Edit address row, so the whole
    // edit is reachable by Enter and by an ordinary press on that written row.
    // A route-only entry has no endpoint of its own to edit.
    if (!peerHostRouteOnly(host)) rows.push({ key: `edit-host:${host.id}`, kind: "edit-host", host });
    const logical = logicalById.get(host.id);
    if (logical !== undefined) {
      shown.add(host.id);
      pushRemoteRows(logical);
    }
  }
  // Logical hosts with no saved destination (relayed, route-only) contribute
  // only their informational roster rows: no Connect/Disconnect/Remove/Edit row.
  for (const host of logicalHosts) {
    if (!shown.has(host.id)) pushRemoteRows(host);
  }
  for (const peer of snapshot.trustedPeers ?? []) {
    rows.push({ key: `trusted:${peer.id}`, kind: "trusted", peer });
  }
  for (const consent of orderedPeerConsents(snapshot.consents)) {
    rows.push({ key: `consent:${consent.id}`, kind: "consent", consent });
  }
  return rows;
}

/**
 * Bracketed display form of one endpoint host, so a bound IPv6 address reads
 * `[::]:8088` instead of the ambiguous `:::8088`. Purely presentational: it
 * sanitizes for the terminal and changes no stored, requested, or advertised
 * address, and it adds no new address or discovery data.
 */
export function peerBracketHost(host: string): string {
  const safe = sanitizeBounded(host, PEER_ADDRESS_MAX_CODEPOINTS);
  if (safe.length === 0 || !safe.includes(":") || safe.startsWith("[")) return safe;
  return `[${safe}]`;
}

function draftText(value: string, maxCodePoints: number): string {
  return value.length > 0 ? sanitizeBounded(value, maxCodePoints) : "(not set)";
}

/** What a row's text is drawn from besides the row itself. */
export interface PeerRowFacts {
  readonly settings: PeerUiSettings | null;
  readonly drafts: PeerDraftValues;
  readonly now: () => number;
  readonly paint: PeerPaint;
  /** The session cards' own status wording for one remote row, without any escape sequence. */
  readonly remoteStatus: (row: PeerRosterRow, backendReported: boolean | undefined) => string;
}

export function peerPaneRowText(row: PeerPaneRow, facts: PeerRowFacts, cols: number, selected: boolean): string {
  const { settings, drafts } = facts;
  switch (row.kind) {
    case "toggle-hosting":
      return `Hosting: ${settings === null ? "unknown" : settings.hostingEnabled ? "enabled" : "disabled"} (enter to ${settings?.hostingEnabled === true ? "disable" : "enable"})`;
    case "edit-bind-host":
      return `Listen address: ${draftText(drafts.listen.host, PEER_ADDRESS_MAX_CODEPOINTS)} (enter to edit)`;
    case "edit-bind-port":
      return `Listen port: ${draftText(drafts.listen.port, 16)} (enter to edit)`;
    case "apply-hosting":
      return `Apply listen address/port${drafts.listen.unsaved ? " (unsaved changes)" : ""}`;
    case "toggle-auto":
      return `Auto reconnect: ${settings === null ? "unknown" : settings.autoReconnect ? "on" : "off"} (enter to toggle)`;
    case "toggle-bell":
      return `Incoming bell: ${settings === null ? "unknown" : settings.bellEnabled ? "on" : "off"} (enter to toggle)`;
    case "toggle-viewer-input":
      return `Remote input/copy: ${settings === null ? "unknown" : settings.viewerNativeInputEnabled ? "on" : "off"} (enter to toggle)`;
    case "toggle-history-delete":
      return `Allow remote history deletion: ${settings === null ? "unknown" : settings.remoteHistoryDeleteEnabled ? "on" : "off"} (enter to toggle)`;
    case "toggle-remote-review-settings": {
      // At the narrow pane used by an 80-column terminal the full label would be
      // clipped before On/Off. Keep the setting identity and its state visible by
      // drawing a compact row there; if even that is clipped, this row's frame
      // carries `complete: false` and authorizes nothing.
      const state = settings === null
        ? "unknown"
        : settings.remoteReviewSettingsEnabled === undefined
          ? "off (unavailable here)"
          : `${settings.remoteReviewSettingsEnabled ? "on" : "off"} (enter to toggle)`;
      const full = `Allow remote configuration of review settings: ${state}`;
      if (visibleWidth(`  ${full}`) <= cols) return full;
      const compactState = settings === null
        ? "unknown"
        : settings.remoteReviewSettingsEnabled === undefined
          ? "unavailable"
          : `${settings.remoteReviewSettingsEnabled ? "on" : "off"} (enter)`;
      return `Remote review settings: ${compactState}`;
    }
    case "toggle-bidirectional-sync":
    case "toggle-relay-hosts":
    case "toggle-allow-host-relay":
    case "toggle-inter-session-communication": {
      // Same compact rule as the remote-review row: the exact label is drawn
      // whenever it fits; a narrow pane keeps identity and state visible with a
      // shorter label, and a still-clipped frame carries `complete: false` and
      // authorizes nothing.
      const text = PEER_NETWORK_OPT_IN_TEXT[row.kind];
      const value = settings === null ? null : settings[text.setting];
      const state = settings === null
        ? "unknown"
        : value === undefined
          ? "off (unavailable here)"
          : `${value ? "on" : "off"} (enter to toggle)`;
      const full = `${text.label}: ${state}`;
      if (visibleWidth(`  ${full}`) <= cols) return full;
      const compactState = settings === null
        ? "unknown"
        : value === undefined
          ? "unavailable"
          : `${value ? "on" : "off"} (enter)`;
      return `${text.compact}: ${compactState}`;
    }
    case "repair-storage":
      return "Repair Network storage permissions... (enter to review)";
    case "add-host":
      return "Add destination";
    case "edit-host":
      return "Edit address (enter to edit)";
    case "edit-add-label":
      return `Name: ${draftText(drafts.add.label, PEER_LABEL_MAX_CODEPOINTS)} (enter to edit)`;
    case "edit-add-host":
      return `Host: ${draftText(drafts.add.host, PEER_ADDRESS_MAX_CODEPOINTS)} (enter to edit)`;
    case "edit-add-port":
      return `Port: ${draftText(drafts.add.port, 16)} (enter to edit)`;
    case "apply-add":
      return "Add destination (enter to add)";
    case "edit-host-address":
      return `Address: ${draftText(drafts.edit?.host ?? "", PEER_ADDRESS_MAX_CODEPOINTS)} (enter to edit)`;
    case "apply-edit-host":
      return "Save address and reconnect (enter to save)";
    case "host": {
      const host = row.host;
      const endpoint = peerHostRouteOnly(host)
        ? host.relayLabel === undefined
          ? "(no saved address)"
          : `via ${sanitizeBounded(host.relayLabel, PEER_LABEL_MAX_CODEPOINTS)}`
        : `${peerBracketHost(host.host)}:${host.port}`;
      const fingerprint = host.fingerprint === null
        ? "key unknown"
        : `key ${sanitizeBounded(host.fingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS)}`;
      const roster = host.roster.state === "current"
        ? `roster current (${host.roster.rows === null ? "unknown" : host.roster.rows.length})`
        : host.roster.state === "stale"
          ? `roster stale (${host.roster.rows === null ? "rows unknown" : `${host.roster.rows.length} last seen`})`
          : "roster never observed";
      const flags = [
        host.previouslyConnected ? "" : "never connected",
        host.reconnectSuppressed ? "auto retry suppressed until Connect" : "",
        host.message === null ? "" : sanitizeBounded(host.message, PEER_MESSAGE_MAX_CODEPOINTS),
      ].filter((flag) => flag.length > 0);
      const suffix = flags.length === 0 ? "" : ` — ${flags.join(" | ")}`;
      return `${sanitizeBounded(host.label, PEER_LABEL_MAX_CODEPOINTS)} ${endpoint} — ${host.state} — ${fingerprint} — ${roster}${suffix}`;
    }
    case "trusted":
      return `${sanitizeBounded(row.peer.label, PEER_LABEL_MAX_CODEPOINTS)} — receiving grant ${row.peer.hasInboundGrant ? "allowed" : "none observed"} — key ${sanitizeBounded(row.peer.fingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS)}`;
    case "consent": {
      const endpoint = row.consent.endpoint === null
        ? "endpoint not provided"
        : sanitizeBounded(row.consent.endpoint, PEER_ENDPOINT_MAX_CODEPOINTS);
      return `! ${sanitizeBounded(row.consent.label, PEER_LABEL_MAX_CODEPOINTS)} — from ${endpoint} — ${peerConsentWindowText(row.consent, facts.now)} (enter to review)`;
    }
    case "remote": {
      const stale = row.rosterState === "stale" ? " [stale]" : "";
      const error = row.row.error === undefined
        ? ""
        : ` | error: ${sanitizeBounded(row.row.error, PEER_MESSAGE_MAX_CODEPOINTS)}`;
      const title = sanitizeBounded(row.row.label, ITEM_LABEL_INPUT_MAX_CODEPOINTS);
      const workspace = sanitizeBounded(row.row.workspace, PEER_WORKSPACE_MAX_CODEPOINTS);
      const hostLabel = sanitizeBounded(row.hostLabel, PEER_LABEL_MAX_CODEPOINTS);
      const details = ` | ${facts.remoteStatus(row.row, row.backendReported)} | ${workspace}${error}`;
      if (row.relayLabel === undefined) return `- ${hostLabel}: ${title}${stale}${details}`;
      // Keep the marker at all widths. A highlighted row keeps its selection color.
      const owner = (selected ? "~" : `${facts.paint("secondary")}~\x1b[0m`) + hostLabel;
      const wide = `- ${owner} via ${sanitizeBounded(row.relayLabel, PEER_LABEL_MAX_CODEPOINTS)}: ${title}${stale}`;
      const summary = visibleWidth(`  ${wide}`) <= cols ? wide : `- ${owner}: ${title}${stale}`;
      if (stale === "") return `${summary}${details}`;
      // Keep the stale marker even when the compact summary itself overflows,
      // and clip only the details (never the summary) when it just fits.
      const remaining = cols - visibleWidth(`  ${summary}`);
      if (remaining < 0) return `- [stale] ${owner}: ${title}${details}`;
      return remaining < 4 ? summary : `${summary}${truncateToWidth(details, remaining, "...")}`;
    }
  }
}
