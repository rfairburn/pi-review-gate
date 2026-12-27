import { isRecord } from "../record-guard";
import { HOST_ARCHES, HOST_PLATFORMS } from "./discovery-filters";

/** A destination describes itself. These fields are never routing or permission evidence. */
export interface HostObservation {
  readonly platform?: string;
  readonly arch?: string;
  readonly resources?: HostResourceObservation;
}

export interface HostResourceObservation {
  readonly freeMemoryBytes?: number;
  readonly cpuUsagePercent?: number;
  readonly volumes?: readonly { readonly mount: string; readonly freeBytes: number }[];
}

function bytes(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readResources(value: unknown): HostResourceObservation | undefined {
  if (!isRecord(value) || Object.keys(value).some(k => !["freeMemoryBytes", "cpuUsagePercent", "volumes"].includes(k))) return;
  const { freeMemoryBytes, cpuUsagePercent, volumes } = value;
  if ("freeMemoryBytes" in value && !bytes(freeMemoryBytes)) return;
  if ("cpuUsagePercent" in value && (typeof cpuUsagePercent !== "number" || !Number.isFinite(cpuUsagePercent)
    || cpuUsagePercent < 0 || cpuUsagePercent > 100)) return;
  const copied: { mount: string; freeBytes: number }[] = [];
  if ("volumes" in value) {
    if (!Array.isArray(volumes)) return;
    for (const volume of volumes) {
      if (!isRecord(volume) || Object.keys(volume).length !== 2 || typeof volume.mount !== "string"
        || !volume.mount || !bytes(volume.freeBytes)) return;
      copied.push(Object.freeze({ mount: volume.mount, freeBytes: volume.freeBytes }));
    }
  }
  return Object.freeze({
    ...(typeof freeMemoryBytes === "number" ? { freeMemoryBytes } : {}),
    ...(typeof cpuUsagePercent === "number" ? { cpuUsagePercent } : {}),
    ...(volumes === undefined ? {} : { volumes: Object.freeze(copied) }),
  });
}

/** Closed, immutable copy for both remote roster and local discovery frames. */
export function parseHostObservation(value: unknown): HostObservation | undefined {
  if (!isRecord(value) || Object.keys(value).some(k => !["platform", "arch", "resources"].includes(k))) return;
  const { platform, arch } = value;
  if ("platform" in value && !HOST_PLATFORMS.some(name => name === platform)) return;
  if ("arch" in value && !HOST_ARCHES.some(name => name === arch)) return;
  const resources = readResources(value.resources);
  if ("resources" in value && !resources) return;
  return Object.freeze({
    ...(typeof platform === "string" ? { platform } : {}),
    ...(typeof arch === "string" ? { arch } : {}),
    ...(resources ? { resources } : {}),
  });
}
