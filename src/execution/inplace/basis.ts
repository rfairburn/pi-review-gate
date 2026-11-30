import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { resolve } from "node:path";
import {
  compareSnapshots,
  type ChangedFile,
  type FileSnapshot,
  type WorkspaceSnapshot,
} from "../../capture";
import type { ReviewGateConfig } from "../../config";
import type { EvidenceState } from "../../evidence";
import { acquireReviewWorkspaceSnapshot, type ReviewEvidenceMethod } from "../../review-evidence";
import { InPlaceSnapshotComparisonFailure, isOperationalComparisonFailure } from "./evidence-failure";

// ── launch-time baseline and attribution ─────────────────────────────────────

/**
 * The durable attribution basis captured at dispatch time. `git` mode records
 * the observed HEAD; `non_git` mode declares that no repository anchor exists.
 * The content snapshot is the only cross-mode change basis. Everything here is
 * observed state at launch — never reconstructed later.
 */
export interface InPlaceBaseline {
  workspaceRoot: string;
  mode: "git" | "non_git";
  capturedAt: string;
  /** Git only: HEAD commit observed at launch (undefined for an unborn HEAD). */
  gitHead?: string;
  /** Git only: repository top level, which may contain the workspace root as a subdirectory. */
  gitRepositoryRoot?: string;
  snapshot: WorkspaceSnapshot;
  /** A recovery snapshot covers subsequent work only. */
  toolOnlyHistory?: boolean;
}

/** A genuine durable method basis: no workspace enumeration or synthetic snapshot. */
export interface InPlaceToolBasis {
  workspaceRoot: string;
  mode: "tool";
  capturedAt: string;
  fallback?: boolean;
  /**
   * #803: the launch snapshot could not be captured and the task's captured
   * snapshot-failure fallback is Off. A legitimate no-snapshot-at-launch
   * basis, never a Tools only assessment basis: work in this attribution
   * window settles unreviewed, and nothing is ever re-baselined over it.
   * Mutually exclusive with `fallback`.
   */
  reviewDisabled?: boolean;
  snapshot?: never;
  gitHead?: never;
  gitRepositoryRoot?: never;
}
export type InPlaceBasis = InPlaceBaseline | InPlaceToolBasis;

export function createInPlaceToolBasis(workspaceRoot: string, origin?: "fallback" | "review_disabled"): InPlaceToolBasis {
  return { workspaceRoot: resolve(workspaceRoot), mode: "tool", capturedAt: new Date().toISOString(),
    ...(origin === "fallback" ? { fallback: true } : origin === "review_disabled" ? { reviewDisabled: true } : {}) };
}

/** Retained calls with possible effects/unknown scope matter even without lexical paths.
 * Known read-only observations alone do not create a new work identity. */
export function inPlaceObservedWorkIdentity(evidence: EvidenceState): string {
  const readOnly = new Set(["read", "Read", "ls", "find", "grep", "Grep", "Glob", "WebSearch", "WebFetch", "GitRead"]);
  const events = evidence.events.filter((event) => !readOnly.has(event.toolName)
    || event.candidatePaths.length > 0 || event.riskSignals.length > 0);
  return createHash("sha256").update(JSON.stringify(events)).digest("hex");
}

/** Unknown-evidence state recorded when a review completes. */
export interface InPlaceUnknownEvidenceMark {
  toolObservationsTruncated: boolean;
  requiresReview: boolean;
}

export function inPlaceUnknownEvidenceMark(evidence: EvidenceState): InPlaceUnknownEvidenceMark {
  return { toolObservationsTruncated: evidence.toolObservationsTruncated === true, requiresReview: evidence.requiresReview === true };
}

export function inPlaceToolIdentity(evidence: EvidenceState): string {
  // Revisions advance before the bounded event ledger fills, including unknown scope.
  return JSON.stringify([evidence.toolObservationRevision ?? 0, evidence.externalObservationRevision ?? 0,
    evidence.toolObservationsTruncated === true, inPlaceObservedWorkIdentity(evidence),
    [...evidence.candidates.values()].map((candidate) => [candidate.absolutePath,
      snapshotEntryId(candidate.afterSnapshot), candidate.afterContentTruncated === true, candidate.afterError ?? "",
    ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ]);
}

async function inPlaceGit(root: string, args: string[]): Promise<string | undefined> {
  const execFileAsync = promisify(execFile);
  try {
    const { stdout } = await execFileAsync("git", args, { cwd: root, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.toString().trim();
  } catch {
    return undefined;
  }
}

/**
 * Capture the launch-time attribution basis for an in-place task: whether the
 * workspace root sits inside a Git repository (HEAD and top level observed),
 * plus a bounded content snapshot. Snapshot omissions are retained on the
 * snapshot and disclosed wherever its comparisons are surfaced.
 */
export async function createInPlaceBaseline(
  workspaceRoot: string,
  config: ReviewGateConfig,
  signal?: AbortSignal,
): Promise<InPlaceBaseline> {
  const root = resolve(workspaceRoot);
  const gitTop = await inPlaceGit(root, ["rev-parse", "--show-toplevel"]);
  const snapshot = await acquireReviewWorkspaceSnapshot(root, config, signal);
  if (gitTop === undefined) {
    return { workspaceRoot: root, mode: "non_git", capturedAt: new Date().toISOString(), snapshot };
  }
  const head = await inPlaceGit(root, ["rev-parse", "HEAD"]);
  return {
    workspaceRoot: root,
    mode: "git",
    capturedAt: new Date().toISOString(),
    ...(head !== undefined && head !== "" ? { gitHead: head } : {}),
    gitRepositoryRoot: gitTop,
    snapshot,
  };
}

export interface InPlaceAttribution {
  baseline: InPlaceBasis;
  evidenceMethod?: ReviewEvidenceMethod;
  evidenceCoverageNotice?: string;
  toolIdentity?: string;
  /** Content delta between the launch snapshot and the current workspace. */
  changes: ChangedFile[];
  /** Git only: true when HEAD moved after launch (for example the worker created a commit). */
  gitHeadMoved?: boolean;
  gitCurrentHead?: string;
  snapshotAfter?: WorkspaceSnapshot;
}

/**
 * Compute the current workspace delta against the launch baseline. The delta
 * records what changed since launch — never proof of who changed it: a
 * concurrent writer's changes appear here exactly like the worker's own.
 */
export async function computeInPlaceAttribution(
  baseline: InPlaceBaseline,
  config: ReviewGateConfig,
  signal?: AbortSignal,
): Promise<InPlaceAttribution> {
  const snapshotAfter = await acquireReviewWorkspaceSnapshot(baseline.workspaceRoot, config, signal, baseline.snapshot);
  // Identity is verified outside the operational comparison boundary below.
  if (resolve(snapshotAfter.cwd) !== resolve(baseline.workspaceRoot) || resolve(baseline.snapshot.cwd) !== resolve(baseline.workspaceRoot)) {
    throw new Error("InPlace snapshot comparison root mismatch.");
  }
  if (baseline.snapshot === snapshotAfter || !(baseline.snapshot.files instanceof Map)
    || !(snapshotAfter.files instanceof Map) || !Array.isArray(baseline.snapshot.omissions)
    || !Array.isArray(snapshotAfter.omissions)) {
    throw new Error("InPlace snapshot comparison requires two valid snapshots.");
  }
  let changes: ChangedFile[];
  try {
    changes = compareSnapshots(baseline.snapshot, snapshotAfter);
  } catch (error) {
    signal?.throwIfAborted();
    if (!isOperationalComparisonFailure(error)) throw error;
    throw new InPlaceSnapshotComparisonFailure("Review-evidence workspace snapshot comparison failed.", { cause: error });
  }
  if (baseline.mode !== "git" || baseline.gitHead === undefined) {
    return { baseline, changes, snapshotAfter };
  }
  const currentHead = await inPlaceGit(baseline.workspaceRoot, ["rev-parse", "HEAD"]);
  return {
    baseline,
    changes,
    gitHeadMoved: currentHead !== baseline.gitHead,
    gitCurrentHead: currentHead ?? undefined,
    snapshotAfter,
  };
}

/**
 * Content-anchored identity of one snapshot entry. Mirrors the captured
 * snapshot's own equivalence fields (hash, entry type, mode, link target,
 * Git object id, and the omission class when content was not retained) so a
 * later turn that changes an already-changed path's CONTENT always produces a
 * different identity, and a byte-identical workspace never does.
 */
function snapshotEntryId(entry: FileSnapshot | undefined): string {
  if (!entry || entry.exists === false) return "absent";
  return [
    entry.sha256 ?? "nohash",
    entry.entryType ?? "file",
    entry.mode ?? "-",
    entry.gitObjectId ?? "-",
    entry.linkTarget ? createHash("sha256").update(entry.linkTarget).digest("hex").slice(0, 16) : "-",
    entry.omittedReason ?? "-",
    entry.isBinary ? "binary" : "text",
  ].join("/");
}

/**
 * Content-anchored identity of a recorded workspace delta: per changed path,
 * both the launch-state and current-state content identities. Status and path
 * alone are NOT sufficient identity: a correction that rewrites a
 * already-changed file must be observable, and a pass confirmation that
 * changes what was reviewed must never settle the task as reviewed.
 */
export function inPlaceDeltaIdentity(attribution: InPlaceAttribution): string {
  const entries = inPlaceDeltaEntries(attribution);
  if (!entries) return attribution.toolIdentity ?? "tool-unknown";
  return entries.map((entry) => entry.identity).sort().join("|");
}

/** Per-path content identities of a snapshot delta; undefined without a snapshot pair. */
export function inPlaceDeltaEntries(attribution: InPlaceAttribution): Array<{ status: ChangedFile["status"]; path: string; identity: string }> | undefined {
  const before = attribution.baseline.snapshot;
  const after = attribution.snapshotAfter;
  if (!before || !after) return undefined;
  return attribution.changes.map((change) => {
    const beforeId = snapshotEntryId(before.files.get(change.path));
    const afterId = snapshotEntryId(after.files.get(change.path));
    return { status: change.status, path: change.path, identity: `${change.status}:${change.path}:${beforeId}=>${afterId}` };
  });
}
