/**
 * INERT Windows-only proof that ONE pinned executable image and ONE complete
 * launch-artifact set — three lane trees under one exact protected state
 * root — can be held JOINTLY by one helper: every object open at the same
 * time, from the drive roots down, through one bounded owner decision and one
 * final by-handle recheck, after which every handle is closed.
 *
 * This is only the handle-holding and recheck portion of a later, separately
 * reviewed, fresh marked spawn fence. It is NOT that fence and NOT a spawn
 * permit: nothing here starts, resumes, or executes the pinned image, builds
 * a command line, consumes an artifact on a provider's behalf, or claims that
 * any later process will read these objects. The result describes the held
 * interval only; once the helper's handles close, nothing is claimed about
 * any path.
 *
 * Nothing in production imports this module. It writes, creates, renames,
 * deletes, truncates, and re-permissions nothing, touches no route, hash,
 * lease, custody, or attach state, and reads no configuration, prompt,
 * provider, or credential.
 *
 * ## Fixture spec (exact paths and identities, closed)
 *
 * {@link WindowsJointLaunchFenceSpec} names:
 *
 * - the pinned image: an absolute canonical drive path to an `.exe` with its
 *   pinned volume serial (`dev`), 64-bit file index (`ino`), and size, as
 *   Node's `fs.lstatSync(path, { bigint: true })` reports them on Windows;
 * - the exact state root (canonical drive path, never a drive root) with its
 *   pinned `dev`/`ino`;
 * - three lanes, each strictly beneath the state root and pairwise disjoint:
 *   `observer` (a `.json` settings file, or a plugin directory), `review` (a
 *   plugin directory), and `mcp` (the `.json` attached MCP config operand);
 *   a plugin directory has exactly the fixed layout `.claude-plugin\plugin.json`
 *   and `hooks\hooks.json`;
 * - `objects`: EXACTLY every object of the three lane trees strictly beneath
 *   the state root (intermediate directories, lane objects, plugin layout),
 *   each with its pinned `dev`/`ino`. A missing, extra, or duplicated entry,
 *   an unknown key, an accessor or proxy, a non-canonical spelling, an
 *   overlap between the image chain and the state tree, or a lane inside
 *   another lane refuses before anything starts.
 *
 * ## What the helper does (one trusted helper child, one held set)
 *
 * Callers cannot choose the helper interpreter or its environment: Node
 * resolves the trusted System32 Windows PowerShell 5.1 itself through the
 * host resolver (`resolveWindowsClaudePowerShell`) and builds its allowlisted
 * environment with `buildWindowsClaudeCustodySupervisorEnvironment`. Spawning
 * that interpreter must never execute the image under test, so a pinned image
 * that names the interpreter (any letter case) or carries its `dev`/`ino`
 * (an alias: hard link, short name, other spelling) is refused before any
 * spawn; the interpreter's identity is the one stat Node itself performs, and
 * the helper's pin check binds the held image to the refused-or-different
 * identity.
 *
 * Node spawns that interpreter directly (no shell, hidden, attached, private
 * pipes) with the reviewed fixed `-EncodedCommand`
 * bootstrap of the route-staging and attach-route helpers: FullLanguage only,
 * ONE framed source read from private stdin with its length and SHA-256
 * pinned, then dot-sourced. The source defines its kernel32/advapi32/ntdll
 * table in memory (Reflection.Emit: no Add-Type, no compiler, no file),
 * refuses unless it is a 64-bit PowerShell 5, and then, inside its own budget
 * and the shared absolute cutoff:
 *
 * 1. Opens every object root-first — each drive root (which must be a fixed
 *    local volume), every ancestor, the image, the state root, and every lane
 *    object, each parent before its children — through `\\?\` names with
 *    `FILE_FLAG_OPEN_REPARSE_POINT`, and KEEPS EVERY HANDLE until the end:
 *    - directories: `READ_CONTROL | SYNCHRONIZE | FILE_READ_ATTRIBUTES |
 *      FILE_TRAVERSE | FILE_LIST_DIRECTORY`, `FILE_FLAG_BACKUP_SEMANTICS`,
 *      share READ|WRITE and NO delete sharing;
 *    - files, image included: `READ_CONTROL | SYNCHRONIZE |
 *      FILE_READ_ATTRIBUTES | FILE_READ_DATA` (no `FILE_EXECUTE`), share READ
 *      ONLY (no write and no delete sharing).
 * 2. From each held handle (never by name): attributes (no reparse point; the
 *    expected kind; a disk file for files), the volume of its parent, the
 *    normalized final path — exactly the requested `\\?\` name, so no short
 *    name, case alias, or redirected component — the 128-bit `FileIdInfo`,
 *    NTFS, the pinned `dev`/`ino` (and size for the image), link count (1 for
 *    every non-image file; the image's count is recorded), the security
 *    descriptor (`GetSecurityInfo` on the handle), and readability: every
 *    lane file (1 byte to 64 KiB) is read completely through its handle and
 *    hashed; the image's first {@link WINDOWS_JOINT_LAUNCH_FENCE_IMAGE_PREFIX_BYTES}
 *    bytes are read and must start with `MZ`. Every lane directory is listed
 *    BY HANDLE (`NtQueryDirectoryFile`) and its child names must be exactly
 *    the spec's held children — so each is a proven nonempty anchor.
 * 3. Emits ONE `HELD` record (the canonical descriptor evidence of
 *    `peer-state-windows-permissions.ts` plus identity, links, size, hash)
 *    and WAITS, still holding everything, for one `AUTH RECHECK <digest>`
 *    line bound to the nonce and the exact record body.
 * 4. Node classifies every descriptor with the CANONICAL classifiers —
 *    `classifyReplacementProtectedAncestorAclEvidence` for ancestors,
 *    `classifyProtectedExecutableAclEvidence` for the image,
 *    `classifyOwnerControlledAclEvidence` plus the private-directory proof for
 *    the state root, and the private proofs for lane directories and files —
 *    and checks every pin. Only then does it ask the fixture owner's
 *    `ownerGrant` once. That grant only lets the helper run its read-only
 *    recheck; it carries no process, launch, or spawn authority.
 * 5. After the grant the helper rechecks EVERY held handle with the same
 *    checks, then requires identity, link count, size, content hash, child
 *    names, the byte-identical descriptor, and — for files and listed lane
 *    directories only — the last-write time to be unchanged (ancestors and
 *    the state root are shared directories whose last-write time moves with
 *    unrelated activity, so it is not compared there). It emits a `CHECKED` record (which must be byte-identical to
 *    `HELD`), closes every handle — checking each close — and only then
 *    writes ONE closed `RELEASED` record.
 *
 * Any refusal emits ONE `REFUSED <stage> RELEASE=<ok|failed> CODE=<8 hex>`
 * record AFTER closing its handles (`RELEASE` says whether every close
 * succeeded); `CODE` is the raw NTSTATUS for a failing directory listing or a
 * best-effort, diagnostic-only last error.
 *
 * ## Precise bounds (what holding does and does not exclude)
 *
 * - A held file cannot be opened for write, appended, truncated, renamed, or
 *   deleted by anyone while held (share READ only); reading stays allowed.
 * - A held directory cannot be renamed or deleted while held (no delete
 *   sharing), so no held path component can be replaced. Directory sharing is
 *   NOT a child-name exclusion: a new child name can be created inside a held
 *   lane directory. It is detected only at a check (the by-handle listing),
 *   not prevented. A name created and removed between the two checks is not
 *   listed; the compared lane-directory last-write time is corroboration
 *   only, not a measured exclusion. The state root and ancestors are not
 *   listed, so entries outside the lane trees are not bounded at all.
 * - Share modes do NOT exclude descriptor writes (`WRITE_DAC`) or hard-link
 *   creation to a held file. Neither is prevented; the final recheck refuses
 *   a changed descriptor or link count. A change made and reverted between
 *   the two checks is not observed.
 * - The image is held as a FILE (read access, no `FILE_EXECUTE`): this is
 *   identity and readability of that file object only — not a section,
 *   mapping, or process binding, and no claim about any later process.
 * - Only a bounded image prefix is read; the rest of the image is bound by
 *   its pinned identity and size, not by a content hash.
 * - Every refusal is final: no retry, no repair, no fallback.
 *
 * ## Deadline, cancellation, and settlement
 *
 * One absolute monotonic deadline is fixed at entry, before any spawn. Its
 * kill point is handed to the helper as an ABSOLUTE cutoff on the system-wide
 * QueryPerformanceCounter clock (Node `hrtime`, helper
 * `Stopwatch.GetTimestamp`): the helper bounds its authorization wait by it
 * and refuses past it before and after every recheck step, so no hold
 * outlives it. The owner decision is bounded by the same cutoff: a grant that
 * arrives late is never sent. The parent kills the exact owned child at the
 * kill point; the result resolves no later than the deadline, and reports
 * whether the helper process was observed closed (its handles are then
 * released by Windows even when it was killed). Abort before the grant ends
 * stdin (the helper refuses at its wait, closing every handle); abort after
 * the grant also kills the exact owned child. The abort subscription uses
 * `addAbortListener`, so an earlier listener cannot suppress it.
 *
 * ## Helper-local watchdog (the cutoff does not depend on cooperation)
 *
 * The cooperative checks above cannot interrupt a synchronous native call (a
 * `stdout` write blocked on a full pipe, for example), and a blocked parent
 * cannot run its kill timer. So BEFORE the first handle is opened the helper
 * arms a one-shot thread-pool timer at the same absolute cutoff. Its callback
 * needs no PowerShell runspace: it is an emitted method that calls
 * `TerminateProcess(GetCurrentProcess(), WATCHDOG_EXIT)` on the helper ITSELF
 * (never on any other process). Windows then closes every handle the helper
 * held. That is an OS-backed release, not an explicit close: it is never
 * reported as `RELEASE=ok`, the result is `deadline`, and a release is
 * claimed only once Node observes the child close (`helper: "closed"`).
 * The watchdog bounds the HOLD at the native cutoff; when Node's own event
 * loop is blocked, the RESULT can only be delivered once that loop runs again.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { statSync } from "node:fs";
import { win32 } from "node:path";
import { types as utilTypes } from "node:util";

import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import {
  buildWindowsClaudeCustodySupervisorEnvironment,
  resolveWindowsClaudePowerShell,
} from "./native-windows-claude-host-composition";
import { windowsClaudeTranscriptAncestors } from "./native-windows-claude-transcript-reader";
import {
  classifyOwnerControlledAclEvidence,
  classifyPrivateDescriptorEvidence,
  classifyProtectedExecutableAclEvidence,
  classifyReplacementProtectedAncestorAclEvidence,
  parseWindowsAclDescriptorEvidence,
  type WindowsAclDescriptorEvidence,
} from "./network/peer-state-windows-permissions";

/* --------------------------------------------------------------- constants */

/** Largest end-to-end deadline accepted (one hold, one owner decision, one recheck). */
export const WINDOWS_JOINT_LAUNCH_FENCE_MAX_DEADLINE_MS = 20_000;
/** Largest number of held objects (ancestors, image, state root, lane objects). */
export const WINDOWS_JOINT_LAUNCH_FENCE_MAX_OBJECTS = 96;
/** Largest lane file read and hashed through its handle. */
export const WINDOWS_JOINT_LAUNCH_FENCE_MAX_FILE_BYTES = 64 * 1024;
/** Bytes of the image read through its handle (or its whole size when smaller). */
export const WINDOWS_JOINT_LAUNCH_FENCE_IMAGE_PREFIX_BYTES = 64 * 1024;
/** Exit-code base of the helper's reserved range ("PJF\0"). */
export const WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE = 0x504a_4600;
/** Exit code of a helper that wrote a closed `REFUSED` record. */
export const WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT = WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 1;
/** Exit code of a helper whose independent cutoff watchdog fired; Windows closes its handles on exit. */
export const WINDOWS_JOINT_LAUNCH_FENCE_WATCHDOG_EXIT = WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 3;
/** Startup frame magic, followed by 8 decimal digits and `\n`. */
export const WINDOWS_JOINT_LAUNCH_FENCE_BOOT_MAGIC = "PRG-WJF1 ";
/** Marker the helper writes to stderr when a test stall point is reached. */
export const WINDOWS_JOINT_LAUNCH_FENCE_STALL_MARKER = "PRG-WJF1-STALL";
/** The single authorization edge: the read-only final recheck. */
export const WINDOWS_JOINT_LAUNCH_FENCE_EDGE = "RECHECK";

const BOOT_FAIL_MIN = WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 50;
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_JOINT_LAUNCH_FENCE_BOOT_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 192 * 1024;
const MAX_COMMAND_LINE = 8_192;
const MAX_STDOUT_BYTES = 512 * 1024;
const MAX_PATH_CHARS = 240;
const MAX_CHILDREN = 16;

/** Fixed plugin layout (relative to the plugin directory). */
const PLUGIN_LAYOUT: readonly (readonly [string, "dir" | "file"])[] = Object.freeze([
  [".claude-plugin", "dir"],
  [".claude-plugin\\plugin.json", "file"],
  ["hooks", "dir"],
  ["hooks\\hooks.json", "file"],
] as const);

const OBJECT_STAGES = [
  "open", "facts", "reparse", "kind", "volume", "final-path", "file-id", "filesystem", "pin", "links",
  "descriptor", "size", "read", "children",
] as const;

/** Every stage name the helper can refuse with; anything else is unprovable. */
export const WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES = Object.freeze([
  "unexpected", "ps-version", "bitness", "interop-define", "plan", "deadline", "nonlocal-volume",
  ...OBJECT_STAGES,
  "evidence", "auth-timeout", "auth-eof", "auth-mismatch",
  ...OBJECT_STAGES.filter((stage) => stage !== "open").map((stage) => `recheck-${stage}` as const),
  "recheck-identity", "recheck-content", "release", "watchdog",
] as const);
export type WindowsJointLaunchFenceHelperStage = (typeof WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES)[number];

const SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ------------------------------------------------------------------- types */

/** One pinned object: exact path plus Node bigint-lstat `dev` (u32) and `ino` (u64), canonical decimals. */
export interface WindowsJointLaunchFencePin {
  readonly path: string;
  readonly dev: string;
  readonly ino: string;
}

/** The pinned image: a {@link WindowsJointLaunchFencePin} plus its exact size. */
export interface WindowsJointLaunchFenceImagePin extends WindowsJointLaunchFencePin {
  readonly size: string;
}

export type WindowsJointLaunchFenceObserverLane =
  | { readonly kind: "settings"; readonly path: string }
  | { readonly kind: "plugin"; readonly path: string };

export interface WindowsJointLaunchFenceLanes {
  readonly observer: WindowsJointLaunchFenceObserverLane;
  readonly review: { readonly kind: "plugin"; readonly path: string };
  readonly mcp: { readonly kind: "mcp-config"; readonly path: string };
}

export interface WindowsJointLaunchFenceSpec {
  readonly image: WindowsJointLaunchFenceImagePin;
  readonly stateRoot: WindowsJointLaunchFencePin;
  readonly lanes: WindowsJointLaunchFenceLanes;
  /** Exactly every lane-tree object strictly beneath the state root, each pinned. */
  readonly objects: readonly WindowsJointLaunchFencePin[];
}

export type WindowsJointLaunchFenceRole = "ancestor" | "image" | "state-root" | "lane-dir" | "lane-file";

/** One object of the lexical plan, root-first (every parent precedes its children). */
export interface WindowsJointLaunchFencePlanEntry {
  readonly path: string;
  readonly role: WindowsJointLaunchFenceRole;
  /** Index of the lexical parent in the plan, or -1 for a drive root. */
  readonly parent: number;
  /** Pinned `dev`/`ino` (and size for the image); absent for ancestors. */
  readonly pin?: { readonly dev: string; readonly ino: string; readonly size?: string };
  /** Exact child names a lane directory must list (ordinal order); absent otherwise. */
  readonly children?: readonly string[];
}

export interface WindowsJointLaunchFencePlan {
  readonly entries: readonly WindowsJointLaunchFencePlanEntry[];
}

/** What was observed through one held handle (the same at the hold and at the recheck). */
export interface WindowsJointLaunchFenceHeldObject {
  readonly path: string;
  readonly role: WindowsJointLaunchFenceRole;
  /** 32-bit volume serial (decimal), as Node reports `dev`. */
  readonly dev: string;
  /** 64-bit file index (decimal), as Node reports `ino`. */
  readonly ino: string;
  /** `FILE_ID_INFO`: 64-bit volume serial, `:`, 128-bit file id (32 lowercase hex digits). */
  readonly fileId: string;
  readonly links: number;
  readonly size: string;
  /** SHA-256 of a lane file's bytes or of the image prefix read through the handle; empty for directories. */
  readonly sha256: string;
}

/** The read-only view the fixture owner decides on. It holds no handle and grants nothing else. */
export interface WindowsJointLaunchFenceHeldView {
  readonly objects: readonly WindowsJointLaunchFenceHeldObject[];
}

/**
 * The fixture owner's single decision: `true` lets the helper run its
 * read-only final recheck. It is NOT a spawn permit. Anything but `true`, a
 * throw, or a late answer refuses. The signal aborts when the proof settles.
 */
export type WindowsJointLaunchFenceOwnerGrant = (view: WindowsJointLaunchFenceHeldView, signal: AbortSignal) => boolean | Promise<boolean>;

export interface WindowsJointLaunchFenceOptions {
  /** Required end-to-end budget in whole milliseconds, fixed at entry. */
  readonly deadlineMs: number;
  readonly ownerGrant: WindowsJointLaunchFenceOwnerGrant;
  /** Optional cancellation; it never makes a proof succeed. */
  readonly signal?: AbortSignal;
}

export type WindowsJointLaunchFenceRefusal =
  /** Not a Windows host: this proof never runs anywhere else. */
  | "unsupported-platform"
  /**
   * The spec, deadline, grant, or option set is not acceptable, no trusted
   * interpreter/environment resolved, or the pinned image is that
   * interpreter; nothing started.
   */
  | "invalid-request"
  /** A helper record was malformed, out of order, duplicated, mismatched, or did not classify. */
  | "unprovable"
  /** The helper itself refused (its closed stage and code are returned). */
  | "helper-refused"
  /** The fixture owner did not grant the recheck (false, a throw, or a non-boolean). */
  | "declined"
  /** The end-to-end deadline expired before a result could be proven. */
  | "deadline"
  /** The caller's signal aborted the proof. */
  | "cancelled";

/**
 * The helper process's settlement as observed by Node:
 * - `not-started`: nothing was spawned;
 * - `closed`: Windows reported the exact owned child closed before the result
 *   (every handle it held is released, whether it exited or was killed);
 * - `unconfirmed`: the deadline arrived first; termination was requested and
 *   the pipes were released, but neither the child's exit nor the release of
 *   its handles was observed, and nothing claims either.
 */
export type WindowsJointLaunchFenceHelperSettlement = "not-started" | "closed" | "unconfirmed";

export type WindowsJointLaunchFenceResult =
  | {
    readonly status: "rechecked-and-released";
    /** Root-first; identical at the hold and at the final recheck. */
    readonly objects: readonly WindowsJointLaunchFenceHeldObject[];
    /** The helper closed every handle itself, checking each close, and then exited. */
    readonly helper: "closed";
    /** Milliseconds from entry to the `HELD` record and to the helper's close. */
    readonly heldAfterMs: number;
    readonly settledAfterMs: number;
  }
  | {
    readonly status: "refused";
    readonly reason: WindowsJointLaunchFenceRefusal;
    readonly helper: WindowsJointLaunchFenceHelperSettlement;
    readonly helperStage?: WindowsJointLaunchFenceHelperStage;
    /** `ok` only when every explicit close the refusing helper made succeeded; `failed` if any failed. */
    readonly helperRelease?: "ok" | "failed";
    readonly kernelCode?: string;
  };

export type WindowsJointLaunchFenceSpawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/** The resolved helper host: trusted interpreter, allowlisted environment, and the interpreter's identity. */
export interface WindowsJointLaunchFenceHelperHost {
  readonly powershellPath: string;
  readonly helperEnvironment: Readonly<Record<string, string>>;
  /** The interpreter's Node bigint-stat `dev` / `ino`, canonical decimals. */
  readonly dev: string;
  readonly ino: string;
}

/** Test-only seams; production callers pass none. None can skip a check or authorize anything. */
export interface WindowsJointLaunchFenceProbe {
  readonly spawn?: WindowsJointLaunchFenceSpawn;
  /**
   * A substitute helper host, accepted ONLY together with `spawn` (a fake
   * child): it can never reach a real spawn. Without `spawn` it refuses.
   */
  readonly helperHost?: WindowsJointLaunchFenceHelperHost;
  /**
   * Pause the helper (holding every handle) after it consumed the grant,
   * before the recheck. `after-grant` is capped by the remaining absolute
   * cutoff, after which the helper refuses `deadline`. `after-grant-blocked-io`
   * deliberately is NOT capped: it stands in for a synchronous native call that
   * cannot observe the cutoff, so only the watchdog can end the hold.
   */
  readonly stall?: { readonly at: "after-grant" | "after-grant-blocked-io"; readonly ms: number };
  readonly onStall?: () => void;
  /**
   * Fault injection: add one NULL entry to the helper's owned-handle list, so
   * its final explicit release has exactly one failing `CloseHandle` (every
   * real handle is still closed). Proves a failed close is reported `failed`.
   */
  readonly closeFault?: true;
  /** Monotonic clock in milliseconds (production: `performance.now`). */
  readonly now?: () => number;
  /** Platform branch (production: `process.platform`). */
  readonly platform?: NodeJS.Platform;
}

/* ----------------------------------------------------------- spec admission */

const U32_MAX = 0xffff_ffffn;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const I64_MAX = 0x7fff_ffff_ffff_ffffn;
const DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/u;

/** Own enumerable string-keyed data properties exactly `keys`, from a plain non-proxy object; else `null`. */
function dataRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) return null;
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const own = Reflect.ownKeys(value);
    if (own.length !== keys.length) return null;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return null;
  }
}

function dataArray(value: unknown, max: number): unknown[] | null {
  try {
    if (!Array.isArray(value) || utilTypes.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
    const length = (Object.getOwnPropertyDescriptor(value, "length")?.value as unknown);
    if (typeof length !== "number" || length > max || Reflect.ownKeys(value).length !== length + 1) return null;
    const out: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null;
      out.push(descriptor.value);
    }
    return out;
  } catch {
    return null;
  }
}

function decimal(value: unknown, min: bigint, max: bigint): value is string {
  return typeof value === "string" && DECIMAL.test(value) && BigInt(value) >= min && BigInt(value) <= max;
}

/** A strict canonical drive path below a drive root (lexical only), or `null`. */
function canonicalPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_PATH_CHARS || win32.normalize(value) !== value) return null;
  return windowsClaudeTranscriptAncestors(value) === null ? null : value;
}

function pinOf(value: unknown, withSize: boolean): { path: string; dev: string; ino: string; size?: string } | null {
  const record = dataRecord(value, withSize ? ["path", "dev", "ino", "size"] : ["path", "dev", "ino"]);
  if (record === null) return null;
  const path = canonicalPath(record.path);
  if (path === null || !decimal(record.dev, 0n, U32_MAX) || !decimal(record.ino, 1n, U64_MAX)) return null;
  if (!withSize) return { path, dev: record.dev, ino: record.ino };
  if (!decimal(record.size, 64n, I64_MAX)) return null;
  return { path, dev: record.dev, ino: record.ino, size: record.size };
}

function laneOf(value: unknown, kinds: readonly string[]): { kind: string; path: string } | null {
  const record = dataRecord(value, ["kind", "path"]);
  if (record === null || typeof record.kind !== "string" || !kinds.includes(record.kind)) return null;
  const path = canonicalPath(record.path);
  return path === null ? null : { kind: record.kind, path };
}

const beneath = (path: string, root: string): boolean => path.startsWith(`${root}\\`);

/**
 * The exact root-first plan for one spec, or `null`. Lexical only (nothing is
 * opened): case variants, short names, and aliases pass here only to be
 * refused by the helper's exact final-path checks.
 */
export function planWindowsJointLaunchFence(spec: unknown): WindowsJointLaunchFencePlan | null {
  const top = dataRecord(spec, ["image", "stateRoot", "lanes", "objects"]);
  if (top === null) return null;
  const image = pinOf(top.image, true);
  const root = pinOf(top.stateRoot, false);
  const lanesRecord = dataRecord(top.lanes, ["observer", "review", "mcp"]);
  const listed = dataArray(top.objects, WINDOWS_JOINT_LAUNCH_FENCE_MAX_OBJECTS);
  if (image === null || root === null || lanesRecord === null || listed === null) return null;
  if (!/\.exe$/iu.test(image.path)) return null;
  const observer = laneOf(lanesRecord.observer, ["settings", "plugin"]);
  const review = laneOf(lanesRecord.review, ["plugin"]);
  const mcp = laneOf(lanesRecord.mcp, ["mcp-config"]);
  if (observer === null || review === null || mcp === null) return null;
  const lanes = [observer, review, mcp];

  // The lane trees: every object strictly beneath the state root.
  const tree = new Map<string, "dir" | "file">();
  const add = (path: string, kind: "dir" | "file"): boolean => {
    const existing = tree.get(path);
    if (existing !== undefined && existing !== kind) return false;
    tree.set(path, kind);
    return true;
  };
  for (const lane of lanes) {
    if (!beneath(lane.path, root.path)) return null;
    const isPlugin = lane.kind === "plugin";
    if (!isPlugin && !/\.json$/u.test(lane.path)) return null;
    const parts = lane.path.slice(root.path.length + 1).split("\\");
    for (let index = 1; index < parts.length; index += 1) {
      if (!add(`${root.path}\\${parts.slice(0, index).join("\\")}`, "dir")) return null;
    }
    if (!add(lane.path, isPlugin ? "dir" : "file")) return null;
    if (isPlugin) for (const [relative, kind] of PLUGIN_LAYOUT) if (!add(`${lane.path}\\${relative}`, kind)) return null;
  }
  // Lanes are pairwise disjoint: no lane object at or beneath another.
  for (const [i, left] of lanes.entries()) {
    for (const [j, right] of lanes.entries()) {
      if (i !== j && (left.path === right.path || beneath(right.path, left.path))) return null;
    }
  }

  // `objects` is exactly the tree, each pinned once.
  const pins = new Map<string, { dev: string; ino: string }>();
  for (const entry of listed) {
    const pin = pinOf(entry, false);
    if (pin === null || pins.has(pin.path) || !tree.has(pin.path)) return null;
    pins.set(pin.path, { dev: pin.dev, ino: pin.ino });
  }
  if (pins.size !== tree.size) return null;

  // The image chain never overlaps the state tree.
  const imageAncestors = windowsClaudeTranscriptAncestors(image.path)!;
  const stateAncestors = windowsClaudeTranscriptAncestors(root.path)!;
  if (image.path === root.path || beneath(image.path, root.path) || tree.has(image.path)) return null;
  if (imageAncestors.includes(root.path) || stateAncestors.includes(image.path)) return null;

  const entries: WindowsJointLaunchFencePlanEntry[] = [];
  const index = new Map<string, number>();
  const push = (path: string, role: WindowsJointLaunchFenceRole, pin?: WindowsJointLaunchFencePlanEntry["pin"]): boolean => {
    if (index.has(path)) return entries[index.get(path)!]!.role === role && role === "ancestor";
    const parentPath = /^[A-Z]:\\$/u.test(path) ? null : win32.dirname(path);
    const parent = parentPath === null ? -1 : index.get(parentPath);
    if (parent === undefined) return false;
    index.set(path, entries.length);
    entries.push({ path, role, parent, ...(pin !== undefined ? { pin } : {}) });
    return true;
  };
  for (const path of imageAncestors) if (!push(path, "ancestor")) return null;
  if (!push(image.path, "image", { dev: image.dev, ino: image.ino, size: image.size! })) return null;
  for (const path of stateAncestors) if (!push(path, "ancestor")) return null;
  if (!push(root.path, "state-root", { dev: root.dev, ino: root.ino })) return null;
  const ordered = [...tree.keys()].sort((a, b) => a.split("\\").length - b.split("\\").length || (a < b ? -1 : a > b ? 1 : 0));
  for (const path of ordered) {
    if (!push(path, tree.get(path) === "dir" ? "lane-dir" : "lane-file", pins.get(path)!)) return null;
  }
  if (entries.length > WINDOWS_JOINT_LAUNCH_FENCE_MAX_OBJECTS) return null;
  // Every lane directory is a nonempty anchor: its exact listed children are held.
  const frozen = entries.map((entry, at) => {
    if (entry.role !== "lane-dir") return Object.freeze(entry);
    const children = entries.filter((child) => child.parent === at).map((child) => win32.basename(child.path)).sort();
    return Object.freeze({ ...entry, children: Object.freeze(children) });
  });
  if (frozen.some((entry) => entry.children !== undefined && (entry.children.length === 0 || entry.children.length > MAX_CHILDREN))) {
    return null;
  }
  return Object.freeze({ entries: Object.freeze(frozen) });
}

/* ------------------------------------------------------------------ scripts */

/** Fixed command-line bootstrap (the route-staging helper's, with this helper's frame magic). */
export const WINDOWS_JOINT_LAUNCH_FENCE_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function JfBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$JfBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){JfBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){JfBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-WJF1 ([0-9]{8})\n$')
if(-not $BootM.Success){JfBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){JfBootFail 54}
if($BootLen -ne __SRC_LEN__){JfBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){JfBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){JfBootFail 51}
if($BootTask.Result -ne $BootLen){JfBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){JfBootFail 57}
try{$JfBlock=[ScriptBlock]::Create($BootText)}catch{JfBootFail 58}
}catch{JfBootFail 59}
if($null -eq $JfBlock){JfBootFail 59}
$BootText=$null;$BootSrc=$null
. $JfBlock
`;

/**
 * The helper body; travels only as the startup frame. Paths and child-name
 * lists are base64 UTF-16LE (the source stays ASCII and nothing is quoted).
 * PowerShell 5.1 syntax only. Stdout carries only `JfLine` records. Access
 * masks: directories `0x1200A1` = READ_CONTROL | SYNCHRONIZE |
 * FILE_READ_ATTRIBUTES | FILE_TRAVERSE | FILE_LIST_DIRECTORY, share 3
 * (READ|WRITE, no DELETE); files and the image `0x120089` = READ_CONTROL |
 * SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA, share 1 (READ only).
 * Kinds: `d` directory, `f` lane file, `x` image.
 */
export const WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$Z=[IntPtr]::Zero;$K=$null;$A=$null;$T=$null;$Trapped=$false;$Code='00000000';$CloseFailed=$false
$Owned=[Collections.Generic.List[IntPtr]]::new()
$Clock=[Diagnostics.Stopwatch]::StartNew();$Budget=__BUDGET_MS__;$CutoffMs=[double]'__CUTOFF_MS__'
function JfNowMs{[double][Diagnostics.Stopwatch]::GetTimestamp()*1000.0/[double][Diagnostics.Stopwatch]::Frequency}
function JfLeft{$a=[double]($Budget-$Clock.ElapsedMilliseconds);$b=$CutoffMs-(JfNowMs);[int][Math]::Floor([Math]::Min($a,$b))}
$JfOut=[Console]::OpenStandardOutput()
function JfLine([string]$line){$b=[Text.Encoding]::ASCII.GetBytes('PRG-WJF1 '+$Nonce+' '+$line+[char]10);$JfOut.Write($b,0,$b.Length);$JfOut.Flush()}
function JfRelease{foreach($h in @($Owned.ToArray())){try{if(-not $K::CloseHandle($h)){$script:CloseFailed=$true}}catch{$script:CloseFailed=$true}};$Owned.Clear();-not $script:CloseFailed}
function JfRefuse([string]$stage){try{[void](JfRelease)}catch{$script:CloseFailed=$true};$r='ok';if($script:CloseFailed){$r='failed'};try{JfLine ('REFUSED '+$stage+' RELEASE='+$r+' CODE='+$script:Code)}catch{};exit ($FailBase+1)}
trap{if($Trapped){exit ($FailBase+2)};$script:Trapped=$true;JfRefuse 'unexpected'}
function JfDeadline{if((JfNowMs) -ge $CutoffMs -or $Clock.ElapsedMilliseconds -ge $Budget){JfRefuse 'deadline'}}
function JfStall([string]$at){$blocked='__STALL_AT__' -ceq ($at+'-blocked-io');if($blocked -or '__STALL_AT__' -ceq $at){[Console]::Error.WriteLine('__STALL_MARKER__');[Console]::Error.Flush();if($blocked){[Threading.Thread]::Sleep(__STALL_MS__);JfRefuse 'unexpected'};$ms=[int][Math]::Min([double]__STALL_MS__,[double][Math]::Max(0,(JfLeft)));[Threading.Thread]::Sleep($ms);JfDeadline}}
function JfArmWatchdog{
$dm=[Reflection.Emit.DynamicMethod]::new('JfExpire',[void],[Type[]]@([object]))
$il=$dm.GetILGenerator()
$il.Emit([Reflection.Emit.OpCodes]::Call,$K.GetMethod('GetCurrentProcess'))
$il.Emit([Reflection.Emit.OpCodes]::Ldc_I4,[int]__WATCHDOG_EXIT__)
$il.Emit([Reflection.Emit.OpCodes]::Call,$K.GetMethod('TerminateProcess'))
$il.Emit([Reflection.Emit.OpCodes]::Pop)
$il.Emit([Reflection.Emit.OpCodes]::Ret)
$cb=[Threading.TimerCallback]$dm.CreateDelegate([Threading.TimerCallback])
$left=JfLeft;if($left -le 0){JfRefuse 'deadline'}
[Threading.Timer]::new($cb,$null,$left,-1)
}
function JfS([string]$b){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b))}
function JfW([string]$s){,([Text.Encoding]::Unicode.GetBytes($s+[char]0))}
function JfErr{'{0:x8}' -f [Runtime.InteropServices.Marshal]::GetLastWin32Error()}
function JfHex([byte[]]$b){-join($b|%{$_.ToString('x2')})}
function JfSha([string]$s){$sha=[Security.Cryptography.SHA256]::Create();try{JfHex $sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($s))}finally{$sha.Dispose()}}
function JfShaB([byte[]]$b){$sha=[Security.Cryptography.SHA256]::Create();try{JfHex $sha.ComputeHash($b)}finally{$sha.Dispose()}}
function JfB64Json($o){[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $o -Compress -Depth 6)))}
function JfU64([byte[]]$b,[int]$hi,[int]$lo){[string](([uint64][BitConverter]::ToUInt32($b,$hi) -shl 32) -bor [uint64][BitConverter]::ToUInt32($b,$lo))}
function JfFacts([IntPtr]$h){try{$b=[byte[]]::new(52);if(-not $K::GetFileInformationByHandle($h,$b)){return $null};@{A=[BitConverter]::ToUInt32($b,0);B=[string][BitConverter]::ToInt64($b,4);W=[string][BitConverter]::ToInt64($b,20);V=[string][BitConverter]::ToUInt32($b,28);S=(JfU64 $b 32 36);L=[BitConverter]::ToUInt32($b,40);I=(JfU64 $b 44 48)}}catch{return $null}}
function JfFinal([IntPtr]$h){try{$nb=[byte[]]::new(2048);$cnt=$K::GetFinalPathNameByHandleW($h,$nb,1024,0);if($cnt -le 0 -or $cnt -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($nb,0,$cnt*2)}catch{return $null}}
function JfId([IntPtr]$h){try{$y=[byte[]]::new(24);if(-not $K::GetFileInformationByHandleEx($h,18,$y,24)){return $null};$hex=-join($y[8..23]|%{$_.ToString('x2')});if($hex -ceq ('0'*32) -or $hex -ceq ('f'*32)){return $null};([string][BitConverter]::ToUInt64($y,0))+':'+$hex}catch{return $null}}
function JfFs([IntPtr]$h){try{$nb=[byte[]]::new(522);$s=[int[]]::new(1);$m=[int[]]::new(1);$fl=[int[]]::new(1);if(-not $K::GetVolumeInformationByHandleW($h,$null,0,$s,$m,$fl,$nb,261)){return $null};[Text.Encoding]::Unicode.GetString($nb).Split([char]0)[0]}catch{return $null}}
function JfSd([IntPtr]$h){$o=[IntPtr[]]::new(1);$g=[IntPtr[]]::new(1);$d=[IntPtr[]]::new(1);$q=[IntPtr[]]::new(1);$p=[IntPtr[]]::new(1);if($A::GetSecurityInfo($h,1,7,$o,$g,$d,$q,$p) -ne 0 -or $p[0] -eq $Z){return $null};try{$cnt=$A::GetSecurityDescriptorLength($p[0]);if($cnt -le 0 -or $cnt -gt 65536){return $null};$bytes=[byte[]]::new($cnt);[Runtime.InteropServices.Marshal]::Copy($p[0],$bytes,0,$cnt);[Convert]::ToBase64String($bytes)}finally{[void]$K::LocalFree($p[0])}}
function JfRead([IntPtr]$h,[int]$len){$dst=[byte[]]::new($len);$done=0;while($done -lt $len){JfDeadline;$want=$len-$done;$chunk=[byte[]]::new($want);$ov=[byte[]]::new(32);[BitConverter]::GetBytes([uint32]$done).CopyTo($ov,16);$got=[int[]]::new(1);if(-not $K::ReadFile($h,$chunk,$want,$got,$ov)){return $null};if($got[0] -le 0 -or $got[0] -gt $want){return $null};[Array]::Copy($chunk,0,$dst,$done,$got[0]);$done+=$got[0]};,$dst}
function JfList([IntPtr]$h){$names=[Collections.Generic.List[string]]::new();$buf=[byte[]]::new(65536);$restart=1;$rounds=0
while($true){$rounds+=1;if($rounds -gt 64){return $null};JfDeadline;$io=[byte[]]::new(16)
$st=$T::NtQueryDirectoryFile($h,$Z,$Z,$Z,$io,$buf,$buf.Length,1,0,$Z,$restart);$restart=0
if($st -eq -2147483642){break};if($st -ne 0){$script:Code='{0:x8}' -f $st;return $null}
$off=0;while($true){if($off+64 -gt $buf.Length){return $null};$next=[int][BitConverter]::ToUInt32($buf,$off);$nl=[int][BitConverter]::ToUInt32($buf,$off+60);if($nl -le 0 -or $nl -gt 510 -or ($nl % 2) -ne 0 -or ($off+64+$nl) -gt $buf.Length){return $null};$nm=[Text.Encoding]::Unicode.GetString($buf,$off+64,$nl);if($nm -cne '.' -and $nm -cne '..'){$names.Add($nm);if($names.Count -gt __MAX_CHILDREN__){return $null}};if($next -eq 0){break};if($next -lt 64){return $null};$off+=$next}}
$arr=$names.ToArray();[Array]::Sort($arr,[StringComparer]::Ordinal);,$arr}
function JfEvidence([string]$sd64,[bool]$isDir,[int64]$len,[bool]$parentExists){
if($isDir){$sec=[Security.AccessControl.DirectorySecurity]::new()}else{$sec=[Security.AccessControl.FileSecurity]::new()}
$bin=[Convert]::FromBase64String($sd64)
$sec.SetSecurityDescriptorBinaryForm($bin)
$owner=$sec.GetOwner([Security.Principal.SecurityIdentifier])
if($null -eq $owner){return $null}
$raw=[Security.AccessControl.RawSecurityDescriptor]::new($bin,0)
$daclPresent=(([int]$raw.ControlFlags -band 4) -ne 0) -and ($null -ne $raw.DiscretionaryAcl)
$daclProtected=([int]$raw.ControlFlags -band 4096) -ne 0
$aces=@()
foreach($rule in $sec.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){$grant='deny';if($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow){$grant='allow'};$mask=([int64]$rule.FileSystemRights) -band 4294967295;$aces+=[pscustomobject]@{sid=[string]$rule.IdentityReference.Value;aceType=$grant;rights=$mask;inherit=[int]$rule.InheritanceFlags;propagate=[int]$rule.PropagationFlags;inherited=[bool]$rule.IsInherited}}
$aceCount=0;$allowCount=0;$denyCount=0;$otherCount=0
if($null -ne $raw.DiscretionaryAcl){foreach($rawAce in $raw.DiscretionaryAcl){$aceCount+=1;$t=[int]$rawAce.AceType;if($t -eq 0){$allowCount+=1}elseif($t -eq 1){$denyCount+=1}else{$otherCount+=1}}}
[pscustomobject]@{isDirectory=$isDir;isReparsePoint=$false;fileLength=$len;ownerSid=[string]$owner.Value;daclPresent=[bool]$daclPresent;daclProtected=[bool]$daclProtected;daclAceCount=$aceCount;daclAllowCount=$allowCount;daclDenyCount=$denyCount;daclOtherCount=$otherCount;aces=[object[]]@($aces);parentExists=$parentExists;parentIsReparsePoint=$false}}
function JfAwait([string]$edge,[string]$line){JfDeadline;$sb=[Text.StringBuilder]::new();$one=[char[]]::new(1);while($true){$left=JfLeft;if($left -le 0){JfRefuse 'deadline'};$task=$BootIn.ReadAsync($one,0,1);if(-not $task.Wait($left)){JfRefuse 'auth-timeout'};if($task.Result -ne 1){JfRefuse 'auth-eof'};if($one[0] -eq [char]10){break};if($sb.Length -ge 96){JfRefuse 'auth-mismatch'};[void]$sb.Append($one[0])};$got=$sb.ToString();$want='AUTH '+$edge+' '+(JfSha ($edge+[char]10+$Nonce+[char]10+$line));if(-not [string]::Equals($got,$want,[StringComparison]::Ordinal)){JfRefuse 'auth-mismatch'};JfDeadline}
function JfState([int]$ix,[string]$x){
$h=$Hs[$ix];$kd=$Kinds[$ix];$p=[int]$Par[$ix]
$f=JfFacts $h;if($null -eq $f){JfRefuse ($x+'facts')}
if(($f.A -band 0x400) -ne 0){JfRefuse ($x+'reparse')}
if($kd -ceq 'd'){if(($f.A -band 0x10) -eq 0){JfRefuse ($x+'kind')}}elseif(($f.A -band 0x50) -ne 0 -or $K::GetFileType($h) -ne 1){JfRefuse ($x+'kind')}
if($p -ge 0 -and $f.V -cne $F0[$p].V){JfRefuse ($x+'volume')}
if(-not [string]::Equals((JfFinal $h),$Names[$ix],[StringComparison]::Ordinal)){JfRefuse ($x+'final-path')}
$id=JfId $h;if($null -eq $id){JfRefuse ($x+'file-id')}
if($p -ge 0 -and $id.Split(':')[0] -cne $Ids[$p].Split(':')[0]){JfRefuse ($x+'volume')}
if((JfFs $h) -cne 'NTFS'){JfRefuse ($x+'filesystem')}
if($PinV[$ix] -cne '-' -and ($f.V -cne $PinV[$ix] -or $f.I -cne $PinI[$ix])){JfRefuse ($x+'pin')}
if($PinS[$ix] -cne '-' -and $f.S -cne $PinS[$ix]){JfRefuse ($x+'pin')}
if(($kd -ceq 'f' -and $f.L -ne 1) -or $f.L -lt 1){JfRefuse ($x+'links')}
$sd=JfSd $h;if($null -eq $sd){JfRefuse ($x+'descriptor')}
$sha=''
if($kd -ceq 'f'){$n=[uint64]$f.S;if($n -lt 1 -or $n -gt __MAX_FILE__){JfRefuse ($x+'size')};$bytes=JfRead $h ([int]$n);if($null -eq $bytes){JfRefuse ($x+'read')};$sha=JfShaB $bytes}
if($kd -ceq 'x'){$n=[uint64]$f.S;if($n -lt 64){JfRefuse ($x+'size')};$bytes=JfRead $h ([int][Math]::Min([double]$n,[double]__PREFIX__));if($null -eq $bytes -or $bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A){JfRefuse ($x+'read')};$sha=JfShaB $bytes}
if($Kids[$ix] -cne '-'){$ls=JfList $h;if($null -eq $ls){JfRefuse ($x+'children')};if(-not [string]::Equals([string]::Join([string][char]10,[string[]]$ls),(JfS $Kids[$ix]),[StringComparison]::Ordinal)){JfRefuse ($x+'children')}}
JfDeadline
@{F=$f;Id=$id;Sd=$sd;Sha=$sha}}
function JfRecord([int]$ix,$st){$isDir=$Kinds[$ix] -ceq 'd';$len=[int64]0;if(-not $isDir){$len=[int64]$st.F.S};$e=JfEvidence $st.Sd $isDir $len ([int]$Par[$ix] -ge 0);if($null -eq $e){JfRefuse 'evidence'};[pscustomobject]@{dev=[string]$st.F.V;ino=[string]$st.F.I;fileId=[string]$st.Id;links=[int]$st.F.L;size=[string]$st.F.S;sha256=[string]$st.Sha;evidence=$e}}
if($PSVersionTable.PSVersion.Major -ne 5){JfRefuse 'ps-version'}
if([IntPtr]::Size -ne 8 -or -not [Environment]::Is64BitOperatingSystem){JfRefuse 'bitness'}
try{
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgJf'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$Mod=$Asm.DefineDynamicModule('PrgJf')
$KB=$Mod.DefineType('PrgJfK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$AB=$Mod.DefineType('PrgJfA',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$TB=$Mod.DefineType('PrgJfT',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute]
$DC=$DI.GetConstructor([Type[]]@([string]))
$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function JfDef($tb,[string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$tb.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TJ=[int[]];$TP=[IntPtr[]]
JfDef $KB 'kernel32.dll' 'CreateFileW' $TI @($TY,$TN,$TN,$TI,$TN,$TN,$TI)
JfDef $KB 'kernel32.dll' 'GetDriveTypeW' $TN @($TY)
JfDef $KB 'kernel32.dll' 'GetFileInformationByHandle' $TF @($TI,$TY)
JfDef $KB 'kernel32.dll' 'GetFileInformationByHandleEx' $TF @($TI,$TN,$TY,$TN)
JfDef $KB 'kernel32.dll' 'GetVolumeInformationByHandleW' $TF @($TI,$TY,$TN,$TJ,$TJ,$TJ,$TY,$TN)
JfDef $KB 'kernel32.dll' 'GetFileType' $TN @($TI)
JfDef $KB 'kernel32.dll' 'GetFinalPathNameByHandleW' $TN @($TI,$TY,$TN,$TN)
JfDef $KB 'kernel32.dll' 'ReadFile' $TF @($TI,$TY,$TN,$TJ,$TY)
JfDef $KB 'kernel32.dll' 'CloseHandle' $TF @($TI)
JfDef $KB 'kernel32.dll' 'LocalFree' $TI @($TI)
JfDef $KB 'kernel32.dll' 'GetCurrentProcess' $TI ([Type[]]@())
JfDef $KB 'kernel32.dll' 'TerminateProcess' $TF @($TI,$TN)
JfDef $AB 'advapi32.dll' 'GetSecurityInfo' $TN @($TI,$TN,$TN,$TP,$TP,$TP,$TP,$TP)
JfDef $AB 'advapi32.dll' 'GetSecurityDescriptorLength' $TN @($TI)
JfDef $TB 'ntdll.dll' 'NtQueryDirectoryFile' $TN @($TI,$TI,$TI,$TI,$TY,$TY,$TN,$TN,$TN,$TI,$TN)
$K=$KB.CreateType();$A=$AB.CreateType();$T=$TB.CreateType()
}catch{JfRefuse 'interop-define'}
$Paths=@(__PATHS__);$Kinds=@(__KINDS__);$Par=@(__PARENTS__);$PinV=@(__PIN_V__);$PinI=@(__PIN_I__);$PinS=@(__PIN_S__);$Kids=@(__KIDS__)
$Count=$Paths.Count
if($Count -lt 3 -or $Count -gt __MAX_OBJECTS__ -or $Kinds.Count -ne $Count -or $Par.Count -ne $Count -or $PinV.Count -ne $Count -or $PinI.Count -ne $Count -or $PinS.Count -ne $Count -or $Kids.Count -ne $Count){JfRefuse 'plan'}
$Sid=[string][Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$Hs=[IntPtr[]]::new($Count);$Names=[string[]]::new($Count);$F0=[object[]]::new($Count);$Ids=[string[]]::new($Count);$S0=[object[]]::new($Count)
$Watchdog=$null;try{$Watchdog=JfArmWatchdog}catch{JfRefuse 'watchdog'};if($null -eq $Watchdog){JfRefuse 'watchdog'}
for($ix=0;$ix -lt $Count;$ix++){
JfDeadline
$plain=JfS $Paths[$ix];$want='\\?\'+$plain;$Names[$ix]=$want;$p=[int]$Par[$ix]
if($p -ge $ix){JfRefuse 'plan'}
if($p -lt 0 -and $K::GetDriveTypeW((JfW $plain)) -ne 3){JfRefuse 'nonlocal-volume'}
if($Kinds[$ix] -ceq 'd'){$acc=0x1200A1;$sh=3;$fl=0x02200000}else{$acc=0x120089;$sh=1;$fl=0x00200000}
$h=$K::CreateFileW((JfW $want),$acc,$sh,$Z,3,$fl,$Z);$Code=JfErr
if($h.ToInt64() -eq -1 -or $h -eq $Z){JfRefuse 'open'}
$Code='00000000';$Owned.Add($h);$Hs[$ix]=$h
$st=JfState $ix '';$F0[$ix]=$st.F;$Ids[$ix]=$st.Id;$S0[$ix]=$st
}
if('__CLOSE_FAULT__' -ceq '1'){$Owned.Add($Z)}
$Ev=[object[]]::new($Count)
for($ix=0;$ix -lt $Count;$ix++){$Ev[$ix]=JfRecord $ix $S0[$ix]}
$Line='HELD SID='+$Sid+' N='+$Count+' EV='+(JfB64Json $Ev)
JfLine $Line
JfAwait '__EDGE__' $Line
JfStall 'after-grant'
$Ev2=[object[]]::new($Count)
for($ix=0;$ix -lt $Count;$ix++){
$st=JfState $ix 'recheck-';$o=$S0[$ix]
if($st.F.A -ne $o.F.A -or $st.F.B -cne $o.F.B -or $st.F.V -cne $o.F.V -or $st.F.I -cne $o.F.I -or $st.Id -cne $o.Id){JfRefuse 'recheck-identity'}
if($st.F.L -ne $o.F.L){JfRefuse 'recheck-links'}
if($st.F.S -cne $o.F.S -or $st.Sha -cne $o.Sha -or (($Kinds[$ix] -cne 'd' -or $Kids[$ix] -cne '-') -and $st.F.W -cne $o.F.W)){JfRefuse 'recheck-content'}
if($st.Sd -cne $o.Sd){JfRefuse 'recheck-descriptor'}
$Ev2[$ix]=JfRecord $ix $st
}
$Line2='CHECKED SID='+$Sid+' N='+$Count+' EV='+(JfB64Json $Ev2)
JfDeadline
JfLine $Line2
if(-not (JfRelease)){JfRefuse 'release'}
JfLine ('RELEASED N='+$Count)
[GC]::KeepAlive($Watchdog)
exit 0
`;

/* -------------------------------------------------------------- rendering */

function render(template: string, values: Readonly<Record<string, string>>): string {
  const used = new Set<string>();
  const out = template.replace(/__([A-Z0-9_]+)__/gu, (match, key: string) => {
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (value === undefined) throw new Error(`unbound placeholder ${match}`);
    used.add(key);
    return value;
  });
  for (const key of Object.keys(values)) {
    if (!used.has(key)) throw new Error(`unused placeholder value ${key}`);
  }
  return out.trim();
}

const utf16Base64 = (text: string): string => Buffer.from(text, "utf16le").toString("base64");
const quoted = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(",");

export interface WindowsJointLaunchFenceLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly startupFrame: Buffer;
  readonly source: string;
}

/** Render the exact helper launch (pure; no spawn). */
export function buildWindowsJointLaunchFenceLaunch(
  powershellPath: string,
  plan: WindowsJointLaunchFencePlan,
  budgetMs: number,
  nonce: string,
  stall: WindowsJointLaunchFenceProbe["stall"],
  cutoffMs: number,
  closeFault = false,
): WindowsJointLaunchFenceLaunch {
  if (typeof cutoffMs !== "number" || !Number.isFinite(cutoffMs) || cutoffMs <= 0) throw new Error("cutoff");
  if (stall !== undefined && stall.at !== "after-grant" && stall.at !== "after-grant-blocked-io") throw new Error("stall point");
  const stallMs = stall === undefined ? 0 : stall.ms;
  if (!Number.isSafeInteger(stallMs) || stallMs < 0 || stallMs > 60_000) throw new Error("stall ms");
  if (!/^[0-9a-f]{32}$/u.test(nonce)) throw new Error("nonce");
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1) throw new Error("budget");
  const entries = plan.entries;
  const kind = (entry: WindowsJointLaunchFencePlanEntry): string =>
    entry.role === "image" ? "x" : entry.role === "lane-file" ? "f" : "d";
  const source = render(WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE),
    WATCHDOG_EXIT: String(WINDOWS_JOINT_LAUNCH_FENCE_WATCHDOG_EXIT),
    BUDGET_MS: String(budgetMs),
    CUTOFF_MS: cutoffMs.toFixed(3),
    STALL_AT: stall === undefined ? "" : stall.at,
    STALL_MS: String(stallMs),
    CLOSE_FAULT: closeFault ? "1" : "0",
    STALL_MARKER: WINDOWS_JOINT_LAUNCH_FENCE_STALL_MARKER,
    MAX_CHILDREN: String(MAX_CHILDREN),
    MAX_FILE: String(WINDOWS_JOINT_LAUNCH_FENCE_MAX_FILE_BYTES),
    PREFIX: String(WINDOWS_JOINT_LAUNCH_FENCE_IMAGE_PREFIX_BYTES),
    MAX_OBJECTS: String(WINDOWS_JOINT_LAUNCH_FENCE_MAX_OBJECTS),
    EDGE: WINDOWS_JOINT_LAUNCH_FENCE_EDGE,
    PATHS: quoted(entries.map((entry) => utf16Base64(entry.path))),
    KINDS: quoted(entries.map(kind)),
    PARENTS: entries.map((entry) => String(entry.parent)).join(","),
    PIN_V: quoted(entries.map((entry) => entry.pin?.dev ?? "-")),
    PIN_I: quoted(entries.map((entry) => entry.pin?.ino ?? "-")),
    PIN_S: quoted(entries.map((entry) => entry.pin?.size ?? "-")),
    KIDS: quoted(entries.map((entry) => entry.children === undefined ? "-" : utf16Base64(entry.children.join("\n")))),
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_JOINT_LAUNCH_FENCE_BOOT_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const bootstrap = render(WINDOWS_JOINT_LAUNCH_FENCE_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE),
    HEAD_LEN: String(BOOT_HEADER_BYTES),
    FRAME_MS: String(Math.max(1, budgetMs)),
    MAX_SRC: String(MAX_SOURCE_BYTES),
    SRC_LEN: String(source.length),
    SRC_SHA: sourceSha256,
  });
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(bootstrap, "utf16le").toString("base64")];
  if (`"${powershellPath}" `.length + args.join(" ").length > MAX_COMMAND_LINE) throw new Error("helper command line too long");
  return {
    file: powershellPath,
    args,
    cwd: win32.dirname(powershellPath),
    startupFrame: Buffer.concat([Buffer.from(header, "ascii"), Buffer.from(source, "ascii")]),
    source,
  };
}

/* ------------------------------------------------------------ classification */

/** The exact authorization line over one record body. */
export function windowsJointLaunchFenceAuthorization(nonce: string, body: string): string {
  const edge = WINDOWS_JOINT_LAUNCH_FENCE_EDGE;
  return `AUTH ${edge} ${createHash("sha256").update(`${edge}\n${nonce}\n${body}`, "ascii").digest("hex")}`;
}

const RECORD_LINE = /^PRG-WJF1 ([0-9a-f]{32}) ([ -~]*)$/u;
const BASE64 = "[A-Za-z0-9+/]*={0,2}";
const SID = "S-1-[0-9]+(?:-[0-9]+){1,15}";
const HELD_RECORD = new RegExp(`^HELD SID=(${SID}) N=([1-9][0-9]{0,2}) EV=(${BASE64})$`, "u");
const CHECKED_RECORD = new RegExp(`^CHECKED SID=(${SID}) N=([1-9][0-9]{0,2}) EV=(${BASE64})$`, "u");
const RELEASED_RECORD = /^RELEASED N=([1-9][0-9]{0,2})$/u;
const REFUSED_RECORD = /^REFUSED ([a-z][a-z-]{0,40}) RELEASE=(ok|failed) CODE=([0-9a-f]{8})$/u;
const FILE_ID = /^(0|[1-9][0-9]{0,19}):([0-9a-f]{32})$/u;
const SHA256 = /^[0-9a-f]{64}$/u;

function strictBase64(text: string): Buffer | null {
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

function decodeJson(base64: string): unknown {
  const bytes = strictBase64(base64);
  if (bytes === null) return undefined;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

/** One descriptor classified for its role with the canonical classifiers; `true` when it passes. */
function classifyRole(evidence: WindowsAclDescriptorEvidence, role: WindowsJointLaunchFenceRole, sid: string): boolean {
  switch (role) {
    case "ancestor":
      return evidence.isDirectory && classifyReplacementProtectedAncestorAclEvidence(evidence, sid) === null;
    case "image":
      return !evidence.isDirectory && classifyProtectedExecutableAclEvidence({ ...evidence, entryCount: -1 }, sid) === null;
    case "state-root":
      return classifyOwnerControlledAclEvidence(evidence, sid) === null && classifyPrivateDescriptorEvidence(evidence, sid, "dir") === null;
    case "lane-dir":
      return classifyPrivateDescriptorEvidence(evidence, sid, "dir") === null;
    case "lane-file":
      return classifyPrivateDescriptorEvidence(evidence, sid, "file") === null;
  }
}

/**
 * Every held object of one `HELD`/`CHECKED` record classified and matched to
 * the plan, root-first, or `null`: exact count, kinds, pins, single links for
 * lane files, a hash for every file, and a passing canonical classification.
 */
export function classifyWindowsJointLaunchFenceHeld(
  value: unknown, sid: string, plan: WindowsJointLaunchFencePlan,
): WindowsJointLaunchFenceHeldObject[] | null {
  if (!Array.isArray(value) || value.length !== plan.entries.length) return null;
  const out: WindowsJointLaunchFenceHeldObject[] = [];
  for (const [index, entry] of plan.entries.entries()) {
    const raw = value[index] as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== 7 || !["dev", "ino", "fileId", "links", "size", "sha256", "evidence"].every((key) => keys.includes(key))) return null;
    const { dev, ino, fileId, links, size, sha256 } = record;
    if (!decimal(dev, 0n, U32_MAX) || !decimal(ino, 1n, U64_MAX) || !decimal(size, 0n, I64_MAX)) return null;
    if (typeof fileId !== "string" || !FILE_ID.test(fileId) || /:(?:0{32}|f{32})$/u.test(fileId) || BigInt(fileId.split(":")[0]!) > U64_MAX) return null;
    if (typeof links !== "number" || !Number.isSafeInteger(links) || links < 1 || links > 1024) return null;
    if (typeof sha256 !== "string") return null;
    const isFile = entry.role === "image" || entry.role === "lane-file";
    if (isFile ? !SHA256.test(sha256) : sha256 !== "") return null;
    if (entry.role === "lane-file" && links !== 1) return null;
    if (entry.pin !== undefined && (entry.pin.dev !== dev || entry.pin.ino !== ino)) return null;
    if (entry.pin?.size !== undefined && entry.pin.size !== size) return null;
    const evidence = parseWindowsAclDescriptorEvidence(record.evidence);
    if (evidence === null || evidence.isReparsePoint || evidence.parentIsReparsePoint || evidence.isDirectory === isFile) return null;
    if (evidence.parentExists !== (entry.parent >= 0) || evidence.fileLength !== (isFile ? Number(size) : 0)) return null;
    if (!classifyRole(evidence, entry.role, sid)) return null;
    out.push(Object.freeze({ path: entry.path, role: entry.role, dev, ino, fileId, links, size, sha256 }));
  }
  return out;
}

/* ------------------------------------------------------------------ prover */

/** The system-wide monotonic clock in milliseconds (QueryPerformanceCounter on Windows). */
function hrtimeMs(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

const productionSpawn: WindowsJointLaunchFenceSpawn = (file, args, options) => nodeSpawn(file, [...args], options);

function cleanupReserveMs(deadlineMs: number): number {
  return Math.min(400, Math.floor(deadlineMs / 4));
}

/**
 * A genuine native `AbortSignal` whose cancellation members are not
 * shadowed; validated through the native getter without calling any member
 * the object itself could supply. Never throws.
 */
function isNativeCancelSignal(value: unknown): value is AbortSignal {
  try {
    if (typeof value !== "object" || value === null || utilTypes.isProxy(value)
      || Object.getPrototypeOf(value) !== AbortSignal.prototype
      || ["aborted", "addEventListener", "removeEventListener"].some((key) => Object.hasOwn(value, key))) {
      return false;
    }
    // The native getter throws for a forged object without the internal slot.
    return typeof Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get?.call(value) === "boolean";
  } catch {
    return false;
  }
}

function isEnvironment(value: unknown): value is Readonly<Record<string, string>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.values(value).every((entry) => typeof entry === "string");
}

/**
 * The trusted helper host from the host resolver and the allowlisted
 * environment builder, with the interpreter's identity, or `null`.
 */
function resolveHelperHost(): WindowsJointLaunchFenceHelperHost | null {
  const powershellPath = resolveWindowsClaudePowerShell();
  const helperEnvironment = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
  if (powershellPath === undefined || helperEnvironment === undefined) return null;
  try {
    const stats = statSync(powershellPath, { bigint: true });
    if (!stats.isFile()) return null;
    return { powershellPath, helperEnvironment, dev: String(stats.dev), ino: String(stats.ino) };
  } catch {
    return null;
  }
}

/** A test substitute host (fake spawn only), validated like the real one, or `null`. */
function substituteHelperHost(value: unknown): WindowsJointLaunchFenceHelperHost | null {
  const record = dataRecord(value, ["powershellPath", "helperEnvironment", "dev", "ino"]);
  if (record === null || !isEnvironment(record.helperEnvironment)) return null;
  if (!decimal(record.dev, 0n, U64_MAX) || !decimal(record.ino, 1n, U64_MAX)) return null;
  try {
    const powershellPath = validatePowerShellPath(record.powershellPath);
    return { powershellPath, helperEnvironment: { ...record.helperEnvironment }, dev: record.dev, ino: record.ino };
  } catch {
    return null;
  }
}

/** True when the pinned image names or aliases the helper interpreter (spawning it would execute the image). */
function imageIsHelper(plan: WindowsJointLaunchFencePlan, host: WindowsJointLaunchFenceHelperHost): boolean {
  const image = plan.entries.find((entry) => entry.role === "image");
  if (image === undefined || image.pin === undefined) return true;
  return image.path.toLowerCase() === host.powershellPath.toLowerCase()
    || (image.pin.dev === host.dev && image.pin.ino === host.ino);
}

/**
 * Hold the pinned image and every lane-tree object jointly through one owner
 * decision and one final read-only recheck, then release, or refuse. Never
 * throws, never spawns or executes the image (an image naming or aliasing the
 * trusted helper interpreter is refused before any spawn), touches the
 * filesystem from Node only to stat that interpreter, and resolves no later
 * than the deadline fixed at entry.
 */
export function proveWindowsJointLaunchFence(
  spec: WindowsJointLaunchFenceSpec,
  options: WindowsJointLaunchFenceOptions,
  probe: WindowsJointLaunchFenceProbe = {},
): Promise<WindowsJointLaunchFenceResult> {
  const now = probe.now ?? (() => performance.now());
  const startedAt = now();
  const refused = (reason: WindowsJointLaunchFenceRefusal): Promise<WindowsJointLaunchFenceResult> =>
    Promise.resolve({ status: "refused", reason, helper: "not-started" });
  if ((probe.platform ?? process.platform) !== "win32") return refused("unsupported-platform");
  // Exactly the allowed own enumerable DATA properties of a plain object (no
  // accessor is ever executed, nothing inherited, no other key — so a
  // caller-selected interpreter or environment is refused); only the
  // validated copy is read.
  const opts = dataRecord(options, ["deadlineMs", "ownerGrant", "signal"]) ?? dataRecord(options, ["deadlineMs", "ownerGrant"]);
  if (opts === null) return refused("invalid-request");
  // A substitute host can only accompany a fake spawn; the real spawn always
  // uses the trusted resolver and the allowlisted environment.
  if (probe.helperHost !== undefined && probe.spawn === undefined) return refused("invalid-request");
  const deadlineMs = opts.deadlineMs;
  if (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs)
    || deadlineMs < 1 || deadlineMs > WINDOWS_JOINT_LAUNCH_FENCE_MAX_DEADLINE_MS) {
    return refused("invalid-request");
  }
  const cancel = opts.signal;
  if (cancel !== undefined && !isNativeCancelSignal(cancel)) return refused("invalid-request");
  if (cancel?.aborted === true) return refused("cancelled");
  const ownerGrant = opts.ownerGrant as WindowsJointLaunchFenceOwnerGrant | undefined;
  if (typeof ownerGrant !== "function") return refused("invalid-request");
  const deadlineAt = startedAt + deadlineMs;
  const killAt = deadlineAt - cleanupReserveMs(deadlineMs);
  const nonce = randomBytes(16).toString("hex");
  let launch: WindowsJointLaunchFenceLaunch;
  let plan: WindowsJointLaunchFencePlan;
  let env: Readonly<Record<string, string>>;
  try {
    const exact = planWindowsJointLaunchFence(spec);
    if (exact === null) return refused("invalid-request");
    plan = exact;
    const host = probe.helperHost !== undefined ? substituteHelperHost(probe.helperHost) : resolveHelperHost();
    if (host === null || imageIsHelper(plan, host)) return refused("invalid-request");
    const powershellPath = host.powershellPath;
    env = { ...host.helperEnvironment };
    if (probe.closeFault !== undefined && probe.closeFault !== true) return refused("invalid-request");
    const budgetMs = Math.floor(killAt - now());
    if (budgetMs <= 0) return refused("deadline");
    // The parent's absolute kill point, re-expressed on the system-wide
    // QueryPerformanceCounter clock the helper also reads.
    const cutoffMs = hrtimeMs() + (killAt - now());
    launch = buildWindowsJointLaunchFenceLaunch(powershellPath, plan, budgetMs, nonce, probe.stall, cutoffMs, probe.closeFault === true);
  } catch {
    return refused("invalid-request");
  }

  return new Promise((resolve) => {
    let settled = false;
    let reason: WindowsJointLaunchFenceRefusal | undefined;
    let expected: "HELD" | "DECIDING" | "CHECKED" | "RELEASED" | "DONE" = "HELD";
    let heldBody = "";
    let heldEv = "";
    let sid = "";
    let held: WindowsJointLaunchFenceHeldObject[] | undefined;
    let heldAfterMs = 0;
    let checkedSeen = false;
    let releasedSeen = false;
    let grantSent = false;
    let closed = false;
    let closedAt = 0;
    let success = false;
    let closedRefusal: { stage: WindowsJointLaunchFenceHelperStage; release: "ok" | "failed"; code: string } | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let child: ChildProcess | undefined;
    let cancelSubscription: Disposable | undefined;
    const decision = new AbortController();
    let pending = "";
    let stdoutBytes = 0;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (cancelSubscription !== undefined) {
        const subscription = cancelSubscription;
        cancelSubscription = undefined;
        try { subscription[Symbol.dispose](); } catch { /* the settled guard ignores a late abort */ }
      }
      try { decision.abort(); } catch { /* observation only */ }
      const helper: WindowsJointLaunchFenceHelperSettlement = child === undefined ? "not-started" : closed ? "closed" : "unconfirmed";
      if (success && reason === undefined && held !== undefined && helper === "closed") {
        resolve(Object.freeze({
          status: "rechecked-and-released",
          objects: Object.freeze([...held]),
          helper,
          heldAfterMs,
          settledAfterMs: closedAt - startedAt,
        }));
        return;
      }
      const final = reason ?? (closedRefusal !== undefined ? "helper-refused" : "unprovable");
      resolve({
        status: "refused",
        reason: final,
        helper,
        ...(closedRefusal !== undefined
          ? { helperStage: closedRefusal.stage, helperRelease: closedRefusal.release, kernelCode: closedRefusal.code }
          : {}),
      });
    };
    const kill = (): void => {
      try { child?.kill(); } catch { /* close or the deadline settles */ }
    };
    /** Never authorize: end stdin (the helper refuses at its wait, closing every handle). */
    const withhold = (why: WindowsJointLaunchFenceRefusal): void => {
      if (reason === undefined) reason = why;
      expected = "DONE";
      try { decision.abort(); } catch { /* observation only */ }
      try { child?.stdin?.end(); } catch { /* close or the deadline settles */ }
    };

    deadlineTimer = setTimeout(() => {
      reason = "deadline";
      const owned = child;
      if (owned !== undefined && owned !== null && typeof owned === "object") {
        try { owned.kill(); } catch { /* already gone */ }
        for (const stream of [owned.stdin, owned.stdout, owned.stderr]) {
          try { stream?.destroy(); } catch { /* nothing more to release */ }
        }
        try { owned.unref(); } catch { /* nothing more to release */ }
      }
      finish();
    }, Math.max(0, deadlineAt - now()));
    if (cancel?.aborted === true || !(now() < killAt)) {
      reason = cancel?.aborted === true ? "cancelled" : "deadline";
      finish();
      return;
    }
    try {
      child = (probe.spawn ?? productionSpawn)(launch.file, launch.args, {
        ...SPAWN_OPTIONS,
        stdio: [...SPAWN_OPTIONS.stdio],
        cwd: launch.cwd,
        env: { ...env },
      });
    } catch {
      child = undefined;
      finish();
      return;
    }
    if (child === null || typeof child !== "object") {
      child = undefined;
      finish();
      return;
    }
    const owned: ChildProcess = child;
    const { stdin, stdout, stderr } = owned;
    if (stdin == null || stdout == null || stderr == null) {
      kill();
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      reason = "deadline";
      expected = "DONE";
      try { decision.abort(); } catch { /* observation only */ }
      kill();
    }, Math.max(0, killAt - now()));
    if (cancel !== undefined) {
      // Before the grant, ending stdin makes the helper refuse at its wait
      // (closing every handle itself). A sent grant may already be consumed,
      // so the exact owned child is also killed.
      cancelSubscription = addAbortListener(cancel, (): void => {
        if (settled) return;
        withhold("cancelled");
        if (grantSent) kill();
      });
    }

    const grant = (): void => {
      if (settled || reason !== undefined || expected !== "DECIDING") return;
      if (cancel?.aborted === true) return withhold("cancelled");
      if (!(now() < killAt)) {
        reason = "deadline";
        expected = "DONE";
        kill();
        return;
      }
      expected = "CHECKED";
      grantSent = true;
      try {
        stdin.write(`${windowsJointLaunchFenceAuthorization(nonce, heldBody)}\n`);
        stdin.end();
      } catch {
        /* the helper refuses on EOF or timeout */
      }
    };

    const decide = (view: WindowsJointLaunchFenceHeldView): void => {
      // A HELD record can be processed after the cutoff, before the overdue
      // kill timer runs; by then the helper may already have released the
      // set, so the owner is never asked about it.
      if (cancel?.aborted === true) return withhold("cancelled");
      if (!(now() < killAt)) {
        withhold("deadline");
        kill();
        return;
      }
      let answer: unknown;
      try {
        answer = ownerGrant(view, decision.signal);
      } catch {
        withhold("declined");
        return;
      }
      Promise.resolve(answer).then(
        (value) => {
          if (settled || reason !== undefined || expected !== "DECIDING") return;
          if (value === true) grant();
          else withhold("declined");
        },
        () => {
          if (!settled && reason === undefined && expected === "DECIDING") withhold("declined");
        },
      );
    };

    const onRecord = (text: string): void => {
      const record = RECORD_LINE.exec(text);
      if (record === null || record[1] !== nonce) return withhold("unprovable");
      const body = record[2]!;
      const refusal = REFUSED_RECORD.exec(body);
      if (refusal !== null) {
        const stage = refusal[1] as WindowsJointLaunchFenceHelperStage;
        if (closedRefusal !== undefined || releasedSeen || !WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES.includes(stage)) {
          return withhold("unprovable");
        }
        closedRefusal = { stage, release: refusal[2] as "ok" | "failed", code: refusal[3]! };
        if (expected === "DECIDING") {
          expected = "DONE";
          try { decision.abort(); } catch { /* observation only */ }
        } else {
          expected = "DONE";
        }
        return;
      }
      if (expected === "HELD") {
        // Exactly one proof record, then the helper waits: anything buffered
        // behind it is refused before the owner is ever asked.
        if (pending.length !== 0) return withhold("unprovable");
        const match = HELD_RECORD.exec(body);
        if (match === null || Number(match[2]) !== plan.entries.length) return withhold("unprovable");
        const objects = classifyWindowsJointLaunchFenceHeld(decodeJson(match[3]!), match[1]!.toUpperCase(), plan);
        if (objects === null) return withhold("unprovable");
        sid = match[1]!;
        heldBody = body;
        heldEv = match[3]!;
        held = objects;
        heldAfterMs = now() - startedAt;
        expected = "DECIDING";
        decide(Object.freeze({ objects: Object.freeze([...objects]) }));
        return;
      }
      if (expected === "CHECKED") {
        const match = CHECKED_RECORD.exec(body);
        if (match === null || match[1] !== sid || Number(match[2]) !== plan.entries.length || match[3] !== heldEv) {
          return withhold("unprovable");
        }
        // Byte-identical to the classified hold; re-classified anyway.
        if (classifyWindowsJointLaunchFenceHeld(decodeJson(match[3]!), sid.toUpperCase(), plan) === null) return withhold("unprovable");
        checkedSeen = true;
        expected = "RELEASED";
        return;
      }
      if (expected === "RELEASED") {
        const match = RELEASED_RECORD.exec(body);
        if (match === null || Number(match[1]) !== plan.entries.length || !checkedSeen) return withhold("unprovable");
        releasedSeen = true;
        expected = "DONE";
        return;
      }
      // Out of order, while deciding, or after the closing record.
      withhold("unprovable");
      if (grantSent) kill();
    };

    let spawned = false;
    let stdoutFailed = false;
    let stalled = false;
    let stderrTail = "";
    owned.on("spawn", () => { spawned = true; });
    owned.on("error", () => {
      if (!spawned) finish();
    });
    stdin.on("error", () => { /* the helper's own records decide */ });
    stdout.on("error", () => { stdoutFailed = true; });
    stderr.on("error", () => { /* `close` decides */ });
    stderr.on("data", (chunk: Buffer) => {
      if (stalled || probe.onStall === undefined) return;
      stderrTail = (stderrTail + chunk.toString("latin1")).slice(-256);
      if (stderrTail.includes(WINDOWS_JOINT_LAUNCH_FENCE_STALL_MARKER)) {
        stalled = true;
        try { probe.onStall(); } catch { /* observation only */ }
      }
    });
    stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES || chunk.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) {
        withhold("unprovable");
        kill();
        return;
      }
      pending += chunk.toString("ascii");
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!settled) {
          try {
            onRecord(line);
          } catch {
            withhold("unprovable");
          }
        }
        newline = pending.indexOf("\n");
      }
    });
    owned.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      closed = true;
      closedAt = now();
      const clean = spawned && !stdoutFailed && stdout.readableEnded && pending === "" && signal === null;
      // Anything that settles at or after the kill point is a deadline,
      // whichever side noticed it first.
      const inTime = Number.isFinite(closedAt) && closedAt < killAt;
      // The helper's own watchdog fired: its handles were released by Windows
      // on exit (observed here as the close), never by explicit closes.
      if ((!inTime || code === WINDOWS_JOINT_LAUNCH_FENCE_WATCHDOG_EXIT) && reason === undefined) reason = "deadline";
      success = clean && inTime && code === 0 && releasedSeen && checkedSeen && grantSent && closedRefusal === undefined && reason === undefined;
      if (closedRefusal !== undefined && !(clean && code === WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT)) {
        // An unclosed or mis-exited refusal record settles nothing.
        closedRefusal = undefined;
        if (reason === undefined) reason = "unprovable";
      }
      if (!success && reason === undefined && closedRefusal === undefined) reason = "unprovable";
      finish();
    });
    try {
      stdin.write(launch.startupFrame);
    } catch {
      /* the bootstrap refuses a missing frame */
    }
  });
}
