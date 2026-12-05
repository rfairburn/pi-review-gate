/**
 * TEST-ONLY fixture (#911/#912 feasibility): one held joint launch set kept
 * open, in the SAME trusted helper process, across ONE synthetic suspended
 * create and ONE resume of a known generated benign synthetic PE. Nothing in
 * `src/` imports this file; it adds no product API, route, host record,
 * workflow, or setting. It is never a launch permit and never touches a real
 * provider, credential, or Claude executable.
 *
 * ## Composition (the sealed production prefix is reused, never edited)
 *
 * The production query-only helper source is rendered by
 * `buildWindowsJointLaunchFenceLaunch` (unchanged). Its startup frame is
 * re-verified (exact header length and source bytes), its bootstrap is
 * decoded and must carry exactly one length pin and one SHA-256 pin of that
 * source, the template must contain the single insertion boundary
 * `JfAwait '__EDGE__' $Line` exactly once, and the rendered source must
 * contain `JfAwait 'RECHECK' $Line` exactly once, preceded by the `HELD`
 * emission and followed by exactly the template's published recheck tail.
 * Everything before the boundary (every root-first open with the original
 * rights and share modes, every by-handle check, the watchdog, and the HELD
 * record) is kept byte-for-byte; the published tail is replaced by the
 * fixture suffix, and only the bootstrap's length/SHA pins are re-pointed at
 * the composed source. The production helper and its semantics are untouched.
 *
 * ## Fixture suffix (helper side)
 *
 * 1. FIRST, before any interop, job, or create: one checked funnel replaces
 *    `JfRefuse` (the existing `trap`, `JfDeadline`, `JfAwait`, and `JfState`
 *    all reach it by name). Before anything may have been created it keeps
 *    the original `REFUSED` behaviour; once `CreateProcessW` may have run it
 *    terminates the owned job, witnesses the child signalled and the job
 *    empty, releases every held handle, and writes one closed `SETTLED`
 *    record — `uncertain` whenever the create or resume outcome or the
 *    settlement is not proven.
 * 2. Requires the held image to have exactly the fixture's full length and
 *    SHA-256 (the whole image is read through its held handle).
 * 3. Waits for ONE `AUTH CREATE` vote bound to the nonce and the exact HELD
 *    body (the reused `JfAwait`), then: a KILL_ON_JOB_CLOSE job (read back),
 *    one stdout pipe, an attribute list with exactly the job list and a
 *    one-entry handle list, a FULL held-handle recheck (identity, links,
 *    size, content hash, last-write, descriptor, child listings, and the
 *    fixture image digest) immediately before `CreateProcessW` with the
 *    explicit canonical image path, the fixed `"<image>" --version` command
 *    line, `CREATE_SUSPENDED | DETACHED_PROCESS | EXTENDED_STARTUPINFO_PRESENT
 *    | CREATE_UNICODE_ENVIRONMENT` (detached: no console, so no console host
 *    process joins the job — measured: `CREATE_NO_WINDOW` gave the job a
 *    lifetime total of 2 after the resume), a one-variable environment
 *    (`SystemRoot`), and the helper's own working directory. Child process,
 *    thread, pipe, and job handles live in a list separate from the held path
 *    handles. Nothing is reopened by path or PID.
 * 4. Admits the child from the returned handles (job member, the job's exact
 *    process list and lifetime total of one, image name, PID, thread owner,
 *    creation time, suspend count exactly 1, alive) and emits `CLIENT`.
 * 5. Reads ONE `AUTH RESUME` / `VETO RESUME` line bound to the nonce and the
 *    exact CLIENT body, then requires private stdin sealed at EOF. A veto
 *    settles without resume: the job is terminated, the child witnessed
 *    signalled and the job empty, then EVERY held object is rechecked (same
 *    checks; a failure or the cutoff turns the veto into a settled refusal
 *    naming that stage) and `CHECKED` is emitted before the held set is
 *    released and `SETTLED vetoed ... CHECK=ok` is written. A grant runs the full held recheck again,
 *    re-admits the child (live job membership, suspend count 1), refuses at or
 *    after the native resume cutoff, and calls `ResumeThread` exactly once
 *    (previous count must be 1, else `uncertain`).
 * 6. Waits for the child's exit (code 0), drains its stdout to EOF and
 *    requires the exact sentinel bytes, witnesses the job empty with a
 *    lifetime total of one, closes every child handle (each checked),
 *    rechecks every held path again, emits `CHECKED` (byte-identical to HELD),
 *    releases every held handle (each close checked), and writes `RELEASED`.
 *
 * ## Node side
 *
 * The HELD record must pass the canonical classifiers AND carry the fixture
 * image's full length and digest before the single CREATE vote is written.
 * From that write on, any outcome without one closed exact result (helper
 * closed cleanly, in order, with the matching exit code) is `uncertain` —
 * never "not started". The owner decision is ONE synchronous call; anything
 * but a direct literal `true` returned before the resume cutoff (rechecked
 * when the answer is sealed) is a veto, including a late `true`, a throw, or
 * a promise. A genuine Promise result is never awaited or adopted; its
 * rejection is observed through the intrinsic `then` whenever that runs no
 * owner code. If a safe species cannot be established and the promise's
 * `constructor` cannot be pinned, the decision is still a veto, but its
 * rejection stays the owner's (explicit contract limitation; `decide`
 * must return a synchronous boolean). No record is ever replayed or retried.
 *
 * Composition is canonical: the exported composer accepts only a spec and a
 * sentinel, re-runs `planWindowsJointLaunchFence`, and requires the plan's
 * image pin to be exactly the known synthetic PE's length. The renderer that
 * takes an already-validated plan is module-private and refuses any plan this
 * module did not canonicalize, so the runner renders and classifies against
 * one exact canonical plan.
 *
 * ## Inbox ConPTY variant (directed feasibility only)
 *
 * `composeSuspendedFixtureConptyLaunch` / `runSuspendedFixtureConpty` are a
 * second, closed mode of the SAME composition: the same canonical plan, the
 * same sealed held prefix, the same known synthetic PE pin, the same funnel,
 * job, admission, authenticated votes, owner decision, settlement, and final
 * recheck. Its suffix is DERIVED from the detached suffix by a fixed list of
 * exact edits, each of which must match exactly once (so the shared text is
 * reused verbatim and the detached rendering never changes). Only the console
 * edge differs:
 *
 * - Two private pipes and one SYSTEM pseudoconsole (`kernel32!CreatePseudoConsole`,
 *   build 17763 or later), whose console-side pipe ends are closed (each
 *   checked) immediately after the call. A pseudoconsole failure before the
 *   create is the pre-create refusal `fixture-pty`.
 * - `CreateProcessW` with the explicit canonical image path, the fixed
 *   `"<image>" --version` command line, `bInheritHandles` FALSE,
 *   `CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT`
 *   (no `DETACHED_PROCESS`, no `CREATE_NO_WINDOW`), `STARTF_USESTDHANDLES`
 *   with null standard handles, and an attribute list holding exactly the
 *   owned job (`PROC_THREAD_ATTRIBUTE_JOB_LIST`) and the HPCON
 *   (`PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`); no handle list.
 * - Distinct edges (`CREATE-PTY`, `RESUME-PTY`) and a `CLIENT ... CONSOLE=pty T=`
 *   body, so no vote of one mode can authorize the other.
 * - After the single resume: the exit (code 0) is awaited on the exact
 *   process handle while the console output is pumped, the job is witnessed
 *   empty with a lifetime total of exactly one, then the pseudoconsole is
 *   closed on a background thread (an emitted thunk over `ClosePseudoConsole`)
 *   WHILE the output keeps being read; the close must return and the output
 *   reach EOF inside a bounded window. Only then is the transcript read: inert
 *   escapes (SGR, cursor visibility, 7-bit OSC, keypad mode) are removed,
 *   every other escape ends the printable run (text is never joined across a
 *   possible cursor move), any escape, charset designation or shift, or C1
 *   control left over is a failure, and the exact sentinel
 *   text is required exactly once inside one run
 *   (`CONSOLE ... SENTINEL=1 OUT=<sha256(sentinel text)>`, with at least the
 *   sentinel's bytes and the close inside its window).
 * - Every settlement closes the pseudoconsole the same way after the job is
 *   witnessed empty; `SETTLED` gains `PTY=closed|failed|none SENTINEL=<n|x>`.
 *   A failed console close, an unknown transcript (`SENTINEL=x`), or a failed
 *   handle release is never settled (`uncertain`); a veto is accepted only
 *   with `PTY=closed SENTINEL=0`.
 * - The helper answers a DA1 query (`ESC [ c`) it observes with the fixed
 *   reply `ESC [ ? 1 ; 2 c`, at most four times; nothing else is ever written
 *   to the console input.
 *
 * Node additionally requires the helper's stamps to be ordered after the
 * vote that caused them and not after their own receipt, and reports per-edge
 * timings separately from the PowerShell load and held prefix (`heldMs`).
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { types as utilTypes } from "node:util";

import { validatePowerShellPath } from "../src/session-host/native-windows-claude-custody-scripts";
import {
  buildWindowsClaudeCustodySupervisorEnvironment,
  resolveWindowsClaudePowerShell,
} from "../src/session-host/native-windows-claude-host-composition";
import {
  WINDOWS_JOINT_LAUNCH_FENCE_BOOT_MAGIC,
  WINDOWS_JOINT_LAUNCH_FENCE_EDGE,
  WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE,
  WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES,
  WINDOWS_JOINT_LAUNCH_FENCE_IMAGE_PREFIX_BYTES,
  WINDOWS_JOINT_LAUNCH_FENCE_MAX_DEADLINE_MS,
  WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT,
  WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE,
  buildWindowsJointLaunchFenceLaunch,
  classifyWindowsJointLaunchFenceHeld,
  planWindowsJointLaunchFence,
  type WindowsJointLaunchFenceHeldObject,
  type WindowsJointLaunchFenceHelperHost,
  type WindowsJointLaunchFencePlan,
  type WindowsJointLaunchFencePlanEntry,
  type WindowsJointLaunchFenceSpawn,
  type WindowsJointLaunchFenceSpec,
} from "../src/session-host/native-windows-joint-launch-fence";
import { syntheticClaudeImage } from "./native-windows-claude-synthetic-image";

/* --------------------------------------------------------------- constants */

/** Smallest fixture deadline (the native cleanup reserve plus a usable hold). */
export const SUSPENDED_FIXTURE_MIN_DEADLINE_MS = 6_000;
/** The fixture cap: the joint fence's own 20-second maximum. */
export const SUSPENDED_FIXTURE_MAX_DEADLINE_MS = WINDOWS_JOINT_LAUNCH_FENCE_MAX_DEADLINE_MS;
/** Native resume cutoff = helper cutoff minus this reserve (exit wait, settlement, recheck, release). */
export const SUSPENDED_FIXTURE_CLEANUP_MS = 4_000;
/** Exit code the job termination stamps on a never-resumed child. */
export const SUSPENDED_FIXTURE_TERM_CODE = WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 32;
export const SUSPENDED_FIXTURE_VETOED_EXIT = WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 10;
export const SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT = WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 11;
export const SUSPENDED_FIXTURE_UNCERTAIN_EXIT = WINDOWS_JOINT_LAUNCH_FENCE_FAIL_BASE + 12;
/** The two fixture edges. */
export const SUSPENDED_FIXTURE_CREATE_EDGE = "CREATE";
export const SUSPENDED_FIXTURE_RESUME_EDGE = "RESUME";
/** The ConPTY variant's two edges (distinct, so no detached vote can authorize a pseudoconsole create or resume). */
export const SUSPENDED_FIXTURE_CONPTY_CREATE_EDGE = "CREATE-PTY";
export const SUSPENDED_FIXTURE_CONPTY_RESUME_EDGE = "RESUME-PTY";
/** Fixed pseudoconsole size. */
export const SUSPENDED_FIXTURE_CONPTY_ROWS = 30;
export const SUSPENDED_FIXTURE_CONPTY_COLS = 120;
/** Console output bound: more is never a sentinel proof. */
export const SUSPENDED_FIXTURE_CONPTY_MAX_BYTES = 65_536;
/** Bounded pseudoconsole close + drain-to-EOF window (inside the unchanged cleanup reserve). */
export const SUSPENDED_FIXTURE_CONPTY_CLOSE_MS = 1_500;
/** At most this many fixed DA1 replies. */
export const SUSPENDED_FIXTURE_CONPTY_MAX_DA = 4;

const KILL_RESERVE_MS = 400;
const MAX_SOURCE_BYTES = 192 * 1024;
const MAX_COMMAND_LINE = 8_192;
const MAX_STDOUT_BYTES = 512 * 1024;
const BOOT_LENGTH_DIGITS = 8;
const TEMPLATE_MARKER = "\nJfAwait '__EDGE__' $Line\n";
const HELD_EMISSION = "\n$Line='HELD SID='+$Sid+' N='+$Count+' EV='+(JfB64Json $Ev)\nJfLine $Line";

/** Every refusal stage the fixture suffix can name (in addition to the production helper's). */
export const SUSPENDED_FIXTURE_STAGES = Object.freeze([
  "fixture-interop", "fixture-plan", "fixture-image", "fixture-env", "fixture-job", "fixture-pipe", "fixture-attr",
  "fixture-create-deadline", "fixture-create",
  "fixture-client-job-member", "fixture-client-job-list", "fixture-client-image", "fixture-client-pid",
  "fixture-client-creation", "fixture-client-not-suspended", "fixture-client-alive",
  "fixture-decide-timeout", "fixture-decide-eof", "fixture-decide-mismatch", "fixture-unsealed", "fixture-residual",
  "fixture-resume-deadline", "fixture-resume", "fixture-exit-timeout", "fixture-exit-code", "fixture-stdout",
  "fixture-job-settle", "fixture-child-close", "decide",
] as const);

const KNOWN_STAGES: readonly string[] = Object.freeze([...WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES, ...SUSPENDED_FIXTURE_STAGES]);

/* Terminal stages by the phase the run reached (each list is what the suffix can actually emit there). */
const RECHECK_STAGES: readonly string[] = WINDOWS_JOINT_LAUNCH_FENCE_HELPER_STAGES.filter((stage) => stage.startsWith("recheck-"));
const ADMISSION_STAGES: readonly string[] = SUSPENDED_FIXTURE_STAGES.filter((stage) => stage.startsWith("fixture-client-"));
/** A closed `REFUSED` after the CREATE vote: the helper refused before any child could exist (or proved a failed create left the job unused). */
export const STAGES_PRE_CREATE_AFTER_VOTE: readonly string[] = Object.freeze([
  "unexpected", "deadline", "auth-timeout", "auth-eof", "auth-mismatch",
  "fixture-interop", "fixture-plan", "fixture-image", "fixture-env", "fixture-job", "fixture-pipe", "fixture-attr",
  ...RECHECK_STAGES, "fixture-create-deadline", "fixture-create",
]);
/** A settled refusal after a create but before CLIENT (pipe close or admission). */
export const STAGES_CREATED_BEFORE_CLIENT: readonly string[] = Object.freeze(["unexpected", "fixture-pipe", ...ADMISSION_STAGES]);
/** After CLIENT, while reading and sealing the decision (either decision; `CHECK=skipped`). */
const STAGES_CONTROL: readonly string[] = Object.freeze([
  "unexpected", "deadline", "fixture-decide-timeout", "fixture-decide-eof", "fixture-decide-mismatch",
  "fixture-unsealed", "fixture-residual",
]);
/** After a grant, before the resume: control, the held recheck, re-admission, or the resume cutoff (`CHECK=skipped`). */
const STAGES_GRANT_UNRESUMED: readonly string[] = Object.freeze([
  ...STAGES_CONTROL, ...RECHECK_STAGES, "fixture-image", ...ADMISSION_STAGES, "fixture-resume-deadline",
]);
/** After a veto whose final held recheck failed (`CHECK=failed`, no CHECKED record). */
const STAGES_VETO_RECHECK_FAILED: readonly string[] = Object.freeze(["unexpected", "deadline", "evidence", ...RECHECK_STAGES, "fixture-image"]);
/** After RESUMED, before EXITED: exit wait, exit code, stdout, job settlement. */
const STAGES_RESUMED_BEFORE_EXIT: readonly string[] = Object.freeze([
  "unexpected", "fixture-exit-timeout", "fixture-exit-code", "fixture-stdout", "fixture-job-settle",
]);
/** After EXITED, before CHECKED: child-handle close, the final held recheck, its evidence, or the cutoff. */
const STAGES_EXITED_BEFORE_CHECKED: readonly string[] = Object.freeze([
  "unexpected", "deadline", "evidence", "fixture-child-close", ...RECHECK_STAGES, "fixture-image",
]);
/** After the grant's CHECKED: only the checked release. */
const STAGES_CHECKED: readonly string[] = Object.freeze(["unexpected", "release"]);

/** Refusal stages only the ConPTY variant can name (kept apart so the detached vocabulary is unchanged). */
export const SUSPENDED_FIXTURE_CONPTY_STAGES = Object.freeze(["fixture-pty", "fixture-console", "fixture-sentinel"] as const);
const CONPTY_KNOWN_STAGES: readonly string[] = Object.freeze([...KNOWN_STAGES, ...SUSPENDED_FIXTURE_CONPTY_STAGES]);
/** ConPTY: a closed `REFUSED` after the CREATE vote (the pseudoconsole, if made, proven closed to EOF first). */
export const CONPTY_STAGES_PRE_CREATE_AFTER_VOTE: readonly string[] = Object.freeze([...STAGES_PRE_CREATE_AFTER_VOTE, "fixture-pty"]);
/** ConPTY: a settled refusal after a create but before CLIENT (admission only; no child pipe end exists to close). */
export const CONPTY_STAGES_CREATED_BEFORE_CLIENT: readonly string[] = Object.freeze(["unexpected", ...ADMISSION_STAGES]);
/**
 * ConPTY: after RESUMED, before EXITED (no stdout pipe). `fixture-job-settle` is absent: a job not proven empty with a
 * lifetime total of one is never a settled refusal (the teardown re-proves the total and reports `JOB=unknown`).
 */
const CONPTY_STAGES_RESUMED_BEFORE_EXIT: readonly string[] = Object.freeze([
  "unexpected", "fixture-exit-timeout", "fixture-exit-code",
]);
/** ConPTY: after EXITED, before CONSOLE (a failed close is never settled, so only the sentinel check can refuse here). */
const CONPTY_STAGES_EXITED_BEFORE_CONSOLE: readonly string[] = Object.freeze(["unexpected", "fixture-sentinel"]);

/* --------------------------------------------------------------- artifacts */

export interface SuspendedFixtureArtifacts {
  /** The known generated benign synthetic PE (`syntheticClaudeImage`). */
  readonly image: Buffer;
  readonly imageSha256: string;
  /** The exact bytes that image writes for `--version`. */
  readonly stdout: Buffer;
  readonly stdoutSha256: string;
}

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/**
 * The only image this fixture will create: the shared synthetic PE whose
 * `--version` output is an owned sentinel. Callers choose only the 16-hex
 * sentinel, never bytes, arguments, or environment.
 */
export function suspendedFixtureArtifacts(sentinel: string): SuspendedFixtureArtifacts {
  if (typeof sentinel !== "string" || !/^[0-9a-f]{16}$/u.test(sentinel)) throw new Error("sentinel");
  const stdout = Buffer.from(`prg-wjf-sentinel ${sentinel}\n`, "ascii");
  const image = syntheticClaudeImage(stdout.toString("ascii"), "[]\n");
  if (image.length < 64 || image.length > WINDOWS_JOINT_LAUNCH_FENCE_IMAGE_PREFIX_BYTES) throw new Error("image length");
  return Object.freeze({ image, imageSha256: sha256(image), stdout, stdoutSha256: sha256(stdout) });
}

/* ------------------------------------------------------------- composition */

/**
 * The fixture suffix that replaces the published recheck tail. PowerShell 5.1
 * syntax only, ASCII, no backticks or dollar-brace; every statement value is
 * consumed so stdout carries only `JfLine` records.
 */
export const SUSPENDED_FIXTURE_SUFFIX_TEMPLATE = String.raw`
$JxInv=[Globalization.CultureInfo]::InvariantCulture;$JxCleanupMs=[double]__CLEANUP_MS__;$JxTerm=__TERM_CODE__
$JxRunEnd=$CutoffMs-$JxCleanupMs;$JxExitEnd=$CutoffMs-($JxCleanupMs*0.75)
$JxS=@{Maybe=$false;Created=$false;Settled=$false;Stopping=$false;Rechecking=$false;RecheckStage='';ResumeAttempted=$false;Resumed=$false;ResumeCount=0;Job=$Z;P=$Z;T=$Z;Rd=$Z;Wr=$Z;Pid='';Ct=''}
$JxCh=[Collections.Generic.List[IntPtr]]::new();$JxMem=[Collections.Generic.List[IntPtr]]::new();$JX=$null
function JxLeft([double]$end){$ms=[Math]::Floor($end-(JfNowMs));if($ms -le 0){return 0};[int][Math]::Min($ms,60000)}
function JxClose([IntPtr]$h){[void]$JxCh.Remove($h);$ok=$false;try{$ok=[bool]$K::CloseHandle($h)}catch{$ok=$false};if(-not $ok){$script:CloseFailed=$true};$ok}
function JxFree{foreach($m in @($JxMem.ToArray())){try{[Runtime.InteropServices.Marshal]::FreeHGlobal($m)}catch{}};$JxMem.Clear()}
function JxJob{if($JxS.Job -eq $Z -or $null -eq $JX){return $null};$acct=[byte[]]::new(48);$ids=[byte[]]::new(136);if(-not $JX::QueryInformationJobObject($JxS.Job,1,$acct,48,$Z)){return $null};if(-not $JX::QueryInformationJobObject($JxS.Job,3,$ids,136,$Z)){return $null};$n=[BitConverter]::ToInt32($ids,4);if($n -lt 0 -or $n -gt 16){return $null};$l=[Collections.Generic.List[string]]::new();for($i=0;$i -lt $n;$i++){$l.Add([string][BitConverter]::ToUInt64($ids,8+8*$i))};@{Active=[BitConverter]::ToInt32($acct,40);Total=[BitConverter]::ToInt32($acct,36);Assigned=[BitConverter]::ToInt32($ids,0);Pids=[string]::Join(',',$l.ToArray())}}
function JxEmpty([double]$end){while($true){$j=JxJob;if($null -ne $j -and $j.Active -eq 0 -and $j.Assigned -eq 0 -and $j.Pids -ceq ''){return $j};if((JxLeft $end) -le 0){return $null};[Threading.Thread]::Sleep(10)}}
function JxTeardown{$end=[Math]::Min((JfNowMs)+1500.0,$CutoffMs-20.0);$ok=$true;$child='none';$job='none'
if($JxS.Settled){$child='exited';$job='empty'}
try{
if($JxS.Job -ne $Z -and $null -ne $JX){[void]$JX::TerminateJobObject($JxS.Job,$JxTerm)}
if($JxS.P -ne $Z){$ec=[int[]]::new(1);if($JX::WaitForSingleObject($JxS.P,(JxLeft $end)) -eq 0 -and $JX::GetExitCodeProcess($JxS.P,$ec)){if($ec[0] -eq $JxTerm){$child='terminated'}else{$child='exited'}}else{$child='unknown';$ok=$false}}elseif(-not $JxS.Settled -and ($JxS.Maybe -or $JxS.Created)){$child='unknown';$ok=$false}
if($JxS.Job -ne $Z){if($null -ne (JxEmpty $end)){$job='empty'}else{$job='unknown';$ok=$false}}elseif(-not $JxS.Settled -and ($JxS.Maybe -or $JxS.Created)){$job='unknown';$ok=$false}
}catch{$ok=$false;$child='unknown';$job='unknown'}
foreach($h in @($JxCh.ToArray())){if(-not (JxClose $h)){$ok=$false}};$JxS.Job=$Z;$JxS.P=$Z;$JxS.T=$Z;$JxS.Rd=$Z;$JxS.Wr=$Z
JxFree;@{Ok=$ok;Child=$child;Job=$job}}
function JxSettle([string]$kind,[string]$stage){$JxS.Stopping=$true
$JxTd=JxTeardown
if(-not $JxTd.Ok -or ($JxS.Maybe -and -not $JxS.Created) -or ($JxS.ResumeAttempted -and -not $JxS.Resumed)){$kind='uncertain'}
$chk='skipped'
if($kind -ceq 'vetoed'){$JxS.Rechecking=$true;$JxS.RecheckStage='unexpected';$cl=$null
try{$rs=JxRecheckAll;$ev=[object[]]::new($Count);for($i=0;$i -lt $Count;$i++){$ev[$i]=JfRecord $i $rs[$i]};$cl='CHECKED SID='+$Sid+' N='+$Count+' EV='+(JfB64Json $ev);if((JfNowMs) -ge $CutoffMs){$JxS.RecheckStage='deadline';throw 'jx-recheck-late'};$chk='ok'}catch{$chk='failed';if($JxS.RecheckStage -ceq 'unexpected'){try{$script:Code='{0:x8}' -f [int]$_.InvocationInfo.ScriptLineNumber}catch{}}}
$JxS.Rechecking=$false
if($chk -ceq 'ok'){try{JfLine $cl}catch{$chk='failed'}};if($chk -cne 'ok'){$kind='refused';$stage=$JxS.RecheckStage}}
try{[void](JfRelease)}catch{$script:CloseFailed=$true}
$r='ok';if($script:CloseFailed){$r='failed'};$res='0';if($JxS.Resumed){$res='1'}
try{JfLine ('SETTLED '+$kind+' '+$stage+' RESUMED='+$res+' COUNT='+$JxS.ResumeCount+' CHILD='+$JxTd.Child+' JOB='+$JxTd.Job+' CHECK='+$chk+' RELEASE='+$r+' CODE='+$script:Code)}catch{}
if($kind -ceq 'vetoed'){exit ($FailBase+10)};if($kind -ceq 'refused'){exit ($FailBase+11)};exit ($FailBase+12)}
function JfRefuse([string]$stage){if($JxS.Rechecking){$JxS.RecheckStage=$stage;throw 'jx-recheck'};if($JxS.Stopping){exit ($FailBase+12)}
if($JxS.Maybe -or $JxS.Created){JxSettle 'refused' $stage}
$JxS.Stopping=$true
foreach($h in @($JxCh.ToArray())){[void](JxClose $h)};JxFree
try{[void](JfRelease)}catch{$script:CloseFailed=$true};$r='ok';if($script:CloseFailed){$r='failed'};try{JfLine ('REFUSED '+$stage+' RELEASE='+$r+' CODE='+$script:Code)}catch{};exit ($FailBase+1)}
try{
$JxAsm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgJx'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$JxTB=$JxAsm.DefineDynamicModule('PrgJx').DefineType('PrgJxK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$JxV=[Type]::GetType('System.Void');$JxA=[IntPtr[]];$JxL=[long[]]
JfDef $JxTB 'kernel32.dll' 'CreateJobObjectW' $TI @($TI,$TI)
JfDef $JxTB 'kernel32.dll' 'SetInformationJobObject' $TF @($TI,$TN,$TY,$TN)
JfDef $JxTB 'kernel32.dll' 'QueryInformationJobObject' $TF @($TI,$TN,$TY,$TN,$TI)
JfDef $JxTB 'kernel32.dll' 'IsProcessInJob' $TF @($TI,$TI,$TJ)
JfDef $JxTB 'kernel32.dll' 'TerminateJobObject' $TF @($TI,$TN)
JfDef $JxTB 'kernel32.dll' 'CreatePipe' $TF @($JxA,$JxA,$TI,$TN)
JfDef $JxTB 'kernel32.dll' 'SetHandleInformation' $TF @($TI,$TN,$TN)
JfDef $JxTB 'kernel32.dll' 'InitializeProcThreadAttributeList' $TF @($TI,$TN,$TN,$JxA)
JfDef $JxTB 'kernel32.dll' 'UpdateProcThreadAttribute' $TF @($TI,$TN,$TI,$TI,$TI,$TI,$TI)
JfDef $JxTB 'kernel32.dll' 'DeleteProcThreadAttributeList' $JxV @($TI)
JfDef $JxTB 'kernel32.dll' 'CreateProcessW' $TF @($TY,$TY,$TI,$TI,$TF,$TN,$TY,$TY,$TY,$TY)
JfDef $JxTB 'kernel32.dll' 'ResumeThread' $TN @($TI)
JfDef $JxTB 'kernel32.dll' 'WaitForSingleObject' $TN @($TI,$TN)
JfDef $JxTB 'kernel32.dll' 'GetExitCodeProcess' $TF @($TI,$TJ)
JfDef $JxTB 'kernel32.dll' 'GetProcessTimes' $TF @($TI,$JxL,$JxL,$JxL,$JxL)
JfDef $JxTB 'kernel32.dll' 'GetProcessId' $TN @($TI)
JfDef $JxTB 'kernel32.dll' 'GetProcessIdOfThread' $TN @($TI)
JfDef $JxTB 'kernel32.dll' 'QueryFullProcessImageNameW' $TF @($TI,$TN,$TY,$TJ)
JfDef $JxTB 'kernel32.dll' 'ReadFile' $TF @($TI,$TY,$TN,$TJ,$TI)
JfDef $JxTB 'ntdll.dll' 'NtQueryInformationThread' $TN @($TI,$TN,$TY,$TN,$TJ)
$JX=$JxTB.CreateType()
}catch{JfRefuse 'fixture-interop'}
$JxImgIx=-1;for($i=0;$i -lt $Count;$i++){if($Kinds[$i] -ceq 'x'){if($JxImgIx -ge 0){JfRefuse 'fixture-plan'};$JxImgIx=$i}};if($JxImgIx -lt 0){JfRefuse 'fixture-plan'}
$JxImg=JfS $Paths[$JxImgIx];if($JxImg -cnotmatch '^[A-Z]:\\[^"]+\.exe$'){JfRefuse 'fixture-plan'}
function JxImageOk($st){$st.F.S -ceq '__IMG_LEN__' -and $st.Sha -ceq '__IMG_SHA__'}
if(-not (JxImageOk $S0[$JxImgIx])){JfRefuse 'fixture-image'}
$JxSr=[Environment]::GetEnvironmentVariable('SystemRoot');if($null -eq $JxSr -or $JxSr -notmatch '^[A-Z]:\\[A-Za-z0-9 ._\\-]{1,120}$'){JfRefuse 'fixture-env'}
$JxEnv=[Text.Encoding]::Unicode.GetBytes('SystemRoot='+$JxSr+[char]0+[char]0);$JxCmd='"'+$JxImg+'" --version'
function JxRecheckAll{$out=[object[]]::new($Count);for($i=0;$i -lt $Count;$i++){$st=JfState $i 'recheck-';$o=$S0[$i]
if($st.F.A -ne $o.F.A -or $st.F.B -cne $o.F.B -or $st.F.V -cne $o.F.V -or $st.F.I -cne $o.F.I -or $st.Id -cne $o.Id){JfRefuse 'recheck-identity'}
if($st.F.L -ne $o.F.L){JfRefuse 'recheck-links'}
if($st.F.S -cne $o.F.S -or $st.Sha -cne $o.Sha -or (($Kinds[$i] -cne 'd' -or $Kids[$i] -cne '-') -and $st.F.W -cne $o.F.W)){JfRefuse 'recheck-content'}
if($st.Sd -cne $o.Sd){JfRefuse 'recheck-descriptor'}
if($i -eq $JxImgIx -and -not (JxImageOk $st)){JfRefuse 'fixture-image'}
$out[$i]=$st};,$out}
function JxAttr([IntPtr]$wr){
$sz=[IntPtr[]]::new(1);[void]$JX::InitializeProcThreadAttributeList($Z,2,0,$sz);if($sz[0] -eq $Z){return $Z}
$al=[Runtime.InteropServices.Marshal]::AllocHGlobal($sz[0]);$JxMem.Add($al)
if(-not $JX::InitializeProcThreadAttributeList($al,2,0,$sz)){return $Z}
$jl=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);$JxMem.Add($jl);[Runtime.InteropServices.Marshal]::WriteIntPtr($jl,0,$JxS.Job)
if(-not $JX::UpdateProcThreadAttribute($al,0,[IntPtr]0x2000D,$jl,[IntPtr]8,$Z,$Z)){$JX::DeleteProcThreadAttributeList($al);return $Z}
$hb=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);$JxMem.Add($hb);[Runtime.InteropServices.Marshal]::WriteIntPtr($hb,0,$wr)
if(-not $JX::UpdateProcThreadAttribute($al,0,[IntPtr]0x20002,$hb,[IntPtr]8,$Z,$Z)){$JX::DeleteProcThreadAttributeList($al);return $Z}
$al}
function JxImgName([IntPtr]$h){$b=[byte[]]::new(2048);$n=[int[]]@(1024);if(-not $JX::QueryFullProcessImageNameW($h,0,$b,$n) -or $n[0] -le 0 -or $n[0] -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($b,0,$n[0]*2)}
function JxCt([IntPtr]$h){$c=[long[]]::new(1);$x=[long[]]::new(1);$kk=[long[]]::new(1);$u=[long[]]::new(1);if(-not $JX::GetProcessTimes($h,$c,$x,$kk,$u)){return $null};[string]$c[0]}
function JxSuspend([IntPtr]$t){$sc=[byte[]]::new(4);$rl=[int[]]::new(1);if($JX::NtQueryInformationThread($t,35,$sc,4,$rl) -ne 0){return 'x'};[string][BitConverter]::ToUInt32($sc,0)}
function JxAdmit{
$in=[int[]]::new(1);if(-not ($JX::IsProcessInJob($JxS.P,$JxS.Job,$in) -and $in[0] -ne 0)){return 'job-member'}
$j=JxJob;if($null -eq $j -or $j.Active -ne 1 -or $j.Assigned -ne 1 -or $j.Total -ne 1 -or $j.Pids -cne $JxS.Pid){return 'job-list'}
$img=JxImgName $JxS.P;if($null -eq $img -or -not [string]::Equals($img,$JxImg,[StringComparison]::OrdinalIgnoreCase)){return 'image'}
if([string]$JX::GetProcessId($JxS.P) -cne $JxS.Pid -or [string]$JX::GetProcessIdOfThread($JxS.T) -cne $JxS.Pid){return 'pid'}
$ct=JxCt $JxS.P;if($null -eq $ct -or ($JxS.Ct -cne '' -and $ct -cne $JxS.Ct)){return 'creation'};$JxS.Ct=$ct
if((JxSuspend $JxS.T) -cne '1'){return 'not-suspended'}
if($JX::WaitForSingleObject($JxS.P,0) -ne 258){return 'alive'}
''}
function JxDecide([string]$line){JfDeadline;$sb=[Text.StringBuilder]::new();$one=[char[]]::new(1)
while($true){$left=JxLeft $JxRunEnd;if($left -le 0){JfRefuse 'fixture-decide-timeout'};$task=$BootIn.ReadAsync($one,0,1);if(-not $task.Wait($left)){JfRefuse 'fixture-decide-timeout'};if($task.Result -ne 1){JfRefuse 'fixture-decide-eof'};if($one[0] -eq [char]10){break};if($sb.Length -ge 96){JfRefuse 'fixture-decide-mismatch'};[void]$sb.Append($one[0])}
$got=$sb.ToString();$grant='AUTH __RESUME_EDGE__ '+(JfSha ('__RESUME_EDGE__'+[char]10+$Nonce+[char]10+$line));$veto='VETO __RESUME_EDGE__ '+(JfSha ('VETO'+[char]10+$Nonce+[char]10+$line))
$d='';if([string]::Equals($got,$grant,[StringComparison]::Ordinal)){$d='grant'}elseif([string]::Equals($got,$veto,[StringComparison]::Ordinal)){$d='veto'}else{JfRefuse 'fixture-decide-mismatch'}
$left=JxLeft $JxRunEnd;if($left -le 0){JfRefuse 'fixture-unsealed'};$task=$BootIn.ReadAsync($one,0,1);if(-not $task.Wait($left)){JfRefuse 'fixture-unsealed'};if($task.Result -ne 0){JfRefuse 'fixture-residual'}
$d}
function JxDrain{$ms=[IO.MemoryStream]::new();$buf=[byte[]]::new(4096);$got=[int[]]::new(1);$rounds=0
while($true){$rounds+=1;if($rounds -gt 64 -or (JxLeft $JxExitEnd) -le 0){return $null}
$got[0]=0;if(-not $JX::ReadFile($JxS.Rd,$buf,$buf.Length,$got,$Z)){$e=[Runtime.InteropServices.Marshal]::GetLastWin32Error();if($e -eq 109){break};$script:Code='{0:x8}' -f $e;return $null}
if($got[0] -lt 0 -or $got[0] -gt $buf.Length){return $null};$ms.Write($buf,0,$got[0]);if($ms.Length -gt 4096){return $null}}
,($ms.ToArray())}
JfAwait '__CREATE_EDGE__' $Line
JfDeadline
$JxS.Job=$JX::CreateJobObjectW($Z,$Z);$Code=JfErr;if($JxS.Job -eq $Z){JfRefuse 'fixture-job'};$JxCh.Add($JxS.Job);$Code='00000000'
$JxLim=[byte[]]::new(144);[BitConverter]::GetBytes([int]0x2000).CopyTo($JxLim,16)
if(-not $JX::SetInformationJobObject($JxS.Job,9,$JxLim,144)){JfRefuse 'fixture-job'}
$JxLimR=[byte[]]::new(144);if(-not ($JX::QueryInformationJobObject($JxS.Job,9,$JxLimR,144,$Z) -and [BitConverter]::ToUInt32($JxLimR,16) -eq 0x2000)){JfRefuse 'fixture-job'}
$JxPr=[IntPtr[]]::new(1);$JxPw=[IntPtr[]]::new(1);if(-not $JX::CreatePipe($JxPr,$JxPw,$Z,65536)){JfRefuse 'fixture-pipe'};$JxCh.Add($JxPr[0]);$JxCh.Add($JxPw[0]);$JxS.Rd=$JxPr[0];$JxS.Wr=$JxPw[0]
if(-not $JX::SetHandleInformation($JxS.Wr,1,1)){JfRefuse 'fixture-pipe'}
$JxAl=JxAttr $JxS.Wr;if($JxAl -eq $Z){JfRefuse 'fixture-attr'}
$JxSi=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($JxSi,0);[BitConverter]::GetBytes([int]0x100).CopyTo($JxSi,60);[BitConverter]::GetBytes($JxS.Wr.ToInt64()).CopyTo($JxSi,88);[BitConverter]::GetBytes($JxAl.ToInt64()).CopyTo($JxSi,104)
$JxPi=[byte[]]::new(24)
$JxR1=JxRecheckAll
JfDeadline
if((JfNowMs) -ge $JxRunEnd){JfRefuse 'fixture-create-deadline'}
$JxS.Maybe=$true
$JxMade=$JX::CreateProcessW((JfW $JxImg),(JfW $JxCmd),$Z,$Z,$true,0x0008040C,$JxEnv,$null,$JxSi,$JxPi);$Code=JfErr
if($JxMade){$JxS.P=[IntPtr][BitConverter]::ToInt64($JxPi,0);$JxS.T=[IntPtr][BitConverter]::ToInt64($JxPi,8);$JxCh.Add($JxS.P);$JxCh.Add($JxS.T);$JxS.Pid=[string][BitConverter]::ToUInt32($JxPi,16);$JxS.Created=$true;$Code='00000000'}
$JX::DeleteProcThreadAttributeList($JxAl)
if(-not (JxClose $JxS.Wr)){JfRefuse 'fixture-pipe'};$JxS.Wr=$Z
if(-not $JxMade){$JxJ0=JxJob;if($null -eq $JxJ0 -or $JxJ0.Active -ne 0 -or $JxJ0.Assigned -ne 0 -or $JxJ0.Total -ne 0){JxSettle 'uncertain' 'fixture-create'};$JxS.Maybe=$false;JfRefuse 'fixture-create'}
$JxS.Maybe=$false
$JxA1=JxAdmit;if($JxA1){JfRefuse ('fixture-client-'+$JxA1)}
$JxClient='CLIENT PID='+$JxS.Pid+' CT='+$JxS.Ct+' SUSPEND=1 JOB=1 TOTAL=1'
JfLine $JxClient
$JxDecision=JxDecide $JxClient
if($JxDecision -ceq 'veto'){JxSettle 'vetoed' 'decide'}
if($JxDecision -cne 'grant'){JfRefuse 'fixture-decide-mismatch'}
$JxR2=JxRecheckAll
$JxA2=JxAdmit;if($JxA2){JfRefuse ('fixture-client-'+$JxA2)}
JfDeadline
if((JfNowMs) -ge $JxRunEnd){JfRefuse 'fixture-resume-deadline'}
$JxS.ResumeAttempted=$true;$JxPrev=-2;try{$JxPrev=$JX::ResumeThread($JxS.T)}catch{$JxPrev=-2};$JxS.ResumeCount++
if($JxPrev -ne 1){JxSettle 'uncertain' 'fixture-resume'}
$JxS.Resumed=$true;$JxTr=(JfNowMs).ToString('0.000',$JxInv)
JfLine ('RESUMED PID='+$JxS.Pid+' CT='+$JxS.Ct+' PREV=1 COUNT='+$JxS.ResumeCount+' T='+$JxTr)
$JxW=$JX::WaitForSingleObject($JxS.P,(JxLeft $JxExitEnd));if($JxW -ne 0){JfRefuse 'fixture-exit-timeout'}
$JxEc=[int[]]::new(1);if(-not $JX::GetExitCodeProcess($JxS.P,$JxEc)){JfRefuse 'fixture-exit-code'};if($JxEc[0] -ne 0){$Code='{0:x8}' -f $JxEc[0];JfRefuse 'fixture-exit-code'}
$JxOut=JxDrain;if($null -eq $JxOut){JfRefuse 'fixture-stdout'}
$JxOsha=JfShaB $JxOut;if($JxOut.Length -ne __OUT_LEN__ -or $JxOsha -cne '__OUT_SHA__'){JfRefuse 'fixture-stdout'}
$JxJ=JxEmpty $JxExitEnd;if($null -eq $JxJ){$Code='ffffffff';JfRefuse 'fixture-job-settle'};if($JxJ.Total -ne 1){$Code='{0:x8}' -f [int]$JxJ.Total;JfRefuse 'fixture-job-settle'}
$JxS.Settled=$true
JfLine ('EXITED CODE=0 BYTES='+$JxOut.Length+' OUT='+$JxOsha+' JOB=empty TOTAL=1')
foreach($h in @($JxS.T,$JxS.P,$JxS.Rd,$JxS.Job)){if(-not (JxClose $h)){$JxS.T=$Z;$JxS.P=$Z;$JxS.Rd=$Z;$JxS.Job=$Z;JfRefuse 'fixture-child-close'}}
$JxS.T=$Z;$JxS.P=$Z;$JxS.Rd=$Z;$JxS.Job=$Z;JxFree
if($JxCh.Count -ne 0){JfRefuse 'fixture-child-close'}
$JxR3=JxRecheckAll
$Ev2=[object[]]::new($Count);for($i=0;$i -lt $Count;$i++){$Ev2[$i]=JfRecord $i $JxR3[$i]}
$Line2='CHECKED SID='+$Sid+' N='+$Count+' EV='+(JfB64Json $Ev2)
JfDeadline
JfLine $Line2
if(-not (JfRelease)){JfRefuse 'release'}
JfLine ('RELEASED N='+$Count)
[GC]::KeepAlive($Watchdog)
exit 0
`;

function render(template: string, values: Readonly<Record<string, string>>): string {
  const used = new Set<string>();
  const out = template.replace(/__([A-Z0-9_]+)__/gu, (match, key: string) => {
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (value === undefined) throw new Error(`unbound placeholder ${match}`);
    used.add(key);
    return value;
  });
  for (const key of Object.keys(values)) if (!used.has(key)) throw new Error(`unused placeholder value ${key}`);
  return out.trim();
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

/**
 * Splice the fixture suffix onto one rendered production source at its single
 * pinned insertion boundary, or throw. The prefix (everything up to and
 * including the HELD emission) is kept byte-for-byte; the replaced tail must
 * be exactly the template's published recheck tail.
 */
export function spliceSuspendedFixtureSource(baseSource: string, suffix: string): string {
  if (occurrences(WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE, TEMPLATE_MARKER) !== 1) throw new Error("template boundary");
  const marker = `\nJfAwait '${WINDOWS_JOINT_LAUNCH_FENCE_EDGE}' $Line\n`;
  if (occurrences(baseSource, marker) !== 1) throw new Error("source boundary");
  const at = baseSource.indexOf(marker);
  const prefix = baseSource.slice(0, at);
  const tail = baseSource.slice(at + marker.length);
  const templateTail = WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE
    .slice(WINDOWS_JOINT_LAUNCH_FENCE_SOURCE_TEMPLATE.indexOf(TEMPLATE_MARKER) + TEMPLATE_MARKER.length).trim();
  if (tail !== templateTail) throw new Error("published tail");
  if (!prefix.endsWith(HELD_EMISSION) || occurrences(prefix, HELD_EMISSION) !== 1) throw new Error("held emission");
  return `${prefix}\n${suffix}`;
}

/* ----------------------------------------------- ConPTY variant (derived) */

/**
 * The supported escapes that neither move the cursor nor change which glyphs printable bytes produce: SGR, cursor
 * visibility, 7-bit OSC strings, keypad mode. An OSC payload is text only (no C0, DEL, or C1: a CAN or SUB cancels the
 * string and U+009C may end it, so the bytes after it could print) and ends with exactly BEL or `ESC \`; any other OSC is
 * not inert, and its ESC stays visible to {@link CONPTY_VT_UNKNOWN}. Charset designation (`ESC ( 0` selects DEC graphics)
 * is NOT inert: it is left in place and makes the transcript unknown, as do the SO/SI shifts and every C1 control.
 */
const CONPTY_VT_INERT = String.raw`\x1b\[[0-9;:]*m|\x1b\[\?25[hl]|\x1b\][^\x00-\x1f\x7f-\x9f]*(?:\x07|\x1b\\)|\x1b[=>]`;
/** Anything left after the one stripping pass that makes the transcript unknown: SO, SI, ESC, every C1 control. */
const CONPTY_VT_UNKNOWN = String.raw`[\x0e\x0f\x1b\x80-\x9f]`;
/** Every other recognised escape may move the cursor or change the screen: it ends the printable run. */
const CONPTY_VT_BREAK = String.raw`\x1b\[[0-?]*[ -/]*[@-~]|\x1b[78DEHMc]`;
/**
 * The one stripping pass over the ORIGINAL transcript: the named inert branch (tried first, so an SGR or cursor
 * visibility never becomes a break) is replaced by nothing, the boundary branch by a line feed. Replacement text is
 * never scanned again, so removing an inert escape can never join bytes into a new escape; a malformed or unsupported
 * sequence matches neither branch and its ESC stays for the unknown check.
 */
const CONPTY_VT_STRIP = `(?<i>${CONPTY_VT_INERT})|(?:${CONPTY_VT_BREAK})`;
/** The evaluator applied to each {@link CONPTY_VT_STRIP} match (PowerShell; inert branch empty, boundary branch LF). */
const CONPTY_VT_EVALUATOR = String.raw`[Text.RegularExpressions.MatchEvaluator]{param($vm)if($vm.Groups['i'].Success){''}else{[string][char]10}}`;

/**
 * Pseudoconsole helpers, inserted before `JxTeardown` so they are defined
 * before the funnel can reach them. `JxPump` reads the console output without
 * blocking (bounded; a DA1 query gets the one fixed reply, never while
 * stopping or closing); `JxPtyDown` closes the pseudoconsole ONCE on a
 * background thread while the main thread keeps pumping, and is `closed` only
 * when the close returned and the output reached EOF inside the window and our
 * pipe ends closed (each checked); an output end with a read still pending is
 * never closed (that could block) but is reported as a failed release.
 * `JxSentinel` reads only a closed, bounded transcript: in ONE pass over the
 * original text ({@link CONPTY_VT_STRIP}) it removes the inert escapes
 * ({@link CONPTY_VT_INERT}) in place and turns every other escape
 * ({@link CONPTY_VT_BREAK}) into a line break so text on either side of a
 * possible cursor move is never joined, and counts the exact sentinel text
 * inside one printable run (`x` when an escape is left over or a garbled or
 * split copy remains; a backspace right after the text voids it).
 */
const CONPTY_HELPERS = String.raw`function JxStream([IntPtr]$h,[bool]$w){$sh=[Microsoft.Win32.SafeHandles.SafeFileHandle]::new($h,$false);if($w){return [IO.FileStream]::new($sh,[IO.FileAccess]::Write,4096,$false)};[IO.FileStream]::new($sh,[IO.FileAccess]::Read,4096,$false)}
function JxPump{$st=$JxS.PtySt;if($null -eq $st -or $st.Eof){return};for($g=0;$g -lt 64;$g++){
if($null -eq $st.Task){$st.Task=$st.Fs.ReadAsync($st.Buf,0,$st.Buf.Length)}
if(-not $st.Task.IsCompleted){break}
$rt=$st.Task;$st.Task=$null
if($rt.Status -ne 'RanToCompletion'){$st.Eof=$true;$st.Failed=$true;break}
$n=$rt.Result;if($n -eq 0){if(-not ($st.Over -or $st.BadUtf8)){try{[void]$st.Dec.GetChars($st.Buf,0,0,$st.Chars,0,$true)}catch{$st.BadUtf8=$true}};$st.Eof=$true;break}
$st.Bytes+=$n;if($st.Bytes -gt __PTY_MAX__){$st.Over=$true;continue}
if($st.BadUtf8){continue};try{$c=$st.Dec.GetChars($st.Buf,0,$n,$st.Chars,0);[void]$st.Text.Append($st.Chars,0,$c)}catch{$st.BadUtf8=$true;continue}
if($JxS.Stopping -or $JxS.Closing -or $null -eq $JxS.PtyIn){continue}
$da=[regex]::Matches($st.Text.ToString(),'\x1b\[0?c').Count
while($JxS.Da -lt $da -and $JxS.Da -lt __PTY_MAX_DA__){$JxS.Da++;try{$JxS.PtyIn.Write($JxDaReply,0,$JxDaReply.Length);$JxS.PtyIn.Flush()}catch{}}}}
function JxExitWait([double]$end){while($true){JxPump;$w=$JX::WaitForSingleObject($JxS.P,0);if($w -eq 0){return $true};if($w -ne 258){return $false};$ms=JxLeft $end;if($ms -le 0){return $false};[void]$JX::WaitForSingleObject($JxS.P,[int][Math]::Min($ms,10))}}
function JxPtyDown{if($JxS.PtyRes -cne ''){return $JxS.PtyRes};if(-not $JxS.PtyMade){$JxS.PtyRes='none';return 'none'}
$JxS.Closing=$true;$st=$JxS.PtySt;$end=[Math]::Min((JfNowMs)+__PTY_CLOSE_MS__,$CutoffMs-1000.0);$ok=$null -ne $st;$joined=$true
try{if($ok){
if($JxS.Pc -ne $Z){$joined=$false;$th=[Threading.Thread]::new($JxClosePcStart);$th.IsBackground=$true;$tc=JfNowMs;$th.Start([object]$JxS.Pc);$JxS.Pc=$Z}
while($true){JxPump;if(-not $joined -and $th.Join(0)){$joined=$true;$JxS.CloseMs=((JfNowMs)-$tc).ToString('0.0',$JxInv)};if($joined -and $st.Eof){break};if((JxLeft $end) -le 0){break};if(-not $st.Eof -and $null -ne $st.Task -and -not $st.Task.IsCompleted){try{[void]$st.Task.Wait([int][Math]::Min((JxLeft $end),10))}catch{}}elseif(-not $joined){[void]$th.Join([int][Math]::Min((JxLeft $end),10))}}}
}catch{$ok=$false}
if(-not $ok -or -not $joined -or -not $st.Eof -or $st.Failed -or (JfNowMs) -ge $end){$ok=$false}
if($null -ne $JxS.PtyIn){try{$JxS.PtyIn.Dispose()}catch{$ok=$false};$JxS.PtyIn=$null}
if($JxS.Qw -ne $Z){if(-not (JxClose $JxS.Qw)){$ok=$false};$JxS.Qw=$Z}
if($null -ne $st -and $st.Eof){try{$st.Fs.Dispose()}catch{$ok=$false};if($JxS.Or -ne $Z -and -not (JxClose $JxS.Or)){$ok=$false}}elseif($JxS.Or -ne $Z){[void]$JxCh.Remove($JxS.Or);$script:CloseFailed=$true;$ok=$false}
$JxS.Or=$Z;if($ok){$JxS.PtyRes='closed'}else{$JxS.PtyRes='failed'};$JxS.PtyRes}
function JxSentinel{if($JxS.PtyRes -ceq 'none'){return '0'};$st=$JxS.PtySt;if($JxS.PtyRes -cne 'closed' -or $null -eq $st -or $st.Over -or $st.BadUtf8){return 'x'}
$vis=[regex]::Replace($st.Text.ToString(),'${CONPTY_VT_STRIP}',${CONPTY_VT_EVALUATOR})
if([regex]::IsMatch($vis,'${CONPTY_VT_UNKNOWN}')){return 'x'}
$all=[regex]::Matches($vis,'prg-wjf-sentinel').Count;$hit=[regex]::Matches($vis,'(?<![0-9A-Za-z-])__SENTINEL_TEXT__(?![0-9A-Za-z\x08])').Count
if($all -ne $hit -or $hit -gt 9){return 'x'};[string]$hit}`;

/**
 * The exact edits that turn the detached suffix into the ConPTY suffix, in
 * order. Each `from` must occur exactly once in the text it is applied to
 * (checked), so every other line of the detached suffix is reused verbatim.
 */
const CONPTY_EDITS: readonly (readonly [string, string])[] = Object.freeze<readonly (readonly [string, string])[]>([
  // State: the pseudoconsole, its two pipes (ours: Qw input write, Or output read; console side: Qr, Ow), and the pump.
  [String.raw`Pid='';Ct=''}`,
    String.raw`Pid='';Ct='';Pc=$Z;Attr=$Z;Qr=$Z;Qw=$Z;Or=$Z;Ow=$Z;PtyMade=$false;PtySt=$null;PtyIn=$null;PtyRes='';Closing=$false;Da=0;CloseMs='';Tc=''}`],
  // One routine deletes an initialized attribute list, exactly once, on every path (after the create attempt, and
  // before any native memory is freed on a refusal); a failed delete is a failed release.
  ["function JxFree{", String.raw`function JxDeleteAttr{if($null -ne $JxS -and $null -ne $JxS.Attr -and $JxS.Attr -ne $Z){$al=$JxS.Attr;$JxS.Attr=$Z;try{$JX::DeleteProcThreadAttributeList($al)}catch{$script:CloseFailed=$true}}}
function JxFree{JxDeleteAttr;`],
  ["function JxTeardown{", `${CONPTY_HELPERS}\nfunction JxTeardown{`],
  // After a known create the job is `empty` only when it also had exactly one member over its lifetime (grant or veto).
  [String.raw`if($JxS.Job -ne $Z){if($null -ne (JxEmpty $end)){$job='empty'}else{$job='unknown';$ok=$false}}`,
    String.raw`if($JxS.Job -ne $Z){$jr=JxEmpty $end;if($null -ne $jr -and (-not $JxS.Created -or $jr.Total -eq 1)){$job='empty'}else{$job='unknown';$ok=$false}}`],
  // Every settlement closes the pseudoconsole after the job is witnessed empty, before any owned handle is closed.
  [String.raw`}catch{$ok=$false;$child='unknown';$job='unknown'}`,
    String.raw`}catch{$ok=$false;$child='unknown';$job='unknown'}
if((JxPtyDown) -ceq 'failed'){$ok=$false}`],
  // A never-resumed child must have printed nothing; the receipt carries the console evidence.
  [String.raw`if(-not $JxTd.Ok -or ($JxS.Maybe -and -not $JxS.Created) -or ($JxS.ResumeAttempted -and -not $JxS.Resumed)){$kind='uncertain'}`,
    String.raw`if(-not $JxTd.Ok -or ($JxS.Maybe -and -not $JxS.Created) -or ($JxS.ResumeAttempted -and -not $JxS.Resumed)){$kind='uncertain'}
$JxSeen=JxSentinel;if(-not $JxS.ResumeAttempted -and $JxSeen -cne '0'){$kind='uncertain'}`],
  [String.raw`' CHECK='+$chk+' RELEASE='+$r+' CODE='+$script:Code)}catch{}`,
    String.raw`' CHECK='+$chk+' RELEASE='+$r+' CODE='+$script:Code+' PTY='+$JxS.PtyRes+' SENTINEL='+$JxSeen)}catch{}`],
  // Pre-create refusals: a pseudoconsole that cannot be proven closed to EOF is never a plain REFUSED.
  [String.raw`if($JxS.Maybe -or $JxS.Created){JxSettle 'refused' $stage}`,
    String.raw`if($JxS.Maybe -or $JxS.Created){JxSettle 'refused' $stage}
if((JxPtyDown) -ceq 'failed'){$JxS.Maybe=$true;JxSettle 'uncertain' $stage}`],
  // Interop: the inbox pseudoconsole pair, a background-thread close thunk, and the one fixed DA1 reply.
  [String.raw`JfDef $JxTB 'ntdll.dll' 'NtQueryInformationThread' $TN @($TI,$TN,$TY,$TN,$TJ)
$JX=$JxTB.CreateType()`,
    String.raw`JfDef $JxTB 'ntdll.dll' 'NtQueryInformationThread' $TN @($TI,$TN,$TY,$TN,$TJ)
JfDef $JxTB 'kernel32.dll' 'CreatePseudoConsole' $TN @($TN,$TI,$TI,$TN,$JxA)
JfDef $JxTB 'kernel32.dll' 'ClosePseudoConsole' $JxV @($TI)
$JX=$JxTB.CreateType()
$JxDm=[Reflection.Emit.DynamicMethod]::new('JxClosePc',[void],[Type[]]@([object]));$JxIl=$JxDm.GetILGenerator();$JxIl.Emit([Reflection.Emit.OpCodes]::Ldarg_0);$JxIl.Emit([Reflection.Emit.OpCodes]::Unbox_Any,[IntPtr]);$JxIl.Emit([Reflection.Emit.OpCodes]::Call,$JX.GetMethod('ClosePseudoConsole'));$JxIl.Emit([Reflection.Emit.OpCodes]::Ret)
$JxClosePcStart=[Threading.ParameterizedThreadStart]$JxDm.CreateDelegate([Threading.ParameterizedThreadStart]);$JxDaReply=[Text.Encoding]::ASCII.GetBytes([string][char]27+'[?1;2c')`],
  // Attribute list: exactly the owned job and the HPCON (no handle list: nothing is inherited).
  ["function JxAttr([IntPtr]$wr){", "function JxAttr([IntPtr]$pc){"],
  // The initialized list is registered at once; every later failure leaves its deletion to `JxDeleteAttr`.
  [String.raw`if(-not $JX::InitializeProcThreadAttributeList($al,2,0,$sz)){return $Z}`,
    String.raw`if(-not $JX::InitializeProcThreadAttributeList($al,2,0,$sz)){return $Z};$JxS.Attr=$al`],
  [String.raw`if(-not $JX::UpdateProcThreadAttribute($al,0,[IntPtr]0x2000D,$jl,[IntPtr]8,$Z,$Z)){$JX::DeleteProcThreadAttributeList($al);return $Z}`,
    String.raw`if(-not $JX::UpdateProcThreadAttribute($al,0,[IntPtr]0x2000D,$jl,[IntPtr]8,$Z,$Z)){return $Z}`],
  [String.raw`$hb=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);$JxMem.Add($hb);[Runtime.InteropServices.Marshal]::WriteIntPtr($hb,0,$wr)
if(-not $JX::UpdateProcThreadAttribute($al,0,[IntPtr]0x20002,$hb,[IntPtr]8,$Z,$Z)){$JX::DeleteProcThreadAttributeList($al);return $Z}`,
    String.raw`if($pc -eq $Z -or -not $JX::UpdateProcThreadAttribute($al,0,[IntPtr]0x20016,$pc,[IntPtr]8,$Z,$Z)){return $Z}`],
  // Pipes, the pseudoconsole (console-side ends closed and checked at once), the attribute list, STARTUPINFOEX with null std handles.
  [String.raw`$JxPr=[IntPtr[]]::new(1);$JxPw=[IntPtr[]]::new(1);if(-not $JX::CreatePipe($JxPr,$JxPw,$Z,65536)){JfRefuse 'fixture-pipe'};$JxCh.Add($JxPr[0]);$JxCh.Add($JxPw[0]);$JxS.Rd=$JxPr[0];$JxS.Wr=$JxPw[0]
if(-not $JX::SetHandleInformation($JxS.Wr,1,1)){JfRefuse 'fixture-pipe'}
$JxAl=JxAttr $JxS.Wr;if($JxAl -eq $Z){JfRefuse 'fixture-attr'}
$JxSi=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($JxSi,0);[BitConverter]::GetBytes([int]0x100).CopyTo($JxSi,60);[BitConverter]::GetBytes($JxS.Wr.ToInt64()).CopyTo($JxSi,88);[BitConverter]::GetBytes($JxAl.ToInt64()).CopyTo($JxSi,104)`,
    String.raw`if([Environment]::OSVersion.Version.Major -lt 10 -or [Environment]::OSVersion.Version.Build -lt 17763){JfRefuse 'fixture-pty'}
$JxPr=[IntPtr[]]::new(1);$JxPw=[IntPtr[]]::new(1);if(-not $JX::CreatePipe($JxPr,$JxPw,$Z,0)){JfRefuse 'fixture-pipe'};$JxCh.Add($JxPr[0]);$JxCh.Add($JxPw[0]);$JxS.Qr=$JxPr[0];$JxS.Qw=$JxPw[0]
$JxPr=[IntPtr[]]::new(1);$JxPw=[IntPtr[]]::new(1);if(-not $JX::CreatePipe($JxPr,$JxPw,$Z,65536)){JfRefuse 'fixture-pipe'};$JxCh.Add($JxPr[0]);$JxCh.Add($JxPw[0]);$JxS.Or=$JxPr[0];$JxS.Ow=$JxPw[0]
$JxS.PtySt=@{Fs=(JxStream $JxS.Or $false);Buf=[byte[]]::new(4096);Chars=[char[]]::new(4100);Text=[Text.StringBuilder]::new();Task=$null;Eof=$false;Failed=$false;Over=$false;BadUtf8=$false;Bytes=0;Dec=[Text.UTF8Encoding]::new($false,$true).GetDecoder()};$JxS.PtyIn=JxStream $JxS.Qw $true
$JxHpc=[IntPtr[]]::new(1);$JxS.PtyMade=$true;$JxHr=$JX::CreatePseudoConsole((__PTY_ROWS__ -shl 16) -bor __PTY_COLS__,$JxS.Qr,$JxS.Ow,0,$JxHpc);if($JxHr -eq 0){$JxS.Pc=$JxHpc[0]}
$JxQc=JxClose $JxS.Qr;$JxS.Qr=$Z;$JxOc=JxClose $JxS.Ow;$JxS.Ow=$Z
if($JxHr -ne 0 -or $JxS.Pc -eq $Z){$Code='{0:x8}' -f $JxHr;JfRefuse 'fixture-pty'};if(-not ($JxQc -and $JxOc)){JfRefuse 'fixture-pty'}
$JxAl=JxAttr $JxS.Pc;if($JxAl -eq $Z){JfRefuse 'fixture-attr'}
$JxSi=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($JxSi,0);[BitConverter]::GetBytes([int]0x100).CopyTo($JxSi,60);[BitConverter]::GetBytes($JxAl.ToInt64()).CopyTo($JxSi,104)`],
  // The create: no inheritance; CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT only.
  [String.raw`$JxMade=$JX::CreateProcessW((JfW $JxImg),(JfW $JxCmd),$Z,$Z,$true,0x0008040C,$JxEnv,$null,$JxSi,$JxPi);$Code=JfErr`,
    String.raw`$JxMade=$JX::CreateProcessW((JfW $JxImg),(JfW $JxCmd),$Z,$Z,$false,0x00080404,$JxEnv,$null,$JxSi,$JxPi);$Code=JfErr;$JxS.Tc=(JfNowMs).ToString('0.000',$JxInv)`],
  // The attribute list is deleted through the one routine after the create attempt.
  ["$JX::DeleteProcThreadAttributeList($JxAl)", "JxDeleteAttr"],
  // No child-side pipe end exists to close after the create.
  ["\n" + String.raw`if(-not (JxClose $JxS.Wr)){JfRefuse 'fixture-pipe'};$JxS.Wr=$Z`, ""],
  [String.raw`$JxClient='CLIENT PID='+$JxS.Pid+' CT='+$JxS.Ct+' SUSPEND=1 JOB=1 TOTAL=1'`,
    String.raw`$JxClient='CLIENT PID='+$JxS.Pid+' CT='+$JxS.Ct+' SUSPEND=1 JOB=1 TOTAL=1 CONSOLE=pty T='+$JxS.Tc`],
  // After the resume: exit on the exact handle while pumping, one-member job, then close the console to EOF, then the sentinel.
  [String.raw`$JxW=$JX::WaitForSingleObject($JxS.P,(JxLeft $JxExitEnd));if($JxW -ne 0){JfRefuse 'fixture-exit-timeout'}
$JxEc=[int[]]::new(1);if(-not $JX::GetExitCodeProcess($JxS.P,$JxEc)){JfRefuse 'fixture-exit-code'};if($JxEc[0] -ne 0){$Code='{0:x8}' -f $JxEc[0];JfRefuse 'fixture-exit-code'}
$JxOut=JxDrain;if($null -eq $JxOut){JfRefuse 'fixture-stdout'}
$JxOsha=JfShaB $JxOut;if($JxOut.Length -ne __OUT_LEN__ -or $JxOsha -cne '__OUT_SHA__'){JfRefuse 'fixture-stdout'}
$JxJ=JxEmpty $JxExitEnd;if($null -eq $JxJ){$Code='ffffffff';JfRefuse 'fixture-job-settle'};if($JxJ.Total -ne 1){$Code='{0:x8}' -f [int]$JxJ.Total;JfRefuse 'fixture-job-settle'}
$JxS.Settled=$true
JfLine ('EXITED CODE=0 BYTES='+$JxOut.Length+' OUT='+$JxOsha+' JOB=empty TOTAL=1')
foreach($h in @($JxS.T,$JxS.P,$JxS.Rd,$JxS.Job)){if(-not (JxClose $h)){$JxS.T=$Z;$JxS.P=$Z;$JxS.Rd=$Z;$JxS.Job=$Z;JfRefuse 'fixture-child-close'}}
$JxS.T=$Z;$JxS.P=$Z;$JxS.Rd=$Z;$JxS.Job=$Z;JxFree`,
    String.raw`if(-not (JxExitWait $JxExitEnd)){JfRefuse 'fixture-exit-timeout'}
$JxEc=[int[]]::new(1);if(-not $JX::GetExitCodeProcess($JxS.P,$JxEc)){JfRefuse 'fixture-exit-code'};if($JxEc[0] -ne 0){$Code='{0:x8}' -f $JxEc[0];JfRefuse 'fixture-exit-code'}
$JxJ=JxEmpty $JxExitEnd;if($null -eq $JxJ){$Code='ffffffff';JfRefuse 'fixture-job-settle'};if($JxJ.Total -ne 1){$Code='{0:x8}' -f [int]$JxJ.Total;JfRefuse 'fixture-job-settle'}
$JxS.Settled=$true
JfLine ('EXITED CODE=0 JOB=empty TOTAL=1 T='+(JfNowMs).ToString('0.000',$JxInv))
if((JxPtyDown) -cne 'closed'){JfRefuse 'fixture-console'}
$JxSeen=JxSentinel;if($JxSeen -cne '1'){JfRefuse 'fixture-sentinel'}
JfLine ('CONSOLE CLOSED=1 EOF=1 BYTES='+$JxS.PtySt.Bytes+' DA='+$JxS.Da+' SENTINEL=1 OUT='+(JfSha '__SENTINEL_TEXT__')+' CLOSEMS='+$JxS.CloseMs+' T='+(JfNowMs).ToString('0.000',$JxInv))
foreach($h in @($JxS.T,$JxS.P,$JxS.Job)){if(-not (JxClose $h)){$JxS.T=$Z;$JxS.P=$Z;$JxS.Job=$Z;JfRefuse 'fixture-child-close'}}
$JxS.T=$Z;$JxS.P=$Z;$JxS.Job=$Z;JxFree`],
]);

let conptySuffixTemplate: string | undefined;

/**
 * The ConPTY fixture suffix template, derived once from
 * `SUSPENDED_FIXTURE_SUFFIX_TEMPLATE` by `CONPTY_EDITS` (each anchor exactly
 * once, or this throws and nothing is rendered). Same syntax rules as the
 * detached suffix (PowerShell 5.1, ASCII, no backticks or dollar-brace).
 */
export function suspendedFixtureConptySuffixTemplate(): string {
  if (conptySuffixTemplate !== undefined) return conptySuffixTemplate;
  let text = SUSPENDED_FIXTURE_SUFFIX_TEMPLATE;
  for (const [from, to] of CONPTY_EDITS) {
    if (occurrences(text, from) !== 1) throw new Error("conpty edit anchor");
    text = text.split(from).join(to);
  }
  if (!/^[\t\n -~]+$/u.test(text) || text.includes("${") || text.includes("`")) throw new Error("conpty template");
  conptySuffixTemplate = text;
  return text;
}

/** The visible sentinel text the synthetic image prints for `--version` (its stdout without the newline). */
function conptySentinelText(artifacts: SuspendedFixtureArtifacts): string {
  const text = artifacts.stdout.toString("ascii");
  if (!/^prg-wjf-sentinel [0-9a-f]{16}\n$/u.test(text)) throw new Error("sentinel");
  return text.slice(0, -1);
}

/** One canonical fixture plan: the planner's own frozen plan plus the sentinel-derived artifacts it pins. */
interface CanonicalSuspendedFixture {
  readonly plan: WindowsJointLaunchFencePlan;
  readonly image: WindowsJointLaunchFencePlanEntry;
  readonly artifacts: SuspendedFixtureArtifacts;
}

/** Brand set: only objects minted by `canonicalizeSuspendedFixture` may reach the private renderer. */
const canonicalFixtures = new WeakSet<object>();

/**
 * Re-run the canonical planner over a spec (never accept a plan object) and
 * bind it to the artifacts derived from the validated sentinel, or throw.
 */
function canonicalizeSuspendedFixture(spec: unknown, sentinel: unknown): CanonicalSuspendedFixture {
  const artifacts = suspendedFixtureArtifacts(sentinel as string);
  const plan = planWindowsJointLaunchFence(spec);
  if (plan === null) throw new Error("plan");
  const images = plan.entries.filter((entry) => entry.role === "image");
  const image = images[0];
  if (images.length !== 1 || image === undefined || image.pin?.size !== String(artifacts.image.length)) throw new Error("image size");
  const canonical: CanonicalSuspendedFixture = Object.freeze({ plan, image, artifacts });
  canonicalFixtures.add(canonical);
  return canonical;
}

export interface SuspendedFixtureLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly startupFrame: Buffer;
  readonly source: string;
  /** The production query-only source this launch was composed from (for pinning). */
  readonly baseSource: string;
}

/**
 * Compose the exact fixture launch from the sealed production launch (pure; no
 * spawn). Only a spec and a sentinel are accepted: the plan is always the
 * canonical planner's own, and every image/stdout pin is derived from the
 * validated sentinel. A plan object, a forged pin, or an image size other than
 * the known synthetic PE's is refused before anything is rendered.
 */
export function composeSuspendedFixtureLaunch(
  powershellPath: string,
  spec: WindowsJointLaunchFenceSpec,
  budgetMs: number,
  nonce: string,
  cutoffMs: number,
  sentinel: string,
): SuspendedFixtureLaunch {
  return composeCanonicalSuspendedFixtureLaunch(powershellPath, canonicalizeSuspendedFixture(spec, sentinel), budgetMs, nonce, cutoffMs);
}

/**
 * The ConPTY variant of `composeSuspendedFixtureLaunch` (pure; no spawn): the
 * same canonical plan, sealed prefix, and pins, with the derived ConPTY
 * suffix. The same refusals apply before anything is rendered.
 */
export function composeSuspendedFixtureConptyLaunch(
  powershellPath: string,
  spec: WindowsJointLaunchFenceSpec,
  budgetMs: number,
  nonce: string,
  cutoffMs: number,
  sentinel: string,
): SuspendedFixtureLaunch {
  return composeCanonicalSuspendedFixtureLaunch(powershellPath, canonicalizeSuspendedFixture(spec, sentinel), budgetMs, nonce, cutoffMs, "conpty");
}

/** The two closed console modes of the one composition. */
type FixtureConsoleMode = "detached" | "conpty";

/** Render from one already-canonicalized plan (module-private; refuses anything this module did not mint). */
function composeCanonicalSuspendedFixtureLaunch(
  powershellPath: string,
  canonical: CanonicalSuspendedFixture,
  budgetMs: number,
  nonce: string,
  cutoffMs: number,
  mode: FixtureConsoleMode = "detached",
): SuspendedFixtureLaunch {
  if (!canonicalFixtures.has(canonical)) throw new Error("plan");
  const { plan, artifacts } = canonical;
  const base = buildWindowsJointLaunchFenceLaunch(powershellPath, plan, budgetMs, nonce, undefined, cutoffMs, false);
  // The sealed startup frame: exact header length and exactly the rendered source bytes.
  const header = (source: string): string => `${WINDOWS_JOINT_LAUNCH_FENCE_BOOT_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  const expectedFrame = Buffer.concat([Buffer.from(header(base.source), "ascii"), Buffer.from(base.source, "ascii")]);
  if (!base.startupFrame.equals(expectedFrame)) throw new Error("startup frame");
  if (base.args.length !== 5 || base.args[3] !== "-EncodedCommand") throw new Error("bootstrap args");
  const bootstrap = Buffer.from(base.args[4]!, "base64").toString("utf16le");
  if (Buffer.from(bootstrap, "utf16le").toString("base64") !== base.args[4]) throw new Error("bootstrap encoding");
  const lengthPin = (length: number): string => `if($BootLen -ne ${length}){JfBootFail 55}`;
  const shaPin = (sha: string): string => `-cne '${sha}'){JfBootFail 57}`;
  const baseSha = createHash("sha256").update(base.source, "ascii").digest("hex");
  if (occurrences(bootstrap, lengthPin(base.source.length)) !== 1 || occurrences(bootstrap, shaPin(baseSha)) !== 1) throw new Error("bootstrap pins");
  if (!bootstrap.endsWith("\n. $JfBlock")) throw new Error("bootstrap shape");

  const suffix = mode === "conpty"
    ? render(suspendedFixtureConptySuffixTemplate(), {
      CLEANUP_MS: String(SUSPENDED_FIXTURE_CLEANUP_MS),
      TERM_CODE: String(SUSPENDED_FIXTURE_TERM_CODE),
      IMG_LEN: String(artifacts.image.length),
      IMG_SHA: artifacts.imageSha256,
      CREATE_EDGE: SUSPENDED_FIXTURE_CONPTY_CREATE_EDGE,
      RESUME_EDGE: SUSPENDED_FIXTURE_CONPTY_RESUME_EDGE,
      SENTINEL_TEXT: conptySentinelText(artifacts),
      PTY_ROWS: String(SUSPENDED_FIXTURE_CONPTY_ROWS),
      PTY_COLS: String(SUSPENDED_FIXTURE_CONPTY_COLS),
      PTY_MAX: String(SUSPENDED_FIXTURE_CONPTY_MAX_BYTES),
      PTY_MAX_DA: String(SUSPENDED_FIXTURE_CONPTY_MAX_DA),
      PTY_CLOSE_MS: String(SUSPENDED_FIXTURE_CONPTY_CLOSE_MS),
    })
    : render(SUSPENDED_FIXTURE_SUFFIX_TEMPLATE, {
      CLEANUP_MS: String(SUSPENDED_FIXTURE_CLEANUP_MS),
      TERM_CODE: String(SUSPENDED_FIXTURE_TERM_CODE),
      IMG_LEN: String(artifacts.image.length),
      IMG_SHA: artifacts.imageSha256,
      OUT_LEN: String(artifacts.stdout.length),
      OUT_SHA: artifacts.stdoutSha256,
      CREATE_EDGE: SUSPENDED_FIXTURE_CREATE_EDGE,
      RESUME_EDGE: SUSPENDED_FIXTURE_RESUME_EDGE,
    });
  const source = spliceSuspendedFixtureSource(base.source, suffix);
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("fixture source malformed");
  const sourceSha = createHash("sha256").update(source, "ascii").digest("hex");
  const composed = bootstrap
    .split(lengthPin(base.source.length)).join(lengthPin(source.length))
    .split(shaPin(baseSha)).join(shaPin(sourceSha));
  const args = [...base.args.slice(0, 4), Buffer.from(composed, "utf16le").toString("base64")];
  if (`"${powershellPath}" `.length + args.join(" ").length > MAX_COMMAND_LINE) throw new Error("command line too long");
  return Object.freeze({
    file: base.file,
    args: Object.freeze(args),
    cwd: base.cwd,
    startupFrame: Buffer.concat([Buffer.from(header(source), "ascii"), Buffer.from(source, "ascii")]),
    source,
    baseSource: base.source,
  });
}

/** One vote line bound to an edge, the nonce, and one exact record body. */
export function suspendedFixtureVote(verb: "AUTH" | "VETO", edge: string, nonce: string, body: string): string {
  const domain = verb === "VETO" ? "VETO" : edge;
  return `${verb} ${edge} ${createHash("sha256").update(`${domain}\n${nonce}\n${body}`, "ascii").digest("hex")}`;
}

/* ------------------------------------------------------------------ runner */

export interface SuspendedFixtureClient {
  readonly pid: string;
  readonly creation: string;
}

export interface SuspendedFixtureView {
  readonly objects: readonly WindowsJointLaunchFenceHeldObject[];
  readonly client: SuspendedFixtureClient;
}

export interface SuspendedFixtureOptions {
  readonly deadlineMs: number;
  /** Selects the owned synthetic image (`suspendedFixtureArtifacts`); nothing else is caller-chosen. */
  readonly sentinel: string;
  /**
   * ONE synchronous owner decision after the suspended child is admitted: exactly `true`, returned before the resume
   * cutoff, resumes; anything else vetoes. Must return a synchronous boolean: a promise is a veto, and only a promise
   * whose rejection can be observed without running owner code is guarded against an unhandled rejection.
   */
  readonly decide: (view: SuspendedFixtureView) => boolean;
}

export interface SuspendedFixtureProbe {
  readonly spawn?: WindowsJointLaunchFenceSpawn;
  /** Accepted only together with `spawn` (a fake child). */
  readonly helperHost?: WindowsJointLaunchFenceHelperHost;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
}

export type SuspendedFixtureNotCreatedReason = "unsupported-platform" | "invalid-request" | "unprovable" | "helper-refused" | "deadline";

export type SuspendedFixtureResult =
  | {
    readonly status: "exited";
    readonly helper: "closed";
    readonly client: SuspendedFixtureClient;
    readonly exitCode: 0;
    readonly stdoutSha256: string;
    readonly objects: readonly WindowsJointLaunchFenceHeldObject[];
  }
  | { readonly status: "vetoed"; readonly helper: "closed"; readonly client: SuspendedFixtureClient }
  | {
    readonly status: "refused-settled";
    readonly helper: "closed";
    readonly stage: string;
    readonly resumed: boolean;
    readonly child: "terminated" | "exited";
    readonly helperRelease: "ok" | "failed";
    /** Diagnostic only: the helper's last error, exit code, or job total for the refusing stage. */
    readonly kernelCode: string;
  }
  | {
    /** Only before the CREATE vote, or from one closed exact pre-create refusal. */
    readonly status: "not-created";
    readonly reason: SuspendedFixtureNotCreatedReason;
    readonly helper: "not-started" | "closed" | "unconfirmed";
    readonly helperStage?: string;
    readonly helperRelease?: "ok" | "failed";
  }
  | { readonly status: "uncertain"; readonly why: string; readonly helper: "closed" | "unconfirmed" };

/** The ConPTY positive's console evidence (diagnostic beyond the closed record checks). */
export interface SuspendedFixtureConptyConsole {
  /** Console output bytes read through EOF (bounded). */
  readonly bytes: number;
  /** Fixed DA1 replies the helper wrote (0..4). */
  readonly daAnswered: number;
  /** Background `ClosePseudoConsole` call duration. */
  readonly closeMs: number;
}

/**
 * Per-edge timings of one ConPTY run (diagnostic only, milliseconds, the
 * shared QPC clock). `heldMs` is the loaded PowerShell plus the sealed held
 * prefix, reported separately from the fixture edges.
 */
export interface SuspendedFixtureConptyTimings {
  /** Entry to the HELD record (PowerShell load, bootstrap, every root-first open and check). */
  readonly heldMs: number;
  /** CREATE vote written to the helper's create stamp (job, pipes, pseudoconsole, full recheck, suspended create). */
  readonly createMs: number;
  /** CLIENT received to the decision vote written (admission record to sealed owner decision). */
  readonly decideMs: number;
  /** Grant only: decision vote written to the RESUMED stamp (recheck, re-admission, the single resume). */
  readonly resumeMs?: number;
  /** Grant only: RESUMED to EXITED stamps (synthetic run, exact exit, one-member job empty). */
  readonly exitMs?: number;
  /** Grant only: EXITED to CONSOLE stamps (bounded close with concurrent drain to EOF, VT strip). */
  readonly consoleMs?: number;
  /** Grant only: the `ClosePseudoConsole` call itself. */
  readonly closeMs?: number;
  /** Last fixture stamp (CONSOLE, or the decision vote for a veto) to the helper's close (recheck, release, exit). */
  readonly settleMs: number;
  readonly totalMs: number;
}

export type SuspendedFixtureConptyResult =
  | {
    readonly status: "exited";
    readonly helper: "closed";
    readonly client: SuspendedFixtureClient;
    readonly exitCode: 0;
    /** SHA-256 of the exact visible sentinel text proven exactly once in the stripped console transcript. */
    readonly sentinelSha256: string;
    readonly console: SuspendedFixtureConptyConsole;
    readonly objects: readonly WindowsJointLaunchFenceHeldObject[];
    readonly timings: SuspendedFixtureConptyTimings;
  }
  | { readonly status: "vetoed"; readonly helper: "closed"; readonly client: SuspendedFixtureClient; readonly timings: SuspendedFixtureConptyTimings }
  | Exclude<SuspendedFixtureResult, { readonly status: "exited" } | { readonly status: "vetoed" }>;

const SPAWN_OPTIONS = Object.freeze({ windowsHide: true as const, detached: false as const, shell: false as const });
const RECORD_LINE = /^PRG-WJF1 ([0-9a-f]{32}) ([ -~]*)$/u;
const BASE64 = "[A-Za-z0-9+/]*={0,2}";
const SID = "S-1-[0-9]+(?:-[0-9]+){1,15}";
const HELD_RECORD = new RegExp(`^HELD SID=(${SID}) N=([1-9][0-9]{0,2}) EV=(${BASE64})$`, "u");
const CHECKED_RECORD = new RegExp(`^CHECKED SID=(${SID}) N=([1-9][0-9]{0,2}) EV=(${BASE64})$`, "u");
const RELEASED_RECORD = /^RELEASED N=([1-9][0-9]{0,2})$/u;
const REFUSED_RECORD = /^REFUSED ([a-z][a-z-]{0,47}) RELEASE=(ok|failed) CODE=([0-9a-f]{8})$/u;
const CLIENT_RECORD = /^CLIENT PID=([1-9][0-9]{0,9}) CT=([1-9][0-9]{0,19}) SUSPEND=1 JOB=1 TOTAL=1$/u;
const RESUMED_RECORD = /^RESUMED PID=([1-9][0-9]{0,9}) CT=([1-9][0-9]{0,19}) PREV=1 COUNT=1 T=([0-9]{1,15}\.[0-9]{3})$/u;
const EXITED_RECORD = /^EXITED CODE=0 BYTES=([0-9]{1,5}) OUT=([0-9a-f]{64}) JOB=empty TOTAL=1$/u;
const SETTLED_RECORD = /^SETTLED (vetoed|refused|uncertain) ([a-z][a-z-]{0,47}) RESUMED=([01]) COUNT=([0-9]) CHILD=(terminated|exited|unknown|none) JOB=(empty|unknown|none) CHECK=(ok|failed|skipped) RELEASE=(ok|failed) CODE=([0-9a-f]{8})$/u;
/* ConPTY records (the same HELD/RESUMED/CHECKED/RELEASED/REFUSED records are shared). */
const STAMP = "([0-9]{1,15}\\.[0-9]{3})";
const CONPTY_CLIENT_RECORD = new RegExp(`^CLIENT PID=([1-9][0-9]{0,9}) CT=([1-9][0-9]{0,19}) SUSPEND=1 JOB=1 TOTAL=1 CONSOLE=pty T=${STAMP}$`, "u");
const CONPTY_EXITED_RECORD = new RegExp(`^EXITED CODE=0 JOB=empty TOTAL=1 T=${STAMP}$`, "u");
const CONPTY_CONSOLE_RECORD = new RegExp(
  `^CONSOLE CLOSED=1 EOF=1 BYTES=([1-9][0-9]{0,4}) DA=([0-${SUSPENDED_FIXTURE_CONPTY_MAX_DA}]) SENTINEL=1 OUT=([0-9a-f]{64}) CLOSEMS=([0-9]{1,6}\\.[0-9]) T=${STAMP}$`, "u",
);
const CONPTY_SETTLED_RECORD = /^SETTLED (vetoed|refused|uncertain) ([a-z][a-z-]{0,47}) RESUMED=([01]) COUNT=([0-9]) CHILD=(terminated|exited|unknown|none) JOB=(empty|unknown|none) CHECK=(ok|failed|skipped) RELEASE=(ok|failed) CODE=([0-9a-f]{8}) PTY=(closed|failed|none) SENTINEL=([0-9x])$/u;
/** A helper stamp is formatted to the microsecond; this absorbs only that rounding. */
const STAMP_TOLERANCE_MS = 1;

/** What differs between the two console modes on the Node side (everything else is one code path). */
interface FixtureProfile {
  readonly mode: FixtureConsoleMode;
  readonly createEdge: string;
  readonly resumeEdge: string;
  readonly known: readonly string[];
  readonly preCreateAfterVote: readonly string[];
  readonly createdBeforeClient: readonly string[];
  readonly resumedBeforeExit: readonly string[];
  readonly settled: RegExp;
}

const DETACHED_PROFILE: FixtureProfile = Object.freeze({
  mode: "detached",
  createEdge: SUSPENDED_FIXTURE_CREATE_EDGE,
  resumeEdge: SUSPENDED_FIXTURE_RESUME_EDGE,
  known: KNOWN_STAGES,
  preCreateAfterVote: STAGES_PRE_CREATE_AFTER_VOTE,
  createdBeforeClient: STAGES_CREATED_BEFORE_CLIENT,
  resumedBeforeExit: STAGES_RESUMED_BEFORE_EXIT,
  settled: SETTLED_RECORD,
});

const CONPTY_PROFILE: FixtureProfile = Object.freeze({
  mode: "conpty",
  createEdge: SUSPENDED_FIXTURE_CONPTY_CREATE_EDGE,
  resumeEdge: SUSPENDED_FIXTURE_CONPTY_RESUME_EDGE,
  known: CONPTY_KNOWN_STAGES,
  preCreateAfterVote: CONPTY_STAGES_PRE_CREATE_AFTER_VOTE,
  createdBeforeClient: CONPTY_STAGES_CREATED_BEFORE_CLIENT,
  resumedBeforeExit: CONPTY_STAGES_RESUMED_BEFORE_EXIT,
  settled: CONPTY_SETTLED_RECORD,
});

function decodeJson(base64: string): unknown {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) return undefined;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

function plainRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) return null;
    if (Object.getPrototypeOf(value) !== Object.prototype) return null;
    if (Reflect.ownKeys(value).length !== keys.length) return null;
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

function resolveHost(probe: SuspendedFixtureProbe): WindowsJointLaunchFenceHelperHost | null {
  if (probe.helperHost !== undefined) {
    const host = plainRecord(probe.helperHost, ["powershellPath", "helperEnvironment", "dev", "ino"]);
    if (host === null || typeof host.dev !== "string" || typeof host.ino !== "string") return null;
    const env = host.helperEnvironment;
    if (typeof env !== "object" || env === null || !Object.values(env).every((entry) => typeof entry === "string")) return null;
    try {
      return { powershellPath: validatePowerShellPath(host.powershellPath), helperEnvironment: { ...(env as Record<string, string>) }, dev: host.dev, ino: host.ino };
    } catch {
      return null;
    }
  }
  const powershellPath = resolveWindowsClaudePowerShell();
  const helperEnvironment = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
  if (powershellPath === undefined || helperEnvironment === undefined) return null;
  try {
    const stats = statSync(powershellPath, { bigint: true });
    return stats.isFile() ? { powershellPath, helperEnvironment, dev: String(stats.dev), ino: String(stats.ino) } : null;
  } catch {
    return null;
  }
}

const productionSpawn: WindowsJointLaunchFenceSpawn = (file, args, spawnOptions) => nodeSpawn(file, [...args], spawnOptions);

const hrtimeMs = (): number => Number(process.hrtime.bigint()) / 1e6;

/* Intrinsics captured at load: a genuine Promise's rejection is observed only through these. */
const INTRINSIC_PROMISE = Promise;
const INTRINSIC_PROMISE_THEN = Promise.prototype.then;
const INTRINSIC_SPECIES_GETTER = Object.getOwnPropertyDescriptor(Promise, Symbol.species)?.get;
const MAX_PROTOTYPE_DEPTH = 64;
/** Returns `undefined`: neither the owner's fulfillment value nor its rejection reason is forwarded or adopted. */
const discardOwnerOutcome = (): void => { /* the owner's outcome is a veto; never adopted */ };

/** How the owner's non-`true` decision value was handled. Every outcome is a veto. */
export type SuspendedFixtureRejectionObservation = "not-promise" | "observed" | "unobservable";

/**
 * The descriptor an ordinary `[[Get]]` of `key` would hit along `object`'s
 * prototype chain, found without invoking anything: `undefined` when the key
 * is absent on the whole chain, `false` when that cannot be verified without
 * running code (a proxy on the chain, or an over-deep chain).
 */
function descriptorWithoutCode(object: object, key: PropertyKey): PropertyDescriptor | undefined | false {
  let current: object | null = object;
  for (let depth = 0; current !== null && depth < MAX_PROTOTYPE_DEPTH; depth += 1) {
    if (utilTypes.isProxy(current)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor !== undefined) return descriptor;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return current === null ? undefined : false;
}

/**
 * Prove, from descriptors alone, that the intrinsic `then`'s
 * SpeciesConstructor step resolves to the default or the intrinsic Promise
 * (no getter, proxy trap, or user constructor can run): `constructor`
 * resolves to `undefined`, or to an object whose `Symbol.species` resolves to
 * `undefined`/`null`/the intrinsic Promise, or is the intrinsic Promise with
 * its intrinsic species getter (which returns the intrinsic Promise itself).
 */
function speciesWithoutCode(promise: object): boolean {
  const descriptor = descriptorWithoutCode(promise, "constructor");
  if (descriptor === false) return false;
  if (descriptor === undefined) return true;
  if (!Object.hasOwn(descriptor, "value")) return descriptor.get === undefined;
  const constructor: unknown = descriptor.value;
  if (constructor === undefined) return true;
  if (typeof constructor !== "function" && (typeof constructor !== "object" || constructor === null)) return false;
  const species = descriptorWithoutCode(constructor as object, Symbol.species);
  if (species === false) return false;
  if (species === undefined) return true;
  if (Object.hasOwn(species, "value")) return species.value === undefined || species.value === null || species.value === INTRINSIC_PROMISE;
  return species.get === undefined
    || (constructor === INTRINSIC_PROMISE && INTRINSIC_SPECIES_GETTER !== undefined && species.get === INTRINSIC_SPECIES_GETTER);
}

/**
 * If `value` is a genuine Promise (internal-slot brand check; proxies and
 * thenables are not), attach one intrinsic rejection handler wherever that
 * can be done safely. The result is never awaited or adopted and no user
 * `then`, `constructor`, or species code is ever run.
 *
 * - When the descriptors already establish a code-free species (default or
 *   intrinsic Promise, via the actual `constructor` and `Symbol.species`
 *   resolution), the intrinsic `then` is applied without any mutation — this
 *   covers frozen and non-configurable (immutable) promises, including a
 *   read-only foreign `constructor` record with no species or a data species
 *   of the intrinsic Promise.
 * - Otherwise, if an own `constructor` can be added (extensible promise) or
 *   its value changed (configurable, or a non-configurable writable data
 *   property), it is pinned to `undefined` for the call — selecting the
 *   default Promise species without reading `Symbol.species` — and the exact
 *   original descriptor is restored (or the temporary property removed).
 * - Otherwise a safe species cannot be established and the promise's
 *   `constructor` cannot be pinned (attaching a handler would require running
 *   owner code). This is an explicit contract limitation, reported as `"unobservable"`: the
 *   decision is still a veto, but such a promise's rejection is NOT observed
 *   and remains the owner's to handle. `decide` is required to return a
 *   synchronous boolean.
 *
 * Both outcomes are discarded by handlers that return `undefined`, so the
 * owner's fulfillment value is never forwarded to the derived promise (which
 * would otherwise look up a `then` on it) and its rejection is never re-raised.
 */
export function observeGenuinePromiseRejection(value: unknown): SuspendedFixtureRejectionObservation {
  try {
    if (!utilTypes.isPromise(value) || utilTypes.isProxy(value)) return "not-promise";
    const promise = value as Promise<unknown>;
    if (speciesWithoutCode(promise)) {
      Reflect.apply(INTRINSIC_PROMISE_THEN, promise, [discardOwnerOutcome, discardOwnerOutcome]);
      return "observed";
    }
    const own = Object.getOwnPropertyDescriptor(promise, "constructor");
    if (own !== undefined && own.configurable !== true && own.writable !== true) return "unobservable";
    const pin: PropertyDescriptor = own === undefined
      ? { value: undefined, writable: true, enumerable: false, configurable: true }
      : { value: undefined };
    if (!Reflect.defineProperty(promise, "constructor", pin)) return "unobservable";
    try {
      Reflect.apply(INTRINSIC_PROMISE_THEN, promise, [discardOwnerOutcome, discardOwnerOutcome]);
    } finally {
      if (own === undefined) Reflect.deleteProperty(promise, "constructor");
      else Reflect.defineProperty(promise, "constructor", own);
    }
    return "observed";
  } catch {
    return "unobservable";
  }
}

/**
 * Run the fixture once. Never throws, never retries or replays a vote, and
 * resolves no later than the deadline fixed at entry. After the CREATE vote
 * is written, only one closed exact result is ever reported as anything but
 * `uncertain`.
 */
export function runSuspendedFixture(
  spec: WindowsJointLaunchFenceSpec,
  options: SuspendedFixtureOptions,
  probe: SuspendedFixtureProbe = {},
): Promise<SuspendedFixtureResult> {
  return runFixture(DETACHED_PROFILE, spec, options, probe) as Promise<SuspendedFixtureResult>;
}

/**
 * Run the inbox-ConPTY variant once (directed feasibility only). The same
 * contract as `runSuspendedFixture` — never throws, never retries or replays a
 * vote, resolves no later than the deadline fixed at entry, and after the
 * CREATE vote only one closed exact result is anything but `uncertain` — with
 * the console evidence added: `exited` requires the exact `CONSOLE` record
 * (pseudoconsole closed, EOF, sentinel exactly once) before the final recheck,
 * and every settled receipt requires `PTY=closed` (a veto also `SENTINEL=0`).
 */
export function runSuspendedFixtureConpty(
  spec: WindowsJointLaunchFenceSpec,
  options: SuspendedFixtureOptions,
  probe: SuspendedFixtureProbe = {},
): Promise<SuspendedFixtureConptyResult> {
  return runFixture(CONPTY_PROFILE, spec, options, probe) as Promise<SuspendedFixtureConptyResult>;
}

function runFixture(
  profile: FixtureProfile,
  spec: WindowsJointLaunchFenceSpec,
  options: SuspendedFixtureOptions,
  probe: SuspendedFixtureProbe,
): Promise<SuspendedFixtureResult | SuspendedFixtureConptyResult> {
  const pty = profile.mode === "conpty";
  const now = probe.now ?? (() => performance.now());
  const startedAt = now();
  const startedQpc = hrtimeMs();
  const early = (reason: SuspendedFixtureNotCreatedReason): Promise<SuspendedFixtureResult> =>
    Promise.resolve(Object.freeze({ status: "not-created", reason, helper: "not-started" }));
  if ((probe.platform ?? process.platform) !== "win32") return early("unsupported-platform");
  if (probe.helperHost !== undefined && probe.spawn === undefined) return early("invalid-request");
  const opts = plainRecord(options, ["deadlineMs", "sentinel", "decide"]);
  if (opts === null) return early("invalid-request");
  const deadlineMs = opts.deadlineMs;
  if (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs)
    || deadlineMs < SUSPENDED_FIXTURE_MIN_DEADLINE_MS || deadlineMs > SUSPENDED_FIXTURE_MAX_DEADLINE_MS) {
    return early("invalid-request");
  }
  const decide = opts.decide;
  const sentinel = opts.sentinel;
  if (typeof decide !== "function" || typeof sentinel !== "string") return early("invalid-request");
  let canonical: CanonicalSuspendedFixture;
  let launch: SuspendedFixtureLaunch;
  let env: Record<string, string>;
  const deadlineAt = startedAt + deadlineMs;
  const killAt = deadlineAt - KILL_RESERVE_MS;
  const resumeEndNode = killAt - SUSPENDED_FIXTURE_CLEANUP_MS;
  let resumeEndQpc: number;
  let sentinelSha = "";
  let sentinelBytes = 0;
  const nonce = randomBytes(16).toString("hex");
  try {
    // One canonical plan (re-planned from the spec, image pinned to the known synthetic PE) for the sealed source AND every receipt.
    canonical = canonicalizeSuspendedFixture(spec, sentinel);
    const image = canonical.image;
    const host = resolveHost(probe);
    if (host === null) return early("invalid-request");
    if (image.path.toLowerCase() === host.powershellPath.toLowerCase() || (image.pin?.dev === host.dev && image.pin?.ino === host.ino)) {
      return early("invalid-request");
    }
    env = { ...host.helperEnvironment };
    const budgetMs = Math.floor(killAt - now());
    if (budgetMs <= SUSPENDED_FIXTURE_CLEANUP_MS) return early("deadline");
    const cutoffMs = hrtimeMs() + (killAt - now());
    resumeEndQpc = cutoffMs - SUSPENDED_FIXTURE_CLEANUP_MS;
    launch = composeCanonicalSuspendedFixtureLaunch(host.powershellPath, canonical, budgetMs, nonce, cutoffMs, profile.mode);
    if (pty) {
      const text = conptySentinelText(canonical.artifacts);
      sentinelSha = sha256(text);
      sentinelBytes = Buffer.byteLength(text, "ascii");
    }
  } catch {
    return early("invalid-request");
  }
  const { plan, artifacts } = canonical;

  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess | undefined;
    let closed = false;
    let spawned = false;
    let stdoutFailed = false;
    let pending = "";
    let stdoutBytes = 0;
    let expected: "HELD" | "CLIENT" | "RESUMED" | "EXITED" | "CONSOLE" | "CHECKED" | "RELEASED" | "DONE" = "HELD";
    /** Set immediately BEFORE the CREATE vote is written: from then on a create may have happened. */
    let createSent = false;
    let decision: "grant" | "veto" | undefined;
    let broken: string | undefined;
    let heldBody = "";
    let heldEv = "";
    let sid = "";
    let held: readonly WindowsJointLaunchFenceHeldObject[] | undefined;
    let client: SuspendedFixtureClient | undefined;
    let resumedSeen = false;
    let exitedSeen = false;
    let checkedSeen = false;
    let releasedSeen = false;
    let refusedRec: { stage: string; release: "ok" | "failed"; kernelCode: string } | undefined;
    let settledRec: RegExpExecArray | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    /* ConPTY only: the console record, and the QPC stamps used for ordering checks and per-edge timings. */
    let consoleSeen = false;
    let consoleEvidence: SuspendedFixtureConptyConsole | undefined;
    let heldQpc = 0;
    let voteQpc = 0;
    let clientQpc = 0;
    let decisionQpc = 0;
    let clientT = 0;
    let resumedT = 0;
    let exitedT = 0;
    let consoleT = 0;
    const tenth = (ms: number): number => Math.round(ms * 10) / 10;
    const timings = (closedQpc: number): SuspendedFixtureConptyTimings => Object.freeze({
      heldMs: tenth(heldQpc - startedQpc),
      createMs: tenth(clientT - voteQpc),
      decideMs: tenth(decisionQpc - clientQpc),
      ...(consoleSeen && consoleEvidence !== undefined ? {
        resumeMs: tenth(resumedT - decisionQpc),
        exitMs: tenth(exitedT - resumedT),
        consoleMs: tenth(consoleT - exitedT),
        closeMs: consoleEvidence.closeMs,
      } : {}),
      settleMs: tenth(closedQpc - (consoleSeen ? consoleT : decisionQpc)),
      totalMs: tenth(closedQpc - startedQpc),
    });

    const finish = (result: SuspendedFixtureResult | SuspendedFixtureConptyResult): void => {
      if (settled) return;
      settled = true;
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      resolve(Object.freeze(result));
    };
    const kill = (): void => {
      try { child?.kill(); } catch { /* close or the deadline settles */ }
    };
    const endStdin = (): void => {
      try { child?.stdin?.end(); } catch { /* the helper refuses on EOF or timeout */ }
    };
    /** A wrong, duplicated, late, or unknown record: nothing after it is trusted; stdin is sealed so the helper settles itself. */
    const breakWith = (why: string): void => {
      if (broken === undefined) broken = why;
      expected = "DONE";
      endStdin();
    };
    const uncertain = (why: string, helper: "closed" | "unconfirmed"): SuspendedFixtureResult => ({ status: "uncertain", why, helper });

    deadlineTimer = setTimeout(() => {
      const owned = child;
      if (owned !== undefined) {
        try { owned.kill(); } catch { /* already gone */ }
        for (const stream of [owned.stdin, owned.stdout, owned.stderr]) {
          try { stream?.destroy(); } catch { /* nothing more to release */ }
        }
        try { owned.unref(); } catch { /* nothing more to release */ }
      }
      finish(createSent
        ? uncertain("deadline", "unconfirmed")
        : { status: "not-created", reason: "deadline", helper: owned === undefined ? "not-started" : "unconfirmed" });
    }, Math.max(0, deadlineAt - now()));

    try {
      child = (probe.spawn ?? productionSpawn)(launch.file, launch.args, {
        ...SPAWN_OPTIONS,
        stdio: ["pipe", "pipe", "pipe"],
        cwd: launch.cwd,
        env: { ...env },
      } as SpawnOptions);
    } catch {
      child = undefined;
    }
    if (child === undefined || child === null || typeof child !== "object") {
      child = undefined;
      finish({ status: "not-created", reason: "unprovable", helper: "not-started" });
      return;
    }
    const owned: ChildProcess = child;
    const { stdin, stdout, stderr } = owned;
    if (stdin == null || stdout == null || stderr == null) {
      kill();
      finish({ status: "not-created", reason: "unprovable", helper: "unconfirmed" });
      return;
    }
    killTimer = setTimeout(kill, Math.max(0, killAt - now()));

    const onRecord = (text: string): void => {
      const record = RECORD_LINE.exec(text);
      if (record === null || record[1] !== nonce) return breakWith("record-line");
      const body = record[2]!;
      if (refusedRec !== undefined || settledRec !== undefined || releasedSeen) return breakWith("after-closing-record");
      const refusal = REFUSED_RECORD.exec(body);
      if (refusal !== null) {
        // Before the vote nothing can be created; after it, only stages the helper reaches before any child exists.
        const phaseStages = createSent ? profile.preCreateAfterVote : profile.known;
        if (client !== undefined || !phaseStages.includes(refusal[1]!)) return breakWith("refused-phase");
        refusedRec = { stage: refusal[1]!, release: refusal[2] as "ok" | "failed", kernelCode: refusal[3]! };
        expected = "DONE";
        return;
      }
      const settle = profile.settled.exec(body);
      if (settle !== null) {
        if (!createSent || !profile.known.includes(settle[2]!)) return breakWith("settled-record");
        settledRec = settle;
        expected = "DONE";
        return;
      }
      switch (expected) {
        case "HELD": {
          if (pending.length !== 0) return breakWith("held-buffered");
          const match = HELD_RECORD.exec(body);
          if (match === null || Number(match[2]) !== plan.entries.length) return breakWith("held-record");
          const objects = classifyWindowsJointLaunchFenceHeld(decodeJson(match[3]!), match[1]!.toUpperCase(), plan);
          if (objects === null) return breakWith("held-classification");
          const image = objects.find((object) => object.role === "image");
          if (image === undefined || image.size !== String(artifacts.image.length) || image.sha256 !== artifacts.imageSha256) {
            return breakWith("held-image-digest");
          }
          if (!(now() < resumeEndNode)) return breakWith("held-late");
          sid = match[1]!;
          heldBody = body;
          heldEv = match[3]!;
          held = Object.freeze([...objects]);
          expected = "CLIENT";
          heldQpc = hrtimeMs();
          voteQpc = heldQpc;
          createSent = true;
          try { stdin.write(`${suspendedFixtureVote("AUTH", profile.createEdge, nonce, heldBody)}\n`); } catch { /* the helper refuses on EOF or timeout */ }
          return;
        }
        case "CLIENT": {
          if (pending.length !== 0) return breakWith("client-buffered");
          clientQpc = hrtimeMs();
          const match = (pty ? CONPTY_CLIENT_RECORD : CLIENT_RECORD).exec(body);
          if (match === null) return breakWith("client-record");
          if (pty) {
            // The create stamp follows the CREATE vote that caused it and precedes this receipt.
            clientT = Number(match[3]);
            if (!(clientT >= voteQpc - STAMP_TOLERANCE_MS && clientT <= clientQpc + STAMP_TOLERANCE_MS)) return breakWith("client-time");
          }
          client = Object.freeze({ pid: match[1]!, creation: match[2]! });
          expected = "DONE";
          let answer: unknown = false;
          if (now() < resumeEndNode) {
            try {
              answer = decide(Object.freeze({ objects: held!, client }));
            } catch {
              answer = false;
            }
          }
          // Sealed once: only a direct literal `true` returned before the resume cutoff grants (the cutoff is rechecked
          // here, after the synchronous call). A genuine Promise is a veto whose rejection is observed where that needs
          // no owner code, never adopted; an "unobservable" promise is still a veto (documented contract limitation).
          if (answer !== true) observeGenuinePromiseRejection(answer);
          decision = answer === true && now() < resumeEndNode ? "grant" : "veto";
          // A veto is accepted only with the helper's final held recheck (CHECKED) before its SETTLED record.
          expected = decision === "grant" ? "RESUMED" : "CHECKED";
          decisionQpc = hrtimeMs();
          try {
            stdin.write(`${suspendedFixtureVote(decision === "grant" ? "AUTH" : "VETO", profile.resumeEdge, nonce, body)}\n`);
            stdin.end();
          } catch { /* the helper refuses on EOF or timeout */ }
          return;
        }
        case "RESUMED": {
          const receivedQpc = hrtimeMs();
          const match = RESUMED_RECORD.exec(body);
          if (match === null || match[1] !== client!.pid || match[2] !== client!.creation) return breakWith("resumed-record");
          if (!(Number(match[3]) < resumeEndQpc)) return breakWith("resumed-late");
          if (pty) {
            resumedT = Number(match[3]);
            if (!(resumedT >= decisionQpc - STAMP_TOLERANCE_MS && resumedT >= clientT && resumedT <= receivedQpc + STAMP_TOLERANCE_MS)) {
              return breakWith("resumed-time");
            }
          }
          resumedSeen = true;
          expected = "EXITED";
          return;
        }
        case "EXITED": {
          if (pty) {
            const receivedQpc = hrtimeMs();
            const ptyMatch = CONPTY_EXITED_RECORD.exec(body);
            if (ptyMatch === null) return breakWith("exited-record");
            exitedT = Number(ptyMatch[1]);
            if (!(exitedT >= resumedT && exitedT <= receivedQpc + STAMP_TOLERANCE_MS)) return breakWith("exited-time");
            exitedSeen = true;
            expected = "CONSOLE";
            return;
          }
          const match = EXITED_RECORD.exec(body);
          if (match === null || Number(match[1]) !== artifacts.stdout.length || match[2] !== artifacts.stdoutSha256) return breakWith("exited-record");
          exitedSeen = true;
          expected = "CHECKED";
          return;
        }
        case "CONSOLE": {
          // ConPTY only: the pseudoconsole closed, its output at EOF, and the exact sentinel text exactly once.
          const receivedQpc = hrtimeMs();
          const match = CONPTY_CONSOLE_RECORD.exec(body);
          if (match === null || match[3] !== sentinelSha) return breakWith("console-record");
          // The transcript holds at least the ASCII sentinel and stays bounded; the close returned inside its window.
          const bytes = Number(match[1]);
          if (!(bytes >= sentinelBytes && bytes <= SUSPENDED_FIXTURE_CONPTY_MAX_BYTES)) return breakWith("console-bytes");
          const closeMs = Number(match[4]);
          if (!(closeMs <= SUSPENDED_FIXTURE_CONPTY_CLOSE_MS)) return breakWith("console-close-ms");
          consoleT = Number(match[5]);
          if (!(consoleT >= exitedT && consoleT <= receivedQpc + STAMP_TOLERANCE_MS)) return breakWith("console-time");
          consoleEvidence = Object.freeze({ bytes, daAnswered: Number(match[2]), closeMs });
          consoleSeen = true;
          expected = "CHECKED";
          return;
        }
        case "CHECKED": {
          const match = CHECKED_RECORD.exec(body);
          if (match === null || match[1] !== sid || Number(match[2]) !== plan.entries.length || match[3] !== heldEv) return breakWith("checked-record");
          if (classifyWindowsJointLaunchFenceHeld(decodeJson(match[3]!), sid.toUpperCase(), plan) === null) return breakWith("checked-classification");
          checkedSeen = true;
          expected = decision === "veto" ? "DONE" : "RELEASED";
          return;
        }
        case "RELEASED": {
          const match = RELEASED_RECORD.exec(body);
          if (match === null || Number(match[1]) !== plan.entries.length) return breakWith("released-record");
          releasedSeen = true;
          expected = "DONE";
          return;
        }
        default:
          return breakWith("unexpected-record");
      }
    };

    owned.on("spawn", () => { spawned = true; });
    owned.on("error", () => {
      if (!spawned) {
        // No process was started, so no vote was ever written.
        finish({ status: "not-created", reason: "unprovable", helper: "not-started" });
      }
    });
    stdin.on("error", () => { /* the helper's own records decide */ });
    stdout.on("error", () => { stdoutFailed = true; });
    stderr.on("error", () => { /* close decides */ });
    stderr.resume();
    stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES || chunk.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) {
        breakWith("stdout-bytes");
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
            breakWith("record-throw");
          }
        }
        newline = pending.indexOf("\n");
      }
    });
    owned.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      closed = true;
      const closedAt = now();
      const closedQpc = hrtimeMs();
      const inTime = Number.isFinite(closedAt) && closedAt < killAt;
      const clean = spawned && !stdoutFailed && stdout.readableEnded && pending === "" && signal === null && inTime;
      if (!createSent) {
        // Without the CREATE vote the helper cannot create: every outcome here is not-created.
        if (broken === undefined && clean && refusedRec !== undefined && code === WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT) {
          return finish({ status: "not-created", reason: "helper-refused", helper: "closed", helperStage: refusedRec.stage, helperRelease: refusedRec.release });
        }
        return finish({ status: "not-created", reason: !inTime ? "deadline" : "unprovable", helper: "closed" });
      }
      if (broken !== undefined) return finish(uncertain(broken, "closed"));
      if (!clean) return finish(uncertain(inTime ? "unclosed" : "deadline", "closed"));
      if (code === 0 && decision === "grant" && resumedSeen && exitedSeen && checkedSeen && releasedSeen && (!pty || consoleSeen)
        && refusedRec === undefined && settledRec === undefined && held !== undefined && client !== undefined) {
        if (pty && consoleEvidence !== undefined) {
          return finish({
            status: "exited", helper: "closed", client, exitCode: 0, sentinelSha256: sentinelSha, console: consoleEvidence, objects: held,
            timings: timings(closedQpc),
          });
        }
        if (!pty) return finish({ status: "exited", helper: "closed", client, exitCode: 0, stdoutSha256: artifacts.stdoutSha256, objects: held });
      }
      if (refusedRec !== undefined && code === WINDOWS_JOINT_LAUNCH_FENCE_REFUSED_EXIT && client === undefined) {
        // ConPTY: after the CREATE-PTY vote, absence is claimed only with every owned handle released; the helper's
        // stage and kernel code are kept as diagnostics.
        if (pty && refusedRec.release !== "ok") {
          return finish(uncertain(`refused-${refusedRec.stage}:${refusedRec.kernelCode}:release-failed`, "closed"));
        }
        // One closed exact pre-create refusal (the helper proves the job empty after a failed create).
        return finish({ status: "not-created", reason: "helper-refused", helper: "closed", helperStage: refusedRec.stage, helperRelease: refusedRec.release });
      }
      if (settledRec !== undefined && client !== undefined) {
        const [, kind, stage, resumed, count, childState, job, check, release, kernelCode, ptyState, sentinelSeen] = settledRec;
        // A veto is accepted only from `decide`, with the final held recheck proven (CHECKED record and CHECK=ok);
        // ConPTY additionally with the pseudoconsole closed to EOF and no sentinel ever printed.
        if (kind === "vetoed" && stage === "decide" && code === SUSPENDED_FIXTURE_VETOED_EXIT && decision === "veto" && !resumedSeen
          && checkedSeen && check === "ok" && resumed === "0" && count === "0" && childState === "terminated" && job === "empty"
          && release === "ok" && (!pty || (ptyState === "closed" && sentinelSeen === "0"))) {
          return finish(pty ? { status: "vetoed", helper: "closed", client, timings: timings(closedQpc) } : { status: "vetoed", helper: "closed", client });
        }
        // A settled refusal is validated against the observed milestones and the actual decision, not its own claims:
        // only a veto can report CHECK=failed, and once a veto emitted CHECKED only the exact veto receipt is accepted.
        let phaseStages: readonly string[] = [];
        if (decision === "grant" && check === "skipped") {
          phaseStages = !resumedSeen ? STAGES_GRANT_UNRESUMED
            : checkedSeen ? STAGES_CHECKED
              : (pty ? consoleSeen : exitedSeen) ? STAGES_EXITED_BEFORE_CHECKED
                : pty && exitedSeen ? CONPTY_STAGES_EXITED_BEFORE_CONSOLE : profile.resumedBeforeExit;
        } else if (decision === "veto" && !resumedSeen && !checkedSeen) {
          if (check === "failed") phaseStages = STAGES_VETO_RECHECK_FAILED;
          else if (check === "skipped") phaseStages = STAGES_CONTROL;
        }
        // ConPTY: every settled refusal has the pseudoconsole closed to EOF, every owned handle released, and a known
        // transcript count (unknown console evidence or a failed close after a possible create stays uncertain);
        // never resumed means nothing printed; after CONSOLE the sentinel was proven once; a sentinel refusal never
        // claims the proven count.
        const consoleSettled = !pty || (ptyState === "closed" && release === "ok" && sentinelSeen !== "x" && (
          !resumedSeen ? sentinelSeen === "0"
            : consoleSeen ? sentinelSeen === "1"
              : stage !== "fixture-sentinel" || sentinelSeen !== "1"));
        if (kind === "refused" && code === SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT && job === "empty" && consoleSettled
          && phaseStages.includes(stage!) && resumed === (resumedSeen ? "1" : "0") && count === resumed
          // `release` follows only a failed held-handle close; stdout and job settlement follow only an exact exit 0.
          && (stage !== "release" || release === "failed")
          && ((exitedSeen || stage === "fixture-stdout" || stage === "fixture-job-settle")
            ? childState === "exited"
            : childState === "terminated" || (childState === "exited" && resumedSeen))) {
          return finish({
            status: "refused-settled", helper: "closed", stage: stage!, resumed: resumed === "1",
            child: childState as "terminated" | "exited", helperRelease: release as "ok" | "failed", kernelCode: kernelCode!,
          });
        }
        return finish(uncertain(pty ? `settled-${kind}:${stage}:${kernelCode}` : `settled-${kind}`, "closed"));
      }
      if (settledRec !== undefined && client === undefined && decision === undefined) {
        // Created but refused at admission (or its pipe close) before any CLIENT: never resumed.
        const [, kind, stage, resumed, count, childState, job, check, release, kernelCode, ptyState, sentinelSeen] = settledRec;
        if (kind === "refused" && code === SUSPENDED_FIXTURE_REFUSED_SETTLED_EXIT && profile.createdBeforeClient.includes(stage!)
          && resumed === "0" && count === "0" && !resumedSeen && childState === "terminated" && job === "empty" && check === "skipped"
          && (!pty || (ptyState === "closed" && sentinelSeen === "0" && release === "ok"))) {
          return finish({
            status: "refused-settled", helper: "closed", stage: stage!, resumed: false,
            child: "terminated", helperRelease: release as "ok" | "failed", kernelCode: kernelCode!,
          });
        }
        return finish(uncertain(pty ? `settled-${kind}:${stage}:${kernelCode}` : `settled-${kind}`, "closed"));
      }
      return finish(uncertain("no-closed-result", "closed"));
    });
    try {
      stdin.write(launch.startupFrame);
    } catch {
      /* the bootstrap refuses a missing frame */
    }
  });
}
