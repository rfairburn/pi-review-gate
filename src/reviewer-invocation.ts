import { cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { reviewerConfigFingerprint, reviewerDisplayLabel, reviewerDisplayLabels, type DeciderConfig, type ReviewGateConfig } from "./config";
import { removeReviewBundle, type ReviewBundle } from "./bundle";
import { aggregateReviewDisposition } from "./review-report";
import type { TokenUsage } from "./usage";
import type { ReviewResult } from "./schema";
import type { ModelAdapter, ReviewerSession } from "./adapters/types";
import { isCliLaunchError } from "./cli-launch-preparation";
import { deleteRecordedNativeSession } from "./execution/native-session-refs";
import { logApplicationEvent } from "./session-host/application-events";
import { describeReviewerResult, type ReviewObservation } from "./review-observation";
import type { ReviewWindow } from "./state";
import type { ReviewReadinessController } from "./review-readiness";

type ReviewerAdapterFactory = (decider: DeciderConfig, admittedPiCommand?: string) => ModelAdapter;

async function runSingleReviewer(
  input: {
    reviewer: DeciderConfig;
    cwd: string;
    prompt: string;
    bundlePrompt: string;
    bundleDir: string;
    invocationDir: string;
    window?: ReviewWindow;
    signal?: AbortSignal;
    authorize?: () => boolean;
    readiness?: ReviewReadinessController;
    /** Opt-in: delete this pass's own native Pi session once it is finished with it. */
    deleteNativeSession?: boolean;
    /** Launch-only admitted Pi executable; never written into the reviewer config. */
    admittedPiCommand?: string;
    observation?: ReviewObservation;
    onUpdate?: (message: string) => void;
  },
  createAdapter: ReviewerAdapterFactory,
): Promise<StagedReviewerResult | undefined> {
  const finalReviewerDir = join(input.invocationDir, "reviewers", safePathSegment(input.reviewer.id));
  const reviewerDir = await mkdtemp(join(tmpdir(), "pi-review-gate-reviewer-"));
  if ((input.readiness && !await input.readiness.check()) || (input.authorize && !input.authorize())) {
    await rm(reviewerDir, { recursive: true, force: true });
    return undefined;
  }
  // Concurrent reviewers share the review; each launch is its own execution.
  const invocation = input.observation && {
    ...input.observation, event: "review.invoke" as const, reason: "reviewer" as const,
    parentId: input.observation.executionId ?? input.observation.parentId, executionId: randomUUID(),
  };
  if (invocation) logApplicationEvent({ ...invocation, outcome: "started" });
  const startedAt = Date.now();
  const startedAtIso = new Date(startedAt).toISOString();
  let session: ReviewerSession | undefined;
  let result: ReviewResult;
  let artifactError: string | undefined;
  let launchError: string | undefined;
  try {
    const adapter = createAdapter(input.reviewer, input.admittedPiCommand);
    result = await adapter.run({
      id: input.reviewer.id,
      cwd: input.cwd,
      prompt: input.reviewer.adapter === "generic-cli" ? input.prompt : input.bundlePrompt,
      evidenceBundleDir: input.bundleDir,
      bundleDir: reviewerDir,
      timeoutMs: input.reviewer.timeoutMs ?? 300_000,
      signal: input.signal,
      session: undefined,
      onSession: (nextSession) => { session = nextSession; },
      onUpdate: input.onUpdate,
    });
  } catch (error) {
    if (isCliLaunchError(error)) {
      // #756: the reviewer CLI never started. The pass stays exactly as
      // fail-closed as before — the set is still withheld from publication,
      // the gate result is still a hard error that no sibling verdict can
      // carry, and no process settlement is claimed — but the outcome is
      // classified as a launch failure rather than an atomic publication
      // failure (see executeReviewerInvocation).
      artifactError = error.message;
      launchError = error.message;
      result = {
        reviewerId: input.reviewer.id,
        verdict: "error",
        summary: "Reviewer CLI could not be launched.",
        findings: [],
        error: "reviewer_launch_failed",
        diagnostic: error.message,
      };
    } else {
      artifactError = error instanceof Error ? error.message : "artifact write failed";
      result = {
        reviewerId: input.reviewer.id,
        verdict: "error",
        summary: error instanceof Error ? error.message : "Reviewer failed.",
        findings: [],
        error: error instanceof Error ? error.message : "review_failed",
        diagnostic: error instanceof Error ? error.message : "Reviewer failed before settlement could be confirmed.",
      };
    }
  }
  const durationMs = Date.now() - startedAt;
  if (invocation) logApplicationEvent({ ...invocation, durationMs, ...describeReviewerResult(result) });
  result.telemetry = {
    ...result.telemetry,
    startedAt: startedAtIso,
    durationMs,
    promptBytes: Buffer.byteLength(input.reviewer.adapter === "generic-cli" ? input.prompt : input.bundlePrompt, "utf8"),
    sessionResumed: false,
    restartedAfterResumeFailure: false,
  };
  if (result.rawOutputPath) {
    result.rawOutputPath = join(finalReviewerDir, basename(result.rawOutputPath));
  }
  try {
    // Review passes are fresh, so runtime session history is neither needed for
    // continuation nor valid evidence for this or later reviewers.
    if (input.deleteNativeSession === true && session !== undefined) {
      const cleanup = await deleteRecordedNativeSession(session);
      if (cleanup.refusal !== undefined) {
        input.onUpdate?.(`the spawned Pi session was retained, not deleted: ${cleanup.refusal}`);
      }
    }
    await Promise.all([
      writeFile(join(reviewerDir, "parsed-result.json"), JSON.stringify(result, null, 2), "utf8"),
      writeFile(join(reviewerDir, "reviewer-usage.json"), JSON.stringify(result.usage ?? null, null, 2), "utf8"),
      writeFile(join(reviewerDir, "invocation.json"), JSON.stringify({
        reviewerId: input.reviewer.id,
        adapter: input.reviewer.adapter,
        resumed: false,
        restartedAfterResumeFailure: false,
        durationMs,
        promptBytes: result.telemetry.promptBytes,
        telemetry: result.telemetry,
        session: session ?? null,
      }, null, 2), "utf8"),
    ]);
  } catch (error) {
    artifactError = error instanceof Error ? error.message : "artifact write failed";
    // A genuine staging write failure is an artifact failure even when the CLI
    // also never started: it must keep the publication classification.
    launchError = undefined;
    result = {
      ...result,
      reviewerId: input.reviewer.id,
      verdict: "error",
      summary: "Reviewer artifacts could not be written completely.",
      findings: [],
      error: "artifact_write_failed",
      diagnostic: [result.diagnostic, artifactError].filter(Boolean).join("\n"),
      telemetry: result.telemetry,
    };
    await writeFile(join(reviewerDir, "parsed-result.json"), JSON.stringify(result, null, 2), "utf8").catch(() => undefined);
  }
  return {
    result,
    stagingDir: reviewerDir,
    finalDir: finalReviewerDir,
    artifactError,
    ...(launchError === undefined ? {} : { launchError }),
  };
}

interface StagedReviewerResult {
  result: ReviewResult;
  stagingDir: string;
  finalDir: string;
  artifactError?: string;
  /**
   * #756: set when the reviewer CLI never started. Such a reviewer is still
   * incomplete (`artifactError` is set too), so the set is never published.
   */
  launchError?: string;
}

async function publishStagedReviewerSet(
  stagedReviewers: StagedReviewerResult[],
  invocationDir: string,
  displayLabels: Record<string, string>,
): Promise<void> {
  const incomplete = stagedReviewers.filter((reviewer) => reviewer.artifactError);
  if (incomplete.length > 0) {
    throw new Error(incomplete.map((reviewer) =>
      `${displayLabels[reviewer.result.reviewerId] ?? reviewer.result.reviewerId}: ${reviewer.artifactError}`).join("; "));
  }
  const finalRoot = join(invocationDir, "reviewers");
  const stagedRoot = await mkdtemp(join(invocationDir, ".reviewers-"));
  try {
    for (const staged of stagedReviewers) {
      const target = join(stagedRoot, basename(staged.finalDir));
      try {
        await rename(staged.stagingDir, target);
      } catch (error) {
        if (!isCrossDeviceRename(error)) throw error;
        await cp(staged.stagingDir, target, { recursive: true });
        await rm(staged.stagingDir, { recursive: true, force: true });
      }
    }
    await writeFile(join(stagedRoot, ".complete"), "complete\n", "utf8");
    await rm(finalRoot, { recursive: true, force: true });
    await rename(stagedRoot, finalRoot);
  } catch (error) {
    await rm(stagedRoot, { recursive: true, force: true });
    throw error;
  }
}

async function cleanupStagedReviewers(stagedReviewers: StagedReviewerResult[]): Promise<void> {
  await Promise.all(stagedReviewers.map((staged) =>
    rm(staged.stagingDir, { recursive: true, force: true })));
}

function isCrossDeviceRename(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EXDEV";
}

function safePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, "_") || "reviewer";
}

export async function executeReviewerInvocation(input: {
  reviewers: DeciderConfig[];
  /** Bounded error outcomes for selections that cannot be resolved; they are
   * aggregated with the staged results but never invoked. */
  unavailableResults?: ReviewResult[];
  bundle: ReviewBundle;
  cwd: string;
  config: ReviewGateConfig;
  window?: ReviewWindow;
  signal?: AbortSignal;
  reviewSequence: number;
  kind: "review" | "reviewer question";
  /** Native only: publish on first authorized entry, then check every launch. */
  nativeAuthorization?: { authorize(): boolean; published(): boolean };
  readiness?: ReviewReadinessController;
  notify?: (message: string) => void | Promise<void>;
  onUpdate?: (message: string) => void;
  /** Launch-only admitted Pi executable; see {@link ReviewRunInput.admittedPiCommand}. */
  admittedPiCommand?: string;
  observation?: ReviewObservation;
}, createAdapter: ReviewerAdapterFactory): Promise<
  | { aborted: true; result: ReviewResult; bundleRetained: false }
  | { aborted: false; result: ReviewResult; reviewerResults: ReviewResult[]; bundleRetained: boolean }
> {
  const verb = input.kind === "review" ? "reviewing changes with" : "asking reviewers";
  const target = input.reviewers.length > 0
    ? input.reviewers.map(reviewerDisplayLabel).join(", ")
    : "(no resolvable reviewers; unavailable selections will be reported)";
  await input.notify?.(`review gate: ${verb} ${target}`);
  const sessionsBeforeReview = new Map(input.window?.reviewerSessions ?? []);
  // Reviewer passes are intentionally stateless. Complete prior evidence remains
  // available in the immutable bundle, without carrying model/tool history into
  // the next pass and forcing compaction.
  const authorize = input.nativeAuthorization === undefined ? undefined : () => {
    const first = !input.nativeAuthorization!.published();
    if (!input.nativeAuthorization!.authorize()) return false;
    if (first) input.window?.reviewerSessions.clear();
    return true;
  };
  if (authorize === undefined) input.window?.reviewerSessions.clear();
  else if (input.reviewers.length === 0) authorize();
  if (input.observation && input.unavailableResults?.length) {
    logApplicationEvent({ ...input.observation, event: "review.invoke", outcome: "unavailable", reason: "reviewer",
      level: "warn", count: input.unavailableResults.length });
  }
  const stagedReviewers = await Promise.all(input.reviewers.map(async (reviewer) => {
    const label = reviewerDisplayLabel(reviewer);
    input.onUpdate?.(`${label} started`);
    const result = await runSingleReviewer({
      reviewer,
      cwd: input.cwd,
      prompt: input.bundle.prompt,
      bundlePrompt: input.bundle.bundlePrompt,
      bundleDir: input.bundle.dir,
      invocationDir: input.bundle.invocationDir,
      window: input.window,
      signal: input.signal,
      authorize,
      readiness: input.readiness,
      deleteNativeSession: input.config.deleteSpawnedPiSessionsOnCleanup === true,
      admittedPiCommand: input.admittedPiCommand,
      observation: input.observation,
      onUpdate: (message) => input.onUpdate?.(`${label} · ${message}`),
    }, createAdapter);
    if (!result) return undefined;
    // Snapshot the identity of the configuration that actually ran this
    // reviewer so the result stays attributable even after the window's
    // configuration is reconciled to newer settings.
    if (result.result.displayLabel === undefined) {
      result.result.displayLabel = label;
    }
    stampReviewerIdentity(result.result, reviewer);
    input.onUpdate?.(`${label} finished · ${result.result.verdict}`);
    return result;
  }));
  const prepared = stagedReviewers.filter((reviewer) => reviewer !== undefined);
  const stagedResults = prepared.map((reviewer) => reviewer.result);
  if (input.nativeAuthorization?.published() === false) {
    return { aborted: true, result: abortedResult(stagedResults), bundleRetained: false };
  }
  // Do not publish a stale pass (or stale correction) as a finished review.
  // The exchange's due marker remains live until a real verdict is recorded.
  const invalidated = input.readiness && !await input.readiness.check() && input.readiness.deferred;
  if (invalidated || prepared.length !== stagedReviewers.length || reviewWasAborted(input.signal, stagedResults)) {
    const result = abortedResult(stagedResults);
    await cleanupStagedReviewers(prepared);
    await recordCanceledInvocation(
      input.bundle.invocationDir,
      input.window,
      sessionsBeforeReview,
      input.reviewSequence,
      input.kind,
      input.signal,
      result,
      invalidated,
    );
    return { aborted: true, result, bundleRetained: false };
  }
  // Unresolvable selections are aggregated with the staged results so every
  // configured reviewer has an explicit bounded outcome in the pass.
  const reviewerResults = [...stagedResults, ...(input.unavailableResults ?? [])];

  // Publish reviewer outputs as one completed set. Until this point each
  // reviewer writes outside the evidence bundle, so concurrently running
  // reviewers cannot inspect sibling results or runtime session streams.
  try {
    await publishStagedReviewerSet(
      prepared,
      input.bundle.invocationDir,
      reviewerDisplayLabels(input.reviewers),
    );
  } catch (error) {
    await cleanupStagedReviewers(prepared);
    const message = error instanceof Error ? error.message : "Reviewer artifact publication failed.";
    // #756: publication refuses an incomplete set before touching the
    // filesystem, so when every incomplete reviewer is a CLI that never
    // started, the refusal is that launch failure — report it as one. The
    // control flow, verdict, withheld publication, retained bundle, and
    // settlement are identical to a publication failure; a genuine artifact
    // write or atomic rename failure keeps its own classification.
    const incomplete = prepared.filter((reviewer) => reviewer.artifactError);
    const launchFailureOnly = incomplete.length > 0 && incomplete.every((reviewer) => reviewer.launchError !== undefined);
    const publicationFailure: ReviewResult = {
      reviewerId: "gate",
      verdict: "error",
      summary: launchFailureOnly
        ? "Reviewer CLI could not be launched; no reviewer results were published."
        : "Reviewer results could not be published atomically.",
      findings: [],
      error: launchFailureOnly ? "reviewer_launch_failed" : "artifact_publication_failed",
      diagnostic: [message, reviewerDiagnostics(stagedResults)].filter(Boolean).join("\n"),
      processSettlement: aggregateProcessSettlement(stagedResults),
    };
    if (input.window) input.window.retainBundleAfterClose = true;
    return { aborted: false, result: publicationFailure, reviewerResults: [publicationFailure], bundleRetained: true };
  }

  const result = decideReviewResults(reviewerResults);
  result.processSettlement = aggregateProcessSettlement(stagedResults);
  if (reviewerResults.length > 1) result.diagnostic = reviewerDiagnostics(reviewerResults);
  const telemetryPublications = await Promise.allSettled([
    writeFile(join(input.bundle.invocationDir, "reviewer-usage.json"), JSON.stringify(result.usage ?? null, null, 2), "utf8"),
    writeFile(join(input.bundle.invocationDir, "review-telemetry.json"), JSON.stringify({
      version: 1,
      reviewSequence: input.reviewSequence,
      reviewers: reviewerResults.map((reviewerResult) => ({
        reviewerId: reviewerResult.reviewerId,
        verdict: reviewerResult.verdict,
        usage: reviewerResult.usage ? omitRawUsage(reviewerResult.usage) : undefined,
        telemetry: reviewerResult.telemetry,
      })),
    }, null, 2), "utf8"),
    writeFile(join(input.bundle.dir, "sessions.json"), JSON.stringify(
      Object.fromEntries(input.window?.reviewerSessions ?? []),
      null,
      2,
    ), "utf8"),
  ]);
  const telemetryFailures = telemetryPublications
    .filter((publication): publication is PromiseRejectedResult => publication.status === "rejected")
    .map((publication) => publication.reason instanceof Error ? publication.reason.message : String(publication.reason));
  if (telemetryFailures.length > 0) {
    result.diagnostic = [result.diagnostic, `Artifact telemetry publication failed: ${telemetryFailures.join("; ")}`]
      .filter(Boolean)
      .join("\n");
    if (input.window) input.window.retainBundleAfterClose = true;
  }

  const bundleRetained = telemetryFailures.length > 0 || shouldRetainBundle(input.config, result, reviewerResults);
  if (input.window) {
    input.window.retainBundleAfterClose ||= bundleRetained;
  } else if (!bundleRetained) {
    await removeReviewBundle(input.bundle.dir);
  }
  return { aborted: false, result, reviewerResults, bundleRetained };
}

function decideReviewResults(results: ReviewResult[]): ReviewResult {
  if (results.length === 1 && results[0]) {
    return results[0];
  }
  const needsChanges = results.filter((result) => result.verdict === "needs_changes");
  const errors = results.filter((result) => result.verdict === "error");
  const usage = aggregateUsage(results);
  if (needsChanges.length > 0) {
    return {
      reviewerId: "gate",
      verdict: "needs_changes",
      summary: reviewerVerdictSummary(results),
      findings: needsChanges.flatMap((result) => result.findings.map((finding) => ({
        ...finding,
        reviewerId: result.reviewerId,
      }))),
      usage,
      error: errors.length > 0 ? "partial_reviewer_error" : undefined,
    };
  }
  const aggregate = aggregateReviewDisposition(results);
  if (aggregate === "pass" || aggregate === "pass_with_warnings") {
    return {
      reviewerId: "gate",
      verdict: "pass",
      summary: reviewerVerdictSummary(results),
      findings: results.filter((result) => result.verdict === "pass").flatMap((result) =>
        result.findings.map((finding) => ({ ...finding, reviewerId: result.reviewerId }))),
      usage,
      error: aggregate === "pass_with_warnings" ? "partial_reviewer_error" : undefined,
    };
  }
  if (errors.length > 0) {
    return {
      reviewerId: "gate",
      verdict: "error",
      summary: reviewerVerdictSummary(results),
      findings: [],
      usage,
      error: errors.every((result) => result.error === "aborted") ? "aborted" : "reviewer_error",
    };
  }
  throw new Error("review aggregation produced no disposition");
}

function shouldRetainBundle(
  config: ReviewGateConfig,
  result: ReviewResult,
  reviewerResults: ReviewResult[],
): boolean {
  if (config.retainBundles === "always") {
    return true;
  }
  if (config.retainBundles !== "on-failure") {
    return false;
  }
  return result.verdict === "error" || reviewerResults.some((reviewerResult) => reviewerResult.verdict === "error");
}

function reviewerVerdictSummary(results: ReviewResult[]): string {
  const counts = new Map<ReviewResult["verdict"], number>();
  for (const result of results) {
    counts.set(result.verdict, (counts.get(result.verdict) ?? 0) + 1);
  }
  return (["needs_changes", "pass", "error"] as const)
    .filter((verdict) => counts.has(verdict))
    .map((verdict) => `${counts.get(verdict)} ${verdict}`)
    .join(", ");
}

function omitRawUsage(usage: TokenUsage): Omit<TokenUsage, "raw"> {
  const { raw: _raw, ...summary } = usage;
  return summary;
}

function reviewWasAborted(signal: AbortSignal | undefined, results: ReviewResult[]): boolean {
  return Boolean(signal?.aborted || results.some((result) => result.error === "aborted"));
}

async function recordCanceledInvocation(
  invocationDir: string,
  window: ReviewWindow | undefined,
  sessionsBeforeReview: Map<string, ReviewerSession>,
  reviewSequence: number,
  kind: "review" | "reviewer question",
  signal: AbortSignal | undefined,
  result: ReviewResult,
  invalidated = false,
): Promise<void> {
  await rm(invocationDir, { recursive: true, force: true });
  await mkdir(invocationDir, { recursive: true });
  const canceledAt = new Date().toISOString();
  const canceledBy = invalidated ? "background" : signal?.reason === "escape" || signal?.reason === "manual" ? "user"
    : signal?.reason === "user_input" ? "user_input" : "session";
  const summary = invalidated
    ? "Automatic review was deferred because background readiness changed or could not be verified. No verdict was recorded."
    : canceledBy === "user_input"
    ? `A ${kind} would have been run here but was interrupted by new user input. No verdict was recorded; the outstanding work remains pending review.`
    : canceledBy === "user"
    ? `A ${kind} would have been run here but was canceled by the user.`
    : `A ${kind} would have been run here but was canceled with the active session.`;
  await Promise.all([
    writeFile(join(invocationDir, "CANCELED.md"), `${summary}\n`, "utf8"),
    writeFile(join(invocationDir, "canceled.json"), JSON.stringify({
      reviewSequence,
      kind,
      canceledAt,
      canceledBy,
      summary,
      processSettlement: result.processSettlement,
      diagnostic: result.diagnostic,
    }, null, 2), "utf8"),
  ]);
  if (window) {
    window.reviewerSessions.clear();
    for (const [reviewerId, session] of sessionsBeforeReview) {
      window.reviewerSessions.set(reviewerId, session);
    }
  }
}

function aggregateProcessSettlement(results: ReviewResult[]): ReviewResult["processSettlement"] {
  // Missing evidence is not success; a confirmed sibling cannot mask an
  // adapter that threw before reporting its process settlement.
  return results.every((result) => result.processSettlement === "confirmed") ? "confirmed" : "unconfirmed";
}

function reviewerDiagnostics(results: ReviewResult[]): string | undefined {
  return results.filter((result) => result.diagnostic)
    .map((result) => `${result.reviewerId}: ${result.diagnostic}`).join("\n") || undefined;
}

export function abortedResult(results: ReviewResult[]): ReviewResult {
  return {
    reviewerId: "gate",
    verdict: "error",
    summary: "Review aborted.",
    findings: [],
    error: "aborted",
    processSettlement: aggregateProcessSettlement(results),
    diagnostic: reviewerDiagnostics(results),
  };
}

function aggregateUsage(results: ReviewResult[]): ReviewResult["usage"] {
  const usages = results.map((result) => result.usage).filter((usage) => usage !== undefined);
  if (usages.length === 0) {
    return undefined;
  }
  return {
    scope: "invocation",
    inputTokens: sumUsage(usages, "inputTokens"),
    totalInputTokens: sumUsage(usages, "totalInputTokens"),
    uncachedInputTokens: sumUsage(usages, "uncachedInputTokens"),
    cachedInputTokens: sumUsage(usages, "cachedInputTokens"),
    outputTokens: sumUsage(usages, "outputTokens"),
    reasoningOutputTokens: sumUsage(usages, "reasoningOutputTokens"),
    cacheWriteTokens: sumUsage(usages, "cacheWriteTokens"),
    totalTokens: sumUsage(usages, "totalTokens"),
    costTotal: sumUsage(usages, "costTotal"),
    raw: Object.fromEntries(results.map((result) => [result.reviewerId, result.usage?.raw ?? result.usage ?? null])),
  };
}

function sumUsage(usages: Array<NonNullable<ReviewResult["usage"]>>, key: keyof NonNullable<ReviewResult["usage"]>): number | undefined {
  let found = false;
  let total = 0;
  for (const usage of usages) {
    const value = usage[key];
    if (typeof value === "number") {
      found = true;
      total += value;
    }
  }
  return found ? total : undefined;
}

/**
 * Stamp gate-owned identity metadata on a freshly produced result from the
 * actual invocation configuration. Only safe values cross into persisted
 * metadata: the adapter name and a one-way fingerprint of the effective
 * reviewer config (command, args, env, and credentials are hashed internally,
 * never stored). Already-stamped values are preserved; results without an
 * invocation configuration (unavailable selections, gate aggregates) stay
 * honestly unattributed rather than inheriting a current-configuration guess.
 */
function stampReviewerIdentity(result: ReviewResult, reviewer: DeciderConfig): void {
  if (result.reviewerAdapter === undefined) result.reviewerAdapter = reviewer.adapter;
  if (result.reviewerConfigFingerprint === undefined) {
    result.reviewerConfigFingerprint = reviewerConfigFingerprint(reviewer);
  }
}
