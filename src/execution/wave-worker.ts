import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { promises as fs } from "node:fs";
import { atomicWrite } from "./durable-write";
import { createExecutorAdapter } from "./adapters/factory";
import type { WorkerReviewEvidencePolicy } from "./review-evidence-policy";
import { recordObservedToolEventEvidence, recordToolEventObservability, recordToolScopeGap, type EvidenceState } from "../evidence";
import { settleReadOnlyChild } from "../capture";
import { isCleanupUnconfirmed, unlessUnconfirmed } from "../checkpoint/errors";
import { normalizeCandidate, researchWorkspaceChanges, type CandidateCommit } from "./wave-commits";
import type { WorkerWorktree } from "./wave-worktrees";
import type { WaveCaptureResult } from "./wave-repository";
import {
  DEFAULT_EXECUTION_RETRY_POLICY,
  executorAgentFingerprint,
  executorSelectionKey,
  resolvedExecutorPool,
  type ReviewGateConfig,
} from "../config";
import type { ExecutorAdapter, ExecutorLiveControl, ExecutorSession, ExecutorTurn, SubtaskProgressUpdate } from "./types";
import type { TokenUsage } from "../usage";
import { GIT_NO_LOCKS_ENV as GIT_ENV } from "./wave-validation";
import { readDetachedWorktreeFacts } from "./worktree-facts";
import { runExecutorWithRecovery, type RecoveredExecutorRun } from "./executor-recovery";
import type { ExecutorPoolAssignment } from "./executor-pool";
import {
  createOperationRecord,
  createIncident,
  markUnconfirmedCleanup,
  createReattachmentBundle,
  operationRecordPath,
  readOperationRecord,
  writeOperationRecord,
  type ExecutionIncident,
  type ExecutorAssignmentRecord,
  type OperationRecord,
  type ReattachmentBundle,
  type RecoveryCheckpoint,
} from "./operation-record";
import {
  assignExecutorToolCatalog,
  executorToolCatalogsEqual,
  normalizeExecutorToolCatalog,
  resolveExecutorToolCatalog,
  type ExecutorToolCatalog,
} from "./tool-catalog";
import { renderWorkerContractForWorker, WORKER_CORRECTION_RULE, workerContractKindFor } from "./worker-contract";

// ── path rewriting for workspace isolation ───────────────────────────────────

/**
 * Rewrite absolute paths rooted at sourceRoot to equivalent paths rooted at
 * workerRoot. Only matches the exact sourceRoot or a descendant boundary
 * (e.g., /repo-other is NOT rewritten when sourceRoot is /repo).
 *
 * This prevents the executor from following absolute source paths and writing
 * directly to the source workspace instead of the isolated worktree.
 */
export function rewriteSourcePaths(
  text: string,
  sourceRoot: string | readonly string[],
  workerRoot: string,
): string {
  const trimTrailingSeparators = (value: string): string => {
    const rootLength = parse(value).root.length;
    return value.length > rootLength ? value.replace(/[\\/]+$/, "") : value;
  };
  const escapePath = (value: string): string =>
    [...value].map((char) =>
      char === "/" || char === "\\"
        ? "[\\\\/]"
        : char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    ).join("");

  const worker = trimTrailingSeparators(workerRoot);
  const roots = [...new Set(
    (typeof sourceRoot === "string" ? [sourceRoot] : sourceRoot)
      .map(trimTrailingSeparators),
  )].sort((a, b) => b.length - a.length);

  return roots.reduce((rewritten, source) => {
    const flags = process.platform === "win32" ? "gi" : "g";
    const pattern = new RegExp(
      `(^|[^A-Za-z0-9._~\\\\/-])${escapePath(source)}(?=$|[\\\\/])`,
      flags,
    );
    return rewritten.replace(pattern, (_match, prefix: string) => `${prefix}${worker}`);
  }, text);
}

/**
 * Rewrite a WaveWorkerTask, translating absolute source-root paths to worker-root paths.
 */
export function rewriteTaskPaths(
  task: WaveWorkerTask,
  sourceRoot: string | readonly string[],
  workerRoot: string,
): WaveWorkerTask {
  return {
    title: rewriteSourcePaths(task.title, sourceRoot, workerRoot),
    instructions: rewriteSourcePaths(task.instructions, sourceRoot, workerRoot),
    acceptanceCriteria: task.acceptanceCriteria.map((c) =>
      rewriteSourcePaths(c, sourceRoot, workerRoot),
    ),
    relevantContext: task.relevantContext
      ? rewriteSourcePaths(task.relevantContext, sourceRoot, workerRoot)
      : undefined,
    backgroundKind: task.backgroundKind,
    reviewEvidencePolicy: task.reviewEvidencePolicy ? { ...task.reviewEvidencePolicy } : undefined,
    executorToolCatalog: task.executorToolCatalog ? structuredClone(task.executorToolCatalog) : undefined,
    authoritativeUpdates: task.authoritativeUpdates?.map((item) => ({
      ...item,
      instruction: rewriteSourcePaths(item.instruction, sourceRoot, workerRoot),
    })),
  };
}

/**
 * Isolation directive appended to the worker prompt to reinforce that all
 * writes must remain under the worker root. Placed AFTER task text so it
 * cannot be overridden by later task content.
 */
function isolationDirective(workerRoot: string): string {
  return [
    "",
    "Workspace isolation (authoritative):",
    `All reads, writes, commands, and verification must remain under the worker root: ${workerRoot}`,
    "The original source workspace is outside this boundary and must be treated as read-only.",
    "Absolute source-workspace paths in the request were mapped to this worker root.",
    "Never write outside the worker root, even if earlier task text names another absolute path.",
    "This is a detached-HEAD managed worktree, not a branch checkout: never check out, create, switch, or delete Git branches, and never alter Git worktree or ownership metadata.",
    "A named issue branch in the task belongs to the target capture/landing checkout; treat it as context, not a checkout instruction.",
    "The harness owns capture, checkpointing, and landing.",
  ].join("\n");
}

export function buildWaveWorkerContinuationPrompt(
  feedback: string,
  sourceRoot: string | readonly string[],
  workerRoot: string,
  options: { correctionRule?: boolean } = {},
): string {
  // #760: a continuation repeats the shared correction rule so a report-only
  // finding is satisfied by a corrected report, not a rerun. A fresh-session
  // handoff passes correctionRule: false because its full worker prompt
  // already carries the rule in the harness worker contract.
  const withRule = options.correctionRule === false || feedback.includes(WORKER_CORRECTION_RULE)
    ? feedback
    : `${WORKER_CORRECTION_RULE}\n\n${feedback}`;
  return rewriteSourcePaths(withRule, sourceRoot, workerRoot)
    + isolationDirective(workerRoot);
}

// ── types ────────────────────────────────────────────────────────────────────

/** Task input for a wave worker turn. */
export interface WaveWorkerTask {
  title: string;
  instructions: string;
  acceptanceCriteria: string[];
  relevantContext?: string;
  /** Persisted background role for recovery-bundle adoption. */
  backgroundKind?: "execute" | "research" | "inplace";
  /** Admission-captured evidence method; absence is legacy snapshot/off behavior. */
  reviewEvidencePolicy?: WorkerReviewEvidencePolicy;
  /** Canonical durable authorization and initial-activation contract. */
  executorToolCatalog?: ExecutorToolCatalog;
  /** Acknowledged steering in delivery order. Later entries supersede conflicting earlier task text. */
  authoritativeUpdates?: Array<{
    instructionId: string;
    action: "continue" | "steer";
    instruction: string;
    acknowledgedAt: string;
  }>;
}

/**
 * Reconcile the independently durable task and operation copies. A mismatch
 * between two canonical catalogs fails closed, as do unsupported pre-cutover
 * old-only shapes; a one-sided record without any catalog fields is upgraded
 * to the available canonical contract.
 */
export function synchronizeTaskAndOperationToolCatalog(task: WaveWorkerTask, operation: OperationRecord): ExecutorToolCatalog | undefined {
  const taskCatalog = normalizeExecutorToolCatalog(task);
  const operationCatalog = normalizeExecutorToolCatalog(operation);
  if (taskCatalog && operationCatalog && !executorToolCatalogsEqual(taskCatalog, operationCatalog)) {
    throw new Error("Executor tool catalog mismatch between durable task and operation records.");
  }
  const catalog = operationCatalog ?? taskCatalog;
  assignExecutorToolCatalog(task, catalog);
  assignExecutorToolCatalog(operation, catalog);
  return catalog;
}

/** Persist acknowledged steering for executors, reviewers, and restart recovery. */
export function createTaskInstructionEvidenceRecorder(
  task: WaveWorkerTask,
  artifactDir: string,
): {
  record(instruction: string, instructionId: string, action?: "continue" | "steer", acknowledgedAt?: string): Promise<void>;
  wrap(control: ExecutorLiveControl | undefined): ExecutorLiveControl | undefined;
  flush(): Promise<void>;
} {
  let tail = Promise.resolve();
  const record = (
    instruction: string,
    instructionId: string,
    action: "continue" | "steer" = "steer",
    acknowledgedAt = new Date().toISOString(),
  ): Promise<void> => {
    tail = tail.then(async () => {
      task.authoritativeUpdates ??= [];
      if (task.authoritativeUpdates.some((item) => item.instructionId === instructionId)) return;
      task.authoritativeUpdates.push({ instructionId, action, instruction, acknowledgedAt });
      await persistTaskDefinition(artifactDir, task);
    });
    return tail;
  };
  const wrap = (control: ExecutorLiveControl | undefined): ExecutorLiveControl | undefined => {
    if (!control) return undefined;
    return {
      ...control,
      steer: async (instruction, instructionId, options) => {
        const acknowledgement = await control.steer(instruction, instructionId, options);
        if (acknowledgement.status === "acknowledged") await record(instruction, instructionId);
        return acknowledgement;
      },
    };
  };
  return { record, wrap, flush: () => tail };
}

/** Update only the task definition while preserving executor metadata. */
export async function persistTaskDefinition(artifactDir: string, task: WaveWorkerTask): Promise<void> {
  const path = join(artifactDir, "task.json");
  const metadata = JSON.parse(await fs.readFile(path, "utf8")) as Record<string, unknown>;
  metadata.task = task;
  await atomicWrite(path, JSON.stringify(metadata, null, 2));
}

/** Status of a wave worker turn result. */
export type WaveWorkerStatus =
  | "completed"
  | "no_changes"
  | "executor_error"
  | "timeout"
  | "cancelled";

/** Result of running one wave worker turn. */
export interface WaveWorkerResult {
  status: WaveWorkerStatus;
  taskId: string;
  title: string;
  summary: string;
  session?: ExecutorSession;
  turn?: ExecutorTurn;
  candidate?: CandidateCommit;
  adapter: string;
  model?: string;
  /**
   * Authoritative pool assignment that actually served this turn (after any
   * failover). Callers that drive further turns must follow this value rather
   * than re-resolving from configuration.
   */
  effectiveAssignment?: ExecutorPoolAssignment;
  usage?: TokenUsage;
  error?: string;
  operationRecord?: string;
  bundle?: ReattachmentBundle;
  incidents?: ExecutionIncident[];
  checkpoint?: RecoveryCheckpoint;
  attempts?: number;
  lastExecutorTurn?: number;
}

/** Input for running a single wave worker turn. */
export interface WaveWorkerInput {
  /** The task identifier. */
  taskId: string;
  /** The task definition. */
  task: WaveWorkerTask;
  /** Wave capture result (base commit, wave root, etc.). */
  capture: WaveCaptureResult;
  /** Worker worktree (checked out at base commit). */
  worktree: WorkerWorktree;
  /** Per-worker artifact directory (must be under waveRoot, outside worktree). */
  artifactDir: string;
  /** Review gate configuration. */
  config: ReviewGateConfig;
  /** Shared, bounded evidence state for structured executor observations. */
  evidence?: EvidenceState;
  /** Canonical source root for path rewriting. */
  sourceRoot: string;
  /** Lexical aliases for the source root (for example macOS /tmp vs /private/tmp). */
  sourceRootAliases?: string[];
  /** Scoped model identifiers for reviewer resolution. Unused in the initial-turn primitive; reserved for the review/correction lifecycle. */
  scopedModels?: string[];
  /** Abort signal for cancellation. */
  signal?: AbortSignal;
  /** Progress callback. */
  onUpdate?: (update: SubtaskProgressUpdate) => void;
  /** Register live steering/interruption for the current executor turn. */
  onLiveControl?: (control: ExecutorLiveControl | undefined) => void;
  /** Atomically claim steering that could not reach the completed live turn. */
  takeDeferredSteering?: () => Promise<Array<{ instruction: string; instructionId: string }>>;
  /** Capacity lease selected by the wave scheduler. */
  executorAssignment?: ExecutorPoolAssignment;
  /** Acquire the next lower-priority executor after verified recovery fails. */
  acquireFailover?: (current: ExecutorPoolAssignment) => Promise<ExecutorPoolAssignment | undefined>;
  /**
   * #682: trusted host-admitted Pi executable for canonical Pi launches
   * (initial, failover, continuation, compaction). Runtime only: never
   * persisted. Absent keeps the default `pi` resolution; external executors
   * ignore it.
   */
  admittedPiCommand?: string;
}

/** Input for resuming a wave worker turn (continuation). */
export interface WaveWorkerContinuationInput {
  /** The task identifier. */
  taskId: string;
  /** The task definition. */
  task: WaveWorkerTask;
  /** Wave capture result (base commit, wave root, etc.). */
  capture: WaveCaptureResult;
  /** Worker worktree (checked out at base commit). */
  worktree: WorkerWorktree;
  /** Per-worker artifact directory (must be under waveRoot, outside worktree). */
  artifactDir: string;
  /** Review gate configuration. */
  config: ReviewGateConfig;
  /** Shared, bounded evidence state for structured executor observations. */
  evidence?: EvidenceState;
  /** Canonical source root for path rewriting. */
  sourceRoot: string;
  /** Lexical aliases for the source root (for example macOS /tmp vs /private/tmp). */
  sourceRootAliases?: string[];
  /** Prior durable result containing session and a candidate or verified recovery checkpoint. */
  priorResult: WaveWorkerResult;
  /** Feedback / correction text to supply to the resumed session. */
  feedback: string;
  /** Turn number (must be >= 2). */
  turn: number;
  /** Abort signal for cancellation. */
  signal?: AbortSignal;
  /** Progress callback. */
  onUpdate?: (update: SubtaskProgressUpdate) => void;
  /** Register live steering/interruption for the current executor turn. */
  onLiveControl?: (control: ExecutorLiveControl | undefined) => void;
  /** Atomically claim steering that could not reach the completed live turn. */
  takeDeferredSteering?: () => Promise<Array<{ instruction: string; instructionId: string }>>;
  /** Capacity lease selected by the wave scheduler. */
  executorAssignment?: ExecutorPoolAssignment;
  /** Acquire the next lower-priority executor after verified recovery fails. */
  acquireFailover?: (current: ExecutorPoolAssignment) => Promise<ExecutorPoolAssignment | undefined>;
  /**
   * #682: trusted host-admitted Pi executable for canonical Pi launches
   * (initial, failover, continuation, compaction). Runtime only: never
   * persisted. Absent keeps the default `pi` resolution; external executors
   * ignore it.
   */
  admittedPiCommand?: string;
  /**
   * #179: explicit same-worktree continuation (execute only). The prior result
   * may lack a candidate (no verified checkpoint); the turn runs in exactly the
   * supplied retained worktree and carries a truthful state disclosure.
   */
  inPlace?: boolean;
}

/**
 * #179: truthful disclosure for an explicit in-place continuation. It states
 * only what the harness knows: the folder was reused untouched, its current
 * state is neither checkpoint-verified nor reviewed, a failed staging attempt may have staged
 * index entries, and — for a fresh session — prior conversation/hidden state
 * is unavailable. The continuation instruction stays authoritative.
 */
export function buildInPlaceContinuationDisclosure(resumedSession: boolean): string {
  return [
    "In-place continuation (explicitly requested):",
    "This turn runs in exactly the same retained worktree the previous executor turn used. The harness did not recreate, copy, reset, check out, or clean it: tracked, untracked, and staged files are as the previous turn left them.",
    "The harness has not checkpoint-verified or reviewed the retained worktree state as it stands. A failed checkpoint staging attempt may have staged changes in the Git index; inspect the working tree and index state yourself rather than assuming either is unchanged.",
    resumedSession
      ? "Your previous executor session is being resumed."
      : "This is a fresh executor session: the previous executor's conversation, reasoning, and any other hidden session state are not available. Rely on the task text, the continuation instruction, and the current worktree contents.",
    "The continuation instruction below is authoritative. A changed successful result still needs a verified candidate, configured subtask review if enabled, and ordinary landing gates; no outcome is pre-approved.",
  ].join("\n");
}

// ── validation ───────────────────────────────────────────────────────────────

/**
 * Validate an artifact directory path against wave root and worktree
 * BEFORE creating it. This is the canonical preflight used by both
 * runWaveWorker and the lifecycle.
 */
export async function validateArtifactPath(
  artifactDir: string,
  waveRoot: string,
  worktreeRoot: string,
): Promise<void> {
  const resolved = resolve(artifactDir);
  assertPathWithin(resolved, waveRoot);
  await assertCreationPathUnderWaveRoot(resolved, waveRoot);
  await assertCreationPathOutsideWorktree(resolved, worktreeRoot);
}

/** Validate that a path stays under the wave root. */
async function assertUnderWaveRoot(path: string, waveRoot: string): Promise<void> {
  const resolvedPath = await fs.realpath(path);
  const resolvedRoot = await fs.realpath(waveRoot);
  const rel = relative(resolvedRoot, resolvedPath);
  if (rel === ".." || rel.startsWith(".." + sep) || rel === "") {
    throw new Error(
      `Path "${path}" is not under wave root "${waveRoot}".`,
    );
  }
}

/**
 * Lexical containment check: reject absolute or traversal paths before mkdir.
 */
function assertPathWithin(path: string, root: string): void {
  const rel = relative(resolve(root), resolve(path));
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
    throw new Error(`Path "${path}" is not within "${root}".`);
  }
}

/**
 * Preflight containment check before mkdir: resolve the nearest existing
 * ancestor and verify it stays under waveRoot. This prevents mkdir from
 * following symlinks outside the wave root before the post-check can reject.
 */
async function assertCreationPathUnderWaveRoot(path: string, waveRoot: string): Promise<void> {
  assertPathWithin(path, waveRoot);
  const resolvedRoot = await fs.realpath(waveRoot);
  let existing = resolve(path);
  for (;;) {
    try {
      const resolved = await fs.realpath(existing);
      const rel = relative(resolvedRoot, resolved);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
        throw new Error(`Path "${path}" is not under wave root "${waveRoot}".`);
      }
      return;
    } catch (error) {
      const nodeErr = error as NodeJS.ErrnoException;
      if (nodeErr.code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }
}

/**
 * Preflight: verify the artifact path stays outside the worktree before mkdir.
 * Uses lexical check + nearest-existing-ancestor realpath to prevent mkdir
 * from creating directories inside the worktree via symlinks.
 */
async function assertCreationPathOutsideWorktree(path: string, worktreeRoot: string): Promise<void> {
  const root = await fs.realpath(worktreeRoot);
  const lexical = relative(resolve(worktreeRoot), resolve(path));
  if (!isAbsolute(lexical) && lexical !== ".." && !lexical.startsWith(".." + sep)) {
    throw new Error(`Artifact directory "${path}" must be outside the worktree "${worktreeRoot}".`);
  }
  let existing = resolve(path);
  for (;;) {
    try {
      const resolved = await fs.realpath(existing);
      const rel = relative(root, resolved);
      if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) {
        throw new Error(`Artifact directory "${path}" must be outside the worktree "${worktreeRoot}".`);
      }
      return;
    } catch (error) {
      const nodeErr = error as NodeJS.ErrnoException;
      if (nodeErr.code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }
}

/** Validate that the artifact directory is outside the worktree (strict: not a parent either). */
async function assertArtifactOutsideWorktree(artifactDir: string, worktreeRoot: string): Promise<void> {
  const resolvedArtifact = await fs.realpath(artifactDir);
  const resolvedWorktree = await fs.realpath(worktreeRoot);
  const rel = relative(resolvedWorktree, resolvedArtifact);
  if (rel === ".." || (!rel.startsWith(".." + sep) && !rel.startsWith("/"))) {
    throw new Error(
      `Artifact directory "${artifactDir}" must be outside the worktree "${worktreeRoot}".`,
    );
  }
}

/**
 * Validate that the worktree belongs to the captured private repository.
 *
 * #781: canonical research restore reuses this read-only check. A clean
 * working tree proves nothing about Git ownership or HEAD attachment: a
 * workspace with HEAD attached to a branch is one the runner refuses, so
 * restore must refuse it too, before any pending continuation is consumed.
 */
export async function assertWorktreeBelongsToRepo(worktreeRoot: string, capture: WaveCaptureResult): Promise<void> {
  // Verify worktree is under waveRoot.
  await assertUnderWaveRoot(worktreeRoot, capture.waveRoot);

  const resolvedRepoPath = await fs.realpath(capture.repositoryPath);
  const resolvedWorktreeRoot = await fs.realpath(worktreeRoot);

  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const gitOut = async (args: string[]) => (await settleReadOnlyChild(execFileAsync("git", args, {
    cwd: worktreeRoot,
    env: { ...process.env, ...GIT_ENV },
    timeout: 30_000,
  }))).stdout.trim();

  const facts = await readDetachedWorktreeFacts(gitOut);

  // Verify the supplied path is the Git top-level.
  const topLevel = facts?.topLevel ?? await gitOut(["rev-parse", "--show-toplevel"]);
  if (await fs.realpath(resolve(worktreeRoot, topLevel)) !== resolvedWorktreeRoot) {
    throw new Error(`Worker path "${worktreeRoot}" is not a Git top-level.`);
  }

  // Verify HEAD is detached.
  const headRef = facts ? "" : await gitOut(["symbolic-ref", "--short", "HEAD"]).catch(unlessUnconfirmed(""));
  if (headRef !== "") {
    throw new Error(`Worker must use detached HEAD (on branch "${headRef}").`);
  }

  // Verify base commit ancestry.
  const head = facts?.head ?? await gitOut(["rev-parse", "HEAD"]);
  if (head !== capture.baseCommit) {
    const mergeBase = await gitOut(["merge-base", "HEAD", capture.baseCommit]);
    if (mergeBase !== capture.baseCommit) {
      throw new Error(`Worker is not based on the captured base commit.`);
    }
  }

  // Verify the common dir is exactly the private bare repository.
  const commonDir = facts?.commonDir ?? await gitOut(["rev-parse", "--git-common-dir"]);
  const resolvedCommonDir = await fs.realpath(resolve(worktreeRoot, commonDir));
  if (resolvedCommonDir !== resolvedRepoPath) {
    throw new Error(
      `Worktree at "${worktreeRoot}" does not belong to the private repository "${capture.repositoryPath}".`,
    );
  }
}

/** Validate that effectiveCwd is inside worktreeRoot (canonical check). */
async function assertEffectiveCwdInsideWorktree(effectiveCwd: string, worktreeRoot: string): Promise<void> {
  const [root, cwd] = await Promise.all([fs.realpath(worktreeRoot), fs.realpath(effectiveCwd)]);
  const rel = relative(root, cwd);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
    throw new Error(
      `Effective cwd "${effectiveCwd}" is not inside worktree root "${worktreeRoot}".`,
    );
  }
}

// ── prompt construction ──────────────────────────────────────────────────────

/**
 * Build the initial executor prompt for a wave worker turn.
 *
 * The prompt discloses that the isolated snapshot contains tracked and
 * non-ignored untracked files but no Git-ignored files, tells the model not
 * to manage commits, and pins the detached-worktree ownership contract: the
 * worker stays detached, never checks out or creates branches, and leaves
 * checkpointing and landing to the harness.
 *
 * Absolute source-root paths in the task are rewritten to worker-root paths
 * to prevent the executor from writing directly to the source workspace.
 */
export function buildWaveWorkerPrompt(
  task: WaveWorkerTask,
  sourceRoot: string | readonly string[],
  workerRoot: string,
): string {
  // Rewrite absolute source-root paths to worker-root paths.
  const rewrittenTask = rewriteTaskPaths(task, sourceRoot, workerRoot);
  const research = rewrittenTask.backgroundKind === "research";

  return [
    research
      ? "You are the isolated read-only research worker for one bounded investigation."
      : "You are the isolated implementation executor for one bounded phase.",
    research
      ? "Inspect the repository and available evidence, answer the requested questions, and do not modify the workspace."
      : "Work directly in the current workspace. Inspect the repository, implement the requested change, and verify it as the harness worker contract below requires.",
    research
      ? "Do not broaden the investigation, commit, push, or perform actions with persistent side effects."
      : "Do not broaden the task, commit, push, or modify unrelated files.",
    research
      ? "The private worktree is containment only; any detected workspace change fails this research task and is never landed."
      : "Do not manage Git commits — the workspace will be committed automatically after your changes.",
    "",
    "Workspace ownership contract (authoritative):",
    "This directory is a detached-HEAD managed worktree at a synthetic captured base commit; it is not the source/target checkout.",
    "The synthetic captured base commits the target workspace's uncommitted content into its tree; checking out any other commit resets this tree to that commit and can drop captured content that tree lacks, while conflicting local edits make the checkout refuse rather than discarding them.",
    "Creating a branch at the current commit only changes HEAD attachment, but no branch operation is permitted here either.",
    "A named issue branch in the task belongs to the target capture/landing checkout, never to this worktree: treat branch mentions as context, not checkout instructions.",
    "Never check out, create, switch, or delete Git branches here, and never alter Git worktree or ownership metadata.",
    "The harness owns capture, checkpointing, and landing; leave HEAD detached and keep your output as ordinary working-tree files.",
    "",
    "Workspace snapshot disclosure:",
    "The isolated snapshot you are working from contains tracked files and non-ignored untracked files.",
    "Git-ignored files are not present in this snapshot.",
    "",
    renderWaveWorkerTask(rewrittenTask),
    "",
    renderWorkerContractForWorker(workerContractKindFor(rewrittenTask)),
    isolationDirective(workerRoot),
  ].join("\n");
}

function renderWaveWorkerTask(task: WaveWorkerTask): string {
  const lines = [
    `Subtask: ${task.title}`,
    "",
    task.instructions,
    "",
    "Acceptance criteria:",
    ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    ...(task.relevantContext ? ["", "Relevant context:", task.relevantContext] : []),
  ];
  if (task.authoritativeUpdates?.length) {
    lines.push(
      "",
      "Acknowledged task updates (authoritative, in delivery order):",
      "Later updates supersede any conflicting original instruction or acceptance criterion.",
      ...task.authoritativeUpdates.map((item) => `- [${item.action}:${item.instructionId}] ${item.instruction}`),
    );
  }
  return lines.join("\n");
}

// ── progress helpers ─────────────────────────────────────────────────────────

function reportProgress(
  input: WaveWorkerInput,
  update: Omit<SubtaskProgressUpdate, "subtaskId">,
): void {
  input.onUpdate?.({ subtaskId: input.taskId, ...update });
}

// ── main execution ───────────────────────────────────────────────────────────

interface PoolRunResult {
  adapter?: ExecutorAdapter;
  recovered: RecoveredExecutorRun;
  /** Assignment that actually served the final turn (after any failover). */
  effectiveAssignment?: ExecutorPoolAssignment;
}

function configuredAssignment(config: ReviewGateConfig): ExecutorPoolAssignment | undefined {
  const entry = resolvedExecutorPool(config)[0];
  return entry ? { entry, priority: 0 } : undefined;
}

function beginAssignment(
  operation: OperationRecord,
  assignment: ExecutorPoolAssignment,
  reason: ExecutorAssignmentRecord["reason"],
  config: ReviewGateConfig,
): ExecutorAssignmentRecord {
  operation.executorEntryId = assignment.entry.entryId;
  operation.executorPriority = assignment.priority;
  operation.executorSelection = assignment.entry.selection;
  // Refresh the resolved-identity fingerprint on every assignment so the
  // record always describes what created the current session.
  operation.executorAgentFingerprint = executorAgentFingerprint(config, assignment.entry.selection);
  const record: ExecutorAssignmentRecord = {
    entryId: assignment.entry.entryId,
    priority: assignment.priority,
    selection: assignment.entry.selection,
    generation: operation.generation,
    reason,
    startedAt: new Date().toISOString(),
  };
  operation.assignments.push(record);
  return record;
}

function finishAssignment(
  assignment: ExecutorAssignmentRecord,
  outcome: NonNullable<ExecutorAssignmentRecord["outcome"]>,
): void {
  assignment.endedAt = new Date().toISOString();
  assignment.outcome = outcome;
}

function checkpointHandoffPrompt(
  originalPrompt: string,
  recovered: RecoveredExecutorRun,
): string {
  const checkpoint = recovered.checkpoint;
  return [
    "Executor handoff (authoritative):",
    "A prior executor exhausted its recovery attempts. Continue this same task in the existing isolated worktree.",
    "Inspect and preserve useful work already present. Do not reset, discard, or recreate changes merely because the native conversation changed.",
    checkpoint
      ? `Verified checkpoint: ${checkpoint.commitSha} (${checkpoint.ref}); changed paths: ${checkpoint.changedPaths.join(", ") || "none"}.`
      : "No prior file changes were produced before executor initialization failed.",
    `Prior executor failure: ${recovered.error ?? "unknown executor failure"}`,
    "",
    "Original task and current instructions:",
    originalPrompt,
  ].join("\n");
}

async function runWithPoolFailover(input: {
  worker: WaveWorkerInput | WaveWorkerContinuationInput;
  operation: OperationRecord;
  assignment: ExecutorPoolAssignment;
  prompt: string;
  handoffPrompt: string;
  startingTurn: number;
  session?: ExecutorSession;
  reason: ExecutorAssignmentRecord["reason"];
  resolvedArtifactDir: string;
}): Promise<PoolRunResult> {
  let assignment = input.assignment;
  let prompt = input.prompt;
  let session = input.session;
  let startingTurn = input.startingTurn;
  let reason = input.reason;

  // A failover must be explicit: the activity stream records which executor
  // is being replaced by which, and every later turn follows the successor.
  const announceFailover = (from: ExecutorPoolAssignment, to: ExecutorPoolAssignment): void => {
    reportProgress(input.worker, {
      phase: "executing",
      message: `executor failover: ${from.entry.entryId} -> ${to.entry.entryId} after a recorded failure; continuing from the verified checkpoint in a new session`,
      artifactDir: input.resolvedArtifactDir,
      executorEntryId: to.entry.entryId,
      executorSelection: { ...to.entry.selection },
    });
  };

  for (;;) {
    const assignmentRecord = beginAssignment(input.operation, assignment, reason, input.worker.config);
    let adapter: ExecutorAdapter | undefined;
    try {
      adapter = createExecutorAdapter(input.worker.config, assignment.entry.selection, {
        admittedPiCommand: input.worker.admittedPiCommand,
      });
      if (input.worker.evidence) {
        recordToolEventObservability(input.worker.evidence, adapter.kind, adapter.toolEventObservability ?? {
          mode: "unavailable",
          description: "This executor adapter does not expose a structured tool-event stream; tool-level write paths are not observed.",
        });
      }
      input.operation.adapter = adapter.kind;
      input.operation.model = adapter.model;
      await writeOperationRecord(input.operation);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to create executor adapter.";
      const incident = createIncident({
        attempt: input.operation.attempts.length,
        generation: input.operation.generation,
        cause: "provider_error",
        stage: "adapter_initialization",
        message,
        retryable: true,
      });
      input.operation.incidents.push(incident);
      finishAssignment(assignmentRecord, "failed");
      let checkpoint = input.operation.checkpoint;
      try {
        // Honor the durable operation checkpoint (if any) as the prior
        // candidate identity; its ref is verified strictly read-only.
        const priorCheckpoint = input.operation.checkpoint
          ? {
            commitSha: input.operation.checkpoint.commitSha,
            treeSha: input.operation.checkpoint.treeSha,
            ref: input.operation.checkpoint.ref,
          }
          : undefined;
        const candidate = await normalizeCandidate(
          input.worker.capture,
          input.worker.worktree.worktreeRoot,
          input.worker.taskId,
          input.worker.task.title,
          priorCheckpoint,
        );
        checkpoint = await checkpointCandidate(input.worker.capture, input.worker.taskId, candidate);
        input.operation.checkpoint = checkpoint;
      } catch (checkpointError) {
        markUnconfirmedCleanup(incident, checkpointError);
        incident.retryable = false;
        incident.terminalCode = "recovery_state_corrupt_or_unverifiable";
        incident.message = `${message}; the recovery checkpoint could not be created or verified. ${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)}`;
        input.operation.state = "failed_critical";
        await writeOperationRecord(input.operation);
        return {
          recovered: {
            status: "critical",
            error: incident.message,
            lastTurnNumber: Math.max(0, startingTurn - 1),
            checkpoint,
            incidents: [incident],
          },
        };
      }
      await writeOperationRecord(input.operation);
      const recovered: RecoveredExecutorRun = {
        status: "failed",
        error: message,
        lastTurnNumber: Math.max(0, startingTurn - 1),
        checkpoint,
        incidents: [incident],
      };
      const next = await input.worker.acquireFailover?.(assignment);
      if (!next) {
        input.operation.state = "paused_recoverable";
        await writeOperationRecord(input.operation);
        return { recovered, effectiveAssignment: assignment };
      }
      incident.resolvedAt = new Date().toISOString();
      incident.resolution = "executor_pool_failover";
      announceFailover(assignment, next);
      input.operation.generation += 1;
      input.operation.session = undefined;
      assignment = next;
      prompt = checkpointHandoffPrompt(input.handoffPrompt, recovered);
      session = undefined;
      reason = "failover";
      continue;
    }

    reportProgress(input.worker, {
      phase: "executing",
      message: `executor turn ${startingTurn} running`,
      artifactDir: input.resolvedArtifactDir,
      adapter: adapter.kind,
      model: adapter.model,
      executorTurn: startingTurn,
      executorEntryId: assignment.entry.entryId,
      executorSelection: { ...assignment.entry.selection },
    });

    const executorToolCatalog = resolveExecutorToolCatalog(input.worker.task);
    const recovered = await runExecutorWithRecovery({
      adapter,
      request: {
        cwd: input.worker.worktree.effectiveCwd,
        artifactDir: input.resolvedArtifactDir,
        workspaceAccess: input.worker.task.backgroundKind === "research" ? "read-only" : "workspace-write",
        executorToolCatalog,
        signal: input.worker.signal,
        // The `"attention"` copy is the passive mirror of the `onAttention`
        // notice below; projecting it here would report the notice twice.
        onUpdate: (message, kind) => kind === "attention" ? undefined : reportProgress(input.worker, {
          phase: "executing",
          message,
          artifactDir: input.resolvedArtifactDir,
          adapter: adapter!.kind,
          model: adapter!.model,
        }),
        // #596 part 2: an actionable adapter notice rides the same progress
        // path, flagged so the lifecycle wakes the orchestrator for it instead
        // of leaving it as quiet-mode-suppressed activity.
        onAttention: (message) => reportProgress(input.worker, {
          phase: "executing",
          message,
          artifactDir: input.resolvedArtifactDir,
          adapter: adapter!.kind,
          model: adapter!.model,
          attention: true,
        }),
        onLiveControl: input.worker.onLiveControl,
        onToolScopeGap: () => {
          if (input.worker.evidence) recordToolScopeGap(input.worker.evidence, adapter!.kind);
        },
        onToolObservation: input.worker.evidence
          ? (event) => { recordObservedToolEventEvidence({
            state: input.worker.evidence!,
            cwd: input.worker.worktree.effectiveCwd,
            selectedRoot: input.worker.worktree.worktreeRoot,
            adapter: adapter!.kind,
            stage: event.stage,
            extensionTool: event.extensionTool,
            toolName: event.toolName,
            observationId: event.observationId,
            childAgentId: event.childAgentId,
            toolInput: event.toolInput,
            result: event.result,
            isError: event.isError,
            identityOnly: event.identityOnly,
          }); }
          : undefined,
      },
      prompt,
      startingTurn,
      session,
      capture: input.worker.capture,
      worktree: input.worker.worktree,
      taskId: input.worker.taskId,
      title: input.worker.task.title,
      retryPolicy: input.worker.config.execution?.retryPolicy ?? DEFAULT_EXECUTION_RETRY_POLICY,
      operation: input.operation,
      onRetry: (message, executorTurn) => reportProgress(input.worker, {
        phase: "executing",
        message,
        artifactDir: input.resolvedArtifactDir,
        adapter: adapter!.kind,
        model: adapter!.model,
        executorTurn,
      }),
      // #93: forward the delivery-boundary dispatch capture into the
      // existing progress/event path; parent cards consume `update.dispatch`.
      onDispatch: (record) => reportProgress(input.worker, {
        phase: "executing",
        message: `executor dispatch delivered: turn ${record.executorTurn}`
          + `${record.adapter ? ` via ${record.adapter}` : ""}`
          + "; exact sent prompt, isolated worker worktree, and captured base recorded at the transport delivery boundary",
        artifactDir: input.resolvedArtifactDir,
        adapter: record.adapter,
        model: record.model,
        executorTurn: record.executorTurn,
        dispatch: record,
      }),
    });

    if (recovered.status === "completed") {
      finishAssignment(assignmentRecord, "completed");
      await writeOperationRecord(input.operation);
      return { adapter, recovered, effectiveAssignment: assignment };
    }
    if (recovered.status === "cancelled") {
      finishAssignment(assignmentRecord, "cancelled");
      await writeOperationRecord(input.operation);
      return { adapter, recovered, effectiveAssignment: assignment };
    }
    finishAssignment(assignmentRecord, "failed");
    if (recovered.status === "critical" || !recovered.checkpoint?.verified) {
      const publication = writeOperationRecord(input.operation);
      if (recovered.status === "critical" && input.operation.owner?.status === "active") {
        // Recovery retained an uncertain child/persistence owner. Keep the
        // assignment snapshot ordered without rejoining its blocked write tail.
        void publication.catch(() => undefined);
      } else {
        await publication;
      }
      return { adapter, recovered, effectiveAssignment: assignment };
    }

    const next = await input.worker.acquireFailover?.(assignment);
    if (!next) {
      await writeOperationRecord(input.operation);
      return { adapter, recovered, effectiveAssignment: assignment };
    }
    for (const incident of recovered.incidents) {
      if (!incident.resolvedAt) {
        incident.resolvedAt = new Date().toISOString();
        incident.resolution = "verified_checkpoint_failover";
      }
    }
    announceFailover(assignment, next);
    input.operation.generation += 1;
    input.operation.session = undefined;
    assignment = next;
    prompt = checkpointHandoffPrompt(input.handoffPrompt, recovered);
    session = undefined;
    startingTurn = recovered.lastTurnNumber + 1;
    reason = "failover";
    await writeOperationRecord(input.operation);
  }
}

/**
 * Run exactly one initial wave executor turn.
 *
 * This function:
 * 1. Validates and creates the artifact directory (under waveRoot, outside worktree).
 * 2. Creates the configured executor adapter.
 * 3. Runs one executor turn in the worker's effective cwd.
 * 4. Writes task/executor artifacts in the worker-only artifact root.
 * 5. Normalizes the final tree with normalizeCandidate.
 * 6. Returns a typed result with executor session/turn, candidate, adapter/model,
 *    summary, and explicit status.
 *
 * This function does NOT:
 * - Review or pin accepted refs.
 * - Mutate parent state.
 * - Clean the worktree.
 * - Implement scheduling.
 */
export async function runWaveWorker(input: WaveWorkerInput): Promise<WaveWorkerResult> {
  const { taskId, task, capture, worktree, artifactDir, config, sourceRoot, sourceRootAliases } = input;
  normalizeExecutorToolCatalog(task);

  // ── Validate artifact directory (before mkdir) ──
  const resolvedArtifactDir = resolve(artifactDir);

  // Lexical containment check before mkdir.
  assertPathWithin(resolvedArtifactDir, capture.waveRoot);

  // Preflight: verify existing path components stay under waveRoot.
  await assertCreationPathUnderWaveRoot(resolvedArtifactDir, capture.waveRoot);

  // Preflight: verify artifact stays outside worktree before mkdir.
  await assertCreationPathOutsideWorktree(resolvedArtifactDir, worktree.worktreeRoot);

  // Ensure artifact directory exists.
  await mkdir(resolvedArtifactDir, { recursive: true });

  // Post-mkdir: verify canonical paths.
  await assertUnderWaveRoot(resolvedArtifactDir, capture.waveRoot);
  await assertArtifactOutsideWorktree(resolvedArtifactDir, worktree.worktreeRoot);

  // ── Validate worktree ownership (before executor) ──
  await assertEffectiveCwdInsideWorktree(worktree.effectiveCwd, worktree.worktreeRoot);
  await assertWorktreeBelongsToRepo(worktree.worktreeRoot, capture);

  const assignment = input.executorAssignment ?? configuredAssignment(config);
  if (!assignment) {
    return {
      status: "executor_error",
      taskId,
      title: task.title,
      summary: "No executor pool is configured.",
      adapter: "none",
      error: "No executor pool is configured.",
    };
  }

  reportProgress(input, {
    phase: "starting",
    message: "wave worker starting executor",
    artifactDir: resolvedArtifactDir,
  });

  // ── Write task metadata ──
  await atomicWrite(
    join(resolvedArtifactDir, "task.json"),
    JSON.stringify({
      version: 1,
      taskId,
      task,
      executorEntryId: assignment.entry.entryId,
      executorPriority: assignment.priority,
      executorSelection: assignment.entry.selection,
      startedAt: new Date().toISOString(),
    }, null, 2),
  );

  // ── Build prompt with path rewriting and isolation directive ──
  const prompt = buildWaveWorkerPrompt(
    task,
    [sourceRoot, ...(sourceRootAliases ?? [])],
    worktree.worktreeRoot,
  );

  const operation = createOperationRecord({
    waveId: capture.waveId,
    taskId,
    title: task.title,
    worktreeRoot: worktree.worktreeRoot,
    effectiveCwd: worktree.effectiveCwd,
    artifactDir: resolvedArtifactDir,
    retryBudget: config.execution?.retryPolicy?.maxRetries ?? DEFAULT_EXECUTION_RETRY_POLICY.maxRetries,
    executorToolCatalog: normalizeExecutorToolCatalog(task),
  });
  await writeOperationRecord(operation);

  const poolRun = await runWithPoolFailover({
    worker: input,
    operation,
    assignment,
    prompt,
    handoffPrompt: prompt,
    startingTurn: 1,
    reason: "initial",
    resolvedArtifactDir,
  });
  const { recovered } = poolRun;
  const adapter = poolRun.adapter;
  const adapterKind = adapter?.kind ?? "none";
  const commonFailure = {
    taskId,
    title: task.title,
    summary: recovered.error ?? "Executor failed.",
    effectiveAssignment: poolRun.effectiveAssignment,
    session: recovered.turn?.session,
    turn: recovered.turn,
    adapter: adapterKind,
    model: adapter?.model,
    usage: recovered.turn?.usage,
    error: recovered.error ?? "Executor failed.",
    operationRecord: operationRecordPath(resolvedArtifactDir),
    bundle: createReattachmentBundle(operation, capture.waveRoot),
    incidents: operation.incidents,
    checkpoint: recovered.checkpoint,
    attempts: operation.attempts.length,
    lastExecutorTurn: recovered.lastTurnNumber,
  };
  if (recovered.status !== "completed" || !recovered.turn) {
    return {
      status: recovered.status === "cancelled" ? "cancelled" : recovered.error?.includes("timed out") ? "timeout" : "executor_error",
      ...commonFailure,
    };
  }
  if (!adapter) {
    return { status: "executor_error", ...commonFailure, adapter: "none", error: "Executor completed without an adapter record." };
  }
  const turn = recovered.turn;

  // ── Normalize the candidate ──
  reportProgress(input, {
    phase: "completing",
    message: "normalizing candidate",
    artifactDir: resolvedArtifactDir,
    adapter: adapter.kind,
    model: adapter.model,
  });

  let candidate: CandidateCommit;
  try {
    candidate = await normalizeCandidate(
      capture,
      worktree.worktreeRoot,
      taskId,
      task.title,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Candidate normalization failed.";
    operation.state = "failed_critical";
    operation.incidents.push(markUnconfirmedCleanup(createIncident({
      attempt: operation.attempts.length,
      generation: operation.generation,
      cause: "workspace_error",
      stage: "checkpointing",
      message,
      retryable: false,
      terminalCode: "recovery_state_corrupt_or_unverifiable",
    }), error));
    await writeOperationRecord(operation);
    return {
      status: "executor_error",
      taskId,
      title: task.title,
      summary: message,
      effectiveAssignment: poolRun.effectiveAssignment,
      session: turn.session,
      turn,
      adapter: adapter.kind,
      model: adapter.model,
      usage: turn.usage,
      error: message,
      operationRecord: operationRecordPath(resolvedArtifactDir),
      bundle: createReattachmentBundle(operation, capture.waveRoot),
      incidents: operation.incidents,
      checkpoint: operation.checkpoint,
      attempts: operation.attempts.length,
      lastExecutorTurn: recovered.lastTurnNumber,
    };
  }

  operation.checkpoint = await checkpointTurn(operation, capture, taskId, candidate);
  operation.session = turn.session;
  operation.state = "completed";
  await writeOperationRecord(operation);

  // ── Write completion artifact ──
  const result: WaveWorkerResult = candidate.differsFromBase
    ? {
      status: "completed",
      effectiveAssignment: poolRun.effectiveAssignment,
      taskId,
      title: task.title,
      summary: turn.text,
      session: turn.session,
      turn,
      candidate,
      adapter: adapter.kind,
      model: adapter.model,
      usage: turn.usage,
      operationRecord: operationRecordPath(resolvedArtifactDir),
      bundle: createReattachmentBundle(operation, capture.waveRoot),
      incidents: operation.incidents,
      checkpoint: operation.checkpoint,
      attempts: operation.attempts.length,
      lastExecutorTurn: recovered.lastTurnNumber,
    }
    : {
      status: "no_changes",
      effectiveAssignment: poolRun.effectiveAssignment,
      taskId,
      title: task.title,
      summary: turn.text,
      session: turn.session,
      turn,
      candidate,
      adapter: adapter.kind,
      model: adapter.model,
      usage: turn.usage,
      operationRecord: operationRecordPath(resolvedArtifactDir),
      bundle: createReattachmentBundle(operation, capture.waveRoot),
      incidents: operation.incidents,
      checkpoint: operation.checkpoint,
      attempts: operation.attempts.length,
      lastExecutorTurn: recovered.lastTurnNumber,
    };

  await writeFile(
    join(resolvedArtifactDir, "completion.json"),
    JSON.stringify({
      version: 1,
      status: result.status,
      taskId,
      title: task.title,
      summary: result.summary,
      adapter: adapter.kind,
      model: adapter.model,
      candidateRef: candidate.candidateRef,
      commitSha: candidate.commitSha,
      differsFromBase: candidate.differsFromBase,
      completedAt: new Date().toISOString(),
    }, null, 2),
    "utf8",
  );

  reportProgress(input, {
    phase: "completing",
    message: result.status === "completed"
      ? "wave worker completed with changes"
      : "wave worker completed with no changes",
    artifactDir: resolvedArtifactDir,
    adapter: adapter.kind,
    model: adapter.model,
  });

  return result;
}

// ── continuation (resume) ───────────────────────────────────────────────────

/**
 * Resume a wave worker turn with feedback from a prior review.
 *
 * Given the same capture/worktree/task/artifact/config plus a prior durable
 * WaveWorkerResult, prompt text, and turn number >= 2,
 * this function:
 * 1. Revalidates the isolated paths/worktree.
 * 2. Recreates the configured adapter.
 * 3. Resumes the exact executor session when available, or hands the verified
 *    checkpoint and full task context to a fresh executor session.
 * 4. Handles cancellation/timeout/nonzero/empty response with typed statuses.
 * 5. Re-normalizes the final tree against the immutable base using the prior candidate.
 * 6. Returns the same WaveWorkerResult shape with the new turn/session/candidate.
 *
 * This function does NOT:
 * - Make review decisions.
 * - Generate transmission.
 * - Pin accepted refs.
 * - Implement scheduling.
 */
/**
 * #781: the no-candidate research continuation policy, shared with restore.
 *
 * A research continuation with no prior candidate resumes from the recovery
 * checkpoint recorded in the operation record AND the one recorded in the
 * prior durable result; both must be verified, unchanged, and identical. The
 * continuation runner applies this before it can deliver anything, and restore
 * applies the same read-only predicate so an unusable pair is refused before
 * the pending instruction is ever cleared.
 */
export function requireResearchContinuationCheckpoint(
  checkpoint: RecoveryCheckpoint | undefined,
  resultCheckpoint: RecoveryCheckpoint | undefined,
): RecoveryCheckpoint {
  if (
    !checkpoint?.verified
    || !resultCheckpoint?.verified
    || checkpoint.differsFromBase
    || resultCheckpoint.differsFromBase
    || checkpoint.changedPaths.length > 0
    || resultCheckpoint.changedPaths.length > 0
  ) {
    throw new Error("Research continuation without a candidate requires an unchanged verified recovery checkpoint.");
  }
  if (
    checkpoint.checkpointId !== resultCheckpoint.checkpointId
    || checkpoint.commitSha !== resultCheckpoint.commitSha
    || checkpoint.treeSha !== resultCheckpoint.treeSha
    || checkpoint.ref !== resultCheckpoint.ref
  ) {
    throw new Error("Research continuation recovery checkpoint does not match the prior durable result.");
  }
  return checkpoint;
}

/**
 * #781: the runner's unchanged-worktree guard, shared with restore.
 *
 * A pinned, verified checkpoint proves the committed contents, not the state of
 * the retained private worktree the continuation runs in. The continuation
 * runner refuses a changed workspace before doing any work, and restore applies
 * the same read-only check so a dirty worktree never consumes a pending
 * instruction on a continuation that cannot run.
 */
export async function requireUnchangedResearchWorkspace(worktreeRoot: string): Promise<void> {
  const changes = await researchWorkspaceChanges(worktreeRoot);
  if (changes.length > 0) {
    throw new Error(
      `Research continuation refused because its private workspace changed after the prior turn: ${changes.slice(0, 20).join(", ")}.`,
    );
  }
}

export async function resumeWaveWorker(input: WaveWorkerContinuationInput): Promise<WaveWorkerResult> {
  const { taskId, task, capture, worktree, artifactDir, config, sourceRoot, sourceRootAliases, priorResult, feedback, turn } = input;

  // ── Validate prior result ──
  const research = task.backgroundKind === "research";
  const inPlace = input.inPlace === true;
  if (inPlace && research) {
    throw new Error("In-place continuation applies only to execute tasks.");
  }
  if (!priorResult.candidate && !research && !inPlace) {
    throw new Error("Continuation requires a prior result with a candidate.");
  }
  if (turn < 2) {
    throw new Error(`Continuation turn must be >= 2, got ${turn}.`);
  }

  // ── Validate artifact directory (reuse same checks) ──
  const resolvedArtifactDir = resolve(artifactDir);
  assertPathWithin(resolvedArtifactDir, capture.waveRoot);
  await assertCreationPathUnderWaveRoot(resolvedArtifactDir, capture.waveRoot);
  await assertCreationPathOutsideWorktree(resolvedArtifactDir, worktree.worktreeRoot);
  await mkdir(resolvedArtifactDir, { recursive: true });
  await assertUnderWaveRoot(resolvedArtifactDir, capture.waveRoot);
  await assertArtifactOutsideWorktree(resolvedArtifactDir, worktree.worktreeRoot);

  // ── Validate worktree ownership ──
  await assertEffectiveCwdInsideWorktree(worktree.effectiveCwd, worktree.worktreeRoot);
  await assertWorktreeBelongsToRepo(worktree.worktreeRoot, capture);

  const operation = await readOperationRecord(operationRecordPath(resolvedArtifactDir));
  synchronizeTaskAndOperationToolCatalog(task, operation);

  let continuationCandidate = priorResult.candidate;
  if (research) {
    await requireUnchangedResearchWorkspace(worktree.worktreeRoot);
    if (!continuationCandidate) {
      const checkpoint = requireResearchContinuationCheckpoint(operation.checkpoint, priorResult.checkpoint);
      continuationCandidate = await normalizeCandidate(
        capture,
        worktree.worktreeRoot,
        taskId,
        task.title,
        {
          commitSha: checkpoint.commitSha,
          treeSha: checkpoint.treeSha,
          ref: checkpoint.ref,
        },
      );
      if (continuationCandidate.differsFromBase) {
        throw new Error("Research continuation recovery checkpoint differs from the captured read-only base.");
      }
    }
  }
  if (!continuationCandidate && !inPlace) {
    throw new Error("Continuation requires a prior result with a candidate.");
  }

  operation.state = "running";
  const priorExecutorSelection = operation.executorSelection;
  // Canonical resume semantics: the caller's capacity lease wins; otherwise
  // the configured default resource serves the turn. Recorded prior
  // assignments never steer resume — a recorded selection that differs from
  // the effective assignment is handled by the changed-assignment
  // announcement below, which starts a new session from the durable
  // checkpoint.
  const assignment = input.executorAssignment ?? configuredAssignment(config);
  if (!assignment) {
    return {
      status: "executor_error",
      taskId,
      title: task.title,
      summary: "No executor pool is configured.",
      adapter: "none",
      error: "No executor pool is configured.",
    };
  }

  reportProgress(input, {
    phase: "correcting",
    message: `resuming executor turn ${turn}`,
    artifactDir: resolvedArtifactDir,
    executorEntryId: assignment.entry.entryId,
    executorSelection: { ...assignment.entry.selection },
  });

  // ── Resume the exact executor session ──
  // #179: in place, the resumed-session prompt and the fresh-session handoff
  // each carry their own truthful disclosure (a failed resume falls back to
  // the handoff, which must not claim the old session survived).
  const rewrittenFeedback = buildWaveWorkerContinuationPrompt(
    inPlace ? `${buildInPlaceContinuationDisclosure(true)}\n\n${feedback}` : feedback,
    [sourceRoot, ...(sourceRootAliases ?? [])],
    worktree.worktreeRoot,
  );

  const handoffPrompt = [
    buildWaveWorkerPrompt(task, [sourceRoot, ...(sourceRootAliases ?? [])], worktree.worktreeRoot),
    "",
    "Current continuation instructions:",
    buildWaveWorkerContinuationPrompt(
      inPlace ? `${buildInPlaceContinuationDisclosure(false)}\n\n${feedback}` : feedback,
      [sourceRoot, ...(sourceRootAliases ?? [])],
      worktree.worktreeRoot,
      { correctionRule: false },
    ),
  ].join("\n");
  const newSessionOrigin = inPlace ? "in the same retained worktree" : "from the durable checkpoint";
  // Session compatibility is proven by the durable record: a persisted
  // session may only be resumed when the recorded executor selection matches
  // the effective assignment, and — for external agents, whose id is a
  // mutable handle into the agent catalog — when that id still resolves to
  // the same adapter/command/model fingerprint recorded at session creation.
  // A missing recorded selection or fingerprint (legacy or corrupted records)
  // cannot be verified and must fail closed to a new session with an explicit
  // announcement.
  const selectionChanged = priorExecutorSelection !== undefined
    && executorSelectionKey(priorExecutorSelection) !== executorSelectionKey(assignment.entry.selection);
  const selectionUnrecorded = priorExecutorSelection === undefined;
  const resolutionDrifted = !selectionChanged && !selectionUnrecorded
    && priorExecutorSelection!.source === "external"
    && (operation.executorAgentFingerprint ?? "") !== executorAgentFingerprint(config, assignment.entry.selection);
  const resumableSession = selectionChanged || selectionUnrecorded || resolutionDrifted ? undefined : priorResult.session;
  if (priorResult.session && selectionChanged) {
    reportProgress(input, {
      phase: "correcting",
      message: `current /review-settings changed the executor assignment; starting a new ${assignment.entry.entryId} session ${newSessionOrigin}`,
      artifactDir: resolvedArtifactDir,
      executorEntryId: assignment.entry.entryId,
      executorSelection: { ...assignment.entry.selection },
    });
  } else if (priorResult.session && selectionUnrecorded) {
    reportProgress(input, {
      phase: "correcting",
      message: `the prior executor assignment is not durably recorded, so the previous session cannot be verified against ${assignment.entry.entryId}; starting a new session ${newSessionOrigin}`,
      artifactDir: resolvedArtifactDir,
      executorEntryId: assignment.entry.entryId,
      executorSelection: { ...assignment.entry.selection },
    });
  } else if (priorResult.session && resolutionDrifted) {
    reportProgress(input, {
      phase: "correcting",
      message: `the recorded executor agent no longer resolves to the adapter and model that created the previous session; starting a new ${assignment.entry.entryId} session ${newSessionOrigin}`,
      artifactDir: resolvedArtifactDir,
      executorEntryId: assignment.entry.entryId,
      executorSelection: { ...assignment.entry.selection },
    });
  }
  const poolRun = await runWithPoolFailover({
    worker: input,
    operation,
    assignment,
    prompt: resumableSession ? rewrittenFeedback : handoffPrompt,
    handoffPrompt,
    startingTurn: turn,
    session: resumableSession,
    reason: "continuation",
    resolvedArtifactDir,
  });
  const { recovered } = poolRun;
  const adapter = poolRun.adapter;
  if (recovered.status !== "completed" || !recovered.turn) {
    return {
      status: recovered.status === "cancelled" ? "cancelled" : recovered.error?.includes("timed out") ? "timeout" : "executor_error",
      taskId,
      title: task.title,
      summary: recovered.error ?? "Executor continuation failed.",
      effectiveAssignment: poolRun.effectiveAssignment,
      session: recovered.turn?.session ?? priorResult.session,
      turn: recovered.turn,
      adapter: adapter?.kind ?? "none",
      model: adapter?.model,
      usage: recovered.turn?.usage,
      error: recovered.error ?? "Executor continuation failed.",
      operationRecord: operationRecordPath(resolvedArtifactDir),
      bundle: createReattachmentBundle(operation, capture.waveRoot),
      incidents: operation.incidents,
      checkpoint: recovered.checkpoint,
      attempts: operation.attempts.length,
      lastExecutorTurn: recovered.lastTurnNumber,
    };
  }
  if (!adapter) {
    return {
      status: "executor_error",
      taskId,
      title: task.title,
      summary: "Executor completed without an adapter record.",
      effectiveAssignment: poolRun.effectiveAssignment,
      adapter: "none",
      error: "Executor completed without an adapter record.",
      operationRecord: operationRecordPath(resolvedArtifactDir),
      bundle: createReattachmentBundle(operation, capture.waveRoot),
      incidents: operation.incidents,
      checkpoint: operation.checkpoint,
      attempts: operation.attempts.length,
      lastExecutorTurn: recovered.lastTurnNumber,
    };
  }
  const turnResult = recovered.turn;

  // ── Re-normalize the candidate against the immutable base ──
  reportProgress(input, {
    phase: "completing",
    message: "re-normalizing candidate",
    artifactDir: resolvedArtifactDir,
    adapter: adapter.kind,
    model: adapter.model,
  });

  let candidate: CandidateCommit;
  try {
    candidate = await normalizeCandidate(
      capture,
      worktree.worktreeRoot,
      taskId,
      task.title,
      continuationCandidate ? {
        commitSha: continuationCandidate.commitSha,
        treeSha: continuationCandidate.treeSha,
        ref: continuationCandidate.candidateRef,
      } : undefined,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Candidate normalization failed.";
    operation.state = "failed_critical";
    operation.incidents.push(markUnconfirmedCleanup(createIncident({
      attempt: operation.attempts.length,
      generation: operation.generation,
      cause: "workspace_error",
      stage: "checkpointing",
      message,
      retryable: false,
      terminalCode: "recovery_state_corrupt_or_unverifiable",
    }), error));
    await writeOperationRecord(operation);
    return {
      status: "executor_error",
      taskId,
      title: task.title,
      summary: message,
      effectiveAssignment: poolRun.effectiveAssignment,
      session: turnResult.session,
      turn: turnResult,
      adapter: adapter.kind,
      model: adapter.model,
      usage: turnResult.usage,
      error: message,
      operationRecord: operationRecordPath(resolvedArtifactDir),
      bundle: createReattachmentBundle(operation, capture.waveRoot),
      incidents: operation.incidents,
      checkpoint: operation.checkpoint,
      attempts: operation.attempts.length,
      lastExecutorTurn: recovered.lastTurnNumber,
    };
  }

  operation.checkpoint = await checkpointTurn(operation, capture, taskId, candidate);
  operation.session = turnResult.session;
  operation.state = "completed";
  if (inPlace) {
    // #179: the retained worktree now has a verified checkpoint; the earlier
    // checkpoint staging/verification incidents are resolved by it. It does
    // not prove that an earlier Git child exited.
    const resolvedAt = new Date().toISOString();
    for (const incident of operation.incidents) {
      if (incident.terminalCode === "recovery_state_corrupt_or_unverifiable" && !incident.resolvedAt && !incident.cleanupUnconfirmed) {
        incident.resolvedAt = resolvedAt;
        incident.resolution = "in_place_continuation_checkpoint_verified";
      }
    }
  }
  await writeOperationRecord(operation);

  // ── Determine status based on candidate vs base ──
  const status: WaveWorkerStatus = candidate.differsFromBase ? "completed" : "no_changes";

  // ── Write completion artifact ──
  const result: WaveWorkerResult = {
    status,
    taskId,
    title: task.title,
    summary: turnResult.text,
    effectiveAssignment: poolRun.effectiveAssignment,
    session: turnResult.session,
    turn: turnResult,
    candidate,
    adapter: adapter.kind,
    model: adapter.model,
    usage: turnResult.usage,
    operationRecord: operationRecordPath(resolvedArtifactDir),
    bundle: createReattachmentBundle(operation, capture.waveRoot),
    incidents: operation.incidents,
    checkpoint: operation.checkpoint,
    attempts: operation.attempts.length,
    lastExecutorTurn: recovered.lastTurnNumber,
  };

  await writeFile(
    join(resolvedArtifactDir, "completion.json"),
    JSON.stringify({
      version: 1,
      status: result.status,
      taskId,
      title: task.title,
      summary: result.summary,
      adapter: adapter.kind,
      model: adapter.model,
      candidateRef: candidate.candidateRef,
      commitSha: candidate.commitSha,
      differsFromBase: candidate.differsFromBase,
      completedAt: new Date().toISOString(),
    }, null, 2),
    "utf8",
  );

  reportProgress(input, {
    phase: "completing",
    message: status === "completed"
      ? `wave worker turn ${turn} completed with changes`
      : `wave worker turn ${turn} completed with no changes`,
    artifactDir: resolvedArtifactDir,
    adapter: adapter.kind,
    model: adapter.model,
  });

  return result;
}

/** Checkpoint a finished turn. A Git child that may still be live is recorded before the failure goes on. */
async function checkpointTurn(
  operation: OperationRecord,
  capture: WaveCaptureResult,
  taskId: string,
  candidate: CandidateCommit,
): Promise<RecoveryCheckpoint> {
  try {
    return await checkpointCandidate(capture, taskId, candidate);
  } catch (error) {
    if (!isCleanupUnconfirmed(error)) throw error;
    operation.incidents.push(markUnconfirmedCleanup(createIncident({
      attempt: operation.attempts.length,
      generation: operation.generation,
      cause: "workspace_error",
      stage: "checkpointing",
      message: error.message,
      retryable: false,
    }), error));
    // A failed save must not replace the only report of a possibly live child.
    await writeOperationRecord(operation).catch(() => undefined);
    throw error;
  }
}

async function checkpointCandidate(
  capture: WaveCaptureResult,
  taskId: string,
  candidate: CandidateCommit,
): Promise<RecoveryCheckpoint> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const output = await settleReadOnlyChild(promisify(execFile)("git", ["diff", "--name-only", "-z", capture.baseCommit, candidate.commitSha], {
    cwd: capture.repositoryPath,
    timeout: 30_000,
  }));
  return {
    checkpointId: `${capture.waveId}/${taskId}:${candidate.commitSha.slice(0, 12)}`,
    commitSha: candidate.commitSha,
    treeSha: candidate.treeSha,
    // New checkpoints pin the immutable, content-addressed candidate snapshot
    // ref. Mutable legacy recovery refs are never written again.
    ref: candidate.candidateRef,
    differsFromBase: candidate.differsFromBase,
    createdAt: new Date().toISOString(),
    verified: true,
    changedPaths: output.stdout.split("\0").filter(Boolean),
  };
}
