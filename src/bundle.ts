import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { BUNDLE_CONTENT_DIR, BundleContentStore, holdsBundleContent } from "./bundle-content-store";
import { allocateBundleRoot, BundleInitialization, cleanupFailedBundleRoot, releaseBundleRoot } from "./bundle-initialization";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { ChangedFile, SnapshotOmission } from "./capture";
import type { ChangeIdentity } from "./schema";
import { summarizeReviewChanges } from "./change-context";
import { normalizeEvidenceEventPaths, renderEvidenceMarkdown, type EvidenceBundle, type EvidenceEvent, type EvidencePathRoots } from "./evidence";
import { evidenceSnapshot, planToolHistory, priorToolHistory, toolHistoryGuide, toolIndex, type ToolHistory } from "./tool-history";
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
    // Content first: every published reference resolves from the moment it is visible.
    const content = join(stage, BUNDLE_CONTENT_DIR);
    if (exists(content)) {
      const target = join(dir, BUNDLE_CONTENT_DIR);
      ensureDirectory(target);
      for (const name of readdirSync(content)) {
        const source = join(content, name);
        // Another publication may have stored the same bytes since staging.
        if (!holdsBundleContent(join(target, name), readFileSync(source))) replaceFile(source, join(target, name));
      }
    }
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
    for (const file of ["manifest.json", "REVIEW.md"]) {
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
  const store = new BundleContentStore(dir, publishedDir, work);
  await work.mkdir(invocationDir, { recursive: true });
  const workspaceRoot = input.workspaceRoot ?? input.cwd;
  const pathRoots: EvidencePathRoots | undefined = input.workspaceRoot
    ? { selectedCwd: input.cwd, workspaceRoot: input.workspaceRoot }
    : undefined;
  const prior = await priorToolHistory(publishedDir);
  const exchanges = await unsealedExchanges(publishedDir, input.dir ? (input.exchanges ?? []).slice(-1) : input.exchanges ?? [], work);
  const invocationPath = `${question ? "questions" : "reviews"}/${sequencePath(reviewSequence)}`;
  const { history, standalone, byExchange, unreviewed } = planToolHistory(prior, exchanges, input.evidence?.events ?? [], invocationPath);
  const guide = toolHistoryGuide(history);
  const overview = input.evidence ? renderEvidenceMarkdown({
    // A question can be about an already passing change. Its bounded digest
    // should still show that evidence; only correction reviews filter it out.
    ...input.evidence, events: question ? input.evidence.events : unreviewed,
  }) : "";
  if (standalone.length) {
    const index = await toolIndex(standalone, store, dir, input.evidence!.events);
    await work.writeFile(join(invocationDir, "tool-events.json"), index, "utf8");
  }
  const promptContext = {
    evidenceMethod: input.evidenceMethod,
    request: input.request,
    submittedChanges: input.submittedChanges,
    sideEffectChanges: input.sideEffectChanges ?? [],
    patch: input.patch,
    sideEffectPatch: input.sideEffectPatch,
    cwd: workspaceRoot,
    bundleDir: publishedDir,
    evidenceMarkdown: [overview, guide].filter(Boolean).join("\n\n"),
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
    work.writeFile(join(invocationDir, "evidence.json"), JSON.stringify(evidenceSnapshot(input.evidence, history), null, 2), "utf8"),
    work.writeFile(join(invocationDir, "evidence.md"), overview, "utf8"),
    work.run(() => writeReviewArtifacts(invocationDir, input.submittedChanges, input.sideEffectChanges ?? [], input.evidence, store, work)),
    work.run(() => writeCurrentChangeIdentity(dir, input.changeIdentity, work)),
    work.run(() => writeExchangeArtifacts(dir, exchanges, pathRoots, store, work, byExchange)),
  ];
  if (question) {
    writes.push(work.writeFile(join(invocationDir, "question.md"), input.question, "utf8"));
  } else {
    writes.push(work.writeFile(join(invocationDir, "acting-model-usage.json"), JSON.stringify(input.actingUsage ?? null, null, 2), "utf8"));
  }
  await Promise.all(writes);
  await writeReviewIndex(dir, workspaceRoot, input.cwd, reviewSequence, input.exchanges ?? [], question, work, publishedDir, history, guide);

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

async function writeWindowArtifacts(input: ReviewWindowArtifactInput, dir: string, work = new BundleInitialization()): Promise<void> {
  const prior = await priorToolHistory(input.dir);
  const exchanges = await unsealedExchanges(input.dir, input.exchanges.slice(-1), work);
  const { history, byExchange } = planToolHistory(prior, exchanges, []);
  await writeExchangeArtifacts(dir, exchanges, input.workspaceRoot
    ? { selectedCwd: input.cwd, workspaceRoot: input.workspaceRoot }
    : undefined, new BundleContentStore(dir, input.dir, work), work, byExchange);
  await writeReviewIndex(dir, input.workspaceRoot ?? input.cwd, input.cwd, input.currentReviewSequence, input.exchanges,
    false, work, input.dir, history, toolHistoryGuide(history));
}

interface ReviewExchangeBundleOwner {
  bundleDir?: string;
  retainBundleAfterClose: boolean;
}

async function writeCurrentChangeIdentity(
  dir: string,
  changeIdentity: ChangeIdentity | undefined,
  work = new BundleInitialization(),
): Promise<void> {
  const currentDir = join(dir, "current");
  await work.mkdir(currentDir, { recursive: true });
  if (changeIdentity) {
    await work.writeFile(join(currentDir, "change-identity.json"), JSON.stringify(changeIdentity, null, 2), "utf8");
  } else {
    await work.rm(join(currentDir, "change-identity.json"), { force: true });
  }
}

/** Cancellation after a no-review sync can restore a sealed exchange as
 * active. Plan and write the same set: later events belong in the next
 * invocation's index, never in the immutable exchange or a sync-only claim. */
async function unsealedExchanges(
  publishedDir: string, exchanges: ReviewExchangeContext[], work: BundleInitialization,
): Promise<ReviewExchangeContext[]> {
  const open: ReviewExchangeContext[] = [];
  for (const exchange of exchanges) {
    try {
      await work.access(join(publishedDir, "exchanges", sequencePath(exchange.sequence), ".complete"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      open.push(exchange);
    }
  }
  return open;
}

async function writeExchangeArtifacts(
  dir: string, exchanges: ReviewExchangeContext[], pathRoots: EvidencePathRoots | undefined,
  store: BundleContentStore, work: BundleInitialization, byExchange: Map<number, EvidenceEvent[]>,
): Promise<void> {
  for (const exchange of exchanges) {
    const exchangeDir = join(dir, "exchanges", sequencePath(exchange.sequence));
    const metadataPath = join(exchangeDir, "metadata.json");
    const completionPath = join(exchangeDir, ".complete");
    await work.mkdir(exchangeDir, { recursive: true });
    const events = normalizeEvidenceEventPaths(byExchange.get(exchange.sequence) ?? [], pathRoots);
    const index = await toolIndex(events, store, dir, exchange.evidenceEvents);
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
      work.writeFile(join(exchangeDir, "tool-events.json"), index, "utf8"),
      work.writeFile(join(exchangeDir, "assistant-summary.md"), exchange.assistantSummaries.join("\n\n---\n\n"), "utf8"),
      work.writeFile(join(exchangeDir, "user-guidance.md"), exchange.userRequests.map((request) => request.text).join("\n\n---\n\n"), "utf8"),
      work.writeFile(join(exchangeDir, "acting-model-usage.json"), JSON.stringify(exchange.actingUsage ?? null, null, 2), "utf8"),
      work.run(() => writeReviewArtifacts(exchangeDir, exchange.workspaceChanges, exchange.sideEffectChanges, undefined, store, work)),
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
  work: BundleInitialization,
  publishedDir: string,
  toolHistory: ToolHistory,
  guide: string,
): Promise<void> {
  const latestExchange = exchanges.at(-1)?.sequence;
  const invocation = toolHistory.publication;
  const manifest = {
    version: 2,
    toolHistory,
    workspace: workspaceRoot,
    ...(workspaceRoot !== cwd ? { selectedCwd: cwd } : {}),
    bundleDir: publishedDir,
    currentReviewSequence: reviewSequence,
    kind: question ? "reviewer-question" : "review",
    exchangeSequences: exchanges.map((exchange) => exchange.sequence),
    latestExchange,
    entrypoint: "REVIEW.md",
    current: invocation && {
      request: `${invocation}/request.md`,
      changedFiles: `${invocation}/changed-files.json`,
      cumulativePatch: `${invocation}/patch.diff`,
      sideEffectPatch: `${invocation}/side-effect.patch.diff`,
      evidence: `${invocation}/evidence.md`,
      reviewerContext: `${invocation}/reviewer-context.md`,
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
    invocation ? `In \`${invocation}/\`, read \`request.md\`, \`changed-files.json\` and the \`evidence.md\` overview before deciding.` : "No active reviewer invocation. Inspect the completed exchanges below.",
    "Inspect the workspace within the disclosed evidence method; unrelated changes are not tool observations.",
    guide,
    "For retained file versions, use the invocation's `artifacts/index.json`. artifactPath is relative to that invocation.",
    "On the first review, start with the invocation's `patch.diff`. For correction reviews, start with the latest `exchanges/<sequence>/submitted.patch`, tool events, and assistant summary, plus the immediately preceding review transmission that caused that exchange.",
    "The invocation's `reviewer-context.md` contains the complete inlined fallback context. Do not read it by default during a correction review; use it only when the targeted artifacts and current files are insufficient.",
    "Earlier exchanges and review results are historical evidence, not evidence that the current workspace is unchanged.",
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

function sequencePath(sequence: number): string {
  return String(sequence).padStart(4, "0");
}

async function writeReviewArtifacts(
  dir: string,
  submittedChanges: ChangedFile[],
  sideEffectChanges: ChangedFile[],
  evidence: EvidenceBundle | undefined,
  store: BundleContentStore,
  work: BundleInitialization,
): Promise<void> {
  const writes: Array<Promise<void>> = [];
  const artifactIndex: Array<{ kind: string; path: string; artifactPath: string; omitted?: string }> = [];

  for (const change of submittedChanges) {
    writes.push(...writeChangeContent(dir, "submitted", change, artifactIndex, store));
  }
  for (const change of sideEffectChanges) {
    writes.push(...writeChangeContent(dir, "side-effect", change, artifactIndex, store));
  }
  for (const candidate of evidence?.candidates ?? []) {
    if (candidate.afterSnapshot?.content !== undefined) {
      const { path: artifactPath, written } = store.put(candidate.afterSnapshot.content, dir);
      writes.push(written);
      artifactIndex.push({ kind: "evidence-after", path: candidate.path, artifactPath });
    }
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
    const { path: artifactPath, written } = store.put(snapshot.content, dir);
    writes.push(written);
    artifactIndex.push({ kind: "evidence-baseline", path: candidate.path, artifactPath });
  }

  writes.push(work.run(async () => {
    await work.mkdir(join(dir, "artifacts"), { recursive: true });
    await work.writeFile(join(dir, "artifacts", "index.json"), JSON.stringify(artifactIndex, null, 2), "utf8");
  }));
  await Promise.all(writes);
}

function writeChangeContent(
  dir: string,
  kind: "submitted" | "side-effect",
  change: ChangedFile,
  artifactIndex: Array<{ kind: string; path: string; artifactPath: string; omitted?: string }>,
  store: BundleContentStore,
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
    const { path: artifactPath, written } = store.put(content, dir);
    writes.push(written);
    artifactIndex.push({ kind: `${kind}-${side}`, path: change.path, artifactPath });
  }
  return writes;
}
