/**
 * Direct mode-cycle hotkey (issues #20, #917). The hotkey is session-only:
 * it advances THIS activation's live operating mode through the shared
 * transition and never writes the config file. The switched mode seeds the
 * next /review-settings transaction, where an explicit Save persists it;
 * Cancel or an unsaved exit leaves the saved bytes and fresh activations
 * unchanged. Binding, occupancy, and settings semantics are unchanged.
 *
 * Evidence limits: these tests drive the production registration path
 * (activate → registerModeCycleShortcut) in-process with a captured
 * shortcut-API host. They do not exercise a real native Pi terminal process,
 * where Pi itself dispatches the keypress; that seam is owned elsewhere.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { normalizeConfig, normalizeModeCycleShortcut } from "../src/config";
import { findOccupiedHostBindings, setHostKeybindingLoader } from "../src/host-keybindings";
import { registerModeCycleShortcut } from "../src/mode-cycle";
import { nextOperatingMode } from "../src/operating-mode";
import { activate } from "../src/index";
import { testCheckpointActivation } from "./checkpoint-scope-helpers";

let previousConfig: string | undefined;
let previousDisabled: string | undefined;
let previousRole: string | undefined;

beforeEach(() => {
  previousConfig = process.env.PI_REVIEW_GATE_CONFIG;
  previousDisabled = process.env.PI_REVIEW_GATE_DISABLED;
  previousRole = process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  setHostKeybindingLoader(undefined);
});

afterEach(() => {
  if (previousConfig === undefined) delete process.env.PI_REVIEW_GATE_CONFIG;
  else process.env.PI_REVIEW_GATE_CONFIG = previousConfig;
  if (previousDisabled === undefined) delete process.env.PI_REVIEW_GATE_DISABLED;
  else process.env.PI_REVIEW_GATE_DISABLED = previousDisabled;
  if (previousRole === undefined) delete process.env.PI_REVIEW_GATE_RUNTIME_ROLE;
  else process.env.PI_REVIEW_GATE_RUNTIME_ROLE = previousRole;
  setHostKeybindingLoader(undefined);
});

interface CapturedShortcut {
  key: string;
  description?: string;
  handler: (ctx: unknown) => Promise<void> | void;
}

interface Harness {
  hooks: Map<string, Array<(...args: unknown[]) => unknown>>;
  notices: string[];
  shortcuts: Map<string, CapturedShortcut>;
  reviewSettings: () => ((args: string, ctx: unknown) => Promise<void>) | undefined;
  pi: Record<string, unknown>;
}

function createHarness(): Harness {
  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const notices: string[] = [];
  const shortcuts = new Map<string, CapturedShortcut>();
  let reviewSettings: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const pi = {
    on(name: string, handler: (...args: unknown[]) => unknown) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      if (name === "review-settings") reviewSettings = options.handler;
    },
    registerShortcut(key: string, options: { description?: string; handler: (ctx: unknown) => Promise<void> | void }) {
      shortcuts.set(key, { key, description: options.description, handler: options.handler as CapturedShortcut["handler"] });
    },
    appendEntry() {},
    notify(message: string) { notices.push(message); },
    sendUserMessage() {},
  };
  return { hooks, notices, shortcuts, reviewSettings: () => reviewSettings, pi };
}

function shortcutTarget(notices: string[], status: { value: string }, selectors: string[] = []) {
  return {
    ui: {
      notify: (message: string) => { notices.push(message); },
      setStatus: (key: string, value: string | undefined) => { if (key === "review-gate-mode") status.value = value ?? ""; },
      select: async (title: string) => { selectors.push(title); return undefined; },
    },
  };
}

/** A settings menu that just answers the root menu with a queued choice. */
function settingsUi(notices: string[], rootChoice: string, expectMode?: RegExp) {
  return {
    select: async (title: string, choices: string[]) => {
      if (title === "Review settings") {
        if (expectMode) {
          const row = choices.find((choice) => choice.startsWith("Operating mode"));
          assert.match(row ?? "", expectMode, "the settings menu shows the switched live mode");
        }
        return rootChoice;
      }
      throw new Error(`Unexpected menu: ${title}`);
    },
    input: async () => undefined,
    notify: (message: string, type?: string) => { notices.push(`[${type ?? "info"}] ${message}`); },
    setStatus: () => {},
  };
}

async function triggerResults(hooks: Map<string, Array<(...args: unknown[]) => unknown>>, name: string, ...args: unknown[]): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const handler of hooks.get(name) ?? []) {
    results.push(await handler(...args));
  }
  return results.filter((result) => result !== undefined);
}

async function systemPromptFor(harness: Harness, cwd: string): Promise<string> {
  const results = await triggerResults(harness.hooks, "before_agent_start", { cwd, systemPrompt: "base instructions." });
  return results.map((result) => (result as { systemPrompt?: string }).systemPrompt ?? "").join("\n");
}

test("cycling changes only the live mode: saved file bytes are untouched and unrelated disk values never leak live", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-only-"));
  try {
    const configPath = join(dir, "config.json");
    const original = JSON.stringify({ operatingMode: "execute", maxCorrectionCycles: 8 });
    const config = normalizeConfig({ operatingMode: "execute", maxCorrectionCycles: 1 });
    await writeFile(configPath, original);
    let handler: CapturedShortcut["handler"] | undefined;
    registerModeCycleShortcut({
      pi: { registerShortcut: (_key: string, options: CapturedShortcut) => { handler = options.handler; } },
      config,
      applyModeTransition: async () => {},
    });
    assert.ok(handler);
    await handler({});
    assert.equal(config.operatingMode, "orchestrate");
    assert.equal(config.maxCorrectionCycles, 1, "unrelated disk edits must not silently become live");
    assert.equal(await readFile(configPath, "utf8"), original, "the session-only hotkey must not write the config file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("nextOperatingMode advances the canonical order and wraps", () => {
  assert.equal(nextOperatingMode("execute"), "orchestrate");
  assert.equal(nextOperatingMode("orchestrate"), "plan-research");
  assert.equal(nextOperatingMode("plan-research"), "execute");
});

test("normalizeModeCycleShortcut canonicalizes valid bindings and rejects invalid ones", () => {
  assert.equal(normalizeModeCycleShortcut("ALT+M"), "alt+m");
  assert.equal(normalizeModeCycleShortcut("ctrl + shift + r"), "ctrl+shift+r");
  assert.equal(normalizeModeCycleShortcut("shift+return"), "shift+enter");
  assert.equal(normalizeModeCycleShortcut("alt+pageup"), "alt+pageUp");
  assert.equal(normalizeModeCycleShortcut("ctrl+f12"), "ctrl+f12");
  assert.equal(normalizeModeCycleShortcut("alt+,"), "alt+,");
  assert.equal(normalizeModeCycleShortcut("m"), "m");
  assert.equal(normalizeModeCycleShortcut("f6"), "f6");
  assert.throws(() => normalizeModeCycleShortcut("alt+"), /must be a key/);
  assert.throws(() => normalizeModeCycleShortcut("alt+m+n"), /modifiers/);
  assert.throws(() => normalizeModeCycleShortcut("alt+m+ctrl"), /modifiers/);
  assert.throws(() => normalizeModeCycleShortcut("hyper+m"), /modifiers/);
  assert.throws(() => normalizeModeCycleShortcut("alt+volume"), /key must be/);
  assert.throws(() => normalizeModeCycleShortcut("alt+constructor"), /key must be/);
  assert.throws(() => normalizeModeCycleShortcut("alt+__proto__"), /key must be/);
  assert.throws(() => normalizeModeCycleShortcut(42), /must be a string/);
  // Omitted fields keep the documented default; invalid explicit values fail strictly.
  assert.equal(normalizeModeCycleShortcut(undefined), "alt+m");
  assert.equal(normalizeConfig({}).modeCycleShortcut, "alt+m");
  assert.equal(normalizeConfig({ modeCycleShortcut: "ctrl+shift+r" }).modeCycleShortcut, "ctrl+shift+r");
});

test("findOccupiedHostBindings reports named host bindings and unresolved hosts", () => {
  setHostKeybindingLoader(() => ({ "app.thinking.cycle": "shift+tab", "app.model.cycleForward": ["ctrl+p", "alt+p"] }));
  assert.deepEqual(findOccupiedHostBindings("alt+p"), { resolved: true, bindings: ["app.model.cycleForward"] });
  assert.deepEqual(findOccupiedHostBindings("SHIFT+TAB"), { resolved: true, bindings: ["app.thinking.cycle"] });
  assert.deepEqual(findOccupiedHostBindings("alt+m"), { resolved: true, bindings: [] });
  setHostKeybindingLoader(() => undefined);
  assert.deepEqual(findOccupiedHostBindings("shift+tab"), { resolved: false, bindings: [] });
});

test("startup names an occupied host binding and does not register or override it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-occupied-"));
  const configPath = join(dir, "config.json");
  try {
    await writeFile(configPath, JSON.stringify({ enabled: true, operatingMode: "execute", modeCycleShortcut: "ctrl+o" }));
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    setHostKeybindingLoader(() => ({ "app.tools.expand": "ctrl+o" }));
    const harness = createHarness();
    await activate(harness.pi, testCheckpointActivation());
    assert.match(harness.notices.join("\n"), /mode cycle hotkey 'ctrl\+o' is also used by built-in Pi binding\(s\) \(app\.tools\.expand\)/);
    assert.ok(!harness.shortcuts.has("ctrl+o"), "a known occupied host key must not be registered or overridden");
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).operatingMode, "execute");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("occupancy comparison is chord-identity based: reordered equivalent modifiers collide", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-chord-"));
  const configPath = join(dir, "config.json");
  try {
    // The config stores the modifier order as written; the host reports the
    // same physical chord in a different order. They must still collide.
    await writeFile(configPath, JSON.stringify({ enabled: true, operatingMode: "execute", modeCycleShortcut: "shift+ctrl+r" }));
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    setHostKeybindingLoader(() => ({ "app.commandPalette": "ctrl+shift+r" }));
    const harness = createHarness();
    await activate(harness.pi, testCheckpointActivation());
    assert.match(harness.notices.join("\n"), /mode cycle hotkey 'shift\+ctrl\+r' is also used by built-in Pi binding\(s\) \(app\.commandPalette\)/);
    assert.ok(!harness.shortcuts.has("shift+ctrl+r"), "an equivalent reordered chord must not be registered");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("overlapping presses serialize complete cycle operations: two presses advance twice, three wrap, file bytes untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-race-"));
  const configPath = join(dir, "config.json");
  try {
    const original = JSON.stringify({ enabled: true, operatingMode: "execute" });
    await writeFile(configPath, original);
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const harness = createHarness();
    await activate(harness.pi, testCheckpointActivation());
    const shortcut = harness.shortcuts.get("alt+m");
    assert.ok(shortcut, "the default alt+m binding is registered");

    const notices = harness.notices;
    const status = { value: "" };
    const ctx = shortcutTarget(notices, status);

    // Two presses before either finishes: both advances must land.
    const first = shortcut.handler(ctx);
    const second = shortcut.handler(ctx);
    await Promise.all([first, second]);
    assert.equal(status.value, "operating mode: Plan/research");
    assert.match(notices.join("\n"), /operating mode is now Plan\/research/);

    // A third press wraps plan-research → execute, with status agreeing.
    await shortcut.handler(ctx);
    assert.equal(status.value, "operating mode: Prefer execution");
    assert.equal(await readFile(configPath, "utf8"), original, "the session-only hotkey must not write the config file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mode cycling is registered with the configured binding and advances the live mode with wrap, status, and no menu", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-wrap-"));
  const configPath = join(dir, "config.json");
  try {
    const original = JSON.stringify({ enabled: true, operatingMode: "execute" });
    await writeFile(configPath, original);
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const harness = createHarness();
    await activate(harness.pi, testCheckpointActivation());
    const shortcut = harness.shortcuts.get("alt+m");
    assert.ok(shortcut, "the default alt+m binding is registered");
    assert.match(shortcut.description ?? "", /Cycle the review gate operating mode directly/);

    const notices = harness.notices;
    const status = { value: "" };
    const selectorCalls: string[] = [];
    const press = async () => {
      await shortcut.handler(shortcutTarget(notices, status, selectorCalls));
    };
    for (const label of ["Prefer orchestration", "Plan/research", "Prefer execution"] as const) {
      await press();
      assert.equal(status.value, `operating mode: ${label}`);
      assert.match(notices.join("\n"), new RegExp(`operating mode is now ${label}`));
    }
    assert.deepEqual(selectorCalls, [], "cycling must never open a selector or popup");

    // Prompt replacement is the same shared path: the next normal run gets
    // only the current mode's segment plus the base prompt.
    const systemPrompt = await systemPromptFor(harness, dir);
    assert.match(systemPrompt, /# Execution posture/, "the last cycle left execute active");
    assert.ok(!systemPrompt.includes("# Orchestrator role"));

    await press();
    const restored = await systemPromptFor(harness, dir);
    assert.match(restored, /# Orchestrator role/);
    assert.ok(!restored.includes("# Execution posture"));
    assert.equal(await readFile(configPath, "utf8"), original, "the session-only hotkey must not write the config file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cycling needs no config file at all: a no-path activation still advances and transitions", async () => {
  const config = normalizeConfig({ operatingMode: "execute" });
  let transitions = 0;
  let handler: CapturedShortcut["handler"] | undefined;
  registerModeCycleShortcut({
    pi: { registerShortcut: (_key: string, options: { description?: string; handler: CapturedShortcut["handler"] }) => { handler = options.handler; } },
    config,
    applyModeTransition: async () => { transitions += 1; },
  });
  assert.ok(handler);
  await handler({});
  assert.equal(config.operatingMode, "orchestrate");
  assert.equal(transitions, 1, "the shared transition runs for every successful cycle");
});

test("cycling keeps working when the config file disappears after activation: the live mode advances and the file is not recreated", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-nofile-"));
  const configPath = join(dir, "config.json");
  try {
    await writeFile(configPath, JSON.stringify({ enabled: true, operatingMode: "execute" }));
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const harness = createHarness();
    await activate(harness.pi, testCheckpointActivation());
    // The saved config becomes unavailable AFTER production activation.
    await rm(configPath);
    const shortcut = harness.shortcuts.get("alt+m");
    assert.ok(shortcut);
    const status = { value: "" };
    await shortcut.handler(shortcutTarget(harness.notices, status));
    assert.equal(status.value, "operating mode: Prefer orchestration", "a vanished config file must not block the session-only cycle");
    await assert.rejects(readFile(configPath, "utf8"), "the hotkey must not recreate the config file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the cycle queue is scoped per registration: one activation's slow transition never blocks another activation's press", async () => {
  const events: string[] = [];
  let releaseA: () => void = () => {};
  const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
  let aCalls = 0;
  const configA = normalizeConfig({ operatingMode: "execute" });
  const configB = normalizeConfig({ operatingMode: "execute" });
  let handlerA: CapturedShortcut["handler"] | undefined;
  let handlerB: CapturedShortcut["handler"] | undefined;
  registerModeCycleShortcut({
    pi: { registerShortcut: (_key: string, options: CapturedShortcut) => { handlerA = options.handler; } },
    config: configA,
    applyModeTransition: async () => { aCalls += 1; events.push(`A${aCalls}:start`); await gateA; events.push(`A${aCalls}:done`); },
  });
  registerModeCycleShortcut({
    pi: { registerShortcut: (_key: string, options: CapturedShortcut) => { handlerB = options.handler; } },
    config: configB,
    applyModeTransition: async () => { events.push("B:done"); },
  });
  assert.ok(handlerA && handlerB);

  const pressA1 = handlerA({});
  // A second press in the SAME registration is enqueued while A's first
  // transition is still gated: within one registration the queue must not
  // start it yet, so its mode read and advance are still pending.
  const pressA2 = handlerA({});
  // B's press must not serialize behind A's still-pending transition.
  await handlerB({});
  assert.deepEqual(events, ["A1:start", "B:done"]);
  assert.equal(configA.operatingMode, "orchestrate", "A's queued second press must not have started its own advance");
  assert.equal(configB.operatingMode, "orchestrate", "each registration advances only its own activation's config");
  releaseA();
  await Promise.all([pressA1, pressA2]);
  assert.deepEqual(events, ["A1:start", "B:done", "A1:done", "A2:start", "A2:done"], "the queued second press runs only after the first finishes");
  assert.equal(configA.operatingMode, "plan-research", "the queued second press then advances once more");
});

test("separate activations cycle independently: pressing in one leaves the other's live mode and prompt untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-separate-"));
  const configPath = join(dir, "config.json");
  try {
    const original = JSON.stringify({ enabled: true, operatingMode: "execute" });
    await writeFile(configPath, original);
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const harnessA = createHarness();
    const harnessB = createHarness();
    await activate(harnessA.pi, testCheckpointActivation());
    await activate(harnessB.pi, testCheckpointActivation());
    const shortcutA = harnessA.shortcuts.get("alt+m");
    assert.ok(shortcutA);

    const statusA = { value: "" };
    await shortcutA.handler(shortcutTarget(harnessA.notices, statusA));
    assert.equal(statusA.value, "operating mode: Prefer orchestration");

    // Activation B is untouched: its next run still gets the saved mode's
    // segment, and B's own shortcut still advances from the saved mode.
    const promptB = await systemPromptFor(harnessB, dir);
    assert.match(promptB, /# Execution posture/);
    assert.ok(!promptB.includes("# Orchestrator role"));
    const statusB = { value: "" };
    await harnessB.shortcuts.get("alt+m")!.handler(shortcutTarget(harnessB.notices, statusB));
    assert.equal(statusB.value, "operating mode: Prefer orchestration");
    assert.equal(await readFile(configPath, "utf8"), original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the hotkey registers and cycles under a custom configured binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-custom-"));
  const configPath = join(dir, "config.json");
  try {
    await writeFile(configPath, JSON.stringify({ enabled: true, operatingMode: "execute", modeCycleShortcut: "ctrl+shift+r" }));
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const harness = createHarness();
    await activate(harness.pi, testCheckpointActivation());
    assert.ok(!harness.shortcuts.has("alt+m"), "the configured binding replaces the default");
    const shortcut = harness.shortcuts.get("ctrl+shift+r");
    assert.ok(shortcut, "the custom binding is registered");
    const status = { value: "" };
    await shortcut.handler(shortcutTarget(harness.notices, status));
    assert.equal(status.value, "operating mode: Prefer orchestration");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session-only switch is visible live and in /review-settings; explicit Save persists it and fresh activations start from it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-save-"));
  const configPath = join(dir, "config.json");
  try {
    await writeFile(configPath, JSON.stringify({ enabled: true, operatingMode: "execute" }));
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const harness = createHarness();
    await activate(harness.pi, testCheckpointActivation());
    const shortcut = harness.shortcuts.get("alt+m");
    assert.ok(shortcut);
    const status = { value: "" };
    const press = async () => { await shortcut.handler(shortcutTarget(harness.notices, status)); };

    // Cycle execute → orchestrate: live only, file untouched.
    await press();
    assert.equal(status.value, "operating mode: Prefer orchestration");
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).operatingMode, "execute", "the switch itself never writes the file");

    // /review-settings seeded from the live config: the menu row shows the
    // switched live mode, and a plain Save with no manual edit persists it.
    const settings = harness.reviewSettings();
    assert.ok(settings);
    await settings("", { cwd: dir, ui: settingsUi(harness.notices, "Save changes", /Prefer orchestration/) });
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).operatingMode, "orchestrate");

    // A fresh activation starts from the saved mode.
    const fresh = createHarness();
    await activate(fresh.pi, testCheckpointActivation());
    assert.match(await systemPromptFor(fresh, dir), /# Orchestrator role/);
    const freshStatus = { value: "" };
    await fresh.shortcuts.get("alt+m")!.handler(shortcutTarget(fresh.notices, freshStatus));
    assert.equal(freshStatus.value, "operating mode: Plan/research", "the fresh activation advances from the saved orchestrate");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Cancel after a session-only switch leaves the saved bytes and fresh activations unchanged while the running activation keeps its live mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-cancel-"));
  const configPath = join(dir, "config.json");
  try {
    const original = JSON.stringify({ enabled: true, operatingMode: "execute" });
    await writeFile(configPath, original);
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const harness = createHarness();
    await activate(harness.pi, testCheckpointActivation());
    const shortcut = harness.shortcuts.get("alt+m");
    assert.ok(shortcut);

    // Two presses: execute → plan-research, live only.
    const status = { value: "" };
    await shortcut.handler(shortcutTarget(harness.notices, status));
    await shortcut.handler(shortcutTarget(harness.notices, status));
    assert.equal(status.value, "operating mode: Plan/research");

    // Cancel discards the transaction: the saved bytes never changed.
    const settings = harness.reviewSettings();
    assert.ok(settings);
    await settings("", { cwd: dir, ui: settingsUi(harness.notices, "Cancel") });
    assert.equal(await readFile(configPath, "utf8"), original, "Cancel must not persist the session-only switch");

    // The running activation keeps its live plan-research mode...
    assert.match(await systemPromptFor(harness, dir), /# Planning and research posture/);
    // ...and a fresh activation still starts from the saved execute mode.
    const fresh = createHarness();
    await activate(fresh.pi, testCheckpointActivation());
    assert.match(await systemPromptFor(fresh, dir), /# Execution posture/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/review-settings edits the mode cycle hotkey: current binding visible, cancel keeps it, invalid input is rejected, occupied keys are rejected by name, and changed keys note /reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-mode-cycle-settings-"));
  const configPath = join(dir, "config.json");
  try {
    await writeFile(configPath, JSON.stringify({ enabled: true, operatingMode: "orchestrate" }));
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const harness = createHarness();
    await activate(harness.pi, testCheckpointActivation());
    const settings = harness.reviewSettings();
    assert.ok(settings);

    let rootVisits = 0;
    const inputs: string[] = [];
    let enteredValue: string | undefined;
    const notices = harness.notices;
    const ui = {
      select: async (title: string, choices: string[]) => {
        if (title === "Review settings") {
          rootVisits += 1;
          if (rootVisits % 2 === 1) {
            const row = choices.find((choice) => choice.startsWith("Mode cycle hotkey"));
            assert.ok(row, "the settings menu exposes the current hotkey row");
            return row;
          }
          return "Save changes";
        }
        throw new Error(`Unexpected menu: ${title}`);
      },
      input: async (title: string, current: string) => {
        inputs.push(`${title}|${current}`);
        const value = enteredValue;
        enteredValue = undefined;
        return value;
      },
      notify: (message: string, type?: string) => { notices.push(`[${type ?? "info"}] ${message}`); },
      setStatus: () => {},
    };

    // Cancel keeps the current binding.
    enteredValue = undefined;
    await settings("", { cwd: dir, ui });
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).modeCycleShortcut, "alt+m");
    assert.ok(!notices.join("\n").includes("takes effect after /reload"));

    // Invalid input is rejected and re-prompted; a valid replacement is
    // persisted and notes the reload requirement.
    rootVisits = 0;
    enteredValue = "alt+";
    await settings("", { cwd: dir, ui: { ...ui, input: async (title: string, current: string) => {
      inputs.push(`${title}|${current}`);
      const value = enteredValue;
      enteredValue = undefined;
      return value === "alt+" ? value : "ctrl+shift+r";
    } } });
    assert.match(notices.join("\n"), /\[error\] modeCycleShortcut must be a key/);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).modeCycleShortcut, "ctrl+shift+r");
    assert.match(notices.join("\n"), /Mode cycle hotkey takes effect after \/reload\./);

    // An occupied host binding is rejected by name and the current binding
    // is kept; the user is re-prompted rather than allowed to steal the key.
    // A reordered but equivalent chord (shift+ctrl+r vs ctrl+shift+r) collides
    // the same way.
    setHostKeybindingLoader(() => ({ "app.commandPalette": "ctrl+shift+r" }));
    rootVisits = 0;
    enteredValue = "shift+ctrl+r";
    await settings("", { cwd: dir, ui });
    assert.match(notices.join("\n"), /\[error\] 'shift\+ctrl\+r' is also used by built-in Pi binding\(s\) \(app\.commandPalette\)/);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).modeCycleShortcut, "ctrl+shift+r");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
