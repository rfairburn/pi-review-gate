import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applicationCommandAvailable, collectExternalAgentAvailabilityWarnings, directCommandAvailable, validateSelection } from "../src/settings/validation";
import { normalizeConfig } from "../src/config";

async function fixture(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "settings-cli-availability-"));
  try { await run(directory); }
  finally { await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

async function executable(path: string): Promise<void> {
  // Only filesystem availability is inspected; no command is ever launched.
  await writeFile(path, "not invoked\n");
  await chmod(path, 0o755);
}

test("application availability rejects missing paths and directories, and accepts regular executables", async () => {
  await fixture(async (directory) => {
    const command = join(directory, "claude");
    assert.equal(await applicationCommandAvailable(command), false);
    await mkdir(command);
    assert.equal(await applicationCommandAvailable(command), false);
    await rm(command, { recursive: true });
    await executable(command);
    assert.equal(await applicationCommandAvailable(command), true);
    assert.equal(await applicationCommandAvailable("claude", { PATH: directory }, "darwin"), true);
    assert.equal(await applicationCommandAvailable("codex", { PATH: directory }, "darwin"), false);
    if (process.platform !== "win32") {
      await chmod(command, 0o644);
      assert.equal(await applicationCommandAvailable(command), false);
    }
  });
});

test("Windows application lookup recognizes installed cmd/exe names through PATH and PATHEXT", async () => {
  await fixture(async (directory) => {
    await executable(join(directory, "codex.cmd"));
    await executable(join(directory, "claude.exe"));
    const environment = { PATH: `${join(directory, "missing")};${directory}`, PATHEXT: ".EXE;.CMD" };
    assert.equal(await applicationCommandAvailable("codex", environment, "win32"), true);
    assert.equal(await applicationCommandAvailable("claude", environment, "win32"), true);
    assert.equal(await applicationCommandAvailable("codex.cmd", environment, "win32"), true);
    assert.equal(await applicationCommandAvailable("codex", { ...environment, PATHEXT: ".EXE" }, "win32"), false);
    assert.equal(await applicationCommandAvailable("codex", { PATH: directory }, "win32"), true);
    assert.equal(await applicationCommandAvailable("codex", { Path: directory, PathExt: ".CMD" }, "win32"), true);
    assert.equal(await applicationCommandAvailable("codex", { PATH: "", Path: directory, PATHEXT: ".CMD" }, "win32"), false);
    assert.equal(await applicationCommandAvailable(join(directory, "claude"), environment, "win32"), true);
    assert.equal(await applicationCommandAvailable("codex", { PATH: "" }, "win32"), false);
  });
});

test("application warnings honor shared and role-specific PATH overrides", async () => {
  await fixture(async (directory) => {
    await executable(join(directory, "codex"));
    // Windows uses an executable suffix for PATH lookup.
    await executable(join(directory, "codex.exe"));
    const config = normalizeConfig({ enabled: true, externalAgents: {
      worker: { adapter: "codex-cli", env: { PATH: directory }, execution: {}, review: { env: { PATH: directory } } },
    } });
    const policy = { allowMissingApplicationCli: true, warnings: new Set<string>() };
    await collectExternalAgentAvailabilityWarnings(config, policy);
    assert.equal(policy.warnings.size, 0);
    assert.equal(await validateSelection({ worker: { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } },
      [{ source: "external", id: "worker" }], config, [], [], [], policy), undefined);
    assert.equal(policy.warnings.size, 0);
    config.externalAgents!.worker.review!.env = { PATH: "" };
    await collectExternalAgentAvailabilityWarnings(config, policy);
    assert.equal(policy.warnings.size, 1);
  });
});

/** A run-as-binary worker that is both an executor and a reviewer. */
function binaryConfig(command: string, env: { agent?: Record<string, string>; execution?: Record<string, string>; review?: Record<string, string> } = {}) {
  return normalizeConfig({ enabled: true, externalAgents: { tool: {
    adapter: "run-as-binary", command, env: env.agent,
    execution: { protocol: "pi-review-executor-jsonl-v1", env: env.execution },
    review: { protocol: "pi-reviewer-json-v1", env: env.review },
  } } });
}

/** The Save-policy result for the worker as an executor and as a reviewer. */
async function saveResults(config: ReturnType<typeof normalizeConfig>, id = "tool") {
  const policy = { allowMissingApplicationCli: true, warnings: new Set<string>() };
  const execution = await validateSelection({ worker: { selection: { source: "external", id }, maxConcurrent: 1 } }, [], config, [], [], [], policy);
  const review = await validateSelection({}, [{ source: "external", id }], config, [], [], [], policy);
  assert.equal(policy.warnings.size, 0, "direct commands are rejected, never downgraded to a warning");
  return { execution, review };
}

const rejected = (command: string) => ({
  execution: `Executor executable is unavailable: ${command}`,
  review: `Reviewer executable is unavailable: ${command} (tool)`,
});
const accepted = { execution: undefined, review: undefined };

/** A program this host can really start, under the spelling its lookup needs. */
async function program(directory: string, name: string): Promise<string> {
  const path = join(directory, process.platform === "win32" ? `${name}.exe` : name);
  if (process.platform === "win32") await copyFile(join(process.env.SystemRoot!, "System32", "hostname.exe"), path);
  else await writeFile(path, "#!/bin/sh\nexit 0\n");
  await chmod(path, 0o755);
  return path;
}

test("#1428 Save resolves direct commands on the agent and role PATH and rejects directories", async () => {
  await fixture(async (directory) => {
    const bin = join(directory, "bin");
    const empty = join(directory, "empty");
    await mkdir(bin);
    await mkdir(empty);
    const path = await program(bin, "prg-1428-tool");
    const name = "prg-1428-tool";
    assert.deepEqual(await saveResults(binaryConfig(path)), accepted);
    assert.deepEqual(await saveResults(binaryConfig(name)), rejected(name), "not on this process's PATH");
    assert.deepEqual(await saveResults(binaryConfig(name, { agent: { PATH: bin } })), accepted);
    assert.deepEqual(await saveResults(binaryConfig(name, { agent: { PATH: bin }, execution: { PATH: empty } })),
      { ...accepted, execution: rejected(name).execution }, "each role uses its own PATH over the agent's");
    assert.deepEqual(await saveResults(binaryConfig(name, { agent: { PATH: empty }, review: { PATH: bin } })),
      { ...rejected(name), review: undefined });

    // A directory is not a program, by path or as a PATH hit.
    assert.deepEqual(await saveResults(binaryConfig(bin)), rejected(bin));
    await mkdir(join(empty, process.platform === "win32" ? `${name}.exe` : name));
    assert.deepEqual(await saveResults(binaryConfig(name, { agent: { PATH: empty } })), rejected(name));

    // generic-cli reviewers follow the same rule, and only while the gate is on.
    const generic = normalizeConfig({ enabled: true, externalAgents: { tool: { adapter: "generic-cli", command: name, review: { env: { PATH: bin } } } } });
    assert.equal((await saveResults(generic)).review, undefined);
    generic.externalAgents!.tool.review!.env = { PATH: empty };
    assert.equal((await saveResults(generic)).review, rejected(name).review);
    generic.enabled = false;
    assert.equal((await saveResults(generic)).review, undefined);
  });
});

test("#1428 Windows direct commands accept .com and .exe but never batch files or PATHEXT matches", async () => {
  await fixture(async (directory) => {
    for (const file of ["shim", "shim.cmd", "old.bat", "native.exe", "legacy.com", "tool.v2.exe", "script.js"]) await executable(join(directory, file));
    const environment = { PATH: directory, PATHEXT: ".CMD;.BAT;.JS" };
    const expected: Array<[string, boolean]> = [
      ["shim.cmd", false], ["SHIM.CMD", false], ["old.bat", false], ["shim.cmd.", false],
      ["shim", false], ["old", false], ["script", false],
      ["native", true], ["native.exe", true], ["legacy", true], ["legacy.com", true],
      ["tool.v2", true], ["script.js", true], ["missing", false],
    ];
    for (const [command, available] of expected) {
      assert.equal(await directCommandAvailable(command, environment, "win32"), available, `bare ${command}`);
      assert.equal(await directCommandAvailable(join(directory, command), {}, "win32"), available, `explicit ${command}`);
    }
    // Claude and Codex keep the application rules, where a batch shim counts.
    assert.equal(await applicationCommandAvailable("shim", environment, "win32"), true);
  });
});

test("#1428 Save agrees with a real direct spawn about which commands start", async () => {
  await fixture(async (directory) => {
    const bin = join(directory, "bin");
    await mkdir(join(bin, "folder"), { recursive: true });
    await program(bin, "native");
    // Batch files that would succeed if anything were willing to run them.
    for (const file of ["shim.cmd", "old.bat"]) await writeFile(join(bin, file), "@exit /b 0\r\n");
    const env = { PATH: bin };
    const commands = ["native", join(bin, "native"), "folder", join(bin, "folder"), "shim", join(bin, "shim"),
      "shim.cmd", join(bin, "shim.cmd"), "old.bat", join(bin, "old.bat"), "missing"];
    const started: string[] = [];
    for (const command of commands) {
      const child = spawnSync(command, [], { cwd: directory, env: { ...process.env, ...env }, shell: false, stdio: "ignore", timeout: 30_000 });
      const starts = child.error === undefined;
      if (starts) started.push(command);
      assert.deepEqual(await saveResults(binaryConfig(command, { agent: env })), starts ? accepted : rejected(command),
        `${command}: spawn reported ${(child.error as NodeJS.ErrnoException | undefined)?.code ?? "a start"}`);
    }
    assert.deepEqual(started, ["native", join(bin, "native")]);
  });
});

test("#1428 Save accepts only a Pi file the Pi launch would start", async () => {
  await fixture(async (directory) => {
    const windows = process.platform === "win32";
    const savedPath = process.env.PATH;
    const config = normalizeConfig({ enabled: true });
    const model = "pi/fixture";
    const scoped = [{ model, supportedThinkingLevels: [] }] as unknown as Parameters<typeof validateSelection>[3];
    const results = async () => ({
      execution: await validateSelection({ worker: { selection: { source: "pi", model }, maxConcurrent: 1 } }, [], config, scoped),
      review: await validateSelection({}, [{ source: "pi", model }], config, scoped),
    });
    const missing = { execution: "Executor executable is unavailable: pi", review: "Reviewer executable is unavailable: pi" };
    process.env.PATH = directory;
    try {
      assert.deepEqual(await results(), missing);
      for (const name of windows ? ["pi.cmd", "pi.exe"] : ["pi"]) {
        await mkdir(join(directory, name));
        assert.deepEqual(await results(), missing, `a directory named ${name}`);
        await rm(join(directory, name), { recursive: true });
        await executable(join(directory, name));
        assert.deepEqual(await results(), accepted, name);
        await rm(join(directory, name));
      }
      if (windows) {
        // npm's extensionless shell shim is not something Windows can start.
        await executable(join(directory, "pi"));
        assert.deepEqual(await results(), missing);
      }
      config.enabled = false;
      assert.deepEqual(await results(), accepted, "a disabled gate skips the Pi check");
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    }
  });
});
