import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";
import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { REPLACE_ATTEMPTS, REPLACE_RETRY_MS, retryRefusedReplace } from "../src/replace-file";
import { appearancePath, writeAppearanceConfig } from "../src/session-host/appearance-store";
import { hostShortcutsPath, readHostShortcutConfig, writeHostLoggingConfig, writeHostShortcutConfig } from "../src/session-host/host-shortcuts-store";
import {
  nativeManagedAssociationPath, readNativeManagedAssociations, writeNativeManagedAssociations, type NativeManagedAssociationOwner,
} from "../src/session-host/native-managed-association-store";
import {
  nativeClaudeAttachRoutePath, readNativeClaudeAttachRouteForLaunch, writeNativeClaudeAttachRoute,
} from "../src/session-host/native-claude-attach-routing-store";
import { codexReviewShimPath, prepareNativeReviewHookLaunch } from "../src/session-host/native-review-hook-launch-prep";
import { scanNativeArgPositions } from "../src/session-host/native-cli-launch";
import { openHostState, rosterStorePath, type StoredRoster } from "../src/session-host/roster-store";
import { SidebarController, type SidebarAction } from "../src/session-host/sidebar";
import {
  ENTER, ESC, closeWithSignal, createHarness, fillForm, makeMainTestDirectory, nextTurn, plain, ready, type Harness, type MainTestDependencies,
} from "./helpers/session-host-main-harness";
import {
  createdSeed, nextGeneration, ownedRoot, production, protectedDirectory, routeInput, storage,
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

shareWindowsAclHelper();

// Windows refuses to rename over a file another program has open. A brief hold
// must not lose a session host save, and waiting must not freeze the interface.

const windowsOnly = process.platform === "win32" ? false : "only Windows refuses to replace an open file";
/** Longer than every attempt together. */
const PAST_ALL_ATTEMPTS_MS = REPLACE_ATTEMPTS * REPLACE_RETRY_MS + 250;

/** Hold `path` open, as a scanner would, and release it after `ms`. */
function hold(path: string, ms: number): Promise<void> {
  const fd = openSync(path, "r");
  return delay(ms).then(() => closeSync(fd));
}

/** Hold `path` open until the first rename over it has been refused; returns how many were. */
function releaseAfterFirstRefusal(t: TestContext, path: string): () => number {
  const fs = require("node:fs") as typeof import("node:fs");
  const rename = fs.renameSync;
  const fd = openSync(path, "r");
  let refusals = 0;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    try {
      rename(from, to);
    } catch (error) {
      if (to === path) {
        refusals += 1;
        if (refusals === 1) closeSync(fd);
      }
      throw error;
    }
  });
  return () => refusals;
}

function assertNoTemporaryFiles(path: string): void {
  assert.deepEqual(readdirSync(dirname(path)).filter((name) => name.includes(".tmp")), []);
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + 5_000; !done(); await delay(5)) assert.ok(Date.now() < deadline, `timed out: ${what}`);
}

const OWNER: NativeManagedAssociationOwner = {
  slotId: "slot-1", backend: "claude", conversationId: "0f8fad5b-d9cb-469f-a165-70867728950e",
  workspace: process.platform === "win32" ? "C:\\work\\project" : "/work/project",
};

async function associationFixture(t: TestContext): Promise<{ stateRoot: string; path: string }> {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "prg-save-contention-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, "session-host");
  mkdirSync(stateRoot, { mode: 0o700 });
  assert.equal((await writeNativeManagedAssociations(stateRoot, OWNER, { waveRoots: ["/first"], bundles: [] })).status, "published");
  return { stateRoot, path: nativeManagedAssociationPath(stateRoot, OWNER) };
}

test("overlapping managed association saves wait out a brief hold and keep the newest", async (t) => {
  const { stateRoot, path } = await associationFixture(t);
  const held = hold(path, 80);
  const results = await Promise.all(["/second", "/third"].map((root) =>
    writeNativeManagedAssociations(stateRoot, OWNER, { waveRoots: [root], bundles: [] })));
  await held;
  assert.deepEqual(results, [{ status: "published", revision: 2 }, { status: "published", revision: 3 }]);
  const saved = await readNativeManagedAssociations(stateRoot, OWNER);
  assert.deepEqual(saved.status === "loaded" && saved.associations.waveRoots, ["/third"]);
  assertNoTemporaryFiles(path);
});

test("a managed association file that stays open fails the save and keeps the old file", { skip: windowsOnly }, async (t) => {
  const { stateRoot, path } = await associationFixture(t);
  const before = readFileSync(path, "utf8");
  const fd = openSync(path, "r");
  try {
    assert.deepEqual(await writeNativeManagedAssociations(stateRoot, OWNER, { waveRoots: ["/second"], bundles: [] }),
      { status: "failed", reason: "publication-failed" });
  } finally {
    closeSync(fd);
  }
  assert.equal(readFileSync(path, "utf8"), before);
  assertNoTemporaryFiles(path);
});

test("a managed association file swapped while its save waits is not overwritten", { skip: windowsOnly }, async (t) => {
  const { stateRoot, path } = await associationFixture(t);
  const fd = openSync(path, "r");
  let swapped = false;
  const result = await writeNativeManagedAssociations(stateRoot, OWNER, { waveRoots: ["/second"], bundles: [] }, {
    afterCommitReads: () => {
      // Runs after the first refused attempt and before the next one.
      setTimeout(() => {
        closeSync(fd);
        renameSync(path, `${path}.aside`);
        writeFileSync(path, "someone else's file");
        swapped = true;
      }, REPLACE_RETRY_MS / 2);
    },
  });
  assert.equal(swapped, true);
  assert.deepEqual(result, { status: "refused", reason: "unsafe-path" });
  assert.equal(readFileSync(path, "utf8"), "someone else's file");
  assertNoTemporaryFiles(path);
});

test("a Claude attach route save waits out a brief hold", { skip: windowsOnly }, async (t) => {
  const stateRoot = protectedDirectory(await ownedRoot(t));
  const options = storage(production());
  const seed = await createdSeed(stateRoot, options);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(), {}, options), { status: "published", revision: 1 });
  const path = nativeClaudeAttachRoutePath(stateRoot, seed.launchId)!;
  const refusals = releaseAfterFirstRefusal(t, path);
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, nextGeneration(), {}, options), { status: "published", revision: 2 });
  assert.equal(refusals(), 1);
  assert.equal((await readNativeClaudeAttachRouteForLaunch(stateRoot, seed.launchId, {}, options)).status, "loaded");
  assertNoTemporaryFiles(path);
});

test("an outdated review hook file is replaced once a brief hold ends", { skip: windowsOnly }, async (t) => {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), "prg-save-hook-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const relayEntry = join(directory, "relay.js");
  writeFileSync(relayEntry, "// never run\n");
  const path = codexReviewShimPath(directory, "win32");
  writeFileSync(path, "an earlier version");
  const refusals = releaseAfterFirstRefusal(t, path);
  const outcome = await prepareNativeReviewHookLaunch({
    backend: "codex", platform: "win32", env: {}, ownedCodexBackend: true,
    scan: scanNativeArgPositions("codex", [], "codex"),
    codexHookDirectory: directory,
    entrypoints: { nodeExecutable: process.execPath, relayEntry },
    windowsCommandQuoter: (token) => `"${token}"`,
    bootstrap: {
      version: 1, backend: "codex", socketPath: "/synthetic/socket", generation: "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d",
      instanceId: "11111111-2222-4333-8444-555555555555", token: "a".repeat(64),
    },
  });
  assert.equal(outcome.review, "prepared", JSON.stringify(outcome));
  assert.equal(refusals(), 1);
  assert.ok(readFileSync(path, "utf8").includes(relayEntry), "the current version is in place");
  assertNoTemporaryFiles(path);
});

test("a refused replace is retried without blocking, within its bound, and other errors are not", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "prg-save-retry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const refused = Object.assign(new Error("refused"), { code: "EPERM", syscall: "rename" });
  let attempts = 0;
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 10);
  await assert.rejects(retryRefusedReplace(() => { attempts += 1; throw refused; }), refused);
  clearInterval(timer);
  assert.equal(attempts, process.platform === "win32" ? REPLACE_ATTEMPTS : 1);
  if (process.platform === "win32") assert.ok(ticks >= REPLACE_ATTEMPTS - 1, "timers kept running between attempts");
  for (const error of [new Error("plain"), Object.assign(new Error("open"), { code: "EPERM", syscall: "open" }),
    Object.assign(new Error("full"), { code: "ENOSPC", syscall: "rename" })]) {
    attempts = 0;
    await assert.rejects(retryRefusedReplace(() => { attempts += 1; throw error; }), error);
    assert.equal(attempts, 1);
  }
});

/** A Main run over a real agent directory, with its sidebar actions in hand. */
function mainOver(agentDir: string, extra: MainTestDependencies = {}): { harness: Harness; act(action: SidebarAction): void; sidebar(): SidebarController } {
  let dispatch: ((action: SidebarAction) => void) | undefined;
  let sidebar: SidebarController | undefined;
  const harness = createHarness({}, {
    createSessionSetup: () => ({
      nativeSetup: true, nativeAgentDir: agentDir,
      profileRegistry: { prepare: () => { throw new Error("no profile is prepared here"); } },
    }),
    openHostState: ({ agentDir: ownedDir, hostId }) => ({ status: "opened", state: {
      agentDir: ownedDir, hostId, ownershipPath: join(ownedDir, "synthetic-owner"),
      roster: undefined, problem: undefined, persist: () => true, release: () => true,
    } }),
    createSidebar: (options) => {
      dispatch = options?.onAction;
      sidebar = new SidebarController(options);
      return sidebar;
    },
    ...extra,
  });
  return { harness, act: (action) => dispatch!(action), sidebar: () => sidebar! };
}

function agentDirectory(t: TestContext): string {
  const agentDir = makeMainTestDirectory("save-contention");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(join(agentDir, "keybindings.json"), "{}", "utf8");
  return agentDir;
}

test("host settings saves wait out a brief hold, and the newest choice wins", { skip: windowsOnly }, async (t) => {
  const agentDir = agentDirectory(t);
  writeAppearanceConfig(agentDir, { theme: "dark" });
  writeHostLoggingConfig(agentDir, { level: "info", fileMiB: 10, files: 5 });
  const main = mainOver(agentDir);
  try {
    await ready(main.harness);
    const failures: string[] = [];
    for (const method of ["failThemeSave", "failLoggingSave", "failHostShortcutSave"] as const) {
      t.mock.method(main.sidebar(), method, (_id: number, message: string) => { failures.push(message); });
    }
    const theme = () => (JSON.parse(readFileSync(appearancePath(agentDir), "utf8")) as { theme: string }).theme;
    let held = hold(appearancePath(agentDir), 80);
    main.act({ type: "theme-save", requestId: 1, theme: "light" });
    assert.equal(theme(), "dark", "the action returned while the file was still held");
    await held;
    await until(() => theme() === "light", "the theme is saved");

    // The first choice is still waiting when the second is made and saved.
    held = hold(appearancePath(agentDir), 20);
    main.act({ type: "theme-save", requestId: 2, theme: "dark" });
    await held;
    main.act({ type: "theme-save", requestId: 3, theme: "light" });
    assert.equal(theme(), "light");
    await delay(PAST_ALL_ATTEMPTS_MS);
    assert.equal(theme(), "light", "the older choice never returns");

    // Shortcuts and logging share one file; neither save loses the other.
    held = hold(hostShortcutsPath(agentDir), 80);
    main.act({ type: "logging-save", requestId: 4, logging: { level: "debug", fileMiB: 7, files: 3 } });
    main.act({ type: "host-shortcuts-save", requestId: 5, bindings: { toggle: "ctrl+alt+t", returnToMain: "ctrl+alt+m" } });
    await held;
    await until(() => {
      const saved = readHostShortcutConfig(agentDir) as { bindings: { toggle: string }; logging?: { level: string } };
      return saved.logging?.level === "debug" && saved.bindings.toggle === "ctrl+alt+t";
    }, "both settings are saved");
    assert.deepEqual(failures, []);
    assertNoTemporaryFiles(appearancePath(agentDir));
  } finally {
    assert.equal(await closeWithSignal(main.harness), 0);
  }
});

test("a settings file that stays open reports one failure and keeps the old setting", { skip: windowsOnly }, async (t) => {
  const agentDir = agentDirectory(t);
  writeAppearanceConfig(agentDir, { theme: "dark" });
  const main = mainOver(agentDir);
  const path = appearancePath(agentDir);
  const before = readFileSync(path, "utf8");
  try {
    await ready(main.harness);
    const failed = t.mock.method(main.sidebar(), "failThemeSave", () => undefined);
    const held = hold(path, PAST_ALL_ATTEMPTS_MS);
    main.act({ type: "theme-save", requestId: 1, theme: "light" });
    assert.equal(failed.mock.callCount(), 0, "not reported while it may still succeed");
    await held;
    assert.equal(failed.mock.callCount(), 1);
    assert.equal(readFileSync(path, "utf8"), before);
    assertNoTemporaryFiles(path);
  } finally {
    assert.equal(await closeWithSignal(main.harness), 0);
  }
});

/** Move the drawn highlight to `label` and press Enter. */
async function choose(harness: Harness, label: string): Promise<void> {
  const drawn = () => plain(harness.writer.frames.at(-1)?.frame).split("\n").some((line) => line.includes(`> ${label}`));
  for (let step = 0; step <= 8 && !drawn(); step += 1) {
    harness.terminal.emitInput("\x1b[B");
    await nextTurn();
  }
  assert.ok(drawn(), `${label} is highlighted`);
  harness.terminal.emitInput(ENTER);
  await nextTurn();
}

test("a theme saved after its pane was closed still applies, and a late failure is still shown", { skip: windowsOnly }, async (t) => {
  const agentDir = agentDirectory(t);
  writeAppearanceConfig(agentDir, { theme: "dark" });
  const path = appearancePath(agentDir);
  const theme = () => (JSON.parse(readFileSync(path, "utf8")) as { theme: string }).theme;
  const main = mainOver(agentDir);
  try {
    await ready(main.harness);
    const errors = t.mock.method(main.sidebar(), "showError");
    await choose(main.harness, "Settings");
    await choose(main.harness, "Theme");
    let fd = openSync(path, "r");
    await choose(main.harness, "Light");
    main.harness.terminal.emitInput(ESC);
    await nextTurn();
    assert.equal(theme(), "dark", "the pane closed while the save was waiting");
    closeSync(fd);
    await until(() => theme() === "light", "the theme is saved");
    assert.equal(main.sidebar().currentTheme, "light", "the saved theme is the one shown");
    assert.equal(errors.mock.callCount(), 0);

    fd = openSync(path, "r");
    main.act({ type: "theme-save", requestId: 900, theme: "dark" }); // no pane is waiting for this one
    await delay(PAST_ALL_ATTEMPTS_MS);
    closeSync(fd);
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(main.sidebar().currentTheme, "light");
    assert.equal(theme(), "light");
  } finally {
    assert.equal(await closeWithSignal(main.harness), 0);
  }
});

test("shortcuts saved after their editor was closed still apply", { skip: windowsOnly }, async (t) => {
  const agentDir = agentDirectory(t);
  writeHostLoggingConfig(agentDir, { level: "info", fileMiB: 10, files: 5 });
  const main = mainOver(agentDir);
  try {
    await ready(main.harness);
    const applied = t.mock.method(main.sidebar(), "completeHostShortcutSave");
    const held = hold(hostShortcutsPath(agentDir), 80);
    main.act({ type: "host-shortcuts-save", requestId: 900, bindings: { toggle: "ctrl+alt+t", returnToMain: "ctrl+alt+m" } });
    await held;
    await until(() => applied.mock.callCount() === 1, "the shortcuts are applied");
    assert.equal(applied.mock.calls[0]!.result, false, "no editor was open");
    const before = main.sidebar().visible;
    main.harness.terminal.emitInput("\x1b[116;7u"); // the new toggle key
    await nextTurn();
    assert.equal(main.sidebar().visible, !before, "the saved toggle key works at once");
  } finally {
    assert.equal(await closeWithSignal(main.harness), 0);
  }
});

const THEME_FAILURE = "Appearance settings could not be saved; the previous appearance remains active";
const SHORTCUTS_FAILURE = "Host shortcut settings could not be saved; previous bindings remain active";
const NEW_SHORTCUTS = { toggle: "ctrl+alt+t", returnToMain: "ctrl+alt+m" };

test("a theme or shortcut save that stays refused is explained without the system error", { skip: windowsOnly }, async (t) => {
  const agentDir = agentDirectory(t);
  writeAppearanceConfig(agentDir, { theme: "dark" });
  writeHostShortcutConfig(agentDir, { toggle: "f8", returnToMain: "f9" });
  const main = mainOver(agentDir);
  const paths = [appearancePath(agentDir), hostShortcutsPath(agentDir)];
  const before = paths.map((path) => readFileSync(path, "utf8"));
  const pane = () => main.sidebar().renderForm(100, 30).lines.join(" ").replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
  try {
    await ready(main.harness);
    const errors = t.mock.method(main.sidebar(), "showError");
    const held = paths.map((path) => openSync(path, "r"));
    try {
      await choose(main.harness, "Settings");
      await choose(main.harness, "Theme");
      await choose(main.harness, "Light");
      await until(() => pane().includes(THEME_FAILURE), "the Theme pane explains the failure");
      assert.doesNotMatch(pane(), /EPERM|EBUSY|EACCES|rename|\.tmp/);
      main.harness.terminal.emitInput(ESC);
      await nextTurn();
      await choose(main.harness, "Host shortcuts");
      main.harness.terminal.emitInput(ENTER);
      await until(() => pane().includes(SHORTCUTS_FAILURE), "the shortcut editor explains the failure");
      assert.doesNotMatch(pane(), /EPERM|EBUSY|EACCES|rename|\.tmp/);
      assert.equal(errors.mock.callCount(), 0);

      // No pane is waiting for these two, so the sidebar shows them.
      main.act({ type: "theme-save", requestId: 900, theme: "light" });
      await until(() => errors.mock.callCount() === 1, "the sidebar explains the theme failure");
      main.act({ type: "host-shortcuts-save", requestId: 901, bindings: NEW_SHORTCUTS });
      await until(() => errors.mock.callCount() === 2, "the sidebar explains the shortcut failure");
      assert.deepEqual(errors.mock.calls.map((call) => call.arguments[0]), [THEME_FAILURE, SHORTCUTS_FAILURE]);
    } finally {
      for (const fd of held) closeSync(fd);
    }
    assert.deepEqual(paths.map((path) => readFileSync(path, "utf8")), before);
  } finally {
    assert.equal(await closeWithSignal(main.harness), 0);
  }
});

test("a settings save hides system errors but keeps messages that help correct the setting", async (t) => {
  const agentDir = agentDirectory(t);
  let failure = new Error();
  const refuse = () => { throw failure; };
  const main = mainOver(agentDir, { writeAppearanceConfig: refuse, writeHostShortcutConfig: refuse });
  try {
    await ready(main.harness);
    const errors = t.mock.method(main.sidebar(), "showError");
    const shown = (error: Error, bindings = NEW_SHORTCUTS): unknown[] => {
      failure = error;
      errors.mock.resetCalls();
      main.act({ type: "theme-save", requestId: 900, theme: "light" });
      main.act({ type: "host-shortcuts-save", requestId: 901, bindings });
      return errors.mock.calls.map((call) => call.arguments[0]);
    };
    for (const code of ["ENOSPC", "EACCES", "EROFS", "UNKNOWN"]) {
      const error = Object.assign(new Error(`${code}: failed, open '/private/settings.json.tmp'`), { code, syscall: "open" });
      assert.deepEqual(shown(error), [THEME_FAILURE, SHORTCUTS_FAILURE], code);
    }
    const helpful = "existing settings contain malformed JSON; the existing file was not replaced";
    assert.deepEqual(shown(new Error(helpful)), [helpful, helpful]);
    const [, invalid] = shown(new Error(helpful), { toggle: "f8", returnToMain: "f8" });
    assert.match(String(invalid), /must|different|distinct|same/i, "an invalid shortcut is still explained");
    assert.notEqual(invalid, SHORTCUTS_FAILURE);
  } finally {
    assert.equal(await closeWithSignal(main.harness), 0);
  }
});

test("shutdown finishes a waiting settings save, or reports the one it could not make", { skip: windowsOnly }, async (t) => {
  for (const [holdMs, saved] of [[60, "light"], [PAST_ALL_ATTEMPTS_MS + 1_000, "dark"]] as const) {
    const agentDir = agentDirectory(t);
    writeAppearanceConfig(agentDir, { theme: "dark" });
    const main = mainOver(agentDir);
    await ready(main.harness);
    const held = hold(appearancePath(agentDir), holdMs);
    main.act({ type: "theme-save", requestId: 1, theme: "light" });
    assert.equal(await closeWithSignal(main.harness), 0);
    assert.equal((JSON.parse(readFileSync(appearancePath(agentDir), "utf8")) as { theme: string }).theme, saved);
    assert.equal(main.harness.reports.some((report) => /last settings change could not be saved/.test(report)), saved === "dark");
    await held;
    assertNoTemporaryFiles(appearancePath(agentDir));
  }
});

test("the roster store reports a refused save as one that can be tried again", { skip: windowsOnly }, (t) => {
  const agentDir = agentDirectory(t);
  const opened = openHostState({ agentDir, hostId: "save-contention" });
  assert.ok(opened.status === "opened");
  const { state } = opened;
  const roster: StoredRoster = { version: 1, entries: [] } as unknown as StoredRoster;
  assert.equal(state.persist(roster), true);
  const path = rosterStorePath(agentDir);
  const fd = openSync(path, "r");
  try {
    assert.equal(state.persist(roster), false);
    assert.equal(state.saveRefused, true);
  } finally {
    closeSync(fd);
  }
  assert.equal(state.persist(undefined as unknown as StoredRoster), false);
  assert.equal(state.saveRefused, false, "an invalid roster is not worth trying again");
  assert.equal(state.persist(roster), true);
  assert.equal(state.saveRefused, false);
  assertNoTemporaryFiles(path);
  assert.equal(state.release(), true);
});

/** A roster store that refuses saves while `refusing`, as an open file does. */
function refusingRoster(): { refusing: boolean; attempts: string[]; saved: string[]; events: string[]; open: MainTestDependencies["openHostState"] } {
  const store = {
    refusing: false, attempts: [] as string[], saved: [] as string[], events: [] as string[],
    open: (({ agentDir, hostId }) => ({ status: "opened", state: {
      agentDir, hostId, ownershipPath: join(agentDir, "synthetic-owner"), roster: undefined, problem: undefined,
      get saveRefused() { return store.refusing; },
      persist: (roster: StoredRoster) => {
        store.attempts.push(JSON.stringify(roster));
        if (store.refusing) return false;
        store.saved.push(JSON.stringify(roster));
        store.events.push("saved");
        return true;
      },
      release: () => { store.events.push("released"); return true; },
    } })) as MainTestDependencies["openHostState"],
  };
  return store;
}

const ROSTER_FAILURE = /roster could not be saved/;

test("a refused roster save is tried again on its own and shows no error", async (t) => {
  const store = refusingRoster();
  const main = mainOver(agentDirectory(t), { openHostState: store.open });
  try {
    await ready(main.harness);
    const errors = t.mock.method(main.sidebar(), "showError");
    store.refusing = true;
    fillForm(main.harness.terminal, "/first/workspace");
    await nextTurn();
    const newest = store.attempts.at(-1) ?? "";
    assert.ok(newest.includes("/first/workspace"), "the new row was offered to the store");
    assert.equal(store.saved.includes(newest), false);
    store.refusing = false;
    await until(() => store.saved.at(-1) === newest, "the newest roster is saved without another change");
    const { length } = store.attempts;
    await delay(PAST_ALL_ATTEMPTS_MS);
    assert.equal(store.attempts.length, length, "nothing is saved twice");
    assert.equal(errors.mock.calls.some((call) => ROSTER_FAILURE.test(String(call.arguments[0]))), false);
  } finally {
    assert.equal(await closeWithSignal(main.harness), 0);
  }
});

test("a roster that stays refused is reported once and stops being tried", async (t) => {
  const store = refusingRoster();
  const main = mainOver(agentDirectory(t), { openHostState: store.open });
  try {
    await ready(main.harness);
    const errors = t.mock.method(main.sidebar(), "showError");
    store.refusing = true;
    fillForm(main.harness.terminal, "/first/workspace");
    await delay(PAST_ALL_ATTEMPTS_MS);
    assert.equal(errors.mock.calls.filter((call) => ROSTER_FAILURE.test(String(call.arguments[0]))).length, 1);
    const { length } = store.attempts;
    await delay(REPLACE_RETRY_MS * 3);
    assert.equal(store.attempts.length, length, "the retries are bounded");
  } finally {
    assert.equal(await closeWithSignal(main.harness), 0);
  }
});

test("shutdown finishes a waiting roster save before it gives up ownership", async (t) => {
  const store = refusingRoster();
  const main = mainOver(agentDirectory(t), { openHostState: store.open });
  await ready(main.harness);
  store.refusing = true;
  fillForm(main.harness.terminal, "/first/workspace");
  await nextTurn();
  const newest = store.attempts.at(-1) ?? "";
  assert.ok(newest.includes("/first/workspace"));
  const closed = closeWithSignal(main.harness);
  store.refusing = false;
  assert.equal(await closed, 0);
  assert.equal(store.saved.at(-1), newest);
  assert.deepEqual(store.events.slice(-2), ["saved", "released"]);
});
