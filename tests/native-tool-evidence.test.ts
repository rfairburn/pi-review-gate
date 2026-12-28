import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  createEvidenceState,
  EVIDENCE_TEXT_TRUNCATION_MARKER,
  projectObservedToolEvidence,
  recordObservedToolEventEvidence,
  recordToolCallEvidence,
  recordToolResultEvidence,
} from "../src/evidence";
import { CodexAppServerOperationProjector } from "../src/execution/adapters/codex-app-server";
import { BoundedJsonlDecoder } from "../src/jsonl";

const base = { toolName: "bash", adapter: "test-adapter", observationId: "call-1" };
const marker = EVIDENCE_TEXT_TRUNCATION_MARKER;
const omitted = marker.trimStart();
const snapshotOptions = { maxFileBytes: 1024, maxSnapshotBytes: 1024 };

test("Git output options retain outside targets but pathspecs do not", () => {
  const absolute = resolve("..", "outside.log");
  for (const [prefix, output, expected] of [
    ["--no-pager", absolute, absolute], ["-C .", absolute, absolute],
    ["-C .. --no-pager -C other", "outside.log", join("..", "other", "outside.log")],
  ] as const) {
    const command = `git ${prefix} log -1 --format=%h --output='${output}'`;
    const { event } = projectObservedToolEvidence({ ...base, stage: "start", toolInput: { command } });
    assert.deepEqual(event.candidatePaths, [expected]);
    assert.ok(event.riskSignals.includes("git_output"));
  }
  const path = String.raw`C:\Temp\outside A&B.txt`;
  for (const toolName of ["PowerShell", "bash"]) {
    for (const separator of ["=", " "]) {
      const command = `git diff --no-index --output${separator}"${path}" one two`;
      const { event } = projectObservedToolEvidence({ ...base, stage: "start", toolName, toolInput: { command } });
      assert.deepEqual(event.candidatePaths, [path]);
    }
    const { event } = projectObservedToolEvidence({ ...base, stage: "start", toolName, toolInput: { command: "git diff -- --output=../outside" } });
    assert.deepEqual(event.candidatePaths, []);
  }
});

test("Codex PowerShell output preserves the rendered operation and decoded outside target", () => {
  const command = String.raw`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "Set-Content -LiteralPath 'C:\\Temp\\O''Brien & team.txt' -Value changed"`;
  const { event } = projectObservedToolEvidence({ ...base, stage: "start", toolInput: { command } });
  assert.deepEqual(event.candidatePaths, [String.raw`C:\Temp\O'Brien & team.txt`]);
  assert.equal(event.detail, command);
  assert.ok(event.riskSignals.includes("powershell_write"));
});

test("PowerShell outside writes retain decoded literal paths, reads do not", () => {
  const path = String.raw`C:\Temp\O'Brien & team.txt`;
  const quoted = `'${path.replaceAll("'", "''")}'`;
  for (const [command, write] of [
    [`Set-Content -LiteralPath ${quoted} -Value update`, true],
    [`Set-Content -Value update -LiteralPath ${quoted}`, true],
    [`'update' | Out-File -Encoding utf8 -LiteralPath ${quoted}`, true],
    [`Get-Item LICENSE | Out-File -FilePath ${quoted}`, true],
    [`Get-Content ${quoted}`, false],
  ] as const) {
    const { event } = projectObservedToolEvidence({ ...base, stage: "start", toolName: "PowerShell", toolInput: { command } });
    assert.deepEqual(event.candidatePaths, write ? [path] : []);
    assert.equal(event.riskSignals.includes("powershell_write"), write);
  }
  const cmd = (script: string) => projectObservedToolEvidence({ ...base, stage: "start", toolName: "powershell",
    toolInput: { command: `cmd.exe /d /c '${script}'` } }).event;
  assert.deepEqual(cmd(String.raw`echo update > "C:\Temp\outside A&B.txt"`).candidatePaths, [String.raw`C:\Temp\outside A&B.txt`]);
  assert.deepEqual(cmd(String.raw`echo update > "%TEMP%\unknown.txt"`).candidatePaths, []);
  assert.deepEqual(cmd(String.raw`type "C:\Temp\outside A&B.txt"`).candidatePaths, []);
});

async function piCall(toolName: string, toolInput?: Record<string, unknown>) {
  const state = createEvidenceState();
  // These fixtures name no path candidates; exercising the actual producer
  // does not need a snapshot or filesystem fixture.
  await recordToolCallEvidence({ state, cwd: process.cwd(), toolName, toolInput, snapshotOptions });
  assert.equal(state.candidates.size, 0);
  const { summary, detail } = state.events[0]!;
  return { summary, detail };
}

function piResult(result: unknown, isError?: boolean) {
  const state = createEvidenceState();
  recordToolResultEvidence({ state, toolName: base.toolName, result, isError });
  const { summary, detail, riskSignals } = state.events[0]!;
  return { summary, detail, riskSignals };
}

function display(event: { summary: string; detail?: string }) {
  return { summary: event.summary, detail: event.detail };
}

test("#1405 command evidence keeps readable output and redacts after stripping terminal formatting", () => {
  const reset = "\u001b(B\u001b[m"; // tput sgr0 on xterm-256color
  const raw = "pass 16971\n\u001b[01;34mdir\u001b[0m\npass\u001b[32mword=fixture-hidden\u001b[0m"
    + "\nPassword:" + reset + " fixture-hidden\npassword" + reset + "=fixture-hidden";
  const plain = "pass 16971\ndir\npassword=[REDACTED]\nPassword: [REDACTED]\npassword=[REDACTED]";
  for (const result of [raw, { content: [{ type: "text", text: raw }] }]) {
    assert.equal(piResult(result).detail, plain);
    for (const adapter of ["pi-model", "claude-cli", "codex-cli"]) {
      const projected = projectObservedToolEvidence({ ...base, adapter, stage: "end", result, isError: false });
      assert.equal(projected.incomplete, false);
      assert.equal(projected.event.detail, plain);
      assert.doesNotMatch(projected.event.summary, /fixture-hidden|\u001b/);
      const state = createEvidenceState();
      const { event } = recordObservedToolEventEvidence({ state, cwd: ".", selectedRoot: ".", adapter,
        toolName: "bash", stage: "end", result, isError: true });
      assert.equal(event.detail, plain);
      assert.equal(event.isError, true);
      assert.doesNotMatch(event.summary, /fixture-hidden|\u001b/);
    }
  }
  assert.equal(piResult("a\u001b[0m  b\tc\n").detail, "a  b\tc\n");
  const state = createEvidenceState();
  const log = "\u001b]0;npm test\u0007pass 16971\npass\u001b[4:3mword=fixture-hidden";
  const result = { content: [{ type: "text", text: log }] };
  recordToolResultEvidence({ state, toolName: "ShellLog", result });
  assert.equal(state.events[0]!.detail, "pass 16971\npassword=[REDACTED]");
  assert.equal(piResult("\u001b]8;;https://example.org\u001b\\log\u001b]8;;\u001b\\").detail, "log");
  assert.match(piResult("\u001b]0;unclosed\npass 16971\n\u0007").detail!, /pass 16971/);
  const progress = "pass 16971\n\u001b[32mdone\u0007\npass\bword=fixture-hidden";
  assert.equal(piResult(progress).detail, "pass 16971\ndone\npassword=[REDACTED]");
  const worker = recordObservedToolEventEvidence({ state, cwd: ".", selectedRoot: ".", adapter: "claude-cli",
    toolName: "Bash", stage: "end", result: progress });
  assert.equal(worker.event.detail, "pass 16971\ndone\npassword=[REDACTED]");
  const onlyColour = { content: [{ text: "\u001b[0m" }], details: "ignored sibling" };
  assert.equal(piResult(onlyColour).detail, "[output omitted: 4 characters]");
  const media = piResult("data:image/png;base64,ABC\u001b[32mDEF\u001b[0m");
  assert.equal(media.detail, "data:image/png;base64,[media bytes omitted]");
  const bad = "private\u0000bytes";
  const lost = projectObservedToolEvidence({ ...base, stage: "end", result: bad, isError: false });
  assert.equal(lost.incomplete, true);
  assert.equal(lost.event.detail, "[output omitted: 13 characters]");
  assert.equal(lost.event.isError, false);
  assert.equal(piResult({ content: [{ text: "pass 16971\u0000" }, { text: "still visible" }] }).detail,
    "pass 16971\nstill visible");
});

test("#1405 delegated Codex command output is plain text before adapter redaction", () => {
  const projector = new CodexAppServerOperationProjector();
  projector.bindRootThread("root");
  projector.beginRootTurn();
  const item = { type: "commandExecution", id: "cmd", command: "check", status: "completed", exitCode: 0,
    aggregatedOutput: "pass 16971\u0007\n\u001b[34mdir\u001b[0m\npassword=hidden\u001b[31msuffix\u001b[0m" };
  projector.observe("item/completed", { threadId: "root", turnId: "turn", item });
  const results = projector.confirmRootTurn("root", "turn");
  const result = results.find(event => event.stage === "end");
  assert.equal(result?.isError, false);
  assert.equal((result?.result as { output: string }).output, "pass 16971\ndir\npassword=[REDACTED]");
});

test("Pi invocation evidence agrees with hosted commands on calls and results", async () => {
  const { invocationCases } = await import("./invocation-cases");
  const { isReviewableToolObservation } = await import("../src/review-evidence");
  for (const [command, expected] of invocationCases) {
    const state = createEvidenceState();
    const call = { state, toolName: "bash", toolInput: { command } };
    await recordToolCallEvidence({ ...call, cwd: process.cwd(), snapshotOptions });
    recordToolResultEvidence({ ...call, result: "ok" });
    assert.deepEqual(state.events.map(isReviewableToolObservation), [!expected, !expected], command);
  }
});

test("bounded native arguments use Pi's actual command, structured and browser display", async () => {
  const cases = [
    { toolName: "bash", toolInput: { command: "npm run check:static\nnode --test suite.js", timeout: 40 } },
    { toolName: "inspect", toolInput: { options: { elements: [null, 3, true], password: "fixture-secret", message: "token=fixture-token" } } },
    { toolName: "BrowserFill", toolInput: { ref: "input-1", value: "fixture-fill" } },
    { toolName: "\tBrOwSeRtYpE\r\n", toolInput: { ref: "input-2", text: "fixture-type" } },
    { toolName: "browserselect", toolInput: { ref: "input-3", values: ["fixture-selection"] } },
    { toolName: "inspect" },
  ];
  for (const { toolName, toolInput } of cases) {
    const projected = projectObservedToolEvidence({ ...base, stage: "start", toolName, toolInput });
    assert.deepEqual(display(projected.event), await piCall(toolName, toolInput));
    assert.equal(projected.incomplete, /[\t\r\n]/.test(toolName), "invalid display metadata is reported separately");
    assert.doesNotMatch(projected.event.summary + projected.event.detail, /fixture-(?:secret|token|fill|type|selection)/);
  }
  const ordinary = projectObservedToolEvidence({ ...base, stage: "start", toolInput: cases[0]!.toolInput });
  assert.equal(ordinary.event.detail, "npm run check:static\nnode --test suite.js");
  const toolInput = { command: "inspect", target: "build", password: "fixture-secret" };
  const toolName = "mcp__example__request";
  const generic = projectObservedToolEvidence({ ...base, stage: "start", toolInput, toolName });
  assert.deepEqual(display(generic.event), await piCall(toolName, toolInput));
  assert.deepEqual(JSON.parse(generic.event.detail!), { command: "inspect", target: "build", password: "[REDACTED]" });
  assert.deepEqual(generic.event.candidatePaths, []);

  // Native path spellings are display only, even for mutation tools.
  const edit = projectObservedToolEvidence({ ...base, stage: "start", toolName: "edit",
    toolInput: { path: "/outside/example.txt", edits: [{ oldText: "old", newText: "new" }] },
  });
  assert.deepEqual(edit.event.candidatePaths, ["/outside/example.txt"]);
  assert.deepEqual(edit.event.riskSignals, []);
  assert.ok(!Object.hasOwn(edit.event, "sequence") && !Object.hasOwn(edit.event, "exchangeSequence"));
  assert.match(edit.event.detail!, /\/outside\/example.txt/);
});

test("outside PowerShell writes and direct native edits retain only bounded target evidence", () => {
  for (const [toolName, toolInput] of [
    ["powershell", { command: "Set-Content -LiteralPath '../outside.txt' -Value changed" }],
    ["powershell", { command: "'changed' | Out-File -FilePath ../outside.txt" }],
    ["MultiEdit", { file_path: "../outside.txt" }],
    ["NotebookEdit", { notebook_path: "../outside.txt" }],
  ] as const) {
    const { event } = projectObservedToolEvidence({ ...base, stage: "start", toolName, toolInput });
    assert.deepEqual(event.candidatePaths, ["../outside.txt"]);
  }
});

test("bounded native results use Pi's actual result, text-block and error display", () => {
  const output = `TAP version 13\n${"ok - regression witness\n".repeat(30)}# fail 0\n`;
  for (const [result, isError] of [
    [output, false],
    [{ stdout: output, status: 0, artifact: { type: "file", bytes: 1024 } }, false],
    [{ content: [{ type: "text", text: output }, { type: "text", text: "done" }], details: { status: 0 } }, undefined],
    [{ content: [
      { type: "text", text: "before\n-----BEGIN PRIVATE KEY-----\nprivate-pem-part-one" },
      { type: "text", text: "private-pem-part-two\n-----END PRIVATE KEY-----\nafter" },
    ] }, undefined],
    ["check: expected 4, got 3\nexit status 1", true],
    [null, undefined],
  ] as const) {
    const projection = projectObservedToolEvidence({ ...base, stage: "end", result, isError });
    const { event } = projection;
    const expected = piResult(result, isError);
    assert.deepEqual({ ...display(event), riskSignals: event.riskSignals }, expected);
    assert.deepEqual(event.candidatePaths, []);
    assert.equal(event.isError, isError);
    assert.equal(projection.incomplete, false);
    if (typeof result === "object" && result !== null && "stdout" in result) {
      assert.match(event.summary, /\[\.\.\. truncated \.\.\.\]/);
      assert.deepEqual(JSON.parse(event.detail!), result);
    }
    assert.doesNotMatch(event.summary + event.detail, /private-pem-part/);
  }
});

test("Pi summary clipping alone does not make native evidence incomplete", async () => {
  const command = `echo ${"x".repeat(1200)}`;
  const call = projectObservedToolEvidence({ ...base, stage: "start", toolInput: { command } });
  assert.deepEqual(display(call.event), await piCall(base.toolName, { command }));
  assert.equal(call.event.summary, command.slice(0, 1000) + marker);
  assert.equal(call.event.detail, command);
  assert.equal(call.incomplete, false);

  const result = "y".repeat(1200);
  const end = projectObservedToolEvidence({ ...base, stage: "end", result });
  assert.deepEqual({ ...display(end.event), riskSignals: end.event.riskSignals }, piResult(result));
  assert.equal(end.event.summary, result.slice(0, 1000) + marker);
  assert.equal(end.event.detail, result);
  assert.equal(end.incomplete, false);
});

test("bounded native evidence reports Pi detail clipping without changing the displayed bounds", async () => {
  const command = `echo ${"x".repeat(20_100)}`;
  const call = projectObservedToolEvidence({ ...base, stage: "start", toolInput: { command } });
  assert.deepEqual(display(call.event), await piCall(base.toolName, { command }));
  assert.equal(call.incomplete, true);
  assert.equal(call.event.summary.length, 1000 + marker.length);
  assert.ok(call.event.detail!.length <= 20_000);
  assert.match(call.event.detail!, /^echo x+\n\[.*characters .* omitted .*\]\nx+$/);

  const result = "x".repeat(50_100);
  const end = projectObservedToolEvidence({ ...base, stage: "end", result, isError: true });
  assert.deepEqual({ ...display(end.event), riskSignals: end.event.riskSignals }, piResult(result, true));
  assert.equal(end.incomplete, true);
  assert.equal(end.event.summary.length, "error: ".length + 1000 + marker.length);
  assert.ok(end.event.detail!.length <= 50_000);
  assert.match(end.event.detail!, /^x+\n\[.*characters .* omitted .*\]\nx+$/);

  const overIngress = `head${"y".repeat(100_000)}tail`;
  for (const { event } of [
    projectObservedToolEvidence({ ...base, stage: "start", toolInput: { command: overIngress } }),
    projectObservedToolEvidence({ ...base, stage: "end", result: overIngress }),
  ]) {
    assert.match(event.detail!, /^heady+\n\[.*characters \d+-\d+ of 100008 omitted .*\]\ny+tail$/);
  }

  const exact = `${"x".repeat(1000 - marker.length)}${marker}`;
  assert.equal(projectObservedToolEvidence({ ...base, stage: "end", result: exact }).incomplete, false);
});

test("native projections do not interpret display labels as input tool names", async () => {
  const toolName = " ".repeat(225) + "bRoWsErFiLl";
  const toolInput = { ref: "input-1", value: "fixture-fill" };
  const fill = projectObservedToolEvidence({ ...base, stage: "start", toolName, toolInput });
  assert.deepEqual(display(fill.event), await piCall(toolName, toolInput));
  assert.equal(fill.incomplete, true);
  assert.equal(fill.event.toolName.length, 200);
  assert.ok(fill.event.toolName.endsWith(marker));
  assert.doesNotMatch(fill.event.summary + fill.event.detail, /fixture-fill/);
  const unknown = projectObservedToolEvidence({ ...base, stage: "start", toolName: toolName.padStart(501), toolInput });
  assert.equal(unknown.incomplete, true);
  assert.deepEqual(display(unknown.event), { summary: omitted, detail: omitted });
});

test("native ingress omits unsupported values and never invokes hooks", () => {
  let calls = 0;
  const poison = () => { calls++; throw new Error("must not execute"); };
  const proxy = new Proxy({}, { ownKeys: poison, getPrototypeOf: poison, get: poison });
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  const cycle: Record<string, unknown> = { check: "sibling" };
  cycle.self = cycle;
  const { event, incomplete } = projectObservedToolEvidence({ ...base, stage: "end", result: {
    get accessor() { return poison(); }, toJSON: poison, proxy, revoked: revoked.proxy,
    sparse: [, "retained"], cycle, typed: new Uint8Array([98, 99]), date: new Date(0),
    controls: "fixture-before-control\u001b[31m", nan: NaN, nonJson: 10n,
    ["x".repeat(501)]: "fixture-oversized-key", safe: "kept",
  } });
  assert.equal(calls, 0);
  assert.equal(incomplete, true);
  const detail = JSON.parse(event.detail!);
  for (const key of ["accessor", "toJSON", "proxy", "revoked", "typed", "date", "controls", "nan", "nonJson"]) {
    assert.equal(detail[key], omitted, key);
  }
  assert.deepEqual(detail.sparse, [omitted, "retained"]);
  assert.equal(detail.cycle.self.self.self.self, omitted);
  assert.equal(detail.safe, "kept");
  assert.doesNotMatch(event.summary + event.detail, /fixture-(?:before-control|oversized-key)/);

  const start = projectObservedToolEvidence({ ...base, stage: "start", result: proxy });
  assert.equal(start.incomplete, false);
  assert.equal(start.event.summary, "(no input captured)");
  const end = projectObservedToolEvidence({ ...base, stage: "end", toolInput: proxy });
  assert.equal(end.incomplete, false);
  assert.equal(end.event.summary, "");
  assert.ok(!Object.hasOwn(end.event, "detail"));
  assert.equal(calls, 0);
});

test("native ingress budgets structure and aggregate text and never formats a partial rejected content stream", () => {
  const many = projectObservedToolEvidence({ ...base, stage: "end",
    result: Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`key${index}`, index])),
  });
  assert.equal(many.incomplete, true);
  assert.equal(JSON.parse(many.event.detail!).key30, 30);
  assert.match(many.event.detail!, /entries 16-16 of 31 omitted/);
  const items = projectObservedToolEvidence({ ...base, stage: "end", result: Array(21).fill(0) });
  assert.equal(items.incomplete, true);
  assert.deepEqual(JSON.parse(items.event.detail!), [...Array(10).fill(0), "[... truncated: entries 11-11 of 21 omitted ...]", ...Array(10).fill(0)]);
  const stream = projectObservedToolEvidence({ ...base, stage: "end", result: {
    content: Array.from({ length: 42 }, (_, n) => ({ text: `diagnostic-${n}` })),
  } });
  assert.match(stream.event.detail!, /^diagnostic-0[^]+entries 11-32 of 42 omitted[^]+diagnostic-41$/);

  const branches = Array.from({ length: 15 }, () => Array.from({ length: 10 }, () => Array(8).fill(null)));
  const nodes = projectObservedToolEvidence({ ...base, stage: "end", result: branches });
  assert.equal(nodes.incomplete, true);
  assert.match(nodes.event.detail!, /truncated/);

  const budget = projectObservedToolEvidence({ ...base, stage: "end", result: {
    first: "a".repeat(35_000), second: `fixture-aggregate-prefix${"z".repeat(30_000)}`,
  } });
  assert.equal(budget.incomplete, true);
  const retained = JSON.parse(budget.event.detail!);
  assert.match(retained.second, /^fixture-aggregate-prefixz+/);
  assert.match(budget.event.detail!, /characters .* omitted/);

});

test("native ingress cannot switch from Pi's selected display branch and reveal ignored siblings", async () => {
  const ignored = { client_secret: "synthetic-ignored-value" };
  const result = { content: [{ text: "fixture-partial-stream" }, { text: "x".repeat(64_001) }], details: ignored };
  const blocks = projectObservedToolEvidence({ ...base, stage: "end", result });
  assert.equal(blocks.incomplete, true);
  assert.match(blocks.event.detail!, /^fixture-partial-stream[^]+characters .* omitted [^]+x+$/);
  const piBlocks = piResult(result);
  assert.match(piBlocks.detail!, /^fixture-partial-stream/);
  for (const item of [blocks.event, piBlocks]) assert.doesNotMatch(item.summary + item.detail, /synthetic-ignored-value/);

  const earlierFields = { options: ignored, ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`field${index}`, index])) };
  const command = { ...earlierFields, cmd: "echo selected" };
  const selected = projectObservedToolEvidence({ ...base, stage: "start", toolInput: command });
  assert.equal(selected.incomplete, false);
  assert.deepEqual(display(selected.event), await piCall(base.toolName, command));
  assert.equal(selected.event.detail, "echo selected");
  const oversized = { ...earlierFields, cmd: "x".repeat(40_001) };
  const unavailable = projectObservedToolEvidence({ ...base, stage: "start", toolInput: oversized });
  assert.equal(unavailable.incomplete, true);
  assert.match(unavailable.event.detail!, /^x+[^]+characters .* omitted [^]+x+$/);
  assert.deepEqual(unavailable.event.candidatePaths, []);
  for (const item of [unavailable.event, await piCall(base.toolName, oversized)]) {
    assert.doesNotMatch(item.summary + item.detail, /synthetic-ignored-value/);
  }
  // Pi stops at an empty first alias and renders the structured input even
  // if a later alias names a command. Dropping the empty field cannot switch it.
  const emptyAlias = projectObservedToolEvidence({ ...base, stage: "start", toolInput: {
    cmd: "echo not selected", ...earlierFields, command: "",
  } });
  assert.equal(emptyAlias.incomplete, true);
  const structured = JSON.parse(emptyAlias.event.detail!);
  assert.equal(structured.field0, 0);
  assert.equal(structured.cmd, "echo not selected");
  assert.equal(structured.command, "");
});

test("native text branch skips unsupported or wide result siblings that Pi does not display", () => {
  const content = [{ text: "check passed" }];
  const wide = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`field${index}`, index]));
  const pi = piResult({ content, details: wide });
  const unreadable = Proxy.revocable([], {});
  unreadable.revoke();
  for (const details of [wide, unreadable.proxy]) {
    const native = projectObservedToolEvidence({ ...base, stage: "end", result: { content, details } });
    assert.equal(native.incomplete, false);
    assert.deepEqual(display(native.event), display(pi));
  }
  for (const content of [unreadable.proxy, [{ text: new Uint8Array([1]) }]]) {
    const unknownBranch = projectObservedToolEvidence({ ...base, stage: "end", result: { content, details: wide } });
    assert.equal(unknownBranch.incomplete, true);
    assert.deepEqual(display(unknownBranch.event), { summary: omitted, detail: omitted });
  }
});

test("collector ingress can reject oversized structured frames before parse and projection", () => {
  const rejected = JSON.stringify({ result: Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`field${index}`, index])) });
  let calls = 0;
  const decoder = new BoundedJsonlDecoder((frame) => {
    calls++;
    const { result } = JSON.parse(frame);
    const native = projectObservedToolEvidence({ ...base, stage: "end", result });
    assert.equal(native.event.detail, "check passed");
  }, 1024);
  decoder.push(rejected + "\n");
  assert.equal(calls, 0);
  decoder.push('{"result":"check passed"}\n');
  assert.equal(calls, 1);
  assert.equal(decoder.finish().oversizedRecords, 1);
});

test("shared Pi limitation: exact sensitive keys do not cover an opaque client_secret field", () => {
  // Synthetic parity witness, not a redaction guarantee or a requirement to
  // keep the value visible. A shared redaction change belongs in a follow-up.
  const result = { client_secret: "synthetic-oauth-value", status: 200 };
  const pi = piResult(result);
  const projected = projectObservedToolEvidence({ ...base, stage: "end", result });
  assert.deepEqual(display(projected.event), display(pi));
  assert.match(pi.detail!, /synthetic-oauth-value/);
  assert.equal(projected.incomplete, false);
});
