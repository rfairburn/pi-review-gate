import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { syncDirectoryBestEffort } from "./file-publication";
import { redactSensitiveText } from "./redaction";
import { replaceFile } from "./replace-file";
import type { ReviewFinding, ReviewResult } from "./schema";
import { evidenceMethodNotice, type ReviewEvidenceMethod } from "./review-evidence";

export type ReviewTransmissionAction = "correction_required" | "passed" | "deferred" | "review_error";

export interface ReviewTransmission {
  reviewSequence: number;
  action: ReviewTransmissionAction;
  message: string;
  envelope: ReviewTransmissionEnvelope;
}

export interface ReviewTransmissionEnvelope {
  evidenceMethod?: ReviewEvidenceMethod;
  evidenceCoverageNotice?: string;
  version: 1;
  reviewSequence: number;
  intendedRecipient: "implementing_model";
  action: ReviewTransmissionAction;
  gateVerdict: ReviewResult["verdict"];
  reviewerResults: Array<{
    displayLabel: string;
    result: ReviewResult;
    findings: Array<{ id: string; finding: ReviewFinding }>;
  }>;
}

/** @internal Test-only fault and scheduling hooks for receipt persistence. */
export interface ReviewDeliveryReceiptTestHooks {
  afterRead?: (invocationDir: string) => Promise<void> | void;
  beforeRename?: (temporaryPath: string, targetPath: string) => Promise<void> | void;
}

const reviewDeliveryTails = new Map<string, Promise<void>>();
let reviewDeliveryReceiptTestHooks: ReviewDeliveryReceiptTestHooks | undefined;

/** @internal Test-only hook installation; not part of the delivery protocol. */
export function __testOnly_setReviewDeliveryReceiptHooks(hooks: ReviewDeliveryReceiptTestHooks | undefined): void {
  reviewDeliveryReceiptTestHooks = hooks;
}

/** @internal Test-only visibility into receipt serialization state. */
export function __testOnly_getReviewDeliveryReceiptTailCount(): number {
  return reviewDeliveryTails.size;
}

export function buildReviewTransmission(input: {
  evidenceMethod?: ReviewEvidenceMethod;
  evidenceCoverageNotice?: string;
  reviewSequence: number;
  gateVerdict: ReviewResult["verdict"];
  reviewerResults: ReviewResult[];
  bundleDir: string;
  action: ReviewTransmissionAction;
}): ReviewTransmission {
  const reviewerResults = input.reviewerResults.map((result) => ({
    // Results carry the label of the configuration that ran them; synthesized
    // outcomes that ran no reviewer configuration (unavailable selections,
    // gate errors) render with their raw reviewer id rather than an invented
    // current-configuration label.
    displayLabel: result.displayLabel ?? result.reviewerId,
    result,
    findings: result.findings.map((finding, index) => ({
      id: findingId(input.reviewSequence, result.reviewerId, index + 1),
      finding,
    })),
  }));
  const envelope: ReviewTransmissionEnvelope = {
    version: 1,
    reviewSequence: input.reviewSequence,
    intendedRecipient: "implementing_model",
    action: input.action,
    gateVerdict: input.gateVerdict,
    reviewerResults,
    ...(input.evidenceMethod ? { evidenceMethod: input.evidenceMethod } : {}),
    ...(input.evidenceCoverageNotice ? { evidenceCoverageNotice: input.evidenceCoverageNotice } : {}),
  };

  return {
    reviewSequence: input.reviewSequence,
    action: input.action,
    envelope,
    message: `${input.evidenceMethod ? `${evidenceMethodNotice(input.evidenceMethod)}\n\n` : ""}${input.evidenceCoverageNotice ? `${input.evidenceCoverageNotice}\n\n` : ""}${renderTransmission(envelope, input.bundleDir)}`,
  };
}

export async function writeReviewTransmission(
  invocationDir: string,
  transmission: ReviewTransmission,
): Promise<void> {
  await mkdir(invocationDir, { recursive: true });
  await Promise.all([
    writeFile(join(invocationDir, "implementing-model-transmission.md"), transmission.message, "utf8"),
    writeFile(join(invocationDir, "implementing-model-transmission.json"), JSON.stringify(transmission.envelope, null, 2), "utf8"),
  ]);
}

export async function createReviewTransmissionMessage(input: {
  evidenceMethod?: ReviewEvidenceMethod;
  evidenceCoverageNotice?: string;
  invocationDir: string;
  reviewSequence: number;
  gateVerdict: ReviewResult["verdict"];
  reviewerResults: ReviewResult[];
  bundleDir: string;
  action: ReviewTransmissionAction;
}): Promise<string> {
  const transmission = buildReviewTransmission(input);
  await writeReviewTransmission(input.invocationDir, transmission);
  return transmission.message;
}

export async function writeReviewDeliveryReceipt(
  invocationDir: string,
  action: ReviewTransmissionAction,
  message: string,
  idempotencyKey?: string,
): Promise<void> {
  const canonicalInvocationDir = resolve(invocationDir);
  const prior = reviewDeliveryTails.get(canonicalInvocationDir) ?? Promise.resolve();
  const operation = prior.catch(() => undefined).then(async () => {
    const path = join(canonicalInvocationDir, "delivery.json");
    const existing = await readFile(path, "utf8")
      .then((content) => JSON.parse(content) as { deliveries?: unknown[] })
      .catch(() => ({ deliveries: [] as unknown[] }));
    await reviewDeliveryReceiptTestHooks?.afterRead?.(canonicalInvocationDir);
    const deliveries = Array.isArray(existing.deliveries) ? existing.deliveries : [];
    const delivery: Record<string, unknown> = {
      sequence: deliveries.length + 1,
      deliveredAt: new Date().toISOString(),
      action,
      idempotencyKey,
    };
    if (deliveries.length === 0) {
      delivery.content = "implementing-model-transmission.md";
    } else {
      delivery.message = message;
    }
    deliveries.push(delivery);
    await writeReviewDeliveryReceiptAtomically(path, JSON.stringify({
      recipient: "implementing_model",
      deliveries,
    }, null, 2));
  });
  const tail = operation.catch(() => undefined);
  reviewDeliveryTails.set(canonicalInvocationDir, tail);
  try {
    await operation;
  } finally {
    if (reviewDeliveryTails.get(canonicalInvocationDir) === tail) {
      reviewDeliveryTails.delete(canonicalInvocationDir);
    }
  }
}

async function writeReviewDeliveryReceiptAtomically(path: string, content: string): Promise<void> {
  // Preserve the prior target's mode so a manually tightened delivery.json is
  // not reverted to the umask default by the next receipt write.
  const mode = await stat(path).then((s) => s.mode & 0o777).catch(() => undefined);
  const temporaryPath = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporaryPath, "wx", mode);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await reviewDeliveryReceiptTestHooks?.beforeRename?.(temporaryPath, path);
    await replaceFile(temporaryPath, path);

    // Directory fsync is not portable across all supported platforms/filesystems,
    // and a failure here must never fail a receipt whose rename already committed.
    await syncDirectoryBestEffort(dirname(path));
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export async function deliverReviewTransmission(input: {
  invocationDir: string;
  action: ReviewTransmissionAction;
  message: string;
  idempotencyKey?: string;
  deliver: () => Promise<boolean>;
}): Promise<boolean> {
  const delivered = await input.deliver();
  if (delivered) {
    await writeReviewDeliveryReceipt(input.invocationDir, input.action, input.message, input.idempotencyKey);
  }
  return delivered;
}

export async function hasReviewDeliveryReceipt(invocationDir: string, idempotencyKey: string): Promise<boolean> {
  const parsed = await readFile(join(invocationDir, "delivery.json"), "utf8")
    .then((content) => JSON.parse(content) as { deliveries?: unknown[] })
    .catch(() => undefined);
  return Boolean(parsed?.deliveries?.some((entry) =>
    typeof entry === "object" && entry !== null && "idempotencyKey" in entry
      && (entry as { idempotencyKey?: unknown }).idempotencyKey === idempotencyKey));
}

function renderTransmission(envelope: ReviewTransmissionEnvelope, bundleDir: string): string {
  const lines = [
    `Review pass ${envelope.reviewSequence} transmission for the implementing model.`,
    "",
    `Gate verdict: ${envelope.gateVerdict}`,
    actionText(envelope.action, envelope.reviewerResults.some((reviewer) => reviewer.result.verdict === "error")),
    "",
    "Every official reviewer result from this pass is included below. Passing assessments and non-blocking notes are informational; they are not hidden and do not become required corrections unless explicitly identified as required.",
    "",
    "## Reviewer results",
  ];

  for (const reviewer of envelope.reviewerResults) {
    lines.push(
      "",
      `### ${reviewer.displayLabel} — ${reviewer.result.verdict}`,
      "",
      `Summary: ${reviewer.result.summary}`,
    );
    if (reviewer.result.guidance) {
      lines.push("", "Guidance:", reviewer.result.guidance);
    }
    if (reviewer.result.error) {
      lines.push("", `Reviewer error: ${reviewer.result.error}`);
    }
    if (reviewer.result.diagnostic) {
      lines.push("", "Reviewer diagnostic:", redactSensitiveText(reviewer.result.diagnostic));
    }
    if (reviewer.findings.length === 0) {
      lines.push("", "Findings: none.");
    } else {
      lines.push("", "Findings:");
      for (const entry of reviewer.findings) {
        const location = entry.finding.line === null
          ? entry.finding.file
          : `${entry.finding.file}:${entry.finding.line}`;
        lines.push(
          "",
          `- ${entry.id} [${entry.finding.severity}] ${location}`,
          `  Issue: ${entry.finding.issue}`,
          `  Recommendation: ${entry.finding.recommendation}`,
        );
      }
    }
  }

  lines.push(
    "",
    `Complete immutable pass evidence: ${join(bundleDir, "reviews", sequencePath(envelope.reviewSequence))}`,
    "",
    "This verdict applies to the workspace snapshot reviewed in this pass. If you make additional workspace or persistent side-effect changes, they will be treated as a continuation and reviewed again.",
  );
  return lines.join("\n");
}

export function buildReviewAuthorizationMessage(input: {
  reviewSequence: number;
  bundleDir: string;
}): string {
  return [
    `Review pass ${input.reviewSequence} correction authorization for the implementing model.`,
    "",
    "The complete individual reviewer results were already disclosed in the earlier deferred transmission.",
    "Action: Correction is now authorized. Address the blocking findings, run relevant tests, and report the result.",
    "",
    `Complete immutable pass evidence: ${join(input.bundleDir, "reviews", sequencePath(input.reviewSequence))}`,
  ].join("\n");
}

function actionText(action: ReviewTransmissionAction, hasReviewerErrors = false): string {
  if (action === "correction_required") {
    return "Action: Review found blocking issues. Address the blocking findings from this pass, then run relevant tests and report the result.";
  }
  if (action === "passed") {
    return hasReviewerErrors
      ? "Action: No correction is required because at least one reviewer passed and none requested changes. Treat the failed reviewer invocation as an infrastructure warning, review the evidence below, and note that any new change will be reviewed again."
      : "Action: No correction is required. Review the observations below; you may respond or make a useful follow-up change, but any new change will be reviewed again.";
  }
  if (action === "deferred") {
    return "Action: The findings are disclosed for context, but automatic correction is deferred. Do not make a correction solely from this transmission unless continuation is authorized.";
  }
  return "Action: Review infrastructure failed or returned an incomplete result. The available reviewer material is disclosed for context; no correction is automatically required.";
}

function findingId(reviewSequence: number, reviewerId: string, findingSequence: number): string {
  return `review-${sequencePath(reviewSequence)}/${safePathSegment(reviewerId)}/finding-${sequencePath(findingSequence)}`;
}

function sequencePath(sequence: number): string {
  return String(sequence).padStart(4, "0");
}

function safePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, "_") || "reviewer";
}
