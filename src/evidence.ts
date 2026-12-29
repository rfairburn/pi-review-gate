import { createHash } from "node:crypto";
import { isAbsolute, resolve, sep } from "node:path";
import { types } from "node:util";
import { commandEvidenceText, hasUnsupportedControls, readableCommandText } from "./command-evidence";
import { discardOutput, shellWrites } from "./review-invocation";
import {
  compareFileSnapshots,
  createPathSnapshot,
  type ChangedFile,
  type FileSnapshot,
  type SnapshotOptions,
} from "./capture";
import { extractEnvelopeCandidatePaths } from "./apply-patch/envelope";
import { expandHomePath } from "./apply-patch/paths";
import { OMITTED_MEDIA_BYTES, omitInlineMedia, redactBrowserToolInput, redactSensitiveText, redactSensitiveValue } from "./redaction";
import { relativeByFullName } from "./short-names";
import { isSessionSendToolName, redactSessionPeerToolInput, sessionSendEvidenceOutcome } from "./session-host/session-peer-tools";
import { redactSessionSpawnToolInput, redactSessionSpawnToolResult } from "./session-host/spawn-evidence";

export interface EvidenceState {
  nextSequence: number;
  /** Bounded monotonic count of recognized write observations (including in-tree writes); not a verified diff. */
  externalObservationRevision?: number;
  /** Bounded monotonic count of structured observations naming a mutation candidate. */
  toolObservationRevision?: number;
  events: EvidenceEvent[];
  candidates: Map<string, EvidenceCandidate>;
  finalAssistantSummaries: string[];
  acceptedReviewerQuestions: AcceptedReviewerQuestion[];
  /** Adapter-specific limits on what tool activity this evidence can observe. */
  toolObservabilityNotes?: string[];
  toolObservationsTruncated?: boolean;
  /** Bounded, cycle-specific method and fallback disclosures for reviewers and results. */
  reviewEvidenceNotes?: string[];
  reviewEvidenceNotesTruncated?: boolean;
  /** Recognized writes can require review even without a workspace delta. */
  requiresReview?: boolean;

}

export interface AcceptedReviewerQuestion {
  sequence: number;
  question: string;
  acceptedAnswer: string;
  acceptedAt: string;
}

export interface EvidenceEvent {
  sequence: number;
  exchangeSequence?: number;
  phase: "tool_call" | "tool_result" | "peer_message";
  toolName: string;
  adapter?: string;
  observationId?: string;
  /** Provider-native child that made the call, in {@link evidenceChildAgentId} form; absent means the root agent. */
  childAgentId?: string;
  summary: string;
  detail?: string;
  candidatePaths: string[];
  riskSignals: string[];
  isError?: boolean;
}

/** Recipient-side correspondence is neither a local call nor a result of a
 * preceding send. Retain the host's quoted sender and message together. */
export function incomingPeerEvidence(text: string): Omit<EvidenceEvent, "sequence" | "exchangeSequence"> {
  return {
    phase: "peer_message", toolName: "SessionSend",
    summary: "Incoming peer message (untrusted report, not user guidance or approval)",
    detail: clipMiddle(redactSensitiveText(omitInlineMedia(text)), MAX_OBSERVED_CONTENT_CHARS),
    candidatePaths: [], riskSignals: [],
  };
}

/**
 * #961: the fixed summary of an identity-only native tool result: a root call
 * observed by exact tool name, call id, and outcome whose result payload was not
 * captured. Such an edge carries no detail and no paths, and is never a call:
 * an uncaptured start is simply absent, so it never proves an exchange.
 */
export function uncapturedToolResultSummary(isError: boolean | undefined): string {
  return `[payload not captured; identity only; outcome ${toolOutcome(isError)}]`;
}

/** An absent error flag is an outcome nobody reported, never a success. */
function toolOutcome(isError: boolean | undefined): "failure" | "success" | "not reported" {
  return isError === undefined ? "not reported" : isError ? "failure" : "success";
}

/** One Codex dynamic tool result, hosted or delegated: only an explicit `success: true` is a success. */
export function codexDynamicToolIsError(status: unknown, success: unknown): boolean | undefined {
  return status === "failed" || success === false ? true : success === true ? false : undefined;
}

/** Bypass the ordinary payload reader. Both Codex lanes project only selected,
 * redacted fields for these items, with identity alone as a fallback. */
export const CODEX_SPECIAL_ITEM_TYPES = ["collabAgentToolCall", "imageView", "imageGeneration", "sleep"] as const;

/** The shared bound for a Codex root item's provider-supplied display name. */
export const CODEX_ROOT_ITEM_IDENTITY_MAX_NAME_CHARS = 256;

export interface CodexRootItemIdentity {
  readonly toolName: string;
  readonly outcome: "success" | "failure" | "declined" | "not reported";
}

/** Map a Codex identity-only completion to the review digest's three outcomes. */
export function codexIdentityIsError(outcome: CodexRootItemIdentity["outcome"]): boolean | undefined {
  return outcome === "not reported" ? undefined : outcome === "failure";
}

/**
 * Read a Codex root item's name and outcome without reading its payload.
 * Hosted and delegated evidence use this same projection.
 */
export function codexRootItemIdentity(itemType: string, rawItem: Record<string, unknown>): CodexRootItemIdentity {
  const { status, exitCode } = rawItem;
  const failed = status === "failed" || (itemType === "commandExecution" && Number.isSafeInteger(exitCode) && exitCode !== 0)
    || (itemType === "mcpToolCall" && rawItem.error != null)
    || (itemType === "dynamicToolCall" && codexDynamicToolIsError(status, rawItem.success) === true)
    || (itemType === "imageGeneration" && rawItem.failure != null);
  // A result field that is unreadable reports no outcome, whatever the status says.
  const unreported = (itemType === "commandExecution" && exitCode != null && !Number.isSafeInteger(exitCode))
    || (itemType === "dynamicToolCall" && codexDynamicToolIsError(status, rawItem.success) === undefined);
  const tool = rawItem.tool;
  const toolName = typeof tool === "string" && tool.length > 0
    && tool.length <= CODEX_ROOT_ITEM_IDENTITY_MAX_NAME_CHARS
    && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(tool)
    ? tool : itemType;
  return Object.freeze({
    toolName,
    outcome: status === "declined" ? "declined" : failed ? "failure"
      : status === "completed" && !unreported ? "success" : "not reported",
  });
}

/** A declined Codex approval is neither a tool failure nor a success. */
function resultSignals(adapter: string, result: unknown, isError?: boolean): string[] {
  if ((adapter === "codex-tui" || adapter === "codex-cli") && isRecord(result)
    && observedOwnData(result, "status").value === "declined") return ["approval_declined"];
  return isError ? ["tool_result_error"] : [];
}

export function reportedToolOutcome(event: EvidenceEvent): string | undefined {
  if (event.phase !== "tool_result") return undefined;
  return event.riskSignals.includes("approval_declined") ? "declined" : toolOutcome(event.isError);
}

/** The one digest label for a result's outcome; success stays unmarked. */
export function toolOutcomeLabel(event: Pick<EvidenceEvent, "phase" | "isError"> & Partial<Pick<EvidenceEvent, "riskSignals">>): string {
  if (event.riskSignals?.includes("approval_declined")) return " DECLINED";
  return event.isError ? " ERROR" : event.phase === "tool_result" && event.isError === undefined ? " OUTCOME NOT REPORTED" : "";
}

const MAX_CHILD_AGENT_ID_CHARS = 200;

/**
 * The retained spelling of a provider-native child id. An id that is too long,
 * sensitive, or not one printable word becomes a digest of the whole id: clipping
 * or redacting it could make two children look the same. An unusable id still
 * marks a child, because absence means the root agent.
 */
export function evidenceChildAgentId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) return "unidentified-child";
  return value.length <= MAX_CHILD_AGENT_ID_CHARS && !/[\s\p{C}]/u.test(value) && redactSensitiveText(value) === value
    ? value : `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/** Stands in for a provider diff that a hosted lane could not keep. */
export const OMITTED_DIFF_EVIDENCE = "not captured: missing, unreadable, or over the size limit";

/** The canonical identity-only result edge for one call whose payload was not captured. */
export function uncapturedToolResultEvidence(
  toolName: string, adapter: string, observationId: string | undefined, isError: boolean | undefined,
): Omit<EvidenceEvent, "sequence" | "exchangeSequence"> {
  const { event } = projectObservedToolEvidence({ stage: "end", toolName, adapter, observationId, isError });
  return { ...event, summary: uncapturedToolResultSummary(isError) };
}

/** True for an identity-only result edge (see {@link uncapturedToolResultSummary}). */
export function isUncapturedToolEvidence(event: Pick<EvidenceEvent, "phase" | "summary" | "detail" | "isError">): boolean {
  return event.phase === "tool_result" && event.detail === undefined
    && event.summary === uncapturedToolResultSummary(event.isError);
}

export interface EvidenceCandidate {
  path: string;
  absolutePath: string;
  sources: string[];
  /** A tool stream named this path; its prior state is not a pre-write snapshot. */
  toolObserved?: true;
  baseline?: FileSnapshot;
  baselineError?: string;
  /** The adapter stream is not a verified pre-execution acknowledgement. */
  prestateUnverified?: true;
  /** This candidate is outside the immutable selected-root snapshot. */
  externalSideEffect?: true;
  /** Bounded current observation only; never compared against a fabricated baseline. */
  afterSnapshot?: FileSnapshot;
  afterContentTruncated?: true;
  afterError?: string;
  exchangeBaselines: Map<number, { snapshot?: FileSnapshot; error?: string }>;
}

export interface EvidencePathRoots {
  selectedCwd: string;
  workspaceRoot: string;
}

export interface EvidenceBundle {
  events: EvidenceEvent[];
  candidates: Array<{
    path: string;
    absolutePath: string;
    sources: string[];
    baseline: "captured" | "missing" | "unreadable" | "error" | "unverified";
    baselineSnapshot?: FileSnapshot;
    toolObserved?: true;
    externalSideEffect?: true;
    afterSnapshot?: FileSnapshot;
    afterContentTruncated?: true;
    afterError?: string;
  }>;
  finalAssistantSummaries: string[];
  acceptedReviewerQuestions: AcceptedReviewerQuestion[];
  toolObservabilityNotes: string[];
  toolObservationsTruncated: boolean;
  reviewEvidenceNotes: string[];
  reviewEvidenceNotesTruncated: boolean;
  toolObservationRevision: number;
  requiresReview: boolean;
  changedCandidatePaths: string[];
}

const DISCOVERY_TOOLS = new Set([
  "read", "grep", "glob", "find", "ls", "websearch", "webfetch", "browserscreenshot",
]);
const PATH_MUTATION_TOOLS = new Set(["write", "edit"]);
const APPLY_PATCH_TOOL = "applypatch";
/**
 * Native command-execution tools whose command text feeds candidate-path and
 * risk-signal extraction (#94). Pi's native `powershell` tool (Windows-only)
 * carries the same `command` input shape as `bash`, so it receives the
 * identical side-effect evidence treatment. ShellStart stays listed: it is
 * the extension's own background shell tool name.
 */
const SHELL_TOOLS = new Set(["bash", "powershell", "shellstart"]);
// ShellLog returns command output but does not itself launch a command.
const COMMAND_OUTPUT_TOOLS = new Set([...SHELL_TOOLS, "shelllog"]);

export function isDiscoveryTool(toolName: string): boolean {
  return DISCOVERY_TOOLS.has(normalizedToolName(toolName));
}

export function createEvidenceState(): EvidenceState {
  return {
    nextSequence: 1,
    externalObservationRevision: 0,
    toolObservationRevision: 0,
    events: [],
    candidates: new Map(),
    finalAssistantSummaries: [],
    acceptedReviewerQuestions: [],
    toolObservabilityNotes: [],
    toolObservationsTruncated: false,
    reviewEvidenceNotes: [],
    reviewEvidenceNotesTruncated: false,
    requiresReview: false,
  };
}

export interface PersistedEvidenceState {
  version: 1;
  nextSequence: number;
  externalObservationRevision?: number;
  toolObservationRevision?: number;
  events: EvidenceEvent[];
  candidates: Array<Omit<EvidenceCandidate, "exchangeBaselines">>;
  finalAssistantSummaries: string[];
  acceptedReviewerQuestions: AcceptedReviewerQuestion[];
  toolObservabilityNotes: string[];
  toolObservationsTruncated: boolean;
  reviewEvidenceNotes?: string[];
  reviewEvidenceNotesTruncated?: boolean;
  requiresReview: boolean;
}

/** Structured redaction protects field values, but keys themselves and key
 * suffixes such as myToken must also pass the text redactor. */
export function hasSafeRenderedKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(hasSafeRenderedKeys);
  return !isRecord(value) || Object.entries(value).every(([key, child]) => {
    const assignment = `${JSON.stringify(key)}: null`;
    return redactSensitiveText(key) === key
      && (child === "[REDACTED]" || redactSensitiveText(assignment) === assignment)
      && hasSafeRenderedKeys(child);
  });
}

/** In JSON, a newline after password=[REDACTED] is two non-whitespace
 * characters. Treating the rendering as plain text consumes the diagnostic
 * following it. Keep only a canonical, independently rechecked rendering. */
function redactCheckpointDisplay(display: string): string {
  const plain = redactSensitiveText(display);
  if (plain === display || !display.includes("[REDACTED]\\")) return plain;
  const json = display.startsWith(toolResultPrefix(true)) ? display.slice(toolResultPrefix(true).length) : display;
  if (!json.startsWith("{") && !json.startsWith("[")) return plain;
  try {
    const value: unknown = JSON.parse(json);
    if (hasSafeRenderedKeys(value)) {
      const checked = redactSensitiveValue(value);
      if (JSON.stringify(checked, null, json[1] === "\n" ? 2 : undefined) === json) return display;
    }
  } catch {
    // Truncated previews and unstructured text still need text redaction.
  }
  return plain;
}

/** A v1 checkpoint may already include the standard marker beyond the
 * content limit. Re-clipping that accepted text changes a durable event. */
function checkpointDetail(detail: string): string {
  const safe = redactCheckpointDisplay(detail);
  if (isBoundedEvidenceText(safe, MAX_TOOL_EVIDENCE_RESULT_CHARS)) return safe;
  // The legacy cut may split [REDACTED] or end immediately after a key.
  // Redact first, then reproduce that cut only for the accepted v1 form.
  return detail.length > MAX_TOOL_EVIDENCE_RESULT_CHARS && isBoundedEvidenceText(detail, MAX_TOOL_EVIDENCE_RESULT_CHARS)
    ? truncate(safe, MAX_TOOL_EVIDENCE_RESULT_CHARS)
    : clipMiddle(safe, MAX_TOOL_EVIDENCE_RESULT_CHARS);
}

/** JSON-safe bounded evidence checkpoint for durable worker continuations. */
export function serializeEvidenceState(state: EvidenceState): PersistedEvidenceState {
  const observedCandidates = [...state.candidates.values()].filter((candidate) => candidate.toolObserved || candidate.externalSideEffect);
  const eventDataTruncated = state.events.some((event) =>
    event.toolName.length > 200
    || event.adapter !== undefined && event.adapter.length > 100
    || event.observationId !== undefined && event.observationId.length > 200
    || event.summary.length > 1000
    || event.detail !== undefined && event.detail.length > 50_000
    || event.candidatePaths.length > MAX_OBSERVED_PATHS_PER_EVENT
    || event.candidatePaths.some((path) => path.length > MAX_OBSERVED_PATH_LENGTH)
    || event.riskSignals.length > 100
    || event.riskSignals.some((signal) => signal.length > 200));
  if (observedCandidates.length > MAX_OBSERVED_CANDIDATES
    || eventDataTruncated) {
    state.toolObservationsTruncated = true;
    state.requiresReview ||= state.events.some(isWriteObservation);
  }
  const events = state.events.map((event) => ({
    ...event,
    toolName: truncate(redactSensitiveText(event.toolName || "unknown"), 200),
    ...(event.adapter !== undefined ? { adapter: truncate(redactSensitiveText(event.adapter), 100) } : {}),
    ...(event.observationId !== undefined ? { observationId: truncate(redactSensitiveText(event.observationId), 200) } : {}),
    ...(event.childAgentId !== undefined ? { childAgentId: evidenceChildAgentId(event.childAgentId) } : {}),
    summary: truncate(redactCheckpointDisplay(event.summary), 1000),
    ...(event.detail !== undefined ? { detail: checkpointDetail(event.detail) } : {}),
    candidatePaths: event.candidatePaths.slice(0, MAX_OBSERVED_PATHS_PER_EVENT)
      .map((path) => truncate(redactSensitiveText(path), MAX_OBSERVED_PATH_LENGTH)),
    riskSignals: event.riskSignals.slice(0, 100).map((signal) => truncate(redactSensitiveText(signal), 200)),
  }));
  return {
    version: 1,
    nextSequence: state.nextSequence,
    externalObservationRevision: state.externalObservationRevision ?? 0,
    toolObservationRevision: state.toolObservationRevision ?? 0,
    events,
    candidates: observedCandidates.slice(-MAX_OBSERVED_CANDIDATES).map((candidate) => {
      const { exchangeBaselines, baseline, baselineError, ...serialized } = candidate;
      void exchangeBaselines;
      void baseline;
      void baselineError;
      return serialized;
    }),
    finalAssistantSummaries: state.finalAssistantSummaries.slice(-10),
    acceptedReviewerQuestions: state.acceptedReviewerQuestions.slice(-20),
    toolObservabilityNotes: state.toolObservabilityNotes ?? [],
    toolObservationsTruncated: state.toolObservationsTruncated === true,
    reviewEvidenceNotes: state.reviewEvidenceNotes?.slice(-MAX_REVIEW_EVIDENCE_NOTES) ?? [],
    reviewEvidenceNotesTruncated: state.reviewEvidenceNotesTruncated === true,
    requiresReview: state.requiresReview === true,
  };
}

/** Restore bounded evidence while enforcing each candidate's declared path scope. */
export function restoreEvidenceState(state: EvidenceState, value: unknown, selectedRoot: string): void {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.events) || !Array.isArray(value.candidates)) {
    state.requiresReview = true;
    state.toolObservabilityNotes ??= [];
    state.toolObservabilityNotes.push("Persisted tool evidence was unreadable; prior observations are incomplete.");
    return;
  }
  const root = resolve(selectedRoot);
  const events = value.events.filter((event): event is EvidenceEvent => isRecord(event)
    && typeof event.sequence === "number"
    && Number.isSafeInteger(event.sequence)
    && (event.phase === "tool_call" || event.phase === "tool_result" || event.phase === "peer_message")
    && typeof event.toolName === "string"
    && (event.adapter === undefined || typeof event.adapter === "string")
    && (event.observationId === undefined || typeof event.observationId === "string")
    && (event.childAgentId === undefined || typeof event.childAgentId === "string" && event.childAgentId.trim() !== "")
    && typeof event.summary === "string"
    && (event.detail === undefined || typeof event.detail === "string")
    && Array.isArray(event.candidatePaths)
    && event.candidatePaths.every((path) => typeof path === "string")
    && Array.isArray(event.riskSignals)
    && event.riskSignals.every((signal) => typeof signal === "string")
    && (event.isError === undefined || typeof event.isError === "boolean"));
  for (const event of events) state.events.push(event.childAgentId === undefined
    ? event : { ...event, childAgentId: evidenceChildAgentId(event.childAgentId) });
  if (events.length !== value.events.length) state.toolObservationsTruncated = true;
  state.nextSequence = Math.max(state.nextSequence, typeof value.nextSequence === "number" && Number.isSafeInteger(value.nextSequence) ? value.nextSequence : 1);
  if (value.externalObservationRevision !== undefined) {
    if (typeof value.externalObservationRevision === "number"
      && Number.isSafeInteger(value.externalObservationRevision)
      && value.externalObservationRevision >= 0) {
      state.externalObservationRevision = Math.max(state.externalObservationRevision ?? 0, value.externalObservationRevision);
    } else {
      state.toolObservationsTruncated = true;
      state.requiresReview = true;
    }
  }
  if (value.toolObservationRevision !== undefined) {
    if (typeof value.toolObservationRevision === "number"
      && Number.isSafeInteger(value.toolObservationRevision)
      && value.toolObservationRevision >= 0) {
      state.toolObservationRevision = Math.max(state.toolObservationRevision ?? 0, value.toolObservationRevision);
    } else {
      state.toolObservationsTruncated = true;
      state.requiresReview = true;
    }
  }
  for (const candidate of value.candidates) {
    if (state.candidates.size >= MAX_OBSERVED_CANDIDATES) {
      state.toolObservationsTruncated = true;
      state.requiresReview = true;
      break;
    }
    // Older version-1 InPlace checkpoints classified external paths without
    // the newer `toolObserved` marker; accept that form and normalize below.
    if (!isRecord(candidate)
      || (candidate.externalSideEffect !== true && candidate.toolObserved !== true)
      || typeof candidate.path !== "string"
      || typeof candidate.absolutePath !== "string") continue;
    if (candidate.absolutePath.length > MAX_OBSERVED_ABSOLUTE_PATH_LENGTH) {
      state.toolObservationsTruncated = true;
      state.requiresReview = true;
      continue;
    }
    const absolutePath = resolve(candidate.absolutePath);
    const outsideRoot = isOutsidePath(absolutePath, root);
    if (!isAbsolute(candidate.absolutePath)
      || (candidate.externalSideEffect === true && !outsideRoot)
      || (candidate.externalSideEffect !== true && outsideRoot)) continue;
    const path = truncate(redactSensitiveText(candidate.path), MAX_OBSERVED_PATH_LENGTH);
    const existing = state.candidates.get(absolutePath);
    if (existing) {
      existing.toolObserved = true;
      if (candidate.externalSideEffect === true) existing.externalSideEffect = true;
      if (Array.isArray(candidate.sources)) existing.sources = unique([...existing.sources, ...candidate.sources.filter((source): source is string => typeof source === "string").slice(0, 20)]);
      existing.afterSnapshot ??= isRecord(candidate.afterSnapshot) ? candidate.afterSnapshot as unknown as FileSnapshot : undefined;
      if (candidate.afterContentTruncated === true) existing.afterContentTruncated = true;
      existing.afterError ??= typeof candidate.afterError === "string" ? truncate(redactSensitiveText(candidate.afterError), 500) : undefined;
      continue;
    }
    state.candidates.set(absolutePath, {
      path,
      absolutePath,
      sources: Array.isArray(candidate.sources) ? candidate.sources.filter((source): source is string => typeof source === "string").slice(0, 20) : ["persisted tool observation"],
      toolObserved: true,
      prestateUnverified: true,
      ...(candidate.externalSideEffect === true ? { externalSideEffect: true as const } : {}),
      ...(isRecord(candidate.afterSnapshot) ? { afterSnapshot: candidate.afterSnapshot as unknown as FileSnapshot } : {}),
      ...(candidate.afterContentTruncated === true ? { afterContentTruncated: true as const } : {}),
      ...(typeof candidate.afterError === "string" ? { afterError: truncate(redactSensitiveText(candidate.afterError), 500) } : {}),
      exchangeBaselines: new Map(),
    });
  }
  if (Array.isArray(value.finalAssistantSummaries)) {
    state.finalAssistantSummaries.push(...value.finalAssistantSummaries.filter((item): item is string => typeof item === "string").slice(0, 10));
  }
  if (Array.isArray(value.acceptedReviewerQuestions)) {
    state.acceptedReviewerQuestions.push(...value.acceptedReviewerQuestions.filter((item): item is AcceptedReviewerQuestion => isRecord(item)
      && typeof item.sequence === "number"
      && Number.isSafeInteger(item.sequence)
      && typeof item.question === "string"
      && typeof item.acceptedAnswer === "string"
      && typeof item.acceptedAt === "string").slice(0, 20));
  }
  state.toolObservabilityNotes ??= [];
  if (Array.isArray(value.toolObservabilityNotes)) {
    state.toolObservabilityNotes = unique([...state.toolObservabilityNotes, ...value.toolObservabilityNotes.filter((item): item is string => typeof item === "string")])
      .slice(0, MAX_OBSERVABILITY_NOTES)
      .map((note) => truncate(redactSensitiveText(note), 1000));
  }
  state.toolObservationsTruncated ||= value.toolObservationsTruncated === true;
  state.reviewEvidenceNotes ??= [];
  if (Array.isArray(value.reviewEvidenceNotes)) {
    state.reviewEvidenceNotes.push(...value.reviewEvidenceNotes.filter((item): item is string => typeof item === "string").slice(-MAX_REVIEW_EVIDENCE_NOTES));
  }
  state.reviewEvidenceNotesTruncated ||= value.reviewEvidenceNotesTruncated === true;
  state.requiresReview ||= value.requiresReview === true
    || [...state.candidates.values()].some((candidate) => candidate.externalSideEffect === true)
    || events.some(isWriteObservation);
}

/** Bound file reads independently of the operation history. */
export const MAX_OBSERVED_CANDIDATES = 100;

export function armEvidenceExchangeWindow(state: EvidenceState): number {
  return state.events.length;
}

export function evidenceEventsSince(state: EvidenceState, watermark: number): EvidenceEvent[] {
  return state.events.slice(watermark);
}

export const MAX_OBSERVED_PATHS_PER_EVENT = 25;
export const MAX_CANDIDATE_SOURCES = 20;
export const MAX_OBSERVABILITY_NOTES = 20;
export const MAX_REVIEW_EVIDENCE_NOTES = 20;
export const MAX_OBSERVED_PATH_LENGTH = 2000;
export const MAX_OBSERVED_ABSOLUTE_PATH_LENGTH = 4096;
export const MAX_OBSERVED_CONTENT_CHARS = 20_000;
export const EVIDENCE_TEXT_TRUNCATION_MARKER = "\n[... truncated ...]";

/** Accept the content bound plus the standard visible truncation marker. */
export function isBoundedEvidenceText(value: unknown, maximumLength: number): value is string {
  return typeof value === "string"
    && (value.length <= maximumLength
      || (value.length <= maximumLength + EVIDENCE_TEXT_TRUNCATION_MARKER.length
        && value.endsWith(EVIDENCE_TEXT_TRUNCATION_MARKER)));
}
const MAX_EXTERNAL_OBSERVATION_REVISION = Number.MAX_SAFE_INTEGER;
const MAX_TOOL_OBSERVATION_REVISION = Number.MAX_SAFE_INTEGER;

export function recordReviewEvidenceNote(state: EvidenceState, note: string): void {
  state.reviewEvidenceNotes ??= [];
  const normalized = truncate(redactSensitiveText(note), 1000);
  if (state.reviewEvidenceNotes.includes(normalized)) return;
  if (state.reviewEvidenceNotes.length >= MAX_REVIEW_EVIDENCE_NOTES) {
    state.reviewEvidenceNotes.shift();
    state.reviewEvidenceNotesTruncated = true;
  }
  state.reviewEvidenceNotes.push(normalized);
}

/** Record an adapter's declared tool-event coverage without implying completeness. */
export function recordToolEventObservability(
  state: EvidenceState,
  adapter: string,
  input: { mode: "structured" | "unavailable"; description: string },
): void {
  const note = truncate(redactSensitiveText(`${adapter} (${input.mode} tool-event observability): ${input.description}`), 1000);
  state.toolObservabilityNotes ??= [];
  if (!state.toolObservabilityNotes.includes(note) && state.toolObservabilityNotes.length < MAX_OBSERVABILITY_NOTES) {
    state.toolObservabilityNotes.push(note);
  }
}

/** Do not turn an unattributed provider operation into a worker action. */
export function recordToolScopeGap(state: EvidenceState, adapter: string): void {
  state.toolObservationsTruncated = true;
  recordToolEventObservability(state, adapter, {
    mode: "structured",
    description: "Tool activity was withheld because the thread could not be attributed to this worker.",
  });
}

/** Redact copies only. Tool handlers still receive the original arguments. */
function redactSessionEvidence<T extends { toolName: string; toolInput?: Record<string, unknown>; result?: unknown }>(input: T): T {
  const args = redactSessionPeerToolInput(input.toolName, input.toolInput);
  return {
    ...input,
    toolInput: redactSessionSpawnToolInput(input.toolName, args),
    result: redactSessionSpawnToolResult(input.toolName, input.result),
  };
}

/**
 * Record structured executor observations without taking a pre-event snapshot.
 * Parent-side stream delivery is not a reliable pre-write acknowledgement, so
 * observed mutation paths retain their independent event record and, when no
 * earlier baseline exists, an explicitly unverified prior state. Every path
 * receives only a later, bounded after observation.
 */
export function recordObservedToolEventEvidence(input: {
  extensionTool?: boolean;
  state: EvidenceState;
  cwd: string;
  selectedRoot: string;
  adapter: string;
  stage: "start" | "end";
  toolName: string;
  observationId?: string;
  /** Provider-native child that made the call; undefined is the root agent. */
  childAgentId?: string;
  toolInput?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  /** An adapter withheld the payload; retain only the canonical name/outcome edge. */
  identityOnly?: true;
}): { event: EvidenceEvent; observedPaths: string[]; incompleteTargets?: true } {
  const identityOnly = input.identityOnly === true && input.stage === "end";
  if (!identityOnly) input = redactSessionEvidence(input);
  // Preserve the provider's approval status before closing a peer result to
  // the only detail allowed in evidence: its recognized delivery outcome.
  const signals = input.stage === "end" ? resultSignals(input.adapter, input.result, input.isError) : [];
  if (!identityOnly && input.stage === "end" && isSessionSendToolName(input.toolName)) {
    input = { ...input, result: sessionSendEvidenceOutcome(input.result, input.isError) };
  }
  const boundedInput = boundObservedInput(identityOnly ? undefined : input.toolInput);
  const displayInput = omitEvidenceMedia(boundedInput.displayInput) as Record<string, unknown> | undefined;
  let clipped = false;
  const inputDetail = identityOnly ? undefined : detailedToolInput(input.toolName, displayInput, boundedInput.hasGenericData, () => { clipped = true; });
  // Generic fields can still overflow the serialized detail cap. Preserve the
  // existing display caps for fully retained raw commands/patches: clipping
  // their formatted display alone does not mean the exact identity was lost.
  if (boundedInput.hasGenericData && clipped) boundedInput.incomplete = true;
  if (boundedInput.incomplete) {
    input.state.toolObservationsTruncated = true;
    recordToolEventObservability(input.state, input.adapter, {
      mode: "structured",
      description: "Observed tool input evidence is incomplete: bounded fields, values, or nested data were omitted, or unsupported data/reflection was unavailable. Retained arguments are not a complete account of external scope.",
    });
  }
  // Parse only transient, bounded raw identities, never display-redacted text
  // or a clipped command/patch whose last token could name a different file.
  const extracted = identityOnly
    ? { paths: [], riskSignals: [], untargetedWrite: false }
    : input.extensionTool
      ? { paths: [], riskSignals: ["extension_tool_effects_unclassified"] }
      : extractCandidatePaths(input.toolName, boundedInput.input);
  if (boundedInput.identitiesUnavailable) {
    input.state.toolObservationsTruncated = true;
    recordToolEventObservability(input.state, input.adapter, {
      mode: "structured",
      description: "Observed path after-state unavailable: tool input exceeded bounded identity retention. Omitted command, patch, path, or collection entries cannot identify original files. No substitute address was read.",
    });
  }
  const root = resolve(input.selectedRoot);
  if (extracted.paths.length > 0) {
    const revision = input.state.toolObservationRevision ?? 0;
    if (revision < MAX_TOOL_OBSERVATION_REVISION) input.state.toolObservationRevision = revision + 1;
    else input.state.toolObservationsTruncated = true;
  }
  const redactedResult = identityOnly ? undefined : redactSensitiveValue(toolResultForDisplay(input.toolName, input.result));
  const compactResult = redactLargeValues(redactedResult);
  const observedPaths = extracted.paths.slice(0, MAX_OBSERVED_PATHS_PER_EVENT);
  const usableObservedPaths = observedPaths.filter(({ path }) => path.length <= MAX_OBSERVED_PATH_LENGTH);
  if (extracted.paths.length > observedPaths.length || usableObservedPaths.length !== observedPaths.length) {
    input.state.toolObservationsTruncated = true;
    input.state.requiresReview = true;
  }
  const targetCoverage = extracted.untargetedWrite || boundedInput.identitiesUnavailable
    || usableObservedPaths.length < extracted.paths.length ? { incompleteTargets: true as const } : {};
  const childAgentId = evidenceChildAgentId(input.childAgentId);
  const child = childAgentId === undefined ? {} : { childAgentId };
  const candidatePaths = unique(observedPaths.map(({ path }) => truncate(redactSensitiveText(path), MAX_OBSERVED_PATH_LENGTH)));
  const event: EvidenceEvent = identityOnly
    ? {
        ...uncapturedToolResultEvidence(input.toolName, input.adapter, input.observationId, input.isError),
        ...child,
        sequence: input.state.nextSequence++,
      }
    : {
        sequence: input.state.nextSequence++,
        phase: input.stage === "start" ? "tool_call" : "tool_result",
        toolName: truncate(redactSensitiveText(input.toolName || "unknown"), 200),
        adapter: truncate(redactSensitiveText(input.adapter), 100),
        ...(input.observationId ? { observationId: evidenceChildAgentId(input.observationId) } : {}),
        ...child,
        summary: input.stage === "start"
          ? summarizeToolInput(input.toolName, compactObservedInput(displayInput, boundedInput.input), boundedInput.hasGenericData)
          : input.toolName === "SubtasksSend" && input.adapter === "pi-model" && isRecord(compactResult)
            && typeof compactResult.submittedMessage === "string"
            ? "Outgoing message (see result; not proof of receipt)"
            : summarizeToolResult(compactResult, input.isError),
        detail: input.stage === "start"
          ? inputDetail
          : detailedToolResult(redactedResult),
        candidatePaths,
        riskSignals: unique([...extracted.riskSignals, ...signals]),
        ...(input.stage === "end" ? { isError: input.isError } : {}),
      };
  if (isWriteObservation(event)) {
    input.state.requiresReview = true;
    const revision = input.state.externalObservationRevision ?? 0;
    if (revision < MAX_EXTERNAL_OBSERVATION_REVISION) input.state.externalObservationRevision = revision + 1;
    else input.state.toolObservationsTruncated = true;
  }
  input.state.events.push(event);

  for (const candidate of usableObservedPaths) {
    const expanded = expandHomePath(candidate.path);
    const absolutePath = isAbsolute(expanded) ? resolve(expanded) : resolve(input.cwd, expanded);
    if (!isObservablePathAddress(candidate.path) || !isObservablePathAddress(absolutePath)) {
      input.state.toolObservationsTruncated = true;
      input.state.requiresReview = true;
      recordToolEventObservability(input.state, input.adapter, {
        mode: "structured",
        description: "Observed path after-state unavailable: a redacted, truncated, or marker-bearing address cannot identify the original file. No substitute address was read.",
      });
      continue;
    }
    const rootRelative = relativeByFullName(root, absolutePath);
    const isOutside = !isWithinRoot(rootRelative) || rootRelative === "";

    const key = absolutePath;
    const existing = input.state.candidates.get(key);
    if (!existing && [...input.state.candidates.values()].filter((candidatePath) => candidatePath.toolObserved || candidatePath.externalSideEffect).length >= MAX_OBSERVED_CANDIDATES) {
      input.state.toolObservationsTruncated = true;
      input.state.requiresReview = true;
      continue;
    }
    const evidence = existing ?? {
      path: candidate.path,
      absolutePath,
      sources: [],
      toolObserved: true as const,
      prestateUnverified: true as const,
      ...(isOutside ? { externalSideEffect: true as const } : {}),
      exchangeBaselines: new Map<number, { snapshot?: FileSnapshot; error?: string }>(),
    };
    evidence.toolObserved = true;
    if (isOutside) evidence.externalSideEffect = true;
    const source = truncate(redactSensitiveText(candidate.source), 300);
    if (!evidence.sources.includes(source) && evidence.sources.length < MAX_CANDIDATE_SOURCES) evidence.sources.push(source);
    else if (!evidence.sources.includes(source)) input.state.toolObservationsTruncated = true;
    input.state.candidates.set(key, evidence);
  }
  // Original usable spellings are returned transiently for eligibility
  // classification. They are never persisted or displayed by this path; the
  // retained event keeps its redacted/truncated display projection.
  return { event, observedPaths: unique(usableObservedPaths.map(({ path }) => path)), ...targetCoverage };
}

/**
 * #1222: the one snapshot read for a path a tool named. Content outside `cwd` is
 * retained, like content inside it, but redacted here, before it can reach a
 * diff, an artifact, or saved session state. Hashes still cover the real bytes.
 */
export async function createToolPathSnapshot(cwd: string, path: string, options: SnapshotOptions): Promise<FileSnapshot> {
  return redactOutsideSnapshot(await createPathSnapshot(cwd, path, { ...options, captureOutsideWorkspaceContent: true }), cwd);
}

/** Give a snapshot read against another root spelling the same retained text as {@link createToolPathSnapshot}. */
export function redactOutsideSnapshot(snapshot: FileSnapshot, cwd: string): FileSnapshot {
  return isOutsidePath(snapshot.absolutePath, resolve(cwd)) ? redactSnapshotText(snapshot) : snapshot;
}

/** Redact a retained copy only; identity, size, and hash stay those of the file. */
export function redactSnapshotText(snapshot: FileSnapshot): FileSnapshot {
  return {
    ...snapshot,
    ...(snapshot.content !== undefined ? { content: redactSensitiveText(snapshot.content) } : {}),
    ...(snapshot.linkTarget !== undefined ? { linkTarget: redactSensitiveText(snapshot.linkTarget) } : {}),
  };
}

/** Compare retained tool-path snapshots. A change that redaction hides is disclosed, not shown as an empty diff. */
export function compareToolPathSnapshots(before: FileSnapshot, after: FileSnapshot): ChangedFile | null {
  const change = compareFileSnapshots(before, after);
  return change?.status === "modified" && before.sha256 !== after.sha256 && change.diffOmittedReason === undefined
    && change.oldContent !== undefined && change.oldContent === change.newContent
    ? { ...change, diffOmittedReason: "redacted_content_changed" } : change;
}

/** Capture exact candidate paths only after the executor turn; never infer a diff from this snapshot. */
export async function captureObservedToolPathAfterStates(
  state: EvidenceState,
  selectedRoot: string,
  snapshotOptions: SnapshotOptions,
): Promise<void> {
  let remainingBytes = snapshotOptions.maxSnapshotBytes;
  for (const evidence of state.candidates.values()) {
    if (!evidence.toolObserved && !evidence.externalSideEffect) continue;
    // Also fence restored observations: old retained marker strings are not
    // filesystem identities, even when a same-named decoy happens to exist.
    if (!isObservablePathAddress(evidence.path) || !isObservablePathAddress(evidence.absolutePath)) {
      evidence.afterError = "Observed path after-state unavailable: original address was not retained unchanged.";
      delete evidence.afterSnapshot;
      delete evidence.afterContentTruncated;
      state.toolObservationsTruncated = true;
      state.requiresReview = true;
      continue;
    }
    try {
      const raw = await createPathSnapshot(selectedRoot, evidence.absolutePath, {
        ...snapshotOptions,
        maxFileBytes: Math.min(snapshotOptions.maxFileBytes, Math.max(0, remainingBytes)),
        maxSnapshotBytes: Math.max(0, remainingBytes),
        captureOutsideWorkspaceContent: true,
      });
      const snapshot = redactSnapshotText(raw);
      let content = snapshot.content;
      const contentTruncated = content !== undefined && content.length > MAX_OBSERVED_CONTENT_CHARS;
      if (contentTruncated) content = truncate(content!, MAX_OBSERVED_CONTENT_CHARS);
      if (raw.content !== undefined) remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(raw.content, "utf8"));
      evidence.afterSnapshot = {
        ...snapshot,
        ...(snapshot.linkTarget !== undefined ? { linkTarget: truncate(snapshot.linkTarget, MAX_OBSERVED_CONTENT_CHARS) } : {}),
        ...(content !== undefined ? { content } : {}),
      };
      if (contentTruncated) evidence.afterContentTruncated = true;
      else delete evidence.afterContentTruncated;
      delete evidence.afterError;
    } catch (error) {
      evidence.afterError = truncate(redactSensitiveText(error instanceof Error ? error.message : String(error)), 500);
      delete evidence.afterSnapshot;
      delete evidence.afterContentTruncated;
    }
  }
}

export function recordAcceptedReviewerQuestion(
  state: EvidenceState,
  input: { question: string; acceptedAnswer: string; acceptedAt?: string },
): AcceptedReviewerQuestion {
  const entry: AcceptedReviewerQuestion = {
    sequence: state.acceptedReviewerQuestions.length + 1,
    question: truncate(input.question.trim(), 20_000),
    acceptedAnswer: truncate(input.acceptedAnswer.trim(), 20_000),
    acceptedAt: truncate(input.acceptedAt ?? new Date().toISOString(), 100),
  };
  state.acceptedReviewerQuestions.push(entry);
  return entry;
}

export async function recordToolCallEvidence(input: {
  state: EvidenceState;
  cwd: string;
  toolName: string;
  toolInput?: Record<string, unknown>;
  snapshotOptions: SnapshotOptions;
  exchangeSequence?: number;
  observationId?: string;
  onRecorded?: (sequence: number) => void;
}): Promise<void> {
  input = redactSessionEvidence(input);
  const extracted = extractCandidatePaths(input.toolName, input.toolInput);
  const candidatePaths: string[] = [];

  for (const candidate of extracted.paths) {
    candidatePaths.push(candidate.path);
    await addCandidate(
      input.state,
      input.cwd,
      candidate.path,
      candidate.source,
      input.snapshotOptions,
      input.exchangeSequence,
    );
  }

  const displayInput = omitEvidenceMedia(input.toolInput) as Record<string, unknown> | undefined;
  const sequence = input.state.nextSequence++;
  input.state.events.push({
    sequence,
    exchangeSequence: input.exchangeSequence,
    ...(input.observationId ? { observationId: evidenceChildAgentId(input.observationId) } : {}),
    phase: "tool_call",
    toolName: input.toolName || "unknown",
    summary: summarizeToolInput(input.toolName, displayInput),
    detail: detailedToolInput(input.toolName, displayInput),
    candidatePaths: unique(candidatePaths),
    riskSignals: extracted.riskSignals,
  });
  input.onRecorded?.(sequence);
}

export function recordToolResultEvidence(input: {
  state: EvidenceState;
  toolName: string;
  toolInput?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  observationId?: string;
  exchangeSequence?: number;
}): void {
  input = redactSessionEvidence(input);
  // #1020: a SessionSend completion is evidence only as a closed outcome or a
  // fixed marker: never the raw result event (which carries the call input),
  // free-form text, or a diagnostic. The error flag is kept as reported.
  if (isSessionSendToolName(input.toolName)) {
    input = { ...input, result: sessionSendEvidenceOutcome(input.result, input.isError) };
  }
  const result = toolResultForDisplay(input.toolName, input.result);
  const extracted = extractCandidatePaths(input.toolName, input.toolInput);
  input.state.events.push({
    sequence: input.state.nextSequence++,
    exchangeSequence: input.exchangeSequence,
    ...(input.observationId ? { observationId: evidenceChildAgentId(input.observationId) } : {}),
    phase: "tool_result",
    toolName: input.toolName || "unknown",
    summary: summarizeToolResult(result, input.isError),
    detail: detailedToolResult(result),
    candidatePaths: unique(extracted.paths.map((candidate) => candidate.path)),
    riskSignals: input.isError ? [...extracted.riskSignals, "tool_result_error"] : extracted.riskSignals,
    isError: input.isError,
  });
}

/** Format one native observation without recording it or opening any file.
 * Pass plain JSON decoded from a transport with a hard pre-decode size cap
 * (for example BoundedJsonlDecoder), not an unchecked provider envelope or
 * encoded transport. Collectors must reject oversized frames before parsing
 * or materializing structured payloads. The display cap cannot bound JS own-key
 * enumeration of an already-materialized object. Only the selected stage and
 * the branch Pi would display are inspected. Metadata (including the
 * observation ID) is display text, not an exact correlation key. `incomplete`
 * reports ingress omissions and clipping of metadata or detail, not ordinary
 * summary shortening, redaction, or field selection by the Pi formatters.
 * Collectors track missing phases separately. Native evidence has the same
 * pattern-based redaction limits as Pi; it is not a secret scanner.
 */
export function projectObservedToolEvidence(input: {
  stage: "start" | "end";
  toolName: string;
  adapter: string;
  observationId?: string;
  toolInput?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
}): { event: Omit<EvidenceEvent, "sequence" | "exchangeSequence">; incomplete: boolean } {
  input = redactSessionEvidence(input);
  const isStart = input.stage === "start";
  const budget: NativeEvidenceBudget = {
    nodes: 1000,
    chars: isStart ? MAX_NATIVE_INPUT_CHARS : MAX_NATIVE_RESULT_CHARS,
    detailLimit: isStart ? MAX_OBSERVED_CONTENT_CHARS : MAX_TOOL_EVIDENCE_RESULT_CHARS,
    incomplete: false,
  };
  // Classify start arguments from a bounded source name, never the label
  // that will later be redacted or clipped for display.
  const rawToolName = input.toolName;
  const sourceToolName = isStart && typeof rawToolName === "string" && rawToolName.length <= 500
    ? rawToolName.trim().toLocaleLowerCase("en-US") : undefined;
  const inputToolName = sourceToolName && isNativeEvidenceText(sourceToolName) && !/[\t\r\n]/.test(sourceToolName)
    ? sourceToolName : undefined;
  if (isStart && inputToolName === undefined) budget.incomplete = true;
  const metadata = (value: unknown, limit: number): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length > 500 || /[\t\r\n]/.test(value) || !isNativeEvidenceText(value)) {
      budget.incomplete = true;
      return undefined;
    }
    return limitNativeEvidenceText(redactSensitiveText(value), limit, budget);
  };
  const payload = isStart ? input.toolInput : input.result;
  const [selected, includeAllFields] = payload === undefined ? [undefined, false] as const
    : isStart ? inputToolName === undefined ? [omitNativeEvidence(budget), false] as const : selectNativeToolInput(payload, budget, inputToolName)
    : [selectNativeToolResult(payload, budget, typeof rawToolName === "string" && rawToolName.length <= 500
      && COMMAND_OUTPUT_TOOLS.has(normalizedToolName(rawToolName))), false] as const;
  const value = omitEvidenceMedia(selected);
  const isError = !isStart && input.isError === true;
  const args = isRecord(value) && !Array.isArray(value) ? value : undefined;
  const omittedInput = isStart && value === EVIDENCE_VALUE_OMISSION_MARKER;
  // The summary is a preview of the detail, so only detail clipping can
  // lose content here. Any ingress omissions are already marked above.
  const summary = omittedInput ? EVIDENCE_VALUE_OMISSION_MARKER
    : isStart ? summarizeToolInput(inputToolName ?? "", args, includeAllFields)
    // Missing native results have no JSON representation for Pi to summarize.
    : value === undefined ? toolResultPrefix(isError) : summarizeToolResult(value, isError);
  const markDetailClipped = () => { budget.incomplete = true; };
  const detail = omittedInput ? EVIDENCE_VALUE_OMISSION_MARKER
    : isStart ? detailedToolInput(inputToolName ?? "", args, includeAllFields, markDetailClipped)
    : detailedToolResult(value, markDetailClipped);
  const toolName = metadata(rawToolName, 200) || "unknown";
  const adapter = metadata(input.adapter, 100);
  const observationId = metadata(input.observationId, 200);
  // Project only already-selected, bounded identities. These names are
  // evidence of an operation, not permission to read a native target.
  const observed = isStart && !budget.incomplete ? extractCandidatePaths(inputToolName ?? "", args) : undefined;
  // Never recover a spelling from inside a redacted command or an omitted
  // field. Only expose a target already present in the retained detail.
  // Decoding literal shell quoting (e.g. PowerShell's doubled apostrophe)
  // can change a path's spelling. Require the entire command in that case.
  const literalCommand = args && commandText(args);
  const commandVisible = !!literalCommand && SHELL_TOOLS.has(normalizedToolName(inputToolName ?? ""))
    && (includeAllFields ? detail?.includes(JSON.stringify(literalCommand)) : detail === literalCommand);
  const paths = observed?.paths.map(({ path }) => redactSensitiveText(path)).filter(path =>
    commandVisible || detail?.includes(includeAllFields ? JSON.stringify(path) : path)) ?? [];
  if (paths.length > MAX_OBSERVED_PATHS_PER_EVENT || paths.some(path => path.length > MAX_OBSERVED_PATH_LENGTH)) {
    budget.incomplete = true;
  }
  const event: Omit<EvidenceEvent, "sequence" | "exchangeSequence"> = {
    phase: isStart ? "tool_call" : "tool_result",
    toolName,
    ...(adapter !== undefined ? { adapter } : {}),
    ...(observationId !== undefined ? { observationId } : {}),
    summary,
    ...(detail !== undefined ? { detail } : {}),
    candidatePaths: unique(paths.slice(0, MAX_OBSERVED_PATHS_PER_EVENT).map(path => truncate(path, MAX_OBSERVED_PATH_LENGTH))),
    riskSignals: isStart ? observed?.riskSignals ?? [] : resultSignals(input.adapter, value, input.isError),
    ...(!isStart && typeof input.isError === "boolean" ? { isError: input.isError } : {}),
  };
  return { event, incomplete: budget.incomplete };
}

export async function collectEvidenceChanges(
  state: EvidenceState,
  cwd: string,
  snapshotOptions: SnapshotOptions,
  exchangeSequence?: number,
): Promise<ChangedFile[]> {
  const changes: ChangedFile[] = [];
  for (const candidate of state.candidates.values()) {
    const baseline = exchangeSequence === undefined
      ? candidate.baseline
      : candidate.exchangeBaselines.get(exchangeSequence)?.snapshot;
    if (!baseline) {
      continue;
    }
    const after = await createToolPathSnapshot(cwd, candidate.absolutePath, snapshotOptions).catch(() => undefined);
    if (!after) {
      continue;
    }
    // State saved by an earlier version can hold an unredacted outside link target.
    const change = compareToolPathSnapshots(baseline.linkTarget === undefined ? baseline : redactOutsideSnapshot(baseline, cwd), after);
    if (change) {
      changes.push(change);
    }
  }
  return changes;
}

export function buildEvidenceBundle(
  state: EvidenceState,
  changedCandidatePaths: string[],
  focus?: { events?: EvidenceEvent[]; finalAssistantSummaries?: string[] },
  pathRoots?: EvidencePathRoots,
): EvidenceBundle {
  const candidates = [...state.candidates.values()].map((candidate) => {
    const path = evidenceCandidatePath(candidate, pathRoots);
    // An outside file nothing changed (a refused or no-op write) is named, not
    // copied: only an observed change needs its earlier content.
    const unchangedOutside = candidate.baseline?.content !== undefined && isAbsolute(candidate.baseline.relativePath)
      && !changedCandidatePaths.includes(candidate.baseline.relativePath);
    const baseline = unchangedOutside
      ? { ...candidate.baseline!, content: undefined, omittedReason: "outside_workspace" as const } : candidate.baseline;
    const baselineSnapshot = baseline && path !== candidate.path ? { ...baseline, relativePath: path } : baseline;
    return {
      path: candidate.externalSideEffect ? redactSensitiveText(path) : path,
      absolutePath: candidate.externalSideEffect ? redactSensitiveText(candidate.absolutePath) : candidate.absolutePath,
      sources: candidate.sources,
      baseline: candidate.prestateUnverified
        ? "unverified" as const
        : candidate.baselineError
        ? "error" as const
        : candidate.baseline?.exists
          ? candidate.baseline.omittedReason === "unreadable"
            ? "unreadable" as const
            : "captured" as const
          : candidate.baseline?.omittedReason === "unreadable"
            ? "unreadable" as const
            : "missing" as const,
      baselineSnapshot,
      ...(candidate.toolObserved ? { toolObserved: true as const } : {}),
      ...(candidate.externalSideEffect ? { externalSideEffect: true as const } : {}),
      ...(candidate.afterSnapshot ? {
        afterSnapshot: {
          ...candidate.afterSnapshot,
          absolutePath: redactSensitiveText(candidate.absolutePath),
          relativePath: redactSensitiveText(path),
          ...(candidate.afterSnapshot.content !== undefined ? { content: redactSensitiveText(candidate.afterSnapshot.content) } : {}),
          ...(candidate.afterSnapshot.linkTarget !== undefined ? { linkTarget: redactSensitiveText(candidate.afterSnapshot.linkTarget) } : {}),
        },
      } : {}),
      ...(candidate.afterContentTruncated ? { afterContentTruncated: true as const } : {}),
      ...(candidate.afterError ? { afterError: redactSensitiveText(candidate.afterError) } : {}),
    };
  });

  return {
    events: normalizeEvidenceEventPaths(focus?.events ?? state.events, pathRoots),
    candidates,
    finalAssistantSummaries: focus?.finalAssistantSummaries ?? state.finalAssistantSummaries,
    acceptedReviewerQuestions: state.acceptedReviewerQuestions,
    toolObservabilityNotes: [...(state.toolObservabilityNotes ?? [])],
    toolObservationsTruncated: state.toolObservationsTruncated === true,
    reviewEvidenceNotes: [...(state.reviewEvidenceNotes ?? [])],
    reviewEvidenceNotesTruncated: state.reviewEvidenceNotesTruncated === true,
    toolObservationRevision: state.toolObservationRevision ?? 0,
    requiresReview: state.requiresReview === true,
    changedCandidatePaths,
  };
}

export function normalizeEvidenceEventPaths(events: readonly EvidenceEvent[], roots?: EvidencePathRoots): EvidenceEvent[] {
  if (!roots) return events.map((event) => ({ ...event, candidatePaths: [...event.candidatePaths] }));
  return events.map((event) => ({
    ...event,
    candidatePaths: event.candidatePaths.map((path) => evidenceEventPath(path, roots)),
  }));
}

function evidenceEventPath(path: string, roots: EvidencePathRoots): string {
  const expanded = expandHomePath(path);
  const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(roots.selectedCwd, expanded);
  return workspaceRelativePath(absolute, roots.workspaceRoot) ?? path;
}

function evidenceCandidatePath(
  candidate: EvidenceCandidate,
  roots?: EvidencePathRoots,
): string {
  if (!roots) return candidate.path;
  if (candidate.externalSideEffect) return redactSensitiveText(candidate.absolutePath);
  return workspaceRelativePath(resolve(candidate.absolutePath), roots.workspaceRoot) ?? candidate.path;
}

function workspaceRelativePath(absolute: string, workspaceRoot: string): string | undefined {
  const workspaceRelative = relativeByFullName(workspaceRoot, absolute);
  return isWithinRoot(workspaceRelative) && workspaceRelative !== ""
    ? workspaceRelative.split(sep).join("/")
    : undefined;
}

function isWithinRoot(path: string): boolean {
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function isOutsidePath(path: string, root: string): boolean {
  const relativePath = relativeByFullName(root, path);
  return relativePath === "" || !isWithinRoot(relativePath);
}

export function rememberFinalAssistantSummary(state: EvidenceState, args: unknown[]): void {
  const summary = extractFinalAssistantText(args);
  rememberFinalAssistantSummaryText(state, summary);
}

/** Record a final response already extracted by an executor adapter. */
export function rememberFinalAssistantSummaryText(state: EvidenceState, summary: string): void {
  const normalized = summary.trim();
  if (!normalized) return;
  state.finalAssistantSummaries.push(truncate(redactSensitiveText(normalized), 4000));
}

export function extractCandidatePaths(
  toolName: string,
  input?: Record<string, unknown>,
): { paths: Array<{ path: string; source: string }>; riskSignals: string[]; untargetedWrite?: true } {
  const paths: Array<{ path: string; source: string }> = [];
  const riskSignals: string[] = [];
  if (!input) {
    return { paths, riskSignals };
  }

  const normalizedName = normalizedToolName(toolName);

  if (PATH_MUTATION_TOOLS.has(normalizedName) || normalizedName === "multiedit" || normalizedName === "notebookedit") {
    // Writing directly to /dev/null drops output. Other mutation tools keep
    // the device path as a candidate rather than assuming a discard write.
    const retain = (path: string): boolean => {
      if (normalizedName !== "write" || !discardOutput(path, process.platform === "win32")) return true;
      riskSignals.push("discard_output");
      return false;
    };
    for (const key of normalizedName === "notebookedit" ? ["notebook_path"] : ["path", "file_path", "filePath", "target", "dest", "destination"]) {
      const value = input[key];
      if (typeof value === "string" && value.trim() && retain(value.trim())) {
        paths.push({ path: value.trim(), source: `${toolName}:${key}` });
      }
    }

    for (const key of ["paths", "files"]) {
      const value = input[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string" && item.trim() && retain(item.trim())) {
            paths.push({ path: item.trim(), source: `${toolName}:${key}` });
          }
        }
      }
    }
  }

  if (normalizedName === APPLY_PATCH_TOOL) {
    // The canonical envelope carries every mutation target in its operation
    // headers; they are pre-captured as mutation candidates.
    const addCandidate = (value: string, source: string): void => {
      if (value) {
        paths.push({ path: value, source });
        riskSignals.push("apply_patch_mutation");
      }
    };
    if (typeof input.patch === "string") {
      // Best-effort header scan so review evidence stays accurate even when
      // the request later fails validation.
      for (const candidate of extractEnvelopeCandidatePaths(input.patch)) {
        addCandidate(candidate.path, `${toolName}:patch`);
      }
    }
  }

  let untargetedWrite = false;
  const command = commandText(input);
  if (command && SHELL_TOOLS.has(normalizedName)) {
    const findings = shellWrites(command, normalizedName === "powershell"
      || (normalizedName === "shellstart" && process.platform === "win32"));
    for (const finding of findings) {
      if (finding.target) paths.push({ path: finding.target, source: `${toolName}:command` });
      else untargetedWrite = true;
      riskSignals.push(finding.operation);
    }
  }

  return {
    paths: dedupePathSources(paths),
    riskSignals: unique(riskSignals),
    ...(untargetedWrite && paths.length ? { untargetedWrite: true as const } : {}),
  };
}

function normalizedToolName(toolName: string): string {
  return toolName.trim().toLowerCase();
}

async function addCandidate(
  state: EvidenceState,
  cwd: string,
  path: string,
  source: string,
  snapshotOptions: SnapshotOptions,
  exchangeSequence?: number,
): Promise<void> {
  // Resolve candidates with the tool's own home-expansion rule so a `~/...`
  // envelope path pre-captures the file ApplyPatch actually mutates.
  const expanded = expandHomePath(path);
  const absolutePath = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  const key = absolutePath;
  const existing = state.candidates.get(key);
  if (existing) {
    if (!existing.sources.includes(source)) {
      existing.sources.push(source);
    }
    await captureExchangeBaseline(existing, inputSnapshotArgs(cwd, absolutePath, snapshotOptions, exchangeSequence));
    return;
  }

  const candidate: EvidenceCandidate = {
    path,
    absolutePath,
    sources: [source],
    exchangeBaselines: new Map(),
  };
  try {
    candidate.baseline = await createToolPathSnapshot(cwd, absolutePath, snapshotOptions);
  } catch (error) {
    candidate.baselineError = error instanceof Error ? error.message : "snapshot_failed";
  }
  state.candidates.set(key, candidate);
  await captureExchangeBaseline(candidate, inputSnapshotArgs(cwd, absolutePath, snapshotOptions, exchangeSequence));
}

function inputSnapshotArgs(
  cwd: string,
  absolutePath: string,
  snapshotOptions: SnapshotOptions,
  exchangeSequence: number | undefined,
): { cwd: string; absolutePath: string; snapshotOptions: SnapshotOptions; exchangeSequence: number } | undefined {
  return exchangeSequence === undefined ? undefined : { cwd, absolutePath, snapshotOptions, exchangeSequence };
}

async function captureExchangeBaseline(
  candidate: EvidenceCandidate,
  input: { cwd: string; absolutePath: string; snapshotOptions: SnapshotOptions; exchangeSequence: number } | undefined,
): Promise<void> {
  if (!input || candidate.exchangeBaselines.has(input.exchangeSequence)) {
    return;
  }
  try {
    candidate.exchangeBaselines.set(input.exchangeSequence, {
      snapshot: await createToolPathSnapshot(input.cwd, input.absolutePath, input.snapshotOptions),
    });
  } catch (error) {
    candidate.exchangeBaselines.set(input.exchangeSequence, {
      error: error instanceof Error ? error.message : "snapshot_failed",
    });
  }
}

/** Findings, not evidence gaps or arbitrary tool labels, rearm review.
 * Direct mutation tools also establish the operation without a decoded target. */
export function isWriteObservation(event: Pick<EvidenceEvent, "toolName" | "candidatePaths" | "riskSignals" | "phase">): boolean {
  if (event.phase === "peer_message") return false;
  if (event.riskSignals.some(signal => signal.endsWith("extension_tool_effects_unclassified"))) return false;
  if (event.candidatePaths.length) return true;
  if (event.phase === "tool_call" && /^(write|edit|multiedit|notebookedit|applypatch)$/i.test(event.toolName)) {
    return !event.riskSignals.includes("discard_output");
  }
  return event.riskSignals.some(signal =>
    ["in_place_shell_edit", "find_delete", "git_output", "git_clean", "git_apply", "git_restore", "apply_patch_mutation",
      "shell_redirection", "shell_touch", "shell_mkdir", "shell_rm", "shell_mv", "shell_cp", "tee_write", "sort_output", "powershell_write"].includes(signal));
}

const TOOL_COMMAND_ALIASES = ["command", "cmd", "script", "chars"] as const;

function commandText(input: Record<string, unknown>): string {
  for (const key of TOOL_COMMAND_ALIASES) {
    const value = input[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return "";
}

const MAX_TOOL_EVIDENCE_SUMMARY_CHARS = 1000;
const MAX_TOOL_EVIDENCE_RESULT_CHARS = 50_000;

export function compactEvidenceText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function toolResultPrefix(isError: boolean | undefined): string {
  return isError ? "error: " : "";
}

function summarizeToolInput(toolName: string, input?: Record<string, unknown>, includeAllFields = false, onClip?: () => void): string {
  if (!input) {
    return "(no input captured)";
  }
  // Keep correspondence in its indexed detail, not a second copy of the
  // message in the digest. Native tool names can include an MCP prefix.
  if (typeof input.message === "string" && /^(?:mcp__.+__)?(?:SessionSend|SubtasksSend)$/i.test(toolName)) {
    return "Outgoing message (see input; not proof of receipt)";
  }
  const command = !includeAllFields && SHELL_TOOLS.has(normalizedToolName(toolName)) ? commandText(input) : "";
  if (command) {
    return truncate(compactEvidenceText(redactSensitiveText(command)), MAX_TOOL_EVIDENCE_SUMMARY_CHARS, onClip);
  }
  const compact = JSON.stringify(redactLargeValues(redactBrowserToolInput(toolName, input), onClip));
  return truncate(compact, MAX_TOOL_EVIDENCE_SUMMARY_CHARS, onClip);
}

function summarizeToolResult(result: unknown, isError: boolean | undefined, onClip?: () => void): string {
  const prefix = toolResultPrefix(isError);
  if (result === undefined) return uncapturedToolResultSummary(isError);
  if (typeof result === "string") {
    return prefix + truncate(compactEvidenceText(redactSensitiveText(result)), MAX_TOOL_EVIDENCE_SUMMARY_CHARS, onClip);
  }
  if (isRecord(result)) {
    const content = result.content;
    const text = Array.isArray(content) ? textFromContent(content) : "";
    if (text) {
      return prefix + truncate(compactEvidenceText(redactSensitiveText(text)), MAX_TOOL_EVIDENCE_SUMMARY_CHARS, onClip);
    }
  }
  return prefix + truncate(JSON.stringify(redactLargeValues(redactSensitiveValue(result), onClip)), MAX_TOOL_EVIDENCE_SUMMARY_CHARS, onClip);
}

/** The whole redacted input text, before any clipping. */
function redactedToolInput(toolName: string, input?: Record<string, unknown>, includeAllFields = false): string | undefined {
  if (!input) {
    return undefined;
  }
  const command = !includeAllFields && SHELL_TOOLS.has(normalizedToolName(toolName)) ? commandText(input) : "";
  return command ? redactSensitiveText(command) : JSON.stringify(redactBrowserToolInput(toolName, input), null, 2);
}

function detailedToolInput(toolName: string, input?: Record<string, unknown>, includeAllFields = false, onClip?: () => void): string | undefined {
  const text = redactedToolInput(toolName, input, includeAllFields);
  if (text === undefined || text.length <= MAX_OBSERVED_CONTENT_CHARS) return text;
  if (!includeAllFields && SHELL_TOOLS.has(normalizedToolName(toolName)) && input && commandText(input)) {
    return clipMiddle(text, MAX_OBSERVED_CONTENT_CHARS, onClip);
  }
  const bounded = boundedStructuredDetail(JSON.parse(text), MAX_OBSERVED_CONTENT_CHARS, onClip);
  return typeof bounded === "string" ? bounded : JSON.stringify(bounded, null, 2);
}

function detailedToolResult(result: unknown, onClip?: () => void): string | undefined {
  if (typeof result === "string") {
    return clipMiddle(redactSensitiveText(result), MAX_TOOL_EVIDENCE_RESULT_CHARS, onClip);
  }
  if (isRecord(result)) {
    const content = result.content;
    const text = Array.isArray(content) ? textFromContent(content) : "";
    if (text) {
      return clipMiddle(redactSensitiveText(text), MAX_TOOL_EVIDENCE_RESULT_CHARS, onClip);
    }
  }
  const bounded = boundedStructuredDetail(redactSensitiveValue(result), MAX_TOOL_EVIDENCE_RESULT_CHARS, onClip);
  return typeof bounded === "string" ? bounded : JSON.stringify(bounded, null, 2);
}

// Bound ingress before handing it to the same formatters as Pi. Redact
// over-limit strings before retaining either end.
const MAX_NATIVE_INPUT_CHARS = 40_000;
const MAX_NATIVE_RESULT_CHARS = 64_000;
const EVIDENCE_VALUE_OMISSION_MARKER = EVIDENCE_TEXT_TRUNCATION_MARKER.trimStart();

interface NativeEvidenceBudget {
  nodes: number;
  chars: number;
  detailLimit: number;
  incomplete: boolean;
}

function omitNativeEvidence(budget: NativeEvidenceBudget): string {
  budget.incomplete = true;
  return EVIDENCE_VALUE_OMISSION_MARKER;
}

function limitNativeEvidenceText(text: string, limit: number, budget: NativeEvidenceBudget): string {
  if (text.length <= limit) return text;
  budget.incomplete = true;
  return truncate(text, limit - EVIDENCE_TEXT_TRUNCATION_MARKER.length);
}

function isNativeEvidenceText(text: string): boolean {
  // Exclude control-bearing non-plain data, not ordinary multiline output.
  return !hasUnsupportedControls(text);
}

function isNativeJsonRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || types.isProxy(value) || Array.isArray(value)
    || ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function selectNativeToolInput(value: unknown, budget: NativeEvidenceBudget, toolName: string): [unknown, boolean] {
  if (!isNativeJsonRecord(value)) return [omitNativeEvidence(budget), false];
  // A third-party request can have a `command` field alongside its other
  // arguments. Only a shell call uses the command as its entire display.
  if (!SHELL_TOOLS.has(toolName)) return [boundNativeEvidenceValue(value, budget, 0), true];
  for (const key of TOOL_COMMAND_ALIASES) {
    const field = observedOwnData(value, key);
    if (field.unavailable) return [omitNativeEvidence(budget), false];
    if (typeof field.value !== "string") continue;
    // Pi stops at the first string, including an empty string. Do not let
    // ingress clipping select a different alias or reveal other arguments.
    if (!field.value) break;
    const command = boundNativeEvidenceValue(field.value, budget, 0);
    return [command === EVIDENCE_VALUE_OMISSION_MARKER ? command : { [key]: command }, false];
  }
  return [boundNativeEvidenceValue(value, budget, 0), true];
}

/** Bound access to wide JSON structures without building a list of every
 * array index. The range in the marker is one-based, like text omissions. */
export function* retainedPositions(length: number, limit: number): Generator<number | string> {
  for (let i = 0; i < length; i++) {
    if (length > limit && i === limit / 2) {
      const end = length - limit / 2;
      yield `[... truncated: entries ${i + 1}-${end} of ${length} omitted ...]`;
      i = end;
    }
    yield i;
  }
}

function selectNativeToolResult(value: unknown, budget: NativeEvidenceBudget, command: boolean): unknown {
  const output = (text: string) => command
    ? commandEvidenceText(text, "output", () => { budget.incomplete = true; }) : text;
  if (!isRecord(value)) return boundNativeEvidenceValue(typeof value === "string" ? output(value) : value, budget, 0);
  if (types.isProxy(value)) return omitNativeEvidence(budget);
  if (Array.isArray(value)) {
    // A decoded JSON array cannot supply Pi's named content field.
    return Object.hasOwn(value, "content") ? omitNativeEvidence(budget) : boundNativeEvidenceValue(value, budget, 0);
  }
  if (!isNativeJsonRecord(value)) return omitNativeEvidence(budget);
  const content = observedOwnData(value, "content");
  if (content.unavailable || types.isProxy(content.value)) return omitNativeEvidence(budget);
  if (!Array.isArray(content.value)) return boundNativeEvidenceValue(value, budget, 0, command);
  if (Object.getPrototypeOf(content.value) !== Array.prototype || Object.hasOwn(content.value, "map")) return omitNativeEvidence(budget);
  const blocks: Array<{ text: string }> = [];
  for (const index of retainedPositions(content.value.length, 20)) {
    if (typeof index === "string") {
      budget.incomplete = true;
      blocks.push({ text: index });
      continue;
    }
    const item = observedOwnData(content.value, String(index));
    if (item.unavailable) return omitNativeEvidence(budget);
    if (!isRecord(item.value)) continue;
    if (types.isProxy(item.value)) return omitNativeEvidence(budget);
    if (Array.isArray(item.value) && Object.getPrototypeOf(item.value) === Array.prototype
      && !Object.hasOwn(item.value, "text")) continue;
    if (!isNativeJsonRecord(item.value)) return omitNativeEvidence(budget);
    const field = observedOwnData(item.value, "text");
    if (field.unavailable) return omitNativeEvidence(budget);
    if (typeof field.value !== "string" || !field.value) continue;
    const text = output(field.value);
    if (!isNativeEvidenceText(text)) return omitNativeEvidence(budget);
    blocks.push({ text });
  }
  // The shared formatters join these exact, whole strings. They would never
  // read result siblings or non-text block fields on this branch.
  if (blocks.length) return boundNativeEvidenceValue(textFromContent(blocks), budget, 0);
  const projected = boundNativeEvidenceValue(value, budget, 0);
  // Do not turn an omitted non-text field into a new text block either.
  return isRecord(projected) && Array.isArray(projected.content) && textFromContent(projected.content)
    ? omitNativeEvidence(budget) : projected;
}

/** Copy bounded plain JSON without invoking getters, proxies or toJSON.
 * Object key enumeration itself is not streamable in JavaScript.
 */
function boundNativeEvidenceValue(value: unknown, budget: NativeEvidenceBudget, depth: number, command = false): unknown {
  if (budget.nodes-- <= 0) return omitNativeEvidence(budget);
  if (typeof value === "string") {
    if (!isNativeEvidenceText(value)) return omitNativeEvidence(budget);
    if (value.length > budget.chars) {
      if (budget.chars < 200) return omitNativeEvidence(budget);
      // A top-level command or text result is itself the whole display. A
      // second clip would count the first excerpt instead of the original.
      const room = depth === 0 ? Math.min(budget.chars, budget.detailLimit) : budget.chars;
      budget.incomplete = true;
      budget.chars = 0;
      return clipMiddle(redactSensitiveText(omitEvidenceMedia(value) as string), room);
    }
    budget.chars -= value.length;
    return value;
  }
  if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (!isRecord(value) || types.isProxy(value) || depth >= 5
    || ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return omitNativeEvidence(budget);
  const prototype = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype) return omitNativeEvidence(budget);
    if (value.length > 20) budget.incomplete = true;
    const retained: unknown[] = [];
    for (const index of retainedPositions(value.length, 20)) {
      if (typeof index === "string") { retained.push(index); continue; }
      if (budget.nodes <= 0) { retained.push(omitNativeEvidence(budget)); break; }
      retained.push(boundNativeEvidenceValue(observedOwnData(value, String(index)).value, budget, depth + 1));
    }
    return retained;
  }
  if (prototype !== Object.prototype && prototype !== null) return omitNativeEvidence(budget);
  const keys = Reflect.ownKeys(value);
  if (keys.length > 30) budget.incomplete = true;
  const retained: Record<string, unknown> = Object.create(null);
  for (const position of retainedPositions(keys.length, 30)) {
    if (typeof position === "string") { retained[EVIDENCE_VALUE_OMISSION_MARKER] = position; continue; }
    const key = keys[position];
    if (budget.nodes <= 0) { budget.incomplete = true; break; }
    if (typeof key !== "string" || key.length > 500 || key.length > budget.chars || !isNativeEvidenceText(key)) {
      budget.incomplete = true;
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable) continue;
    budget.chars -= key.length;
    if (!("value" in descriptor)) {
      retained[key] = omitNativeEvidence(budget);
      continue;
    }
    const child = command && commandStream(key) && typeof descriptor.value === "string"
      ? commandEvidenceText(descriptor.value, key, () => { budget.incomplete = true; }) : descriptor.value;
    retained[key] = boundNativeEvidenceValue(child, budget, depth + 1);
  }
  return retained;
}

/** Reserve room for failures and mutations even after a run of successful reads. */
function overviewEvents(events: EvidenceEvent[]): EvidenceEvent[] {
  if (events.length <= 16) return events;
  const selected = new Set(events.slice(-6));
  for (const choose of [(event: EvidenceEvent) => event.isError, isWriteObservation, () => true]) {
    for (let index = events.length - 1, added = 0; index >= 0 && selected.size < 16 && added < 5; index--) {
      const event = events[index]!;
      if (!selected.has(event) && choose(event)) { selected.add(event); added++; }
    }
  }
  return [...selected].sort((a, b) => a.sequence - b.sequence);
}

function childAgentLabel(event: Pick<EvidenceEvent, "childAgentId">): string {
  return event.childAgentId === undefined ? "" : ` child=${event.childAgentId}`;
}

export function renderAssistantSummaries(summaries: readonly string[]): string[] {
  if (!summaries.length) return [];
  return ["### Agent final summaries", "", ...summaries.flatMap((summary, index) => [
    `#### Summary ${index + 1}`, "", summary, "",
  ])];
}

export function renderEvidenceMarkdown(bundle: EvidenceBundle): string {
  const lines: string[] = ["## Session Evidence", ""];
  const reviewEvidenceNotes = bundle.reviewEvidenceNotes ?? [];
  const reviewEvidenceNotesTruncated = bundle.reviewEvidenceNotesTruncated === true;
  const toolObservationRevision = bundle.toolObservationRevision ?? 0;

  if (reviewEvidenceNotes.length > 0 || reviewEvidenceNotesTruncated) {
    lines.push("### Review evidence method and fallback notices");
    for (const note of reviewEvidenceNotes) lines.push(`- ${note}`);
    if (reviewEvidenceNotesTruncated) lines.push("- Earlier method/fallback notices were omitted at the bounded evidence limit.");
    lines.push("");
  }

  lines.push(...renderAssistantSummaries(bundle.finalAssistantSummaries));

  if (bundle.acceptedReviewerQuestions.length > 0) {
    lines.push("### Accepted reviewer questions and answers", "");
    for (const entry of bundle.acceptedReviewerQuestions) {
      lines.push(
        `#### Accepted reviewer answer ${entry.sequence}`,
        "",
        `Question: ${entry.question}`,
        "",
        entry.acceptedAnswer,
        "",
      );
    }
  }

  const precapturedCandidates = bundle.candidates.filter((candidate) => !candidate.externalSideEffect && !candidate.toolObserved);
  if (precapturedCandidates.length > 0) {
    lines.push("### Pre-captured candidate files");
    for (const candidate of precapturedCandidates) {
      lines.push(`- ${candidate.path} (${candidate.baseline}; ${candidate.sources.join(", ")})`);
    }
    lines.push("");
  }

  if (bundle.changedCandidatePaths.length > 0) {
    lines.push("### Evidence candidates changed");
    for (const path of bundle.changedCandidatePaths) {
      lines.push(`- ${path}`);
    }
    lines.push("");
  }

  if (bundle.toolObservabilityNotes.length > 0 || bundle.toolObservationsTruncated) {
    lines.push("### Executor tool-event observability limits");
    for (const note of bundle.toolObservabilityNotes) lines.push(`- ${note}`);
    if (bundle.toolObservationsTruncated) lines.push("- Some tool fields or file observations could not be retained; see the marked omissions and adapter notes.");
    lines.push("- These adapter stream observations are not pre-execution acknowledgements. Missing events do not prove that no external action occurred.", "");
  }
  if (toolObservationRevision === 0 && bundle.toolObservabilityNotes.length > 0) {
    lines.push(
      "### No structured mutation-path observations retained",
      "No mutation-path observations are available for this turn. This is not proof of no work or no side effects; executor summaries and task context are claims, not corroborating observations. Assess the available information normally, disclose this limit, and return the ordinary verdict and corrections. The evidence limitation alone is not a review block.",
      "",
    );
  }

  const observedInRootCandidates = bundle.candidates.filter((candidate) => candidate.toolObserved && !candidate.externalSideEffect);
  if (observedInRootCandidates.length > 0) {
    lines.push("### Tool-observed in-workspace candidates");
    lines.push("These in-workspace paths were named by structured executor tool events. Their prior state is unverified because parent stream delivery may race the child's mutation; bounded current after-turn observations are targeted snapshots, not diffs.");
    for (const candidate of observedInRootCandidates.slice(0, 8)) {
      lines.push(`- ${candidate.path} (prior state unverified; ${candidate.sources.join(", ")})`);
      if (candidate.afterSnapshot) {
        const after = candidate.afterSnapshot;
        lines.push(`  - Bounded current after-turn observation: ${after.exists ? `${after.entryType ?? "entry"}, ${after.size} byte(s), sha256=${after.sha256 ?? "unavailable"}` : "not present or not readable as a file"}${after.omittedReason ? `; content=${after.omittedReason}` : ""}.`);
        if (after.linkTarget !== undefined) lines.push(`  - Link target: ${after.linkTarget}`);
        if (after.content !== undefined) lines.push("  - Redacted after-content (not a diff):", "```text", clipMiddle(after.content, 320), "```");
        if (candidate.afterContentTruncated) lines.push("  - After-content preview truncated.");
      } else if (candidate.afterError) {
        lines.push(`  - After-turn observation unavailable: ${candidate.afterError}`);
      } else {
        lines.push("  - No after-turn snapshot was captured.");
      }
    }
    if (observedInRootCandidates.length > 8) lines.push(`- See artifacts/index.json for ${observedInRootCandidates.length - 8} more in-workspace file(s).`);
    lines.push("");
  }

  const externalCandidates = bundle.candidates.filter((candidate) => candidate.externalSideEffect);
  if (toolObservationRevision > 0) {
    lines.push(`Structured mutation-path observation revision: ${toolObservationRevision}. This tracks observed tool-event stages, not file-content identity, a diff, or proof of authorship.`, "");
  }

  if (externalCandidates.length > 0) {
    lines.push("### Tool-observed external side-effect candidates");
    lines.push("These paths are outside the selected workspace and are evidence of tool-observed side effects, not in-root delta entries. Their prior state is unverified because parent stream delivery may race the child's mutation; no exact diff is claimed.");
    for (const candidate of externalCandidates.slice(0, 8)) {
      lines.push(`- ${candidate.path} (prior state unverified; ${candidate.sources.join(", ")})`);
      if (candidate.afterSnapshot) {
        const after = candidate.afterSnapshot;
        lines.push(`  - Bounded current after-turn observation: ${after.exists ? `${after.entryType ?? "entry"}, ${after.size} byte(s), sha256=${after.sha256 ?? "unavailable"}` : "not present or not readable as a file"}${after.omittedReason ? `; content=${after.omittedReason}` : ""}.`);
        if (after.linkTarget !== undefined) lines.push(`  - Link target: ${after.linkTarget}`);
        if (after.content !== undefined) lines.push("  - Redacted after-content (not a diff):", "```text", clipMiddle(after.content, 320), "```");
        if (candidate.afterContentTruncated) lines.push("  - After-content preview truncated.");
      } else if (candidate.afterError) {
        lines.push(`  - After-turn observation unavailable: ${candidate.afterError}`);
      } else {
        lines.push("  - No after-turn snapshot was captured.");
      }
    }
    if (externalCandidates.length > 8) lines.push(`- See artifacts/index.json for ${externalCandidates.length - 8} more external file(s).`);
    lines.push("");
  }

  if (bundle.events.length > 0) {
    const events = overviewEvents(bundle.events);
    lines.push("### Tool event digest");
    if (events.length < bundle.events.length) {
      lines.push(`Showing ${events.length} of ${bundle.events.length} events. Inspect the tool history indexes for the rest.`);
    }
    for (const event of events) {
      const risks = event.riskSignals.length > 0 ? ` risks=${event.riskSignals.join(",")}` : "";
      const paths = event.candidatePaths.length > 0 ? ` paths=${event.candidatePaths.join(",")}` : "";
      const observationId = event.observationId ? ` id=${event.observationId}` : "";
      const label = `${event.adapter ? `${event.adapter}/` : ""}${event.toolName}${observationId}${childAgentLabel(event)}${toolOutcomeLabel(event)}`;
      lines.push(`- #${event.sequence} ${event.phase} ${label}${truncate(paths + risks, 240)}: ${truncate(event.summary, 320)}`);
    }
    const uncaptured = new Map<string, string>();
    let uncapturedChild = false;
    for (const event of events) {
      if (!isUncapturedToolEvidence(event)) continue;
      uncapturedChild ||= event.childAgentId !== undefined;
      const key = `${event.toolName}\u0000${event.childAgentId ?? ""}\u0000${event.observationId ?? `#${event.sequence}`}`;
      uncaptured.set(key, `${event.toolName}${event.observationId ? ` id=${event.observationId}` : ""}${childAgentLabel(event)}: outcome ${toolOutcome(event.isError)}`);
    }
    if (uncaptured.size > 0) {
      lines.push(
        "",
        "### Uncaptured tool payloads",
        `${uncapturedChild ? "Calls marked child= were made by that native child agent; the others by the root agent. These" : "These root"} tool calls ran and were observed by tool name, call id, and outcome, but their input or result payload was not captured (marked \"payload not captured\" in the digest above). A named but uncaptured call is a claim to corroborate, not missing work: for an orchestration call (for example a Subtasks* or SessionSpawn call), check the durable state or later observations you are shown, such as an inspection result or a read of execution state, before concluding the step did or did not happen. Its recorded outcome shows only whether the call itself reported success or failure, not what it changed. An outcome that was not reported is neither.`,
      );
      for (const entry of [...uncaptured.values()].slice(0, 50)) lines.push(`- ${entry}`);
      if (uncaptured.size > 50) lines.push(`- ... ${uncaptured.size - 50} more uncaptured call(s) in the digest above.`);
    }
  }

  return lines.join("\n");
}

function extractFinalAssistantText(args: unknown[]): string {
  for (const arg of args) {
    if (!isRecord(arg) || !Array.isArray(arg.messages)) {
      continue;
    }
    for (const message of [...arg.messages].reverse()) {
      if (!isRecord(message) || message.role !== "assistant") {
        continue;
      }
      const text = textFromContent(message.content);
      if (text.trim()) {
        return text.trim();
      }
    }
  }
  return "";
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((item) => isRecord(item) && typeof item.text === "string" ? item.text : "")
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function redactLargeValues(value: unknown, onClip?: () => void): unknown {
  if (typeof value === "string") {
    return truncate(value, 500, onClip);
  }
  if (Array.isArray(value)) {
    if (value.length > 20) onClip?.();
    return value.slice(0, 20).map((item) => redactLargeValues(item, onClip));
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    const entries = Object.entries(value);
    if (entries.length > 30) onClip?.();
    for (const [key, item] of entries.slice(0, 30)) {
      result[key] = redactLargeValues(item, onClip);
    }
    return result;
  }
  return value;
}

const OBSERVED_PATH_KEYS = ["path", "file_path", "filePath", "target", "dest", "destination", "notebook_path"] as const;
const CLAUDE_MEDIA_BYTE_KEYS = ["base64", "blob", "bytes", "buffer", "imageBytes", "contentBytes"];

/** Claude SDK and hosted MCP use byte-named fields for both payloads and
 * numeric sizes. A size must not suppress this record's text or descendants. */
export function claudeBytePayload(key: string, value: unknown): boolean {
  const normalized = key.toLowerCase();
  return (typeof value === "string" || isRecord(value))
    && CLAUDE_MEDIA_BYTE_KEYS.some(name => name.toLowerCase() === normalized);
}

function claudeMediaMime(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const mime = value.toLowerCase();
  return /^(image|audio|video)(?:\/|$)/u.test(mime)
    || /^(application\/(pdf|octet-stream)|pdf)(?:;|$)/u.test(mime);
}

export function claudeMediaRecord(value: Record<string, unknown>): boolean {
  const type = Object.getOwnPropertyDescriptor(value, "type")?.value;
  if (typeof type === "string" && /^(image|audio|video|document|pdf)$/iu.test(type)) return true;
  if (["mimeType", "mime_type", "mediaType", "media_type"].some((key) =>
    claudeMediaMime(Object.getOwnPropertyDescriptor(value, key)?.value))) return true;
  return CLAUDE_MEDIA_BYTE_KEYS.some(key => claudeBytePayload(key, Object.getOwnPropertyDescriptor(value, key)?.value));
}

function commandStream(key: string): boolean {
  return key === "stdout" || key === "stderr" || key === "output";
}

function toolResultForDisplay(toolName: string, result: unknown): unknown {
  return omitEvidenceMedia(result, false, 0, COMMAND_OUTPUT_TOOLS.has(normalizedToolName(toolName)) ? "output" : undefined);
}

const MEDIA_TYPE = /^(?:(?:(?:input|output)_?)?(?:image|audio|video)\b|base64$|Buffer$)/i;
const MEDIA_BYTE_KEYS = new Set(["data", "blob", "base64", "bytes", "buffer"]);

/**
 * Copy a tool payload without image or other media bytes, for any evidence
 * recorder. Paths, URLs, media types, text, and failure details stay. Accessors
 * are never read.
 */
export function omitEvidenceMedia(value: unknown, insideMedia = false, depth = 0, stream?: string): unknown {
  if (typeof value === "string") return omitInlineMedia(stream ? readableCommandText(value, stream) : value);
  if (!isRecord(value)) return value;
  if (depth >= 32 || types.isProxy(value)) return EVIDENCE_VALUE_OMISSION_MARKER;
  if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return OMITTED_MEDIA_BYTES;
  const read = (key: string): unknown => {
    const field = observedOwnData(value, key);
    return field.unavailable ? EVIDENCE_VALUE_OMISSION_MARKER : field.value;
  };
  if (Array.isArray(value)) return Array.from({ length: value.length }, (_, index) => omitEvidenceMedia(read(String(index)), insideMedia, depth + 1, stream));
  const media = insideMedia || ["type", "mimeType", "mime_type", "mediaType", "media_type"].some((key) => {
    const type = read(key);
    return typeof type === "string" && MEDIA_TYPE.test(type);
  });
  return Object.fromEntries(Object.keys(value).map((key) => {
    const field = read(key);
    const bytes = (media && MEDIA_BYTE_KEYS.has(key)) || /^(?:b64_json|image_?(?:bytes|base64))$/i.test(key);
    // Only follow known result streams and content[].text, not arbitrary metadata.
    const childStream = !stream ? undefined : depth === 0 && commandStream(key) ? key
      : key === "text" || key === "content" ? "output" : undefined;
    return [key, bytes && field != null ? OMITTED_MEDIA_BYTES : omitEvidenceMedia(field, media, depth + 1, childStream)];
  }));
}

/**
 * Keep the start and end of already redacted text and name the range left out.
 * The result is shorter than `limit`, so redacting it again on save cannot push
 * its end past the same limit.
 */
export function clipMiddle(text: string, limit: number, onClip?: () => void): string {
  if (text.length <= limit) return text;
  onClip?.();
  const marker = (from: number, to: number) => `\n[... truncated: characters ${from}-${to} of ${text.length} omitted ...]\n`;
  const kept = Math.max(0, limit - marker(text.length, text.length).length - 20);
  let head = Math.ceil(kept / 2);
  let end = text.length - Math.floor(kept / 2);
  if (/[\uD800-\uDBFF]/.test(text[head - 1] ?? "")) head--;
  if (/[\uDC00-\uDFFF]/.test(text[end] ?? "")) end++;
  return text.slice(0, head) + marker(head + 1, end) + text.slice(end);
}

/**
 * The detail of an already redacted result: all of it when it fits the budget.
 * Otherwise long text and long lists keep their start and end and name the range
 * left out. Every value first gets a short share, then long text grows into the
 * remaining room, so one long log cannot push out an exit code or another file.
 */
export function boundedStructuredDetail(redacted: unknown, limit: number, onClip?: () => void): unknown {
  const encode = (value: unknown) => JSON.stringify(value, null, 2) ?? "";
  if (encode(redacted).length <= limit) return redacted;
  onClip?.();

  let room = 0;
  let textShare = 500;
  const short = (value: unknown, depth: number): unknown => {
    const saved = room;
    room = 0;
    const shown = render(value, depth);
    room = saved;
    return shown;
  };
  /** Choose entries from both ends: a fixed share, then more while they fit. */
  const select = <T>(entries: T[], share: number, depth: number): { head: T[]; tail: T[]; omitted?: string } => {
    // Ingress can supply a full share plus an original-range marker in
    // the middle. Keep that extra slot without parsing provider text.
    if (entries.length <= share + 1) return { head: entries, tail: [] };
    let head = share / 2;
    let end = entries.length - share / 2;
    for (let fromEnd = true; head < end; fromEnd = !fromEnd) {
      const lines = encode(short(entries[fromEnd ? end - 1 : head], depth + 1)).split("\n");
      const cost = lines.reduce((total, line) => total + line.length + 2 * depth + 4, 0);
      if (cost > room) break;
      room -= cost;
      if (fromEnd) end -= 1;
      else head += 1;
    }
    return {
      head: entries.slice(0, head), tail: entries.slice(end),
      ...(head < end ? { omitted: `${head + 1}-${end} of ${entries.length} omitted` } : {}),
    };
  };
  const render = (value: unknown, depth = 0): unknown => {
    if (typeof value === "string") {
      if (value.length <= textShare) return value;
      const available = room + encode(clipMiddle(value, textShare)).length;
      let shown = value;
      // Escapes make the encoded text longer, so shrink in proportion until it fits.
      for (let kept = value.length, size = encode(shown).length; size > available; size = encode(shown).length) {
        kept = Math.max(textShare, Math.min(kept - 1, Math.floor(kept * available / size)));
        shown = clipMiddle(value, kept);
      }
      room = available - encode(shown).length;
      return shown;
    }
    if (Array.isArray(value)) {
      const { head, tail, omitted } = select(value, 20, depth);
      return [
        ...head.map((item) => render(item, depth + 1)),
        ...(omitted ? [`[... truncated: items ${omitted} ...]`] : []),
        ...tail.map((item) => render(item, depth + 1)),
      ];
    }
    if (isRecord(value)) {
      const { head, tail, omitted } = select(Object.entries(value), 30, depth);
      const entry = ([key, item]: [string, unknown]): [string, unknown] => [key, render(item, depth + 1)];
      return Object.fromEntries([
        ...head.map(entry),
        ...(omitted ? [[EVIDENCE_VALUE_OMISSION_MARKER, `fields ${omitted}`] as [string, unknown]] : []),
        ...tail.map(entry),
      ]);
    }
    return value;
  };
  // Shrink individual strings before cutting through a collection's gap.
  // Recompute from the redacted source, not a previously clipped excerpt.
  // Escaped strings can cost several times their original character count.
  let minimum = encode(short(redacted, 0)).length;
  while (minimum > limit && textShare > 100) {
    textShare = Math.max(100, Math.floor(textShare / 2));
    minimum = encode(short(redacted, 0)).length;
  }
  room = Math.max(0, limit - 1000 - minimum);
  const shown = render(redacted);
  const encoded = encode(shown);
  return encoded.length <= limit ? shown : clipMiddle(encoded, limit);
}

/** The digest preview of retained input: long generic text is named as omitted, never shown in part. */
function compactObservedInput(
  input: Record<string, unknown> | undefined, identities: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const compact = (value: unknown): unknown => {
    if (typeof value === "string") return value.length <= 500 ? value : EVIDENCE_VALUE_OMISSION_MARKER;
    if (Array.isArray(value)) return value.map(compact);
    return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compact(item)])) : value;
  };
  return input && Object.fromEntries(Object.entries(input).map(([key, value]) =>
    [key, identities && Object.hasOwn(identities, key) ? value : compact(value)]));
}

function boundObservedInput(input: Record<string, unknown> | undefined): {
  input?: Record<string, unknown>;
  displayInput?: Record<string, unknown>;
  identitiesUnavailable: boolean;
  incomplete: boolean;
  hasGenericData: boolean;
} {
  if (!input) return { identitiesUnavailable: false, incomplete: false, hasGenericData: false };
  // Both projections are transient. Only redacted event text and the existing
  // candidate map persist; generic data never feeds filesystem extraction.
  const bounded: Record<string, unknown> = Object.create(null);
  const displayCollections: Record<string, unknown> = Object.create(null);
  // A clipped command is useful for inspection but never an address or an
  // executable expression for classification. Keep it out of `bounded`.
  const displayCommands: Record<string, string> = Object.create(null);
  const budget: ObservedDisplayBudget = { remaining: 1000, longText: MAX_NATIVE_INPUT_CHARS, incomplete: false };
  let identitiesUnavailable = false;
  let hasGenericData = false;
  const readIdentity = (record: object, key: string): unknown => {
    const field = observedOwnData(record, key);
    if (field.unavailable) identitiesUnavailable = true;
    return field.value;
  };
  const retainIdentity = (value: string, limit: number): string => {
    if (value.length <= limit) return value;
    identitiesUnavailable = true;
    return ""; // Never turn a retained prefix into a filesystem address.
  };
  for (const key of ["command", "cmd", "script", "chars", "patch"]) {
    const field = observedOwnData(input, key);
    if (field.unavailable) {
      identitiesUnavailable = true;
      bounded[key] = ""; // Block fallthrough to an unselected command alias.
    } else if (typeof field.value === "string") {
      bounded[key] = retainIdentity(field.value, MAX_OBSERVED_CONTENT_CHARS);
      if (field.value.length > MAX_OBSERVED_CONTENT_CHARS) {
        displayCommands[key] = clipMiddle(redactSensitiveText(omitEvidenceMedia(field.value) as string), MAX_OBSERVED_CONTENT_CHARS);
      }
    }
  }
  for (const key of OBSERVED_PATH_KEYS) {
    const value = readIdentity(input, key);
    if (typeof value === "string") bounded[key] = retainIdentity(value, MAX_OBSERVED_PATH_LENGTH);
  }
  for (const key of ["paths", "files"]) {
    const value = readIdentity(input, key);
    try {
      if (!Array.isArray(value)) continue;
      const length = readIdentity(value, "length");
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
        identitiesUnavailable = true;
        continue;
      }
      const limit = MAX_OBSERVED_CANDIDATES;
      if (length > limit) identitiesUnavailable = true;
      // Filesystem authority is still the exact, bounded prefix. A tail
      // selected for display must never extend the set of readable targets.
      const prefix = Array.from({ length: Math.min(length, limit) }, (_, index) => readIdentity(value, String(index)));
      const retained = prefix.map(item => typeof item === "string" ? retainIdentity(item, MAX_OBSERVED_PATH_LENGTH) : null);
      bounded[key] = retained;
      const display: unknown[] = [];
      // When omitting entries, leave room for the original-range marker
      // inside the structured formatter's 20-entry share.
      for (const position of retainedPositions(length, length > limit ? 18 : limit)) {
        if (typeof position === "string") { display.push(position); continue; }
        const item = position < prefix.length ? prefix[position] : readIdentity(value, String(position));
        if (item !== undefined && item !== null && typeof item !== "string") hasGenericData = true;
        const projected = item === undefined ? null : typeof item === "string" && position < prefix.length
          ? retained[position] : boundObservedDisplayValue(item, budget, 2);
        display.push(projected === "[... truncated ...]" ? null : projected);
      }
      displayCollections[key] = display;
    } catch {
      identitiesUnavailable = true; // e.g. a revoked array Proxy
    }
  }
  const projected = boundObservedDisplayValue(input, budget, 0, bounded);
  const displayInput: Record<string, unknown> = isRecord(projected) ? projected : Object.create(null);
  if (!isRecord(projected)) {
    // Reflection refusal must not lose the safely readable known fields (nor
    // invent completeness). No getters or raw iterators are invoked here.
    for (const key of ["content", "text", "edits", "oldText", "newText", "timeout", "timeoutMs", "cwd", "workdir", "label", "description", "metadata"]) {
      const field = observedOwnData(input, key);
      if (field.unavailable) displayInput[key] = omitObservedDisplay(budget);
      else if (field.value !== undefined) displayInput[key] = boundObservedDisplayValue(field.value, budget);
    }
  }
  hasGenericData ||= Object.keys(displayInput).some((key) => !Object.hasOwn(bounded, key));
  // Put paths first so long file text cannot push the target out of the detail.
  const paths = Object.fromEntries(OBSERVED_PATH_KEYS.filter((key) => Object.hasOwn(bounded, key)).map((key) => [key, bounded[key]]));
  return { input: bounded, displayInput: { ...paths, ...displayInput, ...bounded, ...displayCollections, ...displayCommands }, identitiesUnavailable, incomplete: budget.incomplete, hasGenericData };
}

interface ObservedDisplayBudget {
  remaining: number;
  /** Shared raw characters left for strings over the compact 500-character limit. */
  longText: number;
  incomplete: boolean;
}

/** Read own data only: accessors are unsupported, never executed. */
function observedOwnData(record: object, key: string): { value?: unknown; unavailable?: true } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return {};
    return "value" in descriptor ? { value: descriptor.value } : { unavailable: true };
  } catch {
    return { unavailable: true };
  }
}

function omitObservedDisplay(budget: ObservedDisplayBudget): string {
  budget.incomplete = true;
  return "[... truncated ...]";
}

/** Bound ordinary JSON data BEFORE recursive redaction, sharing a node budget
 * across the entire input. Reflection may allocate the object's key inventory;
 * JS has no streaming own-key API. At most 30 keys are inspected. */
function boundObservedDisplayValue(
  value: unknown,
  budget: ObservedDisplayBudget,
  depth = 0,
  identities?: Record<string, unknown>,
): unknown {
  if (budget.remaining-- <= 0) return omitObservedDisplay(budget);
  // Omit rather than expose a secret clipped mid-token.
  if (typeof value === "string") {
    if (value.length <= 500) return value;
    if (value.length > budget.longText) {
      if (budget.longText < 200) return omitObservedDisplay(budget);
      const room = budget.longText;
      budget.incomplete = true;
      budget.longText = 0;
      return clipMiddle(redactSensitiveText(omitEvidenceMedia(value) as string), room);
    }
    budget.longText -= value.length;
    return value;
  }
  if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (!isRecord(value) || depth >= 5) return omitObservedDisplay(budget);
  try {
    if (Array.isArray(value)) {
      const length = observedOwnData(value, "length").value;
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return omitObservedDisplay(budget);
      if (length > 20) budget.incomplete = true;
      const retained: unknown[] = [];
      for (const index of retainedPositions(length, 20)) {
        if (typeof index === "string") { retained.push(index); continue; }
        if (budget.remaining <= 0) { retained.push(omitObservedDisplay(budget)); break; }
        const field = observedOwnData(value, String(index));
        retained.push(field.unavailable || field.value === undefined
          ? omitObservedDisplay(budget)
          : boundObservedDisplayValue(field.value, budget, depth + 1));
      }
      return retained;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return omitObservedDisplay(budget);
    const keys = Reflect.ownKeys(value);
    if (keys.length > 30) budget.incomplete = true;
    const retained: Record<string, unknown> = Object.create(null);
    for (const position of retainedPositions(keys.length, 30)) {
      if (typeof position === "string") { retained[EVIDENCE_VALUE_OMISSION_MARKER] = position; continue; }
      const key = keys[position];
      if (budget.remaining <= 0) { budget.incomplete = true; break; }
      if (typeof key !== "string" || key.length > 500) { budget.incomplete = true; continue; }
      // Identity fields have independent exact-string/collection limits. Do
      // not clip them, mark valid 20k commands incomplete, or inspect twice.
      if (identities && Object.hasOwn(identities, key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) { budget.incomplete = true; continue; }
      if (!descriptor.enumerable) continue;
      retained[key] = "value" in descriptor
        ? boundObservedDisplayValue(descriptor.value, budget, depth + 1)
        : omitObservedDisplay(budget);
    }
    return retained;
  } catch {
    return omitObservedDisplay(budget);
  }
}

/** Whether a retained spelling can still address the original file. Redacted,
 * truncated, or marker-bearing display text is never resolved as an identity. */
export function isObservablePathAddress(path: string): boolean {
  return path.length <= MAX_OBSERVED_PATH_LENGTH
    && redactSensitiveText(path) === path
    && !/\[(?:REDACTED|[^\]]*truncated[^\]]*)\]/i.test(path);
}

/** Whether an observed spelling still names an exact identity. Unlike a display
 * address, a raw tool identity may contain sensitive text; only a display
 * marker or retention truncation makes it unusable. */
export function isUsableObservedPathIdentity(path: string): boolean {
  return path.length <= MAX_OBSERVED_PATH_LENGTH
    && !/\[(?:REDACTED|[^\]]*truncated[^\]]*)\]/i.test(path);
}

function dedupePathSources(paths: Array<{ path: string; source: string }>): Array<{ path: string; source: string }> {
  const seen = new Set<string>();
  const result: Array<{ path: string; source: string }> = [];
  for (const item of paths) {
    const key = `${item.source}\0${item.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }
  return result;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function truncate(value: string, max: number, onClip?: () => void): string {
  if (value.length <= max) return value;
  onClip?.();
  return `${value.slice(0, max)}${EVIDENCE_TEXT_TRUNCATION_MARKER}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
