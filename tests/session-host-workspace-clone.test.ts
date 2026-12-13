import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import * as runner from "../src/adapters/process";
import * as discovery from "../src/application-command";
import { prepareWorkspaceClone } from "../src/session-host/workspace-clone";

const url = "git@fixture.invalid:project.git";

test("only absolute PATH entries supply Git and its exit code decides success at the exact destination", async t => {
  const root = mkdtempSync(join(tmpdir(), "direct-clone-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const windows = process.platform === "win32";
  const git = join(root, windows ? "git.exe" : "git");
  writeFileSync(git, "", { mode: 0o755 });
  const saved = process.env;
  t.after(() => { process.env = saved; });
  const pathKey = windows ? "Path" : "PATH";
  process.env = { [pathKey]: ["", ".", "relative", windows ? `"${root}"` : root].join(delimiter) };
  const lookup = t.mock.method(discovery, "resolveApplicationCommand");
  const workspace = join(root, "new folder");
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(runner, "runPromptProcess", async (input: Parameters<typeof runner.runPromptProcess>[0]) => {
    calls++;
    assert.deepEqual(input.args, ["clone", "--branch", "feature/topic", "--", url, workspace]);
    assert.equal(input.command, git);
    assert.equal(input.cwd, windows ? root : process.cwd());
    assert.equal(input.env?.[pathKey], root);
    assert.equal(input.signal, controller.signal);
    assert.ok(input.timeoutMs > 0 && input.timeoutMs <= 300_000);
    assert.equal(input.env?.GIT_TERMINAL_PROMPT, "0");
    assert.deepEqual(readdirSync(root), [windows ? "git.exe" : "git"]);
    return { code: 0 };
  });
  const result = await prepareWorkspaceClone(workspace, { clone: { url, branch: "feature/topic" } }, controller.signal);
  assert.deepEqual(result, { ok: true, workspace });
  assert.deepEqual(lookup.mock.calls[0].arguments[1], { PATH: root });
  assert.equal(lookup.mock.calls[0].arguments[3], process.cwd());
  assert.equal(calls, 1);
});

test("a stalled Git lookup settles on cancellation or deadline and never spawns late", { timeout: 5_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "stalled-clone-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => clock.signal);
  let finishLookup!: (command: string) => void;
  t.mock.method(discovery, "resolveApplicationCommand", () => new Promise<string>(resolve => {
    finishLookup = resolve;
  }));
  const spawn = t.mock.method(runner, "runPromptProcess", async () => ({ code: 0 }));
  for (const reason of ["cancelled", "timeout"]) {
    const caller = new AbortController();
    const pending = prepareWorkspaceClone(join(root, "workspace"), { clone: { url } }, caller.signal);
    (reason === "cancelled" ? caller : clock).abort();
    assert.deepEqual(await pending, { ok: false, reason });
    finishLookup(join(root, "git"));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(spawn.mock.callCount(), 0);
  }
  assert.equal(timeout.mock.calls[0].arguments[0], 300_000);
});

test("failed, timed out and cancelled clones leave Git's partial files alone", async t => {
  const root = mkdtempSync(join(tmpdir(), "partial-clone-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  t.mock.method(runner, "runPromptProcess", async () => {
    writeFileSync(join(root, "partial"), "inspect me");
    return [{ code: 1 }, { code: 0, timedOut: true }, { code: null, aborted: true }][calls++];
  });
  for (const reason of ["git", "timeout", "cancelled"]) {
    const result = await prepareWorkspaceClone(root, { clone: { url } }, new AbortController().signal);
    assert.deepEqual(result, { ok: false, reason });
    assert.equal(readFileSync(join(root, "partial"), "utf8"), "inspect me");
  }
  assert.equal(calls, 3);
});

test("an empty repository clones directly via the owner's SSH setup", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "empty-clone-")));
  const saved = process.env;
  t.after(() => {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const remote = join(root, "empty.git");
  const ssh = join(root, "ssh.cjs");
  writeFileSync(ssh, 'require("node:child_process").execFileSync("git", ["upload-pack", process.env.TEST_REMOTE], { stdio: "inherit" });');
  process.env = {
    ...saved, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "unused"),
    TEST_REMOTE: remote, GIT_SSH_VARIANT: "simple",
    GIT_SSH_COMMAND: `"${process.execPath}" "${ssh}"`.replaceAll("\\", "/"),
  };
  execFileSync("git", ["init", "--bare", "-q", remote]);
  const workspace = join(root, "workspace");
  const result = await prepareWorkspaceClone(workspace, { clone: { url } }, new AbortController().signal);
  assert.deepEqual(result, { ok: true, workspace });
  assert.deepEqual(readdirSync(workspace), [".git"]);
  assert.deepEqual(readdirSync(root).sort(), ["empty.git", "ssh.cjs", "workspace"]);
});
