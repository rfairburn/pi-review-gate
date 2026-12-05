/**
 * Inert Windows-only launch-artifact lease and opaque in-process proof
 * (foundation only).
 *
 * Nothing in the product calls this module. It has no default, reads no
 * configuration, and is not wired into the hook, review, MCP, or launcher
 * lanes. A caller must explicitly open a lease for one exact, already
 * protected state root, stage exactly one marked non-secret configuration
 * artifact, and verify the returned proof — against the lease object it holds
 * itself — before using the proof's exact argv tokens. On every other
 * platform, and for every input this module cannot prove, it refuses with one
 * fixed reason and creates nothing.
 *
 * ## State root (bound, never created or repaired)
 *
 * The caller names an EXISTING state root by its exact canonical spelling: an
 * upper-case drive path with no trailing separator, no `.`/`..`, no forward
 * slash, no device name, and equal to `realpathSync.native` of itself (so no
 * junction, symbolic link, 8.3 short name, case variant, subst drive, or
 * redirected component). It must be a real directory that the existing
 * peer-state permission policy proves:
 *
 * - every higher component, top-down from the drive root, protected against
 *   replacement (`assertReplacementProtectedAncestor`), and the root itself
 *   owner-controlled (`assertOwnerControlledDirectory`); and
 * - the root itself private (`assertPrivateDirectory`: owned by this account,
 *   protected DACL, only this account, LocalSystem, and Administrators).
 *
 * A handle on the root is held for the lease's life, and the root's identity
 * is the handle's complete volume serial and file index. There is no
 * fallback: no temporary directory, no alternate parent, no plain `mkdir`,
 * and no repair of anything that already exists.
 *
 * ## Proof fences
 *
 * Each policy verdict proves its own object only at the moment the helper
 * runs, so every verdict is fenced the way the reviewed attach-route store
 * fences its chain: the object's pathname stamp (volume, file index, and
 * change time — NTFS advances the change time on any security-descriptor
 * change) must be identical before and after its verdict, and the whole set of
 * accepted stamps is rechecked after the LAST helper of the operation. A
 * changed stamp retries once (a busy shared directory legitimately moves its
 * change time); a second change refuses. A refused verdict is never retried.
 * A positive verdict is reused only within one operation and only for the
 * exact object and change time it was taken for.
 *
 * The complete fenced proof of the root chain and the lease directory runs at
 * the start of staging, before any side effect, and the complete fenced proof
 * of everything recorded runs again before a proof is issued and at every
 * verification.
 *
 * ## Identity binding
 *
 * Every recorded identity comes from a held handle and must be complete
 * (non-zero volume serial and file index). A pathname is bound to it by the
 * reviewed rule: the file index must agree, and a non-zero pathname volume
 * must agree; a pathname stat that omits the volume (zero) is accepted only
 * when an independently reopened handle on the exact name reports the
 * recorded volume and file index.
 *
 * ## Lease directory and entries (created fresh, never adopted)
 *
 * The lease is one fresh direct child of the root, created only through the
 * existing protected CreateDirectory creator (`createSessionHostStateDirectory`,
 * which installs a protected private DACL at creation). Only
 * `created-protected` is accepted; `existing` is a foreign object and is never
 * recorded; `created-unverified` is recorded as an unknown entry and retained.
 * The same creator makes every plugin subdirectory, each pinned by a held
 * handle and re-proved private.
 *
 * Files are created exclusively (`CREATE_NEW`: an existing name, including a
 * link, refuses) inside a recorded private directory. The handle's identity
 * is recorded BEFORE any protection change, the existing policy's
 * `protectCreatedFile` installs and proves a private DACL, and the path must
 * still name that same empty single-link file — from the path and from the
 * held handle — before a byte is written through the handle. The written
 * bytes are then re-read through a held read handle and pinned by size,
 * last-write time, and SHA-256.
 *
 * ## Why only non-secret configuration
 *
 * The reviewed file protector proves a descriptor by PATH (a separate helper
 * process), not through the object this module holds. The fences above keep
 * that gap inside the existing trust boundary (this account, LocalSystem,
 * Administrators), but they are not a proof bound to the held object itself.
 * This module therefore stages nothing but the marked
 * `nonsecret-configuration` envelope. The boundary is a closed schema per
 * kind that admits only the forms the product generates: a Claude hook map of
 * known events whose handlers are `command` exec forms (command, args,
 * timeout, `onFailure: "continue"`), an optional `statusLine` command, a
 * plugin manifest of name/version/description, and an MCP config of exactly
 * one `stdio` server with command, args, and at most the one `PSModulePath`
 * environment entry. Handler timeouts are capped at ten minutes, with one
 * exception: on the `native-review-hook` lane's plugin hooks document only,
 * the held `Stop` and `UserPromptSubmit` handlers may carry exactly the review
 * protocol's fixed hold timeout, so staging never shortens a review hold.
 * Every other key at every depth refuses. The repository's
 * credential redaction runs afterwards only as a secondary screen; it is not
 * the boundary. The envelope is snapshotted from its own data properties
 * (accessors, proxies, symbols, and non-string values refuse), and only the
 * snapshotted strings are validated and written. No secret-staging mode
 * exists and secret-grade protection is never claimed.
 *
 * ## Proof
 *
 * A proof is an opaque frozen object with no properties, registered in a
 * module-private `WeakMap` together with the exact lease object that issued
 * it. Only the object this module returned is a proof: a copy, a clone, a
 * JSON round trip, a string, an identity stamp, or any caller-built record is
 * unrecognized. Verification requires the caller's own lease object (compared
 * by reference), the exact lane, the exact state-root spelling, and the exact
 * argv tokens the proof was issued for — `--settings <path>`,
 * `--plugin-dir <path>`, or the single attached `--mcp-config=<path>` — and
 * refuses an expired, released, or failed lease before re-proving everything.
 * Any difference found while re-proving poisons the lease.
 *
 * ## Held layout (internal read copy, no authority)
 *
 * `projectWindowsLaunchArtifactHeldLayout` admits exactly what verification
 * admits, runs only the helper-free closing pass (no policy helper), and
 * returns a deeply frozen `authority: "none"` copy of the recorded layout:
 * decimal identities, paths, fixed children, sizes, and recorded digests. It
 * never changes the lease (a refusal does not poison it), is never accepted as
 * a proof or release authority, and proves no DACL, current contents, spawn,
 * or native hold; a later held pass must still run its own fresh checks.
 *
 * ## Release (no deletion yet)
 *
 * Release revokes every proof at once, classifies each recorded entry
 * top-down (`retained-intact`, `preserved-changed`, `absent` only for a
 * confirmed missing name under a still-bound parent, otherwise
 * `retained-unverified`), closes every held handle, and returns a redacted
 * receipt (lease name and relative entry names only — no absolute path, SID,
 * or content). Node offers no way to delete through a held handle, and a
 * check-then-delete by name is not removal through held identity, so NOTHING
 * is deleted: the receipt says `complete: false` with the fixed blocker
 * `held-identity-release-unavailable`. Cleanup is not reported as done.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { win32 } from "node:path";
import { performance } from "node:perf_hooks";
import { types as utilTypes } from "node:util";
import { redactSensitiveText, redactSensitiveValue } from "../redaction";
import { NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS, type NativeReviewHookEventName } from "./native-review-hook-protocol";
import type { PeerStatePermissionPolicy } from "./network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "./network/peer-state-permissions";
import { peerStorageRefusalDetail } from "./network/peer-storage-diagnostics";
import { createSessionHostStateDirectory } from "./roster-store";

/* --------------------------------------------------------------- vocabulary */

/** The fixed marker every staged envelope must carry. */
export const WINDOWS_LAUNCH_ARTIFACT_MARKER = "pi-review-gate/windows-launch-artifact/v1";
/** The only classification this module stages. */
export const WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION = "nonsecret-configuration";
/** The fixed blocker every release reports until a held-handle release exists. */
export const WINDOWS_LAUNCH_ARTIFACT_RELEASE_BLOCKER = "held-identity-release-unavailable";
/** Prefix of every lease directory name (a fresh UUID follows). */
export const WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX = "prg-launch-artifacts-";

export const WINDOWS_LAUNCH_ARTIFACT_LANES = Object.freeze([
  "native-hook-observer",
  "native-review-hook",
  "native-mcp-config",
] as const);
export type WindowsLaunchArtifactLane = (typeof WINDOWS_LAUNCH_ARTIFACT_LANES)[number];

export type WindowsLaunchArtifactKind = "claude-settings" | "claude-mcp-config" | "claude-plugin";

/** The kinds each lane may stage. */
const LANE_KINDS: Readonly<Record<WindowsLaunchArtifactLane, readonly WindowsLaunchArtifactKind[]>> = Object.freeze({
  "native-hook-observer": Object.freeze(["claude-settings", "claude-plugin"] as const),
  "native-review-hook": Object.freeze(["claude-plugin"] as const),
  "native-mcp-config": Object.freeze(["claude-mcp-config"] as const),
});

/** The exact provider argv tokens each kind's proof binds. */
function operandFor(kind: WindowsLaunchArtifactKind, path: string): readonly string[] {
  switch (kind) {
    case "claude-settings":
      return Object.freeze(["--settings", path]);
    case "claude-plugin":
      return Object.freeze(["--plugin-dir", path]);
    case "claude-mcp-config":
      // Claude's launch contract: ONE attached token. A separated value would
      // let the provider consume following operands as more config values.
      return Object.freeze([`--mcp-config=${path}`]);
  }
}

/** Fixed plugin layout: nothing else is ever created inside a plugin directory. */
const PLUGIN_MANIFEST_DIR = ".claude-plugin";
const PLUGIN_MANIFEST_FILE = "plugin.json";
const PLUGIN_HOOKS_DIR = "hooks";
const PLUGIN_HOOKS_FILE = "hooks.json";

export type WindowsLaunchArtifactRefusal =
  | "platform-unsupported"
  | "lane-unknown"
  | "ttl-invalid"
  | "root-not-canonical"
  | "root-unsafe-object"
  | "root-ancestry-unprotected"
  | "root-unprotected"
  | "protection-unsupported"
  | "lease-create-failed"
  | "lease-unprotected"
  | "changed"
  | "unsafe-object"
  | "unsafe-permissions"
  | "envelope-invalid"
  | "kind-not-permitted"
  | "name-invalid"
  | "content-invalid"
  | "content-too-large"
  | "secret-shaped-content"
  | "expired"
  | "released"
  | "lease-failed"
  | "already-staged"
  | "reentrant-stage"
  | "unrecognized-proof"
  | "lease-mismatch"
  | "lane-mismatch"
  | "root-mismatch"
  | "operand-mismatch";

/* ------------------------------------------------------------------- bounds */

const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_TTL_MS = 30 * 60_000;
/** Bound on the state root spelling; every staged path stays below `MAX_PATH`. */
const MAX_STATE_ROOT_LENGTH = 160;
const MAX_ARTIFACT_PATH_LENGTH = 259;
const MAX_ARTIFACT_TEXT_BYTES = 64 * 1024;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_NODES = 4096;
const MAX_COMMAND_LENGTH = 2048;
const MAX_ARGS = 16;
const MAX_HOOK_GROUPS = 4;
const MAX_HOOK_HANDLERS = 4;
const MAX_HOOK_TIMEOUT_SECONDS = 600;
/**
 * The single exception to {@link MAX_HOOK_TIMEOUT_SECONDS}: the review lane's
 * held `Stop` and `UserPromptSubmit` handlers wait for a verdict for the
 * review protocol's one fixed hook timeout, and a Windows lease must not
 * shorten that hold. Admitted ONLY on the `native-review-hook` lane's plugin
 * hooks document, ONLY for these two events, and ONLY as that exact value:
 * every other event, lane, and document keeps the generic ceiling, and every
 * other value above it still refuses. The event names are listed here rather
 * than taken from the protocol's event list, so a protocol event added later
 * never widens this schema by itself.
 */
const REVIEW_HELD_HOOK_TIMEOUT_SECONDS: number = NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS;
const REVIEW_HELD_HOOK_EVENTS: ReadonlySet<string> = new Set<NativeReviewHookEventName>(["Stop", "UserPromptSubmit"]);
const NO_REVIEW_HOLD_EVENTS: ReadonlySet<string> = new Set();
const MAX_MANIFEST_FIELD_LENGTH = 512;
/** Windows' documented maximum length of one environment variable value. */
const MAX_ENVIRONMENT_VALUE_LENGTH = 32_767;
/** Lower-case only, so no case variant can alias a recorded name. */
const LEAF_STEM = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u;
const RESERVED_DEVICE_STEM = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/u;
const PLUGIN_MANIFEST_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/u;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

/** The Claude hook events the product's generated hook maps use; nothing else. */
const CLAUDE_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
]);

/* ------------------------------------------------------------------ envelope */

interface EnvelopeMark {
  readonly marker: typeof WINDOWS_LAUNCH_ARTIFACT_MARKER;
  readonly classification: typeof WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION;
}

/**
 * One marked, non-secret configuration artifact. Every field is a required own
 * data property holding a string; no other property is accepted.
 */
export type WindowsLaunchArtifactEnvelope =
  | (EnvelopeMark & {
    readonly kind: "claude-settings" | "claude-mcp-config";
    /** Lower-case `<stem>.json` leaf, created directly in the lease directory. */
    readonly name: string;
    readonly text: string;
  })
  | (EnvelopeMark & {
    readonly kind: "claude-plugin";
    /** Lower-case plugin directory name, created directly in the lease directory. */
    readonly name: string;
    /** `.claude-plugin/plugin.json` text. */
    readonly manifest: string;
    /** `hooks/hooks.json` text. */
    readonly hooks: string;
  });

type ValidatedArtifact =
  | { readonly kind: "claude-settings" | "claude-mcp-config"; readonly name: string; readonly text: string }
  | { readonly kind: "claude-plugin"; readonly name: string; readonly manifest: string; readonly hooks: string };

type Validation<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: WindowsLaunchArtifactRefusal };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Exactly the required keys, plus any of the optional keys, and nothing else. */
function hasKeys(record: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const own = Object.keys(record);
  return required.every((key) => Object.prototype.hasOwnProperty.call(record, key))
    && own.every((key) => required.includes(key) || optional.includes(key));
}

/** A single lower-case leaf stem that cannot name a device, alias, or stream. */
function isLeafStem(value: unknown): value is string {
  return typeof value === "string" && LEAF_STEM.test(value) && !RESERVED_DEVICE_STEM.test(value);
}

function isKind(value: unknown): value is WindowsLaunchArtifactKind {
  return value === "claude-settings" || value === "claude-mcp-config" || value === "claude-plugin";
}

function isLaneName(value: unknown): value is WindowsLaunchArtifactLane {
  return typeof value === "string" && (WINDOWS_LAUNCH_ARTIFACT_LANES as readonly string[]).includes(value);
}

function isBoundedText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && !CONTROL_CHARACTER.test(value);
}

function isArgv(value: unknown, minimum: number): value is string[] {
  return Array.isArray(value) && value.length >= minimum && value.length <= MAX_ARGS
    && value.every((item) => isBoundedText(item, MAX_COMMAND_LENGTH));
}

/** Bounded walk: depth and node count; nothing but JSON values. */
function boundedJson(value: unknown, depth: number, budget: { nodes: number }): boolean {
  budget.nodes += 1;
  if (budget.nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => boundedJson(item, depth + 1, budget));
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every((item) => boundedJson(item, depth + 1, budget));
}

/**
 * A handler timeout: a safe integer from 1 to the generic ceiling, or — only
 * where the caller says the review hold applies — exactly the review
 * protocol's one held-hook timeout. Nothing between or beyond is admitted.
 */
function isHookTimeout(value: unknown, reviewHold: boolean): boolean {
  if (!Number.isSafeInteger(value)) return false;
  const seconds = value as number;
  return (seconds >= 1 && seconds <= MAX_HOOK_TIMEOUT_SECONDS) || (reviewHold && seconds === REVIEW_HELD_HOOK_TIMEOUT_SECONDS);
}

/** One generated hook handler: a `command` exec form, nothing else. */
function isHookHandler(value: unknown, reviewHold: boolean): boolean {
  if (!isPlainRecord(value) || !hasKeys(value, ["type", "command"], ["args", "timeout", "onFailure"])) return false;
  if (value.type !== "command" || !isBoundedText(value.command, MAX_COMMAND_LENGTH)) return false;
  if (value.args !== undefined && !isArgv(value.args, 0)) return false;
  if (value.timeout !== undefined && !isHookTimeout(value.timeout, reviewHold)) return false;
  return value.onFailure === undefined || value.onFailure === "continue";
}

/**
 * A generated hook map: known events, each a bounded list of `{ hooks: [handler…] }` groups (no matcher, no `if`).
 * `reviewHoldEvents` names the events whose handlers may carry the review hold
 * (see {@link REVIEW_HELD_HOOK_TIMEOUT_SECONDS}); it is empty everywhere except
 * the review lane's plugin hooks document.
 */
function isHookMap(value: unknown, reviewHoldEvents: ReadonlySet<string> = NO_REVIEW_HOLD_EVENTS): boolean {
  if (!isPlainRecord(value)) return false;
  const events = Object.keys(value);
  if (events.length === 0) return false;
  return events.every((event) => {
    const groups = value[event];
    const reviewHold = reviewHoldEvents.has(event);
    return CLAUDE_HOOK_EVENTS.has(event) && Array.isArray(groups) && groups.length >= 1 && groups.length <= MAX_HOOK_GROUPS
      && groups.every((group) => isPlainRecord(group) && hasKeys(group, ["hooks"])
        && Array.isArray(group.hooks) && group.hooks.length >= 1 && group.hooks.length <= MAX_HOOK_HANDLERS
        && group.hooks.every((handler) => isHookHandler(handler, reviewHold)));
  });
}

function isSettingsDocument(document: Record<string, unknown>): boolean {
  if (!hasKeys(document, ["hooks"], ["statusLine"]) || !isHookMap(document.hooks)) return false;
  const statusLine = document.statusLine;
  return statusLine === undefined || (isPlainRecord(statusLine) && hasKeys(statusLine, ["type", "command"])
    && statusLine.type === "command" && isBoundedText(statusLine.command, MAX_COMMAND_LENGTH));
}

function isPluginManifestDocument(document: Record<string, unknown>): boolean {
  if (!hasKeys(document, ["name"], ["version", "description"])) return false;
  if (typeof document.name !== "string" || !PLUGIN_MANIFEST_NAME.test(document.name)) return false;
  return (document.version === undefined || isBoundedText(document.version, MAX_MANIFEST_FIELD_LENGTH))
    && (document.description === undefined || isBoundedText(document.description, MAX_MANIFEST_FIELD_LENGTH));
}

function isPluginHooksDocument(document: Record<string, unknown>): boolean {
  return hasKeys(document, ["hooks"]) && isHookMap(document.hooks);
}

/**
 * The review lane's plugin hooks document: exactly the generic plugin hooks
 * schema, except that the held `Stop` and `UserPromptSubmit` handlers may
 * carry the review protocol's one fixed hold timeout.
 */
function isReviewPluginHooksDocument(document: Record<string, unknown>): boolean {
  return hasKeys(document, ["hooks"]) && isHookMap(document.hooks, REVIEW_HELD_HOOK_EVENTS);
}

/** Exactly one `stdio` server: command, args, and at most the one trusted `PSModulePath`. */
function isMcpConfigDocument(document: Record<string, unknown>): boolean {
  if (!hasKeys(document, ["mcpServers"]) || !isPlainRecord(document.mcpServers)) return false;
  const servers = Object.entries(document.mcpServers);
  if (servers.length !== 1) return false;
  const [name, server] = servers[0]!;
  if (!MCP_SERVER_NAME.test(name) || !isPlainRecord(server) || !hasKeys(server, ["type", "command", "args"], ["env"])) return false;
  if (server.type !== "stdio" || !isBoundedText(server.command, MAX_COMMAND_LENGTH) || !isArgv(server.args, 1)) return false;
  const env = server.env;
  return env === undefined || (isPlainRecord(env) && hasKeys(env, ["PSModulePath"])
    && isBoundedText(env.PSModulePath, MAX_ENVIRONMENT_VALUE_LENGTH));
}

/**
 * One JSON document: bounded well-formed UTF-8 text without control
 * characters other than tab/CR/LF, a plain bounded JSON object with no
 * duplicate member name at any depth, accepted by its closed schema, and — only as a secondary screen — unchanged by the
 * repository's credential redaction.
 */
function validateDocument(text: string, schema: (document: Record<string, unknown>) => boolean): Validation<true> {
  if (text.length === 0) return { ok: false, reason: "content-invalid" };
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > MAX_ARTIFACT_TEXT_BYTES) return { ok: false, reason: "content-too-large" };
  // A lone surrogate does not survive a UTF-8 round trip.
  if (bytes.toString("utf8") !== text) return { ok: false, reason: "content-invalid" };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) return { ok: false, reason: "content-invalid" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "content-invalid" };
  }
  if (!isPlainRecord(parsed) || hasDuplicateJsonMembers(text) || !boundedJson(parsed, 0, { nodes: 0 }) || !schema(parsed)) {
    return { ok: false, reason: "content-invalid" };
  }
  if (redactSensitiveText(text) !== text || JSON.stringify(redactSensitiveValue(parsed)) !== JSON.stringify(parsed)) {
    return { ok: false, reason: "secret-shaped-content" };
  }
  return { ok: true, value: true };
}

/**
 * A caller record's own data properties, copied once: a plain (or null
 * prototype) non-proxy object whose every key is a string naming a data
 * property. A proxy, an accessor, a symbol key, or an inherited shape refuses,
 * so no caller code runs and every later read sees the copied value.
 */
function snapshotOwnData(record: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof record !== "object" || record === null || utilTypes.isProxy(record) || Array.isArray(record)) return undefined;
  const prototype = Object.getPrototypeOf(record);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
    snapshot[key] = descriptor.value;
  }
  return Object.freeze(snapshot);
}

/**
 * The envelope's own string data properties, copied once (see
 * {@link snapshotOwnData}); a non-string value also refuses. The strings
 * validated are exactly the strings written.
 */
function snapshotEnvelope(envelope: unknown): Readonly<Record<string, string>> | undefined {
  const snapshot = snapshotOwnData(envelope);
  if (snapshot === undefined || Object.values(snapshot).some((value) => typeof value !== "string")) return undefined;
  return snapshot as Readonly<Record<string, string>>;
}

/**
 * True only when `candidate` is an ordinary, dense, non-proxy array whose own
 * data elements equal `expected` token for token. None of the candidate's
 * methods is called; only own property descriptors are read.
 */
function sameOwnTokens(candidate: unknown, expected: readonly string[]): boolean {
  if (typeof candidate !== "object" || candidate === null || utilTypes.isProxy(candidate) || !Array.isArray(candidate)) return false;
  if (Object.getPrototypeOf(candidate) !== Array.prototype) return false;
  const length = Object.getOwnPropertyDescriptor(candidate, "length");
  if (length === undefined || length.value !== expected.length) return false;
  // Exactly the indices plus `length`: no extra own property (such as an
  // overriding method) and no hole.
  if (Reflect.ownKeys(candidate).length !== expected.length + 1) return false;
  return expected.every((token, index) => {
    const item = Object.getOwnPropertyDescriptor(candidate, String(index));
    return item !== undefined && Object.hasOwn(item, "value") && item.value === token;
  });
}

/**
 * True when any JSON object, at any depth, repeats a member name (compared
 * after decoding escapes). `JSON.parse` keeps only the last occurrence, so a
 * duplicate would let text the schema never saw be written. Runs only on text
 * `JSON.parse` already accepted, so every string token is well formed.
 */
function hasDuplicateJsonMembers(text: string): boolean {
  const scopes: (Set<string> | null)[] = [];
  for (const match of text.matchAll(/("(?:[^"\\]|\\.)*")\s*(:)?|[{}[\]]/gu)) {
    if (match[0] === "{") scopes.push(new Set());
    else if (match[0] === "[") scopes.push(null);
    else if (match[0] === "}" || match[0] === "]") scopes.pop();
    else if (match[2] === ":") {
      const names = scopes[scopes.length - 1];
      if (names === undefined || names === null) return true;
      const key = JSON.parse(match[1]!) as string;
      if (names.has(key)) return true;
      names.add(key);
    }
  }
  return false;
}

/**
 * Pure validation of one envelope for one lane. Exported for portable tests;
 * staging runs exactly this on its own snapshot.
 */
export function validateWindowsLaunchArtifactEnvelope(
  lane: unknown,
  envelope: unknown,
): { readonly ok: true; readonly kind: WindowsLaunchArtifactKind } | { readonly ok: false; readonly reason: WindowsLaunchArtifactRefusal } {
  const validated = validateEnvelope(lane, envelope);
  return validated.ok ? { ok: true, kind: validated.value.kind } : validated;
}

function validateEnvelope(lane: unknown, envelope: unknown): Validation<ValidatedArtifact> {
  if (!isLaneName(lane)) return { ok: false, reason: "lane-unknown" };
  const snapshot = snapshotEnvelope(envelope);
  if (snapshot === undefined) return { ok: false, reason: "envelope-invalid" };
  if (snapshot.marker !== WINDOWS_LAUNCH_ARTIFACT_MARKER || snapshot.classification !== WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION) {
    return { ok: false, reason: "envelope-invalid" };
  }
  const kind = snapshot.kind;
  if (!isKind(kind)) return { ok: false, reason: "envelope-invalid" };
  const shape = kind === "claude-plugin"
    ? ["marker", "classification", "kind", "name", "manifest", "hooks"]
    : ["marker", "classification", "kind", "name", "text"];
  if (!hasKeys(snapshot, shape)) return { ok: false, reason: "envelope-invalid" };
  if (!LANE_KINDS[lane].includes(kind)) return { ok: false, reason: "kind-not-permitted" };
  const name = snapshot.name!;
  if (kind === "claude-plugin") {
    if (!isLeafStem(name)) return { ok: false, reason: "name-invalid" };
    const manifest = snapshot.manifest!;
    const hooks = snapshot.hooks!;
    const manifestValid = validateDocument(manifest, isPluginManifestDocument);
    if (!manifestValid.ok) return manifestValid;
    // Only the review lane's plugin may carry the held review timeout; the
    // observer lane's plugin keeps the generic ceiling on every handler.
    const hooksValid = validateDocument(hooks, lane === "native-review-hook" ? isReviewPluginHooksDocument : isPluginHooksDocument);
    if (!hooksValid.ok) return hooksValid;
    return { ok: true, value: { kind, name, manifest, hooks } };
  }
  if (!name.endsWith(".json") || !isLeafStem(name.slice(0, -".json".length))) return { ok: false, reason: "name-invalid" };
  const text = snapshot.text!;
  const document = validateDocument(text, kind === "claude-settings" ? isSettingsDocument : isMcpConfigDocument);
  if (!document.ok) return document;
  return { ok: true, value: { kind, name, text } };
}

/**
 * Pure lexical check of a state-root spelling: an upper-case drive path, no
 * trailing separator, already `win32.resolve`-normal (no `.`/`..`, no forward
 * slash, no doubled separator), bounded, no control character, no stream or
 * wildcard character, no trailing dot or space, and no device name. The
 * filesystem check (`realpathSync.native` equality) runs separately.
 */
export function isExactWindowsStateRootSpelling(path: unknown): path is string {
  if (typeof path !== "string" || path.length < 4 || path.length > MAX_STATE_ROOT_LENGTH) return false;
  if (!/^[A-Z]:\\/u.test(path) || path.endsWith("\\") || /[\u0000-\u001f\u007f/]/u.test(path)) return false;
  if (win32.resolve(path) !== path) return false;
  return path.slice(3).split("\\").every((part) =>
    part.length > 0
    && !/[<>:"|?*]|[. ]$/u.test(part)
    && !RESERVED_DEVICE_STEM.test(part.split(".", 1)[0]!.trimEnd().toLowerCase()));
}

/* --------------------------------------------------------- identity binding */

/** A volume serial and file index. */
export interface WindowsObjectIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * The reviewed pathname-versus-handle identity rule, as a pure decision.
 * `held` must be a complete handle identity (non-zero volume and file index)
 * and the pathname's file index must agree with it. A non-zero pathname volume
 * must agree too; a zero pathname volume (an NTFS path stat can omit it) is
 * accepted only when `corroborate` — an independently reopened handle on the
 * exact name — reports exactly the held volume and file index.
 */
export function bindWindowsPathIdentity(
  named: WindowsObjectIdentity,
  held: WindowsObjectIdentity,
  corroborate: () => WindowsObjectIdentity | undefined,
): boolean {
  if (held.dev <= 0n || held.ino <= 0n || named.ino !== held.ino) return false;
  if (named.dev === held.dev) return true;
  if (named.dev !== 0n) return false;
  const again = corroborate();
  return again !== undefined && again.dev === held.dev && again.ino === held.ino;
}

function completeIdentity(stats: BigIntStats): WindowsObjectIdentity | undefined {
  return stats.dev > 0n && stats.ino > 0n ? { dev: stats.dev, ino: stats.ino } : undefined;
}

/** A second, independently opened handle on the exact name, used only as an identity witness. */
function reopenIdentity(path: string): WindowsObjectIdentity | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY);
    const stats = fstatSync(fd, { bigint: true });
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return undefined;
  } finally {
    closeQuietly(fd);
  }
}

function pathBound(path: string, named: BigIntStats, identity: WindowsObjectIdentity): boolean {
  return bindWindowsPathIdentity(named, identity, () => reopenIdentity(path));
}

/* -------------------------------------------------------------- lease state */

class LeaseRefusal extends Error {
  readonly reason: WindowsLaunchArtifactRefusal;
  constructor(reason: WindowsLaunchArtifactRefusal) {
    super(reason);
    this.reason = reason;
  }
}

function refusalOf(error: unknown, fallback: WindowsLaunchArtifactRefusal): WindowsLaunchArtifactRefusal {
  return error instanceof LeaseRefusal ? error.reason : fallback;
}

interface RecordedEntry extends WindowsObjectIdentity {
  /** Relative to the lease directory; "" is the lease directory itself. */
  readonly relative: string;
  readonly path: string;
  readonly kind: "directory" | "file";
  /** Held read handle; closed only at release. */
  fd: number | undefined;
  /** Directories: the exact names this lease created inside it. */
  readonly children: string[];
  /** Files: pinned after the write. */
  size?: bigint;
  mtimeNs?: bigint;
  sha256?: string;
}

interface UnverifiedEntry {
  readonly relative: string;
  readonly kind: "directory" | "file";
}

type LeasePhase = "open" | "staging" | "staged" | "failed" | "released";

interface LeaseState {
  readonly lane: WindowsLaunchArtifactLane;
  readonly stateRoot: string;
  /** The root's complete handle identity. */
  readonly root: WindowsObjectIdentity;
  rootFd: number | undefined;
  readonly leaseName: string;
  readonly policy: PeerStatePermissionPolicy;
  readonly expiresAt: number;
  /** Recorded in creation order: every parent precedes its children. */
  readonly entries: RecordedEntry[];
  readonly unverified: UnverifiedEntry[];
  phase: LeasePhase;
  receipt: WindowsLaunchArtifactReleaseReceipt | undefined;
}

export type WindowsLaunchArtifactEntryState = "retained-intact" | "preserved-changed" | "absent" | "retained-unverified";

/** Redacted release receipt: relative names only, never an absolute path, SID, or content. */
export interface WindowsLaunchArtifactReleaseReceipt {
  readonly lane: WindowsLaunchArtifactLane;
  readonly leaseName: string;
  /** Always false: nothing is deleted until a held-handle release exists. */
  readonly complete: false;
  readonly blocker: typeof WINDOWS_LAUNCH_ARTIFACT_RELEASE_BLOCKER;
  readonly removed: readonly string[];
  readonly entries: readonly { readonly entry: string; readonly kind: "directory" | "file"; readonly state: WindowsLaunchArtifactEntryState }[];
}

/* ------------------------------------------------------------- primitives */

function sameIdentity(identity: WindowsObjectIdentity, stats: BigIntStats): boolean {
  return stats.dev === identity.dev && stats.ino === identity.ino;
}

function closeQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // The handle was only an identity pin.
  }
}

function lstatOrUndefined(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch {
    return undefined;
  }
}

function canonicalSpelling(path: string): boolean {
  try {
    return realpathSync.native(path) === path;
  } catch {
    return false;
  }
}

/** Pathname stamp: volume, file index, and change time of a non-link directory or file. */
function pathStamp(path: string): string | undefined {
  const stats = lstatOrUndefined(path);
  if (stats === undefined || stats.isSymbolicLink() || !(stats.isDirectory() || stats.isFile())) return undefined;
  return `${stats.dev}:${stats.ino}:${stats.ctimeNs}`;
}

/** One existing-policy proof; the policy's own unsupported class, or `refused`. */
function policyCheck(check: () => void, refused: WindowsLaunchArtifactRefusal): void {
  try {
    check();
  } catch (error) {
    throw new LeaseRefusal(peerStorageRefusalDetail(error)?.reason === "protection-unsupported" ? "protection-unsupported" : refused);
  }
}

/** Raised internally when a stamp churned; the whole fence retries once. */
class FenceChurn extends LeaseRefusal {
  constructor() {
    super("changed");
  }
}

/**
 * The verdicts one fence attempt accepted. A verdict counts only when the
 * object's stamp is identical before and after it (one retry on churn); a
 * positive verdict is reused within one operation only for the same method,
 * path, and stamp.
 */
class ProofFence {
  readonly #accepted = new Map<string, { readonly path: string; readonly stamp: string }>();
  readonly #verdicts: Set<string>;

  constructor(verdicts: Set<string>) {
    this.#verdicts = verdicts;
  }

  accept(method: string, path: string, check: () => void, refused: WindowsLaunchArtifactRefusal): void {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = pathStamp(path);
      if (before === undefined) throw new LeaseRefusal("changed");
      const key = `${method}|${path}|${before}`;
      if (!this.#verdicts.has(key)) {
        policyCheck(check, refused);
        if (pathStamp(path) !== before) continue;
        this.#verdicts.add(key);
      }
      this.#accepted.set(`${method}|${path}`, { path, stamp: before });
      return;
    }
    throw new FenceChurn();
  }

  /** Every accepted stamp, rechecked after the last helper of the attempt. */
  stillCurrent(): boolean {
    return [...this.#accepted.values()].every(({ path, stamp }) => pathStamp(path) === stamp);
  }
}

/** Run one complete fenced proof; a churned stamp retries the whole proof once. */
function fenced(verdicts: Set<string>, body: (fence: ProofFence) => void): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    const fence = new ProofFence(verdicts);
    try {
      body(fence);
    } catch (error) {
      if (error instanceof FenceChurn && attempt === 0) continue;
      throw error;
    }
    if (fence.stillCurrent()) return;
  }
  throw new LeaseRefusal("changed");
}

function requireRealDirectory(path: string, identity: WindowsObjectIdentity | undefined, reason: WindowsLaunchArtifactRefusal): BigIntStats {
  const stats = lstatOrUndefined(path);
  if (stats === undefined || stats.isSymbolicLink() || !stats.isDirectory()) throw new LeaseRefusal(reason);
  if (identity !== undefined && !pathBound(path, stats, identity)) throw new LeaseRefusal("changed");
  return stats;
}

function requireHeldIdentity(fd: number | undefined, identity: WindowsObjectIdentity, kind: "directory" | "file"): BigIntStats {
  if (fd === undefined) throw new LeaseRefusal("changed");
  let stats: BigIntStats;
  try {
    stats = fstatSync(fd, { bigint: true });
  } catch {
    throw new LeaseRefusal("changed");
  }
  if (!sameIdentity(identity, stats) || (kind === "directory" ? !stats.isDirectory() : !stats.isFile())) {
    throw new LeaseRefusal("changed");
  }
  return stats;
}

/**
 * The state-root proof inside one fence: canonical spelling and identity
 * (path and held handle), every component from the drive root down — a real
 * directory, the root owner-controlled and each higher component
 * replacement-protected — then the root's private proof, then identity again.
 * A policy without the ancestor proof is unsupported, never replaced by a
 * weaker check.
 */
function proveStateRoot(state: Pick<LeaseState, "stateRoot" | "root" | "rootFd" | "policy">, fence: ProofFence): void {
  const { stateRoot, policy } = state;
  requireRealDirectory(stateRoot, state.root, "root-unsafe-object");
  if (!canonicalSpelling(stateRoot)) throw new LeaseRefusal("changed");
  requireHeldIdentity(state.rootFd, state.root, "directory");
  const ancestorProof = policy.assertReplacementProtectedAncestor?.bind(policy);
  if (ancestorProof === undefined) throw new LeaseRefusal("protection-unsupported");
  const components: string[] = [];
  for (let current = stateRoot; ; current = win32.dirname(current)) {
    components.push(current);
    if (win32.dirname(current) === current) break;
  }
  components.reverse();
  for (const component of components) {
    requireRealDirectory(component, undefined, "root-ancestry-unprotected");
    if (component === stateRoot) {
      fence.accept("owner", component, () => policy.assertOwnerControlledDirectory(component), "root-ancestry-unprotected");
    } else {
      fence.accept("ancestor", component, () => ancestorProof(component), "root-ancestry-unprotected");
    }
  }
  fence.accept("private-dir", stateRoot, () => policy.assertPrivateDirectory(stateRoot), "root-unprotected");
  requireRealDirectory(stateRoot, state.root, "root-unsafe-object");
  requireHeldIdentity(state.rootFd, state.root, "directory");
}

function entryParent(state: LeaseState, entry: RecordedEntry): WindowsObjectIdentity & { readonly path: string } {
  if (entry.relative === "") return { path: state.stateRoot, ...state.root };
  const parentRelative = entry.relative.includes("\\") ? entry.relative.slice(0, entry.relative.lastIndexOf("\\")) : "";
  const parent = state.entries.find((candidate) => candidate.kind === "directory" && candidate.relative === parentRelative);
  if (parent === undefined) throw new LeaseRefusal("changed");
  return parent;
}

/** Identity-only recheck of one recorded directory (no DACL helper). */
function directoryIntact(entry: RecordedEntry): void {
  requireRealDirectory(entry.path, entry, "unsafe-object");
  requireHeldIdentity(entry.fd, entry, "directory");
  if (!canonicalSpelling(entry.path)) throw new LeaseRefusal("changed");
  let names: string[];
  try {
    names = readdirSync(entry.path);
  } catch {
    throw new LeaseRefusal("changed");
  }
  const expected = [...entry.children].sort();
  names.sort();
  if (names.length !== expected.length || names.some((name, index) => name !== expected[index])) {
    throw new LeaseRefusal("changed");
  }
}

/** Identity and byte recheck of one recorded file through its held handle (no DACL helper). */
function fileIntact(entry: RecordedEntry): void {
  const named = lstatOrUndefined(entry.path);
  if (named === undefined || named.isSymbolicLink() || !named.isFile()) throw new LeaseRefusal("changed");
  if (!pathBound(entry.path, named, entry) || named.nlink !== 1n || named.size !== entry.size) throw new LeaseRefusal("changed");
  const held = requireHeldIdentity(entry.fd, entry, "file");
  if (held.nlink !== 1n || held.size !== entry.size || held.mtimeNs !== entry.mtimeNs) throw new LeaseRefusal("changed");
  if (readHeldDigest(entry.fd!, entry.size!) !== entry.sha256) throw new LeaseRefusal("changed");
  if (!canonicalSpelling(entry.path)) throw new LeaseRefusal("changed");
}

/** SHA-256 of exactly `size` bytes read through the held handle; one extra byte must not exist. */
function readHeldDigest(fd: number, size: bigint): string | undefined {
  const length = Number(size);
  if (!Number.isSafeInteger(length) || length > MAX_ARTIFACT_TEXT_BYTES) return undefined;
  const buffer = Buffer.alloc(length + 1);
  let offset = 0;
  try {
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
  } catch {
    return undefined;
  }
  if (offset !== length) return undefined;
  return createHash("sha256").update(buffer.subarray(0, length)).digest("hex");
}

/** Every recorded entry, top-down, inside one fence: identity, exact children or bytes, private proof, identity. */
function proveEntries(state: LeaseState, fence: ProofFence): void {
  for (const entry of state.entries) {
    const parent = entryParent(state, entry);
    requireRealDirectory(parent.path, parent, "changed");
    if (entry.kind === "directory") {
      directoryIntact(entry);
      fence.accept("private-dir", entry.path, () => state.policy.assertPrivateDirectory(entry.path), "unsafe-permissions");
      directoryIntact(entry);
    } else {
      fileIntact(entry);
      fence.accept("private-file", entry.path, () => state.policy.assertPrivateFile(entry.path), "unsafe-permissions");
      fileIntact(entry);
    }
  }
}

/**
 * The complete fenced proof of the root chain and everything recorded, closed
 * by one helper-free pass over the root and every entry (identity, exact
 * child set, held bytes) after the last helper, inside the same fence: a
 * change made while a later entry was being observed is still seen.
 */
function proveRecorded(state: LeaseState, verdicts: Set<string>): void {
  fenced(verdicts, (fence) => {
    proveStateRoot(state, fence);
    proveEntries(state, fence);
    recordedIntact(state);
  });
}

/**
 * The helper-free closing pass over the root and every recorded entry:
 * identity (path and held handle), exact child set, held bytes, size, and
 * link count. Runs no policy helper and changes nothing.
 */
function recordedIntact(state: LeaseState): void {
  requireRealDirectory(state.stateRoot, state.root, "changed");
  requireHeldIdentity(state.rootFd, state.root, "directory");
  for (const entry of state.entries) {
    if (entry.kind === "directory") directoryIntact(entry);
    else fileIntact(entry);
  }
}

/* --------------------------------------------------------------- creation */

function relativeChild(parent: RecordedEntry | undefined, name: string): string {
  return parent === undefined || parent.relative === "" ? name : `${parent.relative}\\${name}`;
}

/**
 * Creates one fresh directory through the existing protected creator, as a
 * direct child of `parent` (the lease directory's parent is the state root).
 * Only `created-protected` continues; the created directory is pinned by a
 * held handle whose complete identity is bound to its path, and re-proved
 * private.
 */
function createProtectedDirectory(state: LeaseState, parent: RecordedEntry | undefined, name: string): RecordedEntry {
  const parentPath = parent === undefined ? state.stateRoot : parent.path;
  const parentIdentity: WindowsObjectIdentity = parent === undefined ? state.root : parent;
  const path = win32.join(parentPath, name);
  const relative = parent === undefined ? "" : relativeChild(parent, name);
  if (path.length > MAX_ARTIFACT_PATH_LENGTH) throw new LeaseRefusal("name-invalid");
  requireRealDirectory(parentPath, parentIdentity, "changed");
  // A staged directory is never created after the deadline: the proofs before
  // it run blocking native helpers, and release deletes nothing. (The empty
  // lease directory itself is created by `open`, before any deadline exists.)
  if (parent !== undefined && expired(state)) throw new LeaseRefusal("expired");
  const { outcome } = createSessionHostStateDirectory(path);
  if (outcome === "existing") throw new LeaseRefusal("changed");
  if (outcome === "failed") throw new LeaseRefusal("lease-create-failed");
  // Something now exists that this call made, whatever its state.
  parent?.children.push(name);
  if (outcome !== "created-protected") {
    state.unverified.push({ relative, kind: "directory" });
    throw new LeaseRefusal("lease-unprotected");
  }
  let fd: number | undefined;
  let identity: WindowsObjectIdentity | undefined;
  try {
    const named = lstatOrUndefined(path);
    if (named !== undefined && !named.isSymbolicLink() && named.isDirectory()) {
      fd = openSync(path, fsConstants.O_RDONLY);
      const opened = fstatSync(fd, { bigint: true });
      const complete = opened.isDirectory() ? completeIdentity(opened) : undefined;
      if (complete !== undefined && pathBound(path, named, complete)) identity = complete;
    }
  } catch {
    identity = undefined;
  }
  if (identity === undefined) {
    closeQuietly(fd);
    state.unverified.push({ relative, kind: "directory" });
    throw new LeaseRefusal("changed");
  }
  const entry: RecordedEntry = { relative, path, kind: "directory", ...identity, fd, children: [] };
  state.entries.push(entry);
  directoryIntact(entry);
  requireRealDirectory(parentPath, parentIdentity, "changed");
  policyCheck(() => state.policy.assertPrivateDirectory(path), "lease-unprotected");
  directoryIntact(entry);
  return entry;
}

/**
 * Creates one file exclusively in a recorded private directory, records its
 * complete identity from the creating handle before anything else, installs
 * and proves protection with the existing policy, re-binds path and handle to
 * that same empty single-link file, writes through the handle, and pins the
 * written bytes through a held read handle.
 */
function createArtifactFile(state: LeaseState, parent: RecordedEntry, name: string, text: string): RecordedEntry {
  const path = win32.join(parent.path, name);
  const relative = relativeChild(parent, name);
  if (path.length > MAX_ARTIFACT_PATH_LENGTH) throw new LeaseRefusal("name-invalid");
  directoryIntact(parent);
  // Each mutation boundary rechecks the deadline: nothing is created,
  // protected, or written once the lease has expired.
  if (expired(state)) throw new LeaseRefusal("expired");
  let writeFd: number;
  try {
    writeFd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL);
  } catch {
    throw new LeaseRefusal("changed");
  }
  parent.children.push(name);
  try {
    let identity: WindowsObjectIdentity | undefined;
    try {
      identity = completeIdentity(fstatSync(writeFd, { bigint: true }));
    } catch {
      identity = undefined;
    }
    if (identity === undefined) {
      state.unverified.push({ relative, kind: "file" });
      throw new LeaseRefusal("changed");
    }
    const entry: RecordedEntry = { relative, path, kind: "file", ...identity, fd: undefined, children: [] };
    state.entries.push(entry);
    const requireEmptyBinding = (): void => {
      const named = lstatOrUndefined(path);
      if (named === undefined || named.isSymbolicLink() || !named.isFile() || !pathBound(path, named, entry)
        || named.size !== 0n || named.nlink !== 1n) throw new LeaseRefusal("changed");
      const held = requireHeldIdentity(writeFd, entry, "file");
      if (held.size !== 0n || held.nlink !== 1n) throw new LeaseRefusal("changed");
    };
    requireEmptyBinding();
    if (expired(state)) throw new LeaseRefusal("expired");
    policyCheck(() => state.policy.protectCreatedFile(path), "unsafe-permissions");
    requireEmptyBinding();
    directoryIntact(parent);
    const bytes = Buffer.from(text, "utf8");
    if (expired(state)) throw new LeaseRefusal("expired");
    let offset = 0;
    try {
      while (offset < bytes.length) offset += writeSync(writeFd, bytes, offset, bytes.length - offset, offset);
      fsyncSync(writeFd);
    } catch {
      throw new LeaseRefusal("changed");
    }
    let readFd: number;
    try {
      readFd = openSync(path, fsConstants.O_RDONLY);
    } catch {
      throw new LeaseRefusal("changed");
    }
    entry.fd = readFd;
    requireHeldIdentity(readFd, entry, "file");
    // NTFS may settle the last-write time when the writing handle closes, so
    // the pins are taken only afterwards, from the held read handle.
    const closing = writeFd;
    writeFd = -1;
    closeSync(closing);
    const pinned = requireHeldIdentity(readFd, entry, "file");
    if (pinned.size !== BigInt(bytes.length) || pinned.nlink !== 1n) throw new LeaseRefusal("changed");
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (readHeldDigest(readFd, pinned.size) !== digest) throw new LeaseRefusal("changed");
    entry.size = pinned.size;
    entry.mtimeNs = pinned.mtimeNs;
    entry.sha256 = digest;
    fileIntact(entry);
    policyCheck(() => state.policy.assertPrivateFile(path), "unsafe-permissions");
    fileIntact(entry);
    return entry;
  } finally {
    if (writeFd !== -1) closeQuietly(writeFd);
  }
}

/* ------------------------------------------------------------------ release */

type Lookup = { readonly stats: BigIntStats } | { readonly missing: true } | { readonly unknown: true };

function lookup(path: string): Lookup {
  try {
    return { stats: lstatSync(path, { bigint: true }) };
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { missing: true } : { unknown: true };
  }
}

/**
 * Classifies every recorded entry top-down. A name is looked up only under a
 * parent still bound to its recorded directory; `absent` means the lookup
 * positively reported a missing name there. A failed lookup, or any entry
 * below a parent that is no longer bound, is `retained-unverified`.
 */
function classifyEntries(state: LeaseState): Map<RecordedEntry, WindowsLaunchArtifactEntryState> {
  const result = new Map<RecordedEntry, WindowsLaunchArtifactEntryState>();
  const boundDirectories = new Set<RecordedEntry>();
  let rootBound = false;
  try {
    requireRealDirectory(state.stateRoot, state.root, "changed");
    rootBound = true;
  } catch {
    rootBound = false;
  }
  for (const entry of state.entries) {
    let parentBound: boolean;
    if (entry.relative === "") {
      parentBound = rootBound;
    } else {
      try {
        parentBound = boundDirectories.has(entryParent(state, entry) as RecordedEntry);
      } catch {
        parentBound = false;
      }
    }
    if (!parentBound) {
      result.set(entry, "retained-unverified");
      continue;
    }
    const found = lookup(entry.path);
    if ("missing" in found) {
      result.set(entry, "absent");
      continue;
    }
    if ("unknown" in found) {
      result.set(entry, "retained-unverified");
      continue;
    }
    if (entry.kind === "directory") {
      const named = found.stats;
      if (!named.isSymbolicLink() && named.isDirectory() && pathBound(entry.path, named, entry)) boundDirectories.add(entry);
      try {
        directoryIntact(entry);
        result.set(entry, "retained-intact");
      } catch {
        result.set(entry, "preserved-changed");
      }
      continue;
    }
    if (entry.sha256 === undefined) {
      result.set(entry, "retained-unverified");
      continue;
    }
    try {
      fileIntact(entry);
      result.set(entry, "retained-intact");
    } catch {
      result.set(entry, "preserved-changed");
    }
  }
  return result;
}

function releaseState(state: LeaseState): WindowsLaunchArtifactReleaseReceipt {
  if (state.receipt !== undefined) return state.receipt;
  state.phase = "released";
  const classified = classifyEntries(state);
  const entries: { entry: string; kind: "directory" | "file"; state: WindowsLaunchArtifactEntryState }[] = [];
  // Deepest first, the order a future held-handle release would remove them in.
  for (const entry of [...state.entries].reverse()) {
    entries.push({ entry: entry.relative === "" ? "." : entry.relative, kind: entry.kind, state: classified.get(entry) ?? "retained-unverified" });
  }
  for (const unknown of state.unverified) {
    entries.push({ entry: unknown.relative === "" ? "." : unknown.relative, kind: unknown.kind, state: "retained-unverified" });
  }
  for (const entry of state.entries) {
    closeQuietly(entry.fd);
    entry.fd = undefined;
  }
  closeQuietly(state.rootFd);
  state.rootFd = undefined;
  const receipt: WindowsLaunchArtifactReleaseReceipt = Object.freeze({
    lane: state.lane,
    leaseName: state.leaseName,
    complete: false,
    blocker: WINDOWS_LAUNCH_ARTIFACT_RELEASE_BLOCKER,
    removed: Object.freeze([] as string[]),
    entries: Object.freeze(entries.map((entry) => Object.freeze(entry))),
  });
  state.receipt = receipt;
  return receipt;
}

/* -------------------------------------------------------------------- proof */

declare const proofBrand: unique symbol;
/** Opaque proof. It has no properties; only the exact object this module returned verifies. */
export type WindowsLaunchArtifactProof = { readonly [proofBrand]: true };

interface ProofRecord {
  /** The exact lease object that issued the proof. */
  readonly lease: object;
  readonly state: LeaseState;
  readonly operand: readonly string[];
}

const proofRecords = new WeakMap<object, ProofRecord>();

/** Release only the lease that issued this proof, even after a failed recheck. Never deletes artifacts. */
export function releaseWindowsLaunchArtifactProofLease(
  proof: WindowsLaunchArtifactProof,
  lease: WindowsLaunchArtifactLease,
): WindowsLaunchArtifactReleaseReceipt | undefined {
  const record = proofRecords.get(proof);
  return record !== undefined && record.lease === lease ? releaseState(record.state) : undefined;
}

function expired(state: LeaseState): boolean {
  return !(performance.now() < state.expiresAt);
}

export type WindowsLaunchArtifactVerification =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: WindowsLaunchArtifactRefusal };

export interface WindowsLaunchArtifactProofExpectation {
  /** The lease object the caller itself opened and holds; compared by reference. */
  readonly lease: WindowsLaunchArtifactLease;
  readonly lane: WindowsLaunchArtifactLane;
  /** The exact state-root spelling the lease was opened with. */
  readonly stateRoot: string;
  /** The exact argv tokens about to be handed to the provider. */
  readonly operand: readonly string[];
}

/**
 * Verify one proof for one exact use. Only an object this module issued is
 * recognized; it must have been issued by the caller's own lease object
 * (reference equality), for the same lane, state-root spelling, and argv
 * tokens; the lease must be staged, unexpired, and unreleased; and the
 * complete fenced proof of everything recorded then runs again. Any failure
 * while re-proving poisons the lease.
 */
export function verifyWindowsLaunchArtifactProof(
  proof: unknown,
  expected: WindowsLaunchArtifactProofExpectation,
): WindowsLaunchArtifactVerification {
  if (typeof proof !== "object" || proof === null) return { ok: false, reason: "unrecognized-proof" };
  const record = proofRecords.get(proof);
  if (record === undefined) return { ok: false, reason: "unrecognized-proof" };
  // The expectation's own data, copied once: no caller getter or proxy trap
  // runs, and every comparison below reads the copy.
  const expectation = snapshotOwnData(expected);
  if (expectation === undefined || expectation.lease !== record.lease) {
    return { ok: false, reason: "lease-mismatch" };
  }
  const { state, operand } = record;
  if (state.phase === "released") return { ok: false, reason: "released" };
  if (state.phase !== "staged") return { ok: false, reason: "lease-failed" };
  if (expired(state)) return { ok: false, reason: "expired" };
  if (expectation.lane !== state.lane) return { ok: false, reason: "lane-mismatch" };
  if (expectation.stateRoot !== state.stateRoot) return { ok: false, reason: "root-mismatch" };
  if (!sameOwnTokens(expectation.operand, operand)) return { ok: false, reason: "operand-mismatch" };
  if (process.platform !== "win32") return { ok: false, reason: "platform-unsupported" };
  try {
    proveRecorded(state, new Set());
  } catch (error) {
    state.phase = "failed";
    return { ok: false, reason: refusalOf(error, "changed") };
  }
  // The proof chain took time; an expiry inside it is still an expiry.
  if (expired(state)) return { ok: false, reason: "expired" };
  return { ok: true };
}

/* ------------------------------------------------------ held layout (internal) */

/** Largest identity component admitted into a layout: an unsigned 64-bit value. */
const MAX_LAYOUT_IDENTITY = (1n << 64n) - 1n;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

/** One recorded entry, as a read copy. Identity and size are decimal strings, never converted numbers. */
export type WindowsLaunchArtifactHeldLayoutEntry =
  | {
    /** Relative to the lease directory; `"."` is the lease directory itself. */
    readonly relative: string;
    readonly path: string;
    readonly kind: "directory";
    readonly dev: string;
    readonly ino: string;
    /** Exactly the names this lease created inside the directory, sorted. */
    readonly children: readonly string[];
  }
  | {
    readonly relative: string;
    readonly path: string;
    readonly kind: "file";
    readonly dev: string;
    readonly ino: string;
    readonly size: string;
    /** The recorded complete SHA-256, for comparison by a later held pass only. Never log or serialize it. */
    readonly sha256: string;
  };

/**
 * INTERNAL read-only projection of one staged lease's recorded layout.
 *
 * It grants nothing (`authority: "none"`): it is never recognized as a proof,
 * a lease, or release authority; it cannot renew the lease; and it proves
 * neither a DACL, the current contents, a publish, a spawn, nor a native hold.
 * It is ready input to a later fresh held pass, which must still run its own
 * helpers and checks. It carries no file bytes, handle, SID, ACL, or
 * last-write time; its digests are not public and must not be logged or
 * serialized into any result.
 */
export interface WindowsLaunchArtifactHeldLayout {
  readonly authority: "none";
  readonly stateRoot: string;
  readonly leaseName: string;
  readonly lane: WindowsLaunchArtifactLane;
  /** The exact argv tokens the proof was issued for. */
  readonly argv: readonly string[];
  readonly root: { readonly dev: string; readonly ino: string };
  /** In creation order: every parent precedes its children. */
  readonly entries: readonly WindowsLaunchArtifactHeldLayoutEntry[];
  /** The lease deadline on this process's `performance.now()` clock; meaningful only in this process. */
  readonly expiresAt: number;
}

export type WindowsLaunchArtifactHeldLayoutResult =
  | { readonly ok: true; readonly layout: WindowsLaunchArtifactHeldLayout }
  | { readonly ok: false; readonly reason: WindowsLaunchArtifactRefusal };

/** A complete recorded identity component as bounded decimal; never fabricated, converted, or truncated. */
function layoutIdentity(value: unknown): string {
  if (typeof value !== "bigint" || value <= 0n || value > MAX_LAYOUT_IDENTITY) throw new LeaseRefusal("changed");
  return value.toString(10);
}

/**
 * Project the exact recorded layout of one staged lease, as a deeply frozen
 * read copy. Admission is exactly {@link verifyWindowsLaunchArtifactProof}'s:
 * the exact issued proof, the caller's own lease object, the exact lane,
 * state-root spelling, and argv tokens, and a staged, unexpired, unreleased
 * lease. Instead of the policy helpers it runs only the existing helper-free
 * closing pass (root and every recorded entry: identity, exact child set, held
 * size, link count, and complete digest), then rechecks expiry.
 *
 * It never changes the lease: a refusal here does not poison it, and nothing
 * is created, deleted, renewed, or re-protected. A positive result is NOT a
 * verification (see {@link WindowsLaunchArtifactHeldLayout}).
 */
export function projectWindowsLaunchArtifactHeldLayout(
  proof: unknown,
  expected: WindowsLaunchArtifactProofExpectation,
): WindowsLaunchArtifactHeldLayoutResult {
  if (typeof proof !== "object" || proof === null) return { ok: false, reason: "unrecognized-proof" };
  const record = proofRecords.get(proof);
  if (record === undefined) return { ok: false, reason: "unrecognized-proof" };
  const expectation = snapshotOwnData(expected);
  if (expectation === undefined || expectation.lease !== record.lease) return { ok: false, reason: "lease-mismatch" };
  const { state, operand } = record;
  if (state.phase === "released") return { ok: false, reason: "released" };
  if (state.phase !== "staged") return { ok: false, reason: "lease-failed" };
  if (expired(state)) return { ok: false, reason: "expired" };
  if (expectation.lane !== state.lane) return { ok: false, reason: "lane-mismatch" };
  if (expectation.stateRoot !== state.stateRoot) return { ok: false, reason: "root-mismatch" };
  if (!sameOwnTokens(expectation.operand, operand)) return { ok: false, reason: "operand-mismatch" };
  if (process.platform !== "win32") return { ok: false, reason: "platform-unsupported" };
  let layout: WindowsLaunchArtifactHeldLayout;
  try {
    // Only recorded, held values are projected: a missing handle, pin, or
    // identity component refuses rather than being filled in from a path.
    if (state.rootFd === undefined || state.entries.length === 0) throw new LeaseRefusal("changed");
    const root = Object.freeze({ dev: layoutIdentity(state.root.dev), ino: layoutIdentity(state.root.ino) });
    const entries = state.entries.map((entry): WindowsLaunchArtifactHeldLayoutEntry => {
      if (entry.fd === undefined) throw new LeaseRefusal("changed");
      const common = {
        relative: entry.relative === "" ? "." : entry.relative,
        path: entry.path,
        dev: layoutIdentity(entry.dev),
        ino: layoutIdentity(entry.ino),
      };
      if (entry.kind === "directory") {
        return Object.freeze({ ...common, kind: "directory", children: Object.freeze([...entry.children].sort()) });
      }
      const { size, mtimeNs, sha256 } = entry;
      if (typeof size !== "bigint" || size < 0n || size > BigInt(MAX_ARTIFACT_TEXT_BYTES) || typeof mtimeNs !== "bigint"
        || typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) throw new LeaseRefusal("changed");
      return Object.freeze({ ...common, kind: "file", size: size.toString(10), sha256 });
    });
    if (entries[0]!.relative !== "." || entries[0]!.kind !== "directory" || entries[0]!.path !== win32.join(state.stateRoot, state.leaseName)) {
      throw new LeaseRefusal("changed");
    }
    // The existing helper-free closing pass, after the copy: what was copied
    // is what is bound to the held objects now.
    if (!canonicalSpelling(state.stateRoot)) throw new LeaseRefusal("changed");
    recordedIntact(state);
    layout = Object.freeze({
      authority: "none",
      stateRoot: state.stateRoot,
      leaseName: state.leaseName,
      lane: state.lane,
      argv: Object.freeze([...operand]),
      root,
      entries: Object.freeze(entries),
      expiresAt: state.expiresAt,
    });
  } catch (error) {
    return { ok: false, reason: refusalOf(error, "changed") };
  }
  // The pass took time; an expiry inside it is still an expiry.
  if (expired(state)) return { ok: false, reason: "expired" };
  return { ok: true, layout };
}

/* -------------------------------------------------------------------- lease */

export type WindowsLaunchArtifactStageResult =
  | { readonly ok: true; readonly proof: WindowsLaunchArtifactProof; readonly operand: readonly string[] }
  | { readonly ok: false; readonly reason: WindowsLaunchArtifactRefusal };

/** One explicitly opened lease. It stages at most one artifact. */
export interface WindowsLaunchArtifactLease {
  readonly lane: WindowsLaunchArtifactLane;
  /** The lease directory's own name (a direct child of the state root). */
  readonly leaseName: string;
  /** Milliseconds until expiry, never negative. */
  remainingMs(): number;
  /**
   * Stage the one marked artifact of this lease: re-prove the protected chain
   * before any side effect, create the entries, re-prove everything recorded,
   * and issue the proof. A refusal before any side effect leaves the lease
   * open; a refusal after the chain proof fails the lease, and what was
   * created stays recorded for {@link release}.
   */
  stage(envelope: WindowsLaunchArtifactEnvelope): WindowsLaunchArtifactStageResult;
  /**
   * Revoke every proof, classify every recorded entry, close every held
   * handle, and return the redacted receipt. Idempotent. Deletes nothing (see
   * the module notes): the receipt is never `complete`.
   */
  release(): WindowsLaunchArtifactReleaseReceipt;
}

/** Module-private construction key: a lease is never built around caller state. */
const leaseConstructionKey: unique symbol = Symbol("windows-launch-artifact-lease");

/**
 * The module-private implementation. The class is not exported, and its
 * constructor still demands the module-private key, so `lease.constructor`
 * cannot wrap caller-supplied state (for example a permissive policy).
 */
class LaunchArtifactLease implements WindowsLaunchArtifactLease {
  readonly #state: LeaseState;

  constructor(key: typeof leaseConstructionKey, state: LeaseState) {
    if (key !== leaseConstructionKey) {
      throw new TypeError("a Windows launch-artifact lease is opened only by openWindowsLaunchArtifactLease");
    }
    this.#state = state;
  }

  get lane(): WindowsLaunchArtifactLane {
    return this.#state.lane;
  }

  get leaseName(): string {
    return this.#state.leaseName;
  }

  remainingMs(): number {
    return Math.max(0, this.#state.expiresAt - performance.now());
  }

  stage(envelope: WindowsLaunchArtifactEnvelope): WindowsLaunchArtifactStageResult {
    const state = this.#state;
    if (state.phase === "staging") return { ok: false, reason: "reentrant-stage" };
    if (state.phase === "released") return { ok: false, reason: "released" };
    if (state.phase === "failed") return { ok: false, reason: "lease-failed" };
    if (state.phase === "staged") return { ok: false, reason: "already-staged" };
    if (expired(state)) return { ok: false, reason: "expired" };
    state.phase = "staging";
    // Validation copies the envelope's own string data once; only the copy is
    // validated and written, and no caller code can run from here on.
    const validated = validateEnvelope(state.lane, envelope);
    if (!validated.ok) {
      state.phase = "open";
      return validated;
    }
    const artifact = validated.value;
    const leaseEntry = state.entries[0];
    if (leaseEntry === undefined) {
      state.phase = "failed";
      return { ok: false, reason: "lease-failed" };
    }
    const verdicts = new Set<string>();
    let operand: readonly string[];
    try {
      // The complete fenced chain proof, before any side effect: a root or
      // ancestor that lost protection since `open` refuses with no payload.
      proveRecorded(state, verdicts);
      if (artifact.kind === "claude-plugin") {
        const plugin = createProtectedDirectory(state, leaseEntry, artifact.name);
        const manifestDir = createProtectedDirectory(state, plugin, PLUGIN_MANIFEST_DIR);
        const hooksDir = createProtectedDirectory(state, plugin, PLUGIN_HOOKS_DIR);
        createArtifactFile(state, manifestDir, PLUGIN_MANIFEST_FILE, artifact.manifest);
        createArtifactFile(state, hooksDir, PLUGIN_HOOKS_FILE, artifact.hooks);
        operand = operandFor(artifact.kind, plugin.path);
      } else {
        const file = createArtifactFile(state, leaseEntry, artifact.name, artifact.text);
        operand = operandFor(artifact.kind, file.path);
      }
      // The complete fenced proof of the whole recorded set, rechecked after
      // its last helper, before the proof exists.
      proveRecorded(state, verdicts);
    } catch (error) {
      state.phase = "failed";
      return { ok: false, reason: refusalOf(error, "changed") };
    }
    if (expired(state)) {
      state.phase = "failed";
      return { ok: false, reason: "expired" };
    }
    state.phase = "staged";
    const proof = Object.freeze(Object.create(null)) as WindowsLaunchArtifactProof;
    proofRecords.set(proof, { lease: this, state, operand });
    return { ok: true, proof, operand };
  }

  release(): WindowsLaunchArtifactReleaseReceipt {
    return releaseState(this.#state);
  }
}

export interface WindowsLaunchArtifactLeaseInput {
  /** The exact canonical spelling of an existing, already protected state root. */
  readonly stateRoot: string;
  readonly lane: WindowsLaunchArtifactLane;
  /** Lease lifetime in milliseconds: an integer from 1 to 30 minutes; default 10 minutes. */
  readonly ttlMs?: number;
  /**
   * Narrowing seam only: any value other than `"win32"` refuses. It can never
   * enable the lease off Windows, because the host platform is checked too.
   */
  readonly platform?: NodeJS.Platform;
}

export type WindowsLaunchArtifactOpenResult =
  | { readonly ok: true; readonly lease: WindowsLaunchArtifactLease }
  | {
    readonly ok: false;
    readonly reason: WindowsLaunchArtifactRefusal;
    /** Present only when this call created something; it is retained, never deleted. */
    readonly receipt?: WindowsLaunchArtifactReleaseReceipt;
  };

/**
 * Explicitly open one lease: prove the exact state root through one complete
 * fence, then create the fresh lease directory through the existing protected
 * creator. Every refusal before creation has no filesystem effect.
 */
export function openWindowsLaunchArtifactLease(input: WindowsLaunchArtifactLeaseInput): WindowsLaunchArtifactOpenResult {
  // The request's own data, copied once before anything else: no caller getter
  // or proxy trap runs, and the lane checked is the lane recorded.
  const supplied = snapshotOwnData(input);
  if (supplied === undefined) return { ok: false, reason: "root-not-canonical" };
  const platform = supplied.platform ?? process.platform;
  if (platform !== "win32" || process.platform !== "win32") return { ok: false, reason: "platform-unsupported" };
  const lane = supplied.lane;
  if (!isLaneName(lane)) return { ok: false, reason: "lane-unknown" };
  const ttlMs = supplied.ttlMs ?? DEFAULT_TTL_MS;
  if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) {
    return { ok: false, reason: "ttl-invalid" };
  }
  const stateRoot = supplied.stateRoot;
  if (!isExactWindowsStateRootSpelling(stateRoot)) return { ok: false, reason: "root-not-canonical" };
  const policy = createPeerStatePermissionPolicy({ platform: "win32" });
  let root: WindowsObjectIdentity | undefined;
  let rootFd: number | undefined;
  try {
    const named = requireRealDirectory(stateRoot, undefined, "root-unsafe-object");
    if (!canonicalSpelling(stateRoot)) throw new LeaseRefusal("root-not-canonical");
    try {
      rootFd = openSync(stateRoot, fsConstants.O_RDONLY);
      const opened = fstatSync(rootFd, { bigint: true });
      root = opened.isDirectory() ? completeIdentity(opened) : undefined;
    } catch {
      root = undefined;
    }
    if (root === undefined || !pathBound(stateRoot, named, root)) throw new LeaseRefusal("root-unsafe-object");
    const bound = root;
    fenced(new Set(), (fence) => proveStateRoot({ stateRoot, root: bound, rootFd, policy }, fence));
  } catch (error) {
    closeQuietly(rootFd);
    return { ok: false, reason: refusalOf(error, "root-unsafe-object") };
  }
  if (root === undefined) {
    closeQuietly(rootFd);
    return { ok: false, reason: "root-unsafe-object" };
  }
  const leaseName = `${WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX}${randomUUID()}`;
  const state: LeaseState = {
    lane,
    stateRoot,
    root,
    rootFd,
    leaseName,
    policy,
    expiresAt: performance.now() + ttlMs,
    entries: [],
    unverified: [],
    phase: "open",
    receipt: undefined,
  };
  try {
    createProtectedDirectory(state, undefined, leaseName);
    requireRealDirectory(stateRoot, state.root, "changed");
    requireHeldIdentity(state.rootFd, state.root, "directory");
  } catch (error) {
    state.phase = "failed";
    const reason = refusalOf(error, "lease-create-failed");
    if (state.entries.length === 0 && state.unverified.length === 0) {
      closeQuietly(state.rootFd);
      state.rootFd = undefined;
      return { ok: false, reason };
    }
    return { ok: false, reason, receipt: releaseState(state) };
  }
  return { ok: true, lease: new LaunchArtifactLease(leaseConstructionKey, state) };
}
