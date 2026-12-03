import { isNativeProviderTitle, MAX_NATIVE_SESSION_NAME_LENGTH } from "./protocol";

export { isNativeProviderTitle };

/** Project a valid provider title for display only; invalid input stays unavailable. */
export function projectNativeProviderTitleLabel(title: unknown): string | undefined {
  if (!isNativeProviderTitle(title)) return undefined;
  // The peer label requires JS-trimmed text; Codex can preserve U+FEFF at its edges.
  const label = title.trim();
  const points = Array.from(label);
  if (points.length <= MAX_NATIVE_SESSION_NAME_LENGTH) return label;
  // Whole code points (at most four bytes each), reserving one for the ellipsis,
  // stay within both published-label bounds. Never use this in place of the title.
  return `${points.slice(0, MAX_NATIVE_SESSION_NAME_LENGTH - 1).join("")}…`;
}
