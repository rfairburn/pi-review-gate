import assert from "node:assert/strict";
import { readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";

import {
  WINDOWS_KEYS,
  WINDOWS_REQUIRE_ENV,
  WINDOWS_TEST_TIMEOUT_MS,
  WindowsMainPtyDriver,
  assertWindowsRuntimeFiles,
  createNativeAgentRoot,
  createOwnedDirectory,
  createWindowsHarnessRoot,
  denyAmbientNativeProjectTrust,
  isSessionShutdownFor,
  probeWindowsPowerShell,
  resolveWindowsRuntime,
} from "./helpers/session-host-native-windows-harness";
import { SIDEBAR_COLUMNS, parseRosterFrame } from "./helpers/session-host-native-roster-witness";

const optIn = process.env[WINDOWS_REQUIRE_ENV] === "1";

// The real Main, the pinned real Pi, and a real ConPTY. Only the model is
// scripted, by the offline provider fixture, so the conversation gets saved.
test("#922 real Pi left with Ctrl+D on Windows stays stopped, and Resume reopens the same conversation in its slot", {
  timeout: WINDOWS_TEST_TIMEOUT_MS,
  skip: optIn ? false : `${WINDOWS_REQUIRE_ENV}=1 is required; this is not Windows host proof`,
}, async (t) => {
  const runtime = resolveWindowsRuntime();
  assertWindowsRuntimeFiles(runtime);
  const root = createWindowsHarnessRoot();
  const directory = (name: string): string => createOwnedDirectory(root, name);
  const [home, temporary, stateRoot, fixtureState, workspaceA, workspaceB] =
    [directory("home"), directory("tmp"), directory("native-state"), directory("fixture-state"), directory("a"), directory("b")];
  directory("observer");
  probeWindowsPowerShell(runtime, home, temporary);
  const nativeAgentDir = createNativeAgentRoot(root);
  denyAmbientNativeProjectTrust(nativeAgentDir);
  writeFileSync(join(fixtureState, "turn-script.json"), JSON.stringify({ steps: [{ text: "saved-answer-922" }] }));

  const driver = WindowsMainPtyDriver.start({
    root, runtime, nativeAgentDir, home, temporary, stateRoot, fixtureState, workspaceA, workspaceB, scriptedModel: true,
  });
  let completed = false;
  t.after(async () => {
    if (!completed) {
      await driver.tryGracefulQuitAfterFailure();
      if (!driver.exitEvent) driver.forceKillOuterAfterFailure();
      process.stderr.write(`preserved failed Windows Main witness tree: ${root}\n`);
    }
    await driver.settleSubscriptions();
  });
  const card = (frame: string) => {
    const roster = parseRosterFrame(frame, SIDEBAR_COLUMNS);
    return roster.complete && roster.cards.length === 1 ? roster.cards[0] : undefined;
  };
  const spawns = () => driver.ptyRecords().filter((record) => record.type === "pty_spawn");

  await driver.waitFrame((frame) => frame.includes("Welcome") && frame.includes("Quit host"), "the real Main draws its welcome");
  driver.admitOriginalMainPid();
  const first = await driver.createNativeSession(workspaceA);
  await driver.waitForProvider((records) => records.some((record) => record.event === "auto_model_selected"), "the scripted model is selected");
  await driver.writeDraft(first, "first-question-922");
  await driver.sendKeys(WINDOWS_KEYS.enter, "the scripted model answers",
    (frame) => frame.includes("saved-answer-922") && card(frame)?.status === "Pi idle | input none");
  const conversation = first.record.sessionFile!;
  const saved = readFileSync(conversation, "utf8");
  assert.ok(saved.includes("saved-answer-922"), "Pi saved the conversation before it was left");

  await driver.sendKeys(WINDOWS_KEYS.ctrlD, "the stopped card stays and offers Resume", (frame) => {
    const stopped = card(frame);
    return stopped !== undefined && /^exited/u.test(stopped.status) && stopped.recovery === "resume";
  });
  await driver.waitForNative((records) => records.some((record) => isSessionShutdownFor(record, first)), "Pi reports that the user quit");
  await driver.waitForPty((records) => records.some((record) => record.type === "pty_exit" && record.pid === first.record.pid),
    "the real terminal reports Pi's exit");
  assert.equal(spawns().length, 1, "a deliberate exit is not restarted");

  await driver.ensureSidebarFocus();
  assert.equal(card(driver.currentText())?.selected, true);
  driver.focus = "main";
  await driver.sendKeys(WINDOWS_KEYS.enter, "Resume reopens the saved conversation on the one card",
    (frame) => frame.includes("saved-answer-922") && card(frame)?.status === "Pi idle | input none");
  const starts = (await driver.waitForNative((records) => records.filter((record) => record.type === "session_start").length === 2,
    "the reopened Pi reports its session")).filter((record) => record.type === "session_start");
  const second = starts[1]!;
  assert.equal(second.sessionId, first.record.sessionId, "the same conversation");
  assert.equal(realpathSync(second.sessionFile!), realpathSync(conversation), "the same file");
  assert.equal(realpathSync(second.cwd!), realpathSync(workspaceA), "the same workspace");
  assert.deepEqual(readdirSync(dirname(conversation)).filter((name) => name.endsWith(".jsonl")), [basename(conversation)], "no second conversation was created");
  assert.ok(readFileSync(conversation, "utf8").startsWith(saved), "the saved history is untouched");
  assert.equal(spawns().length, 2, "Resume started Pi once");

  await driver.confirmQuit(1, 1);
  await driver.waitForNormalExit();
  assert.equal(driver.forcedCleanup, false);
  completed = true;
});
