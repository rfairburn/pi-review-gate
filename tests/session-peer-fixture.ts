import type { InstanceManager, InstanceManagerOptions } from "../src/session-host/instances";
import type { NativeManagedHostLaneInput } from "../src/session-host/native-managed-host-lane";
import { sessionPeerHostId } from "../src/session-host/session-peer";
import { SessionPeerDirectory } from "../src/session-host/session-peer-directory";

/** Same local directory and per-call authority as Main, without starting a listener. */
export function localPeerFixture(read: () => InstanceManager | undefined) {
  const signal = new AbortController().signal;
  const directory = new SessionPeerDirectory({
    network: () => ({
      hostId: sessionPeerHostId("test"), hostName: "Local", signal, hosts: () => [],
      destination: () => undefined, message: async () => { throw new Error("unexpected network access"); },
    }),
    target: id => read()?.sessionPeerTarget(id), rows: () => read()?.list() ?? [], runId: () => undefined,
  });
  const sessionTools: NativeManagedHostLaneInput["sessionTools"] = {
    resolveScope: context => read()?.nativeSessionToolScope(context),
    startup: { titleColumns: 40, inspection: false, messaging: true, createWorkspace: false },
  };
  const manager: Pick<InstanceManagerOptions, "onRoutedSpawnRequest" | "sessionMessaging"> = {
    onRoutedSpawnRequest: async () => "failed",
    sessionMessaging: (id, current) => directory.client(id, current),
  };
  return { sessionTools, manager };
}
