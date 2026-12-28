/**
 * #682: stdio relay entry for the hosted native MCP tool lane.
 *
 * A native Claude or Codex CLI launches this compiled module as its own MCP
 * stdio server child:
 *
 *     node <dist>/session-host/native-mcp-relay.js --bootstrap-file <path>
 *
 * The relay serves MCP over its own stdin/stdout through the existing
 * {@link NativeMcpStdioSession} adapter. That adapter's tool endpoint is a
 * broker-backed lane: one authenticated connection to the host's existing
 * local status broker (./broker, family ./native-mcp-protocol), which
 * delivers each validated operation to the trusted endpoint the host
 * registered for this launch. The relay is pure transport: it holds no tool
 * schemas, decides no ownership, authorizes no tool, and passes no client
 * identity or metadata beyond, on a Claude lane only, the one bounded tool-use
 * matching key the stdio adapter accepted (#682), which is never authority.
 *
 * Credential handling. Only the bootstrap file PATH appears in argv; the
 * token never appears in argv, the environment, stdout, stderr, or an
 * outcome. Before anything else the relay refuses to run when a delegated
 * worker-role marker is present. It then reads the bootstrap exactly once,
 * and only when:
 *
 * - the path is absolute and canonical and passes the same directory walk as
 *   the broker socket check ({@link isProtectedNativeMcpSocketPath}), ending
 *   in a parent that is a real directory private to this user. The walk
 *   accepts the risk of replacement through group-writable operator-managed
 *   ancestors (#1045);
 * - the file is a regular file (never a symlink, FIFO, or device), has a
 *   single link, is owned by this user with no group/other bits (POSIX), is
 *   non-empty and at most {@link MAX_NATIVE_MCP_BOOTSTRAP_BYTES}, is opened
 *   without following links, and keeps the same identity across lstat, open,
 *   and read;
 * - its bytes are strict UTF-8 and exactly the canonical bootstrap encoding.
 *
 * A valid file is then consumed (unlinked after an identity re-check); if it
 * cannot be consumed the relay fails closed. An invalid file is left in place
 * for its owner's cleanup. None of this protects against other processes
 * running as the same user.
 *
 * Continuity (#911). A record carrying `claudeContinuity: true` (only ever a
 * Claude registration the host opted in) or `codexContinuity: true` (only
 * ever a Codex registration the host opted in) passes every check above but
 * is NOT consumed: after the read the path must still name the same
 * single-link regular file, and it is then left in place, so a further stdio
 * server process the native CLI starts from the same configuration (Claude's
 * Agents view, or Codex's one server per loaded thread) or a replacement relay
 * can authenticate too. The file stays owned by launch preparation's lease,
 * whose identity-checked cleanup removes it. Every other record keeps the
 * one-shot consumption, Windows claim included.
 *
 * Windows. Owner-only access cannot be read from Node's mode bits, so the
 * Windows reader proves it with the repository's EXISTING platform permission
 * policy ({@link createPeerStatePermissionPolicy}, the trusted DACL helper in
 * ./network/peer-state-windows-permissions) and nothing else: no new helper,
 * executable, configuration, or fallback, and no proof of any kind is skipped.
 * #921: what it proves is the artifact alone. Before the first file lookup the
 * path must be a canonical local (drive-letter, never UNC or device-namespace)
 * absolute path, and the bootstrap's own directory — the launch directory
 * launch preparation created and proved private — must be a real directory
 * (never a symlink, junction, or other reparse point) of unchanged identity
 * that passes `assertPrivateDirectory`; after the same type, single-link, size,
 * and identity checks as POSIX, the file itself must pass `assertPrivateFile`
 * before it is opened. The directories ABOVE that launch directory are
 * operator-managed (the system temporary directory and whatever is above it)
 * and their access control is never read or classified: no ancestry walk, no
 * owner-controlled or replacement-protected check, and no substitute for one.
 * A policy that cannot prove anything on this host (no
 * trusted helper) is `platform_unverifiable`; any other refusal is
 * `parent_invalid` or `file_invalid`. Every refusal leaves the file in place
 * unread. Because Windows can defer removing a deleted name, the Windows
 * reader consumes through an exclusive hard-link claim
 * ({@link WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}) rather than trusting its unlink.
 *
 * Endpoint trust. The hello carries the token in the relay's first write, so
 * on POSIX the relay first verifies (see {@link isProtectedNativeMcpSocketPath})
 * that the socket path passes its filesystem checks, and otherwise refuses
 * (`unprotected`) without connecting. On Windows
 * the relay dials only the existing broker's generated local named pipe,
 * checked with the protocol's one canonical shape check
 * ({@link isNativeMcpLocalPipeAddress}); anything else (a filesystem path, a
 * remote `\\server\pipe\` name, another namespace) is `unprotected`
 * without connecting. The pipe keeps the broker's existing default access
 * control and token authentication; the relay adds no access policy of its
 * own.
 *
 * Transport truthfulness. The relay connects once with a bounded connect and
 * ready deadline and, except on a continuity lane (below), never
 * reconnects. Each MCP request is sent at most once and never retried. The
 * results distinguish:
 *
 * - not sent (lane closed, request unencodable, or broker `busy`): a fixed
 *   tool error saying nothing ran;
 * - delivered and answered: forwarded as the endpoint answered;
 * - delivered, result too large: a fixed tool error saying effects may have
 *   been applied;
 * - delivered, endpoint failed, or the lane closed while the request was in
 *   flight: a rejection, which the stdio adapter answers with its fixed
 *   "effects are unknown, not retried" error.
 *
 * MCP cancellation aborts locally and sends one `native_mcp_cancel`; the
 * request stays counted until the broker answers or the lane closes. After
 * the lane closes the relay keeps answering MCP with "not sent" errors until
 * its input ends. Startup failures and abnormal stdio closures (anything but
 * a clean input end or intentional disposal) write one closed code to stderr
 * and exit nonzero; nothing else is ever written to stderr.
 *
 * Continuity recovery (#911; Claude, and Codex opted in the same way). On a
 * continuity bootstrap the relay's endpoint is a
 * {@link NativeMcpRecoveringLane}: when it has no broker connection it opens a
 * fresh one under the same registration in a bounded burst (one attempt at a
 * time, exponential backoff, a bounded number of consecutive failures, and the
 * same endpoint-trust check before every hello). A request that may have been
 * sent on the closed connection stays an unknown outcome and is never re-sent;
 * a request that arrives while no connection is up waits a bounded time for
 * the replacement and is then sent once on it, or answered "not sent". A
 * released registration, a gone broker, and a transient fault all refuse a
 * hello silently, so the transport cannot positively tell release apart: an
 * exhausted burst normally leaves the lane dormant (no timer, no background
 * attempt) but open, and the next fresh request starts one new bounded burst.
 * If `tools/list` failed while disconnected, the relay keeps rechecking at
 * the capped delay: a client without a catalog may send no more requests
 * until it receives the relay's rediscovery notification. The failed listing
 * itself is never replayed.
 * A live registration that is only at its connection bound answers `capacity`,
 * and recovery keeps retrying (at the capped delay) instead of counting that
 * toward the burst. An endpoint that currently fails the trust check
 * (`unprotected`: a socket path that fails the POSIX path check, or on
 * Windows anything but the broker's local pipe) is scheduled the same way:
 * nothing is dialed and no credential is sent, but the check is re-run at the
 * capped backoff, so a path whose protection is restored is picked up again
 * without a tool request. Only the end of stdio closes the lane for good. The
 * first open of a continuity relay does not gate stdio: the relay serves MCP
 * at once (so `initialize` never waits on the broker) while that open runs as
 * the recovering lane's first attempt, through the same single open seam
 * every recovery attempt uses; tool requests wait, bounded, for an authenticated connection and
 * are never sent before `ready`. A first open that fails recoverably
 * (unreachable, refused, timeout, capacity, an untrusted endpoint that was
 * never dialed, or a POSIX socket leaf that is absent under a verified private
 * parent) leaves the relay serving and recovering. Only a protocol violation
 * on the first attempt ends a continuity relay; a legacy relay still ends on
 * any failed open, `unprotected` included. A continuity relay advertises
 * `tools.listChanged` and, once a connection after the first attempt is
 * established, sends `notifications/tools/list_changed` (only after the
 * client's `initialized`, as the stdio adapter enforces) so the client
 * rediscovers tools on its own; nothing is replayed.
 *
 * Codex startup catalog (#911). A native Codex client ends an MCP server
 * whose startup `tools/list` fails, and may never relist. A Codex continuity
 * relay therefore also reads, once at startup, the launch's optional private
 * startup catalog: only the fixed name in the bootstrap's own launch
 * directory, under exactly the bootstrap's protection proofs, canonical and
 * bounded, and bound to the bootstrap's Codex `instanceId` and `generation`
 * ({@link readNativeMcpStartupCatalogFile}). It is never consumed. When the
 * relay's FIRST `tools/list` cannot acquire any broker connection before its
 * bounded wait ends (nothing sent) and no connection was ever established,
 * that one listing is answered with the catalog's fixed metadata instead of an
 * error while the broker is unavailable, at connection capacity, or holding
 * its first ready. Once any attempt before the first connection saw `refused`
 * (a released or stale registration) or `protocol`, the failure
 * stands; and right before answering, the relay re-reads the catalog through
 * the same proofs and requires the identical content (the host withdraws the
 * file when it revokes the lane). Everything else is unchanged: cancelled,
 * `busy`, and later listings,
 * a first-attempt protocol failure (which still ends the relay), every
 * dispatched answer, and every call, which still waits for an authenticated
 * connection and is sent at most once. Capped rechecks continue until a live
 * connection is adopted. Claude and legacy relays never read a catalog.
 */

import { Buffer } from "node:buffer";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { basename, dirname, isAbsolute, join, resolve as resolvePath, win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { EXECUTOR_TOOL_CATALOG_ENV, RUNTIME_ROLE_ENV } from "./launch";
import { resolveNativeClaudeAttachRouteCarrier } from "./native-claude-attach-route-carrier";
import {
  CLAUDE_ATTACH_ROUTE_ARG,
  CLAUDE_ATTACH_ROUTE_ENV,
  CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS,
} from "./native-claude-attach-route-relay";
import { readNativeClaudeAttachRoute, type NativeClaudeAttachRoute } from "./native-claude-attach-routing-store";
import type { PeerStatePermissionPolicy } from "./network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "./network/peer-state-permissions";
import { peerStorageRefusalDetail } from "./network/peer-storage-diagnostics";
import {
  MAX_NATIVE_MCP_BOOTSTRAP_BYTES,
  MAX_NATIVE_MCP_CONTROL_FRAME_BYTES,
  MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION,
  MAX_NATIVE_MCP_REQUEST_FRAME_BYTES,
  MAX_NATIVE_MCP_RESPONSE_FRAME_BYTES,
  MAX_NATIVE_MCP_STARTUP_CATALOG_BYTES,
  NativeMcpFrameReader,
  decodeNativeMcpBootstrap,
  decodeNativeMcpServerFrame,
  decodeNativeMcpStartupCatalog,
  encodeNativeMcpClientFrame,
  encodeNativeMcpHello,
  isNativeMcpCodexContinuityBootstrap,
  isNativeMcpContinuityBootstrap,
  isNativeMcpLocalPipeAddress,
  type NativeMcpBootstrap,
  type NativeMcpRequestFrame,
  type NativeMcpResponseFrame,
} from "./native-mcp-protocol";
import {
  NativeMcpStdioSession,
  isValidNativeMcpThreadId,
  isValidNativeMcpToolUseId,
  type NativeMcpCallToolRequest,
  type NativeMcpCallToolResult,
  type NativeMcpListToolsRequest,
  type NativeMcpStdioCloseReason,
  type NativeMcpToolDescriptor,
  type NativeMcpToolEndpoint,
} from "./native-mcp-stdio";
import { SESSION_SPAWN_TOOL_NAME } from "./spawn-tool";
import { isWorkspaceClone } from "./workspace-creation";

/** Codex can only set a server-wide ceiling. Keep its ordinary call budget
 * here, inside that ceiling. Timing grants no authority to dispatch a call. */
export function codexRelayToolTimeoutMs(name: string, args: Record<string, unknown>): number {
  return name === SESSION_SPAWN_TOOL_NAME && isWorkspaceClone(args.createWorkspace) ? 390_000 : 60_000;
}

/** The only accepted argv shape is exactly this flag followed by one absolute path. */
export const NATIVE_MCP_RELAY_BOOTSTRAP_FLAG = "--bootstrap-file";

/**
 * #912: the argv locator of a launch whose credentials live only in its private
 * durable route. A hosted Windows provider fork does not hand this child the
 * host's per-launch environment, so the pointer arrives in the argv the provider
 * reproduces verbatim. The spelling is the one every Claude relay shares.
 */
export { CLAUDE_ATTACH_ROUTE_ARG };

/** The credential channel one relay invocation selects, or the closed refusal. */
export type NativeMcpRelayCredentialArgv =
  /** Not one of the two closed shapes: the relay answers `usage` and does nothing else. */
  | { readonly kind: "usage" }
  /** The channel this relay has always taken: a one-shot bootstrap file. */
  | { readonly kind: "bootstrap"; readonly bootstrapFile: string }
  /** #912: the channel of a launch marked for a durable route — the seed pointer only. */
  | { readonly kind: "route"; readonly seedPath: string };

/**
 * The closed argv contract of this relay, read apart from the environment so it
 * can be proven on its own: exactly one flag and exactly one operand, and never
 * both credential channels in one invocation. The environment marker (#912) is
 * the other half of the route channel and is checked against this by the caller,
 * because two pointers for one launch is a conflict rather than a precedence.
 */
export function selectNativeMcpRelayCredentialArgv(argv: readonly string[]): NativeMcpRelayCredentialArgv {
  // One flag, one NON-EMPTY operand. An empty operand is a missing operand: it
  // names no file and no seed, and it must never reach either reader.
  const operand = (flag: string): string | undefined => {
    if (argv.length !== 2 || argv[0] !== flag || typeof argv[1] !== "string" || argv[1].length === 0) return undefined;
    return argv[1];
  };
  const bootstrapFile = operand(NATIVE_MCP_RELAY_BOOTSTRAP_FLAG);
  if (bootstrapFile !== undefined) {
    // A route marker sitting in the bootstrap operand slot is not a bootstrap
    // path — neither spelling can name a file. Refusing it here matters because
    // the legacy environment route deliberately skips bootstrap-file
    // validation: left as a filename, this ambiguous invocation would let that
    // marker select a credential the host never staged for it.
    if (bootstrapFile === CLAUDE_ATTACH_ROUTE_ARG || bootstrapFile.startsWith(`${CLAUDE_ATTACH_ROUTE_ARG}=`)) {
      return { kind: "usage" };
    }
    return { kind: "bootstrap", bootstrapFile };
  }
  const seedPath = operand(CLAUDE_ATTACH_ROUTE_ARG);
  if (seedPath !== undefined) return { kind: "route", seedPath };
  return { kind: "usage" };
}

/**
 * Suffix of the fixed Windows consumption claim in each launch directory (see
 * {@link windowsNativeMcpClaimPath}). Creating a hard link at that fixed name
 * fails when it already exists, so exactly one reader can own it; it names
 * the same protected file (no second DACL, no byte copy), and lease cleanup
 * knows the one name to check after an interrupted consumption.
 */
export const WINDOWS_NATIVE_MCP_CLAIM_SUFFIX = ".prg-consume-claim";

/** The fixed bootstrap file name launch preparation stages in each private launch directory. */
export const NATIVE_MCP_BOOTSTRAP_FILE_NAME = "native-mcp-bootstrap.json";

/**
 * The one Windows claim slot for a launch directory: a fixed sibling name,
 * never derived from the supplied file name. On a volume with 8.3 names a
 * long name and its short alias reach the same single-link file; a claim
 * keyed by the spelling would give each its own claim and both readers back
 * the deletion race. Keyed by the directory, every spelling contends for the
 * same claim, and lease cleanup checks that same path.
 */
export function windowsNativeMcpClaimPath(bootstrapPath: string): string {
  return join(dirname(bootstrapPath), `${NATIVE_MCP_BOOTSTRAP_FILE_NAME}${WINDOWS_NATIVE_MCP_CLAIM_SUFFIX}`);
}

/**
 * Upper bound for establishing the broker connection. Deliberately long
 * (#836): the session host can be busy for many seconds at startup while it
 * relaunches rows, and the provider already bounds how long it waits for this
 * server, so a short relay deadline only turned a slow startup into a relay
 * that exited after consuming its one-shot bootstrap.
 */
export const NATIVE_MCP_RELAY_CONNECT_TIMEOUT_MS = 120_000;

/** Upper bound for the broker's `ready` after the hello; long for the same reason (#836). */
export const NATIVE_MCP_RELAY_READY_TIMEOUT_MS = 120_000;

/** #911: delay before a continuity lane's first re-establishment attempt. */
export const NATIVE_MCP_RELAY_RECOVERY_INITIAL_DELAY_MS = 250;

/** #911: largest delay between a continuity lane's re-establishment attempts. */
export const NATIVE_MCP_RELAY_RECOVERY_MAX_DELAY_MS = 5000;

/**
 * #911: consecutive failed re-establishment attempts after which a continuity
 * lane's recovery burst ends and the lane normally goes dormant until a fresh
 * request. A failed catalog request while disconnected instead keeps a capped
 * recheck scheduled. A released registration and a gone broker both refuse
 * silently, so exhaustion is never treated as terminal.
 */
export const NATIVE_MCP_RELAY_RECOVERY_MAX_CONSECUTIVE_FAILURES = 8;

/**
 * #911: how long a continuity connection must have stayed up for its loss to
 * restart the backoff; a broker that keeps accepting and then dropping the
 * connection is retried no faster than the maximum delay.
 */
export const NATIVE_MCP_RELAY_RECOVERY_STABLE_MS = 10_000;

/**
 * #911: longest a not-yet-sent request waits for a continuity lane's
 * replacement connection before it is answered "not sent".
 */
export const NATIVE_MCP_RELAY_RECOVERY_SEND_WAIT_MS = 15_000;

/**
 * Upper bound for flushing output already accepted by stdout before the
 * process exits. A client that never reads cannot hold the relay alive.
 */
export const NATIVE_MCP_RELAY_FLUSH_TIMEOUT_MS = 5000;

/**
 * #911/#912 Windows: the bound on one durable-route read when — and only when —
 * the seed pointer arrived as the closed Windows argv locator on a Windows
 * launch. The value was sized for a cold native route read measured on the
 * reviewed fixture at about 1.25–1.28 s from a fresh Node process; the
 * production reader is the direct local Node reader
 * (./native-claude-attach-route-windows-local-read). This
 * lane's own connect/ready ceilings ({@link NATIVE_MCP_RELAY_CONNECT_TIMEOUT_MS},
 * {@link NATIVE_MCP_RELAY_READY_TIMEOUT_MS}) are unchanged. The observer,
 * review, and MCP relays share this one value.
 * Such reads are also single-flight: while one is in flight, a further startup,
 * recovery, or discovery read shares it instead of starting another read.
 */
export const NATIVE_MCP_RELAY_WINDOWS_ARGV_ROUTE_READ_MS = CLAUDE_ATTACH_ROUTE_WINDOWS_ARGV_READ_TIMEOUT_MS;

/** Fixed MCP serverInfo; it carries no host, row, or launch identity. */
export const NATIVE_MCP_RELAY_SERVER_INFO = Object.freeze({ name: "pi-review-gate", version: "1" });

/** Unflushed request bytes the relay may hold toward the broker before refusing new requests as not sent. */
const MAX_RELAY_PENDING_OUTBOUND_BYTES = 2 * MAX_NATIVE_MCP_REQUEST_FRAME_BYTES;

const MAX_BOOTSTRAP_PATH_BYTES = 4096;

const NOT_SENT_CLOSED = "The host tool connection is closed; the call was not sent and nothing ran.";
const NOT_SENT_UNENCODABLE = "The call could not be encoded for the host transport; it was not sent and nothing ran.";
const NOT_SENT_BUSY = "The host is busy; the call was not run.";
const RESULT_WITHHELD = "Tool result withheld: it exceeded the host transport limit. The call was not retried and its effects may have been applied.";

export type NativeMcpBootstrapFileFailure =
  | "platform_unverifiable"
  | "path_invalid"
  | "parent_invalid"
  | "file_invalid"
  | "read_failed"
  | "record_invalid"
  | "consume_failed";

export type NativeMcpBootstrapFileResult =
  | { readonly ok: true; readonly bootstrap: NativeMcpBootstrap }
  | { readonly ok: false; readonly reason: NativeMcpBootstrapFileFailure };

export interface NativeMcpBootstrapFileOptions {
  /**
   * Focused-test seam for the ancestry walk only (it can describe a tree the
   * test cannot build); every file-level check, open, and unlink always uses
   * the real filesystem. Production never passes it.
   */
  readonly ancestryLstat?: (path: string) => NativeMcpPathStats;
  /**
   * Platform selection; defaults to the running platform. Selecting `win32`
   * selects the Windows reader, whose protection proof is the platform
   * permission policy below.
   */
  readonly platform?: NodeJS.Platform;
  /**
   * Test seam for the Windows artifact protection proofs only (the launch
   * directory and the artifact itself — never a directory above them).
   * Production passes nothing
   * and the reader uses {@link createPeerStatePermissionPolicy} for the
   * selected platform (on Windows: the existing trusted DACL helper). Ignored
   * on POSIX, whose proof is the protected-path walk and the owner/mode checks.
   */
  readonly permissions?: PeerStatePermissionPolicy;
  /**
   * Test seam only: runs on the Windows reader after the record was read and
   * decoded and immediately before the exclusive claim, so a test can stand in
   * for a concurrent relay. Production passes nothing; ignored on POSIX.
   */
  readonly beforeWindowsClaim?: () => void;
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function currentUid(): bigint | undefined {
  return typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
}

function privateOwned(stats: BigIntStats, uid: bigint | undefined): boolean {
  return uid !== undefined && stats.uid === uid && (stats.mode & 0o077n) === 0n;
}

/**
 * Reads, validates, and consumes one private per-launch bootstrap file (a
 * continuity record, #911, is read without being consumed). Never
 * throws; every failure is a closed reason that carries no file content.
 */
export function readNativeMcpBootstrapFile(
  path: string,
  options: NativeMcpBootstrapFileOptions = {},
): NativeMcpBootstrapFileResult {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return readWindowsBootstrapFile(path, options.permissions ?? createPeerStatePermissionPolicy({ platform }), options.beforeWindowsClaim);
  }
  if (!isBoundedAbsoluteBootstrapPath(path)) return { ok: false, reason: "path_invalid" };
  const proven = provePosixLaunchFile(path, MAX_NATIVE_MCP_BOOTSTRAP_BYTES, options.ancestryLstat);
  if (!proven.ok) return proven;
  return readAndConsumeBootstrap(path, proven.before);
}

type ProvenLaunchFile =
  | { readonly ok: true; readonly before: BigIntStats; readonly root?: NativeMcpObjectIdentity }
  | { readonly ok: false; readonly reason: NativeMcpBootstrapFileFailure };

/**
 * The POSIX proof shared by the bootstrap reader and (#911) the Codex startup
 * catalog reader, for an already bounded absolute path: before the first file
 * lookup, the directory walk ({@link isProtectedNativeMcpSocketPath}) must
 * accept the path and its private parent (group-writable operator-managed
 * ancestors are accepted with their replacement risk, #1045); the file
 * must then be a private, single-link, non-empty regular file of at most
 * `maxBytes`.
 */
function provePosixLaunchFile(
  path: string,
  maxBytes: number,
  ancestryLstat: ((path: string) => NativeMcpPathStats) | undefined,
): ProvenLaunchFile {
  const uid = currentUid();
  if (uid === undefined || !isProtectedNativeMcpPath(path, { uid, lstat: ancestryLstat })) {
    return { ok: false, reason: "parent_invalid" };
  }
  let before: BigIntStats;
  try {
    before = lstatSync(path, { bigint: true });
  } catch {
    return { ok: false, reason: "file_invalid" };
  }
  if (!isSingleBoundedRegularFile(before, maxBytes) || !privateOwned(before, uid)) {
    return { ok: false, reason: "file_invalid" };
  }
  return { ok: true, before };
}

function isBoundedAbsoluteBootstrapPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && !path.includes("\0") && isAbsolute(path)
    && Buffer.byteLength(path, "utf8") <= MAX_BOOTSTRAP_PATH_BYTES;
}

/** Regular (never a symlink, FIFO, or device), single-link, non-empty, and bounded (by default, the bootstrap bound). */
function isSingleBoundedRegularFile(stats: BigIntStats, maxBytes: number = MAX_NATIVE_MCP_BOOTSTRAP_BYTES): boolean {
  return stats.isFile() && stats.nlink === 1n && stats.size >= 1n && stats.size <= BigInt(maxBytes);
}

/**
 * #921 (review F3): the Windows artifact stamp. An identity match alone binds a
 * DACL proof to an object; it does not show that the object still holds the
 * bytes and the state that were proven. Windows has no mode bits to re-read, so
 * the reader also requires an unchanged size, link count, modification time, and
 * change time — on the pathname after the proof and on the very descriptor used
 * to read, before and after the bytes. POSIX never calls this: its mode and uid
 * re-reads are its own stamp.
 */
function sameWindowsLaunchFileStamp(before: BigIntStats, current: BigIntStats, maxBytes: number): boolean {
  return isSingleBoundedRegularFile(current, maxBytes) && sameIdentity(before, current)
    && before.size === current.size && before.nlink === current.nlink
    && before.mtimeNs === current.mtimeNs && before.ctimeNs === current.ctimeNs;
}

/**
 * True for a canonical local absolute path in this host's own path flavor:
 * absolute, already resolved, bounded, free of control characters, and — so a
 * Windows path can only name a local drive object — never a UNC (`\\server`)
 * or device-namespace (`\\?\`, `\\.\`) path. Shared with launch
 * preparation, which stages exactly such a path.
 *
 * On Windows the spelling must also be unambiguous: Node's filesystem calls
 * address names literally, while the existing DACL helper hands the ordinary
 * path to .NET, which normalizes it. A component with a trailing dot or space,
 * a reserved device name (`NUL`, `COM1`, …), or a stream/wildcard character
 * could therefore make the helper prove a different object than the one Node
 * stages or consumes, and Node's own before/after identity checks would not
 * notice. Such paths are refused before any policy call. `platform` selects
 * the spelling rule (default: this host's).
 */
export function isCanonicalLocalNativeMcpPath(path: unknown, platform: NodeJS.Platform = process.platform): path is string {
  if (platform === "win32") {
    // Node filesystem calls and the DACL helper must interpret the same name.
    if (typeof path !== "string" || !/^[A-Za-z]:\\/u.test(path) || /[\u0000-\u001f\u007f]/u.test(path)
      || Buffer.byteLength(path, "utf8") > MAX_BOOTSTRAP_PATH_BYTES || win32.resolve(path) !== path) return false;
    return path.slice(3).split("\\").every((part) =>
      !/[<>:"\/|?*]|[. ]$/u.test(part)
      && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/iu.test(part.split(".", 1)[0]!.trimEnd()));
  }
  if (!isBoundedAbsoluteBootstrapPath(path) || /[\u0000-\u001f\u007f]/u.test(path)) return false;
  if (path.startsWith("\\\\") || path.startsWith("//") || path.startsWith("\\/") || path.startsWith("/\\")) return false;
  return resolvePath(path) === path;
}

/** One existing platform-policy proof; the policy's own refusal class, or `undefined` on success. */
function policyRefusal(check: () => void): "unsupported" | "refused" | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    return peerStorageRefusalDetail(error)?.reason === "protection-unsupported" ? "unsupported" : "refused";
  }
}

/**
 * #921 (review F1/F2): the identity Node itself observed for one artifact
 * object, passed to every Windows artifact proof so the policy binds its native
 * handle to THAT object and refuses before touching anything else. It is Node's
 * own `lstat`/`fstat` pair — a volume serial and file id on Windows — never a
 * path, a name, or anything derived from an ancestor.
 */
export interface NativeMcpObjectIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * The identity of an entry Node just observed — from `lstat`, `fstat`, or a
 * recorded descriptor of the same object (the only identity a proof may be
 * given). Nothing is resolved from a path here.
 */
export function nativeMcpObjectIdentity(stats: { readonly dev: bigint; readonly ino: bigint }): NativeMcpObjectIdentity {
  return { dev: stats.dev, ino: stats.ino };
}

/**
 * The identity-bound artifact proofs the native MCP consumer needs, declared
 * structurally (read through one comparable cast, never declared as part of the
 * shared interface here) so this lane compiles against a policy that already
 * provides them and against one that does not. They are the ONLY directory and file
 * proofs this lane makes: the policy's Network-lane `assertPrivateDirectory`
 * and `assertPrivateFile` take a bare path and so cannot attest which object
 * they described. A policy without them proves nothing here.
 */
interface WindowsArtifactPermissionProofs {
  /** Proves a private DACL on exactly the directory `expected` denotes. */
  assertPrivateArtifactDirectory?: (path: string, expected: NativeMcpObjectIdentity) => void;
  /** Proves a private DACL on exactly the regular file `expected` denotes. */
  assertPrivateArtifactFile?: (path: string, expected: NativeMcpObjectIdentity) => void;
  /**
   * Consumes exactly the file `file` inside the exact directory `root`, through
   * the same exclusive claim this lane has always used (#921 review pass 5 F3):
   * true only when the very object that was read is gone. It binds to those two
   * identities rather than to whatever the names denote later, touches nothing
   * outside the artifact, and grants no new access.
   */
  consumePrivateArtifactFile?: (
    path: string, root: NativeMcpObjectIdentity, file: NativeMcpObjectIdentity,
  ) => boolean;
}

/**
 * Proves, with the EXISTING platform permission policy only, that no
 * untrusted principal can replace any component of `directory`'s path:
 * walking from the drive root down to `directory` itself, each component must
 * be a real directory (`lstat` never follows a symlink or junction), must pass
 * its policy proof, and must still be the same directory after that proof.
 * Top-down order means each component is proved only after its parent proved
 * that its existing entries cannot be replaced.
 *
 * NOT the native MCP lane (#921): neither Windows launch preparation nor the
 * Windows bootstrap/catalog reader calls this any more — operator-managed
 * ancestry is not inspected there, and no replacement check exists. It remains
 * only for the callers that still prove a state-object root of their own (see
 * ./native-claude-attach-routing-store) and is not extended to anything new.
 *
 * Two rules, by role. `directory` itself — the immediate artifact parent, in
 * which a private root is created — must pass the unchanged
 * `assertOwnerControlledDirectory` (current-account authority; any reparse
 * point and any untrusted write, append, delete, delete-child, permission, or
 * ownership right, inherit-only included, refuses). Every higher component —
 * the drive root included — already exists, nothing is ever created in it,
 * and it only has to be protected against replacement, so it must pass the
 * policy's read-only `assertReplacementProtectedAncestor` (an OS-owned drive
 * root or profiles directory qualifies; a reparse point and any untrusted
 * replacement, delete, permission, ownership, or unknown right still refuse).
 * A policy without that proof gets the stricter owner-controlled rule there
 * too. Nothing is assumed for any component. `directory` must be a canonical
 * local absolute path. Never throws: `unsupported` when the policy cannot
 * prove anything on this host, `refused` for anything else.
 */
export function proveWindowsNativeMcpAncestry(
  directory: string,
  permissions: PeerStatePermissionPolicy,
): "proven" | "unsupported" | "refused" {
  if (!isCanonicalLocalNativeMcpPath(directory)) return "refused";
  const components: string[] = [];
  for (let current = directory; ; current = dirname(current)) {
    components.push(current);
    if (dirname(current) === current) break;
  }
  components.reverse();
  for (const component of components) {
    let before: BigIntStats;
    try {
      before = lstatSync(component, { bigint: true });
    } catch {
      return "refused";
    }
    if (before.isSymbolicLink() || !before.isDirectory()) return "refused";
    // Method selection stays inside the refusal wrapper: a policy whose lookup
    // throws is a closed refusal, never an escaped exception.
    const refusal = policyRefusal(() => {
      if (component === directory) return permissions.assertOwnerControlledDirectory(component);
      if (typeof permissions.assertReplacementProtectedAncestor === "function") {
        return permissions.assertReplacementProtectedAncestor(component);
      }
      return permissions.assertOwnerControlledDirectory(component);
    });
    if (refusal !== undefined) return refusal;
    try {
      const after = lstatSync(component, { bigint: true });
      if (after.isSymbolicLink() || !after.isDirectory() || !sameIdentity(before, after)) return "refused";
    } catch {
      return "refused";
    }
  }
  return "proven";
}

/**
 * The Windows reader: the same file-level rules as POSIX, with owner-only
 * access proven by the existing platform permission policy instead of mode
 * bits. The chain is the one launch preparation established — a private
 * bootstrap directory, a private bootstrap file — and every proof
 * runs before the file is opened. Directories above the bootstrap's own
 * directory are operator-managed and are never inspected (#921).
 *
 * Every artifact proof is bound to the exact object: each call carries the
 * identity Node observed for that entry (#921 review F2), so a proof can never
 * describe some other object the same name happened to denote at that moment,
 * and the read below is only entered with a descriptor that matches the
 * identity that was proven. A policy without these identity-bound artifact
 * proofs proves nothing here, and the answer is `platform_unverifiable`.
 */
function readWindowsBootstrapFile(
  path: string,
  permissions: PeerStatePermissionPolicy,
  beforeClaim?: () => void,
): NativeMcpBootstrapFileResult {
  // A claim name is never itself a bootstrap.
  if (!isCanonicalLocalNativeMcpPath(path) || path.toLowerCase().endsWith(WINDOWS_NATIVE_MCP_CLAIM_SUFFIX)) {
    return { ok: false, reason: "path_invalid" };
  }
  const proven = proveWindowsLaunchFile(path, MAX_NATIVE_MCP_BOOTSTRAP_BYTES, permissions);
  if (!proven.ok) return proven;
  const before = proven.before;
  return readAndConsumeBootstrap(path, before, (): boolean => {
    beforeClaim?.();
    return consumeWindowsBootstrap(path, before, proven.root, permissions);
  }, true);
}

/**
 * The Windows proof chain shared by the bootstrap reader and (#911) the Codex
 * startup catalog reader, for an already canonical local path: a private launch
 * directory of unchanged identity, and a private, single-link, non-empty regular
 * file of at most `maxBytes`, every proof before the file is opened. Nothing
 * above the launch directory is inspected (#921): its access control is
 * operator-managed, and the artifact's own private DACL is the whole proof.
 */
function proveWindowsLaunchFile(path: string, maxBytes: number, permissions: PeerStatePermissionPolicy): ProvenLaunchFile {
  const parent = dirname(path);
  // Lexical depth only — no filesystem and no ACL lookup: the launch directory
  // must itself sit inside a directory, so a bootstrap placed directly in a
  // Windows drive root is refused here, before any policy dispatch
  // (#921 review pass 5 F4).
  if (parent === path || dirname(parent) === parent) return { ok: false, reason: "parent_invalid" };
  const proofs = permissions as WindowsArtifactPermissionProofs;
  // Both are policy METHODS, not standalone functions: the receiver is kept (the
  // calls below use `.call(permissions, …)`), and a policy whose member lookup
  // itself fails is the reader's existing closed answer, never an escaped
  // exception.
  let foundDirectory: WindowsArtifactPermissionProofs["assertPrivateArtifactDirectory"];
  let foundFile: WindowsArtifactPermissionProofs["assertPrivateArtifactFile"];
  try {
    foundDirectory = proofs.assertPrivateArtifactDirectory;
    foundFile = proofs.assertPrivateArtifactFile;
  } catch {
    return { ok: false, reason: "platform_unverifiable" };
  }
  if (typeof foundDirectory !== "function" || typeof foundFile !== "function") {
    return { ok: false, reason: "platform_unverifiable" };
  }
  // Narrowed const bindings, so the refusal wrappers below see functions.
  const provePrivateDirectory = foundDirectory;
  const provePrivateFile = foundFile;
  let parentBefore: BigIntStats;
  let rootIdentity: NativeMcpObjectIdentity | undefined;
  try {
    parentBefore = lstatSync(parent, { bigint: true });
    if (parentBefore.isSymbolicLink() || !parentBefore.isDirectory()) return { ok: false, reason: "parent_invalid" };
  } catch {
    return { ok: false, reason: "parent_invalid" };
  }
  const parentRefusal = policyRefusal(() => provePrivateDirectory.call(permissions, parent, nativeMcpObjectIdentity(parentBefore)));
  if (parentRefusal !== undefined) {
    return { ok: false, reason: parentRefusal === "unsupported" ? "platform_unverifiable" : "parent_invalid" };
  }
  try {
    const parentAfter = lstatSync(parent, { bigint: true });
    if (parentAfter.isSymbolicLink() || !parentAfter.isDirectory() || !sameIdentity(parentBefore, parentAfter)) {
      return { ok: false, reason: "parent_invalid" };
    }
    rootIdentity = nativeMcpObjectIdentity(parentAfter);
  } catch {
    return { ok: false, reason: "parent_invalid" };
  }
  let before: BigIntStats;
  try {
    before = lstatSync(path, { bigint: true });
  } catch {
    return { ok: false, reason: "file_invalid" };
  }
  if (!isSingleBoundedRegularFile(before, maxBytes)) return { ok: false, reason: "file_invalid" };
  const fileRefusal = policyRefusal(() => provePrivateFile.call(permissions, path, nativeMcpObjectIdentity(before)));
  if (fileRefusal !== undefined) {
    return { ok: false, reason: fileRefusal === "unsupported" ? "platform_unverifiable" : "file_invalid" };
  }
  // The proof attested the identity above; before the read opens the name it
  // must still denote that same object with the same stamp (#921 review F3).
  try {
    const after = lstatSync(path, { bigint: true });
    if (!sameWindowsLaunchFileStamp(before, after, maxBytes)) return { ok: false, reason: "file_invalid" };
  } catch {
    return { ok: false, reason: "file_invalid" };
  }
  return { ok: true, before, root: rootIdentity };
}

/**
 * The Windows consumption: an exclusive claim, then removal. Windows can defer
 * removing a deleted name until the deleting handle closes, so two readers
 * that both read the record could each see their own delete succeed; a
 * successful unlink therefore proves nothing about being the only consumer.
 * Instead the reader first creates a hard link at the launch directory's
 * fixed claim path ({@link windowsNativeMcpClaimPath}),
 * which fails when that name already exists (another reader holds the claim)
 * or when the bootstrap is gone or pending deletion (another reader already
 * consumed it). Only the one claim holder removes the bootstrap and then its
 * claim; it returns true only when both names were removed while still naming
 * the inode that was read. An interrupted claim is left for lease cleanup,
 * which removes it only when it is still a link to the recorded bootstrap.
 *
 * #921 review pass 5 F3: on Windows the claim and both removals are the policy's
 * own operation, bound to the identity of the proven launch directory and of the
 * exact file that was read, so a replacement at either name cannot make the
 * removal delete something else, and nothing outside the artifact is touched. A
 * policy that does not expose it consumes nothing: the reader answers its closed
 * failure and the record stays for the owner's lease.
 */
function consumeWindowsBootstrap(
  path: string,
  before: BigIntStats,
  root: NativeMcpObjectIdentity | undefined,
  permissions: PeerStatePermissionPolicy,
): boolean {
  if (root === undefined) return false;
  const proofs = permissions as WindowsArtifactPermissionProofs;
  let consumeFile: WindowsArtifactPermissionProofs["consumePrivateArtifactFile"];
  try {
    consumeFile = proofs.consumePrivateArtifactFile;
  } catch {
    return false;
  }
  if (typeof consumeFile !== "function") return false;
  try {
    return consumeFile.call(permissions, path, root, nativeMcpObjectIdentity(before)) === true;
  } catch {
    // Any refusal is the same closed answer: nothing was consumed.
    return false;
  }
}

/**
 * Shared tail of both readers, entered only after every protection proof for
 * `path` passed against the entry observed as `before`: open without following
 * links, require the same identity and size, read at most the bound, decode
 * the canonical record, then consume exactly the inode that was read. The read
 * descriptor is closed before the unlink, so no handle of this reader is ever
 * open across the consumption (Windows defers deleting an open file). POSIX
 * consumes with an identity-checked unlink; the Windows reader passes
 * `consume`, its exclusive claim ({@link consumeWindowsBootstrap}). A Claude
 * or Codex continuity record (#911) is never consumed: only its identity is
 * re-checked.
 */
function readAndConsumeBootstrap(
  path: string,
  before: BigIntStats,
  consume?: () => boolean,
  matchWindowsStamp = false,
): NativeMcpBootstrapFileResult {
  const read = readProvenLaunchFileText(path, before, MAX_NATIVE_MCP_BOOTSTRAP_BYTES, matchWindowsStamp);
  if (!read.ok) return read;
  const text = read.text;
  const bootstrap = decodeNativeMcpBootstrap(text);
  if (!bootstrap) return { ok: false, reason: "record_invalid" };
  if (isNativeMcpContinuityBootstrap(bootstrap)) {
    // #911: an opted-in Claude or Codex record is read, never consumed, on every
    // platform. The path must still name the very single-link regular file
    // that was proven and read; the owner's lease removes it at cleanup.
    try {
      const after = lstatSync(path, { bigint: true });
      if (!sameIdentity(before, after) || !isSingleBoundedRegularFile(after) || after.size !== before.size) {
        return { ok: false, reason: "file_invalid" };
      }
    } catch {
      return { ok: false, reason: "file_invalid" };
    }
    return { ok: true, bootstrap };
  }
  if (consume !== undefined) return consume() ? { ok: true, bootstrap } : { ok: false, reason: "consume_failed" };
  // Read once: remove exactly the inode that was read, or fail closed.
  try {
    const after = lstatSync(path, { bigint: true });
    if (!sameIdentity(before, after)) return { ok: false, reason: "consume_failed" };
    unlinkSync(path);
  } catch {
    return { ok: false, reason: "consume_failed" };
  }
  return { ok: true, bootstrap };
}

/**
 * The shared read step, entered only after every protection proof for `path`
 * passed against the entry observed as `before`: open without following
 * links (and without blocking), require the same identity and size, read at
 * most `maxBytes`, close the descriptor, and decode strict UTF-8 (a leading
 * BOM is kept, so a canonical comparison refuses it).
 */
function readProvenLaunchFileText(
  path: string,
  before: BigIntStats,
  maxBytes: number,
  matchWindowsStamp = false,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: NativeMcpBootstrapFileFailure } {
  let bytes: Buffer;
  let fd: number | undefined;
  try {
    // No-follow and non-blocking, so a swapped-in symlink or FIFO can neither
    // redirect nor hang the read.
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameIdentity(before, opened) || opened.size !== before.size) return { ok: false, reason: "file_invalid" };
    // #921 review F3: on Windows the descriptor used for the read must match the
    // stamp the proof was taken against, not just the identity and length.
    if (matchWindowsStamp && !sameWindowsLaunchFileStamp(before, opened, maxBytes)) return { ok: false, reason: "file_invalid" };
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    for (;;) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) return { ok: false, reason: "file_invalid" };
    }
    if (BigInt(total) !== before.size) return { ok: false, reason: "file_invalid" };
    // A change while the bytes were being read is a change to what was proven.
    if (matchWindowsStamp && !sameWindowsLaunchFileStamp(before, fstatSync(fd, { bigint: true }), maxBytes)) {
      return { ok: false, reason: "file_invalid" };
    }
    bytes = buffer.subarray(0, total);
  } catch {
    return { ok: false, reason: "read_failed" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The read outcome is already decided.
      }
    }
  }
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { ok: false, reason: "record_invalid" };
  }
}

/** #911: the fixed startup catalog file name launch preparation may stage beside a Codex continuity bootstrap. */
export const NATIVE_MCP_STARTUP_CATALOG_FILE_NAME = "native-mcp-startup-catalog.json";

export type NativeMcpStartupCatalogFileResult =
  | { readonly ok: true; readonly tools: readonly NativeMcpToolDescriptor[] }
  | { readonly ok: false; readonly reason: NativeMcpBootstrapFileFailure | "not_applicable" | "mismatch" };

/**
 * #911: reads the Codex startup catalog staged beside an already validated
 * Codex continuity bootstrap. Never throws and never consumes or changes the
 * file (the launch lease removes it). Refused before any file access, as
 * `not_applicable`: every other bootstrap (Claude, legacy Codex), and a
 * bootstrap path that is not the launch directory's fixed bootstrap name; the
 * catalog path is only ever that same private directory's fixed catalog name,
 * never a path from argv or the record. The catalog then needs exactly the
 * bootstrap's protection proofs (the same private directory,
 * private single-link regular file, no-follow identity-checked read) with its
 * own size bound, strict UTF-8, the canonical encoding, and the same Codex
 * `instanceId` and `generation` as the bootstrap (`mismatch` otherwise).
 * After decoding, the name must still identify the same unchanged file (same
 * identity, size, and ctime; on POSIX still writable), so a catalog the host
 * unlinked or emptied while it was being read is refused. An
 * absent catalog is `file_invalid`, exactly like any other unusable file:
 * there is no startup fallback then.
 */
export function readNativeMcpStartupCatalogFile(
  bootstrapPath: string,
  bootstrap: NativeMcpBootstrap,
  options: NativeMcpBootstrapFileOptions = {},
): NativeMcpStartupCatalogFileResult {
  const platform = options.platform ?? process.platform;
  if (!isNativeMcpCodexContinuityBootstrap(bootstrap)) return { ok: false, reason: "not_applicable" };
  const pathFlavor = platform === "win32" ? win32 : { basename, dirname, join };
  if (typeof bootstrapPath !== "string" || pathFlavor.basename(bootstrapPath) !== NATIVE_MCP_BOOTSTRAP_FILE_NAME) {
    return { ok: false, reason: "not_applicable" };
  }
  const path = pathFlavor.join(pathFlavor.dirname(bootstrapPath), NATIVE_MCP_STARTUP_CATALOG_FILE_NAME);
  let proven: ProvenLaunchFile;
  if (platform === "win32") {
    if (!isCanonicalLocalNativeMcpPath(path, platform)) return { ok: false, reason: "path_invalid" };
    proven = proveWindowsLaunchFile(path, MAX_NATIVE_MCP_STARTUP_CATALOG_BYTES,
      options.permissions ?? createPeerStatePermissionPolicy({ platform }));
  } else {
    if (!isBoundedAbsoluteBootstrapPath(path)) return { ok: false, reason: "path_invalid" };
    proven = provePosixLaunchFile(path, MAX_NATIVE_MCP_STARTUP_CATALOG_BYTES, options.ancestryLstat);
  }
  if (!proven.ok) return proven;
  const read = readProvenLaunchFileText(path, proven.before, MAX_NATIVE_MCP_STARTUP_CATALOG_BYTES, platform === "win32");
  if (!read.ok) return read;
  const catalog = decodeNativeMcpStartupCatalog(read.text);
  if (catalog === undefined) return { ok: false, reason: "record_invalid" };
  if (catalog.backend !== bootstrap.backend || catalog.instanceId !== bootstrap.instanceId
    || catalog.generation !== bootstrap.generation) {
    return { ok: false, reason: "mismatch" };
  }
  // After decoding, the name must still identify the very file that was read,
  // unchanged (an open descriptor stays readable after the host unlinks or
  // empties the file at withdrawal), and on POSIX it must still be writable
  // storage of ours.
  try {
    if (platform !== "win32") accessSync(path, fsConstants.W_OK);
    const current = lstatSync(path, { bigint: true });
    if (!sameIdentity(proven.before, current)
      || !isSingleBoundedRegularFile(current, MAX_NATIVE_MCP_STARTUP_CATALOG_BYTES)
      || current.size !== proven.before.size || current.ctimeNs !== proven.before.ctimeNs) {
      return { ok: false, reason: "file_invalid" };
    }
  } catch {
    return { ok: false, reason: "file_invalid" };
  }
  return { ok: true, tools: catalog.tools.map((tool) => ({ ...tool })) };
}

/** True when any casing of a delegated worker-role marker is present, whatever its value. */
export function hasNativeMcpWorkerRoleMarker(env: NodeJS.ProcessEnv): boolean {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === RUNTIME_ROLE_ENV || upper === EXECUTOR_TOOL_CATALOG_ENV) return true;
  }
  return false;
}

type LaneResponse =
  | { readonly kind: "response"; readonly frame: NativeMcpResponseFrame }
  | { readonly kind: "not_sent"; readonly reason: "closed" | "unencodable" | "busy" }
  | { readonly kind: "lost" };

/** Thrown into the stdio adapter for a delivered-but-unknown outcome; its message never reaches the client. */
class NativeMcpLaneOutcomeUnknown extends Error {}

/**
 * The broker-backed endpoint behind the stdio adapter: one authenticated
 * connection, strictly increasing request seqs, at most one send per
 * request, and no reconnect.
 */
export class NativeMcpBrokerLane implements NativeMcpRelayLane {
  /** Settles once when the lane closes for any reason. */
  readonly closed: Promise<void>;
  readonly #socket: Socket;
  readonly #reader = new NativeMcpFrameReader(MAX_NATIVE_MCP_RESPONSE_FRAME_BYTES);
  readonly #pending = new Map<number, (response: LaneResponse) => void>();
  #nextSeq = 1;
  #closedFlag = false;
  #resolveClosed!: () => void;
  /** #682: forward the Claude tool-use matching key only on an authenticated Claude lane. */
  readonly #forwardClaudeToolUseId: boolean;
  /** #839: forward the Codex thread matching key only on an authenticated Codex lane. */
  readonly #forwardCodexThreadId: boolean;

  /**
   * Takes ownership of a socket on which `ready` was already received and nothing
   * else. `forwardClaudeToolUseId` is true only when the authenticated bootstrap's
   * backend is Claude, and `forwardCodexThreadId` only when it is Codex; every
   * other lane sends exactly the frames it always did.
   */
  constructor(socket: Socket, forwardClaudeToolUseId = false, forwardCodexThreadId = false) {
    this.#socket = socket;
    this.#forwardClaudeToolUseId = forwardClaudeToolUseId === true;
    this.#forwardCodexThreadId = forwardCodexThreadId === true && !this.#forwardClaudeToolUseId;
    this.closed = new Promise((resolve) => { this.#resolveClosed = resolve; });
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.on("error", () => this.close());
    socket.on("close", () => this.close());
    socket.on("end", () => this.close());
    if (socket.destroyed) queueMicrotask(() => this.close());
  }

  get isClosed(): boolean {
    return this.#closedFlag;
  }

  /** Requests whose broker answer has not arrived. */
  get pendingCount(): number {
    return this.#pending.size;
  }

  /** Closes the lane; every in-flight request becomes an unknown outcome. */
  close(): void {
    if (this.#closedFlag) return;
    this.#closedFlag = true;
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    try {
      this.#socket.destroy();
    } catch {
      // Already closing.
    }
    for (const settle of pending) settle({ kind: "lost" });
    this.#resolveClosed();
  }

  async listTools(request: NativeMcpListToolsRequest): Promise<readonly NativeMcpToolDescriptor[]> {
    const response = await this.#request((seq) => ({ version: 1, type: "native_mcp_request", seq, op: "list" }), request.signal);
    if (response.kind === "response" && response.frame.outcome === "result" && Array.isArray(response.frame.result.tools)) {
      // The stdio adapter applies the generic tool shape check.
      return response.frame.result.tools as NativeMcpToolDescriptor[];
    }
    throw new NativeMcpLaneOutcomeUnknown("tool list unavailable");
  }

  async callTool(request: NativeMcpCallToolRequest): Promise<NativeMcpCallToolResult | undefined> {
    const { name, signal } = request;
    const args = request.arguments;
    // The one bounded tool-use matching key (#682) crosses only on a Claude lane
    // and only when the stdio adapter accepted it; it is never authority.
    const toolUseId = this.#forwardClaudeToolUseId && isValidNativeMcpToolUseId(request.toolUseId)
      ? request.toolUseId
      : undefined;
    // Likewise the one bounded thread matching key (#839) crosses only on a Codex lane.
    const threadId = this.#forwardCodexThreadId && isValidNativeMcpThreadId(request.threadId)
      ? request.threadId
      : undefined;
    const response = await this.#request(
      (seq) => ({
        version: 1,
        type: "native_mcp_request",
        seq,
        op: "call",
        name,
        arguments: args,
        ...(toolUseId === undefined ? {} : { toolUseId }),
        ...(threadId === undefined ? {} : { threadId }),
      }),
      signal,
    );
    if (response.kind === "not_sent") {
      const text = response.reason === "closed" ? NOT_SENT_CLOSED : response.reason === "busy" ? NOT_SENT_BUSY : NOT_SENT_UNENCODABLE;
      return { content: [{ type: "text", text }], isError: true };
    }
    if (response.kind === "lost") throw new NativeMcpLaneOutcomeUnknown("lane closed with the call in flight");
    const frame = response.frame;
    if (frame.outcome === "result") return frame.result as unknown as NativeMcpCallToolResult;
    switch (frame.code) {
      case "unknown_tool":
        return undefined;
      case "busy":
        return { content: [{ type: "text", text: NOT_SENT_BUSY }], isError: true };
      case "result_too_large":
        return { content: [{ type: "text", text: RESULT_WITHHELD }], isError: true };
      default:
        throw new NativeMcpLaneOutcomeUnknown("endpoint failed");
    }
  }

  #request(build: (seq: number) => NativeMcpRequestFrame, signal: AbortSignal): Promise<LaneResponse> {
    if (this.#closedFlag || this.#socket.destroyed) return Promise.resolve({ kind: "not_sent", reason: "closed" });
    if (signal.aborted) return Promise.resolve({ kind: "not_sent", reason: "closed" });
    // The per-lane bound holds at this endpoint boundary for every caller, not
    // only behind the stdio adapter: refused before a seq is used or a byte sent.
    if (this.#pending.size >= MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION) return Promise.resolve({ kind: "not_sent", reason: "busy" });
    const seq = this.#nextSeq;
    let line: string;
    try {
      line = encodeNativeMcpClientFrame(build(seq));
    } catch {
      return Promise.resolve({ kind: "not_sent", reason: "unencodable" });
    }
    if (this.#socket.writableLength + Buffer.byteLength(line, "utf8") > MAX_RELAY_PENDING_OUTBOUND_BYTES) {
      return Promise.resolve({ kind: "not_sent", reason: "busy" });
    }
    this.#nextSeq += 1;
    return new Promise<LaneResponse>((resolve) => {
      const onAbort = (): void => {
        // One cancel per request; the request stays pending until answered.
        if (!this.#closedFlag && this.#pending.has(seq)) this.#send(encodeNativeMcpClientFrame({ version: 1, type: "native_mcp_cancel", seq }));
      };
      this.#pending.set(seq, (response) => {
        signal.removeEventListener("abort", onAbort);
        resolve(response);
      });
      signal.addEventListener("abort", onAbort, { once: true });
      // From here on the request may have been delivered: a failure is "lost", never "not sent".
      this.#send(line);
    });
  }

  #send(line: string): void {
    if (this.#closedFlag) return;
    try {
      // UTF-8 bytes, never a string, so `writableLength` (checked before each
      // request) is measured in the same unit as the request cap.
      this.#socket.write(Buffer.from(line, "utf8"));
    } catch {
      this.close();
    }
  }

  #onData(chunk: Buffer): void {
    if (this.#closedFlag) return;
    const result = this.#reader.push(chunk, (line) => this.#onLine(line));
    if (result === "overflow" || result === "invalid_utf8") this.close();
  }

  #onLine(line: string): boolean {
    const frame = decodeNativeMcpServerFrame(line);
    if (!frame || frame.type !== "native_mcp_response") {
      this.close();
      return false;
    }
    const settle = this.#pending.get(frame.seq);
    if (!settle) {
      // An uncorrelated or duplicate answer means the stream is untrustworthy.
      this.close();
      return false;
    }
    this.#pending.delete(frame.seq);
    settle({ kind: "response", frame });
    return !this.#closedFlag;
  }
}

/**
 * `unprotected`: the endpoint failed the platform trust check, so the hello
 * (which carries the bearer token) was never sent.
 * `capacity` (#911, Claude or Codex continuity bootstraps only): the broker
 * authenticated the hello but its registration is at its concurrent bound, a
 * temporary refusal; on any other bootstrap that frame is a `protocol` error.
 */
export type NativeMcpLaneOpenFailure = "unprotected" | "unreachable" | "refused" | "timeout" | "protocol" | "capacity";

/** The stat fields the socket-path walk reads; injectable for focused tests. */
export interface NativeMcpPathStats {
  readonly uid: bigint;
  readonly mode: bigint;
  isDirectory(): boolean;
  isSocket(): boolean;
}

export interface NativeMcpSocketPathCheckOptions {
  /** No-follow stat; defaults to `lstatSync(path, { bigint: true })`. */
  readonly lstat?: (path: string) => NativeMcpPathStats;
  /** Defaults to this process's uid. */
  readonly uid?: bigint;
}

/**
 * True when a POSIX broker socket path passes the checks below. Group write
 * on operator-managed ancestors is accepted with its replacement risk (#1045).
 * Walking from `/` down to the socket's directory:
 *
 * - every component must be a real directory (never a symlink), owned by
 *   root or this user;
 * - a component must not sit in a parent that is other-writable unless that
 *   parent is sticky (others cannot rename entries they do not own) or an
 *   ancestor already shields it: once a component owned by this user grants
 *   no group/other permission at all, other users cannot search through it
 *   to rename entries below it directly. Group write on an
 *   ancestor is accepted (#1045): directories outside this product's control,
 *   such as `~/.pi` under a umask of 0002, are the operator's to secure, just
 *   as ssh accepts a private `~/.ssh` under a group-writable home;
 * - the socket's own directory must be private to this user, and the socket
 *   must be a socket owned by this user.
 *
 * Root and this user are trusted by construction. Never throws.
 */
export function isProtectedNativeMcpSocketPath(socketPath: string, options: NativeMcpSocketPathCheckOptions = {}): boolean {
  return nativeMcpSocketPathTrust(socketPath, options) === "protected";
}

/**
 * #911: the POSIX socket-path check with one extra distinction: `absent` means
 * every directory passed the full {@link isProtectedNativeMcpSocketPath} walk
 * (the socket's own directory is private to this user) and only the socket
 * leaf does not exist (`ENOENT`). Nothing may be dialed then either; only a
 * continuity relay treats it as temporary unavailability. Never throws.
 */
export function nativeMcpSocketPathTrust(
  socketPath: string,
  options: NativeMcpSocketPathCheckOptions = {},
): "protected" | "absent" | "unprotected" {
  return nativeMcpPathTrust(socketPath, options, (leaf, uid) => leaf.isSocket() && leaf.uid === uid);
}

/**
 * The shared root-to-parent walk behind both the socket check and the
 * bootstrap reader; `checkLeaf` adds the leaf rule (the reader applies its own
 * file-level checks afterwards). Never throws.
 */
function isProtectedNativeMcpPath(
  filePath: string,
  options: NativeMcpSocketPathCheckOptions,
  checkLeaf?: (leaf: NativeMcpPathStats, uid: bigint) => boolean,
): boolean {
  return nativeMcpPathTrust(filePath, options, checkLeaf) === "protected";
}

/** The walk itself; `absent` only when every directory passed and the leaf lstat failed with ENOENT. */
function nativeMcpPathTrust(
  filePath: string,
  options: NativeMcpSocketPathCheckOptions,
  checkLeaf?: (leaf: NativeMcpPathStats, uid: bigint) => boolean,
): "protected" | "absent" | "unprotected" {
  const uid = options.uid ?? currentUid();
  const lstat = options.lstat ?? ((path: string): NativeMcpPathStats => lstatSync(path, { bigint: true }));
  if (uid === undefined || typeof filePath !== "string" || !isAbsolute(filePath) || resolvePath(filePath) !== filePath) return "unprotected";
  const directories: string[] = [];
  for (let dir = dirname(filePath); ; dir = dirname(dir)) {
    directories.push(dir);
    if (dirname(dir) === dir) break;
  }
  directories.reverse();
  try {
    let parent: NativeMcpPathStats | undefined;
    let shielded = false;
    for (const dir of directories) {
      const stats = lstat(dir);
      if (!stats.isDirectory() || (stats.uid !== 0n && stats.uid !== uid)) return "unprotected";
      // #1045: group write on an ancestor is the operator's choice (umask 0002), not ours to refuse.
      if (!shielded && parent && (parent.mode & 0o002n) !== 0n && (parent.mode & 0o1000n) === 0n) return "unprotected";
      if (stats.uid === uid && (stats.mode & 0o077n) === 0n) shielded = true;
      parent = stats;
    }
    if (!parent || parent.uid !== uid || (parent.mode & 0o077n) !== 0n) return "unprotected";
  } catch {
    return "unprotected";
  }
  if (checkLeaf === undefined) return "protected";
  let leaf: NativeMcpPathStats;
  try {
    leaf = lstat(filePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "absent" : "unprotected";
  }
  try {
    return checkLeaf(leaf, uid) ? "protected" : "unprotected";
  } catch {
    return "unprotected";
  }
}

export interface NativeMcpLaneOpenOptions {
  readonly connect?: (socketPath: string) => Socket;
  readonly connectMs?: number;
  readonly readyMs?: number;
  /** Endpoint-trust rule selection; defaults to the running platform. */
  readonly platform?: NodeJS.Platform;
  /**
   * #911: abandons the attempt (destroying its socket) when aborted; the
   * caller that aborts discards the outcome. Absent for every legacy open.
   */
  readonly signal?: AbortSignal;
}

/**
 * True only when the token-bearing hello may be sent to `socketPath` on
 * `platform`: on Windows, exactly the existing broker's generated local named
 * pipe ({@link isNativeMcpLocalPipeAddress}); on POSIX, a socket path passing
 * {@link isProtectedNativeMcpSocketPath}. Never
 * throws.
 */
export function isExpectedNativeMcpBrokerEndpoint(socketPath: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" ? isNativeMcpLocalPipeAddress(socketPath) : isProtectedNativeMcpSocketPath(socketPath);
}

/**
 * #911: the endpoint decision for one bootstrap. `trusted`: the hello may be
 * sent. `absent` (POSIX continuity bootstraps only): the socket leaf is
 * missing under a fully verified private parent, so nothing is dialed now but
 * a later attempt may succeed. `untrusted`: everything else, including an
 * absent leaf for any legacy bootstrap, exactly as before. Never throws.
 */
export function nativeMcpBrokerEndpointTrust(
  bootstrap: NativeMcpBootstrap,
  platform: NodeJS.Platform = process.platform,
): "trusted" | "absent" | "untrusted" {
  if (platform === "win32") return isNativeMcpLocalPipeAddress(bootstrap.socketPath) ? "trusted" : "untrusted";
  const trust = nativeMcpSocketPathTrust(bootstrap.socketPath);
  if (trust === "protected") return "trusted";
  return trust === "absent" && isNativeMcpContinuityBootstrap(bootstrap) ? "absent" : "untrusted";
}

/**
 * Opens and authenticates one lane: connect (bounded), send the hello, and
 * wait (bounded) for exactly one `ready` with no trailing bytes. A broker
 * refusal is a silent close, reported only as `refused`.
 */
export function openNativeMcpBrokerLane(
  bootstrap: NativeMcpBootstrap,
  options: NativeMcpLaneOpenOptions = {},
): Promise<NativeMcpLaneOpenResult> {
  // The hello carries the bearer token in its first write, before any broker
  // reply could prove anything: on POSIX, require the filesystem path check;
  // on Windows, never dial anything but the
  // existing broker's generated local named pipe. A continuity bootstrap's
  // absent socket leaf under a verified private parent is temporary
  // unavailability (#911): reported `unreachable`, still with nothing dialed.
  const trust = nativeMcpBrokerEndpointTrust(bootstrap, options.platform ?? process.platform);
  if (trust === "absent") return Promise.resolve({ ok: false, reason: "unreachable" });
  if (trust !== "trusted") return Promise.resolve({ ok: false, reason: "unprotected" });
  let hello: string;
  try {
    hello = encodeNativeMcpHello(bootstrap);
  } catch {
    return Promise.resolve({ ok: false, reason: "protocol" });
  }
  const signal = options.signal;
  if (signal?.aborted) return Promise.resolve({ ok: false, reason: "unreachable" });
  let socket: Socket;
  try {
    socket = options.connect?.(bootstrap.socketPath) ?? createConnection({ path: bootstrap.socketPath });
  } catch {
    return Promise.resolve({ ok: false, reason: "unreachable" });
  }
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let received = Buffer.alloc(0);
    let timer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      socket.removeListener("connect", onConnect);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (reason: NativeMcpLaneOpenFailure): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.on("error", ignore);
      try {
        socket.destroy();
      } catch {
        // The outcome is already decided.
      }
      resolve({ ok: false, reason });
    };
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      if (received.length + chunk.length > MAX_NATIVE_MCP_CONTROL_FRAME_BYTES) {
        fail("protocol");
        return;
      }
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(0x0a);
      if (newline === -1) return;
      if (newline !== received.length - 1) {
        // Nothing may follow `ready` before the relay sends a request.
        fail("protocol");
        return;
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(received.subarray(0, newline));
      } catch {
        fail("protocol");
        return;
      }
      const frame = decodeNativeMcpServerFrame(text);
      if (frame?.type === "native_mcp_capacity" && isNativeMcpContinuityBootstrap(bootstrap)) {
        fail("capacity");
        return;
      }
      if (!frame || frame.type !== "native_mcp_ready") {
        fail("protocol");
        return;
      }
      settled = true;
      cleanup();
      resolve({ ok: true, lane: new NativeMcpBrokerLane(socket, bootstrap.backend === "claude", bootstrap.backend === "codex") });
    };
    const onError = (): void => fail(connected ? "refused" : "unreachable");
    const onClose = (): void => fail(connected ? "refused" : "unreachable");
    const onAbort = (): void => fail("unreachable");
    const onConnect = (): void => {
      if (settled) return;
      connected = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fail("timeout"), options.readyMs ?? NATIVE_MCP_RELAY_READY_TIMEOUT_MS);
      timer.unref?.();
      try {
        socket.write(hello);
      } catch {
        fail("refused");
      }
    };
    try {
      socket.setNoDelay?.(true);
    } catch {
      // Optional transport tuning only.
    }
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.once("connect", onConnect);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => fail("unreachable"), options.connectMs ?? NATIVE_MCP_RELAY_CONNECT_TIMEOUT_MS);
    timer.unref?.();
  });
}

/** The relay's broker-backed endpoint as the relay entry observes it. */
export interface NativeMcpRelayLane extends NativeMcpToolEndpoint {
  /** Settles once when the lane closes for good. */
  readonly closed: Promise<void>;
  readonly isClosed: boolean;
  /** Requests not yet answered (on a continuity lane, waiting ones included). */
  readonly pendingCount: number;
  close(): void;
}

/** #911: the outcome of one broker connection attempt, as {@link openNativeMcpBrokerLane} returns it. */
export type NativeMcpLaneOpenResult =
  | { readonly ok: true; readonly lane: NativeMcpBrokerLane }
  | { readonly ok: false; readonly reason: NativeMcpLaneOpenFailure };

/** #911: continuity recovery timing; every field defaults to the exported constant. Test seam. */
export interface NativeMcpRecoveryTimings {
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxConsecutiveFailures?: number;
  readonly stableMs?: number;
  readonly sendWaitMs?: number;
  /** Refresh provider discovery after reconnecting or after a failed initial listing. */
  readonly onRecovered?: () => void;
}

/**
 * #911: the optional startup state of a recovering lane; production supplies
 * it only for a Codex continuity relay whose launch staged a valid startup
 * catalog ({@link readNativeMcpStartupCatalogFile}). Test seam otherwise.
 */
export interface NativeMcpRecoveringLaneStartup {
  /**
   * Metadata-only descriptors answered, once, in place of the failure of the
   * lane's FIRST `tools/list` when that listing could not acquire any broker
   * connection before its wait ended (so nothing was sent) and no connection
   * was ever established. Never answered for a cancelled request, a closed
   * lane (a first-attempt protocol failure included), a `busy` refusal, any
   * later or concurrent listing, or any listing after a connection existed,
   * and never after any attempt before the first connection observed an
   * explicit broker outcome: `refused` (a released or stale registration
   * closes the hello silently) or `protocol`.
   */
  readonly startupCatalog?: readonly NativeMcpToolDescriptor[];
  /**
   * Re-verifies, immediately before the catalog would answer, that the
   * launch still offers it (production: the protected launch file still
   * exists, passes every proof again, and holds the same catalog; the host
   * withdraws it when it revokes the lane). `false` or a throw: no fallback.
   */
  readonly confirmStartupCatalog?: () => boolean;
}

interface RecoveryWaiter {
  readonly settle: (lane: NativeMcpBrokerLane | undefined) => void;
}

/**
 * #911: the endpoint of a continuity relay (Claude, or opted-in Codex). It
 * serves through at most one {@link NativeMcpBrokerLane} at a time and, when
 * it has none (that connection closed, or the relay's first open failed
 * recoverably), opens a fresh one under the same registration with `open`
 * (which re-applies the endpoint-trust check and the same bounded handshake):
 *
 * - recovery runs in bounded bursts of exactly one attempt at a time; delays
 *   grow from `initialDelayMs` up to `maxDelayMs`, and restart only after a
 *   connection that stayed up for `stableMs`;
 * - after `maxConsecutiveFailures` failed attempts the ordinary burst ends and
 *   the lane goes dormant: no timer or attempt remains, waiting requests are
 *   answered "not sent", but the lane is NOT closed. A released registration,
 *   a gone broker, and a transient fault all refuse silently, so exhaustion is
 *   ambiguous and never terminal. The next fresh request (list or call) starts
 *   exactly one new burst, its first attempt at once, and waits for it as
 *   below. If discovery failed while disconnected, the relay rechecks at
 *   `maxDelayMs` instead of waiting for another request. Once connected, it
 *   asks the client to relist via a notification; it never replays the request;
 * - a `capacity` answer proves the registration is live and only saturated,
 *   so it clears the failure count and recovery keeps trying at the capped
 *   delay until a slot frees or the lane is closed;
 * - a request already handed to a connection that then closed is that
 *   connection's unknown outcome (the inner lane's "lost") and is never sent
 *   again; the replacement connection starts its own correlation space;
 * - a request that arrives while no connection is up waits at most
 *   `sendWaitMs` (and only while its signal is not aborted and the lane is not
 *   closed) and is then sent once on the replacement, or answered "not sent";
 *   waiting requests share the per-connection in-flight bound;
 * - an `unprotected` answer (the endpoint failed the trust check, so nothing
 *   was dialed and no credential was sent) is retried exactly like
 *   `capacity`: at the capped backoff, never counted toward the burst, so a
 *   path whose protection is only temporarily lost is rechecked until it is
 *   trusted again or the lane is closed; every attempt re-applies the check
 *   before any dial;
 * - constructed without a connection, the lane makes its first attempt at
 *   once; if that very first attempt fails with `protocol` (the endpoint
 *   speaks something else) the lane closes and records
 *   {@link NativeMcpRecoveringLane.startupFailure}, so the relay ends exactly
 *   as a failed first open always did;
 * - otherwise only `close()` (session end, signal disposal) ends the lane for good: it
 *   cancels the timer and any attempt in progress, answers every waiting
 *   request "not sent", closes the current connection, and closes any
 *   connection that completes afterwards;
 * - (#911, Codex startup catalog only) when the lane's first `tools/list`
 *   cannot acquire a connection before its bounded wait ends, and none was
 *   ever established, it is answered with the launch's fixed metadata-only
 *   startup catalog instead of an error, so the native client keeps this
 *   stdio session — unless an attempt before the first connection saw
 *   `refused` or `protocol`, or the launch no longer confirms the
 *   catalog. Nothing was sent, nothing is replayed, and that failed
 *   discovery keeps the capped rechecks running (and the rediscovery
 *   notification armed) exactly as a failed one does. Calls are unaffected:
 *   each still waits for an authenticated connection and is sent at most once.
 */
export class NativeMcpRecoveringLane implements NativeMcpRelayLane {
  readonly closed: Promise<void>;
  readonly #open: (signal: AbortSignal) => Promise<NativeMcpLaneOpenResult>;
  readonly #initialDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #maxConsecutiveFailures: number;
  readonly #stableMs: number;
  readonly #sendWaitMs: number;
  readonly #onRecovered?: () => void;
  readonly #waiters = new Set<RecoveryWaiter>();
  #lane: NativeMcpBrokerLane | undefined;
  #laneSince = 0;
  #attempt: AbortController | undefined;
  #timer: NodeJS.Timeout | undefined;
  #failures = 0;
  #delayLevel = 0;
  #recoveries = 0;
  /** Attempts made so far; a connection handed to the constructor counts as the first. */
  #attempts = 0;
  #startupFailure: NativeMcpLaneOpenFailure | undefined;
  #dormant = false;
  /** A disconnected client whose catalog request failed may not send another request. */
  #rediscoveryNeeded = false;
  #closedFlag = false;
  #resolveClosed!: () => void;
  /** #911: the private fixed startup catalog copy, or absent (no startup fallback). */
  readonly #startupCatalog: readonly NativeMcpToolDescriptor[] | undefined;
  /** #911: the first listing has been seen; no later listing may use the startup catalog. */
  #startupListingClaimed = false;
  /** #911: some connection was adopted and served; the startup catalog never answers afterwards. */
  #everConnected = false;
  #startupCatalogServed = false;
  /** #911: an attempt before the first connection saw `refused` or `protocol`. */
  #startupFallbackRefused = false;
  readonly #confirmStartupCatalog: (() => boolean) | undefined;

  constructor(
    initial: NativeMcpBrokerLane | undefined,
    open: (signal: AbortSignal) => Promise<NativeMcpLaneOpenResult>,
    timings: NativeMcpRecoveryTimings = {},
    startup: NativeMcpRecoveringLaneStartup = {},
  ) {
    const catalog = startup.startupCatalog;
    this.#startupCatalog = Array.isArray(catalog) && catalog.length > 0
      ? Object.freeze(structuredClone(catalog) as NativeMcpToolDescriptor[])
      : undefined;
    this.#confirmStartupCatalog = typeof startup.confirmStartupCatalog === "function" ? startup.confirmStartupCatalog : undefined;
    this.#open = open;
    this.#initialDelayMs = boundedTiming(timings.initialDelayMs, NATIVE_MCP_RELAY_RECOVERY_INITIAL_DELAY_MS);
    this.#maxDelayMs = Math.max(this.#initialDelayMs, boundedTiming(timings.maxDelayMs, NATIVE_MCP_RELAY_RECOVERY_MAX_DELAY_MS));
    this.#maxConsecutiveFailures = Math.max(1, boundedTiming(timings.maxConsecutiveFailures, NATIVE_MCP_RELAY_RECOVERY_MAX_CONSECUTIVE_FAILURES));
    this.#stableMs = boundedTiming(timings.stableMs, NATIVE_MCP_RELAY_RECOVERY_STABLE_MS);
    this.#sendWaitMs = boundedTiming(timings.sendWaitMs, NATIVE_MCP_RELAY_RECOVERY_SEND_WAIT_MS);
    this.#onRecovered = timings.onRecovered;
    this.closed = new Promise((resolve) => { this.#resolveClosed = resolve; });
    // With no initial connection the first attempt starts at once; it is the
    // first step of the first bounded burst.
    if (initial !== undefined) {
      this.#attempts = 1;
      this.#adopt(initial);
    } else {
      void this.#attemptOpen();
    }
  }

  get isClosed(): boolean {
    return this.#closedFlag;
  }

  get pendingCount(): number {
    return this.#waiters.size + (this.#lane?.pendingCount ?? 0);
  }

  /**
   * `protocol` when the lane's very first attempt failed that way and closed
   * the lane; otherwise undefined (an untrusted endpoint is retried, never a
   * startup failure here).
   */
  get startupFailure(): NativeMcpLaneOpenFailure | undefined {
    return this.#startupFailure;
  }

  /**
   * Connections established by any attempt after the first (focused-test
   * observation only); a successful first attempt is not a recovery.
   */
  get recoveries(): number {
    return this.#recoveries;
  }

  /**
   * True after a recovery burst was exhausted and before a fresh request (or
   * close) ends the dormancy: no timer or attempt is outstanding.
   */
  get dormant(): boolean {
    return this.#dormant;
  }

  /** #911: true once the startup catalog answered the first listing (focused-test observation only). */
  get startupCatalogServed(): boolean {
    return this.#startupCatalogServed;
  }

  /** Trusted discovery of a different host generation makes a dormant route worth dialing again. */
  wake(): void { this.#resume(); }

  /** True while a live broker connection is serving requests. */
  get connected(): boolean {
    return this.#lane !== undefined && !this.#lane.isClosed;
  }

  close(): void {
    if (this.#closedFlag) return;
    this.#closedFlag = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    const attempt = this.#attempt;
    this.#attempt = undefined;
    attempt?.abort();
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) waiter.settle(undefined);
    const lane = this.#lane;
    this.#lane = undefined;
    lane?.close();
    this.#resolveClosed();
  }

  async listTools(request: NativeMcpListToolsRequest): Promise<readonly NativeMcpToolDescriptor[]> {
    // #911: only the very first listing, before any connection was ever
    // established, may fall back to the launch's startup catalog.
    const startupListing = this.#startupCatalog !== undefined && !this.#startupListingClaimed && !this.#everConnected;
    this.#startupListingClaimed = true;
    try {
      const acquired = await this.#acquire(request.signal);
      if (acquired.kind !== "lane") {
        // Only an acquisition that ended unsent because no connection came up in
        // time (or the burst went dormant): never a cancelled request, a closed
        // lane (a first-attempt protocol failure included), or `busy`.
        if (startupListing && acquired.kind === "closed" && !this.#closedFlag && !request.signal.aborted) {
          const live = this.#current();
          // A connection adopted after the wait ended: the listing, never sent,
          // goes to it once, like any listing.
          if (live !== undefined) return await live.listTools(request);
          // Authenticated connection capacity is temporary, not authority to
          // call a tool. An observed refusal or protocol answer, or a launch
          // that no longer offers the catalog, keeps the discovery failure.
          if (!this.#startupFallbackRefused && this.#startupCatalogStillOffered()) return this.#serveStartupCatalog();
        }
        throw new NativeMcpLaneOutcomeUnknown("tool list unavailable");
      }
      return await acquired.lane.listTools(request);
    } catch (error) {
      this.#noteFailedDiscovery();
      throw error;
    }
  }

  /**
   * #911: the startup answer. Its discovery still counts as failed while
   * disconnected, so capped rechecks keep running until a live connection is
   * adopted, which then announces rediscovery; nothing is ever replayed.
   */
  #serveStartupCatalog(): NativeMcpToolDescriptor[] {
    this.#noteFailedDiscovery();
    this.#startupCatalogServed = true;
    return structuredClone(this.#startupCatalog) as NativeMcpToolDescriptor[];
  }

  #startupCatalogStillOffered(): boolean {
    if (this.#confirmStartupCatalog === undefined) return true;
    try {
      return this.#confirmStartupCatalog() === true;
    } catch {
      return false;
    }
  }

  #noteFailedDiscovery(): void {
    if (!this.#closedFlag && this.#current() === undefined) {
      this.#rediscoveryNeeded = true;
      if (this.#dormant) {
        this.#dormant = false;
        this.#schedule(this.#maxDelayMs);
      }
    }
  }

  async callTool(request: NativeMcpCallToolRequest): Promise<NativeMcpCallToolResult | undefined> {
    const acquired = await this.#acquire(request.signal);
    if (acquired.kind !== "lane") {
      return { content: [{ type: "text", text: acquired.kind === "busy" ? NOT_SENT_BUSY : NOT_SENT_CLOSED }], isError: true };
    }
    // Sent at most once, on this one connection; a loss there is its unknown outcome.
    return acquired.lane.callTool(request);
  }

  #current(): NativeMcpBrokerLane | undefined {
    const lane = this.#lane;
    if (lane !== undefined && lane.isClosed) this.#onLaneClosed(lane);
    return this.#lane;
  }

  #acquire(signal: AbortSignal): Promise<
    { readonly kind: "lane"; readonly lane: NativeMcpBrokerLane } | { readonly kind: "busy" | "closed" }
  > {
    if (this.#closedFlag || signal.aborted) return Promise.resolve({ kind: "closed" });
    const lane = this.#current();
    if (lane !== undefined) return Promise.resolve({ kind: "lane", lane });
    if (this.#closedFlag) return Promise.resolve({ kind: "closed" });
    if (this.#waiters.size >= MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION) return Promise.resolve({ kind: "busy" });
    const resume = this.#dormant;
    const acquired = new Promise<
      { readonly kind: "lane"; readonly lane: NativeMcpBrokerLane } | { readonly kind: "busy" | "closed" }
    >((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      let done = false;
      const waiter: RecoveryWaiter = {
        settle: (next) => {
          if (done) return;
          done = true;
          this.#waiters.delete(waiter);
          if (timer) clearTimeout(timer);
          timer = undefined;
          signal.removeEventListener("abort", onAbort);
          resolve(next === undefined || next.isClosed ? { kind: "closed" } : { kind: "lane", lane: next });
        },
      };
      const onAbort = (): void => waiter.settle(undefined);
      this.#waiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => waiter.settle(undefined), this.#sendWaitMs);
      timer.unref?.();
    });
    // A fresh request on a dormant lane starts one new bounded burst; its
    // waiter is registered first, so the burst's connection serves it.
    if (resume) this.#resume();
    return acquired;
  }

  #resume(): void {
    if (this.#closedFlag || !this.#dormant) return;
    this.#dormant = false;
    this.#failures = 0;
    this.#delayLevel = 0;
    void this.#attemptOpen();
  }

  /**
   * Ends an exhausted burst without closing the lane: nothing is scheduled,
   * and every waiting request is answered "not sent" (none was ever sent).
   */
  #goDormant(): void {
    this.#dormant = true;
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) waiter.settle(undefined);
  }

  #adopt(lane: NativeMcpBrokerLane): void {
    this.#lane = lane;
    this.#laneSince = Date.now();
    this.#failures = 0;
    this.#dormant = false;
    void lane.closed.then(() => this.#onLaneClosed(lane));
    if (lane.isClosed) {
      this.#onLaneClosed(lane);
      return;
    }
    this.#rediscoveryNeeded = false;
    this.#everConnected = true;
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const waiter of waiters) waiter.settle(lane);
  }

  #onLaneClosed(lane: NativeMcpBrokerLane): void {
    if (this.#lane !== lane) return;
    this.#lane = undefined;
    if (this.#closedFlag) return;
    if (Date.now() - this.#laneSince >= this.#stableMs) this.#delayLevel = 0;
    this.#schedule();
  }

  #schedule(delayOverride?: number): void {
    if (this.#closedFlag || this.#timer !== undefined || this.#attempt !== undefined) return;
    const delay = delayOverride ?? Math.min(this.#maxDelayMs, this.#initialDelayMs * 2 ** Math.min(this.#delayLevel, 30));
    this.#delayLevel += 1;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#attemptOpen();
    }, delay);
    this.#timer.unref?.();
  }

  async #attemptOpen(): Promise<void> {
    if (this.#closedFlag || this.#attempt !== undefined) return;
    const controller = new AbortController();
    this.#attempt = controller;
    this.#attempts += 1;
    const attemptIndex = this.#attempts;
    let result: NativeMcpLaneOpenResult;
    try {
      result = await this.#open(controller.signal);
    } catch {
      result = { ok: false, reason: "unreachable" };
    }
    if (this.#attempt === controller) this.#attempt = undefined;
    if (this.#closedFlag || controller.signal.aborted) {
      if (result.ok) result.lane.close();
      return;
    }
    if (result.ok) {
      // Adoption clears the failed discovery marker. A delayed first ready
      // can recover that listing just as a replacement connection can.
      const announceRediscovery = attemptIndex > 1 || this.#rediscoveryNeeded;
      if (attemptIndex > 1) this.#recoveries += 1;
      this.#adopt(result.lane);
      if (announceRediscovery && !result.lane.isClosed) {
        try { this.#onRecovered?.(); } catch { /* Discovery is advisory. */ }
      }
      return;
    }
    if (!this.#everConnected && (result.reason === "refused" || result.reason === "protocol")) {
      // #911: a refusal or protocol failure before any connection: the startup
      // catalog may no longer answer, whatever the later wait or burst does.
      this.#startupFallbackRefused = true;
    }
    if (attemptIndex === 1 && result.reason === "protocol") {
      this.#startupFailure = result.reason;
      this.close();
      return;
    }
    if (result.reason === "capacity" || result.reason === "unprotected") {
      // Live but saturated, or an endpoint that is untrusted right now (never
      // dialed, no credential sent): retryable at the capped backoff, never a
      // step toward giving up. Every attempt re-applies the trust check before
      // any dial. Waiting requests keep their own deadlines; nothing is replayed.
      this.#failures = 0;
      this.#schedule();
      return;
    }
    this.#failures += 1;
    if (this.#failures >= this.#maxConsecutiveFailures) {
      if (this.#rediscoveryNeeded) this.#schedule(this.#maxDelayMs);
      else this.#goDormant();
      return;
    }
    this.#schedule();
  }
}

function boundedTiming(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

export type NativeMcpRelayStartupFailure =
  | "worker_role"
  | "usage"
  | "bootstrap_invalid"
  | NativeMcpLaneOpenFailure
  | "error";

/** Observed relay outcome; it never carries a token, path, request, or result. */
export type NativeMcpRelayOutcome =
  | { readonly status: "ended"; readonly reason: NativeMcpStdioCloseReason; readonly laneClosedFirst: boolean }
  | { readonly status: NativeMcpRelayStartupFailure };

/** Injectable seams for focused tests; production uses process argv/env/stdio and net.connect. */
export interface NativeMcpRelayOptions {
  readonly argv?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly connect?: (socketPath: string) => Socket;
  readonly timeouts?: { readonly connectMs?: number; readonly readyMs?: number };
  /** Platform selection for both the bootstrap reader and the endpoint-trust rule. */
  readonly platform?: NodeJS.Platform;
  /** Test seam for the Windows bootstrap protection proof; production passes nothing. */
  readonly permissions?: PeerStatePermissionPolicy;
  /** #911: continuity recovery timing seam; production passes nothing. */
  readonly recovery?: NativeMcpRecoveryTimings;
  /**
   * #912 seam for the durable attach route: the canonical storage reader
   * (`readNativeClaudeAttachRoute`) for the exact seed path this launch was
   * marked with. Wiring it is the host's decision; production uses the real
   * reader, and with no route readable this relay delivers nothing at all.
   */
  readonly readClaudeAttachRoute?: (
    seedPath: string,
    context: NativeMcpClaudeAttachRouteReadContext,
  ) => Promise<NativeClaudeAttachRoute | undefined>;
  /** Observes the started session and lane (the process entry uses it for signal handling). */
  readonly onStarted?: (session: NativeMcpStdioSession, lane: NativeMcpRelayLane) => void;
}

/**
 * #911/#912: which closed channel named the seed pointer, and the
 * whole-millisecond budget this one read must finish inside. `windows-argv` is
 * set only for the closed argv locator on a Windows launch, after the carrier
 * rule accepted it and no environment marker conflicted; the per-launch
 * environment marker is always `environment` (budget `0`: the canonical store
 * reader keeps its existing behavior).
 */
export interface NativeMcpClaudeAttachRouteReadContext {
  readonly channel: "environment" | "windows-argv";
  readonly deadlineMs: number;
  /**
   * `windows-argv` only: the same bound as ONE absolute deadline on the
   * `performance.now()` clock, fixed before the reader is invoked (so a lazy
   * import inside the reader counts against it). A result observed at or after
   * it is refused.
   */
  readonly deadlineAtMs?: number;
  /**
   * `windows-argv` only: aborted when the relay shuts down. A reader must start
   * nothing once it is aborted and stop a read it already started.
   */
  readonly signal?: AbortSignal;
}

/**
 * The production route reader: a bounded local Windows read for the
 * closed Windows argv locator, the canonical store reader for the environment
 * marker. Neither ever falls back to the other.
 */
async function readNativeMcpRelayClaudeAttachRoute(
  seedPath: string,
  context: NativeMcpClaudeAttachRouteReadContext,
): Promise<NativeClaudeAttachRoute | undefined> {
  if (context.channel === "windows-argv") {
    const { readLocalWindowsClaudeAttachRoute } = await import("./native-claude-attach-route-windows-local-read");
    return readLocalWindowsClaudeAttachRoute(seedPath, context.deadlineAtMs ?? Number.NaN, context.signal);
  }
  return readNativeClaudeAttachRoute(seedPath);
}

/** Grace beyond a read's own deadline that shutdown waits for its settlement. */
const WINDOWS_ARGV_ROUTE_READ_SHUTDOWN_GRACE_MS = 250;

/** The Windows argv channel's route reads for one relay: bounded, single-flight, cancellable. */
interface WindowsArgvRouteReads {
  /** One bounded read, or the in-flight one's answer. `undefined` for any refusal, the bound, or a late result. */
  read(): Promise<NativeClaudeAttachRoute | undefined>;
  /**
   * Shutdown: abort every read (a started read observes the abort)
   * and wait for the in-flight read to settle, never longer than its own
   * deadline plus {@link WINDOWS_ARGV_ROUTE_READ_SHUTDOWN_GRACE_MS}.
   */
  close(): Promise<void>;
}

/**
 * The Windows argv channel's reads. Each read fixes ONE absolute deadline
 * before invoking the reader and refuses a result observed at or after it.
 * Every caller while a read is in flight shares that read's bounded answer
 * instead of starting another read, and the in-flight slot is released only
 * when the underlying read itself settles — so a read that outlived its bound
 * is never overlapped by a second one. After {@link WindowsArgvRouteReads.close}
 * nothing starts. A throw, a rejection, the bound, or cancellation is `undefined`.
 */
function windowsArgvRouteReads(
  readRoute: NonNullable<NativeMcpRelayOptions["readClaudeAttachRoute"]>,
  seedPath: string,
  budgetMs: number,
): WindowsArgvRouteReads {
  const cancel = new AbortController();
  let inFlight: {
    readonly bounded: Promise<NativeClaudeAttachRoute | undefined>;
    readonly underlying: Promise<NativeClaudeAttachRoute | undefined>;
    readonly deadlineAtMs: number;
  } | undefined;
  return {
    read() {
      if (cancel.signal.aborted) return Promise.resolve(undefined);
      if (inFlight !== undefined) return inFlight.bounded;
      const deadlineAtMs = performance.now() + budgetMs;
      const underlying = (async () => readRoute(seedPath, {
        channel: "windows-argv", deadlineMs: budgetMs, deadlineAtMs, signal: cancel.signal,
      }))().catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      const bounded = Promise.race([
        underlying,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), budgetMs);
          timer.unref?.();
        }),
      ]).then((route) => (cancel.signal.aborted || !(performance.now() < deadlineAtMs) ? undefined : route))
        .finally(() => { if (timer !== undefined) clearTimeout(timer); });
      const entry = { bounded, underlying, deadlineAtMs };
      inFlight = entry;
      void underlying.finally(() => { if (inFlight === entry) inFlight = undefined; });
      return bounded;
    },
    async close() {
      cancel.abort();
      const entry = inFlight;
      if (entry === undefined) return;
      // Deliberately referenced: this wait is what keeps the relay from
      // returning (and the CLI from exiting) before the read's cleanup.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        entry.underlying.then(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, entry.deadlineAtMs - performance.now()) + WINDOWS_ARGV_ROUTE_READ_SHUTDOWN_GRACE_MS);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/**
 * Runs one relay: refuse worker roles, read the bootstrap once, open the lane,
 * then serve MCP stdio until the input ends or the session closes. The lane
 * is closed when the session ends. On a Claude or Codex continuity bootstrap
 * (#911) the lane is a {@link NativeMcpRecoveringLane} and stdio starts at
 * once, while the first open runs as the lane's first attempt through the
 * same single `open(signal)` seam every recovery attempt uses; a recoverable
 * failure, an untrusted endpoint (nothing dialed) included, keeps the relay
 * serving and rechecking, while a protocol violation on that first attempt
 * ends it with `protocol`. Ordinary exhaustion makes the lane dormant, but
 * failed discovery while disconnected keeps capped rechecks scheduled. The
 * lane otherwise closes only with the session. Every continuity relay
 * advertises `tools.listChanged` and announces a recovered connection with
 * `notifications/tools/list_changed`.
 */
export async function runNativeMcpRelay(options: NativeMcpRelayOptions = {}): Promise<NativeMcpRelayOutcome> {
  let routeTimer: NodeJS.Timeout | undefined;
  let windowsArgvReads: WindowsArgvRouteReads | undefined;
  try {
    const env = options.env ?? process.env;
    if (hasNativeMcpWorkerRoleMarker(env)) return { status: "worker_role" };
    const argv = options.argv ?? process.argv.slice(2);
    // Two closed shapes, and only these: the bootstrap-file pair this relay has
    // always taken, and (#912) the route-locator pair of a launch that has no
    // credential record of its own. Anything else — a missing operand, a
    // repeated flag, both credential channels at once, or an unrelated token — is
    // the same closed `usage` refusal this relay has always answered with.
    const credential = selectNativeMcpRelayCredentialArgv(argv);
    if (credential.kind === "usage") return { status: "usage" };
    const bootstrapFileArgument = credential.kind === "bootstrap" ? credential.bootstrapFile : undefined;
    const routeArgument = credential.kind === "route" ? credential.seedPath : undefined;
    const environmentRoutePath = env[CLAUDE_ATTACH_ROUTE_ENV];
    if (routeArgument !== undefined) {
      // Two pointers for one launch is a conflict, never a precedence or a merge.
      if (environmentRoutePath !== undefined) return { status: "usage" };
      // The argv locator is the Windows fork's channel, so it is held to what
      // that channel can carry — a Windows launch and the store's own seed
      // spelling, by the same rule the host applied when it generated this
      // command. A locator this rule refuses is not a credential channel at all:
      // the relay answers its one closed refusal and reads nothing, rather than
      // handing a plausible-looking path to the seed reader.
      if (resolveNativeClaudeAttachRouteCarrier({
        platform: options.platform ?? process.platform, attachRouteSeedPath: routeArgument,
      }).carrier !== "ready") return { status: "usage" };
    }
    const routePath = routeArgument ?? environmentRoutePath;
    const readRoute = options.readClaudeAttachRoute ?? readNativeMcpRelayClaudeAttachRoute;
    // #911/#912: the closed Windows argv locator reads under its own bound and
    // single-flight; the environment marker reads exactly as it always did.
    windowsArgvReads = routePath !== undefined && routeArgument !== undefined
      ? windowsArgvRouteReads(readRoute, routePath, NATIVE_MCP_RELAY_WINDOWS_ARGV_ROUTE_READ_MS)
      : undefined;
    const argvReads = windowsArgvReads;
    const readClaudeAttachRoute = routePath === undefined
      ? async () => undefined
      : argvReads !== undefined
        ? () => argvReads.read()
        : () => readRoute(routePath, { channel: "environment", deadlineMs: 0 });
    const read = routePath === undefined && bootstrapFileArgument !== undefined
      ? readNativeMcpBootstrapFile(bootstrapFileArgument, { platform: options.platform, permissions: options.permissions })
      : undefined;
    if (read !== undefined && !read.ok) return { status: "bootstrap_invalid" };
    const bootstrap = read?.bootstrap;
    const openOptions: NativeMcpLaneOpenOptions = {
      platform: options.platform,
      connect: options.connect,
      connectMs: options.timeouts?.connectMs,
      readyMs: options.timeouts?.readyMs,
    };
    // #911: only an opted-in Claude or Codex bootstrap recovers its broker
    // connection; every other lane is the single connection it always was.
    let lane: NativeMcpRelayLane;
    let recovering: NativeMcpRecoveringLane | undefined;
    let session: NativeMcpStdioSession;
    let attemptedGeneration: string | undefined;
    if (routePath !== undefined || (bootstrap !== undefined && isNativeMcpContinuityBootstrap(bootstrap))) {
      // Stdio starts now (a native client's MCP server that misses its
      // startup deadline stays failed for the session). `open` is the ONE
      // seam for the startup attempt and every recovery attempt: each call
      // re-applies the endpoint-trust check (the hello is never sent to an
      // untrusted endpoint) and the bounded handshake. An untrusted endpoint
      // is rechecked at the capped backoff; only a first attempt that finds
      // the broker speaking something else ends the relay. Tool requests
      // wait, bounded, for an authenticated connection and are never sent
      // before `ready`.
      const open = async (signal: AbortSignal): Promise<NativeMcpLaneOpenResult> => {
        const fresh = routePath === undefined ? bootstrap : (await readClaudeAttachRoute())?.mcpBootstrap;
        if (fresh === undefined || signal.aborted || (routePath !== undefined && fresh.backend !== "claude")) {
          return { ok: false, reason: "unreachable" };
        }
        attemptedGeneration = fresh.generation;
        return openNativeMcpBrokerLane(fresh, { ...openOptions, signal });
      };
      // Any re-established connection may front a different broker
      // generation, so every continuity lane asks the client to rediscover;
      // the stdio adapter sends it only after `initialized`.
      // #911: only a Codex continuity relay reads its launch's startup catalog,
      // from the same private launch directory as its bootstrap; any refusal
      // (absent, malformed, foreign, or unprotected) just leaves no fallback.
      const startupCatalog = routePath === undefined && bootstrap !== undefined
        && bootstrapFileArgument !== undefined && isNativeMcpCodexContinuityBootstrap(bootstrap)
        ? readNativeMcpStartupCatalogFile(bootstrapFileArgument, bootstrap, { platform: options.platform, permissions: options.permissions })
        : undefined;
      // Before it answers, the catalog is re-read through the same proofs and must
      // still be exactly the one read at startup: the host withdraws the file
      // when it revokes this launch's lane.
      const startupTools = startupCatalog?.ok === true ? startupCatalog.tools : undefined;
      const confirmStartupCatalog = (): boolean => {
        if (startupTools === undefined || bootstrap === undefined || bootstrapFileArgument === undefined) return false;
        const again = readNativeMcpStartupCatalogFile(bootstrapFileArgument, bootstrap, { platform: options.platform, permissions: options.permissions });
        return again.ok && JSON.stringify(again.tools) === JSON.stringify(startupTools);
      };
      recovering = new NativeMcpRecoveringLane(undefined, open, { ...options.recovery,
        onRecovered: () => { session?.notifyToolsChanged(); } },
      startupTools === undefined ? {} : { startupCatalog: startupTools, confirmStartupCatalog });
      lane = recovering;
      if (routePath !== undefined) {
        const dynamic = recovering;
        let reading = false;
        routeTimer = setInterval(() => {
          if (reading || !dynamic.dormant) return;
          reading = true;
          void readClaudeAttachRoute().then((route) => {
            if (route !== undefined && route.mcpBootstrap.generation !== attemptedGeneration) dynamic.wake();
          }, () => undefined).finally(() => { reading = false; });
        }, 2_000);
        routeTimer.unref?.();
      }
    } else {
      if (bootstrap === undefined) return { status: "bootstrap_invalid" };
      const opened = await openNativeMcpBrokerLane(bootstrap, openOptions);
      if (!opened.ok) return { status: opened.reason };
      lane = opened.lane;
    }
    let laneClosedFirst = false;
    let sessionClosed = false;
    try {
      session = new NativeMcpStdioSession({
        input: options.input ?? process.stdin,
        output: options.output ?? process.stdout,
        endpoint: lane,
        ...(bootstrap?.backend === "codex" ? { toolTimeoutMs: codexRelayToolTimeoutMs } : {}),
        serverInfo: { ...NATIVE_MCP_RELAY_SERVER_INFO },
        ...(recovering === undefined ? {} : { toolsListChanged: true }),
        limits: { maxInFlightRequests: MAX_NATIVE_MCP_IN_FLIGHT_PER_CONNECTION },
      });
    } catch {
      lane.close();
      return { status: "error" };
    }
    const started = session;
    void lane.closed.then(() => {
      if (sessionClosed) return;
      laneClosedFirst = true;
      // A continuity lane closes on its own only for a first-attempt protocol
      // failure; the relay then ends as a failed first open always did.
      if (recovering?.startupFailure !== undefined) started.dispose();
    });
    options.onStarted?.(session, lane);
    const reason = await session.closed;
    sessionClosed = true;
    lane.close();
    const startupFailure = recovering?.startupFailure;
    if (startupFailure !== undefined) return { status: startupFailure };
    return { status: "ended", reason, laneClosedFirst };
  } catch {
    return { status: "error" };
  } finally {
    if (routeTimer !== undefined) clearInterval(routeTimer);
    // #911/#912: a Windows argv read still in flight at shutdown (stdin EOF,
    // signal disposal, or any failure) is cancelled, and the relay does not
    // return — so the CLI does not exit — until that read settles or its
    // bounded cleanup is over.
    if (windowsArgvReads !== undefined) await windowsArgvReads.close();
  }
}

function ignore(): void {}

/**
 * Resolves true once every byte already accepted by `stream` has been handed
 * to the operating system. Writes are flushed in order, so an empty write's
 * callback is the barrier. Resolves false on a stream error, a stream that
 * can no longer write while bytes are still pending, or the deadline; nothing
 * is ever rewritten or retried.
 */
export function flushNativeMcpOutput(stream: Writable, timeoutMs: number = NATIVE_MCP_RELAY_FLUSH_TIMEOUT_MS): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (flushed: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stream.off("error", onError);
      stream.on("error", ignore);
      resolve(flushed);
    };
    const onError = (): void => finish(false);
    if (!stream.writable) {
      finish(stream.writableLength === 0 && !stream.errored);
      return;
    }
    stream.on("error", onError);
    // Deliberately referenced: a pending promise and a stuck stream do not keep
    // Node alive, so this deadline must, until finish() clears it on every path.
    timer = setTimeout(() => finish(false), timeoutMs);
    try {
      stream.write("", (error) => finish(!error));
    } catch {
      finish(false);
    }
  });
}

/** Writes one closed code to stderr (when given), flushes stdout and stderr, then exits. */
async function exitAfterFlush(code: number, closedCode?: string): Promise<never> {
  let exitCode = code;
  if (closedCode !== undefined) {
    try {
      process.stderr.write(`pi-review-gate native MCP relay: ${closedCode}\n`);
    } catch {
      // Nothing else may be written; the exit code still reports the failure.
    }
  }
  // A reply already handed to stdout must not be cut short by exit; failing
  // to flush it is never reported as a clean exit.
  if (!(await flushNativeMcpOutput(process.stdout))) exitCode = exitCode === 0 ? 1 : exitCode;
  await flushNativeMcpOutput(process.stderr);
  process.exit(exitCode);
}

/**
 * The provider CLI runs this compiled module as its MCP stdio server. When the
 * session ends the broker lane is closed at once (aborting any in-flight
 * request), then output already accepted by stdout is flushed (bounded). The
 * process exits zero only after a clean closure (input end, or SIGTERM/SIGINT
 * disposal) AND a successful flush. An abnormal closure (output failure or
 * overflow, invalid encoding, oversized frame, unsendable reply) may have
 * dropped replies the flush cannot recover, so, like a startup failure, it
 * writes one fixed code to stderr and exits nonzero.
 */
if (require.main === module) {
  let started: NativeMcpStdioSession | undefined;
  const stop = (): void => {
    if (started) started.dispose();
    else void exitAfterFlush(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  void runNativeMcpRelay({ onStarted: (session) => { started = session; } }).then(
    (outcome) => {
      if (outcome.status !== "ended") return exitAfterFlush(1, outcome.status);
      if (outcome.reason === "input_ended" || outcome.reason === "disposed") return exitAfterFlush(0);
      return exitAfterFlush(1, outcome.reason);
    },
    () => exitAfterFlush(1, "error"),
  );
}
