import type { HostObservation } from "./host-observation";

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

/**
 * One logical row per fact. The sidebar sanitizes and wraps these generated
 * rows at render time; mount strings remain data, never terminal input.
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
