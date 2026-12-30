import { sliceByColumn, visibleWidth } from "pi-session-host-tui";
import type { HostObservation } from "./host-observation";
import { sanitizeCellText } from "./sidebar-text";

/**
 * Display-only formatting for one owner-reported host observation.
 *
 * This module deliberately does no sampling or decoding. The existing
 * `parseHostObservation` decoder remains the validation boundary; a missing
 * measurement stays "unavailable" instead of being inferred as zero.
 */

export function formatHostResourceBytes(value: number | undefined): string {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) return "unavailable";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;
  let scaled = value;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${value} B`;
  const rendered = scaled.toFixed(1).replace(/\.0$/, "");
  return `${rendered} ${units[unit]}`;
}

export function formatHostResourceCpu(value: number | undefined): string {
  if (value === undefined || typeof value !== "number" || !Number.isFinite(value)
    || value < 0 || value > 100) return "unavailable";
  return `${value.toFixed(1).replace(/\.0$/, "")}%`;
}

const HOST_RESOURCE_ROW_MAX_CODEPOINTS = 2048;

/** Never turn changed or overlong observation text into a false partial path. */
function sanitizeHostResourceRow(value: string): string {
  const sanitized = sanitizeCellText(value);
  return sanitized !== value || [...sanitized].length > HOST_RESOURCE_ROW_MAX_CODEPOINTS
    ? "! Resource row unavailable: text was changed or too long"
    : sanitized;
}

/** Wrap one already-sanitized read-only row without dropping mount text. */
export function wrapHostResourceRow(text: string, cols: number): string[] | undefined {
  if (text === "") return [""];
  const total = visibleWidth(text);
  const lines: string[] = [];
  let column = 0;
  while (column < total) {
    const part = sliceByColumn(text, column, cols, true);
    if (part === "") return undefined;
    const width = visibleWidth(part);
    if (width <= 0) return undefined;
    lines.push(part);
    column += width;
  }
  return lines.length > 0 ? lines : [""];
}

/**
 * One logical row per fact. formatHostResourceRows sanitizes and wraps these
 * generated rows at render time; mount strings remain data, never terminal input.
 */
export function hostResourceDisplayRows(observation: HostObservation | null | undefined): readonly string[] {
  const resources = observation?.resources;
  const volumes = resources?.volumes;
  const rows = [
    `OS family: ${observation?.platform ?? "unavailable"}`,
    `Native architecture: ${observation?.arch ?? "unavailable"}`,
    `CPU usage: ${formatHostResourceCpu(resources?.cpuUsagePercent)}`,
    `Free RAM: ${formatHostResourceBytes(resources?.freeMemoryBytes)}`,
  ];
  if (volumes === undefined) {
    rows.push("Volumes: unavailable");
    return rows;
  }
  if (volumes.length === 0) {
    rows.push("Volumes: none reported");
    return rows;
  }
  rows.push("Volumes:");
  for (const volume of volumes) {
    rows.push(`  ${volume.mount}: ${formatHostResourceBytes(volume.freeBytes)} free`);
  }
  return rows;
}

/**
 * Project and wrap the rows shared by the plain and targeted resource screens.
 * The controller retains ownership of the view state, scrolling, and receipts.
 */
export function formatHostResourceRows(
  view: {
    readonly status: "loading" | "ready" | "error";
    readonly observation?: HostObservation | null;
    readonly error?: string;
  },
  cols: number,
): string[] | undefined {
  // Even while loading/failing, absent facts remain explicitly unavailable;
  // no fallback zero or stale cached measurement is invented.
  const detailRows = hostResourceDisplayRows(view.status === "ready" ? view.observation : null);
  const logicalRows = [
    ...(view.status === "loading" ? ["Observing host resources…"] : []),
    ...(view.status === "error" ? [`! ${view.error ?? "Host observation unavailable"}`] : []),
    ...detailRows,
  ];
  const wrapped: string[] = [];
  for (const row of logicalRows) {
    const parts = wrapHostResourceRow(sanitizeHostResourceRow(row), cols);
    if (parts === undefined) return undefined;
    wrapped.push(...parts);
  }
  return wrapped;
}
