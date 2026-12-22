import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { allocateBundleRoot, BundleInitialization, cleanupFailedBundleRoot, releaseBundleRoot } from "./bundle-initialization";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { ChangedFile, SnapshotOmission } from "./capture";
import type { ChangeIdentity } from "./schema";
import { summarizeReviewChanges } from "./change-context";
import { normalizeEvidenceEventPaths, toolOutcomeLabel, type EvidenceBundle, type EvidencePathRoots } from "./evidence";
import {
  buildReviewerPrompt,
  buildReviewerQuestionPrompt,
  buildReviewerInstructions,
  REVIEW_AUTHORIZATION_POLICY,
  REVIEW_OUTCOME_POLICY,
  REVIEW_RESPONSE_FORMAT,
  REVIEW_TEST_POLICY,
  type ImplementationGuidanceEscalation,
} from "./prompts";
import type { ReviewExchangeContext } from "./state";
import type { TokenUsage } from "./usage";

interface ReviewBundleContext {
  evidenceMethod?: import("./review-evidence").ReviewEvidenceMethod;
  dir?: string;
  reviewSequence?: number;
  exchanges?: ReviewExchangeContext[];
  cwd: string;
  workspaceRoot?: string;
  request: string;
  submittedChanges: ChangedFile[];
  sideEffectChanges?: ChangedFile[];
  patch: string;
  sideEffectPatch?: string;
  evidence?: EvidenceBundle;
  actingUsage?: TokenUsage;
  guidanceEscalation?: ImplementationGuidanceEscalation;
  changeIdentity?: ChangeIdentity;
  metadata?: Record<string, unknown>;
  snapshotOmissions?: SnapshotOmission[];
  snapshotOmissionsTruncated?: boolean;
}

export interface ReviewBundleInput extends ReviewBundleContext {}

export interface ReviewBundle {
  dir: string;
  invocationDir: string;
  prompt: string;
  bundlePrompt: string;
}

export interface ReviewerQuestionBundleInput extends ReviewBundleContext {
  question: string;
}

export async function createReviewBundle(input: ReviewBundleInput): Promise<ReviewBundle> {
  return createBundle({ kind: "review", ...input });
}

/** Prepare a revocable native Stop's artifacts privately, including when the
 * window already has a bundle. Prompt paths always name the final bundle. */
export async function stageNativeReviewBundle(input: ReviewBundleInput): Promise<{
  bundle: ReviewBundle; publish(): void; discard(): void;
}> {
  const stage = createNativeArtifactStage(input.dir);
  try {
    const bundle = await initializeBundle({ kind: "review", ...input }, stage.path, stage.work, stage.dir);
    return { bundle, publish: stage.publish, discard: stage.discard };
  } catch (error) {
    await stage.work.drain();
    stage.discard();
    throw error;
  }
}

function createNativeArtifactStage(existingDir: string | undefined) {
  const parent = existingDir === undefined ? tmpdir() : dirname(existingDir);
  const owned = allocateBundleRoot(join(parent, existingDir === undefined ? "pi-review-gate-" : ".pi-review-gate-native-"));
  let adopted = false;
  let preserve = false;
  return {
    path: owned.path,
    dir: existingDir ?? owned.path,
    work: new BundleInitialization(),
    publish() {
      if (existingDir === undefined) {
        adopted = true;
      } else {
        try {
          publishNativeArtifacts(owned.path, existingDir);
        } catch (error) {
          preserve = error instanceof NativeArtifactRollbackError;
          throw error;
        }
      }
    },
    discard() {
      if (!adopted && !preserve) cleanupFailedBundleRoot(owned);
      releaseBundleRoot(owned);
    },
  };
}

/** No awaits after the owner's check: revocation cannot interleave with the
 * handoff. Existing completed exchanges are immutable; prior invocations
 * never enter the staging directory. */
function publishNativeArtifacts(stage: string, dir: string): void {
  // Absence is optional for the no-review subset, but I/O errors are not.
  const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  const undo: Array<() => void> = [];
  const backups = join(stage, ".publish-backups");
  const ensureDirectory = (path: string): void => {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry?.isDirectory()) return;
    if (entry) throw new Error(`Unexpected native review artifact directory type: ${path}`);
    mkdirSync(path);
    undo.push(() => rmdirSync(path));
  };
  const move = (source: string, target: string): void => {
    renameSync(source, target);
    undo.push(() => {
      if (exists(source)) throw new Error(`Native review artifact rollback slot is occupied: ${source}`);
      renameSync(target, source);
    });
  };
  const saveFile = (path: string): void => {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return;
    if (!entry.isFile()) throw new Error(`Unexpected native review artifact file type: ${path}`);
    // Preserve the original relative path if manual recovery is needed.
    const backup = join(backups, relative(dir, path));
    mkdirSync(dirname(backup), { recursive: true });
    move(path, backup);
  };
  const replaceFile = (source: string, target: string): void => {
    saveFile(target);
    move(source, target);
  };
  try {
    mkdirSync(backups);
    for (const group of ["exchanges", "reviews"] as const) {
      const source = join(stage, group);
      if (!exists(source)) continue;
      const target = join(dir, group);
      ensureDirectory(target);
      for (const entry of readdirSync(source)) {
        const final = join(target, entry);
        if (group === "exchanges" && exists(join(final, ".complete"))) continue;
        if (exists(final)) throw new Error(`Native review artifact slot already exists: ${final}`);
        move(join(source, entry), final);
      }
    }
    const current = join(stage, "current");
    if (exists(current)) {
      const target = join(dir, "current");
      ensureDirectory(target);
      const files = readdirSync(current);
      for (const entry of files) replaceFile(join(current, entry), join(target, entry));
      if (!files.includes("change-identity.json")) saveFile(join(target, "change-identity.json"));
    }
    for (const file of ["request.md", "manifest.json", "REVIEW.md"]) {
      const source = join(stage, file);
      if (exists(source)) replaceFile(source, join(dir, file));
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const restore of undo.reverse()) {
      try { restore(); } catch (failure) { failures.push(failure); }
    }
    if (failures.length > 0) throw new NativeArtifactRollbackError([error, ...failures],
      `Native review publication rollback failed; backups retained at ${backups}`);
    throw error;
  }
}

class NativeArtifactRollbackError extends AggregateError {}

export async function createReviewerQuestionBundle(input: ReviewerQuestionBundleInput): Promise<ReviewBundle> {
  return createBundle({ kind: "question", ...input });
}

type CreateBundleInput =
  | ({ kind: "review" } & ReviewBundleInput)
  | ({ kind: "question" } & ReviewerQuestionBundleInput);

async function createBundle(input: CreateBundleInput): Promise<ReviewBundle> {
  // Caller-provided roots are never acquired by this invocation or eligible for failure cleanup.
  const owned = input.dir === undefined ? allocateBundleRoot(join(tmpdir(), "pi-review-gate-")) : undefined;
  const work = new BundleInitialization();
  try {
    return await initializeBundle(input, input.dir ?? owned!.path, work);
  } catch (error) {
    await work.drain();
    if (owned) cleanupFailedBundleRoot(owned);
    throw error;
  } finally {
    if (owned) releaseBundleRoot(owned);
  }
}

async function initializeBundle(input: CreateBundleInput, dir: string, work: BundleInitialization, publishedDir = dir): Promise<ReviewBundle> {
  const question = input.kind === "question";
  const reviewSequence = input.reviewSequence ?? 1;
  const invocationDir = join(dir, question ? "questions" : "reviews", sequencePath(reviewSequence));
  await work.mkdir(invocationDir, { recursive: true });
  const workspaceRoot = input.workspaceRoot ?? input.cwd;
  const pathRoots: EvidencePathRoots | undefined = input.workspaceRoot
    ? { selectedCwd: input.cwd, workspaceRoot: input.workspaceRoot }
    : undefined;
  const promptContext = {
    evidenceMethod: input.evidenceMethod,
    request: input.request,
    submittedChanges: input.submittedChanges,
    sideEffectChanges: input.sideEffectChanges ?? [],
    patch: input.patch,
    sideEffectPatch: input.sideEffectPatch,
    cwd: workspaceRoot,
    bundleDir: publishedDir,
    evidenceMarkdown: input.evidence?.markdown,
    guidanceEscalation: input.guidanceEscalation,
    changeIdentity: input.changeIdentity,
    snapshotOmissions: input.snapshotOmissions,
    snapshotOmissionsTruncated: input.snapshotOmissionsTruncated,
  };
  const prompt = `${question
    ? buildReviewerQuestionPrompt({ ...promptContext, question: input.question })
    : buildReviewerPrompt(promptContext)}${workspaceRoot !== input.cwd
      ? `\nSelected Pi/reviewer process cwd: ${input.cwd}\nSubmitted change paths are relative to the workspace root above.`
      : ""}`;
  const changedFiles = summarizeReviewChanges({
    cwd: workspaceRoot,
    submittedChanges: input.submittedChanges,
    sideEffectChanges: input.sideEffectChanges ?? [],
  });

  const writes: Array<Promise<void>> = [
    work.writeFile(join(invocationDir, "request.md"), input.request, "utf8"),
    work.writeFile(join(invocationDir, "changed-files.json"), JSON.stringify(changedFiles, null, 2), "utf8"),
    work.writeFile(join(invocationDir, "patch.diff"), input.patch, "utf8"),
    work.writeFile(join(invocationDir, "side-effect.patch.diff"), input.sideEffectPatch ?? "", "utf8"),
    work.writeFile(join(invocationDir, "metadata.json"), JSON.stringify({
      cwd: input.cwd,
      ...(workspaceRoot !== input.cwd ? { workspaceRoot } : {}),
      createdAt: new Date().toISOString(),
      ...(question ? { kind: "ask-reviewer" } : {}),
      ...(input.changeIdentity ? { changeIdentity: input.changeIdentity } : {}),
      ...input.metadata,
    }, null, 2), "utf8"),
    work.writeFile(join(invocationDir, "reviewer-context.md"), prompt, "utf8"),
    work.writeFile(join(invocationDir, "reviewer-instructions.md"), buildReviewerInstructions(input.guidanceEscalation), "utf8"),
    work.writeFile(join(invocationDir, "evidence.json"), JSON.stringify(input.evidence ?? null, null, 2), "utf8"),
    work.writeFile(join(invocationDir, "evidence.md"), input.evidence?.markdown ?? "", "utf8"),
    work.run(() => writeReviewArtifacts(invocationDir, input.submittedChanges, input.sideEffectChanges ?? [], input.evidence, work)),
    work.run(() => writeCurrentReviewFiles(dir, input.request, changedFiles, input.patch, input.sideEffectPatch ?? "", prompt, input.evidence, input.changeIdentity, work)),
    work.run(() => writeExchangeArtifacts(dir, input.dir ? (input.exchanges ?? []).slice(-1) : input.exchanges ?? [], pathRoots, work)),
    work.run(() => writeReviewIndex(dir, workspaceRoot, input.cwd, reviewSequence, input.exchanges ?? [], question, work, publishedDir)),
  ];
  if (question) {
    writes.push(work.writeFile(join(invocationDir, "question.md"), input.question, "utf8"));
  } else {
    writes.push(work.writeFile(join(invocationDir, "acting-model-usage.json"), JSON.stringify(input.actingUsage ?? null, null, 2), "utf8"));
  }
  await Promise.all(writes);

  const publishedInvocation = join(publishedDir, question ? "questions" : "reviews", sequencePath(reviewSequence));
  return {
    dir: publishedDir,
    invocationDir: publishedInvocation,
    prompt,
    bundlePrompt: buildBundlePrompt(publishedDir, publishedInvocation, question),
  };
}

export async function removeReviewBundle(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

export async function removeTransientWindowBundle(window: ReviewExchangeBundleOwner | undefined): Promise<void> {
  if (window?.bundleDir && !window.retainBundleAfterClose) {
    await removeReviewBundle(window.bundleDir);
    window.bundleDir = undefined;
  }
}

interface ReviewWindowArtifactInput {
  dir: string;
  cwd: string;
  workspaceRoot?: string;
  currentReviewSequence: number;
  exchanges: ReviewExchangeContext[];
}

export async function syncReviewWindowArtifacts(input: ReviewWindowArtifactInput): Promise<void> {
  await writeWindowArtifacts(input, input.dir);
}

/** A no-review exchange is subject to the same native ownership boundary. */
export async function syncNativeReviewWindowArtifacts(
  input: ReviewWindowArtifactInput, commit: (publish: () => void) => void,
): Promise<void> {
  const stage = createNativeArtifactStage(input.dir);
  try {
    await writeWindowArtifacts(input, stage.path, stage.work);
    commit(stage.publish);
  } finally {
    await stage.work.drain();
    stage.discard();
  }
}

async function writeWindowArtifacts(input: ReviewWindowArtifactInput, dir: string, work?: BundleInitialization): Promise<void> {
  await Promise.all([
    writeExchangeArtifacts(dir, input.exchanges.slice(-1), input.workspaceRoot
      ? { selectedCwd: input.cwd, workspaceRoot: input.workspaceRoot }
      : undefined, work),
    writeReviewIndex(dir, input.workspaceRoot ?? input.cwd, input.cwd, input.currentReviewSequence, input.exchanges, false, work, input.dir),
  ]);
}

interface ReviewExchangeBundleOwner {
  bundleDir?: string;
  retainBundleAfterClose: boolean;
}

async function writeCurrentReviewFiles(
  dir: string,
  request: string,
  changedFiles: unknown,
  patch: string,
  sideEffectPatch: string,
  prompt: string,
  evidence: EvidenceBundle | undefined,
  changeIdentity: ChangeIdentity | undefined,
  work = new BundleInitialization(),
): Promise<void> {
  const currentDir = join(dir, "current");
  await work.mkdir(currentDir, { recursive: true });
  const writes: Array<Promise<void>> = [
    work.writeFile(join(dir, "request.md"), request, "utf8"),
    work.writeFile(join(currentDir, "changed-files.json"), JSON.stringify(changedFiles, null, 2), "utf8"),
    work.writeFile(join(currentDir, "cumulative.patch"), patch, "utf8"),
    work.writeFile(join(currentDir, "side-effect.patch"), sideEffectPatch, "utf8"),
    work.writeFile(join(currentDir, "reviewer-context.md"), prompt, "utf8"),
    work.writeFile(join(currentDir, "evidence.json"), JSON.stringify(evidence ?? null, null, 2), "utf8"),
    work.writeFile(join(currentDir, "evidence.md"), evidence?.markdown ?? "", "utf8"),
  ];
  if (changeIdentity) {
    writes.push(work.writeFile(join(currentDir, "change-identity.json"), JSON.stringify(changeIdentity, null, 2), "utf8"));
  } else {
    writes.push(work.rm(join(currentDir, "change-identity.json"), { force: true }));
  }
  await Promise.all(writes);
}

async function writeExchangeArtifacts(
  dir: string, exchanges: ReviewExchangeContext[], pathRoots?: EvidencePathRoots,
  work = new BundleInitialization(),
): Promise<void> {
  for (const exchange of exchanges) {
    const evidenceEvents = normalizeEvidenceEventPaths(exchange.evidenceEvents, pathRoots);
    const artifactExchange = { ...exchange, evidenceEvents };
    const exchangeDir = join(dir, "exchanges", sequencePath(exchange.sequence));
    const metadataPath = join(exchangeDir, "metadata.json");
    const completionPath = join(exchangeDir, ".complete");
    if (await work.access(completionPath).then(() => true, () => false)) {
      continue;
    }
    await work.mkdir(exchangeDir, { recursive: true });
    await Promise.all([
      work.writeFile(metadataPath, JSON.stringify({
        sequence: exchange.sequence,
        startedAt: exchange.startedAt,
        endedAt: exchange.endedAt,
        causedByReviewSequence: exchange.causedByReviewSequence,
        causedByReviewVerdict: exchange.causedByReviewVerdict,
        reviewResponseMode: exchange.reviewResponseMode,
      }, null, 2), "utf8"),
      work.writeFile(join(exchangeDir, "submitted.patch"), exchange.workspacePatch || "(no submitted workspace changes)", "utf8"),
      work.writeFile(join(exchangeDir, "side-effects.patch"), exchange.sideEffectPatch || "(no captured side-effect changes)", "utf8"),
      work.writeFile(join(exchangeDir, "tool-events.json"), JSON.stringify(evidenceEvents, null, 2), "utf8"),
      work.writeFile(join(exchangeDir, "tool-events.md"), renderExchangeEvents(artifactExchange), "utf8"),
      work.writeFile(join(exchangeDir, "assistant-summary.md"), exchange.assistantSummaries.join("\n\n---\n\n"), "utf8"),
      work.writeFile(join(exchangeDir, "user-guidance.md"), exchange.userRequests.map((request) => request.text).join("\n\n---\n\n"), "utf8"),
      work.writeFile(join(exchangeDir, "acting-model-usage.json"), JSON.stringify(exchange.actingUsage ?? null, null, 2), "utf8"),
      work.run(() => writeReviewArtifacts(exchangeDir, exchange.workspaceChanges, exchange.sideEffectChanges, undefined, work)),
    ]);
    await work.writeFile(completionPath, "", "utf8");
  }
}

async function writeReviewIndex(
  dir: string,
  workspaceRoot: string,
  cwd: string,
  reviewSequence: number,
  exchanges: ReviewExchangeContext[],
  question: boolean,
  work = new BundleInitialization(),
  publishedDir = dir,
): Promise<void> {
  const latestExchange = exchanges.at(-1)?.sequence;
  const manifest = {
    version: 1,
    workspace: workspaceRoot,
    ...(workspaceRoot !== cwd ? { selectedCwd: cwd } : {}),
    bundleDir: publishedDir,
    currentReviewSequence: reviewSequence,
    kind: question ? "reviewer-question" : "review",
    exchangeSequences: exchanges.map((exchange) => exchange.sequence),
    latestExchange,
    entrypoint: "REVIEW.md",
    current: {
      request: "request.md",
      changedFiles: "current/changed-files.json",
      cumulativePatch: "current/cumulative.patch",
      sideEffectPatch: "current/side-effect.patch",
      evidence: "current/evidence.md",
      reviewerContext: "current/reviewer-context.md",
    },
  };
  const lines = [
    "# Review Evidence Bundle",
    "",
    `Workspace: ${workspaceRoot}`,
    ...(workspaceRoot !== cwd ? [`Selected Pi cwd: ${cwd}`] : []),
    `Current ${question ? "question" : "review"}: ${reviewSequence}`,
    `Latest completed exchange: ${latestExchange ?? "none"}`,
    "",
    "Read `request.md`, `current/changed-files.json`, and the current workspace before deciding.",
    "On the first review, start with `current/cumulative.patch`. For correction reviews, start with the latest `exchanges/<sequence>/submitted.patch`, tool events, and assistant summary, plus the immediately preceding review transmission that caused that exchange.",
    "`current/reviewer-context.md` contains the complete inlined fallback context. Do not read it by default during a correction review; use it only when the targeted artifacts and current files are insufficient.",
    "Earlier exchange directories and review results are historical evidence; the current workspace is ground truth.",
    "Do not read every earlier review pass by default. Consult older `implementing-model-transmission.md` and `delivery.json` files only when the latest correction evidence identifies a concrete unresolved dependency or contradiction.",
    "Do not inspect `sessions/`, raw model streams, invocation diagnostics, or any `reviews/<sequence>/reviewers/` and `questions/<sequence>/reviewers/` directories. Those are runtime/output artifacts, not review evidence; official prior results are in `implementing-model-transmission.md`.",
    "A numbered invocation containing `CANCELED.md` is a cancellation tombstone, not a completed reviewer result. It preserves sequence history but contributes no verdict or findings.",
    "",
    "## Exchanges",
    "",
    ...(exchanges.length > 0
      ? exchanges.map((exchange) => [
        `- Exchange ${exchange.sequence}`,
        exchange.causedByReviewSequence ? ` (response to review ${exchange.causedByReviewSequence})` : "",
        `: \`exchanges/${sequencePath(exchange.sequence)}/\``,
      ].join(""))
      : ["- None"]),
    "",
    "## Prior review invocations",
    "",
    reviewSequence > 1
      ? "Inspect the numbered `reviews/` and `questions/` directories as needed."
      : "- None",
    "",
  ];
  await Promise.all([
    work.writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8"),
    work.writeFile(join(dir, "REVIEW.md"), lines.join("\n"), "utf8"),
  ]);
}

function buildBundlePrompt(dir: string, invocationDir: string, question: boolean): string {
  return [
    `You are an independent read-only ${question ? "reviewer answering a question" : "code reviewer"}.`,
    REVIEW_AUTHORIZATION_POLICY,
    REVIEW_OUTCOME_POLICY,
    REVIEW_TEST_POLICY,
    `The authoritative evidence bundle is ${dir}.`,
    `Read ${join(dir, "REVIEW.md")} and ${join(invocationDir, "reviewer-instructions.md")} first, then follow the targeted evidence routing. Inspect the current workspace and the latest exchange files before expanding into historical or complete fallback context.`,
    "Do not inspect session/runtime streams or reviewer output directories. They are deliberately excluded from review evidence so each reviewer remains independent.",
    "Use read-only filesystem tools to inspect the evidence. If shell execution is the only filesystem interface, strictly read-only commands such as pwd, ls, find, rg, grep, sed, cat, and git status/diff/show are allowed.",
    "Never modify files, run commands with persistent side effects, use network access, or ask the primary agent for more context.",
    REVIEW_RESPONSE_FORMAT,
  ].join("\n");
}

function renderExchangeEvents(exchange: ReviewExchangeContext): string {
  if (exchange.evidenceEvents.length === 0) {
    return "(no tool events captured)\n";
  }
  return exchange.evidenceEvents.map((event) => {
    const paths = event.candidatePaths.length > 0 ? ` paths=${event.candidatePaths.join(",")}` : "";
    return `- #${event.sequence} ${event.phase} ${event.toolName}${toolOutcomeLabel(event)}${paths}: ${event.summary}`;
  }).join("\n") + "\n";
}

function sequencePath(sequence: number): string {
  return String(sequence).padStart(4, "0");
}

async function writeReviewArtifacts(
  dir: string,
  submittedChanges: ChangedFile[],
  sideEffectChanges: ChangedFile[],
  evidence: EvidenceBundle | undefined,
  work = new BundleInitialization(),
): Promise<void> {
  const writes: Array<Promise<void>> = [];
  const artifactIndex: Array<{ kind: string; path: string; artifactPath: string; omitted?: string }> = [];

  for (const change of submittedChanges) {
    writes.push(...writeChangeContent(dir, "submitted", change, artifactIndex, work));
  }
  for (const change of sideEffectChanges) {
    writes.push(...writeChangeContent(dir, "side-effect", change, artifactIndex, work));
  }
  for (const candidate of evidence?.candidates ?? []) {
    const snapshot = candidate.baselineSnapshot;
    if (!snapshot?.content) {
      artifactIndex.push({
        kind: "evidence-baseline",
        path: candidate.path,
        artifactPath: "",
        omitted: snapshot?.omittedReason ?? candidate.baseline,
      });
      continue;
    }
    const artifactPath = join("artifacts", "evidence-baseline", safeArtifactPath(candidate.path));
    writes.push(work.run(() => writeArtifact(dir, artifactPath, snapshot.content!, work)));
    artifactIndex.push({ kind: "evidence-baseline", path: candidate.path, artifactPath });
  }

  writes.push(work.run(() => writeArtifact(dir, join("artifacts", "index.json"), JSON.stringify(artifactIndex, null, 2), work)));
  await Promise.all(writes);
}

function writeChangeContent(
  dir: string,
  kind: "submitted" | "side-effect",
  change: ChangedFile,
  artifactIndex: Array<{ kind: string; path: string; artifactPath: string; omitted?: string }>,
  work: BundleInitialization,
): Array<Promise<void>> {
  const writes: Array<Promise<void>> = [];
  for (const side of ["before", "after"] as const) {
    const content = side === "before" ? change.oldContent : change.newContent;
    if (content === undefined) {
      artifactIndex.push({
        kind: `${kind}-${side}`,
        path: change.path,
        artifactPath: "",
        omitted: change.diffOmittedReason ?? "content_unavailable",
      });
      continue;
    }
    const artifactPath = join("artifacts", kind, side, safeArtifactPath(change.path));
    writes.push(work.run(() => writeArtifact(dir, artifactPath, content, work)));
    artifactIndex.push({ kind: `${kind}-${side}`, path: change.path, artifactPath });
  }
  return writes;
}

async function writeArtifact(dir: string, relativePath: string, content: string, work: BundleInitialization): Promise<void> {
  const path = join(dir, relativePath);
  await work.mkdir(dirname(path), { recursive: true });
  await work.writeFile(path, content, "utf8");
}

function safeArtifactPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const withoutRoot = normalized.startsWith("/") ? `__absolute__/${normalized.slice(1)}` : normalized;
  const readable = withoutRoot
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
    .map((part) => part.replace(/[^a-zA-Z0-9._-]+/g, "_"))
    .join("/") || "unnamed";
  const digest = createHash("sha256").update(path).digest("hex").slice(0, 12);
  return `${readable}--${digest}`;
}
