/**
 * #754: Linux hosted Claude review counts and reviewer payload, end to end.
 *
 * EVIDENCE SCOPE, stated so fixture and native evidence are never confused:
 *
 * - NATIVE (production code, unmodified): `InstanceManager` with the real
 *   status broker (both the observe-only hook family and the review family),
 *   the real `createNativeReviewLaneOwner` and `createNativeReviewCoordinator`,
 *   the real native CLI launcher that stages BOTH Claude plugins, and the real
 *   staged `hooks.json` handlers run as compiled child processes — the review
 *   relay (tool observations, `UserPromptSubmit`, `Stop`) and the status relay
 *   (the independent tool-activity fact). Every count and payload below crossed
 *   that path; nothing calls `noteToolActivity` or `noteToolObservation`
 *   directly.
 * - FIXTURE (test-only stand-ins): the provider UI is a synthetic PTY (no
 *   Claude binary, no model, no provider session), the provider hook stdin is
 *   provider-shaped JSON written by this file, and the reviewer is a local
 *   generic-cli Node script that records the exact stdin it receives (the actual
 *   reviewer prompt) and always answers `pass`. The lane owner's documented
 *   `testHooks.createCoordinator` seam wraps the REAL coordinator only to record
 *   the activity/observation facts the manager forwards; it changes nothing.
 *
 * Integration contract asserted here (#754, positive write detection only):
 * every root call is activity, never a read-only exemption and never a write
 * finding by name alone. Reads, unknown commands, and missing observations are
 * quiet unless a real workspace delta in that tool-active turn earns a snapshot
 * review; configured Tools only needs a complete positive observation. A known
 * direct write, even one that leaves the file unchanged, and an outside-only
 * write are reviewed in both modes. After a pass (#316 under #754), a known
 * write whose outcome is unknown or changed, and an outside-only write, are
 * reviewed again, while a rewrite whose own returned result proves it identical
 * stays quiet.
 *
 * Every root lives under the current working directory (the caller's own
 * checkout or scratch tree), long Unix-socket paths are shortened to relative
 * spellings exactly as the review-hook suite does, and each test removes only
 * the root it created after asserting its relay children settled.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import test, { afterEach } from "node:test";

import { normalizeConfig } from "../src/config";
import { createStatusBroker, type NativeReviewStatusBroker } from "../src/session-host/broker";
import { __test as endpointTest } from "../src/session-host/local-endpoint";
import { InstanceManager, type InstanceSpawnDescriptor, type NativeReviewCoordinatorHandle } from "../src/session-host/instances";
import { createNativeCliLauncher } from "../src/session-host/native-cli-launch";
import { createNativeReviewCoordinator } from "../src/session-host/native-review-coordinator";
import { createNativeReviewLaneOwner } from "../src/session-host/native-review-lane-owner";
import type { NativeReviewToolObservation } from "../src/session-host/native-review-hook-protocol";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

// ---------------------------------------------------------------------------
// Socket-path shortening (same approach as the review-hook suite): roots live
// under the cwd, so absolute socket paths can exceed the Unix limit.
// ---------------------------------------------------------------------------

function shortenSocketAddress(address: string): string {
  const relative = path.relative(process.cwd(), address);
  if (path.isAbsolute(address) && relative && relative !== ".." && !relative.startsWith(`..${path.sep}`)
    && Buffer.byteLength(address, "utf8") > 100) return `./${relative}`;
  return address;
}

function shortenSocketArgument(value: unknown): unknown {
  if (typeof value === "string") return shortenSocketAddress(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const options = value as Record<string, unknown>;
    if (typeof options.path === "string") return { ...options, path: shortenSocketAddress(options.path) };
  }
  return value;
}

const originalServerListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]): net.Server {
  args[0] = shortenSocketArgument(args[0]);
  return Reflect.apply(originalServerListen, this, args) as net.Server;
} as typeof net.Server.prototype.listen;

const originalSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
  if (Array.isArray(args[0]) && args[0].length > 0) args[0][0] = shortenSocketArgument(args[0][0]);
  else if (typeof args[0] === "string") args[0] = { path: shortenSocketAddress(args[0]) };
  else args[0] = shortenSocketArgument(args[0]);
  return Reflect.apply(originalSocketConnect, this, args) as net.Socket;
} as typeof net.Socket.prototype.connect;

const SOCKET_PATH_PRELOAD = `
const net = require("node:net");
const path = require("node:path");
const original = net.Socket.prototype.connect;
function shorten(address) {
  if (typeof address !== "string" || !path.isAbsolute(address) || Buffer.byteLength(address, "utf8") <= 100) return address;
  const relative = path.relative(process.cwd(), address);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep)) return address;
  return "./" + relative;
}
net.Socket.prototype.connect = function (...args) {
  if (Array.isArray(args[0]) && args[0].length > 0) {
    const first = args[0][0];
    if (typeof first === "string") args[0][0] = { path: shorten(first) };
    else if (first && typeof first === "object" && typeof first.path === "string") args[0][0] = { ...first, path: shorten(first.path) };
  } else if (typeof args[0] === "string") args[0] = { path: shorten(args[0]) };
  else if (args[0] && typeof args[0] === "object" && typeof args[0].path === "string") args[0] = { ...args[0], path: shorten(args[0].path) };
  return original.apply(this, args);
};
`;

// ---------------------------------------------------------------------------
// Owned resources and teardown
// ---------------------------------------------------------------------------

const ownedRoots = new Set<string>();
const children = new Set<ReturnType<typeof spawn>>();

afterEach(() => {
  for (const root of ownedRoots) fs.rmSync(root, { recursive: true, force: true });
  ownedRoots.clear();
});

interface ChildOutcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runHandler(entry: { readonly command: string; readonly args: readonly string[] }, env: NodeJS.ProcessEnv, stdin: Buffer): Promise<ChildOutcome> {
  return new Promise<ChildOutcome>((resolve, reject) => {
    const child = spawn(entry.command, [...entry.args], {
      cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
    });
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      children.delete(child);
      resolve({ code, stdout, stderr });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
}

const compiledReviewRelay = path.join(__dirname, "..", "src", "session-host", "native-review-hook-relay.js");
const SERVER_NAME = `pi_review_gate_${"0123456789abcdef".repeat(2)}`;

type HookHandler = { readonly command: string; readonly args: readonly string[] };
type HookInput = Record<string, unknown> & { hook_event_name: string };
interface StopOutput { readonly decision?: string; readonly reason?: string; readonly systemMessage?: string }

/** One activity fact exactly as the manager forwarded it to the real coordinator. */
type ForwardedActivity = { readonly sessionId: string } & Record<string, unknown>;

interface Row {
  readonly root: string;
  readonly workspace: string;
  /** A directory beside, never inside, the reviewed workspace. */
  readonly outside: string;
  readonly activity: ForwardedActivity[];
  readonly observations: NativeReviewToolObservation[];
  hook(input: HookInput): Promise<string>;
  prompt(promptId: string, text: string): Promise<StopOutput>;
  tool(promptId: string, call: ToolCall, options?: { readonly statusOnly?: boolean }): Promise<void>;
  stop(promptId: string, text: string, response: boolean): Promise<StopOutput>;
  /** Exact reviewer stdin bodies, in invocation order. */
  payloads(): string[];
  dispose(): Promise<void>;
}

interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly response: unknown;
}

const SESSION = "edcfbc98-30be-48b8-a9a9-3d78f289b754";

async function openRow(label: string, options: { readonly toolsOnly: boolean }): Promise<Row> {
  endpointTest.setSocketPathLimitForTests(4096);
  const root = fs.mkdtempSync(path.join(process.cwd(), `.prg-ce-${label}-`));
  ownedRoots.add(root);
  const workspace = path.join(root, "work");
  const outside = path.join(root, "outside");
  const agentDir = path.join(root, "agent");
  const home = path.join(root, "home");
  const captures = path.join(root, "reviewer-stdin");
  const packageRoot = path.join(root, "package");
  const dist = path.join(packageRoot, "dist", "src");
  for (const dir of [workspace, outside, agentDir, home, captures, path.join(dist, "session-host")]) fs.mkdirSync(dir, { recursive: true });
  for (const file of ["index.js", "session-host/reporter.js", "session-host/bootstrap-preload.js"]) {
    fs.writeFileSync(path.join(dist, file), "// Synthetic host entry, never executed.\n");
  }
  // Bound checkpoint Git discovery to the disposable workspace, never the checkout.
  execFileSync("git", ["init", "-q", "--template="], {
    cwd: workspace,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1" },
  });
  fs.writeFileSync(path.join(workspace, "notes.txt"), "before\n");
  const preload = path.join(root, "socket-path-shim.cjs");
  fs.writeFileSync(preload, SOCKET_PATH_PRELOAD, { mode: 0o600 });

  // FIXTURE reviewer: records the exact prompt it was given, always passes.
  const reviewerScript = `
    const fs = require('node:fs'); const p = require('node:path');
    let body = ''; process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { body += chunk; });
    process.stdin.on('end', () => {
      const dir = ${JSON.stringify(captures)};
      const n = fs.readdirSync(dir).length + 1;
      fs.writeFileSync(p.join(dir, 'call-' + String(n).padStart(3, '0') + '.txt'), body);
      process.stdout.write(JSON.stringify({ verdict: 'pass', summary: 'fixture pass', findings: [] }));
    });`;
  const settingsPath = path.join(agentDir, "fixture.json");
  const settings = {
    enabled: true,
    externalAgents: {
      claude: { adapter: "claude-cli", command: process.execPath, review: {} },
      fixture: { adapter: "generic-cli", command: process.execPath, review: { timeoutMs: 20_000, args: ["-e", reviewerScript] } },
    },
    review: {
      primaryClaudeCodeEnabled: true,
      primaryReviewers: [{ source: "external", id: "fixture" }],
      evidence: { primaryToolOnly: options.toolsOnly },
    },
  };
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir, SystemRoot: process.env.SystemRoot,
  };

  const activity: ForwardedActivity[] = [];
  const observations: NativeReviewToolObservation[] = [];
  const broker: NativeReviewStatusBroker = await createStatusBroker({ socketRoot: root });
  let launched: InstanceSpawnDescriptor | undefined;
  let confirmSession: (() => boolean | undefined) | undefined;
  const manager = new InstanceManager({
    packageRoot, piExecutable: process.execPath, statusRegistrar: broker,
    env, args: [], nativeHookRegistrar: broker,
    nativeCliLaunch: createNativeCliLauncher(normalizeConfig(settings)),
    nativeStatusObserverFactory: context => {
      confirmSession = () => context.emitConversationIdentity?.(SESSION);
      return { acceptHook: () => undefined, acceptFailure: () => undefined, dispose: () => undefined };
    },
    // Only the exact server name matters: managed payloads are kept for it alone.
    nativeMcpLane: {
      registrar: broker, serverName: SERVER_NAME,
      delegate: { listTools: async () => [], callTool: async () => ({ content: [{ type: "text", text: "unused" }] }) },
    },
    nativeReviewLane: createNativeReviewLaneOwner({
      settings: { env: { ...env, PI_REVIEW_GATE_CONFIG: settingsPath }, agentDir, resolvedHomeDir: home },
      admittedPiCommand: process.execPath,
      testHooks: {
        // The REAL coordinator; the wrapper only records what the manager forwards.
        createCoordinator: (deps) => {
          const real = createNativeReviewCoordinator(deps);
          const recorded: NativeReviewCoordinatorHandle = new Proxy(real, {
            get(target, property) {
              if (property === "noteToolActivity") {
                return (sessionId: string, fact: Parameters<NativeReviewCoordinatorHandle["noteToolActivity"]>[1]) => {
                  activity.push({ sessionId, ...fact });
                  target.noteToolActivity(sessionId, fact);
                };
              }
              if (property === "noteToolObservation") {
                return (observation: NativeReviewToolObservation) => {
                  observations.push(observation);
                  target.noteToolObservation(observation);
                };
              }
              const value: unknown = Reflect.get(target, property, target);
              return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
            },
          });
          return recorded;
        },
      },
    }),
    ptyFactory: (descriptor) => {
      launched = descriptor;
      let onExit: ((event: { exitCode: number }) => void) | undefined;
      return {
        pid: 820_754, cols: descriptor.cols, rows: descriptor.rows,
        onExit: (listener) => { onExit = listener; return { dispose() { onExit = undefined; } }; },
        onData: () => ({ dispose() {} }),
        on() {}, removeListener() {},
        write() {}, resize() {}, pause() {}, resume() {}, kill() { onExit?.({ exitCode: 0 }); },
      };
    },
  });

  const plugins: string[] = [];
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    try {
      await manager.dispose();
    } finally {
      await broker.dispose();
    }
    for (const plugin of plugins) assert.equal(fs.existsSync(plugin), false, "manager retirement released each staged plugin");
    assert.equal(children.size, 0, "every relay child and its stdio settled");
  };

  try {
    await manager.create({ workspace, backend: "claude", nativeCliTarget: "external:claude" });
    assert.ok(launched, "the native row started with the synthetic PTY");
    assert.equal(confirmSession?.(), true, "the synthetic status observer proved the root conversation");
    const reviewHandlers = new Map<string, HookHandler>();
    const statusHandlers = new Map<string, HookHandler[]>();
    // The review family is a staged plugin (`--plugin-dir`); the observe-only
    // status family is staged as a hook settings file (`--settings`).
    const stagedHookFiles: string[] = [];
    launched.args.forEach((arg, index) => {
      const value = launched!.args[index + 1];
      if (value === undefined) return;
      if (arg === "--plugin-dir") {
        plugins.push(value);
        stagedHookFiles.push(path.join(value, "hooks", "hooks.json"));
      } else if (arg === "--settings") {
        plugins.push(path.dirname(value));
        stagedHookFiles.push(value);
      }
    });
    for (const file of stagedHookFiles) {
      if (!fs.existsSync(file)) continue;
      const { hooks } = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks?: Record<string, { hooks: HookHandler[] }[]> };
      for (const [event, groups] of Object.entries(hooks ?? {})) {
        for (const handler of groups.flatMap((group) => group.hooks)) {
          if (handler.args[0] === compiledReviewRelay) reviewHandlers.set(event, handler);
          else if (/native-hook-relay\.js$/.test(String(handler.args[0]))) {
            statusHandlers.set(event, [...(statusHandlers.get(event) ?? []), handler]);
          }
        }
      }
    }
    for (const event of ["UserPromptSubmit", "Stop", "PostToolUse", "PostToolUseFailure"]) {
      assert.ok(reviewHandlers.has(event), `the staged review plugin answers ${event}`);
    }
    assert.ok(statusHandlers.has("PostToolUse"), "the staged status hooks report PostToolUse activity");
    const hookEnv = { ...launched.env, NODE_OPTIONS: `--require=${JSON.stringify(preload)}` };

    const runAll = async (input: HookInput, which: "review" | "status" | "both"): Promise<string> => {
      const stdin = Buffer.from(JSON.stringify(input));
      let reviewStdout = "";
      if (which !== "status") {
        const handler = reviewHandlers.get(input.hook_event_name)!;
        const child = await runHandler(handler, hookEnv, stdin);
        assert.equal(child.code, 0);
        assert.equal(child.stderr, "");
        reviewStdout = child.stdout;
      }
      if (which !== "review") {
        for (const handler of statusHandlers.get(input.hook_event_name) ?? []) {
          const child = await runHandler(handler, hookEnv, stdin);
          assert.equal(child.code, 0, child.stderr);
        }
      }
      return reviewStdout;
    };
    const parse = (stdout: string): StopOutput => stdout.trim() === "" ? {} : JSON.parse(stdout) as StopOutput;
    const row: Row = {
      root, workspace, outside, activity, observations,
      hook: (input) => runAll(input, "both"),
      async prompt(promptId, text) {
        return parse(await runAll({ session_id: SESSION, prompt_id: promptId, hook_event_name: "UserPromptSubmit", prompt: text, cwd: workspace }, "both"));
      },
      async tool(promptId, call, toolOptions = {}) {
        // Provider order is not guaranteed between the two plugins; the review
        // observation is delivered first, then the independent status fact.
        await runAll({
          session_id: SESSION, prompt_id: promptId, hook_event_name: "PostToolUse", cwd: workspace,
          transcript_path: path.join(root, "provider-transcript.jsonl"),
          tool_use_id: call.id, tool_name: call.name, tool_input: call.input, tool_response: call.response,
        }, toolOptions.statusOnly === true ? "status" : "both");
      },
      async stop(promptId, text, response) {
        return parse(await runAll({
          session_id: SESSION, prompt_id: promptId, hook_event_name: "Stop", cwd: workspace,
          last_assistant_message: text, stop_hook_active: response, background_tasks: [],
        }, "both"));
      },
      payloads() {
        return fs.readdirSync(captures).sort().map((name) => fs.readFileSync(path.join(captures, name), "utf8"));
      },
      dispose,
    };
    return row;
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Provider-shaped tool calls
// ---------------------------------------------------------------------------

function bash(id: string, command: string, stdout: string): ToolCall {
  return { id, name: "Bash", input: { command, description: "inspect" }, response: { stdout, stderr: "", interrupted: false } };
}

function edit(id: string, filePath: string, oldString: string, newString: string): ToolCall {
  return {
    id, name: "Edit",
    input: { file_path: filePath, old_string: oldString, new_string: newString },
    response: { filePath, oldString, newString, structuredPatch: [], userModified: false },
  };
}

function write(id: string, filePath: string, content: string): ToolCall {
  return { id, name: "Write", input: { file_path: filePath, content }, response: { type: "create", filePath, content } };
}

/** Returned before and after text, not the empty patch, proves an identical update. */
function identicalRewrite(id: string, filePath: string, content: string): ToolCall {
  return {
    id, name: "Write", input: { file_path: filePath, content },
    response: { type: "update", filePath, originalFile: content, content, structuredPatch: [], userModified: false },
  };
}

function read(id: string, filePath: string, content: string): ToolCall {
  return {
    id, name: "Read", input: { file_path: filePath },
    response: { type: "text", file: { filePath, content, numLines: 1, startLine: 1, totalLines: 1 } },
  };
}

/** Fifteen root calls with no positive write finding: shell inspection, built-in reads, and managed inspection. */
function inspectionBatch(row: Row, prefix: string): ToolCall[] {
  const notes = path.join(row.workspace, "notes.txt");
  return [
    bash(`${prefix}_gh_checks`, "gh pr checks 123", "lint\tpass\t1m\ttests\tpass\t4m"),
    bash(`${prefix}_git_status`, "git status --short", " M notes.txt"),
    bash(`${prefix}_git_diff`, "git diff", "-before\n+after"),
    bash(`${prefix}_git_diff_stat`, "git diff --stat", " notes.txt | 2 +-"),
    bash(`${prefix}_git_log`, "git log --oneline -5", "(no commits yet)"),
    bash(`${prefix}_rg_head`, "rg -n \"after\" . | head -20", "./notes.txt:1:after"),
    bash(`${prefix}_cat`, "cat notes.txt", "after"),
    bash(`${prefix}_ls`, "ls -la", "notes.txt"),
    bash(`${prefix}_wc`, "wc -l notes.txt", "1 notes.txt"),
    read(`${prefix}_read`, notes, "after\n"),
    { id: `${prefix}_grep`, name: "Grep", input: { pattern: "after", path: row.workspace }, response: { mode: "files_with_matches", filenames: [notes], numFiles: 1 } },
    { id: `${prefix}_glob`, name: "Glob", input: { pattern: "**/*.txt", path: row.workspace }, response: { filenames: [notes], numFiles: 1, truncated: false } },
    { id: `${prefix}_ls_tool`, name: "LS", input: { path: row.workspace }, response: "- notes.txt" },
    {
      id: `${prefix}_inspect`, name: `mcp__${SERVER_NAME}__SubtasksInspect`,
      input: { executionId: "exec-aa11", taskId: "task-bb22" },
      response: [{ type: "text", text: "SubtasksInspect: execute group exec-aa11, 0 active task(s).\n- task-bb22 · landed" }],
    },
    {
      id: `${prefix}_inspect_log`, name: `mcp__${SERVER_NAME}__SubtasksInspect`,
      input: { executionId: "exec-aa11", taskId: "task-bb22", evidence: { find: "landed" } },
      response: [{ type: "text", text: "SubtasksInspect: execute group exec-aa11, 0 active task(s).\n- task-bb22 · landed" }],
    },
  ];
}

function sessionEvidence(payload: string): string {
  // Native provenance: the hosted native lane, not the fixture, authored this prompt.
  assert.match(payload, /hosted native (coding-agent )?session/, "the reviewer prompt came through the native lane");
  const match = /<session_evidence>\n([\s\S]*?)\n<\/session_evidence>/.exec(payload);
  assert.ok(match, "the reviewer prompt carries a session evidence section");
  return match[1]!;
}

function assertPassed(output: StopOutput, label: string): void {
  assert.equal(output.decision, "block", `${label}: a review ran and its pass was transmitted (${output.systemMessage ?? "no notice"})`);
  assert.match(output.systemMessage ?? "", /passed/, label);
}

function assertNoReview(output: StopOutput, label: string): void {
  assert.equal(output.decision, undefined, `${label}: no review verdict (${output.systemMessage ?? "no notice"})`);
  // #754: quiet means no reviewer and no unreviewed-turn notice either.
  assert.doesNotMatch(output.systemMessage ?? "", /this turn was not reviewed|passed|changes requested|reviewer failed/,
    `${label}: no review notice`);
}

const MODES = [
  { name: "workspace", toolsOnly: false },
  { name: "Tools only", toolsOnly: true },
] as const;

// ---------------------------------------------------------------------------
// #754 reproducer: edit -> pass -> 15 read-only calls -> unchanged -> edit
// ---------------------------------------------------------------------------

for (const mode of MODES) {
  test(`#754 ${mode.name}: fifteen read-only calls after a pass add zero reviews, and the next edit adds exactly one`, { timeout: 180_000 }, async () => {
    const row = await openRow(mode.toolsOnly ? "ro-tools" : "ro-ws", { toolsOnly: mode.toolsOnly });
    try {
      const notes = path.join(row.workspace, "notes.txt");
      assert.deepEqual(await row.prompt("prompt_edit-1", "Change notes.txt from before to after."), {});
      fs.writeFileSync(notes, "after\n");
      await row.tool("prompt_edit-1", edit("toolu_edit_1", notes, "before", "after"));
      assertPassed(await row.stop("prompt_edit-1", "Changed notes.txt.", false), "the edit");
      assert.equal(row.payloads().length, 1, "the edit earned exactly one review");
      assert.match(sessionEvidence(row.payloads()[0]!), /toolu_edit_1|Edit/);

      // The response turn after the pass: inspection only, nothing changes.
      for (const call of inspectionBatch(row, "toolu_ro")) await row.tool("prompt_edit-1", call);
      const unchanged = await row.stop("prompt_edit-1", "Confirmed: checks pass and nothing else changed.", true);
      assertNoReview(unchanged, "the unchanged summary after fifteen read-only calls");
      assert.equal(row.payloads().length, 1, "fifteen read-only calls after a pass earned zero extra reviews");

      // A later real edit is reviewed exactly once.
      assert.deepEqual(await row.prompt("prompt_edit-2", "Append a second line."), {});
      fs.writeFileSync(notes, "after\nsecond\n");
      await row.tool("prompt_edit-2", edit("toolu_edit_2", notes, "after\n", "after\nsecond\n"));
      assertPassed(await row.stop("prompt_edit-2", "Appended a line.", false), "the second edit");
      assert.equal(row.payloads().length, 2, "the next edit earned exactly one new review");
      const second = sessionEvidence(row.payloads()[1]!);
      assert.match(second, /toolu_edit_2|second/);
      for (const name of ["TodoWrite", "ListMcpResourcesTool", "ReadMcpResourceTool"]) {
        await row.tool("prompt_edit-2", { id: `toolu_${name}`, name, input: {}, response: {} });
      }
      assertNoReview(await row.stop("prompt_edit-2", "Confirmed.", true), "the confirmation after the second pass");
      assert.equal(row.payloads().length, 2, "the confirmation adds nothing");
    } finally {
      await row.dispose();
    }
  });
}

// ---------------------------------------------------------------------------
// Outside-only direct edit and shell redirect: initial and after a pass
// ---------------------------------------------------------------------------

const OPERATIONS = [
  {
    name: "outside-only direct Write",
    perform(row: Row, id: string, target: string): ToolCall {
      fs.writeFileSync(target, `${id}\n`);
      return write(id, target, `${id}\n`);
    },
    tool: "Write",
    operation: /"file_path":/,
  },
  {
    name: "shell redirect to a disposable file",
    perform(row: Row, id: string, target: string): ToolCall {
      const command = `printf '%s\\n' ${id} > '${target.replaceAll("'", "'\\''")}'`;
      execFileSync("sh", ["-c", command], { cwd: row.workspace });
      return bash(id, command, "");
    },
    tool: "Bash",
    operation: /printf .* > /,
  },
  {
    name: "git diff with an output file",
    perform(row: Row, id: string, target: string): ToolCall {
      execFileSync("git", ["diff", `--output=${target}`], { cwd: row.workspace });
      assert.ok(fs.existsSync(target));
      return bash(id, `git diff --output='${target.replaceAll("'", "'\\''")}'`, "");
    },
    tool: "Bash",
    operation: /git diff --output=/,
  },
] as const;

/**
 * The reviewer's own prompt names this exact native call (projected by the
 * Claude review relay as `claude-cli/<tool> id=<tool_use_id>`), its operation,
 * and its target/effect path on that same call line.
 */
function assertOperationEvidence(payload: string, op: (typeof OPERATIONS)[number], id: string, target: string, label: string): void {
  assert.match(payload, /observed outside-workspace operation; no content delta was captured/);
  assert.doesNotMatch(payload, /no captured side-effect changes detected|review captured side effects below/);
  const evidence = sessionEvidence(payload);
  const call = evidence.split("\n").find((line) => line.includes(`tool_call claude-cli/${op.tool} id=${id} `));
  assert.ok(call, `${label}: the reviewer sees the native ${op.tool} call ${id}`);
  assert.match(call, op.operation, `${label}: the reviewer sees the operation`);
  assert.ok(call.includes(target), `${label}: the reviewer sees the target/effect path ${target}`);
}

// One row per mode carries all three operations: opening a row costs far more
// than the calls inside it, and each operation still has its own turn, targets,
// and exact review counts, first as initial work and then after that pass.
async function outsideOperationsAreReviewed(mode: (typeof MODES)[number]): Promise<void> {
  const row = await openRow(mode.toolsOnly ? "ops-t" : "ops-w", { toolsOnly: mode.toolsOnly });
  try {
    const notes = path.join(row.workspace, "notes.txt");
    let reviews = 0;
    // Reads alone never trigger.
    assert.deepEqual(await row.prompt("prompt_reads-1", "Look around only."), {});
    await row.tool("prompt_reads-1", read("toolu_read_only", notes, "before\n"));
    await row.tool("prompt_reads-1", { id: "toolu_grep_only", name: "Grep", input: { pattern: "before", path: row.workspace },
      response: { mode: "files_with_matches", filenames: [notes], numFiles: 1 } });
    assertNoReview(await row.stop("prompt_reads-1", "Only looked.", false), "reads alone");
    assert.equal(row.payloads().length, reviews, "reads alone earned no review");

    for (const [index, op] of OPERATIONS.entries()) {
      const prompt = `prompt_op${index}-1`;
      const review = async (phase: string, active: boolean): Promise<void> => {
        const id = `toolu_op${index}_${phase}`;
        const target = path.join(row.outside, `op${index}-${phase}-target.log`);
        await row.tool(prompt, op.perform(row, id, target));
        assertPassed(await row.stop(prompt, "Recorded the status.", active), `${phase} ${op.name}`);
        reviews += 1;
        assert.equal(row.payloads().length, reviews, `${phase} ${op.name} earned exactly one review`);
        assertOperationEvidence(row.payloads().at(-1)!, op, id, target, `${phase} ${op.name}`);
      };
      // Initial: the only effect is outside the reviewed workspace.
      assert.deepEqual(await row.prompt(prompt, "Record the status outside the workspace."), {});
      await review("initial", false);
      // The response turn after that pass: a read, then the same kind of effect.
      await row.tool(prompt, read(`toolu_op${index}_read`, notes, "before\n"));
      await review("after-pass", true);
      // A read-only confirmation adds nothing.
      await row.tool(prompt, read(`toolu_op${index}_final`, notes, "before\n"));
      assertNoReview(await row.stop(prompt, "Confirmed.", true), `a read-only confirmation after ${op.name}`);
      assert.equal(row.payloads().length, reviews, "reads after the pass earned nothing");
    }

    // An outside-only effect also counts after a pass earned by an ordinary
    // in-workspace edit.
    const op = OPERATIONS[0];
    const target = path.join(row.outside, "after-edit-target.log");
    assert.deepEqual(await row.prompt("prompt_edit-1", "Change notes.txt, then record the status."), {});
    fs.writeFileSync(notes, "after\n");
    await row.tool("prompt_edit-1", edit("toolu_edit", notes, "before", "after"));
    assertPassed(await row.stop("prompt_edit-1", "Changed notes.txt.", false), "the in-workspace edit");
    await row.tool("prompt_edit-1", op.perform(row, "toolu_after_edit", target));
    assertPassed(await row.stop("prompt_edit-1", "Also recorded the status.", true), "an outside effect after the edit's pass");
    assert.equal(row.payloads().length, reviews + 2, "the edit and the outside effect each earned one review");
    assertOperationEvidence(row.payloads().at(-1)!, op, "toolu_after_edit", target, "after the edit's pass");
  } finally {
    await row.dispose();
  }
}

test("#754 workspace: outside-only operations are reviewed with operation and target, initially and after a pass; reads alone are not", { timeout: 180_000 }, () => outsideOperationsAreReviewed(MODES[0]));
test("#754 Tools only: outside-only operations are reviewed with operation and target, initially and after a pass; reads alone are not", { timeout: 180_000 }, () => outsideOperationsAreReviewed(MODES[1]));

// ---------------------------------------------------------------------------
// #754: unknown commands with and without a delta, missing observations, and
// known writes that leave the workspace unchanged
// ---------------------------------------------------------------------------

for (const mode of MODES) {
  test(`#754 ${mode.name}: unknowns stay quiet without a delta, a delta qualifies only a snapshot, and known writes always qualify`, { timeout: 180_000 }, async () => {
    const row = await openRow(mode.toolsOnly ? "unk-t" : "unk-w", { toolsOnly: mode.toolsOnly });
    try {
      const notes = path.join(row.workspace, "notes.txt");
      assert.deepEqual(await row.prompt("prompt_unk-1", "Change notes.txt."), {});
      fs.writeFileSync(notes, "after\n");
      await row.tool("prompt_unk-1", edit("toolu_unk_edit", notes, "before", "after"));
      assertPassed(await row.stop("prompt_unk-1", "Changed.", false), "the edit");
      assert.equal(row.payloads().length, 1);

      // After the pass: a call whose review observation never arrived. Only the
      // independent activity fact reaches the lane; missing input is not a write.
      const before = row.observations.length;
      await row.tool("prompt_unk-1", bash("toolu_unk_missing", "fixture-update STATUS-ONLY", ""), { statusOnly: true });
      assert.equal(row.observations.length, before, "no observation was delivered for the status-only call");
      assert.ok(row.activity.some((fact) => fact.toolName === "Bash"), "its activity fact was delivered");
      assert.equal(row.activity.some((fact) => Object.hasOwn(fact, "readOnly") || Object.hasOwn(fact, "toolId")), false,
        "activity carries no read-only classification and no correlation ledger ids");
      assertNoReview(await row.stop("prompt_unk-1", "Checked the status.", true), "a post-pass call with missing evidence");
      assert.equal(row.payloads().length, 1, "missing evidence alone earned no review after the pass");

      // An unknown command with no delta is quiet in both modes.
      assert.deepEqual(await row.prompt("prompt_unk-2", "Run the fixture tool."), {});
      await row.tool("prompt_unk-2", bash("toolu_unk_nodelta", "fixture-update NO-DELTA", "ok"));
      assertNoReview(await row.stop("prompt_unk-2", "Ran it.", false), "an unknown command without a delta");
      assert.equal(row.payloads().length, 1);

      // The same unknown command with a real workspace delta: the snapshot
      // reviews the delta; Tools only has no positive finding and stays quiet.
      assert.deepEqual(await row.prompt("prompt_unk-3", "Run the fixture updater."), {});
      fs.writeFileSync(notes, "after\nupdated\n");
      await row.tool("prompt_unk-3", bash("toolu_unk_delta", "fixture-update NOTES", "ok"));
      const delta = await row.stop("prompt_unk-3", "Updated notes.", false);
      if (mode.toolsOnly) {
        assertNoReview(delta, "Tools only: an unknown command with a delta");
        assert.equal(row.payloads().length, 1);
      } else {
        assertPassed(delta, "workspace: an unknown command with a delta");
        assert.equal(row.payloads().length, 2, "the delta in a tool-active turn earned exactly one review");
        assert.match(row.payloads()[1]!, /updated/);
        assertNoReview(await row.stop("prompt_unk-3", "Confirmed.", true), "the unchanged confirmation");
      }
      const reviewed = row.payloads().length;

      // A known direct write is a positive finding even when it leaves the
      // workspace byte-identical, and it is reviewed again after the pass.
      const current = fs.readFileSync(notes, "utf8");
      assert.deepEqual(await row.prompt("prompt_unk-4", "Rewrite notes.txt as is."), {});
      await row.tool("prompt_unk-4", write("toolu_same_write", notes, current));
      assertPassed(await row.stop("prompt_unk-4", "Rewrote notes.txt.", false), "an unchanged known write");
      assert.equal(row.payloads().length, reviewed + 1);
      assert.match(sessionEvidence(row.payloads().at(-1)!), /toolu_same_write|Write/);
      // #316: its returned result reports no patch, so its outcome is unknown
      // and the recognized write stays eligible after the pass.
      await row.tool("prompt_unk-4", write("toolu_same_write_again", notes, current));
      assertPassed(await row.stop("prompt_unk-4", "Rewrote it again.", true), "an unknown-outcome known write after the pass");
      assert.equal(row.payloads().length, reviewed + 2, "a post-pass known write earned exactly one more review");
      // #316: a rewrite whose own returned result proves it identical, beside a
      // read, is not new work after the pass.
      await row.tool("prompt_unk-4", identicalRewrite("toolu_same_write_proved", notes, current));
      await row.tool("prompt_unk-4", read("toolu_unk_final_read", notes, current));
      assertNoReview(await row.stop("prompt_unk-4", "Confirmed.", true), "a proved identical rewrite and a read after the second pass");
      assert.equal(row.payloads().length, reviewed + 2, "the proved no-op after the pass added nothing");
    } finally {
      await row.dispose();
    }
  });
}
