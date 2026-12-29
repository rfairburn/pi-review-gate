import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BundleContentStore } from "./bundle-content-store";
import { compactEvidenceText, reportedToolOutcome, type EvidenceBundle, type EvidenceEvent } from "./evidence";
import type { ReviewExchangeContext } from "./state";

/** Paths here are relative to the bundle, never to the process cwd. A segment
 * belongs to the exchange (or, for work with no exchange, the invocation)
 * that first published it. Snapshots contain references, not copies of rows. */
export interface ToolSegment {
  index: string;
  ranges: Array<[number, number]>;
}

export interface ToolHistory {
  segments: ToolSegment[];
  /** Prefix assessed before publication. A failed reviewer does not consume it. */
  reviewedSegments: number;
  publication?: string;
}

export async function priorToolHistory(dir: string): Promise<ToolHistory> {
  let text: string;
  try { text = await readFile(join(dir, "manifest.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { segments: [], reviewedSegments: 0 };
    throw error;
  }
  const history: ToolHistory | undefined = JSON.parse(text).toolHistory;
  if (!history) return { segments: [], reviewedSegments: 0 };
  if (!Array.isArray(history.segments) || !Number.isSafeInteger(history.reviewedSegments)
    || history.reviewedSegments < 0 || history.reviewedSegments > history.segments.length
    || !history.segments.every(segment => /^(?:exchanges|reviews|questions)\/[0-9]+\/tool-events\.json$/.test(segment.index)
      && Array.isArray(segment.ranges) && segment.ranges.length > 0
      && segment.ranges.every(([first, last]) => Number.isSafeInteger(first) && first > 0
        && Number.isSafeInteger(last) && last >= first))) throw new Error("Invalid tool history in review manifest");
  const publication = history.publication;
  if (!publication) return history;
  if (!/^(?:reviews|questions)\/[0-9]+$/.test(publication)) throw new Error("Invalid tool history boundary");
  try {
    await access(join(dir, publication, "CANCELED.md"));
    return { segments: history.segments.filter(segment => segment.index !== `${publication}/tool-events.json`),
      reviewedSegments: history.reviewedSegments };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // Publication precedes reviewer launch. Resolve the previous pass only
  // from completed results, never from the existence of a bundle. Missing
  // telemetry (e.g. a launch failure) conservatively repeats the overview.
  if (publication.startsWith("reviews/")) {
    try {
      const telemetry = JSON.parse(await readFile(join(dir, publication, "review-telemetry.json"), "utf8"));
      if (Array.isArray(telemetry.reviewers) && telemetry.reviewers.some((r: { verdict?: string }) =>
        r?.verdict === "pass" || r?.verdict === "needs_changes")) {
        const snapshot = JSON.parse(await readFile(join(dir, publication, "evidence.json"), "utf8"));
        const count = snapshot?.toolSegmentCount;
        if (Number.isSafeInteger(count) && count > history.reviewedSegments && count <= history.segments.length) {
          history.reviewedSegments = count;
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return history;
}

function sequenceRanges(events: readonly EvidenceEvent[]): ToolSegment["ranges"] {
  const ranges: ToolSegment["ranges"] = [];
  for (const { sequence } of events) {
    const previous = ranges.at(-1);
    if (previous && previous[1] === sequence - 1) previous[1] = sequence;
    else ranges.push([sequence, sequence]);
  }
  return ranges;
}

/** A mid-exchange landing can move the exchange start past observations
 * which only the next review will see. Sequence order is not index order. */
function indexedBy(segments: ToolSegment[]) {
  const ranges = segments.flatMap(segment => segment.ranges).sort(([a], [b]) => a - b);
  return (sequence: number): boolean => {
    let low = 0, high = ranges.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const [first, last] = ranges[mid]!;
      if (sequence < first) high = mid;
      else if (sequence > last) low = mid + 1;
      else return true;
    }
    return false;
  };
}

/** A worker's first assessment need not have a completed exchange. Questions
 * can also expose part of an exchange before it is sealed. Allocate each
 * event to its first index, never to both a pass and an exchange. */
export function planToolHistory(
  prior: ToolHistory, exchanges: readonly ReviewExchangeContext[], events: readonly EvidenceEvent[],
  invocation?: string,
) {
  const segments = [...prior.segments];
  const indexed = indexedBy(segments);
  const reviewed = indexedBy(segments.slice(0, prior.reviewedSegments));
  const used = new Set<number>();
  const byExchange = new Map<number, EvidenceEvent[]>();
  for (const exchange of exchanges) {
    const fresh = exchange.evidenceEvents.filter(event => !indexed(event.sequence) && !used.has(event.sequence));
    for (const event of fresh) used.add(event.sequence);
    byExchange.set(exchange.sequence, fresh);
    if (fresh.length) segments.push({ index: `exchanges/${String(exchange.sequence).padStart(4, "0")}/tool-events.json`,
      ranges: sequenceRanges(fresh) });
  }
  const standalone = events.filter(event => !indexed(event.sequence) && !used.has(event.sequence));
  if (standalone.length && invocation) segments.push({ index: `${invocation}/tool-events.json`, ranges: sequenceRanges(standalone) });
  const history: ToolHistory = { ...prior, segments, publication: invocation ?? prior.publication };
  return { history, byExchange, standalone, unreviewed: events.filter(event => !reviewed(event.sequence)) };
}

/** Preserve the invocation's precise focus without duplicating index rows. */
export function evidenceSnapshot(evidence: EvidenceBundle | undefined, toolHistory: ToolHistory) {
  if (!evidence) return null;
  const { events, candidates, ...metadata } = evidence;
  const focus = sequenceRanges(events);
  return {
    // A pass sees an immutable prefix of the manifest, not its own copy of
    // every older segment or the publisher's mutable cancellation state.
    ...metadata, toolSegmentCount: toolHistory.segments.length, focus,
    candidates: candidates.map(({ baselineSnapshot, afterSnapshot, ...candidate }) => ({
      ...candidate,
      baselineSnapshot: baselineSnapshot && { ...baselineSnapshot, content: undefined },
      afterSnapshot: afterSnapshot && { ...afterSnapshot, content: undefined },
    })),
  };
}

/** Only pair exact, unique provider IDs in one scope. In particular an
 * interrupted command must not borrow a subsequent retry's result. */
function linkedSequences(events: readonly EvidenceEvent[]): Map<number, number> {
  const links = new Map<number, number>();
  const pending = new Map<string, EvidenceEvent | null>();
  for (const event of events) {
    if (!event.observationId || event.phase === "peer_message") continue;
    const key = JSON.stringify([event.adapter, event.exchangeSequence, event.childAgentId, event.toolName, event.observationId]);
    const previous = pending.get(key);
    if (event.phase === "tool_call") {
      pending.set(key, previous === undefined ? event : null);
    } else if (previous && !previous.riskSignals.includes("interrupted_before_result")) {
      links.set(previous.sequence, event.sequence);
      links.set(event.sequence, previous.sequence);
      pending.delete(key);
    }
  }
  return links;
}

/** Compare against the final redacted detail, never the raw tool payload.
 * Only a byte-for-byte reproducible preview may be dropped. In particular,
 * matching the prefix of a log or normalizing both strings is not enough. */
function indexedText(summary: string, detail: string | undefined, detailPath?: string) {
  if (detail === undefined) return { summary };
  if (!detailPath && detail === summary) return { summary, detailIsSummary: true };
  const retained = detailPath ? { detailPath } : { detail };
  // UTF-8 files replace lone surrogates. Never reconstruct a preview from
  // text that cannot round-trip through the external content store.
  if (detailPath && /\p{Cs}/u.test(detail)) return { ...retained, summary };
  // The error label is part of the display recipe, not an outcome signal.
  // A successful command can itself print a line starting with "error: ".
  const match = (preview: string, mode: string) => {
    if (summary === preview) return mode;
    if (summary === "error: " + preview) return "error:" + mode;
    return undefined;
  };
  const summaryFrom = match(detail, "detail") ?? match(compactEvidenceText(detail), "text");
  if (summaryFrom) return { ...retained, summaryFrom };
  if (/^(?:error: )?[{\[]/.test(summary)) {
    try {
      const json = match(JSON.stringify(JSON.parse(detail)), "json");
      if (json) return { ...retained, summaryFrom: json };
    } catch {
      // A command, diagnostic or clipped excerpt can look like JSON.
    }
  }
  return { ...retained, summary };
}

/** Valid JSON, with one event per line for read-only search and paging. Short
 * detail stays in the row; large outputs get their own directly readable
 * content path. Limit concurrent writes independently of the event count. */
export async function toolIndex(
  events: readonly EvidenceEvent[], store: BundleContentStore, dir: string, scope: readonly EvidenceEvent[],
): Promise<string> {
  // A question can publish the call while its result is still pending. The
  // result can point back, but the earlier index must never be rewritten.
  const links = linkedSequences(scope);
  const rows: string[] = [];
  for (let start = 0; start < events.length; start += 16) {
    const writes: Promise<void>[] = [];
    for (const event of events.slice(start, start + 16)) {
      const { detail, summary, isError: _isError, ...metadata } = event;
      const payload = detail !== undefined && detail.length > 768 ? store.put(detail, dir) : undefined;
      if (payload) writes.push(payload.written);
      const relatedSequence = links.get(event.sequence);
      rows.push(JSON.stringify({
        ...metadata,
        relatedSequence,
        outcome: reportedToolOutcome(event),
        ...indexedText(summary, detail, payload?.path),
      }));
    }
    await Promise.all(writes);
  }
  return `[\n${rows.join(",\n")}\n]\n`;
}

export function toolHistoryGuide(history: ToolHistory): string {
  const fresh = history.segments.slice(history.reviewedSegments);
  const rows = fresh.flatMap(segment => segment.ranges).reduce((sum, [first, last]) => sum + last - first + 1, 0);
  const latest = fresh.at(-1);
  return [
    `Tool history: ${rows} event(s) since the last completed assessment.`,
    ...(latest ? [`Latest index: \`${latest.index}\`.`] : []),
    "In `manifest.json` → `toolHistory.segments`, use only the first `toolSegmentCount` entries specified by this invocation's `evidence.json`. Paths are bundle-relative.",
    "Search those tool-events.json indexes by toolName, childAgentId, observationId, outcome or path. For text searches, include both those indexes and the files they reference via detailPath. The text may appear only in a referenced file.",
    "Read a page by line range (one event per line from line 2). Look up an exact event with e.g. `\"sequence\":42,`; follow relatedSequence to its other phase and detailPath for the full retained input or output.",
    "If a result arrived after its call was indexed, search newer indexes for the call's number in relatedSequence.",
    "Calls and child launches do not prove success. detailIsSummary: summary holds detail. summaryFrom uses detail or detailPath: detail=verbatim, json=compact JSON, text=fold whitespace and trim; error: modes prepend 'error: '. Missing or truncated payloads are incomplete.",
  ].join("\n");
}
