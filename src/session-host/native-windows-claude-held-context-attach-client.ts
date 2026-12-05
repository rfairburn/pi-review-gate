/**
 * #912: the inert Windows exact-image Claude ATTACH-CLIENT launch boundary.
 *
 * ## What this module is
 *
 * A separate, inert launch boundary for one future, separately authorized
 * `claude attach <short id>` terminal client on Windows. Nothing in the
 * launcher, main, instances, host composition, resolver, or manager imports
 * it; only its tests construct it. It performs no selector or route lookup,
 * enables nothing, contacts no daemon, and takes no daemon ownership: the one
 * selector it renders is supplied by its future caller, which alone is
 * responsible for having authorized it. A shape-valid selector is never
 * evidence that it names anything.
 *
 * It is NOT the reviewed held-context runner and never falls back to it, to
 * the version-only runner, to the custody wrapper's
 * `Diagnostics.Process::Start` path, or to any pipe-captured (non-terminal)
 * launch. It reuses the held-context runner's reviewed binders directly: the
 * TypeScript validation ({@linkcode bindWindowsClaudeHeldContext}) and the
 * exact PowerShell binder, interop, and context-hold source segments
 * ({@linkcode WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE},
 * {@linkcode WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE},
 * {@linkcode WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE}) embedded verbatim.
 * Only the launch-specific parts below are new.
 *
 * ## Mechanism
 *
 * The caller's pseudoconsole (node-pty, bundled ConPTY DLL) starts the trusted
 * System32 Windows PowerShell 5.1 as its root process with a fixed
 * `-NoProfile -NonInteractive -EncodedCommand` bootstrap that refuses anything
 * but FullLanguage, inflates the one embedded source, pins its length and
 * SHA-256, and dot-sources it. The wrapper's own environment is the version
 * probe allowlist with only the host `USERPROFILE` (as the runner's helper); it
 * never carries the configuration name or `PWD`. The source writes nothing to
 * the terminal: its only report is its exit code.
 *
 * Inside one startup deadline it:
 *
 * 1. Refuses unless its own standard input, output, and error are console
 *    handles of one attached console (an ordinary terminal; a pipe-captured
 *    launch is `not-created` with stage `console`).
 * 2. Holds the original verified executable, every ancestor, the exact held
 *    workspace chain and its anchor, and the selected configuration directory
 *    chain and `.claude.json` exactly as the held-context runner does (same
 *    source), binding the client's working directory to the held workspace.
 * 3. Creates ONE job with exactly `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (read
 *    back: no breakaway-OK, no silent breakaway). The wrapper never joins it,
 *    so the job holds only the client and its descendants.
 * 4. Rechecks the held context, then `CreateProcessW` with the held
 *    executable as the explicit application name, the command line
 *    `"<file>" attach <selector>`, the held workspace as cwd, the exact
 *    Unicode environment block (the reviewed inventory leg environment plus
 *    exactly `PWD` = the held workspace), suspended, NOT inheriting handles,
 *    no `STARTF_USESTDHANDLES`, no new or detached console and no hidden
 *    console, and a job list naming that job. The client therefore inherits
 *    the caller's ordinary terminal console.
 * 5. Only after creation ignores Ctrl+C for the wrapper itself (the flag is
 *    copied into a child at creation, so the client keeps ordinary Ctrl+C).
 * 6. Before resume requires: job membership, the suspended image's native name
 *    equal to the held executable's, the suspended client's own process
 *    parameters (cwd exactly the held workspace, environment byte-identical,
 *    command line exactly the attach command line; the runner's reviewed
 *    `HcParamsOk`), the client's three standard handles the very kernel
 *    objects of the wrapper's own terminal console handles (no redirection, no
 *    other console) and no inherited Ctrl+C ignore, the
 *    held context unchanged, and the startup deadline not passed. Any failure
 *    terminates the suspended client and its job before it ever ran.
 * 7. Resumes the client and only then releases the held context handles (the
 *    interactive client may legitimately write its own configuration while
 *    attached), waits for the client's exit with no deadline (an attached
 *    session lasts as long as the user keeps it), terminates anything left in
 *    the client-only job, witnesses the job empty, closes every handle, and
 *    exits with a code that encodes the client's own exit code.
 *
 * Closing the caller's pseudoconsole ends the wrapper; its job handle is then
 * the last one, so `KILL_ON_JOB_CLOSE` ends the client and only the client's
 * job members. Nothing here lists, signals, or terminates any process by PID.
 *
 * ## What the receipt states, and what it does not
 *
 * `client: "exited"` states that every check above passed before the client
 * was resumed, that the client ran attached to the terminal, and that its job
 * was witnessed empty afterwards. It never states that the selector names a
 * live session, that a daemon exists or was contacted, that Claude read the
 * held configuration or honored the held workspace after resume, build
 * compatibility, or any ownership: `authority: "none"`. The same-user trust
 * boundary and the x64 Windows 11 native layout residuals of the held-context
 * runner apply unchanged, plus the console layout fields named at
 * {@linkcode WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SOURCE_TEMPLATE}.
 */
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";

import { CLAUDE_SHORT_JOB_ID } from "./native-claude-agents-inventory-rows";
import type { NativeClaudeAttachSelector } from "./native-claude-daemon-attach";
import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_CHILD_PARAMETERS,
  WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS,
  type WindowsClaudeHeldContextRunSpec,
} from "./native-windows-claude-held-context-contract";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE,
  WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE,
  WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE,
  bindWindowsClaudeHeldContext,
} from "./native-windows-claude-held-context-runner";
import { buildWindowsClaudeVersionRunnerHelperEnvironment } from "./native-windows-claude-version-runner";
import { resolveTrustedSystemPowerShell } from "./network/peer-state-windows-permissions";

/* --------------------------------------------------------------- constants */

/** This boundary's binding declaration (never the runner's or the version-only one). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BINDING = "exact-image-held-attach-client-no-fallback" as const;

/** The one subcommand this boundary ever renders. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SUBCOMMAND = "attach" as const;

/** Reserved refusal range ("PRA\0"), distinct from every other exact-image helper's range. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_FAIL_BASE = 0x5052_4100;

/** A client exit code `c` in 0..255 is reported as `EXIT_BASE + c` ("PRL\0" range). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_EXIT_BASE = 0x5052_4c00;

/** Offsets inside the refusal range. */
const NOT_CREATED_OFFSET = 0x01;
const PRE_RESUME_OFFSET = 0x40;
const BOOT_OFFSET = 0x50;
const UNSETTLED_OFFSET = 0x60;
const CLIENT_OUT_OF_RANGE_OFFSET = 0x7e;

/** Bootstrap refusals (no source ran, so no client exists): BASE + 0x50..0x5F. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BOOT_FAIL_MIN = WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_FAIL_BASE + BOOT_OFFSET;
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BOOT_FAIL_MAX = WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BOOT_FAIL_MIN + 0x0f;

/** The settled client exited with a code outside 0..255 (its value is not carried). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_OUT_OF_RANGE_EXIT = WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_FAIL_BASE + CLIENT_OUT_OF_RANGE_OFFSET;

/** Exit code the wrapper gives job members it terminates. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_TERMINATE_CODE = WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_FAIL_BASE + 0x7f;

/** Stages that end the wrapper before any client exists (index 0 is the catch-all). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_NOT_CREATED_STAGES: readonly string[] = Object.freeze([
  "unexpected", "ps-version", "bitness", "os-version", "interop-define", "interop-attach", "console", "deadline",
  "nonlocal-volume", "unsupported-filesystem",
  ...["ancestor", "image", "workspace", "workspace-anchor", "config-dir", "config-file"]
    .flatMap((kind) => ["open", "identity", "canonical"].map((what) => `${kind}-${what}`)),
  "image-name", "held-count", "cwd-unbound", "job-create", "job-limit", "job-verify", "attr", "job-list",
  "context-changed", "create",
]);

/** Stages where a created, still-suspended client was terminated before it ever ran (index 0 is the catch-all). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_PRE_RESUME_STAGES: readonly string[] = Object.freeze([
  "unexpected", "ctrl-ignore", "job-member", "image-query", "image-mismatch", "child-parameters", "console-inherited",
  "context-changed", "deadline",
]);

/** Stages after which the client's fate or its job's settlement is unknown (index 0 is the catch-all). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_UNSETTLED_STAGES: readonly string[] = Object.freeze([
  "unexpected", "create-uncertain", "resume", "wait", "exit-code", "teardown",
]);

/** Settlement window after the client ended (or failed a check), for witnessing its job empty. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_CLEANUP_MS = 5_000;

/** Largest accepted startup window (wrapper start through client resume). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_MAX_STARTUP_MS = 30_000;

/** CreateProcessW's command-line limit, in UTF-16 units without the terminator. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_MAX_COMMAND_LINE = 32_766;

const MAX_SOURCE_BYTES = 64 * 1024;

/* ------------------------------------------------------------------ scripts */

/**
 * Fixed command-line bootstrap. Placeholders are decimal integers, the
 * source SHA-256, and the raw-deflate base64 source. A ConstrainedLanguage
 * session exits before any .NET call; nothing is ever written to the terminal.
 */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __BOOT_BASE__}
$HaBlock=$null
try{
$HaIn=[IO.MemoryStream]::new([Convert]::FromBase64String('__SRC_DEFLATE__'))
$HaZ=[IO.Compression.DeflateStream]::new($HaIn,[IO.Compression.CompressionMode]::Decompress)
$HaOut=[IO.MemoryStream]::new();$HaZ.CopyTo($HaOut);$HaZ.Dispose()
$HaBytes=$HaOut.ToArray()
if($HaBytes.Length -ne __SRC_LEN__){exit (__BOOT_BASE__+1)}
$HaSha=[Security.Cryptography.SHA256]::Create()
if((-join($HaSha.ComputeHash($HaBytes)|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){exit (__BOOT_BASE__+2)}
try{$HaBlock=[ScriptBlock]::Create([Text.Encoding]::ASCII.GetString($HaBytes))}catch{exit (__BOOT_BASE__+8)}
}catch{exit (__BOOT_BASE__+15)}
if($null -eq $HaBlock){exit (__BOOT_BASE__+15)}
$HaBytes=$null
. $HaBlock
`;

/**
 * The wrapper body. Launch-specific parts surround the held-context runner's
 * exact binder, interop, and context-hold segments, which are embedded
 * verbatim (`${...}` interpolation of the exported segment constants).
 *
 * ## Native console layout read before resume (x64, as observed on Windows 11)
 *
 * In addition to the runner's reviewed `HcParamsOk` fields, the console check
 * reads these `RTL_USER_PROCESS_PARAMETERS` fields of the suspended client
 * (through the owned process handle). They are not a documented Win32
 * contract; no other Windows version is claimed:
 *
 * | Field | Offset | Required |
 * | --- | --- | --- |
 * | `ConsoleHandle` | `0x10` | nonzero (the client attaches to a console) |
 * | `ConsoleFlags` | `0x18` | bit 0 (ignore Ctrl+C) clear |
 * | `StandardInput` / `StandardOutput` / `StandardError` | `0x20` / `0x28` / `0x30` | see below |
 * | `WindowFlags` | `0xA4` | `STARTF_USESTDHANDLES` (`0x100`) clear |
 *
 * Observed on Windows 11 for a suspended console client created this way
 * under a bundled-ConPTY terminal: `ConsoleHandle` is a fresh reference in the
 * client's own handle table (a different kernel object from the wrapper's),
 * while each of the client's three standard handles is the SAME kernel object
 * as the wrapper's own corresponding console standard handle. The check
 * therefore duplicates each client standard handle into the wrapper (the owned
 * process handle has `PROCESS_DUP_HANDLE`) and requires `CompareObjectHandles`
 * (kernelbase, Windows 10 and later) to report it identical to the wrapper's
 * own handle, whose console mode was verified before anything was held; each
 * duplicate is closed at once. A failed or short read, a missing export, a
 * failed duplicate, or any mismatch terminates the client before resume
 * (`console-inherited`).
 */
export const WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$FailBase=__FAIL_BASE__;$Z=[IntPtr]::Zero
$Maybe=$false;$Created=$false;$Job=$Z;$HProc=$Z;$HThread=$Z;$ImgH=$Z;$ImgNt=$null;$OwnStd=[Collections.Generic.List[IntPtr]]::new()
$Flag=@{Trapped=$false}
$Owned=[Collections.Generic.List[IntPtr]]::new();$Mem=[Collections.Generic.List[IntPtr]]::new();$Held=[Collections.Generic.List[object]]::new()
$Freq=[double][Diagnostics.Stopwatch]::Frequency
$RunEnd=[double]'__DEADLINE_MS__'
$HaNc=@{__NC_STAGES__};$HaPr=@{__PR_STAGES__};$HaUn=@{__UN_STAGES__}
function HcNow{[double][Diagnostics.Stopwatch]::GetTimestamp()/$Freq*1000.0}
function HcLeft([double]$end){$ms=[Math]::Floor($end-(HcNow));if($ms -le 0){return 0};[int][Math]::Min($ms,600000)}
function HaCode($map,[string]$stage,[int]$off){$i=$map[$stage];if($null -eq $i){$i=0};$FailBase+$off+[int]$i}
function HcNotCreated([string]$stage){exit (HaCode $HaNc $stage __NC_OFF__)}
${WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE}
function HaParams{$pbi=[byte[]]::new(48);$rl=[int[]]::new(1);if($K::NtQueryInformationProcess($HProc,0,$pbi,48,$rl) -ne 0 -or $rl[0] -ne 48){return $null};$pp=HcRead ([BitConverter]::ToInt64($pbi,8)+0x20) 8;if($null -eq $pp){return $null};,(HcRead ([BitConverter]::ToInt64($pp,0)) 0x400)}
function HaDupSame([long]$v,[IntPtr]$own){if($v -le 0){return $false};$dst=[IntPtr[]]::new(1);if(-not $KA::DuplicateHandle($HProc,[IntPtr]$v,[IntPtr](-1),$dst,0,$false,2)){return $false};$Owned.Add($dst[0]);$same=$false;try{$same=$KA::CompareObjectHandles($dst[0],$own)}catch{$same=$false};if(-not (HcClose $dst[0])){return $false};$same -is [bool] -and $same}
function HaConsoleOk{try{$par=HaParams;if($null -eq $par -or $par.Length -ne 0x400 -or $OwnStd.Count -ne 3){return $false};if([BitConverter]::ToInt64($par,0x10) -eq 0 -or ([BitConverter]::ToUInt32($par,0x18) -band 1) -ne 0 -or ([BitConverter]::ToUInt32($par,0xA4) -band 0x100) -ne 0){return $false};for($ix=0;$ix -lt 3;$ix++){if(-not (HaDupSame ([BitConverter]::ToInt64($par,0x20+8*$ix)) $OwnStd[$ix])){return $false}};$true}catch{return $false}}
function HaConsoleTrue{$r=HaConsoleOk;$r -is [bool] -and $r}
function HaTeardown{$CleanEnd=(HcNow)+__CLEANUP_MS__;$ok=$true;try{
if($HProc -ne $Z){[void]$K::TerminateProcess($HProc,__TERM_CODE__)}
if($Job -ne $Z){[void]$K::TerminateJobObject($Job,__TERM_CODE__)}
if($HProc -ne $Z -and $K::WaitForSingleObject($HProc,(HcLeft $CleanEnd)) -ne 0){$ok=$false}
$acct=[byte[]]::new(48);$ids=[byte[]]::new(8200);$empty=$false
while($Job -ne $Z){if($K::QueryInformationJobObject($Job,1,$acct,48,$Z) -and $K::QueryInformationJobObject($Job,3,$ids,8200,$Z)){if([BitConverter]::ToInt32($acct,40) -eq 0 -and [BitConverter]::ToInt32($ids,0) -eq 0 -and [BitConverter]::ToInt32($ids,4) -eq 0){$empty=$true;break}};if((HcLeft $CleanEnd) -le 0){break};[Threading.Thread]::Sleep(10)}
if($Job -ne $Z -and -not $empty){$ok=$false}
foreach($h in @($Owned.ToArray())){if(-not $K::CloseHandle($h)){$ok=$false}};$Owned.Clear()
foreach($m in @($Mem.ToArray())){[Runtime.InteropServices.Marshal]::FreeHGlobal($m)};$Mem.Clear()
}catch{$ok=$false};$ok -and (HcNow) -lt $CleanEnd}
function HaUnsettled([string]$stage){[void](HaTeardown);exit (HaCode $HaUn $stage __UN_OFF__)}
function HaPreResume([string]$stage){if(HaTeardown){exit (HaCode $HaPr $stage __PR_OFF__)};exit (HaCode $HaUn 'teardown' __UN_OFF__)}
trap{if($Flag.Trapped){exit (HaCode $HaUn 'unexpected' __UN_OFF__)};$Flag.Trapped=$true;if($Created){HaUnsettled 'unexpected'};if($Maybe){exit (HaCode $HaUn 'create-uncertain' __UN_OFF__)};HcNotCreated 'unexpected'}
${WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE}
try{
$TB=$Asm.DefineDynamicModule('PrgHa').DefineType('PrgHaK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
HcDef 'SetConsoleCtrlHandler' $TF @($TI,$TF)
HcDef 'GetStdHandle' $TI @($TN)
HcDef 'GetConsoleMode' $TF @($TI,$TJ)
HcDef 'DuplicateHandle' $TF @($TI,$TI,$TI,$TA,$TN,$TF,$TN)
$mb=$TB.DefineMethod('CompareObjectHandles',[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$TF,[Type[]]@($TI,$TI));$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@('kernelbase.dll'),$DF,[object[]]@($false,'CompareObjectHandles')))
$KA=$TB.CreateType()
}catch{HcNotCreated 'interop-attach'}
foreach($n in @(-10,-11,-12)){$sh=$KA::GetStdHandle($n);$sm=[int[]]::new(1);if($sh -eq $Z -or $sh.ToInt64() -eq -1 -or -not $KA::GetConsoleMode($sh,$sm)){HcNotCreated 'console'};$OwnStd.Add($sh)}
${WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE}
if($CwdMode -cne 'held-workspace'){HcNotCreated 'cwd-unbound'}
$Job=$K::CreateJobObjectW($Z,$Z)
if($Job -eq $Z){HcNotCreated 'job-create'};$Owned.Add($Job)
$Lim=[byte[]]::new(144);[BitConverter]::GetBytes([int]0x2000).CopyTo($Lim,16)
if(-not $K::SetInformationJobObject($Job,9,$Lim,144)){HcNotCreated 'job-limit'}
$LimR=[byte[]]::new(144)
if(-not ($K::QueryInformationJobObject($Job,9,$LimR,144,$Z) -and [BitConverter]::ToUInt32($LimR,16) -eq 0x2000)){HcNotCreated 'job-verify'}
$AlSize=[IntPtr[]]::new(1)
[void]$K::InitializeProcThreadAttributeList($Z,1,0,$AlSize)
if($AlSize[0] -eq $Z){HcNotCreated 'attr'}
$AttrList=[Runtime.InteropServices.Marshal]::AllocHGlobal($AlSize[0]);$Mem.Add($AttrList)
if(-not $K::InitializeProcThreadAttributeList($AttrList,1,0,$AlSize)){HcNotCreated 'attr'}
$JList=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);$Mem.Add($JList);[Runtime.InteropServices.Marshal]::WriteIntPtr($JList,0,$Job)
if(-not $K::UpdateProcThreadAttribute($AttrList,0,[IntPtr]0x2000D,$JList,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($AttrList);HcNotCreated 'job-list'}
$Si=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($Si,0);[BitConverter]::GetBytes($AttrList.ToInt64()).CopyTo($Si,104)
$CmdW=HcW $CmdLine;$CwdW=HcW $Cwd;$Pi=[byte[]]::new(24)
if((HcNow) -ge $RunEnd){$K::DeleteProcThreadAttributeList($AttrList);HcNotCreated 'deadline'}
if(-not (HcHeldTrue)){$K::DeleteProcThreadAttributeList($AttrList);HcNotCreated 'context-changed'}
$Maybe=$true
$Made=$K::CreateProcessW($FileW,$CmdW,$Z,$Z,$false,0x00080404,$EnvB,$CwdW,$Si,$Pi)
if($Made){$HProc=[IntPtr][BitConverter]::ToInt64($Pi,0);$HThread=[IntPtr][BitConverter]::ToInt64($Pi,8);$Owned.Add($HProc);$Owned.Add($HThread);$Created=$true}
$Maybe=$false
$K::DeleteProcThreadAttributeList($AttrList)
if(-not $Made){HcNotCreated 'create'}
if(-not $KA::SetConsoleCtrlHandler($Z,$true)){HaPreResume 'ctrl-ignore'}
$InJob=[int[]]::new(1)
if(-not ($K::IsProcessInJob($HProc,$Job,$InJob) -and $InJob[0] -ne 0)){HaPreResume 'job-member'}
$Nb=[byte[]]::new(2048);$Nn=[int[]]::new(1);$Nn[0]=1024
if(-not $K::QueryFullProcessImageNameW($HProc,1,$Nb,$Nn) -or $Nn[0] -le 0 -or $Nn[0] -ge 1024){HaPreResume 'image-query'}
if(-not [string]::Equals([Text.Encoding]::Unicode.GetString($Nb,0,$Nn[0]*2),$ImgNt,[StringComparison]::Ordinal)){HaPreResume 'image-mismatch'}
if(-not (HcParamsTrue)){HaPreResume 'child-parameters'}
if(-not (HaConsoleTrue)){HaPreResume 'console-inherited'}
if(-not (HcHeldTrue)){HaPreResume 'context-changed'}
if((HcNow) -ge $RunEnd){HaPreResume 'deadline'}
$Prev=$K::ResumeThread($HThread)
if($Prev -ne 1){HaUnsettled 'resume'}
[void](HcClose $HThread);$HThread=$Z
foreach($e in @($Held.ToArray())){[void](HcClose $e.H)};$Held.Clear();$ImgH=$Z
if($K::WaitForSingleObject($HProc,-1) -ne 0){HaUnsettled 'wait'}
$Ec=[int[]]::new(1)
if(-not $K::GetExitCodeProcess($HProc,$Ec)){HaUnsettled 'exit-code'}
if(-not (HaTeardown)){exit (HaCode $HaUn 'teardown' __UN_OFF__)}
if($Ec[0] -ge 0 -and $Ec[0] -le 255){exit (__CLIENT_BASE__+$Ec[0])}
exit __CLIENT_OOR__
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

function stageTable(stages: readonly string[]): string {
  return stages.map((stage, index) => `'${stage}'=${index}`).join(";");
}

// This segment runs in the private wrapper, not in the terminal. The caller
// must authenticate the channel and the locator frame before invoking it. The
// result is assigned to $CmdLine there for CreateProcessW and HcParamsTrue;
// neither the locator nor the finished command line is a protocol receipt.
const PRIVATE_ATTACH_OPERAND_SOURCE = String.raw`
$HaPrivateOperand=@{Consumed=$false}
function HaTakePrivateAttachCommand($value){
if($HaPrivateOperand.Consumed){return $null};$HaPrivateOperand.Consumed=$true
if($value -isnot [string] -or -not [regex]::IsMatch($value,'\A[0-9a-f]{8}\z')){return $null}
if(-not (HcSame $CmdLine ('"'+$File+'" attach'))){return $null}
$CmdLine+' '+$value
}`.trim();

export interface WindowsClaudePrivateAttachContextSource {
  readonly file: string;
  readonly cwd: string;
  readonly heldObjects: number;
  /** Existing runner primitives; include verbatim in the trusted native wrapper. */
  readonly binderSource: string;
  readonly interopSource: string;
  /** Opens and holds the exact context; its command line is only the fixed prefix. */
  readonly contextSource: string;
  /** One-use, locator-free wrapper source; call only after authenticated LOC. */
  readonly operandSource: string;
}

/**
 * Render the held-context portion of a private interactive attach wrapper.
 * The input is the pinned inventory spec, never a new filesystem observation.
 * This is rendering only: it proves no native identity, starts no process, and
 * accepts neither an attach operand nor an arbitrary target argv. The consumer
 * still owns authentication, held-handle rechecks, exact suspended parameters,
 * client-only settlement, and the independent pre-resume grant and deadline.
 */
export function buildWindowsClaudePrivateAttachContextSource(
  spec: WindowsClaudeHeldContextRunSpec,
): WindowsClaudePrivateAttachContextSource {
  if (spec === null || typeof spec !== "object" || spec.leg !== "inventory" || spec.cwdMode !== "held-workspace") {
    throw new Error("private attach requires a held-workspace inventory spec");
  }
  const args: unknown = spec.args;
  if (!Array.isArray(args) || args.length !== WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS.length
    || WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS.some((arg, index) => !Object.hasOwn(args, index) || args[index] !== arg)) {
    throw new Error("private attach requires the exact inventory argv");
  }
  const binding = bindWindowsClaudeHeldContext(spec, "inventory", Object.freeze([WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SUBCOMMAND]));
  if (binding.cwdMode !== "held-workspace" || binding.cwd !== binding.workspace) throw new Error("cwd must be exactly the held workspace");
  return Object.freeze({
    file: binding.file,
    cwd: binding.cwd,
    heldObjects: binding.heldObjects,
    binderSource: WINDOWS_CLAUDE_HELD_CONTEXT_BINDER_SOURCE,
    interopSource: WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE,
    contextSource: render(WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE, binding.contextValues()),
    operandSource: PRIVATE_ATTACH_OPERAND_SOURCE,
  });
}

/** One exact attach-client launch: the runner's held context minus the leg, plus one caller-authorized selector. */
export interface WindowsClaudeHeldAttachClientSpec extends Omit<WindowsClaudeHeldContextRunSpec, "leg" | "args" | "cwdMode"> {
  /** Exactly `["attach", selector.value]`. */
  readonly args: readonly string[];
  /** Supplied and authorized by the future caller; this module never derives, guesses, or looks one up. */
  readonly selector: NativeClaudeAttachSelector;
  /** Always the held workspace: `cwd` is exactly `workspace` and the environment carries exactly `PWD` = `workspace`. */
  readonly cwdMode: "held-workspace";
}

export interface WindowsClaudeHeldAttachClientLaunchInput {
  readonly powershellPath: string;
  readonly spec: WindowsClaudeHeldAttachClientSpec;
  /** Absolute startup deadline (through resume) on the shared performance counter, in milliseconds. */
  readonly counterDeadlineMs: number;
  /** Trusted same-user host `USERPROFILE`, for the PowerShell wrapper's own environment only. */
  readonly userProfile: string;
}

/** One validated attach-client launch: exactly what the pseudoconsole starts. */
export interface WindowsClaudeHeldAttachClientLaunch {
  readonly binding: typeof WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BINDING;
  readonly file: string;
  readonly args: readonly string[];
  /** The wrapper's own environment (allowlist + host `USERPROFILE`; no configuration name, no `PWD`). */
  readonly wrapperEnv: Readonly<Record<string, string>>;
  /** The wrapper's working directory: the trusted PowerShell's own directory, never a held object. */
  readonly wrapperCwd: string;
  readonly bootstrap: string;
  readonly source: string;
  readonly sourceSha256: string;
  readonly commandLineLength: number;
  /** The exact client command line. */
  readonly clientCommandLine: string;
  /** The exact client `CreateProcessW` environment. */
  readonly clientEnv: Readonly<Record<string, string>>;
  readonly heldObjects: number;
}

/**
 * Validate one exact attach-client launch and render the wrapper, or throw,
 * rendering nothing: anything but the trusted PowerShell shape, `held-workspace`
 * mode, a strict lowercase eight-hex short-id selector with argv exactly
 * `attach <selector>`, and a held context the runner's own binder admits (with
 * the inventory leg environment plus exactly `PWD` = workspace) is refused.
 */
export function buildWindowsClaudeHeldAttachClientLaunch(input: WindowsClaudeHeldAttachClientLaunchInput): WindowsClaudeHeldAttachClientLaunch {
  if (input === null || typeof input !== "object") throw new Error("input missing");
  const powershellPath = validatePowerShellPath(input.powershellPath);
  const { spec, counterDeadlineMs, userProfile } = input;
  if (spec === null || typeof spec !== "object") throw new Error("spec missing");
  if (spec.cwdMode !== "held-workspace") throw new Error("cwdMode must be held-workspace");
  const selector: unknown = spec.selector;
  if (selector === null || typeof selector !== "object") throw new Error("selector missing");
  const { kind, value } = selector as NativeClaudeAttachSelector;
  if (kind !== "short-id" || typeof value !== "string" || !CLAUDE_SHORT_JOB_ID.test(value)) {
    throw new Error("selector must be one strict lowercase eight-hex short id");
  }
  // The trusted tuple is built here from the validated selector; caller argv is only compared to it.
  const argv: readonly string[] = Object.freeze([WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SUBCOMMAND, value]);
  const args: unknown = spec.args;
  if (!Array.isArray(args) || args.length !== argv.length
    || argv.some((arg, index) => !Object.prototype.hasOwnProperty.call(args, index) || args[index] !== arg)) {
    throw new Error("args must be exactly attach and the selector");
  }
  const binding = bindWindowsClaudeHeldContext(spec, "inventory", argv);
  if (binding.cwdMode !== "held-workspace" || binding.cwd !== binding.workspace) throw new Error("cwd must be exactly the held workspace");
  if (typeof counterDeadlineMs !== "number" || !Number.isFinite(counterDeadlineMs) || counterDeadlineMs <= 0) {
    throw new Error("counter deadline malformed");
  }
  const wrapperEnv = buildWindowsClaudeVersionRunnerHelperEnvironment(binding.helperBaseEnv, userProfile);
  const context = binding.contextValues();
  const source = render(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_SOURCE_TEMPLATE, {
    FAIL_BASE: String(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_FAIL_BASE),
    DEADLINE_MS: counterDeadlineMs.toFixed(3),
    NC_STAGES: stageTable(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_NOT_CREATED_STAGES),
    PR_STAGES: stageTable(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_PRE_RESUME_STAGES),
    UN_STAGES: stageTable(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_UNSETTLED_STAGES),
    NC_OFF: String(NOT_CREATED_OFFSET),
    PR_OFF: String(PRE_RESUME_OFFSET),
    UN_OFF: String(UNSETTLED_OFFSET),
    CLEANUP_MS: String(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_CLEANUP_MS),
    TERM_CODE: String(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_TERMINATE_CODE),
    CLIENT_BASE: String(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_EXIT_BASE),
    CLIENT_OOR: String(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_OUT_OF_RANGE_EXIT),
    ...context,
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("wrapper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const bootstrap = render(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BOOTSTRAP_TEMPLATE, {
    BOOT_BASE: String(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BOOT_FAIL_MIN),
    SRC_DEFLATE: deflateRawSync(Buffer.from(source, "ascii"), { level: 9 }).toString("base64"),
    SRC_LEN: String(source.length),
    SRC_SHA: sourceSha256,
  });
  const encoded = Buffer.from(bootstrap, "utf16le").toString("base64");
  const wrapperArgs = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
  const commandLineLength = `"${powershellPath}" `.length + wrapperArgs.join(" ").length;
  if (commandLineLength > WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_MAX_COMMAND_LINE) throw new Error("wrapper command line too long");
  return Object.freeze({
    binding: WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BINDING,
    file: powershellPath,
    args: Object.freeze(wrapperArgs),
    wrapperEnv,
    wrapperCwd: powershellPath.slice(0, powershellPath.lastIndexOf("\\")),
    bootstrap,
    source,
    sourceSha256,
    commandLineLength,
    clientCommandLine: `"${binding.file}" ${argv.join(" ")}`,
    clientEnv: binding.env,
    heldObjects: binding.heldObjects,
  });
}

/* ------------------------------------------------------------ classification */

/** What `client: "exited"` states (see the module header for what it does not). */
export interface WindowsClaudeHeldAttachClientEvidence {
  readonly binding: "held-before-create-through-resume";
  readonly checkpoints: readonly ["before-create", "before-resume"];
  readonly image: "exact-path-held-read-share-fingerprint-rechecked-suspended-image-name-matched";
  readonly workspace: "exact-canonical-path-held-non-empty-anchor-held-rechecked";
  readonly config: "exact-canonical-file-held-read-share-only-stamps-rechecked";
  readonly cwdMode: "held-workspace";
  readonly childParameters: typeof WINDOWS_CLAUDE_HELD_CONTEXT_CHILD_PARAMETERS;
  readonly argv: "attach-one-short-id";
  readonly console: "inherited-terminal-console-no-redirected-std-handles";
  readonly job: "client-only-kill-on-close-no-breakaway";
  /** No selector, daemon, ownership, compatibility, or "Claude read this" authority. */
  readonly authority: "none";
}

export type WindowsClaudeHeldAttachClientReceipt =
  | { readonly client: "not-created"; readonly stage: string }
  | { readonly client: "terminated-before-resume"; readonly stage: string; readonly ownedHandles: "closed"; readonly descendants: "witnessed-empty" }
  | {
      readonly client: "exited";
      /** The client's own exit code, or `out-of-range` for a code outside 0..255. */
      readonly exitCode: number | "out-of-range";
      readonly ownedHandles: "closed";
      readonly descendants: "witnessed-empty";
      readonly evidence: WindowsClaudeHeldAttachClientEvidence;
    }
  | { readonly client: "unsettled"; readonly stage: string };

const EVIDENCE: WindowsClaudeHeldAttachClientEvidence = Object.freeze({
  binding: "held-before-create-through-resume",
  checkpoints: Object.freeze(["before-create", "before-resume"] as const),
  image: "exact-path-held-read-share-fingerprint-rechecked-suspended-image-name-matched",
  workspace: "exact-canonical-path-held-non-empty-anchor-held-rechecked",
  config: "exact-canonical-file-held-read-share-only-stamps-rechecked",
  cwdMode: "held-workspace",
  childParameters: WINDOWS_CLAUDE_HELD_CONTEXT_CHILD_PARAMETERS,
  argv: "attach-one-short-id",
  console: "inherited-terminal-console-no-redirected-std-handles",
  job: "client-only-kill-on-close-no-breakaway",
  authority: "none",
});

/**
 * Map the wrapper's exit code (the pseudoconsole root's exit code) into a
 * receipt. Only the reserved codes count; anything else (including a wrapper
 * ended by closing its pseudoconsole) is `unsettled`. Never throws.
 */
export function classifyWindowsClaudeHeldAttachClientExit(code: unknown): WindowsClaudeHeldAttachClientReceipt {
  if (typeof code !== "number" || !Number.isSafeInteger(code)) return Object.freeze({ client: "unsettled", stage: "unrecognized-exit" });
  const base = WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_FAIL_BASE;
  const exitBase = WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_EXIT_BASE;
  if (code >= exitBase && code <= exitBase + 0xff) {
    return Object.freeze({ client: "exited", exitCode: code - exitBase, ownedHandles: "closed", descendants: "witnessed-empty", evidence: EVIDENCE });
  }
  if (code === WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_OUT_OF_RANGE_EXIT) {
    return Object.freeze({ client: "exited", exitCode: "out-of-range", ownedHandles: "closed", descendants: "witnessed-empty", evidence: EVIDENCE });
  }
  const at = (stages: readonly string[], offset: number): string | undefined =>
    code >= base + offset && code < base + offset + stages.length ? stages[code - base - offset] : undefined;
  const notCreated = at(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_NOT_CREATED_STAGES, NOT_CREATED_OFFSET);
  if (notCreated !== undefined) return Object.freeze({ client: "not-created", stage: notCreated });
  if (code >= WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BOOT_FAIL_MIN && code <= WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_BOOT_FAIL_MAX) {
    return Object.freeze({ client: "not-created", stage: "bootstrap" });
  }
  const preResume = at(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_PRE_RESUME_STAGES, PRE_RESUME_OFFSET);
  if (preResume !== undefined) {
    return Object.freeze({ client: "terminated-before-resume", stage: preResume, ownedHandles: "closed", descendants: "witnessed-empty" });
  }
  const unsettled = at(WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_UNSETTLED_STAGES, UNSETTLED_OFFSET);
  return Object.freeze({ client: "unsettled", stage: unsettled ?? "unrecognized-exit" });
}

/* ------------------------------------------------------------------ start */

/** The exact pseudoconsole options this boundary passes (the bundled ConPTY DLL, as the session host requests). */
export interface WindowsClaudeHeldAttachClientPtyOptions {
  readonly name: string;
  readonly cols: number;
  readonly rows: number;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly useConptyDll: true;
}

/** The minimal pseudoconsole handle surface this boundary uses. */
export interface WindowsClaudeHeldAttachClientPty {
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
}

export type WindowsClaudeHeldAttachClientPtySpawn<T extends WindowsClaudeHeldAttachClientPty> =
  (file: string, args: string[], options: WindowsClaudeHeldAttachClientPtyOptions) => T;

export interface WindowsClaudeHeldAttachClientStartInput<T extends WindowsClaudeHeldAttachClientPty> {
  readonly powershellPath: string;
  readonly spawnPty: WindowsClaudeHeldAttachClientPtySpawn<T>;
  readonly spec: WindowsClaudeHeldAttachClientSpec;
  /** Startup window (wrapper start through client resume), at most {@linkcode WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_MAX_STARTUP_MS}. */
  readonly startupMs: number;
  readonly cols: number;
  readonly rows: number;
  /** Shared performance counter in nanoseconds (default `process.hrtime.bigint`). */
  readonly counterNs?: () => bigint;
  /** Trusted same-user host `USERPROFILE` for the wrapper only (default `process.env.USERPROFILE`). */
  readonly userProfile?: () => string | undefined;
}

export type WindowsClaudeHeldAttachClientStart<T> =
  /** Nothing was started. */
  | { readonly status: "refused" }
  /** The spawn call threw: a process may still exist. */
  | { readonly status: "spawn-uncertain" }
  | { readonly status: "started"; readonly pty: T; readonly outcome: Promise<WindowsClaudeHeldAttachClientReceipt> };

const REFUSED = Object.freeze({ status: "refused" } as const);

/**
 * Start one exact attach client under the caller's pseudoconsole. Refuses
 * (starting nothing) off Windows, for anything but the host-resolved trusted
 * System32 PowerShell, for out-of-range bounds, and for any spec
 * {@linkcode buildWindowsClaudeHeldAttachClientLaunch} refuses. The exit
 * listener is attached in the same synchronous turn as the spawn, so the
 * caller can also capture the pseudoconsole's owned reader before the event
 * loop runs. The pseudoconsole and its teardown remain the caller's.
 */
export function startWindowsClaudeHeldAttachClient<T extends WindowsClaudeHeldAttachClientPty>(
  input: WindowsClaudeHeldAttachClientStartInput<T>,
): WindowsClaudeHeldAttachClientStart<T> {
  let launch: WindowsClaudeHeldAttachClientLaunch;
  let options: WindowsClaudeHeldAttachClientPtyOptions;
  let spawnPty: WindowsClaudeHeldAttachClientPtySpawn<T>;
  try {
    if (process.platform !== "win32" || input === null || typeof input !== "object") return REFUSED;
    const { powershellPath, spec, startupMs, cols, rows } = input;
    spawnPty = input.spawnPty;
    if (typeof spawnPty !== "function" || typeof powershellPath !== "string" || powershellPath !== resolveTrustedSystemPowerShell()) return REFUSED;
    if (!Number.isInteger(startupMs) || startupMs <= 0 || startupMs > WINDOWS_CLAUDE_HELD_ATTACH_CLIENT_MAX_STARTUP_MS) return REFUSED;
    if (!Number.isInteger(cols) || cols < 1 || cols > 1000 || !Number.isInteger(rows) || rows < 1 || rows > 1000) return REFUSED;
    const counterMs = Number((input.counterNs ?? (() => process.hrtime.bigint()))()) / 1e6;
    if (!Number.isFinite(counterMs)) return REFUSED;
    const userProfile = (input.userProfile ?? (() => process.env.USERPROFILE))();
    if (typeof userProfile !== "string") return REFUSED;
    launch = buildWindowsClaudeHeldAttachClientLaunch({ powershellPath, spec, counterDeadlineMs: counterMs + startupMs, userProfile });
    options = Object.freeze({ name: "xterm-256color", cols, rows, cwd: launch.wrapperCwd, env: { ...launch.wrapperEnv }, useConptyDll: true as const });
  } catch {
    return REFUSED;
  }
  let pty: T;
  try {
    pty = spawnPty(launch.file, [...launch.args], options);
  } catch {
    return Object.freeze({ status: "spawn-uncertain" });
  }
  let outcome: Promise<WindowsClaudeHeldAttachClientReceipt>;
  try {
    let resolveOutcome!: (receipt: WindowsClaudeHeldAttachClientReceipt) => void;
    outcome = new Promise((resolve) => { resolveOutcome = resolve; });
    pty.onExit((event) => {
      let code: unknown;
      try { code = event?.exitCode; } catch { code = undefined; }
      resolveOutcome(classifyWindowsClaudeHeldAttachClientExit(code));
    });
  } catch {
    // The handle cannot report its exit: the caller still owns (and must close) it.
    outcome = Promise.resolve(Object.freeze({ client: "unsettled", stage: "exit-unobservable" }));
  }
  return Object.freeze({ status: "started", pty, outcome });
}
