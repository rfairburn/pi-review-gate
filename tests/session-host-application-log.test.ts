import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { channel } from "node:diagnostics_channel";
import { applicationId, logApplicationEvent, observeApplicationEvents, receiveApplicationEvent } from "../src/session-host/application-events";
import { HostApplicationLog } from "../src/session-host/application-log";
import { DEFAULT_LOGGING, LOG_ENV, loggingOverrides, readLoggingSettings } from "../src/session-host/application-settings";
import { closeWithSignal, createHarness, ENTER, FakePeerCoordinator, makeMainTestDirectory, nextTurn, ready } from "./helpers/session-host-main-harness";

function lines(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

test("the host log projects metadata only, correlates child and owner, filters levels live and marks slow work", async t => {
  const dir = makeMainTestDirectory("application-log");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const warnings: string[] = [];
  const log = new HostApplicationLog(dir, () => warnings.push("failed"));
  const file = join(dir, "session-host", "application.jsonl");
  const secret = "PROMPT-AND-CREDENTIAL-CANARY";
  try {
    log.configure({ ...DEFAULT_LOGGING, level: "off" });
    logApplicationEvent({ event: "host.start" });
    assert.equal(existsSync(file), false);
    log.configure(DEFAULT_LOGGING);
    logApplicationEvent({ event: "session.create", sessionId: secret, correlationId: secret });
    logApplicationEvent({ event: "session.start", level: "debug" });
    const child = { event: "prompt.accept", level: "info", sessionId: applicationId("wrong"),
      correlationId: applicationId(secret), observedAt: Date.now(), reason: secret, prompt: secret, token: secret, content: secret };
    receiveApplicationEvent(child, secret);
    receiveApplicationEvent({ ...child, event: "roster.save" }, secret);
    channel("pi-review-gate.session-host.application.v1").publish({ ...child, event: secret });
    log.configure({ ...DEFAULT_LOGGING, level: "warn" });
    logApplicationEvent({ event: "session.exit", durationMs: 60000 });
    logApplicationEvent({ event: "subtask.state", durationMs: 60000 });
    logApplicationEvent({ event: "callback.recovery", previous: "paused", outcome: "recovered", durationMs: 60000 });
    logApplicationEvent({ event: "network.route", outcome: "disconnected", durationMs: 60000 });
    logApplicationEvent({ event: "network.relay", level: "debug", outcome: "disconnected", durationMs: 60000 });
    logApplicationEvent({ event: "review.compare", durationMs: 999 });
    logApplicationEvent({ event: "review.compare", durationMs: 1000 });
    log.configure({ ...DEFAULT_LOGGING, level: "debug" });
    logApplicationEvent({ event: "session.attach", level: "debug" });
    logApplicationEvent({ event: "callback.recovery", previous: "paused", outcome: "recovered", durationMs: 1000 });
  } finally { await log.close(); }
  assert.deepEqual(warnings, []);
  const rows = lines(file);
  assert.ok(!JSON.stringify(rows).includes(secret));
  const events = rows.filter(r => r.observedAt !== undefined);
  assert.deepEqual(events.map(r => r.event), ["session.create", "prompt.accept", "review.compare", "session.attach", "callback.recovery"]);
  assert.equal(events[4].level, "info");
  assert.equal(events[4].durationMs, 1000);
  assert.equal(events[4].slow, undefined);
  assert.equal(events[0].sessionId, applicationId(secret));
  assert.equal(events[1].sessionId, events[0].sessionId);
  assert.equal(events[1].correlationId, events[0].correlationId);
  assert.equal(events[2].level, "warn");
  assert.equal(events[2].slow, true);
  assert.ok(events.every(r => typeof r.time === "string" && r.run === events[0].run));
});

test("live retention handoff keeps accepted events and closes the event-loop sampler", async t => {
  const dir = makeMainTestDirectory("application-switch");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const warnings: string[] = [];
  const log = new HostApplicationLog(dir, () => warnings.push("failed"));
  t.mock.timers.enable({ apis: ["setInterval"] });
  const clock = t.mock.method(performance, "now", () => 0);
  try {
    log.configure(DEFAULT_LOGGING);
    logApplicationEvent({ event: "session.create" });
    log.configure({ ...DEFAULT_LOGGING, files: 1 });
    clock.mock.mockImplementation(() => 1250);
    t.mock.timers.tick(1000);
    logApplicationEvent({ event: "session.start" });
    log.configure({ ...DEFAULT_LOGGING, files: 1, level: "off" });
    logApplicationEvent({ event: "session.exit" });
  } finally { assert.deepEqual(await log.close(), { settled: true, flushed: true }); }
  const calls = clock.mock.callCount();
  t.mock.timers.tick(1000);
  assert.equal(clock.mock.callCount(), calls);
  assert.deepEqual(warnings, []);
  const rows = lines(join(dir, "session-host", "application.jsonl")).filter(r => r.observedAt !== undefined);
  assert.deepEqual(rows.map(r => r.event), ["session.create", "event-loop.delay", "session.start"]);
  assert.equal(rows[1].durationMs, 250);
});

test("a failed application flush warns but can settle directory ownership", async t => {
  const dir = makeMainTestDirectory("application-flush");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "session-host");
  mkdirSync(state, { mode: 0o700 });
  const file = join(state, "application.jsonl");
  writeFileSync(file, "not an owned application log", { mode: 0o600 });
  let warnings = 0;
  const log = new HostApplicationLog(dir, () => { warnings++; });
  log.configure(DEFAULT_LOGGING);
  logApplicationEvent({ event: "host.start" });
  assert.deepEqual(await log.close(), { settled: true, flushed: false });
  assert.equal(warnings, 1);
  assert.equal(readFileSync(file, "utf8"), "not an owned application log");
});

test("environment overrides win per field and a set but invalid override refuses startup without printing the value", async () => {
  const overrides = loggingOverrides({ [LOG_ENV.files]: "1", [LOG_ENV.level]: "warn" });
  assert.deepEqual(overrides, { files: 1, level: "warn" });
  const saved = readLoggingSettings({ files: 8, fileMiB: 2, level: "info" }, overrides);
  assert.deepEqual(saved.draft, { files: 8, fileMiB: 2, level: "info" });
  assert.deepEqual({ ...saved.draft, ...overrides }, { files: 1, fileMiB: 2, level: "warn" });
  for (const [name, value] of [[LOG_ENV.files, ""], [LOG_ENV.level, "PRIVATE"], [LOG_ENV.fileMiB, "1.1"], [LOG_ENV.files, "0"]]) {
    const harness = createHarness({ env: { [name]: value } });
    assert.equal(await harness.result, 1);
    assert.deepEqual(harness.events, []);
    assert.ok(harness.reports.some(message => message.includes(name) && message.includes("must be")));
    assert.ok(!harness.reports.join(" ").includes("PRIVATE"));
  }
});

test("invalid saved logging opens correction before writing and a successful save enables the owned log immediately", async t => {
  const dir = makeMainTestDirectory("application-correction");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "session-host");
  mkdirSync(state, { mode: 0o700 });
  const path = join(state, "settings.json");
  writeFileSync(path, JSON.stringify({ version: 1, toggle: "f8", returnToMain: "f9", logging: { files: 0, fileMiB: 3 } }), { mode: 0o600 });
  const file = join(state, "application.jsonl");
  const harness = createHarness({ env: { [LOG_ENV.level]: "warn" } }, {
    createSessionSetup: () => ({ nativeSetup: true, nativeAgentDir: dir,
      profileRegistry: { prepare: () => { throw new Error("unexpected session"); } } }),
    createPeerCoordinator: () => new FakePeerCoordinator(),
  });
  await ready(harness);
  try {
    assert.equal(harness.sidebar?.focus, "form");
    assert.match(harness.sidebar!.renderForm(120, 30).lines.join(" "), /Logging disabled/);
    assert.equal(existsSync(file), false);
    // Level opens a submenu; navigate to the explicit Save row instead.
    for (let i = 0; i < 3; i++) {
      harness.terminal.emitInput("\x1b[B");
      await nextTurn();
    }
    assert.match(harness.sidebar!.renderForm(120, 30).lines.join(" "), /> Save/);
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    const saved = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(saved.logging, { ...DEFAULT_LOGGING, fileMiB: 3 });
    assert.equal(saved.toggle, "f8");
    logApplicationEvent({ event: "session.create" });
    logApplicationEvent({ event: "session.exit", level: "error" });
  } finally { assert.equal(await closeWithSignal(harness), 0); }
  const records = lines(file);
  assert.ok(records.some(r => r.event === "session.exit"));
  assert.ok(!records.some(r => r.event === "session.create"));
});

test("leaving invalid logging unsaved still exposes the pending shortcut correction", async () => {
  const harness = createHarness();
  const state = join(harness.agentDir, "session-host");
  mkdirSync(state, { mode: 0o700 });
  const path = join(state, "settings.json");
  const raw = JSON.stringify({ version: 1, logging: { files: 0 }, toggle: "f8", returnToMain: "f8" });
  writeFileSync(path, raw, { mode: 0o600 });
  await ready(harness);
  try {
    assert.match(harness.sidebar!.renderForm(120, 30).lines.join(" "), /Logging disabled/);
    harness.terminal.emitInput("\x1b");
    await nextTurn();
    assert.match(harness.sidebar!.renderForm(120, 30).lines.join(" "), /using defaults/);
    assert.equal(readFileSync(path, "utf8"), raw);
  } finally { assert.equal(await closeWithSignal(harness), 0); }
});

test("a remapped Cancel chord shows and works the same on Logging's Level and both numeric fields", async () => {
  const harness = createHarness();
  writeFileSync(join(harness.agentDir, "keybindings.json"), JSON.stringify({ "app.interrupt": "ctrl+x" }));
  await ready(harness);
  try {
    const form = (): string => harness.sidebar!.renderForm(120, 30).lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    const press = async (key: string): Promise<void> => {
      harness.terminal.emitInput(key);
      await nextTurn();
    };
    for (const [tabs, row, submit] of [[0, "Level", "open"], [1, "MiB per file", "save"], [2, "Files", "save"]] as const) {
      harness.sidebar!.openLoggingSettings();
      await nextTurn();
      for (let i = 0; i < tabs; i++) await press("\t");
      assert.match(form(), new RegExp(`> ${row}:`), row);
      assert.match(form(), new RegExp(`enter ${submit}`), row);
      assert.match(form(), /ctrl\+x cancel/, row);
      assert.doesNotMatch(form(), /esc cancel/, row);
      await press("\x1b");
      assert.match(form(), new RegExp(`> ${row}:`), `${row}: Escape no longer cancels`);
      await press("\x18");
      assert.doesNotMatch(form(), /MiB per file/, `${row}: Ctrl+X cancels`);
    }
  } finally { assert.equal(await closeWithSignal(harness), 0); }
});

test("host stop records shutdown initiation, not a claim of successful flush or release", async () => {
  const dir = makeMainTestDirectory("application-stop");
  try {
    const harness = createHarness({}, {
      createSessionSetup: () => ({ nativeSetup: true, nativeAgentDir: dir,
        profileRegistry: { prepare: () => { throw new Error("unexpected session"); } } }),
      createPeerCoordinator: () => new FakePeerCoordinator(),
    });
    await ready(harness);
    let handled = false;
    const detach = observeApplicationEvents(event => {
      if (event.event === "host.stop") handled = harness.signals.emit("SIGTERM");
    });
    try { assert.equal(await closeWithSignal(harness), 0); } finally { detach(); }
    assert.ok(handled, "a repeated signal remains handled through the final flush");
    assert.equal(harness.signals.listenerCount("SIGTERM"), 0);
    const stops = lines(join(dir, "session-host", "application.jsonl")).filter(row => row.event === "host.stop");
    assert.deepEqual(stops.map(row => row.outcome), ["started"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("invalid saved shortcut chords start with a warning and a correctable default pair", async () => {
  const harness = createHarness();
  const state = join(harness.agentDir, "session-host");
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, "settings.json"), JSON.stringify({ version: 1, toggle: "f8", returnToMain: "f8" }));
  await ready(harness);
  try {
    assert.equal(harness.sidebar?.focus, "form");
    assert.match(harness.sidebar!.renderForm(120, 30).lines.join(" "), /using defaults/);
    harness.terminal.emitInput(ENTER);
    await nextTurn();
    const saved = JSON.parse(readFileSync(join(state, "settings.json"), "utf8"));
    assert.equal(saved.toggle, "alt+left");
    assert.equal(saved.returnToMain, "alt+right");
  } finally { assert.equal(await closeWithSignal(harness), 0); }
});
