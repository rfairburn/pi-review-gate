/**
 * Windows-only owned synthetic diagnostic: what does `pty.pid` name under the
 * pinned `@lydell/node-pty` bundled-ConPTY path, and which held kernel identity
 * can the parent and a pipe helper actually bind?
 *
 * Deliberately NOT a top-level suite file: `npm run test:run` and the Windows
 * coverage manifest only see `tests/*.test.ts`. Run it explicitly after
 * `npm run build:test`:
 *
 *   node --test dist-test/tests/windows-conpty-wrapper-identity/wrapper-identity.test.js
 *
 * Nothing here launches a provider, sends a selector or grant, attaches to a
 * daemon, touches configuration, or creates any file or directory.
 *
 * ## What runs
 *
 * - The synthetic wrapper is the trusted System32 Windows PowerShell started as
 *   the ROOT process of a bundled-ConPTY session (`useConptyDll: true`, the
 *   shape the shipped session host and the held attach-client boundary use).
 *   It writes one complete line with its own `$PID` and kernel creation
 *   FILETIME, then reads console lines: exactly `PRG_EXIT_<nonce>` (ordinal,
 *   case-sensitive, nothing else on the line) exits 23; any other line is
 *   answered with one complete `PRG_REJECT <nonce>` line and ignored; EOF exits 24.
 * - An independent witness (the same trusted PowerShell, ordinary pipes, not on
 *   the PTY) receives only `pty.pid` and this process's PID. It opens and HOLDS
 *   its own handle to `pty.pid`, reads the kernel's facts from that handle
 *   (GetProcessId, GetProcessTimes creation, image, parent, console host), and
 *   scans THIS process's handle table for process handles that resolve to the
 *   same PID, duplicating each and asking `CompareObjectHandles` whether it is
 *   the very kernel object the witness holds. A scan with any duplicate or query
 *   failure is inconclusive and never counts as presence or absence.
 * - One memoized teardown serves the happy-path bodies and the `t.after` hook;
 *   the post-bind failure case throws a dedicated sentinel right after bind, so
 *   only the hook settles and verifies it. Each resource unwinds independently
 *   (a throwing session teardown still settles the witness and surface). It runs
 *   first the wrapper's real exact nonce exit, then
 *   only if that is not confirmed the exact owned bundled-ConPTY session close
 *   (captured agent, native PTY token, and kill method, revalidated by identity;
 *   no PID is listed or signalled), then the product reader adapter's own
 *   Worker-exit confirmation, then the witness's held-handle settlement. The
 *   parent-handle release is judged only at that checkpoint, after reader
 *   settlement.
 *
 * ## The exact refusal (no typed launch handle)
 *
 * What the pinned JS API exposes: `pty.pid`, a number. The agent consumes only
 * `conptyNative.connect(...).pid` and exposes no typed process handle. `pty.pid`
 * is 0 when `spawn()` returns and only becomes valid after the output pipe
 * connects.
 *
 * What the native scan observed, separately: at bind, an owner handle to the
 * same kernel object as the witness's held handle (`CompareObjectHandles`);
 * after PTY exit and reader settlement, no matching owner handle. The scan
 * establishes object identity only. It cannot establish whether the observed
 * handle was the original launch handle or a duplicate, or which native code
 * owned it.
 *
 * The self-report check below is CORROBORATION only: it compares a PID and
 * creation tuple with what the witness's own held handle reports. Anyone who
 * can write to the same console could print an identical copy of that tuple, so
 * it authenticates nothing, binds no pipe peer, and proves no pre-resume
 * readiness. Those claims stay false in the emitted evidence.
 *
 * ## Alternative binding this evidence supports (not implemented here)
 *
 * A trusted launch boundary that itself creates the wrapper (CreateProcess with
 * the pseudoconsole attribute, or an equivalent native launcher) retains the
 * wrapper's process handle from creation, gives the pipe helper a typed
 * duplicate (DuplicateHandle into the helper, never a PID), and the helper, on
 * each connection, opens the OS-reported peer (`GetNamedPipeClientProcessId`)
 * and requires `CompareObjectHandles` with that held duplicate plus an equal
 * kernel creation time. Those checks still succeed after the wrapper exits (this
 * diagnostic's settlement shows a signalled held handle keeping its PID and
 * creation), so an open duplicate is not proof of a live peer: keep the
 * duplicate through the handshake and require
 * `WaitForSingleObject(duplicate, 0) == WAIT_TIMEOUT` before any selector or
 * grant moves; refuse on exit or wait failure. The pipe-reported PID identifies
 * the process that opened the endpoint, not a later holder, so the wrapper must
 * keep its client endpoint non-inheritable and must not hand it off. Until such
 * a boundary exists, the pre-resume gate stays refused.
 *
 * ## Measurements
 *
 * Each case emits one compact redacted line: DA query seen, DA reply submitted
 * to the same PTY (answered case only), wrapper wake (complete self-report
 * line), exit request, PTY exit, reader settlement, witness settlement. Image
 * paths are reduced to basenames plus booleans.
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";

import * as pty from "@lydell/node-pty";

import { DEFAULT_SHUTDOWN_KILL_MS } from "../../src/session-host/instances";
import { resolveTrustedSystemPowerShell } from "../../src/session-host/network/peer-state-windows-permissions";
import { TerminalSurface } from "../../src/session-host/terminal-surface";
import { captureOwnedConptyReader, type OwnedConptyReaderRecord } from "../../src/session-host/windows-conpty-reader";
import { onExitWithCode } from "../helpers/windows-pty-exit";

const BOUND_MS = 20_000;
const NONCE_EXIT_BOUND_MS = 5_000;
const WRAPPER_EXIT_CODE = 23;
const WRAPPER_EOF_EXIT_CODE = 24;
/** ConPTY waits about 3 s for an unanswered DA1 reply; an answered wake is far earlier. */
const ANSWERED_WAKE_CEILING_MS = 2_500;

/* ----------------------------------------------------------------- scripts */

/** Synthetic wrapper: one complete identity line, then an exact ordinal exit command. */
function wrapperSource(nonce: string): string {
  return String.raw`$ErrorActionPreference='Stop'
$p=[Diagnostics.Process]::GetCurrentProcess()
$ft=$p.StartTime.ToFileTimeUtc()
$nl=[string][char]13+[char]10
[Console]::Out.Write("PRG_SELF ${nonce} $PID $ft"+$nl)
[Console]::Out.Flush()
while($true){$l=[Console]::In.ReadLine();if($null -eq $l){exit ${WRAPPER_EOF_EXIT_CODE}};if([string]::Equals($l,'PRG_EXIT_${nonce}',[StringComparison]::Ordinal)){exit ${WRAPPER_EXIT_CODE}};[Console]::Out.Write("PRG_REJECT ${nonce}"+$nl);[Console]::Out.Flush()}
`;
}

/**
 * Independent witness. Line protocol on stdin: `BIND <ptyPid> <ownerPid>`, then
 * `SETTLE`. Each answer is one `PRG_W_* <json>` line on stdout. EOF at any
 * point closes every held handle and exits nonzero.
 */
const WITNESS_SOURCE = String.raw`$ErrorActionPreference='Stop'
$Z=[IntPtr]::Zero
if($PSVersionTable.PSVersion.Major -ne 5 -or [IntPtr]::Size -ne 8){exit 5}
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgWi'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgWi').DefineType('PrgWiK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute]
$DC=$DI.GetConstructor([Type[]]@([string]))
$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
function D([string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$TB.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TA=[IntPtr[]];$TJ=[int[]];$TL=[long[]]
D 'kernel32.dll' 'OpenProcess' $TI @($TN,$TF,$TN)
D 'kernel32.dll' 'CloseHandle' $TF @($TI)
D 'kernel32.dll' 'GetProcessTimes' $TF @($TI,$TL,$TL,$TL,$TL)
D 'kernel32.dll' 'GetProcessId' $TN @($TI)
D 'kernel32.dll' 'GetExitCodeProcess' $TF @($TI,$TJ)
D 'kernel32.dll' 'WaitForSingleObject' $TN @($TI,$TN)
D 'kernel32.dll' 'QueryFullProcessImageNameW' $TF @($TI,$TN,$TY,$TJ)
D 'kernel32.dll' 'DuplicateHandle' $TF @($TI,$TI,$TI,$TA,$TN,$TF,$TN)
D 'kernel32.dll' 'CreateToolhelp32Snapshot' $TI @($TN,$TN)
D 'kernel32.dll' 'Process32FirstW' $TF @($TI,$TY)
D 'kernel32.dll' 'Process32NextW' $TF @($TI,$TY)
D 'kernelbase.dll' 'CompareObjectHandles' $TF @($TI,$TI)
D 'ntdll.dll' 'NtQueryInformationProcess' $TN @($TI,$TN,$TY,$TN,$TJ)
D 'ntdll.dll' 'NtQuerySystemInformation' $TN @($TN,$TY,$TN,$TJ)
$K=$TB.CreateType()
$Held=[Collections.Generic.List[IntPtr]]::new()
function Ct([IntPtr]$h){$cr=[long[]]::new(1);$ex=[long[]]::new(1);$kt=[long[]]::new(1);$ut=[long[]]::new(1);if(-not $K::GetProcessTimes($h,$cr,$ex,$kt,$ut)){return $null};[string]$cr[0]}
function Img([IntPtr]$h){$b=[byte[]]::new(65536);$n=[int[]]@(32767);if(-not $K::QueryFullProcessImageNameW($h,0,$b,$n)){return $null};[Text.Encoding]::Unicode.GetString($b,0,$n[0]*2)}
function Par([IntPtr]$h){$b=[byte[]]::new(48);$r=[int[]]::new(1);if($K::NtQueryInformationProcess($h,0,$b,48,$r) -ne 0){return $null};[BitConverter]::ToInt64($b,40)}
function HostPid([IntPtr]$h){$b=[byte[]]::new(8);$r=[int[]]::new(1);if($K::NtQueryInformationProcess($h,49,$b,8,$r) -ne 0){return $null};[BitConverter]::ToInt64($b,0) -band (-4L)}
function Alive([IntPtr]$h){$K::WaitForSingleObject($h,0) -eq 258}
function Facts([IntPtr]$h){[ordered]@{handlePid=$K::GetProcessId($h);creation=(Ct $h);image=(Img $h);parentPid=(Par $h);consoleHostPid=(HostPid $h);alive=(Alive $h)}}
function Scan([int]$op,[IntPtr]$hO,[int]$tp,[IntPtr]$hT){
$len=4MB;while($true){$buf=[byte[]]::new($len);$r=[int[]]::new(1);$s=$K::NtQuerySystemInformation(64,$buf,$len,$r);if($s -eq 0){break};if($s -ne -1073741820 -or $len -ge 256MB){throw "handle-table $s"};$len=[Math]::Max($len*2,$r[0]+1MB)}
$n=[BitConverter]::ToInt64($buf,0);$me=[long]$PID;$tv=$hT.ToInt64();$type=-1;$cands=[Collections.Generic.List[object]]::new()
for($i=0;$i -lt $n;$i++){$o=16+$i*40;$p=[BitConverter]::ToInt64($buf,$o+8);if($p -eq $me){if([BitConverter]::ToInt64($buf,$o+16) -eq $tv){$type=[int][BitConverter]::ToUInt16($buf,$o+30)}}elseif($p -eq $op){$cands.Add(@([BitConverter]::ToInt64($buf,$o+16),[BitConverter]::ToUInt32($buf,$o+24),[int][BitConverter]::ToUInt16($buf,$o+30)))}}
if($type -lt 0){throw 'process-type'}
$m=[Collections.Generic.List[object]]::new();$pc=0;$dupFail=0;$qFail=0
foreach($c in $cands){if($c[2] -ne $type){continue};$pc++;$d=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle($hO,[IntPtr]$c[0],[IntPtr](-1),$d,0,$false,2)){$dupFail++;continue};try{$gp=$K::GetProcessId($d[0]);if($gp -eq 0){$qFail++}elseif($gp -eq $tp){$m.Add([ordered]@{value=$c[0];access=$c[1];sameObject=[bool]$K::CompareObjectHandles($d[0],$hT)})}}finally{[void]$K::CloseHandle($d[0])}}
[ordered]@{entries=$n;ownerProcessHandles=$pc;duplicateFailures=$dupFail;queryFailures=$qFail;matching=$m.ToArray()}}
function Kids([int]$op,[long]$oct){
$snap=$K::CreateToolhelp32Snapshot(2,0);if($snap.ToInt64() -eq -1){throw 'snapshot'};$res=[Collections.Generic.List[object]]::new()
try{$e=[byte[]]::new(568);[BitConverter]::GetBytes([int]568).CopyTo($e,0);$ok=$K::Process32FirstW($snap,$e)
while($ok){$cp=[BitConverter]::ToInt32($e,8);if([BitConverter]::ToInt32($e,32) -eq $op){$res.Add($cp)};$ok=$K::Process32NextW($snap,$e)}}finally{[void]$K::CloseHandle($snap)}
$out=[Collections.Generic.List[object]]::new()
foreach($cp in $res){$h=$K::OpenProcess(0x1000,$false,$cp);if($h -eq $Z){$out.Add([ordered]@{pid=$cp;opened=$false});continue};try{$ct=Ct $h;$out.Add([ordered]@{pid=$cp;opened=$true;creation=$ct;image=(Img $h);parentPid=(Par $h);youngerThanOwner=($null -ne $ct -and [long]$ct -gt $oct)})}finally{[void]$K::CloseHandle($h)}}
$out.ToArray()}
function Emit([string]$tag,$o){[Console]::Out.WriteLine($tag+' '+(ConvertTo-Json -InputObject $o -Compress -Depth 8));[Console]::Out.Flush()}
function CloseAll{$ok=$true;foreach($h in @($Held.ToArray())){if(-not $K::CloseHandle($h)){$ok=$false}};$Held.Clear();$ok}
$line=[Console]::In.ReadLine()
if($null -eq $line -or $line -notmatch '^BIND ([1-9][0-9]{0,9}) ([1-9][0-9]{0,9})$'){exit 2}
$tp=[int]$Matches[1];$op=[int]$Matches[2];$hT=$Z;$hO=$Z;$hH=$Z
$res=[ordered]@{ok=$false;stage='open-target';witnessPid=$PID}
$t0=[Diagnostics.Stopwatch]::StartNew()
try{
$hT=$K::OpenProcess(0x101000,$false,$tp);if($hT -eq $Z){throw "open-target $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"};$Held.Add($hT)
$res.target=Facts $hT
$res.stage='open-owner'
$hO=$K::OpenProcess(0x1040,$false,$op);if($hO -eq $Z){throw "open-owner $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"};$Held.Add($hO)
$res.owner=[ordered]@{handlePid=$K::GetProcessId($hO);creation=(Ct $hO)}
$res.stage='scan';$res.ownerHandles=Scan $op $hO $tp $hT
$res.stage='children';$res.ownerChildren=Kids $op ([long]$res.owner.creation)
$hp=$res.target.consoleHostPid
if($null -ne $hp -and $hp -gt 0){$res.stage='console-host';$hH=$K::OpenProcess(0x101000,$false,[int]$hp);if($hH -ne $Z){$Held.Add($hH);$res.consoleHost=Facts $hH}}
$res.target.aliveAfterBind=(Alive $hT)
$res.ok=$true;$res.stage='bound'
}catch{$res.error=[string]$_.Exception.Message}
$res.elapsedMs=$t0.ElapsedMilliseconds
Emit 'PRG_W_BIND' $res
$line=[Console]::In.ReadLine()
if($line -cne 'SETTLE' -or -not $res.ok){[void](CloseAll);exit 3}
$set=[ordered]@{ok=$false}
try{
$w=$K::WaitForSingleObject($hT,15000);$code=[int[]]::new(1);$got=$K::GetExitCodeProcess($hT,$code)
$set.target=[ordered]@{wait=$w;exitCodeRead=$got;exitCode=$code[0];handlePid=$K::GetProcessId($hT);creation=(Ct $hT)}
$set.ownerHandles=Scan $op $hO $tp $hT
if($hH -ne $Z){$wh=$K::WaitForSingleObject($hH,15000);$hc=[int[]]::new(1);[void]$K::GetExitCodeProcess($hH,$hc);$set.consoleHost=[ordered]@{wait=$wh;exitCode=$hc[0]}}
$set.ownerChildren=Kids $op ([long]$res.owner.creation)
$set.ok=$true
}catch{$set.error=[string]$_.Exception.Message}
$set.closed=CloseAll
Emit 'PRG_W_SETTLE' $set
exit 0
`;

function encoded(source: string): string {
  return Buffer.from(source, "utf16le").toString("base64");
}

/* ------------------------------------------------------------------ types */

interface ProcFacts {
  handlePid: number;
  creation: string | null;
  image: string | null;
  parentPid: number | null;
  consoleHostPid: number | null;
  alive: boolean;
  aliveAfterBind?: boolean;
}

interface HandleMatch { value: number; access: number; sameObject: boolean }

interface HandleScan {
  entries: number;
  ownerProcessHandles: number;
  duplicateFailures: number;
  queryFailures: number;
  matching: HandleMatch[] | HandleMatch | null;
}

interface ChildFacts {
  pid: number;
  opened: boolean;
  creation?: string | null;
  image?: string | null;
  parentPid?: number | null;
  youngerThanOwner?: boolean;
}

interface WitnessBind {
  ok: boolean;
  stage: string;
  error?: string;
  witnessPid: number;
  elapsedMs: number;
  target?: ProcFacts;
  owner?: { handlePid: number; creation: string | null };
  ownerHandles?: HandleScan;
  ownerChildren?: ChildFacts[] | ChildFacts | null;
  consoleHost?: ProcFacts;
}

interface WitnessSettle {
  ok: boolean;
  error?: string;
  closed: boolean;
  target?: { wait: number; exitCodeRead: boolean; exitCode: number; handlePid: number; creation: string | null };
  ownerHandles?: HandleScan;
  consoleHost?: { wait: number; exitCode: number };
  ownerChildren?: ChildFacts[] | ChildFacts | null;
}

interface SelfReport {
  pid: number;
  creation: string;
}

/** ConvertTo-Json in Windows PowerShell 5.1 collapses one-element arrays. */
function list<T>(value: T[] | T | null | undefined): T[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/* ------------------------------------------------------- output parsing */

const ESC = String.fromCharCode(0x1b);
const CSI_OR_OSC = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^\\u0007${ESC}]*(?:\\u0007|${ESC}\\\\)`, "g");
const DA1_QUERY = `${ESC}[c`;
const DA1_REPLY = /^\x1b\[\?[\d;]*c$/;

function visibleText(raw: string): string {
  return raw.replace(CSI_OR_OSC, "");
}

/**
 * The self-report counts only as one COMPLETE line: after terminal controls are
 * stripped, the record must start a line and be followed by its terminator. A
 * PTY chunk that ends inside the creation field is never read as a shorter
 * creation, and a record embedded at the end of another line is never accepted.
 */
function parseSelfReport(raw: string, nonce: string): SelfReport | undefined {
  const match = new RegExp(`^PRG_SELF ${nonce} ([1-9][0-9]{0,9}) ([1-9][0-9]{0,19})\\r?\\n`, "m").exec(visibleText(raw));
  return match ? { pid: Number(match[1]), creation: match[2]! } : undefined;
}

/** Complete lines that are exactly `line` (line-start anchored, terminator required). */
function completeLineCount(raw: string, line: string): number {
  return visibleText(raw).match(new RegExp(`^${line}\\r?\\n`, "gm"))?.length ?? 0;
}

/**
 * Corroboration only (see the module header): the tuple must equal what the
 * witness's own held handle reports, and that handle must be the very kernel
 * object this process held at bind. It cannot tell who printed the tuple.
 */
function selfReportCorroboratesHeldWrapper(report: SelfReport, ptyPid: number, bind: WitnessBind): boolean {
  const target = bind.target;
  if (!bind.ok || target === undefined || target.creation === null) return false;
  if (!target.alive || target.aliveAfterBind !== true) return false;
  if (target.handlePid !== ptyPid) return false;
  if (ownerHandleVerdict(bind.ownerHandles) !== "same-object-held") return false;
  return report.pid === target.handlePid && report.creation === target.creation;
}

/** A scan with any duplicate/query failure proves neither presence nor absence. */
function ownerHandleVerdict(scan: HandleScan | undefined): "same-object-held" | "foreign-object-held" | "released" | "inconclusive" {
  if (scan === undefined || scan.duplicateFailures !== 0 || scan.queryFailures !== 0 || scan.ownerProcessHandles < 1) return "inconclusive";
  const matching = list(scan.matching);
  if (matching.length === 0) return "released";
  return matching.every((entry) => entry.sameObject === true) ? "same-object-held" : "foreign-object-held";
}

/* ---------------------------------------------------- owned PTY session */

/** The pinned bundled-ConPTY agent slots, addressed only by identity. */
interface BundledAgent {
  readonly _useConptyDll?: unknown;
  readonly _pty?: unknown;
  kill(): void;
}

interface BundledClose {
  readonly agent: BundledAgent;
  readonly ptyToken: number;
  readonly kill: () => void;
}

function readBundledClose(handle: pty.IPty): BundledClose | undefined {
  try {
    const agent = (handle as unknown as { readonly _agent?: unknown })._agent;
    if (typeof agent !== "object" || agent === null) return undefined;
    const candidate = agent as BundledAgent;
    if (candidate._useConptyDll !== true || typeof candidate.kill !== "function") return undefined;
    const ptyToken = candidate._pty;
    if (typeof ptyToken !== "number" || !Number.isSafeInteger(ptyToken) || ptyToken <= 0) return undefined;
    return { agent: candidate, ptyToken, kill: candidate.kill };
  } catch {
    return undefined;
  }
}

function bundledCloseIntact(handle: pty.IPty, captured: BundledClose): boolean {
  try {
    const agent = (handle as unknown as { readonly _agent?: unknown })._agent;
    return agent === captured.agent
      && captured.agent._useConptyDll === true
      && captured.agent._pty === captured.ptyToken
      && captured.agent.kill === captured.kill;
  } catch {
    return false;
  }
}

type TeardownRoute = "already-exited" | "nonce-exit" | "session-close";

interface SessionTeardown {
  route: TeardownRoute;
  nonceWriteError?: string;
  exited: boolean;
  exitCode?: number;
  readerCaptured: boolean;
  readerSettled: boolean;
  readerState?: string;
  readerRefusal?: string;
  exitRequestedAt?: number;
  exitAt?: number;
  readerSettledAt?: number;
}

/**
 * One owned bundled-ConPTY wrapper session. It writes no file: its only
 * resources are the PTY handle, the pseudoconsole it owns, and the addon's
 * conout reader Worker, all settled by `teardown`.
 */
class OwnedWrapperSession {
  exit?: { exitCode: number; signal?: number };
  exitAt?: number;
  sawOutput = false;
  private readonly exitObserved: Promise<void>;
  private readonly close: BundledClose | undefined;
  private readonly reader: OwnedConptyReaderRecord | undefined;

  constructor(readonly child: pty.IPty, private readonly nonce: string, onData: (chunk: string) => void) {
    // Captured before any listener of ours, exactly once, never rebound.
    this.close = readBundledClose(child);
    this.reader = captureOwnedConptyReader(child, { confirmationWindowMs: DEFAULT_SHUTDOWN_KILL_MS });
    let resolve!: () => void;
    this.exitObserved = new Promise<void>((continueWith) => { resolve = continueWith; });
    child.onData((chunk) => {
      this.sawOutput = true;
      onData(chunk);
    });
    child.onExit(() => { this.exitAt = performance.now(); });
    onExitWithCode(child, (event) => {
      this.exit = event;
      resolve();
    });
  }

  awaitExit(boundMs: number): Promise<boolean> {
    if (this.exit) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), boundMs);
      void this.exitObserved.then(() => { clearTimeout(timer); resolve(true); });
    });
  }

  /** The exact owned session close, routed by readiness; no PID is listed or signalled. */
  private closeOwnedSession(t: Pick<TestContext, "diagnostic">): void {
    const captured = this.close;
    if (captured === undefined || !bundledCloseIntact(this.child, captured)) {
      t.diagnostic("the owned bundled-ConPTY close could not be revalidated against the live handle, so nothing was called");
      return;
    }
    if (this.sawOutput) this.child.kill();
    else captured.kill.call(captured.agent);
  }

  async teardown(t: Pick<TestContext, "diagnostic">): Promise<SessionTeardown> {
    let route: TeardownRoute = "already-exited";
    let nonceWriteError: string | undefined;
    let exitRequestedAt: number | undefined;
    if (!this.exit) {
      route = "nonce-exit";
      exitRequestedAt = performance.now();
      try {
        this.child.write(`PRG_EXIT_${this.nonce}\r`);
      } catch (error) {
        nonceWriteError = error instanceof Error ? error.message : String(error);
      }
      if (!(await this.awaitExit(NONCE_EXIT_BOUND_MS))) {
        route = "session-close";
        t.diagnostic("the wrapper did not confirm its exact nonce exit; closing the exact owned session");
        this.closeOwnedSession(t);
      }
    }
    const exited = await this.awaitExit(BOUND_MS);
    const settlement = this.reader?.settlement;
    const readerSettled = settlement !== undefined && this.reader?.captured === true && await settlement.confirmSettlement();
    return {
      route,
      nonceWriteError,
      exited,
      exitCode: this.exit?.exitCode,
      readerCaptured: this.reader?.captured === true,
      readerSettled,
      readerState: settlement?.state,
      readerRefusal: settlement?.refusal,
      exitRequestedAt,
      exitAt: this.exitAt,
      readerSettledAt: readerSettled ? performance.now() : undefined,
    };
  }
}

/* --------------------------------------------------------------- witness */

class OwnedWitness {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private readonly waiters: Array<() => void> = [];
  exitCode: number | null | undefined;
  bound = false;
  readonly exited: Promise<void>;

  constructor(powershell: string) {
    this.child = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(WITNESS_SOURCE)], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stderr.resume();
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      this.lines.push(line);
      for (const wake of this.waiters.splice(0)) wake();
    });
    this.exited = new Promise((resolve) => {
      this.child.once("exit", (code) => {
        this.exitCode = code;
        for (const wake of this.waiters.splice(0)) wake();
        resolve();
      });
    });
  }

  send(line: string): void {
    this.child.stdin.write(`${line}\n`);
  }

  async next<T>(tag: string, boundMs = BOUND_MS): Promise<T> {
    const deadline = Date.now() + boundMs;
    for (;;) {
      const index = this.lines.findIndex((line) => line.startsWith(`${tag} `));
      if (index >= 0) return JSON.parse(this.lines.splice(index, 1)[0]!.slice(tag.length + 1)) as T;
      if (this.exitCode !== undefined) throw new Error(`witness exited (${this.exitCode}) before ${tag}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for witness ${tag}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  async bind(ptyPid: number): Promise<WitnessBind> {
    this.send(`BIND ${ptyPid} ${process.pid}`);
    const bind = await this.next<WitnessBind>("PRG_W_BIND");
    this.bound = bind.ok;
    return bind;
  }

  /**
   * Bound: held-handle settlement (SETTLE) after the wrapper's teardown. Otherwise,
   * or if that fails, EOF (the witness closes its handles), then only its own
   * child-process handle.
   */
  async finish(t: Pick<TestContext, "diagnostic">): Promise<WitnessSettle | undefined> {
    let settle: WitnessSettle | undefined;
    if (this.bound && this.exitCode === undefined) {
      this.send("SETTLE");
      try {
        settle = await this.next<WitnessSettle>("PRG_W_SETTLE");
      } catch (error) {
        t.diagnostic(`witness settlement unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (this.exitCode === undefined) {
      this.child.stdin.end();
      const exitedInTime = await Promise.race([
        this.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000)),
      ]);
      if (!exitedInTime) {
        t.diagnostic("witness did not exit; terminating it through its own child-process handle");
        this.child.kill();
        await this.exited;
      }
    }
    return settle;
  }
}

/* ------------------------------------------------------- shared teardown */

interface CaseState {
  session?: OwnedWrapperSession;
  witness?: OwnedWitness;
  surface?: TerminalSurface;
}

interface TeardownOutcome {
  session?: SessionTeardown;
  settle?: WitnessSettle;
  witnessExit?: number | null;
}

/** One memoized teardown for the body and `t.after`: wrapper, reader, then witness. */
function ownedTeardown(t: TestContext, state: CaseState): () => Promise<TeardownOutcome> {
  let pending: Promise<TeardownOutcome> | undefined;
  return () => pending ??= (async () => {
    // Independent unwinding: a throwing session teardown (for example the
    // bundled close) still releases the witness and the terminal surface.
    let session: SessionTeardown | undefined;
    let settle: WitnessSettle | undefined;
    try {
      session = await state.session?.teardown(t);
    } finally {
      try {
        settle = await state.witness?.finish(t);
      } finally {
        state.surface?.dispose();
      }
    }
    return { session, settle, witnessExit: state.witness?.exitCode };
  })();
}

function teardownSettled(outcome: TeardownOutcome): boolean {
  const session = outcome.session;
  const sessionOk = session === undefined || (session.exited && session.readerSettled);
  const witnessOk = outcome.witnessExit === undefined || outcome.witnessExit === 0 || outcome.witnessExit === 3;
  return sessionOk && witnessOk;
}

/* ------------------------------------------------------------------ case */

function bundledOpenConsolePath(): string | undefined {
  try {
    const lib = dirname(require.resolve(`@lydell/node-pty-${process.platform}-${process.arch}`));
    return join(lib, "..", "prebuilds", `${process.platform}-${process.arch}`, "conpty", "OpenConsole.exe");
  } catch {
    return undefined;
  }
}

function samePath(left: string | null | undefined, right: string | undefined): boolean {
  return typeof left === "string" && typeof right === "string" && left.toLowerCase() === right.toLowerCase();
}

function assertWrapperIdentity(bind: WitnessBind, ptyPid: number, powershell: string, self: SelfReport): void {
  assert.ok(bind.ok, `witness bind failed at ${bind.stage}: ${bind.error ?? ""}`);
  const target = bind.target!;
  const host = bind.consoleHost;
  const children = list(bind.ownerChildren);
  // pty.pid names the wrapper itself: the trusted PowerShell image, created by
  // THIS process, alive under a handle the witness still holds.
  assert.equal(target.handlePid, ptyPid, "the witness's held handle resolves to pty.pid");
  assert.ok(samePath(target.image, powershell), "pty.pid's image is the trusted System32 PowerShell, not a console host");
  assert.equal(target.parentPid, process.pid, "pty.pid's parent is this owner process");
  assert.ok(BigInt(target.creation!) > BigInt(bind.owner!.creation!), "the wrapper is younger than its owner (no stale parent PID)");
  assert.equal(target.aliveAfterBind, true, "the wrapper was alive throughout the witness bind");
  // The pseudoconsole host is a different process: the bundled OpenConsole.
  assert.ok(host !== undefined && target.consoleHostPid !== null, "the wrapper's console host was identified and held");
  assert.notEqual(target.consoleHostPid, ptyPid, "pty.pid is not the console host");
  assert.ok(samePath(host!.image, bundledOpenConsolePath()), "the console host is the OpenConsole bundled with the pinned addon");
  assert.equal(host!.parentPid, process.pid, "the bundled OpenConsole is a sibling of the wrapper under this owner");
  assert.ok(children.some((entry) => entry.pid === ptyPid && entry.youngerThanOwner === true), "the wrapper is a live owner child");
  assert.ok(children.some((entry) => entry.pid === target.consoleHostPid && entry.youngerThanOwner === true), "OpenConsole is a live owner child");
  // The owner held a handle to that exact object; the scan does not prove provenance.
  assert.equal(ownerHandleVerdict(bind.ownerHandles), "same-object-held",
    "a conclusive scan finds the owner's handle(s) naming pty.pid, all the witness's held object");
  assert.equal(typeof ptyPid, "number", "the pinned JS API exposes the wrapper only as a numeric PID");

  // Corroboration only: equal to held kernel facts; sibling and altered tuples rejected.
  assert.ok(selfReportCorroboratesHeldWrapper(self, ptyPid, bind), "the wrapper's self-report equals its held kernel identity");
  const altered: Array<[string, SelfReport]> = [
    ["sibling OpenConsole", { pid: target.consoleHostPid!, creation: host!.creation! }],
    ["right PID, other creation", { pid: ptyPid, creation: (BigInt(target.creation!) + 1n).toString() }],
    ["witness itself", { pid: bind.witnessPid, creation: target.creation! }],
  ];
  for (const [label, report] of altered) {
    assert.equal(selfReportCorroboratesHeldWrapper(report, ptyPid, bind), false, `altered tuple rejected: ${label}`);
  }
}

function assertSettled(outcome: TeardownOutcome, bind: WitnessBind, ptyPid: number): void {
  const session = outcome.session!;
  const target = bind.target!;
  assert.equal(session.route, "nonce-exit", "the wrapper left through its own exact nonce exit, not the fallback close");
  assert.equal(session.nonceWriteError, undefined, "the exact exit command was submitted to the owned PTY");
  assert.ok(session.exited, "the wrapper's own PTY exit event arrived");
  assert.equal(session.exitCode, WRAPPER_EXIT_CODE, "the PTY reports the wrapper's exact exit code");
  assert.ok(session.readerCaptured && session.readerSettled,
    `the owned conout reader confirmed its own exit (state=${session.readerState}, refusal=${session.readerRefusal ?? "none"})`);
  const settle = outcome.settle;
  assert.ok(settle?.ok, `witness settle failed: ${settle?.error ?? "no settle record"}`);
  assert.equal(settle.target?.wait, 0, "the witness's held wrapper handle is signalled");
  assert.equal(settle.target?.exitCode, WRAPPER_EXIT_CODE, "the held handle reports the same exit code as the PTY");
  assert.equal(settle.target?.handlePid, ptyPid, "the held handle still names the same PID after exit");
  assert.equal(settle.target?.creation, target.creation, "the held handle still names the same creation after exit");
  assert.equal(settle.consoleHost?.wait, 0, "the held bundled OpenConsole handle is signalled");
  // Checkpoint: after PTY exit AND reader settlement, the owner holds no handle to the wrapper.
  assert.equal(ownerHandleVerdict(settle.ownerHandles), "released",
    "a conclusive scan after reader settlement finds no owner handle naming the wrapper");
  const host = bind.consoleHost!;
  const leftovers = list(settle.ownerChildren).filter((entry) =>
    (entry.pid === ptyPid && entry.creation === target.creation)
    || (entry.pid === target.consoleHostPid && entry.creation === host.creation));
  assert.deepEqual(leftovers, [], "neither the wrapper nor its OpenConsole remains an owner child");
  assert.equal(settle.closed, true, "every witness handle closed");
  assert.equal(outcome.witnessExit, 0, "the witness exited 0");
}

type CaseMode = "da-answered" | "da-unanswered" | "post-bind-failure";

/** The one failure the post-bind case raises on purpose; nothing else is caught. */
const POST_BIND_FAILURE = new Error("synthetic failure after witness bind");

async function runCase(t: TestContext, mode: CaseMode): Promise<void> {
  const powershell = resolveTrustedSystemPowerShell();
  assert.ok(powershell !== null && basename(powershell).toLowerCase() === "powershell.exe",
    "trusted System32 Windows PowerShell 5.1 is required");
  const nonce = randomBytes(4).toString("hex");
  const state: CaseState = {};
  const teardown = ownedTeardown(t, state);
  let verifyAfterFailure: ((outcome: TeardownOutcome) => void) | undefined;
  // Registered before anything is created; memoized with the body's own call.
  // After the post-bind failure, this hook alone performs and verifies settlement.
  t.after(async () => {
    const outcome = await teardown();
    if (!teardownSettled(outcome)) throw new Error(`owned resources did not settle: ${JSON.stringify(outcome)}`);
    verifyAfterFailure?.(outcome);
  });

  const answer = mode !== "da-unanswered";
  const timing: Record<string, number> = {};
  const replyErrors: string[] = [];
  let daReplies = 0;
  let output = "";
  let t0 = 0;
  const mark = (name: string, at = performance.now()) => { if (timing[name] === undefined) timing[name] = Math.round(at - t0); };

  if (answer) {
    // The existing fixture pattern: a real TerminalSurface answers terminal
    // queries, and every reply is submitted to the same owned PTY.
    state.surface = new TerminalSurface(80, 24, {
      onReply: (reply) => {
        try {
          state.session?.child.write(reply);
        } catch (error) {
          replyErrors.push(error instanceof Error ? error.message : String(error));
          return;
        }
        if (DA1_REPLY.test(reply)) { daReplies++; mark("daReplySubmittedMs"); }
      },
    });
  }

  t0 = performance.now();
  const child = pty.spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(wrapperSource(nonce))], {
    name: "xterm-256color",
    cols: 80,
    rows: 24,
    cwd: dirname(powershell),
    env: process.env,
    useConptyDll: true,
  });
  const pidAtSpawnReturn = child.pid;
  let pidAtFirstData: number | undefined;
  state.session = new OwnedWrapperSession(child, nonce, (chunk) => {
    if (pidAtFirstData === undefined) { pidAtFirstData = child.pid; mark("firstDataMs"); }
    output += chunk;
    if (output.includes(DA1_QUERY)) mark("daQuerySeenMs");
    state.surface?.write(chunk);
  });
  const session = state.session;

  const waitFor = async (what: string, ready: () => boolean): Promise<void> => {
    const deadline = Date.now() + BOUND_MS;
    while (!ready()) {
      assert.ok(session.exit === undefined, `wrapper exited (${JSON.stringify(session.exit)}) before ${what}`);
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  let self: SelfReport | undefined;
  await waitFor("the complete wrapper self-report line", () => (self = parseSelfReport(output, nonce)) !== undefined);
  mark("wrapperWakeMs");
  const ptyPid = child.pid;
  assert.ok(Number.isSafeInteger(ptyPid) && ptyPid > 0, "pty.pid is positive once the session connected");

  // The exact ConPTY DA1 request is observed in both cases; only the answered case replies.
  assert.ok(output.includes(DA1_QUERY), "ConPTY sent the exact primary device-attributes request (ESC [ c)");
  assert.deepEqual(replyErrors, [], "every terminal reply was submitted to the owned PTY");
  if (answer) {
    assert.ok(daReplies >= 1 && timing.daReplySubmittedMs !== undefined, "a DA1 reply was submitted to the same PTY");
    assert.ok(timing.daReplySubmittedMs! >= timing.daQuerySeenMs!, "the reply followed the observed request");
    assert.ok(timing.wrapperWakeMs! < ANSWERED_WAKE_CEILING_MS, "the answered wrapper woke before ConPTY's unanswered fallback");
  } else {
    assert.equal(daReplies, 0, "nothing answered the DA1 request");
    assert.ok(timing.wrapperWakeMs! >= ANSWERED_WAKE_CEILING_MS, "the unanswered wrapper woke only after ConPTY's fallback wait");
  }

  state.witness = new OwnedWitness(powershell);
  const bind = await state.witness.bind(ptyPid);
  mark("witnessBoundMs");
  assertWrapperIdentity(bind, ptyPid, powershell, self!);

  if (mode === "post-bind-failure") {
    // An exit command with extra text is not the exact command: refused, still alive.
    child.write(`PRG_EXIT_${nonce} extra\r`);
    await waitFor("the wrapper's complete rejection line", () => completeLineCount(output, `PRG_REJECT ${nonce}`) === 1);
    assert.equal(session.exit, undefined, "an inexact exit command did not end the wrapper");
    // Stop the body here, as any failed assertion past bind would: the t.after
    // hook must settle and verify every owned resource by itself.
    verifyAfterFailure = (outcome) => verifyOutcome(outcome, "t.after");
    throw POST_BIND_FAILURE;
  }

  verifyOutcome(await teardown(), "body");

  function verifyOutcome(outcome: TeardownOutcome, settledBy: "body" | "t.after"): void {
    if (outcome.session?.exitRequestedAt !== undefined) mark("exitRequestedMs", outcome.session.exitRequestedAt);
    if (outcome.session?.exitAt !== undefined) mark("ptyExitMs", outcome.session.exitAt);
    if (outcome.session?.readerSettledAt !== undefined) mark("readerSettledMs", outcome.session.readerSettledAt);
    mark("witnessSettledMs");
    assertSettled(outcome, bind, ptyPid);
    assert.equal(completeLineCount(output, `PRG_REJECT ${nonce}`), mode === "post-bind-failure" ? 1 : 0,
      "only the deliberately inexact command was rejected; the exact command matched ordinally (no DA bytes in the line)");

    const target = bind.target!;
    const host = bind.consoleHost!;
    // One compact line per case, sized to survive truncating tool output.
    t.diagnostic(`PRG_CONPTY_WRAPPER_EVIDENCE ${JSON.stringify({
      case: mode,
      settledBy,
      pidAtSpawnReturn,
      ptyPid,
      wrapper: { image: basename(target.image ?? ""), parentIsOwner: target.parentPid === process.pid, creation: target.creation },
      consoleHost: { pid: host.handlePid, image: basename(host.image ?? ""), bundled: samePath(host.image, bundledOpenConsolePath()) },
      da: { queryObserved: output.includes(DA1_QUERY), repliesSubmitted: daReplies },
      wakeMs: timing.wrapperWakeMs,
      ownerHandle: { atBind: ownerHandleVerdict(bind.ownerHandles), afterReaderSettlement: ownerHandleVerdict(outcome.settle?.ownerHandles) },
      settlement: {
        route: outcome.session?.route,
        ptyExit: outcome.session?.exitCode,
        heldWrapper: { wait: outcome.settle?.target?.wait, exit: outcome.settle?.target?.exitCode },
        heldOpenConsole: { wait: outcome.settle?.consoleHost?.wait },
        readerSettled: outcome.session?.readerSettled,
        witnessExit: outcome.witnessExit,
      },
      timing,
      claims: {
        ptyPidNamesWrapper: true,
        ownerHeldSameObjectAtBind: true,
        ownerReleasedAfterReaderSettlement: true,
        typedLaunchHandleInJs: false,
        selfReportAuthenticated: false,
        pipePeerBound: false,
        preResumeReady: false,
      },
    })}`);
  }
}

/* ------------------------------------------------------------------ tests */

test("self-report parsing waits for the complete line and never reads a split creation", () => {
  const nonce = "0a1b2c3d";
  const full = `PRG_SELF ${nonce} 79824 134408589680607093`;
  assert.equal(parseSelfReport(`${ESC}[?25l${full.slice(0, -7)}`, nonce), undefined, "creation split mid-field is not a report");
  assert.equal(parseSelfReport(full, nonce), undefined, "a record without its terminator is not a report");
  assert.equal(parseSelfReport(`prefix ${full}\r\n`, nonce), undefined, "a record embedded in another line is not a report");
  assert.deepEqual(parseSelfReport(`banner\r\n${ESC}[?25l${full}\r\n`, nonce), { pid: 79824, creation: "134408589680607093" },
    "a record that starts its own line after stripped controls parses");
  assert.deepEqual(parseSelfReport(`${full.slice(0, -7)}${ESC}[?25h${full.slice(-7)}\r\n`, nonce),
    { pid: 79824, creation: "134408589680607093" }, "a complete line split around a control sequence parses whole");
  assert.equal(parseSelfReport(`PRG_SELF ffffffff 79824 134408589680607093\r\n`, nonce), undefined, "another nonce is ignored");
  assert.equal(completeLineCount(`PRG_REJECT ${nonce}`, `PRG_REJECT ${nonce}`), 0, "an unterminated rejection is not counted");
  assert.equal(completeLineCount(`PRG_REJECT ${nonce}\r\n`, `PRG_REJECT ${nonce}`), 1);
  assert.equal(completeLineCount(`prefix PRG_REJECT ${nonce}\r\n`, `PRG_REJECT ${nonce}`), 0, "an embedded rejection is not counted");
});

test("owner handle scans with failures are inconclusive, never presence or absence", () => {
  const scan = (overrides: Partial<HandleScan>): HandleScan => ({ entries: 10, ownerProcessHandles: 3, duplicateFailures: 0, queryFailures: 0, matching: [], ...overrides });
  assert.equal(ownerHandleVerdict(scan({})), "released");
  assert.equal(ownerHandleVerdict(scan({ duplicateFailures: 1 })), "inconclusive");
  assert.equal(ownerHandleVerdict(scan({ queryFailures: 1 })), "inconclusive");
  assert.equal(ownerHandleVerdict(scan({ ownerProcessHandles: 0 })), "inconclusive");
  assert.equal(ownerHandleVerdict(undefined), "inconclusive");
  assert.equal(ownerHandleVerdict(scan({ matching: { value: 4, access: 1, sameObject: true } })), "same-object-held");
  assert.equal(ownerHandleVerdict(scan({ matching: [{ value: 4, access: 1, sameObject: true }, { value: 8, access: 1, sameObject: false }] })), "foreign-object-held");
});

const windowsOnly = { skip: process.platform !== "win32" ? "Windows bundled ConPTY only" : false };

test("bundled ConPTY pty.pid names the held wrapper (DA answered)", windowsOnly, async (t) => {
  await runCase(t, "da-answered");
});

test("bundled ConPTY pty.pid names the held wrapper (DA unanswered)", windowsOnly, async (t) => {
  await runCase(t, "da-unanswered");
});

test("post-bind failure: inexact exit refused, t.after alone settles and verifies every owned resource", windowsOnly, async (t) => {
  await assert.rejects(runCase(t, "post-bind-failure"), (error: unknown) => error === POST_BIND_FAILURE);
});
