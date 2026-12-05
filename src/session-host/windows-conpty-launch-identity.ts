/**
 * Inert launch-time Windows ConPTY wrapper IDENTITY boundary (synthetic proof).
 *
 * ## What this module is (and is not)
 *
 * A narrowly scoped, inert proof boundary for one question the held attach
 * work left open: can a trusted launcher hold the wrapper's REAL process object
 * from creation and hand an exact, typed, low-rights duplicate of it to a
 * separate owned process, by kernel handle and never by PID? Nothing in the
 * launcher, main, instances, coordinator, attach client, host composition, or
 * any provider imports it; only its directed tests construct it. It launches
 * only an inert synthetic wrapper (the trusted System32 Windows PowerShell 5.1
 * running a fixed nonce-exit loop) and an inert synthetic witness, and carries
 * no selector, grant, route, configuration, or GO/veto protocol.
 *
 * ## Why a new boundary (the refusal it answers)
 *
 * The bundled node-pty session (`useConptyDll: true`) exposes the wrapper only
 * as `pty.pid`, a number that is 0 when `spawn()` returns and becomes valid
 * only after the output pipe connects; no typed process handle reaches
 * JavaScript. The owned diagnostic
 * (`tests/windows-conpty-wrapper-identity/wrapper-identity.test.ts`) could
 * establish the owner's handle identity only by scanning the system handle
 * table, which is a diagnostic, never a product identity. This module instead
 * owns the pseudoconsole itself and keeps the `hProcess` that `CreateProcessW`
 * returned.
 *
 * ## Mechanism (documented stock components only)
 *
 * Node spawns the host-resolved trusted System32 Windows PowerShell 5.1 (the
 * anchored interpreter: the path must equal `resolveTrustedSystemPowerShell()`,
 * and the helper re-reads its own image from the kernel and refuses any other)
 * directly: no shell, hidden, not detached, private pipes, the reviewed
 * allowlisted environment with only the host `USERPROFILE`. A fixed
 * `-EncodedCommand` bootstrap refuses anything but FullLanguage, reads exactly
 * one framed source from stdin, pins its length and SHA-256, and dot-sources
 * it. The source defines its P/Invoke table in memory (Reflection.Emit: no
 * Add-Type, no compiler, no file) and, inside one attempt deadline on the shared
 * performance counter:
 *
 * 1. Creates ONE owned job with exactly `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
 *    (read back). Every process it creates is a member from creation
 *    (`PROC_THREAD_ATTRIBUTE_JOB_LIST`), so the helper's death kills them.
 * 2. Creates the WITNESS: the same trusted PowerShell, `CREATE_SUSPENDED |
 *    CREATE_NO_WINDOW`, three private pipes, and a
 *    `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` naming exactly those three child ends
 *    (no other inheritable handle, in particular none of the helper's own
 *    stdio, can reach it). Before resume it requires job membership, the
 *    kernel's image name equal to the trusted path, `GetProcessId` equal to the
 *    creation record's PID, a creation time, and liveness, all read from the
 *    returned `hProcess`.
 * 3. Creates a SYSTEM pseudoconsole (`kernel32!CreatePseudoConsole`, the inbox
 *    ConPTY; see "System versus bundled ConPTY" below) over two private pipes,
 *    then the WRAPPER with `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`,
 *    `CREATE_SUSPENDED`, NOT inheriting handles, `STARTF_USESTDHANDLES` with
 *    null standard handles (so nothing of the helper's leaks; the console
 *    supplies them), and the job list. The same pre-resume admission as the
 *    witness runs on the wrapper's returned `hProcess`; its creation FILETIME is
 *    read from that handle (`GetProcessTimes`), never from a PID or a self-report.
 * 4. TRANSFER: `DuplicateHandle(self, hWrapper, hWitness, ...)` with exactly
 *    `PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE` (`0x101000`), not
 *    inheritable, into the witness through the helper's creation-held witness
 *    handle (no PID is opened anywhere). The helper writes the created handle
 *    value and the expected identity to the witness's private stdin; the witness
 *    reads the facts FROM THAT HANDLE (`GetProcessId`, `GetProcessTimes`,
 *    `WaitForSingleObject(h, 0)`, `GetHandleInformation`, `NtQueryObject`
 *    granted access) and answers on its private stdout. ONE absolute receipt
 *    cutoff is fixed at the transfer instant (before the record and the HOLD
 *    write); every wait checks its cutoff BEFORE polling, and a receipt observed
 *    at or after the cutoff (even one already buffered) is late. Node
 *    recomputes the same rule from the reported transfer/receipt times.
 * 5. PROOF: the helper duplicates the witness's actual handle-table entry back
 *    (`DUPLICATE_SAME_ACCESS`, through the creation-held witness handle) and
 *    requires `CompareObjectHandles(back, hWrapper)` (the very kernel object),
 *    equal PID and creation from both sides, `WAIT_TIMEOUT` liveness from both
 *    sides, exactly `0x101000` granted access from both sides, a
 *    non-inheritable witness entry, and the witness's reported value equal to
 *    the created one. The closed verdict ({@linkcode windowsConptyTransferVerdict})
 *    is recomputed in Node from the reported facts and must agree.
 *    Any refusal revokes the transferred handle inside the witness
 *    (`DUPLICATE_CLOSE_SOURCE` through the held witness handle) and terminates
 *    the never-resumed wrapper.
 * 6. Only an accepted proof resumes the wrapper (previous suspend count exactly
 *    1). The synthetic demonstration then waits for the wrapper's complete
 *    ready line on the pseudoconsole (its self-reported PID is corroboration
 *    only), asks the witness for liveness through its duplicate, sends the exact
 *    nonce exit command through the pseudoconsole input, observes exit code 23
 *    on the HELD handle, has the witness observe the same signalled object and
 *    exit code through its duplicate, and lets the witness close its duplicate
 *    and exit 0.
 * 7. Settlement (every outcome after anything was created): revoke an
 *    outstanding duplicate, terminate the owned job, observe every held process
 *    handle signalled, witness the job empty from the kernel's accounting and
 *    process list on the OWNED job handle (no system enumeration), then close
 *    the pseudoconsole on a dedicated background thread (an emitted IL thunk
 *    over `ClosePseudoConsole`, no PowerShell on that thread) WHILE the main
 *    thread keeps reading its output, so a close that waits for the console
 *    host cannot deadlock on a full output pipe. `pcClosed=1` requires the
 *    close call to have returned and `ptyEof=1` requires EOF, both inside the
 *    cleanup bound; otherwise the outcome is unsettled. Then drain the
 *    witness's pipes to EOF and close every handle (each close checked).
 *
 * ## Scenarios (synthetic proof only)
 *
 * `exact` is the positive proof. The refusal scenarios substitute the handle the
 * helper transfers or delay the witness, and must be refused by the SAME checks:
 * `alternate` (a live, same-image, same-name sibling wrapper), `stale` (an
 * exited earlier same-image instance), `exited` (the true wrapper object, but
 * signalled before proof), `foreign` (a handle to the witness itself),
 * `unknown` (a value that was never duplicated), and `delayed` (a receipt that
 * arrives after the receipt bound), and `buffered-late` (the witness answers at
 * once, its complete receipt line is confirmed read BEFORE the cutoff and left
 * unconsumed, then the helper stalls past the cutoff before its normal receipt
 * poll: the buffered receipt is still late). `flood` resumes an accepted wrapper that floods its
 * console while the helper stops reading, so cancellation tears down against
 * a backed-up output pipe.
 *
 * ## Record sequence
 *
 * Progress records (BOOT, HELD, TRANSFER, VERDICT, RESUMED, READY) are always
 * a gap-free prefix of that order, each time equal to its FINAL mark. Node
 * refuses (unsettled) any missing, repeated, reordered, or contradictory
 * record: identity, remote value, verdict, resume, and ready PID must equal
 * the FINAL facts, and the kind bounds the prefix (completed needs all six;
 * not-created at most BOOT; refused never RESUMED, and VERDICT exactly when
 * refused at `transfer`).
 *
 * ## Cancellation, deadlines, settlement
 *
 * Any byte (or EOF) on the helper's stdin after the startup frame cancels the
 * attempt at the next checkpoint, including inside every bounded wait. Before
 * resume the attempt deadline also stops it. With nothing created the outcome
 * is `not-created`; otherwise the helper settles everything it owns and reports
 * `cancelled` (with `resumed=0|1`). Node's watchdog kills only its own
 * `ChildProcess` (never a PID), then waits a bounded interval to OBSERVE that
 * helper's close; the outcome stays `unsettled` either way and records
 * whether the close was seen. The helper's death closes the job handle, so the
 * kernel kills every member.
 *
 * ## System versus bundled ConPTY (support boundary)
 *
 * This boundary uses the INBOX ConPTY (`kernel32!CreatePseudoConsole`, Windows
 * 10 1809 / build 17763 or later; refused below that). Its console host is the
 * System32 `conhost.exe`, created by the API as a child of the helper, outside
 * the owned job (the public API exposes no handle to it); its settlement
 * evidence is `ClosePseudoConsole` returning plus the output pipe reaching EOF
 * (every write end, including the host's, closed) inside the cleanup bound,
 * with output drained concurrently throughout the close. Whether a given
 * inbox build's close waits for the host is not assumed either way.
 * The shipped session host and the held attach-client boundary use the
 * BUNDLED ConPTY (`conpty.dll` + `OpenConsole.exe` from the pinned
 * `@lydell/node-pty` prebuilds), which differs in rendering features and in
 * its startup primary device-attributes query (`ESC [ c`, about 3 s if
 * unanswered). Loading that DLL into this trusted helper would put an
 * account-writable package image inside the trust anchor without image
 * pinning, so it is deliberately NOT done here. The helper answers any DA1
 * query it observes with one reply (`daSeen`/`daAnswered` facts) because it
 * owns the terminal. A bundled-ConPTY variant would need a separately reviewed
 * image-identity pin of both files before it could replace the inbox host.
 *
 * ## Missing contract (stated, not claimed)
 *
 * The witness stands in for a future pipe helper. Nothing here binds a named
 * pipe peer, moves a selector, or proves a selector-free pre-resume GO; the
 * transfer proves only that an owned process can hold the exact launch-time
 * object with low rights. The self-reported PID on the wrapper's ready line
 * authenticates nothing.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { win32 } from "node:path";

import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import { buildWindowsClaudeVersionEnvironment } from "./native-windows-claude-version-probe";
import { buildWindowsClaudeVersionRunnerHelperEnvironment } from "./native-windows-claude-version-runner";
import { resolveTrustedSystemPowerShell } from "./network/peer-state-windows-permissions";

/* --------------------------------------------------------------- constants */

/** Exit-code base of the helper's reserved range ("PRL\0"). */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE = 0x5052_4c00;

/** Helper exit codes paired with each closed FINAL kind. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT = Object.freeze({
  completed: 0,
  "not-created": WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE + 1,
  refused: WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE + 2,
  unsettled: WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE + 3,
  cancelled: WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE + 4,
  failed: WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE + 5,
} as const);

/** Bootstrap refusals (no source ran, so nothing was created): BASE + 50..59. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_BOOT_FAIL_MIN = WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE + 50;
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_BOOT_FAIL_MAX = WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE + 59;

/** Exit code the helper gives the processes it terminates. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_TERMINATE_CODE = WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE + 0x30;

/** `PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`: the only rights the transferred duplicate carries. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_TRANSFER_ACCESS = 0x0010_1000;

/** The synthetic wrapper's exit code for its exact nonce exit command. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_WRAPPER_EXIT_CODE = 23;

/** Witness receipt bound, measured from the transfer record. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_RECEIPT_MS = 750;
/** The `delayed` scenario's witness delay: strictly past the receipt bound. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_DELAY_MS = 2_000;
/** The `flood` scenario's helper stall after the wrapper starts flooding: no pseudoconsole read, so output backs up. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_FLOOD_STALL_MS = 1_000;
/** After a watchdog termination, how long Node waits to observe the owned helper's close. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_WATCHDOG_CLOSE_MS = 5_000;
/** Post-resume synthetic demonstration bound (wrapper ready, exact exit, witness close). */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_DEMO_MS = 10_000;
/** Helper-side settlement bound after the attempt stops. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_CLEANUP_MS = 5_000;
/** Largest accepted attempt deadline (launch through resume). */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_MAX_DEADLINE_MS = 15_000;
/** Largest accepted helper stdout. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_MAX_STDOUT_BYTES = 64 * 1024;

/** Startup frame magic, followed by 8 decimal digits and `\n`; also the stdout record prefix. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_MAGIC = "PRG-WCI1 ";
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_CONPTY_LAUNCH_IDENTITY_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 64 * 1024;
const STARTUP_FRAME_MS = 10_000;
/** Windows `CreateProcessW` command-line limit, in UTF-16 units including the terminator. */
const MAX_CREATE_PROCESS_COMMAND_LINE = 32_766;
const NONCE_PATTERN = /^[0-9a-f]{32}$/u;
const PTY_COLS = 80;
const PTY_ROWS = 24;

export const WINDOWS_CONPTY_LAUNCH_IDENTITY_SCENARIOS = Object.freeze([
  "exact", "alternate", "stale", "exited", "foreign", "unknown", "delayed", "buffered-late", "flood",
] as const);
export type WindowsConptyLaunchIdentityScenario = typeof WINDOWS_CONPTY_LAUNCH_IDENTITY_SCENARIOS[number];

/** How Node spawns the helper: private pipes, hidden, NOT detached, never through a shell. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ----------------------------------------------------------------- verdict */

/** Closed transfer verdicts, in evaluation order after `accepted`. */
export type WindowsConptyTransferVerdict =
  | "accepted"
  /** The witness's receipt did not arrive inside the receipt bound. */
  | "receipt-late"
  /** The witness's channel broke or answered outside the closed grammar. */
  | "malformed-receipt"
  /** The value names no queryable process handle in the witness (or the duplicate-back failed). */
  | "unknown-handle"
  /** The witness reported a value other than the one the helper created. */
  | "receipt-mismatch"
  /** `CompareObjectHandles` says the witness holds a different kernel object than the held wrapper. */
  | "foreign-object"
  /** PID or creation time differs from the launch-held identity on either side. */
  | "identity-mismatch"
  /** The object is signalled (exited) or its wait failed on either side. */
  | "not-alive"
  /** Granted access is not exactly `PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`. */
  | "access-mismatch"
  /** The witness's handle entry is inheritable. */
  | "inheritable";

const VERDICTS: ReadonlySet<string> = new Set<WindowsConptyTransferVerdict>([
  "accepted", "receipt-late", "malformed-receipt", "unknown-handle", "receipt-mismatch",
  "foreign-object", "identity-mismatch", "not-alive", "access-mismatch", "inheritable",
]);

/**
 * The transfer verdict from reported facts (all decimal strings or `0`/`1`/`x`
 * flags). Mirrors the helper's `LiVerdict` exactly; Node recomputes it and
 * requires agreement. Never throws.
 */
export function windowsConptyTransferVerdict(facts: Readonly<Record<string, string | undefined>>): WindowsConptyTransferVerdict {
  const f = (key: string): string | undefined => {
    const value = facts[key];
    return typeof value === "string" ? value : undefined;
  };
  const access = String(WINDOWS_CONPTY_LAUNCH_IDENTITY_TRANSFER_ACCESS);
  if (f("late") === "1") return "receipt-late";
  // One absolute cutoff fixed at the transfer instant: a receipt observed at or after it is late.
  if (f("received") === "1") {
    const transferAt = Number(f("t_transfer"));
    const receiptAt = Number(f("t_receipt"));
    if (f("t_transfer") === undefined || f("t_receipt") === undefined || !Number.isFinite(transferAt) || !Number.isFinite(receiptAt)
      || receiptAt - transferAt >= WINDOWS_CONPTY_LAUNCH_IDENTITY_RECEIPT_MS) {
      return "receipt-late";
    }
    if (receiptAt < transferAt) return "malformed-receipt";
  }
  if (f("received") !== "1") return "malformed-receipt";
  if (f("witQuery") !== "1" || f("backOk") !== "1") return "unknown-handle";
  if (f("remote") === undefined || f("witValue") !== f("remote")) return "receipt-mismatch";
  if (f("same") !== "1") return "foreign-object";
  const pid = f("wrapPid");
  const creation = f("wrapCt");
  if (pid === undefined || creation === undefined
    || f("backPid") !== pid || f("witPid") !== pid || f("backCt") !== creation || f("witCt") !== creation) {
    return "identity-mismatch";
  }
  if (f("backAlive") !== "1" || f("witAlive") !== "1") return "not-alive";
  if (f("backAccess") !== access || f("witAccess") !== access) return "access-mismatch";
  if (f("witInherit") !== "0") return "inheritable";
  return "accepted";
}

/* ------------------------------------------------------------------ scripts */

/** Fixed command-line bootstrap; placeholders are decimal integers and the source SHA-256. */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function LiBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$LiBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){LiBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){LiBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-WCI1 ([0-9]{8})\n$')
if(-not $BootM.Success){LiBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){LiBootFail 54}
if($BootLen -ne __SRC_LEN__){LiBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){LiBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){LiBootFail 51}
if($BootTask.Result -ne $BootLen){LiBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){LiBootFail 57}
try{$LiBlock=[ScriptBlock]::Create($BootText)}catch{LiBootFail 58}
}catch{LiBootFail 59}
if($null -eq $LiBlock){LiBootFail 59}
$BootText=$null;$BootSrc=$null
. $LiBlock
`;

/**
 * The synthetic wrapper: one complete ready line with its own PID
 * (corroboration only), then an exact ordinal nonce exit (23); EOF exits 24.
 */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_WRAPPER_TEMPLATE = String.raw`
$nl=[string][char]13+[char]10
[Console]::Out.Write('PRG_READY '+'__NONCE__'+' '+$PID+$nl);[Console]::Out.Flush()
while($true){$l=[Console]::In.ReadLine();if($null -eq $l){exit 24};if([string]::Equals($l,'PRG_EXIT_'+'__NONCE__',[StringComparison]::Ordinal)){exit __WRAP_EXIT__}}
`;

/**
 * The `flood` scenario's synthetic wrapper: the same ready line, then on the
 * exact `PRG_FLOOD_<nonce>` console line it writes output without end, so the
 * pseudoconsole output pipe backs up while the helper deliberately stops reading.
 */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_FLOOD_WRAPPER_TEMPLATE = String.raw`
$nl=[string][char]13+[char]10
[Console]::Out.Write('PRG_READY '+'__NONCE__'+' '+$PID+$nl);[Console]::Out.Flush()
$l=[Console]::In.ReadLine();if(-not [string]::Equals($l,'PRG_FLOOD_'+'__NONCE__',[StringComparison]::Ordinal)){exit 25}
$s=('F'*78)+$nl;while($true){[Console]::Out.Write($s)}
`;

/**
 * The synthetic witness. Line protocol on its private stdin, one
 * `PRG-WCW <nonce> <TAG> k=v...` record per answer on its private stdout:
 * `HOLD <value> <pid> <creation> <delayMs>` (exactly once) answers `RECEIPT`
 * with the facts read from that handle value; `CHECK` answers `STATE`;
 * `END 0|1` answers `BYE` (closing its handle only for `1`) and exits 0. EOF or
 * any other line exits nonzero. It opens no process, by PID or otherwise.
 */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_WITNESS_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$N='__NONCE__'
if($PSVersionTable.PSVersion.Major -ne 5 -or [IntPtr]::Size -ne 8){exit 5}
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgLw'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgLw').DefineType('PrgLwK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute];$DC=$DI.GetConstructor([Type[]]@([string]));$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function D([string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$TB.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TJ=[int[]];$TL=[long[]]
D 'kernel32.dll' 'GetProcessId' $TN @($TI)
D 'kernel32.dll' 'GetProcessTimes' $TF @($TI,$TL,$TL,$TL,$TL)
D 'kernel32.dll' 'WaitForSingleObject' $TN @($TI,$TN)
D 'kernel32.dll' 'GetExitCodeProcess' $TF @($TI,$TJ)
D 'kernel32.dll' 'GetHandleInformation' $TF @($TI,$TJ)
D 'kernel32.dll' 'CloseHandle' $TF @($TI)
D 'ntdll.dll' 'NtQueryObject' $TN @($TI,$TN,$TY,$TN,$TJ)
$K=$TB.CreateType()
$In=[Console]::In;$O=[Console]::OpenStandardOutput()
function W([string]$s){$b=[Text.Encoding]::ASCII.GetBytes('PRG-WCW '+$N+' '+$s+[char]10);$O.Write($b,0,$b.Length);$O.Flush()}
function Al([IntPtr]$h){$w=$K::WaitForSingleObject($h,0);if($w -eq 258){return '1'};if($w -eq 0){return '0'};'x'}
W ('READY pid='+$PID)
$H=$null
while($true){
$l=$In.ReadLine();if($null -eq $l){exit 3}
if($l -match '^HOLD ([1-9][0-9]{0,18}) ([1-9][0-9]{0,9}) ([1-9][0-9]{0,19}) ([0-9]{1,5})$'){
if($null -ne $H){exit 4}
$v=[long]$Matches[1];$ep=$Matches[2];$ec=$Matches[3];$dl=[int]$Matches[4]
if($dl -gt 0){[Threading.Thread]::Sleep($dl)}
$H=[IntPtr]$v;$q='1'
$p=[string]$K::GetProcessId($H);if($p -eq '0'){$q='0'}
$c=[long[]]::new(1);$x=[long[]]::new(1);$kk=[long[]]::new(1);$u=[long[]]::new(1)
if($K::GetProcessTimes($H,$c,$x,$kk,$u)){$ct=[string]$c[0]}else{$q='0';$ct='x'}
$al=Al $H;if($al -eq 'x'){$q='0'}
$fl=[int[]]::new(1);if($K::GetHandleInformation($H,$fl)){$ih=[string]($fl[0] -band 1)}else{$q='0';$ih='x'}
$b=[byte[]]::new(56);$r=[int[]]::new(1);if($K::NtQueryObject($H,0,$b,56,$r) -eq 0){$ac=[string][BitConverter]::ToUInt32($b,4)}else{$q='0';$ac='x'}
$mt='0';if($q -eq '1' -and $p -ceq $ep -and $ct -ceq $ec -and $al -eq '1'){$mt='1'}
W ('RECEIPT value='+$v+' pid='+$p+' creation='+$ct+' alive='+$al+' access='+$ac+' inherit='+$ih+' query='+$q+' match='+$mt)
}elseif($l -ceq 'CHECK'){
if($null -eq $H){exit 4}
$al=Al $H;$e=[int[]]::new(1);$ex='x';if($K::GetExitCodeProcess($H,$e)){$ex=[string]$e[0]}
W ('STATE alive='+$al+' exit='+$ex)
}elseif($l -match '^END ([01])$'){
$cl='0';if($Matches[1] -eq '1' -and $null -ne $H){if($K::CloseHandle($H)){$cl='1'}}
W ('BYE closed='+$cl);exit 0
}else{exit 6}
}
`;

/**
 * The helper body; travels only as the startup frame. String data is base64
 * UTF-16LE; every reported value is a token (`[0-9A-Za-z.:-]`). PowerShell 5.1
 * syntax only; no backticks, no dollar-brace, every statement value consumed,
 * and stdout carries only `LiRec` records.
 */
export const WINDOWS_CONPTY_LAUNCH_IDENTITY_SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$TermCode=__TERM_CODE__;$Z=[IntPtr]::Zero
$Scenario='__SCENARIO__';$RunEnd=[double]'__DEADLINE_MS__';$DemoMs=__DEMO_MS__;$CleanupMs=__CLEANUP_MS__;$ReceiptMs=__RECEIPT_MS__;$DelayMs=__DELAY_MS__;$Access=__ACCESS__
$S=@{Created=$false;Maybe=$false;Resumed=$false;Trapped=$false;Stopping=$false;CloseFail=$false;Stage='boot';Job=$Z;Pc=$Z;Wrap=$null;Wit=$null;Alt=$null;PtyIn=$null;PtySt=$null;WitIn=$null;WitRd=$null;WitLine=$null;WitErrFs=$null;WitErrDrain=$null;WitBroken=$false;WitEof=$false;WitGot=$null;Pty=[Text.StringBuilder]::new();Da=0;Remote=0;Revoke=$false}
$F=[ordered]@{}
$Owned=[Collections.Generic.List[IntPtr]]::new();$Mem=[Collections.Generic.List[IntPtr]]::new()
$Freq=[double][Diagnostics.Stopwatch]::Frequency;$Inv=[Globalization.CultureInfo]::InvariantCulture
$LiOut=[Console]::OpenStandardOutput()
$CancelTask=$null;try{$CancelTask=$BootIn.ReadLineAsync()}catch{$CancelTask=$null}
function LiNow{[double][Diagnostics.Stopwatch]::GetTimestamp()/$Freq*1000.0}
function LiStamp{(LiNow).ToString('0.000',$Inv)}
function LiMark([string]$k){$F[$k]=(LiStamp)}
function LiLeft([double]$end){$ms=[Math]::Floor($end-(LiNow));if($ms -le 0){return 0};[int][Math]::Min($ms,600000)}
function LiS([string]$b){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b))}
function LiW([string]$s){,([Text.Encoding]::Unicode.GetBytes($s+[char]0))}
function LiRec([string]$tag,[string]$body){$b=[Text.Encoding]::ASCII.GetBytes('PRG-WCI1 '+$Nonce+' '+$tag+' '+$body+[char]10);$LiOut.Write($b,0,$b.Length);$LiOut.Flush()}
function LiExit([string]$kind,[string]$stage,[int]$code){try{$parts=[Collections.Generic.List[string]]::new();$parts.Add('kind='+$kind);$parts.Add('stage='+$stage);foreach($k in @($F.Keys)){$fv=[string]$F[$k];if($fv.Length -gt 0){$parts.Add([string]$k+'='+$fv)}};LiRec 'FINAL' ($parts -join ' ')}catch{};exit $code}
function LiClose([IntPtr]$h){[void]$Owned.Remove($h);$K::CloseHandle($h)}
function LiCancelled{$null -eq $CancelTask -or $CancelTask.IsCompleted}
$Ps=LiS '__PS__';$PsW=LiW $Ps;$Cwd=LiS '__CWD__';$WrapCmd=LiS '__WRAP_CMD__';$WitCmd=LiS '__WIT_CMD__'
$EnvB=[Convert]::FromBase64String('__ENV__')
function LiWitDrain([double]$end){if($null -eq $S.WitRd){return $true};try{while(-not $S.WitEof){if((LiLeft $end) -le 0){return $false};if($null -eq $S.WitLine){$S.WitLine=$S.WitRd.ReadLineAsync()};if(-not $S.WitLine.IsCompleted){[void]$S.WitLine.Wait((LiLeft $end))};if(-not $S.WitLine.IsCompleted){return $false};$t=$S.WitLine;$S.WitLine=$null;if($t.Status -ne 'RanToCompletion'){return $false};if($null -eq $t.Result){$S.WitEof=$true}}}catch{return $false};$true}
function LiTeardown{$S.Stopping=$true;$end=(LiNow)+$CleanupMs;$ok=$true;try{
if($S.Revoke -and $null -ne $S.Wit){if($K::DuplicateHandle($S.Wit.P,[IntPtr]$S.Remote,$Z,$null,0,$false,1)){$F.revoked='1'}else{$F.revoked='0';$ok=$false};$S.Revoke=$false}
if($S.Job -ne $Z){[void]$K::TerminateJobObject($S.Job,$TermCode)}
foreach($p in @($S.Wrap,$S.Wit,$S.Alt)){if($null -ne $p){if($K::WaitForSingleObject($p.P,(LiLeft $end)) -ne 0){$ok=$false}}}
$acct=[byte[]]::new(48);$ids=[byte[]]::new(8200);$empty=$false
while($S.Job -ne $Z){if($K::QueryInformationJobObject($S.Job,1,$acct,48,$Z) -and $K::QueryInformationJobObject($S.Job,3,$ids,8200,$Z)){if([BitConverter]::ToInt32($acct,40) -eq 0 -and [BitConverter]::ToInt32($ids,0) -eq 0 -and [BitConverter]::ToInt32($ids,4) -eq 0){$empty=$true;break}};if((LiLeft $end) -le 0){break};[Threading.Thread]::Sleep(10)}
$F.jobEmpty=if($empty -or $S.Job -eq $Z){'1'}else{'0'};if($F.jobEmpty -ne '1'){$ok=$false}
$st=$S.PtySt
if($S.Pc -ne $Z){$b0=0;if($null -ne $st){$b0=$st.Bytes};$th=[Threading.Thread]::new($ClosePcStart);$th.IsBackground=$true;$tc=LiNow;$th.Start([object]$S.Pc);$S.Pc=$Z;$joined=$false
while($true){LiPump;if(-not $joined -and $th.Join(0)){$joined=$true;$F.closeMs=((LiNow)-$tc).ToString('0.0',$Inv)};if($joined -and ($null -eq $st -or $st.Eof)){break};if((LiLeft $end) -le 0){break};if($null -ne $st -and -not $st.Eof -and $null -ne $st.Task -and -not $st.Task.IsCompleted){try{[void]$st.Task.Wait([int][Math]::Min((LiLeft $end),10))}catch{}}elseif(-not $joined){[void]$th.Join([int][Math]::Min((LiLeft $end),10))}}
$F.pcClosed=if($joined){'1'}else{'0'};if(-not $joined){$ok=$false};if($null -ne $st){$F.ptyTeardownBytes=[string]($st.Bytes-$b0)}}elseif($null -eq $F.pcClosed){$F.pcClosed='na'}
if($null -ne $S.PtyIn){try{$S.PtyIn.Dispose()}catch{$ok=$false}}
if($null -ne $st){if($st.Eof -and -not $st.Failed -and $F.pcClosed -ne '0'){$F.ptyEof='1';try{$st.Fs.Dispose()}catch{$ok=$false}}else{$F.ptyEof='0';$ok=$false};$F.ptyBytes=[string]$st.Bytes}else{$F.ptyEof='na'}
if($null -ne $S.WitRd){if(LiWitDrain $end){$F.witOutEof='1';try{$S.WitRd.Dispose()}catch{$ok=$false}}else{$F.witOutEof='0';$ok=$false}}else{$F.witOutEof='na'}
if($null -ne $S.WitErrDrain){if($S.WitErrDrain.Wait((LiLeft $end)) -and $S.WitErrDrain.Status -eq 'RanToCompletion'){$F.witErrEof='1';try{$S.WitErrFs.Dispose()}catch{$ok=$false}}else{$F.witErrEof='0';$ok=$false}}else{$F.witErrEof='na'}
if($null -ne $S.WitIn){try{$S.WitIn.Dispose()}catch{}}
$closed=$true;foreach($h in @($Owned.ToArray())){if(-not $K::CloseHandle($h)){$closed=$false}};$Owned.Clear()
foreach($m in @($Mem.ToArray())){[Runtime.InteropServices.Marshal]::FreeHGlobal($m)};$Mem.Clear()
$F.handlesClosed=if($closed -and -not $S.CloseFail){'1'}else{'0'};if($F.handlesClosed -ne '1'){$ok=$false}
}catch{$ok=$false};LiMark 't_settled';$ok -and (LiNow) -lt $end}
function LiStop([string]$kind,[string]$stage){
if(-not $S.Created -and -not $S.Maybe){if($null -eq $F.cause){$F.cause=$kind};LiExit 'not-created' $stage ($FailBase+1)}
if($S.Maybe -and -not $S.Created){[void](LiTeardown);LiExit 'unsettled' 'create-uncertain' ($FailBase+3)}
$F.resumed=if($S.Resumed){'1'}else{'0'}
$code=switch($kind){'refused'{$FailBase+2};'cancelled'{$FailBase+4};'failed'{$FailBase+5};default{$FailBase+3}}
if(LiTeardown){LiExit $kind $stage $code};LiExit 'unsettled' $stage ($FailBase+3)}
function LiGate([string]$stage){if($S.Stopping){return};if(LiCancelled){$F.cause='cancel';LiStop 'cancelled' $stage};if(-not $S.Resumed -and (LiNow) -ge $RunEnd){$F.cause='deadline';LiStop 'cancelled' $stage}}
trap{if($S.Trapped){exit ($FailBase+3)};$S.Trapped=$true;$F.error='unexpected';if($S.Created -or $S.Maybe){[void](LiTeardown);LiExit 'unsettled' 'unexpected' ($FailBase+3)};LiExit 'not-created' 'unexpected' ($FailBase+1)}
if($PSVersionTable.PSVersion.Major -ne 5){LiExit 'not-created' 'ps-version' ($FailBase+1)}
if([IntPtr]::Size -ne 8){LiExit 'not-created' 'bitness' ($FailBase+1)}
$F.osBuild=[string][Environment]::OSVersion.Version.Build
if([Environment]::OSVersion.Version.Major -lt 10 -or [Environment]::OSVersion.Version.Build -lt 17763){LiExit 'not-created' 'conpty-unavailable' ($FailBase+1)}
try{
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgLi'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgLi').DefineType('PrgLiK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute];$DC=$DI.GetConstructor([Type[]]@([string]));$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
$PI=@{}
function LiDef([string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$TB.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)));$PI[$name]=$mb}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TA=[IntPtr[]];$TJ=[int[]];$TL=[long[]];$TV=[Type]::GetType('System.Void');$KD='kernel32.dll'
LiDef $KD 'CreatePipe' $TF @($TA,$TA,$TI,$TN)
LiDef $KD 'SetHandleInformation' $TF @($TI,$TN,$TN)
LiDef $KD 'CreatePseudoConsole' $TN @($TN,$TI,$TI,$TN,$TA)
LiDef $KD 'ClosePseudoConsole' $TV @($TI)
LiDef $KD 'InitializeProcThreadAttributeList' $TF @($TI,$TN,$TN,$TA)
LiDef $KD 'UpdateProcThreadAttribute' $TF @($TI,$TN,$TI,$TI,$TI,$TI,$TI)
LiDef $KD 'DeleteProcThreadAttributeList' $TV @($TI)
LiDef $KD 'CreateProcessW' $TF @($TY,$TY,$TI,$TI,$TF,$TN,$TY,$TY,$TY,$TY)
LiDef $KD 'CreateJobObjectW' $TI @($TI,$TI)
LiDef $KD 'SetInformationJobObject' $TF @($TI,$TN,$TY,$TN)
LiDef $KD 'QueryInformationJobObject' $TF @($TI,$TN,$TY,$TN,$TI)
LiDef $KD 'IsProcessInJob' $TF @($TI,$TI,$TJ)
LiDef $KD 'QueryFullProcessImageNameW' $TF @($TI,$TN,$TY,$TJ)
LiDef $KD 'ResumeThread' $TN @($TI)
LiDef $KD 'TerminateProcess' $TF @($TI,$TN)
LiDef $KD 'TerminateJobObject' $TF @($TI,$TN)
LiDef $KD 'WaitForSingleObject' $TN @($TI,$TN)
LiDef $KD 'GetExitCodeProcess' $TF @($TI,$TJ)
LiDef $KD 'GetProcessTimes' $TF @($TI,$TL,$TL,$TL,$TL)
LiDef $KD 'GetProcessId' $TN @($TI)
LiDef $KD 'DuplicateHandle' $TF @($TI,$TI,$TI,$TA,$TN,$TF,$TN)
LiDef $KD 'CloseHandle' $TF @($TI)
LiDef 'kernelbase.dll' 'CompareObjectHandles' $TF @($TI,$TI)
LiDef 'ntdll.dll' 'NtQueryObject' $TN @($TI,$TN,$TY,$TN,$TJ)
$tm=$TB.DefineMethod('LiClosePc',[Reflection.MethodAttributes]'Public,Static',$TV,[Type[]]@([object]))
$il=$tm.GetILGenerator();$il.Emit([Reflection.Emit.OpCodes]::Ldarg_0);$il.Emit([Reflection.Emit.OpCodes]::Unbox_Any,[IntPtr]);$il.Emit([Reflection.Emit.OpCodes]::Call,[Reflection.MethodInfo]$PI['ClosePseudoConsole']);$il.Emit([Reflection.Emit.OpCodes]::Ret)
$K=$TB.CreateType()
$ClosePcStart=[Threading.ParameterizedThreadStart][Delegate]::CreateDelegate([Threading.ParameterizedThreadStart],$K.GetMethod('LiClosePc'))
}catch{LiExit 'not-created' 'interop-define' ($FailBase+1)}
function LiImg([IntPtr]$h){$b=[byte[]]::new(2048);$n=[int[]]@(1024);if(-not $K::QueryFullProcessImageNameW($h,0,$b,$n) -or $n[0] -le 0 -or $n[0] -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($b,0,$n[0]*2)}
function LiSameImg([IntPtr]$h){$i=LiImg $h;$null -ne $i -and [string]::Equals($i,$Ps,[StringComparison]::OrdinalIgnoreCase)}
function LiCt([IntPtr]$h){$c=[long[]]::new(1);$x=[long[]]::new(1);$kk=[long[]]::new(1);$u=[long[]]::new(1);if(-not $K::GetProcessTimes($h,$c,$x,$kk,$u)){return $null};[string]$c[0]}
function LiAlive([IntPtr]$h){$w=$K::WaitForSingleObject($h,0);if($w -eq 258){return '1'};if($w -eq 0){return '0'};'x'}
function LiAccess([IntPtr]$h){$b=[byte[]]::new(56);$r=[int[]]::new(1);if($K::NtQueryObject($h,0,$b,56,$r) -ne 0){return $null};[string][BitConverter]::ToUInt32($b,4)}
function LiPipe([int]$size){$r=[IntPtr[]]::new(1);$w=[IntPtr[]]::new(1);if(-not $K::CreatePipe($r,$w,$Z,$size)){return $null};$Owned.Add($r[0]);$Owned.Add($w[0]);,@($r[0],$w[0])}
function LiStream([IntPtr]$h,[bool]$write){$sh=[Microsoft.Win32.SafeHandles.SafeFileHandle]::new($h,$false);if($write){return [IO.FileStream]::new($sh,[IO.FileAccess]::Write,4096,$false)};[IO.FileStream]::new($sh,[IO.FileAccess]::Read,4096,$false)}
function LiAttr([IntPtr[]]$hl,[IntPtr]$pc){
$n=1;if($hl.Count -gt 0){$n++};if($pc -ne $Z){$n++}
$sz=[IntPtr[]]::new(1);[void]$K::InitializeProcThreadAttributeList($Z,$n,0,$sz);if($sz[0] -eq $Z){return $Z}
$al=[Runtime.InteropServices.Marshal]::AllocHGlobal($sz[0]);$Mem.Add($al)
if(-not $K::InitializeProcThreadAttributeList($al,$n,0,$sz)){return $Z}
$jl=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);$Mem.Add($jl);[Runtime.InteropServices.Marshal]::WriteIntPtr($jl,0,$S.Job)
if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x2000D,$jl,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($al);return $Z}
if($hl.Count -gt 0){$hb=[Runtime.InteropServices.Marshal]::AllocHGlobal(8*$hl.Count);$Mem.Add($hb);for($i=0;$i -lt $hl.Count;$i++){[Runtime.InteropServices.Marshal]::WriteIntPtr($hb,8*$i,$hl[$i])};if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x20002,$hb,[IntPtr](8*$hl.Count),$Z,$Z)){$K::DeleteProcThreadAttributeList($al);return $Z}}
if($pc -ne $Z){if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x20016,$pc,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($al);return $Z}}
$al}
function LiCreate([string]$cmd,[bool]$inherit,[int]$flags,[IntPtr[]]$std,[IntPtr[]]$hl,[IntPtr]$pc){
$al=LiAttr $hl $pc;if($al -eq $Z){return $null}
$si=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($si,0);[BitConverter]::GetBytes([int]0x100).CopyTo($si,60)
for($i=0;$i -lt 3;$i++){[BitConverter]::GetBytes($std[$i].ToInt64()).CopyTo($si,80+8*$i)}
[BitConverter]::GetBytes($al.ToInt64()).CopyTo($si,104)
$pinfo=[byte[]]::new(24);$cw=LiW $cmd;$cd=LiW $Cwd;$r=$null
$S.Maybe=$true
$made=$K::CreateProcessW($PsW,$cw,$Z,$Z,$inherit,$flags,$EnvB,$cd,$si,$pinfo)
if($made){$hp=[IntPtr][BitConverter]::ToInt64($pinfo,0);$ht=[IntPtr][BitConverter]::ToInt64($pinfo,8);$Owned.Add($hp);$Owned.Add($ht);$S.Created=$true;$r=@{P=$hp;T=$ht;Pid=[string][BitConverter]::ToUInt32($pinfo,16);Ct=$null}}
$S.Maybe=$false
$K::DeleteProcThreadAttributeList($al)
$r}
function LiAdmit($p){$in=[int[]]::new(1);if(-not ($K::IsProcessInJob($p.P,$S.Job,$in) -and $in[0] -ne 0)){return 'job-member'};if(-not (LiSameImg $p.P)){return 'image'};if([string]$K::GetProcessId($p.P) -cne $p.Pid){return 'pid'};$p.Ct=LiCt $p.P;if($null -eq $p.Ct){return 'creation'};if((LiAlive $p.P) -ne '1'){return 'alive'};''}
function LiResume($p){$prev=$K::ResumeThread($p.T);$S.Resumed=$S.Resumed -or ($p -eq $S.Wrap);if($prev -ne 1){return $false};if(-not (LiClose $p.T)){$S.CloseFail=$true};$p.T=$Z;$true}
function LiPump{$st=$S.PtySt;if($null -eq $st -or $st.Eof){return};for($g=0;$g -lt 64;$g++){
if($null -eq $st.Task){$st.Task=$st.Fs.ReadAsync($st.Buf,0,$st.Buf.Length)}
if(-not $st.Task.IsCompleted){break}
$t=$st.Task;$st.Task=$null
if($t.Status -ne 'RanToCompletion'){$st.Eof=$true;$st.Failed=$true;break}
$n=$t.Result;if($n -eq 0){$st.Eof=$true;break}
$st.Bytes+=$n;$c=$st.Dec.GetChars($st.Buf,0,$n,$st.Chars,0)
if($S.Pty.Length -lt 65536){[void]$S.Pty.Append($st.Chars,0,$c)}
if($S.Stopping){continue}
$da=[regex]::Matches($S.Pty.ToString(),'\x1b\[0?c').Count
while($S.Da -lt $da){$S.Da++;try{$rb=[Text.Encoding]::ASCII.GetBytes([string][char]27+'[?1;2c');$S.PtyIn.Write($rb,0,$rb.Length);$S.PtyIn.Flush();$F.daAnswered=[string]$S.Da}catch{}}
$F.daSeen=[string]$da}}
function LiWitPoll{if($null -eq $S.WitRd -or $S.WitEof -or $S.WitBroken){return $null};if($null -eq $S.WitLine){$S.WitLine=$S.WitRd.ReadLineAsync()};if(-not $S.WitLine.IsCompleted){return $null};$t=$S.WitLine;$S.WitLine=$null;if($t.Status -ne 'RanToCompletion'){$S.WitBroken=$true;return $null};if($null -eq $t.Result){$S.WitEof=$true;return $null};$t.Result}
function LiWait([scriptblock]$done,[double]$end){while($true){LiPump;LiGate $S.Stage;if((LiLeft $end) -le 0){return $false};if(& $done){return $true}
$pend=[Collections.Generic.List[Threading.Tasks.Task]]::new();if($null -ne $S.PtySt -and $null -ne $S.PtySt.Task){$pend.Add($S.PtySt.Task)};if($null -ne $S.WitLine){$pend.Add($S.WitLine)};if($null -ne $CancelTask -and -not $CancelTask.IsCompleted){$pend.Add($CancelTask)}
if($pend.Count -gt 0){try{[void][Threading.Tasks.Task]::WaitAny($pend.ToArray(),[int][Math]::Min((LiLeft $end),15))}catch{[Threading.Thread]::Sleep(5)}}else{[Threading.Thread]::Sleep(5)}}}
function LiWitNext([string]$tag,[double]$end){$S.WitGot=$null
[void](LiWait {$l=LiWitPoll;if($null -ne $l){$S.WitGot=$l;return $true};$S.WitBroken -or $S.WitEof} $end)
$l=$S.WitGot;if($null -eq $l){return $null}
$m=[regex]::Match($l,'^PRG-WCW '+$Nonce+' '+$tag+'((?: [a-z][A-Za-z]*=[0-9A-Za-z.-]{1,24})*)$')
if(-not $m.Success){$S.WitBroken=$true;return $null}
$h=@{};foreach($kv in $m.Groups[1].Value.Split([char[]]@([char]32),[StringSplitOptions]::RemoveEmptyEntries)){$i=$kv.IndexOf('=');$h[$kv.Substring(0,$i)]=$kv.Substring($i+1)};$h}
function LiWitSend([string]$l){$b=[Text.Encoding]::ASCII.GetBytes($l+[char]10);$S.WitIn.Write($b,0,$b.Length);$S.WitIn.Flush()}
function LiReadyPid{$raw=$S.Pty.ToString();$m=[regex]::Match($raw,'PRG_READY '+$Nonce+' ([1-9][0-9]{0,9})(?=\r|\n|\x1b)');if($m.Success){return $m.Groups[1].Value}
$vis=[regex]::Replace($raw,'\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]','');$m=[regex]::Match($vis,'PRG_READY '+$Nonce+' ([1-9][0-9]{0,9})(?=\r|\n)');if($m.Success){return $m.Groups[1].Value};$null}
function LiVerdict{
if($F.late -eq '1'){return 'receipt-late'}
if($F.received -ne '1'){return 'malformed-receipt'}
if($F.witQuery -ne '1' -or $F.backOk -ne '1'){return 'unknown-handle'}
if($null -eq $F.remote -or $F.witValue -cne $F.remote){return 'receipt-mismatch'}
if($F.same -ne '1'){return 'foreign-object'}
if($F.backPid -cne $F.wrapPid -or $F.witPid -cne $F.wrapPid -or $F.backCt -cne $F.wrapCt -or $F.witCt -cne $F.wrapCt){return 'identity-mismatch'}
if($F.backAlive -ne '1' -or $F.witAlive -ne '1'){return 'not-alive'}
if($F.backAccess -cne [string]$Access -or $F.witAccess -cne [string]$Access){return 'access-mismatch'}
if($F.witInherit -ne '0'){return 'inheritable'}
'accepted'}
LiMark 't_boot'
if(-not (LiSameImg ([IntPtr](-1)))){LiExit 'not-created' 'helper-image' ($FailBase+1)}
LiRec 'BOOT' ('t='+$F.t_boot)
$S.Stage='job';LiGate 'job'
$S.Job=$K::CreateJobObjectW($Z,$Z);if($S.Job -eq $Z){LiExit 'not-created' 'job-create' ($FailBase+1)};$Owned.Add($S.Job)
$Lim=[byte[]]::new(144);[BitConverter]::GetBytes([int]0x2000).CopyTo($Lim,16)
if(-not $K::SetInformationJobObject($S.Job,9,$Lim,144)){LiExit 'not-created' 'job-limit' ($FailBase+1)}
$LimR=[byte[]]::new(144);if(-not ($K::QueryInformationJobObject($S.Job,9,$LimR,144,$Z) -and [BitConverter]::ToUInt32($LimR,16) -eq 0x2000)){LiExit 'not-created' 'job-verify' ($FailBase+1)}
$S.Stage='witness';LiGate 'witness'
$wi=LiPipe 0;$wo=LiPipe 0;$we=LiPipe 0
if($null -eq $wi -or $null -eq $wo -or $null -eq $we){LiExit 'not-created' 'witness-pipe' ($FailBase+1)}
$kids=[IntPtr[]]@($wi[0],$wo[1],$we[1])
foreach($h in $kids){if(-not $K::SetHandleInformation($h,1,1)){LiExit 'not-created' 'witness-inherit' ($FailBase+1)}}
$Wit=LiCreate $WitCmd $true 0x08080404 $kids $kids $Z
foreach($h in $kids){if(-not (LiClose $h)){$S.CloseFail=$true}}
if($null -eq $Wit){LiStop 'refused' 'witness-create'}
$S.Wit=$Wit;LiMark 't_witCreated'
$r=LiAdmit $Wit;if($r){LiStop 'refused' ('witness-'+$r)}
$S.WitIn=LiStream $wi[1] $true;$S.WitRd=[IO.StreamReader]::new((LiStream $wo[0] $false),[Text.Encoding]::ASCII,$false,4096);$S.WitErrFs=LiStream $we[0] $false;$S.WitErrDrain=$S.WitErrFs.CopyToAsync([IO.Stream]::Null)
if(-not (LiResume $Wit)){LiStop 'refused' 'witness-resume'}
$S.Stage='pty';LiGate 'pty'
$pin=LiPipe 0;$pout=LiPipe 65536
if($null -eq $pin -or $null -eq $pout){LiStop 'refused' 'pty-pipe'}
$hpc=[IntPtr[]]::new(1);$S.Maybe=$true;$hr=$K::CreatePseudoConsole((__ROWS__ -shl 16) -bor __COLS__,$pin[0],$pout[1],0,$hpc);if($hr -eq 0){$S.Pc=$hpc[0]};$S.Maybe=$false
if(-not (LiClose $pin[0])){$S.CloseFail=$true};if(-not (LiClose $pout[1])){$S.CloseFail=$true}
if($hr -ne 0){$F.ptyHr=[string]$hr;LiStop 'refused' 'pty-create'}
$F.conpty='system'
$S.PtyIn=LiStream $pin[1] $true;$S.PtySt=@{Fs=(LiStream $pout[0] $false);Buf=[byte[]]::new(8192);Chars=[char[]]::new(8200);Task=$null;Eof=$false;Failed=$false;Bytes=0;Dec=[Text.Encoding]::UTF8.GetDecoder()}
LiMark 't_pty'
$S.Stage='wrapper';LiGate 'wrapper'
$Wrap=LiCreate $WrapCmd $false 0x00080404 ([IntPtr[]]@($Z,$Z,$Z)) ([IntPtr[]]@()) $S.Pc
if($null -eq $Wrap){LiStop 'refused' 'wrapper-create'}
$S.Wrap=$Wrap;LiMark 't_created'
$r=LiAdmit $Wrap;if($r){LiStop 'refused' ('wrapper-'+$r)}
$F.wrapPid=$Wrap.Pid;$F.wrapCt=$Wrap.Ct;LiMark 't_held'
LiRec 'HELD' ('pid='+$Wrap.Pid+' creation='+$Wrap.Ct+' t='+$F.t_held)
$Src=$Wrap.P
if($Scenario -ceq 'alternate' -or $Scenario -ceq 'stale'){
$S.Stage='alternate';LiGate 'alternate'
$A=LiCreate $WrapCmd $false 0x08080404 ([IntPtr[]]@($Z,$Z,$Z)) ([IntPtr[]]@()) $Z
if($null -eq $A){LiStop 'refused' 'alternate-create'};$S.Alt=$A
$r=LiAdmit $A;if($r){LiStop 'refused' ('alternate-'+$r)}
$F.altPid=$A.Pid;$F.altCt=$A.Ct
if($Scenario -ceq 'stale'){[void]$K::TerminateProcess($A.P,$TermCode);if($K::WaitForSingleObject($A.P,(LiLeft $RunEnd)) -ne 0){LiStop 'refused' 'stale-exit'}}
$Src=$A.P}
if($Scenario -ceq 'foreign'){$Src=$Wit.P}
$S.Stage='witness-ready'
$wr=LiWitNext 'READY' $RunEnd
if($null -eq $wr -or $wr.pid -cne $Wit.Pid){LiStop 'refused' 'witness-ready'}
LiMark 't_witReady'
$S.Stage='transfer';LiGate 'transfer'
if($Scenario -ceq 'unknown'){$remote='2147483644'}else{
$d=[IntPtr[]]::new(1)
if(-not $K::DuplicateHandle([IntPtr](-1),$Src,$Wit.P,$d,$Access,$false,0)){LiStop 'refused' 'duplicate'}
$S.Remote=$d[0].ToInt64();$S.Revoke=$true;$remote=[string]$S.Remote}
if($Scenario -ceq 'exited'){[void]$K::TerminateProcess($Wrap.P,$TermCode);if($K::WaitForSingleObject($Wrap.P,(LiLeft $RunEnd)) -ne 0){LiStop 'refused' 'exited-wait'}}
$F.scenario=$Scenario;$F.remote=$remote
$delay=0;if($Scenario -ceq 'delayed'){$delay=$DelayMs}
$TT=LiNow;$F.t_transfer=$TT.ToString('0.000',$Inv);$RecEnd=[Math]::Min($TT+$ReceiptMs,$RunEnd)
LiRec 'TRANSFER' ('remote='+$remote+' t='+$F.t_transfer)
LiWitSend ('HOLD '+$remote+' '+$Wrap.Pid+' '+$Wrap.Ct+' '+$delay)
if($Scenario -ceq 'buffered-late'){
$F.bufferedLate='0';if($null -eq $S.WitLine){$S.WitLine=$S.WitRd.ReadLineAsync()}
if((LiWait {$S.WitLine.IsCompleted} $RecEnd) -and (LiNow) -lt $RecEnd -and $S.WitLine.Status -eq 'RanToCompletion'){
$bl=$S.WitLine.Result
if($null -ne $bl -and $bl.StartsWith('PRG-WCW '+$Nonce+' RECEIPT ',[StringComparison]::Ordinal)){$F.bufferedLate='1'}}
[Threading.Thread]::Sleep([int][Math]::Max(0,[Math]::Ceiling($RecEnd-(LiNow)))+250)}
$rc=LiWitNext 'RECEIPT' $RecEnd
$RA=LiNow;$F.t_receipt=$RA.ToString('0.000',$Inv)
if($null -ne $rc -and ($RA -ge $RecEnd -or ([double]$F.t_receipt-[double]$F.t_transfer) -ge $ReceiptMs)){$rc=$null;$F.receiptExpired='1'}
if($null -ne $rc){$F.received='1';$F.late='0';$F.witValue=$rc.value;$F.witPid=$rc.pid;$F.witCt=$rc.creation;$F.witAlive=$rc.alive;$F.witAccess=$rc.access;$F.witInherit=$rc.inherit;$F.witQuery=$rc.query;$F.witMatch=$rc.match}elseif($S.WitBroken -or $S.WitEof){$F.received='0';$F.late='0'}else{$F.received='0';$F.late='1'}
$F.backOk='0'
if($null -ne $rc -and $remote -match '^[1-9][0-9]{0,18}$'){$b=[IntPtr[]]::new(1)
if($K::DuplicateHandle($Wit.P,[IntPtr][long]$remote,[IntPtr](-1),$b,0,$false,2)){$Owned.Add($b[0])
try{$same=$false;try{$same=$K::CompareObjectHandles($b[0],$Wrap.P)}catch{$same=$false};$F.same=if($same -is [bool] -and $same){'1'}else{'0'}
$F.backPid=[string]$K::GetProcessId($b[0]);$ct=LiCt $b[0];$F.backCt=if($null -ne $ct){$ct}else{'x'};$F.backAlive=LiAlive $b[0];$acc=LiAccess $b[0];$F.backAccess=if($null -ne $acc){$acc}else{'x'};$F.backOk='1'}
finally{if(-not (LiClose $b[0])){$S.CloseFail=$true}}}}
$v=LiVerdict;$F.verdict=$v;LiMark 't_verdict'
LiRec 'VERDICT' ('verdict='+$v+' t='+$F.t_verdict)
if($v -cne 'accepted'){LiStop 'refused' 'transfer'}
$S.Stage='resume';LiGate 'resume'
if(-not (LiResume $Wrap)){LiStop 'failed' 'wrapper-resume'}
LiMark 't_resumed'
LiRec 'RESUMED' ('t='+$F.t_resumed)
$DemoEnd=(LiNow)+$DemoMs
$S.Stage='ready'
$S.Ready=$null
if(-not (LiWait {$null -ne ($S.Ready=LiReadyPid)} $DemoEnd)){LiStop 'failed' 'ready'}
$F.readyPid=$S.Ready
LiMark 't_ready'
LiRec 'READY' ('pid='+$S.Ready+' t='+$F.t_ready)
if($Scenario -ceq 'flood'){$S.Stage='flood';try{$fb=[Text.Encoding]::ASCII.GetBytes('PRG_FLOOD_'+$Nonce+[char]13);$S.PtyIn.Write($fb,0,$fb.Length);$S.PtyIn.Flush()}catch{LiStop 'failed' 'flood-write'};[Threading.Thread]::Sleep(__FLOOD_STALL_MS__);LiGate 'flood';LiStop 'failed' 'flood-uncancelled'}
$S.Stage='live-check';LiWitSend 'CHECK';$c1=LiWitNext 'STATE' $DemoEnd
if($null -eq $c1){LiStop 'failed' 'live-check'};$F.witLiveAlive=$c1.alive;$F.heldLiveAlive=LiAlive $Wrap.P
$S.Stage='exit'
try{$eb=[Text.Encoding]::ASCII.GetBytes('PRG_EXIT_'+$Nonce+[char]13);$S.PtyIn.Write($eb,0,$eb.Length);$S.PtyIn.Flush()}catch{LiStop 'failed' 'exit-write'}
LiMark 't_exitRequested'
if(-not (LiWait {$K::WaitForSingleObject($Wrap.P,0) -eq 0} $DemoEnd)){LiStop 'failed' 'exit'}
$ec=[int[]]::new(1);if($K::GetExitCodeProcess($Wrap.P,$ec)){$F.wrapExit=[string]$ec[0]}else{$F.wrapExit='x'};LiMark 't_exit'
$S.Stage='exit-check';LiWitSend 'CHECK';$c2=LiWitNext 'STATE' $DemoEnd
if($null -eq $c2){LiStop 'failed' 'exit-check'};$F.witAfterAlive=$c2.alive;$F.witAfterExit=$c2.exit
$S.Stage='witness-close';LiWitSend 'END 1';$bye=LiWitNext 'BYE' $DemoEnd
if($null -eq $bye){LiStop 'failed' 'witness-close'};$F.witClosed=$bye.closed;if($bye.closed -eq '1'){$S.Revoke=$false}
if(-not (LiWait {$K::WaitForSingleObject($Wit.P,0) -eq 0} $DemoEnd)){LiStop 'failed' 'witness-exit'}
$wc=[int[]]::new(1);if($K::GetExitCodeProcess($Wit.P,$wc)){$F.witExit=[string]$wc[0]}else{$F.witExit='x'}
$F.resumed='1'
if(LiTeardown){LiExit 'completed' 'settled' 0}
LiExit 'unsettled' 'teardown' ($FailBase+3)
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

function encodedCommandLine(powershellPath: string, source: string): string {
  return `"${powershellPath}" -NoLogo -NoProfile -NonInteractive -EncodedCommand ${utf16Base64(source)}`;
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

/** One validated helper launch: what Node spawns and the one startup frame it writes. */
export interface WindowsConptyLaunchIdentityLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly source: string;
  readonly sourceSha256: string;
  readonly startupFrame: Buffer;
  readonly env: Readonly<Record<string, string>>;
}

export interface WindowsConptyLaunchIdentityLaunchInput {
  readonly powershellPath: string;
  readonly scenario: WindowsConptyLaunchIdentityScenario;
  /** Absolute attempt deadline (launch through resume) on the shared performance counter, in ms. */
  readonly counterDeadlineMs: number;
  readonly nonce: string;
  /** The helper's spawn environment; the wrapper and witness receive exactly the same block. */
  readonly env: Readonly<Record<string, string>>;
}

/** Render the helper, wrapper, and witness; throws (rendering nothing) for any malformed input. */
export function buildWindowsConptyLaunchIdentityLaunch(input: WindowsConptyLaunchIdentityLaunchInput): WindowsConptyLaunchIdentityLaunch {
  const powershellPath = validatePowerShellPath(input.powershellPath);
  const { scenario, counterDeadlineMs, nonce, env } = input;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("nonce must be 32 lowercase hex");
  if (!(WINDOWS_CONPTY_LAUNCH_IDENTITY_SCENARIOS as readonly string[]).includes(scenario)) throw new Error("unknown scenario");
  if (typeof counterDeadlineMs !== "number" || !Number.isFinite(counterDeadlineMs) || counterDeadlineMs <= 0) {
    throw new Error("counter deadline malformed");
  }
  if (env === null || typeof env !== "object") throw new Error("environment missing");
  const cwd = win32.dirname(powershellPath);
  const wrapperSource = scenario === "flood"
    ? render(WINDOWS_CONPTY_LAUNCH_IDENTITY_FLOOD_WRAPPER_TEMPLATE, { NONCE: nonce })
    : render(WINDOWS_CONPTY_LAUNCH_IDENTITY_WRAPPER_TEMPLATE, {
      NONCE: nonce,
      WRAP_EXIT: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_WRAPPER_EXIT_CODE),
    });
  const witnessSource = render(WINDOWS_CONPTY_LAUNCH_IDENTITY_WITNESS_TEMPLATE, { NONCE: nonce });
  const wrapperCommand = encodedCommandLine(powershellPath, wrapperSource);
  const witnessCommand = encodedCommandLine(powershellPath, witnessSource);
  for (const command of [wrapperCommand, witnessCommand]) {
    if (command.length > MAX_CREATE_PROCESS_COMMAND_LINE) throw new Error("child command line too long");
  }
  const source = render(WINDOWS_CONPTY_LAUNCH_IDENTITY_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE),
    TERM_CODE: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_TERMINATE_CODE),
    SCENARIO: scenario,
    DEADLINE_MS: counterDeadlineMs.toFixed(3),
    DEMO_MS: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_DEMO_MS),
    CLEANUP_MS: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_CLEANUP_MS),
    RECEIPT_MS: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_RECEIPT_MS),
    DELAY_MS: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_DELAY_MS),
    FLOOD_STALL_MS: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_FLOOD_STALL_MS),
    ACCESS: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_TRANSFER_ACCESS),
    PS: utf16Base64(powershellPath),
    CWD: utf16Base64(cwd),
    WRAP_CMD: utf16Base64(wrapperCommand),
    WIT_CMD: utf16Base64(witnessCommand),
    ENV: Buffer.from(environmentBlock(env), "utf16le").toString("base64"),
    ROWS: String(PTY_ROWS),
    COLS: String(PTY_COLS),
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_CONPTY_LAUNCH_IDENTITY_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const bootstrap = render(WINDOWS_CONPTY_LAUNCH_IDENTITY_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_CONPTY_LAUNCH_IDENTITY_FAIL_BASE),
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
  });
}

/* ------------------------------------------------------------ classification */

/** One parsed helper record. */
export interface WindowsConptyLaunchIdentityRecord {
  readonly tag: "BOOT" | "HELD" | "TRANSFER" | "VERDICT" | "RESUMED" | "READY" | "FINAL";
  readonly facts: Readonly<Record<string, string>>;
}

const RECORD_TAGS: ReadonlySet<string> = new Set(["BOOT", "HELD", "TRANSFER", "VERDICT", "RESUMED", "READY", "FINAL"]);
/** The only order progress records can appear in; every transcript's progress is a prefix of it. */
const PROGRESS_ORDER = ["BOOT", "HELD", "TRANSFER", "VERDICT", "RESUMED", "READY"] as const;
/** The FINAL fact each progress record's `t` must equal. */
const PROGRESS_MARK: Readonly<Record<string, string>> = Object.freeze({
  BOOT: "t_boot", HELD: "t_held", TRANSFER: "t_transfer", VERDICT: "t_verdict", RESUMED: "t_resumed", READY: "t_ready",
});
const FACT_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/u;
const FACT_VALUE = /^[0-9A-Za-z.:-]{1,64}$/u;

/** Parse one stdout line (without its `\n`) for `nonce`; `undefined` for anything outside the closed grammar. */
export function parseWindowsConptyLaunchIdentityRecord(line: string, nonce: string): WindowsConptyLaunchIdentityRecord | undefined {
  const match = /^PRG-WCI1 ([0-9a-f]{32}) ([A-Z]{3,8}) (.*)$/u.exec(line);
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
  return Object.freeze({ tag: match[2] as WindowsConptyLaunchIdentityRecord["tag"], facts: Object.freeze(facts) });
}

export type WindowsConptyLaunchIdentityKind =
  | "completed" | "refused" | "cancelled" | "failed" | "not-created" | "unsettled" | "spawn-uncertain";

/** Latencies on Node's counter, in ms from the helper spawn call. */
export interface WindowsConptyLaunchIdentityTiming {
  readonly bootMs?: number;
  readonly witnessCreatedMs?: number;
  readonly ptyMs?: number;
  readonly heldMs?: number;
  readonly transferMs?: number;
  readonly receiptMs?: number;
  readonly witnessReadyMs?: number;
  readonly verdictMs?: number;
  readonly resumedMs?: number;
  readonly readyMs?: number;
  readonly settledMs?: number;
  readonly closeMs?: number;
}

export interface WindowsConptyLaunchIdentityReceipt {
  readonly kind: WindowsConptyLaunchIdentityKind;
  readonly stage: string;
  /** FINAL facts (closed grammar); empty when no FINAL record was accepted. */
  readonly facts: Readonly<Record<string, string>>;
  readonly verdict?: WindowsConptyTransferVerdict;
  readonly timing: WindowsConptyLaunchIdentityTiming;
  /** Why Node itself refused the helper's report, if it did. */
  readonly nodeRefusal?: string;
  /** Set on Node-side terminations: whether the owned helper's close was then observed in the bounded interval. */
  readonly helperClosed?: boolean;
}

const SETTLEMENT_KEYS = ["jobEmpty", "pcClosed", "ptyEof", "witOutEof", "witErrEof", "handlesClosed"] as const;

function settlementComplete(facts: Readonly<Record<string, string>>): boolean {
  // Once the run reached the pseudoconsole (and so had created the witness and its pipes), every settlement fact must be affirmative.
  const reachedPty = facts.conpty === "system" || facts.wrapPid !== undefined;
  return SETTLEMENT_KEYS.every((key) => facts[key] === "1" || (!reachedPty && key !== "jobEmpty" && key !== "handlesClosed" && facts[key] === "na"))
    && facts.revoked !== "0";
}

function completedDemonstration(facts: Readonly<Record<string, string>>): boolean {
  const exit = String(WINDOWS_CONPTY_LAUNCH_IDENTITY_WRAPPER_EXIT_CODE);
  return facts.resumed === "1"
    && facts.readyPid === facts.wrapPid
    && facts.witLiveAlive === "1" && facts.heldLiveAlive === "1"
    && facts.wrapExit === exit
    && facts.witAfterAlive === "0" && facts.witAfterExit === exit
    && facts.witClosed === "1" && facts.witExit === "0"
    && facts.pcClosed === "1" && facts.ptyEof === "1";
}

function timingFrom(facts: Readonly<Record<string, string>>, progress: ReadonlyMap<string, number>, spawnAtMs: number, closeAtMs: number | undefined): WindowsConptyLaunchIdentityTiming {
  const at = (key: string): number | undefined => {
    const raw = facts[key];
    const value = raw === undefined ? progress.get(key) : Number(raw);
    return value === undefined || !Number.isFinite(value) ? undefined : Math.round((value - spawnAtMs) * 10) / 10;
  };
  return Object.freeze({
    bootMs: at("t_boot"),
    witnessCreatedMs: at("t_witCreated"),
    ptyMs: at("t_pty"),
    heldMs: at("t_held"),
    transferMs: at("t_transfer"),
    receiptMs: at("t_receipt"),
    witnessReadyMs: at("t_witReady"),
    verdictMs: at("t_verdict"),
    resumedMs: at("t_resumed"),
    readyMs: at("t_ready"),
    settledMs: at("t_settled"),
    closeMs: closeAtMs === undefined ? undefined : Math.round((closeAtMs - spawnAtMs) * 10) / 10,
  });
}

/**
 * Why the progress records before FINAL contradict the FINAL outcome, or
 * `undefined` when they agree. Progress must be a gap-free prefix of
 * {@linkcode PROGRESS_ORDER} (no repeat, no reorder), each record's time must
 * equal the FINAL mark and never decrease, each identity record must equal the
 * FINAL fact it reports, and the kind fixes how far the prefix may go.
 */
function progressSequenceRefusal(
  progress: readonly WindowsConptyLaunchIdentityRecord[],
  facts: Readonly<Record<string, string>>,
  kind: string,
  stage: string,
): string | undefined {
  if (progress.length > PROGRESS_ORDER.length || progress.some((record, index) => record.tag !== PROGRESS_ORDER[index])) return "sequence";
  const tags = new Set(progress.map((record) => record.tag));
  const of = (tag: string): Readonly<Record<string, string>> | undefined => progress.find((record) => record.tag === tag)?.facts;
  let previous = -Infinity;
  for (const record of progress) {
    const t = record.facts.t;
    const at = Number(t);
    if (t === undefined || !Number.isFinite(at) || facts[PROGRESS_MARK[record.tag]!] !== t || at < previous) return "sequence-time";
    previous = at;
  }
  const held = of("HELD");
  if ((held === undefined) !== (facts.wrapPid === undefined)) return "sequence-held";
  if (held !== undefined && (held.pid !== facts.wrapPid || held.creation !== facts.wrapCt)) return "sequence-held";
  const transfer = of("TRANSFER");
  if ((transfer === undefined) !== (facts.remote === undefined)) return "sequence-transfer";
  if (transfer !== undefined && transfer.remote !== facts.remote) return "sequence-transfer";
  const verdictRecord = of("VERDICT");
  if ((verdictRecord === undefined) !== (facts.verdict === undefined)) return "sequence-verdict";
  if (verdictRecord !== undefined && verdictRecord.verdict !== facts.verdict) return "sequence-verdict";
  if (verdictRecord !== undefined && facts.received === "1" && Number(facts.t_receipt) > Number(verdictRecord.t)) return "sequence-time";
  if (tags.has("RESUMED") && facts.verdict !== "accepted") return "sequence-resumed";
  const ready = of("READY");
  if ((ready === undefined) !== (facts.readyPid === undefined)) return "sequence-ready";
  if (ready !== undefined && ready.pid !== facts.readyPid) return "sequence-ready";
  // A resume the helper attempted without its RESUMED record is only the failed resume itself.
  if (tags.has("RESUMED") ? facts.resumed !== "1" : facts.resumed === "1" && !(kind === "failed" && stage === "wrapper-resume" && facts.verdict === "accepted")) {
    return "sequence-resumed";
  }
  switch (kind) {
    case "not-created":
      return progress.length <= 1 && facts.resumed === undefined ? undefined : "sequence-kind";
    case "completed":
      return progress.length === PROGRESS_ORDER.length ? undefined : "sequence-kind";
    case "refused":
      if (tags.has("RESUMED")) return "sequence-kind";
      return (stage === "transfer") === tags.has("VERDICT") ? undefined : "sequence-kind";
    default:
      return undefined;
  }
}

/** Facts Node observed about one finished helper. */
export interface WindowsConptyLaunchIdentityExit {
  readonly stdout: Buffer;
  readonly code: number | null;
  readonly signal: string | null;
  readonly nonce: string;
  readonly spawnAtMs: number;
  readonly closeAtMs?: number;
}

/**
 * Classify one closed helper. Only an exact record sequence with the matching
 * nonce, exactly one trailing FINAL, the paired exit code, a Node-recomputed
 * verdict equal to the helper's, and complete settlement facts counts. Never throws.
 */
export function classifyWindowsConptyLaunchIdentityExit(exit: WindowsConptyLaunchIdentityExit): WindowsConptyLaunchIdentityReceipt {
  const empty: Readonly<Record<string, string>> = Object.freeze({});
  const refuse = (nodeRefusal: string, kind: WindowsConptyLaunchIdentityKind = "unsettled", facts = empty): WindowsConptyLaunchIdentityReceipt =>
    Object.freeze({ kind, stage: "node", facts, timing: Object.freeze({}), nodeRefusal });
  try {
    const { stdout, code, signal, nonce, spawnAtMs, closeAtMs } = exit;
    if (!Buffer.isBuffer(stdout)) return refuse("stdout");
    if (stdout.length === 0) {
      return signal === null && typeof code === "number"
        && code >= WINDOWS_CONPTY_LAUNCH_IDENTITY_BOOT_FAIL_MIN && code <= WINDOWS_CONPTY_LAUNCH_IDENTITY_BOOT_FAIL_MAX
        ? refuse("bootstrap", "not-created")
        : refuse("no-record", "spawn-uncertain");
    }
    if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) return refuse("bytes");
    const text = stdout.toString("ascii");
    if (!text.endsWith("\n")) return refuse("unterminated");
    const lines = text.slice(0, -1).split("\n");
    const records: WindowsConptyLaunchIdentityRecord[] = [];
    for (const line of lines) {
      const record = parseWindowsConptyLaunchIdentityRecord(line, nonce);
      if (record === undefined) return refuse("record");
      records.push(record);
    }
    const final = records[records.length - 1]!;
    if (final.tag !== "FINAL" || records.slice(0, -1).some((record) => record.tag === "FINAL")) return refuse("final");
    if (signal !== null) return refuse("signal");
    const facts = final.facts;
    const kind = facts.kind as keyof typeof WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT | undefined;
    const stage = facts.stage;
    if (kind === undefined || stage === undefined || !Object.prototype.hasOwnProperty.call(WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT, kind)) {
      return refuse("kind");
    }
    if (code !== WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT[kind]) return refuse("exit-code", "unsettled", facts);
    const progress = new Map<string, number>();
    for (const record of records) {
      const t = Number(record.facts.t);
      if (record.facts.t !== undefined && Number.isFinite(t)) progress.set(`t_${record.tag.toLowerCase()}`, t);
    }
    const timing = timingFrom(facts, progress, spawnAtMs, closeAtMs);
    const reported = facts.verdict;
    let verdict: WindowsConptyTransferVerdict | undefined;
    if (reported !== undefined) {
      const recomputed = windowsConptyTransferVerdict(facts);
      if (!VERDICTS.has(reported) || recomputed !== reported) return refuse("verdict-disagreement", "unsettled", facts);
      verdict = recomputed;
    }
    const receipt = (k: WindowsConptyLaunchIdentityKind): WindowsConptyLaunchIdentityReceipt =>
      Object.freeze({ kind: k, stage, facts, ...(verdict === undefined ? {} : { verdict }), timing });
    if (kind !== "unsettled") {
      const sequence = progressSequenceRefusal(records.slice(0, -1), facts, kind, stage);
      if (sequence !== undefined) return refuse(sequence, "unsettled", facts);
    }
    switch (kind) {
      case "not-created":
        return facts.wrapPid === undefined && facts.resumed === undefined ? receipt("not-created") : refuse("not-created-facts", "unsettled", facts);
      case "unsettled":
        return receipt("unsettled");
      case "completed":
        if (verdict !== "accepted" || stage !== "settled" || !settlementComplete(facts) || !completedDemonstration(facts)) {
          return refuse("completed-facts", "unsettled", facts);
        }
        return receipt("completed");
      case "refused":
        if (facts.resumed !== "0" || !settlementComplete(facts)) return refuse("refused-facts", "unsettled", facts);
        if (stage === "transfer" && (verdict === undefined || verdict === "accepted")) return refuse("refused-verdict", "unsettled", facts);
        return receipt("refused");
      case "cancelled":
      case "failed":
        if ((facts.resumed !== "0" && facts.resumed !== "1") || !settlementComplete(facts)) return refuse(`${kind}-facts`, "unsettled", facts);
        return receipt(kind);
      default:
        return refuse("kind");
    }
  } catch {
    return refuse("exception");
  }
}

/* ------------------------------------------------------------------ runner */

export interface WindowsConptyLaunchIdentityProgress {
  readonly record: WindowsConptyLaunchIdentityRecord;
  /** Node counter ms since the spawn call. */
  readonly sinceSpawnMs: number;
}

export interface WindowsConptyLaunchIdentityRunOptions {
  /** Must equal the host-resolved trusted System32 Windows PowerShell 5.1. */
  readonly powershellPath: string;
  readonly scenario: WindowsConptyLaunchIdentityScenario;
  /** Attempt deadline (helper spawn through wrapper resume), 1..{@linkcode WINDOWS_CONPTY_LAUNCH_IDENTITY_MAX_DEADLINE_MS}. */
  readonly deadlineMs: number;
  /** Abort cancels the attempt at the helper's next checkpoint. */
  readonly signal?: AbortSignal;
  /** Observes each progress record as it arrives (synthetic proof instrumentation only). */
  readonly onProgress?: (progress: WindowsConptyLaunchIdentityProgress) => void;
  /**
   * Node watchdog override; may only SHORTEN the default
   * (`deadlineMs + DEMO_MS + 2 * CLEANUP_MS`). Synthetic proof instrumentation only.
   */
  readonly watchdogMs?: number;
}

const counterMs = (): number => Number(process.hrtime.bigint()) / 1e6;

function nodeNotCreated(nodeRefusal: string): Promise<WindowsConptyLaunchIdentityReceipt> {
  return Promise.resolve(Object.freeze({ kind: "not-created", stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), nodeRefusal }));
}

/**
 * Run ONE synthetic launch-identity attempt. Off Windows, for any interpreter
 * other than the host-resolved trusted one, with an out-of-range deadline, or
 * when already aborted, nothing is spawned.
 */
export function runWindowsConptyLaunchIdentityProof(options: WindowsConptyLaunchIdentityRunOptions): Promise<WindowsConptyLaunchIdentityReceipt> {
  if (process.platform !== "win32") return nodeNotCreated("unsupported-platform");
  const trusted = resolveTrustedSystemPowerShell();
  if (trusted === null || options.powershellPath !== trusted) return nodeNotCreated("untrusted-interpreter");
  const { deadlineMs, signal, onProgress } = options;
  if (!Number.isInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > WINDOWS_CONPTY_LAUNCH_IDENTITY_MAX_DEADLINE_MS) {
    return nodeNotCreated("deadline-range");
  }
  if (signal?.aborted === true) return nodeNotCreated("aborted");
  let launch: WindowsConptyLaunchIdentityLaunch;
  const nonce = randomBytes(16).toString("hex");
  const startMs = counterMs();
  try {
    const target = buildWindowsClaudeVersionEnvironment(process.env);
    if (target === null) return nodeNotCreated("environment");
    const env = buildWindowsClaudeVersionRunnerHelperEnvironment(target, process.env.USERPROFILE);
    launch = buildWindowsConptyLaunchIdentityLaunch({
      powershellPath: options.powershellPath,
      scenario: options.scenario,
      counterDeadlineMs: startMs + deadlineMs,
      nonce,
      env,
    });
  } catch {
    return nodeNotCreated("render");
  }
  const defaultWatchdogMs = deadlineMs + WINDOWS_CONPTY_LAUNCH_IDENTITY_DEMO_MS + 2 * WINDOWS_CONPTY_LAUNCH_IDENTITY_CLEANUP_MS;
  const watchdogMs = options.watchdogMs ?? defaultWatchdogMs;
  if (!Number.isInteger(watchdogMs) || watchdogMs <= 0 || watchdogMs > defaultWatchdogMs) return nodeNotCreated("watchdog-range");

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
    const spawnAtMs = counterMs();
    const finish = (receipt: WindowsConptyLaunchIdentityReceipt): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(receipt);
    };
    const kill = (): void => {
      // The exact owned ChildProcess only; the helper's death closes its job handle.
      try { child.kill(); } catch { /* the receipt is already unsettled */ }
    };
    const unsettled = (nodeRefusal: string): WindowsConptyLaunchIdentityReceipt =>
      Object.freeze({ kind: "unsettled", stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), nodeRefusal });
    /**
     * Node-side termination: kill the owned ChildProcess, then wait a bounded
     * interval to OBSERVE its close. Either way the outcome stays unsettled
     * (the helper never reported its own settlement); `helperClosed` records
     * whether the close was observed.
     */
    const terminate = (nodeRefusal: string): void => {
      if (settled || terminating) return;
      terminating = true;
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      kill();
      const give = (helperClosed: boolean): void => finish(Object.freeze({
        kind: spawned ? "unsettled" : "spawn-uncertain",
        stage: "node",
        facts: Object.freeze({}),
        timing: Object.freeze(closed ? { closeMs: Math.round((counterMs() - spawnAtMs) * 10) / 10 } : {}),
        nodeRefusal: helperClosed ? nodeRefusal : `${nodeRefusal}-unclosed`,
        helperClosed,
      }));
      if (closed) { give(true); return; }
      const closeTimer = setTimeout(() => give(false), WINDOWS_CONPTY_LAUNCH_IDENTITY_WATCHDOG_CLOSE_MS);
      onTerminatedClose = () => { clearTimeout(closeTimer); give(true); };
    };
    function onAbort(): void {
      try { child.stdin?.write("CANCEL\n"); } catch { /* the helper treats a broken stdin as cancellation */ }
    }
    try {
      child = nodeSpawn(launch.file, [...launch.args], {
        ...WINDOWS_CONPTY_LAUNCH_IDENTITY_SPAWN_OPTIONS,
        stdio: [...WINDOWS_CONPTY_LAUNCH_IDENTITY_SPAWN_OPTIONS.stdio],
        cwd: launch.cwd,
        env: { ...launch.env },
      });
    } catch {
      finish(Object.freeze({ kind: "spawn-uncertain", stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), nodeRefusal: "spawn-throw" }));
      return;
    }
    if (child.stdin == null || child.stdout == null || child.stderr == null) {
      kill();
      finish(Object.freeze({ kind: "spawn-uncertain", stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), nodeRefusal: "stdio" }));
      return;
    }
    timer = setTimeout(() => terminate("watchdog"), watchdogMs);
    child.on("spawn", () => { spawned = true; });
    child.on("error", () => {
      if (!spawned) finish(Object.freeze({ kind: "not-created", stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), nodeRefusal: "spawn-error" }));
    });
    child.stdin.on("error", () => { /* the helper's own record decides */ });
    child.stderr.on("error", () => { /* `close` decides */ });
    child.stderr.on("data", () => { /* drained and discarded */ });
    child.stdout.on("error", () => { stdoutFailed = true; });
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > WINDOWS_CONPTY_LAUNCH_IDENTITY_MAX_STDOUT_BYTES) {
        terminate("oversized");
        return;
      }
      if (terminating) return;
      chunks.push(chunk);
      if (onProgress === undefined) return;
      pending += chunk.toString("latin1");
      let at: number;
      while ((at = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        const record = parseWindowsConptyLaunchIdentityRecord(line, nonce);
        if (record === undefined || record.tag === "FINAL") continue;
        try { onProgress(Object.freeze({ record, sinceSpawnMs: counterMs() - spawnAtMs })); } catch { /* observer only */ }
      }
    });
    child.on("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
      closed = true;
      if (terminating) { onTerminatedClose?.(); return; }
      if (settled) return;
      if (!spawned) {
        finish(Object.freeze({ kind: "not-created", stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), nodeRefusal: "never-spawned" }));
        return;
      }
      if (stdoutFailed || !child.stdout!.readableEnded) {
        finish(unsettled("stdout"));
        return;
      }
      finish(classifyWindowsConptyLaunchIdentityExit({
        stdout: Buffer.concat(chunks),
        code,
        signal: closeSignal,
        nonce,
        spawnAtMs,
        closeAtMs: counterMs(),
      }));
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      child.stdin.write(launch.startupFrame);
    } catch {
      /* the bootstrap refuses a missing frame */
    }
    if (signal?.aborted === true) onAbort();
  });
}
