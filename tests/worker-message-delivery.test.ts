import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ClaudeExecutorAdapter } from "../src/execution/adapters/claude-cli";
import { CodexExecutorAdapter } from "../src/execution/adapters/codex-cli";
import { PiRpc } from "../src/execution/adapters/pi-model";
import { BackgroundProcessReadiness } from "../src/background-process-readiness";
import { WakeDelivery, type ManagedNativeEvent, type WakeDeliveryEnv } from "../src/execution/wake-delivery";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import type { BackgroundTaskRecord } from "../src/execution/task-state";
import { withWorkerMessages, workerMessagesForLaunch } from "../src/execution/worker-message-context";
import {
  createEvidenceState,
  recordObservedToolEventEvidence,
  reportedToolOutcome,
  type EvidenceState,
} from "../src/evidence";
import { isReviewableToolObservation } from "../src/review-evidence";
import type { ExecutorToolObservation } from "../src/execution/types";
import { WORKER_MESSAGE_SUBMITTED } from "../src/execution/worker-message";

const group = { executionId: "exec-14" } as BackgroundExecutionGroup;
const worker = (taskId: string) => ({ taskId, state: "running" } as BackgroundTaskRecord);
const current = () => true;
const migrationMessage = "the migration failed on table X at src/migration.log (build 4821); password=hunter2; token=sk-abcdefghijkl";

function recordWorkerEvidence(
  observations: readonly ExecutorToolObservation[],
  adapter: string,
  cwd: string,
): EvidenceState {
  const state = createEvidenceState();
  for (const observation of observations) {
    recordObservedToolEventEvidence({ ...observation, state, cwd, selectedRoot: cwd, adapter });
  }
  return state;
}

function assertWorkerMessageEvidence(state: EvidenceState, toolName: string): void {
  const events = state.events.filter(event => event.toolName === toolName);
  assert.equal(events.length, 2, "one start and one end observation");
  const call = events.find(event => event.phase === "tool_call");
  const result = events.find(event => event.phase === "tool_result");
  assert.ok(call);
  assert.ok(result);
  assert.equal(JSON.stringify(events).match(/the migration failed on table X/g)?.length, 1);
  const callDetail = call.detail ?? "";
  assert.match(callDetail, /the migration failed on table X/);
  assert.match(callDetail, /src\/migration\.log/);
  assert.match(callDetail, /build 4821/);
  assert.match(callDetail, /\[REDACTED\]/);
  assert.doesNotMatch(callDetail, /hunter2|sk-abcdefghijkl/);
  const resultDetail = result.detail ?? "";
  assert.doesNotMatch(resultDetail, /the migration failed on table X|src\/migration\.log|build 4821|hunter2|sk-abcdefghijkl/);
  assert.doesNotMatch(resultDetail, /\b(?:delivered|received)\b/i);
  assert.equal(result.isError, false);
  assert.equal(reportedToolOutcome(result), "success");
  assert.equal(state.requiresReview, false);
  assert.equal(state.candidates.size, 0);
  assert.ok(events.every(event => !isReviewableToolObservation(event)));
  assert.doesNotMatch(JSON.stringify(state.events), /hunter2|sk-abcdefghijkl/);
}

test("worker notices batch for the owning parent without consuming Watch or repeating sibling context", async () => {
  const events: ManagedNativeEvent[] = [];
  const wakes = new WakeDelivery({ nativeEventSink: () => event => { events.push(event); }, pi: () => undefined } as WakeDeliveryEnv);
  let running = true;
  wakes.armWatch(group.executionId, 60_000);
  try {
    for (const id of ["task-3", "task-7"]) {
      const channel = wakes.workerChannel(group, worker(id), "pi-model", () => running, current)!;
      channel.send(`logger changed\n${id}`);
    }
    running = false;
    await delay(60);
    assert.equal(events.length, 1);
    assert.match(events[0]!.content, /task-3: .*logger changed.*\ntask-7: .*logger changed/);
    assert.equal(events[0]!.delivery.triggerTurn, true);
    assert.ok(wakes.watches.has(group.executionId));
  } finally {
    wakes.clearWatches();
  }
});

test("worker batches split above 56 KiB of formatted UTF-8 without dropping or duplicating messages", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: ManagedNativeEvent[] = [];
  const wakes = new WakeDelivery({ nativeEventSink: () => event => { events.push(event); }, pi: () => undefined } as WakeDeliveryEnv);
  const send = (id: string, message: string) => {
    wakes.workerChannel(group, worker(id), "pi-model", current, current)!.send(message);
    return `${id}: ${JSON.stringify(message)}`;
  };
  const first = send("task-1", "\u0001".repeat(8192)); // six bytes each after JSON escaping
  const second = send("task-2", "é".repeat(4085) + "!");
  const full = `${first}\n${second}`;
  assert.equal(Buffer.byteLength(full), 56 * 1024);
  t.mock.timers.tick(10);
  const third = send("task-3", "new batch");
  t.mock.timers.tick(15);
  await Promise.resolve();
  assert.equal(events.length, 1);
  const fourth = send("task-4", "joins the still-pending batch");
  t.mock.timers.tick(30);
  await Promise.resolve();
  assert.deepEqual(events.map(event => event.content.split("\n").slice(1).join("\n")), [full, `${third}\n${fourth}`]);
  assert.ok(events.every(event => Buffer.byteLength(event.content) < 64 * 1024));
});

test("worker launch capabilities are scoped, do not leak to concurrent launches, and cannot notify a replacement owner", async () => {
  const notices: string[] = [];
  const pi = { sendMessage: (event: { customType: string; content: string }) => {
    assert.equal(event.customType, "pi-review-worker-messages", "an advisory is not a lifecycle outcome");
    notices.push(event.content);
  } };
  const wakes = new WakeDelivery({ pi: () => pi } as unknown as WakeDeliveryEnv);
  let owned = true;
  await Promise.all([true, false].map(enabled => withWorkerMessages(adapter => enabled
    ? wakes.workerChannel(group, worker("task-2"), adapter, current, () => owned) : undefined, async () => {
    await Promise.resolve();
    const channel = workerMessagesForLaunch("pi-model");
    assert.equal(!!channel, enabled);
    channel?.send("old owner only");
  })));
  owned = false;
  await delay(60);
  assert.deepEqual(notices, []);
  assert.equal(workerMessagesForLaunch("pi-model"), undefined);
  assert.equal(wakes.workerChannel(group, worker("task-9"), "run-as-binary", current, current), undefined);
  await delay(60);
  assert.match(notices.join(""), /task-9: SubtasksSend unavailable/);
});

test("a missing parent transport reports once per adapter and resets on the next launch", async () => {
  const notices: string[] = [];
  const wakes = new WakeDelivery({ pi: () => undefined, notify: (text: string) => { notices.push(text); } } as WakeDeliveryEnv);
  for (let launch = 0; launch < 2; launch++) {
    const reported = new Set<string>();
    for (const adapter of ["pi-model", "pi-model", "codex-cli"]) {
      assert.equal(wakes.workerChannel(group, worker("task-1"), adapter, current, current, false, reported), undefined);
    }
    await Promise.resolve();
    assert.equal(notices.length, (launch + 1) * 2);
  }
});

test("worker message delivery attempts a failing parent transport only once", async () => {
  let calls = 0;
  const diagnostics: string[] = [];
  const wakes = new WakeDelivery({ pi: () => ({ sendMessage() { calls++; throw new Error("offline"); } }),
    notify: (text: string) => diagnostics.push(text) } as unknown as WakeDeliveryEnv);
  wakes.workerChannel(group, worker("task-1"), "claude-cli", current, current)!.send("hello");
  await delay(60);
  assert.equal(calls, 1);
  assert.match(diagnostics.join(""), /offline/);
});

test("Pi forwards successful SubtasksSend results only to the bound parent", () => {
  const sent: string[] = [];
  const observations: ExecutorToolObservation[] = [];
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter() });
  new PiRpc(proc as unknown as ChildProcess, new BackgroundProcessReadiness(), () => undefined,
    undefined, event => observations.push(event), undefined, undefined, { send: message => sent.push(message), unavailable: assert.fail });
  const result = { type: "tool_execution_end", toolName: "SubtasksSend", toolCallId: "call", isError: false, result: { details: { message: "hello" } } };
  for (const event of [{ ...result, type: "tool_execution_start" }, { ...result, isError: true },
    { ...result, toolName: "read" }, { ...result, result: { details: { message: "hello", recipient: "other" } } }, result]) {
    proc.stdout.emit("data", Buffer.from(JSON.stringify(event) + "\n"));
  }
  proc.emit("close", 0, null);
  assert.deepEqual(sent, ["hello"]);
  // A result with no matching call input is not a complete pair.
  const { events } = recordWorkerEvidence(observations.slice(-1), "pi-model", process.cwd());
  assert.deepEqual(events.map(event => event.phase), ["tool_result"]);
  assert.equal(JSON.stringify(events).match(/hello/g)?.length, 1);
});

test("Pi RPC full start/end notifications retain outgoing SubtasksSend evidence once", () => {
  const sent: string[] = [];
  const observations: ExecutorToolObservation[] = [];
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter() });
  new PiRpc(proc as unknown as ChildProcess, new BackgroundProcessReadiness(), () => undefined,
    undefined, event => observations.push(event), undefined, undefined,
    { send: message => sent.push(message), unavailable: assert.fail });
  // Match the registered tool's real start and result shapes.
  const start = { type: "tool_execution_start", toolName: "SubtasksSend", toolCallId: "call", args: { message: migrationMessage } };
  const end = { type: "tool_execution_end", toolName: "SubtasksSend", toolCallId: "call",
    isError: false,
    result: {
      content: [{ type: "text", text: WORKER_MESSAGE_SUBMITTED }],
      details: { message: migrationMessage },
    } };
  proc.stdout.emit("data", Buffer.from(`${JSON.stringify(start)}\n${JSON.stringify(end)}\n`));
  proc.emit("close", 0, null);
  assert.deepEqual(sent, [migrationMessage]);
  const state = recordWorkerEvidence(observations, "pi-model", process.cwd());
  assertWorkerMessageEvidence(state, "SubtasksSend");
  assert.equal(state.events.find(event => event.phase === "tool_result")?.detail, WORKER_MESSAGE_SUBMITTED);
});

test("Pi reviewer sees the submitted message when the tool result differs from the call or its start is missing", () => {
  const sent: string[] = [];
  const observations: ExecutorToolObservation[] = [];
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter() });
  new PiRpc(proc as unknown as ChildProcess, new BackgroundProcessReadiness(), () => undefined,
    undefined, event => observations.push(event), undefined, undefined,
    { send: message => sent.push(message), unavailable: assert.fail });
  const toolName = "SubtasksSend";
  const end = (toolCallId: string, message: string) => ({ type: "tool_execution_end", toolName, toolCallId, isError: false,
    result: { content: [{ type: "text", text: WORKER_MESSAGE_SUBMITTED }], details: { message } } });
  for (const event of [
    { type: "tool_execution_start", toolName, toolCallId: "changed", args: { message: "test 12345" } },
    end("changed", "test 1234 password=example-secret"), end("missing", "rerun 4321"),
  ]) proc.stdout.emit("data", Buffer.from(JSON.stringify(event) + "\n"));
  proc.emit("close", 0, null);
  assert.deepEqual(sent, ["test 1234 password=example-secret", "rerun 4321"]);
  const { events, requiresReview } = recordWorkerEvidence(observations, "pi-model", process.cwd());
  assert.deepEqual(events.map(event => event.phase), ["tool_call", "tool_result", "tool_result"]);
  assert.match(events[0]!.detail!, /test 12345/);
  assert.match(events[1]!.detail!, /test 1234 password=\[REDACTED\]/);
  assert.match(events[2]!.detail!, /rerun 4321/);
  assert.equal(JSON.stringify(events).match(/rerun 4321/g)?.length, 1);
  assert.doesNotMatch(JSON.stringify(events), /example-secret/);
  assert.equal(requiresReview, false);
});

test("Claude research exposes only the dedicated in-process parent tool alongside its read-only tools", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-parent-claude-"));
  try {
    const sent: string[] = [];
    let invoke: (args: { message: string }) => Promise<unknown>;
    const adapter = new ClaudeExecutorAdapter({ id: "claude", adapter: "claude-cli", model: "sonnet", timeoutMs: 5000 }, {
      loadSdk: async () => ({
        tool: (_name: string, _description: string, _shape: unknown, handler: typeof invoke) => { invoke = handler; },
        createSdkMcpServer: () => ({ type: "sdk", name: "parent" }),
        query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: { mcpServers: object; allowedTools: string[]; strictMcpConfig: boolean } }) => {
          assert.deepEqual(Object.keys(options.mcpServers), ["parent"]);
          assert.equal(options.strictMcpConfig, true);
          assert.deepEqual(options.allowedTools, ["Read", "mcp__parent__SubtasksSend"]);
          void prompt[Symbol.asyncIterator]().next();
          return {
            async initializationResult() {}, async enqueue() {}, close() {},
            async *[Symbol.asyncIterator]() {
              await invoke({ message: "logger changed" });
              yield { type: "result", subtype: "success", result: "done", session_id: "session" };
            },
          };
        },
      } as never),
    });
    const result = await adapter.run({ cwd: root, artifactDir: root, turn: 1, prompt: "investigate", workspaceAccess: "read-only",
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
      workerMessages: { send: message => sent.push(message), unavailable: assert.fail } });
    assert.equal(result.text, "done");
    assert.deepEqual(sent, ["logger changed"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Claude SDK retains outgoing SubtasksSend evidence once with redaction and no write", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-parent-claude-evidence-"));
  try {
    const sent: string[] = [];
    const observations: ExecutorToolObservation[] = [];
    let invoke: (args: { message: string }) => Promise<unknown>;
    const adapter = new ClaudeExecutorAdapter({ id: "claude", adapter: "claude-cli", model: "sonnet", timeoutMs: 5000 }, {
      loadSdk: async () => ({
        tool: (_name: string, _description: string, _shape: unknown, handler: typeof invoke) => { invoke = handler; },
        createSdkMcpServer: () => ({ type: "sdk", name: "parent" }),
        query: ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
          void prompt[Symbol.asyncIterator]().next();
          return {
            async initializationResult() {}, async enqueue() {}, close() {},
            async *[Symbol.asyncIterator]() {
              yield { type: "assistant", session_id: "claude-session", message: { content: [
                { type: "tool_use", id: "send-1", name: "mcp__parent__SubtasksSend", input: { message: migrationMessage } },
              ] } };
              const outcome = await invoke({ message: migrationMessage }) as { content: Array<{ type: string; text: string }> };
              yield { type: "user", session_id: "claude-session", message: { content: [
                { type: "tool_result", tool_use_id: "send-1", content: outcome.content, is_error: false },
              ] } };
              yield { type: "result", subtype: "success", result: "done", session_id: "claude-session" };
            },
          };
        },
      } as never),
    });
    const result = await adapter.run({ cwd: root, artifactDir: root, turn: 1, prompt: "investigate", workspaceAccess: "read-only",
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
      workerMessages: { send: message => sent.push(message), unavailable: assert.fail },
      onToolObservation: event => observations.push(event) });
    assert.equal(result.text, "done");
    assert.deepEqual(sent, [migrationMessage]);
    assertWorkerMessageEvidence(recordWorkerEvidence(observations, "claude-cli", root), "mcp__parent__SubtasksSend");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex dynamic calls require the owning thread and a current grant, including on resume", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-parent-codex-"));
  try {
    const command = join(root, "app-server.cjs");
    await writeFile(command, `
const out = obj => console.log(JSON.stringify(obj));
const call = (id, threadId) => out({id, method:'item/tool/call', params:{threadId,turnId:'turn',callId:id,tool:'SubtasksSend',arguments:{message:'hello'}}});
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params,result,error} = JSON.parse(line);
  if(method==='initialize') out({id,result:{}});
  if(method==='thread/start' || method==='thread/resume') {
    if(method==='thread/start' && params.dynamicTools?.[0]?.name!=='SubtasksSend') throw Error('no tool');
    out({id,result:{thread:{id:'thread'}}});
  }
  if(method==='turn/start') {out({id,result:{turn:{id:'turn'}}}); setTimeout(()=>call('wrong','other'),5);}
  if(id==='wrong' && error) call('right','thread');
  if(id==='right') {
    out({method:'item/completed',params:{item:{type:'agentMessage',text:result?.success?'accepted':'refused'}}});
    out({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
  }
});`);
    const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", model: "test", command: process.execPath, args: [command], timeoutMs: 5000 });
    const sent: string[] = [];
    const request = { cwd: root, artifactDir: root, turn: 1, prompt: "check", workerMessages: { send: (msg: string) => sent.push(msg), unavailable: assert.fail } };
    const first = await adapter.run(request);
    assert.equal(first.text, "accepted");
    const next = await adapter.run({ ...request, turn: 2, session: first.session });
    assert.equal(next.text, "accepted");
    const last = await adapter.run({ ...request, turn: 3, session: next.session, workerMessages: undefined });
    assert.equal(last.text, "refused");
    assert.deepEqual(sent, ["hello", "hello"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

/** Fake app-server. `script` handles thread/start and turn traffic; every client line is logged for assertions. */
async function withCodexServer(script: string, use: (server: {
  adapter: CodexExecutorAdapter;
  request: { cwd: string; artifactDir: string; turn: number; prompt: string };
  received: (method: string) => Promise<Array<Record<string, any>>>;
}) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "worker-parent-codex-"));
  try {
    const command = join(root, "app-server.cjs");
    const log = join(root, "received.jsonl");
    await writeFile(command, `
const lines = (...all) => process.stdout.write(all.map(obj => JSON.stringify(obj)+'\\n').join(''));
let threadId = 'thread';
const call = (id, turnId, args={message:id}) => ({id, method:'item/tool/call', params:{threadId,turnId,callId:id,namespace:null,tool:'SubtasksSend',arguments:args}});
const thread = id => ({id,result:{thread:{id:threadId}}});
const turn = (id, turnId) => ({id,result:{turn:{id:turnId}}});
const say = text => ({method:'item/completed',params:{item:{type:'agentMessage',text}}});
const done = (turnId, status='completed') => ({method:'turn/completed',params:{threadId,turn:{id:turnId,status}}});
const verdict = ({id,result,error}) => say(id+':'+(error?'error':result.success)+':'+(result?.contentItems[0].text??''));
let starts = 0;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  require('node:fs').appendFileSync(${JSON.stringify(log)}, line+'\\n');
  const msg = JSON.parse(line);
  const {id,method,params} = msg;
  if(method==='initialize') return lines({id,result:{}});
  if(method==='thread/resume') { threadId = params.threadId; return lines(thread(id)); }
  ${script}
});`);
    await use({
      adapter: new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", model: "test", command: process.execPath, args: [command], timeoutMs: 5000 }),
      request: { cwd: root, artifactDir: root, turn: 1, prompt: "check" },
      received: async method => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(msg => msg.method === method),
    });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("Codex app-server full dynamicToolCall notifications retain outgoing SubtasksSend evidence once", () =>
  withCodexServer(`
  if(method==='thread/start') return lines(thread(id));
  const item = {type:'dynamicToolCall',id:'send-call',tool:'SubtasksSend',arguments:{message:${JSON.stringify(migrationMessage)}}};
  if(method==='turn/start') return lines(turn(id,'turn'),
    {method:'item/started',params:{threadId,turnId:'turn',item}},call(item.id,'turn',item.arguments));
  if(id===item.id) return lines(
    {method:'item/completed',params:{threadId,turnId:'turn',item:{...item,status:'completed',...msg.result}}},
    say('done'),done('turn'));
  `, async ({ adapter, request }) => {
    const sent: string[] = [];
    const observations: ExecutorToolObservation[] = [];
    const result = await adapter.run({ ...request,
      workerMessages: { send: message => sent.push(message), unavailable: assert.fail },
      onToolObservation: event => observations.push(event) });
    assert.equal(result.failure, undefined);
    assert.deepEqual(sent, [migrationMessage]);
    assertWorkerMessageEvidence(recordWorkerEvidence(observations, "codex-cli", request.cwd), "SubtasksSend");
  }));

test("Codex accepts a call sent in the same chunk as the turn reply, and refuses one from a finished turn", () =>
  withCodexServer(`
  if(method==='thread/start') return lines(thread(id));
  if(method==='turn/start') return lines(turn(id,'turn'), call('early','turn'), call('extra','turn',{message:'hi',recipient:'other'}));
  if(id==='extra') return lines(verdict(msg), done('turn'), call('late','turn'));
  `, async ({ adapter, request }) => {
    const sent: string[] = [];
    const observations: ExecutorToolObservation[] = [];
    const result = await adapter.run({ ...request, workerMessages: { send: message => sent.push(message), unavailable: assert.fail },
      onToolObservation: event => observations.push(event) });
    assert.equal(result.failure, undefined);
    assert.match(result.text, /^extra:false:.*only the message field is accepted/);
    assert.deepEqual(sent, ["early"]);
    // No item notifications here: the tool request and its actual local
    // response still exist, but the post-terminal request has no authority.
    const { events } = recordWorkerEvidence(observations, "codex-cli", request.cwd);
    for (const [id, outcome] of [["early", "success"], ["extra", "failure"]]) {
      const pair = events.filter(event => event.observationId === id);
      assert.deepEqual(pair.map(event => event.phase), ["tool_call", "tool_result"]);
      assert.equal(reportedToolOutcome(pair[1]!), outcome);
    }
    assert.equal(events.length, 4);
    assert.match(events[0]!.detail!, /"early"/);
  }));

test("Codex accepts calls only from the replacement turn after a steering interrupt", () =>
  withCodexServer(`
  if(method==='thread/start') return lines(thread(id));
  if(method==='turn/start' && !starts++) return lines(turn(id,'one'));
  if(method==='turn/start') return lines(turn(id,'two'), call('old','one'), call('new','two'));
  if(method==='turn/interrupt') return lines({id,result:{}}, done('one','interrupted'));
  if(id==='old') return lines(verdict(msg));
  if(id==='new') return lines(verdict(msg), done('two'));
  `, async ({ adapter, request }) => {
    const sent: string[] = [];
    const steered: Array<Promise<{ status: string }>> = [];
    const result = await adapter.run({ ...request, workerMessages: { send: message => sent.push(message), unavailable: assert.fail },
      onLiveControl: control => { if (control) steered.push(control.steer("switch", "steer-1", { interrupt: true })); } });
    assert.equal((await steered[0])?.status, "acknowledged");
    assert.equal(result.failure, undefined);
    assert.match(result.text, /^old:error:\nnew:true:/);
    assert.deepEqual(sent, ["new"]);
  }));

test("Codex reports a resumed thread without the tool as unavailable and keeps that thread", () =>
  withCodexServer(`
  if(method==='turn/start') return lines(turn(id,'turn'), call('guess','turn'));
  if(id==='guess') return lines(verdict(msg), done('turn'));
  `, async ({ adapter, request, received }) => {
    const unavailable: string[] = [];
    const result = await adapter.run({ ...request, turn: 2, session: { adapter: "codex-cli", id: "older" },
      workerMessages: { send: assert.fail, unavailable: reason => unavailable.push(reason) } });
    assert.equal(result.failure, undefined);
    assert.equal(result.timedOut, false);
    assert.match(result.text, /^guess:error:/);
    assert.deepEqual(result.session, { adapter: "codex-cli", id: "older" });
    assert.deepEqual(unavailable, ["Codex cannot add a dynamic tool to an existing thread"]);
    assert.deepEqual(await received("thread/start"), []);
    const [resume] = await received("thread/resume");
    assert.equal(resume?.params.threadId, "older");
    assert.equal("dynamicTools" in resume?.params, false);
  }));

test("Codex declares no tool when messages are off, and a declared thread follows each launch's setting", () =>
  withCodexServer(`
  if(method==='thread/start') return lines(thread(id));
  if(method==='turn/start') return lines(turn(id,'turn'), call('hello','turn'));
  if(id==='hello') return lines(verdict(msg), done('turn'));
  `, async ({ adapter, request, received }) => {
    const off = await adapter.run(request);
    assert.deepEqual(off.session, { adapter: "codex-cli", id: "thread" });
    assert.match(off.text, /^hello:error:/);
    assert.equal("dynamicTools" in (await received("thread/start"))[0]!.params, false);

    const session = { adapter: "codex-cli", id: "declared", workerMessageTool: true };
    const disabled = await adapter.run({ ...request, turn: 2, session });
    assert.match(disabled.text, /^hello:false:SubtasksSend is not available for this launch/);
    assert.deepEqual(disabled.session, session);
    const sent: string[] = [];
    const enabled = await adapter.run({ ...request, turn: 3, session: disabled.session,
      workerMessages: { send: message => sent.push(message), unavailable: assert.fail } });
    assert.match(enabled.text, /^hello:true:/);
    assert.deepEqual(sent, ["hello"]);
    assert.equal((await received("thread/start")).length, 1);
  }));

test("Codex starts without the tool when the server rejects it, and does not blame the tool for another failure", async () => {
  // The rejection need not name the field: older servers can refuse its shape.
  await withCodexServer(`
  if(method==='thread/start' && params.dynamicTools) return lines({id,error:{code:-32600,message:'Invalid request: missing field'}});
  if(method==='thread/start') return lines(thread(id));
  if(method==='turn/start') return lines(turn(id,'turn'), say('worked'), done('turn'));
  `, async ({ adapter, request, received }) => {
    const unavailable: string[] = [];
    const result = await adapter.run({ ...request, workerMessages: { send: assert.fail, unavailable: reason => unavailable.push(reason) } });
    assert.equal(result.failure, undefined);
    assert.equal(result.text, "worked");
    assert.deepEqual(result.session, { adapter: "codex-cli", id: "thread" });
    assert.deepEqual(unavailable, ["Codex rejected dynamic tools"]);
    assert.equal((await received("thread/start")).length, 2);
  });
  for (const [code, attempts] of [[-32600, 2], [-32603, 1]] as const) {
    await withCodexServer(`if(method==='thread/start') return lines({id,error:{code:${code},message:'bad model'}});`,
      async ({ adapter, request, received }) => {
        const result = await adapter.run({ ...request, workerMessages: { send: assert.fail, unavailable: assert.fail } });
        assert.match(result.failure?.message ?? "", /^bad model/);
        assert.equal((await received("thread/start")).length, attempts);
      });
  }
});
