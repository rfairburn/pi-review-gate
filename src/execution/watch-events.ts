import { AsyncLocalStorage } from "node:async_hooks";

export const WATCH_SOURCES = ["tool_call", "tool_result", "message"] as const;
export type WatchSource = typeof WATCH_SOURCES[number];
type Receive = (source: WatchSource, payload: unknown) => void;
export type WatchObserver = Receive & { armed(): boolean };

// Fresh and resumed workers share a lifecycle boundary but can start many
// adapter turns. Bind identity there, not to a process-global active task or
// the ambient context of a later transport callback. Never store event data.
const observers = new AsyncLocalStorage<WatchObserver>();

export function withWatchObserver<T>(receive: Receive, run: () => T, armed = () => true): T {
  return observers.run(Object.assign((source: WatchSource, payload: unknown) => {
    if (armed()) receive(source, payload);
  }, { armed }), run);
}

export function currentWatchObserver(): WatchObserver | undefined {
  return observers.getStore();
}
