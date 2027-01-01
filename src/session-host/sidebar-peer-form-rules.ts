/**
 * Local text rules for the sidebar's Network forms: display bounds, the listen
 * draft suggested from one settings snapshot, and the data-shape errors for
 * typed fields. The module is pure; `sidebar-peer-drafts` keeps the drafts these
 * rules judge, and the coordinator stays the admission authority.
 */
import type { PeerUiSettings } from "./peer-ui-protocol";
import { PEER_PORT_MAX } from "./sidebar-dto-fields";
import { countCodePoints, sanitizeBounded, sanitizeCellText } from "./sidebar-text";

export const PEER_LABEL_MAX_CODEPOINTS = 256;
export const PEER_ADDRESS_MAX_CODEPOINTS = 256;
export const PEER_FINGERPRINT_MAX_CODEPOINTS = 256;
export const PEER_ENDPOINT_MAX_CODEPOINTS = 512;
/** Explicit listen-port text admitted locally; the coordinator revalidates. */
const PEER_PORT_MIN = 1;
/**
 * Fresh-start listen suggestion shown as editable draft text
 * when a KNOWN settings snapshot has no saved listen address/port. It is a
 * local UI draft only: never written to the settings DTO or the store, never
 * sent unless the operator acts, and never substituted while settings are
 * unknown, unavailable, or unsafe.
 */
const PEER_DEFAULT_LISTEN_HOST = "*";
const PEER_DEFAULT_LISTEN_PORT = "8088";

/**
 * The listen address/port text the Network pane drafts for one snapshot. A
 * KNOWN settings document with no saved address/port is prefilled with the
 * editable initial suggestion (`*:8088`); an explicit stored value — including
 * a stored port of `0` — is shown exactly as stored and is never defaulted.
 * Unknown, unavailable, or unsafe settings suggest nothing: the drafts stay
 * empty so the pane keeps refusing to enable hosting. This is local display
 * text only; it persists nothing and emits nothing.
 */
export function peerListenDraftFromSettings(settings: PeerUiSettings | null): { host: string; port: string } {
  if (settings === null) return { host: "", port: "" };
  // Only a genuinely empty stored value is filled by the suggestion. A stored
  // value that sanitizes away stays empty so nothing is ever substituted for it.
  const host = sanitizeBounded(settings.bindHost, PEER_ADDRESS_MAX_CODEPOINTS);
  return {
    host: settings.bindHost.length === 0 ? PEER_DEFAULT_LISTEN_HOST : host,
    port: settings.bindPort === null || settings.bindPort === undefined
      ? PEER_DEFAULT_LISTEN_PORT
      : String(settings.bindPort),
  };
}

/**
 * Fixed, local data-shape errors for network fields. They never claim network
 * admission: the coordinator revalidates every command; these only refuse
 * obviously unusable text before it is sent.
 */
export function peerHostFieldError(value: string, label: string): string | undefined {
  if (value.length === 0) return `${label} is required (no default is chosen for you)`;
  if (/\s/.test(value)) return `${label} cannot contain whitespace`;
  if (sanitizeCellText(value) !== value) return `${label} contains unsafe text`;
  if (countCodePoints(value) > PEER_ADDRESS_MAX_CODEPOINTS) return `${label} is too long`;
  return undefined;
}

export function peerPortFieldError(value: string, label: string): string | undefined {
  if (value.length === 0) return `${label} is required (no default port is chosen for you)`;
  if (!/^[0-9]+$/.test(value)) return `${label} must be a whole number`;
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < PEER_PORT_MIN || port > PEER_PORT_MAX) {
    return `${label} must be between ${PEER_PORT_MIN} and ${PEER_PORT_MAX}`;
  }
  return undefined;
}

export function peerLabelFieldError(value: string): string | undefined {
  if (value.trim().length === 0) return "A destination name is required";
  if (sanitizeCellText(value) !== value) return "The destination name contains unsafe text";
  if (countCodePoints(value) > PEER_LABEL_MAX_CODEPOINTS) return "The destination name is too long";
  return undefined;
}
