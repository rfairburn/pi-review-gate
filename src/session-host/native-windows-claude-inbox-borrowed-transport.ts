/**
 * #911/#912 native Windows Claude inbox — INERT borrowed-daemon transport:
 * prove the borrowed pipe and make at most ONE bounded write, all inside ONE
 * trusted helper that holds the proof while it writes.
 *
 * ## What this module is
 *
 * The next step after the refusal-only admission check
 * (`native-windows-claude-inbox-borrowed.ts`) and the query-only running-image
 * prover (the inert class-44 image proof). Those two never write. This
 * module adds the missing transport edge, still with no product caller: one
 * caller-supplied, shape-validated System32 Windows PowerShell 5.1 helper
 * that, in ONE process and on handles it holds for its whole life,
 *
 * 1. opens the pinned PID query-only (`PROCESS_QUERY_INFORMATION |
 *    SYNCHRONIZE`), requires that exact live instance (PID and kernel creation
 *    FILETIME), holds every image ancestor and the pinned image without
 *    crossing a reparse point, and requires class 44
 *    (`ProcessImageFileMapping`) to return exact `STATUS_SUCCESS` for THAT
 *    held image handle — the shared audited binding fragments
 *    (`native-windows-image-binding-source.ts`), never a previous helper's
 *    record and never a path or metadata comparison alone;
 * 2. opens the announced LOCAL endpoint exactly once: `CreateFileW(endpoint,
 *    GENERIC_WRITE | FILE_READ_ATTRIBUTES, 0, NULL, OPEN_EXISTING,
 *    FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION)`
 *    (no `WaitNamedPipe`, no retry), requires a pipe, confirms the handle is
 *    non-inheritable, and reads the kernel server PID on THAT handle;
 * 3. guards (process instance, image fingerprint, class 44 again on the held
 *    image, server PID on the same pipe handle equal to the pinned and held
 *    process, the held process still live after those calls, helper budget)
 *    and only then reports `READY T=<its own monotonic clock>` to Node —
 *    without having received any credential or content;
 * 4. waits, bounded, for Node's private grant on its stdin: exactly one
 *    LF-terminated line followed by EOF, else it refuses before decoding
 *    (a grant cut short can never become a shorter message). Node rechecks the
 *    caller's authority at THIS edge (see below) and either grants or ends the
 *    helper. Before a grant the helper has no token and no content, so it
 *    cannot form, let alone write, either Claude frame;
 * 5. on a grant forms the landed fixed two-frame Claude inbox encoding (the
 *    exact lines of `WINDOWS_CLAUDE_INBOX_WRITE_SOURCE`, pinned by the tests)
 *    within the landed bounds, guards again immediately before the first
 *    byte (the zero-time liveness check repeated AFTER the final class-44 and
 *    same-handle peer checks), then checks the grant's expiry once more, and
 *    only then issues exactly ONE overlapped `WriteFile` of both frames on that
 *    same pipe handle. The expiry is absolute on the helper's own clock: its
 *    READY time plus a window Node measured after authorization, so a delayed
 *    grant read or a slow native proof call can never renew it. A pending
 *    write is bounded by that same expiry, then `CancelIoEx` for that
 *    `OVERLAPPED` and a bounded grace;
 * 6. writes one closed record (`SENT N=<bytes>`, `REFUSED <stage>`, or
 *    `UNKNOWN <why>`) and exits.
 *
 * ## The write-authorization edge (Node)
 *
 * Node validates the 13-field borrowed pin, the announced candidate, and the
 * content, fixes an absolute deadline, then spawns. Only when the helper's
 * nonce-bound `READY` echoes the pinned PID and creation does Node, in one
 * synchronous turn, call the caller's `authorize(pin)` with the frozen pin
 * (the caller rechecks its exact live row and run, conversation UUID,
 * workspace, slot, route generation/currency, and cancellation against it),
 * then check the caller's `AbortSignal` and the remaining deadline, and only
 * then write the single grant line. Anything but literal `true`, an aborted
 * signal, or too little time ends the exact helper with `not-sent-*`.
 *
 * ## Dispositions (closed)
 *
 * - `not_sent`: proven no write. Before the grant this holds by construction
 *   (the helper never had the bytes); after the grant only an exact in-time
 *   `REFUSED <stage>` record from a stage the helper reaches before its write
 *   counts as affirmative no-write proof.
 * - `sent_unconfirmed`: the one write completed with native success and
 *   exactly the full byte count Node computed. The inbox never replies, so this
 *   is not a delivery or acknowledgment.
 * - `unknown`: a grant was submitted and no affirmative proof either way
 *   exists — a native failure after `WriteFile`, a timeout, a stall, a missing
 *   or malformed record, or the Node watchdog. Some bytes may have reached the
 *   peer; there is no retry and no replay, and the transport object itself is
 *   single-use (`not-sent-consumed` afterwards, with nothing spawned).
 *
 * ## Watchdog and cleanup
 *
 * Node's absolute deadline is captured before the spawn and bounds startup,
 * proof, connect, grant, submission, and settlement even if PowerShell or the
 * kernel stalls: on expiry Node kills the EXACT owned helper (its
 * `ChildProcess` handle, never a numeric PID), destroying its stdin first so no
 * queued frame or grant can still flow, and waits a bounded time for it to
 * exit. If it does not, Node destroys the remaining private streams and drops
 * its event-loop reference to that child (without claiming it exited) and
 * settles. A caller may ask to be told the (already final) outcome the moment
 * Node abandons the helper — a proven `not_sent` before a grant, `unknown`
 * after one — so its own wait can end while this cleanup continues; the kill,
 * the cleanup bound, and the attempt's own settlement are unchanged.
 * Ending the helper releases every handle it held; the borrowed
 * daemon is never signalled, stopped, waited on (beyond a zero-timeout state
 * check), assigned to a job, or owned.
 *
 * ## Not done
 *
 * No process memory, token, or privilege access; no `DuplicateHandle`; no
 * signal; no generic pipe or process API (the only endpoint is the announced
 * LOCAL one, the only bytes the fixed auth/user frames). No credential,
 * message, endpoint, or raw diagnostic in argv, environment, or any result:
 * argv carries only the fixed bootstrap and a nonce-salted source SHA; the
 * endpoint, and after the grant the token and content, travel only on the
 * helper's private stdin; stderr is drained and discarded.
 *
 * ## Inert
 *
 * No product path imports this module; nothing here is wired into main,
 * instances, the launcher, the broker, or any runtime.
 *
 * ## Trust boundary (accepted, stated)
 *
 * The same-user boundary only, as for the other helpers.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import {
  WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS,
  parseWindowsClaudeInboxBorrowedEndpoint,
  parseWindowsClaudeInboxBorrowedPin,
  type WindowsClaudeInboxBorrowedPin,
} from "./native-windows-claude-inbox-borrowed";
import {
  WINDOWS_IMAGE_BINDING_PS_HELPERS,
  WINDOWS_IMAGE_BINDING_PS_HOLD,
  WINDOWS_IMAGE_BINDING_PS_INTEROP_EPILOGUE,
  WINDOWS_IMAGE_BINDING_PS_INTEROP_PROLOGUE,
  WINDOWS_IMAGE_BINDING_PS_PLATFORM,
  WINDOWS_IMAGE_BINDING_PS_STAGES,
  parseWindowsImageBindingPin,
  renderWindowsImageBindingTemplate,
  windowsImageBindingHoldValues,
} from "./native-windows-image-binding-source";

/* --------------------------------------------------------------- constants */

/** Exit-code base of the helper's reserved range ("PBT\0"). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_FAIL_BASE = 0x5042_5400;
/** Exit code paired with a REFUSED record (no write was invoked). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_REFUSED_EXIT = WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_FAIL_BASE + 1;
/** Exit code paired with an UNKNOWN record (the write was invoked). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT = WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_FAIL_BASE + 2;
/** Bootstrap refusals (no source ran): BASE + 50..59. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_FAIL_MIN = WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_FAIL_BASE + 50;
/** Default absolute deadline for one attempt (PowerShell cold start included). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_TIMEOUT_MS = 20_000;
/** After a kill, how long Node waits for the exact helper to exit before giving up. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_CLEANUP_MS = 2_000;
/** Largest granted write window: the landed inbox entry budget. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MAX_MS = 5_000;
/** Smallest write window Node will still grant. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MIN_MS = 100;
/** The helper's bounded wait for a cancelled write to settle (the landed grace). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_CANCEL_GRACE_MS = 1_000;
/**
 * Time Node reserves after the write window for the grace, the record, and the
 * helper's exit before its own deadline: a grant is never issued unless the
 * whole settlement fits inside the absolute deadline.
 */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS =
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_CANCEL_GRACE_MS + 1_500;
/** Startup frame magic, followed by 8 decimal digits and `\n`. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC = "PRG-WBT1 ";
/** Largest accepted helper stdout (a READY line and one final record). */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_MAX_STDOUT_BYTES = 512;

const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 48 * 1024;
const STARTUP_FRAME_MS = 10_000;
const MAX_COMMAND_LINE = 8_192;
const NONCE_PATTERN = /^[0-9a-f]{32}$/u;
/**
 * The largest legal grant line including its LF: `G`, a 7-digit expiry, the
 * UUID, base64 of a 4096-character token, base64 of 65536 content bytes, four
 * separators, and the LF. The helper reads it into a buffer ONE character
 * larger and requires exactly one LF-terminated line followed by EOF (Node
 * ends stdin with the grant), so a grant cut short at EOF — even on a valid
 * base64 boundary — is refused before anything is decoded.
 */
const GRANT_MAX_CHARS = 1 + 1 + 7 + 1 + 36 + 1 + 5464 + 1 + 87384 + 1;
const TOKEN_PATTERN = /^[A-Za-z0-9+/=_.~-]{8,4096}$/u;
/** A lone UTF-16 surrogate (a strict UTF-8 encoder refuses it). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * How Node spawns the helper: private anonymous pipes, hidden, NOT detached,
 * never through a shell.
 */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ------------------------------------------------------------------ stages */

/** Stages the helper reports with REFUSED; every one is before any `WriteFile`. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_STAGES = Object.freeze([
  ...WINDOWS_IMAGE_BINDING_PS_STAGES,
  "changed",
  "endpoint",
  "pipe-open",
  "pipe-kind",
  "pipe-inherit",
  "peer-pid",
  "peer-mismatch",
  "withheld",
  "grant",
  "content",
  "oversize",
  "event",
  "unexpected",
] as const);

type HelperStage = (typeof WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_STAGES)[number];

/**
 * The stages the helper can still reach after it read a grant (all before
 * `WriteFile`). Only these, in an exact in-time record, prove no write after a
 * submitted grant.
 */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_POST_GRANT_STAGES = Object.freeze([
  "grant",
  "content",
  "oversize",
  "event",
  "process-id",
  "process-created",
  "process-exited",
  "changed",
  "image-unbound",
  "image-query",
  "peer-pid",
  "peer-mismatch",
  "deadline",
  "unexpected",
] as const satisfies readonly HelperStage[]);

/** Reasons the helper reports with UNKNOWN; each follows the one `WriteFile`. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_UNKNOWN = Object.freeze([
  "io",
  "timeout",
  "unsettled",
  "unexpected",
] as const);

/* ----------------------------------------------------------------- results */

const NODE_NOT_SENT = ["consumed", "input", "unavailable", "cancelled", "authority", "deadline", "no-record"] as const;

/** Every `not_sent` code: Node-side refusals and every helper stage. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_NOT_SENT = Object.freeze(
  [...new Set([...NODE_NOT_SENT, ...WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_STAGES])].map((stage) => `not-sent-${stage}`),
) as readonly `not-sent-${(typeof NODE_NOT_SENT)[number] | HelperStage}`[];

/** Every `unknown` code: helper reasons, the watchdog, and a missing record. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN = Object.freeze([
  ...WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_UNKNOWN.map((why) => `unknown-${why}` as const),
  "unknown-no-record",
] as const);

/** The only success: the one write completed locally, unconfirmed by the peer. */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SENT = "sent-unconfirmed";

export type WindowsClaudeInboxBorrowedTransportCode =
  | (typeof WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_NOT_SENT)[number]
  | (typeof WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN)[number]
  | typeof WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SENT;

/**
 * One closed outcome. `granted` is true once the grant line was handed to the
 * helper's stdin (a write became possible). `bytesWritten` is `0` for
 * `not_sent`, the exact full length for `sent_unconfirmed`, and `null` when
 * unknown. No value from the pin, candidate, or content is ever included.
 */
export interface WindowsClaudeInboxBorrowedTransportResult {
  readonly code: WindowsClaudeInboxBorrowedTransportCode;
  readonly disposition: "not_sent" | "sent_unconfirmed" | "unknown";
  readonly granted: boolean;
  readonly bytesWritten: number | null;
}

function notSent(stage: (typeof NODE_NOT_SENT)[number] | HelperStage, granted: boolean): WindowsClaudeInboxBorrowedTransportResult {
  return Object.freeze({ code: `not-sent-${stage}` as const, disposition: "not_sent" as const, granted, bytesWritten: 0 });
}

function unknown(why: (typeof WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_UNKNOWN)[number] | "no-record"): WindowsClaudeInboxBorrowedTransportResult {
  return Object.freeze({ code: `unknown-${why}` as const, disposition: "unknown" as const, granted: true, bytesWritten: null });
}

function sent(bytes: number): WindowsClaudeInboxBorrowedTransportResult {
  return Object.freeze({
    code: WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SENT,
    disposition: "sent_unconfirmed" as const,
    granted: true,
    bytesWritten: bytes,
  });
}

/* ---------------------------------------------------------------- encoding */

/**
 * The landed fixed two-frame Claude inbox encoding, computed in Node only to
 * know the exact byte count a `SENT` record must report (the helper forms the
 * bytes itself from the same rules): the auth frame `{"type":"auth","token":
 * ...}` and the user frame with the content escaped like `JSON.stringify`
 * (backslash, quote, the 32 C0 controls with `\b \t \n \f \r` short forms and
 * lowercase `\u00xx` otherwise). `null` for any input outside the landed
 * grammar and bounds.
 */
export function encodeWindowsClaudeInboxBorrowedFrames(sessionId: unknown, token: unknown, content: unknown): Buffer | null {
  if (typeof sessionId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(sessionId)) return null;
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
  if (typeof content !== "string" || content.length === 0 || content.length > WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS.contentMaxBytes) return null;
  if (LONE_SURROGATE.test(content)) return null;
  const contentBytes = Buffer.byteLength(content, "utf8");
  if (contentBytes < 1 || contentBytes > WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS.contentMaxBytes) return null;
  let escaped = "";
  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index);
    if (code === 0x5c) escaped += "\\\\";
    else if (code === 0x22) escaped += '\\"';
    else if (code === 8) escaped += "\\b";
    else if (code === 9) escaped += "\\t";
    else if (code === 10) escaped += "\\n";
    else if (code === 12) escaped += "\\f";
    else if (code === 13) escaped += "\\r";
    else if (code < 0x20) escaped += `\\u${code.toString(16).padStart(4, "0")}`;
    else escaped += content[index];
  }
  const user = Buffer.from(`{"type":"user","session_id":"${sessionId}","message":{"role":"user","content":"${escaped}"}}\n`, "utf8");
  const auth = Buffer.from(`{"type":"auth","token":"${token}"}\n`, "utf8");
  if (user.length > WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS.frameMaxBytes || auth.length > WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS.frameMaxBytes) {
    return null;
  }
  return Buffer.concat([auth, user]);
}

/* ------------------------------------------------------------------ scripts */

/**
 * Fixed command-line bootstrap. Placeholders are decimal integers and the
 * source SHA-256. It keeps its stdin reader (`$BootIn`) so the source can read
 * the endpoint and grant lines that follow the frame. No byte is ever written
 * to stdout here.
 */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function WbBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$WbBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){WbBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){WbBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-WBT1 ([0-9]{8})\n$')
if(-not $BootM.Success){WbBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){WbBootFail 54}
if($BootLen -ne __SRC_LEN__){WbBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){WbBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){WbBootFail 51}
if($BootTask.Result -ne $BootLen){WbBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){WbBootFail 57}
try{$WbBlock=[ScriptBlock]::Create($BootText)}catch{WbBootFail 58}
}catch{WbBootFail 59}
if($null -eq $WbBlock){WbBootFail 59}
$BootText=$null;$BootSrc=$null
. $WbBlock
`;

/**
 * The landed fixed two-frame encoding, verbatim from
 * `WINDOWS_CLAUDE_INBOX_WRITE_SOURCE` (every line below except the function
 * header and the final handoff is a line of that source; the tests pin it).
 */
const ENCODE_FUNCTION = String.raw`
function WbEncode([string]$qSid,[string]$qTok,[object]$qText,[ref]$qOut){
if($qText -isnot [string]){return 'not-sent-content'}
if($qText.Length -eq 0){return 'not-sent-content'}
if($qText.Length -gt 65536){return 'not-sent-oversize'}
$qUtf8=[Text.UTF8Encoding]::new($false,$true)
$qN=-1
try{$qN=$qUtf8.GetByteCount([string]$qText)}catch{return 'not-sent-content'}
if($qN -lt 1){return 'not-sent-content'}
if($qN -gt 65536){return 'not-sent-oversize'}
$qEsc=([string]$qText).Replace('\','\\').Replace('"','\"')
for($qI=0;$qI -lt 32;$qI++){
if($qI -eq 8){$qR='\b'}elseif($qI -eq 9){$qR='\t'}elseif($qI -eq 10){$qR='\n'}elseif($qI -eq 12){$qR='\f'}elseif($qI -eq 13){$qR='\r'}else{$qR='\u'+$qI.ToString('x4')}
$qEsc=$qEsc.Replace([string][char]$qI,$qR)}
$qUser='{"type":"user","session_id":"'+$qSid+'","message":{"role":"user","content":"'+$qEsc+'"}}'+[string][char]10
$qUserN=$qUtf8.GetByteCount($qUser)
if($qUserN -gt 131072){return 'not-sent-oversize'}
$qAuth='{"type":"auth","token":"'+$qTok+'"}'+[string][char]10
$qAuthN=$qUtf8.GetByteCount($qAuth)
if($qAuthN -gt 131072){return 'not-sent-oversize'}
$qLen=$qAuthN+$qUserN
$qBuf=[byte[]]::new($qLen)
if($qUtf8.GetBytes($qAuth,0,$qAuth.Length,$qBuf,0) -ne $qAuthN){return 'not-sent-unexpected'}
if($qUtf8.GetBytes($qUser,0,$qUser.Length,$qBuf,$qAuthN) -ne $qUserN){return 'not-sent-unexpected'}
$qOut.Value=$qBuf;$qTok=$null;$qAuth=$null;$qUser=$null;$qEsc=$null
return 'ok'}
`.trim();

/**
 * The helper body; travels only as the startup frame. PowerShell 5.1 syntax
 * only; stdout carries only the READY line and the one final record. The
 * composition is: own preamble, the shared binding helpers, own guard and
 * encode functions, the shared platform guard and interop table (plus only the
 * pipe/event/write entry points this transport needs), the shared hold-and-
 * query sequence, then the pipe, grant, and one-write tail.
 */
export const WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SOURCE_TEMPLATE = [
  String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$Z=[IntPtr]::Zero;$K=$null;$N=$null;$Trapped=$false
$Owned=[Collections.Generic.List[IntPtr]]::new()
$Clock=[Diagnostics.Stopwatch]::StartNew();$Budget=__BUDGET_MS__
$ImOut=[Console]::OpenStandardOutput()
$WbIn=$BootIn;$ExpSid='__SID__';$Started=$false;$Cxl=$false;$Pipe=$Z;$Ov=$Z;$Evt=$Z;$Mem=$Z
function WbOut([string]$line){$b=[Text.Encoding]::ASCII.GetBytes('PRG-WBT1 '+$Nonce+' '+$line+[char]10);$ImOut.Write($b,0,$b.Length);$ImOut.Flush()}
function ImEmit([string]$line,[int]$code){try{WbOut $line}catch{};exit $code}
function ImRelease{$ok=$true;foreach($h in @($Owned.ToArray())){try{if(-not $K::CloseHandle($h)){$ok=$false}}catch{$ok=$false}};$Owned.Clear();$ok}
function WbUnknown([string]$why){ImEmit ('UNKNOWN '+$why) ($FailBase+2)}
function ImRefuse([string]$stage){if($Started){WbUnknown 'unexpected'};[void](ImRelease);ImEmit ('REFUSED '+$stage) ($FailBase+1)}
trap{if($Trapped){if($Started){WbUnknown 'unexpected'};ImEmit 'REFUSED unexpected' ($FailBase+1)};$script:Trapped=$true;if($Started){if(-not $Cxl){$script:Cxl=$true;try{[void]$K::CancelIoEx($Pipe,$Ov)}catch{}};WbUnknown 'unexpected'};ImRefuse 'unexpected'}
function ImDeadline{if($Clock.ElapsedMilliseconds -ge $Budget){ImRefuse 'deadline'}}
function WbRead([string]$eof){$left=[long]$Budget-$Clock.ElapsedMilliseconds;if($left -le 0){ImRefuse 'deadline'};$t=$WbIn.ReadLineAsync();if(-not $t.Wait([int]$left)){ImRefuse 'deadline'};$l=$t.Result;if($null -eq $l){ImRefuse $eof};$l}
function WbReadGrant([string]$eof){
$left=[long]$Budget-$Clock.ElapsedMilliseconds;if($left -le 0){ImRefuse 'deadline'}
$buf=[char[]]::new(__GRANT_BUF__)
$t=$WbIn.ReadBlockAsync($buf,0,$buf.Length)
if(-not $t.Wait([int]$left)){ImRefuse 'deadline'}
$n=$t.Result;if($n -eq 0){ImRefuse $eof}
if($n -ge $buf.Length -or $buf[$n-1] -ne [char]10){[Array]::Clear($buf,0,$buf.Length);ImRefuse 'grant'}
$line=[string]::new($buf,0,($n-1));[Array]::Clear($buf,0,$n)
return $line}
`.trim(),
  WINDOWS_IMAGE_BINDING_PS_HELPERS,
  String.raw`
function WbGuard{
if($K::GetProcessId($Hp) -ne $Pid0){return 'process-id'}
if((ImCreated $Hp) -cne $ExpCreated){return 'process-created'}
if(-not (ImLive $Hp)){return 'process-exited'}
if(-not (ImPinned (ImFile $Hf))){return 'changed'}
$s=$N::NtQueryInformationProcess($Hp,__CLASS__,[IntPtr[]]@($Hf),8,$Z)
if($s -ne 0){if($s -eq -1073741823){return 'image-unbound'};return 'image-query'}
$sv=[int[]]::new(1)
if(-not $K::GetNamedPipeServerProcessId($Pipe,$sv)){return 'peer-pid'}
if($sv[0] -ne $Pid0 -or $sv[0] -ne $K::GetProcessId($Hp)){return 'peer-mismatch'}
if(-not (ImLive $Hp)){return 'process-exited'}
if($Clock.ElapsedMilliseconds -ge $Budget){return 'deadline'}
return 'ok'}
function WbPoll([int[]]$d){$d[0]=-1;if([long][Runtime.InteropServices.Marshal]::ReadIntPtr($Ov,0) -eq 259){return 'pending'};$r=$K::GetOverlappedResult($Pipe,$Ov,$d,$false);$e=[Runtime.InteropServices.Marshal]::GetLastWin32Error();if($r){return 'done'};if($e -eq 996){return 'pending'};return 'failed'}
`.trim(),
  ENCODE_FUNCTION,
  WINDOWS_IMAGE_BINDING_PS_PLATFORM,
  "try{",
  WINDOWS_IMAGE_BINDING_PS_INTEROP_PROLOGUE,
  String.raw`
$TA=[int[]]
ImDef $TK 'kernel32.dll' 'GetHandleInformation' $TF @($TI,$TA)
ImDef $TK 'kernel32.dll' 'GetNamedPipeServerProcessId' $TF @($TI,$TA)
ImDef $TK 'kernel32.dll' 'CreateEventW' $TI @($TI,$TF,$TF,$TI)
ImDef $TK 'kernel32.dll' 'WriteFile' $TF @($TI,$TI,$TN,$TI,$TI)
ImDef $TK 'kernel32.dll' 'GetOverlappedResult' $TF @($TI,$TI,$TA,$TF)
ImDef $TK 'kernel32.dll' 'CancelIoEx' $TF @($TI,$TI)
`.trim(),
  WINDOWS_IMAGE_BINDING_PS_INTEROP_EPILOGUE,
  "}catch{ImRefuse 'interop-define'}",
  WINDOWS_IMAGE_BINDING_PS_HOLD,
  String.raw`
if((ImCreated $Hp) -cne $ExpCreated -or -not (ImLive $Hp) -or -not (ImPinned (ImFile $Hf))){ImRefuse 'changed'}
$EpLine=WbRead 'endpoint'
$EpM=[regex]::Match($EpLine,'^E ([A-Za-z0-9+/]{4,600}={0,2})\z')
if(-not $EpM.Success){ImRefuse 'endpoint'}
$Ep=$null;try{$Ep=ImS $EpM.Groups[1].Value}catch{ImRefuse 'endpoint'}
if($Ep -cnotmatch '^\\\\\.\\pipe\\LOCAL\\[A-Za-z0-9._-]{1,200}\z'){ImRefuse 'endpoint'}
if($Ep.EndsWith('.',[StringComparison]::Ordinal)){ImRefuse 'endpoint'}
ImDeadline
$Pipe=$K::CreateFileW((ImW $Ep),0x40000080,0,$Z,3,0x40110000,$Z)
if($Pipe.ToInt64() -eq -1 -or $Pipe -eq $Z){$Pipe=$Z;ImRefuse 'pipe-open'};$Owned.Add($Pipe)
if($K::GetFileType($Pipe) -ne 3){ImRefuse 'pipe-kind'}
$Inf=[int[]]::new(1);$Inf[0]=1
if(-not ($K::GetHandleInformation($Pipe,$Inf) -and ($Inf[0] -band 1) -eq 0)){ImRefuse 'pipe-inherit'}
$G=WbGuard;if($G -cne 'ok'){ImRefuse $G}
$ReadyAt=$Clock.ElapsedMilliseconds
WbOut ('READY P='+$Pid0+' C='+$ExpCreated+' T='+$ReadyAt)
$GrLine=WbReadGrant 'withheld'
$GrM=[regex]::Match($GrLine,'^G ([1-9][0-9]{0,6}) ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) ([A-Za-z0-9+/=]{12,5464}) ([A-Za-z0-9+/=]{4,87384})\z')
$GrLine=$null
if(-not $GrM.Success){ImRefuse 'grant'}
$WriteEnd=[long]$GrM.Groups[1].Value
$WriteSpan=$WriteEnd-$ReadyAt
if($WriteSpan -lt __WRITE_MIN__ -or $WriteSpan -gt __WRITE_MAX__){ImRefuse 'grant'}
if($Clock.ElapsedMilliseconds -ge $WriteEnd){ImRefuse 'deadline'}
if($GrM.Groups[2].Value -cne $ExpSid){ImRefuse 'grant'}
$qTok=$null;$qText=$null
try{$qTok=[Text.Encoding]::ASCII.GetString([Convert]::FromBase64String($GrM.Groups[3].Value));$qText=[Text.UTF8Encoding]::new($false,$true).GetString([Convert]::FromBase64String($GrM.Groups[4].Value))}catch{ImRefuse 'grant'}
$GrM=$null
if($qTok -cnotmatch '^[A-Za-z0-9+/=_.~-]{8,4096}\z'){ImRefuse 'grant'}
$qBuf=$null
$E=WbEncode $ExpSid $qTok $qText ([ref]$qBuf)
$qTok=$null;$qText=$null
if($E -cne 'ok'){ImRefuse ($E.Substring(9))}
$qLen=$qBuf.Length
$Evt=$K::CreateEventW($Z,$true,$false,$Z)
if($Evt -eq $Z){ImRefuse 'event'};$Owned.Add($Evt)
$OvN=3*[IntPtr]::Size+8
$Ov=[Runtime.InteropServices.Marshal]::AllocHGlobal($OvN)
[Runtime.InteropServices.Marshal]::Copy([byte[]]::new($OvN),0,$Ov,$OvN)
[Runtime.InteropServices.Marshal]::WriteIntPtr($Ov,2*[IntPtr]::Size+8,$Evt)
$Mem=[Runtime.InteropServices.Marshal]::AllocHGlobal($qLen)
[Runtime.InteropServices.Marshal]::Copy($qBuf,0,$Mem,$qLen)
[Array]::Clear($qBuf,0,$qLen);$qBuf=$null
if($Clock.ElapsedMilliseconds -ge $WriteEnd){ImRefuse 'deadline'}
$G=WbGuard;if($G -cne 'ok'){ImRefuse $G}
if($Clock.ElapsedMilliseconds -ge $WriteEnd){ImRefuse 'deadline'}
$Started=$true
$Ok=$K::WriteFile($Pipe,$Mem,$qLen,$Z,$Ov);$Err=[Runtime.InteropServices.Marshal]::GetLastWin32Error()
if(-not $Ok -and $Err -ne 997){WbUnknown 'io'}
$Done=[int[]]::new(1);$Why='ok'
$P=WbPoll $Done
while($P -ceq 'pending'){$Left=$WriteEnd-$Clock.ElapsedMilliseconds;if($Left -le 0){$Why='timeout';break};[void]$K::WaitForSingleObject($Evt,[int][Math]::Min(25,$Left));$P=WbPoll $Done}
if($Why -cne 'ok'){
$Cxl=$true;try{[void]$K::CancelIoEx($Pipe,$Ov)}catch{}
$Grace=[Diagnostics.Stopwatch]::StartNew()
$P=WbPoll $Done
while($P -ceq 'pending'){$Left=__GRACE_MS__-$Grace.ElapsedMilliseconds;if($Left -le 0){break};[void]$K::WaitForSingleObject($Evt,[int][Math]::Min(25,$Left));$P=WbPoll $Done}
if($P -ceq 'pending'){WbUnknown 'unsettled'}
WbUnknown 'timeout'}
if($P -cne 'done' -or $Done[0] -ne $qLen){WbUnknown 'io'}
try{[Runtime.InteropServices.Marshal]::Copy([byte[]]::new($qLen),0,$Mem,$qLen)}catch{}
[void](ImRelease)
ImEmit ('SENT N='+$qLen) 0
`.trim(),
].join("\n");

/* -------------------------------------------------------------- rendering */

/** One validated helper launch: what Node spawns and the frames it writes. */
export interface WindowsClaudeInboxBorrowedTransportLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly source: string;
  readonly sourceSha256: string;
  /** The SHA-pinned startup frame; carries no endpoint, credential, or content. */
  readonly startupFrame: Buffer;
  readonly commandLineLength: number;
}

export interface WindowsClaudeInboxBorrowedTransportLaunchInput {
  readonly powershellPath: string;
  readonly pin: unknown;
  readonly budgetMs: number;
  readonly nonce: string;
}

/** The binding pin derived from a validated 13-field borrowed pin. */
function bindingPinOf(pin: WindowsClaudeInboxBorrowedPin): Record<string, string> {
  return {
    pid: pin.Pid,
    createdTicks: pin.CreatedTicks,
    imagePath: pin.ImageFile,
    imageDev: pin.ImageDev,
    imageIno: pin.ImageIno,
    imageSize: pin.ImageSize,
    imageMtimeNs: pin.ImageMtimeNs,
    imageCtimeNs: pin.ImageCtimeNs,
    imageBirthTicks: pin.ImageBirthTicks,
  };
}

/**
 * Validate one borrowed pin with both the borrowed grammar and the stricter
 * shared binding grammar; `null` refuses.
 */
function validatePin(value: unknown): WindowsClaudeInboxBorrowedPin | null {
  const parsed = parseWindowsClaudeInboxBorrowedPin(value);
  if (!parsed.ok) return null;
  return parseWindowsImageBindingPin(bindingPinOf(parsed.pin)) === null ? null : parsed.pin;
}

/**
 * Validate one pin independently and render the helper. Throws (rendering
 * nothing) for an inadmissible pin, budget, nonce, or PowerShell path. The
 * rendered source names the pinned process, image, and conversation UUID; it
 * never carries the endpoint, a credential, or content.
 */
export function buildWindowsClaudeInboxBorrowedTransportLaunch(
  input: WindowsClaudeInboxBorrowedTransportLaunchInput,
): WindowsClaudeInboxBorrowedTransportLaunch {
  const powershellPath = validatePowerShellPath(input.powershellPath);
  const { budgetMs, nonce } = input;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("nonce must be 32 lowercase hex");
  const pin = validatePin(input.pin);
  if (pin === null) throw new Error("pin malformed");
  const binding = parseWindowsImageBindingPin(bindingPinOf(pin));
  if (binding === null) throw new Error("pin malformed");
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0 || budgetMs > 600_000) throw new Error("budget out of range");
  const source = renderWindowsImageBindingTemplate(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_FAIL_BASE),
    BUDGET_MS: String(budgetMs),
    SID: pin.SessionId,
    WRITE_MIN: String(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MIN_MS),
    WRITE_MAX: String(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MAX_MS),
    GRACE_MS: String(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_CANCEL_GRACE_MS),
    GRANT_BUF: String(GRANT_MAX_CHARS + 1),
    ...windowsImageBindingHoldValues(binding.expect),
  });
  if (!/^[\t\n\r -~]+$/u.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const startupFrame = Buffer.concat([Buffer.from(header, "ascii"), Buffer.from(source, "ascii")]);
  const bootstrap = renderWindowsImageBindingTemplate(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_FAIL_BASE),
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

/** The endpoint line Node writes right after the startup frame (base64 UTF-16LE). */
function endpointLine(endpoint: string): Buffer {
  return Buffer.from(`E ${Buffer.from(endpoint, "utf16le").toString("base64")}\n`, "ascii");
}

/**
 * The single grant line: the absolute write expiry on the HELPER's monotonic
 * clock (its READY time plus the window, so a delayed read can never renew it),
 * the UUID, the base64 token, and the base64 UTF-8 content.
 */
function grantLine(expiresAt: number, sessionId: string, token: string, content: string): Buffer {
  return Buffer.from(
    `G ${expiresAt} ${sessionId} ${Buffer.from(token, "ascii").toString("base64")} ${Buffer.from(content, "utf8").toString("base64")}\n`,
    "ascii",
  );
}

/* ------------------------------------------------------------ classification */

const RECORD = /^PRG-WBT1 ([0-9a-f]{32}) ([^\n]*)$/u;
const READY = /^READY P=([1-9][0-9]{0,9}) C=([1-9][0-9]{0,18}) T=(0|[1-9][0-9]{0,6})$/u;
const SENT = /^SENT N=([1-9][0-9]{0,6})$/u;
const REFUSED = /^REFUSED ([a-z-]{1,32})$/u;
const UNKNOWN = /^UNKNOWN ([a-z-]{1,32})$/u;

/** Facts Node observed about one finished helper process. */
export interface WindowsClaudeInboxBorrowedTransportExit {
  readonly stdout: Buffer;
  readonly code: number | null;
  readonly signal: string | null;
  readonly nonce: string;
  readonly pid: string;
  readonly createdTicks: string;
  /** Whether Node handed the grant line to the helper. */
  readonly granted: boolean;
  /** The exact byte count a SENT record must report. */
  readonly expectedBytes: number;
}

/** The record bodies of a complete stdout, or `null` for anything malformed or foreign. */
function recordBodies(stdout: Buffer, nonce: string): string[] | null {
  if (!Buffer.isBuffer(stdout) || stdout.length === 0) return null;
  if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) return null;
  const text = stdout.toString("ascii");
  if (!text.endsWith("\n")) return null;
  const bodies: string[] = [];
  for (const line of text.slice(0, -1).split("\n")) {
    const record = RECORD.exec(line);
    if (record === null || record[1] !== nonce) return null;
    bodies.push(record[2]!);
  }
  return bodies;
}

/** The helper-clock READY time of an exact READY for this pin, else `null`. */
function readyAt(body: string | undefined, pid: string, createdTicks: string): number | null {
  const ready = body === undefined ? null : READY.exec(body);
  return ready !== null && ready[1] === pid && ready[2] === createdTicks ? Number(ready[3]) : null;
}

function isReady(body: string | undefined, pid: string, createdTicks: string): boolean {
  return readyAt(body, pid, createdTicks) !== null;
}

function helperStage(body: string, allowed: readonly string[]): HelperStage | undefined {
  const refusal = REFUSED.exec(body);
  if (refusal === null) return undefined;
  return allowed.find((stage) => stage === refusal[1]) as HelperStage | undefined;
}

/**
 * Map one closed in-time helper process into an outcome. Never throws.
 *
 * Before a grant every outcome is `not_sent` (the helper never received the
 * bytes): the exact stage when the record is exact, else `not-sent-no-record`.
 * After a grant only the exact `READY` + `SENT N=<expected>` with exit 0 is
 * `sent-unconfirmed`; only the exact `READY` + `REFUSED <post-grant stage>`
 * with the refusal exit is `not_sent`; the exact `READY` + `UNKNOWN <why>`
 * with the unknown exit is that unknown; anything else is
 * `unknown-no-record`.
 */
export function classifyWindowsClaudeInboxBorrowedTransportExit(
  exit: WindowsClaudeInboxBorrowedTransportExit,
): WindowsClaudeInboxBorrowedTransportResult {
  let granted = true;
  try {
    granted = exit.granted !== false;
    const { stdout, code, signal, nonce, pid, createdTicks, expectedBytes } = exit;
    const bodies = signal === null ? recordBodies(stdout, nonce) : null;
    if (!granted) {
      if (bodies === null || code !== WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_REFUSED_EXIT) return notSent("no-record", false);
      const final = bodies.length === 1 ? bodies[0]! : bodies.length === 2 && isReady(bodies[0], pid, createdTicks) ? bodies[1]! : undefined;
      const stage = final === undefined ? undefined : helperStage(final, WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_STAGES);
      return notSent(stage ?? "no-record", false);
    }
    if (bodies === null || bodies.length !== 2 || !isReady(bodies[0], pid, createdTicks)) return unknown("no-record");
    const final = bodies[1]!;
    const wrote = SENT.exec(final);
    if (wrote !== null) {
      return code === 0 && Number.isSafeInteger(expectedBytes) && expectedBytes > 0 && Number(wrote[1]) === expectedBytes
        ? sent(expectedBytes)
        : unknown("no-record");
    }
    const stage = helperStage(final, WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_POST_GRANT_STAGES);
    if (stage !== undefined) {
      return code === WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_REFUSED_EXIT ? notSent(stage, true) : unknown("no-record");
    }
    const why = UNKNOWN.exec(final);
    const reason = why === null ? undefined : WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_UNKNOWN.find((name) => name === why[1]);
    return reason !== undefined && code === WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT ? unknown(reason) : unknown("no-record");
  } catch {
    return granted ? unknown("no-record") : notSent("no-record", false);
  }
}

/* --------------------------------------------------------------- transport */

/** Spawn seam: the one direct spawn of the trusted PowerShell executable. */
export type WindowsClaudeInboxBorrowedTransportSpawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface WindowsClaudeInboxBorrowedTransportOptions {
  /** Trusted absolute System32 Windows PowerShell 5.1 path from the caller's resolver. */
  readonly powershellPath: string;
  /** The helper's exact allowlisted spawn environment (read per attempt). */
  readonly helperEnvironment: () => Readonly<Record<string, string>> | undefined;
  readonly spawn?: WindowsClaudeInboxBorrowedTransportSpawn;
  readonly nonce?: () => string;
  /** Absolute deadline for the whole attempt, captured before the spawn. */
  readonly timeoutMs?: number;
  /**
   * Optional absolute caller cutoff on the same monotonic clock as `now`. When
   * set, the attempt deadline is the earlier of it and the post-preparation
   * `now() + timeoutMs`, so slow preparation can never extend the grant window;
   * a cutoff already reached refuses `not-sent-deadline` before anything spawns.
   */
  readonly expiresAt?: number;
  /**
   * Optional notification that the caller's signal aborted AFTER a grant was
   * submitted, so the caller's own wait may end. It never kills the helper,
   * clears the watchdog, or settles this attempt: the exact owned helper still
   * settles normally, and its record (or the watchdog) decides the result.
   */
  readonly onPostGrantAbort?: () => void;
  /**
   * Optional notification, at most once, of the attempt's FINAL outcome at the
   * instant Node abandons the exact owned helper (the watchdog, cancellation
   * before a grant, a withheld authorization, too little time at the edge, or
   * malformed output). The outcome is fixed then: before a grant it is a proven
   * `not_sent` (stdin is destroyed before the kill, so no grant can still
   * flow); after a grant it is `unknown`. It lets the caller's own wait end
   * while the kill and the bounded cleanup continue; it never changes them,
   * and `sendOnce` still settles only afterwards, with the same result.
   */
  readonly onAbandon?: (result: WindowsClaudeInboxBorrowedTransportResult) => void;
  readonly cleanupMs?: number;
  /** Largest write window to grant (at most the landed 5000 ms). */
  readonly writeWindowMs?: number;
  /** Monotonic clock in milliseconds (production: `performance.now`). */
  readonly now?: () => number;
  /**
   * Disable-only test override for the real launcher: any value other than
   * `win32` refuses `not-sent-unavailable` before anything is spawned; only an
   * injected `spawn` bypasses the host check.
   */
  readonly platform?: string;
}

/**
 * One attempt. `authorize` is called synchronously at the write-authorization
 * edge with the frozen validated pin and must return literal `true` only when
 * the caller's exact live row/run, UUID, workspace, slot, route generation,
 * and admission still match it. Its second argument, `canAuthorize`, rechecks
 * against the transport's own effective deadline (and its cancellation and
 * abandonment state) whether a grant could still follow: call it after any
 * host check and before consulting host authorization. `signal` is the
 * caller's cancellation.
 */
export interface WindowsClaudeInboxBorrowedSendRequest {
  readonly pin: unknown;
  readonly candidate: unknown;
  readonly content: unknown;
  readonly authorize: (pin: WindowsClaudeInboxBorrowedPin, canAuthorize: () => boolean) => unknown;
  readonly signal: AbortSignal;
}

/** The single-use transport seam. Every failure is a closed result; nothing throws. */
export interface WindowsClaudeInboxBorrowedTransport {
  readonly sendOnce: (request: WindowsClaudeInboxBorrowedSendRequest) => Promise<WindowsClaudeInboxBorrowedTransportResult>;
}

const productionSpawn: WindowsClaudeInboxBorrowedTransportSpawn = (file, args, options) => nodeSpawn(file, [...args], options);

interface Admitted {
  readonly pin: WindowsClaudeInboxBorrowedPin;
  readonly endpoint: string;
  readonly token: string;
  readonly content: string;
  readonly expectedBytes: number;
  readonly authorize: WindowsClaudeInboxBorrowedSendRequest["authorize"];
  readonly signal: AbortSignal;
}

function ownData(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) throw new Error("not own data");
  return descriptor.value;
}

/** Validate one request completely, with no coercion; `null` refuses `not-sent-input`. */
function admit(request: unknown): Admitted | null {
  try {
    if (typeof request !== "object" || request === null || Array.isArray(request)) return null;
    const pin = validatePin(ownData(request, "pin"));
    const candidate = ownData(request, "candidate");
    const content = ownData(request, "content");
    const authorize = ownData(request, "authorize");
    const signal = ownData(request, "signal");
    if (pin === null || typeof authorize !== "function" || !(signal instanceof AbortSignal)) return null;
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
    if (Reflect.ownKeys(candidate).length !== WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS.candidateKeyCount) return null;
    const sessionId = ownData(candidate, "SessionId");
    const endpoint = parseWindowsClaudeInboxBorrowedEndpoint(ownData(candidate, "Endpoint"));
    const token = ownData(candidate, "Token");
    if (sessionId !== pin.SessionId || !endpoint.ok || typeof token !== "string" || typeof content !== "string") return null;
    const frames = encodeWindowsClaudeInboxBorrowedFrames(pin.SessionId, token, content);
    if (frames === null || frames.length > WINDOWS_CLAUDE_INBOX_BORROWED_LIMITS.totalMaxBytes) return null;
    const expectedBytes = frames.length;
    frames.fill(0);
    return Object.freeze({
      pin,
      endpoint: endpoint.endpoint,
      token,
      content,
      expectedBytes,
      authorize: authorize as WindowsClaudeInboxBorrowedSendRequest["authorize"],
      signal,
    });
  } catch {
    return null;
  }
}

/**
 * Create one single-use transport. Nothing is spawned until `sendOnce`; a
 * second `sendOnce` returns `not-sent-consumed` without spawning, so the
 * transport can never retry or replay. Throws only for an invalid PowerShell
 * path or bounds.
 */
export function createWindowsClaudeInboxBorrowedTransport(
  options: WindowsClaudeInboxBorrowedTransportOptions,
): WindowsClaudeInboxBorrowedTransport {
  const powershellPath = validatePowerShellPath(options.powershellPath);
  const timeoutMs = options.timeoutMs ?? WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_TIMEOUT_MS;
  const expiresAt = options.expiresAt;
  const onPostGrantAbort = options.onPostGrantAbort;
  if (onPostGrantAbort !== undefined && typeof onPostGrantAbort !== "function") throw new Error("onPostGrantAbort must be a function");
  const onAbandon = options.onAbandon;
  if (onAbandon !== undefined && typeof onAbandon !== "function") throw new Error("onAbandon must be a function");
  if (expiresAt !== undefined && (typeof expiresAt !== "number" || !Number.isFinite(expiresAt))) throw new Error("expiresAt out of range");
  const cleanupMs = options.cleanupMs ?? WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_CLEANUP_MS;
  const writeWindowMs = options.writeWindowMs ?? WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MAX_MS;
  const readNow = options.now ?? (() => performance.now());
  const now = (): number => {
    try {
      return readNow();
    } catch {
      return Number.NaN;
    }
  };
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) throw new Error("timeoutMs out of range");
  if (!Number.isSafeInteger(cleanupMs) || cleanupMs <= 0 || cleanupMs > 60_000) throw new Error("cleanupMs out of range");
  if (
    !Number.isSafeInteger(writeWindowMs)
    || writeWindowMs < WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MIN_MS
    || writeWindowMs > WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MAX_MS
  ) {
    throw new Error("writeWindowMs out of range");
  }
  const injectedSpawn = options.spawn;
  const spawnHelper = injectedSpawn ?? productionSpawn;
  const native = typeof injectedSpawn === "function"
    || (process.platform === "win32" && (options.platform ?? "win32") === "win32");
  const makeNonce = options.nonce ?? (() => randomBytes(16).toString("hex"));
  let consumed = false;
  return Object.freeze({
    sendOnce: (request: WindowsClaudeInboxBorrowedSendRequest): Promise<WindowsClaudeInboxBorrowedTransportResult> => {
      if (consumed) return Promise.resolve(notSent("consumed", false));
      consumed = true;
      try {
        return attemptOnce({
          powershellPath,
          helperEnvironment: options.helperEnvironment,
          spawnHelper,
          native,
          makeNonce,
          now,
          timeoutMs,
          expiresAt,
          onPostGrantAbort,
          onAbandon,
          cleanupMs,
          writeWindowMs,
        }, request);
      } catch {
        return Promise.resolve(notSent("unavailable", false));
      }
    },
  });
}

interface AttemptConfig {
  readonly powershellPath: string;
  readonly helperEnvironment: () => Readonly<Record<string, string>> | undefined;
  readonly spawnHelper: WindowsClaudeInboxBorrowedTransportSpawn;
  readonly native: boolean;
  readonly makeNonce: () => string;
  readonly now: () => number;
  readonly timeoutMs: number;
  readonly expiresAt: number | undefined;
  readonly onPostGrantAbort: (() => void) | undefined;
  readonly onAbandon: ((result: WindowsClaudeInboxBorrowedTransportResult) => void) | undefined;
  readonly cleanupMs: number;
  readonly writeWindowMs: number;
}

function attemptOnce(config: AttemptConfig, request: unknown): Promise<WindowsClaudeInboxBorrowedTransportResult> {
  const admitted = admit(request);
  if (admitted === null) return Promise.resolve(notSent("input", false));
  if (!config.native) return Promise.resolve(notSent("unavailable", false));
  if (admitted.signal.aborted) return Promise.resolve(notSent("cancelled", false));
  const { now, cleanupMs } = config;
  let launch: WindowsClaudeInboxBorrowedTransportLaunch;
  let env: Readonly<Record<string, string>>;
  let nonce: string;
  let deadlineAt: number;
  try {
    nonce = config.makeNonce();
    launch = buildWindowsClaudeInboxBorrowedTransportLaunch({
      powershellPath: config.powershellPath,
      pin: admitted.pin,
      budgetMs: config.timeoutMs,
      nonce,
    });
    const helperEnv = config.helperEnvironment();
    if (helperEnv === undefined || helperEnv === null || typeof helperEnv !== "object") return Promise.resolve(notSent("unavailable", false));
    env = helperEnv;
    // The absolute deadline, fixed before the spawn. Timers only terminate;
    // the grant and acceptance recheck this clock.
    const spawnAt = now();
    deadlineAt = Math.min(spawnAt + config.timeoutMs, config.expiresAt ?? Number.POSITIVE_INFINITY);
    if (!Number.isFinite(deadlineAt)) return Promise.resolve(notSent("unavailable", false));
    if (spawnAt >= deadlineAt) return Promise.resolve(notSent("deadline", false));
  } catch {
    return Promise.resolve(notSent("unavailable", false));
  }

  return new Promise((resolve) => {
    let settled = false;
    let granted = false;
    let readySeen = false;
    let result: WindowsClaudeInboxBorrowedTransportResult = notSent("no-record", false);
    let exited = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let cleanupTimer: NodeJS.Timeout | undefined;
    /** Node abandoned the exact helper; `result` is final from that instant. */
    let abandoned = false;
    let child: ChildProcess;
    const onAbort = (): void => {
      if (settled || abandoned) return;
      if (!granted) {
        abandon(notSent("cancelled", false));
        return;
      }
      try { config.onPostGrantAbort?.(); } catch { /* the helper's settlement is unchanged */ }
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
      try { admitted.signal.removeEventListener("abort", onAbort); } catch { /* nothing more to release */ }
      resolve(result);
    };
    // After the cleanup grace without an exit: drop every private stream and
    // the event-loop reference to the exact child, without claiming it exited.
    const release = (): void => {
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        try { stream?.destroy(); } catch { /* already gone */ }
      }
      try { child.unref(); } catch { /* nothing more can be done */ }
      finish();
    };
    // Kill only the exact owned helper, then wait a bounded time for its exit.
    // Its stdin is destroyed first, so no queued frame or grant can still flow.
    // Abandonment is latched, with its final result, BEFORE any side effect:
    // anything re-entered from the stdin teardown, the kill, or the observer
    // (an abort, the watchdog, more output) can neither reclassify the result,
    // kill again, notify again, nor reach the grant edge.
    const abandon = (outcome: WindowsClaudeInboxBorrowedTransportResult): void => {
      if (settled || abandoned) return;
      abandoned = true;
      result = outcome;
      const final = result;
      try { child.stdin?.destroy(); } catch { /* the kill below still applies */ }
      try { child.kill(); } catch { /* the exit wait below still bounds this */ }
      if (!settled) {
        if (exited) finish();
        else cleanupTimer = setTimeout(release, cleanupMs);
      }
      // The outcome is final (stdin is gone, so no grant can still flow):
      // report it once while the kill and the bounded cleanup continue.
      try { config.onAbandon?.(final); } catch { /* the helper's cleanup is unchanged */ }
    };
    try {
      child = config.spawnHelper(launch.file, launch.args, {
        ...WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SPAWN_OPTIONS,
        stdio: [...WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SPAWN_OPTIONS.stdio],
        env: { ...env },
      });
    } catch {
      result = notSent("unavailable", false);
      finish();
      return;
    }
    if (child === null || typeof child !== "object" || child.stdin == null || child.stdout == null || child.stderr == null) {
      try { child?.kill(); } catch { /* nothing more can be done */ }
      result = notSent("unavailable", false);
      finish();
      return;
    }
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutFailed = false;
    let spawned = false;
    child.on("spawn", () => { spawned = true; });
    child.on("error", () => {
      // Before `spawn`, no process exists; later errors leave `close`/deadline to decide.
      if (!spawned) {
        if (!abandoned) result = notSent("unavailable", false);
        finish();
      }
    });
    child.on("exit", () => {
      exited = true;
      if (abandoned) finish();
    });
    child.stdin.on("error", () => { /* the helper's own record decides */ });
    child.stdout.on("error", () => { stdoutFailed = true; });
    child.stderr.on("error", () => { /* `close` decides */ });
    child.stderr.on("data", () => { /* drained and discarded */ });

    // The write-authorization edge: one synchronous turn from the exact READY to the grant.
    const edge = (helperReadyAt: number): void => {
      if (settled || abandoned || granted) return;
      // Too little time for any write window: refuse without consulting the
      // caller's authority at all (it is rechecked after authorization too).
      const before = now();
      if (!Number.isFinite(before)
        || Math.floor(deadlineAt - before - WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS) < WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MIN_MS) {
        abandon(notSent("deadline", false));
        return;
      }
      // The live guard the caller rechecks between its own host calls: the
      // transport's effective deadline (never the caller's own estimate),
      // cancellation, and this attempt's state.
      const canAuthorize = (): boolean => {
        const checkedAt = now();
        return !settled && !abandoned && !granted && !admitted.signal.aborted
          && Number.isFinite(checkedAt)
          && Math.floor(deadlineAt - checkedAt - WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS) >= WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MIN_MS;
      };
      let authorized = false;
      try {
        authorized = admitted.authorize(admitted.pin, canAuthorize) === true;
      } catch {
        authorized = false;
      }
      // The caller's code may have abandoned this attempt (e.g. an abort) itself.
      if (settled || abandoned) return;
      if (!authorized) {
        // A withheld authorization keeps its true cause: cancellation or an
        // exhausted write window first, else the caller's authority.
        const declinedAt = now();
        const noWindow = !Number.isFinite(declinedAt)
          || Math.floor(deadlineAt - declinedAt - WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS) < WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MIN_MS;
        abandon(notSent(admitted.signal.aborted ? "cancelled" : noWindow ? "deadline" : "authority", false));
        return;
      }
      if (admitted.signal.aborted) {
        abandon(notSent("cancelled", false));
        return;
      }
      const at = now();
      const writeMs = Math.min(config.writeWindowMs, Math.floor(deadlineAt - at - WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS));
      if (!Number.isFinite(at) || !Number.isSafeInteger(writeMs) || writeMs < WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_WRITE_WINDOW_MIN_MS) {
        abandon(notSent("deadline", false));
        return;
      }
      // Expiry on the helper's own clock: its READY time plus a window measured
      // here, after authorization, so it is never later than Node's own view.
      const expiresAt = helperReadyAt + writeMs;
      if (!Number.isSafeInteger(expiresAt)) {
        abandon(notSent("deadline", false));
        return;
      }
      const line = grantLine(expiresAt, admitted.pin.SessionId, admitted.token, admitted.content);
      // From here a write is possible: every later failure is unknown unless
      // the helper affirmatively proves it never wrote.
      granted = true;
      result = unknown("no-record");
      // The buffer is handed to the stream as is: the pipe write may still be
      // pending, so it is never cleared or reused here.
      try {
        child.stdin!.end(line);
      } catch {
        /* the helper's record (or the watchdog) decides */
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_MAX_STDOUT_BYTES) {
        chunks.length = 0;
        abandon(granted ? unknown("no-record") : notSent("no-record", false));
        return;
      }
      chunks.push(chunk);
      if (readySeen || granted) return;
      const text = Buffer.concat(chunks).toString("latin1");
      const newline = text.indexOf("\n");
      if (newline < 0) return;
      readySeen = true;
      const bodies = recordBodies(Buffer.from(text.slice(0, newline + 1), "latin1"), nonce);
      const helperReadyAt = bodies !== null && bodies.length === 1 ? readyAt(bodies[0], admitted.pin.Pid, admitted.pin.CreatedTicks) : null;
      if (helperReadyAt !== null) {
        // READY must be the only buffered record. Even a partial suffix was
        // received before any grant and cannot attest a response to it.
        if (newline + 1 !== text.length) abandon(notSent("no-record", false));
        else edge(helperReadyAt);
      } else if (bodies === null || !REFUSED.test(bodies[0] ?? "")) {
        abandon(notSent("no-record", false));
      }
      // A first-line REFUSED record: the helper is ending by itself; `close` classifies it.
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      exited = true;
      if (settled) return;
      if (abandoned) {
        finish();
        return;
      }
      const closedAt = now();
      if (!Number.isFinite(closedAt) || closedAt >= deadlineAt) {
        result = granted ? unknown("timeout") : notSent("deadline", false);
      } else if (spawned && !stdoutFailed && child.stdout!.readableEnded) {
        result = classifyWindowsClaudeInboxBorrowedTransportExit({
          stdout: Buffer.concat(chunks),
          code,
          signal,
          nonce,
          pid: admitted.pin.Pid,
          createdTicks: admitted.pin.CreatedTicks,
          granted,
          expectedBytes: admitted.expectedBytes,
        });
      } else {
        result = granted ? unknown("no-record") : notSent("no-record", false);
      }
      chunks.length = 0;
      finish();
    });
    // Handlers are installed before the post-spawn clock read: a failed read
    // or an elapsed deadline abandons the exact owned helper without a frame.
    const armedAt = now();
    if (!Number.isFinite(armedAt) || armedAt >= deadlineAt) {
      abandon(notSent("deadline", false));
      return;
    }
    deadlineTimer = setTimeout(() => abandon(granted ? unknown("timeout") : notSent("deadline", false)), deadlineAt - armedAt);
    try {
      admitted.signal.addEventListener("abort", onAbort, { once: true });
    } catch {
      abandon(notSent("unavailable", false));
      return;
    }
    if (admitted.signal.aborted) {
      abandon(notSent("cancelled", false));
      return;
    }
    try {
      child.stdin.write(Buffer.concat([launch.startupFrame, endpointLine(admitted.endpoint)]));
    } catch {
      /* the bootstrap refuses a missing frame */
    }
  });
}
