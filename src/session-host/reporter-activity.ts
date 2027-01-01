/**
 * The reporter's activity and status authority (issue #796).
 *
 * This owner keeps the observed activity axes together: readiness, the generic
 * activity line, pending/modal input, both owned-work channels, startup
 * authority, registry refreshes, and the decision to publish or deduplicate a
 * status snapshot. The reporter remains the owner of the socket, native session
 * control, RPC ledgers, and process-global sticky/terminal lifecycle. It lends
 * this owner only narrow live capabilities and receives explicit publication
 * events; it does not maintain a second activity state machine.
 *
 * The registry remains the source of owned-work truth. This owner mirrors only
 * its bounded public snapshots into the status projection, never infers zero
 * from an incomplete registry, and contains listener/publication failures so
 * observation cannot change native work.
 */

import { extractToolName } from "../pi";
import { isRecord } from "../record-guard";
import {
  activeActivitySnapshot,
  ownedActivitySnapshot,
  reconcileRetiredExecutionActivity,
  refreshOwnedActivityIntent,
  subscribeOwnedActivity,
} from "./owned-activity";
import { readPiModelId } from "./session-peer-pi";
import {
  hasCompleteSessionIdle,
  sanitizeActivityLine,
  type SessionHostNativeSession,
  type SessionHostStatus,
} from "./protocol";

/**
 * Process-local coordination between the authenticated reporter and the review
 * gate's own session_start restore. The reporter is loaded first, so its hook
 * resolves before the gate starts restoring. The reporter therefore defers its
 * FIRST loaded/Ready status until the gate reports that this exact session's
 * restore boundary settled. A fresh runtime never replays a prior busy/unknown
 * history; a restored conversation with no current admitted/resumed work then
 * reaches its first Ready state as actual idle/zero. Genuine source
 * unreadability still publishes unknown, never a fabricated zero.
 */
export const SESSION_HOST_RESTORE_STATE_KEY = Symbol.for(
  "pi-review-gate.session-host.restore-coordination.v1",
);

interface RestoreCoordinationState {
  epoch: number;
  phase: "idle" | "in-progress" | "complete";
  sessionId: string | undefined;
  token: object | undefined;
  listeners: Set<() => void>;
}

export interface SessionHostRestoreCompletion {
  readonly epoch: number;
  readonly token: object;
}

function restoreCoordinationState(create: boolean): RestoreCoordinationState | undefined {
  try {
    const storage = globalThis as Record<PropertyKey, unknown>;
    const existing = storage[SESSION_HOST_RESTORE_STATE_KEY];
    if (existing !== undefined) {
      if (typeof existing !== "object" || existing === null) return undefined;
      const candidate = existing as Partial<RestoreCoordinationState>;
      if (typeof candidate.epoch !== "number" || !Number.isSafeInteger(candidate.epoch)
        || (candidate.phase !== "idle" && candidate.phase !== "in-progress" && candidate.phase !== "complete")
        || !(candidate.listeners instanceof Set)) return undefined;
      return candidate as RestoreCoordinationState;
    }
    if (!create) return undefined;
    const state: RestoreCoordinationState = {
      epoch: 0,
      phase: "idle",
      sessionId: undefined,
      token: undefined,
      listeners: new Set(),
    };
    storage[SESSION_HOST_RESTORE_STATE_KEY] = state;
    return state;
  } catch {
    return undefined;
  }
}

/** Begin one gate restore for an exact native session, superseding any stale in-flight marker. */
export function beginSessionHostRestore(sessionId?: string): SessionHostRestoreCompletion {
  const state = restoreCoordinationState(true);
  if (!state) return { epoch: 0, token: Object.freeze({}) };
  state.epoch += 1;
  state.phase = "in-progress";
  state.sessionId = sessionId;
  const token = Object.freeze({ restoreEpoch: state.epoch });
  state.token = token;
  return { epoch: state.epoch, token };
}

/** Mark exactly that restore complete; a superseded token is ignored. */
export function completeSessionHostRestore(completion: SessionHostRestoreCompletion): void {
  const state = restoreCoordinationState(false);
  if (!state || state.phase !== "in-progress" || state.token !== completion.token) return;
  state.phase = "complete";
  state.token = undefined;
  for (const listener of [...state.listeners]) {
    try {
      listener();
    } catch {
      // A reader failure must never change the gate's native startup path.
    }
  }
}

function subscribeSessionHostRestore(listener: () => void): () => void {
  const state = restoreCoordinationState(true);
  if (!state) return () => undefined;
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/** Single bounded fallback if a gate restore never reaches its completion boundary. */
const STARTUP_RESTORE_DEADLINE_MS = 15_000;

type ReporterActivityReadiness = "idle" | "busy" | "unknown";

/** The native metadata borrowed by the status projection, never owned by it. */
export interface ReporterActivityNativeStatus {
  readonly session: SessionHostNativeSession | null;
  readonly explicitName: boolean;
}

/**
 * Live capabilities supplied by the reporter. These are deliberately narrow:
 * the owner cannot write a socket, mutate native session state, or settle an
 * RPC. Publication callbacks are events, not a second transport implementation.
 */
export interface ReporterActivityPorts {
  readonly instanceId: string;
  readonly generation: string;
  /** The reporter's existing transport/session fence; never a second epoch. */
  readonly sessionGeneration: () => number;
  readonly messagingEnabled: boolean;
  readonly isActive: () => boolean;
  readonly isShutdownRequested: () => boolean;
  readonly context: () => unknown;
  readonly nativeStatus: () => ReporterActivityNativeStatus;
  readonly nextSequence: () => number;
  /** Commit and offer one ordinary status to the reporter's transport. */
  readonly publishStatus: (snapshot: SessionHostStatus) => void;
  /** Commit a correlated census snapshot without offering an ordinary status. */
  readonly commitCorrelated: (snapshot: SessionHostStatus) => void;
}

/** Native activity transitions admitted by the reporter's Pi hooks. */
export type ReporterActivityEvent =
  | { readonly type: "agent_start" }
  | { readonly type: "agent_settled"; readonly context: unknown }
  | { readonly type: "tool_execution_start"; readonly args: unknown[] }
  | { readonly type: "ui_prompt_start" }
  | { readonly type: "ui_prompt_end" };

/** Native nested tool calls carry a parent marker on the event args. */
function hasNativeParentMarker(args: unknown[]): boolean {
  return args.some((arg) => isRecord(arg) && typeof arg.parentToolCallId === "string" && arg.parentToolCallId.length > 0);
}

/**
 * One activity owner for one reporter incarnation. `beginSession` and
 * `stopSession` are the synchronous fencing prefixes; `resetSession` and
 * `resetStopped` are the corresponding state resets at the reporter's existing
 * lifecycle points. Keeping those phases explicit preserves reentrant native
 * getter/setter ordering without giving the reporter a second activity store.
 */
export class ReporterActivity {
  readonly #ports: ReporterActivityPorts;
  #disposed = false;

  #busy: boolean | null = null;
  #pendingInput: boolean | null = null;
  #inputSurface = false;
  #backgroundTasks: number | null = null;
  #backgroundShells: number | null = null;
  #activeTasks: number | null = null;
  #activeShells: number | null = null;
  #activity: string[] = [];
  #lastSnapshot: SessionHostStatus | undefined;

  #startupStatusPending = false;
  #startupFinishing = false;
  #startupWaiters: Array<() => void> = [];
  #startupDeadline: NodeJS.Timeout | undefined;
  #unsubscribeRestore: (() => void) | undefined;
  #startupRestoreBaseline = 0;
  #startupRestoreSessionId: string | undefined;
  #unsubscribeOwnedActivity: (() => void) | undefined;

  constructor(ports: ReporterActivityPorts) {
    if (typeof ports !== "object" || ports === null
      || typeof ports.sessionGeneration !== "function"
      || typeof ports.isActive !== "function" || typeof ports.isShutdownRequested !== "function"
      || typeof ports.context !== "function" || typeof ports.nativeStatus !== "function"
      || typeof ports.nextSequence !== "function" || typeof ports.publishStatus !== "function"
      || typeof ports.commitCorrelated !== "function") {
      throw new TypeError("reporter activity ports must be callable");
    }
    this.#ports = ports;
    // Event-driven only: the registry notifies on a real ownership change, so
    // no timer or polling is introduced here. Late events are fenced by the
    // reporter's live capability and this incarnation's disposal flag.
    this.#unsubscribeOwnedActivity = subscribeOwnedActivity(() => {
      if (this.#disposed || !this.#ports.isActive()) return;
      this.#syncOwnedActivity();
      this.emit();
    });
  }

  /** Clear the prior startup boundary before any native observer is touched. */
  beginSession(): void {
    this.#clearStartupCoordination();
  }

  /** Resume at the reporter's active transition, after observer restoration
   * (which can re-enter teardown). Do not reattach a detached listener. */
  activateSession(): void {
    this.#disposed = false;
  }

  /** Reset one newly installed session at the reporter's original reset point. */
  resetSession(): void {
    if (this.#disposed) return;
    this.#busy = null;
    this.#pendingInput = null;
    this.#inputSurface = false;
    this.#activity = [];
    this.#lastSnapshot = undefined;
  }

  /** Mirror the registry's two independent channels into this projection. */
  syncCounts(): void {
    if (!this.#disposed) this.#syncOwnedActivity();
  }

  /** Arm the first-status fence after native session metadata has been read. */
  startStartup(sessionId: string | undefined): void {
    if (this.#disposed) return;
    const initialRestoreState = restoreCoordinationState(false);
    // A reload can replace the reporter while the same session's restore is
    // still in flight. Treat that exact marker as the boundary to await rather
    // than publishing a pre-restore first status.
    this.#startupRestoreBaseline = initialRestoreState?.phase === "in-progress"
      ? Math.max(0, initialRestoreState.epoch - 1)
      : (initialRestoreState?.epoch ?? 0);
    this.#startupRestoreSessionId = sessionId;
    this.#startupStatusPending = true;
  }

  /** Fence startup and invalidate this incarnation's asynchronous readers. */
  stopSession(): void {
    this.#clearStartupCoordination();
  }

  /** Leave every observed axis unknown while the registry retains its tokens. */
  resetStopped(): void {
    this.#busy = null;
    this.#pendingInput = null;
    this.#inputSurface = false;
    this.#backgroundTasks = null;
    this.#backgroundShells = null;
    this.#activeTasks = null;
    this.#activeShells = null;
    this.#activity = [];
    this.#lastSnapshot = undefined;
  }

  startupPending(): boolean {
    return this.#startupStatusPending;
  }

  /** Resolve after the first authoritative loaded status has been emitted. */
  waitForStartupAuthoritative(): Promise<void> {
    if (this.#disposed || !this.#startupStatusPending) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#startupWaiters.push(resolve);
    });
  }

  /** Run the session_start recovery in its original synchronous/async order. */
  async recoverSession(): Promise<void> {
    try {
      await reconcileRetiredExecutionActivity();
      await refreshOwnedActivityIntent();
    } catch {
      // Telemetry recovery/reporting never changes native session startup. A
      // failed recovery must not latch the first status forever.
    }
    this.awaitStartupRestore();
  }

  /** Explicit forced refresh; false means the source read was unavailable. */
  async refreshRegistry(): Promise<boolean> {
    if (this.#disposed) return false;
    try {
      await refreshOwnedActivityIntent();
      return true;
    } catch {
      return false;
    }
  }

  /** Rebuild counts/readiness after a safe reconnect, then force one frame. */
  refreshFromSources(force = false): void {
    if (this.#disposed || !this.#ports.isActive()) return;
    this.#syncOwnedActivity();
    this.#applyReadiness(this.#probeReadiness(this.#ports.context()));
    this.emit(force);
  }

  /** Apply one typed native activity event. */
  accept(event: ReporterActivityEvent): void {
    if (this.#disposed || !this.#ports.isActive()) return;
    switch (event.type) {
      case "agent_start":
        this.#applyReadiness("busy");
        this.emit();
        return;
      case "agent_settled":
        // Settled is the only boundary where Pi guarantees no automatic
        // continuation remains; probe live idleness instead of assuming it.
        this.#applyReadiness(this.#probeReadiness(event.context));
        this.emit();
        return;
      case "tool_execution_start": {
        // Top-level executions only: native nested calls carry a parent marker,
        // and task children are never introspected.
        if (hasNativeParentMarker(event.args)) return;
        const line = sanitizeActivityLine(extractToolName(event.args));
        if (!line) return;
        this.#activity = [line];
        this.emit();
        return;
      }
      case "ui_prompt_start":
        this.#inputSurface = true;
        this.emit();
        return;
      case "ui_prompt_end":
        this.#inputSurface = false;
        this.emit();
        return;
    }
  }

  /** Observe one successful/failed native widget operation. */
  observePendingInput(value: boolean | null): void {
    if (this.#disposed || !this.#ports.isActive()) return;
    this.#pendingInput = value;
    this.emit();
  }

  /** Invalidate a cached clear without publishing an intermediate frame. */
  invalidatePendingInput(): void {
    if (!this.#disposed) this.#pendingInput = null;
  }

  /** Whether a modal prompt or a positively observed question is open. */
  humanInputPending(): boolean {
    return this.#inputSurface || this.#pendingInput === true;
  }

  /**
   * Validate the cached-clear proof at the reporter's observer seam. Unknown
   * or no-longer-verifiable state is never treated as a clear question panel.
   */
  questionStateUnknown(isLiveObserver: () => boolean): boolean {
    if (this.#disposed) return true;
    if (this.#pendingInput !== false) return true;
    try {
      if (isLiveObserver()) return false;
    } catch {
      // The live sink can no longer be verified.
    }
    this.#pendingInput = null;
    this.emit();
    return true;
  }

  /**
   * Probe readiness and rebuild both count channels for the shutdown idle gate.
   * The caller's fence is checked immediately after the public probe, before
   * any registry/readiness mutation, just as in the native control path.
   */
  observeIdle(context: unknown, isCurrent: () => boolean): boolean {
    if (this.#disposed) return false;
    const readiness = this.#probeReadiness(context);
    if (!isCurrent()) return false;
    const owned = ownedActivitySnapshot();
    this.#applyReadiness(readiness);
    this.#backgroundTasks = owned.backgroundTasks;
    this.#backgroundShells = owned.backgroundShells;
    // Keep the intent channel current for the frame; the idle-only stop gate
    // remains the conservative ownership channel.
    const active = activeActivitySnapshot();
    this.#activeTasks = active.activeTasks;
    this.#activeShells = active.activeShells;
    return hasCompleteSessionIdle({
      busy: this.#busy,
      pendingInput: this.#pendingInput,
      inputSurface: this.#inputSurface,
      backgroundTasks: this.#backgroundTasks,
      backgroundShells: this.#backgroundShells,
    });
  }

  /**
   * Build and commit one authoritative correlated census snapshot. The caller
   * has already performed its transport/session fences and explicit registry
   * refresh. Undefined means the defensive sequence guard rejected the build;
   * no correlated publication or sticky commit is made in that case.
   */
  census(context: unknown, afterSequence: number): SessionHostStatus | undefined {
    this.#syncOwnedActivity();
    // This is an authoritative census, not an ordinary lifecycle notification:
    // failed/unavailable readiness must report unknown rather than certifying
    // cached busy/activity. Ordinary agent_settled keeps cached-busy semantics.
    const readiness = this.#probeReadiness(context);
    if (readiness === "unknown") {
      this.#busy = null;
      this.#activity = [];
    } else {
      this.#applyReadiness(readiness);
    }
    const snapshot = this.#createSnapshot();
    if (snapshot.sequence <= afterSequence) return undefined;
    this.#lastSnapshot = snapshot;
    this.#ports.commitCorrelated(snapshot);
    return snapshot;
  }

  /** Publish a genuinely changed projection, or nothing when deduplicated. */
  emit(force = false): void {
    if (this.#disposed || !this.#ports.isActive() || this.#ports.isShutdownRequested()) return;
    // The first loaded status is emitted only by finishStartup after the
    // authoritative refresh and this session's restore boundary.
    if (this.#startupStatusPending) return;
    if (!force && this.#lastSnapshot
      && this.#lastSnapshot.busy === this.#busy
      && this.#lastSnapshot.pendingInput === this.#pendingInput
      && this.#lastSnapshot.inputSurface === this.#inputSurface
      && (this.#lastSnapshot.backgroundTasks ?? null) === this.#backgroundTasks
      && (this.#lastSnapshot.backgroundShells ?? null) === this.#backgroundShells
      && (this.#lastSnapshot.activeTasks ?? null) === this.#activeTasks
      && (this.#lastSnapshot.activeShells ?? null) === this.#activeShells
      && this.#lastSnapshot.activity.join("\u0000") === this.#activity.join("\u0000")
      && (!this.#ports.messagingEnabled
        || (this.#lastSnapshot.model ?? null) === readPiModelId(this.#ports.context()))) {
      const native = this.#ports.nativeStatus();
      if ((!this.#ports.messagingEnabled
          || (this.#lastSnapshot.explicitSessionName === true) === (native.session !== null && native.explicitName))
        && JSON.stringify(this.#lastSnapshot.nativeSession ?? null) === JSON.stringify(native.session)) {
        return; // Unchanged: no new frame.
      }
    }
    const snapshot = this.#createSnapshot();
    this.#lastSnapshot = snapshot;
    this.#ports.publishStatus(snapshot);
  }

  /** Detach only the registry listener, preserving the reporter's teardown order. */
  detach(): void {
    try {
      this.#unsubscribeOwnedActivity?.();
    } catch {
      // Best-effort reader detach; the registry contains listener failures.
    }
    this.#unsubscribeOwnedActivity = undefined;
  }

  /** Detach this incarnation's registry listener and cancel startup work. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#clearStartupCoordination();
    this.detach();
  }

  #clearStartupCoordination(): void {
    if (this.#startupDeadline) {
      clearTimeout(this.#startupDeadline);
      this.#startupDeadline = undefined;
    }
    try {
      this.#unsubscribeRestore?.();
    } catch {
      // Listener detach is best effort; the coordination state is process-local.
    }
    this.#unsubscribeRestore = undefined;
    this.#startupStatusPending = false;
    this.#startupFinishing = false;
    const waiters = this.#startupWaiters.splice(0);
    for (const resolve of waiters) {
      try {
        resolve();
      } catch {
        // A request waiter's Promise machinery is outside the reporter contract.
      }
    }
  }

  /** Emit the FIRST authoritative loaded status after the restore boundary. */
  #finishStartup(): void {
    if (!this.#startupStatusPending || this.#startupFinishing || this.#disposed) return;
    this.#startupFinishing = true;
    const generation = this.#ports.sessionGeneration();
    void (async () => {
      // Run ONE final explicit owning-source pass at the true restored
      // boundary, before the first Ready frame.
      try {
        await refreshOwnedActivityIntent();
      } catch {
        // A failed read stays truthful unknown; never infer zero.
      }
      if (this.#disposed || !this.#startupStatusPending || !this.#ports.isActive()
        || this.#ports.isShutdownRequested() || generation !== this.#ports.sessionGeneration()) {
        this.#startupFinishing = false;
        return;
      }
      const waiters = this.#startupWaiters;
      this.#startupWaiters = [];
      this.#clearStartupCoordination();
      this.#syncOwnedActivity();
      // An explicit lifecycle/tool event observed while the authoritative
      // startup pass was settling is real current work; never overwrite it
      // with a possibly stale idle probe.
      const eventObserved = this.#busy === true || this.#activity.length > 0;
      if (!eventObserved) this.#applyReadiness(this.#probeReadiness(this.#ports.context()));
      this.emit();
      // Request handlers waiting on startup now rebuild their own fresh
      // correlated snapshot (including another explicit read).
      for (const resolve of waiters) {
        try {
          resolve();
        } catch {
          // A request waiter's Promise machinery is outside this contract.
        }
      }
    })();
  }

  #restoreMatchesStartup(): boolean {
    const state = restoreCoordinationState(false);
    if (!state || state.epoch <= this.#startupRestoreBaseline) return false;
    if (state.sessionId !== undefined && this.#startupRestoreSessionId !== undefined
      && state.sessionId !== this.#startupRestoreSessionId) return false;
    return true;
  }

  /** Wait for this exact session's gate restore to settle. */
  awaitStartupRestore(): void {
    const generation = this.#ports.sessionGeneration();
    const waiting = (): boolean => !this.#disposed && this.#startupStatusPending
      && this.#ports.isActive() && !this.#ports.isShutdownRequested()
      && generation === this.#ports.sessionGeneration();
    const state = restoreCoordinationState(false);
    if (state?.phase === "in-progress" && this.#restoreMatchesStartup()) {
      if (this.#startupDeadline === undefined) {
        this.#startupDeadline = setTimeout(() => {
          this.#startupDeadline = undefined;
          if (waiting()) this.#finishStartup();
        }, STARTUP_RESTORE_DEADLINE_MS);
        this.#startupDeadline.unref?.();
      }
      if (this.#unsubscribeRestore === undefined) {
        this.#unsubscribeRestore = subscribeSessionHostRestore(() => {
          const current = restoreCoordinationState(false);
          if (current?.phase === "complete" && this.#restoreMatchesStartup() && waiting()) this.#finishStartup();
        });
      }
      return;
    }
    if (state?.phase === "complete" && this.#restoreMatchesStartup()) {
      this.#finishStartup();
      return;
    }
    setImmediate(() => {
      if (!waiting()) return;
      const current = restoreCoordinationState(false);
      if (current?.phase === "in-progress" && this.#restoreMatchesStartup()) {
        this.awaitStartupRestore();
        return;
      }
      // No gate restore phase is present (for example a standalone reporter
      // harness): the authoritative source refresh was the only boundary.
      this.#finishStartup();
    });
  }

  /** Shared exception-safe readiness probe. */
  #probeReadiness(context: unknown): ReporterActivityReadiness {
    if (!isRecord(context)) return "unknown";
    let isIdle: unknown;
    try {
      isIdle = (context as { isIdle?: unknown }).isIdle;
    } catch {
      return "unknown"; // A stale context getter may throw.
    }
    if (typeof isIdle !== "function") return "unknown";
    try {
      // Only actual boolean probe results are interpreted, and the context
      // receiver is preserved for methods that use `this`.
      const idle = (isIdle as () => unknown).call(context);
      return idle === true ? "idle" : idle === false ? "busy" : "unknown";
    } catch {
      return "unknown"; // A throwing probe must not establish idle.
    }
  }

  #applyReadiness(readiness: ReporterActivityReadiness): void {
    if (readiness === "idle") {
      this.#busy = false;
      this.#activity = ["Ready"];
    } else if (readiness === "busy") {
      this.#busy = true;
      this.#activity = ["Working"];
    } else if (this.#busy !== true) {
      // Unknown may retain an established busy state, but never an idle claim.
      this.#busy = null;
      this.#activity = [];
    }
  }

  #syncOwnedActivity(): void {
    const owned = ownedActivitySnapshot();
    this.#backgroundTasks = owned.backgroundTasks;
    this.#backgroundShells = owned.backgroundShells;
    const active = activeActivitySnapshot();
    this.#activeTasks = active.activeTasks;
    this.#activeShells = active.activeShells;
  }

  /** Build one complete status snapshot with a fresh monotonic sequence. */
  #createSnapshot(): SessionHostStatus {
    // A model getter can re-enter the hooks. Capture activity before that
    // read and native identity afterwards, as on the original reporting path.
    const status = {
      version: 1 as const,
      type: "status" as const,
      instanceId: this.#ports.instanceId,
      generation: this.#ports.generation,
      sequence: this.#ports.nextSequence(),
      busy: this.#busy,
      pendingInput: this.#pendingInput,
      inputSurface: this.#inputSurface,
      backgroundTasks: this.#backgroundTasks,
      backgroundShells: this.#backgroundShells,
      activeTasks: this.#activeTasks,
      activeShells: this.#activeShells,
      activity: [...this.#activity],
    };
    const model = this.#ports.messagingEnabled ? readPiModelId(this.#ports.context()) : null;
    const native = this.#ports.nativeStatus();
    return {
      ...status,
      // Model display metadata is published only under the messaging opt-in.
      ...(this.#ports.messagingEnabled ? { model } : {}),
      ...(this.#ports.messagingEnabled && native.session && native.explicitName
        ? { explicitSessionName: true as const }
        : {}),
      nativeSession: native.session ? { ...native.session } : null,
    };
  }
}
