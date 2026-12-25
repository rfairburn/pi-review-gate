import { ownershipAcknowledgement, ownershipVerdict } from "./background-shell/ownership";

export interface TrackedBackgroundProcess {
  id: string;
  label: string;
  pid: number;
  processGroupId: number;
  /** Windows only: the job-object ownership record path (from ShellStart
   *  details). Present when the extension that started the job uses the
   *  job-object watchdog; its verdict then bounds the job, not the root pid. */
  ownershipMarker?: string;
  /** Windows only: present when ShellStart launched the job on the Store/MSIX
   *  route (#800); the record is then validated as a Store record. */
  ownershipRoute?: "msix";
  /**
   * #596 part 2: a per-snapshot OBSERVATION, never tracked state. A `running`
   * entry returned by `snapshot()` carries it when the job is blocked purely
   * because its ownership evidence is unreadable (the shell root exited and no
   * verdict can be reached), as opposed to positively proven to be running.
   * It is recomputed on every snapshot and never persisted on the stored
   * tracker, so there is exactly one representation of the job. Nothing about
   * `running` membership changes: an unverifiable job blocks readiness exactly
   * as before (fail closed).
   */
  ownership?: "unverifiable";
}

export interface BackgroundReadinessSnapshot {
  revision: number;
  running: TrackedBackgroundProcess[];
  unverifiable: string[];
}

const SHELL_START_RESULT = /Started\s+"([^"]*)"\s+as\s+(\S+)\s+\(pid\s+(\d+)\)(?:[.;]|(?=\s|$))/i;

/**
 * Best-effort readiness tracking for the ShellStart tool contract. On
 * macOS/Linux the detached child pid is also its process-group id, so group
 * liveness remains authoritative even when the shell leader exits before a
 * descendant.
 *
 * Windows has no process groups, so the extension instead hands each job's
 * whole tree to a Windows job object (KILL_ON_JOB_CLOSE) held by a per-job
 * watchdog that outlives the shell root and records its state in a marker file
 * whose path travels in the ShellStart details (`ownershipMarker`). The verdict
 * is liveness-based, not freshness-based: while the root is alive the job runs;
 * after the root exits, a `running` record naming a live watchdog keeps it
 * running, a terminal record (`released`/`terminated`/`failed`) or a dead
 * watchdog pid verifies it clear (KILL_ON_JOB_CLOSE makes the kernel kill every
 * member when the watchdog's sole handle closes), and a missing or unreadable
 * record is UNVERIFIABLE — it keeps readiness blocked rather than claiming
 * completion from absent evidence. On the Store/MSIX route (#800) the record
 * alone decides, whatever the launcher pid's liveness: only an explicit
 * terminal Store record clears, and a missing, malformed, or `running` record
 * (live or dead watchdog) blocks.
 *
 * Honest bounds: results that carry no ownership marker (older extension,
 * text-only fallback) degrade to root-pid liveness on Windows, which cannot see
 * descendants that outlive the shell; and a `running` record can over-report by
 * at most one watchdog poll after its last refresh, plus about ten seconds if
 * another process blocks the final record write.
 */
export class BackgroundProcessReadiness {
  /** Keyed by process group (root pid on Windows) — except a Store/MSIX job
   *  (#800), keyed by its unique ownership marker: its Node-facing launcher
   *  pid can be reused by a later start while this job's ownership obligation
   *  is still unresolved, and that later start must never overwrite it. */
  private readonly processes = new Map<number | string, TrackedBackgroundProcess>();
  private readonly unverifiable = new Set<string>();
  private revision = 0;

  observeToolResult(toolName: string, result: unknown, isError = false): TrackedBackgroundProcess | undefined {
    if (toolName !== "ShellStart" || isError) return undefined;
    const structured = structuredShellStart(result);
    if (structured) {
      const key = structured.ownershipRoute === "msix" && structured.ownershipMarker
        ? structured.ownershipMarker
        : structured.processGroupId;
      this.processes.set(key, structured);
      this.revision += 1;
      return structured;
    }
    const text = textFromToolResult(result);
    if (!/\bStarted\b/i.test(text)) return undefined;
    const match = text.match(SHELL_START_RESULT);
    if (!match) {
      this.unverifiable.add(singleLine(text).slice(0, 500) || "ShellStart returned an unparseable success result.");
      this.revision += 1;
      return undefined;
    }
    const pid = Number(match[3]);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      this.unverifiable.add(singleLine(text).slice(0, 500));
      this.revision += 1;
      return undefined;
    }
    const tracked = {
      id: match[2],
      label: match[1] || match[2],
      pid,
      processGroupId: pid,
    };
    this.processes.set(tracked.processGroupId, tracked);
    this.revision += 1;
    return tracked;
  }

  snapshot(): BackgroundReadinessSnapshot {
    const running: TrackedBackgroundProcess[] = [];
    for (const [key, tracked] of this.processes) {
      let alive: boolean;
      // #596 part 2: computed alongside the existing verdict so the flag can
      // never disagree with (or replace) it, and only for an entry that stays
      // in `running`. Fresh copies are handed out so a consumer can never
      // mutate the stored tracker through a snapshot.
      let ownershipUnverifiable = false;
      if (process.platform === "win32" && tracked.ownershipMarker && tracked.ownershipRoute === "msix") {
        // Store/MSIX route (#800): the per-job marker alone decides. Only an
        // explicit, strictly validated terminal record clears; a missing,
        // malformed, or `running` record blocks. The launcher pid is never
        // consulted, so its reuse by an unrelated live process cannot hold a
        // verified-settled job open (and never proves an unsettled one clear).
        alive = ownershipAcknowledgement(tracked.ownershipMarker, "msix") === undefined;
        // A possibly reused live launcher pid only suppresses the flag; it can
        // never clear the job, and a dead launcher pid never clears it either.
        ownershipUnverifiable = alive
          && !processIsAlive(tracked.pid)
          && ownershipVerdict(tracked.ownershipMarker, false, processIsAlive, "msix") === "unverifiable";
      } else if (process.platform === "win32" && tracked.ownershipMarker) {
        // Job-object ownership bounds the job, not the root pid: keep a
        // root-exited job accounted for until its record verifies completion,
        // and treat missing evidence as blocking (it stays in `running` —
        // fail closed), never as clear.
        const verdict = ownershipVerdict(tracked.ownershipMarker, processIsAlive(tracked.pid), processIsAlive);
        alive = verdict !== "clear";
        ownershipUnverifiable = verdict === "unverifiable";
      } else {
        alive = process.platform === "win32"
          ? processIsAlive(tracked.pid)
          : processGroupIsAlive(tracked.processGroupId);
      }
      if (!alive) {
        this.processes.delete(key);
        this.revision += 1;
        continue;
      }
      running.push(ownershipUnverifiable ? { ...tracked, ownership: "unverifiable" } : { ...tracked });
    }
    return {
      revision: this.revision,
      running,
      unverifiable: [...this.unverifiable],
    };
  }

  clear(): void {
    if (this.processes.size > 0 || this.unverifiable.size > 0) this.revision += 1;
    this.processes.clear();
    this.unverifiable.clear();
  }
}

function structuredShellStart(value: unknown): TrackedBackgroundProcess | undefined {
  const seen = new Set<unknown>();
  const visit = (candidate: unknown): TrackedBackgroundProcess | undefined => {
    if (!candidate || typeof candidate !== "object" || seen.has(candidate)) return undefined;
    seen.add(candidate);
    if (Array.isArray(candidate)) {
      for (const entry of candidate) {
        const found = visit(entry);
        if (found) return found;
      }
      return undefined;
    }
    const record = candidate as Record<string, unknown>;
    if (record.kind === "pi-review-bg-shell" && record.event === "started") {
      const id = typeof record.id === "string" ? record.id : undefined;
      const label = typeof record.label === "string" ? record.label : undefined;
      const pid = typeof record.pid === "number" ? record.pid : undefined;
      // Windows details carry no process group; the root pid stands in for it.
      const processGroupId = typeof record.processGroupId === "number" ? record.processGroupId : pid;
      const ownershipMarker = typeof record.ownershipMarker === "string" ? record.ownershipMarker : undefined;
      if (id && label && positiveSafeInteger(pid) && positiveSafeInteger(processGroupId)) {
        return {
          id,
          label,
          pid,
          processGroupId,
          ...(ownershipMarker ? { ownershipMarker } : {}),
          ...(ownershipMarker && record.ownershipRoute === "msix" ? { ownershipRoute: "msix" as const } : {}),
        };
      }
      return undefined;
    }
    for (const key of ["result", "details", "content"]) {
      const found = visit(record[key]);
      if (found) return found;
    }
    return undefined;
  };
  return visit(value);
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function textFromToolResult(value: unknown): string {
  const seen = new Set<unknown>();
  const texts: string[] = [];
  const visit = (candidate: unknown): void => {
    if (typeof candidate === "string") {
      texts.push(candidate);
      return;
    }
    if (!candidate || typeof candidate !== "object" || seen.has(candidate)) return;
    seen.add(candidate);
    if (Array.isArray(candidate)) {
      for (const entry of candidate) visit(entry);
      return;
    }
    const record = candidate as Record<string, unknown>;
    if (typeof record.text === "string") texts.push(record.text);
    for (const key of ["result", "content", "message", "output"]) {
      if (record[key] !== undefined) visit(record[key]);
    }
  };
  visit(value);
  return texts.join("\n");
}

function processGroupIsAlive(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return isErrnoException(error) && error.code === "EPERM";
  }
}

/** Single-process liveness (Windows: no process groups to query). EPERM means
 *  the process exists but is not ours to signal — alive, not dead. */
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoException(error) && error.code === "EPERM";
  }
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
