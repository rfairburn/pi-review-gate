import { AsyncLocalStorage } from "node:async_hooks";
import type { WorkerMessageChannel } from "./worker-message";

// Bind the owner and setting at the common task lifecycle boundary. Each
// adapter turn uses that launch's grant, including after a retry or failover.
const launches = new AsyncLocalStorage<(adapter: string) => WorkerMessageChannel | undefined>();

export function withWorkerMessages<T>(launch: (adapter: string) => WorkerMessageChannel | undefined, run: () => T): T {
  return launches.run(launch, run);
}

export function workerMessagesForLaunch(adapter: string): WorkerMessageChannel | undefined {
  return launches.getStore()?.(adapter);
}
