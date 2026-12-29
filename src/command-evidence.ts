// Node's stripVTControlCharacters differs across supported versions: Node 22
// can leave ":3m" inside a password key split by ESC[4:3m. Match complete
// CSI sequences (including colon parameters) and OSC titles/links terminated
// by BEL or ST. Never consume a subsequent log line to finish a title.
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const OSC = /(?:\x1b\]|\x9d)[^\r\n\x07\x1b\x9c\x9d]*(?:\x07|\x1b\\|\x9c)/g;

// A reset can also designate a character set (e.g. xterm's ESC ( B
// followed by ESC [ m), shift sets, or restore cursor and keypad modes.
const TERMINAL_MODE = /\x1b(?:[ -/]+[0-~]|[78=>DEHMNOc])|[\x0e\x0f]/g;

function stripCommandFormatting(raw: string): string {
  return raw.replace(OSC, "").replace(CSI, "").replace(TERMINAL_MODE, "");
}

export function omittedCommandStream(raw: string, stream: string): string {
  return `[${stream} omitted: ${raw.length} characters]`;
}

const UNSUPPORTED_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/** C0/C1 controls and DEL, except tab, line feed and carriage return.
 * Use search, not test: a global regex keeps its position between tests. */
export function hasUnsupportedControls(text: string): boolean {
  return text.search(UNSUPPORTED_CONTROLS) !== -1;
}

/** Pi and worker recorders accepted mixed streams before formatting removal.
 * Drop individual residual controls there, not the surrounding diagnostics. */
export function readableCommandText(raw: string, stream: string): string {
  const plain = stripCommandFormatting(raw).replace(UNSUPPORTED_CONTROLS, "");
  return plain || !raw ? plain : omittedCommandStream(raw, stream);
}

/** Only for captured command output, never command input or identifiers.
 * Remove terminal formatting before media filtering, redaction and clipping:
 * an escape can split a sensitive key or its value. */
export function commandEvidenceText(raw: string, stream: string, onOmit: () => void): string {
  const plain = stripCommandFormatting(raw);
  // A nonempty text block must stay selected. An empty replacement could
  // make the renderer fall back to unrelated structured result fields.
  if ((plain || !raw) && !hasUnsupportedControls(plain)) return plain;
  onOmit();
  return omittedCommandStream(raw, stream);
}
