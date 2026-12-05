/**
 * Inert PRIVATE one-use selector handoff and pre-resume grant boundary on a
 * creation-held Windows ConPTY wrapper (synthetic proof).
 *
 * ## What this module is (and is not)
 *
 * A narrowly scoped, inert proof boundary for the question the held attach
 * coordinator leaves open with `selector-transport-unavailable`: can a trusted
 * launcher move one selector-like locator to the terminal wrapper's suspended
 * client WITHOUT the locator ever being in a wrapper or helper command line,
 * environment, or source, and then let its owner grant or veto that client's
 * resume through the actual resume edge? Nothing in the launcher, main,
 * instances, coordinator, attach client, host composition, or any provider
 * imports it; only its directed tests construct it. It launches only inert
 * synthetic processes (the trusted System32 Windows PowerShell 5.1 as helper,
 * wrapper, synthetic client, and, in one refusal scenario, an impostor), uses a
 * random synthetic locator that names nothing, and carries no real selector,
 * account, route, configuration, or terminal UI. The coordinator and its
 * `selector-transport-unavailable` refusal are untouched.
 *
 * ## Chain (documented stock components only)
 *
 * Node spawns the host-resolved trusted System32 Windows PowerShell 5.1 (the
 * anchored interpreter; the helper re-reads its own image from the kernel)
 * directly: no shell, hidden, not detached, private stdio pipes, the reviewed
 * allowlisted environment. A fixed `-EncodedCommand` bootstrap reads exactly
 * one framed source from stdin, pins its length and SHA-256, and dot-sources it
 * (the same bootstrap shape as `windows-conpty-launch-identity`, with its own
 * magic). After the startup frame the SAME private stdin carries the closed
 * control grammar below; the synthetic locator is written there, never
 * rendered. Inside one absolute attempt deadline on the shared performance
 * counter the helper:
 *
 * 1. Creates ONE owned job with exactly `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
 * 2. Creates the control pipe: `CreateNamedPipeW` with
 *    `PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED`,
 *    `PIPE_REJECT_REMOTE_CLIENTS`, exactly one instance, and a protected DACL
 *    granting only the current user (`D:P(A;;GA;;;<user SID>)`), not
 *    inheritable (read back). A pre-existing instance of the name makes the
 *    first-instance create fail and the attempt stops; there is no other name,
 *    namespace, or remote fallback.
 * 3. Creates a SYSTEM pseudoconsole (`kernel32!CreatePseudoConsole`) and the
 *    WRAPPER on it: `CREATE_SUSPENDED`, NOT inheriting handles, null standard
 *    handles, in the job from creation. The helper keeps the `hProcess`
 *    `CreateProcessW` returned and admits it before resume (job member, kernel
 *    image equal to the trusted path, `GetProcessId` equal to the creation
 *    record, creation time, alive). The wrapper source carries the pipe name and
 *    the helper's OWN kernel identity (PID and creation FILETIME, substituted by
 *    the helper), never the locator.
 * 4. Resumes the wrapper. The wrapper connects as the pipe client at
 *    `SECURITY_IDENTIFICATION`, non-inheritable, and authenticates the SERVER
 *    on that same connected handle: `GetNamedPipeServerProcessId` equal to the
 *    expected PID, then that process's kernel image, creation time, and
 *    liveness, then the same handle's server PID again. Any mismatch exits
 *    without writing.
 * 5. The helper authenticates the CLIENT on its own connected handle:
 *    `GetNamedPipeClientProcessId`, then `CompareObjectHandles` between a
 *    query-only open of that kernel-reported PID and the creation-held wrapper
 *    `hProcess` (the very object; the held handle keeps the PID from being
 *    reused), liveness of both, and the same handle's client PID again. The
 *    peer's self-reported PID is corroboration only. No process table, handle
 *    table, console output, or caller-supplied PID is ever an identity.
 * 6. Only after that does the helper send `LOC <locator>` over the pipe. The
 *    wrapper starts the synthetic CLIENT with `CREATE_SUSPENDED`, in the same
 *    job, pseudoconsole, working directory, and pinned image, inheriting ONLY
 *    an explicit handle list (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`) of the read
 *    end of a fresh private stdin pipe and `NUL` for stdout/stderr (so no
 *    control pipe end reaches it). The client is the pinned inert target
 *    `<ps> -NoLogo -NoProfile -NonInteractive -File - <locator>`: its fixed
 *    one-line program (locator-free, rendered by Node) arrives on that private
 *    stdin before resume, and it reads the operand only as argv DATA
 *    (`GetCommandLineArgs`), never as script text. The locator is its final
 *    argv operand (the only place the locator leaves a private channel, as the
 *    documented target operand). The wrapper answers with one typed
 *    `SUSPENDED` frame naming the real `CreateProcessW` PID, thread id, and its
 *    own process/thread handle values, plus a locator-bound acknowledgement.
 * 7. The helper pulls both handles from the wrapper through its creation-held
 *    wrapper handle (`DuplicateHandle`) and admits the client: PID and thread
 *    ownership from the kernel, not the wrapper itself, job member, trusted
 *    image, created after the wrapper, parent PID equal to the wrapper's
 *    (`NtQueryInformationProcess`), a kernel command line whose SHA-256 equals
 *    the expected pinned target line (class 60; only a match bit is reported),
 *    alive, and a primary thread whose suspend count is exactly 1, read
 *    WITHOUT mutation (`NtQueryInformationThread` `ThreadSuspendCount`;
 *    admission never calls `SuspendThread` or `ResumeThread`). Until it is
 *    admitted the pulled pair is close-only: it is never terminated directly,
 *    and only the owned job reaps it. It then reports ONE `CLIENT` record.
 * 8. Node asks its explicit owner callback (with a cancellation signal and the
 *    absolute counter deadline) and writes a NEW literal decision: `GRANT` with
 *    a fresh one-use token bound to the reported client PID and creation and to
 *    sequence 1, or `VETO`, as the LAST control input: writing the decision
 *    ends (seals) the private stdin. A grant cannot be written before the
 *    report. The helper waits for that decision EOF, the commit boundary,
 *    before going anywhere near the resume edge, so no byte can trail a grant
 *    unseen; after sealing, Node can no longer cancel and relies on the
 *    helper's native verdict (a sent grant without one is `uncertain`).
 * 9. Immediately before `ResumeThread` the helper rechecks: no cancellation,
 *    a sealed decision stream (EOF seen) with no trailing, duplicate, or
 *    partial (residual) control bytes, the client's
 *    suspend count still exactly 1 (read-only), the deadline, the same connected
 *    pipe handle's client PID against the held wrapper object, both alive, no
 *    unsolicited pipe bytes, the client alive, the grant binding, and its local
 *    resume counter at zero. `ResumeThread` must return exactly 1 (the native
 *    edge proof). The synthetic client then proves it received exactly the
 *    locator: its exit code carries a domain-separated 24-bit tag of
 *    `SHA-256(locator)` observed on the HELD client handle (only a match bit is
 *    reported). The wrapper is told `END`, answers exactly one `BYE` followed
 *    by a clean pipe EOF (any trailing byte fails; an unsuccessful read is a
 *    read fault, never EOF), and exits 0 on its held
 *    handle; residual control bytes at that point also fail.
 *
 * Every outcome after any resource was acquired (from the owned job onward,
 * even before a process exists) settles through the same checked teardown;
 * `not-created` then still requires every acquired resource to be witnessed
 * settled, else the outcome is `unsettled`. The ADMITTED client is terminated
 * by handle (client-only teardown first), the owned job is
 * terminated and witnessed empty on its own handle, every held process handle
 * is observed signalled, the pipe handle is closed, the pseudoconsole is closed
 * on a background thread while its output is drained to EOF, and every handle
 * close is checked. Nothing else (no daemon, socket, or unrelated resource) is
 * touched.
 *
 * ## Control grammar (closed; ASCII lines, at most `FRAME_MAX` characters)
 *
 * Node to helper (private stdin): `LOC <nonce> <64 hex>` exactly once and
 * first; `GRANT <nonce> seq=1 pid=<pid> ct=<creation> token=<32 hex>` or
 * `VETO <nonce> seq=1` only after the `CLIENT` record, immediately followed by
 * EOF (the decision seals the stream); `CANCEL <nonce>`, or EOF before any
 * decision, at any time before that. Anything else, any frame in the wrong
 * phase, a second decision (even in a separate later write), residual partial
 * bytes at EOF, or a second locator is refused, and no resume happens until
 * the sealing EOF is seen. A frame after the resume cannot arrive (the stream
 * is already closed); were one parsed it would fail as a replay (there is
 * never a second resume). Helper and wrapper (private pipe): `HELLO`, `LOC`, `SUSPENDED`,
 * `END`, `BYE`, each exactly once and in that order; unsolicited, trailing,
 * duplicate, oversized, or non-printable bytes are refused. Pseudoconsole data
 * is never parsed for control (only a device-attributes query is answered, as
 * the owning terminal); the `pty-forgery` scenario writes control-shaped text
 * into both pseudoconsole directions to prove it drives nothing.
 *
 * ## Outcomes
 *
 * `completed` (exact positive), `vetoed`, `refused`, `cancelled` (with
 * `resumed=0|1`), `failed`, `not-created`, `unsettled`, and `uncertain`: a
 * resume was attempted without the native proof, or Node wrote a grant and
 * never received a settled helper verdict saying whether the edge was crossed.
 *
 * ## System versus bundled ConPTY
 *
 * Like `windows-conpty-launch-identity`, this uses the INBOX ConPTY; the
 * shipped session host's bundled `conpty.dll` is not loaded into the trusted
 * helper. A bundled variant would need a separately reviewed image pin.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { win32 } from "node:path";

import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import { buildWindowsClaudeCustodySupervisorEnvironment } from "./native-windows-claude-host-composition";
import { resolveTrustedSystemPowerShell } from "./network/peer-state-windows-permissions";

/* --------------------------------------------------------------- constants */

/** Exit-code base of the helper's reserved range ("PRH\0"). */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE = 0x5052_4800;

/** Helper exit codes paired with each closed FINAL kind. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT = Object.freeze({
  completed: 0,
  "not-created": WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 1,
  refused: WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 2,
  unsettled: WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 3,
  cancelled: WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 4,
  failed: WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 5,
  vetoed: WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 6,
  uncertain: WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 7,
} as const);

/** Bootstrap refusals (no source ran, so nothing was created): BASE + 50..59. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOT_FAIL_MIN = WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 50;
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOT_FAIL_MAX = WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 59;

/** Exit code the helper gives the processes it terminates. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_TERMINATE_CODE = WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE + 0x30;

/** Synthetic client exit: `TAG_BASE + 24-bit tag` for a well-formed operand, `BAD_OPERAND` otherwise. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TAG_BASE = 0x0100_0000;
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_BAD_OPERAND = 0x0200_0001;

/** Wrapper exit codes (observed on the helper's held wrapper handle). */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_EXIT = Object.freeze({
  ok: 0,
  version: 30,
  connect: 31,
  serverPid: 32,
  serverOpen: 33,
  serverIdentity: 34,
  serverPidChanged: 35,
  inheritable: 36,
  protocol: 37,
  clientCreate: 38,
  eof: 39,
} as const);

/** Bound on the wrapper's `SUSPENDED` report, measured from the `LOC` send. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_REPORT_MS = 2_000;
/** The `late-report` scenario's wrapper delay: strictly past the report bound. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_LATE_MS = WINDOWS_CONPTY_PRIVATE_HANDOFF_REPORT_MS + 750;
/** Post-resume synthetic demonstration bound (client exit, wrapper BYE and exit). */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_DEMO_MS = 10_000;
/** Helper-side settlement bound after the attempt stops. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_CLEANUP_MS = 5_000;
/** After a watchdog termination, how long Node waits to observe the owned helper's close. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_WATCHDOG_CLOSE_MS = 5_000;
/** Largest accepted attempt deadline (helper spawn through client resume). */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_MAX_DEADLINE_MS = 15_000;
/** Largest accepted helper stdout. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_MAX_STDOUT_BYTES = 64 * 1024;
/** Longest control line on either private channel (characters, without the newline). */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_FRAME_MAX = 200;

/** Startup frame magic, followed by 8 decimal digits and `\n`; also the stdout record prefix. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_MAGIC = "PRG-HOF1 ";
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_CONPTY_PRIVATE_HANDOFF_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 96 * 1024;
const STARTUP_FRAME_MS = 10_000;
const NONCE_PATTERN = /^[0-9a-f]{32}$/u;
const LOCATOR_PATTERN = /^[0-9a-f]{64}$/u;
const PIPE_PATTERN = /^prg-hof1-[0-9a-f]{32}$/u;
const PTY_COLS = 80;
const PTY_ROWS = 24;
/** Domain separators for the wrapper's locator acknowledgement and the client's operand tag. */
const ACK_DOMAIN = "PRG-HOF1-ACK|";
const CLIENT_DOMAIN = "PRG-HOF1-CLIENT|";

export const WINDOWS_CONPTY_PRIVATE_HANDOFF_SCENARIOS = Object.freeze([
  // positive (the owner decides grant or veto)
  "exact",
  // helper/wrapper-side refusals
  "pipe-squat", "foreign-peer", "peer-stale", "server-mismatch", "wrong-phase", "malformed",
  "duplicate-report", "late-report", "self-client", "running-client", "peer-lost", "pty-forgery", "bye-trailing",
  "bye-read-fault",
  "cancel-before-wrapper",
  // Node-side control faults (instrumentation of the private stdin writer)
  "grant-early", "grant-stale", "grant-duplicate", "grant-suffix", "grant-late", "grant-replay", "locator-duplicate",
] as const);
export type WindowsConptyPrivateHandoffScenario = typeof WINDOWS_CONPTY_PRIVATE_HANDOFF_SCENARIOS[number];

/** Wrapper behaviours (the wrapper source's closed mode). */
const WRAPPER_MODES: Readonly<Partial<Record<WindowsConptyPrivateHandoffScenario, string>>> = Object.freeze({
  "wrong-phase": "wrong-phase",
  malformed: "malformed",
  "duplicate-report": "duplicate",
  "late-report": "late",
  "self-client": "self-client",
  "pty-forgery": "pty-forgery",
  "running-client": "running-client",
  "bye-trailing": "bye-trailing",
});

/** How Node spawns the helper: private pipes, hidden, NOT detached, never through a shell. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ------------------------------------------------------------- derivations */

const sha256 = (text: string): Buffer => createHash("sha256").update(text, "ascii").digest();

/** The wrapper's locator-bound acknowledgement (16 hex): proves the `SUSPENDED` frame follows `LOC`. */
export function windowsConptyPrivateHandoffAck(nonce: string, locator: string): string {
  return sha256(`${ACK_DOMAIN}${nonce}|${locator}`).subarray(0, 8).toString("hex");
}

/** The synthetic client's exit code for `locator` as its operand. */
export function windowsConptyPrivateHandoffClientTag(locator: string): number {
  const h = sha256(`${CLIENT_DOMAIN}${locator}`);
  return WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TAG_BASE + h[0]! * 65536 + h[1]! * 256 + h[2]!;
}

/* ---------------------------------------------------------- control frames */

/** Node's control frames (private stdin). Throws for malformed input; never renders a value outside the grammar. */
export function windowsConptyPrivateHandoffControlFrame(
  frame:
    | { readonly kind: "locator"; readonly nonce: string; readonly locator: string }
    | { readonly kind: "grant"; readonly nonce: string; readonly clientPid: string; readonly clientCreation: string; readonly token: string; readonly seq?: number }
    | { readonly kind: "veto"; readonly nonce: string }
    | { readonly kind: "cancel"; readonly nonce: string },
): string {
  if (!NONCE_PATTERN.test(frame.nonce)) throw new Error("nonce malformed");
  switch (frame.kind) {
    case "locator":
      if (!LOCATOR_PATTERN.test(frame.locator)) throw new Error("locator malformed");
      return `LOC ${frame.nonce} ${frame.locator}\n`;
    case "grant": {
      const seq = frame.seq ?? 1;
      if (!Number.isInteger(seq) || seq < 0 || seq > 999) throw new Error("seq malformed");
      if (!/^[1-9][0-9]{0,9}$/u.test(frame.clientPid) || !/^[1-9][0-9]{0,19}$/u.test(frame.clientCreation)) throw new Error("client identity malformed");
      if (!NONCE_PATTERN.test(frame.token)) throw new Error("token malformed");
      return `GRANT ${frame.nonce} seq=${seq} pid=${frame.clientPid} ct=${frame.clientCreation} token=${frame.token}\n`;
    }
    case "veto":
      return `VETO ${frame.nonce} seq=1\n`;
    case "cancel":
      return `CANCEL ${frame.nonce}\n`;
    default:
      throw new Error("frame kind");
  }
}

/* ------------------------------------------------------------------ scripts */

/** Fixed command-line bootstrap; placeholders are decimal integers and the source SHA-256. */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function HfBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$HfBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){HfBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){HfBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-HOF1 ([0-9]{8})\n$')
if(-not $BootM.Success){HfBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){HfBootFail 54}
if($BootLen -ne __SRC_LEN__){HfBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){HfBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){HfBootFail 51}
if($BootTask.Result -ne $BootLen){HfBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){HfBootFail 57}
try{$HfBlock=[ScriptBlock]::Create($BootText)}catch{HfBootFail 58}
}catch{HfBootFail 59}
if($null -eq $HfBlock){HfBootFail 59}
$BootText=$null;$BootSrc=$null
. $HfBlock
`;

/**
 * The synthetic client's fixed program (ONE line, locator-free). The target is
 * the pinned trusted PowerShell started as `-File - <locator>`: it reads this
 * program from its private stdin pipe, and the final operand stays argv DATA
 * (read through `[Environment]::GetCommandLineArgs()`), never script text, so
 * script-block logging can only ever see this locator-free line. It exits with
 * the domain-separated tag of its operand and writes nothing.
 */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TEMPLATE = String.raw`
$a=[Environment]::GetCommandLineArgs();$o=$a[$a.Count-1];if($a.Count -lt 2 -or $o -cnotmatch '^[0-9a-f]{64}$'){exit __BAD__};$h=[Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes('__DOMAIN__'+$o));exit (__TAG_BASE__+($h[0]*65536)+($h[1]*256)+$h[2])
`;

/** The client's fixed arguments before its single final operand (the program arrives on stdin). */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_ARGS = "-NoLogo -NoProfile -NonInteractive -File -";

/**
 * The synthetic terminal wrapper (runs on the owned pseudoconsole). `@@SRV_PID@@`
 * and `@@SRV_CT@@` are the helper's own kernel identity, substituted by the
 * helper; nothing in this source is a locator or grant. It never reads its
 * console: control arrives only on the authenticated pipe.
 */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$N='__NONCE__';$Pn='__PIPE__';$Mode='__MODE__';$Sp=@@SRV_PID@@;$Sc='@@SRV_CT@@';$Z=[IntPtr]::Zero;$Hc=$Z
$Ps=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__PS__'));$Cwd=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__CWD__'));$CliArgs=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__CLI_ARGS__'));$Prog=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__CLI_PROG__'))
if($PSVersionTable.PSVersion.Major -ne 5 -or [IntPtr]::Size -ne 8){exit 30}
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgHw'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgHw').DefineType('PrgHwK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute];$DC=$DI.GetConstructor([Type[]]@([string]));$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function HwDef([string]$name,[Type]$ret,[Type[]]$parms){$mb=$TB.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@('kernel32.dll'),$DF,[object[]]@($true,$name)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TJ=[int[]];$TL=[long[]];$TA=[IntPtr[]]
HwDef 'GetNamedPipeServerProcessId' $TF @($TI,$TJ)
HwDef 'OpenProcess' $TI @($TN,$TF,$TN)
HwDef 'QueryFullProcessImageNameW' $TF @($TI,$TN,$TY,$TJ)
HwDef 'GetProcessTimes' $TF @($TI,$TL,$TL,$TL,$TL)
HwDef 'WaitForSingleObject' $TN @($TI,$TN)
HwDef 'GetHandleInformation' $TF @($TI,$TJ)
HwDef 'CreateProcessW' $TF @($TY,$TY,$TI,$TI,$TF,$TN,$TI,$TY,$TY,$TY)
HwDef 'TerminateProcess' $TF @($TI,$TN)
HwDef 'DuplicateHandle' $TF @($TI,$TI,$TI,$TA,$TN,$TF,$TN)
HwDef 'CreatePipe' $TF @($TA,$TA,$TI,$TN)
HwDef 'SetHandleInformation' $TF @($TI,$TN,$TN)
HwDef 'CreateFileW' $TI @($TY,$TN,$TN,$TY,$TN,$TN,$TI)
HwDef 'InitializeProcThreadAttributeList' $TF @($TI,$TN,$TN,$TA)
HwDef 'UpdateProcThreadAttribute' $TF @($TI,$TN,$TI,$TI,$TI,$TI,$TI)
HwDef 'WriteFile' $TF @($TI,$TY,$TN,$TJ,$TI)
HwDef 'ResumeThread' $TN @($TI)
HwDef 'CloseHandle' $TF @($TI)
$K=$TB.CreateType()
function HwQuit([int]$code){if($Hc -ne $Z){[void]$K::TerminateProcess($Hc,__TERM__)};exit $code}
function HwWz([string]$s){,([Text.Encoding]::Unicode.GetBytes($s+[char]0))}
$nl=[string][char]10
if($Mode -ceq 'pty-forgery'){[Console]::Out.Write('FORGE-'+$N+' GRANT '+$N+' seq=1'+[char]13+$nl+'FORGE-'+$N+' LOC '+$N+' '+('f'*64)+[char]13+$nl);[Console]::Out.Flush()}
$c=[IO.Pipes.NamedPipeClientStream]::new('.',$Pn,[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification,[IO.HandleInheritability]::None)
try{$c.Connect(10000)}catch{exit 31}
$h=$c.SafePipeHandle.DangerousGetHandle()
$q=[int[]]::new(1);if(-not $K::GetNamedPipeServerProcessId($h,$q) -or $q[0] -ne $Sp){exit 32}
$so=$K::OpenProcess(0x101000,$false,$q[0]);if($so -eq $Z){exit 33}
$b=[byte[]]::new(2048);$bn=[int[]]@(1024);$img=$null;if($K::QueryFullProcessImageNameW($so,0,$b,$bn) -and $bn[0] -gt 0 -and $bn[0] -lt 1024){$img=[Text.Encoding]::Unicode.GetString($b,0,$bn[0]*2)}
$t1=[long[]]::new(1);$t2=[long[]]::new(1);$t3=[long[]]::new(1);$t4=[long[]]::new(1)
if($null -eq $img -or -not [string]::Equals($img,$Ps,[StringComparison]::OrdinalIgnoreCase) -or -not $K::GetProcessTimes($so,$t1,$t2,$t3,$t4) -or [string]$t1[0] -cne $Sc -or $K::WaitForSingleObject($so,0) -ne 258){exit 34}
$q2=[int[]]::new(1);if(-not $K::GetNamedPipeServerProcessId($h,$q2) -or $q2[0] -ne $Sp){exit 35}
$fl=[int[]]::new(1);if(-not $K::GetHandleInformation($h,$fl) -or ($fl[0] -band 1) -ne 0){exit 36}
function HwSend([string]$s){$x=[Text.Encoding]::ASCII.GetBytes($s);$c.Write($x,0,$x.Length);$c.Flush()}
function HwRead{$sb=[Text.StringBuilder]::new();while($true){$v=$c.ReadByte();if($v -lt 0){HwQuit 39};if($v -eq 10){return $sb.ToString()};if($v -lt 32 -or $v -gt 126 -or $sb.Length -ge __FRAME_MAX__){HwQuit 37};[void]$sb.Append([char]$v)}}
if($Mode -ceq 'malformed'){HwSend ('HELLO pid=0x'+$PID+$nl);[void](HwRead);HwQuit 37}
if($Mode -ceq 'wrong-phase'){HwSend ('HELLO pid='+$PID+' inh=0 srv=1'+$nl+'SUSPENDED pid=1 tid=1 hp=4 ht=8 inh=0 ack=0000000000000000'+$nl);[void](HwRead);HwQuit 37}
HwSend ('HELLO pid='+$PID+' inh=0 srv=1'+$nl)
$m=[regex]::Match((HwRead),'^LOC '+$N+' ([0-9a-f]{64})$');if(-not $m.Success){HwQuit 37}
$loc=$m.Groups[1].Value
$ack=-join([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes('__ACK_DOMAIN__'+$N+'|'+$loc))[0..7]|%{$_.ToString('x2')})
$pr=[IntPtr[]]::new(1);$pw=[IntPtr[]]::new(1);if(-not $K::CreatePipe($pr,$pw,$Z,0)){HwQuit 38};if(-not $K::SetHandleInformation($pr[0],1,1)){HwQuit 38}
$sa=[byte[]]::new(24);[BitConverter]::GetBytes([int]24).CopyTo($sa,0);[BitConverter]::GetBytes([int]1).CopyTo($sa,16)
$nul=$K::CreateFileW((HwWz 'NUL'),0x40000000,3,$sa,3,0,$Z);if($nul -eq [IntPtr](-1) -or $nul -eq $Z){HwQuit 38}
$sz=[IntPtr[]]::new(1);[void]$K::InitializeProcThreadAttributeList($Z,1,0,$sz);$al=[Runtime.InteropServices.Marshal]::AllocHGlobal($sz[0]);if(-not $K::InitializeProcThreadAttributeList($al,1,0,$sz)){HwQuit 38}
$hb=[Runtime.InteropServices.Marshal]::AllocHGlobal(16);[Runtime.InteropServices.Marshal]::WriteIntPtr($hb,0,$pr[0]);[Runtime.InteropServices.Marshal]::WriteIntPtr($hb,8,$nul)
if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x20002,$hb,[IntPtr]16,$Z,$Z)){HwQuit 38}
$si=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($si,0);[BitConverter]::GetBytes([int]0x100).CopyTo($si,60);[BitConverter]::GetBytes($pr[0].ToInt64()).CopyTo($si,80);[BitConverter]::GetBytes($nul.ToInt64()).CopyTo($si,88);[BitConverter]::GetBytes($nul.ToInt64()).CopyTo($si,96);[BitConverter]::GetBytes($al.ToInt64()).CopyTo($si,104);$pi=[byte[]]::new(24)
$ok=$K::CreateProcessW((HwWz $Ps),(HwWz ('"'+$Ps+'" '+$CliArgs+' '+$loc)),$Z,$Z,$true,0x80404,$Z,(HwWz $Cwd),$si,$pi)
$loc=$null;$m=$null;[void]$K::CloseHandle($pr[0]);[void]$K::CloseHandle($nul)
if(-not $ok){[void]$K::CloseHandle($pw[0]);HwQuit 38}
$Hc=[IntPtr][BitConverter]::ToInt64($pi,0);$ht=[BitConverter]::ToInt64($pi,8);$cp=[BitConverter]::ToUInt32($pi,16);$tid=[BitConverter]::ToUInt32($pi,20)
$pb=[Text.Encoding]::ASCII.GetBytes($Prog+[char]13+[char]10);$wn=[int[]]::new(1);$wok=$K::WriteFile($pw[0],$pb,$pb.Length,$wn,$Z);[void]$K::CloseHandle($pw[0]);if(-not $wok -or $wn[0] -ne $pb.Length){HwQuit 38}
if($Mode -ceq 'running-client'){[void]$K::ResumeThread([IntPtr]$ht)}
$rp=[string]$cp;$rh=[string]$Hc.ToInt64()
if($Mode -ceq 'self-client'){$d=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle([IntPtr](-1),[IntPtr](-1),[IntPtr](-1),$d,0,$false,2)){HwQuit 38};$rp=[string]$PID;$rh=[string]$d[0].ToInt64()}
$fr='SUSPENDED pid='+$rp+' tid='+$tid+' hp='+$rh+' ht='+$ht+' inh=0 ack='+$ack+$nl
if($Mode -ceq 'late'){[Threading.Thread]::Sleep(__LATE_MS__)}
if($Mode -ceq 'duplicate'){$fr=$fr+$fr}
HwSend $fr
if((HwRead) -cne ('END '+$N)){HwQuit 37}
if($Mode -ceq 'bye-trailing'){HwSend ('BYE'+$nl+'zz');exit 0}
HwSend ('BYE'+$nl);exit 0
`;

/**
 * The `foreign-peer` impostor: a same-image, same-user, same-job process that
 * connects to the pipe FIRST and forges the wrapper's exact `HELLO`
 * (`@@WRAP_PID@@` substituted by the helper). Only kernel peer identity can
 * refuse it.
 */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_IMPOSTOR_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$c=[IO.Pipes.NamedPipeClientStream]::new('.','__PIPE__',[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification,[IO.HandleInheritability]::None)
$c.Connect(10000)
$x=[Text.Encoding]::ASCII.GetBytes('HELLO pid=@@WRAP_PID@@ inh=0 srv=1'+[char]10);$c.Write($x,0,$x.Length);$c.Flush()
while($c.ReadByte() -ge 0){}
exit 0
`;

/**
 * The helper body; travels only as the startup frame. String data is base64;
 * every reported value is a token (`[0-9A-Za-z.:-]`). PowerShell 5.1 syntax
 * only; no backticks, no dollar-brace, every statement value consumed, and
 * stdout carries only `HfRec` records. The locator exists only in memory, on
 * the private stdin, and on the authenticated pipe; it is never recorded.
 */
export const WINDOWS_CONPTY_PRIVATE_HANDOFF_SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$TermCode=__TERM_CODE__;$Z=[IntPtr]::Zero
$Scenario='__SCENARIO__';$RunEnd=[double]'__DEADLINE_MS__';$DemoMs=__DEMO_MS__;$CleanupMs=__CLEANUP_MS__;$ReportMs=__REPORT_MS__;$FrameMax=__FRAME_MAX__;$TagBase=__TAG_BASE__
$PipeName='__PIPE__'
$S=@{Created=$false;Maybe=$false;Acquired=$false;CmdHash=$null;Resumed=$false;ResumeAttempted=$false;ResumeCount=0;GrantSeq=0;Trapped=$false;Stopping=$false;CloseFail=$false;Stage='boot';CtlPhase='loc';Job=$Z;Pc=$Z;Wrap=$null;Imp=$null;Cli=$null;PipeH=$Z;Srv=$null;Conn=$null;PtyIn=$null;PtySt=$null;Pty=[Text.StringBuilder]::new();Da=0;Loc=$null;Ack=$null;Tag=$null;Decision=$null;Grant=$null;Lost=$null}
$F=[ordered]@{}
$Owned=[Collections.Generic.List[IntPtr]]::new();$Mem=[Collections.Generic.List[IntPtr]]::new()
$Freq=[double][Diagnostics.Stopwatch]::Frequency;$Inv=[Globalization.CultureInfo]::InvariantCulture
$HfOut=[Console]::OpenStandardOutput()
$Ctl=@{Task=$null;Buf=[Text.StringBuilder]::new();Chars=[char[]]::new(1024);Q=[Collections.Generic.Queue[string]]::new();Eof=$false;Bad=$false}
$Pf=@{Task=$null;Buf=[Text.StringBuilder]::new();Bytes=[byte[]]::new(1024);Q=[Collections.Generic.Queue[string]]::new();Eof=$false;Bad=$false;ReadFault=$false;Inject=$false;Armed=$false}
function HfNow{[double][Diagnostics.Stopwatch]::GetTimestamp()/$Freq*1000.0}
function HfStamp{(HfNow).ToString('0.000',$Inv)}
function HfMark([string]$k){$F[$k]=(HfStamp)}
function HfLeft([double]$end){$ms=[Math]::Floor($end-(HfNow));if($ms -le 0){return 0};[int][Math]::Min($ms,600000)}
function HfS([string]$b){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b))}
function HfW([string]$s){,([Text.Encoding]::Unicode.GetBytes($s+[char]0))}
function HfB64([string]$s){[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($s))}
function HfRec([string]$tag,[string]$body){$b=[Text.Encoding]::ASCII.GetBytes('PRG-HOF1 '+$Nonce+' '+$tag+' '+$body+[char]10);$HfOut.Write($b,0,$b.Length);$HfOut.Flush()}
function HfExit([string]$kind,[string]$stage,[int]$code){try{$parts=[Collections.Generic.List[string]]::new();$parts.Add('kind='+$kind);$parts.Add('stage='+$stage);foreach($k in @($F.Keys)){$fv=[string]$F[$k];if($fv.Length -gt 0){$parts.Add([string]$k+'='+$fv)}};HfRec 'FINAL' ($parts -join ' ')}catch{};exit $code}
function HfClose([IntPtr]$h){[void]$Owned.Remove($h);$K::CloseHandle($h)}
function HfShaHex([string]$s){$sha=[Security.Cryptography.SHA256]::Create();try{-join($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($s))|%{$_.ToString('x2')})}finally{$sha.Dispose()}}
function HfSha([string]$s){$sha=[Security.Cryptography.SHA256]::Create();try{,($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($s)))}finally{$sha.Dispose()}}
$Ps=HfS '__PS__';$PsW=HfW $Ps;$Cwd=HfS '__CWD__';$CliArgs=HfS '__CLI_ARGS__'
$WrapTpl=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__WRAP_SRC__'));$ImpTpl=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__IMP_SRC__'))
$EnvB=[Convert]::FromBase64String('__ENV__')
function HfSplit($st){while($true){$s=$st.Buf.ToString();$i=$s.IndexOf([char]10);if($i -lt 0){if($s.Length -gt $FrameMax){$st.Bad=$true};return};$l=$s.Substring(0,$i);[void]$st.Buf.Remove(0,$i+1);if($l.Length -gt $FrameMax -or $l -cnotmatch '^[ -~]*$'){$st.Bad=$true;return};$st.Q.Enqueue($l)}}
function HfCtlPump{if($Ctl.Eof -or $Ctl.Bad){return};for($g=0;$g -lt 16;$g++){if($null -eq $Ctl.Task){try{$Ctl.Task=$BootIn.ReadAsync($Ctl.Chars,0,$Ctl.Chars.Length)}catch{$Ctl.Bad=$true;return}};if(-not $Ctl.Task.IsCompleted){return};$t=$Ctl.Task;$Ctl.Task=$null;if($t.Status -ne 'RanToCompletion'){$Ctl.Bad=$true;return};$n=$t.Result;if($n -eq 0){$Ctl.Eof=$true;return};[void]$Ctl.Buf.Append($Ctl.Chars,0,$n);HfSplit $Ctl;if($Ctl.Bad){return}}}
function HfPipeFault([string]$why){$Pf.Bad=$true;$Pf.ReadFault=$true;$F.pipeReadFault=$why}
function HfPipePump{if($null -eq $S.Srv -or $null -eq $S.Conn -or $S.Conn.Status -ne 'RanToCompletion' -or $Pf.Eof -or $Pf.Bad){return};for($g=0;$g -lt 16;$g++){if($null -eq $Pf.Task){if($Pf.Inject){$Pf.Inject=$false;$fx=[Threading.Tasks.TaskCompletionSource[int]]::new();[void]$fx.TrySetException([IO.IOException]::new('synthetic read fault'));$Pf.Task=$fx.Task;$F.readFaultInjected='1'}else{try{$Pf.Task=$S.Srv.ReadAsync($Pf.Bytes,0,$Pf.Bytes.Length)}catch{HfPipeFault 'threw';return}}};if(-not $Pf.Task.IsCompleted){return};$t=$Pf.Task;$Pf.Task=$null;if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;if($t.IsCanceled){HfPipeFault 'cancelled'}else{HfPipeFault 'faulted'};return};$n=$t.Result;if($n -eq 0){$Pf.Eof=$true;return};for($i=0;$i -lt $n;$i++){$y=$Pf.Bytes[$i];if($y -ne 10 -and ($y -lt 32 -or $y -gt 126)){$Pf.Bad=$true;return}};[void]$Pf.Buf.Append([Text.Encoding]::ASCII.GetString($Pf.Bytes,0,$n));HfSplit $Pf;if($Pf.Bad){return}
if($Scenario -ceq 'bye-read-fault' -and $S.Stage -ceq 'wrapper-end' -and -not $Pf.Armed -and $Pf.Q.Contains('BYE')){$Pf.Armed=$true;$Pf.Inject=$true}}}
function HfPipeState{HfPipePump;if($Pf.Bad){if($Pf.ReadFault){$F.peerFrame='read-fault'}else{$F.peerFrame='malformed'};return 'peer-frame'};if($Pf.Q.Count -gt 0 -or $Pf.Buf.Length -gt 0){$F.peerFrame='unsolicited';return 'peer-unsolicited'};if($Pf.Eof){$F.peerFrame='eof';return 'peer-lost'};''}
function HfPipeSend([string]$l){$b=[Text.Encoding]::ASCII.GetBytes($l+[char]10);$S.Srv.Write($b,0,$b.Length);$S.Srv.Flush()}
function HfAlive([IntPtr]$h){$w=$K::WaitForSingleObject($h,0);if($w -eq 258){return '1'};if($w -eq 0){return '0'};'x'}
function HfCtl([string]$stage){HfCtlPump
if($Ctl.Bad){$F.cause='control-broken';$F.control='malformed';HfStop 'cancelled' $stage}
while($Ctl.Q.Count -gt 0){$l=$Ctl.Q.Dequeue()
if($l -ceq ('CANCEL '+$Nonce)){$F.cause='cancel';HfStop 'cancelled' $stage}
if($S.Resumed -or $S.ResumeAttempted){$F.replay='1';$F.control='replay';HfStop 'failed' 'control-replay'}
$m=[regex]::Match($l,'^LOC '+$Nonce+' ([0-9a-f]{64})$')
if($m.Success){if($S.CtlPhase -cne 'loc'){$F.control='duplicate';HfStop 'refused' 'control-duplicate'};$S.Loc=$m.Groups[1].Value;$S.CtlPhase='peer';continue}
$m=[regex]::Match($l,'^GRANT '+$Nonce+' seq=([0-9]{1,3}) pid=([1-9][0-9]{0,9}) ct=([1-9][0-9]{0,19}) token=([0-9a-f]{32})$')
$v=$l -ceq ('VETO '+$Nonce+' seq=1')
if($m.Success -or $v){if($S.CtlPhase -ceq 'decided'){$F.control='trailing';HfStop 'refused' 'control-trailing'};if($S.CtlPhase -cne 'decide'){$F.control='phase';HfStop 'refused' 'control-phase'};$S.CtlPhase='decided';if($v){$S.Decision='veto'}else{$S.Decision='grant';$S.Grant=$m};continue}
$F.control='malformed';HfStop 'refused' 'control-malformed'}
if($Ctl.Eof){if($Ctl.Buf.Length -gt 0){$F.control='residual';HfStop 'refused' 'control-residual'};if($null -eq $S.Decision){$F.cause='eof';HfStop 'cancelled' $stage}}}
function HfPump{$st=$S.PtySt;if($null -eq $st -or $st.Eof){return};for($g=0;$g -lt 64;$g++){
if($null -eq $st.Task){$st.Task=$st.Fs.ReadAsync($st.Buf,0,$st.Buf.Length)}
if(-not $st.Task.IsCompleted){break}
$t=$st.Task;$st.Task=$null
if($t.Status -ne 'RanToCompletion'){$st.Eof=$true;$st.Failed=$true;break}
$n=$t.Result;if($n -eq 0){$st.Eof=$true;break}
$st.Bytes+=$n;$c=$st.Dec.GetChars($st.Buf,0,$n,$st.Chars,0)
if($S.Pty.Length -lt 65536){[void]$S.Pty.Append($st.Chars,0,$c)}
if($S.Stopping){continue}
$txt=$S.Pty.ToString();$fg=[regex]::Matches($txt,'FORGE-'+$Nonce).Count;if($fg -gt 0){$F.ptyForgedSeen=[string]$fg}
$da=[regex]::Matches($txt,'\x1b\[0?c').Count
while($S.Da -lt $da){$S.Da++;try{$rb=[Text.Encoding]::ASCII.GetBytes([string][char]27+'[?1;2c');$S.PtyIn.Write($rb,0,$rb.Length);$S.PtyIn.Flush();$F.daAnswered=[string]$S.Da}catch{}}
$F.daSeen=[string]$da}}
function HfGate([string]$stage){if($S.Stopping){return};HfCtl $stage;if(-not $S.Resumed -and (HfNow) -ge $RunEnd){$F.cause='deadline';HfStop 'cancelled' $stage}}
function HfWait([scriptblock]$done,[double]$end){while($true){HfPump;HfPipePump;HfGate $S.Stage;if((HfLeft $end) -le 0){return $false};if(& $done){return $true}
$pend=[Collections.Generic.List[Threading.Tasks.Task]]::new();$pt=$null;if($null -ne $S.PtySt){$pt=$S.PtySt.Task};foreach($tk in @($pt,$Pf.Task,$Ctl.Task,$S.Conn)){if($null -ne $tk -and -not $tk.IsCompleted){$pend.Add($tk)}}
if($pend.Count -gt 0){try{[void][Threading.Tasks.Task]::WaitAny($pend.ToArray(),[int][Math]::Min((HfLeft $end),15))}catch{[Threading.Thread]::Sleep(5)}}else{[Threading.Thread]::Sleep(5)}}}
function HfPipeNext([double]$end){[void](HfWait {$Pf.Q.Count -gt 0 -or $Pf.Eof -or $Pf.Bad} $end);if($Pf.Q.Count -gt 0){return $Pf.Q.Dequeue()};$null}
function HfClosePipe([double]$end){
if($S.PipeH -eq $Z){$F.pipeClosed='na';$F.pipeIoSettled='na';return $true}
$tasks=@($S.Conn,$Pf.Task);$io=$true
foreach($t in $tasks){if($null -ne $t -and -not $t.IsCompleted){[void]$K::CancelIoEx($S.PipeH,$Z);break}}
foreach($t in $tasks){if($null -ne $t -and -not $t.IsCompleted){try{[void]$t.Wait([int](HfLeft $end))}catch{};if(-not $t.IsCompleted){$io=$false}}}
if($io -and $null -ne $S.Srv){try{$S.Srv.Dispose()}catch{$io=$false}}
$F.pipeIoSettled=if($io){'1'}else{'0'}
$closed=HfClose $S.PipeH;$S.PipeH=$Z;$F.pipeClosed=if($closed){'1'}else{'0'}
$io -and $closed}
function HfTeardown{$S.Stopping=$true;$end=(HfNow)+$CleanupMs;$ok=$true;try{
if($null -ne $S.Cli -and (HfAlive $S.Cli.P) -eq '1'){if($K::TerminateProcess($S.Cli.P,$TermCode)){$F.clientTerminated='1'}else{$F.clientTerminated='0';$ok=$false}}
if($S.Job -ne $Z){[void]$K::TerminateJobObject($S.Job,$TermCode)}
foreach($p in @($S.Cli,$S.Wrap,$S.Imp)){if($null -ne $p){if($K::WaitForSingleObject($p.P,(HfLeft $end)) -ne 0){$ok=$false}}}
$acct=[byte[]]::new(48);$ids=[byte[]]::new(8200);$empty=$false
while($S.Job -ne $Z){if($K::QueryInformationJobObject($S.Job,1,$acct,48,$Z) -and $K::QueryInformationJobObject($S.Job,3,$ids,8200,$Z)){if([BitConverter]::ToInt32($acct,40) -eq 0 -and [BitConverter]::ToInt32($ids,0) -eq 0 -and [BitConverter]::ToInt32($ids,4) -eq 0){$empty=$true;break}};if((HfLeft $end) -le 0){break};[Threading.Thread]::Sleep(10)}
$F.jobEmpty=if($empty -or $S.Job -eq $Z){'1'}else{'0'};if($F.jobEmpty -ne '1'){$ok=$false}
if(-not (HfClosePipe $end)){$ok=$false}
$st=$S.PtySt
if($S.Pc -ne $Z){$th=[Threading.Thread]::new($ClosePcStart);$th.IsBackground=$true;$tc=HfNow;$th.Start([object]$S.Pc);$S.Pc=$Z;$joined=$false
while($true){HfPump;if(-not $joined -and $th.Join(0)){$joined=$true;$F.closeMs=((HfNow)-$tc).ToString('0.0',$Inv)};if($joined -and ($null -eq $st -or $st.Eof)){break};if((HfLeft $end) -le 0){break};if($null -ne $st -and -not $st.Eof -and $null -ne $st.Task -and -not $st.Task.IsCompleted){try{[void]$st.Task.Wait([int][Math]::Min((HfLeft $end),10))}catch{}}elseif(-not $joined){[void]$th.Join([int][Math]::Min((HfLeft $end),10))}}
$F.pcClosed=if($joined){'1'}else{'0'};if(-not $joined){$ok=$false}}elseif($null -eq $F.pcClosed){$F.pcClosed='na'}
if($null -ne $S.PtyIn){try{$S.PtyIn.Dispose()}catch{$ok=$false}}
if($null -ne $st){if($st.Eof -and -not $st.Failed -and $F.pcClosed -ne '0'){$F.ptyEof='1';try{$st.Fs.Dispose()}catch{$ok=$false}}else{$F.ptyEof='0';$ok=$false}}else{$F.ptyEof='na'}
$closed=$true;foreach($h in @($Owned.ToArray())){if(-not $K::CloseHandle($h)){$closed=$false}};$Owned.Clear()
foreach($m in @($Mem.ToArray())){[Runtime.InteropServices.Marshal]::FreeHGlobal($m)};$Mem.Clear()
$F.handlesClosed=if($closed -and -not $S.CloseFail){'1'}else{'0'};if($F.handlesClosed -ne '1'){$ok=$false}
}catch{$ok=$false};HfMark 't_settled';$ok -and (HfNow) -lt $end}
function HfStop([string]$kind,[string]$stage){
$S.Loc=$null
if(-not $S.Created -and -not $S.Maybe){if($null -eq $F.cause){$F.cause=$kind};if(-not $S.Acquired){HfExit 'not-created' $stage ($FailBase+1)};if(HfTeardown){HfExit 'not-created' $stage ($FailBase+1)};HfExit 'unsettled' $stage ($FailBase+3)}
if($S.Maybe -and -not $S.Created){[void](HfTeardown);HfExit 'unsettled' 'create-uncertain' ($FailBase+3)}
$F.resumed=if($S.Resumed){'1'}else{'0'};$F.resumeCount=[string]$S.ResumeCount
if($S.ResumeAttempted -and -not $S.Resumed){$kind='uncertain'}
$code=switch($kind){'refused'{$FailBase+2};'cancelled'{$FailBase+4};'failed'{$FailBase+5};'vetoed'{$FailBase+6};'uncertain'{$FailBase+7};default{$FailBase+3}}
if(HfTeardown){HfExit $kind $stage $code};HfExit 'unsettled' $stage ($FailBase+3)}
trap{if($S.Trapped){exit ($FailBase+3)};$S.Trapped=$true;$F.error='unexpected';if($S.ResumeAttempted -and -not $S.Resumed){$F.resumed='0';$F.resumeCount=[string]$S.ResumeCount;[void](HfTeardown);HfExit 'uncertain' 'unexpected' ($FailBase+7)};if($S.Created -or $S.Maybe -or $S.Acquired){$F.resumed=if($S.Resumed){'1'}else{'0'};$F.resumeCount=[string]$S.ResumeCount;[void](HfTeardown);HfExit 'unsettled' 'unexpected' ($FailBase+3)};HfExit 'not-created' 'unexpected' ($FailBase+1)}
if($PSVersionTable.PSVersion.Major -ne 5){HfExit 'not-created' 'ps-version' ($FailBase+1)}
if([IntPtr]::Size -ne 8){HfExit 'not-created' 'bitness' ($FailBase+1)}
$F.osBuild=[string][Environment]::OSVersion.Version.Build
if([Environment]::OSVersion.Version.Major -lt 10 -or [Environment]::OSVersion.Version.Build -lt 17763){HfExit 'not-created' 'conpty-unavailable' ($FailBase+1)}
try{
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgHf'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgHf').DefineType('PrgHfK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute];$DC=$DI.GetConstructor([Type[]]@([string]));$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
$PI=@{}
function HfDef([string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$TB.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)));$PI[$name]=$mb}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TA=[IntPtr[]];$TJ=[int[]];$TL=[long[]];$TV=[Type]::GetType('System.Void');$KD='kernel32.dll'
HfDef $KD 'CreatePipe' $TF @($TA,$TA,$TI,$TN)
HfDef $KD 'CreatePseudoConsole' $TN @($TN,$TI,$TI,$TN,$TA)
HfDef $KD 'ClosePseudoConsole' $TV @($TI)
HfDef $KD 'InitializeProcThreadAttributeList' $TF @($TI,$TN,$TN,$TA)
HfDef $KD 'UpdateProcThreadAttribute' $TF @($TI,$TN,$TI,$TI,$TI,$TI,$TI)
HfDef $KD 'DeleteProcThreadAttributeList' $TV @($TI)
HfDef $KD 'CreateProcessW' $TF @($TY,$TY,$TI,$TI,$TF,$TN,$TY,$TY,$TY,$TY)
HfDef $KD 'CreateJobObjectW' $TI @($TI,$TI)
HfDef $KD 'SetInformationJobObject' $TF @($TI,$TN,$TY,$TN)
HfDef $KD 'QueryInformationJobObject' $TF @($TI,$TN,$TY,$TN,$TI)
HfDef $KD 'IsProcessInJob' $TF @($TI,$TI,$TJ)
HfDef $KD 'QueryFullProcessImageNameW' $TF @($TI,$TN,$TY,$TJ)
HfDef $KD 'ResumeThread' $TN @($TI)
HfDef $KD 'TerminateProcess' $TF @($TI,$TN)
HfDef $KD 'TerminateJobObject' $TF @($TI,$TN)
HfDef $KD 'WaitForSingleObject' $TN @($TI,$TN)
HfDef $KD 'GetExitCodeProcess' $TF @($TI,$TJ)
HfDef $KD 'GetProcessTimes' $TF @($TI,$TL,$TL,$TL,$TL)
HfDef $KD 'GetProcessId' $TN @($TI)
HfDef $KD 'GetProcessIdOfThread' $TN @($TI)
HfDef $KD 'GetThreadId' $TN @($TI)
HfDef $KD 'OpenProcess' $TI @($TN,$TF,$TN)
HfDef $KD 'DuplicateHandle' $TF @($TI,$TI,$TI,$TA,$TN,$TF,$TN)
HfDef $KD 'GetHandleInformation' $TF @($TI,$TJ)
HfDef $KD 'CloseHandle' $TF @($TI)
HfDef $KD 'CancelIoEx' $TF @($TI,$TI)
HfDef $KD 'LocalFree' $TI @($TI)
HfDef $KD 'CreateNamedPipeW' $TI @($TY,$TN,$TN,$TN,$TN,$TN,$TN,$TY)
HfDef $KD 'GetNamedPipeClientProcessId' $TF @($TI,$TJ)
HfDef 'advapi32.dll' 'ConvertStringSecurityDescriptorToSecurityDescriptorW' $TF @($TY,$TN,$TA,$TI)
HfDef 'kernelbase.dll' 'CompareObjectHandles' $TF @($TI,$TI)
HfDef 'ntdll.dll' 'NtQueryInformationProcess' $TN @($TI,$TN,$TY,$TN,$TJ)
HfDef 'ntdll.dll' 'NtQueryInformationThread' $TN @($TI,$TN,$TY,$TN,$TJ)
$tm=$TB.DefineMethod('HfClosePc',[Reflection.MethodAttributes]'Public,Static',$TV,[Type[]]@([object]))
$il=$tm.GetILGenerator();$il.Emit([Reflection.Emit.OpCodes]::Ldarg_0);$il.Emit([Reflection.Emit.OpCodes]::Unbox_Any,[IntPtr]);$il.Emit([Reflection.Emit.OpCodes]::Call,[Reflection.MethodInfo]$PI['ClosePseudoConsole']);$il.Emit([Reflection.Emit.OpCodes]::Ret)
$K=$TB.CreateType()
$ClosePcStart=[Threading.ParameterizedThreadStart][Delegate]::CreateDelegate([Threading.ParameterizedThreadStart],$K.GetMethod('HfClosePc'))
}catch{HfExit 'not-created' 'interop-define' ($FailBase+1)}
function HfImg([IntPtr]$h){$b=[byte[]]::new(2048);$n=[int[]]@(1024);if(-not $K::QueryFullProcessImageNameW($h,0,$b,$n) -or $n[0] -le 0 -or $n[0] -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($b,0,$n[0]*2)}
function HfSameImg([IntPtr]$h){$i=HfImg $h;$null -ne $i -and [string]::Equals($i,$Ps,[StringComparison]::OrdinalIgnoreCase)}
function HfCt([IntPtr]$h){$c=[long[]]::new(1);$x=[long[]]::new(1);$kk=[long[]]::new(1);$u=[long[]]::new(1);if(-not $K::GetProcessTimes($h,$c,$x,$kk,$u)){return $null};[string]$c[0]}
function HfPipe([int]$size){$r=[IntPtr[]]::new(1);$w=[IntPtr[]]::new(1);if(-not $K::CreatePipe($r,$w,$Z,$size)){return $null};$Owned.Add($r[0]);$Owned.Add($w[0]);,@($r[0],$w[0])}
function HfStream([IntPtr]$h,[bool]$write){$sh=[Microsoft.Win32.SafeHandles.SafeFileHandle]::new($h,$false);if($write){return [IO.FileStream]::new($sh,[IO.FileAccess]::Write,4096,$false)};[IO.FileStream]::new($sh,[IO.FileAccess]::Read,4096,$false)}
function HfAttr([IntPtr]$pc){
$n=1;if($pc -ne $Z){$n++}
$sz=[IntPtr[]]::new(1);[void]$K::InitializeProcThreadAttributeList($Z,$n,0,$sz);if($sz[0] -eq $Z){return $Z}
$al=[Runtime.InteropServices.Marshal]::AllocHGlobal($sz[0]);$Mem.Add($al)
if(-not $K::InitializeProcThreadAttributeList($al,$n,0,$sz)){return $Z}
$jl=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);$Mem.Add($jl);[Runtime.InteropServices.Marshal]::WriteIntPtr($jl,0,$S.Job)
if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x2000D,$jl,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($al);return $Z}
if($pc -ne $Z){if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x20016,$pc,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($al);return $Z}}
$al}
function HfCreate([string]$cmd,[int]$flags,[IntPtr]$pc){
$al=HfAttr $pc;if($al -eq $Z){return $null}
$si=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($si,0);[BitConverter]::GetBytes([int]0x100).CopyTo($si,60)
[BitConverter]::GetBytes($al.ToInt64()).CopyTo($si,104)
$pinfo=[byte[]]::new(24);$cw=HfW $cmd;$cd=HfW $Cwd;$r=$null
$S.Maybe=$true
$made=$K::CreateProcessW($PsW,$cw,$Z,$Z,$false,$flags,$EnvB,$cd,$si,$pinfo)
if($made){$hp=[IntPtr][BitConverter]::ToInt64($pinfo,0);$ht=[IntPtr][BitConverter]::ToInt64($pinfo,8);$Owned.Add($hp);$Owned.Add($ht);$S.Created=$true;$r=@{P=$hp;T=$ht;Pid=[string][BitConverter]::ToUInt32($pinfo,16);Ct=$null}}
$S.Maybe=$false
$K::DeleteProcThreadAttributeList($al)
$r}
function HfAdmit($p){$in=[int[]]::new(1);if(-not ($K::IsProcessInJob($p.P,$S.Job,$in) -and $in[0] -ne 0)){return 'job-member'};if(-not (HfSameImg $p.P)){return 'image'};if([string]$K::GetProcessId($p.P) -cne $p.Pid){return 'pid'};$p.Ct=HfCt $p.P;if($null -eq $p.Ct){return 'creation'};if((HfAlive $p.P) -ne '1'){return 'alive'};''}
function HfResumeOwned($p){$prev=$K::ResumeThread($p.T);if($prev -ne 1){return $false};if(-not (HfClose $p.T)){$S.CloseFail=$true};$p.T=$Z;$true}
function HfPeer{$cp=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.PipeH,$cp)){return 'peer-pid'};$F.peerPid=[string]$cp[0]
$op=$K::OpenProcess(0x101000,$false,$cp[0]);if($op -eq $Z){$F.peerSame='0';return 'peer-foreign'};$Owned.Add($op)
try{$same=$false;try{$same=$K::CompareObjectHandles($op,$S.Wrap.P)}catch{$same=$false};$F.peerSame=if($same -is [bool] -and $same){'1'}else{'0'};$F.peerAlive=HfAlive $op;$pc=HfCt $op;$F.peerCtMatch=if($null -ne $pc -and $pc -ceq $S.Wrap.Ct){'1'}else{'0'}}finally{if(-not (HfClose $op)){$S.CloseFail=$true}}
if($F.peerSame -ne '1' -or $F.peerCtMatch -ne '1' -or [string]$K::GetProcessId($S.Wrap.P) -cne $F.peerPid){return 'peer-foreign'}
if($F.peerAlive -ne '1' -or (HfAlive $S.Wrap.P) -ne '1'){return 'peer-stale'}
$cp2=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.PipeH,$cp2) -or [string]$cp2[0] -cne $F.peerPid){return 'peer-changed'};''}
function HfPull([string]$v){$d=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle($S.Wrap.P,[IntPtr][long]$v,[IntPtr](-1),$d,0,$false,2)){return $Z};$Owned.Add($d[0]);$d[0]}
function HfSuspendCount([IntPtr]$t){$sc=[byte[]]::new(4);$rl=[int[]]::new(1);if($K::NtQueryInformationThread($t,35,$sc,4,$rl) -ne 0){return 'x'};[string][BitConverter]::ToUInt32($sc,0)}
function HfCmdline([IntPtr]$h){$buf=[byte[]]::new(65600);$rl=[int[]]::new(1);$gh=[Runtime.InteropServices.GCHandle]::Alloc($buf,[Runtime.InteropServices.GCHandleType]::Pinned);try{if($K::NtQueryInformationProcess($h,60,$buf,$buf.Length,$rl) -ne 0){return $null};$len=[int][BitConverter]::ToUInt16($buf,0);$off=[BitConverter]::ToInt64($buf,8)-$gh.AddrOfPinnedObject().ToInt64();if($off -lt 16 -or $off+$len -gt $buf.Length){return $null};[Text.Encoding]::Unicode.GetString($buf,[int]$off,$len)}finally{$gh.Free()}}
function HfClientAdmit($c,[string]$rt){
if([string]$K::GetProcessId($c.P) -cne $c.Pid){return 'pid'}
$same=$false;try{$same=$K::CompareObjectHandles($c.P,$S.Wrap.P)}catch{$same=$false};if(-not ($same -is [bool]) -or $same){return 'peer'}
if($c.Pid -ceq [string]$PID){return 'self'}
$in=[int[]]::new(1);if(-not ($K::IsProcessInJob($c.P,$S.Job,$in) -and $in[0] -ne 0)){return 'job-member'}
if(-not (HfSameImg $c.P)){return 'image'}
$c.Ct=HfCt $c.P;if($null -eq $c.Ct -or [long]$c.Ct -lt [long]$S.Wrap.Ct){return 'creation'}
$pb=[byte[]]::new(48);$rl=[int[]]::new(1);if($K::NtQueryInformationProcess($c.P,0,$pb,48,$rl) -ne 0 -or [string][BitConverter]::ToInt64($pb,40) -cne $S.Wrap.Pid){return 'parent'}
if([string]$K::GetProcessIdOfThread($c.T) -cne $c.Pid -or [string]$K::GetThreadId($c.T) -cne $rt){return 'thread'}
$F.clientSuspendCount=HfSuspendCount $c.T;if($F.clientSuspendCount -ne '1'){return 'not-suspended'}
$cl=HfCmdline $c.P;$F.clientCmdline=if($null -ne $cl -and (HfShaHex $cl) -ceq $S.CmdHash){'1'}else{'0'};$cl=$null;if($F.clientCmdline -ne '1'){return 'cmdline'}
if((HfAlive $c.P) -ne '1'){return 'alive'};''}
HfMark 't_boot'
if(-not (HfSameImg ([IntPtr](-1)))){HfExit 'not-created' 'helper-image' ($FailBase+1)}
$SelfCt=HfCt ([IntPtr](-1));if($null -eq $SelfCt){HfExit 'not-created' 'helper-creation' ($FailBase+1)}
HfRec 'BOOT' ('t='+$F.t_boot)
$S.Stage='job';HfGate 'job'
$S.Job=$K::CreateJobObjectW($Z,$Z);if($S.Job -eq $Z){HfExit 'not-created' 'job-create' ($FailBase+1)};$Owned.Add($S.Job);$S.Acquired=$true;$F.acquired='1'
$Lim=[byte[]]::new(144);[BitConverter]::GetBytes([int]0x2000).CopyTo($Lim,16)
if(-not $K::SetInformationJobObject($S.Job,9,$Lim,144)){HfStop 'not-created' 'job-limit'}
$LimR=[byte[]]::new(144);if(-not ($K::QueryInformationJobObject($S.Job,9,$LimR,144,$Z) -and [BitConverter]::ToUInt32($LimR,16) -eq 0x2000)){HfStop 'not-created' 'job-verify'}
$S.Stage='pipe';HfGate 'pipe'
$PipePath='\\.\pipe\'+$PipeName;$PipeW=HfW $PipePath
if($Scenario -ceq 'pipe-squat'){$sq=$K::CreateNamedPipeW($PipeW,3,0,255,4096,4096,0,$null);if($sq -eq $Z -or $sq -eq [IntPtr](-1)){HfStop 'not-created' 'squat-setup'};$Owned.Add($sq);$F.squatted='1'}
$Sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$psd=[IntPtr[]]::new(1);if(-not $K::ConvertStringSecurityDescriptorToSecurityDescriptorW((HfW ('D:P(A;;GA;;;'+$Sid+')')),1,$psd,$Z)){HfStop 'not-created' 'pipe-sd'}
$sa=[byte[]]::new(24);[BitConverter]::GetBytes([int]24).CopyTo($sa,0);[BitConverter]::GetBytes($psd[0].ToInt64()).CopyTo($sa,8)
$ph=$K::CreateNamedPipeW($PipeW,0x40080003,8,1,4096,4096,0,$sa);$perr=[Runtime.InteropServices.Marshal]::GetLastWin32Error()
[void]$K::LocalFree($psd[0])
if($ph -eq $Z -or $ph -eq [IntPtr](-1)){$F.pipeErr=[string]$perr;HfStop 'not-created' 'pipe-first'}
$S.PipeH=$ph;$Owned.Add($ph)
$fl=[int[]]::new(1);if(-not $K::GetHandleInformation($ph,$fl)){HfStop 'not-created' 'pipe-inherit'};$F.pipeInherit=[string]($fl[0] -band 1);if($F.pipeInherit -ne '0'){HfStop 'not-created' 'pipe-inherit'}
try{$S.Srv=[IO.Pipes.NamedPipeServerStream]::new([IO.Pipes.PipeDirection]::InOut,$true,$false,[Microsoft.Win32.SafeHandles.SafePipeHandle]::new($ph,$false));$S.Conn=$S.Srv.WaitForConnectionAsync()}catch{HfStop 'not-created' 'pipe-api'}
HfMark 't_pipe'
$S.Stage='pty';HfGate 'pty'
$pin=HfPipe 0;$pout=HfPipe 65536
if($null -eq $pin -or $null -eq $pout){HfStop 'not-created' 'pty-pipe'}
$hpc=[IntPtr[]]::new(1);$hr=$K::CreatePseudoConsole((__ROWS__ -shl 16) -bor __COLS__,$pin[0],$pout[1],0,$hpc);if($hr -eq 0){$S.Pc=$hpc[0]}
if(-not (HfClose $pin[0])){$S.CloseFail=$true};if(-not (HfClose $pout[1])){$S.CloseFail=$true}
if($hr -ne 0){$F.ptyHr=[string]$hr;HfStop 'not-created' 'pty-create'}
$F.conpty='system'
$S.PtyIn=HfStream $pin[1] $true;$S.PtySt=@{Fs=(HfStream $pout[0] $false);Buf=[byte[]]::new(8192);Chars=[char[]]::new(8200);Task=$null;Eof=$false;Failed=$false;Bytes=0;Dec=[Text.Encoding]::UTF8.GetDecoder()}
HfMark 't_pty'
$S.Stage='wrapper';HfGate 'wrapper'
if($Scenario -ceq 'cancel-before-wrapper'){$F.cause='cancel';HfStop 'cancelled' 'wrapper'}
$SrvCt=$SelfCt;if($Scenario -ceq 'server-mismatch'){$SrvCt=[string]([long]$SelfCt+1)}
$WrapCmd='"'+$Ps+'" -NoLogo -NoProfile -NonInteractive -EncodedCommand '+(HfB64 ($WrapTpl.Replace('@@SRV_PID@@',[string]$PID).Replace('@@SRV_CT@@',$SrvCt)))
if($WrapCmd.Length -gt 32766){HfStop 'not-created' 'wrapper-cmd'}
$Wrap=HfCreate $WrapCmd 0x00080404 $S.Pc
if($null -eq $Wrap){HfStop 'refused' 'wrapper-create'}
$S.Wrap=$Wrap
$r=HfAdmit $Wrap;if($r){HfStop 'refused' ('wrapper-'+$r)}
$F.wrapPid=$Wrap.Pid;$F.wrapCt=$Wrap.Ct;HfMark 't_held'
HfRec 'HELD' ('pid='+$Wrap.Pid+' creation='+$Wrap.Ct+' t='+$F.t_held)
if($Scenario -ceq 'foreign-peer'){
$S.Stage='impostor';HfGate 'impostor'
$ImpCmd='"'+$Ps+'" -NoLogo -NoProfile -NonInteractive -EncodedCommand '+(HfB64 ($ImpTpl.Replace('@@WRAP_PID@@',$Wrap.Pid)))
$Imp=HfCreate $ImpCmd 0x08080404 $Z;if($null -eq $Imp){HfStop 'refused' 'impostor-create'};$S.Imp=$Imp
$r=HfAdmit $Imp;if($r){HfStop 'refused' ('impostor-'+$r)};$F.impPid=$Imp.Pid
if(-not (HfResumeOwned $Imp)){HfStop 'refused' 'impostor-resume'}
}else{
if(-not (HfResumeOwned $Wrap)){HfStop 'failed' 'wrapper-resume'};$F.wrapResumed='1';HfMark 't_wrapResumed'}
$S.Stage='connect'
if(-not (HfWait {$S.Conn.IsCompleted} $RunEnd)){HfStop 'refused' 'pipe-connect'}
if($S.Conn.Status -ne 'RanToCompletion'){HfStop 'refused' 'pipe-connect'}
HfMark 't_connected'
$S.Stage='peer'
$r=HfPeer;if($r){HfStop 'refused' $r}
HfMark 't_peer'
HfRec 'PEER' ('pid='+$F.peerPid+' t='+$F.t_peer)
$S.Stage='hello'
$hl=HfPipeNext $RunEnd
if($null -eq $hl){if($Pf.ReadFault){$F.peerFrame='read-fault'}elseif($Pf.Bad){$F.peerFrame='malformed'}else{$F.peerFrame='eof';[void]$K::WaitForSingleObject($Wrap.P,(HfLeft ((HfNow)+2000)));$we=[int[]]::new(1);if((HfAlive $Wrap.P) -eq '0' -and $K::GetExitCodeProcess($Wrap.P,$we)){$F.wrapExit=[string]$we[0]}};HfStop 'refused' 'peer-hello'}
$hm=[regex]::Match($hl,'^HELLO pid=([1-9][0-9]{0,9}) inh=0 srv=1$')
if(-not $hm.Success -or $hm.Groups[1].Value -cne $Wrap.Pid){$F.peerFrame='malformed';HfStop 'refused' 'peer-hello'}
HfMark 't_hello'
$r=HfPipeState;if($r){HfStop 'refused' $r}
if($Scenario -ceq 'peer-stale'){[void]$K::TerminateProcess($Wrap.P,$TermCode);if($K::WaitForSingleObject($Wrap.P,(HfLeft $RunEnd)) -ne 0){HfStop 'refused' 'stale-wait'}}
$r=HfPeer;if($r){HfStop 'refused' $r}
$S.Stage='locator'
if(-not (HfWait {$null -ne $S.Loc} $RunEnd)){HfStop 'refused' 'locator-wait'}
$S.Ack=-join((HfSha ('__ACK_DOMAIN__'+$Nonce+'|'+$S.Loc))[0..7]|%{$_.ToString('x2')})
$th3=HfSha ('__CLIENT_DOMAIN__'+$S.Loc);$S.Tag=$TagBase+$th3[0]*65536+$th3[1]*256+$th3[2];$S.CmdHash=HfShaHex ('"'+$Ps+'" '+$CliArgs+' '+$S.Loc)
$r=HfPipeState;if($r){HfStop 'refused' $r}
try{HfPipeSend ('LOC '+$Nonce+' '+$S.Loc)}catch{HfStop 'refused' 'locator-send'}
$S.Loc=$null;$F.locSent='1';HfMark 't_located'
HfRec 'LOCATED' ('t='+$F.t_located)
$S.Stage='report';$RepEnd=[Math]::Min((HfNow)+$ReportMs,$RunEnd)
$sl=HfPipeNext $RepEnd
if($null -eq $sl){if($Pf.Bad){if($Pf.ReadFault){$F.peerFrame='read-fault'}else{$F.peerFrame='malformed'};HfStop 'refused' 'peer-frame'};if($Pf.Eof){$F.peerFrame='eof';HfStop 'refused' 'peer-lost'};$F.reportLate='1';HfStop 'refused' 'client-report-late'}
if((HfNow) -ge $RepEnd){$F.reportLate='1';HfStop 'refused' 'client-report-late'}
$sm=[regex]::Match($sl,'^SUSPENDED pid=([1-9][0-9]{0,9}) tid=([1-9][0-9]{0,9}) hp=([1-9][0-9]{0,18}) ht=([1-9][0-9]{0,18}) inh=0 ack=([0-9a-f]{16})$')
if(-not $sm.Success){$F.peerFrame='malformed';HfStop 'refused' 'client-frame'}
if($sm.Groups[5].Value -cne $S.Ack){$F.peerFrame='ack';HfStop 'refused' 'client-ack'}
HfMark 't_suspended'
$hc=HfPull $sm.Groups[3].Value;$htt=HfPull $sm.Groups[4].Value
if($hc -eq $Z -or $htt -eq $Z){HfStop 'refused' 'client-pull'}
$Cand=@{P=$hc;T=$htt;Pid=$sm.Groups[1].Value;Ct=$null}
$r=HfClientAdmit $Cand $sm.Groups[2].Value;if($r){HfStop 'refused' ('client-'+$r)}
$Cli=$Cand;$S.Cli=$Cli;$F.clientAdmitted='1'
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfPeer;if($r){HfStop 'refused' $r}
$F.clientPid=$Cli.Pid;$F.clientCt=$Cli.Ct;HfMark 't_client'
$S.CtlPhase='decide'
HfRec 'CLIENT' ('pid='+$Cli.Pid+' creation='+$Cli.Ct+' t='+$F.t_client)
if($Scenario -ceq 'pty-forgery'){try{$fb=[Text.Encoding]::ASCII.GetBytes('GRANT '+$Nonce+' seq=1 pid='+$Cli.Pid+' ct='+$Cli.Ct+' token='+('0'*32)+[char]13+'LOC '+$Nonce+' '+('e'*64)+[char]13);$S.PtyIn.Write($fb,0,$fb.Length);$S.PtyIn.Flush();$F.ptyForgedIn='1'}catch{HfStop 'failed' 'forge-write'}}
$S.Stage='decide'
[void](HfWait {if((HfAlive $S.Wrap.P) -ne '1'){$S.Lost='peer-lost'}elseif((HfAlive $S.Cli.P) -ne '1'){$S.Lost='client-lost'};$Ctl.Eof -or $null -ne $S.Lost -or $Pf.Eof -or $Pf.Bad -or $Pf.Q.Count -gt 0} $RunEnd)
if($null -ne $S.Lost){HfStop 'refused' $S.Lost}
$r=HfPipeState;if($r){HfStop 'refused' $r}
if(-not $Ctl.Eof -or $null -eq $S.Decision){$F.cause='deadline';HfStop 'cancelled' 'decide'};$F.controlSealed='1'
if($S.Decision -ceq 'veto'){$F.decision='veto';HfStop 'vetoed' 'decide'}
$g=$S.Grant;$F.decision='grant'
if($g.Groups[1].Value -cne '1' -or $g.Groups[2].Value -cne $Cli.Pid -or $g.Groups[3].Value -cne $Cli.Ct){$F.grant='binding';HfStop 'refused' 'grant-binding'}
$S.GrantSeq=1;HfMark 't_granted'
HfRec 'GRANTED' ('t='+$F.t_granted)
if($Scenario -ceq 'peer-lost'){[void]$K::TerminateProcess($Wrap.P,$TermCode);[void]$K::WaitForSingleObject($Wrap.P,(HfLeft $RunEnd))}
$S.Stage='resume'
HfGate 'resume'
$r=HfPeer;if($r){HfStop 'refused' $r}
$r=HfPipeState;if($r){HfStop 'refused' $r}
if((HfAlive $Cli.P) -ne '1'){HfStop 'refused' 'client-lost'}
if($S.ResumeCount -ne 0 -or $S.GrantSeq -ne 1 -or $S.CtlPhase -cne 'decided' -or $g.Groups[2].Value -cne $Cli.Pid -or $g.Groups[3].Value -cne $Cli.Ct){HfStop 'refused' 'resume-binding'}
HfGate 'resume'
if(-not $Ctl.Eof){$F.control='unsealed';HfStop 'refused' 'control-unsealed'};if($Ctl.Buf.Length -gt 0 -or $Ctl.Q.Count -gt 0){$F.control='residual';HfStop 'refused' 'control-residual'}
$F.clientSuspendEdge=HfSuspendCount $Cli.T;if($F.clientSuspendEdge -ne '1'){HfStop 'refused' 'client-not-suspended'}
if((HfNow) -ge $RunEnd){$F.cause='deadline';HfStop 'cancelled' 'resume'}
$S.ResumeAttempted=$true;$F.clientResumeAttempted='1'
$prev=-2;try{$prev=$K::ResumeThread($Cli.T)}catch{$prev=-2}
$S.ResumeCount++;$F.clientResumePrev=[string]$prev
if($prev -ne 1){HfStop 'uncertain' 'client-resume'}
$S.Resumed=$true;HfMark 't_resumed'
HfRec 'RESUMED' ('t='+$F.t_resumed)
$DemoEnd=(HfNow)+$DemoMs
$S.Stage='client-exit'
if(-not (HfWait {$K::WaitForSingleObject($Cli.P,0) -eq 0} $DemoEnd)){HfStop 'failed' 'client-exit'}
$ce=[int[]]::new(1);if(-not $K::GetExitCodeProcess($Cli.P,$ce)){HfStop 'failed' 'client-exit-code'}
$F.clientOperand=if($ce[0] -eq $S.Tag){'1'}else{'0'};HfMark 't_clientExit'
if($F.clientOperand -ne '1'){HfStop 'failed' 'client-operand'}
$S.Stage='wrapper-end'
$r=HfPipeState;if($r){if($Pf.ReadFault){HfStop 'failed' 'wrapper-read-fault'};HfStop 'failed' $r}
try{HfPipeSend ('END '+$Nonce)}catch{HfStop 'failed' 'end-send'}
$bl=HfPipeNext $DemoEnd
if($bl -ceq 'BYE'){$F.bye='1'};if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'};if($bl -cne 'BYE'){HfStop 'failed' 'wrapper-bye'}
if(-not (HfWait {$Pf.Eof -or $Pf.Bad -or $Pf.Q.Count -gt 0 -or $Pf.Buf.Length -gt 0} $DemoEnd)){if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'};HfStop 'failed' 'wrapper-eof'}
if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'}
if($Pf.Bad -or $Pf.Q.Count -gt 0 -or $Pf.Buf.Length -gt 0){$F.peerFrame='trailing';HfStop 'failed' 'wrapper-bye-trailing'}
if(-not $Pf.Eof -or $Pf.Bad -or $Pf.ReadFault){HfStop 'failed' 'wrapper-eof'};$F.wrapEof='1'
if(-not (HfWait {$K::WaitForSingleObject($Wrap.P,0) -eq 0} $DemoEnd)){HfStop 'failed' 'wrapper-exit'}
$we=[int[]]::new(1);if($K::GetExitCodeProcess($Wrap.P,$we)){$F.wrapExit=[string]$we[0]}else{$F.wrapExit='x'}
HfCtl 'complete';if($Ctl.Buf.Length -gt 0){$F.control='residual';HfStop 'failed' 'control-residual'}
$F.resumed='1';$F.resumeCount=[string]$S.ResumeCount
if(HfTeardown){HfExit 'completed' 'settled' 0}
HfExit 'unsettled' 'teardown' ($FailBase+3)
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

/** Case-insensitively sorted Unicode environment block, double-NUL terminated. */
function environmentBlock(env: Readonly<Record<string, string>>): string {
  const entries = Object.entries(env).sort(([a], [b]) => {
    const left = a.toUpperCase();
    const right = b.toUpperCase();
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const [name, value] of entries) {
    if (name.length === 0 || /[\u0000=]/u.test(name) || value.includes("\u0000")) throw new Error("environment entry malformed");
  }
  return `${entries.map(([name, value]) => `${name}=${value}`).join("\u0000")}\u0000\u0000`;
}

/** One validated helper launch: what Node spawns and the one startup frame it writes. It never contains a locator or grant. */
export interface WindowsConptyPrivateHandoffLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly source: string;
  readonly sourceSha256: string;
  readonly startupFrame: Buffer;
  readonly env: Readonly<Record<string, string>>;
  /** The wrapper source as rendered by Node (the helper substitutes only its own PID and creation). */
  readonly wrapperSource: string;
  /** The client's arguments before its final operand. */
  readonly clientArgs: string;
  /** The client's fixed one-line program, written to its private stdin. */
  readonly clientProgram: string;
}

export interface WindowsConptyPrivateHandoffLaunchInput {
  readonly powershellPath: string;
  readonly scenario: WindowsConptyPrivateHandoffScenario;
  /** Absolute attempt deadline (launch through client resume) on the shared performance counter, in ms. */
  readonly counterDeadlineMs: number;
  readonly nonce: string;
  /** `prg-hof1-<32 hex>`: the pipe's random rendezvous name (not a secret; access is by DACL and kernel peer identity). */
  readonly pipeName: string;
  /** The helper's spawn environment; the wrapper and client receive exactly the same block. */
  readonly env: Readonly<Record<string, string>>;
}

/** Render the helper, wrapper, impostor, and client; throws (rendering nothing) for any malformed input. Takes no locator. */
export function buildWindowsConptyPrivateHandoffLaunch(input: WindowsConptyPrivateHandoffLaunchInput): WindowsConptyPrivateHandoffLaunch {
  const powershellPath = validatePowerShellPath(input.powershellPath);
  const { scenario, counterDeadlineMs, nonce, pipeName, env } = input;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("nonce must be 32 lowercase hex");
  if (typeof pipeName !== "string" || !PIPE_PATTERN.test(pipeName)) throw new Error("pipe name malformed");
  if (!(WINDOWS_CONPTY_PRIVATE_HANDOFF_SCENARIOS as readonly string[]).includes(scenario)) throw new Error("unknown scenario");
  if (typeof counterDeadlineMs !== "number" || !Number.isFinite(counterDeadlineMs) || counterDeadlineMs <= 0) {
    throw new Error("counter deadline malformed");
  }
  if (env === null || typeof env !== "object") throw new Error("environment missing");
  const cwd = win32.dirname(powershellPath);
  const clientProgram = render(WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TEMPLATE, {
    BAD: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_BAD_OPERAND),
    DOMAIN: CLIENT_DOMAIN,
    TAG_BASE: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TAG_BASE),
  });
  if (/[\r\n]/u.test(clientProgram)) throw new Error("client program must be one line");
  const clientArgs = WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_ARGS;
  const wrapperSource = render(WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_TEMPLATE, {
    NONCE: nonce,
    PIPE: pipeName,
    MODE: WRAPPER_MODES[scenario] ?? "exact",
    PS: utf16Base64(powershellPath),
    CWD: utf16Base64(cwd),
    CLI_ARGS: utf16Base64(clientArgs),
    CLI_PROG: utf16Base64(clientProgram),
    TERM: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_TERMINATE_CODE),
    FRAME_MAX: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_FRAME_MAX),
    ACK_DOMAIN: ACK_DOMAIN,
    LATE_MS: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_LATE_MS),
  });
  const impostorSource = render(WINDOWS_CONPTY_PRIVATE_HANDOFF_IMPOSTOR_TEMPLATE, { PIPE: pipeName });
  for (const [label, text, marks] of [["wrapper", wrapperSource, ["@@SRV_PID@@", "@@SRV_CT@@"]], ["impostor", impostorSource, ["@@WRAP_PID@@"]]] as const) {
    if (!/^[\t\n\r -~]+$/u.test(text)) throw new Error(`${label} source malformed`);
    for (const mark of marks) {
      if (text.split(mark).length !== 2) throw new Error(`${label} identity mark`);
    }
  }
  // The helper's command line: quoted path + fixed switches + UTF-16 base64 of the substituted wrapper (identity digits add at most 30 characters).
  if (powershellPath.length + 60 + Math.ceil(((wrapperSource.length + 30) * 2) / 3) * 4 > 32_766) throw new Error("wrapper command line too long");
  const source = render(WINDOWS_CONPTY_PRIVATE_HANDOFF_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE),
    TERM_CODE: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_TERMINATE_CODE),
    SCENARIO: scenario,
    DEADLINE_MS: counterDeadlineMs.toFixed(3),
    DEMO_MS: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_DEMO_MS),
    CLEANUP_MS: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_CLEANUP_MS),
    REPORT_MS: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_REPORT_MS),
    FRAME_MAX: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_FRAME_MAX),
    TAG_BASE: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TAG_BASE),
    PIPE: pipeName,
    PS: utf16Base64(powershellPath),
    CWD: utf16Base64(cwd),
    WRAP_SRC: Buffer.from(wrapperSource, "utf8").toString("base64"),
    IMP_SRC: Buffer.from(impostorSource, "utf8").toString("base64"),
    ENV: Buffer.from(environmentBlock(env), "utf16le").toString("base64"),
    ROWS: String(PTY_ROWS),
    COLS: String(PTY_COLS),
    ACK_DOMAIN: ACK_DOMAIN,
    CLIENT_DOMAIN: CLIENT_DOMAIN,
    CLI_ARGS: utf16Base64(clientArgs),
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_CONPTY_PRIVATE_HANDOFF_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const bootstrap = render(WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_CONPTY_PRIVATE_HANDOFF_FAIL_BASE),
    HEAD_LEN: String(BOOT_HEADER_BYTES),
    FRAME_MS: String(STARTUP_FRAME_MS),
    MAX_SRC: String(MAX_SOURCE_BYTES),
    SRC_LEN: String(source.length),
    SRC_SHA: sourceSha256,
  });
  return Object.freeze({
    file: powershellPath,
    args: Object.freeze(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", utf16Base64(bootstrap)]),
    cwd,
    source,
    sourceSha256,
    startupFrame: Buffer.concat([Buffer.from(header, "ascii"), Buffer.from(source, "ascii")]),
    env: Object.freeze({ ...env }),
    wrapperSource,
    clientArgs,
    clientProgram,
  });
}

/* ------------------------------------------------------------ classification */

export type WindowsConptyPrivateHandoffTag = "BOOT" | "HELD" | "PEER" | "LOCATED" | "CLIENT" | "GRANTED" | "RESUMED" | "FINAL";

/** One parsed helper record. */
export interface WindowsConptyPrivateHandoffRecord {
  readonly tag: WindowsConptyPrivateHandoffTag;
  readonly facts: Readonly<Record<string, string>>;
}

const RECORD_TAGS: ReadonlySet<string> = new Set(["BOOT", "HELD", "PEER", "LOCATED", "CLIENT", "GRANTED", "RESUMED", "FINAL"]);
/** The only order progress records can appear in; every transcript's progress is a prefix of it. */
const PROGRESS_ORDER = ["BOOT", "HELD", "PEER", "LOCATED", "CLIENT", "GRANTED", "RESUMED"] as const;
/** The FINAL fact each progress record's `t` must equal. */
const PROGRESS_MARK: Readonly<Record<string, string>> = Object.freeze({
  BOOT: "t_boot", HELD: "t_held", PEER: "t_peer", LOCATED: "t_located", CLIENT: "t_client", GRANTED: "t_granted", RESUMED: "t_resumed",
});
/** The facts each progress record carries besides `t`, and the FINAL fact each must equal. */
const PROGRESS_FACTS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  BOOT: {}, HELD: { pid: "wrapPid", creation: "wrapCt" }, PEER: { pid: "peerPid" }, LOCATED: {},
  CLIENT: { pid: "clientPid", creation: "clientCt" }, GRANTED: {}, RESUMED: {},
});
const FACT_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/u;
const FACT_VALUE = /^[0-9A-Za-z.:-]{1,64}$/u;

/** Parse one stdout line (without its `\n`) for `nonce`; `undefined` for anything outside the closed grammar. */
export function parseWindowsConptyPrivateHandoffRecord(line: string, nonce: string): WindowsConptyPrivateHandoffRecord | undefined {
  const match = /^PRG-HOF1 ([0-9a-f]{32}) ([A-Z]{4,7}) (.*)$/u.exec(line);
  if (match === null || match[1] !== nonce || !RECORD_TAGS.has(match[2]!)) return undefined;
  const facts: Record<string, string> = {};
  for (const token of match[3]!.split(" ")) {
    const at = token.indexOf("=");
    if (at <= 0) return undefined;
    const key = token.slice(0, at);
    const value = token.slice(at + 1);
    if (!FACT_KEY.test(key) || !FACT_VALUE.test(value) || Object.prototype.hasOwnProperty.call(facts, key)) return undefined;
    facts[key] = value;
  }
  const tag = match[2] as WindowsConptyPrivateHandoffTag;
  if (tag !== "FINAL") {
    const allowed = new Set(["t", ...Object.keys(PROGRESS_FACTS[tag]!)]);
    if (Object.keys(facts).length !== allowed.size || Object.keys(facts).some((key) => !allowed.has(key))) return undefined;
    // Progress values are typed here, before any record can reach the owner callback.
    if (!/^[0-9]{1,16}(?:\.[0-9]{1,3})?$/u.test(facts.t!)) return undefined;
    if (allowed.has("pid") && !/^[1-9][0-9]{0,9}$/u.test(facts.pid!)) return undefined;
    if (allowed.has("creation") && !/^[1-9][0-9]{0,19}$/u.test(facts.creation!)) return undefined;
  }
  return Object.freeze({ tag, facts: Object.freeze(facts) });
}

export type WindowsConptyPrivateHandoffKind =
  | "completed" | "vetoed" | "refused" | "cancelled" | "failed" | "not-created" | "unsettled" | "uncertain" | "spawn-uncertain";

/** What Node did with the owner's decision. */
export type WindowsConptyPrivateHandoffNodeDecision =
  | "none" | "grant" | "veto" | "owner-error" | "late" | "late-forced" | "cancelled";

/** Latencies on Node's counter, in ms from the helper spawn call. */
export interface WindowsConptyPrivateHandoffTiming {
  readonly bootMs?: number;
  readonly pipeMs?: number;
  readonly ptyMs?: number;
  readonly heldMs?: number;
  readonly wrapResumedMs?: number;
  readonly connectedMs?: number;
  readonly peerMs?: number;
  readonly helloMs?: number;
  readonly locatedMs?: number;
  readonly suspendedMs?: number;
  readonly clientMs?: number;
  readonly grantedMs?: number;
  readonly resumedMs?: number;
  readonly clientExitMs?: number;
  readonly settledMs?: number;
  readonly closeMs?: number;
  /** Node: CLIENT record observed to decision frame written. */
  readonly decisionMs?: number;
}

export interface WindowsConptyPrivateHandoffReceipt {
  readonly kind: WindowsConptyPrivateHandoffKind;
  readonly stage: string;
  /** FINAL facts (closed grammar, never a locator or token); empty when no FINAL record was accepted. */
  readonly facts: Readonly<Record<string, string>>;
  readonly timing: WindowsConptyPrivateHandoffTiming;
  /** What Node did with the owner's decision. */
  readonly decision: WindowsConptyPrivateHandoffNodeDecision;
  /** Whether Node wrote a GRANT frame (a later missing verdict is then `uncertain`, never `unsettled`). */
  readonly grantSent: boolean;
  /** Why Node itself refused the helper's report, if it did. */
  readonly nodeRefusal?: string;
  /** Set on Node-side terminations: whether the owned helper's close was then observed in the bounded interval. */
  readonly helperClosed?: boolean;
}

const SETTLEMENT_KEYS = ["jobEmpty", "pipeClosed", "pipeIoSettled", "pcClosed", "ptyEof", "handlesClosed"] as const;

function settlementComplete(facts: Readonly<Record<string, string>>): boolean {
  const reachedPty = facts.conpty === "system" || facts.wrapPid !== undefined;
  return SETTLEMENT_KEYS.every((key) => facts[key] === "1"
    || (!reachedPty && (key === "pcClosed" || key === "ptyEof") && facts[key] === "na"))
    && facts.clientTerminated !== "0";
}

/**
 * A `not-created` stop after resource acquisition (the owned job onward, but
 * before any process exists) must still have run the checked teardown: the job
 * witnessed empty, every handle close checked, the pipe and pseudoconsole
 * closed (or never made), the pseudoconsole drained, and no direct process
 * termination. Without acquisition no settlement fact may appear at all.
 */
function notCreatedSettled(facts: Readonly<Record<string, string>>): boolean {
  if (facts.wrapPid !== undefined || facts.resumed !== undefined || facts.clientTerminated !== undefined) return false;
  if (facts.acquired !== "1") {
    return facts.acquired === undefined && SETTLEMENT_KEYS.every((key) => facts[key] === undefined);
  }
  const madePty = facts.conpty === "system";
  const closedOrNever = (key: string, made: boolean): boolean => facts[key] === "1" || (!made && facts[key] === "na");
  return facts.jobEmpty === "1" && facts.handlesClosed === "1"
    && closedOrNever("pipeClosed", madePty) && facts.pipeIoSettled === facts.pipeClosed
    && closedOrNever("pcClosed", madePty) && closedOrNever("ptyEof", madePty);
}

function completedDemonstration(facts: Readonly<Record<string, string>>): boolean {
  return facts.resumed === "1" && facts.resumeCount === "1"
    && facts.clientResumeAttempted === "1" && facts.clientResumePrev === "1"
    && facts.clientOperand === "1"
    && facts.peerSame === "1" && facts.peerCtMatch === "1" && facts.peerPid === facts.wrapPid
    && facts.locSent === "1" && facts.decision === "grant"
    && facts.clientSuspendCount === "1" && facts.clientSuspendEdge === "1"
    && facts.clientCmdline === "1" && facts.clientAdmitted === "1" && facts.wrapEof === "1" && facts.controlSealed === "1"
    && facts.bye === "1" && facts.wrapExit === String(WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_EXIT.ok)
    && facts.pipeInherit === "0";
}

function timingFrom(
  facts: Readonly<Record<string, string>>,
  progress: ReadonlyMap<string, number>,
  spawnAtMs: number,
  closeAtMs: number | undefined,
  decisionMs: number | undefined,
): WindowsConptyPrivateHandoffTiming {
  const at = (key: string): number | undefined => {
    const raw = facts[key];
    const value = raw === undefined ? progress.get(key) : Number(raw);
    return value === undefined || !Number.isFinite(value) ? undefined : Math.round((value - spawnAtMs) * 10) / 10;
  };
  return Object.freeze({
    bootMs: at("t_boot"),
    pipeMs: at("t_pipe"),
    ptyMs: at("t_pty"),
    heldMs: at("t_held"),
    wrapResumedMs: at("t_wrapResumed"),
    connectedMs: at("t_connected"),
    peerMs: at("t_peer"),
    helloMs: at("t_hello"),
    locatedMs: at("t_located"),
    suspendedMs: at("t_suspended"),
    clientMs: at("t_client"),
    grantedMs: at("t_granted"),
    resumedMs: at("t_resumed"),
    clientExitMs: at("t_clientExit"),
    settledMs: at("t_settled"),
    closeMs: closeAtMs === undefined ? undefined : Math.round((closeAtMs - spawnAtMs) * 10) / 10,
    decisionMs: decisionMs === undefined ? undefined : Math.round(decisionMs * 10) / 10,
  });
}

/**
 * Why the progress records before FINAL contradict the FINAL outcome, or
 * `undefined` when they agree: a gap-free prefix of {@linkcode PROGRESS_ORDER},
 * each `t` equal to its FINAL mark and non-decreasing, each identity equal to
 * the FINAL fact, and the kind bounds the prefix.
 */
function progressSequenceRefusal(
  progress: readonly WindowsConptyPrivateHandoffRecord[],
  facts: Readonly<Record<string, string>>,
  kind: string,
): string | undefined {
  if (progress.length > PROGRESS_ORDER.length || progress.some((record, index) => record.tag !== PROGRESS_ORDER[index])) return "sequence";
  let previous = -Infinity;
  for (const record of progress) {
    const t = record.facts.t;
    const at = Number(t);
    if (t === undefined || !Number.isFinite(at) || facts[PROGRESS_MARK[record.tag]!] !== t || at < previous) return "sequence-time";
    previous = at;
    for (const [key, finalKey] of Object.entries(PROGRESS_FACTS[record.tag]!)) {
      if (record.facts[key] !== facts[finalKey]) return `sequence-${record.tag.toLowerCase()}`;
    }
  }
  const tags = new Set(progress.map((record) => record.tag));
  const marked = (tag: string): boolean => facts[PROGRESS_MARK[tag]!] !== undefined;
  // Every mark after BOOT is written immediately before its record (BOOT's mark precedes the helper's image check).
  for (const tag of PROGRESS_ORDER) {
    if (tag !== "BOOT" && tags.has(tag) !== marked(tag)) return `sequence-${tag.toLowerCase()}`;
  }
  if (tags.has("HELD") !== (facts.wrapPid !== undefined)) return "sequence-held";
  if (tags.has("LOCATED") !== (facts.locSent === "1")) return "sequence-located";
  if (tags.has("CLIENT") !== (facts.clientPid !== undefined)) return "sequence-client";
  if (tags.has("GRANTED") && facts.decision !== "grant") return "sequence-granted";
  if (tags.has("RESUMED") !== (facts.resumed === "1")) return "sequence-resumed";
  if (facts.clientResumeAttempted === "1" && !tags.has("GRANTED")) return "sequence-resumed";
  if (facts.resumed === "1" && (facts.clientResumePrev !== "1" || facts.resumeCount !== "1")) return "sequence-resumed";
  if (facts.resumeCount !== undefined && facts.resumeCount !== "0" && facts.resumeCount !== "1") return "sequence-resumed";
  switch (kind) {
    case "not-created":
      return progress.length <= 1 && facts.resumed === undefined ? undefined : "sequence-kind";
    case "completed":
      return progress.length === PROGRESS_ORDER.length ? undefined : "sequence-kind";
    case "vetoed":
      return progress.length === PROGRESS_ORDER.indexOf("CLIENT") + 1 ? undefined : "sequence-kind";
    case "refused":
      return tags.has("RESUMED") || facts.clientResumeAttempted !== undefined ? "sequence-kind" : undefined;
    case "uncertain":
      return tags.has("RESUMED") ? "sequence-kind" : undefined;
    default:
      return undefined;
  }
}

/** Facts Node observed about one finished helper. */
export interface WindowsConptyPrivateHandoffExit {
  readonly stdout: Buffer;
  readonly code: number | null;
  readonly signal: string | null;
  readonly nonce: string;
  readonly spawnAtMs: number;
  readonly closeAtMs?: number;
  /** Secrets that must never appear in the transcript (the locator and any written token). */
  readonly secrets?: readonly string[];
  readonly decision?: WindowsConptyPrivateHandoffNodeDecision;
  readonly grantSent?: boolean;
  readonly decisionMs?: number;
}

/**
 * Classify one closed helper. Only an exact record sequence with the matching
 * nonce, exactly one trailing FINAL, the paired exit code, complete settlement
 * facts, no secret in the transcript, and kind-specific facts counts. When a
 * grant was written, every non-verdict is `uncertain` (never `unsettled`).
 * Never throws.
 */
export function classifyWindowsConptyPrivateHandoffExit(exit: WindowsConptyPrivateHandoffExit): WindowsConptyPrivateHandoffReceipt {
  const empty: Readonly<Record<string, string>> = Object.freeze({});
  const decision = exit.decision ?? "none";
  const grantSent = exit.grantSent === true;
  const refuse = (nodeRefusal: string, kind: WindowsConptyPrivateHandoffKind = "unsettled", facts = empty): WindowsConptyPrivateHandoffReceipt =>
    Object.freeze({ kind: grantSent && kind !== "not-created" ? "uncertain" : kind, stage: "node", facts, timing: Object.freeze({}), decision, grantSent, nodeRefusal });
  try {
    const { stdout, code, signal, nonce, spawnAtMs, closeAtMs } = exit;
    if (!Buffer.isBuffer(stdout)) return refuse("stdout");
    if (stdout.length === 0) {
      return signal === null && typeof code === "number"
        && code >= WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOT_FAIL_MIN && code <= WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOT_FAIL_MAX
        ? refuse("bootstrap", "not-created")
        : refuse("no-record", "spawn-uncertain");
    }
    if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) return refuse("bytes");
    const text = stdout.toString("ascii");
    for (const secret of exit.secrets ?? []) {
      if (secret.length > 0 && text.includes(secret)) return refuse("secret-in-transcript");
    }
    if (!text.endsWith("\n")) return refuse("unterminated");
    const records: WindowsConptyPrivateHandoffRecord[] = [];
    for (const line of text.slice(0, -1).split("\n")) {
      const record = parseWindowsConptyPrivateHandoffRecord(line, nonce);
      if (record === undefined) return refuse("record");
      records.push(record);
    }
    const final = records[records.length - 1]!;
    if (final.tag !== "FINAL" || records.slice(0, -1).some((record) => record.tag === "FINAL")) return refuse("final");
    if (signal !== null) return refuse("signal");
    const facts = final.facts;
    const kind = facts.kind as keyof typeof WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT | undefined;
    const stage = facts.stage;
    if (kind === undefined || stage === undefined || !Object.prototype.hasOwnProperty.call(WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT, kind)) {
      return refuse("kind");
    }
    if (code !== WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT[kind]) return refuse("exit-code", "unsettled", facts);
    const progress = new Map<string, number>();
    for (const record of records) {
      const t = Number(record.facts.t);
      if (record.facts.t !== undefined && Number.isFinite(t)) progress.set(`t_${record.tag.toLowerCase()}`, t);
    }
    const timing = timingFrom(facts, progress, spawnAtMs, closeAtMs, exit.decisionMs);
    const receipt = (k: WindowsConptyPrivateHandoffKind): WindowsConptyPrivateHandoffReceipt =>
      Object.freeze({ kind: k, stage, facts, timing, decision, grantSent });
    if (kind !== "unsettled") {
      const sequence = progressSequenceRefusal(records.slice(0, -1), facts, kind);
      if (sequence !== undefined) return refuse(sequence, "unsettled", facts);
    }
    // A grant Node never wrote cannot have been consumed; a consumed grant must be one Node wrote.
    if (facts.decision === "grant" && !grantSent) return refuse("grant-unsent", "unsettled", facts);
    const zeroResume = facts.resumed === "0" && facts.clientResumeAttempted === undefined && (facts.resumeCount ?? "0") === "0";
    switch (kind) {
      case "not-created":
        return notCreatedSettled(facts) ? receipt("not-created") : refuse("not-created-facts", "unsettled", facts);
      case "unsettled":
        return receipt(grantSent ? "uncertain" : "unsettled");
      case "uncertain":
        return receipt("uncertain");
      case "completed":
        if (stage !== "settled" || !grantSent || !settlementComplete(facts) || !completedDemonstration(facts)) {
          return refuse("completed-facts", "unsettled", facts);
        }
        return receipt("completed");
      case "vetoed":
        if (!zeroResume || facts.decision !== "veto" || facts.clientPid === undefined || !settlementComplete(facts)) {
          return refuse("vetoed-facts", "unsettled", facts);
        }
        return receipt("vetoed");
      case "refused":
        if (!zeroResume || !settlementComplete(facts)) return refuse("refused-facts", "unsettled", facts);
        return receipt("refused");
      case "cancelled":
      case "failed":
        if (!settlementComplete(facts)) return refuse(`${kind}-facts`, "unsettled", facts);
        if (facts.resumed === "1" ? facts.clientResumePrev !== "1" : !zeroResume) return refuse(`${kind}-facts`, "unsettled", facts);
        return receipt(kind);
      default:
        return refuse("kind");
    }
  } catch {
    return refuse("exception");
  }
}

/* ------------------------------------------------------------------ runner */

export type WindowsConptyPrivateHandoffDecision = "grant" | "veto";

/** The one typed suspended client the helper reported (kernel facts from the pulled handle). */
export interface WindowsConptyPrivateHandoffClientReport {
  readonly clientPid: string;
  readonly clientCreation: string;
  /** Node counter ms since the spawn call when the report was observed. */
  readonly sinceSpawnMs: number;
  /** Absolute deadline on the shared performance counter (ms) after which no grant is accepted. */
  readonly deadlineCounterMs: number;
}

export interface WindowsConptyPrivateHandoffOwnerControl {
  /** Aborted when the attempt is cancelled, times out, or ends before the owner answers. */
  readonly signal: AbortSignal;
}

/**
 * The explicit source owner: called exactly once, after the `CLIENT` report,
 * and only then. Anything but `"grant"` (including a throw or rejection) is a
 * veto; an answer at or after the absolute deadline is never written as a grant.
 */
export type WindowsConptyPrivateHandoffOwner = (
  report: WindowsConptyPrivateHandoffClientReport,
  control: WindowsConptyPrivateHandoffOwnerControl,
) => WindowsConptyPrivateHandoffDecision | Promise<WindowsConptyPrivateHandoffDecision>;

export interface WindowsConptyPrivateHandoffProgress {
  readonly record: WindowsConptyPrivateHandoffRecord;
  /** Node counter ms since the spawn call. */
  readonly sinceSpawnMs: number;
}

export interface WindowsConptyPrivateHandoffRunOptions {
  /** Must equal the host-resolved trusted System32 Windows PowerShell 5.1. */
  readonly powershellPath: string;
  readonly scenario: WindowsConptyPrivateHandoffScenario;
  /** Attempt deadline (helper spawn through client resume), 1..{@linkcode WINDOWS_CONPTY_PRIVATE_HANDOFF_MAX_DEADLINE_MS}. */
  readonly deadlineMs: number;
  /**
   * Optional ABSOLUTE cutoff on the shared monotonic counter (`process.hrtime`, in ms), e.g. a selector's
   * original freshness bound. It can only SHORTEN `deadlineMs`; an already-passed cutoff spawns nothing.
   */
  readonly notAfterCounterMs?: number;
  readonly owner: WindowsConptyPrivateHandoffOwner;
  /** Abort cancels the attempt at the helper's next checkpoint. */
  readonly signal?: AbortSignal;
  /** Observes each progress record as it arrives (synthetic proof instrumentation only). */
  readonly onProgress?: (progress: WindowsConptyPrivateHandoffProgress) => void;
  /** Node watchdog override; may only SHORTEN the default. Synthetic proof instrumentation only. */
  readonly watchdogMs?: number;
}

const counterMs = (): number => Number(process.hrtime.bigint()) / 1e6;

function nodeNotCreated(nodeRefusal: string): Promise<WindowsConptyPrivateHandoffReceipt> {
  return Promise.resolve(Object.freeze({
    kind: "not-created", stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), decision: "none", grantSent: false, nodeRefusal,
  }));
}

/**
 * Run ONE synthetic private-handoff attempt. Off Windows, for any interpreter
 * other than the host-resolved trusted one, with an out-of-range deadline, or
 * when already aborted, nothing is spawned. The synthetic locator is generated
 * here, written only to the helper's private stdin, and never returned.
 */
export function runWindowsConptyPrivateHandoffProof(options: WindowsConptyPrivateHandoffRunOptions): Promise<WindowsConptyPrivateHandoffReceipt> {
  if (process.platform !== "win32") return nodeNotCreated("unsupported-platform");
  const trusted = resolveTrustedSystemPowerShell();
  if (trusted === null || options.powershellPath !== trusted) return nodeNotCreated("untrusted-interpreter");
  const { deadlineMs, notAfterCounterMs, signal, onProgress, owner, scenario } = options;
  if (typeof owner !== "function") return nodeNotCreated("owner");
  if (!Number.isInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > WINDOWS_CONPTY_PRIVATE_HANDOFF_MAX_DEADLINE_MS) {
    return nodeNotCreated("deadline-range");
  }
  if (notAfterCounterMs !== undefined && (typeof notAfterCounterMs !== "number" || !Number.isFinite(notAfterCounterMs) || notAfterCounterMs <= 0)) {
    return nodeNotCreated("deadline-range");
  }
  if (signal?.aborted === true) return nodeNotCreated("aborted");
  const nonce = randomBytes(16).toString("hex");
  const pipeName = `prg-hof1-${randomBytes(16).toString("hex")}`;
  const startMs = counterMs();
  const counterDeadlineMs = Math.min(startMs + deadlineMs, Math.floor(notAfterCounterMs ?? Number.POSITIVE_INFINITY));
  if (counterDeadlineMs <= startMs) return nodeNotCreated("deadline-expired");
  let launch: WindowsConptyPrivateHandoffLaunch;
  try {
    // The reviewed allowlisted helper environment (the same composition the held attach coordinator uses).
    const env = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
    if (env === undefined) return nodeNotCreated("environment");
    launch = buildWindowsConptyPrivateHandoffLaunch({ powershellPath: options.powershellPath, scenario, counterDeadlineMs, nonce, pipeName, env });
  } catch {
    return nodeNotCreated("render");
  }
  const defaultWatchdogMs = deadlineMs + WINDOWS_CONPTY_PRIVATE_HANDOFF_DEMO_MS + 2 * WINDOWS_CONPTY_PRIVATE_HANDOFF_CLEANUP_MS;
  const watchdogMs = options.watchdogMs ?? defaultWatchdogMs;
  if (!Number.isInteger(watchdogMs) || watchdogMs <= 0 || watchdogMs > defaultWatchdogMs) return nodeNotCreated("watchdog-range");
  // The synthetic locator: random, names nothing, generated after rendering so no rendered artifact can contain it.
  const locator = randomBytes(32).toString("hex");
  const secrets: string[] = [locator];

  return new Promise((resolve) => {
    let settled = false;
    let spawned = false;
    let child: ChildProcess;
    let timer: NodeJS.Timeout | undefined;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let pending = "";
    let stdoutFailed = false;
    let closed = false;
    let terminating = false;
    let onTerminatedClose: (() => void) | undefined;
    let decision: WindowsConptyPrivateHandoffNodeDecision = "none";
    let grantSent = false;
    let decisionInputEnded = false;
    let ownerCalled = false;
    let decisionMs: number | undefined;
    const progressSeen: string[] = [];
    let finalSeen = false;
    const ownerAbort = new AbortController();
    const spawnAtMs = counterMs();
    const finish = (receipt: WindowsConptyPrivateHandoffReceipt): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      ownerAbort.abort();
      resolve(receipt);
    };
    const write = (text: string | Buffer): void => {
      try { child.stdin?.write(text); } catch { /* the helper treats a broken stdin as cancellation */ }
    };
    // The decision is the LAST control input: it ends (seals) the private stdin, and the helper resumes only after
    // that EOF, so nothing can trail a grant unseen. After sealing, Node relies on the helper's native verdict.
    const endDecision = (text: string): void => {
      if (settled || terminating || decisionInputEnded) return;
      decisionInputEnded = true;
      try { child.stdin?.end(text); } catch { /* the native verdict or the watchdog decides */ }
    };
    const kill = (): void => {
      // The exact owned ChildProcess only; the helper's death closes its job handle.
      try { child.kill(); } catch { /* the receipt is already unsettled */ }
    };
    const nodeReceipt = (kind: WindowsConptyPrivateHandoffKind, nodeRefusal: string, extra: Partial<WindowsConptyPrivateHandoffReceipt> = {}): WindowsConptyPrivateHandoffReceipt =>
      Object.freeze({
        kind: grantSent && kind !== "not-created" ? "uncertain" : kind,
        stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), decision, grantSent, nodeRefusal, ...extra,
      });
    const terminate = (nodeRefusal: string): void => {
      if (settled || terminating) return;
      terminating = true;
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      ownerAbort.abort();
      kill();
      const give = (helperClosed: boolean): void => finish(nodeReceipt(spawned ? "unsettled" : "spawn-uncertain", helperClosed ? nodeRefusal : `${nodeRefusal}-unclosed`, {
        timing: Object.freeze(closed ? { closeMs: Math.round((counterMs() - spawnAtMs) * 10) / 10 } : {}),
        helperClosed,
      }));
      if (closed) { give(true); return; }
      const closeTimer = setTimeout(() => give(false), WINDOWS_CONPTY_PRIVATE_HANDOFF_WATCHDOG_CLOSE_MS);
      onTerminatedClose = () => { clearTimeout(closeTimer); give(true); };
    };
    function onAbort(): void {
      ownerAbort.abort();
      if (decision === "none") decision = "cancelled";
      if (!decisionInputEnded) write(windowsConptyPrivateHandoffControlFrame({ kind: "cancel", nonce }));
    }
    const grantFor = (clientPid: string, clientCreation: string): string => {
      const token = randomBytes(16).toString("hex");
      secrets.push(token);
      const creation = scenario === "grant-stale" ? (BigInt(clientCreation) + 1n).toString() : clientCreation;
      return windowsConptyPrivateHandoffControlFrame({ kind: "grant", nonce, clientPid, clientCreation: creation, token });
    };
    const onClient = (record: WindowsConptyPrivateHandoffRecord, sinceSpawnMs: number): void => {
      if (ownerCalled) { terminate("client-repeated"); return; }
      ownerCalled = true;
      const clientPid = record.facts.pid!;
      const clientCreation = record.facts.creation!;
      const observedAt = counterMs();
      const report: WindowsConptyPrivateHandoffClientReport = Object.freeze({ clientPid, clientCreation, sinceSpawnMs, deadlineCounterMs: counterDeadlineMs });
      let answer: Promise<WindowsConptyPrivateHandoffDecision>;
      try {
        answer = Promise.resolve(owner(report, Object.freeze({ signal: ownerAbort.signal })));
      } catch {
        answer = Promise.reject(new Error("owner threw"));
      }
      const decide = (value: unknown): void => {
        if (settled || terminating || decision !== "none" || ownerAbort.signal.aborted) return;
        const now = counterMs();
        if (value === "grant" && (now >= counterDeadlineMs || scenario === "grant-late")) {
          if (scenario === "grant-late") {
            // Instrumentation: write the grant anyway once the deadline has passed, so only the helper's own counter refuses it.
            decision = "late-forced";
            const send = (): void => {
              if (settled || terminating) return;
              const grantFrame = grantFor(clientPid, clientCreation);
              grantSent = true;
              decisionMs = counterMs() - observedAt;
              endDecision(grantFrame);
            };
            const wait = Math.max(0, Math.ceil(counterDeadlineMs - counterMs()));
            setTimeout(send, wait);
            return;
          }
          decision = "late";
          decisionMs = now - observedAt;
          write(windowsConptyPrivateHandoffControlFrame({ kind: "cancel", nonce }));
          return;
        }
        if (value === "grant") {
          decision = "grant";
          const grantFrame = grantFor(clientPid, clientCreation);
          grantSent = true;
          decisionMs = counterMs() - observedAt;
          if (scenario === "grant-suffix" || scenario === "grant-replay") {
            // Instrumentation: a short partial frame or a duplicate grant in a SEPARATE later write before EOF.
            write(grantFrame);
            setTimeout(() => endDecision(scenario === "grant-suffix" ? "GRANT" : grantFrame), 75);
          } else {
            endDecision(scenario === "grant-duplicate" ? grantFrame + grantFrame : grantFrame);
          }
          return;
        }
        decision = value === "veto" ? "veto" : "owner-error";
        decisionMs = now - observedAt;
        endDecision(windowsConptyPrivateHandoffControlFrame({ kind: "veto", nonce }));
      };
      // A fault inside the decision writer ends the attempt on the owned-helper path; it is never left unhandled.
      answer.then(decide, () => decide(undefined)).catch(() => terminate("decision"));
    };
    try {
      child = nodeSpawn(launch.file, [...launch.args], {
        ...WINDOWS_CONPTY_PRIVATE_HANDOFF_SPAWN_OPTIONS,
        stdio: [...WINDOWS_CONPTY_PRIVATE_HANDOFF_SPAWN_OPTIONS.stdio],
        cwd: launch.cwd,
        env: { ...launch.env },
      });
    } catch {
      finish(nodeReceipt("spawn-uncertain", "spawn-throw"));
      return;
    }
    if (child.stdin == null || child.stdout == null || child.stderr == null) {
      kill();
      finish(nodeReceipt("spawn-uncertain", "stdio"));
      return;
    }
    timer = setTimeout(() => terminate("watchdog"), watchdogMs);
    child.on("spawn", () => { spawned = true; });
    child.on("error", () => {
      if (!spawned) finish(nodeReceipt("not-created", "spawn-error"));
    });
    child.stdin.on("error", () => { /* the helper's own record decides */ });
    child.stderr.on("error", () => { /* `close` decides */ });
    child.stderr.on("data", () => { /* drained and discarded */ });
    child.stdout.on("error", () => { stdoutFailed = true; });
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > WINDOWS_CONPTY_PRIVATE_HANDOFF_MAX_STDOUT_BYTES) {
        terminate("oversized");
        return;
      }
      if (terminating) return;
      chunks.push(chunk);
      pending += chunk.toString("latin1");
      let at: number;
      while ((at = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        const record = parseWindowsConptyPrivateHandoffRecord(line, nonce);
        // The live parser drives the owner callback, so it is as strict as the classifier: anything outside the grammar ends the attempt.
        if (record === undefined) { terminate("record"); return; }
        // FINAL is terminal: nothing after it may reach the owner (the exit classifier refuses it too).
        if (finalSeen) { terminate("record-after-final"); return; }
        if (record.tag === "FINAL") { finalSeen = true; continue; }
        if (progressSeen.length >= PROGRESS_ORDER.length || PROGRESS_ORDER[progressSeen.length] !== record.tag) { terminate("record-order"); return; }
        progressSeen.push(record.tag);
        const sinceSpawnMs = counterMs() - spawnAtMs;
        if (onProgress !== undefined) {
          try { onProgress(Object.freeze({ record, sinceSpawnMs })); } catch { /* observer only */ }
        }
        if (record.tag === "CLIENT") onClient(record, sinceSpawnMs);
      }
    });
    child.on("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
      closed = true;
      if (terminating) { onTerminatedClose?.(); return; }
      if (settled) return;
      if (!spawned) {
        finish(nodeReceipt("not-created", "never-spawned"));
        return;
      }
      if (stdoutFailed || !child.stdout!.readableEnded) {
        finish(nodeReceipt("unsettled", "stdout"));
        return;
      }
      finish(classifyWindowsConptyPrivateHandoffExit({
        stdout: Buffer.concat(chunks),
        code,
        signal: closeSignal,
        nonce,
        spawnAtMs,
        closeAtMs: counterMs(),
        secrets,
        decision,
        grantSent,
        decisionMs,
      }));
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    write(launch.startupFrame);
    const locatorFrame = windowsConptyPrivateHandoffControlFrame({ kind: "locator", nonce, locator });
    write(scenario === "locator-duplicate" ? locatorFrame + locatorFrame : locatorFrame);
    if (scenario === "grant-early") {
      // Instrumentation: a well-formed grant written before any client was reported.
      write(windowsConptyPrivateHandoffControlFrame({ kind: "grant", nonce, clientPid: "4", clientCreation: "1", token: randomBytes(16).toString("hex") }));
    }
    if (signal?.aborted === true) onAbort();
  });
}
