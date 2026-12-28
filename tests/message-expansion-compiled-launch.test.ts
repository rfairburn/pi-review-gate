// Compiled-launch regression for the unified notification expansion wiring
// (#92 correction). This reproduces the production failure exactly as the user
// saw it and proves the correction at the real public seam:
//
// - the ACTUAL compiled CommonJS candidate (dist/src/index.js built by tsc,
//   never jiti-transformed) is launched inside the REAL installed Pi TUI
//   through `pi --no-extensions --extension <candidate>` on a real PTY;
// - a fixture extension loaded through the same public `--extension` seam (a
//   second, repeatable flag) sends deterministic synthetic notification
//   messages via pi's public `sendMessage(..., { triggerTurn: false })` — no
//   model, no provider API, no network;
// - the two neighbouring pi-review-subtask-event messages and the
//   pi-review-bg-shell wake must render COMPACTLY with the live configured
//   expansion hint, expand/contract COMPLETELY under the real configured
//   binding (default Ctrl+O AND a user-remapped keybindings.json binding with
//   its real keystroke; a configured-empty binding renders no hint), and
//   toggle individually on a real fullscreen mouse click without disturbing
//   the neighbour.
//
// The regression is the compiled-launch behavior itself: no
// setPiTuiHost/setNativeExpansionHost injection exists anywhere in this file —
// those component-level seams exist in other test files and masked the missing
// peer wiring. Everything below happens only through pi's public surface.
//
// Host conventions: same as tests/pi-tui-live-settings-smoke.test.ts (skip on
// missing prerequisites locally; hard-fail under PI_REVIEW_GATE_REQUIRE_PI_HOST).
// Reported gap: the click step depends on the running Pi TUI recording the
// press target for custom-message rows; if the installed host never dispatches
// the synthesized click to the extension's MouseRegion, that step fails with
// the concrete observation rather than being silently skipped.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { skipOrFail } from "./bridge-fakes";
import { ptyProblem, withPty, type TestPty } from "./helpers/test-pty";
import { explicitInstalledAgentDir, findInstalledAgentDir } from "./menu-tui-fakes";

const projectRoot = join(dirname(__dirname), "..");

const KEYS = {
  enter: "\r",
  ctrlO: "\x0f",
  ctrlE: "\x05",
  ctrlC: "\x03",
};

const SESSION_LIMIT_MS = 6 * 60_000;
const STEP_TIMEOUT_MS = 60_000;

// ── The synthetic notifications the fixture extension sends ──────────────────
// Sentinel bodies model the two user-reported production examples (an in-place
// subtask settlement "reported" and a background-shell exit wake) with unique
// deep-content markers that exist ONLY in the complete retained text.

const SUBTASK_A_HEADER = "Task: task-fixaaa · Create fixture-a-file with lorem ipsum · reported";
const SUBTASK_A_CONTENT = [
  "In-place subtask task-fixaaa finished in place in /tmp/fixture-ws. Review: passed.",
  "Workspace changes since launch: added fixture-a-file.txt",
  SUBTASK_A_HEADER,
  "Top-off opportunity: up to 16 additional task(s) can run in place.",
  "In-place exec-777 COMPLETE: 1/1 tasks settled in place.",
  "Full report: /tmp/fixture-report-a.md",
  "",
  "REPORT-SENTINEL-A: fixture-alpha-zulu-body",
].join("\n");

const SUBTASK_B_HEADER = "Task: task-fixbbb · Fixture neighbour summary task · reported";
const SUBTASK_B_CONTENT = [
  "In-place subtask task-fixbbb finished in place in /tmp/fixture-ws. Review: passed.",
  "Workspace changes since launch: added fixture-b-file.txt",
  SUBTASK_B_HEADER,
  "In-place exec-888 COMPLETE: 1/1 tasks settled in place.",
  "Full report: /tmp/fixture-report-b.md",
  "",
  "REPORT-SENTINEL-B: fixture-bravo-yankee-body",
].join("\n");

const BG_SHELL_CONTENT = [
  'background job "fixture-job" (job-1) — exited 0',
  "command: sleep 30 && echo fixture-done > /tmp/fixture-job-out.txt",
  "running: 31s · exit 0",
  "last 1 of 1 lines:",
  "```",
  "EXCERPT-SENTINEL-C: fixture-charlie-xray-output",
  "```",
].join("\n");

/** The fixture extension written into the sandbox and loaded via --extension. */
function fixtureExtensionSource(): string {
  const send = (customType: string, content: string, details: unknown): unknown =>
    ({ customType, content, display: true, details });
  return `
export default function register(pi) {
  pi.registerCommand("fixture-notify", {
    description: "send deterministic review-gate notification fixtures",
    handler: async () => {
      pi.sendMessage(
        ${JSON.stringify(send("pi-review-subtask-event", SUBTASK_A_CONTENT, { state: "reported", executionId: "exec-777" }))},
        { triggerTurn: false },
      );
      pi.sendMessage(
        ${JSON.stringify(send("pi-review-subtask-event", SUBTASK_B_CONTENT, { state: "reported", executionId: "exec-888" }))},
        { triggerTurn: false },
      );
      pi.sendMessage(
        ${JSON.stringify(send("pi-review-bg-shell", BG_SHELL_CONTENT, { id: "job-1", kind: "exit" }))},
        { triggerTurn: false },
      );
    },
  });
}
`;
}

/** Drives one Pi session's notification rows through its terminal. */
class NotificationDriver {
  /** What a click's press drew. The release starts a new `fresh` text. */
  private pressed = "";

  constructor(private readonly pty: TestPty) {}

  /** Wait for startup text, and for the status line that shows the candidate runs. */
  async started(marker: string): Promise<void> {
    for (const text of [marker, "operating mode:"]) {
      await this.pty.waitFor(JSON.stringify(text), () => this.pty.fresh().includes(text), STEP_TIMEOUT_MS);
    }
  }

  async type(keys: string): Promise<void> {
    this.pressed = "";
    await this.pty.send(keys, 800);
  }

  /**
   * Everything in `includes` was drawn since the last input, and nothing in
   * `excludes` was drawn since then or is still on the screen.
   */
  async expectDrawn(includes: string[], excludes: string[] = []): Promise<void> {
    const drawn = (): string => this.pressed + this.pty.fresh();
    await this.pty.waitFor(`a redraw with ${JSON.stringify(includes)}`,
      () => includes.every((text) => drawn().includes(text)), STEP_TIMEOUT_MS);
    await this.pty.settle(400);
    const screen = this.pty.screen().join("\n");
    for (const text of excludes) {
      assert.ok(!drawn().includes(text), `the redraw unexpectedly contains ${JSON.stringify(text)}:\n${drawn().slice(-2_500)}`);
      assert.ok(!screen.includes(text), `the screen unexpectedly shows ${JSON.stringify(text)}`);
    }
  }

  /** Click inside the only row that shows `marker`, with the SGR mouse reports Pi asked the terminal for. */
  async click(marker: string): Promise<void> {
    const rows = (): number[] => this.pty.screen().flatMap((line, row) => line.includes(marker) ? [row] : []);
    await this.pty.waitFor(`a row to click with ${JSON.stringify(marker)}`, () => rows().length > 0, STEP_TIMEOUT_MS);
    const hits = rows();
    assert.equal(hits.length, 1, `the click target ${JSON.stringify(marker)} must be unique on the screen`);
    const row = hits[0]!;
    // Six columns into the marker; mouse reports count from one.
    const position = `${this.pty.screen()[row]!.indexOf(marker) + 7};${row + 1}`;
    await this.pty.send(`\x1b[<0;${position}M`, 200);
    this.pressed = this.pty.fresh();
    await this.pty.send(`\x1b[<0;${position}m`, 500);
  }

  /** Ctrl+C twice is the documented host exit. */
  async quit(): Promise<void> {
    await this.type(KEYS.ctrlC + KEYS.ctrlC);
    assert.deepEqual(await this.pty.waitForExit(30_000), { exitCode: 0 },
      "the pi process must exit by itself on the final Ctrl+C-twice exit");
  }
}

/** Resolved launch prerequisites, or the list of what is missing. */
interface LaunchPrereq {
  cliEntry: string;
  candidateEntry: string;
}

function launchPrerequisites(t: { skip(message?: string): void }): LaunchPrereq | undefined {
  const agentDir = explicitInstalledAgentDir() ?? findInstalledAgentDir();
  const candidateEntry = process.env.PI_REVIEW_GATE_CANDIDATE_ENTRY ?? join(projectRoot, "dist", "src", "index.js");
  const cliEntry = agentDir ? join(agentDir, "dist", "bundle", "cli.js") : undefined;
  const missing: string[] = [];
  if (!agentDir || !cliEntry || !existsSync(cliEntry)) {
    missing.push("installed pi-coding-agent (dist/bundle/cli.js; PI_REVIEW_GATE_INSTALLED_AGENT or ambient install)");
  }
  if (!existsSync(candidateEntry)) {
    missing.push("built review-gate candidate entry (PI_REVIEW_GATE_CANDIDATE_ENTRY or dist/src/index.js)");
  }
  const problem = ptyProblem();
  if (problem) missing.push(problem);
  if (missing.length > 0) {
    skipOrFail(t, `compiled-launch expansion regression prerequisites unavailable: ${missing.join(", ")}`);
    return undefined;
  }
  return { cliEntry: cliEntry!, candidateEntry };
}

interface ScenarioOptions {
  /** The keybindings.json content the synthetic home starts with (undefined = none written). */
  keybindings?: Record<string, unknown> | undefined;
  /** Test label for the failure detail. */
  label: string;
  /** Everything between launch and quit. */
  drive(driver: NotificationDriver): Promise<void>;
}

async function runCompiledLaunchScenario(prereq: LaunchPrereq, options: ScenarioOptions): Promise<void> {
  // ── Sandbox: synthetic home/config + workspace + fixture extension ──────────────────
  const sandbox = await mkdtemp(join(tmpdir(), "prg-compiled-launch-"));
  try {
    const home = join(sandbox, "home");
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    const workspace = join(sandbox, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(home, ".pi", "agent", "review-gate.json"), "{}\n");
    // These scenarios drive Pi's post-startup UI (compact notification rows,
    // the expansion hint, expand/collapse), not Pi's first-run Radius intro.
    // Seeding the disposable profile's own settings.json keeps that intro from
    // playing and swallowing the fixture's pre-existing keystrokes; the seeded
    // state exists only in this sandbox's synthetic HOME, never in a real one.
    await writeFile(join(home, ".pi", "agent", "settings.json"), '{"radiusIntroShown":true}\n', { flag: "wx" });
    if (options.keybindings !== undefined) {
      // The same file the running mode reads at startup (KeybindingsManager.create());
      // a configured remap or empty binding must be reflected by the extension's
      // warm hint resolution without any hard-coded default.
      await writeFile(join(home, ".pi", "agent", "keybindings.json"), `${JSON.stringify(options.keybindings)}\n`);
    }
    const fixtureEntry = join(sandbox, "fixture-notify.js");
    await writeFile(fixtureEntry, fixtureExtensionSource());

    await withPty({
      file: process.execPath,
      args: [
        prereq.cliEntry,
        "--no-extensions",
        "--extension", prereq.candidateEntry,
        "--extension", fixtureEntry,
        "--no-session", "--offline", "--no-context-files", "--no-skills",
        "--no-themes",
      ],
      cwd: workspace,
      // The whole environment: no PI_REVIEW_GATE_* (the extension must never
      // touch a user's live config), no session/model state, and no provider API
      // keys, so no model/API call is possible.
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: process.env.LANG ?? "C.UTF-8",
        TMPDIR: sandbox,
        HOME: home,
        USERPROFILE: home,
      },
      limitMs: SESSION_LIMIT_MS,
    }, async (pty) => {
      const driver = new NotificationDriver(pty);
      try {
        await options.drive(driver);
        await driver.quit();
      } catch (error) {
        throw new Error(`${options.label} failed: ${error instanceof Error ? error.message : String(error)}\n`
          + `last screen:\n${pty.screen().join("\n")}`, { cause: error });
      }
    });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}

const compactRowA = "[subtask] Create fixture-a-file with lorem ipsum · REPORTED · 1/1";
const compactRowB = "[subtask] Fixture neighbour summary task · REPORTED · 1/1";
const bgShellRow = "[bg-shell] fixture-job (job-1)";
const deepSentinels = ["REPORT-SENTINEL-A", "REPORT-SENTINEL-B", "EXCERPT-SENTINEL-C"];

/** The full default-binding walk: compact rows, hint, Ctrl+O expand/contract,
 * independent fullscreen clicks. */
test("compiled candidate through the real pi seam renders compact, hint-hinting, expandable notifications", async (t) => {
  const prereq = launchPrerequisites(t);
  if (!prereq) return;
  await runCompiledLaunchScenario(prereq, {
    label: "default-binding compiled launch",
    drive: async (driver) => {
      await driver.started("Press ctrl+o");
      // Three neighbouring synthetic notifications via the fixture command.
      await driver.type("/fixture-notify" + KEYS.enter);
      await driver.expectDrawn([compactRowA, compactRowB, bgShellRow, "to expand"], deepSentinels);
      // Global Ctrl+O (the host's configured app.tools.expand binding) expands
      // every notification to its COMPLETE retained text.
      await driver.type(KEYS.ctrlO);
      await driver.expectDrawn([...deepSentinels, "to collapse"]);
      // ...and contracts everything again.
      await driver.type(KEYS.ctrlO);
      await driver.expectDrawn([compactRowA, "to expand"], deepSentinels);
      // Fullscreen click on notification A only: A expands, B stays compact.
      await driver.click(compactRowA);
      await driver.expectDrawn(["REPORT-SENTINEL-A"], ["REPORT-SENTINEL-B", "EXCERPT-SENTINEL-C"]);
      // Clicking A again contracts it back to the identical compact row.
      await driver.click("REPORT-SENTINEL-A");
      await driver.expectDrawn([compactRowA], deepSentinels);
      // The neighbour's independent click: B expands, A stays compact.
      await driver.click(compactRowB);
      await driver.expectDrawn(["REPORT-SENTINEL-B"], ["REPORT-SENTINEL-A", "EXCERPT-SENTINEL-C"]);
      // Clicking the neighbour contracts it again; then the background-shell wake
      // expands on its own click.
      await driver.click("REPORT-SENTINEL-B");
      await driver.expectDrawn([compactRowB], deepSentinels);
      await driver.click(bgShellRow);
      await driver.expectDrawn(["EXCERPT-SENTINEL-C"], ["REPORT-SENTINEL-A", "REPORT-SENTINEL-B"]);
      await driver.click("EXCERPT-SENTINEL-C");
      await driver.expectDrawn([bgShellRow], deepSentinels);
    },
  });
});

/** A user-remapped app.tools.expand (keybindings.json) must flow through the
 * extension's warm hint resolution: the compact hint shows the configured key
 * and the REAL configured keystroke toggles the expansion. */
test("compiled candidate honors a remapped app.tools.expand binding for hints and keyboard expansion", async (t) => {
  const prereq = launchPrerequisites(t);
  if (!prereq) return;
  // ctrl+e is otherwise bound to tui.editor.cursorLineEnd; the host checks the
  // app action first, so the remap is observable exactly as a user sees it.
  await runCompiledLaunchScenario(prereq, {
    label: "remapped-binding compiled launch",
    keybindings: { "app.tools.expand": "ctrl+e" },
    drive: async (driver) => {
      await driver.started("operating mode:");
      await driver.type("/fixture-notify" + KEYS.enter);
      await driver.expectDrawn([`${compactRowA} (ctrl+e to expand)`, `${compactRowB} (ctrl+e to expand)`], ["(ctrl+o "]);
      // The REAL configured keystroke expands the complete retained text.
      await driver.type(KEYS.ctrlE);
      await driver.expectDrawn(["Tool output: expanded", ...deepSentinels]);
      // ...and contracts again with the same configured keystroke.
      await driver.type(KEYS.ctrlE);
      await driver.expectDrawn([`${compactRowA} (ctrl+e to expand)`], deepSentinels);
    },
  });
});

/** An unconfigured (empty) app.tools.expand binding produces NO hint at all —
 * never a keyless guess — while the honest compact rendering stays. */
test("compiled candidate renders no expansion hint when the binding is configured empty", async (t) => {
  const prereq = launchPrerequisites(t);
  if (!prereq) return;
  await runCompiledLaunchScenario(prereq, {
    label: "empty-binding compiled launch",
    keybindings: { "app.tools.expand": [] },
    drive: async (driver) => {
      await driver.started("operating mode:");
      await driver.type("/fixture-notify" + KEYS.enter);
      await driver.expectDrawn([compactRowA, compactRowB], [`${compactRowA} (`, `${compactRowB} (`]);
    },
  });
});
