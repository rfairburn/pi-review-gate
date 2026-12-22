/** Adapter observations for one owned automatic review, not sidebar display state.
 * A revision changes when new work can invalidate a previously idle observation,
 * including work that has already stopped by the next check. */
export type ReviewReadiness = (
  | { readonly state: "idle" }
  | { readonly state: "running"; readonly count: number; readonly detail?: string }
  | { readonly state: "unknown"; readonly detail: string }
) & { readonly revision?: string | number };

/** Keep model-supplied identifiers and titles on a bounded line. */
export function nameBlockers(names: readonly string[]): string {
  const shown = names.slice(0, 8).map((name) => {
    const line = name.replace(/\s+/g, " ").trim();
    return line.length > 160 ? `${line.slice(0, 159)}…` : line;
  });
  if (names.length > shown.length) shown.push(`and ${names.length - shown.length} more`);
  return shown.join(", ");
}

/** An existing result notification already owns the wake. Do not manufacture
 * another turn, or admit a review because the active count just reached zero. */
export function withPendingResults(work: ReviewReadiness, results: readonly string[]): ReviewReadiness {
  if (!results.length) return work;
  return withBlockers(work, results.length, `the parent still needs to process subtask results (${nameBlockers(results)}). If a notification is missing, ask the assistant to inspect the named subtasks with SubtasksInspect and finish the work`);
}

/** #1209: a settled task no longer counts as active, but its conflict markers
 * are still in the parent's workspace. */
export function withLandingConflicts(work: ReviewReadiness, tasks: readonly string[]): ReviewReadiness {
  if (!tasks.length) return work;
  return withBlockers(work, tasks.length, `subtask landing conflicts are unresolved (${nameBlockers(tasks)}). Ask the assistant to resolve them and call SubtasksMarkClean`);
}

function withBlockers(work: ReviewReadiness, count: number, pending: string): ReviewReadiness {
  if (work.state === "unknown") return { ...work, detail: `${work.detail}; ${pending}` };
  if (work.state === "idle") return { ...work, state: "running", count, detail: pending };
  return { ...work, count: work.count + count,
    detail: `${work.detail ?? `${work.count} background task(s) remain active`} and ${pending}` };
}

/** One admission attempt, from settlement through verdict recording. Once a
 * check fails, later idle observations cannot legitimize the old snapshot.
 * Resumption always makes a new attempt against the preserved review window. */
export class ReviewReadinessController {
  private initial?: ReviewReadiness;
  private blocked?: ReviewReadiness;

  constructor(
    private readonly observe: () => ReviewReadiness | Promise<ReviewReadiness>,
    private readonly signal?: AbortSignal,
  ) {}

  get deferred(): boolean { return this.blocked !== undefined; }

  async check(): Promise<boolean> {
    const signal = this.signal;
    if (this.deferred || signal?.aborted) return false;
    // A provider census can outlive its Stop deadline. Release this attempt
    // without waiting for the provider, even if it ignores cancellation.
    let cancel: (() => void) | undefined;
    let observation: ReviewReadiness | undefined;
    try {
      const read = Promise.resolve().then(() => signal?.aborted ? undefined : this.observe());
      observation = signal ? await Promise.race([read, new Promise<undefined>(resolve => {
        cancel = () => resolve(undefined);
        signal.addEventListener("abort", cancel, { once: true });
      })]) : await read;
    } catch {
      observation = undefined;
    } finally {
      if (cancel) signal?.removeEventListener("abort", cancel);
    }
    if (signal?.aborted || this.deferred) return false;
    if (observation?.state !== "idle") {
      this.blocked = observation ?? { state: "unknown", detail: "background activity could not be read" };
      return false;
    }
    this.initial ??= observation;
    if (observation.revision !== this.initial.revision) {
      this.blocked = { state: "unknown", detail: "background work changed during review preparation or assessment" };
      return false;
    }
    return true;
  }

  notice(resumeGuidance: string): string {
    const fact = this.blocked;
    const reason = fact?.state === "running"
      ? `deferred while ${fact.detail || `${fact.count} background task(s) remain active`}`
      : `blocked because background state could not be verified: ${fact?.state === "unknown" ? fact.detail : "readiness unavailable"}`;
    return `review gate: automatic review ${reason}. Review remains pending. ${resumeGuidance}`;
  }
}
