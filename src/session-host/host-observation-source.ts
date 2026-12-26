import { parseHostObservation, type HostObservation } from "./host-observation";
import { readHostPlatform } from "./host-platform";
import { readHostResources } from "./host-resources";

/** Share concurrent roster transfers and local discovery; no background polling. */
export function createHostObservationSource(): () => Promise<HostObservation> {
  let platform: Promise<HostObservation> | undefined;
  let latest: Promise<HostObservation> | undefined;
  let sampledAt = -Infinity;
  async function sample(): Promise<HostObservation> {
    platform ??= readHostPlatform().catch(() => ({ platform: process.platform }));
    const resources = await readHostResources().catch(() => undefined);
    const identity = await platform;
    return parseHostObservation({ ...identity, ...(resources ? { resources } : {}) }) ?? identity;
  }
  return () => {
    if (!latest || performance.now() - sampledAt >= 1000) {
      sampledAt = Infinity;
      latest = sample().finally(() => { sampledAt = performance.now(); });
    }
    return latest;
  };
}
