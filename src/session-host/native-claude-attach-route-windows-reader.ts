/**
 * Bounded, read-only Windows reader for ONE inherited Claude attach route
 * (#911/#912). Its only caller is the relay adaptor
 * (./native-claude-attach-route-windows-relay-read), reached solely for the
 * closed Windows argv route locator; no host, launcher, or configuration calls
 * it, and it changes no default. The caller supplies the trusted interpreter,
 * the allowlisted helper environment, its own end-to-end deadline, and
 * optionally a cancellation signal, explicitly.
 *
 * ## Why a native helper
 *
 * The route store's Windows opt-in proves each object with a separate
 * synchronous helper child per DACL verdict and reads through Node, whose
 * Windows opens always share write and delete access and whose path stats
 * cannot bind a DACL observation to the object read. A cold relay read there
 * costs seconds. This reader keeps the store's proof chain and document rules
 * but takes every fact from ONE trusted helper child, through handles that the
 * child holds for the whole read — the pattern of the reviewed transcript
 * reader (`native-windows-claude-transcript-reader.ts`): a fixed `-NoProfile`
 * `-EncodedCommand` bootstrap that refuses anything but FullLanguage, reads
 * one framed source from private stdin, pins its length and SHA-256, and
 * dot-sources it; the source defines a kernel32/advapi32 P/Invoke table in
 * memory (Reflection.Emit: no Add-Type, no compiler, no file).
 *
 * ## What the helper does, inside its budget
 *
 * 1. Refuses unless the drive root is a local volume (`GetDriveTypeW`).
 * 2. Opens the exact chain top-down through `\\?\` names with
 *    `FILE_FLAG_OPEN_REPARSE_POINT` (never following a junction or link):
 *    every ancestor from the drive root, the state root, and the store
 *    directory with backup semantics, data access, and NO delete sharing, and
 *    holds them, so no component can be renamed, removed, or replaced while the
 *    leaves are opened and read; then the exact seed and its exact sibling
 *    route (no backup semantics, so a directory cannot open) with READ-ONLY
 *    sharing, so the open is refused while any other handle can write, append,
 *    or delete, and nobody can while it is held.
 * 3. From each held handle — never by name — takes the attributes, link count,
 *    size, times, 128-bit `FileIdInfo` identity, volume, normalized final path
 *    (which must be exactly the requested `\\?\` name: no short name, case
 *    variant, alias, or redirected component), and the security descriptor
 *    (`GetSecurityInfo` on that handle). Every component must be a non-reparse
 *    directory on the root's volume; each leaf a single-link, non-reparse,
 *    non-directory disk file of bounded non-zero size on NTFS or ReFS.
 * 4. Reads each leaf's exact bytes through its own handle (positioned
 *    `ReadFile`), then rechecks EVERY held handle: identity, attributes, link
 *    count, creation time, final path, and the byte-identical security
 *    descriptor, plus each leaf's size and last-write time. Any difference
 *    refuses. (A held directory's own last-write time is not compared: entries
 *    created by others in a shared ancestor move it, while the held handle
 *    already keeps the directory itself from being renamed or replaced.)
 * 5. Closes every handle, checking each close, and only then writes ONE ASCII
 *    record to its private stdout: the account SID, the descriptor-only ACL
 *    evidence of each chain object by position (no path is echoed), and the
 *    two leaves' bytes in base64. It never lists a directory and never writes,
 *    protects, or repairs anything.
 *
 * ## What Node decides
 *
 * Node performs no filesystem call. It validates the seed path lexically (the
 * store's exact seed path derived from its grandparent state root, in strict
 * drive spelling), spawns the helper, and accepts a record only with the
 * per-run nonce, exit code 0, nothing else on stdout, stdout at EOF, and a
 * `close` observed before the absolute deadline fixed at entry. It then
 * applies the CANONICAL classifiers to the helper's evidence, in the store's
 * Windows read order — `classifyReplacementProtectedAncestorAclEvidence` for
 * every ancestor, `classifyOwnerControlledAclEvidence` and the private
 * directory proof for the state root, the private directory proof for the
 * store directory, the private file proof for both leaves — and finally the
 * store's own document validators
 * (`nativeClaudeAttachRouteFromVerifiedWindowsBytes`): byte-identical seed and
 * route encodings, one launch, no POSIX inbox, and the route bound to that
 * seed. A stored Windows daemon inbox candidate is validated with the rest of
 * the route document but never projected into the result: inherited relays
 * never receive, carry, or log it.
 *
 * Why the descriptor verdicts belong to what was read: every descriptor and
 * identity came from the handle that was held through the reads, and the
 * descriptor was byte-identical again after them. A descriptor change in
 * between requires `WRITE_DAC` (or ownership), which the accepted descriptors
 * deny to every untrusted principal; a trusted principal is inside the store's
 * stated trust boundary (LocalSystem, administrators, this account).
 *
 * ## Deadline
 *
 * One absolute monotonic deadline is fixed at entry, before any spawn. The
 * helper gets the remaining budget minus a cleanup reserve, the exact owned
 * child is killed when that budget expires (ending the process releases every
 * handle), and the result is resolved no later than the deadline itself —
 * accepted only if the child closed before it, refused otherwise. If Windows
 * has not reported that child closed by the deadline, the partial receipt is
 * discarded and the caller releases its references to the exact child (its
 * pipes are destroyed and its process handle unreferenced), so a refusal never
 * keeps a one-shot caller alive; nothing claims the child exited.
 *
 * Secrets travel only over the private stdout pipe into the store validators;
 * stderr is drained and discarded; nothing is logged; a refusal carries one
 * fixed reason and no path, content, SID, token, or secret.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { win32 } from "node:path";

import {
  MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES,
  MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES,
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  nativeClaudeAttachRouteFromVerifiedWindowsBytes,
  type NativeClaudeAttachRoute,
} from "./native-claude-attach-routing-store";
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

/** Largest end-to-end deadline accepted: the hosted status-hook budget. */
export const NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS = 5_000;
/** Exit-code base of the helper's reserved range ("PAR\0"). */
export const NATIVE_CLAUDE_ATTACH_WINDOWS_READ_FAIL_BASE = 0x5041_5200;
/** Bootstrap refusals (no source ran): BASE + 50..59. */
const BOOT_FAIL_MIN = NATIVE_CLAUDE_ATTACH_WINDOWS_READ_FAIL_BASE + 50;
/** Startup frame magic, followed by 8 decimal digits and `\n`. */
const BOOT_MAGIC = "PRG-WAR1 ";
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = BOOT_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 64 * 1024;
/** Measured supervisor bound for `-EncodedCommand` command lines. */
const MAX_COMMAND_LINE = 8_192;
/** Largest accepted helper stdout: evidence for a bounded chain plus both leaves in base64. */
const MAX_STDOUT_BYTES = 256 * 1024;
/** Largest chain the helper accepts (drive root to route). */
const MAX_CHAIN = 40;
/** Marker the helper writes to stderr when a test stall point is reached. */
export const NATIVE_CLAUDE_ATTACH_WINDOWS_READ_STALL_MARKER = "PRG-WAR1-STALL";

const SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ------------------------------------------------------------------- types */

export type NativeClaudeAttachWindowsReadRefusal =
  /** Not a Windows host: this reader never runs anywhere else. */
  | "unsupported-platform"
  /** The deadline, interpreter, environment, or seed path is not acceptable; nothing was started. */
  | "invalid-request"
  /** Any storage, identity, sharing, protection, or integrity refusal. */
  | "unavailable"
  /** The end-to-end deadline expired before a result could be proven. */
  | "deadline"
  /** The caller's signal aborted the read; a started helper was terminated. */
  | "cancelled";

export type NativeClaudeAttachWindowsReadResult =
  | { readonly status: "loaded"; readonly route: NativeClaudeAttachRoute }
  | { readonly status: "refused"; readonly reason: NativeClaudeAttachWindowsReadRefusal };

export interface NativeClaudeAttachWindowsReadOptions {
  /**
   * Required end-to-end budget in whole milliseconds (1 to
   * {@link NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS}), fixed at entry
   * before the helper starts and covering its settlement. No default.
   */
  readonly deadlineMs: number;
  /**
   * Optional tighter absolute deadline on this reader's monotonic clock
   * (`probe.now`, production `performance.now()`). When present the read's
   * deadline is the earlier of it and entry + `deadlineMs`; a non-finite value
   * is an invalid request.
   */
  readonly deadlineAtMs?: number;
  /** Trusted absolute System32 Windows PowerShell 5.1 path from the caller's resolver. */
  readonly powershellPath: string;
  /** The helper's exact allowlisted spawn environment. */
  readonly helperEnvironment: Readonly<Record<string, string>>;
  /**
   * Optional cancellation. Already aborted: nothing starts. Aborted later: the
   * exact owned helper is terminated (ending it releases every handle) and the
   * read refuses `cancelled`, settling on that child's close or, at the latest,
   * the deadline, exactly like a budget expiry. It never makes a read succeed.
   */
  readonly signal?: AbortSignal;
}

/** Spawn seam: the one direct spawn of the trusted PowerShell executable. */
export type NativeClaudeAttachWindowsReadSpawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/**
 * Test-only seams; production callers pass none. They observe or delay, never
 * weaken: every check still runs.
 */
export interface NativeClaudeAttachWindowsReadProbe {
  /** Substitute (for example, wrap) the one helper spawn. */
  readonly spawn?: NativeClaudeAttachWindowsReadSpawn;
  /**
   * Make the helper pause at one point while holding every handle, after
   * writing {@link NATIVE_CLAUDE_ATTACH_WINDOWS_READ_STALL_MARKER} to stderr:
   * after all opens and first observations (`after-open`) or after the leaf
   * reads, before the recheck (`before-recheck`).
   */
  readonly stall?: { readonly at: "after-open" | "before-recheck"; readonly ms: number };
  /** Observe the helper's per-object evidence (chain order) before classification. */
  readonly observeEvidence?: (evidence: readonly WindowsAclDescriptorEvidence[]) => void;
  /** Monotonic clock in milliseconds (production: `performance.now`). */
  readonly now?: () => number;
  /**
   * Platform branch (production: `process.platform`), so the portable suite can
   * drive the Windows supervisor with fake children on any host. It selects
   * nothing else: every Windows check still runs.
   */
  readonly platform?: NodeJS.Platform;
}

/* ------------------------------------------------------------------ scripts */

/**
 * Fixed command-line bootstrap (the transcript reader's, with this helper's
 * frame magic). ConstrainedLanguage exits before any .NET call; no byte is
 * ever written to stdout here.
 */
const BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function RrBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$RrBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){RrBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){RrBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-WAR1 ([0-9]{8})\n$')
if(-not $BootM.Success){RrBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){RrBootFail 54}
if($BootLen -ne __SRC_LEN__){RrBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){RrBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){RrBootFail 51}
if($BootTask.Result -ne $BootLen){RrBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){RrBootFail 57}
try{$RrBlock=[ScriptBlock]::Create($BootText)}catch{RrBootFail 58}
}catch{RrBootFail 59}
if($null -eq $RrBlock){RrBootFail 59}
$BootText=$null;$BootSrc=$null
. $RrBlock
`;

/**
 * The helper body; travels only as the startup frame. Paths are base64
 * UTF-16LE (the source stays ASCII and nothing is quoted). PowerShell 5.1
 * syntax only; stdout carries only the one record written by `RrEmit`, after
 * every handle closed. The evidence fields mirror the canonical single-object
 * helper's (`peer-state-windows-permissions.ts`), computed from the held
 * handle's own descriptor instead of a pathname, without the entry count.
 */
const SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$Z=[IntPtr]::Zero;$K=$null;$A=$null;$Trapped=$false
$Owned=[Collections.Generic.List[IntPtr]]::new()
$Clock=[Diagnostics.Stopwatch]::StartNew();$Budget=__BUDGET_MS__
$RrOut=[Console]::OpenStandardOutput()
function RrEmit([string]$line,[int]$code){$b=[Text.Encoding]::ASCII.GetBytes('PRG-WAR1 '+$Nonce+' '+$line+[char]10);try{$RrOut.Write($b,0,$b.Length);$RrOut.Flush()}catch{};exit $code}
function RrRelease{$ok=$true;foreach($h in @($Owned.ToArray())){try{if(-not $K::CloseHandle($h)){$ok=$false}}catch{$ok=$false}};$Owned.Clear();$ok}
function RrRefuse([string]$stage){[void](RrRelease);RrEmit ('REFUSED '+$stage) ($FailBase+1)}
trap{if($Trapped){RrEmit 'REFUSED unexpected' ($FailBase+1)};$script:Trapped=$true;RrRefuse 'unexpected'}
function RrDeadline{if($Clock.ElapsedMilliseconds -ge $Budget){RrRefuse 'deadline'}}
function RrStall([string]$at){if('__STALL_AT__' -ceq $at){[Console]::Error.WriteLine('__STALL_MARKER__');[Console]::Error.Flush();[Threading.Thread]::Sleep(__STALL_MS__);RrDeadline}}
function RrS([string]$b){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b))}
function RrW([string]$s){,([Text.Encoding]::Unicode.GetBytes($s+[char]0))}
function RrFacts([IntPtr]$h){try{$b=[byte[]]::new(52);if(-not $K::GetFileInformationByHandle($h,$b)){return $null};@{A=[BitConverter]::ToUInt32($b,0);B=[string][BitConverter]::ToInt64($b,4);M=[string][BitConverter]::ToInt64($b,20);V=[string][BitConverter]::ToUInt32($b,28);S=[string](([uint64][BitConverter]::ToUInt32($b,32) -shl 32) -bor [uint64][BitConverter]::ToUInt32($b,36));L=[BitConverter]::ToUInt32($b,40)}}catch{return $null}}
function RrFinal([IntPtr]$h){try{$nb=[byte[]]::new(2048);$cnt=$K::GetFinalPathNameByHandleW($h,$nb,1024,0);if($cnt -le 0 -or $cnt -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($nb,0,$cnt*2)}catch{return $null}}
function RrId([IntPtr]$h){try{$y=[byte[]]::new(24);if(-not $K::GetFileInformationByHandleEx($h,18,$y,24)){return $null};$hex=-join($y[8..23]|%{$_.ToString('x2')});if($hex -ceq ('0'*32) -or $hex -ceq ('f'*32)){return $null};([string][BitConverter]::ToUInt64($y,0))+':'+$hex}catch{return $null}}
function RrFs([IntPtr]$h){try{$nb=[byte[]]::new(522);$s=[int[]]::new(1);$m=[int[]]::new(1);$fl=[int[]]::new(1);if(-not $K::GetVolumeInformationByHandleW($h,$null,0,$s,$m,$fl,$nb,261)){return $null};[Text.Encoding]::Unicode.GetString($nb).Split([char]0)[0]}catch{return $null}}
function RrSd([IntPtr]$h){$o=[IntPtr[]]::new(1);$g=[IntPtr[]]::new(1);$d=[IntPtr[]]::new(1);$q=[IntPtr[]]::new(1);$p=[IntPtr[]]::new(1);if($A::GetSecurityInfo($h,1,7,$o,$g,$d,$q,$p) -ne 0 -or $p[0] -eq $Z){return $null};try{$cnt=$A::GetSecurityDescriptorLength($p[0]);if($cnt -le 0 -or $cnt -gt 65536){return $null};$bytes=[byte[]]::new($cnt);[Runtime.InteropServices.Marshal]::Copy($p[0],$bytes,0,$cnt);[Convert]::ToBase64String($bytes)}finally{[void]$K::LocalFree($p[0])}}
function RrReadAll([IntPtr]$h,[int]$len){$dst=[byte[]]::new($len);$done=0;while($done -lt $len){RrDeadline;$want=$len-$done;$chunk=[byte[]]::new($want);$ov=[byte[]]::new(32);[BitConverter]::GetBytes([uint32]$done).CopyTo($ov,16);$got=[int[]]::new(1);if(-not $K::ReadFile($h,$chunk,$want,$got,$ov)){return $null};if($got[0] -le 0 -or $got[0] -gt $want){return $null};[Array]::Copy($chunk,0,$dst,$done,$got[0]);$done+=$got[0]};,$dst}
function RrEvidence([string]$sd64,[bool]$isDir,[int64]$len,[bool]$parentExists){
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
if($PSVersionTable.PSVersion.Major -ne 5){RrRefuse 'ps-version'}
if([IntPtr]::Size -ne 8){RrRefuse 'bitness'}
try{
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgRr'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$Mod=$Asm.DefineDynamicModule('PrgRr')
$KB=$Mod.DefineType('PrgRrK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$AB=$Mod.DefineType('PrgRrA',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute]
$DC=$DI.GetConstructor([Type[]]@([string]))
$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function RrDef($tb,[string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$tb.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TJ=[int[]];$TP=[IntPtr[]]
RrDef $KB 'kernel32.dll' 'CreateFileW' $TI @($TY,$TN,$TN,$TI,$TN,$TN,$TI)
RrDef $KB 'kernel32.dll' 'GetDriveTypeW' $TN @($TY)
RrDef $KB 'kernel32.dll' 'GetFileInformationByHandle' $TF @($TI,$TY)
RrDef $KB 'kernel32.dll' 'GetFileInformationByHandleEx' $TF @($TI,$TN,$TY,$TN)
RrDef $KB 'kernel32.dll' 'GetVolumeInformationByHandleW' $TF @($TI,$TY,$TN,$TJ,$TJ,$TJ,$TY,$TN)
RrDef $KB 'kernel32.dll' 'GetFileType' $TN @($TI)
RrDef $KB 'kernel32.dll' 'GetFinalPathNameByHandleW' $TN @($TI,$TY,$TN,$TN)
RrDef $KB 'kernel32.dll' 'ReadFile' $TF @($TI,$TY,$TN,$TJ,$TY)
RrDef $KB 'kernel32.dll' 'CloseHandle' $TF @($TI)
RrDef $KB 'kernel32.dll' 'LocalFree' $TI @($TI)
RrDef $AB 'advapi32.dll' 'GetSecurityInfo' $TN @($TI,$TN,$TN,$TP,$TP,$TP,$TP,$TP)
RrDef $AB 'advapi32.dll' 'GetSecurityDescriptorLength' $TN @($TI)
$K=$KB.CreateType();$A=$AB.CreateType()
}catch{RrRefuse 'interop-define'}
$Chain=@(__CHAIN__);$Anc=__N_ANC__;$SeedMax=[int64]__SEED_MAX__;$RouteMax=[int64]__ROUTE_MAX__
$N=$Chain.Count
if($N -ne $Anc+4){RrRefuse 'chain'}
$Sid=[string][Security.Principal.WindowsIdentity]::GetCurrent().User.Value
RrDeadline
$DriveType=$K::GetDriveTypeW((RrW (RrS $Chain[0])))
if($DriveType -notin @(2,3,6)){RrRefuse 'nonlocal-volume'}
$Hs=[IntPtr[]]::new($N);$Names=[string[]]::new($N);$F0=[object[]]::new($N);$I0=[string[]]::new($N);$D0=[string[]]::new($N);$Vol=$null
for($ix=0;$ix -lt $N;$ix++){
$leaf=$ix -ge ($Anc+2);$want='\\?\'+(RrS $Chain[$ix]);$Names[$ix]=$want
if($leaf){$h=$K::CreateFileW((RrW $want),0x120081,1,$Z,3,0x00200000,$Z)}else{$h=$K::CreateFileW((RrW $want),0x120081,3,$Z,3,0x02200000,$Z)}
if($h.ToInt64() -eq -1 -or $h -eq $Z){RrRefuse 'open'}
$Owned.Add($h);$Hs[$ix]=$h
$f=RrFacts $h;if($null -eq $f){RrRefuse 'facts'}
if($ix -eq 0){$Vol=$f.V}
if($f.V -cne $Vol){RrRefuse 'volume'}
if(($f.A -band 0x400) -ne 0){RrRefuse 'reparse'}
if($leaf){if(($f.A -band 0x50) -ne 0 -or $f.L -ne 1 -or $K::GetFileType($h) -ne 1){RrRefuse 'leaf-kind'};$max=$RouteMax;if($ix -eq ($Anc+2)){$max=$SeedMax};if([int64]$f.S -lt 1 -or [int64]$f.S -gt $max){RrRefuse 'leaf-size'}}elseif(($f.A -band 0x10) -eq 0){RrRefuse 'directory-kind'}
if(-not [string]::Equals((RrFinal $h),$want,[StringComparison]::Ordinal)){RrRefuse 'final-path'}
$id=RrId $h;if($null -eq $id){RrRefuse 'file-id'}
$sd=RrSd $h;if($null -eq $sd){RrRefuse 'descriptor'}
$F0[$ix]=$f;$I0[$ix]=$id;$D0[$ix]=$sd
RrDeadline
}
if((RrFs $Hs[$N-1]) -cnotin @('NTFS','ReFS')){RrRefuse 'filesystem'}
RrStall 'after-open'
$SeedBytes=RrReadAll $Hs[$Anc+2] ([int]$F0[$Anc+2].S);if($null -eq $SeedBytes){RrRefuse 'read'}
$RouteBytes=RrReadAll $Hs[$Anc+3] ([int]$F0[$Anc+3].S);if($null -eq $RouteBytes){RrRefuse 'read'}
RrStall 'before-recheck'
for($ix=0;$ix -lt $N;$ix++){
$f=RrFacts $Hs[$ix];$id=RrId $Hs[$ix];$sd=RrSd $Hs[$ix];$p=$F0[$ix]
if($null -eq $f -or $null -eq $id -or $null -eq $sd){RrRefuse 'recheck'}
if($f.A -ne $p.A -or $f.V -cne $p.V -or $f.L -ne $p.L -or $f.B -cne $p.B -or $id -cne $I0[$ix]){RrRefuse 'identity-changed'}
if($ix -ge ($Anc+2) -and ($f.S -cne $p.S -or $f.M -cne $p.M)){RrRefuse 'content-changed'}
if($sd -cne $D0[$ix]){RrRefuse 'descriptor-changed'}
if(-not [string]::Equals((RrFinal $Hs[$ix]),$Names[$ix],[StringComparison]::Ordinal)){RrRefuse 'final-path-changed'}
}
RrDeadline
if(-not (RrRelease)){RrEmit 'REFUSED release' ($FailBase+1)}
$Ev=[object[]]::new($N)
for($ix=0;$ix -lt $N;$ix++){$leaf=$ix -ge ($Anc+2);$len=[int64]0;if($leaf){$len=[int64]$F0[$ix].S};$e=RrEvidence $D0[$ix] (-not $leaf) $len ($ix -gt 0);if($null -eq $e){RrRefuse 'evidence'};$Ev[$ix]=$e}
$Json=ConvertTo-Json -InputObject $Ev -Compress -Depth 6
RrDeadline
RrEmit ('OK SID='+$Sid+' EV='+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Json))+' SEED='+[Convert]::ToBase64String($SeedBytes)+' ROUTE='+[Convert]::ToBase64String($RouteBytes)) 0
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

type Role = "ancestor" | "state-root" | "store" | "seed" | "route";

interface ExactChain {
  readonly launchId: string;
  readonly paths: readonly string[];
  readonly roles: readonly Role[];
  readonly ancestors: number;
}

const SEED_BASENAME_PATTERN = /^[0-9a-f]{32}\.seed\.json$/u;

/**
 * The exact ordered chain for one inherited seed path, or `null`. Lexical
 * only: the path must be a strict ordinary drive path (the transcript
 * reader's rule: uppercase drive, no UNC or device form, no `.`/`..`, no
 * trailing dot or space, no reserved device stem, no stream) that is exactly
 * the store's seed path derived from its own grandparent as the state root,
 * and the state root must not be a drive root. Short names, case variants, and
 * aliases are refused by the helper's exact final-path check.
 */
function exactChain(seedPath: unknown): ExactChain | null {
  const lexical = windowsClaudeTranscriptAncestors(seedPath);
  if (lexical === null || typeof seedPath !== "string") return null;
  const name = win32.basename(seedPath);
  if (!SEED_BASENAME_PATTERN.test(name)) return null;
  const launchId = name.slice(0, 32);
  const store = win32.dirname(seedPath);
  const stateRoot = win32.dirname(store);
  if (win32.basename(store) !== NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME) return null;
  // The store's own Windows layout (`nativeClaudeAttachSeedPath` and
  // `nativeClaudeAttachRoutePath` on win32), spelled with win32 path rules so
  // the derivation is identical on every host.
  if (win32.join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${launchId}.seed.json`) !== seedPath) return null;
  const routePath = win32.join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${launchId}.json`);
  if (windowsClaudeTranscriptAncestors(routePath) === null) return null;
  // `lexical` is drive root .. store; the state root and store are its last two.
  if (lexical.length < 3 || lexical[lexical.length - 1] !== store || lexical[lexical.length - 2] !== stateRoot) return null;
  const paths = [...lexical, seedPath, routePath];
  if (paths.length > MAX_CHAIN) return null;
  const ancestors = lexical.length - 2;
  const roles: Role[] = paths.map((_, index) => index < ancestors ? "ancestor"
    : index === ancestors ? "state-root" : index === ancestors + 1 ? "store" : index === ancestors + 2 ? "seed" : "route");
  return { launchId, paths, roles, ancestors };
}

interface Launch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly startupFrame: Buffer;
}

function buildLaunch(powershellPath: string, chain: ExactChain, budgetMs: number, nonce: string,
  stall: NativeClaudeAttachWindowsReadProbe["stall"]): Launch {
  const stallAt = stall === undefined ? "" : stall.at;
  const stallMs = stall === undefined ? 0 : stall.ms;
  if (stallAt !== "" && stallAt !== "after-open" && stallAt !== "before-recheck") throw new Error("stall point");
  if (!Number.isSafeInteger(stallMs) || stallMs < 0 || stallMs > 600_000) throw new Error("stall ms");
  const source = render(SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(NATIVE_CLAUDE_ATTACH_WINDOWS_READ_FAIL_BASE),
    BUDGET_MS: String(budgetMs),
    STALL_AT: stallAt,
    STALL_MS: String(stallMs),
    STALL_MARKER: NATIVE_CLAUDE_ATTACH_WINDOWS_READ_STALL_MARKER,
    CHAIN: chain.paths.map((path) => `'${utf16Base64(path)}'`).join(","),
    N_ANC: String(chain.ancestors),
    SEED_MAX: String(MAX_NATIVE_CLAUDE_ATTACH_SEED_BYTES),
    ROUTE_MAX: String(MAX_NATIVE_CLAUDE_ATTACH_ROUTE_BYTES),
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${BOOT_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const bootstrap = render(BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(BOOT_FAIL_MIN),
    FAIL_BASE: String(NATIVE_CLAUDE_ATTACH_WINDOWS_READ_FAIL_BASE),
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
  };
}

/* ------------------------------------------------------------ classification */

const RECORD = /^PRG-WAR1 ([0-9a-f]{32}) ([^\n]*)\n$/u;
const BASE64 = "[A-Za-z0-9+/]*={0,2}";
const OK_RECORD = new RegExp(`^OK SID=(S-1-[0-9]+(?:-[0-9]+){1,15}) EV=(${BASE64}) SEED=(${BASE64}) ROUTE=(${BASE64})$`, "u");

function strictBase64(text: string): Buffer | null {
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

/**
 * One closed helper record into a route, or `undefined`. Pure: the helper's
 * evidence is classified with the canonical classifiers by chain role, then
 * the leaf bytes go through the store's own validators.
 */
function classifyRecord(
  stdout: Buffer, nonce: string, chain: ExactChain, observe: NativeClaudeAttachWindowsReadProbe["observeEvidence"],
): NativeClaudeAttachRoute | undefined {
  if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) return undefined;
  const record = RECORD.exec(stdout.toString("ascii"));
  if (record === null || record[1] !== nonce) return undefined;
  const ok = OK_RECORD.exec(record[2]!);
  if (ok === null) return undefined;
  const currentSid = ok[1]!.toUpperCase();
  const evidenceBytes = strictBase64(ok[2]!);
  const seedBytes = strictBase64(ok[3]!);
  const routeBytes = strictBase64(ok[4]!);
  if (evidenceBytes === null || seedBytes === null || routeBytes === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(evidenceBytes));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== chain.paths.length) return undefined;
  const evidence: WindowsAclDescriptorEvidence[] = [];
  for (const entry of parsed) {
    const value = parseWindowsAclDescriptorEvidence(entry);
    if (value === null) return undefined;
    evidence.push(value);
  }
  observe?.(evidence);
  for (const [index, role] of chain.roles.entries()) {
    const item = evidence[index]!;
    const leaf = role === "seed" || role === "route";
    if (item.isDirectory === leaf || item.isReparsePoint || item.parentExists !== (index > 0)) return undefined;
    if (leaf && item.fileLength !== (role === "seed" ? seedBytes.length : routeBytes.length)) return undefined;
    const refusals = role === "ancestor"
      ? [classifyReplacementProtectedAncestorAclEvidence(item, currentSid)]
      : role === "state-root"
        ? [classifyOwnerControlledAclEvidence(item, currentSid), classifyPrivateDescriptorEvidence(item, currentSid, "dir")]
        : [classifyPrivateDescriptorEvidence(item, currentSid, role === "store" ? "dir" : "file")];
    if (refusals.some((reason) => reason !== null)) return undefined;
  }
  return nativeClaudeAttachRouteFromVerifiedWindowsBytes(chain.launchId, seedBytes, routeBytes);
}

/* ------------------------------------------------------------------ reader */

const productionSpawn: NativeClaudeAttachWindowsReadSpawn = (file, args, options) => nodeSpawn(file, [...args], options);

/** Time kept back from the helper so a killed child can settle before the deadline. */
function cleanupReserveMs(deadlineMs: number): number {
  return Math.min(400, Math.floor(deadlineMs / 4));
}

function isEnvironment(value: unknown): value is Readonly<Record<string, string>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.values(value).every((entry) => typeof entry === "string");
}

/**
 * Read the exact inherited seed's current route within `deadlineMs`, or
 * refuse. Never throws, never writes, never touches the filesystem from Node,
 * and resolves no later than the deadline fixed at entry.
 */
export function readNativeClaudeAttachRouteWindowsBounded(
  seedPath: string,
  options: NativeClaudeAttachWindowsReadOptions,
  probe: NativeClaudeAttachWindowsReadProbe = {},
): Promise<NativeClaudeAttachWindowsReadResult> {
  const now = probe.now ?? (() => performance.now());
  // The one absolute deadline, fixed before anything else.
  const startedAt = now();
  const refused = (reason: NativeClaudeAttachWindowsReadRefusal): Promise<NativeClaudeAttachWindowsReadResult> =>
    Promise.resolve({ status: "refused", reason });
  if ((probe.platform ?? process.platform) !== "win32") return refused("unsupported-platform");
  const opts = typeof options === "object" && options !== null ? options : undefined;
  const deadlineMs = opts?.deadlineMs;
  if (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs)
    || deadlineMs < 1 || deadlineMs > NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS) {
    return refused("invalid-request");
  }
  const cancel = opts?.signal;
  if (cancel !== undefined && !(cancel instanceof AbortSignal)) return refused("invalid-request");
  if (cancel?.aborted === true) return refused("cancelled");
  const callerDeadlineAt = opts?.deadlineAtMs;
  if (callerDeadlineAt !== undefined && (typeof callerDeadlineAt !== "number" || !Number.isFinite(callerDeadlineAt))) {
    return refused("invalid-request");
  }
  const deadlineAt = Math.min(startedAt + deadlineMs, callerDeadlineAt ?? Number.POSITIVE_INFINITY);
  let launch: Launch;
  let chain: ExactChain;
  let env: Readonly<Record<string, string>>;
  const nonce = randomBytes(16).toString("hex");
  try {
    const powershellPath = validatePowerShellPath(opts?.powershellPath);
    if (!isEnvironment(opts?.helperEnvironment)) return refused("invalid-request");
    env = { ...opts.helperEnvironment };
    const exact = exactChain(seedPath);
    if (exact === null) return refused("invalid-request");
    chain = exact;
    const budgetMs = Math.floor(deadlineAt - cleanupReserveMs(deadlineMs) - now());
    if (budgetMs <= 0) return refused("deadline");
    launch = buildLaunch(powershellPath, chain, budgetMs, nonce, probe.stall);
  } catch {
    return refused("invalid-request");
  }
  const killAt = deadlineAt - cleanupReserveMs(deadlineMs);

  return new Promise((resolve) => {
    let settled = false;
    let result: NativeClaudeAttachWindowsReadResult = { status: "refused", reason: "unavailable" };
    let killTimer: NodeJS.Timeout | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let child: ChildProcess | undefined;
    let onCancel: (() => void) | undefined;
    const chunks: Buffer[] = [];
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (onCancel !== undefined) cancel?.removeEventListener("abort", onCancel);
      resolve(result);
    };
    // The deadline itself: whatever has not been accepted by now is refused,
    // even if a killed child has not yet reported its exit. The partial
    // receipt is discarded, and the caller releases its own references to the
    // exact owned child — its three pipes and its process handle — so a child
    // that Windows has not yet reported closed cannot keep the caller alive.
    // This never claims the child exited; only a checked `close` before the
    // deadline can produce a result.
    deadlineTimer = setTimeout(() => {
      result = { status: "refused", reason: "deadline" };
      chunks.length = 0;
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
    // The spawn boundary itself: preparation (rendering the launch and the
    // startup frame) may have been delayed past the kill point, and a queued
    // timer cannot stop a spawn that runs first. Cancelled, or already in the
    // cleanup window: nothing starts.
    if (cancel?.aborted === true || !(now() < killAt)) {
      result = { status: "refused", reason: cancel?.aborted === true ? "cancelled" : "deadline" };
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
      finish();
      return;
    }
    const owned: ChildProcess = child;
    const { stdin, stdout, stderr } = owned;
    if (stdin == null || stdout == null || stderr == null) {
      try { owned.kill(); } catch { /* nothing more can be done */ }
      finish();
      return;
    }
    // Budget expiry: kill the exact owned child (ending it releases every
    // handle it held); the deadline timer still bounds the settlement wait.
    killTimer = setTimeout(() => {
      result = { status: "refused", reason: "deadline" };
      try { owned.kill(); } catch { /* the deadline timer still settles */ }
    }, Math.max(0, killAt - now()));
    // Cancellation: the same termination as a budget expiry, earlier. The
    // deadline timer still bounds the settlement wait.
    if (cancel !== undefined) {
      onCancel = (): void => {
        if (settled) return;
        result = { status: "refused", reason: "cancelled" };
        chunks.length = 0;
        try { owned.kill(); } catch { /* close or the deadline settles */ }
      };
      cancel.addEventListener("abort", onCancel, { once: true });
      if (cancel.aborted) onCancel();
    }
    let stdoutBytes = 0;
    let stdoutFailed = false;
    let overrun = false;
    let spawned = false;
    owned.on("spawn", () => { spawned = true; });
    owned.on("error", () => {
      if (!spawned) finish();
    });
    stdin.on("error", () => { /* the helper's own record decides */ });
    stdout.on("error", () => { stdoutFailed = true; });
    stderr.on("error", () => { /* `close` decides */ });
    stderr.on("data", () => { /* drained and discarded */ });
    stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        overrun = true;
        chunks.length = 0;
        try { owned.kill(); } catch { /* close or the deadline settles */ }
        return;
      }
      chunks.push(chunk);
    });
    owned.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      const closedAt = now();
      if (result.status === "refused" && (result.reason === "deadline" || result.reason === "cancelled")) {
        finish();
        return;
      }
      if (spawned && !overrun && !stdoutFailed && stdout.readableEnded && code === 0 && signal === null
        && Number.isFinite(closedAt) && closedAt < killAt) {
        let route: NativeClaudeAttachRoute | undefined;
        try {
          route = classifyRecord(Buffer.concat(chunks), nonce, chain, probe.observeEvidence);
        } catch {
          route = undefined;
        }
        if (route !== undefined && now() < deadlineAt) result = { status: "loaded", route };
      }
      chunks.length = 0;
      finish();
    });
    try {
      stdin.end(launch.startupFrame);
    } catch {
      /* the bootstrap refuses a missing frame */
    }
  });
}
