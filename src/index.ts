import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { deferredPiToolsEnabled, loadConfig, materializeReviewConfig, resolveReviewers, type OperatingMode, type ScheduledTaskEntryConfig } from "./config";
import { ScheduledTaskRuntime } from "./scheduling/dispatcher";
import { createScheduledEntryDispatcher } from "./scheduling/dispatch";
import { deliverScheduledEvent } from "./scheduling/events";
import { ScheduledOrchestratorTurnTracker } from "./scheduling/orchestrator-turn";
import { consumeOneShotExecution } from "./scheduling/one-shot";
import { deliverSubtaskLaunchNotice, type SubtaskLaunchNotice } from "./execution/launch-notice";
import { getSchedulerRuntime } from "./scheduling/runtime";
import { removeReviewBundle, removeTransientWindowBundle } from "./bundle";
import { captureReviewCheckpoint, reviewCheckpointScopeFromContext, type ReviewCheckpointScope } from "./review-checkpoint";
import { registerCommands } from "./commands";
import {
  recordToolCallEvidence,
  recordToolResultEvidence,
  isDiscoveryTool,
} from "./evidence";
import { registerHook, captureSessionNotice, extractContext, extractCwd, extractInputSource, extractInputText, extractSignal, extractToolArgs, extractToolCallId, extractToolName, sendLocalWarning, sendNotice, setStatus, type HookHandler } from "./pi";
import { createReviewCancellationCoordinator } from "./review-cancellation";
import {
  beginAgentRun,
  closeReviewWindow,
  continueCappedCorrection,
  createState,
  freezeReviewWindowConfig,
  hasPendingReviewActivity,
  pendingCapSequence,
  keepsForwardOnlyRawBasis,
  reconcileRestoredReviewWindows,
  reconcileWindowReviewerSelection,
  rememberUserRequest,
  rememberUserRequestVerbatim,
  setReviewWindowCheckpointBaseline,
  type ActiveReviewExchange,
  type ReviewGateState,
} from "./state";
import { initialReviewCheckpointFailure, rememberReviewCheckpointFailure, restoredCheckpointWarning, reviewCaptureTimeoutDetail } from "./review-checkpoint-failure";
import { registerReviewSettings } from "./settings/command";
import { scopedModelChoices } from "./settings/models";
import { persistSubtasksViewPreference } from "./settings/persistence";
import { assertScheduledImagesPresent, managedScheduledImageRoot } from "./settings/scheduled-image-assets";
import { registerStreamFailureReporting } from "./stream-failure-report";
import { ExecutionToolManager } from "./execution/tool";
import { acknowledgeOwnerRetiringSave } from "./execution/background-controller";
import { deleteRecordedNativeSessions } from "./execution/native-session-refs";
import { NativeToolCallPreflight } from "./tool-call-preflight";
import {
  captureToolProtectionBootstrap,
  clearToolProtectionLoadError,
  createToolProtectionCoordinator,
  noteToolProtectionLoadError,
  type ToolProtectionLaunchPin,
} from "./tool-protection/coordinator";
import { ToolProtectionOverrideQueue } from "./tool-protection/override";
import { queueModelDelivery } from "./durable-delivery";
import { replaceReviewGateState, sessionPersistenceIdentity, SessionStateCwdMismatchError, SessionStateStore } from "./session-state";
import { prepareNativeSessionStorage } from "./native-session-storage";
import {
  registerBackgroundShell,
  type BackgroundShellHost,
} from "./background-shell";
import { boundPath, handleCwdMismatchRestore, safeRestoreFailureDiagnostic, sendNoticeUnlessItThrows } from "./activation/diagnostics";
import { createSessionPersistence } from "./activation/persistence";
import { deferredToolPromptInjection, executionPromptInjection, extractSystemPrompt } from "./activation/prompt-composition";
import { buildCompletionGuidancePrompt, resolveCompletionSkillPath } from "./activation/completion-guidance";
import { recoverPendingModelDeliveries, releaseQueuedUserInputs } from "./activation/pending-delivery";
import { createReviewTurnCoordinator } from "./activation/review-turn";
import { createPrimaryEvidenceSettings, sendPrimaryEvidenceWarning } from "./activation/primary-evidence";
import { sendNonGitWorkspaceWarning } from "./activation/non-git-workspace";
import { capturePrimaryOperationBoundary, markBlockedPrimaryOperation, latchPrimarySnapshotFallback, primaryEvidencePolicy, retainPrimaryToolAfter, settlePrimaryOperationBoundary, toolReviewBaseline } from "./review-evidence";
import { registerApplyPatchTool } from "./apply-patch/tool";
import { parseWorkerMessage, WORKER_MESSAGE_DESCRIPTION, WORKER_MESSAGE_SCHEMA, WORKER_MESSAGE_SUBMITTED, WORKER_MESSAGE_TOOL_NAME } from "./execution/worker-message";
import { registerGitReadTool, type GitReadHost } from "./git-read/tool";
import { WebToolManager, type PiWebHost } from "./web/tools";
import { DeferredToolManager, isDeferredToolHost } from "./deferred-tools";
import { loadOperatingModeSegments, OPERATING_MODE_LABELS } from "./operating-mode";
import { registerModeCycleShortcut } from "./mode-cycle";
import { contextIsInteractiveTui, registerUserQuestions, userQuestionsBeginSession, userQuestionsEndSession } from "./user-question";
import { YOU_SHOULD_KNOW_TOOL_NAME } from "./user-question/notice-tool";
import { registerSafeMarkdownDisplayTransformer } from "./markdown-safety";
import { getSessionHostSpawnCapability } from "./session-host/spawn-capability";
import { registerSessionSpawnTool } from "./session-host/spawn-tool";
import { registerSessionHostsTool } from "./session-host/hosts-tool";
import { registerSessionPeerTools, SESSION_PEERS_TOOL_NAME, SESSION_SEND_TOOL_NAME, sessionPeerNestedCallRefusal } from "./session-host/session-peer-tools";
import { isSessionPeerPrompt } from "./session-host/session-peer";
import { consumeSessionHostStartupRequest } from "./session-host/startup-request";
import {
  beginSessionHostRestore,
  completeSessionHostRestore,
} from "./session-host/reporter";
import {
  registerNotificationMessageRenderers,
  warmPiTuiHost,
} from "./message-expansion";
import { prewarmPiAgentPeer } from "./peer-prewarm";
import { observeChatSubmissions } from "./native-editor-bridge";
import { createPromptTiming } from "./activation/prompt-timing";
import { describeCapture, observeReviewPhase } from "./review-observation";
import { warmNativeExpansionHost } from "./presentation-hints";
import {
  EXECUTOR_TOOL_CATALOG_ENV,
  createExecutorToolCatalog,
  type ExecutorToolCatalog,
} from "./execution/tool-catalog";
import {
  capturePiSettlementBootstrap,
  publishPiSettlementReceipt,
  removePiSettlementReceipt,
  type PiSettlementBootstrap,
} from "./execution/pi-settlement-receipt";

declare const module: {
  exports: unknown;
};

interface ActivationDependencies {
  /** Narrow injection seam used by lifecycle tests; production constructs it. */
  webTools?: Pick<WebToolManager, "register" | "cleanup" | "sync" | "applySavedSettings">;
  /**
   * Issue #222 lifecycle-test seams: a controlled scheduler clock/tick so a
   * due occurrence can be exercised at a deterministic minute, and an access
   * hook for the live orchestrator-turn tracker (occurrence attribution and
   * settlement are observable in tests through its own state).
   * Production constructs neither.
   */
  schedulerTimer?: { now?: () => number; tickIntervalMs?: number };
  orchestratorTurnsTestAccess?: (tracker: ScheduledOrchestratorTurnTracker) => void;
  /**
   * #301 lifecycle-test seam for fake hosts that never emit a session_start
   * carrying a live session manager: the raw-checkpoint scope those tests'
   * "live session" would have. Pi never supplies dependencies, so production
   * scope always comes from the live session context at session_start.
   */
  initialCheckpointScope?: ReviewCheckpointScope;
  /** Deterministically suspends session-start setup in lifecycle tests; absent in production. */
  sessionStartInitializationTestBarrier?: () => Promise<void>;
}

/** The only exchange where Primary narrows automatic eligibility to newly
 * captured originating activity after an actual passing review. */
function isPrimaryPassResponseExchange(active: ActiveReviewExchange | undefined): boolean {
  return active?.causedByReviewVerdict === "pass" && active.reviewResponseMode === "observation";
}

export async function activate(pi: unknown, dependencies: ActivationDependencies = {}): Promise<void> {
  registerSafeMarkdownDisplayTransformer(pi);
  const executorRole = process.env.PI_REVIEW_GATE_RUNTIME_ROLE === "executor";
  // The launchers' one-shot codemode marker is consumed before any await, tool
  // registration, or model-spawned subprocess can inherit it. #421: it no
  // longer changes authority — top-level codemode admission follows Pi's live
  // registry like every other tool — so its value is not retained.
  delete process.env.PI_REVIEW_GATE_CODEMODE_DEFAULT;

  // Live session working directory. The top-level branch keeps it updated from
  // hook context; a Pi executor worker's cwd is its stable worktree root.
  let currentCwd = process.cwd();
  let executorSettlementBootstrap: PiSettlementBootstrap | undefined;
  let executorSettlementBootstrapError: Error | undefined;
  let executorToolProtectionPin: ToolProtectionLaunchPin | undefined;
  let executorToolProtectionPinError: string | undefined;
  if (executorRole) {
    try {
      // Capture and erase the signing bootstrap before the first await, tool
      // registration, model request, or model-spawned subprocess.
      executorSettlementBootstrap = capturePiSettlementBootstrap();
    } catch (error) {
      executorSettlementBootstrapError = error instanceof Error ? error : new Error("Pi executor settlement bootstrap failed.");
    }
    try {
      // One-shot parent-issued protection pin, captured and erased beside the
      // settlement bootstrap so no later model/tool await can observe it in the
      // environment. A malformed pin blocks protected admissions; it never
      // falls back to the ambient configuration file.
      executorToolProtectionPin = captureToolProtectionBootstrap();
    } catch (error) {
      executorToolProtectionPinError = error instanceof Error ? error.message : "Pi executor tool-protection bootstrap failed.";
    }
  }
  const loaded = loadConfig();
  for (const warning of loaded.warnings ?? []) {
    await sendNotice(pi, `review gate: config warning: ${warning}`);
  }

  const { config } = loaded;
  /**
   * Issue #306: one-shot consumption shared by both destination seams — the
   * subtask destination's actual transport-boundary dispatch record and the
   * orchestrator destination's in-run message_start observation. Both fire
   * at ACTUAL execution start, never at queueing or admission; persistence
   * failures are reported through the console (honest, non-model-facing) and
   * never claimed as recorded.
   */
  const consumeOneShot = (entryId: string): void => {
    consumeOneShotExecution(entryId, {
      config,
      ...(loaded.path !== undefined ? { configPath: loaded.path } : {}),
      reportError: (message) => console.warn(message),
    });
  };
  if (loaded.globallyDisabled) {
    await sendNotice(pi, `review gate: disabled (${loaded.disabledReason ?? "environment kill switch"})`);
    return;
  }

  // The pre-execution tool-protection gate (#536). One shared level and one
  // coordinated admission owner per activated runtime. A malformed stored
  // block is a derived load error, not an implicit Off: admissions stay blocked
  // until an explicit valid settings apply clears it.
  let toolProtectionLoadError = loaded.toolProtectionError;
  // Monotonic policy revision: an explicit settings apply bumps it even when
  // the resulting values equal the previous snapshot (Off → On → Off while an
  // auditor waits must invalidate the in-flight decision).
  let toolProtectionRevision = 0;
  noteToolProtectionLoadError(toolProtectionLoadError);
  // The never-audited discovery-loader treatment belongs only to the loader THIS
  // extension registered. The deferred-tool manager answers ownership from the
  // registration identity it holds, so a definition that took over the reserved
  // `tool_search` name is audited like any other tool. Until a manager exists
  // nothing is owned, and the exemption is never the default.
  let discoveryLoaderOwner: (() => boolean) | undefined;
  const toolProtection = createToolProtectionCoordinator({
    config: () => config,
    cwd: () => currentCwd,
    role: executorRole ? "executor" : "primary",
    loadError: () => toolProtectionLoadError,
    revision: () => toolProtectionRevision,
    pinned: () => executorToolProtectionPin,
    pinnedError: () => executorToolProtectionPinError,
    discoveryLoaderOwned: () => discoveryLoaderOwner?.() === true,
  });
  // Live-ingress provenance must be captured before the review gate's own
  // input handler can consume an event with action: "handled" (queued user
  // input during review). Presentation stays registered last.
  toolProtection.registerEvidenceHooks(pi);

  // Install the native Pi preflight before registering any extension tools.
  // The native batch event and execution lifecycle seams are required; without
  // them the extension must not expose tools with only partial duplicate
  // coverage. Runtime controllers are attached as each role initializes.
  let backgroundShellController: ReturnType<typeof registerBackgroundShell> | undefined;
  let executionTools: ExecutionToolManager | undefined;
  const nativeToolPreflight = new NativeToolCallPreflight({
    shellStartLiveness: (fingerprint) => backgroundShellController?.startLiveness(fingerprint) ?? { state: "unknown" },
    subtaskStartLiveness: (fingerprint) => executionTools?.startLiveness(fingerprint) ?? { state: "unknown" },
  });
  const lifecycleHooksReady = nativeToolPreflight.registerLifecycleHooks(pi);
  let toolCallObserver: (...args: unknown[]) => unknown = (...args) => nativeToolPreflight.preflight(args);
  const preflightHookReady = nativeToolPreflight.registerToolCallHook(pi, (...args) => toolCallObserver(...args));
  if (!lifecycleHooksReady || !preflightHookReady) {
    throw new Error("review gate: native duplicate-call preflight requires Pi message_end, tool_call, tool_execution_start, tool_execution_end, tool_result, and session_tree hooks; no extension tools were registered");
  }

  const webTools = dependencies.webTools ?? (canRegisterWebTools(pi) ? new WebToolManager(pi, loaded.config) : undefined);
  webTools?.register();

  // Register ApplyPatch in both the top-level orchestrator and Pi-native
  // executor runtimes. It is active by default under Pi's registered-tool
  // policy; an explicit Pi launch --tools allowlist remains authoritative, so
  // this never force-enables the tool through setActiveTools.
  if (canRegisterApplyPatchTool(pi)) {
    registerApplyPatchTool(pi);
  }

  // Register GitRead (#73) in both the top-level orchestrator and Pi-native
  // executor runtimes, before any deferred-tool authorization capture. Role
  // visibility is applied downstream, never here: the deferred-tool boundary pins
  // it to the plan/research operating mode at the top level, while durable
  // child catalogs admit it for research workers and exclude it from
  // execute-kind workers. Like ApplyPatch it is active by default under Pi's
  // registered-tool policy; an explicit Pi launch --tools allowlist remains
  // authoritative, so this never force-enables the tool through setActiveTools.
  if (canRegisterGitReadTool(pi)) {
    registerGitReadTool(pi, () => currentCwd);
  }

  // SessionSpawn exists only in the reporter-authenticated top-level sidebar
  // child. Register before deferred-tool authorization capture so ordinary
  // native allowlists, deferred discovery, and plan/research visibility keep
  // their existing authority; executor processes never receive this tool.
  // SessionHosts (read-only discovery) is registered only when that same
  // capability carries the actual authenticated inspection authority.
  // SessionPeers/SessionSend (#1020) are registered only when that same
  // capability carries the host-supplied live messaging client; executors and
  // every other delegated worker are permanently excluded.
  if (!executorRole) {
    const sessionHostCapability = getSessionHostSpawnCapability();
    registerSessionSpawnTool(pi, sessionHostCapability);
    registerSessionHostsTool(pi, sessionHostCapability);
    registerSessionPeerTools(pi, sessionHostCapability);
  }

  if (executorRole) {
    if (canRegisterBackgroundShell(pi)) {
      backgroundShellController = registerBackgroundShell(
        pi,
        (toolCallId, toolName) => nativeToolPreflight.admittedSubmittedFingerprint(toolCallId, toolName),
        (toolCallId, toolName) => nativeToolPreflight.observeReturnedError(toolCallId, toolName),
      );
    }
    const deferredTools = new DeferredToolManager(pi);
    registerDeferredToolLifecycleHooks(pi, deferredTools);
    discoveryLoaderOwner = () => deferredTools.ownsDiscoveryLoader();
    // Issue #434: a tool outside this executor's captured catalog is absent from
    // its declarations, so a direct attempt takes Pi's early unknown-tool path
    // before the tool_call hook can run. This handler explains that outcome from
    // the captured catalog alone (never live deny preferences, never the deny
    // selector) while leaving Pi's own result otherwise intact.
    registerHook(pi, "message_end", (...args) => {
      const event = args[0];
      const message = typeof event === "object" && event !== null ? (event as { message?: unknown }).message : undefined;
      const replacement = deferredTools.clarifyExecutorMissingToolResult(message);
      return replacement === undefined ? undefined : { message: replacement };
    });
    let terminal = false;
    const acknowledgementFailure = () => executorSettlementBootstrapError
      ?? (!executorSettlementBootstrap || terminal ? new Error(
        "Pi executor settlement bootstrap is unavailable or retired. Executor reload/replacement is unsupported; restart this worker with a fresh parent-issued identity.",
      ) : undefined);
    toolCallObserver = async (...args) => {
      const failure = acknowledgementFailure();
      if (failure) return { block: true, reason: failure.message };
      const name = extractToolName(args);
      const nested = hasNestedToolCallParent(args);
      if (!deferredTools.toolCallAllowed(name, nested)) return executorToolAuthorizationBlock(name, nested, deferredTools.executorToolAuthorizationReason(name, nested));
      const decision = nativeToolPreflight.preflight(args);
      if (decision) return decision;
      // The gate adds one restriction after every existing guard admitted the
      // call. Off returns immediately and leaves the native result untouched.
      const protectionDecision = await toolProtection.admitToolCall(args);
      if (protectionDecision) {
        nativeToolPreflight.markPolicyBlocked(
          extractToolCallId(args) ?? "",
          name,
          protectionDecision.reason,
          protectionDecision.auditTimeout === true,
        );
        // The host action stays exactly `{block, reason}`: the audit-timeout
        // marker is this extension's own accounting signal, never host input.
        return { block: true as const, reason: protectionDecision.reason };
      }
      return undefined;
    };
    if (!isDeferredToolHost(pi)) {
      // This reduced executor has no bootstrap hooks below, so reset the
      // preflight alongside its existing session lifecycle handlers. The
      // loader itself registers late (session_start) on supported hosts.
      registerHook(pi, "session_start", () => nativeToolPreflight.reset());
      registerHook(pi, "session_shutdown", () => nativeToolPreflight.reset());
      // #84 diagnostics stay available even on this reduced executor host:
      // register the bridge after the background shell's own lifecycle hooks
      // so its shutdown reset can never be dispatched ahead of the reaper.
      registerStreamFailureReporting(pi);
      toolProtection.registerPresentationHooks(pi);
      return;
    }
    const serializedToolCatalog = process.env[EXECUTOR_TOOL_CATALOG_ENV];
    const executorToolCatalog = executorBootstrapToolCatalog(serializedToolCatalog);
    if (executorToolCatalog?.allowedToolCatalog.includes(WORKER_MESSAGE_TOOL_NAME) && canRegisterBackgroundShell(pi)) {
      pi.registerTool({
        name: WORKER_MESSAGE_TOOL_NAME,
        label: "Message parent",
        description: WORKER_MESSAGE_DESCRIPTION,
        parameters: WORKER_MESSAGE_SCHEMA,
        execute: async (_id: string, args: unknown) => ({
          content: [{ type: "text", text: WORKER_MESSAGE_SUBMITTED }],
          details: { message: parseWorkerMessage(args) },
        }),
      });
    }
    registerHook(pi, "session_start", async (...args) => {
      nativeToolPreflight.reset();
      const context = extractContext(args);
      const sessionIdentity = typeof context === "object" && context !== null
        ? (context as { sessionManager?: unknown }).sessionManager
        : undefined;
      // Late loader registration with the host-native parameter schema, before
      // the authorization capture that pins this worker's boundary.
      await deferredTools.registerWithNativeSchema();
      deferredTools.sessionStart(sessionIdentity, executorToolCatalog, true);
      // Keep the one-shot bootstrap only until session_start so extension
      // reloads during initialization can still consume it. Worker tools and
      // their subprocesses never inherit the hidden catalog.
      delete process.env[EXECUTOR_TOOL_CATALOG_ENV];
    });
    registerHook(pi, "before_agent_start", (...args) => {
      deferredTools.reapply();
      // #388: Pi 1.2 also reaches this hook for idle custom-message runs;
      // earlier hosts never injected the inventory into those runs.
      if (isCustomMessageRunStart(args)) return undefined;
      return deferredToolPromptInjection(deferredTools.startupGuidance(), extractSystemPrompt(args));
    });
    registerHook(pi, "tool_result", () => {
      deferredTools.reapply();
    });
    let settlementGeneration = 0;
    let receiptPublication = Promise.resolve();
    // Bootstrap secrets are intentionally erased, not persisted across reload.
    // Pi logs most hook errors and continues: block tools explicitly, and never
    // publish a replacement receipt or reset a generation under the old identity.
    registerHook(pi, "session_shutdown", async () => {
      nativeToolPreflight.reset();
      terminal = true;
      // Retire acknowledgements even if terminal browser cleanup fails. Wait
      // for any publication already in flight so it cannot recreate the file.
      await Promise.all([
        webTools?.cleanup(),
        receiptPublication.catch(() => undefined).then(async () => {
          if (executorSettlementBootstrap) await removePiSettlementReceipt(executorSettlementBootstrap);
        }),
      ]);
    });
    registerHook(pi, "agent_settled", async () => {
      const failure = acknowledgementFailure();
      if (failure) throw failure;
      const generation = ++settlementGeneration;
      // Authenticate model settlement, NOT browser quiescence. The browser
      // remains live until explicit close or terminal worker/session shutdown.
      receiptPublication = receiptPublication.then(async () => {
        if (terminal) throw acknowledgementFailure();
        await publishPiSettlementReceipt(executorSettlementBootstrap!, generation);
      });
      await receiptPublication;
    });
    // #84: bounded in-memory capture of errored assistant (model stream)
    // failures, correlated per toolCallId so failed tool cards report honestly
    // and the model receives a concise sanitized note when the failure details
    // leave its active context. No durable sidecar exists; the store rebuilds
    // from session entries on session_start/session_tree and never changes
    // retry/transport behavior. Registered after every critical executor
    // lifecycle hook so its session_shutdown reset can never be dispatched
    // ahead of settlement retirement or the background shell's own reaper.
    registerStreamFailureReporting(pi);
    toolProtection.registerPresentationHooks(pi);
    return;
  }

  // The extension selects one mode segment per run; the launcher no longer
  // permanently appends orchestration instructions.
  const operatingModeSegments = loadOperatingModeSegments(join(__dirname, "..", "..", "scripts"));

  backgroundShellController = canRegisterBackgroundShell(pi)
    ? registerBackgroundShell(
      pi,
      (toolCallId, toolName) => nativeToolPreflight.admittedSubmittedFingerprint(toolCallId, toolName),
      (toolCallId, toolName) => nativeToolPreflight.observeReturnedError(toolCallId, toolName),
    )
    : undefined;

  // The compact loader registers at session start — after executionTools.sync()
  // has registered and reconciled every legitimately available top-level
  // execution tool and before the session's first live authorization
  // reconciliation (#421: top-level authority is derived from Pi's current
  // registry, never from the restored loadout). Late registration keeps Pi's load-time replaceable-
  // builtin collision pass from seeing a competing tool_search definition, and
  // registerWithNativeSchema reuses the host-native parameter schema.
  const deferredTools = new DeferredToolManager(
    pi,
    () => config.operatingMode,
    (name) => name !== YOU_SHOULD_KNOW_TOOL_NAME || config.youShouldKnow?.enabled !== false,
    undefined,
    // Issue #434: the primary agent's own live deny list. It narrows only this
    // top-level role view (declarations, startup inventory, discovery, search,
    // activation, and direct/nested calls); the authoritative pre-role-deny
    // catalog stays intact for new executor admission, and executor-only
    // denials are applied there instead. The live config object is mutated in
    // place by the settings apply paths, so the next managed write after an
    // apply sees the updated list with no reload or refresh.
    (name) => config.tools?.topLevelDeny?.includes(name) === true,
  );
  registerDeferredToolLifecycleHooks(pi, deferredTools);
  discoveryLoaderOwner = () => deferredTools.ownsDiscoveryLoader();
  // Issue #434: a top-level denied tool is removed from the model-visible
  // declarations, so Pi's own early tool lookup answers a direct attempt with
  // `Tool <name> not found`, or on Pi 1.11+ advice to call it from a codemode
  // script, before the tool_call blocking hook can run. Pi's
  // documented message_end seam may replace a finalized message with the same
  // role, so the primary runtime appends the exact settings explanation there;
  // the conversion refuses to relabel any absence it cannot attribute to the
  // applied primary deny list (see clarifyPrimaryDenialResult). Executor
  // runtimes are not wired here: a worker's captured catalog is its sole
  // authority and it never re-reads live deny preferences.
  registerHook(pi, "message_end", (...args) => {
    const event = args[0];
    const message = typeof event === "object" && event !== null ? (event as { message?: unknown }).message : undefined;
    executionTools?.observeReviewResponse(message);
    const replacement = deferredTools.clarifyPrimaryDenialResult(message);
    return replacement === undefined ? undefined : { message: replacement };
  });

  // Pending questions and notices (issues #95/#295): both user-input tools
  // register before session_start so they enter the same deferred-tool
  // authorization boundary; the pending list shortcut and persistent panel
  // widget are shared. Top level only — executor runtimes gain no input tool.
  const userQuestions = registerUserQuestions(pi, {
    isNoticeFeatureEnabled: () => config.youShouldKnow?.enabled !== false,
  });

  // Issue #92: automatic notification consumers of unified expansion. The five
  // orchestrator-facing custom messages (subtask event/watch, background-shell
  // wake, scheduled task event, scheduled orchestrator turn) register a message
  // renderer over the SAME shared presentation core the tool-result rollout
  // uses, so they collapse to a truthful summary and expand to the complete
  // existing notification text. Top level only — executor runtimes send none of
  // these. A host without registerMessageRenderer keeps the full native fallback.
  const notificationRenderersRegistered = registerNotificationMessageRenderers(pi);
  // Unified expansion peers (#92, wiring via src/host-peer-loader.ts): a compiled
  // extension entry (pi >= 0.86 native import) cannot resolve the host's
  // pi-tui / key-hint packages by bare `require` name, so the shared
  // presentation renderers resolve them asynchronously. Start resolving now and
  // complete it during interactive session setup below, strictly before the
  // first render; a genuinely absent peer keeps the documented native fallback.
  void warmNativeExpansionHost();
  void warmPiTuiHost();
  if (!notificationRenderersRegistered) {
    // Honest degradation: the host predates registerMessageRenderer, so the five
    // notification types render through the host's default label + full-Markdown
    // box (no compaction). Delivery and model-visible content are unchanged.
    await sendNotice(pi, "review gate: host has no message renderer API; notifications use full-text rendering");
  }

  const state = createState();
  state.checkpointScope = dependencies.initialCheckpointScope;
  let currentScopedModels: string[] = [];
  let sessionActive = true;
  let sessionEpoch = 0;
  // A single continuous Pi custom prompt owns the sidebar's native Input
  // contribution for the queue. The executor registration returned above.
  const overrides = new ToolProtectionOverrideQueue();
  registerHook(pi, "session_tree", () => overrides.clear());
  registerHook(pi, "tool_execution_end", (...args) => {
    const id = extractToolCallId(args);
    if (!id) return;
    // Pi cancels outstanding nested calls when the script ends. Its child
    // signal isn't exposed to tool_call hooks, which may still be awaiting us.
    // The preflight's own hook, registered first, has already noted this end.
    overrides.retireInactive(callId => nativeToolPreflight.canOverride(callId));
  });
  let checkpointRestartBlocked: string | undefined;
  const reviewCancellation = createReviewCancellationCoordinator();
  const sessionAbortController = new AbortController();

  // The session persistence owner holds the late-bound store, the serialized
  // save-and-release tail, and the checkpoint-owner ledger. It is constructed
  // before the execution manager so the manager's association callback can be
  // wired to its confirmed-save operation; the root mediates both directions
  // of that binding (the live association snapshot sampled at save admission,
  // and onAssociationsChanged below).
  const sessionPersistence = createSessionPersistence({
    pi,
    // Retirement failures are user-only local warnings on the live session UI
    // (localUiTarget is assigned below, before any save can run).
    warnRetirementFailure: (message) => sendLocalWarning(localUiTarget, message),
    state,
    isSessionActive: () => sessionActive,
    associations: () => executionTools?.associations(),
    reviewConfig: () => effectiveReviewConfig(),
  });
  // Latest native event/settings UI context (#465). User-only local warnings
  // (evidence method, settings-driven controller notices) go here as
  // warning-level UI notices, never as model input.
  let localUiTarget: unknown = pi;
  executionTools = new ExecutionToolManager({
    pi,
    applicationSession: () => ({ backend: "pi", conversationId: state.checkpointScope?.sessionId }),
    config,
    state,
    cwd: () => currentCwd,
    submittedFingerprintFor: (toolCallId, toolName) => nativeToolPreflight.admittedSubmittedFingerprint(toolCallId, toolName),
    onNativeToolError: (toolCallId, toolName) => nativeToolPreflight.observeReturnedError(toolCallId, toolName),
    authorizedTools: () => deferredTools.authorizedToolNames(),
    // #682: live top-level call policy for sharedManagedTool only; Pi calls keep their tool_call observer.
    liveToolCallAllowed: (toolName) => deferredTools.toolCallAllowed(toolName, false),
    notify: (message) => sendLocalWarning(localUiTarget, message),
    // The session writer owns retirement and retries, even when a release fails.
    // A standalone controller's bare durable save carries no such receipt.
    onAssociationsChanged: () => acknowledgeOwnerRetiringSave(() => sessionPersistence.persistConfirmed()),
    onExpandedViewChanged: async (expanded) => {
      if (!loaded.path) {
        throw new Error("No persistent review-gate config file is loaded.");
      }
      // The view toggle persists only its owned disk preference. Installing
      // the disk-derived result into the live config here would reset
      // session-only (Escape-applied) executor, reviewer, mode, and catalog
      // choices while their pending-delta metadata still references them;
      // the live config is the sole active state, so only its owned ui field
      // changes after the awaited persistence. Live scheduled-task fields
      // (including one-shot alreadyRun) are never touched by this path.
      await persistSubtasksViewPreference(loaded.path, expanded);
      config.ui = { ...config.ui, subtasksViewExpanded: expanded };
    },
    onScheduledDispatchRecorded: consumeOneShot,
  });

  // Issue #26: process-local scheduled-execution runtime. The live On/Off
  // switch lives in a process-global holder that survives /reload; this
  // per-activation timer loop attaches to each session and detaches with
  // it, so timers never outlive their orchestrator while the switch keeps
  // its state across reloads. Dispatch goes straight through the ordinary
  // subtask start path — no model or orchestrator launch turn — and every
  // outcome flows through the existing owner-scoped notification policy.
  //
  // Issue #222: the per-entry schedule destination is resolved by the shared
  // dispatch layer. Scheduled subtask admissions additionally wake the model
  // through the shared non-model-initiated launch notice (partial #215),
  // held causally ordered by the controller's launch-notice gate so a fast
  // completion can never precede the notice naming it.

  /** Issue #26: owner wake for scheduler-only events (skip/overdue drop/dispatch failure). */
  const wakeSchedulerOwner = async (content: string): Promise<void> => {
    if (!deliverScheduledEvent(pi, content)) {
      await sendNotice(pi, content);
    }
  };

  /**
   * Issue #222: truthful turn-end observability for scheduled orchestrator
   * turns. Its attribution hooks observe run and message boundaries before
   * model work. The tracker's agent_settled handler is registered after the
   * review gate's own handler, so review settlement finishes before the
   * tracker marks an attributed occurrence complete. A host without hooks
   * is rejected before an orchestrator turn is sent, and the limitation is
   * reported instead.
   */
  const orchestratorTurnTracker = new ScheduledOrchestratorTurnTracker({
    // Issue #306: the in-run message_start observation is the one-shot
    // consumption point for this destination — the provider turn started.
    onObserved: (occurrence) => consumeOneShot(occurrence.entryId),
  });
  // Lifecycle-test seam: exposes the live tracker so host-faithful tests can
  // observe attribution and settlement state.
  dependencies.orchestratorTurnsTestAccess?.(orchestratorTurnTracker);

  // The review-turn coordinator owns the automatic review protocol's mutable
  // state: active abort/settled/status references, agent-run activity and the
  // settlement input hold, per-cycle usage/abort/question accumulators and the
  // reviewer-question pause waiters, the evidence-capture barrier, the
  // background-completion monitor/deferral state, and the triggering-message
  // failure flag. It returns handler bodies and narrow operations; every hook
  // registration stays in this root's manifest.
  const warnPrimaryEvidence = (message: string, required = false): Promise<void> => sendPrimaryEvidenceWarning(localUiTarget, message, required);
  const applyPrimaryEvidenceSettings = createPrimaryEvidenceSettings({
    config, state, cwd: () => currentCwd, persist: () => sessionPersistence.persist(), warn: warnPrimaryEvidence,
    reviewActive: () => reviewCancellation.current() !== undefined,
  });
  const promptTiming = createPromptTiming(() => state.checkpointScope?.sessionId);
  const reviewTurn = createReviewTurnCoordinator({
    pi,
    prompts: promptTiming,
    state,
    config,
    scopedModels: () => currentScopedModels,
    isSessionActive: () => sessionActive,
    observeCwd: (args) => { currentCwd = extractCwd(args, currentCwd); },
    cwd: () => currentCwd,
    syncExecutionContext: (args) => {
      localUiTarget = extractContext(args) ?? pi;
      updateScopedModels(args);
      executionTools.setScopedModels(currentScopedModels);
      executionTools.setUiContext(extractContext(args) ?? pi);
    },
    checkpointRestartBlocked: () => checkpointRestartBlocked,
    effectiveReviewConfig: () => effectiveReviewConfig(),
    applyPendingEvidenceSettings: applyPrimaryEvidenceSettings,
    warnEvidenceMethod: warnPrimaryEvidence,
    persist: () => sessionPersistence.persist(),
    persistAutomaticDelivery: () => sessionPersistence.persistAutomaticDelivery(),
    backgroundShell: () => backgroundShellController,
    reviewReadiness: () => executionTools.reviewReadiness(),
    reviewActivityRevision: () => executionTools.reviewActivityRevision(),
    pendingReviewWakes: () => executionTools.pendingReviewWakes(),
    reapplyDeferredTools: () => deferredTools.reapply(),
    cancellation: reviewCancellation,
    orchestratorTurns: orchestratorTurnTracker,
  });

  /**
   * Issue #222: fail-closed orchestrator-turn admission guard, read at each
   * dispatch: a host without every essential run-lifecycle hook can neither
   * arm the review gate before a scheduled turn's model request (nothing on
   * a Pi <= 1.1 idle path emits before_agent_start, so message_start is the
   * one seam every supported host provides) nor attribute and settle the
   * occurrence, and a blocked review restart cannot settle reviews at all.
   * The unsafe scheduled turn is never delivered.
   */
  const orchestratorTurnUnsafeReason = (): string | undefined => {
    if (orchestratorTurnTracker.turnEndTracking === "unavailable") {
      return "the host does not expose the agent run-lifecycle hooks (agent_start, message_start, agent_end, agent_settled) this destination requires to arm review before the scheduled turn's model request and to attribute and settle the occurrence";
    }
    if (checkpointRestartBlocked) {
      return `the review gate is blocked for this session (fresh checkpoint restart failed: ${checkpointRestartBlocked}), so the scheduled turn could not be reviewed; nothing was delivered`;
    }
    const triggeringFailure = reviewTurn.triggeringFailure();
    if (triggeringFailure) {
      return `${triggeringFailure}; scheduled orchestrator turns are blocked for this session`;
    }
    return undefined;
  };

  const schedulerSwitch = getSchedulerRuntime();
  /**
   * Issue #222: one due occurrence of one scheduled entry, routed by the
   * entry's destination through src/scheduling/dispatch.ts. `dueAt` is the
   * exact absolute minute the runtime sampled, so every skip and failure wake
   * reports the scheduled due time — never the (possibly late) dispatch
   * instant. Subtask entries keep the ordinary subtask dispatch path (with
   * its overlap skip, overdue drop, and fail-closed failure reporting) plus
   * the shared model-facing launch notice; orchestrator-turn entries deliver
   * into the existing agent and complete when the initiating turn ends.
   */
  const dispatchScheduledEntry = createScheduledEntryDispatcher({
    pi,
    executionTools,
    reportOwnerEvent: wakeSchedulerOwner,
    uiNotice: (message) => sendNotice(pi, message),
    consoleWarn: (message) => console.warn(message),
    deliverLaunchNotice: async (notice: SubtaskLaunchNotice) => {
      // The bounded attempt is inside the shared module; an unavailable
      // channel is never a silent launch: the execution stays admitted and
      // the missing model wake is reported through the honest UI channel (a
      // console report follows in the dispatch layer, which holds the
      // outcome, so the UI notice carries only the user-visible part, and an
      // uncertain window is never claimed either way).
      const outcome = await deliverSubtaskLaunchNotice(pi, notice);
      if (outcome === "unavailable") {
        await sendNotice(pi, `review gate: scheduled launch notice for execution ${notice.executionId} could not be delivered to the model; the execution was admitted and its ordinary notifications remain active`);
      } else if (outcome === "uncertain") {
        await sendNotice(pi, `review gate: scheduled launch notice for execution ${notice.executionId} was accepted by the host but did not acknowledge within its bounded window; whether it was enqueued is UNKNOWN and it may still arrive`);
      }
      return outcome;
    },
    checkScheduledImages: async (entry: ScheduledTaskEntryConfig) => {
      if (loaded.path) {
        await assertScheduledImagesPresent(entry.instructions, managedScheduledImageRoot(loaded.path));
      }
    },
    orchestratorTurns: orchestratorTurnTracker,
    orchestratorTurnUnsafeReason,
  });
  const scheduledRuntime = new ScheduledTaskRuntime({
    switchState: schedulerSwitch,
    catalog: () => config.scheduledTasks,
    onDue: (entryId, entry, dueAt, overdue) => dispatchScheduledEntry(entryId, entry, dueAt, overdue),
    onError: (message) => sendNotice(pi, `review gate: ${message}`),
    ...(dependencies.schedulerTimer?.now !== undefined ? { now: dependencies.schedulerTimer.now } : {}),
    ...(dependencies.schedulerTimer?.tickIntervalMs !== undefined ? { tickIntervalMs: dependencies.schedulerTimer.tickIntervalMs } : {}),
  });

  const effectiveReviewConfig = () => {
    if (state.reviewWindow && !state.reviewWindow.reviewConfig) {
      freezeReviewWindowConfig(state, config, currentScopedModels);
    }
    return state.reviewWindow?.reviewConfig
      ?? state.lastQuestionWindow?.reviewConfig
      ?? materializeReviewConfig(config, currentScopedModels);
  };
  // The construction-time subscription slot is preserved exactly: attach the
  // coordinator's lifecycle handler to the controller now (a no-op when the
  // host has no ShellStart), and re-attach after every session_start reset.
  reviewTurn.attachBackgroundLifecycle();

  registerHook(pi, "session_shutdown", async (...args) => {
    nativeToolPreflight.reset();
    sessionEpoch += 1;
    sessionActive = false;
    overrides.clear();
    setStatus(extractContext(args) ?? pi, "review-gate", undefined);
    setStatus(extractContext(args) ?? pi, "review-gate-mode", undefined);
    sessionAbortController.abort();
    // Settle every pending question and sync waiter for the dying session so
    // nothing can outlive it; the abort above already interrupted active runs.
    userQuestionsEndSession(userQuestions?.controller);
    // Coordinator shutdown preserves the original order: abort and await the
    // active review first, then clear the status tracker, then reset run,
    // settlement, monitor, and question-pause state.
    await reviewTurn.shutdownReview();
    await reviewTurn.clearStatusTracker();
    reviewTurn.resetForShutdown();
    // Issue #26: stop future dispatches for the dying session first; active
    // scheduled subtasks are NOT interrupted — they settle through the
    // controller's own shutdown/recovery semantics below.
    scheduledRuntime.detach();
    // Issue #222: a new session can never complete (or settle) the previous
    // session's orchestrator-turn occurrences; correlation state is per
    // session and cleared at both boundaries.
    orchestratorTurnTracker.resetSession();
    // #1415: a controller save can reject after it has done the in-memory
    // shutdown transitions. Finish every remaining application cleanup step,
    // including session persistence and detach, before surfacing the failure.
    const shutdownFailures: unknown[] = [];
    const attemptShutdown = async (operation: () => Promise<unknown>): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        shutdownFailures.push(error);
      }
    };
    await attemptShutdown(() => executionTools.shutdown());
    await attemptShutdown(async () => { await webTools?.cleanup(); });
    await attemptShutdown(() => cleanupReviewBundles(
      state,
      config.deleteSpawnedPiSessionsOnCleanup === true,
      (message) => void sendNotice(pi, message),
    ));
    await attemptShutdown(() => reviewTurn.drainEvidenceCaptures());
    await attemptShutdown(() => sessionPersistence.persist(true));
    await attemptShutdown(() => sessionPersistence.drain());
    await attemptShutdown(() => executionTools.detach());
    discardSessionState(state);
    if (shutdownFailures.length === 1) throw shutdownFailures[0];
    if (shutdownFailures.length > 1) {
      throw new AggregateError(shutdownFailures, "Session shutdown completed with multiple failures.");
    }
  });

  registerHook(pi, "session_start", async (...args) => {
    // Coordinate the authenticated session-host reporter's FIRST loaded status
    // with this exact session's restore boundary. The reporter is loaded first
    // and returns before this hook runs; it waits for this completion marker
    // (or its single bounded fallback) before publishing Ready. A fresh runtime
    // therefore never replays prior busy/unknown history as its first state.
    let restoreSessionId: string | undefined;
    try {
      restoreSessionId = reviewCheckpointScopeFromContext(extractContext(args))?.sessionId;
    } catch {
      restoreSessionId = undefined;
    }
    const restoreCompletion = beginSessionHostRestore(restoreSessionId);
    try {
    const restoreSessionEpoch = ++sessionEpoch;
    overrides.clear();
    const context = extractContext(args);
    const notifyRestore = captureSessionNotice(pi, context, () =>
      sessionActive && sessionEpoch === restoreSessionEpoch);
    await dependencies.sessionStartInitializationTestBarrier?.();
    if (sessionEpoch !== restoreSessionEpoch) return;
    // Issue #222: session boundaries reset orchestrator-turn correlation —
    // only runs of the CURRENT session may settle its deliveries.
    orchestratorTurnTracker.resetSession();
    reviewTurn.clearTriggeringFailure();
    // Issue #213: interactive TUI sessions prewarm the running Pi agent peer
    // immediately — a fire-and-forget native import that overlaps the rest of
    // this hook (no timer, no visible UI) so the first /review-settings menu
    // and native textbox consume an already-cached module instead of pausing
    // on a cold load. Non-TUI modes never prewarm, and any failure keeps
    // today's on-demand/fail-closed behavior. The prewarm call itself stays
    // fire-and-forget; the expansion-peer warm below awaits the same in-flight
    // module records.
    if (contextIsInteractiveTui(extractContext(args))) {
      void prewarmPiAgentPeer();
      // #92: complete the expansion-peer resolution BEFORE anything renders —
      // pi draws the initial (restored) transcript only after this hook
      // completes, so a compiled deployment whose bare require() cannot see
      // the host packages is fully wired ahead of the first message or tool
      // row. Both waits join the prewarm's own in-flight module records; a
      // genuinely absent peer keeps the honest native full fallback instead
      // of failing the session.
      await Promise.all([warmNativeExpansionHost(), warmPiTuiHost()]);
      // During agent_settled Pi can defer the ordinary input event until
      // the review returns. Observe submission without sending the text again.
      await observeChatSubmissions(context, () => sessionEpoch === restoreSessionEpoch,
        (text) => {
          if (!sessionActive) return;
          promptTiming.editorSubmitted(text);
          reviewTurn.noteUserInput();
        }).catch(() => undefined);
    }
    await sessionPersistence.awaitSaveTail();
    promptTiming.reset();
    nativeToolPreflight.reset();
    sessionActive = true;
    currentCwd = extractCwd(args, currentCwd);
    reviewTurn.resetForSessionStart();
    updateScopedModels(args);
    executionTools.setScopedModels(currentScopedModels);
    executionTools.setUiContext(context ?? pi);
    localUiTarget = context ?? pi;
    discardSessionState(state);
    checkpointRestartBlocked = undefined;
    sessionPersistence.resetLedger();
    // #301: raw checkpoints live in this live session's external namespace
    // under Pi's agent-data directory, for persisted and in-memory sessions
    // alike. The scope comes from the live session id, never from a session
    // file location or a persisted descriptor.
    state.checkpointScope = reviewCheckpointScopeFromContext(context) ?? dependencies.initialCheckpointScope;
    const deferredSessionIdentity = typeof context === "object" && context !== null
      ? (context as { sessionManager?: unknown }).sessionManager
      : undefined;
    // Bind the pending-question controller to this session's identity; every
    // registration, presentation, and submission rechecks it, so questions
    // never cross switch/new/fork. Only an interactive TUI session can ever
    // answer or decline a question (RPC/print/JSON have no key input), so the
    // surface stays fail-closed everywhere else.
    userQuestionsBeginSession(userQuestions?.controller, deferredSessionIdentity);
    userQuestions?.setInteractiveUi(contextIsInteractiveTui(context));
    // The panel renders through the event context's widget surface (the
    // installed host does not expose it on the extension API object), so
    // note this session's live context before reconciling. A new session
    // never inherits another session's panel, and an unusable identity must
    // clear any stale one (beginSession does not notify in that case).
    userQuestions?.noteContext(context);
    userQuestions?.syncPanel();
    const identity = sessionPersistenceIdentity(context, currentCwd);
    const activityRestoreOptions = identity
      ? { sessionOwner: JSON.stringify([identity.sessionId, identity.sessionFile, identity.cwd]) }
      : {};
    const appendEntry = typeof pi === "object" && pi !== null && "appendEntry" in pi && typeof pi.appendEntry === "function"
      ? pi.appendEntry.bind(pi) as (customType: string, data: unknown) => void
      : undefined;
    const stateStore = identity && appendEntry
      ? new SessionStateStore(identity, appendEntry)
      : identity ? new SessionStateStore(identity) : undefined;
    // The persistence owner keeps its own late-bound reference to the store
    // for the save tail and the stale-store check.
    sessionPersistence.bindStore(stateStore);
    let restoredRevision: number | undefined;
    let damagedReviewRestart = false;
    if (stateStore) {
      let preparingStorage = true;
      try {
        await prepareNativeSessionStorage(context, stateStore.identity);
        if (sessionEpoch !== restoreSessionEpoch) return;
        preparingStorage = false;
        // An authentic pending Primary review survives an unverifiable checkpoint
        // with its descriptors intact. The store still cuts over the remaining
        // damage (a closed question window), where no pending work is rebaselined.
        const restored = await stateStore.restore(currentCwd, state.checkpointScope, { retainPrimaryReview: true });
        if (restored) {
          if (restored.reviewCutover === "damaged_checkpoint") {
            // Preserve the authentic prior review and its damaged record/pin
            // before writing any fresh state. link+unlink quarantine is
            // no-clobber; a failed move must never allow overwrite.
            let preserved: string;
            try {
              preserved = await stateStore.quarantine();
            } catch (error) {
              checkpointRestartBlocked = `quarantine failed (${safeRestoreFailureDiagnostic(error)})`;
              throw error;
            }
            await sendNoticeUnlessItThrows(context ?? pi,
              `review gate: previous review cannot resume (checkpoint ${restored.damagedCheckpointReason}); preserved prior state at ${boundPath(preserved)} and its owned records in place. Already-present edits become the new baseline; prior edits were not reviewed. Starting a fresh checkpoint without confirmation.`);
          }
          replaceReviewGateState(state, restored.state);
          await executionTools.restoreAssociations(restored.execution, activityRestoreOptions, notifyRestore);
          // Persisted windows never carry their frozen reviewer configuration;
          // they are re-frozen against the current settings. When the review
          // settings changed since the last save, reconcile by continuing with
          // the current configuration instead of blocking: the preserved
          // baseline, evidence, and completed history stay untouched and are
          // reviewed with the currently configured reviewers.
          const reconciliation = reconcileRestoredReviewWindows(state, restored, config, currentScopedModels);
          if (reconciliation.configurationChanged && reconciliation.windows > 0) {
            await sendNotice(context ?? pi, `review gate: review settings changed since the persisted state; reconciled ${reconciliation.windows} review window(s) with the current configuration (${reconciliation.reviewers} configured reviewer(s)); preserved evidence and history are unchanged`);
          }
          restoredRevision = restored.revision;
          if (restored.unavailableCheckpointReason !== undefined) {
            // Nothing is captured, latched or queued here: the next review
            // verifies the retained descriptors itself and owns the outcome.
            const policy = primaryEvidencePolicy(config, state);
            try {
              await warnPrimaryEvidence(restoredCheckpointWarning(restored.unavailableCheckpointReason, policy));
            } catch {
              // A failed notice must not discard the restored review; settlement
              // discloses the same checkpoint failure again.
            }
          }
          if (restored.reviewCutover === "damaged_checkpoint") {
            damagedReviewRestart = true;
            try {
              // Arm immediately on restart, before another turn can edit the
              // workspace; never reuse any verdict or evidence from the old
              // window. before_agent_start will attach its exchange baseline.
              const captured = await observeReviewPhase({
                observation: promptTiming.arming(), event: "review.capture", reason: "restore",
                describe: (value) => describeCapture(value, undefined),
              }, () => captureReviewCheckpoint(currentCwd, `window-${state.nextReviewWindowId}-${randomUUID()}`, {
                scope: state.checkpointScope, reviewCaptureTimeoutMs: config.reviewCaptureTimeoutMs,
              }));
              const timedOut = captured.status !== "ok" && reviewCaptureTimeoutDetail(captured) !== undefined;
              if (captured.status !== "ok" && !timedOut) throw new Error(`checkpoint capture failed (${captured.reason})`);
              // A capture that only ran out of time damages nothing, so it takes
              // the ordinary initial-capture policy instead of blocking the
              // session. Fallback Off (and configured Tools only) leaves no
              // window here: the next prompt arms one under that same policy.
              const policy = primaryEvidencePolicy(config, state);
              if (timedOut && !policy.toolOnly) {
                const { detail, warning } = initialReviewCheckpointFailure(captured, policy.snapshotFailureFallback, state.primarySnapshotFallback !== true);
                await warnPrimaryEvidence(warning, !policy.snapshotFailureFallback);
                if (policy.snapshotFailureFallback) {
                  latchPrimarySnapshotFallback(state);
                  beginAgentRun(state);
                  setReviewWindowCheckpointBaseline(state, toolReviewBaseline(currentCwd, true));
                  if (state.reviewWindow) rememberReviewCheckpointFailure(state.reviewWindow, detail);
                  freezeReviewWindowConfig(state, config, currentScopedModels);
                }
              } else if (timedOut) {
                await warnPrimaryEvidence(`WARNING: Restart ${reviewCaptureTimeoutDetail(captured)}. Tools only remains active.`);
              } else if (captured.status === "ok") {
                beginAgentRun(state);
                setReviewWindowCheckpointBaseline(state, {
                  kind: "checkpoint", descriptor: captured.value, cwd: currentCwd, capturedAt: new Date().toISOString(),
                });
                freezeReviewWindowConfig(state, config, currentScopedModels);
              }
              if (!await sessionPersistence.saveAndRetire(stateStore)) {
                throw new Error("fresh checkpoint state was not durably saved");
              }
              if (!timedOut) await sendNoticeUnlessItThrows(context ?? pi, "review gate: fresh checkpoint captured; only edits after this reset can receive a new review verdict");
            } catch (captureError) {
              checkpointRestartBlocked = safeRestoreFailureDiagnostic(captureError);
              stateStore.markUnavailable("fresh checkpoint restart failed");
              await sendNoticeUnlessItThrows(context ?? pi,
                `review gate: fresh checkpoint could not be durably captured (${checkpointRestartBlocked}); prior review remains preserved; review is blocked. Repair the workspace or storage and restart`);
            }
          } else {
            sessionPersistence.adoptRestoredOwners();
          }
        } else {
          // A readable absence for this exact native session is an authoritative
          // empty association set, unlike the fallbacks below after restore failure.
          await executionTools.restoreAssociations({ waveRoots: [], bundles: [], groupRoots: [] }, activityRestoreOptions, notifyRestore);
        }
      } catch (error) {
        if (preparingStorage) {
          if (sessionEpoch !== restoreSessionEpoch) return;
          const reason = safeRestoreFailureDiagnostic(error);
          stateStore.markUnavailable(`session storage preparation failed: ${reason}`);
          await sendNoticeUnlessItThrows(context ?? pi,
            `review gate: Pi session storage could not be prepared (${reason}); review-gate persistence is disabled for this session. Check the native session directory and restart`);
        } else if (error instanceof SessionStateCwdMismatchError) {
          await handleCwdMismatchRestore(context ?? pi, stateStore, error, currentCwd);
        } else {
          // Fail closed: never overwrite a sidecar that failed to restore.
          stateStore.markUnavailable(`restore failed: ${safeRestoreFailureDiagnostic(error)}`);
          await sendNoticeUnlessItThrows(
            context ?? pi,
            `review gate: persisted conversation state was not restored (${safeRestoreFailureDiagnostic(error)}); the state file was left untouched at ${boundPath(stateStore.path)}; review-gate persistence is disabled for this session to avoid overwriting it; resolve the issue manually and restart`,
          );
        }
        // Only after the store is guarded (or the sidecar already quarantined)
        // may any code path run that could persist state.
        await executionTools.restoreAssociations({ waveRoots: [], bundles: [] }, { ...activityRestoreOptions, authoritative: false }, notifyRestore);
      }
    } else {
      await executionTools.restoreAssociations({ waveRoots: [], bundles: [] }, { ...activityRestoreOptions, authoritative: false }, notifyRestore);
    }
    executionTools.sync();
    // Late loader registration: after every legitimately available top-level
    // execution tool is registered and reconciled, before the authorization
    // capture below. The host-native parameter schema is resolved here so the
    // descriptor identity Pi's own tool_search recognition requires holds for
    // this session incarnation.
    await deferredTools.registerWithNativeSchema();
    deferredTools.sessionStart(
      deferredSessionIdentity,
      undefined,
      false,
      deferredPiToolsEnabled(config),
    );
    setStatus(extractContext(args) ?? pi, "review-gate-mode", operatingModeStatusText(config.operatingMode));
    if (restoredRevision !== undefined) {
      await recoverPendingModelDeliveries({
        pi,
        state,
        persist: () => sessionPersistence.persist(),
        // #758: a replacement `session_start` advances the epoch before it swaps
        // the restored window, so the window and exchange numbers this record names
        // can still match while the next session is already starting. Recovery is
        // bound to this restore generation as well as to the exchange.
        isSessionActive: () => sessionActive && sessionEpoch === restoreSessionEpoch,
        notify: (message) => sendNotice(context ?? pi, message),
        // #758: a guarded automatic transmission may have been requeued after a
        // transport refusal and survived a restart. Its response exchange is the
        // authority that was live when it was recorded, so recovery re-checks it
        // here instead of steering the model with obsolete feedback.
        ownsDeliveryContext: ({ windowId, exchangeSequence }) => state.reviewWindow?.id === windowId
          && state.reviewWindow.activeExchange?.sequence === exchangeSequence,
      });
      if (!damagedReviewRestart) {
        await sendNotice(context ?? pi, `review gate: restored conversation state revision ${restoredRevision}`);
      }
    }
    // Issue #26: arm the scheduler only after restore completes, so overlap
    // detection sees restored groups before any due occurrence can fire.
    scheduledRuntime.attach();
    await sessionPersistence.persist();
    // #1337: these can start a turn, so they wait for the synced tools and the
    // restored review state above.
    if (sessionActive && sessionEpoch === restoreSessionEpoch) await executionTools.deliverRestoreNotices();
    await sendNotice(extractContext(args) ?? pi, `review gate: loaded (${loaded.path ?? "no config path"})`);
    // #292: one informational user-only warning beside the loaded notice when
    // THIS live session's cwd is positively outside any Git worktree. The probe
    // is a single bounded read-only Git discovery call, never capture, and every
    // indeterminate outcome (missing Git, malformed or inaccessible metadata,
    // a timeout, an ambient repository redirect) stays silent. The retirement
    // guard drops a warning whose session ended while the probe was in flight,
    // and a throwing notice transport is swallowed by the helper, so startup
    // never blocks and capture, review, and fallback behavior are untouched.
    await sendNonGitWorkspaceWarning({
      cwd: currentCwd,
      target: context ?? pi,
      isCurrent: () => sessionActive && sessionEpoch === restoreSessionEpoch,
    });

    // The hosted child's one-shot initial request is dispatched only after this
    // session's checkpoint scope, restored state, and deferred-tool boundary are
    // initialized. Dispatch and record it here because Pi marks sendUserMessage
    // as extension input, which intentionally bypasses the ordinary user-input
    // observer.
    const startup = consumeSessionHostStartupRequest();
    const nativeApi = typeof pi === "object" && pi !== null ? pi as Record<string, unknown> : undefined;
    const sendUserMessage = nativeApi?.sendUserMessage;
    if (startup.status === "failed") {
      // Truthful, bounded, actionable child notice: a missing or tampered
      // private payload never becomes a false success claim or an inline
      // fallback. Paths, digests, and prompt text are never disclosed.
      await sendNoticeUnlessItThrows(
        context ?? pi,
        startup.reason === "unauthorized"
          ? "review gate: the hosted child was not authorized to receive its initial prompt, so no prompt was sent. Check the session-host launch before resending it."
          : startup.reason === "request-invalid"
            ? "review gate: the hosted child's initial prompt request was malformed or failed exact verification, so no prompt was sent. Resend the prompt from the parent session if needed."
            : "review gate: the hosted child's initial prompt payload was unavailable or failed exact verification, so no prompt was sent. Resend the prompt from the parent session if needed.",
      );
    } else if (startup.status === "ready") {
      const startupRequest = startup.request;
      try {
        const setSessionName = nativeApi?.setSessionName;
        if (typeof setSessionName === "function") setSessionName.call(pi, startupRequest.title);
      } catch {
        // Pi's native --name option remains in place if the public setter fails.
      }
      if (typeof sendUserMessage !== "function") {
        await sendNoticeUnlessItThrows(
          context ?? pi,
          "review gate: Pi exposes no sendUserMessage API, so the hosted child's initial prompt was not dispatched. Resend the prompt from the parent session if needed.",
        );
      } else {
        let dispatched = false;
        try {
          await sendUserMessage.call(pi, startupRequest.prompt, { expandPromptTemplates: false });
          dispatched = true;
        } catch {
          // Dispatch may have failed before or after Pi accepted anything. Do
          // not claim delivery; the exact prompt was already staged/verified.
          await sendNoticeUnlessItThrows(
            context ?? pi,
            "review gate: the hosted child's initial prompt could not be dispatched to Pi; delivery is unconfirmed. Resend the prompt from the parent session if needed.",
          );
        }
        if (dispatched) {
          // Record only a dispatch Pi accepted; a rejected send must not enter
          // review request history as if the child had received it.
          rememberUserRequestVerbatim(state, startupRequest.prompt);
          await sessionPersistence.persist();
        }
      }
    }
    } finally {
      // Mark exactly this restore settled (or abandoned after an error) so the
      // reporter can publish its first authoritative loaded status. A later
      // session's begin supersedes this token; a stale completion is ignored.
      completeSessionHostRestore(restoreCompletion);
    }
  });

  // #84: the same diagnostic bridge, registered after the critical review
  // lifecycle hooks. Its synchronous session_shutdown reset must never be
  // dispatched before the review shutdown handler: review cleanup starts by
  // reading the still-live context (status cleanup and abort) synchronously,
  // and once the diagnostic reset's microtask boundary has passed, the
  // context can already be stale (host /new replacement). Registration order
  // is the dispatch order the host uses, so placing this registration after
  // session_shutdown/session_start guarantees review cleanup always runs
  // first, while the bridge's message_end capture, session_start rebuild,
  // and session_tree rebuild still see every event Pi emits.
  registerStreamFailureReporting(pi);

  registerHook(pi, "input", async (...args) => {
    currentCwd = extractCwd(args, currentCwd);
    const source = extractInputSource(args);
    const text = extractInputText(args);
    promptTiming.submitted(text, source === "extension" ? "extension" : isSessionPeerPrompt(text) ? "agent"
      : source === "interactive" || source === "user" ? "user" : "other");
    if (source === "extension") {
      return;
    }
    // Pi reports interactive input as `interactive` (`user` on legacy hosts).
    // RPC and extension-originated messages alone do not prove user direction.
    const userPrompt = (source === "interactive" || source === "user") && !!text.trim();
    const window = state.reviewWindow;
    if ((state.reviewInProgress || reviewTurn.isSettlementInputHoldActive()) && text.trim()) {
      const queued = text.trim();
      const reviewSequence = userPrompt ? pendingCapSequence(window) : undefined;
      state.queuedUserInputsDuringReview.push(queued);
      const deliverySequence = state.pendingModelDeliveries.filter((delivery) => delivery.kind === "queued_user_input").length + 1;
      const delivery = queueModelDelivery(state, {
        deliveryId: `queued-user-input:${state.reviewWindow?.id ?? "window"}:${deliverySequence}`,
        kind: "queued_user_input",
        ...(reviewSequence !== undefined && window ? { cappedUserPrompt: { windowId: window.id, reviewSequence } } : {}),
        channel: "follow_up",
        message: queued,
      });
      promptTiming.held(delivery);
      // #1220: confirmed user input, typed or explicitly queued, prevents or
      // interrupts only an unfinished automatic review. It stays held above
      // for one ordered release; peer and automation input never interrupt.
      if (userPrompt && !isSessionPeerPrompt(queued)) reviewTurn.noteUserInput();
      await sessionPersistence.persist();
      return { action: "handled" };
    }
    const lastReview = window?.reviewHistory.at(-1);
    const response = window?.exchanges.at(-1);
    if (text.trim() && window && !window.activeExchange && lastReview?.verdict === "pass"
      && !hasPendingReviewActivity(window)
      && response?.causedByReviewSequence === lastReview.sequence && response.reviewResponseMode === "observation"
      // A Git-loss gap's response exchange has the same pass-loop shape, but its
      // interval was never measured and the window sits on the forward-only
      // replacement basis: ordinary rollover stays for every other case.
      && !keepsForwardOnlyRawBasis(window, currentCwd)) {
      // A finished same-pass loop can remain available for explicit review of
      // unattributed drift, but never supplies approval/context to a new task.
      closeReviewWindow(state, true);
    }
    const expiredQuestionWindow = state.reviewWindow ? undefined : state.lastQuestionWindow;
    rememberUserRequest(state, text);
    const continuation = userPrompt ? continueCappedCorrection(state, config) : undefined;
    await removeTransientWindowBundle(expiredQuestionWindow);
    await sessionPersistence.persist();
    if (continuation && sessionActive && state.reviewWindow === window) {
      await sendNoticeUnlessItThrows(extractContext(args) ?? pi, continuation.notice);
    }
    return undefined;
  });

  /**
   * Issue #222 (corrected): scheduled orchestrator-turn lifecycle observation
   * and review arming against the real host's event machine. On an idle host
   * a scheduled custom send starts its run directly (Pi <= 1.1 never emits
   * before_agent_start for it; Pi 1.2 emits it with messageType "custom"
   * before agent_start, where the review gate arms without prompt injection
   * — #388); on a busy host the queued message is consumed by the running
   * cycle's loop. Both host paths emit agent_start before the consuming run's
   * message_start, whose message_start handler runs before that message's
   * model request — so here:
   *
   * - agent_start/agent_end track the run-lifecycle sequences the tracker
   *   uses to bind an observation to its consuming run and to know when that
   *   run has ended;
   * - message_start both attributes the scheduled occurrence (opaque
   *   identity in the message details — never an unrelated
   *   before_agent_start) and arms the review gate BEFORE the model request
   *   for any triggering custom message delivered by this extension (idle
   *   scheduled turn, launch notice, scheduler wake, or background-completion
   *   wake).
   *
   * The agent_settled counterpart stays after the review settlement
   * registration (the end of this activation), so the tracker only ever
   * observes completed boundaries. Handlers are exception-safe; they fire
   * for every run and message, including human-initiated ones, and only ever
   * advance the occurrence lifecycle or arm the review gate (never dispatch
   * or steer anything).
   */
  const registerObservabilityHook = (event: string, handler: HookHandler): boolean => {
    try {
      return registerHook(pi, event, handler);
    } catch {
      // A host that cannot provide this hook is rejected at dispatch time.
      return false;
    }
  };
  const orchestratorTurnHookRegistered = {
    agentStart: registerObservabilityHook("agent_start", () => {
      try {
        orchestratorTurnTracker.agentRunStarted();
        promptTiming.runStarted();
      } catch {
        // Observability must never break a run.
      }
    }),
    agentEnd: registerObservabilityHook("agent_end", () => {
      try {
        orchestratorTurnTracker.agentRunEnded();
      } catch {
        // Observability must never break a run.
      }
    }),
    // The coordinator's handler body (verbatim move): it attributes the
    // scheduled occurrence on the host's exact message_start, re-asserts the
    // review baseline and deferred-tool authorization before that message's
    // model request, and fails closed on any arming error.
    messageStart: registerObservabilityHook("message_start", (...args: unknown[]) => {
      const message = (args[0] as { message?: unknown } | undefined)?.message;
      executionTools.observeReviewWake(message);
      if (isUserMessage(message)) promptTiming.userMessage(userMessageText(message));
      return reviewTurn.onMessageStart(args);
    }),
  };
  /**
   * Issue #222 (corrected): the review gate's run-arming for normal user
   * turns. Unchanged in behavior; the arming body is shared with the
   * scheduled custom-message observation below.
   *
   * #388: Pi 1.2 also emits before_agent_start for a run started by an idle
   * `sendMessage(..., { triggerTurn: true })`, discriminated by
   * `event.messageType === "custom"` (and fires it before that run's
   * agent_start). Such a run still arms here — fail-closed and idempotent
   * with the message_start arming, which stays the authoritative scheduled
   * attribution and the fallback for hosts that never emit this hook — but
   * receives none of the model-facing injection (critical message,
   * operating-mode segment, authorized-tool inventory, completion guidance)
   * that pre-1.2 hosts never applied to custom-message runs. A missing
   * discriminator (Pi <= 1.1) or "user" keeps the full prompt path.
   */
  registerHook(pi, "before_agent_start", async (...args) => {
    if (isCustomMessageRunStart(args)) promptTiming.customRun();
    else promptTiming.accepted(promptOfRunStart(args));
    try {
      const armed = await reviewTurn.armAgentRun(args);
      if (armed === "blocked") throw new Error(`review gate: fresh checkpoint restart failed (${checkpointRestartBlocked}); repair and restart before review`);
    } catch (error) {
      promptTiming.refused();
      throw error;
    }
    if (isCustomMessageRunStart(args)) return undefined;
    const authorizedToolGuidance = deferredTools.startupGuidance();
    const completionGuidance = config.youShouldKnow?.enabled !== false
      && config.youShouldKnow?.completionGuidance !== false
      && deferredTools.isToolDiscoveryEligible(YOU_SHOULD_KNOW_TOOL_NAME)
      ? buildCompletionGuidancePrompt(resolveCompletionSkillPath())
      : undefined;
    const promptGuidance = [authorizedToolGuidance, completionGuidance]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join("\n\n") || undefined;
    return executionPromptInjection(executionTools.criticalPrompt(), promptGuidance, operatingModeSystemPrompt(args));
  });

  toolCallObserver = async (...args) => {
    const callEpoch = sessionEpoch;
    const pendingPolicyCompletion = applyPrimaryEvidenceSettings.completePending();
    if (pendingPolicyCompletion) await pendingPolicyCompletion;
    const triggeringFailure = reviewTurn.triggeringFailure();
    if (triggeringFailure) {
      return {
        block: true,
        reason: `review gate: ${triggeringFailure}; no tool call may execute until the review/auth boundary is restored in a new session`,
      };
    }
    const name = extractToolName(args);
    const nested = hasNestedToolCallParent(args);
    // Only a direct child of this session's live, admitted codemode call
    // may reach ordinary authorization, preflight and audit for scripted peer calls.
    const peerRefusal = sessionPeerNestedCallRefusal(
      name,
      nested,
      nested && (name === SESSION_PEERS_TOOL_NAME || name === SESSION_SEND_TOOL_NAME)
        && nativeToolPreflight.hasLiveCodemodeParent(args),
    );
    const decision = peerRefusal !== undefined
      ? { block: true as const, reason: peerRefusal }
      : deferredTools.toolCallAllowed(name, nested)
        ? nativeToolPreflight.preflight(args)
        : nativeToolAuthorizationBlock(name, nested, deferredTools.primaryRoleDenialReason(name, nested));
    const toolArgs = extractToolArgs(args);
    const window = state.reviewWindow;
    const discovery = isDiscoveryTool(name);
    if (window?.activeExchange && discovery) {
      window.activeExchange.discoveryActivity = true;
      if (window.activeExchange.interruptedPassNextSequence !== undefined) window.activeExchange.subsequentDiscoveryActivity = true;
    }
    let callSequence: number | undefined;
    const passResponse = isPrimaryPassResponseExchange(window?.activeExchange);
    if (window) {
      try {
        await reviewTurn.trackEvidenceCapture(recordToolCallEvidence({
          onRecorded: sequence => { callSequence = sequence; },
          observationId: extractToolCallId(args),
          state: window.evidence,
          cwd: currentCwd,
          toolName: name,
          toolInput: toolArgs,
          snapshotOptions: {
            maxFileBytes: config.maxFileBytes,
            maxSnapshotBytes: config.maxSnapshotBytes,
          },
          exchangeSequence: window.activeExchange?.sequence,
        }));
        if (passResponse && !decision && !discovery) {
          // Same-pass eligibility needs this operation's own prestate; it lives
          // transiently only until the matching result hook.
          await capturePrimaryOperationBoundary({
            callSequence,
            state: window.evidence, cwd: currentCwd, toolName: name,
            toolCallId: extractToolCallId(args), exchangeSequence: window.activeExchange?.sequence,
            toolInput: toolArgs, config,
          });
        }
      } catch (error) {
        if (!decision) throw error;
      }
    }
    if (decision) {
      if (passResponse && window && callSequence !== undefined) markBlockedPrimaryOperation(window.evidence, callSequence);
      return decision;
    }
    // One shared protection level for top-level and delegated calls. The audit
    // is held at this admission seam; Off returns without touching the native
    // result, and a refusal is recorded as a policy block (not an execution
    // error) so same-batch reservations and adjacent duplicate rules hold. A
    // confirmed auditor timeout is recorded as a refusal that started nothing, so
    // it spends no repeated-use allowance while every other refusal stays as it
    // was (#557).
    const callId = extractToolCallId(args);
    let allowedOnce = false;
    let protectionDecision = await toolProtection.admitToolCall(args,
      config.toolProtection?.allowOverrides === true ? async proposal => {
        const ctx = extractContext(args);
        const settings = config.toolProtection;
        if (!sessionActive || callEpoch !== sessionEpoch || !contextIsInteractiveTui(ctx)
          || !settings?.allowOverrides || !callId || !nativeToolPreflight.canOverride(callId)) return false;
        const approved = await overrides.request(ctx, proposal, settings.overrideTimeoutMs, extractSignal(args), callId);
        allowedOnce = approved && sessionActive && callEpoch === sessionEpoch;
        return allowedOnce;
      } : undefined);
    // A live permission may have been withdrawn during the audit or prompt.
    // Do not repeat the stateful duplicate preflight or spend another admission.
    if (!protectionDecision && allowedOnce && (!callId || !nativeToolPreflight.canOverride(callId)
      || !deferredTools.toolCallAllowed(name, nested))) {
      protectionDecision = nativeToolAuthorizationBlock(name, nested, deferredTools.primaryRoleDenialReason(name, nested));
    }
    if (protectionDecision) {
      if (passResponse && window && callSequence !== undefined) markBlockedPrimaryOperation(window.evidence, callSequence);
      nativeToolPreflight.markPolicyBlocked(
        extractToolCallId(args) ?? "",
        name,
        protectionDecision.reason,
        protectionDecision.auditTimeout === true,
      );
      // The host action stays exactly `{block, reason}`: the audit-timeout
      // marker is this extension's own accounting signal, never host input.
      return { block: true as const, reason: protectionDecision.reason };
    }
    return undefined;
  };

  registerHook(pi, "tool_result", async (...args) => {
    // The next provider request can follow this hook immediately. Preserve
    // loader additions while removing activations outside the live
    // authorization boundary.
    deferredTools.reapply();
    const name = extractToolName(args);
    const toolArgs = extractToolArgs(args);
    reviewTurn.observeBackgroundToolResult(name, args[0]);
    const window = state.reviewWindow;
    if (!window) return;
    const result = args[0];
    const toolError = result && typeof result === "object" && "isError" in result && typeof result.isError === "boolean"
      ? result.isError : undefined;
    const discovery = isDiscoveryTool(name);
    const evidencePolicy = primaryEvidencePolicy(config, state);
    if (!discovery && (evidencePolicy.toolOnly || evidencePolicy.snapshotFailureFallback || window.baseline?.kind === "tool"
      || isPrimaryPassResponseExchange(window.activeExchange))) {
      await reviewTurn.trackEvidenceCapture(retainPrimaryToolAfter({
        state: window.evidence, cwd: currentCwd, toolName: name, toolInput: toolArgs, config,
      }));
    }
    const samePassResponse = isPrimaryPassResponseExchange(window.activeExchange);
    const exchangeSequence = window.activeExchange?.sequence;
    const toolCallId = extractToolCallId(args);
    recordToolResultEvidence({
      state: window.evidence,
      toolName: name,
      toolInput: toolArgs,
      observationId: toolCallId,
      result,
      isError: toolError,
      exchangeSequence,
    });
    if (samePassResponse && !discovery) {
      await settlePrimaryOperationBoundary({
        state: window.evidence, cwd: currentCwd, toolName: name, toolCallId,
        exchangeSequence, config,
      });
    }
  });

  registerHook(pi, "agent_end", (...args) => reviewTurn.onAgentEnd(args));

  // The coordinator settlement handler (verbatim move): agent_settled is the
  // only boundary where Pi guarantees no automatic continuation remains, so
  // the review window is finalized there and only there.
  registerHook(pi, "agent_settled", (...args) => {
    // #758: the settlement is bound to the session generation it started in. A
    // replacement `session_start` advances the epoch before it swaps the restored
    // window, so liveness alone can still read true while a superseded settlement
    // is saving its `dispatching` record.
    const settlementEpoch = sessionEpoch;
    return reviewTurn.onAgentSettled(args, () => sessionActive && sessionEpoch === settlementEpoch);
  });

  // Command-driven reviews bypass before_agent_start. Guard their handlers at
  // registration, before a reviewer, checkpoint, notice or delivery can run.
  // Keep every other host API bound to the original Pi instance.
  const reviewCommandNames = new Set(["review-now", "review-continue", "ask-reviewer", "ask-reviewer-interactive"]);
  const commandRegister = typeof pi === "object" && pi !== null && "registerCommand" in pi && typeof pi.registerCommand === "function"
    ? pi.registerCommand.bind(pi) as (name: string, options: { handler: (args: string, ctx: unknown) => unknown }) => void
    : undefined;
  const commandHost = commandRegister
    ? new Proxy(pi as object, {
      get(target, property) {
        if (property === "registerCommand") {
          return (name: string, options: { handler: (args: string, ctx: unknown) => unknown }) =>
            commandRegister(name, {
              ...options,
              handler: async (args: string, ctx: unknown) => {
                if (checkpointRestartBlocked && reviewCommandNames.has(name)) {
                  await sendNoticeUnlessItThrows(ctx ?? pi,
                    `review gate: /${name} blocked (${checkpointRestartBlocked}); repair and restart before review`);
                  return;
                }
                if (reviewCommandNames.has(name)) await applyPrimaryEvidenceSettings();
                return options.handler(args, ctx);
              },
            });
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    })
    : pi;
  registerCommands({
    pi: commandHost,
    prompts: promptTiming,
    cwd: () => currentCwd,
    config,
    getConfig: () => materializeReviewConfig(config, currentScopedModels),
    state,
    isSessionActive: () => sessionActive,
    sessionSignal: sessionAbortController.signal,
    cancellation: reviewCancellation,
    onStateChanged: () => sessionPersistence.persist(),
    // #1138: an automatic settlement can wait for a /review-now that owns its
    // window, holding the review activity and the input hold meanwhile. Only
    // that live automatic review sets the activity token, and it releases
    // queued input itself when it settles, so the command leaves the release,
    // and the activity it would clear, to it.
    releaseQueuedUserInputs: async () => {
      if (state.reviewActivityToken !== undefined) return;
      await releaseQueuedUserInputs(pi, state, () => sessionActive, () => sessionPersistence.persist(), config, promptTiming);
    },
    // The coordinator question-pause preparation (verbatim move): it holds
    // the settlement input hold, steers the model to pause, and waits for
    // the agent_settled boundary that collects the paused exchange.
    prepareReviewerQuestion: (commandName, ctx) => reviewTurn.prepareReviewerQuestion(commandName, ctx),
    // #758: the same tracked-writer readiness the automatic settlement gates
    // before calling runReview. A manual review may move a lost Git before-state
    // onto a replacement file snapshot only once ShellStart process groups and
    // delegated subtasks have stopped; while any is running or unverifiable, the
    // manual run defers that adoption.
    backgroundWriterReadiness: () => {
      const background = reviewTurn.currentBackgroundReadiness();
      return {
        running: [
          ...background.running.map((job) => `${job.id}: ${job.label}`),
          ...executionTools.reviewReadiness().map((task) => `${task.taskId}: ${task.kind} [${task.state}]`),
        ],
        unverifiable: background.unverifiable,
      };
    },
    workspaceActivity: () => reviewTurn.workspaceActivity(),
  });

  registerReviewSettings({
    pi,
    config,
    configPath: loaded.path,
    // Issue #434: the deny pickers list the authoritative pre-role-deny
    // discovery inventory (display only; reading it activates nothing) so a
    // checked row stays reversible and an executor-only denial never hides a
    // row from the primary picker.
    getToolChoices: () => deferredTools.toolDenyChoices(),
    // Issue #536: the tool-protection audit-name picker reads the SAME live
    // inventory with the reserved discovery loader kept, because an audited
    // name may be any exact name and auditing the loader is meaningful. It is
    // offered only when the runtime genuinely has it; the deny pickers above
    // stay loader-free, and neither read activates or authorizes anything.
    getAuditedToolChoices: () => deferredTools.toolAuditChoices(),
    // Issue #26: the live process-local switch; the menu flips it through
    // setEnabled, which stops or starts the timers immediately.
    schedulerRuntime: schedulerSwitch,
    onSaved: async (_saved, previousMode, context) => {
      // An explicit valid apply is the only thing that clears a derived
      // malformed-block load error; protected admissions resume from here.
      toolProtectionLoadError = undefined;
      toolProtectionRevision += 1;
      clearToolProtectionLoadError();
      localUiTarget = context ?? pi;
      await reviewTurn.drainEvidenceCaptures();
      await applyPrimaryEvidenceSettings();
      executionTools.sync();
      // Issue #26: Save replans same-process timers immediately — future-only
      // sampling restarts from the next minute boundary against the saved
      // catalog; no missed occurrence is replayed.
      scheduledRuntime.replan();
      deferredTools.setDeferredEnabled(deferredPiToolsEnabled(config));
      // The saved web visibility applies to a live interactive browser
      // immediately (controlled replacement); the callback awaits it so the
      // outcome is visibly reported, never queued or silently postponed.
      let visibilityNotice: string | undefined;
      if (webTools) {
        try {
          visibilityNotice = await webTools.applySavedSettings(config) ?? undefined;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await sendNotice(pi, `review gate: browser visibility change failed — ${message.slice(0, 500)}; if the message above says the browser was left unchanged its handles remain valid, otherwise treat previous handles as stale and use BrowserOpen.`);
        }
      }
      if (visibilityNotice) await sendNotice(pi, `review gate: ${visibilityNotice}`);
      await applyOperatingModeTransition(previousMode, context);
      // Reconcile existing review windows to the new reviewer selection
      // immediately. The swap replaces each window's frozen config object
      // without mutating it, so an invocation already running under the old
      // selection keeps exactly the reviewers it started with; the next
      // review uses the new selection. Captured evidence, baselines, and
      // completed history are untouched.
      let reconciled = 0;
      for (const window of [state.reviewWindow, state.lastQuestionWindow]) {
        if (window && reconcileWindowReviewerSelection(window, config, currentScopedModels)) {
          reconciled += 1;
        }
      }
      if (reconciled > 0) {
        const reviewerCount = resolveReviewers(config, currentScopedModels).reviewers.length;
        await sendNotice(pi, `review gate: ${reconciled} review window(s) reconciled to the updated reviewer settings (${reviewerCount} configured reviewer(s)); preserved evidence and history are unchanged`);
        await sessionPersistence.persist();
      }
    },
    onScopedModels: (models) => {
      currentScopedModels = [...models];
      executionTools.setScopedModels(currentScopedModels);
    },
  });

  function updateScopedModels(args: unknown[]): void {
    const choices = scopedModelChoices(extractContext(args) ?? args.find((arg) => scopedModelChoices(arg) !== undefined));
    if (choices) currentScopedModels = choices.map((choice) => choice.model);
  }

  /**
   * Compose this run's system prompt: the base prompt (including any user
   * --append-system-prompt text and shared instructions) plus the current
   * operating-mode segment. Each run is built fresh, so a mode switch replaces
   * the previous mode's segment on the next run without string surgery; the
   * authorized tool inventory is appended after it by executionPromptInjection.
   */
  const operatingModeSystemPrompt = (args: unknown[]): string | undefined => {
    const base = extractSystemPrompt(args);
    const segment = operatingModeSegments[config.operatingMode];
    if (!segment) return base;
    return base ? `${base}\n\n${segment}` : segment;
  };

  const operatingModeStatusText = (mode: OperatingMode): string => `operating mode: ${OPERATING_MODE_LABELS[mode]}`;

  /**
   * The single shared operating-mode transition path (settings save and the
   * mode-cycle hotkey). Affects future actions only: the current run and
   * already running subtasks keep their captured instructions, disclosed
   * counts-only.
   */
  const applyOperatingModeTransition = async (previous: OperatingMode, noticeTarget: unknown): Promise<void> => {
    deferredTools.reapply();
    const next = config.operatingMode;
    if (previous === next) return;
    setStatus(noticeTarget, "review-gate-mode", operatingModeStatusText(next));
    const capturedWork = executionTools.reviewReadiness().length + reviewTurn.currentBackgroundReadiness().running.length;
    const detail = next === "plan-research"
      ? "write-capable tools, MCP tools, and codemode are removed until you switch to a write-capable mode"
      : previous === "plan-research"
        ? "the tool set is rebuilt from what Pi currently permits; forbidden tools loaded with tool_search before Plan/research need tool_search again"
        : "tool availability follows what Pi currently permits";
    await sendNotice(
      noticeTarget,
      `review gate: operating mode is now ${OPERATING_MODE_LABELS[next]}; the mode prompt and tool set apply from the next turn. ${capturedWork > 0 ? `${capturedWork} running work item(s) keep their captured instructions until they finish. ` : ""}${detail}.`,
    );
  };

  /**
   * Direct mode-cycling hotkey (issues #20, #917): advances this
   * activation's live operating mode through the same shared transition as
   * the settings path. Session-only — the config file keeps the saved mode
   * until an explicit /review-settings Save. Registered only when Pi
   * exposes the shortcut API; absent hosts simply have no hotkey while
   * /review-settings keeps working.
   */
  registerModeCycleShortcut({
    pi,
    config,
    applyModeTransition: applyOperatingModeTransition,
  });

  /**
   * Issue #222 (corrected): scheduled orchestrator-turn settlement
   * observation. Registered LAST so this tracker's settlement lands after
   * the review gate's own agent_settled handler in the host's
   * registration-ordered handler lists — the review settlement completes
   * first, and the tracker only ever observes completed boundaries.
   * Availability is decided from ACTUAL registration results: a host that
   * cannot observe these events never has an unsafe scheduled orchestrator
   * turn delivered (the dispatch-time guard rejects the occurrence instead
   * of allowing an unreviewed turn).
   */
  let agentSettledRegistered = false;
  try {
    agentSettledRegistered = registerHook(pi, "agent_settled", () => {
      try {
        orchestratorTurnTracker.agentRunSettled();
      } catch {
        // Observability must never break a settlement.
      }
    });
  } catch {
    agentSettledRegistered = false;
  }
  orchestratorTurnTracker.setTurnEndTracking(
    orchestratorTurnHookRegistered.messageStart
      && orchestratorTurnHookRegistered.agentStart
      && orchestratorTurnHookRegistered.agentEnd
      && agentSettledRegistered
      ? "host-lifecycle-hooks"
      : "unavailable",
  );
  // Inline presentation/evidence/lifecycle hooks are registered last so this
  // gate's tool_result annotation runs after the existing result transforms and
  // evidence capture. Off makes every one of them a no-op.
  toolProtection.registerPresentationHooks(pi);
}

export default activate;

module.exports = activate;
Object.assign(module.exports as Record<string, unknown>, { activate });

async function cleanupReviewBundles(
  state: ReviewGateState,
  deleteNativeSessions = false,
  notice?: (message: string) => void,
): Promise<void> {
  const windows = [state.reviewWindow, state.lastQuestionWindow].filter((window) => window !== undefined);
  const directories = [...new Set([
    ...state.ownedBundleDirs,
    ...windows.map((window) => window.bundleDir).filter((value): value is string => Boolean(value)),
  ])];
  if (deleteNativeSessions) {
    // A retained bundle is the last durable record of its reviewer passes, so
    // removing it is this session's own cleanup point for those sessions
    // (#533, opt-in). Refusals are disclosed rather than dropped with the ref.
    for (const directory of directories) {
      const cleanup = await deleteRecordedNativeSessions(directory);
      if (cleanup.refused.length > 0) {
        notice?.(`review gate: ${cleanup.refused.length} spawned Pi session(s) were retained, not deleted: ${cleanup.refused.join("; ")}`);
      }
    }
  }
  await Promise.all(directories.map((directory) => removeReviewBundle(directory)));
  state.ownedBundleDirs.clear();
  for (const window of windows) {
    window.bundleDir = undefined;
    window.retainBundleAfterClose = false;
  }
}

function registerDeferredToolLifecycleHooks(pi: unknown, deferredTools: DeferredToolManager): void {
  // Pi exposes these real runtime boundaries for reconciling native tool
  // registry changes; there is deliberately no synthetic tools_changed hook.
  for (const event of ["turn_start", "session_tree", "mcp_servers_change"]) {
    registerHook(pi, event, () => deferredTools.reapply());
  }
}

/**
 * #388: whether a before_agent_start event explicitly reports a run started by
 * a custom message (Pi 1.2+ `messageType: "custom"`). Only the explicit
 * discriminator counts; a legacy event without one is a user prompt.
 */
function isCustomMessageRunStart(args: unknown[]): boolean {
  const event = args[0];
  return typeof event === "object" && event !== null
    && (event as { messageType?: unknown }).messageType === "custom";
}

/** The run's prompt text when the host supplies it; used only to join hooks. */
function promptOfRunStart(args: unknown[]): string | undefined {
  const prompt = (args[0] as { prompt?: unknown } | undefined)?.prompt;
  return typeof prompt === "string" ? prompt : undefined;
}

function isUserMessage(message: unknown): message is { role: "user"; content?: unknown } {
  return typeof message === "object" && message !== null && (message as { role?: unknown }).role === "user";
}

function userMessageText({ content }: { content?: unknown }): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = content.flatMap((part: unknown) => typeof part === "object" && part !== null
    && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : []);
  return text.length > 0 ? text.join("") : undefined;
}

function hasNestedToolCallParent(args: unknown[]): boolean {
  return args.some((arg) => {
    if (typeof arg !== "object" || arg === null) return false;
    const parentToolCallId = (arg as { parentToolCallId?: unknown }).parentToolCallId;
    return typeof parentToolCallId === "string" && parentToolCallId.length > 0;
  });
}

function nativeToolAuthorizationBlock(name: string, nested: boolean, policyReason?: string): { block: true; reason: string } {
  // Issue #434: a knowable role-specific settings denial is reported exactly
  // (scope, no execution, no bypass); every other refusal keeps the generic
  // boundary wording and never claims settings caused it.
  if (policyReason) return { block: true, reason: policyReason };
  const target = name || "unknown tool";
  return {
    block: true,
    reason: `review gate: ${nested ? "nested " : ""}native tool call to ${target} is not permitted by the live session authorization boundary`,
  };
}

/**
 * Issue #434: the delegated executor's own refusal wording. A worker's
 * captured catalog is its sole authority and it never re-reads live deny
 * preferences, so only a name the frozen ceiling genuinely omits receives the
 * precise captured-permission reason (passed in as `policyReason`). Every other
 * refusal keeps the generic live-boundary wording: the name may be an
 * in-catalog tool that is currently inactive, withdrawn, hidden, or
 * exposure-incompatible, and declarations can still change through
 * tool_search, so the refusal is never misattributed to a fixed catalog
 * omission or to the settings deny selector. The wording never claims the
 * captured permissions omit an in-catalog name, and it keeps the no-execution
 * and no-bypass guarantees.
 */
function executorToolAuthorizationBlock(name: string, nested: boolean, policyReason?: string): { block: true; reason: string } {
  if (policyReason) return { block: true, reason: policyReason };
  const target = name || "unknown tool";
  return {
    block: true,
    reason: `review gate: this ${nested ? "nested " : ""}tool call to ${target} is not permitted by this executor's live tool-call boundary, so nothing was executed. `
      + "It may be inactive, withdrawn, hidden, or unavailable in this session; tool_search can still activate it only if this executor's captured permissions already include it. "
      + "Retrying it, or reaching it through codemode or another wrapper, cannot bypass the boundary. If the capability is genuinely required and cannot "
      + "be activated, the primary agent must decide how to authorize it in a new task.",
  };
}

function canRegisterBackgroundShell(value: unknown): value is BackgroundShellHost {
  return typeof (value as { registerTool?: unknown } | undefined)?.registerTool === "function";
}

function canRegisterWebTools(value: unknown): value is PiWebHost {
  return typeof (value as { registerTool?: unknown } | undefined)?.registerTool === "function";
}

function canRegisterApplyPatchTool(value: unknown): boolean {
  return typeof (value as { registerTool?: unknown } | undefined)?.registerTool === "function";
}

function canRegisterGitReadTool(value: unknown): value is GitReadHost {
  return typeof (value as { registerTool?: unknown } | undefined)?.registerTool === "function";
}

function executorBootstrapToolCatalog(serialized: string | undefined): ExecutorToolCatalog | undefined {
  if (serialized === undefined) return undefined;
  try {
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    if (
      typeof parsed !== "object"
      || parsed === null
      || !Array.isArray(parsed.allowedToolCatalog)
      || !Array.isArray(parsed.initialActiveTools)
    ) return undefined;
    return createExecutorToolCatalog(
      parsed.allowedToolCatalog as string[],
      parsed.initialActiveTools as string[],
      // A malformed rule throws, so the worker fails closed like any bad bootstrap.
      parsed.launchToolRule as ExecutorToolCatalog["launchToolRule"],
    );
  } catch {
    // A malformed or ambient bootstrap never falls back to the launch-active
    // catalog. Fresh worker startup will fail closed.
    return undefined;
  }
}

function discardSessionState(state: ReviewGateState): void {
  replaceReviewGateState(state, createState());
}
