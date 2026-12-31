/*
 * ShellStart finds the same executables as Pi's foreground shell tools (#1648).
 *
 * Every case runs the installed Pi's own `bash` tool (and `powershell` tool on
 * Windows) and a real ShellStart job in one process, against real executables:
 * one tool with a system copy and a Pi copy, and one that only Pi's agent `bin`
 * directory provides. Nothing about the lookup is mocked.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import registerBackgroundShell, { reapAll } from "../src/background-shell";
import { readOwnershipRecord } from "../src/background-shell/ownership";
import { skipOrFail } from "./bridge-fakes";
import { runDirectWindowsExitCases } from "./helpers/direct-windows-job";
import { rmWithRetry } from "./helpers/temp-file-cleanup";
import { resolvePiHost } from "./pi-native-mcp-fixture";

const IS_WINDOWS = process.platform === "win32";
const COMPETING = "prg-competing-tool";
const PI_ONLY = "prg-pi-only-tool";
/** Only a hang guard: a job that never reports its exit fails the case, and cleanup still runs. */
const CASE_TIMEOUT_MS = 60_000;

/** Report where the shell finds each tool, then run it by name. */
const BASH_COMMAND = [COMPETING, PI_ONLY].map((tool) => `echo "found=$(type -P ${tool})"; ${tool}`).join("; ");
const POWERSHELL_COMMAND = [COMPETING, PI_ONLY]
  .map((tool) => `"found=$((Get-Command ${tool} -ErrorAction SilentlyContinue).Source)"; ${tool}`)
  .join("; ") + "; exit $LASTEXITCODE";

interface ToolResult { content: { text: string }[]; isError?: boolean; details?: { id?: string } }
interface ShellTool { execute(id: string, params: unknown, ...rest: unknown[]): Promise<ToolResult> }
interface PiSdk {
  createBashTool(cwd: string): ShellTool;
  createPowerShellTool(cwd: string): ShellTool;
}

const reported = (text: string): string[] => text.split(/\r?\n/).filter((line) => /^(found|ran)=/.test(line));
const ran = (lines: string[]): string[] => lines.filter((line) => line.startsWith("ran="));

/** Write real executables that print which copy ran. */
function writeTools(tools: { dir: string; name: string; copy: string }[]): void {
  for (const { dir } of tools) mkdirSync(dir, { recursive: true });
  if (!IS_WINDOWS) {
    for (const { dir, name, copy } of tools) writeFileSync(join(dir, name), `#!/bin/sh\necho "ran=${copy}"\n`, { mode: 0o755 });
    return;
  }
  // Windows PowerShell compiles console programs with the .NET Framework compiler.
  const script = tools.map(({ dir, name, copy }, index) =>
    `Add-Type -OutputType ConsoleApplication -OutputAssembly '${join(dir, `${name}.exe`)}' -TypeDefinition ` +
    `'public static class Tool${index} { public static void Main() { System.Console.WriteLine("ran=${copy}"); } }'`,
  ).join("\n");
  execFileSync(windowsPowerShell51(), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'\n${script}`], {
    windowsHide: true, timeout: 120_000,
  });
}

function windowsPowerShell51(): string {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** A reaped Windows job stops when its watchdog next looks for the stop file
 *  beside its record, so both must stay until the record is final. */
async function jobRecordsSettled(dir: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  const running = () => readdirSync(dir).some((name) =>
    name.endsWith(".job") && (readOwnershipRecord(join(dir, name))?.state ?? "running") === "running");
  while (running() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
}

/** Owned scratch with a system copy on PATH and Pi's copies in `<home>/.pi/agent/bin`. */
function toolFixture(t: TestContext): { home: string; agentDir: string; binDir: string } {
  const original = { ...process.env };
  const root = mkdtempSync(join(tmpdir(), "prg-shell-path-"));
  t.after(async () => {
    reapAll();
    await jobRecordsSettled(root);
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
    await rmWithRetry(root, { recursive: true });
  });
  const agentDir = join(root, ".pi", "agent");
  const binDir = join(agentDir, "bin");
  const systemDir = join(root, "system");
  writeTools([
    { dir: systemDir, name: COMPETING, copy: "system" },
    { dir: binDir, name: COMPETING, copy: "Pi" },
    { dir: binDir, name: PI_ONLY, copy: "Pi" },
  ]);
  process.env.PATH = [systemDir, process.env.PATH].join(delimiter);
  // Windows jobs keep their ownership records in the temporary directory.
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
  return { home: root, agentDir, binDir };
}

async function loadPi(t: TestContext): Promise<PiSdk | undefined> {
  try {
    const { agentDir } = resolvePiHost();
    const load = new Function("url", "return import(url)") as (url: string) => Promise<PiSdk>;
    return await load(pathToFileURL(join(agentDir, "dist", "index.js")).href);
  } catch (error) {
    skipOrFail(t, String(error));
    return undefined;
  }
}

async function shellStart(command: string): Promise<string[]> {
  const tools: Record<string, ShellTool> = {};
  let exited!: () => void;
  const exit = new Promise<void>((resolve) => { exited = resolve; });
  registerBackgroundShell({
    registerTool: (tool: ShellTool & { name: string }) => { tools[tool.name] = tool; },
    on: () => undefined,
    sendMessage: () => exited(),
  } as never);
  const call = (name: string, params: unknown) => tools[name].execute("id", params, undefined, undefined, { hasUI: false, ui: {} });
  const started = await call("ShellStart", { command, wake_on: { exit: true } });
  assert.ok(!started.isError, started.content[0].text);
  await exit;
  return reported((await call("ShellLog", { id: started.details?.id })).content[0].text);
}

type Fixture = ReturnType<typeof toolFixture>;
const LOOKUPS: { name: string; configure(fixture: Fixture): void; competing: "Pi" | "system" }[] = [
  {
    name: "the configured agent directory",
    configure: ({ agentDir }) => { process.env.PI_CODING_AGENT_DIR = agentDir; },
    competing: "Pi",
  },
  {
    name: "the default agent directory",
    configure: ({ home }) => {
      delete process.env.PI_CODING_AGENT_DIR;
      process.env.HOME = process.env.USERPROFILE = home;
    },
    competing: "Pi",
  },
  {
    name: "an agent directory given as a file URL",
    configure: ({ agentDir }) => { process.env.PI_CODING_AGENT_DIR = pathToFileURL(agentDir).href; },
    competing: "Pi",
  },
  {
    name: "a PATH that already lists Pi's tools after the system ones",
    configure: ({ agentDir, binDir }) => {
      process.env.PI_CODING_AGENT_DIR = agentDir;
      process.env.PATH = [process.env.PATH, binDir].join(delimiter);
    },
    competing: "system",
  },
];

for (const { name, configure, competing } of LOOKUPS) {
  test(`ShellStart and Pi's foreground shell run the same tools with ${name}`, { timeout: CASE_TIMEOUT_MS }, async (t) => {
    const pi = await loadPi(t);
    if (!pi) return;
    configure(toolFixture(t));
    const expected = [`ran=${competing}`, "ran=Pi"];
    const foreground = async (tool: ShellTool, command: string) =>
      reported((await tool.execute("id", { command })).content[0].text);

    const bash = await foreground(pi.createBashTool(process.cwd()), BASH_COMMAND);
    t.diagnostic(`Pi bash: ${bash.join(" ")}`);
    assert.deepEqual(ran(bash), expected);
    const job = await shellStart(IS_WINDOWS ? POWERSHELL_COMMAND : BASH_COMMAND);
    t.diagnostic(`ShellStart: ${job.join(" ")}`);
    if (IS_WINDOWS) {
      const powershell = await foreground(pi.createPowerShellTool(process.cwd()), POWERSHELL_COMMAND);
      t.diagnostic(`Pi powershell: ${powershell.join(" ")}`);
      assert.deepEqual(ran(powershell), expected);
      assert.deepEqual(job, powershell);
    } else {
      assert.deepEqual(job, bash);
    }
  });
}

test("a Windows PowerShell 5.1 job finds Pi's tools", { skip: !IS_WINDOWS }, async (t) => {
  const { agentDir } = toolFixture(t);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  assert.ok(existsSync(windowsPowerShell51()));
  await runDirectWindowsExitCases([{
    name: "Windows PowerShell 5.1",
    command: `"edition=$($PSVersionTable.PSEdition)"; ${POWERSHELL_COMMAND}`,
    code: 0,
    verify: ({ stdout }) => {
      t.diagnostic(stdout.trim().replace(/\r?\n/g, " "));
      assert.match(stdout, /^edition=Desktop\r?$/m);
      assert.deepEqual(ran(reported(stdout)), ["ran=Pi", "ran=Pi"]);
    },
  }], { executable: windowsPowerShell51(), route: "ordinary" }, 1);
});
