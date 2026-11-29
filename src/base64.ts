/**
 * Dependency-free strict/canonical Base64 syntax validation.
 *
 * Durable checkpoint records and session-host graphics payloads both need the
 * same complete-string check, so this module owns the one linear implementation
 * instead of duplicating it per caller. It has no imports and no policy: length
 * caps, decoded-size bounds, and payload (PNG) checks stay with each caller.
 */

/** 6-bit base64 index of each ASCII character (-1 outside the alphabet). */
const BASE64_INDEX: Int8Array = (() => {
  const table = new Int8Array(256).fill(-1);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i += 1) table[alphabet.charCodeAt(i)] = i;
  return table;
})();

/**
 * Linear-time strict base64 validation. The previous group-repetition regex
 * (`/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/`)
 * recurses in V8 and stack-overflows on the multi-megabyte payloads durable
 * records reload and the session host accepts, so a maximum-size input could
 * raise `RangeError: Maximum call stack size exceeded` instead of a clean
 * accept or reject. This scan is linear and checks the complete encoding's
 * alphabet, length, and padding placement only: the empty string, or a
 * multiple of four characters over [A-Za-z0-9+/] with at most two trailing
 * "=" padding characters. A syntactically complete encoding whose final data
 * character carries nonzero unused bits is still accepted here —
 * `isCanonicalBase64` below adds that check, and callers that need byte-exact
 * round-trips compare `Buffer.from(value, "base64").toString("base64")` too.
 */
export function isStrictBase64(value: string): boolean {
  const len = value.length;
  if (len % 4 !== 0) return false;
  let i = 0;
  for (; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 61 /* "=" */) break; // padding begins here
    if (code >= BASE64_INDEX.length || BASE64_INDEX[code] < 0) return false;
  }
  // Padding may only occupy the final one or two positions.
  if (i < len - 2) return false;
  for (; i < len; i += 1) {
    if (value.charCodeAt(i) !== 61 /* "=" */) return false;
  }
  return true;
}

/**
 * Strict plus canonical: the unused low bits of the final data character
 * must be zero, so the encoding is exactly what `Buffer.toString("base64")`
 * would emit for its decoded bytes. Linear-time like isStrictBase64.
 */
export function isCanonicalBase64(value: string): boolean {
  if (!isStrictBase64(value)) return false;
  const len = value.length;
  if (len === 0) return true;
  if (value.charCodeAt(len - 1) !== 61 /* "=" */) return true; // no padding: fully canonical
  if (value.charCodeAt(len - 2) === 61 /* "=" */) {
    // "XX==": the low 4 bits of the last data character must be zero.
    const index = BASE64_INDEX[value.charCodeAt(len - 3)];
    return index >= 0 && (index & 0x0f) === 0;
  }
  // "XXX=": the low 2 bits of the last data character must be zero.
  const index = BASE64_INDEX[value.charCodeAt(len - 2)];
  return index >= 0 && (index & 0x03) === 0;
}
