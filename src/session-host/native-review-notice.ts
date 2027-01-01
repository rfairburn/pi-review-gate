import { MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES } from "./native-review-hook-protocol";

export const NATIVE_TOOL_SCOPE_UNAVAILABLE_NOTICE
  = "review gate: automatic review using tool observations is unavailable without an exact native capture scope; this turn was not reviewed";

/**
 * Provider-visible text this lane composes out of host or reviewer strings.
 * The transport refuses a `userMessage` or `reason` carrying a C0/DEL/C1
 * control, and a refused verdict answers the closed `failed` code — which would
 * unreview a turn this host actually reviewed. So the characters that could
 * make a notice unsendable are folded out here, and newlines are kept only
 * where a notice is deliberately multi-line.
 */
export function noticeText(value: string): string {
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u2028\u2029]/g, " ");
}

/** Cut UTF-8 text to a byte bound on a character boundary, never mid-sequence. */
export function boundedText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const cut = Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8");
  return cut.endsWith("\ufffd") ? cut.slice(0, -1) : cut;
}

/**
 * Join the notices one verdict carries into the ONE bounded line the provider
 * shows. The transport refuses an over-bound `userMessage` and answers the
 * closed `failed` code, which would unreview a turn this host did review, so
 * the bound is enforced here instead — whole entries first, then a byte cut.
 */
export function boundedUserMessage(parts: readonly (string | undefined)[]): string | undefined {
  const kept: string[] = [];
  for (const part of parts) {
    const text = part === undefined ? "" : noticeText(part).trim();
    if (text && !kept.includes(text)) kept.push(text);
  }
  if (kept.length === 0) return undefined;
  // Whole notices first: the earliest one is the reason a turn was not
  // reviewed, so it is the last one worth shortening.
  while (kept.length > 1 && Buffer.byteLength(kept.join("\n"), "utf8") > MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES) kept.pop();
  return boundedText(kept.join("\n"), MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
}
