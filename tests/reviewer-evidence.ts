import type { EvidenceBundle, EvidenceEvent } from "../src/evidence";
import type { ToolHistory } from "../src/tool-history";

type Preview = "detail" | "text" | "json";
export type IndexRow = Omit<EvidenceEvent, "summary"> & {
  summary?: string;
  summaryFrom?: Preview | `error:${Preview}`;
  detailPath?: string;
  detailIsSummary?: true;
  relatedSequence?: number;
  outcome?: string;
};

/** Read only documented reviewer files. Kept self-contained so generic CLI
 * test reviewers can run this function in their own process. */
export function readReviewerEvidence(invocation: string): EvidenceBundle & { markdown: string } {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const root = join(invocation, "..", "..");
  const text = (path: string) => readFileSync(path, "utf8");
  const snapshot = JSON.parse(text(join(invocation, "evidence.json"))) as Omit<EvidenceBundle, "events"> & {
    toolSegmentCount: number; focus: [number, number][];
  };
  const events: EvidenceEvent[] = [];
  const { toolHistory } = JSON.parse(text(join(root, "manifest.json"))) as { toolHistory: ToolHistory };
  for (const segment of toolHistory.segments.slice(0, snapshot.toolSegmentCount)) {
    const rows = JSON.parse(text(join(root, segment.index))) as IndexRow[];
    for (const event of rows) {
      if (!snapshot.focus.some(([first, last]) => event.sequence >= first && event.sequence <= last)) continue;
      if (event.detailPath) event.detail = text(join(root, event.detailPath));
      if (event.detailIsSummary) event.detail = event.summary;
      let { summary } = event;
      if (event.summaryFrom) {
        if (event.detail === undefined || summary !== undefined) throw new Error("Invalid derived preview");
        const mode = event.summaryFrom.replace(/^error:/, "");
        const preview = mode === "json" ? JSON.stringify(JSON.parse(event.detail))
          : mode === "text" ? event.detail.replace(/\s+/g, " ").trim() : event.detail;
        summary = mode === event.summaryFrom ? preview : "error: " + preview;
      }
      if (summary === undefined) throw new Error("Missing tool preview");
      if (event.outcome && event.outcome !== "not reported") event.isError = event.outcome === "failure";
      events.push({ ...event, summary });
    }
  }
  const artifacts = JSON.parse(text(join(invocation, "artifacts", "index.json"))) as { path: string; kind: string; artifactPath?: string }[];
  for (const candidate of snapshot.candidates) {
    for (const [kind, file] of [["evidence-baseline", candidate.baselineSnapshot], ["evidence-after", candidate.afterSnapshot]] as const) {
      const artifact = artifacts.find(entry => entry.path === candidate.path && entry.kind === kind);
      if (file && artifact?.artifactPath) file.content = text(join(invocation, artifact.artifactPath));
    }
  }
  return { ...snapshot, events: events.sort((a, b) => a.sequence - b.sequence), markdown: text(join(invocation, "evidence.md")) };
}
