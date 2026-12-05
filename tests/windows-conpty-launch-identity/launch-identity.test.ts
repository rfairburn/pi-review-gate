/**
 * Directed tests for the inert launch-time Windows ConPTY wrapper identity
 * boundary (`src/session-host/windows-conpty-launch-identity.ts`).
 *
 * Deliberately NOT a top-level suite file: `npm run test:run` and the Windows
 * coverage manifest only see `tests/*.test.ts`; the parent registers cases.
 * Run explicitly after `npm run build:test`:
 *
 *   node --test dist-test/tests/windows-conpty-launch-identity/launch-identity.test.js
 *
 * The portable cases exercise the closed verdict, record grammar, classifier,
 * renderer, and inertness. The Windows cases run the REAL native boundary on
 * owned synthetic processes only (trusted System32 PowerShell helper, an inert
 * synthetic wrapper on an owned inbox pseudoconsole, and an owned witness). They
 * launch no provider, send no selector, touch no configuration or daemon, and
 * create no file. Each case verifies its own settlement from the helper's
 * kernel facts (job empty on the owned job handle, every held process handle
 * signalled, pseudoconsole closed, every pipe at EOF, every handle closed) and
 * that the helper process itself closed.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS } from "../../src/session-host/native-windows-claude-attach-selector-commitment";
import { WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS } from "../../src/session-host/native-windows-claude-held-attach-coordinator";
import { resolveTrustedSystemPowerShell } from "../../src/session-host/network/peer-state-windows-permissions";
import {
  WINDOWS_CONPTY_LAUNCH_IDENTITY_BOOT_FAIL_MIN,
  WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT,
  WINDOWS_CONPTY_LAUNCH_IDENTITY_FLOOD_WRAPPER_TEMPLATE,
  WINDOWS_CONPTY_LAUNCH_IDENTITY_RECEIPT_MS,
  WINDOWS_CONPTY_LAUNCH_IDENTITY_SOURCE_TEMPLATE,
  WINDOWS_CONPTY_LAUNCH_IDENTITY_TRANSFER_ACCESS,
  WINDOWS_CONPTY_LAUNCH_IDENTITY_WITNESS_TEMPLATE,
  WINDOWS_CONPTY_LAUNCH_IDENTITY_WRAPPER_TEMPLATE,
  buildWindowsConptyLaunchIdentityLaunch,
  classifyWindowsConptyLaunchIdentityExit,
  parseWindowsConptyLaunchIdentityRecord,
  runWindowsConptyLaunchIdentityProof,
  windowsConptyTransferVerdict,
  type WindowsConptyLaunchIdentityReceipt,
  type WindowsConptyLaunchIdentityScenario,
} from "../../src/session-host/windows-conpty-launch-identity";

const ACCESS = String(WINDOWS_CONPTY_LAUNCH_IDENTITY_TRANSFER_ACCESS);
const NONCE = "0123456789abcdef0123456789abcdef";
const REPO = join(__dirname, "..", "..", "..");
/** Attempt deadline (helper spawn through resume) for the real cases; latency is measured, not bought. */
const ATTEMPT_DEADLINE_MS = 10_000;

/* ------------------------------------------------------------ portable */

const acceptedFacts = (): Record<string, string> => ({
  late: "0", received: "1", witQuery: "1", backOk: "1", remote: "1234", witValue: "1234", same: "1",
  wrapPid: "4242", wrapCt: "134408589680607093", backPid: "4242", witPid: "4242",
  backCt: "134408589680607093", witCt: "134408589680607093", backAlive: "1", witAlive: "1",
  backAccess: ACCESS, witAccess: ACCESS, witInherit: "0", t_transfer: "1500.000", t_receipt: "1540.000",
});

test("transfer verdict accepts only the exact held object, alive, low-rights and non-inheritable", () => {
  assert.equal(windowsConptyTransferVerdict(acceptedFacts()), "accepted");
  const cases: Array<[string, Record<string, string | undefined>, string]> = [
    ["late receipt wins over everything", { late: "1", received: "0" }, "receipt-late"],
    ["no receipt", { received: "0" }, "malformed-receipt"],
    ["witness could not query", { witQuery: "0" }, "unknown-handle"],
    ["duplicate-back failed", { backOk: "0" }, "unknown-handle"],
    ["witness reported another value", { witValue: "1238" }, "receipt-mismatch"],
    ["another kernel object", { same: "0" }, "foreign-object"],
    ["same-name sibling PID", { backPid: "4343", witPid: "4343" }, "identity-mismatch"],
    ["reused PID, other creation", { witCt: "134408589680607094" }, "identity-mismatch"],
    ["missing launch identity", { wrapCt: undefined }, "identity-mismatch"],
    ["signalled object", { backAlive: "0", witAlive: "0" }, "not-alive"],
    ["wait failed", { witAlive: "x" }, "not-alive"],
    ["broader rights", { witAccess: String(0x1f_ffff) }, "access-mismatch"],
    ["narrower rights", { backAccess: String(0x1000) }, "access-mismatch"],
    ["inheritable entry", { witInherit: "1" }, "inheritable"],
    ["unknown inherit flag", { witInherit: "x" }, "inheritable"],
    ["receipt observed exactly at the cutoff", { t_receipt: String(1500 + WINDOWS_CONPTY_LAUNCH_IDENTITY_RECEIPT_MS) + ".000" }, "receipt-late"],
    ["receipt observed after the cutoff", { t_receipt: "9999.000" }, "receipt-late"],
    ["receipt without its observation time", { t_receipt: undefined }, "receipt-late"],
    ["receipt without the transfer instant", { t_transfer: undefined }, "receipt-late"],
  ];
  for (const [label, override, expected] of cases) {
    assert.equal(windowsConptyTransferVerdict({ ...acceptedFacts(), ...override }), expected, label);
  }
  assert.equal(windowsConptyTransferVerdict({}), "malformed-receipt");
});

test("record grammar is closed: nonce, tag, and token shape", () => {
  assert.deepEqual(parseWindowsConptyLaunchIdentityRecord(`PRG-WCI1 ${NONCE} HELD pid=12 creation=34 t=5.250`, NONCE),
    { tag: "HELD", facts: { pid: "12", creation: "34", t: "5.250" } });
  const refused = [
    `PRG-WCI1 ${"f".repeat(32)} HELD pid=12`,
    `PRG-WCI1 ${NONCE} NOPE pid=12`,
    `PRG-WCI1 ${NONCE} HELD pid=12 pid=13`,
    `PRG-WCI1 ${NONCE} HELD pid=`,
    `PRG-WCI1 ${NONCE} HELD pid=1 2`,
    `PRG-WCI1 ${NONCE} HELD  pid=1`,
    `PRG-WCI1 ${NONCE} HELD pid=a/b`,
    `x PRG-WCI1 ${NONCE} HELD pid=1`,
  ];
  for (const line of refused) assert.equal(parseWindowsConptyLaunchIdentityRecord(line, NONCE), undefined, line);
});

function finalLine(facts: Record<string, string>): string {
  return `PRG-WCI1 ${NONCE} FINAL ${Object.entries(facts).map(([k, v]) => `${k}=${v}`).join(" ")}\n`;
}

const settledFacts = { jobEmpty: "1", pcClosed: "1", ptyEof: "1", witOutEof: "1", witErrEof: "1", handlesClosed: "1" };

function completedFacts(): Record<string, string> {
  return {
    kind: "completed", stage: "settled", ...acceptedFacts(), verdict: "accepted", resumed: "1", readyPid: "4242",
    witLiveAlive: "1", heldLiveAlive: "1", wrapExit: "23", witAfterAlive: "0", witAfterExit: "23",
    witClosed: "1", witExit: "0", ...settledFacts,
    t_boot: "1100.5", t_held: "1300.000", t_verdict: "1550.000", t_resumed: "1900.25", t_ready: "2100.000",
  };
}

/** The exact progress transcript a completed helper writes, consistent with {@linkcode completedFacts}. */
function completedProgress(): string[] {
  const f = completedFacts();
  return [
    `PRG-WCI1 ${NONCE} BOOT t=${f.t_boot}`,
    `PRG-WCI1 ${NONCE} HELD pid=${f.wrapPid} creation=${f.wrapCt} t=${f.t_held}`,
    `PRG-WCI1 ${NONCE} TRANSFER remote=${f.remote} t=${f.t_transfer}`,
    `PRG-WCI1 ${NONCE} VERDICT verdict=${f.verdict} t=${f.t_verdict}`,
    `PRG-WCI1 ${NONCE} RESUMED t=${f.t_resumed}`,
    `PRG-WCI1 ${NONCE} READY pid=${f.readyPid} t=${f.t_ready}`,
  ];
}

function transcript(progress: readonly string[], facts: Record<string, string>): string {
  return progress.map((line) => `${line}\n`).join("") + finalLine(facts);
}

function classify(stdout: string, code: number | null): WindowsConptyLaunchIdentityReceipt {
  return classifyWindowsConptyLaunchIdentityExit({ stdout: Buffer.from(stdout, "ascii"), code, signal: null, nonce: NONCE, spawnAtMs: 1000 });
}

test("classifier: exact completed sequence, recomputed verdict, demonstration and settlement required", () => {
  const ok = classify(transcript(completedProgress(), completedFacts()), 0);
  assert.equal(ok.kind, "completed");
  assert.equal(ok.verdict, "accepted");
  assert.equal(ok.timing.bootMs, 100.5);
  assert.equal(ok.timing.resumedMs, 900.3);

  const mutate = (override: Record<string, string>, code = 0): WindowsConptyLaunchIdentityReceipt =>
    classify(transcript(completedProgress(), { ...completedFacts(), ...override }), code);
  assert.equal(mutate({ same: "0" }).nodeRefusal, "verdict-disagreement", "helper verdict must equal Node's recomputation");
  assert.equal(mutate({ verdict: "bogus" }).kind, "unsettled");
  assert.equal(mutate({}, WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT.refused).nodeRefusal, "exit-code");
  assert.equal(mutate({ jobEmpty: "0" }).kind, "unsettled", "job not witnessed empty");
  assert.equal(mutate({ handlesClosed: "0" }).kind, "unsettled");
  assert.equal(mutate({ ptyEof: "0" }).kind, "unsettled");
  assert.equal(mutate({ witOutEof: "na" }).kind, "unsettled", "a run that reached ConPTY created the witness pipes");
  assert.equal(mutate({ witErrEof: "na" }).kind, "unsettled");
  assert.equal(mutate({ pcClosed: "na" }).kind, "unsettled", "a run that reached ConPTY created the pseudoconsole");
  assert.equal(mutate({ t_receipt: "1499.000" }).nodeRefusal, "verdict-disagreement", "a receipt dated before the transfer is malformed");
  assert.equal(mutate({ t_receipt: "1600.000" }).nodeRefusal, "sequence-time", "a receipt dated after the verdict is impossible");
  assert.equal(mutate({ revoked: "0" }).kind, "unsettled", "a failed revocation is unsettled");
  assert.equal(mutate({ readyPid: "999" }).kind, "unsettled", "the ready line must name the held PID");
  assert.equal(mutate({ t_receipt: "2300.000" }).nodeRefusal, "verdict-disagreement", "a receipt past the cutoff cannot be accepted");
  assert.equal(mutate({ witAfterExit: "1" }).kind, "unsettled", "the witness must observe the held exit code");
  assert.equal(mutate({ witClosed: "0" }).kind, "unsettled");
  assert.equal(classify(`garbage\n${transcript(completedProgress(), completedFacts())}`, 0).nodeRefusal, "record");
  assert.equal(classify(transcript(completedProgress(), completedFacts()) + `PRG-WCI1 ${NONCE} BOOT t=1\n`, 0).nodeRefusal, "final");
  assert.equal(classify(transcript(completedProgress(), completedFacts()).trimEnd(), 0).nodeRefusal, "unterminated");
  assert.equal(classify("", WINDOWS_CONPTY_LAUNCH_IDENTITY_BOOT_FAIL_MIN + 3).kind, "not-created");
  assert.equal(classify("", 1).kind, "spawn-uncertain");
});

test("classifier: refusals and cancellations need settlement and a never-resumed wrapper", () => {
  const base = completedFacts();
  const refusedFacts: Record<string, string> = {
    kind: "refused", stage: "transfer", ...acceptedFacts(), same: "0", verdict: "foreign-object", resumed: "0", revoked: "1", ...settledFacts,
    t_boot: base.t_boot!, t_held: base.t_held!, t_verdict: base.t_verdict!,
  };
  const refusedProgress = (facts: Record<string, string>): string[] => completedProgress().slice(0, 3)
    .concat(`PRG-WCI1 ${NONCE} VERDICT verdict=${facts.verdict} t=${facts.t_verdict}`);
  const code = WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT.refused;
  assert.equal(classify(transcript(refusedProgress(refusedFacts), refusedFacts), code).kind, "refused");
  assert.equal(classify(transcript(refusedProgress(refusedFacts), refusedFacts), code).verdict, "foreign-object");
  assert.equal(classify(transcript(refusedProgress(refusedFacts), { ...refusedFacts, resumed: "1" }), code).kind, "unsettled");
  const acceptedRefusal = { ...refusedFacts, same: "1", verdict: "accepted" };
  assert.equal(classify(transcript(refusedProgress(acceptedRefusal), acceptedRefusal), code).nodeRefusal, "refused-verdict");
  const cancelled: Record<string, string> = {
    kind: "cancelled", stage: "transfer", cause: "cancel", resumed: "0", revoked: "1", ...settledFacts,
    wrapPid: base.wrapPid!, wrapCt: base.wrapCt!, remote: base.remote!, t_boot: base.t_boot!, t_held: base.t_held!, t_transfer: base.t_transfer!,
  };
  const cancelledProgress = completedProgress().slice(0, 3);
  assert.equal(classify(transcript(cancelledProgress, cancelled), WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT.cancelled).kind, "cancelled");
  assert.equal(classify(transcript(cancelledProgress, { ...cancelled, witErrEof: "0" }), WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT.cancelled).kind, "unsettled");
  const notCreated = { kind: "not-created", stage: "job", cause: "deadline" };
  assert.equal(classify(finalLine(notCreated), WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT["not-created"]).kind, "not-created");
  assert.equal(classify(finalLine({ ...notCreated, wrapPid: "1" }), WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT["not-created"]).kind, "unsettled");
});

test("classifier: missing, repeated, reordered, and contradictory progress records are unsettled", () => {
  const facts = completedFacts();
  const full = completedProgress();
  const ok = (progress: readonly string[], f: Record<string, string> = facts, code = 0): WindowsConptyLaunchIdentityReceipt =>
    classify(transcript(progress, f), code);
  assert.equal(ok(full).kind, "completed");
  const refusal = (progress: readonly string[], f: Record<string, string> = facts, code = 0): string | undefined => {
    const receipt = ok(progress, f, code);
    assert.equal(receipt.kind, "unsettled");
    return receipt.nodeRefusal;
  };
  // Missing.
  assert.equal(refusal([full[0]!, ...full.slice(2)]), "sequence", "completed without HELD");
  assert.equal(refusal(full.slice(0, 5)), "sequence-ready", "completed without READY");
  assert.equal(refusal([]), "sequence-held", "completed with no progress at all");
  // Repeated and reordered.
  assert.equal(refusal([full[0]!, full[1]!, full[1]!, ...full.slice(2)]), "sequence");
  assert.equal(refusal([full[0]!, full[2]!, full[1]!, ...full.slice(3)]), "sequence");
  assert.equal(refusal([...full.slice(0, 4), full[5]!, full[4]!]), "sequence");
  // Contradictory identity, transfer, verdict, ready, and times.
  assert.equal(refusal([full[0]!, `PRG-WCI1 ${NONCE} HELD pid=4343 creation=${facts.wrapCt} t=${facts.t_held}`, ...full.slice(2)]), "sequence-held");
  assert.equal(refusal([full[0]!, `PRG-WCI1 ${NONCE} HELD pid=${facts.wrapPid} creation=1 t=${facts.t_held}`, ...full.slice(2)]), "sequence-held");
  assert.equal(refusal([...full.slice(0, 2), `PRG-WCI1 ${NONCE} TRANSFER remote=9999 t=${facts.t_transfer}`, ...full.slice(3)]), "sequence-transfer");
  assert.equal(refusal([...full.slice(0, 3), `PRG-WCI1 ${NONCE} VERDICT verdict=foreign-object t=${facts.t_verdict}`, ...full.slice(4)]), "sequence-verdict");
  assert.equal(refusal([...full.slice(0, 5), `PRG-WCI1 ${NONCE} READY pid=1 t=${facts.t_ready}`]), "sequence-ready");
  assert.equal(refusal([`PRG-WCI1 ${NONCE} BOOT t=1.000`, ...full.slice(1)]), "sequence-time", "progress time differs from its FINAL mark");
  assert.equal(refusal(full, { ...facts, t_held: "1000.000" }), "sequence-time", "time runs backwards");
  // HELD followed by not-created.
  const notCreated = { kind: "not-created", stage: "witness-ready", cause: "cancel", t_boot: facts.t_boot!, t_held: facts.t_held!, wrapPid: facts.wrapPid!, wrapCt: facts.wrapCt! };
  assert.equal(refusal(full.slice(0, 2), notCreated, WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT["not-created"]), "sequence-kind");
  assert.equal(refusal(full.slice(0, 2), { kind: "not-created", stage: "job", cause: "cancel", t_boot: facts.t_boot!, t_held: facts.t_held! }, WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT["not-created"]), "sequence-held");
  // RESUMED followed by refused with resumed=0, or by cancelled claiming no resume.
  const { readyPid: _ready, t_ready: _tReady, ...noReady } = facts;
  assert.equal(refusal(full.slice(0, 5), { ...noReady, kind: "refused", stage: "transfer", resumed: "0" }, WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT.refused), "sequence-resumed");
  assert.equal(refusal(full.slice(0, 5), { ...noReady, kind: "cancelled", stage: "ready", resumed: "0" }, WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT.cancelled), "sequence-resumed");
  assert.equal(ok(full.slice(0, 5), { ...noReady, kind: "cancelled", stage: "ready", resumed: "1", cause: "cancel" }, WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT.cancelled).kind, "cancelled");
  // A resume claimed with no RESUMED record is only the failed resume after an accepted verdict.
  const { t_resumed: _tResumed, ...noResume } = noReady;
  assert.equal(refusal(full.slice(0, 4), { ...noResume, kind: "cancelled", stage: "resume", resumed: "1" }, WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT.cancelled), "sequence-resumed");
  assert.equal(ok(full.slice(0, 4), { ...noResume, kind: "failed", stage: "wrapper-resume", resumed: "1" }, WINDOWS_CONPTY_LAUNCH_IDENTITY_EXIT.failed).kind, "failed");
});

test("renderer: exact framing, anchored interpreter, closed scenarios, no unbound text", () => {
  const ps = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const env = { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\someone" };
  const launch = buildWindowsConptyLaunchIdentityLaunch({ powershellPath: ps, scenario: "exact", counterDeadlineMs: 12345.5, nonce: NONCE, env });
  assert.equal(launch.file, ps);
  assert.equal(launch.cwd, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0");
  assert.match(launch.startupFrame.subarray(0, 18).toString("ascii"), /^PRG-WCI1 [0-9]{8}\n$/u);
  assert.equal(launch.startupFrame.length, 18 + launch.source.length);
  assert.ok(!/__[A-Z0-9_]+__/u.test(launch.source), "every placeholder bound");
  assert.ok(launch.source.includes("$RunEnd=[double]'12345.500'"));
  const commandLine = `"${ps}" ${launch.args.join(" ")}`;
  assert.ok(commandLine.length < 8_192, `helper command line ${commandLine.length} stays short`);
  for (const bad of [
    { powershellPath: "C:\\Temp\\powershell.exe" },
    { nonce: "ABC" },
    { scenario: "other" as WindowsConptyLaunchIdentityScenario },
    { counterDeadlineMs: Number.NaN },
  ]) {
    assert.throws(() => buildWindowsConptyLaunchIdentityLaunch({ powershellPath: ps, scenario: "exact", counterDeadlineMs: 1, nonce: NONCE, env, ...bad }));
  }
  for (const template of [WINDOWS_CONPTY_LAUNCH_IDENTITY_SOURCE_TEMPLATE, WINDOWS_CONPTY_LAUNCH_IDENTITY_WITNESS_TEMPLATE, WINDOWS_CONPTY_LAUNCH_IDENTITY_WRAPPER_TEMPLATE, WINDOWS_CONPTY_LAUNCH_IDENTITY_FLOOD_WRAPPER_TEMPLATE]) {
    assert.ok(!template.includes("`"), "no PowerShell escape characters");
  }
});

function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...listSources(path));
    else if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

test("inert: no product module imports the boundary, and it neither scans, enumerates, nor reopens PIDs", () => {
  const importers = listSources(join(REPO, "src"))
    .filter((path) => !path.endsWith("windows-conpty-launch-identity.ts"))
    .filter((path) => readFileSync(path, "utf8").includes("windows-conpty-launch-identity"));
  assert.deepEqual(importers, [], "no production caller");
  const own = readFileSync(join(REPO, "src", "session-host", "windows-conpty-launch-identity.ts"), "utf8");
  for (const forbidden of ["NtQuerySystemInformation", "CreateToolhelp32Snapshot", "Process32", "EnumProcesses", "'OpenProcess'", "AssignProcessToJobObject", "conpty.dll", "OpenConsole"]) {
    const code = own.split("\n").filter((line) => !/^\s*(\*|\/\/|\/\*\*)/u.test(line)).join("\n");
    assert.ok(!code.includes(forbidden), `no ${forbidden} in the boundary's code`);
  }
});

/* ------------------------------------------------------------- native */

const windowsOnly = { skip: process.platform !== "win32" ? "Windows inbox ConPTY only" : false };

function trustedPowerShell(): string {
  const ps = resolveTrustedSystemPowerShell();
  assert.ok(ps !== null && ps.toLowerCase().endsWith("\\powershell.exe"), "trusted System32 Windows PowerShell 5.1 is required");
  return ps;
}

function evidence(t: { diagnostic(message: string): void }, label: string, receipt: WindowsConptyLaunchIdentityReceipt): void {
  const f = receipt.facts;
  t.diagnostic(`PRG_CONPTY_LAUNCH_IDENTITY ${JSON.stringify({
    case: label,
    kind: receipt.kind,
    stage: receipt.stage,
    verdict: receipt.verdict,
    nodeRefusal: receipt.nodeRefusal,
    osBuild: f.osBuild,
    conpty: f.conpty,
    wrapPid: f.wrapPid,
    same: f.same,
    access: { back: f.backAccess, witness: f.witAccess, inherit: f.witInherit },
    alive: { back: f.backAlive, witness: f.witAlive },
    da: { seen: f.daSeen ?? "0", answered: f.daAnswered ?? "0" },
    settlement: { jobEmpty: f.jobEmpty, pcClosed: f.pcClosed, ptyEof: f.ptyEof, witOut: f.witOutEof, witErr: f.witErrEof, handles: f.handlesClosed, revoked: f.revoked, resumed: f.resumed, cause: f.cause },
    timing: receipt.timing,
  })}`);
}

function assertSettled(receipt: WindowsConptyLaunchIdentityReceipt, pty = true): void {
  const f = receipt.facts;
  assert.equal(f.jobEmpty, "1", "the owned job was witnessed empty on its own handle");
  assert.equal(f.handlesClosed, "1", "every owned handle closed, each close checked");
  assert.equal(f.witOutEof, "1", "witness stdout drained to EOF");
  assert.equal(f.witErrEof, "1", "witness stderr drained to EOF");
  if (pty) {
    assert.equal(f.pcClosed, "1", "the owned pseudoconsole was closed");
    assert.equal(f.ptyEof, "1", "pseudoconsole output reached EOF (every write end, including the console host's, closed)");
  }
  assert.ok(receipt.timing.closeMs !== undefined, "the helper process itself closed");
}

async function runRefusal(t: { diagnostic(message: string): void }, scenario: WindowsConptyLaunchIdentityScenario, expected: string): Promise<WindowsConptyLaunchIdentityReceipt> {
  const receipt = await runWindowsConptyLaunchIdentityProof({ powershellPath: trustedPowerShell(), scenario, deadlineMs: ATTEMPT_DEADLINE_MS });
  evidence(t, scenario, receipt);
  assert.equal(receipt.kind, "refused", `refused, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.stage, "transfer");
  assert.equal(receipt.verdict, expected);
  assert.equal(receipt.facts.resumed, "0", "the wrapper was never resumed");
  assertSettled(receipt);
  return receipt;
}

test("exact: launch-held wrapper object transferred as a typed low-rights duplicate, proven, resumed, and settled", windowsOnly, async (t) => {
  const progress: string[] = [];
  const receipt = await runWindowsConptyLaunchIdentityProof({
    powershellPath: trustedPowerShell(),
    scenario: "exact",
    deadlineMs: ATTEMPT_DEADLINE_MS,
    onProgress: ({ record }) => { progress.push(record.tag); },
  });
  evidence(t, "exact", receipt);
  assert.equal(receipt.kind, "completed", `completed, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.deepEqual(progress, ["BOOT", "HELD", "TRANSFER", "VERDICT", "RESUMED", "READY"], "proof strictly before resume");
  const f = receipt.facts;
  assert.equal(f.conpty, "system");
  assert.equal(receipt.verdict, "accepted");
  assert.equal(f.same, "1", "CompareObjectHandles: the witness holds the very object CreateProcessW returned");
  assert.equal(f.backPid, f.wrapPid);
  assert.equal(f.witPid, f.wrapPid);
  assert.equal(f.backCt, f.wrapCt, "creation from the launch-held handle equals the transferred handle's");
  assert.equal(f.witCt, f.wrapCt);
  assert.equal(f.witAccess, ACCESS, "exactly PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE in the witness");
  assert.equal(f.backAccess, ACCESS);
  assert.equal(f.witInherit, "0", "the witness's entry is not inheritable");
  assert.equal(f.witValue, f.remote, "the witness holds the exact created handle value");
  assert.equal(f.readyPid, f.wrapPid, "the wrapper attached to the owned pseudoconsole (corroboration only)");
  assert.equal(f.witLiveAlive, "1", "live through the witness's duplicate after resume");
  assert.equal(f.wrapExit, "23", "the exact nonce exit observed on the held handle");
  assert.equal(f.witAfterAlive, "0", "the witness's duplicate is the same signalled object");
  assert.equal(f.witAfterExit, "23");
  assert.equal(f.witClosed, "1", "the witness closed its own duplicate");
  assert.equal(f.witExit, "0");
  assertSettled(receipt);
  const resumedMs = receipt.timing.resumedMs!;
  t.diagnostic(`PRG_CONPTY_LAUNCH_IDENTITY_BUDGET ${JSON.stringify({
    coldSpawnToVerdictMs: receipt.timing.verdictMs,
    coldSpawnToResumedMs: resumedMs,
    helperBootMs: receipt.timing.bootMs,
    heldMs: receipt.timing.heldMs,
    witnessReadyMs: receipt.timing.witnessReadyMs,
    minStartupWindowMs: WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS,
    fitsMinStartupWindow: resumedMs <= WINDOWS_CLAUDE_HELD_ATTACH_COORDINATOR_MIN_STARTUP_MS,
    selectorMaxAgeMs: WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS,
    fitsSelectorMaxAge: resumedMs <= WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS,
  })}`);
});

test("refused: a live same-image, same-name alternate wrapper is a foreign object", windowsOnly, async (t) => {
  const receipt = await runRefusal(t, "alternate", "foreign-object");
  assert.equal(receipt.facts.same, "0");
  assert.notEqual(receipt.facts.altPid, receipt.facts.wrapPid);
  assert.equal(receipt.facts.witAlive, "1", "the alternate was alive: liveness alone proves nothing");
  assert.equal(receipt.facts.revoked, "1", "the transferred handle was revoked inside the witness");
});

test("refused: an exited earlier same-image instance (stale) is a foreign, dead object", windowsOnly, async (t) => {
  const receipt = await runRefusal(t, "stale", "foreign-object");
  assert.equal(receipt.facts.witAlive, "0");
  assert.equal(receipt.facts.backAlive, "0");
  assert.equal(receipt.facts.revoked, "1");
});

test("refused: the true wrapper object signalled before proof is not alive", windowsOnly, async (t) => {
  const receipt = await runRefusal(t, "exited", "not-alive");
  assert.equal(receipt.facts.same, "1", "same object, identity intact after exit");
  assert.equal(receipt.facts.witCt, receipt.facts.wrapCt);
});

test("refused: a handle to some other owned process (the witness itself) is foreign", windowsOnly, async (t) => {
  const receipt = await runRefusal(t, "foreign", "foreign-object");
  assert.notEqual(receipt.facts.witPid, receipt.facts.wrapPid);
});

test("refused: a value that was never duplicated is unknown", windowsOnly, async (t) => {
  const receipt = await runRefusal(t, "unknown", "unknown-handle");
  assert.equal(receipt.facts.backOk, "0");
  assert.equal(receipt.facts.witQuery, "0");
  assert.equal(receipt.facts.revoked, undefined, "nothing was transferred, nothing to revoke");
});

test("refused: a receipt after the receipt bound is late and the duplicate is revoked", windowsOnly, async (t) => {
  const receipt = await runRefusal(t, "delayed", "receipt-late");
  assert.equal(receipt.facts.received, "0");
  assert.equal(receipt.facts.revoked, "1");
});

test("refused: a receipt already buffered when the helper observes the expired cutoff is late", windowsOnly, async (t) => {
  const receipt = await runRefusal(t, "buffered-late", "receipt-late");
  assert.equal(receipt.facts.received, "0");
  assert.equal(receipt.facts.bufferedLate, "1", "the witness's complete receipt was read before the cutoff, left unconsumed, and still refused");
  assert.ok(Number(receipt.facts.t_receipt) - Number(receipt.facts.t_transfer) >= WINDOWS_CONPTY_LAUNCH_IDENTITY_RECEIPT_MS);
  assert.equal(receipt.facts.revoked, "1");
});

test("cancelled during teardown pressure: a flooding resumed wrapper, output backed up, close drained concurrently and settled", windowsOnly, async (t) => {
  const controller = new AbortController();
  const receipt = await runWindowsConptyLaunchIdentityProof({
    powershellPath: trustedPowerShell(),
    scenario: "flood",
    deadlineMs: ATTEMPT_DEADLINE_MS,
    signal: controller.signal,
    onProgress: ({ record }) => { if (record.tag === "READY") controller.abort(); },
  });
  evidence(t, "flood-cancel", receipt);
  t.diagnostic(`PRG_CONPTY_LAUNCH_IDENTITY_FLOOD ${JSON.stringify({ closeMs: receipt.facts.closeMs, ptyTeardownBytes: receipt.facts.ptyTeardownBytes, ptyBytes: receipt.facts.ptyBytes })}`);
  assert.equal(receipt.kind, "cancelled", `cancelled, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.stage, "flood");
  assert.equal(receipt.facts.cause, "cancel");
  assert.equal(receipt.facts.resumed, "1");
  assert.ok(Number(receipt.facts.ptyTeardownBytes) > 0, "output was still backed up when teardown began");
  assert.ok(receipt.facts.closeMs !== undefined, "the pseudoconsole close call returned inside the cleanup bound");
  assertSettled(receipt);
});

test("watchdog: Node kills its own helper, observes the close in a bounded interval, and stays unsettled", windowsOnly, async (t) => {
  const receipt = await runWindowsConptyLaunchIdentityProof({ powershellPath: trustedPowerShell(), scenario: "exact", deadlineMs: ATTEMPT_DEADLINE_MS, watchdogMs: 250 });
  evidence(t, "watchdog", receipt);
  assert.equal(receipt.kind, "unsettled");
  assert.equal(receipt.nodeRefusal, "watchdog");
  assert.equal(receipt.helperClosed, true, "the owned helper's close was observed after termination");
  assert.ok(receipt.timing.closeMs !== undefined);
  const tooLong = await runWindowsConptyLaunchIdentityProof({ powershellPath: trustedPowerShell(), scenario: "exact", deadlineMs: 1_000, watchdogMs: 60_000 });
  assert.equal(tooLong.nodeRefusal, "watchdog-range", "the watchdog can only be shortened");
});

test("cancelled during the transfer wait: never resumed, duplicate revoked, settled", windowsOnly, async (t) => {
  const controller = new AbortController();
  const receipt = await runWindowsConptyLaunchIdentityProof({
    powershellPath: trustedPowerShell(),
    scenario: "delayed",
    deadlineMs: ATTEMPT_DEADLINE_MS,
    signal: controller.signal,
    onProgress: ({ record }) => { if (record.tag === "TRANSFER") controller.abort(); },
  });
  evidence(t, "cancel-at-transfer", receipt);
  assert.equal(receipt.kind, "cancelled", `cancelled, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.stage, "transfer");
  assert.equal(receipt.facts.cause, "cancel");
  assert.equal(receipt.facts.resumed, "0");
  assert.equal(receipt.facts.verdict, undefined, "no verdict was reached");
  assert.equal(receipt.facts.revoked, "1");
  assertSettled(receipt);
});

test("cancelled before anything is created: not-created, nothing to settle", windowsOnly, async (t) => {
  const controller = new AbortController();
  const pending = runWindowsConptyLaunchIdentityProof({ powershellPath: trustedPowerShell(), scenario: "exact", deadlineMs: ATTEMPT_DEADLINE_MS, signal: controller.signal });
  controller.abort();
  const receipt = await pending;
  evidence(t, "cancel-before-launch", receipt);
  assert.equal(receipt.kind, "not-created", `not-created, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.facts.cause, "cancel");
  assert.equal(receipt.facts.wrapPid, undefined);
});

test("deadline before creation: not-created; an already-aborted signal spawns nothing", windowsOnly, async (t) => {
  const receipt = await runWindowsConptyLaunchIdentityProof({ powershellPath: trustedPowerShell(), scenario: "exact", deadlineMs: 1 });
  evidence(t, "deadline", receipt);
  assert.equal(receipt.kind, "not-created", `not-created, not ${receipt.kind} (${receipt.nodeRefusal ?? receipt.stage})`);
  assert.equal(receipt.facts.cause, "deadline");
  const aborted = new AbortController();
  aborted.abort();
  const none = await runWindowsConptyLaunchIdentityProof({ powershellPath: trustedPowerShell(), scenario: "exact", deadlineMs: ATTEMPT_DEADLINE_MS, signal: aborted.signal });
  assert.equal(none.nodeRefusal, "aborted");
  const untrusted = await runWindowsConptyLaunchIdentityProof({ powershellPath: "C:\\Temp\\powershell.exe", scenario: "exact", deadlineMs: ATTEMPT_DEADLINE_MS });
  assert.equal(untrusted.nodeRefusal, "untrusted-interpreter");
});
