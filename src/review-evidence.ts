import { effectiveReviewEvidenceSettings, type ReviewGateConfig } from "./config";
import { compareFileSnapshots, createPathSnapshot, createWorkspaceSnapshot, withoutSnapshotContent, type FileSnapshot, type WorkspaceSnapshot, type ChangedFile } from "./capture";
import { stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { compareToolPathSnapshots, redactSnapshotText, isWriteObservation, extractCandidatePaths, isObservablePathAddress, isUsableObservedPathIdentity, recordReviewEvidenceNote, type EvidenceState } from "./evidence";
import { expandHomePath } from "./apply-patch/paths";
import { isAbsolute, resolve, sep } from "node:path";
import { relativeByFullName } from "./short-names";
import { redactSensitiveText } from "./redaction";
import { isCleanupUnconfirmed } from "./checkpoint/errors";
import { ReviewCaptureTimeoutError, withReviewCaptureDeadline } from "./review-capture-deadline";
import type { EvidenceEvent } from "./evidence";
import type { ReviewBaseline } from "./state";

/** Per-invocation policy. Worker callers must pass their captured scope explicitly. */
export interface ReviewEvidencePolicy {
  toolOnly: boolean;
  snapshotFailureFallback: boolean;
  scope: "primary" | "worktree" | "inplace";
  /** Primary provenance only (#465): Tools only is session-effective because an
   * earlier eligible snapshot capture failed this session. Same Tools only
   * behavior; it only labels the reason and never retries capture. */
  sessionFallback?: true;
  /** Primary only: the live session whose first eligible fallback latches Tools only. */
  session?: PrimaryEvidenceSession;
}

/** Runtime-only Primary session fact (#465). Lives on ReviewGateState, is reset
 * at session boundaries, and is never persisted or written to configuration. */
export interface PrimaryEvidenceSession {
  primarySnapshotFallback?: boolean;
}
export type ReviewEvidenceMethod = "snapshot" | "tool-only" | "tool-only-fallback";
export const TOOLS_ONLY_LABEL = "Tools only";
export const WORKSPACE_CHANGES_LABEL = "Tools + workspace changes";
/** Human method names only; configuration booleans and machine method IDs stay canonical. */
export function evidenceMethodLabel(toolOnly: boolean): string {
  return toolOnly ? TOOLS_ONLY_LABEL : WORKSPACE_CHANGES_LABEL;
}
export const TOOL_ONLY_HISTORY_NOTICE = `Earlier work used ${TOOLS_ONLY_LABEL}: no pre-work snapshot covers that interval. A new ${WORKSPACE_CHANGES_LABEL} snapshot baseline covers subsequent work only; earlier actions and claims are not exact-snapshot certification.`;
// Concise local user warning text (#465). Never reviewer instructions or model
// input; reviewer bundles and transmissions keep evidenceMethodNotice provenance.
const TOOLS_ONLY_USER_NOTE = "Reviews cover observed tool activity; unobserved workspace changes are not reviewed.";
export function primarySessionFallbackNotice(reviewClearAvailable = true): string {
  const notice = `Primary uses ${TOOLS_ONLY_LABEL} for the rest of this session; snapshot capture is not retried automatically. The fallback does not change saved settings.`;
  return reviewClearAvailable ? `${notice} Optional: /review-clear discards the current review window and lets the next prompt try a snapshot again.` : notice;
}
/** User warning for an actual Primary Tools only review or method change. */
export const PRIMARY_TOOLS_ONLY_USER_WARNING = `WARNING: Review evidence method: ${TOOLS_ONLY_LABEL}. ${TOOLS_ONLY_USER_NOTE}`;
export const PRIMARY_TOOLS_ONLY_USER_NOTE = TOOLS_ONLY_USER_NOTE;
/** User warning for an actual Primary snapshot-failure fallback. */
export function primaryFallbackUserWarning(sessionTransition = true, reviewClearAvailable = true): string {
  return `WARNING: Review evidence method: ${TOOLS_ONLY_LABEL} (snapshot-failure fallback). The workspace snapshot could not be captured; current tool evidence is kept. ${sessionTransition ? `${primarySessionFallbackNotice(reviewClearAvailable)} ` : ""}${TOOLS_ONLY_USER_NOTE}`;
}
/** User warning for an eligible Primary baseline capture failure with the
 * fallback explicitly Off (#491). Work continues, but no review runs for it:
 * there is no Tools only substitute, no snapshot coverage and no review verdict. */
export const PRIMARY_REVIEW_DISABLED_USER_WARNING = "WARNING: Review disabled for this turn: the workspace snapshot could not be captured and the snapshot-failure fallback is Off. No snapshot coverage is available and this turn's work will not be reviewed or reported as reviewed. The next prompt tries a snapshot again; turn the snapshot-failure fallback On to review with Tools only instead.";
export const PRIMARY_SNAPSHOT_RECOVERED_USER_NOTE = "Snapshot capture recovered; a new snapshot baseline covers later work only, and earlier Tools only work is not snapshot-certified.";
/** #803: prominent local user warning for a failed ephemeral review-checkpoint
 * release. Cleanup never decides a review outcome, so the warning names the
 * failing operation and a bounded, redacted reason. It is never reviewer
 * instructions or model input. */
export const EPHEMERAL_CHECKPOINT_RELEASE_WARNING_PREFIX = "WARNING: Review checkpoint cleanup:";
/** The reason is display text only: it is collapsed, redacted, and bounded. */
const EPHEMERAL_CHECKPOINT_RELEASE_REASON_LIMIT = 300;
/**
 * One warning line for a release whose outcome is unknown.
 *
 * It deliberately says only that the release could not be confirmed. A failed
 * release outcome cannot establish that the record survived: the raw release
 * removes `record.json` before it attempts the owned-directory removal, so a
 * later directory error reports failure with the record already gone, and an
 * already-missing record fails the same way. Saying "retained" there would
 * misdescribe what the user can still recover, so the warning states the
 * uncertainty and tells them to verify instead.
 *
 * The reason is redacted BEFORE whitespace is collapsed: the shared PEM
 * private-key matcher needs the header's newline, so collapsing first would let
 * a multiline key survive redaction and leak key bytes into a display line.
 */
export function ephemeralCheckpointReleaseWarning(operation: string, reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason);
  const detail = redactSensitiveText(raw).replace(/\s+/g, " ").trim().slice(0, EPHEMERAL_CHECKPOINT_RELEASE_REASON_LIMIT).trim() || "unknown";
  return `${EPHEMERAL_CHECKPOINT_RELEASE_WARNING_PREFIX} ${operation} failed (${detail}). The release could not be confirmed, so the record may still be present: verify it before assuming it was removed. This review's outcome is unchanged.`;
}
/** Session-effective Primary policy. Configured preference stays the saved value;
 * an eligible fallback earlier in this session makes it act as Tools only. */
export function primaryEvidencePolicy(config: Pick<ReviewGateConfig, "review">, session?: PrimaryEvidenceSession): ReviewEvidencePolicy {
  const settings = effectiveReviewEvidenceSettings(config);
  // Fallback Off never acts as Tools only: the session fact applies only while fallback is On.
  const sessionFallback = !settings.primaryToolOnly && settings.snapshotFailureFallback && session?.primarySnapshotFallback === true;
  return { toolOnly: settings.primaryToolOnly || sessionFallback, snapshotFailureFallback: settings.snapshotFailureFallback, scope: "primary",
    ...(sessionFallback ? { sessionFallback: true as const } : {}), ...(session ? { session } : {}) };
}
/** Latch the first eligible Primary fallback for this session. True only on the transition. */
export function latchPrimarySnapshotFallback(session: PrimaryEvidenceSession | undefined): boolean {
  if (!session || session.primarySnapshotFallback === true) return false;
  session.primarySnapshotFallback = true;
  return true;
}
export function toolReviewBaseline(cwd: string, fallback: boolean, capturedAt = new Date().toISOString()): Extract<ReviewBaseline, { kind: "tool" }> {
  return { kind: "tool", cwd, capturedAt, ...(fallback ? { fallback: true } : {}) };
}
export function evidenceMethodNotice(method: ReviewEvidenceMethod): string {
  return method === "snapshot" ? `Review evidence method: ${WORKSPACE_CHANGES_LABEL}.`
    : `WARNING: Review evidence method: ${TOOLS_ONLY_LABEL}${method === "tool-only-fallback" ? " (snapshot-failure fallback)" : ""}. ${method === "tool-only-fallback" ? "Snapshot evidence was unavailable for this assessment; CURRENT tool evidence was preserved, not reset. " : ""}Available observed tool evidence and supplied claims/context are assessed with their disclosed limits; missing observations are not proof of no effects. This is NOT certification of an exact workspace snapshot. Unobserved external edits are outside this review.`;
}

export const isReviewableToolObservation = isWriteObservation;

/** Results cannot cover a later call, an interrupted turn or multiple attempts. */
export function* unansweredMutations(events: readonly EvidenceEvent[]): Generator<EvidenceEvent> {
  const results = new Map<string, number>();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.phase === "peer_message") continue;
    // Native result events carry the call identity, not the input paths.
    const key = JSON.stringify([event.exchangeSequence, event.adapter, event.childAgentId, event.toolName, event.observationId ?? event.candidatePaths]);
    const remaining = results.get(key) ?? 0;
    if (event.phase === "tool_result") results.set(key, remaining + 1);
    else if (remaining && !event.riskSignals.includes("interrupted_before_result")) results.set(key, remaining - 1);
    else if (isReviewableToolObservation(event)) yield event;
  }
}

/** Resolve one observed spelling against the session cwd and decide whether it
 * lies outside the review root. Resolution and review scope are deliberately
 * separate: a subdirectory cwd can still resolve inside an enclosing repository
 * root. A canonicalized review root (for example a repository realpath) can
 * differ from the selected cwd's spelling; only the directory identities are
 * canonicalized, never the candidate path itself, so an absent outside target
 * is still classified without being read. */
export function isOutsideObservedPath(path: string, cwd: string, reviewRoot = cwd): boolean {
  const expanded = expandHomePath(path);
  const outside = (candidate: string, root: string): boolean => {
    const within = relativeByFullName(root, candidate);
    return within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within);
  };
  if (!outside(resolve(cwd, expanded), resolve(reviewRoot))) return false;
  // Identical directory spellings cannot differ by canonicalization.
  if (resolve(cwd) === resolve(reviewRoot)) return true;
  try {
    return outside(resolve(realpathSync(cwd), expanded), resolve(realpathSync(reviewRoot)));
  } catch {
    return true;
  }
}

/** An observed outside-root mutation candidate remains reviewable even when
 * no actual file delta can be established. Read-only/unknown events and raw
 * retention-revision movement alone do not establish such a candidate.
 * Redacted/truncated display spellings are never resolved as identities. */
export function hasObservedOutsideCandidate(event: EvidenceEvent, cwd: string, reviewRoot = cwd): boolean {
  return isReviewableToolObservation(event) && event.candidatePaths.some((path) =>
    isUsableObservedPathIdentity(path) && isOutsideObservedPath(path, cwd, reviewRoot));
}

/** A known write remains eligible when its outcome is indeterminate.
 * Missing evidence alone is not a write. Outside operations don't need a diff. */
export function shouldRearmAfterPass(recognizedWrite: boolean, outside: boolean, unchanged: boolean): boolean {
  return recognizedWrite && (outside || !unchanged);
}

/** Runtime-only per-operation boundary evidence for Primary's same-pass
 * eligibility check. A prestate is retained only between a matching tool-call
 * and tool-result hook and is deleted once compared; only the derived event
 * sequences remain, in memory. It is never serialized, restored, or displayed,
 * and it is not a second candidate, baseline, or event ledger. */
interface PrimaryOperationBoundaries {
  prestates: Map<string, { callSequence?: number; snapshots: Map<string, FileSnapshot | undefined> }>;
  unchangedCalls: Set<number>;
  blockedCalls: Set<number>;
}
const primaryOperationBoundaries = new WeakMap<EvidenceState, PrimaryOperationBoundaries>();

/** A new Pi run may reuse an exchange that never settled. Its results must
 * not complete the preceding run's calls, even when a tool ID is reused. */
export function closePrimaryOperationBoundary(state: EvidenceState, exchange: number): void {
  const boundaries = primaryOperationBoundaries.get(state);
  boundaries?.prestates.clear();
  for (const call of unansweredMutations(state.events)) {
    if (call.exchangeSequence !== exchange || call.adapter || boundaries?.blockedCalls.has(call.sequence)
      || call.riskSignals.includes("interrupted_before_result")) continue;
    call.riskSignals.push("interrupted_before_result");
    recordReviewEvidenceNote(state, `Earlier turn interrupted: mutation attempt #${call.sequence} has no matching tool result. Its outcome is unknown.`);
  }
}

function primaryBoundaryState(state: EvidenceState): PrimaryOperationBoundaries {
  let boundaries = primaryOperationBoundaries.get(state);
  if (!boundaries) {
    boundaries = { prestates: new Map(), unchangedCalls: new Set(), blockedCalls: new Set() };
    primaryOperationBoundaries.set(state, boundaries);
  }
  return boundaries;
}

/** A policy refusal is a known non-execution, not an unpaired write. */
export function markBlockedPrimaryOperation(state: EvidenceState, sequence: number): void {
  primaryBoundaryState(state).blockedCalls.add(sequence);
}

/** Pair a Primary tool-call hook with its tool-result hook. */
function primaryOperationKey(input: { toolName: string; toolCallId?: string; exchangeSequence?: number }): string {
  // Hosts provide a tool-call id. A legacy/synthetic host without one falls back
  // to the tool name; sequential calls still pair correctly, while real parallel
  // calls always carry the host id.
  return input.toolCallId ?? `exchange:${input.exchangeSequence ?? "?"}:tool:${input.toolName}`;
}

/** Content-free state of one candidate path; a capture failure is unknown (undefined). */
function primaryPathSnapshot(input: { cwd: string; config: ReviewGateConfig }, identity: string): Promise<FileSnapshot | undefined> {
  return createPathSnapshot(input.cwd, identity, {
    maxFileBytes: input.config.maxFileBytes, maxSnapshotBytes: input.config.maxSnapshotBytes,
  }).then(withoutSnapshotContent).catch(() => undefined);
}

/** Capture the pre-operation candidate states at the Primary tool-call boundary.
 * Delivery is in-process before execution, but capture failures remain unknown
 * rather than affirmative evidence. */
export async function capturePrimaryOperationBoundary(input: {
  state: EvidenceState; cwd: string; toolName: string; toolCallId?: string; exchangeSequence?: number;
  toolInput?: Record<string, unknown>; config: ReviewGateConfig; callSequence?: number;
}): Promise<void> {
  const boundaries = primaryBoundaryState(input.state);
  const key = primaryOperationKey(input);
  const identities = new Set<string>();
  const candidates = extractCandidatePaths(input.toolName, input.toolInput);
  // An unchanged named output cannot establish the outcome of a different
  // write in the same command for which we have no target.
  if (candidates.untargetedWrite) return;
  for (const { path } of candidates.paths) {
    if (!isObservablePathAddress(path)) return;
    identities.add(resolve(input.cwd, expandHomePath(path)));
  }
  if (identities.size === 0) return;
  const snapshots = new Map<string, FileSnapshot | undefined>();
  for (const identity of identities) {
    snapshots.set(identity, await primaryPathSnapshot(input, identity));
  }
  boundaries.prestates.set(key, { callSequence: input.callSequence, snapshots });
}

/** Suppress a write only when all its candidate boundaries are known unchanged. */
export async function settlePrimaryOperationBoundary(input: {
  state: EvidenceState; cwd: string; toolName: string; toolCallId?: string; exchangeSequence?: number;
  config: ReviewGateConfig;
}): Promise<void> {
  const boundaries = primaryBoundaryState(input.state);
  const key = primaryOperationKey(input);
  const pre = boundaries.prestates.get(key);
  if (!pre) return;
  boundaries.prestates.delete(key);
  for (const [identity, before] of pre.snapshots) {
    if (!before || (before.exists && before.sha256 === null)) return;
    const after = await primaryPathSnapshot(input, identity);
    if (!after || (after.exists && after.sha256 === null) || compareFileSnapshots(before, after)) return;
  }
  if (pre.callSequence !== undefined) boundaries.unchangedCalls.add(pre.callSequence);
}

/** Same-pass Primary eligibility consumes per-operation captured effects and
 * canonical observed outside-root candidates, never settlement-time workspace
 * changes or a stale exchange baseline. Paths resolve against `cwd`; outside-root
 * scope is classified against the independent review root. */
export function hasCapturedPrimaryActivity(
  evidence: EvidenceState | undefined, events: EvidenceEvent[], cwd: string, reviewRoot: string, exchangeSequence: number,
): boolean {
  const boundaries = evidence ? primaryOperationBoundaries.get(evidence) : undefined;
  return events.some(event => {
    if (event.phase !== "tool_call" || event.exchangeSequence !== exchangeSequence
      || boundaries?.blockedCalls.has(event.sequence)) return false;
    const unchanged = boundaries?.unchangedCalls.has(event.sequence) === true;
    // Only a confirmed no-op needs the outside-root exception.
    const outside = unchanged && hasObservedOutsideCandidate(event, cwd, reviewRoot);
    return shouldRearmAfterPass(isReviewableToolObservation(event), outside, unchanged);
  });
}

/** Raised only by acquisition stages, never baseline verification/comparison/cleanup. */
export class ReviewEvidenceCaptureFailure extends Error {}

/** True for the interruption itself, not for a genuine failure that raced it. */
function isCaptureInterruption(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted && (error === signal.reason || error instanceof ReviewCaptureTimeoutError
    || (error instanceof Error && error.name === "AbortError"));
}

/**
 * Run one optional review-evidence acquisition under one capture budget.
 * Expiry becomes the typed acquisition failure the existing fallback policy
 * already handles; the caller's own cancellation stays distinct. The deadline
 * helper replaces whatever raced an abort with the abort reason, so a genuine
 * failure is restored here: an identity or programmer error must never become
 * fallback-eligible (or look like a cancellation) because time also ran out.
 */
export async function withReviewEvidenceDeadline<T>(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutFailure: (cause: ReviewCaptureTimeoutError) => ReviewEvidenceCaptureFailure,
): Promise<T> {
  let genuine: { error: unknown } | undefined;
  try {
    return await withReviewCaptureDeadline(timeoutMs, signal, async (captureSignal) => {
      try {
        return await operation(captureSignal);
      } catch (error) {
        if (!isCaptureInterruption(error, captureSignal)) genuine = { error };
        throw error;
      }
    });
  } catch (error) {
    if (genuine) throw genuine.error;
    signal?.throwIfAborted();
    if (error instanceof ReviewCaptureTimeoutError) throw timeoutFailure(error);
    throw error;
  }
}

const SNAPSHOT_ACQUISITION_FAILED = "Review-evidence workspace snapshot acquisition failed.";

/** Validate configuration/root before the acquisition-only failure boundary. */
export async function acquireReviewWorkspaceSnapshot(
  cwd: string, config: ReviewGateConfig, signal?: AbortSignal, reuseUnchangedFrom?: WorkspaceSnapshot,
): Promise<WorkspaceSnapshot> {
  signal?.throwIfAborted();
  if (![config.maxFileBytes, config.maxSnapshotBytes].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error("Invalid review snapshot limits.");
  }
  if (!(await stat(cwd)).isDirectory()) throw new Error("Review snapshot root is not a directory.");
  if (reuseUnchangedFrom && resolve(reuseUnchangedFrom.cwd) !== resolve(cwd)) throw new Error("Review snapshot basis root mismatch.");
  return withReviewEvidenceDeadline(config.reviewCaptureTimeoutMs, signal, async (captureSignal) => {
    try {
      return await createWorkspaceSnapshot(cwd, {
        maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes, signal: captureSignal, reuseUnchangedFrom,
      });
    } catch (error) {
      // Interruptions, and genuine errors that raced the caller's own abort,
      // keep their identity for the deadline boundary to classify. An enclosing
      // budget's expiry is not a cancellation: a racing failure stays eligible.
      const cancelled = signal?.aborted === true && !(signal.reason instanceof ReviewCaptureTimeoutError);
      // A killed child that never confirmed its exit is never fallback-eligible.
      if (cancelled || isCleanupUnconfirmed(error) || isCaptureInterruption(error, captureSignal)) throw error;
      throw new ReviewEvidenceCaptureFailure(SNAPSHOT_ACQUISITION_FAILED, { cause: error });
    }
  }, (cause) => new ReviewEvidenceCaptureFailure(SNAPSHOT_ACQUISITION_FAILED, { cause }));
}

/** Call only on an actual capture/arm outcome, never load/compare/cleanup. */
export function isEligibleReviewCaptureFailure(result: { status: string; reason?: string; evidenceCaptureFailure?: unknown }): boolean {
  return result.status === "failed" && result.evidenceCaptureFailure === true
    && ["raw_checkpoint_failed", "patch_too_large", "untracked_too_large", "untracked_unreadable"].includes(result.reason ?? "");
}

/** Retain post-tool observations on the canonical candidates, not a mirrored dataset.
 * No settlement-time filesystem reads: later external writes cannot alter this evidence. */
export async function retainPrimaryToolAfter(input: {
  state: EvidenceState; cwd: string; toolName: string; toolInput?: Record<string, unknown>; config: ReviewGateConfig;
}): Promise<void> {
  for (const { path } of extractCandidatePaths(input.toolName, input.toolInput).paths) {
    const candidate = input.state.candidates.get(resolve(input.cwd, expandHomePath(path)));
    if (!candidate) continue;
    try {
      const after = redactSnapshotText(await createPathSnapshot(input.cwd, candidate.absolutePath, {
        maxFileBytes: input.config.maxFileBytes, maxSnapshotBytes: input.config.maxSnapshotBytes,
        captureOutsideWorkspaceContent: true,
      }));
      const retainedBytes = [...input.state.candidates.values()].reduce((bytes, other) =>
        bytes + (other === candidate ? 0 : Buffer.byteLength(other.afterSnapshot?.content ?? "", "utf8")), 0);
      const content = after.content;
      const omitted = content !== undefined && Buffer.byteLength(content, "utf8") > Math.max(0, input.config.maxSnapshotBytes - retainedBytes);
      candidate.afterSnapshot = { ...after,
        ...(omitted ? { content: undefined, omittedReason: "snapshot_limit" as const } : {}),
      };
      candidate.afterContentTruncated = omitted ? true : undefined;
      candidate.afterError = undefined;
      if (!candidate.baseline || candidate.baselineError) input.state.requiresReview = true;
    } catch {
      candidate.afterSnapshot = undefined;
      candidate.afterError = "Post-tool content could not be retained; observed tool events remain available.";
      input.state.requiresReview = true;
    }
  }
}

/** Consume retained canonical before/after observations only. */
export function retainedToolChanges(evidence: EvidenceState | undefined, exchangeSequence?: number): ChangedFile[] {
  const changes: ChangedFile[] = [];
  for (const candidate of evidence?.candidates.values() ?? []) {
    const before = exchangeSequence === undefined ? candidate.baseline : candidate.exchangeBaselines.get(exchangeSequence)?.snapshot;
    if (!before || !candidate.afterSnapshot) continue;
    const change = compareToolPathSnapshots(redactSnapshotText(before), redactSnapshotText(candidate.afterSnapshot));
    if (change) changes.push(change);
  }
  return changes;
}
