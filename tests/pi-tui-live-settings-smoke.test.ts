/**
 * Live Pi TUI smoke (issue #26): drives the built review-gate extension inside
 * a REAL Pi TUI on a real PTY, through the same public seam a user uses
 * (`pi --no-extensions --extension <built candidate>`), and exercises the
 * /review-settings scheduled-task workspace field end to end.
 *
 * What is asserted as actually observed (screen-scraped from the real render):
 * the native editor bridge hint line, native relative docs/ and leading-`/`
 * filesystem completion lists, the real fd-backed recursive `@` picker (asserted on a workspace-root
 * fixture only that picker can surface, frame-scoped so stale buffer content
 * cannot satisfy it), Esc list-first semantics, Ctrl+G external editing,
 * Enter staging the value into the task catalog, the reopen prefill, no field
 * text leaking into the chat draft, no accidental chat/command submission,
 * and the documented Ctrl+C-twice host exit.
 *
 * Known gap (reported, not faked): the smoke asserts nothing about single-press
 * Ctrl+C clear because a cleared editor row is not reliably observable through
 * its frame heuristics (the probes saw the old text persist; the asserted double
 * Ctrl+C exit proves the same app.clear handler — whose first press clears — ran
 * in the PTY); see docs/development.md for the behavioural probe that closes it.
 *
 * Sandboxing: everything runs under a throwaway temp sandbox (synthetic HOME
 * with a minimal review-gate.json, a synthetic workspace with a docs/ folder
 * and a workspace-root fixture, a stub $EDITOR). The child environment is
 * allowlisted: no PI_REVIEW_GATE_* variables (so the extension registers its
 * full interactive surface and never touches a user's live config), no
 * session/model variables, and no provider API keys — the smoke can never
 * make a model/API call. Every wait is time-bounded; the shared typed PTY
 * helper owns the exact child and its terminal session, confirms cleanup on
 * success, setup failure, and timeout, and never signals the test's own group.
 *
 * Requirements (CI exports them; locally they resolve to an ambient install
 * and a built dist/): PI_REVIEW_GATE_INSTALLED_AGENT (or any discoverable
 * pi-coding-agent), PI_REVIEW_GATE_CANDIDATE_ENTRY (or <root>/dist/src/index.js),
 * the shared typed PTY dependencies, and fd/fdfind (PI_REVIEW_GATE_FD or PATH).
 * Locally the smoke skips when a prerequisite is missing; under
 * PI_REVIEW_GATE_REQUIRE_PI_HOST=1 (CI full suite) a missing prerequisite is a
 * hard failure — the live coverage cannot silently degrade to a skip.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { Terminal } from "@xterm/headless";
import { findFdBinary, skipOrFail } from "./bridge-fakes";
import { explicitInstalledAgentDir, findInstalledAgentDir } from "./menu-tui-fakes";
import { ptyProblem, withPty, type PtyExit, type TestPty } from "./helpers/test-pty";

const projectRoot = join(dirname(__dirname), "..");
const isWindows = process.platform === "win32";

/** Raw key hex for the driver steps. */
const KEYS = {
  up: "1b5b41",
  down: "1b5b42",
  enter: "0d",
  escape: "1b",
  tab: "09",
  ctrlC: "03",
  ctrlG: "07",
};

const textKeys = (text: string): string => Buffer.from(text, "utf8").toString("hex");
const keysFromHex = (hex: string): string => Buffer.from(hex, "hex").toString("utf8");

interface DriverStep {
  type: "wait" | "wait_exit" | "send" | "send_slow" | "settle" | "assert_screen" | "assert_latest" | "assert_terminal" | "decoder_check";
  marker?: string;
  hex?: string;
  delayMs?: number;
  seconds?: number;
  includes?: string[];
  excludes?: string[];
  timeoutMs?: number;
}

/** Hard overall cap for the whole PTY session, independent of each wait. */
const SESSION_LIMIT_MS = 8 * 60_000;

const screenText = (pty: TestPty): string => pty.screen().join("\n");

/** Pi can wrap an unbroken field value with whitespace in its fresh render. */
const frameContains = (current: string, marker: string): boolean =>
  current.includes(marker) || current.replace(/\s+/g, "").includes(marker.replace(/\s+/g, ""));

/** The shared headless screen is the VT implementation used by TestPty. */
async function checkTerminalDecoder(): Promise<void> {
  const probe = new Terminal({ cols: 16, rows: 2, allowProposedApi: true });
  const write = async (data: string): Promise<void> => {
    await new Promise<void>((resolve) => { probe.write(data, () => resolve()); });
  };
  const text = (): string => {
    const buffer = probe.buffer.active;
    return Array.from({ length: probe.rows }, (_, row) =>
      buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? ""
    ).join("\n");
  };
  try {
    // This parser check is separate from, and does not synthesize, Pi's UI.
    await write("visible\x1b[3J");
    assert.ok(text().includes("visible"), "CSI 3 J incorrectly erased visible terminal text");
    await write("\r\x1b[2J");
    assert.ok(!text().includes("visible"), "CSI 2 J failed to erase visible terminal text");
    await write("ABC\r\x1b[4hX");
    assert.equal(text().split("\n")[0].trimEnd(), "XABC", "insert mode failed to shift existing terminal text");
  } finally {
    probe.dispose();
  }
}

function requireStatusMarker(pty: TestPty): void {
  if (!screenText(pty).includes("operating mode:")) {
    throw new Error("Pi status marker missing; cannot scope the current redraw");
  }
}

async function assertScreen(pty: TestPty, step: DriverStep): Promise<void> {
  let current = screenText(pty);
  for (const marker of step.includes ?? []) {
    if (!current.includes(marker)) {
      // Preserve the driver's single bounded recheck for a missing marker.
      await pty.settle(1_000);
      current = screenText(pty);
    }
    assert.ok(current.includes(marker), `screen missing ${JSON.stringify(marker)}`);
  }
  for (const marker of step.excludes ?? []) {
    assert.ok(!current.includes(marker), `screen unexpectedly contains ${JSON.stringify(marker)}`);
  }
}

async function assertLatest(pty: TestPty, step: DriverStep): Promise<void> {
  const includes = step.includes ?? [];
  const excludes = step.excludes ?? [];
  const deadline = Date.now() + (step.timeoutMs ?? 20_000);
  requireStatusMarker(pty);
  // The original frame driver observed once after a 400ms pump before it
  // started waiting for the requested fresh frame.
  await pty.settle(400);
  requireStatusMarker(pty);
  let current = pty.fresh();
  const includesPresent = (): boolean => includes.every((marker) => frameContains(current, marker));
  if (!includesPresent()) {
    await pty.until(() => {
      current = pty.fresh();
      return includesPresent();
    }, Math.max(0, deadline - Date.now()));
    current = pty.fresh();
  }
  requireStatusMarker(pty);
  for (const marker of includes) {
    assert.ok(frameContains(current, marker), `fresh frame missing ${JSON.stringify(marker)}\nfresh output:\n${current.slice(-4_000)}`);
  }
  for (const marker of excludes) {
    assert.ok(!frameContains(current, marker), `fresh frame unexpectedly contains ${JSON.stringify(marker)}`);
  }
}

async function assertTerminal(pty: TestPty, step: DriverStep): Promise<void> {
  const includes = step.includes ?? [];
  const deadline = Date.now() + (step.timeoutMs ?? 20_000);
  let current = screenText(pty);
  if (includes.length > 0 && !includes.every((marker) => current.includes(marker))) {
    await pty.until(() => {
      current = screenText(pty);
      return includes.every((marker) => current.includes(marker));
    }, Math.max(0, deadline - Date.now()));
    current = screenText(pty);
  }
  for (const marker of includes) {
    assert.ok(current.includes(marker), `current terminal screen missing ${JSON.stringify(marker)}`);
  }
  for (const marker of step.excludes ?? []) {
    assert.ok(!current.includes(marker), `current terminal screen unexpectedly contains ${JSON.stringify(marker)}`);
  }
}

async function runStep(pty: TestPty, step: DriverStep): Promise<PtyExit | undefined> {
  switch (step.type) {
    case "decoder_check":
      await checkTerminalDecoder();
      return undefined;
    case "wait": {
      const marker = step.marker;
      if (!marker) throw new Error("wait step requires a marker");
      await pty.waitFor(marker, () => pty.fresh().includes(marker), step.timeoutMs ?? 30_000);
      return undefined;
    }
    case "wait_exit":
      return await pty.waitForExit(step.timeoutMs ?? 30_000);
    case "send":
      await pty.send(keysFromHex(step.hex!), 800);
      return undefined;
    case "send_slow": {
      const keys = keysFromHex(step.hex!);
      for (let offset = 0; offset < keys.length; offset += 3) {
        await pty.send(keys.slice(offset, offset + 3), step.delayMs ?? 120);
      }
      await pty.settle(500);
      return undefined;
    }
    case "settle":
      await pty.settle((step.seconds ?? 1) * 1_000);
      return undefined;
    case "assert_screen":
      await assertScreen(pty, step);
      return undefined;
    case "assert_latest":
      await assertLatest(pty, step);
      return undefined;
    case "assert_terminal":
      await assertTerminal(pty, step);
      return undefined;
    default:
      throw new Error(`unknown step type ${JSON.stringify(step)}`);
  }
}

async function runSteps(pty: TestPty, steps: DriverStep[]): Promise<PtyExit | undefined> {
  let exit: PtyExit | undefined;
  for (const [index, step] of steps.entries()) {
    if (pty.exit && step.type !== "wait_exit") {
      throw new Error(`pi exited before step ${index} (${step.type})`);
    }
    try {
      exit = await runStep(pty, step) ?? exit;
    } catch (error) {
      throw new Error(`step ${index} (${step.type}) failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return exit;
}

test("live Pi TUI smoke: /review-settings workspace field drives the real native editor bridge", async (t) => {
  const agentDir = explicitInstalledAgentDir() ?? findInstalledAgentDir();
  const candidateEntry = process.env.PI_REVIEW_GATE_CANDIDATE_ENTRY ?? join(projectRoot, "dist", "src", "index.js");
  const cliEntry = agentDir ? join(agentDir, "dist", "bundle", "cli.js") : undefined;
  const fdBinary = findFdBinary();
  const missing: string[] = [];
  if (!agentDir || !cliEntry || !existsSync(cliEntry)) {
    missing.push("installed pi-coding-agent (dist/bundle/cli.js; PI_REVIEW_GATE_INSTALLED_AGENT or ambient install)");
  }
  if (!existsSync(candidateEntry)) {
    missing.push("built review-gate candidate entry (PI_REVIEW_GATE_CANDIDATE_ENTRY or dist/src/index.js)");
  }
  if (!fdBinary) missing.push("fd/fdfind file finder (PI_REVIEW_GATE_FD or PATH)");
  const ptyIssue = ptyProblem();
  if (ptyIssue) missing.push(ptyIssue);
  if (missing.length > 0) {
    skipOrFail(t, `live TUI smoke prerequisites unavailable: ${missing.join(", ")}`);
    return;
  }

  // --- Sandbox: synthetic home/config, synthetic workspace, stub $EDITOR ----
  const sandbox = await mkdtemp(join(tmpdir(), "prg-tui-smoke-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const home = join(sandbox, "home");
  const binDir = join(home, ".pi", "agent", "bin");
  const workspace = join(sandbox, "workspace");
  // On Windows the leading-/ file branch addresses the current drive root.
  // Keep the same owned workspace in that spelling; UNC paths already start
  // with two slashes and need no drive-prefix removal.
  const workspaceToken = isWindows
    ? workspace.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "")
    : workspace;
  const docs = join(workspace, "docs");
  await mkdir(binDir, { recursive: true });
  await mkdir(join(docs, "assets"), { recursive: true });
  await writeFile(join(home, ".pi", "agent", "review-gate.json"), "{}\n");
  // This smoke exercises an already-open editor, not Pi's first-run Radius intro.
  await writeFile(join(home, ".pi", "agent", "settings.json"), '{"radiusIntroShown":true}\n', { flag: "wx" });
  await writeFile(join(docs, "alpha-smoke.md"), "alpha\n");
  await writeFile(join(docs, "beta-smoke.md"), "beta\n");
  // Workspace-root fixture: only the fd-backed recursive `@` picker can ever
  // surface it (the docs/ prefix completion lists docs/ contents only), so it
  // makes the @ assertion discriminating.
  await writeFile(join(workspace, "root-smoke.md"), "root\n");
  const editorScript = join(binDir, isWindows ? "ext-editor.cjs" : "ext-editor.sh");
  const editorCommand = isWindows ? ".\\ext-editor.cmd" : editorScript;
  if (isWindows) {
    // Pi appends its prompt path to the editor command unquoted on Windows.
    // Keep that path relative to the workspace, and pass the Node executable
    // and implementation through quoted environment expansions instead.
    await mkdir(join(workspace, "tmp"), { recursive: true });
    await writeFile(editorScript,
      'const fs = require("node:fs");\n'
      + 'const target = process.argv[2];\n'
      + 'const original = fs.readFileSync(target, "utf8");\n'
      + 'fs.writeFileSync(target + ".new", original + "ext-edit-mark\\n", "utf8");\n'
      + 'fs.renameSync(target + ".new", target);\n',
      "utf8");
    await writeFile(join(workspace, "ext-editor.cmd"),
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n'
      + '"%PRG_TUI_SMOKE_EDITOR_EXE%" "%PRG_TUI_SMOKE_EDITOR_SCRIPT%" %*\r\n',
      "utf8");
  } else {
    await writeFile(editorScript, '#!/bin/sh\n{ cat "$1"; echo "ext-edit-mark"; } > "$1.new" && mv "$1.new" "$1"\n');
    await chmod(editorScript, 0o700);
  }

  // --- Scripted walk (markers verified against pi 0.87.1's real TUI) --------
  // Each observable is asserted in its own field session; fields are closed
  // with Esc and reopened rather than cleared in place (single Ctrl+C/Ctrl+U
  // clears are not observable as a step boundary through this driver's frame
  // heuristics — see the documented gap in docs/development.md), so in-place
  // clearing is not used as a step boundary.
  const rootMenuDowns = 14; // "Scheduled tasks" is row 15 of the root menu
  const taskMenuDowns = 5; // "Workspace" is row 6 after the Destination row
  const slowDowns = (count: number): string => KEYS.down.repeat(count);
  const steps: DriverStep[] = [
    { type: "decoder_check" },
    { type: "wait", marker: "Press ctrl+o", timeoutMs: 30_000 },
    // Frame slicing below depends on this exact host status marker. A Pi
    // upgrade must fail loudly rather than silently comparing stale history.
    { type: "assert_screen", includes: ["operating mode:"] },
    { type: "send", hex: textKeys("/review-settings\r") },
    { type: "wait", marker: "Review settings", timeoutMs: 30_000 },
    { type: "send_slow", hex: slowDowns(rootMenuDowns), delayMs: 120 },
    { type: "assert_screen", includes: ["→ Scheduled tasks"] },
    { type: "send", hex: KEYS.enter },
    { type: "wait", marker: "Add scheduled task", timeoutMs: 30_000 },
    { type: "send", hex: KEYS.enter },
    { type: "wait", marker: "Scheduled task name", timeoutMs: 30_000 },
    // The native editor bridge field is open: the bridge's own hint line
    // renders under the embedded host editor.
    { type: "assert_screen", includes: ["Ctrl+G external editor"] },
    { type: "send", hex: textKeys("smoke\r") },
    { type: "wait", marker: "Scheduled task task-", timeoutMs: 30_000 },
    { type: "send_slow", hex: slowDowns(taskMenuDowns), delayMs: 120 },
    { type: "assert_screen", includes: ["→ Workspace"] },
    { type: "send", hex: KEYS.enter },
    { type: "wait", marker: "Authorized target workspace directory", timeoutMs: 30_000 },
    // Workspace field #1: the real native docs/ first-Tab completion list.
    { type: "send", hex: textKeys("docs/") },
    { type: "send", hex: KEYS.tab },
    { type: "wait", marker: "alpha-smoke.md", timeoutMs: 30_000 },
    { type: "assert_screen", includes: ["alpha-smoke.md"] },
    // Esc dismisses the list first; the field text stays (a printable probe
    // key lands in the editor row, proving the list no longer swallows input).
    { type: "send", hex: KEYS.escape },
    { type: "send", hex: textKeys("Z") },
    { type: "assert_screen", includes: ["docs/Z"] },
    { type: "assert_latest", excludes: ["→ assets/"] },
    // Esc (no list visible) cancels the field: back at the task menu.
    { type: "send", hex: KEYS.escape },
    { type: "assert_latest", includes: ["Schedule (cron)"] },
    // Reopen Workspace and probe the absolute-token correction through the
    // real Pi terminal: both a directory and a file inside the synthetic
    // workspace must appear in Pi's file list, never slash-command items.
    { type: "send", hex: KEYS.enter },
    { type: "wait", marker: "Authorized target workspace directory", timeoutMs: 30_000 },
    { type: "send", hex: textKeys(`${workspaceToken}/`) },
    // Typing the complete absolute prefix opens Pi's list immediately here;
    // assert that fresh render before Tab, since Tab then applies its first
    // directory selection rather than reopening the visible list.
    { type: "assert_latest", includes: ["→ docs/", "root-smoke.md"], excludes: ["→ /review-settings", "→ /subtasks"], timeoutMs: 30_000 },
    { type: "send", hex: KEYS.tab },
    { type: "assert_latest", includes: [`${workspaceToken}/docs/`] },
    { type: "send", hex: KEYS.escape },
    { type: "assert_latest", includes: ["Schedule (cron)"] },
    // The task menu re-shows with the workspace row retained (issue #140);
    // move up to the Instructions field (same bridge seam) for the @ picker.
    { type: "send", hex: KEYS.up },
    { type: "send", hex: KEYS.enter },
    { type: "wait", marker: "Instructions for the scheduled subtask", timeoutMs: 30_000 },
    // The fd-backed @ picker lists real files from the synthetic workspace.
    { type: "send", hex: textKeys("@roo") },
    { type: "send", hex: KEYS.tab },
    // Frame-scoped and discriminating: "roo" fuzzy-matches only the
    // workspace-root fixture, which the docs/ prefix completion can never
    // surface, and the single fd-backed match auto-applies into the field
    // text — a persistent frame state assert_latest can check without racing
    // a transient list render.
    // Since Pi 1.11 the picker's trigger "@" is removed from the applied path.
    { type: "assert_latest", includes: ["root-smoke.md"], excludes: ["@root-smoke.md", "→ root-smoke.md"], timeoutMs: 30_000 },
    // Enter submits the applied value (the applied state submits; Esc would
    // first hit the completion handler): back at the task menu with the
    // instructions row highlighted.
    { type: "send", hex: KEYS.enter },
    { type: "assert_latest", includes: ["Schedule (cron)"] },
    // Back down to the workspace row; reopen the field for Ctrl+G.
    { type: "send", hex: KEYS.down },
    { type: "send", hex: KEYS.enter },
    { type: "wait", marker: "Authorized target workspace directory", timeoutMs: 30_000 },
    // Ctrl+G runs the external editor; its content lands in the field.
    { type: "send", hex: KEYS.ctrlG },
    { type: "wait", marker: "ext-edit-mark", timeoutMs: 30_000 },
    // Enter submits the field (never the chat): the task menu re-renders with
    // the staged workspace value.
    { type: "send", hex: KEYS.enter },
    { type: "assert_latest", includes: ["ext-edit-mark"] },
    // Reopen the workspace field: it prefills with the staged value.
    { type: "send", hex: KEYS.enter },
    { type: "wait", marker: "Authorized target workspace directory", timeoutMs: 30_000 },
    { type: "assert_latest", includes: ["ext-edit-mark"] },
    // Esc (no list visible) cancels the field itself.
    { type: "send", hex: KEYS.escape },
    { type: "assert_latest", excludes: ["Authorized target workspace directory"] },
    // Walk back out of every menu to the root settings menu.
    { type: "send", hex: KEYS.escape },
    { type: "assert_latest", includes: ["Add scheduled task"] },
    { type: "send", hex: KEYS.escape },
    { type: "assert_latest", includes: ["Review settings"] },
    // Root Escape no longer discards (issue #294): it validates and applies
    // the staged settings session-only, and this intentionally incomplete
    // schedule fails validation, keeping the menu open with the previously
    // active row retained. Confirm the explicit Cancel row instead: from the
    // retained "Scheduled tasks" highlight the rows below are Scheduler
    // runtime, Save changes, then Cancel — three downs reach it.
    { type: "send_slow", hex: slowDowns(3), delayMs: 120 },
    { type: "assert_latest", includes: ["→ Cancel"] },
    { type: "send", hex: KEYS.enter },
    // Apply the real VT cursor/erase stream since startup, then inspect the
    // current terminal buffer after the explicit Cancel. Old raw menu text
    // cannot satisfy these screen assertions; this is not a claim about
    // unrendered internal state or field contents that are not visible on
    // screen.
    { type: "settle", seconds: 2 },
    { type: "assert_terminal", includes: ["operating mode:"], excludes: ["Review settings", "ext-edit-mark", "docs/Z", "No API key"] },
    // Ctrl+C twice is the documented host exit: proves real Ctrl+C delivery
    // end to end and tears the session down cleanly.
    { type: "send", hex: KEYS.ctrlC + KEYS.ctrlC },
    { type: "wait_exit", timeoutMs: 30_000 },
  ];

  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  const childPath = isWindows
    ? [
        dirname(fdBinary!),
        dirname(process.execPath),
        ...(systemRoot ? [join(systemRoot, "System32"), systemRoot] : []),
      ].join(delimiter)
    : [dirname(fdBinary!), process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin"].join(delimiter);

  const exit = await withPty({
    file: process.execPath,
    args: [
      cliEntry!,
      "--no-extensions",
      "--extension", candidateEntry,
      "--no-session", "--offline", "--no-context-files", "--no-skills",
      "--no-themes",
    ],
    cwd: workspace,
    env: {
      // Keep the child's finder resolution identical to the prerequisite check.
      PATH: childPath,
      LANG: process.env.LANG ?? "C.UTF-8",
      LC_ALL: process.env.LC_ALL,
      TMPDIR: isWindows ? "tmp" : sandbox,
      SHELL: process.env.SHELL,
      LOGNAME: process.env.LOGNAME,
      USER: process.env.USER,
      HOME: home,
      USERPROFILE: home,
      EDITOR: editorCommand,
      ...(isWindows ? {
        PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
        PI_OFFLINE: "1",
        PI_TELEMETRY: "0",
        TEMP: "tmp",
        TMP: "tmp",
        SystemRoot: systemRoot,
        WINDIR: process.env.WINDIR ?? systemRoot,
        COMSPEC: process.env.ComSpec ?? process.env.COMSPEC ?? (systemRoot ? join(systemRoot, "System32", "cmd.exe") : undefined),
        PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        PRG_TUI_SMOKE_EDITOR_EXE: process.execPath,
        PRG_TUI_SMOKE_EDITOR_SCRIPT: editorScript,
      } : {}),
      // Deliberately no inherited PI_REVIEW_GATE_*, session/model, or provider
      // variables: withPty supplies only this explicit allowlist plus TERM.
    },
    limitMs: SESSION_LIMIT_MS,
  }, async (pty) => {
    try {
      return await runSteps(pty, steps);
    } catch (error) {
      throw new Error(`live TUI smoke failed: ${error instanceof Error ? error.message : String(error)}\n`
        + `last screen:\n${screenText(pty)}`, { cause: error });
    }
  });
  // The final documented Ctrl+C-twice exit must have terminated the process.
  assert.ok(exit, "the pi process must have exited on the final Ctrl+C-twice exit");
});
