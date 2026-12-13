/**
 * Owner-side Git clone preparation for a SessionSpawn workspace (issue #857).
 *
 * `prepareWorkspaceClone` turns an already validated `{clone:{url,branch?}}`
 * request into a verified checkout at the EXACT requested destination, or a
 * fixed {@link CloneFailureReason}. Nothing else crosses this boundary: no raw
 * Git output, URL, or local path is returned, thrown, or logged.
 *
 * Destination contract:
 * - The workspace spelling resolves like every other workspace (leading `~`,
 *   relative against the process working directory). Missing parents are
 *   created with one ordinary recursive `mkdir`; a parent may be (or pass
 *   through) a symbolic link, exactly as for existing workspaces.
 * - The destination itself must be absent, or an existing EMPTY real directory
 *   (hidden entries count). A symbolic link or junction at the destination, a
 *   non-directory, or any entry inside it is refused with `destination`.
 * - Git never writes to the destination. It clones into a fresh staging
 *   directory beside it (`.pi-clone-<random>` in the canonical parent),
 *   created exclusively by this call, so Git's writes and its own failure
 *   cleanup stay inside a directory nobody else owns.
 * - The approved state is pinned: the canonical parent's identity, and either
 *   "absent" or the device/inode of the approved empty directory. It is
 *   rechecked before staging is created and at publication; a different
 *   directory at the path — even an empty one moved into place — is refused
 *   with `destination`.
 * - Publication never replaces anything and needs no whole-directory rename.
 *   It runs in a short-lived helper Node process whose working directory is
 *   the binding (Node has no `*at` calls): before every mutation the helper
 *   changes into the directory it means and proves with `stat(".")` that it
 *   is the very directory recorded earlier, then mutates single names relative
 *   to it, so a renamed, linked, or junctioned parent, destination, staging
 *   directory, or ancestor can never redirect a write or removal. The
 *   destination is RESERVED exclusively (an approved-absent destination with
 *   an exclusive `mkdir` in the proven parent; an approved empty directory is
 *   reused in place, keeping its identity, permissions, and ACL), then every
 *   staged entry is recreated with exclusive creation in its proven target
 *   directory: files are copied into new files (mode and times kept; on
 *   Windows they inherit the destination's ACL), directories are created with
 *   their mode, and symbolic links are recreated byte for byte (POSIX names
 *   and link targets are handled as bytes). A staged source is released only
 *   through its own proven directory after its placement. Any collision fails
 *   closed with `destination` without replacing or deleting anything: what was
 *   already placed stays at the destination and the rest stays in staging.
 *   `.git` moves last and must still be the directory Git verified. Every
 *   directory must hold exactly the entries placed so far, and a final pass
 *   proves every placed entry is still the object that was created.
 * - Every directory this call creates (staging, a new destination, each
 *   published directory) is trusted only through a creation receipt. POSIX:
 *   created 0700 as a single name of a proven working directory, then
 *   accepted only if it is owner-owned, private, empty, not an entry that was
 *   in that directory just before `mkdir` (another user cannot move an
 *   owner-owned private directory in from elsewhere), and, where the
 *   filesystem records birth time, born no earlier than the `mkdir`.
 *   Windows: created with `NtCreateFile` `FILE_CREATE`, whose creation handle
 *   is the receipt — staging relative to the pinned, identity-proven
 *   approved parent (drive or UNC share path) with a protected owner-only
 *   DACL installed at creation and read back for the shared private-descriptor
 *   check, under the request's deadline and cancellation, the destination and every published directory
 *   relative to their parents' handles before files are placed (inheriting
 *   the destination's ACL), after staging is pinned and its directories are
 *   enumerated natively through the pinned handle.
 * - Staging is this call's own and private from creation. An EMPTY staging
 *   directory is removed only through an identity-bound operation: on
 *   Windows through its identity-matched handle, under the request's
 *   deadline and cancellation and before any success is returned (an
 *   expired budget or cancellation skips it); POSIX has none, so it is
 *   left in place (recognizable, private, empty), including after a complete
 *   publication. Any content Git left (a
 *   partial clone after failure, timeout, cancellation, or owner exit; a
 *   failed or unverifiable checkout; a verified checkout that could not be
 *   published, in full or in part) is retained as a recognizable
 *   `.pi-clone-<16 hex>` (Windows: `.pi-clone-<UUID>`) sibling of the
 *   destination for the owner to inspect.
 *   Parents and anything at the destination are always left alone.
 * - The published root, .git directory and critical metadata are checked
 *   through final verification and again before spawn via stillCurrent().
 *
 * Git contract:
 * - Git is an ABSOLUTE native executable resolved once per request from the
 *   owner's absolute PATH entries (relative entries are ignored), never from a
 *   working directory, and reused for every step; the clone and checkout
 *   contents can never influence which program runs.
 * - Spawned directly with an argv array (no shell): `git clone
 *   --no-recurse-submodules [--branch=<b>] -- <url> <target>`. Every Git step
 *   that writes into staging (the probe's `init`/`config` and the clone) is
 *   bound to the staging directory object on POSIX: a minimal launcher
 *   process changes into staging, proves its identity, and starts Git
 *   without a working-directory change, so Git inherits that proven
 *   directory object, and `<target>` is `.`. On Windows Git runs from its
 *   own directory with the staging path, which the job wrapper pins first:
 *   every path component is held open without delete sharing until the
 *   wrapper exits after Git, and staging's identity is proven while pinned.
 *   `PATH` is reduced to its absolute entries: implicit lookups
 *   of `ssh`, credential helpers, or a bare `GIT_SSH_COMMAND` program can
 *   never resolve from the requested workspace or its parent. Explicit owner
 *   authentication configuration is kept as configured.
 * - The owner's environment is retained (HOME, global/system config,
 *   credential helpers, SSH agent and `GIT_SSH_COMMAND`) except variables
 *   that could redirect Git to another repository, index, or object store.
 * - Git tracing is disabled for every preparation subprocess: inherited
 *   `GIT_TRACE*` / `GIT_CURL_VERBOSE` are removed and every trace switch is set
 *   to `0`, which also overrides `trace2.*Target` configuration, so no clone
 *   argument, URL, or staging path is written to a trace target.
 * - Noninteractive: no terminal or askpass prompts, Git Credential Manager
 *   never prompts, and SSH never asks through askpass. POSIX children run in
 *   their own session, so no controlling terminal is reachable either.
 * - Transports: the clone always runs with a positive allow list
 *   (`GIT_ALLOW_PROTOCOL`) of https and ssh, each only as far as the owner's
 *   own policy allows it, so any other transport — built-in or an installed
 *   remote helper, however a URL is rewritten or redirected — is refused by
 *   Git itself. The owner's policy is read in the clone's own context: a
 *   policy-only repository is initialized at the exact staging path (owner
 *   template config, `includeIf gitdir:`/`hasconfig:remote.*.url:` with the
 *   requested URL, system/global/command config), Git lists the effective
 *   `protocol.*` config, and Git's own rules (`protocol.<name>.allow`, then
 *   `protocol.allow`, `user` honoring `GIT_PROTOCOL_FROM_USER`) are applied;
 *   a value Git would reject fails closed. Only after the whole probe
 *   succeeded is its own `.git` removed, by the bound helper (each entry by
 *   its single name in its own proven directory, owner-owned, links never
 *   followed); a failed, timed-out, or cancelled probe keeps its metadata in
 *   the retained staging directory. Staging must be the same empty directory
 *   before the clone starts. An
 *   owner `GIT_ALLOW_PROTOCOL` (Git then ignores protocol config) is narrowed
 *   to https and ssh.
 * - One monotonic budget (300000 ms) covers the policy probe, the clone,
 *   verification, and publication; cancellation or the deadline during
 *   publication never yields a checkout. A process exit observed at or after the deadline counts as
 *   a timeout, and nothing verified after it is published. Timeout, cancellation, and owner process exit terminate the
 *   whole process tree, gracefully first where the platform allows, with
 *   bounded waits. POSIX: Git leads its own process group, which is signalled
 *   on stop and swept after every exit. Windows: every Git invocation (policy
 *   probe, clone, verification) runs inside its own kill-on-close Job Object
 *   held by a trusted System32 Windows PowerShell wrapper, so descendants die
 *   with the wrapper even after Git itself exited. Captured output is pumped
 *   asynchronously as raw bytes; the wrapper waits for Git, not the pipe, and
 *   after Git exits drains for a bounded time (an undrained pipe held by a
 *   descendant is a failure) and then exits, closing the job.
 *   Every stop also terminates the owned child through its own process handle
 *   (on Windows always; on POSIX when the group signal fails), so closing the
 *   job never depends on the external `taskkill` helper succeeding.
 * - Verification runs in staging before publishing, and again at the
 *   published destination (pinned `.git`, same HEAD state) before success is
 *   reported, under the same budget. Every verification command is bound to
 *   the checkout root and its `.git` directory objects (`GIT_DIR`,
 *   `GIT_WORK_TREE` except for the top-level probe, which reports the work
 *   tree Git itself would use; no discovery). POSIX cannot hold `.git` open,
 *   so substitution is detected: one snapshot of the root's change and
 *   modification times per verification pass is aged past a full timestamp
 *   tick (2.1 s, cancellable, within the budget) before the first command,
 *   and the launcher requires that snapshot and the same `.git` both before
 *   Git starts and after it exits;
 *   Windows: the wrapper pins both. A substituted repository's answer is
 *   discarded. The actual Git top level
 *   and absolute Git directory must be the checkout root and its own real
 *   `.git` directory; a requested name must be the checked-out branch or a tag
 *   whose commit is the detached HEAD; without a name HEAD must resolve to a
 *   commit (detached allowed), or be the unborn branch of a genuinely empty
 *   repository: no refs at all and nothing but `.git` in the working tree
 *   and nothing in the index (`ls-files --cached --others --directory`, no
 *   exclude rules, through the bound work tree).
 *   A committed checkout must also have an index Git reads as exactly HEAD's
 *   tree (`diff-index --cached`) and no tracked entry deleted or replaced
 *   with an incompatible type (`diff-files --diff-filter=DT`); content edits
 *   are allowed, so the working tree need not be clean.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { terminateProcessTree } from "../adapters/process";
import {
  classifyPrivateDescriptorEvidence,
  parseWindowsAclEvidence,
  resolveTrustedSystemPowerShell,
} from "./network/peer-state-windows-permissions";
import { validatePowerShellPath } from "./native-windows-claude-powershell-path";
import { expandUserPath } from "./profiles";
import { isWorkspaceClone, type CloneFailureReason, type WorkspaceClone } from "./workspace-creation";

/** Owner Git budget for one clone, including its verification. */
export const WORKSPACE_CLONE_GIT_BUDGET_MS = 300_000;

/** Bounded wait for a terminated tree before escalating, and after escalating. */
export const WORKSPACE_CLONE_TERMINATION_GRACE_MS = 5_000;

/** Prefix of the per-request staging directory created beside the destination. */
export const WORKSPACE_CLONE_STAGING_PREFIX = ".pi-clone-";

export type WorkspaceCloneResult =
  | { readonly ok: true; readonly workspace: string; readonly stillCurrent: () => boolean }
  | { readonly ok: false; readonly reason: CloneFailureReason };

/**
 * Test seam. Production callers use {@link prepareWorkspaceClone}, which
 * applies none of these.
 * @internal
 */
export interface WorkspaceCloneTestOptions {
  /** Base environment instead of `process.env` (redirection variables are still removed). */
  readonly env?: NodeJS.ProcessEnv;
  /** Absolute Git executable instead of the PATH resolution. */
  readonly gitExecutable?: string;
  /** Total Git budget instead of {@link WORKSPACE_CLONE_GIT_BUDGET_MS}. */
  readonly budgetMs?: number;
  /** Termination grace instead of {@link WORKSPACE_CLONE_TERMINATION_GRACE_MS}. */
  readonly terminationGraceMs?: number;
  /** Called at named publication steps, to interpose concurrent changes. */
  readonly onPublishStep?: (step: PublishStep) => void;
  /** Make placing this top-level staged entry fail (controlled failure). */
  readonly failPublishEntry?: string;
  /** External tree termination instead of `terminateProcessTree` (to force its failure). */
  readonly terminateTree?: TreeTerminator;
}

/**
 * Named preparation steps for {@link WorkspaceCloneTestOptions.onPublishStep}
 * (probe retirement and publication). @internal
 */
export type PublishStep =
  | "before-staging"
  | "staging-created"
  | "probe-start"
  | "probe-bound"
  | "clone-start"
  | "published"
  | "before-reserve"
  | "reserving"
  | "destination-created"
  | "reserved"
  | "copy-source-opened"
  | "target-bound"
  | "directory-created"
  | "before-git"
  | "verify-command"
  | "before-cleanup";

/** External process-tree termination; a returned string reports a failure. */
export type TreeTerminator = (child: ChildProcess, signal: NodeJS.Signals) => string | undefined;

/**
 * Clone `creation.clone.url` (optionally `--branch`) into the exact new or
 * empty `workspace` directory and verify the checkout. Never throws.
 */
export function prepareWorkspaceClone(
  workspace: string,
  creation: WorkspaceClone,
  signal: AbortSignal,
): Promise<WorkspaceCloneResult> {
  return prepareWorkspaceCloneWithOptions(workspace, creation, signal, {});
}

/** {@link prepareWorkspaceClone} with test-only overrides. @internal */
export async function prepareWorkspaceCloneWithOptions(
  workspace: string,
  creation: WorkspaceClone,
  signal: AbortSignal,
  options: WorkspaceCloneTestOptions,
): Promise<WorkspaceCloneResult> {
  try {
    return await prepare(workspace, creation, signal, options);
  } catch {
    // Defensive: every expected failure is classified below. An unexpected
    // throw never leaks its message; the request simply fails closed.
    return failed(signal.aborted ? "cancelled" : "git");
  }
}

// ── Trusted executables ──────────────────────────────────────────────────────

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined) return value;
  }
  return undefined;
}

/** A drive-absolute (`C:\…`) or UNC (`\\server\share\…`) Windows path; never root- or drive-relative. */
function isWindowsFullyQualified(path: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(path) || /^[\\/]{2}[^\\/]/u.test(path);
}

/**
 * The owner's native Git executable: the first `git` (POSIX, executable) or
 * `git.exe` (Windows) regular file in an ABSOLUTE `PATH` entry. Relative and
 * empty entries are skipped, and the working directory is never searched, so
 * no workspace content can be selected. Undefined when none is found.
 */
export function resolveTrustedGitExecutable(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const pathValue = envValue(env, "PATH", platform);
  if (pathValue === undefined || pathValue.length === 0) return undefined;
  const windows = platform === "win32";
  const pathApi = windows ? win32 : posix;
  for (const rawEntry of pathValue.split(windows ? ";" : ":")) {
    const entry = windows && rawEntry.length >= 2 && rawEntry.startsWith("\"") && rawEntry.endsWith("\"")
      ? rawEntry.slice(1, -1)
      : rawEntry;
    if (entry.length === 0 || entry.includes("\0")) continue;
    if (windows ? !isWindowsFullyQualified(entry) : !posix.isAbsolute(entry)) continue;
    const candidate = pathApi.join(entry, windows ? "git.exe" : "git");
    try {
      if (!statSync(candidate).isFile()) continue;
      if (!windows) accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Not here; try the next absolute entry.
    }
  }
  return undefined;
}

function trustedPowerShell(): string | undefined {
  try {
    const candidate = resolveTrustedSystemPowerShell();
    return typeof candidate === "string" ? validatePowerShellPath(candidate) : undefined;
  } catch {
    return undefined;
  }
}

// ── Windows job ownership ────────────────────────────────────────────────────

/** Quote one argument for the Windows command-line convention (CommandLineToArgvW rules). */
export function quoteWindowsArgument(argument: string): string {
  if (argument.length > 0 && !/[\s"]/u.test(argument)) return argument;
  let quoted = "\"";
  let backslashes = 0;
  for (const character of argument) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === "\"") {
      quoted += "\\".repeat(backslashes * 2 + 1) + "\"";
    } else {
      quoted += "\\".repeat(backslashes) + character;
    }
    backslashes = 0;
  }
  return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}

/**
 * Native directory primitives for the same class (no single quotes and no
 * backslashes in the source: it travels inside a single-quoted PowerShell
 * string). Every handle is kept open until the process exits. Access and
 * flag values are decimal: 1048705 = SYNCHRONIZE | FILE_READ_ATTRIBUTES |
 * FILE_LIST_DIRECTORY; 35651584 = FILE_FLAG_BACKUP_SEMANTICS |
 * FILE_FLAG_OPEN_REPARSE_POINT; 2097185 = FILE_OPEN_REPARSE_POINT |
 * FILE_SYNCHRONOUS_IO_NONALERT | FILE_DIRECTORY_FILE; share 3 = read | write.
 * - `Facts`: "<file index> <volume serial> <wide volume serial|->" of a real
 *   (non-reparse) directory handle, in the units Node's `lstat` reports.
 * - `Open`: a no-follow (`FILE_FLAG_OPEN_REPARSE_POINT`), backup-semantics
 *   handle shared for read and write only, so the directory cannot be
 *   renamed or deleted while it is held.
 * - `Pin`: open every component of a drive- or UNC-share-rooted path that
 *   way (extended `\\?\` or `\\?\UNC\` spelling), root to leaf, requiring
 *   each to be a real directory, then prove the leaf's identity; `Pinned` is
 *   then the held leaf handle. Intermediate components are opened without
 *   `FILE_LIST_DIRECTORY` (`Through`: still no delete sharing), so pinning
 *   needs only traverse access to ancestors; the leaf keeps it unless `list`
 *   is false (a parent only used to create, open, or remove a child by name).
 * - `Child`: `NtCreateFile` relative to a held directory handle (no path
 *   lookup outside it): `FILE_CREATE` returns the handle of the directory it
 *   created, inheriting its parent's ACL (no security descriptor is given),
 *   or `FILE_OPEN` an existing one; never following a reparse point.
 */
const WINDOWS_FS_MEMBERS = [
  "[StructLayout(LayoutKind.Sequential)] struct US { public ushort L; public ushort M; public IntPtr B; }",
  "[StructLayout(LayoutKind.Sequential)] struct OA { public int N; public IntPtr R; public IntPtr O; public uint A; public IntPtr S; public IntPtr Q; }",
  "[StructLayout(LayoutKind.Sequential)] struct IOSB { public IntPtr S; public IntPtr I; }",
  "[DllImport(\"kernel32.dll\",SetLastError=true,CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string p,uint a,uint s,IntPtr t,uint d,uint f,IntPtr h);",
  "[DllImport(\"kernel32.dll\",SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr h,byte[] i);",
  "[DllImport(\"kernel32.dll\",SetLastError=true)] static extern bool GetFileInformationByHandleEx(IntPtr h,int c,byte[] i,uint n);",
  "[DllImport(\"ntdll.dll\")] static extern int NtCreateFile(out IntPtr h,uint a,ref OA o,out IOSB s,IntPtr z,uint f,uint sh,uint d,uint op,IntPtr e,uint n);",
  "[DllImport(\"ntdll.dll\")] static extern int NtQueryDirectoryFile(IntPtr h,IntPtr e,IntPtr a,IntPtr c,out IOSB s,IntPtr b,uint n,uint k,byte one,IntPtr name,byte restart);",
  "static System.Collections.Generic.List<IntPtr> held = new System.Collections.Generic.List<IntPtr>();",
  "static string Bs() { return new string((char)92,1); }",
  "static IntPtr Keep(IntPtr h) { if (h == IntPtr.Zero || h == new IntPtr(-1)) { return IntPtr.Zero; } held.Add(h); return h; }",
  "public static string Facts(IntPtr h) { byte[] i = new byte[52]; if (h == IntPtr.Zero || !GetFileInformationByHandle(h,i)) { return null; } " +
    "uint a = BitConverter.ToUInt32(i,0); if ((a & 0x10) == 0 || (a & 0x400) != 0) { return null; } " +
    "ulong n = ((ulong)BitConverter.ToUInt32(i,44) << 32) | BitConverter.ToUInt32(i,48); byte[] x = new byte[24]; " +
    "string w = GetFileInformationByHandleEx(h,18,x,24) ? BitConverter.ToUInt64(x,0).ToString() : \"-\"; " +
    "return n.ToString() + \" \" + BitConverter.ToUInt32(i,28).ToString() + \" \" + w; }",
  // FileNamesInformation (12), one name per query through this exact handle;
  // STATUS_NO_MORE_FILES (0x80000006) is the only empty verdict.
  "public static bool Empty(IntPtr h) { if (h == IntPtr.Zero) { return false; } IntPtr b = Marshal.AllocHGlobal(1024); try { " +
    "for (int k = 0; k < 3; k++) { IOSB s; int status = NtQueryDirectoryFile(h,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,out s,b,1024,12,1,IntPtr.Zero,(byte)(k == 0 ? 1 : 0)); " +
    "if (status == unchecked((int)2147483654)) { return true; } if (status != 0) { return false; } " +
    "int len = Marshal.ReadInt32(b,8); if (len != 2 && len != 4) { return false; } " +
    "string name = Marshal.PtrToStringUni(IntPtr.Add(b,12),len/2); if (name != \".\" && name != \"..\") { return false; } } " +
    "return false; } finally { Marshal.FreeHGlobal(b); } }",
  "public static bool Matches(string f,string dev,string ino) { if (f == null) { return false; } string[] p = f.Split((char)32); " +
    "return p.Length == 3 && p[0] == ino && (p[1] == dev || p[2] == dev); }",
  // Extended spelling: \\?\C:\... for a drive path, \\?\UNC\server\share\... for a UNC path.
  "static string Ext(string path) { string x = Bs() + Bs() + \"?\" + Bs(); " +
    "return path.Length > 2 && path[0] == (char)92 && path[1] == (char)92 ? x + \"UNC\" + Bs() + path.Substring(2) : x + path; }",
  "public static IntPtr Open(string path) { return Keep(CreateFileW(Ext(path),1048705,3,IntPtr.Zero,3,35651584,IntPtr.Zero)); }",
  // An intermediate component: SYNCHRONIZE | FILE_READ_ATTRIBUTES (1048704)
  // only, so an ancestor the account may traverse but not list is pinned too.
  "public static IntPtr Through(string path) { return Keep(CreateFileW(Ext(path),1048704,3,IntPtr.Zero,3,35651584,IntPtr.Zero)); }",
  // The root a path is pinned from: a drive root, or a UNC share root (never
  // a device or already-extended path).
  "static string Root(string path) { if (path.Length >= 3 && Char.IsLetter(path[0]) && path[1] == (char)58 && path[2] == (char)92) { return path.Substring(0,3); } " +
    "if (path.Length < 5 || path[0] != (char)92 || path[1] != (char)92 || path[2] == (char)92 || path[2] == (char)63 || path[2] == (char)46) { return null; } " +
    "int server = path.IndexOf((char)92,2); if (server < 0) { return null; } int share = path.IndexOf((char)92,server + 1); " +
    "if (share < 0) { share = path.Length; } if (share == server + 1) { return null; } return path.Substring(0,share) + Bs(); }",
  "public static IntPtr Pinned = IntPtr.Zero;",
  "public static bool Pin(string path,string dev,string ino) { return Pin(path,dev,ino,true); }",
  "public static bool Pin(string path,string dev,string ino,bool list) { string prefix = Root(path); if (prefix == null) { return false; } " +
    "string rest = path.Length > prefix.Length ? path.Substring(prefix.Length) : \"\"; " +
    "string[] parts = rest.Length == 0 ? new string[0] : rest.Split((char)92); IntPtr h = parts.Length == 0 && list ? Open(prefix) : Through(prefix); string f = Facts(h); " +
    "for (int k = 0; k < parts.Length && f != null; k++) { if (parts[k].Length == 0 || parts[k] == \".\" || parts[k] == \"..\") { return false; } " +
    "prefix = prefix + (k == 0 ? \"\" : Bs()) + parts[k]; h = k == parts.Length - 1 && list ? Open(prefix) : Through(prefix); f = Facts(h); } " +
    "if (!Matches(f,dev,ino)) { return false; } Pinned = h; return true; }",
  "static IntPtr Nt(IntPtr root,string name,uint access,uint disposition,IntPtr sd) { if (root == IntPtr.Zero || name.Length == 0 || name.Length > 255 " +
    "|| name == \".\" || name == \"..\" || name.IndexOf((char)92) >= 0 || name.IndexOf((char)47) >= 0) { return IntPtr.Zero; } " +
    "US u = new US(); u.L = (ushort)(name.Length * 2); u.M = (ushort)(u.L + 2); u.B = Marshal.StringToHGlobalUni(name); " +
    "IntPtr up = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(US))); try { Marshal.StructureToPtr(u,up,false); OA o = new OA(); " +
    "o.N = Marshal.SizeOf(typeof(OA)); o.R = root; o.O = up; o.A = 0x40; o.S = sd; IntPtr h; IOSB s; " +
    "if (NtCreateFile(out h,access,ref o,out s,IntPtr.Zero,0,3,disposition,2097185,IntPtr.Zero,0) != 0) { return IntPtr.Zero; } " +
    "return Keep(h); } finally { Marshal.FreeHGlobal(up); Marshal.FreeHGlobal(u.B); } }",
  "public static IntPtr Child(IntPtr root,string name,bool create) { return Nt(root,name,1048705,create ? 2u : 1u,IntPtr.Zero); }",
].join(" ");

const WINDOWS_JOB_CLASS =
  "using System; using System.Runtime.InteropServices; public static class PiReviewCloneJob { " +
  "[DllImport(\"kernel32.dll\",SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr a,IntPtr n); " +
  "[DllImport(\"kernel32.dll\",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j,int c,byte[] i,uint l); " +
  "[DllImport(\"kernel32.dll\",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p); " +
  "[DllImport(\"kernel32.dll\")] static extern IntPtr GetCurrentProcess(); " +
  // The job handle is deliberately never closed: this process holds the only
  // handle, so it closes exactly when this process exits, and the kernel then
  // kills every remaining member (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 0x2000,
  // LimitFlags at offset 16 of JobObjectExtendedLimitInformation, class 9).
  // No breakaway flag is set, so members cannot start processes outside it.
  "public static bool Own() { IntPtr j = CreateJobObjectW(IntPtr.Zero,IntPtr.Zero); if (j == IntPtr.Zero) { return false; } " +
  "byte[] b = new byte[IntPtr.Size == 8 ? 144 : 112]; BitConverter.GetBytes(0x2000).CopyTo(b,16); " +
  "if (!SetInformationJobObject(j,9,b,(uint)b.Length)) { return false; } return AssignProcessToJobObject(j,GetCurrentProcess()); } " +
  WINDOWS_FS_MEMBERS + " }";

/**
 * Skeleton-only member: every name in a held directory, read one at a time
 * through that exact handle (FileNamesInformation, `.` and `..` omitted);
 * null unless enumeration ends with STATUS_NO_MORE_FILES.
 */
const WINDOWS_NAMES_MEMBER =
  "public static string[] Names(IntPtr h) { if (h == IntPtr.Zero) { return null; } " +
  "System.Collections.Generic.List<string> list = new System.Collections.Generic.List<string>(); IntPtr b = Marshal.AllocHGlobal(4096); try { " +
  "for (int k = 0; ; k++) { IOSB s; int status = NtQueryDirectoryFile(h,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,out s,b,4096,12,1,IntPtr.Zero,(byte)(k == 0 ? 1 : 0)); " +
  "if (status == unchecked((int)2147483654)) { return list.ToArray(); } if (status != 0) { return null; } " +
  "int len = Marshal.ReadInt32(b,8); if (len <= 0 || len > 510 || (len % 2) != 0) { return null; } " +
  "string name = Marshal.PtrToStringUni(IntPtr.Add(b,12),len/2); if (name != \".\" && name != \"..\") { list.Add(name); } } " +
  "} finally { Marshal.FreeHGlobal(b); } }";

/**
 * Staging-only members. `Create`: `FILE_CREATE` relative to a held directory
 * with the given security descriptor installed as part of creation, opened
 * with `READ_CONTROL` (1179777) so its descriptor can be read back
 * (`Descriptor`, owner and DACL). `Remove`: open a name relative to a held
 * directory with `DELETE` (1114241) and without delete sharing, require that
 * exact identity and an empty directory through that handle, then mark it for
 * deletion (`FileDispositionInfo`; NTFS refuses a nonempty directory).
 */
const WINDOWS_STAGING_MEMBERS = [
  "[DllImport(\"advapi32.dll\")] static extern uint GetSecurityInfo(IntPtr h,int t,uint i,out IntPtr o,out IntPtr g,out IntPtr d,out IntPtr s,out IntPtr sd);",
  "[DllImport(\"advapi32.dll\")] static extern uint GetSecurityDescriptorLength(IntPtr sd);",
  "[DllImport(\"kernel32.dll\")] static extern IntPtr LocalFree(IntPtr p);",
  "[DllImport(\"kernel32.dll\",SetLastError=true)] static extern bool SetFileInformationByHandle(IntPtr h,int c,byte[] i,uint n);",
  "public static IntPtr Create(IntPtr root,string name,byte[] sd) { IntPtr p = Marshal.AllocHGlobal(sd.Length); " +
    "try { Marshal.Copy(sd,0,p,sd.Length); return Nt(root,name,1179777,2,p); } finally { Marshal.FreeHGlobal(p); } }",
  "public static byte[] Descriptor(IntPtr h) { IntPtr o; IntPtr g; IntPtr d; IntPtr s; IntPtr sd; " +
    "if (h == IntPtr.Zero || GetSecurityInfo(h,1,5,out o,out g,out d,out s,out sd) != 0) { return null; } " +
    "try { int n = (int)GetSecurityDescriptorLength(sd); if (n <= 0 || n > 65536) { return null; } byte[] b = new byte[n]; " +
    "Marshal.Copy(sd,b,0,n); return b; } finally { LocalFree(sd); } }",
  "public static bool Remove(IntPtr root,string name,string dev,string ino) { IntPtr h = Nt(root,name,1114241,1,IntPtr.Zero); " +
    "if (!Matches(Facts(h),dev,ino) || !Empty(h)) { return false; } return SetFileInformationByHandle(h,4,new byte[] { 1 },1); }",
].join(" ");

/** The job class plus script-specific members (kept out of the Git wrapper). */
function windowsCloneClass(extra: string): string {
  return `${WINDOWS_JOB_CLASS.slice(0, -1)}${extra} }`;
}

const WINDOWS_SKELETON_CLASS = windowsCloneClass(WINDOWS_NAMES_MEMBER);

/** Bounded drain of captured output after Git exited (Windows wrapper). */
export const WINDOWS_CAPTURE_DRAIN_MS = 2_000;

/** A staging directory the Windows wrapper pins before Git starts. */
export interface WindowsPin {
  readonly path: string;
  readonly dev: string;
  readonly ino: string;
}

// Read the redirected pipe directly. A hidden PowerShell process need not
// have a console, and its OEM code page must never reinterpret a path.
const WINDOWS_READ_REQUEST = [
  "$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true), $false)",
  "$r = $reader.ReadToEnd() | ConvertFrom-Json",
];

// Keep every caller-derived value out of the encoded PowerShell command.
// The parent supplies one bounded UTF-8 JSON document on a private pipe.
// Git uses exit 1 for absent configuration and detached HEAD. Unhandled
// PowerShell failures must be distinguishable from those valid answers.
function windowsJobWrapperScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `try { Add-Type -TypeDefinition '${WINDOWS_JOB_CLASS}' } catch { exit 251 }`,
    "if (-not [PiReviewCloneJob]::Own()) { exit 252 }",
    ...WINDOWS_READ_REQUEST,
    // Every component is held without delete sharing through Git's exit.
    "foreach ($pin in $r.pins) {",
    `  if (-not [PiReviewCloneJob]::Pin([string]$pin.path, [string]$pin.dev, [string]$pin.ino)) { exit ${LAUNCH_REFUSED} }`,
    "}",
    "$psi = New-Object System.Diagnostics.ProcessStartInfo",
    "$psi.FileName = [string]$r.file",
    "$psi.Arguments = [string]$r.commandLine",
    "$psi.WorkingDirectory = [string]$r.cwd",
    "$psi.UseShellExecute = $false",
    "$psi.CreateNoWindow = $true",
    "$psi.RedirectStandardOutput = $r.capture",
    "try { $child = [System.Diagnostics.Process]::Start($psi) } catch { exit 253 }",
    // The pump runs asynchronously, so the wait below is on Git itself, never
    // on the pipe: a descendant that keeps Git's stdout open cannot hold the
    // wrapper (and with it the job) open after Git exits. Once Git exited the
    // remaining output is drained for a bounded time; an undrained pipe (a
    // retained writer) is reserved exit 250, a failure. Either way the wrapper
    // then exits, which closes the kill-on-close job and kills the writer.
    "if ($r.capture) {",
    "  $out = [Console]::OpenStandardOutput()",
    "  $pump = $child.StandardOutput.BaseStream.CopyToAsync($out)",
    "}",
    "$child.WaitForExit()",
    "if ($r.capture) {",
    `  try { $drained = $pump.Wait(${WINDOWS_CAPTURE_DRAIN_MS}) } catch { exit 250 }`,
    "  if (-not $drained) { exit 250 }",
    "  $out.Flush()",
    "}",
    "exit $child.ExitCode",
    "} catch { exit 254 }",
  ].join("\n");
}

/** Build the exact invocation, including up to two pins (checkout and .git). @internal */
export function windowsJobInvocation(file: string, args: readonly string[], cwd: string, capture: boolean,
  pins: readonly WindowsPin[]): { args: string[]; input: string } | undefined {
  const commandLine = args.map(quoteWindowsArgument).join(" ");
  const input = JSON.stringify({ file, commandLine, cwd, capture, pins });
  // Allow for multiple UTF-8 copies of extended-length Windows paths.
  if (pins.length > 2 || Buffer.byteLength(input, "utf8") > 512 * 1024) return undefined;
  const encoded = Buffer.from(windowsJobWrapperScript(), "utf16le").toString("base64");
  return { args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], input };
}

// ── Implementation ───────────────────────────────────────────────────────────

/** Destinations with a clone in flight in this process. */
const inFlightDestinations = new Set<string>();

function failed(reason: CloneFailureReason): WorkspaceCloneResult {
  return Object.freeze({ ok: false as const, reason });
}

interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
}

function identityOf(stats: BigIntStats): Identity {
  return { dev: stats.dev, ino: stats.ino };
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** lstat without following the final component; undefined when absent or unreadable. */
function lstatOrUndefined(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch {
    return undefined;
  }
}

/** A real (non-link) directory, optionally with exactly this identity. */
function isRealDirectory(path: string, expected?: Identity): Identity | undefined {
  const stats = lstatOrUndefined(path);
  if (stats === undefined || stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
  const identity = identityOf(stats);
  return expected === undefined || sameIdentity(identity, expected) ? identity : undefined;
}

function isEmptyDirectory(path: string): boolean | undefined {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return undefined;
  }
}

interface PreparedDestination {
  /** Canonical parent plus the requested leaf: the exact path to publish at. */
  readonly destination: string;
  readonly parent: string;
  /** Identity of the canonical parent when the destination was approved. */
  readonly parentIdentity: Identity;
  /**
   * Identity of the approved existing EMPTY destination directory; undefined
   * when the destination was approved as absent.
   */
  readonly destinationIdentity?: Identity;
}

/** Resolve the exact destination and require it to be absent or an empty real directory. */
function prepareDestination(workspace: string): PreparedDestination | CloneFailureReason {
  if (typeof workspace !== "string" || workspace.length === 0 || workspace.includes("\0")) return "destination";
  let absolute: string;
  try {
    absolute = resolve(expandUserPath(workspace));
  } catch {
    return "destination";
  }
  const parent = dirname(absolute);
  const leaf = basename(absolute);
  // A filesystem root can never be a new or empty clone destination.
  if (parent === absolute || leaf.length === 0) return "destination";
  try {
    mkdirSync(parent, { recursive: true });
  } catch {
    // An existing parent (or a creation failure) is decided by the checks below.
  }
  let canonicalParent: string;
  try {
    if (!statSync(parent).isDirectory()) return "destination";
    canonicalParent = realpathSync(parent);
  } catch {
    return "destination";
  }
  const destination = join(canonicalParent, leaf);
  const parentIdentity = isRealDirectory(canonicalParent);
  if (parentIdentity === undefined) return "destination";
  const approved = { destination, parent: canonicalParent, parentIdentity };
  let existing: BigIntStats;
  try {
    existing = lstatSync(destination, { bigint: true });
  } catch (error) {
    // Only a positive "does not exist" approves an absent destination.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? approved : "destination";
  }
  if (existing.isSymbolicLink() || !existing.isDirectory() || isEmptyDirectory(destination) !== true) return "destination";
  return { ...approved, destinationIdentity: identityOf(existing) };
}

/**
 * The destination is still in exactly its approved state: the same canonical
 * parent directory, and either still absent (approved absent) or still the
 * very same EMPTY real directory (approved existing). A different directory —
 * even an empty one moved into place — no longer matches.
 */
function destinationMatches(prepared: PreparedDestination): boolean {
  if (isRealDirectory(prepared.parent, prepared.parentIdentity) === undefined) return false;
  let current: BigIntStats;
  try {
    current = lstatSync(prepared.destination, { bigint: true });
  } catch (error) {
    return prepared.destinationIdentity === undefined && (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  return prepared.destinationIdentity !== undefined
    && !current.isSymbolicLink()
    && current.isDirectory()
    && sameIdentity(identityOf(current), prepared.destinationIdentity)
    && isEmptyDirectory(prepared.destination) === true;
}

interface Staging {
  readonly path: string;
  readonly identity: Identity;
  /**
   * Windows only: remove this exact directory, if still empty, through a
   * handle opened relative to the pinned parent and identity-matched first
   * (NTFS refuses a nonempty directory), under the request's deadline and
   * cancellation ({@link removeWindowsStaging}). POSIX has no identity-bound
   * `rmdir`, so an empty staging directory is left in place.
   */
  readonly removeEmpty?: () => Promise<void>;
}

/**
 * This request's staging directory beside the destination, created
 * exclusively with a creation receipt. POSIX: created (0700) by the bound
 * helper process in the proven canonical parent ({@link createDirectoryWithReceipt}).
 * Windows: created natively ({@link createWindowsStaging}) under the
 * request's deadline and cancellation, with `NtCreateFile` (`FILE_CREATE`)
 * relative to the approved parent (drive or UNC), which is pinned first (every
 * component held, no-follow, no delete sharing) and proven by identity; the
 * creation handle is the receipt and installs a protected owner-only DACL as
 * part of creation, the descriptor read back through it must pass the shared
 * private-descriptor classification, and Node's `lstat` must match it.
 * Its name is `.pi-clone-` and 16 hex digits (POSIX) or a UUID (Windows).
 * The staging directory itself is never published: its entries are.
 */
async function createStaging(
  context: RunContext,
  prepared: PreparedDestination,
  hooks: PublishHooks,
): Promise<Staging | CloneFailureReason> {
  if (process.platform === "win32") {
    const created = await createWindowsStaging(context, prepared);
    if (typeof created === "string") return created;
    hooks.onStep?.("staging-created");
    return created;
  }
  const response = await runHelper(context, {
    v: 1,
    op: "create-staging",
    parent: prepared.parent,
    parentId: toWire(prepared.parentIdentity),
    steps: hooks.onStep !== undefined,
  }, hooks);
  if (typeof response === "string") return response;
  if (!response.ok || !("staging" in response)) return "destination";
  return { path: join(prepared.parent, response.staging), identity: fromWire(response.id) };
}

/** One clone-specific native PowerShell step under the request's deadline and cancellation. */
function runWindowsNative(context: RunContext, script: string, input: string, maxStdoutBytes?: number): Promise<ProcessOutcome> {
  const powershell = context.powershell;
  if (powershell === undefined) return Promise.resolve({ kind: "spawn-failed" });
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return runProcess(maxStdoutBytes === undefined ? context : { ...context, maxStdoutBytes }, powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    dirname(powershell), true, undefined, input);
}

function windowsNativeScript(body: readonly string[]): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `try { Add-Type -TypeDefinition '${windowsCloneClass(WINDOWS_STAGING_MEMBERS)}' } catch { exit 251 }`,
    "try {",
    ...WINDOWS_READ_REQUEST,
    // The parent is never enumerated: pinned without listing access.
    "  if (-not [PiReviewCloneJob]::Pin([string]$r.parent, [string]$r.parentId.dev, [string]$r.parentId.ino, $false)) { exit 125 }",
    ...body,
    "} catch { exit 3 }",
  ].join("\n");
}

/**
 * Windows staging creation script: pin the approved parent (above), create
 * the fresh name relative to the pinned handle with a protected owner-only
 * DACL installed at creation, write `C` as soon as it exists, then its
 * identity (`F <ino> <volume> <wideVolume|->`) and the descriptor read back
 * through the creation handle as private-descriptor evidence (`E <json>`, the
 * same shape the native artifact helper reports).
 */
function windowsStagingCreateScript(): string {
  return windowsNativeScript([
    "  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "  $sd = [Security.AccessControl.RawSecurityDescriptor]::new(('O:{0}D:P(A;OICI;FA;;;{0})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)' -f $sid))",
    "  $sdBytes = [byte[]]::new($sd.BinaryLength); $sd.GetBinaryForm($sdBytes, 0)",
    "  $h = [PiReviewCloneJob]::Create([PiReviewCloneJob]::Pinned, [string]$r.name, $sdBytes)",
    "  if ($h -eq [IntPtr]::Zero) { exit 125 }",
    "  [Console]::Out.Write(\"C`n\"); [Console]::Out.Flush()",
    "  $facts = [PiReviewCloneJob]::Facts($h)",
    "  if ($null -eq $facts) { exit 125 }",
    "  $bytes = [PiReviewCloneJob]::Descriptor($h)",
    "  if ($null -eq $bytes) { exit 125 }",
    "  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($bytes, 0)",
    "  $allow = 0; $deny = 0; $other = 0; $aces = @()",
    "  foreach ($ace in $descriptor.DiscretionaryAcl) {",
    "    $type = [int]$ace.AceType",
    "    if ($type -eq 0) { $allow++; $grant = 'allow' } elseif ($type -eq 1) { $deny++; $grant = 'deny' } else { $other++; continue }",
    "    $af = [int]$ace.AceFlags",
    "    $aces += [pscustomobject]@{ sid = $ace.SecurityIdentifier.Value; aceType = $grant; rights = ([int64]$ace.AccessMask -band 4294967295L); " +
      "inherit = ((($af -band 2) -shr 1) -bor (($af -band 1) -shl 1)); propagate = (($af -band 12) -shr 2); inherited = (($af -band 16) -ne 0) }",
    "  }",
    "  $control = [int]$descriptor.ControlFlags",
    "  $e = [pscustomobject]@{ isDirectory = $true; isReparsePoint = $false; entryCount = -1; fileLength = 0; ownerSid = $descriptor.Owner.Value; " +
      "daclPresent = ((($control -band 4) -ne 0) -and $null -ne $descriptor.DiscretionaryAcl); daclProtected = (($control -band 4096) -ne 0); " +
      "daclAceCount = ($allow + $deny + $other); daclAllowCount = $allow; daclDenyCount = $deny; daclOtherCount = $other; aces = [object[]]@($aces); " +
      "parentExists = $true; parentIsReparsePoint = $false }",
    "  [Console]::Out.Write('F ' + $facts + \"`n\")",
    "  [Console]::Out.Write('E ' + ([pscustomobject]@{ currentSid = $sid; evidence = $e } | ConvertTo-Json -Compress -Depth 6) + \"`n\")",
    "  [Console]::Out.Flush()",
    "  exit 0",
  ]);
}

/** Windows staging removal script: pin the parent, then {@link WINDOWS_STAGING_MEMBERS} `Remove`. */
function windowsStagingRemoveScript(): string {
  return windowsNativeScript([
    "  if (-not [PiReviewCloneJob]::Remove([PiReviewCloneJob]::Pinned, [string]$r.name, [string]$r.id.dev, [string]$r.id.ino)) { exit 125 }",
    "  exit 0",
  ]);
}

/**
 * Windows: create this request's staging directory (see
 * {@link createStaging}). Anything that was created but not fully proven is
 * left in place (a recognizable private `.pi-clone-` sibling).
 */
async function createWindowsStaging(context: RunContext, prepared: PreparedDestination): Promise<Staging | CloneFailureReason> {
  const name = `${WORKSPACE_CLONE_STAGING_PREFIX}${randomUUID()}`;
  const outcome = await runWindowsNative(context, windowsStagingCreateScript(),
    `${JSON.stringify({ parent: prepared.parent, parentId: toWire(prepared.parentIdentity), name })}\n`);
  const failure = outcomeFailure(outcome);
  if (failure !== undefined) return failure;
  if (outcome.kind !== "exit" || outcome.code !== 0) return "destination";
  const lines = outcome.stdout.split("\n");
  const facts = /^F ([0-9]{1,20}) ([0-9]{1,20}) ([0-9]{1,20}|-)$/u.exec(lines[1] ?? "");
  if (lines.length !== 4 || lines[0] !== "C" || facts === null || !lines[2].startsWith("E ") || lines[3] !== "") return "destination";
  let record: { currentSid?: unknown; evidence?: unknown };
  try {
    record = JSON.parse(lines[2].slice(2)) as { currentSid?: unknown; evidence?: unknown };
  } catch {
    return "destination";
  }
  const evidence = parseWindowsAclEvidence(record.evidence);
  if (typeof record.currentSid !== "string" || !/^S-1-[0-9]+(?:-[0-9]+)+$/iu.test(record.currentSid) || evidence === null
    || classifyPrivateDescriptorEvidence(evidence, record.currentSid.toUpperCase(), "dir") !== null) {
    return "destination";
  }
  const path = join(prepared.parent, name);
  const stats = lstatOrUndefined(path);
  if (stats === undefined || stats.isSymbolicLink() || !stats.isDirectory()
    || !matchesNative(stats, { ino: facts[1], volume: facts[2], wideVolume: facts[3] })) {
    return "destination";
  }
  const identity = identityOf(stats);
  return { path, identity, removeEmpty: () => removeWindowsStaging(context, prepared, name, identity) };
}

/**
 * Windows: remove the empty staging directory `name` of the pinned approved
 * parent only if it is still exactly `identity` and empty, under the
 * request's deadline and cancellation; a refusal, the deadline, or
 * cancellation leaves it in place.
 */
async function removeWindowsStaging(context: RunContext, prepared: PreparedDestination, name: string, identity: Identity): Promise<void> {
  await runWindowsNative(context, windowsStagingRemoveScript(),
    `${JSON.stringify({ parent: prepared.parent, parentId: toWire(prepared.parentIdentity), name, id: toWire(identity) })}\n`);
}

/** Variables that could redirect Git to another repository, index, or object store. */
const REDIRECTING_GIT_ENV = [
  // Legacy single-file config redirect for `git config` only; never inherited.
  "GIT_CONFIG",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_QUARANTINE_PATH",
  "GIT_INTERNAL_SUPER_PREFIX",
  "GIT_REPLACE_REF_BASE",
];

const OVERRIDDEN_ENV = ["GIT_ALLOW_PROTOCOL", "GIT_TERMINAL_PROMPT", "GIT_ASKPASS", "SSH_ASKPASS_REQUIRE", "GCM_INTERACTIVE"];

const CLONE_PROTOCOLS = ["https", "ssh"] as const;

/** Trace switches forced to `0` (also overriding `trace2.*Target` config). */
const DISABLED_TRACE_ENV = [
  "GIT_TRACE",
  "GIT_TRACE_PACKET",
  "GIT_TRACE_PACK_ACCESS",
  "GIT_TRACE_PERFORMANCE",
  "GIT_TRACE_SETUP",
  "GIT_TRACE_SHALLOW",
  "GIT_TRACE_CURL",
  "GIT_TRACE_REFS",
  "GIT_TRACE_FSMONITOR",
  "GIT_TRACE2",
  "GIT_TRACE2_EVENT",
  "GIT_TRACE2_PERF",
];

interface OwnerEnvironment {
  /** Owner environment without redirection, tracing, or overridden variables. */
  readonly env: NodeJS.ProcessEnv;
  /** The owner's own GIT_ALLOW_PROTOCOL, when set. */
  readonly ownerAllow?: string;
}

function ownerEnvironment(base: NodeJS.ProcessEnv): OwnerEnvironment {
  const env: NodeJS.ProcessEnv = {};
  // Windows environment names are case-insensitive: compare case-folded so a
  // differently cased duplicate can never survive the removal.
  const fold = (name: string): string => (process.platform === "win32" ? name.toUpperCase() : name);
  const removed = new Set(REDIRECTING_GIT_ENV.map(fold));
  const overridden = new Set(OVERRIDDEN_ENV.map(fold));
  let ownerAllow: string | undefined;
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const key = fold(name);
    if (removed.has(key)) continue;
    // Any inherited trace target could record clone arguments, the URL, or
    // the staging path; every trace switch is set to 0 afterwards.
    if (key.startsWith(fold("GIT_TRACE")) || key === fold("GIT_CURL_VERBOSE")) continue;
    if (overridden.has(key)) {
      if (key === fold("GIT_ALLOW_PROTOCOL")) ownerAllow = value;
      continue;
    }
    env[name] = value;
  }
  return { env, ...(ownerAllow === undefined ? {} : { ownerAllow }) };
}

/**
 * Reduce a search path to its absolute entries (POSIX) or fully qualified
 * entries (Windows): an empty or relative entry would make implicit program
 * lookups depend on the working directory.
 */
export function absoluteSearchPath(value: string, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === "win32";
  const kept: string[] = [];
  for (const rawEntry of value.split(windows ? ";" : ":")) {
    const entry = windows && rawEntry.length >= 2 && rawEntry.startsWith("\"") && rawEntry.endsWith("\"")
      ? rawEntry.slice(1, -1)
      : rawEntry;
    if (entry.length === 0 || entry.includes("\0")) continue;
    if (windows ? !isWindowsFullyQualified(entry) : !posix.isAbsolute(entry)) continue;
    kept.push(rawEntry);
  }
  return kept.join(windows ? ";" : ":");
}

// Owner shutdown: children run in their own process group (POSIX) or a
// wrapper-held job (Windows) and would outlive the owner, so still-live trees
// are killed synchronously when the owner process exits; an unfinished
// request's staging directory is removed only if it is still empty.
const liveChildren = new Map<ChildProcess, TreeTerminator>();
let exitHookInstalled = false;

function onOwnerExit(): void {
  for (const [child, terminate] of liveChildren) {
    signalTree(child, "SIGKILL", terminate);
    sweepProcessGroup(child);
  }
}

/**
 * Signal the whole tree through the external helper (POSIX process group;
 * Windows `taskkill /T`). On Windows the owned child is ALSO terminated through
 * its own process handle (TerminateProcess): for the clone that child is the
 * job wrapper, whose exit closes the kill-on-close job and so kills every
 * descendant without depending on `taskkill`. On POSIX the handle is used when
 * the group signal reports a failure.
 */
function signalTree(child: ChildProcess, signal: NodeJS.Signals, terminate: TreeTerminator): void {
  // Once the leader's exit was observed its PID (and POSIX group ID) may be
  // reused by an unrelated process: it is never signalled again.
  if (leaderExited(child)) return;
  let failure: string | undefined;
  try {
    failure = terminate(child, signal);
  } catch {
    failure = "terminate threw";
  }
  if (process.platform === "win32" || failure !== undefined) {
    try {
      child.kill(signal);
    } catch {
      // Already gone, or not signalable: exit tracking continues regardless.
    }
  }
}

function updateExitHook(): void {
  const needed = liveChildren.size > 0;
  if (needed && !exitHookInstalled) {
    process.on("exit", onOwnerExit);
    exitHookInstalled = true;
  } else if (!needed && exitHookInstalled) {
    process.removeListener("exit", onOwnerExit);
    exitHookInstalled = false;
  }
}

/** Test-only view of in-flight bookkeeping. @internal */
export function workspaceCloneLiveChildCount(): number {
  return liveChildren.size;
}

interface RunContext {
  readonly terminate: TreeTerminator;
  readonly gitExecutable: string;
  readonly powershell?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly deadline: number;
  readonly graceMs: number;
  readonly signal: AbortSignal;
  /** Captured-output bound instead of {@link MAX_STDOUT_BYTES}. */
  readonly maxStdoutBytes?: number;
}

type ProcessOutcome =
  | { readonly kind: "exit"; readonly code: number | null; readonly stdout: string }
  | { readonly kind: "timeout" | "cancelled" | "spawn-failed" | "overflow" }
  // A bound invocation whose directories could not be proven: nothing ran,
  // or (POSIX) its `.git` changed while it ran, so its result is discarded.
  | { readonly kind: "refused" };

const MAX_STDOUT_BYTES = 64 * 1024;

function waitClosed(closed: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolveWait) => {
    const timer = setTimeout(() => resolveWait(false), ms);
    void closed.then(() => {
      clearTimeout(timer);
      resolveWait(true);
    });
  });
}

function leaderExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** POSIX: kill whatever is left of the child's own process group. */
function sweepProcessGroup(child: ChildProcess): void {
  if (process.platform === "win32" || child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // ESRCH: the group is already empty.
  }
}

/** Terminate the whole tree: graceful first, then forced, each bounded. */
async function stopTree(child: ChildProcess, closed: Promise<void>, graceMs: number, terminate: TreeTerminator): Promise<void> {
  signalTree(child, "SIGTERM", terminate);
  const closedGracefully = await waitClosed(closed, graceMs);
  if (!closedGracefully) {
    signalTree(child, "SIGKILL", terminate);
    await waitClosed(closed, graceMs);
  }
  // A leader that exited was swept exactly once when its exit was observed;
  // its group ID is never used again.
  if (!leaderExited(child)) sweepProcessGroup(child);
}

/** A line-oriented exchange with a helper over its stdin and stdout. */
interface Interaction {
  readonly input: string;
  readonly onLine: (text: string, reply: (text: string) => void) => void;
}

function runProcess(
  context: RunContext,
  file: string,
  args: readonly string[],
  cwd: string,
  captureStdout: boolean,
  interaction?: Interaction,
  input?: string,
): Promise<ProcessOutcome> {
  if (context.signal.aborted) return Promise.resolve({ kind: "cancelled" });
  const remaining = context.deadline - performance.now();
  if (remaining <= 0) return Promise.resolve({ kind: "timeout" });
  return new Promise<ProcessOutcome>((resolveRun) => {
    let child: ChildProcess;
    try {
      child = spawn(file, [...args], {
        cwd,
        env: context.env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: [interaction === undefined && input === undefined ? "ignore" : "pipe", captureStdout ? "pipe" : "ignore", "ignore"],
      });
    } catch {
      resolveRun({ kind: "spawn-failed" });
      return;
    }
    let settled = false;
    let stopping = false;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let spawnFailed = false;
    let closeObserved = false;
    let exitCode: number | null = null;
    // Exit tracking is independent of settling: the child stays in
    // `liveChildren` (so owner shutdown still kills it) until its own exit is
    // observed, even when the run has already settled without a close.
    let tracked = true;
    const untrack = (): void => {
      if (!tracked) return;
      tracked = false;
      liveChildren.delete(child);
      updateExitHook();
    };
    const closed = new Promise<void>((resolveClosed) => {
      child.once("close", (code: number | null) => {
        closeObserved = true;
        exitCode = code;
        resolveClosed();
      });
      child.on("error", () => {
        // A spawn failure never forks (no pid) and has nothing to wait for.
        if (child.pid === undefined) {
          spawnFailed = true;
          untrack();
          resolveClosed();
        }
      });
    });
    child.once("exit", () => {
      // The leader is gone: members left in its group (POSIX) are never owned
      // work that should outlive this request, and may be what holds our pipe.
      // This is the only sweep after an exit; nothing signals this PID again.
      sweepProcessGroup(child);
      untrack();
    });
    liveChildren.set(child, context.terminate);
    updateExitHook();
    const finish = (outcome: ProcessOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      context.signal.removeEventListener("abort", onAbort);
      if (!closeObserved) {
        // Settling without a close (a descendant outside the tree still holds
        // the pipe, or the child never exited within the bounded waits): release
        // our endpoint and stop the child handle from keeping the owner's event
        // loop alive. Exit tracking above continues until the exit is seen.
        child.stdout?.removeAllListeners("data");
        child.stdout?.destroy();
        child.unref();
      }
      child.stdin?.destroy();
      resolveRun(outcome);
    };
    const stop = (outcome: ProcessOutcome): void => {
      if (stopping || settled) return;
      stopping = true;
      if (leaderExited(child)) {
        // Only a pipe outlives the exited leader (held by something outside
        // its group): release our end without signalling a reusable PID.
        finish(outcome);
        return;
      }
      void stopTree(child, closed, context.graceMs, context.terminate).then(() => finish(outcome));
    };
    const onAbort = (): void => stop({ kind: "cancelled" });
    // The timer is only a wakeup; the close handler rechecks the deadline itself.
    const timer = setTimeout(() => stop({ kind: "timeout" }), Math.max(0, Math.ceil(context.deadline - performance.now())));
    context.signal.addEventListener("abort", onAbort, { once: true });
    let pendingLine = "";
    if (interaction !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.write(interaction.input);
    } else if (input !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (interaction !== undefined) {
        pendingLine += chunk.toString("latin1");
        if (pendingLine.length > (context.maxStdoutBytes ?? MAX_STDOUT_BYTES)) {
          stop({ kind: "overflow" });
          return;
        }
        for (let end = pendingLine.indexOf("\n"); end >= 0; end = pendingLine.indexOf("\n")) {
          const text = pendingLine.slice(0, end);
          pendingLine = pendingLine.slice(end + 1);
          interaction.onLine(text, (reply) => {
            if (!settled && !stopping) child.stdin?.write(reply);
          });
        }
        return;
      }
      bytes += chunk.length;
      if (bytes > (context.maxStdoutBytes ?? MAX_STDOUT_BYTES)) {
        stop({ kind: "overflow" });
        return;
      }
      chunks.push(chunk);
    });
    void closed.then(() => {
      if (stopping) return;
      if (spawnFailed) {
        finish({ kind: "spawn-failed" });
        return;
      }
      // An abort that raced the exit still wins: the caller asked to stop, and
      // the result must not depend on that race.
      if (context.signal.aborted) {
        finish({ kind: "cancelled" });
        return;
      }
      // An exit observed at or after the deadline is a timeout, whatever its
      // code: the budget is a promise to the caller, not a timer race.
      if (performance.now() >= context.deadline) {
        finish({ kind: "timeout" });
        return;
      }
      finish({ kind: "exit", code: exitCode, stdout: Buffer.concat(chunks).toString("utf8") });
    });
    if (context.signal.aborted) onAbort();
  });
}

/**
 * Every Git invocation (policy probe, clone, verification). On Windows each
 * runs inside its own wrapper-held kill-on-close job, so descendants die with
 * the wrapper; the wrapper itself starts in Git's own directory, and Git in
 * `cwd`.
 */
function runGit(context: RunContext, cwd: string, args: readonly string[], capture = true,
  pins: readonly WindowsPin[] = []): Promise<ProcessOutcome> {
  if (context.powershell !== undefined) {
    const job = windowsJobInvocation(context.gitExecutable, args, cwd, capture, pins);
    if (job === undefined) return Promise.resolve({ kind: "spawn-failed" });
    return runProcess(context, context.powershell, job.args, dirname(context.gitExecutable), capture, undefined, job.input);
  }
  return runProcess(context, context.gitExecutable, args, cwd, capture);
}

/** Launcher exit code: the staging directory could not be proven. */
const LAUNCH_REFUSED = 125;

/**
 * POSIX verification: the checkout root's change and modification times as
 * observed once per verification pass, then aged past a full filesystem
 * timestamp tick ({@link POSIX_NAMESPACE_FENCE_MS}) before any command runs.
 * Any later change to the root's entries therefore carries a later
 * timestamp, even where timestamps are coarse.
 */
interface NamespaceStamp {
  readonly ctimeNs: string;
  readonly mtimeNs: string;
}

function sameNamespace(stats: BigIntStats, stamp: NamespaceStamp | undefined): boolean {
  return stamp !== undefined && String(stats.ctimeNs) === stamp.ctimeNs && String(stats.mtimeNs) === stamp.mtimeNs;
}

/** Wait past a complete local filesystem tick, including two-second timestamps. */
const POSIX_NAMESPACE_FENCE_MS = 2_100;

interface LaunchRequest {
  readonly v: 1;
  readonly cwd: string;
  readonly cwdId: WireIdentity;
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Verification only: the working directory's `.git` must be exactly this real directory. */
  readonly gitId?: WireIdentity;
  /** Verification only: the root's aged namespace snapshot, required before and after Git. */
  readonly namespace?: NamespaceStamp;
}

/**
 * A Git invocation that writes into staging (the policy probe's `init` and
 * `config`, and the clone), bound to the staging directory OBJECT rather than
 * its name. `build` receives the directory to name; `withGitDir` names the
 * staging directory's own `.git` explicitly (`GIT_DIR`, never discovery). POSIX: a minimal launcher
 * process (this module's {@link runWorkspaceCloneGitLauncher}, no inherited
 * Node options) changes into the staging path, proves with `stat(".")` that
 * it is this request's staging directory, and only then starts Git with no
 * working-directory change, so Git inherits that proven directory object and
 * is given only `.`: replacing or renaming the staging name afterwards can
 * never redirect what Git writes, and a replacement before the proof refuses
 * the step (`destination`) before Git starts. The launcher and Git share the
 * launcher's process group, so termination and sweeping are unchanged.
 * Windows: Git runs from its own directory, as before, with the staging path;
 * the job wrapper first pins every component of that path (no delete
 * sharing, held until it exits after Git) and proves staging's identity, so
 * the path cannot be renamed, replaced, or redirected while Git runs, and a
 * replacement before the pin refuses the step (`destination`).
 */
async function runStagedGit(
  context: RunContext,
  staging: Staging,
  build: (target: string) => readonly string[],
  capture = true,
  withGitDir = false,
): Promise<ProcessOutcome | CloneFailureReason> {
  if (context.powershell !== undefined || process.platform === "win32") {
    const gitDirEnv = withGitDir ? { ...context.env, GIT_DIR: join(staging.path, ".git") } : context.env;
    const pin: WindowsPin = { path: staging.path, dev: String(staging.identity.dev), ino: String(staging.identity.ino) };
    const outcome = await runGit({ ...context, env: gitDirEnv }, dirname(context.gitExecutable), build(staging.path), capture, [pin]);
    return outcome.kind === "exit" && outcome.code === LAUNCH_REFUSED ? "destination" : outcome;
  }
  // Relative to the proven working directory: the staging directory's own `.git`.
  const outcome = await launchBound(context, staging, build("."), capture, withGitDir ? { GIT_DIR: ".git" } : {});
  return outcome.kind === "refused" ? "destination" : outcome;
}

/** POSIX: run Git through the launcher bound to `root` (and, for verification, its `.git`). */
async function launchBound(
  context: RunContext,
  root: { readonly path: string; readonly identity: Identity },
  args: readonly string[],
  capture: boolean,
  extraEnv: Readonly<Record<string, string>>,
  gitId?: Identity,
  namespace?: NamespaceStamp,
): Promise<ProcessOutcome> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(context.env)) if (value !== undefined) env[name] = value;
  Object.assign(env, extraEnv);
  const request: LaunchRequest = {
    v: 1,
    cwd: root.path,
    cwdId: toWire(root.identity),
    file: context.gitExecutable,
    args: [...args],
    env,
    ...(gitId === undefined ? {} : { gitId: toWire(gitId) }),
    ...(namespace === undefined ? {} : { namespace }),
  };
  const entry = `require(${JSON.stringify(__filename)}).runWorkspaceCloneGitLauncher()`;
  const outcome = await runProcess({ ...context, env: publisherEnvironment() }, process.execPath, ["-e", entry],
    dirname(process.execPath), capture, undefined, `${JSON.stringify(request)}\n`);
  return outcome.kind === "exit" && outcome.code === LAUNCH_REFUSED ? { kind: "refused" } : outcome;
}

/**
 * A verification command bound to the checkout's root and its `.git`
 * directory: Git is told exactly that repository (`GIT_DIR`, no discovery)
 * and, except for `checkConfiguredWorkTree` (the top-level probe, which must
 * report the work tree Git itself would use, `core.worktree` included), that
 * work tree (`GIT_WORK_TREE`). POSIX cannot hold `.git` open by identity, so
 * substitution is DETECTED: the launcher changes into the root, proves its
 * identity, that it still carries `namespace` (the pass's aged snapshot of
 * the root's change and modification times, see {@link verifyCheckout}), and
 * that its `.git` is the expected real directory, runs Git with `.git`
 * relative to that proven directory, and after Git exits requires the same
 * snapshot and the same `.git` again; otherwise the result is discarded. Windows: the wrapper pins
 * every component of the root and of its `.git` (no delete sharing, held
 * until it exits after Git) and proves both identities first. An unproven
 * binding is `refused`.
 */
async function runBoundGit(
  context: RunContext,
  root: { readonly path: string; readonly identity: Identity },
  gitId: Identity,
  args: readonly string[],
  checkConfiguredWorkTree = false,
  namespace?: NamespaceStamp,
): Promise<ProcessOutcome> {
  if (context.powershell !== undefined || process.platform === "win32") {
    const gitPath = join(root.path, ".git");
    const env = { ...context.env, GIT_DIR: gitPath, ...(checkConfiguredWorkTree ? {} : { GIT_WORK_TREE: root.path }) };
    const pins: WindowsPin[] = [
      { path: root.path, dev: String(root.identity.dev), ino: String(root.identity.ino) },
      { path: gitPath, dev: String(gitId.dev), ino: String(gitId.ino) },
    ];
    const outcome = await runGit({ ...context, env }, root.path, args, true, pins);
    return outcome.kind === "exit" && outcome.code === LAUNCH_REFUSED ? { kind: "refused" } : outcome;
  }
  return launchBound(context, root, args, true, {
    GIT_DIR: ".git", ...(checkConfiguredWorkTree ? {} : { GIT_WORK_TREE: "." }),
  }, gitId, namespace);
}

/**
 * Launcher-process entry point (never called in the owner process): reads one
 * JSON request on stdin, binds its working directory to the proven directory,
 * and runs Git there with Git's own exit status. Git inherits stdout (the
 * caller's capture) and never stdin. @internal
 */
export function runWorkspaceCloneGitLauncher(): void {
  let request: LaunchRequest;
  try {
    request = JSON.parse(readRequestLine() ?? "") as LaunchRequest;
    if (request.v !== 1 || typeof request.cwd !== "string" || typeof request.file !== "string"
      || !Array.isArray(request.args) || !request.args.every((arg) => typeof arg === "string")
      || typeof request.env !== "object" || request.env === null) {
      refusePublish();
    }
    process.chdir(request.cwd);
    const rootBefore = statSync(".", { bigint: true });
    if (!sameIdentity(identityOf(rootBefore), fromWire(request.cwdId))) refusePublish();
    if (request.gitId !== undefined && (!sameNamespace(rootBefore, request.namespace)
      || !boundGitDirectory(request.gitId))) {
      refusePublish();
    }
  } catch {
    process.exit(LAUNCH_REFUSED);
  }
  // No `cwd` option: the child inherits the proven working directory object.
  const child = spawn(request.file, [...request.args], { env: { ...request.env }, shell: false, stdio: ["ignore", "inherit", "ignore"] });
  child.once("error", () => process.exit(127));
  // A verification result counts only if the root still carries exactly the
  // aged namespace snapshot after Git exits, as it did before Git started:
  // the snapshot is older than a full timestamp tick, so any rename,
  // replacement, or swap-back of `.git` (or any other root entry) while Git
  // ran would carry a later timestamp. `.git` must also be the same directory.
  child.once("exit", (code) => {
    if (request.gitId !== undefined) {
      try {
        const after = statSync(".", { bigint: true });
        if (!sameNamespace(after, request.namespace) || !boundGitDirectory(request.gitId)) {
          process.exit(LAUNCH_REFUSED);
        }
      } catch {
        process.exit(LAUNCH_REFUSED);
      }
    }
    process.exit(code ?? 255);
  });
}

/** Launcher: the proven working directory's `.git` is exactly this real directory. */
function boundGitDirectory(expected: WireIdentity): boolean {
  try {
    const stats = lstatSync(".git", { bigint: true });
    return stats.isDirectory() && !stats.isSymbolicLink() && sameIdentity(identityOf(stats), fromWire(expected));
  } catch {
    return false;
  }
}

function outcomeFailure(outcome: ProcessOutcome): CloneFailureReason | undefined {
  switch (outcome.kind) {
    case "timeout":
      return "timeout";
    case "cancelled":
      return "cancelled";
    case "exit":
      return undefined;
    case "refused":
      return "destination";
    default:
      return "git";
  }
}

/** Strip exactly one trailing line terminator Git appends; nothing else. */
function line(stdout: string): string {
  return stdout.replace(/\r?\n$/u, "");
}

function pathHasIdentity(path: string, expected: Identity): boolean {
  if (path.length === 0) return false;
  try {
    return sameIdentity(identityOf(statSync(path, { bigint: true })), expected);
  } catch {
    return false;
  }
}

// Carry the metadata observed before final Git verification through the
// manager's last synchronous launch check. A directory identity alone does
// not detect removal, substitution or in-place changes to its files.
function checkoutMetadata(path: string, verified: VerifiedCheckout): string | undefined {
  const stamps: string[] = [];
  const names = ["HEAD", "index", "config", "packed-refs"];
  // A reftable update publishes a new table list without touching HEAD.
  const tables = lstatOrUndefined(join(path, ".git", "reftable"));
  if (tables !== undefined) {
    if (!tables.isDirectory() || tables.isSymbolicLink()) return undefined;
    names.push("reftable/tables.list");
  }
  // A symbolic HEAD can stay byte-identical when its loose branch disappears.
  // Only use a repository-relative ref name, never an arbitrary Git path.
  const ref = verified.headRef;
  if (ref !== undefined) {
    if (!ref.startsWith("refs/") || /[:\\\0]/u.test(ref)
      || ref.split("/").some(part => part === "" || part === "." || part === "..")) return undefined;
    names.push(ref);
  }
  for (const name of names) {
    try {
      const file = lstatSync(join(path, ".git", name), { bigint: true });
      if (!file.isFile() || file.isSymbolicLink()) return undefined;
      stamps.push([file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join(":"));
    } catch (error) {
      // Unborn branches may lack an index. Packed refs need no loose file,
      // and reftable repositories can have a sentinel file at refs/heads.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && !(name === ref && code === "ENOTDIR")) return undefined;
      if (name !== ref && name !== "packed-refs" && !(name === "index" && verified.headCommit === undefined)) return undefined;
      stamps.push("absent");
    }
  }
  return stamps.join("/");
}

interface VerifiedCheckout {
  readonly git: Identity;
  readonly headRef: string | undefined;
  readonly headCommit: string | undefined;
}

/**
 * Verify the checkout rooted at `staging.path` (the staging directory, and
 * again the published destination); its `.git` identity and HEAD state on
 * success. `expectedGit` pins the `.git` directory that must be found.
 */
async function verifyCheckout(
  context: RunContext,
  staging: Staging,
  branch: string | undefined,
  hooks: PublishHooks,
  expectedGit?: Identity,
): Promise<CloneFailureReason | VerifiedCheckout> {
  const { path, identity } = staging;

  // The Git directory must be the checkout's own real `.git` directory: a
  // gitfile or link would place repository state elsewhere.
  const gitDirIdentity = isRealDirectory(join(path, ".git"), expectedGit);
  if (gitDirIdentity === undefined) return "checkout";
  // Every command is bound to exactly this root and `.git` ({@link runBoundGit}).
  // POSIX: one namespace snapshot of the root per pass, aged past a full
  // timestamp tick (cancellable, within the deadline) before the first
  // command, then required before and after every command.
  let namespace: NamespaceStamp | undefined;
  const run = async (args: readonly string[], checkConfiguredWorkTree = false): Promise<ProcessOutcome> => {
    hooks.onStep?.("verify-command");
    if (process.platform !== "win32" && namespace === undefined) {
      const root = lstatOrUndefined(path);
      if (root === undefined || root.isSymbolicLink() || !root.isDirectory() || !sameIdentity(identityOf(root), identity)) {
        return { kind: "refused" };
      }
      namespace = { ctimeNs: String(root.ctimeNs), mtimeNs: String(root.mtimeNs) };
      const notBefore = performance.now() + POSIX_NAMESPACE_FENCE_MS;
      try {
        for (let now = performance.now(); now < notBefore; now = performance.now()) {
          if (now >= context.deadline) return { kind: "timeout" };
          await delay(Math.ceil(Math.min(notBefore, context.deadline) - now), undefined, { signal: context.signal });
        }
      } catch {
        return { kind: context.signal.aborted ? "cancelled" : "spawn-failed" };
      }
    }
    return runBoundGit(context, staging, gitDirIdentity, args, checkConfiguredWorkTree, namespace);
  };

  // The work tree Git itself would use (a `core.worktree` elsewhere fails).
  const top = await run(["rev-parse", "--show-toplevel"], true);
  const topFailure = outcomeFailure(top);
  if (topFailure !== undefined) return topFailure;
  if (top.kind !== "exit" || top.code !== 0 || !pathHasIdentity(line(top.stdout), identity)) return "checkout";

  const gitDir = await run(["rev-parse", "--absolute-git-dir"]);
  const gitDirFailure = outcomeFailure(gitDir);
  if (gitDirFailure !== undefined) return gitDirFailure;
  if (gitDir.kind !== "exit" || gitDir.code !== 0 || !pathHasIdentity(line(gitDir.stdout), gitDirIdentity)) {
    return "checkout";
  }

  const symbolic = await run(["symbolic-ref", "-q", "HEAD"]);
  const symbolicFailure = outcomeFailure(symbolic);
  if (symbolicFailure !== undefined) return symbolicFailure;
  if (symbolic.kind !== "exit" || (symbolic.code !== 0 && symbolic.code !== 1)) return "checkout";
  const headRef = symbolic.code === 0 ? line(symbolic.stdout) : undefined;

  const head = await run(["rev-parse", "-q", "--verify", "HEAD^{commit}"]);
  const headFailure = outcomeFailure(head);
  if (headFailure !== undefined) return headFailure;
  if (head.kind !== "exit" || (head.code !== 0 && head.code !== 1)) return "checkout";
  const headCommit = head.code === 0 ? line(head.stdout) : undefined;
  const verified: VerifiedCheckout = { git: gitDirIdentity, headRef, headCommit };

  if (headCommit !== undefined) {
    // A committed checkout needs an index Git can read that still records
    // exactly the checked-out commit's tree (the working tree itself is not
    // required to be clean: filters and attributes may legitimately differ).
    const index = await run(["diff-index", "--cached", "--quiet", "HEAD", "--"]);
    const indexFailure = outcomeFailure(index);
    if (indexFailure !== undefined) return indexFailure;
    if (index.kind !== "exit" || index.code !== 0) return "checkout";
    // An existing path is not enough: a directory can occupy a tracked file's
    // name. Reject deletions and type changes, not ordinary content changes.
    const mismatched = await run(["-c", "core.fsmonitor=false", "diff-files", "--no-ext-diff",
      "--name-only", "--diff-filter=DT", "-z", "--"]);
    const mismatchFailure = outcomeFailure(mismatched);
    if (mismatchFailure !== undefined) return mismatchFailure;
    if (mismatched.kind !== "exit" || mismatched.code !== 0 || mismatched.stdout.length !== 0) return "checkout";
  }

  if (headCommit === undefined) {
    // Unborn HEAD: only a genuinely empty repository qualifies — a symbolic
    // HEAD, no requested name (Git refuses one for an empty remote), no refs
    // at all (a nonempty remote whose HEAD dangles still leaves its fetched
    // branches and tags), and nothing but `.git` in the working tree.
    if (headRef === undefined || branch !== undefined) return "checkout";
    const refs = await run(["for-each-ref", "--count=1", "--format=%(refname)"]);
    const refsFailure = outcomeFailure(refs);
    if (refsFailure !== undefined) return refsFailure;
    if (refs.kind !== "exit" || refs.code !== 0 || refs.stdout.length !== 0) return "checkout";
    // Through the bound work tree: every index entry and every untracked
    // entry, with no exclude rules applied (ignored names count), each
    // untracked directory (empty ones included) as one entry. Only `.git`
    // itself is never listed.
    const others = await run(["-c", "core.untrackedCache=false", "ls-files", "-z", "--cached", "--others", "--directory"]);
    const othersFailure = outcomeFailure(others);
    if (othersFailure !== undefined) return othersFailure;
    return others.kind === "exit" && others.code === 0 && others.stdout.length === 0 ? verified : "checkout";
  }
  if (branch === undefined || headRef === `refs/heads/${branch}`) return verified;
  if (headRef !== undefined) return "checkout";
  // Detached: the requested name must be a tag whose commit is HEAD.
  const tag = await run(["rev-parse", "-q", "--verify", `refs/tags/${branch}^{commit}`]);
  const tagFailure = outcomeFailure(tag);
  if (tagFailure !== undefined) return tagFailure;
  if (tag.kind !== "exit" || tag.code !== 0 || line(tag.stdout) !== headCommit) return "checkout";
  return verified;
}

/**
 * The owner's effective rule for each admitted transport, as Git itself would
 * apply it to this clone: `protocol.<name>.allow`, else `protocol.allow`, else
 * Git's default for these known-safe transports (`always`); `user` admits only
 * when Git treats the request as user-initiated. A value Git would reject is
 * a failure, never an allowance.
 */
export function allowedCloneProtocols(
  explicit: string | undefined,
  policy: ReadonlyMap<string, string | null>,
  fromUser: boolean,
): string[] | undefined {
  if (explicit !== undefined) {
    const allowed = new Set(explicit.split(":"));
    return CLONE_PROTOCOLS.filter((name) => allowed.has(name));
  }
  const admitted: string[] = [];
  for (const name of CLONE_PROTOCOLS) {
    const key = `protocol.${name}.allow`;
    const value = policy.has(key) ? policy.get(key) : policy.has("protocol.allow") ? policy.get("protocol.allow") : "always";
    if (value === null || value === undefined) return undefined;
    const rule = value.toLowerCase();
    if (rule !== "always" && rule !== "never" && rule !== "user") return undefined;
    if (rule === "always" || (rule === "user" && fromUser)) admitted.push(name);
  }
  return admitted;
}

/** Parse `git config -z --get-regexp` records; the last value of a key wins. */
function parseConfigListing(stdout: string): Map<string, string | null> {
  const entries = new Map<string, string | null>();
  for (const record of stdout.split("\0")) {
    if (record.length === 0) continue;
    const newline = record.indexOf("\n");
    if (newline < 0) entries.set(record, null);
    else entries.set(record.slice(0, newline), record.slice(newline + 1));
  }
  return entries;
}

interface ClonePolicy {
  readonly entries: Map<string, string | null>;
  readonly fromUser: boolean;
}

/**
 * Read the owner's protocol policy in the clone's own context: a policy-only
 * repository is initialized at the EXACT staging directory (so the owner's
 * template config, `includeIf gitdir:` conditions, and system/global/command
 * config apply exactly as for the clone), the requested URL is registered as
 * `remote.origin.url` (for `includeIf hasconfig:remote.*.url:`), and Git
 * itself lists the effective `protocol.*` configuration. The writing steps are
 * bound to the staging directory object ({@link runStagedGit}). Only after the
 * whole probe succeeded is its own metadata retired ({@link retireProbe});
 * any failure, timeout, or cancellation keeps it in staging, which is then
 * retained. Any failure fails closed and never allows a clone.
 */
async function inspectClonePolicyAtStaging(
  context: RunContext,
  staging: Staging,
  prepared: PreparedDestination,
  url: string,
  hooks: PublishHooks,
): Promise<ClonePolicy | CloneFailureReason> {
  const run = async (build: (target: string) => readonly string[], withGitDir = false): Promise<ProcessOutcome | CloneFailureReason> => {
    const outcome = await runStagedGit(context, staging, build, true, withGitDir);
    return typeof outcome === "string" ? outcome : outcomeFailure(outcome) ?? outcome;
  };
  hooks.onStep?.("probe-start");
  const init = await run((target) => ["init", "-q", "--", target]);
  if (typeof init === "string") return init;
  if (init.kind !== "exit" || init.code !== 0) return "git";
  const probeIdentity = isRealDirectory(join(staging.path, ".git"));
  if (probeIdentity === undefined || isRealDirectory(staging.path, staging.identity) === undefined) return "destination";
  const remote = await run(() => ["config", "--local", "remote.origin.url", url], true);
  if (typeof remote === "string") return remote;
  if (remote.kind !== "exit" || remote.code !== 0) return "git";
  const listing = await run(() => ["config", "--includes", "-z", "--get-regexp", "^protocol[.]"], true);
  if (typeof listing === "string") return listing;
  if (listing.kind !== "exit" || (listing.code !== 0 && listing.code !== 1)) return "git";
  const entries = listing.code === 0 ? parseConfigListing(listing.stdout) : new Map<string, string | null>();
  let fromUser = true;
  const fromUserValue = envValue(context.env, "GIT_PROTOCOL_FROM_USER", process.platform);
  if (fromUserValue !== undefined) {
    // Git's own boolean parsing; a value Git rejects fails closed.
    const parsed = await runGit(context, dirname(context.gitExecutable),
      ["-c", `pi.fromuser=${fromUserValue}`, "config", "--type=bool", "--get", "pi.fromuser"]);
    const parsedFailure = outcomeFailure(parsed);
    if (parsedFailure !== undefined) return parsedFailure;
    if (parsed.kind !== "exit" || parsed.code !== 0) return "git";
    fromUser = line(parsed.stdout) === "true";
  }
  const retired = await retireProbe(context, staging, prepared, probeIdentity, hooks);
  return retired ?? { entries, fromUser };
}

/**
 * Remove the successful probe's own `.git` from staging through the bound
 * helper process (see Publication below): it proves the canonical parent,
 * then staging, requires staging to hold exactly that identity-matched,
 * owner-owned `.git`, and removes it bottom-up, every entry by its single name
 * in its own proven directory (links are removed, never followed; a hard link
 * only loses this name), each entry owned by the owner (POSIX) and each
 * directory re-proven before its `rmdir`. Anything unexpected stops the
 * removal: what is left stays in staging, which is retained, and the clone
 * is refused.
 */
async function retireProbe(
  context: RunContext,
  staging: Staging,
  prepared: PreparedDestination,
  probeIdentity: Identity,
  hooks: PublishHooks,
): Promise<CloneFailureReason | undefined> {
  const response = await runHelper(context, {
    v: 1,
    op: "retire-probe",
    parent: prepared.parent,
    parentId: toWire(prepared.parentIdentity),
    staging: basename(staging.path),
    stagingId: toWire(staging.identity),
    probeId: toWire(probeIdentity),
    steps: hooks.onStep !== undefined,
  }, hooks);
  if (typeof response === "string") return response;
  return response.ok && "retired" in response ? undefined : "destination";
}

interface PublishHooks {
  readonly onStep?: (step: PublishStep) => void;
  readonly failEntry?: string;
}

// ── Publication ──────────────────────────────────────────────────────────────
//
// Node has no directory-relative (`*at`) file operations, so publication runs
// in a short-lived helper Node process (this module, `runWorkspaceClonePublisher`)
// whose working directory is the binding: before every mutation the helper
// changes into the directory it means (by path), proves with `stat(".")` that
// it is the very directory recorded earlier (same device and inode), and then
// mutates only single names relative to that working directory. A working
// directory is a reference to the directory object itself: renaming it or any
// ancestor, or putting a link or junction where it was, cannot redirect a
// mutation made after the proof, and a redirected change of directory is
// detected by the proof before anything is written or removed. A name that a
// path string cannot express (POSIX bytes that are not UTF-8) is opened from
// its nearest bound ancestor, identity-checked through the descriptor, and
// entered through the descriptor's alias (`/proc/self/fd/<n>`, `/dev/fd/<n>`),
// then proven again; where that alias cannot be entered, publication refuses.
// Every mutation names a single entry of the proven working directory.

type PublishName = string | Buffer;

interface WireIdentity {
  readonly dev: string;
  readonly ino: string;
}

interface PublishRequest {
  readonly v: 1;
  readonly parent: string;
  readonly parentId: WireIdentity;
  readonly staging: string;
  readonly stagingId: WireIdentity;
  readonly destination: string;
  readonly destinationId: WireIdentity | null;
  readonly verifiedGit: WireIdentity;
  readonly steps: boolean;
  readonly failEntry: string | null;
  /** Windows: the natively created destination (root) and directory tree. */
  readonly skeleton: SkeletonNode | null;
}

interface RetireRequest {
  readonly v: 1;
  readonly op: "retire-probe";
  readonly parent: string;
  readonly parentId: WireIdentity;
  readonly staging: string;
  readonly stagingId: WireIdentity;
  readonly probeId: WireIdentity;
  readonly steps: boolean;
}

interface CreateStagingRequest {
  readonly v: 1;
  readonly op: "create-staging";
  readonly parent: string;
  readonly parentId: WireIdentity;
  readonly steps: boolean;
}

/** A directory identity in the Windows native helper's units. @internal */
export interface NativeIdentity {
  readonly ino: string;
  readonly volume: string;
  readonly wideVolume: string;
}

/** Windows: directories created natively (with receipts) before publication, by name. @internal */
export interface SkeletonNode {
  readonly id: NativeIdentity;
  readonly children: Readonly<Record<string, SkeletonNode>>;
}

type HelperRequest = PublishRequest | RetireRequest | CreateStagingRequest;

type PublishResponse =
  | { readonly ok: true; readonly root: WireIdentity; readonly git: WireIdentity }
  | { readonly ok: false };

type HelperResponse =
  | PublishResponse
  | { readonly ok: true; readonly retired: true }
  | { readonly ok: true; readonly staging: string; readonly id: WireIdentity };

const PUBLISH_STEPS: ReadonlySet<string> = new Set<PublishStep>(["staging-created", "probe-bound", "before-reserve", "reserving",
  "destination-created", "reserved", "copy-source-opened", "target-bound", "directory-created", "before-git"]);

/**
 * POSIX: change the mode of a directory this call just created, through a
 * no-follow descriptor whose identity is proven first; a link or another
 * directory now standing at `path` is refused (throws), never re-permissioned.
 */
function chmodCreatedDirectory(path: PublishName, expected: Identity, mode: number, keepSetgid = false): void {
  const descriptor = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isDirectory() || !sameIdentity(identityOf(opened), expected)) throw new PublishRefused("changed");
    const current = Number(opened.mode & 0o7777n);
    // A set-group-ID bit inherited from the parent is kept where asked.
    const target = keepSetgid ? mode | (current & 0o2000) : mode;
    if (current !== target) fchmodSync(descriptor, target);
  } finally {
    closeSync(descriptor);
  }
}

/** Coarse kernel timestamps may trail the wall clock read before `mkdir`. */
const BIRTH_TIME_TOLERANCE_MS = 50;

/**
 * The birth-time part of a creation receipt: accept an unrecorded birth time
 * or one at or above the original bound. For HFS+ whole-second truncation,
 * accept the start of the bound's own whole-second tick only if both
 * timestamps of the proven working directory, sampled right after this
 * `mkdir`, corroborate exactly that tick. Nothing else is relaxed. @internal
 */
export function bornNoEarlierThan(
  birthtimeNs: bigint,
  notBornBeforeNs: bigint,
  parentAfterMkdir: { readonly mtimeNs: bigint; readonly ctimeNs: bigint },
): boolean {
  if (birthtimeNs <= 0n || birthtimeNs >= notBornBeforeNs) return true;
  const second = 1_000_000_000n;
  const tick = notBornBeforeNs - (notBornBeforeNs % second);
  return birthtimeNs === tick && parentAfterMkdir.mtimeNs === tick && parentAfterMkdir.ctimeNs === tick;
}

/** Identities of every entry of the proven working directory (a creation's exclusions). */
function entryIdentities(names: readonly PublishName[]): Identity[] {
  const identities: Identity[] = [];
  for (const name of names) {
    try {
      identities.push(identityOf(lstatSync(name, { bigint: true })));
    } catch {
      // Gone: it can no longer stand at a new name either.
    }
  }
  return identities;
}

/**
 * POSIX helper: create `name` (mode 0700) as a single name of the proven
 * working directory and return its creation receipt. Node cannot create a
 * directory and obtain its descriptor in one call, so the entry found at
 * `name` afterwards (opened without following a link) is accepted only if it
 * cannot be anything but the directory just created:
 * - owned by the owner, with no group or other permission bits, and empty;
 * - not any entry that was in this directory just before `mkdir`
 *   (`excluded`). Another user cannot supply a substitute from elsewhere:
 *   moving a directory into a different parent requires write permission on
 *   that directory itself, which an owner-owned private directory never
 *   grants, so any substitute other than a same-user process's own
 *   directory (outside the security model's boundary) was already an entry
 *   here;
 * - where the filesystem records birth time, born no earlier than this
 *   `mkdir`, with only the corroborated same-tick exception in
 *   {@link bornNoEarlierThan} (a rename keeps birth time), so even a
 *   pre-existing private empty directory moved in by the owner is refused.
 * Anything else is refused (throws) and left alone. `afterCreate` runs
 * before the created name is first observed (test interposition).
 */
function createDirectoryWithReceipt(name: PublishName, excluded: readonly Identity[], afterCreate: () => void): Identity {
  const euid = process.geteuid?.();
  if (euid === undefined) refusePublish();
  const notBornBefore = BigInt(Date.now() - BIRTH_TIME_TOLERANCE_MS) * 1_000_000n;
  mkdirSync(name, { mode: 0o700 });
  const parentAfterMkdir = statSync(".", { bigint: true });
  afterCreate();
  const descriptor = openSync(name, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
  let identity: Identity;
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isDirectory() || opened.uid !== BigInt(euid) || (opened.mode & 0o077n) !== 0n) refusePublish();
    if (!bornNoEarlierThan(opened.birthtimeNs, notBornBefore, parentAfterMkdir)) refusePublish();
    identity = identityOf(opened);
  } finally {
    closeSync(descriptor);
  }
  if (excluded.some((entry) => sameIdentity(entry, identity))) refusePublish();
  if (readdirSync(name).length !== 0) refusePublish();
  const again = lstatSync(name, { bigint: true });
  if (again.isSymbolicLink() || !again.isDirectory() || !sameIdentity(identityOf(again), identity)) refusePublish();
  return identity;
}

function matchesNative(stats: BigIntStats, native: NativeIdentity): boolean {
  return stats.ino > 0n && native.ino === String(stats.ino)
    && (native.volume === String(stats.dev) || native.wideVolume === String(stats.dev));
}

function toWire(identity: Identity): WireIdentity {
  return { dev: String(identity.dev), ino: String(identity.ino) };
}

function fromWire(wire: WireIdentity): Identity {
  return { dev: BigInt(wire.dev), ino: BigInt(wire.ino) };
}

class PublishRefused extends Error {}

function refusePublish(): never {
  throw new PublishRefused("refused");
}

function pauseBriefly(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}

function readHelperLine(): string | undefined {
  const bytes: number[] = [];
  const one = Buffer.alloc(1);
  for (;;) {
    let read: number;
    try {
      read = readSync(0, one, 0, 1, null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") {
        pauseBriefly();
        continue;
      }
      if (code === "EOF") return undefined;
      throw error;
    }
    if (read === 0) return undefined;
    if (one[0] === 0x0a) return Buffer.from(bytes).toString("utf8");
    bytes.push(one[0]);
    if (bytes.length > MAX_STDOUT_BYTES) refusePublish();
  }
}

/** Bound of a helper's one request line (a Windows skeleton can be large). */
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

/**
 * The helper's first stdin line, read in chunks: nothing else is written to
 * its stdin until it answers, so any byte after the newline is a refusal.
 */
function readRequestLine(): string | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunk = Buffer.alloc(64 * 1024);
  for (;;) {
    let read: number;
    try {
      read = readSync(0, chunk, 0, chunk.length, null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") {
        pauseBriefly();
        continue;
      }
      if (code === "EOF") return undefined;
      throw error;
    }
    if (read === 0) return undefined;
    const end = chunk.subarray(0, read).indexOf(0x0a);
    if (end >= 0 && end !== read - 1) refusePublish();
    chunks.push(Buffer.from(chunk.subarray(0, end >= 0 ? end : read)));
    total += read;
    if (total > MAX_REQUEST_BYTES) refusePublish();
    if (end >= 0) return Buffer.concat(chunks).toString("utf8");
  }
}

function writeHelper(text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += writeSync(1, bytes, offset);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      pauseBriefly();
    }
  }
}

function joinPublishNames(parts: readonly PublishName[], separator: string): PublishName {
  if (parts.length === 0) return ".";
  if (parts.every((part) => typeof part === "string")) return parts.join(separator);
  const buffers: Buffer[] = [];
  parts.forEach((part, index) => {
    if (index > 0) buffers.push(Buffer.from(separator));
    buffers.push(typeof part === "string" ? Buffer.from(part, "utf8") : part);
  });
  return Buffer.concat(buffers);
}

function publishNameKey(name: PublishName): string {
  return typeof name === "string" ? `s:${name}` : `b:${name.toString("hex")}`;
}

function isPublishName(name: PublishName, text: string): boolean {
  return typeof name === "string" ? name === text : name.equals(Buffer.from(text, "utf8"));
}

/** The name as a path string, only when the string round-trips to the exact bytes. */
function utf8PublishName(name: PublishName): string | undefined {
  if (typeof name === "string") return name;
  const text = name.toString("utf8");
  return Buffer.from(text, "utf8").equals(name) ? text : undefined;
}

interface BoundDirectory {
  /** Absolute path changed into, then proven by identity. */
  readonly anchor: string;
  readonly anchorId: Identity;
  /** Names below the anchor that a path string cannot express (POSIX bytes). */
  readonly rel: readonly PublishName[];
  readonly id: Identity;
}

interface PlacedEntry {
  readonly id: Identity;
  readonly children?: Map<string, PlacedEntry>;
}

/**
 * Helper-process entry point (never called in the owner process): reads one
 * JSON request on stdin, publishes with bound working directories, and writes
 * one `R <json>` result line. With `steps`, every named step is announced as
 * `S <step>` and waits for an `A` acknowledgement (test interposition only).
 * @internal
 */
export function runWorkspaceClonePublisher(): void {
  let response: HelperResponse = { ok: false };
  try {
    const request = JSON.parse(readRequestLine() ?? "") as HelperRequest;
    if (request.v !== 1 || typeof request.parent !== "string") refusePublish();
    if (!("op" in request)) {
      if (typeof request.staging !== "string" || typeof request.destination !== "string") refusePublish();
      response = publishBound(request);
    } else if (request.op === "retire-probe") {
      if (typeof request.staging !== "string") refusePublish();
      response = retireBound(request);
    } else if (request.op === "create-staging") {
      response = createStagingBound(request);
    } else {
      refusePublish();
    }
  } catch {
    response = { ok: false };
  }
  writeHelper(`R ${JSON.stringify(response)}\n`);
}

function isDirectoryStats(stats: BigIntStats): boolean {
  return !stats.isSymbolicLink() && stats.isDirectory();
}

/** The helper's bound-working-directory primitives (see above). */
interface Binder {
  readonly step: (name: PublishStep) => void;
  readonly statEntry: (path: PublishName) => BigIntStats;
  readonly enter: (directory: BoundDirectory) => void;
  readonly child: (directory: BoundDirectory, name: PublishName, id: Identity) => BoundDirectory;
  readonly list: (directory: BoundDirectory) => PublishName[];
}

function createBinder(steps: boolean): Binder {
  const windows = process.platform === "win32";
  const separator = windows ? "\\" : "/";
  const listOptions = windows ? undefined : { encoding: "buffer" as const };
  const step = (name: PublishStep): void => {
    if (!steps) return;
    writeHelper(`S ${name}\n`);
    if (readHelperLine() !== "A") refusePublish();
  };
  const statEntry = (path: PublishName): BigIntStats => lstatSync(path, { bigint: true });
  const enter = (directory: BoundDirectory): void => {
    process.chdir(directory.anchor);
    if (!sameIdentity(identityOf(statSync(".", { bigint: true })), directory.anchorId)) refusePublish();
    if (directory.rel.length > 0) {
      // The actual directory, not just its ancestor: open it, prove the
      // descriptor's identity, enter it through the descriptor's alias, and
      // prove the working directory again. No fallback to a multi-name path.
      const descriptor = openSync(joinPublishNames(directory.rel, separator),
        fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const opened = fstatSync(descriptor, { bigint: true });
        if (!opened.isDirectory() || !sameIdentity(identityOf(opened), directory.id)) refusePublish();
        process.chdir(process.platform === "linux" ? `/proc/self/fd/${descriptor}` : `/dev/fd/${descriptor}`);
      } finally {
        closeSync(descriptor);
      }
      if (!sameIdentity(identityOf(statSync(".", { bigint: true })), directory.id)) refusePublish();
    }
  };
  const child = (directory: BoundDirectory, name: PublishName, id: Identity): BoundDirectory => {
    const text = utf8PublishName(name);
    if (directory.rel.length === 0 && text !== undefined) {
      return { anchor: join(directory.anchor, text), anchorId: id, rel: [], id };
    }
    return { anchor: directory.anchor, anchorId: directory.anchorId, rel: [...directory.rel, name], id };
  };
  const list = (_directory: BoundDirectory): PublishName[] =>
    (listOptions === undefined ? readdirSync(".") : readdirSync(".", listOptions)) as PublishName[];
  return { step, statEntry, enter, child, list };
}

/** Helper (POSIX): create this request's staging directory in the proven parent, with a receipt. */
function createStagingBound(request: CreateStagingRequest): HelperResponse {
  if (process.platform === "win32") refusePublish();
  const { step, enter } = createBinder(request.steps);
  const parentId = fromWire(request.parentId);
  const parent: BoundDirectory = { anchor: request.parent, anchorId: parentId, rel: [], id: parentId };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const name = `${WORKSPACE_CLONE_STAGING_PREFIX}${randomBytes(8).toString("hex")}`;
    enter(parent);
    const excluded = entryIdentities(readdirSync(".", { encoding: "buffer" }));
    let identity: Identity;
    try {
      identity = createDirectoryWithReceipt(name, excluded, () => step("staging-created"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    // The umask may have narrowed 0700; private either way.
    chmodCreatedDirectory(name, identity, 0o700);
    return { ok: true, staging: name, id: toWire(identity) };
  }
  refusePublish();
}

/** Helper: remove the successful policy probe's own `.git` (see `retireProbe`). */
function retireBound(request: RetireRequest): HelperResponse {
  const windows = process.platform === "win32";
  const { step, statEntry, enter, child, list } = createBinder(request.steps);
  const euid = windows ? undefined : process.geteuid?.();
  if (!windows && euid === undefined) refusePublish();
  const owned = (stats: BigIntStats): boolean => euid === undefined || stats.uid === BigInt(euid);
  const parentId = fromWire(request.parentId);
  const stagingId = fromWire(request.stagingId);
  const probeId = fromWire(request.probeId);
  const parent: BoundDirectory = { anchor: request.parent, anchorId: parentId, rel: [], id: parentId };
  enter(parent);
  const stagingStats = statEntry(request.staging);
  if (!isDirectoryStats(stagingStats) || !sameIdentity(identityOf(stagingStats), stagingId)) refusePublish();
  const stagingRoot: BoundDirectory = { anchor: join(request.parent, request.staging), anchorId: stagingId, rel: [], id: stagingId };
  enter(stagingRoot);
  const names = list(stagingRoot);
  if (names.length !== 1 || !isPublishName(names[0], ".git")) refusePublish();
  const probeStats = statEntry(".git");
  if (!isDirectoryStats(probeStats) || !sameIdentity(identityOf(probeStats), probeId) || !owned(probeStats)) refusePublish();
  step("probe-bound");
  const removeContents = (directory: BoundDirectory): void => {
    enter(directory);
    for (const name of list(directory)) {
      enter(directory);
      const stats = statEntry(name);
      if (!owned(stats)) refusePublish();
      const id = identityOf(stats);
      if (isDirectoryStats(stats)) {
        removeContents(child(directory, name, id));
        enter(directory);
        if (!sameIdentity(identityOf(statEntry(name)), id)) refusePublish();
        rmdirSync(name);
        continue;
      }
      try {
        unlinkSync(name);
      } catch (error) {
        // Windows refuses to remove a read-only file: clear the attribute on
        // this same bound entry, then remove it.
        if (!windows || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        chmodSync(name, 0o666);
        unlinkSync(name);
      }
    }
  };
  removeContents(child(stagingRoot, ".git", probeId));
  enter(stagingRoot);
  if (!sameIdentity(identityOf(statEntry(".git")), probeId)) refusePublish();
  rmdirSync(".git");
  return { ok: true, retired: true };
}

function publishBound(request: PublishRequest): PublishResponse {
  const windows = process.platform === "win32";
  const listOptions = windows ? undefined : { encoding: "buffer" as const };
  const verifiedGit = fromWire(request.verifiedGit);
  const { step, statEntry, enter, child, list } = createBinder(request.steps);
  // Always called right after `enter(directory)`: a single name in the proven
  // working directory (or the working directory itself).
  const relative = (_directory: BoundDirectory, name?: PublishName): PublishName => name ?? ".";
  // New directories are created private (0700) and proven before their mode
  // is applied; the new destination then gets the ordinary mode (umask).
  const umask = windows ? 0o022 : process.umask(0o077);
  if (!windows) process.umask(umask);
  const expectExactly = (directory: BoundDirectory, placed: ReadonlyMap<string, PlacedEntry>): void => {
    const names = list(directory);
    if (names.length !== placed.size || !names.every((name) => placed.has(publishNameKey(name)))) refusePublish();
  };
  /** Release a staged source only if it is still the entry that was placed. */
  const release = (source: BoundDirectory, name: PublishName, id: Identity, directory: boolean): void => {
    enter(source);
    const path = relative(source, name);
    const again = statEntry(path);
    if (!sameIdentity(identityOf(again), id)) return;
    try {
      if (directory) rmdirSync(path);
      else unlinkSync(path);
    } catch (error) {
      // Windows refuses to remove a read-only file (Git's objects are): clear
      // the attribute on this same bound entry, then remove it. Otherwise the
      // duplicate simply stays in staging.
      if (directory || !windows || (error as NodeJS.ErrnoException).code !== "EPERM") return;
      try {
        chmodSync(path, 0o666);
        unlinkSync(path);
      } catch {
        // Left in staging.
      }
    }
  };

  let git: Identity | undefined;
  const placeDirectory = (
    source: BoundDirectory,
    target: BoundDirectory,
    placed: Map<string, PlacedEntry>,
    top: boolean,
    node?: SkeletonNode,
  ): void => {
    const usedNodes = new Set<string>();
    if (windows) {
      // This level's natively created directories are already here: each
      // must still be exactly its receipt; they count as placed from now on.
      if (node === undefined) refusePublish();
      enter(target);
      for (const [childName, childNode] of Object.entries(node.children)) {
        const stats = statEntry(childName);
        if (!isDirectoryStats(stats) || !matchesNative(stats, childNode.id)) refusePublish();
        placed.set(publishNameKey(childName), { id: identityOf(stats), children: new Map<string, PlacedEntry>() });
      }
      // Exactly those receipts, and nothing else, before anything is copied.
      expectExactly(target, placed);
    }
    enter(source);
    const names = list(source);
    if (top) names.sort((left, right) => Number(isPublishName(left, ".git")) - Number(isPublishName(right, ".git")));
    for (const name of names) {
      const isGit = top && isPublishName(name, ".git");
      if (isGit) step("before-git");
      enter(source);
      const sourceStats = statEntry(relative(source, name));
      const sourceId = identityOf(sourceStats);
      if (isGit && (!isDirectoryStats(sourceStats) || !sameIdentity(sourceId, verifiedGit))) refusePublish();
      if (top && request.failEntry !== null && isPublishName(name, request.failEntry)) refusePublish();
      enter(target);
      expectExactly(target, placed);
      const mode = Number(sourceStats.mode & 0o7777n);
      if (isDirectoryStats(sourceStats)) {
        let createdId: Identity;
        let children: Map<string, PlacedEntry>;
        let childNode: SkeletonNode | undefined;
        if (windows) {
          // Created natively with a receipt before publication; the entry at
          // the name was proven to be that directory when this level began.
          const existing = placed.get(publishNameKey(name));
          childNode = typeof name === "string" && Object.hasOwn(node?.children ?? {}, name) ? node?.children[name] : undefined;
          if (existing?.children === undefined || childNode === undefined) refusePublish();
          usedNodes.add(name as string);
          createdId = existing.id;
          children = existing.children;
        } else {
          // The directory just created (receipt), then given the source mode
          // through an identity-proven no-follow descriptor.
          createdId = createDirectoryWithReceipt(relative(target, name), [...placed.values()].map((entry) => entry.id),
            () => step("directory-created"));
          chmodCreatedDirectory(relative(target, name), createdId, mode);
          children = new Map<string, PlacedEntry>();
          placed.set(publishNameKey(name), { id: createdId, children });
        }
        if (isGit) git = createdId;
        placeDirectory(child(source, name, sourceId), child(target, name, createdId), children, false, childNode);
        release(source, name, sourceId, true);
      } else if (sourceStats.isSymbolicLink()) {
        enter(source);
        const linkTarget = (listOptions === undefined
          ? readlinkSync(relative(source, name))
          : readlinkSync(relative(source, name), listOptions)) as PublishName;
        let type: "file" | "dir" | undefined;
        if (windows) {
          try {
            type = statSync(relative(source, name)).isDirectory() ? "dir" : "file";
          } catch {
            type = "file";
          }
        }
        if (!sameIdentity(identityOf(statEntry(relative(source, name))), sourceId)) refusePublish();
        enter(target);
        symlinkSync(linkTarget, relative(target, name), type);
        placed.set(publishNameKey(name), { id: identityOf(statEntry(relative(target, name))) });
        release(source, name, sourceId, false);
      } else if (sourceStats.isFile()) {
        enter(source);
        const input = openSync(relative(source, name), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        try {
          const opened = fstatSync(input, { bigint: true });
          if (!opened.isFile() || !sameIdentity(identityOf(opened), sourceId)) refusePublish();
          step("copy-source-opened");
          enter(target);
          step("target-bound");
          // A new file created exclusively in the bound target directory: it
          // never replaces anything and inherits that directory's ACL
          // (Windows); mode and times are applied through its own handle.
          const output = openSync(relative(target, name),
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), mode);
          try {
            placed.set(publishNameKey(name), { id: identityOf(fstatSync(output, { bigint: true })) });
            const buffer = Buffer.allocUnsafe(64 * 1024);
            for (;;) {
              const bytesRead = readSync(input, buffer, 0, buffer.length, null);
              if (bytesRead === 0) break;
              let written = 0;
              while (written < bytesRead) {
                const bytesWritten = writeSync(output, buffer, written, bytesRead - written);
                if (bytesWritten === 0) refusePublish();
                written += bytesWritten;
              }
            }
            if (!windows) fchmodSync(output, mode);
            futimesSync(output, new Date(Number(sourceStats.atimeMs)), new Date(Number(sourceStats.mtimeMs)));
          } finally {
            closeSync(output);
          }
        } finally {
          closeSync(input);
        }
        release(source, name, sourceId, false);
      } else {
        // Sockets, FIFOs, and devices are never part of a checkout.
        refusePublish();
      }
    }
    // Windows: every natively created directory at this level matched a staged one.
    if (windows && usedNodes.size !== Object.keys(node?.children ?? {}).length) refusePublish();
    enter(target);
    expectExactly(target, placed);
  };
  /** Every placed entry is still exactly the object created, and nothing else appeared. */
  const verifyPlaced = (directory: BoundDirectory, placed: ReadonlyMap<string, PlacedEntry>): void => {
    enter(directory);
    expectExactly(directory, placed);
    for (const name of list(directory)) {
      const entry = placed.get(publishNameKey(name));
      if (entry === undefined) refusePublish();
      const stats = statEntry(relative(directory, name));
      if (!sameIdentity(identityOf(stats), entry.id)) refusePublish();
      if (entry.children !== undefined) {
        if (!isDirectoryStats(stats)) refusePublish();
        verifyPlaced(child(directory, name, entry.id), entry.children);
        enter(directory);
      }
    }
  };

  const parentId = fromWire(request.parentId);
  const stagingId = fromWire(request.stagingId);
  const parent: BoundDirectory = { anchor: request.parent, anchorId: parentId, rel: [], id: parentId };
  enter(parent);
  const stagingStats = statEntry(request.staging);
  if (!isDirectoryStats(stagingStats) || !sameIdentity(identityOf(stagingStats), stagingId)) refusePublish();
  // Windows announces the reservation steps before its native reservation.
  if (!windows) step("before-reserve");
  enter(parent);
  let reserved: Identity;
  if (windows) {
    // Created (or, when approved, opened) natively relative to the proven
    // parent's handle before this helper started: the entry at the name must
    // be exactly that receipt.
    const root = request.skeleton;
    if (root === null) refusePublish();
    const existing = statEntry(request.destination);
    if (!isDirectoryStats(existing) || !matchesNative(existing, root.id)) refusePublish();
    reserved = identityOf(existing);
    if (request.destinationId !== null && !sameIdentity(reserved, fromWire(request.destinationId))) refusePublish();
  } else if (request.destinationId === null) {
    step("reserving");
    // Exclusive, relative to the proven parent, with a creation receipt: it
    // fails for anything that appeared at the name, can never land in a
    // redirected directory, and never adopts a directory it did not create.
    reserved = createDirectoryWithReceipt(request.destination, entryIdentities(list(parent)),
      () => step("destination-created"));
    // Then the ordinary new-directory mode (keeping an inherited set-group-ID bit).
    chmodCreatedDirectory(request.destination, reserved, 0o777 & ~umask, true);
  } else {
    const existing = statEntry(request.destination);
    reserved = identityOf(existing);
    if (!isDirectoryStats(existing) || !sameIdentity(reserved, fromWire(request.destinationId))) refusePublish();
  }
  // The parent path must still name the proven parent.
  enter(parent);
  if (!sameIdentity(identityOf(statEntry(request.destination)), reserved)) refusePublish();
  step("reserved");
  const destinationRoot: BoundDirectory = { anchor: join(request.parent, request.destination), anchorId: reserved, rel: [], id: reserved };
  const stagingRoot: BoundDirectory = { anchor: join(request.parent, request.staging), anchorId: stagingId, rel: [], id: stagingId };
  enter(destinationRoot);
  // POSIX: physically empty. Windows: holding exactly the natively created
  // directories, each proven against its receipt as its level begins.
  if (!windows && list(destinationRoot).length !== 0) refusePublish();
  const placed = new Map<string, PlacedEntry>();
  placeDirectory(stagingRoot, destinationRoot, placed, true, request.skeleton ?? undefined);
  verifyPlaced(destinationRoot, placed);
  enter(parent);
  if (!sameIdentity(identityOf(statEntry(request.destination)), reserved)) refusePublish();
  const placedGit = git;
  if (placedGit === undefined) refusePublish();
  return { ok: true, root: toWire(reserved), git: toWire(placedGit) };
}

interface Published {
  readonly root: Identity;
  readonly git: Identity;
}

/** Minimal environment for the publication helper: no inherited Node options. */
function publisherEnvironment(): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return {};
  const systemRoot = envValue(process.env, "SystemRoot", "win32");
  return systemRoot === undefined ? {} : { SystemRoot: systemRoot };
}

/**
 * Publish the verified checkout into the exact destination without ever
 * replacing anything, through the bound helper process (see above): reserve
 * the destination (an approved-absent one with an exclusive `mkdir` in the
 * proven parent; the approved empty one reused in place), require it empty,
 * then recreate every staged entry with exclusive creation in its proven
 * target directory — files copied into new files (mode and times kept; on
 * Windows the destination's ACL is inherited), directories created with their
 * mode, symbolic links recreated byte for byte — releasing each staged source
 * only through its own proven directory, `.git` last and pinned to the
 * identity Git verified. Every directory must hold exactly the entries placed
 * so far, and a final pass proves every placed entry is still the object
 * created. Cancellation and the deadline terminate the helper. On failure
 * whatever was placed stays and the rest stays in staging.
 */
async function publish(
  context: RunContext,
  staging: Staging,
  prepared: PreparedDestination,
  hooks: PublishHooks,
  verifiedGit: Identity,
): Promise<Published | CloneFailureReason> {
  if (isRealDirectory(staging.path, staging.identity) === undefined || !destinationMatches(prepared)) return "destination";
  let request: PublishRequest = {
    v: 1,
    parent: prepared.parent,
    parentId: toWire(prepared.parentIdentity),
    staging: basename(staging.path),
    stagingId: toWire(staging.identity),
    destination: basename(prepared.destination),
    destinationId: prepared.destinationIdentity === undefined ? null : toWire(prepared.destinationIdentity),
    verifiedGit: toWire(verifiedGit),
    steps: hooks.onStep !== undefined,
    failEntry: hooks.failEntry ?? null,
    skeleton: null,
  };
  if (process.platform === "win32") {
    hooks.onStep?.("before-reserve");
    hooks.onStep?.("reserving");
    const skeleton = await createWindowsSkeleton(context, staging, prepared);
    if (typeof skeleton === "string") return skeleton;
    hooks.onStep?.("destination-created");
    hooks.onStep?.("directory-created");
    request = { ...request, skeleton };
  }
  const response = await runHelper(context, request, hooks);
  if (typeof response === "string") return response;
  if (!response.ok || !("root" in response)) return "destination";
  return { root: fromWire(response.root), git: fromWire(response.git) };
}

/**
 * Windows native skeleton script, in one PowerShell process under the
 * request's deadline and cancellation. First pin staging: every component of
 * its path held open (no-follow, no delete sharing) and its identity proven,
 * so it cannot be renamed or replaced until this process exits. Then open the
 * proven parent the same way and prove its identity; create the destination
 * relative to that handle with `NtCreateFile` `FILE_CREATE` (or open the
 * approved existing one and prove it), which must be empty through its own
 * handle. Then enumerate staging natively from the pinned handle, parents
 * first: each name is opened relative to its directory's handle without
 * following a reparse point, and only a real directory gets a counterpart,
 * created relative to its destination parent's creation handle. Each creation
 * handle is the receipt: `R <ino> <volume> <wideVolume|->` for the
 * destination, then per directory `D <parent index|-1> <base64 UTF-8 name>
 * <ino> <volume> <wideVolume|->`. No security descriptor is supplied, so
 * every directory inherits the destination's ACL. Exit 125: staging, the
 * parent, or the destination is not the approved object, staging could not
 * be enumerated, or a name could not be created (what was created stays).
 */
function windowsSkeletonScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `try { Add-Type -TypeDefinition '${WINDOWS_SKELETON_CLASS}' } catch { exit 251 }`,
    "try {",
    ...WINDOWS_READ_REQUEST,
    "  if (-not [PiReviewCloneJob]::Pin([string]$r.staging, [string]$r.stagingId.dev, [string]$r.stagingId.ino)) { exit 125 }",
    // Only children are created or opened relative to the parent: no listing access.
    "  $parent = [PiReviewCloneJob]::Through([string]$r.parent)",
    "  if (-not [PiReviewCloneJob]::Matches([PiReviewCloneJob]::Facts($parent), [string]$r.parentId.dev, [string]$r.parentId.ino)) { exit 125 }",
    "  $root = [PiReviewCloneJob]::Child($parent, [string]$r.destination, ($null -eq $r.destinationId))",
    "  $facts = [PiReviewCloneJob]::Facts($root)",
    "  if ($null -eq $facts) { exit 125 }",
    "  if ($null -ne $r.destinationId -and -not [PiReviewCloneJob]::Matches($facts, [string]$r.destinationId.dev, [string]$r.destinationId.ino)) { exit 125 }",
    // Through the identity-proven reservation handle, before any child is
    // created: an approved directory that gained any entry is refused.
    "  if (-not [PiReviewCloneJob]::Empty($root)) { exit 125 }",
    "  $sources = New-Object 'System.Collections.Generic.List[IntPtr]'",
    "  $targets = New-Object 'System.Collections.Generic.List[IntPtr]'",
    "  $sources.Add([PiReviewCloneJob]::Pinned)",
    "  $targets.Add($root)",
    "  $lines = New-Object System.Text.StringBuilder",
    "  [void]$lines.Append('R ').Append($facts).Append([char]10)",
    "  for ($i = 0; $i -lt $sources.Count; $i++) {",
    "    $names = [PiReviewCloneJob]::Names($sources[$i])",
    "    if ($null -eq $names) { exit 125 }",
    "    foreach ($n in $names) {",
    "      $s = [PiReviewCloneJob]::Child($sources[$i], [string]$n, $false)",
    // A file, or a reparse point of any kind, is not a staged directory.
    "      if ($null -eq [PiReviewCloneJob]::Facts($s)) { continue }",
    "      $h = [PiReviewCloneJob]::Child($targets[$i], [string]$n, $true)",
    "      $f = [PiReviewCloneJob]::Facts($h)",
    "      if ($null -eq $f) { exit 125 }",
    "      $sources.Add($s)",
    "      $targets.Add($h)",
    "      [void]$lines.Append('D ').Append($i - 1).Append(' ').Append([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$n))).Append(' ').Append($f).Append([char]10)",
    "    }",
    "  }",
    "  $out = [Console]::OpenStandardOutput()",
    "  $bytes = [Text.Encoding]::ASCII.GetBytes($lines.ToString())",
    "  $out.Write($bytes, 0, $bytes.Length)",
    "  $out.Flush()",
    "  exit 0",
    "} catch { exit 3 }",
  ].join("\n");
}

/** Bound of the native skeleton listing, within the helper's request bound. */
const MAX_SKELETON_BYTES = 32 * 1024 * 1024;

/**
 * Windows: pin staging, then create the destination and every staged
 * directory natively with creation receipts (see {@link windowsSkeletonScript})
 * before the helper fills them. The staged tree is enumerated natively from
 * the pinned staging handle, never by pathname; each line names its exact
 * directory, and the helper still proves every directory against its receipt
 * and the staged tree against exactly these names.
 */
async function createWindowsSkeleton(
  context: RunContext,
  staging: Staging,
  prepared: PreparedDestination,
): Promise<SkeletonNode | CloneFailureReason> {
  if (context.powershell === undefined) return "destination";
  const input = `${JSON.stringify({
    staging: staging.path,
    stagingId: toWire(staging.identity),
    parent: prepared.parent,
    parentId: toWire(prepared.parentIdentity),
    destination: basename(prepared.destination),
    destinationId: prepared.destinationIdentity === undefined ? null : toWire(prepared.destinationIdentity),
  })}\n`;
  const encoded = Buffer.from(windowsSkeletonScript(), "utf16le").toString("base64");
  const outcome = await runProcess({ ...context, maxStdoutBytes: MAX_SKELETON_BYTES }, context.powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    dirname(context.powershell), true, undefined, input);
  const failure = outcomeFailure(outcome);
  if (failure !== undefined) return failure;
  if (outcome.kind !== "exit" || outcome.code !== 0) return "destination";
  return parseWindowsSkeleton(outcome.stdout) ?? "destination";
}

/**
 * The skeleton tree from the native listing, or undefined unless every line
 * is well formed: one destination line first, then directories whose parent
 * index precedes them, each with a canonical base64 UTF-8 name that is a
 * single, unique path component of its parent. @internal
 */
export function parseWindowsSkeleton(stdout: string): SkeletonNode | undefined {
  if (!stdout.endsWith("\n")) return undefined;
  const lines = stdout.slice(0, -1).split("\n");
  const id = "([0-9]{1,20}) ([0-9]{1,20}) ([0-9]{1,20}|-)";
  const head = new RegExp(`^R ${id}$`, "u").exec(lines[0] ?? "");
  if (head === null) return undefined;
  // Null-prototype maps: a staged name such as `__proto__` is just a name.
  const nodes: { id: NativeIdentity; children: Record<string, SkeletonNode> }[] = [
    { id: { ino: head[1], volume: head[2], wideVolume: head[3] }, children: Object.create(null) as Record<string, SkeletonNode> },
  ];
  const line = new RegExp(`^D (-1|0|[1-9][0-9]{0,9}) ([A-Za-z0-9+/]{1,1024}={0,2}) ${id}$`, "u");
  for (const text of lines.slice(1)) {
    const match = line.exec(text);
    if (match === null) return undefined;
    const up = Number(match[1]);
    if (up + 1 >= nodes.length) return undefined;
    const name = Buffer.from(match[2], "base64").toString("utf8");
    if (Buffer.from(name, "utf8").toString("base64") !== match[2] || name.length === 0 || name.length > 255
      || name === "." || name === ".." || /[\0/\\]/u.test(name)) {
      return undefined;
    }
    const owner = nodes[up + 1];
    if (Object.hasOwn(owner.children, name)) return undefined;
    const node = { id: { ino: match[3], volume: match[4], wideVolume: match[5] }, children: Object.create(null) as Record<string, SkeletonNode> };
    owner.children[name] = node;
    nodes.push(node);
  }
  return nodes[0];
}

/**
 * Run one request in the bound helper process (minimal environment, the
 * request's budget and cancellation), relaying its named steps to the test
 * hook; its result, or a refusal when it did not complete.
 */
async function runHelper(
  context: RunContext,
  request: HelperRequest,
  hooks: PublishHooks,
): Promise<HelperResponse | CloneFailureReason> {
  const received: { response?: HelperResponse } = {};
  const helper: RunContext = { ...context, env: publisherEnvironment() };
  const entry = `require(${JSON.stringify(__filename)}).runWorkspaceClonePublisher()`;
  const outcome = await runProcess(helper, process.execPath, ["-e", entry], dirname(process.execPath), true, {
    input: `${JSON.stringify(request)}\n`,
    onLine: (text, reply) => {
      if (text.startsWith("S ")) {
        const name = text.slice(2);
        if (PUBLISH_STEPS.has(name)) hooks.onStep?.(name as PublishStep);
        if (!context.signal.aborted) reply("A\n");
        return;
      }
      if (text.startsWith("R ")) {
        try {
          received.response = JSON.parse(text.slice(2)) as HelperResponse;
        } catch {
          received.response = { ok: false };
        }
      }
    },
  });
  const failure = outcomeFailure(outcome);
  if (failure !== undefined) return failure;
  if (outcome.kind !== "exit" || outcome.code !== 0 || received.response === undefined) return { ok: false };
  return received.response;
}

async function prepare(
  workspace: string,
  creation: WorkspaceClone,
  signal: AbortSignal,
  options: WorkspaceCloneTestOptions,
): Promise<WorkspaceCloneResult> {
  if (signal.aborted) return failed("cancelled");
  if (!isWorkspaceClone(creation)) return failed("git");
  // Snapshot the validated request once so later mutation cannot change it.
  const url = creation.clone.url;
  const branch = creation.clone.branch;
  if (!isWorkspaceClone(branch === undefined ? { clone: { url } } : { clone: { url, branch } })) return failed("git");

  const owner = ownerEnvironment(options.env ?? process.env);
  const gitExecutable = options.gitExecutable ?? resolveTrustedGitExecutable(owner.env);
  if (gitExecutable === undefined) return failed("git");
  let powershell: string | undefined;
  if (process.platform === "win32") {
    // Without the job wrapper descendant ownership cannot be guaranteed.
    powershell = trustedPowerShell();
    if (powershell === undefined) return failed("git");
  }
  const budgetMs = options.budgetMs ?? WORKSPACE_CLONE_GIT_BUDGET_MS;
  const graceMs = options.terminationGraceMs ?? WORKSPACE_CLONE_TERMINATION_GRACE_MS;
  // One monotonic deadline (immune to wall-clock adjustments) for every step.
  const started = performance.now();

  const prepared = prepareDestination(workspace);
  if (typeof prepared === "string") return failed(prepared);
  if (inFlightDestinations.has(prepared.destination)) return failed("destination");
  inFlightDestinations.add(prepared.destination);
  let staging: Staging | undefined;
  let cleaned = false;
  try {
    if (signal.aborted) return failed("cancelled");

    const env: NodeJS.ProcessEnv = { ...owner.env };
    // Implicit program lookups (ssh, credential helpers, a bare
    // GIT_SSH_COMMAND program) only ever search absolute PATH entries.
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() !== "PATH") continue;
      const searchPath = absoluteSearchPath(env[key] ?? "");
      env[key] = searchPath.length > 0 ? searchPath : dirname(gitExecutable);
    }
    for (const name of DISABLED_TRACE_ENV) env[name] = "0";
    env.GIT_TERMINAL_PROMPT = "0";
    // An empty GIT_ASKPASS disables every askpass program (env, core.askPass,
    // and SSH_ASKPASS) for Git's own prompts; ssh itself is told never to ask.
    env.GIT_ASKPASS = "";
    env.SSH_ASKPASS_REQUIRE = "never";
    env.GCM_INTERACTIVE = "never";
    const context: RunContext = {
      terminate: options.terminateTree ?? terminateProcessTree,
      gitExecutable,
      ...(powershell === undefined ? {} : { powershell }),
      env,
      deadline: started + budgetMs,
      graceMs,
      signal,
    };

    const hooks: PublishHooks = {
      ...(options.onPublishStep === undefined ? {} : { onStep: options.onPublishStep }),
      ...(options.failPublishEntry === undefined ? {} : { failEntry: options.failPublishEntry }),
    };
    if (!destinationMatches(prepared)) return failed("destination");
    hooks.onStep?.("before-staging");
    const created = await createStaging(context, prepared, hooks);
    if (typeof created === "string") return failed(created);
    staging = created;
    // Probe and verification inside staging never discover anything above it.
    env.GIT_CEILING_DIRECTORIES = prepared.parent;

    // A positive transport allow list for the clone: https and ssh, each only
    // as far as the owner's own policy allows it in this clone's context. The
    // owner's own GIT_ALLOW_PROTOCOL (which makes Git ignore protocol config)
    // is narrowed; otherwise the policy is read at the staging path itself.
    const policy = owner.ownerAllow === undefined
      ? await inspectClonePolicyAtStaging(context, staging, prepared, url, hooks)
      : { entries: new Map<string, string | null>(), fromUser: false };
    if (typeof policy === "string") return failed(policy);
    if (isRealDirectory(staging.path, staging.identity) === undefined || isEmptyDirectory(staging.path) !== true) {
      return failed("destination");
    }
    const allowed = allowedCloneProtocols(owner.ownerAllow, policy.entries, policy.fromUser);
    if (allowed === undefined || allowed.length === 0) return failed("git");
    // Any other transport (built-in or remote helper, however a URL is
    // rewritten or redirected) is refused by Git itself.
    env.GIT_ALLOW_PROTOCOL = allowed.join(":");

    const cloneArgs = (target: string): string[] => [
      "clone",
      "--no-recurse-submodules",
      ...(branch === undefined ? [] : [`--branch=${branch}`]),
      "--",
      url,
      target,
    ];
    // Bound to the staging directory object (Linux), never the requested
    // workspace's parent; implicit program lookups only search absolute PATH
    // entries.
    hooks.onStep?.("clone-start");
    const clone = await runStagedGit(context, staging, cloneArgs, false);
    if (typeof clone === "string") return failed(clone);
    const cloneFailure = outcomeFailure(clone);
    if (cloneFailure !== undefined) return failed(cloneFailure);
    if (isRealDirectory(staging.path, staging.identity) === undefined) return failed("destination");
    if (clone.kind !== "exit" || clone.code !== 0) {
      // Git keeps the repository only when the transfer succeeded and the
      // checkout failed ("Clone succeeded, but checkout failed").
      return failed(lstatOrUndefined(join(staging.path, ".git")) !== undefined ? "checkout" : "git");
    }

    const verified = await verifyCheckout(context, staging, branch, hooks);
    if (typeof verified === "string") return failed(verified);
    if (signal.aborted) return failed("cancelled");
    // Late verification never becomes a launchable checkout.
    if (performance.now() >= context.deadline) return failed("timeout");
    const { destination } = prepared;
    const published = await publish(context, staging, prepared, hooks, verified.git);
    // Cancellation or the deadline during publication never yields a checkout;
    // whatever was placed stays, the rest stays in staging.
    if (signal.aborted) return failed("cancelled");
    if (performance.now() >= context.deadline) return failed("timeout");
    if (typeof published === "string") return failed(published);
    hooks.onStep?.("published");
    const { root: identity, git: gitDirIdentity } = published;
    const sameRoot = (): boolean => {
      try {
        return isRealDirectory(destination, identity) !== undefined
          && isRealDirectory(join(destination, ".git"), gitDirIdentity) !== undefined
          && realpathSync(destination) === destination;
      } catch {
        return false;
      }
    };
    // Cleanup can await a Windows helper. Finish it before verifying the
    // published checkout, with no further await between verification and return.
    hooks.onStep?.("before-cleanup");
    cleaned = true;
    await removeEmptyStaging(staging);
    if (signal.aborted) return failed("cancelled");
    if (performance.now() >= context.deadline) return failed("timeout");
    if (!sameRoot()) return failed("destination");
    const metadata = checkoutMetadata(destination, verified);
    if (metadata === undefined) return failed("checkout");
    const stillCurrent = (): boolean => sameRoot() && checkoutMetadata(destination, verified) === metadata;
    const final = await verifyCheckout(context, { path: destination, identity }, branch, hooks, gitDirIdentity);
    if (signal.aborted) return failed("cancelled");
    if (performance.now() >= context.deadline) return failed("timeout");
    if (!sameRoot()) return failed("destination");
    if (typeof final === "string") return failed(final);
    if (final.headRef !== verified.headRef || final.headCommit !== verified.headCommit
      || checkoutMetadata(destination, verified) !== metadata) return failed("checkout");
    // Slow filesystem reads above never turn an expired request into success.
    if (signal.aborted) return failed("cancelled");
    if (performance.now() >= context.deadline) return failed("timeout");
    return Object.freeze({ ok: true as const, workspace: destination, stillCurrent });
  } finally {
    // Failure paths: the same optional cleanup, still bounded by the
    // request's deadline and cancellation (an expired budget skips it).
    if (!cleaned) await removeEmptyStaging(staging);
    inFlightDestinations.delete(prepared.destination);
  }
}

/**
 * An empty staging directory is removed only where removal is bound to its
 * identity (Windows: the native remover proves emptiness through its
 * identity-matched handle, under the request's deadline and cancellation, with
 * no listing on this thread); on POSIX it is left in place. Anything with
 * content is always retained.
 */
async function removeEmptyStaging(staging: Staging | undefined): Promise<void> {
  if (staging?.removeEmpty === undefined) return;
  try {
    await staging.removeEmpty();
  } catch {
    // Left in place.
  }
}
