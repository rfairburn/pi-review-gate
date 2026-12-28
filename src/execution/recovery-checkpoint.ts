import { settleReadOnlyChild } from "../capture";
import type { RecoveryCheckpoint } from "./operation-record";
import type { CandidateCommit } from "./wave-commits";

export interface RecoveryCheckpointBuildInput {
  checkpointId: string;
  candidate: CandidateCommit;
  repositoryPath: string;
  baseCommit: string;
  /** Omit to inherit the process environment, as the execution callers do. */
  env?: NodeJS.ProcessEnv;
  /** Supply a precomputed timestamp when the caller records it before Git. */
  createdAt?: string;
}

/** Build the durable checkpoint shape shared by execution and restart paths. */
export async function buildRecoveryCheckpoint(input: RecoveryCheckpointBuildInput): Promise<RecoveryCheckpoint> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const output = await settleReadOnlyChild(promisify(execFile)("git", ["diff", "--name-only", "-z", input.baseCommit, input.candidate.commitSha], {
    cwd: input.repositoryPath,
    ...(input.env === undefined ? {} : { env: input.env }),
    timeout: 30_000,
  }));
  return {
    checkpointId: input.checkpointId,
    commitSha: input.candidate.commitSha,
    treeSha: input.candidate.treeSha,
    // New checkpoints pin the immutable, content-addressed candidate snapshot
    // ref. Mutable legacy recovery refs are never written again.
    ref: input.candidate.candidateRef,
    differsFromBase: input.candidate.differsFromBase,
    createdAt: input.createdAt ?? new Date().toISOString(),
    verified: true,
    changedPaths: output.stdout.split("\0").filter(Boolean),
  };
}
