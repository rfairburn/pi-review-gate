import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BundleContentStore } from "./bundle-content-store";
import { reportedToolOutcome, type EvidenceBundle, type EvidenceEvent } from "./evidence";
import type { ReviewExchangeContext } from "./state";

/** Paths here are relative to the bundle, never to the process cwd. A segment
 * belongs to the exchange (or, for work with no exchange, the invocation)
 * that first published it. Snapshots contain references, not copies of rows. */
export interface ToolSegment {
  index: string;
  first: number;
  last: number;
  count: number;
}

export interface ToolHistory {
  segments: ToolSegment[];
  /** Last published reviewer boundary, not the latest no-review exchange. */
  reviewedThrough: number;
  publication?: { path: string; previous: number };
}

export async function priorToolHistory(dir: string): Promise<ToolHistory> {
  let text: string;
  try { text = await readFile(join(dir, "manifest.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { segments: [], reviewedThrough: 0 };
    throw error;
  }
  const history: ToolHistory | undefined = JSON.parse(text).toolHistory;
  if (!history) return { segments: [], reviewedThrough: 0 };
  if (!Number.isSafeInteger(history.reviewedThrough) || history.reviewedThrough < 0 || !Array.isArray(history.segments)
    || !history.segments.every(segment => /^(?:exchanges|reviews|questions)\/[0-9]+\/tool-events\.json$/.test(segment.index)
      && Number.isSafeInteger(segment.first) && segment.first > 0 && Number.isSafeInteger(segment.last) && segment.last >= segment.first
      && Number.isSafeInteger(segment.count) && segment.count > 0)) throw new Error("Invalid tool history in review manifest");
  // Canceled invocations are replaced with a tombstone. Their standalone
  // index is gone, and the next reviewer still needs the pre-cancel delta.
  const publication = history.publication;
  if (publication) {
    if (!/^(?:reviews|questions)\/[0-9]+$/.test(publication.path) || !Number.isSafeInteger(publication.previous)
      || publication.previous < 0 || publication.previous > history.reviewedThrough) throw new Error("Invalid tool history boundary");
    try { await access(join(dir, publication.path, "CANCELED.md")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return history;
      throw error;
    }
    return { segments: history.segments.filter(segment => segment.index !== `${publication.path}/tool-events.json`),
      reviewedThrough: publication.previous };
  }
  return history;
}

function toolSegment(index: string, events: readonly EvidenceEvent[]): ToolSegment {
  return { index, first: events[0]!.sequence, last: events.at(-1)!.sequence, count: events.length };
}

/** A worker's first assessment need not have a completed exchange. Questions
 * can also expose part of an exchange before it is sealed. Allocate each
 * event to its first index, never to both a pass and an exchange. */
export function planToolHistory(
  prior: ToolHistory, exchanges: readonly ReviewExchangeContext[], events: readonly EvidenceEvent[],
  invocation?: { path: string; question: boolean },
) {
  const segments = [...prior.segments];
  const through = segments.at(-1)?.last ?? 0;
  const used = new Set<number>();
  const byExchange = new Map<number, EvidenceEvent[]>();
  for (const exchange of exchanges) {
    const fresh = exchange.evidenceEvents.filter(event => event.sequence > through && !used.has(event.sequence));
    for (const event of fresh) used.add(event.sequence);
    byExchange.set(exchange.sequence, fresh);
    if (fresh.length) segments.push(toolSegment(`exchanges/${String(exchange.sequence).padStart(4, "0")}/tool-events.json`, fresh));
  }
  const standalone = events.filter(event => event.sequence > through && !used.has(event.sequence));
  if (standalone.length && invocation) segments.push(toolSegment(`${invocation.path}/tool-events.json`, standalone));
  segments.sort((a, b) => a.last - b.last);
  const history: ToolHistory = {
    segments,
    reviewedThrough: invocation && !invocation.question ? segments.at(-1)?.last ?? 0 : prior.reviewedThrough,
    publication: invocation ? { path: invocation.path, previous: prior.reviewedThrough } : prior.publication,
  };
  return { history, byExchange, standalone };
}

/** Preserve the invocation's precise focus without duplicating index rows. */
export function evidenceSnapshot(evidence: EvidenceBundle | undefined, toolHistory: ToolHistory) {
  if (!evidence) return null;
  const { events, markdown: _rendered, candidates, ...metadata } = evidence;
  const focus: Array<[number, number]> = [];
  for (const { sequence } of events) {
    const previous = focus.at(-1);
    if (previous && previous[1] === sequence - 1) previous[1] = sequence;
    else focus.push([sequence, sequence]);
  }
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
    if (!event.observationId) continue;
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
        summary,
        ...(payload ? { detailPath: payload.path } : detail === summary ? { detailIsSummary: true } : { detail }),
      }));
    }
    await Promise.all(writes);
  }
  return `[\n${rows.join(",\n")}\n]\n`;
}

export function toolHistoryGuide(history: ToolHistory, previous: number): string {
  const fresh = history.segments.filter(segment => segment.last > previous);
  const rows = fresh.reduce((sum, segment) => sum + segment.count, 0);
  const latest = fresh.at(-1);
  return [
    `Tool history: ${rows} new event(s) since ${previous ? `#${previous}` : "the start"}.`,
    ...(latest ? [`Latest index: \`${latest.index}\` (#${latest.first}–#${latest.last}).`] : []),
    "In `manifest.json` → `toolHistory.segments`, use only the first `toolSegmentCount` entries specified by this invocation's `evidence.json`. Paths are bundle-relative.",
    "Search only those tool-events.json files by toolName, childAgentId, observationId, outcome, path or text. Read a page by line range (one event per line from line 2). Look up an exact event with e.g. `\"sequence\":42,`; follow relatedSequence to its other phase and detailPath for the full retained input or output. Search within that file for diagnostics.",
    "If a result arrived after its call was indexed, search newer indexes for the call's number in relatedSequence.",
    "A call without a linked result does not prove success. A child launch is not the outcome of its assignment. When detailIsSummary is true the summary is the full detail. Otherwise a missing detail and detailPath or a truncation marker means the full payload was not captured.",
  ].join("\n");
}
