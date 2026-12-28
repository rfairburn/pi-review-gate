import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  MAX_CANDIDATE_SOURCES,
  MAX_OBSERVED_ABSOLUTE_PATH_LENGTH,
  MAX_OBSERVED_CONTENT_CHARS,
  MAX_OBSERVED_PATHS_PER_EVENT,
  MAX_OBSERVED_PATH_LENGTH,
  isBoundedEvidenceText,
  MAX_OBSERVED_CANDIDATES,
  MAX_OBSERVABILITY_NOTES,
  MAX_REVIEW_EVIDENCE_NOTES,
  restoreEvidenceState,
  serializeEvidenceState,
  type EvidenceEvent,
  type EvidenceState,
  type PersistedEvidenceState,
} from "../evidence";
import { isRecord } from "../record-guard";
import { atomicWrite, atomicWriteExclusive } from "./durable-write";

export const OBSERVED_TOOL_EVIDENCE_FILE = "observed-tool-evidence.json";

const OBSERVED_TOOL_EVIDENCE_SEGMENT_PREFIX = "observed-tool-evidence-events-";
const OBSERVED_TOOL_EVIDENCE_SEGMENT_SUFFIX = ".json";
type EvidenceMetadata = Omit<PersistedEvidenceState, "version" | "events">;

interface ObservedEvidenceSegmentReference {
  /** A basename below artifactDir, never a caller-supplied path. */
  index: string;
  first: number;
  last: number;
  count: number;
  bytes: number;
  sha256: string;
}

type ObservedEvidenceCheckpointV2 = EvidenceMetadata & {
  version: 2;
  eventSegments: ObservedEvidenceSegmentReference[];
  /** SHA-256 of the serialized reference list, binding the complete history. */
  eventSegmentsSha256: string;
};

interface LoadedObservedToolEvidence {
  persisted: PersistedEvidenceState;
  version: 1 | 2;
  eventSegments: ObservedEvidenceSegmentReference[];
  eventWatermark: number;
  eventCount: number;
}

interface PreparedSegment {
  index: string;
  path: string;
  body: string;
  reference: ObservedEvidenceSegmentReference;
}

interface PublishedSegment {
  index: string;
  path: string;
  dev: bigint;
  ino: bigint;
}

function invalidEvidence(): never {
  throw new Error("Persisted tool evidence has an invalid format.");
}

function safeInteger(candidate: unknown, minimum: number): candidate is number {
  return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= minimum;
}

function boundedStrings(candidate: unknown, maximumCount: number, maximumLength: number): candidate is string[] {
  return Array.isArray(candidate) && candidate.length <= maximumCount
    && candidate.every((item) => isBoundedEvidenceText(item, maximumLength));
}

function isSegmentIndex(candidate: unknown): candidate is string {
  return typeof candidate === "string"
    && candidate.length <= 200
    && candidate.startsWith(OBSERVED_TOOL_EVIDENCE_SEGMENT_PREFIX)
    && candidate.endsWith(OBSERVED_TOOL_EVIDENCE_SEGMENT_SUFFIX)
    && !isAbsolute(candidate)
    && !candidate.includes("/")
    && !candidate.includes("\\")
    && !candidate.includes("..")
    && /^[A-Za-z0-9._-]+$/.test(candidate);
}

function segmentPath(artifactDir: string, index: string): string {
  if (!isSegmentIndex(index)) invalidEvidence();
  const root = resolve(artifactDir);
  const path = resolve(root, index);
  if (dirname(path) !== root) invalidEvidence();
  return path;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Validate the event records without imposing the old 200-event history cap. */
function assertEvents(value: unknown, nextSequence: number): asserts value is EvidenceEvent[] {
  if (!Array.isArray(value)) invalidEvidence();
  let previousSequence = 0;
  for (const event of value) {
    if (!isRecord(event)) invalidEvidence();
    if (!safeInteger(event.sequence, 1)
      || event.sequence <= previousSequence
      || event.sequence >= nextSequence
      || (event.exchangeSequence !== undefined && !safeInteger(event.exchangeSequence, 1))
      || (event.phase !== "tool_call" && event.phase !== "tool_result")
      || !isBoundedEvidenceText(event.toolName, 200)
      || (event.adapter !== undefined && !isBoundedEvidenceText(event.adapter, 100))
      || (event.observationId !== undefined && !isBoundedEvidenceText(event.observationId, 200))
      || (event.childAgentId !== undefined && !isBoundedEvidenceText(event.childAgentId, 200))
      || !isBoundedEvidenceText(event.summary, 1000)
      || (event.detail !== undefined && !isBoundedEvidenceText(event.detail, 50_000))
      || !boundedStrings(event.candidatePaths, MAX_OBSERVED_PATHS_PER_EVENT, MAX_OBSERVED_PATH_LENGTH)
      || !boundedStrings(event.riskSignals, 100, 200)
      || (event.isError !== undefined && typeof event.isError !== "boolean")) invalidEvidence();
    previousSequence = event.sequence;
  }
}

function assertPersistedEvidenceState(value: unknown): asserts value is PersistedEvidenceState {
  if (!isRecord(value)
    || value.version !== 1
    || !safeInteger(value.nextSequence, 1)
    || !Array.isArray(value.events)
    || !Array.isArray(value.candidates)
    || value.candidates.length > MAX_OBSERVED_CANDIDATES
    || !boundedStrings(value.finalAssistantSummaries, 10, 4000)
    || !Array.isArray(value.acceptedReviewerQuestions)
    || value.acceptedReviewerQuestions.length > 20
    || !boundedStrings(value.toolObservabilityNotes, MAX_OBSERVABILITY_NOTES, 1000)
    || (value.reviewEvidenceNotes !== undefined && !boundedStrings(value.reviewEvidenceNotes, MAX_REVIEW_EVIDENCE_NOTES, 1000))
    || (value.reviewEvidenceNotesTruncated !== undefined && typeof value.reviewEvidenceNotesTruncated !== "boolean")
    || typeof value.toolObservationsTruncated !== "boolean"
    || typeof value.requiresReview !== "boolean"
    || (value.externalObservationRevision !== undefined && !safeInteger(value.externalObservationRevision, 0))
    || (value.toolObservationRevision !== undefined && !safeInteger(value.toolObservationRevision, 0))) invalidEvidence();

  assertEvents(value.events, value.nextSequence);
  const candidatePaths = new Set<string>();
  for (const candidate of value.candidates) {
    // Version-1 InPlace checkpoints may mark externalSideEffect without the
    // newer toolObserved field; restoreEvidenceState normalizes that legacy form.
    if (!isRecord(candidate)
      || (candidate.toolObserved !== undefined && candidate.toolObserved !== true)
      || (candidate.externalSideEffect !== undefined && candidate.externalSideEffect !== true)
      || (candidate.toolObserved !== true && candidate.externalSideEffect !== true)
      || (candidate.prestateUnverified !== undefined && typeof candidate.prestateUnverified !== "boolean")
      || !isBoundedEvidenceText(candidate.path, MAX_OBSERVED_PATH_LENGTH)
      || typeof candidate.absolutePath !== "string" || candidate.absolutePath.length > MAX_OBSERVED_ABSOLUTE_PATH_LENGTH
      || !isAbsolute(candidate.absolutePath)
      || !boundedStrings(candidate.sources, MAX_CANDIDATE_SOURCES, 300)
      || (candidate.baseline !== undefined && !isPersistedFileSnapshot(candidate.baseline))
      || (candidate.baselineError !== undefined && !isBoundedEvidenceText(candidate.baselineError, 500))
      || (candidate.afterContentTruncated !== undefined && typeof candidate.afterContentTruncated !== "boolean")
      || (candidate.afterError !== undefined && !isBoundedEvidenceText(candidate.afterError, 500))) invalidEvidence();
    if (candidatePaths.has(candidate.absolutePath)) invalidEvidence();
    candidatePaths.add(candidate.absolutePath);
    if (candidate.afterSnapshot !== undefined
      && (!isPersistedFileSnapshot(candidate.afterSnapshot) || candidate.afterSnapshot.absolutePath !== candidate.absolutePath)) invalidEvidence();
  }
  for (const question of value.acceptedReviewerQuestions) {
    if (!isRecord(question)
      || !safeInteger(question.sequence, 1)
      || !isBoundedEvidenceText(question.question, 20_000)
      || !isBoundedEvidenceText(question.acceptedAnswer, 20_000)
      || !isBoundedEvidenceText(question.acceptedAt, 100)) invalidEvidence();
  }
}

function isPersistedFileSnapshot(value: unknown): value is Record<string, unknown> {
  return isRecord(value)
    && typeof value.relativePath === "string" && value.relativePath.length <= MAX_OBSERVED_ABSOLUTE_PATH_LENGTH * 2
    && typeof value.absolutePath === "string" && value.absolutePath.length <= MAX_OBSERVED_ABSOLUTE_PATH_LENGTH
    && isAbsolute(value.absolutePath)
    && typeof value.exists === "boolean"
    && typeof value.size === "number" && Number.isFinite(value.size) && value.size >= 0
    && typeof value.mtimeMs === "number" && Number.isFinite(value.mtimeMs)
    && (value.sha256 === null || (typeof value.sha256 === "string" && /^[a-f0-9]{64}$/i.test(value.sha256)))
    && typeof value.isBinary === "boolean"
    && (value.content === undefined || isBoundedEvidenceText(value.content, MAX_OBSERVED_CONTENT_CHARS))
    && (value.linkTarget === undefined || isBoundedEvidenceText(value.linkTarget, MAX_OBSERVED_CONTENT_CHARS))
    && (value.omittedReason === undefined || ["binary", "oversized", "snapshot_limit", "outside_workspace", "missing", "unreadable"].includes(String(value.omittedReason)))
    && (value.entryType === undefined || ["file", "symlink", "gitlink"].includes(String(value.entryType)));
}

function checkpointMetadata(value: PersistedEvidenceState): EvidenceMetadata {
  return {
    nextSequence: value.nextSequence,
    externalObservationRevision: value.externalObservationRevision,
    toolObservationRevision: value.toolObservationRevision,
    candidates: value.candidates,
    finalAssistantSummaries: value.finalAssistantSummaries,
    acceptedReviewerQuestions: value.acceptedReviewerQuestions,
    toolObservabilityNotes: value.toolObservabilityNotes,
    toolObservationsTruncated: value.toolObservationsTruncated,
    reviewEvidenceNotes: value.reviewEvidenceNotes,
    reviewEvidenceNotesTruncated: value.reviewEvidenceNotesTruncated,
    requiresReview: value.requiresReview,
  };
}

function metadataFromV2(value: Record<string, unknown>): EvidenceMetadata {
  const candidate = { ...value, version: 1, events: [] };
  assertPersistedEvidenceState(candidate);
  return checkpointMetadata(candidate);
}

function digestSegmentReferences(references: readonly ObservedEvidenceSegmentReference[]): string {
  return createHash("sha256").update(JSON.stringify(references), "utf8").digest("hex");
}

function validateV2References(value: Record<string, unknown>): {
  eventSegments: ObservedEvidenceSegmentReference[];
  eventWatermark: number;
  eventCount: number;
} {
  if (!Array.isArray(value.eventSegments)
    || typeof value.eventSegmentsSha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(value.eventSegmentsSha256)) invalidEvidence();
  const indexes = new Set<string>();
  let previousLast = 0;
  let total = 0;
  for (const reference of value.eventSegments) {
    if (!isRecord(reference)
      || !isSegmentIndex(reference.index)
      || indexes.has(reference.index)
      || !safeInteger(reference.first, 1)
      || !safeInteger(reference.last, 1)
      || reference.last < reference.first
      || !safeInteger(reference.count, 1)
      || reference.count > reference.last - reference.first + 1
      || !safeInteger(reference.bytes, 0)
      || typeof reference.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(reference.sha256)
      || reference.first <= previousLast) invalidEvidence();
    indexes.add(reference.index);
    total += reference.count;
    if (!Number.isSafeInteger(total)) invalidEvidence();
    previousLast = reference.last;
  }
  if (value.eventSegmentsSha256 !== digestSegmentReferences(value.eventSegments as ObservedEvidenceSegmentReference[])) invalidEvidence();
  return {
    eventSegments: value.eventSegments as ObservedEvidenceSegmentReference[],
    eventWatermark: value.eventSegments.length === 0 ? 0 : previousLast,
    eventCount: total,
  };
}

/** A v2 history is complete unless its existing truncation disclosure says otherwise. */
function historyNeedsDisclosure(events: readonly EvidenceEvent[], nextSequence: number): boolean {
  if (events.length === 0) return nextSequence !== 1;
  if (events[0]!.sequence !== 1) return true;
  for (let index = 1; index < events.length; index += 1) {
    if (events[index]!.sequence !== events[index - 1]!.sequence + 1) return true;
  }
  return nextSequence !== events[events.length - 1]!.sequence + 1;
}

function assertV2History(value: PersistedEvidenceState, watermark: number, count: number): void {
  const last = value.events[value.events.length - 1];
  if (count !== value.events.length || watermark !== (last?.sequence ?? 0)) invalidEvidence();
  if (historyNeedsDisclosure(value.events, value.nextSequence) && !value.toolObservationsTruncated) invalidEvidence();
}

async function readSegments(
  artifactDir: string,
  references: readonly ObservedEvidenceSegmentReference[],
  nextSequence: number,
): Promise<EvidenceEvent[]> {
  const events: EvidenceEvent[] = [];
  for (const reference of references) {
    const path = segmentPath(artifactDir, reference.index);
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) invalidEvidence();
    const raw = await readFile(path);
    const after = await lstat(path, { bigint: true });
    if (!after.isFile() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino) invalidEvidence();
    const digest = createHash("sha256").update(raw).digest("hex");
    if (raw.length !== reference.bytes || digest !== reference.sha256) {
      throw new Error(`Persisted tool evidence segment ${reference.index} is corrupt or was replaced.`);
    }
    const value: unknown = JSON.parse(raw.toString("utf8"));
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.events)) invalidEvidence();
    const segmentEvents: unknown = value.events;
    assertEvents(segmentEvents, nextSequence);
    if (segmentEvents.length !== reference.count
      || segmentEvents[0]?.sequence !== reference.first
      || segmentEvents[segmentEvents.length - 1]?.sequence !== reference.last) invalidEvidence();
    events.push(...segmentEvents);
  }
  return events;
}

async function hasUncommittedSegments(artifactDir: string): Promise<boolean> {
  try {
    const entries = await readdir(artifactDir, { withFileTypes: true });
    return entries.some((entry) => entry.name.startsWith(OBSERVED_TOOL_EVIDENCE_SEGMENT_PREFIX));
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

async function readCheckpoint(artifactDir: string, optional: boolean): Promise<LoadedObservedToolEvidence | undefined> {
  const markerPath = join(artifactDir, OBSERVED_TOOL_EVIDENCE_FILE);
  let raw: Buffer;
  try {
    const info = await lstat(markerPath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Persisted tool evidence checkpoint is not a regular file.");
    raw = await readFile(markerPath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      // Without a commit marker there is no safe empty-history fallback when
      // segment files survive (for example, a crash before marker publication
      // or an accidentally deleted marker). Never silently ignore that history.
      if (await hasUncommittedSegments(artifactDir)) {
        throw new Error("Persisted tool evidence checkpoint is missing while event segments remain.");
      }
      if (optional) return undefined;
    }
    throw error;
  }

  try {
    const value: unknown = JSON.parse(raw.toString("utf8"));
    if (isRecord(value) && value.version === 1) {
      assertPersistedEvidenceState(value);
      return {
        persisted: value,
        version: 1,
        eventSegments: [],
        eventWatermark: value.events[value.events.length - 1]?.sequence ?? 0,
        eventCount: value.events.length,
      };
    }
    if (!isRecord(value) || value.version !== 2) invalidEvidence();
    const metadata = metadataFromV2(value);
    const references = validateV2References(value);
    const events = await readSegments(artifactDir, references.eventSegments, metadata.nextSequence);
    const persisted: PersistedEvidenceState = { ...metadata, version: 1, events };
    assertPersistedEvidenceState(persisted);
    assertV2History(persisted, references.eventWatermark, references.eventCount);
    return { persisted, version: 2, ...references };
  } catch (error) {
    // In particular, do not leak a segment ENOENT with a marker-like code:
    // optional restore may ignore only an absent checkpoint, never absent history.
    throw new Error(`Persisted tool evidence could not be read: ${errorMessage(error)}`, { cause: error });
  }
}

/**
 * Hydrate and validate the durable checkpoint, including every referenced event
 * segment. The returned value uses the stable version-1 in-memory shape.
 */
export async function readObservedToolEvidence(artifactDir: string): Promise<PersistedEvidenceState> {
  const loaded = await readCheckpoint(artifactDir, false);
  return loaded!.persisted;
}

function prepareSegment(artifactDir: string, events: readonly EvidenceEvent[]): PreparedSegment {
  if (events.length === 0) throw new Error("Cannot publish an empty tool-evidence segment.");
  const index = `${OBSERVED_TOOL_EVIDENCE_SEGMENT_PREFIX}${randomUUID()}${OBSERVED_TOOL_EVIDENCE_SEGMENT_SUFFIX}`;
  const body = `${JSON.stringify({ version: 1, events }, null, 2)}\n`;
  return {
    index,
    path: segmentPath(artifactDir, index),
    body,
    reference: {
      index,
      first: events[0]!.sequence,
      last: events[events.length - 1]!.sequence,
      count: events.length,
      bytes: Buffer.byteLength(body, "utf8"),
      sha256: createHash("sha256").update(body, "utf8").digest("hex"),
    },
  };
}

async function removeUnreferencedSegment(markerPath: string, segment: PublishedSegment): Promise<void> {
  try {
    let marker: unknown;
    try {
      marker = JSON.parse(await readFile(markerPath, "utf8"));
    } catch (error) {
      // An unreadable or malformed marker is not proof that the segment is
      // unreferenced. A missing marker, however, is safe to roll back.
      if (!isErrno(error, "ENOENT")) return;
    }
    if (isRecord(marker) && Array.isArray(marker.eventSegments)
      && marker.eventSegments.some((reference) => isRecord(reference) && reference.index === segment.index)) return;
    const current = await lstat(segment.path, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink()
      || current.dev !== segment.dev || current.ino !== segment.ino) return;
    await unlink(segment.path);
  } catch {
    // Cleanup is best effort and must never replace the publication error or
    // delete a substituted path. An orphan is never reused by a later write.
  }
}

export async function persistObservedToolEvidence(state: EvidenceState, artifactDir: string): Promise<void> {
  const prior = await readCheckpoint(artifactDir, true);
  if (prior && state.nextSequence < prior.persisted.nextSequence) {
    throw new Error("Supplied tool evidence is older than the durable checkpoint; refusing stale checkpoint reuse.");
  }

  // Serialize the supplied state once per checkpoint. The JSON projection is
  // also the exact comparison basis for idempotent continuation checks; no
  // prior event requires another candidate serialization.
  const serializedState = JSON.parse(JSON.stringify(serializeEvidenceState(state))) as PersistedEvidenceState;
  if (serializedState.events.length !== state.events.length) {
    throw new Error("Evidence serialization omitted supplied tool events.");
  }
  const serializedBySequence = new Map(serializedState.events.map((event) => [event.sequence, event]));
  const priorBySequence = new Map((prior?.persisted.events ?? []).map((event) => [event.sequence, event]));
  const currentSequences = new Set<number>();
  for (const event of state.events) {
    if (currentSequences.has(event.sequence)) {
      throw new Error("Supplied tool evidence contains duplicate event sequences.");
    }
    currentSequences.add(event.sequence);
    const durable = priorBySequence.get(event.sequence);
    if (durable) {
      const current = serializedBySequence.get(event.sequence);
      if (!current || !isDeepStrictEqual(current, durable)) {
        throw new Error(`Supplied tool evidence conflicts with durable event sequence ${event.sequence}.`);
      }
    } else if (prior?.version === 2 && event.sequence <= prior.eventWatermark) {
      throw new Error(`Supplied tool evidence does not contain durable event sequence ${event.sequence}.`);
    }
  }

  for (const durable of prior?.persisted.events ?? []) {
    if (!currentSequences.has(durable.sequence) && !serializedState.toolObservationsTruncated) {
      throw new Error(`Supplied tool evidence omits durable event sequence ${durable.sequence}.`);
    }
  }

  const migratingV1 = prior?.version === 1;
  const freshEvents = !prior
    ? serializedState.events
    : migratingV1
      ? serializedState.events.filter((event) => !priorBySequence.has(event.sequence))
      : serializedState.events.filter((event) => event.sequence > prior.eventWatermark);

  let allEvents: EvidenceEvent[];
  let segmentEvents: EvidenceEvent[] | undefined;
  let references: ObservedEvidenceSegmentReference[] = prior?.version === 2 ? [...prior.eventSegments] : [];
  if (migratingV1) {
    // A v1 checkpoint can contain only a tail. Backfill any older events that
    // are present in the supplied state, then publish one immutable segment.
    allEvents = [...(prior?.persisted.events ?? []), ...freshEvents]
      .sort((left, right) => left.sequence - right.sequence);
    segmentEvents = allEvents.length > 0 ? allEvents : undefined;
    references = [];
  } else {
    allEvents = [...(prior?.persisted.events ?? []), ...freshEvents];
    if (freshEvents.length > 0) segmentEvents = freshEvents;
  }

  const nextPersisted: PersistedEvidenceState = {
    ...serializedState,
    version: 1,
    events: allEvents,
    toolObservationsTruncated: serializedState.toolObservationsTruncated
      || prior?.persisted.toolObservationsTruncated === true,
    reviewEvidenceNotesTruncated: serializedState.reviewEvidenceNotesTruncated === true
      || prior?.persisted.reviewEvidenceNotesTruncated === true,
    requiresReview: serializedState.requiresReview || prior?.persisted.requiresReview === true,
  };
  if (historyNeedsDisclosure(allEvents, nextPersisted.nextSequence)) {
    nextPersisted.toolObservationsTruncated = true;
    nextPersisted.requiresReview = true;
  }
  assertPersistedEvidenceState(nextPersisted);

  // Serialization can disclose bounded-field or candidate truncation. These
  // flags are sticky in both the live state and every subsequent marker.
  if (nextPersisted.toolObservationsTruncated) state.toolObservationsTruncated = true;
  if (nextPersisted.reviewEvidenceNotesTruncated) state.reviewEvidenceNotesTruncated = true;
  if (nextPersisted.requiresReview) state.requiresReview = true;

  const prepared = segmentEvents && segmentEvents.length > 0 ? prepareSegment(artifactDir, segmentEvents) : undefined;
  if (prepared) references = migratingV1 || !prior ? [prepared.reference] : [...references, prepared.reference];
  const metadata = checkpointMetadata(nextPersisted);
  const marker: ObservedEvidenceCheckpointV2 = {
    version: 2,
    ...metadata,
    eventSegments: references,
    eventSegmentsSha256: digestSegmentReferences(references),
  };
  const markerValidation: PersistedEvidenceState = { ...metadata, version: 1, events: allEvents };
  assertPersistedEvidenceState(markerValidation);
  const validatedReferences = validateV2References(marker as unknown as Record<string, unknown>);
  assertV2History(markerValidation, validatedReferences.eventWatermark, validatedReferences.eventCount);

  const markerPath = join(artifactDir, OBSERVED_TOOL_EVIDENCE_FILE);
  let published: PublishedSegment | undefined;
  try {
    if (prepared) {
      // Segments are write-once. A random basename plus exclusive publication
      // prevents a retry from overwriting or accidentally adopting a segment.
      await atomicWriteExclusive(prepared.path, prepared.body);
      const info = await lstat(prepared.path, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Published tool-evidence segment is not a regular file.");
      published = { index: prepared.index, path: prepared.path, dev: info.dev, ino: info.ino };
    }
    // The marker is the commit point: it atomically switches readers to the
    // new segment list only after the complete segment is durable.
    await atomicWrite(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
  } catch (error) {
    if (published) await removeUnreferencedSegment(markerPath, published);
    throw error;
  }
}

export async function restoreObservedToolEvidence(
  state: EvidenceState,
  artifactDir: string,
  workspaceRoot: string,
  options: { required?: boolean } = {},
): Promise<void> {
  const path = join(artifactDir, OBSERVED_TOOL_EVIDENCE_FILE);
  try {
    const value = await readObservedToolEvidence(artifactDir);
    const priorEventCount = state.events.length;
    const priorCandidateCount = state.candidates.size;
    const priorSummaryCount = state.finalAssistantSummaries.length;
    const priorQuestionCount = state.acceptedReviewerQuestions.length;
    const priorNoteCount = state.toolObservabilityNotes?.length ?? 0;
    const priorReviewNoteCount = state.reviewEvidenceNotes?.length ?? 0;

    restoreEvidenceState(state, value, workspaceRoot);
    if (state.events.length - priorEventCount !== value.events.length
      || state.candidates.size - priorCandidateCount !== value.candidates.length
      || state.finalAssistantSummaries.length - priorSummaryCount !== value.finalAssistantSummaries.length
      || state.acceptedReviewerQuestions.length - priorQuestionCount !== value.acceptedReviewerQuestions.length
      || (state.toolObservabilityNotes?.length ?? 0) - priorNoteCount !== value.toolObservabilityNotes.length
      || (state.reviewEvidenceNotes?.length ?? 0) - priorReviewNoteCount !== (value.reviewEvidenceNotes?.length ?? 0)) {
      throw new Error("Persisted tool evidence contains malformed or out-of-scope entries.");
    }
  } catch (error) {
    const missing = isErrno(error, "ENOENT");
    if (missing && !options.required) return;
    const message = missing
      ? `Persisted tool evidence ${path} is missing; prior tool observations cannot be verified.`
      : `Persisted tool evidence could not be restored: ${errorMessage(error)}`;
    throw new Error(message, { cause: error });
  }
}
