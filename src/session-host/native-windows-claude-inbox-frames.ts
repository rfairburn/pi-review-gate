/**
 * #911/#912: the ONE landed fixed two-frame Claude inbox encoding, as a pure
 * module with no import at all.
 *
 * The proven Windows Claude daemon inbox accepts exactly two newline-delimited
 * JSON frames on one connection, in this order, and answers with no reply byte:
 *
 *   {"type":"auth","token":<provider hook token>}
 *   {"type":"user","session_id":<exact session id>,"message":{"role":"user","content":<text>}}
 *
 * The auth frame carries no `session_id` (it did not in the real probe). The
 * content is escaped the way the proven writer escapes it: backslash, quote,
 * and the 32 C0 controls, with the `\b \t \n \f \r` short forms and lowercase
 * `\u00xx` for the rest. The rules are restated here as data, not inferred:
 * this module forms no connection, reads no environment, and approves nothing.
 *
 * It is the single source of those bytes for every Windows sender, so no
 * second copy of the escaping rule can drift from the proven one. A refusal is
 * `null` for any input outside the landed grammar and bounds; the value itself
 * is never normalized, and no caller-supplied frame or mode exists.
 */

/** Largest accepted message content, in UTF-8 bytes (the landed bound). */
const CONTENT_MAX_BYTES = 65_536;
/** Largest accepted single encoded frame line, including its newline (the landed bound). */
const FRAME_MAX_BYTES = 131_072;

/** The canonical lowercase 8-4-4-4-12 conversation UUID, the only accepted session id. */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** The proven bounded provider hook token alphabet `[A-Za-z0-9+/=_.~-]`, 8..4096 characters. */
const TOKEN_PATTERN = /^[A-Za-z0-9+/=_.~-]{8,4096}$/u;
/** A lone UTF-16 surrogate (a strict UTF-8 encoder refuses it). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * The landed fixed two-frame Claude inbox encoding: the auth frame
 * `{"type":"auth","token":...}` followed by the user frame carrying the escaped
 * content. `null` for any input outside the landed grammar and bounds. Pure;
 * the returned buffer is fresh and the caller zeroes it when it is done.
 */
export function encodeWindowsClaudeInboxBorrowedFrames(sessionId: unknown, token: unknown, content: unknown): Buffer | null {
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) return null;
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
  if (typeof content !== "string" || content.length === 0 || content.length > CONTENT_MAX_BYTES) return null;
  if (LONE_SURROGATE.test(content)) return null;
  const contentBytes = Buffer.byteLength(content, "utf8");
  if (contentBytes < 1 || contentBytes > CONTENT_MAX_BYTES) return null;
  let escaped = "";
  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index);
    if (code === 0x5c) escaped += "\\\\";
    else if (code === 0x22) escaped += '\\"';
    else if (code === 8) escaped += "\\b";
    else if (code === 9) escaped += "\\t";
    else if (code === 10) escaped += "\\n";
    else if (code === 12) escaped += "\\f";
    else if (code === 13) escaped += "\\r";
    else if (code < 0x20) escaped += `\\u${code.toString(16).padStart(4, "0")}`;
    else escaped += content[index];
  }
  const user = Buffer.from(`{"type":"user","session_id":"${sessionId}","message":{"role":"user","content":"${escaped}"}}\n`, "utf8");
  const auth = Buffer.from(`{"type":"auth","token":"${token}"}\n`, "utf8");
  if (user.length > FRAME_MAX_BYTES || auth.length > FRAME_MAX_BYTES) return null;
  return Buffer.concat([auth, user]);
}
