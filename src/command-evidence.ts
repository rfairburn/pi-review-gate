import { stripVTControlCharacters } from "node:util";

export function omittedCommandStream(raw: string, stream: string): string {
  return `[${stream} omitted: ${raw.length} characters]`;
}

const UNSUPPORTED_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/** Pi and worker recorders accepted mixed streams before formatting removal.
 * Drop individual residual controls there, not the surrounding diagnostics. */
export function readableCommandText(raw: string, stream: string): string {
  const plain = stripVTControlCharacters(raw).replace(UNSUPPORTED_CONTROLS, "");
  return plain || !raw ? plain : omittedCommandStream(raw, stream);
}

/** Only for captured command output, never command input or identifiers.
 * Remove terminal formatting before media filtering, redaction and clipping:
 * an escape can split a sensitive key or its value. */
export function commandEvidenceText(raw: string, stream: string, onOmit: () => void): string {
  const plain = stripVTControlCharacters(raw);
  // A nonempty text block must stay selected. An empty replacement could
  // make the renderer fall back to unrelated structured result fields.
  if ((plain || !raw) && plain.search(UNSUPPORTED_CONTROLS) === -1) return plain;
  onOmit();
  return omittedCommandStream(raw, stream);
}
