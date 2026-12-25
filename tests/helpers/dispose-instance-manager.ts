import type { InstanceManager } from "../../src/session-host/instances";

/**
 * Teardown for a manager whose children are in-process fakes.
 *
 * A plain `dispose()` gives each live child the production stop window: 8 s to
 * exit and 2 s more after it is forced. On Windows no signal is sent before the
 * force, so a fake that nobody told to exit costs every case that whole wait.
 * The same stop ladder runs here through the public shutdown with a short
 * window; `dispose()` then shares its result and releases what remains.
 *
 * Only for cleanup. A case about stopping or disposal calls the manager itself,
 * and a manager that owns real processes keeps the production window.
 */
export async function disposeInstanceManager(manager: InstanceManager): Promise<void> {
  await manager.shutdown({ graceMs: 25, killMs: 25 });
  await manager.dispose();
}
