import type { BackgroundExecutionGroup } from "./background-group-store";
import type { BackgroundTaskRecord } from "./task-state";
import type { LifecycleActivity, LifecyclePersistence, LifecycleWake } from "./task-lifecycle-services";

/** Publish a stopped task before waking. A bookkeeping error must not replace
 * a pending recovery notice with a generic launch failure or send both. */
export async function publishStoppedTask(
  group: BackgroundExecutionGroup,
  task: BackgroundTaskRecord,
  deps: { persistence: LifecyclePersistence; activity: LifecycleActivity; wake: LifecycleWake },
  notice?: string,
): Promise<void> {
  const state = task.state;
  try {
    await deps.persistence.save(group);
    await deps.persistence.publishAssociations();
  } catch (error) {
    if (!notice) throw error;
    const warning = `Failed to persist ${state} outcome: ${error instanceof Error ? error.message : String(error)}`;
    deps.activity.add(task, "bookkeeping", warning);
    notice += `\n${warning}`;
    // Keep the same final save attempt as launch rejection, without changing
    // the outcome or losing the recovery instructions if the retry fails.
    try {
      await deps.persistence.save(group);
    } catch (retryError) {
      deps.activity.add(task, "bookkeeping", `Durable save retry failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
    }
  }
  if (notice && task.state === state) await deps.wake.wake(task, "failure", notice);
}
