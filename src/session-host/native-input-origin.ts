/**
 * Host-minted viewer scope tokens for the session host's input surfaces.
 *
 * This is a pure commitment utility: no timers, no environment or capture
 * toggles, no stream state, and no behavior of its own — it only mints, parses,
 * and verifies opaque token strings. A token is descriptive and echoable, never
 * a grant: authority stays with the host's own live-record, mode, and
 * current-fact checks, and a token can never choose a target or an input
 * destination on its own.
 *
 * Three separate commitment families live here, one per input scope:
 *
 * - {@linkcode mintNativeViewerScopeToken} (`nvs1`) commits to the immutable
 *   facts of one viewer's input scope over one Pi native conversation under one
 *   registration. For a copy captured on a hosted row's terminal surface, it
 *   re-verifies that the viewer whose input was last accepted at capture time
 *   is still eligible; it does not prove that the viewer's input caused the copy.
 * - {@linkcode mintNativeViewerStartupScopeToken} (`nvst1`) commits to the same
 *   facts for a hosted Pi row's explicit startup phase, which names NO Pi
 *   conversation.
 * - {@linkcode mintNativeViewerNativeCliScopeToken} (`nvcli1`) commits to the
 *   facts of one hosted provider CLI row's current owned PTY process
 *   incarnation.
 *
 * Each family has its own tag, its own commitment domain, and its own key
 * derivation, so a token of one family never parses or verifies as another. The
 * native CLI family is the one family whose key material is NOT a Pi
 * registration: a hosted provider child has no bootstrap and no token, so its
 * scope key derives from an owner-private per-incarnation secret the manager
 * mints when it takes ownership of that child's PTY and never exposes.
 *
 * Verification is constant-time and always recomputed against the CURRENT facts:
 * a retired viewer, replaced row, new run, new registration, rotated generation,
 * new conversation epoch, ABA geometry change, newer viewer revision, or
 * replaced process incarnation verifies to false. Nothing here enables remote
 * input or states any permission.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { isValidNativeSessionId, type SessionHostBootstrap } from "./protocol";
import { isNativeCliBackend, type NativeCliBackend } from "./session-backend";

/**
 * Technical bound for ONE complete `viewer` input dispatch, in raw decoded
 * native bytes. It is derived, not chosen: the already-agreed 1 MiB
 * bracketed-paste TEXT body plus the two six-byte bracket markers
 * (`ESC [ 2 0 0 ~`, `ESC [ 2 0 1 ~`) that wrap it. The host admits a viewer's
 * own bytes against this bound before they reach the row's PTY; the 1 MiB wire
 * body policy is unchanged, and this counts raw decoded bytes — never encoded
 * transport, envelope JSON, or JavaScript string length.
 */
export const NATIVE_INPUT_VIEWER_MAX_PAYLOAD_BYTES = 1024 * 1024 + 2 * 6;
/** Bound for one host-minted viewer scope token of any family. */
export const NATIVE_INPUT_VIEWER_SCOPE_TOKEN_CHARS = 128;

/** Bounded printable-ASCII fact field; no scope field accepts a control byte. */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
/** Base derivation domain shared by every registration-derived scope key. */
const KEY_DOMAIN = "pi-review-gate/native-input/v1\0";
/** Mirrors the existing descriptor's UUID-like bounded identity shape. */
const IDENTITY_PATTERN = /^[0-9a-f-]{1,128}$/i;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/i;
/** One canonical viewer scope token: tag, opaque single-label handle, commitment. */
const SCOPE_PATTERN = /^nvs1\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.([0-9a-f]{32})$/;
const SCOPE_DOMAIN = "pi-review-gate/native-input-viewer-scope/v1\0";
/** Separate commitment key per registration identity, derived below {@linkcode KEY_DOMAIN}. */
const SCOPE_KEY_DOMAIN = "viewer-scope-key\0";
const SCOPE_COMMITMENT_CHARS = 32;
const SCOPE_FIELD_MAX_CHARS = 128;

interface Registration {
  readonly key: Buffer;
  readonly instanceId: string;
  readonly generation: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Derives the private per-registration key from the existing descriptor. */
function registrationOf(bootstrap: SessionHostBootstrap): Registration {
  const candidate: unknown = bootstrap;
  if (!isRecord(candidate)
    || typeof candidate.token !== "string" || !TOKEN_PATTERN.test(candidate.token)
    || typeof candidate.instanceId !== "string" || !IDENTITY_PATTERN.test(candidate.instanceId)
    || typeof candidate.generation !== "string" || !IDENTITY_PATTERN.test(candidate.generation)) {
    throw new Error("Invalid native input registration");
  }
  const token = candidate.token as string;
  return {
    key: Buffer.from(token, "hex"),
    instanceId: candidate.instanceId as string,
    generation: candidate.generation as string,
  };
}

/**
 * The immutable facts one viewer scope token commits to. Every field is a fact the
 * host already owns — the host run that registered the viewer, the viewer's own
 * identity and revision, the row it displays, the exact registration, the current
 * native conversation tuple, and the row's canonical geometry and its revision —
 * and none of them is chosen by the caller of a write. Terminal TEXT changes are
 * deliberately absent: new output on an unchanged conversation never moves the
 * input owner.
 */
export interface NativeViewerScopeFacts {
  readonly hostRunId: string;
  readonly viewerId: string;
  readonly viewerRevision: number;
  readonly rowId: string;
  readonly registrationIdentity: string;
  readonly registrationGeneration: string;
  readonly nativeSessionId: string;
  readonly nativeSessionEpoch: number;
  readonly cols: number;
  readonly rows: number;
  readonly geometryRevision: number;
}

/** The only thing a scope token exposes to a parser: its opaque viewer handle. */
export interface NativeViewerScopeHandle {
  readonly viewerId: string;
}

const SCOPE_TAG = "nvs1.";
/** The handle label shape is the same one {@linkcode SCOPE_PATTERN} parses. */
const SCOPE_HANDLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SCOPE_COMMITMENT_PATTERN = /^[0-9a-f]{32}$/;

function scopeField(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= SCOPE_FIELD_MAX_CHARS
    && PRINTABLE_ASCII.test(value);
}

function scopeOrdinal(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Closed, strictly bounded fact shape; anything else mints and verifies nothing. */
function isValidScopeFacts(value: unknown): value is NativeViewerScopeFacts {
  if (!isRecord(value) || !exactKeys(value, [
    "hostRunId", "viewerId", "viewerRevision", "rowId", "registrationIdentity", "registrationGeneration",
    "nativeSessionId", "nativeSessionEpoch", "cols", "rows", "geometryRevision",
  ])) {
    return false;
  }
  const viewerId: unknown = value.viewerId;
  const epoch: unknown = value.nativeSessionEpoch;
  const cols: unknown = value.cols;
  const rows: unknown = value.rows;
  return scopeField(value.hostRunId)
    && typeof viewerId === "string" && SCOPE_HANDLE_PATTERN.test(viewerId)
    && scopeOrdinal(value.viewerRevision)
    && scopeField(value.rowId)
    && scopeField(value.registrationIdentity)
    && scopeField(value.registrationGeneration)
    // The native conversation identity keeps the protocol's own domain: opaque,
    // bounded in UTF-8 bytes, path-free and control-free, and it may be non-ASCII.
    && isValidNativeSessionId(value.nativeSessionId)
    && scopeOrdinal(epoch) && epoch >= 1
    && scopeOrdinal(cols) && cols >= 1
    && scopeOrdinal(rows) && rows >= 1
    && scopeOrdinal(value.geometryRevision);
}

/**
 * Domain-separated commitment under THIS registration's existing bootstrap key.
 * No new secret, no new state, and no reusable digest: a different registration,
 * run, row, registration identity/generation, native tuple, geometry revision, or
 * viewer revision produces a different commitment.
 */
function scopeCommitment(key: Buffer, facts: NativeViewerScopeFacts): string {
  // Every validated field excludes NUL (the printable-ASCII fields by shape, the
  // native conversation identity by the protocol's own control-free rule), so the
  // separators cannot appear inside a value and the encoding cannot be re-associated.
  return createHmac("sha256", key)
    .update(SCOPE_DOMAIN)
    .update(facts.hostRunId).update("\0")
    .update(facts.viewerId).update("\0")
    .update(String(facts.viewerRevision)).update("\0")
    .update(facts.rowId).update("\0")
    .update(facts.registrationIdentity).update("\0")
    .update(facts.registrationGeneration).update("\0")
    .update(facts.nativeSessionId).update("\0")
    .update(String(facts.nativeSessionEpoch)).update("\0")
    .update(String(facts.cols)).update("\0")
    .update(String(facts.rows)).update("\0")
    .update(String(facts.geometryRevision))
    .digest("hex").slice(0, SCOPE_COMMITMENT_CHARS);
}

/**
 * The commitment key one fact set is bound to, or undefined when it is bound to
 * nothing. The key is derived from this registration's own identity and generation
 * rather than used as raw key bytes, and the facts must name that same
 * registration: a foreign instance, a rotated generation, or facts describing
 * another registration produces a different key or no key at all, and never a
 * coincidence of shared key material.
 */
function scopeKey(bootstrap: SessionHostBootstrap, facts: NativeViewerScopeFacts): Buffer | undefined {
  if (!isValidScopeFacts(facts)) return undefined;
  return registrationScopeKey(bootstrap, facts.registrationIdentity, facts.registrationGeneration, SCOPE_KEY_DOMAIN);
}

/**
 * One registration-derived commitment key under a caller-fixed key domain. The
 * conversation scope and the startup scope each use their own domain, so the two
 * commitment families never share key material even for identical facts.
 */
function registrationScopeKey(
  bootstrap: SessionHostBootstrap,
  registrationIdentity: string,
  registrationGeneration: string,
  keyDomain: string,
): Buffer | undefined {
  let registration: Registration;
  try {
    registration = registrationOf(bootstrap);
  } catch {
    // A malformed registration mints nothing; it never throws into a caller's
    // input path and never falls back to another key.
    return undefined;
  }
  if (registrationIdentity !== registration.instanceId
    || registrationGeneration !== registration.generation) return undefined;
  return createHmac("sha256", registration.key)
    .update(KEY_DOMAIN).update(keyDomain)
    .update(registration.instanceId).update("\0").update(registration.generation)
    .digest();
}

/**
 * Mint one host-side viewer scope token: `<handle>.<commitment>` inside the
 * existing opaque-origin bound. Returns undefined when the facts are incomplete or
 * the token would not fit the bound — the caller then has no input source, which is
 * a refusal, never a partially described one.
 */
export function mintNativeViewerScopeToken(
  bootstrap: SessionHostBootstrap, facts: NativeViewerScopeFacts,
): string | undefined {
  if (!isValidScopeFacts(facts)) return undefined;
  const key = scopeKey(bootstrap, facts);
  if (key === undefined) return undefined;
  const token = `${SCOPE_TAG}${facts.viewerId}.${scopeCommitment(key, facts)}`;
  return token.length <= NATIVE_INPUT_VIEWER_SCOPE_TOKEN_CHARS ? token : undefined;
}

/**
 * Canonical parse of one scope token: tag, single opaque handle, 32-hex
 * commitment, nothing else. Parsing is only a lookup aid — it authenticates
 * nothing, and an unparseable token never reaches a viewer.
 */
export function parseNativeViewerScopeToken(token: unknown): NativeViewerScopeHandle | undefined {
  if (typeof token !== "string") return undefined;
  const match = SCOPE_PATTERN.exec(token);
  if (match === null) return undefined;
  return Object.freeze({ viewerId: match[1]! });
}

/**
 * Verify a received scope token against the CURRENT facts and THIS registration's
 * key: the handle must name the same viewer the facts describe, and the commitment
 * must match the one recomputed now, in constant time. A token is only ever
 * evidence that these facts were the facts; it grants nothing by itself, and a
 * retired viewer, replaced row, new run, new registration, new native epoch, ABA
 * geometry change, or newer viewer revision verifies to false.
 */
export function verifyNativeViewerScopeToken(
  bootstrap: SessionHostBootstrap, token: unknown, facts: NativeViewerScopeFacts,
): boolean {
  // Facts are validated before anything touches them: a hostile caller cannot make
  // verification throw on a malformed fact set.
  if (!isValidScopeFacts(facts)) return false;
  const handle = parseNativeViewerScopeToken(token);
  if (handle === undefined || handle.viewerId !== facts.viewerId) return false;
  const key = scopeKey(bootstrap, facts);
  if (key === undefined) return false;
  const received = (token as string).slice(SCOPE_TAG.length + handle.viewerId.length + 1);
  if (!SCOPE_COMMITMENT_PATTERN.test(received)) return false;
  const expected = Buffer.from(scopeCommitment(key, facts), "latin1");
  const actual = Buffer.from(received, "latin1");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/* ------------------------------------------------------------------------- *
 * Startup-phase viewer scope (separate commitment family)
 * ------------------------------------------------------------------------- */

/**
 * The immutable facts one STARTUP-phase viewer scope token commits to: the same
 * host run, viewer identity and revision, row, exact registration and generation,
 * and canonical geometry and revision as a conversation scope, and NO native
 * conversation field at all — never a null, empty, or fabricated tuple. The token
 * is a descriptive commitment, never an independent grant: changing ANY fact
 * invalidates it, and the host's own live startup-phase fact is still required.
 */
export interface NativeViewerStartupScopeFacts {
  readonly hostRunId: string;
  readonly viewerId: string;
  readonly viewerRevision: number;
  readonly rowId: string;
  readonly registrationIdentity: string;
  readonly registrationGeneration: string;
  readonly cols: number;
  readonly rows: number;
  readonly geometryRevision: number;
}

const STARTUP_SCOPE_TAG = "nvst1.";
/** One canonical startup scope token; it can never match {@linkcode SCOPE_PATTERN}. */
const STARTUP_SCOPE_PATTERN = /^nvst1\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.([0-9a-f]{32})$/;
const STARTUP_SCOPE_DOMAIN = "pi-review-gate/native-input-viewer-startup-scope/v1\0";
/** Separate registration-derived key domain, distinct from {@linkcode SCOPE_KEY_DOMAIN}. */
const STARTUP_SCOPE_KEY_DOMAIN = "viewer-startup-scope-key\0";

function isValidStartupScopeFacts(value: unknown): value is NativeViewerStartupScopeFacts {
  if (!isRecord(value) || !exactKeys(value, [
    "hostRunId", "viewerId", "viewerRevision", "rowId", "registrationIdentity", "registrationGeneration",
    "cols", "rows", "geometryRevision",
  ])) {
    return false;
  }
  const viewerId: unknown = value.viewerId;
  const cols: unknown = value.cols;
  const rows: unknown = value.rows;
  return scopeField(value.hostRunId)
    && typeof viewerId === "string" && SCOPE_HANDLE_PATTERN.test(viewerId)
    && scopeOrdinal(value.viewerRevision)
    && scopeField(value.rowId)
    && scopeField(value.registrationIdentity)
    && scopeField(value.registrationGeneration)
    && scopeOrdinal(cols) && cols >= 1
    && scopeOrdinal(rows) && rows >= 1
    && scopeOrdinal(value.geometryRevision);
}

function startupScopeCommitment(key: Buffer, facts: NativeViewerStartupScopeFacts): string {
  // Every validated field is printable ASCII or a decimal ordinal, so the NUL
  // separators cannot appear inside a value and the encoding cannot be re-associated.
  return createHmac("sha256", key)
    .update(STARTUP_SCOPE_DOMAIN)
    .update(facts.hostRunId).update("\0")
    .update(facts.viewerId).update("\0")
    .update(String(facts.viewerRevision)).update("\0")
    .update(facts.rowId).update("\0")
    .update(facts.registrationIdentity).update("\0")
    .update(facts.registrationGeneration).update("\0")
    .update(String(facts.cols)).update("\0")
    .update(String(facts.rows)).update("\0")
    .update(String(facts.geometryRevision))
    .digest("hex").slice(0, SCOPE_COMMITMENT_CHARS);
}

function startupScopeKey(bootstrap: SessionHostBootstrap, facts: NativeViewerStartupScopeFacts): Buffer | undefined {
  if (!isValidStartupScopeFacts(facts)) return undefined;
  return registrationScopeKey(
    bootstrap, facts.registrationIdentity, facts.registrationGeneration, STARTUP_SCOPE_KEY_DOMAIN,
  );
}

/**
 * Mint one host-side STARTUP viewer scope token, `nvst1.<handle>.<32 hex>`, inside
 * the existing opaque-origin bound, or undefined when the facts are incomplete or
 * name another registration. It never parses or verifies as an `nvs1` conversation
 * scope, so it can never select a conversation-copy destination.
 */
export function mintNativeViewerStartupScopeToken(
  bootstrap: SessionHostBootstrap, facts: NativeViewerStartupScopeFacts,
): string | undefined {
  if (!isValidStartupScopeFacts(facts)) return undefined;
  const key = startupScopeKey(bootstrap, facts);
  if (key === undefined) return undefined;
  const token = `${STARTUP_SCOPE_TAG}${facts.viewerId}.${startupScopeCommitment(key, facts)}`;
  return token.length <= NATIVE_INPUT_VIEWER_SCOPE_TOKEN_CHARS ? token : undefined;
}

/** Canonical parse of one startup scope token; a lookup aid that authenticates nothing. */
export function parseNativeViewerStartupScopeToken(token: unknown): NativeViewerScopeHandle | undefined {
  if (typeof token !== "string") return undefined;
  const match = STARTUP_SCOPE_PATTERN.exec(token);
  if (match === null) return undefined;
  return Object.freeze({ viewerId: match[1]! });
}

/**
 * Verify a startup scope token against the CURRENT startup facts and THIS
 * registration's startup key, in constant time. A conversation `nvs1` token, a
 * different registration, run, row, viewer revision, or geometry revision verifies
 * to false. True is only evidence these were the facts; it grants nothing.
 */
export function verifyNativeViewerStartupScopeToken(
  bootstrap: SessionHostBootstrap, token: unknown, facts: NativeViewerStartupScopeFacts,
): boolean {
  if (!isValidStartupScopeFacts(facts)) return false;
  const handle = parseNativeViewerStartupScopeToken(token);
  if (handle === undefined || handle.viewerId !== facts.viewerId) return false;
  const key = startupScopeKey(bootstrap, facts);
  if (key === undefined) return false;
  const received = (token as string).slice(STARTUP_SCOPE_TAG.length + handle.viewerId.length + 1);
  if (!SCOPE_COMMITMENT_PATTERN.test(received)) return false;
  const expected = Buffer.from(startupScopeCommitment(key, facts), "latin1");
  const actual = Buffer.from(received, "latin1");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/* ------------------------------------------------------------------------- *
 * Native CLI process-incarnation viewer scope (separate commitment family)
 * ------------------------------------------------------------------------- */

/**
 * The immutable facts one NATIVE CLI viewer scope token commits to: the same host
 * run, viewer identity and revision, and row as the other two families, plus the
 * row's positively recorded provider backend and its canonical geometry and
 * revision — and NO native conversation field, NO registration identity, and NO
 * registration generation, because a hosted provider child has none of those.
 *
 * The child process this scope is bound to is NOT a fact of its own: it is carried
 * by the key the commitment is computed under, which only the owner holds. A token
 * therefore proves nothing to a verifier that does not already hold that owner-side
 * secret, and it never becomes a handle on a process. Terminal TEXT changes are
 * absent for the same reason as the other families: output on an unchanged row
 * never moves the input owner.
 */
export interface NativeViewerNativeCliScopeFacts {
  readonly hostRunId: string;
  readonly viewerId: string;
  readonly viewerRevision: number;
  readonly rowId: string;
  readonly backend: NativeCliBackend;
  readonly cols: number;
  readonly rows: number;
  readonly geometryRevision: number;
}

const NATIVE_CLI_SCOPE_TAG = "nvcli1.";
/** One canonical native CLI scope token; it can never match the other two patterns. */
const NATIVE_CLI_SCOPE_PATTERN = /^nvcli1\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.([0-9a-f]{32})$/;
const NATIVE_CLI_SCOPE_DOMAIN = "pi-review-gate/native-input-viewer-native-cli-scope/v1\0";
/** Key-derivation domain, so this family never shares key bytes with the other two. */
const NATIVE_CLI_SCOPE_KEY_DOMAIN = "native-cli-incarnation-scope-key\0";
/** Minimum owner-private incarnation secret; the manager mints exactly this size. */
const NATIVE_CLI_INCARNATION_SECRET_BYTES = 32;

function isValidNativeCliScopeFacts(value: unknown): value is NativeViewerNativeCliScopeFacts {
  if (!isRecord(value) || !exactKeys(value, [
    "hostRunId", "viewerId", "viewerRevision", "rowId", "backend", "cols", "rows", "geometryRevision",
  ])) {
    return false;
  }
  const viewerId: unknown = value.viewerId;
  const cols: unknown = value.cols;
  const rows: unknown = value.rows;
  return scopeField(value.hostRunId)
    && typeof viewerId === "string" && SCOPE_HANDLE_PATTERN.test(viewerId)
    && scopeOrdinal(value.viewerRevision)
    && scopeField(value.rowId)
    && isNativeCliBackend(value.backend)
    && scopeOrdinal(cols) && cols >= 1
    && scopeOrdinal(rows) && rows >= 1
    && scopeOrdinal(value.geometryRevision);
}

/**
 * The one key material this family accepts: an owner-private, high-entropy secret
 * for ONE PTY process incarnation. It is never derived from a row id, a PID, a
 * path, or a launch command, so a replacement child that reuses all of them still
 * gets a different key, and it never crosses the wire or a public view. A secret of
 * the wrong shape mints and verifies nothing.
 */
function nativeCliScopeKey(incarnationSecret: unknown): Buffer | undefined {
  if (!Buffer.isBuffer(incarnationSecret)
    || incarnationSecret.length < NATIVE_CLI_INCARNATION_SECRET_BYTES) {
    return undefined;
  }
  return createHmac("sha256", incarnationSecret)
    .update(KEY_DOMAIN).update(NATIVE_CLI_SCOPE_KEY_DOMAIN)
    .digest();
}

function nativeCliScopeCommitment(key: Buffer, facts: NativeViewerNativeCliScopeFacts): string {
  // Every validated field is printable ASCII, a decimal ordinal, or one of the two
  // closed backend names, so the NUL separators cannot appear inside a value and the
  // encoding cannot be re-associated.
  return createHmac("sha256", key)
    .update(NATIVE_CLI_SCOPE_DOMAIN)
    .update(facts.hostRunId).update("\0")
    .update(facts.viewerId).update("\0")
    .update(String(facts.viewerRevision)).update("\0")
    .update(facts.rowId).update("\0")
    .update(facts.backend).update("\0")
    .update(String(facts.cols)).update("\0")
    .update(String(facts.rows)).update("\0")
    .update(String(facts.geometryRevision))
    .digest("hex").slice(0, SCOPE_COMMITMENT_CHARS);
}

/**
 * Mint one host-side NATIVE CLI viewer scope token, `nvcli1.<handle>.<32 hex>`,
 * inside the existing opaque-origin bound, or undefined when the facts are
 * incomplete or the owner-side secret is not one. It never parses or verifies as an
 * `nvs1` conversation scope or an `nvst1` startup scope, so it can never select a
 * copy destination or a Pi startup phase.
 */
export function mintNativeViewerNativeCliScopeToken(
  incarnationSecret: Buffer, facts: NativeViewerNativeCliScopeFacts,
): string | undefined {
  if (!isValidNativeCliScopeFacts(facts)) return undefined;
  const key = nativeCliScopeKey(incarnationSecret);
  if (key === undefined) return undefined;
  const token = `${NATIVE_CLI_SCOPE_TAG}${facts.viewerId}.${nativeCliScopeCommitment(key, facts)}`;
  return token.length <= NATIVE_INPUT_VIEWER_SCOPE_TOKEN_CHARS ? token : undefined;
}

/** Canonical parse of one native CLI scope token; a lookup aid that authenticates nothing. */
export function parseNativeViewerNativeCliScopeToken(token: unknown): NativeViewerScopeHandle | undefined {
  if (typeof token !== "string") return undefined;
  const match = NATIVE_CLI_SCOPE_PATTERN.exec(token);
  if (match === null) return undefined;
  return Object.freeze({ viewerId: match[1]! });
}

/**
 * Verify a native CLI scope token against the CURRENT facts under the CURRENT
 * incarnation secret, in constant time. A token minted for a replaced child's
 * secret, another run, row, backend, viewer revision, or geometry revision verifies
 * to false. True is only evidence that these facts held for THIS process
 * incarnation; it grants nothing, and the caller still proves its own live
 * ownership, liveness, and modes before writing.
 */
export function verifyNativeViewerNativeCliScopeToken(
  incarnationSecret: Buffer, token: unknown, facts: NativeViewerNativeCliScopeFacts,
): boolean {
  if (!isValidNativeCliScopeFacts(facts)) return false;
  const handle = parseNativeViewerNativeCliScopeToken(token);
  if (handle === undefined || handle.viewerId !== facts.viewerId) return false;
  const key = nativeCliScopeKey(incarnationSecret);
  if (key === undefined) return false;
  const received = (token as string).slice(NATIVE_CLI_SCOPE_TAG.length + handle.viewerId.length + 1);
  if (!SCOPE_COMMITMENT_PATTERN.test(received)) return false;
  const expected = Buffer.from(nativeCliScopeCommitment(key, facts), "latin1");
  const actual = Buffer.from(received, "latin1");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
