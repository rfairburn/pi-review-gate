/**
 * #912 prerequisite: Windows exact-image Claude runner that HOLDS the
 * inventory context. Contract: ./native-windows-claude-held-context-contract.
 *
 * ## What this module is
 *
 * A second, separate implementation beside the reviewed version-only runner
 * (./native-windows-claude-version-runner), which it does not modify, extend,
 * or replace: that runner keeps its binding, argv, environment, record
 * grammar, and behavior byte for byte. This one is INERT: no launcher, main,
 * instances, host composition, or resolver imports it, it has no default
 * PowerShell, and it is constructed only by its tests. It never invokes a
 * provider account by itself; what runs is whatever exact executable a caller
 * names, with exactly one of two frozen argv sets.
 *
 * ## Mechanism (same stock components as the version-only runner)
 *
 * Node spawns the caller-supplied, shape-validated System32 Windows PowerShell
 * 5.1 directly (no shell, hidden, not detached, private pipes) with a fixed
 * `-NoProfile` `-EncodedCommand` bootstrap that refuses anything but
 * FullLanguage, reads one framed source from its private stdin, pins its
 * length and SHA-256, and dot-sources it. The helper process receives the
 * version probe's allowlist with only `USERPROFILE` set to the caller's own
 * host value (so PowerShell 5.1 can start); it never receives the
 * configuration-bearing name or `PWD`. The helper's own working directory
 * (inherited from Node) never reaches the exact child, whose directory is the
 * explicit, bound `CreateProcessW` argument. The source defines kernel32 P/Invoke in memory
 * (Reflection.Emit) and then, inside one monotonic window:
 *
 * 1. Requires each chain's drive (executable, workspace, configuration) to be
 *    a local volume, then opens, root first: every ancestor of the executable,
 *    the executable, every directory from the drive root down to the
 *    workspace, the caller-named workspace anchor (one existing entry directly
 *    inside the workspace), every directory from the drive root down to the
 *    configuration directory, and the selected existing `.claude.json`.
 *    Every open uses the
 *    exact path, `FILE_FLAG_OPEN_REPARSE_POINT`, and NO delete sharing;
 *    directories share read/write (as the reviewed runner), files share read
 *    only, so neither the executable nor `.claude.json` can be written,
 *    renamed, replaced, or removed while held, and a pre-existing writer makes
 *    the open itself fail. `.claude.json` is opened with the minimum access
 *    that makes its share mode binding and is never read: there is no
 *    `ReadFile` import and its handle is never wrapped in a stream. Each held
 *    handle must be a non-reparse directory or regular file whose volume
 *    serial, file id, and creation time (for files also size, last-write, and
 *    change time) equal the expected ones, and whose normalized DOS path read
 *    back from the handle (`GetFinalPathNameByHandleW`) equals `\\?\` plus the
 *    requested spelling exactly, so a case variant, short name, or redirected
 *    spelling is refused.
 *
 *    Every held directory also stays NON-EMPTY for the whole lease: it
 *    contains a held entry that cannot be deleted or renamed (the next chain
 *    component, the executable, `.claude.json`, or the workspace anchor). That
 *    is what keeps the spellings bound between checkpoints. Observed on Windows
 *    11 NTFS: a handle opened only for `FILE_WRITE_ATTRIBUTES`, which share
 *    modes do not govern, turns an EMPTY held directory into a junction in place
 *    whatever share mode the holder chose, while the same request on a
 *    non-empty directory fails with `ERROR_DIR_NOT_EMPTY`. Directory share
 *    modes therefore stay read/write; denying write sharing would not close
 *    that gap. An empty workspace has no anchor and cannot be leased. Because
 *    that rule is an NTFS behavior, each chain's drive root must report the
 *    `NTFS` file system through its own held handle
 *    (`GetVolumeInformationByHandleW`) before anything is created; any other
 *    file system is refused (`unsupported-filesystem`). A volume mounted inside
 *    a chain is a reparse point and is refused, so every held object lives on
 *    its chain root's volume. Held folders and the anchor still share
 *    read/write: their contents are not made read-only.
 * 2. Binds the working directory to one held directory handle: in
 *    `image-parent` mode the last held ancestor (the executable's parent), in
 *    `held-workspace` mode the last held workspace-chain directory (the exact
 *    canonical workspace, kept non-empty by its anchor). Rechecks every held
 *    object and that binding immediately before `CreateProcessW`
 *    (`before-create`), creates the child exactly as the reviewed runner does
 *    (explicit application name, fixed command line, that bound cwd, exact
 *    Unicode environment block, suspended, handle list of three pipe ends, job
 *    list naming the owned kill-on-close job), and before resume confirms job
 *    membership, requires the suspended image's native name to equal the held
 *    executable's NT path, reads the suspended child's own normalized process
 *    parameters (`NtQueryInformationProcess` + `ReadProcessMemory` on the
 *    owned process handle) and requires its current directory to be exactly
 *    the bound cwd plus the trailing separator Windows records, its
 *    environment block to be byte-identical to the rendered one (so in
 *    `held-workspace` mode `PWD` is exactly the workspace and nothing else was
 *    added), and its command line to be exactly the leg's fixed command line,
 *    and rechecks every held object and the binding (`before-resume`).
 * 3. Captures under one combined byte cap and the run deadline, terminates the
 *    owned job, observes the exact process handle's exit, witnesses the job
 *    empty, drains both pipes, then — with every context handle still open —
 *    rechecks every held object again (`after-settlement`) before closing
 *    every handle it owns.
 *
 * Node accepts one closed record with the per-run nonce, the matching exit
 * code, nothing else on stdout (bounded separately, in proportion to the
 * leg's byte cap), a closed runner whose stdout reached EOF without error, and
 * `close` strictly before the final deadline; a positive record must also
 * report exactly the spec's held-object count, exactly the spec's
 * working-directory mode, and the exact child parameters. A caller abort before the
 * spawn starts nothing (`not-created`); an abort observed at any point after
 * the spawn (including one raised during the spawn call, and one that another
 * listener tried to swallow) kills the helper by its exact handle and is never
 * a positive receipt: `close` rechecks `signal.aborted` before accepting a
 * record. A throwing or non-finite caller clock after the spawn kills the
 * helper and resolves `unsettled` or `spawn-uncertain`. Any late, malformed,
 * or uncertain answer is `unsettled` or `spawn-uncertain`; nothing throws or
 * rejects.
 *
 * ## Trust boundary and residual facts (stated, not claimed)
 *
 * Same same-user boundary as the reviewed runner: an attacker running as the
 * same user is not sandboxed. The child's working directory is verified as the
 * string its suspended process parameters record, and that spelling names a
 * held, rechecked, non-reparse chain; the child's own loader opens the
 * directory by that spelling during initialization (no cwd handle exists
 * before resume), and nothing about the child after resume is observed beyond
 * the held handles. The non-empty rule rests on NTFS refusing a
 * junction or symbolic link on a non-empty directory; a reparse tag that a
 * kernel filter driver handles on a non-empty directory is outside this
 * same-user boundary and is not claimed. A writable mapping created before the
 * configuration was opened is not excluded beyond its stamps. The receipt
 * proves what the runner held, not what the child read: never that Claude used
 * that configuration object, that a daemon's workspace is the held one, build
 * compatibility, or an attach selector.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";

import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import { resolveTrustedSystemPowerShell } from "./network/peer-state-windows-permissions";
import {
  WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
  buildWindowsClaudeDaemonLegEnvironment,
  selectWindowsClaudeDaemonConfig,
  windowsClaudeDaemonDirectoryPath,
} from "./native-windows-claude-daemon-inventory-shape";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_ARGS,
  WINDOWS_CLAUDE_HELD_CONTEXT_BINDING,
  WINDOWS_CLAUDE_HELD_CONTEXT_CHECKPOINTS,
  WINDOWS_CLAUDE_HELD_CONTEXT_CHILD_PARAMETERS,
  WINDOWS_CLAUDE_HELD_CONTEXT_CONFIG_BASENAME,
  WINDOWS_CLAUDE_HELD_CONTEXT_PWD_NAME,
  isWindowsClaudeHeldContextCwdMode,
  windowsClaudeHeldContextObjectCount,
  windowsClaudeHeldWorkspaceLegEnvironment,
  type WindowsClaudeHeldContextCwdMode,
  type WindowsClaudeHeldContextEvidence,
  type WindowsClaudeHeldContextLeg,
  type WindowsClaudeHeldContextRunBounds,
  type WindowsClaudeHeldContextRunReceipt,
  type WindowsClaudeHeldContextRunSpec,
  type WindowsClaudeHeldContextRunner,
} from "./native-windows-claude-held-context-contract";
import {
  WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
  WINDOWS_CLAUDE_VERSION_PROBE_TIMEOUT_MS,
  WINDOWS_CLAUDE_VERSION_ENV_PASSTHROUGH,
  WINDOWS_CLAUDE_VERSION_ENV_PINNED_EMPTY,
  buildWindowsClaudeVersionEnvironment,
  windowsClaudeTargetAncestors,
  type WindowsDirectVersionRunKind,
  type WindowsExpectedDirectory,
} from "./native-windows-claude-version-probe";
import {
  WINDOWS_CLAUDE_VERSION_RUNNER_SPAWN_OPTIONS,
  buildWindowsClaudeVersionRunnerHelperEnvironment,
} from "./native-windows-claude-version-runner";

/* --------------------------------------------------------------- constants */

/** Exit-code base of this runner's reserved range ("PRH\0"), distinct from the version-only runner's. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE = 0x5052_4800;

/** Runner exit codes paired with each closed record. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT: Readonly<Record<string, number>> = Object.freeze({
  exited: 0,
  "not-created": WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE + 1,
  "terminated-before-resume": WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE + 2,
  unsettled: WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE + 3,
  "context-lost": WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE + 4,
});

/** Bootstrap refusals (no source ran, so no child exists): BASE + 50..59. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOT_FAIL_MIN = WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE + 50;
export const WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOT_FAIL_MAX = WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE + 59;

/** Exit code the runner gives job members it terminates. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_TERMINATE_CODE = WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE + 0x30;

/** Startup frame magic, followed by 8 decimal digits and `\n`. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOT_MAGIC = "PRG-WHC1 ";
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOT_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 64 * 1024;
/** Bootstrap written → startup frame read (runner-side). */
const STARTUP_FRAME_MS = WINDOWS_CLAUDE_VERSION_PROBE_TIMEOUT_MS;
/** Same measured `-EncodedCommand` command-line bound as the version-only runner. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_MAX_COMMAND_LINE = 8_192;

/** Largest accepted helper stdout for a leg whose byte cap is `maxOutputBytes`: one record carrying at most that cap in base64. */
export function windowsClaudeHeldContextRecordCap(maxOutputBytes: number): number {
  return 4 * Math.ceil(maxOutputBytes / 3) + 1024;
}

/** Per-leg ceiling of the combined stdout+stderr byte cap. */
const LEG_MAX_OUTPUT: Readonly<Record<WindowsClaudeHeldContextLeg, number>> = Object.freeze({
  version: WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
  inventory: WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
});

const FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const I64_MAX = 0x7fff_ffff_ffff_ffffn;
const NONCE_PATTERN = /^[0-9a-f]{32}$/u;

/* ------------------------------------------------------------------ scripts */

/** Fixed command-line bootstrap (the version-only runner's framing, with this runner's magic and range). */
export const WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function HcBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$HcBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){HcBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){HcBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-WHC1 ([0-9]{8})\n$')
if(-not $BootM.Success){HcBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){HcBootFail 54}
if($BootLen -ne __SRC_LEN__){HcBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){HcBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){HcBootFail 51}
if($BootTask.Result -ne $BootLen){HcBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){HcBootFail 57}
try{$HcBlock=[ScriptBlock]::Create($BootText)}catch{HcBootFail 58}
}catch{HcBootFail 59}
if($null -eq $HcBlock){HcBootFail 59}
$BootText=$null;$BootSrc=$null
. $HcBlock
`;

/**
 * Shared held-context binder functions of the runner source, exported so a
 * separately reviewed exact-image consumer reuses these exact bytes instead of a
 * copy: no placeholders; they need `$K`, `$Z`, `$Owned`, `$Held`, `$CwdE`, `$CwdN`,
 * `$CwdDos`, `$ImgH`, `$ImgNt`, `$HProc`, `$CmdLine`, `$EnvB`, and the consumer's own
 * `HcNotCreated`. The runner template below embeds it verbatim.
 */
export const WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE = String.raw`function HcS([string]$b){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b))}
function HcW([string]$s){,([Text.Encoding]::Unicode.GetBytes($s+[char]0))}
function HcClose([IntPtr]$h){[void]$Owned.Remove($h);return $K::CloseHandle($h)}
function HcFacts([IntPtr]$h){try{$b=[byte[]]::new(52);if(-not $K::GetFileInformationByHandle($h,$b)){return $null};$x=[byte[]]::new(40);if(-not $K::GetFileInformationByHandleEx($h,0,$x,40)){return $null};$y=[byte[]]::new(24);$w=$null;if($K::GetFileInformationByHandleEx($h,18,$y,24)){$w=[string][BitConverter]::ToUInt64($y,0)};@{A=[BitConverter]::ToUInt32($b,0);V=[string][BitConverter]::ToUInt32($b,28);W=$w;S=[string](([uint64][BitConverter]::ToUInt32($b,32) -shl 32) -bor [uint64][BitConverter]::ToUInt32($b,36));I=[string](([uint64][BitConverter]::ToUInt32($b,44) -shl 32) -bor [uint64][BitConverter]::ToUInt32($b,48));B=[string][BitConverter]::ToInt64($b,4);M=[string][BitConverter]::ToInt64($b,20);C=[string][BitConverter]::ToInt64($x,24)}}catch{return $null}}
function HcDirOk($f,$e){$null -ne $f -and ($f.A -band 0x10) -ne 0 -and ($f.A -band 0x400) -eq 0 -and ($f.V -ceq $e.V -or $f.W -ceq $e.V) -and $f.I -ceq $e.I -and $f.B -ceq $e.B}
function HcFileOk($f,$e){$null -ne $f -and ($f.A -band 0x410) -eq 0 -and ($f.V -ceq $e.V -or $f.W -ceq $e.V) -and $f.I -ceq $e.I -and $f.S -ceq $e.S -and $f.M -ceq $e.M -and $f.C -ceq $e.C -and $f.B -ceq $e.B}
function HcFinal([IntPtr]$h,[int]$flags){try{$nb=[byte[]]::new(2048);$n=$K::GetFinalPathNameByHandleW($h,$nb,1024,$flags);if($n -le 0 -or $n -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($nb,0,$n*2)}catch{return $null}}
function HcSame($a,[string]$b){$null -ne $a -and [string]::Equals([string]$a,$b,[StringComparison]::Ordinal)}
function HcNtfs([IntPtr]$h){try{$fs=[byte[]]::new(64);if(-not $K::GetVolumeInformationByHandleW($h,$Z,0,$Z,$Z,$Z,$fs,32)){return $false};HcSame (([Text.Encoding]::Unicode.GetString($fs)).Split([char]0)[0]) 'NTFS'}catch{return $false}}
function HcAnyOk($f,$e){$null -ne $f -and ($f.A -band 0x400) -eq 0 -and ($f.V -ceq $e.V -or $f.W -ceq $e.V) -and $f.I -ceq $e.I -and $f.B -ceq $e.B}
function HcKindOk($f,$e){if($e.K -ceq 'D'){return (HcDirOk $f $e)};if($e.K -ceq 'F'){return (HcFileOk $f $e)};if($e.K -ceq 'A'){return (HcAnyOk $f $e)};$false}
function HcObjOk($e){$f=HcFacts $e.H;(HcKindOk $f $e) -and (HcSame (HcFinal $e.H 0) $e.N)}
function HcHeldOk{try{foreach($e in @($Held.ToArray())){if(-not (HcObjOk $e)){return $false}};if($null -eq $CwdE -or -not (HcSame (HcFinal $CwdE.H 0) $CwdN)){return $false};return (HcSame (HcFinal $ImgH 0xA) $ImgNt)}catch{return $false}}
function HcHeldTrue{$r=HcHeldOk;$r -is [bool] -and $r}
function HcRead([long]$at,[int]$n){if($at -le 0 -or $n -le 0){return $null};$b=[byte[]]::new($n);$got=[IntPtr[]]::new(1);if(-not $K::ReadProcessMemory($HProc,[IntPtr]$at,$b,[IntPtr]$n,$got) -or $got[0].ToInt64() -ne $n){return $null};,$b}
function HcBytesEq($a,$b){$null -ne $a -and $null -ne $b -and $a.Length -eq $b.Length -and [string]::Equals([Convert]::ToBase64String($a),[Convert]::ToBase64String($b),[StringComparison]::Ordinal)}
function HcUstr($par,[int]$off,$want){$n=[int][BitConverter]::ToUInt16($par,$off);if($n -ne $want.Length){return $false};HcBytesEq (HcRead ([BitConverter]::ToInt64($par,$off+8)) $n) $want}
function HcParamsOk{try{
$pbi=[byte[]]::new(48);$rl=[int[]]::new(1)
if($K::NtQueryInformationProcess($HProc,0,$pbi,48,$rl) -ne 0 -or $rl[0] -ne 48){return $false}
$pp=HcRead ([BitConverter]::ToInt64($pbi,8)+0x20) 8;if($null -eq $pp){return $false}
$par=HcRead ([BitConverter]::ToInt64($pp,0)) 0x400;if($null -eq $par){return $false}
if([BitConverter]::ToUInt32($par,4) -lt 0x3F8 -or ([BitConverter]::ToUInt32($par,8) -band 1) -eq 0){return $false}
if(-not (HcUstr $par 0x38 ([Text.Encoding]::Unicode.GetBytes($CwdDos)))){return $false}
if(-not (HcUstr $par 0x70 ([Text.Encoding]::Unicode.GetBytes($CmdLine)))){return $false}
if([BitConverter]::ToInt64($par,0x3F0) -ne $EnvB.Length){return $false}
return (HcBytesEq (HcRead ([BitConverter]::ToInt64($par,0x80)) $EnvB.Length) $EnvB)
}catch{return $false}}
function HcParamsTrue{$r=HcParamsOk;$r -is [bool] -and $r}
function HcHold([string]$path,[string]$kind,$e,[string]$stage){
$share=if($kind -ceq 'F'){1}else{3};$flags=if($kind -ceq 'F'){0x00200000}else{0x02200000}
$h=$K::CreateFileW((HcW $path),0x100081,$share,$Z,3,$flags,$Z)
if($h.ToInt64() -eq -1 -or $h -eq $Z){HcNotCreated ($stage+'-open')}
$Owned.Add($h);$e.H=$h;$e.K=$kind;$e.N='\\?\'+$path
if(-not (HcKindOk (HcFacts $h) $e)){HcNotCreated ($stage+'-identity')}
if(-not (HcSame (HcFinal $h 0) $e.N)){HcNotCreated ($stage+'-canonical')}
if($kind -ceq 'D' -and $path.Length -eq 3 -and -not (HcNtfs $h)){HcNotCreated 'unsupported-filesystem'}
$Held.Add($e)
}
function HcChain($ps,$vs,$is,$bs,[string]$stage){for($ix=0;$ix -lt $ps.Count;$ix++){HcHold (HcS $ps[$ix]) 'D' @{V=$vs[$ix];I=$is[$ix];B=$bs[$ix]} $stage}}`;

/** Shared prerequisite checks and in-memory kernel32/ntdll P/Invoke definition (`$K`); embedded verbatim in the runner template. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE = String.raw`if($PSVersionTable.PSVersion.Major -ne 5){HcNotCreated 'ps-version'}
if([IntPtr]::Size -ne 8){HcNotCreated 'bitness'}
if([Environment]::OSVersion.Version -lt [Version]'10.0'){HcNotCreated 'os-version'}
try{
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgHc'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgHc').DefineType('PrgHcK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute]
$DC=$DI.GetConstructor([Type[]]@([string]))
$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function HcDef([string]$name,[Type]$ret,[Type[]]$parms){$mb=$TB.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@('kernel32.dll'),$DF,[object[]]@($true,$name)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TA=[IntPtr[]];$TJ=[int[]];$TV=[Type]::GetType('System.Void')
HcDef 'CreateFileW' $TI @($TY,$TN,$TN,$TI,$TN,$TN,$TI)
HcDef 'GetDriveTypeW' $TN @($TY)
HcDef 'GetVolumeInformationByHandleW' $TF @($TI,$TI,$TN,$TI,$TI,$TI,$TY,$TN)
HcDef 'GetFileInformationByHandle' $TF @($TI,$TY)
HcDef 'GetFileInformationByHandleEx' $TF @($TI,$TN,$TY,$TN)
HcDef 'GetFinalPathNameByHandleW' $TN @($TI,$TY,$TN,$TN)
HcDef 'CreatePipe' $TF @($TA,$TA,$TI,$TN)
HcDef 'SetHandleInformation' $TF @($TI,$TN,$TN)
HcDef 'InitializeProcThreadAttributeList' $TF @($TI,$TN,$TN,$TA)
HcDef 'UpdateProcThreadAttribute' $TF @($TI,$TN,$TI,$TI,$TI,$TI,$TI)
HcDef 'DeleteProcThreadAttributeList' $TV @($TI)
HcDef 'CreateProcessW' $TF @($TY,$TY,$TI,$TI,$TF,$TN,$TY,$TY,$TY,$TY)
HcDef 'CreateJobObjectW' $TI @($TI,$TI)
HcDef 'SetInformationJobObject' $TF @($TI,$TN,$TY,$TN)
HcDef 'QueryInformationJobObject' $TF @($TI,$TN,$TY,$TN,$TI)
HcDef 'IsProcessInJob' $TF @($TI,$TI,$TJ)
HcDef 'QueryFullProcessImageNameW' $TF @($TI,$TN,$TY,$TJ)
HcDef 'ResumeThread' $TN @($TI)
HcDef 'TerminateProcess' $TF @($TI,$TN)
HcDef 'TerminateJobObject' $TF @($TI,$TN)
HcDef 'WaitForSingleObject' $TN @($TI,$TN)
HcDef 'GetExitCodeProcess' $TF @($TI,$TJ)
HcDef 'CloseHandle' $TF @($TI)
HcDef 'ReadProcessMemory' $TF @($TI,$TI,$TY,$TI,$TA)
$mb=$TB.DefineMethod('NtQueryInformationProcess',[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$TN,[Type[]]@($TI,$TN,$TY,$TN,$TJ));$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@('ntdll.dll'),$DF,[object[]]@($false,'NtQueryInformationProcess')))
$K=$TB.CreateType()
}catch{HcNotCreated 'interop-define'}`;

/**
 * Shared context load, hold, and working-directory binding (every held chain,
 * the executable, the workspace anchor, the configuration directory and file);
 * its placeholders are rendered from {@linkcode bindWindowsClaudeHeldContext}. Needs
 * `$RunEnd` and `HcNow`. Embedded verbatim in the runner template.
 */
export const WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE = String.raw`$CwdMode='__CWD_MODE__';$CwdE=$null;$File=HcS '__FILE__';$Cwd=HcS '__CWD__';$CwdN='\\?\'+$Cwd;$CwdDos=if($Cwd.EndsWith('\')){$Cwd}else{$Cwd+'\'};$Tail=HcS '__TAIL__';$CmdLine=HcS '__CMDLINE__';$CfgFile=HcS '__CFG_P__';$Anchor=HcS '__ANCHOR_P__'
$EnvB=[Convert]::FromBase64String('__ENV__')
$AncP=@(__ANC_P__);$AncV=@(__ANC_V__);$AncI=@(__ANC_I__);$AncB=@(__ANC_B__)
$WsP=@(__WS_P__);$WsV=@(__WS_V__);$WsI=@(__WS_I__);$WsB=@(__WS_B__)
$CdP=@(__CD_P__);$CdV=@(__CD_V__);$CdI=@(__CD_I__);$CdB=@(__CD_B__)
$ImgE=@{V='__IMG_V__';I='__IMG_I__';S='__IMG_S__';M='__IMG_M__';C='__IMG_C__';B='__IMG_B__'}
$CfgE=@{V='__CFG_V__';I='__CFG_I__';S='__CFG_S__';M='__CFG_M__';C='__CFG_C__';B='__CFG_B__'}
$AnchorE=@{V='__ANCHOR_V__';I='__ANCHOR_I__';B='__ANCHOR_B__'}
if((HcNow) -ge $RunEnd){HcNotCreated 'deadline'}
foreach($r in @($AncP[0],$WsP[0],$CdP[0])){if($K::GetDriveTypeW((HcW (HcS $r))) -notin @(2,3,5,6)){HcNotCreated 'nonlocal-volume'}}
HcChain $AncP $AncV $AncI $AncB 'ancestor'
HcHold $File 'F' $ImgE 'image'
$ImgH=$ImgE.H;$FileW=HcW $File
$ImgNt=HcFinal $ImgH 0xA
if($null -eq $ImgNt -or -not $ImgNt.StartsWith('\Device\',[StringComparison]::Ordinal) -or -not $ImgNt.EndsWith($Tail,[StringComparison]::Ordinal)){HcNotCreated 'image-name'}
HcChain $WsP $WsV $WsI $WsB 'workspace'
HcHold $Anchor 'A' $AnchorE 'workspace-anchor'
HcChain $CdP $CdV $CdI $CdB 'config-dir'
HcHold $CfgFile 'F' $CfgE 'config-file'
if($Held.Count -ne __HELD_COUNT__){HcNotCreated 'held-count'}
if($CwdMode -ceq 'image-parent'){$CwdE=$Held[$AncP.Count-1]}elseif($CwdMode -ceq 'held-workspace'){$CwdE=$Held[$AncP.Count+$WsP.Count]}
if($null -eq $CwdE -or $CwdE.K -cne 'D' -or -not (HcSame $CwdE.N $CwdN)){HcNotCreated 'cwd-unbound'}`;

/**
 * The runner body; travels only as the startup frame. Every string datum is
 * base64 UTF-16LE; identity values are decimal strings compared ordinally.
 * PowerShell 5.1 syntax only; no backticks, no `${...}`, no cmdlets, every
 * statement value is consumed, and stdout carries only the one record written
 * by `HcEmit`. Shared mutable flags live in one hashtable so no scope
 * modifier is needed.
 *
 * ## Native layout read by `HcParamsOk` (x64, as observed on Windows 11)
 *
 * The before-resume child-parameter check reads these x64 offsets. They are
 * not a documented Win32 contract; they are the layout observed on the
 * Windows 11 host where the native tests ran, and no other Windows version
 * is claimed:
 *
 * | Structure | Field | Offset |
 * | --- | --- | --- |
 * | `PROCESS_BASIC_INFORMATION` (48 bytes, class 0) | `PebBaseAddress` | `8` |
 * | `PEB` | `ProcessParameters` | `0x20` |
 * | `RTL_USER_PROCESS_PARAMETERS` | `Length` (must be at least `0x3F8`) | `4` |
 * | | `Flags` (bit 0 `RTL_USER_PROC_PARAMS_NORMALIZED` required) | `8` |
 * | | `CurrentDirectory.DosPath` (`UNICODE_STRING`; `Buffer` at `0x40`) | `0x38` |
 * | | `CommandLine` (`UNICODE_STRING`; `Buffer` at `0x78`) | `0x70` |
 * | | `Environment` (pointer) | `0x80` |
 * | | `EnvironmentSize` (bytes) | `0x3F0` |
 *
 * Observed on Windows 11 for a `CREATE_SUSPENDED` child: the parameters are
 * already normalized (absolute pointers), `DosPath` is the cwd plus one
 * trailing separator (a drive root keeps its single one), the cwd handle is
 * not yet open, and `EnvironmentSize` equals the passed block's byte length.
 * Only the fields above are checked, not the rest of the native layout. A
 * failed or short read, a `Length` below `0x3F8`, a clear normalized flag, or
 * any mismatch in a checked field makes the check false, so the child is
 * terminated before resume (`PRERESUME child-parameters`) in either mode.
 */
export const WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$Z=[IntPtr]::Zero
$Maybe=$false;$Created=$false;$CloseFail=$false;$Job=$Z;$HProc=$Z;$HThread=$Z;$OutSt=$null;$ErrSt=$null;$ImgH=$Z;$ImgNt=$null
$Flag=@{Trapped=$false;PostOk=$false}
$Owned=[Collections.Generic.List[IntPtr]]::new();$Mem=[Collections.Generic.List[IntPtr]]::new();$Held=[Collections.Generic.List[object]]::new()
$Clock=[Diagnostics.Stopwatch]::StartNew();$Freq=[double][Diagnostics.Stopwatch]::Frequency
$RunEnd=[double]'__DEADLINE_MS__'
$HcOut=[Console]::OpenStandardOutput()
function HcNow{[double][Diagnostics.Stopwatch]::GetTimestamp()/$Freq*1000.0}
function HcLeft([double]$end){$ms=[Math]::Floor($end-(HcNow));if($ms -le 0){return 0};[int][Math]::Min($ms,600000)}
function HcEmit([string]$line,[int]$code){$b=[Text.Encoding]::ASCII.GetBytes('PRG-WHC1 '+$Nonce+' '+$line+[char]10);try{$HcOut.Write($b,0,$b.Length);$HcOut.Flush()}catch{};exit $code}
function HcNotCreated([string]$stage){HcEmit ('NOTCREATED '+$stage) ($FailBase+1)}
${WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE}
function HcDrain($st,[double]$end){
if($null -eq $st){return $true}
try{
while(-not $st.Eof){
if((HcLeft $end) -le 0){return $false}
if($null -eq $st.Task){$st.Task=$st.Fs.ReadAsync($st.Buf,0,$st.Buf.Length)}
if(-not $st.Task.IsCompleted){[void]$st.Task.Wait((HcLeft $end))}
if($st.Task.Status -ne 'RanToCompletion'){return $false}
if($st.Task.Result -eq 0){$st.Eof=$true}else{$st.Task=$null}
}
$st.Fs.Dispose()
}catch{return $false};$true}
function HcTeardown([double]$settledAt=(HcNow)){$CleanEnd=[Math]::Min($settledAt,$RunEnd)+__CLEANUP_MS__;$ok=$true;try{
if($HProc -ne $Z){[void]$K::TerminateProcess($HProc,__TERM_CODE__)}
if($Job -ne $Z){[void]$K::TerminateJobObject($Job,__TERM_CODE__)}
if($HProc -eq $Z -or $K::WaitForSingleObject($HProc,(HcLeft $CleanEnd)) -ne 0){$ok=$false}
$acct=[byte[]]::new(48);$ids=[byte[]]::new(8200);$empty=$false
while($Job -ne $Z){if($K::QueryInformationJobObject($Job,1,$acct,48,$Z) -and $K::QueryInformationJobObject($Job,3,$ids,8200,$Z)){if([BitConverter]::ToInt32($acct,40) -eq 0 -and [BitConverter]::ToInt32($ids,0) -eq 0 -and [BitConverter]::ToInt32($ids,4) -eq 0){$empty=$true;break}};if((HcLeft $CleanEnd) -le 0){break};[Threading.Thread]::Sleep(10)}
if(-not $empty){$ok=$false}
if(-not (HcDrain $OutSt $CleanEnd)){$ok=$false}
if(-not (HcDrain $ErrSt $CleanEnd)){$ok=$false}
if($ok){$Flag.PostOk=(HcHeldTrue)}
foreach($h in @($Owned.ToArray())){if(-not $K::CloseHandle($h)){$ok=$false}};$Owned.Clear()
foreach($m in @($Mem.ToArray())){[Runtime.InteropServices.Marshal]::FreeHGlobal($m)};$Mem.Clear()
}catch{$ok=$false};$ok -and -not $CloseFail -and (HcNow) -lt $CleanEnd}
function HcUnsettled([string]$stage){[void](HcTeardown);HcEmit ('UNSETTLED '+$stage) ($FailBase+3)}
function HcPreResume([string]$stage){if(HcTeardown){HcEmit ('PRERESUME '+$stage+' ACTIVE=0 LISTED=0') ($FailBase+2)};HcEmit ('UNSETTLED '+$stage) ($FailBase+3)}
trap{if($Flag.Trapped){HcEmit 'UNSETTLED unexpected' ($FailBase+3)};$Flag.Trapped=$true;if($Created){HcUnsettled 'unexpected'};if($Maybe){HcEmit 'UNSETTLED create-uncertain' ($FailBase+3)};HcNotCreated 'unexpected'}
${WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE}
${WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE}
$Job=$K::CreateJobObjectW($Z,$Z)
if($Job -eq $Z){HcNotCreated 'job-create'};$Owned.Add($Job)
$Lim=[byte[]]::new(144);[BitConverter]::GetBytes([int]0x2000).CopyTo($Lim,16)
if(-not $K::SetInformationJobObject($Job,9,$Lim,144)){HcNotCreated 'job-limit'}
$PipeH=[IntPtr[]]::new(6)
for($ix=0;$ix -lt 3;$ix++){$PipeR=[IntPtr[]]::new(1);$PipeW=[IntPtr[]]::new(1);if(-not $K::CreatePipe($PipeR,$PipeW,$Z,0)){HcNotCreated 'pipe'};$Owned.Add($PipeR[0]);$Owned.Add($PipeW[0]);$PipeH[2*$ix]=$PipeR[0];$PipeH[2*$ix+1]=$PipeW[0]}
$InR=$PipeH[0];$OutR=$PipeH[2];$OutW=$PipeH[3];$ErrR=$PipeH[4];$ErrW=$PipeH[5]
if(-not (HcClose $PipeH[1])){HcNotCreated 'pipe'}
foreach($h in @($InR,$OutW,$ErrW)){if(-not $K::SetHandleInformation($h,1,1)){HcNotCreated 'inherit'}}
$AlSize=[IntPtr[]]::new(1)
[void]$K::InitializeProcThreadAttributeList($Z,2,0,$AlSize)
if($AlSize[0] -eq $Z){HcNotCreated 'attr'}
$AttrList=[Runtime.InteropServices.Marshal]::AllocHGlobal($AlSize[0]);$Mem.Add($AttrList)
if(-not $K::InitializeProcThreadAttributeList($AttrList,2,0,$AlSize)){HcNotCreated 'attr'}
$HList=[Runtime.InteropServices.Marshal]::AllocHGlobal(24);$Mem.Add($HList)
[Runtime.InteropServices.Marshal]::WriteIntPtr($HList,0,$InR);[Runtime.InteropServices.Marshal]::WriteIntPtr($HList,8,$OutW);[Runtime.InteropServices.Marshal]::WriteIntPtr($HList,16,$ErrW)
if(-not $K::UpdateProcThreadAttribute($AttrList,0,[IntPtr]0x20002,$HList,[IntPtr]24,$Z,$Z)){$K::DeleteProcThreadAttributeList($AttrList);HcNotCreated 'attr'}
$JList=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);$Mem.Add($JList);[Runtime.InteropServices.Marshal]::WriteIntPtr($JList,0,$Job)
if(-not $K::UpdateProcThreadAttribute($AttrList,0,[IntPtr]0x2000D,$JList,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($AttrList);HcNotCreated 'job-list'}
$Si=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($Si,0);[BitConverter]::GetBytes([int]0x100).CopyTo($Si,60)
[BitConverter]::GetBytes($InR.ToInt64()).CopyTo($Si,80);[BitConverter]::GetBytes($OutW.ToInt64()).CopyTo($Si,88);[BitConverter]::GetBytes($ErrW.ToInt64()).CopyTo($Si,96);[BitConverter]::GetBytes($AttrList.ToInt64()).CopyTo($Si,104)
$CmdW=HcW $CmdLine;$CwdW=HcW $Cwd;$Pi=[byte[]]::new(24)
if((HcNow) -ge $RunEnd){$K::DeleteProcThreadAttributeList($AttrList);HcNotCreated 'deadline'}
if(-not (HcHeldTrue)){$K::DeleteProcThreadAttributeList($AttrList);HcNotCreated 'context-changed'}
$Maybe=$true
$Made=$K::CreateProcessW($FileW,$CmdW,$Z,$Z,$true,0x08080404,$EnvB,$CwdW,$Si,$Pi)
if($Made){$HProc=[IntPtr][BitConverter]::ToInt64($Pi,0);$HThread=[IntPtr][BitConverter]::ToInt64($Pi,8);$Owned.Add($HProc);$Owned.Add($HThread);$Created=$true}
$Maybe=$false
$K::DeleteProcThreadAttributeList($AttrList)
$SideOk=$true;foreach($h in @($InR,$OutW,$ErrW)){if(-not (HcClose $h)){$SideOk=$false}}
if(-not $Made){HcNotCreated 'create'}
if(-not $SideOk){HcUnsettled 'pipe-close'}
$InJob=[int[]]::new(1)
if(-not ($K::IsProcessInJob($HProc,$Job,$InJob) -and $InJob[0] -ne 0)){HcPreResume 'job-member'}
$Nb=[byte[]]::new(2048);$Nn=[int[]]::new(1);$Nn[0]=1024
if(-not $K::QueryFullProcessImageNameW($HProc,1,$Nb,$Nn) -or $Nn[0] -le 0 -or $Nn[0] -ge 1024){HcPreResume 'image-query'}
$ChildNt=[Text.Encoding]::Unicode.GetString($Nb,0,$Nn[0]*2)
if(-not [string]::Equals($ChildNt,$ImgNt,[StringComparison]::Ordinal)){HcPreResume 'image-mismatch'}
if(-not (HcParamsTrue)){HcPreResume 'child-parameters'}
if(-not (HcHeldTrue)){HcPreResume 'context-changed'}
try{
$OutSt=@{Fs=[IO.FileStream]::new([Microsoft.Win32.SafeHandles.SafeFileHandle]::new($OutR,$false),[IO.FileAccess]::Read,4096,$false);Buf=[byte[]]::new(4096);Task=$null;Eof=$false;Keep=$true}
$ErrSt=@{Fs=[IO.FileStream]::new([Microsoft.Win32.SafeHandles.SafeFileHandle]::new($ErrR,$false),[IO.FileAccess]::Read,4096,$false);Buf=[byte[]]::new(4096);Task=$null;Eof=$false;Keep=$false}
}catch{HcPreResume 'stream'}
if((HcNow) -ge $RunEnd){HcPreResume 'deadline'}
$Prev=$K::ResumeThread($HThread)
if($Prev -ne 1){HcUnsettled 'resume'}
if(-not (HcClose $HThread)){$CloseFail=$true};$HThread=$Z
$Total=0;$Kind=$null;$Exited=$false;$CaptureMs=-1;$Kept=[IO.MemoryStream]::new();$Max=__MAX_OUT__;$SettleAt=$null
try{
$OutSt.Task=$OutSt.Fs.ReadAsync($OutSt.Buf,0,4096);$ErrSt.Task=$ErrSt.Fs.ReadAsync($ErrSt.Buf,0,4096)
while($null -eq $Kind){
foreach($st in @($OutSt,$ErrSt)){
if($null -ne $Kind){break}
if($st.Eof -or -not $st.Task.IsCompleted){continue}
if($st.Task.Status -ne 'RanToCompletion'){$Kind='output-failed';break}
$n=$st.Task.Result
if($n -eq 0){$st.Eof=$true;$st.Task=$null;continue}
$Total+=$n
if($Total -gt $Max){$Kind='oversized';$st.Task=$null;break}
if($st.Keep){$Kept.Write($st.Buf,0,$n)}
$st.Task=$st.Fs.ReadAsync($st.Buf,0,4096)
}
if($null -ne $Kind){break}
if(-not $Exited -and $K::WaitForSingleObject($HProc,0) -eq 0){$Exited=$true}
$Left=HcLeft $RunEnd
if($Exited -and $OutSt.Eof -and $ErrSt.Eof){if($Left -le 0){$Kind='timeout'}else{$Kind='completed';$CaptureMs=$Clock.ElapsedMilliseconds};break}
if($Left -le 0){$Kind='timeout';break}
$Pend=@();foreach($st in @($OutSt,$ErrSt)){if(-not $st.Eof){$Pend+=$st.Task}}
if($Pend.Count -gt 0){try{[void][Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]$Pend,[int][Math]::Min($Left,20))}catch{}}else{[void]$K::WaitForSingleObject($HProc,[int][Math]::Min($Left,20))}
}
$SettleAt=HcNow
if($Kind -eq 'completed'){$Ec=[int[]]::new(1);if(-not $K::GetExitCodeProcess($HProc,$Ec)){$Kind='output-failed'}elseif($Ec[0] -ne 0){$Kind='abnormal-exit'}}
}catch{$Kind='output-failed'}
if($null -eq $SettleAt){$SettleAt=HcNow}
if(-not (HcTeardown $SettleAt)){HcEmit 'UNSETTLED teardown' ($FailBase+3)}
if(-not $Flag.PostOk){HcEmit 'LOST after-settlement ACTIVE=0 LISTED=0' ($FailBase+4)}
$Cap=if($Kind -eq 'completed'){[string]$CaptureMs}else{'-'}
$B64=if($Kind -eq 'completed'){[Convert]::ToBase64String($Kept.ToArray())}else{''}
HcEmit ('EXITED '+$Kind+' BYTES='+$Total+' CAPTURE='+$Cap+' TOTAL='+$Clock.ElapsedMilliseconds+' ACTIVE=0 LISTED=0 HELD='+$Held.Count+' CWD='+$CwdMode+' PARAMS=cwd,environment,command-line CHECKS=before-create,before-resume,after-settlement OUT='+$B64) 0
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

function utf16Base64(text: string): string {
  return Buffer.from(text, "utf16le").toString("base64");
}

function decimal(value: bigint, max: bigint): string {
  if (typeof value !== "bigint" || value < 0n || value > max) throw new Error("identity value out of range");
  return value.toString(10);
}

/** Unix-epoch nanoseconds (libuv's conversion) → exact FILETIME ticks, or a throw. */
function filetimeTicks(ns: bigint): string {
  if (typeof ns !== "bigint" || ns % 100n !== 0n) throw new Error("time is not FILETIME-exact");
  return decimal(ns / 100n + FILETIME_UNIX_EPOCH, I64_MAX);
}

function directoryIdentity(value: unknown): WindowsExpectedDirectory {
  if (value === null || typeof value !== "object") throw new Error("directory identity missing");
  const { dev, ino, birthtimeNs } = value as WindowsExpectedDirectory;
  if (typeof dev !== "bigint" || typeof ino !== "bigint" || typeof birthtimeNs !== "bigint" || ino <= 0n) {
    throw new Error("directory identity malformed");
  }
  return { dev, ino, birthtimeNs };
}

interface FileStamps {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly birthtimeNs: bigint;
}

function fileStamps(value: unknown, what: string): FileStamps {
  if (value === null || typeof value !== "object") throw new Error(`${what} identity missing`);
  const { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs } = value as FileStamps;
  if (typeof dev !== "bigint" || typeof ino !== "bigint" || typeof size !== "bigint" || typeof mtimeNs !== "bigint"
    || typeof ctimeNs !== "bigint" || typeof birthtimeNs !== "bigint" || ino <= 0n || size <= 0n || ctimeNs <= 0n) {
    throw new Error(`${what} identity malformed`);
  }
  return { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs };
}

/** `C:\a\b` → `["C:\", "C:\a", "C:\a\b"]` for an admitted directory, or a throw. */
function directoryChain(value: unknown, what: string): { readonly path: string; readonly chain: readonly string[] } {
  const path = windowsClaudeDaemonDirectoryPath(value);
  if (path === null) throw new Error(`${what} is not an admitted directory`);
  const root = path.slice(0, 3);
  const parts = path.slice(3).split("\\");
  const chain = [root];
  for (let index = 1; index <= parts.length; index += 1) chain.push(`${root}${parts.slice(0, index).join("\\")}`);
  return { path, chain };
}

function identities(value: unknown, length: number, what: string): readonly WindowsExpectedDirectory[] {
  if (!Array.isArray(value) || value.length !== length) throw new Error(`${what} identities must cover every directory`);
  // Validated from own indices into a locally owned array: the caller's array methods are never called.
  const result: WindowsExpectedDirectory[] = [];
  for (let index = 0; index < length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) throw new Error(`${what} identity missing`);
    result.push(directoryIdentity((value as unknown[])[index]));
  }
  return result;
}

/**
 * The exact target environment for `leg` and the helper's base allowlist, or a
 * throw: the given object must equal, entry for entry, the reviewed inventory
 * leg environment for the selected configuration.
 *
 * The exact own names are checked BEFORE any value is read, so a credential or
 * any other name outside the allowlist is refused on its name alone and its
 * value (or getter) is never touched. Each admitted value is then read once
 * into a snapshot, and the comparison uses only that snapshot, so an inherited
 * value can never stand in for a missing own entry.
 *
 * `held-workspace` admits exactly one more own name, `PWD`, whose value must
 * be exactly the validated workspace; `image-parent` admits no `PWD`. The
 * helper base never carries `PWD`.
 */
function legEnvironment(
  leg: WindowsClaudeHeldContextLeg,
  given: unknown,
  config: { readonly basis: unknown; readonly dir: string; readonly file: string },
  cwdMode: WindowsClaudeHeldContextCwdMode,
  workspace: string,
): { readonly target: Readonly<Record<string, string>>; readonly base: Readonly<Record<string, string>> } {
  if (given === null || typeof given !== "object" || Array.isArray(given)) throw new Error("env missing");
  const names = new Set<string>([...WINDOWS_CLAUDE_VERSION_ENV_PASSTHROUGH, ...WINDOWS_CLAUDE_VERSION_ENV_PINNED_EMPTY]);
  if (leg === "inventory" && config.basis === "config-dir") names.add("CLAUDE_CONFIG_DIR");
  if (cwdMode === "held-workspace") names.add(WINDOWS_CLAUDE_HELD_CONTEXT_PWD_NAME);
  const keys = Object.keys(given);
  if (keys.length !== names.size || keys.some((key) => !names.has(key))) throw new Error("unexpected environment names");
  const entries = keys.map((key): readonly [string, string] => {
    const value: unknown = (given as Record<string, unknown>)[key];
    if (typeof value !== "string") throw new Error("env values must be strings");
    return [key, value];
  });
  const snapshot: Readonly<Record<string, string>> = Object.fromEntries(entries);
  // The allowlist fills absent optional names with "": rebuild from nonempty entries only.
  const source = Object.fromEntries(entries.filter(([, value]) => value !== ""));
  const base = buildWindowsClaudeVersionEnvironment(source);
  const watch = config.basis === "config-dir"
    ? selectWindowsClaudeDaemonConfig({ CLAUDE_CONFIG_DIR: config.dir })
    : config.basis === "user-profile" ? selectWindowsClaudeDaemonConfig({ USERPROFILE: config.dir }) : null;
  if (base === null || watch === null || watch.basis !== config.basis || watch.dir !== config.dir || watch.file !== config.file) {
    throw new Error("configuration selection is not exact");
  }
  const legTarget = buildWindowsClaudeDaemonLegEnvironment(source, leg, watch);
  // The PWD value comes from the validated workspace, never from the given entry: the given entry must merely equal it.
  const target = legTarget === null ? null
    : cwdMode === "held-workspace" ? windowsClaudeHeldWorkspaceLegEnvironment(legTarget, workspace) : legTarget;
  if (target === null || entries.length !== Object.keys(target).length
    || Object.entries(target).some(([name, value]) => !Object.prototype.hasOwnProperty.call(snapshot, name) || snapshot[name] !== value)) {
    throw new Error("env must be the exact inventory leg environment");
  }
  return { target, base };
}

/**
 * The validated held context of one exact run: everything both the runner and a
 * separately reviewed exact-image consumer bind before anything is rendered.
 */
export interface WindowsClaudeHeldContextBinding {
  readonly file: string;
  readonly cwdMode: WindowsClaudeHeldContextCwdMode;
  /** The one directory the mode admits (the bound child working directory). */
  readonly cwd: string;
  readonly workspace: string;
  /** The exact `CreateProcessW` target environment. */
  readonly env: Readonly<Record<string, string>>;
  /** The allowlist without any configuration name or `PWD` (the helper's base). */
  readonly helperBaseEnv: Readonly<Record<string, string>>;
  readonly heldObjects: number;
  /**
   * The placeholder values of {@linkcode WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE}
   * (including the command line rendered from the trusted argv), or a throw for a
   * malformed environment entry. Called only after the caller's own bounds checks,
   * so the runner keeps its exact refusal order.
   */
  readonly contextValues: () => Readonly<Record<string, string>>;
}

/**
 * Validate one exact held context (direct `.exe`, closed working-directory mode
 * with its one cwd, image fingerprint equal to the original verification
 * fingerprint, identity chains, workspace anchor, selected `.claude.json`, and
 * the exact `envLeg` environment), or throw, rendering nothing. `argv` is a
 * TRUSTED frozen tuple the caller already compared; the command line is rendered
 * from it, never from caller input. Shared, unchanged, by
 * {@linkcode buildWindowsClaudeHeldContextRunnerLaunch} and the held attach client.
 */
export function bindWindowsClaudeHeldContext(
  spec: Omit<WindowsClaudeHeldContextRunSpec, "leg" | "args">,
  envLeg: WindowsClaudeHeldContextLeg,
  argv: readonly string[],
): WindowsClaudeHeldContextBinding {
  const file = spec.file;
  const ancestors = windowsClaudeTargetAncestors(file);
  if (ancestors === null || typeof file !== "string") throw new Error("file is not an admitted direct .exe");
  const cwdMode: unknown = spec.cwdMode;
  if (!isWindowsClaudeHeldContextCwdMode(cwdMode)) throw new Error("cwdMode must be image-parent or held-workspace");
  // Read once; compared ordinally against the mode's one admitted directory below.
  const requestedCwd: unknown = spec.cwd;
  const verified = spec.verified;
  if (verified === null || typeof verified !== "object") throw new Error("verification fingerprint missing");
  const image = fileStamps(spec.image, "image");
  if (verified.dev !== image.dev || verified.ino !== image.ino || verified.size !== image.size
    || verified.mtimeNs !== image.mtimeNs || verified.ctimeNs !== image.ctimeNs) {
    throw new Error("image fingerprint must equal the original verification fingerprint");
  }
  const ancestorChain = identities(spec.ancestorIdentities, ancestors.length, "ancestor");
  const workspace = directoryChain(spec.workspace, "workspace");
  const workspaceChain = identities(spec.workspaceIdentities, workspace.chain.length, "workspace");
  // The one directory the mode admits, and the held chain element the helper binds it to.
  const cwd = cwdMode === "held-workspace" ? workspace.path : ancestors[ancestors.length - 1]!;
  if (typeof requestedCwd !== "string" || requestedCwd !== cwd) {
    throw new Error(cwdMode === "held-workspace" ? "cwd must be exactly the held workspace" : "cwd must be the executable's parent");
  }
  const anchor = spec.workspaceAnchor;
  if (anchor === null || typeof anchor !== "object") throw new Error("workspace anchor missing");
  const anchorName = anchor.name;
  // One path component, admitted by the same component rules as every other path here.
  if (typeof anchorName !== "string" || anchorName.length === 0 || /[\\/]/u.test(anchorName)
    || windowsClaudeDaemonDirectoryPath(`${workspace.path}\\${anchorName}`) !== `${workspace.path}\\${anchorName}`) {
    throw new Error("workspace anchor must be one admitted entry name");
  }
  const anchorPath = `${workspace.path}\\${anchorName}`;
  const anchorIdentity = directoryIdentity(anchor.identity);
  const config = spec.config;
  if (config === null || typeof config !== "object") throw new Error("config missing");
  const configDir = directoryChain(config.dir, "configuration directory");
  // Derived once from the validated directory. The caller's `file` is read exactly once, for this
  // comparison; the derived path is what the environment is matched against and what the helper holds.
  const configPath = `${configDir.path}\\${WINDOWS_CLAUDE_HELD_CONTEXT_CONFIG_BASENAME}`;
  if (config.file !== configPath) {
    throw new Error("configuration file must be the directory's .claude.json");
  }
  const configChain = identities(config.dirIdentities, configDir.chain.length, "configuration directory");
  const configFile = fileStamps(config.fileIdentity, "configuration file");
  const environment = legEnvironment(envLeg, spec.env, { basis: config.basis, dir: configDir.path, file: configPath }, cwdMode, workspace.path);
  const heldObjects = windowsClaudeHeldContextObjectCount(ancestors.length, workspace.chain.length, configDir.chain.length);
  const contextValues = (): Readonly<Record<string, string>> => {
    // Windows requires a case-insensitively sorted Unicode block, double-NUL terminated.
    const entries = Object.entries(environment.target).sort(([a], [b]) => {
      const left = a.toUpperCase();
      const right = b.toUpperCase();
      return left < right ? -1 : left > right ? 1 : 0;
    });
    for (const [name, value] of entries) {
      if (/[\u0000=]/u.test(name) || value.includes("\u0000")) throw new Error("environment entry malformed");
    }
    const envBlock = `${entries.map(([name, value]) => `${name}=${value}`).join("\u0000")}\u0000\u0000`;
    const quotedList = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(",");
    return {
      HELD_COUNT: String(heldObjects),
      CWD_MODE: cwdMode,
      FILE: utf16Base64(file),
      CWD: utf16Base64(cwd),
      TAIL: utf16Base64(file.slice(2)),
      CMDLINE: utf16Base64(`"${file}" ${argv.join(" ")}`),
      ENV: Buffer.from(envBlock, "utf16le").toString("base64"),
      ANC_P: quotedList(ancestors.map(utf16Base64)),
      ANC_V: quotedList(ancestorChain.map((entry) => decimal(entry.dev, U64_MAX))),
      ANC_I: quotedList(ancestorChain.map((entry) => decimal(entry.ino, U64_MAX))),
      ANC_B: quotedList(ancestorChain.map((entry) => filetimeTicks(entry.birthtimeNs))),
      IMG_V: decimal(image.dev, U64_MAX),
      IMG_I: decimal(image.ino, U64_MAX),
      IMG_S: decimal(image.size, U64_MAX),
      IMG_M: filetimeTicks(image.mtimeNs),
      IMG_C: filetimeTicks(image.ctimeNs),
      IMG_B: filetimeTicks(image.birthtimeNs),
      WS_P: quotedList(workspace.chain.map(utf16Base64)),
      WS_V: quotedList(workspaceChain.map((entry) => decimal(entry.dev, U64_MAX))),
      WS_I: quotedList(workspaceChain.map((entry) => decimal(entry.ino, U64_MAX))),
      WS_B: quotedList(workspaceChain.map((entry) => filetimeTicks(entry.birthtimeNs))),
      CD_P: quotedList(configDir.chain.map(utf16Base64)),
      CD_V: quotedList(configChain.map((entry) => decimal(entry.dev, U64_MAX))),
      CD_I: quotedList(configChain.map((entry) => decimal(entry.ino, U64_MAX))),
      CD_B: quotedList(configChain.map((entry) => filetimeTicks(entry.birthtimeNs))),
      CFG_P: utf16Base64(configPath),
      CFG_V: decimal(configFile.dev, U64_MAX),
      CFG_I: decimal(configFile.ino, U64_MAX),
      CFG_S: decimal(configFile.size, U64_MAX),
      CFG_M: filetimeTicks(configFile.mtimeNs),
      CFG_C: filetimeTicks(configFile.ctimeNs),
      CFG_B: filetimeTicks(configFile.birthtimeNs),
      ANCHOR_P: utf16Base64(anchorPath),
      ANCHOR_V: decimal(anchorIdentity.dev, U64_MAX),
      ANCHOR_I: decimal(anchorIdentity.ino, U64_MAX),
      ANCHOR_B: filetimeTicks(anchorIdentity.birthtimeNs),
    };
  };
  return Object.freeze({
    file,
    cwdMode,
    cwd,
    workspace: workspace.path,
    env: environment.target,
    helperBaseEnv: environment.base,
    heldObjects,
    contextValues,
  });
}

/** One validated runner launch: what Node spawns and the one startup frame it writes. */
export interface WindowsClaudeHeldContextRunnerLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly bootstrap: string;
  readonly source: string;
  readonly sourceSha256: string;
  readonly startupFrame: Buffer;
  readonly commandLineLength: number;
  /** The exact `CreateProcessW` target environment. */
  readonly env: Readonly<Record<string, string>>;
  /** The allowlist without any configuration name or `PWD` (the helper's base). */
  readonly helperBaseEnv: Readonly<Record<string, string>>;
  readonly heldObjects: number;
  /** The validated working-directory mode; a positive record must report exactly this. */
  readonly cwdMode: WindowsClaudeHeldContextCwdMode;
}

export interface WindowsClaudeHeldContextRunnerLaunchInput {
  readonly powershellPath: string;
  readonly spec: WindowsClaudeHeldContextRunSpec;
  readonly bounds: WindowsClaudeHeldContextRunBounds;
  /** Absolute run deadline on the shared performance counter, in milliseconds. */
  readonly counterDeadlineMs: number;
  readonly nonce: string;
}

/**
 * Validate one exact held-context run and render the runner. Throws
 * (rendering nothing) for anything but an admitted direct `.exe`, a leg's
 * frozen argv, one closed working-directory mode with exactly its cwd (the
 * executable's parent, or the exact canonical workspace spelling) and its
 * environment (no `PWD`, or exactly `PWD` = workspace), an image fingerprint equal to the
 * original verification fingerprint, the exact leg environment, admitted
 * workspace and configuration directories with the `.claude.json` basename,
 * complete identity chains, and in-range bounds.
 */
export function buildWindowsClaudeHeldContextRunnerLaunch(input: WindowsClaudeHeldContextRunnerLaunchInput): WindowsClaudeHeldContextRunnerLaunch {
  const powershellPath = validatePowerShellPath(input.powershellPath);
  const { spec, bounds, counterDeadlineMs, nonce } = input;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("nonce must be 32 lowercase hex");
  if (spec === null || typeof spec !== "object") throw new Error("spec missing");
  const leg = spec.leg;
  if (leg !== "version" && leg !== "inventory") throw new Error("leg must be version or inventory");
  const legArgs = WINDOWS_CLAUDE_HELD_CONTEXT_ARGS[leg];
  const args = spec.args;
  // Compared from the trusted tuple on own indices: a sparse array or an overridden method never passes.
  // The command line is always rendered from the frozen tuple, never from `args`.
  if (!Array.isArray(args) || args.length !== legArgs.length
    || legArgs.some((arg, index) => !Object.prototype.hasOwnProperty.call(args, index) || args[index] !== arg)) {
    throw new Error("args must be exactly the leg's argv");
  }
  const binding = bindWindowsClaudeHeldContext(spec, leg, legArgs);
  if (bounds === null || typeof bounds !== "object") throw new Error("bounds missing");
  const { cleanupMs, maxOutputBytes } = bounds;
  if (!Number.isInteger(cleanupMs) || cleanupMs <= 0 || cleanupMs > WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS) {
    throw new Error("cleanupMs out of range");
  }
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0 || maxOutputBytes > LEG_MAX_OUTPUT[leg]) {
    throw new Error("maxOutputBytes out of range");
  }
  if (typeof counterDeadlineMs !== "number" || !Number.isFinite(counterDeadlineMs) || counterDeadlineMs <= 0) {
    throw new Error("counter deadline malformed");
  }

  const context = binding.contextValues();
  const source = render(WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE),
    DEADLINE_MS: counterDeadlineMs.toFixed(3),
    CLEANUP_MS: String(cleanupMs),
    MAX_OUT: String(maxOutputBytes),
    TERM_CODE: String(WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_TERMINATE_CODE),
    ...context,
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("runner source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOT_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const startupFrame = Buffer.concat([Buffer.from(header, "ascii"), Buffer.from(source, "ascii")]);
  const bootstrap = render(WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_FAIL_BASE),
    HEAD_LEN: String(BOOT_HEADER_BYTES),
    FRAME_MS: String(STARTUP_FRAME_MS),
    MAX_SRC: String(MAX_SOURCE_BYTES),
    SRC_LEN: String(source.length),
    SRC_SHA: sourceSha256,
  });
  const encoded = Buffer.from(bootstrap, "utf16le").toString("base64");
  const runnerArgs = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
  const commandLineLength = `"${powershellPath}" `.length + runnerArgs.join(" ").length;
  if (commandLineLength > WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_MAX_COMMAND_LINE) throw new Error("runner command line too long");
  return Object.freeze({
    file: powershellPath,
    args: Object.freeze(runnerArgs),
    bootstrap,
    source,
    sourceSha256,
    startupFrame,
    commandLineLength,
    env: binding.env,
    helperBaseEnv: binding.helperBaseEnv,
    heldObjects: binding.heldObjects,
    cwdMode: binding.cwdMode,
  });
}

/* ------------------------------------------------------------ classification */

const NOT_CREATED: WindowsClaudeHeldContextRunReceipt = Object.freeze({ exactChild: "not-created" });
const UNSETTLED: WindowsClaudeHeldContextRunReceipt = Object.freeze({ exactChild: "unsettled" });
const SPAWN_UNCERTAIN: WindowsClaudeHeldContextRunReceipt = Object.freeze({ exactChild: "spawn-uncertain" });

const RECORD = /^PRG-WHC1 ([0-9a-f]{32}) (.*)\n$/u;
const STAGE = "([a-z][a-z-]{0,31})";
const NOT_CREATED_RECORD = new RegExp(`^NOTCREATED ${STAGE}$`, "u");
const PRE_RESUME_RECORD = new RegExp(`^PRERESUME ${STAGE} ACTIVE=0 LISTED=0$`, "u");
const UNSETTLED_RECORD = new RegExp(`^UNSETTLED ${STAGE}$`, "u");
const LOST_RECORD = /^LOST after-settlement ACTIVE=0 LISTED=0$/u;
const EXITED_RECORD =
  /^EXITED (completed|timeout|oversized|abnormal-exit|output-failed) BYTES=(0|[1-9][0-9]{0,9}) CAPTURE=(-|0|[1-9][0-9]{0,9}) TOTAL=(0|[1-9][0-9]{0,9}) ACTIVE=0 LISTED=0 HELD=([1-9][0-9]{0,3}) CWD=(image-parent|held-workspace) PARAMS=cwd,environment,command-line CHECKS=before-create,before-resume,after-settlement OUT=([A-Za-z0-9+/]*={0,2})$/u;

/** Facts Node observed about one finished runner process. */
export interface WindowsClaudeHeldContextRunnerExit {
  /** Every stdout byte the runner wrote (bounded by the caller). */
  readonly stdout: Buffer;
  readonly code: number | null;
  readonly signal: string | null;
  /** Monotonic time (the caller's clock) at which `close` was observed. */
  readonly receivedAt: number;
  readonly nonce: string;
  readonly maxOutputBytes: number;
  /** The spec's held-object count; a positive record must report exactly this. */
  readonly heldObjects: number;
  /** The spec's working-directory mode; a positive record must report exactly this (never a downgrade). */
  readonly cwdMode: WindowsClaudeHeldContextCwdMode;
}

/**
 * Map one closed runner process into a receipt. Only the exact record with the
 * matching nonce and exit code counts; `exited` additionally needs the kernel
 * empty-job witness, the suspended child's exact parameters, all three
 * checkpoints, the exact held-object count, and exactly the spec's
 * working-directory mode. Never throws.
 */
export function classifyWindowsClaudeHeldContextRunnerExit(exit: WindowsClaudeHeldContextRunnerExit): WindowsClaudeHeldContextRunReceipt {
  try {
    const { stdout, code, signal, receivedAt, nonce, maxOutputBytes, heldObjects, cwdMode } = exit;
    if (!Buffer.isBuffer(stdout) || !Number.isFinite(receivedAt)) return UNSETTLED;
    if (stdout.length === 0) {
      // Only an explicit bootstrap refusal proves the body (and so any child) never ran.
      return signal === null && typeof code === "number"
        && code >= WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOT_FAIL_MIN && code <= WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_BOOT_FAIL_MAX
        ? NOT_CREATED
        : SPAWN_UNCERTAIN;
    }
    if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) return UNSETTLED;
    const text = stdout.toString("ascii");
    const record = RECORD.exec(text);
    if (record === null || record[1] !== nonce || record[2]!.includes("\n") || signal !== null) return UNSETTLED;
    const body = record[2]!;
    if (NOT_CREATED_RECORD.test(body)) {
      return code === WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT["not-created"] ? NOT_CREATED : UNSETTLED;
    }
    if (PRE_RESUME_RECORD.test(body)) {
      return code === WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT["terminated-before-resume"]
        ? Object.freeze({ exactChild: "terminated-before-resume", ownedHandles: "closed", descendants: "witnessed-empty" })
        : UNSETTLED;
    }
    if (LOST_RECORD.test(body)) {
      return code === WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT["context-lost"]
        ? Object.freeze({ exactChild: "context-lost", ownedHandles: "closed", descendants: "witnessed-empty" })
        : UNSETTLED;
    }
    const unsettled = UNSETTLED_RECORD.exec(body);
    if (unsettled !== null) {
      if (code !== WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT.unsettled) return UNSETTLED;
      return unsettled[1] === "create-uncertain" ? SPAWN_UNCERTAIN : UNSETTLED;
    }
    const exited = EXITED_RECORD.exec(body);
    if (exited === null || code !== WINDOWS_CLAUDE_HELD_CONTEXT_RUNNER_EXIT.exited) return UNSETTLED;
    if (!Number.isSafeInteger(heldObjects) || Number(exited[5]) !== heldObjects) return UNSETTLED;
    if (!isWindowsClaudeHeldContextCwdMode(cwdMode) || exited[6] !== cwdMode) return UNSETTLED;
    let kind = exited[1] as WindowsDirectVersionRunKind;
    const outputBytes = Number(exited[2]);
    const captureMs = exited[3] === "-" ? null : Number(exited[3]);
    const totalMs = Number(exited[4]);
    const out = Buffer.from(exited[7]!, "base64");
    if (out.toString("base64") !== exited[7]) return UNSETTLED;
    if ((kind === "completed") !== (captureMs !== null)) return UNSETTLED;
    if (kind !== "completed" && out.length !== 0) return UNSETTLED;
    let stdoutText = "";
    let captureCompletedAt = receivedAt;
    if (kind === "completed") {
      if (captureMs! > totalMs || out.length > outputBytes || outputBytes > maxOutputBytes) return UNSETTLED;
      // Upper bound for the capture instant on Node's clock (see the version-only runner).
      captureCompletedAt = receivedAt - Math.max(0, totalMs - captureMs! - 1);
      try {
        stdoutText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(out);
      } catch {
        kind = "output-failed";
      }
    }
    const heldContext: WindowsClaudeHeldContextEvidence = Object.freeze({
      binding: "held-before-create-through-settlement",
      checkpoints: WINDOWS_CLAUDE_HELD_CONTEXT_CHECKPOINTS,
      image: "exact-path-held-read-share-fingerprint-rechecked",
      ancestors: "non-reparse-held-no-delete-share-rechecked",
      workspace: "exact-canonical-path-held-non-empty-anchor-held-rechecked",
      config: "exact-canonical-file-held-read-share-only-stamps-rechecked",
      cwdMode,
      childParameters: WINDOWS_CLAUDE_HELD_CONTEXT_CHILD_PARAMETERS,
      heldObjects,
      authority: "none",
    });
    return Object.freeze({
      exactChild: "exited",
      launch: "suspended-image-name-matched",
      ownedHandles: "closed",
      descendants: "witnessed-empty",
      kind,
      stdout: kind === "completed" ? stdoutText : "",
      outputBytes,
      captureCompletedAt,
      heldContext,
    });
  } catch {
    return UNSETTLED;
  }
}

/* ------------------------------------------------------------------ runner */

/** Spawn seam: the one direct spawn of the trusted PowerShell executable. */
export type WindowsClaudeHeldContextRunnerSpawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface WindowsClaudeHeldContextRunnerOptions {
  /** Trusted absolute System32 Windows PowerShell 5.1 path from the caller's resolver. */
  readonly powershellPath: string;
  readonly spawn?: WindowsClaudeHeldContextRunnerSpawn;
  /** Shared performance counter in nanoseconds (Node: `process.hrtime.bigint`). */
  readonly counterNs?: () => bigint;
  /** 32 lowercase hex per run. */
  readonly nonce?: () => string;
  /** Trusted same-user host `USERPROFILE` for the PowerShell helper only (Node: `process.env.USERPROFILE`). */
  readonly userProfile?: () => string | undefined;
}

const productionSpawn: WindowsClaudeHeldContextRunnerSpawn = (file, args, options) => nodeSpawn(file, [...args], options);
const productionUserProfile = (): string | undefined => process.env.USERPROFILE;

/**
 * This module's own private registry of reviewed native runner instances,
 * each with the PowerShell helper path it was created for. Nothing outside
 * this module can add to it.
 */
const reviewedNativeRunners = new WeakMap<object, string>();

/**
 * Whether `runner` is a reviewed native held-context runner: an instance
 * {@linkcode createWindowsClaudeHeldContextRunner} created with every
 * production default and, on Windows, for exactly the host-resolved trusted
 * System32 PowerShell helper (a caller-supplied path that merely matches the
 * helper's shape is not trusted). The daemon inventory's native held-context
 * observation entry admits only such a runner; a structural object declaring
 * the binding, a copy, or an instance with an injected seam is never one.
 */
export function isReviewedWindowsClaudeHeldContextRunner(runner: unknown): boolean {
  if (runner === null || typeof runner !== "object") return false;
  const helper = reviewedNativeRunners.get(runner);
  return helper !== undefined && (process.platform !== "win32" || helper === resolveTrustedSystemPowerShell());
}

/**
 * Create the held-context runner. Nothing is spawned until `run`; no product
 * code constructs it. Only a runner built with every production default (no
 * injected spawn, counter, nonce, or helper profile) is marked as the
 * reviewed native runner; an instance with any injected seam can still run
 * but can never produce native held-context observation evidence.
 */
export function createWindowsClaudeHeldContextRunner(options: WindowsClaudeHeldContextRunnerOptions): WindowsClaudeHeldContextRunner {
  const { powershellPath, spawn, counterNs: counter, nonce, userProfile } = options;
  const spawnRunner = spawn ?? productionSpawn;
  const counterNs = counter ?? (() => process.hrtime.bigint());
  const makeNonce = nonce ?? (() => randomBytes(16).toString("hex"));
  const readUserProfile = userProfile ?? productionUserProfile;
  const runner: WindowsClaudeHeldContextRunner = Object.freeze({
    binding: WINDOWS_CLAUDE_HELD_CONTEXT_BINDING,
    run: (spec: WindowsClaudeHeldContextRunSpec, bounds: WindowsClaudeHeldContextRunBounds, now: () => number, signal?: AbortSignal) =>
      runOnce(powershellPath, spawnRunner, counterNs, makeNonce, readUserProfile, spec, bounds, now, signal),
  });
  if (spawn === undefined && counter === undefined && nonce === undefined && userProfile === undefined) {
    reviewedNativeRunners.set(runner, powershellPath);
  }
  return runner;
}

function runOnce(
  powershellPath: string,
  spawnRunner: WindowsClaudeHeldContextRunnerSpawn,
  counterNs: () => bigint,
  makeNonce: () => string,
  readUserProfile: () => string | undefined,
  spec: WindowsClaudeHeldContextRunSpec,
  bounds: WindowsClaudeHeldContextRunBounds,
  now: () => number,
  signal: AbortSignal | undefined,
): Promise<WindowsClaudeHeldContextRunReceipt> {
  let launch: WindowsClaudeHeldContextRunnerLaunch;
  let helperEnv: Readonly<Record<string, string>>;
  let nonce: string;
  let runDeadline: number;
  let finalDeadline: number;
  let recordCap: number;
  let maxOutputBytes: number;
  try {
    if (signal !== undefined && (!(signal instanceof AbortSignal) || signal.aborted)) return Promise.resolve(NOT_CREATED);
    // The counter is sampled BEFORE the caller's clock, so a pause between them
    // shortens (never extends) the translated native deadline.
    const counterMs = Number(counterNs()) / 1e6;
    const startedAt = now();
    const deadline = bounds.deadline;
    if (typeof deadline !== "number" || !Number.isFinite(deadline) || !Number.isFinite(startedAt)
      || !Number.isFinite(counterMs) || startedAt >= deadline) {
      return Promise.resolve(NOT_CREATED);
    }
    const counterDeadlineMs = counterMs + (deadline - startedAt);
    // One snapshot of the caller's bounds: the helper, the watchdog, the IPC cap, and the receipt
    // classification all use these same validated values, never a second read of caller state.
    const runBounds = Object.freeze({ deadline, cleanupMs: bounds.cleanupMs, maxOutputBytes: bounds.maxOutputBytes });
    nonce = makeNonce();
    launch = buildWindowsClaudeHeldContextRunnerLaunch({ powershellPath, spec, bounds: runBounds, counterDeadlineMs, nonce });
    // Helper process only: never the configuration-bearing name.
    helperEnv = buildWindowsClaudeVersionRunnerHelperEnvironment(launch.helperBaseEnv, readUserProfile());
    runDeadline = deadline;
    finalDeadline = deadline + runBounds.cleanupMs;
    maxOutputBytes = runBounds.maxOutputBytes;
    recordCap = windowsClaudeHeldContextRecordCap(maxOutputBytes);
    const spawnAt = now();
    if (!Number.isFinite(spawnAt) || spawnAt >= deadline || signal?.aborted === true) return Promise.resolve(NOT_CREATED);
  } catch {
    return Promise.resolve(NOT_CREATED);
  }

  return new Promise((resolve) => {
    let settled = false;
    let spawned = false;
    let timer: NodeJS.Timeout | undefined;
    let abortRegistration: Disposable | undefined;
    let child: ChildProcess | undefined;
    const finish = (receipt: WindowsClaudeHeldContextRunReceipt): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try { abortRegistration?.[Symbol.dispose](); } catch { /* the receipt is decided */ }
      resolve(receipt);
    };
    const kill = (): void => {
      // The exact owned ChildProcess handle only; never a numeric PID.
      try { child?.kill(); } catch { /* the receipt is already uncertain */ }
    };
    // After the spawn the child's fate is unknown until its own record says otherwise.
    const uncertain = (): WindowsClaudeHeldContextRunReceipt => (spawned ? UNSETTLED : SPAWN_UNCERTAIN);
    const aborted = (): boolean => {
      try { return signal !== undefined && signal.aborted; } catch { return true; }
    };
    /** The caller's clock, or `NaN` when it throws or answers anything but a number. */
    const clock = (): number => {
      try {
        const value = now();
        return typeof value === "number" ? value : Number.NaN;
      } catch {
        return Number.NaN;
      }
    };
    try {
      child = spawnRunner(launch.file, launch.args, {
        ...WINDOWS_CLAUDE_VERSION_RUNNER_SPAWN_OPTIONS,
        stdio: [...WINDOWS_CLAUDE_VERSION_RUNNER_SPAWN_OPTIONS.stdio],
        env: { ...helperEnv },
      });
    } catch {
      // A synchronous spawn failure may still have produced a process.
      finish(SPAWN_UNCERTAIN);
      return;
    }
    try {
      const owned = child;
      if (owned === null || typeof owned !== "object" || owned.stdin == null || owned.stdout == null || owned.stderr == null) {
        kill();
        finish(SPAWN_UNCERTAIN);
        return;
      }
      // Lifecycle and stream error handling come first, before any fallible setup.
      owned.on("spawn", () => { spawned = true; });
      owned.on("error", () => {
        if (!spawned) finish(NOT_CREATED);
      });
      owned.stdin.on("error", () => { /* the runner's own record decides */ });
      const receiptStream = owned.stdout;
      let receiptStreamFailed = false;
      receiptStream.on("error", () => { receiptStreamFailed = true; });
      owned.stderr.on("error", () => { /* `close` decides */ });
      if (signal !== undefined) {
        // `addAbortListener` cannot be suppressed by another listener's stopImmediatePropagation().
        abortRegistration = addAbortListener(signal, () => {
          kill();
          finish(uncertain());
        });
      }
      // An abort raised during the spawn call, or before the listener existed, is still an abort.
      if (aborted()) {
        kill();
        finish(uncertain());
        return;
      }
      // The clock is caller code: it may itself cancel the run (the abort listener
      // then already decided the receipt), fail, or report the run deadline passed.
      // In every such case nothing more is armed and the startup frame is never sent.
      const armedAt = clock();
      if (settled) return;
      if (aborted() || !Number.isFinite(armedAt) || armedAt >= runDeadline) {
        kill();
        finish(uncertain());
        return;
      }
      timer = setTimeout(() => {
        kill();
        finish(uncertain());
      }, Math.max(0, finalDeadline - armedAt));

      const chunks: Buffer[] = [];
      let stdoutBytes = 0;
      owned.stderr.on("data", () => { /* drained and discarded */ });
      receiptStream.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > recordCap) {
          kill();
          finish(UNSETTLED);
          return;
        }
        chunks.push(chunk);
      });
      owned.on("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
        try {
          if (settled || !spawned) return;
          // A cancelled run never yields a receipt, whatever the record says.
          if (aborted()) {
            finish(UNSETTLED);
            return;
          }
          const receivedAt = clock();
          if (receiptStreamFailed || !receiptStream.readableEnded
            || !Number.isFinite(receivedAt) || receivedAt >= finalDeadline) {
            finish(UNSETTLED);
            return;
          }
          finish(classifyWindowsClaudeHeldContextRunnerExit({
            stdout: Buffer.concat(chunks),
            code,
            signal: closeSignal,
            receivedAt,
            nonce,
            maxOutputBytes,
            heldObjects: launch.heldObjects,
            cwdMode: launch.cwdMode,
          }));
        } catch {
          finish(UNSETTLED);
        }
      });
      if (settled) return;
      try {
        owned.stdin.end(launch.startupFrame);
      } catch {
        /* the bootstrap refuses a missing frame; the record decides */
      }
    } catch {
      kill();
      finish(uncertain());
    }
  });
}
