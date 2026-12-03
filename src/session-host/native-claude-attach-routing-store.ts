import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  close, constants as fsConstants, type BigIntStats, fchmodSync, fstatSync, fsync, linkSync, lstatSync, mkdirSync, openSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFile, closeSync,
} from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

import { canonicalStableJson } from "../canonical-json";
import { isValidClaudeInboxHookToken, isValidClaudeInboxSocketPath } from "./native-claude-inbox-delivery";
import { isNativeConversationId } from "./native-conversation";
import {
  parseNativeHookBootstrap,
  type NativeHookBootstrap,
} from "./native-hook-protocol";
import {
  parseNativeMcpBootstrap,
  type NativeMcpBootstrap,
} from "./native-mcp-protocol";
import {
  parseNativeReviewBootstrap,
  type NativeReviewBootstrap,
} from "./native-review-hook-protocol";
import { isValidRosterWorkspace } from "./roster-store";

/**
 * Owner-private rendezvous for ONE hosted Claude launch's attach route
 * (foundation slice of #912: storage primitives only — no relay, manager, main,
 * or configuration wiring lives here, and nothing in this module claims that a
 * background job is managed).
 *
 * Why a rendezvous exists: a hosted Claude background job inherits its relay
 * and hook configuration in its environment at spawn time, so those inherited
 * endpoints name the host generation that spawned the child. When THIS host
 * restarts and rearms, every one of those inherited endpoints is dead, and an
 * attaching relay has no way to find the new one. The rendezvous is the single
 * durable indirection: the launch keeps one stable, unguessable private file
 * whose contents the host refreshes with the CURRENT generation's bootstraps.
 * A job launched without a rendezvous simply has no file, so it is never
 * claimed as managed and keeps exactly the behavior it has today.
 *
 * Two records per launch, both under one private subdirectory of the existing
 * session-host state root (`sessionHostStateDir(agentDir)`):
 *
 * - The **seed** (`<launchId>.seed.json`) is the immutable per-launch authority
 *   and the ONE reference the launch configuration inherits: a locally
 *   generated 128-bit hex launch reference plus a 256-bit per-launch secret,
 *   published once with an atomic no-overwrite hard link and never rewritten by
 *   any export in this module.
 * - The **route** (`<launchId>.json`, the seed's exact sibling) is the
 *   refreshable binding: the exact workspace, roster slot, and exact current
 *   provider conversation UUID, the exact logical owner conversation UUID
 *   (retained separately so a Claude `continued-in` launch still names its
 *   original owner, and defaulting to the provider UUID when no separate owner
 *   was supplied), plus the CURRENT host generation's native MCP and status-hook
 *   bootstraps, the optional native review bootstrap when that lane exists, and
 *   the optional provider-owned transcript path and Claude inbox announcement
 *   that let a caller restore a status observer before the next `SessionStart`.
 *   It is republished atomically on every rearm, so an attach always resolves
 *   the live generation rather than the one that spawned the child.
 *
 * The one relay contract is therefore: hand
 * {@link readNativeClaudeAttachRoute} the inherited seed path. It takes the launch
 * reference from that path's base name, requires the path to be exactly the seed
 * path derived from its own grandparent as the state root (a pair copied outside
 * the named store directory resolves nothing), and then performs the store's one
 * seed-bound read: the route is returned only when the seed and the route are
 * both still the verified entries at the final check and the route is bound to
 * that seed. Nothing is ever
 * searched, listed, globbed, or resolved by scanning, and a refusal never
 * reports why, so nothing secret-bearing can reach a log.
 *
 * Trust boundary:
 * - Nothing here is derived from model input and no path is ever built from
 *   provider text. The launch reference is generated locally by
 *   {@link createNativeClaudeAttachSeed} and is only ever accepted back as a
 *   strict 32-character lowercase-hex value; every path this module touches is
 *   derived from that validated reference inside the caller-supplied state root,
 *   or is the exact single seed path handed to {@link readNativeClaudeAttachRoute}.
 * - Update authority is caller-owned: a publish must present the exact launch
 *   seed, the durable seed at the derived path must still be exactly that seed,
 *   and that proof is re-verified at commit. There is no lookup by workspace,
 *   slot, conversation id, or any database: the tuple inside a route is data the
 *   caller compares, never a key this store resolves by.
 *   {@link isNativeClaudeAttachRouteForTarget} exists so a caller makes that
 *   comparison without re-deriving the field rules.
 * - Every bootstrap is validated by the existing exact protocol validator
 *   (`parseNativeMcpBootstrap`, `parseNativeHookBootstrap`,
 *   `parseNativeReviewBootstrap`), so this store can never persist a record a
 *   relay would half-accept. Every stored bootstrap must be a `claude`
 *   registration, and all present bootstraps must name one broker endpoint and
 *   one host generation, so a route can never mix the old generation's MCP lane
 *   with the new generation's hook lane. The optional inbox is accepted only as
 *   the complete {@link ClaudeInboxAnnouncement}-shaped triple whose
 *   `sessionId` is exactly this route's provider UUID, so an announcement from a
 *   previous conversation is refused instead of being re-labelled. The optional
 *   transcript path must be exactly the provider's own transcript file name for
 *   this exact conversation UUID.
 *
 * Owner-private protection is positive evidence, never an assumption
 * ({@link nativeClaudeAttachProtectionSupport}):
 * - Only platforms whose protection this module can verify are accepted. Linux
 *   (where the exact mode's group bits cap POSIX ACL effective rights) and macOS
 *   (where an extended-ACL listing must show no ACL entries at all) are verified.
 *   Windows and every other platform are refused outright with `unsupported-platform`
 *   and nothing is written: the repository's Windows DACL policy
 *   (`network/peer-state-windows-permissions`) is not consulted here, so this
 *   store makes no owner-private claim on that platform.
 * - The state root and the store directory must each be a real, non-symlink
 *   directory this account owns with exactly mode `0700`, observed through a
 *   no-follow, non-blocking descriptor whose identity matches the pathname
 *   lookup, and on macOS with the same no-ACL evidence the shared state-directory
 *   creator requires (`scripts/session-host-state-directory.cjs`).
 * - Every secret-bearing entry must be an ordinary single-link regular file this
 *   account owns with exactly mode `0600` (staged through a descriptor `fchmod`,
 *   so no umask can widen it), on a fully canonical selected path, opened
 *   no-follow and non-blocking, and it must still be the same object — by
 *   descriptor and by name, with the same stamps — after the bounded read, inside
 *   a containing directory that is still the verified one. A symlinked,
 *   hard-linked, group/world accessible, ACL-broadened, FIFO, directory, or
 *   replaced entry is refused, never followed and never adopted. On macOS an
 *   entry's ACL listing must also be bare.
 *
 * Fail-closed rules (mirroring the roster, session-state, and native managed
 * association stores):
 * - A read reports `absent` only when the verified directories are intact and the
 *   exact entry genuinely does not exist. Every unsafe, oversized, unreadable,
 *   changing, malformed, unsupported, integrity-failing, foreign, or
 *   wrong-launch state is `unavailable` with a fixed reason — and the path-based
 *   relay reader returns `undefined` — leaving the entry exactly as found. File
 *   content is never quoted.
 * - A stored document is accepted only when its text is byte-identical to this
 *   store's own encoding of the record it parses as. `JSON.parse` keeps only the
 *   last of duplicate members, so duplicate, escaped-equivalent, or reordered
 *   members — including a repeated or escape-spelled nested credential such as a
 *   bootstrap `token` or the seed `secret` — are a parse refusal, never a record.
 * - A publish never overwrites anything it cannot prove. A route save first
 *   re-validates whatever already sits at the exact route path and refuses unless
 *   it is absent or a valid route bound to this very seed. The seed has no
 *   rewrite path at all.
 * - Publication is a same-directory exclusive temp file (mode 0600) that is
 *   written, fsynced, and closed. Immediately before the commit the store
 *   rechecks that the state root and store directory are still the verified
 *   directories, that the staging entry is still the very inode this call created
 *   with exactly the validated bytes, that the durable seed still holds the
 *   identity and bytes that authorized this save, and (for a route) that the
 *   target still
 *   holds the identity and bytes that were validated (absent stays absent). Any
 *   difference refuses and leaves every entry it did not create untouched. A
 *   route commits by atomic rename, a seed by atomic no-overwrite hard link, so a
 *   concurrent seed publisher loses instead of clobbering. Success is reported
 *   only after the commit; on any earlier failure the staging file is removed only
 *   when it still positively identifies as this call's file — same inode and same
 *   content stamps — inside the ORIGINAL
 *   verified directories, so a byte-identical replacement is never cleaned up as if
 *   it were ours. After a successful seed link the staging name is dropped by
 *   object identity, because linking itself changes the ctime, and a seed is
 *   reported `created` only once that removal is proved and the published entry is
 *   confirmed to be this call's inode with single-link private authority — a seed
 *   still reachable under two names is refused by every reader, so it is never
 *   handed to a caller as a usable rendezvous. The post-commit directory fsync is best-effort through a no-follow,
 *   non-blocking descriptor verified to be the directory the commit happened in,
 *   and never fails a committed publication. This is not a portable
 *   compare-and-replace: an uncooperative process can still race the final
 *   syscalls, and a same-size in-place rewrite within one timestamp tick is
 *   invisible on coarse-timestamp filesystems. Cross-process exclusivity comes
 *   from host ownership of the state root.
 *
 * The per-launch secret is stored only in the seed (and only as a SHA-256 digest
 * inside the route, which binds a route to its exact launch even if another
 * writable entry were swapped into place). Neither value is ever logged here;
 * this module logs nothing, and no result, reason, or error carries a token,
 * secret, path, or rejected content.
 *
 * Out of scope here by design: any relay, manager, main, or configuration wiring;
 * any claim that a job is managed or restorable; announcing a live host; cleanup
 * or garbage collection of retired launches; removal of a route or seed; any
 * Windows protection policy; and any use of the optional transcript path or
 * inbox beyond storing and returning them validated.
 */

/** Private subdirectory of the session-host state root holding this launch's records. */
export const NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME = "native-claude-attach-route";
/** Fixed document format marker shared by the seed and route records. */
export const NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT = "pi-review-gate-native-claude-attach-route";
/** The only document version this store reads or writes. */
export const NATIVE_CLAUDE_ATTACH_ROUTE_VERSION = 1;
/** Upper bound of one persisted route document. */
export const MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES = 16 * 1024;
/** Upper bound of one persisted seed document. */
export const MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES = 1024;
/** Locally generated launch reference: 16 random bytes, lowercase hex. */
export const NATIVE_CLAUDE_ATTACH_LAUNCH_ID_BYTES = 16;
/** Immutable per-launch secret: 32 random bytes, lowercase hex. */
export const NATIVE_CLAUDE_ATTACH_SECRET_BYTES = 32;

const LAUNCH_ID_HEX_CHARS = NATIVE_CLAUDE_ATTACH_LAUNCH_ID_BYTES * 2;
const LAUNCH_ID_PATTERN = new RegExp(`^[0-9a-f]{${LAUNCH_ID_HEX_CHARS}}$`);
const SECRET_PATTERN = new RegExp(`^[0-9a-f]{${NATIVE_CLAUDE_ATTACH_SECRET_BYTES * 2}}$`);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SEED_BASENAME_PATTERN = new RegExp(`^[0-9a-f]{${LAUNCH_ID_HEX_CHARS}}\\.seed\\.json$`);
const MAX_SLOT_ID_CHARS = 128;
const MAX_TIMESTAMP_CHARS = 64;
const MAX_TRANSCRIPT_PATH_BYTES = 4096;
const SEED_DOMAIN = "pi-review-gate-native-claude-attach-seed:v1";
const TRANSCRIPT_SUFFIX = ".jsonl";
const PRIVATE_DIRECTORY_MODE = 0o700n;
const PRIVATE_FILE_MODE = 0o600n;
const SEED_KEYS: readonly string[] = Object.freeze(["createdAt", "launchId", "secret", "version"]);
const SEED_DOCUMENT_KEYS: readonly string[] = Object.freeze(["createdAt", "format", "launchId", "secret", "version"]);
const INBOX_KEYS: readonly string[] = Object.freeze(["hookToken", "sessionId", "socketPath"]);
/** Every route document key this store reads and writes, required and optional. */
const ROUTE_CORE_KEYS: readonly string[] = Object.freeze([
  "format", "integritySha256", "launchId", "launchSecretSha256", "mcpBootstrap", "providerConversationId",
  "revision", "slotId", "statusBootstrap", "updatedAt", "version", "workspace",
]);
const ROUTE_OPTIONAL_KEYS: readonly string[] = Object.freeze(["inbox", "ownerConversationId", "reviewBootstrap", "transcriptPath"]);

/**
 * The immutable per-launch authority, and the reference a launch inherits.
 * `secret` is secret: it is never returned by a route read and never appears in
 * any reason, error, or log line.
 */
export interface NativeClaudeAttachSeed {
  readonly version: 1;
  /** Strict 32-character lowercase-hex launch reference that keys every path. */
  readonly launchId: string;
  /** Strict 64-character lowercase-hex immutable per-launch secret. */
  readonly secret: string;
  /** Publication time of this seed, for diagnostics only; never authority. */
  readonly createdAt: string;
}

/**
 * One launch's announced Claude inbox endpoint, stored so a restarted host can
 * restore delivery for an already live job before the next `SessionStart`. It is
 * accepted only when `sessionId` is exactly the route's
 * `providerConversationId`, so an announcement belonging to an earlier
 * conversation can never be persisted under a new one. `hookToken` is secret and
 * never appears in any reason, error, or log line.
 */
export interface NativeClaudeAttachInbox {
  readonly sessionId: string;
  readonly socketPath: string;
  readonly hookToken: string;
}

/**
 * One launch's current attach route: the exact tuple an attaching caller
 * compares against, plus the CURRENT host generation's bootstraps. Every
 * bootstrap is secret-bearing and belongs to exactly one broker endpoint and
 * generation. `launchSecretSha256` is the digest of the launch secret, never the
 * secret itself. The optional fields are absent unless this launch proved them.
 */
export interface NativeClaudeAttachRoute {
  readonly version: 1;
  readonly launchId: string;
  /** Monotonic per-launch publication counter, starting at 1. */
  readonly revision: number;
  readonly updatedAt: string;
  readonly launchSecretSha256: string;
  readonly workspace: string;
  readonly slotId: string;
  /** The exact current provider-issued conversation UUID (exact spelling). */
  readonly providerConversationId: string;
  /**
   * The exact logical owner conversation this launch's durable managed work
   * belongs to. A Claude `continued-in` conversation keeps its original logical
   * owner while its provider UUID changes, so this is retained separately from
   * {@link NativeClaudeAttachRoute.providerConversationId}. It is never a match
   * key for an attach: a launch with no separately supplied owner reports the
   * provider UUID here, so the default is exact identity, not a widening.
   */
  readonly ownerConversationId: string;
  readonly mcpBootstrap: NativeMcpBootstrap;
  readonly statusBootstrap: NativeHookBootstrap;
  /** Present only when this launch has a native review lane. */
  readonly reviewBootstrap?: NativeReviewBootstrap;
  /**
   * Present only when the caller supplied the provider's own transcript file for
   * exactly this conversation: an absolute canonical path whose base name is
   * exactly `<providerConversationId>.jsonl`.
   */
  readonly transcriptPath?: string;
  /** Present only when this launch announced a Claude inbox endpoint. */
  readonly inbox?: NativeClaudeAttachInbox;
}

/** What the host supplies at (re)publication; every field is validated and copied. */
export interface NativeClaudeAttachRouteInput {
  readonly workspace: string;
  readonly slotId: string;
  readonly providerConversationId: string;
  /** Omit when the logical owner is this provider conversation itself. */
  readonly ownerConversationId?: string;
  readonly mcpBootstrap: NativeMcpBootstrap;
  readonly statusBootstrap: NativeHookBootstrap;
  readonly reviewBootstrap?: NativeReviewBootstrap;
  readonly transcriptPath?: string;
  readonly inbox?: NativeClaudeAttachInbox;
}

/** The exact tuple an attaching caller already holds for its own launch. */
export interface NativeClaudeAttachRouteTarget {
  readonly workspace: string;
  readonly slotId: string;
  readonly providerConversationId: string;
}

export type NativeClaudeAttachUnavailableReason =
  | "unsupported-platform"
  | "invalid-launch-id"
  | "invalid-state-root"
  | "invalid-seed"
  | "invalid-route"
  | "unsafe-path"
  | "oversized"
  | "unreadable"
  | "changed-while-reading"
  | "malformed"
  | "unsupported-version"
  | "integrity-mismatch"
  | "launch-mismatch"
  | "seed-absent"
  | "seed-mismatch";

export type NativeClaudeAttachSeedCreateResult =
  /** The seed committed and is now readable at its derived path. */
  | { readonly status: "created"; readonly seed: NativeClaudeAttachSeed }
  /** Nothing was published: the inputs or the existing state refused the create. */
  | { readonly status: "refused"; readonly reason: NativeClaudeAttachUnavailableReason | "seed-exists" }
  /** No usable seed was confirmed; unverified entries may remain untouched. */
  | { readonly status: "failed"; readonly reason: "publication-failed" };

export type NativeClaudeAttachSeedReadResult =
  | { readonly status: "absent" }
  | { readonly status: "loaded"; readonly seed: NativeClaudeAttachSeed }
  | { readonly status: "unavailable"; readonly reason: NativeClaudeAttachUnavailableReason };

export type NativeClaudeAttachRouteWriteResult =
  /** The new route committed (atomic rename succeeded). */
  | { readonly status: "published"; readonly revision: number }
  /** Nothing was published: the inputs or the existing state refused the save. */
  | {
    readonly status: "refused";
    readonly reason: NativeClaudeAttachUnavailableReason | "invalid-route";
  }
  /** Publication did not commit; the previous committed route is intact. */
  | { readonly status: "failed"; readonly reason: "publication-failed" };

export type NativeClaudeAttachRouteReadResult =
  | { readonly status: "absent" }
  | { readonly status: "loaded"; readonly route: NativeClaudeAttachRoute }
  | { readonly status: "unavailable"; readonly reason: NativeClaudeAttachUnavailableReason };

/** Test-only fault injection; production callers never pass hooks. */
export interface NativeClaudeAttachPublicationHooks {
  /** Runs after the existing state is validated, before the staging file is created. */
  readonly beforeStaging?: () => void | Promise<void>;
  /** Runs after the staging file is written, fsynced and closed, before the commit rechecks. */
  readonly beforeCommit?: (temporaryPath: string) => void | Promise<void>;
}

/**
 * Test-only read seams used to prove the post-read identity fences; production
 * callers never pass hooks. They can only observe or mutate the fixture, never
 * weaken a check: every fence is still evaluated after the seam returns.
 */
export interface NativeClaudeAttachReadHooks {
  /** Runs after the descriptor is opened and verified, before any byte is read. */
  readonly afterOpen?: (path: string) => void | Promise<void>;
  /** Runs after the bounded read, before the post-read identity rechecks. */
  readonly afterRead?: (path: string) => void | Promise<void>;
}

interface LoadedSeed {
  readonly seed: NativeClaudeAttachSeed;
  readonly identity: FileStamp;
  readonly bytes: Buffer;
}

interface LoadedRoute {
  readonly route: NativeClaudeAttachRoute;
  readonly identity: FileStamp;
  readonly bytes: Buffer;
}

type FileIdentity = { readonly dev: bigint; readonly ino: bigint };
type FileStamp = FileIdentity & { readonly size: bigint; readonly mtimeNs: bigint; readonly ctimeNs: bigint };

type SeedState =
  | { readonly status: "absent" }
  | { readonly status: "loaded"; readonly value: LoadedSeed }
  | { readonly status: "unavailable"; readonly reason: NativeClaudeAttachUnavailableReason };

type RouteState =
  | { readonly status: "absent" }
  | { readonly status: "loaded"; readonly value: LoadedRoute }
  | { readonly status: "unavailable"; readonly reason: NativeClaudeAttachUnavailableReason };

type PrivateRead =
  | { readonly status: "read"; readonly text: string; readonly bytes: Buffer; readonly identity: FileStamp }
  | { readonly status: "absent" }
  | { readonly status: "unavailable"; readonly reason: NativeClaudeAttachUnavailableReason };

/**
 * Whether this platform's owner-private protection can be positively verified
 * here. Linux and macOS only: on Linux the exact mode's group bits cap POSIX ACL
 * effective rights, and on macOS an extended-ACL listing must come back bare.
 * Windows DACL protection is governed by a different policy module this store
 * does not consult, so it is refused rather than assumed — every entry point
 * answers `unsupported-platform` and writes nothing.
 */
export type NativeClaudeAttachProtectionSupport = "verifiable" | "unverifiable";

export function nativeClaudeAttachProtectionSupport(
  platform: NodeJS.Platform = process.platform,
): NativeClaudeAttachProtectionSupport {
  return platform === "linux" || platform === "darwin" ? "verifiable" : "unverifiable";
}

/** True only for one exact locally generated launch reference (strict lowercase hex). */
export function isNativeClaudeAttachLaunchId(value: unknown): value is string {
  return typeof value === "string" && LAUNCH_ID_PATTERN.test(value);
}

/** True only for one exact immutable per-launch secret (strict lowercase hex). */
export function isNativeClaudeAttachSecret(value: unknown): value is string {
  return typeof value === "string" && SECRET_PATTERN.test(value);
}

/** True only for one exact, publishable seed. */
export function isValidNativeClaudeAttachSeed(value: unknown): value is NativeClaudeAttachSeed {
  return copySeed(value) !== undefined;
}

/** Lexical location of one launch's seed (diagnostics and tests only). */
export function nativeClaudeAttachSeedPath(stateRoot: string, launchId: string): string | undefined {
  if (typeof stateRoot !== "string" || stateRoot === "" || !isAbsolute(stateRoot)) return undefined;
  if (!isNativeClaudeAttachLaunchId(launchId)) return undefined;
  return join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${launchId}.seed.json`);
}

/** Lexical location of one launch's route (diagnostics and tests only). */
export function nativeClaudeAttachRoutePath(stateRoot: string, launchId: string): string | undefined {
  if (typeof stateRoot !== "string" || stateRoot === "" || !isAbsolute(stateRoot)) return undefined;
  if (!isNativeClaudeAttachLaunchId(launchId)) return undefined;
  return join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${launchId}.json`);
}

/**
 * Exact-tuple comparison for an attach takeover: true only when the route names
 * this caller's exact workspace, roster slot, and current provider UUID. The
 * logical {@link NativeClaudeAttachRoute.ownerConversationId} is deliberately
 * not a match key, so a retained owner never widens what an attach may claim.
 * The helper is pure — no IO, no search, no fallback to a partial match, and no
 * inference from any subset of the tuple.
 */
export function isNativeClaudeAttachRouteForTarget(
  route: NativeClaudeAttachRoute,
  target: NativeClaudeAttachRouteTarget,
): boolean {
  const exactRoute = copyRoute(route);
  const exactTarget = copyTarget(target);
  if (exactRoute === undefined || exactTarget === undefined) return false;
  return exactRoute.workspace === exactTarget.workspace
    && exactRoute.slotId === exactTarget.slotId
    && exactRoute.providerConversationId === exactTarget.providerConversationId;
}

/**
 * True only when a route was published for exactly this launch: its embedded
 * reference matches the seed and its secret digest matches this seed's secret. A
 * route at the right path that was not published from this seed is refused.
 */
export function isNativeClaudeAttachRouteForSeed(
  route: NativeClaudeAttachRoute,
  seed: NativeClaudeAttachSeed,
): boolean {
  const exactSeed = copySeed(seed);
  if (exactSeed === undefined || copyRoute(route) === undefined) return false;
  return route.launchId === exactSeed.launchId
    && hexEqual(route.launchSecretSha256, sha256Hex(exactSeed.secret));
}

/**
 * Create the immutable seed for a NEW launch: the launch reference and secret
 * are generated here and nowhere else, and the seed is committed with an atomic
 * no-overwrite hard link, so an existing entry is never replaced and this call
 * never adopts it. The seed is a plain value too: the caller must keep it (or
 * reread it by the exact reference), because no export rewrites or reissues it.
 */
export async function createNativeClaudeAttachSeed(
  stateRoot: string,
  hooks: NativeClaudeAttachPublicationHooks = {},
): Promise<NativeClaudeAttachSeedCreateResult> {
  if (nativeClaudeAttachProtectionSupport() === "unverifiable") {
    return { status: "refused", reason: "unsupported-platform" };
  }
  const rootIdentity = verifiedDirectoryIdentity(stateRoot);
  if (rootIdentity === undefined) return { status: "refused", reason: "invalid-state-root" };
  if (!sameDirectoryNow(stateRoot, rootIdentity)) return { status: "refused", reason: "unsafe-path" };
  const directory = join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
  try {
    mkdirSync(directory, { mode: Number(PRIVATE_DIRECTORY_MODE) });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") return { status: "failed", reason: "publication-failed" };
  }
  const directoryIdentity = verifiedDirectoryIdentity(directory);
  if (directoryIdentity === undefined) return { status: "refused", reason: "unsafe-path" };
  const inOriginalDirectories = (): boolean => sameDirectoryNow(stateRoot, rootIdentity)
    && sameDirectoryNow(directory, directoryIdentity);
  const seed: NativeClaudeAttachSeed = {
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    launchId: randomBytes(NATIVE_CLAUDE_ATTACH_LAUNCH_ID_BYTES).toString("hex"),
    secret: randomBytes(NATIVE_CLAUDE_ATTACH_SECRET_BYTES).toString("hex"),
    createdAt: new Date().toISOString(),
  };
  const body = seedDocumentText(seed);
  if (Buffer.byteLength(body, "utf8") > MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES) {
    return { status: "refused", reason: "oversized" };
  }
  const path = nativeClaudeAttachSeedPath(stateRoot, seed.launchId);
  if (path === undefined) return { status: "refused", reason: "invalid-launch-id" };
  const staged = await stage(body, path, inOriginalDirectories, hooks);
  if (staged === undefined) return { status: "refused", reason: "unsafe-path" };
  if (staged === "failed") return { status: "failed", reason: "publication-failed" };
  try {
    // Atomic no-overwrite commit: `link` fails with EEXIST when an entry already
    // occupies the reference, so an unknown or foreign seed is never replaced
    // and this publisher never adopts it.
    if (!inOriginalDirectories() || !sameFileAtCommit(staged.path, staged.stamp)) {
      staged.remove();
      return { status: "refused", reason: "unsafe-path" };
    }
    try {
      linkSync(staged.path, path);
    } catch (error) {
      staged.remove();
      return errorCode(error) === "EEXIST"
        ? { status: "refused", reason: "seed-exists" }
        : { status: "failed", reason: "publication-failed" };
    }
    // The published seed must keep a single link: the staging name is this call's
    // own file, and a seed still reachable under two names is refused by every
    // reader, so it is never reported as a usable rendezvous.
    if (!staged.discard() || !inOriginalDirectories()) {
      return { status: "failed", reason: "publication-failed" };
    }
    const uid = effectiveUid();
    const published = lstatSync(path, { bigint: true });
    if (uid === undefined || !privateFileAuthority(published, uid)
      || published.dev !== staged.stamp.dev || published.ino !== staged.stamp.ino
      || published.size !== staged.stamp.size || published.mtimeNs !== staged.stamp.mtimeNs) {
      return { status: "failed", reason: "publication-failed" };
    }
  } catch {
    staged.remove();
    return { status: "failed", reason: "publication-failed" };
  }
  await syncVerifiedDirectory(directory, directoryIdentity);
  return { status: "created", seed };
}

/**
 * Read the exact launch's durable seed without modifying anything. Only the
 * validated reference selects the path, the document's embedded reference must
 * equal that path's reference, and nothing is listed or searched.
 */
export async function readNativeClaudeAttachSeed(
  stateRoot: string,
  launchId: string,
  hooks: NativeClaudeAttachReadHooks = {},
): Promise<NativeClaudeAttachSeedReadResult> {
  if (nativeClaudeAttachProtectionSupport() === "unverifiable") {
    return { status: "unavailable", reason: "unsupported-platform" };
  }
  if (!isNativeClaudeAttachLaunchId(launchId)) return { status: "unavailable", reason: "invalid-launch-id" };
  const rootIdentity = verifiedDirectoryIdentity(stateRoot);
  if (rootIdentity === undefined) return { status: "unavailable", reason: "invalid-state-root" };
  const path = nativeClaudeAttachSeedPath(stateRoot, launchId);
  if (path === undefined) return { status: "unavailable", reason: "invalid-launch-id" };
  // The seed's own directory is pinned here so it can be re-verified after the
  // read: the lower-level reader awaits the descriptor close AFTER its last
  // pathname and directory check, so a loosening that lands during that await is
  // otherwise never observed.
  const directory = dirname(path);
  const directoryIdentity = verifiedDirectoryIdentity(directory);
  if (directoryIdentity === undefined) {
    // The same early distinction the route read makes, BEFORE the seed is opened:
    // a store directory that genuinely does not exist under an unchanged state
    // root is ordinary absence; a directory that exists but cannot be verified is
    // refused, and an entry that becomes private and loses that protection during
    // the read is never opened and never returned.
    return sameDirectoryNow(stateRoot, rootIdentity) && sameFileAtCommit(directory, null)
      ? { status: "absent" }
      : { status: "unavailable", reason: "unsafe-path" };
  }
  const existing = await readSeedState(path, launchId, hooks);
  // Neither a value nor absence is reported from a root that stopped being the
  // verified one while the read was in progress.
  if (!sameDirectoryNow(stateRoot, rootIdentity)) return { status: "unavailable", reason: "changed-while-reading" };
  // The pinned store directory must still be exactly that directory after the
  // awaited descriptor close, on every path that could report a value.
  if (!sameDirectoryNow(directory, directoryIdentity)) {
    return { status: "unavailable", reason: "changed-while-reading" };
  }
  if (existing.status === "absent") return { status: "absent" };
  if (existing.status === "unavailable") return { status: "unavailable", reason: existing.reason };
  // And the entry itself is confirmed one final time, after that awaited close:
  // a seed rewritten meanwhile is never reported as loaded.
  if (!sameFileAtCommit(path, existing.value.identity)) {
    return { status: "unavailable", reason: "changed-while-reading" };
  }
  return { status: "loaded", seed: existing.value.seed };
}

/**
 * The relay-side reader, and the only way an inherited reference is used.
 *
 * `seedPath` is the exact seed file the launch configuration inherited. Its base
 * name supplies the launch reference, and the path must be exactly the seed path
 * derived from its own grandparent directory as the state root: a pair copied
 * outside the named store directory is refused without being opened. The read is
 * then the single seed-bound read of {@link readNativeClaudeAttachRouteForLaunch},
 * which verifies the route against that exact durable seed and rechecks both
 * exact file stamps before returning anything. Anything else — missing seed,
 * missing or stale route, foreign or mismatched seed, replaced or unprotected
 * entry, malformed document — is `undefined`: no reason, no content, no throw,
 * and nothing outside these two exact paths is touched.
 */
export async function readNativeClaudeAttachRoute(
  seedPath: string,
  hooks: NativeClaudeAttachReadHooks = {},
): Promise<NativeClaudeAttachRoute | undefined> {
  if (nativeClaudeAttachProtectionSupport() === "unverifiable") return undefined;
  const expectedLaunchId = launchIdFromName(seedPath, SEED_BASENAME_PATTERN);
  if (expectedLaunchId === undefined) return undefined;
  // The inherited reference must be the store's own seed path, derived only from
  // that reference: no other spelling or location resolves anything.
  const stateRoot = dirname(dirname(seedPath));
  if (nativeClaudeAttachSeedPath(stateRoot, expectedLaunchId) !== seedPath) return undefined;
  const result = await readNativeClaudeAttachRouteForLaunch(stateRoot, expectedLaunchId, hooks);
  return result.status === "loaded" ? result.route : undefined;
}

/**
 * Read the exact launch's route as a typed result, distinguishing genuine
 * absence from every refusal. The path comes only from the validated reference.
 * This is the store's ONE seed-bound read, and both host and relay reads verify
 * the route against the exact durable seed: a route is returned only when the
 * seed and route are both still the verified entries at the final check and the
 * route is bound to that seed. A genuinely missing route is `absent`; a route
 * without its authority is a refusal, never an absence.
 */
export async function readNativeClaudeAttachRouteForLaunch(
  stateRoot: string,
  launchId: string,
  hooks: NativeClaudeAttachReadHooks = {},
): Promise<NativeClaudeAttachRouteReadResult> {
  if (nativeClaudeAttachProtectionSupport() === "unverifiable") {
    return { status: "unavailable", reason: "unsupported-platform" };
  }
  if (!isNativeClaudeAttachLaunchId(launchId)) return { status: "unavailable", reason: "invalid-launch-id" };
  const rootIdentity = verifiedDirectoryIdentity(stateRoot);
  if (rootIdentity === undefined) return { status: "unavailable", reason: "invalid-state-root" };
  const path = nativeClaudeAttachRoutePath(stateRoot, launchId);
  const seedPath = nativeClaudeAttachSeedPath(stateRoot, launchId);
  if (path === undefined || seedPath === undefined) return { status: "unavailable", reason: "invalid-launch-id" };
  const directory = dirname(path);
  const directoryIdentity = verifiedDirectoryIdentity(directory);
  if (directoryIdentity === undefined) {
    // The store directory genuinely does not exist under a still-verified state
    // root: that is ordinary absence, not a refusal.
    return sameDirectoryNow(stateRoot, rootIdentity) && sameFileAtCommit(directory, null)
      ? { status: "absent" }
      : { status: "unavailable", reason: "unsafe-path" };
  }
  const originalDirectories = (): boolean => sameDirectoryNow(stateRoot, rootIdentity)
    && sameDirectoryNow(directory, directoryIdentity);
  // The seed is read first and its stamp is held: a route is only ever returned
  // together with the exact authority it was published from.
  const seed = await readSeedState(seedPath, launchId, hooks);
  if (!originalDirectories()) return { status: "unavailable", reason: "changed-while-reading" };
  if (seed.status === "unavailable") return seed;
  if (seed.status === "absent") {
    return sameFileAtCommit(path, null)
      ? { status: "absent" }
      : { status: "unavailable", reason: "seed-absent" };
  }
  const existing = await readRouteState(path, launchId, hooks);
  if (!originalDirectories() || !sameFileAtCommit(seedPath, seed.value.identity)
    || (existing.status === "loaded" && !sameFileAtCommit(path, existing.value.identity))) {
    return { status: "unavailable", reason: "changed-while-reading" };
  }
  if (existing.status !== "loaded") return existing;
  return isNativeClaudeAttachRouteForSeed(existing.value.route, seed.value.seed)
    ? { status: "loaded", route: existing.value.route }
    : { status: "unavailable", reason: "launch-mismatch" };
}

/**
 * Publish (or republish after a host rearm) the exact launch's route.
 *
 * The seed and the route input are validated and copied synchronously at call
 * time, so later caller mutation cannot change what is saved. Authority comes
 * only from the caller's own exact launch: the durable seed at the derived path
 * must be exactly this seed both before staging and again at commit, and an
 * existing route is replaceable only when it is bound to that same seed. There
 * is no lookup by workspace, slot, or conversation id. Saves for one route file
 * are serialized within this process in invocation order; the caller owns
 * cross-process exclusivity through host ownership of the state root.
 */
export function writeNativeClaudeAttachRoute(
  stateRoot: string,
  seed: NativeClaudeAttachSeed,
  input: NativeClaudeAttachRouteInput,
  hooks: NativeClaudeAttachPublicationHooks = {},
): Promise<NativeClaudeAttachRouteWriteResult> {
  if (nativeClaudeAttachProtectionSupport() === "unverifiable") {
    return Promise.resolve({ status: "refused", reason: "unsupported-platform" });
  }
  const exactSeed = copySeed(seed);
  if (exactSeed === undefined) return Promise.resolve({ status: "refused", reason: "invalid-seed" });
  const route = copyRoute(input);
  if (route === undefined) return Promise.resolve({ status: "refused", reason: "invalid-route" });
  const key = nativeClaudeAttachRoutePath(stateRoot, exactSeed.launchId) ?? "";
  const previous = writeTails.get(key) ?? Promise.resolve();
  const operation = previous.then(() => writeSerialized(stateRoot, exactSeed, route, hooks))
    .catch((): NativeClaudeAttachRouteWriteResult => ({ status: "failed", reason: "publication-failed" }));
  const tail = operation.then(() => undefined);
  writeTails.set(key, tail);
  return operation.finally(() => {
    if (writeTails.get(key) === tail) writeTails.delete(key);
  });
}

const writeTails = new Map<string, Promise<void>>();
const writeStaging = promisify(writeFile);
const syncStaging = promisify(fsync);
const closeStaging = promisify(close);

async function writeSerialized(
  stateRoot: string,
  seed: NativeClaudeAttachSeed,
  route: NativeClaudeAttachRouteInput,
  hooks: NativeClaudeAttachPublicationHooks,
): Promise<NativeClaudeAttachRouteWriteResult> {
  const rootIdentity = verifiedDirectoryIdentity(stateRoot);
  if (rootIdentity === undefined) return { status: "refused", reason: "invalid-state-root" };
  const path = nativeClaudeAttachRoutePath(stateRoot, seed.launchId);
  const seedPath = nativeClaudeAttachSeedPath(stateRoot, seed.launchId);
  if (path === undefined || seedPath === undefined) return { status: "refused", reason: "invalid-launch-id" };
  // Every path mutation (mkdir, exclusive create, unlink, rename) runs
  // synchronously right after a synchronous check that both directories are
  // still the verified ones, so no await can separate check and mutation.
  if (!sameDirectoryNow(stateRoot, rootIdentity)) return { status: "refused", reason: "unsafe-path" };
  const directory = join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
  try {
    mkdirSync(directory, { mode: Number(PRIVATE_DIRECTORY_MODE) });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") return { status: "failed", reason: "publication-failed" };
  }
  const directoryIdentity = verifiedDirectoryIdentity(directory);
  if (directoryIdentity === undefined) return { status: "refused", reason: "unsafe-path" };
  const inOriginalDirectories = (): boolean => sameDirectoryNow(stateRoot, rootIdentity)
    && sameDirectoryNow(directory, directoryIdentity);
  // The durable seed is the publishing authority: it must exist and be exactly
  // this seed, so a route is never published from unproved input.
  const durableSeed = await readSeedState(seedPath, seed.launchId, {});
  if (durableSeed.status === "absent") return { status: "refused", reason: "seed-absent" };
  if (durableSeed.status !== "loaded") return { status: "refused", reason: durableSeed.reason };
  if (!sameSeed(durableSeed.value.seed, seed)) return { status: "refused", reason: "seed-mismatch" };
  const existing = await readRouteState(path, seed.launchId, {});
  if (existing.status === "unavailable") return { status: "refused", reason: existing.reason };
  // A committed route is replaceable only by the same launch authority.
  const secretDigest = sha256Hex(seed.secret);
  if (existing.status === "loaded" && existing.value.route.launchSecretSha256 !== secretDigest) {
    return { status: "refused", reason: "launch-mismatch" };
  }
  const prior = existing.status === "loaded" ? existing.value.route.revision : 0;
  if (prior >= Number.MAX_SAFE_INTEGER) return { status: "refused", reason: "unsupported-version" };
  const revision = prior + 1;
  let body: string;
  try {
    body = routeDocumentText(revision, seed.launchId, secretDigest, route, new Date().toISOString());
  } catch {
    return { status: "refused", reason: "malformed" };
  }
  if (Buffer.byteLength(body, "utf8") > MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES) {
    return { status: "refused", reason: "oversized" };
  }
  const staged = await stage(body, path, inOriginalDirectories, hooks);
  if (staged === undefined) return { status: "refused", reason: "unsafe-path" };
  if (staged === "failed") return { status: "failed", reason: "publication-failed" };
  try {
    if (!inOriginalDirectories()) {
      staged.remove();
      return { status: "refused", reason: "unsafe-path" };
    }
    const seedStamp = await sameEntry(seedPath, durableSeed.value);
    const targetStamp = existing.status === "absent" ? null : await sameEntry(path, existing.value);
    // No await from here to the rename: the entries the comparisons examined
    // must still be exactly what every one of these paths names right now, and
    // the staging entry must still be the inode this call created.
    if (seedStamp === undefined || targetStamp === undefined
      || !inOriginalDirectories()
      || !sameFileAtCommit(staged.path, staged.stamp)
      || !sameFileAtCommit(seedPath, seedStamp)
      || !sameFileAtCommit(path, targetStamp)) {
      staged.remove();
      return { status: "refused", reason: "unsafe-path" };
    }
    renameSync(staged.path, path);
  } catch {
    staged.remove();
    return { status: "failed", reason: "publication-failed" };
  }
  await syncVerifiedDirectory(directory, directoryIdentity);
  return { status: "published", revision };
}

/**
 * Create this call's private staging entry next to `path` and write `body` into
 * it through the descriptor. Returns the staging entry with a `remove()` that
 * unlinks only a file still positively identified as this call's own inside the
 * verified directory, `undefined` when a check refused, or `"failed"` when the
 * write itself failed.
 */
async function stage(
  body: string,
  path: string,
  inOriginalDirectories: () => boolean,
  hooks: NativeClaudeAttachPublicationHooks,
): Promise<Staged | "failed" | undefined> {
  const temporary = `${path}.tmp.${randomUUID()}`;
  let stamp: FileStamp | undefined;
  const unlinkOwn = (exact: boolean): boolean => {
    if (stamp === undefined || !inOriginalDirectories()) return false;
    try {
      const stats = lstatSync(temporary, { bigint: true });
      if (!stats.isFile() || stats.isSymbolicLink()) return false;
      // A refused publication must leave a replacement untouched, so it compares
      // the full stamps. A committed publication has already proven the inode is
      // its own (the commit succeeded on it), so dropping this call's extra link
      // only needs the object identity — the link count changes the ctime.
      if (exact ? !sameStamp(stats, stamp) : (stats.dev !== stamp.dev || stats.ino !== stamp.ino)) return false;
      unlinkSync(temporary);
      return true;
    } catch {
      // Unverifiable or already gone: this call cannot prove it removed anything.
      return false;
    }
  };
  const remove = (): void => {
    // Synchronous: remove only an entry that still positively identifies as this
    // call's own staging file — the same inode AND the same stamps — inside the
    // ORIGINAL verified directories. A byte-identical replacement, or a different
    // private directory now occupying the path, is left untouched.
    unlinkOwn(true);
  };
  let file: number | undefined;
  try {
    await hooks.beforeStaging?.();
    if (!inOriginalDirectories()) return undefined;
    file = openSync(temporary, "wx", Number(PRIVATE_FILE_MODE));
    try {
      // The identity is recorded from the exclusive-create descriptor itself, so
      // every later check is pinned to the inode this call actually created.
      stamp = fileStamp(fstatSync(file, { bigint: true }));
      // The mode is set through the descriptor, so no umask can widen it and no
      // pathname swap can receive the correction.
      fchmodSync(file, Number(PRIVATE_FILE_MODE));
      // Written and synced through the descriptor, never the pathname.
      await writeStaging(file, body, "utf8");
      await syncStaging(file);
    } finally {
      const opened = file;
      file = undefined;
      try {
        // The settled stamp, still taken from that same descriptor. A partially
        // written file or a failed sync has already changed this call's own inode,
        // so the stamp is refreshed even on the failure paths: cleanup can then
        // remove the file this call owns without adopting a replacement.
        stamp = fileStamp(fstatSync(opened, { bigint: true }));
      } catch {
        // An unusable descriptor proves nothing; cleanup then leaves the entry.
      } finally {
        await closeStaging(opened);
      }
    }
    await hooks.beforeCommit?.(temporary);
    const verified = stamp !== undefined && inOriginalDirectories()
      ? await sameStaging(temporary, stamp, body)
      : undefined;
    if (verified === undefined) {
      remove();
      return undefined;
    }
    return { path: temporary, stamp: verified, remove, discard: () => unlinkOwn(false) };
  } catch {
    if (file !== undefined) await closeStaging(file).catch(() => undefined);
    remove();
    return "failed";
  }
}

interface Staged {
  readonly path: string;
  /** The verified stamp of this call's own staging inode, held through commit. */
  readonly stamp: FileStamp;
  /** Refusal cleanup: drop the staging name only while it is still this file. */
  remove(): void;
  /**
   * Success cleanup: drop this call's link to an inode the commit already
   * published. Linking changes the ctime, so this compares object identity.
   * True only when this call proved it removed its own staging name.
   */
  discard(): boolean;
}

/**
 * Best-effort fsync of the directory this publication committed in. The pathname
 * is opened no-follow and non-blocking (a FIFO or symlink swapped in can neither
 * redirect nor stall it), and only a descriptor whose identity matches the
 * verified directory is synced. Every failure is swallowed: a directory-sync
 * problem can never turn a committed publication into a failure.
 */
async function syncVerifiedDirectory(path: string, expected: FileIdentity): Promise<void> {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)
      | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isDirectory() || stats.dev !== expected.dev || stats.ino !== expected.ino) return;
    await syncStaging(fd);
  } catch {
    // Best-effort by design.
  } finally {
    if (fd !== undefined) await closeStaging(fd).catch(() => undefined);
  }
}

/** Stamp of this call's staging inode when it still holds exactly `body`. */
async function sameStaging(temporary: string, created: FileStamp, body: string): Promise<FileStamp | undefined> {
  const read = await readPrivateFile(temporary, MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES, {});
  return read.status === "read" && sameStamp(read.identity, created)
    && read.bytes.equals(Buffer.from(body, "utf8"))
    ? read.identity : undefined;
}

/** The full stamp of one object, as recorded from its own descriptor or lookup. */
function fileStamp(stats: BigIntStats): FileStamp {
  return { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs };
}

/**
 * Same object AND same content stamps: inode numbers can be reused immediately
 * after an unlink, so a byte-identical replacement is only caught because its
 * modification and change times differ from the recorded ones.
 */
function sameStamp(left: FileStamp, right: FileStamp): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

/** Stamp of `path` when it still names the verified entry with the recorded bytes. */
async function sameEntry(path: string, previous: { identity: FileStamp; bytes: Buffer }): Promise<FileStamp | undefined> {
  const read = await readPrivateFile(path, MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES, {});
  // The ORIGINAL full stamp, not merely the inode number: an inode can be reused
  // immediately after an unlink, and the same name can be rewritten with identical
  // bytes, so only the content stamps prove this is the entry that was validated.
  return read.status === "read" && sameStamp(read.identity, previous.identity)
    && read.bytes.equals(previous.bytes)
    ? read.identity : undefined;
}

function sameDirectoryNow(path: string, expected: FileIdentity): boolean {
  const current = verifiedDirectoryIdentity(path);
  return current !== undefined && current.dev === expected.dev && current.ino === expected.ino;
}

function sameFileAtCommit(path: string, expected: FileStamp | null): boolean {
  try {
    const stats = lstatSync(path, { bigint: true });
    return expected !== null && stats.isFile() && !stats.isSymbolicLink() && sameStamp(stats, expected);
  } catch (error) {
    return expected === null && errorCode(error) === "ENOENT";
  }
}

/**
 * Positive owner-private evidence for a state directory: a real, non-symlink
 * directory this account owns with exactly mode `0700`, confirmed through a
 * no-follow, non-blocking descriptor whose identity, ownership, and mode match
 * the pathname lookup, and on macOS with a bare extended-ACL listing. Nothing is
 * ever repaired or modified here; a directory that cannot be proven private is
 * refused.
 */
function verifiedDirectoryIdentity(path: unknown): FileIdentity | undefined {
  if (typeof path !== "string" || path === "" || !isAbsolute(path)) return undefined;
  if (nativeClaudeAttachProtectionSupport() === "unverifiable") return undefined;
  const uid = effectiveUid();
  if (uid === undefined) return undefined;
  let named: BigIntStats;
  try {
    // A no-follow descriptor protects only the LAST component, so the supplied
    // spelling must already be canonical: an owner-private directory reached
    // through a symlinked ancestor is refused here, before any mkdir or leaf
    // lookup could create or read through that alias.
    if (realpathSync(path) !== path) return undefined;
    named = lstatSync(path, { bigint: true });
  } catch {
    return undefined;
  }
  if (!named.isDirectory() || named.isSymbolicLink() || named.uid !== uid || permissionBits(named.mode) !== PRIVATE_DIRECTORY_MODE) {
    return undefined;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)
      | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isDirectory() || opened.dev !== named.dev || opened.ino !== named.ino
      || opened.uid !== named.uid || permissionBits(opened.mode) !== permissionBits(named.mode)) return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The descriptor was only an identity fence.
      }
    }
  }
  return directoryAclIsBare(path, named) ? { dev: named.dev, ino: named.ino } : undefined;
}

/** The private-file authority every read and commit recheck depends on. */
function privateFileAuthority(stats: BigIntStats, uid: bigint): boolean {
  if (stats.isSymbolicLink() || !stats.isFile()) return false;
  // A hard link (nlink > 1) is refused: its bytes are reachable from another name.
  if (stats.nlink !== 1n) return false;
  if (stats.uid !== uid || permissionBits(stats.mode) !== PRIVATE_FILE_MODE) return false;
  return true;
}

/** The permission bits alone: `stats.mode` also carries the object type flags. */
function permissionBits(mode: bigint): bigint {
  return mode & 0o7777n;
}

function effectiveUid(): bigint | undefined {
  const uid = process.getuid?.();
  return typeof uid === "number" ? BigInt(uid) : undefined;
}

async function readSeedState(path: string, expectedLaunchId: string, hooks: NativeClaudeAttachReadHooks): Promise<SeedState> {
  // The selected file must be exactly this launch's seed entry, and the document
  // must carry that same reference.
  if (basename(path) !== `${expectedLaunchId}.seed.json`) return { status: "unavailable", reason: "unsafe-path" };
  const read = await readPrivateFile(path, MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES, hooks);
  if (read.status === "absent") return { status: "absent" };
  if (read.status === "unavailable") return { status: "unavailable", reason: read.reason };
  const seed = parseSeedText(read.text);
  if (seed === undefined) return { status: "unavailable", reason: "malformed" };
  // The document's own reference must be the reference this path names.
  if (seed.launchId !== expectedLaunchId) return { status: "unavailable", reason: "launch-mismatch" };
  return { status: "loaded", value: { seed, identity: read.identity, bytes: read.bytes } };
}

async function readRouteState(path: string, expectedLaunchId: string, hooks: NativeClaudeAttachReadHooks): Promise<RouteState> {
  if (basename(path) !== `${expectedLaunchId}.json`) return { status: "unavailable", reason: "unsafe-path" };
  const read = await readPrivateFile(path, MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES, hooks);
  if (read.status === "absent") return { status: "absent" };
  if (read.status === "unavailable") return { status: "unavailable", reason: read.reason };
  const parsed = parseRouteText(read.text);
  if (typeof parsed === "string") return { status: "unavailable", reason: parsed };
  if (parsed.launchId !== expectedLaunchId) return { status: "unavailable", reason: "launch-mismatch" };
  return { status: "loaded", value: { route: parsed, identity: read.identity, bytes: read.bytes } };
}

/**
 * Never-blocking bounded read of one existing private regular file.
 *
 * The containing directory is verified FIRST, so a symlinked or loosened store
 * directory can never be reported as an ordinary absence for a missing leaf. The
 * leaf is then checked before the open (opening a FIFO for read would block), the
 * selected path must be fully canonical so no symlinked component can name a
 * different file, and on macOS the entry's ACL listing must be bare. The open is
 * no-follow and non-blocking where supported and its descriptor must be the
 * inspected file. After the bounded read, the descriptor AND the pathname must
 * still name that same object with the same stamps inside the same verified
 * directory: a route atomically replaced during the read is
 * `changed-while-reading`, never the previous generation's record.
 */
async function readPrivateFile(path: string, maxBytes: number, hooks: NativeClaudeAttachReadHooks): Promise<PrivateRead> {
  if (typeof path !== "string" || path === "" || !isAbsolute(path)) {
    return { status: "unavailable", reason: "unsafe-path" };
  }
  if (nativeClaudeAttachProtectionSupport() === "unverifiable") {
    return { status: "unavailable", reason: "unsupported-platform" };
  }
  const uid = effectiveUid();
  if (uid === undefined) return { status: "unavailable", reason: "unsafe-path" };
  const directory = dirname(path);
  try {
    // A store directory that genuinely does not exist is ordinary absence. One
    // that exists but cannot be verified (symlinked, loosened, foreign) is
    // refused here, BEFORE the leaf is looked up, so it is never mistaken for
    // an ordinary miss for a missing leaf.
    await lstat(directory);
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { status: "absent" } : { status: "unavailable", reason: "unreadable" };
  }
  const directoryIdentity = verifiedDirectoryIdentity(directory);
  if (directoryIdentity === undefined) return { status: "unavailable", reason: "unsafe-path" };
  let pre: BigIntStats;
  try {
    pre = await lstat(path, { bigint: true });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return { status: "unavailable", reason: "unreadable" };
    // Ordinary absence requires that the verified directory is still the one that
    // was checked; a directory that vanished or was swapped underneath is a
    // mid-read change, never an ordinary miss.
    return sameDirectoryNow(directory, directoryIdentity)
      ? { status: "absent" } : { status: "unavailable", reason: "changed-while-reading" };
  }
  if (!privateFileAuthority(pre, uid)) return { status: "unavailable", reason: "unsafe-path" };
  if (pre.size > BigInt(maxBytes)) return { status: "unavailable", reason: "oversized" };
  try {
    // No symlinked component anywhere in the selected path may name a different file.
    if (await realpath(path) !== path) return { status: "unavailable", reason: "unsafe-path" };
  } catch {
    return { status: "unavailable", reason: "unreadable" };
  }
  if (!entryAclIsBare(path, pre)) return { status: "unavailable", reason: "unsafe-path" };
  let handle: FileHandle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return { status: "unavailable", reason: "unreadable" };
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!privateFileAuthority(opened, uid) || opened.dev !== pre.dev || opened.ino !== pre.ino
      // The ACL observation is keyed by this ctime: an ACL change between the
      // inspection and the open must not be accepted.
      || opened.ctimeNs !== pre.ctimeNs) {
      return { status: "unavailable", reason: "unsafe-path" };
    }
    if (opened.size > BigInt(maxBytes)) return { status: "unavailable", reason: "oversized" };
    await hooks.afterOpen?.(path);
    const size = Number(opened.size);
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== size) return { status: "unavailable", reason: "changed-while-reading" };
    await hooks.afterRead?.(path);
    // Post-read fences: the descriptor, the pathname, and the containing
    // directory must all still name exactly the object that was read.
    const after = await handle.stat({ bigint: true });
    if (!privateFileAuthority(after, uid) || after.dev !== opened.dev || after.ino !== opened.ino
      || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
      return { status: "unavailable", reason: "changed-while-reading" };
    }
    const named = await lstat(path, { bigint: true });
    if (!privateFileAuthority(named, uid) || named.dev !== opened.dev || named.ino !== opened.ino
      || named.size !== opened.size || named.mtimeNs !== opened.mtimeNs || named.ctimeNs !== opened.ctimeNs) {
      return { status: "unavailable", reason: "changed-while-reading" };
    }
    if (!sameDirectoryNow(directory, directoryIdentity)) {
      return { status: "unavailable", reason: "changed-while-reading" };
    }
    const bytes = Buffer.from(buffer.subarray(0, size));
    // Rechecks compare raw bytes. The decoder also keeps a leading BOM (which
    // the writer never emits), so a BOM-prefixed document parses as malformed
    // instead of silently decoding equal to the original.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return {
      status: "read", text, bytes,
      identity: { dev: opened.dev, ino: opened.ino, size: opened.size, mtimeNs: opened.mtimeNs, ctimeNs: opened.ctimeNs },
    };
  } catch (error) {
    return error instanceof TypeError ? { status: "unavailable", reason: "malformed" } : { status: "unavailable", reason: "unreadable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/* ------------------------------------------------------------------------- *
 * macOS extended-ACL evidence. Linux needs none: the exact mode's group bits
 * cap POSIX ACL effective rights. Both helpers mirror the repository's existing
 * state-directory policy (`scripts/session-host-state-directory.cjs`) and cache
 * a positive result by object identity, so steady-state reads do not re-spawn.
 * ------------------------------------------------------------------------- */

const ACL_TOOL_CANDIDATES: readonly string[] = Object.freeze(["/bin/ls", "/usr/bin/ls"]);
const ACL_TIMEOUT_MS = 5000;
const ACL_MAX_OUTPUT_BYTES = 64 * 1024;
const ACL_CACHE_LIMIT = 16;
const aclEvidence = new Map<string, boolean>();

function aclCacheRead(key: string): boolean | undefined {
  return aclEvidence.get(key);
}

function aclCacheWrite(key: string, bare: boolean): void {
  if (!bare) return;
  aclEvidence.set(key, true);
  while (aclEvidence.size > ACL_CACHE_LIMIT) {
    const oldest = aclEvidence.keys().next();
    if (oldest.done === true) break;
    aclEvidence.delete(oldest.value);
  }
}

function aclTool(): string | undefined {
  for (const candidate of ACL_TOOL_CANDIDATES) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next fixed location.
    }
  }
  return undefined;
}

/** Fixed single-target `ls -le` listing; nothing about the target is interpolated. */
function aclList(tool: string, target: string): { status: number | null; stdout: string } {
  const child = spawnSync(tool, ["-le", target], {
    encoding: "utf8",
    timeout: ACL_TIMEOUT_MS,
    maxBuffer: ACL_MAX_OUTPUT_BYTES,
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  return { status: child.status, stdout: typeof child.stdout === "string" ? child.stdout : "" };
}

function aclListingIsBare(target: string): boolean {
  const tool = aclTool();
  if (tool === undefined) return false;
  let listing: { status: number | null; stdout: string };
  try {
    listing = aclList(tool, target);
  } catch {
    return false;
  }
  if (listing.status !== 0) return false;
  const lines = listing.stdout.split("\n").filter((line) => line.trim().length > 0);
  // An ACL prints its entries on following lines; a bare object is one line only.
  if (lines.length !== 1) return false;
  const mode = (lines[0]!.trim().split(/\s+/u)[0] ?? "");
  // A literal regular-file mode: an escaped hyphen outside a character class is a
  // SyntaxError in a Unicode regular expression, never a match.
  return /^-[rwxsStT-]{9}@?$/u.test(mode);
}

function directoryAclIsBare(path: string, stats: BigIntStats): boolean {
  if (process.platform !== "darwin") return true;
  const key = `d|${path}|${stats.dev}:${stats.ino}:${stats.ctimeNs}`;
  const cached = aclCacheRead(key);
  if (cached !== undefined) return cached;
  const bare = darwinDirectoryHasNoAcl(path);
  aclCacheWrite(key, bare);
  return bare;
}

function entryAclIsBare(path: string, stats: BigIntStats): boolean {
  if (process.platform !== "darwin") return true;
  const key = `f|${path}|${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  const cached = aclCacheRead(key);
  if (cached !== undefined) return cached;
  const bare = aclListingIsBare(path);
  aclCacheWrite(key, bare);
  return bare;
}

let darwinAclHelper: ((target: string) => boolean) | null | undefined;

/**
 * Reuse the shared state-directory creator's macOS no-ACL policy verbatim. A
 * missing or malformed shared module means the platform's protection cannot be
 * verified, which fails closed.
 */
function darwinDirectoryHasNoAcl(path: string): boolean {
  if (darwinAclHelper === undefined) {
    let loaded: unknown;
    try {
      loaded = require(resolve(__dirname, "../../../scripts/session-host-state-directory.cjs"));
    } catch {
      loaded = undefined;
    }
    const internals = isRecord(loaded) ? loaded.stateDirectoryInternals : undefined;
    const candidate = isRecord(internals) ? internals.darwinHasNoAcl : undefined;
    darwinAclHelper = typeof candidate === "function"
      ? (target: string): boolean => (candidate as (target: string, probe?: object) => unknown)(target, {}) === true
      : null;
  }
  return darwinAclHelper?.(path) ?? false;
}

function parseSeedText(text: string): NativeClaudeAttachSeed | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !hasExactKeys(parsed, SEED_DOCUMENT_KEYS)) return undefined;
  if (parsed.format !== NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT) return undefined;
  const seed = copySeedDocument(parsed);
  // The same duplicate-member rule as the route: `JSON.parse` keeps only the last
  // of duplicate members, so a document could carry two spellings of `secret`
  // (plain or escaped-equivalent) and still yield one secret. The accepted text
  // must be byte-identical to this store's own encoding of the seed it parses as.
  if (seed === undefined || text !== seedDocumentText(seed)) return undefined;
  return seed;
}

/** The exact bytes this store writes for one seed document. */
function seedDocumentText(seed: NativeClaudeAttachSeed): string {
  return `${JSON.stringify(seedDocument(seed))}\n`;
}

function seedDocument(seed: NativeClaudeAttachSeed): Record<string, unknown> {
  return {
    format: NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT,
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    launchId: seed.launchId,
    secret: seed.secret,
    createdAt: seed.createdAt,
  };
}

/**
 * The one document shape this store writes and accepts: every value here is
 * already validated and detached, so the integrity digest is computed over a
 * rebuilt bounded record and no unvalidated nested input ever reaches the
 * canonical serializer.
 */
function routeDocument(
  revision: number,
  launchId: string,
  launchSecretSha256: string,
  route: NativeClaudeAttachRouteInput,
  updatedAt: string,
): Record<string, unknown> {
  const unsigned = routeUnsigned(revision, launchId, launchSecretSha256, route, updatedAt);
  return { ...unsigned, integritySha256: integrityOf(unsigned) };
}

/**
 * The exact bytes this store writes for one validated record. Readers compare
 * accepted text against this, so the writer and the reader cannot drift apart.
 */
function routeDocumentText(
  revision: number,
  launchId: string,
  launchSecretSha256: string,
  route: NativeClaudeAttachRouteInput,
  updatedAt: string,
): string {
  return `${JSON.stringify(routeDocument(revision, launchId, launchSecretSha256, route, updatedAt))}\n`;
}

function routeUnsigned(
  revision: number,
  launchId: string,
  launchSecretSha256: string,
  route: NativeClaudeAttachRouteInput,
  updatedAt: string,
): Record<string, unknown> {
  return {
    format: NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT,
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    revision,
    launchId,
    launchSecretSha256,
    workspace: route.workspace,
    slotId: route.slotId,
    providerConversationId: route.providerConversationId,
    ...(route.ownerConversationId === undefined ? {} : { ownerConversationId: route.ownerConversationId }),
    mcpBootstrap: route.mcpBootstrap,
    statusBootstrap: route.statusBootstrap,
    ...(route.reviewBootstrap === undefined ? {} : { reviewBootstrap: route.reviewBootstrap }),
    ...(route.transcriptPath === undefined ? {} : { transcriptPath: route.transcriptPath }),
    ...(route.inbox === undefined ? {} : { inbox: route.inbox }),
    updatedAt,
  };
}

/**
 * A parse refusal is one of the store's fixed reasons and never carries any of
 * the rejected content: `malformed` for anything unrecognizable,
 * `unsupported-version` for a well-formed marker at a version this store does
 * not read, and `integrity-mismatch` for a record that is structurally sound but
 * no longer matches its own digest.
 *
 * The complete bounded schema is validated BEFORE any canonical serialization:
 * the digest is computed over the record rebuilt from validated values, so a
 * deeply nested or oversized malformed field is refused without ever being
 * walked by the serializer.
 */
type ParseFailure = "malformed" | "unsupported-version" | "integrity-mismatch";

function parseRouteText(text: string): NativeClaudeAttachRoute | ParseFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "malformed";
  }
  if (!isRecord(parsed) || parsed.format !== NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT) return "malformed";
  if (parsed.version !== NATIVE_CLAUDE_ATTACH_ROUTE_VERSION) return "unsupported-version";
  if (!hasRouteKeys(parsed)) return "malformed";
  if (!Number.isSafeInteger(parsed.revision) || (parsed.revision as number) <= 0) return "malformed";
  if (typeof parsed.launchId !== "string" || !isNativeClaudeAttachLaunchId(parsed.launchId)) return "malformed";
  if (typeof parsed.launchSecretSha256 !== "string" || !SHA256_PATTERN.test(parsed.launchSecretSha256)) {
    return "malformed";
  }
  if (typeof parsed.updatedAt !== "string" || !isTimestamp(parsed.updatedAt)) return "malformed";
  if (typeof parsed.integritySha256 !== "string" || !SHA256_PATTERN.test(parsed.integritySha256)) return "malformed";
  const route = copyRoute(parsed);
  if (route === undefined) return "malformed";
  let digest: string;
  try {
    digest = integrityOf(routeUnsigned(parsed.revision as number, parsed.launchId, parsed.launchSecretSha256, route,
      parsed.updatedAt));
  } catch {
    return "malformed";
  }
  if (digest !== parsed.integritySha256) return "integrity-mismatch";
  // `JSON.parse` keeps only the LAST of duplicate members, so one document can
  // carry two spellings of a field — plain, escaped-equivalent (`"token"` and
  // `"\u0074oken"`), or nested inside a credential object such as a bootstrap's
  // `token` — and hand the reader a record that is not the document's own meaning.
  // This store is the only writer, so the accepted text must be byte-identical to
  // this store's own encoding of the record it parses as: duplicate or
  // escaped-equivalent members, reordering, nested credential duplicates, and
  // stray whitespace all fail closed as a parse refusal.
  if (text !== routeDocumentText(parsed.revision as number, parsed.launchId, parsed.launchSecretSha256, route,
    parsed.updatedAt)) {
    return "malformed";
  }
  return {
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    launchId: parsed.launchId,
    revision: parsed.revision as number,
    updatedAt: parsed.updatedAt,
    launchSecretSha256: parsed.launchSecretSha256,
    ...route,
    // Absence is exact identity, never a wildcard: a launch that supplied no
    // separate logical owner reads back with its own provider UUID here.
    ownerConversationId: route.ownerConversationId ?? route.providerConversationId,
  };
}

function launchIdFromName(path: string, pattern: RegExp): string | undefined {
  if (typeof path !== "string") return undefined;
  const name = basename(path);
  return pattern.test(name) ? name.slice(0, LAUNCH_ID_HEX_CHARS) : undefined;
}

/**
 * Validate and detach one route value in a single pass. Every bootstrap goes
 * through its own exact protocol validator, so the stored copy is exactly what
 * the corresponding relay accepts. Beyond the protocol rules, this store
 * requires a hosted-Claude route: every bootstrap must be a `claude`
 * registration, and all present bootstraps must name one broker endpoint and one
 * host generation, so a published route can never mix generations or hand a
 * Codex registration to a Claude attach. The optional fields stay absent unless
 * this launch proved them; neither is ever guessed or defaulted.
 */
function copyRoute(input: unknown): NativeClaudeAttachRouteInput | undefined {
  const target = copyTarget(input);
  if (target === undefined || !isRecord(input)) return undefined;
  const mcpBootstrap = parseNativeMcpBootstrap(input.mcpBootstrap);
  const statusBootstrap = parseNativeHookBootstrap(input.statusBootstrap);
  if (mcpBootstrap === undefined || statusBootstrap === undefined) return undefined;
  if (mcpBootstrap.backend !== "claude" || statusBootstrap.backend !== "claude") return undefined;
  if (mcpBootstrap.generation !== statusBootstrap.generation
    || mcpBootstrap.socketPath !== statusBootstrap.socketPath) return undefined;
  let reviewBootstrap: NativeReviewBootstrap | undefined;
  if (input.reviewBootstrap !== undefined) {
    reviewBootstrap = parseNativeReviewBootstrap(input.reviewBootstrap);
    if (reviewBootstrap === undefined) return undefined;
    if (reviewBootstrap.backend !== "claude"
      || reviewBootstrap.generation !== statusBootstrap.generation
      || reviewBootstrap.socketPath !== statusBootstrap.socketPath) return undefined;
  }
  const ownerConversationId = input.ownerConversationId;
  if (ownerConversationId !== undefined && !isNativeConversationId(ownerConversationId)) return undefined;
  const transcriptPath = copyTranscriptPath(input.transcriptPath, target.providerConversationId);
  if (input.transcriptPath !== undefined && transcriptPath === undefined) return undefined;
  const inbox = copyInbox(input.inbox, target.providerConversationId);
  if (input.inbox !== undefined && inbox === undefined) return undefined;
  return {
    ...target,
    ...(ownerConversationId === undefined ? {} : { ownerConversationId }),
    mcpBootstrap,
    statusBootstrap,
    ...(reviewBootstrap === undefined ? {} : { reviewBootstrap }),
    ...(transcriptPath === undefined ? {} : { transcriptPath }),
    ...(inbox === undefined ? {} : { inbox }),
  };
}

/**
 * Validate and detach the exact tuple part of a route: a canonical absolute
 * workspace, a bounded control-free roster slot key, and the exact
 * provider-issued conversation UUID. Every part is required; no subset ever
 * matches, and nothing here resolves or searches by these values.
 */
function copyTarget(input: unknown): NativeClaudeAttachRouteTarget | undefined {
  if (!isRecord(input)) return undefined;
  const workspace = input.workspace;
  const slotId = input.slotId;
  const providerConversationId = input.providerConversationId;
  if (!isValidRosterWorkspace(workspace) || !isAbsolute(workspace) || resolve(workspace) !== workspace) {
    return undefined;
  }
  if (typeof slotId !== "string" || slotId.length === 0 || slotId.length > MAX_SLOT_ID_CHARS) return undefined;
  if (/[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]/.test(slotId)) return undefined;
  if (!isNativeConversationId(providerConversationId)) return undefined;
  return { workspace, slotId, providerConversationId };
}

/**
 * Accept only the provider's own transcript file for exactly this conversation:
 * an absolute canonical control-free path no longer than the native path bound,
 * whose base name is exactly `<providerConversationId>.jsonl`. No other
 * transcript, directory, or relative spelling is stored, and nothing is opened.
 */
function copyTranscriptPath(value: unknown, providerConversationId: string): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (Buffer.byteLength(value, "utf8") > MAX_TRANSCRIPT_PATH_BYTES) return undefined;
  if (/[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]/.test(value)) return undefined;
  if (!isAbsolute(value) || resolve(value) !== value) return undefined;
  if (basename(value) !== `${providerConversationId}${TRANSCRIPT_SUFFIX}`) return undefined;
  return value;
}

/**
 * Accept only a complete, exactly-shaped Claude inbox triple: the existing
 * inbox socket-path and hook-token validators, plus a `sessionId` that is this
 * route's own `providerConversationId`. A half pair, an extra field, or an
 * announcement from any other conversation is refused rather than re-labelled,
 * and nothing about the refusal is reported.
 */
function copyInbox(value: unknown, providerConversationId: string): NativeClaudeAttachInbox | undefined {
  if (!isRecord(value) || !hasExactKeys(value, INBOX_KEYS)) return undefined;
  const { sessionId, socketPath, hookToken } = value;
  if (sessionId !== providerConversationId) return undefined;
  if (!isValidClaudeInboxSocketPath(socketPath) || !isValidClaudeInboxHookToken(hookToken)) return undefined;
  return { sessionId, socketPath, hookToken };
}

/** Read each seed field exactly once, validate, and return a detached copy. */
function copySeed(value: unknown): NativeClaudeAttachSeed | undefined {
  if (!isRecord(value) || !hasExactKeys(value, SEED_KEYS)) return undefined;
  return seedFields(value);
}

/** The persisted seed carries the shared format marker in addition to its fields. */
function copySeedDocument(value: Record<string, unknown>): NativeClaudeAttachSeed | undefined {
  return seedFields(value);
}

function seedFields(value: Record<string, unknown>): NativeClaudeAttachSeed | undefined {
  if (value.version !== NATIVE_CLAUDE_ATTACH_ROUTE_VERSION) return undefined;
  const { launchId, secret, createdAt } = value;
  if (!isNativeClaudeAttachLaunchId(launchId) || !isNativeClaudeAttachSecret(secret)) return undefined;
  if (typeof createdAt !== "string" || !isTimestamp(createdAt)) return undefined;
  return { version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, launchId, secret, createdAt };
}

function sameSeed(a: NativeClaudeAttachSeed, b: NativeClaudeAttachSeed): boolean {
  return a.launchId === b.launchId && a.createdAt === b.createdAt && hexEqual(a.secret, b.secret);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(`${SEED_DOMAIN}\n${value}`).digest("hex");
}

function integrityOf(unsigned: unknown): string {
  return createHash("sha256").update(canonicalStableJson(unsigned)).digest("hex");
}

/** Equal-length lowercase-hex comparison without a content-dependent early exit. */
function hexEqual(left: string, right: string): boolean {
  if (!SHA256_PATTERN.test(left) || !SHA256_PATTERN.test(right)) return left === right;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function isTimestamp(value: string): boolean {
  return value.length > 0 && value.length <= MAX_TIMESTAMP_CHARS && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Every core route key present, no unknown key, and at most the known optional keys. */
function hasRouteKeys(value: Record<string, unknown>): boolean {
  const own = Object.keys(value);
  if (own.length < ROUTE_CORE_KEYS.length) return false;
  if (!own.every((key) => ROUTE_CORE_KEYS.includes(key) || ROUTE_OPTIONAL_KEYS.includes(key))) return false;
  return ROUTE_CORE_KEYS.every((key) => Object.hasOwn(value, key));
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  const allowed = [...keys].sort();
  return own.length === allowed.length && own.every((key, index) => key === allowed[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined;
}
