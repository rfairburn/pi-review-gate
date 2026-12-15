import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClaudeCliAdapter } from "../src/adapters/claude-cli";

test("Claude reviewer streams native activity without exposing its final JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-claude-review-"));
  try {
    const windows = process.platform === "win32";
    const script = join(dir, windows ? "claude-reviewer.mjs" : "claude.mjs");
    const argvPath = join(dir, "argv.json");
    const review = JSON.stringify({ verdict: "pass", summary: "claude ok", findings: [] });
    await writeFile(script, [
      "#!/usr/bin/env node",
      "import {writeFileSync} from 'node:fs';",
      `writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));`,
      "process.stdin.resume();process.stdin.on('end',()=>{",
      "const events=[",
      "{type:'system',subtype:'init',session_id:'claude-session'},",
      "{type:'assistant',message:{content:[{type:'tool_use',id:'read-1',name:'Read',input:{file_path:'/repo/a.ts'}},{type:'text',text:" + JSON.stringify(review) + "}]}},",
      "{type:'user',message:{content:[{type:'tool_result',tool_use_id:'read-1',content:'private source'}]}},",
      "{type:'result',session_id:'claude-session',result:" + JSON.stringify(review) + ",usage:{input_tokens:10,output_tokens:2},total_cost_usd:0.01}",
      "];process.stdout.write(events.map(JSON.stringify).join('\\n')+'\\n');});",
    ].join("\n"), "utf8");
    let command = script;
    let env: Record<string, string> | undefined;
    if (windows) {
      // Windows refuses a direct .mjs spawn (EFTYPE), and the adapter
      // prepends its flags ahead of the configured args, so the script
      // path cannot follow the host Node directly; the configured command
      // is therefore a real sibling .cmd shim: exclusive CRLF,
      // DisableDelayedExpansion, the host Node through a scoped
      // environment variable rather than PATH, the quoted sibling script
      // through %~dp0, and %* forwarding the adapter's full argv with
      // genuine inherited stdin and stdout and the script's exit code.
      command = join(dir, "claude.cmd");
      await writeFile(command, [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        '"%PRG_TEST_REVIEWER_NODE%" "%~dp0claude-reviewer.mjs" %*',
        "",
      ].join("\r\n"), { flag: "wx", encoding: "utf8" });
      env = { PRG_TEST_REVIEWER_NODE: process.execPath };
    } else {
      await chmod(script, 0o755);
    }

    const activity: string[] = [];
    const result = await new ClaudeCliAdapter({ id: "claude", adapter: "claude-cli", command, env, timeoutMs: 15000 }).run({
      id: "claude", cwd: dir, prompt: "review", bundleDir: dir, timeoutMs: 15000,
      onUpdate: (message) => activity.push(message),
    });
    const argv: string[] = JSON.parse(await readFile(argvPath, "utf8"));

    assert.equal(result.verdict, "pass");
    assert.equal(result.usage?.costTotal, 0.01);
    assert.equal(argv[argv.indexOf("--output-format") + 1], "stream-json");
    assert.ok(argv.includes("--verbose") && argv.includes("--include-partial-messages"));
    assert.deepEqual(activity, ["model turn started", "read · /repo/a.ts", "read completed", "model turn completed"]);
    assert.equal(activity.some((message) => message.includes("claude ok") || message.includes("private source")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
