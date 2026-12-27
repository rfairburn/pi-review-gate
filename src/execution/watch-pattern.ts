import { compileMatchers, MAX_MATCH_LINE_CHARS, MAX_PATTERN_CHARS } from "../background-shell/jobs";
import { isRecord } from "../record-guard";
import { redactBrowserToolInput, redactSensitiveText, redactSensitiveValue } from "../redaction";
import { EVIDENCE_PREVIEW_CHARS } from "./evidence/types";
import type { WatchSource } from "./watch-events";

export interface WatchRules {
  match: string[];
  sources?: WatchSource[];
}

export interface WatchMatch {
  taskId: string;
  source: WatchSource;
  pattern: string;
  excerpt: string;
}

// Keep actual line breaks in nested text blocks (JSON.stringify would turn a
// multi-megabyte log into one escaped line). Never join separate events.
function* fields(value: unknown, includeKeys: boolean): Generator<string> {
  if (Array.isArray(value)) {
    for (const item of value) yield* fields(item, includeKeys);
  } else if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      // Argument names are part of a call; result keys like error: null
      // are not output and must not consume a one-shot watch.
      if (includeKeys) yield redactSensitiveText(key);
      yield* fields(child, includeKeys);
    }
  } else if (value != null) yield String(value);
}

function* candidates(source: WatchSource, payload: unknown): Generator<string> {
  // Redact before splitting: credentials can span lines or window boundaries.
  if (source === "tool_call" && isRecord(payload) && typeof payload.toolName === "string") {
    yield redactSensitiveText(payload.toolName);
    yield* fields(redactBrowserToolInput(payload.toolName, payload.input), true);
  } else {
    yield* fields(redactSensitiveValue(payload), false);
  }
}

export function compileWatch(rules: WatchRules) {
  const matchers = compileMatchers(rules.match);
  const sources = rules.sources && new Set(rules.sources);
  return (taskId: string, source: WatchSource, payload: unknown): WatchMatch | undefined => {
    if (sources && !sources.has(source)) return;
    for (const text of candidates(source, payload)) {
      // Bound each RE2 invocation without throwing away long single-line
      // results. Overlap enough to retain every bounded literal at a seam.
      for (const [line] of text.matchAll(/[^\r\n]+/g)) {
        for (let start = 0; ; start += MAX_MATCH_LINE_CHARS - MAX_PATTERN_CHARS) {
          const window = line.slice(start, start + MAX_MATCH_LINE_CHARS);
          const hit = matchers.locate(window);
          if (hit) {
            const { index, pattern } = hit;
            const from = Math.max(0, index - 80);
            // Copy the short slice so a pending wake cannot pin the entire result.
            const excerpt = Buffer.from(window.slice(from, from + EVIDENCE_PREVIEW_CHARS)).toString();
            return { taskId, source, pattern: redactSensitiveText(pattern), excerpt };
          }
          if (start + MAX_MATCH_LINE_CHARS >= line.length) break;
        }
      }
    }
    return undefined;
  };
}
