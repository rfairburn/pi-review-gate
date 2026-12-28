// #754 Primary automatic-review invocation eligibility on the Pi entrypoint.
//
// Coverage boundary: these suites drive the REAL extension hooks
// (`activate()` from src/index plus its tool_call/tool_result/agent_end/
// agent_settled handlers, real review windows, real snapshot/Git evidence and a
// real reviewer child process) through the fixture Pi host from
// entrypoint-harness. They are NOT native Pi coverage: no Pi binary, model,
// tool executor or TUI runs, and tool events are emitted by the fixture in
// Pi's call -> effect -> result order. The reviewer is a generic-cli fake that
// records every invocation and the exact stdin prompt it actually received, so
// the assertions below are about real reviewer input, not bundle internals.
//
// Both Primary evidence methods are covered: Tools only
// (`review.evidence.primaryToolOnly: true`) and Tools + workspace changes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { activate } from "../src/index";
import {
  createSessionRuntime,
  indexTestConfig,
  reviewToolRegistry,
  testActivation,
  trigger,
  triggerAgentEnd,
} from "./entrypoint-harness";

type Mode = { label: "Tools only" | "Tools + workspace"; primaryToolOnly: boolean; methodLine: RegExp };
const MODES: readonly Mode[] = [
  { label: "Tools only", primaryToolOnly: true, methodLine: /^WARNING: Review evidence method: Tools only\. /m },
  { label: "Tools + workspace", primaryToolOnly: false, methodLine: /^Review evidence method: Tools \+ workspace changes\.$/m },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The retained tool-evidence line the reviewer receives for one call. */
function evidenceCallLine(toolName: string, path: string, rest: string): RegExp {
  return new RegExp(`^- #\\d+ tool_call ${escapeRegExp(toolName)} id=call-\\d+ paths=${escapeRegExp(path)}${rest}`, "m");
}

/** Fake pass reviewer that counts invocations and saves each invocation's
 * actual stdin prompt as prompt-<n>.txt in its capture directory. */
function capturingPassReviewer(captureDir: string) {
  return {
    adapter: "generic-cli" as const,
    command: process.execPath,
    args: [],
    review: {
      args: ["-e", [
        "const fs=require('node:fs');const path=require('node:path');",
        `const dir=${JSON.stringify(captureDir)};`,
        "const countPath=path.join(dir,'count');",
        "const n=(fs.existsSync(countPath)?Number(fs.readFileSync(countPath,'utf8')):0)+1;",
        "fs.writeFileSync(countPath,String(n));",
        "let prompt='';process.stdin.setEncoding('utf8');",
        "process.stdin.on('data',(c)=>{prompt+=c;});",
        "process.stdin.on('end',()=>{fs.writeFileSync(path.join(dir,'prompt-'+n+'.txt'),prompt);",
        "process.stdout.write(JSON.stringify({verdict:'pass',summary:'fixture reviewer passed',findings:[]}));});",
      ].join("")],
      timeoutMs: 15000,
    },
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 });
}

/** One Primary session on a disposable Git workspace with a sibling
 * outside-the-review-root directory. Everything lives under `root`. */
async function primarySession(root: string, mode: Mode) {
  const ws = join(root, "ws");
  const outside = join(root, "outside");
  const capture = join(root, "reviewer");
  await mkdir(join(ws, "src"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(capture, { recursive: true });
  await writeFile(join(ws, "index.ts"), "export const value = 'before';\n", "utf8");
  await writeFile(join(ws, "README.md"), "# fixture\n\nimplementation notes\n", "utf8");
  await writeFile(join(ws, "src", "util.ts"), "export const util = 1;\n", "utf8");
  git(ws, "init", "-q");
  git(ws, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "add", "-A");
  git(ws, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "fixture base");
  const configPath = join(root, "review-gate.json");
  await writeFile(configPath, JSON.stringify({
    ...indexTestConfig,
    externalAgents: { capture: capturingPassReviewer(capture) },
    review: { activeReviewers: [{ source: "external", id: "capture" }], evidence: { primaryToolOnly: mode.primaryToolOnly } },
  }), "utf8");
  process.env.PI_REVIEW_GATE_CONFIG = configPath;
  delete process.env.PI_REVIEW_GATE_DISABLED;

  const s = createSessionRuntime("primary-invocation-eligibility", join(root, "session.jsonl"), ws);
  await activate({ ...s.pi, ...reviewToolRegistry() }, testActivation());
  await trigger(s.hooks, "session_start", { type: "session_start", reason: "startup" }, s.ctx);
  let callIds = 0;
  /** Pi order for one tool: tool_call, the tool's own effect, tool_result. */
  const tool = async (toolName: string, input: Record<string, unknown>, effect: () => unknown = () => undefined, result = "completed") => {
    const toolCallId = `call-${++callIds}`;
    await trigger(s.hooks, "message_end", { message: { role: "assistant",
      content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: input }] } }, s.ctx);
    await trigger(s.hooks, "tool_call", { cwd: ws, toolCallId, toolName, input }, s.ctx);
    const output = await effect();
    await trigger(s.hooks, "tool_result", {
      cwd: ws, toolCallId, toolName, input,
      result: typeof output === "string" && output.length > 0 ? output : result,
    }, s.ctx);
  };
  const SUMMARY = "Implemented the requested change.";
  /** A model response in the current window that ends with the same summary. */
  const respond = async (act: () => Promise<unknown> = async () => {}) => {
    await trigger(s.hooks, "before_agent_start", { cwd: ws }, s.ctx);
    await act();
    await triggerAgentEnd(s.hooks, { cwd: ws, messages: [{ role: "assistant", content: SUMMARY }] }, s.ctx);
  };
  const turn = async (text: string, act: () => Promise<unknown> = async () => {}) => {
    await trigger(s.hooks, "input", { cwd: ws, text, source: "user" }, s.ctx);
    await respond(act);
  };
  const reviews = async () => Number(await readFile(join(capture, "count"), "utf8").catch(() => "0"));
  const prompt = (n: number) => readFile(join(capture, `prompt-${n}.txt`), "utf8");
  const close = () => trigger(s.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, s.ctx);
  return { ...s, ws, outside, tool, respond, turn, reviews, prompt, close };
}

type Session = Awaited<ReturnType<typeof primarySession>>;

/** A direct workspace edit through the write tool. */
async function editIndex(s: Session, content: string): Promise<void> {
  const path = join(s.ws, "index.ts");
  await s.tool("write", { path, content }, () => writeFile(path, content, "utf8"));
}

/** Fifteen clear read-only inspections a Primary model routinely issues. The
 * Git commands really run against the fixture repository (refreshing its
 * index stat cache, as a real `git status` does); `gh`, `rg`, Subtasks and
 * shell-log reads are emitted with representative results only. */
async function fifteenClearReads(s: Session): Promise<number> {
  const runGit = (...args: string[]) => () => git(s.ws, ...args);
  const readText = (path: string) => () => readFile(path, "utf8");
  const reads: Array<[string, Record<string, unknown>, () => unknown]> = [
    ["bash", { command: "gh pr checks 123" }, () => "build\tpass\t1m\thttps://example.invalid/checks/1"],
    ["bash", { command: "git status" }, runGit("status")],
    ["bash", { command: "git diff" }, runGit("diff")],
    ["bash", { command: "git log --oneline -5" }, runGit("log", "--oneline", "-5")],
    ["bash", { command: "rg -n \"implementation\" . | head -20" }, () => "README.md:3:implementation notes"],
    ["bash", { command: "rg --files | head -50" }, () => "README.md\nindex.ts\nsrc/util.ts"],
    ["read", { path: join(s.ws, "index.ts") }, readText(join(s.ws, "index.ts"))],
    ["read", { path: join(s.ws, "README.md") }, readText(join(s.ws, "README.md"))],
    ["read", { path: join(s.ws, "src", "util.ts") }, readText(join(s.ws, "src", "util.ts"))],
    ["SubtasksInspect", { taskId: "task-1" }, () => "task-1: running"],
    ["ShellLog", { id: "shell-1" }, () => "watch: 0 errors"],
    ["bash", { command: "cat index.ts" }, readText(join(s.ws, "index.ts"))],
    ["bash", { command: "ls -la" }, () => "README.md\nindex.ts\nsrc"],
    ["bash", { command: "git show --stat HEAD" }, runGit("show", "--stat", "HEAD")],
    ["bash", { command: "sed -n 1,20p README.md" }, readText(join(s.ws, "README.md"))],
  ];
  for (const [toolName, input, effect] of reads) await s.tool(toolName, input, effect);
  return reads.length;
}

async function assertNoOwnedLeftovers(root: string): Promise<void> {
  await assert.rejects(stat(root), { code: "ENOENT" }, "the test-owned fixture root was removed");
}

for (const mode of MODES) {
  // "pass response": the reads are the model's response to the actual pass in
  // the same window. "new prompt": a new user prompt after the pass opens a
  // fresh window whose only activity is the reads. Every response ends with
  // the same (unchanged) assistant summary.
  for (const followUp of ["pass response", "new prompt"] as const) test(`#754 Primary ${mode.label}: 15 clear reads as a ${followUp} after a pass start no review; the next edit starts exactly one`, async () => {
    const root = await mkdtemp(join(tmpdir(), "prg-754-reads-"));
    let s: Session | undefined;
    try {
      s = await primarySession(root, mode);
      await s.turn("implement the change", () => editIndex(s!, "export const value = 'implemented';\n"));
      assert.equal(await s.reviews(), 1, "the initial edit is reviewed once");
      assert.equal(s.sent.length, 1, "the pass is transmitted once");
      assert.match(s.sent[0]!.message, /Gate verdict: pass/);
      const first = await s.prompt(1);
      assert.match(first, mode.methodLine, "the reviewer input discloses the configured evidence method");
      assert.match(first, /^\+export const value = 'implemented';$/m, "the reviewer saw the initial edit's diff");

      let readCount = 0;
      const reads = async () => { readCount = await fifteenClearReads(s!); };
      if (followUp === "pass response") await s.respond(reads);
      else await s.turn("check the PR checks and the repository state", reads);
      assert.equal(readCount, 15);
      assert.equal(await s.reviews(), 1, "15 clear reads with an unchanged summary start zero additional reviews");
      assert.equal(s.sent.length, 1, "no additional transmission after the read-only response");
      assert.deepEqual(git(s.ws, "status", "--porcelain").trim(), "M index.ts", "the reads left the workspace unchanged");

      await s.respond(async () => {
        for (let i = 0; i < 15; i++) await s!.tool("bash", { command: "unknown --flag-" + i });
      });
      assert.equal(await s.reviews(), 1, "15 unknown commands add no reviews");

      const secondEdit = () => editIndex(s!, "export const value = 'second edit';\n");
      if (followUp === "pass response") await s.respond(secondEdit);
      else await s.turn("make the next edit", secondEdit);
      assert.equal(await s.reviews(), 2, "the next edit starts exactly one new review");
      assert.equal(s.sent.length, 2);
      const second = await s.prompt(2);
      assert.match(second, mode.methodLine);
      assert.match(second, /^\+export const value = 'second edit';$/m, "the new review's actual input carries the new edit's diff");
      await s.respond();
      assert.equal(await s.reviews(), 2, "the reviewed edit is not reviewed again");
    } finally {
      await s?.close();
      await rm(root, { recursive: true, force: true });
    }
    await assertNoOwnedLeftovers(root);
  });

  test(`#754 Primary ${mode.label}: cd && checks the changed directory and keeps outside writes eligible`, async () => {
    // One spelling throughout: a Windows temp folder can be an 8.3 short name.
    const root = await realpath(await mkdtemp(join(tmpdir(), "prg-754-cd-")));
    let s: Session | undefined;
    try {
      s = await primarySession(root, mode);
      await s.turn("edit index.ts", () => editIndex(s!, "reviewed\n"));
      const redirect = (directory: string) => s!.tool("bash", { command: `cd ${directory} && echo updated > index.ts` },
        () => writeFile(join(s!.ws, directory, "index.ts"), "updated\n"));
      await s.respond(() => redirect("src"));
      assert.equal(await s.reviews(), 2, "the unchanged root index.ts cannot hide a change in src");
      // A captured change is named as the patch names it, with "/" on every platform.
      const changed = mode.primaryToolOnly ? join("src", "index.ts") : "src/index.ts";
      assert.match(await s.prompt(2), evidenceCallLine("bash", changed, " risks=shell_redirection:"));
      await writeFile(join(s.outside, "index.ts"), "updated\n");
      await s.respond(() => redirect("../outside"));
      assert.equal(await s.reviews(), 3, "an outside write needs no content change");
      assert.match(await s.prompt(3), evidenceCallLine("bash", join("..", "outside", "index.ts"), " risks=shell_redirection:"));
    } finally {
      await s?.close();
      await rm(root, { recursive: true, force: true });
    }
    await assertNoOwnedLeftovers(root);
  });

  for (const writer of ["direct", "shell"] as const) {
    test(`#754 Primary ${mode.label}: ${writer} outside-only writes reach the reviewer initially and after a pass; the same outside reads do not trigger`, async () => {
      const root = await mkdtemp(join(tmpdir(), `prg-754-outside-${writer}-`));
      let s: Session | undefined;
      try {
        s = await primarySession(root, mode);
        const target = join(s.outside, "outside-effect.txt");
        const write = async (content: string) => {
          if (writer === "direct") {
            await s!.tool("write", { path: target, content }, () => writeFile(target, content, "utf8"));
          } else {
            const command = `printf '%s\\n' '${content}' > '${target}'`;
            await s!.tool("bash", { command }, () => { execFileSync("sh", ["-c", command], { cwd: s!.ws, timeout: 10_000 }); return ""; });
          }
        };
        const outsideReads = async () => {
          await s!.tool("read", { path: target }, () => readFile(target, "utf8"));
          await s!.tool("bash", { command: `cat '${target}'` }, () => readFile(target, "utf8"));
        };
        /** Operation + target (+ effect) as the reviewer receives it. */
        const operationLine = (content: string) => writer === "direct"
          ? evidenceCallLine("write", target, `: \\{.*"content":"${escapeRegExp(content)}"`)
          : evidenceCallLine("bash", target, ` risks=shell_redirection: ${escapeRegExp(`printf '%s\\n' '${content}' > '${target}'`)}$`);

        // Initial: the window's first assessment has only the outside write.
        await s.turn("update the outside file", () => write("initial outside effect"));
        assert.equal(await s.reviews(), 1, "an initial outside-only write is reviewed");
        const initialPrompt = await s.prompt(1);
        assert.match(initialPrompt, mode.methodLine);
        assert.match(initialPrompt, operationLine("initial outside effect"), "initial reviewer input carries the operation, target and effect");
        assert.match(initialPrompt, /^\+initial outside effect$/m, "#1222: initial reviewer input carries the outside file's actual diff");
        assert.doesNotMatch(initialPrompt, /outside_workspace/);
        assert.equal(git(s.ws, "status", "--porcelain").trim(), "", "nothing inside the workspace changed");

        await s.respond(outsideReads);
        assert.equal(await s.reviews(), 1, "reading the same outside target after the pass does not trigger");

        // After the pass: a fresh outside-only write is reviewed exactly once.
        await s.respond(() => write("after pass outside effect"));
        assert.equal(await s.reviews(), 2, "an outside-only write after a pass is reviewed");
        const afterPassPrompt = await s.prompt(2);
        assert.match(afterPassPrompt, mode.methodLine);
        assert.match(afterPassPrompt, operationLine("after pass outside effect"), "after-pass reviewer input carries the new operation, target and effect");
        assert.match(afterPassPrompt, /^-initial outside effect$/m, "#1222: the captured before-content is the last reviewed one");
        assert.match(afterPassPrompt, /^\+after pass outside effect$/m);

        await s.respond(outsideReads);
        assert.equal(await s.reviews(), 2, "the same outside reads after the second pass do not trigger");
        assert.equal(await readFile(target, "utf8"), writer === "direct" ? "after pass outside effect" : "after pass outside effect\n");
      } finally {
        await s?.close();
        await rm(root, { recursive: true, force: true });
      }
      await assertNoOwnedLeftovers(root);
    });
  }
}

for (const mode of MODES) {
  test(`#754 Primary ${mode.label}: outside reads alone in a fresh window start no review`, async () => {
    const root = await mkdtemp(join(tmpdir(), "prg-754-outside-reads-"));
    let s: Session | undefined;
    try {
      s = await primarySession(root, mode);
      const target = join(s.outside, "existing.txt");
      await writeFile(target, "pre-existing outside content\n", "utf8");
      await s.turn("look at the outside file", async () => {
        await s!.tool("read", { path: target }, () => readFile(target, "utf8"));
        await s!.tool("bash", { command: `cat '${target}'` }, () => readFile(target, "utf8"));
      });
      assert.equal(await s.reviews(), 0, "outside reads alone start no review");
      assert.deepEqual(await readdir(join(root, "reviewer")), [], "the reviewer was never invoked");
      assert.equal(await readFile(target, "utf8"), "pre-existing outside content\n", "the outside file is unchanged");
    } finally {
      await s?.close();
      await rm(root, { recursive: true, force: true });
    }
    await assertNoOwnedLeftovers(root);
  });
}

// #754 corrected contract: positive write detection only. An unknown command
// or a read is never a write by itself; under Tools + workspace changes an
// actual new workspace delta in a tool-active turn qualifies independently,
// while Tools only stays quiet for it. A known write is reviewed even when it
// leaves the workspace unchanged initially, not on confirmation. An idle
// workspace delta never starts a review.
const UNKNOWN_COMMAND = "node scripts/generate.js";

for (const mode of MODES) {
  test(`#754 Primary ${mode.label}: an unknown command without a delta starts no review, initially or after a pass`, async () => {
    const root = await mkdtemp(join(tmpdir(), "prg-754-unknown-quiet-"));
    let s: Session | undefined;
    try {
      s = await primarySession(root, mode);
      const unknown = () => s!.tool("bash", { command: UNKNOWN_COMMAND }, () => "generated nothing");
      await s.turn("run the generator", unknown);
      assert.equal(await s.reviews(), 0, "an unknown command alone is not a write");
      assert.equal(git(s.ws, "status", "--porcelain").trim(), "", "the workspace is unchanged");

      await s.turn("implement the change", () => editIndex(s!, "export const value = 'implemented';\n"));
      assert.equal(await s.reviews(), 1, "the edit is reviewed once");
      await s.respond(unknown);
      assert.equal(await s.reviews(), 1, "an unknown command without a delta after the pass starts no review");
      await s.respond(unknown);
      assert.equal(await s.reviews(), 1, "repeating it still starts no review");
      assert.equal(s.sent.length, 1, "no additional transmission");
    } finally {
      await s?.close();
      await rm(root, { recursive: true, force: true });
    }
    await assertNoOwnedLeftovers(root);
  });

  test(`#754 Primary ${mode.label}: an actual delta from an unknown command or a read ${mode.primaryToolOnly ? "stays quiet" : "qualifies initially but not on confirmation"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "prg-754-unknown-delta-"));
    let s: Session | undefined;
    try {
      s = await primarySession(root, mode);
      const generated = join(s.ws, "generated.ts");
      const unknownWriting = (content: string) => () => s!.tool("bash", { command: UNKNOWN_COMMAND },
        async () => { await writeFile(generated, content, "utf8"); return "generated"; });
      // Pi omits transient discovery input and output but keeps the activity fact.
      const readWriting = (content: string) => () => s!.tool("read", { path: "README.md" },
        async () => { await writeFile(generated, content, "utf8"); return readFile(join(s!.ws, "README.md"), "utf8"); });
      const expected = mode.primaryToolOnly ? 0 : 1;

      await s.turn("run the generator", unknownWriting("export const generated = 1;\n"));
      assert.equal(await s.reviews(), expected, mode.primaryToolOnly
        ? "Tools only stays quiet without a positive write observation"
        : "an actual delta in a tool-active turn is reviewed");
      if (!mode.primaryToolOnly) assert.match(await s.prompt(1), /^\+export const generated = 1;$/m, "the reviewer saw the actual delta");

      // A read cannot attribute concurrent drift to the confirming session.
      await s.respond(readWriting("export const generated = 2;\n"));
      assert.equal(await s.reviews(), expected, "an unrelated delta after the pass stays quiet");

      // No delta and no positive write: the pass stands.
      await s.respond(() => s!.tool("bash", { command: "cat generated.ts" }, () => readFile(generated, "utf8")));
      assert.equal(await s.reviews(), expected, "a read without a delta after the pass starts no review");
    } finally {
      await s?.close();
      await rm(root, { recursive: true, force: true });
    }
    await assertNoOwnedLeftovers(root);
  });

  test(`#754 Primary ${mode.label}: an unchanged target cannot hide an untargeted write`, async () => {
    const root = await mkdtemp(join(tmpdir(), "prg-754-mixed-write-"));
    let s: Session | undefined;
    try {
      s = await primarySession(root, mode);
      await s.turn("edit index.ts", () => editIndex(s!, "first edit\n"));
      assert.equal(await s.reviews(), 1);
      await s.respond(() => s!.tool("bash", { command: "touch index.ts; sed -i 's/before/after/' src/util.ts" }));
      assert.equal(await s.reviews(), 2, "the second operation still has an indeterminate outcome");
    } finally {
      await s?.close();
      await rm(root, { recursive: true, force: true });
    }
    await assertNoOwnedLeftovers(root);
  });

  test(`#754 Primary ${mode.label}: an unchanged known write is reviewed initially but not during confirmation`, async () => {
    const root = await mkdtemp(join(tmpdir(), "prg-754-unchanged-write-"));
    let s: Session | undefined;
    try {
      s = await primarySession(root, mode);
      const original = await readFile(join(s.ws, "index.ts"), "utf8");
      await s.turn("rewrite index.ts", () => editIndex(s!, original));
      assert.equal(git(s.ws, "status", "--porcelain").trim(), "", "the known write left the workspace unchanged");
      assert.equal(await s.reviews(), 1, "an unchanged known write is reviewed");
      assert.match(await s.prompt(1), mode.methodLine);
      assert.match(await s.prompt(1), /^- #\d+ tool_call write id=call-\d+ paths=\S*index\.ts: /m, "the reviewer saw the write operation");

      await s.respond(() => editIndex(s!, original));
      assert.equal(await s.reviews(), 1, "an identical confirmation rewrite leaves the pass standing");
      assert.equal(s.sent.length, 1);
    } finally {
      await s?.close();
      await rm(root, { recursive: true, force: true });
    }
    await assertNoOwnedLeftovers(root);
  });

  test(`#754 Primary ${mode.label}: an idle workspace delta starts no review, initially or after a pass`, async () => {
    const root = await mkdtemp(join(tmpdir(), "prg-754-idle-delta-"));
    let s: Session | undefined;
    try {
      s = await primarySession(root, mode);
      const external = join(s.ws, "external.ts");
      await s.turn("think about the change", () => writeFile(external, "export const external = 1;\n", "utf8"));
      assert.equal(await s.reviews(), 0, "a delta without tool activity never starts a review");

      await s.turn("implement the change", () => editIndex(s!, "export const value = 'implemented';\n"));
      assert.equal(await s.reviews(), 1, "the edit is reviewed once");
      await s.respond(() => writeFile(external, "export const external = 2;\n", "utf8"));
      assert.equal(await s.reviews(), 1, "an idle delta after the pass starts no review");
    } finally {
      await s?.close();
      await rm(root, { recursive: true, force: true });
    }
    await assertNoOwnedLeftovers(root);
  });
}
