import { parseHostObservation, type HostObservation } from "./host-observation";
import { readHostPlatform } from "./host-platform";
import { readHostResources } from "./host-resources";

/** Share concurrent roster transfers and local discovery; no background polling. */
export function createHostObservationSource(): (force?: boolean) => Promise<HostObservation> {
  let platform: Promise<HostObservation> | undefined;
  let latest: Promise<HostObservation> | undefined;
  let sampledAt = -Infinity;
  async function sample(): Promise<HostObservation> {
    const [identity, resources] = await Promise.all([
      platform ??= readHostPlatform().catch(() => ({ platform: process.platform } as HostObservation)),
      readHostResources().catch(() => undefined),
    ]);
    if (!identity.arch) platform = undefined;
    return parseHostObservation({ ...identity, ...(resources ? { resources } : {}) }) ?? identity;
  }
  return (force = false) => {
    // First roster transfers share the one-sample window. An explicit resync
    // or resources open/Refresh asks for a new observation instead of reusing
    // that window.
    if (force || !latest || performance.now() - sampledAt >= 1000) {
      sampledAt = Infinity;
      latest = sample().finally(() => { sampledAt = performance.now(); });
    }
    return latest;
  };
}
