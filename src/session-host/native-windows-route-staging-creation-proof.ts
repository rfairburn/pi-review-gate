/**
 * INERT Windows-only proof that ONE controlled staging file can be created,
 * protected, written, and published under a proved private canonical NTFS
 * fixture root while ONE creation-held file handle and its full native
 * identity stay continuous from the exclusive create through publication.
 * Prerequisite for a later, separately reviewed, safe pre-spawn rollback; it
 * is NOT that rollback, and it is not an abort or delete primitive.
 *
 * Nothing in production calls this module. It changes no store, reader,
 * launcher, producer, host wiring, or default. It never deletes, never
 * truncates, never retires or tombstones anything, never repairs or relaxes
 * a descriptor, and never adopts an object it did not create.
 *
 * ## The gap this closes
 *
 * The route store's staging path (`stage` in
 * `native-claude-attach-routing-store.ts`) closes its staging descriptor
 * before the pathname link/rename that publishes it, and on Windows its stamps
 * come from pathname lookups and Node `dev`/`ino`. Once that descriptor is
 * closed nothing excludes a different object carrying the same bytes at the
 * same name, so a later step cannot claim to own what it published. Here the
 * creating handle is never closed until publication has been observed through
 * it, and every fact comes from that handle or from the held directory chain.
 *
 * ## What the helper does (one trusted helper child, one held chain)
 *
 * Node spawns the caller-supplied, shape-validated System32 Windows PowerShell
 * 5.1 executable directly (no shell, hidden, attached, private pipes, the
 * caller's allowlisted environment) with the reviewed fixed `-EncodedCommand`
 * bootstrap shape of the attach-route reader: FullLanguage only, ONE framed
 * source read from private stdin with its length and SHA-256 pinned, then
 * dot-sourced. The source defines a kernel32/advapi32/ntdll P/Invoke table in
 * memory (Reflection.Emit: no Add-Type, no compiler, no file), refuses unless
 * it is a 64-bit PowerShell 5, and then, inside its own budget:
 *
 * 1. Refuses unless the drive root is a fixed local volume
 *    (`GetDriveTypeW` = `DRIVE_FIXED`).
 * 2. Opens EVERY component from the drive root down to the fixture root —
 *    never a truncated walk — through `\\?\` names with
 *    `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`, read/traverse
 *    access and READ|WRITE sharing but NO delete sharing, and holds every
 *    handle to the end: no component can be renamed, removed, or replaced
 *    while held. From each handle (never by name) it takes attributes, link
 *    count, creation time, volume, the 128-bit `FileIdInfo`, the normalized
 *    final path (which must be exactly the requested `\\?\` name: no short
 *    name, case variant, alias, or redirected component), and the security
 *    descriptor (`GetSecurityInfo` on the handle). Every component must be a
 *    non-reparse directory on one volume; the fixture root must be NTFS.
 * 3. Emits the chain's descriptor evidence (the canonical evidence shape of
 *    `peer-state-windows-permissions.ts`) and WAITS for Node's `CREATE`
 *    authorization (see "Authorization edges").
 * 4. Rechecks every held chain handle, then creates the staging file with
 *    `NtCreateFile` RELATIVE TO THE HELD ROOT HANDLE (`OBJECT_ATTRIBUTES`
 *    `RootDirectory`), `FILE_CREATE` (CREATE_NEW: an existing name — file,
 *    hard link, or reparse point — is a collision, never adopted),
 *    `FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT |
 *    FILE_SYNCHRONOUS_IO_NONALERT`, share access 0 (no other open for read,
 *    write, or delete can coexist), and the policy-canonical security
 *    descriptor supplied AT creation: owner = this account, protected DACL
 *    granting full access to this account, LocalSystem, and Administrators
 *    only. The object never exists with any other owner or DACL, and no
 *    pathname DACL write ever follows. The I/O status must say `FILE_CREATED`.
 * 5. From the creation handle: a single-link, non-reparse, non-directory disk
 *    file of size 0 on the root's volume whose final path is exactly the
 *    staging name, its `FileIdInfo`, creation time, and descriptor. Emits that
 *    descriptor evidence and WAITS for `WRITE`.
 * 6. Rechecks chain and file (identity, creation time, link count, size 0,
 *    byte-identical descriptor, exact final path), writes the bounded bytes
 *    through the handle at offset 0, `FlushFileBuffers`, rechecks, reads the
 *    bytes back through the same handle, emits, and WAITS for `PUBLISH`.
 * 7. Rechecks chain and file, then publishes BY THE HELD HANDLE:
 *    `NtSetInformationFile(FileRenameInformation = 10)` (documented as
 *    `ZwSetInformationFile`) with `ReplaceIfExists = FALSE`,
 *    `RootDirectory = NULL`, and a simple final name — an in-place
 *    rename within the file's own (held) parent, so no target directory is
 *    looked up by path and an existing final name is a collision, never
 *    replaced. There is no fallback rename, link, copy, or unlink.
 * 8. Proves the published name names only this object, still through the
 *    held handle: same `FileIdInfo` and creation time, link count 1, the same
 *    size and byte-identical descriptor, and the handle's final path is
 *    exactly the final name. As corroboration only (never a basis for
 *    ownership) the final name is resolved once with attribute-only access,
 *    no-follow, while the creation handle is still held, and must report the
 *    same `FileIdInfo` and final path. Reads the bytes back through the
 *    creation handle and rechecks the chain once more.
 * 9. Closes every handle, checking each close, and only then emits ONE closed
 *    `PUBLISHED` record. The record describes the held interval; nothing is
 *    claimed about the object after the handles closed.
 *
 * Any refusal emits ONE `REFUSED <stage> RETAINED=<none|staging|final>
 * CODE=<8 hex>` record after closing its handles: `CODE` is the raw NTSTATUS
 * returned by the failing ntdll call (create, rename), or for a failing
 * kernel32/advapi32 call a BEST-EFFORT last-error value — PowerShell's own
 * interop can overwrite the saved last error before it is read, so such a
 * code is diagnostic only and never decides anything (zero when no kernel
 * call failed). `RETAINED` says where an object this helper created was LEFT
 * (it is never deleted: a refused or uncertain file stays in the owned
 * fixture for the fixture owner to dispose of).
 *
 * ## Authorization edges (the parent checks proofs asynchronously)
 *
 * Every irreversible step — create, first byte, publish — is gated on one
 * stdin line `AUTH <EDGE> <sha256(EDGE \n nonce \n exact record body)>` that
 * Node sends only after classifying that record with the CANONICAL
 * classifiers (`classifyReplacementProtectedAncestorAclEvidence` for every
 * ancestor, `classifyOwnerControlledAclEvidence` plus the private directory
 * proof for the fixture root, the private file proof for the staging file).
 * The helper reads each authorization as a bounded frame (at most 96 bytes)
 * that must end in a literal LF: EOF before the LF — even after the exact
 * digest text — refuses. It also refuses on an elapsed cutoff, a read that
 * does not complete before the cutoff, and any frame other than the exact
 * expected one (a stale digest, the wrong edge, or a duplicate of an earlier
 * authorization is consumed as a mismatch). It then rechecks every held
 * handle — any changed identity or descriptor refuses — before crossing the
 * edge. Node refuses to authorize when the deadline has elapsed, the caller
 * aborted, the record is out of order or duplicated, or its evidence does not
 * classify. On abort before any grant was sent, Node only ends stdin (the
 * helper refuses at its next edge and reports what it retained). Once a grant
 * has been sent it may already have been consumed — the helper does not read
 * stdin again until its next edge — so Node also kills the exact owned child,
 * and the fixture is reported `uncertain`. The abort subscription is made with
 * `addAbortListener`, so an earlier listener on a shared signal cannot suppress
 * it, and it is disposed when the proof settles.
 *
 * ## Deadline and settlement
 *
 * One absolute monotonic deadline is fixed at entry, before any spawn. The
 * parent's kill point is handed to the helper as an ABSOLUTE cutoff on the
 * system-wide QueryPerformanceCounter clock (libuv's Windows `hrtime`, read by
 * Node, and `Stopwatch.GetTimestamp`, read by the helper). The helper checks
 * that cutoff immediately before every mutating call (`NtCreateFile`,
 * `WriteFile`, `FlushFileBuffers`, `NtSetInformationFile`), after preparing
 * its buffers, and bounds every authorization wait by it. The cutoff
 * therefore does not move with PowerShell's startup time, and it holds even
 * when the parent's timers run late. The parent still kills the exact owned
 * child at that point, and the result resolves no later than the deadline. A
 * child Windows has not reported closed by then is released (pipes destroyed,
 * handle unreferenced) and nothing claims it exited.
 *
 * ## Measured semantics
 *
 * Observed on Windows 11 10.0.26200 x64, Windows PowerShell 5.1, NTFS, with
 * the native suite
 * (`tests/directed/session-host-native-windows-route-staging-creation-proof.test.ts`):
 *
 * | condition                                                      | result                                   |
 * | -------------------------------------------------------------- | ---------------------------------------- |
 * | fresh name under the proved private root                       | published; same `FileIdInfo` throughout  |
 * | staging name already exists (same bytes)                       | `NtCreateFile` `0xC0000035`, not adopted |
 * | final name already exists (same bytes), or is created by       | rename `0xC0000035`; substitute left     |
 * |   another process while the creation handle is held            |   untouched, own staging file retained   |
 * | another open of the held staging object for read, write,       | `EBUSY` (sharing violation) for each     |
 * |   rename, delete, or overwrite                                 |                                          |
 * | `CreateHardLinkW` to the held staging object                   | SUCCEEDS (share access does not cover    |
 * |                                                                |   it); the link-count recheck refuses    |
 * | DACL edit on the held staging object, or on the root, before   | `file-` / `chain-descriptor-changed`     |
 * |   the next edge                                                |                                          |
 * | broadened root or ancestor DACL                                | Node withholds `CREATE`; nothing created |
 * | case-variant root spelling / junction root                     | `chain-final-path` / `chain-reparse`     |
 * | abort while the helper holds a consumed `PUBLISH` grant        | child killed; final name never created   |
 * |   (also when an earlier abort listener on the shared signal    |   (the cancellation is not suppressible) |
 * |   calls `stopImmediatePropagation`)                            |                                          |
 * | exact `CREATE` digest without its LF, then EOF                 | `auth-eof`; nothing created              |
 * | parent blocked past its cutoff while the helper holds the      | helper refuses at the shared cutoff;     |
 * |   `PUBLISH` grant                                              |   final name never created               |
 *
 * `SetFileInformationByHandle(FileRenameInfo)` with the same in-place
 * buffer was tried first and FAILED on that host with an unattributable
 * last error, so publication was simplified to the native rename on the same
 * held handle rather than widened. Anything the suite does not observe —
 * every unexpected status — refuses, and its `CODE` is returned so the
 * parent sees the actual kernel answer instead of a guess.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { win32 } from "node:path";

import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import { windowsClaudeTranscriptAncestors } from "./native-windows-claude-transcript-reader";
import {
  classifyOwnerControlledAclEvidence,
  classifyPrivateDescriptorEvidence,
  classifyReplacementProtectedAncestorAclEvidence,
  parseWindowsAclDescriptorEvidence,
  type WindowsAclDescriptorEvidence,
} from "./network/peer-state-windows-permissions";

/* --------------------------------------------------------------- constants */

/** Largest end-to-end deadline accepted (three authorization round trips). */
export const WINDOWS_ROUTE_STAGING_CREATION_MAX_DEADLINE_MS = 20_000;
/** Largest staging payload accepted. */
export const WINDOWS_ROUTE_STAGING_CREATION_MAX_BYTES = 16 * 1024;
/** Exit-code base of the helper's reserved range ("PRS\0"). */
export const WINDOWS_ROUTE_STAGING_CREATION_FAIL_BASE = 0x5052_5300;
/** Exit code of a helper that wrote a closed `REFUSED` record. */
export const WINDOWS_ROUTE_STAGING_CREATION_REFUSED_EXIT = WINDOWS_ROUTE_STAGING_CREATION_FAIL_BASE + 1;
/** Bootstrap refusals (no source ran): BASE + 50..59. */
const BOOT_FAIL_MIN = WINDOWS_ROUTE_STAGING_CREATION_FAIL_BASE + 50;
/** Startup frame magic, followed by 8 decimal digits and `\n`. */
export const WINDOWS_ROUTE_STAGING_CREATION_BOOT_MAGIC = "PRG-WRS1 ";
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_ROUTE_STAGING_CREATION_BOOT_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 64 * 1024;
/** Measured supervisor bound for `-EncodedCommand` command lines. */
const MAX_COMMAND_LINE = 8_192;
/** Largest accepted helper stdout: four bounded evidence records. */
const MAX_STDOUT_BYTES = 256 * 1024;
/** Largest chain the helper accepts (drive root to fixture root). */
const MAX_CHAIN = 40;
/** Marker the helper writes to stderr when a test stall point is reached. */
export const WINDOWS_ROUTE_STAGING_CREATION_STALL_MARKER = "PRG-WRS1-STALL";
/** The three irreversible edges, in order. */
export const WINDOWS_ROUTE_STAGING_CREATION_EDGES = Object.freeze(["CREATE", "WRITE", "PUBLISH"] as const);
export type WindowsRouteStagingCreationEdge = (typeof WINDOWS_ROUTE_STAGING_CREATION_EDGES)[number];

/** Every stage name the helper can refuse with; anything else is unprovable. */
export const WINDOWS_ROUTE_STAGING_CREATION_HELPER_STAGES = Object.freeze([
  "unexpected", "ps-version", "bitness", "interop-define", "chain", "deadline", "nonlocal-volume",
  "chain-open", "chain-facts", "chain-volume", "chain-reparse", "chain-kind", "chain-final-path", "chain-file-id",
  "chain-descriptor", "filesystem", "evidence", "auth-timeout", "auth-eof", "auth-mismatch",
  "chain-recheck", "chain-identity-changed", "chain-descriptor-changed", "chain-final-path-changed",
  "descriptor-build", "create-collision", "create", "create-disposition", "file-facts", "file-kind",
  "file-final-path", "file-id", "file-volume", "file-descriptor", "file-recheck", "file-identity-changed",
  "file-size-changed", "file-descriptor-changed", "file-final-path-changed", "write", "write-short", "flush",
  "readback", "rebind-collision", "rename", "final-name-open", "final-name-close", "final-name-other-object",
  "release",
] as const);
export type WindowsRouteStagingCreationHelperStage = (typeof WINDOWS_ROUTE_STAGING_CREATION_HELPER_STAGES)[number];

const SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ------------------------------------------------------------------- types */

export type WindowsRouteStagingCreationRefusal =
  /** Not a Windows host: this proof never runs anywhere else. */
  | "unsupported-platform"
  /** The deadline, interpreter, environment, root, launch id, or bytes are not acceptable; nothing started. */
  | "invalid-request"
  /** A helper record was malformed, out of order, duplicated, or did not classify; no further edge was authorized. */
  | "unprovable"
  /** The helper itself refused (its closed stage and kernel code are returned). */
  | "helper-refused"
  /** The end-to-end deadline expired before a result could be proven. */
  | "deadline"
  /** The caller's signal aborted the proof; no later edge was authorized and a started helper was terminated. */
  | "cancelled";

/**
 * Where an object this proof may have created was left. Never deleted:
 * - `untouched`: the create edge was never authorized, or the helper's closed
 *   record says nothing was created.
 * - `retained-staging` / `retained-final`: the helper's closed record says
 *   its own created file was left at the staging / final name.
 * - `uncertain`: the create edge was authorized and no closed record settled
 *   the outcome; the owned fixture must be treated conservatively.
 */
export type WindowsRouteStagingCreationFixtureState = "untouched" | "retained-staging" | "retained-final" | "uncertain";

/** The full native identity observed through the creation-held handle. */
export interface WindowsRouteStagingCreationIdentity {
  /** 64-bit volume serial (`FILE_ID_INFO.VolumeSerialNumber`), decimal. */
  readonly volumeSerial: string;
  /** 128-bit `FILE_ID_INFO.FileId`, 32 lowercase hex digits. */
  readonly fileId: string;
}

export type WindowsRouteStagingCreationResult =
  | {
    readonly status: "published";
    /** The identity held continuously from creation through publication. */
    readonly identity: WindowsRouteStagingCreationIdentity;
    readonly byteLength: number;
    /** The exact published name (fixture root + final name). */
    readonly finalPath: string;
  }
  | {
    readonly status: "refused";
    readonly reason: WindowsRouteStagingCreationRefusal;
    readonly fixture: WindowsRouteStagingCreationFixtureState;
    /** Present for `helper-refused` (and when a closed refusal record arrived for another reason). */
    readonly helperStage?: WindowsRouteStagingCreationHelperStage;
    /**
     * The failing kernel call's code, 8 lowercase hex digits: the exact
     * NTSTATUS for the ntdll create/rename, a best-effort (diagnostic only)
     * last error for other calls.
     */
    readonly kernelCode?: string;
  };

export interface WindowsRouteStagingCreationRequest {
  /**
   * The proved private fixture root: a strict canonical drive path (uppercase
   * drive, no UNC/device form, no `.`/`..`, no trailing dot or space, no
   * reserved device stem or stream), never a drive root.
   */
  readonly fixtureRoot: string;
  /** 32 lowercase hex digits; the staging name is `<id>.stage`, the final name `<id>.json`. */
  readonly launchId: string;
  /** 1 to {@link WINDOWS_ROUTE_STAGING_CREATION_MAX_BYTES} bytes, written exactly once. */
  readonly bytes: Uint8Array;
}

export interface WindowsRouteStagingCreationOptions {
  /** Required end-to-end budget in whole milliseconds, fixed at entry. */
  readonly deadlineMs: number;
  /** Trusted absolute System32 Windows PowerShell 5.1 path from the caller's resolver. */
  readonly powershellPath: string;
  /** The helper's exact allowlisted spawn environment. */
  readonly helperEnvironment: Readonly<Record<string, string>>;
  /** Optional cancellation; it never makes a proof succeed. */
  readonly signal?: AbortSignal;
}

export type WindowsRouteStagingCreationSpawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/** A deliberately wrong authorization, for proving the helper refuses it. */
export type WindowsRouteStagingCreationAuthorizationFault =
  /** Send nothing at this edge and end stdin (EOF before the edge). */
  | "omit"
  /** Re-send the previous edge's exact authorization line instead (duplicate). Not valid at `CREATE`. */
  | "duplicate-previous"
  /** Send this edge's digest labelled with the next edge's name. Not valid at `PUBLISH`. */
  | "wrong-edge"
  /** Send a digest over a stale body (the previous record, or another nonce at `CREATE`). */
  | "stale-digest"
  /** Send this edge's exact digest WITHOUT its LF terminator, then end stdin (EOF mid-frame). */
  | "unterminated";

/**
 * Test-only seams; production callers pass none. They observe, delay, or
 * make an authorization WRONG; none can produce a valid authorization for an
 * unclassified record or skip a check.
 */
export interface WindowsRouteStagingCreationProbe {
  readonly spawn?: WindowsRouteStagingCreationSpawn;
  /** Pause the helper (holding every handle) after creation or after the publish authorization. */
  readonly stall?: {
    readonly at: "after-create" | "before-publish";
    readonly ms: number;
    /** Sleep until `ms` after the absolute cutoff instead (a delay only: the helper still refuses past the cutoff). */
    readonly afterCutoff?: boolean;
  };
  /** Called once when the helper reports its stall point on stderr. */
  readonly onStall?: () => void;
  /** Observe each classified record's evidence before its edge is authorized. */
  readonly observeRecord?: (kind: "CHAIN" | "PROTECTED" | "STAGED", evidence: readonly WindowsAclDescriptorEvidence[]) => void;
  /** Replace one edge's authorization with a wrong one. */
  readonly authorizationFault?: { readonly edge: WindowsRouteStagingCreationEdge; readonly mode: WindowsRouteStagingCreationAuthorizationFault };
  /** Monotonic clock in milliseconds (production: `performance.now`). */
  readonly now?: () => number;
  /** Platform branch (production: `process.platform`). */
  readonly platform?: NodeJS.Platform;
}

/* ------------------------------------------------------------------ scripts */

/**
 * Fixed command-line bootstrap (the attach-route reader's, with this helper's
 * frame magic). ConstrainedLanguage exits before any .NET call; no byte is
 * ever written to stdout here. `$BootIn` stays open: the source reads its
 * authorization lines from the same reader.
 */
export const WINDOWS_ROUTE_STAGING_CREATION_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function RsBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$RsBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){RsBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){RsBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-WRS1 ([0-9]{8})\n$')
if(-not $BootM.Success){RsBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){RsBootFail 54}
if($BootLen -ne __SRC_LEN__){RsBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){RsBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){RsBootFail 51}
if($BootTask.Result -ne $BootLen){RsBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){RsBootFail 57}
try{$RsBlock=[ScriptBlock]::Create($BootText)}catch{RsBootFail 58}
}catch{RsBootFail 59}
if($null -eq $RsBlock){RsBootFail 59}
$BootText=$null;$BootSrc=$null
. $RsBlock
`;

/**
 * The helper body; travels only as the startup frame. Paths and names are
 * base64 UTF-16LE and the payload base64 (the source stays ASCII and nothing
 * is quoted). PowerShell 5.1 syntax only. Stdout carries only `RsLine`
 * records. Access masks: chain `0x1200A1` = READ_CONTROL | SYNCHRONIZE |
 * FILE_READ_ATTRIBUTES | FILE_TRAVERSE | FILE_LIST_DIRECTORY; staging
 * `0x130083` = SYNCHRONIZE | READ_CONTROL | DELETE | FILE_READ_ATTRIBUTES |
 * FILE_WRITE_DATA | FILE_READ_DATA (no WRITE_DAC, WRITE_OWNER, or attribute
 * write); final-name corroboration `0x80` = FILE_READ_ATTRIBUTES only.
 */
export const WINDOWS_ROUTE_STAGING_CREATION_SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$Z=[IntPtr]::Zero;$K=$null;$A=$null;$T=$null;$Trapped=$false
$Retained='none';$Code='00000000';$LocalSd=[IntPtr]::Zero
$Owned=[Collections.Generic.List[IntPtr]]::new();$Heap=[Collections.Generic.List[IntPtr]]::new()
$Clock=[Diagnostics.Stopwatch]::StartNew();$Budget=__BUDGET_MS__;$CutoffMs=[double]'__CUTOFF_MS__'
function RsNowMs{[double][Diagnostics.Stopwatch]::GetTimestamp()*1000.0/[double][Diagnostics.Stopwatch]::Frequency}
function RsLeft{$a=[double]($Budget-$Clock.ElapsedMilliseconds);$b=$CutoffMs-(RsNowMs);[int][Math]::Floor([Math]::Min($a,$b))}
$RsOut=[Console]::OpenStandardOutput()
function RsLine([string]$line){$b=[Text.Encoding]::ASCII.GetBytes('PRG-WRS1 '+$Nonce+' '+$line+[char]10);$RsOut.Write($b,0,$b.Length);$RsOut.Flush()}
function RsRelease{$ok=$true;foreach($h in @($Owned.ToArray())){try{if(-not $K::CloseHandle($h)){$ok=$false}}catch{$ok=$false}};$Owned.Clear();foreach($m in @($Heap.ToArray())){try{[Runtime.InteropServices.Marshal]::FreeHGlobal($m)}catch{}};$Heap.Clear();if($script:LocalSd -ne $Z){try{[void]$K::LocalFree($script:LocalSd)}catch{};$script:LocalSd=$Z};$ok}
function RsRefuse([string]$stage){[void](RsRelease);try{RsLine ('REFUSED '+$stage+' RETAINED='+$script:Retained+' CODE='+$script:Code)}catch{};exit ($FailBase+1)}
trap{if($Trapped){exit ($FailBase+2)};$script:Trapped=$true;RsRefuse 'unexpected'}
function RsDeadline{if((RsNowMs) -ge $CutoffMs -or $Clock.ElapsedMilliseconds -ge $Budget){RsRefuse 'deadline'}}
function RsStall([string]$at){if('__STALL_AT__' -ceq $at){[Console]::Error.WriteLine('__STALL_MARKER__');[Console]::Error.Flush();$ms=[double]__STALL_MS__;if('__STALL_FROM_CUTOFF__' -ceq '1'){$ms+=[Math]::Max(0.0,$CutoffMs-(RsNowMs))};[Threading.Thread]::Sleep([int][Math]::Ceiling($ms));RsDeadline}}
function RsS([string]$b){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b))}
function RsW([string]$s){,([Text.Encoding]::Unicode.GetBytes($s+[char]0))}
function RsErr{'{0:x8}' -f [Runtime.InteropServices.Marshal]::GetLastWin32Error()}
function RsHex([byte[]]$b){-join($b|%{$_.ToString('x2')})}
function RsSha([string]$s){$sha=[Security.Cryptography.SHA256]::Create();try{RsHex $sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($s))}finally{$sha.Dispose()}}
function RsB64Json($o){[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $o -Compress -Depth 6)))}
function RsFacts([IntPtr]$h){try{$b=[byte[]]::new(52);if(-not $K::GetFileInformationByHandle($h,$b)){return $null};@{A=[BitConverter]::ToUInt32($b,0);B=[string][BitConverter]::ToInt64($b,4);V=[string][BitConverter]::ToUInt32($b,28);S=[string](([uint64][BitConverter]::ToUInt32($b,32) -shl 32) -bor [uint64][BitConverter]::ToUInt32($b,36));L=[BitConverter]::ToUInt32($b,40)}}catch{return $null}}
function RsFinal([IntPtr]$h){try{$nb=[byte[]]::new(2048);$cnt=$K::GetFinalPathNameByHandleW($h,$nb,1024,0);if($cnt -le 0 -or $cnt -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($nb,0,$cnt*2)}catch{return $null}}
function RsId([IntPtr]$h){try{$y=[byte[]]::new(24);if(-not $K::GetFileInformationByHandleEx($h,18,$y,24)){return $null};$hex=-join($y[8..23]|%{$_.ToString('x2')});if($hex -ceq ('0'*32) -or $hex -ceq ('f'*32)){return $null};([string][BitConverter]::ToUInt64($y,0))+':'+$hex}catch{return $null}}
function RsFs([IntPtr]$h){try{$nb=[byte[]]::new(522);$s=[int[]]::new(1);$m=[int[]]::new(1);$fl=[int[]]::new(1);if(-not $K::GetVolumeInformationByHandleW($h,$null,0,$s,$m,$fl,$nb,261)){return $null};[Text.Encoding]::Unicode.GetString($nb).Split([char]0)[0]}catch{return $null}}
function RsSd([IntPtr]$h){$o=[IntPtr[]]::new(1);$g=[IntPtr[]]::new(1);$d=[IntPtr[]]::new(1);$q=[IntPtr[]]::new(1);$p=[IntPtr[]]::new(1);if($A::GetSecurityInfo($h,1,7,$o,$g,$d,$q,$p) -ne 0 -or $p[0] -eq $Z){return $null};try{$cnt=$A::GetSecurityDescriptorLength($p[0]);if($cnt -le 0 -or $cnt -gt 65536){return $null};$bytes=[byte[]]::new($cnt);[Runtime.InteropServices.Marshal]::Copy($p[0],$bytes,0,$cnt);[Convert]::ToBase64String($bytes)}finally{[void]$K::LocalFree($p[0])}}
function RsReadAll([IntPtr]$h,[int]$len){$dst=[byte[]]::new($len);$done=0;while($done -lt $len){RsDeadline;$want=$len-$done;$chunk=[byte[]]::new($want);$ov=[byte[]]::new(32);[BitConverter]::GetBytes([uint32]$done).CopyTo($ov,16);$got=[int[]]::new(1);if(-not $K::ReadFile($h,$chunk,$want,$got,$ov)){return $null};if($got[0] -le 0 -or $got[0] -gt $want){return $null};[Array]::Copy($chunk,0,$dst,$done,$got[0]);$done+=$got[0]};,$dst}
function RsSameBytes([byte[]]$x,[byte[]]$y){if($null -eq $x -or $null -eq $y -or $x.Length -ne $y.Length){return $false};for($i=0;$i -lt $x.Length;$i++){if($x[$i] -ne $y[$i]){return $false}};$true}
function RsEvidence([string]$sd64,[bool]$isDir,[int64]$len,[bool]$parentExists){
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
function RsAwait([string]$edge,[string]$line){RsDeadline;$sb=[Text.StringBuilder]::new();$one=[char[]]::new(1);while($true){$left=RsLeft;if($left -le 0){RsRefuse 'deadline'};$task=$BootIn.ReadAsync($one,0,1);if(-not $task.Wait($left)){RsRefuse 'auth-timeout'};if($task.Result -ne 1){RsRefuse 'auth-eof'};if($one[0] -eq [char]10){break};if($sb.Length -ge 96){RsRefuse 'auth-mismatch'};[void]$sb.Append($one[0])};$got=$sb.ToString();$want='AUTH '+$edge+' '+(RsSha ($edge+[char]10+$Nonce+[char]10+$line));if(-not [string]::Equals($got,$want,[StringComparison]::Ordinal)){RsRefuse 'auth-mismatch'};RsDeadline}
function RsChainSame{for($i=0;$i -lt $Count;$i++){$f=RsFacts $Hs[$i];$id=RsId $Hs[$i];$sd=RsSd $Hs[$i];$p=$F0[$i];if($null -eq $f -or $null -eq $id -or $null -eq $sd){return 'chain-recheck'};if($f.A -ne $p.A -or $f.V -cne $p.V -or $f.L -ne $p.L -or $f.B -cne $p.B -or $id -cne $I0[$i]){return 'chain-identity-changed'};if($sd -cne $D0[$i]){return 'chain-descriptor-changed'};if(-not [string]::Equals((RsFinal $Hs[$i]),$Names[$i],[StringComparison]::Ordinal)){return 'chain-final-path-changed'}};return $null}
function RsFileSame([string]$path,[string]$size){$f=RsFacts $H;$id=RsId $H;$sd=RsSd $H;if($null -eq $f -or $null -eq $id -or $null -eq $sd){return 'file-recheck'};if($id -cne $Fid -or $f.B -cne $Fb -or $f.L -ne 1 -or ($f.A -band 0x450) -ne 0 -or $f.V -cne $Vol){return 'file-identity-changed'};if($f.S -cne $size){return 'file-size-changed'};if($sd -cne $Fsd){return 'file-descriptor-changed'};if(-not [string]::Equals((RsFinal $H),$path,[StringComparison]::Ordinal)){return 'file-final-path-changed'};return $null}
function RsGate([string]$path,[string]$size){$r=RsChainSame;if($null -ne $r){RsRefuse $r};if($path -cne ''){$r=RsFileSame $path $size;if($null -ne $r){RsRefuse $r}};RsDeadline}
if($PSVersionTable.PSVersion.Major -ne 5){RsRefuse 'ps-version'}
if([IntPtr]::Size -ne 8 -or -not [Environment]::Is64BitOperatingSystem){RsRefuse 'bitness'}
try{
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgRs'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$Mod=$Asm.DefineDynamicModule('PrgRs')
$KB=$Mod.DefineType('PrgRsK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$AB=$Mod.DefineType('PrgRsA',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$TB=$Mod.DefineType('PrgRsT',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute]
$DC=$DI.GetConstructor([Type[]]@([string]))
$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function RsDef($tb,[string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$tb.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TJ=[int[]];$TP=[IntPtr[]]
RsDef $KB 'kernel32.dll' 'CreateFileW' $TI @($TY,$TN,$TN,$TI,$TN,$TN,$TI)
RsDef $KB 'kernel32.dll' 'GetDriveTypeW' $TN @($TY)
RsDef $KB 'kernel32.dll' 'GetFileInformationByHandle' $TF @($TI,$TY)
RsDef $KB 'kernel32.dll' 'GetFileInformationByHandleEx' $TF @($TI,$TN,$TY,$TN)
RsDef $KB 'kernel32.dll' 'GetVolumeInformationByHandleW' $TF @($TI,$TY,$TN,$TJ,$TJ,$TJ,$TY,$TN)
RsDef $KB 'kernel32.dll' 'GetFileType' $TN @($TI)
RsDef $KB 'kernel32.dll' 'GetFinalPathNameByHandleW' $TN @($TI,$TY,$TN,$TN)
RsDef $KB 'kernel32.dll' 'ReadFile' $TF @($TI,$TY,$TN,$TJ,$TY)
RsDef $KB 'kernel32.dll' 'WriteFile' $TF @($TI,$TY,$TN,$TJ,$TY)
RsDef $KB 'kernel32.dll' 'FlushFileBuffers' $TF @($TI)
RsDef $KB 'kernel32.dll' 'CloseHandle' $TF @($TI)
RsDef $KB 'kernel32.dll' 'LocalFree' $TI @($TI)
RsDef $AB 'advapi32.dll' 'GetSecurityInfo' $TN @($TI,$TN,$TN,$TP,$TP,$TP,$TP,$TP)
RsDef $AB 'advapi32.dll' 'GetSecurityDescriptorLength' $TN @($TI)
RsDef $AB 'advapi32.dll' 'ConvertStringSecurityDescriptorToSecurityDescriptorW' $TF @($TY,$TN,$TP,$TJ)
RsDef $TB 'ntdll.dll' 'NtCreateFile' $TN @($TP,$TN,$TY,$TY,$TI,$TN,$TN,$TN,$TN,$TI,$TN)
RsDef $TB 'ntdll.dll' 'NtSetInformationFile' $TN @($TI,$TY,$TY,$TN,$TN)
$K=$KB.CreateType();$A=$AB.CreateType();$T=$TB.CreateType()
}catch{RsRefuse 'interop-define'}
$Chain=@(__CHAIN__);$Count=$Chain.Count
$StageName=RsS '__STAGE__';$FinalName=RsS '__FINAL__';$Payload=[Convert]::FromBase64String('__PAYLOAD__')
if($Count -lt 2 -or $Count -gt __MAX_CHAIN__ -or $Payload.Length -lt 1 -or $Payload.Length -gt __MAX_BYTES__){RsRefuse 'chain'}
$Sid=[string][Security.Principal.WindowsIdentity]::GetCurrent().User.Value
RsDeadline
if($K::GetDriveTypeW((RsW (RsS $Chain[0]))) -ne 3){RsRefuse 'nonlocal-volume'}
$Hs=[IntPtr[]]::new($Count);$Names=[string[]]::new($Count);$F0=[object[]]::new($Count);$I0=[string[]]::new($Count);$D0=[string[]]::new($Count);$Vol=$null
for($ix=0;$ix -lt $Count;$ix++){
$want='\\?\'+(RsS $Chain[$ix]);$Names[$ix]=$want
$h=$K::CreateFileW((RsW $want),0x1200A1,3,$Z,3,0x02200000,$Z);$Code=RsErr
if($h.ToInt64() -eq -1 -or $h -eq $Z){RsRefuse 'chain-open'}
$Code='00000000';$Owned.Add($h);$Hs[$ix]=$h
$f=RsFacts $h;if($null -eq $f){RsRefuse 'chain-facts'}
if($ix -eq 0){$Vol=$f.V}
if($f.V -cne $Vol){RsRefuse 'chain-volume'}
if(($f.A -band 0x400) -ne 0){RsRefuse 'chain-reparse'}
if(($f.A -band 0x10) -eq 0){RsRefuse 'chain-kind'}
if(-not [string]::Equals((RsFinal $h),$want,[StringComparison]::Ordinal)){RsRefuse 'chain-final-path'}
$id=RsId $h;if($null -eq $id){RsRefuse 'chain-file-id'}
$sd=RsSd $h;if($null -eq $sd){RsRefuse 'chain-descriptor'}
$F0[$ix]=$f;$I0[$ix]=$id;$D0[$ix]=$sd
RsDeadline
}
$RootH=$Hs[$Count-1];$RootName=$Names[$Count-1]
if((RsFs $RootH) -cne 'NTFS'){RsRefuse 'filesystem'}
$Ev=[object[]]::new($Count)
for($ix=0;$ix -lt $Count;$ix++){$e=RsEvidence $D0[$ix] $true 0 ($ix -gt 0);if($null -eq $e){RsRefuse 'evidence'};$Ev[$ix]=$e}
$Line='CHAIN SID='+$Sid+' EV='+(RsB64Json $Ev)
RsLine $Line
RsAwait 'CREATE' $Line
RsGate '' ''
$Sdp=[IntPtr[]]::new(1);$Sdl=[int[]]::new(1)
$ok=$A::ConvertStringSecurityDescriptorToSecurityDescriptorW((RsW ('O:'+$Sid+'D:P(A;;FA;;;'+$Sid+')(A;;FA;;;SY)(A;;FA;;;BA)')),1,$Sdp,$Sdl);$Code=RsErr
if(-not $ok -or $Sdp[0] -eq $Z){RsRefuse 'descriptor-build'}
$Code='00000000';$LocalSd=$Sdp[0]
$Nm=[Text.Encoding]::Unicode.GetBytes($StageName)
$Nb=[Runtime.InteropServices.Marshal]::AllocHGlobal($Nm.Length+2);$Heap.Add($Nb)
[Runtime.InteropServices.Marshal]::Copy($Nm,0,$Nb,$Nm.Length);[Runtime.InteropServices.Marshal]::WriteInt16($Nb,$Nm.Length,[int16]0)
$Us=[Runtime.InteropServices.Marshal]::AllocHGlobal(16);$Heap.Add($Us)
[Runtime.InteropServices.Marshal]::WriteInt16($Us,0,[int16]$Nm.Length);[Runtime.InteropServices.Marshal]::WriteInt16($Us,2,[int16]($Nm.Length+2));[Runtime.InteropServices.Marshal]::WriteInt32($Us,4,0);[Runtime.InteropServices.Marshal]::WriteIntPtr($Us,8,$Nb)
$Oa=[byte[]]::new(48)
[BitConverter]::GetBytes([int32]48).CopyTo($Oa,0);[BitConverter]::GetBytes($RootH.ToInt64()).CopyTo($Oa,8);[BitConverter]::GetBytes($Us.ToInt64()).CopyTo($Oa,16);[BitConverter]::GetBytes([int32]0x40).CopyTo($Oa,24);[BitConverter]::GetBytes($LocalSd.ToInt64()).CopyTo($Oa,32)
$Io=[byte[]]::new(16);$Hout=[IntPtr[]]::new(1)
RsDeadline
$St=$T::NtCreateFile($Hout,0x130083,$Oa,$Io,$Z,0x80,0,2,0x200060,$Z,0)
$Code='{0:x8}' -f $St
$H=$Hout[0]
if($St -ge 0 -and $H -ne $Z -and $H.ToInt64() -ne -1){$Owned.Add($H);$Retained='staging'}
if($St -eq -1073741771){RsRefuse 'create-collision'}
if($St -ne 0 -or $Retained -cne 'staging'){RsRefuse 'create'}
if([BitConverter]::ToInt64($Io,8) -ne 2){RsRefuse 'create-disposition'}
$Code='00000000'
$Stage=$RootName+'\'+$StageName;$Final=$RootName+'\'+$FinalName
$f=RsFacts $H;if($null -eq $f){RsRefuse 'file-facts'}
if(($f.A -band 0x450) -ne 0 -or $f.L -ne 1 -or $K::GetFileType($H) -ne 1 -or $f.S -cne '0'){RsRefuse 'file-kind'}
if($f.V -cne $Vol){RsRefuse 'file-volume'}
if(-not [string]::Equals((RsFinal $H),$Stage,[StringComparison]::Ordinal)){RsRefuse 'file-final-path'}
$Fid=RsId $H;if($null -eq $Fid){RsRefuse 'file-id'}
if($Fid.Split(':')[0] -cne $I0[$Count-1].Split(':')[0]){RsRefuse 'file-volume'}
$Fsd=RsSd $H;if($null -eq $Fsd){RsRefuse 'file-descriptor'}
$Fb=$f.B
RsStall 'after-create'
$e=RsEvidence $Fsd $false 0 $true;if($null -eq $e){RsRefuse 'evidence'}
$Line='PROTECTED ID='+$Fid+' EV='+(RsB64Json $e)
RsLine $Line
RsAwait 'WRITE' $Line
RsGate $Stage '0'
$Ov=[byte[]]::new(32);$Got=[int[]]::new(1)
RsDeadline
$ok=$K::WriteFile($H,$Payload,$Payload.Length,$Got,$Ov);$Code=RsErr
if(-not $ok){RsRefuse 'write'}
$Code='00000000'
if($Got[0] -ne $Payload.Length){RsRefuse 'write-short'}
RsDeadline
$ok=$K::FlushFileBuffers($H);$Code=RsErr
if(-not $ok){RsRefuse 'flush'}
$Code='00000000';$Size=[string]$Payload.Length
RsGate $Stage $Size
if(-not (RsSameBytes (RsReadAll $H $Payload.Length) $Payload)){RsRefuse 'readback'}
$e=RsEvidence $Fsd $false $Payload.Length $true;if($null -eq $e){RsRefuse 'evidence'}
$Line='STAGED ID='+$Fid+' SIZE='+$Size+' EV='+(RsB64Json $e)
RsLine $Line
RsAwait 'PUBLISH' $Line
RsStall 'before-publish'
RsGate $Stage $Size
$Fn=[Text.Encoding]::Unicode.GetBytes($FinalName);$Ri=[byte[]]::new(24+$Fn.Length)
[BitConverter]::GetBytes([int32]$Fn.Length).CopyTo($Ri,16);[Array]::Copy($Fn,0,$Ri,20,$Fn.Length)
$Io2=[byte[]]::new(16)
RsDeadline
$St=$T::NtSetInformationFile($H,$Io2,$Ri,$Ri.Length,10)
$Code='{0:x8}' -f $St
if($St -eq -1073741771){RsRefuse 'rebind-collision'}
if($St -ne 0){RsRefuse 'rename'}
$Code='00000000';$Retained='final'
RsGate $Final $Size
$H2=$K::CreateFileW((RsW $Final),0x80,7,$Z,3,0x00200000,$Z);$Code=RsErr
if($H2.ToInt64() -eq -1 -or $H2 -eq $Z){RsRefuse 'final-name-open'}
$Code='00000000';$Owned.Add($H2)
$Id2=RsId $H2;$Fin2=RsFinal $H2;$F2=RsFacts $H2
$ok=$K::CloseHandle($H2);[void]$Owned.Remove($H2)
if(-not $ok){RsRefuse 'final-name-close'}
if($null -eq $Id2 -or $null -eq $F2 -or $Id2 -cne $Fid -or $F2.B -cne $Fb -or -not [string]::Equals($Fin2,$Final,[StringComparison]::Ordinal)){RsRefuse 'final-name-other-object'}
if(-not (RsSameBytes (RsReadAll $H $Payload.Length) $Payload)){RsRefuse 'readback'}
RsGate $Final $Size
$e=RsEvidence $Fsd $false $Payload.Length $true;if($null -eq $e){RsRefuse 'evidence'}
$Line='PUBLISHED ID='+$Fid+' SIZE='+$Size+' EV='+(RsB64Json $e)
if(-not (RsRelease)){RsRefuse 'release'}
RsLine $Line
exit 0
`;

/* -------------------------------------------------------------- rendering */

function render(template: string, values: Readonly<Record<string, string>>): string {
  const used = new Set<string>();
  const out = template.replace(/__([A-Z0-9_]+)__/gu, (match, key: string) => {
    const value = values[key];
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

const LAUNCH_ID_PATTERN = /^[0-9a-f]{32}$/u;

/** The exact controlled names and chain for one request, or `null`. Lexical only. */
export interface WindowsRouteStagingCreationPlan {
  /** Drive root .. fixture root, inclusive. */
  readonly chain: readonly string[];
  readonly stagingName: string;
  readonly finalName: string;
  readonly finalPath: string;
}

/**
 * The plan for one request, or `null`: the fixture root must be a strict
 * canonical drive path that is not a drive root (the transcript reader's
 * lexical rule, applied to the final path so the root itself is included),
 * and the names are exactly `<launchId>.stage` and `<launchId>.json`. Short
 * names, case variants, and aliases pass this lexical check only to be
 * refused by the helper's exact final-path checks.
 */
export function planWindowsRouteStagingCreation(fixtureRoot: unknown, launchId: unknown): WindowsRouteStagingCreationPlan | null {
  if (typeof fixtureRoot !== "string" || typeof launchId !== "string" || !LAUNCH_ID_PATTERN.test(launchId)) return null;
  const stagingName = `${launchId}.stage`;
  const finalName = `${launchId}.json`;
  const finalPath = win32.join(fixtureRoot, finalName);
  if (win32.join(fixtureRoot, stagingName) !== `${fixtureRoot}\\${stagingName}` || finalPath !== `${fixtureRoot}\\${finalName}`) return null;
  const finalAncestors = windowsClaudeTranscriptAncestors(finalPath);
  const stagingAncestors = windowsClaudeTranscriptAncestors(`${fixtureRoot}\\${stagingName}`);
  if (finalAncestors === null || stagingAncestors === null) return null;
  // `finalAncestors` is drive root .. fixture root; the root must be its last
  // entry and must not be the drive root itself.
  if (finalAncestors.length < 2 || finalAncestors[finalAncestors.length - 1] !== fixtureRoot) return null;
  if (finalAncestors.length > MAX_CHAIN) return null;
  return Object.freeze({ chain: Object.freeze([...finalAncestors]), stagingName, finalName, finalPath });
}

export interface WindowsRouteStagingCreationLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly startupFrame: Buffer;
  readonly source: string;
}

/** Render the exact helper launch (pure; no spawn). */
export function buildWindowsRouteStagingCreationLaunch(
  powershellPath: string,
  plan: WindowsRouteStagingCreationPlan,
  bytes: Uint8Array,
  budgetMs: number,
  nonce: string,
  stall: WindowsRouteStagingCreationProbe["stall"],
  cutoffMs: number,
): WindowsRouteStagingCreationLaunch {
  if (typeof cutoffMs !== "number" || !Number.isFinite(cutoffMs) || cutoffMs <= 0) throw new Error("cutoff");
  const stallAt = stall === undefined ? "" : stall.at;
  const stallMs = stall === undefined ? 0 : stall.ms;
  if (stallAt !== "" && stallAt !== "after-create" && stallAt !== "before-publish") throw new Error("stall point");
  if (!Number.isSafeInteger(stallMs) || stallMs < 0 || stallMs > 600_000) throw new Error("stall ms");
  if (!/^[0-9a-f]{32}$/u.test(nonce)) throw new Error("nonce");
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1) throw new Error("budget");
  const source = render(WINDOWS_ROUTE_STAGING_CREATION_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_ROUTE_STAGING_CREATION_FAIL_BASE),
    BUDGET_MS: String(budgetMs),
    CUTOFF_MS: cutoffMs.toFixed(3),
    STALL_AT: stallAt,
    STALL_MS: String(stallMs),
    STALL_FROM_CUTOFF: stall?.afterCutoff === true ? "1" : "0",
    STALL_MARKER: WINDOWS_ROUTE_STAGING_CREATION_STALL_MARKER,
    CHAIN: plan.chain.map((path) => `'${utf16Base64(path)}'`).join(","),
    STAGE: utf16Base64(plan.stagingName),
    FINAL: utf16Base64(plan.finalName),
    PAYLOAD: Buffer.from(bytes).toString("base64"),
    MAX_CHAIN: String(MAX_CHAIN),
    MAX_BYTES: String(WINDOWS_ROUTE_STAGING_CREATION_MAX_BYTES),
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_ROUTE_STAGING_CREATION_BOOT_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const bootstrap = render(WINDOWS_ROUTE_STAGING_CREATION_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_ROUTE_STAGING_CREATION_FAIL_BASE),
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

/** The exact authorization line for one edge over one record body. */
export function windowsRouteStagingCreationAuthorization(edge: WindowsRouteStagingCreationEdge, nonce: string, body: string): string {
  return `AUTH ${edge} ${createHash("sha256").update(`${edge}\n${nonce}\n${body}`, "ascii").digest("hex")}`;
}

const RECORD_LINE = /^PRG-WRS1 ([0-9a-f]{32}) ([ -~]*)$/u;
const BASE64 = "[A-Za-z0-9+/]*={0,2}";
const ID = "(0|[1-9][0-9]{0,19}):([0-9a-f]{32})";
const SIZE = "([1-9][0-9]{0,9})";
const CHAIN_RECORD = new RegExp(`^CHAIN SID=(S-1-[0-9]+(?:-[0-9]+){1,15}) EV=(${BASE64})$`, "u");
const PROTECTED_RECORD = new RegExp(`^PROTECTED ID=${ID} EV=(${BASE64})$`, "u");
const STAGED_RECORD = new RegExp(`^STAGED ID=${ID} SIZE=${SIZE} EV=(${BASE64})$`, "u");
const PUBLISHED_RECORD = new RegExp(`^PUBLISHED ID=${ID} SIZE=${SIZE} EV=(${BASE64})$`, "u");
const REFUSED_RECORD = /^REFUSED ([a-z][a-z-]{0,40}) RETAINED=(none|staging|final) CODE=([0-9a-f]{8})$/u;
const U64_MAX = (1n << 64n) - 1n;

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

function identityOf(serial: string, fileId: string): WindowsRouteStagingCreationIdentity | null {
  if (BigInt(serial) > U64_MAX || /^(?:0{32}|f{32})$/u.test(fileId)) return null;
  return Object.freeze({ volumeSerial: serial, fileId });
}

/** The chain evidence classified by role, or `null`. */
export function classifyWindowsRouteStagingChain(
  evidence: unknown, sid: string, chainLength: number,
): WindowsAclDescriptorEvidence[] | null {
  if (!Array.isArray(evidence) || evidence.length !== chainLength) return null;
  const parsed: WindowsAclDescriptorEvidence[] = [];
  for (const [index, entry] of evidence.entries()) {
    const item = parseWindowsAclDescriptorEvidence(entry);
    if (item === null || !item.isDirectory || item.isReparsePoint || item.parentExists !== (index > 0)) return null;
    const refusals = index < chainLength - 1
      ? [classifyReplacementProtectedAncestorAclEvidence(item, sid)]
      : [classifyOwnerControlledAclEvidence(item, sid), classifyPrivateDescriptorEvidence(item, sid, "dir")];
    if (refusals.some((reason) => reason !== null)) return null;
    parsed.push(item);
  }
  return parsed;
}

/** One staging-file descriptor evidence record classified private, or `null`. */
export function classifyWindowsRouteStagingFile(evidence: unknown, sid: string, length: number): WindowsAclDescriptorEvidence | null {
  const item = parseWindowsAclDescriptorEvidence(evidence);
  if (item === null || item.isDirectory || item.isReparsePoint || item.fileLength !== length) return null;
  return classifyPrivateDescriptorEvidence(item, sid, "file") === null ? item : null;
}

/** Descriptor equality ignoring the file length (the helper also compares the raw bytes). */
function sameDescriptor(left: WindowsAclDescriptorEvidence, right: WindowsAclDescriptorEvidence): boolean {
  return JSON.stringify({ ...left, fileLength: 0 }) === JSON.stringify({ ...right, fileLength: 0 });
}

/* ------------------------------------------------------------------ prover */

/** The system-wide monotonic clock in milliseconds (QueryPerformanceCounter on Windows). */
export function hrtimeMs(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

const productionSpawn: WindowsRouteStagingCreationSpawn = (file, args, options) => nodeSpawn(file, [...args], options);

function cleanupReserveMs(deadlineMs: number): number {
  return Math.min(400, Math.floor(deadlineMs / 4));
}

function isEnvironment(value: unknown): value is Readonly<Record<string, string>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.values(value).every((entry) => typeof entry === "string");
}

function validFault(fault: WindowsRouteStagingCreationProbe["authorizationFault"]): boolean {
  if (fault === undefined) return true;
  if (typeof fault !== "object" || fault === null || !WINDOWS_ROUTE_STAGING_CREATION_EDGES.includes(fault.edge)) return false;
  if (fault.mode === "duplicate-previous") return fault.edge !== "CREATE";
  if (fault.mode === "wrong-edge") return fault.edge !== "PUBLISH";
  return fault.mode === "omit" || fault.mode === "stale-digest" || fault.mode === "unterminated";
}

/**
 * Create, protect, write, and publish ONE controlled file under the proved
 * fixture root through one creation-held handle, or refuse. Never throws,
 * never touches the filesystem from Node, never deletes, and resolves no
 * later than the deadline fixed at entry.
 */
export function proveWindowsRouteStagingCreation(
  request: WindowsRouteStagingCreationRequest,
  options: WindowsRouteStagingCreationOptions,
  probe: WindowsRouteStagingCreationProbe = {},
): Promise<WindowsRouteStagingCreationResult> {
  const now = probe.now ?? (() => performance.now());
  const startedAt = now();
  const refused = (reason: WindowsRouteStagingCreationRefusal): Promise<WindowsRouteStagingCreationResult> =>
    Promise.resolve({ status: "refused", reason, fixture: "untouched" });
  if ((probe.platform ?? process.platform) !== "win32") return refused("unsupported-platform");
  const opts = typeof options === "object" && options !== null ? options : undefined;
  const deadlineMs = opts?.deadlineMs;
  if (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs)
    || deadlineMs < 1 || deadlineMs > WINDOWS_ROUTE_STAGING_CREATION_MAX_DEADLINE_MS) {
    return refused("invalid-request");
  }
  const cancel = opts?.signal;
  if (cancel !== undefined && !(cancel instanceof AbortSignal)) return refused("invalid-request");
  if (cancel?.aborted === true) return refused("cancelled");
  if (!validFault(probe.authorizationFault)) return refused("invalid-request");
  const deadlineAt = startedAt + deadlineMs;
  const killAt = deadlineAt - cleanupReserveMs(deadlineMs);
  const nonce = randomBytes(16).toString("hex");
  let launch: WindowsRouteStagingCreationLaunch;
  let plan: WindowsRouteStagingCreationPlan;
  let env: Readonly<Record<string, string>>;
  let payloadLength: number;
  try {
    const powershellPath = validatePowerShellPath(opts?.powershellPath);
    if (!isEnvironment(opts?.helperEnvironment)) return refused("invalid-request");
    env = { ...opts.helperEnvironment };
    const req = typeof request === "object" && request !== null ? request : undefined;
    const exact = planWindowsRouteStagingCreation(req?.fixtureRoot, req?.launchId);
    const bytes = req?.bytes;
    if (exact === null || !(bytes instanceof Uint8Array) || bytes.length < 1
      || bytes.length > WINDOWS_ROUTE_STAGING_CREATION_MAX_BYTES) {
      return refused("invalid-request");
    }
    plan = exact;
    payloadLength = bytes.length;
    const budgetMs = Math.floor(killAt - now());
    if (budgetMs <= 0) return refused("deadline");
    // The parent's absolute cutoff, re-expressed on the system-wide
    // QueryPerformanceCounter clock (libuv's Windows `hrtime` and the
    // helper's `Stopwatch.GetTimestamp` both read it), so the helper refuses
    // at the SAME instant the parent would kill it, whatever its startup
    // delay and however late the parent's timers run.
    const cutoffMs = hrtimeMs() + (killAt - now());
    launch = buildWindowsRouteStagingCreationLaunch(powershellPath, plan, Uint8Array.from(bytes), budgetMs, nonce, probe.stall, cutoffMs);
  } catch {
    return refused("invalid-request");
  }

  return new Promise((resolve) => {
    let settled = false;
    let reason: WindowsRouteStagingCreationRefusal | undefined;
    let published: WindowsRouteStagingCreationResult | undefined;
    let createAuthorized = false;
    /** A well-formed `PUBLISHED` record arrived (even if the result is refused for another reason). */
    let publishedSeen = false;
    let cleanClose = false;
    let closedRefusal: { stage: WindowsRouteStagingCreationHelperStage; retained: string; code: string } | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let child: ChildProcess | undefined;
    let cancelSubscription: Disposable | undefined;
    let expected: "CHAIN" | "PROTECTED" | "STAGED" | "PUBLISHED" | "DONE" = "CHAIN";
    let sid = "";
    let identity: WindowsRouteStagingCreationIdentity | undefined;
    let protectedEvidence: WindowsAclDescriptorEvidence | undefined;
    const sent: { edge: WindowsRouteStagingCreationEdge; line: string; body: string }[] = [];
    let pending = "";
    let stdoutBytes = 0;

    const fixture = (): WindowsRouteStagingCreationFixtureState => {
      if (!createAuthorized) return "untouched";
      if (publishedSeen && cleanClose) return "retained-final";
      if (closedRefusal === undefined) return "uncertain";
      return closedRefusal.retained === "none" ? "untouched" : closedRefusal.retained === "staging" ? "retained-staging" : "retained-final";
    };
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
      if (reason === undefined && published !== undefined) {
        resolve(published);
        return;
      }
      const final = reason ?? (closedRefusal !== undefined ? "helper-refused" : "unprovable");
      resolve({
        status: "refused",
        reason: final,
        fixture: fixture(),
        ...(closedRefusal !== undefined ? { helperStage: closedRefusal.stage, kernelCode: closedRefusal.code } : {}),
      });
    };
    const kill = (): void => {
      try { child?.kill(); } catch { /* close or the deadline settles */ }
    };
    /** Stop authorizing: end stdin (the helper refuses on EOF and reports what it retained). */
    const withhold = (why: WindowsRouteStagingCreationRefusal): void => {
      if (reason === undefined) reason = why;
      published = undefined;
      expected = "DONE";
      try { child?.stdin?.end(); } catch { /* close or the deadline settles */ }
    };

    deadlineTimer = setTimeout(() => {
      reason = "deadline";
      published = undefined;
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
      published = undefined;
      kill();
    }, Math.max(0, killAt - now()));
    if (cancel !== undefined) {
      // Abort withholds every later edge: stdin ends, so the helper refuses
      // at its next edge (EOF) and reports what it retained; the kill timer
      // and the deadline still bound the settlement.
      // A grant already sent may already have been consumed (the helper no
      // longer reads stdin until its next edge), so ending stdin alone cannot
      // stop the operation it authorized: the exact owned child is killed. A
      // native operation in flight is then unsettled, and the fixture is
      // reported `uncertain`.
      // `addAbortListener` (not a plain event listener) so an earlier listener
      // on a shared signal calling `stopImmediatePropagation` cannot suppress
      // the kill and let a consumed `PUBLISH` grant reach the native rename.
      cancelSubscription = addAbortListener(cancel, (): void => {
        if (settled) return;
        withhold("cancelled");
        if (sent.length > 0) kill();
      });
    }

    /** Authorize one edge, unless anything says not to. */
    const authorize = (edge: WindowsRouteStagingCreationEdge, body: string): void => {
      if (settled || reason !== undefined) return;
      if (cancel?.aborted === true) {
        withhold("cancelled");
        return;
      }
      if (!(now() < killAt)) {
        reason = "deadline";
        expected = "DONE";
        kill();
        return;
      }
      const correct = windowsRouteStagingCreationAuthorization(edge, nonce, body);
      let line = correct;
      const fault = probe.authorizationFault;
      if (fault !== undefined && fault.edge === edge) {
        const previous = sent[sent.length - 1];
        if (fault.mode === "omit") {
          // EOF before the edge: nothing is sent and stdin ends; the helper's
          // own closed refusal decides the result.
          expected = "DONE";
          try { stdin.end(); } catch { /* close or the deadline settles */ }
          return;
        }
        if (fault.mode === "duplicate-previous" && previous !== undefined) line = previous.line;
        else if (fault.mode === "wrong-edge") {
          const next = WINDOWS_ROUTE_STAGING_CREATION_EDGES[WINDOWS_ROUTE_STAGING_CREATION_EDGES.indexOf(edge) + 1]!;
          line = `AUTH ${next} ${correct.slice(`AUTH ${edge} `.length)}`;
        } else if (fault.mode === "stale-digest") {
          line = previous !== undefined
            ? windowsRouteStagingCreationAuthorization(edge, nonce, previous.body)
            : windowsRouteStagingCreationAuthorization(edge, randomBytes(16).toString("hex"), body);
        }
      }
      if (edge === "CREATE") createAuthorized = true;
      sent.push({ edge, line: correct, body });
      const unterminated = fault !== undefined && fault.edge === edge && fault.mode === "unterminated";
      try {
        stdin.write(unterminated ? line : `${line}\n`);
      } catch {
        /* the helper refuses on EOF or timeout */
      }
      if (edge === "PUBLISH" || unterminated) {
        try { stdin.end(); } catch { /* the helper has everything it needs */ }
      }
    };

    const onRecord = (text: string): void => {
      const record = RECORD_LINE.exec(text);
      if (record === null || record[1] !== nonce) {
        withhold("unprovable");
        return;
      }
      const body = record[2]!;
      const refusal = REFUSED_RECORD.exec(body);
      if (refusal !== null) {
        const stage = refusal[1] as WindowsRouteStagingCreationHelperStage;
        if (closedRefusal !== undefined || publishedSeen || !WINDOWS_ROUTE_STAGING_CREATION_HELPER_STAGES.includes(stage)) {
          withhold("unprovable");
          return;
        }
        closedRefusal = { stage, retained: refusal[2]!, code: refusal[3]! };
        published = undefined;
        expected = "DONE";
        return;
      }
      // Before a grant, the helper must stop after exactly one proof record
      // and wait. Any byte already buffered behind it (a duplicate or an
      // unsolicited record) is refused BEFORE the grant is sent, since a sent
      // grant cannot be revoked.
      if (expected !== "PUBLISHED" && expected !== "DONE" && pending.length !== 0) {
        return withhold("unprovable");
      }
      if (expected === "CHAIN") {
        const match = CHAIN_RECORD.exec(body);
        const chain = match === null ? null : classifyWindowsRouteStagingChain(decodeJson(match[2]!), match[1]!.toUpperCase(), plan.chain.length);
        if (match === null || chain === null) return withhold("unprovable");
        sid = match[1]!.toUpperCase();
        expected = "PROTECTED";
        probe.observeRecord?.("CHAIN", chain);
        authorize("CREATE", body);
        return;
      }
      if (expected === "PROTECTED") {
        const match = PROTECTED_RECORD.exec(body);
        const id = match === null ? null : identityOf(match[1]!, match[2]!);
        const evidence = match === null ? null : classifyWindowsRouteStagingFile(decodeJson(match[3]!), sid, 0);
        if (match === null || id === null || evidence === null) return withhold("unprovable");
        identity = id;
        protectedEvidence = evidence;
        expected = "STAGED";
        probe.observeRecord?.("PROTECTED", [evidence]);
        authorize("WRITE", body);
        return;
      }
      if (expected === "STAGED" || expected === "PUBLISHED") {
        const match = (expected === "STAGED" ? STAGED_RECORD : PUBLISHED_RECORD).exec(body);
        const evidence = match === null ? null : classifyWindowsRouteStagingFile(decodeJson(match[4]!), sid, payloadLength);
        if (match === null || evidence === null || identity === undefined || protectedEvidence === undefined
          || match[1] !== identity.volumeSerial || match[2] !== identity.fileId || Number(match[3]) !== payloadLength
          || !sameDescriptor(evidence, protectedEvidence)) {
          return withhold("unprovable");
        }
        if (expected === "STAGED") {
          expected = "PUBLISHED";
          probe.observeRecord?.("STAGED", [evidence]);
          authorize("PUBLISH", body);
          return;
        }
        expected = "DONE";
        publishedSeen = true;
        if (reason === undefined) {
          published = Object.freeze({ status: "published", identity, byteLength: payloadLength, finalPath: plan.finalPath });
        }
        return;
      }
      // Anything after the closing record, or out of order.
      withhold("unprovable");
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
      if (stderrTail.includes(WINDOWS_ROUTE_STAGING_CREATION_STALL_MARKER)) {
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
      const closedAt = now();
      const clean = spawned && !stdoutFailed && stdout.readableEnded && pending === "" && signal === null
        && Number.isFinite(closedAt) && closedAt < killAt;
      cleanClose = clean && ((publishedSeen && code === 0) || (closedRefusal !== undefined && code === WINDOWS_ROUTE_STAGING_CREATION_REFUSED_EXIT));
      if (published !== undefined && !(clean && code === 0 && reason === undefined && now() < deadlineAt)) {
        published = undefined;
      }
      if (closedRefusal !== undefined && !(clean && code === WINDOWS_ROUTE_STAGING_CREATION_REFUSED_EXIT)) {
        // An unclosed or mis-exited refusal record does not settle the fixture.
        closedRefusal = undefined;
        if (reason === undefined) reason = "unprovable";
      }
      if (published === undefined && reason === undefined && closedRefusal === undefined) reason = "unprovable";
      finish();
    });
    try {
      stdin.write(launch.startupFrame);
    } catch {
      /* the bootstrap refuses a missing frame */
    }
  });
}
