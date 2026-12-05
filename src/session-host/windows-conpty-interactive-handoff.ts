/**
 * Inert DIRECTED interactive Windows System ConPTY bridge for ONE fixed inert
 * synthetic client, behind the private one-use selector handoff and pre-resume
 * grant boundary (synthetic proof).
 *
 * ## What this module is (and is not)
 *
 * The next isolated proof after the private one-use handoff module: the same
 * private locator delivery and separate one-use grant, but the resumed client
 * is a PERSISTENT interactive session on the owned inbox pseudoconsole, driven
 * over a SEPARATE typed local terminal channel (input, raw VT output, resize,
 * detach) that never shares the private stdin/stdout control and record
 * channels. Nothing in the launcher, main, instances, coordinator, held attach
 * client, host composition, or any provider imports it; only its directed tests
 * construct it (the `InstancePty` import is type-only and erased). It launches
 * only inert synthetic processes (the trusted System32 Windows PowerShell 5.1
 * as helper, wrapper, synthetic client, and, in one refusal scenario, a
 * terminal impostor), uses a random synthetic locator that names nothing, and
 * carries no real selector, account, route, configuration, or provider. The
 * private-handoff module and the coordinator's `selector-transport-unavailable`
 * refusal are untouched.
 *
 * ## Channels (never mixed)
 *
 * 1. Private stdin (Node to helper): the fixed startup frame, then the closed
 *    control grammar of the private handoff (`LOC`, then `GRANT`/`VETO` as the
 *    LAST control input, which seals the stream with EOF; `CANCEL`). The
 *    session outlives this EOF: nothing interactive ever travels here.
 * 2. Private stdout (helper to Node): closed `PRG-IHB1` records only.
 * 3. Control pipe (helper and wrapper): `HELLO`, `LOC` (now with the remote
 *    value of a client-only job handle), `SUSPENDED`, `END`, `BYE`, kernel
 *    peer-authenticated in both directions exactly as in the private handoff.
 * 4. TERMINAL pipe (Node and helper): created by the helper itself with
 *    `FILE_FLAG_FIRST_PIPE_INSTANCE`, exactly one instance,
 *    `PIPE_REJECT_REMOTE_CLIENTS`, a protected current-user DACL, not
 *    inheritable (read back). Typed binary frames `type:u8 len:u16be payload`,
 *    payload at most {@linkcode WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX}
 *    bytes: Node to helper `H` (hello), `Y` (ready), `I` (input bytes), `R`
 *    (resize `cols:u16be rows:u16be`), `D` (detach, empty); helper to Node only
 *    `O` (raw VT output bytes). The selector, locator, and grant token are
 *    NEVER terminal credentials and never travel here.
 *
 * ## Terminal binding (before either side trusts a frame)
 *
 * Node has no API for the connected pipe's server process, so the binding uses
 * the fallback the task names: a channel-bound challenge through the direct
 * child's private stdout plus the helper's checked connected parent handle.
 *
 * - The helper reads its parent PID from the kernel
 *   (`NtQueryInformationProcess` `InheritedFromUniqueProcessId`), opens it once,
 *   requires its creation time to precede the helper's own (no reuse), its
 *   image to equal Node's executable (corroboration only), and alive, and HOLDS
 *   that handle for the whole session (the held handle keeps the PID from
 *   being reused). No supplied PID or console line is ever an identity.
 * - When Node connects, the helper reads NOTHING from the terminal pipe until
 *   `GetNamedPipeClientProcessId` on its own connected handle names a process
 *   that `CompareObjectHandles` proves is that very held parent object (same
 *   creation time, both alive, PID re-read unchanged). A wrong or unbound
 *   peer is refused before any locator leaves the helper and before any grant
 *   can be asked for.
 * - Node's `H` carries a fresh terminal-only challenge `cn`; the helper answers
 *   on its private stdout (`TERM` record) with `proof = SHA-256(domain | nonce
 *   | cn)` prefix and a fresh helper challenge `sc`. Only the server that read
 *   `cn` on Node's connected handle can produce `proof`, and only Node's
 *   direct child writes that stdout, so Node knows its connected server is its
 *   own helper (a relay is impossible: the single instance accepts only the
 *   kernel-proven Node object as client). Node answers `Y` with `sc`, proving
 *   the terminal client is the reader of that private stdout. The helper
 *   checks `Y` and the kernel peer again and emits `TBOUND`; only after Node
 *   accepts that native `TBOUND` for its still-connected terminal does it
 *   write the locator to the private stdin (a wrong `Y` therefore means the
 *   locator never leaves Node), and the helper refuses any `LOC` that arrives
 *   before its own binding (`control-early-locator`), so `TBOUND` precedes
 *   `LOCATED` on both sides.
 *
 * ## Ownership
 *
 * The owned job (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, read back) holds ONLY
 * the synthetic client: the wrapper is created outside it (admission requires
 * that it is NOT a member) and tracked by its exact creation-held handle; the
 * helper duplicates an assign-only job handle into the authenticated wrapper
 * with the locator, the wrapper names it in the client's
 * `PROC_THREAD_ATTRIBUTE_JOB_LIST` (so the client is in the job from creation),
 * and the helper closes that remote handle itself (`DUPLICATE_CLOSE_SOURCE`)
 * right after the `SUSPENDED` report, before admission. The terminal impostor
 * (one refusal scenario) is likewise tracked by its exact held handle.
 *
 * Crash safety does not depend on the helper surviving: the helper's own
 * supervisor job (`KILL_ON_JOB_CLOSE` plus `SILENT_BREAKAWAY_OK`, read back;
 * the helper holds its only handle) receives the wrapper and the impostor AT
 * CREATION through `PROC_THREAD_ATTRIBUTE_JOB_LIST`, so if the helper dies
 * (for instance Node's watchdog kills it while a child is still suspended) the
 * kernel closes that job and ends exactly those children. Admission requires
 * the wrapper and impostor to be members, and the client NOT to be (silent
 * breakaway keeps it only in the client job, which the helper likewise holds
 * alone, so it too dies with the helper); a host where that cannot be
 * established is refused. Teardown terminates the admitted client by handle,
 * the client job, and any still-running held wrapper/impostor by their exact
 * handles, then witnesses every one and both jobs empty. No daemon, other job,
 * PID, or unrelated process is ever touched.
 *
 * ## Readiness versus settlement
 *
 * `ready` resolves `resumed` only from the ordered, reconciled native records
 * `CLIENT` and `RESUMED` (same kernel PID and creation as the grant Node wrote,
 * `ResumeThread` previous count exactly 1, exactly one resume, the native
 * resume stamp strictly before the absolute cutoff on the shared counter) after
 * a bound terminal; never from terminal traffic. The settled receipt comes
 * later, from the helper's FINAL record and exit: `detached` (Node's exact
 * `D`), `exited` (the client exited on its own with the exact operand tag), or
 * a refusal/failure. A terminal EOF, read or write fault, malformed frame,
 * lost wrapper, lost parent, or lost pseudoconsole is `failed`, never success.
 * On the client's own exit the helper keeps forwarding in two phases, both
 * bounded by {@linkcode WINDOWS_CONPTY_INTERACTIVE_END_MS}, else `failed`
 * (`term-drain`). First a preliminary quiet interval (before the wrapper is
 * told to end): the queue must empty with every write completed and the
 * output quiet for {@linkcode WINDOWS_CONPTY_INTERACTIVE_DRAIN_QUIET_MS}
 * (`exitQuiet`). Then, after the wrapper exited, the final drain: the helper
 * starts the pseudoconsole close on its background thread while the terminal
 * pipe stays open, and keeps forwarding until native pseudoconsole EOF, the
 * close thread's completion, and the successful completion of every queued
 * terminal write; only then is `drained` set and the terminal pipe closed
 * (input and resizes arriving in that phase are parsed but not applied).
 * Terminal reads stay checked in both phases (an EOF without a detach, a read
 * fault, or a malformed frame is `failed`). Node then must
 * consume the channel itself to a clean readable EOF at a frame boundary
 * (`terminalDrained`); otherwise, for instance a reader paused through
 * settlement, the receipt is never `exited`. On the exact detach, queued
 * output is discarded deliberately (counted); an in-flight write is finished
 * or explicitly cancelled by the helper before the verdict, and only a
 * completed write or a cancellation attributable to that call is accepted; any
 * other write outcome is `failed`. No success FINAL is written without
 * checking the terminal write outcome (`termWriteOk`).
 *
 * An abort after the grant sealed the private stdin but before Node accepted
 * `RESUMED` is latched: nothing is retracted or replayed; a proven resume gets
 * the exact detach once, anything else settles by the helper's own verdict
 * under the still-armed startup watchdog.
 *
 * ## Pressure and bounds
 *
 * Frames are at most {@linkcode WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX}
 * bytes. The helper keeps one outstanding terminal write and stops reading the
 * pseudoconsole while more than {@linkcode WINDOWS_CONPTY_INTERACTIVE_OUT_MAX}
 * bytes are queued for Node (so a paused Node backs up into the client); it
 * keeps one outstanding pseudoconsole input write and stops reading the
 * terminal pipe while more than {@linkcode WINDOWS_CONPTY_INTERACTIVE_IN_MAX}
 * bytes are pending. Every Node terminal write is bounded: input that would
 * exceed its pending bound is refused (throws, writing nothing); resizes
 * coalesce into at most one pending frame that is written only once the
 * writer is empty; the detach (preceded by any pending resize) always fits, so
 * the writer never holds more than
 * {@linkcode WINDOWS_CONPTY_INTERACTIVE_WRITE_BOUND} bytes. Node buffers at most
 * {@linkcode WINDOWS_CONPTY_INTERACTIVE_PRE_READY_MAX} output bytes before
 * readiness. Pseudoconsole data is never parsed for control: before the
 * resume the helper only answers the pseudoconsole's device-attributes query
 * as the owning terminal and forwards nothing; after the resume it forwards
 * raw bytes and answers nothing.
 *
 * ## System versus bundled ConPTY
 *
 * Like its predecessors this uses the INBOX ConPTY; the shipped session host's
 * bundled `conpty.dll` is not loaded into the trusted helper.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type { InstancePty } from "./instances";
import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import { buildWindowsClaudeCustodySupervisorEnvironment } from "./native-windows-claude-host-composition";
import { resolveTrustedSystemPowerShell } from "./network/peer-state-windows-permissions";

/* --------------------------------------------------------------- constants */

/** Exit-code base of the helper's reserved range ("PRT\0"). */
export const WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE = 0x5052_5400;

/** Helper exit codes paired with each closed FINAL kind. */
export const WINDOWS_CONPTY_INTERACTIVE_EXIT = Object.freeze({
  detached: 0,
  "not-created": WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 1,
  refused: WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 2,
  unsettled: WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 3,
  cancelled: WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 4,
  failed: WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 5,
  vetoed: WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 6,
  uncertain: WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 7,
  exited: WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 8,
} as const);

/** Bootstrap refusals (no source ran, so nothing was created): BASE + 50..59. */
export const WINDOWS_CONPTY_INTERACTIVE_BOOT_FAIL_MIN = WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 50;
export const WINDOWS_CONPTY_INTERACTIVE_BOOT_FAIL_MAX = WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 59;

/** Exit code the helper gives the processes it terminates. */
export const WINDOWS_CONPTY_INTERACTIVE_TERMINATE_CODE = WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE + 0x30;

/** Synthetic client exits: `TAG_BASE + 24-bit tag` on `exit`, else the fixed codes below. */
export const WINDOWS_CONPTY_INTERACTIVE_CLIENT_TAG_BASE = 0x0100_0000;
export const WINDOWS_CONPTY_INTERACTIVE_CLIENT_EXIT = Object.freeze({
  badOperand: 0x0200_0001,
  noConsole: 0x0200_0002,
  consoleEof: 0x0200_0003,
} as const);

/** Wrapper exit codes (observed on the helper's held wrapper handle). */
export const WINDOWS_CONPTY_INTERACTIVE_WRAPPER_EXIT = Object.freeze({
  ok: 0, version: 30, connect: 31, serverPid: 32, serverOpen: 33, serverIdentity: 34, serverPidChanged: 35,
  inheritable: 36, protocol: 37, clientCreate: 38, eof: 39,
} as const);

/** Bound on the wrapper's `SUSPENDED` report, measured from the `LOC` send. */
export const WINDOWS_CONPTY_INTERACTIVE_REPORT_MS = 2_000;
/** Bound on the terminal binding (connect, kernel peer, `H`, `Y`), from the start of that stage. */
export const WINDOWS_CONPTY_INTERACTIVE_TERM_MS = 2_000;
/** Bound on the wrapper's `BYE` and exit after the session ends. */
export const WINDOWS_CONPTY_INTERACTIVE_END_MS = 10_000;
/** Helper-side settlement bound after the attempt or session stops. */
export const WINDOWS_CONPTY_INTERACTIVE_CLEANUP_MS = 5_000;
/** After a Node-side termination, how long Node waits to observe the owned helper's close. */
export const WINDOWS_CONPTY_INTERACTIVE_WATCHDOG_CLOSE_MS = 5_000;
/** Largest accepted attempt deadline (helper spawn through client resume). */
export const WINDOWS_CONPTY_INTERACTIVE_MAX_DEADLINE_MS = 15_000;
/** Largest accepted helper stdout (records only; terminal bytes never travel there). */
export const WINDOWS_CONPTY_INTERACTIVE_MAX_STDOUT_BYTES = 64 * 1024;
/** Longest control line on the private stdin and control pipe (characters, without the newline). */
export const WINDOWS_CONPTY_INTERACTIVE_FRAME_MAX = 200;
/** Largest terminal frame payload in either direction. */
export const WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX = 4096;
/** Helper: queued VT bytes for Node above which it stops reading the pseudoconsole. */
export const WINDOWS_CONPTY_INTERACTIVE_OUT_MAX = 64 * 1024;
/** Helper: pending input bytes above which it stops reading the terminal pipe. Node: its own pending-input bound. */
export const WINDOWS_CONPTY_INTERACTIVE_IN_MAX = 64 * 1024;
/** Node: VT bytes it buffers between the bound terminal and readiness. */
export const WINDOWS_CONPTY_INTERACTIVE_PRE_READY_MAX = 64 * 1024;
/**
 * Node: the most bytes its terminal writer can ever hold unsent. Input is refused above
 * {@linkcode WINDOWS_CONPTY_INTERACTIVE_IN_MAX}; resizes coalesce into at most one pending 7-byte frame; one 3-byte
 * detach frame always fits behind them.
 */
export const WINDOWS_CONPTY_INTERACTIVE_WRITE_BOUND = WINDOWS_CONPTY_INTERACTIVE_IN_MAX + 7 + 3;
/** Helper: after the client's own exit, output must stay quiet this long (and the queue be empty) before the drain ends. */
export const WINDOWS_CONPTY_INTERACTIVE_DRAIN_QUIET_MS = 300;
/** Helper instrumentation (`term-stall`): how long it stops reading the terminal pipe after the resume. */
export const WINDOWS_CONPTY_INTERACTIVE_STALL_MS = 3_000;
/** Lines the synthetic client prints for its `burst` command. */
export const WINDOWS_CONPTY_INTERACTIVE_BURST_LINES = 1_200;
/** Accepted pseudoconsole size range. */
export const WINDOWS_CONPTY_INTERACTIVE_MAX_COLS = 500;
export const WINDOWS_CONPTY_INTERACTIVE_MAX_ROWS = 300;

/** Startup frame magic, followed by 8 decimal digits and `\n`; also the stdout record prefix. */
export const WINDOWS_CONPTY_INTERACTIVE_MAGIC = "PRG-IHB1 ";
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_CONPTY_INTERACTIVE_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 128 * 1024;
const STARTUP_FRAME_MS = 10_000;
const NONCE_PATTERN = /^[0-9a-f]{32}$/u;
const LOCATOR_PATTERN = /^[0-9a-f]{64}$/u;
const PIPE_PATTERN = /^prg-ihb1-c-[0-9a-f]{32}$/u;
const TERM_PIPE_PATTERN = /^prg-ihb1-t-[0-9a-f]{32}$/u;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
/** Domain separators. */
const ACK_DOMAIN = "PRG-IHB1-ACK|";
const CLIENT_DOMAIN = "PRG-IHB1-CLIENT|";
const TERM_DOMAIN = "PRG-IHB1-TERM|";

/** Terminal frame types. */
export const WINDOWS_CONPTY_INTERACTIVE_FRAME = Object.freeze({
  hello: 0x48, ready: 0x59, input: 0x49, resize: 0x52, detach: 0x44, output: 0x4f,
} as const);

export const WINDOWS_CONPTY_INTERACTIVE_SCENARIOS = Object.freeze([
  // positive (the owner decides grant or veto)
  "exact",
  // helper-side refusals and controls
  "term-squat", "term-foreign", "pty-forgery", "term-read-fault", "term-stall", "term-drain-fault", "drain-read-fault", "detach-write-fault",
  // the helper stalls inside a suspended-child window (Node's watchdog then kills it): crash-safe child ownership
  "crash-held", "crash-impostor",
  // Node-side instrumentation of the terminal client and the private stdin writer
  "term-unbound", "term-proof-wrong", "term-ready-wrong", "term-early-input", "term-eof", "grant-late", "loc-early",
] as const);
export type WindowsConptyInteractiveScenario = typeof WINDOWS_CONPTY_INTERACTIVE_SCENARIOS[number];

/** How Node spawns the helper: private pipes, hidden, NOT detached, never through a shell. */
export const WINDOWS_CONPTY_INTERACTIVE_SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ------------------------------------------------------------- derivations */

const sha256 = (text: string): Buffer => createHash("sha256").update(text, "ascii").digest();

/** The wrapper's locator-bound acknowledgement (16 hex). */
export function windowsConptyInteractiveAck(nonce: string, locator: string): string {
  return sha256(`${ACK_DOMAIN}${nonce}|${locator}`).subarray(0, 8).toString("hex");
}

/** The synthetic client's `exit` code for `locator` as its operand. */
export function windowsConptyInteractiveClientTag(locator: string): number {
  const h = sha256(`${CLIENT_DOMAIN}${locator}`);
  return WINDOWS_CONPTY_INTERACTIVE_CLIENT_TAG_BASE + h[0]! * 65536 + h[1]! * 256 + h[2]!;
}

/** The helper's terminal proof (16 hex) for Node's terminal-only challenge `cn`. */
export function windowsConptyInteractiveTermProof(nonce: string, challenge: string): string {
  return sha256(`${TERM_DOMAIN}${nonce}|${challenge}`).subarray(0, 8).toString("hex");
}

/* ---------------------------------------------------------- control frames */

/** Node's private-stdin control frames (the private handoff's closed grammar). Throws for malformed input. */
export function windowsConptyInteractiveControlFrame(
  frame:
    | { readonly kind: "locator"; readonly nonce: string; readonly locator: string }
    | { readonly kind: "grant"; readonly nonce: string; readonly clientPid: string; readonly clientCreation: string; readonly token: string }
    | { readonly kind: "veto"; readonly nonce: string }
    | { readonly kind: "cancel"; readonly nonce: string },
): string {
  if (!NONCE_PATTERN.test(frame.nonce)) throw new Error("nonce malformed");
  switch (frame.kind) {
    case "locator":
      if (!LOCATOR_PATTERN.test(frame.locator)) throw new Error("locator malformed");
      return `LOC ${frame.nonce} ${frame.locator}\n`;
    case "grant":
      if (!/^[1-9][0-9]{0,9}$/u.test(frame.clientPid) || !/^[1-9][0-9]{0,19}$/u.test(frame.clientCreation)) throw new Error("client identity malformed");
      if (!NONCE_PATTERN.test(frame.token)) throw new Error("token malformed");
      return `GRANT ${frame.nonce} seq=1 pid=${frame.clientPid} ct=${frame.clientCreation} token=${frame.token}\n`;
    case "veto":
      return `VETO ${frame.nonce} seq=1\n`;
    case "cancel":
      return `CANCEL ${frame.nonce}\n`;
    default:
      throw new Error("frame kind");
  }
}

/* --------------------------------------------------------- terminal frames */

/** One typed terminal frame. */
export interface WindowsConptyInteractiveTerminalFrame {
  readonly type: number;
  readonly payload: Buffer;
}

/** Encode one terminal frame; throws for an unknown type or an out-of-range payload. */
export function encodeWindowsConptyInteractiveTerminalFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (!(Object.values(WINDOWS_CONPTY_INTERACTIVE_FRAME) as number[]).includes(type)) throw new Error("frame type");
  if (!Buffer.isBuffer(payload) || payload.length > WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX) throw new Error("frame payload");
  const header = Buffer.from([type, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

/** The resize payload: `cols:u16be rows:u16be`, within the accepted range. */
export function windowsConptyInteractiveResizePayload(cols: number, rows: number): Buffer {
  if (!Number.isInteger(cols) || cols < 1 || cols > WINDOWS_CONPTY_INTERACTIVE_MAX_COLS
    || !Number.isInteger(rows) || rows < 1 || rows > WINDOWS_CONPTY_INTERACTIVE_MAX_ROWS) {
    throw new RangeError("resize out of range");
  }
  return Buffer.from([cols >> 8, cols & 0xff, rows >> 8, rows & 0xff]);
}

/**
 * A bounded incremental decoder of terminal frames. `push` returns every
 * complete frame or throws (and stays failed) on an oversized length.
 */
export function createWindowsConptyInteractiveFrameDecoder(): { push(chunk: Buffer): WindowsConptyInteractiveTerminalFrame[]; readonly pending: number } {
  let buffer: Buffer = Buffer.alloc(0);
  let failed = false;
  return {
    push(chunk: Buffer): WindowsConptyInteractiveTerminalFrame[] {
      if (failed) throw new Error("decoder failed");
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      const frames: WindowsConptyInteractiveTerminalFrame[] = [];
      while (buffer.length >= 3) {
        const length = buffer[1]! * 256 + buffer[2]!;
        if (length > WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX) {
          failed = true;
          throw new Error("frame oversized");
        }
        if (buffer.length < 3 + length) break;
        frames.push(Object.freeze({ type: buffer[0]!, payload: Buffer.from(buffer.subarray(3, 3 + length)) }));
        buffer = buffer.subarray(3 + length);
      }
      return frames;
    },
    get pending(): number { return buffer.length; },
  };
}

/* ------------------------------------------------------------------ scripts */

/** Fixed command-line bootstrap; placeholders are decimal integers and the source SHA-256. */
export const WINDOWS_CONPTY_INTERACTIVE_BOOTSTRAP_TEMPLATE = String.raw`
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
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-IHB1 ([0-9]{8})\n$')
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
 * The fixed inert synthetic interactive client (ONE line, locator-free), read
 * by the pinned PowerShell from its private stdin (`-File -`). The final argv
 * operand stays DATA (`GetCommandLineArgs`), is checked for shape, reduced to
 * its domain-separated tag, and dropped. It opens its own console (`CONIN$`,
 * `CONOUT$`), prints a banner and a prompt, echoes each cooked input line in a
 * VT colour (printable ASCII only), answers `size` with the console window it
 * sees, and on `exit` exits with the operand tag. It never reads stdin for
 * input, never evaluates input, and has no other command.
 */
export const WINDOWS_CONPTY_INTERACTIVE_CLIENT_TEMPLATE = String.raw`
$a=[Environment]::GetCommandLineArgs();$o=$a[$a.Count-1];if($a.Count -lt 2 -or $o -cnotmatch '^[0-9a-f]{64}$'){exit __BAD__};$h=[Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes('__DOMAIN__'+$o));$o=$null;$a=$null;$x=__TAG_BASE__+($h[0]*65536)+($h[1]*256)+$h[2];$Z=[IntPtr]::Zero;$B=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgIc'),[Reflection.Emit.AssemblyBuilderAccess]::Run).DefineDynamicModule('PrgIc').DefineType('PrgIcK',[Reflection.TypeAttributes]'Public,Abstract,Sealed');$DI=[Runtime.InteropServices.DllImportAttribute];$DC=$DI.GetConstructor([Type[]]@([string]));$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'));foreach($d in @(@('CreateFileW',[IntPtr],@([byte[]],[int],[int],[IntPtr],[int],[int],[IntPtr])),@('ReadFile',[bool],@([IntPtr],[byte[]],[int],[int[]],[IntPtr])),@('WriteFile',[bool],@([IntPtr],[byte[]],[int],[int[]],[IntPtr])),@('GetConsoleMode',[bool],@([IntPtr],[int[]])),@('SetConsoleMode',[bool],@([IntPtr],[int])),@('GetConsoleScreenBufferInfo',[bool],@([IntPtr],[byte[]])))){$mb=$B.DefineMethod($d[0],[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$d[1],[Type[]]$d[2]);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@('kernel32.dll'),$DF,[object[]]@($true)))};$K=$B.CreateType();$ci=$K::CreateFileW([Text.Encoding]::Unicode.GetBytes('CONIN$'+[char]0),-1073741824,3,$Z,3,0,$Z);$co=$K::CreateFileW([Text.Encoding]::Unicode.GetBytes('CONOUT$'+[char]0),-1073741824,3,$Z,3,0,$Z);if($ci -eq [IntPtr](-1) -or $co -eq [IntPtr](-1) -or $ci -eq $Z -or $co -eq $Z){exit __NOCON__};$cm=[int[]]::new(1);if($K::GetConsoleMode($co,$cm)){[void]$K::SetConsoleMode($co,($cm[0] -bor 5))};function HiW([string]$s){$wb=[Text.Encoding]::ASCII.GetBytes($s);$wn=[int[]]::new(1);[void]$K::WriteFile($co,$wb,$wb.Length,$wn,$Z)};$e=[string][char]27;$nl=[string][char]13+[char]10;HiW ('PRG-IHB1 synthetic session'+$nl+'> ');$buf=[byte[]]::new(512);$acc='';while($true){$n=[int[]]::new(1);if(-not $K::ReadFile($ci,$buf,512,$n,$Z) -or $n[0] -le 0){exit __EOF__};$acc+=[Text.Encoding]::ASCII.GetString($buf,0,$n[0]);if($acc.Length -gt 4096){$acc=$acc.Substring($acc.Length-4096)};while(($i=$acc.IndexOf([char]10)) -ge 0){$l=($acc.Substring(0,$i).TrimEnd([char]13)) -replace '[^ -~]','?';$acc=$acc.Substring($i+1);if($l -ceq 'exit'){HiW ('EXITING'+$nl);exit $x};if($l -ceq 'burst'){for($bi=0;$bi -lt __BURST__;$bi++){HiW ('B'+$bi+' '+('b'*60)+$nl)}};if($l -ceq 'size'){$q=[byte[]]::new(22);[void]$K::GetConsoleScreenBufferInfo($co,$q);HiW ('SIZE '+([BitConverter]::ToInt16($q,14)-[BitConverter]::ToInt16($q,10)+1)+'x'+([BitConverter]::ToInt16($q,16)-[BitConverter]::ToInt16($q,12)+1))}else{HiW ($e+'[32mECHO '+$l+$e+'[0m')};HiW ($nl+'> ')}}
`;

/** The client's fixed arguments before its single final operand (the program arrives on stdin). */
export const WINDOWS_CONPTY_INTERACTIVE_CLIENT_ARGS = "-NoLogo -NoProfile -NonInteractive -File -";

/**
 * The synthetic terminal wrapper (runs on the owned pseudoconsole, OUTSIDE the
 * client job). `@@SRV_PID@@` and `@@SRV_CT@@` are the helper's own kernel
 * identity, substituted by the helper. It never reads its console. It creates
 * the client in the job whose assign-only handle value arrives with `LOC`; the
 * helper, not the wrapper, closes that handle.
 */
export const WINDOWS_CONPTY_INTERACTIVE_WRAPPER_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$N='__NONCE__';$Pn='__PIPE__';$Mode='__MODE__';$Sp=@@SRV_PID@@;$Sc='@@SRV_CT@@';$Z=[IntPtr]::Zero;$Hc=$Z
$Ps=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__PS__'));$Cwd=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__CWD__'));$CliArgs=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__CLI_ARGS__'));$Prog=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__CLI_PROG__'))
if($PSVersionTable.PSVersion.Major -ne 5 -or [IntPtr]::Size -ne 8){exit 30}
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgIw'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgIw').DefineType('PrgIwK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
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
HwDef 'CreatePipe' $TF @($TA,$TA,$TI,$TN)
HwDef 'SetHandleInformation' $TF @($TI,$TN,$TN)
HwDef 'CreateFileW' $TI @($TY,$TN,$TN,$TY,$TN,$TN,$TI)
HwDef 'InitializeProcThreadAttributeList' $TF @($TI,$TN,$TN,$TA)
HwDef 'UpdateProcThreadAttribute' $TF @($TI,$TN,$TI,$TI,$TI,$TI,$TI)
HwDef 'WriteFile' $TF @($TI,$TY,$TN,$TJ,$TI)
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
HwSend ('HELLO pid='+$PID+' inh=0 srv=1'+$nl)
$m=[regex]::Match((HwRead),'^LOC '+$N+' ([0-9a-f]{64}) job=([1-9][0-9]{0,18})$');if(-not $m.Success){HwQuit 37}
$loc=$m.Groups[1].Value;$jh=[IntPtr][long]$m.Groups[2].Value
$ack=-join([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes('__ACK_DOMAIN__'+$N+'|'+$loc))[0..7]|%{$_.ToString('x2')})
$pr=[IntPtr[]]::new(1);$pw=[IntPtr[]]::new(1);if(-not $K::CreatePipe($pr,$pw,$Z,0)){HwQuit 38};if(-not $K::SetHandleInformation($pr[0],1,1)){HwQuit 38}
$sa=[byte[]]::new(24);[BitConverter]::GetBytes([int]24).CopyTo($sa,0);[BitConverter]::GetBytes([int]1).CopyTo($sa,16)
$nul=$K::CreateFileW((HwWz 'NUL'),0x40000000,3,$sa,3,0,$Z);if($nul -eq [IntPtr](-1) -or $nul -eq $Z){HwQuit 38}
$sz=[IntPtr[]]::new(1);[void]$K::InitializeProcThreadAttributeList($Z,2,0,$sz);$al=[Runtime.InteropServices.Marshal]::AllocHGlobal($sz[0]);if(-not $K::InitializeProcThreadAttributeList($al,2,0,$sz)){HwQuit 38}
$hb=[Runtime.InteropServices.Marshal]::AllocHGlobal(16);[Runtime.InteropServices.Marshal]::WriteIntPtr($hb,0,$pr[0]);[Runtime.InteropServices.Marshal]::WriteIntPtr($hb,8,$nul)
if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x20002,$hb,[IntPtr]16,$Z,$Z)){HwQuit 38}
$jb=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);[Runtime.InteropServices.Marshal]::WriteIntPtr($jb,0,$jh)
if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x2000D,$jb,[IntPtr]8,$Z,$Z)){HwQuit 38}
$si=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($si,0);[BitConverter]::GetBytes([int]0x100).CopyTo($si,60);[BitConverter]::GetBytes($pr[0].ToInt64()).CopyTo($si,80);[BitConverter]::GetBytes($nul.ToInt64()).CopyTo($si,88);[BitConverter]::GetBytes($nul.ToInt64()).CopyTo($si,96);[BitConverter]::GetBytes($al.ToInt64()).CopyTo($si,104);$pi=[byte[]]::new(24)
$ok=$K::CreateProcessW((HwWz $Ps),(HwWz ('"'+$Ps+'" '+$CliArgs+' '+$loc)),$Z,$Z,$true,0x80404,$Z,(HwWz $Cwd),$si,$pi)
$loc=$null;$m=$null;[void]$K::CloseHandle($pr[0]);[void]$K::CloseHandle($nul)
if(-not $ok){[void]$K::CloseHandle($pw[0]);HwQuit 38}
$Hc=[IntPtr][BitConverter]::ToInt64($pi,0);$ht=[BitConverter]::ToInt64($pi,8);$cp=[BitConverter]::ToUInt32($pi,16);$tid=[BitConverter]::ToUInt32($pi,20)
$pb=[Text.Encoding]::ASCII.GetBytes($Prog+[char]13+[char]10);$wn=[int[]]::new(1);$wok=$K::WriteFile($pw[0],$pb,$pb.Length,$wn,$Z);[void]$K::CloseHandle($pw[0]);if(-not $wok -or $wn[0] -ne $pb.Length){HwQuit 38}
HwSend ('SUSPENDED pid='+$cp+' tid='+$tid+' hp='+$Hc.ToInt64()+' ht='+$ht+' inh=0 ack='+$ack+$nl)
if((HwRead) -cne ('END '+$N)){HwQuit 37}
HwSend ('BYE'+$nl);exit 0
`;

/**
 * The `term-foreign` impostor: a same-image, same-user process (outside the
 * client job, held by the helper) that connects to the TERMINAL pipe first and
 * forges Node's exact hello. Only the kernel peer check can refuse it.
 */
export const WINDOWS_CONPTY_INTERACTIVE_TERMINAL_IMPOSTOR_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$c=[IO.Pipes.NamedPipeClientStream]::new('.','__TPIPE__',[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification,[IO.HandleInheritability]::None)
$c.Connect(10000)
$p=[Text.Encoding]::ASCII.GetBytes('__NONCE__ '+('a'*32));$x=[byte[]]::new(3+$p.Length);$x[0]=72;$x[1]=0;$x[2]=[byte]$p.Length;[Array]::Copy($p,0,$x,3,$p.Length);$c.Write($x,0,$x.Length);$c.Flush()
while($c.ReadByte() -ge 0){}
exit 0
`;

/**
 * The helper body; travels only as the startup frame. String data is base64;
 * every reported value is a token (`[0-9A-Za-z.:-]`). PowerShell 5.1 syntax
 * only; no backticks, no dollar-brace, every statement value consumed, and
 * stdout carries only `HfRec` records. The locator exists only in memory, on
 * the private stdin, and on the authenticated control pipe; it is never
 * recorded and never touches the terminal pipe.
 */
export const WINDOWS_CONPTY_INTERACTIVE_SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$TermCode=__TERM_CODE__;$Z=[IntPtr]::Zero
$Scenario='__SCENARIO__';$RunEnd=[double]'__DEADLINE_MS__';$EndMs=__END_MS__;$CleanupMs=__CLEANUP_MS__;$ReportMs=__REPORT_MS__;$TermMs=__TERM_MS__;$FrameMax=__FRAME_MAX__;$TFrameMax=__TFRAME_MAX__;$OutMax=__OUT_MAX__;$InMax=__IN_MAX__;$QuietMs=__QUIET_MS__;$StallMs=__STALL_MS__;$TagBase=__TAG_BASE__;$MaxCols=__MAX_COLS__;$MaxRows=__MAX_ROWS__
$PipeName='__PIPE__';$TPipeName='__TPIPE__'
$S=@{Created=$false;Maybe=$false;Acquired=$false;CmdHash=$null;Resumed=$false;ResumeAttempted=$false;ResumeCount=0;GrantSeq=0;Trapped=$false;Stopping=$false;CloseFail=$false;Stage='boot';CtlPhase='loc';Job=$Z;Pc=$Z;Wrap=$null;Imp=$null;Cli=$null;PipeH=$Z;Srv=$null;Conn=$null;TPipeH=$Z;TSrv=$null;TConn=$null;Par=$Z;ParPid=$null;ParCt=$null;PtyIn=$null;PtySt=$null;Pty=[Text.StringBuilder]::new();Da=0;Loc=$null;Ack=$null;Tag=$null;Decision=$null;Grant=$null;Lost=$null;Live=$false;Detach=$false;JobRemote=$null;OutBytes=0;InBytes=0;InFrames=0;Resizes=0;OutPressure=0;TBound=$false;Sup=$Z;Draining=$false;Dropped=0;PcCloseThread=$null;PcCloseAt=0}
$F=[ordered]@{}
$Owned=[Collections.Generic.List[IntPtr]]::new();$Mem=[Collections.Generic.List[IntPtr]]::new()
$Freq=[double][Diagnostics.Stopwatch]::Frequency;$Inv=[Globalization.CultureInfo]::InvariantCulture
$HfOut=[Console]::OpenStandardOutput()
$Ctl=@{Task=$null;Buf=[Text.StringBuilder]::new();Chars=[char[]]::new(1024);Q=[Collections.Generic.Queue[string]]::new();Eof=$false;Bad=$false}
$Pf=@{Task=$null;Buf=[Text.StringBuilder]::new();Bytes=[byte[]]::new(1024);Q=[Collections.Generic.Queue[string]]::new();Eof=$false;Bad=$false;ReadFault=$false}
$Tm=@{Task=$null;Bytes=[byte[]]::new(8192);Acc=[Collections.Generic.List[byte]]::new();Q=[Collections.Generic.Queue[object]]::new();QBytes=0;Eof=$false;Bad=$false;ReadFault=$false;Reading=$false;Inject=$false;Armed=$false;StallUntil=0;Stale=$null}
$Tw=@{Task=$null;Q=[Collections.Generic.Queue[object]]::new();Bytes=0;Fault=$false;Armed=$false;Tcs=$null}
$Pin=@{Task=$null;Q=[Collections.Generic.Queue[object]]::new();Bytes=0;Fault=$false}
function HfNow{[double][Diagnostics.Stopwatch]::GetTimestamp()/$Freq*1000.0}
function HfStamp{(HfNow).ToString('0.000',$Inv)}
function HfMark([string]$mk){$F[$mk]=(HfStamp)}
function HfLeft([double]$end){$ms=[Math]::Floor($end-(HfNow));if($ms -le 0){return 0};[int][Math]::Min($ms,600000)}
function HfS([string]$b){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b))}
function HfW([string]$text){,([Text.Encoding]::Unicode.GetBytes($text+[char]0))}
function HfB64([string]$text){[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($text))}
function HfRec([string]$tag,[string]$body){$b=[Text.Encoding]::ASCII.GetBytes('PRG-IHB1 '+$Nonce+' '+$tag+' '+$body+[char]10);$HfOut.Write($b,0,$b.Length);$HfOut.Flush()}
function HfExit([string]$kind,[string]$stage,[int]$code){try{$parts=[Collections.Generic.List[string]]::new();$parts.Add('kind='+$kind);$parts.Add('stage='+$stage);foreach($fk in @($F.Keys)){$fv=[string]$F[$fk];if($fv.Length -gt 0){$parts.Add([string]$fk+'='+$fv)}};HfRec 'FINAL' ($parts -join ' ')}catch{};exit $code}
function HfClose([IntPtr]$h){[void]$Owned.Remove($h);$K::CloseHandle($h)}
function HfShaHex([string]$text){$sha=[Security.Cryptography.SHA256]::Create();try{-join($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))|%{$_.ToString('x2')})}finally{$sha.Dispose()}}
function HfSha([string]$text){$sha=[Security.Cryptography.SHA256]::Create();try{,($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($text)))}finally{$sha.Dispose()}}
$Ps=HfS '__PS__';$PsW=HfW $Ps;$Cwd=HfS '__CWD__';$CliArgs=HfS '__CLI_ARGS__';$NodeImg=HfS '__NODE__'
$WrapTpl=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__WRAP_SRC__'));$TImpTpl=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__TIMP_SRC__'))
$EnvB=[Convert]::FromBase64String('__ENV__')
function HfSplit($st){while($true){$sv=$st.Buf.ToString();$i=$sv.IndexOf([char]10);if($i -lt 0){if($sv.Length -gt $FrameMax){$st.Bad=$true};return};$l=$sv.Substring(0,$i);[void]$st.Buf.Remove(0,$i+1);if($l.Length -gt $FrameMax -or $l -cnotmatch '^[ -~]*$'){$st.Bad=$true;return};$st.Q.Enqueue($l)}}
function HfCtlPump{if($Ctl.Eof -or $Ctl.Bad){return};for($g=0;$g -lt 16;$g++){if($null -eq $Ctl.Task){try{$Ctl.Task=$BootIn.ReadAsync($Ctl.Chars,0,$Ctl.Chars.Length)}catch{$Ctl.Bad=$true;return}};if(-not $Ctl.Task.IsCompleted){return};$t=$Ctl.Task;$Ctl.Task=$null;if($t.Status -ne 'RanToCompletion'){$Ctl.Bad=$true;return};$n=$t.Result;if($n -eq 0){$Ctl.Eof=$true;return};[void]$Ctl.Buf.Append($Ctl.Chars,0,$n);HfSplit $Ctl;if($Ctl.Bad){return}}}
function HfPipeFault([string]$why){$Pf.Bad=$true;$Pf.ReadFault=$true;$F.pipeReadFault=$why}
function HfPipePump{if($null -eq $S.Srv -or $null -eq $S.Conn -or $S.Conn.Status -ne 'RanToCompletion' -or $Pf.Eof -or $Pf.Bad){return};for($g=0;$g -lt 16;$g++){if($null -eq $Pf.Task){try{$Pf.Task=$S.Srv.ReadAsync($Pf.Bytes,0,$Pf.Bytes.Length)}catch{HfPipeFault 'threw';return}};if(-not $Pf.Task.IsCompleted){return};$t=$Pf.Task;$Pf.Task=$null;if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;if($t.IsCanceled){HfPipeFault 'cancelled'}else{HfPipeFault 'faulted'};return};$n=$t.Result;if($n -eq 0){$Pf.Eof=$true;return};for($i=0;$i -lt $n;$i++){$y=$Pf.Bytes[$i];if($y -ne 10 -and ($y -lt 32 -or $y -gt 126)){$Pf.Bad=$true;return}};[void]$Pf.Buf.Append([Text.Encoding]::ASCII.GetString($Pf.Bytes,0,$n));HfSplit $Pf;if($Pf.Bad){return}}}
function HfPipeState{HfPipePump;if($Pf.Bad){if($Pf.ReadFault){$F.peerFrame='read-fault'}else{$F.peerFrame='malformed'};return 'peer-frame'};if($Pf.Q.Count -gt 0 -or $Pf.Buf.Length -gt 0){$F.peerFrame='unsolicited';return 'peer-unsolicited'};if($Pf.Eof){$F.peerFrame='eof';return 'peer-lost'};''}
function HfPipeSend([string]$l){$b=[Text.Encoding]::ASCII.GetBytes($l+[char]10);$S.Srv.Write($b,0,$b.Length);$S.Srv.Flush()}
function HfTermFault([string]$why){$Tm.Bad=$true;$Tm.ReadFault=$true;$F.termReadFault=$why}
function HfTermPump{if(-not $Tm.Reading -or $Tm.Eof -or $Tm.Bad){return};if($Scenario -ceq 'term-stall' -and $S.Live){if($Tm.StallUntil -eq 0){$Tm.StallUntil=(HfNow)+$StallMs;$F.termStalled='1'};if((HfNow) -lt $Tm.StallUntil){return}};for($g=0;$g -lt 16;$g++){
if($Tm.Inject -and $null -ne $Tm.Task -and -not $Tm.Task.IsCompleted){$Tm.Stale=$Tm.Task;$Tm.Task=$null}
if($null -eq $Tm.Task){if(($Tm.Acc.Count+$Tm.QBytes+$Pin.Bytes) -ge $InMax){return};if($Tm.Inject){$Tm.Inject=$false;$fx=[Threading.Tasks.TaskCompletionSource[int]]::new();[void]$fx.TrySetException([IO.IOException]::new('synthetic terminal read fault'));$Tm.Task=$fx.Task;$F.termFaultInjected='1'}else{try{$Tm.Task=$S.TSrv.ReadAsync($Tm.Bytes,0,$Tm.Bytes.Length)}catch{HfTermFault 'threw';return}}}
if(-not $Tm.Task.IsCompleted){return};$t=$Tm.Task;$Tm.Task=$null
if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;if($t.IsCanceled){HfTermFault 'cancelled'}else{HfTermFault 'faulted'};return}
$n=$t.Result;if($n -eq 0){$Tm.Eof=$true;return}
$ch=[byte[]]::new($n);[Array]::Copy($Tm.Bytes,$ch,$n);$Tm.Acc.AddRange($ch)
while($Tm.Acc.Count -ge 3){$ln=[int]$Tm.Acc[1]*256+[int]$Tm.Acc[2];if($ln -gt $TFrameMax){$Tm.Bad=$true;$F.termFrame='oversized';return};if($Tm.Acc.Count -lt (3+$ln)){break};$pl=[byte[]]::new($ln);if($ln -gt 0){$Tm.Acc.CopyTo(3,$pl,0,$ln)};$fr=@{T=[int]$Tm.Acc[0];P=$pl};$Tm.Acc.RemoveRange(0,3+$ln);$Tm.Q.Enqueue($fr);$Tm.QBytes+=$ln;if($fr.T -eq 73 -and $Scenario -ceq 'term-read-fault' -and $S.Live -and -not $Tm.Armed){$Tm.Armed=$true;$Tm.Inject=$true}}}}
function HfTermNext([double]$end){[void](HfWait {$Tm.Q.Count -gt 0 -or $Tm.Eof -or $Tm.Bad} $end);if($Tm.Q.Count -gt 0){$fr=$Tm.Q.Dequeue();$Tm.QBytes-=$fr.P.Length;return $fr};if($Tm.Bad){if($Tm.ReadFault){$F.termFrame='read-fault'}elseif($null -eq $F.termFrame){$F.termFrame='malformed'}}elseif($Tm.Eof){$F.termFrame='eof'}else{$F.termFrame='late'};$null}
function HfTermState{HfTermPump;if($Tm.Bad){if($Tm.ReadFault){$F.termFrame='read-fault'}elseif($null -eq $F.termFrame){$F.termFrame='malformed'};return 'term-frame'};if($Tm.Q.Count -gt 0 -or $Tm.Acc.Count -gt 0){$F.termFrame='unsolicited';return 'term-unsolicited'};if($Tm.Eof){$F.termFrame='eof';return 'term-lost'};''}
function HfTFrame([int]$ftype,[byte[]]$src,[int]$off,[int]$len){$b=[byte[]]::new(3+$len);$b[0]=[byte]$ftype;$b[1]=[byte]($len -shr 8);$b[2]=[byte]($len -band 255);if($len -gt 0){[Array]::Copy($src,$off,$b,3,$len)};,$b}
function HfForward([byte[]]$src,[int]$n){$o=0;while($o -lt $n){$l=[Math]::Min($TFrameMax,$n-$o);$fb=HfTFrame 79 $src $o $l;$Tw.Q.Enqueue($fb);$Tw.Bytes+=$fb.Length;$S.OutBytes+=$l;$o+=$l}}
function HfOutPump{if($null -ne $Tw.Task){if(-not $Tw.Task.IsCompleted){return};$t=$Tw.Task;$Tw.Task=$null;if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;$Tw.Fault=$true;return}};if($Tw.Q.Count -gt 0 -and -not $Tw.Fault){$b=[byte[]]$Tw.Q.Dequeue();$Tw.Bytes-=$b.Length;if($S.Draining -and $Scenario -ceq 'term-drain-fault' -and -not $Tw.Armed){$Tw.Armed=$true;$wx=[Threading.Tasks.TaskCompletionSource[int]]::new();[void]$wx.TrySetException([IO.IOException]::new('synthetic terminal write fault'));$Tw.Task=$wx.Task;$F.termWriteInjected='1';return};try{$Tw.Task=$S.TSrv.WriteAsync($b,0,$b.Length)}catch{$Tw.Fault=$true}}}
function HfOutOk{if($Tw.Fault){return $false};if($null -ne $Tw.Task -and $Tw.Task.IsCompleted -and $Tw.Task.Status -ne 'RanToCompletion'){$fe=$Tw.Task.Exception;$Tw.Fault=$true;return $false};$true}
function HfFinishDetachWrite([double]$end){$t=$Tw.Task;if($null -eq $t -or $t.IsCompleted){return (HfOutOk)}
if($null -ne $Tw.Tcs){[void]$Tw.Tcs.TrySetException([IO.IOException]::new('synthetic detach write fault'))}
$didCancel=$K::CancelIoEx($S.TPipeH,$Z)
try{[void]$t.Wait([int](HfLeft $end))}catch{}
if($t.Status -eq 'RanToCompletion'){$F.detachWrite='done';return $true}
if(-not $didCancel){$F.detachWrite='fault';return $false}
if($t.IsCanceled){$F.detachWrite='cancelled';return $true}
if($t.IsFaulted){$writeErr=$t.Exception.GetBaseException();if($writeErr -is [IO.IOException] -and $writeErr.HResult -eq -2147023901){$F.detachWrite='cancelled';return $true}}
$F.detachWrite='fault';$false}
function HfStartPcClose{if($S.Pc -eq $Z){return};$th=[Threading.Thread]::new($ClosePcStart);$th.IsBackground=$true;$S.PcCloseAt=HfNow;$th.Start([object]$S.Pc);$S.PcCloseThread=$th;$S.Pc=$Z}
function HfDrain([double]$end,[bool]$quiet){$pcClosing=$null -ne $S.PcCloseThread;$seen=$S.PtySt.Bytes;$qa=(HfNow)+$(if($quiet){$QuietMs}else{0});while($true){HfPump;HfOutPump;HfPipePump;HfTermPump;HfTermApply (-not $pcClosing);if(-not $pcClosing){HfInPump}
if(-not (HfOutOk)){$F.termFault='write';HfStop 'failed' 'term-write-fault'}
if($Tm.Bad){if($Tm.ReadFault){$F.termFrame='read-fault';HfStop 'failed' 'term-read-fault'};HfStop 'failed' 'term-frame'}
if($Tm.Eof -and -not $S.Detach){$F.termFrame='eof';HfStop 'failed' 'term-eof'}
if($S.PtySt.Bytes -ne $seen){$seen=$S.PtySt.Bytes;if($quiet){$qa=(HfNow)+$QuietMs}}
if($S.PtySt.Failed -or ($S.PtySt.Eof -and -not $pcClosing)){HfStop 'failed' 'drain-pty-eof'}
$pcDone=(-not $pcClosing) -or ($S.PtySt.Eof -and $S.PcCloseThread.Join(0))
if($pcDone -and $Tw.Q.Count -eq 0 -and $null -eq $Tw.Task -and (HfNow) -ge $qa){return}
if((HfLeft $end) -le 0){$F.drain='late';$F.drainLeft=[string]$Tw.Bytes;HfStop 'failed' 'term-drain'}
HfIdle 15}}
function HfInPump{if($null -ne $Pin.Task){if(-not $Pin.Task.IsCompleted){return};$t=$Pin.Task;$Pin.Task=$null;if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;$Pin.Fault=$true;return}};if($Pin.Q.Count -gt 0 -and -not $Pin.Fault){$b=[byte[]]$Pin.Q.Dequeue();$Pin.Bytes-=$b.Length;$S.InBytes+=$b.Length;try{$Pin.Task=$S.PtyIn.WriteAsync($b,0,$b.Length)}catch{$Pin.Fault=$true}}}
function HfTermBad([string]$why){$Tm.Bad=$true;$F.termFrame=$why}
function HfTermApply([bool]$apply=$true){while($Tm.Q.Count -gt 0 -and -not $S.Detach -and -not $Tm.Bad){if($apply -and $Pin.Bytes -ge $InMax){return};$fr=$Tm.Q.Dequeue();$Tm.QBytes-=$fr.P.Length
if($fr.T -eq 73){if($fr.P.Length -lt 1){HfTermBad 'input-empty';return};if(-not $apply){continue};$Pin.Q.Enqueue($fr.P);$Pin.Bytes+=$fr.P.Length;$S.InFrames++;continue}
if($fr.T -eq 82){if($fr.P.Length -ne 4){HfTermBad 'resize-shape';return};$cc=[int]$fr.P[0]*256+[int]$fr.P[1];$rr=[int]$fr.P[2]*256+[int]$fr.P[3];if($cc -lt 1 -or $cc -gt $MaxCols -or $rr -lt 1 -or $rr -gt $MaxRows){HfTermBad 'resize-range';return};if(-not $apply){continue};$hr=$K::ResizePseudoConsole($S.Pc,(($rr -shl 16) -bor $cc));if($hr -ne 0){$F.resizeHr=[string]$hr;HfTermBad 'resize-failed';return};$S.Resizes++;$F.lastCols=[string]$cc;$F.lastRows=[string]$rr;continue}
if($fr.T -eq 68){if($fr.P.Length -ne 0){HfTermBad 'detach-shape';return};$S.Detach=$true;return}
HfTermBad 'type';return}}
function HfAlive([IntPtr]$h){$w=$K::WaitForSingleObject($h,0);if($w -eq 258){return '1'};if($w -eq 0){return '0'};'x'}
function HfCtl([string]$stage){HfCtlPump
if($Ctl.Bad){$F.cause='control-broken';$F.control='malformed';HfStop 'cancelled' $stage}
while($Ctl.Q.Count -gt 0){$l=$Ctl.Q.Dequeue()
if($l -ceq ('CANCEL '+$Nonce)){$F.cause='cancel';HfStop 'cancelled' $stage}
if($S.Resumed -or $S.ResumeAttempted){$F.replay='1';$F.control='replay';HfStop 'failed' 'control-replay'}
$m=[regex]::Match($l,'^LOC '+$Nonce+' ([0-9a-f]{64})$')
if($m.Success){if(-not $S.TBound){$F.control='early-locator';HfStop 'refused' 'control-early-locator'};if($S.CtlPhase -cne 'loc'){$F.control='duplicate';HfStop 'refused' 'control-duplicate'};$S.Loc=$m.Groups[1].Value;$S.CtlPhase='peer';continue}
$m=[regex]::Match($l,'^GRANT '+$Nonce+' seq=([0-9]{1,3}) pid=([1-9][0-9]{0,9}) ct=([1-9][0-9]{0,19}) token=([0-9a-f]{32})$')
$v=$l -ceq ('VETO '+$Nonce+' seq=1')
if($m.Success -or $v){if($S.CtlPhase -ceq 'decided'){$F.control='trailing';HfStop 'refused' 'control-trailing'};if($S.CtlPhase -cne 'decide'){$F.control='phase';HfStop 'refused' 'control-phase'};$S.CtlPhase='decided';if($v){$S.Decision='veto'}else{$S.Decision='grant';$S.Grant=$m};continue}
$F.control='malformed';HfStop 'refused' 'control-malformed'}
if($Ctl.Eof){if($Ctl.Buf.Length -gt 0){$F.control='residual';HfStop 'refused' 'control-residual'};if($null -eq $S.Decision){$F.cause='eof';HfStop 'cancelled' $stage}}}
function HfPump{$st=$S.PtySt;if($null -eq $st -or $st.Eof){return};for($g=0;$g -lt 64;$g++){
if($null -eq $st.Task){if(($S.Live -or $S.Draining) -and -not $S.Stopping -and $Tw.Bytes -ge $OutMax){$S.OutPressure++;break};$st.Task=$st.Fs.ReadAsync($st.Buf,0,$st.Buf.Length)}
if(-not $st.Task.IsCompleted){break}
$t=$st.Task;$st.Task=$null
if($t.Status -ne 'RanToCompletion'){$st.Eof=$true;$st.Failed=$true;break}
$n=$t.Result;if($n -eq 0){$st.Eof=$true;break}
$st.Bytes+=$n
if($S.Stopping){continue}
if($S.Live -or $S.Draining){HfForward $st.Buf $n;continue}
if($S.Resumed){$S.Dropped+=$n;continue}
$c=$st.Dec.GetChars($st.Buf,0,$n,$st.Chars,0)
if($S.Pty.Length -lt 65536){[void]$S.Pty.Append($st.Chars,0,$c)}
$txt=$S.Pty.ToString();$fg=[regex]::Matches($txt,'FORGE-'+$Nonce).Count;if($fg -gt 0){$F.ptyForgedSeen=[string]$fg}
$da=[regex]::Matches($txt,'\x1b\[0?c').Count
while($S.Da -lt $da){$S.Da++;try{$rb=[Text.Encoding]::ASCII.GetBytes([string][char]27+'[?1;2c');$S.PtyIn.Write($rb,0,$rb.Length);$S.PtyIn.Flush();$F.daAnswered=[string]$S.Da}catch{}}
$F.daSeen=[string]$da}}
function HfGate([string]$stage){if($S.Stopping){return};HfCtl $stage;if(-not $S.Resumed -and (HfNow) -ge $RunEnd){$F.cause='deadline';HfStop 'cancelled' $stage}}
function HfPend{$pend=[Collections.Generic.List[Threading.Tasks.Task]]::new();$pt=$null;if($null -ne $S.PtySt){$pt=$S.PtySt.Task};foreach($tk in @($pt,$Pf.Task,$Ctl.Task,$S.Conn,$S.TConn,$Tm.Task,$Tw.Task,$Pin.Task)){if($null -ne $tk -and -not $tk.IsCompleted){$pend.Add($tk)}};,$pend}
function HfIdle([int]$ms){$pend=HfPend;if($pend.Count -gt 0){try{[void][Threading.Tasks.Task]::WaitAny($pend.ToArray(),$ms)}catch{[Threading.Thread]::Sleep(5)}}else{[Threading.Thread]::Sleep(5)}}
function HfWait([scriptblock]$done,[double]$end){while($true){HfPump;HfPipePump;HfTermPump;HfGate $S.Stage;if((HfLeft $end) -le 0){return $false};if(& $done){return $true};HfIdle ([int][Math]::Min((HfLeft $end),15))}}
function HfPipeNext([double]$end){[void](HfWait {$Pf.Q.Count -gt 0 -or $Pf.Eof -or $Pf.Bad} $end);if($Pf.Q.Count -gt 0){return $Pf.Q.Dequeue()};$null}
function HfCloseNp([IntPtr]$h,$srv,$tasks,[double]$end,[string]$p){
if($h -eq $Z){$F[$p+'Closed']='na';$F[$p+'IoSettled']='na';return $true}
$io=$true
foreach($t in $tasks){if($null -ne $t -and -not $t.IsCompleted){[void]$K::CancelIoEx($h,$Z);break}}
foreach($t in $tasks){if($null -ne $t -and -not $t.IsCompleted){try{[void]$t.Wait([int](HfLeft $end))}catch{};if(-not $t.IsCompleted){$io=$false}}}
if($io -and $null -ne $srv){try{$srv.Dispose()}catch{$io=$false}}
$F[$p+'IoSettled']=if($io){'1'}else{'0'}
$closed=HfClose $h;$F[$p+'Closed']=if($closed){'1'}else{'0'}
$io -and $closed}
function HfTeardown{$S.Stopping=$true;$S.Live=$false;$end=(HfNow)+$CleanupMs;$ok=$true;try{
if($S.Resumed){$F.vtOutBytes=[string]$S.OutBytes;$F.inBytes=[string]$S.InBytes;$F.inFrames=[string]$S.InFrames;$F.resizes=[string]$S.Resizes;$F.outPressure=[string]$S.OutPressure;$F.vtDropped=[string]$S.Dropped}
if($null -ne $S.Cli -and (HfAlive $S.Cli.P) -eq '1'){if($K::TerminateProcess($S.Cli.P,$TermCode)){$F.clientTerminated='1'}else{$F.clientTerminated='0';$ok=$false}}
if($S.Job -ne $Z){[void]$K::TerminateJobObject($S.Job,$TermCode)}
if($null -ne $S.Wrap -and (HfAlive $S.Wrap.P) -eq '1'){if($K::TerminateProcess($S.Wrap.P,$TermCode)){$F.wrapTerminated='1'}else{$F.wrapTerminated='0';$ok=$false}}
if($null -ne $S.Imp -and (HfAlive $S.Imp.P) -eq '1'){if($K::TerminateProcess($S.Imp.P,$TermCode)){$F.impTerminated='1'}else{$F.impTerminated='0';$ok=$false}}
$sig=$true;foreach($p in @($S.Cli,$S.Wrap,$S.Imp)){if($null -ne $p){if($K::WaitForSingleObject($p.P,(HfLeft $end)) -ne 0){$sig=$false}}};$F.procsSignalled=if($sig){'1'}else{'0'};if(-not $sig){$ok=$false}
$acct=[byte[]]::new(48);$ids=[byte[]]::new(8200);$empty=$false
while($S.Job -ne $Z){if($K::QueryInformationJobObject($S.Job,1,$acct,48,$Z) -and $K::QueryInformationJobObject($S.Job,3,$ids,8200,$Z)){if([BitConverter]::ToInt32($acct,40) -eq 0 -and [BitConverter]::ToInt32($ids,0) -eq 0 -and [BitConverter]::ToInt32($ids,4) -eq 0){$empty=$true;break}};if((HfLeft $end) -le 0){break};[Threading.Thread]::Sleep(10)}
$F.jobEmpty=if($empty -or $S.Job -eq $Z){'1'}else{'0'};if($F.jobEmpty -ne '1'){$ok=$false}
$sacct=[byte[]]::new(48);$sempty=$false
while($S.Sup -ne $Z){if($K::QueryInformationJobObject($S.Sup,1,$sacct,48,$Z)){if([BitConverter]::ToInt32($sacct,40) -eq 0){$sempty=$true;break}};if((HfLeft $end) -le 0){break};[Threading.Thread]::Sleep(10)}
$F.supEmpty=if($S.Sup -eq $Z){'na'}elseif($sempty){'1'}else{'0'};if($F.supEmpty -eq '0'){$ok=$false}
if($null -ne $Tw.Task -and -not $Tw.Task.IsCompleted){try{[void]$Tw.Task.Wait([int][Math]::Min((HfLeft $end),250))}catch{}}
if(-not (HfCloseNp $S.PipeH $S.Srv @($S.Conn,$Pf.Task) $end 'pipe')){$ok=$false};$S.PipeH=$Z
if(-not (HfCloseNp $S.TPipeH $S.TSrv @($S.TConn,$Tm.Task,$Tm.Stale,$Tw.Task) $end 'term')){$ok=$false};$S.TPipeH=$Z
if($null -ne $Pin.Task -and -not $Pin.Task.IsCompleted){try{[void]$Pin.Task.Wait([int][Math]::Min((HfLeft $end),250))}catch{};if(-not $Pin.Task.IsCompleted){$ok=$false;$F.inputIoSettled='0'}}
$st=$S.PtySt
HfStartPcClose
if($null -ne $S.PcCloseThread){$th=$S.PcCloseThread;$tc=$S.PcCloseAt;$joined=$false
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
trap{if($S.Trapped){exit ($FailBase+3)};$S.Trapped=$true;$F.error='unexpected';try{$F.errorLine=[string]$_.InvocationInfo.ScriptLineNumber}catch{};if($S.ResumeAttempted -and -not $S.Resumed){$F.resumed='0';$F.resumeCount=[string]$S.ResumeCount;[void](HfTeardown);HfExit 'uncertain' 'unexpected' ($FailBase+7)};if($S.Created -or $S.Maybe -or $S.Acquired){$F.resumed=if($S.Resumed){'1'}else{'0'};$F.resumeCount=[string]$S.ResumeCount;[void](HfTeardown);HfExit 'unsettled' 'unexpected' ($FailBase+3)};HfExit 'not-created' 'unexpected' ($FailBase+1)}
if($PSVersionTable.PSVersion.Major -ne 5){HfExit 'not-created' 'ps-version' ($FailBase+1)}
if([IntPtr]::Size -ne 8){HfExit 'not-created' 'bitness' ($FailBase+1)}
$F.osBuild=[string][Environment]::OSVersion.Version.Build
if([Environment]::OSVersion.Version.Major -lt 10 -or [Environment]::OSVersion.Version.Build -lt 17763){HfExit 'not-created' 'conpty-unavailable' ($FailBase+1)}
try{
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgIf'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgIf').DefineType('PrgIfK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute];$DC=$DI.GetConstructor([Type[]]@([string]));$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
$PI=@{}
function HfDef([string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$TB.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)));$PI[$name]=$mb}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TA=[IntPtr[]];$TJ=[int[]];$TL=[long[]];$TV=[Type]::GetType('System.Void');$KD='kernel32.dll'
HfDef $KD 'CreatePipe' $TF @($TA,$TA,$TI,$TN)
HfDef $KD 'CreatePseudoConsole' $TN @($TN,$TI,$TI,$TN,$TA)
HfDef $KD 'ResizePseudoConsole' $TN @($TI,$TN)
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
$pcm=$TB.DefineMethod('HfClosePc',[Reflection.MethodAttributes]'Public,Static',$TV,[Type[]]@([object]))
$il=$pcm.GetILGenerator();$il.Emit([Reflection.Emit.OpCodes]::Ldarg_0);$il.Emit([Reflection.Emit.OpCodes]::Unbox_Any,[IntPtr]);$il.Emit([Reflection.Emit.OpCodes]::Call,[Reflection.MethodInfo]$PI['ClosePseudoConsole']);$il.Emit([Reflection.Emit.OpCodes]::Ret)
$K=$TB.CreateType()
$ClosePcStart=[Threading.ParameterizedThreadStart][Delegate]::CreateDelegate([Threading.ParameterizedThreadStart],$K.GetMethod('HfClosePc'))
}catch{HfExit 'not-created' 'interop-define' ($FailBase+1)}
function HfImg([IntPtr]$h){$b=[byte[]]::new(2048);$n=[int[]]@(1024);if(-not $K::QueryFullProcessImageNameW($h,0,$b,$n) -or $n[0] -le 0 -or $n[0] -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($b,0,$n[0]*2)}
function HfSameImg([IntPtr]$h){$i=HfImg $h;$null -ne $i -and [string]::Equals($i,$Ps,[StringComparison]::OrdinalIgnoreCase)}
function HfCt([IntPtr]$h){$c=[long[]]::new(1);$x=[long[]]::new(1);$kk=[long[]]::new(1);$u=[long[]]::new(1);if(-not $K::GetProcessTimes($h,$c,$x,$kk,$u)){return $null};[string]$c[0]}
function HfPipe([int]$size){$r=[IntPtr[]]::new(1);$w=[IntPtr[]]::new(1);if(-not $K::CreatePipe($r,$w,$Z,$size)){return $null};$Owned.Add($r[0]);$Owned.Add($w[0]);,@($r[0],$w[0])}
function HfStream([IntPtr]$h,[bool]$write){$sh=[Microsoft.Win32.SafeHandles.SafeFileHandle]::new($h,$false);if($write){return [IO.FileStream]::new($sh,[IO.FileAccess]::Write,1,$false)};[IO.FileStream]::new($sh,[IO.FileAccess]::Read,4096,$false)}
function HfMakePipe([string]$path,[string]$p){$psd=[IntPtr[]]::new(1);if(-not $K::ConvertStringSecurityDescriptorToSecurityDescriptorW((HfW ('D:P(A;;GA;;;'+$Sid+')')),1,$psd,$Z)){$F[$p+'Err']='sd';return $Z};$sa=[byte[]]::new(24);[BitConverter]::GetBytes([int]24).CopyTo($sa,0);[BitConverter]::GetBytes($psd[0].ToInt64()).CopyTo($sa,8);$h=$K::CreateNamedPipeW((HfW $path),0x40080003,8,1,65536,65536,0,$sa);$e=[Runtime.InteropServices.Marshal]::GetLastWin32Error();[void]$K::LocalFree($psd[0]);if($h -eq $Z -or $h -eq [IntPtr](-1)){$F[$p+'Err']=[string]$e;return $Z};$Owned.Add($h);$h}
function HfInherit([IntPtr]$h){$fl=[int[]]::new(1);if(-not $K::GetHandleInformation($h,$fl)){return 'x'};[string]($fl[0] -band 1)}
function HfAttr([IntPtr]$pc,[IntPtr]$jh){
$n=0;if($jh -ne $Z){$n++};if($pc -ne $Z){$n++};if($n -eq 0){$n=1}
$sz=[IntPtr[]]::new(1);[void]$K::InitializeProcThreadAttributeList($Z,$n,0,$sz);if($sz[0] -eq $Z){return $Z}
$al=[Runtime.InteropServices.Marshal]::AllocHGlobal($sz[0]);$Mem.Add($al)
if(-not $K::InitializeProcThreadAttributeList($al,$n,0,$sz)){return $Z}
if($jh -ne $Z){$jl=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);$Mem.Add($jl);[Runtime.InteropServices.Marshal]::WriteIntPtr($jl,0,$jh);if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x2000D,$jl,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($al);return $Z}}
if($pc -ne $Z){if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x20016,$pc,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($al);return $Z}}
$al}
function HfCreate([string]$cmd,[int]$flags,[IntPtr]$pc,[IntPtr]$jh){
$al=HfAttr $pc $jh;if($al -eq $Z){return $null}
$si=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($si,0);[BitConverter]::GetBytes([int]0x100).CopyTo($si,60)
[BitConverter]::GetBytes($al.ToInt64()).CopyTo($si,104)
$pinfo=[byte[]]::new(24);$cw=HfW $cmd;$cd=HfW $Cwd;$r=$null
$S.Maybe=$true
$made=$K::CreateProcessW($PsW,$cw,$Z,$Z,$false,$flags,$EnvB,$cd,$si,$pinfo)
if($made){$hp=[IntPtr][BitConverter]::ToInt64($pinfo,0);$ht=[IntPtr][BitConverter]::ToInt64($pinfo,8);$Owned.Add($hp);$Owned.Add($ht);$S.Created=$true;$r=@{P=$hp;T=$ht;Pid=[string][BitConverter]::ToUInt32($pinfo,16);Ct=$null}}
$S.Maybe=$false
$K::DeleteProcThreadAttributeList($al)
$r}
function HfAdmit($p){$in=[int[]]::new(1);if(-not $K::IsProcessInJob($p.P,$S.Job,$in)){return 'job-query'};if($in[0] -ne 0){return 'job-member'};$sj=[int[]]::new(1);if(-not $K::IsProcessInJob($p.P,$S.Sup,$sj)){return 'sup-query'};if($sj[0] -eq 0){return 'sup-missing'};if(-not (HfSameImg $p.P)){return 'image'};if([string]$K::GetProcessId($p.P) -cne $p.Pid){return 'pid'};$p.Ct=HfCt $p.P;if($null -eq $p.Ct){return 'creation'};if((HfAlive $p.P) -ne '1'){return 'alive'};''}
function HfResumeOwned($p){$prev=$K::ResumeThread($p.T);if($prev -ne 1){return $false};if(-not (HfClose $p.T)){$S.CloseFail=$true};$p.T=$Z;$true}
function HfPeer{$cp=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.PipeH,$cp)){return 'peer-pid'};$F.peerPid=[string]$cp[0]
$op=$K::OpenProcess(0x101000,$false,$cp[0]);if($op -eq $Z){$F.peerSame='0';return 'peer-foreign'};$Owned.Add($op)
try{$same=$false;try{$same=$K::CompareObjectHandles($op,$S.Wrap.P)}catch{$same=$false};$F.peerSame=if($same -is [bool] -and $same){'1'}else{'0'};$F.peerAlive=HfAlive $op;$pc=HfCt $op;$F.peerCtMatch=if($null -ne $pc -and $pc -ceq $S.Wrap.Ct){'1'}else{'0'}}finally{if(-not (HfClose $op)){$S.CloseFail=$true}}
if($F.peerSame -ne '1' -or $F.peerCtMatch -ne '1' -or [string]$K::GetProcessId($S.Wrap.P) -cne $F.peerPid){return 'peer-foreign'}
if($F.peerAlive -ne '1' -or (HfAlive $S.Wrap.P) -ne '1'){return 'peer-stale'}
$cp2=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.PipeH,$cp2) -or [string]$cp2[0] -cne $F.peerPid){return 'peer-changed'};''}
function HfTermPeer{$cp=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.TPipeH,$cp)){return 'term-peer-pid'};$F.termPeerPid=[string]$cp[0]
$op=$K::OpenProcess(0x101000,$false,$cp[0]);if($op -eq $Z){$F.termPeerSame='0';return 'term-peer-foreign'};$Owned.Add($op)
try{$same=$false;try{$same=$K::CompareObjectHandles($op,$S.Par)}catch{$same=$false};$F.termPeerSame=if($same -is [bool] -and $same){'1'}else{'0'};$F.termPeerAlive=HfAlive $op;$pc=HfCt $op;$F.termPeerCt=if($null -ne $pc -and $pc -ceq $S.ParCt){'1'}else{'0'}}finally{if(-not (HfClose $op)){$S.CloseFail=$true}}
if($F.termPeerSame -ne '1' -or $F.termPeerCt -ne '1' -or $F.termPeerPid -cne $S.ParPid){return 'term-peer-foreign'}
if($F.termPeerAlive -ne '1' -or (HfAlive $S.Par) -ne '1'){return 'term-peer-stale'}
$cp2=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.TPipeH,$cp2) -or [string]$cp2[0] -cne $F.termPeerPid){return 'term-peer-changed'};''}
function HfPull([string]$v){$d=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle($S.Wrap.P,[IntPtr][long]$v,[IntPtr](-1),$d,0,$false,2)){return $Z};$Owned.Add($d[0]);$d[0]}
function HfSuspendCount([IntPtr]$t){$sc=[byte[]]::new(4);$rl=[int[]]::new(1);if($K::NtQueryInformationThread($t,35,$sc,4,$rl) -ne 0){return 'x'};[string][BitConverter]::ToUInt32($sc,0)}
function HfCmdline([IntPtr]$h){$buf=[byte[]]::new(65600);$rl=[int[]]::new(1);$gh=[Runtime.InteropServices.GCHandle]::Alloc($buf,[Runtime.InteropServices.GCHandleType]::Pinned);try{if($K::NtQueryInformationProcess($h,60,$buf,$buf.Length,$rl) -ne 0){return $null};$len=[int][BitConverter]::ToUInt16($buf,0);$off=[BitConverter]::ToInt64($buf,8)-$gh.AddrOfPinnedObject().ToInt64();if($off -lt 16 -or $off+$len -gt $buf.Length){return $null};[Text.Encoding]::Unicode.GetString($buf,[int]$off,$len)}finally{$gh.Free()}}
function HfClientAdmit($c,[string]$rt){
if([string]$K::GetProcessId($c.P) -cne $c.Pid){return 'pid'}
$same=$false;try{$same=$K::CompareObjectHandles($c.P,$S.Wrap.P)}catch{$same=$false};if(-not ($same -is [bool]) -or $same){return 'peer'}
if($c.Pid -ceq [string]$PID){return 'self'}
$in=[int[]]::new(1);if(-not ($K::IsProcessInJob($c.P,$S.Job,$in) -and $in[0] -ne 0)){return 'job-member'}
$sj=[int[]]::new(1);if(-not ($K::IsProcessInJob($c.P,$S.Sup,$sj) -and $sj[0] -eq 0)){return 'sup-member'}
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
$S.Sup=$K::CreateJobObjectW($Z,$Z);if($S.Sup -eq $Z){HfStop 'not-created' 'sup-create'};$Owned.Add($S.Sup)
$LimS=[byte[]]::new(144);[BitConverter]::GetBytes([int]0x3000).CopyTo($LimS,16)
if(-not $K::SetInformationJobObject($S.Sup,9,$LimS,144)){HfStop 'not-created' 'sup-limit'}
$LimV=[byte[]]::new(144);if(-not ($K::QueryInformationJobObject($S.Sup,9,$LimV,144,$Z) -and [BitConverter]::ToUInt32($LimV,16) -eq 0x3000)){HfStop 'not-created' 'sup-verify'};$F.supJob='1'
$S.Stage='parent';HfGate 'parent'
$pbi=[byte[]]::new(48);$prl=[int[]]::new(1);if($K::NtQueryInformationProcess([IntPtr](-1),0,$pbi,48,$prl) -ne 0){HfStop 'not-created' 'parent-query'}
$S.ParPid=[string][BitConverter]::ToInt64($pbi,40)
$par=$K::OpenProcess(0x101000,$false,[int]$S.ParPid);if($par -eq $Z){HfStop 'not-created' 'parent-open'};$Owned.Add($par);$S.Par=$par
$S.ParCt=HfCt $par;if($null -eq $S.ParCt -or [long]$S.ParCt -ge [long]$SelfCt){HfStop 'not-created' 'parent-creation'}
$pim=HfImg $par;if($null -eq $pim -or -not [string]::Equals($pim,$NodeImg,[StringComparison]::OrdinalIgnoreCase)){HfStop 'not-created' 'parent-image'}
if((HfAlive $par) -ne '1'){HfStop 'not-created' 'parent-alive'}
$F.parentPid=$S.ParPid;$F.parentHeld='1'
$S.Stage='pipe';HfGate 'pipe'
$Sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ph=HfMakePipe ('\\.\pipe\'+$PipeName) 'pipe';if($ph -eq $Z){HfStop 'not-created' 'pipe-first'}
$S.PipeH=$ph;$F.pipeInherit=HfInherit $ph;if($F.pipeInherit -ne '0'){HfStop 'not-created' 'pipe-inherit'}
try{$S.Srv=[IO.Pipes.NamedPipeServerStream]::new([IO.Pipes.PipeDirection]::InOut,$true,$false,[Microsoft.Win32.SafeHandles.SafePipeHandle]::new($ph,$false));$S.Conn=$S.Srv.WaitForConnectionAsync()}catch{HfStop 'not-created' 'pipe-api'}
HfMark 't_pipe'
$S.Stage='term-pipe';HfGate 'term-pipe'
$TPath='\\.\pipe\'+$TPipeName
if($Scenario -ceq 'term-squat'){$sq=$K::CreateNamedPipeW((HfW $TPath),3,0,255,4096,4096,0,$null);if($sq -eq $Z -or $sq -eq [IntPtr](-1)){HfStop 'not-created' 'squat-setup'};$Owned.Add($sq);$F.squatted='1'}
$tph=HfMakePipe $TPath 'term';if($tph -eq $Z){HfStop 'not-created' 'term-first'}
$S.TPipeH=$tph;$F.termInherit=HfInherit $tph;if($F.termInherit -ne '0'){HfStop 'not-created' 'term-inherit'}
try{$S.TSrv=[IO.Pipes.NamedPipeServerStream]::new([IO.Pipes.PipeDirection]::InOut,$true,$false,[Microsoft.Win32.SafeHandles.SafePipeHandle]::new($tph,$false));$S.TConn=$S.TSrv.WaitForConnectionAsync()}catch{HfStop 'not-created' 'term-api'}
$TpRec=''
if($Scenario -ceq 'term-foreign' -or $Scenario -ceq 'crash-impostor'){
$S.Stage='term-impostor';HfGate 'term-impostor'
$ImpCmd='"'+$Ps+'" -NoLogo -NoProfile -NonInteractive -EncodedCommand '+(HfB64 $TImpTpl)
$Imp=HfCreate $ImpCmd 0x08080404 $Z $S.Sup;if($null -eq $Imp){HfStop 'refused' 'impostor-create'};$S.Imp=$Imp
$r=HfAdmit $Imp;if($r){HfStop 'refused' ('impostor-'+$r)};$F.impPid=$Imp.Pid;$F.impCt=$Imp.Ct;$F.impSupervised='1';$TpRec='imp='+$Imp.Pid+' impct='+$Imp.Ct+' '
if($Scenario -ceq 'crash-impostor'){HfMark 't_tpipe';HfRec 'TPIPE' ($TpRec+'t='+$F.t_tpipe);[void](HfWait {$false} $RunEnd);HfStop 'cancelled' 'crash-window'}
if(-not (HfResumeOwned $Imp)){HfStop 'refused' 'impostor-resume'}
if(-not (HfWait {$S.TConn.IsCompleted} $RunEnd)){HfStop 'refused' 'impostor-connect'}}
HfMark 't_tpipe'
HfRec 'TPIPE' ($TpRec+'t='+$F.t_tpipe)
if($Scenario -ceq 'loc-early'){[void](HfWait {$false} $RunEnd);HfStop 'cancelled' 'loc-early-wait'}
$S.Stage='pty';HfGate 'pty'
$ppin=HfPipe 0;$ppout=HfPipe 65536
if($null -eq $ppin -or $null -eq $ppout){HfStop 'not-created' 'pty-pipe'}
$hpc=[IntPtr[]]::new(1);$hr=$K::CreatePseudoConsole((__ROWS__ -shl 16) -bor __COLS__,$ppin[0],$ppout[1],0,$hpc);if($hr -eq 0){$S.Pc=$hpc[0]}
if(-not (HfClose $ppin[0])){$S.CloseFail=$true};if(-not (HfClose $ppout[1])){$S.CloseFail=$true}
if($hr -ne 0){$F.ptyHr=[string]$hr;HfStop 'not-created' 'pty-create'}
$F.conpty='system'
$S.PtyIn=HfStream $ppin[1] $true;$S.PtySt=@{Fs=(HfStream $ppout[0] $false);Buf=[byte[]]::new(8192);Chars=[char[]]::new(8200);Task=$null;Eof=$false;Failed=$false;Bytes=0;Dec=[Text.Encoding]::UTF8.GetDecoder()}
HfMark 't_pty'
$S.Stage='wrapper';HfGate 'wrapper'
$WrapCmd='"'+$Ps+'" -NoLogo -NoProfile -NonInteractive -EncodedCommand '+(HfB64 ($WrapTpl.Replace('@@SRV_PID@@',[string]$PID).Replace('@@SRV_CT@@',$SelfCt)))
if($WrapCmd.Length -gt 32766){HfStop 'not-created' 'wrapper-cmd'}
$Wrap=HfCreate $WrapCmd 0x00080404 $S.Pc $S.Sup
if($null -eq $Wrap){HfStop 'refused' 'wrapper-create'}
$S.Wrap=$Wrap
$r=HfAdmit $Wrap;if($r){HfStop 'refused' ('wrapper-'+$r)}
$F.wrapPid=$Wrap.Pid;$F.wrapCt=$Wrap.Ct;$F.wrapOutsideJob='1';$F.wrapSupervised='1';HfMark 't_held'
HfRec 'HELD' ('pid='+$Wrap.Pid+' creation='+$Wrap.Ct+' t='+$F.t_held)
if($Scenario -ceq 'crash-held'){[void](HfWait {$false} $RunEnd);HfStop 'cancelled' 'crash-window'}
if(-not (HfResumeOwned $Wrap)){HfStop 'failed' 'wrapper-resume'};$F.wrapResumed='1';HfMark 't_wrapResumed'
$S.Stage='connect'
if(-not (HfWait {$S.Conn.IsCompleted} $RunEnd)){HfStop 'refused' 'pipe-connect'}
if($S.Conn.Status -ne 'RanToCompletion'){HfStop 'refused' 'pipe-connect'}
HfMark 't_connected'
$S.Stage='peer'
$r=HfPeer;if($r){HfStop 'refused' $r}
$S.Stage='hello'
$hl=HfPipeNext $RunEnd
if($null -eq $hl){if($Pf.ReadFault){$F.peerFrame='read-fault'}elseif($Pf.Bad){$F.peerFrame='malformed'}else{$F.peerFrame='eof';[void]$K::WaitForSingleObject($Wrap.P,(HfLeft ((HfNow)+2000)));$we=[int[]]::new(1);if((HfAlive $Wrap.P) -eq '0' -and $K::GetExitCodeProcess($Wrap.P,$we)){$F.wrapExit=[string]$we[0]}};HfStop 'refused' 'peer-hello'}
$hm=[regex]::Match($hl,'^HELLO pid=([1-9][0-9]{0,9}) inh=0 srv=1$')
if(-not $hm.Success -or $hm.Groups[1].Value -cne $Wrap.Pid){$F.peerFrame='malformed';HfStop 'refused' 'peer-hello'}
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfPeer;if($r){HfStop 'refused' $r}
HfMark 't_peer'
HfRec 'PEER' ('pid='+$F.peerPid+' t='+$F.t_peer)
$S.Stage='term-connect';$TEnd=[Math]::Min((HfNow)+$TermMs,$RunEnd)
if(-not (HfWait {$S.TConn.IsCompleted} $TEnd)){$F.termFrame='unbound';HfStop 'refused' 'term-connect'}
if($S.TConn.Status -ne 'RanToCompletion'){$F.termFrame='connect';HfStop 'refused' 'term-connect'}
$S.Stage='term-peer'
$r=HfTermPeer;if($r){HfStop 'refused' $r}
$Tm.Reading=$true
$S.Stage='term-hello'
$tfr=HfTermNext $TEnd
if($null -eq $tfr){HfStop 'refused' 'term-hello'}
if($tfr.T -ne 72){$F.termFrame='phase';HfStop 'refused' 'term-hello'}
$thm=[regex]::Match([Text.Encoding]::ASCII.GetString($tfr.P),'^'+$Nonce+' ([0-9a-f]{32})$');if(-not $thm.Success){$F.termFrame='malformed';HfStop 'refused' 'term-hello'}
$r=HfTermState;if($r){HfStop 'refused' $r}
$r=HfTermPeer;if($r){HfStop 'refused' $r}
$F.termProof=-join((HfSha ('__TERM_DOMAIN__'+$Nonce+'|'+$thm.Groups[1].Value))[0..7]|%{$_.ToString('x2')})
$scb=[byte[]]::new(8);$rng=[Security.Cryptography.RNGCryptoServiceProvider]::new();$rng.GetBytes($scb);$rng.Dispose();$F.termSc=-join($scb|%{$_.ToString('x2')})
HfMark 't_term'
HfRec 'TERM' ('peer='+$F.termPeerPid+' proof='+$F.termProof+' sc='+$F.termSc+' t='+$F.t_term)
$S.Stage='term-ready'
$tfr=HfTermNext $TEnd
if($null -eq $tfr){HfStop 'refused' 'term-ready'}
if($tfr.T -ne 89 -or [Text.Encoding]::ASCII.GetString($tfr.P) -cne ($Nonce+' '+$F.termSc)){$F.termFrame='ready';HfStop 'refused' 'term-ready'}
$r=HfTermState;if($r){HfStop 'refused' $r}
$r=HfTermPeer;if($r){HfStop 'refused' $r}
$F.termBound='1';HfMark 't_tbound';$S.TBound=$true
HfRec 'TBOUND' ('t='+$F.t_tbound)
$S.Stage='locator'
if(-not (HfWait {$null -ne $S.Loc} $RunEnd)){HfStop 'refused' 'locator-wait'}
$S.Ack=-join((HfSha ('__ACK_DOMAIN__'+$Nonce+'|'+$S.Loc))[0..7]|%{$_.ToString('x2')})
$th3=HfSha ('__CLIENT_DOMAIN__'+$S.Loc);$S.Tag=$TagBase+$th3[0]*65536+$th3[1]*256+$th3[2];$S.CmdHash=HfShaHex ('"'+$Ps+'" '+$CliArgs+' '+$S.Loc)
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfTermState;if($r){HfStop 'refused' $r}
$jd=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle([IntPtr](-1),$S.Job,$Wrap.P,$jd,1,$false,0)){HfStop 'refused' 'job-remote'};$S.JobRemote=$jd[0];$F.jobRemote='1'
try{HfPipeSend ('LOC '+$Nonce+' '+$S.Loc+' job='+$S.JobRemote.ToInt64())}catch{HfStop 'refused' 'locator-send'}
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
$jn=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle($Wrap.P,$S.JobRemote,[IntPtr](-1),$jn,0,$false,3)){HfStop 'refused' 'job-remote-close'};$S.JobRemote=$null;$Owned.Add($jn[0]);$jsame=$false;try{$jsame=$K::CompareObjectHandles($jn[0],$S.Job)}catch{$jsame=$false};if(-not (HfClose $jn[0])){$S.CloseFail=$true};if(-not ($jsame -is [bool]) -or -not $jsame){HfStop 'refused' 'job-remote-swapped'};$F.jobRemoteClosed='1'
$hc=HfPull $sm.Groups[3].Value;$htt=HfPull $sm.Groups[4].Value
if($hc -eq $Z -or $htt -eq $Z){HfStop 'refused' 'client-pull'}
$Cand=@{P=$hc;T=$htt;Pid=$sm.Groups[1].Value;Ct=$null}
$r=HfClientAdmit $Cand $sm.Groups[2].Value;if($r){HfStop 'refused' ('client-'+$r)}
$Cli=$Cand;$S.Cli=$Cli;$F.clientAdmitted='1';$F.clientSupFree='1'
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfPeer;if($r){HfStop 'refused' $r}
$r=HfTermState;if($r){HfStop 'refused' $r}
$F.clientPid=$Cli.Pid;$F.clientCt=$Cli.Ct;HfMark 't_client'
$S.CtlPhase='decide'
HfRec 'CLIENT' ('pid='+$Cli.Pid+' creation='+$Cli.Ct+' t='+$F.t_client)
if($Scenario -ceq 'pty-forgery'){try{$fb=[Text.Encoding]::ASCII.GetBytes('GRANT '+$Nonce+' seq=1 pid='+$Cli.Pid+' ct='+$Cli.Ct+' token='+('0'*32)+[char]13+'DETACH '+$Nonce+[char]13);$S.PtyIn.Write($fb,0,$fb.Length);$S.PtyIn.Flush();$F.ptyForgedIn='1'}catch{HfStop 'failed' 'forge-write'}}
$S.Stage='decide'
[void](HfWait {if((HfAlive $S.Wrap.P) -ne '1'){$S.Lost='peer-lost'}elseif((HfAlive $S.Cli.P) -ne '1'){$S.Lost='client-lost'}elseif((HfAlive $S.Par) -ne '1'){$S.Lost='parent-lost'};$Ctl.Eof -or $null -ne $S.Lost -or $Pf.Eof -or $Pf.Bad -or $Pf.Q.Count -gt 0 -or $Tm.Eof -or $Tm.Bad -or $Tm.Q.Count -gt 0} $RunEnd)
if($null -ne $S.Lost){HfStop 'refused' $S.Lost}
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfTermState;if($r){HfStop 'refused' $r}
if(-not $Ctl.Eof -or $null -eq $S.Decision){$F.cause='deadline';HfStop 'cancelled' 'decide'};$F.controlSealed='1'
if($S.Decision -ceq 'veto'){$F.decision='veto';HfStop 'vetoed' 'decide'}
$g=$S.Grant;$F.decision='grant'
if($g.Groups[1].Value -cne '1' -or $g.Groups[2].Value -cne $Cli.Pid -or $g.Groups[3].Value -cne $Cli.Ct){$F.grant='binding';HfStop 'refused' 'grant-binding'}
$S.GrantSeq=1;HfMark 't_granted'
HfRec 'GRANTED' ('t='+$F.t_granted)
$S.Stage='resume'
HfGate 'resume'
$r=HfPeer;if($r){HfStop 'refused' $r}
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfTermPeer;if($r){HfStop 'refused' $r}
$r=HfTermState;if($r){HfStop 'refused' $r}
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
$S.Resumed=$true;$S.Live=$true;HfMark 't_resumed'
HfRec 'RESUMED' ('pid='+$Cli.Pid+' creation='+$Cli.Ct+' prev='+$prev+' count='+$S.ResumeCount+' t='+$F.t_resumed)
$S.Stage='session'
while($true){HfPump;HfTermPump;HfTermApply;HfOutPump;HfInPump;HfPipePump
if($Tw.Fault){$F.termFault='write';HfStop 'failed' 'term-write-fault'}
if($Pin.Fault){$F.inputFault='1';HfStop 'failed' 'pty-input-fault'}
if($S.Detach){break}
if($Tm.Bad){if($Tm.ReadFault){$F.termFrame='read-fault';HfStop 'failed' 'term-read-fault'};HfStop 'failed' 'term-frame'}
if($Tm.Eof){$F.termFrame='eof';HfStop 'failed' 'term-eof'}
$r=HfPipeState;if($r){HfStop 'failed' ('session-'+$r)}
if((HfAlive $S.Wrap.P) -ne '1'){HfStop 'failed' 'session-wrapper-lost'}
if((HfAlive $S.Par) -ne '1'){HfStop 'failed' 'session-parent-lost'}
if($K::WaitForSingleObject($Cli.P,0) -eq 0){break}
if($S.PtySt.Eof){HfStop 'failed' 'session-pty-eof'}
HfIdle 15}
$S.Live=$false;$EndAt=(HfNow)+$EndMs
if($S.Detach){$F.detach='1';HfMark 't_detach';$S.Stage='detach'
if((HfAlive $Cli.P) -eq '1'){if($K::TerminateProcess($Cli.P,$TermCode)){$F.clientTerminated='1'}else{$F.clientTerminated='0';HfStop 'failed' 'detach-client'}}
if($K::WaitForSingleObject($Cli.P,(HfLeft $EndAt)) -ne 0){HfStop 'failed' 'detach-client'}
if(-not (HfOutOk)){$F.termFault='write';HfStop 'failed' 'term-write-fault'};$F.vtDiscarded=[string]$Tw.Bytes
if($Scenario -ceq 'detach-write-fault'){if($null -ne $Tw.Task -and -not $Tw.Task.IsCompleted){try{[void]$Tw.Task.Wait([int](HfLeft $EndAt))}catch{}};if(HfOutOk){$Tw.Tcs=[Threading.Tasks.TaskCompletionSource[int]]::new();$Tw.Task=$Tw.Tcs.Task;$F.termWriteInjected='1'}}
$Final='detached';$FinalCode=0
}else{$S.Stage='client-exit'
$ce=[int[]]::new(1);if(-not $K::GetExitCodeProcess($Cli.P,$ce)){HfStop 'failed' 'client-exit-code'}
$F.clientOperand=if($ce[0] -eq $S.Tag){'1'}else{'0'};HfMark 't_clientExit'
if($F.clientOperand -ne '1'){$F.clientExit=[string]$ce[0];HfStop 'failed' 'client-operand'}
if($Scenario -ceq 'drain-read-fault'){$Tm.Inject=$true}
$S.Stage='drain';$F.exitQueued=[string]$Tw.Bytes;$F.exitWriting=if($null -ne $Tw.Task -and -not $Tw.Task.IsCompleted){'1'}else{'0'};$S.Draining=$true
HfDrain $EndAt $true;$F.exitQuiet='1'
$Final='exited';$FinalCode=$FailBase+8}
$S.Stage='wrapper-end'
$r=HfPipeState;if($r){if($Pf.ReadFault){HfStop 'failed' 'wrapper-read-fault'};HfStop 'failed' $r}
try{HfPipeSend ('END '+$Nonce)}catch{HfStop 'failed' 'end-send'}
$bl=HfPipeNext $EndAt
if($bl -ceq 'BYE'){$F.bye='1'};if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'};if($bl -cne 'BYE'){HfStop 'failed' 'wrapper-bye'}
if(-not (HfWait {$Pf.Eof -or $Pf.Bad -or $Pf.Q.Count -gt 0 -or $Pf.Buf.Length -gt 0} $EndAt)){if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'};HfStop 'failed' 'wrapper-eof'}
if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'}
if($Pf.Bad -or $Pf.Q.Count -gt 0 -or $Pf.Buf.Length -gt 0){$F.peerFrame='trailing';HfStop 'failed' 'wrapper-bye-trailing'}
if(-not $Pf.Eof -or $Pf.Bad -or $Pf.ReadFault){HfStop 'failed' 'wrapper-eof'};$F.wrapEof='1'
if(-not (HfWait {$K::WaitForSingleObject($Wrap.P,0) -eq 0} $EndAt)){HfStop 'failed' 'wrapper-exit'}
$we=[int[]]::new(1);if($K::GetExitCodeProcess($Wrap.P,$we)){$F.wrapExit=[string]$we[0]}else{$F.wrapExit='x'}
HfCtl 'complete';if($Ctl.Buf.Length -gt 0){$F.control='residual';HfStop 'failed' 'control-residual'}
if($S.Draining){$Pin.Q.Clear();$Pin.Bytes=0;HfStartPcClose;HfDrain $EndAt $false;$F.drained='1'}
if($S.Detach){$writeOk=HfFinishDetachWrite $EndAt}else{$writeOk=HfOutOk}
if(-not $writeOk){$F.termFault='write';HfStop 'failed' 'term-write-fault'};$F.termWriteOk='1'
$F.resumed='1';$F.resumeCount=[string]$S.ResumeCount
if(HfTeardown){HfExit $Final 'settled' $FinalCode}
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

/** One validated helper launch. It never contains a locator, grant, or terminal challenge. */
export interface WindowsConptyInteractiveLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly source: string;
  readonly sourceSha256: string;
  readonly startupFrame: Buffer;
  readonly env: Readonly<Record<string, string>>;
  readonly wrapperSource: string;
  readonly clientArgs: string;
  readonly clientProgram: string;
}

export interface WindowsConptyInteractiveLaunchInput {
  readonly powershellPath: string;
  readonly scenario: WindowsConptyInteractiveScenario;
  /** Absolute attempt deadline (launch through client resume) on the shared performance counter, in ms. */
  readonly counterDeadlineMs: number;
  readonly nonce: string;
  /** `prg-ihb1-c-<32 hex>`: the control pipe's random rendezvous name. */
  readonly pipeName: string;
  /** `prg-ihb1-t-<32 hex>`: the terminal pipe's random rendezvous name (not a secret; access is by DACL and kernel peer identity). */
  readonly terminalPipeName: string;
  /** Node's own executable (the helper's expected parent image; corroboration only). */
  readonly nodePath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cols?: number;
  readonly rows?: number;
}

/** Render the helper, wrapper, impostor, and client; throws (rendering nothing) for any malformed input. */
export function buildWindowsConptyInteractiveLaunch(input: WindowsConptyInteractiveLaunchInput): WindowsConptyInteractiveLaunch {
  const powershellPath = validatePowerShellPath(input.powershellPath);
  const { scenario, counterDeadlineMs, nonce, pipeName, terminalPipeName, nodePath, env } = input;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("nonce must be 32 lowercase hex");
  if (typeof pipeName !== "string" || !PIPE_PATTERN.test(pipeName)) throw new Error("pipe name malformed");
  if (typeof terminalPipeName !== "string" || !TERM_PIPE_PATTERN.test(terminalPipeName)) throw new Error("terminal pipe name malformed");
  if (!(WINDOWS_CONPTY_INTERACTIVE_SCENARIOS as readonly string[]).includes(scenario)) throw new Error("unknown scenario");
  if (typeof counterDeadlineMs !== "number" || !Number.isFinite(counterDeadlineMs) || counterDeadlineMs <= 0) throw new Error("counter deadline malformed");
  if (typeof nodePath !== "string" || !win32.isAbsolute(nodePath) || !/^[A-Za-z]:\\[^\u0000-\u001f"*?<>|]+\.exe$/iu.test(nodePath)) throw new Error("node path malformed");
  if (env === null || typeof env !== "object") throw new Error("environment missing");
  const cols = input.cols ?? DEFAULT_COLS;
  const rows = input.rows ?? DEFAULT_ROWS;
  windowsConptyInteractiveResizePayload(cols, rows);
  const cwd = win32.dirname(powershellPath);
  const clientProgram = render(WINDOWS_CONPTY_INTERACTIVE_CLIENT_TEMPLATE, {
    BAD: String(WINDOWS_CONPTY_INTERACTIVE_CLIENT_EXIT.badOperand),
    NOCON: String(WINDOWS_CONPTY_INTERACTIVE_CLIENT_EXIT.noConsole),
    EOF: String(WINDOWS_CONPTY_INTERACTIVE_CLIENT_EXIT.consoleEof),
    DOMAIN: CLIENT_DOMAIN,
    TAG_BASE: String(WINDOWS_CONPTY_INTERACTIVE_CLIENT_TAG_BASE),
    BURST: String(WINDOWS_CONPTY_INTERACTIVE_BURST_LINES),
  });
  if (/[\r\n]/u.test(clientProgram)) throw new Error("client program must be one line");
  const clientArgs = WINDOWS_CONPTY_INTERACTIVE_CLIENT_ARGS;
  const wrapperSource = render(WINDOWS_CONPTY_INTERACTIVE_WRAPPER_TEMPLATE, {
    NONCE: nonce,
    PIPE: pipeName,
    MODE: scenario === "pty-forgery" ? "pty-forgery" : "exact",
    PS: utf16Base64(powershellPath),
    CWD: utf16Base64(cwd),
    CLI_ARGS: utf16Base64(clientArgs),
    CLI_PROG: Buffer.from(clientProgram, "utf8").toString("base64"),
    TERM: String(WINDOWS_CONPTY_INTERACTIVE_TERMINATE_CODE),
    FRAME_MAX: String(WINDOWS_CONPTY_INTERACTIVE_FRAME_MAX),
    ACK_DOMAIN: ACK_DOMAIN,
  });
  const impostorSource = render(WINDOWS_CONPTY_INTERACTIVE_TERMINAL_IMPOSTOR_TEMPLATE, { TPIPE: terminalPipeName, NONCE: nonce });
  for (const [label, text] of [["wrapper", wrapperSource], ["impostor", impostorSource]] as const) {
    if (!/^[\t\n\r -~]+$/u.test(text)) throw new Error(`${label} source malformed`);
  }
  for (const mark of ["@@SRV_PID@@", "@@SRV_CT@@"]) {
    if (wrapperSource.split(mark).length !== 2) throw new Error("wrapper identity mark");
  }
  if (powershellPath.length + 60 + Math.ceil(((wrapperSource.length + 30) * 2) / 3) * 4 > 32_766) throw new Error("wrapper command line too long");
  const source = render(WINDOWS_CONPTY_INTERACTIVE_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE),
    TERM_CODE: String(WINDOWS_CONPTY_INTERACTIVE_TERMINATE_CODE),
    SCENARIO: scenario,
    DEADLINE_MS: counterDeadlineMs.toFixed(3),
    END_MS: String(WINDOWS_CONPTY_INTERACTIVE_END_MS),
    CLEANUP_MS: String(WINDOWS_CONPTY_INTERACTIVE_CLEANUP_MS),
    REPORT_MS: String(WINDOWS_CONPTY_INTERACTIVE_REPORT_MS),
    TERM_MS: String(WINDOWS_CONPTY_INTERACTIVE_TERM_MS),
    FRAME_MAX: String(WINDOWS_CONPTY_INTERACTIVE_FRAME_MAX),
    TFRAME_MAX: String(WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX),
    OUT_MAX: String(WINDOWS_CONPTY_INTERACTIVE_OUT_MAX),
    IN_MAX: String(WINDOWS_CONPTY_INTERACTIVE_IN_MAX),
    QUIET_MS: String(WINDOWS_CONPTY_INTERACTIVE_DRAIN_QUIET_MS),
    STALL_MS: String(WINDOWS_CONPTY_INTERACTIVE_STALL_MS),
    MAX_COLS: String(WINDOWS_CONPTY_INTERACTIVE_MAX_COLS),
    MAX_ROWS: String(WINDOWS_CONPTY_INTERACTIVE_MAX_ROWS),
    TAG_BASE: String(WINDOWS_CONPTY_INTERACTIVE_CLIENT_TAG_BASE),
    PIPE: pipeName,
    TPIPE: terminalPipeName,
    PS: utf16Base64(powershellPath),
    CWD: utf16Base64(cwd),
    NODE: utf16Base64(nodePath),
    WRAP_SRC: Buffer.from(wrapperSource, "utf8").toString("base64"),
    TIMP_SRC: Buffer.from(impostorSource, "utf8").toString("base64"),
    ENV: Buffer.from(environmentBlock(env), "utf16le").toString("base64"),
    ROWS: String(rows),
    COLS: String(cols),
    ACK_DOMAIN: ACK_DOMAIN,
    CLIENT_DOMAIN: CLIENT_DOMAIN,
    TERM_DOMAIN: TERM_DOMAIN,
    CLI_ARGS: utf16Base64(clientArgs),
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_CONPTY_INTERACTIVE_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const bootstrap = render(WINDOWS_CONPTY_INTERACTIVE_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(WINDOWS_CONPTY_INTERACTIVE_BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_CONPTY_INTERACTIVE_FAIL_BASE),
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

export type WindowsConptyInteractiveTag =
  | "BOOT" | "TPIPE" | "HELD" | "PEER" | "TERM" | "TBOUND" | "LOCATED" | "CLIENT" | "GRANTED" | "RESUMED" | "FINAL";

export interface WindowsConptyInteractiveRecord {
  readonly tag: WindowsConptyInteractiveTag;
  readonly facts: Readonly<Record<string, string>>;
}

/** The only order progress records can appear in; every transcript's progress is a prefix of it. */
export const WINDOWS_CONPTY_INTERACTIVE_PROGRESS_ORDER = Object.freeze([
  "BOOT", "TPIPE", "HELD", "PEER", "TERM", "TBOUND", "LOCATED", "CLIENT", "GRANTED", "RESUMED",
] as const);
const PROGRESS_ORDER: readonly string[] = WINDOWS_CONPTY_INTERACTIVE_PROGRESS_ORDER;
const RECORD_TAGS: ReadonlySet<string> = new Set([...PROGRESS_ORDER, "FINAL"]);
const PROGRESS_MARK: Readonly<Record<string, string>> = Object.freeze({
  BOOT: "t_boot", TPIPE: "t_tpipe", HELD: "t_held", PEER: "t_peer", TERM: "t_term", TBOUND: "t_tbound",
  LOCATED: "t_located", CLIENT: "t_client", GRANTED: "t_granted", RESUMED: "t_resumed",
});
/** The facts each progress record carries besides `t`, and the FINAL fact each must equal. */
const PROGRESS_FACTS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  BOOT: {}, TPIPE: {}, HELD: { pid: "wrapPid", creation: "wrapCt" }, PEER: { pid: "peerPid" },
  TERM: { peer: "termPeerPid", proof: "termProof", sc: "termSc" }, TBOUND: {}, LOCATED: {},
  CLIENT: { pid: "clientPid", creation: "clientCt" }, GRANTED: {},
  RESUMED: { pid: "clientPid", creation: "clientCt", prev: "clientResumePrev", count: "resumeCount" },
});
/** A held impostor (its scenarios only) is named on `TPIPE`, with the exact identity FINAL reports. */
const TPIPE_IMPOSTOR_FACTS: Readonly<Record<string, string>> = Object.freeze({ imp: "impPid", impct: "impCt" });
function progressFactsOf(tag: string, facts: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return tag === "TPIPE" && facts.imp !== undefined ? TPIPE_IMPOSTOR_FACTS : PROGRESS_FACTS[tag]!;
}
const FACT_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/u;
const FACT_VALUE = /^[0-9A-Za-z.:-]{1,64}$/u;
const PID = /^[1-9][0-9]{0,9}$/u;
const CREATION = /^[1-9][0-9]{0,19}$/u;
const HEX16 = /^[0-9a-f]{16}$/u;

/** Parse one stdout line (without its `\n`) for `nonce`; `undefined` for anything outside the closed grammar. */
export function parseWindowsConptyInteractiveRecord(line: string, nonce: string): WindowsConptyInteractiveRecord | undefined {
  const match = /^PRG-IHB1 ([0-9a-f]{32}) ([A-Z]{4,7}) (.*)$/u.exec(line);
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
  const tag = match[2] as WindowsConptyInteractiveTag;
  if (tag !== "FINAL") {
    const allowed = new Set(["t", ...Object.keys(progressFactsOf(tag, facts))]);
    if (Object.keys(facts).length !== allowed.size || Object.keys(facts).some((key) => !allowed.has(key))) return undefined;
    if (!/^[0-9]{1,16}(?:\.[0-9]{1,3})?$/u.test(facts.t!)) return undefined;
    if (allowed.has("pid") && !PID.test(facts.pid!)) return undefined;
    if (allowed.has("peer") && !PID.test(facts.peer!)) return undefined;
    if (allowed.has("creation") && !CREATION.test(facts.creation!)) return undefined;
    if (allowed.has("proof") && (!HEX16.test(facts.proof!) || !HEX16.test(facts.sc!))) return undefined;
    if (allowed.has("prev") && (facts.prev !== "1" || facts.count !== "1")) return undefined;
    if (allowed.has("imp") && (!PID.test(facts.imp!) || !CREATION.test(facts.impct!))) return undefined;
  }
  return Object.freeze({ tag, facts: Object.freeze(facts) });
}

export type WindowsConptyInteractiveKind =
  | "detached" | "exited" | "vetoed" | "refused" | "cancelled" | "failed" | "not-created" | "unsettled" | "uncertain" | "spawn-uncertain";

export type WindowsConptyInteractiveNodeDecision = "none" | "grant" | "veto" | "owner-error" | "late" | "late-forced" | "cancelled";

/** Latencies on Node's counter, in ms from the helper spawn call. */
export interface WindowsConptyInteractiveTiming {
  readonly bootMs?: number;
  readonly tpipeMs?: number;
  readonly heldMs?: number;
  readonly peerMs?: number;
  readonly termMs?: number;
  readonly tboundMs?: number;
  readonly locatedMs?: number;
  readonly clientMs?: number;
  readonly grantedMs?: number;
  readonly resumedMs?: number;
  readonly detachMs?: number;
  readonly settledMs?: number;
  readonly closeMs?: number;
  readonly decisionMs?: number;
}

/** The settled receipt (from the helper's FINAL and exit, or a Node-side refusal). */
export interface WindowsConptyInteractiveReceipt {
  readonly kind: WindowsConptyInteractiveKind;
  readonly stage: string;
  /** FINAL facts (closed grammar, never a locator, token, or terminal challenge); empty without an accepted FINAL. */
  readonly facts: Readonly<Record<string, string>>;
  readonly timing: WindowsConptyInteractiveTiming;
  readonly decision: WindowsConptyInteractiveNodeDecision;
  readonly grantSent: boolean;
  /** Whether Node accepted the native readiness (reconciled CLIENT + RESUMED inside the cutoff). */
  readonly ready: boolean;
  /** Whether Node sent the exact detach frame. */
  readonly detachSent: boolean;
  /** Whether Node wrote the locator to the private stdin (only after it accepted `TBOUND` for its still-connected terminal). */
  readonly locatorSent: boolean;
  /**
   * After readiness: whether Node consumed the terminal channel to a clean readable EOF at a frame boundary with no
   * terminal fault (false when the caller kept the adapter paused past the bound, or the socket faulted). `exited`
   * requires it. Absent before readiness.
   */
  readonly terminalDrained?: boolean;
  readonly nodeRefusal?: string;
  readonly helperClosed?: boolean;
}

const SETTLEMENT_KEYS = ["jobEmpty", "supEmpty", "pipeClosed", "pipeIoSettled", "termClosed", "termIoSettled", "pcClosed", "ptyEof", "handlesClosed", "procsSignalled"] as const;

function settlementComplete(facts: Readonly<Record<string, string>>): boolean {
  const madePty = facts.conpty === "system";
  return SETTLEMENT_KEYS.every((key) => facts[key] === "1" || (!madePty && (key === "pcClosed" || key === "ptyEof") && facts[key] === "na"))
    && facts.clientTerminated !== "0" && facts.wrapTerminated !== "0" && facts.impTerminated !== "0"
    && facts.inputIoSettled !== "0";
}

function notCreatedSettled(facts: Readonly<Record<string, string>>): boolean {
  if (facts.wrapPid !== undefined || facts.impPid !== undefined || facts.resumed !== undefined || facts.clientTerminated !== undefined
    || facts.wrapTerminated !== undefined || facts.impTerminated !== undefined) return false;
  if (facts.acquired !== "1") return facts.acquired === undefined && SETTLEMENT_KEYS.every((key) => facts[key] === undefined);
  const madePty = facts.conpty === "system";
  const pair = (prefix: string): boolean => (facts[`${prefix}Closed`] === "1" && facts[`${prefix}IoSettled`] === "1")
    || (facts[`${prefix}Closed`] === "na" && facts[`${prefix}IoSettled`] === "na");
  return facts.jobEmpty === "1" && (facts.supEmpty === "1" || (facts.supEmpty === "na" && facts.supJob === undefined))
    && facts.handlesClosed === "1" && facts.procsSignalled === "1" && pair("pipe") && pair("term")
    && (madePty ? facts.pcClosed === "1" && facts.ptyEof === "1" : facts.pcClosed === "na" && facts.ptyEof === "na");
}

function launchProven(facts: Readonly<Record<string, string>>): boolean {
  return facts.resumed === "1" && facts.resumeCount === "1" && facts.clientResumeAttempted === "1" && facts.clientResumePrev === "1"
    && facts.peerSame === "1" && facts.peerCtMatch === "1" && facts.peerPid === facts.wrapPid
    && facts.termPeerSame === "1" && facts.termPeerCt === "1" && facts.termPeerPid === facts.parentPid && facts.termBound === "1"
    && facts.parentHeld === "1" && facts.wrapOutsideJob === "1" && facts.jobRemote === "1" && facts.jobRemoteClosed === "1"
    && facts.supJob === "1" && facts.wrapSupervised === "1" && facts.clientSupFree === "1"
    && facts.locSent === "1" && facts.decision === "grant" && facts.controlSealed === "1"
    && facts.clientSuspendCount === "1" && facts.clientSuspendEdge === "1" && facts.clientCmdline === "1" && facts.clientAdmitted === "1"
    && facts.pipeInherit === "0" && facts.termInherit === "0";
}

function sessionEnded(facts: Readonly<Record<string, string>>): boolean {
  return facts.bye === "1" && facts.wrapEof === "1" && facts.wrapExit === String(WINDOWS_CONPTY_INTERACTIVE_WRAPPER_EXIT.ok)
    && facts.wrapTerminated === undefined;
}

function timingFrom(
  facts: Readonly<Record<string, string>>,
  progress: ReadonlyMap<string, number>,
  spawnAtMs: number,
  closeAtMs: number | undefined,
  decisionMs: number | undefined,
): WindowsConptyInteractiveTiming {
  const at = (key: string): number | undefined => {
    const raw = facts[key];
    const value = raw === undefined ? progress.get(key) : Number(raw);
    return value === undefined || !Number.isFinite(value) ? undefined : Math.round((value - spawnAtMs) * 10) / 10;
  };
  return Object.freeze({
    bootMs: at("t_boot"), tpipeMs: at("t_tpipe"), heldMs: at("t_held"), peerMs: at("t_peer"), termMs: at("t_term"),
    tboundMs: at("t_tbound"), locatedMs: at("t_located"), clientMs: at("t_client"), grantedMs: at("t_granted"),
    resumedMs: at("t_resumed"), detachMs: at("t_detach"), settledMs: at("t_settled"),
    closeMs: closeAtMs === undefined ? undefined : Math.round((closeAtMs - spawnAtMs) * 10) / 10,
    decisionMs: decisionMs === undefined ? undefined : Math.round(decisionMs * 10) / 10,
  });
}

function progressSequenceRefusal(progress: readonly WindowsConptyInteractiveRecord[], facts: Readonly<Record<string, string>>, kind: string): string | undefined {
  if (progress.length > PROGRESS_ORDER.length || progress.some((record, index) => record.tag !== PROGRESS_ORDER[index])) return "sequence";
  let previous = -Infinity;
  for (const record of progress) {
    const t = record.facts.t;
    const at = Number(t);
    if (t === undefined || !Number.isFinite(at) || facts[PROGRESS_MARK[record.tag]!] !== t || at < previous) return "sequence-time";
    previous = at;
    for (const [key, finalKey] of Object.entries(progressFactsOf(record.tag, record.facts))) {
      if (record.facts[key] !== facts[finalKey]) return `sequence-${record.tag.toLowerCase()}`;
    }
    if (record.tag === "TPIPE" && (record.facts.imp !== undefined) !== (facts.impPid !== undefined)) return "sequence-tpipe";
  }
  const tags = new Set(progress.map((record) => record.tag));
  for (const tag of PROGRESS_ORDER) {
    if (tag !== "BOOT" && tags.has(tag as WindowsConptyInteractiveTag) !== (facts[PROGRESS_MARK[tag]!] !== undefined)) return `sequence-${tag.toLowerCase()}`;
  }
  if (tags.has("HELD") !== (facts.wrapPid !== undefined)) return "sequence-held";
  if (tags.has("TBOUND") !== (facts.termBound === "1")) return "sequence-tbound";
  if (tags.has("LOCATED") !== (facts.locSent === "1")) return "sequence-located";
  if (tags.has("CLIENT") !== (facts.clientPid !== undefined)) return "sequence-client";
  if (tags.has("GRANTED") && facts.decision !== "grant") return "sequence-granted";
  if (tags.has("RESUMED") !== (facts.resumed === "1")) return "sequence-resumed";
  if (facts.clientResumeAttempted === "1" && !tags.has("GRANTED")) return "sequence-resumed";
  if (facts.resumed === "1" && (facts.clientResumePrev !== "1" || facts.resumeCount !== "1")) return "sequence-resumed";
  if (facts.resumeCount !== undefined && facts.resumeCount !== "0" && facts.resumeCount !== "1") return "sequence-resumed";
  if (facts.locSent === "1" && facts.termBound !== "1") return "sequence-unbound-locator";
  switch (kind) {
    case "not-created":
      return progress.length <= 2 && facts.resumed === undefined ? undefined : "sequence-kind";
    case "detached":
    case "exited":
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
export interface WindowsConptyInteractiveExit {
  readonly stdout: Buffer;
  readonly code: number | null;
  readonly signal: string | null;
  readonly nonce: string;
  readonly spawnAtMs: number;
  readonly closeAtMs?: number;
  /** Secrets that must never appear in the transcript (the locator, any written token, the terminal challenge). */
  readonly secrets?: readonly string[];
  readonly decision?: WindowsConptyInteractiveNodeDecision;
  readonly grantSent?: boolean;
  readonly decisionMs?: number;
  readonly ready?: boolean;
  readonly detachSent?: boolean;
  readonly locatorSent?: boolean;
  readonly terminalDrained?: boolean;
  /** A Node-side refusal noted during the run (it can only make the receipt worse). */
  readonly nodeRefusal?: string;
}

/**
 * Classify one closed helper. Only an exact record sequence with the matching
 * nonce, exactly one trailing FINAL, the paired exit code, complete settlement,
 * no secret in the transcript, and kind-specific facts counts. `detached` and
 * `exited` additionally require that Node itself accepted the native readiness
 * (and, for `detached`, sent the exact detach). When a grant was written, every
 * non-verdict is `uncertain`. Never throws.
 */
export function classifyWindowsConptyInteractiveExit(exit: WindowsConptyInteractiveExit): WindowsConptyInteractiveReceipt {
  const empty: Readonly<Record<string, string>> = Object.freeze({});
  const decision = exit.decision ?? "none";
  const grantSent = exit.grantSent === true;
  const ready = exit.ready === true;
  const detachSent = exit.detachSent === true;
  const locatorSent = exit.locatorSent === true;
  const base = { decision, grantSent, ready, detachSent, locatorSent, ...(exit.terminalDrained === undefined ? {} : { terminalDrained: exit.terminalDrained }) };
  const refuse = (nodeRefusal: string, kind: WindowsConptyInteractiveKind = "unsettled", facts = empty): WindowsConptyInteractiveReceipt =>
    Object.freeze({ kind: grantSent && kind !== "not-created" ? "uncertain" : kind, stage: "node", facts, timing: Object.freeze({}), ...base, nodeRefusal });
  try {
    const { stdout, code, signal, nonce, spawnAtMs, closeAtMs } = exit;
    if (!Buffer.isBuffer(stdout)) return refuse("stdout");
    if (stdout.length === 0) {
      return signal === null && typeof code === "number" && code >= WINDOWS_CONPTY_INTERACTIVE_BOOT_FAIL_MIN && code <= WINDOWS_CONPTY_INTERACTIVE_BOOT_FAIL_MAX
        ? refuse("bootstrap", "not-created")
        : refuse("no-record", "spawn-uncertain");
    }
    if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) return refuse("bytes");
    const text = stdout.toString("ascii");
    for (const secret of exit.secrets ?? []) {
      if (secret.length > 0 && text.includes(secret)) return refuse("secret-in-transcript");
    }
    if (!text.endsWith("\n")) return refuse("unterminated");
    const records: WindowsConptyInteractiveRecord[] = [];
    for (const line of text.slice(0, -1).split("\n")) {
      const record = parseWindowsConptyInteractiveRecord(line, nonce);
      if (record === undefined) return refuse("record");
      records.push(record);
    }
    const final = records[records.length - 1]!;
    if (final.tag !== "FINAL" || records.slice(0, -1).some((record) => record.tag === "FINAL")) return refuse("final");
    if (signal !== null) return refuse("signal");
    const facts = final.facts;
    const kind = facts.kind as keyof typeof WINDOWS_CONPTY_INTERACTIVE_EXIT | undefined;
    const stage = facts.stage;
    if (kind === undefined || stage === undefined || !Object.prototype.hasOwnProperty.call(WINDOWS_CONPTY_INTERACTIVE_EXIT, kind)) return refuse("kind");
    if (code !== WINDOWS_CONPTY_INTERACTIVE_EXIT[kind]) return refuse("exit-code", "unsettled", facts);
    const progress = new Map<string, number>();
    for (const record of records) {
      const t = Number(record.facts.t);
      if (record.facts.t !== undefined && Number.isFinite(t)) progress.set(`t_${record.tag.toLowerCase()}`, t);
    }
    const timing = timingFrom(facts, progress, spawnAtMs, closeAtMs, exit.decisionMs);
    const receipt = (k: WindowsConptyInteractiveKind): WindowsConptyInteractiveReceipt =>
      Object.freeze({ kind: k, stage, facts, timing, ...base, ...(exit.nodeRefusal === undefined ? {} : { nodeRefusal: exit.nodeRefusal }) });
    if (kind !== "unsettled") {
      const sequence = progressSequenceRefusal(records.slice(0, -1), facts, kind);
      if (sequence !== undefined) return refuse(sequence, "unsettled", facts);
    }
    if (facts.decision === "grant" && !grantSent) return refuse("grant-unsent", "unsettled", facts);
    if (facts.locSent === "1" && !locatorSent) return refuse("locator-unsent", "unsettled", facts);
    const zeroResume = facts.resumed === "0" && facts.clientResumeAttempted === undefined && (facts.resumeCount ?? "0") === "0";
    switch (kind) {
      case "not-created":
        return notCreatedSettled(facts) ? receipt("not-created") : refuse("not-created-facts", "unsettled", facts);
      case "unsettled":
        return receipt(grantSent ? "uncertain" : "unsettled");
      case "uncertain":
        return receipt("uncertain");
      case "detached":
      case "exited": {
        // A natural exit is success only if Node itself consumed the output to a clean EOF (the exact detach, by
        // contrast, may discard output deliberately).
        if (kind === "exited" && exit.terminalDrained !== true) return refuse(exit.nodeRefusal ?? "term-output-undrained", "unsettled", facts);
        // Terminal output: no write fault completed before FINAL; a natural exit additionally drained the queue first.
        const specific = facts.termWriteOk === "1" && (kind === "detached"
          ? facts.detach === "1" && facts.clientTerminated === "1" && facts.clientOperand === undefined && detachSent
          : facts.clientOperand === "1" && facts.drained === "1" && facts.detach === undefined && facts.clientTerminated === undefined);
        if (stage !== "settled" || !grantSent || !ready || exit.nodeRefusal !== undefined || !settlementComplete(facts)
          || !launchProven(facts) || !sessionEnded(facts) || !specific) {
          return refuse(exit.nodeRefusal ?? `${kind}-facts`, "unsettled", facts);
        }
        return receipt(kind);
      }
      case "vetoed":
        if (!zeroResume || facts.decision !== "veto" || facts.clientPid === undefined || !settlementComplete(facts)) return refuse("vetoed-facts", "unsettled", facts);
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

export type WindowsConptyInteractiveDecision = "grant" | "veto";

/** The one typed suspended client the helper reported (kernel facts from the pulled handle). */
export interface WindowsConptyInteractiveClientReport {
  readonly clientPid: string;
  readonly clientCreation: string;
  readonly sinceSpawnMs: number;
  readonly deadlineCounterMs: number;
}

export type WindowsConptyInteractiveOwner = (
  report: WindowsConptyInteractiveClientReport,
  control: { readonly signal: AbortSignal },
) => WindowsConptyInteractiveDecision | Promise<WindowsConptyInteractiveDecision>;

export interface WindowsConptyInteractiveProgress {
  readonly record: WindowsConptyInteractiveRecord;
  readonly sinceSpawnMs: number;
}

/** The genuine launch receipt: native, reconciled, and separate from the eventual settled exit. */
export interface WindowsConptyInteractiveLaunchReceipt {
  readonly clientPid: string;
  readonly clientCreation: string;
  readonly wrapperPid: string;
  readonly terminalPeerPid: string;
  /** The helper's native resume stamp on the shared counter (ms), strictly before `deadlineCounterMs`. */
  readonly resumedCounterMs: number;
  readonly deadlineCounterMs: number;
  readonly sinceSpawnMs: number;
}

/** The minimal inert `InstancePty`-shaped adapter over the bound terminal channel. `kill()` is the exact detach. */
export interface WindowsConptyInteractivePty extends InstancePty {
  /** The settled receipt (the same promise as the bridge's). */
  readonly settled: Promise<WindowsConptyInteractiveReceipt>;
  /** Bytes Node's terminal writer holds unsent (including a coalesced pending resize); never above {@linkcode WINDOWS_CONPTY_INTERACTIVE_WRITE_BOUND}. */
  readonly pendingTerminalBytes: number;
}

export type WindowsConptyInteractiveReady =
  | { readonly kind: "resumed"; readonly launch: WindowsConptyInteractiveLaunchReceipt; readonly pty: WindowsConptyInteractivePty }
  | { readonly kind: "unavailable"; readonly receipt: WindowsConptyInteractiveReceipt };

export interface WindowsConptyInteractiveBridge {
  /** Resolves once: `resumed` from reconciled native readiness only, else `unavailable` with the settled receipt. */
  readonly ready: Promise<WindowsConptyInteractiveReady>;
  /** Resolves once the owned helper closed (or Node gave up on it), with the classified receipt. */
  readonly settled: Promise<WindowsConptyInteractiveReceipt>;
}

export interface WindowsConptyInteractiveRunOptions {
  /** Must equal the host-resolved trusted System32 Windows PowerShell 5.1. */
  readonly powershellPath: string;
  readonly scenario: WindowsConptyInteractiveScenario;
  /** Attempt deadline (helper spawn through client resume), 1..{@linkcode WINDOWS_CONPTY_INTERACTIVE_MAX_DEADLINE_MS}. */
  readonly deadlineMs: number;
  /** Optional ABSOLUTE cutoff on the shared monotonic counter (ms); can only SHORTEN `deadlineMs`. */
  readonly notAfterCounterMs?: number;
  readonly owner: WindowsConptyInteractiveOwner;
  /**
   * Abort cancels the attempt before the decision seals; after the resume it is the exact detach. An abort inside the
   * sealed-grant window (grant written, readiness not yet accepted) is latched: the grant is never retracted or
   * replayed; a proven native resume gets the exact detach once (and `ready` resolves `unavailable` with that settled
   * receipt), otherwise the helper's own verdict settles under the startup watchdog.
   */
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: WindowsConptyInteractiveProgress) => void;
  /** Node watchdog until readiness; may only SHORTEN the default. Synthetic proof instrumentation only. */
  readonly watchdogMs?: number;
  readonly cols?: number;
  readonly rows?: number;
}

const counterMs = (): number => Number(process.hrtime.bigint()) / 1e6;

function nodeOnly(kind: WindowsConptyInteractiveKind, nodeRefusal: string): WindowsConptyInteractiveReceipt {
  return Object.freeze({
    kind, stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), decision: "none", grantSent: false, ready: false, detachSent: false,
    locatorSent: false, nodeRefusal,
  });
}

function refusedBridge(nodeRefusal: string): WindowsConptyInteractiveBridge {
  const receipt = nodeOnly("not-created", nodeRefusal);
  return Object.freeze({ ready: Promise.resolve(Object.freeze({ kind: "unavailable" as const, receipt })), settled: Promise.resolve(receipt) });
}

/**
 * Start ONE synthetic interactive bridge. Off Windows, for any interpreter
 * other than the host-resolved trusted one, with an out-of-range deadline or
 * size, or when already aborted, nothing is spawned. The synthetic locator and
 * the terminal challenge are generated here and never returned.
 */
export function startWindowsConptyInteractiveBridge(options: WindowsConptyInteractiveRunOptions): WindowsConptyInteractiveBridge {
  if (process.platform !== "win32") return refusedBridge("unsupported-platform");
  const trusted = resolveTrustedSystemPowerShell();
  if (trusted === null || options.powershellPath !== trusted) return refusedBridge("untrusted-interpreter");
  const { deadlineMs, notAfterCounterMs, signal, onProgress, owner, scenario } = options;
  if (typeof owner !== "function") return refusedBridge("owner");
  if (!Number.isInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > WINDOWS_CONPTY_INTERACTIVE_MAX_DEADLINE_MS) return refusedBridge("deadline-range");
  if (notAfterCounterMs !== undefined && (typeof notAfterCounterMs !== "number" || !Number.isFinite(notAfterCounterMs) || notAfterCounterMs <= 0)) {
    return refusedBridge("deadline-range");
  }
  const cols = options.cols ?? DEFAULT_COLS;
  const rows = options.rows ?? DEFAULT_ROWS;
  try { windowsConptyInteractiveResizePayload(cols, rows); } catch { return refusedBridge("size-range"); }
  if (signal?.aborted === true) return refusedBridge("aborted");
  const nonce = randomBytes(16).toString("hex");
  const pipeName = `prg-ihb1-c-${randomBytes(16).toString("hex")}`;
  const terminalPipeName = `prg-ihb1-t-${randomBytes(16).toString("hex")}`;
  const startMs = counterMs();
  const counterDeadlineMs = Math.min(startMs + deadlineMs, Math.floor(notAfterCounterMs ?? Number.POSITIVE_INFINITY));
  if (counterDeadlineMs <= startMs) return refusedBridge("deadline-expired");
  let launch: WindowsConptyInteractiveLaunch;
  try {
    const env = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
    if (env === undefined) return refusedBridge("environment");
    launch = buildWindowsConptyInteractiveLaunch({
      powershellPath: options.powershellPath, scenario, counterDeadlineMs, nonce, pipeName, terminalPipeName, nodePath: process.execPath, env, cols, rows,
    });
  } catch {
    return refusedBridge("render");
  }
  const defaultWatchdogMs = deadlineMs + 2 * WINDOWS_CONPTY_INTERACTIVE_CLEANUP_MS;
  const watchdogMs = options.watchdogMs ?? defaultWatchdogMs;
  if (!Number.isInteger(watchdogMs) || watchdogMs <= 0 || watchdogMs > defaultWatchdogMs) return refusedBridge("watchdog-range");
  // Synthetic secrets, generated after rendering so no rendered artifact can contain them.
  const locator = randomBytes(32).toString("hex");
  const challenge = randomBytes(16).toString("hex");
  const secrets: string[] = [locator, challenge];

  let resolveReady!: (value: WindowsConptyInteractiveReady) => void;
  let resolveSettled!: (value: WindowsConptyInteractiveReceipt) => void;
  const ready = new Promise<WindowsConptyInteractiveReady>((resolve) => { resolveReady = resolve; });
  const settled = new Promise<WindowsConptyInteractiveReceipt>((resolve) => { resolveSettled = resolve; });

  let settledDone = false;
  let readyDone = false;
  let spawned = false;
  let child: ChildProcess;
  let timer: NodeJS.Timeout | undefined;
  let endTimer: NodeJS.Timeout | undefined;
  const chunks: Buffer[] = [];
  let stdoutBytes = 0;
  let pending = "";
  let stdoutFailed = false;
  let closed = false;
  let terminating = false;
  let onTerminatedClose: (() => void) | undefined;
  let decision: WindowsConptyInteractiveNodeDecision = "none";
  let grantSent = false;
  let decisionInputEnded = false;
  let ownerCalled = false;
  let decisionMs: number | undefined;
  let nodeRefusal: string | undefined;
  const progressSeen: string[] = [];
  const recordsSeen = new Map<string, WindowsConptyInteractiveRecord>();
  let finalSeen = false;
  let grantedIdentity: { pid: string; creation: string } | undefined;
  const ownerAbort = new AbortController();
  const spawnAtMs = counterMs();
  // Terminal channel state.
  let socket: Socket | undefined;
  let helloSent = false;
  let readySent = false;
  let terminalBound = false;
  let accepted = false;
  let detachSent = false;
  let terminalClosed = false;
  let locatorSent = false;
  let abortLatched = false;
  /** At most one coalesced resize waits for the writer to empty; a detach always fits behind it. */
  let pendingResize: Buffer | undefined;
  const decoder = createWindowsConptyInteractiveFrameDecoder();
  const vt = new StringDecoder("utf8");
  const preReady: string[] = [];
  let preReadyBytes = 0;
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();
  let ptyCols = cols;
  let ptyRows = rows;

  const note = (why: string): void => { if (nodeRefusal === undefined) nodeRefusal = why; };
  const finishSettled = (receipt: WindowsConptyInteractiveReceipt): void => {
    if (settledDone) return;
    settledDone = true;
    if (timer !== undefined) clearTimeout(timer);
    if (endTimer !== undefined) clearTimeout(endTimer);
    signal?.removeEventListener("abort", onAbort);
    ownerAbort.abort();
    try { socket?.destroy(); } catch { /* already closed */ }
    if (!readyDone) {
      readyDone = true;
      resolveReady(Object.freeze({ kind: "unavailable", receipt }));
    }
    resolveSettled(receipt);
    const exitCode = receipt.kind === "detached" || receipt.kind === "exited" ? 0 : 1;
    for (const listener of [...exitListeners]) {
      try { listener({ exitCode }); } catch { /* listener only */ }
    }
    exitListeners.clear();
    dataListeners.clear();
  };
  const write = (text: string | Buffer): void => {
    try { child.stdin?.write(text); } catch { /* the helper treats a broken stdin as cancellation */ }
  };
  const endDecision = (text: string): void => {
    if (settledDone || terminating || decisionInputEnded) return;
    decisionInputEnded = true;
    try { child.stdin?.end(text); } catch { /* the native verdict or the watchdog decides */ }
  };
  const nodeReceipt = (kind: WindowsConptyInteractiveKind, why: string, extra: Partial<WindowsConptyInteractiveReceipt> = {}): WindowsConptyInteractiveReceipt =>
    Object.freeze({
      kind: grantSent && kind !== "not-created" ? "uncertain" : kind,
      stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), decision, grantSent, ready: accepted, detachSent, locatorSent, nodeRefusal: why, ...extra,
    });
  const terminate = (why: string): void => {
    if (settledDone || terminating) return;
    terminating = true;
    note(why);
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    if (endTimer !== undefined) { clearTimeout(endTimer); endTimer = undefined; }
    ownerAbort.abort();
    try { socket?.destroy(); } catch { /* already closed */ }
    // The exact owned ChildProcess only; the helper's death closes its job handle.
    try { child.kill(); } catch { /* the receipt is already unsettled */ }
    const give = (helperClosed: boolean): void => finishSettled(nodeReceipt(spawned ? "unsettled" : "spawn-uncertain", helperClosed ? why : `${why}-unclosed`, {
      timing: Object.freeze(closed ? { closeMs: Math.round((counterMs() - spawnAtMs) * 10) / 10 } : {}),
      helperClosed,
    }));
    if (closed) { give(true); return; }
    const closeTimer = setTimeout(() => give(false), WINDOWS_CONPTY_INTERACTIVE_WATCHDOG_CLOSE_MS);
    onTerminatedClose = () => { clearTimeout(closeTimer); give(true); };
  };
  /** A terminal-side fault: before the seal Node cancels; after it the helper's own verdict is awaited under a bound. */
  const terminalFault = (why: string): void => {
    note(why);
    try { socket?.destroy(); } catch { /* already closed */ }
    if (!decisionInputEnded) {
      if (decision === "none") decision = "cancelled";
      endDecision(windowsConptyInteractiveControlFrame({ kind: "cancel", nonce }));
    }
    armEndWatchdog();
  };
  const armEndWatchdog = (): void => {
    if (endTimer !== undefined || settledDone || terminating) return;
    endTimer = setTimeout(() => terminate("end-watchdog"), WINDOWS_CONPTY_INTERACTIVE_END_MS + 2 * WINDOWS_CONPTY_INTERACTIVE_CLEANUP_MS);
  };
  function onAbort(): void {
    ownerAbort.abort();
    if (accepted) { sendDetach(); return; }
    // Latched for the whole attempt: `onResumed` consults it, so an abort inside the sealed-grant window is never lost.
    abortLatched = true;
    if (decision === "none") decision = "cancelled";
    if (!decisionInputEnded) write(windowsConptyInteractiveControlFrame({ kind: "cancel", nonce }));
    // Sealed: the grant is neither retracted nor replayed. A proven RESUMED gets the exact detach; otherwise the helper's
    // own verdict settles, bounded by the startup watchdog that is still armed.
  }
  /** Every terminal write goes through here; the callers bound what they queue, and each completed write may release a coalesced resize. */
  const sendFrame = (type: number, payload?: Buffer): boolean => {
    if (socket === undefined || terminalClosed || socket.destroyed) return false;
    try {
      socket.write(encodeWindowsConptyInteractiveTerminalFrame(type, payload), () => { setImmediate(flushResize); });
      return true;
    } catch { return false; }
  };
  function flushResize(): void {
    if (pendingResize === undefined || settledDone || detachSent || socket === undefined || terminalClosed || socket.destroyed) return;
    if (socket.writableLength > 0) return;
    const payload = pendingResize;
    pendingResize = undefined;
    sendFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.resize, payload);
  }
  const sendDetach = (force = false): void => {
    if (detachSent || (!accepted && !force) || settledDone) return;
    if (scenario === "term-eof" && !force) {
      // Instrumentation: end the terminal WITHOUT the exact detach frame; the helper must fail, never settle as detached.
      try { socket?.end(); } catch { /* the helper's verdict decides */ }
      armEndWatchdog();
      return;
    }
    detachSent = true;
    // The latest coalesced size goes first (7 bytes), then the 3-byte detach: both fit inside the write bound.
    const resize = pendingResize;
    pendingResize = undefined;
    if (resize !== undefined) sendFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.resize, resize);
    if (sendFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.detach)) {
      try { socket?.end(); } catch { /* the helper's verdict decides */ }
    }
    armEndWatchdog();
  };
  const deliver = (text: string): void => {
    for (const listener of [...dataListeners]) {
      try { listener(text); } catch { /* listener only */ }
    }
  };
  const onTerminalData = (chunk: Buffer): void => {
    if (settledDone || terminating) return;
    // Nothing from the helper is trusted before Node proved the binding and answered `Y`.
    if (!readySent) { terminalFault("term-early-bytes"); return; }
    let frames: WindowsConptyInteractiveTerminalFrame[];
    try { frames = decoder.push(chunk); } catch { terminalFault("term-frame-oversized"); return; }
    for (const frame of frames) {
      if (frame.type !== WINDOWS_CONPTY_INTERACTIVE_FRAME.output || frame.payload.length === 0) { terminalFault("term-frame-type"); return; }
      const text = vt.write(frame.payload);
      if (text.length === 0) continue;
      if (!accepted) {
        preReadyBytes += frame.payload.length;
        if (preReadyBytes > WINDOWS_CONPTY_INTERACTIVE_PRE_READY_MAX) { terminalFault("term-pre-ready-pressure"); return; }
        preReady.push(text);
      } else {
        deliver(text);
      }
    }
  };
  const connectTerminal = (): void => {
    if (socket !== undefined || scenario === "term-unbound") return;
    let s: Socket;
    try { s = netConnect({ path: `\\\\.\\pipe\\${terminalPipeName}` }); } catch { note("term-connect-throw"); return; }
    socket = s;
    s.on("connect", () => {
      if (settledDone || terminating) { s.destroy(); return; }
      helloSent = sendFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.hello, Buffer.from(`${nonce} ${challenge}`, "ascii"));
      if (scenario === "term-early-input") sendFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.input, Buffer.from("x", "ascii"));
    });
    s.on("data", onTerminalData);
    // A connect failure (for instance a busy single instance) never retries elsewhere: the helper's own verdict decides.
    // Before the hello a connect failure (for instance a busy single instance) is the helper's to judge; after it, any
    // socket fault is a terminal-side fault Node records (it can only make the receipt worse).
    s.on("error", () => {
      if (!helloSent) note("term-connect");
      else if (!settledDone) terminalFault("term-socket-error");
    });
    s.on("close", () => {
      terminalClosed = true;
      // After readiness a terminal close is either the exact detach or the helper ending the session; its own verdict decides (EOF is `failed`), under a bound.
      if (accepted && !settledDone) armEndWatchdog();
    });
  };
  const onTerm = (record: WindowsConptyInteractiveRecord): void => {
    const expected = windowsConptyInteractiveTermProof(nonce, scenario === "term-proof-wrong" ? randomBytes(16).toString("hex") : challenge);
    if (!helloSent || record.facts.peer !== String(process.pid) || record.facts.proof !== expected) {
      // Wrong server (or not our hello): no `Y`, no locator, and the attempt is cancelled before any grant.
      terminalFault("term-proof");
      return;
    }
    const sc = scenario === "term-ready-wrong" ? "0".repeat(16) : record.facts.sc!;
    readySent = sendFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.ready, Buffer.from(`${nonce} ${sc}`, "ascii"));
    if (!readySent) terminalFault("term-ready-send");
    // No locator yet: it leaves Node only after the helper's native TBOUND for this still-connected terminal.
  };
  const onTbound = (): void => {
    if (!readySent || socket === undefined || terminalClosed || socket.destroyed) { terminalFault("tbound-unready"); return; }
    terminalBound = true;
    if (scenario === "loc-early") return; // already written (instrumentation); the helper refused it before binding
    locatorSent = true;
    write(windowsConptyInteractiveControlFrame({ kind: "locator", nonce, locator }));
  };
  const grantFor = (clientPid: string, clientCreation: string): string => {
    const token = randomBytes(16).toString("hex");
    secrets.push(token);
    grantedIdentity = { pid: clientPid, creation: clientCreation };
    return windowsConptyInteractiveControlFrame({ kind: "grant", nonce, clientPid, clientCreation, token });
  };
  const onClient = (record: WindowsConptyInteractiveRecord, sinceSpawnMs: number): void => {
    if (ownerCalled) { terminate("client-repeated"); return; }
    if (!terminalBound || !readySent) { terminate("client-unbound"); return; }
    ownerCalled = true;
    const clientPid = record.facts.pid!;
    const clientCreation = record.facts.creation!;
    const observedAt = counterMs();
    const report: WindowsConptyInteractiveClientReport = Object.freeze({ clientPid, clientCreation, sinceSpawnMs, deadlineCounterMs: counterDeadlineMs });
    let answer: Promise<WindowsConptyInteractiveDecision>;
    try {
      answer = Promise.resolve(owner(report, Object.freeze({ signal: ownerAbort.signal })));
    } catch {
      answer = Promise.reject(new Error("owner threw"));
    }
    const decide = (value: unknown): void => {
      if (settledDone || terminating || decision !== "none" || ownerAbort.signal.aborted) return;
      const now = counterMs();
      if (value === "grant" && (now >= counterDeadlineMs || scenario === "grant-late")) {
        if (scenario === "grant-late") {
          // Instrumentation: write the grant anyway once the deadline passed, so only the helper's own counter refuses it.
          decision = "late-forced";
          const send = (): void => {
            if (settledDone || terminating || abortLatched) return;
            const frame = grantFor(clientPid, clientCreation);
            grantSent = true;
            decisionMs = counterMs() - observedAt;
            endDecision(frame);
          };
          setTimeout(send, Math.max(0, Math.ceil(counterDeadlineMs - counterMs())));
          return;
        }
        decision = "late";
        decisionMs = now - observedAt;
        write(windowsConptyInteractiveControlFrame({ kind: "cancel", nonce }));
        return;
      }
      if (value === "grant") {
        decision = "grant";
        const frame = grantFor(clientPid, clientCreation);
        grantSent = true;
        decisionMs = counterMs() - observedAt;
        endDecision(frame);
        return;
      }
      decision = value === "veto" ? "veto" : "owner-error";
      decisionMs = now - observedAt;
      endDecision(windowsConptyInteractiveControlFrame({ kind: "veto", nonce }));
    };
    answer.then(decide, () => decide(undefined)).catch(() => terminate("decision"));
  };
  const makePty = (clientPid: number): WindowsConptyInteractivePty => {
    const pty: WindowsConptyInteractivePty = {
      pid: clientPid,
      get cols(): number { return ptyCols; },
      get rows(): number { return ptyRows; },
      onData(listener: (data: string) => void): { dispose(): void } {
        if (!settledDone) dataListeners.add(listener);
        return { dispose: () => { dataListeners.delete(listener); } };
      },
      onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
        if (!settledDone) exitListeners.add(listener);
        return { dispose: () => { exitListeners.delete(listener); } };
      },
      write(data: string | Buffer): void {
        if (settledDone || detachSent || terminalClosed || socket === undefined) return;
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
        if (bytes.length === 0) return;
        if (socket.writableLength + bytes.length + 3 * Math.ceil(bytes.length / WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX) > WINDOWS_CONPTY_INTERACTIVE_IN_MAX) {
          throw new RangeError("input-pressure");
        }
        for (let at = 0; at < bytes.length; at += WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX) {
          sendFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.input, bytes.subarray(at, Math.min(bytes.length, at + WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX)));
        }
      },
      resize(columns: number, newRows: number): void {
        const payload = windowsConptyInteractiveResizePayload(columns, newRows);
        if (settledDone || detachSent || terminalClosed || socket === undefined) return;
        // Coalesced: only the latest size waits (one 7-byte frame), and only while earlier frames are still unsent.
        pendingResize = payload;
        ptyCols = columns;
        ptyRows = newRows;
        flushResize();
      },
      kill(): void { sendDetach(); },
      pause(): void { try { socket?.pause(); } catch { /* closed */ } },
      resume(): void { try { socket?.resume(); } catch { /* closed */ } },
      get pendingTerminalBytes(): number {
        return (socket === undefined || socket.destroyed ? 0 : socket.writableLength) + (pendingResize === undefined ? 0 : 7);
      },
      settled,
    };
    return Object.freeze(pty);
  };
  const onResumed = (record: WindowsConptyInteractiveRecord, sinceSpawnMs: number): void => {
    const client = recordsSeen.get("CLIENT");
    const held = recordsSeen.get("HELD");
    const term = recordsSeen.get("TERM");
    const resumedAt = Number(record.facts.t);
    // Readiness: ordered, reconciled native identity, exactly one proven resume, strictly inside the absolute cutoff.
    const reconciled = client !== undefined && held !== undefined && term !== undefined && grantedIdentity !== undefined
      && decision === "grant" && grantSent && terminalBound && readySent
      && record.facts.pid === client.facts.pid && record.facts.creation === client.facts.creation
      && record.facts.pid === grantedIdentity.pid && record.facts.creation === grantedIdentity.creation
      && record.facts.prev === "1" && record.facts.count === "1"
      && Number.isFinite(resumedAt) && resumedAt < counterDeadlineMs;
    if (!reconciled) {
      // The resume cannot be undone from here; end the session exactly and never report readiness.
      note("ready-unreconciled");
      sendDetach(true);
      if (!detachSent) terminate("ready-unreconciled");
      return;
    }
    accepted = true;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    if (abortLatched) {
      // Aborted inside the sealed-grant window: readiness is proven natively, so the exact detach ends it once; `ready`
      // stays unresolved here and resolves `unavailable` with the settled receipt.
      sendDetach();
      return;
    }
    readyDone = true;
    const launchReceipt: WindowsConptyInteractiveLaunchReceipt = Object.freeze({
      clientPid: record.facts.pid!, clientCreation: record.facts.creation!, wrapperPid: held.facts.pid!, terminalPeerPid: term.facts.peer!,
      resumedCounterMs: resumedAt, deadlineCounterMs: counterDeadlineMs, sinceSpawnMs,
    });
    resolveReady(Object.freeze({ kind: "resumed", launch: launchReceipt, pty: makePty(Number(record.facts.pid)) }));
    // Let direct `ready` continuations subscribe, then deliver the saved prefix in a microtask: before any further
    // terminal I/O callback can deliver newer output (a macrotask could be overtaken and reorder the VT stream).
    queueMicrotask(() => {
      const buffered = preReady.splice(0);
      preReadyBytes = 0;
      for (const text of buffered) deliver(text);
    });
  };

  try {
    child = nodeSpawn(launch.file, [...launch.args], {
      ...WINDOWS_CONPTY_INTERACTIVE_SPAWN_OPTIONS,
      stdio: [...WINDOWS_CONPTY_INTERACTIVE_SPAWN_OPTIONS.stdio],
      cwd: launch.cwd,
      env: { ...launch.env },
    });
  } catch {
    finishSettled(nodeOnly("spawn-uncertain", "spawn-throw"));
    return Object.freeze({ ready, settled });
  }
  if (child.stdin == null || child.stdout == null || child.stderr == null) {
    try { child.kill(); } catch { /* nothing else to do */ }
    finishSettled(nodeOnly("spawn-uncertain", "stdio"));
    return Object.freeze({ ready, settled });
  }
  timer = setTimeout(() => terminate("watchdog"), watchdogMs);
  child.on("spawn", () => { spawned = true; });
  child.on("error", () => { if (!spawned) finishSettled(nodeReceipt("not-created", "spawn-error")); });
  child.stdin.on("error", () => { /* the helper's own record decides */ });
  child.stderr.on("error", () => { /* `close` decides */ });
  child.stderr.on("data", () => { /* drained and discarded */ });
  child.stdout.on("error", () => { stdoutFailed = true; });
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > WINDOWS_CONPTY_INTERACTIVE_MAX_STDOUT_BYTES) { terminate("oversized"); return; }
    if (terminating) return;
    chunks.push(chunk);
    pending += chunk.toString("latin1");
    let at: number;
    while ((at = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, at);
      pending = pending.slice(at + 1);
      const record = parseWindowsConptyInteractiveRecord(line, nonce);
      if (record === undefined) { terminate("record"); return; }
      if (finalSeen) { terminate("record-after-final"); return; }
      if (record.tag === "FINAL") { finalSeen = true; continue; }
      if (progressSeen.length >= PROGRESS_ORDER.length || PROGRESS_ORDER[progressSeen.length] !== record.tag) { terminate("record-order"); return; }
      progressSeen.push(record.tag);
      recordsSeen.set(record.tag, record);
      const sinceSpawnMs = counterMs() - spawnAtMs;
      if (onProgress !== undefined) {
        try { onProgress(Object.freeze({ record, sinceSpawnMs })); } catch { /* observer only */ }
      }
      switch (record.tag) {
        case "TPIPE":
          if (scenario === "loc-early") {
            // Instrumentation: the locator before any terminal binding; the helper must refuse it, never forward it.
            locatorSent = true;
            write(windowsConptyInteractiveControlFrame({ kind: "locator", nonce, locator }));
          }
          connectTerminal();
          break;
        case "TERM": onTerm(record); break;
        case "TBOUND": onTbound(); break;
        case "CLIENT": onClient(record, sinceSpawnMs); break;
        case "RESUMED": onResumed(record, sinceSpawnMs); break;
        default: break;
      }
      if (terminating) return;
    }
  });
  child.on("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
    closed = true;
    if (terminating) { onTerminatedClose?.(); return; }
    if (settledDone) return;
    if (!spawned) { finishSettled(nodeReceipt("not-created", "never-spawned")); return; }
    if (stdoutFailed || !child.stdout!.readableEnded) { finishSettled(nodeReceipt("unsettled", "stdout")); return; }
    const closeAtMs = counterMs();
    const classify = (): void => finishSettled(classifyWindowsConptyInteractiveExit({
      stdout: Buffer.concat(chunks), code, signal: closeSignal, nonce, spawnAtMs, closeAtMs, secrets,
      decision, grantSent, decisionMs, ready: accepted, detachSent, locatorSent, nodeRefusal,
      // Delivered means a clean readable EOF that Node itself consumed, at a frame boundary, with no terminal fault noted.
      ...(accepted ? { terminalDrained: socket?.readableEnded === true && decoder.pending === 0 && nodeRefusal === undefined } : {}),
    }));
    if (accepted && socket !== undefined && !terminalClosed && !socket.destroyed) {
      // The helper drained its queue into the pipe before FINAL; read what is still in it to the end before settling
      // (destroying the socket now would discard it). A caller that keeps the adapter paused is bounded.
      const bound = setTimeout(classify, WINDOWS_CONPTY_INTERACTIVE_WATCHDOG_CLOSE_MS);
      socket.once("close", () => { clearTimeout(bound); classify(); });
      return;
    }
    classify();
  });
  signal?.addEventListener("abort", onAbort, { once: true });
  write(launch.startupFrame);
  if (signal !== undefined && signal.aborted) onAbort();
  return Object.freeze({ ready, settled });
}
