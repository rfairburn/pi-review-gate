import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { unresolvedConflictMarkers } from "./conflict-materialization";
import { pathsOverlap, sourceMutationCoordinator, type OwnedBlockState } from "./source-mutation-lease";

/**
 * One outstanding landing conflict gate (#25 multi-target). Gates are keyed to
 * the resolved source root: different targets keep independent gates and
 * lease blocks, so concurrent conflicts on separate repositories cannot
 * overwrite, early-release, or leak each other's block; landings into an
 * already-gated root serialize behind that root's block in the coordinator
 * instead.
 */
export interface ConflictGate {
  executionId: string;
  taskId: string;
  sourceRoot: string;
  paths: string[];
  activatedAt: string;
  manifestPath: string;
  reason: string;
  /** #126 approved (explicit force-merge only): conflicted paths whose content
   * could not carry text markers and was preserved instead. Entries with a
   * `sidecarPath` keep the worker version alongside the intact target — the
   * conflict stays unresolved while that file still exists and markClean
   * validates it. Entries without one record a worker-side deletion: no bytes
   * were fabricated, so resolution is the orchestrator's explicit act after
   * inspecting the gate and its manifest. */
  sidecars?: Array<{ path: string; sidecarPath?: string }>;
}

/** Copy a gate for snapshot/inspection exposure without sharing its path array. */
export function cloneConflictGate(gate: ConflictGate): ConflictGate {
  return { ...gate, paths: [...gate.paths] };
}

/**
 * The mandatory priority instruction for conflict gates: one block per gate
 * naming its execution/task identity and conflicted paths, or undefined when
 * there is none.
 */
export function conflictGatePrompt(gates: readonly ConflictGate[]): string | undefined {
  if (gates.length === 0) return undefined;
  return [
    "CRITICAL REVIEW-GATE WORKSPACE CONFLICT:",
    ...gates.flatMap((target) => [
      `Execution ${target.executionId}, task ${target.taskId} materialized merge conflicts in the source workspace ${target.sourceRoot}.`,
      `Conflicted paths: ${target.paths.join(", ")}.`,
      `Gate detail: ${target.reason}`,
    ]),
    "Automatic task landings into these targets are blocked. Resolve these files now, verify each workspace, then call SubtasksMarkClean.",
    "Do not claim any of these workspaces is clean or continue unrelated source mutations while a gate remains active.",
  ].join("\n");
}

/** One outstanding gate plus the handle that releases its source-mutation block. */
export interface ConflictGateEntry {
  key: string;
  gate: ConflictGate;
  release: () => void;
}

/**
 * Storage, identity, activation, and validation for the controller's
 * outstanding conflict gates. The store owns only gate bookkeeping: it holds
 * one gate per resolved source root, blocks and releases that root in the
 * source-mutation coordinator, and validates whether unresolved conflict
 * markers or preserved sidecars still block clearance. Lifecycle decisions
 * remain with its callers: the controller, and ./recovery-commands for the
 * force-merge and mark-clean transactions.
 *
 * Each install adds this store's own holder in the process-wide coordinator,
 * so releasing (markClean, same-root replacement, or detach via clear()) frees
 * only this store's block; another store's gate on the same or an overlapping
 * root keeps that root blocked.
 *
 * A held gate (#781) is a distinct same-root gate that one-gate-per-root could
 * not install. It answers {@linkcode forTask} and {@linkcode forExecution}, so
 * its task and group stay protected, and {@linkcode heldForRoot}, so its root is
 * not cleared. It is not outstanding here: it blocks nothing in the coordinator
 * and no listing, count, or prompt includes it.
 */
export class ConflictGateStore {
  private readonly gates = new Map<string, { gate: ConflictGate; release: () => void }>();
  /** Gate identity -> held gate. Kept across clear(): its owner drops it explicitly. */
  private readonly held = new Map<string, ConflictGate>();

  /** Number of outstanding gates (one per gated source root). */
  get size(): number {
    return this.gates.size;
  }

  /**
   * #25 multi-target: install one target's conflict gate and its lease block,
   * keyed by resolved source root. A same-root successor releases only that
   * root's prior block — a different target's gate and block stay untouched.
   */
  install(gate: ConflictGate): void {
    const key = resolve(gate.sourceRoot);
    this.gates.get(key)?.release();
    this.gates.set(key, {
      gate,
      release: sourceMutationCoordinator.block(gate.sourceRoot, gate.reason, this),
    });
  }

  /**
   * #682: hold `sourceRoot` blocked in the coordinator as this store's own
   * holder WITHOUT a gate entry — restore uses it to keep an incoming gate's
   * root blocked across an owner handoff, from before the prior owner's
   * gates are released until the incoming gate is installed. The returned
   * release is idempotent; clear() never releases a reservation (it holds no
   * entry), so the reserving caller must release it on every exit.
   */
  reserve(sourceRoot: string, reason: string): () => void {
    return sourceMutationCoordinator.block(sourceRoot, reason, this);
  }

  /**
   * Coordinator blocked state for `sourceRoot` scoped to this store: a reason
   * is reported only from this store's own gates; any other holder overlapping
   * the root is reported solely as `foreign`, never with its reason.
   */
  blockedState(sourceRoot: string): OwnedBlockState {
    return sourceMutationCoordinator.blockedFor(sourceRoot, this);
  }

  /** Only this store's installed gates that block mutations of the given root. */
  blockingGates(sourceRoot: string): ConflictGate[] {
    const key = resolve(sourceRoot);
    return this.entries().filter((entry) => pathsOverlap(entry.key, key)).map((entry) => entry.gate);
  }

  /** The outstanding gate for one execution group (at most one per group), else one held for it. */
  forExecution(executionId: string): ConflictGate | undefined {
    return this.find((gate) => gate.executionId === executionId);
  }

  /** The outstanding gate for one exact task, else one held for it. */
  forTask(executionId: string, taskId: string): ConflictGate | undefined {
    return this.find((gate) => gate.executionId === executionId && gate.taskId === taskId);
  }

  private find(matches: (gate: ConflictGate) => boolean): ConflictGate | undefined {
    return this.list().find(matches) ?? [...this.held.values()].find(matches);
  }

  /** #781: replace every held gate with this owner's own, keyed by gate identity. Nothing is merged. */
  replaceHeld(gates: ReadonlyMap<string, ConflictGate>): void {
    this.held.clear();
    for (const [identity, gate] of gates) this.held.set(identity, gate);
  }

  /** #781: held gates never outlive their owner. */
  clearHeld(): void {
    this.held.clear();
  }

  /** #781: a held gate on exactly this source root, if any. */
  heldForRoot(sourceRoot: string): ConflictGate | undefined {
    const key = resolve(sourceRoot);
    return [...this.held.values()].find((gate) => resolve(gate.sourceRoot) === key);
  }

  /** Every outstanding gate (snapshot of the gates only, no release handles). */
  list(): ConflictGate[] {
    return [...this.gates.values()].map(({ gate }) => gate);
  }

  /**
   * Snapshot of the current outstanding entries for validation/clearing
   * callers: a gate installed after this snapshot is taken is not validated
   * and not cleared by the caller's loop, matching the prior snapshot
   * semantics exactly.
   */
  entries(): ConflictGateEntry[] {
    return [...this.gates.entries()].map(([key, { gate, release }]) => ({ key, gate, release }));
  }

  /** Drop one entry's bookkeeping without releasing its lease block. */
  delete(key: string): void {
    this.gates.delete(key);
  }

  /**
   * Whether `entry` (from a prior entries() snapshot) is still the exact
   * installed gate for its root. A same-root successor installed after the
   * snapshot — by a later force-merge, or by a restore after an owner
   * transition — has its own gate and its own release handle, so it is never
   * mistaken for the snapshotted entry.
   */
  isCurrent(entry: ConflictGateEntry): boolean {
    const current = this.gates.get(entry.key);
    return current !== undefined && current.gate === entry.gate && current.release === entry.release;
  }

  /**
   * Drop the bookkeeping of exactly `entry`, without releasing its lease
   * block, only while it is still the installed gate for its root. Returns
   * false (and changes nothing) when the root now holds a different gate or
   * none, so a stale caller can never forget a successor gate while that
   * successor's coordinator holder stays blocked.
   */
  deleteIfCurrent(entry: ConflictGateEntry): boolean {
    if (!this.isCurrent(entry)) return false;
    this.gates.delete(entry.key);
    return true;
  }

  /**
   * Release every block this store holds and drop all its installed gates.
   * Detach uses this; the persisted snapshot re-blocks each gate on restore.
   * Held gates stay: a restore fills them for the next owner just before this
   * runs. Another store's holders are never released.
   */
  clear(): void {
    for (const { release } of this.gates.values()) release();
    this.gates.clear();
  }

  /**
   * Validate every outstanding gate before any clearance: unresolved diff3
   * markers (preserved sidecar conflicts are excluded from the marker scan)
   * and preserved sidecars still present alongside their target each keep the
   * clearance blocked. Returns one dirty reason per finding, root-prefixed
   * when several gates are outstanding so each dirty target stays actionable;
   * the single-gate message keeps its exact prior shape. A caller that will
   * clear gates passes the exact entries() snapshot it validates, so only
   * those validated entries are eligible for its clearance.
   */
  async unresolvedReasons(entries: ConflictGateEntry[] = this.entries()): Promise<string[]> {
    const dirty: string[] = [];
    for (const { gate } of entries) {
      // #126 approved force-only fallback: preserved non-text conflicts
      // (symlink/type change, oversized side, worker-side deletion) never carry
      // diff3 markers, and their destination may be a symlink or a large/special
      // file. Reading them adds no verification value and could follow an unsafe
      // symlink or allocate unboundedly, so they are excluded from the marker
      // scan; their resolution is governed by the sidecar check below plus the
      // explicit markClean attestation.
      const preserved = new Set((gate.sidecars ?? []).map((sidecar) => sidecar.path));
      const unresolved = await unresolvedConflictMarkers(
        gate.sourceRoot,
        gate.paths.filter((path) => !preserved.has(path)),
      );
      if (unresolved.length > 0) {
        dirty.push(entries.length === 1 ? unresolved.join(", ") : `${gate.sourceRoot}: ${unresolved.join(", ")}`);
      }
      // #126 approved (explicit force-merge only): a preserved conflict is
      // resolved only once the worker version saved alongside has been handled
      // (chosen or discarded). While it still exists, the gate stays
      // unresolved. Record-only entries (worker-side deletion) have no file to
      // check; their resolution is the orchestrator's explicit act attested by
      // markClean.
      for (const sidecar of gate.sidecars ?? []) {
        if (!sidecar.sidecarPath) continue;
        const present = await stat(sidecar.sidecarPath).catch(() => undefined);
        if (present) {
          dirty.push(entries.length === 1
            ? `preserved conflict ${sidecar.path} still has its worker version saved alongside at ${sidecar.sidecarPath}; choose a side and remove the other file`
            : `${gate.sourceRoot}: preserved conflict ${sidecar.path} still has its worker version saved alongside at ${sidecar.sidecarPath}`);
        }
      }
    }
    return dirty;
  }
}