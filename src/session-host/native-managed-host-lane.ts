/**
 * #682 startup composition: the production sidebar host's native MCP lane owner
 * for the canonical managed Subtasks Start, Add, Inspect, Continue, Steer,
 * Interrupt, ForceMerge, and MarkClean tools, the canonical one-shot Watch
 * on runs with a current delivery sender, and, when the host
 * supplies its session-tool facts, the canonical SessionHosts and SessionSpawn
 * tools (and, with the messaging fact and a row scope carrying the host's live
 * messaging client, the canonical SessionPeers and SessionSend tools, #1020).
 *
 * Composition only; every rule lives in an existing module:
 * - the host's ONE existing broker is the lane registrar
 *   (`NativeMcpStatusBroker.registerNativeMcpSource`), never a second listener;
 * - the host's persisted stable MCP server name
 *   ({@linkcode readOrCreateNativeMcpServerName}); a refused name means no lane;
 * - the fixed pre-proof discovery catalog is the canonical metadata
 *   ({@linkcode sharedManagedToolDescriptor}) of exactly the actions the
 *   native owner serves; metadata only, it admits no call;
 * - {@linkcode createNativeManagedOwnerCustody} holds the native owner for each
 *   exact proved run, serializes same-tuple successors, and drains on host
 *   shutdown; the owner, its restore, the delegate, and the real
 *   `ExecutionToolManager` keep every admission, policy, and effect rule.
 *
 * One hold per proved run. The lane context's `run` object (identity, not
 * shape) keys exactly one custody hold, acquired at that run's first proved
 * call with the lane's own backend, workspace, and bound conversation.
 * A context without the run proof reaches nothing.
 *
 * Durable owner slot. The manager assigns a fresh runtime row id to every
 * launch, including the restart that resumes a remembered conversation into
 * its existing roster slot, so the runtime row id cannot key durable work.
 * The host's trusted resolver maps the runtime row to its CURRENT roster slot,
 * and that slot is the owner's association key (the owner treats its
 * `identity.rowId` as the store's slot id). A row with no slot binding reaches
 * nothing; the runtime id is never substituted. The hold stays pinned to the
 * runtime row that acquired it, so another row resolving to the same slot can
 * never use it, and every owner-facing call re-proves that the runtime row
 * still resolves to the same slot. Every call first awaits the
 * run's single preparation (bounded only by that request's own cancellation),
 * so a bound lane never lists an empty catalog while its restore is still
 * running; a preparation that is not ready lists nothing and answers every
 * call as not exposed.
 *
 * Host facts. Settings come from the host's own startup environment snapshot
 * and canonical native agent directory (the same source the local settings
 * editor reads), the Pi facts from the host's resolved Pi executable, admitted
 * version, and the exact arguments it forwards to Pi. Model scope: the host
 * may pass the selectors of its offline settings catalog for the same Pi
 * facts (no authenticated availability claim and no Pi process), forwarded to
 * every owner; without them the controller's default scope is empty, so a Pi
 * model reviewer selection stays unresolvable (fails closed) and only
 * configured external reviewers resolve. Pi workers and in-scope Pi
 * reviewers launch through the owner's admitted Pi executable. Native
 * codemode availability is not owner-confirmed here, so it stays withheld.
 *
 * Supported configurations only. The lane is armed only on a platform whose
 * native MCP launch preparation can arm a relay (Linux, macOS, and Windows;
 * any other platform declines), and only when the host's startup settings snapshot is
 * available and its worker catalog is non-empty and every external worker
 * resolves to an execution-capable agent by the same rule `ExecutionToolManager.sync()` uses
 * to expose the tools. Otherwise no lane is armed, no server name is minted,
 * and every launch stays exactly as without one. The owner still re-reads and
 * re-checks the settings at construction and at every Start.
 *
 * Session tools. SessionHosts and SessionSpawn ride the same armed lane (the
 * activation policy above is unchanged) through
 * {@linkcode createNativeSessionToolDelegate}, resolved by the host's trusted
 * `InstanceManager.nativeSessionToolScope`. A session-tool call never touches
 * the managed owner: no hold, slot, restore, or execution manager is consulted,
 * and the delegate receives the ORIGINAL proved lane context the manager issued
 * (never the slot-keyed owner view), because the manager honors only its own
 * in-flight context object. Each list and call re-resolves the exact row's
 * current routed authority, so nothing is granted before proof. A proved
 * `tools/list` is ONE response that also carries Start/Add/Inspect, so it keeps the
 * managed rule above: on a slot-bound row it answers once that run's single
 * preparation settles (or the request is cancelled), whatever the outcome; the
 * session entries depend on that settling, never on a successful restore. Their
 * early discovery entries come from the canonical metadata builders
 * ({@linkcode sessionHostsToolMetadata}, {@linkcode sessionSpawnToolMetadata})
 * for the host's startup facts: the same declarations Main gives the manager and
 * its title-space snapshot at startup, worded as such (see
 * {@linkcode nativeSessionToolPreProofTools}). Like the managed entries, they are
 * metadata only and admit no call.
 *
 * Claude completion delivery. Given the host's trusted, owner-only Claude
 * inbox accessor ({@linkcode NativeManagedHostLaneClaudeInbox}, Main passes
 * `InstanceManager.nativeClaudeInboxSender`), each Claude hold's owner receives
 * ONE run-bound `nativeEventSink` (no new event abstraction: the canonical
 * {@linkcode ManagedNativeEventSink}), which then is the sole transport for that
 * owner's canonical outcome events. The sink is scoped to the subscription, not
 * to the MCP request that acquired the hold: it captures the trusted RUNTIME row
 * id, the exact run object, and the bound conversation at acquisition (never the
 * persisted slot as a target), and per event re-proves, in order, that the run
 * is current, the runtime row still resolves to the hold's slot, and the
 * manager's sender for THAT runtime row is current and bound to the same
 * conversation. Anything else sends nothing: a successor run, another row, a
 * different conversation, or a revoked binding is never targeted instead, and
 * there is no PTY fallback. When the accessor also offers the OPTIONAL
 * `waitForSender` and an event finds no current sender, the sink awaits it once,
 * before any socket write, bounded by the run's own revocation, and then re-proves
 * the same run, slot, and exact sender once: still nothing sends nothing, and an
 * attempt that started is never waited for or retried. One send attempt per
 * event, serialized per run and
 * cancelled by the run's own revocation signal; its result is never a delivery
 * claim (`sent_unconfirmed` is the best outcome), a refused or unknown attempt
 * is a sink failure (the canonical one-shot diagnostic, which reaches only an
 * owner `notify`, and this lane wires none), and nothing is retried or replayed.
 * Every hold without the accessor gets no sink and stays exactly as before.
 *
 * Codex completion delivery. Given the host's trusted, owner-only Codex
 * callback accessor ({@linkcode NativeManagedHostLaneCodexCallback}, Main
 * passes `InstanceManager.nativeCodexCallbackSender`), each Codex hold's owner
 * receives ONE run-bound `nativeEventSink` of the same canonical shape. It
 * captures the trusted runtime row id, the exact run object, and the bound
 * conversation at acquisition, exactly like the Claude sink, and per event
 * re-proves, in order: the run is current, the runtime row still resolves to
 * the hold's slot, and the manager's sender for THAT row is current and bound
 * to the same conversation (the owned root thread). The first such sender is
 * pinned: a later different sender (another lane, lease, or generation) is
 * never targeted. Canonical outcomes (completion, failure, and the existing
 * eligible state wakes) and one-shot Watch checkpoints are delivered alike,
 * under the same fences. Each event makes one attempt
 * through the sender's landed transport and composer (busy steer or idle
 * queue, re-proved at the write edge, closed right after), serialized per run
 * and cancelled by the run's own revocation. `sent-unconfirmed` and
 * `turn-started` are the best outcomes and never a read receipt; a
 * not-delivered or unknown attempt is a sink failure, never retried, and
 * there is no PTY, approval-reply, or `turn/start` fallback.
 *
 * Both sinks tag the event content with one reserved first line
 * ({@linkcode formatManagedPrompt}), so a notification that the provider reports
 * through UserPromptSubmit can be told apart from a user prompt.
 *
 * Watch. Given either accessor, the lane's fixed `deliveryTools` catalog is
 * the canonical Watch metadata ({@linkcode nativeManagedHostLaneDeliveryTools}),
 * which the instance manager appends to metadata-only discovery only for a run
 * that kept its lane and its own verified delivery receipt (and, on the Codex
 * handshake seam only, to the owner's own proved answer while the lane is bound
 * to the candidate thread before its root binds). Every call, and otherwise
 * proved discovery, are the owner's: each hold that receives a sink also receives
 * that sink's run-bound `watchDeliveryCurrent` predicate, which re-proves, in
 * the sink's own order and without side effects, that the run is current, the
 * runtime row still resolves to the hold's slot, and the row's sender is
 * current and bound to the same conversation (Codex: and is the pinned sender
 * once one is pinned). The owner's live call policy reads it for discovery and
 * synchronously immediately before each Watch admission, so a run without a
 * live sender neither lists nor arms Watch, and a refused call leaves an
 * already armed watch untouched. An armed watch reuses the controller's single
 * per-execution timer and supersession; its checkpoint takes the sink's one
 * attempt (never a guaranteed turn), with no retry. Watch never rides the
 * session tools, and a hold without a sink has no Watch.
 *
 * Lost-sender disclosure (#822). Each hold with a sink also gets one
 * {@linkcode NativeCallbackDeliveryHealth} tracker. The sink reports every
 * attempt's outcome to it, and every proved listing and every proved managed or
 * session tool call of a held run observes the sink's `current` predicate. A channel that was
 * observed working and is then missing, or that positively fails an event,
 * starts an episode, an outage or a pause (#1060): the host's
 * `onCallbackDelivery` receives each report (for its private diagnostics log and
 * the row's session card), and the tool result carries the tracker's model notice. This
 * adds no delivery path: nothing is queued, resent, or summarized, and no
 * fallback channel exists.
 *
 * Restore notices (#1337). A restore usually finishes before the run has a
 * current sender. The manager keeps the notice of each task that restore paused,
 * and the lane asks it to send them, through the sink above, once the sender is
 * current: when preparation settles, on a proved request, or on a row change.
 *
 * Managed activity projection. The lane's optional `activity` view
 * ({@linkcode NativeMcpLaneActivity}) reports each exact held run's managed task
 * contribution from the owning controller's canonical census
 * (`ExecutionToolManager.activityCensus()`); this module keeps no task counter,
 * only the last fresh census read per run, re-read on every census signal.
 * Per run: no hold is `none`. A preparation that did not settle `ready`
 * (failed, unavailable, stale, or refused, with or without a retained manager)
 * is `unknown` for good: no census but a ready one is read, and a clean custody
 * settlement without a ready manager never proves the restore found no work.
 * A ready, non-retiring run keeps its last published count during a refresh,
 * including a `settling` read (the owner's own pending save or admission,
 * which signals again when it settles; never a count, never zero).
 * While its preparation or first read is pending, a run keeps the `none` the row
 * showed before the hold, unless an earlier run of the slot has not handed its
 * work back cleanly, which is `unknown`.
 * An unsuperseded incomplete read makes it `unknown`, as do an absent census or
 * retirement with its handoff still under way. A ready
 * run's clean handoff is `none` (its work
 * was handed back to the durable store); a failed one stays `unknown`. A transition notifies with the exact run object,
 * so the manager redraws only the row whose current run it is. Nothing here
 * polls or changes Stop, ownership, or any handoff. Its `readCurrent` (#824) is
 * the review lane's Stop-time read: one fresh census read of exactly that run,
 * taken now rather than the last published value. A never-held run is `none`,
 * a clean handoff `none`, and a pending, settling, incomplete, failed,
 * retiring, or mid-read-superseded read `unknown`.
 *
 * Out of scope: new settings, delivery retry or fallback, and any launch approval change.
 */
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";

import { externalAgentCatalog, externalAgentSupportsExecution, resolvedWorkerResources, type ReviewGateConfig } from "../config";
import type { HostActivityCensus, HostActivityCensusRead } from "../execution/background-controller";
import { sharedManagedToolDescriptor, type ExecutionToolManager, type SharedManagedToolAction } from "../execution/tool";
import { SESSION_HOSTS_TOOL_NAME, sessionHostsToolMetadata } from "./hosts-tool";
import type { ManagedNativeEvent, ManagedNativeEventSink } from "../execution/wake-delivery";
import {
  createNativeCallbackDeliveryHealth,
  type NativeCallbackDeliveryEvent,
  type NativeCallbackDeliveryHealth,
  type NativeCallbackDeliveryHealthReport,
} from "./native-callback-delivery-health";
import { NATIVE_CALLBACK_USER_INTERRUPTED } from "./native-callback-delivery-state";
import type {
  NativeCallbackSenderLoss,
  NativeClaudeInboxSender,
  NativeCodexCallbackSender,
  NativeMcpLaneActivity,
  NativeMcpLaneActivityContribution,
  NativeMcpLaneContext,
  NativeMcpLaneDelegate,
  NativeMcpLaneOwner,
  NativeMcpLaneRunScope,
  NativeMcpLaneToolCall,
  NativeMcpSourceRegistrar,
} from "./instances";
import { sendClaudeInboxMessage } from "./native-claude-inbox-delivery";
import { readNativeManagedAssociations } from "./native-managed-association-store";
import type {
  NativeManagedConversationOwnerOptions,
  NativeManagedConversationPiHost,
} from "./native-managed-conversation-owner";
import {
  createNativeManagedOwnerCustody,
  type NativeManagedOwnerCustody,
  type NativeManagedOwnerCustodyDrainResult,
  type NativeManagedOwnerCustodyOptions,
  type NativeManagedOwnerCustodyPrepareResult,
  type NativeManagedOwnerHandoff,
  type NativeManagedOwnerHold,
} from "./native-managed-owner-custody";
import { nativeManagedOwnerRestoreNotice } from "./native-managed-owner-restore";
import { formatManagedPrompt } from "./native-managed-prompt";
import { ManagedReviewContinuations } from "./native-review-continuations";
import { readOrCreateNativeMcpServerName, type NativeMcpServerNameResult } from "./native-mcp-server-name";
import type { NativeMcpCallToolResult, NativeMcpToolDescriptor } from "./native-mcp-stdio";
import type { NativeWorkerToolPolicyDependencies } from "./native-worker-tool-policy";
import { createNativeSessionToolDelegate, type NativeSessionToolHostResolver } from "./native-session-tool-delegate";
import { readPersistedReviewGateSnapshot, type PersistedReviewGateSource } from "./persisted-review-gate-snapshot";
import { logApplicationEvent, type ApplicationEvent } from "./application-events";
import type { NativeCodexManagedDeliveryResult } from "./native-codex-managed-delivery";
import { sessionHostStateDir } from "./roster-store";
import { SESSION_SPAWN_TOOL_NAME, sessionSpawnToolMetadata } from "./spawn-tool";
import { SESSION_PEER_TOOL_NAMES, sessionPeersToolMetadata, sessionSendToolMetadata } from "./session-peer-tools";

/** The shared actions the native owner serves on its lane (Start, Add, Inspect, Continue, Steer, Interrupt, ForceMerge, MarkClean, and Models only). */
export const NATIVE_MANAGED_HOST_LANE_ACTIONS: readonly SharedManagedToolAction[] = Object.freeze([
  "start", "add", "inspect", "continue", "steer", "interrupt", "force_merge", "mark_clean", "models",
]);

/**
 * The shared actions offered only on runs with a current delivery sender
 * (Watch only), listed through the receipt-gated `deliveryTools` catalog.
 */
export const NATIVE_MANAGED_HOST_LANE_DELIVERY_ACTIONS: readonly SharedManagedToolAction[] = Object.freeze(["watch"]);

const STALE_REQUEST = "session-host: the native managed-tool request ended before its owner was prepared";

/** Why the host armed no native managed lane; every launch then stays unchanged. */
export type NativeManagedHostLaneUnavailableReason =
  /** Native MCP launch preparation declines this platform (anything but Linux, macOS, or Windows). */
  | "platform-unsupported"
  /** The broker carries no native MCP family. */
  | "no-registrar"
  /** The persisted stable server name was refused; no fixed or fresh name is substituted. */
  | "server-name-refused"
  /** The canonical session-host state root could not be established. */
  | "state-root-unavailable"
  /** The saved settings are disabled, unavailable, or invalid. */
  | "settings-unavailable"
  /** The worker catalog is empty or names an external agent that cannot execute. */
  | "unsupported-workers";

export interface NativeManagedHostLane {
  /** Pass as `InstanceManagerOptions.nativeMcpLane`. */
  readonly lane: NativeMcpLaneOwner;
  /**
   * Host shutdown: close admissions, retire every hold, await every handoff.
   * Never rejects. A non-clean result carries the custody's closed shutdown
   * diagnostics (failing stage, closed reason, backend, and roster slot row of
   * each failed tuple) for the host to report; the lane adds nothing to them and
   * they never carry an error message, path, prompt, or provider content.
   */
  drain(options?: { readonly signal?: AbortSignal }): Promise<NativeManagedOwnerCustodyDrainResult>;
  /** Existing removed-slot owners must finish their last write before pruning. */
  awaitRemovedSlotHandoffs?(retained: ReadonlySet<string>): Promise<void>;
  /**
   * #1060: a row changed, so re-read whether its open lost-callback episode is
   * over. It can only end one; it starts no episode and never replays an event.
   * #1337: it also sends the restore notices that waited for a sender. Call it from the manager's change notice. Never throws.
   */
  recheckCallbackDelivery?(rowId: string): void;
}

export type NativeManagedHostLaneResult =
  | { readonly status: "armed"; readonly host: NativeManagedHostLane }
  | { readonly status: "unavailable"; readonly reason: NativeManagedHostLaneUnavailableReason };

/**
 * The host's descriptive startup facts for the native session tools. They must be
 * the same declarations the host gives the `InstanceManager` whose
 * `nativeSessionToolScope` is the resolver; they shape early discovery only and
 * grant nothing.
 */
export interface NativeManagedHostLaneSessionToolFacts {
  /** The host's sidebar title-space snapshot at startup (`getSidebarTitleColumns`). */
  readonly titleColumns: number;
  /** The manager receives `onSessionHostsRequest` beside its routed spawn handler. */
  readonly inspection: boolean;
  /** The manager receives `routedSpawnCreateWorkspace: true`. */
  readonly createWorkspace: boolean;
  /**
   * OPTIONAL (#857): the manager also receives `routedSpawnCloneWorkspace: true`
   * beside `routedSpawnCreateWorkspace: true`, so SessionSpawn is described early
   * with the explicit clone request. Absent or false (or without
   * {@link createWorkspace}) describes no clone; it never grants, and the proved
   * listing still follows each row's actual capability.
   */
  readonly cloneWorkspace?: boolean;
  /**
   * OPTIONAL (#1020): the manager's scope may carry the host's live peer
   * messaging client for eligible top-level rows, so SessionPeers and
   * SessionSend are described early. Absent or false lists neither early; it
   * never grants, and the proved listing still follows each row's actual scope.
   */
  readonly messaging?: boolean;
}

/**
 * The OPTIONAL Claude inbox accessor for canonical completion delivery. It must
 * be the host manager's own `InstanceManager.nativeClaudeInboxSender`: trusted,
 * synchronous, side-effect free, and keyed by the RUNTIME row id together with
 * the hold's exact bound conversation (an accessor reading the row alone stays
 * compatible). Undefined means no sender for that row and conversation right
 * now; any sender returned is still re-proved for the exact conversation and
 * currency.
 */
export interface NativeManagedHostLaneClaudeInbox {
  readonly senderFor: (rowId: string, conversationId: string) => NativeClaudeInboxSender | undefined;
  /**
   * OPTIONAL #822 diagnostic label for a missing sender (the manager's
   * `nativeClaudeInboxSenderLoss`). Never a fence; absent means unlabelled.
   */
  readonly lossFor?: (rowId: string) => NativeCallbackSenderLoss | undefined;
  /**
   * OPTIONAL trusted continuity handoff wait. Awaited at most once per event,
   * only when that event finds no current sender and before any socket write;
   * it should settle at once unless the row is in an actual trusted handoff for
   * this exact conversation, stay bounded, and honour `signal` (the run's own
   * revocation, which also releases the sink). It is never a fence: afterwards
   * the run, slot, and exact sender are re-proved once, and a rejection sends
   * nothing.
   */
  readonly waitForSender?: (rowId: string, conversationId: string, signal: AbortSignal) => Promise<void>;
}

/**
 * The OPTIONAL Codex callback accessor for canonical completion delivery. It
 * must be the host manager's own `InstanceManager.nativeCodexCallbackSender`:
 * trusted, synchronous, side-effect free, and keyed by the RUNTIME row id.
 * Undefined means no sender for that row right now.
 */
export interface NativeManagedHostLaneCodexCallback {
  readonly senderFor: (rowId: string) => NativeCodexCallbackSender | undefined;
  readonly waitForSender?: (rowId: string, conversationId: string, signal: AbortSignal) => Promise<void>;
  /**
   * OPTIONAL #822 diagnostic label for a missing sender (the manager's
   * `nativeCodexCallbackSenderLoss`). Never a fence; absent means unlabelled.
   */
  readonly lossFor?: (rowId: string) => NativeCallbackSenderLoss | undefined;
}

/** #822: one callback-delivery health report of one held run, for the host's log and notices. */
export interface NativeManagedHostLaneCallbackReport {
  readonly backend: NativeMcpLaneContext["backend"];
  /** The runtime row id (the host's instance id). */
  readonly rowId: string;
  /** The durable roster slot of that row. */
  readonly slotId: string;
  readonly report: NativeCallbackDeliveryHealthReport;
}

/** The OPTIONAL native SessionHosts/SessionSpawn wiring of the armed lane. */
export interface NativeManagedHostLaneSessionTools {
  /**
   * Trusted, synchronous resolver: the host manager's own
   * `InstanceManager.nativeSessionToolScope`, called with the original proved
   * lane context. Undefined means neither tool exists for that call.
   */
  readonly resolveScope: NativeSessionToolHostResolver;
  /** Descriptive startup facts for the early discovery catalog. */
  readonly startup: NativeManagedHostLaneSessionToolFacts;
}

export interface NativeManagedHostLaneInput {
  /** The host's platform; only Linux, macOS, and Windows native launches can arm the relay. */
  readonly platform: NodeJS.Platform;
  /** The host's ONE status broker; armed only when it carries `registerNativeMcpSource`. */
  readonly broker: unknown;
  /**
   * Canonical real path of the agent directory this host exclusively owns
   * (`HostStateHandle.agentDir`). The server name and the owner association
   * store live in its private session-host state directory.
   */
  readonly ownedAgentDir: string;
  /**
   * Trusted host resolver: a runtime manager row id to its current durable
   * roster slot id, or undefined when the host holds no binding for it.
   * Synchronous and side-effect free.
   */
  readonly resolveSlotId: (rowId: string) => string | undefined;
  /** One bounded restore notice per affected current owner, separate from tool discovery. */
  readonly onRestoreNotice?: (backend: NativeMcpLaneContext["backend"], slotId: string, message: string) => void;
  /**
   * OPTIONAL #822 lost-sender disclosure: every callback-delivery health report
   * of a held run with a sink (see the module note). A throw is contained.
   */
  readonly onCallbackDelivery?: (report: NativeManagedHostLaneCallbackReport) => void;
  /** Host settings source: startup env snapshot and canonical native agent directory. */
  readonly settings: PersistedReviewGateSource;
  /** The host's resolved Pi executable, admitted version, and forwarded arguments. */
  readonly pi: NativeManagedConversationPiHost;
  /**
   * OPTIONAL host model scope selectors (offline catalog of the same Pi
   * facts), forwarded to every owner for scoped worker and reviewer routing.
   * Absence keeps owners without a scope.
   */
  readonly scopedModels?: readonly string[];
  /**
   * OPTIONAL SessionHosts/SessionSpawn wiring on the same armed lane. Absence (or
   * an invalid value) keeps the lane exactly Start/Add/Inspect.
   */
  readonly sessionTools?: NativeManagedHostLaneSessionTools;
  /**
   * OPTIONAL Claude completion delivery through the exact run's inbox sender.
   * Absence (or an invalid value) gives no hold a sink: every owner stays
   * exactly as without one.
   */
  readonly claudeInbox?: NativeManagedHostLaneClaudeInbox;
  /**
   * OPTIONAL Codex completion delivery through the exact run's callback sender.
   * Absence (or an invalid value) gives no Codex hold a sink.
   */
  readonly codexCallback?: NativeManagedHostLaneCodexCallback;
  /** Test-only seams; production callers never pass hooks. */
  readonly testHooks?: {
    readonly ceiling?: NativeWorkerToolPolicyDependencies;
    readonly createOwner?: NonNullable<NativeManagedOwnerCustodyOptions["testHooks"]>["createOwner"];
    readonly readOrCreateServerName?: (agentDir: string) => NativeMcpServerNameResult;
  };
}

/**
 * The canonical pre-proof catalog of exactly the actions the owner serves, then,
 * given the host's session-tool startup facts, the session tools those facts
 * describe ({@linkcode nativeSessionToolPreProofTools}).
 */
export function nativeManagedHostLanePreProofTools(sessionTools?: NativeManagedHostLaneSessionToolFacts): NativeMcpToolDescriptor[] {
  const managed = NATIVE_MANAGED_HOST_LANE_ACTIONS.map((action) => {
    const descriptor = sharedManagedToolDescriptor(action);
    return { name: descriptor.name, description: descriptor.description, inputSchema: descriptor.parameters };
  });
  return sessionTools === undefined ? managed : [...managed, ...nativeSessionToolPreProofTools(sessionTools)];
}

/**
 * The canonical metadata of the delivery-gated actions, for the lane's
 * receipt-gated `deliveryTools` discovery catalog. Metadata only; it admits no
 * call.
 */
export function nativeManagedHostLaneDeliveryTools(): NativeMcpToolDescriptor[] {
  return NATIVE_MANAGED_HOST_LANE_DELIVERY_ACTIONS.map((action) => {
    const descriptor = sharedManagedToolDescriptor(action);
    return { name: descriptor.name, description: descriptor.description, inputSchema: descriptor.parameters };
  });
}

/**
 * The canonical early metadata of the session tools a native lane scope carries
 * for these host facts, in the delegate's listing order: SessionHosts only with
 * the inspection, SessionSpawn (always routed on a native lane) only with a valid
 * title-space snapshot. Metadata only; it admits no call.
 *
 * Two bounded differences from the proved definitions, both forced by the
 * manager's constructor-fixed pre-proof catalog:
 * - SessionSpawn's title-space wording names the HOST-STARTUP snapshot (the
 *   catalog cannot follow a resize before a later launch); exact launch-time
 *   wording would need a per-launch metadata source in `InstanceManager`.
 * - SessionHosts carries name, description, and input schema only:
 *   `copyNativeMcpPreProofTools` accepts no `outputSchema` or `annotations`.
 *   The proved listing carries both.
 */
export function nativeSessionToolPreProofTools(facts: NativeManagedHostLaneSessionToolFacts): NativeMcpToolDescriptor[] {
  // SessionPeers/SessionSend (#1020) follow, only with the messaging fact; their
  // early entries likewise carry name, description, and input schema only.
  const tools: NativeMcpToolDescriptor[] = [];
  if (facts.inspection === true) {
    const hosts = sessionHostsToolMetadata();
    tools.push({ name: hosts.name, description: hosts.description, inputSchema: structuredClone(hosts.parameters) });
  }
  const spawn = sessionSpawnToolMetadata({
    titleColumns: facts.titleColumns,
    routing: true,
    inspection: facts.inspection === true,
    createWorkspace: facts.createWorkspace === true,
    cloneWorkspace: facts.createWorkspace === true && facts.cloneWorkspace === true,
    // Fixed once at host startup and answered for every later launch: the
    // wording names the startup snapshot, never a launch it cannot describe.
    titleSnapshot: "host-startup",
  });
  if (spawn !== undefined) {
    tools.push({ name: spawn.name, description: spawn.description, inputSchema: structuredClone(spawn.parameters) });
  }
  if (facts.messaging === true) {
    for (const metadata of [sessionPeersToolMetadata(), sessionSendToolMetadata()]) {
      tools.push({ name: metadata.name, description: metadata.description, inputSchema: structuredClone(metadata.parameters) });
    }
  }
  return tools;
}

/** The session-tool names, routed only to the session-tool delegate. */
const SESSION_TOOL_NAMES: ReadonlySet<string> = new Set([SESSION_HOSTS_TOOL_NAME, SESSION_SPAWN_TOOL_NAME, ...SESSION_PEER_TOOL_NAMES]);

/** The session-tool wiring bound once, or undefined when absent or invalid (fails closed). */
function bindSessionTools(value: unknown): NativeManagedHostLaneSessionTools | undefined {
  try {
    if (typeof value !== "object" || value === null) return undefined;
    const { resolveScope, startup } = value as Partial<NativeManagedHostLaneSessionTools>;
    if (typeof resolveScope !== "function" || typeof startup !== "object" || startup === null) return undefined;
    const { titleColumns, inspection, createWorkspace, cloneWorkspace, messaging } = startup;
    if (typeof titleColumns !== "number" || typeof inspection !== "boolean" || typeof createWorkspace !== "boolean") return undefined;
    if (messaging !== undefined && typeof messaging !== "boolean") return undefined;
    // Clone extends creation: a malformed fact, or one without creation, fails closed.
    if (cloneWorkspace !== undefined && (typeof cloneWorkspace !== "boolean" || (cloneWorkspace && !createWorkspace))) return undefined;
    return Object.freeze({
      resolveScope,
      startup: Object.freeze({
        titleColumns,
        inspection,
        createWorkspace,
        ...(cloneWorkspace === true ? { cloneWorkspace: true } : {}),
        ...(messaging === true ? { messaging: true } : {}),
      }),
    });
  } catch {
    return undefined;
  }
}

/** The Claude inbox accessor bound once, or undefined when absent or invalid (fails closed). */
function bindClaudeInbox(value: unknown): NativeManagedHostLaneClaudeInbox | undefined {
  try {
    if (typeof value !== "object" || value === null) return undefined;
    const { senderFor, lossFor, waitForSender } = value as Partial<NativeManagedHostLaneClaudeInbox>;
    if (typeof senderFor !== "function") return undefined;
    return Object.freeze({
      senderFor,
      ...(typeof lossFor === "function" ? { lossFor } : {}),
      ...(typeof waitForSender === "function" ? { waitForSender } : {}),
    });
  } catch {
    return undefined;
  }
}

/** The Codex callback accessor bound once, or undefined when absent or invalid (fails closed). */
function bindCodexCallback(value: unknown): NativeManagedHostLaneCodexCallback | undefined {
  try {
    if (typeof value !== "object" || value === null) return undefined;
    const { senderFor, lossFor, waitForSender } = value as Partial<NativeManagedHostLaneCodexCallback>;
    if (typeof senderFor !== "function") return undefined;
    return Object.freeze({ senderFor, ...(typeof lossFor === "function" ? { lossFor } : {}),
      ...(typeof waitForSender === "function" ? { waitForSender } : {}) });
  } catch {
    return undefined;
  }
}

/** The exact current Codex sender of one runtime row for one conversation, or undefined. Fails closed. */
function currentCodexSender(
  callback: NativeManagedHostLaneCodexCallback,
  rowId: string,
  conversationId: string,
): NativeCodexCallbackSender | undefined {
  try {
    const sender = callback.senderFor(rowId);
    if (typeof sender !== "object" || sender === null) return undefined;
    return sender.conversationId === conversationId && sender.isCurrent() === true && typeof sender.deliver === "function"
      ? sender
      : undefined;
  } catch {
    return undefined;
  }
}

/** The run scope's own currency, never a request's. Fails closed. */
function runCurrent(run: NativeMcpLaneRunScope): boolean {
  try {
    return !run.signal.aborted && run.isCurrent() === true;
  } catch {
    return false;
  }
}

/** The exact bound sender of one runtime row, or undefined. Fails closed. */
function currentSender(inbox: NativeManagedHostLaneClaudeInbox, rowId: string, conversationId: string): NativeClaudeInboxSender | undefined {
  try {
    const sender = inbox.senderFor(rowId, conversationId);
    if (typeof sender !== "object" || sender === null) return undefined;
    return sender.conversationId === conversationId && sender.isCurrent() === true ? sender : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Await the accessor's optional handoff wait once, released early by the run's
 * own revocation so it never outlives the run. True only when the wait settled
 * normally while the run was still live; a missing wait, a throw, a rejection,
 * or revocation is false (nothing to re-read). Never throws.
 */
async function awaitHandoff(
  wait: NonNullable<NativeManagedHostLaneClaudeInbox["waitForSender"]>,
  rowId: string,
  conversationId: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  let onAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<false>((resolve) => {
      onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const waited = Promise.resolve(wait(rowId, conversationId, signal)).then(() => true, () => false);
    return (await Promise.race([waited, aborted])) && !signal.aborted;
  } catch {
    return false;
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/** #822: the accessor's diagnostic label for a missing sender, or a fixed fallback. Never throws. */
function senderLoss(
  accessor: { readonly lossFor?: (rowId: string) => NativeCallbackSenderLoss | undefined },
  rowId: string,
  fallback: string,
): NativeCallbackSenderLoss {
  try {
    const loss = accessor.lossFor?.(rowId);
    if (typeof loss === "object" && loss !== null && typeof loss.reason === "string") {
      return typeof loss.lostAt === "number" ? { reason: loss.reason, lostAt: loss.lostAt } : { reason: loss.reason };
    }
  } catch {
    // Unlabelled.
  }
  return { reason: fallback };
}

/**
 * #1060: whether a not-delivered attempt was refused by a fence that also closes on
 * a user stop. Transport failures and provider answers are never that fence.
 */
function codexStopFenceRefused(result: Awaited<ReturnType<NativeCodexCallbackSender["deliver"]>>): boolean {
  if (result.route === "precheck-declined") return result.reason === "not-current" || result.reason === "user-stopped";
  if (result.route === "transport-unavailable") return result.code === "lease-not-current";
  return result.outcome.route === "declined" && result.outcome.reason === "user-stopped";
}

/** #822: which managed event an attempt carried. */
function eventKindOf(event: ManagedNativeEvent): NativeCallbackDeliveryEvent {
  return event.customType === "pi-review-subtask-watch" ? "watch" : "task";
}

/** #822: a tool result with one model notice appended as a final text block. Never throws. */
function withModelNotice(result: NativeMcpCallToolResult | undefined, notice: string | undefined): NativeMcpCallToolResult | undefined {
  if (result === undefined || notice === undefined) return result;
  try {
    if (!Array.isArray(result.content)) return result;
    return { ...result, content: [...result.content, { type: "text", text: notice }] };
  } catch {
    return result;
  }
}

/* ------------------------------------------------------------------------- *
 * Operational callback logging (application-events, operational metadata only)
 * ------------------------------------------------------------------------- */

type ApplicationReason = NonNullable<ApplicationEvent["reason"]>;
type ApplicationOutcome = NonNullable<ApplicationEvent["outcome"]>;
type ApplicationKind = NonNullable<ApplicationEvent["kind"]>;

interface CallbackEventDetails {
  readonly kind?: ApplicationKind;
  readonly executionId?: string;
  readonly taskId?: string;
  readonly count?: number;
}

interface CallbackAttemptLog {
  noteWaitMs(ms: number): void;
  terminal(input: {
    readonly event: "callback.delivery" | "callback.missed";
    readonly level: "info" | "warn" | "error";
    readonly outcome: ApplicationOutcome;
    readonly reason?: ApplicationReason;
  }): void;
  unexpectedFailure(): void;
}

/** Only fixed metadata from a canonical managed event: never content or diagnostics. */
function callbackEventDetails(event: ManagedNativeEvent): CallbackEventDetails {
  try {
    if (event.customType === "pi-review-subtask-watch") {
      const executions = Array.isArray(event.executions) ? event.executions : [];
      const ids = new Set<string>();
      for (const execution of executions) {
        const id = execution?.executionId;
        if (typeof id === "string" && id !== "") ids.add(id);
      }
      const watchedTask = (executions[0] as { watchTask?: { taskId?: unknown } } | undefined)?.watchTask?.taskId;
      return {
        kind: "watch",
        ...(ids.size === 1 ? { executionId: [...ids][0]! } : {}),
        ...(executions.length === 1 && typeof watchedTask === "string" && watchedTask !== "" ? { taskId: watchedTask } : {}),
        count: executions.length,
      };
    }
    if (event.customType === "pi-review-subtask-event") {
      const kind = event.kind === "completion" || event.kind === "failure" || event.kind === "state" || event.kind === "attention"
        ? event.kind
        : undefined;
      const executionId = typeof event.executionId === "string" && event.executionId !== "" ? event.executionId : undefined;
      const taskId = typeof event.taskId === "string" && event.taskId !== "" ? event.taskId : undefined;
      return {
        ...(kind === undefined ? {} : { kind }),
        ...(executionId === undefined ? {} : { executionId }),
        ...(taskId === undefined ? {} : { taskId }),
      };
    }
  } catch {
    // Malformed metadata is omitted rather than echoed.
  }
  return {};
}

/** Closed provider-code mapping: an unrecognized code becomes a fixed token. */
function claudeRefusedApplicationReason(reason: string): ApplicationReason {
  switch (reason.replace(/_/g, "-")) {
    case "invalid-capability":
    case "invalid-options":
    case "invalid-message":
    case "endpoint-mismatch":
    case "unexpected-reply":
      return "invalid";
    case "unsupported-platform": return "unsupported";
    case "message-too-large": return "oversized";
    case "not-current": return "stale";
    case "endpoint-unavailable": return "unavailable";
    case "endpoint-unprotected": return "ownership";
    case "connect-failed": return "transport";
    case "deadline-exceeded": return "timeout";
    case "cancelled": return "cancelled";
    default: return "other";
  }
}

/** Closed provider-code mapping for a Claude unknown send outcome. */
function claudeUnknownApplicationReason(reason: string): ApplicationReason {
  switch (reason.replace(/_/g, "-")) {
    case "disconnected": return "disconnected";
    case "unexpected-reply": return "invalid";
    case "deadline-exceeded": return "timeout";
    case "cancelled": return "cancelled";
    default: return "other";
  }
}

/** Closed provider-code mapping for Codex callback causes (precheck, transport, composition). */
function codexCallbackCodeApplicationReason(code: string): ApplicationReason {
  switch (code) {
    case "aborted":
    case "cancelled":
      return "cancelled";
    case "not-current":
    case "lease-not-current":
    case "facts-stale":
    case "target-stale":
    case "turn-mismatch":
      return "stale";
    case "facts-unknown":
    case "not-deleted":
      return "incomplete";
    case "user-stopped":
      return "interrupted";
    case "options-invalid":
    case "endpoint-invalid":
    case "binding":
    case "input-invalid":
    case "composer-invalid":
    case "malformed-acceptance":
    case "malformed-error":
    case "acceptance-turn-mismatch":
    case "malformed-response":
    case "identity-mismatch":
    case "endpoint-unsupported":
    case "rejected-input":
      return "invalid";
    case "lane-untrusted":
      return "ownership";
    case "capability-unsupported":
    case "not-steerable":
    case "unsupported":
      return "unsupported";
    case "readiness-failed":
      return "not-ready";
    case "queue-add-not-sent":
    case "lane-not-sent":
      return "delivery-failed";
    case "handshake":
      return "transport";
    case "timeout":
      return "timeout";
    case "rejected":
      return "rejected";
    case "in-flight":
    case "submission-capacity":
      return "overload";
    case "closed":
    case "closed-after-send":
      return "disconnected";
    case "write":
    case "transport-error":
      return "transport";
    case "lane-fault":
    case "fault":
    case "error-response":
    case "unclassified":
      return "error";
    case "target-unknown":
    case "no-active-turn":
    case "thread-not-found":
    case "row-absent":
      return "no-target";
    case "busy-steer":
    case "idle-queue":
    case "idle-race-steer":
      return "delivery-failed";
    default:
      return "other";
  }
}

/** Closed mapping for a Codex positive not-delivered result. */
function codexNotDeliveredApplicationReason(result: NativeCodexManagedDeliveryResult): ApplicationReason {
  if (result.route === "precheck-declined") return codexCallbackCodeApplicationReason(result.reason);
  if (result.route === "transport-unavailable") return codexCallbackCodeApplicationReason(result.code);
  if (result.route !== "composed") return "other";
  const outcome = result.outcome;
  if (outcome.route === "declined") return codexCallbackCodeApplicationReason(outcome.reason);
  if (outcome.route === "busy-steer" || outcome.route === "idle-race-steer") {
    if (outcome.steer.status === "refused") return codexCallbackCodeApplicationReason(outcome.steer.code);
    if (outcome.steer.status === "rejected") return codexCallbackCodeApplicationReason(outcome.steer.reason);
  }
  if (outcome.route === "idle-queue") {
    if (outcome.idle.kind === "unsupported") return "unsupported";
    if (outcome.idle.kind === "rejected-input") return "invalid";
  }
  return codexCallbackCodeApplicationReason(outcome.route);
}

/** Closed mapping for a Codex unknown delivery result. */
function codexUnknownApplicationReason(result: NativeCodexManagedDeliveryResult): ApplicationReason {
  if (result.route !== "composed") return "other";
  const outcome = result.outcome;
  if (outcome.route === "fault") return "error";
  if (outcome.route === "busy-steer" || outcome.route === "idle-race-steer") {
    if (outcome.steer.status === "uncertain") return codexCallbackCodeApplicationReason(outcome.steer.reason);
    if (outcome.steer.status === "rejected") return codexCallbackCodeApplicationReason(outcome.steer.reason);
    if (outcome.steer.status === "refused") return codexCallbackCodeApplicationReason(outcome.steer.code);
  }
  if (outcome.route === "idle-queue") {
    if (outcome.idle.kind === "uncertain") return codexCallbackCodeApplicationReason(outcome.idle.reason);
    if (outcome.idle.kind === "unsupported") return "unsupported";
    if (outcome.idle.kind === "rejected-input") return "invalid";
  }
  if (outcome.route === "duplicate") return "other";
  return codexCallbackCodeApplicationReason(outcome.route);
}

/** Closed mapping for the manager's missing-sender diagnostic label. */
function applicationSenderLossReason(reason: string): ApplicationReason {
  if (reason.startsWith("dropped-")) return "lost";
  switch (reason) {
    case NATIVE_CALLBACK_USER_INTERRUPTED:
    case "turn-interrupted":
    case "stop-unknown":
    case "connection-changed":
    case "facts-unavailable":
    case "facts-thread-mismatch":
    case "server-input-pending":
    case "activity-unknown":
    case "version-unproved":
    case "workspace-unproved":
      return reason;
    case "no-sender":
    case "unbound":
    case "binding-pending":
      return "sender-unavailable";
    case "sender-replaced":
      return "replaced";
    case "run-not-current":
    case "run-revoked":
      return "stale";
    case "conversation-changed":
      return "session-changed";
    case "conversation-not-live":
      return "disconnected";
    case "inbox-revoked":
    case "lane-revoked":
    case "backend-not-live":
    case "root-withdrawn":
      return "lost";
    case "row-unknown":
    case "no-run":
    case "no-lane":
    case "no-inbox":
      return "no-target";
    case "callback-disabled":
      return "disabled";
    case "not-owned-codex":
      return "unsupported";
    case "version-unverified":
      return "not-ready";
    default:
      return "sender-unavailable";
  }
}

/** Closed mapping for a health report reason (already sanitized by the tracker). */
function callbackHealthReasonApplicationReason(reason: string): ApplicationReason {
  if (reason.startsWith("inbox-refused-")) return claudeRefusedApplicationReason(reason.slice("inbox-refused-".length));
  if (reason.startsWith("not-delivered-")) return codexCallbackCodeApplicationReason(reason.slice("not-delivered-".length));
  return applicationSenderLossReason(reason);
}

/** Start one callback attempt: emits one callback.attempt and returns its one terminal logger. */
function beginCallbackAttempt(
  backend: "claude" | "codex",
  rowId: string,
  conversationId: string,
  event: ManagedNativeEvent,
): CallbackAttemptLog {
  const correlationId = randomUUID();
  const startedAt = performance.now();
  const details = callbackEventDetails(event);
  const base = { backend, sessionId: rowId, conversationId, correlationId, ...details };
  logApplicationEvent({ ...base, event: "callback.attempt", level: "info", outcome: "started" });
  let settled = false;
  let waitMs: number | undefined;
  const terminal: CallbackAttemptLog["terminal"] = (input) => {
    if (settled) return;
    settled = true;
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    logApplicationEvent({
      ...base,
      event: input.event,
      level: input.level,
      outcome: input.outcome,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(waitMs === undefined ? {} : { waitMs }),
      durationMs,
    });
  };
  return {
    noteWaitMs: (ms: number): void => {
      if (waitMs === undefined && Number.isFinite(ms) && ms >= 0) waitMs = Math.round(ms);
    },
    terminal,
    unexpectedFailure: (): void => {
      terminal({ event: "callback.missed", level: "warn", outcome: "failed", reason: "error" });
    },
  };
}

/**
 * Platforms whose native MCP launch preparation can arm the relay. Windows
 * arms through the same staging (the existing permission policy and the
 * broker's local named pipe), conversation proof, owner, and tool policy as
 * POSIX. This gate admits the lane only: completion delivery and Watch stay
 * governed by the host's callback accessors, whose own platform gates are
 * separate and unchanged, so a Windows lane carries no sender and no Watch.
 */
export const NATIVE_MANAGED_HOST_LANE_SUPPORTED_PLATFORMS: readonly NodeJS.Platform[] = Object.freeze(["linux", "darwin", "win32"]);

/**
 * Whether a settings snapshot names at least one worker, and every external
 * worker resolves to an execution-capable agent: the same pool rule
 * `ExecutionToolManager.sync()` applies before it exposes the tools. Pi
 * workers are supported: the native owner launches them through the host's
 * admitted Pi executable. Fails closed.
 */
function supportedWorkers(config: Readonly<ReviewGateConfig>): boolean {
  try {
    const workers = resolvedWorkerResources(config as ReviewGateConfig);
    const agents = externalAgentCatalog(config as ReviewGateConfig);
    return workers.length > 0 && workers.every(({ selection }) => selection.source === "pi"
      || (selection.source === "external"
        && agents.some((agent) => agent.id === selection.id && externalAgentSupportsExecution(agent))));
  } catch {
    return false;
  }
}

/** A frozen copy of the host's scope selectors; absent or invalid gives no scope. */
function scopedModelsOf(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const copy = [...value as unknown[]];
  return copy.every((model) => typeof model === "string") ? Object.freeze(copy as string[]) : undefined;
}

function registrarOf(broker: unknown): NativeMcpSourceRegistrar | undefined {
  if (typeof broker !== "object" || broker === null) return undefined;
  return typeof (broker as Partial<NativeMcpSourceRegistrar>).registerNativeMcpSource === "function"
    ? broker as NativeMcpSourceRegistrar
    : undefined;
}

function contextCurrent(context: NativeMcpLaneContext): boolean {
  try {
    return context.signal instanceof AbortSignal && !context.signal.aborted && context.isCurrent() === true;
  } catch {
    return false;
  }
}

function provedRun(context: NativeMcpLaneContext): NativeMcpLaneRunScope | undefined {
  const run: unknown = context?.run;
  if (typeof run !== "object" || run === null) return undefined;
  const candidate = run as Partial<NativeMcpLaneRunScope>;
  return candidate.signal instanceof AbortSignal && typeof candidate.isCurrent === "function"
    ? run as NativeMcpLaneRunScope
    : undefined;
}

const CONTRIBUTION_NONE: NativeMcpLaneActivityContribution = Object.freeze({ status: "none" });
const CONTRIBUTION_UNKNOWN: NativeMcpLaneActivityContribution = Object.freeze({ status: "unknown" });

/** One census read as a contribution: only a complete, in-domain count is known. */
function contributionOfRead(read: HostActivityCensusRead): NativeMcpLaneActivityContribution {
  if (read.status !== "complete") return CONTRIBUTION_UNKNOWN;
  const { count } = read;
  return Number.isSafeInteger(count) && count >= 0 ? Object.freeze({ status: "known", count }) : CONTRIBUTION_UNKNOWN;
}

function sameContribution(a: NativeMcpLaneActivityContribution, b: NativeMcpLaneActivityContribution): boolean {
  return a.status === b.status && (a.status !== "known" || (b.status === "known" && a.count === b.count));
}

/**
 * The census of a READY preparation's manager only. A failed, stale, refused, or
 * unavailable preparation never restored every durable reference, so even a
 * retained manager's census (which sees only its live groups) is no proof of
 * this run's managed work.
 */
function readyCensus(result: NativeManagedOwnerCustodyPrepareResult): HostActivityCensus | undefined {
  return result.status === "ready" ? censusOfManager(result.manager) : undefined;
}

/** The manager's own host census, or undefined when it exposes none. Fails closed. */
function censusOfManager(manager: unknown): HostActivityCensus | undefined {
  try {
    if (typeof manager !== "object" || manager === null) return undefined;
    const accessor = (manager as { activityCensus?: unknown }).activityCensus;
    if (typeof accessor !== "function") return undefined;
    const census: unknown = accessor.call(manager);
    if (typeof census !== "object" || census === null) return undefined;
    const candidate = census as Partial<HostActivityCensus>;
    return typeof candidate.read === "function" && typeof candidate.subscribe === "function"
      ? census as HostActivityCensus
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One held run's managed contribution (see the module note). It stores only the
 * last published census read and the hold's lifecycle facts. Every census
 * signal starts (or marks dirty) a read without blanking the count. Only a
 * complete or incomplete result that no later signal superseded replaces the
 * last published reading; a settling result is followed by another signal.
 */
function trackRunActivity(
  run: NativeMcpLaneRunScope,
  hold: NativeManagedOwnerHold,
  predecessorUnresolved: boolean,
  changed: () => void,
  onPrepared: (result: NativeManagedOwnerCustodyPrepareResult) => void,
): RunActivity {
  /** `ready` once the preparation settled ready, `not-ready` for any other outcome. */
  let preparation: "pending" | "ready" | "not-ready" = "pending";
  let handoff: NativeManagedOwnerHandoff | undefined;
  /** Retirement began (run revocation or host drain): the handoff is under way until it settles. */
  let retiring = run.signal.aborted;
  let census: HostActivityCensus | undefined;
  let unsubscribe: (() => void) | undefined;
  /**
   * Until the first read lands, the display keeps what the row showed before the
   * hold: no managed contribution. Work an earlier run has not handed back is
   * known to be unaccounted for, so then it starts unknown.
   */
  let reading: NativeMcpLaneActivityContribution = predecessorUnresolved ? CONTRIBUTION_UNKNOWN : CONTRIBUTION_NONE;
  let reads = false;
  let dirty = false;

  const compute = (): NativeMcpLaneActivityContribution => {
    // A not-ready preparation stays unknown for good, even after a clean custody
    // settlement: that settlement never proved the restore found no work.
    if (preparation === "not-ready") return CONTRIBUTION_UNKNOWN;
    if (preparation === "ready" && handoff === "clean") return CONTRIBUTION_NONE;
    if (handoff !== undefined || retiring) return CONTRIBUTION_UNKNOWN;
    if (preparation === "ready" && census === undefined) return CONTRIBUTION_UNKNOWN;
    return reading;
  };
  let current = compute();
  const publish = (): void => {
    const next = compute();
    if (sameContribution(next, current)) return;
    current = next;
    try {
      changed();
    } catch {
      // Contained: an observer never affects the census or the hold.
    }
  };
  const refresh = async (): Promise<void> => {
    if (reads) {
      dirty = true;
      return;
    }
    reads = true;
    try {
      do {
        dirty = false;
        const source = census;
        if (handoff !== undefined || source === undefined) return;
        let read: HostActivityCensusRead;
        try {
          read = await source.read();
        } catch {
          read = { status: "incomplete" };
        }
        // A read a later signal superseded is never applied; the loop re-reads.
        // A settling read carries no count and its gate signals again when it
        // settles, so the last published reading stands until that read lands.
        if (!dirty && read.status !== "settling") {
          reading = contributionOfRead(read);
          publish();
        }
      } while (dirty);
    } finally {
      reads = false;
    }
  };
  /** Refresh the display without withdrawing its last count while the read is in flight. */
  const refreshDisplay = (): void => { void refresh(); };
  const markRetiring = (): void => {
    retiring = true;
    publish();
  };

  if (!retiring) run.signal.addEventListener("abort", markRetiring, { once: true });
  void hold.retiring.then(markRetiring, markRetiring);
  void hold.prepare().then((result) => {
    preparation = result.status === "ready" ? "ready" : "not-ready";
    const source = handoff === undefined && preparation === "ready" ? readyCensus(result) : undefined;
    if (source !== undefined) {
      try {
        const stop: unknown = source.subscribe(refreshDisplay);
        if (typeof stop === "function") unsubscribe = stop as () => void;
        census = source;
      } catch {
        census = undefined;
      }
    }
    publish();
    if (census !== undefined) void refresh();
    if (!retiring) onPrepared(result);
  }, () => {
    preparation = "not-ready";
    publish();
  });
  void hold.handoff.then((outcome) => outcome, (): NativeManagedOwnerHandoff => "failed").then((outcome) => {
    handoff = outcome;
    const stop = unsubscribe;
    unsubscribe = undefined;
    try {
      stop?.();
    } catch {
      // Contained.
    }
    publish();
  });

  /**
   * #824: one FRESH census read for this exact run, taken now. Only a ready,
   * non-retiring hold with no handoff reads its census; a clean handoff is
   * `none`, anything else unknown. The facts are re-proved after the await, so a
   * handoff, retirement, revocation, or census change during the read is unknown.
   * It neither publishes nor changes the displayed reading.
   */
  const read = async (): Promise<NativeMcpLaneActivityContribution> => {
    if (preparation !== "ready") return CONTRIBUTION_UNKNOWN;
    if (handoff === "clean") return CONTRIBUTION_NONE;
    const source = census;
    if (handoff !== undefined || retiring || run.signal.aborted || source === undefined) return CONTRIBUTION_UNKNOWN;
    let result: HostActivityCensusRead;
    try {
      const before = source.reviewActivityRevision?.();
      result = await source.read();
      if (result.status === "complete" && result.count === 0 && source.reviewActivityRevision
        && (before === undefined || before !== source.reviewActivityRevision())) return CONTRIBUTION_UNKNOWN;
    } catch {
      return CONTRIBUTION_UNKNOWN;
    }
    if (handoff !== undefined || retiring || run.signal.aborted || census !== source) return CONTRIBUTION_UNKNOWN;
    return contributionOfRead(result);
  };

  return { contribution: () => current, read, conflicts: () => census?.reviewConflicts?.() ?? [] };
}

/** One held run's managed contribution: its last published value and a fresh read (#824). */
interface RunActivity {
  contribution(): NativeMcpLaneActivityContribution;
  read(): Promise<NativeMcpLaneActivityContribution>;
  /** #1209: tasks whose landing conflict holds this conversation's review. */
  conflicts(): readonly string[];
}

/**
 * Resolve the host's native managed lane from its own startup facts, or the
 * reason none is armed. Never throws.
 */
export function createNativeManagedHostLane(input: NativeManagedHostLaneInput): NativeManagedHostLaneResult {
  if (!NATIVE_MANAGED_HOST_LANE_SUPPORTED_PLATFORMS.includes(input.platform)) return { status: "unavailable", reason: "platform-unsupported" };
  // Without the host's slot resolver no durable owner key exists.
  if (typeof input.resolveSlotId !== "function") return { status: "unavailable", reason: "state-root-unavailable" };
  const registrar = registrarOf(input.broker);
  if (registrar === undefined) return { status: "unavailable", reason: "no-registrar" };

  let stateRoot: string;
  try {
    stateRoot = sessionHostStateDir(input.ownedAgentDir);
    // The association store requires the canonical root; never substitute another.
    if (realpathSync(stateRoot) !== stateRoot) return { status: "unavailable", reason: "state-root-unavailable" };
  } catch {
    return { status: "unavailable", reason: "state-root-unavailable" };
  }

  // Bind every host fact once, so later caller mutation changes nothing.
  const settings: PersistedReviewGateSource = Object.freeze({
    env: Object.freeze({ ...input.settings.env }),
    agentDir: input.settings.agentDir,
    ...(input.settings.resolvedHomeDir === undefined ? {} : { resolvedHomeDir: input.settings.resolvedHomeDir }),
  });
  const pi: NativeManagedConversationPiHost = Object.freeze({
    executable: input.pi.executable,
    version: input.pi.version,
    launchArgs: Object.freeze([...input.pi.launchArgs]),
    ...(input.pi.nativeCodemodeAvailable === undefined ? {} : { nativeCodemodeAvailable: input.pi.nativeCodemodeAvailable }),
  });
  const scopedModels = scopedModelsOf(input.scopedModels);

  let snapshot: ReturnType<typeof readPersistedReviewGateSnapshot>;
  try {
    snapshot = readPersistedReviewGateSnapshot(settings);
  } catch {
    return { status: "unavailable", reason: "settings-unavailable" };
  }
  if (snapshot.status !== "available") return { status: "unavailable", reason: "settings-unavailable" };
  if (!supportedWorkers(snapshot.config)) return { status: "unavailable", reason: "unsupported-workers" };

  let named: NativeMcpServerNameResult;
  try {
    named = (input.testHooks?.readOrCreateServerName ?? readOrCreateNativeMcpServerName)(input.ownedAgentDir);
  } catch {
    return { status: "unavailable", reason: "server-name-refused" };
  }
  if (named.status !== "loaded" && named.status !== "created") return { status: "unavailable", reason: "server-name-refused" };

  const createOwner = input.testHooks?.createOwner;
  const custody: NativeManagedOwnerCustody = createNativeManagedOwnerCustody({
    stateRoot,
    ...(createOwner === undefined ? {} : { testHooks: { createOwner } }),
  });
  const ceiling = input.testHooks?.ceiling;
  const { resolveSlotId, onRestoreNotice, onCallbackDelivery } = input;
  /** One run's hold, pinned to the runtime row that acquired it and that row's slot. */
  interface Binding {
    readonly rowId: string;
    readonly slotId: string;
    readonly hold: NativeManagedOwnerHold;
    /** #822: the hold's sink, Watch predicate, and health, when it has a sink. */
    readonly delivery?: RunDelivery;
  }
  /** #1337: each prepared run's manager, which holds the notices its restore still owes. */
  const restoredManagers = new WeakMap<NativeMcpLaneRunScope, Pick<ExecutionToolManager, "deliverRestoreNotices">>();
  const holds = new WeakMap<NativeMcpLaneRunScope, Binding>();
  /** #1060: each runtime row's latest held delivery; dropped at the first check after its run ends. */
  const rowDeliveries = new Map<string, { readonly run: NativeMcpLaneRunScope; readonly slotId: string; readonly delivery: RunDelivery }>();
  const claudeInbox = bindClaudeInbox(input.claudeInbox);
  const codexCallback = bindCodexCallback(input.codexCallback);
  /** Each held run's managed contribution, keyed by the exact run object. */
  const runActivity = new WeakMap<NativeMcpLaneRunScope, RunActivity>();
  /** Holds per slot whose handoff has not completed cleanly, so a successor knows work may be outstanding. */
  const unresolvedHolds = new Map<string, number>();
  const activityListeners = new Set<(run: NativeMcpLaneRunScope) => void>();
  const activityChanged = (run: NativeMcpLaneRunScope): void => {
    for (const listener of [...activityListeners]) {
      try {
        listener(run);
      } catch {
        // Contained: one observer never affects another.
      }
    }
  };
  const activity: NativeMcpLaneActivity = Object.freeze({
    contributionFor: (run: NativeMcpLaneRunScope): NativeMcpLaneActivityContribution =>
      runActivity.get(run)?.contribution() ?? CONTRIBUTION_NONE,
    // #824: a run this lane never held has no managed work; a held run reads fresh.
    readCurrent: async (run: NativeMcpLaneRunScope): Promise<NativeMcpLaneActivityContribution> => {
      const tracked = runActivity.get(run);
      if (tracked === undefined) return CONTRIBUTION_NONE;
      try {
        return await tracked.read();
      } catch {
        return CONTRIBUTION_UNKNOWN;
      }
    },
    landingConflicts: (run: NativeMcpLaneRunScope): readonly string[] => runActivity.get(run)?.conflicts() ?? [],
    subscribe: (listener: (run: NativeMcpLaneRunScope) => void): (() => void) => {
      if (typeof listener !== "function") throw new TypeError("session-host: a lane activity listener must be a function");
      const entry = (run: NativeMcpLaneRunScope): void => listener(run);
      activityListeners.add(entry);
      return () => { activityListeners.delete(entry); };
    },
  });

  const slotOf = (rowId: string): string | undefined => {
    try {
      const slotId = resolveSlotId(rowId);
      return typeof slotId === "string" && slotId !== "" ? slotId : undefined;
    } catch {
      return undefined;
    }
  };

  /** One hold's run-bound sink, its side-effect-free Watch sender predicate, and its #822 health. */
  interface RunDelivery {
    readonly sink: ManagedNativeEventSink;
    readonly current: () => boolean;
    readonly health: NativeCallbackDeliveryHealth;
    /** The accessor's label for the row's missing sender (diagnostic only). */
    readonly loss: () => NativeCallbackSenderLoss;
  }

  /** #822: one hold's health tracker, reporting to the host with the hold's captured identity. */
  const healthFor = (
    backend: NativeMcpLaneContext["backend"],
    rowId: string,
    slotId: string,
    conversationId: string,
  ): NativeCallbackDeliveryHealth => {
    // One open episode per hold. A pause turning into an outage is a
    // transition within the same episode, not a second loss of the sender.
    let episodeId: string | undefined;
    return createNativeCallbackDeliveryHealth({
      report: (report) => {
        try {
          if (report.kind === "paused" || report.kind === "degraded") {
            const previous = episodeId === undefined ? "connected" : "paused";
            episodeId ??= randomUUID();
            const current = report.kind === "paused" ? "paused" : "disconnected";
            logApplicationEvent({
              event: "callback.recovery",
              level: report.kind === "paused" ? "info" : "warn",
              backend,
              sessionId: rowId,
              conversationId,
              correlationId: episodeId,
              previous, current, outcome: current,
              missed: report.kind === "degraded" ? report.undelivered : undefined,
              reason: callbackHealthReasonApplicationReason(report.reason),
            });
          } else if (report.kind === "restored") {
            const correlationId = episodeId;
            episodeId = undefined;
            logApplicationEvent({
              event: "callback.recovery",
              level: "info",
              backend,
              sessionId: rowId,
              conversationId,
              correlationId,
              previous: report.paused ? "paused" : "disconnected",
              current: "connected",
              outcome: "recovered",
              reason: "recovery",
              durationMs: Math.max(0, report.until - report.since),
              missed: report.undelivered,
            });
          }
        } catch {
          // Operational diagnostics never affect health reporting or delivery.
        }
        onCallbackDelivery?.(Object.freeze({ backend, rowId, slotId, report }));
      },
    });
  };

  /**
   * One Claude hold's run-bound sink (see the module note). Every target fact is
   * captured here, at acquisition, from the trusted runtime row and exact run;
   * each event re-proves them and makes at most one send attempt, after the
   * previous event's attempt settled. A throw is a sink failure: it never changes
   * the work's outcome and is never retried. `current` re-proves the same facts
   * without sending.
   */
  const claudeSink = (
    inbox: NativeManagedHostLaneClaudeInbox,
    run: NativeMcpLaneRunScope,
    rowId: string,
    slotId: string,
    conversationId: string,
  ): RunDelivery => {
    let tail: Promise<unknown> = Promise.resolve();
    const health = healthFor("claude", rowId, slotId, conversationId);
    const loss = (): NativeCallbackSenderLoss => senderLoss(inbox, rowId, "no-sender");
    const deliver = async (
      event: ManagedNativeEvent,
      receipt: ReturnType<ManagedReviewContinuations["expect"]>,
      log: CallbackAttemptLog,
    ): Promise<void> => {
      const kind = eventKindOf(event);
      if (!runCurrent(run) || slotOf(rowId) !== slotId) {
        log.terminal({ event: "callback.missed", level: "warn", outcome: "stale", reason: "stale" });
        health.noteStale({ reason: "run-not-current" }, kind);
        throw new Error("session-host: the Claude run this event belongs to is no longer current; nothing was sent");
      }
      let sender = currentSender(inbox, rowId, conversationId);
      if (sender === undefined && inbox.waitForSender !== undefined) {
        // A trusted continuity handoff may be mid-flight: hold this event, before
        // any write, for the accessor's bounded wait, then re-prove the exact
        // run, slot, and sender ONCE. Nothing has been attempted yet.
        const waitStartedAt = performance.now();
        const waited = await awaitHandoff(inbox.waitForSender, rowId, conversationId, run.signal);
        log.noteWaitMs(performance.now() - waitStartedAt);
        if (!runCurrent(run) || slotOf(rowId) !== slotId) {
          log.terminal({ event: "callback.missed", level: "warn", outcome: "stale", reason: "stale" });
          health.noteStale({ reason: "run-not-current" }, kind);
          throw new Error("session-host: the Claude run this event belongs to is no longer current; nothing was sent");
        }
        if (waited) sender = currentSender(inbox, rowId, conversationId);
      }
      if (sender === undefined) {
        const label = loss();
        log.terminal({
          event: "callback.missed", level: "warn", outcome: "missed",
          reason: applicationSenderLossReason(label.reason),
        });
        health.noteUndelivered(label, kind, "absent");
        throw new Error("session-host: the Claude run has no current inbox sender for its conversation; nothing was sent");
      }
      // The sender was proved current: record it (never a recovery by itself).
      health.arm();
      const result = await sendClaudeInboxMessage(sender.capability, formatManagedPrompt(event.content), { signal: run.signal });
      if (result.disposition === "refused") {
        const refusedReason = claudeRefusedApplicationReason(result.reason);
        const current = runCurrent(run);
        log.terminal({
          event: "callback.missed", level: "warn", outcome: current ? "failed" : "stale", reason: refusedReason,
        });
        if (current) health.noteUndelivered({ reason: `inbox-refused-${result.reason}` }, kind, "failed");
        else health.noteStale({ reason: `inbox-refused-${result.reason}` }, kind);
        throw new Error(`session-host: the Claude inbox refused the send (${result.reason}); nothing was sent`);
      }
      if (result.disposition === "unknown") {
        log.terminal({
          event: "callback.delivery", level: "warn", outcome: "unknown",
          reason: claudeUnknownApplicationReason(result.reason),
        });
        receipt?.uncertain();
        health.noteUncertain({ reason: `inbox-unknown-${result.reason}` }, kind);
        throw new Error(`session-host: the Claude inbox send outcome is unknown (${result.reason}); it is not resent`);
      }
      // `sent_unconfirmed`: handed to the endpoint; delivery, placement, and
      // acknowledgment are never claimed. An in-flight send can finish after its
      // sender was withdrawn: only the same sender, still current, restores health.
      log.terminal({ event: "callback.delivery", level: "info", outcome: "sent-unconfirmed" });
      if (runCurrent(run) && slotOf(rowId) === slotId && currentSender(inbox, rowId, conversationId) === sender) {
        health.noteSent();
      }
    };
    return Object.freeze({
      sink: (event: ManagedNativeEvent): Promise<void> => {
        const receipt = ManagedReviewContinuations.forRun(run)?.expect(event);
        let log: CallbackAttemptLog | undefined;
        const attempt = tail.then(() => {
          log = beginCallbackAttempt("claude", rowId, conversationId, event);
          return deliver(event, receipt, log);
        }).catch(error => {
          log?.unexpectedFailure();
          receipt?.failed();
          throw error;
        });
        tail = attempt.catch(() => undefined);
        return attempt;
      },
      current: () => runCurrent(run) && slotOf(rowId) === slotId && currentSender(inbox, rowId, conversationId) !== undefined,
      health,
      loss,
    });
  };

  /**
   * One Codex hold's run-bound sink (see the module note). The runtime row, run,
   * and conversation are captured at acquisition; the first current sender found
   * for them is pinned. Each event (an outcome or a Watch checkpoint) makes at
   * most one attempt after the previous one settled; a throw is a sink failure
   * and is never retried. `current` re-proves the same facts without sending or
   * pinning.
   */
  const codexSink = (
    callback: NativeManagedHostLaneCodexCallback,
    run: NativeMcpLaneRunScope,
    rowId: string,
    slotId: string,
    conversationId: string,
  ): RunDelivery => {
    let tail: Promise<unknown> = Promise.resolve();
    let pinned: NativeCodexCallbackSender | undefined;
    const health = healthFor("codex", rowId, slotId, conversationId);
    const loss = (): NativeCallbackSenderLoss => senderLoss(callback, rowId, "no-sender");
    const deliver = async (
      event: ManagedNativeEvent,
      receipt: ReturnType<ManagedReviewContinuations["expect"]>,
      log: CallbackAttemptLog,
    ): Promise<void> => {
      if (event.customType !== "pi-review-subtask-event" && event.customType !== "pi-review-subtask-watch") {
        log.terminal({ event: "callback.missed", level: "warn", outcome: "failed", reason: "invalid" });
        throw new Error("session-host: a Codex run receives canonical managed events only; nothing was sent");
      }
      const kind = eventKindOf(event);
      if (!runCurrent(run) || slotOf(rowId) !== slotId) {
        log.terminal({ event: "callback.missed", level: "warn", outcome: "stale", reason: "stale" });
        health.noteStale({ reason: "run-not-current" }, kind);
        throw new Error("session-host: the Codex run this event belongs to is no longer current; nothing was sent");
      }
      let sender = currentCodexSender(callback, rowId, conversationId);
      if (sender === undefined && callback.waitForSender !== undefined) {
        const waitStartedAt = performance.now();
        const waited = await awaitHandoff(callback.waitForSender, rowId, conversationId, run.signal);
        log.noteWaitMs(performance.now() - waitStartedAt);
        if (waited && runCurrent(run) && slotOf(rowId) === slotId) {
          sender = currentCodexSender(callback, rowId, conversationId);
        }
      }
      if (sender === undefined || (pinned !== undefined && sender !== pinned)) {
        const label = sender === undefined ? loss() : { reason: "sender-replaced" };
        log.terminal({
          event: "callback.missed", level: label.reason === NATIVE_CALLBACK_USER_INTERRUPTED ? "info" : "warn",
          outcome: "missed", reason: applicationSenderLossReason(label.reason),
        });
        health.noteUndelivered(label, kind, "absent");
        throw new Error("session-host: the Codex run has no current verified callback sender for its root thread; nothing was sent");
      }
      pinned = sender;
      // The sender was proved current: record it (never a recovery by itself).
      health.arm();
      const result = await sender.deliver({
        clientUserMessageId: `pi-managed-${randomUUID()}`,
        text: formatManagedPrompt(event.content),
        signal: run.signal,
      });
      if (result.delivery === "not-delivered") {
        // #1060: the user interrupted after the sender was proved and a stop fence
        // refused the write. That is the same pause as an interrupt seen earlier.
        const stopped = runCurrent(run) && codexStopFenceRefused(result) ? loss() : undefined;
        if (stopped?.reason === NATIVE_CALLBACK_USER_INTERRUPTED) {
          log.terminal({ event: "callback.missed", level: "info", outcome: "missed", reason: stopped.reason });
          health.noteUndelivered(stopped, kind, "absent");
          throw new Error("session-host: the user interrupted the Codex conversation before the callback was written; nothing is pending");
        }
        const reason = result.route === "precheck-declined"
          ? result.reason
          : result.route === "transport-unavailable"
            ? result.code
            : result.outcome.route === "declined" ? result.outcome.reason : result.outcome.route;
        const current = runCurrent(run);
        log.terminal({
          event: "callback.missed", level: "warn", outcome: current ? "failed" : "stale",
          reason: codexNotDeliveredApplicationReason(result),
        });
        if (current) health.noteUndelivered({ reason: `not-delivered-${String(reason)}` }, kind, "failed");
        else health.noteStale({ reason: `not-delivered-${String(reason)}` }, kind);
        throw new Error(`session-host: the Codex callback was not delivered (${reason}); nothing is pending`);
      }
      if (result.delivery === "unknown") {
        log.terminal({
          event: "callback.delivery", level: "warn", outcome: "unknown",
          reason: codexUnknownApplicationReason(result),
        });
        receipt?.uncertain();
        health.noteUncertain({ reason: "delivery-unknown" }, kind);
        throw new Error("session-host: the Codex callback outcome is unknown; it is not resent");
      }
      // `sent-unconfirmed` (an accepted steer) or `turn-started` (our queued row
      // started a turn): never a read receipt, placement, or acknowledgment. A
      // reply for a withdrawn sender cannot restore this hold's channel.
      log.terminal({ event: "callback.delivery", level: "info", outcome: result.delivery });
      if (result.route === "composed" && result.outcome.route === "idle-queue" && result.outcome.idle.kind === "started") {
        receipt?.placed(result.outcome.idle.turnId);
      }
      if (runCurrent(run) && slotOf(rowId) === slotId && currentCodexSender(callback, rowId, conversationId) === sender) {
        health.noteSent();
      }
    };
    return Object.freeze({
      sink: (event: ManagedNativeEvent): Promise<void> => {
        const receipt = ManagedReviewContinuations.forRun(run)?.expect(event);
        let log: CallbackAttemptLog | undefined;
        const attempt = tail.then(() => {
          log = beginCallbackAttempt("codex", rowId, conversationId, event);
          return deliver(event, receipt, log);
        }).catch(error => {
          log?.unexpectedFailure();
          receipt?.failed();
          throw error;
        });
        tail = attempt.catch(() => undefined);
        return attempt;
      },
      current: () => {
        if (!runCurrent(run) || slotOf(rowId) !== slotId) return false;
        const sender = currentCodexSender(callback, rowId, conversationId);
        return sender !== undefined && (pinned === undefined || sender === pinned);
      },
      health,
      loss: () => {
        const sender = currentCodexSender(callback, rowId, conversationId);
        return sender !== undefined && pinned !== undefined && sender !== pinned ? { reason: "sender-replaced" } : loss();
      },
    });
  };

  /**
   * #1337: a restore can finish before the provider has a current sender, and
   * the sink never retries. The manager keeps the notices until this finds the
   * sender current; a run without a sink never sends them.
   */
  const deliverRestoreNotices = (run: NativeMcpLaneRunScope, rowId: string, slotId: string, delivery: RunDelivery): void => {
    try {
      // Asked only when a notice is owed: any other run gains no sender read
      // that its delivery tracker did not make.
      const ready = (): boolean => runCurrent(run) && slotOf(rowId) === slotId && delivery.current();
      void restoredManagers.get(run)?.deliverRestoreNotices(ready).catch(() => undefined);
    } catch {
      // Delivery is observational; it never affects the row.
    }
  };

  /** The run's one hold, acquired at its first proved, current, slot-bound call; otherwise none. */
  const holdFor = (context: NativeMcpLaneContext): Binding | undefined => {
    const run = provedRun(context);
    if (run === undefined) return undefined;
    const { rowId, backend, workspace, conversationId } = context;
    const slotId = slotOf(rowId);
    if (slotId === undefined) return undefined;
    const existing = holds.get(run);
    if (existing !== undefined) return existing.rowId === rowId && existing.slotId === slotId ? existing : undefined;
    if (!contextCurrent(context)) return undefined;
    // Claude only with its accessor, Codex only with its own: the exact runtime
    // row, run, and conversation captured now are the sink's only target, and
    // the same captured facts gate Watch.
    const delivery = claudeInbox !== undefined && backend === "claude"
      ? claudeSink(claudeInbox, run, rowId, slotId, conversationId)
      : codexCallback !== undefined && backend === "codex"
        ? codexSink(codexCallback, run, rowId, slotId, conversationId)
        : undefined;
    const options: Omit<NativeManagedConversationOwnerOptions, "stateRoot"> = {
      run,
      // The owner keys its durable associations by this id: the roster slot.
      identity: { rowId: slotId, backend, workspace, conversationId },
      instanceId: rowId,
      settings,
      pi,
      ...(scopedModels === undefined ? {} : { scopedModels }),
      ...(delivery === undefined ? {} : {
        nativeEventSink: delivery.sink,
        // #822: the owner's live Watch predicate (Watch discovery and admission,
        // and Start/Add/Continue delivery wording) records a positive proof as it
        // happens; it never declares recovery, sends, or changes the answer.
        watchDeliveryCurrent: (): boolean => {
          const current = delivery.current();
          if (current) delivery.health.arm();
          return current;
        },
      }),
      ...(ceiling === undefined ? {} : { testHooks: { ceiling } }),
    };
    let hold: NativeManagedOwnerHold;
    try {
      hold = custody.acquire(options);
    } catch {
      return undefined;
    }
    const binding: Binding = Object.freeze({ rowId, slotId, hold, ...(delivery === undefined ? {} : { delivery }) });
    holds.set(run, binding);
    if (delivery !== undefined) rowDeliveries.set(rowId, { run, slotId, delivery });
    const unresolved = unresolvedHolds.get(slotId) ?? 0;
    unresolvedHolds.set(slotId, unresolved + 1);
    void hold.handoff.then((outcome) => {
      if (outcome !== "clean") return;
      const left = (unresolvedHolds.get(slotId) ?? 1) - 1;
      if (left > 0) unresolvedHolds.set(slotId, left);
      else unresolvedHolds.delete(slotId);
    }, () => undefined);
    runActivity.set(run, trackRunActivity(run, hold, unresolved > 0, () => activityChanged(run), (result) => {
      if (result.status === "ready") {
        restoredManagers.set(run, result.manager);
        if (delivery !== undefined) deliverRestoreNotices(run, rowId, slotId, delivery);
      }
      if (onRestoreNotice === undefined || !runCurrent(run) || slotOf(rowId) !== slotId) return;
      try {
        if (result.status === "ready" && result.diagnostic !== undefined) {
          onRestoreNotice(backend, slotId, nativeManagedOwnerRestoreNotice(result.diagnostic));
        } else if (result.status === "failed" || result.status === "unavailable") {
          onRestoreNotice(backend, slotId, "Managed-work restore unavailable: check Review Gate settings and owner storage, then restart this row. See Recovery.");
        }
      } catch {
        // A visible notice is observational; it never gates restore or calls.
      }
    }));
    // The run is held now; its contribution may differ from none (no hold).
    activityChanged(run);
    return binding;
  };

  /**
   * The owner-facing context: the same run, request signal, and runtime proof,
   * with the owner's slot as its row, re-proving the runtime row's slot binding.
   */
  const ownerContext = (context: NativeMcpLaneContext, binding: Binding): NativeMcpLaneContext => Object.freeze({
    ...context,
    rowId: binding.slotId,
    isCurrent: () => contextCurrent(context) && slotOf(binding.rowId) === binding.slotId,
  });

  /** Await the run's single preparation, never past this request's own cancellation. */
  const ready = async (hold: NativeManagedOwnerHold, context: NativeMcpLaneContext): Promise<boolean> => {
    const signal = context.signal;
    if (signal.aborted) throw new Error(STALE_REQUEST);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([hold.prepare(), aborted]);
      if (outcome === "aborted") throw new Error(STALE_REQUEST);
      return outcome.status === "ready";
    } finally {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
  };

  /**
   * #822: for a proved request of a run whose hold has a sink, observe the
   * sink's own `current` predicate (only while the run is current and its
   * runtime row still resolves to the hold's slot) and return that delivery.
   * Acquires nothing; a run without a hold or sink observes nothing. Never throws.
   */
  const observeDelivery = (context: NativeMcpLaneContext): RunDelivery | undefined => {
    try {
      const run = provedRun(context);
      const binding = run === undefined ? undefined : holds.get(run);
      const delivery = binding?.delivery;
      if (run === undefined || binding === undefined || delivery === undefined || binding.rowId !== context.rowId
        || !runCurrent(run) || slotOf(binding.rowId) !== binding.slotId) {
        return undefined;
      }
      delivery.health.observe(delivery.current(), delivery.loss);
      deliverRestoreNotices(run, binding.rowId, binding.slotId, delivery);
      return delivery;
    } catch {
      return undefined;
    }
  };

  /** #1060: see {@linkcode NativeManagedHostLane.recheckCallbackDelivery}. */
  const recheckCallbackDelivery = (rowId: string): void => {
    try {
      const held = rowDeliveries.get(rowId);
      if (held === undefined) return;
      if (!runCurrent(held.run)) {
        rowDeliveries.delete(rowId);
        return;
      }
      if (slotOf(rowId) === held.slotId) held.delivery.health.recover(held.delivery.current);
      deliverRestoreNotices(held.run, rowId, held.slotId, held.delivery);
    } catch {
      // Disclosure is observational; it never affects the row.
    }
  };

  /** #822: observe, then the tracker's model notice for this call's result. Never throws. */
  const deliveryNotice = (context: NativeMcpLaneContext): string | undefined => {
    try {
      return observeDelivery(context)?.health.modelNotice();
    } catch {
      return undefined;
    }
  };

  const managedDelegate: NativeMcpLaneDelegate = Object.freeze({
    async restoreAttachedClaude(context: NativeMcpLaneContext): Promise<void> {
      if (context.backend !== "claude" || !contextCurrent(context)) return;
      const slotId = slotOf(context.rowId);
      if (slotId === undefined) return;
      const saved = await readNativeManagedAssociations(stateRoot, {
        slotId, backend: "claude", conversationId: context.conversationId, workspace: context.workspace,
      });
      if (saved.status === "absent" || slotOf(context.rowId) !== slotId || !contextCurrent(context)) return;
      const binding = holdFor(context);
      if (binding !== undefined) await ready(binding.hold, context);
    },
    async listTools(context: NativeMcpLaneContext): Promise<readonly NativeMcpToolDescriptor[]> {
      const binding = holdFor(context);
      if (binding === undefined || !await ready(binding.hold, context)) return [];
      return binding.hold.delegate.listTools(ownerContext(context, binding));
    },
    async callTool(context: NativeMcpLaneContext, call: NativeMcpLaneToolCall): Promise<NativeMcpCallToolResult | undefined> {
      const binding = holdFor(context);
      if (binding === undefined || !await ready(binding.hold, context)) return undefined;
      const inspected = context.run && call.name === "SubtasksInspect" && call.arguments.evidence === undefined
        ? ManagedReviewContinuations.forRun(context.run)?.inspecting(call.arguments.taskId) : undefined;
      const result = await binding.hold.delegate.callTool(ownerContext(context, binding), call);
      if (inspected && result && !result.isError && contextCurrent(context)) inspected();
      return result;
    },
    // #682: only the run's EXISTING hold answers (nothing is acquired here), and
    // only while the context is current and its runtime row still resolves to
    // the hold's slot; the owner then decides with the owner-facing context.
    discoveryAwaitsDeliverySender(context: NativeMcpLaneContext): boolean {
      try {
        const run = provedRun(context);
        const binding = run === undefined ? undefined : holds.get(run);
        if (binding === undefined || binding.rowId !== context.rowId || slotOf(binding.rowId) !== binding.slotId
          || !contextCurrent(context)) {
          return false;
        }
        return binding.hold.delegate.discoveryAwaitsDeliverySender?.(ownerContext(context, binding)) === true;
      } catch {
        return false;
      }
    },
  });

  // The session tools receive the ORIGINAL proved context: the resolver is the
  // manager's own scope, which honors only the exact object it issued.
  const sessionTools = bindSessionTools(input.sessionTools);
  const sessionDelegate = sessionTools === undefined
    ? undefined
    : createNativeSessionToolDelegate({ resolveHost: sessionTools.resolveScope });
  const delegate: NativeMcpLaneDelegate = sessionDelegate === undefined ? managedDelegate : Object.freeze({
    restoreAttachedClaude: managedDelegate.restoreAttachedClaude,
    async listTools(context: NativeMcpLaneContext): Promise<readonly NativeMcpToolDescriptor[]> {
      const [managed, session] = await Promise.all([managedDelegate.listTools(context), sessionDelegate.listTools(context)]);
      return [...managed, ...session];
    },
    async callTool(context: NativeMcpLaneContext, call: NativeMcpLaneToolCall): Promise<NativeMcpCallToolResult | undefined> {
      let name: unknown;
      try {
        name = typeof call === "object" && call !== null ? call.name : undefined;
      } catch {
        name = undefined;
      }
      // A session tool never reaches the managed owner, its hold, or its restore.
      return typeof name === "string" && SESSION_TOOL_NAMES.has(name)
        ? sessionDelegate.callTool(context, call)
        : managedDelegate.callTool(context, call);
    },
    // Watch is the managed owner's alone; the session tools have no say.
    discoveryAwaitsDeliverySender: (context: NativeMcpLaneContext): boolean =>
      managedDelegate.discoveryAwaitsDeliverySender?.(context) === true,
  });

  // #822: every proved call result (managed or session tool) carries the held
  // run's lost-sender notice, if any; the call itself is unchanged.
  const disclosingDelegate: NativeMcpLaneDelegate = Object.freeze({
    restoreAttachedClaude: delegate.restoreAttachedClaude,
    // A proved listing checks for a loss too; the listing itself is unchanged.
    // (Its Watch check already armed the tracker through the live predicate.)
    async listTools(context: NativeMcpLaneContext): Promise<readonly NativeMcpToolDescriptor[]> {
      const tools = await delegate.listTools(context);
      observeDelivery(context);
      return tools;
    },
    async callTool(context: NativeMcpLaneContext, call: NativeMcpLaneToolCall): Promise<NativeMcpCallToolResult | undefined> {
      const result = await delegate.callTool(context, call);
      return result === undefined ? undefined : withModelNotice(result, deliveryNotice(context));
    },
    discoveryAwaitsDeliverySender: (context: NativeMcpLaneContext): boolean =>
      delegate.discoveryAwaitsDeliverySender?.(context) === true,
  });

  const lane: NativeMcpLaneOwner = Object.freeze({
    registrar,
    serverName: named.serverName,
    delegate: disclosingDelegate,
    preProofTools: Object.freeze(nativeManagedHostLanePreProofTools(sessionTools?.startup)),
    // Receipt-gated metadata only: listed by the instance manager solely for a
    // run holding its own verified delivery receipt; the owner decides calls.
    ...(claudeInbox === undefined && codexCallback === undefined
      ? {}
      : { deliveryTools: Object.freeze(nativeManagedHostLaneDeliveryTools()) }),
    activity,
  });
  return {
    status: "armed",
    host: Object.freeze({ lane, recheckCallbackDelivery, drain: (options?: { readonly signal?: AbortSignal }) => custody.drain(options),
      awaitRemovedSlotHandoffs: custody.awaitRemovedSlotHandoffs }),
  };
}
