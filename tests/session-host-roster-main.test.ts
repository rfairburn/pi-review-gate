import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { PassThrough, Readable, type Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";

import { normalizeConfig } from "../src/config";
import type { ComposedHostFrame } from "../src/session-host/compositor";
import {
  InstanceManager,
  type InstanceManagerOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type NativeCodexNameEdit,
  type NativeCodexNameEditResult,
  type NativeInstanceView,
  type SessionGeometry,
  type SessionViewerState,
  type SessionViewerUpdate,
  type SessionViewerUpdateResult,
  type ShutdownResult,
  type StopInstanceResult,
} from "../src/session-host/instances";
import { createNativeCliLauncher } from "../src/session-host/native-cli-launch";
import { NATIVE_HOOK_BOOTSTRAP_ENV, nativeHookMonotonicMs, parseNativeHookBootstrapEnv } from "../src/session-host/native-hook-protocol";
import { runNativeHookRelay } from "../src/session-host/native-hook-relay";
import { FakeViewerSeam } from "./session-host-viewer-fakes";
import type { SessionHostFrameWriterOptions } from "../src/session-host/frame-writer";
import { createStatusBroker, type StatusBroker } from "../src/session-host/broker";
import type { ProfilePreparer } from "../src/session-host/profiles";
import { CREATE_MISSING_WORKSPACE_NOTICE, SidebarController } from "../src/session-host/sidebar";
import { TerminalDiagnosticsLog } from "../src/session-host/terminal-diagnostics-log";
import { listSavedSessions, type SavedSessionCatalog } from "../src/session-host/saved-sessions";
import { MAX_NATIVE_DISPLAY_NAME_CHARS, sessionBackendDisplayLabel } from "../src/session-host/session-backend";
import { isNativeDisplayName } from "../src/session-host/session-backend";
import type { SessionHostNativeSession } from "../src/session-host/protocol";
import type { TerminalFrame, TerminalInputModes } from "../src/session-host/terminal-surface";
import {
  MAX_ROSTER_ENTRIES,
  ROSTER_STORE_VERSION,
  fitRosterToLimits,
  hostOwnershipPath,
  isLocalRosterEntry,
  openHostState as openProductionHostState,
  readRosterStore,
  rosterStorePath,
  sessionHostStateDir,
  writeRosterStore as writeProductionRosterStore,
  type RosterEntry,
  type StoredRoster,
} from "../src/session-host/roster-store";
import { nativeManagedAssociationPath, writeNativeManagedAssociations } from "../src/session-host/native-managed-association-store";
import { routedPeerHostId } from "../src/session-host/peer-destination-id";
import { __test, type SessionHostOptions } from "../src/session-host/main";
import {
  createLocalOwningHostService,
  type OwningHostInventorySnapshot,
  type OwningHostService,
} from "../src/session-host/owning-host-service";
import { parseRemoteSessionMetadata, toRemoteSessionMetadata, type RemoteSessionMetadata } from "../src/session-host/network/roster-metadata";
import type { PeerCoordinator, PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import { createPeerCoordinator as createProductionPeerCoordinator, type PeerCoordinatorOptions } from "../src/session-host/network/peer-coordinator";
import { createPeerCoordinatorTestPolicy, useNativePeerProtection } from "./session-host-network-peer-state-fixtures";

/**
 * Focused hermetic Main-level tests for the global sidebar roster (#331 and the
 * mixed local/remote order of #477).
 *
 * Main is driven through the internal `__test.runWithDependencies` seam (usually
 * with a fake manager), but the roster store, exclusive ownership record, and saved
 * conversation catalog are the REAL implementations against a fresh temporary
 * Pi agent directory under an owned temporary root outside the checkout. No real
 * user agent data, lock, or saved conversation is ever read, written, or removed.
 *
 * On Windows only the first restart case uses the genuine Windows protection, with
 * production's one PowerShell process per check. The other cases use the light
 * policy, which checks object types; the roster and peer store suites prove the
 * protection itself.
 */

const ESC = "\x1b";
const ALT_LEFT = `${ESC}[1;3D`;
const ALT_RIGHT = `${ESC}[1;3C`;
const ENTER = "\r";
const DELETE = `${ESC}[3~`;
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const SHIFT_TAB = `${ESC}[Z`;
const TAB = "\t";
const SCRATCH_ROOT = join(realpathSync(tmpdir()), "prg-session-host-roster-main-tests");
const SESSION_TIMESTAMP = "2025-01-01T00:00:00.000Z";

/** Wait for work Main does not await, such as a frame or a file removal, up to a generous limit. */
async function eventually(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!condition() && performance.now() < deadline) await delay(10);
}

function makeRoot(prefix: string): string {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  return realpathSync(mkdtempSync(join(SCRATCH_ROOT, `${prefix}-`)));
}

/**
 * The remembered LOCAL slots of one persisted roster, in the document's one
 * ordered sequence (#477). Remote placement entries carry presentation identity
 * only and are deliberately excluded here.
 */
function rememberedSlots(roster: StoredRoster | undefined): RosterEntry[] {
  return roster === undefined ? [] : roster.entries.filter(isLocalRosterEntry);
}

function nextTurn(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

class FakeInput extends EventEmitter {
  readonly isTTY = true;
  readableEnded = false;
}

class FakeOutput extends EventEmitter {
  readonly isTTY = true;
  columns = 80;
  rows = 24;
  write(): boolean { return true; }
}

class FakeTerminal {
  kittyProtocolActive = false;
  modifyOtherKeysActive = false;
  columns = 100;
  rows = 40;
  started = false;
  inputHandler?: (data: string) => void;
  resizeHandler?: () => void;

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.inputHandler = onInput;
    this.resizeHandler = onResize;
    this.started = true;
  }

  emitInput(data: string): void { this.inputHandler?.(data); }
  write(): void {}
  async drainInput(): Promise<void> {}
  stop(): void { this.started = false; }
}

class FakeObserver {
  flags = 0;
  disposed = false;
  waitCalls = 0;
  onChange?: (flags: number) => void;
  private resolveWait?: (flags: number) => void;

  constructor(options: { onChange?: (flags: number) => void } = {}) { this.onChange = options.onChange; }
  feed(): void {}
  wait(): Promise<number> {
    this.waitCalls += 1;
    return new Promise((resolve) => { this.resolveWait = resolve; });
  }
  settle(flags = this.flags): void {
    this.flags = flags;
    this.resolveWait?.(flags);
  }
  dispose(): void {
    this.disposed = true;
    this.resolveWait?.(this.flags);
  }
}

class FakeWriter {
  started = false;
  closed = false;
  readonly frames: { frame: ComposedHostFrame; cols: number; rows: number }[] = [];
  start(): void { this.started = true; }
  submit(frame: ComposedHostFrame, cols: number, rows: number): void { this.frames.push({ frame, cols, rows }); }
  async close(): Promise<boolean> { this.closed = true; return true; }
}

interface FakeCreateOptions {
  workspace: string;
  savedSession?: { sessionId: string };
  /** The explicit native provider selection a New submission carried (#277). */
  backend?: "pi" | "claude" | "codex";
  nativeCliTarget?: string;
  /** The owner-private native restoration intent a restart carried (#277). */
  nativeResumeConversationId?: string;
  /**
   * #953: the owner-private one-shot waiting notice an AUTOMATIC restoration of
   * one exact remembered Claude conversation carries. Captured so a test can
   * prove which creates opted in (and that no other create ever does).
   */
  claudeRestoreWait?: { readonly onWaiting: () => void; readonly onConfigBackoff?: () => void };
  /** Captures a supplied label so tests can detect an unexpected legacy caption. */
  label?: string;
}

/** The fake manager's owner-private record of one native row's restart identity (#277). */
interface FakeNativeIdentity {
  readonly targetId: string;
  conversationId?: string;
  caption?: string;
  proved: boolean;
  /** The verified current Claude title the real manager holds for `conversationId`. */
  title?: string;
}

/** Minimal frame/input-mode surface so live rows can genuinely receive routed input. */
class FakeSurface {
  frame(): TerminalFrame {
    return { cols: 80, rows: 24, lines: Array.from({ length: 24 }, () => ""), cursor: { column: 0, row: 0, visible: false } };
  }

  inputModes(): TerminalInputModes {
    return {
      kittyFlags: 0,
      modifyOtherKeys: 0,
      applicationCursorKeys: false,
      applicationKeypad: false,
      bracketedPaste: false,
      mouseTracking: "none",
      mouseEncoding: "default",
    };
  }
}

class FakeManager {
  readonly options: InstanceManagerOptions;
  readonly views: NativeInstanceView[] = [];
  readonly createOptions: FakeCreateOptions[] = [];
  readonly writes: { id: string; data: string | Buffer }[] = [];
  readonly surfaces = new Map<string, FakeSurface>();
  onChange?: (id: string) => void;
  nextId = 1;
  shutdownCalls = 0;
  disposeCalls = 0;
  stopping = false;
  persistence: "saved" | "unsaved" | "unknown" = "saved";
  holdLiveOnShutdown = false;
  neverReportsIdentity = false;
  nextCreateError = false;
  /** Every owned-child state query fails while stopping (unconfirmable shutdown). */
  brokenStateQueries = false;
  createCallCount = 0;
  gateCreateCall?: number;
  /** #953: hold several restores at once, as two waiting Claude rows do. */
  gateCreateCalls?: Set<number>;
  /**
   * #953: which create calls answer that the exact remembered conversation is
   * still open as an interactive Claude session. Only those creates deliver the
   * row's one-shot waiting notice, so a test that does not script an interactive
   * answer also sees no notice.
   */
  interactiveRestoreCalls?: Set<number>;
  configBackoffCalls?: Set<number>;
  /** #953: how many waiting notices this fake actually delivered. */
  restoreWaitNotices = 0;
  /** The next Claude create settles as the launcher's typed expired-wait refusal. */
  nextRestoreWaitExpired = false;
  createGate?: Promise<void>;
  createGateEntered?: () => void;
  readonly pendingCreates = new Set<Promise<string>>();
  /** Owner-private native identity per row, mirroring the real manager's record (#277). */
  readonly nativeIdentity = new Map<string, FakeNativeIdentity>();
  /** The next native create settles as a launch refusal before any spawn. */
  nextNativeLaunchRefused = false;
  /** Every closeExited request, so a test can prove nothing was auto-closed. */
  closeExitedCalls = 0;
  /** Every native launch request the injected launcher received. */
  readonly nativeLaunchRequests: { backend: string; targetId?: string; resumeConversationId?: string; workspace: string }[] = [];
  openOwnedCodexNameEdit?: (id: string) => NativeCodexNameEdit | undefined;
  submitOwnedCodexNameEdit?: (admission: NativeCodexNameEdit, name: string) => Promise<NativeCodexNameEditResult>;

  constructor(options: InstanceManagerOptions) {
    this.options = options;
    this.onChange = options.onChange;
  }

  list(): NativeInstanceView[] {
    if (this.brokenStateQueries && this.stopping) throw new Error("synthetic list failure");
    return this.views.map((view) => ({ ...view, activity: [...view.activity] }));
  }

  surface(id: string): FakeSurface | undefined {
    if (this.brokenStateQueries && this.stopping) throw new Error("synthetic surface failure");
    return this.surfaces.get(id);
  }

  write(id: string, data: string | Buffer): void {
    this.writes.push({ id, data });
  }

  create(options: FakeCreateOptions): Promise<string> {
    this.createOptions.push({ ...options });
    const id = `row-${this.nextId++}`;
    const workspace = realpathSync(options.workspace);
    const sessionId = options.savedSession?.sessionId ?? `conv-${basename(workspace)}`;
    // A native CLI row is an ordinary provider child: it has a provider label
    // and NO Pi conversation identity to report (issue #277).
    const nativeBackend = options.backend === "claude" || options.backend === "codex"
      ? options.backend
      : undefined;
    if (nativeBackend !== undefined) {
      // The real manager always records the exact target (the explicit one, or the
      // backend default) and keeps an admitted restore id until its run proves it.
      this.nativeIdentity.set(id, {
        targetId: options.nativeCliTarget ?? nativeBackend,
        ...(options.nativeResumeConversationId === undefined ? {} : { conversationId: options.nativeResumeConversationId }),
        proved: false,
      });
    }
    this.views.push({
      id,
      label: options.label ?? (nativeBackend === undefined ? "(session starting)" : sessionBackendDisplayLabel(nativeBackend)),
      ...(nativeBackend === undefined ? {} : { backend: nativeBackend }),
      workspace,
      agentDir: "/synthetic-agent",
      lifecycle: "starting",
      hasLiveProcess: false,
      busy: null,
      pendingInput: null,
      inputSurface: false,
      activity: [],
      nativeSession: null,
    });
    if (nativeBackend !== undefined && this.options.nativeCliLaunch !== undefined) {
      // The real manager asks the host's injected launcher for the exact
      // interactive descriptor before it spawns; this fake records that request
      // so a wiring test can see the backend, target, and workspace that arrive.
      this.nativeLaunchRequests.push({
        backend: nativeBackend,
        workspace,
        ...(options.nativeCliTarget === undefined ? {} : { targetId: options.nativeCliTarget }),
        ...(options.nativeResumeConversationId === undefined ? {} : { resumeConversationId: options.nativeResumeConversationId }),
      });
      void Promise.resolve(this.options.nativeCliLaunch(nativeBackend, {
        workspace,
        env: { ...(this.options.env ?? {}) },
        ...(options.nativeCliTarget === undefined ? {} : { targetId: options.nativeCliTarget }),
        ...(options.nativeResumeConversationId === undefined ? {} : { resumeConversationId: options.nativeResumeConversationId }),
      })).catch(() => undefined);
    }
    this.onChange?.(id);
    const call = ++this.createCallCount;
    // #953: the real provider notices only after its fresh inventory read, well
    // after the row exists, and only when that read really found the exact
    // conversation still open — which a test scripts per create call.
    if (nativeBackend === "claude" && options.claudeRestoreWait !== undefined
      && this.interactiveRestoreCalls?.has(call) === true) {
      const notice = options.claudeRestoreWait.onWaiting;
      queueMicrotask(() => {
        this.restoreWaitNotices += 1;
        try {
          notice();
        } catch {
          // A throwing presentation hook never breaks the launch.
        }
      });
    }
    if (this.configBackoffCalls?.has(call)) queueMicrotask(() => options.claudeRestoreWait?.onConfigBackoff?.());
    const pending = this.finishCreate(id, sessionId, call);
    this.pendingCreates.add(pending);
    void pending.then(() => this.pendingCreates.delete(pending), () => this.pendingCreates.delete(pending));
    return pending;
  }

  private async finishCreate(id: string, sessionId: string, call: number): Promise<string> {
    if (this.createGate && (this.gateCreateCall === call || this.gateCreateCalls?.has(call) === true)) {
      this.createGateEntered?.();
      await this.createGate;
    }
    const index = this.views.findIndex((view) => view.id === id);
    const view = this.views[index];
    if (!view) throw new Error("missing synthetic row");
    if (this.nextCreateError) {
      this.nextCreateError = false;
      this.views[index] = { ...view, lifecycle: "error", hasLiveProcess: false, error: "synthetic-launch-error" };
      this.onChange?.(id);
      return id;
    }
    if (this.nextRestoreWaitExpired && view.backend === "claude") {
      // The shared wait reached its bound with Claude still reporting the exact
      // conversation open: the launcher's typed refusal, settled on this row and
      // carrying its typed reason to the roster.
      this.nextRestoreWaitExpired = false;
      this.views[index] = {
        ...view,
        lifecycle: "error",
        hasLiveProcess: false,
        error: "native launch refused (raw provider detail)",
        claudeRestoreProblem: "interactive-session-open",
      };
      this.onChange?.(id);
      return id;
    }
    if (this.nextNativeLaunchRefused && view.backend !== undefined && view.backend !== "pi") {
      // A closed launcher refusal before any spawn: the manager's own settled
      // error row, still owning its record until a deliberate removal.
      this.nextNativeLaunchRefused = false;
      this.views[index] = { ...view, lifecycle: "error", hasLiveProcess: false, error: "native launch refused (raw provider detail)" };
      this.onChange?.(id);
      return id;
    }
    if (this.neverReportsIdentity) {
      this.views[index] = { ...view, label: "(session name unavailable)", lifecycle: "alive", hasLiveProcess: true, nativeSession: null };
    } else if (view.backend !== undefined && view.backend !== "pi") {
      // A native row stays honestly nameless: it never receives a Pi session id.
      // Its label is the provider label or the caption it was created with; its
      // status stays unknown, as a run still waiting on provider authentication.
      this.views[index] = {
        ...view,
        lifecycle: "alive",
        hasLiveProcess: true,
        nativeSession: null,
      };
    } else {
      const nativeSession: SessionHostNativeSession = {
        sessionId,
        epoch: 1,
        name: `Name ${sessionId}`,
        persistence: this.persistence,
      };
      this.views[index] = {
        ...view,
        label: nativeSession.name,
        lifecycle: "alive",
        hasLiveProcess: true,
        nativeSession,
        lastNativeSession: nativeSession,
      };
    }
    this.surfaces.set(id, new FakeSurface());
    this.onChange?.(id);
    return id;
  }

  /**
   * The host-side caption seam for one native row (issue #277), mirroring the
   * real manager's outcomes exactly: a non-native row, an unusable value, or a
   * missing row changes nothing at all.
   */
  setNativeDisplayName(
    id: string,
    name: string,
  ): "set" | "unchanged" | "no-row" | "not-native" | "invalid-name" {
    const index = this.views.findIndex((view) => view.id === id);
    if (index < 0) return "no-row";
    const view = this.views[index]!;
    if (view.backend !== "claude" && view.backend !== "codex") return "not-native";
    if (!isNativeDisplayName(name)) return "invalid-name";
    if (view.label === name) return "unchanged";
    this.views[index] = { ...view, label: name };
    this.onChange?.(id);
    return "set";
  }

  closeExited(id: string): boolean {
    this.closeExitedCalls += 1;
    const index = this.views.findIndex((view) => view.id === id);
    const view = this.views[index];
    if (!view || view.hasLiveProcess === true || view.lifecycle === "starting") return false;
    this.views.splice(index, 1);
    this.surfaces.delete(id);
    this.onChange?.(id);
    return true;
  }

  ownedLiveSessions(): { id?: string; file?: string }[] {
    return this.views
      .filter((view) => view.hasLiveProcess)
      .map((view) => (view.nativeSession ? { id: view.nativeSession.sessionId } : {}));
  }

  async stop(id: string, _options: { confirmed: boolean }): Promise<StopInstanceResult> {
    const index = this.views.findIndex((view) => view.id === id);
    if (index < 0) return { status: "unavailable", forced: false };
    const view = this.views[index]!;
    this.views[index] = {
      ...view,
      lifecycle: "exited",
      hasLiveProcess: false,
      ...(view.nativeSession ? { lastNativeSession: view.nativeSession } : {}),
    };
    this.onChange?.(id);
    return { status: "exited", forced: false };
  }

  // --- #474 per-session viewer seam: viewer facts and per-row geometry only. ---
  // This fixture's frames are size-independent, so the geometry it reports is its
  // own record of what the host asked each row to be, never a second process store.
  readonly geometry = new Map<string, { cols: number; rows: number }>();
  readonly viewers = new FakeViewerSeam({
    isViewable: (id) => {
      const view = this.views.find((candidate) => candidate.id === id);
      return view !== undefined && view.hasLiveProcess && (view.lifecycle === "alive" || view.lifecycle === "starting");
    },
    read: (id) => this.geometry.get(id) ?? { cols: this.options.cols ?? 80, rows: this.options.rows ?? 24 },
    apply: (id, cols, rows) => { this.geometry.set(id, { cols, rows }); },
  });

  resize(): void {}

  openViewer(): SessionViewerState { return this.viewers.openViewer(); }

  viewerState(viewerId: string): SessionViewerState | undefined { return this.viewers.viewerState(viewerId); }

  sessionViewers(sessionId: string): SessionViewerState[] { return this.viewers.sessionViewers(sessionId); }

  updateViewer(viewerId: string, update: SessionViewerUpdate): SessionViewerUpdateResult {
    return this.viewers.updateViewer(viewerId, update);
  }

  closeViewer(viewerId: string): boolean { return this.viewers.closeViewer(viewerId); }

  instanceGeometry(id: string): SessionGeometry | undefined { return this.viewers.instanceGeometry(id); }

  setInitialGeometry(cols: number, rows: number): void { this.viewers.setInitialGeometry(cols, rows); }

  hasLiveProcesses(): boolean {
    if (this.brokenStateQueries && this.stopping) throw new Error("synthetic liveness failure");
    return this.views.some((view) => view.hasLiveProcess);
  }

  async shutdown(): Promise<ShutdownResult> {
    this.shutdownCalls += 1;
    this.stopping = true;
    await Promise.allSettled([...this.pendingCreates]);
    if (this.brokenStateQueries) throw new Error("synthetic shutdown failure");
    if (this.holdLiveOnShutdown) {
      return { forcedIds: [], remainingIds: this.views.filter((view) => view.hasLiveProcess).map((view) => view.id) };
    }
    for (let index = 0; index < this.views.length; index += 1) {
      const view = this.views[index]!;
      if (view.hasLiveProcess) this.views[index] = { ...view, lifecycle: "exited", hasLiveProcess: false };
    }
    return { forcedIds: [], remainingIds: [] };
  }

  async dispose(): Promise<void> { this.disposeCalls += 1; }

  /** The owner-private native restart identity accessor, shaped like the real one (#277). */
  readNativeConversationIdentity(id: string): Omit<FakeNativeIdentity, "proved"> | undefined {
    if (!this.views.some((view) => view.id === id)) return undefined;
    const identity = this.nativeIdentity.get(id);
    if (identity === undefined) return undefined;
    return Object.freeze({
      targetId: identity.targetId,
      ...(identity.conversationId === undefined ? {} : { conversationId: identity.conversationId }),
      ...(identity.caption === undefined ? {} : { caption: identity.caption }),
    });
  }

  /** The owner-private proof fact, shaped like the real one (#277). */
  hasProvedNativeConversation(id: string): boolean {
    return this.views.some((view) => view.id === id) && this.nativeIdentity.get(id)?.proved === true;
  }

  /** The owner-private verified Claude title read, shaped like the real one. */
  readVerifiedClaudeTitle(id: string): { readonly conversationId: string; readonly label: string } | undefined {
    const view = this.views.find((candidate) => candidate.id === id);
    const identity = this.nativeIdentity.get(id);
    if (view?.backend !== "claude" || identity?.proved !== true || identity.conversationId === undefined
      || identity.title === undefined) return undefined;
    return Object.freeze({ conversationId: identity.conversationId, label: identity.title });
  }

  /**
   * Test hook: the run's verified current-title path accepts `title` for its proved
   * conversation (a string), or withdraws it (`null`, as a startup or Stop reset or a
   * nameless sample does). The row label follows, exactly like the real manager.
   */
  setVerifiedClaudeTitle(id: string, title: string | null): boolean {
    const index = this.views.findIndex((view) => view.id === id);
    const identity = this.nativeIdentity.get(id);
    if (index < 0 || identity?.proved !== true || identity.conversationId === undefined) return false;
    if (title === null) delete identity.title;
    else identity.title = title;
    this.views[index] = { ...this.views[index]!, label: title ?? sessionBackendDisplayLabel("claude") };
    this.onChange?.(id);
    return true;
  }

  #withdrawTitle(id: string): void {
    const identity = this.nativeIdentity.get(id);
    if (identity?.title === undefined) return;
    delete identity.title;
    const index = this.views.findIndex((view) => view.id === id);
    if (index >= 0) this.views[index] = { ...this.views[index]!, label: sessionBackendDisplayLabel("claude") };
  }

  /**
   * Test hook: the run's own source proves a conversation. A restoring row accepts
   * only its admitted id until that is proved, exactly like the real manager.
   */
  proveNativeConversation(id: string, conversationId: string): boolean {
    const identity = this.nativeIdentity.get(id);
    if (identity === undefined) return false;
    const admitted = this.createOptions[Number(id.slice("row-".length)) - 1]?.nativeResumeConversationId;
    if (admitted !== undefined && !identity.proved && conversationId !== admitted) return false;
    const firstProof = !identity.proved;
    identity.proved = true;
    if (identity.conversationId === conversationId) {
      if (firstProof) this.onChange?.(id);
      return true;
    }
    // A rebind withdraws the previous conversation's title, like the real manager.
    this.#withdrawTitle(id);
    identity.conversationId = conversationId;
    this.onChange?.(id);
    return true;
  }

  /** Test hook: an explicit live loss of a proved identity. */
  loseNativeConversation(id: string): void {
    const identity = this.nativeIdentity.get(id);
    if (identity === undefined || !identity.proved) return;
    this.#withdrawTitle(id);
    delete identity.conversationId;
    this.onChange?.(id);
  }

  /** Test hooks: simulate a real child's confirmed exit and a native /new or /resume. */
  exitRow(id: string): void {
    const index = this.views.findIndex((view) => view.id === id);
    const view = this.views[index];
    if (!view) return;
    this.views[index] = {
      ...view,
      lifecycle: "exited",
      hasLiveProcess: false,
      ...(view.nativeSession ? { lastNativeSession: view.nativeSession } : {}),
    };
    this.onChange?.(id);
  }

  newConversation(id: string, sessionId: string): void {
    const index = this.views.findIndex((view) => view.id === id);
    const view = this.views[index];
    if (!view || !view.nativeSession) return;
    const nativeSession = {
      sessionId,
      epoch: view.nativeSession.epoch + 1,
      name: `Name ${sessionId}`,
      persistence: "saved" as const,
    };
    this.views[index] = { ...view, label: nativeSession.name, nativeSession, lastNativeSession: nativeSession };
    this.onChange?.(id);
  }
}

type MainTestDependencies = NonNullable<Parameters<typeof __test.runWithDependencies>[1]>;

let nativeRosterProtection = false;

/** Opt one case into the genuine Windows policy for every protected store. */
function useNativeRosterProtection(t: TestContext): void {
  nativeRosterProtection = true;
  t.after(() => { nativeRosterProtection = false; });
  useNativePeerProtection(t);
}

/**
 * On Windows, light Main-level fixtures use the real roster and coordinator
 * stores, but not a fresh trusted DACL helper for every object. The shared
 * policy checks the real object kind, while native cases opt out of this fixture
 * preparation and let production create and protect the directory.
 */
function prepareRosterStateForTest(agentDir: string): void {
  if (process.platform !== "win32" || nativeRosterProtection || !isAbsolute(agentDir)) return;
  let stats;
  try { stats = lstatSync(agentDir); } catch { return; }
  if (stats.isSymbolicLink() || !stats.isDirectory()) return;
  const stateDir = join(realpathSync(agentDir), "session-host");
  let created = false;
  try {
    mkdirSync(stateDir, { mode: 0o700 });
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  if (created) createPeerCoordinatorTestPolicy().protectCreatedDirectory(stateDir);
}

function writeRosterStore(agentDir: string, roster: StoredRoster): void {
  prepareRosterStateForTest(agentDir);
  writeProductionRosterStore(agentDir, roster);
}

function openHostState(
  options: Parameters<typeof openProductionHostState>[0],
): ReturnType<typeof openProductionHostState> {
  prepareRosterStateForTest(options.agentDir);
  return openProductionHostState(options);
}

/** On Windows, keep the real coordinator with light protection policies. */
function createPeerCoordinatorForTest(coordinatorOptions: PeerCoordinatorOptions) {
  if (process.platform !== "win32") return createProductionPeerCoordinator(coordinatorOptions);
  return createProductionPeerCoordinator({
    ...coordinatorOptions,
    testHooks: {
      ...coordinatorOptions.testHooks,
      preferencesPermissions: createPeerCoordinatorTestPolicy(),
      peerStatePermissions: createPeerCoordinatorTestPolicy(),
    },
  });
}

interface Harness {
  options: SessionHostOptions;
  terminal: FakeTerminal;
  observer: FakeObserver;
  reports: string[];
  events: string[];
  manager?: FakeManager;
  sidebar?: SidebarController;
  result: Promise<number>;
}

function options(overrides: Partial<SessionHostOptions> = {}): SessionHostOptions {
  return {
    packageRoot: process.cwd(),
    stateRoot: "/synthetic/host-state",
    args: [],
    env: { PATH: process.env.PATH, HOME: "/synthetic-home" },
    ...overrides,
  };
}

/** One already-live owned row with an observed current conversation. */
function aliveView(id: string, workspace: string, sessionId: string): NativeInstanceView {
  const session: SessionHostNativeSession = { sessionId, epoch: 1, name: `Name ${sessionId}`, persistence: "saved" };
  return {
    id,
    label: session.name,
    workspace,
    agentDir: "/synthetic-agent",
    lifecycle: "alive",
    hasLiveProcess: true,
    busy: false,
    pendingInput: false,
    inputSurface: false,
    activity: [],
    nativeSession: session,
    lastNativeSession: session,
  };
}

/** One already-exited placeholder row with a retained current binding. */
function exitedView(
  id: string,
  workspace: string,
  sessionId: string,
  persistence: "saved" | "unsaved" | "unknown",
): NativeInstanceView {
  const session: SessionHostNativeSession = { sessionId, epoch: 1, name: `Name ${sessionId}`, persistence };
  return {
    id,
    label: session.name,
    workspace,
    agentDir: "/synthetic-agent",
    lifecycle: "exited",
    hasLiveProcess: false,
    busy: null,
    pendingInput: null,
    inputSurface: false,
    activity: [],
    nativeSession: null,
    lastNativeSession: session,
  };
}

function createHarness(
  agentDir: string,
  listCatalog: () => Promise<SavedSessionCatalog>,
  overrides: Partial<SessionHostOptions> = {},
  dependencyOverrides: MainTestDependencies = {},
  harnessOptions: { readonly seedViews?: readonly NativeInstanceView[] } = {},
): Harness {
  // Main reads host shortcuts before it opens the roster state. Prepare the
  // ordinary fixture directory before that first production reader as well.
  prepareRosterStateForTest(agentDir);
  const stdin = new FakeInput();
  const stdout = new FakeOutput();
  const signals = new EventEmitter();
  const terminal = new FakeTerminal();
  const observer = new FakeObserver();
  const writer = new FakeWriter();
  const reports: string[] = [];
  const events: string[] = [];
  const broker = {
    register() { throw new Error("the fake manager never registers children"); },
    async dispose() {},
  } as unknown as StatusBroker;
  let manager: FakeManager | undefined;
  let sidebar: SidebarController | undefined;
  let harness!: Harness;
  const result = __test.runWithDependencies(options(overrides), {
    platform: "linux",
    nodeVersion: "22.23.5",
    stdin,
    stdout: stdout as unknown as Writable & EventEmitter & { isTTY?: boolean; columns?: number; rows?: number },
    signals,
    resolvePi: () => ({ file: "/synthetic/pi", version: "1.0.4" }),
    createBroker: async () => { events.push("broker.create"); return broker; },
    createManager: (managerOptions) => {
      events.push("manager.create");
      manager = new FakeManager(managerOptions);
      for (const view of harnessOptions.seedViews ?? []) {
        manager.views.push(view);
        if (view.hasLiveProcess) manager.surfaces.set(view.id, new FakeSurface());
      }
      if (harness) harness.manager = manager;
      return manager as never;
    },
    createSidebar: (sidebarOptions) => {
      sidebar = new SidebarController(sidebarOptions);
      if (harness) harness.sidebar = sidebar;
      return sidebar;
    },
    createTerminal: () => terminal,
    createSessionSetup: () => ({
      nativeSetup: true,
      nativeAgentDir: agentDir,
      profileRegistry: {
        prepare: () => { throw new Error("the fake Main manager must not prepare sessions"); },
      } satisfies ProfilePreparer,
    }),
    createObserver: (observerOptions) => {
      observer.onChange = observerOptions?.onChange;
      return observer;
    },
    createWriter: (_output, _writerOptions?: SessionHostFrameWriterOptions) => writer,
    listSavedCatalog: listCatalog,
    reportError: (message) => reports.push(message),
    openHostState,
    createPeerCoordinator: createPeerCoordinatorForTest,
    ...dependencyOverrides,
  });
  harness = { options: options(overrides), terminal, observer, reports, events, manager, sidebar, result };
  return harness;
}

async function ready(harness: Harness): Promise<FakeManager> {
  await nextTurn();
  assert.ok(harness.manager, "manager constructed after preflight, ownership, and broker setup");
  assert.equal(harness.observer.waitCalls, 1, "Main waits for keyboard negotiation before restoring or spawning");
  harness.observer.settle(0);
  await nextTurn();
  await nextTurn();
  return harness.manager;
}

/** Submit the New form for a first session (the default selection is New). */
function submitFirstNew(harness: Harness, workspace: string): void {
  harness.terminal.emitInput(ENTER);
  harness.terminal.emitInput("\x15");
  harness.terminal.emitInput(workspace);
  harness.terminal.emitInput(ENTER); // move to Create session
  harness.terminal.emitInput(ENTER);
}

/** Return to the sidebar, navigate past the roster rows to New session, and submit. */
function submitAnotherNew(harness: Harness, workspace: string): void {
  harness.terminal.emitInput(ALT_LEFT);
  harness.terminal.emitInput(DOWN);
  harness.terminal.emitInput(DOWN);
  harness.terminal.emitInput(ENTER);
  harness.terminal.emitInput("\x15");
  harness.terminal.emitInput(workspace);
  harness.terminal.emitInput(ENTER); // move to Create session
  harness.terminal.emitInput(ENTER);
}

async function quit(harness: Harness): Promise<number> {
  // From Create session one Escape goes back to Path and the next cancels.
  for (let press = 0; press < 2 && harness.sidebar?.focus === "form"; press += 1) harness.terminal.emitInput(ESC);
  if (harness.sidebar?.focus === "main") harness.terminal.emitInput(ALT_LEFT);
  harness.terminal.emitInput("q");
  harness.terminal.emitInput("y");
  return harness.result;
}

function writeSavedConversation(agentDir: string, sessionId: string, cwd: string, name?: string): void {
  const projectDir = join(agentDir, "sessions", "project-1");
  mkdirSync(projectDir, { recursive: true });
  const header = JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: SESSION_TIMESTAMP, cwd });
  const meta = JSON.stringify({ type: "meta", name: name ?? `Name ${sessionId}` });
  writeFileSync(join(projectDir, `${sessionId}.jsonl`), `${header}\n${meta}\n`, "utf8");
}

async function catalogFor(
  agentDir: string,
  entries: { id: string; cwd: string; name?: string }[],
): Promise<SavedSessionCatalog> {
  return listSavedSessions({
    agentDir,
    listAll: async (sessionDir) => entries.map((entry) => ({
      path: join(sessionDir, `${entry.id}.jsonl`),
      id: entry.id,
      cwd: entry.cwd,
      name: entry.name ?? `Name ${entry.id}`,
    })),
  });
}

async function emptyCatalog(agentDir: string): Promise<SavedSessionCatalog> {
  return listSavedSessions({ agentDir, listAll: async () => [] });
}

/** Create A, B, and C as explicit workspace sessions, then leave the sidebar focused on C. */
async function createThreeSessions(harness: Harness, workspaces: readonly string[]): Promise<FakeManager> {
  const manager = await ready(harness);
  submitFirstNew(harness, workspaces[0]!);
  await nextTurn();
  submitAnotherNew(harness, workspaces[1]!);
  await nextTurn();
  submitAnotherNew(harness, workspaces[2]!);
  await nextTurn();
  assert.deepEqual(manager.views.map((view) => view.workspace), workspaces.map((workspace) => realpathSync(workspace)));
  return manager;
}

test("a restart from a different launch configuration restores the remembered roster in order with the prior active entry", async (t) => {
  // Keep one end-to-end Main restart on the genuine Windows protection policy.
  useNativeRosterProtection(t);
  const root = makeRoot("restore");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  const workspaceC = join(root, "ws-c");
  for (const workspace of [workspaceA, workspaceB, workspaceC]) mkdirSync(workspace);
  try {
    // Host 1: A, B, C in explicit workspaces; remove C; activate B; Quit.
    const first = createHarness(agentDir, () => emptyCatalog(agentDir));
    const firstManager = await createThreeSessions(first, [workspaceA, workspaceB, workspaceC]);
    first.terminal.emitInput(ALT_LEFT);
    first.terminal.emitInput(UP); // row-3 -> row-2
    first.terminal.emitInput(ENTER); // activate B
    first.terminal.emitInput(ALT_LEFT);
    first.terminal.emitInput(DOWN); // row-2 -> row-3
    assert.equal(first.sidebar?.activeMainOwnerID, "row-2");
    firstManager.exitRow("row-3");
    await nextTurn(); // the stopped card, now offering Resume, is drawn before Delete
    first.terminal.emitInput(DELETE); // explicit removal of C
    await nextTurn();
    assert.deepEqual(firstManager.views.map((view) => view.workspace), [realpathSync(workspaceA), realpathSync(workspaceB)]);
    assert.equal(await quit(first), 0);

    // Quit retained the roster: A, B in order with B remembered as active.
    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    const roster = stored.status === "loaded" ? stored.roster : undefined;
    assert.deepEqual(rememberedSlots(roster).map((entry) => entry.sessionId), ["conv-ws-a", "conv-ws-b"]);
    assert.equal(roster?.activeSlotId, "row-2");
    assert.equal(rememberedSlots(roster).some((entry) => entry.sessionId === "conv-ws-c"), false);

    // Host 2 shares the same canonical agent directory but a different transient
    // host state root and cwd-independent options; it restores A and B in order.
    writeSavedConversation(agentDir, "conv-ws-a", realpathSync(workspaceA));
    writeSavedConversation(agentDir, "conv-ws-b", realpathSync(workspaceB));
    const second = createHarness(
      agentDir,
      () => catalogFor(agentDir, [
        { id: "conv-ws-b", cwd: realpathSync(workspaceB) },
        { id: "conv-ws-a", cwd: realpathSync(workspaceA) },
      ]),
      { stateRoot: "/synthetic/other-host-state" },
    );
    const secondManager = await ready(second);
    assert.deepEqual(
      secondManager.views.map((view) => view.nativeSession?.sessionId),
      ["conv-ws-a", "conv-ws-b"],
      "restored rows keep the remembered order, not the catalog's newest-first order",
    );
    assert.deepEqual(
      secondManager.createOptions.map((options) => options.savedSession?.sessionId),
      ["conv-ws-a", "conv-ws-b"],
      "every restored row is a freshly admitted saved conversation",
    );
    assert.equal(secondManager.views[0]?.workspace, realpathSync(workspaceA));
    assert.equal(secondManager.views[1]?.workspace, realpathSync(workspaceB));
    assert.equal(second.sidebar?.activeMainOwnerID, "row-2", "the remembered active entry is restored by row identity");
    assert.equal(secondManager.views.length, 2, "the explicitly removed entry is not restored");
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unsaved or unavailable remembered conversation stays a bounded error row and never starts a fresh session", async () => {
  const root = makeRoot("unavailable");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  for (const workspace of [workspaceA, workspaceB]) mkdirSync(workspace);
  try {
    const first = createHarness(agentDir, () => emptyCatalog(agentDir));
    await ready(first);
    submitFirstNew(first, workspaceA);
    await nextTurn();
    assert.ok(first.manager);
    first.manager.persistence = "unsaved";
    submitAnotherNew(first, workspaceB);
    await nextTurn();
    assert.equal(await quit(first), 0);

    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    assert.equal(
      stored.status === "loaded" ? rememberedSlots(stored.roster)[1]?.persistence : undefined,
      "unsaved",
      "the store records the observed unsaved binding",
    );

    // Host 2: A is now saved; B was never saved. B must remain visible as an
    // error row and must NOT be replaced by a fresh session.
    writeSavedConversation(agentDir, "conv-ws-a", realpathSync(workspaceA));
    const second = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-a", cwd: realpathSync(workspaceA) },
    ]));
    const secondManager = await ready(second);
    assert.equal(secondManager.views.length, 1, "only the freshly admitted conversation is started");
    assert.deepEqual(secondManager.createOptions.map((options) => options.savedSession?.sessionId), ["conv-ws-a"]);
    assert.equal(
      secondManager.createOptions.every((options) => options.savedSession !== undefined),
      true,
      "restoration never launches a session that is not a freshly admitted saved conversation",
    );
    const errorRow = second.sidebar?.items.find((item) => item.id === "roster-error:row-2");
    assert.ok(errorRow, "the unavailable remembered conversation stays visible as an error row");
    assert.equal(errorRow?.lifecycle, "error");
    assert.equal(errorRow?.hasLiveProcess, false);
    assert.match(errorRow?.activity.join(" ") ?? "", /never saved/);

    // Explicit removal of that error entry removes it from the persisted roster.
    second.terminal.emitInput(UP); // New session -> Saved conversations
    second.terminal.emitInput(UP); // -> the remembered error row
    second.terminal.emitInput(DELETE);
    await nextTurn();
    const afterRemoval = readRosterStore(agentDir);
    assert.equal(afterRemoval.status, "loaded");
    assert.deepEqual(
      afterRemoval.status === "loaded" ? rememberedSlots(afterRemoval.roster).map((entry) => entry.sessionId) : undefined,
      ["conv-ws-a"],
    );
    assert.equal(second.sidebar?.items.some((item) => item.id === "roster-error:row-2"), false);
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an in-native /new conversation change updates the remembered identity that is restored later", async () => {
  const root = makeRoot("identity");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws-a");
  mkdirSync(workspace);
  try {
    const first = createHarness(agentDir, () => emptyCatalog(agentDir));
    const firstManager = await ready(first);
    submitFirstNew(first, workspace);
    await nextTurn();
    firstManager.newConversation("row-1", "conv-ws-a-renamed");
    await nextTurn();
    assert.equal(await quit(first), 0);

    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    assert.deepEqual(
      stored.status === "loaded" ? rememberedSlots(stored.roster).map((entry) => entry.sessionId) : undefined,
      ["conv-ws-a-renamed"],
      "the remembered identity follows the CURRENT native conversation, not the original launch binding",
    );

    writeSavedConversation(agentDir, "conv-ws-a-renamed", realpathSync(workspace));
    const second = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-a-renamed", cwd: realpathSync(workspace) },
    ]));
    const secondManager = await ready(second);
    assert.deepEqual(secondManager.createOptions.map((options) => options.savedSession?.sessionId), ["conv-ws-a-renamed"]);
    assert.equal(secondManager.views.length, 1);
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a second host sharing the canonical agent directory is refused before any launch, and ownership is released only after settled shutdown", async () => {
  const root = makeRoot("exclusive");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws-a");
  mkdirSync(workspace);
  try {
    const first = createHarness(agentDir, () => emptyCatalog(agentDir));
    await ready(first);
    assert.equal(existsSync(hostOwnershipPath(agentDir)), true, "exclusive ownership is held before any launch");
    const second = createHarness(agentDir, () => emptyCatalog(agentDir));
    assert.equal(await second.result, 1);
    assert.equal(second.events.includes("manager.create"), false, "ownership refusal precedes any manager or child construction");
    assert.match(second.reports.join("\n"), /another session host already owns/);
    assert.doesNotMatch(second.reports.join("\n"), /roster\.json/);

    assert.equal(await quit(first), 0);
    assert.equal(existsSync(hostOwnershipPath(agentDir)), false, "settled shutdown releases exclusive ownership");
    const third = createHarness(agentDir, () => emptyCatalog(agentDir));
    const thirdManager = await ready(third);
    assert.equal(thirdManager.views.length, 0);

    // An unsettled shutdown (an owned process whose exit was never confirmed)
    // retains ownership fail closed and refuses a later host.
    const manager = thirdManager;
    submitFirstNew(third, workspace);
    await nextTurn();
    manager.holdLiveOnShutdown = true;
    assert.equal(await quit(third), 1);
    assert.equal(existsSync(hostOwnershipPath(agentDir)), true, "unsettled shutdown retains ownership fail closed");
    assert.deepEqual(
      third.reports.some((message) => /ownership is retained/.test(message)),
      true,
      "the retained ownership is reported truthfully",
    );
    const refused = createHarness(agentDir, () => emptyCatalog(agentDir));
    assert.equal(await refused.result, 1);
    assert.match(refused.reports.join("\n"), /another session host already owns/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restoration never launches a conversation in a workspace other than the one remembered", async () => {
  const root = makeRoot("workspace-mismatch");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const remembered = join(root, "ws-remembered");
  const other = join(root, "ws-other");
  for (const workspace of [remembered, other]) mkdirSync(workspace);
  try {
    writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [{
        slotId: "slot-a",
        sessionId: "conv-moved",
        workspace: realpathSync(remembered),
        persistence: "saved",
      }],
    });
    // The saved conversation's own header now records a different workspace.
    writeSavedConversation(agentDir, "conv-moved", realpathSync(other));
    const harness = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-moved", cwd: realpathSync(other) },
    ]));
    const manager = await ready(harness);
    assert.equal(manager.createOptions.length, 0, "a conversation whose recorded workspace changed is never restarted there");
    assert.equal(manager.views.length, 0);
    const errorRow = harness.sidebar?.items.find((item) => item.id === "roster-error:slot-a");
    assert.ok(errorRow);
    assert.equal(errorRow?.lifecycle, "error");
    assert.match(errorRow?.activity.join(" ") ?? "", /recorded workspace changed/);
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unavailable entry keeps its remembered position across two restarts instead of being reordered", async () => {
  const root = makeRoot("order");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaces = [join(root, "ws-a"), join(root, "ws-b"), join(root, "ws-c")];
  for (const workspace of workspaces) mkdirSync(workspace);
  try {
    const first = createHarness(agentDir, () => emptyCatalog(agentDir));
    await createThreeSessions(first, workspaces);
    assert.equal(await quit(first), 0);
    for (const [id, workspace] of [["conv-ws-a", workspaces[0]!], ["conv-ws-b", workspaces[1]!], ["conv-ws-c", workspaces[2]!]] as const) {
      writeSavedConversation(agentDir, id, realpathSync(workspace));
    }

    // Second host: the middle conversation is temporarily missing from the catalog.
    const second = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-a", cwd: realpathSync(workspaces[0]!) },
      { id: "conv-ws-c", cwd: realpathSync(workspaces[2]!) },
    ]));
    const secondManager = await ready(second);
    assert.deepEqual(secondManager.views.map((view) => view.nativeSession?.sessionId), ["conv-ws-a", "conv-ws-c"]);
    const ids = second.sidebar?.items.map((item) => item.id) ?? [];
    assert.equal(ids.length, 3, "the unavailable entry is drawn alongside the two restored rows");
    assert.equal(ids[0], secondManager.views[0]?.id, "A keeps the first remembered position");
    assert.equal(ids[1], "roster-error:row-2", "B keeps its remembered position between A and C");
    assert.equal(ids[2], secondManager.views[1]?.id, "C keeps the last remembered position");
    assert.equal(second.sidebar?.items[1]?.lifecycle, "error");
    const afterSecond = readRosterStore(agentDir);
    assert.equal(afterSecond.status, "loaded");
    assert.deepEqual(
      afterSecond.status === "loaded" ? rememberedSlots(afterSecond.roster).map((entry) => entry.slotId) : undefined,
      ["row-1", "row-2", "row-3"],
      "the persisted order is unchanged by a mid-list unavailable entry",
    );
    assert.deepEqual(
      afterSecond.status === "loaded" ? rememberedSlots(afterSecond.roster).map((entry) => entry.sessionId) : undefined,
      ["conv-ws-a", "conv-ws-b", "conv-ws-c"],
    );
    assert.equal(await quit(second), 0);

    // Third host: every conversation is available again and the order is stable.
    const third = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-a", cwd: realpathSync(workspaces[0]!) },
      { id: "conv-ws-b", cwd: realpathSync(workspaces[1]!) },
      { id: "conv-ws-c", cwd: realpathSync(workspaces[2]!) },
    ]));
    const thirdManager = await ready(third);
    assert.deepEqual(
      thirdManager.createOptions.map((options) => options.savedSession?.sessionId),
      ["conv-ws-a", "conv-ws-b", "conv-ws-c"],
    );
    assert.deepEqual(third.sidebar?.items.map((item) => item.lifecycle), ["alive", "alive", "alive"]);
    assert.equal(await quit(third), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a row that never reports a conversation stays a remembered unavailable entry instead of disappearing", async () => {
  const root = makeRoot("identity-unavailable");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  for (const workspace of [workspaceA, workspaceB]) mkdirSync(workspace);
  try {
    const first = createHarness(agentDir, () => emptyCatalog(agentDir));
    const manager = await ready(first);
    manager.neverReportsIdentity = true;
    submitFirstNew(first, workspaceA);
    await nextTurn();
    manager.neverReportsIdentity = false;
    manager.nextCreateError = true;
    submitAnotherNew(first, workspaceB);
    await nextTurn();
    assert.deepEqual(manager.views.map((view) => view.lifecycle), ["alive", "error"]);
    assert.equal(await quit(first), 0);

    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    const entries = stored.status === "loaded" ? rememberedSlots(stored.roster) : [];
    assert.equal(entries.length, 2, "a live child without metadata and a failed launch are both remembered");
    assert.deepEqual(entries.map((entry) => entry.sessionId), [undefined, undefined]);
    assert.deepEqual(entries.map((entry) => entry.workspace), [realpathSync(workspaceA), realpathSync(workspaceB)]);

    // They restore only as bounded error entries: no session is invented for them.
    const second = createHarness(agentDir, () => emptyCatalog(agentDir));
    const secondManager = await ready(second);
    assert.equal(secondManager.createOptions.length, 0, "an unobserved identity never starts a fresh session");
    assert.deepEqual(second.sidebar?.items.map((item) => item.lifecycle), ["error", "error"]);
    assert.equal(second.sidebar?.items.every((item) => item.unavailable === true), true);
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deliberate activation during a slow restore is never overridden by the late remembered active entry", async () => {
  const root = makeRoot("restore-fence");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  for (const workspace of [workspaceA, workspaceB]) mkdirSync(workspace);
  try {
    writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [
        { slotId: "slot-a", sessionId: "conv-ws-a", workspace: realpathSync(workspaceA), persistence: "saved" },
        { slotId: "slot-b", sessionId: "conv-ws-b", workspace: realpathSync(workspaceB), persistence: "saved" },
      ],
      // The remembered active entry is the SURVIVING sibling, so only the
      // deliberate-action fence can stop it being activated at completion.
      activeSlotId: "slot-b",
    });
    writeSavedConversation(agentDir, "conv-ws-a", realpathSync(workspaceA));
    writeSavedConversation(agentDir, "conv-ws-b", realpathSync(workspaceB));
    const harness = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-a", cwd: realpathSync(workspaceA) },
      { id: "conv-ws-b", cwd: realpathSync(workspaceB) },
    ]));
    await nextTurn();
    const manager = harness.manager;
    assert.ok(manager);
    // Hold the SECOND restored child so the restore is still in flight while the
    // user acts on the first one.
    let releaseCreate!: () => void;
    let enterCreate!: () => void;
    const entered = new Promise<void>((resolve) => { enterCreate = resolve; });
    manager.gateCreateCall = 2;
    manager.createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    manager.createGateEntered = enterCreate;
    harness.observer.settle(0);
    await entered;

    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the still-starting B row
    harness.terminal.emitInput(UP); // -> the restored A row
    assert.equal(harness.sidebar?.items.length, 2);
    harness.terminal.emitInput(ENTER); // deliberate activation of A
    assert.equal(harness.sidebar?.focus, "main");
    assert.equal(harness.sidebar?.activeMainOwnerID, "row-1");
    harness.terminal.emitInput(ALT_LEFT);
    manager.exitRow("row-1");
    await nextTurn(); // the stopped card, now offering Resume, is drawn before Delete
    harness.terminal.emitInput(DELETE); // explicit removal of the activated row
    await nextTurn();
    assert.equal(harness.sidebar?.activeMainOwnerID, undefined);

    releaseCreate();
    await nextTurn();
    await nextTurn();
    assert.deepEqual(manager.views.map((view) => view.id), ["row-2"]);
    assert.equal(
      harness.sidebar?.activeMainOwnerID,
      undefined,
      "the late remembered active entry never re-establishes an input owner after a later user action",
    );
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("activating a remembered-but-unavailable row never hands input to a sibling child", async () => {
  const root = makeRoot("unavailable-activation");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  for (const workspace of [workspaceA, workspaceB]) mkdirSync(workspace);
  try {
    writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [
        { slotId: "slot-a", sessionId: "conv-ws-a", workspace: realpathSync(workspaceA), persistence: "unsaved" },
        { slotId: "slot-b", sessionId: "conv-ws-b", workspace: realpathSync(workspaceB), persistence: "saved" },
      ],
      activeSlotId: "slot-b",
    });
    writeSavedConversation(agentDir, "conv-ws-b", realpathSync(workspaceB));
    const harness = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-b", cwd: realpathSync(workspaceB) },
    ]));
    const manager = await ready(harness);
    assert.deepEqual(harness.sidebar?.items.map((item) => item.lifecycle), ["error", "alive"]);
    const activeRow = manager.views[0]!.id;
    assert.equal(harness.sidebar?.activeMainOwnerID, activeRow);

    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the live restored row
    harness.terminal.emitInput(UP); // -> the remembered unavailable row
    harness.terminal.emitInput(ENTER);
    assert.equal(harness.sidebar?.focus, "sidebar", "an unavailable row never moves input focus to Main");
    assert.equal(harness.sidebar?.activeMainOwnerID, activeRow, "the current owner is unchanged");
    harness.terminal.emitInput("z");
    assert.deepEqual(manager.writes, [], "no child receives input meant for an unavailable conversation");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ownership is retained fail closed when no owned-child state can be confirmed", async () => {
  const root = makeRoot("unconfirmable");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws-a");
  mkdirSync(workspace);
  try {
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir));
    const manager = await ready(harness);
    submitFirstNew(harness, workspace);
    await nextTurn();
    manager.brokenStateQueries = true;
    assert.equal(await quit(harness), 1);
    assert.equal(existsSync(hostOwnershipPath(agentDir)), true, "unconfirmed child state never authorizes releasing ownership");
    assert.equal(
      harness.reports.some((message) => /ownership is retained/.test(message)),
      true,
      "the retained ownership is reported truthfully",
    );
    const refused = createHarness(agentDir, () => emptyCatalog(agentDir));
    assert.equal(await refused.result, 1);
    assert.match(refused.reports.join("\n"), /another session host already owns/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed exited-row restart keeps both the placeholder and the replacement remembered", async () => {
  const root = makeRoot("failed-restart-retention");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws-a");
  mkdirSync(workspace);
  try {
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {}, {
      seedViews: [exitedView("old", realpathSync(workspace), "conv-old", "unsaved")],
    });
    const manager = await ready(harness);
    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the exited placeholder
    assert.equal(harness.sidebar?.selectedId, "old");
    manager.nextCreateError = true;
    harness.terminal.emitInput(ENTER); // deliberate restart that fails readiness
    await nextTurn();
    await nextTurn();
    assert.equal(manager.createOptions.length, 1);
    assert.deepEqual(manager.views.map((view) => view.id), ["old", "row-1"], "the failed restart retains both rows");
    assert.equal(await quit(harness), 0);

    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    const entries = stored.status === "loaded" ? rememberedSlots(stored.roster) : [];
    assert.equal(entries.length, 2, "neither retained row is silently lost when the host quits");
    assert.equal(entries[0]?.sessionId, "conv-old");

    // Both remembered rows come back as bounded error entries, never as fresh sessions.
    const second = createHarness(agentDir, () => emptyCatalog(agentDir));
    const secondManager = await ready(second);
    assert.equal(secondManager.createOptions.length, 0, "the never-saved placeholder is not restarted as a fresh session");
    assert.deepEqual(second.sidebar?.items.map((item) => item.lifecycle), ["error", "error"]);
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1292 a replacement whose old row refuses to close leaves both saved entries as they were", async () => {
  const root = makeRoot("restart-refused-close");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws-a");
  mkdirSync(workspace);
  let service: OwningHostService | undefined;
  try {
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createOwningHostService: (dependencies) => {
        service = createLocalOwningHostService(dependencies);
        return service;
      },
    }, { seedViews: [exitedView("old", realpathSync(workspace), "conv-old", "unsaved")] });
    const manager = await ready(harness);
    manager.closeExited = () => false;
    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the exited placeholder
    assert.equal(harness.sidebar?.selectedId, "old");
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    await nextTurn();
    manager.onChange?.("row-1");
    await nextTurn();
    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    assert.deepEqual(stored.status === "loaded" ? rememberedSlots(stored.roster).map((entry) => [entry.slotId, entry.sessionId]) : undefined,
      [["old", "conv-old"], ["row-1", "conv-ws-a"]]);
    assert.deepEqual(service?.readInventorySnapshot()?.rows.map((row) => [row.id, row.rosterSlotId]), [["old", "old"], ["row-1", "row-1"]]);
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a successful exited-row restart keeps the replaced row's roster slot and order", async () => {
  const root = makeRoot("restart-order");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  for (const workspace of [workspaceA, workspaceB]) mkdirSync(workspace);
  try {
    const peer = new FakePeerCoordinator();
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    }, {
      seedViews: [
        exitedView("old", realpathSync(workspaceA), "conv-old", "unsaved"),
        aliveView("other", realpathSync(workspaceB), "conv-ws-other"),
      ],
    });
    const manager = await ready(harness);
    const publishedSlots: (string | undefined)[][] = [];
    const watch = peer.options?.inventory.watchInventory((inventory) => {
      if (inventory !== undefined) publishedSlots.push(inventory.rows.map((row) => row.rosterSlotId));
    });
    assert.ok(watch);
    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the live sibling
    harness.terminal.emitInput(UP); // -> the exited placeholder
    assert.equal(harness.sidebar?.selectedId, "old");
    harness.terminal.emitInput(ENTER); // a successful restart of the first row
    await nextTurn();
    await nextTurn();
    watch.unsubscribe();
    assert.deepEqual(publishedSlots.at(-1), ["other", "old"]);
    assert.deepEqual(publishedSlots.filter((slots) => !slots.includes("old")), [],
      "a paired viewer never sees the session disappear, which would drop its place (#1292)");
    assert.deepEqual(manager.views.map((view) => view.id), ["other", "row-1"], "the manager appends the replacement");
    assert.deepEqual(
      harness.sidebar?.items.map((item) => item.id),
      ["row-1", "other"],
      "the roster keeps the replaced row's position instead of reordering to B,A",
    );
    assert.equal(harness.sidebar?.activeMainOwnerID, "row-1");
    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    assert.deepEqual(
      stored.status === "loaded" ? rememberedSlots(stored.roster).map((entry) => entry.slotId) : undefined,
      ["old", "other"],
      "the stable slot id is transferred into the old position",
    );
    assert.deepEqual(
      stored.status === "loaded" ? rememberedSlots(stored.roster).map((entry) => entry.sessionId) : undefined,
      ["conv-ws-a", "conv-ws-other"],
    );
    assert.equal(
      stored.status === "loaded" ? stored.roster.activeSlotId : undefined,
      "old",
      "the remembered active slot follows the transferred slot",
    );
    assert.equal(await quit(harness), 0);

    // The next start restores the same order from the same transferred slot.
    writeSavedConversation(agentDir, "conv-ws-a", realpathSync(workspaceA));
    writeSavedConversation(agentDir, "conv-ws-other", realpathSync(workspaceB));
    const second = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-a", cwd: realpathSync(workspaceA) },
      { id: "conv-ws-other", cwd: realpathSync(workspaceB) },
    ]));
    const secondManager = await ready(second);
    assert.deepEqual(
      secondManager.createOptions.map((options) => options.savedSession?.sessionId),
      ["conv-ws-a", "conv-ws-other"],
      "a successful restart never reorders the persisted roster",
    );
    assert.equal(second.sidebar?.activeMainOwnerID, "row-1", "the transferred active slot still maps to its row");
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("returning to Main during a slow restore is never overridden by the remembered active entry", async () => {
  const root = makeRoot("focus-fence");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  for (const workspace of [workspaceA, workspaceB]) mkdirSync(workspace);
  try {
    writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [
        { slotId: "slot-a", sessionId: "conv-ws-a", workspace: realpathSync(workspaceA), persistence: "saved" },
        { slotId: "slot-b", sessionId: "conv-ws-b", workspace: realpathSync(workspaceB), persistence: "saved" },
      ],
      activeSlotId: "slot-a",
    });
    writeSavedConversation(agentDir, "conv-ws-a", realpathSync(workspaceA));
    writeSavedConversation(agentDir, "conv-ws-b", realpathSync(workspaceB));
    const harness = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-a", cwd: realpathSync(workspaceA) },
      { id: "conv-ws-b", cwd: realpathSync(workspaceB) },
    ]));
    await nextTurn();
    const manager = harness.manager;
    assert.ok(manager);
    let releaseCreate!: () => void;
    let enterCreate!: () => void;
    const entered = new Promise<void>((resolve) => { enterCreate = resolve; });
    manager.gateCreateCall = 2;
    manager.createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    manager.createGateEntered = enterCreate;
    harness.observer.settle(0);
    await entered;
    // Let the roster redraw so the focus-only chord is fully drawn and honoured.
    await nextTurn();
    harness.terminal.emitInput(ALT_RIGHT);
    assert.equal(harness.sidebar?.focus, "main", "the focus-only host action is honoured during restoration");

    releaseCreate();
    await nextTurn();
    await nextTurn();
    assert.equal(
      harness.sidebar?.activeMainOwnerID,
      undefined,
      "completion never establishes an input owner after a deliberate focus-only action",
    );
    harness.terminal.emitInput("z");
    assert.deepEqual(manager.writes, [], "typing after the refusal reaches no child");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The existing durable roster slot as read-only presentation metadata (#477).
//
// Main already owns the durable sidebar slot of every row. These tests pin the
// substrate that lets the owning-host service project that EXISTING fact: one
// narrow read-only accessor over Main's own maps (no second slot store, no
// mirror), the service's inventory rows carrying it, and the remote row
// boundary exposing it as metadata while the manager row id stays the runtime
// identity that selection, input, and actions route by.
// ---------------------------------------------------------------------------

test("Main exposes each row's existing durable roster slot to the owning-host service read-only", async () => {
  const root = makeRoot("slot-source");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  for (const workspace of [workspaceA, workspaceB]) mkdirSync(workspace);
  let slotSource: ((rowId: string) => string | undefined) | undefined;
  let service: OwningHostService | undefined;
  try {
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createOwningHostService: (dependencies) => {
        slotSource = dependencies.rosterSlotIdFor;
        service = createLocalOwningHostService(dependencies);
        return service;
      },
    }, {
      seedViews: [
        exitedView("old", realpathSync(workspaceA), "conv-old", "unsaved"),
        aliveView("other", realpathSync(workspaceB), "conv-ws-other"),
      ],
    });
    const manager = await ready(harness);
    assert.equal(typeof slotSource, "function", "Main wires one narrow read-only slot accessor");
    const slotOf = (rowId: string): string | undefined => slotSource?.(rowId);

    assert.equal(slotOf("old"), "old");
    assert.equal(slotOf("other"), "other");
    // ONE deterministic rule (#477): a listed row with no binding yet answers
    // with its own id, which is exactly the slot Main mints and persists for it,
    // so the first negotiated observation is already coherent. The accessor is
    // only ever asked about a row the manager itself just listed, and it never
    // answers with a DIFFERENT row's slot.
    assert.equal(slotOf("a-row-not-listed-yet"), "a-row-not-listed-yet");

    const before = service?.readInventorySnapshot();
    assert.ok(before, "the open manager makes the inventory observable");
    assert.deepEqual(
      before.rows.map((row) => [row.id, row.rosterSlotId]),
      [["old", "old"], ["other", "other"]],
      "the inventory carries Main's own slots, read live, with the manager's row order intact",
    );

    // Replace the exited row: the manager appends a fresh runtime row id while
    // Main transfers the durable slot into the same remembered position.
    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the live sibling
    harness.terminal.emitInput(UP); // -> the exited placeholder
    assert.equal(harness.sidebar?.selectedId, "old");
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    await nextTurn();
    assert.deepEqual(manager.views.map((view) => view.id), ["other", "row-1"],
      "the replacement row carries a regenerated runtime id");

    assert.equal(slotOf("row-1"), "old", "the same durable slot survives a regenerated runtime row id");
    // The retired runtime row left the manager's listing, so the real consumer
    // never asks about it again; the inventory below carries no such row.

    const after = service?.readInventorySnapshot();
    assert.ok(after);
    assert.equal(after.hostRunId, before.hostRunId, "one owner run throughout");
    assert.ok(after.revision > before.revision, "the revision rule is unchanged");
    assert.deepEqual(
      after.rows.map((row) => [row.id, row.rosterSlotId]),
      [["other", "other"], ["row-1", "old"]],
    );

    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    assert.deepEqual(
      stored.status === "loaded" ? rememberedSlots(stored.roster).map((entry) => entry.slotId) : undefined,
      ["old", "other"],
      "the projected slots are Main's persisted roster slots, not a parallel set",
    );

    // The remote boundary carries the slot as metadata only: the runtime row id
    // stays the identity selection, input, and actions use.
    const replacement = after.rows.find((row) => row.id === "row-1");
    assert.ok(replacement);
    const remote = toRemoteSessionMetadata(replacement, { rosterSlotId: true });
    assert.equal(remote.id, "row-1");
    assert.equal(remote.rosterSlotId, "old");
    assert.equal(toRemoteSessionMetadata(replacement).rosterSlotId, undefined,
      "an unnegotiated projection keeps the legacy row shape");

    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a live inventory watch is re-observed when Main transfers the durable slot to a replacement", async () => {
  const root = makeRoot("slot-transfer-watch");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  for (const workspace of [workspaceA, workspaceB]) mkdirSync(workspace);
  let service: OwningHostService | undefined;
  try {
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createOwningHostService: (dependencies) => {
        service = createLocalOwningHostService(dependencies);
        return service;
      },
    }, {
      seedViews: [
        exitedView("old", realpathSync(workspaceA), "conv-old", "unsaved"),
        aliveView("other", realpathSync(workspaceB), "conv-ws-other"),
      ],
    });
    const manager = await ready(harness);
    assert.ok(service, "Main wired the owning-host service");

    // Count every manager change notification, so a later inventory delivery can
    // be told apart from a manager-driven one.
    const managerChanges: string[] = [];
    const hostChange = manager.onChange;
    manager.onChange = (id: string): void => {
      managerChanges.push(id);
      hostChange?.(id);
    };

    interface Delivery {
      readonly revision: number;
      readonly changes: number;
      readonly pairs: string[];
      readonly snapshot: OwningHostInventorySnapshot;
    }
    const deliveries: Delivery[] = [];
    const watch = service.watchInventory((snapshot) => {
      if (snapshot === undefined) return;
      deliveries.push({
        revision: snapshot.revision,
        changes: managerChanges.length,
        pairs: snapshot.rows.map((row) => `${row.id}=${row.rosterSlotId ?? "<absent>"}`),
        snapshot,
      });
    });
    assert.ok(watch, "the inventory watch installs");
    // Installation returns its own snapshot instead of also calling the
    // listener, so record that first observation exactly as delivered.
    deliveries.push({
      revision: watch.snapshot.revision,
      changes: managerChanges.length,
      pairs: watch.snapshot.rows.map((row) => `${row.id}=${row.rosterSlotId ?? "<absent>"}`),
      snapshot: watch.snapshot,
    });
    assert.deepEqual(deliveries.at(-1)?.pairs, ["old=old", "other=other"],
      "the install snapshot carries each row's current durable slot");

    // Replace the exited row, then do NOTHING ELSE to the manager.
    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the live sibling
    harness.terminal.emitInput(UP); // -> the exited placeholder
    assert.equal(harness.sidebar?.selectedId, "old");
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    await nextTurn();
    assert.deepEqual(manager.views.map((view) => view.id), ["other", "row-1"],
      "the replacement row carries a regenerated runtime id");

    const created = deliveries.find((delivery) => delivery.pairs.includes("row-1=row-1"));
    assert.ok(created, "the replacement's FIRST publication already carries the deterministic slot Main mints for a new row");
    assert.equal(deliveries.some((delivery) => delivery.pairs.includes("row-1=<absent>")), false,
      "the shared authority rule never publishes an invented absence for a row the manager lists");
    const stale = [...deliveries].reverse().find((delivery) => delivery.pairs.includes("row-1=row-1"));
    assert.ok(stale, "the manager's own change published that temporary slot before the transfer");

    const latest = deliveries.at(-1);
    assert.ok(latest);
    assert.deepEqual(latest.pairs, ["other=other", "row-1=old"],
      "the live watcher receives the transferred durable slot with no later manager change");
    assert.deepEqual(deliveries.filter((delivery) => !delivery.pairs.some((pair) => pair.endsWith("=old"))), [],
      "the removal's own publication already carries the transferred slot, so the session never disappears (#1292)");
    assert.equal(managerChanges.length, latest.changes, "nothing else happened to the manager afterwards");
    assert.ok(deliveries.filter((delivery) => delivery.changes === latest.changes).length >= 2,
      "the host's re-observation follows the manager's own publication");
    assert.ok(latest.revision > stale.revision, "one owner run, a strictly newer revision");
    assert.deepEqual(
      deliveries.filter((delivery) => delivery.revision >= created.revision).map((delivery) => delivery.revision),
      [...deliveries].filter((delivery) => delivery.revision >= created.revision)
        .map((delivery) => delivery.revision).sort((a, b) => a - b),
      "deliveries never hand a watcher an older revision",
    );

    // The negotiated bridge projection of that DELIVERED observation is
    // coherent: the runtime row id routes, the durable slot only describes
    // placement. No fresh read is needed to see the corrected slot.
    const deliveredReplacement = latest.snapshot.rows.find((row) => row.id === "row-1");
    assert.ok(deliveredReplacement);
    const remote = toRemoteSessionMetadata(deliveredReplacement, { rosterSlotId: true });
    assert.deepEqual([remote.id, remote.rosterSlotId], ["row-1", "old"]);

    watch.unsubscribe();
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the first negotiated observation of a brand-new row already carries the slot Main persists, and it stays stable", async () => {
  const root = makeRoot("first-create-slot");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  mkdirSync(workspaceA);
  let service: OwningHostService | undefined;
  try {
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createOwningHostService: (dependencies) => {
        service = createLocalOwningHostService(dependencies);
        return service;
      },
    });
    const manager = await ready(harness);
    assert.ok(service, "Main wired the owning-host service");
    assert.equal(manager.views.length, 0, "no row exists before the deliberate create");

    // The watch is installed BEFORE the create, so the very first publication of
    // the new row is observed, before any later status change of that row.
    const deliveries: string[][] = [];
    const watch = service.watchInventory((snapshot) => {
      if (snapshot === undefined) return;
      deliveries.push(snapshot.rows.map((row) => `${row.id}=${row.rosterSlotId ?? "<absent>"}`));
    });
    assert.ok(watch, "the inventory watch installs");

    submitFirstNew(harness, workspaceA);
    await nextTurn();
    const first = deliveries.find((pairs) => pairs.some((pair) => pair.startsWith("row-1=")));
    assert.ok(first, "the watcher observed the newly created row");
    assert.deepEqual(first, ["row-1=row-1"],
      "the first publication already carries the deterministic durable slot this host adopts and persists");

    await nextTurn();
    const latestPairs = deliveries.at(-1);
    assert.ok(latestPairs);
    assert.ok(latestPairs.includes("row-1=row-1"),
      "the same slot survives the row's later status change: no invented absence, no second position");

    // The persisted roster holds that same single slot.
    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    assert.deepEqual(
      rememberedSlots(stored.roster).map((entry) => entry.slotId),
      ["row-1"],
      "the observed slot is the persisted slot, not a parallel one",
    );

    // And the negotiated bridge projection of a DELIVERED row carries it as
    // placement metadata while the runtime row id stays the routing identity.
    const inventory = service?.readInventorySnapshot();
    assert.ok(inventory);
    const deliveredRow = inventory.rows.find((row) => row.id === "row-1");
    assert.ok(deliveredRow);
    const remote = toRemoteSessionMetadata(deliveredRow, { rosterSlotId: true });
    assert.deepEqual([remote.id, remote.rosterSlotId], ["row-1", "row-1"]);

    watch.unsubscribe();
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #477: the ONE canonical mixed local/remote presentation order, integrated
// into production Main. The roster store, ownership record, and saved-catalog
// revalidation are real; the coordinator supplies only the remote DTOs an owner
// would report. There is no physical-terminal or mouse-mode proof here.
// ---------------------------------------------------------------------------

const SGR_PATTERN = /\x1b\[[0-9;]*m/g;
const MOVE_KEY = "m";

/** The coordinator Main owns: the snapshot it publishes is this viewer's only remote fact. */
class FakePeerCoordinator implements PeerCoordinator {
  options: PeerCoordinatorOptions | undefined;
  snapshot: PeerUiSnapshot = {
    revision: 1,
    status: "ready",
    identityFingerprint: null,
    settings: {
      hostingEnabled: false, bindHost: "", bindPort: null, autoReconnect: false, bellEnabled: true,
      viewerNativeInputEnabled: true, remoteHistoryDeleteEnabled: true,
    },
    listener: { state: "off", host: null, port: null, message: null },
    hosts: [], trustedPeers: [], consents: [], notice: null,
  };
  read(): PeerUiSnapshot { return this.snapshot; }
  async start(): Promise<void> {}
  async perform(): Promise<void> {}
  decideConsent(): boolean { return false; }
  async close(): Promise<void> {}
  publish(hosts: readonly PeerUiHost[]): void {
    this.snapshot = { ...this.snapshot, hosts, revision: this.snapshot.revision + 1 };
    this.options?.onChange(this.snapshot);
  }
}

/** One owner-side remote card, projected through the real owner roster boundary. */
function remoteCard(options: {
  rowId: string;
  workspace: string;
  conversation: string;
  rosterSlotId?: string;
}): RemoteSessionMetadata {
  const view = {
    ...aliveView(options.rowId, options.workspace, options.conversation),
    ...(options.rosterSlotId === undefined ? {} : { rosterSlotId: options.rosterSlotId }),
  };
  return toRemoteSessionMetadata(view, { rosterSlotId: options.rosterSlotId !== undefined });
}

function peerHost(options: {
  id: string;
  rows: readonly RemoteSessionMetadata[] | null;
  hostRunId: string | null;
  rosterState?: "never" | "current" | "stale";
}): PeerUiHost {
  return {
    id: options.id,
    label: `host ${options.id}`,
    host: "127.0.0.1",
    port: 8443,
    state: "connected",
    fingerprint: null,
    message: null,
    reconnectSuppressed: false,
    previouslyConnected: true,
    roster: { state: options.rosterState ?? "current", rows: options.rows, hostRunId: options.hostRunId },
  };
}

/** The roster pane exactly as this host draws it, with no presentation bytes. */
function drawnRoster(sidebar: SidebarController): string[] {
  return sidebar.renderRoster(44, 34).lines.map((line) => line.replace(SGR_PATTERN, ""));
}

/** The given card labels in the vertical order the sidebar actually draws them. */
function drawnOrder(sidebar: SidebarController, labels: readonly string[]): string[] {
  const lines = drawnRoster(sidebar);
  const placed = labels
    .map((label) => ({ label, index: lines.findIndex((line) => line.includes(label)) }))
    .filter((entry) => entry.index >= 0)
    .sort((left, right) => left.index - right.index);
  assert.equal(placed.length, labels.length, `every named card must be drawn: ${JSON.stringify(lines)}`);
  return placed.map((entry) => entry.label);
}

/** Walks the roster highlight to the card whose title line belongs to the highlighted card block. */
function highlightCard(harness: Harness, sidebar: SidebarController, label: string): void {
  for (let attempt = 0; attempt < 14; attempt += 1) {
    const lines = drawnRoster(sidebar);
    const marker = lines.findIndex((line) => line.startsWith("> ") || line.startsWith(">>"));
    if (marker >= 0) {
      // A card block is its title line, then (for a remote card) its owner-host
      // line, then the status line that carries the selection marker.
      const block = lines.slice(Math.max(0, marker - 3), marker + 1).join("\n");
      if (block.includes(label)) return;
    }
    harness.terminal.emitInput(DOWN);
  }
  assert.fail(`the roster never highlighted ${label}: focus=${sidebar.focus} selected=${sidebar.selectedId} ${JSON.stringify(drawnRoster(sidebar))}`);
}

/** The persisted ordered sequence, one string per entry, in document order. */
function persistedSequence(agentDir: string): string[] {
  const read = readRosterStore(agentDir);
  assert.equal(read.status, "loaded");
  if (read.status !== "loaded") return [];
  assert.equal(read.roster.version, ROSTER_STORE_VERSION, "the published document is the single current version");
  return read.roster.entries.map((entry) => entry.kind === "remote"
    ? `remote:${entry.hostId}:${entry.owner.kind}:${entry.owner.id}`
    : `local:${entry.slotId}`);
}

test("a committed keyboard reorder interleaves local and remote cards, and the mixed order survives viewer and owner restarts", async () => {
  const root = makeRoot("mixed-order");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceC = join(root, "ws-c");
  for (const workspace of [workspaceA, workspaceC]) mkdirSync(workspace);
  const all = ["Name conv-b", "Name conv-ws-a", "Name conv-ws-c", "Name conv-d"];
  const hostsFor = (hostRunId: string): PeerUiHost[] => [
    peerHost({ id: "h1", hostRunId, rows: [remoteCard({ rowId: "rb", workspace: "/remote/ws/b", conversation: "conv-b", rosterSlotId: "slot-b" })] }),
    peerHost({ id: "h2", hostRunId, rows: [remoteCard({ rowId: "rd", workspace: "/remote/ws/d", conversation: "conv-d", rosterSlotId: "slot-d" })] }),
  ];
  try {
    const peer = new FakePeerCoordinator();
    const first = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    const manager = await ready(first);
    submitFirstNew(first, workspaceA);
    await nextTurn();
    submitAnotherNew(first, workspaceC);
    await nextTurn();
    assert.deepEqual(manager.views.map((view) => view.id), ["row-1", "row-2"]);
    peer.publish(hostsFor("run-1"));
    await nextTurn();
    const sidebar = first.sidebar;
    assert.ok(sidebar);
    assert.deepEqual(
      drawnOrder(sidebar, ["Name conv-ws-a", "Name conv-ws-c", "Name conv-b", "Name conv-d"]),
      ["Name conv-ws-a", "Name conv-ws-c", "Name conv-b", "Name conv-d"],
      "new remote identities append in first-observed order and never displace a local card",
    );

    // The agreed example: A local, B host1, C local, D host2 -> B, A, C, D.
    first.terminal.emitInput(ALT_LEFT); // focus the roster
    highlightCard(first, sidebar, "Name conv-b");
    first.terminal.emitInput(MOVE_KEY);
    first.terminal.emitInput(UP);
    first.terminal.emitInput(UP);
    first.terminal.emitInput(ENTER); // commits the move, activates nothing
    await nextTurn();
    assert.deepEqual(drawnOrder(sidebar, all), all, "one committed reorder interleaves both hosts");
    assert.equal(sidebar.activeMainOwnerID, "row-2", "the reorder activated nothing and kept the displayed owner");

    // The saved document is that same single ordered sequence: remote entries
    // carry durable presentation identity only, local entries their own payload.
    assert.deepEqual(persistedSequence(agentDir), [
      "remote:h1:slot:slot-b",
      "local:row-1",
      "local:row-2",
      "remote:h2:slot:slot-d",
    ]);
    assert.equal(await quit(first), 0);

    // Viewer restart AND owner restart: new host, new local rows, new owner run,
    // the SAME durable owner slots. The mixed order is restored, not re-derived.
    writeSavedConversation(agentDir, "conv-ws-a", realpathSync(workspaceA));
    writeSavedConversation(agentDir, "conv-ws-c", realpathSync(workspaceC));
    const restartedPeer = new FakePeerCoordinator();
    restartedPeer.publish(hostsFor("run-2"));
    const second = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-c", cwd: realpathSync(workspaceC) },
      { id: "conv-ws-a", cwd: realpathSync(workspaceA) },
    ]), { stateRoot: "/synthetic/other-host-state" }, {
      createPeerCoordinator: (coordinatorOptions) => {
        restartedPeer.options = coordinatorOptions;
        return restartedPeer as never;
      },
    });
    const secondManager = await ready(second);
    assert.ok(second.sidebar);
    assert.deepEqual(
      drawnOrder(second.sidebar, all),
      all,
      "the mixed order survives a viewer restart and a new owner run over the same durable slots",
    );
    assert.equal(secondManager.views.length, 2, "restoration started exactly the two remembered local conversations");
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refused network rebuild does not spend a new remote identity's first observation; the accepted one persists it once", async () => {
  const root = makeRoot("refused-observation");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  try {
    const peer = new FakePeerCoordinator();
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    await ready(harness);
    const sidebar = harness.sidebar;
    assert.ok(sidebar);
    // The sidebar's own rebuild can refuse a snapshot (a thrown projection). The
    // host restores the previous display for that case; what it must NOT do is
    // claim the identity as already observed, because then the identical
    // snapshot accepted afterwards would draw the card without ever saving it.
    const accept = sidebar.setPeerUiSnapshot.bind(sidebar);
    let refused = 0;
    sidebar.setPeerUiSnapshot = (snapshot: PeerUiSnapshot): void => {
      if (refused === 0 && (snapshot.hosts?.length ?? 0) > 0) {
        refused += 1;
        throw new Error("synthetic sidebar rebuild failure");
      }
      accept(snapshot);
    };
    const hosts = [
      peerHost({ id: "h1", hostRunId: "run-1", rows: [remoteCard({ rowId: "rb", workspace: "/remote/ws/b", conversation: "conv-b", rosterSlotId: "slot-b" })] }),
    ];
    peer.publish(hosts);
    await nextTurn();
    assert.equal(refused, 1, "the first rebuild really was refused");
    assert.equal(readRosterStore(agentDir).status, "absent",
      "a refused snapshot publishes no order and spends no first observation");

    // The SAME observation accepted afterwards is still a first observation: it
    // is remembered and published exactly once, with no local session and no
    // reorder action behind it.
    peer.publish(hosts);
    await nextTurn();
    assert.deepEqual(persistedSequence(agentDir), ["remote:h1:slot:slot-b"],
      "the accepted snapshot persists the new identity once, with no extra or missing entry");
    assert.deepEqual(drawnOrder(sidebar, ["Name conv-b"]), ["Name conv-b"],
      "the accepted card sits where the source order places it, as it did before the observation");
    assert.equal(harness.manager?.views.length, 0, "the observation created no local session");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a remote card its owner no longer reports is forgotten, and a returning one is placed last without a duplicate", async () => {
  const root = makeRoot("mixed-absence");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  const workspaceC = join(root, "ws-c");
  for (const workspace of [workspaceA, workspaceC]) mkdirSync(workspace);
  const interleaved = ["Name conv-b", "Name conv-ws-a", "Name conv-ws-c", "Name conv-d"];
  try {
    const peer = new FakePeerCoordinator();
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    await ready(harness);
    submitFirstNew(harness, workspaceA);
    await nextTurn();
    submitAnotherNew(harness, workspaceC);
    await nextTurn();
    peer.publish([
      peerHost({ id: "h1", hostRunId: "run-1", rows: [remoteCard({ rowId: "rb", workspace: "/remote/ws/b", conversation: "conv-b", rosterSlotId: "slot-b" })] }),
      peerHost({ id: "h2", hostRunId: "run-1", rows: [remoteCard({ rowId: "rd", workspace: "/remote/ws/d", conversation: "conv-d", rosterSlotId: "slot-d" })] }),
    ]);
    await nextTurn();
    const sidebar = harness.sidebar;
    assert.ok(sidebar);
    harness.terminal.emitInput(ALT_LEFT);
    highlightCard(harness, sidebar, "Name conv-b");
    harness.terminal.emitInput(MOVE_KEY);
    harness.terminal.emitInput(UP);
    harness.terminal.emitInput(UP);
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    assert.deepEqual(drawnOrder(sidebar, interleaved), interleaved);

    // Positive loss: no complete roster names those cards any more. Nothing is
    // invented for them, no extra card appears, and the local cards stay put.
    peer.publish([peerHost({ id: "h1", hostRunId: "run-1", rows: [] }), peerHost({ id: "h2", hostRunId: "run-1", rows: [] })]);
    await nextTurn();
    const lines = drawnRoster(sidebar).join("\n");
    assert.equal(lines.includes("Name conv-b"), false, "an unobserved remote card draws no placeholder");
    assert.equal(lines.includes("Name conv-d"), false, "an unobserved remote card draws no placeholder");
    assert.deepEqual(
      drawnOrder(sidebar, ["Name conv-ws-a", "Name conv-ws-c"]),
      ["Name conv-ws-a", "Name conv-ws-c"],
      "the local cards keep their own relative order through the owner's absence",
    );

    // The saved roster names only what the list still holds (#1292).
    assert.deepEqual(persistedSequence(agentDir), ["local:row-1", "local:row-2"],
      "a card that left the list takes no space in the saved roster");

    // The SAME durable slots return: their old positions are gone, so they append.
    peer.publish([
      peerHost({ id: "h1", hostRunId: "run-9", rows: [remoteCard({ rowId: "rb2", workspace: "/remote/ws/b", conversation: "conv-b", rosterSlotId: "slot-b" })] }),
      peerHost({ id: "h2", hostRunId: "run-9", rows: [remoteCard({ rowId: "rd2", workspace: "/remote/ws/d", conversation: "conv-d", rosterSlotId: "slot-d" })] }),
    ]);
    await nextTurn();
    const returned = ["Name conv-ws-a", "Name conv-ws-c", "Name conv-b", "Name conv-d"];
    assert.deepEqual(drawnOrder(sidebar, returned), returned, "a returning card is placed like a first observation");
    assert.deepEqual(persistedSequence(agentDir),
      ["local:row-1", "local:row-2", "remote:h1:slot:slot-b", "remote:h2:slot:slot-d"]);
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an owner without a negotiated slot is identified by its exact run and row, so a new owner run appends instead of aliasing", async () => {
  const root = makeRoot("mixed-legacy-run");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  mkdirSync(workspaceA);
  try {
    const peer = new FakePeerCoordinator();
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    await ready(harness);
    submitFirstNew(harness, workspaceA);
    await nextTurn();
    peer.publish([peerHost({
      id: "h1",
      hostRunId: "run-1",
      rows: [remoteCard({ rowId: "r1", workspace: "/remote/ws/old", conversation: "conv-old-run" })],
    })]);
    await nextTurn();
    const sidebar = harness.sidebar;
    assert.ok(sidebar);
    assert.deepEqual(drawnOrder(sidebar, ["Name conv-ws-a", "Name conv-old-run"]), ["Name conv-ws-a", "Name conv-old-run"]);

    // Move the legacy card above the local one.
    harness.terminal.emitInput(ALT_LEFT);
    highlightCard(harness, sidebar, "Name conv-old-run");
    harness.terminal.emitInput(MOVE_KEY);
    harness.terminal.emitInput(UP);
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    assert.deepEqual(drawnOrder(sidebar, ["Name conv-old-run", "Name conv-ws-a"]), ["Name conv-old-run", "Name conv-ws-a"]);
    assert.deepEqual(persistedSequence(agentDir), [
      `remote:h1:runtime:${JSON.stringify(["run-1", "r1"])}`,
      "local:row-1",
    ], "the legacy identity names BOTH the observed owner run and the row id");

    // A new owner run reuses the same row id. It is a NEW identity: it appends,
    // and the old position is never guessed at or reused.
    peer.publish([peerHost({
      id: "h1",
      hostRunId: "run-2",
      rows: [remoteCard({ rowId: "r1", workspace: "/remote/ws/new", conversation: "conv-new-run" })],
    })]);
    await nextTurn();
    assert.deepEqual(
      drawnOrder(sidebar, ["Name conv-ws-a", "Name conv-new-run"]),
      ["Name conv-ws-a", "Name conv-new-run"],
      "a reused row id on a new owner run is a different card and appends",
    );
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("first-observed remote positions are saved with no reorder and no local change, and survive a viewer restart with reversed arrival", async () => {
  const root = makeRoot("mixed-observe-persist");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  mkdirSync(workspaceA);
  const cardB = () => remoteCard({ rowId: "rb", workspace: "/remote/ws/b", conversation: "conv-b", rosterSlotId: "slot-b" });
  const cardD = () => remoteCard({ rowId: "rd", workspace: "/remote/ws/d", conversation: "conv-d", rosterSlotId: "slot-d" });
  const remembered = ["local:row-1", "remote:h1:slot:slot-b", "remote:h2:slot:slot-d"];
  try {
    const peer = new FakePeerCoordinator();
    const first = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    await ready(first);
    submitFirstNew(first, workspaceA);
    await nextTurn();
    peer.publish([
      peerHost({ id: "h1", hostRunId: "run-1", rows: [cardB()] }),
      peerHost({ id: "h2", hostRunId: "run-1", rows: [cardD()] }),
    ]);
    await nextTurn();
    assert.deepEqual(persistedSequence(agentDir), remembered,
      "a first observation is published at once, with no reorder and no later local roster change");

    assert.equal(await quit(first), 0);

    // Viewer restart: the same durable slots arrive in the OPPOSITE host order.
    // The remembered mixed sequence, not this arrival order, is what draws.
    writeSavedConversation(agentDir, "conv-ws-a", realpathSync(workspaceA));
    const restartedPeer = new FakePeerCoordinator();
    restartedPeer.publish([
      peerHost({ id: "h2", hostRunId: "run-2", rows: [cardD()] }),
      peerHost({ id: "h1", hostRunId: "run-2", rows: [cardB()] }),
    ]);
    const second = createHarness(agentDir, () => catalogFor(agentDir, [
      { id: "conv-ws-a", cwd: realpathSync(workspaceA) },
    ]), { stateRoot: "/synthetic/other-host-state" }, {
      createPeerCoordinator: (coordinatorOptions) => {
        restartedPeer.options = coordinatorOptions;
        return restartedPeer as never;
      },
    });
    await ready(second);
    assert.ok(second.sidebar);
    assert.deepEqual(
      drawnOrder(second.sidebar, ["Name conv-ws-a", "Name conv-b", "Name conv-d"]),
      ["Name conv-ws-a", "Name conv-b", "Name conv-d"],
      "a reversed arrival order cannot re-derive the remembered mixed order",
    );
    assert.deepEqual(persistedSequence(agentDir), remembered, "the restarted host republishes the same sequence");
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1292 losing a host or restarting it keeps every saved position; a card its owner removes is dropped at once", async () => {
  const root = makeRoot("mixed-outage");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  mkdirSync(workspaceA);
  const card = (name: string) => remoteCard({ rowId: `r-${name}`, workspace: `/remote/ws/${name}`, conversation: `conv-${name}`, rosterSlotId: `slot-${name}` });
  const direct = (hostRunId: string | null, names: readonly string[] | null, rosterState: "never" | "current" | "stale" = "current") =>
    peerHost({ id: "direct", hostRunId, rows: names === null ? null : names.map(card), rosterState });
  const relayId = routedPeerHostId("key-of-c");
  const relayed = (hostRunId: string): PeerUiHost => ({ ...peerHost({ id: relayId, hostRunId, rows: [card("relayed")] }), relayLabel: "relay" });
  const saved = (...names: string[]) => names.map((name) => name === "local" ? "local:row-1"
    : `remote:${name === "relayed" ? relayId : "direct"}:slot:slot-${name}`);
  const peer = new FakePeerCoordinator();
  try {
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    const manager = await ready(harness);
    // The remote cards arrive first, so they stand above the local session.
    peer.publish([direct("run-1", ["one", "two"]), relayed("run-1")]);
    await nextTurn();
    submitFirstNew(harness, workspaceA);
    await nextTurn();
    const everything = saved("one", "two", "relayed", "local");
    assert.deepEqual(persistedSequence(agentDir), everything);

    // An outage and recovery, step by step: the direct host goes stale and the
    // relayed one disappears; the reconnect has no roster at first; and both owners
    // restarted, so they list their sessions one by one as they restore them.
    for (const [step, hosts] of Object.entries({
      "stale": [direct("run-1", ["one", "two"], "stale")],
      "reconnected without a roster": [direct(null, null, "never")],
      "nothing restored yet": [direct("run-2", [])],
      "one restored": [direct("run-2", ["two"])],
      "relay back": [direct("run-2", ["two"]), relayed("run-2")],
      "all restored": [direct("run-2", ["two", "one"]), relayed("run-2")],
    })) {
      peer.publish(hosts);
      await nextTurn();
      assert.deepEqual(persistedSequence(agentDir), everything, step);
    }
    assert.ok(harness.sidebar);
    const drawn = ["Name conv-one", "Name conv-two", "Name conv-relayed", "Name conv-ws-a"];
    assert.deepEqual(drawnOrder(harness.sidebar, drawn), drawn, "every card is back in its place");

    // The owner removes one session while connected.
    peer.publish([direct("run-2", ["two"]), relayed("run-2")]);
    await nextTurn();
    assert.deepEqual(persistedSequence(agentDir), saved("two", "relayed", "local"));

    // The saved destination itself is removed.
    peer.publish([relayed("run-2")]);
    await nextTurn();
    assert.deepEqual(persistedSequence(agentDir), saved("relayed", "local"));

    assert.deepEqual(manager.views.map((view) => [view.id, view.lifecycle]), [["row-1", "alive"]], "the local session is untouched");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1292 a viewer restart clears defunct placements at once and drops missing sessions only after their host has settled", async (t) => {
  const root = makeRoot("mixed-cleanup");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  mkdirSync(workspaceA);
  const cwd = realpathSync(workspaceA);
  writeSavedConversation(agentDir, "conv-ws-a", cwd);
  const card = (name: string) => remoteCard({ rowId: `r-${name}`, workspace: `/remote/ws/${name}`, conversation: `conv-${name}`, rosterSlotId: `slot-${name}` });
  const remote = (hostId: string, id: string, kind: "slot" | "runtime" = "slot") => ({ kind: "remote" as const, hostId, owner: { kind, id } });
  const local = { slotId: "slot-a", sessionId: "conv-ws-a", workspace: cwd };
  const relayId = routedPeerHostId("key-of-c");
  let skippedMs = 0;
  const realNow = performance.now.bind(performance);
  t.mock.method(performance, "now", () => realNow() + skippedMs);
  const minutes = (count: number): void => { skippedMs += count * 60_000; };
  try {
    writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [
        remote("saved", "slot-b"),
        // What every earlier route to a relayed host left behind: ids nothing can match again.
        ...Array.from({ length: 320 }, (_unused, index) => remote(`gone-${index}`, "slot-gone")),
        remote(relayId, "slot-relayed"),
        local,
        remote("saved", "slot-c"),
        remote("saved", JSON.stringify(["old-run", "r-1"]), "runtime"),
        remote("saved", "slot-ended"),
        remote("twin", "slot-twin"),
      ],
      activeSlotId: "slot-a",
    });
    const before = persistedSequence(agentDir);
    const peer = new FakePeerCoordinator();
    // Until the coordinator loads the saved destinations it lists no hosts at all.
    // Later it lists one of two destinations that reach the same host.
    peer.snapshot = { ...peer.snapshot, status: "loading", hosts: null,
      savedHosts: ["saved", "twin"].map((id) => peerHost({ id, hostRunId: null, rows: null, rosterState: "never" })) };
    const harness = createHarness(agentDir, () => catalogFor(agentDir, [{ id: "conv-ws-a", cwd }]), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    const manager = await ready(harness);
    assert.deepEqual(manager.views.map((view) => view.nativeSession?.sessionId), ["conv-ws-a"], "the local session is restored");
    assert.deepEqual(persistedSequence(agentDir), before, "nothing is dropped before the destinations are known");

    const publish = async (hostRunId: string | null, names: readonly string[] | null): Promise<void> => {
      peer.publish([peerHost({ id: "saved", hostRunId, rows: names === null ? null : names.map(card), rosterState: names === null ? "never" : "current" })]);
      await nextTurn();
    };
    const [b, relayed, mine, c, runtime, ended, twin] = ["remote:saved:slot:slot-b", `remote:${relayId}:slot:slot-relayed`, "local:slot-a",
      "remote:saved:slot:slot-c", `remote:saved:runtime:${JSON.stringify(["old-run", "r-1"])}`, "remote:saved:slot:slot-ended", "remote:twin:slot:slot-twin"];
    await publish(null, null);
    assert.deepEqual(persistedSequence(agentDir), [b, relayed, mine, c, runtime, ended, twin], "no owner has to answer before the cleanup");

    // The owner answers in another order. A row of its earlier run cannot return,
    // but the missing session might still be on its way.
    await publish("run-2", ["c", "b"]);
    assert.deepEqual(persistedSequence(agentDir), [b, relayed, mine, c, ended, twin]);
    assert.ok(harness.sidebar);
    const order = ["Name conv-b", "Name conv-ws-a", "Name conv-c"];
    assert.deepEqual(drawnOrder(harness.sidebar, order), order, "a restart keeps the order whatever order the cards arrive in");

    // A lost connection starts the wait again.
    minutes(14);
    await publish(null, null);
    await publish("run-2", ["c", "b"]);
    minutes(14);
    await publish("run-2", ["c", "b"]);
    assert.deepEqual(persistedSequence(agentDir), [b, relayed, mine, c, ended, twin]);
    minutes(2);
    await publish("run-2", ["c", "b"]);
    assert.deepEqual(persistedSequence(agentDir), [b, relayed, mine, c, twin]);
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1292 the position of a card not seen for 30 days expires, but only after its host had time to reconnect", async (t) => {
  const root = makeRoot("mixed-expiry");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  mkdirSync(workspaceA);
  const cwd = realpathSync(workspaceA);
  writeSavedConversation(agentDir, "conv-ws-a", cwd);
  const dayMs = 86_400_000;
  let skippedMs = 0;
  let skippedDays = 0;
  const realNow = performance.now.bind(performance);
  const realDate = Date.now.bind(Date);
  const start = realDate();
  t.mock.method(performance, "now", () => realNow() + skippedMs);
  // Noon, so a run that crosses midnight cannot change the day under the test.
  const noon = Math.floor(start / dayMs) * dayMs + dayMs / 2;
  t.mock.method(Date, "now", () => noon + (realDate() - start) + skippedDays * dayMs);
  const today = () => Math.floor(Date.now() / dayMs);
  const remote = (id: string, lastSeenDay?: number, hostId = "saved") =>
    ({ kind: "remote" as const, hostId, owner: { kind: "slot" as const, id }, ...(lastSeenDay === undefined ? {} : { lastSeenDay }) });
  const relayId = routedPeerHostId("key-of-c");
  const days = (): Record<string, number | undefined> => {
    const read = readRosterStore(agentDir);
    assert.equal(read.status, "loaded");
    return read.status !== "loaded" ? {} : Object.fromEntries(read.roster.entries.flatMap((entry) =>
      entry.kind === "remote" ? [[entry.owner.id, entry.lastSeenDay]] : []));
  };
  try {
    writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [
        remote("returns", today() - 90, relayId),
        remote("lost", today() - 31, relayId),
        remote("offline", today() - 31),
        { slotId: "slot-a", sessionId: "conv-ws-a", workspace: cwd },
        remote("recent", today() - 30),
        remote("undated"),
        remote("future", today() + 500),
      ],
    });
    const peer = new FakePeerCoordinator();
    peer.snapshot = { ...peer.snapshot, hosts: [peerHost({ id: "saved", hostRunId: null, rows: null, rosterState: "never" })] };
    const harness = createHarness(agentDir, () => catalogFor(agentDir, [{ id: "conv-ws-a", cwd }]), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    const manager = await ready(harness);
    const first = today();
    assert.deepEqual(days(), { returns: first - 90, lost: first - 31, offline: first - 31, recent: first - 30, undated: first, future: first + 500 },
      "a viewer opened after a long time drops nothing before its hosts can reconnect");

    const relay = (rosterState: "current" | "stale") => ({ ...peerHost({ id: relayId, hostRunId: "run-1", rosterState, rows: [
      remoteCard({ rowId: "r1", workspace: "/remote/ws/r", conversation: "conv-r", rosterSlotId: "returns" })] }), relayLabel: "relay" });
    const saved = peer.snapshot.hosts!;
    peer.publish([...saved, relay("current")]);
    skippedMs += 16 * 60_000;
    // Any later session event is enough; no paired host has to answer.
    manager.newConversation("row-1", "conv-next");
    await nextTurn();
    assert.deepEqual(days(), { returns: first, recent: first - 30, undated: first, future: first + 500 });
    assert.ok(persistedSequence(agentDir).includes("local:slot-a"));

    // After a long sleep, hosts again get time to reconnect. A card still in the
    // list never expires, and one seen again counts from that day.
    skippedDays = 40;
    peer.publish([...saved, relay("stale")]);
    manager.newConversation("row-1", "conv-later");
    await nextTurn();
    assert.deepEqual(days(), { returns: first, recent: first - 30, undated: first, future: first + 500 });
    skippedMs += 16 * 60_000;
    manager.newConversation("row-1", "conv-last");
    await nextTurn();
    assert.deepEqual(days(), { returns: first, future: first + 500 });
    peer.publish([...saved, relay("current")]);
    await nextTurn();
    assert.deepEqual(days(), { returns: first + 40, future: first + 500 });

    // A clock that is briefly wrong never makes a card look older.
    skippedDays = -10_000;
    peer.publish([...saved, relay("current")]);
    manager.newConversation("row-1", "conv-wrong-clock");
    await nextTurn();
    assert.deepEqual(days(), { returns: first + 40, future: first + 500 });
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1292 a viewer that only watches remote sessions still expires a card whose host never returns", async (t) => {
  const root = makeRoot("mixed-expiry-idle");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  let skippedMs = 0;
  let skippedDays = 0;
  const realNow = performance.now.bind(performance);
  const start = Date.now();
  // A fixed noon, so a run that crosses midnight cannot change the day under the test.
  const noon = Math.floor(start / 86_400_000) * 86_400_000 + 43_200_000;
  t.mock.method(performance, "now", () => realNow() + skippedMs);
  t.mock.method(Date, "now", () => noon + skippedDays * 86_400_000);
  const peer = new FakePeerCoordinator();
  try {
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    await ready(harness);
    const listing = (id: string) => peerHost({ id, hostRunId: "run-1", rows: [
      remoteCard({ rowId: "r1", workspace: `/remote/ws/${id}`, conversation: `conv-${id}`, rosterSlotId: `slot-${id}` })] });
    const lost = peerHost({ id: "lost", hostRunId: null, rows: null, rosterState: "never" });
    peer.publish([listing("lost"), listing("here")]);
    // Two updates a day from the host that stays, and no local event at all.
    const nextDay = async (): Promise<void> => {
      skippedDays += 1;
      for (let update = 0; update < 2; update += 1) {
        skippedMs += 16 * 60_000;
        peer.publish([lost, listing("here")]);
        await nextTurn();
      }
    };
    for (let day = 0; day < 30; day += 1) await nextDay();
    assert.deepEqual(persistedSequence(agentDir), ["remote:lost:slot:slot-lost", "remote:here:slot:slot-here"], "30 days are not over");
    await nextDay();
    assert.deepEqual(persistedSequence(agentDir), ["remote:here:slot:slot-here"]);
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1292 a full roster is announced and leaves out inactive entries before active ones", async () => {
  const root = makeRoot("roster-full");
  mkdirSync(join(root, "agent"));
  // The association store accepts only the full spelling of a Windows short (8.3) path.
  const agentDir = realpathSync.native(join(root, "agent"));
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const cwd = realpathSync(workspace);
  const alive = Array.from({ length: MAX_ROSTER_ENTRIES - 1 }, (_unused, index) => aliveView(`live-${index}`, cwd, `conv-live-${index}`));
  const ended = ["ended-0", "ended-1", "ended-2"].map((id) => exitedView(id, cwd, `conv-${id}`, "saved"));
  const written: string[] = [];
  const writer = new FakeWriter();
  const header = () => writer.frames.at(-1)?.frame.lines[0]?.replace(SGR_PATTERN, "") ?? "";
  const bells = () => written.filter((data) => data === "\x07").length;
  const peer = new FakePeerCoordinator();
  try {
    // The ended sessions stand first, so list position alone would keep them.
    const association = { slotId: "ended-2", backend: "claude" as const, conversationId: "11111111-2222-4333-8444-555555555555", workspace: cwd };
    mkdirSync(sessionHostStateDir(agentDir), { recursive: true, mode: 0o700 });
    assert.deepEqual(await writeNativeManagedAssociations(sessionHostStateDir(agentDir), association, { waveRoots: [], bundles: [] }), { status: "published", revision: 1 });
    const associationExists = () => existsSync(nativeManagedAssociationPath(sessionHostStateDir(agentDir), association));
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
      createWriter: () => writer,
    }, { seedViews: [...ended, ...alive] });
    harness.terminal.write = (data?: string) => { if (data !== undefined) written.push(data); };
    const manager = await ready(harness);
    const savedSlots = () => persistedSequence(agentDir).filter((entry) => entry.startsWith("local:")).map((entry) => entry.slice("local:".length));
    const liveIds = alive.map((view) => view.id);
    assert.deepEqual(savedSlots(), ["ended-0", ...liveIds], "every running session is saved, then ended ones while they fit");
    assert.equal(bells(), 1);
    await eventually(() => /! Session roster full/.test(header()));
    assert.match(header(), /! Session roster full: 2 not saved/);
    assert.ok(harness.sidebar);
    assert.match(drawnRoster(harness.sidebar).join(" ").replace(/\s+/g, " "), /saved session roster is full: 2 inactive entries/);

    // A remote card needs no local slot, so it is saved, and nothing new is announced.
    peer.publish([peerHost({ id: "h1", hostRunId: "run-1", rows: [remoteCard({ rowId: "rb", workspace: "/remote/ws/b", conversation: "conv-b", rosterSlotId: "slot-b" })] })]);
    assert.ok(persistedSequence(agentDir).includes("remote:h1:slot:slot-b"));
    assert.equal(bells(), 1);

    // Two more running sessions displace the last ended one, then exceed the limit alone.
    for (const id of ["late-0", "late-1"]) {
      manager.views.push(aliveView(id, cwd, `conv-${id}`));
      manager.onChange?.(id);
      await nextTurn();
    }
    assert.deepEqual(savedSlots(), [...liveIds, "late-0"]);
    assert.equal(bells(), 3, "each further loss is announced again");
    assert.match(drawnRoster(harness.sidebar).join(" ").replace(/\s+/g, " "), /1 active entry and 3 inactive entries/);

    // Leaving entries out of the file removes no card and none of its own files,
    // and the notices end with the cause.
    assert.equal(manager.views.length, MAX_ROSTER_ENTRIES + 4);
    await delay(50);
    assert.ok(associationExists(), "a session that is only left out keeps its association");
    for (const id of ["ended-0", "ended-1", "ended-2", "late-0"]) {
      if (id === "late-0") manager.exitRow(id);
      assert.equal(manager.closeExited(id), true);
      await nextTurn();
    }
    assert.deepEqual(savedSlots(), [...liveIds, "late-1"]);
    await eventually(() => !/Session roster full/.test(header()) && !associationExists());
    assert.doesNotMatch(header(), /Session roster full/);
    assert.doesNotMatch(drawnRoster(harness.sidebar).join(" "), /roster is full/);
    assert.equal(bells(), 3);
    assert.equal(associationExists(), false, "removing the session releases it");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1292 a full roster makes room for a remote card that becomes active, and the bell setting silences it", async () => {
  const root = makeRoot("roster-full-activity");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  mkdirSync(workspaceA);
  const relayId = routedPeerHostId("key-of-c");
  const lastSeenDay = Math.floor(Date.now() / 86_400_000);
  // As many placements as fit. One new local session is then one too many.
  const { roster: full, omitted } = fitRosterToLimits({
    version: ROSTER_STORE_VERSION,
    entries: Array.from({ length: 12_000 }, (_unused, index) =>
      ({ kind: "remote" as const, hostId: relayId, owner: { kind: "slot" as const, id: `slot-${index}` }, lastSeenDay })),
  }, new Set());
  assert.ok(omitted.active > 0);
  const lastSlot = `slot-${full.entries.length - 1}`;
  const written: string[] = [];
  const peer = new FakePeerCoordinator();
  peer.snapshot = { ...peer.snapshot, settings: { ...peer.snapshot.settings!, bellEnabled: false } };
  try {
    writeRosterStore(agentDir, full);
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    harness.terminal.write = (data?: string) => { if (data !== undefined) written.push(data); };
    await ready(harness);
    const publish = async (rosterState: "current" | "stale"): Promise<boolean> => {
      peer.publish([{ ...peerHost({ id: relayId, hostRunId: "run-1", rosterState, rows: [
        remoteCard({ rowId: "r1", workspace: "/remote/ws/r", conversation: "conv-r", rosterSlotId: lastSlot })] }), relayLabel: "relay" }]);
      await nextTurn();
      return persistedSequence(agentDir).includes(`remote:${relayId}:slot:${lastSlot}`);
    };
    assert.equal(await publish("stale"), true);
    submitFirstNew(harness, workspaceA);
    await nextTurn();
    assert.ok(persistedSequence(agentDir).includes("local:row-1"));
    assert.equal(await publish("stale"), false, "the lowest inactive card is left out");
    assert.equal(await publish("current"), true, "an active card displaces an inactive one");
    assert.equal(await publish("stale"), false);
    assert.ok(harness.sidebar);
    assert.match(drawnRoster(harness.sidebar).join(" ").replace(/\s+/g, " "), /saved session roster is full/);
    assert.equal(written.includes("\x07"), false, "Incoming bell is off");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1292 a missing roster never authorizes removing a session's own files", async () => {
  const root = makeRoot("roster-missing");
  mkdirSync(join(root, "agent"));
  // The association store accepts only the full spelling of a Windows short (8.3) path.
  const agentDir = realpathSync.native(join(root, "agent"));
  const association = { slotId: "slot-a", backend: "claude" as const, conversationId: "11111111-2222-4333-8444-555555555555", workspace: realpathSync(root) };
  const peer = new FakePeerCoordinator();
  try {
    mkdirSync(sessionHostStateDir(agentDir), { recursive: true });
    assert.deepEqual(await writeNativeManagedAssociations(sessionHostStateDir(agentDir), association, { waveRoots: [], bundles: [] }), { status: "published", revision: 1 });
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    const manager = await ready(harness);
    manager.onChange?.("none");
    await delay(50);
    assert.ok(existsSync(nativeManagedAssociationPath(sessionHostStateDir(agentDir), association)));
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#1292 resuming an ended session in a full roster never leaves its saved entry out", async () => {
  const root = makeRoot("roster-full-resume");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const cwd = realpathSync(workspace);
  const alive = Array.from({ length: MAX_ROSTER_ENTRIES - 1 }, (_unused, index) => aliveView(`live-${index}`, cwd, `conv-live-${index}`));
  try {
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {}, {
      seedViews: [...alive, exitedView("ended", cwd, "conv-ended", "unsaved")],
    });
    const manager = await ready(harness);
    let releaseCreate!: () => void;
    manager.gateCreateCall = 1;
    manager.createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the ended session
    assert.equal(harness.sidebar?.selectedId, "ended");
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    await nextTurn();
    assert.equal(manager.views.length, MAX_ROSTER_ENTRIES + 1, "the replacement starts beside the ended row");
    const expected = [...alive.map((view) => `local:${view.id}`), "local:ended"];
    assert.deepEqual(persistedSequence(agentDir), expected, "a crash now would still restore the ended session");
    releaseCreate();
    await nextTurn();
    await nextTurn();
    assert.equal(manager.views.length, MAX_ROSTER_ENTRIES);
    assert.deepEqual(persistedSequence(agentDir), expected);
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a maximum-length legacy row id with quotes and backslashes still gets a placement binding and reorders", async () => {
  const root = makeRoot("mixed-legacy-max-id");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  mkdirSync(workspaceA);
  // The protocol-valid maximum: 256 bytes of quote and backslash characters
  // beside a 64-byte owner run, which escaped is far larger than either part.
  const maximumRowId = `${'"'.repeat(128)}${"\\".repeat(128)}`;
  const maximumRunId = "r".repeat(64);
  try {
    const peer = new FakePeerCoordinator();
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    await ready(harness);
    submitFirstNew(harness, workspaceA);
    await nextTurn();
    peer.publish([peerHost({
      id: "h1",
      hostRunId: maximumRunId,
      rows: [remoteCard({ rowId: maximumRowId, workspace: "/remote/ws/max", conversation: "conv-max" })],
    })]);
    await nextTurn();
    const sidebar = harness.sidebar;
    assert.ok(sidebar);
    assert.deepEqual(drawnOrder(sidebar, ["Name conv-ws-a", "Name conv-max"]), ["Name conv-ws-a", "Name conv-max"]);

    harness.terminal.emitInput(ALT_LEFT);
    highlightCard(harness, sidebar, "Name conv-max");
    harness.terminal.emitInput(MOVE_KEY);
    harness.terminal.emitInput(UP);
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    assert.deepEqual(
      drawnOrder(sidebar, ["Name conv-max", "Name conv-ws-a"]),
      ["Name conv-max", "Name conv-ws-a"],
      "a maximum-length escaped legacy identity keeps an unambiguous placement binding",
    );
    assert.deepEqual(persistedSequence(agentDir), [
      `remote:h1:runtime:${JSON.stringify([maximumRunId, maximumRowId])}`,
      "local:row-1",
    ], "and its exact identity is what persists");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two visible rows naming the same durable slot refuse an ambiguous placement binding while both live cards keep working", async () => {
  const root = makeRoot("mixed-ambiguous");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspaceA = join(root, "ws-a");
  mkdirSync(workspaceA);
  try {
    const peer = new FakePeerCoordinator();
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      createPeerCoordinator: (coordinatorOptions) => {
        peer.options = coordinatorOptions;
        return peer as never;
      },
    });
    const manager = await ready(harness);
    submitFirstNew(harness, workspaceA);
    await nextTurn();
    peer.publish([peerHost({
      id: "h1",
      hostRunId: "run-1",
      rows: [
        remoteCard({ rowId: "r1", workspace: "/remote/ws/one", conversation: "conv-dup-one", rosterSlotId: "dup-slot" }),
        remoteCard({ rowId: "r2", workspace: "/remote/ws/two", conversation: "conv-dup-two", rosterSlotId: "dup-slot" }),
      ],
    })]);
    await nextTurn();
    const sidebar = harness.sidebar;
    assert.ok(sidebar);
    const before = drawnOrder(sidebar, ["Name conv-ws-a", "Name conv-dup-one", "Name conv-dup-two"]);
    harness.terminal.emitInput(ALT_LEFT);
    highlightCard(harness, sidebar, "Name conv-dup-one");
    harness.terminal.emitInput(MOVE_KEY);
    harness.terminal.emitInput(UP);
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    assert.deepEqual(
      drawnOrder(sidebar, ["Name conv-ws-a", "Name conv-dup-one", "Name conv-dup-two"]),
      before,
      "an ambiguous durable slot is never guessed, converted, or used to retarget a move",
    );
    assert.ok(drawnRoster(sidebar).join(" ").includes("Session order change refused"),
      "the refusal is surfaced instead of silently doing something else");
    assert.deepEqual(manager.views.map((view) => view.id), ["row-1"], "the local session is untouched");
    assert.equal(sidebar.activeMainOwnerID, "row-1", "the displayed local owner is untouched");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Native provider hosting (issue #277 host-UI slice)
//
// The New form's Provider line creates a real native row whose identity the
// remembered roster keeps. Across a host restart that slot comes back ONLY as a
// bounded unavailable placeholder: this host never spawns a Pi session for it,
// never starts a fresh provider conversation, and never adopts some newest
// provider session. The store, ownership record, and catalog here are the real
// implementations against a fresh temporary agent directory.
// ---------------------------------------------------------------------------

/** Submit the New form with the first native provider choice selected, once its fresh probe settled. */
async function submitNativeNew(harness: Harness, workspace: string, cycles = 1, waitForProbe = nextTurn): Promise<void> {
  harness.terminal.emitInput(ENTER); // New session
  await waitForProbe(); // native choices exist only after this form's fresh launch probe
  harness.terminal.emitInput("\x15"); // clear any retained draft
  harness.terminal.emitInput(SHIFT_TAB); // Workspace selector
  harness.terminal.emitInput(SHIFT_TAB); // the form's Provider line
  for (let index = 0; index < cycles; index += 1) harness.terminal.emitInput(DOWN);
  harness.terminal.emitInput("\x1b"); // back to the path field
  harness.terminal.emitInput(workspace);
  harness.terminal.emitInput(ENTER); // move to Create session
  harness.terminal.emitInput(ENTER);
}

test("a native New row is launched through the host's provider, remembered by backend, and restored as an unavailable placeholder only", async () => {
  const root = makeRoot("native-provider");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const launchCalls: { backend: string; workspace: string; targetId?: string }[] = [];
  // Counts every Pi saved-conversation listing this host asks for, so a
  // native-only restoration can be proven to read no Pi history at all.
  let catalogCalls = 0;
  const countCatalog = async (): Promise<SavedSessionCatalog> => {
    catalogCalls += 1;
    return emptyCatalog(agentDir);
  };
  const hosting: MainTestDependencies["nativeCliHosting"] = () => ({
    targets: [
      { id: "claude", backend: "claude", label: "Claude Code (default)" },
      { id: "external:review-box", backend: "codex", label: "review-box (Codex CLI)" },
    ],
    launch: async (backend, request) => {
      launchCalls.push({ backend, workspace: request.workspace, targetId: request.targetId });
      return { file: "/synthetic/claude", args: [], env: { ...request.env }, cwd: request.workspace };
    },
  });
  try {
    const first = createHarness(agentDir, countCatalog, {}, { nativeCliHosting: hosting });
    const manager = await ready(first);
    assert.equal(typeof manager.options.nativeCliLaunch, "function",
      "the host injects one native interactive launcher into the manager it opened");
    assert.ok(first.sidebar?.items.every((item) => item.backend === undefined),
      "no row exists yet, so no provider identity is displayed");

    await submitNativeNew(first, workspace);
    await nextTurn();
    assert.deepEqual(manager.createOptions.at(-1), {
      workspace: realpathSync(workspace),
      backend: "claude",
      nativeCliTarget: "claude",
    }, "the explicit provider choice reaches the owned create unchanged");
    // The New form's fresh probe asks the same launcher for pure descriptors at the
    // host startup cwd; only the deliberate create launches in the workspace.
    const probeCalls = launchCalls.filter((call) => call.workspace === process.cwd());
    assert.ok(probeCalls.length > 0 && probeCalls.every((call) => call.targetId === "claude"),
      "the probe covers only the default target, never the named worker profile");
    launchCalls.splice(0, launchCalls.length, ...launchCalls.filter((call) => call.workspace !== process.cwd()));
    assert.deepEqual(launchCalls, [{
      backend: "claude",
      workspace: realpathSync(workspace),
      targetId: "claude",
    }], "the host's launcher receives exactly the selected backend, target, and workspace");
    const nativeRow = manager.views.at(-1);
    assert.equal(nativeRow?.backend, "claude", "the row carries its own provider identity");
    assert.equal(nativeRow?.nativeSession, null, "a native row never reports a Pi conversation identity");
    assert.equal(
      first.sidebar?.items.find((item) => item.id === nativeRow?.id)?.label,
      "Claude",
      "the drawn card is titled by the provider, not by an invented conversation name",
    );
    assert.equal(await quit(first), 0);

    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    const rememberedNative = stored.status === "loaded" ? rememberedSlots(stored.roster)[0] : undefined;
    assert.equal(rememberedNative?.backend, "claude", "the remembered slot keeps the provider identity");
    assert.equal(rememberedNative?.workspace, realpathSync(workspace), "and the selected workspace");
    assert.equal(rememberedNative?.sessionId, undefined,
      "no provider conversation id is ever invented for a native slot");
    assert.equal(rememberedNative?.nativeTargetId, "claude", "the exact launch target is remembered privately");
    assert.equal(rememberedNative?.nativeConversationId, undefined,
      "a run that never proved a conversation remembers none");

    // Host 2: the remembered native slot must come back as a placeholder. A Pi
    // catalog is not consulted at all: there is no Pi conversation to find.
    const second = createHarness(agentDir, countCatalog, {}, { nativeCliHosting: hosting });
    const secondManager = await ready(second);
    await nextTurn();
    assert.equal(catalogCalls, 0,
      "a roster of only remembered native slots never scans Pi saved conversations");
    assert.equal(secondManager.createCallCount, 0,
      "restoration starts neither a Pi session nor a fresh native conversation");
    assert.deepEqual(launchCalls.filter((call) => call.workspace !== process.cwd()).length, 1,
      "no native launch happens during restoration");
    const placeholder = second.sidebar?.items.find((item) => item.id === "roster-error:row-1");
    assert.ok(placeholder, "the remembered native slot stays visible as a bounded placeholder row");
    assert.equal(placeholder?.unavailable, true);
    assert.equal(placeholder?.lifecycle, "error");
    assert.equal(placeholder?.hasLiveProcess, false);
    assert.equal(placeholder?.backend, "claude", "the placeholder still names its provider");
    // The sidebar adds the unavailable marker to the provider label.
    assert.equal(placeholder?.label, "Claude");
    assert.match(placeholder?.activity.join(" ") ?? "", /Claude session has no known conversation; it was not restarted/);
    assert.ok(drawnRoster(second.sidebar!).join("\n").includes("Claude (unavailable)"),
      "the drawn card states the provider and its unavailability");

    // The placeholder is a remembered slot, so removal forgets it and nothing else.
    second.terminal.emitInput(UP); // New session -> Saved conversations
    second.terminal.emitInput(UP); // -> the remembered native placeholder
    second.terminal.emitInput(DELETE);
    await nextTurn();
    const afterRemoval = readRosterStore(agentDir);
    assert.equal(afterRemoval.status, "loaded");
    assert.deepEqual(
      afterRemoval.status === "loaded" ? rememberedSlots(afterRemoval.roster) : [],
      [],
      "removing the placeholder forgets the slot without launching anything else",
    );
    assert.equal(secondManager.createCallCount, 0);
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an ordinary Pi New submission still persists no backend field and restores through the saved conversation", async () => {
  const root = makeRoot("native-provider-pi-default");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const launchCalls: string[] = [];
  const probeCalls: string[] = [];
  // The same catalog guard must NOT skip a roster that holds a Pi slot.
  let catalogCalls = 0;
  const countPiCatalog = async (): Promise<SavedSessionCatalog> => {
    catalogCalls += 1;
    return catalogFor(agentDir, [{ id: "conv-ws", cwd: realpathSync(workspace) }]);
  };
  const hosting: MainTestDependencies["nativeCliHosting"] = () => ({
    targets: [{ id: "claude", backend: "claude", label: "Claude Code (default)" }],
    launch: async (backend, request) => {
      // The New form's fresh probe is a pure descriptor at the startup cwd, never a launch.
      (request.workspace === process.cwd() ? probeCalls : launchCalls).push(backend);
      return { file: "/synthetic/claude", args: [], env: {}, cwd: workspace };
    },
  });
  try {
    const first = createHarness(agentDir, () => emptyCatalog(agentDir), {}, { nativeCliHosting: hosting });
    const manager = await ready(first);
    submitFirstNew(first, workspace);
    await nextTurn();
    assert.deepEqual(manager.createOptions.at(-1), { workspace: realpathSync(workspace) },
      "the default New submission stays the exact existing Pi create");
    assert.deepEqual(launchCalls, [], "a Pi row never touches the native launcher");
    assert.equal(manager.views.at(-1)?.backend, undefined);
    assert.equal(await quit(first), 0);

    const stored = readRosterStore(agentDir);
    assert.equal(stored.status, "loaded");
    const piSlot = stored.status === "loaded" ? rememberedSlots(stored.roster)[0] : undefined;
    assert.equal(piSlot?.backend, undefined, "a Pi slot publishes no backend field at all");
    assert.equal("backend" in (piSlot ?? {}), false, "and not even an undefined one");

    writeSavedConversation(agentDir, "conv-ws", realpathSync(workspace));
    const second = createHarness(agentDir, countPiCatalog, {}, { nativeCliHosting: hosting });
    const secondManager = await ready(second);
    assert.ok(catalogCalls >= 1,
      "one remembered Pi slot still reads the saved-conversation catalog exactly once");
    assert.deepEqual(secondManager.createOptions.map((options) => options.savedSession?.sessionId), ["conv-ws"],
      "the remembered Pi slot restores exactly as before");
    assert.equal(secondManager.createOptions.at(-1)?.backend, undefined);
    assert.deepEqual(launchCalls, []);
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


// ---------------------------------------------------------------------------
// Editing one owned Codex conversation name through its provider proof.
// ---------------------------------------------------------------------------

/** One already-live synthetic native CLI row, honestly without a conversation. */
function seededNativeView(id: string, workspace: string, backend: "claude" | "codex" = "claude"): NativeInstanceView {
  return {
    id,
    label: sessionBackendDisplayLabel(backend),
    backend,
    workspace,
    agentDir: "/synthetic-agent",
    lifecycle: "alive",
    hasLiveProcess: true,
    busy: null,
    pendingInput: null,
    inputSurface: false,
    activity: [],
    nativeSession: null,
  };
}

/** Every row this host's sidebar currently draws, notices included. */
function drawnSidebar(sidebar: SidebarController): string {
  return sidebar.render(44, 34).lines.map((line) => line.replace(SGR_PATTERN, "")).join("\n");
}

async function codexNameHarness(t: TestContext, labels = ["Provider A"]) {
  const root = makeRoot("local-codex-name");
  const agentDir = join(root, "agent");
  const workspace = join(root, "ws");
  mkdirSync(agentDir);
  mkdirSync(workspace);
  const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, {}, {
    seedViews: labels.map((label, i) => ({ ...seededNativeView(`codex-${i}`, workspace, "codex"), label })),
  });
  t.after(async () => {
    try { assert.equal(await quit(harness), 0); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const manager = await ready(harness);
  const sidebar = harness.sidebar!;
  const caption = t.mock.method(manager, "setNativeDisplayName");
  const edit = (label = labels[0]!) => {
    highlightCard(harness, sidebar, label);
    harness.terminal.emitInput("e");
  };
  const submit = (name: string) => {
    harness.terminal.emitInput("\x15");
    harness.terminal.emitInput(name);
    harness.terminal.emitInput(ENTER);
  };
  const publish = (index: number, label: string) => {
    const row = manager.views[index]!;
    manager.views[index] = { ...row, label };
    manager.onChange?.(row.id);
  };
  return { harness, manager, sidebar, caption, edit, submit, publish };
}

test("local Codex E pins the admission synchronously and uses provider read-back for its live label", async (t) => {
  const { harness, manager, sidebar, caption, edit, submit, publish } = await codexNameHarness(t);
  const admission = Object.freeze({}) as NativeCodexNameEdit;
  const open = t.mock.fn((_id: string): NativeCodexNameEdit | undefined => undefined);
  manager.openOwnedCodexNameEdit = open;
  edit();
  assert.equal(open.mock.callCount(), 0, "a host without the submit seam cannot open a form");
  assert.equal(sidebar.focus, "sidebar");
  assert.match(drawnSidebar(sidebar), /Codex name unavailable; nothing was sent/);

  let confirm!: (result: NativeCodexNameEditResult) => void;
  const outcome = new Promise<NativeCodexNameEditResult>((resolve) => { confirm = resolve; });
  const send = t.mock.fn((_proof: NativeCodexNameEdit, _name: string) => outcome);
  manager.submitOwnedCodexNameEdit = send;
  edit();
  assert.equal(sidebar.focus, "sidebar", "no proof does not open the caption editor");
  assert.equal(open.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 0);

  open.mock.mockImplementation(() => admission);
  edit();
  assert.deepEqual(open.mock.calls.map(({ arguments: args }) => args), [["codex-0"], ["codex-0"]]);
  assert.equal(sidebar.focus, "form", "the admission and editor both open on this E press");
  submit("x".repeat(MAX_NATIVE_DISPLAY_NAME_CHARS + 1));
  assert.equal(send.mock.callCount(), 0, "invalid input does not send or consume the proof");
  submit("Provider renamed");
  harness.terminal.emitInput(ENTER);
  assert.equal(open.mock.callCount(), 2, "submit never reopens admission");
  assert.equal(send.mock.callCount(), 1);
  assert.equal(send.mock.calls[0]?.arguments[0], admission);
  assert.equal(send.mock.calls[0]?.arguments[1], "Provider renamed");
  assert.equal(sidebar.items[0]?.label, "Provider A", "the requested title never projects optimistically");
  publish(0, "Provider renamed");
  await nextTurn();
  assert.equal(sidebar.items[0]?.label, "Provider renamed", "the ordinary owner update alone publishes read-back");
  assert.equal(sidebar.focus, "form", "a label event alone does not settle the pending edit");
  confirm("renamed");
  await nextTurn();
  assert.equal(sidebar.focus, "sidebar");
  publish(0, "Later provider title");
  await nextTurn();
  assert.equal(sidebar.items[0]?.label, "Later provider title", "the provider remains the label source after settlement");
  assert.equal(caption.mock.callCount(), 0);
  assert.deepEqual(manager.writes, []);
  assert.equal(manager.createCallCount, 0);
});

for (const selections of [["B"], ["B", "A"]]) {
  test(`local Codex Edit passes the stale admission, not a fresh one after A→${selections.join("→")}`, async (t) => {
    const { harness, manager, sidebar, caption, edit, submit, publish } = await codexNameHarness(t);
    // Model the manager boundary: the selection generation invalidates proof
    // even when the row id and final conversation and label are all the same.
    let selection = 0;
    const admission = Object.freeze({}) as NativeCodexNameEdit;
    const openedSelection = selection;
    const open = t.mock.fn((_id: string) => selection === openedSelection ? admission : Object.freeze({}) as NativeCodexNameEdit);
    const send = t.mock.fn(async (proof: NativeCodexNameEdit, _name: string) =>
      proof === admission && selection !== openedSelection ? "refused" as const : "renamed" as const);
    manager.openOwnedCodexNameEdit = open;
    manager.submitOwnedCodexNameEdit = send;
    edit();
    for (const name of selections) {
      selection++;
      publish(0, `Provider ${name}`);
      await nextTurn();
    }
    const draft = "Must not rename";
    submit(draft);
    await nextTurn();
    assert.equal(open.mock.callCount(), 1);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(send.mock.calls[0]?.arguments[0], admission);
    assert.match(drawnSidebar(sidebar), /Codex rename not sent; reopen Edit/);
    assert.match(drawnSidebar(sidebar), /Must not rename/, "refusal retains the draft");
    assert.equal(sidebar.items[0]?.label, `Provider ${selections.at(-1)}`);
    harness.terminal.emitInput(ENTER);
    assert.equal(send.mock.callCount(), 1, "the refused form cannot retry its spent admission");
    assert.equal(caption.mock.callCount(), 0);
  });
}

test("local Codex Edit isolates canceled and concurrent forms and reports post-send uncertainty", async (t) => {
  const { harness, manager, sidebar, caption, edit, submit } = await codexNameHarness(t, ["Provider A", "Provider B"]);
  const opened: NativeCodexNameEdit[] = [];
  manager.openOwnedCodexNameEdit = () => {
    const proof = Object.freeze({}) as NativeCodexNameEdit;
    opened.push(proof);
    return proof;
  };
  let settleA!: (result: NativeCodexNameEditResult) => void;
  let settleB!: (result: NativeCodexNameEditResult) => void;
  const a = new Promise<NativeCodexNameEditResult>((resolve) => { settleA = resolve; });
  const b = new Promise<NativeCodexNameEditResult>((resolve) => { settleB = resolve; });
  const send = t.mock.fn(async (proof: NativeCodexNameEdit, _name: string): Promise<NativeCodexNameEditResult> => {
    if (proof === opened[0]) return a;
    if (proof === opened[1]) return "refused"; // same row already in flight
    return b;
  });
  manager.submitOwnedCodexNameEdit = send;
  edit();
  submit("First draft");
  harness.terminal.emitInput(ESC);
  edit();
  submit("Concurrent draft");
  await nextTurn();
  assert.match(drawnSidebar(sidebar), /Codex rename not sent; reopen Edit/);
  harness.terminal.emitInput(ESC);
  edit("Provider B");
  submit("Other draft");
  assert.deepEqual(send.mock.calls.map(({ arguments: args }) => args[0]), opened);
  assert.equal(new Set(opened).size, 3, "each E gets a fresh admission, not the canceled form's proof");

  settleA("renamed");
  await nextTurn();
  assert.equal(sidebar.focus, "form", "the old success cannot close the other pending form");
  assert.match(drawnSidebar(sidebar), /Saving native name/);
  assert.equal(sidebar.items[0]?.label, "Provider A", "Main does not treat the success result itself as label metadata");
  settleB("unconfirmed");
  await nextTurn();
  assert.match(drawnSidebar(sidebar), /Name may have changed; Codex rename/);
  assert.match(drawnSidebar(sidebar), /Other draft/);
  assert.equal(sidebar.items[1]?.label, "Provider B");
  harness.terminal.emitInput("x".repeat(1025)); // Rejected by the field's UTF-8 limit, not by Submit.
  assert.match(drawnSidebar(sidebar), /Name may have changed; Codex rename/,
    "field rejection cannot hide the post-send uncertainty");
  harness.terminal.emitInput(ENTER);
  assert.match(drawnSidebar(sidebar), /Name may have changed; Codex rename/);
  assert.equal(send.mock.callCount(), 3, "uncertainty does not permit reuse or fallback");
  assert.equal(caption.mock.callCount(), 0);
});

// ---------------------------------------------------------------------------
// Automatic native conversation restoration (issue #277 host integration)
//
// A remembered native slot that knows its exact provider conversation UUID and
// exact launch target is restarted automatically as a NEW owned row asked to
// resume exactly that conversation in its recorded workspace, without a legacy
// host caption. Pi slots, remote placement, order, and active selection are unchanged.
// The fake manager stands in for the real one's private identity record only.
// ---------------------------------------------------------------------------

const CLAUDE_UUID = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const CODEX_UUID = "8e7d6c5b-4a39-4281-b7c6-d5e4f3a2b1c0";
const LATER_UUID = "0f1e2d3c-4b5a-4968-8776-655443322110";

/** A host offering the default Claude target and one custom Codex target. */
/**
 * The production hosting shape (#493): only the two backend default targets are
 * offered, so a remembered legacy `external:<id>` slot is never resolved against
 * a configured worker entry.
 */
function restoreHosting(): MainTestDependencies["nativeCliHosting"] {
  return () => ({
    targets: [
      { id: "claude", backend: "claude", label: "Claude Code (default)" },
      { id: "codex", backend: "codex", label: "Codex CLI (default)" },
    ],
    launch: async (_backend, request) => ({ file: "/synthetic/native", args: [], env: { ...request.env }, cwd: request.workspace }),
  });
}

/** Start one harness, letting a test configure the manager before restoration runs. */
async function readyWith(harness: Harness, prepare: (manager: FakeManager) => void): Promise<FakeManager> {
  await nextTurn();
  const manager = harness.manager;
  assert.ok(manager, "manager constructed before keyboard negotiation settles");
  prepare(manager);
  harness.observer.settle(0);
  await nextTurn();
  await nextTurn();
  await nextTurn();
  return manager;
}

function loadedRoster(agentDir: string): StoredRoster {
  const stored = readRosterStore(agentDir);
  assert.equal(stored.status, "loaded");
  return stored.status === "loaded" ? stored.roster! : { version: ROSTER_STORE_VERSION, entries: [] };
}

test("#902 an older Claude replacement end cannot erase the resumed UUID across Main Quit and restore", {
  skip: process.platform === "win32",
}, async () => {
  const root = makeRoot("claude-restore-order");
  const agentDir = join(root, "agent");
  const workspace = join(root, "ws");
  const claude = join(root, "claude");
  mkdirSync(agentDir);
  mkdirSync(workspace);
  writeFileSync(claude, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  // The executable is never run: only the TTY/PTY surfaces and provider input
  // are synthetic. The real launcher stages hooks and composes exact argv.
  const launch = createNativeCliLauncher(normalizeConfig({}), { platform: "linux" });
  const hosts: { harness: Harness; signals: EventEmitter; brokerPath: () => string | undefined }[] = [];
  async function until(condition: () => boolean, what: string): Promise<void> {
    const deadline = nativeHookMonotonicMs() + 5000;
    while (!condition()) {
      assert.ok(nativeHookMonotonicMs() < deadline, `timed out waiting for ${what}`);
      await delay(1);
    }
  }
  async function open() {
    const signals = new EventEmitter();
    const spawned: InstanceSpawnDescriptor[] = [];
    const exited = new Set<InstanceSpawnDescriptor>();
    let manager: InstanceManager | undefined;
    let probed = false;
    let brokerPath: string | undefined;
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {
      stateRoot: tmpdir(), // Broker creates its own short private socket directory.
      env: { PATH: root, HOME: root, PI_CODING_AGENT_DIR: agentDir },
    }, {
      signals,
      createBroker: async (options) => {
        const broker = await createStatusBroker(options);
        brokerPath = broker.socketPath;
        return broker;
      },
      nativeCliHosting: () => ({
        targets: [{ id: "claude", backend: "claude", label: "Claude Code (default)" }],
        launch: async (backend, request) => {
          const descriptor = await launch(backend, request);
          if (request.nativeHook === undefined) probed = true;
          return descriptor;
        },
      }),
      createManager: (options) => {
        assert.equal(options.nativeMcpLane, undefined, "this is the ordinary hook lane, without #839's MCP guard");
        return manager = new InstanceManager({ ...options, ptyFactory: (descriptor) => {
          spawned.push(descriptor);
          let onExit: Parameters<InstancePty["onExit"]>[0] | undefined;
          return {
            pid: 780_000 + spawned.length,
            cols: descriptor.cols, rows: descriptor.rows,
            onData: () => ({ dispose() {} }),
            onExit: (listener) => { onExit = listener; return { dispose() { onExit = undefined; } }; },
            kill: () => { exited.add(descriptor); onExit?.({ exitCode: 0 }); },
            on() {}, removeListener() {}, write() {}, resize() {}, pause() {}, resume() {},
          };
        } });
      },
    });
    hosts.push({ harness, signals, brokerPath: () => brokerPath });
    await until(() => harness.observer.waitCalls === 1, "Main startup and keyboard negotiation");
    assert.ok(manager);
    assert.equal(existsSync(hostOwnershipPath(agentDir)), true, "Main really owns this canonical agent directory");
    harness.observer.settle(0);
    return { harness, manager, spawned, exited, waitForProbe: () => until(() => probed, "real Claude launch probe") };
  }
  function relay(spawn: InstanceSpawnDescriptor, stdin: Readable) {
    const bootstrap = spawn.env[NATIVE_HOOK_BOOTSTRAP_ENV];
    assert.ok(parseNativeHookBootstrapEnv(bootstrap));
    return runNativeHookRelay({ env: { [NATIVE_HOOK_BOOTSTRAP_ENV]: bootstrap }, stdin, timeouts: { stdinMs: 5000 } });
  }
  const hook = (id: string, name: string, fields: Record<string, unknown>) => JSON.stringify({
    session_id: id, hook_event_name: name, transcript_path: join(root, `${id}.jsonl`), cwd: workspace, ...fields,
  });
  async function send(spawn: InstanceSpawnDescriptor, input: string): Promise<void> {
    assert.deepEqual(await relay(spawn, Readable.from([Buffer.from(input)])), { status: "accepted", delivered: "event" });
  }
  function slot(): RosterEntry {
    const slots = rememberedSlots(loadedRoster(agentDir));
    assert.equal(slots.length, 1);
    return slots[0]!;
  }
  async function quitOwned(host: Awaited<ReturnType<typeof open>>): Promise<void> {
    assert.equal(await quit(host.harness), 0, host.harness.reports.join("\n"));
    assert.equal(existsSync(hostOwnershipPath(agentDir)), false, "settled Quit releases real ownership");
    for (const spawn of host.spawned) {
      assert.ok(host.exited.has(spawn), "the owned PTY settled");
      const bootstrap = parseNativeHookBootstrapEnv(spawn.env[NATIVE_HOOK_BOOTSTRAP_ENV]);
      assert.ok(bootstrap);
      assert.equal(existsSync(bootstrap.socketPath), false, "the owned broker endpoint closed");
      const settings = spawn.args[spawn.args.indexOf("--settings") + 1];
      assert.ok(spawn.args.includes("--settings") && settings);
      assert.equal(existsSync(settings), false, "the owned hook artifact was removed");
    }
  }
  const heldEnd = new PassThrough();
  let pendingEnd: ReturnType<typeof relay> | undefined;
  try {
    for (const id of [CLAUDE_UUID, LATER_UUID]) writeFileSync(join(root, `${id}.jsonl`), "");
    const first = await open();
    await submitNativeNew(first.harness, workspace, 1, first.waitForProbe);
    await until(() => first.manager.list().some((view) => view.lifecycle === "alive"
      && first.harness.sidebar?.activeMainOwnerID === view.id), "owned Claude New row");
    assert.equal(first.spawned.length, 1);
    const spawn = first.spawned[0]!;
    const rowId = first.manager.list()[0]!.id;
    const original = slot();
    assert.equal(original.workspace, realpathSync(workspace));
    assert.equal(original.nativeConversationId, undefined);
    await send(spawn, hook(CLAUDE_UUID, "SessionStart", { source: "startup" }));
    assert.deepEqual(slot(), { ...original, nativeConversationId: CLAUDE_UUID }, "A is proved and saved");

    // Start the real relay now, but hold its stdin until A's newer resume is
    // proved and saved. Wait for a distinct clock tick, not a receipt-time gap.
    pendingEnd = relay(spawn, heldEnd);
    const earlier = nativeHookMonotonicMs();
    await send(spawn, hook(LATER_UUID, "SessionStart", { source: "resume" }));
    assert.deepEqual(slot(), { ...original, nativeConversationId: LATER_UUID }, "B is proved in the same slot");
    await until(() => nativeHookMonotonicMs() > earlier, "strict ordering of the two relay starts");
    await send(spawn, hook(CLAUDE_UUID, "SessionStart", { source: "resume" }));
    assert.deepEqual(slot(), { ...original, nativeConversationId: CLAUDE_UUID }, "A is re-proved in the same slot");
    assert.equal(first.manager.list()[0]!.id, rowId);
    heldEnd.end(hook(CLAUDE_UUID, "SessionEnd", { reason: "resume" }));
    assert.deepEqual(await pendingEnd, { status: "accepted", delivered: "event" });
    const afterEnd = slot();
    await quitOwned(first);
    const afterQuit = slot();

    const second = await open();
    await until(() => second.harness.sidebar?.items.some((item) => item.label === "Claude"
      && (item.unavailable === true || second.manager.list().some((view) => view.id === item.id && view.lifecycle === "alive"))) === true,
    "Main restore decision for the same Claude slot");
    assert.deepEqual({ afterEnd, afterQuit, resumed: second.spawned.map(({ cwd, args }) => ({
      cwd, resume: args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2),
    })) }, {
      afterEnd: { ...original, nativeConversationId: CLAUDE_UUID },
      afterQuit: { ...original, nativeConversationId: CLAUDE_UUID },
      resumed: [{ cwd: original.workspace, resume: ["--resume", CLAUDE_UUID] }],
    }, "the stale end must not erase A or turn its remembered slot into an unavailable row on restart");

    const restored = second.manager.list()[0]!;
    const resumeSpawn = second.spawned[0]!;
    assert.notEqual(restored.id, rowId, "restore belongs to a fresh owned run");
    assert.equal(restored.label, "Claude", "this fixture has not sent provider title data");
    assert.equal(second.manager.hasProvedNativeConversation(restored.id), false);
    await send(resumeSpawn, hook(CLAUDE_UUID, "SessionStart", { source: "resume", agent_id: "synthetic-child" }));
    assert.equal(second.manager.hasProvedNativeConversation(restored.id), false,
      "an exact UUID and workspace from a non-root resume is not proof");
    await send(resumeSpawn, hook(CLAUDE_UUID, "SessionStart", { source: "resume" }));
    assert.equal(second.manager.hasProvedNativeConversation(restored.id), true, "only fresh exact root resume confirms it");
    assert.deepEqual(slot(), { ...original, nativeConversationId: CLAUDE_UUID });

    const current = nativeHookMonotonicMs();
    await until(() => nativeHookMonotonicMs() > current, "a genuinely newer end relay start");
    await send(resumeSpawn, hook(CLAUDE_UUID, "SessionEnd", { reason: "clear" }));
    assert.deepEqual(slot(), original, "a genuine newer matching replacement end still withdraws A");
    await quitOwned(second);
    assert.deepEqual(slot(), original, "Quit does not resurrect the genuinely withdrawn proof");
  } finally {
    heldEnd.destroy();
    await pendingEnd;
    try {
      for (const { signals, harness } of hosts) {
        signals.emit("SIGTERM");
        await harness.result;
      }
      assert.equal(existsSync(hostOwnershipPath(agentDir)), false, "all Main runs released ownership");
      for (const host of hosts) {
        const socketPath = host.brokerPath();
        if (socketPath !== undefined) assert.equal(existsSync(dirname(socketPath)), false, "the broker namespace was removed");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("#919 a local New on a missing workspace shows the fixed notice with no row, directory, launch, or remembered slot; an existing workspace still starts", {
  skip: process.platform === "win32",
}, async () => {
  const root = makeRoot("new-missing-workspace");
  const agentDir = join(root, "agent");
  const workspace = join(root, "ws");
  mkdirSync(agentDir);
  mkdirSync(workspace);
  const missingPi = join(root, "absent-pi", "nested");
  const missingClaude = join(root, "absent-claude", "nested");
  const signals = new EventEmitter();
  const spawned: InstanceSpawnDescriptor[] = [];
  const exited = new Set<InstanceSpawnDescriptor>();
  const launches: string[] = [];
  const changes: string[] = [];
  let probed = false;
  let manager: InstanceManager | undefined;
  let brokerPath: string | undefined;
  async function until(condition: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
      await delay(1);
    }
  }
  const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {
    stateRoot: tmpdir(), // the real broker creates its own short private socket directory
    env: { PATH: root, HOME: root, PI_CODING_AGENT_DIR: agentDir },
  }, {
    signals,
    createBroker: async (options) => {
      const broker = await createStatusBroker(options);
      brokerPath = broker.socketPath;
      return broker;
    },
    nativeCliHosting: () => ({
      targets: [{ id: "claude", backend: "claude", label: "Claude Code (default)" }],
      launch: async (_backend, request) => {
        // The New form's fresh probe asks for a pure descriptor at the startup cwd.
        if (request.workspace === process.cwd()) probed = true;
        else launches.push(request.workspace);
        return { file: "/synthetic/claude", args: [], env: { ...request.env }, cwd: request.workspace };
      },
    }),
    createManager: (options) => {
      const onChange = options.onChange;
      return manager = new InstanceManager({
        ...options,
        onChange: (id) => { changes.push(id); onChange?.(id); },
        ptyFactory: (descriptor) => {
          spawned.push(descriptor);
          let onExit: Parameters<InstancePty["onExit"]>[0] | undefined;
          return {
            pid: 790_000 + spawned.length,
            cols: descriptor.cols, rows: descriptor.rows,
            onData: () => ({ dispose() {} }),
            onExit: (listener) => { onExit = listener; return { dispose() { onExit = undefined; } }; },
            kill: () => { exited.add(descriptor); onExit?.({ exitCode: 0 }); },
            on() {}, removeListener() {}, write() {}, resize() {}, pause() {}, resume() {},
          };
        },
      });
    },
  });
  const formText = (): string => (harness.sidebar?.render(100, 24).lines ?? []).join("\n").replace(SGR_PATTERN, "");
  const rosterBytes = (): string | undefined => existsSync(rosterStorePath(agentDir))
    ? readFileSync(rosterStorePath(agentDir), "utf8") : undefined;
  let settled = false;
  try {
    await until(() => harness.observer.waitCalls === 1, "Main startup and keyboard negotiation");
    assert.ok(manager);
    harness.observer.settle(0);
    await nextTurn();
    await nextTurn();
    const rosterBefore = rosterBytes();
    const changesBefore = changes.length;

    // Pi (the form's default provider): a positively missing workspace.
    submitFirstNew(harness, missingPi);
    await until(() => formText().includes(CREATE_MISSING_WORKSPACE_NOTICE), "the Pi missing-workspace notice");
    assert.equal(harness.sidebar?.focus, "form", "the form stays open with its notice");
    // The drawn field wraps a long path; compare it without the wrap whitespace.
    const unwrapped = (): string => formText().replace(/\s+/g, "");
    assert.ok(unwrapped().includes(missingPi), "the entered workspace is preserved for editing");

    // Claude in the same still-open form, after its fresh launch probe.
    await until(() => probed, "the New form's native launch probe");
    harness.terminal.emitInput(SHIFT_TAB); // Create session kept the focus: back to Path
    harness.terminal.emitInput(SHIFT_TAB); // Workspace selector
    harness.terminal.emitInput(SHIFT_TAB); // the Provider line
    harness.terminal.emitInput(DOWN); // Claude
    harness.terminal.emitInput("\x1b"); // back to the path field
    harness.terminal.emitInput("\x15");
    harness.terminal.emitInput(missingClaude);
    harness.terminal.emitInput(ENTER); // move to Create session
    harness.terminal.emitInput(ENTER);
    await until(() => unwrapped().includes(missingClaude) && formText().includes(CREATE_MISSING_WORKSPACE_NOTICE),
      "the Claude missing-workspace notice");
    await nextTurn();

    assert.equal(manager.list().length, 0, "no starting, error, or live row was ever posted");
    assert.equal(changes.length, changesBefore, "the manager delivered no change notification");
    assert.equal(harness.sidebar?.items.length, 0, "no roster card exists");
    assert.equal(existsSync(join(root, "absent-pi")), false, "no Pi directory was created");
    assert.equal(existsSync(join(root, "absent-claude")), false, "no Claude directory was created");
    assert.equal(spawned.length, 0, "no child was launched");
    assert.equal(launches.length, 0, "the native launcher was never asked to launch");
    assert.equal(rosterBytes(), rosterBefore, "nothing was remembered or persisted");
    assert.equal(formText().includes("Session could not be started"), false, "the generic launch failure is not shown");

    // Control: the same open form on a clean existing directory starts normally.
    harness.terminal.emitInput(SHIFT_TAB); // back to Path
    harness.terminal.emitInput("\x15");
    harness.terminal.emitInput(workspace);
    harness.terminal.emitInput(ENTER); // move to Create session
    harness.terminal.emitInput(ENTER);
    await until(() => manager!.list().some((view) => view.lifecycle === "alive"
      && harness.sidebar?.activeMainOwnerID === view.id), "the Claude New row on an existing workspace");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]!.cwd, realpathSync(workspace));
    assert.deepEqual(launches, [realpathSync(workspace)]);
    const slots = rememberedSlots(loadedRoster(agentDir));
    assert.equal(slots.length, 1, "only the started session is remembered");
    assert.equal(slots[0]?.workspace, realpathSync(workspace));

    assert.equal(await quit(harness), 0, harness.reports.join("\n"));
    settled = true;
    assert.ok(spawned.every((descriptor) => exited.has(descriptor)), "the owned PTY settled");
    assert.equal(existsSync(hostOwnershipPath(agentDir)), false, "Quit released ownership");
    if (brokerPath !== undefined) assert.equal(existsSync(dirname(brokerPath)), false, "the broker namespace was removed");
  } finally {
    if (!settled) {
      signals.emit("SIGTERM");
      await harness.result;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function writeLegacyRoster(agentDir: string, roster: Omit<StoredRoster, "entries"> & {
  entries: readonly (StoredRoster["entries"][number] & { displayName?: string })[];
}): void {
  const path = rosterStorePath(agentDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(roster)}\n`, "utf8");
}

test("a restart resumes native conversations exactly without their legacy captions, beside Pi and remote placement", async () => {
  const root = makeRoot("native-restore");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const wsPi = join(root, "ws-pi");
  const wsClaude = join(root, "ws-claude");
  const wsCodex = join(root, "ws-codex");
  for (const workspace of [wsPi, wsClaude, wsCodex]) mkdirSync(workspace);
  const claudeEntry: RosterEntry = {
    slotId: "slot-claude", workspace: realpathSync(wsClaude), backend: "claude",
    nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID,
  };
  // A legacy remembered worker target that is no longer configured anywhere:
  // it deliberately restores with base Codex (#493).
  const codexEntry: RosterEntry = {
    slotId: "slot-codex", workspace: realpathSync(wsCodex), backend: "codex",
    nativeTargetId: "external:review-box", nativeConversationId: CODEX_UUID,
  };
  try {
    writeLegacyRoster(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [
        { slotId: "slot-pi", sessionId: "conv-ws-pi", workspace: realpathSync(wsPi), persistence: "saved" },
        { kind: "remote", hostId: "host-one", owner: { kind: "slot", id: "owner-slot-b" } },
        { ...claudeEntry, displayName: "Fleet work" },
        { ...codexEntry, displayName: "é".repeat(512) }, // 1024 UTF-8 bytes, the old Codex startup title limit.
      ],
      activeSlotId: "slot-claude",
    });
    writeSavedConversation(agentDir, "conv-ws-pi", realpathSync(wsPi));
    const harness = createHarness(
      agentDir,
      () => catalogFor(agentDir, [{ id: "conv-ws-pi", cwd: realpathSync(wsPi) }]),
      {},
      { nativeCliHosting: restoreHosting() },
    );
    const manager = await readyWith(harness, () => undefined);

    assert.equal(manager.createCallCount, 3, "the remote placement card is never created, adopted, or revalidated");
    assert.equal(manager.createOptions[0]?.savedSession?.sessionId, "conv-ws-pi", "the Pi slot restores exactly as before");
    assert.equal(manager.createOptions[0]?.backend, undefined);
    assert.equal(manager.createOptions[0]?.nativeResumeConversationId, undefined, "a Pi restore carries no native intent");
    assert.deepEqual(manager.createOptions.slice(1).map((option) => [
      option.workspace, option.backend, option.nativeCliTarget, option.nativeResumeConversationId,
    ]), [
      [realpathSync(wsClaude), "claude", "claude", CLAUDE_UUID],
      [realpathSync(wsCodex), "codex", "codex", CODEX_UUID],
    ], "each native slot resumes in order with its exact id and workspace, without a label; legacy worker targets map to the backend default");
    assert.deepEqual(manager.nativeLaunchRequests.map((request) => [request.backend, request.targetId, request.resumeConversationId]), [
      ["claude", "claude", CLAUDE_UUID],
      ["codex", "codex", CODEX_UUID],
    ], "the host launcher receives only the backend default target and the private resume intent");

    assert.equal(harness.sidebar?.activeMainOwnerID, "row-2", "the remembered active native entry is restored by its slot");
    const claudeItem = harness.sidebar?.items.find((item) => item.id === "row-2");
    assert.equal(claudeItem?.label, "Claude");
    assert.equal(harness.sidebar?.items.find((item) => item.id === "row-3")?.label, "Codex");
    assert.equal(claudeItem?.unavailable, undefined, "a run still awaiting proof or provider authentication is not unavailable");
    assert.equal(claudeItem?.busy, null, "and its status stays unknown rather than claimed idle");
    assert.equal(claudeItem?.pendingInput, null);
    assert.equal(manager.writes.length, 0, "no input is replayed into a restored conversation");
    assert.equal(manager.closeExitedCalls, 0);

    const persisted = loadedRoster(agentDir);
    assert.deepEqual(persisted.entries.map((entry) => (isLocalRosterEntry(entry) ? entry.slotId : `remote:${entry.hostId}`)),
      ["slot-pi", "slot-claude", "slot-codex"], "the local order is unchanged, and a host that is not listed keeps no placement");
    assert.equal(persisted.activeSlotId, "slot-claude");
    const slots = rememberedSlots(persisted);
    assert.deepEqual(slots[1], claudeEntry, "the still-unproved admitted id and target are kept for a later retry");
    assert.deepEqual(slots[2], { ...codexEntry, nativeTargetId: "codex" },
      "the restored row records its backend default and exact id and workspace");
    assert.equal(slots[0]?.nativeTargetId, undefined, "a Pi slot never carries native restart fields");
    assert.equal(slots[0]?.nativeConversationId, undefined);
    const raw = readFileSync(rosterStorePath(agentDir), "utf8");
    assert.equal(raw.includes('"displayName"'), false, "the next save omits both legacy captions");
    assert.equal(raw.includes("roved"), false, "no proof marker is ever persisted");

    assert.equal(await quit(harness), 0);
    const afterQuit = rememberedSlots(loadedRoster(agentDir));
    assert.deepEqual(afterQuit[1], claudeEntry, "quitting before proof neither forgets nor falsely proves the id");
    assert.deepEqual(afterQuit[2], { ...codexEntry, nativeTargetId: "codex" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a remembered legacy worker target restores with its backend default, exactly resuming its conversation (#493)", async () => {
  const root = makeRoot("native-restore-legacy");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const wsA = join(root, "ws-a");
  const wsB = join(root, "ws-b");
  const wsC = join(root, "ws-c");
  for (const workspace of [wsA, wsB, wsC]) mkdirSync(workspace);
  const entries: RosterEntry[] = [
    // A Claude worker profile that no longer exists in any configuration.
    { slotId: "slot-legacy-claude", workspace: realpathSync(wsA), backend: "claude",
      nativeTargetId: "external:retired-worker", nativeConversationId: CLAUDE_UUID },
    // A default row stays a default row.
    { slotId: "slot-default-claude", workspace: realpathSync(wsB), backend: "claude",
      nativeTargetId: "claude", nativeConversationId: LATER_UUID },
    // A Codex worker profile id, likewise never offered by this host.
    { slotId: "slot-legacy-codex", workspace: realpathSync(wsC), backend: "codex",
      nativeTargetId: "external:builder", nativeConversationId: CODEX_UUID },
    // A bare prefix names no worker id at all: unmapped, refused, never defaulted.
    { slotId: "slot-bare-prefix", workspace: realpathSync(wsC), backend: "codex",
      nativeTargetId: "external:", nativeConversationId: CODEX_UUID },
  ];
  try {
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries, activeSlotId: "slot-legacy-codex" });
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    const manager = await readyWith(harness, () => undefined);

    assert.deepEqual(manager.createOptions.map((option) => [
      option.workspace, option.backend, option.nativeCliTarget, option.nativeResumeConversationId,
    ]), [
      [realpathSync(wsA), "claude", "claude", CLAUDE_UUID],
      [realpathSync(wsB), "claude", "claude", LATER_UUID],
      [realpathSync(wsC), "codex", "codex", CODEX_UUID],
    ], "legacy worker targets restore as base Claude/Codex in remembered order with the exact conversation and workspace");
    assert.deepEqual(manager.nativeLaunchRequests.map((request) => [request.backend, request.targetId, request.resumeConversationId]), [
      ["claude", "claude", CLAUDE_UUID],
      ["claude", "claude", LATER_UUID],
      ["codex", "codex", CODEX_UUID],
    ], "the launcher only ever sees a backend default target plus the exact resume intent");
    assert.equal(JSON.stringify(manager.nativeLaunchRequests).includes("external:"), false,
      "no worker profile identity reaches the launcher");
    assert.match(harness.sidebar?.items.find((item) => item.id === "roster-error:slot-bare-prefix")?.activity.join(" ") ?? "",
      /Codex launch target is no longer configured/, "an unmappable identity is refused, never started fresh");
    assert.equal(harness.sidebar?.activeMainOwnerID, "row-3", "the remembered active legacy slot is restored by its slot");
    assert.deepEqual(harness.sidebar?.items.find((item) => item.id === "row-1")?.label, "Claude");

    const slots = rememberedSlots(loadedRoster(agentDir));
    assert.deepEqual(slots.map((entry) => entry.slotId),
      ["slot-legacy-claude", "slot-default-claude", "slot-legacy-codex", "slot-bare-prefix"], "the remembered order is unchanged");
    assert.deepEqual(slots.map((entry) => entry.nativeConversationId), [CLAUDE_UUID, LATER_UUID, CODEX_UUID, CODEX_UUID],
      "every exact conversation id is kept");
    assert.deepEqual(slots.map((entry) => entry.nativeTargetId), ["claude", "claude", "codex", "external:"],
      "a restored row's normal observed identity records its backend default; an unrestored slot is untouched");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a restored row's identity updates and loss change only its conversation id; proved-then-exited stays an ordinary exit", async () => {
  const root = makeRoot("native-restore-identity");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const entry: RosterEntry = {
    slotId: "slot-claude", workspace: realpathSync(workspace), backend: "claude",
    nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID,
  };
  try {
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries: [entry] });
    const projections: StoredRoster[] = [];
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, {
      nativeCliHosting: restoreHosting(),
      openHostState: (options) => {
        const opened = openHostState(options);
        if (opened.status !== "opened") return opened;
        return { status: "opened", state: {
          ...opened.state,
          persist(roster) {
            projections.push(roster);
            return opened.state.persist(roster);
          },
        } };
      },
    });
    const manager = await readyWith(harness, () => undefined);
    assert.equal(manager.createCallCount, 1);

    assert.equal(manager.proveNativeConversation("row-1", LATER_UUID), false, "another id cannot stand in for the admitted one");
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir))[0], entry);
    assert.equal(manager.proveNativeConversation("row-1", CLAUDE_UUID), true);
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir))[0], entry, "proving the same id rewrites nothing");

    manager.nativeIdentity.get("row-1")!.caption = "Stale manager caption";
    assert.equal(manager.proveNativeConversation("row-1", LATER_UUID), true, "a later genuine conversation is followed");
    await nextTurn();
    const switched = { ...entry, nativeConversationId: LATER_UUID };
    assert.deepEqual(projections.at(-1)?.entries, [switched], "Main projects the exact identity, not the manager's caption");
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir))[0], switched,
      "only the conversation id changed; the slot, workspace, and target are untouched");
    assert.equal(harness.sidebar?.items.find((item) => item.id === "row-1")?.label, "Claude");

    manager.loseNativeConversation("row-1");
    await nextTurn();
    const { nativeConversationId: _lost, ...withoutId } = entry;
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir))[0], withoutId,
      "an explicit live loss withdraws the id instead of keeping a stale restart target");

    manager.exitRow("row-1");
    await nextTurn();
    const exited = harness.sidebar?.items.find((item) => item.id === "row-1");
    assert.equal(exited?.lifecycle, "exited", "a proved restore that later exits is an ordinary exited row");
    assert.equal(exited?.unavailable, undefined);
    assert.equal(await quit(harness), 0);

    // Nothing remembers a conversation now, so a later restart cannot guess one.
    const second = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    const secondManager = await readyWith(second, () => undefined);
    assert.equal(secondManager.createCallCount, 0, "no latest, fresh, or Pi substitute is started");
    const placeholder = second.sidebar?.items.find((item) => item.id === "roster-error:slot-claude");
    assert.equal(placeholder?.unavailable, true);
    assert.equal(placeholder?.label, "Claude");
    assert.match(placeholder?.activity.join(" ") ?? "", /no known conversation/);
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a native slot without a verifiable id, target, workspace, or native hosting stays unavailable and keeps its identity", async () => {
  const root = makeRoot("native-restore-refused");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const gone = join(root, "gone");
  mkdirSync(gone);
  const canonicalGone = realpathSync(gone);
  rmSync(gone, { recursive: true, force: true });
  const ws = realpathSync(workspace);
  const entries: RosterEntry[] = [
    { slotId: "slot-old", workspace: ws, backend: "claude", nativeTargetId: "claude" },
    { slotId: "slot-no-target", workspace: ws, backend: "claude", nativeConversationId: CLAUDE_UUID },
    // A well-formed id no host ever produced maps to no restorable target (#493).
    { slotId: "slot-unconfigured", workspace: ws, backend: "claude", nativeTargetId: "retired-target", nativeConversationId: CLAUDE_UUID },
    { slotId: "slot-other-backend", workspace: ws, backend: "codex", nativeTargetId: "claude", nativeConversationId: CODEX_UUID },
    { slotId: "slot-gone", workspace: canonicalGone, backend: "codex", nativeTargetId: "external:review-box", nativeConversationId: CODEX_UUID },
  ];
  try {
    writeLegacyRoster(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: entries.map((entry) => ({ ...entry, displayName: `Old caption for ${entry.slotId}` })),
    });
    const before = readFileSync(rosterStorePath(agentDir), "utf8");
    let catalogCalls = 0;
    const harness = createHarness(agentDir, async () => { catalogCalls += 1; return emptyCatalog(agentDir); }, {},
      { nativeCliHosting: restoreHosting() });
    const manager = await readyWith(harness, () => undefined);
    assert.equal(manager.createCallCount, 0, "nothing unverifiable is started, defaulted, or substituted");
    assert.equal(catalogCalls, 0, "a native-only roster reads no Pi history");
    const reason = (slotId: string): string =>
      harness.sidebar?.items.find((item) => item.id === `roster-error:${slotId}`)?.activity.join(" ") ?? "";
    assert.match(reason("slot-old"), /no known conversation/, "an older entry without a remembered id is never retrofitted");
    assert.match(reason("slot-no-target"), /no known launch target/);
    assert.match(reason("slot-unconfigured"), /launch target is no longer configured/);
    assert.match(reason("slot-other-backend"), /Codex launch target is no longer configured/,
      "a target configured only for another backend never authorizes this one");
    assert.match(reason("slot-gone"), /recorded workspace is unavailable/);
    assert.deepEqual(harness.sidebar?.items.map((item) => [item.id, item.label, item.unavailable]),
      entries.map((entry) => [`roster-error:${entry.slotId}`, sessionBackendDisplayLabel(entry.backend!), true]),
      "unavailable legacy slots display their provider labels in the original order");
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)), entries, "every remembered identity is kept for a later retry");
    assert.equal(await quit(harness), 0);

    const noHosting = createHarness(agentDir, async () => emptyCatalog(agentDir), {},
      { nativeCliHosting: () => { throw new Error("no native hosting here"); } });
    const noHostingManager = await readyWith(noHosting, () => undefined);
    assert.equal(noHostingManager.createCallCount, 0);
    assert.match(noHosting.sidebar?.items.find((item) => item.id === "roster-error:slot-unconfigured")?.activity.join(" ") ?? "",
      /This host cannot start Claude sessions/, "a host without native hosting never launches a remembered conversation");
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)), entries);
    assert.equal(await quit(noHosting), 0);
    assert.equal(readFileSync(rosterStorePath(agentDir), "utf8"), before, "a read alone does not rewrite legacy bytes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a resume refused before spawn or exited before proof is an unavailable real row that keeps its retry identity", async () => {
  const root = makeRoot("native-restore-unproved");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const ws = realpathSync(workspace);
  const entries: RosterEntry[] = [
    { slotId: "slot-a", workspace: ws, backend: "claude", nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID },
    { slotId: "slot-b", workspace: ws, backend: "codex", nativeTargetId: "external:review-box", nativeConversationId: CODEX_UUID },
    { slotId: "slot-c", workspace: ws, backend: "claude", nativeTargetId: "claude", nativeConversationId: LATER_UUID },
  ];
  try {
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries });
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    const manager = await readyWith(harness, (fake) => { fake.nextNativeLaunchRefused = true; });
    assert.equal(manager.createCallCount, 3);

    // Row 1: the launcher refused before any spawn. Row 2: the provider exited
    // before its own run proved the conversation. Row 3: an errored row whose
    // owned resources are still draining.
    manager.views[1] = { ...manager.views[1]!, label: "Previous row label" };
    manager.exitRow("row-2");
    const index = manager.views.findIndex((view) => view.id === "row-3");
    manager.views[index] = { ...manager.views[index]!, lifecycle: "error", hasLiveProcess: true, error: "draining" };
    manager.onChange?.("row-3");
    await nextTurn();

    const items = harness.sidebar?.items ?? [];
    const refused = items.find((item) => item.id === "row-1");
    assert.equal(refused?.unavailable, true, "a settled refusal before proof is unavailable");
    assert.equal(refused?.lifecycle, "error");
    assert.equal(refused?.label, "Claude");
    assert.deepEqual(refused?.activity, ["This Claude conversation could not be restored; it was not replaced"]);
    assert.equal(JSON.stringify(items).includes("raw provider detail"), false, "no raw launcher text is shown");
    const exitedEarly = items.find((item) => item.id === "row-2");
    assert.equal(exitedEarly?.unavailable, true, "an exit before proof is unavailable, not an ordinary exit");
    assert.equal(exitedEarly?.label, "Codex", "an unavailable row uses its provider label, not the manager's previous label");
    assert.deepEqual(exitedEarly?.activity, ["This Codex conversation could not be restored; it was not replaced"]);
    const draining = items.find((item) => item.id === "row-3");
    assert.equal(draining?.unavailable, undefined, "an errored row still owning a process keeps its existing presentation");
    assert.equal(draining?.hasLiveProcess, true);
    assert.equal(manager.closeExitedCalls, 0, "nothing is closed automatically");
    assert.equal(manager.views.length, 3, "no row is dropped");
    // The legacy slot-b target restored as base Codex (#493), so its normal
    // observed identity now records that default; every conversation id is kept for a retry.
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)),
      entries.map((entry) => (entry.slotId === "slot-b" ? { ...entry, nativeTargetId: "codex" } : entry)),
      "every retry identity is kept");

    // A deliberate Delete acts on the real row through the existing removal path.
    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> row-3
    harness.terminal.emitInput(UP); // -> row-2
    assert.equal(harness.sidebar?.selectedId, "row-2");
    harness.terminal.emitInput(DELETE);
    await nextTurn();
    assert.equal(manager.closeExitedCalls, 1);
    assert.deepEqual(manager.views.map((view) => view.id), ["row-1", "row-3"]);
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)).map((entry) => entry.slotId), ["slot-a", "slot-c"],
      "only the deliberately removed slot is forgotten");
    assert.equal(await quit(harness), 0);

    // The next restart tries the retained identities again.
    const second = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    const secondManager = await readyWith(second, () => undefined);
    assert.deepEqual(secondManager.createOptions.map((options) => options.nativeResumeConversationId), [CLAUDE_UUID, LATER_UUID]);
    assert.equal(await quit(second), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#912 Retry reopens the exact saved Claude conversation without moving or deleting its slot", async () => {
  const root = makeRoot("claude-restore-retry");
  const agentDir = join(root, "agent");
  const workspace = join(root, "ws");
  mkdirSync(agentDir);
  mkdirSync(workspace);
  const entry: RosterEntry = { slotId: "retry-slot", workspace: realpathSync(workspace), backend: "claude",
    nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID };
  let shutdown: (() => Promise<number>) | undefined;
  try {
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries: [entry] });
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    const manager = await readyWith(harness, (owner) => { owner.nextNativeLaunchRefused = true; });
    shutdown = () => quit(harness);
    assert.equal(harness.sidebar?.items.find((item) => item.id === "row-1")?.retryNativeRestore, true);
    harness.terminal.emitInput(UP); // New -> Saved
    harness.terminal.emitInput(UP); // Saved -> unavailable Claude
    assert.equal(harness.sidebar?.selectedId, "row-1");
    manager.nextNativeLaunchRefused = true;
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    await nextTurn();
    assert.equal(manager.createCallCount, 2);
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)), [entry], "a refused Retry keeps the exact original slot");
    assert.equal(harness.sidebar?.items.find((item) => item.id === "row-2")?.retryNativeRestore, true);
    for (let i = 0; i < 6 && String(harness.sidebar?.selectedId) !== "row-2"; i += 1) harness.terminal.emitInput(UP);
    assert.equal(harness.sidebar?.selectedId, "row-2");
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    assert.equal(manager.createCallCount, 3);
    assert.equal(manager.proveNativeConversation("row-3", CLAUDE_UUID), true);
    await nextTurn();
    assert.equal(harness.sidebar?.activeMainOwnerID, "row-3");
    assert.deepEqual(manager.createOptions.map((option) => [option.nativeResumeConversationId, option.workspace]),
      Array.from({ length: 3 }, () => [CLAUDE_UUID, realpathSync(workspace)]));
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)), [entry]);
    assert.equal(await quit(harness), 0);
    shutdown = undefined;
  } finally {
    await shutdown?.();
    rmSync(root, { recursive: true, force: true });
  }
});

async function claudeAutoRetryHost(t: TestContext, name: string, codexGate?: Promise<void>,
  firstAttempt: { refused: boolean; active?: true } = { refused: true }) {
  const root = makeRoot(name);
  const agentDir = join(root, "agent");
  const workspace = join(root, "ws");
  [agentDir, workspace].forEach((dir) => mkdirSync(dir));
  const entry: RosterEntry = { slotId: "auto-slot", workspace: realpathSync(workspace), backend: "claude",
    nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID };
  const codex: RosterEntry = { slotId: "codex-slot", workspace: realpathSync(workspace), backend: "codex",
    nativeTargetId: "codex", nativeConversationId: CODEX_UUID };
  writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries: codexGate === undefined ? [entry] : [entry, codex],
    ...(firstAttempt.active === true ? { activeSlotId: entry.slotId } : {}) });
  const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const manager = await readyWith(harness, (owner) => {
    owner.nextNativeLaunchRefused = firstAttempt.refused;
    if (codexGate !== undefined) [owner.gateCreateCall, owner.createGate] = [2, codexGate];
  });
  const step = async (ms: number, late = 0): Promise<void> => {
    clock += ms + late;
    t.mock.timers.tick(ms);
    for (let i = 0; i < 6; i += 1) await nextTurn();
  };
  const close = async (inspect?: () => void): Promise<void> => {
    t.mock.timers.reset();
    assert.equal(await quit(harness), 0);
    try { inspect?.(); } finally { rmSync(root, { recursive: true, force: true }); }
  };
  return { agentDir, entry, harness, manager, step, close, advance: (ms: number) => { clock += ms; } };
}

test("a startup Claude restore refused before spawn is retried automatically in its exact slot, and never after proof", async (t) => {
  const host = await claudeAutoRetryHost(t, "claude-auto-retry", undefined, { refused: true, active: true });
  const { manager, harness, step } = host;
  try {
    assert.equal(manager.createCallCount, 1, "the first attempt stays immediate");
    harness.terminal.emitInput(UP); // New -> Saved
    harness.terminal.emitInput(UP); // -> the refused Claude row
    assert.equal(harness.sidebar?.selectedId, "row-1");
    const focus = harness.sidebar?.focus;
    assert.equal(harness.sidebar?.activeMainOwnerID, "row-1", "the remembered active entry is the refused row");
    manager.nextNativeLaunchRefused = true;
    await step(4_999);
    assert.equal(manager.createCallCount, 1, "nothing is retried before the shared cadence");
    await step(1);
    assert.equal(manager.createCallCount, 2, "the refused slot is retried without a click");
    assert.equal(harness.sidebar?.selectedId, "row-2", "the highlight follows the in-slot replacement");
    assert.equal(harness.sidebar?.activeMainOwnerID, undefined, "the replacement is not activated");
    assert.equal(loadedRoster(host.agentDir).activeSlotId, host.entry.slotId, "the slot stays the remembered active entry");
    await step(5_000);
    assert.equal(manager.createCallCount, 3, "a second settled refusal is retried again");
    await step(5_000);
    assert.equal(manager.createCallCount, 3, "a live, still unproved attempt is never duplicated");
    assert.equal(manager.proveNativeConversation("row-3", CLAUDE_UUID), true);
    await step(5_000);
    assert.deepEqual(manager.list().map((view) => [view.id, view.lifecycle]), [["row-3", "alive"]],
      "each retry replaced the failed row in place");
    assert.deepEqual(manager.createOptions.map((option) => [option.nativeResumeConversationId, option.workspace,
      option.nativeCliTarget, option.claudeRestoreWait !== undefined]),
    [[CLAUDE_UUID, host.entry.workspace, "claude", true], ...Array.from({ length: 2 },
      () => [CLAUDE_UUID, host.entry.workspace, "claude", false])], "every attempt is the exact saved slot");
    assert.deepEqual(rememberedSlots(loadedRoster(host.agentDir)), [host.entry], "the slot is kept, not moved or duplicated");
    assert.equal(harness.sidebar?.selectedId, "row-3");
    assert.equal(harness.sidebar?.focus, focus, "an automatic retry changes no focus");
    assert.notEqual(harness.sidebar?.activeMainOwnerID, "row-3", "and activates nothing");
    manager.exitRow("row-3");
    for (let i = 0; i < 8; i += 1) await step(5_000);
    assert.equal(manager.createCallCount, 3, "a proved run that later exits is never retried automatically");
  } finally {
    await host.close();
  }
});

test("automatic Claude restore retries stop at the absolute restore-wait deadline", async (t) => {
  const host = await claudeAutoRetryHost(t, "claude-auto-retry-window");
  try {
    for (let i = 0; i < 12; i += 1) {
      host.manager.nextNativeLaunchRefused = true;
      await host.step(5_000);
    }
    assert.equal(host.manager.createCallCount, 9, "one immediate attempt and one retry per 5s inside the 45s window");
    assert.deepEqual(rememberedSlots(loadedRoster(host.agentDir)), [host.entry]);
    assert.equal(host.harness.sidebar?.items.find((item) => item.unavailable === true)?.retryNativeRestore, true,
      "the deliberate Retry remains offered afterwards");
  } finally {
    await host.close();
  }
  const late = await claudeAutoRetryHost(t, "claude-auto-retry-late");
  try {
    await late.step(5_000, 45_000);
    assert.equal(late.manager.createCallCount, 1, "a first callback delayed past the deadline admits nothing");
  } finally {
    await late.close();
  }
  for (const hook of ["list", "closeExited"] as const) {
    const slow = await claudeAutoRetryHost(t, `claude-auto-retry-slow-${hook}`);
    try {
      const [original, calls] = [slow.manager[hook].bind(slow.manager) as (id?: string) => never, { count: 0 }];
      Object.assign(slow.manager, { [hook]: (id?: string) => {
        if (++calls.count === (hook === "list" ? 2 : 1)) slow.advance(45_000);
        return original(id);
      } });
      await slow.step(5_000);
      assert.equal(slow.manager.createCallCount, 1, `a ${hook} that outlives the deadline launches nothing`);
      assert.equal(slow.harness.sidebar?.items.find((item) => item.unavailable === true)?.retryNativeRestore, true);
    } finally {
      await slow.close();
    }
  }
});

test("automatic Claude restore retry skips unconfirmed probe cleanup and a submitted Stop, and never waits for later rows", async (t) => {
  let release!: () => void;
  const gated = await claudeAutoRetryHost(t, "claude-auto-retry-gated",
    new Promise<void>((resolve) => { release = resolve; }), { refused: true, active: true });
  try {
    await gated.step(5_000);
    assert.deepEqual(gated.manager.createOptions.map((option) => option.backend), ["claude", "codex", "claude"],
      "the Claude slot is retried while the later Codex restore is still pending");
    release();
    await gated.step(0);
    assert.equal(gated.harness.sidebar?.activeMainOwnerID, undefined, "startup completion does not activate the replacement");
    assert.equal(loadedRoster(gated.agentDir).activeSlotId, gated.entry.slotId, "the slot stays remembered");
  } finally {
    release();
    await gated.close();
  }
  const cleanup = await claudeAutoRetryHost(t, "claude-auto-retry-cleanup");
  try {
    cleanup.manager.views[0] = { ...cleanup.manager.views[0]!, claudeRestoreProblem: "inventory-cleanup-unconfirmed" };
    cleanup.manager.onChange?.("row-1");
    await cleanup.step(5_000);
    assert.equal(cleanup.manager.createCallCount, 1, "an unconfirmed probe cleanup is never retried automatically");
    const row = cleanup.harness.sidebar?.items.find((item) => item.id === "row-1");
    assert.equal(row?.retryNativeRestore, true, "the deliberate Retry stays offered");
    assert.ok(row?.activity.some((line) => line.includes("background inventory is unavailable")), "with the existing message");
  } finally {
    await cleanup.close();
  }
  for (const idle of [false, true]) {
    const stopped = await claudeAutoRetryHost(t, `claude-auto-retry-stop-${idle}`, undefined, { refused: false });
    try {
      stopped.manager.stop = async () => { throw new Error("synthetic stop failure"); };
      if (idle) Object.assign(stopped.manager.views[0]!, { busy: false, pendingInput: false, backgroundTasks: 0, backgroundShells: 0 });
      stopped.manager.onChange?.("row-1");
      stopped.harness.terminal.emitInput(UP); // New -> Saved
      stopped.harness.terminal.emitInput(UP); // -> the live, unproved Claude row
      stopped.harness.terminal.emitInput(DELETE);
      await stopped.step(0); // a confirmation warning is drawn before it can be confirmed
      if (!idle) stopped.harness.terminal.emitInput(ENTER);
      for (let i = 0; i < 6; i += 1) await nextTurn();
      assert.notEqual(stopped.harness.sidebar?.focus, "confirm", "the Stop was submitted");
      stopped.manager.exitRow("row-1");
      for (let i = 0; i < 3; i += 1) await stopped.step(5_000);
      assert.equal(stopped.manager.createCallCount, 1, "a submitted Stop is never followed by an automatic restart");
    } finally {
      await stopped.close();
    }
  }
});

test("a deliberate activation during a slow native restore wins over the remembered active entry", async () => {
  const root = makeRoot("native-restore-fence");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const ws = realpathSync(workspace);
  try {
    writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [
        { slotId: "slot-a", workspace: ws, backend: "claude", nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID },
        { slotId: "slot-b", workspace: ws, backend: "codex", nativeTargetId: "external:review-box", nativeConversationId: CODEX_UUID },
      ],
      activeSlotId: "slot-b",
    });
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    await nextTurn();
    const manager = harness.manager;
    assert.ok(manager);
    let releaseCreate!: () => void;
    let enterCreate!: () => void;
    const entered = new Promise<void>((resolve) => { enterCreate = resolve; });
    manager.gateCreateCall = 2;
    manager.createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    manager.createGateEntered = enterCreate;
    harness.observer.settle(0);
    await entered;

    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the still-starting Codex row
    harness.terminal.emitInput(UP); // -> the restored Claude row
    assert.equal(harness.sidebar?.selectedId, "row-1");
    harness.terminal.emitInput(ENTER); // deliberate activation of Claude
    assert.equal(harness.sidebar?.activeMainOwnerID, "row-1");

    releaseCreate();
    await nextTurn();
    await nextTurn();
    assert.equal(harness.sidebar?.activeMainOwnerID, "row-1", "the late remembered active entry never overrides the user");
    assert.equal(manager.writes.length, 0, "activation alone sends nothing to the provider");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#953 two waiting Claude restores hold up neither the later Codex restore nor the roster, and each settles on its own row", async () => {
  const root = makeRoot("restore-wait");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const wsA = join(root, "ws-a");
  const wsB = join(root, "ws-b");
  const wsC = join(root, "ws-c");
  for (const workspace of [wsA, wsB, wsC]) mkdirSync(workspace);
  const entries: RosterEntry[] = [
    { slotId: "slot-claude-a", workspace: realpathSync(wsA), backend: "claude", nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID },
    { slotId: "slot-claude-b", workspace: realpathSync(wsB), backend: "claude", nativeTargetId: "claude", nativeConversationId: LATER_UUID },
    { slotId: "slot-codex", workspace: realpathSync(wsC), backend: "codex", nativeTargetId: "codex", nativeConversationId: CODEX_UUID },
  ];
  try {
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries, activeSlotId: "slot-claude-a" });
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    await nextTurn();
    const manager = harness.manager;
    assert.ok(manager);
    // Both Claude restorations are still awaiting their provider's fresh answer;
    // only the Codex row's create is allowed to finish.
    let release!: () => void;
    manager.gateCreateCalls = new Set([1, 2]);
    // Both fresh reads found the exact conversation still open interactively, so
    // both rows deliver their own waiting notice.
    manager.interactiveRestoreCalls = new Set([1, 2]);
    manager.createGate = new Promise<void>((resolve) => { release = resolve; });
    harness.observer.settle(0);
    for (let attempt = 0; attempt < 20 && manager.createOptions.length < 3; attempt += 1) await nextTurn();
    assert.equal(manager.createOptions.length, 3,
      "the later Codex restore is admitted while the Claude rows wait");

    const items = () => harness.sidebar?.items ?? [];
    assert.deepEqual(items().filter((item) => item.restoreWaiting === true).map((item) => item.id), ["row-1", "row-2"],
      "both exact Claude rows present themselves as waiting, in their remembered order");
    assert.deepEqual(manager.createOptions.map((option) => option.claudeRestoreWait !== undefined), [true, true, false],
      "only the automatic Claude restorations opt in; Codex carries no wait at all");
    for (const id of ["row-1", "row-2"]) {
      const item = items().find((candidate) => candidate.id === id);
      assert.equal(item?.lifecycle, "starting", `${id} stays its own managed starting row`);
      assert.equal(item?.unavailable, undefined, "waiting is never an unavailable placeholder");
      assert.equal(item?.retryNativeRestore, undefined, "a waiting row offers no Retry");
      assert.equal(item?.hasLiveProcess, false);
    }
    const codex = items().find((item) => item.id === "row-3");
    assert.equal(codex?.restoreWaiting, undefined, "the Codex row carries no waiting presentation");
    assert.equal(codex?.retryNativeRestore, undefined, "and no other affordance");
    assert.ok(codex?.lifecycle !== undefined, "the later Codex restore got its own launch while Claude waited");

    // The sidebar keeps working while a recheck is outstanding: the operator
    // walks the roster and reads the waiting card while the checks are still
    // running, and a waiting restoration never takes input ownership.
    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the restored Codex row
    harness.terminal.emitInput(UP); // -> the second waiting Claude row
    assert.equal(harness.sidebar?.selectedId, "row-2", "navigation never waits for a restore recheck");
    assert.equal(harness.sidebar?.focus, "sidebar", "a waiting restoration never steals input ownership");
    const drawn = harness.sidebar === undefined ? [] : drawnRoster(harness.sidebar);
    assert.ok(drawn.some((line) => line.includes("waiting to restore")),
      `the highlighted row shows its own waiting card: ${drawn.join("|")}`);

    // The fresh answer arrives: each waiting row settles on its own, in place.
    release();
    for (let attempt = 0; attempt < 20 && items().some((item) => item.restoreWaiting === true); attempt += 1) await nextTurn();
    assert.deepEqual(items().map((item) => [item.id, item.restoreWaiting === true]),
      [["row-1", false], ["row-2", false], ["row-3", false]],
      "each row clears its own waiting presentation when its own launch settles");
    assert.deepEqual(items().map((item) => item.id), ["row-1", "row-2", "row-3"], "no row moved, replaced, or reordered");
    assert.deepEqual(items().map((item) => item.lifecycle), ["alive", "alive", "alive"],
      "the Codex row is untouched by the Claude rows settling");
    assert.equal(harness.sidebar?.selectedId, "row-2", "settling never moves the operator's cursor");
    assert.equal(manager.writes.length, 0, "no input is ever replayed into a restored conversation");

    assert.equal(await quit(harness), 0, "Quit settles a host with outstanding restore waits");
    const slots = rememberedSlots(loadedRoster(agentDir));
    assert.deepEqual(slots.map((entry) => entry.slotId), ["slot-claude-a", "slot-claude-b", "slot-codex"],
      "the remembered order survives a waited-on restore");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#953 config backoff yields the roster without an interactive-wait or error card", async () => {
  const root = makeRoot("restore-config-backoff");
  const agentDir = join(root, "agent");
  const workspace = join(root, "ws");
  [agentDir, workspace].forEach((dir) => mkdirSync(dir));
  writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries: [
    { slotId: "config-slot", workspace: realpathSync(workspace), backend: "claude", nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID },
    { slotId: "later-slot", workspace: realpathSync(workspace), backend: "codex", nativeTargetId: "codex", nativeConversationId: CODEX_UUID },
  ] });
  const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
  let release = (): void => undefined;
  try {
    await nextTurn();
    const manager = harness.manager;
    assert.ok(manager);
    manager.gateCreateCall = 1;
    manager.createGate = new Promise<void>((resolve) => { release = resolve; });
    manager.configBackoffCalls = new Set([1]);
    harness.observer.settle(0);
    for (let i = 0; i < 20 && manager.createOptions.length < 2; i++) await nextTurn();
    assert.equal(manager.createOptions.length, 2, "Codex starts while the Claude config check is pending");
    const card = harness.sidebar?.items.find((item) => item.id === "row-1");
    assert.equal(card?.lifecycle, "starting");
    assert.equal(card.restoreWaiting, undefined);
    assert.equal(card.unavailable, undefined);
    assert.equal(card.retryNativeRestore, undefined);
  } finally {
    release();
    try { assert.equal(await quit(harness), 0); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("#953 an expired restore wait keeps its saved row, says so, and leaves exactly one wait-free deliberate Retry", async () => {
  const root = makeRoot("restore-wait-expired");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const workspace = join(root, "ws");
  mkdirSync(workspace);
  const entry: RosterEntry = { slotId: "wait-slot", workspace: realpathSync(workspace), backend: "claude",
    nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID };
  try {
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries: [entry] });
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    await nextTurn();
    const manager = harness.manager;
    assert.ok(manager);
    let release!: () => void;
    manager.gateCreateCall = 1;
    // Only THIS create's fresh read found the conversation still open, so only
    // this row delivers a waiting notice.
    manager.interactiveRestoreCalls = new Set([1]);
    manager.createGate = new Promise<void>((resolve) => { release = resolve; });
    harness.observer.settle(0);
    const items = () => harness.sidebar?.items ?? [];
    for (let attempt = 0; attempt < 20 && items().every((item) => item.restoreWaiting !== true); attempt += 1) await nextTurn();
    const waiting = items().find((item) => item.id === "row-1");
    assert.equal(waiting?.restoreWaiting, true, "the restoration waits on its own row");
    assert.equal(manager.restoreWaitNotices, 1, "the notice came from the scripted interactive answer, not from the opt-in alone");
    assert.equal(waiting?.retryNativeRestore, undefined, "a waiting row offers no Retry");

    // The row's bound arrives with Claude still reporting the conversation open:
    // the launcher's typed refusal settles on THIS row.
    manager.nextRestoreWaitExpired = true;
    release();
    for (let attempt = 0; attempt < 20 && items().every((item) => item.restoreWaiting === true); attempt += 1) await nextTurn();
    const expired = items().find((item) => item.id === "row-1");
    assert.equal(expired?.restoreWaiting, undefined, "a settled row never still claims to be waiting");
    assert.equal(expired?.unavailable, true, "the row became the bounded unavailable restore placeholder");
    assert.equal(expired?.retryNativeRestore, true, "the SAME row, with its saved identity, offers a deliberate Retry");
    assert.ok(expired !== undefined && expired.activity.some((line) => line.includes("Claude still reports this conversation open")),
      `the row says why nothing started: ${JSON.stringify(expired?.activity)}`);
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)), [entry], "the expiry kept the exact slot, workspace, target, and conversation");
    assert.deepEqual(manager.createOptions.map((option) => option.nativeResumeConversationId), [CLAUDE_UUID],
      "the automatic attempt was the exact remembered conversation");

    // The operator's deliberate Retry: one attempt of the same conversation, and
    // it never re-enters the automatic wait.
    harness.terminal.emitInput(UP); // New session -> Saved conversations
    harness.terminal.emitInput(UP); // -> the expired Claude row
    assert.equal(harness.sidebar?.selectedId, "row-1");
    const drawn = harness.sidebar === undefined ? [] : drawnRoster(harness.sidebar);
    assert.ok(drawn.some((line) => line.includes("Retry (enter to retry)")),
      `the expired row offers Retry: ${drawn.join("|")}`);
    harness.terminal.emitInput(ENTER);
    for (let attempt = 0; attempt < 20 && manager.createOptions.length < 2; attempt += 1) await nextTurn();
    await nextTurn();
    assert.equal(manager.createCallCount, 2, "one deliberate Retry, never a second automatic attempt");
    assert.deepEqual(manager.createOptions.map((option) => option.nativeResumeConversationId), [CLAUDE_UUID, CLAUDE_UUID],
      "the Retry reopens the same exact saved conversation");
    assert.equal(manager.createOptions[1]?.claudeRestoreWait, undefined,
      "a deliberate Retry never opts into the automatic wait");
    assert.equal(manager.restoreWaitNotices, 1, "and it delivered no second waiting notice");
    assert.equal(await quit(harness), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#953 Quit cancels an outstanding restore wait and the late answer starts nothing", async () => {
  const root = makeRoot("restore-wait-quit");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const wsA = join(root, "ws-a");
  mkdirSync(wsA);
  try {
    writeRosterStore(agentDir, {
      version: ROSTER_STORE_VERSION,
      entries: [{ slotId: "slot-claude", workspace: realpathSync(wsA), backend: "claude", nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID }],
    });
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    await nextTurn();
    const manager = harness.manager;
    assert.ok(manager);
    let answered = false;
    let releaseGate!: () => void;
    manager.gateCreateCall = 1;
    manager.interactiveRestoreCalls = new Set([1]);
    // The held launch answers only while Quit is already running: an answer that
    // arrives for a row whose wait was cancelled must never become a spawn.
    manager.createGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    void manager.createGate.then(() => { answered = true; });
    harness.observer.settle(0);
    for (let attempt = 0; attempt < 20 && (harness.sidebar?.items ?? []).every((item) => item.restoreWaiting !== true); attempt += 1) {
      await nextTurn();
    }
    assert.equal(harness.sidebar?.items?.find((item) => item.id === "row-1")?.restoreWaiting, true,
      "the row is waiting when Quit begins");

    setTimeout(() => { releaseGate(); }, 10);
    assert.equal(await quit(harness), 0, "Quit completes despite the outstanding provider answer");
    const rowsAfterQuit = manager.list().length;
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    assert.equal(answered, true, "the provider did answer while the host was closing");
    assert.equal(manager.list().length, rowsAfterQuit, "a late answer creates no row and revives none");
    assert.equal(manager.writes.length, 0, "and it sends nothing to any provider");
    assert.equal(await harness.result, 0, "the host still exits cleanly");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The last verified Claude title of one exact saved slot is a private local
// presentation fallback: remembered only beside that slot's exact conversation
// UUID, shown again after a cold restart once the restored run proves that same
// conversation, superseded by a fresh verified title, and never inherited by
// another slot or conversation.
// ---------------------------------------------------------------------------

function itemLabel(harness: Harness, id: string): string | undefined {
  return harness.sidebar?.items.find((item) => item.id === id)?.label;
}

test("the last verified Claude title of an exact saved slot returns on restart without a callback, and a newer one replaces it", async () => {
  const root = makeRoot("claude-title-restart");
  const agentDir = join(root, "agent");
  const workspace = join(root, "ws");
  [agentDir, workspace].forEach((dir) => mkdirSync(dir));
  const ws = realpathSync(workspace);
  const titled: RosterEntry = { slotId: "titled", workspace: ws, backend: "claude", nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID };
  const sameConversation: RosterEntry = { ...titled, slotId: "same-conversation" };
  const other: RosterEntry = { ...titled, slotId: "other", nativeConversationId: LATER_UUID };
  const codex: RosterEntry = { slotId: "codex", workspace: ws, backend: "codex", nativeTargetId: "codex", nativeConversationId: CODEX_UUID };
  const entries = [titled, sameConversation, other, codex];
  const proved: readonly (readonly [string, string])[] = [["row-1", CLAUDE_UUID], ["row-2", CLAUDE_UUID], ["row-3", LATER_UUID], ["row-4", CODEX_UUID]];
  const start = async (): Promise<[Harness, FakeManager]> => {
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting() });
    const manager = await readyWith(harness, () => undefined);
    assert.equal(manager.createCallCount, entries.length);
    return [harness, manager];
  };
  let shutdown: (() => Promise<number>) | undefined;
  try {
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries });
    // Run 1: a pre-existing roster with no title loads and stays unchanged.
    const [first, firstManager] = await start();
    shutdown = () => quit(first);
    for (const [row, uuid] of proved) assert.equal(firstManager.proveNativeConversation(row, uuid), true);
    await nextTurn();
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)), entries, "an untitled roster is republished unchanged");
    assert.equal(itemLabel(first, "row-1"), "Claude");
    assert.equal(firstManager.setVerifiedClaudeTitle("row-1", "Fix the build"), true);
    await nextTurn();
    assert.equal(itemLabel(first, "row-1"), "Fix the build");
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)), [{ ...titled, claudeTitle: "Fix the build" }, sameConversation, other, codex],
      "only the exact verified slot remembers a title, beside its own conversation UUID");
    // A startup or Stop reset (or a nameless sample) withdraws the live title only.
    assert.equal(firstManager.setVerifiedClaudeTitle("row-1", null), true);
    await nextTurn();
    assert.equal(itemLabel(first, "row-1"), "Fix the build", "the same proved conversation keeps its last verified title");
    assert.equal(rememberedSlots(loadedRoster(agentDir))[0]?.claudeTitle, "Fix the build", "a missing sample erases nothing");
    assert.equal(await quit(first), 0);
    shutdown = undefined;

    // Run 2: a cold restart with no title callback at all.
    const [second, secondManager] = await start();
    shutdown = () => quit(second);
    assert.equal(itemLabel(second, "row-1"), "Claude", "an unproved restoring row shows no remembered title");
    assert.equal(JSON.stringify(secondManager.createOptions).includes("Fix the build"), false, "the title is never a launch input");
    assert.equal(JSON.stringify(secondManager.nativeLaunchRequests).includes("Fix the build"), false);
    for (const [row, uuid] of proved) assert.equal(secondManager.proveNativeConversation(row, uuid), true);
    await nextTurn();
    assert.equal(itemLabel(second, "row-1"), "Fix the build", "the exact proved slot shows its remembered title");
    assert.equal(itemLabel(second, "row-2"), "Claude", "another slot of the same conversation inherits nothing");
    assert.equal(itemLabel(second, "row-3"), "Claude", "another conversation inherits nothing");
    assert.equal(itemLabel(second, "row-4"), "Codex", "other providers are unchanged");
    // A fresh verified title equal to the provider label still wins over the fallback.
    assert.equal(secondManager.setVerifiedClaudeTitle("row-1", "Claude"), true);
    await nextTurn();
    assert.equal(itemLabel(second, "row-1"), "Claude", "a fresh `Claude` title supersedes the remembered one");
    assert.equal(rememberedSlots(loadedRoster(agentDir))[0]?.claudeTitle, "Claude");
    assert.equal(secondManager.setVerifiedClaudeTitle("row-1", "Ship it"), true);
    await nextTurn();
    assert.equal(itemLabel(second, "row-1"), "Ship it", "a fresh verified title takes precedence");
    assert.equal(rememberedSlots(loadedRoster(agentDir))[0]?.claudeTitle, "Ship it", "and replaces the remembered one");
    assert.equal(await quit(second), 0);
    shutdown = undefined;

    // Run 3: the newer title returns; a conversation change forgets it for good.
    const [third, thirdManager] = await start();
    shutdown = () => quit(third);
    for (const [row, uuid] of proved) assert.equal(thirdManager.proveNativeConversation(row, uuid), true);
    await nextTurn();
    assert.equal(itemLabel(third, "row-1"), "Ship it");
    assert.equal(thirdManager.proveNativeConversation("row-1", CODEX_UUID), true, "an in-session /resume of another conversation");
    await nextTurn();
    assert.equal(itemLabel(third, "row-1"), "Claude", "a changed conversation never reuses the title");
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir))[0], { ...titled, nativeConversationId: CODEX_UUID });
    assert.equal(await quit(third), 0);
    shutdown = undefined;
  } finally {
    await shutdown?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("#982 a paired sidebar shows an exact restored Claude title without selecting the row", async (t) => {
  const root = makeRoot("remote-claude-title");
  const close: (() => Promise<number>)[] = [];
  t.after(async () => {
    try {
      const settled = await Promise.allSettled(close.map((finish) => finish()));
      assert.deepEqual(settled, close.map(() => ({ status: "fulfilled", value: 0 })));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const ws = join(root, "ws");
  mkdirSync(ws);
  const title = "Synthetic restored title";
  const entry: RosterEntry = { slotId: "shared-slot", workspace: ws, backend: "claude",
    nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID };
  const other: RosterEntry = { ...entry, slotId: "different-conversation", nativeConversationId: LATER_UUID };
  const viewers: { readonly hostId: string; readonly snapshot: OwningHostInventorySnapshot }[] = [];
  const actions: string[] = [];
  const sidebar = new SidebarController({ initialVisible: true, onAction: ({ type }) => actions.push(type) });
  const coordinator = new FakePeerCoordinator();
  const project = (snapshot: OwningHostInventorySnapshot): RemoteSessionMetadata[] => snapshot.rows.map((row) => {
    const wire = JSON.stringify(toRemoteSessionMetadata(row, { backend: true, rosterSlotId: true }));
    assert.doesNotMatch(wire, /claudeTitle|nativeConversationId|claudeAttachLaunchId/);
    assert.ok(!wire.includes(CLAUDE_UUID) && !wire.includes(LATER_UUID));
    const received = parseRemoteSessionMetadata(JSON.parse(wire));
    assert.ok(received, "the existing wire row shape still decodes");
    return received;
  });
  function publish(hostId: string, snapshot: OwningHostInventorySnapshot): void {
    const index = viewers.findIndex((owner) => owner.hostId === hostId);
    if (index < 0) viewers.push({ hostId, snapshot });
    else viewers[index] = { hostId, snapshot };
    coordinator.publish(viewers.map((owner) => peerHost({
      id: owner.hostId, hostRunId: owner.snapshot.hostRunId, rows: project(owner.snapshot),
    })));
    sidebar.setPeerUiSnapshot(coordinator.read());
  }
  async function start(hostId: string, entries: RosterEntry[]) {
    const agentDir = join(root, hostId);
    mkdirSync(agentDir);
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries });
    let service: OwningHostService | undefined;
    const harness = createHarness(agentDir, () => emptyCatalog(agentDir), {}, {
      nativeCliHosting: restoreHosting(),
      createOwningHostService: (dependencies) => (service = createLocalOwningHostService(dependencies)),
    });
    let unsubscribe: (() => void) | undefined;
    close.push(() => {
      unsubscribe?.();
      return quit(harness);
    });
    const manager = await readyWith(harness, () => undefined);
    assert.ok(service);
    const watch = service.watchInventory((snapshot) => { if (snapshot !== undefined) publish(hostId, snapshot); });
    assert.ok(watch);
    unsubscribe = () => watch.unsubscribe();
    publish(hostId, watch.snapshot);
    return { harness, manager, service, first: watch.snapshot };
  }
  const owner = await start("owner-a", [{ ...entry, claudeTitle: title }, other]);
  const peer = await start("owner-b", [entry]); // Same runtime row, saved slot and UUID, different owner.
  const displayState = () => ({ focus: sidebar.focus, selected: sidebar.selectedId, active: sidebar.activeMainOwnerKey });
  const before = displayState();
  assert.equal(owner.manager.proveNativeConversation("row-1", LATER_UUID), false, "foreign proof cannot admit the restore");
  assert.equal(peer.manager.proveNativeConversation("row-1", CLAUDE_UUID), true);
  assert.equal(owner.manager.proveNativeConversation("row-2", LATER_UUID), true);
  assert.deepEqual(coordinator.read().hosts?.map((host) => host.roster.rows?.map((row) => row.label)),
    [["Claude", "Claude"], ["Claude"]], "unproved restore and proved conversations without a remembered title use the default");
  assert.ok(drawnRoster(sidebar).some((line) => line.trimEnd() === "Claude"));
  assert.ok(!drawnRoster(sidebar).some((line) => line.includes(title)));

  assert.equal(owner.manager.proveNativeConversation("row-1", CLAUDE_UUID), true);
  assert.equal(itemLabel(owner.harness, "row-1"), title, "the owner already restored its cached title without a live title sample");
  assert.equal(owner.manager.list().find((row) => row.id === "row-1")?.label, "Claude", "the manager still has only the live default");
  assert.ok(viewers[0]!.snapshot.revision > owner.first.revision, "the owner published a newer inventory on proof");
  assert.deepEqual(coordinator.read().hosts?.map((host) => host.roster.rows?.map((row) => row.label)),
    [[title, "Claude"], ["Claude"]], "the outgoing proof update carries the label only for the exact owner and conversation");
  assert.equal(drawnRoster(sidebar).filter((line) => line.includes(title)).length, 1, "the passive viewer draws that title once");
  assert.deepEqual(displayState(), before);
  assert.deepEqual(actions, [], "no viewer key, selection, content action or activation produced the title");
  const late = owner.service.watchInventory(() => undefined);
  assert.ok(late);
  try {
    assert.equal(project(late.snapshot)[0]?.label, title, "a subscription opened after proof gets the title on its initial snapshot");
  } finally {
    late.unsubscribe();
  }

  assert.equal(owner.manager.proveNativeConversation("row-1", LATER_UUID), true, "the same row has now rebound to a different conversation");
  assert.equal(coordinator.read().hosts?.[0]?.roster.rows?.[0]?.label, "Claude", "the first publication on rebind cannot carry the old title");
  assert.ok(!drawnRoster(sidebar).some((line) => line.includes(title)));
});

test("a remembered Claude title survives a refused restore and returns on the Retry that proves the same conversation", async () => {
  const root = makeRoot("claude-title-retry");
  const agentDir = join(root, "agent");
  const workspace = join(root, "ws");
  [agentDir, workspace].forEach((dir) => mkdirSync(dir));
  const entry: RosterEntry = { slotId: "retry-slot", workspace: realpathSync(workspace), backend: "claude",
    nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID, claudeTitle: "Fix the build" };
  let shutdown: (() => Promise<number>) | undefined;
  try {
    writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries: [entry] });
    const harness = createHarness(agentDir, async () => emptyCatalog(agentDir), {}, { nativeCliHosting: restoreHosting(),
      createTerminalDiagnosticsLog: (opts) => new TerminalDiagnosticsLog(opts) });
    const manager = await readyWith(harness, (owner) => { owner.nextNativeLaunchRefused = true; });
    shutdown = () => quit(harness);
    const refused = harness.sidebar?.items.find((item) => item.id === "row-1");
    assert.equal(refused?.unavailable, true);
    assert.equal(refused?.label, "Claude", "an unproved restore shows no remembered title");
    assert.equal(refused?.retryNativeRestore, true);
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)), [entry], "a refused restore keeps the remembered title");
    harness.terminal.emitInput(UP); // New -> Saved
    harness.terminal.emitInput(UP); // Saved -> unavailable Claude
    assert.equal(harness.sidebar?.selectedId, "row-1");
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    await nextTurn();
    assert.equal(manager.createCallCount, 2);
    assert.equal(manager.createOptions[1]?.nativeResumeConversationId, CLAUDE_UUID);
    assert.equal(manager.proveNativeConversation("row-2", CLAUDE_UUID), true);
    await nextTurn();
    assert.equal(itemLabel(harness, "row-2"), "Fix the build", "the Retry row shows the title once it proves the same conversation");
    assert.deepEqual(rememberedSlots(loadedRoster(agentDir)), [entry]);
    assert.equal(JSON.stringify(manager.createOptions).includes("Fix the build"), false, "the title is never a launch input");
    // The log file exists only once this run records something, so give the privacy
    // check a real record of the ordinary kind: one bounded xterm-log line on the
    // retried row, with no warning-relevant level.
    const emitDiagnostic = manager.options.onTerminalDiagnostic;
    assert.ok(emitDiagnostic !== undefined, "the host wires terminal diagnostics to its log");
    emitDiagnostic("row-2", {
      records: [{
        time: new Date(0).toISOString(), level: "trace", category: "xterm-log", messageId: "parsing-data",
        suppressedBefore: 0, originatingStack: "not-captured",
      }],
      suppressed: 0, warningCount: 0,
    });
    for (let i = 0; i < 4; i += 1) await nextTurn();
    assert.equal(await quit(harness), 0);
    shutdown = undefined;
    const logged = readFileSync(TerminalDiagnosticsLog.pathFor(agentDir), "utf8");
    assert.ok(logged.includes('"instance":"row-2"') && logged.includes('"messageId":"parsing-data"'),
      "this run's own ordinary diagnostic is in the log the privacy check reads");
    assert.equal(logged.includes("Fix the build"), false,
      "the private title never enters diagnostic text");
  } finally {
    await shutdown?.();
    rmSync(root, { recursive: true, force: true });
  }
});

// --- #922: exact-slot recovery is one path for every backend. ---

const PI_ID = "conv-ws";

interface RecoveryHost {
  readonly agentDir: string;
  readonly workspace: string;
  readonly harness: Harness;
  readonly manager: FakeManager;
  readonly service: OwningHostService;
  readonly coordinator: PeerCoordinatorOptions;
  /** Saved conversations the native listing reports; `undefined` makes it fail. */
  readonly saved: { ids: readonly string[] | undefined; reads: number };
  step(ms: number): Promise<void>;
  settle(): Promise<void>;
  recover(rowId: string, authorized?: () => boolean): Promise<unknown>;
  slots(): RosterEntry[];
  select(id: string): void;
  close(): Promise<void>;
}

async function recoveryHost(t: TestContext, name: string, setup: {
  readonly entries: (workspace: string) => readonly RosterEntry[];
  readonly saved?: readonly string[] | null;
  readonly prepare?: (manager: FakeManager) => void;
}): Promise<RecoveryHost> {
  const root = makeRoot(name);
  const agentDir = join(root, "agent");
  const workspacePath = join(root, "ws");
  [agentDir, workspacePath].forEach((dir) => mkdirSync(dir));
  const workspace = realpathSync(workspacePath);
  writeSavedConversation(agentDir, PI_ID, workspace);
  writeRosterStore(agentDir, { version: ROSTER_STORE_VERSION, entries: [...setup.entries(workspace)] });
  const saved = { ids: setup.saved === null ? undefined : setup.saved ?? [PI_ID], reads: 0 };
  const peer = new FakePeerCoordinator();
  let service: OwningHostService | undefined;
  const harness = createHarness(agentDir, async () => {
    saved.reads += 1;
    if (saved.ids === undefined) throw new Error("synthetic listing failure");
    return catalogFor(agentDir, saved.ids.map((id) => ({ id, cwd: workspace })));
  }, {}, {
    nativeCliHosting: restoreHosting(),
    createPeerCoordinator: (peerOptions) => { peer.options = peerOptions; return peer; },
    createOwningHostService: (dependencies) => { service = createLocalOwningHostService(dependencies); return service; },
  });
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const manager = await readyWith(harness, setup.prepare ?? (() => undefined));
  const settle = async (): Promise<void> => { for (let i = 0; i < 12; i += 1) await nextTurn(); };
  await settle();
  assert.ok(service && peer.options);
  const owner = service;
  const coordinator = peer.options;
  return {
    agentDir, workspace, harness, manager, service: owner, coordinator, saved, settle,
    step: async (ms) => { clock += ms; t.mock.timers.tick(ms); await settle(); },
    recover: (rowId, authorized = () => true) => coordinator.recoverOwnedSession!(
      { hostRunId: owner.readInventorySnapshot()!.hostRunId, rowId }, authorized),
    slots: () => rememberedSlots(loadedRoster(agentDir)),
    select: (id) => {
      if (harness.sidebar?.focus === "main") harness.terminal.emitInput(ALT_LEFT);
      for (let i = 0; i < 12 && harness.sidebar?.selectedId !== id; i += 1) harness.terminal.emitInput(UP);
      assert.equal(harness.sidebar?.selectedId, id);
    },
    close: async () => {
      t.mock.timers.reset();
      try { assert.equal(await quit(harness), 0); } finally { rmSync(root, { recursive: true, force: true }); }
    },
  };
}

const piEntry = (workspace: string): RosterEntry =>
  ({ slotId: "pi-slot", sessionId: PI_ID, workspace, persistence: "saved", name: `Name ${PI_ID}` });
const codexEntry = (workspace: string): RosterEntry =>
  ({ slotId: "codex-slot", workspace, backend: "codex", nativeTargetId: "codex", nativeConversationId: CODEX_UUID });

function recoveryFacts(host: RecoveryHost): unknown[] {
  const snapshot = host.service.readInventorySnapshot()!;
  return [...snapshot.rows, ...snapshot.unavailableRows ?? []].map((row) => [row.id, row.rosterSlotId, row.recovery]);
}

test("#922 Pi left with Ctrl+D stays stopped, is never restarted automatically, and Resume reopens the exact conversation in its slot", async (t) => {
  const host = await recoveryHost(t, "pi-ctrl-d", { entries: (ws) => [piEntry(ws), codexEntry(ws)] });
  const { manager, harness } = host;
  try {
    assert.deepEqual(recoveryFacts(host).map((fact) => (fact as unknown[])[2]), [undefined, undefined], "a live row offers nothing");
    manager.exitRow("row-1");
    const creates = manager.createCallCount;
    for (let i = 0; i < 12; i += 1) await host.step(5_000);
    assert.equal(manager.createCallCount, creates, "a proved session that exits is never restarted by itself");
    const item = harness.sidebar?.items.find((entry) => entry.id === "row-1");
    assert.equal(item?.lifecycle, "exited");
    assert.equal(item?.unavailable, undefined, "a stopped session is not an error");
    assert.equal(item?.retryNativeRestore, true);
    assert.ok(drawnSidebar(harness.sidebar!).includes("Resume (enter to resume)"));
    assert.deepEqual(recoveryFacts(host)[0], ["row-1", "pi-slot", "resume"]);
    host.select("row-1");
    await nextTurn();
    harness.terminal.emitInput(ENTER);
    await host.settle();
    assert.equal(manager.createCallCount, creates + 1);
    assert.equal(manager.createOptions.at(-1)?.savedSession?.sessionId, PI_ID, "the exact branded admission, never a fresh session");
    assert.deepEqual(manager.views.map((view) => view.id), ["row-2", "row-3"], "the old row is replaced, not duplicated");
    assert.deepEqual(host.slots().map((entry) => [entry.slotId, entry.sessionId]),
      [["pi-slot", PI_ID], ["codex-slot", undefined]], "same slot, same position");
    assert.equal(harness.sidebar?.activeMainOwnerID, "row-3", "a deliberate Resume opens the session");
  } finally {
    await host.close();
  }
});

test("#922 a refused Resume keeps the stopped Pi row, its identity, and a truthful reason", async (t) => {
  const host = await recoveryHost(t, "pi-missing", { entries: (ws) => [piEntry(ws)] });
  const { manager, harness } = host;
  try {
    manager.exitRow("row-1");
    await host.settle();
    host.saved.ids = [];
    host.select("row-1");
    await nextTurn();
    harness.terminal.emitInput(ENTER);
    await host.settle();
    assert.equal(manager.createCallCount, 1, "nothing is started in its place");
    assert.deepEqual(manager.views.map((view) => view.id), ["row-1"]);
    assert.equal(host.slots()[0]?.sessionId, PI_ID);
    const item = harness.sidebar?.items[0];
    assert.equal(item?.retryNativeRestore, true, "the action stays offered");
    assert.deepEqual(item?.activity, ["This conversation is no longer saved to disk; it was not restarted"]);
    assert.equal(host.service.readInventorySnapshot()?.rows[0]?.recoveryReason,
      "This conversation is no longer saved to disk; it was not restarted");
  } finally {
    await host.close();
  }
});

test("#922 a Pi restore refused at startup is a retried placeholder that holds up no other row and takes no focus", async (t) => {
  const host = await recoveryHost(t, "pi-auto", { entries: (ws) => [piEntry(ws), codexEntry(ws)], saved: null });
  const { manager, harness } = host;
  try {
    assert.deepEqual(manager.createOptions.map((option) => option.backend), ["codex"], "the later row starts immediately");
    assert.deepEqual(recoveryFacts(host).at(-1), ["roster-error:pi-slot", "pi-slot", "retry"]);
    const focus = [harness.sidebar?.focus, harness.sidebar?.activeMainOwnerID];
    await host.step(5_000);
    assert.equal(host.saved.reads, 2, "the refused slot is attempted again");
    assert.equal(manager.createCallCount, 1);
    host.saved.ids = [PI_ID];
    await host.step(5_000);
    assert.equal(manager.createOptions.at(-1)?.savedSession?.sessionId, PI_ID);
    assert.equal(manager.createCallCount, 2);
    assert.deepEqual(harness.sidebar?.items.map((item) => item.id), ["row-2", "row-1"], "the slot keeps its position");
    assert.deepEqual([harness.sidebar?.focus, harness.sidebar?.activeMainOwnerID], focus);
    for (let i = 0; i < 9; i += 1) await host.step(5_000);
    assert.equal(manager.createCallCount, 2, "a proved session ends the automatic attempts");
    assert.equal(host.service.readInventorySnapshot()?.unavailableRows, undefined);
  } finally {
    await host.close();
  }
});

test("#922 automatic Pi attempts stop at the shared deadline and leave Retry", async (t) => {
  const host = await recoveryHost(t, "pi-deadline", { entries: (ws) => [piEntry(ws)], saved: null });
  try {
    for (let i = 0; i < 14; i += 1) await host.step(5_000);
    assert.equal(host.saved.reads, 9, "one startup read and eight rechecks inside 45 seconds");
    assert.deepEqual(recoveryFacts(host), [["roster-error:pi-slot", "pi-slot", "retry"]]);
    host.saved.ids = [PI_ID];
    host.select("roster-error:pi-slot");
    await nextTurn();
    host.harness.terminal.emitInput(ENTER);
    await host.settle();
    assert.equal(host.manager.createOptions.at(-1)?.savedSession?.sessionId, PI_ID);
    assert.deepEqual(host.slots().map((entry) => entry.slotId), ["pi-slot"]);
  } finally {
    await host.close();
  }
});

for (const typed of [false, true]) {
  test(`#922 a restored Pi that exits before reporting its session ${typed ? "after someone typed waits for Retry" : "is retried automatically"}`, async (t) => {
    const host = await recoveryHost(t, `pi-early-${typed}`, {
      entries: (ws) => [piEntry(ws)],
      prepare: (manager) => {
        manager.neverReportsIdentity = true;
        (manager as unknown as { receivedUserInput: () => boolean }).receivedUserInput = () => typed;
      },
    });
    const { manager } = host;
    try {
      manager.exitRow("row-1");
      manager.neverReportsIdentity = false;
      await host.step(5_000);
      assert.equal(manager.createCallCount, typed ? 1 : 2);
      if (typed) {
        assert.deepEqual(recoveryFacts(host), [["row-1", "pi-slot", "retry"]]);
        assert.deepEqual(await host.recover("row-1"), { kind: "reopened", rowId: "row-2" });
      }
      assert.deepEqual(host.slots().map((entry) => [entry.slotId, entry.sessionId]), [["pi-slot", PI_ID]]);
    } finally {
      await host.close();
    }
  });
}

test("#922 a refused Codex restore is retried in its slot, a proved exit is not, and a second live row refuses Resume", async (t) => {
  const host = await recoveryHost(t, "codex-auto", {
    entries: (ws) => [codexEntry(ws)],
    prepare: (manager) => { manager.nextNativeLaunchRefused = true; },
  });
  const { manager } = host;
  try {
    assert.deepEqual(recoveryFacts(host), [["row-1", "codex-slot", "retry"]]);
    await host.step(5_000);
    assert.deepEqual(manager.createOptions.map((option) => [option.backend, option.nativeResumeConversationId]),
      [["codex", CODEX_UUID], ["codex", CODEX_UUID]]);
    assert.equal(manager.proveNativeConversation("row-2", CODEX_UUID), true);
    manager.exitRow("row-2");
    for (let i = 0; i < 9; i += 1) await host.step(5_000);
    assert.equal(manager.createCallCount, 2);
    assert.deepEqual(recoveryFacts(host), [["row-2", "codex-slot", "resume"]]);
    // Another live row of this host already holds that exact conversation.
    await manager.create({ workspace: host.workspace, backend: "codex" });
    manager.proveNativeConversation("row-3", CODEX_UUID);
    assert.deepEqual(await host.recover("row-2"), { kind: "refused" });
    assert.equal(manager.createCallCount, 3);
    assert.equal(manager.views.some((view) => view.id === "row-2"), true, "the stopped row is kept");
    assert.equal(host.service.readInventorySnapshot()?.rows[0]?.recoveryReason,
      "This Codex conversation is already open in this host");
  } finally {
    await host.close();
  }
});

test("#922 the owner re-decides every paired request, answers one at a time, and never moves its own focus", async (t) => {
  const host = await recoveryHost(t, "owner-recover", { entries: (ws) => [piEntry(ws), codexEntry(ws)] });
  const { manager, harness, coordinator } = host;
  try {
    const provider = coordinator.recoverOwnedSession!;
    const hostRunId = host.service.readInventorySnapshot()!.hostRunId;
    assert.deepEqual(await host.recover("row-1"), { kind: "refused" }, "a live row");
    assert.deepEqual(await host.recover("row-9"), { kind: "refused" }, "an unknown row");
    assert.deepEqual(await host.recover("roster-error:pi-slot"), { kind: "refused" }, "a slot that has a row");
    manager.exitRow("row-1");
    await host.settle();
    assert.deepEqual(await provider({ hostRunId: "another-run", rowId: "row-1" }, () => true), { kind: "refused" });
    assert.deepEqual(await host.recover("row-1", () => false), { kind: "refused" }, "a grant revoked meanwhile");
    assert.deepEqual(manager.views.map((view) => view.id), ["row-1", "row-2"], "every refusal keeps the row");
    assert.equal(manager.createCallCount, 2);
    const focus = [harness.sidebar?.focus, harness.sidebar?.activeMainOwnerID];
    const first = host.recover("row-1");
    assert.deepEqual(await host.recover("row-1"), { kind: "busy" });
    assert.deepEqual(await first, { kind: "reopened", rowId: "row-3" });
    assert.equal(manager.createCallCount, 3, "one session for two requests");
    assert.deepEqual([harness.sidebar?.focus, harness.sidebar?.activeMainOwnerID], focus);
    assert.deepEqual(host.slots().map((entry) => entry.slotId), ["pi-slot", "codex-slot"]);
  } finally {
    await host.close();
  }
});

test("#922 a paired viewer can close a listed session that has no process, which forgets only its slot", async (t) => {
  const host = await recoveryHost(t, "close-placeholder", { entries: (ws) => [piEntry(ws), codexEntry(ws)], saved: null });
  try {
    const hostRunId = host.service.readInventorySnapshot()!.hostRunId;
    const request = { hostRunId, rowId: "roster-error:pi-slot", confirmed: false };
    assert.deepEqual(await host.coordinator.closeOwnedSession!(request), { kind: "removed" });
    assert.deepEqual(await host.coordinator.closeOwnedSession!(request), { kind: "refused" });
    await host.step(5_000);
    assert.deepEqual(host.slots().map((entry) => entry.slotId), ["codex-slot"]);
    assert.equal(host.manager.createCallCount, 1, "and ends its automatic attempts");
  } finally {
    await host.close();
  }
});

test("#922 a Codex conversation another row is still opening is never opened twice", async (t) => {
  const other = "0199d0f1-2222-7abc-8def-0123456789ab";
  const host = await recoveryHost(t, "codex-twice", {
    entries: (ws) => [codexEntry(ws), { ...codexEntry(ws), slotId: "codex-b", nativeConversationId: other }],
  });
  const { manager } = host;
  try {
    manager.proveNativeConversation("row-1", CODEX_UUID);
    manager.proveNativeConversation("row-2", other);
    manager.proveNativeConversation("row-2", CODEX_UUID); // an in-pane /resume
    manager.exitRow("row-1");
    manager.exitRow("row-2");
    let release!: () => void;
    manager.gateCreateCall = 3;
    manager.createGate = new Promise((resolve) => { release = resolve; });
    const first = host.recover("row-1");
    await host.settle();
    assert.equal(manager.views.find((view) => view.id === "row-3")?.lifecycle, "starting");
    assert.deepEqual(await host.recover("row-2"), { kind: "refused" });
    assert.equal(manager.createCallCount, 3);
    release();
    await host.settle();
    manager.proveNativeConversation("row-3", CODEX_UUID);
    assert.deepEqual(await first, { kind: "reopened", rowId: "row-3" });
  } finally {
    await host.close();
  }
});

test("#922 two remembered slots of one Codex conversation start it once", async (t) => {
  const host = await recoveryHost(t, "codex-slots", {
    entries: (ws) => [codexEntry(ws), { ...codexEntry(ws), slotId: "codex-b" }],
  });
  try {
    host.manager.proveNativeConversation("row-1", CODEX_UUID);
    host.manager.exitRow("row-1");
    for (let i = 0; i < 9; i += 1) await host.step(5_000);
    assert.equal(host.manager.createCallCount, 1, "closing one never lets the other reopen it by itself");
    assert.deepEqual(host.slots().map((entry) => entry.slotId), ["codex-slot", "codex-b"], "both slots are kept");
    assert.deepEqual(recoveryFacts(host).map((fact) => (fact as unknown[])[2]), ["resume", "retry"]);
  } finally {
    await host.close();
  }
});

test("#922 a request that starts nothing leaves the automatic attempts running, and one for a replaced row leaves no reason behind", async (t) => {
  const host = await recoveryHost(t, "auto-kept", { entries: (ws) => [piEntry(ws)], saved: null });
  const { manager } = host;
  try {
    host.saved.ids = [PI_ID];
    assert.deepEqual(await host.recover("roster-error:pi-slot", () => false), { kind: "refused" });
    assert.equal(manager.createCallCount, 0);
    await host.step(5_000);
    assert.equal(manager.createCallCount, 1, "the background attempt still reopened it");
    assert.deepEqual(await host.recover("roster-error:pi-slot"), { kind: "refused" }, "a stale card");
    manager.exitRow("row-1");
    await host.settle();
    const row = host.service.readInventorySnapshot()?.rows[0];
    assert.deepEqual([row?.recovery, row?.recoveryReason], ["resume", undefined]);
  } finally {
    await host.close();
  }
});

test("#922 a session still waiting at a prompt is reported as unknown, and no failure outlives its proof", async (t) => {
  const host = await recoveryHost(t, "slow-proof", {
    entries: (ws) => [codexEntry(ws)],
    prepare: (manager) => { manager.nextNativeLaunchRefused = true; },
  });
  const { manager } = host;
  try {
    const pending = host.recover("row-1");
    for (let i = 0; i < 14; i += 1) await host.step(5_000);
    assert.deepEqual(await pending, { kind: "unknown" });
    assert.equal(manager.createCallCount, 2, "a live session is never replaced");
    manager.proveNativeConversation("row-2", CODEX_UUID);
    manager.exitRow("row-2");
    await host.settle();
    const row = host.service.readInventorySnapshot()?.rows[0];
    assert.deepEqual([row?.id, row?.recovery, row?.recoveryReason], ["row-2", "resume", undefined]);
  } finally {
    await host.close();
  }
});

test("#922 every Claude restore reason fits the line a paired viewer is sent", async (t) => {
  for (const problem of ["managed-route-unavailable", "workspace-mismatch", "inventory-unavailable",
    "inventory-cleanup-unconfirmed", "interactive-session-open"] as const) {
    const host = await recoveryHost(t, `reason-${problem}`, {
      entries: (ws) => [{ ...codexEntry(ws), backend: "claude", nativeTargetId: "claude", nativeConversationId: CLAUDE_UUID }],
      prepare: (manager) => { manager.nextNativeLaunchRefused = true; },
    });
    try {
      host.manager.views[0] = { ...host.manager.views[0]!, claudeRestoreProblem: problem };
      host.manager.onChange?.("row-1");
      await host.settle();
      const row = host.service.readInventorySnapshot()!.rows[0]!;
      assert.equal(row.recovery, "retry");
      assert.deepEqual(toRemoteSessionMetadata(row, { recovery: true }).activity, [row.recoveryReason], problem);
    } finally {
      await host.close();
      t.mock.reset();
    }
  }
});

test("#922 a session that already exited is a failure even while its process is still settling", async (t) => {
  const host = await recoveryHost(t, "settling-exit", {
    entries: (ws) => [codexEntry(ws)],
    prepare: (manager) => { manager.nextNativeLaunchRefused = true; },
  });
  const { manager } = host;
  try {
    const pending = host.recover("row-1");
    await host.settle();
    manager.views[0] = { ...manager.views[0]!, lifecycle: "exited", hasLiveProcess: true };
    manager.onChange?.("row-2");
    await host.step(5_000);
    assert.deepEqual(await pending, { kind: "failed" });
    manager.exitRow("row-2");
    await host.settle();
    const row = host.service.readInventorySnapshot()?.rows[0];
    assert.deepEqual([row?.recovery, row?.recoveryReason],
      ["retry", "Codex did not reopen the saved conversation; the slot was kept"]);
  } finally {
    await host.close();
  }
});
