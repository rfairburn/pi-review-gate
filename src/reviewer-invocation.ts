import { cp, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { DeciderConfig } from "./config";
import type { ReviewResult } from "./schema";
import type { ModelAdapter, ReviewerSession } from "./adapters/types";
import { isCliLaunchError } from "./cli-launch-preparation";
import { deleteRecordedNativeSession } from "./execution/native-session-refs";
import { logApplicationEvent } from "./session-host/application-events";
import { describeReviewerResult, type ReviewObservation } from "./review-observation";
import type { ReviewWindow } from "./state";
import type { ReviewReadinessController } from "./review-readiness";

export async function runSingleReviewer(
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
  createAdapter: (decider: DeciderConfig, admittedPiCommand?: string) => ModelAdapter,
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

export async function publishStagedReviewerSet(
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

export async function cleanupStagedReviewers(stagedReviewers: StagedReviewerResult[]): Promise<void> {
  await Promise.all(stagedReviewers.map((staged) =>
    rm(staged.stagingDir, { recursive: true, force: true })));
}

function isCrossDeviceRename(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EXDEV";
}

function safePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, "_") || "reviewer";
}
