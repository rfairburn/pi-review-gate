/**
 * #911/#912 Windows: the managed Claude attach route of one daemon-restore
 * launch, from admission through lane binding to publication.
 *
 * {@linkcode createWindowsClaudeManagedRoutes} is created once per launcher and
 * owns the attach-route store and its Windows storage opt-in. Each launch it
 * admits ends in exactly one of two outcomes:
 *
 * - `attach`: the saved slot's exact job is live. Its stored route was rearmed
 *   with the current bootstraps, the job was read again, and the committed
 *   revision was read back. Nothing was staged and nothing is left to settle.
 * - `pending`: a fresh launch, or a saved slot whose job is positively not live.
 *   The seed is settled, so every lane can be handed the same exact locator. The
 *   launch then binds the lanes it prepared, and publishes the initial route once
 *   its argv is final.
 *
 * Every shortfall throws: there is no unrouted, inline-bootstrap, attach, or
 * resume fallback. No seed or route is ever deleted here; both stay under the
 * store's own protection.
 *
 * The launcher (./native-cli-launch) keeps the executable and its environment,
 * lane staging and leases, marker suppression, argv, rendering, and rollback. It
 * supplies what this module needs from it as capabilities, so nothing here
 * imports the launcher.
 */
import { randomUUID } from "node:crypto";
import type { NativeClaudeHostedRoute } from "./instances";
import { CLAUDE_SHORT_JOB_ID } from "./native-claude-agents-inventory-rows";
import { resolveNativeClaudeAttachRouteCarrier } from "./native-claude-attach-route-carrier";
import {
  createNativeClaudeAttachSeed, isNativeClaudeAttachLaunchId, isNativeClaudeAttachRouteForSeed, isNativeClaudeAttachRouteForTarget,
  nativeClaudeAttachSeedPath, readNativeClaudeAttachRouteForLaunch, readNativeClaudeAttachSeed,
  rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox, writeNativeClaudeAttachRoute,
  type NativeClaudeAttachRoute, type NativeClaudeAttachRouteInput, type NativeClaudeAttachRouteReadResult,
  type NativeClaudeAttachRouteRearmResult, type NativeClaudeAttachRouteWriteResult, type NativeClaudeAttachSeed,
  type NativeClaudeAttachSeedCreateResult, type NativeClaudeAttachSeedReadResult, type NativeClaudeAttachStorageOptions,
  type NativeClaudeAttachWindowsDaemonInbox,
} from "./native-claude-attach-routing-store";
import type { NativeClaudeInboxCompatibilityOutcome } from "./native-claude-version-probe";
import { refuse } from "./native-cli-argv-plan";
import type { NativeHookLaunchOutcome } from "./native-hook-launch-prep";
import { parseNativeHookBootstrap, type NativeHookBootstrap } from "./native-hook-protocol";
import type { NativeMcpLaunchOutcome } from "./native-mcp-launch-prep";
import type { NativeMcpBootstrap } from "./native-mcp-protocol";
import type { NativeReviewHookLaunchOutcome } from "./native-review-hook-launch-prep";
import type { NativeReviewBootstrap } from "./native-review-hook-protocol";
import type {
  WindowsClaudeDaemonInventoryOutcome,
  WindowsClaudeExactLiveJob,
} from "./native-windows-claude-daemon-inventory";
import { createPeerStatePermissionPolicy } from "./network/peer-state-permissions";
import { isValidRosterWorkspace } from "./roster-store";

/* ------------------------------------------------------------------- store */

/**
 * The store operations a Windows managed route performs; see the launcher seam.
 * `seedPath` is the store's own lexical seed derivation
 * (`nativeClaudeAttachSeedPath`), so the locator is always the store's spelling,
 * never one this module builds.
 */
export interface WindowsClaudeAttachRouteStore {
  seedPath(stateRoot: string, launchId: string): string | undefined;
  createSeed(stateRoot: string, storage: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachSeedCreateResult>;
  /**
   * Publish one route through the store's own rules. `expectSlot` is passed ONLY
   * for a saved-slot resume's stored write (see {@link WindowsClaudeSlotCheck}).
   */
  writeRoute(
    stateRoot: string,
    seed: NativeClaudeAttachSeed,
    input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions,
    expectSlot?: WindowsClaudeSlotCheck,
  ): Promise<NativeClaudeAttachRouteWriteResult>;
  /**
   * The saved Windows slot of a daemon-restore launcher (see
   * `NativeCliLauncherOptions.claudeDaemonRestore`): the store's own typed seed
   * and seed-bound route reads for one exact saved `launchId`, with the Windows
   * permission policy as the storage opt-in. A seam without them refuses every
   * saved-slot reopen (typed unavailable) instead of trusting anything else.
   */
  readSeed?(stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachSeedReadResult>;
  readRoute?(stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachRouteReadResult>;
  /**
   * The store's candidate-preserving republication
   * (`rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox`): the attached
   * saved-slot rearm and every later republication of a daemon-restore Windows
   * route that carries no new candidate. A seam without it refuses the attached
   * rearm and republishes candidate-free through `writeRoute`. `expectSlot` is
   * passed ONLY for the attached saved-slot rearm.
   */
  rearmRoute?(
    stateRoot: string,
    seed: NativeClaudeAttachSeed,
    input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions,
    expectSlot?: WindowsClaudeSlotCheck,
  ): Promise<NativeClaudeAttachRouteRearmResult>;
}

/**
 * A saved-slot restore write's in-turn identity check. The store runs it inside
 * its serialized publication, after it has loaded the prior route and before it
 * stages anything (the production store passes it as the publication's
 * `beforeStaging` step, whose loaded target the commit then requires unchanged).
 * It re-reads the exact workspace, slot, and UUID under the original seed and
 * throws on any mismatch, or when route metadata the prepared write relied on
 * (such as the logical owner) has changed since, so a route an earlier queued
 * publication rebound to another UUID or updated for the same UUID is never
 * replaced: the write refuses and nothing is staged.
 */
export type WindowsClaudeSlotCheck = () => Promise<void>;

/**
 * Production store writes: the store's own exports. Every publication is the
 * ordinary one. The only publication hook ever passed is a saved-slot restore
 * write's exact-slot check, as `beforeStaging`.
 */
const PRODUCTION_STORE: WindowsClaudeAttachRouteStore = Object.freeze({
  seedPath: (stateRoot: string, launchId: string) => nativeClaudeAttachSeedPath(stateRoot, launchId),
  createSeed: (stateRoot: string, storage: NativeClaudeAttachStorageOptions) => createNativeClaudeAttachSeed(stateRoot, {}, storage),
  writeRoute: (stateRoot: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions, expectSlot?: WindowsClaudeSlotCheck) =>
    writeNativeClaudeAttachRoute(stateRoot, seed, input,
      expectSlot === undefined ? {} : { beforeStaging: expectSlot }, storage),
  readSeed: (stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions) =>
    readNativeClaudeAttachSeed(stateRoot, launchId, {}, storage),
  readRoute: (stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions) =>
    readNativeClaudeAttachRouteForLaunch(stateRoot, launchId, {}, storage),
  rearmRoute: (stateRoot: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions, expectSlot?: WindowsClaudeSlotCheck) =>
    rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, seed, input,
      expectSlot === undefined ? {} : { beforeStaging: expectSlot }, storage),
});

/** Accept an absent store seam, or one whose members are all callable; anything else is a programming error. */
function admitStore(seam: unknown): void {
  if (seam === undefined) return;
  const member = (name: string): unknown => seam === null || typeof seam !== "object" ? undefined : Reflect.get(seam, name);
  if (["seedPath", "createSeed", "writeRoute"].some((name) => typeof member(name) !== "function")) {
    throw refuse("the Windows Claude attach-route store launcher option must provide seedPath, createSeed, and writeRoute functions or be absent");
  }
  for (const name of ["readSeed", "readRoute", "rearmRoute"]) {
    const value = member(name);
    if (value !== undefined && typeof value !== "function") {
      throw refuse("the Windows Claude attach-route store saved-slot reads and rearm must be functions or absent");
    }
  }
}

/* -------------------------------------------------------------- boundaries */

/** Why an exact saved-slot restore could not be established. */
export type WindowsClaudeRestoreFailure =
  | "managed-route-unavailable" | "inventory-unavailable" | "workspace-mismatch" | "inventory-cleanup-unconfirmed";

/** The bounded same-profile job read for one exact session and workspace. */
export type WindowsClaudeJobReader = (request: {
  readonly file: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}) => Promise<WindowsClaudeDaemonInventoryOutcome>;

/**
 * #953: the fingerprint of a launch's resolved image. An in-place rewrite of
 * `claude.exe` preserves the device and file index, so the length and change
 * times are what show that the bytes behind the path are not the admitted ones.
 */
export interface WindowsClaudeImageFingerprint {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

/** The executable one launch resolved, as the launcher observes it. */
export interface WindowsClaudeLaunchTarget {
  /** The canonical file the descriptor spawns. */
  readonly file: string;
  readonly workspace: string;
  /** Whether this is the built-in default target with no configured args or environment. */
  readonly plainDefault: boolean;
  /** A private copy of the child environment that carries no bootstrap or route marker. */
  readonly env: NodeJS.ProcessEnv;
  /** Whether the configured command still resolves to `file`. */
  readonly stillResolves: () => Promise<boolean>;
  /** The no-follow fingerprint of `file`, or `undefined` when it is not a readable plain file. */
  readonly fingerprint: () => Promise<WindowsClaudeImageFingerprint | undefined>;
}

/** #953: the launcher's bounded restore wait, for the one row that opted into it. */
export interface WindowsClaudeRestoreWait {
  /** The row's own cancellation. */
  readonly signal: AbortSignal;
  /** Run `probe` on the shared cadence until the conversation closes; throws at the bound or on cancellation. */
  readonly untilClosed: (
    probe: (signal: AbortSignal) => Promise<WindowsClaudeDaemonInventoryOutcome>,
  ) => Promise<WindowsClaudeClosedJob>;
}

/** A job answer that is not a still-open interactive conversation. */
export type WindowsClaudeClosedJob = Exclude<WindowsClaudeDaemonInventoryOutcome, { readonly outcome: "exact-interactive-session" }>;

/** One eligible Claude launch of a daemon-restore launcher on Windows. */
export interface WindowsClaudeManagedRouteRequest {
  readonly target: WindowsClaudeLaunchTarget;
  /** The manager's attach routing, not yet validated. */
  readonly routing: unknown;
  /** The exact saved conversation to reopen; absent for a fresh launch. */
  readonly resumeConversationId?: string;
  /** The request's status bootstrap, not yet validated. */
  readonly statusBootstrap: unknown;
  readonly mcpBootstrap?: NativeMcpBootstrap;
  readonly reviewBootstrap?: NativeReviewBootstrap;
  readonly restoreWait?: WindowsClaudeRestoreWait;
  /** Present only when the request asked for inbox compatibility evidence. */
  readonly probeInboxCompatibility?: (rowId: string) => Promise<
    NativeClaudeInboxCompatibilityOutcome | { readonly compatibility: "unsettled" }>;
}

/**
 * The hosted route every daemon-restore Windows route answers (fresh, attached
 * saved slot, and resumed saved slot). `windowsManaged` lets the manager tell an
 * ordinary owned Windows route from every other route; `windowsDaemonInbox` is
 * the exact stored candidate of an ATTACHED saved slot for its own provider UUID
 * (lexical only: never a process, peer, or readiness proof); `publish` accepts
 * the manager's freshly authenticated candidate as its optional fifth argument.
 */
export type WindowsManagedHostedRoute = NativeClaudeHostedRoute & { readonly windowsManaged: true };

/** What one launch's lane preparations answered. */
export interface WindowsClaudePreparedLanes {
  readonly hook: NativeHookLaunchOutcome | undefined;
  readonly mcp: NativeMcpLaunchOutcome | undefined;
  readonly review: NativeReviewHookLaunchOutcome | undefined;
}

/** A launch whose seed is settled and whose lanes are not staged yet. */
export interface PendingWindowsClaudeLaunch {
  /** The exact locator every lane is handed. */
  readonly seedPath: string;
  /** Whether this launch reopens a saved conversation instead of starting one. */
  readonly resumes: boolean;
  /**
   * Accept the prepared lanes once, settling the launch's conversation. Throws
   * unless the observer and relay were prepared route-only and a prepared review
   * lane carries no inline marker.
   */
  bindLanes(lanes: WindowsClaudePreparedLanes): BoundWindowsClaudeLaunch;
}

/** A launch whose lanes are bound and whose initial route is not published yet. */
export interface BoundWindowsClaudeLaunch {
  /** The saved UUID, or the fresh one this launch must start with. */
  readonly conversationId: string;
  /**
   * Publish the initial route once, after the argv is final and rendered.
   * `reviewCarried` is whether the final descriptor still carries the review lane.
   * A saved-slot resume first re-proves that no job is live and the slot is
   * unchanged. Throws when the route is not published; nothing is retried.
   */
  publish(final: { readonly reviewCarried: boolean }): Promise<WindowsManagedHostedRoute>;
}

/** How one admitted launch continues. */
export type WindowsClaudeManagedRouteAdmission =
  | {
    readonly outcome: "attach";
    /** The live job's short id, for the ordinary direct attach client. */
    readonly selector: string;
    readonly route: WindowsManagedHostedRoute;
    readonly compatibility?: NativeClaudeInboxCompatibilityOutcome;
  }
  | { readonly outcome: "pending"; readonly launch: PendingWindowsClaudeLaunch };

export interface WindowsClaudeManagedRoutes {
  /**
   * Admit one launch. Answers `undefined`, having read nothing, for a launch that
   * keeps its unrouted path: a configured target, a wrapper or `.cmd`/`.bat` shim,
   * or a saved launch id without an exact resume.
   */
  admit(request: WindowsClaudeManagedRouteRequest): Promise<WindowsClaudeManagedRouteAdmission> | undefined;
}

/* ---------------------------------------------------------- route bindings */

type RouteBootstraps = Pick<NativeClaudeAttachRouteInput, "mcpBootstrap" | "statusBootstrap" | "reviewBootstrap">;

/** One saved seed, its exact locator, and the route bound to it. */
interface SavedBinding {
  readonly seed: NativeClaudeAttachSeed;
  readonly seedPath: string;
  readonly route: NativeClaudeAttachRoute;
}

/** An own-data copy of exactly the three candidate fields, or `undefined` for anything else. */
function copyDaemonInboxCandidate(value: unknown): NativeClaudeAttachWindowsDaemonInbox | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const read = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  };
  const sessionId = read("sessionId");
  const endpoint = read("endpoint");
  const hookToken = read("hookToken");
  if (typeof sessionId !== "string" || typeof endpoint !== "string" || typeof hookToken !== "string") return undefined;
  return { sessionId, endpoint, hookToken };
}

/**
 * The store-derived seed path of `launchId` under `stateRoot`, but only when the
 * closed Windows carrier accepts it byte for byte; otherwise `undefined`.
 */
function carriedSeedPath(store: WindowsClaudeAttachRouteStore, stateRoot: string, launchId: string): string | undefined {
  let seedPath: unknown;
  try {
    seedPath = store.seedPath(stateRoot, launchId);
  } catch {
    return undefined;
  }
  if (typeof seedPath !== "string") return undefined;
  const carrier = resolveNativeClaudeAttachRouteCarrier({ platform: "win32", attachRouteSeedPath: seedPath });
  return carrier.carrier === "ready" && carrier.seedPath === seedPath ? seedPath : undefined;
}

/** One roster slot in one workspace, and every store operation made for it. */
class RouteSlot {
  constructor(
    private readonly store: WindowsClaudeAttachRouteStore,
    private readonly storage: NativeClaudeAttachStorageOptions,
    private readonly stateRoot: string,
    private readonly slotId: string,
    private readonly workspace: string,
  ) {}

  /** A new private seed, or `undefined` when the store created none. */
  async createSeed(): Promise<NativeClaudeAttachSeed | undefined> {
    try {
      const created = await this.store.createSeed(this.stateRoot, this.storage);
      return created?.status === "created" ? created.seed : undefined;
    } catch {
      return undefined;
    }
  }

  locator(launchId: string): string | undefined {
    return carriedSeedPath(this.store, this.stateRoot, launchId);
  }

  /**
   * The store's own typed seed and seed-bound route for exactly this launch id,
   * accepted only for exactly this workspace, slot, and UUID and a carried exact
   * locator. Anything else is `undefined`.
   */
  async readSaved(launchId: string, conversationId: string): Promise<SavedBinding | undefined> {
    const { readSeed, readRoute } = this.store;
    if (typeof readSeed !== "function" || typeof readRoute !== "function") return undefined;
    try {
      const seed = await readSeed.call(this.store, this.stateRoot, launchId, this.storage);
      if (seed?.status !== "loaded" || seed.seed.launchId !== launchId) return undefined;
      const read = await readRoute.call(this.store, this.stateRoot, launchId, this.storage);
      if (read?.status !== "loaded") return undefined;
      const route = read.route;
      if (route.launchId !== launchId || route.inbox !== undefined || !isNativeClaudeAttachRouteForSeed(route, seed.seed)
        || !isNativeClaudeAttachRouteForTarget(route, { workspace: this.workspace, slotId: this.slotId, providerConversationId: conversationId })) {
        return undefined;
      }
      const seedPath = this.locator(launchId);
      return seedPath === undefined ? undefined : { seed: seed.seed, seedPath, route };
    } catch {
      return undefined;
    }
  }

  get canRearm(): boolean {
    return typeof this.store.rearmRoute === "function";
  }

  /** Rearm the attached saved slot, keeping the candidate of the route it replaces. */
  async rearm(seed: NativeClaudeAttachSeed, bootstraps: RouteBootstraps, conversationId: string,
    facts: { readonly ownerConversationId: string; readonly transcriptPath?: string }, expectSlot: WindowsClaudeSlotCheck,
  ): Promise<Extract<NativeClaudeAttachRouteRearmResult, { readonly status: "published" }> | undefined> {
    try {
      const result = await this.store.rearmRoute?.(
        this.stateRoot, seed, this.input(bootstraps, conversationId, facts), this.storage, expectSlot);
      return result?.status === "published" ? result : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The INITIAL publication of a fresh or resumed launch: a plain write, so no
   * older candidate is ever carried into a new process.
   */
  async publishInitial(seed: NativeClaudeAttachSeed, bootstraps: RouteBootstraps, conversationId: string,
    ownerConversationId: string | undefined, expectSlot: WindowsClaudeSlotCheck | undefined): Promise<boolean> {
    const input = this.input(bootstraps, conversationId, { ownerConversationId });
    try {
      const result = expectSlot === undefined
        ? await this.store.writeRoute(this.stateRoot, seed, input, this.storage)
        : await this.store.writeRoute(this.stateRoot, seed, input, this.storage, expectSlot);
      return result?.status === "published";
    } catch {
      return false;
    }
  }

  /**
   * One later republication, unfenced and never with a POSIX inbox (a Windows
   * route has none). A freshly authenticated daemon inbox candidate is written as
   * given; the store refuses one announced for another UUID. Without one, the
   * store's candidate-preserving rearm keeps a stored candidate only for the same
   * workspace, slot, and UUID.
   */
  private async republish(seed: NativeClaudeAttachSeed, bootstraps: RouteBootstraps, conversationId: string,
    facts: { readonly transcriptPath?: string; readonly ownerConversationId?: string; readonly inbox?: unknown; readonly candidate?: unknown },
  ): Promise<boolean> {
    if (facts.inbox !== undefined) return false;
    const candidate = facts.candidate === undefined ? undefined : copyDaemonInboxCandidate(facts.candidate);
    if (facts.candidate !== undefined && candidate === undefined) return false;
    const input = this.input(bootstraps, conversationId, facts);
    try {
      const result = candidate !== undefined
        ? await this.store.writeRoute(this.stateRoot, seed, { ...input, windowsDaemonInbox: candidate }, this.storage)
        : typeof this.store.rearmRoute === "function"
          ? await this.store.rearmRoute(this.stateRoot, seed, input, this.storage)
          : await this.store.writeRoute(this.stateRoot, seed, input, this.storage);
      return result?.status === "published";
    } catch {
      return false;
    }
  }

  /**
   * The hosted route of one launch. A fresh or resumed route is never an
   * attachment and claims no daemon status of its own; an attached saved slot
   * supplies its own `refresh`.
   */
  hostedRoute(seed: NativeClaudeAttachSeed, bootstraps: RouteBootstraps, conversationId: string, facts: {
    readonly ownerConversationId?: string;
    readonly attached?: {
      readonly transcriptPath?: string;
      readonly windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox;
      readonly refresh: NativeClaudeHostedRoute["refresh"];
    };
  }): WindowsManagedHostedRoute {
    const { attached } = facts;
    return Object.freeze({
      launchId: seed.launchId,
      conversationId,
      attached: attached !== undefined,
      windowsManaged: true as const,
      ...(facts.ownerConversationId === undefined ? {} : { ownerConversationId: facts.ownerConversationId }),
      ...(attached?.transcriptPath === undefined ? {} : { transcriptPath: attached.transcriptPath }),
      ...(attached?.windowsDaemonInbox === undefined ? {} : { windowsDaemonInbox: Object.freeze({ ...attached.windowsDaemonInbox }) }),
      ...(bootstraps.reviewBootstrap === undefined ? {} : { reviewPrepared: true as const }),
      ...(bootstraps.statusBootstrap.claudeStatusLineOrdering === true ? { statusLinePrepared: true as const } : {}),
      refresh: attached?.refresh ?? (async () => undefined),
      publish: (providerConversationId: string, transcriptPath?: string,
        inbox?: { readonly socketPath: string; readonly hookToken: string }, ownerConversationId?: string,
        windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox) => this.republish(seed, bootstraps, providerConversationId,
        { transcriptPath, ownerConversationId, inbox, candidate: windowsDaemonInbox }),
    });
  }

  private input(bootstraps: RouteBootstraps, providerConversationId: string,
    facts: { readonly transcriptPath?: string; readonly ownerConversationId?: string }): NativeClaudeAttachRouteInput {
    return {
      ...bootstraps, workspace: this.workspace, slotId: this.slotId, providerConversationId,
      ...(facts.transcriptPath === undefined ? {} : { transcriptPath: facts.transcriptPath }),
      ...(facts.ownerConversationId === undefined ? {} : { ownerConversationId: facts.ownerConversationId }),
    };
  }
}

/* ------------------------------------------------------- saved-slot restore */

/** A launch's validated bootstraps, all of one broker endpoint and generation. */
interface LaunchBootstraps {
  /** The status registration without any ordering bit the request carried. */
  readonly status: NativeHookBootstrap;
  readonly mcp: NativeMcpBootstrap;
  /** The Claude review bootstrap, published only when its lane ends up prepared. */
  readonly review?: NativeReviewBootstrap;
}

/** The route bootstraps of `launch`, with the ordering bit and review lane its descriptor actually has. */
function routeBootstraps(launch: LaunchBootstraps, statusLineOrdering: boolean, review: NativeReviewBootstrap | undefined): RouteBootstraps {
  return {
    mcpBootstrap: launch.mcp,
    statusBootstrap: statusLineOrdering ? { ...launch.status, claudeStatusLineOrdering: true as const } : launch.status,
    ...(review === undefined ? {} : { reviewBootstrap: review }),
  };
}

const sameImage = (a: WindowsClaudeImageFingerprint, b: WindowsClaudeImageFingerprint): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/** What a stopped slot's last confirmation authorizes its initial write to carry. */
interface EndedSlotConfirmation {
  readonly ownerConversationId?: string;
  readonly expectSlot?: WindowsClaudeSlotCheck;
}

/**
 * The reopening of one exact saved conversation. It owns the binding the launch
 * started from, the image it admitted, and whether it had to wait, which decides
 * what every later read and write must prove again.
 */
class SavedSlotRestore {
  /** #953: once set, every read and write is re-attributed to the slot and image it observes. */
  private waited = false;

  private constructor(
    private readonly slot: RouteSlot,
    private readonly target: WindowsClaudeLaunchTarget,
    private readonly readAgentJob: WindowsClaudeJobReader,
    private readonly failure: (reason: WindowsClaudeRestoreFailure) => Error,
    private readonly conversationId: string,
    private readonly wait: WindowsClaudeRestoreWait | undefined,
    /** The saved binding, when the row remembered a launch id. */
    readonly original: SavedBinding | undefined,
    /** #953: recorded before the first job read, and only for a row that may wait. */
    private readonly admittedImage: WindowsClaudeImageFingerprint | undefined,
  ) {}

  /** A saved launch id must name a stored binding for exactly this slot: nothing else is trusted. */
  static async open(input: {
    readonly slot: RouteSlot;
    readonly target: WindowsClaudeLaunchTarget;
    readonly readAgentJob: WindowsClaudeJobReader;
    readonly failure: (reason: WindowsClaudeRestoreFailure) => Error;
    readonly conversationId: string;
    readonly launchId: string | undefined;
    readonly wait: WindowsClaudeRestoreWait | undefined;
  }): Promise<SavedSlotRestore> {
    const { slot, target, conversationId, launchId, wait } = input;
    const original = launchId === undefined ? undefined : await slot.readSaved(launchId, conversationId);
    if (launchId !== undefined && original === undefined) throw input.failure("managed-route-unavailable");
    const admittedImage = wait === undefined ? undefined : await target.fingerprint();
    return new SavedSlotRestore(slot, target, input.readAgentJob, input.failure, conversationId, wait, original, admittedImage);
  }

  /**
   * The first settled job answer. #953: only a row that opted in waits for a
   * conversation that is still open interactively; any other keeps the immediate
   * `session-not-attachable` refusal.
   */
  async settleJob(): Promise<WindowsClaudeClosedJob | undefined> {
    const job = await this.readJob();
    if (job?.outcome !== "exact-interactive-session") return job;
    if (this.wait === undefined) return { outcome: "unavailable", reason: "session-not-attachable" };
    this.waited = true;
    return this.wait.untilClosed(async (signal) =>
      // A read that could not answer at all is unproven, never "closed".
      await this.readJob(signal) ?? { outcome: "unavailable", reason: "inventory-output-failed" });
  }

  /**
   * Rearm the slot of an exact live job and answer its attached route. Only the
   * job's own protected binding may be rearmed, and the job is left running on
   * every refusal.
   */
  async attach(job: WindowsClaudeExactLiveJob, bootstraps: LaunchBootstraps,
    probeInboxCompatibility: WindowsClaudeManagedRouteRequest["probeInboxCompatibility"],
  ): Promise<Extract<WindowsClaudeManagedRouteAdmission, { readonly outcome: "attach" }>> {
    const { review } = bootstraps;
    const unavailable = () => this.failure("managed-route-unavailable");
    const live = this.exactJob(job);
    if (live === undefined) throw this.failure("inventory-unavailable");
    const saved = this.original;
    if (saved === undefined) throw unavailable();
    // The live daemon's hooks were staged at its own launch. A review lane
    // that appeared or disappeared since cannot be rearmed: the prior
    // generation's bootstrap is never re-sent.
    const sameReviewLane = (route: NativeClaudeAttachRoute): boolean => (route.reviewBootstrap === undefined) === (review === undefined);
    if (!sameReviewLane(saved.route) || !this.slot.canRearm) throw unavailable();
    let compatibility: NativeClaudeInboxCompatibilityOutcome | undefined;
    if (probeInboxCompatibility !== undefined) {
      // The version probe is another observation of this launch's image.
      if (this.waited) await this.requireAdmittedImage();
      const probed = await probeInboxCompatibility(bootstraps.status.instanceId);
      // An unsettled probe child is unknown settlement: typed, never an attach.
      if (probed.compatibility === "unsettled") throw this.failure("inventory-cleanup-unconfirmed");
      compatibility = probed;
    }
    // The same seed may have been rebound while the inventory and probe ran.
    // Immediately before the rearm, the exact tuple is read again under the
    // ORIGINAL seed, and a same-UUID route lends its latest metadata to the
    // rearm. The rearm repeats the check inside its serialized turn.
    const previous = (await this.requireExactSlot(saved)).route;
    if (!sameReviewLane(previous)) throw unavailable();
    const ordering = previous.statusBootstrap.claudeStatusLineOrdering === true;
    const armed = routeBootstraps(bootstraps, ordering, review);
    const { ownerConversationId, transcriptPath } = previous;
    const rearmed = await this.slot.rearm(saved.seed, armed, this.conversationId, { ownerConversationId, transcriptPath },
      this.fence(saved, (current) => current.ownerConversationId === ownerConversationId
        && current.transcriptPath === transcriptPath
        && (current.statusBootstrap.claudeStatusLineOrdering === true) === ordering
        && sameReviewLane(current)));
    if (rearmed === undefined) throw unavailable();
    // The same UUID, selector, and PID are read again BEFORE the committed
    // route read-back, so the read-back (with its exact revision check) is the
    // last await and a republication during this inventory query is caught.
    const again = this.exactJob(await this.readJob());
    if (again === undefined || again.selector.value !== live.selector.value || again.pid !== live.pid) {
      throw this.failure("inventory-unavailable");
    }
    // The candidate the store preserved is the one in the route this rearm
    // REPLACED, which may differ from the earlier read. So the committed
    // revision is read back and only its candidate is exposed.
    const committed = await this.slot.readSaved(saved.route.launchId, this.conversationId);
    if (committed === undefined || committed.seed.secret !== saved.seed.secret
      || committed.route.revision !== rearmed.revision
      || committed.route.mcpBootstrap.token !== armed.mcpBootstrap.token
      || committed.route.statusBootstrap.token !== armed.statusBootstrap.token
      || committed.route.reviewBootstrap?.token !== review?.token) {
      throw unavailable();
    }
    const windowsDaemonInbox = committed.route.windowsDaemonInbox;
    const receiptMatches = rearmed.windowsDaemonInbox === "preserved"
      ? windowsDaemonInbox?.sessionId === this.conversationId
      : rearmed.windowsDaemonInbox === "absent" && windowsDaemonInbox === undefined;
    if (!receiptMatches) throw unavailable();
    return {
      outcome: "attach",
      selector: live.selector.value,
      route: this.slot.hostedRoute(saved.seed, armed, this.conversationId, {
        ownerConversationId,
        attached: { transcriptPath, windowsDaemonInbox, refresh: this.attachedRefresh(live) },
      }),
      ...(compatibility === undefined ? {} : { compatibility }),
    };
  }

  /** Only a positive "no live job" answer resumes; anything else is unknown. */
  requireEnded(job: WindowsClaudeDaemonInventoryOutcome | undefined): void {
    if (job?.outcome !== "no-matching-live-job" || (job.reason !== "no-entry" && job.reason !== "exact-job-not-live")) {
      throw this.failure(job?.outcome === "unavailable" && job.reason === "workspace-mismatch" ? "workspace-mismatch" : "inventory-unavailable");
    }
  }

  /**
   * After all preparation and before the initial write: the job must positively
   * have ended AGAIN, and a saved binding must still be the original one. The
   * write then carries the slot's latest owner and repeats the check in its turn.
   */
  async confirmEnded(): Promise<EndedSlotConfirmation> {
    this.requireEnded(await this.readJob());
    const original = this.original;
    if (original === undefined) {
      // Even a slot this launch is arming fresh keeps its in-turn delayed image
      // fence, so a recovery never writes from a stale image.
      return this.waited ? { expectSlot: () => this.requireAdmittedImage() } : {};
    }
    const { ownerConversationId } = (await this.requireExactSlot(original)).route;
    return {
      ownerConversationId,
      expectSlot: this.fence(original, (current) => current.ownerConversationId === ownerConversationId),
    };
  }

  /** The exact slot again, still bound to the ORIGINAL seed (the same launch id and secret). */
  private async requireExactSlot(original: SavedBinding): Promise<SavedBinding> {
    const latest = await this.slot.readSaved(original.route.launchId, this.conversationId);
    if (latest === undefined || latest.seed.secret !== original.seed.secret) throw this.failure("managed-route-unavailable");
    return latest;
  }

  /**
   * #953: the configured command must still resolve to the admitted image. The
   * lookup runs first and the fingerprint is observed last, so an image replaced
   * during the lookup is seen; a row whose image was never recorded is never trusted.
   */
  private async requireAdmittedImage(signal?: AbortSignal): Promise<void> {
    const aborted = (): boolean => signal?.aborted === true || this.wait?.signal.aborted === true;
    if (aborted() || !await this.target.stillResolves()) throw this.failure("inventory-unavailable");
    const current = await this.target.fingerprint();
    if (aborted() || current === undefined || this.admittedImage === undefined || !sameImage(current, this.admittedImage)) {
      throw this.failure("inventory-unavailable");
    }
  }

  /** The in-turn check of one prepared write (see {@link WindowsClaudeSlotCheck}). */
  private fence(original: SavedBinding, matchesPreparedRoute: (route: NativeClaudeAttachRoute) => boolean): WindowsClaudeSlotCheck {
    return async () => {
      const { route } = await this.requireExactSlot(original);
      if (!matchesPreparedRoute(route)) throw this.failure("managed-route-unavailable");
      if (this.waited) await this.requireAdmittedImage();
    };
  }

  /**
   * One bounded job read; `undefined` when it could not answer. Once the row has
   * waited, the exact slot is required again and the image is checked on both
   * sides of the query, and a read without a signal of its own still ends with
   * the row.
   */
  private async readJob(signal?: AbortSignal): Promise<WindowsClaudeDaemonInventoryOutcome | undefined> {
    try {
      const readSignal = signal ?? (this.waited ? this.wait?.signal : undefined);
      if (this.waited) {
        if (this.original !== undefined) await this.requireExactSlot(this.original);
        await this.requireAdmittedImage(readSignal);
      }
      const { file, workspace, env } = this.target;
      const answer = await this.readAgentJob({ file, workspace, sessionId: this.conversationId, env: { ...env },
        ...(readSignal === undefined ? {} : { signal: readSignal }) });
      if (this.waited) await this.requireAdmittedImage(readSignal);
      return answer;
    } catch {
      return undefined;
    }
  }

  private exactJob(job: WindowsClaudeDaemonInventoryOutcome | null | undefined): WindowsClaudeExactLiveJob | undefined {
    return job?.outcome === "exact-live-job" && job.sessionId === this.conversationId && job.workspace === this.target.workspace
      && job.selector?.kind === "short-id" && typeof job.selector.value === "string"
      && CLAUDE_SHORT_JOB_ID.test(job.selector.value) && Number.isSafeInteger(job.pid) && job.pid > 0 ? job : undefined;
  }

  /** Status for the ORIGINAL UUID only, answered only while the inventory reports the same selector and daemon PID. */
  private attachedRefresh(live: WindowsClaudeExactLiveJob): NativeClaudeHostedRoute["refresh"] {
    const { readAgentJob, conversationId: sessionId } = this;
    const { file, workspace, env } = this.target;
    const selector = live.selector.value;
    const pid = live.pid;
    return async (conversationId: string, signal: AbortSignal) => {
      if (conversationId !== sessionId) return undefined;
      try {
        const current = await readAgentJob({ file, workspace, sessionId, env, signal });
        return current.outcome === "exact-live-job" && current.sessionId === sessionId && current.workspace === workspace
          && current.selector.value === selector && current.pid === pid ? current.providerStatus : undefined;
      } catch {
        return undefined;
      }
    };
  }
}

/* ---------------------------------------------------------- pending launch */

/**
 * An EMPTY plain environment record: a non-array object whose prototype is
 * exactly `Object.prototype` or `null` (never a `Map`, a class instance, or an
 * object inheriting marker properties) and that has no own property at all,
 * symbols included. Never throws.
 */
function isEmptyLaneEnvironment(value: unknown): boolean {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype: unknown = Object.getPrototypeOf(value);
    return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === 0;
  } catch {
    return false;
  }
}

/** Run a transition of the pending launch at most once: a seed is never bound or published twice. */
function singleUse(transition: string): () => void {
  let used = false;
  return () => {
    if (used) throw new Error(`session-host: the managed Windows Claude launch was already ${transition}`);
    used = true;
  };
}

function pendingLaunch(input: {
  readonly slot: RouteSlot;
  readonly seed: NativeClaudeAttachSeed;
  readonly seedPath: string;
  readonly bootstraps: LaunchBootstraps;
  /** Present for a saved-slot resume, whose exact UUID is resumed. */
  readonly resume?: { readonly conversationId: string; readonly restore: SavedSlotRestore };
  readonly refuseRoute: (reason: string) => Error;
}): PendingWindowsClaudeLaunch {
  const { slot, seed, seedPath, bootstraps, resume, refuseRoute } = input;
  const bindOnce = singleUse("bound");
  const publishOnce = singleUse("published");
  return Object.freeze({
    seedPath,
    resumes: resume !== undefined,
    bindLanes: ({ hook, mcp, review }: WindowsClaudePreparedLanes): BoundWindowsClaudeLaunch => {
      bindOnce();
      if (hook === undefined || hook.observation !== "prepared" || !isEmptyLaneEnvironment(hook.environment)) {
        throw refuseRoute("the status hooks could not be prepared with the route locator");
      }
      if (mcp === undefined || mcp.mcp !== "prepared" || mcp.backend !== "claude" || mcp.route !== "claude-mcp-config"
        || mcp.placement !== "claude-tui" || mcp.lease.bootstrapFile !== undefined) {
        throw refuseRoute("the MCP relay could not be prepared with the route locator");
      }
      if (review !== undefined && review.review === "prepared"
        && (review.route !== "claude-plugin-dir" || !isEmptyLaneEnvironment(review.environment))) {
        throw refuseRoute("the review lane could not be prepared with the route locator");
      }
      const statusLineOrdering = hook.claudeStatusLinePrepared === true;
      const conversationId = resume?.conversationId ?? randomUUID();
      return Object.freeze({
        conversationId,
        publish: async ({ reviewCarried }: { readonly reviewCarried: boolean }): Promise<WindowsManagedHostedRoute> => {
          publishOnce();
          const armed = routeBootstraps(bootstraps, statusLineOrdering, reviewCarried ? bootstraps.review : undefined);
          const confirmed = resume === undefined ? undefined : await resume.restore.confirmEnded();
          const ownerConversationId = confirmed?.ownerConversationId;
          if (!await slot.publishInitial(seed, armed, conversationId, ownerConversationId, confirmed?.expectSlot)) {
            throw refuseRoute("the initial route could not be published");
          }
          return slot.hostedRoute(seed, armed, conversationId, { ownerConversationId });
        },
      });
    },
  });
}

/* --------------------------------------------------------------- admission */

/** The canonical file of a direct native Windows Claude image (never a `.cmd`/`.bat` shim). */
const WINDOWS_DIRECT_NATIVE_IMAGE = /\.exe$/iu;

/** The unvalidated fields of the manager's attach routing. */
function routingFields(routing: unknown): { readonly stateRoot?: unknown; readonly slotId?: unknown; readonly launchId?: unknown } | undefined {
  return routing !== null && typeof routing === "object" && !Array.isArray(routing) ? routing : undefined;
}

/**
 * One fixed refusal of a fresh Windows managed route; `reason` is always a fixed
 * phrase, never a path, id, or credential.
 */
function refuseFreshRoute(reason: string): Error {
  return refuse(`the managed Windows Claude attach route could not be established, so this fresh launch is refused rather than started without it: ${reason}`);
}

/** Create the one owner of a launcher's Windows managed Claude routes. Starts and reads nothing. */
export function createWindowsClaudeManagedRoutes(deps: {
  /** Test seam; production passes nothing and gets ./native-claude-attach-routing-store. */
  readonly store?: WindowsClaudeAttachRouteStore;
  readonly readAgentJob: WindowsClaudeJobReader;
  /** The launcher's typed restore failure, which its owner reports for a saved slot. */
  readonly restoreFailure: (reason: WindowsClaudeRestoreFailure) => Error;
}): WindowsClaudeManagedRoutes {
  admitStore(deps.store);
  const store = deps.store ?? PRODUCTION_STORE;
  const { readAgentJob, restoreFailure } = deps;
  // The repository's Windows permission policy, created once and only when a
  // route is actually admitted.
  let createdStorage: NativeClaudeAttachStorageOptions | undefined;
  const storage = (): NativeClaudeAttachStorageOptions =>
    createdStorage ??= Object.freeze({ windowsPermissions: createPeerStatePermissionPolicy({ platform: "win32" }) });

  async function open(request: WindowsClaudeManagedRouteRequest): Promise<WindowsClaudeManagedRouteAdmission> {
    const { target, resumeConversationId, mcpBootstrap } = request;
    // A FRESH launch keeps its fixed redacted diagnostic; a saved-slot resume
    // reaches the owner as the typed restore failure, never a generic error.
    const refuseRoute = (reason: string): Error => resumeConversationId === undefined
      ? refuseFreshRoute(reason) : restoreFailure("managed-route-unavailable");
    const fields = routingFields(request.routing);
    // The slot rule mirrors the store's own route-target rule, so a slot the
    // store would refuse at publication is refused before any seed exists.
    if (typeof fields?.stateRoot !== "string" || typeof fields.slotId !== "string" || fields.slotId.length === 0
      || fields.slotId.length > 128 || /[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/u.test(fields.slotId)) {
      throw refuseRoute("the attach routing must name one exact state root and roster slot");
    }
    const { stateRoot, slotId, launchId } = fields;
    if (launchId !== undefined && !isNativeClaudeAttachLaunchId(launchId)) {
      throw refuseRoute("the saved route reference is not one exact launch id");
    }
    if (carriedSeedPath(store, stateRoot, "0".repeat(32)) === undefined) {
      throw refuseRoute("the state root cannot carry an exact route locator");
    }
    if (!isValidRosterWorkspace(target.workspace)) throw refuseRoute("the workspace cannot be bound to a route");
    const status = parseNativeHookBootstrap(request.statusBootstrap);
    if (status === undefined || status.backend !== "claude") {
      throw refuseRoute("an explicit Claude status bootstrap is required");
    }
    if (mcpBootstrap === undefined || mcpBootstrap.claudeContinuity !== true) {
      throw refuseRoute("an explicit Claude MCP continuity bootstrap is required");
    }
    // A malformed or cross-backend review bootstrap keeps its ordinary
    // `unavailable` lane outcome and is simply not part of the route.
    const review = request.reviewBootstrap?.backend === "claude" ? request.reviewBootstrap : undefined;
    for (const other of [mcpBootstrap, ...(review === undefined ? [] : [review])]) {
      if (other.socketPath !== status.socketPath || other.generation !== status.generation) {
        throw refuseRoute("every bootstrap must belong to one broker endpoint and generation");
      }
    }
    const { claudeStatusLineOrdering: _ordering, ...registration } = status;
    const bootstraps: LaunchBootstraps = { status: registration, mcp: mcpBootstrap, ...(review === undefined ? {} : { review }) };

    const slot = new RouteSlot(store, storage(), stateRoot, slotId, target.workspace);
    let restore: SavedSlotRestore | undefined;
    if (resumeConversationId !== undefined) {
      restore = await SavedSlotRestore.open({
        slot, target, readAgentJob, failure: restoreFailure, conversationId: resumeConversationId, launchId, wait: request.restoreWait,
      });
      const job = await restore.settleJob();
      if (job?.outcome === "exact-live-job") return restore.attach(job, bootstraps, request.probeInboxCompatibility);
      // This answer authorizes preparation only; the same positive answer is
      // required again right before the initial route is written.
      restore.requireEnded(job);
    }
    const saved = restore?.original;
    const seed = saved?.seed ?? await slot.createSeed();
    if (seed === undefined) throw refuseRoute("the private route seed could not be created");
    const seedPath = saved?.seedPath ?? slot.locator(seed.launchId);
    if (seedPath === undefined) {
      throw refuseRoute("the created seed cannot be carried as an exact route locator");
    }
    return {
      outcome: "pending",
      launch: pendingLaunch({
        slot, seed, seedPath, bootstraps, refuseRoute,
        ...(restore === undefined || resumeConversationId === undefined ? {}
          : { resume: { conversationId: resumeConversationId, restore } }),
      }),
    };
  }

  return Object.freeze({
    admit: (request: WindowsClaudeManagedRouteRequest) => {
      const { target } = request;
      if (!target.plainDefault || !WINDOWS_DIRECT_NATIVE_IMAGE.test(target.file)) return undefined;
      if (request.resumeConversationId === undefined && routingFields(request.routing)?.launchId !== undefined) return undefined;
      return open(request);
    },
  });
}
