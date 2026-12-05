/**
 * #911/#912 (Windows slice): tests for the INERT kernel-anchored
 * hook-peer-to-endpoint witness.
 *
 * Two layers, kept separate:
 *
 * - the portable layer covers the expectation, the rendered launch, the closed
 *   record classifier, and the whole prover through an injected `spawn` that
 *   yields a fake child (so the settlement, cancellation, deadline, and
 *   oversized-output rules are pinned without a process);
 * - the native layer runs the REAL launcher against a synthetic chain that this
 *   test owns end to end: a fixture daemon that creates the announced protected
 *   `LOCAL` endpoint and the pinned process, an intermediate hop, and a hook peer
 *   that this test starts and that the KERNEL (never the caller) names. Every
 *   fixture is provisioned inside the test's own `mkdtemp` directory and every
 *   spawned process is tracked by its own `ChildProcess` handle for settlement.
 *   Fixture PowerShell always travels `-EncodedCommand` with no `-File` and no
 *   `-ExecutionPolicy`; the helper itself travels the module's startup frame.
 *
 * Nothing here touches a real inbox, token, credential, or Claude install, and
 * every endpoint is a private `LOCAL` pipe this test creates.
 */
import assert from "node:assert/strict";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOT_MAGIC,
  WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_MAX_STDOUT_BYTES,
  WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_OBSERVED_EXIT,
  WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PS_ENDPOINT_LIVENESS,
  WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PIPE_INFO_BYTES,
  WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PIPE_STATE_CONNECTED,
  WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSED_EXIT,
  WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SPAWN_OPTIONS,
  buildWindowsClaudeHookDaemonWitnessLaunch,
  classifyWindowsClaudeHookDaemonWitnessExit,
  createWindowsClaudeHookDaemonWitnessFixture,
  createWindowsClaudeHookDaemonWitnessPeerCloseFixture,
  createWindowsClaudeHookDaemonWitnessProver,
  parseWindowsClaudeHookDaemonWitnessExpectation,
  type WindowsClaudeHookDaemonWitness,
  type WindowsClaudeHookDaemonWitnessFixture,
} from "../src/session-host/native-windows-claude-hook-daemon-witness";
import {
  buildWindowsClaudeCustodySupervisorEnvironment,
  resolveWindowsClaudePowerShell,
} from "../src/session-host/native-windows-claude-host-composition";

/* ------------------------------------------------------------- expectations */

const EPOCH_TICKS = 116_444_736_000_000_000n;
const PIN: Record<string, string> = {
  pid: "4321",
  createdTicks: "134408000000000000",
  imagePath: "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  imageDev: "2887430673",
  imageIno: "1125899906842624",
  imageSize: "445952",
  imageMtimeNs: "1700000000123456800",
  imageCtimeNs: "1700000000123456700",
  imageBirthTicks: "133000000000000000",
};
const PORTABLE_FIXTURE: WindowsClaudeHookDaemonWitnessFixture = createWindowsClaudeHookDaemonWitnessFixture();
const HOOK = PORTABLE_FIXTURE.hookEndpoint;
const ENDPOINT = PORTABLE_FIXTURE.daemonEndpoint;

function expectation(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { pin: { ...PIN }, hookEndpoint: HOOK, daemonEndpoint: ENDPOINT, endpointOwnerPid: 4321, maxHops: 8, ...over };
}

test("the expectation parses only a complete independent pin, two distinct endpoints, and an owner bound", () => {
  const parsed = parseWindowsClaudeHookDaemonWitnessExpectation(expectation());
  assert.ok(parsed);
  assert.equal(parsed.hookEndpoint, HOOK);
  assert.equal(parsed.daemonEndpoint, ENDPOINT);
  assert.equal(parsed.endpointOwnerPid, 4321);
  assert.equal(parsed.maxHops, 8);
  assert.equal(parsed.pin.pid, PIN.pid);
  assert.equal(parsed.pin.createdTicks, PIN.createdTicks);
  assert.equal(parsed.pin.imageIno, PIN.imageIno);
  // A pin rebuilt from the live filesystem is real work for the Windows fixture
  // only: a hard-coded Windows path is not a file on Linux or macOS, so this
  // portable case checks the shape it would carry, never the file behind it.
  const shaped = { ...PIN, imageIno: String(Number(PIN.imageIno) + 1) };
  assert.deepEqual(Object.keys(shaped).sort(), Object.keys(PIN).sort());
  assert.notEqual(parseWindowsClaudeHookDaemonWitnessExpectation(expectation({ pin: shaped })), null);
});

test("the expectation refuses any weak, mismatched, or caller-shaped field", () => {
  const refusals: unknown[] = [
    undefined,
    null,
    7,
    "pin",
    expectation({ pin: { ...PIN, pid: "0" } }),
    expectation({ pin: { ...PIN, pid: "4321.0" } }),
    expectation({ pin: { ...PIN, pid: "2147483648" } }),
    expectation({ pin: { ...PIN, pid: 4321 } }),
    expectation({ pin: { ...PIN, imagePath: "C:\\a.exe" } }),
    expectation({ pin: { ...PIN, imagePath: "C:\\Windows\\a.dll" } }),
    expectation({ pin: { ...PIN, createdTicks: "0" } }),
    expectation({ pin: { ...PIN, createdTicks: 134408000000000000 } }),
    expectation({ pin: { ...PIN, imageDev: "abc" } }),
    expectation({ pin: { ...PIN, imageIno: "0" } }),
    expectation({ pin: { ...PIN, imageSize: "0" } }),
    expectation({ pin: { ...PIN, imageMtimeNs: "0" } }),
    expectation({ pin: { ...PIN, imageCtimeNs: "-1" } }),
    expectation({ pin: { ...PIN, imageBirthTicks: "134408000000000001" } }),
    expectation({ pin: { ...PIN, imageExtra: "1" } }),
    (() => {
      const { imageIno: _dropped, ...rest } = PIN;
      return expectation({ pin: rest });
    })(),
    expectation({ hookEndpoint: HOOK.replace("\\LOCAL\\", "\\") }),
    expectation({ hookEndpoint: "\\\\.\\pipe\\LOCAL\\prg\\nested" }),
    expectation({ hookEndpoint: "\\\\.\\pipe\\LOCAL\\prg-hpw-hook\n" }),
    expectation({ hookEndpoint: "\\\\.\\pipe\\LOCAL\\." }),
    expectation({ hookEndpoint: "\\\\.\\pipe\\LOCAL\\prg-hpw-hook." }),
    expectation({ hookEndpoint: ENDPOINT }),
    expectation({ daemonEndpoint: "\\\\.\\pipe\\pipe\\prg" }),
    expectation({ endpointOwnerPid: 0 }),
    expectation({ endpointOwnerPid: -1 }),
    expectation({ endpointOwnerPid: 2 ** 31 }),
    expectation({ endpointOwnerPid: "4321" }),
    expectation({ endpointOwnerPid: undefined }),
    expectation({ maxHops: 0 }),
    expectation({ maxHops: 9 }),
    expectation({ maxHops: 2.5 }),
    expectation({ maxHops: undefined }),
    expectation({ callerPid: 99 }),
    expectation({ startedAt: 1_700_000_000_000 }),
  ];
  for (const candidate of refusals) {
    assert.equal(parseWindowsClaudeHookDaemonWitnessExpectation(candidate), null, `must refuse ${JSON.stringify(candidate)}`);
  }
});

/* ---------------------------------------------------------------- rendering */

const PS: string = resolveWindowsClaudePowerShell()
  ?? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NONCE = "0123456789abcdef0123456789abcdef";

/** The pure renderer: it takes names, and never requires or mints a fixture. */
function launch(over: Record<string, unknown> = {}) {
  return buildWindowsClaudeHookDaemonWitnessLaunch({
    powershellPath: PS,
    expectation: expectation(over),
    budgetMs: 30_000,
    nonce: NONCE,
  });
}

test("the launch travels the approved command line and one length-, hash-, and SHA-bound startup frame", () => {
  const built = launch();
  assert.deepEqual(built.args, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", built.args[4]!]);
  assert.equal(built.args.length, 5);
  assert.equal(built.file, PS);
  assert.equal(built.args.some((arg) => /-File|-ExecutionPolicy|bypass/iu.test(arg)), false);
  assert.equal(Buffer.from(built.args[4]!, "base64").toString("utf16le").includes("-Command"), false);
  assert.equal(built.source.includes("-File"), false);
  assert.match(built.source, /^[\t\n\r -~]+$/u);
  assert.ok(built.source.length <= 32 * 1024);
  const header = built.startupFrame.subarray(0, 18).toString("ascii");
  assert.match(header, /^PRG-HPW1 \d{8}\n$/u);
  assert.equal(header.slice(0, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOT_MAGIC.length), WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_BOOT_MAGIC);
  assert.equal(Number(header.slice(9, 17)), built.source.length);
  assert.equal(built.startupFrame.length, 18 + built.source.length);
  assert.equal(built.startupFrame.subarray(18).toString("ascii"), built.source);
  assert.match(built.sourceSha256, /^[0-9a-f]{64}$/u);
  const bootstrap = Buffer.from(built.args[4]!, "base64").toString("utf16le");
  for (const needle of [built.sourceSha256, String(built.source.length), "18"]) assert.ok(bootstrap.includes(needle), `bootstrap must pin ${needle}`);
});

test("the rendered helper keeps every path and endpoint out of source text and never widens an access right", () => {
  const built = launch();
  const hookSegment = HOOK.slice(HOOK.lastIndexOf("\\") + 1);
  const endpointSegment = ENDPOINT.slice(ENDPOINT.lastIndexOf("\\") + 1);
  for (const secret of ["powershell.exe", "System32", hookSegment, endpointSegment, "C:\\\\"]) {
    assert.equal(built.source.includes(secret), false, `source must not carry ${secret}`);
  }
  // The image path and both endpoints travel base64; the numeric pin travels as
  // an ordinal decimal comparison and never as a path or an endpoint.
  assert.match(built.source, /ImS '[A-Za-z0-9+/=]{16,}'/u);
  assert.equal(built.source.includes("CreateNamedPipe"), false);
  assert.equal(built.source.includes("WriteFile"), false);
  assert.equal(built.source.includes("TransceiveNamedPipe"), false);
  // The documented minimum rights and the measured kernel ABI, exactly once each.
  assert.ok(built.source.match(/0x00101000/gu)!.length >= 1);
  assert.ok(built.source.includes("0x00000080"));
  assert.ok(built.source.includes("0x00110000"));
  assert.ok(built.source.includes("'CompareObjectHandles'"));
  assert.ok(built.source.includes("'PeekNamedPipe'"));
  assert.ok(built.source.includes("'NtQueryInformationFile'"));
  assert.ok(/NtQueryInformationProcess\(\$h,92,\$b,8,\$r\)/u.test(built.source));
  assert.match(built.source, /\$Verifier=ImOpen \$PID[\s\S]*\$VerifierKey=ImSequenceKey \$Verifier[\s\S]*\$Srv=New-Object/u);
  assert.match(built.source, /\$Cur=ImOpen \$Peer[\s\S]*\$InitialPeerKey=ImSequenceKey \$Cur[\s\S]*ImRefuse 'peer-sequence-order'[\s\S]*\$HopHandles=/u);
  assert.match(built.source, /\$SeqOk=\$null -ne \$VerifierKey -and \$null -ne \$InitialPeerKey/u);
  // The endpoint liveness query is the shared fragment: the exact record length,
  // and the connected state it must report, not merely a successful query.
  assert.ok(/NtQueryInformationFile\(\$h,\$ios,\$b,40,24\)/u.test(built.source));
  assert.ok(built.source.includes(`[BitConverter]::ToUInt64($ios,8) -eq ${WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PIPE_INFO_BYTES}`));
  assert.ok(built.source.includes(`[BitConverter]::ToUInt32($b,32) -eq ${WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PIPE_STATE_CONNECTED}`));
  assert.ok(built.source.includes("function ImEndpointLive{if(ImPipeConnected $Hep)"));
  // An absent listener is not an unverified release, and a process handle that
  // fails validation after opening is released by the same checked funnel.
  assert.match(built.source, /if\(\$null -ne \$Srv\)\{\s*try\{\$Srv\.Dispose\(\)\}catch\{\$ok=\$false\}\s*if\(\$null -eq \$Safe -or -not \$Safe\.IsClosed\)\{\$ok=\$false\}\}/u);
  const open = built.source.slice(built.source.indexOf("function ImOpen"), built.source.indexOf("function ImSequenceKey"));
  assert.match(open, /\$Owned\.Add\(\$h\)[\s\S]*\$K::GetProcessId/u);
  assert.doesNotMatch(open, /CloseHandle/u);
  // The final process checks establish liveness at the earlier pipe samples.
  const pipeSample = built.source.indexOf("if((ImEndpointLive) -cne 'live')");
  assert.ok(pipeSample > built.source.lastIndexOf("ImRefuse 'changed'"));
  assert.ok(built.source.indexOf("ImRefuse 'hop-changed'") > pipeSample);
  assert.ok(built.source.lastIndexOf("ImRefuse 'daemon-object'") > pipeSample);
  assert.equal(/\b0x1f0fff\b|\bPROCESS_ALL_ACCESS\b|0x001F0FFF/u.test(built.source), false);
});

test("rendering refuses without producing a launch", () => {
  for (const input of [
    { powershellPath: "powershell.exe", expectation: expectation(), budgetMs: 30_000, nonce: NONCE },
    { powershellPath: PS, expectation: expectation({ maxHops: 9 }), budgetMs: 30_000, nonce: NONCE },
    { powershellPath: PS, expectation: expectation(), budgetMs: 0, nonce: NONCE },
    { powershellPath: PS, expectation: expectation(), budgetMs: 30_000, nonce: "0123" },
    { powershellPath: PS, expectation: expectation(), budgetMs: 30_000, nonce: "0123456789ABCDEF0123456789abcdef" },
  ]) {
    assert.throws(() => buildWindowsClaudeHookDaemonWitnessLaunch(input as never));
  }
});

/* ----------------------------------------------------------- classification */

const WIT = `PRG-HPW1 ${NONCE} WIT H=3 IMG=bound PEER=kernel OBJ=same DAEMON=same PIPE=live SEQ=ok\n`;
const OBS = `PRG-HPW1 ${NONCE} OBS H=3 IMG=bound PEER=kernel OBJ=same DAEMON=same PIPE=live SEQ=absent\n`;

function classify(record: string, code: number | null, signal: string | null = null, nonce = NONCE): WindowsClaudeHookDaemonWitness {
  return classifyWindowsClaudeHookDaemonWitnessExit({ stdout: Buffer.from(record, "ascii"), code, signal, nonce });
}

/** Narrowed view of one refusal, for assertions that do not need the witness arm. */
function refusalOf(result: WindowsClaudeHookDaemonWitness): string | undefined {
  return result.outcome === "refused" ? result.refusal : undefined;
}

test("a WIT record with the kernel sequence attested and exit 0 is the only witness", () => {
  const witness = classify(WIT, 0);
  assert.equal(witness.outcome, "witnessed");
  assert.deepEqual(witness.outcome === "witnessed" && witness.observations, {
    hops: 3,
    imageBinding: "bound",
    peer: "kernel",
    processObject: "same",
    endpointProcess: "same",
    pipes: "live",
  });
  assert.ok(Object.isFrozen(witness));
});

test("the observations without a kernel sequence are the tested `sequence-unavailable` refusal, never a witness", () => {
  assert.deepEqual(classify(OBS, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_OBSERVED_EXIT), {
    outcome: "refused",
    refusal: "sequence-unavailable",
    observations: { hops: 3, imageBinding: "bound", peer: "kernel", processObject: "same", endpointProcess: "same", pipes: "live" },
  });
  // A clock, a PID, or a raw sequence value never substitutes for the ABI.
  for (const record of [
    WIT.replace("SEQ=ok", "SEQ=4392569"),
    OBS.replace("SEQ=absent", "SEQ=4392569"),
    OBS.replace("PIPE=live", "PIPE=gone"),
    OBS.replace("H=3", "H=0"),
    OBS.replace("H=3", "H=9"),
    OBS.replace("IMG=bound", "IMG=maybe"),
    WIT.replace("PEER=kernel", "PEER=ppid"),
    WIT.replace("OBJ=same", "OBJ=pid"),
    OBS.replace("DAEMON=same", "DAEMON=name"),
    `${WIT}${WIT}`,
    WIT.replace("\n", ""),
    `${WIT}\n`,
    `PRG-HPW1 ${NONCE}\n`,
    "PRG-HPW1 zz WIT H=3 IMG=bound PEER=kernel OBJ=same DAEMON=same PIPE=live SEQ=ok\n",
  ]) {
    assert.equal(refusalOf(classify(record, 0)), "no-record", `must not classify ${JSON.stringify(record)}`);
    assert.equal(refusalOf(classify(record, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_OBSERVED_EXIT)), "no-record");
  }
  // The observed exit code belongs to the OBS record only, and vice versa.
  assert.equal(refusalOf(classify(OBS, 0)), "no-record");
  assert.equal(refusalOf(classify(OBS, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSED_EXIT)), "no-record");
  assert.equal(refusalOf(classify(WIT, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_OBSERVED_EXIT)), "no-record");
  assert.equal(refusalOf(classify(WIT, null, "SIGKILL")), "no-record");
  assert.equal(refusalOf(classify(WIT, 1)), "no-record");
  assert.equal(refusalOf(classify(WIT, 0, "x")), "no-record");
  assert.equal(refusalOf(classify(WIT, 0, "SIGTERM")), "no-record");
  assert.equal(refusalOf(classify(WIT, 0, NONCE.replace("0123456789abcdef", "ffffffffffffffff"))), "no-record");
});

test("a helper refusal needs its exact closed stage and exact refusal exit code", () => {
  for (const stage of ["peer-gone", "peer-data", "image-fingerprint", "daemon-object", "endpoint-gone", "sequence-order", "seq-changed", "hop-changed", "release", "accept", "peer-self", "peer-open", "hop-open", "hops", "pin-mismatch", "pin-created", "same-object", "daemon-open", "daemon-owner", "changed", "deadline", "unexpected"]) {
    const record = `PRG-HPW1 ${NONCE} REFUSED ${stage}\n`;
    assert.deepEqual(classify(record, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSED_EXIT), { outcome: "refused", refusal: stage });
    assert.equal(refusalOf(classify(record, 0)), "no-record");
    assert.equal(refusalOf(classify(record, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_OBSERVED_EXIT)), "no-record");
  }
  for (const stage of ["caller-asserted", "started-at", "ok", "sequence-unavailable", "cancelled", "unsettled", "", "unexpected-x"]) {
    assert.equal(refusalOf(classify(`PRG-HPW1 ${NONCE} REFUSED ${stage}\n`, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSED_EXIT)), "no-record", `stage ${stage}`);
  }
  for (const body of ["WITNESSED", "REFUSED ok", "OK", "REFUSED", "REFUSEDpeer", "REFUSED peer-gone extra", ""]) {
    assert.equal(refusalOf(classify(`PRG-HPW1 ${NONCE} ${body}\n`, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSED_EXIT)), "no-record", `body ${body}`);
  }
});

test("classification survives hostile stdout without throwing", () => {
  for (const stdout of [
    Buffer.alloc(0),
    Buffer.from([0x00, 0x01, 0x80, 0xff]),
    Buffer.from(`PRG-HPW1 ${NONCE} WIT H=3 IMG=bound PEER=kernel OBJ=same DAEMON=same PIPE=live SEQ=ok\n`, "utf16le"),
    Buffer.from("9".repeat(4096)),
  ]) {
    for (const code of [0, 1, -1, null]) {
      for (const signal of [null, "SIGTERM"]) {
        assert.equal(classifyWindowsClaudeHookDaemonWitnessExit({ stdout, code, signal, nonce: NONCE }).outcome, "refused");
      }
    }
  }
});

/* ------------------------------------------------------ prover with a fake child */

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kills = 0;
  spawned = false;
  kill(): boolean {
    this.kills += 1;
    return true;
  }

  arm(): void {
    this.spawned = true;
    queueMicrotask(() => this.emit("spawn", undefined));
  }

  finish(record: string, code: number | null, signal: string | null = null): void {
    this.stdout.end(Buffer.from(record, "ascii"));
    // `close` follows stdio EOF, exactly as it does for a real child.
    setImmediate(() => this.emit("close", code, signal));
  }
}

const fakeProver = (
  child: FakeChild,
  over: Record<string, unknown> = {},
): { readonly prove: () => Promise<WindowsClaudeHookDaemonWitness>; readonly spawns: () => number } => {
  let spawns = 0;
  const prover = createWindowsClaudeHookDaemonWitnessProver({
    powershellPath: PS,
    fixture: PORTABLE_FIXTURE,
    helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    spawn: () => {
      spawns += 1;
      return child as unknown as ChildProcess;
    },
    nonce: () => NONCE,
    timeoutMs: 5_000,
    cleanupMs: 50,
    platform: "win32",
    ...over,
  });
  return { prove: () => prover.prove(expectation()), spawns: () => spawns };
};

/** The helper source one prover actually frames for `fixture`, read from the fake child's stdin. */
async function framedSource(fixture: WindowsClaudeHookDaemonWitnessFixture): Promise<string> {
  const child = new FakeChild();
  const chunks: Buffer[] = [];
  child.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
  const prover = createWindowsClaudeHookDaemonWitnessProver({
    powershellPath: PS,
    fixture,
    helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    spawn: () => child as unknown as ChildProcess,
    nonce: () => NONCE,
    timeoutMs: 30_000,
    platform: "win32",
  });
  child.arm();
  const pending = prover.prove({ ...expectation(), hookEndpoint: fixture.hookEndpoint, daemonEndpoint: fixture.daemonEndpoint });
  await new Promise((resolve) => setTimeout(resolve, 5));
  child.finish(`PRG-HPW1 ${NONCE} REFUSED peer-gone\n`, WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_REFUSED_EXIT);
  assert.deepEqual(await pending, { outcome: "refused", refusal: "peer-gone" });
  const frame = Buffer.concat(chunks);
  assert.match(frame.subarray(0, 18).toString("ascii"), /^PRG-HPW1 \d{8}\n$/u);
  return frame.subarray(18).toString("ascii");
}

test("only the test-only peer-close fixture adds its read-only rendezvous, immediately before the final hook sample", async () => {
  // The default fixture frames exactly the pure renderer's source.
  const plain = await framedSource(PORTABLE_FIXTURE);
  assert.equal(plain, launch().source);
  assert.equal(plain.includes("$Rv"), false);
  const peerClose = createWindowsClaudeHookDaemonWitnessPeerCloseFixture();
  assert.ok(Object.isFrozen(peerClose));
  const base = buildWindowsClaudeHookDaemonWitnessLaunch({
    powershellPath: PS,
    expectation: expectation({ hookEndpoint: peerClose.hookEndpoint, daemonEndpoint: peerClose.daemonEndpoint }),
    budgetMs: 30_000,
    nonce: NONCE,
  }).source;
  const framed = await framedSource(peerClose);
  // Exactly the default source with one block inserted before the FINAL hook
  // sample: every earlier check and every later recheck is unchanged.
  const at = base.indexOf("\n$Hl=ImHookLive\n");
  assert.ok(at > 0 && base.indexOf("\n$Hl=ImHookLive\n", at + 1) < 0);
  assert.ok(framed.startsWith(base.slice(0, at)) && framed.endsWith(base.slice(at)));
  const inserted = framed.slice(at, framed.length - (base.length - at));
  assert.ok(inserted.length > 0);
  assert.ok(base.slice(0, at).lastIndexOf("ImRefuse 'changed'") > 0);
  assert.match(base.slice(0, at), /\$Sp2\[0\] -eq \$Sp\[0\]\)\)\{ImRefuse 'endpoint-gone'\}$/u);
  // One module-minted name, base64 only; read-only, identification-level, no
  // write, no server, no new native entry point, the original budget.
  const segment = peerClose.rendezvousEndpoint.slice(peerClose.rendezvousEndpoint.lastIndexOf("\\") + 1);
  assert.equal(framed.includes(segment), false);
  assert.ok(inserted.startsWith(`\n$RvEndpoint=ImS '${Buffer.from(peerClose.rendezvousEndpoint, "utf16le").toString("base64")}'\n`));
  assert.ok(inserted.includes("[IO.Pipes.NamedPipeClientStream]::new('.',$RvName,[IO.Pipes.PipeDirection]::In,"));
  assert.ok(inserted.includes("[Security.Principal.TokenImpersonationLevel]::Identification"));
  assert.ok(inserted.includes("$RvAck=($Rv.EndRead($RvRead) -eq 0)"));
  assert.match(inserted, /\$RvLeft=\[int\]\(\$Budget-\$Clock\.ElapsedMilliseconds-\d+\)/u);
  for (const forbidden of ["Write", "InOut", "Out,", "NamedPipeServerStream", "CreateFileW", "ImDef", "Start-Process", "Start-Sleep"]) {
    assert.equal(inserted.includes(forbidden), false, `rendezvous must not carry ${forbidden}`);
  }
  assert.deepEqual(
    [...new Set([...inserted.matchAll(/ImRefuse '([a-z-]+)'/gu)].map((match) => match[1]))].sort(),
    ["deadline", "endpoint", "release", "unexpected"],
  );
  // A lookalike carrying the same three names is still not an issued fixture.
  assert.throws(
    () => createWindowsClaudeHookDaemonWitnessProver({
      powershellPath: PS,
      fixture: { ...peerClose } as WindowsClaudeHookDaemonWitnessFixture,
      helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    }),
    /unissued witness fixture/u,
  );
});

test("the prover classifies a real-shaped WIT record from the exact owned child", async () => {
  const child = new FakeChild();
  const run = fakeProver(child);
  child.arm();
  const pending = run.prove();
  await new Promise((resolve) => setTimeout(resolve, 5));
  child.finish(WIT, 0);
  assert.equal((await pending).outcome, "witnessed");
  assert.equal(child.listenerCount("exit"), 0);
});

test("the prover refuses an oversized stdout and abandons the exact owned helper", async () => {
  const child = new FakeChild();
  const run = fakeProver(child);
  child.arm();
  const pending = run.prove();
  await new Promise((resolve) => setTimeout(resolve, 5));
  child.stdout.write(Buffer.from("A".repeat(WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_MAX_STDOUT_BYTES + 1)));
  child.emit("close", null, "SIGKILL");
  assert.deepEqual(await pending, { outcome: "refused", refusal: "no-record" });
  assert.equal(child.kills, 1);
});

test("cancellation kills the exact owned helper at most once and refuses `cancelled`", async () => {
  const child = new FakeChild();
  const controller = new AbortController();
  const run = fakeProver(child, { signal: controller.signal });
  child.arm();
  const pending = run.prove();
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  controller.abort();
  assert.equal(child.kills, 1);
  // Settlement is confirmed by `close`; the refusal stays the first abandonment.
  child.finish(WIT, 0);
  assert.deepEqual(await pending, { outcome: "refused", refusal: "cancelled" });
  assert.equal(child.kills, 1);
});

test("a killed helper whose `close` is never confirmed refuses `unsettled` rather than claiming settlement", async () => {
  const child = new FakeChild();
  const controller = new AbortController();
  const run = fakeProver(child, { signal: controller.signal, cleanupMs: 20 });
  child.arm();
  const pending = run.prove();
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  assert.equal(child.kills, 1);
  assert.deepEqual(await pending, { outcome: "refused", refusal: "unsettled" });
  // A late `close` cannot change an already-settled refusal.
  child.stdout.write(Buffer.from(WIT, "ascii"));
  child.emit("close", 0, null);
  assert.deepEqual(await pending, { outcome: "refused", refusal: "unsettled" });
});

test("an elapsed deadline abandons the helper and ignores whatever it emits afterwards", async () => {
  const child = new FakeChild();
  let ticks = 0;
  const run = fakeProver(child, { timeoutMs: 5_000, now: () => (ticks += 1) * 10_000 });
  child.arm();
  const pending = run.prove();
  child.finish(WIT, 0);
  assert.deepEqual(await pending, { outcome: "refused", refusal: "deadline" });
  assert.equal(child.kills, 1);
  child.finish(WIT, 0);
  assert.deepEqual(await pending, { outcome: "refused", refusal: "deadline" });
});

test("a deadline that elapsed between the two clock reads abandons the exact owned helper once", async () => {
  const child = new FakeChild();
  const controller = new AbortController();
  let reads = 0;
  const run = fakeProver(child, { signal: controller.signal, timeoutMs: 5_000, now: () => (reads += 1) * 10_000 });
  child.arm();
  const pending = run.prove();
  child.finish(WIT, 0);
  assert.deepEqual(await pending, { outcome: "refused", refusal: "deadline" });
  assert.equal(child.kills, 1);
  // A later cancellation cannot add a second kill or replace the refusal.
  controller.abort();
  assert.equal(child.kills, 1);
  assert.deepEqual(await pending, { outcome: "refused", refusal: "deadline" });
});

test("an already-aborted signal spawns nothing", async () => {
  const child = new FakeChild();
  const controller = new AbortController();
  controller.abort();
  const run = fakeProver(child, { signal: controller.signal });
  assert.deepEqual(await run.prove(), { outcome: "refused", refusal: "cancelled" });
  assert.equal(run.spawns(), 0);
});

test("a spawn failure before the process exists refuses `unavailable` without a frame", async () => {
  const child = new FakeChild();
  const prover = createWindowsClaudeHookDaemonWitnessProver({
    powershellPath: PS,
    fixture: PORTABLE_FIXTURE,
    helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    spawn: () => child as unknown as ChildProcess,
    nonce: () => NONCE,
    platform: "win32",
  });
  const pending = prover.prove(expectation());
  queueMicrotask(() => child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" })));
  assert.deepEqual(await pending, { outcome: "refused", refusal: "unavailable" });
  assert.equal(child.spawned, false);
  assert.equal(child.stdin.readableDidRead, false);
});

test("a hostile spawn result refuses `unavailable`", async () => {
  for (const result of [null, {}, { stdin: null }]) {
    const prover = createWindowsClaudeHookDaemonWitnessProver({
      powershellPath: PS,
    fixture: PORTABLE_FIXTURE,
      helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
      spawn: () => result as unknown as ChildProcess,
      nonce: () => NONCE,
      platform: "win32",
    });
    assert.deepEqual(await prover.prove(expectation()), { outcome: "refused", refusal: "unavailable" });
  }
});

test("the environment seam is read exactly once and only after the platform guard", async () => {
  let reads = 0;
  const child = new FakeChild();
  const offPlatform = createWindowsClaudeHookDaemonWitnessProver({
    powershellPath: PS,
    fixture: PORTABLE_FIXTURE,
    helperEnvironment: () => {
      reads += 1;
      return {};
    },
    nonce: () => NONCE,
    platform: "linux",
  });
  assert.deepEqual(await offPlatform.prove(expectation()), { outcome: "refused", refusal: "unavailable" });
  assert.equal(reads, 0);
  const missing = createWindowsClaudeHookDaemonWitnessProver({
    powershellPath: PS,
    fixture: PORTABLE_FIXTURE,
    helperEnvironment: () => undefined,
    spawn: () => child as unknown as ChildProcess,
    nonce: () => NONCE,
    platform: "win32",
  });
  assert.deepEqual(await missing.prove(expectation()), { outcome: "refused", refusal: "unavailable" });
  assert.equal(reads, 0);
});

test("an incoherent clock refuses without spawning, and a failing clock refuses at the deadline", async () => {
  const child = new FakeChild();
  let reads = 0;
  const incoherent = fakeProver(child, { now: () => Number.NaN });
  assert.deepEqual(await incoherent.prove(), { outcome: "refused", refusal: "unavailable" });
  assert.equal(incoherent.spawns(), 0);
  const failing = fakeProver(child, { now: () => { reads += 1; return reads === 1 ? 0 : Number.NaN; } });
  const failingPending = failing.prove();
  child.finish(WIT, 0);
  assert.deepEqual(await failingPending, { outcome: "refused", refusal: "deadline" });
  assert.equal(child.kills, 1);
});

test("an invalid expectation refuses before the platform guard and never spawns", async () => {
  const child = new FakeChild();
  let spawns = 0;
  const prover = createWindowsClaudeHookDaemonWitnessProver({
    powershellPath: PS,
    fixture: PORTABLE_FIXTURE,
    helperEnvironment: () => {
      spawns += 1;
      return {};
    },
    spawn: () => {
      spawns += 1;
      return child as unknown as ChildProcess;
    },
    platform: "linux",
  });
  for (const candidate of [undefined, expectation({ maxHops: 99 }), expectation({ endpointOwnerPid: 0 })]) {
    assert.deepEqual(await prover.prove(candidate), { outcome: "refused", refusal: "invalid-expectation" });
  }
  assert.equal(spawns, 0);
});

test("a name the fixture did not mint refuses with the valid pinned PID and never spawns", async () => {
  const child = new FakeChild();
  let spawns = 0;
  const prover = createWindowsClaudeHookDaemonWitnessProver({
    powershellPath: PS,
    fixture: PORTABLE_FIXTURE,
    helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    nonce: () => NONCE,
    spawn: () => {
      spawns += 1;
      return child as unknown as ChildProcess;
    },
  });
  // The endpoint name is swapped for an unrelated listener while the ownership
  // reference stays the valid pinned PID: the seam that binds the launch to the
  // fixture's own minted names refuses, and nothing is opened or spawned.
  const foreign = "\\\\.\\pipe\\LOCAL\\prg-hpw-" + "0".repeat(32) + "-other";
  assert.deepEqual(
    await prover.prove(expectation({ daemonEndpoint: foreign })),
    { outcome: "refused", refusal: "invalid-expectation" },
  );
  assert.deepEqual(
    await prover.prove(expectation({ hookEndpoint: foreign })),
    { outcome: "refused", refusal: "invalid-expectation" },
  );
  assert.equal(spawns, 0);
});

test("a fixture this module did not mint is rejected when the prover is created", () => {
  const lookalike = { hookEndpoint: HOOK, daemonEndpoint: ENDPOINT };
  assert.throws(
    () => createWindowsClaudeHookDaemonWitnessProver({
      powershellPath: PS,
      // The same two strings, but not an issued fixture object.
      fixture: lookalike as WindowsClaudeHookDaemonWitnessFixture,
      helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    }),
    /unissued witness fixture/u,
  );
  assert.throws(
    () => createWindowsClaudeHookDaemonWitnessProver({
      powershellPath: PS,
      fixture: undefined as unknown as WindowsClaudeHookDaemonWitnessFixture,
      helperEnvironment: () => ({ SystemRoot: "C:\\Windows" }),
    }),
    /unissued witness fixture/u,
  );
});

test("the launcher is disabled off Windows before any environment read", async () => {
  let reads = 0;
  const prover = createWindowsClaudeHookDaemonWitnessProver({
    powershellPath: PS,
    fixture: PORTABLE_FIXTURE,
    helperEnvironment: () => {
      reads += 1;
      return {};
    },
    nonce: () => NONCE,
    platform: "linux",
  });
  assert.deepEqual(await prover.prove(expectation()), { outcome: "refused", refusal: "unavailable" });
  assert.equal(reads, 0);
});

test("the spawn options are the documented allowlist", () => {
  assert.deepEqual(WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SPAWN_OPTIONS, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: false,
    shell: false,
  });
  assert.ok(Object.isFrozen(WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_SPAWN_OPTIONS));
});

/* -------------------------------------------------------------- native layer */

const native = process.platform === "win32";

const SYSTEM_ROOT = path.resolve(PS, "..", "..", "..");
const HELPER_ENV: Readonly<Record<string, string>> = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE)
  ?? Object.freeze({ SystemRoot: SYSTEM_ROOT });
const NODE_PATH = process.execPath;

/** One complete pin for a real file identity, in the shared pin grammar. */
async function pinFor(pid: number, created: string, image: string): Promise<Record<string, string>> {
  const info = await stat(image, { bigint: true });
  return {
    pid: String(pid),
    createdTicks: created,
    imagePath: image,
    imageDev: String(info.dev),
    imageIno: String(info.ino),
    imageSize: String(info.size),
    imageMtimeNs: String(info.mtimeNs),
    imageCtimeNs: String(info.ctimeNs),
    imageBirthTicks: String(info.birthtimeNs / 100n + EPOCH_TICKS),
  };
}

/** One tracked spawn. Settlement is asserted from this handle, never a name sweep. */
interface Fixture {
  readonly child: ChildProcess;
  readonly lines: string[];
  readonly closed: () => boolean;
  waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<string>;
}

function track(child: ChildProcess, tag: string): Fixture {
  const lines: string[] = [];
  let done = false;
  let waiting: { pattern: RegExp; resolve: (line: string) => void; reject: (error: Error) => void } | undefined;
  const failWaiting = (reason: string): void => {
    if (waiting === undefined) return;
    const { reject } = waiting;
    waiting = undefined;
    reject(new Error(`${reason} for ${tag}: ${JSON.stringify(lines).slice(0, 2_000)}`));
  };
  const consider = (line: string): void => {
    lines.push(line);
    if (waiting !== undefined && waiting.pattern.test(line)) {
      const { resolve } = waiting;
      waiting = undefined;
      resolve(line);
    }
  };
  let tail = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    tail += chunk;
    for (;;) {
      const index = tail.indexOf("\n");
      if (index < 0) break;
      consider(tail.slice(0, index).trim());
      tail = tail.slice(index + 1);
    }
  });
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => lines.push(`[${tag}:err] ${chunk.trim()}`));
  child.on("close", () => {
    done = true;
    failWaiting("closed");
  });
  child.on("error", () => failWaiting("spawn error"));
  return {
    child,
    lines,
    closed: () => done,
    waitFor: (pattern, timeoutMs = 30_000) => new Promise<string>((resolve, reject) => {
      const found = lines.find((line) => pattern.test(line));
      if (found !== undefined) return resolve(found);
      if (done) return reject(new Error(`closed before ${pattern} for ${tag}`));
      if (waiting !== undefined) return reject(new Error("one waiter at a time"));
      const timer = setTimeout(() => failWaiting(`timeout waiting for ${pattern}`), timeoutMs);
      waiting = {
        pattern,
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    }),
  };
}

const b64 = (value: string): string => Buffer.from(value, "utf16le").toString("base64");

/**
 * Approved fixture launch: the trusted System32 Windows PowerShell host with
 * `-EncodedCommand` only. No `-File`, no `-ExecutionPolicy`, no shell.
 */
function startPowerShell(source: string, tag: string): Fixture {
  const child = nodeSpawn(PS, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", b64(source)], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: false,
    shell: false,
    env: { ...HELPER_ENV },
  });
  return track(child, tag);
}

/** Shared fixture interop: the same minimum query rights the witness uses. */
const INTEROP = String.raw`
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('__TAG__'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$Mod=$Asm.DefineDynamicModule('__TAG__')
$DI=[Runtime.InteropServices.DllImportAttribute]
$DC=$DI.GetConstructor([Type[]]@([string]))
$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'),$DI.GetField('ExactSpelling'))
function ImP($tb,[string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$tb.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name,$false)))}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TA=[int[]];$TL=[long[]]
$Tb=$Mod.DefineType('DK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
ImP $Tb 'kernel32.dll' 'OpenProcess' $TI @($TN,$TF,$TN)
ImP $Tb 'kernel32.dll' 'GetProcessTimes' $TF @($TI,$TL,$TL,$TL,$TL)
ImP $Tb 'kernel32.dll' 'QueryFullProcessImageNameW' $TF @($TI,$TN,$TY,$TA)
ImP $Tb 'kernel32.dll' 'PeekNamedPipe' $TF @($TI,$TY,$TN,$TY,$TA,$TA)
ImP $Tb 'kernel32.dll' 'CreateFileW' $TI @($TY,$TN,$TN,$TI,$TN,$TN,$TI)
ImP $Tb 'kernel32.dll' 'CloseHandle' $TF @($TI)
ImP $Tb 'kernel32.dll' 'WaitForSingleObject' $TN @($TI,$TN)
$DK=$Tb.CreateType()
# PowerShell variable names are case-INSENSITIVE: a type-builder named Tn would
# silently overwrite the TN variable ([int]) and corrupt every P/Invoke signature
# that uses it, so the ntdll table's builder gets a name that cannot collide.
$Tq=$Mod.DefineType('NTQ',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
ImP $Tq 'ntdll.dll' 'NtQueryInformationFile' $TN @($TI,$TY,$TY,$TN,$TN)
$Ntq=$Tq.CreateType()
function FCreated([IntPtr]$handle){$c=$TL::new(1);$e=$TL::new(1);$k=$TL::new(1);$u=$TL::new(1);[void]$DK::GetProcessTimes($handle,$c,$e,$k,$u);[string]$c[0]}
function FImage([IntPtr]$handle){$b=$TY::new(1024);$l=$TA::new(1);$l[0]=512;if(-not $DK::QueryFullProcessImageNameW($handle,0,$b,$l)){return 'none'};[Text.Encoding]::Unicode.GetString($b,0,$l[0]*2)}
function FSettle([string]$line){try{[IO.File]::AppendAllText($Log,$line+[Environment]::NewLine)}catch{}}
`.trim();

/** Wrap one fixture body in the shared interop preamble and a reporting trap. */
function script(tag: string, body: string): string {
  return `\n$ErrorActionPreference='Stop'\ntry{\n${INTEROP.replace(/__TAG__/gu, `Hpw${tag}`)}\n${body}\n}catch{try{FSettle "${tag}ERR $($_.Exception.Message)"}catch{Write-Output "${tag}ERR $($_.Exception.Message)"}}\n`;
}

const DAEMON_BODY = String.raw`
$Endpoint=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__ENDPOINT__'))
$Node=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__NODE__'))
$ChainFile=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__CHAINFILE__'))
$Log=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__LOG__'))
$Mode='__MODE__';$Life=[int]'__LIFE__'
$Sid=[Security.Principal.SecurityIdentifier][Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$Sec=New-Object IO.Pipes.PipeSecurity
$Sec.SetAccessRuleProtection($true,$false)|Out-Null
$Sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule($Sid,'ReadWrite','Allow')))
$Listener=New-Object IO.Pipes.NamedPipeServerStream([string]::Concat('LOCAL',[char]92,$Endpoint.Substring(15)),[IO.Pipes.PipeDirection]::InOut,1,[IO.Pipes.PipeTransmissionMode]::Byte,[IO.Pipes.PipeOptions]::Asynchronous,0,0,$Sec)
$Self=$DK::OpenProcess(0x00101000,$false,$PID)
"RDY $PID $(FCreated $Self) $(FImage $Self)"
$Wait=$Listener.BeginWaitForConnection($null,$null)
if($Mode -ceq 'endpoint-closed'){$Listener.Dispose()}
# Start-Process joins -ArgumentList into a command-line STRING, so each filename
# argument is quoted here: a valid %TEMP% with a space must not split Node's argv.
$Child=Start-Process -FilePath $Node -ArgumentList @(('"'+$ChainFile+'"'),$Mode,$Life,('"'+$Log+'"')) -WindowStyle Hidden -PassThru
"MID $($Child.Id) $(FCreated $Child.Handle) $(FImage $Child.Handle)"
# The departed-intermediate case is driven HERE, through the process object this
# daemon owns, and the detached peer is retained as a wait handle BEFORE the
# intermediate ends, so its exit can be confirmed rather than inferred from a
# log line.
$DetachedPeer=[IntPtr]::Zero
if($Mode -ceq 'mid-dead'){
  $Until=[Diagnostics.Stopwatch]::StartNew();$PeerLine=$null
  while($Until.ElapsedMilliseconds -lt $Life -and $null -eq $PeerLine){
    if([IO.File]::Exists($Log)){$PeerLine=[IO.File]::ReadAllLines($Log)|Where-Object {$_ -match '^MIDPEER [1-9][0-9]*$'}|Select-Object -First 1}
    if($null -eq $PeerLine){Start-Sleep -Milliseconds 20}
  }
  if($null -eq $PeerLine -or $Child.HasExited){throw 'intermediate did not start its peer'}
  $DetachedPeer=$DK::OpenProcess(0x00101000,$false,[int]$PeerLine.Substring(8))
  if($DetachedPeer -eq [IntPtr]::Zero -or $DK::WaitForSingleObject($DetachedPeer,0) -ne 258){throw 'detached peer not held live'}
  $Child.Kill()
  if(-not $Child.WaitForExit($Life)){throw 'intermediate did not exit'}
  'MIDGONE'
}
# One bounded read on the accepted connection: a witness that wrote anything to
# the endpoint would land in this read. Polling a snapshot (PeekNamedPipe) is
# race-prone here, because the accepted instance can be gone before the next
# sample, so the daemon instead blocks in one read until data, EOF, or its own
# bounded wait expires.
$Accepted=$false;$Read=0;$Eof=$false
if($Wait.AsyncWaitHandle.WaitOne(($Life*6))){
try{[void]$Listener.EndWaitForConnection($Wait);$Accepted=$true}catch{}
if($Accepted){
try{
$Buf=[byte[]]::new(64)
$Ar=$Listener.BeginRead($Buf,0,$Buf.Length,$null,$null)
if($Ar.AsyncWaitHandle.WaitOne(($Life*4))){
$N=$Listener.EndRead($Ar)
if($N -gt 0){$Read+=$N}else{$Eof=$true}
}
}catch{$Eof=$true}
}
}
if(-not $Child.WaitForExit(($Life*6))){throw 'intermediate did not settle'}
if($DetachedPeer -ne [IntPtr]::Zero){
  try{if($DK::WaitForSingleObject($DetachedPeer,($Life*6)) -ne 0){throw 'peer did not settle'}}
  finally{if(-not $DK::CloseHandle($DetachedPeer)){throw 'peer handle did not close'}}
}
"END accepted=$Accepted read=$Read eof=$Eof"
FSettle "DAEMONSETTLE $PID"
try{$Listener.Dispose()}catch{}
`.trim();

const DECOY_BODY = String.raw`
$Endpoint=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__ENDPOINT__'))
$Hold=[int]'__HOLD__'
$Sid=[Security.Principal.SecurityIdentifier][Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$Sec=New-Object IO.Pipes.PipeSecurity
$Sec.SetAccessRuleProtection($true,$false)|Out-Null
$Sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule($Sid,'ReadWrite','Allow')))
$Listener=New-Object IO.Pipes.NamedPipeServerStream([string]::Concat('LOCAL',[char]92,$Endpoint.Substring(15)),[IO.Pipes.PipeDirection]::InOut,1,[IO.Pipes.PipeTransmissionMode]::Byte,[IO.Pipes.PipeOptions]::Asynchronous,0,0,$Sec)
$Wait=$Listener.BeginWaitForConnection($null,$null)
"DECOY $PID"
[void]$Wait.AsyncWaitHandle.WaitOne(8000)
if($Wait.IsCompleted){try{[void]$Listener.EndWaitForConnection($Wait)}catch{}}
"DECOYDONE accepted=$($Wait.IsCompleted)"
# An owned endpoint must outlive the proof: holding the accepted instance keeps
# the kernel server available while the witness verifies it.
if($Hold -gt 0){Start-Sleep -Milliseconds $Hold}
try{$Listener.Dispose()}catch{}
`.trim();

/** Substitute `__NAME__` placeholders. */
function fill(source: string, values: Readonly<Record<string, string>>): string {
  let out = source;
  for (const [name, value] of Object.entries(values)) out = out.split(`__${name}__`).join(value);
  return out;
}

/**
 * The hook peer. Node is the default so the pinned PowerShell daemon stays the
 * nearest same-image hop; PowerShell is used only by the case that pins the
 * Node intermediate, where the peer must be a different image again.
 */
/**
 * The peer-closed rendezvous state machine, embedded verbatim in the peer and
 * driven in-process by a portable test. The helper connects to the rendezvous
 * only after its own kernel accept, which need not be ordered with Node's hook
 * `connect` callback, so either arrival may come first: the first rendezvous
 * connection stays pending until the hook socket is also held, and the one-shot
 * step runs from whichever callback completes the pair. Only then is ONLY the
 * local hook socket destroyed, and only that socket's own `close` ends the
 * rendezvous connection (end of stream, no bytes) as the acknowledgement. A
 * duplicate rendezvous, or one arriving after the hook socket was lost, is
 * never acknowledged, and a hook socket lost first leaves any pending
 * rendezvous unacknowledged, so the helper can only run out of its own budget.
 */
const PEER_RENDEZVOUS_JS = `function peerRendezvous(note,settled){
  let held=null,pending=null,lost=false,started=false;
  const step=()=>{
    if(started||lost||held===null||pending===null)return;
    started=true;
    const conn=pending;
    note("PEERRV");
    held.once("close",()=>{note("PEERCLOSED");conn.destroy();settled();});
    held.destroy();
  };
  return {
    hook(sock){
      if(held!==null)return;
      held=sock;
      sock.once("close",()=>{if(!started){lost=true;note("PEERLOST");settled();}});
      step();
    },
    rendezvous(conn){
      if(pending!==null||lost){note("PEERRVREFUSED");return false;}
      pending=conn;
      step();
      return true;
    },
  };
}`;

function peerJavaScript(hook: string, mode: string, life: number, rendezvous: string | null): string {
  return `const net=require("node:net"),fs=require("node:fs");
const hook=${JSON.stringify(hook)},mode=${JSON.stringify(mode)},life=${String(life)},rendezvous=${JSON.stringify(rendezvous)},log=process.argv[4];
let reads=0,writes=0,rv=0,done=false,held=null;
const settle=(tag)=>{try{fs.appendFileSync(log,"PEERSETTLE "+process.pid+" reads="+reads+" writes="+writes+" rv="+rv+" "+tag+"\\n")}catch{}};
const note=(line)=>{try{fs.appendFileSync(log,line+" "+process.pid+"\\n")}catch{}};
// peer-closed: stay alive, holding nothing, until this test releases the peer
// after the helper has closed; the life cap below still bounds it.
let releasing=false;
const awaitRelease=()=>{releasing=true;if(fs.existsSync(log+".release")){settle("released");process.exit(0);}setTimeout(awaitRelease,20);};
${PEER_RENDEZVOUS_JS}
const pair=peerRendezvous(note,()=>{if(!releasing)awaitRelease();});
if(mode==="peer-closed"){
  // The private rendezvous. The helper connects only after its accept and the
  // pre-sample checks passed, immediately before its final hook-liveness sample.
  const server=net.createServer((conn)=>{
    conn.on("data",(chunk)=>{rv+=chunk.length;});
    conn.on("error",()=>{});
    if(pair.rendezvous(conn))server.close();
  });
  server.on("error",()=>{note("PEERRVERR");});
  server.listen(rendezvous);
}
const attempt=()=>{
  const sock=net.connect(hook);
  sock.on("connect",()=>{
    fs.appendFileSync(log,"PEERRDY "+process.pid+"\\n");
    if(mode==="peer-write"){try{writes+=sock.write("prg-probe");}catch{}}
    if(mode==="peer-closed"){
      held=sock;
      done=true;
      pair.hook(sock);
      return;
    }
    setTimeout(()=>{done=true;sock.destroy();settle("closed");process.exit(0);},life);
  });
  sock.on("data",(chunk)=>{reads+=chunk.length;});
  sock.on("error",()=>{if(!done&&held!==sock)setTimeout(attempt,50);});
};
attempt();
setTimeout(()=>{settle("life");process.exit(0);},life*6);
`;
}

/** An in-process stand-in for one Node socket: `destroy` closes it on a later turn. */
class FakeSocket extends EventEmitter {
  destroyed = false;
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    setImmediate(() => this.emit("close"));
  }
}

test("the peer-close rendezvous acknowledges only after its own hook socket closed, in either arrival order", async () => {
  type Pair = { hook: (sock: FakeSocket) => void; rendezvous: (conn: FakeSocket) => boolean };
  const make = new Function(`${PEER_RENDEZVOUS_JS}; return peerRendezvous;`)() as (note: (line: string) => void, settled: () => void) => Pair;
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const harness = () => {
    const notes: string[] = [];
    let settled = 0;
    const pair = make((line) => notes.push(line), () => { settled += 1; });
    return { notes, pair, settled: () => settled };
  };
  for (const order of ["hook-first", "rendezvous-first"] as const) {
    const run = harness();
    const hook = new FakeSocket();
    const conn = new FakeSocket();
    if (order === "hook-first") {
      run.pair.hook(hook);
      assert.equal(hook.destroyed, false, order);
      assert.equal(run.pair.rendezvous(conn), true, order);
    } else {
      assert.equal(run.pair.rendezvous(conn), true, order);
      // Pending, not refused: nothing happens until the hook socket is held.
      assert.deepEqual(run.notes, [], order);
      assert.equal(conn.destroyed, false, order);
      run.pair.hook(hook);
    }
    // Only the local hook socket is destroyed; the acknowledgement waits for
    // that socket's own close.
    assert.equal(hook.destroyed, true, order);
    assert.equal(conn.destroyed, false, order);
    assert.deepEqual(run.notes, ["PEERRV"], order);
    await turn();
    assert.equal(conn.destroyed, true, order);
    assert.deepEqual(run.notes, ["PEERRV", "PEERCLOSED"], order);
    assert.equal(run.settled(), 1, order);
    // A duplicate rendezvous is never acknowledged, and a second hook is ignored.
    const duplicate = new FakeSocket();
    assert.equal(run.pair.rendezvous(duplicate), false, order);
    run.pair.hook(new FakeSocket());
    await turn();
    assert.equal(duplicate.destroyed, false, order);
    assert.deepEqual(run.notes, ["PEERRV", "PEERCLOSED", "PEERRVREFUSED"], order);
    assert.equal(run.settled(), 1, order);
  }
  // A held hook socket lost (closed from the helper side) before any
  // rendezvous: nothing is acknowledged, and a later rendezvous is refused.
  const run = harness();
  const lost = new FakeSocket();
  run.pair.hook(lost);
  lost.emit("close");
  assert.deepEqual(run.notes, ["PEERLOST"]);
  const late = new FakeSocket();
  assert.equal(run.pair.rendezvous(late), false);
  await turn();
  assert.equal(late.destroyed, false);
  assert.equal(lost.destroyed, false);
  assert.deepEqual(run.notes, ["PEERLOST", "PEERRVREFUSED"]);
  assert.equal(run.settled(), 1);
});

/** The intermediate hop: a Node process that starts the hook peer and waits. */
function chainJavaScript(peerFile: string, mode: string, life: number): string {
  return `const cp=require("node:child_process"),fs=require("node:fs");
const mode=process.argv[2],life=Number(process.argv[3]),log=process.argv[4];
const PEER_JS=${JSON.stringify(peerFile)};
const settle=(line)=>{try{fs.appendFileSync(log,line+"\\n")}catch{}};
const finish=()=>{settle("MIDSETTLE "+process.pid);process.exit(0);};
if(mode==="no-peer"){setTimeout(finish,life*4);return}
function startPeer(){
// Detached so that ending this hop leaves the peer alive: the departed-
// intermediate case needs the kernel to still see a live hook peer.
const child=cp.spawn(process.execPath,[PEER_JS,mode,String(life),log],{stdio:"ignore",windowsHide:true,detached:true,shell:false});
settle("MIDPEER "+child.pid);
// Settlement is the child's close event (exited AND stdio settled), not a timer.
child.once("close",finish);
setTimeout(()=>{try{child.kill();}catch{}},life*5);
}
if(mode==="late-peer"){
  settle("MIDWAIT "+process.pid);
  const cutoff=performance.now()+life*5;
  const wait=()=>{
    if(fs.existsSync(log+".start")) return startPeer();
    if(performance.now()>=cutoff) return finish();
    setTimeout(wait,20);
  };
  wait();
}else{startPeer();}
`;
}

interface NativeRun {
  readonly outcome: WindowsClaudeHookDaemonWitness;
  readonly daemon: Fixture;
  readonly settle: readonly string[];
  readonly helperCloses: number;
  readonly helperKills: number;
  readonly spawns: number;
  /** peer-closed only: the settle log as it stood once the helper had closed. */
  readonly atHelperClose: readonly string[];
}

async function requireClose(closed: () => boolean, tag: string, timeoutMs = 10_000): Promise<void> {
  const cutoff = performance.now() + timeoutMs;
  while (!closed() && performance.now() < cutoff) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!closed()) throw new Error(`${tag} process close unconfirmed`);
}

/**
 * Last-resort stop for a fixture that never closed on its own. The stop is issued
 * only so the child stops; the required `close` is still asserted, so a forced
 * kill can never turn a failed natural settlement into a passing case.
 */
async function stopFixture(fixture: Fixture, tag: string): Promise<void> {
  if (!fixture.closed()) {
    try { fixture.child.kill(); } catch { /* requireClose still decides */ }
  }
  await requireClose(fixture.closed, tag);
}

/* ------------------------------------------------ listener DACL precondition */

const LISTENER_SID_LINE = "$Si=[Security.Principal.SecurityIdentifier][Security.Principal.WindowsIdentity]::GetCurrent().User.Value";
const LISTENER_HOOK_LINE = "if($null -eq $Sec){ImRefuse 'listener'}";
const LISTENER_REFUSE_LINE = "if($SecOk -ne $true){ImRefuse 'listener-security'}";

/** The exact rendered listener-security block, from its first assignment to its refusal. */
function listenerSecurityBlock(source: string): string {
  const start = source.indexOf("$Si=$null;$Sec=$null;$Raw=$null");
  const end = source.indexOf(LISTENER_REFUSE_LINE);
  assert.ok(start >= 0 && end > start, "the rendered listener-security block must exist");
  const block = source.slice(start, end + LISTENER_REFUSE_LINE.length);
  for (const anchor of [LISTENER_SID_LINE, LISTENER_HOOK_LINE]) {
    assert.equal(block.split(anchor).length, 2, `exactly one ${anchor}`);
  }
  return block;
}

test("the listener precondition checks the protected DACL structurally and never by SDDL spelling", () => {
  const block = listenerSecurityBlock(launch().source);
  assert.equal(/Sddl|-cnotmatch|-cmatch|\.Contains\(/u.test(block), false, "no textual SDDL matching");
  assert.ok(block.includes("$Sec.SetAccessRuleProtection($true,$false)"));
  assert.ok(block.includes("[Security.AccessControl.RawSecurityDescriptor]::new($Sec.GetSecurityDescriptorBinaryForm(),0)"));
  // DACL present (0x0004) and protected (0x1000), exactly one ACE, exactly that SID and mask.
  assert.ok(block.includes("($Cf -band 0x1004) -eq 0x1004"));
  assert.ok(block.includes("$Dacl.Count -eq 1"));
  assert.ok(block.includes("$Ace.SecurityIdentifier.Equals($Si)"));
  assert.ok(block.includes("[int]$Ace.AceFlags -eq 0"));
  assert.ok(block.includes("$Ace.AccessMask -eq $WantMask"));
  assert.ok(block.includes("$WantMask=[int][IO.Pipes.PipeAccessRights]::ReadWrite -bor [int][IO.Pipes.PipeAccessRights]::Synchronize"));
  assert.ok(block.includes("$Rules.Count -ne 1"));
  // Fail closed: only an explicit $true admits, and any exception refuses.
  assert.ok(block.includes("}catch{$SecOk=$false}"));
  assert.ok(block.endsWith(LISTENER_REFUSE_LINE));
  // The check gates the listener: nothing is created before it passes.
  const source = launch().source;
  assert.ok(source.indexOf(LISTENER_REFUSE_LINE) < source.indexOf("$Srv=New-Object IO.Pipes.NamedPipeServerStream"));
});

test("native: the listener DACL check admits a SID SDDL aliases and refuses every widened or foreign DACL", { skip: !native, timeout: 60_000 }, async () => {
  const block = listenerSecurityBlock(launch().source);
  // SDDL can spell a SID as an alias (LocalSystem as `SY`, a local RID 500 as
  // `LA`), which the old textual match refused. The fixed LocalSystem SID is the
  // runner-independent alias case; admission is asserted by a plain marker,
  // never by how SDDL serializes the descriptor.
  const system = "[Security.Principal.SecurityIdentifier]'S-1-5-18'";
  const reraw = "$Raw=[Security.AccessControl.RawSecurityDescriptor]::new($Sec.GetSecurityDescriptorBinaryForm(),0)";
  const cases: ReadonlyArray<readonly [string, string | null, string]> = [
    ["current", null, ""],
    ["aliased-system", system, ""],
    ["extra-everyone", null, "$Sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule([Security.Principal.SecurityIdentifier]'S-1-1-0','ReadWrite','Allow')))"],
    ["unprotected", null, "$Sec.SetAccessRuleProtection($false,$false)|Out-Null"],
    ["foreign-only", null, "[void]$Sec.RemoveAccessRule((New-Object IO.Pipes.PipeAccessRule($Si,'ReadWrite','Allow')));$Sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule([Security.Principal.SecurityIdentifier]'S-1-1-0','ReadWrite','Allow')))"],
    ["wider-rights", null, "$Sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule($Si,'FullControl','Allow')))"],
    ["extra-deny", null, "$Sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule($Si,'Write','Deny')))"],
    ["no-dacl", null, "$Raw=$null"],
  ];
  // The exact rendered block runs once per case inside one function; the only
  // insertions are an optional SID substitution right after the real SID line
  // and an optional DACL mutation right after construction.
  const checked = block
    .replace(LISTENER_SID_LINE, () => `${LISTENER_SID_LINE}\nif($null -ne $SidOf){$Si=& $SidOf}`)
    .replace(LISTENER_HOOK_LINE, () => `${LISTENER_HOOK_LINE}\nif($null -ne $Mutate){. $Mutate}`);
  const body = cases.map(([name, sid, mutate]) => {
    const sidOf = sid === null ? "$null" : `{${sid}}`;
    const after = mutate === "" ? "$null" : mutate === "$Raw=$null" ? `{${mutate}}` : `{${mutate};${reraw}}`;
    return `try{AclCase ${sidOf} ${after}|ForEach-Object{'CASE ${name} '+$_}}catch{'CASE ${name} '+$_.Exception.Message}`;
  }).join("\n");
  const source = `$ErrorActionPreference='Stop'\nfunction ImRefuse([string]$s){throw ('refused '+$s)}\n`
    + `function AclCase($SidOf,$Mutate){\n${checked}\n'admitted'}\n${body}\n'ACLDONE'\n`;
  const fixture = startPowerShell(source, "acl");
  try {
    await fixture.waitFor(/^ACLDONE$/u, 45_000);
    await requireClose(fixture.closed, "acl");
  } finally {
    await stopFixture(fixture, "acl");
  }
  const result = new Map<string, string>();
  for (const line of fixture.lines) {
    const match = /^CASE (\S+) (.*)$/u.exec(line);
    if (match !== null) result.set(match[1]!, match[2]!);
  }
  const evidence = JSON.stringify(fixture.lines);
  assert.equal(result.get("current"), "admitted", evidence);
  assert.equal(result.get("aliased-system"), "admitted", evidence);
  for (const name of ["extra-everyone", "unprotected", "foreign-only", "wider-rights", "extra-deny", "no-dacl"]) {
    assert.equal(result.get(name), "refused listener-security", `${name}: ${evidence}`);
  }
});

/**
 * The liveness fixture: it opens the announced endpoint exactly the way the
 * witness does (`FILE_READ_ATTRIBUTES` only), asks the shared query fragment
 * whether that same handle is connected, disposes ONLY the server end while its
 * process stays alive, and asks again on the same original handle.
 */
const LIVENESS_BODY = String.raw`
$Endpoint=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__ENDPOINT__'))
$Sid=[Security.Principal.SecurityIdentifier][Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$Sec=New-Object IO.Pipes.PipeSecurity
$Sec.SetAccessRuleProtection($true,$false)|Out-Null
$Sec.AddAccessRule((New-Object IO.Pipes.PipeAccessRule($Sid,'ReadWrite','Allow')))
$Listener=New-Object IO.Pipes.NamedPipeServerStream([string]::Concat('LOCAL',[char]92,$Endpoint.Substring(15)),[IO.Pipes.PipeDirection]::InOut,1,[IO.Pipes.PipeTransmissionMode]::Byte,[IO.Pipes.PipeOptions]::Asynchronous,0,0,$Sec)
$Wait=$Listener.BeginWaitForConnection($null,$null)
$Buf=[Text.Encoding]::Unicode.GetBytes($Endpoint+[char]0)
$Handle=$DK::CreateFileW($Buf,0x00000080,0,[IntPtr]::Zero,3,0x00110000,[IntPtr]::Zero)
if([long]$Handle -le 0){throw "attributes-only open failed $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"}
if(-not $Wait.AsyncWaitHandle.WaitOne(8000)){throw 'no connection'}
[void]$Listener.EndWaitForConnection($Wait)
"LIVENESS1 $(if(ImPipeConnected $Handle){'live'}else{'gone'})"
try{$Listener.Dispose()}catch{throw 'server end did not dispose'}
"LIVENESS2 $(if(ImPipeConnected $Handle){'live'}else{'gone'})"
"ALIVE $PID"
if(-not $DK::CloseHandle($Handle)){throw 'client handle did not close'}
"LIVENESSDONE $PID"
`.trim();

async function runNative(
  mode: string,
  over: {
    timeoutMs?: number;
    abortAfterMs?: number;
    pin?: "daemon" | "mid";
    /** Name an endpoint this fixture never minted, with the valid pinned PID. */
    substituteEndpoint?: boolean;
    endpointOwner?: "daemon" | "decoy";
    maxHops?: number;
    expectHelperCloses?: number;
  } = {},
): Promise<NativeRun> {
  // A disposable directory whose name carries BOTH a space and an apostrophe:
  // every fixture path must survive PowerShell source rendering and the quoted
  // Start-Process boundary unchanged, because a real %TEMP% may contain them.
  const dir = await mkdtemp(path.join(os.tmpdir(), "prg-hpw space'-"));
  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  // Both announced names come from a fixture this module minted. The only
  // substitute a caller can attempt is a name the fixture never minted, which
  // the launch seam must refuse before anything is spawned.
  // peer-closed alone uses the explicit test-only peer-close fixture, which also
  // mints the private rendezvous name its peer serves; every other case keeps
  // the default fixture and therefore the exact default helper source.
  const peerClose = mode === "peer-closed" ? createWindowsClaudeHookDaemonWitnessPeerCloseFixture() : undefined;
  const fixture: WindowsClaudeHookDaemonWitnessFixture = peerClose ?? createWindowsClaudeHookDaemonWitnessFixture();
  const hook = fixture.hookEndpoint;
  const endpoint = fixture.daemonEndpoint;
  const unminted = `\\\\.\\pipe\\LOCAL\\prg-hpw-${tag}-unminted`;
  // An owned listener that is NOT the announced endpoint (name-substitution
  // case) or the owned listener that IS (equal-image `daemon-object` case).
  const decoyOwnsAnnounced = over.endpointOwner === "decoy" && mode === "daemon-object";
  const decoyName = decoyOwnsAnnounced ? endpoint : unminted;
  const daemonEndpoint = mode === "daemon-object" || over.endpointOwner === "decoy"
    ? `\\\\.\\pipe\\LOCAL\\prg-hpw-${tag}-unused`
    : endpoint;
  const life = 4_000;
  const settlePath = path.join(dir, "settle.log");
  const settleFile = path.join(dir, "chain.js");
  const peerFile = path.join(dir, "peer.js");
  let released = peerClose === undefined;
  const releasePeer = (): void => {
    if (released) return;
    released = true;
    writeFileSync(`${settlePath}.release`, "", { flag: "wx" });
  };
  const settle = async (): Promise<string[]> => {
    try {
      return (await readFile(settlePath, "utf8")).split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
    } catch {
      return [];
    }
  };
  let daemonFixture: Fixture | undefined;
  let daemonCutoff = 0;
  let decoy: Fixture | undefined;
  let helperCloses = 0;
  let helperKills = 0;
  let spawns = 0;
  try {
    await writeFile(peerFile, peerJavaScript(hook, mode, life, peerClose?.rendezvousEndpoint ?? null), "utf8");
    await writeFile(settleFile, chainJavaScript(peerFile, mode, life), "utf8");
    const daemon = fill(script("Daemon", DAEMON_BODY), {
      ENDPOINT: b64(daemonEndpoint),
      CHAINFILE: b64(settleFile),
      NODE: b64(NODE_PATH),
      MODE: mode,
      LIFE: String(life),
      LOG: b64(settlePath),
    });
    if (over.endpointOwner === "decoy") {
      decoy = startPowerShell(fill(script("Decoy", DECOY_BODY), { ENDPOINT: b64(decoyName), HOLD: decoyOwnsAnnounced ? "6000" : "0" }), "decoy");
      await decoy.waitFor(/^DECOY \d+$/u);
    }
    daemonFixture = startPowerShell(daemon, "daemon");
    // The daemon owns the descendant waits, so it keeps its own bounded lifetime
    // even when the case has already failed.
    daemonCutoff = performance.now() + 100_000;
    const ready = await daemonFixture.waitFor(/^RDY \d+ \d+ .+$/u);
    const [, daemonPid, daemonCreated, daemonImage] = /^RDY (\d+) (\d+) (.+)$/u.exec(ready) as unknown as string[];
    const midLine = await daemonFixture.waitFor(/^MID \d+ \d+ .+$/u);
    const [, midPid, midCreated, midImage] = /^MID (\d+) (\d+) (.+)$/u.exec(midLine) as unknown as string[];
    // Wait until the chain itself is up. The peer keeps retrying its hook
    // connection, because the witness has not created the hook listener yet:
    // the witness is the only thing that can, and it starts after this point.
    let chainReady = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const lines = await settle();
      if (lines.some((line) => /^(?:MIDPEER|MIDWAIT|MIDSETTLE|ChainERR)/u.test(line))) {
        chainReady = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!chainReady) {
      throw new Error(`the chain never started: settle=${JSON.stringify(await settle())} daemon=${JSON.stringify(daemonFixture.lines).slice(0, 2_000)}`);
    }
    if (mode === "mid-dead") {
      // The daemon ends the intermediate through the process object it owns and
      // reports the departure; nothing here kills a PID from the outside.
      await daemonFixture.waitFor(/^MIDGONE$/u, 20_000);
    }
    const pinned = over.pin === "mid"
      ? await pinFor(Number(midPid), midCreated, midImage)
      : await pinFor(Number(daemonPid), daemonCreated, daemonImage);
    let pin: Record<string, string> = pinned;
    if (mode === "wrong-image") {
      pin = { ...pinned, imagePath: path.join(SYSTEM_ROOT, "System32", "cmd.exe") };
    } else if (mode === "wrong-instance") {
      pin = { ...pinned, imagePath: NODE_PATH };
    } else if (mode === "wrong-image-file") {
      // A byte-identical copy of the SAME image in this run's owned directory:
      // same bytes, different file identity. The pin keeps the running process's
      // image path but carries the copy's inode, so the walk still reaches the
      // held-file comparison and must be refused there.
      const copiedImage = path.join(dir, "copied-image.exe");
      await copyFile(PS, copiedImage);
      const copiedInode = String((await stat(copiedImage, { bigint: true })).ino);
      assert.notEqual(copiedInode, pinned.imageIno);
      pin = { ...pinned, imageIno: copiedInode };
    }
    const owner = decoyOwnsAnnounced
      ? Number(decoy!.child.pid)
      : Number(daemonPid);
    const controller = over.abortAfterMs === undefined ? undefined : new AbortController();
    let gateError: unknown;
    const prover = createWindowsClaudeHookDaemonWitnessProver({
      powershellPath: PS,
      fixture,
      helperEnvironment: () => ({ ...HELPER_ENV }),
      timeoutMs: over.timeoutMs ?? 30_000,
      ...(controller === undefined ? {} : { signal: controller.signal }),
      spawn: (file, args, options) => {
        spawns += 1;
        const child = nodeSpawn(file, [...args], options);
        const realKill = child.kill.bind(child);
        child.kill = ((signal?: NodeJS.Signals | number): boolean => {
          helperKills += 1;
          return realKill(signal);
        }) as typeof child.kill;
        child.on("close", () => { helperCloses += 1; });
        if (mode === "late-peer") {
          // The child spawn event can run only after the native witness helper
          // is born. The fixture's intermediate then starts the hook peer.
          child.once("spawn", () => {
            try { writeFileSync(`${settlePath}.start`, "", { flag: "wx" }); }
            catch (error) { gateError = error; }
          });
        }
        return child;
      },
    });
    const announced = over.substituteEndpoint === true ? unminted : endpoint;
    const [outcome] = await Promise.all([
      prover.prove({
        pin,
        hookEndpoint: hook,
        daemonEndpoint: announced,
        endpointOwnerPid: owner,
        maxHops: over.maxHops ?? 8,
      }),
      controller === undefined
        ? Promise.resolve(undefined)
        : new Promise<void>((resolve) => { setTimeout(() => { controller.abort(); resolve(); }, over.abortAfterMs); }),
    ]);
    if (gateError !== undefined) throw gateError;
    // The helper has closed (`prove` settles only on its `close`). Snapshot the
    // peer's own record first, then release it: a peer still unsettled here that
    // later settles as `released` outlived the helper's final sample.
    const atHelperClose = peerClose === undefined ? [] : await settle();
    releasePeer();
    const endLine = await daemonFixture.waitFor(/^END accepted=/u, 90_000).catch(() => "END unavailable");
    const decoyDone = decoy === undefined
      ? undefined
      : await decoy.waitFor(/^DECOYDONE accepted=(?:True|False)$/u, 30_000).catch(() => "DECOYDONE unconfirmed");
    if (!/^END accepted=/u.test(endLine)) throw new Error(`daemon never settled: ${JSON.stringify(daemonFixture.lines).slice(0, 2_000)}`);
    if (decoy !== undefined && decoyDone === "DECOYDONE unconfirmed") throw new Error("decoy never reported its listener outcome");
    // Natural closure on the success path: the daemon's `END` line follows its own
    // checked descendant waits, and its `close` follows that. No kill here.
    const expectedCloses = over.expectHelperCloses ?? 1;
    if (helperCloses !== expectedCloses) {
      throw new Error(`helper close count ${helperCloses}, expected ${expectedCloses}: spawns=${spawns}`);
    }
    await requireClose(daemonFixture.closed, "daemon");
    if (decoy !== undefined) await requireClose(decoy.closed, "decoy");
    const lines = await settle();
    return {
      outcome,
      daemon: daemonFixture,
      settle: decoyDone === undefined ? lines : [...lines, decoyDone],
      helperCloses,
      helperKills,
      spawns,
      atHelperClose,
    };
  } finally {
    // A failed peer-closed case still releases its peer so it exits on its own.
    try { releasePeer(); } catch { /* the peer's bounded life still applies */ }
    // Failure teardown must not manufacture success: the owned daemon keeps its
    // bounded lifetime to finish its own descendant waits and exit, every
    // top-level `close` is required, and an unconfirmed one fails explicitly with
    // the exact preserved directory instead of deleting evidence.
    const ownedDaemon = daemonFixture;
    const checks = await Promise.allSettled([
      (async () => {
        if (ownedDaemon === undefined) return;
        try {
          await requireClose(ownedDaemon.closed, "daemon", Math.max(0, daemonCutoff - performance.now()));
        } catch (error) {
          await stopFixture(ownedDaemon, "daemon");
          throw error;
        }
        if (!ownedDaemon.lines.some((line) => /^END accepted=/u.test(line))) {
          throw new Error(`daemon descendant settlement unconfirmed: ${JSON.stringify(ownedDaemon.lines).slice(0, 2_000)}`);
        }
      })(),
      decoy === undefined ? Promise.resolve() : stopFixture(decoy, "decoy"),
      requireClose(() => helperCloses === spawns, "helper"),
    ]);
    const failed = checks.flatMap((check) => check.status === "rejected" ? [check.reason] : []);
    if (failed.length !== 0) {
      throw new AggregateError(failed, `fixture teardown unconfirmed; preserved ${dir}: ${failed.map(String).join("; ")}`);
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

test("native: the kernel names the peer, binds the pinned image, proves the endpoint process, and orders the chain monotonically", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("normal");
  assert.equal(run.outcome.outcome, "witnessed", JSON.stringify(run.outcome));
  assert.deepEqual((run.outcome as { observations: unknown }).observations, {
    hops: 3,
    imageBinding: "bound",
    peer: "kernel",
    processObject: "same",
    endpointProcess: "same",
    pipes: "live",
  });
  // Zero user-message bytes on both pipes: the endpoint server accepted the
  // witness's connection and read nothing from it, and the hook peer never
  // received or sent anything.
  const end = run.daemon.lines.find((line) => /^END accepted=True/u.test(line)) ?? "";
  assert.match(end, /read=0 eof=True/u);
  assert.match(run.settle.find((line) => line.startsWith("PEERSETTLE")) ?? "", /reads=0 writes=0/u);
  // Settlement: the whole owned chain exited on its own, and the helper closed.
  assert.ok(run.settle.some((line) => line.startsWith("MIDSETTLE")));
  assert.ok(run.settle.some((line) => line.startsWith("DAEMONSETTLE")));
  assert.equal(run.daemon.closed(), true);
  assert.equal(run.helperCloses, 1);
  assert.equal(run.helperKills, 0);
});

test("native: a hook peer born after the witness helper refuses the kernel sequence bound", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("late-peer");
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "peer-sequence-order" });
  assert.ok(run.daemon.lines.some((line) => /^END accepted=False read=0/u.test(line)), "the endpoint was not opened");
  assert.match(run.settle.find((line) => line.startsWith("PEERSETTLE")) ?? "", /reads=0 writes=0/u);
  assert.equal(run.daemon.closed(), true);
  assert.equal(run.helperCloses, 1);
  assert.equal(run.helperKills, 0);
});

test("native: a peer that closed only its pipe while still running refuses `peer-gone`, never a live PID", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("peer-closed");
  const evidence = JSON.stringify({ settle: run.settle, atHelperClose: run.atHelperClose, daemon: run.daemon.lines });
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "peer-gone" }, evidence);
  // One exact tracked peer: the process the intermediate started is the one that
  // connected, met the rendezvous, closed its local socket, and settled.
  const midPeer = /^MIDPEER (\d+)$/u.exec(run.settle.find((line) => line.startsWith("MIDPEER ")) ?? "")?.[1];
  assert.ok(midPeer !== undefined, evidence);
  for (const tag of ["PEERRDY", "PEERRV", "PEERCLOSED"]) {
    assert.deepEqual(run.settle.filter((line) => line.startsWith(`${tag} `)), [`${tag} ${midPeer}`], `${tag}: ${evidence}`);
  }
  for (const tag of ["PEERRVREFUSED", "PEERRVERR", "PEERLOST"]) {
    assert.equal(run.settle.some((line) => line.startsWith(`${tag} `)), false, `${tag}: ${evidence}`);
  }
  // The helper met the rendezvous only after accepting the connection and
  // passing its pre-sample checks (the endpoint was opened and nothing was read
  // from it), and the peer closed only
  // after that, so the `peer-gone` above is the final sample, not an early race.
  assert.ok(run.daemon.lines.some((line) => /^END accepted=True read=0 eof=True$/u.test(line)), evidence);
  const order = ["PEERRDY", "PEERRV", "PEERCLOSED", "PEERSETTLE"].map((tag) => run.settle.findIndex((line) => line.startsWith(`${tag} `)));
  assert.deepEqual([...order].sort((a, b) => a - b), order, evidence);
  // Still running at the sample: the helper had closed while the peer was still
  // unsettled, and the peer settled only on the release issued after that close.
  assert.ok(run.atHelperClose.includes(`PEERCLOSED ${midPeer}`), evidence);
  assert.equal(run.atHelperClose.some((line) => line.startsWith("PEERSETTLE ")), false, evidence);
  assert.deepEqual(
    run.settle.filter((line) => line.startsWith("PEERSETTLE ")),
    [`PEERSETTLE ${midPeer} reads=0 writes=0 rv=0 released`],
    evidence,
  );
  assert.equal(run.daemon.closed(), true);
  assert.equal(run.helperCloses, 1);
  assert.equal(run.helperKills, 0);
});

test("native: a peer that queued bytes refuses `peer-data` and never reads them", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("peer-write");
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "peer-data" });
  assert.equal(run.helperCloses, 1);
});

test("native: a departed intermediate refuses closed", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("mid-dead");
  assert.equal(run.outcome.outcome, "refused");
  const refusal = run.outcome.outcome === "refused" ? run.outcome.refusal : "witnessed";
  assert.ok(["hop-open", "hop-live", "hop-changed", "peer-open"].includes(refusal), `${JSON.stringify(run.outcome)} settle=${JSON.stringify(run.settle)}`);
  assert.equal(run.helperCloses, 1);
  // The daemon confirmed both descendants: the intermediate it owns exited, and
  // the detached peer was waited on through a retained handle.
  assert.ok(run.daemon.lines.some((line) => /^MIDGONE$/u.test(line)), JSON.stringify(run.daemon.lines));
});

test("native: an image outside the chain refuses `hops` and never widens the walk", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("wrong-image", { maxHops: 2 });
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "hops" });
  assert.equal(run.helperCloses, 1);
});

test("native: a byte-identical different image file refuses `image-fingerprint`", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("wrong-image-file");
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "image-fingerprint" });
  assert.equal(run.helperCloses, 1);
});

test("native: the nearest same-image hop that is not the pinned instance refuses `pin-mismatch`", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("wrong-instance");
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "pin-mismatch" });
  assert.equal(run.helperCloses, 1);
});

test("native: an endpoint the fixture did not mint is never opened, whatever PID claims it", { skip: !native, timeout: 180_000 }, async () => {
  // The request carries the VALID pinned daemon PID, so a PID-membership rule
  // would wave this through; the seam that binds the launch to the fixture's own
  // minted names is what refuses, and the unrelated listener is never touched.
  const run = await runNative("normal", { endpointOwner: "decoy", substituteEndpoint: true, expectHelperCloses: 0 });
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "invalid-expectation" });
  assert.equal(run.spawns, 0);
  assert.ok(run.settle.includes("DECOYDONE accepted=False"), JSON.stringify(run.settle));
});

test("native: a distinct owned endpoint process refuses `daemon-object` even with the image bound", { skip: !native, timeout: 180_000 }, async () => {
  // The endpoint is owned by a SECOND owned Windows PowerShell process — the
  // same image as the pinned daemon — so this is not an image difference: the
  // kernel must still refuse to call that server the daemon's process object.
  const run = await runNative("daemon-object", { endpointOwner: "decoy" });
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "daemon-object" });
  assert.ok(run.settle.includes("DECOYDONE accepted=True"), JSON.stringify(run.settle));
  assert.equal(run.helperCloses, 1);
});

test("native: a departed endpoint refuses `daemon-open`", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("endpoint-closed");
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "daemon-open" });
  assert.equal(run.helperCloses, 1);
});

test("native: the endpoint's own handle reports gone once its server end closes while the server lives", { skip: !native, timeout: 180_000 }, async () => {
  const fixture = createWindowsClaudeHookDaemonWitnessFixture();
  const dir = await mkdtemp(path.join(os.tmpdir(), "prg-hpw-"));
  let live: Fixture | undefined;
  try {
    const body = fill(
      `${WINDOWS_CLAUDE_HOOK_DAEMON_WITNESS_PS_ENDPOINT_LIVENESS}\n${LIVENESS_BODY}`,
      { ENDPOINT: b64(fixture.daemonEndpoint), NT: "$Ntq" },
    );
    live = startPowerShell(script("Live", body), "live");
    // The same query fragment the helper runs, on the same attributes-only
    // handle: connected while both ends are open...
    assert.equal(await live.waitFor(/^LIVENESS1 live$/u, 30_000), "LIVENESS1 live");
    // ...and gone on that ORIGINAL handle after only the server end is disposed,
    // while the server process is still alive and reporting.
    assert.equal(await live.waitFor(/^LIVENESS2 gone$/u, 30_000), "LIVENESS2 gone");
    // The server process itself performs and reports the second query. Whether
    // Node has already observed its close is not evidence about sample time.
    assert.ok(await live.waitFor(/^ALIVE \d+$/u, 10_000).then(() => true).catch(() => false));
    assert.equal(await live.waitFor(/^LIVENESSDONE \d+$/u, 10_000).then((line) => /^LIVENESSDONE/u.test(line)).catch(() => false), true);
    await requireClose(live.closed, "liveness");
  } finally {
    if (live !== undefined) {
      await stopFixture(live, `liveness (${dir})`);
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("native: cancellation kills the exact owned helper once and settlement is confirmed", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("normal", { abortAfterMs: 400 });
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "cancelled" });
  assert.equal(run.helperCloses, 1);
  assert.equal(run.helperKills, 1);
});

test("native: no connection inside the budget refuses `accept` and settles", { skip: !native, timeout: 180_000 }, async () => {
  const run = await runNative("no-peer", { timeoutMs: 12_000 });
  assert.deepEqual(run.outcome, { outcome: "refused", refusal: "accept" });
  assert.equal(run.helperCloses, 1);
});
