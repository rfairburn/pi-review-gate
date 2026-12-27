import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexExecutorAdapter } from "../src/execution/adapters/codex-cli";
import { CodexAppServerOperationProjector, projectCodexSpecialItem } from "../src/execution/adapters/codex-app-server";
import { ClaudeExecutorAdapter } from "../src/execution/adapters/claude-cli";
import { PiExecutorAdapter, PiRpc, type PiExecutorOptions } from "../src/execution/adapters/pi-model";
import { BackgroundProcessReadiness } from "../src/background-process-readiness";
import { piWorkerToolArgs } from "../src/execution/tool-catalog";
import type { ExecutorLiveControl, ExecutorRequest, ExecutorToolObservation } from "../src/execution/types";
import { buildEvidenceBundle, renderEvidenceMarkdown, createEvidenceState, recordObservedToolEventEvidence, reportedToolOutcome } from "../src/evidence";
import { isReviewableToolObservation } from "../src/review-evidence";
import { RENAME_INTO_PLACE_SOURCE } from "./helpers/rename-into-place";

// Real pi 1.4 `get_state` answers carry the child's own native session id and
// file, so fake RPC children report the same identity the adapter launched
// them with (#533). Adapters refuse a child that reports anything else.
const NATIVE_SESSION_STATE =
  "const __p=require('node:path');const __a=process.argv.slice(2);const __id=__a.includes('--session-id')?__a[__a.indexOf('--session-id')+1]:__a.includes('--session')?__p.basename(__a[__a.indexOf('--session')+1],'.jsonl'):undefined;const __file=__a.includes('--session')?__a[__a.indexOf('--session')+1]:__id===undefined?undefined:__p.join(process.cwd(),'native-pi-store',__id+'.jsonl');const nativeState=(d)=>({...d,sessionId:__id,sessionFile:__file});";

// Minimal stand-in for the trusted child extension in fake RPC fixtures. Real
// Pi children publish this only from the agent_settled hook, with a LIVE
// browser, and Pi forwards the canonical `agent_settled` event only after that
// hook returns (Pi 1.0.0 and 1.8.0 both do). These protocol fixtures have no
// extension host, so each one calls ack() where its settlement actually lands
// and then emits agent_settled; a low-level agent_end with no settlement (a
// retry) gets no agent_settled, and a case that is specifically about missing
// or mismatched receipt evidence emits agent_settled WITHOUT a valid receipt.
const fakePiSettlementReceipt = [
  "const crypto=require('node:crypto');let ackGeneration=0;",
  "const ack=()=>{ackGeneration++;const sessionId=process.env.PI_REVIEW_GATE_SETTLEMENT_SESSION;const childId=process.env.PI_REVIEW_GATE_SETTLEMENT_CHILD;const secret=process.env.PI_REVIEW_GATE_SETTLEMENT_SECRET;const target=process.env.PI_REVIEW_GATE_SETTLEMENT_PATH;const pid=process.pid;const version=2;const oneShot=crypto.createHmac('sha256',secret).update('pi-review-gate-live-browser-settlement-key:v2:'+ackGeneration).digest();const mac=crypto.createHmac('sha256',oneShot).update(JSON.stringify([version,sessionId,childId,ackGeneration,pid])).digest('base64url');const receipt={version,sessionId,childId,settlement:ackGeneration,pid,mac};fs.mkdirSync(require('node:path').dirname(target),{recursive:true,mode:0o700});const temporary=target+'.tmp.'+crypto.randomUUID();fs.writeFileSync(temporary,JSON.stringify(receipt)+'\\n',{mode:0o600});" + RENAME_INTO_PLACE_SOURCE + "(fs,temporary,target);};",
];
// #833: native Windows cannot spawn the shebang `.cjs` fake RPC children
// directly (the real spawn fails with EFTYPE), so on win32 those children
// launch through the host Node executable via the same host-admitted launch
// path the #971 fake children in this file already use: the script becomes
// the first child argument ahead of every adapter flag, so the child's
// argv.slice(2), env, real pipes, and settlement behavior are unchanged.
// POSIX keeps the unchanged shebang launch.
function piFakeRpcLaunch(command: string): Pick<PiExecutorOptions, "command" | "admittedCommand"> {
  return process.platform === "win32"
    ? { admittedCommand: command }
    : { command };
}

// #833: the two real-launch Codex research cases below keep the owned `.cjs`
// app-server fixture as the adapter command on every platform, and the adapter
// still runs its sandbox-argument guard and dispatches the exact guarded
// app-server argv. Native Windows cannot exec that shebang fixture directly,
// so only on win32 those two cases wrap the shared `node:child_process`
// exports (the same mutable-module precedent the #231 startup-race case uses):
// the wrapper matches only that test's exact fixture command, verifies the
// adapter's guarded argv at real child dispatch — after the guard has run —
// relaunches that one fixture through the host Node executable with the
// original options, forwards every other launch unchanged, and is restored
// even when the run fails. POSIX keeps the unchanged shebang launch.
function installWindowsCodexFixtureSpawn(command: string, guardedArgv: readonly string[]): {
  launches(): number;
  restore(): void;
} | undefined {
  if (process.platform !== "win32") return undefined;
  type TestSpawn = (file: string, args?: readonly string[], options?: SpawnOptions) => ChildProcess;
  const childProcessExports = require("node:child_process") as { spawn: TestSpawn };
  const realSpawn = childProcessExports.spawn;
  let launches = 0;
  childProcessExports.spawn = ((file: string, args?: readonly string[], options?: SpawnOptions) => {
    if (file !== command) return realSpawn(file, args, options);
    assert.deepEqual(args, guardedArgv, "the Codex adapter must dispatch its guarded app-server argv to the real child");
    launches += 1;
    return realSpawn(process.execPath, [command, ...(args ?? [])], options);
  }) as TestSpawn;
  return {
    launches: () => launches,
    restore: () => { childProcessExports.spawn = realSpawn; },
  };
}

test("Pi executor refuses to launch without an authoritative native --tools allowlist", async () => {
  const adapter = new PiExecutorAdapter({ model: "provider/model", command: "must-not-launch" });
  await assert.rejects(
    adapter.run({
      cwd: process.cwd(),
      prompt: "task",
      artifactDir: join(tmpdir(), "pi-review-missing-tools"),
      turn: 1,
    }),
    /requires an authoritative executor tool catalog for native --tools enforcement/,
  );
});

for (const [name, runLegacyRequest] of [
  [
    "Pi",
    async () => new PiExecutorAdapter({ model: "provider/model", command: "must-not-launch" })
      .run({ cwd: process.cwd(), prompt: "task", artifactDir: join(tmpdir(), "pi-review-legacy-request"), turn: 1, allowedTools: ["read"] } as unknown as ExecutorRequest),
  ],
  [
    "Codex",
    async () => new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command: "must-not-launch", model: "gpt-test" })
      .run({ cwd: process.cwd(), prompt: "work", artifactDir: join(tmpdir(), "pi-review-codex-legacy-request"), turn: 1, allowedTools: ["read"] } as unknown as ExecutorRequest),
  ],
  [
    "Claude",
    async () => new ClaudeExecutorAdapter({ id: "claude", adapter: "claude-cli", command: "must-not-launch", model: "sonnet" })
      .run({ cwd: process.cwd(), prompt: "work", artifactDir: join(tmpdir(), "pi-review-claude-legacy-request"), turn: 1, allowedTools: ["read"], initialActiveTools: ["read"] } as unknown as ExecutorRequest),
  ],
] as const) {
  test(`${name} executor rejects old-only legacy request fields before any launch`, async () => {
    // A spawn attempt would surface a command-resolution failure instead of
    // the explicit pre-cutover diagnostic, so the message proves no process
    // or SDK launch occurred.
    await assert.rejects(runLegacyRequest(), /Unsupported pre-cutover executor request/);
  });
}

test("Claude executor forwards SDK tool_use and tool_result blocks with their call identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-claude-observations-"));
  try {
    const artifactDir = join(root, "artifacts");
    await mkdir(artifactDir);
    const messages = [
      {
        type: "assistant",
        session_id: "claude-session",
        message: { content: [{ type: "tool_use", id: "tool-1", name: "Write", input: { file_path: "/tmp/claude-outside.txt", content: "external" } }] },
      },
      {
        type: "assistant", session_id: "claude-session", parent_tool_use_id: "launch-1",
        message: { content: [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "child.txt" } }] },
      },
      {
        type: "user", session_id: "claude-session", parent_tool_use_id: "launch-1",
        message: { content: [{ type: "tool_result", tool_use_id: "tool-1",
          content: Array.from({ length: 24 }, (_, i) => ({ type: "text", text: `block-${i}` })) }] },
      },
      {
        type: "user",
        session_id: "claude-session",
        message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "file written", is_error: false }] },
      },
      {
        type: "assistant", session_id: "claude-session",
        message: { content: [{ type: "tool_use", id: "clone-1", name: "mcp__host__SessionSpawn",
          input: { workspace: "private-clone-path", createWorkspace: { clone: { url: "private-repository" } } } }] },
      },
      {
        type: "user", session_id: "claude-session",
        message: { content: [{ type: "tool_result", tool_use_id: "clone-1", content: "private-clone-error", is_error: true }] },
      },
      { type: "result", subtype: "success", result: "completed", session_id: "claude-session" },
    ];
    const query = {
      async initializationResult() {},
      async enqueue() {},
      async interrupt() { return { still_queued: [] }; },
      close() {},
      [Symbol.asyncIterator]() {
        return (async function* () {
          for (const message of messages) yield message as never;
        })();
      },
    };
    const adapter = new ClaudeExecutorAdapter(
      { id: "claude", adapter: "claude-cli", command: "claude", model: "sonnet", timeoutMs: 5_000 },
      {
        loadSdk: async () => ({
          query: ((request: { prompt: AsyncIterable<unknown> }) => {
            void request.prompt[Symbol.asyncIterator]().next();
            return query;
          }) as never,
        }),
      },
    );
    const observations: ExecutorToolObservation[] = [];
    const result = await adapter.run({
      cwd: root,
      prompt: "write the external file",
      artifactDir,
      turn: 1,
      onToolObservation: (event) => observations.push(event),
    });
    assert.equal(result.text, "completed");
    const parent = observations.filter(event => !event.childAgentId);
    assert.deepEqual(parent.map((event) => [event.stage, event.toolName, event.toolInput?.file_path, event.observationId]), [
      ["start", "Write", "/tmp/claude-outside.txt", "tool-1"],
      ["end", "Write", "/tmp/claude-outside.txt", "tool-1"],
      ["start", "mcp__host__SessionSpawn", undefined, "clone-1"],
      ["end", "mcp__host__SessionSpawn", undefined, "clone-1"],
    ]);
    assert.equal(parent[1]?.result, "file written");
    const state = createEvidenceState();
    for (const event of parent.slice(2)) recordObservedToolEventEvidence({ ...event, state, cwd: root, selectedRoot: root, adapter: "claude-cli" });
    assert.doesNotMatch(JSON.stringify(state.events), /private-clone-|private-repository/);
    assert.match(state.events[1]!.detail!, /clone request withheld/);
    const child = observations.filter(event => event.childAgentId === "launch-1");
    assert.deepEqual(child.map(event => [event.stage, event.toolName, event.observationId]), [
      ["start", "Read", "tool-1"], ["end", "Read", "tool-1"],
    ]);
    assert.ok(child.every(event => event.delayed), "unresolved child scope was flushed after the operation");
    assert.ok(parent.every(event => !event.delayed));
    assert.equal(child[1]?.isError, undefined);
    assert.match(JSON.stringify(child[1]?.result), /block-0.*entries 11-14 of 24 omitted.*block-23/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude executor reports invalid parent tool activity without admitting it", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-claude-scope-gap-"));
  try {
    const artifactDir = join(root, "artifacts");
    await mkdir(artifactDir);
    const messages = [
      {
        type: "assistant", session_id: "claude-session", parent_tool_use_id: "invalid.parent",
        message: { content: [
          { type: "text", text: "ordinary text" },
          { type: "tool_use", id: "dropped-use-1", name: "Read", input: { file_path: "dropped.txt" } },
          { type: "tool_use", id: "dropped-use-2", name: "Read", input: { file_path: "dropped-too.txt" } },
        ] },
      },
      {
        type: "user", session_id: "claude-session", parent_tool_use_id: "invalid.parent",
        message: { content: [
          { type: "text", text: "ordinary result text" },
          { type: "tool_result", tool_use_id: "dropped-result", content: "private dropped result", is_error: false },
        ] },
      },
      {
        type: "assistant", session_id: "claude-session", parent_tool_use_id: "invalid.parent",
        message: { content: [{ type: "text", text: "plain text only" }] },
      },
      { type: "result", subtype: "success", result: "completed", session_id: "claude-session" },
    ];
    const query = {
      async initializationResult() {},
      async enqueue() {},
      async interrupt() { return { still_queued: [] }; },
      close() {},
      [Symbol.asyncIterator]() {
        return (async function* () {
          for (const message of messages) yield message as never;
        })();
      },
    };
    const adapter = new ClaudeExecutorAdapter(
      { id: "claude", adapter: "claude-cli", command: "claude", model: "sonnet", timeoutMs: 5_000 },
      {
        loadSdk: async () => ({
          query: ((request: { prompt: AsyncIterable<unknown> }) => {
            void request.prompt[Symbol.asyncIterator]().next();
            return query;
          }) as never,
        }),
      },
    );
    const observations: ExecutorToolObservation[] = [];
    let gaps = 0;
    const result = await adapter.run({
      cwd: root,
      prompt: "work",
      artifactDir,
      turn: 1,
      onToolObservation: (event) => observations.push(event),
      onToolScopeGap: () => { gaps++; },
    });
    assert.equal(result.text, "completed");
    assert.equal(gaps, 2, "one gap per dropped tool-bearing message, none for plain text");
    assert.deepEqual(observations, [], "invalid parent ids never admit tool observations");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude executor retains structured non-media fields while omitting encoded media", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-claude-structured-result-"));
  try {
    const artifactDir = join(root, "artifacts");
    await mkdir(artifactDir);
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const extensionlessPath = "/var/tmp/worker-output-without-extension";
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString("base64");
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString("base64");
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]).toString("base64");
    const tiffLittle = Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.alloc(20, 0x11)]).toString("base64");
    const tiffBig = Buffer.concat([Buffer.from([0x4d, 0x4d, 0x00, 0x2a]), Buffer.alloc(20, 0x22)]).toString("base64");
    const ico = Buffer.concat([Buffer.from([0x00, 0x00, 0x01, 0x00]), Buffer.alloc(20, 0x33)]).toString("base64");
    const photoshop = Buffer.concat([Buffer.from([0x38, 0x42, 0x50, 0x53]), Buffer.alloc(20, 0x44)]).toString("base64");
    const bitmap = Buffer.from([0x42, 0x4d, 58, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0]).toString("base64");
    const privateImage = "private-image-bytes";
    const privateBytes = "private-byte-value";
    const messages = [
      {
        type: "assistant", session_id: "claude-session", parent_tool_use_id: null,
        message: { content: [{ type: "tool_use", id: "structured-result", name: "Read", input: { file_path: "structured.txt" } }] },
      },
      {
        type: "user", session_id: "claude-session", parent_tool_use_id: null,
        message: { content: [{ type: "tool_result", tool_use_id: "structured-result", is_error: false,
          content: {
            data: commit,
            content: extensionlessPath,
            status: "completed",
            result: "useful sibling",
            sized: { bytes: 4096, content: "useful text", status: "checked", nested: { data: "not media" } },
            identifier: { data: "Qk0" },
            bitmap: { data: bitmap },
            declared: { mime_type: "image/jxl", content: "opaque-image-bytes" },
            mediaData: { data: png, note: "keep data sibling" },
            mediaContent: { content: jpeg, note: "keep content sibling" },
            dataUrl: { data: `data:image/gif;base64,${gif}`, note: "keep URL sibling" },
            tiffLittle: { data: tiffLittle, note: "keep TIFF little sibling" },
            tiffBig: { content: tiffBig, note: "keep TIFF big sibling" },
            ico: { data: ico, note: "keep ICO sibling" },
            photoshop: { content: photoshop, note: "keep Photoshop sibling" },
            typedImage: { type: "image", filePath: "/tmp/private.png", caption: "private caption", data: privateImage },
            byteRecord: { bytes: privateBytes, path: "/tmp/bytes.png" },
          },
        }] },
      },
      { type: "result", subtype: "success", result: "completed", session_id: "claude-session" },
    ];
    const query = {
      async initializationResult() {},
      async enqueue() {},
      async interrupt() { return { still_queued: [] }; },
      close() {},
      [Symbol.asyncIterator]() {
        return (async function* () {
          for (const message of messages) yield message as never;
        })();
      },
    };
    const adapter = new ClaudeExecutorAdapter(
      { id: "claude", adapter: "claude-cli", command: "claude", model: "sonnet", timeoutMs: 5_000 },
      {
        loadSdk: async () => ({
          query: ((request: { prompt: AsyncIterable<unknown> }) => {
            void request.prompt[Symbol.asyncIterator]().next();
            return query;
          }) as never,
        }),
      },
    );
    const observations: ExecutorToolObservation[] = [];
    let gaps = 0;
    const result = await adapter.run({
      cwd: root,
      prompt: "work",
      artifactDir,
      turn: 1,
      onToolObservation: (event) => observations.push(event),
      onToolScopeGap: () => { gaps++; },
    });
    assert.equal(result.text, "completed");
    const ended = observations.find(event => event.observationId === "structured-result" && event.stage === "end");
    assert.ok(ended);
    assert.deepEqual(ended.result, {
      data: commit,
      content: extensionlessPath,
      status: "completed",
      result: "useful sibling",
      sized: { bytes: 4096, content: "useful text", status: "checked", nested: { data: "not media" } },
      identifier: { data: "Qk0" },
      bitmap: { data: "[media payload omitted]" },
      declared: { mime_type: "image/jxl", payload: "[media payload omitted]" },
      mediaData: { data: "[media payload omitted]", note: "keep data sibling" },
      mediaContent: { content: "[media payload omitted]", note: "keep content sibling" },
      dataUrl: { data: "[media payload omitted]", note: "keep URL sibling" },
      tiffLittle: { data: "[media payload omitted]", note: "keep TIFF little sibling" },
      tiffBig: { content: "[media payload omitted]", note: "keep TIFF big sibling" },
      ico: { data: "[media payload omitted]", note: "keep ICO sibling" },
      photoshop: { content: "[media payload omitted]", note: "keep Photoshop sibling" },
      typedImage: { type: "image", filePath: "/tmp/private.png", caption: "private caption", payload: "[media payload omitted]" },
      byteRecord: { path: "/tmp/bytes.png", payload: "[media payload omitted]" },
    });
    const serialized = JSON.stringify(ended.result);
    for (const withheld of [png, jpeg, gif, tiffLittle, tiffBig, ico, photoshop, privateImage, privateBytes]) {
      assert.equal(serialized.includes(withheld), false, "encoded media and private byte payloads stay withheld");
    }
    assert.equal(gaps, 0, "media omission is not a worker-scope gap");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor child loads the review-gate extension in executor role without inheriting disablement", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-executor-env-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "capture.json");
    const command = join(root, "env-capture-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      `fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({argv:process.argv.slice(2),env:process.env}));`,
      "let input=''; process.stdin.setEncoding('utf8');",
      "const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk; for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'research complete'}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:'research complete'}});",
      "else if(c.type==='abort'){out({type:'response',id:c.id,command:c.type,success:true});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const previousDisabled = process.env.PI_REVIEW_GATE_DISABLED;
    const previousExtraExtensions = process.env.PI_EXTRA_EXTENSIONS;
    // Simulate a parent context where the review gate is disabled and extra
    // extensions are configured; neither may reach the executor child.
    process.env.PI_REVIEW_GATE_DISABLED = "1";
    process.env.PI_EXTRA_EXTENSIONS = "/must/not/propagate.js";
    try {
      const adapter = new PiExecutorAdapter({ model: "provider/model", ...piFakeRpcLaunch(command) });
      let earlyReference: Record<string, unknown> | undefined;
      const result = await adapter.run({
        cwd: root,
        prompt: "research task",
        onPromptDelivery() {
          earlyReference = JSON.parse(readFileSync(join(artifactDir, "executor", "0001", "process-result.json"), "utf8"));
        },
        artifactDir,
        turn: 1,
        executorToolCatalog: {
          allowedToolCatalog: ["read", "WebSearch", "WebFetch", "BrowserExtract"],
          initialActiveTools: ["read", "WebFetch"],
        },
      });
      assert.equal(result.text, "research complete");
      assert.equal(earlyReference?.sessionFile, result.session.file, "the native reference is available while the worker is running");
      const continued = await adapter.run({
        cwd: root,
        prompt: "continue research task",
        artifactDir,
        turn: 2,
        session: result.session,
        executorToolCatalog: {
          allowedToolCatalog: ["read", "WebSearch", "WebFetch", "BrowserExtract"],
          initialActiveTools: ["read", "WebFetch"],
        },
      });
      assert.equal(continued.session.id, result.session.id, "a fresh continuation process reuses the durable Pi session");
      const captured = JSON.parse(await readFile(capture, "utf8")) as { argv: string[]; env: Record<string, string | undefined> };
      // The child must not inherit the review-gate kill switch from the parent
      // or have it imposed by the adapter; with it set, activate() returns
      // before the executor-role branch and no web tools are registered.
      assert.equal(captured.env.PI_REVIEW_GATE_DISABLED, undefined);
      assert.equal(captured.env.PI_REVIEW_GATE_RUNTIME_ROLE, "executor");
      assert.equal(captured.env.PI_EXTRA_EXTENSIONS, undefined);
      const tools = captured.argv[captured.argv.indexOf("--tools") + 1];
      assert.equal(tools, "read,WebSearch,WebFetch,BrowserExtract,tool_search");
      assert.deepEqual(JSON.parse(captured.env.PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG!), {
        allowedToolCatalog: ["read", "WebSearch", "WebFetch", "BrowserExtract"],
        initialActiveTools: ["read", "WebFetch"],
      });
      const extension = captured.argv[captured.argv.indexOf("--extension") + 1];
      assert.ok(extension.endsWith("index.js"), `expected the review-gate extension to load in the child, got ${extension}`);
    } finally {
      if (previousDisabled === undefined) delete process.env.PI_REVIEW_GATE_DISABLED;
      else process.env.PI_REVIEW_GATE_DISABLED = previousDisabled;
      if (previousExtraExtensions === undefined) delete process.env.PI_EXTRA_EXTENSIONS;
      else process.env.PI_EXTRA_EXTENSIONS = previousExtraExtensions;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor launches research workers with authorized native discovery active from launch (#71)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-discovery-launch-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "capture.json");
    const environmentCapture = join(root, "environment.json");
    const command = join(root, "discovery-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      `fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(process.argv.slice(2)));`,
      `fs.writeFileSync(${JSON.stringify(environmentCapture)},JSON.stringify({toolCatalog:process.env.PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG}));`,
      "let input=''; process.stdin.setEncoding('utf8');",
      "const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk; for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'research complete'}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:'research complete'}});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const adapter = new PiExecutorAdapter({ model: "provider/model", ...piFakeRpcLaunch(command) });
    const result = await adapter.run({
      cwd: root,
      prompt: "research task",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "grep", "find", "ls", "WebSearch"],
        initialActiveTools: ["read", "grep", "find", "ls"],
      },
    });
    assert.equal(result.text, "research complete");
    const argv: string[] = JSON.parse(await readFile(capture, "utf8"));
    // The native --tools allowlist carries the full inherited catalog plus the
    // loader; the durable initial subset starts the discovery trio active so
    // the worker never needs tool_search before its first discovery call.
    assert.equal(argv[argv.indexOf("--tools") + 1], "read,grep,find,ls,WebSearch,tool_search");
    const environment = JSON.parse(await readFile(environmentCapture, "utf8"));
    assert.deepEqual(JSON.parse(environment.toolCatalog), {
      allowedToolCatalog: ["read", "grep", "find", "ls", "WebSearch"],
      initialActiveTools: ["read", "grep", "find", "ls"],
    });
    assert.ok(!argv.includes("--exclude-tools"));

    // #1208: a captured launch tool rule reaches both the native arguments and the child bootstrap.
    const executorToolCatalog = {
      allowedToolCatalog: ["read"],
      initialActiveTools: ["read"],
      launchToolRule: { withheld: ["denied_ext"], ordinary: "any" as const, mcp: "any" as const, initialActive: ["codemode"] },
    };
    await adapter.run({ cwd: root, prompt: "execute task", artifactDir, turn: 2, executorToolCatalog });
    const ruleArgv: string[] = JSON.parse(await readFile(capture, "utf8"));
    assert.deepEqual(ruleArgv.slice(ruleArgv.indexOf("--tools")), piWorkerToolArgs(executorToolCatalog));
    assert.equal(ruleArgv[ruleArgv.indexOf("--exclude-tools") + 1], "denied_ext");
    assert.deepEqual(JSON.parse(JSON.parse(await readFile(environmentCapture, "utf8")).toolCatalog), executorToolCatalog);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor fails closed when agent_end and process lifetime provide no trusted settlement receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-missing-quiescence-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "unacknowledged-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "let input='';process.stdin.setEncoding('utf8');const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'agent_end'});out({type:'agent_settled'});}",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,success:true,data:{text:'untrusted completion claim'}});",
      "else if(c.type==='get_state')out({type:'response',id:c.id,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const result = await new PiExecutorAdapter({
      model: "provider/model",
      ...piFakeRpcLaunch(command),
      timeoutMs: 1_000,
      settlementTimeoutMs: 50,
    }).run({
      cwd: root,
      prompt: "finish without acknowledgement",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
    });
    assert.equal(result.code, 1);
    assert.equal(result.failure?.category, "protocol");
    assert.match(result.failure?.message ?? "", /settlement acknowledgement was not received/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor does not turn child termination into successful completion", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-terminated-quiescence-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "terminated-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      "let input='';process.stdin.setEncoding('utf8');const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'agent_end'});ack();out({type:'agent_settled'});setImmediate(()=>process.kill(process.pid,'SIGTERM'));}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const result = await new PiExecutorAdapter({
      model: "provider/model",
      command,
      settlementTimeoutMs: 100,
    }).run({
      cwd: root,
      prompt: "terminate",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
    });
    assert.equal(result.code, 1);
    assert.equal(result.failure?.category, "protocol");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor contains a late RPC write after the child closed its stdin and still fails the terminated child", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-late-write-epipe-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "late-write-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      "let input='';const out=(v)=>console.log(JSON.stringify(v));process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // Publish the trusted receipt, hard-close the child's pipe read side
      // (POSIX-guaranteed EPIPE for any later parent write), and only then
      // announce agent_end: once the parent sees agent_end, its next RPC write
      // deterministically lands on a peer whose read side is gone while the
      // parent's own stream still reports writable. The child stays alive
      // until the adapter's SIGTERM so the exit is an actual signal,
      // not a benign race the fixture could mask.
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});ack();fs.closeSync(0);setImmediate(()=>{out({type:'agent_end'});out({type:'agent_settled'});});}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "}});",
      "setInterval(()=>{},1000);",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const exits: Array<{ pid: number; code: number | null; signal: string | null }> = [];
    const result = await new PiExecutorAdapter({
      model: "provider/model",
      command,
      settlementTimeoutMs: 100,
    }).run({
      cwd: root,
      prompt: "terminate after late write",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
      onProcessExit: (exit) => {
        exits.push(exit);
      },
    });
    assert.equal(result.code, 1, "a broken RPC transport must never be reported as successful execution");
    assert.equal(result.failure?.category, "protocol");
    assert.equal(exits[0]!.signal, "SIGTERM", "the adapter must terminate the orphaned child itself");
    assert.ok(exits[0]!.code === null, "the child exited by signal, not a success code");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PiRpc latches a transport error that arrives with no pending request and fails future operations", async () => {
  // Deterministic stream-error regression: the EPIPE arrives after the final
  // response, when nothing is in flight. The failure must be latched (not
  // forgotten), settlement waiters must reject immediately instead of waiting
  // out the executor timeout, and future protocol operations must reject
  // without writing to the broken transport.
  const { proc, stdin, stdout } = createFakePiChild();
  const rpc = new PiRpc(proc, new BackgroundProcessReadiness(), () => undefined);
  const prompt = rpc.request("prompt", { message: "hello" });
  stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "response", id: "review-gate-1", success: true })}\n`));
  await prompt;
  // Awaiting settlement with no RPC in flight, like waiting for agent_end.
  const settling = rpc.waitForSettled(0);
  stdin.emit("error", new Error("write EPIPE"));
  assert.ok(rpc.failure instanceof Error, "the first transport failure must be latched even with no pending request");
  assert.equal(rpc.failure.message, "write EPIPE");
  await assert.rejects(settling, /EPIPE/, "settlement waiters must fail on the transport error");
  const writesBefore = stdin.written.length;
  await assert.rejects(rpc.request("get_state", {}), /transport failed/i, "future protocol operations must reject immediately on a failed transport");
  assert.equal(stdin.written.length, writesBefore, "a failed transport must not receive further writes");
  // The child's exit still settles so the adapter can finish truthfully.
  proc.emit("close", 0, null);
  assert.deepEqual(await rpc.closed(), { code: 0, signal: null });
});

test("PiRpc forwards structured tool start/end observations without treating them as pre-write snapshots", () => {
  const { proc, stdout } = createFakePiChild();
  const observations: Array<{ stage: string; toolName: string; toolInput?: Record<string, unknown>; observationId?: string }> = [];
  new PiRpc(proc, new BackgroundProcessReadiness(), () => undefined, undefined, (event) => observations.push(event));
  const externalPath = "/tmp/pi-observed-outside-root.txt";
  stdout.emit("data", Buffer.from([
    JSON.stringify({ type: "tool_execution_start", toolName: "write", toolCallId: "tool-1", args: { path: externalPath } }),
    JSON.stringify({ type: "tool_execution_end", toolName: "write", toolCallId: "tool-1", args: { path: externalPath }, result: "written", isError: false }),
  ].join("\n") + "\n"));
  proc.emit("close", 0, null);
  assert.deepEqual(observations.map((event) => [event.stage, event.toolName, event.toolInput?.path, event.observationId]), [
    ["start", "write", externalPath, "tool-1"],
    ["end", "write", externalPath, "tool-1"],
  ]);
});

test("PiRpc latches output-pipe errors through the same transport failure path", async () => {
  // stdout carries terminal-cleanup evidence (session_shutdown events) and
  // stderr carries child diagnostics; an error on either means captured
  // output is incomplete, so it must fail closed instead of being discarded.
  const { proc, stdout, stderr } = createFakePiChild();
  const rpc = new PiRpc(proc, new BackgroundProcessReadiness(), () => undefined);
  stdout.emit("error", new Error("read EIO"));
  assert.ok(rpc.failure instanceof Error, "an output-pipe error must be latched, not discarded");
  assert.equal(rpc.failure.message, "read EIO");
  await assert.rejects(rpc.request("get_state", {}), /transport failed/i);
  // The first failure stays authoritative; a later stderr error must not
  // replace it or crash the parent.
  stderr.emit("error", new Error("write EPIPE"));
  assert.equal(rpc.failure.message, "read EIO");
});

test("Pi executor fails the shutdown/settlement race when the child exits zero before settling", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-zero-exit-settlement-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "zero-exit-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "let input='';process.stdin.setEncoding('utf8');const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // Acknowledge the prompt, then exit zero without agent_end or a
      // settlement receipt: the parent is left awaiting settlement against a
      // child that is already gone. That race must settle as an immediate,
      // truthful protocol failure, not as success and not via the executor
      // timeout.
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});process.exit(0);}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const exits: Array<{ pid: number; code: number | null; signal: string | null }> = [];
    const started = Date.now();
    const result = await new PiExecutorAdapter({
      model: "provider/model",
      command,
      settlementTimeoutMs: 100,
    }).run({
      cwd: root,
      prompt: "exit before settling",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
      onProcessExit: (exit) => {
        exits.push(exit);
      },
    });
    assert.equal(result.code, 1, "a zero exit without settlement must not be reported as successful completion");
    assert.equal(result.failure?.category, "protocol");
    assert.match(result.failure?.message ?? "", /exited before protocol completion/);
    assert.equal(exits[0]?.code, 0, "the child really did exit zero; the failure is truthful, not masked");
    assert.ok(Date.now() - started < 5_000, "settlement must fail fast on child death, not wait out the executor deadline");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor fails a final-response/shutdown race when the child exits zero after its last response", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-zero-exit-final-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "zero-exit-final-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      "let input='';const out=(v)=>console.log(JSON.stringify(v));process.stdin.setEncoding('utf8');",
      "let stateReads=0;",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // Complete the whole protocol (response, receipt, agent_end, clean
      // get_state), then hard-close the stdin read side and exit zero before
      // the parent's final get_last_assistant_text write: that write lands on
      // a dead transport while every response already arrived. The run must
      // still fail as a protocol error instead of reporting success.
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      // The adapter's first get_state confirms session identity before any
      // prompt; the child only dies on the settlement read after agent_end.
      "else if(c.type==='get_state'){out({type:'response',id:c.id,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});if(++stateReads>1){fs.closeSync(0);process.exit(0);}}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const exits: Array<{ pid: number; code: number | null; signal: string | null }> = [];
    const result = await new PiExecutorAdapter({
      model: "provider/model",
      command,
      settlementTimeoutMs: 100,
    }).run({
      cwd: root,
      prompt: "exit after final response",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
      onProcessExit: (exit) => {
        exits.push(exit);
      },
    });
    assert.equal(result.code, 1, "a broken transport after the final response must never be reported as successful execution");
    assert.equal(result.failure?.category, "protocol");
    // The child calls process.exit(0) right after its last response; the
    // adapter's containment SIGTERM may win that race. Either way the child is
    // settled exactly once (no orphan) and the run is a truthful failure.
    assert.equal(exits.length, 1, "the child must be settled exactly once, with no orphan process");
    assert.ok(
      exits[0]!.code === 0 || exits[0]!.signal === "SIGTERM",
      `the child either exited zero on its own or was contained by the adapter's SIGTERM, got ${JSON.stringify(exits[0])}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor settles from a real child close that lands while durable PID persistence is pending (#231)", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-startup-close-race-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "startup-exit.cjs");
    await mkdir(artifactDir);
    // Synthetic failing child: no model and no protocol — it exits 3 as fast
    // as the runtime allows, so its real 'close' can land while the parent is
    // still awaiting durable PID persistence (onProcessStart).
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "process.exit(3);",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);

    const started = Date.now();
    const now = () => Date.now() - started;
    // Independent close observer / control barrier: hold the PID callback
    // until the real owned child has emitted 'close', without notifying PiRpc.
    let releaseCloseBarrier: (() => void) | undefined;
    const closeBarrier = new Promise<void>((resolvePromise) => { releaseCloseBarrier = resolvePromise; });
    // The raw CJS exports object (not a namespace import, whose bindings are
    // getter-only): the adapter resolves spawn through this shared module at
    // call time, so a scoped wrapper observes the real child it spawns.
    type TestSpawn = (file: string, args?: readonly string[], options?: SpawnOptions) => ChildProcess;
    const childProcessExports = require("node:child_process") as { spawn: TestSpawn };
    const realSpawn = childProcessExports.spawn;
    let closeSeen: { code: number | null; signal: NodeJS.Signals | null; atMs: number } | undefined;
    childProcessExports.spawn = ((file: string, args?: readonly string[], options?: SpawnOptions) => {
      const proc = realSpawn(file, args ?? [], options ?? {});
      proc.on("close", (code, signal) => {
        closeSeen ??= { code, signal, atMs: now() };
        releaseCloseBarrier?.();
      });
      return proc;
    }) as TestSpawn;

    let startEnteredAtMs: number | undefined;
    let startResolvedAtMs: number | undefined;
    let promptDelivered = false;
    const exits: Array<{ pid: number; code: number | null; signal: string | null }> = [];
    try {
      const adapter = new PiExecutorAdapter({ model: "provider/model", command });
      const runPromise = adapter.run({
        cwd: root,
        prompt: "must not be delivered before PID persistence completes",
        artifactDir,
        turn: 1,
        executorToolCatalog: {
          allowedToolCatalog: ["read"],
          initialActiveTools: ["read"],
        },
        onProcessStart: async (identity) => {
          startEnteredAtMs = now();
          // Hold durable PID recording until the independent observer has seen
          // the real child's 'close' — exactly the startup window the adapter
          // must survive instead of hanging (#231).
          await closeBarrier;
          startResolvedAtMs = now();
        },
        onProcessExit: (exit) => { exits.push(exit); },
        onPromptDelivery: () => { promptDelivered = true; },
      });
      let guard: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        runPromise,
        new Promise<never>((_, rejectPromise) => {
          guard = setTimeout(() => rejectPromise(new Error("Pi executor did not settle within the bounded startup-race guard")), 20_000);
          guard.unref?.();
        }),
      ]).finally(() => clearTimeout(guard));
      assert.ok(closeSeen, "the independent observer must have seen the real child close");
      assert.equal(closeSeen.code, 3, "the synthetic child really exited failing");
      assert.ok(
        startEnteredAtMs !== undefined && startResolvedAtMs !== undefined
        && closeSeen.atMs >= startEnteredAtMs && closeSeen.atMs <= startResolvedAtMs,
        `the real close must land while onProcessStart is still pending: entered=${startEnteredAtMs}ms close=${closeSeen.atMs}ms resolved=${startResolvedAtMs}ms`,
      );
      assert.equal(result.code, 1, "a child that exits failing before any protocol traffic must settle as a failure");
      assert.equal(result.failure?.category, "protocol");
      // With the close already observed, the prompt write finds the child's
      // stdin closed: the deterministic fail-closed transport refusal.
      assert.match(result.failure?.message ?? "", /stdin is not writable/);
      assert.equal(exits.length, 1, "the real exit must be settled exactly once through onProcessExit");
      assert.equal(exits[0]!.code, 3, "onProcessExit must carry the child's real exit code");
      assert.equal(exits[0]!.signal, null);
      assert.equal(promptDelivered, false, "no prompt may be delivered before PID persistence completes (here: at all)");
    } finally {
      childProcessExports.spawn = realSpawn;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor preserves an argumentless startup rejection after a zero-exit close", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-startup-falsy-rejection-close-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "startup-exit-zero.cjs");
    await mkdir(artifactDir);
    await writeFile(command, ["#!/usr/bin/env node", "process.exit(0);"].join("\n"), "utf8");
    await chmod(command, 0o755);

    const started = Date.now();
    const now = () => Date.now() - started;
    let releaseCloseBarrier!: () => void;
    const closeBarrier = new Promise<void>((resolvePromise) => { releaseCloseBarrier = resolvePromise; });
    type TestSpawn = (file: string, args?: readonly string[], options?: SpawnOptions) => ChildProcess;
    const childProcessExports = require("node:child_process") as { spawn: TestSpawn };
    const realSpawn = childProcessExports.spawn;
    let closeSeen: { code: number | null; signal: NodeJS.Signals | null; atMs: number } | undefined;
    childProcessExports.spawn = ((file: string, args?: readonly string[], options?: SpawnOptions) => {
      const proc = realSpawn(file, args ?? [], options ?? {});
      proc.once("close", (code, signal) => {
        closeSeen ??= { code, signal, atMs: now() };
        releaseCloseBarrier();
      });
      return proc;
    }) as TestSpawn;

    let startEnteredAtMs: number | undefined;
    let startRejectedAtMs: number | undefined;
    let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let promptDelivered = false;
    try {
      const result = await new PiExecutorAdapter({ model: "provider/model", command, timeoutMs: 10_000 }).run({
        cwd: root,
        prompt: "must not be delivered after failed startup persistence",
        artifactDir,
        turn: 1,
        executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
        onProcessStart: async () => {
          startEnteredAtMs = now();
          await closeBarrier;
          startRejectedAtMs = now();
          return Promise.reject();
        },
        onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
        onPromptDelivery: () => { promptDelivered = true; },
      });

      assert.ok(closeSeen, "the independent observer must see the owned child close");
      assert.equal(closeSeen.code, 0);
      assert.equal(closeSeen.signal, null);
      assert.ok(startEnteredAtMs !== undefined && startRejectedAtMs !== undefined);
      assert.ok(closeSeen.atMs >= startEnteredAtMs && closeSeen.atMs <= startRejectedAtMs,
        "the zero exit must occur while the argumentless startup rejection is pending");
      assert.deepEqual(rootExit, { code: 0, signal: null }, "lifecycle reporting preserves the real zero exit");
      assert.equal(result.code, 1, "a falsy callback rejection remains a protocol failure");
      assert.equal(result.failure?.category, "protocol");
      assert.match(result.failure?.message ?? "", /lifecycle start callback failed: undefined/);
      assert.equal(promptDelivered, false);
    } finally {
      childProcessExports.spawn = realSpawn;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi compaction rejects an argumentless startup failure without prompting the resumed turn", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-compaction-falsy-start-rejection-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "compaction-startup.cjs");
    const launchCountPath = join(root, "launch-count");
    const readyPath = join(root, "compaction-ready");
    const exitPath = join(root, "compaction-exit");
    const promptPath = join(root, "resumed-prompt");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      `const [launchCountPath,readyPath,exitPath,promptPath]=${JSON.stringify([launchCountPath, readyPath, exitPath, promptPath])};`,
      "const count=Number(fs.existsSync(launchCountPath)?fs.readFileSync(launchCountPath,'utf8'):0)+1;fs.writeFileSync(launchCountPath,String(count));",
      "process.on('SIGTERM',()=>{fs.writeFileSync(exitPath,String(count)+':0');process.exit(0)});",
      "process.stdin.on('data',chunk=>{fs.appendFileSync(promptPath,String(count)+':'+chunk);if(count>1)process.exit(0)});process.stdin.resume();",
      "if(count===1)fs.writeFileSync(readyPath,'ready');setInterval(()=>{},1000);",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);

    let startCalls = 0;
    const exits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
    await assert.rejects(new PiExecutorAdapter({ model: "provider/model", command, timeoutMs: 5_000 }).run({
      cwd: root,
      prompt: "must not be delivered without successful compaction",
      artifactDir,
      turn: 2,
      session: { adapter: "pi-model", id: "falsy-start-rejection-session", file: join(root, "native-pi-store", "falsy-start-rejection-session.jsonl") },
      recovery: { kind: "compaction", compactBeforePrompt: true },
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
      onProcessStart: async () => {
        startCalls += 1;
        if (startCalls === 1) {
          await waitFor(() => existsSync(readyPath));
          return Promise.reject();
        }
      },
      onProcessExit: ({ code, signal }) => { exits.push({ code, signal }); },
    }), /Explicit executor compaction recovery failed:.*Lifecycle callback failed: undefined/);

    assert.equal(await readFile(launchCountPath, "utf8"), "1", "failed compaction must not launch the resumed RPC child");
    assert.deepEqual(exits, [{ code: 0, signal: null }], "the compaction root's real zero exit remains ordered after its start failure");
    await assert.rejects(readFile(promptPath, "utf8"), { code: "ENOENT" });
    assert.equal(startCalls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor aborts startup while async identity persistence is pending and never prompts after late resolution", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-startup-abort-callback-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "startup.cjs");
    const exitPath = join(root, "actual-exit-code");
    const promptPath = join(root, "prompt-received");
    const readyPath = join(root, "child-ready");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      `const exitPath=${JSON.stringify(exitPath)};const promptPath=${JSON.stringify(promptPath)};const readyPath=${JSON.stringify(readyPath)};`,
      "process.on('SIGTERM',()=>{fs.writeFileSync(exitPath,'23');process.exit(23)});",
      "process.stdin.on('data',()=>fs.writeFileSync(promptPath,'yes'));process.stdin.resume();fs.writeFileSync(readyPath,'ready');setInterval(()=>{},1000);",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);

    const controller = new AbortController();
    let announceStart!: () => void;
    let releaseStart!: () => void;
    const startEntered = new Promise<void>((resolvePromise) => { announceStart = resolvePromise; });
    const startGate = new Promise<void>((resolvePromise) => { releaseStart = resolvePromise; });
    const events: string[] = [];
    let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let rootPid: number | undefined;
    let promptDelivered = false;
    const startedAt = Date.now();
    const running = new PiExecutorAdapter({ model: "provider/model", command, timeoutMs: 10_000 }).run({
      cwd: root,
      prompt: "must not be delivered after startup abort",
      artifactDir,
      turn: 1,
      signal: controller.signal,
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
      onProcessStart: async ({ pid }) => {
        rootPid = pid;
        await waitFor(() => existsSync(readyPath));
        events.push("start-entered");
        announceStart();
        await startGate;
        events.push("start-persisted");
      },
      onProcessExit: ({ code, signal }) => {
        events.push(`exit-${code}-${signal}`);
        rootExit = { code, signal };
      },
      onPromptDelivery: () => { promptDelivered = true; },
    });
    void running.catch(() => undefined);

    try {
      let startupGuard: NodeJS.Timeout | undefined;
      await Promise.race([
        startEntered,
        new Promise<never>((_, rejectPromise) => {
          startupGuard = setTimeout(() => rejectPromise(new Error("Pi child fixture did not reach startup persistence")), 6_000);
        }),
      ]).finally(() => { if (startupGuard) clearTimeout(startupGuard); });
      assert.ok(rootPid);
      controller.abort();
      const exitDeadline = Date.now() + 5_000;
      for (;;) {
        try {
          assert.equal(await readFile(exitPath, "utf8"), "23");
          break;
        } catch {
          if (Date.now() >= exitDeadline) assert.fail("the aborted startup child did not handle termination");
          await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10));
        }
      }
      releaseStart();
      let guardTimer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        running,
        new Promise<never>((_, rejectPromise) => {
          guardTimer = setTimeout(() => rejectPromise(new Error("Pi executor did not finish bounded startup cancellation")), 5_000);
          guardTimer.unref?.();
        }),
      ]).finally(() => { if (guardTimer) clearTimeout(guardTimer); });
      assert.ok(Date.now() - startedAt < 5_000);
      assert.equal(result.aborted, true);
      assert.equal(result.code, 23);
      assert.deepEqual(rootExit, { code: 23, signal: null }, "exit persistence carries the actual owned-root status");
      assert.deepEqual(events, ["start-entered", "start-persisted", "exit-23-null"], "exit persistence stays ordered after late start resolution");
      assert.equal(promptDelivered, false);
      await assert.rejects(readFile(promptPath, "utf8"), { code: "ENOENT" });
      const processResult = JSON.parse(await readFile(join(artifactDir, "executor", "0001", "process-result.json"), "utf8"));
      assert.equal(processResult.code, 23, "artifacts retain the observed root status");
    } finally {
      controller.abort();
      releaseStart();
      await running.catch(() => undefined);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor with an already-aborted signal never sends a startup prompt", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-startup-pre-aborted-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "startup.cjs");
    const promptPath = join(root, "prompt-received");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      `const promptPath=${JSON.stringify(promptPath)};`,
      "process.stdin.on('data',()=>fs.writeFileSync(promptPath,'yes'));process.stdin.resume();setInterval(()=>{},1000);",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);

    const controller = new AbortController();
    controller.abort();
    let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let promptDelivered = false;
    const result = await new PiExecutorAdapter({ model: "provider/model", command, timeoutMs: 10_000 }).run({
      cwd: root,
      prompt: "must not be delivered for a pre-aborted request",
      artifactDir,
      turn: 2,
      signal: controller.signal,
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
      onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
      onPromptDelivery: () => { promptDelivered = true; },
    });

    assert.equal(result.aborted, true);
    assert.equal(promptDelivered, false);
    assert.ok(rootExit, "the callback reports the actual owned-root exit rather than fabricating one");
    assert.equal(rootExit.signal, "SIGTERM", "the pre-aborted owned root is reported with its observed signal");
    await assert.rejects(readFile(promptPath, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor terminates a child after async start-persistence rejection without prompt delivery", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-startup-rejected-callback-"));
  const exitPath = join(root, "actual-exit-code");
  const promptPath = join(root, "prompt-received");
  const stopPath = join(root, "cooperative-stop");
  const readyPath = join(root, "child-ready");
  let rootPid: number | undefined;
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "startup.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      `const exitPath=${JSON.stringify(exitPath)};const promptPath=${JSON.stringify(promptPath)};const stopPath=${JSON.stringify(stopPath)};const readyPath=${JSON.stringify(readyPath)};`,
      "process.on('SIGTERM',()=>{fs.writeFileSync(exitPath,'23');process.exit(23)});",
      "process.stdin.on('data',()=>fs.writeFileSync(promptPath,'yes'));process.stdin.resume();fs.writeFileSync(readyPath,'ready');setInterval(()=>{if(fs.existsSync(stopPath)){fs.writeFileSync(exitPath,'cooperative-stop');process.exit(0)}},20);",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);

    let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let promptDelivered = false;
    const result = await new PiExecutorAdapter({ model: "provider/model", command, timeoutMs: 10_000 }).run({
      cwd: root,
      prompt: "must not be delivered after callback failure",
      artifactDir,
      turn: 1,
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
      onProcessStart: async ({ pid }) => {
        rootPid = pid;
        await waitFor(() => existsSync(readyPath));
        throw new Error("identity persistence rejected");
      },
      onProcessExit: ({ code, signal }) => { rootExit = { code, signal }; },
      onPromptDelivery: () => { promptDelivered = true; },
    });

    assert.equal(result.code, 1);
    assert.equal(result.failure?.category, "protocol");
    assert.match(result.failure?.message ?? "", /lifecycle start callback failed: identity persistence rejected/);
    assert.deepEqual(rootExit, { code: 23, signal: null });
    assert.equal(promptDelivered, false);
    await assert.rejects(readFile(promptPath, "utf8"), { code: "ENOENT" });
    const processResult = JSON.parse(await readFile(join(artifactDir, "executor", "0001", "process-result.json"), "utf8"));
    assert.equal(processResult.code, 23);
  } finally {
    await writeFile(stopPath, "stop").catch(() => undefined);
    const cleanupDeadline = Date.now() + 5_000;
    for (;;) {
      try {
        await readFile(exitPath, "utf8");
        break;
      } catch {
        if (Date.now() >= cleanupDeadline) assert.fail(`owned startup fixture ${rootPid ?? "without a reported pid"} did not stop cooperatively`);
        await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10));
      }
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor bounds a never-settling startup callback at the model deadline", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-startup-pending-callback-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "startup.cjs");
    const exitPath = join(root, "actual-exit-code");
    const promptPath = join(root, "prompt-received");
    const readyPath = join(root, "child-ready");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      `const exitPath=${JSON.stringify(exitPath)};const promptPath=${JSON.stringify(promptPath)};const readyPath=${JSON.stringify(readyPath)};`,
      "process.on('SIGTERM',()=>{fs.writeFileSync(exitPath,'23');process.exit(23)});",
      "process.stdin.on('data',()=>fs.writeFileSync(promptPath,'yes'));process.stdin.resume();fs.writeFileSync(readyPath,'ready');setInterval(()=>{},1000);",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);

    let announceStart!: () => void;
    const startEntered = new Promise<void>((resolvePromise) => { announceStart = resolvePromise; });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolvePromise) => { releaseStart = resolvePromise; });
    let rootPid: number | undefined;
    let exitCallbackCalled = false;
    let promptDelivered = false;
    const controller = new AbortController();
    const startedAt = Date.now();
    const running = new PiExecutorAdapter({ model: "provider/model", command, timeoutMs: 3_000 }).run({
      cwd: root,
      prompt: "must not be delivered while identity persistence is pending",
      artifactDir,
      turn: 1,
      signal: controller.signal,
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
      onProcessStart: async ({ pid }) => {
        rootPid = pid;
        await waitFor(() => existsSync(readyPath));
        announceStart();
        await startGate;
      },
      onProcessExit: () => { exitCallbackCalled = true; },
      onPromptDelivery: () => { promptDelivered = true; },
    });
    void running.catch(() => undefined);

    try {
      let startupGuard: NodeJS.Timeout | undefined;
      await Promise.race([
        startEntered,
        new Promise<never>((_, rejectPromise) => {
          startupGuard = setTimeout(() => rejectPromise(new Error("Pi child fixture did not reach startup persistence")), 6_000);
        }),
      ]).finally(() => { if (startupGuard) clearTimeout(startupGuard); });
      assert.ok(rootPid);
      let guardTimer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        running,
        new Promise<never>((_, rejectPromise) => {
          guardTimer = setTimeout(() => rejectPromise(new Error("Pi executor startup callback exceeded its bounded model/terminal deadlines")), 13_000);
        }),
      ]).finally(() => { if (guardTimer) clearTimeout(guardTimer); });
      assert.ok(Date.now() - startedAt < 13_000);
      assert.equal(result.timedOut, true);
      assert.equal(result.code, 1);
      assert.equal(result.failure?.category, "protocol");
      assert.match(result.failure?.message ?? "", /startup did not complete before the configured model deadline/);
      assert.match(result.failure?.message ?? "", /lifecycle callbacks did not settle.*persistence is unconfirmed/);
      assert.equal(exitCallbackCalled, false, "exit persistence must wait for the unresolved start callback");
      assert.equal(promptDelivered, false);
      assert.equal(await readFile(exitPath, "utf8"), "23", "the child itself records the observed exit status");
      await assert.rejects(readFile(promptPath, "utf8"), { code: "ENOENT" });
      const processResult = JSON.parse(await readFile(join(artifactDir, "executor", "0001", "process-result.json"), "utf8"));
      assert.equal(processResult.code, 23, "artifacts retain the actual root status despite lifecycle uncertainty");
    } finally {
      controller.abort();
      releaseStart();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor does not mask a terminal cleanup hook error behind a valid live-browser settlement", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-terminal-cleanup-"));
  try {
    const command = join(root, "rpc.cjs");
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      "let input='';const out=v=>console.log(JSON.stringify(v));process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const c=JSON.parse(input.slice(0,n));input=input.slice(n+1);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      "else out({type:'response',id:c.id,success:true,data:c.type==='get_state'?nativeState({isStreaming:false,pendingMessageCount:0}):{text:'done'}});}});",
      "process.stdin.on('end',()=>out({type:'extension_error',event:'session_shutdown',error:'closure unconfirmed'}));",
    ].join("\n"));
    await chmod(command, 0o755);
    const result = await new PiExecutorAdapter({ model: "provider/model", ...piFakeRpcLaunch(command), timeoutMs: 2_000 }).run({
      cwd: root, prompt: "finish", artifactDir: root, turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
    });
    assert.equal(result.code, 1);
    assert.equal(result.failure?.category, "protocol");
    assert.match(result.failure?.message ?? "", /terminal session cleanup failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor bounds a never-settling terminal exit callback and does not report lifecycle success", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-terminal-lifecycle-pending-"));
  try {
    const command = join(root, "rpc.cjs");
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      "let input='';const out=v=>console.log(JSON.stringify(v));process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const c=JSON.parse(input.slice(0,n));input=input.slice(n+1);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      "else out({type:'response',id:c.id,success:true,data:c.type==='get_state'?nativeState({isStreaming:false,pendingMessageCount:0}):{text:'done'}});}});",
      "process.stdin.on('end',()=>process.exit(0));",
    ].join("\n"));
    await chmod(command, 0o755);

    let exitStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const startedAt = Date.now();
    let guardTimer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      new PiExecutorAdapter({ model: "provider/model", command, timeoutMs: 2_000 }).run({
        cwd: root,
        prompt: "settle before hanging terminal persistence",
        artifactDir: root,
        turn: 1,
        executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
        onProcessExit: async ({ code, signal }) => {
          exitStatus = { code, signal };
          await new Promise<void>(() => {});
        },
      }),
      new Promise<never>((_, rejectPromise) => {
        guardTimer = setTimeout(() => rejectPromise(new Error("Pi executor did not bound terminal lifecycle persistence")), 10_000);
      }),
    ]).finally(() => { if (guardTimer) clearTimeout(guardTimer); });

    assert.ok(Date.now() - startedAt < 10_000);
    assert.equal(result.code, 1);
    assert.equal(result.failure?.category, "protocol");
    assert.match(result.failure?.message ?? "", /lifecycle callbacks did not settle.*persistence is unconfirmed/);
    assert.deepEqual(exitStatus, { code: 0, signal: null }, "the callback receives only the observed root status");
    assert.equal(result.text, "done", "the turn text does not convert a failed lifecycle persistence wait into success");
    const processResult = JSON.parse(await readFile(join(root, "executor", "0001", "process-result.json"), "utf8"));
    assert.equal(processResult.code, 0, "process artifacts retain the actual root status");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const cleanup of ["delayed", "stalled"] as const) {
  test(`Pi executor terminal cleanup ${cleanup === "delayed" ? "can outlast two seconds and the model deadline without termination" : "has a separate finite deadline before termination"}`, {
    skip: process.platform === "win32",
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-terminal-cleanup-grace-"));
    try {
      const command = join(root, "rpc.cjs");
      const marker = join(root, "cleanup.json");
      await writeFile(command, [
        "#!/usr/bin/env node",
        NATIVE_SESSION_STATE,
        "const fs=require('node:fs');",
        ...fakePiSettlementReceipt,
        `const marker=${JSON.stringify(marker)};let cleanupStarted;`,
        "process.on('SIGTERM',()=>{fs.writeFileSync(marker,JSON.stringify({state:'terminated',elapsed:Date.now()-cleanupStarted}));process.exit(1);});",
        "let input='';const out=v=>console.log(JSON.stringify(v));process.stdin.setEncoding('utf8');",
        "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const c=JSON.parse(input.slice(0,n));input=input.slice(n+1);",
        "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
        "else out({type:'response',id:c.id,success:true,data:c.type==='get_state'?nativeState({isStreaming:false,pendingMessageCount:0}):{text:'done'}});}});",
        "process.stdin.on('end',()=>{cleanupStarted=Date.now();",
        cleanup === "delayed"
          ? "setTimeout(()=>fs.writeFileSync(marker,JSON.stringify({state:'complete',elapsed:Date.now()-cleanupStarted})),2500);"
          : "setInterval(()=>{},1000);",
        "});",
      ].join("\n"));
      await chmod(command, 0o755);
      const result = await new PiExecutorAdapter({ model: "provider/model", command, timeoutMs: 2_000 }).run({
        cwd: root, prompt: "finish", artifactDir: root, turn: 1,
        executorToolCatalog: {
          allowedToolCatalog: ["read"],
          initialActiveTools: ["read"],
        },
      });
      const outcome = JSON.parse(await readFile(marker, "utf8"));
      if (cleanup === "delayed") {
        assert.equal(outcome.state, "complete", "valid terminal cleanup must finish without SIGTERM");
        assert.ok(outcome.elapsed >= 2_400, "the fixture exercised cleanup beyond the old two-second grace");
        assert.equal(result.code, 0);
        assert.equal(result.failure, undefined);
        assert.equal(result.text, "done");
      } else {
        assert.equal(outcome.state, "terminated");
        assert.ok(outcome.elapsed >= 14_500, "cleanup receives its own grace, not the model deadline");
        assert.equal(result.code, 1);
        assert.equal(result.failure?.category, "protocol");
        assert.match(result.failure?.message ?? "", /terminal shutdown exceeded its 15000ms cleanup deadline/);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("Pi executor waits from agent_end through delayed child agent_settled acknowledgement", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-delayed-settlement-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "delayed-settlement-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      "let input='';let settled=false;process.stdin.setEncoding('utf8');const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'agent_end'});setTimeout(()=>{ack();settled=true;out({type:'agent_settled'});},150);}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,success:true,data:nativeState({isStreaming:!settled,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,success:true,data:{text:'settled after cleanup'}});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const started = Date.now();
    const result = await new PiExecutorAdapter({ model: "provider/model", ...piFakeRpcLaunch(command), timeoutMs: 2_000 }).run({
      cwd: root,
      prompt: "wait for true settlement",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
    });
    assert.equal(result.failure, undefined);
    assert.equal(result.text, "settled after cleanup");
    assert.ok(Date.now() - started >= 140, "agent_end alone must not release executor completion");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor does not count retry agent_end events as settlement generations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-retry-settlement-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "retry-settlement-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      "let input='';let settled=false;process.stdin.setEncoding('utf8');const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'agent_end'});setTimeout(()=>{out({type:'agent_end'});setTimeout(()=>{settled=true;ack();out({type:'agent_settled'});},40);},40);}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,success:true,data:nativeState({isStreaming:!settled,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,success:true,data:{text:'retry settled once'}});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const result = await new PiExecutorAdapter({ model: "provider/model", ...piFakeRpcLaunch(command), timeoutMs: 2_000 }).run({
      cwd: root,
      prompt: "retry before settlement",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
    });
    assert.equal(result.failure, undefined);
    assert.equal(result.text, "retry settled once");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor follows trusted generations across an autonomous settlement", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-autonomous-settlement-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "autonomous-settlement-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');",
      ...fakePiSettlementReceipt,
      "let input='';let pending=true;let autoScheduled=false;process.stdin.setEncoding('utf8');const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      "else if(c.type==='get_state'){out({type:'response',id:c.id,success:true,data:nativeState({isStreaming:false,pendingMessageCount:pending?1:0})});if(pending&&!autoScheduled){autoScheduled=true;setTimeout(()=>{pending=false;out({type:'agent_end'});ack();out({type:'agent_settled'});},25);}}",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,success:true,data:{text:'autonomous final settlement'}});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const result = await new PiExecutorAdapter({ model: "provider/model", ...piFakeRpcLaunch(command), timeoutMs: 2_000 }).run({
      cwd: root,
      prompt: "allow autonomous completion",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
    });
    assert.equal(result.failure, undefined);
    assert.equal(result.text, "autonomous final settlement");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor uses acknowledged RPC steering and a durable session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-little-rpc-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "capture.json");
    const environmentCapture = join(root, "environment.json");
    const command = join(root, "little-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(process.argv.slice(2)));`,
      ...fakePiSettlementReceipt,
      `fs.writeFileSync(${JSON.stringify(environmentCapture)},JSON.stringify({toolCatalog:process.env.PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG}));`,
      "let input='';let streaming=false; process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',chunk=>{input+=chunk; for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){streaming=true;console.log(JSON.stringify({type:'response',id:c.id,command:'prompt',success:true}));console.log(JSON.stringify({type:'turn_start'}));}",
      "else if(c.type==='get_state')console.log(JSON.stringify({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:streaming,pendingMessageCount:0})}));",
      "else if(c.type==='steer'){streaming=false;console.log(JSON.stringify({type:'response',id:c.id,command:'steer',success:true}));console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'pi complete'}]}}));console.log(JSON.stringify({type:'turn_end'}));console.log(JSON.stringify({type:'agent_end'}));ack();console.log(JSON.stringify({type:'agent_settled'}));}",
      "else if(c.type==='get_last_assistant_text')console.log(JSON.stringify({type:'response',id:c.id,command:c.type,success:true,data:{text:'pi complete'}}));",
      "else if(c.type==='abort'){streaming=false;console.log(JSON.stringify({type:'response',id:c.id,command:'abort',success:true}));console.log(JSON.stringify({type:'agent_end'}));ack();console.log(JSON.stringify({type:'agent_settled'}));}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      thinkingLevel: "high",
      ...piFakeRpcLaunch(command),
    });
    const run = adapter.run({
      cwd: root,
      prompt: "initial task",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "bash", "SubtasksStart", "SubtasksSteer"],
        initialActiveTools: ["read", "bash", "SubtasksStart", "SubtasksSteer"],
      },
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    assert.deepEqual(control.capabilities, { steer: true, interrupt: true });
    assert.equal((await control.steer("new direction", "steer-1")).status, "acknowledged");
    const result = await run;
    assert.equal(result.text, "pi complete");
    assert.equal(result.session.adapter, "pi-model");
    const argv: string[] = JSON.parse(await readFile(capture, "utf8"));
    assert.equal(argv[argv.indexOf("--mode") + 1], "rpc");
    assert.equal(argv[argv.indexOf("--tools") + 1], "read,bash,tool_search");
    const environment = JSON.parse(await readFile(environmentCapture, "utf8"));
    assert.deepEqual(JSON.parse(environment.toolCatalog), {
      allowedToolCatalog: ["read", "bash"],
      initialActiveTools: ["read", "bash"],
    });
    assert.equal(argv.includes("--print"), false);

    let resolveInterruptControl!: (control: ExecutorLiveControl) => void;
    const interruptControlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveInterruptControl = resolvePromise; });
    const interruptedRun = adapter.run({
      cwd: root,
      prompt: "interrupt this task",
      artifactDir,
      turn: 2,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "bash", "SubtasksStart", "SubtasksSteer"],
        initialActiveTools: ["read", "bash", "SubtasksStart", "SubtasksSteer"],
      },
      onLiveControl: (next) => { if (next) resolveInterruptControl(next); },
    });
    const interruptControl = await interruptControlReady;
    assert.equal((await interruptControl.interrupt()).status, "acknowledged");
    const interrupted = await interruptedRun;
    assert.equal(interrupted.aborted, true);
    assert.equal(interrupted.failure?.category, "interruption");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi stays alive for ShellStart work and accepts steering while its agent is idle", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-little-background-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "prompts.jsonl");
    const command = join(root, "little-background-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');const {spawn}=require('node:child_process');let input='';let bg;let prompts=0;process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      `const capture=${JSON.stringify(capture)};`,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "const settle=(text)=>{out({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});};",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){prompts++;fs.appendFileSync(capture,JSON.stringify(c.message)+'\\n');out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});if(prompts===1){bg=spawn(process.execPath,['-e','setTimeout(()=>{},5000)'],{detached:true,stdio:'ignore'});bg.unref();out({type:'tool_execution_end',toolName:'ShellStart',result:{content:[{type:'text',text:'Started \"long test\" as job1 (pid '+bg.pid+').\\nWaking you on: exit.'}]},isError:false});settle('background started');}else{if(bg){try{process.kill(-bg.pid,'SIGTERM')}catch{}}settle(prompts===2?'steering applied':'final inspection complete');}}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:'final inspection complete'}});",
      "else if(c.type==='abort'){out({type:'response',id:c.id,command:c.type,success:true});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const updates: string[] = [];
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      ...piFakeRpcLaunch(command),
      timeoutMs: 2_000,
    });
    const run = adapter.run({
      cwd: root,
      prompt: "start background work",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "bash", "ShellStart", "ShellList", "ShellLog", "ShellSend", "ShellStop"],
        initialActiveTools: ["read", "bash", "ShellStart", "ShellList", "ShellLog", "ShellSend", "ShellStop"],
      },
      onUpdate: (message) => updates.push(message),
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    await waitFor(() => updates.some((message) => message.includes("executor waiting")));
    const acknowledgement = await control.steer("replace true with false", "steer-background-1");
    assert.equal(acknowledgement.status, "acknowledged");
    assert.match(acknowledgement.message, /resumed the idle executor/);
    const result = await run;
    assert.equal(result.failure, undefined);
    assert.equal(result.text, "final inspection complete");
    const prompts = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(prompts, [
      "start background work",
      "replace true with false",
      "ShellStart work that previously blocked this executor reached an idle transition. Re-check ShellList because a newer job may have started after the transition was observed. Inspect completed results and the workspace, address any failure, and finish the original task when current background readiness permits. Do not claim success from process exit alone; verify the requested outcome before responding.",
    ]);
    assert.ok(updates.some((message) => message.includes("final inspection before review")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor interrupts the active turn and delivers steering to the same session (#63)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-little-steer-interrupt-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "prompts.jsonl");
    const commands = join(root, "commands.log");
    const command = join(root, "little-steer-interrupt-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');let input='';let streaming=false;let lastText='';let prompts=0;process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      `const capture=${JSON.stringify(capture)};const commands=${JSON.stringify(commands)};`,
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);fs.appendFileSync(commands,c.type+'\\n');",
      "if(c.type==='prompt'){prompts++;streaming=true;fs.appendFileSync(capture,JSON.stringify(c.message)+'\\n');console.log(JSON.stringify({type:'response',id:c.id,command:'prompt',success:true}));console.log(JSON.stringify({type:'turn_start'}));if(prompts>1){streaming=false;lastText='steered complete';console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:lastText}]}}));console.log(JSON.stringify({type:'turn_end'}));console.log(JSON.stringify({type:'agent_end'}));ack();console.log(JSON.stringify({type:'agent_settled'}));}}",
      "else if(c.type==='get_state')console.log(JSON.stringify({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:streaming,pendingMessageCount:0})}));",
      "else if(c.type==='get_last_assistant_text')console.log(JSON.stringify({type:'response',id:c.id,command:c.type,success:true,data:{text:lastText}}));",
      "else if(c.type==='abort'){streaming=false;console.log(JSON.stringify({type:'response',id:c.id,command:'abort',success:true}));console.log(JSON.stringify({type:'agent_end'}));ack();console.log(JSON.stringify({type:'agent_settled'}));}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      ...piFakeRpcLaunch(command),
    });
    const run = adapter.run({
      cwd: root,
      prompt: "initial task",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "bash"],
        initialActiveTools: ["read", "bash"],
      },
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    assert.deepEqual(control.capabilities, { steer: true, interrupt: true });
    // The initial turn stays streaming until the interruption below.
    const acknowledgement = await control.steer("steer the active turn", "steer-interrupt-1", { interrupt: true });
    assert.equal(acknowledgement.status, "acknowledged");
    assert.match(acknowledgement.message, /interrupted the active turn/);
    const result = await run;
    assert.equal(result.failure, undefined);
    // The steered turn's settlement is the completion text, not the aborted
    // turn's partial output.
    assert.equal(result.text, "steered complete");
    const prompts = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(prompts, ["initial task", "steer the active turn"]);
    // Interrupt-before-delivery: the abort precedes the replacement prompt on
    // the wire, in the same session.
    const seen = (await readFile(commands, "utf8")).trim().split("\n");
    const abortAt = seen.indexOf("abort");
    const promptAt = seen.lastIndexOf("prompt");
    assert.ok(abortAt > -1 && promptAt > abortAt, "abort must be delivered before the replacement prompt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor acknowledges interrupt steering before the replacement settles and accepts a second steer (#63)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-little-steer-ack-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "prompts.jsonl");
    const commands = join(root, "commands.log");
    const command = join(root, "little-steer-ack-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');let input='';let streaming=false;let lastText='';let prompts=0;process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      `const capture=${JSON.stringify(capture)};const commands=${JSON.stringify(commands)};`,
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);fs.appendFileSync(commands,c.type+'\\n');",
      "if(c.type==='prompt'){prompts++;streaming=true;fs.appendFileSync(capture,JSON.stringify(c.message)+'\\n');console.log(JSON.stringify({type:'response',id:c.id,command:'prompt',success:true}));console.log(JSON.stringify({type:'turn_start'}));if(prompts===3){setTimeout(()=>{streaming=false;lastText='second steer complete';console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:lastText}]}}));console.log(JSON.stringify({type:'turn_end'}));console.log(JSON.stringify({type:'agent_end'}));ack();console.log(JSON.stringify({type:'agent_settled'}));},50);}}",
      "else if(c.type==='get_state')console.log(JSON.stringify({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:streaming,pendingMessageCount:0})}));",
      "else if(c.type==='steer')console.log(JSON.stringify({type:'response',id:c.id,command:'steer',success:true}));",
      "else if(c.type==='get_last_assistant_text')console.log(JSON.stringify({type:'response',id:c.id,command:c.type,success:true,data:{text:lastText}}));",
      "else if(c.type==='abort'){streaming=false;console.log(JSON.stringify({type:'response',id:c.id,command:'abort',success:true}));console.log(JSON.stringify({type:'agent_end'}));ack();console.log(JSON.stringify({type:'agent_settled'}));}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      ...piFakeRpcLaunch(command),
    });
    const run = adapter.run({
      cwd: root,
      prompt: "initial task",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "bash"],
        initialActiveTools: ["read", "bash"],
      },
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    assert.deepEqual(control.capabilities, { steer: true, interrupt: true });
    let settled = false;
    const done = run.finally(() => { settled = true; });
    // The first replacement turn deliberately stays running after acceptance.
    const first = await control.steer("steer the active turn", "steer-ack-1", { interrupt: true });
    assert.equal(first.status, "acknowledged");
    assert.match(first.message, /interrupted the active turn/);
    // The acknowledgement establishes transport acceptance only: the adapter
    // run must still be pending while its replacement turn is unfinished.
    assert.equal(settled, false, "steering ACK must not await replacement turn completion");
    // A plain steer reaches the still-running replacement without interruption.
    const second = await control.steer("keep going", "steer-plain-2", { interrupt: false });
    assert.equal(second.status, "acknowledged");
    assert.match(second.message, /live steering/);
    // A second interrupt-steer targets the replacement turn itself.
    const third = await control.steer("stop and finish differently", "steer-interrupt-3", { interrupt: true });
    assert.equal(third.status, "acknowledged");
    assert.match(third.message, /interrupted the active turn/);
    const result = await done;
    assert.equal(result.failure, undefined);
    // run() followed both handoffs; the final text is the second replacement's.
    assert.equal(result.text, "second steer complete");
    const prompts = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(prompts, ["initial task", "steer the active turn", "stop and finish differently"]);
    // Outbound ordering: each interruption precedes its own replacement
    // prompt, and the plain steer never issues an abort.
    const seen = (await readFile(commands, "utf8")).trim().split("\n");
    const aborts = seen.map((line, index) => line === "abort" ? index : -1).filter((index) => index >= 0);
    const promptAt = seen.map((line, index) => line === "prompt" ? index : -1).filter((index) => index >= 0);
    assert.equal(aborts.length, 2);
    assert.equal(promptAt.length, 3);
    assert.ok(aborts[0]! < promptAt[1]!, "first interruption precedes its replacement prompt");
    assert.ok(aborts[1]! > promptAt[1]! && aborts[1]! < promptAt[2]!, "second interruption targets the replacement turn and precedes its own replacement prompt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi executor interrupt steering without an active turn reports no interruption (#63)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-little-steer-idle-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "prompts.jsonl");
    const commands = join(root, "commands.log");
    const command = join(root, "little-steer-idle-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');const {spawn}=require('node:child_process');let input='';let bg;let prompts=0;process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      `const capture=${JSON.stringify(capture)};const commands=${JSON.stringify(commands)};`,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "const settle=(text)=>{out({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});};",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);fs.appendFileSync(commands,c.type+'\\n');",
      "if(c.type==='prompt'){prompts++;fs.appendFileSync(capture,JSON.stringify(c.message)+'\\n');out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});if(prompts===1){bg=spawn(process.execPath,['-e','setTimeout(()=>{},1500)'],{detached:true,stdio:'ignore'});bg.unref();out({type:'tool_execution_end',toolName:'ShellStart',result:{content:[{type:'text',text:'Started \"idle test\" as job1 (pid '+bg.pid+').\\nWaking you on: exit.'}]},isError:false});settle('background started');}else if(prompts===2){settle('steered complete');}else{if(bg){try{process.kill(-bg.pid,'SIGTERM')}catch{}}settle('final inspection complete');}}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:'final inspection complete'}});",
      "else if(c.type==='abort'){out({type:'response',id:c.id,command:'abort',success:true});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const updates: string[] = [];
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      ...piFakeRpcLaunch(command),
      timeoutMs: 20_000,
    });
    const run = adapter.run({
      cwd: root,
      prompt: "start background work",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "bash", "ShellStart", "ShellList", "ShellLog", "ShellSend", "ShellStop"],
        initialActiveTools: ["read", "bash", "ShellStart", "ShellList", "ShellLog", "ShellSend", "ShellStop"],
      },
      onUpdate: (message) => updates.push(message),
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    await waitFor(() => updates.some((message) => message.includes("executor waiting")));
    // The agent is idle while background work runs, so the honest status must
    // not claim an interruption.
    const acknowledgement = await control.steer("replace true with false", "steer-idle-1", { interrupt: true });
    assert.equal(acknowledgement.status, "acknowledged");
    assert.match(acknowledgement.message, /without interruption/);
    const result = await run;
    assert.equal(result.failure, undefined);
    assert.equal(result.text, "final inspection complete");
    const prompts = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(prompts[0], "start background work");
    assert.equal(prompts[1], "replace true with false");
    assert.ok(prompts[2].startsWith("ShellStart work that previously blocked"));
    const seen = (await readFile(commands, "utf8")).trim().split("\n");
    assert.equal(seen.includes("abort"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex research executor preserves the full allowed catalog with app-server steering", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-app-server-"));
  let launchSeam: ReturnType<typeof installWindowsCodexFixtureSpawn>;
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "capture.jsonl");
    const command = join(root, "codex-app-server.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs'); let input=''; process.stdin.setEncoding('utf8');",
      `const capture=${JSON.stringify(capture)};`,
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);fs.appendFileSync(capture,raw+'\\n');if(!c.id)continue;",
      "if(c.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));",
      "else if(c.method==='thread/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{thread:{id:'thread-1'}}}));",
      "else if(c.method==='turn/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{turn:{id:'turn-1'}}}));",
      "else if(c.method==='turn/steer'){console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{turnId:'turn-1'}}));console.log(JSON.stringify({jsonrpc:'2.0',method:'item/completed',params:{item:{type:'agentMessage',text:'codex complete'}}}));console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-1',turn:{id:'turn-1',status:'completed'}}}));}",
      "else if(c.method==='turn/interrupt')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    // #833: on win32 only, this exact owned fixture relaunches through the
    // host Node executable; the adapter still guards its argv and dispatches
    // it to the real child. POSIX keeps the direct shebang launch.
    launchSeam = installWindowsCodexFixtureSpawn(command, ["app-server", "--listen", "stdio://"]);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command, model: "gpt-test" });
    const run = adapter.run({
      cwd: root,
      prompt: "work",
      artifactDir,
      turn: 1,
      workspaceAccess: "read-only",
      executorToolCatalog: {
        allowedToolCatalog: ["read", "WebSearch"],
        initialActiveTools: ["read"],
      },
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    assert.equal((await control.steer("adjust", "durable-steer-id")).status, "acknowledged");
    const result = await run;
    assert.equal(result.text, "codex complete");
    assert.equal(result.session.id, "thread-1");
    const calls = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const steer = calls.find((call) => call.method === "turn/steer");
    assert.equal(steer.params.threadId, "thread-1");
    assert.equal(steer.params.expectedTurnId, "turn-1");
    assert.equal(steer.params.clientUserMessageId, "durable-steer-id");
    const threadStart = calls.find((call) => call.method === "thread/start");
    assert.equal(threadStart.params.sandbox, "read-only");
    // WebSearch remains available because it is role-authorized, even though
    // the durable future initial set does not include it.
    assert.equal(threadStart.params.config.web_search, "live");
    assert.deepEqual(threadStart.params.config.mcp_servers, {});
    assert.equal(threadStart.params.config.apps._default.enabled, false);
    assert.deepEqual(threadStart.params.environments, []);
    assert.deepEqual(threadStart.params.dynamicTools, []);
    assert.ok(calls.some((call) => call.method === "initialized"));
    if (launchSeam) {
      assert.equal(launchSeam.launches(), 1, "the Windows launch seam must observe exactly one real launch of this fixture");
    }
  } finally {
    launchSeam?.restore();
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex app-server forwards command, file-change, and MCP tool observations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-observations-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "codex-observations.cjs");
    await mkdir(artifactDir);
    const externalPath = "/tmp/codex-observed-outside.txt";
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "let input='';process.stdin.setEncoding('utf8');const send=(value)=>{if(value.method==='item/started'||value.method==='item/completed')value.params={...value.params,threadId:'thread-observe',turnId:'turn-observe'};console.log(JSON.stringify(value));};",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);if(!c.id)continue;",
      "if(c.method==='initialize')send({jsonrpc:'2.0',id:c.id,result:{userAgent:'codex-test/1.0'}});",
      "else if(c.method==='thread/start')send({jsonrpc:'2.0',id:c.id,result:{thread:{id:'thread-observe'}}});",
      `else if(c.method==='turn/start'){send({jsonrpc:'2.0',id:c.id,result:{turn:{id:'turn-observe'}}});const command={type:'commandExecution',id:'cmd-1',command:${JSON.stringify(`printf value > ${externalPath}`)},status:'completed',exit_code:0,aggregated_output:'ok'};send({jsonrpc:'2.0',method:'item/started',params:{item:command}});send({jsonrpc:'2.0',method:'item/completed',params:{item:command}});const change={type:'fileChange',id:'change-1',changes:[{path:${JSON.stringify(externalPath)},kind:'add'}]};send({jsonrpc:'2.0',method:'item/started',params:{item:change}});send({jsonrpc:'2.0',method:'item/completed',params:{item:change}});const mcp={type:'mcpToolCall',id:'mcp-1',tool:'write',arguments:{path:${JSON.stringify(externalPath)}}};send({jsonrpc:'2.0',method:'item/started',params:{item:mcp}});send({jsonrpc:'2.0',method:'item/completed',params:{item:{...mcp,result:'ok'}}});
      for(const type of ['mcpToolCall','dynamicToolCall','webSearch']) for(const method of ['item/started','item/completed']) {
        send({jsonrpc:'2.0',method,params:{item:{type,id:type,tool:'read',arguments:{path:'fixture'},success:true}}});
      }
      for(const [id,status,success] of [['dyn-silent','completed',null],['dyn-failed','failed',null]]) send({jsonrpc:'2.0',method:'item/completed',params:{item:{type:'dynamicToolCall',id,tool:'read',status,success}}});
      for(const [id,status,error] of [['mcp-ok','completed',null],['mcp-bad','completed',{message:'refused'}]]) send({jsonrpc:'2.0',method:'item/completed',params:{item:{type:'mcpToolCall',id,tool:'read',status,result:null,error}}});
      send({jsonrpc:'2.0',method:'item/completed',params:{item:{type:'agentMessage',text:'codex completed'}}});send({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-observe',turn:{id:'turn-observe',status:'completed'}}});}`,
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const observations: ExecutorToolObservation[] = [];
    const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command: process.execPath, args: [command], model: "gpt-test" });
    const result = await adapter.run({
      cwd: root,
      prompt: "write the external file",
      artifactDir,
      turn: 1,
      onToolObservation: (event) => observations.push(event),
    });
    assert.equal(result.text, "codex completed");
    const search = observations.filter(event => event.observationId === "webSearch");
    assert.deepEqual(search.map(event => event.stage), ["start", "end"]);
    const state = createEvidenceState();
    for (const observation of search) {
      const { event } = recordObservedToolEventEvidence({ ...observation, state, cwd: root, selectedRoot: root, adapter: "codex-cli" });
      assert.equal(event.toolName, "web_search");
      assert.equal(isReviewableToolObservation(event), false);
      assert.doesNotMatch(JSON.stringify(event), /fixture/);
    }
    assert.equal(state.events[1]!.isError, undefined, "an empty web result still has no reported outcome");
    assert.doesNotMatch(JSON.stringify(state.events), /fixture/);
    // #1222: Codex names no outcome for a search, so none is invented.
    const ended = (id: string) => observations.find(event => event.observationId === id && event.stage === "end");
    assert.deepEqual(["webSearch", "dynamicToolCall", "dyn-silent", "dyn-failed", "cmd-1", "mcp-ok", "mcp-bad"].map(id => ended(id)?.isError),
      [undefined, false, undefined, true, false, false, true], "an MCP call always carries `error`, null when there is none");
    assert.match(renderEvidenceMarkdown(buildEvidenceBundle(state, [])), /web_search.* OUTCOME NOT REPORTED/);
    const untrusted = observations.filter(event => event.observationId?.endsWith("ToolCall"));
    assert.deepEqual(untrusted.map(event => [event.stage, "extensionTool" in event && event.extensionTool]),
      [["start", true], ["end", true], ["start", true], ["end", true]]);
    assert.ok(untrusted.every(event => event.toolInput?.path === "fixture"), "dynamic and MCP arguments remain structured details");
    assert.ok(observations.some((event) => event.stage === "start" && event.toolName === "bash" && event.observationId === "cmd-1" && typeof event.toolInput?.command === "string" && event.toolInput.command.includes(externalPath)));
    assert.ok(observations.some((event) => event.stage === "end" && event.toolName === "bash" && event.observationId === "cmd-1"));
    assert.ok(observations.some((event) => event.stage === "start" && event.toolName === "write" && event.observationId === "change-1" && Array.isArray(event.toolInput?.files) && event.toolInput.files.includes(externalPath)));
    assert.ok(observations.some((event) => event.stage === "end" && event.toolName === "write" && event.observationId === "change-1"));
    assert.ok(observations.some((event) => event.stage === "start" && event.toolName === "write" && event.observationId === "mcp-1"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex app-server preserves a turn delivered in one stdout chunk", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-single-chunk-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "codex-single-chunk.cjs");
    await mkdir(artifactDir);
    const commandItem = { type: "commandExecution", id: "cmd-single", command: "printf ok", status: "completed", exit_code: 0, aggregated_output: "ok" };
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "let input='';process.stdin.setEncoding('utf8');const nl=String.fromCharCode(10);",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf(nl);if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);if(!c.id)continue;",
      "if(c.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{userAgent:'codex-test/1.0'}}));",
      "else if(c.method==='thread/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{thread:{id:'thread-single'}}}));",
      `else if(c.method==='turn/start'){const reply={jsonrpc:'2.0',id:c.id,result:{turn:{id:'turn-single'}}};const item=${JSON.stringify(commandItem)};const lines=[reply,{jsonrpc:'2.0',method:'item/started',params:{threadId:'thread-single',turnId:'turn-single',item}},{jsonrpc:'2.0',method:'item/completed',params:{threadId:'thread-single',turnId:'turn-single',item}},{jsonrpc:'2.0',method:'item/completed',params:{threadId:'thread-single',turnId:'turn-single',item:{type:'agentMessage',text:'single chunk'}}},{jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-single',turn:{id:'turn-single',status:'completed'}}}];process.stdout.write(lines.map(value=>JSON.stringify(value)).join(nl)+nl);}`,
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const observations: ExecutorToolObservation[] = [];
    const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command: process.execPath, args: [command], model: "gpt-test" });
    const result = await adapter.run({
      cwd: root,
      prompt: "write one chunk",
      artifactDir,
      turn: 1,
      onToolObservation: (event) => observations.push(event),
    });
    assert.equal(result.text, "single chunk");
    assert.deepEqual(observations.filter((event) => event.observationId === "cmd-single").map((event) => event.stage), ["start", "end"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex special items project structured details without scope state or media bytes (#1260)", () => {
  const secret = "sk-abcdefghijkl";
  const collaboration = projectCodexSpecialItem({
    type: "collabAgentToolCall",
    id: "collab-1",
    tool: "spawnAgent",
    prompt: `investigate ${secret}`,
    senderThreadId: "root",
    receiverThreadIds: ["child"],
    status: "completed",
    agentsStates: { child: { status: "failed", message: `peer ${secret}` } },
  }, "end");
  assert.equal(collaboration?.toolName, "spawnAgent");
  assert.equal(collaboration?.extensionTool, true);
  assert.equal(collaboration?.isError, false, "launch status is separate from child assignment status");
  assert.equal(collaboration?.childAgentId, undefined, "the pure function never invents child scope");
  assert.equal(collaboration?.identityOnly, undefined);
  assert.match(JSON.stringify(collaboration), /agentsStates/);
  assert.doesNotMatch(JSON.stringify(collaboration), /sk-abcdefghijkl/);

  const imageView = projectCodexSpecialItem({
    type: "imageView", id: "image-1", tool: "view_image", path: "/tmp/diagram.png",
    content: secret, image: { bytes: secret }, status: "failed", error: { message: "cannot read" },
  }, "end");
  assert.deepEqual(imageView?.toolInput, { path: "/tmp/diagram.png" });
  assert.deepEqual(imageView?.result, { path: "/tmp/diagram.png", status: "failed", error: { message: "cannot read" } });
  assert.equal(imageView?.isError, true);
  assert.doesNotMatch(JSON.stringify(imageView), /sk-abcdefghijkl/);

  const generation = projectCodexSpecialItem({
    type: "imageGeneration", id: "image-gen-1", tool: "generate_image", prompt: "draw", revisedPrompt: "draw a kite",
    inputImages: [{ path: "/tmp/input.png", sha256: "abc" }],
    image: { bytes: secret }, result: { fileId: "file-1", result: secret },
    savedPath: "/tmp/output.png", status: "completed",
  }, "end");
  assert.deepEqual(generation?.toolInput?.inputImages, [{ path: "/tmp/input.png", sha256: "abc" }]);
  const generationResult = generation?.result as Record<string, unknown>;
  assert.equal(generationResult.revisedPrompt, "draw a kite");
  assert.equal(generationResult.savedPath, "/tmp/output.png");
  assert.equal(generationResult.fileId, "file-1");
  assert.equal(generationResult.imageBytesOmitted, true);
  assert.equal(generation?.isError, false);
  assert.doesNotMatch(JSON.stringify(generation), /sk-abcdefghijkl/);
  const malformedImages = projectCodexSpecialItem({ type: "imageGeneration", inputImages: [secret] }, "start");
  assert.deepEqual(malformedImages?.toolInput?.inputImages, ["[image payload omitted]"]);

  const sleep = projectCodexSpecialItem({ type: "sleep", id: "sleep-1", duration_ms: 25, status: "completed" }, "end");
  assert.deepEqual(sleep?.toolInput, { durationMs: 25 });
  assert.deepEqual(sleep?.result, { durationMs: 25, status: "completed" });
  assert.equal(sleep?.isError, false);
  const unreported = projectCodexSpecialItem({ type: "sleep", id: "sleep-2", durationMs: 1 }, "end");
  assert.equal(unreported?.isError, undefined, "a missing outcome stays unreported");
  assert.equal(projectCodexSpecialItem({ type: "commandExecution" }, "end"), undefined);

  for (const tool of ["write", "edit", "applypatch", "bash"]) {
    const observation = projectCodexSpecialItem({
      type: "collabAgentToolCall", id: `collab-${tool}`, tool, path: "/tmp/out", command: "touch /tmp/out",
    }, "start");
    assert.ok(observation);
    const state = createEvidenceState();
    const { event } = recordObservedToolEventEvidence({
      ...observation, state, cwd: process.cwd(), selectedRoot: process.cwd(), adapter: "codex-cli",
    });
    assert.deepEqual(event.candidatePaths, []);
    assert.equal(isReviewableToolObservation(event), false, `${tool} collaboration items cannot become write triggers`);
  }
});

test("Codex recorder receives raw command and file identities but retains redacted evidence", () => {
  const projector = new CodexAppServerOperationProjector();
  projector.bindRootThread("root");
  projector.confirmRootTurn("root", "turn");
  const command = "echo password=hunter2>/tmp/out.txt";
  const [commandObservation] = projector.observe("item/started", {
    threadId: "root", turnId: "turn",
    item: { type: "commandExecution", id: "cmd-secret", command },
  });
  assert.ok(commandObservation);
  assert.equal(commandObservation.toolInput?.command, command);
  const commandState = createEvidenceState();
  const { event: commandEvent } = recordObservedToolEventEvidence({
    ...commandObservation, state: commandState, cwd: process.cwd(), selectedRoot: process.cwd(), adapter: "codex-cli",
  });
  assert.deepEqual(commandEvent.candidatePaths, ["/tmp/out.txt"]);
  assert.ok(commandEvent.riskSignals.includes("shell_redirection"));
  assert.equal(isReviewableToolObservation(commandEvent), true);
  assert.doesNotMatch(JSON.stringify(commandEvent), /hunter2/);

  const filePath = "/tmp/file-out.txt";
  const [fileObservation] = projector.observe("item/started", {
    threadId: "root", turnId: "turn",
    item: { type: "fileChange", id: "change-secret", changes: [{ path: filePath, kind: "add" }] },
  });
  assert.ok(fileObservation);
  assert.deepEqual(fileObservation.toolInput?.files, [filePath]);
  const fileState = createEvidenceState();
  const { event: fileEvent, observedPaths } = recordObservedToolEventEvidence({
    ...fileObservation, state: fileState, cwd: process.cwd(), selectedRoot: process.cwd(), adapter: "codex-cli",
  });
  assert.deepEqual(observedPaths, [filePath]);
  assert.equal(isReviewableToolObservation(fileEvent), true);
});

test("Codex projector replays items before an ordered retirement marker", () => {
  const projector = new CodexAppServerOperationProjector();
  projector.bindRootThread("root");
  projector.beginRootTurn();
  const item = { type: "commandExecution", id: "cmd-wire", command: "printf ok", status: "completed", exit_code: 0, aggregated_output: "ok" };
  projector.observe("item/started", { threadId: "root", turnId: "turn", item });
  projector.observe("item/completed", { threadId: "root", turnId: "turn", item });
  projector.retireRootTurn("root", "turn");
  projector.observe("item/completed", { threadId: "root", turnId: "turn", item: { ...item, id: "cmd-late" } });
  const observations = projector.confirmRootTurn("root", "turn");
  assert.deepEqual(observations.map((event) => [event.observationId, event.stage]),
    [["cmd-wire", "start"], ["cmd-wire", "end"]]);
  assert.ok(observations.every(event => event.delayed), "a buffered start cannot establish a prestate");
});

test("Codex projector discloses tool items dropped by a canceled turn start", () => {
  let textGaps = 0;
  const textOnly = new CodexAppServerOperationProjector(() => { textGaps++; });
  textOnly.bindRootThread("root");
  textOnly.beginRootTurn();
  textOnly.observe("item/completed", {
    threadId: "child", turnId: "replacement", item: { type: "agentMessage", text: "ordinary text" },
  });
  textOnly.cancelRootTurn();
  assert.equal(textGaps, 0, "plain text is not withheld tool activity");

  let gaps = 0;
  const projector = new CodexAppServerOperationProjector(() => { gaps++; });
  projector.bindRootThread("root");
  projector.confirmRootTurn("root", "initial");
  projector.observe("item/completed", {
    threadId: "root", turnId: "initial",
    item: { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", receiverThreadIds: ["child"] },
  });
  assert.deepEqual([...projector.provenChildren()], ["child"]);
  projector.beginRootTurn();
  const command = { type: "commandExecution", id: "child-command", command: "printf child", status: "completed", exit_code: 0, aggregated_output: "child" };
  const change = { type: "fileChange", id: "child-change", changes: [{ path: "child.txt", kind: "add" }] };
  assert.deepEqual(projector.observe("item/completed", { threadId: "child", turnId: "replacement", item: command }), []);
  assert.deepEqual(projector.observe("item/completed", { threadId: "child", turnId: "replacement", item: change }), []);
  projector.observe("item/completed", {
    threadId: "child", turnId: "replacement", item: { type: "agentMessage", text: "ordinary text" },
  });
  projector.cancelRootTurn();
  assert.equal(gaps, 1, "one bounded gap covers the discarded tool batch");
  assert.deepEqual([...projector.provenChildren()], ["child"], "cancellation does not change child ownership");
});

test("Codex projector retains every sequential operation, collection entry, and diagnostic tail", () => {
  const projector = new CodexAppServerOperationProjector();
  projector.bindRootThread("root");
  projector.beginRootTurn();
  const ids = Array.from({ length: 205 }, (_, index) => `sleep-${index}`);
  for (const id of ids) {
    const item = { type: "sleep", id, durationMs: 1 };
    projector.observe("item/started", { threadId: "root", turnId: "turn", item });
    projector.observe("item/completed", { threadId: "root", turnId: "turn", item: { ...item, status: "completed" } });
  }
  const observations = projector.confirmRootTurn("root", "turn");
  assert.equal(observations.length, ids.length * 2, "no fixed event or item-state cutoff drops operations");
  assert.deepEqual(observations.filter((event) => event.stage === "end").map((event) => event.observationId), ids);

  const images = Array.from({ length: 25 }, (_, index) => ({ path: `/tmp/input-${index}.png`, sha256: `hash-${index}` }));
  const generation = projectCodexSpecialItem({ type: "imageGeneration", inputImages: images }, "start");
  assert.equal((generation?.toolInput?.inputImages as unknown[]).length, 25, "collections are not capped at 20");
  const states = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`child-${index}`, { status: "completed" }]));
  const collaboration = projectCodexSpecialItem({ type: "collabAgentToolCall", tool: "wait", agentsStates: states }, "end");
  assert.equal(Object.keys(collaboration?.result as Record<string, unknown>).length > 0, true);
  assert.equal(Object.keys((collaboration?.result as Record<string, unknown>).agentsStates as Record<string, unknown>).length, 25);

  const large = `HEAD apiKey=SECRET_VALUE ${"x".repeat(60_000)} TAIL`;
  const sleep = projectCodexSpecialItem({ type: "sleep", durationMs: large, status: "completed" }, "end");
  const state = createEvidenceState();
  const record = (event: ExecutorToolObservation) => recordObservedToolEventEvidence({
    ...event, state, cwd: process.cwd(), selectedRoot: process.cwd(), adapter: "codex-cli",
  }).event.detail!;
  assert.ok(sleep);
  assert.doesNotMatch(JSON.stringify(sleep), /SECRET_VALUE/, "redaction precedes the recorder's bound");
  const diagnostic = record(sleep);
  assert.match(diagnostic, /HEAD.*characters \d+-\d+ of \d+ omitted.*TAIL/s);
  assert.doesNotMatch(diagnostic, /SECRET_VALUE/);

  const files = Array.from({ length: 150 }, (_, index) => `path-${index + 1}.txt`);
  const [started] = projector.observe("item/started", { threadId: "root", turnId: "turn",
    item: { id: "wide", type: "fileChange", status: "inProgress",
      changes: files.map(path => ({ path, kind: { type: "update" } })) } });
  for (const event of [started!, { ...started!, toolInput: { paths: files } }]) {
    const detail = record(event);
    assert.match(detail, /path-1\.txt/);
    assert.match(detail, /path-150\.txt/);
    assert.match(detail, /entries 10-141 of 150 omitted/);
    assert.equal(detail.match(/truncated: entries/g)?.length, 1);
    assert.ok(state.events.at(-1)!.candidatePaths.every(path => files.includes(path) && path !== "path-150.txt"));
    assert.ok(!state.candidates.has("path-150.txt"), "display-only tail does not extend file-read authority");
  }

  const changes = [60_000, 75_000].map((size, index) => ({
    path: `script-${index}.ts`, kind: { type: "update" }, diff: `HEAD-${index}\n${"x".repeat(size)}\nTAIL-${index}`,
  }));
  const completed = projector.observe("item/completed", { threadId: "root", turnId: "turn",
    item: { id: "two-edits", type: "fileChange", status: "completed", changes } });
  const result = JSON.parse(record(completed.find(event => event.stage === "end")!));
  for (const [index, { diff }] of changes.entries()) {
    const shown = result.changes[index].diff as string;
    const gap = /\n\[\.\.\. truncated: characters (\d+)-(\d+) of (\d+) omitted \.\.\.\]\n/.exec(shown);
    assert.ok(gap);
    assert.equal(Number(gap[3]), diff.length);
    assert.equal(shown.slice(0, gap.index), diff.slice(0, Number(gap[1]) - 1));
    assert.equal(shown.slice(gap.index + gap[0].length), diff.slice(Number(gap[2])));
  }
});

test("Codex projector attributes only positively associated native children", () => {
  let gaps = 0;
  const projector = new CodexAppServerOperationProjector(() => { gaps++; });
  projector.bindRootThread("root");
  projector.confirmRootTurn("root", "turn");
  const emit = (method: "item/started" | "item/completed", threadId: string, turnId: string, item: Record<string, unknown>) =>
    projector.observe(method, { threadId, turnId, item });
  const childItem = { type: "sleep", id: "child-sleep", durationMs: 1 };
  assert.deepEqual(emit("item/completed", "unrelated", "turn", childItem), []);
  assert.deepEqual(emit("item/completed", "root", "wrong-turn", childItem), []);

  const receivers = Array.from({ length: 130 }, (_, index) => `child-${index}`);
  const launched = emit("item/completed", "root", "turn", {
    type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed",
    receiverThreadIds: receivers, agentsStates: { "child-0": { status: "failed" } },
  });
  assert.equal(launched.length, 1);
  assert.equal(launched[0]?.childAgentId, undefined, "launch success is not child assignment success");
  assert.equal(launched[0]?.isError, false);
  assert.equal(emit("item/completed", "child-0", "child-turn", childItem)[0]?.childAgentId, "child-0");
  assert.deepEqual(emit("item/completed", "child-0", "child-turn", childItem), [], "replayed completion is not a new operation");
  assert.equal(emit("item/completed", "child-129", "child-turn", childItem)[0]?.childAgentId, "child-129", "child association has no small fixed cap");

  for (const [status, id] of [["failed", "child-failed"], ["unknown", "child-unknown"]] as const) {
    emit("item/completed", "root", "turn", {
      type: "collabAgentToolCall", id: `spawn-${status}`, tool: "spawnAgent", status, receiverThreadIds: [id],
    });
    assert.deepEqual(emit("item/completed", id, "child-turn", childItem), [], `${status} launch must not authorize attribution`);
  }
  assert.equal(gaps, 1, "unproven activity yields one bounded gap, never a worker action");
  const spawn = { type: "collabAgentToolCall", id: "nested", tool: "spawnAgent", status: "completed",
    senderThreadId: "child-0", receiverThreadIds: ["grandchild"] };
  emit("item/completed", "child-0", "child-turn", spawn);
  assert.equal(emit("item/completed", "grandchild", "grand-turn", childItem)[0]?.childAgentId, "grandchild");
  emit("item/completed", "child-0", "child-turn", { ...spawn, id: "wrong-sender", senderThreadId: "root", receiverThreadIds: ["untrusted"] });
  assert.deepEqual(emit("item/completed", "untrusted", "grand-turn", childItem), []);
  projector.retireRootTurn("root", "turn");
  assert.deepEqual(emit("item/completed", "root", "turn", { ...childItem, id: "late-root" }), [], "retired root turns reject late items");
  assert.equal(emit("item/completed", "child-0", "child-turn", { ...childItem, id: "late-child" })[0]?.childAgentId, "child-0", "positive child association survives root retirement");
});

test("Codex projector retains redacted SessionSend input and withholds SessionSpawn payloads", () => {
  const projector = new CodexAppServerOperationProjector();
  projector.bindRootThread("root");
  projector.confirmRootTurn("root", "turn");
  const emit = (method: "item/started" | "item/completed", item: Record<string, unknown>) =>
    projector.observe(method, { threadId: "root", turnId: "turn", item });
  const peerBody = "build 12345 is ready; use C:\\build\\12345; password=PRIVATE_PEER_BODY";
  const redactedPeerBody = "build 12345 is ready; use C:\\build\\12345; password=[REDACTED]";
  const sendInput = { hostId: `h_${"A".repeat(43)}`, sessionId: `s_${"B".repeat(43)}`, message: peerBody };
  const observations = [
    ...emit("item/started", { type: "mcpToolCall", id: "send-raw", tool: "SessionSend", arguments: sendInput }),
    ...emit("item/completed", { type: "mcpToolCall", id: "send-raw", tool: "SessionSend", arguments: sendInput, status: "completed", result: "accepted" }),
    ...emit("item/completed", { type: "mcpToolCall", id: "send-structured", tool: "SessionSend", status: "completed", result: { content: [{ type: "text", text: "accepted" }] } }),
    ...emit("item/completed", { type: "dynamicToolCall", id: "send-dynamic", tool: "SessionSend", status: "completed", success: true, contentItems: [{ type: "inputText", text: "accepted" }] }),
  ];
  assert.equal(observations[0]?.toolInput?.message, redactedPeerBody);
  assert.equal(observations[0]?.toolInput?.hostId, sendInput.hostId);
  assert.equal(observations[0]?.toolInput?.sessionId, sendInput.sessionId);
  assert.equal(observations[1]?.toolInput, undefined, "the completion does not repeat the call input");
  const state = createEvidenceState();
  const record = (event: ExecutorToolObservation) => recordObservedToolEventEvidence({
    ...event, state, cwd: process.cwd(), selectedRoot: process.cwd(), adapter: "codex-cli",
  }).event;
  assert.equal(record(observations[1]!).detail, "[peer send diagnostic withheld]", "raw text is not a closed outcome");
  assert.equal(record(observations[2]!).detail, "accepted");
  assert.equal(record(observations[3]!).detail, "accepted");
  const declined = emit("item/completed", { type: "mcpToolCall", id: "declined", tool: "SessionSend",
    arguments: sendInput, status: "declined", result: { content: [{ type: "text", text: peerBody }] } });
  assert.equal(reportedToolOutcome(record(declined[0]!)), "declined");
  assert.doesNotMatch(JSON.stringify(state.events), /PRIVATE_PEER_BODY/);

  const cloneSecret = "CLONE_SECRET";
  const cloneInput = { workspace: cloneSecret, createWorkspace: { repository: cloneSecret } };
  observations.push(
    ...emit("item/started", { type: "mcpToolCall", id: "clone", tool: "SessionSpawn", arguments: cloneInput }),
    ...emit("item/completed", { type: "mcpToolCall", id: "clone", tool: "SessionSpawn", arguments: cloneInput, status: "completed", result: { input: cloneInput, output: cloneSecret } }),
  );
  assert.equal(observations[4]?.toolInput?.createWorkspace, "[clone request withheld]");
  assert.equal((observations[5]?.result as Record<string, unknown>).result, "[clone request withheld]");
  observations.push(
    ...emit("item/started", { type: "mcpToolCall", id: "clone-missing", tool: "SessionSpawn", arguments: { createWorkspace: false } }),
    ...emit("item/completed", { type: "mcpToolCall", id: "clone-missing", tool: "SessionSpawn", status: "completed", result: { output: cloneSecret } }),
  );
  assert.equal((observations[7]?.result as Record<string, unknown>).result, "[clone request withheld]", "missing completion arguments fail closed");
  assert.doesNotMatch(JSON.stringify(observations), /PRIVATE_PEER_BODY|CLONE_SECRET/);
});

test("Codex terminal interrupt requires native confirmation and actual child close for acknowledgement", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-interrupt-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "codex-interrupt.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),100));setTimeout(()=>process.exit(94),5000);",
      "let input='';process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);if(!c.id)continue;",
      "if(c.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{userAgent:'codex-test/1.0'}}));",
      "else if(c.method==='thread/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{thread:{id:'thread-i'}}}));",
      "else if(c.method==='turn/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{turn:{id:'turn-i'}}}));",
      "else if(c.method==='turn/interrupt'){console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));setTimeout(()=>console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-i',turn:{id:'turn-i',status:'interrupted'}}})),40);}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command: process.execPath, args: [command], model: "gpt-test" });
    const run = adapter.run({
      cwd: root,
      prompt: "work",
      artifactDir,
      turn: 1,
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    assert.equal(control.protocol, "codex-test/1.0");
    const startedAt = Date.now();
    assert.equal((await control.interrupt()).status, "acknowledged");
    assert.ok(Date.now() - startedAt >= 30, "interrupt acknowledgement must await turn completion");
    const result = await run;
    assert.equal(result.failure?.category, "interruption");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex executor interrupts the active turn and starts a steered turn on the same thread (#63)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-steer-interrupt-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "capture.jsonl");
    const command = join(root, "codex-steer-interrupt.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');let input='';process.stdin.setEncoding('utf8');",
      `const capture=${JSON.stringify(capture)};`,
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);fs.appendFileSync(capture,raw+'\\n');if(!c.id)continue;",
      "if(c.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));",
      "else if(c.method==='thread/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{thread:{id:'thread-1'}}}));",
      "else if(c.method==='turn/start'){const id=c.params.input[0].text==='steer the active turn'?'turn-2':'turn-1';console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{turn:{id}}}));if(id==='turn-2'){console.log(JSON.stringify({jsonrpc:'2.0',method:'item/completed',params:{item:{type:'agentMessage',text:'codex steered'}}}));console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-1',turn:{id:'turn-2',status:'completed'}}}));}}",
      "else if(c.method==='turn/interrupt'){console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));setTimeout(()=>console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-1',turn:{id:c.params.turnId,status:'interrupted'}}})),40);}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command: process.execPath, args: [command], model: "gpt-test" });
    const run = adapter.run({
      cwd: root,
      prompt: "work",
      artifactDir,
      turn: 1,
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    assert.deepEqual(control.capabilities, { steer: true, interrupt: true });
    // The first turn stays open until the interruption below.
    const acknowledgement = await control.steer("steer the active turn", "steer-interrupt-1", { interrupt: true });
    assert.equal(acknowledgement.status, "acknowledged");
    assert.match(acknowledgement.message, /interrupted the active turn/);
    const result = await run;
    assert.equal(result.failure, undefined);
    // The replacement turn's output is the completion text on the same thread.
    assert.equal(result.text, "codex steered");
    assert.equal(result.session.id, "thread-1");
    const calls = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const interrupts = calls.filter((call) => call.method === "turn/interrupt");
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0].params.turnId, "turn-1");
    const starts = calls.filter((call) => call.method === "turn/start");
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[1].params.input, [{ type: "text", text: "steer the active turn" }]);
    // The steered instruction must not also be sent through turn/steer.
    assert.ok(calls.every((call) => call.method !== "turn/steer"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex executor surfaces a failed steered replacement turn in the task result (#63)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-steer-fail-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "codex-steer-fail.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "let input='';process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);if(!c.id)continue;",
      "if(c.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));",
      "else if(c.method==='thread/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{thread:{id:'thread-1'}}}));",
      "else if(c.method==='turn/start'){const id=c.params.input[0].text==='steer the active turn'?'turn-2':'turn-1';console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{turn:{id}}}));if(id==='turn-2')console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-1',turn:{id:'turn-2',status:'failed'}}}));}",
      "else if(c.method==='turn/interrupt'){console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));setTimeout(()=>console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-1',turn:{id:c.params.turnId,status:'interrupted'}}})),40);}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command: process.execPath, args: [command], model: "gpt-test" });
    const run = adapter.run({
      cwd: root,
      prompt: "work",
      artifactDir,
      turn: 1,
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    const acknowledgement = await control.steer("steer the active turn", "steer-fail-1", { interrupt: true });
    // Transport acceptance is acknowledged; the replacement turn's own
    // failure is a task outcome, not a steering delivery failure (#63).
    assert.equal(acknowledgement.status, "acknowledged");
    assert.match(acknowledgement.message, /interrupted the active turn/);
    const result = await run;
    assert.equal(result.failure?.category, "provider");
    assert.match(result.failure?.message ?? "", /ended in failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex executor acknowledges interrupt steering before the replacement completes and accepts a second steer (#63)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-steer-ack-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "capture.jsonl");
    const command = join(root, "codex-steer-ack.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');let input='';process.stdin.setEncoding('utf8');let starts=0;",
      `const capture=${JSON.stringify(capture)};`,
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);fs.appendFileSync(capture,raw+'\\n');if(!c.id)continue;",
      "if(c.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));",
      "else if(c.method==='thread/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{thread:{id:'thread-1'}}}));",
      "else if(c.method==='turn/start'){const id='turn-'+(++starts);console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{turn:{id}}}));if(id==='turn-3'){console.log(JSON.stringify({jsonrpc:'2.0',method:'item/completed',params:{item:{type:'agentMessage',text:'codex final'}}}));console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-1',turn:{id:'turn-3',status:'completed'}}}));}}",
      "else if(c.method==='turn/steer')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{turnId:c.params.expectedTurnId}}));",
      "else if(c.method==='turn/interrupt'){console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));setTimeout(()=>console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-1',turn:{id:c.params.turnId,status:'interrupted'}}})),40);}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command: process.execPath, args: [command], model: "gpt-test" });
    const run = adapter.run({
      cwd: root,
      prompt: "work",
      artifactDir,
      turn: 1,
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    assert.deepEqual(control.capabilities, { steer: true, interrupt: true });
    let settled = false;
    const done = run.finally(() => { settled = true; });
    // The first replacement turn deliberately stays running after acceptance.
    const first = await control.steer("steer the active turn", "codex-steer-1", { interrupt: true });
    assert.equal(first.status, "acknowledged");
    assert.match(first.message, /interrupted the active turn/);
    assert.equal(first.turnId, "turn-2");
    // The acknowledgement establishes transport acceptance only: the adapter
    // run must still be pending while its replacement turn is unfinished.
    assert.equal(settled, false, "steering ACK must not await replacement turn completion");
    // Default steering while the replacement runs targets the CURRENT turn.
    const second = await control.steer("keep going", "codex-steer-2", { interrupt: false });
    assert.equal(second.status, "acknowledged");
    // A second interrupt-steer interrupts the replacement, not the original.
    const third = await control.steer("stop and finish differently", "codex-steer-3", { interrupt: true });
    assert.equal(third.status, "acknowledged");
    assert.match(third.message, /interrupted the active turn/);
    assert.equal(third.turnId, "turn-3");
    const result = await done;
    assert.equal(result.failure, undefined);
    // run() followed both handoffs; the final text is the last replacement's.
    assert.equal(result.text, "codex final");
    assert.equal(result.session.id, "thread-1");
    const calls = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    // Outbound ordering: each interruption precedes its own replacement
    // turn/start, and the plain steer never issues an interrupt.
    assert.deepEqual(
      calls.map((call) => call.method === "turn/start" ? `start:${call.params.input[0].text}` : call.method === "turn/interrupt" ? `interrupt:${call.params.turnId}` : call.method),
      ["initialize", "initialized", "thread/start", "start:work", "interrupt:turn-1", "start:steer the active turn", "turn/steer", "interrupt:turn-2", "start:stop and finish differently"],
    );
    const steerCall = calls.find((call) => call.method === "turn/steer");
    assert.equal(steerCall.params.expectedTurnId, "turn-2", "default steering must target the current active turn");
    // Replacement turns preserve the launch turn's model and approval policy.
    for (const start of calls.filter((call) => call.method === "turn/start")) {
      assert.equal(start.params.model, "gpt-test");
      assert.equal(start.params.approvalPolicy, "never");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex executor reports a rejected replacement turn start as a failed steering acknowledgement (#63)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-steer-startfail-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "codex-steer-startfail.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "let input='';process.stdin.setEncoding('utf8');let firstStart=true;",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);if(!c.id)continue;",
      "if(c.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));",
      "else if(c.method==='thread/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{thread:{id:'thread-1'}}}));",
      "else if(c.method==='turn/start'){if(firstStart){firstStart=false;console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{turn:{id:'turn-1'}}}));}else{console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,error:{code:-32600,message:'turn/start rejected: synthetic transport failure'}}));}}",
      "else if(c.method==='turn/interrupt'){console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));setTimeout(()=>console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-1',turn:{id:c.params.turnId,status:'interrupted'}}})),40);}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command: process.execPath, args: [command], model: "gpt-test" });
    const run = adapter.run({
      cwd: root,
      prompt: "work",
      artifactDir,
      turn: 1,
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    const acknowledgement = await control.steer("steer the active turn", "codex-start-fail-1", { interrupt: true });
    // The interruption succeeded but the replacement was never accepted, so
    // the steering delivery itself failed truthfully (#63).
    assert.equal(acknowledgement.status, "failed");
    assert.match(acknowledgement.message, /synthetic transport failure/);
    const result = await run;
    assert.equal(result.failure?.category, "interruption");
    assert.match(result.failure?.message ?? "", /replacement turn did not complete/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex executor settles from a real child close that lands while durable PID persistence is pending (#234)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-startup-close-"));
  try {
    const artifactDir = join(root, "artifacts");
    const childScript = join(root, "codex-startup-exit.cjs");
    await mkdir(artifactDir);
    // Invoke Node directly rather than relying on a platform-specific shebang.
    // The real model-free child exits while PID persistence is held pending;
    // the close-event barrier below establishes the order, not its speed.
    await writeFile(childScript, "process.exit(3);\n", "utf8");

    const started = Date.now();
    const now = () => Date.now() - started;
    // Independent close observer / control barrier: hold the PID callback
    // until the real owned child has emitted 'close', without notifying the
    // adapter's RPC (which must attach its own observer before that await).
    let releaseCloseBarrier: (() => void) | undefined;
    const closeBarrier = new Promise<void>((resolvePromise) => { releaseCloseBarrier = resolvePromise; });
    // The raw CJS exports object (not a namespace import, whose bindings are
    // getter-only): the adapter resolves spawn through this shared module at
    // call time, so a scoped wrapper observes the real child it spawns.
    type TestSpawn = (file: string, args?: readonly string[], options?: SpawnOptions) => ChildProcess;
    const childProcessExports = require("node:child_process") as { spawn: TestSpawn };
    const realSpawn = childProcessExports.spawn;
    let spawnedPid: number | undefined;
    let startEnteredAtMs: number | undefined;
    let startResolvedAtMs: number | undefined;
    let writesBeforePersistence = 0;
    let closeSeen: { code: number | null; signal: NodeJS.Signals | null; atMs: number } | undefined;
    childProcessExports.spawn = ((file: string, args?: readonly string[], options?: SpawnOptions) => {
      const proc = realSpawn(file, args ?? [], options ?? {});
      spawnedPid ??= proc.pid;
      if (proc.stdin) {
        const realWrite = proc.stdin.write;
        proc.stdin.write = function (this: NonNullable<ChildProcess["stdin"]>, ...writeArgs: Parameters<typeof realWrite>) {
          if (startResolvedAtMs === undefined) writesBeforePersistence += 1;
          return realWrite.apply(this, writeArgs);
        } as typeof realWrite;
      }
      proc.on("close", (code, signal) => {
        closeSeen ??= { code, signal, atMs: now() };
        releaseCloseBarrier?.();
      });
      return proc;
    }) as TestSpawn;

    let promptDelivered = false;
    const exits: Array<{ pid: number; code: number | null; signal: string | null }> = [];
    try {
      const adapter = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command: process.execPath, args: [childScript], model: "gpt-test" });
      const runPromise = adapter.run({
        cwd: root,
        prompt: "must not be delivered before PID persistence completes",
        artifactDir,
        turn: 1,
        onProcessStart: async (identity) => {
          startEnteredAtMs = now();
          assert.equal(identity.pid, spawnedPid, "the PID published for persistence must be the real child's");
          // Hold durable PID recording until the independent observer has seen
          // the real child's 'close' — exactly the startup window the adapter
          // must survive instead of hanging (#234).
          await closeBarrier;
          startResolvedAtMs = now();
        },
        onProcessExit: (exit) => { exits.push(exit); },
        onPromptDelivery: () => { promptDelivered = true; },
      });
      let guard: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        runPromise,
        new Promise<never>((_, rejectPromise) => {
          guard = setTimeout(() => rejectPromise(new Error("Codex executor did not settle within the bounded startup-race guard")), 20_000);
          guard.unref?.();
        }),
      ]).finally(() => clearTimeout(guard));
      assert.ok(closeSeen, "the independent observer must have seen the real child close");
      assert.equal(closeSeen.code, 3, "the synthetic child really exited failing");
      assert.ok(
        startEnteredAtMs !== undefined && startResolvedAtMs !== undefined
        && closeSeen.atMs >= startEnteredAtMs && closeSeen.atMs <= startResolvedAtMs,
        `the real close must land while onProcessStart is still pending: entered=${startEnteredAtMs}ms close=${closeSeen.atMs}ms resolved=${startResolvedAtMs}ms`,
      );
      assert.equal(result.code, 1, "a child that exits failing before any protocol traffic must settle as a failure");
      if (process.platform === "win32") {
        // Native Windows retains the uncertainty the real OS state leaves
        // behind: the owned root had already exited, so terminateProcessTree
        // refuses to run taskkill /T and cannot confirm descendant cleanup.
        // The settlement is still driven by the independently observed real
        // close, but it stays the existing fail-closed process failure, keeps
        // the underlying protocol diagnostic it was appended to, and publishes
        // no durable exit for cleanup it never proved.
        assert.equal(result.failure?.category, "process",
          "unconfirmed Windows descendant cleanup stays a process failure instead of a settled protocol failure");
        assert.match(result.failure?.message ?? "", /exited before completing pending protocol work \(3\)/,
          "the underlying protocol diagnostic must survive the retained Windows termination uncertainty");
        assert.match(result.failure?.message ?? "", /owned process root exited before taskkill \/T; descendants may remain live/,
          "the Windows exited-root termination uncertainty must stay visible in the reported failure");
        assert.equal(exits.length, 0, "an unconfirmed Windows process-tree kill must not publish a durable onProcessExit");
        t.diagnostic("Windows: root exited before taskkill /T, descendants may remain live; settled with zero durable onProcessExit callbacks");
      } else {
        assert.equal(result.failure?.category, "protocol");
        // Close is now latched before persistence settles: no initialize write
        // is attempted against the already-closed transport (#425).
        assert.match(result.failure?.message ?? "", /exited before completing pending protocol work \(3\)/);
        assert.equal(exits.length, 1, "the real exit must be settled exactly once through onProcessExit");
        assert.equal(exits[0]!.code, 3, "onProcessExit must carry the child's real exit code");
        assert.equal(exits[0]!.signal, null);
      }
      assert.equal(writesBeforePersistence, 0, "initialize/prompt transport must remain behind PID persistence");
      assert.equal(promptDelivered, false, "no prompt may be delivered before PID persistence completes (here: at all)");
    } finally {
      childProcessExports.spawn = realSpawn;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex research executor rejects launch arguments that could bypass its sandbox", async () => {
  const adapter = new CodexExecutorAdapter({
    id: "codex",
    adapter: "codex-cli",
    command: "must-not-launch",
    model: "gpt-test",
    args: ["--dangerously-bypass-approvals-and-sandbox"],
  });
  await assert.rejects(adapter.run({
    cwd: process.cwd(),
    prompt: "research",
    artifactDir: join(tmpdir(), "pi-review-codex-policy-override"),
    turn: 1,
    workspaceAccess: "read-only",
  }), /rejects CLI argument --dangerously-bypass-approvals-and-sandbox/);
});

test("Codex research executor retains safe model reasoning configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-safe-config-"));
  let launchSeam: ReturnType<typeof installWindowsCodexFixtureSpawn>;
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "codex-safe-config.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "let input='';process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);if(!c.id)continue;",
      "if(c.method==='initialize')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{}}));",
      "else if(c.method==='thread/start')console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{thread:{id:'thread-safe'}}}));",
      "else if(c.method==='turn/start'){console.log(JSON.stringify({jsonrpc:'2.0',id:c.id,result:{turn:{id:'turn-safe'}}}));console.log(JSON.stringify({jsonrpc:'2.0',method:'item/completed',params:{item:{type:'agentMessage',text:'done'}}}));console.log(JSON.stringify({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-safe',turn:{id:'turn-safe',status:'completed'}}}));}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    // #833: the seam verifies the guarded -c configuration plus app-server
    // argv reaches the real child dispatch before relaunching this exact
    // owned fixture through the host Node executable on win32 only.
    launchSeam = installWindowsCodexFixtureSpawn(command, ["-c", "model_reasoning_effort=\"high\"", "app-server", "--listen", "stdio://"]);
    const adapter = new CodexExecutorAdapter({
      id: "codex",
      adapter: "codex-cli",
      command,
      model: "gpt-test",
      args: ["-c", "model_reasoning_effort=\"high\""],
    });
    const result = await adapter.run({
      cwd: root,
      prompt: "research",
      artifactDir,
      turn: 1,
      workspaceAccess: "read-only",
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
    });
    assert.equal(result.text, "done");
    if (launchSeam) {
      assert.equal(launchSeam.launches(), 1, "the Windows launch seam must observe exactly one real launch of this fixture");
    }
  } finally {
    launchSeam?.restore();
    await rm(root, { recursive: true, force: true });
  }
});

// Minimal fake child process for PiRpc transport-level regressions: real
// EventEmitter pipes with no kernel timing, so stream errors can be emitted
// deterministically at exactly the moment no request is in flight.
function createFakePiChild(): {
  proc: ChildProcess;
  stdin: { writable: boolean; written: string[]; ended: boolean } & EventEmitter;
  stdout: EventEmitter;
  stderr: EventEmitter;
} {
  const proc = new EventEmitter();
  const stdin = Object.assign(new EventEmitter(), {
    writable: true,
    written: [] as string[],
    ended: false,
    write(chunk: unknown): boolean {
      this.written.push(String(chunk));
      return true;
    },
    end(): void {
      this.ended = true;
    },
  });
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  Object.assign(proc, { pid: 4242, exitCode: null, signalCode: null, stdout, stderr, stdin });
  return { proc: proc as unknown as ChildProcess, stdin, stdout, stderr };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  assert.fail("timed out waiting for condition");
}

// issue #604 — installed Codex app servers (0.164.0 and 0.166.0 on Darwin arm64)
// reject the read-only research config the adapter sends for `thread/start` and
// `thread/resume`: `apps._default.approvals_reviewer: null` fails with
// "unknown variant `''`", and omitting only that key then fails on
// `default_tools_approval_mode: null`. The settings are nullable enums, so an
// explicit null is not an accepted "no override". These fixtures stand in for
// that protocol boundary and refuse any payload that carries a nullable enum
// override, so the production adapter must omit the keys outright while keeping
// every read-only restriction.

/** Nullable enum settings installed Codex servers reject when sent as null. */
const CODEX_NULL_ENUM_KEYS = ["approvals_reviewer", "default_tools_approval_mode"];
/**
 * Verbatim `thread/start` failures recorded from the installed codex-cli 0.166.0
 * app server on Darwin arm64. The server reports the first bad key only, so the
 * pre-#604 payload that carries both always fails on `approvals_reviewer`.
 */
const CODEX_NULL_ENUM_REJECTIONS: Record<string, string> = {
  approvals_reviewer:
    "failed to load configuration: unknown variant ``, expected one of `user`, `auto_review`, `guardian_subagent`\nin `apps._default.approvals_reviewer`",
  default_tools_approval_mode:
    "failed to load configuration: unknown variant ``, expected one of `auto`, `prompt`, `writes`, `approve`\nin `apps._default.default_tools_approval_mode`",
};
/** Explicit boolean safety fields the read-only profile must keep sending. */
const CODEX_APPS_SAFETY_FIELDS = {
  enabled: false,
  destructive_enabled: false,
  open_world_enabled: false,
  default_tools_enabled: false,
};

type StrictCodexFixture = {
  /** `execute` models a non-research launch, where no research config may appear. */
  mode?: "research" | "execute";
  /** Thread id the fixture accepts for `thread/resume`. */
  resumeThreadId?: string;
  /** Refuse every `thread/start`/`thread/resume` with the #604 rejection. */
  rejectThreadStart?: boolean;
};

type CapturedRpcCall = { id?: string; method?: string; params?: Record<string, any>; result?: unknown; error?: { code: number; message: string } };

function strictCodexAppServerSource(capture: string, fixture: StrictCodexFixture): string {
  return [
    "#!/usr/bin/env node",
    "const fs=require('node:fs');",
    `const CAPTURE=${JSON.stringify(capture)};`,
    `const FIXTURE=${JSON.stringify({ mode: fixture.mode ?? "research", resumeThreadId: fixture.resumeThreadId, rejectThreadStart: fixture.rejectThreadStart === true })};`,
    "const NULL_ENUM_KEYS=['approvals_reviewer','default_tools_approval_mode'];",
    "const SAFETY_FIELDS=['enabled','destructive_enabled','open_world_enabled','default_tools_enabled'];",
    `const NULL_ENUM_REJECTIONS=${JSON.stringify(CODEX_NULL_ENUM_REJECTIONS)};`,
    "let input='';process.stdin.setEncoding('utf8');",
    "const send=(m)=>process.stdout.write(JSON.stringify(m)+'\\n');",
    "const reply=(id,result)=>send({jsonrpc:'2.0',id,result});",
    "const reject=(id,message)=>send({jsonrpc:'2.0',id,error:{code:-32602,message}});",
    // One validator for both startup methods: the read-only contract must stay
    // pinned, and a nullable enum override is refused with the rejection real
    // Codex servers return.
    "function startupIssue(params){",
    "  const sandbox=FIXTURE.mode==='execute'?'workspace-write':'read-only';",
    "  if(params.sandbox!==sandbox)return 'sandbox must stay '+sandbox;",
    "  if(params.approvalPolicy!=='never')return 'approvalPolicy must stay never';",
    "  if(FIXTURE.mode==='execute')return params.config===undefined?undefined:'a non-research launch must not carry the research config';",
    "  const config=params.config;",
    "  if(!config)return 'research startup must carry the read-only config';",
    "  if(config.web_search!=='live'&&config.web_search!=='disabled')return 'web_search must follow the parent tool allowlist';",
    "  if(JSON.stringify(config.mcp_servers??null)!=='{}')return 'mcp_servers must stay empty';",
    "  const apps=config.apps&&config.apps._default;",
    "  if(!apps)return 'apps._default must stay present';",
    "  for(const key of NULL_ENUM_KEYS){if(Object.hasOwn(apps,key))return NULL_ENUM_REJECTIONS[key];}",
    "  for(const key of SAFETY_FIELDS){if(apps[key]!==false)return 'apps._default.'+key+' must stay false';}",
    "  return undefined;",
    "}",
    "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);fs.appendFileSync(CAPTURE,JSON.stringify(c)+'\\n');if(!c.id)continue;",
    "if(c.method==='initialize'){reply(c.id,{userAgent:'codex-cli 0.166.0 (strict fixture)'});continue;}",
    "if(c.method==='thread/start'||c.method==='thread/resume'){",
    "  if(FIXTURE.rejectThreadStart){reject(c.id,NULL_ENUM_REJECTIONS.approvals_reviewer);continue;}",
    "  const issue=startupIssue(c.params);if(issue){reject(c.id,issue);continue;}",
    "  if(c.method==='thread/resume'&&c.params.threadId!==FIXTURE.resumeThreadId){reject(c.id,'unexpected resume thread '+c.params.threadId);continue;}",
    "  reply(c.id,{thread:{id:'thread-strict-1'}});continue;}",
    "if(c.method==='turn/start'){reply(c.id,{turn:{id:'turn-strict-1'}});send({jsonrpc:'2.0',method:'item/completed',params:{item:{type:'agentMessage',text:'strict fixture complete'}}});send({jsonrpc:'2.0',method:'turn/completed',params:{threadId:'thread-strict-1',turn:{id:'turn-strict-1',status:'completed'}}});continue;}",
    "if(c.method==='turn/interrupt'){reply(c.id,{});continue;}",
    "}});",
  ].join("\n");
}

async function startStrictCodexFixture(root: string, fixture: StrictCodexFixture): Promise<{ command: string; capture: string }> {
  const capture = join(root, "capture.jsonl");
  const command = join(root, "codex-strict-app-server.cjs");
  await writeFile(command, strictCodexAppServerSource(capture, fixture), "utf8");
  await chmod(command, 0o755);
  return { command, capture };
}

/** Drive one real adapter startup against the strict app-server fixture. */
async function runStrictCodexStartup(options: {
  fixture?: StrictCodexFixture;
  workspaceAccess?: "read-only" | "workspace-write";
  allowedTools?: readonly string[];
  session?: { adapter: string; id: string };
}): Promise<{ calls: CapturedRpcCall[]; turn?: Awaited<ReturnType<CodexExecutorAdapter["run"]>>; error?: unknown }> {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-strict-"));
  try {
    const { command, capture } = await startStrictCodexFixture(root, options.fixture ?? {});
    const artifactDir = join(root, "artifacts");
    await mkdir(artifactDir);
    const allowedTools = options.allowedTools;
    const run = new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command, model: "gpt-test" }).run({
      cwd: root,
      prompt: "work",
      artifactDir,
      turn: 1,
      workspaceAccess: options.workspaceAccess ?? "read-only",
      ...(options.session ? { session: options.session } : {}),
      ...(allowedTools
        ? { executorToolCatalog: { allowedToolCatalog: [...allowedTools], initialActiveTools: [...allowedTools] } }
        : {}),
    });
    let turn: Awaited<ReturnType<CodexExecutorAdapter["run"]>> | undefined;
    let error: unknown;
    try {
      turn = await run;
    } catch (cause) {
      error = cause;
    }
    const calls = existsSync(capture)
      ? (await readFile(capture, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as CapturedRpcCall)
      : [];
    return { calls, turn, error };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function threadStartupCall(calls: CapturedRpcCall[], method: "thread/start" | "thread/resume"): CapturedRpcCall {
  const call = calls.find((entry) => entry.method === method);
  assert.ok(call, `the strict fixture must observe ${method}`);
  return call!;
}

function assertResearchApps(payload: unknown): void {
  const apps = (payload ?? {}) as Record<string, unknown>;
  for (const key of CODEX_NULL_ENUM_KEYS) {
    assert.equal(key in apps, false, `apps._default.${key} must be omitted, never sent as null (#604)`);
  }
  // The read-only restrictions the payload must keep: apps stay disabled and no
  // inherited or default config can re-enable tool approvals, destructive or
  // open-world app capabilities.
  assert.deepEqual(apps, CODEX_APPS_SAFETY_FIELDS);
}

// These owned executable-script fixtures require POSIX shebang execution. Do not
// weaken the production research-argument guard to launch them on Windows.
test("Codex research thread/start omits the nullable enum overrides installed Codex rejects (#604)", { skip: process.platform === "win32" }, async () => {
  const { calls, turn, error } = await runStrictCodexStartup({ allowedTools: ["read", "WebFetch", "WebSearch"] });
  assert.equal(error, undefined);
  assert.equal(turn?.failure, undefined, JSON.stringify(turn?.failure));
  assert.equal(turn?.text, "strict fixture complete");
  const threadStart = threadStartupCall(calls, "thread/start");
  assertResearchApps(threadStart.params?.config?.apps?._default);
  // Everything else in the read-only startup contract stays exactly where it was.
  assert.equal(threadStart.params?.sandbox, "read-only");
  assert.equal(threadStart.params?.approvalPolicy, "never");
  assert.equal(threadStart.params?.ephemeral, false);
  assert.equal(threadStart.params?.config?.web_search, "live");
  assert.deepEqual(threadStart.params?.config?.mcp_servers, {});
  assert.deepEqual(threadStart.params?.environments, []);
  assert.deepEqual(threadStart.params?.dynamicTools, []);
  assert.deepEqual(threadStart.params?.selectedCapabilityRoots, []);
  assert.ok(calls.some((call) => call.method === "initialize"));
  assert.ok(calls.some((call) => call.method === "initialized"));
  assert.equal(calls.filter((call) => call.method === "turn/start").length, 1);
});

test("Codex research thread/resume carries the same #604-safe startup config", { skip: process.platform === "win32" }, async () => {
  const { calls, turn, error } = await runStrictCodexStartup({
    allowedTools: ["read"],
    session: { adapter: "codex-cli", id: "thread-existing" },
    fixture: { resumeThreadId: "thread-existing" },
  });
  assert.equal(error, undefined);
  assert.equal(turn?.failure, undefined, JSON.stringify(turn?.failure));
  const resume = threadStartupCall(calls, "thread/resume");
  assert.equal(resume.params?.threadId, "thread-existing");
  assert.equal(resume.params?.sandbox, "read-only");
  assert.equal(resume.params?.approvalPolicy, "never");
  assert.equal(resume.params?.config?.web_search, "disabled");
  assert.deepEqual(resume.params?.config?.mcp_servers, {});
  assertResearchApps(resume.params?.config?.apps?._default);
});

test("the strict app-server fixture rejects the pre-#604 payload with the installed Codex error", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-strict-reject-"));
  try {
    const { command } = await startStrictCodexFixture(root, {});
    // The payload the adapter sent before #604, replayed verbatim against the
    // same fixture the startup tests use. Without this, the guard above could
    // pass against a fixture that never enforced the real protocol boundary.
    const preFixApps = {
      enabled: false,
      approvals_reviewer: null,
      destructive_enabled: false,
      open_world_enabled: false,
      default_tools_approval_mode: null,
      default_tools_enabled: false,
    };
    const child = spawn(process.execPath, [command], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    const responses: CapturedRpcCall[] = [];
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) responses.push(JSON.parse(line) as CapturedRpcCall);
      }
    });
    const closed = new Promise<number | null>((resolvePromise) => child.once("close", (code) => resolvePromise(code)));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "1", method: "initialize", params: { clientInfo: { name: "replay", version: "0" }, capabilities: { experimentalApi: true } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "2", method: "thread/start", params: { cwd: root, model: "gpt-test", sandbox: "read-only", approvalPolicy: "never", ephemeral: false, config: { web_search: "live", mcp_servers: {}, apps: { _default: preFixApps } }, environments: [], dynamicTools: [], selectedCapabilityRoots: [] } })}\n`);
    // Removing only the first nullable enum key is not enough: the installed server
    // then fails on the second one, which is why the fix omits both.
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "3", method: "thread/start", params: { cwd: root, model: "gpt-test", sandbox: "read-only", approvalPolicy: "never", ephemeral: false, config: { web_search: "live", mcp_servers: {}, apps: { _default: { ...preFixApps, approvals_reviewer: undefined } } }, environments: [], dynamicTools: [], selectedCapabilityRoots: [] } })}\n`);
    child.stdin.end();
    await closed;
    assert.equal(responses.length, 3);
    assert.notEqual(responses[0].result, undefined, "initialize must still succeed");
    assert.equal(responses[1].result, undefined, "a rejected thread/start must not return a thread id");
    assert.equal(responses[1].error?.message, CODEX_NULL_ENUM_REJECTIONS.approvals_reviewer);
    assert.equal(responses[2].error?.message, CODEX_NULL_ENUM_REJECTIONS.default_tools_approval_mode);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex research startup fails closed when the app-server rejects the startup config", { skip: process.platform === "win32" }, async () => {
  const { calls, turn, error } = await runStrictCodexStartup({
    allowedTools: ["read"],
    fixture: { rejectThreadStart: true },
  });
  const message = error ? String(error) : turn?.failure?.message ?? "";
  assert.ok(message.includes(CODEX_NULL_ENUM_REJECTIONS.approvals_reviewer), message);
  assert.equal(turn?.failure?.category, "protocol");
  assert.equal(calls.some((call) => call.method === "turn/start"), false, "a rejected startup must never send the prompt");
});

test("Codex research launch sends no startup request without the authoritative tool allowlist", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-codex-no-allowlist-"));
  try {
    const { command, capture } = await startStrictCodexFixture(root, {});
    const artifactDir = join(root, "artifacts");
    await mkdir(artifactDir);
    await assert.rejects(
      () => new CodexExecutorAdapter({ id: "codex", adapter: "codex-cli", command, model: "gpt-test" }).run({
        cwd: root,
        prompt: "work",
        artifactDir,
        turn: 1,
        workspaceAccess: "read-only",
      }),
      /authoritative parent tool allowlist/,
    );
    assert.equal(existsSync(capture), false, "no app-server request may be sent without the allowlist");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex research web_search follows the parent allowlist while app capabilities stay disabled", { skip: process.platform === "win32" }, async () => {
  const withoutSearch = await runStrictCodexStartup({ allowedTools: ["read", "WebFetch"] });
  assert.equal(withoutSearch.error, undefined);
  assert.equal(withoutSearch.turn?.failure, undefined, JSON.stringify(withoutSearch.turn?.failure));
  assert.equal(threadStartupCall(withoutSearch.calls, "thread/start").params?.config?.web_search, "disabled");
  assertResearchApps(threadStartupCall(withoutSearch.calls, "thread/start").params?.config?.apps?._default);

  const withSearch = await runStrictCodexStartup({ allowedTools: ["read", "WebSearch"] });
  assert.equal(withSearch.error, undefined);
  assert.equal(withSearch.turn?.failure, undefined, JSON.stringify(withSearch.turn?.failure));
  assert.equal(threadStartupCall(withSearch.calls, "thread/start").params?.config?.web_search, "live");
  assertResearchApps(threadStartupCall(withSearch.calls, "thread/start").params?.config?.apps?._default);
});

test("Codex workspace-write startup carries no research config while research stays read-only", { skip: process.platform === "win32" }, async () => {
  const { calls, turn, error } = await runStrictCodexStartup({
    workspaceAccess: "workspace-write",
    fixture: { mode: "execute" },
  });
  assert.equal(error, undefined);
  assert.equal(turn?.failure, undefined, JSON.stringify(turn?.failure));
  const threadStart = threadStartupCall(calls, "thread/start");
  assert.equal(threadStart.params?.sandbox, "workspace-write");
  assert.equal(threadStart.params?.approvalPolicy, "never");
  assert.equal("config" in (threadStart.params ?? {}), false, "the read-only research config is research-only");
});

// ---------------------------------------------------------------------------
// issue #971 — a Pi RPC correction turn whose replacement settlement races the
// adapter's own state probe must still reach its next review exactly once, or
// fail bounded. It must never wait for a turn that will never come, and it must
// never complete on evidence that is not the current settlement's.
//
// These cases drive the production PiExecutorAdapter across two invocations —
// an original turn and a verification-evidence correction that resumes the same
// native session in a new Pi RPC process, as observed in #971 — against a
// process-backed fake Pi RPC child that speaks the real settlement protocol as
// forwarded by Pi 1.0.0 (the documented floor) and the installed 1.8.0:
//
//   turn body → agent_end (low-level) → [child extension agent_settled hook:
//   publish the signed receipt] → agent_settled (forwarded after the hook).
//
// The adapter counts low-level agent_end events (PiRpc.settledGeneration) and
// separately authenticates the signed receipts; #971 is what happens when the
// two disagree across a correction transition. Each invocation records its own
// child-side scheduling (one trace line per stdout DELIVERY, per published or
// consumed receipt, per release handshake) and every RPC request that
// invocation actually sent, so a failure names the ordering that was produced
// instead of only reporting that the run never finished.
//
// Portability: the child is launched through `admittedCommand`, which runs a
// real `.cjs` file through the host Node executable on Windows and executes it
// directly (shebang + mode 0755) on POSIX. The background leg uses a genuine
// test-owned process (its real pid, its own process group on POSIX) plus an
// ordinary (non-MSIX) Windows job-object ownership record that goes terminal
// only once the process is actually gone, so readiness is cleared by real
// evidence on both platforms and never by fixture text. The "same-delivery"
// schedulings put the raced answer and the replacement's terminal events in one
// small pipe write, which is what a busy Pi handler forwarding queued events
// produces; if a platform ever split that write, those cases would report green
// rather than a false failure, and the "before-answer" case pins the same
// adapter defect without depending on delivery granularity. The healthy
// ordering never relies on write order at all: it is released only after the
// adapter itself reports, through its own progress stream, that it processed a
// busy sample.
// ---------------------------------------------------------------------------

/** How the replacement turn's terminal events are released relative to the busy
 *  `get_state` sample the adapter is waiting on:
 *  - "same-delivery": one stdout write carries the busy answer AND the only
 *    `agent_end`/`agent_settled` pair for that replacement turn;
 *  - "before-answer": the terminal events are delivered first, so the busy
 *    answer the adapter then processes is already stale (this ordering does not
 *    depend on how the pipe splits writes);
 *  - "on-adapter-ack": the busy answer is delivered, and the terminal events
 *    are withheld until the test observes the adapter's own progress message
 *    for that busy sample and releases the child, so the healthy ordering is
 *    established by adapter-side evidence rather than by write order or delay. */
type Pi971Timing = "same-delivery" | "before-answer" | "on-adapter-ack";
/** How the replacement turn exists: an automatic post-settlement wake, a turn
 *  created by a real live-control steering delivery, or the wake turn that
 *  follows a released ShellStart cleanup job (the observed #971 sequence). */
type Pi971Replacement = "auto-wake" | "steer" | "background";
/** The evidence the raced replacement settlement publishes. Only the
 *  replacement's own receipt varies: the correction turn's first receipt stays
 *  valid and is consumed, so a refusal is attributable to the current
 *  settlement alone. */
type Pi971RaceReceipt = "valid" | "forged" | "foreign-child" | "missing";

interface Pi971Scenario {
  timing: Pi971Timing;
  replacement: Pi971Replacement;
  /** The busy shape the raced sample carries (default: a streaming turn). */
  busy?: "streaming" | "pending";
  /** Observe an already-terminal job during the first final-text probe. */
  lateTerminalJob?: boolean;
  /** Which post-settlement `get_state` of the correction invocation carries the
   *  race (1-based). Probe 1 is answered inside the adapter's settlement
   *  authentication loop; probe 2 is the completion loop's own idle probe. */
  raceAtProbe: number;
  /** Evidence mode for the raced replacement receipt (default: "valid"). */
  raceReceipt?: Pi971RaceReceipt;
  /** The adapter's model deadline. A correction that waits for a settlement
   *  generation that already passed can only end here, which is exactly what
   *  these cases refuse to accept as an outcome. */
  timeoutMs: number;
  /** Bound on one settlement acknowledgement, so a bad receipt fails at its own
   *  deadline instead of at the model deadline. */
  settlementTimeoutMs?: number;
}

const PI971_FINAL_TEXT = "final inspection complete";
/** The adapter's own progress text for "the state sample I just processed says
 *  a turn is still active". Observing it is the fixture's proof that the busy
 *  sample was processed, which is what the healthy ordering releases on. */
const PI971_BUSY_BRANCH_UPDATE = "steered turn still active";
const PI971_TOOL_CATALOG = {
  allowedToolCatalog: ["read", "bash", "ShellStart", "ShellList", "ShellLog"],
  initialActiveTools: ["read", "bash", "ShellStart", "ShellList", "ShellLog"],
};

interface Pi971JobFacts {
  pid: number;
  group: number;
  marker: string;
}

/** The fake Pi RPC child for one #971 correction-transition case. Paths are
 *  suffixed per invocation inside the child, so the original turn and the
 *  correction never share a log. */
function pi971FakePiChildSource(scenario: Pi971Scenario, paths: {
  traceBase: string;
  requestsBase: string;
  release: string;
  workspace: string;
  job?: Pi971JobFacts;
}): string {
  const mode = JSON.stringify({
    timing: scenario.timing,
    replacement: scenario.replacement,
    busy: scenario.busy ?? "streaming",
    lateTerminalJob: scenario.lateTerminalJob ?? false,
    raceAtProbe: scenario.raceAtProbe,
    raceReceipt: scenario.raceReceipt ?? "valid",
  });
  return `#!/usr/bin/env node
${NATIVE_SESSION_STATE}
const fs = require('node:fs');
const crypto = require('node:crypto');
const MODE = ${mode};
const TAG = process.argv.includes('--session') ? '-2.jsonl' : '-1.jsonl';
const RESUMED = TAG.startsWith('-2');
const FINAL_TEXT = ${JSON.stringify(PI971_FINAL_TEXT)};
const TRACE = ${JSON.stringify(paths.traceBase)} + TAG;
const REQUESTS = ${JSON.stringify(paths.requestsBase)} + TAG;
const RELEASE = ${JSON.stringify(paths.release)};
const WORKSPACE = ${JSON.stringify(paths.workspace)};
const JOB = ${paths.job === undefined ? "undefined" : JSON.stringify(paths.job)};
const RECEIPT = () => process.env.PI_REVIEW_GATE_SETTLEMENT_PATH;
let seq = 0;
const record = (kind, fields) => fs.appendFileSync(TRACE, JSON.stringify(Object.assign({seq: ++seq, kind: kind, pid: process.pid, resumed: RESUMED}, fields)) + '\\n');
// One record per stdout DELIVERY, so the trace proves which events shared a
// single pipe write instead of only which events were produced.
const emit = (note, events) => { record('stdout-delivery', {note: note, types: events.map((e) => e.type)}); process.stdout.write(events.map((e) => JSON.stringify(e)).join('\\n') + '\\n'); };
// The child extension's agent_settled hook: exactly one signed generation per
// actual settlement, published before agent_settled is forwarded. Only the
// raced settlement can carry defective evidence.
let generation = 0;
const publishReceipt = (note, defective) => {
  const target = RECEIPT();
  // Consumption is observed only where the child can prove it: synchronously,
  // just before an older receipt would be overwritten, and again at final-text
  // retrieval. A timer that only sees "the file is gone" cannot tell
  // consumption apart from a newer generation overwriting the same path.
  if (generation > 0 && !fs.existsSync(target)) record('receipt-consumed', {settlement: generation});
  generation += 1;
  const unsigned = {
    version: 2,
    sessionId: process.env.PI_REVIEW_GATE_SETTLEMENT_SESSION,
    childId: defective === 'foreign-child' ? 'not-this-child-0000000000' : process.env.PI_REVIEW_GATE_SETTLEMENT_CHILD,
    settlement: generation,
    pid: process.pid,
  };
  const oneShot = crypto.createHmac('sha256', process.env.PI_REVIEW_GATE_SETTLEMENT_SECRET)
    .update('pi-review-gate-live-browser-settlement-key:v2:' + unsigned.settlement).digest();
  const mac = defective === 'forged' ? 'x'.repeat(43) : crypto.createHmac('sha256', oneShot)
    .update(JSON.stringify([unsigned.version, unsigned.sessionId, unsigned.childId, unsigned.settlement, unsigned.pid]))
    .digest('base64url');
  record(defective === 'valid' ? 'receipt-published' : 'receipt-published-defective',
    {note: note, settlement: unsigned.settlement, defect: defective, path: target});
  const ours = unsigned.settlement;
  if (defective !== 'missing') {
    fs.mkdirSync(require('node:path').dirname(target), {recursive: true, mode: 0o700});
    const temporary = target + '.tmp.' + crypto.randomUUID();
    fs.writeFileSync(temporary, JSON.stringify(Object.assign({}, unsigned, {mac: mac})) + '\\n', {mode: 0o600});
    ${RENAME_INTO_PLACE_SOURCE}(fs, temporary, target);
  } else {
    record('receipt-withheld', {note: note, settlement: ours});
  }
};
const settle = (note, text) => {
  emit(note + ':turn-body', [{type: 'message_end', message: {role: 'assistant', content: [{type: 'text', text: text}]}}, {type: 'turn_end'}]);
  emit(note + ':agent_end', [{type: 'agent_end'}]);
  publishReceipt(note, 'valid');
  emit(note + ':agent_settled', [{type: 'agent_settled'}]);
};
const shellStartResult = () => ({
  type: 'tool_execution_end',
  toolName: 'ShellStart',
  isError: false,
  toolCallId: '971-shellstart-1',
  args: {command: 'cleanup', label: '971-cleanup'},
  result: {
    content: [{type: 'text', text: 'Started "971 cleanup" as job1 (pid ' + JOB.pid + ').\\nWaking you on: exit.'}],
    details: {kind: 'pi-review-bg-shell', event: 'started', id: 'job1', label: '971-cleanup', pid: JOB.pid, processGroupId: JOB.group, ownershipMarker: JOB.marker},
  },
});
let prompts = 0;
let probes = 0;
let settledTurns = 0;
let authProbes = 0;
let requestSeq = 0;
let streaming = false;
let raced = false;
let replacementTerminalSent = false;
let lateTerminalJobSent = false;
let lastText = '';
// The replacement turn's body has already been produced when its settlement is
// raced; only its terminal events are still outstanding.
const replacementBody = () => {
  emit('replacement:turn-body', [{type: 'turn_start'}, {type: 'message_end', message: {role: 'assistant', content: [{type: 'text', text: FINAL_TEXT}]}}, {type: 'turn_end'}]);
  lastText = FINAL_TEXT;
};
// The raced probe: the adapter asked for state while the replacement turn was
// genuinely active, and that turn's only settlement follows in one of the
// schedulings above. Nothing after this ever settles again.
const race = (c) => {
  raced = true;
  streaming = false;
  const busy = MODE.busy === 'pending' ? {isStreaming: false, pendingMessageCount: 1} : {isStreaming: true, pendingMessageCount: 0};
  const answer = {type: 'response', id: c.id, success: true, data: nativeState(busy)};
  const terminal = [{type: 'agent_end'}, {type: 'agent_settled'}];
  // Marking the terminal events is what makes "after the replacement settled"
  // observable from the request log instead of inferred from timing.
  const markFinished = () => {
    replacementTerminalSent = true;
    fs.writeFileSync(WORKSPACE + '/replacement-turn-finished.txt', 'the replacement turn ended and published its settlement evidence');
  };
  const finish = (releaseNote) => {
    if (releaseNote) record('release', {note: releaseNote, settlement: generation + 1});
    publishReceipt('race', MODE.raceReceipt);
    emit('race:terminal', terminal);
    markFinished();
  };
  record('race', {timing: MODE.timing, busy: MODE.busy, replacement: MODE.replacement, receipt: MODE.raceReceipt, settlement: generation + 1, note: 'the replacement turn has no further settlement'});
  if (MODE.timing === 'same-delivery') {
    publishReceipt('race', MODE.raceReceipt);
    emit('race:same-delivery', [answer].concat(terminal));
    markFinished();
    return;
  }
  if (MODE.timing === 'before-answer') {
    publishReceipt('race', MODE.raceReceipt);
    emit('race:terminal-before-answer', terminal);
    emit('race:stale-busy-answer', [answer]);
    markFinished();
    return;
  }
  // Healthy ordering: the busy answer alone goes out now, and the terminal
  // events wait for the test-owned release that proves the adapter already
  // processed that answer.
  emit('race:busy-answer', [answer]);
  const started = Date.now();
  const poll = () => {
    if (!fs.existsSync(RELEASE)) return setTimeout(poll, 10);
    finish('released after ' + (Date.now() - started) + 'ms waiting for the adapter-side busy-sample acknowledgement');
  };
  poll();
};
const handle = (c) => {
  fs.appendFileSync(REQUESTS, JSON.stringify({seq: ++requestSeq, type: c.type, prompts: prompts, probes: probes, settledTurns: settledTurns, raced: raced, replacementTerminalSent: replacementTerminalSent}) + '\\n');
  if (c.type === 'get_state') {
    probes += 1;
    if (settledTurns > 0) authProbes += 1;
    if (RESUMED && !raced && authProbes === MODE.raceAtProbe) return race(c);
    return emit('get_state', [{type: 'response', id: c.id, success: true, data: nativeState({isStreaming: streaming, pendingMessageCount: 0})}]);
  }
  if (c.type === 'prompt') {
    prompts += 1;
    if (RESUMED && MODE.replacement === 'steer' && prompts === 1) {
      // Stay streaming so the live-control delivery takes the real in-flight
      // steering path; the steered turn then becomes the replacement turn.
      streaming = true;
      emit('prompt', [{type: 'response', id: c.id, success: true}]);
      return emit('correction:turn-start', [{type: 'turn_start'}]);
    }
    emit('prompt', [{type: 'response', id: c.id, success: true}]);
    emit('turn-start', [{type: 'turn_start'}]);
    if (!RESUMED) {
      fs.writeFileSync(WORKSPACE + '/turn-1-work.txt', 'turn 1 produced the candidate');
      settle('initial', 'initial turn complete');
      settledTurns += 1;
      lastText = 'initial turn complete';
      return;
    }
    if (MODE.replacement === 'background' && prompts === 1) {
      emit('correction:shell-start', [shellStartResult()]);
      fs.writeFileSync(WORKSPACE + '/correction-work.txt', 'the correction ran its owned shell job');
    }
    settle('correction', 'correction turn complete');
    settledTurns += 1;
    lastText = 'correction turn complete';
    if (MODE.replacement === 'auto-wake' && prompts === 1) replacementBody();
    if (MODE.replacement === 'background' && prompts === 2) replacementBody();
    return;
  }
  if (c.type === 'steer') {
    // The correction turn ends and the steered turn it queued becomes the
    // replacement turn whose settlement is raced below.
    streaming = false;
    emit('steer', [{type: 'response', id: c.id, success: true}]);
    settle('correction', 'correction turn complete');
    settledTurns += 1;
    lastText = 'correction turn complete';
    return replacementBody();
  }
  if (c.type === 'get_last_assistant_text') {
    // The second synchronous consumption observation: the final text may only
    // be taken once the replacement's own receipt is off the disk.
    if (replacementTerminalSent && !lateTerminalJobSent && !fs.existsSync(RECEIPT())) record('receipt-consumed', {settlement: generation});
    if (RESUMED && MODE.lateTerminalJob && !lateTerminalJobSent) {
      lateTerminalJobSent = true;
      // The registration changes ownership readiness, not model lifecycle.
      return emit('text-probe:late-terminal-job', [shellStartResult(), {type: 'response', id: c.id, success: true, data: {text: 'discard this raced response'}}]);
    }
    return emit('get_last_assistant_text', [{type: 'response', id: c.id, success: true, data: {text: lastText}}]);
  }
  return emit('unsupported', [{type: 'response', id: c.id, success: false, error: 'unsupported fake request ' + c.type}]);
};
record('child-start', {argv: process.argv.slice(2).join(' ')});
// A silent child death would look like a missing settlement; record it instead.
process.on('uncaughtException', (error) => {
  record('child-error', {message: String(error && error.message || error)});
  process.exit(1);
});
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  for (;;) {
    const newline = input.indexOf('\\n');
    if (newline < 0) break;
    const raw = input.slice(0, newline);
    input = input.slice(newline + 1);
    if (!raw) continue;
    let request;
    try { request = JSON.parse(raw); } catch { continue; }
    handle(request);
  }
});
`;
}

interface Pi971Evidence {
  correction: {text: string; failure?: {category: string; message: string}; timedOut?: boolean};
  scheduling: string[];
  /** RPC requests the correction invocation's own child received, in order. */
  correctionRequests: string[];
  /** Requests the child received after the replacement's terminal events were
   *  sent, in order. Only these can prove a fresh post-settlement state sample. */
  postReplacementRequests: string[];
  updates: string[];
  steerAck?: {status: string; message: string};
  receiptFilesRemaining: string[];
  replacementFinished: boolean;
  consumedReceipts: number[];
}

/** Render one invocation's recorded scheduling so a failing assertion names the
 *  ordering that actually happened. */
function pi971Scheduling(traceText: string, requestsText: string): string[] {
  const parse = (text: string) => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return [
    ...parse(traceText).map((event) => `child#${event.seq} ${event.kind}${event.note ? ` ${event.note}` : ""}`
      + `${event.types ? ` [${(event.types as string[]).join(",")}]` : ""}`
      + `${event.settlement !== undefined ? ` receipt=${event.settlement}` : ""}`
      + `${event.defect !== undefined ? ` defect=${event.defect}` : ""}`),
    ...parse(requestsText).map((request) => `adapter request ${request.type} (probes=${request.probes}, settledTurns=${request.settledTurns}, raced=${request.raced})`),
  ];
}

function pi971Failure(prefix: string, evidence: Pi971Evidence): string {
  return `${prefix}\ncorrection scheduling:\n${evidence.scheduling.map((line) => `  ${line}`).join("\n")}\nadapter progress: ${JSON.stringify(evidence.updates)}`;
}

/** Wait for a fixture milestone without ever blocking the caller forever. */
async function pi971Wait(label: string, predicate: () => boolean, timeoutMs: number, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (predicate()) return;
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

/** Bound a promise with a deadline that REJECTS. A deadline that resolves
 *  cannot be told apart from a completed teardown, and this fixture must never
 *  remove its root on an unconfirmed one. */
function pi971Within<T>(label: string, work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)), timeoutMs);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

type Pi971Run = ReturnType<PiExecutorAdapter["run"]>;

/** A resolved adapter run is not by itself proof that the child is gone: the
 *  adapter reports an unconfirmed child close as a process failure while still
 *  resolving. Keep every run promise and confirm teardown through here, so a
 *  rejection, a missed deadline, or a process failure all retain the root as
 *  evidence instead of deleting a tree a live child may still be writing to or
 *  polling. Expected refusals (protocol, timeout) stay clean-up eligible. */
async function pi971ConfirmRpcTeardown(root: string, run: Pi971Run | undefined): Promise<void> {
  if (run === undefined) return;
  const label = `Pi RPC teardown (fixture retained at ${root} if unconfirmed)`;
  const result = await pi971Within(label, run, 15_000).catch((cause) => {
    throw new Error(`Could not confirm ${label}`, { cause });
  });
  assert.notEqual(result.failure?.category, "process",
    `Could not confirm ${label}: ${result.failure?.message}`);
}

async function observePi971Correction(scenario: Pi971Scenario): Promise<Pi971Evidence> {
  const root = await mkdtemp(join(tmpdir(), "pi-review-971-correction-"));
  const controller = new AbortController();
  let job: ReturnType<typeof spawn> | undefined;
  let jobClosed: Promise<void> = Promise.resolve();
  let initialRun: Pi971Run | undefined;
  let correction: Pi971Run | undefined;
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "pi971-rpc.cjs");
    const traceBase = join(root, "scheduling");
    const requestsBase = join(root, "requests");
    const release = join(root, "race-release");
    await mkdir(artifactDir);
    let jobFacts: Pi971JobFacts | undefined;
    if (scenario.replacement === "background" || scenario.lateTerminalJob) {
      // A genuine test-owned process: its real pid, its own process group on
      // POSIX, and an ordinary Windows job-object ownership record that goes
      // terminal only once the process is actually gone. Its exit/error/close
      // are tracked from the moment it exists, so no path can delete the
      // disposable root while it is still alive.
      const marker = join(root, "971-cleanup.job");
      job = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: process.platform !== "win32",
        stdio: "ignore",
        windowsHide: true,
      });
      // "close", not "exit": the process is only gone once its stdio settled too.
      job.on("error", () => undefined);
      jobClosed = new Promise<void>((resolvePromise) => job!.once("close", () => resolvePromise()));
      assert.ok(job.pid, "the owned background job did not start");
      jobFacts = {pid: job.pid, group: job.pid, marker};
      await writeFile(marker, `${job.pid} running`, "utf8");
      if (scenario.lateTerminalJob) {
        job.kill();
        await pi971Within(`early owned job close (fixture retained at ${root} on timeout)`, jobClosed, 15_000);
        await writeFile(marker, `${job.pid} released`, "utf8");
      }
    }
    await writeFile(command, pi971FakePiChildSource(scenario, {
      traceBase, requestsBase, release, workspace: root, job: jobFacts,
    }), "utf8");
    await chmod(command, 0o755);
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: scenario.timeoutMs,
      ...(scenario.settlementTimeoutMs === undefined ? {} : {settlementTimeoutMs: scenario.settlementTimeoutMs}),
    });
    initialRun = adapter.run({
      cwd: root,
      prompt: "make the change and report the verification you ran",
      artifactDir,
      turn: 1,
      executorToolCatalog: PI971_TOOL_CATALOG,
      signal: controller.signal,
    });
    const initial = await pi971Within("initial turn completion", initialRun, 15_000);
    // The original turn is the fixture's own control: the same child protocol
    // completes normally when no replacement settlement races a probe.
    if (initial.failure !== undefined) {
      assert.fail(`the original turn failed: ${initial.failure.message}\nchild stderr:\n${await readFile(initial.stderrPath, "utf8").catch(() => "<unreadable>")}`);
    }
    assert.equal(initial.text, "initial turn complete");
    assert.ok(existsSync(join(root, "turn-1-work.txt")), "the original turn's work is observable");

    // The verification-evidence correction resumes the same native session in a
    // new Pi RPC process, exactly as the observed #971 invocation 2 did.
    const updates: string[] = [];
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => {
      resolveControl = resolvePromise;
    });
    correction = adapter.run({
      cwd: root,
      prompt: "the review asked for the verification evidence; re-run it and report",
      artifactDir,
      turn: 2,
      session: initial.session,
      executorToolCatalog: PI971_TOOL_CATALOG,
      signal: controller.signal,
      onUpdate: (message) => updates.push(message),
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    // No fixture milestone may outrun the run itself: if the correction ends
    // early, every pending wait fails fast so the cleanup path still runs.
    const correctionRun = correction;
    const correctionSettled = new Promise<"ended">((resolvePromise) => {
      void correctionRun.then(() => resolvePromise("ended"), () => resolvePromise("ended"));
    });
    const outrun = <T,>(label: string, milestone: Promise<T>): Promise<T> => pi971Within(label, Promise.race([
      milestone,
      correctionSettled.then(() => {
        throw new Error(`the correction invocation ended before ${label}`);
      }),
    ]), 10_000);
    let steerAck: {status: string; message: string} | undefined;
    if (scenario.replacement === "steer") {
      const control = await outrun("live controls were published", controlReady);
      const acknowledgement = await outrun("steering was acknowledged",
        control.steer("report the exact command and its output", "971-steer-1"));
      steerAck = {status: acknowledgement.status, message: acknowledgement.message};
    }
    if (job && !scenario.lateTerminalJob) {
      // The job really is running while the adapter blocks on readiness, and is
      // cleared by its own exit plus the terminal ownership record.
      await outrun("the adapter reported the owned background job", pi971Wait("the owned background job",
        () => updates.some((message) => message.includes("executor waiting for 1 background process group")), 10_000, controller.signal));
      job.kill();
      await outrun("the owned background job to close", jobClosed);
      await writeFile(join(root, "971-cleanup.job"), `${job.pid} released`, "utf8");
    }
    if (scenario.timing === "on-adapter-ack") {
      // The release is driven purely by adapter-side evidence: this progress
      // message is emitted only after the adapter processed a busy sample.
      await outrun("the adapter reported the busy sample", pi971Wait(PI971_BUSY_BRANCH_UPDATE,
        () => updates.some((message) => message.includes(PI971_BUSY_BRANCH_UPDATE)), 10_000, controller.signal));
      await writeFile(release, "release", "utf8");
    }
    const correctionResult = await pi971Within("correction completion", correction, 15_000);
    const traceText = await readFile(`${traceBase}-2.jsonl`, "utf8");
    const requestsText = await readFile(`${requestsBase}-2.jsonl`, "utf8");
    const events = traceText.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const requestRecords = requestsText.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const receiptPaths = [...new Set(events
      .filter((event) => String(event.kind).startsWith("receipt-published"))
      .map((event) => String(event.path)))];
    return {
      correction: correctionResult,
      scheduling: pi971Scheduling(traceText, requestsText),
      correctionRequests: requestRecords.map((request) => String(request.type)),
      postReplacementRequests: requestRecords
        .filter((request) => request.replacementTerminalSent === true).map((request) => String(request.type)),
      updates,
      steerAck,
      receiptFilesRemaining: receiptPaths.filter((path) => existsSync(path)),
      replacementFinished: existsSync(join(root, "replacement-turn-finished.txt")),
      consumedReceipts: events
        .filter((event) => event.kind === "receipt-consumed")
        .map((event) => Number(event.settlement)),
    };
  } finally {
    // Whatever failed, stop the runs and confirm both of their teardowns. An
    // unconfirmed teardown keeps the fixture root in place as evidence instead
    // of deleting a tree that may still be live; the fixture-owned job is
    // closed independently, so an unconfirmed RPC teardown cannot strand it.
    controller.abort();
    try {
      await Promise.all([
        pi971ConfirmRpcTeardown(root, initialRun),
        pi971ConfirmRpcTeardown(root, correction),
      ]);
    } finally {
      if (job !== undefined && job.exitCode === null && job.signalCode === null) job.kill();
      await pi971Within(`owned job close (fixture retained at ${root} on timeout)`, jobClosed, 15_000);
    }
    await rm(root, {recursive: true, force: true});
  }
}

/** The contract for a replacement settlement that races the adapter's own state
 *  probe: authenticate that settlement, complete once, and never need another
 *  turn to do it. */
async function expectPi971ReplacementAuthenticated(scenario: Pi971Scenario): Promise<void> {
  const evidence = await observePi971Correction(scenario);
  // The replacement turn really finished on the child side; only the adapter's
  // view of its settlement is in question.
  assert.equal(evidence.replacementFinished, true, pi971Failure("the fake child never finished the replacement turn", evidence));
  // #971: the correction is still reported as running until the model deadline
  // ends it. Nothing here may depend on wall-clock patience.
  assert.equal(evidence.correction.timedOut, false, pi971Failure("the correction never settled and only the model deadline ended it", evidence));
  assert.equal(evidence.correction.failure, undefined, pi971Failure("the correction did not complete cleanly", evidence));
  assert.equal(evidence.correction.text, PI971_FINAL_TEXT, pi971Failure("the correction completed with the wrong final text", evidence));
  // Completion must not require a turn that will never come: the only turns are
  // the correction turn and the replacement turn.
  const expectedTurns = scenario.replacement === "steer"
    ? ["prompt", "steer"]
    : scenario.replacement === "background" ? ["prompt", "prompt"] : ["prompt"];
  assert.deepEqual(evidence.correctionRequests.filter((type) => type === "prompt" || type === "steer"), expectedTurns,
    pi971Failure("completion changed the number of delivered turns", evidence));
  assert.deepEqual(evidence.receiptFilesRemaining, [], pi971Failure("a published settlement receipt was left behind", evidence));
  // Completion is authenticated by the settlement's own receipt, and the final
  // text is only taken after a state sample that followed the settlement.
  assertPi971FinalSettlement(evidence, scenario.replacement === "background" ? [1, 2, 3] : [1, 2]);
}

/** What a completed correction must have proven about its last settlement:
 *  every published receipt was consumed before it was overwritten or before
 *  the final text was taken, the final text was taken exactly once, and the
 *  last two requests the child saw were a fresh state probe and then that
 *  retrieval — never the raced busy probe standing in for a fresh sample. */
function assertPi971FinalSettlement(evidence: Pi971Evidence, generations: number[]): void {
  assert.deepEqual(evidence.consumedReceipts, generations,
    pi971Failure("completion did not consume every receipt before overwrite or final-text retrieval", evidence));
  assert.equal(evidence.correctionRequests.filter((type) => type === "get_last_assistant_text").length, 1,
    pi971Failure("the correction did not fetch final text exactly once", evidence));
  assert.deepEqual(evidence.postReplacementRequests.slice(-2), ["get_state", "get_last_assistant_text"],
    pi971Failure("the correction took final text without a fresh post-settlement state probe", evidence));
}

test("Pi executor rechecks #971 correction text after an ownership-only revision without needing another settlement", async () => {
  const evidence = await observePi971Correction({
    timing: "on-adapter-ack", replacement: "auto-wake", raceAtProbe: 2, timeoutMs: 8_000, lateTerminalJob: true,
  });
  assert.equal(evidence.correction.timedOut, false, pi971Failure("ownership changed without a new turn", evidence));
  assert.equal(evidence.correction.failure, undefined, pi971Failure("fresh ownership and text did not settle", evidence));
  assert.equal(evidence.correction.text, PI971_FINAL_TEXT, pi971Failure("raced text was not discarded", evidence));
  assert.deepEqual(evidence.consumedReceipts, [1, 2]);
  const textIndex = evidence.postReplacementRequests.indexOf("get_last_assistant_text");
  assert.ok(textIndex >= 0);
  assert.deepEqual(evidence.postReplacementRequests.slice(textIndex),
    ["get_last_assistant_text", "get_state", "get_last_assistant_text"],
    pi971Failure("the retry lacked a fresh idle sample or prompted another turn", evidence));
});

test("Pi executor authenticates a #971 correction replacement that shares one stdout delivery with the busy get_state answer it raced", async () => {
  await expectPi971ReplacementAuthenticated({timing: "same-delivery", replacement: "auto-wake", raceAtProbe: 1, timeoutMs: 3_000});
});

test("Pi executor authenticates a #971 correction replacement delivered before the busy get_state answer it raced", async () => {
  await expectPi971ReplacementAuthenticated({timing: "before-answer", replacement: "auto-wake", raceAtProbe: 1, timeoutMs: 3_000});
});

test("Pi executor authenticates a #971 correction replacement that shares one stdout delivery with a get_state answer reporting a queued message", async () => {
  await expectPi971ReplacementAuthenticated({timing: "same-delivery", replacement: "auto-wake", busy: "pending", raceAtProbe: 1, timeoutMs: 3_000});
});

test("Pi executor authenticates a #971 correction replacement that shares one stdout delivery with the busy get_state answer after a released ShellStart cleanup job", async () => {
  await expectPi971ReplacementAuthenticated({timing: "same-delivery", replacement: "background", raceAtProbe: 3, timeoutMs: 6_000});
});

test("Pi executor authenticates a #971 correction replacement that shares one stdout delivery with the busy get_state answer after a real steering delivery", async () => {
  await expectPi971ReplacementAuthenticated({timing: "same-delivery", replacement: "steer", raceAtProbe: 1, timeoutMs: 3_000});
});

/** The healthy ordering, released only on adapter-side evidence: the busy
 *  answer goes out, the adapter reports that it processed it, and only then do
 *  the replacement's terminal events arrive. */
async function expectPi971HealthyReplacementOrdering(replacement: "auto-wake" | "steer"): Promise<void> {
  const evidence = await observePi971Correction({timing: "on-adapter-ack", replacement, raceAtProbe: 2, timeoutMs: 8_000});
  if (replacement === "steer") {
    assert.deepEqual(evidence.steerAck, {status: "acknowledged", message: "Pi RPC acknowledged live steering."},
      "the steering delivery must be accepted into the active turn");
  }
  assert.ok(evidence.scheduling.some((line) => line.includes("release released after")),
    pi971Failure("the replacement settlement was never released on adapter-side evidence", evidence));
  assert.equal(evidence.correction.timedOut, false, pi971Failure("the healthy ordering must not depend on the model deadline", evidence));
  assert.equal(evidence.correction.failure, undefined, pi971Failure("the healthy ordering did not complete cleanly", evidence));
  assert.equal(evidence.correction.text, PI971_FINAL_TEXT, pi971Failure("the healthy ordering completed with the wrong final text", evidence));
  assertPi971FinalSettlement(evidence, [1, 2]);
}

test("Pi executor follows a #971 correction auto-wake replacement released only after the adapter reports the busy state it sampled", async () => {
  await expectPi971HealthyReplacementOrdering("auto-wake");
});

test("Pi executor follows a #971 correction steered replacement released only after the adapter reports the busy state it sampled", async () => {
  await expectPi971HealthyReplacementOrdering("steer");
});

/** The correction turn's own receipt stays valid and is consumed; only the
 *  replacement settlement's evidence is defective. A canonical agent_settled
 *  event with no valid current receipt must refuse the turn at the bounded
 *  acknowledgement deadline — never complete it, and never wait out the model
 *  deadline. This runs the deterministic before-answer race at the first probe
 *  (the acknowledged after-answer ordering is the healthy controls' job), so an
 *  adapter that skipped receipt verification precisely when settlement had
 *  already overtaken its own state answer cannot pass here either. */
async function expectPi971ReplacementReceiptRefused(receipt: "forged" | "foreign-child" | "missing", expect: RegExp): Promise<void> {
  const evidence = await observePi971Correction({
    timing: "before-answer", replacement: "auto-wake", raceAtProbe: 1,
    raceReceipt: receipt, timeoutMs: 3_000, settlementTimeoutMs: 400,
  });
  assert.deepEqual(evidence.consumedReceipts, [1],
    pi971Failure("the correction's own settlement receipt was not authenticated first", evidence));
  assert.equal(evidence.correction.timedOut, false,
    pi971Failure("defective replacement receipt evidence waited out the model deadline", evidence));
  assert.equal(evidence.correction.failure?.category, "protocol",
    pi971Failure("defective replacement receipt evidence did not fail as a protocol refusal", evidence));
  assert.match(evidence.correction.failure?.message ?? "", expect);
  // The refusal happens before any final-text retrieval.
  assert.equal(evidence.correctionRequests.includes("get_last_assistant_text"), false,
    pi971Failure("the adapter fetched the final text despite refusing the settlement", evidence));
}

test("Pi executor fails closed when the #971 correction replacement publishes a forged settlement receipt with its canonical agent_settled event", async () => {
  await expectPi971ReplacementReceiptRefused("forged", /acknowledgement signature is invalid/);
});

test("Pi executor fails closed when the #971 correction replacement publishes a foreign-child settlement receipt with its canonical agent_settled event", async () => {
  await expectPi971ReplacementReceiptRefused("foreign-child", /does not match this child\/session\/settlement/);
});

test("Pi executor fails closed when the #971 correction replacement emits its canonical agent_settled event with no settlement receipt", async () => {
  await expectPi971ReplacementReceiptRefused("missing", /settlement acknowledgement was not received before its bounded deadline/);
});

/** The same refusals on a first settlement, where no prior receipt exists. */
async function expectPi971ReceiptEvidenceRefused(kind: "forged" | "foreign-child", expect: RegExp): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pi-review-971-bad-receipt-"));
  const controller = new AbortController();
  let run: Pi971Run | undefined;
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "pi971-bad-receipt-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');const crypto=require('node:crypto');",
      `const KIND=${JSON.stringify(kind)};`,
      "let input='';let last='';process.stdin.setEncoding('utf8');",
      "const out=(v)=>process.stdout.write(JSON.stringify(v)+'\\n');",
      "const publish=()=>{const sessionId=process.env.PI_REVIEW_GATE_SETTLEMENT_SESSION;const childId=KIND==='foreign-child'?'not-this-child-0000000000':process.env.PI_REVIEW_GATE_SETTLEMENT_CHILD;const unsigned={version:2,sessionId:sessionId,childId:childId,settlement:1,pid:process.pid};const oneShot=crypto.createHmac('sha256',process.env.PI_REVIEW_GATE_SETTLEMENT_SECRET).update('pi-review-gate-live-browser-settlement-key:v2:1').digest();const mac=KIND==='forged'?'x'.repeat(43):crypto.createHmac('sha256',oneShot).update(JSON.stringify([unsigned.version,unsigned.sessionId,unsigned.childId,unsigned.settlement,unsigned.pid])).digest('base64url');const target=process.env.PI_REVIEW_GATE_SETTLEMENT_PATH;fs.mkdirSync(require('node:path').dirname(target),{recursive:true,mode:0o700});const temporary=target+'.tmp.'+crypto.randomUUID();fs.writeFileSync(temporary,JSON.stringify(Object.assign({},unsigned,{mac:mac}))+'\\n',{mode:0o600});" + RENAME_INTO_PLACE_SOURCE + "(fs,temporary,target);};",
      "const settle=(text)=>{last=text;out({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}});out({type:'turn_end'});out({type:'agent_end'});publish();out({type:'agent_settled'});};",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,success:true});out({type:'turn_start'});settle('untrusted completion');}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,success:true,data:{text:last}});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    run = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 5_000,
      settlementTimeoutMs: 250,
    }).run({
      cwd: root,
      prompt: "finish with bad settlement evidence",
      artifactDir,
      turn: 1,
      executorToolCatalog: PI971_TOOL_CATALOG,
      signal: controller.signal,
    });
    const result = await pi971Within("first-settlement refusal", run, 15_000);
    // The canonical agent_settled event is on the wire; only the signed receipt
    // is wrong, and that alone must refuse completion.
    assert.equal(result.code, 1);
    assert.equal(result.failure?.category, "protocol");
    assert.match(result.failure?.message ?? "", expect);
    assert.notEqual(result.timedOut, true, "bad receipt evidence must fail at its own bounded deadline, not the model deadline");
  } finally {
    controller.abort();
    await pi971ConfirmRpcTeardown(root, run);
    await rm(root, {recursive: true, force: true});
  }
}

test("Pi executor fails closed on a forged settlement receipt during #971 correction evidence even though the canonical agent_settled event arrived", async () => {
  await expectPi971ReceiptEvidenceRefused("forged", /acknowledgement signature is invalid/);
});

test("Pi executor fails closed on a foreign-child settlement receipt during #971 correction evidence even though the canonical agent_settled event arrived", async () => {
  await expectPi971ReceiptEvidenceRefused("foreign-child", /does not match this child\/session\/settlement/);
});

// issue #971 — staggered background exits. Only the first job's exit wakes the
// executor, and that turn settles while a second job is still running. That
// settlement did not cover the background idle transition, so when the last job
// clears without a wake the adapter must still run exactly one fallback
// inspection turn instead of handing off the earlier turn's text.
test("Pi executor inspects once after the last staggered background job clears", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-staggered-background-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "prompts.jsonl");
    const command = join(root, "staggered-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');const {spawn}=require('node:child_process');let input='';let prompts=0;let text='';process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      `const capture=${JSON.stringify(capture)};`,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "const settle=(t)=>{text=t;out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:t}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});};",
      "const job=(ms,label,id)=>{const p=spawn(process.execPath,['-e','setTimeout(()=>{},'+ms+')'],{detached:true,stdio:'ignore'});p.unref();out({type:'tool_execution_end',toolName:'ShellStart',isError:false,result:{content:[{type:'text',text:'Started \"'+label+'\" as '+id+' (pid '+p.pid+').'}]}});};",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){prompts++;fs.appendFileSync(capture,JSON.stringify(c.message)+'\\n');out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});if(prompts===1){job(400,'first job','job-a');job(1600,'second job','job-b');settle('background started');setTimeout(()=>{out({type:'turn_start'});settle('wake after first job');},900);}else{settle('final inspection complete');}}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:text}});",
      "else if(c.type==='abort'){out({type:'response',id:c.id,command:c.type,success:true});}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const updates: string[] = [];
    // The admitted launch route is used so this child runs on Windows too;
    // spawning a `.cjs` path directly is refused there.
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 20_000,
    });
    const result = await adapter.run({
      cwd: root,
      prompt: "start two background jobs",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "ShellStart", "ShellList"],
        initialActiveTools: ["read"],
      },
      onUpdate: (message) => updates.push(message),
    });
    assert.equal(result.failure, undefined, JSON.stringify(result.failure));
    // The first job's wake turn settled before the second job cleared, so its
    // text cannot be the completed result.
    assert.equal(result.text, "final inspection complete");
    const prompts = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(prompts.length, 2, JSON.stringify(prompts));
    assert.ok(String(prompts[1]).startsWith("ShellStart work that previously blocked"), JSON.stringify(prompts[1]));
    assert.equal(
      updates.filter((message) => message.includes("final inspection before review")).length,
      1,
      JSON.stringify(updates),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// issue #971 — the last background job can clear while the adapter's first
// post-settlement `get_state` is still in flight. The child published its
// settlement while readiness was still blocked, so that text is pre-clear
// evidence, but the run loop's very first sample already sees an empty group and
// never arms the post-background inspection latch. What that held probe was
// covering decides the outcome: with no wake the recorded obligation must survive
// into the first snapshot and earn exactly one authenticated inspection turn;
// when the executor's own signed wake settles in the same window, the initial
// settlement wait authenticates it and no inspection turn may be prompted.
type Pi971DelayedProbeEvidence = {
  text: string;
  failure?: { category: string; message: string };
  prompts: string[];
  updates: string[];
  inspectionTurns: number;
};

/** One #971 delayed-probe invocation. The background job belongs to THIS
 *  invocation — its real pid is what readiness tracks, it is closed independently
 *  before the RPC teardown is confirmed, and only then is the scratch root removed
 *  (`pi971Within` / `pi971ConfirmRpcTeardown`, so a resolved run that reports
 *  unconfirmed process cleanup retains the root instead of deleting it). The fake
 *  child settles while that job still holds readiness, refuses the fixture if the
 *  first post-settlement `get_state` did not follow that prompt with a live job,
 *  and holds that probe until the job is positively gone — refusing with a nonzero
 *  child exit, never a valid idle answer, if that confirmation never arrives. The
 *  job's own watchdog exits nonzero, so the in-test close assertion tells a
 *  release-triggered exit apart from a watchdog expiry. With `wake` the child
 *  publishes the executor's own signed wake turn in that same window, before the
 *  held answer. */
async function observePi971DelayedProbeSettlement(wake: boolean): Promise<Pi971DelayedProbeEvidence> {
  const root = await mkdtemp(join(tmpdir(), "pi-review-blocked-settlement-probe-"));
  const trigger = join(root, "release-job");
  // The owned job releases itself when the fake child writes the trigger; its
  // watchdog exit is nonzero so a release-triggered close is distinguishable.
  const job = spawn(process.execPath, [
    "-e",
    "const fs=require('node:fs');const k=process.argv[1];const t=()=>{if(fs.existsSync(k))process.exit(0);setTimeout(t,20);};setTimeout(t,20);setTimeout(()=>process.exit(1),10000);",
    trigger,
  ], { detached: true, stdio: "ignore", windowsHide: true });
  job.on("error", () => undefined);
  const jobClosed = new Promise<void>((resolvePromise) => job.once("close", () => resolvePromise()));
  const controller = new AbortController();
  let run: Pi971Run | undefined;
  try {
    assert.ok(job.pid, "the fixture-owned background job did not start");
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "prompts.jsonl");
    const command = join(root, "blocked-settlement-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');let input='';let prompts=0;let text='';let probes=0;let held=null;process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      `const capture=${JSON.stringify(capture)};`,
      `const trigger=${JSON.stringify(trigger)};`,
      `const refusal=${JSON.stringify(join(root, "fixture-refusal.txt"))};`,
      `const MODE=${JSON.stringify({ wake })};`,
      `const JOB_PID=${job.pid};`,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "const settle=(t)=>{text=t;out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:t}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});};",
      // The same readiness verdict the adapter takes: the process group on POSIX,
      // the root pid on Windows. EPERM means alive, so only ESRCH proves clear.
      "const jobGone=()=>{try{process.kill(process.platform==='win32'?JOB_PID:-JOB_PID,0);return false;}catch(e){return e.code==='ESRCH';}};",
      // The held answer goes out only once the owned job is positively gone, so
      // the run's first readiness sample cannot still see it running: the race is
      // ordered by evidence, not by a delay. An unconfirmed job is a broken
      // fixture, so it refuses instead of answering with a usable idle state.
      "const answerHeld=(tries)=>{if(!held)return;",
      "if(!jobGone()){if(tries>0){setTimeout(()=>answerHeld(tries-1),10);return;}fs.writeFileSync(refusal,'the owned background job never cleared before the held probe deadline','utf8');process.exit(1);}",
      "const answered=held;held=null;",
      // The wake variant puts the executor's own automatic turn in the same
      // window: after the confirmed job exit, before the held reply.
      "if(MODE.wake){out({type:'turn_start'});settle('wake after last job');}",
      "out({type:'response',id:answered.id,command:'get_state',success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});};",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // Prompt 1 registers the owned job and settles while it still holds
      // readiness, and sends no wake turn when the job clears. Prompt 2 is the
      // adapter's fallback inspection.
      "if(c.type==='prompt'){prompts++;fs.appendFileSync(capture,JSON.stringify(c.message)+'\\n');out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});if(prompts===1){out({type:'tool_execution_end',toolName:'ShellStart',isError:false,result:{content:[{type:'text',text:'Started \"last job\" as job-a (pid '+JOB_PID+').'}]}});settle('background started');}else{settle('final inspection complete');}}",
      // Probe 1 is the pre-prompt identity sample and is answered at once. Probe
      // 2 is the authenticated settlement's own idle state answer: holding it is
      // the observed race, and releasing it is what lets the job clear first. A
      // probe that did not follow the first prompt with a still-live job never
      // created a blocked-settlement obligation, so it refuses the fixture.
      "else if(c.type==='get_state'){probes++;if(probes===2&&!held){if(prompts!==1||jobGone()){fs.writeFileSync(refusal,'the held probe did not follow the first prompt with a live job','utf8');process.exit(1);}held=c;fs.writeFileSync(trigger,'release','utf8');answerHeld(500);return;}out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});}",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:text}});",
      "else if(c.type==='abort'){out({type:'response',id:c.id,command:c.type,success:true});}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const updates: string[] = [];
    // The admitted launch route is used so this child runs on Windows too;
    // spawning a `.cjs` path directly is refused there.
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 20_000,
    });
    run = adapter.run({
      cwd: root,
      prompt: "start one background job",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "ShellStart", "ShellList"],
        initialActiveTools: ["read"],
      },
      onUpdate: (message) => updates.push(message),
      signal: controller.signal,
    });
    const result = await pi971Within("delayed-probe turn completion", run, 15_000);
    // The job closed because the held probe released it, not because its watchdog
    // expired: a watchdog close would mean the held probe never covered a live job.
    await pi971Within("release-triggered background job close", jobClosed, 15_000);
    assert.equal(job.exitCode, 0, "the background job did not exit on the probe's release trigger");
    const prompts = (await readFile(capture, "utf8")).trim().split("\n").map((line) => String(JSON.parse(line)));
    return {
      text: result.text,
      failure: result.failure,
      prompts,
      updates,
      inspectionTurns: updates.filter((message) => message.includes("final inspection before review")).length,
    };
  } finally {
    // Close the test-owned job before aborting a still-running adapter, then
    // confirm the RPC child's teardown before this invocation's tree is removed.
    // An unconfirmed close or run rejects through the shared helpers and retains
    // the root as evidence instead of deleting a tree a live child may still use.
    try {
      if (job.exitCode === null && job.signalCode === null) job.kill();
      await pi971Within(`owned delayed-probe job close (fixture retained at ${root} on timeout)`, jobClosed, 15_000);
    } finally {
      controller.abort();
      await pi971ConfirmRpcTeardown(root, run);
    }
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

test("Pi executor inspects once when a #971 blocked settlement's last job clears during the held probe with no wake", async () => {
  const evidence = await observePi971DelayedProbeSettlement(false);
  // The settlement published while the job held readiness cannot be the
  // completed result; only the adapter's own authenticated inspection is.
  assert.equal(evidence.failure, undefined, JSON.stringify(evidence.failure));
  assert.equal(evidence.text, "final inspection complete", JSON.stringify(evidence));
  assert.equal(evidence.prompts.length, 2, JSON.stringify(evidence.prompts));
  assert.ok(
    String(evidence.prompts[1]).startsWith("ShellStart work that previously blocked"),
    JSON.stringify(evidence.prompts),
  );
  assert.equal(evidence.inspectionTurns, 1, JSON.stringify(evidence.updates));
});

test("Pi executor hands off a #971 wake settlement authenticated during the held probe without a fallback inspection", async () => {
  const evidence = await observePi971DelayedProbeSettlement(true);
  // The wake turn settled with no job holding ownership and the initial
  // settlement wait authenticated it, so its text is the completed result and no
  // inspection turn is owed for that idle transition.
  assert.equal(evidence.failure, undefined, JSON.stringify(evidence.failure));
  assert.equal(evidence.text, "wake after last job", JSON.stringify(evidence));
  assert.equal(evidence.prompts.length, 1, JSON.stringify(evidence.prompts));
  assert.equal(evidence.inspectionTurns, 0, JSON.stringify(evidence.updates));
});

// issue #971 — the run loop and an explicit interruption can need the same
// settlement. The run is parked on the busy replacement turn's settlement while
// `interrupt()` aborts that same turn, and the abort's settlement is the only
// evidence either of them is waiting for. The one-shot receipt slot must be
// claimed once and its verified generation shared, so neither caller is left
// waiting for a generation that will never arrive.
test("Pi executor shares one abort settlement between the run and an explicit interruption", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-shared-abort-"));
  const cancellation = new AbortController();
  let run: ReturnType<PiExecutorAdapter["run"]> | undefined;
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "shared-abort-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');let input='';let streaming=false;let text='';let heldAbort=null;process.stdin.setEncoding('utf8');",
      "setTimeout(()=>process.exit(1),15_000).unref();",
      ...fakePiSettlementReceipt,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // The first turn settles, then a replacement turn starts and stays busy.
      // The run's wait has already consumed the first settlement, so it is
      // waiting for the replacement's, anchored on the hint count from before
      // the first settlement; the interruption's wait anchors on the current
      // count. Both need the single settlement the abort produces.
      "if(c.type==='prompt'){out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'first text'}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});streaming=true;out({type:'turn_start'});}",
      // Generation 2's settlement is published before the abort is answered, and
      // the answer is released only once the run's post-abort state probe has
      // been served. No further lifecycle event follows the settlement, so the
      // abort's settlement is the only evidence either caller can use.
      "else if(c.type==='abort'){heldAbort=c;streaming=false;text='interrupted';out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'interrupted'}]}});out({type:'turn_end'});ack();out({type:'agent_settled'});}",
      "else if(c.type==='get_state'){out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:streaming,pendingMessageCount:0})});if(heldAbort){const answered=heldAbort;heldAbort=null;out({type:'response',id:answered.id,command:'abort',success:true});}}",,
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:text}});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const updates: string[] = [];
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const started = Date.now();
    // The bounds are deliberately far apart from the assertions below: a lost
    // claim surfaces as a deadline wait or a stranded caller, not as a short
    // timeout.
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 30_000,
      settlementTimeoutMs: 25_000,
    });
    run = adapter.run({
      cwd: root,
      prompt: "work whose replacement turn only stops when aborted",
      artifactDir,
      signal: cancellation.signal,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read"],
        initialActiveTools: ["read"],
      },
      onUpdate: (message) => updates.push(message),
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    // The run is parked on the busy replacement's settlement, so its receipt
    // wait is the one that races the interruption's.
    await waitFor(() => updates.some((message) => message.includes("steered turn still active")));
    const control = await controlReady;
    const interruptStarted = Date.now();
    const acknowledgement = await control.interrupt();
    const interruptMs = Date.now() - interruptStarted;
    assert.equal(acknowledgement.status, "acknowledged", JSON.stringify(acknowledgement));
    assert.ok(
      interruptMs < 5_000,
      `interruption acknowledgement took ${interruptMs}ms; it must settle from the abort settlement, not a deadline`,
    );
    const result = await run;
    const elapsedMs = Date.now() - started;
    assert.ok(
      elapsedMs < 12_000,
      `interruption waited ${elapsedMs}ms; the run and the interrupt must settle from the same abort settlement`,
    );
    const failure = result.failure === undefined ? "" : JSON.stringify(result.failure);
    assert.equal(
      /deadline|timed out/i.test(failure),
      false,
      `interruption waited on a settlement deadline: ${failure}`,
    );
    assert.equal(result.text, "interrupted", JSON.stringify(result));
  } finally {
    cancellation.abort();
    await run?.catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
// issue #971 — the last background job clears and the executor's own wake turn
// settles before the next readiness poll notices the idle transition. That
// settlement covers the idle transition, so its text is the completed result
// and the fallback inspection prompt is not sent.
test("Pi executor hands off a wake turn that settled before readiness noticed idle", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-wake-before-poll-"));
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "prompts.jsonl");
    const command = join(root, "wake-before-poll-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');const {spawn}=require('node:child_process');let input='';let prompts=0;let text='';process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      `const capture=${JSON.stringify(capture)};`,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "const settle=(t)=>{text=t;out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:t}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});};",
      // The bounded job exits on its own; emit the wake turn on reaping it.
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){prompts++;fs.appendFileSync(capture,JSON.stringify(c.message)+'\\n');out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});if(prompts===1){const job=spawn(process.execPath,['-e','setTimeout(()=>{},600)'],{detached:true,stdio:'ignore'});job.unref();out({type:'tool_execution_end',toolName:'ShellStart',isError:false,result:{content:[{type:'text',text:'Started \"last job\" as job-a (pid '+job.pid+').'}]}});settle('background started');job.on('exit',()=>{out({type:'turn_start'});settle('wake after last job');});}else{settle('inspection prompt received');}}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:text}});",
      "else if(c.type==='abort'){out({type:'response',id:c.id,command:c.type,success:true});}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const updates: string[] = [];
    // The admitted launch route is used so this child runs on Windows too;
    // spawning a `.cjs` path directly is refused there.
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 20_000,
    });
    const result = await adapter.run({
      cwd: root,
      prompt: "start one background job",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "ShellStart", "ShellList"],
        initialActiveTools: ["read"],
      },
      onUpdate: (message) => updates.push(message),
    });
    assert.equal(result.failure, undefined, JSON.stringify(result.failure));
    // The wake turn settled with no job holding ownership, so it is the
    // completed result rather than evidence that a prompt is still owed.
    assert.equal(result.text, "wake after last job");
    const prompts = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(prompts.length, 1, JSON.stringify(prompts));
    assert.equal(
      updates.filter((message) => message.includes("final inspection before review")).length,
      0,
      JSON.stringify(updates),
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
// #971: a low-level wake hint and its signed receipt can arrive split while a
// ShellStart job is genuinely live and outlives the nominal model deadline. The
// hint must never be treated as settlement, the live-job deadline semantics stay
// as they are (the nominal deadline still bounds the run), and the late receipt
// pair must not resurrect a completion handoff.
test("Pi executor keeps live-job deadline semantics when a wake hint and its receipt are split", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-split-hint-receipt-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "split-hint-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');const {spawn}=require('node:child_process');let input='';let text='';process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // The prompted turn settles normally, then a wake turn emits a bare
      // low-level end with no receipt. The receipt and its final event arrive
      // much later, while the live job still blocks readiness and after the
      // nominal model deadline has elapsed.
      "if(c.type==='prompt'){const job=spawn(process.execPath,['-e','setTimeout(()=>{},2000)'],{detached:true,stdio:'ignore'});job.unref();out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});out({type:'tool_execution_end',toolName:'ShellStart',isError:false,result:{content:[{type:'text',text:'Started \"split race\" as job-a (pid '+job.pid+').'}]}});text='background started';out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:text}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});setTimeout(()=>{out({type:'turn_start'});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'wake without a receipt'}]}});out({type:'turn_end'});out({type:'agent_end'});},400);setTimeout(()=>{text='late wake settled';ack();out({type:'agent_settled'});},2400);}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:text}});",
      "else if(c.type==='abort'){out({type:'response',id:c.id,command:c.type,success:true});}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const updates: string[] = [];
    // The nominal model deadline is far shorter than the live job, which is the
    // existing suspended-free deadline behaviour this case must not change.
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 1_200,
      settlementTimeoutMs: 8_000,
    });
    const result = await adapter.run({
      cwd: root,
      prompt: "start background work whose wake settlement is split",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "ShellStart", "ShellList"],
        initialActiveTools: ["read"],
      },
      onUpdate: (message) => updates.push(message),
    });
    // A genuinely live job, not an unverifiable record, held the run.
    assert.ok(
      updates.some((message) => message.includes("executor waiting for 1 background process group(s)")),
      JSON.stringify(updates),
    );
    // Existing live-job deadline semantics are untouched: the nominal model
    // deadline does not fail a run that a genuinely live job is holding, and the
    // split receipt pair is what ends the wait.
    assert.notEqual(result.timedOut, true, JSON.stringify(result.failure ?? null));
    assert.equal(result.failure, undefined, JSON.stringify(result.failure));
    assert.equal(result.text, "late wake settled", JSON.stringify({ text: result.text, updates }));
    // The bare wake hint alone was never handed off as completion.
    assert.equal(
      String(result.text ?? "").includes("wake without a receipt"),
      false,
      JSON.stringify({ text: result.text, updates }),
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
// #971: a child that reports a streaming turn and then ignores `abort` must not
// park teardown. Cancelling the outer request releases the held interruption
// (with no duplicate abort), and teardown is bounded on its own instead of
// waiting for the model deadline.
test("Pi executor cancels a held interruption without waiting for the model deadline", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-held-interrupt-"));
  const cancellation = new AbortController();
  let run: ReturnType<PiExecutorAdapter["run"]> | undefined;
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "held-interrupt-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');let input='';process.stdin.setEncoding('utf8');",
      "setTimeout(()=>process.exit(1),15_000).unref();",
      ...fakePiSettlementReceipt,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      "if(c.type==='prompt'){out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});}",
      // The child reports a streaming turn and then ignores `abort` entirely:
      // no response, no settlement, and no lifecycle end ever follows.
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:true,pendingMessageCount:0})});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    // The model deadline is far beyond what this teardown may take, so a hold
    // that waited for it would be visible as elapsed time.
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 20_000,
      settlementTimeoutMs: 20_000,
    });
    const started = Date.now();
    run = adapter.run({
      cwd: root,
      prompt: "work that ignores an interruption",
      artifactDir,
      turn: 1,
      signal: cancellation.signal,
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    const interruption = control.interrupt();
    // Let the interruption register its hold before cancelling.
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 300));
    cancellation.abort();
    const [acknowledgement, result] = await Promise.all([interruption, run]);
    const elapsedMs = Date.now() - started;
    assert.ok(
      elapsedMs < 8_000,
      `cancellation took ${elapsedMs}ms; teardown must be bounded, not wait for the 20000ms model deadline`,
    );
    assert.equal(typeof acknowledgement.status, "string", JSON.stringify(acknowledgement));
    assert.equal(result.aborted, true, JSON.stringify(result.failure ?? null));
  } finally {
    cancellation.abort();
    await run?.catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

// #971: a bare low-level end can start the receipt claim while a genuine
// ShellStart job is still live. The model deadline keeps moving while that job
// runs, so the receipt wait must follow it instead of expiring at the budget
// frozen when the claim started. The matching pair arrives after the original
// receipt window but inside the extended deadline, and nothing may fail or hand
// off early.
test("Pi executor follows the moving model deadline when a receipt claim starts beside a live job", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-claim-deadline-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "claim-deadline-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');const {spawn}=require('node:child_process');let input='';let text='';process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // The prompted turn emits a bare wake hint with no receipt, so the claim
      // starts immediately. A detached job stays live long enough to keep the
      // model deadline moving, and the matched pair is published after the
      // original receipt window would have expired.
      "if(c.type==='prompt'){const job=spawn(process.execPath,['-e','setTimeout(()=>{},1500)'],{detached:true,stdio:'ignore'});job.unref();out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});out({type:'tool_execution_end',toolName:'ShellStart',isError:false,result:{content:[{type:'text',text:'Started \"live claim\" as job-a (pid '+job.pid+').'}]}});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'working'}]}});out({type:'turn_end'});out({type:'agent_end'});setTimeout(()=>{text='settled after extension';ack();out({type:'agent_settled'});},2600);}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:text}});",
      "else if(c.type==='abort'){out({type:'response',id:c.id,command:c.type,success:true});}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    // No explicit settlement cap: the effective model deadline governs, and it
    // is extended by the live job.
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 1_500,
    });
    const started = Date.now();
    const result = await adapter.run({
      cwd: root,
      prompt: "start background work whose settlement arrives late",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "ShellStart", "ShellList"],
        initialActiveTools: ["read"],
      },
    });
    const elapsedMs = Date.now() - started;
    assert.equal(result.failure, undefined, JSON.stringify(result.failure));
    assert.equal(result.text, "settled after extension", JSON.stringify({ text: result.text, elapsedMs }));
    // The pair landed after the budget the claim froze at startup, so a frozen
    // window would have failed the turn here instead.
    assert.ok(elapsedMs > 1_500, `expected the run to outlive the frozen receipt window, took ${elapsedMs}ms`);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

// #971: an interrupt-steer that lands while the post-background fallback
// inspection is in flight aborts that turn and starts a standalone replacement.
// Authenticating the replacement alone must not discharge the inspection
// decision: the required inspection is prompted again and only its own
// authenticated settlement permits the handoff.
test("Pi executor re-runs a fallback inspection that interrupt-steering superseded", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-superseded-inspection-"));
  const cancellation = new AbortController();
  let run: ReturnType<PiExecutorAdapter["run"]> | undefined;
  try {
    const artifactDir = join(root, "artifacts");
    const capture = join(root, "prompts.jsonl");
    const command = join(root, "superseded-inspection-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');const {spawn}=require('node:child_process');let input='';let prompts=0;let streaming=false;let text='';process.stdin.setEncoding('utf8');",
      ...fakePiSettlementReceipt,
      `const capture=${JSON.stringify(capture)};`,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "const settle=(t)=>{text=t;streaming=false;out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:t}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});};",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // Prompt 1 starts one short background job and settles. Prompt 2 is the
      // adapter's fallback inspection: it stays streaming so the test can
      // interrupt-steer it. Prompt 3 is the standalone steering replacement, and
      // prompt 4 is the inspection the adapter must run again.
      "if(c.type==='prompt'){prompts++;fs.appendFileSync(capture,JSON.stringify(c.message)+'\\n');",
      // The replacement prompt's acknowledgement is deliberately late so the
      // adapter can authenticate the abort's settlement while the session is
      // idle, before this instruction's own acknowledgement could arrive.
      "if(prompts===3){setTimeout(()=>{out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});settle('steering answer');},400);continue;}",
      "out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});",
      "if(prompts===1){const job=spawn(process.execPath,['-e','setTimeout(()=>{},600)'],{detached:true,stdio:'ignore'});job.unref();out({type:'tool_execution_end',toolName:'ShellStart',isError:false,result:{content:[{type:'text',text:'Started \"last job\" as job-a (pid '+job.pid+').'}]}});settle('background started');}",
      "else if(prompts===2){streaming=true;setTimeout(()=>{if(streaming)settle('inspection slow answer');},4000);}",
      "else{settle('inspection completed');}}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:streaming,pendingMessageCount:0})});",
      // The abort itself publishes a signed settlement before it is answered,
      // which is the ordering that can clear the inspection requirement early.
      "else if(c.type==='abort'){settle('aborted answer');out({type:'response',id:c.id,command:c.type,success:true});}",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:text}});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const updates: string[] = [];
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 20_000,
    });
    run = adapter.run({
      cwd: root,
      prompt: "start one background job",
      artifactDir,
      turn: 1,
      signal: cancellation.signal,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "ShellStart", "ShellList"],
        initialActiveTools: ["read"],
      },
      onUpdate: (message) => updates.push(message),
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    await waitFor(() => updates.some((message) => message.includes("final inspection before review")));
    const control = await controlReady;
    const acknowledgement = await control.steer("change direction now", "steer-supersede-1", { interrupt: true });
    assert.equal(acknowledgement.status, "acknowledged", JSON.stringify(acknowledgement));
    const result = await run;
    assert.equal(result.failure, undefined, JSON.stringify(result.failure));
    assert.ok(
      updates.some((message) => message.includes("inspection was superseded")),
      JSON.stringify(updates),
    );
    // The steering answer is a standalone replacement: it inspected nothing, so
    // it is neither the completed inspection nor the handed-off result.
    assert.equal(result.text, "inspection completed", JSON.stringify({ text: result.text, updates }));
    const prompts = (await readFile(capture, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(prompts.length, 4, JSON.stringify(prompts));
    assert.equal(String(prompts[2]), "change direction now", JSON.stringify(prompts));
  } finally {
    cancellation.abort();
    await run?.catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
// #971: the receipt poll can reach the model deadline between periodic timer
// ticks. It must make the same deadline decision as the timer: with no live
// background work behind it, that expiry is the model deadline, so the turn is
// reported as a timeout carrying the settlement phase it elapsed in, not as a
// plain protocol failure that would enter a different retry bucket.
test("Pi executor reports a model timeout when the receipt poll expires between model timer ticks", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-poll-expiry-"));
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "poll-expiry-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "let input='';process.stdin.setEncoding('utf8');",
      "setTimeout(()=>process.exit(1),10_000).unref();",
      "const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // The prompted turn ends at the low level only. No receipt and no final
      // settlement event is ever published, so the receipt poll runs to the
      // model deadline itself and expires there.
      "if(c.type==='prompt'){out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'working'}]}});out({type:'turn_end'});out({type:'agent_end'});}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:''}});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    // With a 1,120 ms model deadline the timer interval is 250 ms, so the
    // deadline falls between two ticks and the poll sees it first.
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 1_120,
    });
    const started = Date.now();
    const result = await adapter.run({
      cwd: root,
      prompt: "work whose acknowledgement never lands",
      artifactDir,
      turn: 1,
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
    });
    const elapsedMs = Date.now() - started;
    assert.equal(result.timedOut, true, JSON.stringify({ timedOut: result.timedOut, failure: result.failure, elapsedMs }));
    assert.match(
      String(result.failure?.message ?? ""),
      /model deadline elapsed while awaiting the signed settlement acknowledgement/,
      JSON.stringify(result.failure),
    );
    assert.ok(elapsedMs < 5_000, `expected the deadline to end the turn promptly, took ${elapsedMs}ms`);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

// #971: terminal teardown must stop receipt filesystem polling as well as the
// transport. Here an interruption during background readiness is acknowledged
// and emits only a low-level wake hint with no receipt, so the interruption is
// parked in the filesystem poll when the run tears the child down. The outer
// request is never cancelled: both the run and the acknowledgement must settle
// well before the model deadline, and the interruption must not claim success.
test("Pi executor stops receipt polling when an interruption tears the child down", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-poll-teardown-"));
  let run: ReturnType<PiExecutorAdapter["run"]> | undefined;
  try {
    const artifactDir = join(root, "artifacts");
    const command = join(root, "poll-teardown-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');const {spawn}=require('node:child_process');let input='';let streaming=false;let stateReads=0;let text='';process.stdin.setEncoding('utf8');",
      "setTimeout(()=>process.exit(1),20_000).unref();",
      ...fakePiSettlementReceipt,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // The prompted turn starts a long-lived job and settles. The session then
      // reports a streaming turn, so an interruption sends `abort`. That abort is
      // acknowledged and emits only a wake hint: no receipt is published and no
      // final settlement event ever follows.
      "if(c.type==='prompt'){const job=spawn(process.execPath,['-e','setTimeout(()=>{},6000)'],{detached:true,stdio:'ignore'});job.unref();text='background started';out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});out({type:'tool_execution_end',toolName:'ShellStart',isError:false,result:{content:[{type:'text',text:'Started \"long job\" as job-a (pid '+job.pid+').'}]}});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:text}]}});out({type:'turn_end'});out({type:'agent_end'});ack();out({type:'agent_settled'});}",
      // The second state read is the settlement probe the run makes immediately
      // before it parks in background readiness. Reporting the streaming turn
      // only after that answer keeps the probe coherent and makes the state the
      // interruption observes deterministic instead of timer-dependent.
      "else if(c.type==='get_state'){stateReads++;out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:streaming,pendingMessageCount:0})});if(stateReads===2){streaming=true;fs.writeFileSync('session-streaming','1');}}",
      "else if(c.type==='abort'){streaming=false;out({type:'agent_end'});out({type:'response',id:c.id,command:c.type,success:true});}",
      "else if(c.type==='get_last_assistant_text')out({type:'response',id:c.id,command:c.type,success:true,data:{text:text}});",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    const updates: string[] = [];
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 20_000,
    });
    const started = Date.now();
    run = adapter.run({
      cwd: root,
      prompt: "start long background work and get interrupted",
      artifactDir,
      turn: 1,
      executorToolCatalog: {
        allowedToolCatalog: ["read", "ShellStart", "ShellList"],
        initialActiveTools: ["read"],
      },
      onUpdate: (message) => updates.push(message),
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    await waitFor(() => updates.some((message) => message.includes("executor waiting for")));
    // The session reports its streaming turn once the run has parked in
    // background readiness; wait for that marker instead of guessing a delay.
    await waitFor(() => existsSync(join(root, "session-streaming")));
    const interruption = control.interrupt();
    const acknowledgement = await interruption;
    const result = await run;
    const elapsedMs = Date.now() - started;
    assert.notEqual(acknowledgement.status, "acknowledged", JSON.stringify(acknowledgement));
    assert.ok(
      elapsedMs < 8_000,
      `teardown took ${elapsedMs}ms; receipt polling must stop with terminal teardown, not wait for the 20000ms model deadline`,
    );
    assert.equal(result.timedOut, false, JSON.stringify({ timedOut: result.timedOut, failure: result.failure, elapsedMs }));
  } finally {
    await run?.catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
// #971: an idle interruption can terminate the child while the main run is
// itself parked in the receipt poll for a settlement that never lands. That run
// cannot reach its own teardown to cancel the poll, so the transport's terminal
// signal must stop it. The outer request is never cancelled: the interruption
// must observe the child close, and the run must return promptly as interrupted
// instead of waiting out its model deadline or fetching the final text.
test("Pi executor stops a receipt poll when an idle interruption shuts the child down", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-idle-interrupt-poll-"));
  let run: ReturnType<PiExecutorAdapter["run"]> | undefined;
  try {
    const artifactDir = join(root, "artifacts");
    const textProbe = join(root, "final-text-was-requested");
    const command = join(root, "idle-interrupt-poll-rpc.cjs");
    await mkdir(artifactDir);
    await writeFile(command, [
      "#!/usr/bin/env node",
      NATIVE_SESSION_STATE,
      "const fs=require('node:fs');let input='';process.stdin.setEncoding('utf8');",
      "setTimeout(()=>process.exit(1),20_000).unref();",
      `const textProbe=${JSON.stringify(textProbe)};`,
      "const out=(v)=>console.log(JSON.stringify(v));",
      "process.stdin.on('data',chunk=>{input+=chunk;for(;;){const n=input.indexOf('\\n');if(n<0)break;const raw=input.slice(0,n);input=input.slice(n+1);if(!raw)continue;const c=JSON.parse(raw);",
      // The prompted turn ends at the low level only: no receipt and no final
      // settlement event is ever published, so the run sits in the filesystem
      // poll while the transport stays healthy enough to answer an interruption.
      "if(c.type==='prompt'){out({type:'response',id:c.id,command:'prompt',success:true});out({type:'turn_start'});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'working'}]}});out({type:'turn_end'});out({type:'agent_end'});}",
      "else if(c.type==='get_state')out({type:'response',id:c.id,command:c.type,success:true,data:nativeState({isStreaming:false,pendingMessageCount:0})});",
      "else if(c.type==='get_last_assistant_text'){fs.appendFileSync(textProbe,'x');out({type:'response',id:c.id,command:c.type,success:true,data:{text:'stale'}});}",
      "}});",
    ].join("\n"), "utf8");
    await chmod(command, 0o755);
    let resolveControl!: (control: ExecutorLiveControl) => void;
    const controlReady = new Promise<ExecutorLiveControl>((resolvePromise) => { resolveControl = resolvePromise; });
    const adapter = new PiExecutorAdapter({
      model: "provider/model",
      admittedCommand: command,
      timeoutMs: 20_000,
    });
    const started = Date.now();
    run = adapter.run({
      cwd: root,
      prompt: "work whose acknowledgement never lands",
      artifactDir,
      turn: 1,
      executorToolCatalog: { allowedToolCatalog: ["read"], initialActiveTools: ["read"] },
      onLiveControl: (control) => { if (control) resolveControl(control); },
    });
    const control = await controlReady;
    // Let the run enter the receipt wait for the settlement that never arrives.
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 400));
    const acknowledgement = await control.interrupt();
    const result = await run;
    const elapsedMs = Date.now() - started;
    assert.equal(acknowledgement.status, "acknowledged", JSON.stringify(acknowledgement));
    assert.match(String(acknowledgement.message ?? ""), /observed executor shutdown/, JSON.stringify(acknowledgement));
    assert.ok(
      elapsedMs < 8_000,
      `interruption took ${elapsedMs}ms; the run must not stay parked in receipt polling until the 20000ms model deadline`,
    );
    assert.equal(result.timedOut, false, JSON.stringify({ timedOut: result.timedOut, failure: result.failure, elapsedMs }));
    assert.equal(result.aborted, true, JSON.stringify({ aborted: result.aborted, failure: result.failure, elapsedMs }));
    assert.equal(existsSync(textProbe), false, "an interrupted run must not fetch the final assistant text");
  } finally {
    await run?.catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
