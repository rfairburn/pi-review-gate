/**
 * #912: exact, fail-closed Claude Code background-job inventory and attach
 * selection for one already-known native session.
 *
 * Claude Code documents `claude agents --json [--all]` as the external read of
 * session state ("every live session, plus background sessions that are still
 * working or blocked even when their process has exited"; `--all` adds
 * completed background sessions) and `claude attach <id|name>` as the way to
 * open a background session in a terminal. This module is the host-side
 * building block between the two, and nothing more.
 *
 * Execution (the same for every command it runs):
 *
 * - Only the EXACT launcher-resolved executable runs, bound to the identity
 *   (`dev`/`ino`) the launcher resolved, with the exact environment and working
 *   directory the launcher chose (the environment selects `CLAUDE_CONFIG_DIR`,
 *   so the supervisor instance and job set). Only two argv sets ever run:
 *   `--version` and `agents --json --all`.
 * - Before any spawn, the existing trusted-path rules of the Darwin Claude
 *   probe apply to every ancestor and the target: no links, owned by root or
 *   the effective user, not group/other writable (a root-owned sticky ancestor
 *   excepted), no setuid/setgid, executable; on macOS each object's extended
 *   ACL must be absent or owner-only (on Linux a POSIX ACL that grants write is
 *   visible as the group-class write bit, which is refused). The no-follow
 *   descriptor must be the resolved identity and a recognized native image
 *   (host ELF on Linux; on macOS the launcher's Darwin rules: the libuv
 *   `posix_spawn` precondition and the Mach-O classifier). The chain is
 *   re-observed after the proofs, before the spawn, and after the run: any
 *   change to the target (identity, mode, owner, size, `mtime`, `ctime`) or to
 *   an ancestor's identity, type, mode, or owner is refused; a watched
 *   directory's size and stamps are never authority
 *   ({@linkcode objectAuthority}). On macOS the extended ACL of every object in
 *   the path is proved ONCE per resolution, inside that resolution's deadline,
 *   abort, and cleanup bounds, each verdict bound to the object the proof
 *   observed ({@linkcode createOncePerResolutionAclProof}). Any change to the
 *   exact image still discards that read's answer (`executable-changed`).
 * - Shell-free entry: on macOS a direct absolute `spawn` (`shell: false`,
 *   libuv's `posix_spawn` path, which has no ENOEXEC retry). On Linux a direct
 *   `spawn` would go through libc `execvp`, which retries an ENOEXEC image
 *   through `/bin/sh` (observed with `shell: false` on Node 24 / libuv 1.52),
 *   so the target is entered from a child of this host's own running Node
 *   image (started through `/proc/self/exe`, never the replaceable
 *   `process.execPath`; no procfs means no spawn) by `process.execve` — the
 *   bare execve(2) system call, which never retries through a shell; a failed
 *   exec aborts that child instead. The child
 *   re-checks the target's identity immediately before the call. No Python,
 *   shell, PATH search, or other helper runs.
 * - Hard wall-clock bound, combined stdout+stderr byte cap, optional caller
 *   `AbortSignal`. The child leads its own process group; a forced stop
 *   SIGKILLs that group only while the leader is unreaped, and the result
 *   settles only once the group is observed empty.
 *
 * Proven context only:
 *
 * - The configuration Claude will read must already be initialized: on a fresh
 *   configuration, `claude agents --json` (2.1.334) creates `.claude.json` and a
 *   backup; on an initialized one, repeated reads were observed to write
 *   nothing. The read therefore runs only when the selected `.claude.json`
 *   exists, and any change to it or to its configuration directory across the
 *   read discards its answer. A completed read that left an observable
 *   initialized config in the same profile may be repeated inside the original
 *   deadline: once immediately, plus bounded startup-only backoff for file writes.
 *   Each repeat is judged against the fresh observation
 *   taken immediately before its own spawn, with the profile's authority
 *   (identity, type, both owners, and mode) unchanged.
 * - The build must be a well-formed STABLE version at or above the verified
 *   capability floor ({@linkcode CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION}), proven
 *   by a bounded `--version` run of the same image (same fingerprint as the
 *   inventory run) in the exact official `<major>.<minor>.<patch> (Claude Code)`
 *   form; anything else is `unverified-build` before the inventory is read. A
 *   floor is a compatibility admission, not a claim that every newer release
 *   was tested: the strict inventory parser, the exact UUID/workspace binding,
 *   and the one-to-one eight-hex short-id check still fail closed on any shape
 *   they do not know.
 *
 * Selection: only an exact `sessionId` match counts — never `name`, task text,
 * start time, list order, or recency; a case-variant UUID is ambiguity, and any
 * row without a `sessionId` makes the answer unavailable (it could be the
 * requested session). An attach invocation renders only from an
 * `exact-live-job` this module issued: a `background` row with exactly the
 * target UUID, exactly the expected `cwd`, a live positive `pid` with a
 * documented `status`, and a short `id` bound to that one row.
 *
 * Selector (observed on Claude Code 2.1.334, Linux): `claude attach`
 * prefix-matches its argument against job directory names, which are exactly
 * `/^[a-f0-9]{8}$/`, and disables name matching for an argument matching
 * `/^[a-f0-9]{1,8}$/`; an exact eight-hex short id therefore resolves by
 * equality and never falls back to a name. A full session UUID misses the id
 * path and falls through to partial NAME matching, so it is never a selector.
 *
 * Every failure is a closed outcome, never a thrown error. Raw provider output,
 * stderr, environment values, and session names are never logged, echoed in a
 * reason, or returned. This module starts, stops, attaches, or resumes nothing
 * of its own accord, writes no host state, and decides no ownership, custody,
 * review, or row status.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { release } from "node:os";
import { posix } from "node:path";
import { performance } from "node:perf_hooks";

import {
  assessDarwinDirectSpawnPrecondition,
  classifyDarwinNativeExecutable,
  createDarwinAclProof,
  type DarwinAclProof,
} from "./native-darwin-claude-version-probe";
import { isStableCliVersionAtLeast } from "./native-cli-version-floor";
import { emitClaudeRestoreTrace, type ClaudeRestoreTrace } from "./terminal-diagnostics";
import { NATIVE_HOOK_BOOTSTRAP_ENV } from "./native-hook-protocol";
import { NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV } from "./native-review-hook-protocol";
import {
  CLAUDE_SESSION_UUID,
  CLAUDE_SHORT_JOB_ID,
  PROVIDER_STATES,
  PROVIDER_STATUSES,
  PROVIDER_WAITING_FOR,
  hasOwn,
  own,
  parseClaudeAgentsInventoryRows,
  type NativeClaudeAgentsInventoryRow,
  type NativeClaudeProviderState,
  type NativeClaudeProviderStatus,
  type NativeClaudeProviderWaitingFor,
} from "./native-claude-agents-inventory-rows";

// The row vocabularies are the shared contract in ./native-claude-agents-inventory-rows;
// they stay re-exported here so this module's published outcome types are unchanged.
export type {
  NativeClaudeProviderState,
  NativeClaudeProviderStatus,
  NativeClaudeProviderWaitingFor,
} from "./native-claude-agents-inventory-rows";

/** The exact argv of the inventory read. */
export const CLAUDE_AGENTS_INVENTORY_ARGS: readonly string[] = Object.freeze(["agents", "--json", "--all"]);

/** The exact argv of the build check. */
export const CLAUDE_VERSION_ARGS: readonly string[] = Object.freeze(["--version"]);

/**
 * Verified capability floor: the oldest stable build on which the
 * `agents --json --all` row shape, its non-mutation on an initialized
 * configuration, and the short-id-only attach resolver were verified (2.1.334
 * and 2.1.335 were each verified on Linux). Stable builds at or above it are
 * admitted; older, prerelease, or unrecognized builds fail closed as
 * `unverified-build`.
 */
export const CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION = "2.1.334";

/** True for an exact observed version string the floor admits. */
export function isClaudeDaemonAttachSupportedVersion(version: unknown): boolean {
  return isStableCliVersionAtLeast(version, CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION);
}

/** Default wall-clock bound for one whole resolution (build check plus inventory). */
export const CLAUDE_AGENTS_INVENTORY_TIMEOUT_MS = 10_000;

/** Largest caller-supplied wall-clock bound accepted. */
export const CLAUDE_AGENTS_INVENTORY_MAX_TIMEOUT_MS = 30_000;

/** Combined stdout+stderr byte cap for one command run. */
export const CLAUDE_AGENTS_INVENTORY_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Extra settlement window after a run's own deadline, for confirming that the
 * child's process group is gone and re-observing the executable chain. An
 * absolute bound that a late settlement never extends.
 */
export const CLAUDE_AGENTS_INVENTORY_CLEANUP_MS = 1_000;

/**
 * How long an `exact-live-job` selection may be turned into an attach
 * invocation. The inventory is a point-in-time read.
 */
export const CLAUDE_ATTACH_SELECTION_MAX_AGE_MS = 5_000;

const CLAUDE_VERSION_STDOUT = /^(\d{1,6}\.\d{1,6}\.\d{1,6}) \(Claude Code\)\r?\n?$/u;

// ---------------------------------------------------------------------------
// Executable trust and image checks

const ELF_HEADER_BYTES = 64;
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46] as const;
const ELFCLASS64 = 2;
const ELFDATA2LSB = 1;
const EV_CURRENT = 1;
const ET_EXEC = 2;
const ET_DYN = 3;
const ELF_PHDR_BYTES = 56;
const ELF_MAX_PHDRS = 256;
const PT_LOAD = 1;
const PT_INTERP = 3;
const PT_GNU_PROPERTY = 0x6474e553;
const ELF_MAX_INTERP_BYTES = 4096;
const ELF_MAX_PROPERTY_BYTES = 1024;
/** `e_machine` for the Node architectures the native Claude build ships for. */
const ELF_MACHINE_BY_ARCH: Readonly<Record<string, number>> = Object.freeze({ x64: 62, arm64: 183 });

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const GROUP_OTHER_WRITE = 0o022;
const SET_ID_BITS = 0o6000;
const STICKY = 0o1000;
const MAX_PATH_BYTES = 1024;
const MAX_COMPONENT_BYTES = 255;

/** The launcher-resolved identity of the exact executable. */
export interface NativeClaudeExecutableIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Host facts the checks are assessed against (a seam so either OS's rules are testable anywhere). */
export interface NativeClaudeExecutableHostFacts {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly effectiveUid: number;
  /** `process.versions.uv`. */
  readonly uvVersion: string | undefined;
  /** `os.release()`. */
  readonly osRelease: string;
}

function currentHostFacts(): NativeClaudeExecutableHostFacts {
  return {
    platform: process.platform,
    arch: process.arch,
    effectiveUid: typeof process.geteuid === "function" ? process.geteuid() : -1,
    uvVersion: process.versions.uv,
    osRelease: release(),
  };
}

/** No-follow facts of one filesystem object. */
export interface NativeClaudeObjectState {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

function stateOf(stats: BigIntStats): NativeClaudeObjectState {
  return {
    dev: stats.dev, ino: stats.ino, mode: Number(stats.mode), uid: Number(stats.uid), gid: Number(stats.gid),
    size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs,
  };
}

/** Same object with the same path authority ({@linkcode objectAuthority}). */
function sameAuthority(a: NativeClaudeObjectState, b: NativeClaudeObjectState): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid;
}

/** The exact executable image: same authority, `ctime`, size, and `mtime`. */
function sameContent(a: NativeClaudeObjectState, b: NativeClaudeObjectState): boolean {
  return sameAuthority(a, b) && a.ctimeNs === b.ctimeNs && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function fingerprint(state: NativeClaudeObjectState): string {
  return `${state.dev}:${state.ino}:${state.size}:${state.mtimeNs}:${state.ctimeNs}`;
}

/**
 * One object's path authority: identity, type, both owners, and mode. Size and
 * stamps are absent: an unrelated entry beside the object moves them without
 * changing who may replace anything.
 */
function objectAuthority(stats: BigIntStats): string {
  const mode = Number(stats.mode);
  return `${stats.dev}:${stats.ino}:${mode & S_IFMT}:${stats.uid}:${stats.gid}:${mode}`;
}

/** `/a/b/c` → `["/", "/a", "/a/b"]`, or `null` when not absolute, normalized, and bounded. */
function ancestorsOf(file: string): string[] | null {
  if (file.length < 2 || file.includes("\0") || Buffer.byteLength(file) >= MAX_PATH_BYTES) return null;
  if (!file.startsWith("/") || file.endsWith("/") || posix.normalize(file) !== file) return null;
  const parts = file.slice(1).split("/");
  for (const part of parts) {
    if (part.length === 0 || part === "." || part === ".." || Buffer.byteLength(part) > MAX_COMPONENT_BYTES) return null;
  }
  const ancestors = ["/"];
  for (let index = 1; index < parts.length; index += 1) ancestors.push(`/${parts.slice(0, index).join("/")}`);
  return ancestors;
}

function trustedAncestor(state: NativeClaudeObjectState, euid: number): boolean {
  if ((state.mode & S_IFMT) !== S_IFDIR || (state.uid !== 0 && state.uid !== euid)) return false;
  if ((state.mode & GROUP_OTHER_WRITE) === 0) return true;
  // A root-owned sticky directory lets others add entries but not rename or
  // remove the trusted entry beneath it.
  return state.uid === 0 && (state.mode & STICKY) !== 0;
}

function trustedTarget(state: NativeClaudeObjectState, euid: number): boolean {
  if ((state.mode & S_IFMT) !== S_IFREG || (state.uid !== 0 && state.uid !== euid)) return false;
  if ((state.mode & (GROUP_OTHER_WRITE | SET_ID_BITS)) !== 0) return false;
  const executeBit = state.uid === euid ? 0o100 : 0o001;
  return (state.mode & executeBit) !== 0;
}

type HeaderReader = (position: number, length: number) => Promise<Uint8Array>;

/**
 * A native ELF executable the kernel's ELF loader accepts for this host:
 * 64-bit little-endian `EV_CURRENT`, `ET_EXEC`/`ET_DYN`, the host `e_machine`,
 * the 64-bit header and entry sizes, a bounded program-header table inside the
 * file, at least one `PT_LOAD`, every `PT_LOAD` (with `p_filesz <= p_memsz`),
 * `PT_INTERP`, and `PT_GNU_PROPERTY` segment inside the file, a bounded
 * `PT_INTERP` that is NUL-terminated (as the loader requires), and a bounded
 * `PT_GNU_PROPERTY`. On Linux this is defence in depth only: the target is
 * entered by bare execve(2), so an image the loader still rejects aborts the
 * entry child rather than reaching a shell.
 */
async function isHostNativeElf(read: HeaderReader, size: bigint, arch: string): Promise<boolean> {
  if (size < BigInt(ELF_HEADER_BYTES)) return false;
  const head = await read(0, ELF_HEADER_BYTES);
  if (head.byteLength !== ELF_HEADER_BYTES) return false;
  for (let index = 0; index < ELF_MAGIC.length; index += 1) {
    if (head[index] !== ELF_MAGIC[index]) return false;
  }
  if (head[4] !== ELFCLASS64 || head[5] !== ELFDATA2LSB || head[6] !== EV_CURRENT) return false;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const type = view.getUint16(16, true);
  if (type !== ET_EXEC && type !== ET_DYN) return false;
  const machine = ELF_MACHINE_BY_ARCH[arch];
  if (machine === undefined || view.getUint16(18, true) !== machine) return false;
  if (view.getUint32(20, true) !== EV_CURRENT) return false;
  const phoff = view.getBigUint64(32, true);
  if (view.getUint16(52, true) !== ELF_HEADER_BYTES || view.getUint16(54, true) !== ELF_PHDR_BYTES) return false;
  const phnum = view.getUint16(56, true);
  if (phnum < 1 || phnum > ELF_MAX_PHDRS) return false;
  const tableBytes = phnum * ELF_PHDR_BYTES;
  if (phoff < BigInt(ELF_HEADER_BYTES) || phoff + BigInt(tableBytes) > size || phoff > BigInt(Number.MAX_SAFE_INTEGER)) {
    return false;
  }
  const table = await read(Number(phoff), tableBytes);
  if (table.byteLength !== tableBytes) return false;
  const entries = new DataView(table.buffer, table.byteOffset, table.byteLength);
  let loads = 0;
  for (let index = 0; index < phnum; index += 1) {
    const at = index * ELF_PHDR_BYTES;
    const kind = entries.getUint32(at, true);
    if (kind !== PT_LOAD && kind !== PT_INTERP && kind !== PT_GNU_PROPERTY) continue;
    const offset = entries.getBigUint64(at + 8, true);
    const fileSize = entries.getBigUint64(at + 32, true);
    if (offset + fileSize > size) return false;
    if (kind === PT_LOAD) {
      if (fileSize > entries.getBigUint64(at + 40, true)) return false;
      loads += 1;
    } else if (kind === PT_INTERP) {
      if (fileSize < 2n || fileSize > BigInt(ELF_MAX_INTERP_BYTES)) return false;
      const interp = await read(Number(offset), Number(fileSize));
      if (interp.byteLength !== Number(fileSize) || interp[interp.byteLength - 1] !== 0) return false;
    } else if (fileSize > BigInt(ELF_MAX_PROPERTY_BYTES)) {
      return false;
    }
  }
  return loads > 0;
}

/** Everything the pre-spawn and post-run observations compare. */
export interface NativeClaudeTrustSnapshot {
  readonly ancestors: readonly NativeClaudeObjectState[];
  readonly target: NativeClaudeObjectState;
}

async function observeChain(ancestors: readonly string[], file: string): Promise<NativeClaudeTrustSnapshot | null> {
  try {
    const observed: NativeClaudeObjectState[] = [];
    for (const path of ancestors) observed.push(stateOf(await lstat(path, { bigint: true })));
    return { ancestors: observed, target: stateOf(await lstat(file, { bigint: true })) };
  } catch {
    return null;
  }
}

/** Outcome of one chain revalidation; `unchanged` carries the observed chain to compare against next. */
type ChainRevalidation =
  | { readonly status: "unchanged"; readonly snapshot: NativeClaudeTrustSnapshot }
  | { readonly status: "changed" };

/**
 * Re-observe the exact chain against the last proven one.
 *
 * - The target must be the exact same image: identity, mode, owner, size,
 *   `mtime`, and `ctime`.
 * - Every ancestor must be the same object of the same type, mode, and owners
 *   ({@linkcode objectAuthority}); its size and stamps are not authority.
 * - macOS extended ACLs are not listed again here: they were proved once for
 *   this resolution, each accepted verdict bound to the exact object the proof
 *   observed ({@linkcode createOncePerResolutionAclProof}). Every other change
 *   to the exact chain is still `changed`.
 */
async function revalidateChain(
  proven: NativeClaudeTrustSnapshot,
  ancestors: readonly string[],
  file: string,
  trace?: ClaudeRestoreTrace,
): Promise<ChainRevalidation> {
  const changed = (code: string): ChainRevalidation => {
    emitClaudeRestoreTrace(trace, "posix-executable", code);
    return { status: "changed" };
  };
  const observed = await observeChain(ancestors, file);
  if (observed === null || observed.ancestors.length !== proven.ancestors.length
    || ancestors.length !== proven.ancestors.length) {
    return changed("recheck-chain-unobservable");
  }
  if (!sameContent(proven.target, observed.target)) return changed("recheck-image-changed");
  for (let index = 0; index < proven.ancestors.length; index += 1) {
    if (!sameAuthority(proven.ancestors[index]!, observed.ancestors[index]!)) return changed("recheck-ancestor-changed");
  }
  return { status: "unchanged", snapshot: { ancestors: observed.ancestors, target: proven.target } };
}

/** Read each identity field exactly once into a frozen copy, or `undefined`. */
function snapshotIdentity(identity: unknown): NativeClaudeExecutableIdentity | undefined {
  if (identity === null || typeof identity !== "object") return undefined;
  const { dev, ino } = identity as { dev?: unknown; ino?: unknown };
  return typeof dev === "bigint" && typeof ino === "bigint" && dev >= 0n && ino > 0n
    ? Object.freeze({ dev, ino }) : undefined;
}

/** Outcome of the pre-spawn checks; `accepted` carries the observed chain. */
export type NativeClaudeExecutableAssessment =
  | { readonly status: "accepted"; readonly snapshot: NativeClaudeTrustSnapshot }
  | { readonly status: "refused" }
  /** A macOS ACL listing child could not be confirmed settled within its bound. */
  | { readonly status: "cleanup-unconfirmed" }
  | { readonly status: "unsupported-platform" };

/**
 * A macOS ACL proof handed the no-follow state the caller observed, so a
 * remembered verdict is judged against the object it will revalidate.
 */
type ObservedDarwinAclProof = (
  path: string,
  deadline: number,
  observed: NativeClaudeObjectState,
) => ReturnType<DarwinAclProof>;

/** Seams for {@linkcode assessNativeClaudeExecutable}; production omits them. */
export interface NativeClaudeExecutableAssessmentDeps {
  readonly host?: NativeClaudeExecutableHostFacts;
  readonly trace?: ClaudeRestoreTrace;
  /** macOS extended-ACL proof (default: the launcher's `ls -lde` proof). */
  readonly acl?: ObservedDarwinAclProof;
  /** Monotonic deadline for the macOS ACL listings. */
  readonly deadline?: number;
}

/**
 * Assess the exact executable before any spawn: trusted path, resolved
 * identity, no-follow descriptor, native image, macOS ACLs, then a full
 * re-observation. Never throws; any failure to prove is `refused`.
 */
export async function assessNativeClaudeExecutable(
  file: string,
  identity: NativeClaudeExecutableIdentity,
  deps: NativeClaudeExecutableAssessmentDeps = {},
): Promise<NativeClaudeExecutableAssessment> {
  const refused = (code: string): NativeClaudeExecutableAssessment => {
    emitClaudeRestoreTrace(deps.trace, "posix-executable", code);
    return { status: "refused" };
  };
  const host = deps.host ?? currentHostFacts();
  if (host.platform !== "linux" && host.platform !== "darwin") return { status: "unsupported-platform" };
  // The identity is read once, before any await, and only the copy is compared.
  const expected = snapshotIdentity(identity);
  if (typeof file !== "string" || expected === undefined) return refused("invalid-identity");
  const ancestors = ancestorsOf(file);
  if (ancestors === null) return refused("invalid-path-shape");
  if (host.platform === "darwin" && assessDarwinDirectSpawnPrecondition({
    platform: host.platform, uvVersion: host.uvVersion, osRelease: host.osRelease,
  }) !== "satisfied") {
    return refused("runtime-precondition-unproved");
  }
  const before = await observeChain(ancestors, file);
  if (before === null) return refused("chain-unobservable");
  if (!before.ancestors.every((state) => trustedAncestor(state, host.effectiveUid))) return refused("ancestor-untrusted");
  if (!trustedTarget(before.target, host.effectiveUid)) return refused("image-untrusted");
  if (before.target.dev !== expected.dev || before.target.ino !== expected.ino) return refused("image-identity-changed");

  let handle: FileHandle | undefined;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const opened = handle;
    if (!sameContent(before.target, stateOf(await opened.stat({ bigint: true })))) return refused("opened-image-changed");
    const read: HeaderReader = async (position, length) => {
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await opened.read(buffer, offset, length - offset, position + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return buffer.subarray(0, offset);
    };
    const native = host.platform === "linux"
      ? await isHostNativeElf(read, before.target.size, host.arch)
      : (await classifyDarwinNativeExecutable(read, before.target.size)) !== null;
    if (!native) return refused("image-not-native");
  } catch {
    return refused("image-unreadable");
  } finally {
    await handle?.close().catch(() => undefined);
  }

  const acl: ObservedDarwinAclProof | undefined = host.platform === "darwin" ? deps.acl ?? createDarwinAclProof() : undefined;
  const deadline = deps.deadline ?? performance.now() + CLAUDE_AGENTS_INVENTORY_TIMEOUT_MS;
  if (acl !== undefined) {
    // macOS extended ACLs can grant replacement independently of mode bits; each
    // proof is handed the state this very observation recorded for that path.
    for (const [index, path] of [...ancestors, file].entries()) {
      const observed = before.ancestors[index] ?? before.target;
      let verdict: string;
      try { verdict = await acl(path, deadline, observed); } catch { return refused("initial-acl-unprovable"); }
      if (verdict === "cleanup-unconfirmed") return { status: "cleanup-unconfirmed" };
      if (verdict !== "no-acl" && verdict !== "owner-only") return refused(verdict === "unprovable" ? "initial-acl-unprovable" : "initial-acl-untrusted");
    }
  }

  // The post-proof fence: the exact target and unchanged ancestor authority.
  const after = await revalidateChain(before, ancestors, file, deps.trace);
  if (after.status !== "unchanged") return { status: "refused" };
  return { status: "accepted", snapshot: after.snapshot };
}

/**
 * #953: wrap the macOS extended-ACL proof so one resolution lists each
 * executable-path object at most once. An accepted verdict (`no-acl` or
 * `owner-only`) is remembered with the no-follow state the caller observed, so a
 * later check of the same resolution reuses it only while its own observation
 * carries the same authority; anything the proof could not accept is never
 * remembered. The proof, its deadline, and its cleanup stay exactly the
 * launcher's: reuse starts no listing child and awaits nothing before the proof,
 * so a cache miss cannot start a listing after the runner's interruption guard. A
 * verdict that does not describe the observed state is `unprovable` -- refused
 * before any spawn -- and the next resolution proves the path from scratch.
 *
 * The accepted tradeoff: an ACL-only change that leaves all compared metadata
 * unchanged is not seen until the next resolution. The listing is pathname-based,
 * not an atomic binding through exec; the target's full fingerprint is still
 * checked at every observation, so the gap never widens past one resolution.
 */
export function createOncePerResolutionAclProof(acl: DarwinAclProof = createDarwinAclProof()): ObservedDarwinAclProof {
  const proven = new Map<string, { readonly observed: NativeClaudeObjectState; readonly verdict: "no-acl" | "owner-only" }>();
  return async (path, deadline, observed) => {
    const remembered = proven.get(path);
    if (remembered !== undefined) {
      return sameAuthority(remembered.observed, observed) ? remembered.verdict : "unprovable";
    }
    const verdict = await acl(path, deadline);
    if (verdict === "no-acl" || verdict === "owner-only") proven.set(path, { observed, verdict });
    return verdict;
  };
}

// ---------------------------------------------------------------------------
// Bounded command runner

/** Bounds and context for one command run. */
export interface NativeClaudeCommandRunOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly identity: NativeClaudeExecutableIdentity;
  readonly timeoutMs: number;
  /** Optional absolute monotonic cutoff shared by the resolver's commands. */
  readonly deadline?: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
  /**
   * The image fingerprint an earlier run of this executable reported (the
   * resolver passes the build-checked `--version` image to the inventory run);
   * an assessed image that differs is `executable-changed` and never spawns.
   */
  readonly expectedImage?: string;
  /**
   * Last check after the executable assessment and immediately before the
   * spawn (the resolver rechecks the configuration here); a non-`undefined`
   * answer refuses the spawn with that kind.
   */
  readonly beforeSpawn?: () => Promise<"config-mutated" | "timeout" | "aborted" | undefined>;
}

/**
 * Closed result of one bounded run. Only `completed` (exit 0, no signal,
 * inside the bound, process group observed empty, executable chain unchanged)
 * carries stdout and the assessed image fingerprint.
 */
export type NativeClaudeCommandRunResult =
  | { readonly kind: "completed"; readonly stdout: string; readonly image: string }
  | { readonly kind: "abnormal-exit" }
  | { readonly kind: "timeout" }
  | { readonly kind: "oversized" }
  | { readonly kind: "aborted" }
  | { readonly kind: "unsupported-platform" }
  /** The executable failed the trust, identity, or image checks; nothing was spawned. */
  | { readonly kind: "executable-refused" }
  /** The executable chain changed across the run. */
  | { readonly kind: "executable-changed" }
  /** The pre-spawn configuration recheck failed; nothing was spawned. */
  | { readonly kind: "config-mutated" }
  /** The child's process group could not be confirmed gone within the bound. */
  | { readonly kind: "cleanup-unconfirmed" }
  | { readonly kind: "failed" };

/**
 * Runner seam for tests only; production uses {@linkcode runBoundedNativeClaudeCommand}.
 * The fourth argument is the same production dependency bundle the real runner
 * receives (diagnostics and this resolution's macOS ACL proof), so a test
 * runner can observe what the resolution actually proved.
 */
export type NativeClaudeCommandRunner = (
  file: string,
  args: readonly string[],
  options: NativeClaudeCommandRunOptions,
  deps?: NativeClaudeCommandRunDeps,
) => Promise<NativeClaudeCommandRunResult>;

/** Process-group operations; production uses `process.kill`. */
type GroupSignal = (pgid: number, signal: NodeJS.Signals | 0) => void;
const productionGroupSignal: GroupSignal = (pgid, signal) => { process.kill(-pgid, signal); };

/** Test seams for {@linkcode runBoundedNativeClaudeCommand}; production omits them. */
export interface NativeClaudeCommandRunDeps {
  readonly host?: NativeClaudeExecutableHostFacts;
  readonly trace?: ClaudeRestoreTrace;
  readonly acl?: ObservedDarwinAclProof;
  readonly groupSignal?: GroupSignal;
  /** Replace the pre-spawn assessment (tests of the entry path itself only). */
  readonly assess?: (file: string, identity: NativeClaudeExecutableIdentity) => Promise<NativeClaudeExecutableAssessment>;
}

/**
 * Linux entry child, run by this host's own running Node image (entered through
 * `/proc/self/exe`, never `process.execPath`) with an empty startup
 * environment. It reads one JSON payload `{file, args, env, dev, ino, ctimeNs}`
 * from stdin (so neither the environment nor the argv appears in its own argv
 * or environment), re-checks the target's no-follow identity, and replaces
 * itself with the target through `process.execve` — the bare execve(2) call,
 * which never retries through `/bin/sh`. Any validation failure exits 126; a
 * failed exec aborts the child. The pid, process group, and pipes carry over.
 */
const LINUX_ENTRY_SOURCE = `"use strict";
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  let request;
  try { request = JSON.parse(input); } catch { process.exit(126); }
  if (request === null || typeof request !== "object" || typeof request.file !== "string"
      || !request.file.startsWith("/") || !Array.isArray(request.args)
      || !request.args.every((arg) => typeof arg === "string")
      || request.env === null || typeof request.env !== "object"
      || !Object.values(request.env).every((value) => typeof value === "string")
      || typeof request.dev !== "string" || typeof request.ino !== "string"
      || typeof request.ctimeNs !== "string" || typeof process.execve !== "function") process.exit(126);
  let stats;
  try { stats = fs.lstatSync(request.file, { bigint: true }); } catch { process.exit(126); }
  if (!stats.isFile() || String(stats.dev) !== request.dev || String(stats.ino) !== request.ino
      || String(stats.ctimeNs) !== request.ctimeNs) process.exit(126);
  process.execve(request.file, [request.file, ...request.args], request.env);
});
`;

/**
 * The running Node image on Linux: in the spawned child, `/proc/self/exe`
 * names the image already executing (the host's own runtime), not an
 * installation path that could have been replaced. There is no fallback.
 */
const LINUX_RUNNING_IMAGE = "/proc/self/exe";

/** True when the group is observed empty (ESRCH); anything else is "not confirmed". */
function groupGone(pgid: number, signal: GroupSignal): boolean {
  try {
    signal(pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ESRCH";
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** One run's admission inputs, each read exactly once before any `await`. */
interface RunAdmission {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly identity: NativeClaudeExecutableIdentity;
  readonly timeoutMs: number;
  readonly deadline: number | undefined;
  readonly maxOutputBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly beforeSpawn: NativeClaudeCommandRunOptions["beforeSpawn"];
  readonly expectedImage: string | undefined;
}

/**
 * Copy the argv and options once, validating every bound; the run uses only
 * this copy, so later caller mutation (or a getter) cannot change what is
 * checked, spawned, or sent to the entry child. `undefined` refuses the run.
 */
function snapshotRunAdmission(args: unknown, options: unknown): RunAdmission | undefined {
  try {
    if (!Array.isArray(args) || options === null || typeof options !== "object") return undefined;
    const length: unknown = args.length;
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > 8) return undefined;
    const argv: string[] = [];
    for (let index = 0; index < length; index += 1) {
      const value: unknown = args[index];
      if (typeof value !== "string") return undefined;
      argv.push(value);
    }
    const { env, cwd, identity, timeoutMs, deadline, maxOutputBytes, signal, beforeSpawn, expectedImage } =
      options as Record<keyof NativeClaudeCommandRunOptions, unknown>;
    const envCopy = snapshotEnv(env);
    const identityCopy = snapshotIdentity(identity);
    if (envCopy === undefined || identityCopy === undefined || !isAbsoluteNormalized(cwd)
      || typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0
      || timeoutMs > CLAUDE_AGENTS_INVENTORY_MAX_TIMEOUT_MS
      || (deadline !== undefined && (typeof deadline !== "number" || !Number.isFinite(deadline)))
      || typeof maxOutputBytes !== "number" || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0
      || maxOutputBytes > CLAUDE_AGENTS_INVENTORY_MAX_OUTPUT_BYTES
      || (signal !== undefined && !(signal instanceof AbortSignal))
      || (beforeSpawn !== undefined && typeof beforeSpawn !== "function")
      || (expectedImage !== undefined && typeof expectedImage !== "string")) {
      return undefined;
    }
    return Object.freeze({
      args: Object.freeze(argv),
      env: envCopy,
      cwd,
      identity: identityCopy,
      timeoutMs,
      deadline,
      maxOutputBytes,
      signal,
      beforeSpawn: beforeSpawn as NativeClaudeCommandRunOptions["beforeSpawn"],
      expectedImage,
    });
  } catch {
    // A throwing getter or proxy trap is a refusal, never an exception.
    return undefined;
  }
}

/** Read through a call so a check after an `await` is not narrowed by an earlier one. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Run the exact executable once with one of the two permitted argv sets,
 * shell-free, on Linux or macOS. Never rejects; never exposes output from
 * anything but a clean, in-bound, fully settled run of the unchanged image.
 */
export async function runBoundedNativeClaudeCommand(
  file: string,
  args: readonly string[],
  options: NativeClaudeCommandRunOptions,
  deps: NativeClaudeCommandRunDeps = {},
): Promise<NativeClaudeCommandRunResult> {
  // Every launch-admission input is copied once, here; nothing below rereads
  // the caller's argv or options.
  const admission = snapshotRunAdmission(args, options);
  if (admission === undefined) return { kind: "failed" };
  const argv = admission.args;
  const signal = admission.signal;
  if (isAborted(signal)) return { kind: "aborted" };
  const host = deps.host ?? currentHostFacts();
  if (host.platform !== "linux" && host.platform !== "darwin") return { kind: "unsupported-platform" };
  if (host.platform === "linux" && typeof (process as { execve?: unknown }).execve !== "function") {
    return { kind: "unsupported-platform" };
  }
  if (!sameArgs(argv, CLAUDE_VERSION_ARGS) && !sameArgs(argv, CLAUDE_AGENTS_INVENTORY_ARGS)) return { kind: "failed" };
  const groupSignal = deps.groupSignal ?? productionGroupSignal;
  const deadline = Math.min(performance.now() + admission.timeoutMs, admission.deadline ?? Infinity);
  const cleanupDeadline = deadline + CLAUDE_AGENTS_INVENTORY_CLEANUP_MS;

  // The checks race the same deadline and the caller's signal: an abandoned
  // check never spawns.
  let stopWaiting = (): void => undefined;
  const interrupted = new Promise<"timeout" | "aborted">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), Math.max(0, Math.ceil(deadline - performance.now())));
    const onAbort = (): void => resolve("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    stopWaiting = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
  });
  // macOS ACL listings are owned children: track the one in flight so an
  // interruption still waits for its own bounded cleanup, and start no new
  // listing once interrupted.
  const acl: ObservedDarwinAclProof | undefined = host.platform === "darwin" ? deps.acl ?? createDarwinAclProof() : undefined;
  let abandoned = false;
  let activeAcl: ReturnType<DarwinAclProof> | undefined;
  const guardedAcl: ObservedDarwinAclProof | undefined = acl === undefined ? undefined : (path, at, observed) => {
    if (abandoned || isAborted(signal) || performance.now() >= at) return Promise.resolve("unprovable");
    activeAcl = acl(path, at, observed);
    return activeAcl;
  };
  // Abandon further listings and wait for the one in flight to settle, never
  // past this run's absolute cleanup deadline: true when its cleanup is
  // unconfirmed, either reported by the listing or not settled by then.
  const abandonAcl = async (): Promise<boolean> => {
    abandoned = true;
    const listing = activeAcl;
    if (listing === undefined) return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const verdict = await Promise.race([
        listing.catch(() => "unprovable" as const),
        new Promise<"unsettled">((resolve) => {
          timer = setTimeout(() => resolve("unsettled"), Math.max(0, cleanupDeadline - performance.now()));
        }),
      ]);
      return verdict === "cleanup-unconfirmed" || verdict === "unsettled";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const assess = deps.assess ?? ((target: string, identity: NativeClaudeExecutableIdentity) =>
    assessNativeClaudeExecutable(target, identity, {
      host,
      deadline,
      trace: deps.trace,
      ...(guardedAcl !== undefined ? { acl: guardedAcl } : {}),
    }));
  let assessment: NativeClaudeExecutableAssessment | "timeout" | "aborted";
  try {
    assessment = await Promise.race([assess(file, admission.identity), interrupted]);
  } catch {
    emitClaudeRestoreTrace(deps.trace, "posix-executable", "assessment-threw");
    assessment = { status: "refused" };
  } finally {
    stopWaiting();
  }
  if (assessment === "timeout" || assessment === "aborted") {
    return { kind: await abandonAcl() ? "cleanup-unconfirmed" : assessment };
  }
  if (assessment.status === "cleanup-unconfirmed") return { kind: "cleanup-unconfirmed" };
  if (assessment.status === "unsupported-platform") return { kind: "unsupported-platform" };
  if (assessment.status === "refused") return { kind: "executable-refused" };
  // Every listing the assessment started has settled with an accepted verdict.
  activeAcl = undefined;
  if (isAborted(signal)) return { kind: "aborted" };
  if (performance.now() >= deadline) return { kind: "timeout" };
  let snapshot = assessment.snapshot;
  // Only the image an earlier run of this resolution assessed may run next.
  if (admission.expectedImage !== undefined && fingerprint(snapshot.target) !== admission.expectedImage) {
    return { kind: "executable-changed" };
  }
  const env = admission.env;
  const cwd = admission.cwd;
  const beforeSpawn = admission.beforeSpawn;
  if (beforeSpawn !== undefined) {
    // The hook is bounded by this run's own deadline and signal: a hook that
    // never settles cannot hold the runner, and no child starts after it.
    let checked: { readonly value: "config-mutated" | "timeout" | "aborted" | undefined } | "timeout" | "aborted";
    try {
      checked = await withinDeadline(beforeSpawn, deadline, signal);
    } catch {
      return { kind: "config-mutated" };
    }
    if (typeof checked === "string") return { kind: checked };
    if (checked.value !== undefined) return { kind: checked.value };
    if (isAborted(signal)) return { kind: "aborted" };
    if (performance.now() >= deadline) return { kind: "timeout" };
    // The hook awaited after the assessment's last observation: observe the
    // exact chain again, under the same bounds, so a replacement made during
    // the wait is refused before the spawn rather than discarded after it.
    const chain = ancestorsOf(file);
    if (chain === null) return { kind: "executable-changed" };
    let reobserved: { readonly value: ChainRevalidation } | "timeout" | "aborted";
    try {
      reobserved = await withinDeadline(() => revalidateChain(snapshot, chain, file, deps.trace), deadline, signal);
    } catch {
      reobserved = { value: { status: "changed" } };
    }
    if (typeof reobserved === "string") return { kind: reobserved };
    if (reobserved.value.status !== "unchanged") return { kind: "executable-changed" };
    snapshot = reobserved.value.snapshot;
  }

  // The final await can yield after its own deadline and abort checks: decide
  // on the live signal and clock immediately before the spawn, since the
  // child's abort listener exists only after it.
  if (isAborted(signal)) return { kind: "aborted" };
  if (performance.now() >= deadline) return { kind: "timeout" };

  const run = await new Promise<NativeClaudeCommandRunResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = host.platform === "linux"
        // Re-enter the running Node image itself, never the replaceable pathname it
        // was started from; without procfs the spawn fails and nothing runs.
        ? spawn(LINUX_RUNNING_IMAGE, ["-e", LINUX_ENTRY_SOURCE], {
          env: {}, cwd, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
        })
        : spawn(file, [...argv], {
          env: { ...env }, cwd, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        });
    } catch {
      // Spawn validation errors can quote environment values; the result is a code only.
      resolve({ kind: "failed" });
      return;
    }
    const pid = child.pid;
    let outcome: NativeClaudeCommandRunResult | undefined;
    let settling = false;
    const stdout: Buffer[] = [];
    let total = 0;
    const leaderUnreaped = (): boolean => child.exitCode === null && child.signalCode === null;
    const settle = async (): Promise<void> => {
      if (settling) return;
      settling = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // No pid: the spawn itself failed and there is nothing to confirm.
      let confirmed = pid === undefined;
      if (pid !== undefined) {
        while (performance.now() < cleanupDeadline) {
          if (!leaderUnreaped() && groupGone(pid, groupSignal)) { confirmed = true; break; }
          await sleep(10);
        }
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      resolve(confirmed ? outcome ?? { kind: "failed" } : { kind: "cleanup-unconfirmed" });
    };
    const stop = (result: NativeClaudeCommandRunResult): void => {
      if (outcome !== undefined) return;
      outcome = result;
      // Signal the group only while the leader is unreaped: its zombie pins the id.
      if (pid !== undefined && leaderUnreaped()) {
        try { groupSignal(pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      void settle();
    };
    const onAbort = (): void => stop({ kind: "aborted" });
    const timer = setTimeout(() => stop({ kind: "timeout" }), Math.max(0, deadline - performance.now()));
    signal?.addEventListener("abort", onAbort, { once: true });
    const account = (chunk: Buffer, keep: boolean): void => {
      if (outcome !== undefined) return;
      total += chunk.length;
      if (total > admission.maxOutputBytes) {
        stop({ kind: "oversized" });
        return;
      }
      if (keep) stdout.push(chunk);
    };
    child.stdout?.on("data", (chunk: Buffer) => account(chunk, true));
    child.stderr?.on("data", (chunk: Buffer) => account(chunk, false));
    child.stdout?.on("error", () => stop({ kind: "failed" }));
    child.stderr?.on("error", () => stop({ kind: "failed" }));
    child.stdin?.on("error", () => stop({ kind: "failed" }));
    child.on("error", () => stop({ kind: "failed" }));
    child.on("close", (status: number | null, exitSignal: NodeJS.Signals | null) => {
      if (outcome === undefined) {
        if (isAborted(signal)) outcome = { kind: "aborted" };
        else if (performance.now() >= deadline) outcome = { kind: "timeout" };
        else outcome = status === 0 && exitSignal === null
          ? { kind: "completed", stdout: Buffer.concat(stdout).toString("utf8"), image: fingerprint(snapshot.target) }
          : { kind: "abnormal-exit" };
      }
      void settle();
    });
    if (host.platform === "linux") {
      child.stdin?.end(JSON.stringify({
        file, args: argv, env,
        dev: String(snapshot.target.dev), ino: String(snapshot.target.ino), ctimeNs: String(snapshot.target.ctimeNs),
      }));
    }
  });
  if (run.kind !== "completed") return run;

  // Evidence only from the exact, unchanged chain that was assessed.
  const ancestors = ancestorsOf(file);
  if (ancestors === null) return { kind: "executable-changed" };
  // Every earlier listing settled with an accepted verdict, and the post-run
  // check starts none: it only re-observes the proven chain.
  activeAcl = undefined;
  let disposeInterruption = (): void => undefined;
  const postRunInterrupted = new Promise<"late" | "aborted">((resolve) => {
    const timer = setTimeout(() => resolve("late"), Math.max(0, cleanupDeadline - performance.now()));
    const onAbort = (): void => resolve("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    disposeInterruption = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
  });
  let after: ChainRevalidation | "late" | "aborted";
  try {
    after = await Promise.race([
      revalidateChain(snapshot, ancestors, file, deps.trace)
        .catch((): ChainRevalidation => ({ status: "changed" })),
      postRunInterrupted,
    ]);
  } finally {
    disposeInterruption();
  }
  if (typeof after === "string") return { kind: after === "late" ? "timeout" : "aborted" };
  // Decide on the live signal and clock before publishing any evidence.
  if (isAborted(signal)) return { kind: "aborted" };
  if (performance.now() >= cleanupDeadline) return { kind: "timeout" };
  if (after.status !== "unchanged") return { kind: "executable-changed" };
  return run;
}

// ---------------------------------------------------------------------------
// Outcomes

/** The verified attach selector: the provider's exact short job id, never a UUID or name. */
export interface NativeClaudeAttachSelector {
  readonly kind: "short-id";
  readonly value: string;
}

/** The only outcome that can render an attach invocation. */
export interface NativeClaudeExactLiveJob {
  readonly outcome: "exact-live-job";
  readonly sessionId: string;
  /** The exact expected workspace, equal to the row's `cwd`. */
  readonly workspace: string;
  readonly selector: NativeClaudeAttachSelector;
  /** The exact observed stable build (at or above the floor) that produced the inventory; absent from a pure classification. */
  readonly providerVersion?: string;
  readonly pid: number;
  readonly providerStatus: NativeClaudeProviderStatus;
  readonly providerState: NativeClaudeProviderState;
  /** Present only when the provider printed it beside `status: "waiting"`. */
  readonly waitingFor?: NativeClaudeProviderWaitingFor;
}

/**
 * #953: exactly one row carries the exact session UUID, it is an `interactive`
 * conversation, and it is listed in the exact expected workspace. That is a
 * positive observation that Claude still holds this conversation open in a
 * terminal — not an attachable background job, and not an absence — so it is
 * typed apart from `session-not-attachable` (which stays every other
 * not-attachable shape) and apart from `no-matching-live-job`. It carries no
 * selector and can never render an attach invocation.
 */
export interface NativeClaudeExactInteractiveSession {
  readonly outcome: "exact-interactive-session";
  readonly sessionId: string;
  /** The exact expected workspace, equal to the row's `cwd`. */
  readonly workspace: string;
}

/** Closed reasons no live job exists for the exact session (authoritative). */
export type NativeClaudeNoLiveJobReason =
  /** No row carries the exact session UUID, and every row is attributed. */
  | "no-entry"
  /** The exact background job row exists, in the expected workspace, with no live process. */
  | "exact-job-not-live";

/** Closed reasons the read cannot authoritatively answer (never "absent"). */
export type NativeClaudeDaemonUnavailableReason =
  /** A request field failed validation; nothing was spawned. */
  | "invalid-request"
  /** Not Linux or macOS (Windows included), or no shell-free entry on this runtime; nothing was spawned. */
  | "unsupported-platform"
  | "aborted"
  | "inventory-timeout"
  | "inventory-oversized"
  /** Spawn failure, nonzero exit, signal, stream error, or a runner fault. */
  | "inventory-failed"
  /** The executable failed the trust, identity, or image checks; nothing was spawned. */
  | "executable-refused"
  /** The executable chain changed during a run, or the two runs saw different images. */
  | "executable-changed"
  /** A run's process group could not be confirmed gone within the bound. */
  | "inventory-cleanup-unconfirmed"
  /** The selected `.claude.json` is absent or unreadable: the read could initialize it; nothing was spawned. */
  | "config-uninitialized"
  /** The selected configuration changed across the read. */
  | "config-mutated"
  /** The exact image's `--version` is not the official stable form at or above {@linkcode CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION}. */
  | "unverified-build"
  /** stdout is not one JSON array of rows in the observed/documented shape. */
  | "inventory-unrecognized"
  /** More than one row carries the session UUID, or a case variant of it. */
  | "ambiguous-session"
  /** More than one row carries the matched row's short id. */
  | "ambiguous-selector"
  /** A row without a `sessionId` exists; it could be the requested session. */
  | "unattributed-session"
  /** The exact session UUID is listed under a different `cwd`. */
  | "workspace-mismatch"
  /** The exact session is listed, but not as a background job with a short id. */
  | "session-not-attachable";

export type NativeClaudeDaemonAttachOutcome =
  | NativeClaudeExactLiveJob
  | NativeClaudeExactInteractiveSession
  | { readonly outcome: "no-matching-live-job"; readonly reason: NativeClaudeNoLiveJobReason }
  | { readonly outcome: "unavailable"; readonly reason: NativeClaudeDaemonUnavailableReason };

/** One exact inventory/selection request. */
export interface NativeClaudeDaemonAttachRequest {
  /** The exact resolved, canonical Claude executable the launcher uses (absolute, normalized). */
  readonly file: string;
  /** The identity the launcher resolved for `file`. */
  readonly identity: NativeClaudeExecutableIdentity;
  /** The exact environment the launcher chose; copied once, nothing added. */
  readonly env: NodeJS.ProcessEnv;
  /** The working directory the launcher chose for the read (absolute). */
  readonly cwd: string;
  /** The exact canonical lowercase session UUID this row owns. */
  readonly sessionId: string;
  /** The exact absolute, normalized workspace the session must be listed under. */
  readonly workspace: string;
  readonly signal?: AbortSignal;
  /** Initial automatic restore only: release the roster loop when extra config backoff begins. */
  readonly onConfigBackoff?: () => void;
  /** Whole-resolution bound: positive integer, at most {@linkcode CLAUDE_AGENTS_INVENTORY_MAX_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Test seam only. */
  readonly runner?: NativeClaudeCommandRunner;
  /** Test seam only: monotonic milliseconds for the selection age (defaults to `performance.now`). */
  readonly clock?: () => number;
  /** Test seam only: one configuration observation (defaults to the no-follow `lstat` fingerprint). */
  readonly configObserver?: (watch: { readonly file: string; readonly others: readonly string[] }) => Promise<string | undefined>;
}

/** A request's launch-admission inputs, each read exactly once and validated. */
interface AdmittedAttachRequest {
  readonly file: string;
  readonly identity: NativeClaudeExecutableIdentity;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly onConfigBackoff: (() => void) | undefined;
  readonly testRunner: NativeClaudeCommandRunner | undefined;
  readonly clock: (() => number) | undefined;
  readonly configObserver: NativeClaudeDaemonAttachRequest["configObserver"];
}

function snapshotAttachRequest(request: unknown): AdmittedAttachRequest | undefined {
  try {
    if (request === null || typeof request !== "object") return undefined;
    const {
      file, identity, env, cwd, sessionId, workspace, signal, onConfigBackoff, timeoutMs, runner, clock, configObserver,
    } = request as Record<keyof NativeClaudeDaemonAttachRequest, unknown>;
    const identityCopy = snapshotIdentity(identity);
    const envCopy = snapshotEnv(env);
    const bound = timeoutMs ?? CLAUDE_AGENTS_INVENTORY_TIMEOUT_MS;
    if (!isAbsoluteNormalized(file) || ancestorsOf(file) === null || identityCopy === undefined
      || envCopy === undefined || !isAbsoluteNormalized(cwd)
      || typeof sessionId !== "string" || !CLAUDE_SESSION_UUID.test(sessionId)
      || !isAbsoluteNormalized(workspace)
      || typeof bound !== "number" || !Number.isSafeInteger(bound) || bound <= 0
      || bound > CLAUDE_AGENTS_INVENTORY_MAX_TIMEOUT_MS
      || (signal !== undefined && !(signal instanceof AbortSignal))
      || (onConfigBackoff !== undefined && (signal === undefined || typeof onConfigBackoff !== "function"))
      || (runner !== undefined && typeof runner !== "function")
      || (clock !== undefined && typeof clock !== "function")
      || (configObserver !== undefined && typeof configObserver !== "function")) {
      return undefined;
    }
    return Object.freeze({
      file,
      identity: identityCopy,
      env: envCopy,
      cwd,
      sessionId,
      workspace,
      timeoutMs: bound,
      signal,
      onConfigBackoff: onConfigBackoff as (() => void) | undefined,
      testRunner: runner as NativeClaudeCommandRunner | undefined,
      clock: clock as (() => number) | undefined,
      configObserver: configObserver as NativeClaudeDaemonAttachRequest["configObserver"],
    });
  } catch {
    // A throwing getter or proxy trap is a refusal, never an exception.
    return undefined;
  }
}

/** Private custody of issued selections: the launch context and issue time. */
interface IssuedSelection {
  readonly file: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly issuedAtMs: number;
  /** The exact short ID bound to the requested UUID when issued. */
  readonly shortId: string;
  /** The admitted build that produced the inventory. */
  readonly providerVersion: string;
}
const ISSUED = new WeakMap<object, IssuedSelection>();

function unavailable(reason: NativeClaudeDaemonUnavailableReason): NativeClaudeDaemonAttachOutcome {
  return Object.freeze({ outcome: "unavailable", reason });
}

function noLiveJob(reason: NativeClaudeNoLiveJobReason): NativeClaudeDaemonAttachOutcome {
  return Object.freeze({ outcome: "no-matching-live-job", reason });
}

function isAbsoluteNormalized(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && !path.includes("\0")
    && path.startsWith("/") && (path === "/" || !path.endsWith("/")) && posix.normalize(path) === path;
}

/** Copy the launcher environment once; `undefined` entries are omitted. */
function snapshotEnv(env: unknown): Readonly<Record<string, string>> | undefined {
  if (env === null || typeof env !== "object" || Array.isArray(env)) return undefined;
  const copy: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (typeof value !== "string" || key.length === 0 || key.includes("=") || key.includes("\0")
      || value.includes("\0")) return undefined;
    // A bounded read authenticates nothing: neither hook family's per-launch
    // secret may travel to it (or, later, to the attach client).
    if (key === NATIVE_HOOK_BOOTSTRAP_ENV || key === NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV) return undefined;
    copy[key] = value;
  }
  return Object.freeze(copy);
}

// ---------------------------------------------------------------------------
// Configuration guard

/** The configuration objects Claude would read or create for this environment. */
interface ConfigWatch {
  /** The global config file (`<CLAUDE_CONFIG_DIR>/.claude.json`, else `$HOME/.claude.json`). */
  readonly file: string;
  /** The config directory and its backups directory. */
  readonly others: readonly string[];
}

/**
 * Observed on 2.1.334: with `CLAUDE_CONFIG_DIR` set, `.claude.json` and
 * `backups/` live in that directory; otherwise `.claude.json` is in `$HOME`
 * and `backups/` in `$HOME/.claude`.
 */
function configWatchFor(env: Readonly<Record<string, string>>): ConfigWatch | undefined {
  const configDir = env.CLAUDE_CONFIG_DIR;
  if (configDir !== undefined) {
    if (!isAbsoluteNormalized(configDir) || configDir === "/") return undefined;
    return { file: posix.join(configDir, ".claude.json"), others: [configDir, posix.join(configDir, "backups")] };
  }
  const home = env.HOME;
  if (!isAbsoluteNormalized(home) || home === "/") return undefined;
  const dir = posix.join(home, ".claude");
  return { file: posix.join(home, ".claude.json"), others: [dir, posix.join(dir, "backups")] };
}

/**
 * Bound one asynchronous check by an absolute monotonic deadline and the
 * caller's signal. A late or aborted answer is never returned as a value; a
 * rejection propagates to the caller.
 */
async function withinDeadline<T>(
  start: () => Promise<T>,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly value: T } | "timeout" | "aborted"> {
  if (isAborted(signal)) return "aborted";
  if (performance.now() >= deadline) return "timeout";
  let dispose = (): void => undefined;
  const interrupted = new Promise<"timeout" | "aborted">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), Math.max(0, Math.ceil(deadline - performance.now())));
    const onAbort = (): void => resolve("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    dispose = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
  });
  try {
    const observed = await Promise.race([
      Promise.resolve().then(start).then((value) => ({ value })),
      interrupted,
    ]);
    if (isAborted(signal)) return "aborted";
    if (performance.now() >= deadline) return "timeout";
    return observed;
  } finally {
    dispose();
  }
}

interface ConfigObservation {
  readonly fingerprint: string;
  readonly profile: string | undefined;
  /** The fingerprint of every watched object except the config file itself. */
  readonly watchFingerprint?: string;
  /** #953 TEMP diagnostic: the per-object facts this observation already held. */
  readonly components?: ConfigComponents;
}

// #953 TEMP diagnostic (remove with the config-reread investigation): which
// watched object differs between two observations the guard already made, as a
// fixed path-free code. It reads nothing more, decides nothing, and names no
// writer: a difference is only "these facts differ", never "who changed them".
/** `file` the config file; `parent` its directory; `profile` `$HOME/.claude` in the HOME layout; `backups`. */
type ConfigComponent = "file" | "parent" | "profile" | "backups";
type ConfigComponentState =
  | { readonly failure: "absent" | "invalid" | "unobservable" }
  | { readonly identity: string; readonly perms: string; readonly stamps: string; readonly ctime: bigint; readonly dir: boolean };
type ConfigComponents = Partial<Record<ConfigComponent, ConfigComponentState>>;
const CONFIG_COMPONENT_ORDER: readonly ConfigComponent[] = ["file", "parent", "profile", "backups"];

function componentState(stats: BigIntStats): ConfigComponentState {
  const mode = Number(stats.mode);
  return {
    identity: `${stats.dev}:${stats.ino}:${mode & S_IFMT}`,
    perms: `${stats.uid}:${stats.gid}:${mode & 0o7777}`,
    stamps: `${stats.size}:${stats.mtimeNs}`,
    ctime: stats.ctimeNs,
    dir: (mode & S_IFMT) === S_IFDIR,
  };
}

/**
 * `delta:<pass>:<pre|post>:<object=class+...,...>`. Classes name only the
 * differing fields: `identity` (device, inode, or type), `perms` (owners or
 * mode), `stamps` (a non-directory's size or mtime), `dir-stamps` (a
 * directory's size or mtime; not itself guarded), `meta` (ctime only), or the
 * later state `absent`/`invalid`/`unobservable` (`present` when it was one of
 * those before). Objects one side never reached are omitted; `none` means no
 * compared object differs, `uncompared` that a side carried no object facts.
 */
function configDeltaCode(
  pass: number,
  checkpoint: "pre" | "post",
  before: ConfigComponents | undefined,
  after: ConfigComponents | undefined,
): string {
  const head = `delta:p${pass}:${checkpoint}`;
  if (before === undefined || after === undefined
    || Object.keys(before).length === 0 || Object.keys(after).length === 0) return `${head}:uncompared`;
  const parts: string[] = [];
  for (const name of CONFIG_COMPONENT_ORDER) {
    const a = before[name];
    const b = after[name];
    if (a === undefined || b === undefined) continue;
    if ("failure" in b) {
      if (!("failure" in a) || a.failure !== b.failure) parts.push(`${name}=${b.failure}`);
      continue;
    }
    if ("failure" in a) { parts.push(`${name}=present`); continue; }
    const classes: string[] = [];
    if (a.identity !== b.identity) classes.push("identity");
    if (a.perms !== b.perms) classes.push("perms");
    if (a.stamps !== b.stamps) classes.push(b.dir ? "dir-stamps" : "stamps");
    if (classes.length === 0 && a.ctime !== b.ctime) classes.push("meta");
    if (classes.length > 0) parts.push(`${name}=${classes.join("+")}`);
  }
  return `${head}:${parts.length === 0 ? "none" : parts.join(",")}`;
}

/**
 * A watched profile directory's authority -- identity, type, both owners, and
 * mode -- or `undefined` when the path is not a directory. The config file's
 * parent is always part of it, so in the `$HOME` layout the home directory's
 * own ownership and permissions are compared too.
 */
function profileAuthority(stats: BigIntStats): string | undefined {
  return (Number(stats.mode) & S_IFMT) === S_IFDIR ? objectAuthority(stats) : undefined;
}

/** `undefined` when the config file is absent, not a non-empty regular file, or unobservable. */
async function observeConfig(watch: ConfigWatch, components: ConfigComponents = {}): Promise<ConfigObservation | undefined> {
  // `components` records (TEMP diagnostic) each object reached, from the same lstat results.
  let reaching: ConfigComponent = "parent";
  try {
    const parent = posix.dirname(watch.file);
    const parentStats = await lstat(parent, { bigint: true });
    components.parent = componentState(parentStats);
    const parentState = stateOf(parentStats);
    let profile = profileAuthority(parentStats);
    // The config file's parent is watched by authority in every layout, whether
    // or not a refresh can be authorized for it: a linked second profile
    // directory disables the refresh, it never erases this observation.
    const parentFingerprint = profile ?? `${fingerprint(parentState)}:${parentState.mode}`;
    reaching = "file";
    const fileStats = await lstat(watch.file, { bigint: true });
    const file = stateOf(fileStats);
    if ((file.mode & S_IFMT) !== S_IFREG || file.size === 0n) {
      components.file = { failure: "invalid" };
      return undefined;
    }
    components.file = componentState(fileStats);
    const parts = [parentFingerprint];
    for (const path of watch.others) {
      if (path === parent) continue; // already carried by parentFingerprint
      const name: ConfigComponent = path === watch.others[0] ? "profile" : "backups";
      try {
        const stats = await lstat(path, { bigint: true });
        components[name] = componentState(stats);
        const state = stateOf(stats);
        // With HOME, .claude is a second profile directory; backups are not.
        if (path === watch.others[0]) {
          const identity = profileAuthority(stats);
          profile = profile === undefined || identity === undefined ? undefined : `${profile}/${identity}`;
        }
        parts.push((state.mode & S_IFMT) === S_IFDIR ? objectAuthority(stats) : `${fingerprint(state)}:${state.mode}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
          components[name] = { failure: "unobservable" };
          return undefined;
        }
        components[name] = { failure: "absent" };
        parts.push("absent");
      }
    }
    // The file is kept apart so the reread can adopt a fresh file and nothing else.
    const watchFingerprint = [profile, ...parts].join("|");
    return { fingerprint: `${watchFingerprint}|${fingerprint(file)}:${file.mode}`, profile, watchFingerprint, components };
  } catch (error) {
    components[reaching] = { failure: (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "absent" : "unobservable" };
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Classification

/**
 * Classify one `claude agents --json --all` stdout against an exact session
 * UUID and workspace. Pure; exported for tests. Its `exact-live-job` carries no
 * launch context or admitted build, so only
 * {@linkcode resolveNativeClaudeDaemonAttach} can produce an outcome that
 * renders an attach invocation.
 */
export function classifyNativeClaudeAgentsInventory(
  stdout: string,
  target: { readonly sessionId: string; readonly workspace: string },
): NativeClaudeDaemonAttachOutcome {
  let sessionId: unknown;
  let workspace: unknown;
  try {
    ({ sessionId, workspace } = target);
  } catch {
    return unavailable("invalid-request");
  }
  if (typeof sessionId !== "string" || !CLAUDE_SESSION_UUID.test(sessionId) || !isAbsoluteNormalized(workspace)) {
    return unavailable("invalid-request");
  }
  const rows = parseClaudeAgentsInventoryRows(stdout);
  if (rows === undefined) return unavailable("inventory-unrecognized");
  // A row without a session UUID cannot be ruled out as the requested session.
  if (rows.some((row) => row.sessionId === undefined)) return unavailable("unattributed-session");

  const matches: NativeClaudeAgentsInventoryRow[] = [];
  for (const row of rows) {
    if (row.sessionId === sessionId) matches.push(row);
    else if (row.sessionId?.toLowerCase() === sessionId) return unavailable("ambiguous-session");
  }
  if (matches.length === 0) return noLiveJob("no-entry");
  if (matches.length > 1) return unavailable("ambiguous-session");
  const row = matches[0]!;

  const cwd = own(row.raw, "cwd");
  if (typeof cwd !== "string" || cwd.length === 0) return unavailable("inventory-unrecognized");
  if (cwd !== workspace) return unavailable("workspace-mismatch");

  // #953: one interactive row for the exact UUID in the exact workspace is a
  // positive "Claude still reports it open" observation, typed apart from the
  // generic not-attachable refusal. Every rule above (attribution, single
  // match, exact workspace) already held; nothing below the interactive branch
  // is reached for it, and every other not-attachable shape keeps its existing
  // answer unchanged.
  if (row.kind === "interactive") {
    return Object.freeze({ outcome: "exact-interactive-session", sessionId, workspace });
  }
  if (row.id === undefined) return unavailable("session-not-attachable");
  const shortId = row.id;
  if (rows.filter((other) => other.id === shortId).length !== 1) return unavailable("ambiguous-selector");

  const state = own(row.raw, "state");
  if (typeof state !== "string" || !PROVIDER_STATES.has(state)) return unavailable("inventory-unrecognized");

  const hasPid = hasOwn(row.raw, "pid");
  const hasStatus = hasOwn(row.raw, "status");
  const hasWaitingFor = hasOwn(row.raw, "waitingFor");
  if (!hasPid && !hasStatus) {
    return hasWaitingFor ? unavailable("inventory-unrecognized") : noLiveJob("exact-job-not-live");
  }
  const pid = own(row.raw, "pid");
  const status = own(row.raw, "status");
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return unavailable("inventory-unrecognized");
  if (typeof status !== "string" || !PROVIDER_STATUSES.has(status)) return unavailable("inventory-unrecognized");
  const waitingFor = own(row.raw, "waitingFor");
  if (hasWaitingFor && (status !== "waiting" || typeof waitingFor !== "string" || !PROVIDER_WAITING_FOR.has(waitingFor))) {
    return unavailable("inventory-unrecognized");
  }

  const selector: NativeClaudeAttachSelector = Object.freeze({ kind: "short-id", value: shortId });
  return Object.freeze({
    outcome: "exact-live-job",
    sessionId: sessionId,
    workspace: workspace,
    selector,
    pid,
    providerStatus: status as NativeClaudeProviderStatus,
    providerState: state as NativeClaudeProviderState,
    ...(typeof waitingFor === "string" ? { waitingFor: waitingFor as NativeClaudeProviderWaitingFor } : {}),
  });
}

/** Map a non-`completed` run to its closed reason. */
function runFailure(result: unknown): NativeClaudeDaemonUnavailableReason {
  const kind = result !== null && typeof result === "object" ? (result as { kind?: unknown }).kind : undefined;
  switch (kind) {
    case "timeout": return "inventory-timeout";
    case "oversized": return "inventory-oversized";
    case "aborted": return "aborted";
    case "unsupported-platform": return "unsupported-platform";
    case "executable-refused": return "executable-refused";
    case "executable-changed": return "executable-changed";
    case "config-mutated": return "config-mutated";
    case "cleanup-unconfirmed": return "inventory-cleanup-unconfirmed";
    default: return "inventory-failed";
  }
}

type CompletedRun = Extract<NativeClaudeCommandRunResult, { kind: "completed" }>;

function asCompleted(result: unknown): CompletedRun | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const run = result as Partial<CompletedRun>;
  return run.kind === "completed" && typeof run.stdout === "string" && typeof run.image === "string"
    ? run as CompletedRun : undefined;
}

/**
 * Prove the build, read the inventory through the exact executable,
 * environment, and working directory, and classify it for one exact session.
 * Never rejects.
 */
export async function resolveNativeClaudeDaemonAttach(
  request: NativeClaudeDaemonAttachRequest,
  trace?: ClaudeRestoreTrace,
): Promise<NativeClaudeDaemonAttachOutcome> {
  // Every request field is read exactly once, here, before any await; nothing
  // below rereads the caller's object, so later mutation changes no authority.
  const admitted = snapshotAttachRequest(request);
  if (admitted === undefined) return unavailable("invalid-request");
  const { file, identity, cwd, sessionId, workspace, timeoutMs, env, signal, onConfigBackoff, testRunner } = admitted;
  const clock = admitted.clock ?? (() => performance.now());
  const watch = configWatchFor(env);
  if (watch === undefined) return unavailable("invalid-request");
  if (isAborted(signal)) return unavailable("aborted");

  // One deadline covers every configuration observation and command.
  const deadline = performance.now() + timeoutMs;
  // A configuration observation that fails is "unobservable", never an exception.
  // #953 TEMP diagnostic: `components` carries the object facts this read reached, even when it failed.
  const readConfig = async () => {
    const components: ConfigComponents = {};
    const observed = await withinDeadline(async () => {
      try {
        if (admitted.configObserver === undefined) return await observeConfig(watch, components);
        const fingerprint = await admitted.configObserver(watch);
        return fingerprint === undefined ? undefined : { fingerprint, profile: undefined };
      } catch { return undefined; }
    }, deadline, signal);
    return typeof observed === "string" ? observed : { value: observed.value, components };
  };

  // Proven context: an initialized configuration, observed before any spawn.
  const initial = await readConfig();
  if (typeof initial === "string") return unavailable(runFailure({ kind: initial }));
  let configBefore = initial.value;
  // #953 TEMP diagnostic baseline: the latest successful observation's object
  // facts, refreshed by every pre-spawn check even when the guard's fingerprint
  // matched, so a delta names only what moved since the previous observation.
  // It never feeds `configBefore` or any decision.
  let deltaBase = initial.components;
  if (configBefore === undefined) return unavailable("config-uninitialized");
  let attempt = 0;
  // The pre-spawn configuration check for every inventory command.
  // A fingerprint that moved while no read was in flight is
  // latched as the baseline the upcoming answer is judged against — same profile
  // authority and an initialized config file only. On the controlled reread the
  // rest of the watched objects must be unchanged too: only the config file may
  // be refreshed there, and no extra command, observation, or deadline is spent.
  const checkConfig = async (): Promise<"config-mutated" | "timeout" | "aborted" | undefined> => {
    const observed = await readConfig();
    if (typeof observed === "string") return observed;
    const previousBase = deltaBase;
    if (observed.value !== undefined) deltaBase = observed.components;
    if (observed.value?.fingerprint === configBefore?.fingerprint) return undefined;
    const delta = configDeltaCode(attempt + 1, "pre", previousBase, observed.components);
    if (configBefore?.profile !== undefined && observed.value?.profile === configBefore.profile
      && (attempt === 0 || observed.value.watchFingerprint === configBefore.watchFingerprint)) {
      configBefore = observed.value;
      emitClaudeRestoreTrace(trace, "posix-config", attempt === 0 ? "refreshed-before-inventory" : "refreshed-before-reread");
      emitClaudeRestoreTrace(trace, "posix-config", delta);
      return undefined;
    }
    emitClaudeRestoreTrace(trace, "posix-config", "changed-before-inventory");
    emitClaudeRestoreTrace(trace, "posix-config", delta);
    return "config-mutated";
  };

  const runner: typeof runBoundedNativeClaudeCommand = testRunner ?? runBoundedNativeClaudeCommand;
  // #953: this resolution proves the executable path's macOS extended ACLs once
  // and every command it runs reuses that answer. The bundle is local to this
  // call, so the next resolution proves the path against its own observation.
  const resolutionAcl = currentHostFacts().platform === "darwin" ? createOncePerResolutionAclProof() : undefined;
  const resolutionDeps: NativeClaudeCommandRunDeps = {
    trace,
    ...(resolutionAcl === undefined ? {} : { acl: resolutionAcl }),
  };
  const runOnce = async (
    args: readonly string[],
    expectedImage?: string,
  ): Promise<CompletedRun | NativeClaudeDaemonUnavailableReason> => {
    // The inventory can initialize a missing configuration, so its original
    // fingerprint is rechecked immediately before that spawn: by the production
    // runner after its executable assessment, or here before a test runner.
    const beforeSpawn = args === CLAUDE_AGENTS_INVENTORY_ARGS ? checkConfig : undefined;
    if (beforeSpawn !== undefined && testRunner !== undefined) {
      const refusal = await beforeSpawn();
      if (refusal !== undefined) return runFailure({ kind: refusal });
    }
    if (isAborted(signal)) return "aborted";
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) return "inventory-timeout";
    let result: unknown;
    try {
      result = await runner(file, args, {
        env,
        cwd,
        identity,
        timeoutMs: remaining,
        deadline,
        maxOutputBytes: CLAUDE_AGENTS_INVENTORY_MAX_OUTPUT_BYTES,
        ...(expectedImage !== undefined ? { expectedImage } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...(beforeSpawn !== undefined && testRunner === undefined ? { beforeSpawn } : {}),
      }, resolutionDeps);
    } catch {
      return "inventory-failed";
    }
    // An unconfirmed child cleanup outranks a concurrent abort.
    if (runFailure(result) === "inventory-cleanup-unconfirmed") return "inventory-cleanup-unconfirmed";
    if (isAborted(signal)) return "aborted";
    return asCompleted(result) ?? runFailure(result);
  };

  // Build check: the exact image must be a stable build at or above the floor.
  const versionRun = await runOnce(CLAUDE_VERSION_ARGS);
  emitClaudeRestoreTrace(trace, "posix-command", typeof versionRun === "string" ? `version-${versionRun}` : "version-completed");
  if (typeof versionRun === "string") return unavailable(versionRun);
  const versionMatch = CLAUDE_VERSION_STDOUT.exec(versionRun.stdout);
  const version = versionMatch?.[1];
  if (version === undefined || !isClaudeDaemonAttachSupportedVersion(version)) {
    return unavailable("unverified-build");
  }

  const backoffMs = [500, 1_000, 2_000];
  for (; ; attempt++) {
    const run = await runOnce(CLAUDE_AGENTS_INVENTORY_ARGS, versionRun.image);
    emitClaudeRestoreTrace(trace, "posix-command", typeof run === "string" ? run : "inventory-completed");
    if (typeof run === "string") return unavailable(run);
    if (run.image !== versionRun.image) return unavailable("executable-changed");
    const issuedAtMs = clock();
    const after = await readConfig();
    if (typeof after === "string") return unavailable(runFailure({ kind: after }));
    if (after.value?.fingerprint !== configBefore.fingerprint) {
      const delta = configDeltaCode(attempt + 1, "post", deltaBase, after.components);
      const wait = backoffMs[attempt - 1];
      if (configBefore.profile === undefined || after.value?.profile !== configBefore.profile
        || (attempt !== 0 && (onConfigBackoff === undefined || wait === undefined
          || after.value.watchFingerprint !== configBefore.watchFingerprint))) {
        emitClaudeRestoreTrace(trace, "posix-config", attempt !== 0 ? "changed-on-reread" : "same-profile-unproved");
        emitClaudeRestoreTrace(trace, "posix-config", delta);
        return unavailable("config-mutated");
      }
      emitClaudeRestoreTrace(trace, "posix-config", "changed-reread-within-attempt");
      emitClaudeRestoreTrace(trace, "posix-config", delta);
      // Claude may rewrite config. Discard that stdout, even if it
      // looks usable; the same executable must produce a stable fresh read.
      configBefore = after.value;
      deltaBase = after.components;
      if (attempt !== 0 && wait !== undefined) {
        if (isAborted(signal)) return unavailable("aborted");
        if (performance.now() + wait >= deadline) return unavailable("inventory-timeout");
        if (attempt === 1) {
          try { onConfigBackoff?.(); } catch { /* presentation cannot affect admission */ }
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const waited = await withinDeadline(() => new Promise<void>((resolve) => {
            timer = setTimeout(resolve, wait);
          }), deadline, signal);
          if (typeof waited === "string") return unavailable(runFailure({ kind: waited }));
        } finally {
          clearTimeout(timer);
        }
      }
      continue;
    }
    const classified = classifyNativeClaudeAgentsInventory(run.stdout, { sessionId, workspace });
    if (isAborted(signal)) return unavailable("aborted");
    if (performance.now() >= deadline) return unavailable("inventory-timeout");
    if (classified.outcome !== "exact-live-job") return classified;
    const outcome: NativeClaudeExactLiveJob = Object.freeze({ ...classified, providerVersion: version });
    ISSUED.set(outcome, Object.freeze({
      file, env, cwd, issuedAtMs, shortId: classified.selector.value, providerVersion: version,
    }));
    return outcome;
  }
}

// ---------------------------------------------------------------------------
// Attach rendering

/** The exact attach command for an issued selection; the caller spawns it. */
export interface NativeClaudeAttachInvocation {
  /** The same executable that produced the inventory. */
  readonly file: string;
  /** Exactly `["attach", <short id>]`. */
  readonly args: readonly string[];
  /** The same environment snapshot that produced the inventory. */
  readonly env: Readonly<Record<string, string>>;
  /** The same working directory that produced the inventory. */
  readonly cwd: string;
}

export type NativeClaudeAttachInvocationResult =
  | { readonly status: "ready"; readonly invocation: NativeClaudeAttachInvocation }
  | { readonly status: "refused"; readonly reason: "not-an-issued-exact-live-job" | "selection-stale" };

/**
 * Render the attach argv for an `exact-live-job` this module issued from an
 * admitted build, bound to the same executable, environment, and working
 * directory, while it is at most {@linkcode CLAUDE_ATTACH_SELECTION_MAX_AGE_MS}
 * old. Any other value — including a copy of an issued outcome — is refused.
 */
export function buildNativeClaudeAttachInvocation(
  selection: NativeClaudeDaemonAttachOutcome,
  options: { readonly clock?: () => number } = {},
): NativeClaudeAttachInvocationResult {
  const issued = selection !== null && typeof selection === "object" ? ISSUED.get(selection) : undefined;
  if (issued === undefined || !isClaudeDaemonAttachSupportedVersion(issued.providerVersion)
    || !CLAUDE_SHORT_JOB_ID.test(issued.shortId)) {
    return Object.freeze({ status: "refused", reason: "not-an-issued-exact-live-job" });
  }
  const now = (options.clock ?? (() => performance.now()))();
  const age = now - issued.issuedAtMs;
  if (!Number.isFinite(age) || age < 0 || age > CLAUDE_ATTACH_SELECTION_MAX_AGE_MS) {
    return Object.freeze({ status: "refused", reason: "selection-stale" });
  }
  return Object.freeze({
    status: "ready",
    invocation: Object.freeze({
      file: issued.file,
      args: Object.freeze(["attach", issued.shortId]),
      env: issued.env,
      cwd: issued.cwd,
    }),
  });
}
