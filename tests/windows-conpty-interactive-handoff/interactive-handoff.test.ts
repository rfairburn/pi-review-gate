/**
 * Directed tests for the inert directed interactive ConPTY bridge
 * (`src/session-host/windows-conpty-interactive-handoff.ts`).
 *
 * Deliberately NOT a top-level suite file: `npm run test:run` and the Windows
 * coverage manifest only see `tests/*.test.ts`; the parent registers cases.
 * Run explicitly after `npm run build:test`:
 *
 *   node --test dist-test/tests/windows-conpty-interactive-handoff/interactive-handoff.test.js
 *
 * The portable cases exercise the terminal frame codec, the control and record
 * grammars, the classifier (readiness is never inferred, a written grant
 * without a verdict is `uncertain`), the renderer, script hygiene (including
 * PowerShell's case-insensitive variable collisions), and inertness. The
 * Windows cases run the REAL native chain on owned synthetic processes only:
 * a trusted System32 PowerShell helper, an inert synthetic wrapper on an owned
 * inbox pseudoconsole, its persistent synthetic interactive client, and (one
 * scenario) a terminal impostor. They use a random synthetic locator that
 * names nothing, launch no provider, touch no configuration, daemon, or file,
 * and verify their own settlement from the helper's kernel facts. The one
 * process the tests start themselves is an unrelated sentinel (plain Node,
 * hidden), which they own, observe alive after a detach, and end by its exact
 * handle.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS } from "../../src/session-host/native-windows-claude-attach-selector-commitment";
import { resolveTrustedSystemPowerShell } from "../../src/session-host/network/peer-state-windows-permissions";
import {
  WINDOWS_CONPTY_INTERACTIVE_BOOTSTRAP_TEMPLATE,
  WINDOWS_CONPTY_INTERACTIVE_BOOT_FAIL_MIN,
  WINDOWS_CONPTY_INTERACTIVE_BURST_LINES,
  WINDOWS_CONPTY_INTERACTIVE_CLIENT_ARGS,
  WINDOWS_CONPTY_INTERACTIVE_CLIENT_TAG_BASE,
  WINDOWS_CONPTY_INTERACTIVE_CLIENT_TEMPLATE,
  WINDOWS_CONPTY_INTERACTIVE_EXIT,
  WINDOWS_CONPTY_INTERACTIVE_FRAME,
  WINDOWS_CONPTY_INTERACTIVE_IN_MAX,
  WINDOWS_CONPTY_INTERACTIVE_PROGRESS_ORDER,
  WINDOWS_CONPTY_INTERACTIVE_SOURCE_TEMPLATE,
  WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX,
  WINDOWS_CONPTY_INTERACTIVE_TERMINAL_IMPOSTOR_TEMPLATE,
  WINDOWS_CONPTY_INTERACTIVE_WRAPPER_TEMPLATE,
  WINDOWS_CONPTY_INTERACTIVE_WRITE_BOUND,
  buildWindowsConptyInteractiveLaunch,
  classifyWindowsConptyInteractiveExit,
  createWindowsConptyInteractiveFrameDecoder,
  encodeWindowsConptyInteractiveTerminalFrame,
  parseWindowsConptyInteractiveRecord,
  startWindowsConptyInteractiveBridge,
  windowsConptyInteractiveAck,
  windowsConptyInteractiveClientTag,
  windowsConptyInteractiveControlFrame,
  windowsConptyInteractiveResizePayload,
  windowsConptyInteractiveTermProof,
  type WindowsConptyInteractiveClientReport,
  type WindowsConptyInteractiveDecision,
  type WindowsConptyInteractiveExit,
  type WindowsConptyInteractiveOwner,
  type WindowsConptyInteractivePty,
  type WindowsConptyInteractiveReady,
  type WindowsConptyInteractiveReceipt,
  type WindowsConptyInteractiveRunOptions,
  type WindowsConptyInteractiveScenario,
} from "../../src/session-host/windows-conpty-interactive-handoff";

const NONCE = "0123456789abcdef0123456789abcdef";
const PIPE = `prg-ihb1-c-${"ab".repeat(16)}`;
const TPIPE = `prg-ihb1-t-${"cd".repeat(16)}`;
const LOCATOR = "c0ffee".repeat(10) + "c0ff";
const TOKEN = "fedcba9876543210fedcba9876543210";
const CHALLENGE = "00112233445566778899aabbccddeeff";
const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NODE = "C:\\Program Files\\nodejs\\node.exe";
const REPO = typeof __dirname === "string" ? join(__dirname, "..", "..", "..") : process.cwd();
/** Attempt deadline (helper spawn through client resume) for the real cases; latency is measured, not bought. */
const ATTEMPT_DEADLINE_MS = 10_000;
/** The held attach coordinator's measured bounded route read (two per attempt: mint and commit). */
const MODELLED_ROUTE_READ_MS = 900;
const ROUTE_READS = 2;

/* ------------------------------------------------------------ portable */

test("derivations: ack, client tag, and terminal proof are deterministic, domain-separated, and in range", () => {
  assert.match(windowsConptyInteractiveAck(NONCE, LOCATOR), /^[0-9a-f]{16}$/u);
  assert.notEqual(windowsConptyInteractiveAck(NONCE, LOCATOR), windowsConptyInteractiveAck("f".repeat(32), LOCATOR));
  const tag = windowsConptyInteractiveClientTag(LOCATOR);
  assert.ok(tag >= WINDOWS_CONPTY_INTERACTIVE_CLIENT_TAG_BASE && tag < WINDOWS_CONPTY_INTERACTIVE_CLIENT_TAG_BASE + 0x0100_0000);
  const proof = windowsConptyInteractiveTermProof(NONCE, CHALLENGE);
  assert.match(proof, /^[0-9a-f]{16}$/u);
  assert.equal(proof, windowsConptyInteractiveTermProof(NONCE, CHALLENGE));
  assert.notEqual(proof, windowsConptyInteractiveTermProof(NONCE, "f".repeat(32)), "bound to Node's terminal-only challenge");
  assert.notEqual(proof, windowsConptyInteractiveTermProof("f".repeat(32), CHALLENGE), "bound to the attempt nonce");
  assert.notEqual(proof, windowsConptyInteractiveAck(NONCE, CHALLENGE), "the terminal proof is domain-separated from the locator ack");
});

test("terminal frames: typed, bounded, incremental; oversized or unknown frames are refused", () => {
  const hello = encodeWindowsConptyInteractiveTerminalFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.hello, Buffer.from(`${NONCE} ${CHALLENGE}`));
  assert.equal(hello[0], 0x48);
  assert.equal(hello[1]! * 256 + hello[2]!, 65);
  assert.deepEqual([...encodeWindowsConptyInteractiveTerminalFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.detach)], [0x44, 0, 0]);
  assert.deepEqual([...windowsConptyInteractiveResizePayload(300, 40)], [1, 44, 0, 40]);
  assert.throws(() => windowsConptyInteractiveResizePayload(0, 24));
  assert.throws(() => windowsConptyInteractiveResizePayload(80, 301));
  assert.throws(() => windowsConptyInteractiveResizePayload(80.5, 24));
  assert.throws(() => encodeWindowsConptyInteractiveTerminalFrame(0x58, Buffer.alloc(1)), "unknown type");
  assert.throws(() => encodeWindowsConptyInteractiveTerminalFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.input, Buffer.alloc(WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX + 1)));
  const decoder = createWindowsConptyInteractiveFrameDecoder();
  const out = encodeWindowsConptyInteractiveTerminalFrame(WINDOWS_CONPTY_INTERACTIVE_FRAME.output, Buffer.from("\u001b[32mhi"));
  const both = Buffer.concat([out, out]);
  assert.deepEqual(decoder.push(both.subarray(0, 2)), []);
  assert.deepEqual(decoder.push(both.subarray(2, 9)), []);
  const frames = decoder.push(both.subarray(9));
  assert.equal(frames.length, 2);
  assert.equal(frames[1]!.payload.toString(), "\u001b[32mhi");
  assert.equal(decoder.pending, 0);
  const bad = createWindowsConptyInteractiveFrameDecoder();
  assert.throws(() => bad.push(Buffer.from([0x4f, 0x10, 0x01])), "a length above the bound is refused before any payload");
  assert.throws(() => bad.push(out), "a failed decoder stays failed");
});

test("control frames: the private handoff's closed grammar, literal values only", () => {
  assert.equal(windowsConptyInteractiveControlFrame({ kind: "locator", nonce: NONCE, locator: LOCATOR }), `LOC ${NONCE} ${LOCATOR}\n`);
  assert.equal(windowsConptyInteractiveControlFrame({ kind: "grant", nonce: NONCE, clientPid: "42", clientCreation: "134408589680607093", token: TOKEN }),
    `GRANT ${NONCE} seq=1 pid=42 ct=134408589680607093 token=${TOKEN}\n`);
  assert.equal(windowsConptyInteractiveControlFrame({ kind: "veto", nonce: NONCE }), `VETO ${NONCE} seq=1\n`);
  for (const render of [
    () => windowsConptyInteractiveControlFrame({ kind: "locator", nonce: NONCE, locator: `${LOCATOR}\nVETO` }),
    () => windowsConptyInteractiveControlFrame({ kind: "grant", nonce: NONCE, clientPid: "0", clientCreation: "1", token: TOKEN }),
    () => windowsConptyInteractiveControlFrame({ kind: "grant", nonce: NONCE, clientPid: "1", clientCreation: "1", token: LOCATOR }),
    () => windowsConptyInteractiveControlFrame({ kind: "cancel", nonce: "x" }),
  ]) assert.throws(render);
});

test("record grammar is closed: nonce, tag, exact progress facts, typed proof/challenge, and a single proven resume", () => {
  assert.deepEqual(parseWindowsConptyInteractiveRecord(`PRG-IHB1 ${NONCE} TERM peer=12 proof=${"a".repeat(16)} sc=${"b".repeat(16)} t=5.250`, NONCE),
    { tag: "TERM", facts: { peer: "12", proof: "a".repeat(16), sc: "b".repeat(16), t: "5.250" } });
  assert.deepEqual(parseWindowsConptyInteractiveRecord(`PRG-IHB1 ${NONCE} RESUMED pid=12 creation=34 prev=1 count=1 t=6`, NONCE)?.tag, "RESUMED");
  const refused = [
    `PRG-IHB1 ${"f".repeat(32)} BOOT t=1`,
    `PRG-IHB1 ${NONCE} TERM peer=12 proof=${"a".repeat(32)} sc=${"b".repeat(16)} t=1`,
    `PRG-IHB1 ${NONCE} TERM peer=12 proof=${"A".repeat(16)} sc=${"b".repeat(16)} t=1`,
    `PRG-IHB1 ${NONCE} TERM peer=0 proof=${"a".repeat(16)} sc=${"b".repeat(16)} t=1`,
    `PRG-IHB1 ${NONCE} TERM peer=12 proof=${"a".repeat(16)} t=1`,
    `PRG-IHB1 ${NONCE} RESUMED pid=12 creation=34 prev=2 count=1 t=6`,
    `PRG-IHB1 ${NONCE} RESUMED pid=12 creation=34 prev=1 count=2 t=6`,
    `PRG-IHB1 ${NONCE} RESUMED pid=12 creation=34 t=6`,
    `PRG-IHB1 ${NONCE} TBOUND t=1 sc=${"b".repeat(16)}`,
    `PRG-IHB1 ${NONCE} CLIENT pid=12 creation=34 t=5 locator=${"a".repeat(20)}`,
    `PRG-IHB1 ${NONCE} OUTPUT t=1`,
    `PRG-IHB1 ${NONCE} TPIPE imp=12 t=1`,
    `PRG-IHB1 ${NONCE} TPIPE impct=34 t=1`,
    `PRG-IHB1 ${NONCE} TPIPE imp=0 impct=34 t=1`,
    `PRG-IHB1 ${NONCE} HELD pid=12 creation=34 imp=5 impct=6 t=1`,
  ];
  for (const line of refused) assert.equal(parseWindowsConptyInteractiveRecord(line, NONCE), undefined, line);
  assert.deepEqual(parseWindowsConptyInteractiveRecord(`PRG-IHB1 ${NONCE} TPIPE imp=12 impct=34 t=2`, NONCE)?.facts, { imp: "12", impct: "34", t: "2" },
    "a held impostor is named on TPIPE with its exact identity");
});

const settledFacts = { jobEmpty: "1", supEmpty: "1", pipeClosed: "1", pipeIoSettled: "1", termClosed: "1", termIoSettled: "1", pcClosed: "1", ptyEof: "1", handlesClosed: "1", procsSignalled: "1" };

function launchFacts(): Record<string, string> {
  return {
    conpty: "system", pipeInherit: "0", termInherit: "0", acquired: "1", parentPid: "777", parentHeld: "1",
    wrapPid: "4242", wrapCt: "134408589680607093", wrapOutsideJob: "1", peerPid: "4242", peerSame: "1", peerCtMatch: "1",
    termPeerPid: "777", termPeerSame: "1", termPeerCt: "1", termProof: "a".repeat(16), termSc: "b".repeat(16), termBound: "1",
    jobRemote: "1", jobRemoteClosed: "1", locSent: "1", clientSuspendCount: "1", clientSuspendEdge: "1", clientCmdline: "1", clientAdmitted: "1",
    clientPid: "4343", clientCt: "134408589690000000", controlSealed: "1", decision: "grant",
    clientResumeAttempted: "1", clientResumePrev: "1", resumed: "1", resumeCount: "1", bye: "1", wrapEof: "1", wrapExit: "0",
    supJob: "1", wrapSupervised: "1", clientSupFree: "1", termWriteOk: "1",
    ...settledFacts,
    t_boot: "1100.5", t_tpipe: "1200", t_held: "1300", t_peer: "1400", t_term: "1410", t_tbound: "1420", t_located: "1450",
    t_client: "1500", t_granted: "1510", t_resumed: "1520",
  };
}
const detachedFacts = (): Record<string, string> => ({ kind: "detached", stage: "settled", ...launchFacts(), detach: "1", clientTerminated: "1" });
const exitedFacts = (): Record<string, string> => ({ kind: "exited", stage: "settled", ...launchFacts(), clientOperand: "1", drained: "1" });

function progressFor(f: Record<string, string>, upTo: number): string[] {
  return [
    `PRG-IHB1 ${NONCE} BOOT t=${f.t_boot}`,
    `PRG-IHB1 ${NONCE} TPIPE ${f.impPid === undefined ? "" : `imp=${f.impPid} impct=${f.impCt} `}t=${f.t_tpipe}`,
    `PRG-IHB1 ${NONCE} HELD pid=${f.wrapPid} creation=${f.wrapCt} t=${f.t_held}`,
    `PRG-IHB1 ${NONCE} PEER pid=${f.peerPid} t=${f.t_peer}`,
    `PRG-IHB1 ${NONCE} TERM peer=${f.termPeerPid} proof=${f.termProof} sc=${f.termSc} t=${f.t_term}`,
    `PRG-IHB1 ${NONCE} TBOUND t=${f.t_tbound}`,
    `PRG-IHB1 ${NONCE} LOCATED t=${f.t_located}`,
    `PRG-IHB1 ${NONCE} CLIENT pid=${f.clientPid} creation=${f.clientCt} t=${f.t_client}`,
    `PRG-IHB1 ${NONCE} GRANTED t=${f.t_granted}`,
    `PRG-IHB1 ${NONCE} RESUMED pid=${f.clientPid} creation=${f.clientCt} prev=${f.clientResumePrev} count=${f.resumeCount} t=${f.t_resumed}`,
  ].slice(0, upTo);
}

function transcript(progress: readonly string[], facts: Record<string, string | undefined>): string {
  const body = Object.entries(facts).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join(" ");
  return progress.map((line) => `${line}\n`).join("") + `PRG-IHB1 ${NONCE} FINAL ${body}\n`;
}

function classify(stdout: string, code: number | null, extra: Partial<WindowsConptyInteractiveExit> = {}): WindowsConptyInteractiveReceipt {
  return classifyWindowsConptyInteractiveExit({
    stdout: Buffer.from(stdout, "ascii"), code, signal: null, nonce: NONCE, spawnAtMs: 1000, secrets: [LOCATOR, TOKEN, CHALLENGE], ...extra,
  });
}

const LIVE = { grantSent: true, decision: "grant" as const, ready: true, detachSent: true, locatorSent: true, terminalDrained: true };

test("classifier: `detached` needs the full ordered launch, Node's accepted readiness, its exact detach, and settlement", () => {
  const f = detachedFacts();
  const exit = WINDOWS_CONPTY_INTERACTIVE_EXIT.detached;
  const ok = classify(transcript(progressFor(f, 10), f), exit, LIVE);
  assert.equal(ok.kind, "detached", ok.nodeRefusal);
  assert.equal(ok.timing.resumedMs, 520);
  const mutations: Array<[string, string, Partial<WindowsConptyInteractiveExit>]> = [
    ["Node never accepted readiness", transcript(progressFor(f, 10), f), { ...LIVE, ready: false }],
    ["Node never sent the detach", transcript(progressFor(f, 10), f), { ...LIVE, detachSent: false }],
    ["Node noted a refusal", transcript(progressFor(f, 10), f), { ...LIVE, nodeRefusal: "term-closed" }],
    ["no grant written", transcript(progressFor(f, 10), f), { ...LIVE, grantSent: false }],
    ["missing RESUMED", transcript(progressFor(f, 9), f), LIVE],
    ["missing TBOUND", transcript([...progressFor(f, 5), ...progressFor(f, 10).slice(6)], f), LIVE],
    ["locator without a bound terminal", transcript(progressFor(f, 10), { ...f, termBound: undefined }), LIVE],
    ["terminal peer not the held parent object", transcript(progressFor(f, 10), { ...f, termPeerSame: "0" }), LIVE],
    ["terminal peer creation differs", transcript(progressFor(f, 10), { ...f, termPeerCt: "0" }), LIVE],
    ["terminal peer is not the parent", transcript(progressFor({ ...f, termPeerPid: "9" }, 10), { ...f, termPeerPid: "9" }), LIVE],
    ["TERM proof differs from FINAL", transcript(progressFor({ ...f, termProof: "c".repeat(16) }, 10), f), LIVE],
    ["parent never held", transcript(progressFor(f, 10), { ...f, parentHeld: undefined }), LIVE],
    ["wrapper inside the client job", transcript(progressFor(f, 10), { ...f, wrapOutsideJob: undefined }), LIVE],
    ["remote job handle left open", transcript(progressFor(f, 10), { ...f, jobRemoteClosed: undefined }), LIVE],
    ["inheritable terminal pipe", transcript(progressFor(f, 10), { ...f, termInherit: "1" }), LIVE],
    ["terminal pipe left open", transcript(progressFor(f, 10), { ...f, termClosed: "0" }), LIVE],
    ["terminal I/O unsettled", transcript(progressFor(f, 10), { ...f, termIoSettled: "0" }), LIVE],
    ["held processes not witnessed", transcript(progressFor(f, 10), { ...f, procsSignalled: "0" }), LIVE],
    ["wrapper had to be terminated", transcript(progressFor(f, 10), { ...f, wrapTerminated: "1" }), LIVE],
    ["no clean wrapper EOF", transcript(progressFor(f, 10), { ...f, wrapEof: undefined }), LIVE],
    ["client never terminated at detach", transcript(progressFor(f, 10), { ...f, clientTerminated: undefined }), LIVE],
    ["second resume", transcript(progressFor(f, 10), { ...f, resumeCount: "2" }), LIVE],
    ["unsealed decision", transcript(progressFor(f, 10), { ...f, controlSealed: undefined }), LIVE],
    ["challenge in transcript", transcript(progressFor(f, 10), { ...f, note: CHALLENGE }), LIVE],
    ["locator in transcript", transcript(progressFor(f, 10), { ...f, note: LOCATOR }), LIVE],
    ["detached code for exited facts", transcript(progressFor(f, 10), { ...exitedFacts() }), LIVE],
    ["record after FINAL", `${transcript(progressFor(f, 10), f)}${progressFor(f, 1)[0]}\n`, LIVE],
    ["Node never wrote the locator the helper forwarded", transcript(progressFor(f, 10), f), { ...LIVE, locatorSent: false }],
    ["terminal write outcome never checked", transcript(progressFor(f, 10), { ...f, termWriteOk: undefined }), LIVE],
    ["no supervisor job", transcript(progressFor(f, 10), { ...f, supJob: undefined }), LIVE],
    ["wrapper not in the supervisor job from creation", transcript(progressFor(f, 10), { ...f, wrapSupervised: undefined }), LIVE],
    ["client inside the supervisor job", transcript(progressFor(f, 10), { ...f, clientSupFree: undefined }), LIVE],
    ["supervisor job not witnessed empty", transcript(progressFor(f, 10), { ...f, supEmpty: "0" }), LIVE],
    ["TPIPE names an impostor FINAL does not", transcript(progressFor({ ...f, impPid: "5", impCt: "6" }, 10), f), LIVE],
  ];
  for (const [label, stdout, extra] of mutations) {
    const receipt = classify(stdout, exit, extra);
    assert.notEqual(receipt.kind, "detached", label);
    if (extra.grantSent === true) assert.equal(receipt.kind, "uncertain", `${label}: a written grant without a settled verdict is uncertain`);
  }
});

test("classifier: `exited` needs the exact operand; refusals and vetoes show zero resume; EOF/fault after resume is `failed`", () => {
  const e = exitedFacts();
  assert.equal(classify(transcript(progressFor(e, 10), e), WINDOWS_CONPTY_INTERACTIVE_EXIT.exited, { ...LIVE, detachSent: false }).kind, "exited");
  for (const terminalDrained of [false, undefined]) {
    const undrained = classify(transcript(progressFor(e, 10), e), WINDOWS_CONPTY_INTERACTIVE_EXIT.exited, { ...LIVE, detachSent: false, terminalDrained });
    assert.equal(undrained.kind, "uncertain", "a natural exit Node did not consume to a clean EOF is never success");
    assert.equal(undrained.nodeRefusal, "term-output-undrained");
  }
  const d = detachedFacts();
  assert.equal(classify(transcript(progressFor(d, 10), d), WINDOWS_CONPTY_INTERACTIVE_EXIT.detached, { ...LIVE, terminalDrained: false }).kind, "detached",
    "the exact detach may discard output deliberately");
  assert.notEqual(classify(transcript(progressFor(e, 10), { ...e, clientOperand: "0" }), WINDOWS_CONPTY_INTERACTIVE_EXIT.exited, LIVE).kind, "exited");
  assert.notEqual(classify(transcript(progressFor(e, 10), e), WINDOWS_CONPTY_INTERACTIVE_EXIT.detached, LIVE).kind, "exited", "paired exit code");
  assert.equal(classify(transcript(progressFor(e, 10), { ...e, drained: undefined }), WINDOWS_CONPTY_INTERACTIVE_EXIT.exited, { ...LIVE, detachSent: false }).kind,
    "uncertain", "a natural exit without the bounded output drain is never success");
  assert.equal(classify(transcript(progressFor(e, 10), { ...e, termWriteOk: undefined }), WINDOWS_CONPTY_INTERACTIVE_EXIT.exited, { ...LIVE, detachSent: false }).kind,
    "uncertain", "no exited verdict without the checked terminal write outcome");
  const failed = { ...launchFacts(), kind: "failed", stage: "term-eof", termFrame: "eof", clientTerminated: "1", bye: undefined, wrapEof: undefined, wrapExit: undefined, wrapTerminated: "1" };
  const r = classify(transcript(progressFor(launchFacts(), 10), failed), WINDOWS_CONPTY_INTERACTIVE_EXIT.failed, { ...LIVE, detachSent: false });
  assert.equal(r.kind, "failed", r.nodeRefusal);
  const refusedFacts = {
    kind: "refused", stage: "term-peer-foreign", conpty: "system", acquired: "1", termPeerSame: "0", resumed: "0", resumeCount: "0", impPid: "5", impCt: "134408589680600000",
    impTerminated: "1", ...settledFacts, t_boot: "1100.5", t_tpipe: "1200",
  };
  const impProgress = progressFor({ ...launchFacts(), impPid: "5", impCt: "134408589680600000" }, 2);
  const refused = classify(transcript(impProgress, refusedFacts), WINDOWS_CONPTY_INTERACTIVE_EXIT.refused);
  assert.equal(refused.kind, "refused", refused.nodeRefusal);
  assert.equal(classify(transcript(progressFor(launchFacts(), 2), refusedFacts), WINDOWS_CONPTY_INTERACTIVE_EXIT.refused).kind, "unsettled",
    "an impostor FINAL reports must have been named on TPIPE");
  assert.equal(classify(transcript(impProgress, { ...refusedFacts, resumed: "1" }), WINDOWS_CONPTY_INTERACTIVE_EXIT.refused).kind, "unsettled");
  assert.equal(classify(transcript(impProgress, { ...refusedFacts, impTerminated: "0" }), WINDOWS_CONPTY_INTERACTIVE_EXIT.refused).kind, "unsettled",
    "an impostor that could not be terminated by its handle is unsettled");
  const unbound = { ...launchFacts(), kind: "refused", stage: "x", termBound: undefined, t_tbound: undefined, resumed: "0", resumeCount: "0", clientResumeAttempted: undefined, clientResumePrev: undefined };
  assert.equal(classify(transcript(progressFor(launchFacts(), 5).concat(progressFor(launchFacts(), 7).slice(6)), unbound), WINDOWS_CONPTY_INTERACTIVE_EXIT.refused).kind,
    "unsettled", "a LOCATED without TBOUND is never accepted");
  assert.equal(classify("", WINDOWS_CONPTY_INTERACTIVE_BOOT_FAIL_MIN).kind, "not-created");
  assert.equal(classify("", 1).kind, "spawn-uncertain");
});

test("renderer: secret-free launch, distinct first-instance pipes, client operand as data, wrapper outside the job", () => {
  const launch = buildWindowsConptyInteractiveLaunch({
    powershellPath: PS, scenario: "exact", counterDeadlineMs: 123_456.5, nonce: NONCE, pipeName: PIPE, terminalPipeName: TPIPE, nodePath: NODE, env: { SystemRoot: "C:\\Windows" },
  });
  for (const text of [launch.source, launch.wrapperSource, launch.clientArgs, launch.clientProgram, ...launch.args, JSON.stringify(launch.env)]) {
    assert.equal(/__[A-Z0-9_]+__/u.test(text), false, "no unbound placeholder");
    assert.equal(/[0-9a-f]{64}/u.test(text), false, "no locator-shaped value");
  }
  assert.ok(launch.source.includes(PIPE) && launch.source.includes(TPIPE));
  assert.equal(launch.wrapperSource.includes(TPIPE), false, "the wrapper never learns the terminal pipe");
  assert.equal(launch.source.split("HfMakePipe (").length - 1 + launch.source.split("HfMakePipe $TPath").length - 1, 2, "both endpoints use the one checked creator");
  assert.ok(launch.source.includes("CreateNamedPipeW((HfW $path),0x40080003,8,1,"), "first instance, duplex, overlapped, remote-reject, one instance");
  assert.ok(launch.source.includes("'D:P(A;;GA;;;'+$Sid+')'"), "protected current-user DACL");
  assert.equal(launch.clientArgs, WINDOWS_CONPTY_INTERACTIVE_CLIENT_ARGS);
  assert.equal(/[\r\n]/u.test(launch.clientProgram), false, "client program is one line");
  assert.ok(launch.clientProgram.includes("[Environment]::GetCommandLineArgs()"), "operand is read as argv data");
  assert.equal(/\$args|Invoke-Expression|\biex\b|ScriptBlock|\. \$|& \$/iu.test(launch.clientProgram), false, "operand and input are never evaluated");
  assert.equal(launch.startupFrame.subarray(0, 9).toString("ascii"), "PRG-IHB1 ");
  const input = { powershellPath: PS, scenario: "exact" as const, counterDeadlineMs: 1, nonce: NONCE, pipeName: PIPE, terminalPipeName: TPIPE, nodePath: NODE, env: {} };
  assert.throws(() => buildWindowsConptyInteractiveLaunch({ ...input, terminalPipeName: PIPE }), "the terminal pipe name has its own pattern");
  assert.throws(() => buildWindowsConptyInteractiveLaunch({ ...input, pipeName: TPIPE }));
  assert.throws(() => buildWindowsConptyInteractiveLaunch({ ...input, nodePath: "node.exe" }));
  assert.throws(() => buildWindowsConptyInteractiveLaunch({ ...input, cols: 0 }));
  assert.throws(() => buildWindowsConptyInteractiveLaunch({ ...input, scenario: "nope" as WindowsConptyInteractiveScenario }));
});

test("script hygiene: PowerShell 5.1 only, no case-insensitive variable collisions, read-only admission, terminal never sees the locator", () => {
  const templates = {
    bootstrap: WINDOWS_CONPTY_INTERACTIVE_BOOTSTRAP_TEMPLATE,
    source: WINDOWS_CONPTY_INTERACTIVE_SOURCE_TEMPLATE,
    wrapper: WINDOWS_CONPTY_INTERACTIVE_WRAPPER_TEMPLATE,
    impostor: WINDOWS_CONPTY_INTERACTIVE_TERMINAL_IMPOSTOR_TEMPLATE,
    client: WINDOWS_CONPTY_INTERACTIVE_CLIENT_TEMPLATE,
  };
  for (const [label, template] of Object.entries(templates)) {
    assert.equal(template.includes("`"), false, `${label}: no backtick`);
    assert.equal(template.includes("${"), false, `${label}: no dollar-brace`);
    for (const match of template.matchAll(/function ([A-Za-z]+)/gu)) assert.match(match[1]!, /^(Hf|Hw|Hi)[A-Z]/u, `${label}: function ${match[1]} is prefixed`);
    // PowerShell variables are case-insensitive: `$tm` silently overwrites `$Tm`. Every name has exactly one spelling.
    const spellings = new Map<string, Set<string>>();
    for (const match of template.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/gu)) {
      const key = match[1]!.toLowerCase();
      if (!spellings.has(key)) spellings.set(key, new Set());
      spellings.get(key)!.add(match[1]!);
    }
    const collisions = [...spellings.values()].filter((set) => set.size > 1).map((set) => [...set].join("/"));
    assert.deepEqual(collisions, [], `${label}: case-insensitive variable collisions`);
  }
  const helper = WINDOWS_CONPTY_INTERACTIVE_SOURCE_TEMPLATE.replace(/\r\n/gu, "\n");
  assert.equal(/SuspendThread/u.test(helper), false);
  assert.deepEqual([...helper.matchAll(/\$K::ResumeThread\(([^)]*)\)/gu)].map((m) => m[1]), ["$p.T", "$Cli.T"], "exactly the owned-process resume and the client edge");
  const admit = helper.slice(helper.indexOf("function HfClientAdmit"), helper.indexOf("HfMark 't_boot'"));
  assert.equal(/ResumeThread|SuspendThread|TerminateProcess/u.test(admit), false, "admission is read-only");
  assert.equal(/Get-Process|Win32_Process|NtQuerySystemInformation|EnumProcesses|CreateToolhelp32Snapshot/u.test(helper), false, "no process enumeration");
  // The terminal pipe carries only typed frames: the one writer forwards queued `O` frames; the locator goes only to the control pipe.
  assert.deepEqual([...helper.matchAll(/\$S\.TSrv\.(Write|WriteAsync|ReadAsync)\(/gu)].map((m) => m[1]), ["ReadAsync", "WriteAsync"]);
  assert.equal(helper.split("HfTFrame 79 ").length, 2, "the helper emits only output frames");
  assert.ok(/HfPipeSend \('LOC '\+\$Nonce\+' '\+\$S\.Loc\+' job='/u.test(helper));
  assert.equal(/\$Tw\.Q\.Enqueue\(/u.test(helper.replace(/function HfForward[^\n]*\n/u, "")), false, "only the pseudoconsole forwarder queues terminal output");
  // Ordering: kernel peer before any terminal read, binding before the locator, bound terminal rechecked at the resume edge.
  assert.ok(helper.indexOf("$r=HfTermPeer;if($r){HfStop 'refused' $r}\n$Tm.Reading=$true") > 0, "no terminal byte is read before the kernel peer check");
  assert.ok(helper.indexOf("HfRec 'TBOUND'") < helper.indexOf("HfPipeSend ('LOC '"), "TBOUND precedes the locator send");
  const edge = helper.slice(helper.indexOf("$S.Stage='resume'"), helper.indexOf("$S.ResumeAttempted=$true"));
  assert.ok(edge.includes("HfTermPeer") && edge.includes("HfTermState"), "the terminal binding is rechecked at the resume edge");
  // Pseudoconsole data never drives control: the session applies only typed I/R/D frames.
  const apply = helper.slice(helper.indexOf("function HfTermApply"), helper.indexOf("function HfAlive"));
  assert.deepEqual([...apply.matchAll(/\$fr\.T -eq ([0-9]+)/gu)].map((m) => Number(m[1])), [0x49, 0x52, 0x44]);
  // The helper refuses a locator before its own binding; Node writes it only from its TBOUND handler (or the one instrumentation).
  const ctl = helper.slice(helper.indexOf("function HfCtl"), helper.indexOf("function HfPump"));
  assert.ok(ctl.indexOf("if(-not $S.TBound){$F.control='early-locator';HfStop 'refused' 'control-early-locator'}") > 0
    && ctl.indexOf("if(-not $S.TBound)") < ctl.indexOf("$S.Loc=$m.Groups[1].Value"), "a LOC before native binding is refused, never stored");
  assert.ok(helper.indexOf("$S.TBound=$true\nHfRec 'TBOUND'") > 0, "the helper's binding flag is set only where TBOUND is emitted");
  const runner = readFileSync(join(REPO, "src", "session-host", "windows-conpty-interactive-handoff.ts"), "utf8").replaceAll("\r\n", "\n");
  const runnerBody = runner.slice(runner.indexOf("export function startWindowsConptyInteractiveBridge"));
  assert.equal(runnerBody.split("kind: \"locator\"").length - 1, 2, "the locator frame is written in exactly two places");
  const onTbound = runnerBody.slice(runnerBody.indexOf("const onTbound"), runnerBody.indexOf("const grantFor"));
  assert.ok(onTbound.includes("kind: \"locator\"") && onTbound.indexOf("terminalClosed") < onTbound.indexOf("kind: \"locator\""),
    "the real locator write follows the accepted TBOUND for a still-connected terminal");
  const onTerm = runnerBody.slice(runnerBody.indexOf("const onTerm"), runnerBody.indexOf("const onTbound"));
  assert.equal(onTerm.includes("kind: \"locator\""), false, "answering TERM with Y never releases the locator");
  // Crash-safe ownership: the wrapper and impostor join the helper's supervisor job AT CREATION; the client must not be in it.
  assert.ok(helper.includes("$Wrap=HfCreate $WrapCmd 0x00080404 $S.Pc $S.Sup"));
  assert.ok(helper.includes("$Imp=HfCreate $ImpCmd 0x08080404 $Z $S.Sup"));
  assert.ok(helper.includes("[BitConverter]::GetBytes([int]0x3000).CopyTo($LimS,16)"), "supervisor job: kill on close plus silent breakaway");
  assert.ok(helper.includes("if($sj[0] -eq 0){return 'sup-missing'}") && helper.includes("$sj[0] -eq 0)){return 'sup-member'}"));
  assert.equal(helper.split("=HfCreate ").length - 1, 2, "exactly two creations (wrapper, impostor), both supervised");
  // A natural exit drains (bounded) and no success FINAL is written without the checked terminal write outcome.
  const tail = helper.slice(helper.indexOf("$S.Stage='session'"));
  assert.ok(tail.indexOf("HfDrain $EndAt $true") > 0 && tail.indexOf("HfDrain $EndAt $true") < tail.indexOf("HfPipeSend ('END '"));
  assert.ok(tail.indexOf("$F.termWriteOk='1'") > 0 && tail.indexOf("$F.termWriteOk='1'") < tail.indexOf("if(HfTeardown){HfExit $Final 'settled' $FinalCode}"));
  assert.ok(tail.includes("if($S.Detach){$writeOk=HfFinishDetachWrite $EndAt}else{$writeOk=HfOutOk}"), "a pending detach write is finished or cancelled and its outcome inspected");
  const drain = helper.slice(helper.indexOf("function HfDrain"), helper.indexOf("function HfTermBad"));
  assert.ok(tail.includes("HfStartPcClose;HfDrain $EndAt $false;$F.drained='1'"), "the final natural-exit drain runs while the pseudoconsole closes");
  assert.ok(drain.includes("$S.PtySt.Eof -and $S.PcCloseThread.Join(0)"), "the final drain requires actual ConPTY EOF and close completion");
  const teardown = helper.slice(helper.indexOf("function HfTeardown"), helper.indexOf("function HfStop"));
  assert.ok(teardown.indexOf("HfStartPcClose") > teardown.indexOf("HfCloseNp $S.TPipeH"), "detach and failure paths keep the existing order (terminal pipe closed first)");
  assert.ok(drain.includes("HfTermPump") && drain.includes("HfStop 'failed' 'term-read-fault'") && drain.includes("HfStop 'failed' 'term-eof'"),
    "terminal reads stay checked during the natural-exit drain");
  assert.ok(runnerBody.includes("queueMicrotask(() => {\n      const buffered = preReady.splice(0);"), "the pre-ready prefix is flushed before any later terminal I/O callback");
  assert.equal(runnerBody.includes("setImmediate(() => {\n      const buffered"), false);
  assert.ok(helper.includes("DuplicateHandle($Wrap.P,$S.JobRemote,[IntPtr](-1),$jn,0,$false,3)"), "the helper closes the remote job handle itself");
  assert.ok(WINDOWS_CONPTY_INTERACTIVE_WRAPPER_TEMPLATE.includes("[IntPtr]0x2000D,$jb"), "the client is in the job from creation");
  assert.equal(/\[Console\]::In|ReadLine|ReadKey|Read-Host/u.test(WINDOWS_CONPTY_INTERACTIVE_WRAPPER_TEMPLATE), false, "the wrapper never reads its console");
  assert.equal(/ReadLine|ReadKey|Read-Host|\[Console\]::In/u.test(WINDOWS_CONPTY_INTERACTIVE_CLIENT_TEMPLATE), false, "the client reads only its own CONIN$ handle");
});

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}

test("inert: no product module imports the interactive bridge; its only instances import is type-only", () => {
  const importers = walk(join(REPO, "src"))
    .filter((path) => !path.endsWith("windows-conpty-interactive-handoff.ts"))
    .filter((path) => readFileSync(path, "utf8").includes("windows-conpty-interactive-handoff"));
  assert.deepEqual(importers, []);
  const own = readFileSync(join(REPO, "src", "session-host", "windows-conpty-interactive-handoff.ts"), "utf8");
  const imports = [...own.matchAll(/^import (.*) from "(.*)";$/gmu)].map((m) => `${m[1]} from ${m[2]}`);
  assert.ok(imports.includes("type { InstancePty } from ./instances"));
  assert.equal(imports.some((line) => /windows-conpty-private-handoff|held-attach|coordinator|launcher|main"/u.test(line)), false);
  const coordinator = readFileSync(join(REPO, "src", "session-host", "native-windows-claude-held-attach-coordinator.ts"), "utf8");
  assert.ok(coordinator.includes("\"selector-transport-unavailable\""), "the coordinator's refusal is untouched");
});

test("runner refuses before spawning: platform, interpreter, deadline, size, owner, watchdog, abort", async () => {
  const owner: WindowsConptyInteractiveOwner = () => "veto";
  const base = { powershellPath: resolveTrustedSystemPowerShell() ?? "C:\\nope\\powershell.exe", scenario: "exact" as const, deadlineMs: 1_000, owner };
  const refusal = async (options: WindowsConptyInteractiveRunOptions): Promise<string | undefined> => {
    const bridge = startWindowsConptyInteractiveBridge(options);
    const ready = await bridge.ready;
    assert.equal(ready.kind, "unavailable");
    return (await bridge.settled).nodeRefusal;
  };
  if (process.platform !== "win32") {
    assert.equal(await refusal(base), "unsupported-platform");
    return;
  }
  assert.equal(await refusal({ ...base, powershellPath: "C:\\Temp\\powershell.exe" }), "untrusted-interpreter");
  assert.equal(await refusal({ ...base, deadlineMs: 0 }), "deadline-range");
  assert.equal(await refusal({ ...base, deadlineMs: 15_001 }), "deadline-range");
  assert.equal(await refusal({ ...base, notAfterCounterMs: 1 }), "deadline-expired", "an absolute cutoff that already passed spawns nothing");
  assert.equal(await refusal({ ...base, cols: 501 }), "size-range");
  assert.equal(await refusal({ ...base, owner: undefined as unknown as WindowsConptyInteractiveOwner }), "owner");
  assert.equal(await refusal({ ...base, watchdogMs: 10_000_000 }), "watchdog-range");
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await refusal({ ...base, signal: aborted.signal }), "aborted");
});

/* ------------------------------------------------------------- Windows */

const windowsOnly = { skip: process.platform !== "win32" ? "Windows-only native interactive bridge" : false, timeout: 120_000 };

function trustedPowerShell(): string {
  const path = resolveTrustedSystemPowerShell();
  assert.ok(path !== null, "the host resolves its trusted System32 Windows PowerShell");
  return path;
}

const answer = (decision: WindowsConptyInteractiveDecision): WindowsConptyInteractiveOwner => () => decision;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** The client prints `"> "`; ConPTY re-renders the trailing space as a cursor-forward sequence. */
const PROMPT = /> |>\u001b\[1C/u;

interface Session {
  readonly ready: WindowsConptyInteractiveReady;
  readonly settled: Promise<WindowsConptyInteractiveReceipt>;
  readonly progress: string[];
  readonly reports: WindowsConptyInteractiveClientReport[];
  readonly output: { text: string };
  /** Resolves once the VT output contains `needle` (after `from`), or rejects after `ms`. */
  until(needle: string | RegExp, ms?: number): Promise<void>;
}

/**
 * Test hygiene: an interactive session is persistent by design (no watchdog after readiness), so a failed assertion
 * before `kill()` would otherwise keep the helper and this process alive. Every case ends any still-open session with
 * the exact detach and waits, bounded, for its settled receipt (the runner's own end watchdog then terminates only its
 * exact owned helper).
 */
const openSessions = new Set<{ ready: WindowsConptyInteractiveReady; settled: Promise<WindowsConptyInteractiveReceipt> }>();
const SESSION_SETTLE_BOUND_MS = 40_000;
afterEach(async () => {
  const sessions = [...openSessions];
  openSessions.clear();
  for (const session of sessions) {
    if (session.ready.kind === "resumed") session.ready.pty.kill();
    let bound: NodeJS.Timeout | undefined;
    await Promise.race([session.settled, new Promise<void>((resolve) => { bound = setTimeout(resolve, SESSION_SETTLE_BOUND_MS); })]);
    if (bound !== undefined) clearTimeout(bound);
  }
});

async function open(
  scenario: WindowsConptyInteractiveScenario,
  owner: WindowsConptyInteractiveOwner = answer("grant"),
  extra: Partial<WindowsConptyInteractiveRunOptions> = {},
): Promise<Session> {
  const progress: string[] = [];
  const reports: WindowsConptyInteractiveClientReport[] = [];
  const output = { text: "" };
  const bridge = startWindowsConptyInteractiveBridge({
    powershellPath: trustedPowerShell(),
    scenario,
    deadlineMs: ATTEMPT_DEADLINE_MS,
    owner: (report, control) => { reports.push(report); return owner(report, control); },
    ...extra,
    onProgress: (p) => { progress.push(p.record.tag); extra.onProgress?.(p); },
  });
  const ready = await bridge.ready;
  openSessions.add({ ready, settled: bridge.settled });
  const waiters: Array<() => void> = [];
  if (ready.kind === "resumed") {
    ready.pty.onData((data) => { output.text += data; for (const wake of waiters.splice(0)) wake(); });
  }
  const until = async (needle: string | RegExp, ms = 8_000): Promise<void> => {
    const end = Date.now() + ms;
    const seen = (): boolean => (typeof needle === "string" ? output.text.includes(needle) : needle.test(output.text));
    while (!seen()) {
      const left = end - Date.now();
      if (left <= 0) throw new Error(`terminal output never showed ${String(needle)}: ${JSON.stringify(output.text.slice(-400))}`);
      await new Promise<void>((resolve) => { const t = setTimeout(resolve, Math.min(left, 100)); waiters.push(() => { clearTimeout(t); resolve(); }); });
    }
  };
  return { ready, settled: bridge.settled, progress, reports, output, until };
}

function ptyOf(session: Session): WindowsConptyInteractivePty {
  assert.equal(session.ready.kind, "resumed", session.ready.kind === "unavailable"
    ? `resumed, not ${session.ready.receipt.kind} (${session.ready.receipt.nodeRefusal ?? session.ready.receipt.stage})` : "");
  return (session.ready as Extract<WindowsConptyInteractiveReady, { kind: "resumed" }>).pty;
}

function evidence(t: { diagnostic(message: string): void }, label: string, receipt: WindowsConptyInteractiveReceipt, progress: readonly string[]): void {
  const f = receipt.facts;
  const json = JSON.stringify({
    case: label, kind: receipt.kind, stage: receipt.stage, nodeRefusal: receipt.nodeRefusal, decision: receipt.decision, grantSent: receipt.grantSent,
    ready: receipt.ready, detachSent: receipt.detachSent, locatorSent: receipt.locatorSent, terminalDrained: receipt.terminalDrained, progress, osBuild: f.osBuild, conpty: f.conpty,
    supervision: { job: f.supJob, wrap: f.wrapSupervised, imp: f.impSupervised, clientFree: f.clientSupFree, empty: f.supEmpty },
    output: { exitQueued: f.exitQueued, exitWriting: f.exitWriting, drained: f.drained, drain: f.drain, writeOk: f.termWriteOk, injected: f.termWriteInjected, readInjected: f.termFaultInjected, detachWrite: f.detachWrite, discarded: f.vtDiscarded, dropped: f.vtDropped, stalled: f.termStalled },
    terminal: { peerSame: f.termPeerSame, peerCt: f.termPeerCt, bound: f.termBound, frame: f.termFrame, inherit: f.termInherit, fault: f.termFault ?? f.termReadFault },
    peer: { same: f.peerSame, frame: f.peerFrame }, cause: f.cause, control: f.control,
    client: { admitted: f.clientAdmitted, cmdline: f.clientCmdline, suspend: f.clientSuspendCount, edge: f.clientSuspendEdge, prev: f.clientResumePrev, operand: f.clientOperand, terminated: f.clientTerminated },
    job: { wrapOutside: f.wrapOutsideJob, remote: f.jobRemote, remoteClosed: f.jobRemoteClosed, imp: f.impTerminated, wrapTerminated: f.wrapTerminated },
    session: { vtOut: f.vtOutBytes, inBytes: f.inBytes, inFrames: f.inFrames, resizes: f.resizes, lastCols: f.lastCols, lastRows: f.lastRows, outPressure: f.outPressure, detach: f.detach },
    resume: { resumed: f.resumed, count: f.resumeCount }, wrap: { bye: f.bye, eof: f.wrapEof, exit: f.wrapExit },
    settlement: { job: f.jobEmpty, pipe: f.pipeClosed, term: f.termClosed, pc: f.pcClosed, ptyEof: f.ptyEof, handles: f.handlesClosed, procs: f.procsSignalled },
    timing: receipt.timing,
  });
  assert.equal(/[0-9a-f]{32}/u.test(JSON.stringify(receipt)), false, "the receipt carries no locator, grant token, or terminal challenge");
  t.diagnostic(`PRG_CONPTY_INTERACTIVE ${json}`);
}

/** `nodeRefused`: the receipt is a Node-side refusal of a settled helper FINAL (such receipts carry no timing). */
function assertSettled(receipt: WindowsConptyInteractiveReceipt, nodeRefused = false): void {
  const f = receipt.facts;
  assert.equal(f.jobEmpty, "1", "the client-only job was witnessed empty on its own handle");
  if (f.supJob === "1") assert.equal(f.supEmpty, "1", "the supervisor job (wrapper/impostor) was witnessed empty on its own handle");
  assert.equal(f.pipeClosed, "1");
  assert.equal(f.pipeIoSettled, "1");
  assert.equal(f.termClosed, "1", "the terminal pipe was closed");
  assert.equal(f.termIoSettled, "1", "pending terminal I/O was cancelled and witnessed complete before the close");
  assert.equal(f.handlesClosed, "1", "every owned handle closed, each close checked");
  assert.equal(f.procsSignalled, "1", "every held process handle was observed signalled");
  assert.notEqual(f.clientTerminated, "0");
  assert.notEqual(f.wrapTerminated, "0");
  assert.notEqual(f.impTerminated, "0");
  if (f.conpty === "system") {
    assert.equal(f.pcClosed, "1", "the pseudoconsole was closed");
    assert.equal(f.ptyEof, "1", "pseudoconsole output reached EOF");
  }
  if (!nodeRefused) assert.ok(receipt.timing.closeMs !== undefined, "the helper process itself closed");
}

function assertZeroResume(receipt: WindowsConptyInteractiveReceipt): void {
  assert.equal(receipt.facts.resumed, "0", "the client was never resumed");
  assert.equal(receipt.facts.resumeCount, "0");
  assert.equal(receipt.facts.clientResumeAttempted, undefined);
}

function assertLaunch(receipt: WindowsConptyInteractiveReceipt): void {
  const f = receipt.facts;
  assert.equal(f.conpty, "system");
  assert.equal(f.termInherit, "0", "the terminal endpoint is not inheritable");
  assert.equal(f.pipeInherit, "0");
  assert.equal(f.parentHeld, "1", "the helper held its kernel-checked parent handle");
  assert.equal(f.termPeerSame, "1", "CompareObjectHandles: the terminal client is the very held parent object");
  assert.equal(f.termPeerCt, "1");
  assert.equal(f.termPeerPid, String(process.pid), "the kernel-reported terminal peer is this Node process");
  assert.equal(f.termBound, "1");
  assert.equal(f.wrapOutsideJob, "1", "the wrapper is held by handle, outside the client-only job");
  assert.equal(f.jobRemoteClosed, "1", "the helper closed the wrapper's assign-only job handle itself, and it was the owned job");
  assert.equal(f.supJob, "1", "the helper's supervisor job (kill on close, silent breakaway) was read back");
  assert.equal(f.wrapSupervised, "1", "the wrapper was in the supervisor job from creation");
  assert.equal(f.clientSupFree, "1", "the client is only in the client job, not the supervisor job");
  assert.equal(f.termWriteOk, "1", "the terminal write outcome was checked before the success FINAL");
  assert.equal(f.peerSame, "1");
  assert.equal(f.clientAdmitted, "1");
  assert.equal(f.clientCmdline, "1");
  assert.equal(f.clientSuspendCount, "1");
  assert.equal(f.clientSuspendEdge, "1");
  assert.equal(f.controlSealed, "1", "the decision sealed the private stdin before the resume");
  assert.equal(f.clientResumePrev, "1", "native edge proof: ResumeThread returned exactly 1");
  assert.equal(f.resumeCount, "1");
}

/** An unrelated, separately owned process: it must outlive every detach and teardown. */
async function withSentinel(body: (pid: number) => Promise<void>): Promise<void> {
  const sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  await new Promise<void>((resolve, reject) => { sentinel.once("spawn", resolve); sentinel.once("error", reject); });
  const exited = new Promise<void>((resolve) => sentinel.once("exit", () => resolve()));
  try {
    await body(sentinel.pid!);
    assert.equal(sentinel.exitCode, null, "the unrelated sentinel is still running");
    assert.equal(sentinel.signalCode, null);
    assert.doesNotThrow(() => process.kill(sentinel.pid!, 0), "the sentinel PID is still a live process");
  } finally {
    sentinel.kill();
    await exited;
  }
}

test("exact: bound terminal, one grant, persistent prompt/echo/raw VT, actual resize, session past the sealed stdin, exact detach, sentinel alive", windowsOnly, async (t) => {
  await withSentinel(async () => {
    const s = await open("exact");
    const pty = ptyOf(s);
    const resumed = s.ready as Extract<WindowsConptyInteractiveReady, { kind: "resumed" }>;
    assert.deepEqual(s.progress, [...WINDOWS_CONPTY_INTERACTIVE_PROGRESS_ORDER], "terminal bound before the locator, report before grant, grant before resume");
    assert.equal(s.reports.length, 1);
    assert.equal(resumed.launch.clientPid, s.reports[0]!.clientPid, "readiness names exactly the granted client");
    assert.equal(resumed.launch.clientCreation, s.reports[0]!.clientCreation);
    assert.equal(resumed.launch.terminalPeerPid, String(process.pid));
    assert.ok(resumed.launch.resumedCounterMs < resumed.launch.deadlineCounterMs, "native resume strictly inside the absolute cutoff");
    assert.equal(pty.pid, Number(resumed.launch.clientPid));
    let settledEarly = false;
    void s.settled.then(() => { settledEarly = true; });
    const exits: number[] = [];
    pty.onExit((event) => exits.push(event.exitCode));
    // The private stdin is already sealed (the grant was its last input); the session keeps working regardless.
    await s.until("PRG-IHB1 synthetic session");
    await s.until(PROMPT);
    pty.write("hello\r");
    await s.until("ECHO hello");
    assert.match(s.output.text, /\u001b\[[0-9;?]*[A-Za-z]/u, "raw VT sequences arrive unmodified");
    assert.ok(/\u001b\[32m/u.test(s.output.text), "the client's VT colour reached Node as raw VT");
    pty.write("size\r");
    await s.until(/SIZE 80x24/u);
    pty.resize(100, 30);
    assert.equal(pty.cols, 100);
    pty.write("size\r");
    await s.until(/SIZE 100x30/u);
    pty.write(Buffer.from("x".repeat(WINDOWS_CONPTY_INTERACTIVE_TERMINAL_FRAME_MAX + 100) + "\r", "ascii"));
    await s.until(/ECHO x{20}/u);
    assert.equal(settledEarly, false, "readiness is separate from the eventual settled exit");
    pty.kill();
    const receipt = await s.settled;
    evidence(t, "exact", receipt, s.progress);
    assert.equal(receipt.kind, "detached", `detached, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
    assert.equal(receipt.ready, true);
    assert.equal(receipt.detachSent, true);
    assertLaunch(receipt);
    const f = receipt.facts;
    assert.equal(f.detach, "1");
    assert.equal(f.clientTerminated, "1", "the detach ended the owned client by its handle");
    assert.equal(f.resizes, "1");
    assert.equal(f.lastCols, "100");
    assert.equal(f.lastRows, "30");
    assert.ok(Number(f.inFrames) >= 5, "an input above the frame bound was split into bounded frames");
    assert.equal(f.bye, "1");
    assert.equal(f.wrapEof, "1");
    assert.equal(f.wrapExit, "0");
    assert.equal(f.wrapTerminated, undefined, "the wrapper ended through its own BYE, not by termination");
    assertSettled(receipt);
    assert.deepEqual(exits, [0], "the adapter's exit fired once, after settlement");
  });
});

test("exited: the client's own exit with the exact operand tag is a separate settled outcome", windowsOnly, async (t) => {
  const s = await open("exact");
  const pty = ptyOf(s);
  await s.until(PROMPT);
  pty.write("exit\r");
  const receipt = await s.settled;
  evidence(t, "exited", receipt, s.progress);
  assert.equal(receipt.kind, "exited", `exited, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.facts.clientOperand, "1", "the client's exit code carried the tag of exactly the private locator");
  assert.equal(receipt.detachSent, false);
  assert.equal(receipt.facts.exitQuiet, "1", "the preliminary quiet interval passed before the wrapper was told to end");
  assert.equal(receipt.facts.drained, "1", "the helper forwarded through ConPTY EOF and close before the success FINAL");
  assert.equal(receipt.terminalDrained, true, "Node read the terminal channel to its end before settling");
  assert.ok(s.output.text.includes("EXITING"), "the client's last output before its exit reached Node");
  assertLaunch(receipt);
  assertSettled(receipt);
});

/**
 * Pause the reader, have the client print a burst and exit, and resume only after the exit: the helper must see the
 * exit with output still queued behind the paused reader (`exitQueued > 0` or a blocked write) and then either drain it
 * or fail.
 */
async function exitBehindPausedReader(scenario: WindowsConptyInteractiveScenario): Promise<{ s: Session; receipt: WindowsConptyInteractiveReceipt }> {
  const s = await open(scenario);
  const pty = ptyOf(s);
  await s.until(PROMPT);
  pty.pause();
  pty.write("burst\rexit\r");
  await sleep(2_500);
  pty.resume();
  const receipt = await s.settled;
  return { s, receipt };
}

test("exited after a drain: output queued behind a paused reader at the client's exit is delivered before success", windowsOnly, async (t) => {
  const { s, receipt } = await exitBehindPausedReader("exact");
  evidence(t, "exit-queued", receipt, s.progress);
  assert.equal(receipt.kind, "exited", `exited, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.ok(Number(receipt.facts.exitQueued) > 0 || receipt.facts.exitWriting === "1",
    `output was still queued at the exit (queued=${receipt.facts.exitQueued}, writing=${receipt.facts.exitWriting})`);
  assert.equal(receipt.facts.drained, "1");
  assert.equal(receipt.facts.termWriteOk, "1");
  assert.equal(receipt.terminalDrained, true);
  assert.ok(s.output.text.includes(`B${WINDOWS_CONPTY_INTERACTIVE_BURST_LINES - 1} `), "the burst's last line arrived");
  assert.ok(s.output.text.includes("EXITING"), "the client's final output arrived after the drain");
  assertLaunch(receipt);
  assertSettled(receipt);
});

test("failed, never success: a terminal write fault during the exit drain cannot return exited", windowsOnly, async (t) => {
  const { s, receipt } = await exitBehindPausedReader("term-drain-fault");
  evidence(t, "drain-fault", receipt, s.progress);
  assert.equal(receipt.kind, "failed", `failed, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.stage, "term-write-fault");
  assert.equal(receipt.facts.termWriteInjected, "1", "the injected fault hit a queued write during the drain");
  assert.equal(receipt.facts.clientOperand, "1", "the client had exited cleanly; the transport fault still decides");
  assert.equal(receipt.facts.termWriteOk, undefined);
  assertSettled(receipt);
});

test("never exited: a reader that stays paused through settlement leaves the helper's exit verdict unconsumed; no success, no exit code 0", windowsOnly, async (t) => {
  const s = await open("exact");
  const pty = ptyOf(s);
  const exits: number[] = [];
  pty.onExit((event) => exits.push(event.exitCode));
  await s.until(PROMPT);
  pty.pause();
  pty.write("exit\r");
  const receipt = await s.settled;
  evidence(t, "paused-through-settlement", receipt, s.progress);
  assert.equal(receipt.facts.kind, "exited", "the helper itself reached its normal exit verdict (drained into the pipe)");
  assert.equal(receipt.facts.drained, "1");
  assert.equal(receipt.terminalDrained, false, "Node never consumed the channel to its EOF");
  assert.notEqual(receipt.kind, "exited");
  assert.equal(receipt.kind, "uncertain", "a written grant without a delivered verdict is uncertain");
  assert.equal(receipt.nodeRefusal, "term-output-undrained");
  assert.deepEqual(exits, [1], "the adapter never reports exit code 0");
  assert.equal(receipt.facts.stage, "settled", "the helper's own FINAL was the settled exit (it closed; Node refused to call it success)");
  assertSettled(receipt, true);
});

test("failed, never success: a terminal read fault during the natural-exit drain", windowsOnly, async (t) => {
  const s = await open("drain-read-fault");
  const pty = ptyOf(s);
  await s.until(PROMPT);
  pty.write("exit\r");
  const receipt = await s.settled;
  evidence(t, "drain-read-fault", receipt, s.progress);
  assert.equal(receipt.kind, "failed", `failed, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.stage, "term-read-fault");
  assert.equal(receipt.facts.termFaultInjected, "1");
  assert.equal(receipt.facts.clientOperand, "1", "the client had exited cleanly; the read fault during the drain still decides");
  assert.equal(receipt.facts.drained, undefined);
  assertSettled(receipt);
});

test("failed, never success: a detach write still pending at the final check that then faults", windowsOnly, async (t) => {
  const s = await open("detach-write-fault");
  const pty = ptyOf(s);
  await s.until(PROMPT);
  pty.kill();
  const receipt = await s.settled;
  evidence(t, "detach-write-fault", receipt, s.progress);
  assert.equal(receipt.kind, "failed", `failed, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.stage, "term-write-fault");
  assert.equal(receipt.facts.termWriteInjected, "1");
  assert.equal(receipt.facts.detachWrite, "fault", "the pending write was finished/cancelled and its fault inspected, not taken as settled");
  assert.equal(receipt.facts.detach, "1");
  assert.equal(receipt.facts.termWriteOk, undefined);
  assertSettled(receipt);
});

test("abort inside the sealed-grant window is latched: one exact detach after the proven resume, bounded settlement, no second abort", windowsOnly, async (t) => {
  const controller = new AbortController();
  let aborts = 0;
  const started = Date.now();
  const s = await open("exact", answer("grant"), {
    signal: controller.signal,
    onProgress: (p) => { if (p.record.tag === "GRANTED") { aborts += 1; controller.abort(); } },
  });
  assert.equal(s.ready.kind, "unavailable", "an aborted attempt never hands out readiness");
  const receipt = await s.settled;
  evidence(t, "abort-granted", receipt, s.progress);
  assert.equal(aborts, 1, "exactly one abort");
  assert.ok(Date.now() - started < 30_000, "settled within the bound without a second abort");
  assert.equal(receipt.grantSent, true, "the sealed grant was neither retracted nor replayed");
  assert.equal(receipt.decision, "grant");
  assert.equal(receipt.kind, "detached", `detached, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.ready, true, "the native resume was proven before the detach");
  assert.equal(receipt.detachSent, true);
  assert.equal(receipt.facts.detach, "1");
  assert.equal(receipt.facts.resumeCount, "1");
  assertSettled(receipt);
});

/** Whether exactly the process `pid` with kernel creation time `creation` (FILETIME) still exists (read-only query). */
function identityAlive(pid: string, creation: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const script = `$p=$null;try{$p=[Diagnostics.Process]::GetProcessById(${Number(pid)})}catch{};if($null -ne $p -and $p.StartTime.ToFileTimeUtc() -eq ${BigInt(creation).toString()}){'alive'}else{'gone'}`;
    const query = spawn(trustedPowerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    query.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    query.once("error", reject);
    query.once("close", () => resolve(out.trim() === "alive"));
  });
}

async function crashInSuspendedWindow(t: { diagnostic(message: string): void }, scenario: "crash-held" | "crash-impostor"): Promise<void> {
  await withSentinel(async () => {
    let child: { pid: string; creation: string } | undefined;
    let aliveInWindow: Promise<boolean> | undefined;
    const s = await open(scenario, answer("grant"), {
      watchdogMs: 5_000,
      onProgress: (p) => {
        const f = p.record.facts;
        if (scenario === "crash-held" && p.record.tag === "HELD") child = { pid: f.pid!, creation: f.creation! };
        if (scenario === "crash-impostor" && p.record.tag === "TPIPE" && f.imp !== undefined) child = { pid: f.imp, creation: f.impct! };
        if (child !== undefined && aliveInWindow === undefined) aliveInWindow = identityAlive(child.pid, child.creation);
      },
    });
    assert.equal(s.ready.kind, "unavailable");
    const receipt = await s.settled;
    evidence(t, scenario, receipt, s.progress);
    assert.ok(child !== undefined, "the helper named its suspended child");
    assert.equal(await aliveInWindow, true, "the exact suspended child existed while the helper stalled");
    assert.equal(receipt.kind, "unsettled");
    assert.equal(receipt.nodeRefusal, "watchdog", "Node's watchdog killed its own helper inside the suspended window");
    assert.equal(receipt.helperClosed, true);
    assert.equal(s.reports.length, 0);
    assert.equal(receipt.grantSent, false);
    // The helper's death closed its supervisor job: the kernel ends exactly that child, though it never ran.
    const end = Date.now() + 10_000;
    let gone = false;
    while (!gone && Date.now() < end) {
      gone = !(await identityAlive(child.pid, child.creation));
      if (!gone) await sleep(200);
    }
    assert.equal(gone, true, `the suspended ${scenario === "crash-held" ? "wrapper" : "impostor"} settled with its owner's death`);
  });
}

test("crash-safe: a helper killed while the wrapper is held suspended takes exactly that wrapper with it; the sentinel lives", windowsOnly, async (t) => {
  await crashInSuspendedWindow(t, "crash-held");
});

test("crash-safe: a helper killed while the terminal impostor is held suspended takes exactly that impostor with it; the sentinel lives", windowsOnly, async (t) => {
  await crashInSuspendedWindow(t, "crash-impostor");
});

test("literal control-looking terminal data is non-authoritative: forged grants, detach words, frame-shaped and record-shaped bytes", windowsOnly, async (t) => {
  const s = await open("pty-forgery");
  const pty = ptyOf(s);
  await s.until(PROMPT);
  // The helper forged GRANT/DETACH text into the pseudoconsole input before the resume: the client just echoes it.
  await s.until("ECHO GRANT ");
  const forged = [
    "DETACH",
    `GRANT ${"0".repeat(32)} seq=1 pid=4 ct=1 token=${"0".repeat(32)}`,
    `PRG-IHB1 ${"0".repeat(32)} FINAL kind=detached stage=settled`,
    "\u0044\u0000\u0000",
    "\u0052\u0000\u0004\u0000\u0001\u0000\u0001",
    "\u001b]0;FINAL\u0007",
  ];
  for (const line of forged) pty.write(`${line}\r`);
  await s.until("ECHO PRG-IHB1 ");
  pty.write("size\r");
  await s.until(/SIZE 80x24/u);
  pty.write("still-here\r");
  await s.until("ECHO still-here");
  pty.kill();
  const receipt = await s.settled;
  evidence(t, "control-looking", receipt, s.progress);
  assert.equal(receipt.kind, "detached", `detached, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.facts.resizes, "0", "no resize was applied from terminal DATA");
  assert.equal(receipt.facts.lastCols, undefined);
  assert.equal(receipt.facts.ptyForgedIn, "1");
  assert.ok(Number(receipt.facts.ptyForgedSeen ?? "0") >= 1, "the wrapper's forged pseudoconsole output was seen and drove nothing");
  assertLaunch(receipt);
  assertSettled(receipt);
});

async function refusedBeforeGrant(t: { diagnostic(message: string): void }, scenario: WindowsConptyInteractiveScenario, kind: string, stage: string): Promise<WindowsConptyInteractiveReceipt> {
  const s = await open(scenario);
  assert.equal(s.ready.kind, "unavailable", "no readiness without a bound terminal");
  const receipt = await s.settled;
  evidence(t, scenario, receipt, s.progress);
  assert.equal(receipt.kind, kind, `${kind}, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.stage, stage);
  assert.equal(s.reports.length, 0, "the owner was never asked: no grant can exist");
  assert.equal(receipt.grantSent, false);
  assert.equal(s.progress.includes("LOCATED"), false, "the locator never left the helper");
  assert.equal(s.progress.includes("TBOUND"), false);
  assert.equal(receipt.facts.locSent, undefined);
  if (scenario !== "loc-early") assert.equal(receipt.locatorSent, false, "Node never wrote the locator to the private stdin");
  if (kind !== "not-created") {
    assertZeroResume(receipt);
    assertSettled(receipt);
  }
  return receipt;
}

test("refused: a same-user impostor that connects to the terminal pipe first and forges the hello is a foreign kernel peer", windowsOnly, async (t) => {
  const receipt = await refusedBeforeGrant(t, "term-foreign", "refused", "term-peer-foreign");
  assert.equal(receipt.facts.termPeerSame, "0");
  assert.notEqual(receipt.facts.termPeerPid, String(process.pid));
  assert.equal(receipt.facts.impTerminated, "1", "the held impostor was terminated by its exact handle");
});

test("refused: an unbound terminal (Node never connects) is refused at the bounded binding stage", windowsOnly, async (t) => {
  const receipt = await refusedBeforeGrant(t, "term-unbound", "refused", "term-connect");
  assert.equal(receipt.facts.termFrame, "unbound");
});

test("cancelled: a terminal server whose proof does not match Node's challenge gets no ready, no locator, and a cancel", windowsOnly, async (t) => {
  const receipt = await refusedBeforeGrant(t, "term-proof-wrong", "cancelled", "term-ready");
  assert.equal(receipt.nodeRefusal, "term-proof");
  assert.equal(receipt.facts.cause, "cancel");
});

test("refused: a terminal client that cannot echo the helper's private-stdout challenge is not bound, and Node never writes the locator", windowsOnly, async (t) => {
  const receipt = await refusedBeforeGrant(t, "term-ready-wrong", "refused", "term-ready");
  assert.equal(receipt.facts.termFrame, "ready");
  assert.equal(receipt.locatorSent, false, "the locator waits for the accepted TBOUND: a wrong Y keeps it inside Node");
  assert.equal(receipt.facts.control, undefined, "nothing reached the helper's control grammar");
});

test("not-created: a locator written before the native terminal binding is refused by the helper, never stored or forwarded", windowsOnly, async (t) => {
  // The helper reads the early LOC while it is still preparing (before any child exists), so its verdict is not-created.
  const receipt = await refusedBeforeGrant(t, "loc-early", "not-created", "control-early-locator");
  assert.equal(receipt.locatorSent, true, "instrumentation: Node wrote the locator before TBOUND");
  assert.equal(receipt.facts.control, "early-locator");
  assert.equal(receipt.facts.termBound, undefined);
  assert.equal(receipt.facts.wrapPid, undefined, "no wrapper ever existed to receive it");
  assert.equal(receipt.facts.jobEmpty, "1");
  assert.equal(receipt.facts.supEmpty, "1");
  assert.equal(receipt.facts.handlesClosed, "1");
  assert.equal(receipt.facts.termClosed, "1");
});

test("refused: terminal input before the binding completes is unsolicited", windowsOnly, async (t) => {
  await refusedBeforeGrant(t, "term-early-input", "refused", "term-unsolicited");
});

test("not-created: a pre-existing terminal pipe instance defeats the first-instance create; no fallback", windowsOnly, async (t) => {
  const receipt = await refusedBeforeGrant(t, "term-squat", "not-created", "term-first");
  assert.equal(receipt.facts.squatted, "1");
  assert.equal(receipt.facts.jobEmpty, "1");
  assert.equal(receipt.facts.handlesClosed, "1");
});

test("failed, never success: a terminal read fault after readiness ends the session with a settled failure", windowsOnly, async (t) => {
  const s = await open("term-read-fault");
  const pty = ptyOf(s);
  const exits: number[] = [];
  pty.onExit((event) => exits.push(event.exitCode));
  await s.until(PROMPT);
  pty.write("a\r");
  const receipt = await s.settled;
  evidence(t, "term-read-fault", receipt, s.progress);
  assert.equal(receipt.kind, "failed", `failed, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.stage, "term-read-fault");
  assert.equal(receipt.facts.termFaultInjected, "1");
  assert.equal(receipt.ready, true, "readiness had been genuine; the later fault is still not success");
  assertSettled(receipt);
  assert.deepEqual(exits, [1]);
});

test("failed, never success: a terminal EOF without the exact detach frame is not a detach", windowsOnly, async (t) => {
  await withSentinel(async () => {
    const s = await open("term-eof");
    const pty = ptyOf(s);
    await s.until(PROMPT);
    pty.kill();
    const receipt = await s.settled;
    evidence(t, "term-eof", receipt, s.progress);
    assert.equal(receipt.kind, "failed", `failed, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
    assert.equal(receipt.stage, "term-eof");
    assert.equal(receipt.detachSent, false);
    assert.equal(receipt.facts.detach, undefined);
    assert.equal(receipt.facts.clientTerminated, "1", "the owned client was ended by its handle in the checked teardown");
    assertSettled(receipt);
  });
});

test("pressure: Node refuses input beyond its pending bound without writing; a paused reader resumes intact", windowsOnly, async (t) => {
  const s = await open("exact");
  const pty = ptyOf(s);
  await s.until(PROMPT);
  assert.throws(() => pty.write(Buffer.alloc(WINDOWS_CONPTY_INTERACTIVE_IN_MAX + 1, 0x61)), /input-pressure/u);
  pty.pause();
  for (let i = 0; i < 20; i += 1) pty.write(`${"p".repeat(200)}${i}\r`);
  await sleep(500);
  const before = s.output.text.length;
  pty.resume();
  await s.until("p19");
  assert.ok(s.output.text.length > before, "output queued while paused was delivered after resume");
  pty.write("size\r");
  await s.until(/SIZE 80x24/u);
  pty.kill();
  const receipt = await s.settled;
  evidence(t, "pressure", receipt, s.progress);
  assert.equal(receipt.kind, "detached", `detached, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assertSettled(receipt);
});

test("bounded writer: with the helper's reader stalled, input is refused at the bound, a resize flood coalesces, and the detach still settles", windowsOnly, async (t) => {
  const s = await open("term-stall");
  const pty = ptyOf(s);
  await s.until(PROMPT);
  const line = `${"s".repeat(200)}\r`;
  let refusedAt = -1;
  // Fill the stalled pipe and then Node's own bound: real backpressure, not a synchronous burst.
  for (let round = 0; round < 6 && refusedAt < 0; round += 1) {
    try { for (let i = 0; i < 2_000; i += 1) pty.write(line); } catch (error) {
      assert.match(String(error), /input-pressure/u);
      if (round > 0) refusedAt = pty.pendingTerminalBytes;
    }
    await sleep(150);
  }
  assert.ok(refusedAt > 0, "input was refused while the stalled pipe stayed full");
  assert.ok(pty.pendingTerminalBytes <= WINDOWS_CONPTY_INTERACTIVE_IN_MAX, "input never exceeds Node's pending bound");
  const before = pty.pendingTerminalBytes;
  for (let i = 0; i < 10_000; i += 1) pty.resize(60 + (i % 200), 20 + (i % 50));
  pty.resize(123, 45);
  assert.equal(pty.cols, 123);
  assert.ok(pty.pendingTerminalBytes <= before + 7, `10,001 resizes coalesced into at most one pending frame (${before} -> ${pty.pendingTerminalBytes})`);
  const detachAt = Date.now();
  pty.kill();
  assert.ok(pty.pendingTerminalBytes <= WINDOWS_CONPTY_INTERACTIVE_WRITE_BOUND, "the detach fits inside the write bound");
  const receipt = await s.settled;
  evidence(t, "term-stall", receipt, s.progress);
  assert.equal(receipt.kind, "detached", `detached, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.ok(Date.now() - detachAt < 30_000, "the detach queued behind the bounded backlog settled within the bound");
  assert.equal(receipt.facts.termStalled, "1");
  assert.equal(receipt.facts.resizes, "1", "only the latest coalesced size reached the pseudoconsole");
  assert.equal(receipt.facts.lastCols, "123");
  assert.equal(receipt.facts.lastRows, "45");
  assertLaunch(receipt);
  assertSettled(receipt);
});

test("vetoed: the owner's veto leaves the client never resumed and no readiness", windowsOnly, async (t) => {
  const s = await open("exact", answer("veto"));
  assert.equal(s.ready.kind, "unavailable");
  const receipt = await s.settled;
  evidence(t, "veto", receipt, s.progress);
  assert.equal(receipt.kind, "vetoed", `vetoed, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.deepEqual(s.progress, WINDOWS_CONPTY_INTERACTIVE_PROGRESS_ORDER.slice(0, 8));
  assertZeroResume(receipt);
  assertSettled(receipt);
});

test("cancelled: a grant written at the deadline is refused by the helper's own counter; zero resume", windowsOnly, async (t) => {
  const s = await open("grant-late", answer("grant"), { deadlineMs: 5_000 });
  assert.equal(s.ready.kind, "unavailable");
  const receipt = await s.settled;
  evidence(t, "grant-late", receipt, s.progress);
  assert.equal(receipt.kind, "cancelled", `cancelled, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.grantSent, true, "the late grant was written, and the helper's native verdict still refused it");
  assertZeroResume(receipt);
  assertSettled(receipt);
});

test("watchdog: Node kills its own helper before readiness, observes the close, and stays unsettled", windowsOnly, async (t) => {
  const s = await open("exact", () => new Promise<WindowsConptyInteractiveDecision>(() => { /* never answers */ }), { watchdogMs: 3_000 });
  assert.equal(s.ready.kind, "unavailable");
  const receipt = await s.settled;
  evidence(t, "watchdog", receipt, s.progress);
  assert.equal(receipt.kind, "unsettled");
  assert.equal(receipt.nodeRefusal, "watchdog");
  assert.equal(receipt.helperClosed, true);
});

test("budget: three cold interactive chains, each held to the ORIGINAL absolute 5 s selector cutoff after two route reads", windowsOnly, async (t) => {
  // One absolute cutoff on the shared monotonic counter, taken BEFORE the two modelled route reads (really waited) and
  // carried into the native helper. Readiness requires the native resume stamp strictly before it; a miss is cancelled
  // or refused before ResumeThread (zero resume), never a larger timeout.
  const nowMs = (): number => Number(process.hrtime.bigint()) / 1e6;
  const samples: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 3; i += 1) {
    const selectorStart = nowMs();
    const selectorEnd = selectorStart + WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS;
    for (let read = 0; read < ROUTE_READS; read += 1) await sleep(MODELLED_ROUTE_READ_MS);
    const afterReads = nowMs();
    const remainingMs = Math.floor(selectorEnd - afterReads);
    assert.ok(remainingMs > 0 && remainingMs <= WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS - ROUTE_READS * MODELLED_ROUTE_READ_MS);
    const s = await open("exact", answer("grant"), { deadlineMs: remainingMs, notAfterCounterMs: selectorEnd });
    if (s.ready.kind === "resumed") {
      const selectorToResumedMs = s.ready.launch.resumedCounterMs - selectorStart;
      assert.ok(selectorToResumedMs <= WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS, "native resume inside the ORIGINAL selector window");
      await s.until(PROMPT);
      s.ready.pty.write("budget\r");
      await s.until("ECHO budget");
      s.ready.pty.kill();
      const receipt = await s.settled;
      evidence(t, `budget-${i}`, receipt, s.progress);
      assert.equal(receipt.kind, "detached", `detached, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
      samples.push({ kind: "resumed", readsMs: Math.round(afterReads - selectorStart), remainingMs, selectorToResumedMs: Math.round(selectorToResumedMs * 10) / 10, spawnToResumedMs: receipt.timing.resumedMs, spawnToBoundMs: receipt.timing.tboundMs });
    } else {
      const receipt = s.ready.receipt;
      evidence(t, `budget-${i}`, receipt, s.progress);
      assert.ok(receipt.facts.kind === "cancelled" || receipt.facts.kind === "refused", `a miss is cancelled or refused natively, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
      assertZeroResume(receipt);
      assertSettled(receipt);
      samples.push({ kind: `miss:${receipt.facts.kind}`, stage: receipt.stage, remainingMs });
    }
  }
  const resumed = samples.filter((sample) => sample.kind === "resumed");
  t.diagnostic(`PRG_CONPTY_INTERACTIVE_BUDGET_RUNS ${JSON.stringify({
    selectorMaxAgeMs: WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS,
    routeReads: `${ROUTE_READS}x${MODELLED_ROUTE_READ_MS}ms (modelled, really waited inside the same absolute cutoff)`,
    samples, resumed: resumed.length, misses: samples.length - resumed.length,
    worstSelectorToResumedMs: resumed.length > 0 ? Math.max(...resumed.map((sample) => sample.selectorToResumedMs as number)) : null,
  })}`);
});
