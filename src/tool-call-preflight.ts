import { registerHook } from "./pi";
import { isToolCallFingerprint, toolCallFingerprint, type StartLiveness } from "./tool-call-fingerprint";
import { isRecord } from "./record-guard";
import { CODEMODE_TOOL_NAME } from "./tool-inventory";

const OWNED_NATIVE_TOOL_NAMES = new Set([
  "ShellStart", "ShellList", "ShellLog", "ShellSend", "ShellStop",
  "SubtasksStart", "SubtasksAdd", "SubtasksInspect", "SubtasksWatch", "SubtasksContinue",
  "SubtasksSteer", "SubtasksInterrupt", "SubtasksForceMerge", "SubtasksMarkClean", "SubtasksModels",
]);

/** One correlated nested tool call (pi id `<parent tool call id>/<n>`). */
interface NestedCallRecord {
  executionEnded?: true;
  id: string;
  parentToolCallId: string;
  name: string;
  /** Identity of the validated arguments. */
  fingerprint: string;
  /** A copy of the arguments as announced, before validation, when they were comparable. */
  submitted?: unknown;
  /** Place among the calls its direct caller made. */
  position: number;
  admission?: "allowed" | "blocked";
  /**
   * `audit-timeout` is a refusal whose audit attempt ended on the auditor's own
   * decision deadline, so the proposed operation is known never to have started
   * (#557). It is still a refusal — admission stays `blocked` — but it is not an
   * executed attempt and it does not spend the identity's repeated-use allowance.
   */
  outcome: "unknown" | "success" | "error" | "blocked" | "audit-timeout";
  started: boolean;
  returnedErrorObserved: boolean;
  executionStartObserved: boolean;
  retryAttempt: boolean;
}

/**
 * A nested call Pi announced that has not reached this guard's preflight. It may
 * never do so (unknown tool, invalid arguments, role boundary), but it still
 * separates the calls around it, as it does in a native batch.
 */
type AnnouncedNestedCall = Pick<NestedCallRecord, "id" | "name" | "submitted" | "executionEnded"> & { outcome?: undefined };

type NestedLineageCause = "unrooted" | "blocked" | "settled";

interface ToolCallMember {
  executionEnded?: true;
  id?: string;
  name: string;
  input?: Record<string, unknown>;
  fingerprint?: string;
  position: number;
  admission?: "allowed" | "blocked";
  /** See `NestedCallRecord.outcome`: `audit-timeout` ran nothing (#557). */
  outcome: "unknown" | "success" | "error" | "blocked" | "audit-timeout";
  started: boolean;
  returnedErrorObserved: boolean;
  retryAttempt: boolean;
  /** Pi emits tool_execution_start before this member's tool_call preflight. */
  executionStartObserved: boolean;
  /** Whole-batch fallback blocked this innocent sibling, not its submitted operation. */
  fallbackBlocked?: boolean;
  preflighted: boolean;
}

interface ToolCallGroup {
  members: ToolCallMember[];
  /** Known before prefights begin, so every member can be blocked in turn. */
  fallbackReason?: string;
  fallbackOffender?: { position: number; name: string };
  fallbackPosition: number;
}

export interface NativeToolCallPreflightOptions {
  shellStartLiveness?: (fingerprint: string) => StartLiveness;
  subtaskStartLiveness?: (fingerprint: string) => StartLiveness;
}

/**
 * Native Pi assistant-tool-call guard. Pi finishes an assistant message, then
 * emits `tool_execution_start` before invoking the ordered `tool_call`
 * preflights for that message's members. The message is therefore the bounded
 * batch authority; operation results are paired by Pi's call id, and a start
 * event is not treated as execution until that member is admitted.
 */
export class NativeToolCallPreflight {
  private currentGroup: ToolCallGroup | undefined;
  private previousGroup: ToolCallGroup | undefined;
  private uncorrelatedCallsUntilMessageEnd = false;
  private readonly membersById = new Map<string, ToolCallMember>();
  private readonly nestedById = new Map<string, NestedCallRecord>();
  /**
   * The calls each caller issued, in issue order, keyed by the caller's id. A
   * wrapper's own calls belong to the wrapper's sequence, not its caller's, just
   * as a codemode call is one member of its native batch. Preflight replaces an
   * announced call with its record in place.
   */
  private readonly nestedCallsByParent = new Map<string, Array<AnnouncedNestedCall | NestedCallRecord>>();

  constructor(private readonly options: NativeToolCallPreflightOptions = {}) {}

  /** Register every native lifecycle seam required by this guard, fail closed if any is absent. */
  registerLifecycleHooks(pi: unknown): boolean {
    const hooks = [
      registerHook(pi, "message_end", (...args) => this.onMessageEnd(args)),
      registerHook(pi, "tool_execution_start", (...args) => this.onExecutionStart(args)),
      registerHook(pi, "tool_execution_end", (...args) => this.onExecutionEnd(args)),
      registerHook(pi, "tool_result", (...args) => this.onToolResult(args)),
      registerHook(pi, "session_tree", () => this.reset()),
    ];
    return hooks.every(Boolean);
  }

  reset(): void {
    this.currentGroup = undefined;
    this.previousGroup = undefined;
    this.uncorrelatedCallsUntilMessageEnd = false;
    this.membersById.clear();
    this.nestedById.clear();
    this.nestedCallsByParent.clear();
  }

  /** Register the native preflight event with an optional composed observer. */
  registerToolCallHook(pi: unknown, observer: (...args: unknown[]) => unknown = (...args) => this.preflight(args)): boolean {
    return registerHook(pi, "tool_call", (...args) => observer(...args));
  }

  /** The return value is the native Pi `tool_call` preflight action, if blocked. */
  preflight(args: unknown[]): { block: true; reason: string } | undefined {
    const event = readToolCallEvent(args);
    if (event.parentToolCallId) {
      // Nested call (pi assigns `<parentToolCallId>/<n>` ids and never writes
      // them into the assistant transcript). Correlation and duplicate policy
      // only: the composed tool-call authority gates that run before this
      // preflight already covered this call, so a pass-through here neither
      // grants nor re-checks authority.
      return this.preflightNested(event);
    }
    const group = this.currentGroup;
    if (!group) {
      this.uncorrelatedCallsUntilMessageEnd = true;
      return {
        block: true,
        reason: this.uncorrelatedFallbackReason(event.name, 1),
      };
    }

    const member = this.findCurrentMember(group, event);
    if (this.uncorrelatedCallsUntilMessageEnd && !group.fallbackReason) {
      if (member) this.markBlocked(member);
      return {
        block: true,
        reason: this.runtimeCorrelationFailureReason(member, event.name),
      };
    }
    if (group.fallbackReason) {
      const blockedMember = member ?? this.fallbackMember(group);
      if (blockedMember) {
        if (group.fallbackOffender?.position === blockedMember.position) {
          this.markBlocked(blockedMember);
        } else {
          blockedMember.admission = "blocked";
          blockedMember.outcome = "blocked";
          blockedMember.fallbackBlocked = true;
        }
      }
      group.fallbackPosition += 1;
      return {
        block: true,
        reason: this.wholeGroupFallbackReason(group, blockedMember, event.name),
      };
    }

    if (!member || event.name !== member.name || !isToolCallFingerprint(member.fingerprint)) {
      // This is unreachable for Pi's ordered native event contract after a
      // well-formed message_end plan. The call id and tool name are the stable
      // correlation seam; Pi may normalize validated input (for example by
      // dropping submitted optional nulls) before this hook. Block this and
      // all remaining members; do not claim earlier decisions were revoked.
      this.uncorrelatedCallsUntilMessageEnd = true;
      if (member) this.markBlocked(member);
      return {
        block: true,
        reason: this.runtimeCorrelationFailureReason(member, event.name),
      };
    }
    if (member.preflighted) {
      this.uncorrelatedCallsUntilMessageEnd = true;
      this.markBlocked(member);
      return {
        block: true,
        reason: this.runtimeCorrelationFailureReason(member, event.name),
      };
    }

    member.preflighted = true;
    if (member.id) this.membersById.set(member.id, member);

    // Only consecutive identical calls are duplicates (#1194): a distinct
    // submitted call in between ends the run, whatever that call did.
    const batchRun = matchingRun(group.members, (candidate) => candidate.fingerprint === member.fingerprint, member.position - 2, -1);
    const precedingInBatch = accountingCall(batchRun.filter((candidate) => candidate.preflighted));
    if (precedingInBatch && precedingInBatch.outcome !== "audit-timeout") {
      this.markBlocked(member);
      const earlierResultObserved = batchRun.some(hasObservedResult);
      return {
        block: true,
        reason: this.targetedBlockReason(member, group, "same-batch", undefined, undefined, earlierResultObserved),
      };
    }

    const startStatus = this.startLiveness(member.name, member.fingerprint);
    if (startStatus.state === "active" || startStatus.state === "unknown") {
      this.markBlocked(member);
      return {
        block: true,
        reason: this.targetedBlockReason(member, group, startStatus.state, startStatus),
      };
    }

    // The run continues into the preceding group only when nothing distinct was
    // submitted earlier in this one.
    const preceding = precedingInBatch
      ?? (batchRun.length === member.position - 1 ? this.findPreviousMember(member.fingerprint) : undefined);
    if (preceding) {
      if (preceding.outcome === "audit-timeout") {
        // A confirmed pre-execution auditor timeout started nothing, so it neither
        // spends this identity's repeated-use allowance nor earns a retry
        // entitlement: the proposal is admitted for a fresh audit under the
        // liveness checks that already ran above. The retry lineage the timed-out
        // attempt carried stays attached here, so an earlier executed failure
        // still counts toward the existing two-failures ceiling instead of being
        // reset by the timeout.
        member.retryAttempt = preceding.retryAttempt;
        this.markAllowed(member);
        return undefined;
      }
      if (preceding.outcome === "error" && preceding.started && !preceding.retryAttempt) {
        member.retryAttempt = true;
        this.markAllowed(member);
        return undefined;
      }
      this.markBlocked(member);
      const earlierResultObserved = hasObservedResult(preceding);
      return {
        block: true,
        reason: this.targetedBlockReason(member, group, "previous-group", undefined, preceding, earlierResultObserved),
      };
    }

    this.markAllowed(member);
    return undefined;
  }

  /**
   * #1044: true only when the event is a nested tool call whose DIRECT parent
   * is a model-issued codemode call that this guard admitted in the current
   * assistant batch and that is still live (admitted, started, result not yet
   * settled). This is the narrow proof of the top-level session's OWN codemode
   * script that the SessionPeers admission seam consumes: the parent must be
   * direct, so a wrapper the script itself called proves nothing, and a parent
   * that is unknown, unrecorded, blocked, settled, or not a codemode-shaped
   * call returns false so the caller keeps its refusal. This query never
   * admits or records anything: the ordinary nested preflight still
   * re-validates the correlation and applies the duplicate and liveness
   * policy to every call this check lets through.
   */
  hasLiveCodemodeParent(args: unknown[]): boolean {
    const parentToolCallId = readToolCallEvent(args).parentToolCallId;
    if (!parentToolCallId) return false;
    const group = this.currentGroup;
    if (!group) return false;
    const parent = group.members.find((member) => member.id === parentToolCallId);
    if (!parent || !isCodemodeScriptCall(parent)) return false;
    return parent.admission === "allowed"
      && parent.started
      && parent.outcome !== "success"
      && parent.outcome !== "error";
  }

  /**
   * Correlate one nested tool call (issued by a running tool such as a
   * codemode script) with a live admitted codemode parent rooted in the
   * current assistant batch, then apply the same duplicate, retry, and
   * background-start liveness protections the direct native path applies.
   * Failures fail closed narrowly: they block only this nested call and never
   * poison unrelated model-issued batch members, earlier preflight decisions,
   * or other live scripts.
   */
  private preflightNested(event: ToolCallEvent): { block: true; reason: string } | undefined {
    const parentToolCallId = event.parentToolCallId!;

    const lineage = this.resolveNestedLineage(parentToolCallId);
    if (!lineage.ok) {
      return { block: true, reason: nestedCorrelationFailureReason(event.name, lineage.cause, parentToolCallId) };
    }

    const id = event.id;
    if (!isNestedChildCallId(id, parentToolCallId)) {
      return { block: true, reason: nestedChildIdShapeFailureReason(event.name) };
    }
    if (this.nestedById.has(id) || this.membersById.has(id)) {
      return { block: true, reason: duplicateNestedCallIdFailureReason(event.name) };
    }

    const input = event.input;
    const fingerprint = input ? toolCallFingerprint(event.name, input) : undefined;
    if (!event.name || !isRecord(input) || !isToolCallFingerprint(fingerprint)) {
      return { block: true, reason: unstableNestedIdentityFailureReason(event.name) };
    }

    const issued = this.nestedCallsIssuedBy(parentToolCallId);
    const announcedIndex = issued.findIndex((candidate) => candidate.id === id);
    const index = announcedIndex < 0 ? issued.length : announcedIndex;
    const record: NestedCallRecord = {
      id,
      parentToolCallId,
      name: event.name,
      fingerprint,
      position: index + 1,
      outcome: "unknown",
      started: false,
      returnedErrorObserved: false,
      executionStartObserved: false,
      retryAttempt: false,
    };
    this.nestedById.set(id, record);

    // Pi emits the nested tool_execution_start before this preflight, so the
    // observed start arrives as an announced call; admission marks the call
    // started exactly like the direct member path does.
    const announced = issued[index];
    if (announced?.name === event.name) {
      record.executionStartObserved = true;
      record.submitted = announced.submitted;
    }
    issued[index] = record;

    // The same consecutive-run rule as the direct path (#1194). Concurrent calls
    // can preflight out of issue order: the run extends both ways, and the most
    // recently considered call comes first. Pi does not expose what a call still
    // awaiting preflight will validate to, so its announced arguments are matched
    // against these validated ones and every submission known to produce them (#1197).
    // Only the very same arguments count when the call ended without reaching this
    // guard, or when the known submission needed no conversion of the tool's own:
    // a submitted 1 that became the path "1" says nothing about "01".
    const knownForms: unknown[] = [input];
    for (const call of issued) {
      if (call.outcome !== undefined && call.fingerprint === fingerprint && call.submitted !== undefined) knownForms.push(call.submitted);
    }
    const identical = (candidate: AnnouncedNestedCall | NestedCallRecord) =>
      candidate.outcome !== undefined
        ? candidate.fingerprint === fingerprint
        : candidate.name === event.name
          && candidate.submitted !== undefined
          && knownForms.some((form) => candidate.executionEnded || (form !== input && couldValidateTo(form, input))
            ? toolCallFingerprint(event.name, candidate.submitted) === toolCallFingerprint(event.name, form)
            : couldValidateTo(candidate.submitted, form));
    const run = new Set([
      ...matchingRun(issued, identical, index - 1, -1),
      ...matchingRun(issued, identical, index + 1, 1),
    ].map((candidate) => candidate.id));
    const scriptRun = [...this.nestedById.values()].filter((candidate) => run.has(candidate.id)).reverse();
    const predecessor = accountingCall(scriptRun);

    // One liveness lookup serves both branches, mirroring the direct native
    // order (duplicates, then background-start checks, then predecessor
    // rules): active or unverifiable background-start work must not rerun,
    // including as the script's own retry after an observed failure.
    const startStatus = this.startLiveness(event.name, fingerprint);

    if (predecessor) {
      if (startStatus.state === "active" || startStatus.state === "unknown") {
        this.markBlocked(record);
        return {
          block: true,
          reason: this.nestedDuplicateReason(record, startStatus.state, startStatus),
        };
      }
      if (predecessor.outcome === "audit-timeout") {
        // Same contract as the direct path (#557): the timed-out nested call ran
        // nothing, so it spends no repeated-use allowance and earns no retry
        // entitlement, while the retry lineage it carried stays attached so an
        // earlier executed nested failure keeps counting.
        record.retryAttempt = predecessor.retryAttempt;
        this.markAllowed(record);
        return undefined;
      }
      if (predecessor.outcome === "error" && predecessor.started && !predecessor.retryAttempt) {
        record.retryAttempt = true;
        this.markAllowed(record);
        return undefined;
      }
      this.markBlocked(record);
      const earlierResultObserved = scriptRun.some(hasObservedResult);
      return {
        block: true,
        reason: this.nestedDuplicateReason(record, "same-script", undefined, predecessor, earlierResultObserved),
      };
    }

    if (startStatus.state === "active" || startStatus.state === "unknown") {
      this.markBlocked(record);
      return {
        block: true,
        reason: this.nestedDuplicateReason(record, startStatus.state, startStatus),
      };
    }

    this.markAllowed(record);
    return undefined;
  }

  /**
   * Walk a nested call's parentToolCallId up to a model-issued codemode call
   * in the current assistant batch. There is no fixed nesting ceiling: the
   * walk follows recorded evidence alone and terminates by structure — every
   * recorded nested id was validated as its parent id plus a "/<n>" suffix,
   * so each step up strictly shortens the traced id. A visited-id set fails
   * closed if a lineage could ever point back at an ancestor instead of
   * terminating, because a cyclic claim is not a rooted live lineage either.
   * Every recorded parent must be admitted and unsettled; anything unknown,
   * blocked, or already returned rejects.
   */
  private resolveNestedLineage(
    parentToolCallId: string,
    forOverride = false,
  ): { ok: true } | { ok: false; cause: NestedLineageCause } {
    const group = this.currentGroup;
    if (!group) return { ok: false, cause: "unrooted" };
    const visited = new Set<string>([parentToolCallId]);
    let callerId = parentToolCallId;
    for (;;) {
      const record = this.nestedById.get(callerId);
      if (!record) break;
      if (forOverride && record.executionEnded) return { ok: false, cause: "settled" };
      if (record.admission === "blocked") return { ok: false, cause: "blocked" };
      if (record.outcome === "success" || record.outcome === "error") return { ok: false, cause: "settled" };
      // A nested parent must itself be live execution evidence.
      if (!record.started) return { ok: false, cause: "unrooted" };
      callerId = record.parentToolCallId;
      if (visited.has(callerId)) return { ok: false, cause: "unrooted" };
      visited.add(callerId);
    }
    const root = group.members.find((member) => member.id === callerId);
    if (!root) return { ok: false, cause: "unrooted" };
    if (forOverride && root.executionEnded) return { ok: false, cause: "settled" };
    if (root.admission !== "allowed") {
      return { ok: false, cause: root.admission === "blocked" ? "blocked" : "unrooted" };
    }
    if (root.outcome === "success" || root.outcome === "error") return { ok: false, cause: "settled" };
    if (!root.started || !isCodemodeScriptCall(root)) return { ok: false, cause: "unrooted" };
    return { ok: true };
  }

  /** Execution can end during evidence capture, before the audit even starts, and a
   * nested call Pi or an earlier guard refused ends without reaching preflight.
   * Remember this on the existing batch record, independently of result status. */
  private onExecutionEnd(args: unknown[]): void {
    const id = eventCallId(args);
    if (!id) return;
    const parentToolCallId = eventParentToolCallId(args);
    const call = this.membersById.get(id) ?? this.nestedById.get(id)
      ?? (parentToolCallId ? this.nestedCallsByParent.get(parentToolCallId)?.find((candidate) => candidate.id === id) : undefined);
    if (call) call.executionEnded = true;
  }

  canOverride(id: string): boolean {
    const call = this.membersById.get(id) ?? this.nestedById.get(id);
    if (!call || call.executionEnded || call.admission !== "allowed") return false;
    return !("parentToolCallId" in call) || this.resolveNestedLineage(call.parentToolCallId, true).ok;
  }

  private nestedCallsIssuedBy(parentToolCallId: string): Array<AnnouncedNestedCall | NestedCallRecord> {
    let issued = this.nestedCallsByParent.get(parentToolCallId);
    if (!issued) {
      issued = [];
      this.nestedCallsByParent.set(parentToolCallId, issued);
    }
    return issued;
  }

  private nestedDuplicateReason(
    record: NestedCallRecord,
    cause: "same-script" | "active" | "unknown",
    status?: StartLiveness,
    predecessor?: NestedCallRecord,
    earlierResultObserved = false,
  ): string {
    // Positions count one caller's calls, and that caller can itself be a nested call.
    const caller = this.nestedById.get(record.parentToolCallId);
    const location = `nested call ${record.position} (${record.name}) ${caller ? `made by nested call ${caller.position} (${caller.name})` : "in this codemode script"}`;
    let lead: string;
    if (record.name === "ShellStart" && cause === "active") {
      const identity = status?.state === "active" && status.identity ? ` ${status.identity}` : "";
      lead = `Duplicate ShellStart blocked: ${location} matches an earlier identical start with an active job${identity}; this call started no job.`;
    } else if (record.name === "ShellStart" && cause === "unknown") {
      lead = `Duplicate ShellStart blocked: ${location} could not verify whether an identical job is active; this call started no job.`;
    } else if (record.name === "SubtasksStart" && cause === "active") {
      const identity = status?.state === "active" && status.identity ? ` in execution ${status.identity}` : "";
      lead = `Duplicate SubtasksStart blocked: ${location} matches an earlier identical start with active work${identity}; this call created no group or tasks.`;
    } else if (record.name === "SubtasksStart" && cause === "unknown") {
      lead = `Duplicate SubtasksStart blocked: ${location} could not verify whether identical work is active; this call created no group or tasks.`;
    } else {
      // The script-scoped duplicate path mirrors the direct native wording in
      // the order the direct path prefers its causes.
      if (predecessor?.retryAttempt && predecessor.outcome === "error") {
        lead = `Duplicate ${record.name} blocked after repeated failures: ${location} follows two identical executions that failed; this call did not run.`;
      } else if (predecessor?.retryAttempt && predecessor.outcome === "success") {
        lead = `Repeated calls blocked: ${location} follows an identical execution that succeeded; this call did not run.`;
      } else if (predecessor?.admission === "blocked" || predecessor?.outcome === "blocked") {
        lead = `Duplicate ${record.name} blocked: ${location} follows an identical request that was blocked before execution; this call did not run.`;
      } else if (predecessor && predecessor.outcome === "unknown") {
        lead = `Duplicate ${record.name} blocked: ${location} matches an adjacent request whose execution outcome was not observed; this call did not run.`;
      } else {
        lead = `Duplicate ${record.name} blocked: ${location} matches an earlier identical request in this ${caller ? "sequence" : "script"}; this call did not run.`;
      }
    }
    const nextStep = toolSpecificNextStep(record.name, earlierResultObserved);
    return nextStep ? `${lead} ${nextStep}` : lead;
  }

  /**
   * Return the exact message_end-submitted identity only for a call admitted
   * by its per-member native preflight. Native execute callbacks use this
   * narrow id/name lookup instead of re-hashing Pi's normalized params.
   */
  admittedSubmittedFingerprint(toolCallId: string, toolName: string): string | undefined {
    if (!toolCallId || !toolName) return undefined;
    const record = this.nestedById.get(toolCallId);
    if (record) {
      // Nested records are keyed by pi's parent-assigned id in this guard's
      // own namespace; their fingerprint is the validated nested event input.
      if (record.name !== toolName || record.admission !== "allowed") return undefined;
      return isToolCallFingerprint(record.fingerprint) ? record.fingerprint : undefined;
    }
    const member = this.membersById.get(toolCallId);
    if (!member || member.id !== toolCallId || member.name !== toolName || member.admission !== "allowed") return undefined;
    return isToolCallFingerprint(member.fingerprint) ? member.fingerprint : undefined;
  }

  /**
   * Record a pre-execution policy refusal for a call this guard already
   * admitted, before its callback could run. This is deliberately not an
   * execution error and not `observeReturnedError`: a refused call earned no
   * retry entitlement, and its same-batch fingerprint reservation stays in
   * place. The member's admission becomes `blocked`, so a later identical
   * proposal is treated as following a blocked request (adjacent duplicates are
   * not cleared by a user message) rather than as a failed execution.
   *
   * `auditTimeout` marks the refusal as ending on the auditor's own decision
   * deadline (#557): the proposed operation is known never to have started, so
   * the recorded outcome becomes `audit-timeout` and a later identical proposal
   * is re-audited instead of being blocked as repeated use. Every other refusal
   * — a `FAIL`, a malformed or unavailable auditor, cancellation, an invalidated
   * audit — keeps the ordinary blocked accounting, and no refusal here grants
   * execution or earns a retry entitlement.
   *
   * Returns the native block decision for the composed `tool_call` observer, or
   * `undefined` when this guard has no matching admitted record (the caller
   * still returns its own block; this method never grants permission).
   */
  markPolicyBlocked(
    toolCallId: string,
    toolName: string,
    reason: string,
    auditTimeout = false,
  ): { block: true; reason: string } | undefined {
    if (!toolCallId || !toolName) return undefined;
    const outcome = auditTimeout ? "audit-timeout" : "blocked";
    const member = this.membersById.get(toolCallId);
    if (member && member.id === toolCallId && member.name === toolName && member.admission === "allowed") {
      this.markBlocked(member, outcome);
      return { block: true, reason };
    }
    const record = this.nestedById.get(toolCallId);
    if (record && record.name === toolName && record.admission === "allowed") {
      this.markBlocked(record, outcome);
      return { block: true, reason };
    }
    return undefined;
  }

  /** Record an explicit isError:true returned by an admitted owned native tool. */
  observeReturnedError(toolCallId: string, toolName: string): void {
    if (!toolCallId || !OWNED_NATIVE_TOOL_NAMES.has(toolName)) return;
    const member = this.membersById.get(toolCallId);
    if (member && member.id === toolCallId && member.name === toolName && member.admission === "allowed" && member.started) {
      member.returnedErrorObserved = true;
      member.outcome = "error";
      return;
    }
    const record = this.nestedById.get(toolCallId);
    if (record && record.name === toolName && record.admission === "allowed" && record.started) {
      record.returnedErrorObserved = true;
      record.outcome = "error";
    }
  }

  private onMessageEnd(args: unknown[]): void {
    const message = findAssistantMessage(args);
    if (!message) return;

    const completed = this.currentGroup;
    this.previousGroup = undefined;
    this.currentGroup = undefined;
    this.uncorrelatedCallsUntilMessageEnd = false;
    // Nested evidence belongs to the batch now ending; every nested execution
    // settled before its results were finalized.
    this.nestedById.clear();
    this.nestedCallsByParent.clear();

    if (typeof message.content === "string") {
      this.membersById.clear();
      return;
    }
    if (!Array.isArray(message.content)) {
      // The native host normally supplies assistant content as an array. If it
      // does not, the next tool_call cannot be tied to a submitted batch.
      this.membersById.clear();
      this.uncorrelatedCallsUntilMessageEnd = true;
      return;
    }

    const calls = message.content.filter((item) => isRecord(item) && item.type === "toolCall");
    if (calls.length === 0) {
      this.membersById.clear();
      return;
    }

    const members: ToolCallMember[] = calls.map((item, index) => {
      const call = item as Record<string, unknown>;
      const name = typeof call.name === "string" && call.name.length > 0 ? call.name : "unknown tool";
      const input = isRecord(call.arguments) ? call.arguments : undefined;
      const fingerprint = input ? toolCallFingerprint(name, input) : undefined;
      const id = typeof call.id === "string" && call.id.length > 0 ? call.id : undefined;
      return {
        ...(id ? { id } : {}),
        name,
        ...(input ? { input } : {}),
        ...(fingerprint ? { fingerprint } : {}),
        position: index + 1,
        outcome: "unknown",
        started: false,
        returnedErrorObserved: false,
        executionStartObserved: false,
        retryAttempt: false,
        preflighted: false,
      };
    });

    let fallbackReason: string | undefined;
    let fallbackOffender: ToolCallGroup["fallbackOffender"];
    const seenIds = new Set<string>();
    for (const member of members) {
      if (member.name === "unknown tool" || !member.id || !member.input || !member.fingerprint) {
        fallbackReason = "a submitted member lacked a stable call identity or safely comparable tool name and JSON arguments";
        fallbackOffender = { position: member.position, name: member.name };
        break;
      }
      if (member.id && seenIds.has(member.id)) {
        fallbackReason = "submitted members shared a call identity and could not be selected independently";
        fallbackOffender = { position: member.position, name: member.name };
        break;
      }
      if (member.id) seenIds.add(member.id);
    }

    const group: ToolCallGroup = {
      members,
      ...(fallbackReason ? { fallbackReason, fallbackOffender } : {}),
      fallbackPosition: 0,
    };
    this.previousGroup = completed;
    this.currentGroup = group;
    this.membersById.clear();
    for (const member of [...(completed?.members ?? []), ...members]) {
      if (member.id) this.membersById.set(member.id, member);
    }
  }

  private onExecutionStart(args: unknown[]): void {
    const id = eventCallId(args);
    const name = eventToolName(args);
    if (!id || !name) return;
    const member = this.membersById.get(id);
    if (member) {
      if (member.name !== name || member.admission === "blocked") return;
      member.executionStartObserved = true;
      if (member.admission === "allowed") member.started = true;
      return;
    }
    const record = this.nestedById.get(id);
    if (record) {
      // A nested execution start may also arrive after its preflight record
      // exists; treat it like a direct member's start evidence.
      if (record.name !== name || record.admission === "blocked") return;
      record.executionStartObserved = true;
      if (record.admission === "allowed") record.started = true;
      return;
    }
    // Pi announces every nested call in issue order before its tool_call
    // preflight, including one it or an earlier guard then refuses.
    const parentToolCallId = eventParentToolCallId(args);
    if (!parentToolCallId || !isNestedChildCallId(id, parentToolCallId)) return;
    if (!this.resolveNestedLineage(parentToolCallId).ok) return;
    const submitted = eventArgs(args);
    // Copied because a tool can rewrite its announced arguments while Pi prepares it.
    const comparable = toolCallFingerprint(name, submitted) !== undefined;
    this.nestedCallsIssuedBy(parentToolCallId).push({ id, name, ...(comparable ? { submitted: structuredClone(submitted) } : {}) });
  }

  private onToolResult(args: unknown[]): { isError: true } | undefined {
    const id = eventCallId(args);
    if (!id) return;
    const member = this.membersById.get(id);
    const record = member ? undefined : this.nestedById.get(id);
    const tracked = member ?? record;
    const name = eventToolName(args);
    if (!tracked || (name !== undefined && name !== tracked.name) || tracked.admission === "blocked") return;
    if (!tracked.started) {
      // A preflight-start event alone is not execution evidence: this member
      // may have been blocked before its callback ran, so it never earns retry
      // entitlement without an admitted execution start.
      tracked.outcome = "unknown";
      return;
    }
    if (tracked.returnedErrorObserved) {
      // Pi's fulfilled execute path sets its wrapper isError flag to false and
      // drops the extension result's top-level isError. The execute callback
      // reports that structured flag directly, so this hook can normalize the
      // final Pi result without inferring from displayed text or changing details.
      tracked.outcome = "error";
      return { isError: true };
    }
    const isError = resultErrorFlag(args, id, tracked.name);
    if (isError === undefined) {
      if (tracked.outcome !== "error" && tracked.outcome !== "success") tracked.outcome = "unknown";
      return;
    }
    tracked.outcome = isError ? "error" : "success";
    return undefined;
  }

  private findCurrentMember(group: ToolCallGroup, event: ToolCallEvent): ToolCallMember | undefined {
    if (event.id) {
      const member = group.members.find((candidate) => candidate.id === event.id);
      if (member) return member;
      return undefined;
    }
    return undefined;
  }

  private fallbackMember(group: ToolCallGroup): ToolCallMember | undefined {
    return group.members[group.fallbackPosition] ?? group.members.find((member) => !member.preflighted);
  }

  private markBlocked(
    call: { admission?: "allowed" | "blocked"; outcome: "unknown" | "success" | "error" | "blocked" | "audit-timeout"; started: boolean },
    outcome: "blocked" | "audit-timeout" = "blocked",
  ): void {
    call.admission = "blocked";
    call.outcome = outcome;
    call.started = false;
  }

  private markAllowed(call: { admission?: "allowed" | "blocked"; started: boolean; executionStartObserved: boolean }): void {
    call.admission = "allowed";
    if (call.executionStartObserved) call.started = true;
  }

  /** The identical calls, if any, that the preceding group ended with. */
  private findPreviousMember(fingerprint: string): ToolCallMember | undefined {
    const members = this.previousGroup?.members ?? [];
    const matching = matchingRun(members, (member) => member.fingerprint === fingerprint, members.length - 1, -1)
      .filter((member) => !member.fallbackBlocked);
    // If an identical member was actually admitted, prefer its observed result
    // over any later same-batch member that the guard itself blocked. A timed-out
    // audit attempt is preferred last for the same reason in reverse: it carries no
    // executed or refused-result evidence, so it represents this identity only when
    // nothing else about it was accounted for (#557). A genuine denial, a malformed
    // or unavailable auditor, or a guard block in the same group must never be
    // shadowed by a timed-out sibling.
    return matching.find((member) => member.admission === "allowed")
      ?? accountingCall(matching);
  }

  private startLiveness(name: string, fingerprint: string): StartLiveness {
    // Admission reserves a launch before the execute callback can publish
    // background-work liveness. Share this protection across live scripts
    // and direct members, without sharing ordinary script duplicates.
    if ((name === "ShellStart" || name === "SubtasksStart") && [
      ...(this.currentGroup?.members ?? []),
      ...this.nestedById.values(),
    ].some((call) =>
      call.name === name
      && call.fingerprint === fingerprint
      && call.admission === "allowed"
      && call.outcome === "unknown",
    )) {
      return { state: "unknown" };
    }
    const lookup = name === "ShellStart"
      ? this.options.shellStartLiveness
      : name === "SubtasksStart"
        ? this.options.subtaskStartLiveness
        : undefined;
    if (!lookup) return name === "ShellStart" || name === "SubtasksStart"
      ? { state: "unknown" }
      : { state: "inactive" };
    try {
      const status = lookup(fingerprint);
      if (status?.state === "active" || status?.state === "unknown" || status?.state === "inactive") return status;
    } catch {
      // An inability to establish whether a background start is still live
      // must never make another spawn admissible.
    }
    return { state: "unknown" };
  }

  private targetedBlockReason(
    member: ToolCallMember,
    group: ToolCallGroup,
    cause: "same-batch" | "active" | "unknown" | "previous-group",
    status?: StartLiveness,
    preceding?: ToolCallMember,
    earlierResultObserved = false,
  ): string {
    const location = `member ${member.position} (${member.name}) of ${group.members.length}`;
    let lead: string;
    if (member.name === "ShellStart" && cause === "active") {
      const identity = status?.state === "active" && status.identity ? ` ${status.identity}` : "";
      lead = `Duplicate ShellStart blocked: ${location} matches an earlier start with an active job${identity}; this member started no job.`;
    } else if (member.name === "ShellStart" && cause === "unknown") {
      lead = `Duplicate ShellStart blocked: ${location} could not verify whether an identical job is active; this member started no job.`;
    } else if (member.name === "SubtasksStart" && cause === "active") {
      const identity = status?.state === "active" && status.identity ? ` in execution ${status.identity}` : "";
      lead = `Duplicate SubtasksStart blocked: ${location} matches an earlier identical start with active work${identity}; this member created no group or tasks.`;
    } else if (member.name === "SubtasksStart" && cause === "unknown") {
      lead = `Duplicate SubtasksStart blocked: ${location} could not verify whether identical work is active; this member created no group or tasks.`;
    } else {
      if (cause === "same-batch") {
        lead = `Duplicate ${member.name} blocked: ${location} matches an earlier identical request in this native batch; this member did not run.`;
      } else {
        lead = `Duplicate ${member.name} blocked: ${location} matches an identical request in the immediately preceding native tool group; this member did not run.`;
      }
      if (preceding?.retryAttempt && preceding.outcome === "error") {
        lead = `Duplicate ${member.name} blocked after repeated failures: ${location} follows two identical executions that failed; this member did not run.`;
      } else if (preceding?.retryAttempt && preceding.outcome === "success") {
        lead = `Repeated calls blocked: ${location} follows an identical execution that succeeded; this member did not run.`;
      } else if (preceding?.admission === "blocked" || preceding?.outcome === "blocked") {
        lead = `Duplicate ${member.name} blocked: ${location} follows an identical request that was blocked before execution; this member did not run.`;
      } else if (preceding && preceding.outcome === "unknown") {
        lead = `Duplicate ${member.name} blocked: ${location} matches an adjacent request whose execution outcome was not observed; this member did not run.`;
      }
    }
    const nextStep = toolSpecificNextStep(member.name, earlierResultObserved);
    return nextStep ? `${lead} ${nextStep}` : lead;
  }

  private wholeGroupFallbackReason(group: ToolCallGroup, member: ToolCallMember | undefined, eventName: string): string {
    const current = member
      ? `member ${member.position} (${member.name})`
      : `member ${group.fallbackPosition + 1} (${eventName || "unknown tool"})`;
    const offender = group.fallbackOffender
      ? ` Offending submission: member ${group.fallbackOffender.position} (${group.fallbackOffender.name}).`
      : "";
    const reason = group.fallbackReason ?? "the native batch could not be safely correlated";
    const nextStep = toolSpecificNextStep(member?.name ?? eventName, false);
    return `Tool group blocked before execution: ${current} could not be safely selected because ${reason}; all ${group.members.length} tool calls in this group were blocked before execution.${offender}${nextStep ? ` ${nextStep}` : ""}`;
  }

  private runtimeCorrelationFailureReason(member: ToolCallMember | undefined, eventName: string): string {
    const current = member
      ? `member ${member.position} (${member.name})`
      : `an unrecognized member (${eventName || "unknown tool"})`;
    const nextStep = toolSpecificNextStep(member?.name ?? eventName, false);
    return `Tool group blocked before execution: ${current} did not match the submitted native batch. This member and any remaining calls before the next assistant message are blocked; earlier preflight decisions were not revoked.${nextStep ? ` ${nextStep}` : ""}`;
  }

  private uncorrelatedFallbackReason(name: string, position: number): string {
    const nextStep = toolSpecificNextStep(name, false);
    return `Tool group blocked before execution: member ${position} (${name || "unknown tool"}) had no matching assistant batch. This call did not run; any other calls before the next assistant message_end will also be blocked.${nextStep ? ` ${nextStep}` : ""}`;
  }
}

interface ToolCallEvent {
  name: string;
  id?: string;
  parentToolCallId?: string;
  input?: Record<string, unknown>;
}

function readToolCallEvent(args: unknown[]): ToolCallEvent {
  let name = "";
  let id: string | undefined;
  let parentToolCallId: string | undefined;
  let input: Record<string, unknown> | undefined;
  for (const value of args) {
    if (!isRecord(value)) continue;
    if (!name && typeof value.toolName === "string") name = value.toolName;
    if (!name && typeof value.name === "string" && ("input" in value || "arguments" in value)) name = value.name;
    if (!id && typeof value.toolCallId === "string") id = value.toolCallId;
    if (!id && typeof value.callId === "string") id = value.callId;
    if (!id && typeof value.id === "string" && (typeof value.toolName === "string" || typeof value.name === "string")) id = value.id;
    if (!parentToolCallId && typeof value.parentToolCallId === "string" && value.parentToolCallId.length > 0) {
      parentToolCallId = value.parentToolCallId;
    }
    if (!input && isRecord(value.input)) input = value.input;
  }
  return {
    name,
    ...(id !== undefined ? { id } : {}),
    ...(parentToolCallId ? { parentToolCallId } : {}),
    ...(input ? { input } : {}),
  };
}

const parentAssignedChildIdSuffixPattern = /^[1-9][0-9]*$/;

/** Pi assigns each nested call the id `<parent tool call id>/<n>`. */
function isNestedChildCallId(value: string | undefined, parentToolCallId: string): value is string {
  if (!value) return false;
  const prefix = `${parentToolCallId}/`;
  return value.startsWith(prefix) && parentAssignedChildIdSuffixPattern.test(value.slice(prefix.length));
}

/** Codemode's model-facing call: the validated `{ code: string }` script input. */
function isCodemodeScriptCall(member: ToolCallMember): boolean {
  if (member.name !== CODEMODE_TOOL_NAME || !member.input) return false;
  return typeof member.input.code === "string";
}

/** The unbroken run of matching calls from `start` in one direction. */
function matchingRun<T>(calls: readonly T[], matches: (call: T) => boolean, start: number, step: -1 | 1): T[] {
  const run: T[] = [];
  for (let index = start; index >= 0 && index < calls.length && matches(calls[index]!); index += step) run.push(calls[index]!);
  return run;
}

/**
 * Whether Pi's validation could turn `submitted` into `target`, both already known
 * to be plain JSON. Pi converts between scalar types, wraps a single value for an
 * array, and drops an optional null; the target's own types stand in for the
 * schema, so a field that accepts both forms still matches. Two values of the same
 * scalar type never match unless they are equal: paths `"1"` and `"01"` are
 * distinct, as are 5 and 5.9 even though an integer field would truncate the latter.
 */
function couldValidateTo(submitted: unknown, target: unknown): boolean {
  if (Array.isArray(target)) {
    return Array.isArray(submitted)
      ? submitted.length === target.length && submitted.every((item, index) => couldValidateTo(item, target[index]))
      : target.length === 1 && couldValidateTo(submitted, target[0]);
  }
  if (isRecord(target)) {
    return isRecord(submitted)
      && Object.keys(target).every((key) => Object.hasOwn(submitted, key))
      && Object.keys(submitted).every((key) => Object.hasOwn(target, key)
        ? couldValidateTo(submitted[key], target[key])
        : submitted[key] === null);
  }
  if (typeof submitted === typeof target || typeof submitted === "object" || target === null) return Object.is(submitted, target);
  if (typeof target === "string") return String(submitted) === target;
  return Number(submitted) === Number(target) || String(submitted).toLowerCase() === String(target);
}

/**
 * The call of one identical run (most recently considered first) that carries its
 * accounting: the latest executed result, refusal, or guard block, and otherwise
 * the latest timed-out audit attempt, which speaks for the identity only when
 * nothing else does (#557).
 */
function accountingCall<T extends { outcome: ToolCallMember["outcome"] }>(run: readonly T[]): T | undefined {
  return run.find((candidate) => candidate.outcome !== "audit-timeout") ?? run[0];
}

function hasObservedResult(call: { outcome: ToolCallMember["outcome"] }): boolean {
  return call.outcome === "success" || call.outcome === "error";
}

/** Bounded, printable display for an observed parent call id in feedback. */
function describeObservedCallId(value: string): string {
  const printable = value.replace(/[^\x20-\x7e]/g, "?");
  if (!printable) return "(unnamed)";
  return printable.length > 48 ? `"${printable.slice(0, 45)}..."` : `"${printable}"`;
}

function nestedSubject(toolName: string): string {
  return toolName ? `nested ${toolName} call` : "nested tool call";
}

function nestedCorrelationFailureReason(toolName: string, cause: NestedLineageCause, parentToolCallId: string): string {
  const parent = describeObservedCallId(parentToolCallId);
  let detail: string;
  switch (cause) {
    case "blocked":
      detail = `its parent tool call ${parent} was blocked before execution, so no script can issue further calls under it`;
      break;
    case "settled":
      detail = `its parent tool call ${parent} already returned a result, so no script can issue further calls under it`;
      break;
    default:
      detail = `its parent tool call ${parent} is not a live admitted codemode call in this assistant batch`;
      break;
  }
  return `Nested call blocked before execution: ${detail}; this ${nestedSubject(toolName)} did not run. Unrelated model-issued tool calls are unaffected.`;
}

function nestedChildIdShapeFailureReason(toolName: string): string {
  return `Nested call blocked before execution: this ${nestedSubject(toolName)}'s call id does not follow pi's parent-assigned "<parent tool call id>/<n>" shape, so it could not be safely correlated; the nested call did not run. Unrelated model-issued tool calls are unaffected.`;
}

function duplicateNestedCallIdFailureReason(toolName: string): string {
  return `Nested call blocked before execution: this ${nestedSubject(toolName)}'s call id is already tracked as another tool call; the nested call did not run. Unrelated model-issued tool calls are unaffected.`;
}

function unstableNestedIdentityFailureReason(toolName: string): string {
  return `Nested call blocked before execution: this ${nestedSubject(toolName)}'s tool name or arguments could not be reduced to a stable comparable identity; the nested call did not run. Unrelated model-issued tool calls are unaffected.`;
}
function findAssistantMessage(args: unknown[]): Record<string, unknown> | undefined {
  for (const value of args) {
    if (!isRecord(value)) continue;
    if (value.role === "assistant") return value;
    if (isRecord(value.message) && value.message.role === "assistant") return value.message;
  }
  return undefined;
}

function eventCallId(args: unknown[]): string | undefined {
  for (const value of args) {
    if (!isRecord(value)) continue;
    if (typeof value.toolCallId === "string") return value.toolCallId;
    if (typeof value.callId === "string") return value.callId;
  }
  return undefined;
}

function eventParentToolCallId(args: unknown[]): string | undefined {
  for (const value of args) {
    if (isRecord(value) && typeof value.parentToolCallId === "string" && value.parentToolCallId.length > 0) {
      return value.parentToolCallId;
    }
  }
  return undefined;
}

/** The announced arguments. A script can pass any JSON value, which the tool may convert itself. */
function eventArgs(args: unknown[]): unknown {
  for (const value of args) {
    if (isRecord(value) && value.args !== undefined) return value.args;
  }
  return undefined;
}

function eventToolName(args: unknown[]): string | undefined {
  for (const value of args) {
    if (isRecord(value) && typeof value.toolName === "string" && value.toolName) return value.toolName;
  }
  return undefined;
}

function resultErrorFlag(args: unknown[], toolCallId: string, toolName: string): boolean | undefined {
  for (const value of args) {
    if (!isRecord(value) || value.toolCallId !== toolCallId || value.toolName !== toolName) continue;
    if (typeof value.isError === "boolean") return value.isError;
  }
  return undefined;
}

function toolSpecificNextStep(name: string, earlierResultObserved: boolean): string | undefined {
  switch (name) {
    case "ShellStart":
    case "SubtasksStart":
      return undefined;
    case "SubtasksInspect":
      return "No inspection snapshot was taken by this member. Event-driven completion notifications mean you don't have to poll; a purposeful status check is fine whenever it informs a decision, including a periodic one, and SubtasksWatch can arm a future checkpoint while work continues — call it again after it fires to arm the next one.";
    case "ApplyPatch":
      return "Revalidate the intended patch against the current file contents and any prior patch outcome before making further edits.";
    case "bash":
    case "powershell":
      return "Review any existing command result and the current workspace state.";
    case "read":
    case "grep":
    case "find":
    case "ls":
    case "WebFetch":
    case "WebSearch":
      return earlierResultObserved ? "Use the returned result." : "This blocked member produced no result.";
    default:
      return "Use the evidence already available.";
  }
}
