/**
 * #911/#912 native Windows Claude inbox — INACTIVE borrowed-daemon ADMISSION
 * CHECK (pure, zero I/O).
 *
 * ## What this module is
 *
 * A portable admission check for an inbox delivery to a Claude daemon the
 * supervisor does NOT own. It validates, with no coercion and no native call:
 *
 * 1. the complete pin the trusted caller assembled from one positively pinned
 *    exact live inventory row — the numeric PID plus its kernel creation
 *    FILETIME, the exact trusted installed image and its verification-time
 *    libuv-shaped fingerprint (`dev`/`ino`/`size`/`mtimeNs`/`ctimeNs` plus the
 *    image's own creation FILETIME), and the expected exact conversation UUID,
 *    workspace, durable slot, and currency;
 * 2. the announced session UUID (canonical lowercase, and exactly the pinned
 *    one);
 * 3. the announced LOCAL inbox endpoint (the one exact pipe grammar).
 *
 * It then REFUSES, always, with `not-sent-image-unbound`. This build has no
 * running-image binding, so it has no proof path and no transport: it cannot
 * send, cannot expose a handle, and cannot claim a delivery.
 *
 * ## Why it refuses — the missing proof
 *
 * The only route this design had was to reopen the pathname
 * `QueryFullProcessImageNameW` reports and compare the current file's
 * `dev`/`ino`/`size`/`mtime`/`ctime`/birth metadata with the pin. That proves
 * the file AT THAT PATH currently matches the pin. It does NOT prove that that
 * file object is the one mapped as the running image: timestamp ordering is not
 * file-object identity, and the pinned file index is compared only with the
 * file named by the report, never with the mapped image itself. A replacement
 * that reproduces the pinned metadata, or a rename/replace race, therefore
 * cannot be excluded on that evidence.
 *
 * What IS established elsewhere is process identity, not image identity: the
 * landed direct-custody helpers prove a retained job-contained direct child,
 * the Windows inventory observer records a live PID and kernel creation time,
 * and a restricted pipe handle can attribute its server end to a PID. None of
 * those binds the pinned fingerprint to the file object backing that process
 * instance, so none of them may authorize a borrowed write. That is why this
 * module keeps the validators and refuses instead of exposing transport.
 *
 * ## What it does not do
 *
 * No interop declarations, no PowerShell or runspace, no native call, no
 * handle, no credential, no network, no filesystem open, no process contact,
 * no clock, and no bytes written. It accepts no token and no content. It never
 * returns a success code and never exposes a handle.
 *
 * ## Before any transport may be exposed
 *
 * A future transport needs, at minimum:
 *
 * 1. an exact running-image binding — independently established provenance
 *    that the pinned fingerprint names the file object mapped by that exact
 *    process instance (or an equivalent kernel-attested identity), not merely
 *    the file currently present at the reported path;
 * 2. a caller-visible hard deadline enforced independently of pipe open and
 *    write submission (overlapped I/O permits a pending completion; it does not
 *    bound submission), with a non-replayable unknown outcome if submission may
 *    have begun;
 * 3. the restrictions the borrowed design already specified: query-only
 *    process access, one restricted non-inheritable overlapped write handle,
 *    the kernel peer PID read on that same handle, at most one bounded request,
 *    no retry or replay, the landed not-sent / sent-unconfirmed / unknown
 *    dispositions, and no ownership, signalling, termination, wait,
 *    reparenting, or job assignment of the borrowed daemon.
 *
 * Until (1) and (2) exist, the only correct answer is the closed refusal this
 * module returns. The message bounds below are retained for that future
 * transport; they are not a capability.
 *
 * ## Inert
 *
 * No product path imports this module. It imports nothing, spawns nothing,
 * opens nothing, registers no hook, and adds no protocol opcode.
 */

/* ------------------------------------------------------------- constants */

/**
 * Message and grammar bounds retained for a future transport. They are the
 * landed inbox bounds, unchanged, so any later borrowed attempt could never be
 * larger than a direct one. Nothing here is used to send.
 */
export const WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS = Object.freeze({
  /** Largest admitted content, in UTF-8 bytes. */
  contentMaxBytes: 65536,
  /** Largest single frame line including its LF. */
  frameMaxBytes: 131072,
  /** Largest total write: two frames. */
  totalMaxBytes: 262144,
  tokenMinChars: 8,
  tokenMaxChars: 4096,
  /** Every pin field, and nothing else, is accepted. */
  pinFieldCount: 13,
  /** Candidate keys, and nothing else, are accepted by a future transport. */
  candidateKeyCount: 3,
  /** Largest accepted pinned path (image file and workspace), in characters. */
  pathMaxChars: 512,
  /** Largest accepted slot token, in characters. */
  slotMaxChars: 128,
});

/** The complete pin the caller must supply, and the only accepted key set. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_PIN_FIELDS = Object.freeze([
  "Pid",
  "CreatedTicks",
  "ImageFile",
  "ImageDev",
  "ImageIno",
  "ImageSize",
  "ImageMtimeNs",
  "ImageCtimeNs",
  "ImageBirthTicks",
  "SessionId",
  "Workspace",
  "Slot",
  "Currency",
] as const);

export type WindowsClaudeInboxBorrowedPinField = (typeof WINDOWS_CLAUDE_INBOX_BORROWED_PIN_FIELDS)[number];

/** The announced candidate keys a future transport would accept, and the only ones. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_CANDIDATE_KEYS = Object.freeze(["SessionId", "Endpoint", "Token"] as const);

/* ------------------------------------------------------------ grammars */

/** The only accepted endpoint prefix, case-exact: `\\.\pipe\LOCAL\`. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PREFIX = "\\\\.\\pipe\\LOCAL\\";

/** Largest accepted endpoint segment length (characters, all ASCII). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_SEGMENT_MAX = 200;

/**
 * The endpoint grammar for the .NET regex engine used by `-cnotmatch`, ending
 * with `\z` (in .NET `$` would also match before a final `\n`). Identical to the
 * landed endpoint grammar; the tests pin that equality.
 */
export const WINDOWS_CLAUDE_INBOX_BORROWED_LOCAL_PIPE_PS_PATTERN =
  String.raw`^\\\\\.\\pipe\\LOCAL\\[A-Za-z0-9._-]{1,200}\z`;

/** The pinned session UUID grammar (canonical lowercase). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_SESSION_UUID_PS_PATTERN =
  String.raw`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z`;

/** The PoC hook-token alphabet, 8..4096 characters (never printed or returned). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TOKEN_PS_PATTERN = String.raw`^[A-Za-z0-9+/=_.~-]{8,4096}\z`;

/** A positive PID: no sign, no plus, no leading zero, at most ten digits. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_PID_PS_PATTERN = String.raw`^[1-9][0-9]{0,9}\z`;

/** A positive FILETIME or currency: no sign, no leading zero, at most nineteen digits. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TICKS_PS_PATTERN = String.raw`^[1-9][0-9]{0,18}\z`;

/** An unsigned decimal fingerprint field: `0` or a positive integer. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_DECIMAL_PS_PATTERN = String.raw`^(?:0|[1-9][0-9]{0,19})\z`;

/** A slot token: the same bounded opaque id grammar the hook route already uses. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_SLOT_PS_PATTERN = String.raw`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\z`;

/**
 * A drive-absolute Windows path with no control character, no character that is
 * illegal in a file name, no alternate-data-stream colon, and at most 512
 * characters; a trailing separator, dot, or space is refused (Win32 strips them,
 * so the opened object would differ from the pinned name). `\\?\`, `\\.\`, UNC,
 * and relative forms are refused outright, never normalized.
 */
export const WINDOWS_CLAUDE_INBOX_BORROWED_PATH_PS_PATTERN =
  String.raw`^[A-Za-z]:\\[^"<>|?*:\x00-\x1f\x7f]{1,510}\z`;

/* ---------------------------------------------------------- TS-side parse */

const LOCAL_PIPE_PREFIX_CODES: readonly number[] = Object.freeze(
  // `\\.\pipe\LOCAL\` as UTF-16 code units.
  [0x5c, 0x5c, 0x2e, 0x5c, 0x70, 0x69, 0x70, 0x65, 0x5c, 0x4c, 0x4f, 0x43, 0x41, 0x4c, 0x5c],
);
const LOCAL_PIPE_SEGMENT_MAX = 200;
const TS_PATH = /^[A-Za-z]:\\[^"<>|?*:\x00-\x1f\x7f]{1,510}$/u;
const TS_SLOT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const TS_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const TS_PID = /^[1-9][0-9]{0,9}$/u;
const TS_TICKS = /^[1-9][0-9]{0,18}$/u;
const TS_DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/u;

function isSegmentCode(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x2e || // .
    code === 0x5f || // _
    code === 0x2d // -
  );
}

declare const WINDOWS_CLAUDE_INBOX_BORROWED_ENDPOINT_BRAND: unique symbol;

/** An endpoint string that passed {@link parseWindowsClaudeInboxBorrowedEndpoint} unchanged. */
export type WindowsClaudeInboxBorrowedEndpoint = string & {
  readonly [WINDOWS_CLAUDE_INBOX_BORROWED_ENDPOINT_BRAND]: true;
};

/** Closed endpoint refusal codes (the same four the landed endpoint parser uses). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_ENDPOINT_REFUSALS = Object.freeze([
  "endpoint-type",
  "endpoint-control",
  "endpoint-grammar",
  "endpoint-dot",
] as const);

export type WindowsClaudeInboxBorrowedEndpointRefusal =
  (typeof WINDOWS_CLAUDE_INBOX_BORROWED_ENDPOINT_REFUSALS)[number];

export type WindowsClaudeInboxBorrowedEndpointResult =
  | { readonly ok: true; readonly endpoint: WindowsClaudeInboxBorrowedEndpoint }
  | { readonly ok: false; readonly refusal: WindowsClaudeInboxBorrowedEndpointRefusal };

/**
 * Validate one announced endpoint exactly, with no normalization: the returned
 * endpoint is the SAME string value, and a refusal is one closed code.
 */
export function parseWindowsClaudeInboxBorrowedEndpoint(
  value: unknown,
): WindowsClaudeInboxBorrowedEndpointResult {
  if (typeof value !== "string") return Object.freeze({ ok: false as const, refusal: "endpoint-type" as const });
  const length = value.length;
  // Every C0 control byte (NUL, TAB, CR, LF, ...) and DEL, anywhere — a final newline is never trimmed.
  for (let i = 0; i < length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return Object.freeze({ ok: false as const, refusal: "endpoint-control" as const });
  }
  const prefixLength = LOCAL_PIPE_PREFIX_CODES.length;
  const segmentLength = length - prefixLength;
  if (segmentLength < 1 || segmentLength > LOCAL_PIPE_SEGMENT_MAX) {
    return Object.freeze({ ok: false as const, refusal: "endpoint-grammar" as const });
  }
  for (let i = 0; i < prefixLength; i += 1) {
    if (value.charCodeAt(i) !== LOCAL_PIPE_PREFIX_CODES[i]) {
      return Object.freeze({ ok: false as const, refusal: "endpoint-grammar" as const });
    }
  }
  for (let i = prefixLength; i < length; i += 1) {
    if (!isSegmentCode(value.charCodeAt(i))) {
      return Object.freeze({ ok: false as const, refusal: "endpoint-grammar" as const });
    }
  }
  // Reserved `.`/`..` and any trailing dot (every reserved dot segment ends in `.`).
  if (value.charCodeAt(length - 1) === 0x2e) return Object.freeze({ ok: false as const, refusal: "endpoint-dot" as const });
  return Object.freeze({ ok: true as const, endpoint: value as WindowsClaudeInboxBorrowedEndpoint });
}

/** True only for a canonical lowercase session UUID (the pinned and announced form). */
export function isWindowsClaudeInboxBorrowedSessionId(value: unknown): boolean {
  return typeof value === "string" && TS_UUID.test(value);
}

/** Closed pin refusal codes; one per field group, and never the offending value. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_PIN_REFUSALS = Object.freeze([
  "pin-type",
  "pin-fields",
  "pin-pid",
  "pin-created",
  "pin-image-file",
  "pin-image-fingerprint",
  "pin-image-birth",
  "pin-session",
  "pin-workspace",
  "pin-slot",
  "pin-currency",
] as const);

export type WindowsClaudeInboxBorrowedPinRefusal = (typeof WINDOWS_CLAUDE_INBOX_BORROWED_PIN_REFUSALS)[number];

/**
 * One fully validated pin. Every field is the caller's own unchanged string, so
 * the host can hand this record straight to the fixed source as a runtime value;
 * it names a process, an image, and expectations, and carries no credential.
 */
export type WindowsClaudeInboxBorrowedPin = Readonly<Record<WindowsClaudeInboxBorrowedPinField, string>>;

export type WindowsClaudeInboxBorrowedPinResult =
  | { readonly ok: true; readonly pin: WindowsClaudeInboxBorrowedPin }
  | { readonly ok: false; readonly refusal: WindowsClaudeInboxBorrowedPinRefusal };

function isBorrowedPath(value: string): boolean {
  if (!TS_PATH.test(value)) return false;
  const last = value.charCodeAt(value.length - 1);
  // Trailing `\`, `.`, or space: Win32 strips them, so the opened object would differ.
  return last !== 0x5c && last !== 0x2e && last !== 0x20;
}

function refusePin(refusal: WindowsClaudeInboxBorrowedPinRefusal): WindowsClaudeInboxBorrowedPinResult {
  return Object.freeze({ ok: false as const, refusal });
}

/**
 * Validate one caller-supplied pin completely, with no coercion and no default:
 * exactly thirteen own enumerable data properties, each a string that matches its
 * fixed grammar, with a PID inside the positive int32 range and a positive image
 * change time. A partial identity (a bare PID, or a PID with a pipe name) is
 * refused here, before anything is opened. Values are snapshotted from own data
 * descriptors, so an inherited field or an accessor can never be read, can never
 * be reported as complete, and can never throw through the caller; the returned
 * pin is that same validated snapshot. Only a closed code is returned on
 * refusal.
 */
export function parseWindowsClaudeInboxBorrowedPin(value: unknown): WindowsClaudeInboxBorrowedPinResult {
  if (typeof value !== "object" || value === null) return refusePin("pin-type");
  const record: Record<string, string> = Object.create(null);
  try {
    if (Array.isArray(value)) return refusePin("pin-type");
    if (Reflect.ownKeys(value).length !== WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS.pinFieldCount) return refusePin("pin-fields");
    for (const field of WINDOWS_CLAUDE_INBOX_BORROWED_PIN_FIELDS) {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string") {
        return refusePin("pin-fields");
      }
      record[field] = descriptor.value;
    }
  } catch {
    return refusePin("pin-fields");
  }
  const pid = record["Pid"] as string;
  if (!TS_PID.test(pid) || Number(pid) < 1 || Number(pid) > 2_147_483_647) return refusePin("pin-pid");
  if (!TS_TICKS.test(record["CreatedTicks"] as string)) return refusePin("pin-created");
  if (!isBorrowedPath(record["ImageFile"] as string)) return refusePin("pin-image-file");
  const dev = record["ImageDev"] as string;
  const ino = record["ImageIno"] as string;
  const size = record["ImageSize"] as string;
  const mtime = record["ImageMtimeNs"] as string;
  const ctime = record["ImageCtimeNs"] as string;
  const birth = record["ImageBirthTicks"] as string;
  if (!TS_DECIMAL.test(dev) || !TS_DECIMAL.test(ino) || !TS_DECIMAL.test(size)) return refusePin("pin-image-fingerprint");
  if (!TS_TICKS.test(mtime) || !TS_TICKS.test(ctime)) return refusePin("pin-image-fingerprint");
  if (!TS_TICKS.test(birth)) return refusePin("pin-image-birth");
  // The image must be able to predate the process it is claimed to back.
  if (BigInt(birth) > BigInt(record["CreatedTicks"] as string)) return refusePin("pin-image-birth");
  if (!TS_UUID.test(record["SessionId"] as string)) return refusePin("pin-session");
  if (!isBorrowedPath(record["Workspace"] as string)) return refusePin("pin-workspace");
  if (!TS_SLOT.test(record["Slot"] as string)) return refusePin("pin-slot");
  if (!TS_TICKS.test(record["Currency"] as string)) return refusePin("pin-currency");
  return Object.freeze({ ok: true as const, pin: Object.freeze(record) as WindowsClaudeInboxBorrowedPin });
}

/* ------------------------------------------------------------- admission */

/** The only values the admission check can return. None of them is a success. */
export type WindowsClaudeInboxBorrowedAdmissionRefusal =
  | "not-sent-pin"
  | "not-sent-candidate"
  | "not-sent-image-unbound";

/**
 * The complete admission outcome: a closed refusal code and a literal zero byte
 * count. There is deliberately no `ok`, no handle, and no success disposition.
 */
export interface WindowsClaudeInboxBorrowedAdmission {
  readonly code: WindowsClaudeInboxBorrowedAdmissionRefusal;
  readonly bytesWritten: 0;
}

/**
 * Validate the caller's pin, the announced UUID, and the announced endpoint,
 * then refuse: no credential or native handle is accepted, and this preflight
 * cannot send.
 *
 * The refusal set is exactly three codes. `not-sent-pin` and
 * `not-sent-candidate` mean the inputs did not match their exact grammars or
 * each other; nothing was opened, contacted, or written. A fully matching
 * announcement still returns `not-sent-image-unbound`, because the file at the
 * reported pathname is not proof of the running image (see the module docs).
 */
export function preflightWindowsClaudeInboxBorrowed(
  pin: unknown,
  announcedSessionId: unknown,
  announcedEndpoint: unknown,
): WindowsClaudeInboxBorrowedAdmission {
  const parsed = parseWindowsClaudeInboxBorrowedPin(pin);
  if (!parsed.ok) return { code: "not-sent-pin", bytesWritten: 0 };
  if (announcedSessionId !== parsed.pin.SessionId || !parseWindowsClaudeInboxBorrowedEndpoint(announcedEndpoint).ok) {
    return { code: "not-sent-candidate", bytesWritten: 0 };
  }
  // A verified file at the reported path does not identify the mapped image.
  return { code: "not-sent-image-unbound", bytesWritten: 0 };
}
