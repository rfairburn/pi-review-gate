/**
 * Read-only operation identity and ownership evidence for retired background
 * activity censuses. The controller retains the live reader seam; this module
 * owns the durable record lookup and validation.
 */
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isRecord } from "../record-guard";
import type { BackgroundExecutionGroup } from "./background-group-store";
import {
  operationOwnershipStatus,
  operationRecordPath,
  readOperationRecord,
  type OperationRecord,
} from "./operation-record";
import { isInPlaceKind, type BackgroundTaskRecord } from "./task-state";

export interface CensusOperationEvidence {
  status: "released" | "dead" | "live" | "uncertain";
}

function validCensusTimestamp(value: unknown): boolean {
  return typeof value === "string"
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function validRetiredOperationOwner(value: unknown): value is NonNullable<OperationRecord["owner"]> {
  if (!isRecord(value)) return false;
  const owner: Record<string, any> = value;
  if (owner.version !== 1
    || typeof owner.instanceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner.instanceId)
    || !Number.isSafeInteger(owner.hostPid) || owner.hostPid <= 0
    || !validCensusTimestamp(owner.acquiredAt)
    || !validCensusTimestamp(owner.heartbeatAt)
    || (owner.status !== "active" && owner.status !== "released")) return false;
  if (owner.status === "released") {
    if (!validCensusTimestamp(owner.releasedAt)) return false;
  } else if (owner.releasedAt !== undefined) {
    return false;
  }

  const hasChildEvidence = owner.childPid !== undefined
    || owner.childProcessGroupId !== undefined
    || owner.childLifecycleId !== undefined
    || owner.childStartedAt !== undefined
    || owner.childExitedAt !== undefined;
  if (hasChildEvidence) {
    if (!Number.isSafeInteger(owner.childPid) || owner.childPid <= 0
      || typeof owner.childLifecycleId !== "string" || owner.childLifecycleId.length === 0
      || !validCensusTimestamp(owner.childStartedAt)
      || (owner.childProcessGroupId !== undefined
        && (!Number.isSafeInteger(owner.childProcessGroupId) || owner.childProcessGroupId <= 0))
      || (owner.childExitedAt !== undefined && !validCensusTimestamp(owner.childExitedAt))) return false;
  }
  return true;
}

/** Read-only operation identity/liveness evidence for one exact task. */
export async function readRetiredCensusOperation(
  group: BackgroundExecutionGroup,
  task: BackgroundTaskRecord,
  associationRevision?: number,
): Promise<CensusOperationEvidence> {
  const expectedWaveRoot = task.waveRoot ?? task.bundle?.waveRoot;
  let artifactDir: string;
  if (expectedWaveRoot) {
    const waveRoot = await realpath(resolve(expectedWaveRoot));
    if (task.waveRoot && await realpath(resolve(task.waveRoot)) !== waveRoot) {
      throw new Error("Task wave root changed during census.");
    }
    if (task.bundle && await realpath(resolve(task.bundle.waveRoot)) !== waveRoot) {
      throw new Error("Task bundle wave root does not match its retained task.");
    }
    artifactDir = join(waveRoot, "artifacts", task.taskId);
  } else if (isInPlaceKind(group.kind)) {
    artifactDir = join(group.root, "artifacts", task.taskId);
  } else {
    throw new Error("Started task has no exact operation root.");
  }
  const resolvedArtifactDir = await realpath(artifactDir);
  if (resolvedArtifactDir !== resolve(artifactDir)) throw new Error("Operation artifact directory is redirected.");
  const expectedRecordPath = operationRecordPath(resolvedArtifactDir);
  if (task.inplaceResult?.operationRecord
    && resolve(task.inplaceResult.operationRecord) !== resolve(expectedRecordPath)) {
    throw new Error("In-place operation record is outside its exact task artifact directory.");
  }
  const operation = await readOperationRecord(expectedRecordPath);
  if (operation.taskId !== task.taskId
    || operation.operationId !== `${operation.waveId}/${task.taskId}`
    || await realpath(operation.artifactDir) !== resolvedArtifactDir) {
    throw new Error("Operation record identity does not match the retained task.");
  }
  if (task.bundle && (!Number.isSafeInteger(task.bundle.expectedRevision)
    || task.bundle.expectedRevision < 0
    || operation.operationId !== task.bundle.operationId
    || operation.waveId !== task.bundle.waveId
    || operation.revision < task.bundle.expectedRevision)) {
    throw new Error("Operation record does not match the retained recovery bundle.");
  }
  if (associationRevision !== undefined && operation.revision < associationRevision) {
    throw new Error("Operation record predates a retained association revision.");
  }
  if (!Number.isSafeInteger(operation.revision) || operation.revision < 0
    || !validRetiredOperationOwner(operation.owner)) {
    throw new Error("Operation revision or owner lease evidence is incomplete or malformed.");
  }
  return { status: operationOwnershipStatus(operation).status };
}
