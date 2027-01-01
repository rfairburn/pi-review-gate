/**
 * #796: one managed `Subtasks*` call, from its raw input to its tool result.
 *
 * Pi registration and the shared boundary (#682) both describe a call as a
 * `ManagedCall`; everything after that is decided here, once, for both:
 *
 * 1. admit the input as a validated request, or refuse it;
 * 2. issue that request to the controller, inside the call's first
 *    synchronous turn up to the controller's own first await;
 * 3. project the controller's answer (./managed-receipt), or the failure.
 *
 * The operation owns what must survive from issue to failure: the request, its
 * instruction id, and the attachment a force-merge resolved. The manager keeps
 * what outlives a call (session lifetime, registration, exposure, the live
 * configuration, and the parent tool ceiling) and lends it through
 * `ManagedOperationHost`.
 */
import { messageOf } from "../checkpoint/errors";
import type { ReviewGateConfig } from "../config";
import { scopedModelChoices } from "../settings/models";
import { isToolCallFingerprint } from "../tool-call-fingerprint";
import type { BackgroundExecutionController, ForceMergeFailureContext } from "./background-controller";
import type { ControllerEffectGuard } from "./effect-guard";
import {
  describeFailureScope,
  failureLandingWarningLines,
  failureScopeLines,
  forceMergeSnapshotTarget,
  projectFailureSnapshot,
  resolveFailureTarget,
  type FailureSnapshot,
  type FailureTarget,
} from "./failure-snapshot";
import { formatInterruptSettlementForTool, interruptSettlementOf, type InterruptSettlement } from "./interrupt-feedback";
import { formatInspectionForModel, managedToolResult, projectReceipt, type LaunchDelivery, type ManagedReceipt, type ManagedToolResult } from "./managed-receipt";
import { parseManagedRequest, type ManagedRequest } from "./managed-request";
import { SubtaskModelRefusal } from "./model-selection";
import { EvidenceCursorError, EvidenceNavigationError } from "./subtask-evidence";
import type { BackgroundTaskDefinition, BackgroundTaskKind } from "./task-state";
import type { LaunchToolRule } from "./tool-catalog";
import { EXECUTION_TOOL_NAMES, type ExecutionToolAction } from "./tool-names";

/** #682: the shared boundary's own validated copy of one admitted settings snapshot. */
export interface AdmittedSettings {
  readonly config: ReviewGateConfig;
  readonly authorizedTools: readonly string[];
  readonly launchToolRule?: LaunchToolRule;
}

/** One call, as the path that received it describes it. */
export interface ManagedCall {
  readonly action: ExecutionToolAction;
  /** Call id assigned by the caller's owner. Default instruction id. */
  readonly toolCallId: string;
  readonly params: unknown;
  /** Admitted raw Start identity. Read only for Start, after validation. A non-fingerprint fails closed. */
  readonly startIdentity: () => string | undefined;
  readonly origin: PiOrigin | OwnerOrigin;
}

/** Pi's own tool call: its context is live, and its configuration is already current. */
interface PiOrigin {
  readonly kind: "pi";
  readonly ctx: unknown;
}

/**
 * #682: a call admitted by a trusted second adapter's owner. Validated inputs
 * that can reach work outside this owner's associations are refused.
 */
interface OwnerOrigin {
  readonly kind: "owner";
  /** Lifecycle guard, handed to exactly the one controller call this operation makes. */
  readonly effectGuard?: ControllerEffectGuard;
  /** The owner's settings read for this Start, Add, or Models. */
  readonly settings?: AdmittedSettings;
}

/** The controller operations a managed call may use. */
type OperationController = Pick<BackgroundExecutionController,
  | "setUiContext" | "setScopedModels"
  | "start" | "add" | "inspectTask" | "watch" | "continueTask" | "steer" | "steerMany" | "interrupt" | "forceMerge" | "markClean" | "modelInventory"
  | "inspect" | "list" | "criticalPrompt">;

/** What the owning manager lends one call. Every member is read when it is used, never ahead of time. */
export interface ManagedOperationHost {
  readonly controller: OperationController;
  /** Makes an owner's settings read the live configuration (#1266). */
  applySettings(config: ReviewGateConfig): void;
  /** Gives new tasks the parent tool ceiling: the admitted one, or the live one without settings. */
  withParentTools(tasks: BackgroundTaskDefinition[], kind: BackgroundTaskKind, settings: AdmittedSettings | undefined): BackgroundTaskDefinition[];
  launchDelivery(): LaunchDelivery;
}

export class ManagedOperation {
  private ran = false;
  /**
   * #745: the controller publishes the exact attachment it resolved for a
   * ForceMerge here. A failure reads it instead of re-resolving the request's
   * handles, which a concurrent Add can make ambiguous.
   */
  private readonly mergeAttachment: { read?: () => ForceMergeFailureContext } = {};

  constructor(private readonly call: ManagedCall, private readonly host: ManagedOperationHost) {}

  /** Runs the call. It can be issued once; request errors resolve to an error result. */
  async run(): Promise<ManagedToolResult> {
    if (this.ran) throw new Error("A managed operation can be run only once.");
    this.ran = true;
    const { action, origin, params, toolCallId } = this.call;
    const { controller } = this.host;
    if (origin.kind === "pi") {
      controller.setUiContext(origin.ctx);
      const models = scopedModelChoices(origin.ctx)?.map((choice) => choice.model);
      if (models) controller.setScopedModels(models);
    }
    let request: ManagedRequest;
    try {
      request = parseManagedRequest(action, params, toolCallId);
    } catch (error) {
      return managedToolResult(`Invalid ${this.toolName} request: ${messageOf(error)}`, { diagnostic: messageOf(error) }, true);
    }
    if (origin.kind === "owner" && request.action === "continue" && request.bundle) return this.refuseBundle();
    const guarded = origin.kind === "owner" && origin.effectGuard ? { effectGuard: origin.effectGuard } : undefined;
    const settings = origin.kind === "owner" ? origin.settings : undefined;
    try {
      let receipt: ManagedReceipt;
      switch (request.action) {
        case "start": {
          const startCallFingerprint = this.call.startIdentity();
          if (!isToolCallFingerprint(startCallFingerprint)) {
            return managedToolResult(
              "SubtasksStart failed closed: the submitted native call identity could not be verified; no group or tasks were created.",
              { diagnostic: "missing or invalid admitted native call identity" },
              true,
            );
          }
          if (settings) this.host.applySettings(settings.config);
          const inspection = await controller.start(
            this.host.withParentTools(request.tasks, request.kind, settings),
            request.kind,
            request.workspace,
            { startCallFingerprint, ...(request.models ? { models: request.models } : {}), ...guarded },
          );
          receipt = { kind: "launch", action: "start", inspection, delivery: this.host.launchDelivery() };
          break;
        }
        case "add": {
          const { kind } = controller.inspect(request.executionId);
          if (settings) this.host.applySettings(settings.config);
          const inspection = await controller.add(
            request.executionId,
            this.host.withParentTools(request.tasks, kind, settings),
            { ...(request.models ? { models: request.models } : {}), ...guarded },
          );
          receipt = { kind: "launch", action: "add", inspection, delivery: this.host.launchDelivery() };
          break;
        }
        case "continue": {
          const inspection = await controller.continueTask({
            executionId: request.executionId,
            taskId: request.taskId,
            bundle: request.bundle,
            instructions: request.instructions,
            instructionId: request.instructionId,
            actor: "model",
            ...(request.inPlace ? { inPlace: true } : {}),
          }, guarded);
          receipt = { kind: "launch", action: "continue", inspection, delivery: this.host.launchDelivery() };
          break;
        }
        case "inspect":
          // Finding 15: exact task handles also recover settled tasks whose
          // records were archived (lazily loaded and integrity-checked).
          receipt = {
            kind: "inspection",
            action: "inspect",
            inspection: await controller.inspectTask(request.executionId, request.taskId, request.offset, request.lines, request.evidence, guarded?.effectGuard),
          };
          break;
        case "watch": {
          const { trigger } = request;
          receipt = {
            kind: "watch",
            subscription: controller.watch(request.executionId, trigger.afterMs, trigger.rules, request.taskId),
            trigger,
            namedTask: request.taskId !== undefined,
          };
          break;
        }
        case "steer": {
          const steer = { instructions: request.instructions, instructionId: request.instructionId, actor: "model" as const, interrupt: request.interrupt };
          receipt = request.group
            ? { kind: "group_steer", steer: await controller.steerMany({ ...request.group, ...steer }, guarded) }
            : {
              kind: "inspection",
              action: "steer",
              inspection: await controller.steer({ executionId: request.executionId, taskId: request.taskId, ...steer }, guarded),
            };
          break;
        }
        case "interrupt": {
          const { executionId, taskId, mode, instructionId } = request;
          const inspection = await controller.interrupt({ executionId, taskId, mode, instructionId, actor: "model" }, guarded);
          receipt = {
            kind: "interrupt",
            inspection,
            settlement: taskId === undefined ? undefined : interruptSettlementOf({ inspection, taskId, instructionId, mode, actor: "model" }),
          };
          break;
        }
        case "force_merge":
          receipt = {
            kind: "inspection",
            action: "force_merge",
            inspection: await controller.forceMerge({
              executionId: request.executionId,
              taskId: request.taskId,
              mergeAnyhow: request.mergeAnyhow,
              instructionId: request.instructionId,
              actor: "model",
            }, { ...guarded, failureContext: this.mergeAttachment }),
          };
          break;
        case "mark_clean":
          // #117: the model's direct result confirms each validated landing, so
          // the controller folds the group aggregates in instead of waking.
          receipt = { kind: "mark_clean", cleared: await controller.markClean({ actor: "model", ...guarded }) };
          break;
        case "models":
          if (settings) this.host.applySettings(settings.config);
          receipt = { kind: "models", inventory: controller.modelInventory() };
          break;
      }
      return projectReceipt(receipt);
    } catch (error) {
      return this.projectFailure(request, error);
    }
  }

  private get toolName(): string {
    return EXECUTION_TOOL_NAMES[this.call.action];
  }

  /**
   * #682: Pi admits an explicit reattachment bundle; an owner's call may not.
   * The bundle carries no durable proof that its operation belongs to this
   * owner, so adopting it could take over another owner's work.
   */
  private refuseBundle(): ManagedToolResult {
    return managedToolResult(
      `${this.toolName} failed closed: an explicit reattachment bundle is not admitted through the shared managed boundary, because an authorized call does not prove the bundle's operation belongs to this owner; nothing was continued, adopted, or changed. Continue a task this owner already holds by its executionId and taskId without a bundle.`,
      { action: this.call.action, diagnostic: "explicit reattachment bundle refused at the shared managed boundary" },
      true,
    );
  }

  private projectFailure(request: ManagedRequest, error: unknown): ManagedToolResult {
    const { toolName } = this;
    const { action, executionId, taskId } = request;
    const diagnostic = messageOf(error);
    // #673: the refusal already names the current choices, and no execution
    // was touched, so no durable state or recovery applies.
    if (error instanceof SubtaskModelRefusal) {
      return managedToolResult(`${toolName} refused: ${diagnostic}`, { action, diagnostic, modelRefused: true }, true);
    }
    // Issue #61: evidence selector/navigation failures (a mistyped entryId, an
    // unknown callId, a malformed or expired cursor, an out-of-range index) are
    // read-only and task-scoped. They must not leak unrelated executions'
    // inventory, IDs, titles, artifact paths, diagnostic markers, or recovery
    // history; return one concise, actionable diagnostic with a bounded
    // navigation hint instead of the full group packet. Genuine failures keep
    // the full diagnostic below.
    if (error instanceof EvidenceNavigationError || error instanceof EvidenceCursorError) {
      return managedToolResult(
        `${toolName} failed: ${diagnostic}\nRecover with a bounded read on ${taskId ? `task ${taskId}` : "the task"}: list entries (evidence.index/limit, optionally filter or find), then deep-read by the exact entryId or resolve a call by its real callId.`,
        { action, diagnostic, executionId, taskId, evidenceSelectorError: true },
        true,
      );
    }
    // Issue #626: an ordinary failure is scoped to the execution/task the
    // request actually targeted, and its historical arrays are bounded in the
    // metadata as well as the text. The durable records keep everything; the
    // existing SubtasksInspect activity (offset/lines) and evidence
    // (index/limit) reads retrieve it, so no separate browsing surface is
    // added, and unrelated executions are never replayed.
    const { target, conflictPrompt } = this.failureScope(request, diagnostic);
    const recovery = recoveryFor(action, diagnostic, Boolean(conflictPrompt));
    const sourceWorkspace = conflictPrompt
      ? { disposition: "conflicted", instruction: conflictPrompt }
      : { disposition: "unchanged_or_independently_landed", instruction: "Inspect task-specific landing state before claiming changes are in main." };
    // The settlement reads the full owning inspection, before the projection
    // below bounds its command and interrupt activity.
    const settlement = this.failedInterruptSettlement(request, target, diagnostic);
    let snapshot: FailureSnapshot | undefined;
    let durableState: string[];
    if (target.resolved) {
      snapshot = projectFailureSnapshot(target.inspection, request.instructionId);
      durableState = [
        ...(target.note ? [`Note: ${target.note}`] : []),
        ...failureScopeLines(target, snapshot),
        formatInspectionForModel(`Durable execution state for ${target.executionId} (scoped to this request's target):`, snapshot.inspection, {
          timing: true,
          executor: action === "inspect",
          finalRuntime: action === "interrupt" || action === "force_merge",
        }),
      ];
    } else {
      durableState = [`No scoped durable snapshot: ${target.reason}. A failure never replays unrelated executions; retry with the exact executionId${taskId ? ` and taskId ${taskId}` : ""} returned by SubtasksStart/SubtasksAdd, or inspect a known taskId for its durable record.`];
    }
    const summary = [
      `${toolName} failed: ${diagnostic}`,
      ...(settlement ? [formatInterruptSettlementForTool(settlement)] : []),
      `Source workspace: ${sourceWorkspace.disposition}. ${sourceWorkspace.instruction}`,
      ...(target.resolved ? failureLandingWarningLines(target.inspection) : []),
      "Recovery guidance:",
      ...recovery.map((item) => `- ${item.action}: ${item.instruction}`),
      ...durableState,
    ].join("\n");
    return managedToolResult(summary, {
      action,
      diagnostic,
      executionId,
      taskId,
      recovery,
      executions: snapshot ? [snapshot.inspection] : [],
      sourceWorkspace,
      failureScope: describeFailureScope(target, snapshot),
    }, true);
  }

  /**
   * The execution a failure may describe, and the conflict it may ask the
   * caller to resolve.
   *
   * #745: a ForceMerge uses only the attachment the controller resolved for it.
   * The generic resolver may legitimately fall back to a named execution
   * (unknown task) or to the sole group (omitted handle), and neither is a
   * resolved ForceMerge task: that fallback replayed another execution's
   * conflict gate into a merge that never resolved a target. So a merge that
   * never reached task resolution keeps no snapshot and no conflict statement
   * (the controller's own refusal is the reported reason), and a resolved one
   * sees only this session's gates blocking its workspace. Every other action
   * keeps the generic scope and the session-wide prompt.
   */
  private failureScope(request: ManagedRequest, diagnostic: string): { target: FailureTarget; conflictPrompt?: string } {
    const { controller } = this.host;
    if (request.action !== "force_merge") {
      return { target: resolveFailureTarget(controller, request), conflictPrompt: controller.criticalPrompt() };
    }
    const attachment: ForceMergeFailureContext = this.mergeAttachment.read?.() ?? { resolved: false, reason: diagnostic };
    return attachment.resolved
      ? { target: forceMergeSnapshotTarget(controller, attachment), conflictPrompt: attachment.conflictPrompt }
      : { target: { resolved: false, reason: `the force-merge target is unresolved: ${attachment.reason}` } };
  }

  /**
   * Issue #191: an interrupt_with_merge whose merge threw still reports the
   * truthful stop settlement of this exact request beside the failure.
   */
  private failedInterruptSettlement(request: ManagedRequest, target: FailureTarget, requestError: string): InterruptSettlement | undefined {
    if (!target.resolved || request.action !== "interrupt" || !request.taskId) return undefined;
    const { taskId, instructionId, mode } = request;
    return interruptSettlementOf({ inspection: target.inspection, taskId, instructionId, mode, actor: "model", requestError });
  }
}

/**
 * Recovery advice for one failed managed action. #834: for `force_merge` the
 * resolve-and-clear instruction is gated on `hasScopedConflict` — the resolved
 * target's own captured conflict prompt — because a force-merge refused only by
 * another session's conflict gate must keep the controller's retry guidance and
 * must never be told to resolve markers or call `SubtasksMarkClean` for a gate
 * this session cannot clear. Ownership is never inferred from diagnostic text.
 * Every other action keeps the existing diagnostic-text heuristic.
 */
function recoveryFor(action: ExecutionToolAction, diagnostic: string, hasScopedConflict: boolean): Array<{ action: string; instruction: string }> {
  const ownsConflict = action === "force_merge" ? hasScopedConflict : diagnostic.includes("conflict");
  return [
    { action: "SubtasksInspect", instruction: "Inspect the execution/task state and full artifact paths before choosing recovery." },
    ...(action === "steer" ? [{ action: "SubtasksContinue", instruction: "If the live turn ended, continue from its verified checkpoint instead of assuming steering was delivered." }] : []),
    ...(ownsConflict ? [{ action: "resolve_then_SubtasksMarkClean", instruction: "Resolve materialized conflict markers in main immediately, then call SubtasksMarkClean." }] : []),
  ];
}
