/**
 * #911 (Windows slice): exact native-handle reader for ONE already-authenticated
 * Claude conversation transcript, used only by
 * ./native-claude-continuation on native Windows.
 *
 * ## Why a native helper
 *
 * Node cannot prove on Windows what the POSIX reader proves with one
 * `O_NOFOLLOW | O_NONBLOCK` open: `O_NOFOLLOW` is absent (so an intermediate or
 * final junction/symlink is silently followed), and a path-based `lstat` or
 * `realpath` before the open leaves a replacement window and maps file ids
 * through lossy numbers. This module therefore never opens the transcript from
 * Node at all. The handle that is proved is the handle that reads.
 *
 * ## Mechanism (documented stock components only)
 *
 * Node spawns the caller-supplied, shape-validated System32 Windows PowerShell
 * 5.1 executable directly (no shell, hidden, not detached, private pipes, the
 * caller's allowlisted helper environment) with a short fixed `-NoProfile`
 * `-EncodedCommand` bootstrap. The bootstrap refuses anything but
 * FullLanguage, reads exactly one framed source from its private stdin, pins
 * its length and SHA-256 against values compiled into the bootstrap, and
 * dot-sources it. The source defines a small kernel32 P/Invoke table IN MEMORY
 * (Reflection.Emit: no Add-Type, no compiler, no file, no installed helper) and
 * then, inside its own time budget:
 *
 * 1. Refuses unless the drive root is a local volume (`GetDriveTypeW`:
 *    removable, fixed, or RAM disk).
 * 2. Opens every ancestor directory (drive root first) through its `\\?\`
 *    form with `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`,
 *    data access (so the share mode is enforced) and WITHOUT delete sharing,
 *    and holds it, so no ancestor can be renamed, removed, or replaced by a
 *    junction while the leaf is opened and read. Each held handle must be a
 *    non-reparse directory on the root's volume whose normalized DOS final
 *    path (`GetFinalPathNameByHandleW`) is exactly the lexical ancestor.
 * 3. Opens the exact leaf the same way (no backup semantics, so a directory
 *    cannot open; reparse point not followed) with READ-ONLY sharing: the open
 *    is refused while any other handle has write, append, or delete access,
 *    and while held nobody can write, append, truncate, rename, or delete the
 *    file, so both reads and the final checks see one stable snapshot (a
 *    provider append simply waits for, or retries after, this short hold; an
 *    active writer means no evidence now). That handle must positively be a
 *    disk file (`GetFileType`), an ordinary non-directory, non-device,
 *    non-reparse file with exactly one link (no hard-link alias), on an NTFS
 *    or ReFS volume (`GetVolumeInformationByHandleW`) that is the root's
 *    volume, whose normalized DOS final path is EXACTLY the requested path (no
 *    substitute: no short name, case variant, subst/alias drive, or redirected
 *    component), with a valid 128-bit `FileIdInfo` identity; and, when an
 *    expected identity is supplied, whose volume serial, 128-bit file id, and
 *    creation time equal it BEFORE any byte is read.
 * 4. Through that same handle only: reads the bounded tail window and the one
 *    byte before it (record-boundary evidence) with positioned `ReadFile`,
 *    then rechecks the handle's 128-bit identity, creation time, attributes,
 *    link count, and final path, requires its size and last-write time to be
 *    EXACTLY unchanged, and rechecks every held ancestor.
 * 5. Closes every handle it owns, checking each close, and only then writes
 *    ONE closed record to its private stdout.
 *
 * The identity-only mode runs steps 1-3 and 5 and reads no file content.
 *
 * Node accepts a record only with the per-run nonce, exit code 0, nothing
 * else on stdout, a stdout that reached EOF without error, a `close`
 * (exited, stdio released) observed strictly before the absolute monotonic
 * deadline captured before the spawn (checked when `close` runs, not
 * inferred from whether the kill timer has fired yet), and a window
 * whose length, start, and boundary flag are coherent with the reported size.
 * Anything else is "no evidence" (`null`). On the deadline the exact owned
 * child is killed; ending the helper process releases every handle it held.
 *
 * ## Privacy and scope
 *
 * The helper opens only the exact transcript and its ancestors (ancestors for
 * attributes and names only: never listed or read). Record bytes travel only
 * over the private stdout pipe into the existing local parser; stderr is
 * drained and discarded; nothing is logged, persisted, or retried here.
 *
 * ## Trust boundary (accepted, stated)
 *
 * The same-user boundary only: this does not sandbox or defend against an
 * attacker running as the same user, who can manipulate the helper directly.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { TextDecoder } from "node:util";

import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";

/* --------------------------------------------------------------- constants */

/** Exit-code base of the helper's reserved range ("PRR\0"). */
export const WINDOWS_CLAUDE_TRANSCRIPT_READER_FAIL_BASE = 0x5052_5200;
/** Exit code paired with a REFUSED record. */
export const WINDOWS_CLAUDE_TRANSCRIPT_READER_REFUSED_EXIT = WINDOWS_CLAUDE_TRANSCRIPT_READER_FAIL_BASE + 1;
/** Bootstrap refusals (no source ran): BASE + 50..59. */
export const WINDOWS_CLAUDE_TRANSCRIPT_READER_BOOT_FAIL_MIN = WINDOWS_CLAUDE_TRANSCRIPT_READER_FAIL_BASE + 50;

/** Largest window the helper will read (the shared JSONL window bound). */
export const WINDOWS_CLAUDE_TRANSCRIPT_MAX_WINDOW_BYTES = 1024 * 1024;
/** Largest accepted helper stdout: one record carrying at most the window in base64. */
export const WINDOWS_CLAUDE_TRANSCRIPT_MAX_STDOUT_BYTES = 1536 * 1024;
/** Default hard deadline for one helper run (PowerShell cold start included). */
export const WINDOWS_CLAUDE_TRANSCRIPT_TIMEOUT_MS = 15_000;
/** After a kill, how long Node waits for the exact child to exit before giving up. */
export const WINDOWS_CLAUDE_TRANSCRIPT_CLEANUP_MS = 2_000;
/** Longest admitted transcript path (its `\\?\` final path must fit the helper's 1024-char buffer). */
export const WINDOWS_CLAUDE_TRANSCRIPT_MAX_PATH_CHARS = 1_000;

/** Startup frame magic, followed by 8 decimal digits and `\n`. */
export const WINDOWS_CLAUDE_TRANSCRIPT_READER_BOOT_MAGIC = "PRG-WTR1 ";
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_CLAUDE_TRANSCRIPT_READER_BOOT_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 64 * 1024;
const STARTUP_FRAME_MS = 10_000;
/** Measured supervisor bound for `-EncodedCommand` command lines. */
const MAX_COMMAND_LINE = 8_192;

const NONCE_PATTERN = /^[0-9a-f]{32}$/u;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const I64_MAX = 0x7fff_ffff_ffff_ffffn;

/**
 * How Node spawns the helper: private anonymous pipes, hidden, NOT detached
 * (a detached PowerShell was measured to exit silently), never through a shell.
 */
export const WINDOWS_CLAUDE_TRANSCRIPT_READER_SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ------------------------------------------------------------------- types */

/**
 * Exact Windows identity of one transcript, taken from a held handle on an
 * NTFS or ReFS volume (`GetFileInformationByHandleEx(FileIdInfo)`): the 64-bit
 * volume serial and the full 128-bit file id, which those file systems
 * guarantee unique per volume (the legacy 64-bit index is not used: ReFS does
 * not guarantee it unique), plus the creation FILETIME as an extra
 * incarnation check. Compared ordinally as exact strings (decimal serial and
 * time, 32 lowercase hex digits for the id): never coerced through a
 * JavaScript number, and never compared with Node's numeric `dev`/`ino`.
 */
export interface WindowsClaudeTranscriptIdentity {
  readonly volumeSerial: string;
  readonly fileId: string;
  readonly creationTime: string;
}

/** One request: the exact path, its lexical ancestors, and what to do. */
export interface WindowsClaudeTranscriptRequest {
  readonly path: string;
  /** `read`: bounded tail through the proved handle; `identity`: no content read. */
  readonly mode: "read" | "identity";
  readonly maxWindowBytes?: number;
  readonly expectIdentity?: WindowsClaudeTranscriptIdentity;
}

/** A proved bounded tail window, read through the proved handle. */
export interface WindowsClaudeTranscriptWindow {
  readonly identity: WindowsClaudeTranscriptIdentity;
  /** Size observed on the handle before reading. */
  readonly fileSize: number;
  readonly windowStart: number;
  /** True when `windowStart` is 0 or the byte before it, read through the same handle, is `\n`. */
  readonly boundaryAtWindowStart: boolean;
  readonly bytes: Buffer;
}

export type WindowsClaudeTranscriptResult =
  | { readonly mode: "read"; readonly window: WindowsClaudeTranscriptWindow }
  | { readonly mode: "identity"; readonly identity: WindowsClaudeTranscriptIdentity };

/** The reader seam the continuation module consumes. `null` is "no evidence". */
export interface WindowsClaudeTranscriptReader {
  readonly read: (request: WindowsClaudeTranscriptRequest) => Promise<WindowsClaudeTranscriptResult | null>;
}

/* --------------------------------------------------------- lexical preflight */

const COMPONENT_FORBIDDEN = /[\u0000-\u001f\u007f"*/:<>?\\|]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/u;
const RESERVED_DEVICE_STEM = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])$/iu;

/**
 * The drive root and every ancestor directory of a strict, ordinary,
 * drive-absolute path (`X:\a\b\file`), drive root first; or `null`.
 *
 * Refused lexically (before anything starts): non-strings, lone surrogates,
 * over-long paths, a lowercase drive letter (the handle reports uppercase),
 * UNC, `\\?\` / `\\.\` device and namespace forms, forward slashes, empty or
 * `.`/`..` components, a component Win32 would silently normalize (trailing
 * period or space), a reserved device stem, and any `:` (alternate data
 * streams). Short (8.3) names, case variants, and alias drives are not
 * lexical facts; the helper refuses them by exact handle-reported path.
 */
export function windowsClaudeTranscriptAncestors(path: unknown): readonly string[] | null {
  if (typeof path !== "string" || path.length > WINDOWS_CLAUDE_TRANSCRIPT_MAX_PATH_CHARS || LONE_SURROGATE.test(path)) {
    return null;
  }
  const match = /^([A-Z]):\\(.+)$/u.exec(path);
  if (match === null) return null;
  const parts = match[2]!.split("\\");
  if (parts.length < 2) return null;
  for (const part of parts) {
    if (part.length === 0 || part.length > 255 || COMPONENT_FORBIDDEN.test(part)) return null;
    if (part.endsWith(".") || part.endsWith(" ")) return null;
    if (RESERVED_DEVICE_STEM.test(part.split(".")[0]!.replace(/ +$/u, ""))) return null;
  }
  const root = `${match[1]}:\\`;
  const ancestors = [root];
  for (let index = 1; index < parts.length; index += 1) ancestors.push(`${root}${parts.slice(0, index).join("\\")}`);
  return Object.freeze(ancestors);
}

function copyIdentity(value: unknown): WindowsClaudeTranscriptIdentity | null {
  if (value === null || typeof value !== "object") return null;
  const { volumeSerial, fileId, creationTime } = value as WindowsClaudeTranscriptIdentity;
  if (!decimalWithin(volumeSerial, U64_MAX) || !isFileId(fileId) || !decimalWithin(creationTime, I64_MAX)) return null;
  return Object.freeze({ volumeSerial, fileId, creationTime });
}

/** 128 bits as 32 lowercase hex digits, never all zeros or all ones (invalid ids). */
function isFileId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/u.test(value) && !/^(?:0{32}|f{32})$/u.test(value);
}

function decimalWithin(value: unknown, max: bigint): value is string {
  return typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(value) && BigInt(value) <= max;
}

/** Ordinal equality of two exact identities. */
export function sameWindowsClaudeTranscriptIdentity(
  left: WindowsClaudeTranscriptIdentity,
  right: WindowsClaudeTranscriptIdentity,
): boolean {
  return left.volumeSerial === right.volumeSerial && left.fileId === right.fileId
    && left.creationTime === right.creationTime;
}

/* ------------------------------------------------------------------ scripts */

/**
 * Fixed command-line bootstrap. Placeholders are decimal integers and the
 * source SHA-256. ConstrainedLanguage exits before any .NET call; no byte is
 * ever written to stdout here.
 */
export const WINDOWS_CLAUDE_TRANSCRIPT_READER_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function TrBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$TrBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){TrBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){TrBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-WTR1 ([0-9]{8})\n$')
if(-not $BootM.Success){TrBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){TrBootFail 54}
if($BootLen -ne __SRC_LEN__){TrBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){TrBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){TrBootFail 51}
if($BootTask.Result -ne $BootLen){TrBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){TrBootFail 57}
try{$TrBlock=[ScriptBlock]::Create($BootText)}catch{TrBootFail 58}
}catch{TrBootFail 59}
if($null -eq $TrBlock){TrBootFail 59}
$BootText=$null;$BootSrc=$null
. $TrBlock
`;

/**
 * The helper body; travels only as the startup frame. Paths are base64
 * UTF-16LE (the source stays ASCII and nothing is quoted); identities are
 * decimal strings compared ordinally. PowerShell 5.1 syntax only; stdout
 * carries only the one record written by `TrEmit`, after every handle closed.
 */
export const WINDOWS_CLAUDE_TRANSCRIPT_READER_SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$Z=[IntPtr]::Zero;$K=$null;$Trapped=$false
$Owned=[Collections.Generic.List[IntPtr]]::new()
$Clock=[Diagnostics.Stopwatch]::StartNew();$Budget=__BUDGET_MS__
$TrOut=[Console]::OpenStandardOutput()
function TrEmit([string]$line,[int]$code){$b=[Text.Encoding]::ASCII.GetBytes('PRG-WTR1 '+$Nonce+' '+$line+[char]10);try{$TrOut.Write($b,0,$b.Length);$TrOut.Flush()}catch{};exit $code}
function TrRelease{$ok=$true;foreach($h in @($Owned.ToArray())){try{if(-not $K::CloseHandle($h)){$ok=$false}}catch{$ok=$false}};$Owned.Clear();$ok}
function TrRefuse([string]$stage){[void](TrRelease);TrEmit ('REFUSED '+$stage) ($FailBase+1)}
trap{if($Trapped){TrEmit 'REFUSED unexpected' ($FailBase+1)};$script:Trapped=$true;TrRefuse 'unexpected'}
function TrDeadline{if($Clock.ElapsedMilliseconds -ge $Budget){TrRefuse 'deadline'}}
function TrS([string]$b){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b))}
function TrW([string]$s){,([Text.Encoding]::Unicode.GetBytes($s+[char]0))}
function TrFacts([IntPtr]$h){try{$b=[byte[]]::new(52);if(-not $K::GetFileInformationByHandle($h,$b)){return $null};@{A=[BitConverter]::ToUInt32($b,0);B=[string][BitConverter]::ToInt64($b,4);M=[string][BitConverter]::ToInt64($b,20);V=[string][BitConverter]::ToUInt32($b,28);S=[string](([uint64][BitConverter]::ToUInt32($b,32) -shl 32) -bor [uint64][BitConverter]::ToUInt32($b,36));L=[BitConverter]::ToUInt32($b,40);I=[string](([uint64][BitConverter]::ToUInt32($b,44) -shl 32) -bor [uint64][BitConverter]::ToUInt32($b,48))}}catch{return $null}}
function TrFinal([IntPtr]$h){try{$nb=[byte[]]::new(2048);$n=$K::GetFinalPathNameByHandleW($h,$nb,1024,0);if($n -le 0 -or $n -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($nb,0,$n*2)}catch{return $null}}
function TrId([IntPtr]$h){try{$y=[byte[]]::new(24);if(-not $K::GetFileInformationByHandleEx($h,18,$y,24)){return $null};$hex=-join($y[8..23]|%{$_.ToString('x2')});if($hex -ceq ('0'*32) -or $hex -ceq ('f'*32)){return $null};@{V=[string][BitConverter]::ToUInt64($y,0);F=$hex}}catch{return $null}}
function TrFs([IntPtr]$h){try{$nb=[byte[]]::new(522);$s=[int[]]::new(1);$m=[int[]]::new(1);$fl=[int[]]::new(1);if(-not $K::GetVolumeInformationByHandleW($h,$null,0,$s,$m,$fl,$nb,261)){return $null};[Text.Encoding]::Unicode.GetString($nb).Split([char]0)[0]}catch{return $null}}
function TrDirOk([IntPtr]$h,[string]$want){$f=TrFacts $h;$null -ne $f -and ($f.A -band 0x10) -ne 0 -and ($f.A -band 0x400) -eq 0 -and $f.V -ceq $Vol -and [string]::Equals((TrFinal $h),$want,[StringComparison]::Ordinal)}
function TrLeafOk($f){$null -ne $f -and ($f.A -band 0x450) -eq 0 -and $f.L -eq 1 -and $f.V -ceq $Vol}
function TrReadAt([IntPtr]$h,[byte[]]$dst,[int]$len,[int64]$pos){$chunk=[byte[]]::new([Math]::Min([Math]::Max($len,1),65536));$done=0;while($done -lt $len){TrDeadline;$want=[Math]::Min($len-$done,$chunk.Length);$at=$pos+$done;$ov=[byte[]]::new(32);[BitConverter]::GetBytes([uint32]($at -band 0xffffffffL)).CopyTo($ov,16);[BitConverter]::GetBytes([uint32]($at -shr 32)).CopyTo($ov,20);$got=[int[]]::new(1);if(-not $K::ReadFile($h,$chunk,$want,$got,$ov)){return $false};if($got[0] -le 0 -or $got[0] -gt $want){return $false};[Array]::Copy($chunk,0,$dst,$done,$got[0]);$done+=$got[0]};$true}
if($PSVersionTable.PSVersion.Major -ne 5){TrRefuse 'ps-version'}
if([IntPtr]::Size -ne 8){TrRefuse 'bitness'}
try{
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgTr'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgTr').DefineType('PrgTrK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute]
$DC=$DI.GetConstructor([Type[]]@([string]))
$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function TrDef([string]$name,[Type]$ret,[Type[]]$parms){$mb=$TB.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@('kernel32.dll'),$DF,[object[]]@($true,$name)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TJ=[int[]]
TrDef 'CreateFileW' $TI @($TY,$TN,$TN,$TI,$TN,$TN,$TI)
TrDef 'GetDriveTypeW' $TN @($TY)
TrDef 'GetFileInformationByHandle' $TF @($TI,$TY)
TrDef 'GetFileInformationByHandleEx' $TF @($TI,$TN,$TY,$TN)
TrDef 'GetVolumeInformationByHandleW' $TF @($TI,$TY,$TN,$TJ,$TJ,$TJ,$TY,$TN)
TrDef 'GetFileType' $TN @($TI)
TrDef 'GetFinalPathNameByHandleW' $TN @($TI,$TY,$TN,$TN)
TrDef 'ReadFile' $TF @($TI,$TY,$TN,$TJ,$TY)
TrDef 'CloseHandle' $TF @($TI)
$K=$TB.CreateType()
}catch{TrRefuse 'interop-define'}
$Path=TrS '__PATH__';$AncP=@(__ANC_P__);$Mode='__MODE__';$Max=[int64]__MAX_BYTES__
$ExpV='__EXP_V__';$ExpF='__EXP_F__';$ExpB='__EXP_B__'
TrDeadline
$DriveType=$K::GetDriveTypeW((TrW (TrS $AncP[0])))
if($DriveType -notin @(2,3,6)){TrRefuse 'nonlocal-volume'}
$Vol=$null;$AncH=[Collections.Generic.List[IntPtr]]::new();$AncN=[Collections.Generic.List[string]]::new()
for($ix=0;$ix -lt $AncP.Count;$ix++){$want='\\?\'+(TrS $AncP[$ix]);$h=$K::CreateFileW((TrW $want),0x100081,3,$Z,3,0x02200000,$Z);if($h.ToInt64() -eq -1 -or $h -eq $Z){TrRefuse 'ancestor-open'};$Owned.Add($h);$AncH.Add($h);$AncN.Add($want);if($ix -eq 0){$f=TrFacts $h;if($null -eq $f){TrRefuse 'ancestor-facts'};$Vol=$f.V};if(-not (TrDirOk $h $want)){TrRefuse 'ancestor-kind'};TrDeadline}
$Leaf='\\?\'+$Path
$LeafH=$K::CreateFileW((TrW $Leaf),0x100081,1,$Z,3,0x00200000,$Z)
if($LeafH.ToInt64() -eq -1 -or $LeafH -eq $Z){TrRefuse 'leaf-open'};$Owned.Add($LeafH)
if($K::GetFileType($LeafH) -ne 1){TrRefuse 'leaf-type'}
$F0=TrFacts $LeafH
if(-not (TrLeafOk $F0)){TrRefuse 'leaf-kind'}
if(-not [string]::Equals((TrFinal $LeafH),$Leaf,[StringComparison]::Ordinal)){TrRefuse 'leaf-name'}
if((TrFs $LeafH) -cnotin @('NTFS','ReFS')){TrRefuse 'filesystem'}
$I0=TrId $LeafH
if($null -eq $I0){TrRefuse 'file-id'}
if($ExpV -cne '' -and -not ($I0.V -ceq $ExpV -and $I0.F -ceq $ExpF -and $F0.B -ceq $ExpB)){TrRefuse 'identity'}
TrDeadline
$Id='V='+$I0.V+' F='+$I0.F+' B='+$F0.B
if($Mode -ceq 'identity'){if(-not (TrRelease)){TrEmit 'REFUSED release' ($FailBase+1)};TrDeadline;TrEmit ('ID '+$Id) 0}
$Size=[int64]$F0.S
$Start=[Math]::Max([int64]0,$Size-$Max);$Len=[int]($Size-$Start)
$Data=[byte[]]::new($Len)
if(-not (TrReadAt $LeafH $Data $Len $Start)){TrRefuse 'read'}
$Bound=1
if($Start -gt 0){$Probe=[byte[]]::new(1);if(-not (TrReadAt $LeafH $Probe 1 ($Start-1))){TrRefuse 'read'};if($Probe[0] -ne 10){$Bound=0}}
$F1=TrFacts $LeafH;$I1=TrId $LeafH
if(-not (TrLeafOk $F1) -or $null -eq $I1 -or $I1.V -cne $I0.V -or $I1.F -cne $I0.F -or $F1.B -cne $F0.B){TrRefuse 'identity-changed'}
if($F1.S -cne $F0.S -or $F1.M -cne $F0.M){TrRefuse 'changed'}
if(-not [string]::Equals((TrFinal $LeafH),$Leaf,[StringComparison]::Ordinal)){TrRefuse 'leaf-name'}
for($ix=0;$ix -lt $AncH.Count;$ix++){if(-not (TrDirOk $AncH[$ix] $AncN[$ix])){TrRefuse 'ancestor-changed'}}
$B64=[Convert]::ToBase64String($Data);$Data=$null
if(-not (TrRelease)){TrEmit 'REFUSED release' ($FailBase+1)}
TrDeadline
TrEmit ('OK '+$Id+' S='+$Size+' START='+$Start+' BOUND='+$Bound+' DATA='+$B64) 0
`;

/* -------------------------------------------------------------- rendering */

/** Single-pass placeholder substitution; an unknown or unused placeholder is a bug. */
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

/** One validated helper launch: what Node spawns and the one startup frame it writes. */
export interface WindowsClaudeTranscriptReaderLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly source: string;
  readonly sourceSha256: string;
  readonly startupFrame: Buffer;
  readonly commandLineLength: number;
}

export interface WindowsClaudeTranscriptReaderLaunchInput {
  readonly powershellPath: string;
  readonly request: WindowsClaudeTranscriptRequest;
  readonly budgetMs: number;
  readonly nonce: string;
}

/**
 * Validate one request independently and render the helper. Throws
 * (rendering nothing) for an inadmissible path, mode, window, identity,
 * budget, nonce, or PowerShell path.
 */
export function buildWindowsClaudeTranscriptReaderLaunch(input: WindowsClaudeTranscriptReaderLaunchInput): WindowsClaudeTranscriptReaderLaunch {
  const powershellPath = validatePowerShellPath(input.powershellPath);
  const { request, budgetMs, nonce } = input;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("nonce must be 32 lowercase hex");
  if (request === null || typeof request !== "object") throw new Error("request missing");
  const path = request.path;
  const ancestors = windowsClaudeTranscriptAncestors(path);
  if (ancestors === null) throw new Error("path is not a strict ordinary drive-absolute path");
  if (request.mode !== "read" && request.mode !== "identity") throw new Error("mode must be read or identity");
  const maxWindowBytes = request.maxWindowBytes ?? WINDOWS_CLAUDE_TRANSCRIPT_MAX_WINDOW_BYTES;
  if (!Number.isSafeInteger(maxWindowBytes) || maxWindowBytes <= 0 || maxWindowBytes > WINDOWS_CLAUDE_TRANSCRIPT_MAX_WINDOW_BYTES) {
    throw new Error("maxWindowBytes out of range");
  }
  let expect: WindowsClaudeTranscriptIdentity | null = null;
  if (request.expectIdentity !== undefined) {
    expect = copyIdentity(request.expectIdentity);
    if (expect === null) throw new Error("expectIdentity malformed");
  }
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0 || budgetMs > 600_000) throw new Error("budget out of range");
  const source = render(WINDOWS_CLAUDE_TRANSCRIPT_READER_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_CLAUDE_TRANSCRIPT_READER_FAIL_BASE),
    BUDGET_MS: String(budgetMs),
    PATH: utf16Base64(path as string),
    ANC_P: ancestors.map((ancestor) => `'${utf16Base64(ancestor)}'`).join(","),
    MODE: request.mode,
    MAX_BYTES: String(maxWindowBytes),
    EXP_V: expect?.volumeSerial ?? "",
    EXP_F: expect?.fileId ?? "",
    EXP_B: expect?.creationTime ?? "",
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_CLAUDE_TRANSCRIPT_READER_BOOT_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const startupFrame = Buffer.concat([Buffer.from(header, "ascii"), Buffer.from(source, "ascii")]);
  const bootstrap = render(WINDOWS_CLAUDE_TRANSCRIPT_READER_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(WINDOWS_CLAUDE_TRANSCRIPT_READER_BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_CLAUDE_TRANSCRIPT_READER_FAIL_BASE),
    HEAD_LEN: String(BOOT_HEADER_BYTES),
    FRAME_MS: String(STARTUP_FRAME_MS),
    MAX_SRC: String(MAX_SOURCE_BYTES),
    SRC_LEN: String(source.length),
    SRC_SHA: sourceSha256,
  });
  const encoded = Buffer.from(bootstrap, "utf16le").toString("base64");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
  const commandLineLength = `"${powershellPath}" `.length + args.join(" ").length;
  if (commandLineLength > MAX_COMMAND_LINE) throw new Error("helper command line too long");
  return Object.freeze({ file: powershellPath, args: Object.freeze(args), source, sourceSha256, startupFrame, commandLineLength });
}

/* ------------------------------------------------------------ classification */

const RECORD = /^PRG-WTR1 ([0-9a-f]{32}) ([^\n]*)\n$/u;
const ID_FIELDS = String.raw`V=(0|[1-9][0-9]{0,19}) F=([0-9a-f]{32}) B=(0|[1-9][0-9]{0,18})`;
const ID_RECORD = new RegExp(`^ID ${ID_FIELDS}$`, "u");
const OK_RECORD = new RegExp(
  `^OK ${ID_FIELDS} S=(0|[1-9][0-9]{0,15}) START=(0|[1-9][0-9]{0,15}) BOUND=([01]) DATA=([A-Za-z0-9+/]*={0,2})$`, "u");

/** Facts Node observed about one finished helper process. */
export interface WindowsClaudeTranscriptReaderExit {
  readonly stdout: Buffer;
  readonly code: number | null;
  readonly signal: string | null;
  readonly nonce: string;
  readonly request: WindowsClaudeTranscriptRequest;
}

/**
 * Map one closed helper process into a result, or `null`. Only the exact
 * record with the matching nonce, exit code 0, and the requested mode counts;
 * a window must be coherent with its reported size and bound. Never throws.
 */
export function classifyWindowsClaudeTranscriptReaderExit(exit: WindowsClaudeTranscriptReaderExit): WindowsClaudeTranscriptResult | null {
  try {
    const { stdout, code, signal, nonce, request } = exit;
    if (!Buffer.isBuffer(stdout) || code !== 0 || signal !== null) return null;
    if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) return null;
    const record = RECORD.exec(stdout.toString("ascii"));
    if (record === null || record[1] !== nonce) return null;
    const body = record[2]!;
    const expect = request.expectIdentity === undefined ? undefined : copyIdentity(request.expectIdentity);
    if (expect === null) return null;
    const identityOf = (v: string, i: string, b: string): WindowsClaudeTranscriptIdentity | null => {
      const identity = copyIdentity({ volumeSerial: v, fileId: i, creationTime: b });
      if (identity === null) return null;
      return expect === undefined || sameWindowsClaudeTranscriptIdentity(identity, expect) ? identity : null;
    };
    if (request.mode === "identity") {
      const id = ID_RECORD.exec(body);
      if (id === null) return null;
      const identity = identityOf(id[1]!, id[2]!, id[3]!);
      return identity === null ? null : Object.freeze({ mode: "identity", identity });
    }
    const ok = OK_RECORD.exec(body);
    if (ok === null) return null;
    const identity = identityOf(ok[1]!, ok[2]!, ok[3]!);
    if (identity === null) return null;
    const fileSize = Number(ok[4]);
    const windowStart = Number(ok[5]);
    const boundaryAtWindowStart = ok[6] === "1";
    const maxWindowBytes = request.maxWindowBytes ?? WINDOWS_CLAUDE_TRANSCRIPT_MAX_WINDOW_BYTES;
    if (!Number.isSafeInteger(fileSize) || !Number.isSafeInteger(windowStart)) return null;
    if (windowStart !== Math.max(0, fileSize - maxWindowBytes)) return null;
    if (windowStart === 0 && !boundaryAtWindowStart) return null;
    const bytes = Buffer.from(ok[7]!, "base64");
    if (bytes.toString("base64") !== ok[7] || bytes.length !== fileSize - windowStart) return null;
    return Object.freeze({
      mode: "read",
      window: Object.freeze({ identity, fileSize, windowStart, boundaryAtWindowStart, bytes }),
    });
  } catch {
    return null;
  }
}

/**
 * The complete records of a proved window in file order, or `null`. Same
 * framing as the shared JSONL tail reader: a window that does not start on a
 * verified boundary drops its cut first segment, records are decoded
 * fatally, and a trailing partial record (an append still in flight) is
 * `null` because it may itself be a newer record.
 */
export function windowsClaudeTranscriptRecords(window: WindowsClaudeTranscriptWindow): readonly string[] | null {
  try {
    const buffer = window.bytes;
    let cursor = 0;
    if (!window.boundaryAtWindowStart) {
      const first = buffer.indexOf(0x0a);
      if (first < 0) return null;
      cursor = first + 1;
    }
    if (buffer.length > 0 && buffer[buffer.length - 1] !== 0x0a) return null;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const records: string[] = [];
    for (let index = cursor; index < buffer.length; index += 1) {
      if (buffer[index] !== 0x0a) continue;
      records.push(decoder.decode(buffer.subarray(cursor, index)));
      cursor = index + 1;
    }
    return records;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ reader */

/** Spawn seam: the one direct spawn of the trusted PowerShell executable. */
export type WindowsClaudeTranscriptReaderSpawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface WindowsClaudeTranscriptReaderOptions {
  /** Trusted absolute System32 Windows PowerShell 5.1 path from the caller's resolver. */
  readonly powershellPath: string;
  /** The helper's exact allowlisted spawn environment (read per run). */
  readonly helperEnvironment: () => Readonly<Record<string, string>> | undefined;
  readonly spawn?: WindowsClaudeTranscriptReaderSpawn;
  readonly nonce?: () => string;
  readonly timeoutMs?: number;
  readonly cleanupMs?: number;
  /** Monotonic clock in milliseconds (production: `performance.now`). */
  readonly now?: () => number;
}

const productionSpawn: WindowsClaudeTranscriptReaderSpawn = (file, args, options) => nodeSpawn(file, [...args], options);

/**
 * Create the exact transcript reader. Nothing is spawned until `read`.
 * Throws only for an invalid PowerShell path or bounds.
 */
export function createWindowsClaudeTranscriptReader(options: WindowsClaudeTranscriptReaderOptions): WindowsClaudeTranscriptReader {
  const powershellPath = validatePowerShellPath(options.powershellPath);
  const timeoutMs = options.timeoutMs ?? WINDOWS_CLAUDE_TRANSCRIPT_TIMEOUT_MS;
  const cleanupMs = options.cleanupMs ?? WINDOWS_CLAUDE_TRANSCRIPT_CLEANUP_MS;
  const now = options.now ?? (() => performance.now());
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) throw new Error("timeoutMs out of range");
  if (!Number.isSafeInteger(cleanupMs) || cleanupMs <= 0 || cleanupMs > 60_000) throw new Error("cleanupMs out of range");
  const spawnHelper = options.spawn ?? productionSpawn;
  const makeNonce = options.nonce ?? (() => randomBytes(16).toString("hex"));
  return Object.freeze({
    read: (request: WindowsClaudeTranscriptRequest) =>
      readOnce(powershellPath, options.helperEnvironment, spawnHelper, makeNonce, now, timeoutMs, cleanupMs, request),
  });
}

function readOnce(
  powershellPath: string,
  helperEnvironment: () => Readonly<Record<string, string>> | undefined,
  spawnHelper: WindowsClaudeTranscriptReaderSpawn,
  makeNonce: () => string,
  now: () => number,
  timeoutMs: number,
  cleanupMs: number,
  request: WindowsClaudeTranscriptRequest,
): Promise<WindowsClaudeTranscriptResult | null> {
  let launch: WindowsClaudeTranscriptReaderLaunch;
  let env: Readonly<Record<string, string>>;
  let nonce: string;
  let deadlineAt: number;
  try {
    nonce = makeNonce();
    launch = buildWindowsClaudeTranscriptReaderLaunch({ powershellPath, request, budgetMs: timeoutMs, nonce });
    const helperEnv = helperEnvironment();
    if (helperEnv === undefined || helperEnv === null || typeof helperEnv !== "object") return Promise.resolve(null);
    env = helperEnv;
    // The absolute acceptance deadline, fixed before the spawn. The kill timer only
    // terminates; acceptance itself rechecks this clock when `close` runs.
    deadlineAt = now() + timeoutMs;
    if (!Number.isFinite(deadlineAt)) return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    let result: WindowsClaudeTranscriptResult | null = null;
    let exited = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let cleanupTimer: NodeJS.Timeout | undefined;
    let child: ChildProcess;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
      resolve(result);
    };
    try {
      child = spawnHelper(launch.file, launch.args, {
        ...WINDOWS_CLAUDE_TRANSCRIPT_READER_SPAWN_OPTIONS,
        stdio: [...WINDOWS_CLAUDE_TRANSCRIPT_READER_SPAWN_OPTIONS.stdio],
        env: { ...env },
      });
    } catch {
      finish();
      return;
    }
    if (child === null || typeof child !== "object" || child.stdin == null || child.stdout == null || child.stderr == null) {
      try { child?.kill(); } catch { /* nothing more can be done */ }
      finish();
      return;
    }
    // The exact owned ChildProcess handle only; never a numeric PID. Ending the
    // helper process releases every handle it held.
    const abandon = (): void => {
      result = null;
      try { child.kill(); } catch { /* the exit wait below still bounds this */ }
      if (exited) {
        finish();
        return;
      }
      cleanupTimer ??= setTimeout(finish, cleanupMs);
    };
    deadlineTimer = setTimeout(abandon, Math.max(0, deadlineAt - now()));
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutFailed = false;
    let spawned = false;
    child.on("spawn", () => { spawned = true; });
    child.on("error", () => {
      // Before `spawn`, no process exists; later errors leave `close`/deadline to decide.
      if (!spawned) finish();
    });
    child.on("exit", () => {
      exited = true;
      if (cleanupTimer !== undefined) finish();
    });
    child.stdin.on("error", () => { /* the helper's own record decides */ });
    child.stdout.on("error", () => { stdoutFailed = true; });
    child.stderr.on("error", () => { /* `close` decides */ });
    child.stderr.on("data", () => { /* drained and discarded */ });
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > WINDOWS_CLAUDE_TRANSCRIPT_MAX_STDOUT_BYTES) {
        chunks.length = 0;
        abandon();
        return;
      }
      chunks.push(chunk);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      exited = true;
      if (settled) return;
      if (cleanupTimer !== undefined) {
        finish();
        return;
      }
      const closedAt = now();
      if (spawned && !stdoutFailed && child.stdout!.readableEnded && Number.isFinite(closedAt) && closedAt < deadlineAt) {
        result = classifyWindowsClaudeTranscriptReaderExit({ stdout: Buffer.concat(chunks), code, signal, nonce, request });
      }
      chunks.length = 0;
      finish();
    });
    try {
      child.stdin.end(launch.startupFrame);
    } catch {
      /* the bootstrap refuses a missing frame */
    }
  });
}
