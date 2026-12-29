/**
 * Field rules shared by the sidebar's local roster items and its copied Network
 * snapshots: closed vocabularies, bounded counts, optional owner declarations,
 * and native provider targets. The module is pure, performs no I/O, and imports
 * nothing from the sidebar.
 */
import {
  readNativeCallbackDelivery,
  type NativeCallbackDeliveryState,
} from "./native-callback-delivery-state";
import { readNativeStatusSupport, type NativeStatusSupportMap } from "./native-status";
import {
  isNativeCliBackend,
  isNativeCliTargetId,
  sessionBackendDisplayLabel,
  type NativeCliBackend,
} from "./session-backend";
import { sanitizeBounded } from "./sidebar-text";

/** Largest port a display fact or an explicit listen-port entry may name. */
export const PEER_PORT_MAX = 65535;
export const ITEM_LABEL_INPUT_MAX_CODEPOINTS = 400;

export const LIFECYCLE_VALUES: ReadonlySet<string> = new Set([
  "starting",
  "alive",
  "exited",
  "error",
]);

/**
 * One selectable native provider target the New form's Provider line can offer
 * (issue #277). Main derived it from the operator's already-normalized
 * review-gate configuration; the sidebar displays `label` and echoes `id` plus
 * `backend` back on a deliberate submission and never resolves, launches, or
 * reinterprets anything. `label` is a provider/target NAME only — never a
 * command, path, argument, or environment value.
 */
export interface SidebarNativeCliTarget {
  readonly id: string;
  readonly backend: NativeCliBackend;
  readonly label: string;
}

/**
 * Sanitize the native provider targets Main supplied for this host. A malformed
 * entry (a backend outside the closed set, an id the manager itself would
 * refuse at create, or a blank label) is dropped rather than guessed, and a
 * duplicated id keeps only its first occurrence, so one drawn choice never
 * names two targets. The id rule is the manager's shared one, so the New form
 * never draws a provider choice that could only ever fail to start.
 *
 * Main supplies only its NEW-session projection here (#493: backend default
 * targets, never a named external worker profile) and refuses any other target
 * at its local New gate; this sanitizer stays the generic shape rule.
 */
export function normalizeNativeCliTargets(value: unknown): readonly SidebarNativeCliTarget[] {
  if (!Array.isArray(value)) return [];
  const targets: SidebarNativeCliTarget[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (!isNativeCliBackend(record.backend)) continue;
    if (!isNativeCliTargetId(record.id)) continue;
    if (seen.has(record.id)) continue;
    const label = typeof record.label === "string"
      ? sanitizeBounded(record.label, ITEM_LABEL_INPUT_MAX_CODEPOINTS).trim()
      : "";
    seen.add(record.id);
    targets.push(Object.freeze({
      id: record.id,
      backend: record.backend,
      label: label.length > 0 ? label : sessionBackendDisplayLabel(record.backend),
    }));
  }
  return Object.freeze(targets);
}

/** Accepts only nonnegative safe integers; everything else is unknown. */
export function sanitizeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.abs(value) // normalizes -0
    : null;
}

/**
 * #822: the row's callback-delivery state, or honest absence. A
 * malformed value is dropped rather than guessed; it can only hide the line.
 */
export function callbackDeliveryOf(value: unknown): NativeCallbackDeliveryState | undefined {
  const read = readNativeCallbackDelivery(value);
  return read.status === "valid" ? read.value : undefined;
}

export function copyCallbackDeliveryFields(value: unknown): { callbackDelivery?: NativeCallbackDeliveryState } {
  const state = callbackDeliveryOf(value);
  return state === undefined ? {} : { callbackDelivery: state };
}

/**
 * The declared per-category applicability one DTO carries, as a frozen map, or
 * honest absence. A malformed declaration is dropped rather than guessed, which
 * can only ever return the row to its legacy `unknown` rendering: a copy path can
 * never invent a not-applicable claim the owner did not state.
 */
export function copyStatusSupportFields(value: unknown): { statusSupport?: NativeStatusSupportMap } {
  const read = readNativeStatusSupport(value);
  return read.status === "declared" ? { statusSupport: read.support } : {};
}
