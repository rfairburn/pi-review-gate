/**
 * #911/#912 Windows slice: the INERT borrowed Claude inbox transport — one
 * trusted helper that holds the exact query-only process handle and the
 * no-reparse pinned image handle, proves class 44 on THAT held image,
 * attributes the pipe server on the SAME restricted write handle, and makes at
 * most one bounded write after a synchronous Node authority edge.
 *
 * Portable cases (every platform) pin the composed helper source against the
 * shared binding fragments and the landed fixed two-frame encoding, the Node
 * byte count, the closed classifier, and the Node edge/watchdog/single-use
 * behaviour through scripted spawn seams; they run no PowerShell.
 *
 * Native cases (`skip` off Windows) run the real trusted System32 Windows
 * PowerShell 5.1 helper against OWNED synthetic fixtures only: a copy of this
 * Node executable in the test's own canonical temporary directory, running a
 * tiny script that serves a unique `\\.\pipe\LOCAL\` pipe and reports what it
 * received on its private stdout. No provider, account, credential, Claude
 * process, signal to a foreign process, or real inbox is involved; the token
 * and content are synthetic test values.
 */

import assert from "node:assert/strict";
import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test, { afterEach } from "node:test";

import {
  buildWindowsClaudeCustodySupervisorEnvironment,
  resolveWindowsClaudePowerShell,
} from "../src/session-host/native-windows-claude-host-composition";
import { WINDOWS_CLAUDE_INBOX_WRITE_SOURCE } from "../src/session-host/native-windows-claude-inbox-write";
import * as transportModule from "../src/session-host/native-windows-claude-inbox-borrowed-transport";
import {
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOTSTRAP_TEMPLATE,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_STAGES,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_NOT_SENT,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_POST_GRANT_STAGES,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_REFUSED_EXIT,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SOURCE_TEMPLATE,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN,
  WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT,
  buildWindowsClaudeInboxBorrowedTransportLaunch,
  classifyWindowsClaudeInboxBorrowedTransportExit,
  createWindowsClaudeInboxBorrowedTransport,
  encodeWindowsClaudeInboxBorrowedFrames,
  type WindowsClaudeInboxBorrowedSendRequest,
  type WindowsClaudeInboxBorrowedTransportOptions,
  type WindowsClaudeInboxBorrowedTransportResult,
  type WindowsClaudeInboxBorrowedTransportSpawn,
} from "../src/session-host/native-windows-claude-inbox-borrowed-transport";
import {
  WINDOWS_IMAGE_BINDING_PS_HELPERS,
  WINDOWS_IMAGE_BINDING_PS_HOLD,
  WINDOWS_IMAGE_BINDING_PS_INTEROP_EPILOGUE,
  WINDOWS_IMAGE_BINDING_PS_INTEROP_PROLOGUE,
  WINDOWS_IMAGE_BINDING_PS_PLATFORM,
} from "../src/session-host/native-windows-image-binding-source";
import type { WindowsClaudeInboxBorrowedPin } from "../src/session-host/native-windows-claude-inbox-borrowed";

const NOT_WINDOWS = process.platform !== "win32";
const PROJECT_ROOT = path.join(__dirname, "..", "..");
const MODULE_SOURCE_PATH = path.join(PROJECT_ROOT, "src", "session-host", "native-windows-claude-inbox-borrowed-transport.ts");
const SHARED_SOURCE_PATH = path.join(PROJECT_ROOT, "src", "session-host", "native-windows-image-binding-source.ts");
const SENDER_SOURCE_PATH = path.join(PROJECT_ROOT, "src", "session-host", "native-windows-claude-inbox-borrowed-sender.ts");
const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NONCE = "0123456789abcdef0123456789abcdef";
const EPOCH_TICKS = 116_444_736_000_000_000n;
const SESSION = "01234567-89ab-cdef-0123-456789abcdef";
const TOKEN = "synthetic-token_123";
const ENDPOINT = "\\\\.\\pipe\\LOCAL\\prg-synthetic-inbox";
const CONTENT = "synthetic \"quoted\" \\ text\nline\t\u0001 \u00e9 \u2028 \ud83d\ude00";

/* Synthetic, inert values only. */
function basePin(): Record<string, string> {
  return {
    Pid: "4242",
    CreatedTicks: "134000000000000000",
    ImageFile: "C:\\Program Files\\Synthetic\\fixture.exe",
    ImageDev: "4294967295",
    ImageIno: "18446744073709551615",
    ImageSize: "123456",
    ImageMtimeNs: "1700000000123456700",
    ImageCtimeNs: "1700000000123456800",
    ImageBirthTicks: "133000000000000000",
    SessionId: SESSION,
    Workspace: "C:\\Synthetic\\workspace",
    Slot: "slot-1",
    Currency: "7",
  };
}

function baseCandidate(): Record<string, string> {
  return { SessionId: SESSION, Endpoint: ENDPOINT, Token: TOKEN };
}

const b64 = (text: string, encoding: BufferEncoding = "utf8"): string => Buffer.from(text, encoding).toString("base64");

/* ------------------------------------------------------------------ launch */

test("launch: SHA-pinned bootstrap and one ASCII source naming only the pinned process, image, and UUID", () => {
  const launch = buildWindowsClaudeInboxBorrowedTransportLaunch({ powershellPath: PS, pin: basePin(), budgetMs: 20_000, nonce: NONCE });
  assert.equal(launch.file, PS);
  assert.deepEqual(launch.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.equal(launch.args.length, 5);
  const bootstrap = Buffer.from(launch.args[4]!, "base64").toString("utf16le");
  assert.ok(bootstrap.includes(launch.sourceSha256));
  assert.ok(bootstrap.includes("FullLanguage"));
  const header = launch.startupFrame.subarray(0, WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC.length + 9).toString("ascii");
  assert.equal(header, `${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${String(launch.source.length).padStart(8, "0")}\n`);
  assert.equal(launch.startupFrame.subarray(header.length).toString("ascii"), launch.source);
  assert.match(launch.source, /^[\t\n\r -~]+$/u);
  assert.ok(!/__[A-Z0-9_]+__/u.test(launch.source));
  assert.ok(launch.source.includes(`$ExpSid='${SESSION}'`));
  assert.ok(launch.source.includes("$ExpCreated='134000000000000000'"));
  assert.ok(launch.source.includes(`$ExpM='${1700000000123456700n / 100n + EPOCH_TICKS}'`));
  assert.ok(launch.source.includes(b64(basePin()["ImageFile"]!, "utf16le")));
  // No endpoint, credential, content, workspace, or slot in argv, the frame, or the source.
  for (const secret of [ENDPOINT, "prg-synthetic-inbox", b64(ENDPOINT, "utf16le"), TOKEN, b64(TOKEN, "ascii"), "Synthetic\\workspace", "slot-1", "Program Files"]) {
    assert.ok(!launch.source.includes(secret), secret);
    assert.ok(!launch.args.join(" ").includes(secret), secret);
    assert.ok(!bootstrap.includes(secret), secret);
  }
  for (const bad of [
    { pin: { ...basePin(), Pid: "0" } },
    { pin: { ...basePin(), ImageIno: "0" } },
    { pin: { ...basePin(), ImageFile: "C:\\fixture.exe" } },
    { pin: { ...basePin(), ImageMtimeNs: "1700000000123456701" } },
    { nonce: "XYZ" },
    { budgetMs: 0 },
    { powershellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
  ]) {
    assert.throws(() => buildWindowsClaudeInboxBorrowedTransportLaunch({ powershellPath: PS, pin: basePin(), budgetMs: 20_000, nonce: NONCE, ...bad }));
  }
});

/* ------------------------------------------------------------------ source */

test("source: composed from the shared binding fragments and the landed fixed encoding, verbatim", () => {
  const source = WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SOURCE_TEMPLATE;
  for (const fragment of [
    WINDOWS_IMAGE_BINDING_PS_HELPERS,
    WINDOWS_IMAGE_BINDING_PS_PLATFORM,
    WINDOWS_IMAGE_BINDING_PS_INTEROP_PROLOGUE,
    WINDOWS_IMAGE_BINDING_PS_INTEROP_EPILOGUE,
    WINDOWS_IMAGE_BINDING_PS_HOLD,
  ]) {
    assert.equal(source.split(fragment).length, 2, "each shared fragment appears exactly once, unmodified");
  }
  // The hold sequence (process, ancestors, image, class 44) precedes every pipe operation.
  assert.ok(source.indexOf(WINDOWS_IMAGE_BINDING_PS_HOLD) < source.indexOf("$Pipe=$K::CreateFileW("));
  // The encoding body is the landed inbox write source, line for line.
  const start = source.indexOf("function WbEncode(");
  const body = source.slice(start, source.indexOf("return 'ok'}", start)).split("\n").slice(1, -2);
  assert.ok(body.length >= 20);
  const landed = new Set(WINDOWS_CLAUDE_INBOX_WRITE_SOURCE.split("\n"));
  for (const line of body) assert.ok(landed.has(line), `not a landed encoding line: ${line}`);
  // Every refusal the source can emit is a declared helper stage, and every stage is emitted.
  const emitted = new Set<string>();
  for (const m of source.matchAll(/ImRefuse '([a-z-]+)'/gu)) emitted.add(m[1]!);
  for (const m of WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SOURCE_TEMPLATE.slice(source.indexOf("function WbGuard{"), source.indexOf("function WbPoll(")).matchAll(/return '([a-z-]+)'/gu)) {
    if (m[1] !== "ok") emitted.add(m[1]!);
  }
  for (const m of body.join("\n").matchAll(/return 'not-sent-([a-z-]+)'/gu)) emitted.add(m[1]!);
  emitted.add("withheld"); // WbReadGrant's empty-input stage argument
  assert.ok(source.includes("$GrLine=WbReadGrant 'withheld'"));
  // The grant must be one complete LF-terminated line (then EOF) in a buffer one character larger
  // than the largest legal grant; anything else refuses before decoding.
  assert.ok(source.includes("$buf=[char[]]::new(92898)") || source.includes("$buf=[char[]]::new(__GRANT_BUF__)"));
  assert.ok(source.includes("if($n -ge $buf.Length -or $buf[$n-1] -ne [char]10){[Array]::Clear($buf,0,$buf.Length);ImRefuse 'grant'}"));
  assert.ok(buildWindowsClaudeInboxBorrowedTransportLaunch({ powershellPath: PS, pin: basePin(), budgetMs: 20_000, nonce: NONCE }).source.includes("$buf=[char[]]::new(92898)"));
  assert.equal(`G 9999999 ${SESSION} ${b64("x".repeat(4096), "ascii")} ${b64("x".repeat(65536))}\n`.length, 92897, "the largest legal grant");
  assert.ok(source.includes("$EpLine=WbRead 'endpoint'"));
  assert.deepEqual([...emitted].sort(), [...WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_HELPER_STAGES].sort());
  // Post-grant stages are exactly the ones reachable after the grant is read.
  const afterGrant = source.slice(source.indexOf("$GrLine=WbReadGrant 'withheld'"), source.indexOf("$Started=$true"));
  const reachable = new Set([...afterGrant.matchAll(/ImRefuse '([a-z-]+)'/gu)].map((m) => m[1]!));
  for (const stage of ["content", "oversize", "unexpected", "process-id", "process-created", "process-exited", "changed", "image-unbound", "image-query", "peer-pid", "peer-mismatch", "deadline"]) reachable.add(stage);
  assert.deepEqual([...reachable].sort(), [...WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_POST_GRANT_STAGES].sort());
});

test("source: one restricted pipe open, the peer guard on the same handle, and exactly one WriteFile after READY and a grant", () => {
  const source = WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SOURCE_TEMPLATE;
  // Query-only process access (PROCESS_QUERY_INFORMATION | SYNCHRONIZE), opened once.
  assert.equal(source.match(/OpenProcess\(/gu)?.length, 1);
  assert.ok(source.includes("$K::OpenProcess(0x00100400,$false,$Pid0)"));
  // One pipe open: GENERIC_WRITE|FILE_READ_ATTRIBUTES, no sharing, NULL SA (non-inheritable),
  // OPEN_EXISTING, OVERLAPPED|SQOS_PRESENT|SECURITY_IDENTIFICATION; no WaitNamedPipe; a pipe; not inheritable.
  assert.equal(source.match(/\$Pipe=\$K::CreateFileW\(/gu)?.length, 1);
  assert.ok(source.includes("$Pipe=$K::CreateFileW((ImW $Ep),0x40000080,0,$Z,3,0x40110000,$Z)"));
  assert.ok(source.includes("if($K::GetFileType($Pipe) -ne 3){ImRefuse 'pipe-kind'}"));
  assert.ok(source.includes("if(-not ($K::GetHandleInformation($Pipe,$Inf) -and ($Inf[0] -band 1) -eq 0)){ImRefuse 'pipe-inherit'}"));
  assert.ok(source.includes("if($Ep -cnotmatch '^\\\\\\\\\\.\\\\pipe\\\\LOCAL\\\\[A-Za-z0-9._-]{1,200}\\z'){ImRefuse 'endpoint'}"));
  // The guard: same process instance, same held image (fingerprint and class 44 again), and the
  // server PID of the SAME pipe handle equal to the pinned and held process.
  const guard = source.slice(source.indexOf("function WbGuard{"), source.indexOf("function WbPoll("));
  for (const line of [
    "if($K::GetProcessId($Hp) -ne $Pid0){return 'process-id'}",
    "if((ImCreated $Hp) -cne $ExpCreated){return 'process-created'}",
    "if(-not (ImLive $Hp)){return 'process-exited'}",
    "if(-not (ImPinned (ImFile $Hf))){return 'changed'}",
    "$s=$N::NtQueryInformationProcess($Hp,__CLASS__,[IntPtr[]]@($Hf),8,$Z)",
    "if($s -ne 0){if($s -eq -1073741823){return 'image-unbound'};return 'image-query'}",
    "if(-not $K::GetNamedPipeServerProcessId($Pipe,$sv)){return 'peer-pid'}",
    "if($sv[0] -ne $Pid0 -or $sv[0] -ne $K::GetProcessId($Hp)){return 'peer-mismatch'}",
  ]) {
    assert.ok(guard.includes(line), line);
  }
  // The zero-time liveness check is repeated AFTER the final class-44 query and same-handle peer
  // read, so a process that exits during those calls never reaches the write.
  const guardLines = guard.split("\n");
  const at = (needle: string): number => guardLines.findIndex((line) => line.startsWith(needle));
  assert.equal(guardLines.filter((line) => line === "if(-not (ImLive $Hp)){return 'process-exited'}").length, 2);
  assert.equal(guardLines.lastIndexOf("if(-not (ImLive $Hp)){return 'process-exited'}"), at("if($sv[0] -ne $Pid0") + 1);
  assert.ok(at("$s=$N::NtQueryInformationProcess(") < at("if(-not $K::GetNamedPipeServerProcessId("));
  // Then only the budget check and `return 'ok'` (the slice ends with the empty tail after it).
  assert.equal(at("if($Clock.ElapsedMilliseconds -ge $Budget){return 'deadline'}"), at("if($sv[0] -ne $Pid0") + 2);
  assert.equal(guardLines[at("if($sv[0] -ne $Pid0") + 3], "return 'ok'}");
  // The grant expiry is absolute on the helper clock, anchored at READY, never restarted at the grant read.
  assert.ok(source.includes("$ReadyAt=$Clock.ElapsedMilliseconds\nWbOut ('READY P='+$Pid0+' C='+$ExpCreated+' T='+$ReadyAt)"));
  assert.ok(source.includes("$WriteEnd=[long]$GrM.Groups[1].Value\n$WriteSpan=$WriteEnd-$ReadyAt\nif($WriteSpan -lt 100 -or $WriteSpan -gt 5000){ImRefuse 'grant'}\nif($Clock.ElapsedMilliseconds -ge $WriteEnd){ImRefuse 'deadline'}".replace("100", "__WRITE_MIN__").replace("5000", "__WRITE_MAX__")));
  assert.doesNotMatch(source, /Stopwatch\]::StartNew\(\)[^\n]*\n\$GrM|\$WClock|\$WriteMs/u);
  assert.ok(source.includes("while($P -ceq 'pending'){$Left=$WriteEnd-$Clock.ElapsedMilliseconds;"));
  // Order: pipe open, guard, READY, grant read, encode, guard, expiry, $Started, the ONE WriteFile.
  const order = [
    "$Pipe=$K::CreateFileW(",
    "$G=WbGuard;if($G -cne 'ok'){ImRefuse $G}\n$ReadyAt=$Clock.ElapsedMilliseconds\nWbOut ('READY P='",
    "$GrLine=WbReadGrant 'withheld'",
    "$E=WbEncode $ExpSid $qTok $qText ([ref]$qBuf)",
    "$G=WbGuard;if($G -cne 'ok'){ImRefuse $G}\nif($Clock.ElapsedMilliseconds -ge $WriteEnd){ImRefuse 'deadline'}\n$Started=$true\n$Ok=$K::WriteFile($Pipe,$Mem,$qLen,$Z,$Ov)",
  ].map((needle) => {
    const at = source.indexOf(needle);
    assert.ok(at >= 0, needle);
    return at;
  });
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.equal(source.match(/WriteFile\(/gu)?.length, 1, "exactly one WriteFile call site");
  assert.equal(source.match(/\$Started=\$true/gu)?.length, 1);
  // After the write starts, no REFUSED can be claimed: ImRefuse and the trap become UNKNOWN.
  assert.ok(source.includes("function ImRefuse([string]$stage){if($Started){WbUnknown 'unexpected'};"));
  assert.ok(source.includes("trap{if($Trapped){if($Started){WbUnknown 'unexpected'};"));
  // The only waits: a zero-timeout target state check and our own event.
  const waits = [...source.matchAll(/WaitForSingleObject\((\$[A-Za-z]+),/gu)].map((m) => m[1]);
  assert.deepEqual([...new Set(waits)].sort(), ["$Evt", "$h"]);
  assert.ok(source.includes("function ImLive([IntPtr]$h){$K::WaitForSingleObject($h,0) -eq 0x102}"));
  assert.equal(source.match(/WaitForSingleObject\(\$Evt,\[int\]\[Math\]::Min\(25,\$Left\)\)/gu)?.length, 2);
  // Exactly these native entry points.
  const declared = [...source.matchAll(/ImDef \$T[KQ] '([a-z0-9]+\.dll)' '([A-Za-z]+)'/gu)].map((m) => `${m[1]}!${m[2]}`).sort();
  assert.deepEqual(declared, [
    "kernel32.dll!CancelIoEx",
    "kernel32.dll!CloseHandle",
    "kernel32.dll!CreateEventW",
    "kernel32.dll!CreateFileW",
    "kernel32.dll!GetDriveTypeW",
    "kernel32.dll!GetFileInformationByHandle",
    "kernel32.dll!GetFileInformationByHandleEx",
    "kernel32.dll!GetFileType",
    "kernel32.dll!GetFinalPathNameByHandleW",
    "kernel32.dll!GetHandleInformation",
    "kernel32.dll!GetNamedPipeServerProcessId",
    "kernel32.dll!GetOverlappedResult",
    "kernel32.dll!GetProcessId",
    "kernel32.dll!GetProcessTimes",
    "kernel32.dll!OpenProcess",
    "kernel32.dll!WaitForSingleObject",
    "kernel32.dll!WriteFile",
    "ntdll.dll!NtQueryInformationProcess",
  ]);
  for (const text of [source, WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOTSTRAP_TEMPLATE]) {
    for (const absent of [
      "ReadProcessMemory", "NtReadVirtualMemory", "WriteProcessMemory", "OpenProcessToken", "OpenThreadToken",
      "AdjustTokenPrivileges", "SeDebug", "DebugActiveProcess", "TerminateProcess", "NtSetInformationProcess",
      "DuplicateHandle", "AssignProcessToJobObject", "CreateJobObject", "GenerateConsoleCtrlEvent", "WaitNamedPipe",
      "CreateNamedPipe", "ConnectNamedPipe", "CallNamedPipe", "TransactNamedPipe", "NamedPipeClientStream",
      "Add-Type", "Invoke-Expression", "Stop-Process", "Get-Credential", "Start-Process", "Diagnostics.Process]",
      "Write-Host", "Write-Output", "Out-File", "Set-Content", "[Console]::Error", "Net.Sockets",
    ]) {
      assert.ok(!text.includes(absent), `the helper must not name ${absent}`);
    }
  }
});

/* ---------------------------------------------------------------- encoding */

test("encoding: the Node byte count is the landed JSON.stringify-equivalent two-frame encoding within the landed bounds", () => {
  for (const content of [CONTENT, "a", "\u0000\u001f\u007f", "x".repeat(65536), "\u00e9".repeat(32768)]) {
    const frames = encodeWindowsClaudeInboxBorrowedFrames(SESSION, TOKEN, content);
    assert.ok(frames !== null, JSON.stringify(content.slice(0, 8)));
    const expected = `${JSON.stringify({ type: "auth", token: TOKEN })}\n`
      + `${JSON.stringify({ type: "user", session_id: SESSION, message: { role: "user", content } })}\n`;
    assert.ok(frames.equals(Buffer.from(expected, "utf8")));
  }
  for (const [sessionId, token, content] of [
    [SESSION, TOKEN, ""],
    [SESSION, TOKEN, "x".repeat(65537)],
    [SESSION, TOKEN, "\u00e9".repeat(32769)],
    [SESSION, TOKEN, "lone \ud800 surrogate"],
    [SESSION, TOKEN, "\u0001".repeat(30000)], // a frame over 128 KiB after escaping
    [SESSION, "short", CONTENT],
    [SESSION, "has space here", CONTENT],
    [SESSION.toUpperCase(), TOKEN, CONTENT],
    [SESSION, TOKEN, 42],
  ] as const) {
    assert.equal(encodeWindowsClaudeInboxBorrowedFrames(sessionId, token, content), null);
  }
});

/* -------------------------------------------------------------- classifier */

const READY_AT = 1234;
const READY_BODY = `READY P=4242 C=134000000000000000 T=${READY_AT}`;

function out(...bodies: string[]): Buffer {
  return Buffer.from(bodies.map((body) => `${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${NONCE} ${body}\n`).join(""), "ascii");
}

function exitOf(stdout: Buffer, code: number | null, granted: boolean, extra: Partial<{ signal: string | null; expectedBytes: number }> = {}) {
  return { stdout, code, signal: extra.signal ?? null, nonce: NONCE, pid: "4242", createdTicks: "134000000000000000", granted, expectedBytes: extra.expectedBytes ?? 203 };
}

const REFUSED_EXIT = WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_REFUSED_EXIT;
const UNKNOWN_EXIT = WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN_EXIT;

test("classifier: before a grant everything is not_sent; after a grant only exact records prove sent or not sent", () => {
  const code = (exit: ReturnType<typeof exitOf>): string => classifyWindowsClaudeInboxBorrowedTransportExit(exit).code;
  // Not granted: the exact refusal stage, else no-record; never sent or unknown.
  assert.equal(code(exitOf(out("REFUSED image-unbound"), REFUSED_EXIT, false)), "not-sent-image-unbound");
  assert.equal(code(exitOf(out(READY_BODY, "REFUSED withheld"), REFUSED_EXIT, false)), "not-sent-withheld");
  for (const exit of [
    exitOf(out("REFUSED image-unbound"), 0, false),
    exitOf(out("REFUSED not-a-stage"), REFUSED_EXIT, false),
    exitOf(out(READY_BODY, "SENT N=203"), 0, false),
    exitOf(out("UNKNOWN io"), UNKNOWN_EXIT, false),
    exitOf(Buffer.alloc(0), REFUSED_EXIT, false),
    exitOf(out("REFUSED image-unbound"), REFUSED_EXIT, false, { signal: "SIGTERM" }),
  ]) {
    const result = classifyWindowsClaudeInboxBorrowedTransportExit(exit);
    assert.deepEqual(result, { code: "not-sent-no-record", disposition: "not_sent", granted: false, bytesWritten: 0 });
  }
  // Granted: exact SENT with the exact count and exit 0.
  assert.deepEqual(classifyWindowsClaudeInboxBorrowedTransportExit(exitOf(out(READY_BODY, "SENT N=203"), 0, true)),
    { code: "sent-unconfirmed", disposition: "sent_unconfirmed", granted: true, bytesWritten: 203 });
  for (const stage of WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_POST_GRANT_STAGES) {
    assert.deepEqual(classifyWindowsClaudeInboxBorrowedTransportExit(exitOf(out(READY_BODY, `REFUSED ${stage}`), REFUSED_EXIT, true)),
      { code: `not-sent-${stage}`, disposition: "not_sent", granted: true, bytesWritten: 0 });
  }
  for (const why of ["io", "timeout", "unsettled", "unexpected"]) {
    assert.equal(code(exitOf(out(READY_BODY, `UNKNOWN ${why}`), UNKNOWN_EXIT, true)), `unknown-${why}`);
  }
  const noRecord = { code: "unknown-no-record", disposition: "unknown", granted: true, bytesWritten: null };
  for (const exit of [
    exitOf(out(READY_BODY, "SENT N=202"), 0, true),
    exitOf(out(READY_BODY, "SENT N=203"), 1, true),
    exitOf(out(READY_BODY, "SENT N=203"), 0, true, { signal: "SIGTERM" }),
    exitOf(out("SENT N=203"), 0, true),
    exitOf(out(READY_BODY, "SENT N=203", "SENT N=203"), 0, true),
    exitOf(out("READY P=4243 C=134000000000000000 T=1234", "SENT N=203"), 0, true),
    exitOf(out("READY P=4242 C=134000000000000000", "SENT N=203"), 0, true),
    exitOf(out("READY P=4242 C=134000000000000000 T=01", "SENT N=203"), 0, true),
    exitOf(out(READY_BODY, "REFUSED ps-version"), REFUSED_EXIT, true),
    exitOf(out(READY_BODY, "REFUSED pipe-open"), REFUSED_EXIT, true),
    exitOf(out(READY_BODY, "REFUSED peer-mismatch"), 0, true),
    exitOf(out(READY_BODY, "UNKNOWN io"), REFUSED_EXIT, true),
    exitOf(out(READY_BODY, "UNKNOWN other"), UNKNOWN_EXIT, true),
    exitOf(Buffer.from(`${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}ffffffffffffffffffffffffffffffff ${READY_BODY}\n`), 0, true),
    exitOf(Buffer.concat([out(READY_BODY), Buffer.from("PRG-WBT1 x SENT N=203")]), 0, true),
    exitOf(Buffer.alloc(0), null, true),
  ]) {
    assert.deepEqual(classifyWindowsClaudeInboxBorrowedTransportExit(exit), noRecord, exit.stdout.toString("latin1"));
  }
});

/* ------------------------------------------------------- scripted transport */

interface Emit {
  line(body: string): void;
  raw(text: string): void;
  close(code: number | null): void;
}

interface Observed {
  spawns: number;
  kills: number;
  writes: Buffer[];
  ended: boolean;
  options: SpawnOptions[];
}

/**
 * A scripted helper: `afterFrame` runs once the startup frame and endpoint
 * line arrive, `afterGrant` once a later stdin write (the grant) arrives.
 * `kill` closes it with SIGTERM.
 */
function scriptedSpawn(plan: { afterFrame?: (emit: Emit) => void; afterGrant?: (emit: Emit) => void }): { spawn: WindowsClaudeInboxBorrowedTransportSpawn; seen: Observed } {
  const seen: Observed = { spawns: 0, kills: 0, writes: [], ended: false, options: [] };
  const spawn: WindowsClaudeInboxBorrowedTransportSpawn = (_file, _args, options) => {
    seen.spawns += 1;
    seen.options.push(options);
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let closed = false;
    const closeWith = (code: number | null, signal: string | null): void => {
      if (closed) return;
      closed = true;
      stdout.end();
      setImmediate(() => setImmediate(() => {
        child.emit("exit", code, signal);
        child.emit("close", code, signal);
      }));
    };
    const emit: Emit = {
      line: (body) => { if (!closed) stdout.write(`${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${NONCE} ${body}\n`); },
      raw: (text) => { if (!closed) stdout.write(text); },
      close: (code) => closeWith(code, null),
    };
    Object.assign(child, { stdin, stdout, stderr, kill: () => { seen.kills += 1; closeWith(null, "SIGTERM"); return true; } });
    stdin.on("data", (chunk: Buffer) => {
      seen.writes.push(Buffer.from(chunk));
      if (seen.writes.length === 1) plan.afterFrame?.(emit);
      else plan.afterGrant?.(emit);
    });
    stdin.on("finish", () => { seen.ended = true; });
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  return { spawn, seen };
}

function scriptedTransport(spawn: WindowsClaudeInboxBorrowedTransportSpawn, extra: Partial<WindowsClaudeInboxBorrowedTransportOptions> = {}) {
  return createWindowsClaudeInboxBorrowedTransport({
    powershellPath: PS,
    helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    spawn,
    nonce: () => NONCE,
    ...extra,
  });
}

function request(extra: Partial<WindowsClaudeInboxBorrowedSendRequest> = {}): WindowsClaudeInboxBorrowedSendRequest {
  return { pin: basePin(), candidate: baseCandidate(), content: CONTENT, authorize: () => true, signal: new AbortController().signal, ...extra };
}

const EXPECTED_BYTES = encodeWindowsClaudeInboxBorrowedFrames(SESSION, TOKEN, CONTENT)!.length;

test("transport: the exact READY reaches a synchronous authority edge and one grant; SENT with the exact count is sent-unconfirmed", async () => {
  const pins: WindowsClaudeInboxBorrowedPin[] = [];
  const { spawn, seen } = scriptedSpawn({
    afterFrame: (emit) => emit.line(READY_BODY),
    afterGrant: (emit) => { emit.line(`SENT N=${EXPECTED_BYTES}`); emit.close(0); },
  });
  const result = await scriptedTransport(spawn).sendOnce(request({ authorize: (pin) => { pins.push(pin); return true; } }));
  assert.deepEqual(result, { code: "sent-unconfirmed", disposition: "sent_unconfirmed", granted: true, bytesWritten: EXPECTED_BYTES });
  assert.equal(seen.spawns, 1);
  assert.equal(pins.length, 1, "the authority edge ran exactly once");
  assert.ok(Object.isFrozen(pins[0]));
  assert.deepEqual({ ...pins[0] }, basePin());
  assert.equal(seen.writes.length, 2, "the startup frame, then exactly one grant");
  const first = seen.writes[0]!.toString("latin1");
  const grant = seen.writes[1]!.toString("latin1");
  // The endpoint travels only on stdin, after the frame; no credential or content before the grant.
  const launch = buildWindowsClaudeInboxBorrowedTransportLaunch({ powershellPath: PS, pin: basePin(), budgetMs: 20_000, nonce: NONCE });
  assert.equal(first, `${launch.startupFrame.toString("latin1")}E ${b64(ENDPOINT, "utf16le")}\n`, "exactly the SHA-pinned frame, then the endpoint line");
  for (const secret of [TOKEN, b64(TOKEN, "ascii"), b64(CONTENT)]) assert.ok(!first.includes(secret));
  // The grant carries the absolute expiry on the helper clock: its READY time plus the window.
  assert.equal(grant, `G ${READY_AT + 5000} ${SESSION} ${b64(TOKEN, "ascii")} ${b64(CONTENT)}\n`);
  assert.equal(seen.ended, true);
  assert.equal(seen.kills, 0);
  const options = seen.options[0]!;
  assert.equal(options.shell, false);
  assert.equal(options.detached, false);
  assert.equal(options.windowsHide, true);
  assert.ok(!JSON.stringify(options.env).includes(TOKEN));
});

test("transport: a complete or partial buffered response after READY is refused before any authorization", async () => {
  const completion = out(READY_BODY, `SENT N=${EXPECTED_BYTES}`).toString("latin1");
  for (const buffered of [completion, completion.slice(0, -3)]) {
    let authorizations = 0;
    const { spawn, seen } = scriptedSpawn({
      afterFrame: (emit) => { emit.raw(buffered); emit.close(0); },
      afterGrant: () => assert.fail("pre-grant output must not authorize a grant"),
    });
    const result = await scriptedTransport(spawn).sendOnce(request({ authorize: () => { authorizations += 1; return true; } }));
    assert.deepEqual(result, { code: "not-sent-no-record", disposition: "not_sent", granted: false, bytesWritten: 0 });
    assert.equal(authorizations, 0);
    assert.equal(seen.writes.length, 1, "only the startup frame was sent");
    assert.equal(seen.kills, 1, "only the owned malformed helper was stopped");
  }
});

test("transport: withheld authority, cancellation, a foreign READY, or too little time end the helper before any grant", async () => {
  const cases: Array<[string, Partial<WindowsClaudeInboxBorrowedSendRequest>, string, string?]> = [
    ["false", { authorize: () => false }, "not-sent-authority"],
    ["truthy", { authorize: () => "true" }, "not-sent-authority"],
    ["promise", { authorize: () => Promise.resolve(true) }, "not-sent-authority"],
    ["throws", { authorize: () => { throw new Error("revoked"); } }, "not-sent-authority"],
    ["foreign pid", {}, "not-sent-no-record", "READY P=4243 C=134000000000000000 T=1"],
    ["foreign creation", {}, "not-sent-no-record", "READY P=4242 C=134000000000000001 T=1"],
    ["no helper clock", {}, "not-sent-no-record", "READY P=4242 C=134000000000000000"],
    ["garbage", {}, "not-sent-no-record", "SENT N=1"],
  ];
  for (const [name, extra, expected, ready] of cases) {
    const { spawn, seen } = scriptedSpawn({ afterFrame: (emit) => emit.line(ready ?? READY_BODY), afterGrant: () => assert.fail("no grant") });
    const result = await scriptedTransport(spawn).sendOnce(request(extra));
    assert.deepEqual(result, { code: expected, disposition: "not_sent", granted: false, bytesWritten: 0 }, name);
    assert.equal(seen.writes.length, 1, `${name}: no grant was written`);
    assert.equal(seen.kills, 1, `${name}: the exact helper was ended`);
  }

  // Cancellation inside the authority call, and before READY.
  const inside = new AbortController();
  let scripted = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY) });
  assert.equal((await scriptedTransport(scripted.spawn).sendOnce(request({ signal: inside.signal, authorize: () => { inside.abort(); return true; } }))).code, "not-sent-cancelled");
  assert.equal(scripted.seen.writes.length, 1);
  const before = new AbortController();
  scripted = scriptedSpawn({ afterFrame: () => before.abort() });
  assert.equal((await scriptedTransport(scripted.spawn).sendOnce(request({ signal: before.signal }))).code, "not-sent-cancelled");
  assert.equal(scripted.seen.kills, 1);
  const already = new AbortController();
  already.abort();
  scripted = scriptedSpawn({});
  assert.equal((await scriptedTransport(scripted.spawn).sendOnce(request({ signal: already.signal }))).code, "not-sent-cancelled");
  assert.equal(scripted.seen.spawns, 0);

  // Too little time left at the edge for the write window plus settlement.
  let clock = 0;
  scripted = scriptedSpawn({ afterFrame: (emit) => { clock = 20_000 - WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS - 50; emit.line(READY_BODY); } });
  assert.equal((await scriptedTransport(scripted.spawn, { now: () => clock }).sendOnce(request())).code, "not-sent-deadline");
  assert.equal(scripted.seen.writes.length, 1);

  // A helper refusal before READY is classified from its exact record.
  scripted = scriptedSpawn({ afterFrame: (emit) => { emit.line("REFUSED peer-mismatch"); emit.close(REFUSED_EXIT); } });
  assert.deepEqual(await scriptedTransport(scripted.spawn).sendOnce(request()),
    { code: "not-sent-peer-mismatch", disposition: "not_sent", granted: false, bytesWritten: 0 });
  assert.equal(scripted.seen.kills, 0);
});

test("transport: after a grant a missing record or the watchdog is unknown, and only an exact post-grant refusal is not_sent", async () => {
  const run = async (afterGrant: (emit: Emit) => void, extra: Partial<WindowsClaudeInboxBorrowedTransportOptions> = {}, req: Partial<WindowsClaudeInboxBorrowedSendRequest> = {}) => {
    const scripted = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant });
    const result = await scriptedTransport(scripted.spawn, extra).sendOnce(request(req));
    assert.equal(scripted.seen.writes.length, 2, "exactly one grant");
    return { result, seen: scripted.seen };
  };
  assert.deepEqual((await run((emit) => { emit.line("REFUSED peer-mismatch"); emit.close(REFUSED_EXIT); })).result,
    { code: "not-sent-peer-mismatch", disposition: "not_sent", granted: true, bytesWritten: 0 });
  assert.equal((await run((emit) => { emit.line("UNKNOWN io"); emit.close(UNKNOWN_EXIT); })).result.code, "unknown-io");
  assert.equal((await run((emit) => emit.close(0))).result.code, "unknown-no-record");
  assert.equal((await run((emit) => { emit.line(`SENT N=${EXPECTED_BYTES + 1}`); emit.close(0); })).result.code, "unknown-no-record");
  assert.equal((await run((emit) => { emit.line("x".repeat(600)); })).result.code, "unknown-no-record");
  // Cancellation after the grant cannot recall it: the record decides.
  const late = new AbortController();
  assert.equal((await run((emit) => { late.abort(); emit.line(`SENT N=${EXPECTED_BYTES}`); emit.close(0); }, {}, { signal: late.signal })).result.code, "sent-unconfirmed");
  // The watchdog: a helper that never answers after the grant is killed once and is unknown.
  const started = Date.now();
  const stalled = await run(() => undefined, { timeoutMs: WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS + 400 });
  assert.deepEqual(stalled.result, { code: "unknown-timeout", disposition: "unknown", granted: true, bytesWritten: null });
  assert.equal(stalled.seen.kills, 1);
  assert.ok(Date.now() - started < 10_000);
  // A record closed after the absolute deadline is unknown, never sent.
  let clock = 0;
  const lateClose = await run((emit) => { emit.line(`SENT N=${EXPECTED_BYTES}`); clock = 1_000_000; emit.close(0); }, { now: () => clock });
  assert.equal(lateClose.result.code, "unknown-timeout");
  // The grant carries the bounded write window that still fits before the deadline.
  clock = 0;
  const windowed = await run((emit) => { emit.line(`SENT N=${EXPECTED_BYTES}`); emit.close(0); }, { now: () => clock, timeoutMs: 4_000 });
  assert.match(windowed.seen.writes[1]!.toString("latin1"), new RegExp(`^G ${READY_AT + 4_000 - WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS} `, "u"));
});

/**
 * A helper that ignores the kill: it never emits exit or close. Records kills,
 * unrefs, writes, and its three private streams.
 */
function deafSpawn(sendReady: boolean): { spawn: WindowsClaudeInboxBorrowedTransportSpawn; seen: { kills: number; unrefs: number; writes: Buffer[]; streams: PassThrough[] } } {
  const seen = { kills: 0, unrefs: 0, writes: [] as Buffer[], streams: [] as PassThrough[] };
  const spawn: WindowsClaudeInboxBorrowedTransportSpawn = () => {
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    seen.streams.push(stdin, stdout, stderr);
    Object.assign(child, { stdin, stdout, stderr, kill: () => { seen.kills += 1; return true; }, unref: () => { seen.unrefs += 1; } });
    stdin.on("data", (chunk: Buffer) => {
      seen.writes.push(Buffer.from(chunk));
      if (seen.writes.length === 1 && sendReady) stdout.write(`${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${NONCE} ${READY_BODY}\n`);
    });
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  return { spawn, seen };
}

test("transport: a helper that never exits after the kill is released: stdin first, then every stream and the child reference, bounded", async () => {
  const cleanupMs = 200;
  // After a grant: the watchdog fires, the result is unknown, nothing is retried.
  let deaf = deafSpawn(true);
  let started = Date.now();
  const timeoutMs = WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS + 400;
  const afterGrant = await scriptedTransport(deaf.spawn, { timeoutMs, cleanupMs }).sendOnce(request());
  assert.deepEqual(afterGrant, { code: "unknown-timeout", disposition: "unknown", granted: true, bytesWritten: null });
  assert.equal(deaf.seen.writes.length, 2, "the frame and exactly one grant");
  assert.equal(deaf.seen.kills, 1);
  assert.equal(deaf.seen.unrefs, 1, "the exact child reference was dropped");
  for (const stream of deaf.seen.streams) assert.equal(stream.destroyed, true, "every private stream was destroyed");
  assert.ok(Date.now() - started < timeoutMs + cleanupMs + 2_000, "settlement is bounded");

  // Before a grant: the helper's stdin is destroyed at once, so no grant can ever follow.
  deaf = deafSpawn(true);
  started = Date.now();
  const transport = scriptedTransport(deaf.spawn, { cleanupMs });
  const pending = transport.sendOnce(request({ authorize: () => false }));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(deaf.seen.streams[0]!.destroyed, true, "stdin is destroyed before the cleanup grace");
  assert.deepEqual(await pending, { code: "not-sent-authority", disposition: "not_sent", granted: false, bytesWritten: 0 });
  assert.equal(deaf.seen.writes.length, 1);
  assert.equal(deaf.seen.unrefs, 1);
  for (const stream of deaf.seen.streams) assert.equal(stream.destroyed, true);
  assert.ok(Date.now() - started < cleanupMs + 2_000);

  // No READY at all: the deadline refuses before any grant, then the same bounded release.
  deaf = deafSpawn(false);
  const silent = await scriptedTransport(deaf.spawn, { timeoutMs: 300, cleanupMs }).sendOnce(request());
  assert.deepEqual(silent, { code: "not-sent-deadline", disposition: "not_sent", granted: false, bytesWritten: 0 });
  assert.equal(deaf.seen.unrefs, 1);
  for (const stream of deaf.seen.streams) assert.equal(stream.destroyed, true);
});

test("transport: single use; invalid requests and unavailable hosts refuse without spawning", async () => {
  const { spawn, seen } = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant: (emit) => { emit.line(`SENT N=${EXPECTED_BYTES}`); emit.close(0); } });
  const transport = scriptedTransport(spawn);
  assert.equal((await transport.sendOnce(request())).code, "sent-unconfirmed");
  assert.deepEqual(await transport.sendOnce(request()), { code: "not-sent-consumed", disposition: "not_sent", granted: false, bytesWritten: 0 });
  assert.equal(seen.spawns, 1, "no replay: the second call spawned nothing");

  const invalid: Array<Partial<WindowsClaudeInboxBorrowedSendRequest> | unknown> = [
    { pin: { ...basePin(), Pid: "0" } },
    { pin: { ...basePin(), ImageIno: "0" } },
    { candidate: { ...baseCandidate(), SessionId: "ffffffff-89ab-cdef-0123-456789abcdef" } },
    { candidate: { ...baseCandidate(), Endpoint: "\\\\.\\pipe\\Global\\x" } },
    { candidate: { ...baseCandidate(), Endpoint: "\\\\.\\pipe\\LOCAL\\x." } },
    { candidate: { ...baseCandidate(), Token: "bad token" } },
    { candidate: { ...baseCandidate(), Extra: "1" } },
    { content: "" },
    { content: "x".repeat(65537) },
    { content: 7 },
    { authorize: true },
    { signal: { aborted: false } },
  ];
  for (const extra of invalid) {
    const scripted = scriptedSpawn({});
    const result = await scriptedTransport(scripted.spawn).sendOnce(request(extra as Partial<WindowsClaudeInboxBorrowedSendRequest>));
    assert.equal(result.code, "not-sent-input", JSON.stringify(extra));
    assert.equal(scripted.seen.spawns, 0);
  }
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal((await scriptedTransport(scriptedSpawn({}).spawn).sendOnce(revoked.proxy as WindowsClaudeInboxBorrowedSendRequest)).code, "not-sent-input");
  const accessor = request();
  Object.defineProperty(accessor, "content", { enumerable: true, get: () => CONTENT });
  assert.equal((await scriptedTransport(scriptedSpawn({}).spawn).sendOnce(accessor)).code, "not-sent-input");

  const noEnv = scriptedSpawn({});
  assert.equal((await scriptedTransport(noEnv.spawn, { helperEnvironment: () => undefined }).sendOnce(request())).code, "not-sent-unavailable");
  assert.equal(noEnv.seen.spawns, 0);
  const offHost = createWindowsClaudeInboxBorrowedTransport({ powershellPath: PS, helperEnvironment: () => ({}), platform: "linux" });
  assert.equal((await offHost.sendOnce(request())).code, "not-sent-unavailable");
  const throwing = scriptedTransport(() => { throw new Error("spawn failed"); });
  assert.equal((await throwing.sendOnce(request())).code, "not-sent-unavailable");
  for (const bad of [{ timeoutMs: 0 }, { cleanupMs: 0 }, { writeWindowMs: 5_001 }, { writeWindowMs: 99 }, { powershellPath: "pwsh.exe" }]) {
    assert.throws(() => createWindowsClaudeInboxBorrowedTransport({ powershellPath: PS, helperEnvironment: () => ({}), ...bad }));
  }
});

test("inert: closed surface, no product caller, and no generic process, IPC, or privilege capability", () => {
  assert.deepEqual(
    Object.entries(transportModule).filter(([, value]) => typeof value === "function").map(([name]) => name).sort(),
    [
      "buildWindowsClaudeInboxBorrowedTransportLaunch",
      "classifyWindowsClaudeInboxBorrowedTransportExit",
      "createWindowsClaudeInboxBorrowedTransport",
      "encodeWindowsClaudeInboxBorrowedFrames",
    ],
  );
  // The result surface is closed: only one success, never a delivery claim.
  const codes = [...WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_NOT_SENT, ...WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_UNKNOWN];
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) assert.match(code, /^(not-sent|unknown)-[a-z-]+$/u);
  const moduleText = readFileSync(MODULE_SOURCE_PATH, "utf8");
  const imports = [...moduleText.matchAll(/^import [\s\S]*? from "([^"]+)";\r?$/gmu)].map((m) => m[1]).sort();
  assert.deepEqual(imports, [
    "./native-windows-claude-custody-scripts",
    "./native-windows-claude-inbox-borrowed",
    "./native-windows-claude-inbox-frames",
    "./native-windows-image-binding-source",
    "node:child_process",
    "node:crypto",
  ]);
  const code = moduleText.split("\n").filter((line) => !/^\s*(\/\*|\*|\/\/)/u.test(line)).join("\n");
  for (const absent of ["process.kill", "node:net", "createConnection", "net.connect", "console.", "appendFile", "writeFile", "preflightWindowsClaudeInboxBorrowed", "SupBorrowed", "SupPeerOpen", "IsProcessInJob"]) {
    assert.ok(!code.includes(absent), `the transport module must not name ${absent}`);
  }
  // Inert: no product source names the transport, and the shared binding component is named only by
  // the borrowed transport, the mapping proof, and the test-only Windows hook daemon witness — which
  // itself has no product caller. The one module that names the transport is its inert callback
  // adapter, which itself has no product caller. The host's ordinary Windows callback (the Node
  // pipe-send) is neither: it names no transport, adapter, or shared binding component.
  const sharedUsers: string[] = [];
  const witnessPath = path.join(PROJECT_ROOT, "src", "session-host", "native-windows-claude-hook-daemon-witness.ts");
  const witnessCallers: string[] = [];
  for (const file of listTs(path.join(PROJECT_ROOT, "src"))) {
    const text = readFileSync(file, "utf8");
    if (file !== witnessPath && text.includes("native-windows-claude-hook-daemon-witness")) witnessCallers.push(path.basename(file));
    if (file === witnessPath) {
      assert.equal([...text.matchAll(/^import \{[^}]*\} from "\.\/native-windows-image-binding-source";\r?$/gmu)].length, 1,
        "the daemon witness composes the shared binding fragments through one import");
    }
    if (file !== MODULE_SOURCE_PATH && file !== SENDER_SOURCE_PATH) {
      assert.ok(!text.includes("native-windows-claude-inbox-borrowed-transport"), `${file} must not import the inert transport`);
      assert.ok(!text.includes("createWindowsClaudeInboxBorrowedTransport"), `${file} must not wire the inert transport`);
      assert.ok(!text.includes("native-windows-claude-inbox-borrowed-sender"), `${file} must not import the inert adapter`);
      assert.ok(!text.includes("mintWindowsClaudeInboxBorrowedSendCapability"), `${file} must not wire the inert adapter`);
    }
    if (file !== SHARED_SOURCE_PATH && text.includes("native-windows-image-binding-source")) sharedUsers.push(path.basename(file));
  }
  assert.deepEqual(sharedUsers.sort(), [
    "native-windows-claude-hook-daemon-witness.ts",
    "native-windows-claude-inbox-borrowed-transport.ts",
    "native-windows-image-mapping-proof.ts",
  ]);
  assert.deepEqual(witnessCallers, [], "no product source imports or invokes the test-only daemon witness");
});

function listTs(dir: string): string[] {
  const entries: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) entries.push(...listTs(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) entries.push(full);
  }
  return entries;
}

/* -------------------------------------------------------------------- native */

/**
 * The owned synthetic pipe server, run by a copy of this Node executable. It
 * serves exactly the pipe name it is given (never reads in `stall` mode),
 * reports `LISTENING <pid>`, `ACCEPT`, and `END <base64 of every byte>` on its
 * private stdout, and exits when its stdin ends.
 */
const SERVER_SCRIPT = `"use strict";
const net = require("node:net");
const [pipe, mode] = process.argv.slice(2);
const server = net.createServer({ pauseOnConnect: mode === "stall" }, (socket) => {
  const chunks = [];
  process.stdout.write("ACCEPT\\n");
  socket.on("data", (chunk) => chunks.push(chunk));
  socket.on("error", () => {});
  socket.on("close", () => process.stdout.write("END " + Buffer.concat(chunks).toString("base64") + "\\n"));
});
server.listen(pipe, () => process.stdout.write("LISTENING " + process.pid + "\\n"));
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`;

/** One owned fixture server, with its settlement tracked from the moment it was created. */
interface Fixture {
  readonly child: ChildProcess;
  readonly settled: Promise<void>;
  readonly pipe: string;
  output(): string;
  isSettled(): boolean;
}

const FIXTURE_STEP_MS = 5_000;
const dirs: string[] = [];
const fixtures: Fixture[] = [];

async function teardown(): Promise<string[]> {
  const leftovers: string[] = [];
  for (const fixture of fixtures.splice(0)) {
    if (!(await endFixture(fixture))) leftovers.push(String(fixture.child.pid ?? "unspawned"));
  }
  for (const dir of dirs.splice(0).reverse()) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return leftovers;
}

afterEach(async () => {
  assert.deepEqual(await teardown(), [], "every owned fixture settled");
});

async function canonicalDir(): Promise<string> {
  const base = realpathSync.native(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(base, "prg-wbt-"));
  dirs.push(dir);
  return realpathSync.native(dir);
}

async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** End one owned fixture: close its stdin, kill the exact child only if needed, each wait bounded. */
async function endFixture(fixture: Fixture, stepMs = FIXTURE_STEP_MS): Promise<boolean> {
  if (fixture.isSettled()) return true;
  try { fixture.child.stdin?.end(); } catch { /* the kill below still applies */ }
  if (await within(fixture.settled, stepMs)) return true;
  try { fixture.child.kill(); } catch { /* already gone */ }
  return within(fixture.settled, stepMs);
}

let pipeCounter = 0;

async function startServer(image: string, script: string, mode: "normal" | "stall" = "normal"): Promise<Fixture> {
  pipeCounter += 1;
  const pipe = `\\\\.\\pipe\\LOCAL\\prg-wbt-${process.pid}-${Date.now()}-${pipeCounter}`;
  const child = nodeSpawn(image, [script, pipe, mode], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
  let done = false;
  let text = "";
  const settled = new Promise<void>((resolve) => {
    const settle = (): void => { done = true; resolve(); };
    child.once("close", settle);
    child.once("error", () => { if (child.pid === undefined) settle(); });
  });
  const fixture: Fixture = Object.freeze({ child, settled, pipe, output: () => text, isSettled: () => done });
  fixtures.push(fixture);
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => { text += chunk; });
  child.stderr?.resume();
  child.stdin?.on("error", () => { /* a failed spawn destroys stdin */ });
  assert.ok(await waitFor(() => text.includes(`LISTENING ${child.pid}\n`), 30_000), "the fixture server is listening");
  return fixture;
}

async function waitFor(predicate: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

async function creationTicks(powershellPath: string, pid: number): Promise<string> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(powershellPath, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      `[Console]::Out.Write((Get-Process -Id ${pid}).StartTime.ToFileTimeUtc())`],
    { timeout: 30_000, windowsHide: true }, (error, text) => (error ? reject(error) : resolve(text)));
  });
  assert.match(stdout, /^[1-9][0-9]{0,18}$/u);
  return stdout;
}

async function pinFor(pid: number, created: string, image: string): Promise<Record<string, string>> {
  const stat = await fs.stat(image, { bigint: true });
  return {
    ...basePin(),
    Pid: String(pid),
    CreatedTicks: created,
    ImageFile: image,
    ImageDev: String(stat.dev),
    ImageIno: String(stat.ino),
    ImageSize: String(stat.size),
    ImageMtimeNs: String(stat.mtimeNs),
    ImageCtimeNs: String(stat.ctimeNs),
    ImageBirthTicks: String(stat.birthtimeNs / 100n + EPOCH_TICKS),
  };
}

function nativeTransport(helpers: ChildProcess[], extra: Partial<WindowsClaudeInboxBorrowedTransportOptions> = {}) {
  const powershellPath = resolveWindowsClaudePowerShell();
  assert.ok(powershellPath !== undefined, "trusted System32 Windows PowerShell 5.1 is required on native Windows");
  return createWindowsClaudeInboxBorrowedTransport({
    powershellPath,
    helperEnvironment: () => buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE),
    spawn: (file, args, options) => {
      const child = nodeSpawn(file, [...args], options);
      helpers.push(child);
      return child;
    },
    ...extra,
  });
}

function assertHelpersExited(helpers: readonly ChildProcess[], expected: number): void {
  assert.equal(helpers.length, expected, "one helper per attempt");
  for (const child of helpers) assert.ok(child.exitCode !== null || child.signalCode !== null, "every helper exited before its result resolved");
}

function accepts(fixture: Fixture): number {
  return fixture.output().split("\n").filter((line) => line === "ACCEPT").length;
}

/** The bytes the fixture received on its one connection, once it reported END. */
async function received(fixture: Fixture): Promise<Buffer> {
  assert.ok(await waitFor(() => /\nEND [A-Za-z0-9+/=]*\n/u.test(fixture.output()), 10_000), "the fixture saw the connection close");
  return Buffer.from(/\nEND ([A-Za-z0-9+/=]*)\n/u.exec(fixture.output())![1]!, "base64");
}

async function fixtureImage(): Promise<{ dir: string; image: string; script: string }> {
  const dir = await canonicalDir();
  const image = path.join(dir, "fixture-a.exe");
  await fs.copyFile(process.execPath, image);
  const script = path.join(dir, "server.js");
  await fs.writeFile(script, SERVER_SCRIPT);
  return { dir, image, script };
}

const NATIVE = { skip: NOT_WINDOWS, timeout: 300_000 } as const;

test("native: the pinned process serving its own LOCAL pipe receives the fixed frames exactly once", NATIVE, async () => {
  const helpers: ChildProcess[] = [];
  const { image, script } = await fixtureImage();
  const server = await startServer(image, script);
  const powershellPath = resolveWindowsClaudePowerShell()!;
  const pin = await pinFor(server.child.pid!, await creationTicks(powershellPath, server.child.pid!), image);
  let authorized = 0;
  const transport = nativeTransport(helpers);
  const result = await transport.sendOnce({
    pin,
    candidate: { SessionId: SESSION, Endpoint: server.pipe, Token: TOKEN },
    content: CONTENT,
    authorize: (pinned) => { authorized += 1; return pinned.Pid === pin["Pid"] && pinned.CreatedTicks === pin["CreatedTicks"]; },
    signal: new AbortController().signal,
  });
  assert.deepEqual(result, { code: "sent-unconfirmed", disposition: "sent_unconfirmed", granted: true, bytesWritten: EXPECTED_BYTES }, JSON.stringify(result));
  assert.equal(authorized, 1);
  const bytes = await received(server);
  assert.ok(bytes.equals(encodeWindowsClaudeInboxBorrowedFrames(SESSION, TOKEN, CONTENT)!), "exactly the fixed two frames, once");
  assert.equal(accepts(server), 1, "one connection");
  assert.deepEqual(await transport.sendOnce({ pin, candidate: { SessionId: SESSION, Endpoint: server.pipe, Token: TOKEN }, content: CONTENT, authorize: () => true, signal: new AbortController().signal }),
    { code: "not-sent-consumed", disposition: "not_sent", granted: false, bytesWritten: 0 });
  assert.equal(accepts(server), 1, "no replay");
  assert.equal(server.child.exitCode, null, "the served process was never signalled");
  assertHelpersExited(helpers, 1);
});

test("native: revoked authority, a sibling server, a wrong instance, and copied or replaced images send zero bytes", NATIVE, async () => {
  const helpers: ChildProcess[] = [];
  const { dir, image, script } = await fixtureImage();
  const copy = path.join(dir, "fixture-b.exe");
  await fs.copyFile(image, copy);
  const powershellPath = resolveWindowsClaudePowerShell()!;
  const pinned = await startServer(image, script);
  const sibling = await startServer(image, script);
  const created = await creationTicks(powershellPath, pinned.child.pid!);
  const siblingCreated = await creationTicks(powershellPath, sibling.child.pid!);
  const attempt = async (pin: Record<string, string>, endpoint: string, authorize: () => unknown = () => true): Promise<WindowsClaudeInboxBorrowedTransportResult> =>
    nativeTransport(helpers).sendOnce({ pin, candidate: { SessionId: SESSION, Endpoint: endpoint, Token: TOKEN }, content: CONTENT, authorize, signal: new AbortController().signal });

  // Revoked at the write-authorization edge: the pipe was proved and opened, nothing was written.
  let calls = 0;
  const revoked = await attempt(await pinFor(pinned.child.pid!, created, image), pinned.pipe, () => { calls += 1; return false; });
  assert.deepEqual(revoked, { code: "not-sent-authority", disposition: "not_sent", granted: false, bytesWritten: 0 });
  assert.equal(calls, 1);
  assert.equal((await received(pinned)).length, 0, "zero bytes after a revoked grant");

  // A sibling from the same image serves the endpoint: the kernel peer is not the pinned process.
  calls = 0;
  const siblingResult = await attempt(await pinFor(pinned.child.pid!, created, image), sibling.pipe, () => { calls += 1; return true; });
  assert.deepEqual(siblingResult, { code: "not-sent-peer-mismatch", disposition: "not_sent", granted: false, bytesWritten: 0 });
  assert.equal(calls, 0, "authority is never asked without the exact peer");
  assert.equal((await received(sibling)).length, 0, "zero bytes to the sibling");

  // The wrong instance: the sibling's PID with the pinned creation time never opens the pipe.
  const wrongInstance = await attempt(await pinFor(sibling.child.pid!, created, image), sibling.pipe);
  assert.equal(wrongInstance.code, "not-sent-process-created");
  // A byte-identical copy is not the running image.
  assert.equal((await attempt(await pinFor(pinned.child.pid!, created, copy), pinned.pipe)).code, "not-sent-image-unbound");
  // Same-path replacement: the running image renamed away and the copy renamed into its place.
  await fs.rename(image, path.join(dir, "fixture-a-moved.exe"));
  await fs.rename(copy, image);
  const replacement = await pinFor(pinned.child.pid!, created, image);
  assert.ok(BigInt(replacement["ImageBirthTicks"]!) <= BigInt(created), "the replacement predates the process");
  assert.equal((await attempt(replacement, pinned.pipe)).code, "not-sent-image-unbound");
  assert.equal(accepts(pinned), 1, "only the revoked attempt ever connected to the pinned server");
  assert.equal(accepts(sibling), 1, "only the sibling attempt ever connected to the sibling");
  assert.equal(siblingCreated === created, false);
  assert.equal(pinned.child.exitCode, null);
  assert.equal(sibling.child.exitCode, null);
  assertHelpersExited(helpers, 5);
});

test("native: a stalled peer is one attempt with an unknown outcome and no replay", NATIVE, async () => {
  const helpers: ChildProcess[] = [];
  const { image, script } = await fixtureImage();
  const server = await startServer(image, script, "stall");
  const powershellPath = resolveWindowsClaudePowerShell()!;
  const pin = await pinFor(server.child.pid!, await creationTicks(powershellPath, server.child.pid!), image);
  const transport = nativeTransport(helpers, { writeWindowMs: 500 });
  // Larger than the pipe's buffer and never read: the one write cannot complete.
  const content = "a".repeat(65536);
  const request = (): WindowsClaudeInboxBorrowedSendRequest => ({ pin, candidate: { SessionId: SESSION, Endpoint: server.pipe, Token: TOKEN }, content, authorize: () => true, signal: new AbortController().signal });
  const result = await transport.sendOnce(request());
  assert.equal(result.disposition, "unknown", JSON.stringify(result));
  assert.ok(["unknown-timeout", "unknown-unsettled"].includes(result.code), result.code);
  assert.equal(result.granted, true);
  assert.equal(result.bytesWritten, null);
  assert.deepEqual(await transport.sendOnce(request()), { code: "not-sent-consumed", disposition: "not_sent", granted: false, bytesWritten: 0 });
  assertHelpersExited(helpers, 1);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(accepts(server), 1, "one connection, never replayed");
  assert.equal(server.child.exitCode, null, "the stalled peer was never signalled");
});

test("native: a grant that expires before the helper can use it is refused with zero bytes", NATIVE, async () => {
  const helpers: ChildProcess[] = [];
  const { image, script } = await fixtureImage();
  const server = await startServer(image, script);
  const powershellPath = resolveWindowsClaudePowerShell()!;
  const pin = await pinFor(server.child.pid!, await creationTicks(powershellPath, server.child.pid!), image);
  // The grant's window is anchored at the helper's READY time. Holding the edge for longer than
  // the window makes the expiry already past when the helper reads the grant: it must not renew it.
  const result = await nativeTransport(helpers, { writeWindowMs: 100 }).sendOnce({
    pin,
    candidate: { SessionId: SESSION, Endpoint: server.pipe, Token: TOKEN },
    content: CONTENT,
    authorize: () => {
      const until = Date.now() + 1_000;
      while (Date.now() < until) { /* a slow authority edge */ }
      return true;
    },
    signal: new AbortController().signal,
  });
  assert.deepEqual(result, { code: "not-sent-deadline", disposition: "not_sent", granted: true, bytesWritten: 0 }, JSON.stringify(result));
  assert.equal((await received(server)).length, 0, "zero bytes after an expired grant");
  assert.equal(accepts(server), 1);
  assert.equal(server.child.exitCode, null);
  assertHelpersExited(helpers, 1);
});

test("native: a pinned process that exits after READY is refused at the write edge with no write", NATIVE, async () => {
  const helpers: ChildProcess[] = [];
  const { image, script } = await fixtureImage();
  const server = await startServer(image, script);
  const powershellPath = resolveWindowsClaudePowerShell()!;
  const pin = await pinFor(server.child.pid!, await creationTicks(powershellPath, server.child.pid!), image);
  const result = await nativeTransport(helpers).sendOnce({
    pin,
    candidate: { SessionId: SESSION, Endpoint: server.pipe, Token: TOKEN },
    content: CONTENT,
    authorize: () => {
      // The owned fixture ends after READY, inside the grant window.
      server.child.kill();
      const until = Date.now() + 500;
      while (Date.now() < until) { /* let the owned fixture finish exiting */ }
      return true;
    },
    signal: new AbortController().signal,
  });
  assert.deepEqual(result, { code: "not-sent-process-exited", disposition: "not_sent", granted: true, bytesWritten: 0 }, JSON.stringify(result));
  assert.ok(await waitFor(() => server.isSettled(), 10_000), "the owned fixture exited");
  assert.doesNotMatch(server.output(), /\nEND [A-Za-z0-9+/=]+\n/u, "the fixture never received a byte");
  assertHelpersExited(helpers, 1);
});

test("native: a grant cut short at EOF on a valid base64 boundary is refused with zero bytes", NATIVE, async () => {
  const helpers: ChildProcess[] = [];
  const { image, script } = await fixtureImage();
  const server = await startServer(image, script);
  const powershellPath = resolveWindowsClaudePowerShell()!;
  const pin = await pinFor(server.child.pid!, await creationTicks(powershellPath, server.child.pid!), image);
  let cut = 0;
  const transport = nativeTransport(helpers, {
    // Test-only seam: the grant (the one stdin.end chunk) loses its last base64 quartet and its LF,
    // leaving a valid base64 prefix ("abcdef" of "abcdefghi") before EOF.
    spawn: (file, args, options) => {
      const child = nodeSpawn(file, [...args], options);
      helpers.push(child);
      const stdin = child.stdin!;
      const end = stdin.end.bind(stdin) as (chunk: Buffer) => typeof stdin;
      Object.assign(stdin, { end: (chunk: Buffer) => { cut += 1; return end(chunk.subarray(0, -5)); } });
      return child;
    },
  });
  const result = await transport.sendOnce({
    pin,
    candidate: { SessionId: SESSION, Endpoint: server.pipe, Token: TOKEN },
    content: "abcdefghi",
    authorize: () => true,
    signal: new AbortController().signal,
  });
  assert.equal(cut, 1, "exactly one grant was cut");
  assert.deepEqual(result, { code: "not-sent-grant", disposition: "not_sent", granted: true, bytesWritten: 0 }, JSON.stringify(result));
  assert.equal((await received(server)).length, 0, "zero bytes: the truncated grant was never decoded");
  assert.equal(accepts(server), 1);
  assertHelpersExited(helpers, 1);
});

test("transport: an optional absolute cutoff clamps the deadline; a reached cutoff spawns nothing", async () => {
  let clock = 10_000;
  const now = () => clock;
  const reached = scriptedSpawn({});
  assert.deepEqual(await scriptedTransport(reached.spawn, { now, expiresAt: 10_000 }).sendOnce(request()),
    { code: "not-sent-deadline", disposition: "not_sent", granted: false, bytesWritten: 0 });
  assert.equal(reached.seen.spawns, 0);
  // A cutoff earlier than now() + timeoutMs bounds the grant window: READY with less
  // than the settle margin left before the cutoff writes no grant.
  const clamped = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant: () => assert.fail("no grant past the cutoff") });
  let asked = 0;
  const result = await scriptedTransport(clamped.spawn, { now, expiresAt: clock + WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS + 50 })
    .sendOnce(request({ authorize: () => { asked += 1; return true; } }));
  assert.equal(result.code, "not-sent-deadline");
  assert.equal(clamped.seen.writes.length, 1);
  assert.equal(asked, 0, "with no write window left the caller's authority is never consulted");
  for (const bad of [{ expiresAt: Number.NaN }, { expiresAt: Number.POSITIVE_INFINITY }]) {
    assert.throws(() => createWindowsClaudeInboxBorrowedTransport({ powershellPath: PS, helperEnvironment: () => ({}), ...bad }));
  }
});

/**
 * A scripted helper that ignores `kill` until `release()`: models a helper whose
 * exit is slow, so the transport's bounded cleanup is still running.
 */
function stubbornSpawn(plan: { afterFrame?: (emit: Emit) => void; afterGrant?: (emit: Emit) => void }) {
  const seen = { spawns: 0, kills: 0, closed: false, writes: [] as Buffer[] };
  let closeNow: () => void = () => undefined;
  const spawn: WindowsClaudeInboxBorrowedTransportSpawn = () => {
    seen.spawns += 1;
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    closeNow = () => {
      if (seen.closed) return;
      seen.closed = true;
      stdout.end();
      setImmediate(() => setImmediate(() => {
        child.emit("exit", null, "SIGTERM");
        child.emit("close", null, "SIGTERM");
      }));
    };
    const emit: Emit = {
      line: (body) => { if (!seen.closed) stdout.write(`${WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_BOOT_MAGIC}${NONCE} ${body}\n`); },
      raw: (text) => { if (!seen.closed) stdout.write(text); },
      close: () => closeNow(),
    };
    Object.assign(child, { stdin, stdout, stderr, kill: () => { seen.kills += 1; return true; }, unref: () => undefined });
    stdin.on("data", (chunk: Buffer) => {
      seen.writes.push(Buffer.from(chunk));
      if (seen.writes.length === 1) plan.afterFrame?.(emit);
      else plan.afterGrant?.(emit);
    });
    setImmediate(() => child.emit("spawn"));
    return child;
  };
  return { spawn, seen, release: () => closeNow() };
}

test("transport: onAbandon reports the fixed final outcome once at abandonment while the exact helper's cleanup continues", async () => {
  // The watchdog before a grant: a proven not-sent is reported at once; the attempt
  // itself still settles only after the exact helper exits, with the same result.
  const silent = stubbornSpawn({});
  const notices: unknown[] = [];
  let noticed: () => void = () => undefined;
  const reported = new Promise<void>((resolve) => { noticed = resolve; });
  let settled = false;
  const attempt = scriptedTransport(silent.spawn, { timeoutMs: 100, cleanupMs: 60_000, onAbandon: (result) => { notices.push(result); noticed(); } })
    .sendOnce(request())
    .then((result) => { settled = true; return result; });
  await reported;
  const notSentDeadline = { code: "not-sent-deadline", disposition: "not_sent", granted: false, bytesWritten: 0 };
  assert.deepEqual(notices, [notSentDeadline]);
  assert.equal(silent.seen.kills, 1, "the exact owned helper was killed first");
  assert.equal(silent.seen.writes.length, 1, "no grant");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false, "the bounded cleanup is still waiting for the exact helper");
  silent.release();
  assert.deepEqual(await attempt, notSentDeadline);
  assert.equal(notices.length, 1);

  // A withheld authorization: reported once, even though oversized output from the
  // still-running helper later abandons again; a throwing notification changes nothing.
  const withheld = stubbornSpawn({
    afterFrame: (emit) => { emit.line(READY_BODY); setTimeout(() => emit.raw("x".repeat(600)), 20); },
    afterGrant: () => assert.fail("no grant"),
  });
  const once: unknown[] = [];
  const denied = scriptedTransport(withheld.spawn, { cleanupMs: 60_000, onAbandon: (result) => { once.push(result); throw new Error("observer fault"); } })
    .sendOnce(request({ authorize: () => false }));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(once, [{ code: "not-sent-authority", disposition: "not_sent", granted: false, bytesWritten: 0 }]);
  withheld.release();
  assert.equal((await denied).code, "not-sent-authority");
  assert.equal(withheld.seen.writes.length, 1);

  // After a grant (here: oversized output) the reported outcome is unknown.
  const flooding = stubbornSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant: (emit) => emit.raw("x".repeat(600)) });
  const after: unknown[] = [];
  const flooded = scriptedTransport(flooding.spawn, { cleanupMs: 60_000, onAbandon: (result) => after.push(result) }).sendOnce(request());
  for (const until = Date.now() + 2_000; after.length === 0 && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(after, [{ code: "unknown-no-record", disposition: "unknown", granted: true, bytesWritten: null }]);
  assert.equal(flooding.seen.writes.length, 2, "exactly one grant");
  flooding.release();
  assert.deepEqual(await flooded, after[0]);

  assert.throws(() => createWindowsClaudeInboxBorrowedTransport({ powershellPath: PS, helperEnvironment: () => ({}), onAbandon: "x" as never }));
});

test("transport: abandonment is latched before its side effects; an observer that aborts at once cannot reclassify, re-kill, re-notify, or grant", async () => {
  // Review: the pre-grant watchdog reports not-sent-deadline and the observer
  // synchronously aborts the request; the abort can no longer re-enter abandonment.
  const silent = stubbornSpawn({ afterGrant: () => assert.fail("no grant") });
  const controller = new AbortController();
  const notices: unknown[] = [];
  let noticed: () => void = () => undefined;
  const reported = new Promise<void>((resolve) => { noticed = resolve; });
  const attempt = scriptedTransport(silent.spawn, {
    timeoutMs: 100,
    cleanupMs: 60_000,
    onAbandon: (result) => { notices.push(result); controller.abort(); noticed(); },
  }).sendOnce(request({ signal: controller.signal }));
  await reported;
  const notSentDeadline = { code: "not-sent-deadline", disposition: "not_sent", granted: false, bytesWritten: 0 };
  assert.deepEqual(notices, [notSentDeadline], "exactly one notification");
  assert.equal(silent.seen.kills, 1, "exactly one kill");
  assert.equal(silent.seen.writes.length, 1, "no grant");
  silent.release();
  assert.deepEqual(await attempt, notSentDeadline, "sendOnce settles with the same result as the notification");
  assert.equal(notices.length, 1);
  assert.equal(silent.seen.kills, 1);

  // The same latch at the edge: an authorization that aborts inside itself (even returning
  // `true`) is the one cancellation, notified once, with no grant and one kill.
  const edgeAbort = new AbortController();
  const atEdge = stubbornSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant: () => assert.fail("no grant") });
  const edgeNotices: unknown[] = [];
  const declined = scriptedTransport(atEdge.spawn, { cleanupMs: 60_000, onAbandon: (result) => edgeNotices.push(result) })
    .sendOnce(request({ signal: edgeAbort.signal, authorize: () => { edgeAbort.abort(); return true; } }));
  for (const until = Date.now() + 2_000; edgeNotices.length === 0 && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(edgeNotices, [{ code: "not-sent-cancelled", disposition: "not_sent", granted: false, bytesWritten: 0 }]);
  assert.equal(atEdge.seen.kills, 1);
  atEdge.release();
  assert.equal((await declined).code, "not-sent-cancelled");
  assert.equal(atEdge.seen.writes.length, 1);
  assert.equal(edgeNotices.length, 1);

  // A withheld authorization keeps its true cause: declined with no write window left is
  // not-sent-deadline (a plain decline with time left stays not-sent-authority, above).
  let clock = 0;
  const late = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant: () => assert.fail("no grant") });
  assert.equal((await scriptedTransport(late.spawn, { now: () => clock })
    .sendOnce(request({ authorize: () => { clock = 20_000; return false; } }))).code, "not-sent-deadline");
});

test("transport: the authorization guard uses the earlier effective deadline", async () => {
  // Review: the transport's deadline is min(spawnAt + timeoutMs, expiresAt), which can be
  // earlier than a caller's fractional cutoff. A host check ending in that gap leaves no
  // write window; the guard says so, so the host's authorization is never consulted.
  let clock = 0;
  const expiresAt = 3_000.75;
  const helper = scriptedSpawn({ afterFrame: (emit) => emit.line(READY_BODY), afterGrant: () => assert.fail("no grant") });
  let hostCalls = 0;
  const result = await scriptedTransport(helper.spawn, { now: () => clock, timeoutMs: 3_000, expiresAt })
    .sendOnce(request({ authorize: (_pin, canAuthorize) => {
      assert.equal(canAuthorize(), true);
      clock = 3_000.5 - WINDOWS_CLAUDE_INBOX_BORROWED_TRANSPORT_SETTLE_MARGIN_MS - 100;
      if (!canAuthorize()) return false;
      hostCalls += 1;
      return true;
    } }));
  assert.equal(result.code, "not-sent-deadline");
  assert.equal(hostCalls, 0);
  assert.equal(helper.seen.writes.length, 1);
});
