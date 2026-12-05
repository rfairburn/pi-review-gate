/**
 * Directed tests for the inert private one-use selector handoff and pre-resume
 * grant boundary (`src/session-host/windows-conpty-private-handoff.ts`).
 *
 * Deliberately NOT a top-level suite file: `npm run test:run` and the Windows
 * coverage manifest only see `tests/*.test.ts`; the parent registers cases.
 * Run explicitly after `npm run build:test`:
 *
 *   node --test dist-test/tests/windows-conpty-private-handoff/private-handoff.test.js
 *
 * The portable cases exercise the control and record grammars, the
 * classifier (including `uncertain`), the renderer (no locator can be rendered),
 * script hygiene, and inertness. The Windows cases run the REAL native chain on
 * owned synthetic processes only: a trusted System32 PowerShell helper, an inert
 * synthetic wrapper on an owned inbox pseudoconsole, its synthetic suspended
 * client, and (one scenario) an impostor. They use a random synthetic locator
 * that names nothing, launch no provider, touch no configuration, daemon, or
 * file, and verify their own settlement from the helper's kernel facts (client
 * terminated by handle where held, job empty on the owned job handle, pipe and
 * pseudoconsole closed, output at EOF, every handle closed) and that the helper
 * itself closed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS } from "../../src/session-host/native-windows-claude-attach-selector-commitment";
import { WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS } from "../../src/session-host/native-windows-claude-held-attach-coordinator";
import { resolveTrustedSystemPowerShell } from "../../src/session-host/network/peer-state-windows-permissions";
import {
  WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOTSTRAP_TEMPLATE,
  WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOT_FAIL_MIN,
  WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TAG_BASE,
  WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_ARGS,
  WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TEMPLATE,
  WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT,
  WINDOWS_CONPTY_PRIVATE_HANDOFF_IMPOSTOR_TEMPLATE,
  WINDOWS_CONPTY_PRIVATE_HANDOFF_SOURCE_TEMPLATE,
  WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_EXIT,
  WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_TEMPLATE,
  buildWindowsConptyPrivateHandoffLaunch,
  classifyWindowsConptyPrivateHandoffExit,
  parseWindowsConptyPrivateHandoffRecord,
  runWindowsConptyPrivateHandoffProof,
  windowsConptyPrivateHandoffAck,
  windowsConptyPrivateHandoffClientTag,
  windowsConptyPrivateHandoffControlFrame,
  type WindowsConptyPrivateHandoffClientReport,
  type WindowsConptyPrivateHandoffDecision,
  type WindowsConptyPrivateHandoffExit,
  type WindowsConptyPrivateHandoffOwner,
  type WindowsConptyPrivateHandoffReceipt,
  type WindowsConptyPrivateHandoffRunOptions,
  type WindowsConptyPrivateHandoffScenario,
} from "../../src/session-host/windows-conpty-private-handoff";

const NONCE = "0123456789abcdef0123456789abcdef";
const PIPE = `prg-hof1-${"ab".repeat(16)}`;
const LOCATOR = "c0ffee".repeat(10) + "c0ff";
const TOKEN = "fedcba9876543210fedcba9876543210";
const REPO = typeof __dirname === "string" ? join(__dirname, "..", "..", "..") : process.cwd();
/** Attempt deadline (helper spawn through client resume) for the real cases; latency is measured, not bought. */
const ATTEMPT_DEADLINE_MS = 10_000;
/** The held attach coordinator's measured bounded route read (two per attempt: mint and commit). */
const MODELLED_ROUTE_READ_MS = 900;
const ROUTE_READS = 2;

/* ------------------------------------------------------------ portable */

test("derivations: locator-bound ack and client tag are deterministic, domain-separated, and in range", () => {
  assert.match(windowsConptyPrivateHandoffAck(NONCE, LOCATOR), /^[0-9a-f]{16}$/u);
  assert.equal(windowsConptyPrivateHandoffAck(NONCE, LOCATOR), windowsConptyPrivateHandoffAck(NONCE, LOCATOR));
  assert.notEqual(windowsConptyPrivateHandoffAck(NONCE, LOCATOR), windowsConptyPrivateHandoffAck("f".repeat(32), LOCATOR), "bound to the attempt nonce");
  const tag = windowsConptyPrivateHandoffClientTag(LOCATOR);
  assert.ok(tag >= WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TAG_BASE && tag < WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TAG_BASE + 0x0100_0000);
  assert.notEqual(tag, windowsConptyPrivateHandoffClientTag("0".repeat(64)));
});

test("control frames: closed grammar, literal values only", () => {
  assert.equal(windowsConptyPrivateHandoffControlFrame({ kind: "locator", nonce: NONCE, locator: LOCATOR }), `LOC ${NONCE} ${LOCATOR}\n`);
  assert.equal(windowsConptyPrivateHandoffControlFrame({ kind: "grant", nonce: NONCE, clientPid: "4242", clientCreation: "134408589680607093", token: TOKEN }),
    `GRANT ${NONCE} seq=1 pid=4242 ct=134408589680607093 token=${TOKEN}\n`);
  assert.equal(windowsConptyPrivateHandoffControlFrame({ kind: "veto", nonce: NONCE }), `VETO ${NONCE} seq=1\n`);
  assert.equal(windowsConptyPrivateHandoffControlFrame({ kind: "cancel", nonce: NONCE }), `CANCEL ${NONCE}\n`);
  const bad: Array<() => string> = [
    () => windowsConptyPrivateHandoffControlFrame({ kind: "locator", nonce: NONCE, locator: LOCATOR.toUpperCase() }),
    () => windowsConptyPrivateHandoffControlFrame({ kind: "locator", nonce: NONCE, locator: `${LOCATOR}\nVETO` }),
    () => windowsConptyPrivateHandoffControlFrame({ kind: "locator", nonce: "x", locator: LOCATOR }),
    () => windowsConptyPrivateHandoffControlFrame({ kind: "grant", nonce: NONCE, clientPid: "0", clientCreation: "1", token: TOKEN }),
    () => windowsConptyPrivateHandoffControlFrame({ kind: "grant", nonce: NONCE, clientPid: "1 2", clientCreation: "1", token: TOKEN }),
    () => windowsConptyPrivateHandoffControlFrame({ kind: "grant", nonce: NONCE, clientPid: "1", clientCreation: "1", token: LOCATOR }),
    () => windowsConptyPrivateHandoffControlFrame({ kind: "grant", nonce: NONCE, clientPid: "1", clientCreation: "1", token: TOKEN, seq: 1.5 }),
  ];
  for (const render of bad) assert.throws(render);
});

test("record grammar is closed: nonce, tag, token shape, and exact progress facts", () => {
  assert.deepEqual(parseWindowsConptyPrivateHandoffRecord(`PRG-HOF1 ${NONCE} CLIENT pid=12 creation=34 t=5.250`, NONCE),
    { tag: "CLIENT", facts: { pid: "12", creation: "34", t: "5.250" } });
  const refused = [
    `PRG-HOF1 ${"f".repeat(32)} HELD pid=12 creation=3 t=1`,
    `PRG-HOF1 ${NONCE} NOPE t=1`,
    `PRG-HOF1 ${NONCE} HELD pid=12 pid=13 creation=3 t=1`,
    `PRG-HOF1 ${NONCE} HELD pid= creation=3 t=1`,
    `PRG-HOF1 ${NONCE} CLIENT pid=12 creation=34 t=5 locator=${"a".repeat(20)}`,
    `PRG-HOF1 ${NONCE} CLIENT pid=12 t=5`,
    `PRG-HOF1 ${NONCE} CLIENT pid=abc creation=34 t=5`,
    `PRG-HOF1 ${NONCE} CLIENT pid=12 creation=bad t=5`,
    `PRG-HOF1 ${NONCE} CLIENT pid=12 creation=34 t=late`,
    `PRG-HOF1 ${NONCE} CLIENT pid=0 creation=34 t=5`,
    `PRG-HOF1 ${NONCE} HELD pid=12 creation=0x22 t=5`,
    `PRG-HOF1 ${NONCE} PEER pid=12 t=1.2345`,
    `PRG-HOF1 ${NONCE} RESUMED  t=1`,
    `PRG-HOF1 ${NONCE} PEER pid=a/b t=1`,
    `x PRG-HOF1 ${NONCE} BOOT t=1`,
  ];
  for (const line of refused) assert.equal(parseWindowsConptyPrivateHandoffRecord(line, NONCE), undefined, line);
});

const settledFacts = { jobEmpty: "1", pipeClosed: "1", pipeIoSettled: "1", pcClosed: "1", ptyEof: "1", handlesClosed: "1" };

function completedFacts(): Record<string, string> {
  return {
    kind: "completed", stage: "settled", conpty: "system", pipeInherit: "0",
    wrapPid: "4242", wrapCt: "134408589680607093", wrapResumed: "1", peerPid: "4242", peerSame: "1", peerCtMatch: "1", peerAlive: "1",
    locSent: "1", clientSuspendCount: "1", clientSuspendEdge: "1", clientCmdline: "1", clientAdmitted: "1", wrapEof: "1", controlSealed: "1", clientPid: "4343", clientCt: "134408589690000000", decision: "grant",
    clientResumeAttempted: "1", clientResumePrev: "1", clientOperand: "1", bye: "1", wrapExit: "0", resumed: "1", resumeCount: "1",
    ...settledFacts,
    t_boot: "1100.5", t_held: "1300.000", t_peer: "1400.000", t_located: "1450.000", t_client: "1500.000", t_granted: "1510.000", t_resumed: "1520.000",
  };
}

function progressFor(f: Record<string, string>, upTo: number): string[] {
  const all = [
    `PRG-HOF1 ${NONCE} BOOT t=${f.t_boot}`,
    `PRG-HOF1 ${NONCE} HELD pid=${f.wrapPid} creation=${f.wrapCt} t=${f.t_held}`,
    `PRG-HOF1 ${NONCE} PEER pid=${f.peerPid} t=${f.t_peer}`,
    `PRG-HOF1 ${NONCE} LOCATED t=${f.t_located}`,
    `PRG-HOF1 ${NONCE} CLIENT pid=${f.clientPid} creation=${f.clientCt} t=${f.t_client}`,
    `PRG-HOF1 ${NONCE} GRANTED t=${f.t_granted}`,
    `PRG-HOF1 ${NONCE} RESUMED t=${f.t_resumed}`,
  ];
  return all.slice(0, upTo);
}

function transcript(progress: readonly string[], facts: Record<string, string>): string {
  return progress.map((line) => `${line}\n`).join("") + `PRG-HOF1 ${NONCE} FINAL ${Object.entries(facts).map(([k, v]) => `${k}=${v}`).join(" ")}\n`;
}

function classify(stdout: string, code: number | null, extra: Partial<WindowsConptyPrivateHandoffExit> = {}): WindowsConptyPrivateHandoffReceipt {
  return classifyWindowsConptyPrivateHandoffExit({ stdout: Buffer.from(stdout, "ascii"), code, signal: null, nonce: NONCE, spawnAtMs: 1000, secrets: [LOCATOR, TOKEN], ...extra });
}

const GRANTED = { grantSent: true, decision: "grant" as const };

test("classifier accepts only the exact completed transcript with a written grant", () => {
  const f = completedFacts();
  const ok = classify(transcript(progressFor(f, 7), f), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.completed, GRANTED);
  assert.equal(ok.kind, "completed", ok.nodeRefusal);
  assert.equal(ok.timing.resumedMs, 520);
  const exit = WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.completed;
  const mutations: Array<[string, string, number | null, Partial<WindowsConptyPrivateHandoffExit>]> = [
    ["no grant was written", transcript(progressFor(f, 7), f), exit, {}],
    ["missing RESUMED", transcript(progressFor(f, 6), f), exit, GRANTED],
    ["reordered", transcript([...progressFor(f, 5), progressFor(f, 7)[6]!, progressFor(f, 7)[5]!], f), exit, GRANTED],
    ["repeated CLIENT", transcript([...progressFor(f, 5), progressFor(f, 5)[4]!, ...progressFor(f, 7).slice(5)], f), exit, GRANTED],
    ["wrong exit code", transcript(progressFor(f, 7), f), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.refused, GRANTED],
    ["PEER names another pid", transcript(progressFor({ ...f, peerPid: "9" }, 7), f), exit, GRANTED],
    ["peer object differs", transcript(progressFor(f, 7), { ...f, peerSame: "0" }), exit, GRANTED],
    ["peer creation differs", transcript(progressFor(f, 7), { ...f, peerCtMatch: "0" }), exit, GRANTED],
    ["second resume", transcript(progressFor(f, 7), { ...f, resumeCount: "2" }), exit, GRANTED],
    ["resume not proven", transcript(progressFor(f, 7), { ...f, clientResumePrev: "0" }), exit, GRANTED],
    ["client never suspended", transcript(progressFor(f, 7), { ...f, clientSuspendCount: "0" }), exit, GRANTED],
    ["client not suspended at the edge", transcript(progressFor(f, 7), { ...f, clientSuspendEdge: "0" }), exit, GRANTED],
    ["client command line differs", transcript(progressFor(f, 7), { ...f, clientCmdline: "0" }), exit, GRANTED],
    ["client never admitted", transcript(progressFor(f, 7), { ...f, clientAdmitted: undefined } as unknown as Record<string, string>), exit, GRANTED],
    ["no clean wrapper EOF after BYE", transcript(progressFor(f, 7), { ...f, wrapEof: "0" }), exit, GRANTED],
    ["operand mismatch", transcript(progressFor(f, 7), { ...f, clientOperand: "0" }), exit, GRANTED],
    ["pipe left open", transcript(progressFor(f, 7), { ...f, pipeClosed: "0" }), exit, GRANTED],
    ["pipe closed but its I/O never settled", transcript(progressFor(f, 7), { ...f, pipeClosed: "1", pipeIoSettled: "0" }), exit, GRANTED],
    ["decision stream never sealed", transcript(progressFor(f, 7), { ...f, controlSealed: "0" }), exit, GRANTED],
    ["job not empty", transcript(progressFor(f, 7), { ...f, jobEmpty: "0" }), exit, GRANTED],
    ["inheritable pipe", transcript(progressFor(f, 7), { ...f, pipeInherit: "1" }), exit, GRANTED],
    ["locator in transcript", transcript(progressFor(f, 7), { ...f, note: LOCATOR }), exit, GRANTED],
    ["token in transcript", transcript(progressFor(f, 7), { ...f, note: TOKEN }), exit, GRANTED],
    ["trailing bytes", `${transcript(progressFor(f, 7), f)}x`, exit, GRANTED],
    ["record after FINAL", `${transcript(progressFor(f, 7), f)}${progressFor(f, 1)[0]}\n`, exit, GRANTED],
    ["foreign nonce", transcript(progressFor(f, 7), f).replace(`PRG-HOF1 ${NONCE} FINAL`, `PRG-HOF1 ${"9".repeat(32)} FINAL`), exit, GRANTED],
  ];
  for (const [label, stdout, code, extra] of mutations) {
    const receipt = classify(stdout, code, extra);
    assert.notEqual(receipt.kind, "completed", label);
    assert.ok(receipt.kind === "unsettled" || receipt.kind === "uncertain", `${label}: ${receipt.kind}`);
    if (extra.grantSent === true) assert.equal(receipt.kind, "uncertain", `${label}: a written grant without a settled verdict is uncertain`);
  }
});

test("classifier: veto, refusal, and cancellation must show zero resume; a written grant without a verdict is uncertain", () => {
  const base = completedFacts();
  const veto = {
    ...base, kind: "vetoed", stage: "decide", decision: "veto", resumed: "0", resumeCount: "0", clientTerminated: "1",
    clientResumeAttempted: undefined, clientResumePrev: undefined, clientOperand: undefined, bye: undefined, wrapExit: undefined,
    t_granted: undefined, t_resumed: undefined,
  } as Record<string, string | undefined>;
  const vetoFacts = Object.fromEntries(Object.entries(veto).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const vetoed = classify(transcript(progressFor(vetoFacts, 5), vetoFacts), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.vetoed, { decision: "veto" });
  assert.equal(vetoed.kind, "vetoed", vetoed.nodeRefusal);
  assert.notEqual(classify(transcript(progressFor(vetoFacts, 5), { ...vetoFacts, resumed: "1" }), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.vetoed).kind, "vetoed");
  assert.notEqual(classify(transcript(progressFor(vetoFacts, 5), { ...vetoFacts, clientResumeAttempted: "1" }), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.vetoed).kind, "vetoed");
  assert.notEqual(classify(transcript(progressFor(vetoFacts, 5), { ...vetoFacts, clientTerminated: "0" }), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.vetoed).kind, "vetoed");

  const refusedFacts = { ...vetoFacts, kind: "refused", stage: "grant-binding", decision: "grant" };
  const refused = classify(transcript(progressFor(refusedFacts, 5), refusedFacts), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.refused, GRANTED);
  assert.equal(refused.kind, "refused", "a helper verdict of zero resume after a written grant is authoritative");
  assert.notEqual(classify(transcript(progressFor(refusedFacts, 5), { ...refusedFacts, clientResumeAttempted: "1" }), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.refused, GRANTED).kind, "refused");
  assert.equal(classify(transcript(progressFor(refusedFacts, 5), refusedFacts), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.refused).kind, "unsettled",
    "a consumed grant Node never wrote is refused");

  const uncertainFacts = { ...refusedFacts, kind: "uncertain", stage: "client-resume", clientResumeAttempted: "1", clientResumePrev: "-1", t_granted: "1510.000" };
  assert.equal(classify(transcript(progressFor(uncertainFacts, 6), uncertainFacts), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.uncertain, GRANTED).kind, "uncertain");
  assert.equal(classify("", null, GRANTED).kind, "uncertain", "no record after a written grant");
  assert.equal(classify(`PRG-HOF1 ${NONCE} BOOT t=1\n`, null, GRANTED).kind, "uncertain", "no FINAL after a written grant");
  assert.equal(classify("", WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOT_FAIL_MIN).kind, "not-created");
  // not-created after resource acquisition requires the checked teardown to have settled every acquired resource.
  const nc = WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT["not-created"];
  const boot = progressFor(completedFacts(), 1);
  const acquired = { kind: "not-created", stage: "wrapper", t_boot: "1100.5", acquired: "1", conpty: "system", cause: "cancel", ...settledFacts };
  assert.equal(classify(transcript(boot, acquired), nc).kind, "not-created");
  assert.equal(classify(transcript(boot, { kind: "not-created", stage: "ps-version", t_boot: "1100.5" }), nc).kind, "not-created");
  const early = { kind: "not-created", stage: "job-limit", t_boot: "1100.5", acquired: "1", jobEmpty: "1", pipeClosed: "na", pipeIoSettled: "na", pcClosed: "na", ptyEof: "na", handlesClosed: "1" };
  assert.equal(classify(transcript(boot, early), nc).kind, "not-created");
  for (const [label, facts] of [
    ["acquired without teardown", { kind: "not-created", stage: "wrapper", t_boot: "1100.5", acquired: "1", conpty: "system" }],
    ["job not witnessed empty", { ...acquired, jobEmpty: "0" }],
    ["pipe closed but its pending I/O never settled", { ...acquired, pipeClosed: "1", pipeIoSettled: "0" }],
    ["pipe made with the pseudoconsole but not closed", { ...acquired, pipeClosed: "na", pipeIoSettled: "na" }],
    ["pseudoconsole made but not closed", { ...acquired, pcClosed: "na" }],
    ["pseudoconsole not drained", { ...acquired, ptyEof: "0" }],
    ["handle close failed", { ...acquired, handlesClosed: "0" }],
    ["direct termination before creation", { ...acquired, clientTerminated: "1" }],
    ["settlement facts without acquisition", { kind: "not-created", stage: "ps-version", t_boot: "1100.5", jobEmpty: "1" }],
  ] as Array<[string, Record<string, string>]>) {
    assert.equal(classify(transcript(boot, facts), nc).kind, "unsettled", label);
  }
  assert.equal(classify("", 1).kind, "spawn-uncertain");
  const unsettledFacts = { kind: "unsettled", stage: "teardown" };
  assert.equal(classify(transcript([], unsettledFacts), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.unsettled).kind, "unsettled");
  assert.equal(classify(transcript([], unsettledFacts), WINDOWS_CONPTY_PRIVATE_HANDOFF_EXIT.unsettled, GRANTED).kind, "uncertain");
});

test("renderer: takes no locator, renders identity marks once, and refuses malformed input", () => {
  const launch = buildWindowsConptyPrivateHandoffLaunch({
    powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    scenario: "exact", counterDeadlineMs: 123_456.5, nonce: NONCE, pipeName: PIPE, env: { SystemRoot: "C:\\Windows" },
  });
  const rendered = [launch.source, launch.wrapperSource, launch.clientArgs, launch.clientProgram, ...launch.args, JSON.stringify(launch.env)];
  for (const text of rendered) {
    assert.equal(/__[A-Z0-9_]+__/u.test(text), false, "no unbound placeholder");
    assert.equal(/LOC [0-9a-f]{32} [0-9a-f]{64}/u.test(text), false, "no locator frame can be rendered");
  }
  assert.equal(launch.wrapperSource.split("@@SRV_PID@@").length, 2);
  assert.equal(launch.wrapperSource.split("@@SRV_CT@@").length, 2);
  assert.ok(launch.source.includes(PIPE), "the helper creates exactly the rendered pipe name");
  assert.ok(launch.wrapperSource.includes(PIPE));
  assert.equal(launch.args.length, 5);
  // The client is the pinned inert target: a fixed locator-free one-line program read from its private stdin
  // (`-File -`), and the locator only as its final argv DATA operand, never script text.
  assert.equal(launch.clientArgs, WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_ARGS);
  assert.equal(launch.clientArgs, "-NoLogo -NoProfile -NonInteractive -File -");
  assert.equal(/-Command|-EncodedCommand|\$|;/u.test(launch.clientArgs), false, "client arguments carry no script text");
  assert.equal(/[\r\n]/u.test(launch.clientProgram), false, "client program is one line");
  assert.ok(launch.clientProgram.includes("[Environment]::GetCommandLineArgs()"), "operand is read as argv data");
  assert.equal(/\$args|Invoke-Expression|\biex\b|ScriptBlock|\. \$|& \$/iu.test(launch.clientProgram), false, "operand is never evaluated");
  for (const text of [launch.clientArgs, launch.clientProgram, launch.source, launch.wrapperSource, ...launch.args, JSON.stringify(launch.env)]) {
    assert.equal(/[0-9a-f]{64}/u.test(text), false, "every launch field is locator-free");
  }
  assert.equal(launch.startupFrame.subarray(0, 9).toString("ascii"), "PRG-HOF1 ");
  const input = { powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", scenario: "exact" as const, counterDeadlineMs: 1, nonce: NONCE, pipeName: PIPE, env: {} };
  assert.throws(() => buildWindowsConptyPrivateHandoffLaunch({ ...input, nonce: "x" }));
  assert.throws(() => buildWindowsConptyPrivateHandoffLaunch({ ...input, pipeName: "prg-hof1-short" }));
  assert.throws(() => buildWindowsConptyPrivateHandoffLaunch({ ...input, pipeName: `..\\${PIPE}` }));
  assert.throws(() => buildWindowsConptyPrivateHandoffLaunch({ ...input, scenario: "nope" as WindowsConptyPrivateHandoffScenario }));
  assert.throws(() => buildWindowsConptyPrivateHandoffLaunch({ ...input, counterDeadlineMs: Number.NaN }));
  assert.throws(() => buildWindowsConptyPrivateHandoffLaunch({ ...input, env: { "A=B": "1" } }));
});

test("script hygiene: PowerShell 5.1 templates carry no backtick, dollar-brace, or alias-shadowed function", () => {
  for (const [label, template] of Object.entries({
    bootstrap: WINDOWS_CONPTY_PRIVATE_HANDOFF_BOOTSTRAP_TEMPLATE,
    source: WINDOWS_CONPTY_PRIVATE_HANDOFF_SOURCE_TEMPLATE,
    wrapper: WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_TEMPLATE,
    impostor: WINDOWS_CONPTY_PRIVATE_HANDOFF_IMPOSTOR_TEMPLATE,
    client: WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TEMPLATE,
  })) {
    assert.equal(template.includes("`"), false, `${label}: no backtick`);
    assert.equal(template.includes("${"), false, `${label}: no dollar-brace`);
    // Built-in aliases (r, w, rd, sc, ...) silently win over same-named functions; every function is prefixed.
    for (const match of template.matchAll(/function ([A-Za-z]+)/gu)) {
      assert.match(match[1]!, /^(Hf|Hw)[A-Z]/u, `${label}: function ${match[1]} is prefixed`);
    }
  }
  // The wrapper never reads its console: control arrives only on the authenticated pipe.
  assert.equal(/\[Console\]::In|ReadLine|ReadKey|Read-Host/u.test(WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_TEMPLATE), false);
  assert.equal(/\[Console\]::In|ReadLine|ReadKey|Read-Host|\[Console\]::Out/u.test(WINDOWS_CONPTY_PRIVATE_HANDOFF_CLIENT_TEMPLATE), false);
  // Admission reads the suspend count without mutation: no SuspendThread anywhere, and ResumeThread only at the
  // owned wrapper/impostor resume and the single client resume edge.
  const helper = WINDOWS_CONPTY_PRIVATE_HANDOFF_SOURCE_TEMPLATE;
  assert.equal(/SuspendThread/u.test(helper), false, "the helper never calls SuspendThread");
  assert.equal(/SuspendThread/u.test(WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_TEMPLATE), false);
  const resumeCalls = [...helper.matchAll(/\$K::ResumeThread\(([^)]*)\)/gu)].map((m) => m[1]);
  assert.deepEqual(resumeCalls, ["$p.T", "$Cli.T"], "exactly the owned-process resume and the client edge");
  const admit = helper.slice(helper.indexOf("function HfClientAdmit"), helper.indexOf("HfMark 't_boot'"));
  assert.equal(/ResumeThread|SuspendThread|TerminateProcess/u.test(admit), false, "admission is read-only");
  assert.ok(helper.includes("NtQueryInformationThread($t,35,"), "the suspend count is a read-only ThreadSuspendCount query");
  // The helper never derives control from pseudoconsole output and never scans processes or handles.
  assert.equal(/Get-Process|Win32_Process|NtQuerySystemInformation|EnumProcesses|CreateToolhelp32Snapshot/u.test(WINDOWS_CONPTY_PRIVATE_HANDOFF_SOURCE_TEMPLATE), false);
});

test("pipe reads: only a successful zero-byte read is EOF; every unsuccessful read is a read fault, never wrapEof", () => {
  const helper = WINDOWS_CONPTY_PRIVATE_HANDOFF_SOURCE_TEMPLATE.replace(/\r\n/gu, "\n");
  const pump = helper.slice(helper.indexOf("function HfPipePump{"), helper.indexOf("function HfPipeState{"));
  assert.ok(pump.length > 0, "the pipe pump is present");
  assert.equal(pump.split("$Pf.Eof=$true").length, 2, "the pump sets EOF in exactly one place");
  assert.ok(pump.includes("$n=$t.Result;if($n -eq 0){$Pf.Eof=$true;return}"), "EOF only after a completed zero-byte read");
  assert.ok(pump.includes("catch{HfPipeFault 'threw';return}"), "a read that throws on issue is a read fault");
  assert.ok(pump.includes("if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;if($t.IsCanceled){HfPipeFault 'cancelled'}else{HfPipeFault 'faulted'};return}"),
    "cancelled and faulted reads are read faults whose exception is observed");
  assert.ok(helper.includes("function HfPipeFault([string]$why){$Pf.Bad=$true;$Pf.ReadFault=$true;"), "a read fault is Bad plus ReadFault");
  const end = helper.slice(helper.indexOf("$S.Stage='wrapper-end'"), helper.indexOf("HfCtl 'complete'"));
  const eofAt = end.indexOf("$F.wrapEof='1'");
  assert.ok(eofAt > 0 && end.split("$F.wrapEof='1'").length === 2, "wrapEof is recorded once, at wrapper-end");
  assert.ok(end.slice(0, eofAt).endsWith("if(-not $Pf.Eof -or $Pf.Bad -or $Pf.ReadFault){HfStop 'failed' 'wrapper-eof'};"),
    "wrapEof requires EOF with no failure immediately before it");
  assert.ok(end.split("HfStop 'failed' 'wrapper-read-fault'").length - 1 >= 4, "every wrapper-end read failure is wrapper-read-fault");
  assert.ok(end.indexOf("if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'}\n")
    < end.indexOf("HfStop 'failed' 'wrapper-bye-trailing'"), "a read fault is classified before trailing content");
});

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}

test("inert: no product module imports the handoff boundary; the coordinator still refuses selector-transport-unavailable", () => {
  const importers = walk(join(REPO, "src"))
    .filter((path) => !path.endsWith("windows-conpty-private-handoff.ts"))
    .filter((path) => readFileSync(path, "utf8").includes("windows-conpty-private-handoff"));
  assert.deepEqual(importers, []);
  const coordinator = readFileSync(join(REPO, "src", "session-host", "native-windows-claude-held-attach-coordinator.ts"), "utf8");
  assert.ok(coordinator.includes("\"selector-transport-unavailable\""));
});

test("runner refuses before spawning: platform, interpreter, deadline, owner, abort", async () => {
  const owner: WindowsConptyPrivateHandoffOwner = () => "veto";
  const base = { powershellPath: resolveTrustedSystemPowerShell() ?? "C:\\nope\\powershell.exe", scenario: "exact" as const, deadlineMs: 1_000, owner };
  if (process.platform !== "win32") {
    assert.equal((await runWindowsConptyPrivateHandoffProof(base)).nodeRefusal, "unsupported-platform");
    return;
  }
  assert.equal((await runWindowsConptyPrivateHandoffProof({ ...base, powershellPath: "C:\\Temp\\powershell.exe" })).nodeRefusal, "untrusted-interpreter");
  assert.equal((await runWindowsConptyPrivateHandoffProof({ ...base, deadlineMs: 0 })).nodeRefusal, "deadline-range");
  assert.equal((await runWindowsConptyPrivateHandoffProof({ ...base, deadlineMs: 15_001 })).nodeRefusal, "deadline-range");
  assert.equal((await runWindowsConptyPrivateHandoffProof({ ...base, notAfterCounterMs: Number.NaN })).nodeRefusal, "deadline-range");
  assert.equal((await runWindowsConptyPrivateHandoffProof({ ...base, notAfterCounterMs: 1 })).nodeRefusal, "deadline-expired",
    "an absolute cutoff that already passed spawns nothing");
  assert.equal((await runWindowsConptyPrivateHandoffProof({ ...base, owner: undefined as unknown as WindowsConptyPrivateHandoffOwner })).nodeRefusal, "owner");
  assert.equal((await runWindowsConptyPrivateHandoffProof({ ...base, watchdogMs: 10_000_000 })).nodeRefusal, "watchdog-range");
  const aborted = new AbortController();
  aborted.abort();
  const none = await runWindowsConptyPrivateHandoffProof({ ...base, signal: aborted.signal });
  assert.equal(none.nodeRefusal, "aborted");
  assert.equal(none.grantSent, false);
});

/* ------------------------------------------------------------- Windows */

const windowsOnly = { skip: process.platform !== "win32" ? "Windows-only native handoff boundary" : false };

function trustedPowerShell(): string {
  const path = resolveTrustedSystemPowerShell();
  assert.ok(path !== null, "the host resolves its trusted System32 Windows PowerShell");
  return path;
}

interface Run {
  readonly receipt: WindowsConptyPrivateHandoffReceipt;
  readonly progress: string[];
  readonly reports: WindowsConptyPrivateHandoffClientReport[];
}

async function run(
  scenario: WindowsConptyPrivateHandoffScenario,
  owner: WindowsConptyPrivateHandoffOwner,
  extra: Partial<WindowsConptyPrivateHandoffRunOptions> = {},
): Promise<Run> {
  const progress: string[] = [];
  const reports: WindowsConptyPrivateHandoffClientReport[] = [];
  const receipt = await runWindowsConptyPrivateHandoffProof({
    powershellPath: trustedPowerShell(),
    scenario,
    deadlineMs: ATTEMPT_DEADLINE_MS,
    owner: (report, control) => { reports.push(report); return owner(report, control); },
    ...extra,
    onProgress: (p) => { progress.push(p.record.tag); extra.onProgress?.(p); },
  });
  return { receipt, progress, reports };
}

const answer = (decision: WindowsConptyPrivateHandoffDecision): WindowsConptyPrivateHandoffOwner => () => decision;

function evidence(t: { diagnostic(message: string): void }, label: string, r: Run): void {
  const f = r.receipt.facts;
  const json = JSON.stringify({
    case: label, kind: r.receipt.kind, stage: r.receipt.stage, nodeRefusal: r.receipt.nodeRefusal, decision: r.receipt.decision,
    grantSent: r.receipt.grantSent, progress: r.progress, osBuild: f.osBuild, conpty: f.conpty,
    peer: { same: f.peerSame, alive: f.peerAlive, frame: f.peerFrame }, control: f.control, cause: f.cause,
    client: { suspendCount: f.clientSuspendCount, suspendEdge: f.clientSuspendEdge, cmdline: f.clientCmdline, admitted: f.clientAdmitted, attempted: f.clientResumeAttempted, prev: f.clientResumePrev, operand: f.clientOperand, terminated: f.clientTerminated },
    resume: { resumed: f.resumed, count: f.resumeCount }, wrapExit: f.wrapExit, wrapEof: f.wrapEof, acquired: f.acquired,
    settlement: { jobEmpty: f.jobEmpty, pipeClosed: f.pipeClosed, pcClosed: f.pcClosed, ptyEof: f.ptyEof, handles: f.handlesClosed },
    timing: r.receipt.timing,
  });
  // Redaction: neither a 64-hex locator nor a 32-hex token can appear in a receipt (PIDs and FILETIMEs are decimal).
  assert.equal(/[0-9a-f]{32}/u.test(JSON.stringify(r.receipt)), false, "the receipt carries no locator or grant token");
  t.diagnostic(`PRG_CONPTY_PRIVATE_HANDOFF ${json}`);
}

function assertSettled(receipt: WindowsConptyPrivateHandoffReceipt): void {
  const f = receipt.facts;
  assert.equal(f.jobEmpty, "1", "the owned job was witnessed empty on its own handle");
  assert.equal(f.pipeClosed, "1", "the owned pipe handle was closed");
  assert.equal(f.pipeIoSettled, "1", "pending pipe connect/read I/O was cancelled and witnessed complete before the close");
  assert.equal(f.pcClosed, "1", "the owned pseudoconsole was closed");
  assert.equal(f.ptyEof, "1", "pseudoconsole output reached EOF");
  assert.equal(f.handlesClosed, "1", "every owned handle closed, each close checked");
  assert.notEqual(f.clientTerminated, "0", "a held client was terminated by its handle");
  assert.ok(receipt.timing.closeMs !== undefined, "the helper process itself closed");
}

/** A not-created stop after acquisition: the checked teardown settled every acquired resource and terminated no process. */
function assertAcquiredSettled(receipt: WindowsConptyPrivateHandoffReceipt, madePty: boolean): void {
  const f = receipt.facts;
  assert.equal(f.acquired, "1", "the owned job had been acquired");
  assert.equal(f.jobEmpty, "1", "the owned job was witnessed empty on its own handle");
  assert.equal(f.handlesClosed, "1", "every owned handle closed, each close checked");
  assert.equal(f.pipeClosed, madePty ? "1" : "na");
  assert.equal(f.pipeIoSettled, madePty ? "1" : "na", "the issued WaitForConnectionAsync was cancelled and witnessed complete");
  assert.equal(f.pcClosed, madePty ? "1" : "na", "the pseudoconsole was closed on its background thread");
  assert.equal(f.ptyEof, madePty ? "1" : "na", "pseudoconsole output drained to EOF");
  assert.equal(f.clientTerminated, undefined, "no process was terminated directly");
  assert.equal(f.resumed, undefined);
  assert.ok(receipt.timing.closeMs !== undefined, "the helper process itself closed");
}

function assertZeroResume(receipt: WindowsConptyPrivateHandoffReceipt): void {
  assert.equal(receipt.facts.resumed, "0", "the client was never resumed");
  assert.equal(receipt.facts.resumeCount, "0");
  assert.equal(receipt.facts.clientResumeAttempted, undefined, "ResumeThread was never called on the client");
}

async function refusal(t: { diagnostic(message: string): void }, scenario: WindowsConptyPrivateHandoffScenario, stage: string, owner = answer("grant")): Promise<Run> {
  const r = await run(scenario, owner);
  evidence(t, scenario, r);
  assert.equal(r.receipt.kind, "refused", `refused, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.equal(r.receipt.stage, stage);
  assertZeroResume(r.receipt);
  assertSettled(r.receipt);
  return r;
}

test("exact: private locator delivered, one separate grant resumes the kernel-proven suspended client, settled", windowsOnly, async (t) => {
  const r = await run("exact", answer("grant"));
  evidence(t, "exact", r);
  const { receipt } = r;
  const f = receipt.facts;
  assert.equal(receipt.kind, "completed", `completed, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.deepEqual(r.progress, ["BOOT", "HELD", "PEER", "LOCATED", "CLIENT", "GRANTED", "RESUMED"], "peer proof before locator, report before grant, grant before resume");
  assert.equal(r.reports.length, 1, "the owner was asked exactly once, after the report");
  assert.equal(r.reports[0]!.clientPid, f.clientPid);
  assert.equal(r.reports[0]!.clientCreation, f.clientCt);
  assert.equal(receipt.decision, "grant");
  assert.equal(receipt.grantSent, true);
  assert.equal(f.conpty, "system");
  assert.equal(f.pipeInherit, "0", "the server endpoint is not inheritable");
  assert.equal(f.peerSame, "1", "CompareObjectHandles: the pipe client is the very object CreateProcessW returned");
  assert.equal(f.peerCtMatch, "1", "the peer's kernel creation time equals the held wrapper's");
  assert.equal(f.peerPid, f.wrapPid);
  assert.equal(f.locSent, "1");
  assert.notEqual(f.clientPid, f.wrapPid);
  assert.ok(BigInt(f.clientCt!) >= BigInt(f.wrapCt!), "the client was created after the wrapper");
  assert.equal(f.clientSuspendCount, "1", "admission read (without mutation) a suspend count of exactly 1 (CREATE_SUSPENDED)");
  assert.equal(f.clientSuspendEdge, "1", "the suspend count was still exactly 1 immediately before ResumeThread");
  assert.equal(f.clientCmdline, "1", "the client's kernel command line is exactly the pinned inert target plus the operand");
  assert.equal(f.clientAdmitted, "1");
  assert.equal(f.clientResumePrev, "1", "native edge proof: ResumeThread returned exactly 1");
  assert.equal(f.resumeCount, "1", "exactly one resume");
  assert.equal(f.clientOperand, "1", "the client's final argv operand was exactly the private locator");
  assert.equal(f.bye, "1");
  assert.equal(f.wrapEof, "1", "exactly one BYE followed by a clean wrapper EOF");
  assert.equal(f.controlSealed, "1", "the decision sealed the private control stream before the resume edge");
  assert.equal(f.wrapExit, String(WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_EXIT.ok));
  assertSettled(receipt);
  const timing = receipt.timing;
  const resumedMs = timing.resumedMs!;
  const combinedMs = ROUTE_READS * MODELLED_ROUTE_READ_MS + resumedMs;
  t.diagnostic(`PRG_CONPTY_PRIVATE_HANDOFF_BUDGET ${JSON.stringify({
    coldSpawnToResumedMs: resumedMs,
    helperBootMs: timing.bootMs,
    pipeMs: timing.pipeMs,
    ptyMs: timing.ptyMs,
    wrapperHeldMs: timing.heldMs,
    wrapperConnectedMs: timing.connectedMs,
    peerProvenMs: timing.peerMs,
    locatedMs: timing.locatedMs,
    clientReportedMs: timing.clientMs,
    ownerDecisionMs: timing.decisionMs,
    grantedMs: timing.grantedMs,
    wrapperCreatedToResumedMs: Math.round((resumedMs - timing.heldMs!) * 10) / 10,
    routeReads: `${ROUTE_READS}x${MODELLED_ROUTE_READ_MS}ms (modelled from the coordinator's measured bound)`,
    combinedMs,
    selectorMaxAgeMs: WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS,
    fitsSelectorMaxAge: combinedMs <= WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS,
    minStartupWindowMs: WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS,
    spawnToResumedFitsMinStartupWindow: resumedMs <= WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS,
  })}`);
});

test("vetoed: the owner's veto after the report leaves the client never resumed and terminated by its handle", windowsOnly, async (t) => {
  const r = await run("exact", answer("veto"));
  evidence(t, "veto", r);
  assert.equal(r.receipt.kind, "vetoed", `vetoed, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.deepEqual(r.progress, ["BOOT", "HELD", "PEER", "LOCATED", "CLIENT"]);
  assert.equal(r.receipt.grantSent, false);
  assert.equal(r.receipt.facts.clientTerminated, "1");
  assertZeroResume(r.receipt);
  assertSettled(r.receipt);
});

test("vetoed: an owner that throws or answers anything but grant is a veto", windowsOnly, async (t) => {
  const r = await run("exact", () => { throw new Error("owner failure"); });
  evidence(t, "owner-throws", r);
  assert.equal(r.receipt.kind, "vetoed");
  assert.equal(r.receipt.decision, "owner-error");
  assertZeroResume(r.receipt);
  assertSettled(r.receipt);
});

test("cancelled: the source owner's cancellation at the report vetoes the suspended client with zero resume", windowsOnly, async (t) => {
  const controller = new AbortController();
  let ownerSignal: AbortSignal | undefined;
  const r = await run("exact", (_report, control) => {
    ownerSignal = control.signal;
    controller.abort();
    return new Promise<WindowsConptyPrivateHandoffDecision>(() => { /* never answers */ });
  }, { signal: controller.signal });
  evidence(t, "cancel-at-report", r);
  assert.equal(r.receipt.kind, "cancelled", `cancelled, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.equal(r.receipt.facts.cause, "cancel");
  assert.equal(r.receipt.decision, "cancelled");
  assert.equal(ownerSignal?.aborted, true, "the owner's own signal was aborted");
  assert.equal(r.receipt.facts.clientTerminated, "1");
  assertZeroResume(r.receipt);
  assertSettled(r.receipt);
});

test("cancelled: an owner that never answers meets the helper's absolute deadline with zero resume", windowsOnly, async (t) => {
  const r = await run("exact", () => new Promise<WindowsConptyPrivateHandoffDecision>(() => { /* never answers */ }), { deadlineMs: 5_000 });
  evidence(t, "owner-silent", r);
  assert.equal(r.receipt.kind, "cancelled", `cancelled, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.equal(r.receipt.stage, "decide");
  assert.equal(r.receipt.facts.cause, "deadline");
  assertZeroResume(r.receipt);
  assertSettled(r.receipt);
});

test("cancelled: a grant written at the deadline is refused by the helper's own counter", windowsOnly, async (t) => {
  const r = await run("grant-late", answer("grant"), { deadlineMs: 5_000 });
  evidence(t, "grant-late", r);
  assert.equal(r.receipt.kind, "cancelled", `cancelled, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.equal(r.receipt.facts.cause, "deadline");
  assert.equal(r.receipt.decision, "late-forced");
  assertZeroResume(r.receipt);
  assertSettled(r.receipt);
});

test("not-created: a pre-existing instance of the pipe name defeats the first-instance create; no fallback", windowsOnly, async (t) => {
  const r = await run("pipe-squat", answer("grant"));
  evidence(t, "pipe-squat", r);
  assert.equal(r.receipt.kind, "not-created");
  assert.equal(r.receipt.stage, "pipe-first");
  assert.equal(r.receipt.facts.pipeErr, "5", "ERROR_ACCESS_DENIED from FILE_FLAG_FIRST_PIPE_INSTANCE");
  assert.equal(r.receipt.facts.wrapPid, undefined, "nothing was launched");
  assertAcquiredSettled(r.receipt, false);
});

test("not-created: a stop after the pseudoconsole exists but before the wrapper still runs the checked teardown", windowsOnly, async (t) => {
  const r = await run("cancel-before-wrapper", answer("grant"));
  evidence(t, "cancel-before-wrapper", r);
  assert.equal(r.receipt.kind, "not-created", `not-created, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.equal(r.receipt.stage, "wrapper");
  assert.equal(r.receipt.facts.cause, "cancel");
  assert.equal(r.receipt.facts.conpty, "system", "the pseudoconsole had been created");
  assert.equal(r.receipt.facts.wrapPid, undefined, "no process was created");
  assert.equal(r.reports.length, 0);
  assertAcquiredSettled(r.receipt, true);
});

test("refused: a same-image, same-job impostor that connects first and forges HELLO is a foreign kernel peer", windowsOnly, async (t) => {
  const r = await refusal(t, "foreign-peer", "peer-foreign");
  assert.equal(r.receipt.facts.peerSame, "0");
  assert.notEqual(r.receipt.facts.peerPid, r.receipt.facts.wrapPid);
  assert.equal(r.receipt.facts.locSent, undefined, "the locator never left the helper");
  assert.equal(r.receipt.facts.wrapResumed, undefined, "the wrapper was never resumed");
});

test("refused: the true wrapper object exited after connecting is a stale peer; the locator is never sent", windowsOnly, async (t) => {
  const r = await refusal(t, "peer-stale", "peer-stale");
  assert.equal(r.receipt.facts.peerSame, "1", "same object, but signalled");
  assert.equal(r.receipt.facts.locSent, undefined);
});

test("refused: the wrapper refuses a server whose kernel identity differs and writes nothing", windowsOnly, async (t) => {
  const r = await refusal(t, "server-mismatch", "peer-hello");
  assert.equal(r.receipt.facts.peerFrame, "eof");
  assert.equal(r.receipt.facts.wrapExit, String(WINDOWS_CONPTY_PRIVATE_HANDOFF_WRAPPER_EXIT.serverIdentity), "the wrapper's own server authentication refused");
  assert.equal(r.receipt.facts.locSent, undefined);
});

test("refused: a wrong-phase report before the locator is unsolicited", windowsOnly, async (t) => {
  const r = await refusal(t, "wrong-phase", "peer-unsolicited");
  assert.equal(r.receipt.facts.locSent, undefined);
});

test("refused: a malformed HELLO is refused before the locator", windowsOnly, async (t) => {
  const r = await refusal(t, "malformed", "peer-hello");
  assert.equal(r.receipt.facts.peerFrame, "malformed");
  assert.equal(r.receipt.facts.locSent, undefined);
});

test("refused: a duplicate SUSPENDED report is unsolicited; the held client is terminated by handle", windowsOnly, async (t) => {
  const r = await refusal(t, "duplicate-report", "peer-unsolicited");
  assert.equal(r.receipt.facts.clientTerminated, "1");
});

test("refused: a report after the report bound is late", windowsOnly, async (t) => {
  const r = await refusal(t, "late-report", "client-report-late");
  assert.equal(r.receipt.facts.reportLate, "1");
});

test("refused: a 'client' that is the wrapper itself is refused by kernel object identity; never terminated directly", windowsOnly, async (t) => {
  const r = await refusal(t, "self-client", "client-peer");
  assert.equal(r.receipt.facts.clientAdmitted, undefined, "the candidate was never admitted");
  assert.equal(r.receipt.facts.clientTerminated, undefined, "an unadmitted candidate is close-only: only the owned job reaps it");
});

test("refused: a client the wrapper already resumed is refused by a read-only suspend count; admission never resumes", windowsOnly, async (t) => {
  const r = await refusal(t, "running-client", "client-not-suspended");
  assert.ok(r.receipt.facts.clientSuspendCount === "0" || r.receipt.facts.clientSuspendCount === "x", r.receipt.facts.clientSuspendCount);
  assert.equal(r.receipt.facts.clientAdmitted, undefined);
  assert.equal(r.receipt.facts.clientTerminated, undefined, "an unadmitted candidate is never terminated directly");
  assert.equal(r.reports.length, 0, "the owner was never asked");
});

test("refused: the held peer lost after the grant is caught by the recheck at the resume edge", windowsOnly, async (t) => {
  const r = await run("peer-lost", answer("grant"));
  evidence(t, "peer-lost", r);
  assert.equal(r.receipt.kind, "refused", `refused, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.ok(["peer-stale", "peer-pid"].includes(r.receipt.stage), r.receipt.stage);
  assert.ok(r.progress.includes("GRANTED"), "the grant had been accepted");
  assert.equal(r.receipt.grantSent, true);
  assertZeroResume(r.receipt);
  assertSettled(r.receipt);
});

test("vetoed: control-shaped pseudoconsole text in both directions drives nothing", windowsOnly, async (t) => {
  const r = await run("pty-forgery", answer("veto"));
  evidence(t, "pty-forgery", r);
  assert.equal(r.receipt.kind, "vetoed", `vetoed, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.ok(Number(r.receipt.facts.ptyForgedSeen) >= 1, "the forged output was really on the pseudoconsole");
  assert.equal(r.receipt.facts.ptyForgedIn, "1", "a forged GRANT was really written to the pseudoconsole input");
  assertZeroResume(r.receipt);
  assertSettled(r.receipt);
});

test("not-created: a grant written before any report is a phase violation", windowsOnly, async (t) => {
  const r = await run("grant-early", answer("grant"));
  evidence(t, "grant-early", r);
  assert.equal(r.receipt.kind, "not-created");
  assert.equal(r.receipt.facts.clientTerminated, undefined);
  assert.equal(r.receipt.stage, "control-phase");
  assert.equal(r.reports.length, 0, "the owner was never asked");
});

test("not-created: a second locator frame is refused", windowsOnly, async (t) => {
  const r = await run("locator-duplicate", answer("grant"));
  evidence(t, "locator-duplicate", r);
  assert.equal(r.receipt.kind, "not-created");
  assert.equal(r.receipt.facts.clientTerminated, undefined);
  assert.equal(r.receipt.stage, "control-duplicate");
});

test("refused: a grant bound to another client context is stale", windowsOnly, async (t) => {
  const r = await refusal(t, "grant-stale", "grant-binding");
  assert.equal(r.receipt.grantSent, true);
  assert.equal(r.receipt.facts.grant, "binding");
});

test("refused: a duplicate grant in the same write is a trailing frame; zero resume", windowsOnly, async (t) => {
  const r = await refusal(t, "grant-duplicate", "control-trailing");
  assert.equal(r.receipt.grantSent, true);
});

test("refused: a partial control line written separately after a valid grant is residual at decision EOF; zero resume", windowsOnly, async (t) => {
  const r = await refusal(t, "grant-suffix", "control-residual");
  assert.equal(r.receipt.facts.controlSealed, undefined);
  assert.equal(r.receipt.grantSent, true);
  assert.equal(r.receipt.facts.control, "residual");
  assert.equal(r.receipt.facts.clientTerminated, "1", "the admitted client was terminated by its handle");
});

test("failed: bytes after the wrapper's single BYE are refused instead of a clean EOF", windowsOnly, async (t) => {
  const r = await run("bye-trailing", answer("grant"));
  evidence(t, "bye-trailing", r);
  assert.equal(r.receipt.kind, "failed", `failed, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.equal(r.receipt.stage, "wrapper-bye-trailing");
  assert.equal(r.receipt.facts.bye, "1");
  assert.equal(r.receipt.facts.wrapEof, undefined);
  assert.equal(r.receipt.facts.resumeCount, "1", "exactly one resume");
  assertSettled(r.receipt);
});

test("failed: a synthetic read fault after the wrapper's actual BYE is never a clean EOF", windowsOnly, async (t) => {
  const r = await run("bye-read-fault", answer("grant"));
  evidence(t, "bye-read-fault", r);
  const f = r.receipt.facts;
  assert.equal(r.receipt.kind, "failed", `failed, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
  assert.equal(r.receipt.stage, "wrapper-read-fault");
  assert.equal(f.bye, "1", "the wrapper's actual BYE was received before the fault");
  assert.equal(f.readFaultInjected, "1", "the synthetic fault replaced the read after the queued BYE");
  assert.equal(f.pipeReadFault, "faulted");
  assert.equal(f.peerFrame, "read-fault");
  assert.equal(f.wrapEof, undefined, "a read fault is never recorded as a clean wrapper EOF");
  assert.deepEqual(r.progress, ["BOOT", "HELD", "PEER", "LOCATED", "CLIENT", "GRANTED", "RESUMED"]);
  assert.equal(r.reports.length, 1, "exactly one synthetic client was reported");
  assert.equal(r.receipt.grantSent, true);
  assert.equal(f.resumed, "1");
  assert.equal(f.resumeCount, "1", "exactly one resume");
  assert.equal(f.clientResumePrev, "1");
  assert.equal(f.clientOperand, "1");
  assertSettled(r.receipt);
});

test("wrapper-end: a read fault wins over any dequeued frame; bye only for an exact BYE, wrapEof only after clean EOF", windowsOnly, () => {
  // The helper's own wrapper-end read decisions, run in the trusted PowerShell with the pipe functions stubbed.
  const helper = WINDOWS_CONPTY_PRIVATE_HANDOFF_SOURCE_TEMPLATE.replace(/\r\n/gu, "\n");
  const from = helper.indexOf("$bl=HfPipeNext $DemoEnd\n");
  const marker = "$F.wrapEof='1'\n";
  const to = helper.indexOf(marker, from);
  assert.ok(from > 0 && to > from, "the wrapper-end read block is present");
  const block = helper.slice(from, to + marker.length);
  const cases: ReadonlyArray<readonly [label: string, next: string, late: boolean, expected: string]> = [
    ["queued non-BYE frame plus recorded fault", "$Pf.Bad=$true;$Pf.ReadFault=$true;'HELLO pid=1 inh=0 srv=1'", false, "stop failed wrapper-read-fault bye= wrapEof= peerFrame=read-fault"],
    ["no frame plus recorded fault", "$Pf.Bad=$true;$Pf.ReadFault=$true;$null", false, "stop failed wrapper-read-fault bye= wrapEof= peerFrame=read-fault"],
    ["actual BYE plus fault in the same pump", "$Pf.Bad=$true;$Pf.ReadFault=$true;'BYE'", false, "stop failed wrapper-read-fault bye=1 wrapEof= peerFrame=read-fault"],
    ["actual BYE then a fault while awaiting EOF", "'BYE'", true, "stop failed wrapper-read-fault bye=1 wrapEof= peerFrame=read-fault"],
    ["non-BYE frame without a fault", "'NOPE'", false, "stop failed wrapper-bye bye= wrapEof= peerFrame="],
    ["actual BYE then trailing bytes", "[void]$Pf.Buf.Append('zz');$Pf.Eof=$true;'BYE'", false, "stop failed wrapper-bye-trailing bye=1 wrapEof= peerFrame=trailing"],
    ["actual BYE then a successful zero-byte EOF", "$Pf.Eof=$true;'BYE'", false, "end bye=1 wrapEof=1 peerFrame="],
  ];
  for (const [label, next, late, expected] of cases) {
    const script = [
      "$ErrorActionPreference='Stop'",
      "$F=[ordered]@{};$Pf=@{Eof=$false;Bad=$false;ReadFault=$false;Q=[Collections.Generic.Queue[string]]::new();Buf=[Text.StringBuilder]::new()};$DemoEnd=0",
      `$Late=$${late ? "true" : "false"}`,
      `function HfPipeNext($e){${next}}`,
      "function HfWait($d,$e){if($Late){$Pf.Bad=$true;$Pf.ReadFault=$true};& $d}",
      "function HfStop($k,$s){[Console]::Out.Write('stop '+$k+' '+$s+' bye='+$F.bye+' wrapEof='+$F.wrapEof+' peerFrame='+$F.peerFrame);exit 0}",
      block,
      "[Console]::Out.Write('end bye='+$F.bye+' wrapEof='+$F.wrapEof+' peerFrame='+$F.peerFrame);exit 0",
    ].join("\n");
    const out = spawnSync(trustedPowerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      encoding: "utf8", windowsHide: true, shell: false, timeout: 30_000,
    });
    assert.equal(out.status, 0, `${label}: ${out.stderr}`);
    assert.equal(out.stdout, expected, label);
  }
});

test("refused: a duplicate grant written separately before decision EOF never resumes", windowsOnly, async (t) => {
  const r = await refusal(t, "grant-replay", "control-trailing");
  assert.equal(r.receipt.grantSent, true);
  assert.equal(r.receipt.facts.controlSealed, undefined, "the stream never sealed cleanly");
});

test("watchdog: Node kills its own helper, observes the close, and stays unsettled (no grant written)", windowsOnly, async (t) => {
  const r = await run("exact", () => new Promise<WindowsConptyPrivateHandoffDecision>(() => { /* never answers */ }), { watchdogMs: 2_500 });
  evidence(t, "watchdog", r);
  assert.equal(r.receipt.kind, "unsettled");
  assert.equal(r.receipt.nodeRefusal, "watchdog");
  assert.equal(r.receipt.helperClosed, true, "the owned helper's close was observed after termination");
  assert.equal(r.receipt.grantSent, false);
});

test("budget: three cold exact chains, each held to the ORIGINAL absolute 5 s selector cutoff after two route reads", windowsOnly, async (t) => {
  // The selector freshness bound is one absolute cutoff on the shared monotonic counter, taken BEFORE the two route
  // reads (modelled at the coordinator's measured bound, really waited). That same cutoff is carried into the native
  // helper, so interpreter resolution, rendering, and spawn setup all spend it too. A completed sample is measured
  // from the selector start to the helper's own native resume timestamp. An overrun is a measured miss: the helper's
  // counter cancels before ResumeThread, so a miss never resumes.
  const nowMs = (): number => Number(process.hrtime.bigint()) / 1e6;
  const samples: Array<{ kind: string; stage: string; readsMs: number; remainingMs: number; selectorToResumedMs?: number; spawnToResumedMs?: number }> = [];
  for (let i = 0; i < 3; i += 1) {
    const selectorStart = nowMs();
    const selectorEnd = selectorStart + WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS;
    for (let read = 0; read < ROUTE_READS; read += 1) await new Promise((resolve) => setTimeout(resolve, MODELLED_ROUTE_READ_MS));
    const afterReads = nowMs();
    const readsMs = afterReads - selectorStart;
    const remainingMs = Math.floor(selectorEnd - afterReads);
    assert.ok(remainingMs > 0 && remainingMs <= WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS - ROUTE_READS * MODELLED_ROUTE_READ_MS);
    const r = await run("exact", answer("grant"), { deadlineMs: remainingMs, notAfterCounterMs: selectorEnd });
    evidence(t, `budget-${i}`, r);
    if (r.receipt.kind === "completed") {
      const selectorToResumedMs = Number(r.receipt.facts.t_resumed) - selectorStart;
      assert.ok(Number.isFinite(selectorToResumedMs) && selectorToResumedMs >= readsMs, "the native resume stamp is on the same counter, after the reads");
      assert.ok(selectorToResumedMs <= WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS, "the native resume happened inside the ORIGINAL selector window");
      samples.push({
        kind: "completed", stage: r.receipt.stage, readsMs: Math.round(readsMs), remainingMs,
        selectorToResumedMs: Math.round(selectorToResumedMs * 10) / 10, spawnToResumedMs: r.receipt.timing.resumedMs,
      });
    } else {
      assert.ok(r.receipt.kind === "cancelled" || r.receipt.kind === "refused", `a miss is cancelled or refused, not ${r.receipt.kind} (${r.receipt.nodeRefusal ?? r.receipt.stage})`);
      assertZeroResume(r.receipt);
      assertSettled(r.receipt);
      samples.push({ kind: `miss:${r.receipt.kind}`, stage: r.receipt.stage, readsMs: Math.round(readsMs), remainingMs });
    }
  }
  const completed = samples.filter((sample) => sample.kind === "completed");
  t.diagnostic(`PRG_CONPTY_PRIVATE_HANDOFF_BUDGET_RUNS ${JSON.stringify({
    selectorMaxAgeMs: WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS,
    routeReads: `${ROUTE_READS}x${MODELLED_ROUTE_READ_MS}ms (modelled, really waited inside the same absolute cutoff)`,
    samples,
    completed: completed.length,
    misses: samples.length - completed.length,
    worstSelectorToResumedMs: completed.length > 0 ? Math.max(...completed.map((sample) => sample.selectorToResumedMs!)) : null,
  })}`);
});
