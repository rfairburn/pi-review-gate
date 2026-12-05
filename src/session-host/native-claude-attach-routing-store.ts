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
import type { PeerStatePermissionPolicy } from "./network/peer-state-permission-policy";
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
import {
  isValidWindowsClaudeDaemonInboxEndpoint,
  isValidWindowsClaudeDaemonInboxHookToken,
} from "./native-windows-claude-daemon-inbox-announcement";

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
 *   Windows is accepted ONLY when the caller explicitly opts in by supplying the
 *   repository's platform permission policy
 *   ({@link NativeClaudeAttachStorageOptions.windowsPermissions}); without it —
 *   the production default, since no host, launcher, or relay passes it yet —
 *   Windows is refused with `unsupported-platform` exactly as before. Every other
 *   platform is refused outright, and nothing is written on a refusal. The
 *   Windows rules are listed separately below; mode bits prove nothing there and
 *   are never consulted.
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
 * Windows storage (#912 foundation; explicit opt-in only, see above). Every
 * proof is the existing reviewed Windows primitive, never mode bits or a repair:
 * - Path spelling: the state root and every derived path must be a canonical
 *   local drive path in the exact spelling Node and the DACL helper resolve alike
 *   (`isCanonicalLocalNativeMcpPath`), and equal to its own native canonical
 *   resolution, so an 8.3 alias, a case variant, or a junctioned or symlinked
 *   component never names the store.
 * - A separately protected state root is required: the whole chain from the
 *   drive root down must pass the reviewed ancestry walk
 *   (`proveWindowsNativeMcpAncestry`: each higher component replacement-protected,
 *   the state root itself owner-controlled), and the state root must itself be a
 *   private directory (`assertPrivateDirectory`: this account as owner, a
 *   protected DACL granting only this account and the justified OS-privileged
 *   SIDs, no reparse point). A broad parent such as a stock `Temp` that lets
 *   another principal replace an entry refuses the state root, which is never
 *   repaired, re-ACL'd, or re-owned.
 * - The store directory, when absent, is created by the shared exclusive
 *   state-directory creator, whose `CreateDirectoryW` installs the protected
 *   private DACL at creation (no later pathname re-ACL); an existing one must
 *   already prove private and is never repaired.
 * - The ancestry proof is not only an entry check: every post-await safety
 *   fence (before staging, before commit, before cleanup, and before a read
 *   reports anything) re-runs the same walk, so an ancestor that loses
 *   replacement protection mid-call refuses the call.
 * - Each staging entry is created exclusively, then protected while still empty
 *   (`protectCreatedFile`, which re-proves the private parent first), and the
 *   protected object must still be this call's own descriptor's object, empty,
 *   before any secret byte is written through that descriptor.
 * - Every read requires a non-reparse, single-link regular file proven private
 *   (`assertPrivateFile`) whose pathname and opened handle name the same object.
 * - Identity is bound with the reviewed path-versus-handle rule
 *   (`readSourceRootIdentity`): an NTFS path stat may omit the volume serial
 *   (`dev` 0) that an opened handle reports, so the handle identity must be
 *   complete, the file index must agree, a non-zero path volume must agree, and
 *   a path volume of zero is accepted only when a second, independently opened
 *   handle names exactly the same volume and file index. No identity is ever
 *   coerced to match. Path stamps are compared only with path stamps and handle
 *   stamps only with handle stamps.
 * - A positive DACL proof is reused only within one call and only for the exact
 *   object and change time it was taken for (an NTFS security-descriptor change
 *   advances the change time), so a DACL edit between calls is always observed.
 * - A Windows route never carries the POSIX Claude inbox announcement: that
 *   endpoint rule is POSIX-shaped. It may instead carry the separate Windows
 *   daemon inbox family ({@link NativeClaudeAttachWindowsDaemonInbox}, member
 *   `windowsDaemonInbox`): the exact candidate a root `SessionStart` previously
 *   announced for THIS provider UUID, under the established closed Windows
 *   endpoint, token, and session grammars, stored with exactly the custody of
 *   every other route field (the same private leaf, DACL, handle-identity,
 *   integrity, and byte-identical encoding proofs). Only a Windows-opted-in
 *   call writes or reads it; a POSIX write refuses it and a POSIX read refuses
 *   a document carrying it, so POSIX documents are byte-for-byte unchanged. A
 *   republish never inherits a stored candidate. The only way one is carried
 *   across a rearm is the store operation
 *   {@link rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox}, which takes
 *   it solely from the exact protected prior route this very publication
 *   replaces — read under the destination seed's own authority, bound to that
 *   seed's secret, for the same workspace, slot, and provider UUID — and whose
 *   existing commit fence refuses if that route changed after it was read. A
 *   candidate is therefore never transferred between launches, never taken
 *   from a caller's older snapshot, and withheld after any provider UUID change. The bounded relay projection
 *   ({@link nativeClaudeAttachRouteFromVerifiedWindowsBytes}) validates it as
 *   part of the strict document and never returns it.
 * Trust boundary, stated honestly: as for the policy itself, LocalSystem,
 * administrators, and processes already running as this account are trusted,
 * and NTFS has no pathname-free create-in-directory primitive here, so the
 * ancestry proof (no untrusted principal can replace a component) is what makes
 * the identity fences meaningful. A stored Windows route is storage only: it is
 * not evidence that a running Windows Claude job (whose background successor can
 * be a separate native daemon process outside any held custody) is bridged,
 * managed, or entitled to any callback, and nothing here authorizes one. A
 * stored Windows daemon inbox candidate is likewise only a previously
 * authenticated candidate: never a process, peer, callback, send-capability,
 * or readiness proof, and no process id or ownership claim is persisted.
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
 * Windows host activation, callback issuance or entitlement, or sender
 * capability; and any use of the optional transcript path, inbox, or Windows
 * daemon inbox candidate beyond storing and returning them validated.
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
/** The separate Windows daemon inbox family's exact keys (never the POSIX `socketPath`). */
const WINDOWS_DAEMON_INBOX_KEYS: readonly string[] = Object.freeze(["endpoint", "hookToken", "sessionId"]);
/** Canonical lowercase 8-4-4-4-12 spelling the Windows daemon announcement accepts. */
const CANONICAL_LOWER_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Every route document key this store reads and writes, required and optional. */
const ROUTE_CORE_KEYS: readonly string[] = Object.freeze([
  "format", "integritySha256", "launchId", "launchSecretSha256", "mcpBootstrap", "providerConversationId",
  "revision", "slotId", "statusBootstrap", "updatedAt", "version", "workspace",
]);
/**
 * The optional keys every lane reads. The Windows daemon inbox key is NOT here:
 * it is admitted only by the Windows lane ({@link ROUTE_WINDOWS_OPTIONAL_KEYS}),
 * so a POSIX read refuses it exactly as it refuses any unknown member.
 */
const ROUTE_OPTIONAL_KEYS: readonly string[] = Object.freeze(["inbox", "ownerConversationId", "reviewBootstrap", "transcriptPath"]);
const WINDOWS_DAEMON_INBOX_KEY = "windowsDaemonInbox";
const ROUTE_WINDOWS_OPTIONAL_KEYS: readonly string[] = Object.freeze([...ROUTE_OPTIONAL_KEYS, WINDOWS_DAEMON_INBOX_KEY]);

/** Which document family a parse admits: the unchanged POSIX one, or the Windows one. */
type RouteLane = "posix" | "windows";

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
 * One launch's previously authenticated native Windows Claude daemon inbox
 * rendezvous (#911/#912), a SEPARATE field and trust family from the POSIX
 * {@link NativeClaudeAttachInbox}: a distinct member name, distinct keys, and the
 * established closed Windows grammars of the daemon announcement lane
 * (`native-windows-claude-daemon-inbox-announcement`) — the exact
 * `\\.\pipe\LOCAL\<one segment>` endpoint, unchanged and unrepaired; the opaque
 * bounded hook token; and a canonical lowercase `sessionId` that must be
 * exactly the route's `providerConversationId`, so a candidate announced for an
 * earlier conversation is refused instead of being re-labelled after a UUID
 * change. Only a Windows-opted-in call may write or read it; the POSIX socket
 * rules never apply to it, and it never satisfies them.
 *
 * What it is NOT: a stored candidate is only what an earlier root
 * `SessionStart` positively announced and the host authenticated at that time.
 * It is not evidence of a running process, a peer, a callback entitlement, a
 * send capability, or readiness. A sender must still re-prove the endpoint's
 * peer (kernel-mapped image, same process and incarnation, same-handle LOCAL
 * peer) at its own write edge; this store persists no sender capability, no
 * process id, and no ownership claim. `hookToken` is secret: it is never part
 * of any reason, error, or log line, and the bounded Windows relay projection
 * ({@link nativeClaudeAttachRouteFromVerifiedWindowsBytes}) validates but never
 * returns it.
 */
export interface NativeClaudeAttachWindowsDaemonInbox {
  readonly sessionId: string;
  /** The exact announced `\\.\pipe\LOCAL\<segment>` address, never repaired. */
  readonly endpoint: string;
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
  /**
   * Windows storage only: present only when the host supplied the exact
   * previously authenticated daemon inbox candidate for THIS provider UUID.
   * Never present together with {@link NativeClaudeAttachRoute.inbox}.
   */
  readonly windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox;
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
  /**
   * Windows storage only, and only for a FRESH candidate the host has just
   * authenticated from a root `SessionStart` announcement for this provider
   * UUID. Never copy a stored candidate here: a republish never inherits one
   * (omit it and the new route carries none), and a stored candidate is carried
   * across a rearm only by
   * {@link rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox}, which
   * takes it from the exact protected route it replaces.
   */
  readonly windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox;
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
  /**
   * Nothing was published: the inputs or the existing state refused the save.
   * `publication-fenced` comes only from
   * {@link writeNativeClaudeAttachRouteWithPublicationFence}, when the caller's
   * fence refused (or threw) at one of its storage edges.
   */
  | {
    readonly status: "refused";
    readonly reason: NativeClaudeAttachUnavailableReason | "invalid-route" | "publication-fenced";
  }
  /** Publication did not commit; the previous committed route is intact. */
  | { readonly status: "failed"; readonly reason: "publication-failed" };

/**
 * A caller's synchronous publication fence: it may only answer, never change
 * what is saved. Only an own `true` lets the next storage mutation go ahead.
 * Anything else (`false`, another value, or a throw) refuses the publication
 * with `publication-fenced`, and nothing the fence threw reaches the result.
 */
export type NativeClaudeAttachPublicationFence = () => boolean;

/**
 * The outcome of {@link rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox}.
 * A publication additionally reports, as a fixed non-secret marker, whether the
 * exact prior route's candidate was preserved; no candidate value is reported.
 */
export type NativeClaudeAttachRouteRearmResult =
  | { readonly status: "published"; readonly revision: number; readonly windowsDaemonInbox: "preserved" | "absent" }
  | Exclude<NativeClaudeAttachRouteWriteResult, { readonly status: "published" }>;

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
  /**
   * Diagnostic only: called synchronously, once, with the fixed label of the
   * store step that stopped a route publication that did not publish. It runs
   * only after the result is decided and every own-staging cleanup has run, so
   * it never sits between a check and the mutation it guards; what it throws is
   * ignored, and it cannot change the result. It is honored only as an own data
   * property: an accessor or an inherited value is never read or called.
   * Carries no path, id, or content.
   */
  readonly onRefused?: (step: NativeClaudeAttachPublicationStep) => void;
}

/**
 * The fixed, path-free label of the route-publication step that stopped a
 * publication (see {@link NativeClaudeAttachPublicationHooks.onRefused}):
 * state-root and launch checks, fence edges (`*-fence` a guard refusal,
 * `*-moved` its callback-free recheck), the store directory, the seed and
 * route reads, the route document, each staging step, the staging read-back,
 * each commit-time revalidation and identity comparison, and the rename. A
 * read-back that ran also names how it failed (see {@link PublicationReadbackFailure});
 * a bare read-back label means the read itself did not complete.
 */
export type NativeClaudeAttachPublicationStep =
  | `${PublicationReadbackPhase}:${PublicationReadbackFailure}`
  | "queued" | "state-root" | "launch-id" | "state-root-moved" | "entry-fence" | "entry-moved"
  | "store-directory" | "seed-read" | "route-read" | "route-document"
  | "before-staging-hook" | "staging-directories" | "staging-create-fence" | "staging-create-moved" | "staging-create"
  | "staging-protection" | "staging-private-proof" | "staging-write-fence" | "staging-write-moved" | "staging-write"
  | "before-commit-hook" | "staging-readback-directories" | "staging-readback"
  | "commit-directories" | "commit-seed-revalidation" | "commit-target-revalidation" | "commit-recheck-directories"
  | "commit-staging-identity" | "commit-seed-identity" | "commit-target-identity"
  | "commit-fence" | "commit-moved" | "commit-rename";

/** The three publication read-backs that compare a file with what was verified. */
type PublicationReadbackPhase = "staging-readback" | "commit-seed-revalidation" | "commit-target-revalidation";

/**
 * How a read-back failed, by fixed label only (never a path, stamp, or byte):
 * the entry was absent, the private reader refused it (with the reader's own
 * reason), its full stamp differed from the verified one, or its bytes did.
 */
type PublicationReadbackFailure = "absent" | "stamp" | "bytes" | `reader-${NativeClaudeAttachUnavailableReason}`;

/** Mutable step record of one serialized publication; plain assignments only, no callbacks. */
interface PublicationTrace {
  step: NativeClaudeAttachPublicationStep;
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
 * Explicit storage opt-ins. Production callers pass nothing today, which keeps
 * every platform outside Linux and macOS refused.
 */
export interface NativeClaudeAttachStorageOptions {
  /**
   * The Windows opt-in: the repository's platform permission policy
   * (`createPeerStatePermissionPolicy({ platform: "win32" })`, the trusted DACL
   * helper) whose proofs establish owner-private storage on Windows. Absent, a
   * Windows host answers `unsupported-platform` from every entry point and
   * writes nothing. Ignored on Linux and macOS, whose proofs never consult it.
   * Supplying it opts this one call into storage only; it activates no host,
   * relay, launcher, inbox, or callback behavior.
   */
  readonly windowsPermissions?: PeerStatePermissionPolicy;
}

/**
 * Whether this platform's owner-private protection can be positively verified
 * here. Linux and macOS always: on Linux the exact mode's group bits cap POSIX
 * ACL effective rights, and on macOS an extended-ACL listing must come back bare.
 * Windows only with the explicit {@link NativeClaudeAttachStorageOptions.windowsPermissions}
 * opt-in, whose DACL proofs replace the mode rules; without it Windows is
 * refused rather than assumed — every entry point answers `unsupported-platform`
 * and writes nothing. Every other platform is refused.
 */
export type NativeClaudeAttachProtectionSupport = "verifiable" | "unverifiable";

export function nativeClaudeAttachProtectionSupport(
  platform: NodeJS.Platform = process.platform,
  storage: NativeClaudeAttachStorageOptions = {},
): NativeClaudeAttachProtectionSupport {
  if (platform === "linux" || platform === "darwin") return "verifiable";
  return platform === "win32" && isPermissionPolicy(storage?.windowsPermissions) ? "verifiable" : "unverifiable";
}

/** Protected storage does not prove exact creation ownership or a safe delete window. */
export function nativeClaudeAttachWindowsPreSpawnRollbackSupport(): {
  readonly status: "refused";
  readonly reason: "unsupported-platform" | "rollback-proof-unavailable";
} {
  return { status: "refused", reason: process.platform === "win32" ? "rollback-proof-unavailable" : "unsupported-platform" };
}

/** Structural check of a supplied policy: every method this store calls must exist. */
function isPermissionPolicy(value: unknown): value is PeerStatePermissionPolicy {
  if (!isRecord(value)) return false;
  return typeof value.assertOwnerControlledDirectory === "function"
    && typeof value.assertPrivateDirectory === "function"
    && typeof value.assertPrivateFile === "function"
    && typeof value.protectCreatedDirectory === "function"
    && typeof value.protectCreatedFile === "function";
}

/**
 * The storage backend for one call: `undefined` selects the unchanged POSIX
 * rules, a {@link WindowsAttachStorage} the Windows rules, and `"unsupported"`
 * refuses before anything is touched.
 */
type StorageBackend = WindowsAttachStorage | undefined;

function selectBackend(storage: NativeClaudeAttachStorageOptions | undefined): StorageBackend | "unsupported" {
  if (process.platform === "linux" || process.platform === "darwin") return undefined;
  const policy = isRecord(storage) ? storage.windowsPermissions : undefined;
  if (process.platform === "win32" && isPermissionPolicy(policy)) return new WindowsAttachStorage(policy);
  return "unsupported";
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
  storage: NativeClaudeAttachStorageOptions = {},
): Promise<NativeClaudeAttachSeedCreateResult> {
  const win = selectBackend(storage);
  if (win === "unsupported") return { status: "refused", reason: "unsupported-platform" };
  const rootIdentity = verifiedStateRootIdentity(stateRoot, win);
  if (rootIdentity === undefined) return { status: "refused", reason: "invalid-state-root" };
  if (!sameDirectoryNow(stateRoot, rootIdentity, win)) return { status: "refused", reason: "unsafe-path" };
  const directory = join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
  const made = makeStoreDirectory(directory, win);
  if (made !== "ok") return made === "failed" ? { status: "failed", reason: "publication-failed" } : { status: "refused", reason: "unsafe-path" };
  const directoryIdentity = verifiedDirectoryIdentity(directory, win);
  if (directoryIdentity === undefined) return { status: "refused", reason: "unsafe-path" };
  const inOriginalDirectories = (): boolean => sameDirectoryNow(stateRoot, rootIdentity, win)
    && sameDirectoryNow(directory, directoryIdentity, win);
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
  // Seed creation passes no publication fence, so `stage` never answers "fenced" here.
  const staged = await stage(body, path, inOriginalDirectories, hooks, win);
  if (staged === undefined || staged === "fenced") return { status: "refused", reason: "unsafe-path" };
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
    const uid = win === undefined ? effectiveUid() : undefined;
    const published = lstatSync(path, { bigint: true });
    // On Windows the staged stamp is a path stamp (see `descriptorStamp`), so
    // this path stat is compared like with like.
    if ((win === undefined ? uid === undefined || !privateFileAuthority(published, uid) : !windowsFileAuthority(published))
      || published.dev !== staged.stamp.dev || published.ino !== staged.stamp.ino
      || published.size !== staged.stamp.size || published.mtimeNs !== staged.stamp.mtimeNs) {
      return { status: "failed", reason: "publication-failed" };
    }
  } catch {
    staged.remove();
    return { status: "failed", reason: "publication-failed" };
  }
  await syncVerifiedDirectory(directory, directoryIdentity);
  if (win !== undefined) {
    // Linking and dropping the staging name legitimately moved the change time,
    // so the staging proof says nothing about the final name's DACL. Prove the
    // final name independently through the bounded private reader (its own
    // DACL proof, identity binding, and directory fences), match it to the
    // staged object and bytes, and recheck after the reader's awaited close. A
    // refusal leaves the published name exactly as it is and returns no seed.
    const confirmed = await readPrivateFile(path, MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES, {}, win);
    if (confirmed.status !== "read"
      || confirmed.identity.dev !== staged.stamp.dev || confirmed.identity.ino !== staged.stamp.ino
      || !confirmed.bytes.equals(Buffer.from(body, "utf8"))
      || !inOriginalDirectories() || !sameFileAtCommit(path, confirmed.identity)) {
      return { status: "failed", reason: "publication-failed" };
    }
  }
  return { status: "created", seed };
}

/**
 * Create the store directory when absent. POSIX: the unchanged `mkdir(0700)`.
 * Windows: the repository's shared exclusive creator
 * (`scripts/session-host-state-directory.cjs`), whose `CreateDirectoryW` installs
 * the protected private DACL and this account as owner AT creation, so no
 * pathname-based DACL write ever follows and no replacement that appears after
 * the create can be re-ACL'd into looking private. An occupied name is never
 * touched; on both platforms the caller then proves whatever the name holds
 * before using it. A Windows creation the creator cannot verify is refused and
 * left exactly as created.
 */
function makeStoreDirectory(directory: string, win: StorageBackend): "ok" | "failed" | "refused" {
  if (win !== undefined) return win.createPrivateDirectory(directory);
  try {
    mkdirSync(directory, { mode: Number(PRIVATE_DIRECTORY_MODE) });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") return "failed";
  }
  return "ok";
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
  storage: NativeClaudeAttachStorageOptions = {},
): Promise<NativeClaudeAttachSeedReadResult> {
  const win = selectBackend(storage);
  if (win === "unsupported") return { status: "unavailable", reason: "unsupported-platform" };
  if (!isNativeClaudeAttachLaunchId(launchId)) return { status: "unavailable", reason: "invalid-launch-id" };
  const rootIdentity = verifiedStateRootIdentity(stateRoot, win);
  if (rootIdentity === undefined) return { status: "unavailable", reason: "invalid-state-root" };
  const path = nativeClaudeAttachSeedPath(stateRoot, launchId);
  if (path === undefined) return { status: "unavailable", reason: "invalid-launch-id" };
  // The seed's own directory is pinned here so it can be re-verified after the
  // read: the lower-level reader awaits the descriptor close AFTER its last
  // pathname and directory check, so a loosening that lands during that await is
  // otherwise never observed.
  const directory = dirname(path);
  const directoryIdentity = verifiedDirectoryIdentity(directory, win);
  if (directoryIdentity === undefined) {
    // The same early distinction the route read makes, BEFORE the seed is opened:
    // a store directory that genuinely does not exist under an unchanged state
    // root is ordinary absence; a directory that exists but cannot be verified is
    // refused, and an entry that becomes private and loses that protection during
    // the read is never opened and never returned.
    return sameDirectoryNow(stateRoot, rootIdentity, win) && sameFileAtCommit(directory, null)
      ? { status: "absent" }
      : { status: "unavailable", reason: "unsafe-path" };
  }
  const existing = await readSeedState(path, launchId, hooks, win);
  // Neither a value nor absence is reported from a root that stopped being the
  // verified one while the read was in progress.
  if (!sameDirectoryNow(stateRoot, rootIdentity, win)) return { status: "unavailable", reason: "changed-while-reading" };
  // The pinned store directory must still be exactly that directory after the
  // awaited descriptor close, on every path that could report a value.
  if (!sameDirectoryNow(directory, directoryIdentity, win)) {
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
 * and nothing outside these two exact paths is touched. A loaded Windows route's
 * daemon inbox candidate is validated with the document but withheld from the
 * returned relay projection.
 */
export async function readNativeClaudeAttachRoute(
  seedPath: string,
  hooks: NativeClaudeAttachReadHooks = {},
  storage: NativeClaudeAttachStorageOptions = {},
): Promise<NativeClaudeAttachRoute | undefined> {
  if (selectBackend(storage) === "unsupported") return undefined;
  const expectedLaunchId = launchIdFromName(seedPath, SEED_BASENAME_PATTERN);
  if (expectedLaunchId === undefined) return undefined;
  // The inherited reference must be the store's own seed path, derived only from
  // that reference: no other spelling or location resolves anything.
  const stateRoot = dirname(dirname(seedPath));
  if (nativeClaudeAttachSeedPath(stateRoot, expectedLaunchId) !== seedPath) return undefined;
  const result = await readNativeClaudeAttachRouteForLaunch(stateRoot, expectedLaunchId, hooks, storage);
  if (result.status !== "loaded") return undefined;
  // The inherited relay projection never carries the private Windows daemon
  // inbox candidate (only Windows routes can hold one, so POSIX results are
  // unchanged); the host reads it through the typed launch read.
  const { windowsDaemonInbox: _withheld, ...projection } = result.route;
  return projection;
}

/**
 * The store's own document validators for ONE pair of seed and route bytes the
 * caller has already read under a separate storage proof (#912: the bounded
 * Windows relay reader reads both through held native handles and proves their
 * protection itself). Pure: no IO. The rules are exactly the seed-bound read's:
 * bounded sizes, fatal UTF-8 with any BOM kept (so it is malformed), the seed
 * and route documents byte-identical to this store's own encoding, both
 * naming `launchId`, a route carrying no POSIX inbox (the Windows shape), and
 * the route bound to that seed's secret. Anything else is `undefined`, with no
 * reason and no content.
 *
 * A stored Windows daemon inbox candidate is part of the strict document: it
 * must pass its own closed grammar, belong to the route's provider UUID, and
 * be covered by the integrity digest and the byte-identical encoding check, so
 * a tampered or malformed candidate refuses the whole route. It is then left
 * OUT of the returned projection: this validator serves inherited child
 * relays, which never read, carry, or log the daemon inbox.
 */
export function nativeClaudeAttachRouteFromVerifiedWindowsBytes(
  launchId: string,
  seedBytes: Uint8Array,
  routeBytes: Uint8Array,
): NativeClaudeAttachRoute | undefined {
  if (!isNativeClaudeAttachLaunchId(launchId)) return undefined;
  if (!(seedBytes instanceof Uint8Array) || !(routeBytes instanceof Uint8Array)) return undefined;
  if (seedBytes.length > MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES || routeBytes.length > MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES) {
    return undefined;
  }
  let seedText: string;
  let routeText: string;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    seedText = decoder.decode(seedBytes);
    routeText = decoder.decode(routeBytes);
  } catch {
    return undefined;
  }
  const seed = parseSeedText(seedText);
  if (seed === undefined || seed.launchId !== launchId) return undefined;
  const route = parseRouteText(routeText, "windows");
  if (typeof route === "string" || route.inbox !== undefined || route.launchId !== launchId) return undefined;
  if (!isNativeClaudeAttachRouteForSeed(route, seed)) return undefined;
  // The relay projection: everything the store validated except the private
  // daemon inbox candidate, which stays with route custody and the host.
  const { windowsDaemonInbox: _withheld, ...projection } = route;
  return projection;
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
  storage: NativeClaudeAttachStorageOptions = {},
): Promise<NativeClaudeAttachRouteReadResult> {
  const win = selectBackend(storage);
  if (win === "unsupported") return { status: "unavailable", reason: "unsupported-platform" };
  if (!isNativeClaudeAttachLaunchId(launchId)) return { status: "unavailable", reason: "invalid-launch-id" };
  const rootIdentity = verifiedStateRootIdentity(stateRoot, win);
  if (rootIdentity === undefined) return { status: "unavailable", reason: "invalid-state-root" };
  const path = nativeClaudeAttachRoutePath(stateRoot, launchId);
  const seedPath = nativeClaudeAttachSeedPath(stateRoot, launchId);
  if (path === undefined || seedPath === undefined) return { status: "unavailable", reason: "invalid-launch-id" };
  const directory = dirname(path);
  const directoryIdentity = verifiedDirectoryIdentity(directory, win);
  if (directoryIdentity === undefined) {
    // The store directory genuinely does not exist under a still-verified state
    // root: that is ordinary absence, not a refusal.
    return sameDirectoryNow(stateRoot, rootIdentity, win) && sameFileAtCommit(directory, null)
      ? { status: "absent" }
      : { status: "unavailable", reason: "unsafe-path" };
  }
  const originalDirectories = (): boolean => sameDirectoryNow(stateRoot, rootIdentity, win)
    && sameDirectoryNow(directory, directoryIdentity, win);
  // The seed is read first and its stamp is held: a route is only ever returned
  // together with the exact authority it was published from.
  const seed = await readSeedState(seedPath, launchId, hooks, win);
  if (!originalDirectories()) return { status: "unavailable", reason: "changed-while-reading" };
  if (seed.status === "unavailable") return seed;
  if (seed.status === "absent") {
    return sameFileAtCommit(path, null)
      ? { status: "absent" }
      : { status: "unavailable", reason: "seed-absent" };
  }
  const existing = await readRouteState(path, launchId, hooks, win);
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
 * Publish (or republish after a host rearm) the exact launch's route. A Windows
 * daemon inbox candidate in `input` must be a fresh host-authenticated
 * announcement; to carry a stored one across a rearm use
 * {@link rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox}.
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
  storage: NativeClaudeAttachStorageOptions = {},
): Promise<NativeClaudeAttachRouteWriteResult> {
  const win = selectBackend(storage);
  if (win === "unsupported") {
    return Promise.resolve({ status: "refused", reason: "unsupported-platform" });
  }
  return writeRouteFor(stateRoot, seed, input, hooks, win, undefined);
}

/**
 * Windows storage only: {@link writeNativeClaudeAttachRoute} for a marked
 * launch's INITIAL route write, with that launch's publication guard
 * evaluated INSIDE this store's serialized write, so its verdict is current at
 * each storage mutation rather than only when the call was made.
 *
 * The guard is not a caller-chosen callback: `guard` is honored only when the
 * marked launcher registered exactly that fence for exactly this state root,
 * seed object, and route input object (`claimInitialWindowsRouteFence` in
 * `native-cli-launch`). The store claims that registration once, at call
 * time; any other value (an unregistered callable, a reused or already claimed
 * fence, or a mismatched write) is refused WITHOUT being invoked.
 *
 * Every rule of `writeNativeClaudeAttachRoute` still applies unchanged (exact
 * seed, launch binding, directory identities, private staging, commit-time
 * identity fences). In addition the guard runs, synchronously and with no
 * await before the mutation it guards, at four storage edges:
 *
 * 1. once this write's turn in the per-route queue has come, after the state
 *    root checks, immediately before the store directory is created;
 * 2. after the asynchronous seed and route reads (and the `beforeStaging`
 *    hook), immediately before the staging entry is exclusively created;
 * 3. after the staging entry's Windows DACL protection and private-file proof
 *    (the permission helpers), immediately before the credential-bearing
 *    route body is written into it;
 * 4. after the asynchronous staging write, staging verification, and
 *    commit-time identity checks (and the `beforeCommit` hook), immediately
 *    before the atomic rename.
 *
 * The guard's own code (and any permission helper it reaches) could change
 * what the store already checked, so its `true` is never the last word: right
 * after it, and still before the mutation, the store re-proves WITHOUT running
 * any policy, hook, or caller code that each verified directory is still the
 * exact object (pathname plus handle identity) and that every component the
 * last Windows permission fence accepted for it (each ancestor, the state
 * root, and the directory itself) still carries exactly the protection stamp
 * that fence proved (a DACL edit advances the change time), and that each file
 * the edge depends on (the staging entry, the seed, the target or its absence)
 * still has exactly its recorded stamp. A changed identity or protection stamp
 * refuses with `unsafe-path` and never touches a replacement.
 *
 * A refusal at (1) or (2) mutates nothing of this publication. A refusal at (3)
 * closes the descriptor before any body byte is written and compares cleanup
 * only against the stamp recorded before the guard ran. A refusal at (3) or
 * (4) leaves any prior committed route intact and removes only this call's own
 * staging entry, with the existing exact-stamp cleanup (an entry that no
 * longer positively identifies as its own, or that sits in a directory that
 * no longer proves private, is left untouched). Neither the seed
 * nor a previously committed route is ever removed here. A guard refusal
 * answers `{ status: "refused", reason: "publication-fenced" }`.
 *
 * The guard is a refuse-only verdict. Its checks are sequential per storage
 * edge, not one jointly held fence: a verdict it reached earlier in the same
 * evaluation can be invalidated by later synchronous code, and nothing here
 * holds it past the mutation it guards. An unclaimable guard, and every
 * non-Windows backend, refuses before anything is touched or invoked.
 */
export function writeNativeClaudeAttachRouteWithPublicationFence(
  stateRoot: string,
  seed: NativeClaudeAttachSeed,
  input: NativeClaudeAttachRouteInput,
  guard: NativeClaudeAttachPublicationFence,
  hooks: NativeClaudeAttachPublicationHooks = {},
  storage: NativeClaudeAttachStorageOptions = {},
): Promise<NativeClaudeAttachRouteWriteResult> {
  const win = selectBackend(storage);
  if (win === "unsupported" || win === undefined) {
    return Promise.resolve({ status: "refused", reason: "unsupported-platform" });
  }
  // Claimed once from the marked launcher's private registration for exactly this
  // write (looked up lazily, so ordinary store calls never load the launcher).
  let held: NativeClaudeAttachPublicationFence | undefined;
  try {
    const launcher = require("./native-cli-launch") as typeof import("./native-cli-launch");
    held = launcher.claimInitialWindowsRouteFence(guard, stateRoot, seed, input);
  } catch {
    return Promise.resolve({ status: "refused", reason: "publication-fenced" });
  }
  if (held === undefined) return Promise.resolve({ status: "refused", reason: "publication-fenced" });
  const claimed = held;
  const allows = (): boolean => {
    try {
      return Reflect.apply(claimed, undefined, []) === true;
    } catch {
      return false;
    }
  };
  return writeRouteFor(stateRoot, seed, input, hooks, win, allows);
}

/** The shared validation and enqueue of one ordinary (or fenced) route publication. */
function writeRouteFor(
  stateRoot: string,
  seed: NativeClaudeAttachSeed,
  input: NativeClaudeAttachRouteInput,
  hooks: NativeClaudeAttachPublicationHooks,
  win: StorageBackend,
  fence: (() => boolean) | undefined,
): Promise<NativeClaudeAttachRouteWriteResult> {
  const exactSeed = copySeed(seed);
  if (exactSeed === undefined) return Promise.resolve({ status: "refused", reason: "invalid-seed" });
  const route = copyRoute(input);
  if (route === undefined) return Promise.resolve({ status: "refused", reason: "invalid-route" });
  // The inbox endpoint rule is POSIX-shaped; Windows callback credential
  // persistence is a separate concern, so a Windows route never carries one.
  if (win !== undefined && route.inbox !== undefined) return Promise.resolve({ status: "refused", reason: "invalid-route" });
  // The Windows daemon inbox is a separate Windows-only family: POSIX storage
  // keeps its exact shape and never persists it.
  if (win === undefined && route.windowsDaemonInbox !== undefined) {
    return Promise.resolve({ status: "refused", reason: "invalid-route" });
  }
  return enqueueWrite(stateRoot, exactSeed, route, hooks, win, false, fence).then((result): NativeClaudeAttachRouteWriteResult =>
    (result.status === "published" ? { status: "published", revision: result.revision } : result));
}

/**
 * Republish the exact launch's route for a host rearm (Windows storage only),
 * preserving the previously authenticated Windows daemon inbox candidate ONLY
 * from the exact protected prior route this publication replaces.
 *
 * Everything `writeNativeClaudeAttachRoute` proves still holds: the durable seed
 * must be exactly `seed`, the prior route is read through the Windows private
 * reader and must be bound to that seed's secret and launch, and the commit
 * fence requires that the prior route still be exactly the validated object and
 * bytes immediately before the atomic rename. The candidate is taken from that
 * same validated prior route — never from the caller — and only when the prior
 * route names exactly `input`'s workspace, roster slot, and provider UUID and
 * the candidate was announced for that UUID. Otherwise the new route carries no
 * candidate (`windowsDaemonInbox: "absent"`): another launch's candidate, a
 * candidate replaced after the caller's own read, or the previous
 * conversation's candidate after a provider UUID change is never published. A
 * prior route that changes between that read and the commit refuses the
 * publication. `input` must not carry a candidate itself: a fresh
 * host-authenticated announcement goes through
 * {@link writeNativeClaudeAttachRoute}, never through preservation.
 *
 * POSIX storage has no Windows daemon inbox lane, so every non-Windows call —
 * and a Windows call without the explicit opt-in — is `unsupported-platform`
 * and writes nothing. The preserved candidate remains only a previously
 * authenticated candidate: never a process, peer, callback, or readiness proof.
 */
export function rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(
  stateRoot: string,
  seed: NativeClaudeAttachSeed,
  input: NativeClaudeAttachRouteInput,
  hooks: NativeClaudeAttachPublicationHooks = {},
  storage: NativeClaudeAttachStorageOptions = {},
): Promise<NativeClaudeAttachRouteRearmResult> {
  const win = selectBackend(storage);
  if (win === "unsupported" || win === undefined) {
    return Promise.resolve({ status: "refused", reason: "unsupported-platform" });
  }
  const exactSeed = copySeed(seed);
  if (exactSeed === undefined) return Promise.resolve({ status: "refused", reason: "invalid-seed" });
  const route = copyRoute(input);
  if (route === undefined || route.inbox !== undefined || route.windowsDaemonInbox !== undefined) {
    return Promise.resolve({ status: "refused", reason: "invalid-route" });
  }
  return enqueueWrite(stateRoot, exactSeed, route, hooks, win, true, undefined).then((result): NativeClaudeAttachRouteRearmResult =>
    (result.status === "published"
      ? { status: "published", revision: result.revision, windowsDaemonInbox: result.preserved ? "preserved" : "absent" }
      : result));
}

type SerializedWriteResult =
  | { readonly status: "published"; readonly revision: number; readonly preserved: boolean }
  | Exclude<NativeClaudeAttachRouteWriteResult, { readonly status: "published" }>;

/** Saves for one route file are serialized within this process in invocation order. */
function enqueueWrite(
  stateRoot: string,
  seed: NativeClaudeAttachSeed,
  route: NativeClaudeAttachRouteInput,
  hooks: NativeClaudeAttachPublicationHooks,
  win: StorageBackend,
  preserveWindowsDaemonInbox: boolean,
  fence: (() => boolean) | undefined,
): Promise<SerializedWriteResult> {
  const key = nativeClaudeAttachRoutePath(stateRoot, seed.launchId) ?? "";
  const previous = writeTails.get(key) ?? Promise.resolve();
  // A fence is evaluated only inside `writeSerialized`, i.e. once this write's
  // turn has come: never while an earlier write for the same route still runs.
  const trace: PublicationTrace = { step: "queued" };
  const settled = previous.then(() => writeSerialized(stateRoot, seed, route, hooks, win, preserveWindowsDaemonInbox, fence, trace))
    .catch((): SerializedWriteResult => ({ status: "failed", reason: "publication-failed" }));
  // The queue tail is the only observer of the settled result. It is registered
  // before the caller's chain below, so the optional test-only diagnostic runs
  // before the caller sees the result, without adding a settlement step and
  // without being able to change the result or the tail.
  const tail = settled.then((result) => { reportRefusedStep(hooks, result, trace); });
  writeTails.set(key, tail);
  return settled.finally(() => {
    if (writeTails.get(key) === tail) writeTails.delete(key);
  });
}

/**
 * Diagnostic only (never passed in production): reports the fixed label of the
 * step that stopped a write that did not publish, once its outcome and every
 * own cleanup are settled. Only an own data-property function is called, never
 * an accessor or an inherited value, and nothing here (discovery included) can
 * throw out of it.
 */
function reportRefusedStep(
  hooks: NativeClaudeAttachPublicationHooks,
  result: SerializedWriteResult,
  trace: PublicationTrace,
): void {
  if (result.status === "published") return;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRefused");
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return;
    const onRefused: unknown = descriptor.value;
    if (typeof onRefused === "function") Reflect.apply(onRefused, undefined, [trace.step]);
  } catch {
    // A diagnostic can never change the result.
  }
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
  win: StorageBackend,
  preserveWindowsDaemonInbox: boolean,
  fence: (() => boolean) | undefined,
  trace: PublicationTrace,
): Promise<SerializedWriteResult> {
  // One fenced storage edge: the guard's verdict, then — because the guard's own
  // code may have changed what was already checked — a callback-free recheck
  // (`recheck` runs no policy, hook, or caller code) of every identity the next
  // mutation relies on. An absent fence (every ordinary, rearm, and POSIX
  // publication) is never evaluated and adds no recheck.
  const fenceEdge = (recheck: () => boolean): "fenced" | "moved" | undefined => {
    if (fence === undefined) return undefined;
    if (!fence()) return "fenced";
    return recheck() ? undefined : "moved";
  };
  trace.step = "state-root";
  const rootIdentity = verifiedStateRootIdentity(stateRoot, win);
  if (rootIdentity === undefined) return { status: "refused", reason: "invalid-state-root" };
  trace.step = "launch-id";
  const path = nativeClaudeAttachRoutePath(stateRoot, seed.launchId);
  const seedPath = nativeClaudeAttachSeedPath(stateRoot, seed.launchId);
  if (path === undefined || seedPath === undefined) return { status: "refused", reason: "invalid-launch-id" };
  // Every path mutation (mkdir, exclusive create, unlink, rename) runs
  // synchronously right after a synchronous check that both directories are
  // still the verified ones, so no await can separate check and mutation.
  trace.step = "state-root-moved";
  if (!sameDirectoryNow(stateRoot, rootIdentity, win)) return { status: "refused", reason: "unsafe-path" };
  // Fence edge 1 (this write's queue turn, before the store directory): nothing
  // is awaited between this verdict, the state root's callback-free identity
  // recheck, and the directory creation below.
  const entry = fenceEdge(() => sameDirectoryObjectNow(stateRoot, rootIdentity, win));
  if (entry !== undefined) trace.step = entry === "fenced" ? "entry-fence" : "entry-moved";
  if (entry === "fenced") return { status: "refused", reason: "publication-fenced" };
  if (entry === "moved") return { status: "refused", reason: "unsafe-path" };
  trace.step = "store-directory";
  const directory = join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME);
  const made = makeStoreDirectory(directory, win);
  if (made !== "ok") return made === "failed" ? { status: "failed", reason: "publication-failed" } : { status: "refused", reason: "unsafe-path" };
  const directoryIdentity = verifiedDirectoryIdentity(directory, win);
  if (directoryIdentity === undefined) return { status: "refused", reason: "unsafe-path" };
  const inOriginalDirectories = (): boolean => sameDirectoryNow(stateRoot, rootIdentity, win)
    && sameDirectoryNow(directory, directoryIdentity, win);
  // A fenced edge after the store directory exists: both directories, then the
  // edge's own file identities, all rechecked callback-free after the guard.
  const fencedEdge = (files: () => boolean): "fenced" | "moved" | undefined => fenceEdge(() =>
    sameDirectoryObjectNow(stateRoot, rootIdentity, win) && sameDirectoryObjectNow(directory, directoryIdentity, win) && files());
  // The durable seed is the publishing authority: it must exist and be exactly
  // this seed, so a route is never published from unproved input.
  trace.step = "seed-read";
  const durableSeed = await readSeedState(seedPath, seed.launchId, {}, win);
  if (durableSeed.status === "absent") return { status: "refused", reason: "seed-absent" };
  if (durableSeed.status !== "loaded") return { status: "refused", reason: durableSeed.reason };
  if (!sameSeed(durableSeed.value.seed, seed)) return { status: "refused", reason: "seed-mismatch" };
  trace.step = "route-read";
  const existing = await readRouteState(path, seed.launchId, {}, win);
  if (existing.status === "unavailable") return { status: "refused", reason: existing.reason };
  // A committed route is replaceable only by the same launch authority.
  const secretDigest = sha256Hex(seed.secret);
  if (existing.status === "loaded" && existing.value.route.launchSecretSha256 !== secretDigest) {
    return { status: "refused", reason: "launch-mismatch" };
  }
  const prior = existing.status === "loaded" ? existing.value.route.revision : 0;
  if (prior >= Number.MAX_SAFE_INTEGER) return { status: "refused", reason: "unsupported-version" };
  const revision = prior + 1;
  // Preservation reads the candidate ONLY from the prior route validated just
  // above: read through this call's private reader, at this launch's own path,
  // naming this launch, and bound to this seed's secret. The commit fence below
  // then requires that exact object and those exact bytes to still be in place
  // at the rename, so a candidate replaced after this read refuses instead of
  // being re-published. Any tuple or UUID difference withholds the candidate.
  trace.step = "route-document";
  let published = route;
  let preserved = false;
  if (preserveWindowsDaemonInbox && win !== undefined && existing.status === "loaded") {
    const priorRoute = existing.value.route;
    const kept = priorRoute.windowsDaemonInbox;
    if (kept !== undefined && priorRoute.launchId === seed.launchId && priorRoute.launchSecretSha256 === secretDigest
      && priorRoute.workspace === route.workspace && priorRoute.slotId === route.slotId
      && priorRoute.providerConversationId === route.providerConversationId
      && kept.sessionId === route.providerConversationId) {
      const candidate = copyRoute({ ...route, windowsDaemonInbox: { ...kept } });
      if (candidate === undefined) return { status: "refused", reason: "invalid-route" };
      published = candidate;
      preserved = true;
    }
  }
  let body: string;
  try {
    body = routeDocumentText(revision, seed.launchId, secretDigest, published, new Date().toISOString());
  } catch {
    return { status: "refused", reason: "malformed" };
  }
  if (Buffer.byteLength(body, "utf8") > MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES) {
    return { status: "refused", reason: "oversized" };
  }
  // Fence edges 2 and 3 run inside `stage`: immediately before the exclusive
  // create, and immediately before the body is written into the protected entry.
  // After the guard's verdict at either edge, the seed and the target (or its
  // verified absence) are also rechecked callback-free against the exact stamps
  // loaded above, so code the guard ran cannot change the publishing authority
  // and still have this call create a staging entry or write route bytes into it.
  const loadedSeedStamp = durableSeed.value.identity;
  const loadedTargetStamp = existing.status === "absent" ? null : existing.value.identity;
  const stagingEdge = (files: () => boolean): "fenced" | "moved" | undefined => fencedEdge(() =>
    sameFileAtCommit(seedPath, loadedSeedStamp) && sameFileAtCommit(path, loadedTargetStamp) && files());
  const staged = await stage(body, path, inOriginalDirectories, hooks, win, stagingEdge, trace);
  // `stage` records its own stopping step.
  if (staged === undefined) return { status: "refused", reason: "unsafe-path" };
  if (staged === "fenced") return { status: "refused", reason: "publication-fenced" };
  if (staged === "failed") return { status: "failed", reason: "publication-failed" };
  try {
    trace.step = "commit-directories";
    if (!inOriginalDirectories()) {
      staged.remove();
      return { status: "refused", reason: "unsafe-path" };
    }
    trace.step = "commit-seed-revalidation";
    const seedStamp = await sameEntry(seedPath, durableSeed.value, win, trace, "commit-seed-revalidation");
    // The seed read-back's own outcome, kept across the target read-back.
    const seedStep = trace.step;
    trace.step = "commit-target-revalidation";
    const targetStamp = existing.status === "absent" ? null
      : await sameEntry(path, existing.value, win, trace, "commit-target-revalidation");
    // No await from here to the rename: the entries the comparisons examined
    // must still be exactly what every one of these paths names right now, and
    // the staging entry must still be the inode this call created.
    // The same comparisons in the same short-circuit order; the first that
    // fails is named, removes only this call's own staging entry, and refuses.
    const refuseCommit = (step: NativeClaudeAttachPublicationStep): SerializedWriteResult => {
      trace.step = step;
      staged.remove();
      return { status: "refused", reason: "unsafe-path" };
    };
    if (seedStamp === undefined) return refuseCommit(seedStep);
    if (targetStamp === undefined) return refuseCommit(trace.step);
    if (!inOriginalDirectories()) return refuseCommit("commit-recheck-directories");
    if (!sameFileAtCommit(staged.path, staged.stamp)) return refuseCommit("commit-staging-identity");
    if (!sameFileAtCommit(seedPath, seedStamp)) return refuseCommit("commit-seed-identity");
    if (!sameFileAtCommit(path, targetStamp)) return refuseCommit("commit-target-identity");
    // Fence edge 4 (before commit), after every commit-time identity check and
    // still with no await before the rename. The guard's verdict is followed by
    // a callback-free recheck of the directories, the staging entry, the seed,
    // and the target (or its absence) against the stamps compared above, so
    // code the guard ran cannot redirect the rename onto a replacement. A
    // refusal removes only this call's own staging entry (exact stamps, and
    // only inside the original directories); the seed and any prior route stay.
    const commit = fencedEdge(() => sameFileAtCommit(staged.path, staged.stamp)
      && sameFileAtCommit(seedPath, seedStamp) && sameFileAtCommit(path, targetStamp));
    if (commit !== undefined) {
      trace.step = commit === "fenced" ? "commit-fence" : "commit-moved";
      staged.remove();
      return { status: "refused", reason: commit === "fenced" ? "publication-fenced" : "unsafe-path" };
    }
    trace.step = "commit-rename";
    renameSync(staged.path, path);
  } catch {
    staged.remove();
    return { status: "failed", reason: "publication-failed" };
  }
  await syncVerifiedDirectory(directory, directoryIdentity);
  return { status: "published", revision, preserved };
}

/**
 * Create this call's private staging entry next to `path` and write `body` into
 * it through the descriptor. Returns the staging entry with a `remove()` that
 * unlinks only a file still positively identified as this call's own inside the
 * verified directory, `undefined` when a check refused, `"fenced"` when the
 * caller's publication guard refused before the staging entry was created
 * (nothing was created) or before the body was written (the empty entry is
 * removed by its exact stamps), or `"failed"` when the write itself failed.
 * `fencedEdge` evaluates the guard plus its callback-free identity recheck
 * (`files` adds the edge's own file identities); seed creation passes none.
 */
async function stage(
  body: string,
  path: string,
  inOriginalDirectories: () => boolean,
  hooks: NativeClaudeAttachPublicationHooks,
  win: StorageBackend,
  fencedEdge: (files: () => boolean) => "fenced" | "moved" | undefined = () => undefined,
  trace: PublicationTrace = { step: "queued" },
): Promise<Staged | "failed" | "fenced" | undefined> {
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
  // A guard refusal (or a callback-free recheck failure) at the body-write edge.
  let refusal: "fenced" | "moved" | undefined;
  try {
    trace.step = "before-staging-hook";
    await hooks.beforeStaging?.();
    trace.step = "staging-directories";
    if (!inOriginalDirectories()) return undefined;
    // Fence edge 2: after every await before staging, with none before the
    // create; the directories are rechecked callback-free after the guard.
    const create = fencedEdge(() => true);
    if (create !== undefined) trace.step = create === "fenced" ? "staging-create-fence" : "staging-create-moved";
    if (create === "fenced") return "fenced";
    if (create === "moved") return undefined;
    trace.step = "staging-create";
    file = openSync(temporary, "wx", Number(PRIVATE_FILE_MODE));
    try {
      // The identity is recorded from the exclusive-create descriptor itself, so
      // every later check is pinned to the inode this call actually created.
      stamp = win === undefined ? fileStamp(fstatSync(file, { bigint: true })) : win.descriptorStamp(temporary, file);
      if (win === undefined) {
        // The mode is set through the descriptor, so no umask can widen it and no
        // pathname swap can receive the correction.
        fchmodSync(file, Number(PRIVATE_FILE_MODE));
      } else {
        // Windows: mode bits prove nothing. The still-empty entry is given and
        // proven a protected private DACL (the policy re-proves the private
        // parent first), and the protected object must still be this
        // descriptor's own object and still empty, BEFORE any byte is written.
        trace.step = "staging-protection";
        const created = stamp;
        if (created === undefined || !win.protectCreatedFile(temporary)) throw new Error("staging protection refused");
        const protectedStamp = win.descriptorStamp(temporary, file);
        if (protectedStamp === undefined || protectedStamp.dev !== created.dev || protectedStamp.ino !== created.ino
          || protectedStamp.size !== 0n) {
          throw new Error("staging changed during protection");
        }
        // The protection step's own verdict is not enough: a DACL edit after it
        // leaves identity and emptiness unchanged. A fresh private-file proof is
        // bound to this exact empty, descriptor-bound stamp (a DACL edit
        // advances the change time), the original directories are rechecked, and
        // the stamp must still be that one, all before any secret byte is written.
        trace.step = "staging-private-proof";
        const observed = lstatSync(temporary, { bigint: true });
        if (!sameStamp(fileStamp(observed), protectedStamp) || !win.privateFile(temporary, observed)
          || !inOriginalDirectories()) {
          throw new Error("staging is not provably private");
        }
        const settled = win.descriptorStamp(temporary, file);
        if (settled === undefined || !sameStamp(settled, protectedStamp)) throw new Error("staging changed after its private proof");
        stamp = settled;
      }
      // Fence edge 3: after the staging permission helpers (DACL protection and
      // the private-file proof), immediately before the credential-bearing body
      // is written. After the guard, the directories and this entry's exact
      // empty stamp are rechecked callback-free. A refusal writes nothing: the
      // descriptor is closed below and only the exact-owned cleanup runs.
      const write = fencedEdge(() => stamp !== undefined && sameFileAtCommit(temporary, stamp));
      if (write !== undefined) {
        trace.step = write === "fenced" ? "staging-write-fence" : "staging-write-moved";
        refusal = write;
        throw new Error("the publication guard refused the staging write");
      }
      // Written and synced through the descriptor, never the pathname.
      trace.step = "staging-write";
      await writeStaging(file, body, "utf8");
      await syncStaging(file);
    } finally {
      const opened = file;
      file = undefined;
      try {
        // The settled stamp, still taken from that same descriptor. A partially
        // written file or a failed sync has already changed this call's own inode,
        // so the stamp is refreshed even on the failure paths: cleanup can then
        // remove the file this call owns without adopting a replacement. On
        // Windows the stamp is the pathname's, bound to this descriptor, so it is
        // only refreshed while the name still names this descriptor's object.
        // After a body-write edge refusal nothing was written by this call, so
        // the stamp recorded BEFORE the guard ran stays the only cleanup witness:
        // an entry changed in place by the guard's code is never adopted.
        if (refusal === undefined) {
          const settled = win === undefined ? fileStamp(fstatSync(opened, { bigint: true })) : win.descriptorStamp(temporary, opened);
          if (settled !== undefined) stamp = settled;
        }
      } catch {
        // An unusable descriptor proves nothing; cleanup then leaves the entry.
      } finally {
        await closeStaging(opened);
      }
    }
    trace.step = "before-commit-hook";
    await hooks.beforeCommit?.(temporary);
    trace.step = "staging-readback-directories";
    const readable = stamp !== undefined && inOriginalDirectories() ? stamp : undefined;
    if (readable !== undefined) trace.step = "staging-readback";
    const verified = readable !== undefined ? await sameStaging(temporary, readable, body, win, trace) : undefined;
    if (verified === undefined) {
      remove();
      return undefined;
    }
    return { path: temporary, stamp: verified, remove, discard: () => unlinkOwn(false) };
  } catch {
    if (file !== undefined) await closeStaging(file).catch(() => undefined);
    remove();
    if (refusal === "fenced") return "fenced";
    return refusal === "moved" ? undefined : "failed";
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
async function sameStaging(
  temporary: string, created: FileStamp, body: string, win: StorageBackend,
  trace: PublicationTrace,
): Promise<FileStamp | undefined> {
  const read = await readPrivateFile(temporary, MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES, {}, win);
  return checkedPublicationReadback(read, created, Buffer.from(body, "utf8"), trace, "staging-readback");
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
async function sameEntry(
  path: string, previous: { identity: FileStamp; bytes: Buffer }, win: StorageBackend,
  trace: PublicationTrace, phase: PublicationReadbackPhase,
): Promise<FileStamp | undefined> {
  const read = await readPrivateFile(path, MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES, {}, win);
  // The ORIGINAL full stamp, not merely the inode number: an inode can be reused
  // immediately after an unlink, and the same name can be rewritten with identical
  // bytes, so only the content stamps prove this is the entry that was validated.
  return checkedPublicationReadback(read, previous.identity, previous.bytes, trace, phase);
}

/**
 * The read-back verdict shared by {@link sameStaging} and {@link sameEntry}:
 * the read's stamp only when it is a read with exactly the verified full stamp
 * and exactly the verified bytes (the same three conditions, in the same
 * order). On a failure, records only its fixed label on `trace`.
 */
function checkedPublicationReadback(
  read: PrivateRead, stamp: FileStamp, bytes: Buffer, trace: PublicationTrace, phase: PublicationReadbackPhase,
): FileStamp | undefined {
  if (read.status === "absent") trace.step = `${phase}:absent`;
  else if (read.status === "unavailable") trace.step = `${phase}:reader-${read.reason}`;
  else if (!sameStamp(read.identity, stamp)) trace.step = `${phase}:stamp`;
  else if (!read.bytes.equals(bytes)) trace.step = `${phase}:bytes`;
  else return read.identity;
  return undefined;
}

function sameDirectoryNow(path: string, expected: FileIdentity, win: StorageBackend = undefined): boolean {
  const current = verifiedDirectoryIdentity(path, win);
  return current !== undefined && current.dev === expected.dev && current.ino === expected.ino;
}

/**
 * Callback-free identity recheck: `path` still names the directory object
 * `expected` that an earlier policy-backed proof verified. It runs no
 * permission policy, hook, or caller code (pathname and handle identity only),
 * so a publication guard cannot vouch for a directory its own code replaced.
 */
function sameDirectoryObjectNow(path: string, expected: FileIdentity, win: StorageBackend): boolean {
  let current: FileIdentity | undefined;
  if (win !== undefined) {
    current = win.directoryObjectNow(path);
  } else {
    try {
      const stats = lstatSync(path, { bigint: true });
      current = stats.isDirectory() && !stats.isSymbolicLink() ? { dev: stats.dev, ino: stats.ino } : undefined;
    } catch {
      current = undefined;
    }
  }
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
 * refused. On Windows the backend's DACL proof replaces every mode rule
 * ({@link WindowsAttachStorage.directoryIdentity}).
 */
function verifiedDirectoryIdentity(path: unknown, win: StorageBackend = undefined): FileIdentity | undefined {
  if (win !== undefined) return win.directoryIdentity(path);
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

/**
 * The state root carries the extra Windows requirement of a proven
 * non-replaceable ancestry; on POSIX it is the unchanged directory proof.
 */
function verifiedStateRootIdentity(path: unknown, win: StorageBackend): FileIdentity | undefined {
  return win === undefined ? verifiedDirectoryIdentity(path) : win.stateRootIdentity(path);
}

/**
 * The Windows file-shape authority (the DACL is proven separately): an ordinary
 * regular file, never a symlink, junction, or other reparse object as Node
 * reports it, reachable under exactly one name. NTFS hard links share one
 * descriptor, but a second name is still a second way to reach the bytes, so it
 * is refused exactly as on POSIX.
 */
function windowsFileAuthority(stats: BigIntStats): boolean {
  return stats.isFile() && !stats.isSymbolicLink() && stats.nlink === 1n;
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

async function readSeedState(
  path: string, expectedLaunchId: string, hooks: NativeClaudeAttachReadHooks, win: StorageBackend,
): Promise<SeedState> {
  // The selected file must be exactly this launch's seed entry, and the document
  // must carry that same reference.
  if (basename(path) !== `${expectedLaunchId}.seed.json`) return { status: "unavailable", reason: "unsafe-path" };
  const read = await readPrivateFile(path, MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES, hooks, win);
  if (read.status === "absent") return { status: "absent" };
  if (read.status === "unavailable") return { status: "unavailable", reason: read.reason };
  const seed = parseSeedText(read.text);
  if (seed === undefined) return { status: "unavailable", reason: "malformed" };
  // The document's own reference must be the reference this path names.
  if (seed.launchId !== expectedLaunchId) return { status: "unavailable", reason: "launch-mismatch" };
  return { status: "loaded", value: { seed, identity: read.identity, bytes: read.bytes } };
}

async function readRouteState(
  path: string, expectedLaunchId: string, hooks: NativeClaudeAttachReadHooks, win: StorageBackend,
): Promise<RouteState> {
  if (basename(path) !== `${expectedLaunchId}.json`) return { status: "unavailable", reason: "unsafe-path" };
  const read = await readPrivateFile(path, MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES, hooks, win);
  if (read.status === "absent") return { status: "absent" };
  if (read.status === "unavailable") return { status: "unavailable", reason: read.reason };
  // The POSIX lane never admits the Windows daemon inbox member (an unknown key
  // there, exactly as before), and the Windows lane never admits the
  // POSIX-shaped inbox announcement.
  const parsed = parseRouteText(read.text, win === undefined ? "posix" : "windows");
  if (typeof parsed === "string") return { status: "unavailable", reason: parsed };
  if (win !== undefined && parsed.inbox !== undefined) return { status: "unavailable", reason: "malformed" };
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
 *
 * On Windows (`win` supplied) the same fences run with the Windows authority:
 * a single-link non-reparse regular file whose DACL the policy proves private,
 * on a native-canonical path, and every pathname-versus-handle comparison goes
 * through the reviewed binding rule ({@link WindowsAttachStorage.boundIdentity})
 * instead of a raw device comparison. Windows has no no-follow open, so the
 * reparse refusal is the pre-open name check plus that binding: a link swapped in
 * before the open yields a handle on a different file index and is refused. The
 * returned Windows stamp is the post-read pathname stamp, so later commit fences
 * compare path stamps with path stamps.
 */
async function readPrivateFile(
  path: string, maxBytes: number, hooks: NativeClaudeAttachReadHooks, win: StorageBackend = undefined,
): Promise<PrivateRead> {
  if (typeof path !== "string" || path === "" || !isAbsolute(path)) {
    return { status: "unavailable", reason: "unsafe-path" };
  }
  if (win === undefined && nativeClaudeAttachProtectionSupport() === "unverifiable") {
    return { status: "unavailable", reason: "unsupported-platform" };
  }
  const uid = win === undefined ? effectiveUid() : 0n;
  if (uid === undefined) return { status: "unavailable", reason: "unsafe-path" };
  const authority = (stats: BigIntStats): boolean => (win === undefined ? privateFileAuthority(stats, uid) : windowsFileAuthority(stats));
  // Path stat versus handle stat of the same object: strict on POSIX, the
  // reviewed binding rule on Windows (handle versus handle stays strict).
  const sameObject = (named: BigIntStats, opened: BigIntStats): boolean => (win === undefined
    ? named.dev === opened.dev && named.ino === opened.ino
    : win.boundIdentity(path, named, opened) !== undefined);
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
  const directoryIdentity = verifiedDirectoryIdentity(directory, win);
  if (directoryIdentity === undefined) return { status: "unavailable", reason: "unsafe-path" };
  let pre: BigIntStats;
  try {
    pre = await lstat(path, { bigint: true });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return { status: "unavailable", reason: "unreadable" };
    // Ordinary absence requires that the verified directory is still the one that
    // was checked; a directory that vanished or was swapped underneath is a
    // mid-read change, never an ordinary miss.
    return sameDirectoryNow(directory, directoryIdentity, win)
      ? { status: "absent" } : { status: "unavailable", reason: "changed-while-reading" };
  }
  if (!authority(pre)) return { status: "unavailable", reason: "unsafe-path" };
  if (pre.size > BigInt(maxBytes)) return { status: "unavailable", reason: "oversized" };
  try {
    // No symlinked component anywhere in the selected path may name a different file.
    if (win === undefined ? await realpath(path) !== path : !win.canonical(path)) {
      return { status: "unavailable", reason: "unsafe-path" };
    }
  } catch {
    return { status: "unavailable", reason: "unreadable" };
  }
  if (win === undefined ? !entryAclIsBare(path, pre) : !win.privateFile(path, pre)) {
    return { status: "unavailable", reason: "unsafe-path" };
  }
  let handle: FileHandle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return { status: "unavailable", reason: "unreadable" };
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!authority(opened) || !sameObject(pre, opened)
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
    if (!authority(after) || after.dev !== opened.dev || after.ino !== opened.ino
      || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
      return { status: "unavailable", reason: "changed-while-reading" };
    }
    const named = await lstat(path, { bigint: true });
    if (!authority(named) || !sameObject(named, opened)
      || named.size !== opened.size || named.mtimeNs !== opened.mtimeNs || named.ctimeNs !== opened.ctimeNs) {
      return { status: "unavailable", reason: "changed-while-reading" };
    }
    if (!sameDirectoryNow(directory, directoryIdentity, win)) {
      return { status: "unavailable", reason: "changed-while-reading" };
    }
    const bytes = Buffer.from(buffer.subarray(0, size));
    // Rechecks compare raw bytes. The decoder also keeps a leading BOM (which
    // the writer never emits), so a BOM-prefixed document parses as malformed
    // instead of silently decoding equal to the original.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    // POSIX keeps the descriptor stamp; Windows returns the bound pathname
    // stamp, the only kind its commit fences compare against.
    const stamped = win === undefined ? opened : named;
    return {
      status: "read", text, bytes,
      identity: { dev: stamped.dev, ino: stamped.ino, size: stamped.size, mtimeNs: stamped.mtimeNs, ctimeNs: stamped.ctimeNs },
    };
  } catch (error) {
    return error instanceof TypeError ? { status: "unavailable", reason: "malformed" } : { status: "unavailable", reason: "unreadable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/* ------------------------------------------------------------------------- *
 * Windows storage backend (explicit opt-in only). Every proof is an existing
 * reviewed primitive: the platform permission policy (the trusted DACL helper),
 * the Windows native MCP path-spelling and ancestry rules, and the source-root
 * path-versus-handle identity rule. Nothing here repairs, re-ACLs, or re-owns an
 * existing object; the only DACL writes are the policy's `protectCreated*` on an
 * object this call has just created and that is still empty.
 * ------------------------------------------------------------------------- */

/** The reviewed Windows path primitives, shared with the native MCP lane. */
type WindowsPathPrimitives = Pick<typeof import("./native-mcp-relay"), "isCanonicalLocalNativeMcpPath" | "proveWindowsNativeMcpAncestry">;

let windowsPathPrimitives: WindowsPathPrimitives | null | undefined;

/**
 * Loaded lazily, only on the Windows opt-in path: the relay module statically
 * imports this store, so a load-time import would create a cycle, and POSIX
 * callers never need it. A missing or malformed module proves nothing and fails
 * closed.
 */
function loadWindowsPathPrimitives(): WindowsPathPrimitives | undefined {
  if (windowsPathPrimitives === undefined) {
    let loaded: unknown;
    try {
      loaded = require("./native-mcp-relay");
    } catch {
      loaded = undefined;
    }
    windowsPathPrimitives = isRecord(loaded) && typeof loaded.isCanonicalLocalNativeMcpPath === "function"
      && typeof loaded.proveWindowsNativeMcpAncestry === "function"
      ? loaded as unknown as WindowsPathPrimitives : null;
  }
  return windowsPathPrimitives ?? undefined;
}

/** Pathname stamp of one ancestry component: identity and change time, or `undefined`. */
function componentStamp(path: string): string | undefined {
  try {
    const stats = lstatSync(path, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) return undefined;
    return `${stats.dev}:${stats.ino}:${stats.ctimeNs}`;
  } catch {
    return undefined;
  }
}

let stateDirectoryCreator: ((target: string) => unknown) | null | undefined;

/**
 * The shared exclusive state-directory creator (the same module the macOS ACL
 * helper is loaded from). Its outcome is reduced to the fixed outcome string; a
 * missing or malformed module creates nothing and fails closed.
 */
function loadStateDirectoryCreator(): ((target: string) => unknown) | undefined {
  if (stateDirectoryCreator === undefined) {
    let loaded: unknown;
    try {
      loaded = require(resolve(__dirname, "../../../scripts/session-host-state-directory.cjs"));
    } catch {
      loaded = undefined;
    }
    const candidate = isRecord(loaded) ? loaded.createPrivateStateDirectory : undefined;
    stateDirectoryCreator = typeof candidate === "function"
      ? (target: string): unknown => {
        const result = (candidate as (target: string) => unknown)(target);
        return isRecord(result) ? result.outcome : undefined;
      }
      : null;
  }
  return stateDirectoryCreator ?? undefined;
}

/**
 * One call's Windows proofs. A positive DACL proof is remembered only inside
 * this instance (one exported call) and only for the exact pathname, object
 * identity, and change time it was taken for; NTFS advances the change time on a
 * security-descriptor change, so any DACL edit forces a fresh proof. Directory
 * entries created by a concurrent publisher also advance a directory's change
 * time, which at worst makes a fence refuse conservatively.
 */
class WindowsAttachStorage {
  readonly #policy: PeerStatePermissionPolicy;
  readonly #proofs = new Set<string>();
  /**
   * For each directory, the exact component stamps (ancestors, state root, and
   * the directory itself) its most recent complete fence accepted, so a later
   * callback-free recheck can compare protection as well as identity.
   */
  readonly #acceptedDirectories = new Map<string, ReadonlyMap<string, string>>();
  /** The state root whose ancestry every later fence re-proves. */
  #stateRoot: string | undefined;
  /** The complete handle identity the state root was first proven with. */
  #stateRootPin: FileIdentity | undefined;

  constructor(policy: PeerStatePermissionPolicy) {
    this.#policy = policy;
  }

  /**
   * The ancestry walk's policy: every verdict is the supplied policy's, and a
   * positive verdict is reused within this call only for the exact component
   * object and change time it was taken for (a DACL edit advances the change
   * time, so it always forces a fresh verdict). This keeps re-running the
   * reviewed walk at every fence affordable without weakening any component.
   *
   * Every component stamp an accepted verdict covered, fresh or reused, is
   * recorded in `observed`, so the fence can recheck the whole accepted chain
   * after its later private-directory proofs (see {@link directoryIdentity}).
   */
  #cachedAncestryPolicy(policy: PeerStatePermissionPolicy, observed: Map<string, string>): PeerStatePermissionPolicy {
    // A verdict counts only when the component's identity AND change time are
    // unchanged across it: the shared walk rechecks device and index alone, so
    // an in-place DACL edit during the helper's run would otherwise pass this
    // fence, and possibly the last one. A busy shared parent legitimately moves
    // its change time when entries come and go, so one changed observation is
    // retried once; a second is refused (fail closed).
    const cached = (method: string, check: (path: string) => void) => (path: string): void => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = componentStamp(path);
        if (before === undefined) break;
        const key = `a|${method}|${path}|${before}`;
        if (!this.#proofs.has(key)) {
          check(path);
          if (componentStamp(path) !== before) continue;
          this.#proofs.add(key);
        }
        observed.set(path, before);
        return;
      }
      throw new Error("ancestry component changed during its proof");
    };
    return {
      assertOwnerControlledDirectory: cached("owner", (path) => policy.assertOwnerControlledDirectory(path)),
      ...(typeof policy.assertReplacementProtectedAncestor === "function"
        ? { assertReplacementProtectedAncestor: cached("ancestor", (path) => policy.assertReplacementProtectedAncestor!(path)) }
        : {}),
      assertPrivateDirectory: (path) => policy.assertPrivateDirectory(path),
      assertPrivateFile: (path) => policy.assertPrivateFile(path),
      protectCreatedDirectory: (path) => policy.protectCreatedDirectory(path),
      protectCreatedFile: (path) => policy.protectCreatedFile(path),
    };
  }

  /**
   * The exact spelling Node and the DACL helper resolve alike (no UNC or device
   * namespace, no trailing dot or space, no reserved device name), equal to its
   * own native canonical resolution: an 8.3 alias, a case variant, or a path
   * through a junction or symlink never names the store.
   */
  canonical(path: unknown): path is string {
    const primitives = loadWindowsPathPrimitives();
    if (primitives === undefined || !primitives.isCanonicalLocalNativeMcpPath(path, "win32")) return false;
    try {
      return realpathSync.native(path) === path;
    } catch {
      return false;
    }
  }

  /**
   * The separately protected state root: the complete directory fence (see
   * {@link directoryIdentity}) with the state root as its own target — the
   * reviewed ancestry walk from the drive root down (each higher component
   * replacement-protected, the state root itself owner-controlled, every
   * component a non-reparse directory whose identity is stable across its
   * proof), the private-directory proof for the state root, and the recheck of
   * every accepted stamp after that proof. The state root's pathname and
   * complete handle identity are remembered (pinned) only once that whole
   * fence has proven it; every later fence refuses any other object there.
   */
  stateRootIdentity(path: unknown): FileIdentity | undefined {
    if (!this.canonical(path)) return undefined;
    if (this.#stateRoot !== undefined && this.#stateRoot !== path) return undefined;
    const identity = this.#fencedIdentity(path, path);
    if (identity !== undefined && this.#stateRootPin === undefined) {
      this.#stateRoot = path;
      this.#stateRootPin = identity;
    }
    return identity;
  }

  /**
   * A private directory, behind the complete fence this call's state root
   * requires: the reviewed ancestry walk for the state root, the state root's
   * own private-directory proof, and the target's private-directory proof (the
   * callers name the state root itself or its store directory). Every
   * post-await safety fence goes through here, so an ancestor that lost
   * replacement protection after the entry check refuses the fence. No
   * directory is proven before this call has proven its state root.
   */
  directoryIdentity(path: unknown): FileIdentity | undefined {
    const root = this.#stateRoot;
    if (root === undefined || !this.canonical(path)) return undefined;
    return this.#fencedIdentity(root, path);
  }

  /**
   * The object `path` names right now (a non-reparse directory whose pathname
   * and opened handle are bound to one object), WITHOUT consulting the
   * permission policy: no helper or caller code runs. Only a recheck of a
   * directory already proven by {@link directoryIdentity}: its identity, and
   * the exact protection stamps of every component that proof accepted.
   * Undefined for a directory never proven, or any changed stamp.
   */
  directoryObjectNow(path: string): FileIdentity | undefined {
    const accepted = this.#acceptedDirectories.get(path);
    const observed = this.#observeDirectory(path);
    if (accepted === undefined || observed === undefined || observed.stamp !== accepted.get(path)) return undefined;
    // Every component the last fence accepted must still carry its exact
    // stamp: an in-place DACL change on the directory or any ancestor advances
    // that component's change time, without changing the handle identity.
    return [...accepted].every(([component, stamp]) => componentStamp(component) === stamp) ? observed.identity : undefined;
  }

  /**
   * One complete fence. Each step only proves its own object at the moment it
   * runs, so a component accepted early (an ancestor, or the state root) could
   * lose its protection while a later step runs without changing anything that
   * later step looks at. The fence therefore records the stamp of every
   * component it accepted — each ancestry verdict, fresh or reused (the state
   * root's own owner-control stamp among them), and the target's private
   * proof — requires the state root's private proof to have covered that same
   * owner-control stamp, and rechecks the whole set only after the last proof,
   * immediately before returning. Once the state root is pinned, its private
   * proof must also name the pinned object, on every attempt. A
   * changed stamp retries the whole fence once (a busy shared directory
   * legitimately moves its change time); a second change refuses. A refused
   * verdict is never retried. The caller's write, publication, or cleanup can
   * thus only act on proofs that were all still current when the fence ended.
   */
  #fencedIdentity(root: string, path: string): FileIdentity | undefined {
    for (let attempt = 0; attempt < 2; attempt++) {
      const accepted = this.#ancestryProof(root);
      if (accepted === undefined) return undefined;
      const rootProof = this.#privateDirectoryProof(root);
      if (rootProof === undefined) return undefined;
      // Once pinned, the state root is that one object for the rest of the
      // call: another private directory now at the same pathname is never this
      // call's state root, whatever directory it contains. Not churn: refused.
      const pinned = this.#stateRootPin;
      if (pinned !== undefined && (rootProof.identity.dev !== pinned.dev || rootProof.identity.ino !== pinned.ino)) {
        return undefined;
      }
      let identity = rootProof.identity;
      if (path !== root) {
        const targetProof = this.#privateDirectoryProof(path);
        if (targetProof === undefined) return undefined;
        accepted.set(path, targetProof.stamp);
        identity = targetProof.identity;
      }
      // The walk's owner-control proof and the private proof must have covered
      // the same state-root stamp; the walk's own stamp stays in the recheck set.
      if (accepted.get(root) === rootProof.stamp
        && [...accepted].every(([component, stamp]) => componentStamp(component) === stamp)) {
        this.#acceptedDirectories.set(path, new Map(accepted));
        return identity;
      }
    }
    return undefined;
  }

  /**
   * A private directory: canonical, a non-reparse directory whose pathname and
   * opened handle are bound to one object, proven private by the policy
   * (protected DACL, this account as owner, trusted principals only), and still
   * the same object with the same change time after that proof. Returns the
   * handle's complete volume serial and file index, and the pathname stamp the
   * proof covered (in {@link componentStamp}'s form) for the fence's recheck.
   */
  #privateDirectoryProof(path: string): { readonly identity: FileIdentity; readonly stamp: string } | undefined {
    const observed = this.#observeDirectory(path);
    if (observed === undefined) return undefined;
    const proof = { identity: observed.identity, stamp: observed.stamp };
    const key = `d|${path}|${observed.identity.dev}:${observed.identity.ino}:${observed.ctimeNs}`;
    if (this.#proofs.has(key)) return proof;
    if (!this.#accepts(() => this.#policy.assertPrivateDirectory(path))) return undefined;
    const after = this.#observeDirectory(path);
    if (after === undefined || after.identity.dev !== observed.identity.dev || after.identity.ino !== observed.identity.ino
      || after.ctimeNs !== observed.ctimeNs || after.stamp !== observed.stamp) {
      return undefined;
    }
    this.#proofs.add(key);
    return proof;
  }

  /**
   * The reviewed path-versus-handle identity rule (see `readSourceRootIdentity`
   * in `execution/wave-repository`): an NTFS path stat can omit the volume
   * serial (`dev` 0) that an opened handle reports. The handle identity must be
   * complete, the file index must agree, and a non-zero path volume must agree.
   * A path volume of zero is accepted only when a second, independently opened
   * handle on the same pathname reports exactly the first handle's volume and
   * file index, which also catches a cross-volume retarget whose file index
   * happens to coincide. Nothing is coerced: the returned identity is the
   * handle's, and callers keep comparing path stamps only with path stamps.
   */
  boundIdentity(path: string, named: BigIntStats, opened: BigIntStats): FileIdentity | undefined {
    if (opened.dev <= 0n || opened.ino <= 0n || named.ino !== opened.ino) return undefined;
    if (named.dev === opened.dev) return { dev: opened.dev, ino: opened.ino };
    if (named.dev !== 0n) return undefined;
    let fd: number | undefined;
    try {
      fd = openSync(path, fsConstants.O_RDONLY);
      const again = fstatSync(fd, { bigint: true });
      return again.dev === opened.dev && again.ino === opened.ino ? { dev: opened.dev, ino: opened.ino } : undefined;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // The second handle was only an identity witness.
        }
      }
    }
  }

  /**
   * The pathname stamp of the staging entry this call holds open as `fd`: the
   * name must still be a single-link regular file bound to this descriptor's
   * object with the same size and times. `undefined` when it is not.
   */
  descriptorStamp(path: string, fd: number): FileStamp | undefined {
    let opened: BigIntStats;
    let named: BigIntStats;
    try {
      opened = fstatSync(fd, { bigint: true });
      named = lstatSync(path, { bigint: true });
    } catch {
      return undefined;
    }
    if (!opened.isFile() || !windowsFileAuthority(named) || named.size !== opened.size
      || named.mtimeNs !== opened.mtimeNs || named.ctimeNs !== opened.ctimeNs) {
      return undefined;
    }
    return this.boundIdentity(path, named, opened) === undefined ? undefined : fileStamp(named);
  }

  /**
   * The policy's private-file proof for the entry observed as `pre` (owner,
   * protected DACL, trusted principals only, non-reparse file in a non-reparse
   * parent), confirmed to have been taken for that exact pathname stamp.
   */
  privateFile(path: string, pre: BigIntStats): boolean {
    const key = `f|${path}|${pre.dev}:${pre.ino}:${pre.size}:${pre.mtimeNs}:${pre.ctimeNs}`;
    if (this.#proofs.has(key)) return true;
    if (!this.#accepts(() => this.#policy.assertPrivateFile(path))) return false;
    let after: BigIntStats;
    try {
      after = lstatSync(path, { bigint: true });
    } catch {
      return false;
    }
    if (!windowsFileAuthority(after) || !sameStamp(fileStamp(after), fileStamp(pre))) return false;
    this.#proofs.add(key);
    return true;
  }

  /**
   * Give and prove a private DACL on a staging file this call has just created
   * exclusively, holds open, and has not written. The policy proves the private
   * parent first and refuses any non-empty, reparse, or foreign object; a
   * refusal leaves the object exactly as it is. The caller then binds the
   * protected object to its own descriptor before writing anything.
   */
  protectCreatedFile(path: string): boolean {
    return this.#accepts(() => this.#policy.protectCreatedFile(path));
  }

  /**
   * Exclusive private creation of the store directory through the shared
   * state-directory creator: `CreateDirectoryW` with a self-relative descriptor
   * that makes this account the owner and installs a protected DACL granting
   * only this account, LocalSystem, and the built-in Administrators alias, so
   * the directory is never unprotected and no pathname-based DACL write follows.
   * The parent must still be this call's proven state root immediately before.
   * An occupied name is reported as existing and left untouched for the
   * caller's private proof; a creation the creator could not verify, or no
   * usable creator, refuses.
   */
  createPrivateDirectory(path: string): "ok" | "failed" | "refused" {
    if (!this.canonical(dirname(path)) || this.#stateRoot !== dirname(path)) return "refused";
    const create = loadStateDirectoryCreator();
    if (create === undefined) return "refused";
    let outcome: unknown;
    try {
      outcome = create(path);
    } catch {
      return "failed";
    }
    if (outcome === "existing" || outcome === "created-protected") return "ok";
    return outcome === "failed" ? "failed" : "refused";
  }

  /**
   * The reviewed walk over a fresh caching ancestry policy, and the component
   * stamps its accepted verdicts covered; `undefined` when the walk did not
   * prove the chain. Never throws.
   */
  #ancestryProof(stateRoot: string): Map<string, string> | undefined {
    const primitives = loadWindowsPathPrimitives();
    if (primitives === undefined) return undefined;
    const observed = new Map<string, string>();
    try {
      return primitives.proveWindowsNativeMcpAncestry(stateRoot, this.#cachedAncestryPolicy(this.#policy, observed)) === "proven"
        ? observed : undefined;
    } catch {
      return undefined;
    }
  }

  #observeDirectory(path: string): { readonly identity: FileIdentity; readonly ctimeNs: bigint; readonly stamp: string } | undefined {
    let named: BigIntStats;
    try {
      named = lstatSync(path, { bigint: true });
    } catch {
      return undefined;
    }
    // Node reports junctions and directory symlinks as symbolic links.
    if (!named.isDirectory() || named.isSymbolicLink()) return undefined;
    let identity: FileIdentity | undefined;
    let fd: number | undefined;
    try {
      fd = openSync(path, fsConstants.O_RDONLY);
      const opened = fstatSync(fd, { bigint: true });
      identity = opened.isDirectory() ? this.boundIdentity(path, named, opened) : undefined;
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
    if (identity === undefined) return undefined;
    let after: BigIntStats;
    try {
      after = lstatSync(path, { bigint: true });
    } catch {
      return undefined;
    }
    if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== named.dev || after.ino !== named.ino
      || after.ctimeNs !== named.ctimeNs) {
      return undefined;
    }
    return { identity, ctimeNs: named.ctimeNs, stamp: `${named.dev}:${named.ino}:${named.ctimeNs}` };
  }

  #accepts(check: () => void): boolean {
    try {
      check();
      return true;
    } catch {
      return false;
    }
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
    // Absent on every POSIX route and every route without a candidate, so
    // those documents and their integrity digests are byte-for-byte unchanged.
    ...(route.windowsDaemonInbox === undefined ? {} : { [WINDOWS_DAEMON_INBOX_KEY]: route.windowsDaemonInbox }),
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

function parseRouteText(text: string, lane: RouteLane): NativeClaudeAttachRoute | ParseFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "malformed";
  }
  if (!isRecord(parsed) || parsed.format !== NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT) return "malformed";
  if (parsed.version !== NATIVE_CLAUDE_ATTACH_ROUTE_VERSION) return "unsupported-version";
  if (!hasRouteKeys(parsed, lane === "windows" ? ROUTE_WINDOWS_OPTIONAL_KEYS : ROUTE_OPTIONAL_KEYS)) return "malformed";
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
  const rawWindowsDaemonInbox = input[WINDOWS_DAEMON_INBOX_KEY];
  const windowsDaemonInbox = copyWindowsDaemonInbox(rawWindowsDaemonInbox, target.providerConversationId);
  if (rawWindowsDaemonInbox !== undefined && windowsDaemonInbox === undefined) return undefined;
  // The two inbox families never coexist: one route names at most one
  // platform's rendezvous, so neither can stand in for the other.
  if (inbox !== undefined && windowsDaemonInbox !== undefined) return undefined;
  return {
    ...target,
    ...(ownerConversationId === undefined ? {} : { ownerConversationId }),
    mcpBootstrap,
    statusBootstrap,
    ...(reviewBootstrap === undefined ? {} : { reviewBootstrap }),
    ...(transcriptPath === undefined ? {} : { transcriptPath }),
    ...(inbox === undefined ? {} : { inbox }),
    ...(windowsDaemonInbox === undefined ? {} : { windowsDaemonInbox }),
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

/**
 * Accept only a complete, exactly-shaped Windows daemon inbox candidate: the
 * established closed Windows grammars (the exact `\\.\pipe\LOCAL\<segment>`
 * endpoint, validated unchanged, and the bounded opaque hook token), plus a
 * canonical lowercase `sessionId` that is this route's own
 * `providerConversationId`. A POSIX socket path never passes, a half triple or
 * an extra field is refused, and a candidate from any other conversation is
 * refused rather than re-labelled. Nothing about a refusal is reported.
 */
function copyWindowsDaemonInbox(
  value: unknown, providerConversationId: string,
): NativeClaudeAttachWindowsDaemonInbox | undefined {
  if (!isRecord(value) || !hasExactKeys(value, WINDOWS_DAEMON_INBOX_KEYS)) return undefined;
  const { sessionId, endpoint, hookToken } = value;
  if (typeof sessionId !== "string" || sessionId !== providerConversationId
    || !CANONICAL_LOWER_UUID_PATTERN.test(sessionId)) return undefined;
  if (!isValidWindowsClaudeDaemonInboxEndpoint(endpoint) || !isValidWindowsClaudeDaemonInboxHookToken(hookToken)) {
    return undefined;
  }
  return { sessionId, endpoint, hookToken };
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

/** Every core route key present, no unknown key, and at most the lane's known optional keys. */
function hasRouteKeys(value: Record<string, unknown>, optional: readonly string[]): boolean {
  const own = Object.keys(value);
  if (own.length < ROUTE_CORE_KEYS.length) return false;
  if (!own.every((key) => ROUTE_CORE_KEYS.includes(key) || optional.includes(key))) return false;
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
