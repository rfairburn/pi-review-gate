import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";

import { LOG_ENV, type LoggingSettings } from "../src/session-host/application-settings";
import { DEFAULT_HOST_SHORTCUTS, type HostShortcutBindings } from "../src/session-host/host-shortcuts";
import {
  HOST_LEGACY_SHORTCUTS_FILENAME,
  HOST_SETTINGS_FILENAME,
  MAX_HOST_SHORTCUTS_FILE_BYTES,
  hostShortcutsPath,
  readHostShortcutConfig,
  writeHostLoggingConfig,
  writeHostShortcutConfig,
} from "../src/session-host/host-shortcuts-store";
import { disposableFixtureBase } from "./helpers/scratch-fixture-base";

const roots: string[] = [];

function newAgentDir(): string {
  const root = mkdtempSync(join(disposableFixtureBase(), "session-host-application-settings-"));
  roots.push(root);
  return root;
}

function stateDir(agentDir: string): string {
  return join(agentDir, "session-host");
}

function settingsPath(agentDir: string): string {
  return join(stateDir(agentDir), HOST_SETTINGS_FILENAME);
}

function legacyPath(agentDir: string): string {
  return join(stateDir(agentDir), HOST_LEGACY_SHORTCUTS_FILENAME);
}

function writeStored(agentDir: string, path: string, value: unknown): string {
  mkdirSync(stateDir(agentDir), { recursive: true });
  const body = typeof value === "string" ? value : `${JSON.stringify(value)}\n`;
  writeFileSync(path, body, "utf8");
  return body;
}

function readStoredJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function assertNoTemporaryEntries(agentDir: string): void {
  assert.deepEqual(
    readdirSync(stateDir(agentDir)).filter((entry) => entry.includes(".tmp.")),
    [],
  );
}

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("canonical settings path replaces the legacy path; absent load selects defaults without creating files", () => {
  const agentDir = newAgentDir();
  assert.equal(HOST_SETTINGS_FILENAME, "settings.json");
  assert.equal(HOST_LEGACY_SHORTCUTS_FILENAME, "keybindings.json");
  assert.equal(hostShortcutsPath(agentDir), join(agentDir, "session-host", "settings.json"));

  const result = readHostShortcutConfig(agentDir);
  assert.deepEqual(result, { status: "absent", bindings: DEFAULT_HOST_SHORTCUTS });
  assert.equal(Object.hasOwn(result, "logging"), false);
  assert.equal(existsSync(settingsPath(agentDir)), false);
  assert.equal(existsSync(legacyPath(agentDir)), false);
  assert.deepEqual(readdirSync(stateDir(agentDir)), []);
});

test("combined load returns shortcuts and raw logging; absent logging is omitted and invalid logging never refuses shortcuts", () => {
  const validAgent = newAgentDir();
  writeStored(validAgent, settingsPath(validAgent), {
    version: 1,
    toggle: "f8",
    returnToMain: "f9",
    logging: { level: "debug", fileMiB: 2, files: 3 },
  });
  assert.deepEqual(readHostShortcutConfig(validAgent), {
    status: "loaded",
    bindings: { toggle: "f8", returnToMain: "f9" },
    logging: { level: "debug", fileMiB: 2, files: 3 },
  });

  const shortcutsOnlyAgent = newAgentDir();
  writeStored(shortcutsOnlyAgent, settingsPath(shortcutsOnlyAgent), {
    version: 1,
    toggle: "f10",
    returnToMain: "f11",
  });
  const shortcutsOnly = readHostShortcutConfig(shortcutsOnlyAgent);
  assert.deepEqual(shortcutsOnly, {
    status: "loaded",
    bindings: { toggle: "f10", returnToMain: "f11" },
  });
  assert.equal(Object.hasOwn(shortcutsOnly, "logging"), false);

  const invalidLoggingAgent = newAgentDir();
  const invalidLogging = { level: "verbose", fileMiB: 0, files: "many", extra: true };
  writeStored(invalidLoggingAgent, settingsPath(invalidLoggingAgent), {
    version: 1,
    toggle: "ctrl+shift+f",
    returnToMain: "f12",
    logging: invalidLogging,
  });
  assert.deepEqual(readHostShortcutConfig(invalidLoggingAgent), {
    status: "loaded",
    bindings: { toggle: "ctrl+shift+f", returnToMain: "f12" },
    logging: invalidLogging,
  });

  const nullLoggingAgent = newAgentDir();
  writeStored(nullLoggingAgent, settingsPath(nullLoggingAgent), {
    version: 1,
    toggle: "f6",
    returnToMain: "f7",
    logging: null,
  });
  assert.deepEqual(readHostShortcutConfig(nullLoggingAgent), {
    status: "loaded",
    bindings: { toggle: "f6", returnToMain: "f7" },
    logging: null,
  });
});

test("legacy keybindings load without migrating and canonical settings win when both files exist", () => {
  const legacyAgent = newAgentDir();
  const legacyBody = writeStored(legacyAgent, legacyPath(legacyAgent), {
    version: 1,
    toggle: "f6",
    returnToMain: "f7",
  });
  const legacyResult = readHostShortcutConfig(legacyAgent);
  assert.deepEqual(legacyResult, {
    status: "loaded",
    bindings: { toggle: "f6", returnToMain: "f7" },
  });
  assert.equal(Object.hasOwn(legacyResult, "logging"), false);
  assert.equal(existsSync(settingsPath(legacyAgent)), false);
  assert.equal(readFileSync(legacyPath(legacyAgent), "utf8"), legacyBody);

  const bothAgent = newAgentDir();
  writeStored(bothAgent, legacyPath(bothAgent), {
    version: 1,
    toggle: "f10",
    returnToMain: "f11",
  });
  writeStored(bothAgent, settingsPath(bothAgent), {
    version: 1,
    toggle: "f8",
    returnToMain: "f9",
    logging: { level: "info", fileMiB: 10, files: 5 },
  });
  assert.deepEqual(readHostShortcutConfig(bothAgent), {
    status: "loaded",
    bindings: { toggle: "f8", returnToMain: "f9" },
    logging: { level: "info", fileMiB: 10, files: 5 },
  });
});

test("first shortcut save migrates legacy keybindings, drops the old file, and writes no absent logging section", () => {
  const agentDir = newAgentDir();
  writeStored(agentDir, legacyPath(agentDir), {
    version: 1,
    toggle: "f9",
    returnToMain: "f10",
  });

  const saved = writeHostShortcutConfig(agentDir, { toggle: "f8", returnToMain: "f11" });
  assert.deepEqual(saved, { toggle: "f8", returnToMain: "f11" });
  assert.equal(existsSync(legacyPath(agentDir)), false);
  assert.equal(existsSync(settingsPath(agentDir)), true);
  const document = readStoredJson(settingsPath(agentDir));
  assert.deepEqual(document, { version: 1, toggle: "f8", returnToMain: "f11" });
  assert.equal(Object.hasOwn(document, "logging"), false);
  assert.deepEqual(readHostShortcutConfig(agentDir), { status: "loaded", bindings: saved });
  assertNoTemporaryEntries(agentDir);
  if (process.platform !== "win32") {
    assert.equal(lstatSync(settingsPath(agentDir)).mode & 0o777, 0o600);
  }

  const freshAgent = newAgentDir();
  writeHostShortcutConfig(freshAgent, { toggle: "f6", returnToMain: "f7" });
  assert.deepEqual(readStoredJson(settingsPath(freshAgent)), {
    version: 1,
    toggle: "f6",
    returnToMain: "f7",
  });
  assert.equal(existsSync(legacyPath(freshAgent)), false);
  if (process.platform !== "win32") {
    assert.equal(lstatSync(stateDir(freshAgent)).mode & 0o777, 0o700);
    assert.equal(lstatSync(settingsPath(freshAgent)).mode & 0o777, 0o600);
  }
});

test("first logging save migrates legacy keybindings and preserves those shortcuts; defaults are written when no shortcuts exist", () => {
  const legacyAgent = newAgentDir();
  writeStored(legacyAgent, legacyPath(legacyAgent), {
    version: 1,
    toggle: "ctrl+shift+f",
    returnToMain: "f12",
  });
  writeHostLoggingConfig(legacyAgent, { level: "warn", fileMiB: 4, files: 2 });
  assert.equal(existsSync(legacyPath(legacyAgent)), false);
  const legacyDocument = readStoredJson(settingsPath(legacyAgent));
  assert.deepEqual(legacyDocument, {
    version: 1,
    toggle: "ctrl+shift+f",
    returnToMain: "f12",
    logging: { level: "warn", fileMiB: 4, files: 2 },
  });
  assert.deepEqual(readHostShortcutConfig(legacyAgent), {
    status: "loaded",
    bindings: { toggle: "ctrl+shift+f", returnToMain: "f12" },
    logging: { level: "warn", fileMiB: 4, files: 2 },
  });
  assertNoTemporaryEntries(legacyAgent);

  const freshAgent = newAgentDir();
  writeHostLoggingConfig(freshAgent, { level: "off", fileMiB: 1, files: 1 });
  assert.deepEqual(readStoredJson(settingsPath(freshAgent)), {
    version: 1,
    toggle: DEFAULT_HOST_SHORTCUTS.toggle,
    returnToMain: DEFAULT_HOST_SHORTCUTS.returnToMain,
    logging: { level: "off", fileMiB: 1, files: 1 },
  });
  assert.equal(existsSync(legacyPath(freshAgent)), false);
  assert.deepEqual(readHostShortcutConfig(freshAgent), {
    status: "loaded",
    bindings: DEFAULT_HOST_SHORTCUTS,
    logging: { level: "off", fileMiB: 1, files: 1 },
  });

  const partialLegacyAgent = newAgentDir();
  writeStored(partialLegacyAgent, legacyPath(partialLegacyAgent), { version: 1 });
  writeHostLoggingConfig(partialLegacyAgent, { level: "debug", fileMiB: 2, files: 2 });
  assert.equal(existsSync(legacyPath(partialLegacyAgent)), false);
  assert.deepEqual(readStoredJson(settingsPath(partialLegacyAgent)), {
    version: 1,
    toggle: DEFAULT_HOST_SHORTCUTS.toggle,
    returnToMain: DEFAULT_HOST_SHORTCUTS.returnToMain,
    logging: { level: "debug", fileMiB: 2, files: 2 },
  });
});

test("shortcut and logging saves preserve the other persisted section across repeated updates", () => {
  const agentDir = newAgentDir();
  writeHostShortcutConfig(agentDir, { toggle: "f8", returnToMain: "f9" });
  assert.equal(Object.hasOwn(readStoredJson(settingsPath(agentDir)), "logging"), false);

  const loggingA: LoggingSettings = { level: "debug", fileMiB: 3, files: 2 };
  writeHostLoggingConfig(agentDir, loggingA);
  assert.deepEqual(readStoredJson(settingsPath(agentDir)), {
    version: 1,
    toggle: "f8",
    returnToMain: "f9",
    logging: loggingA,
  });

  writeHostShortcutConfig(agentDir, { toggle: "f10", returnToMain: "f11" });
  assert.deepEqual(readStoredJson(settingsPath(agentDir)), {
    version: 1,
    toggle: "f10",
    returnToMain: "f11",
    logging: loggingA,
  });

  const loggingB: LoggingSettings = { level: "error", fileMiB: 7, files: 4 };
  writeHostLoggingConfig(agentDir, loggingB);
  assert.deepEqual(readStoredJson(settingsPath(agentDir)), {
    version: 1,
    toggle: "f10",
    returnToMain: "f11",
    logging: loggingB,
  });
  assert.deepEqual(readHostShortcutConfig(agentDir), {
    status: "loaded",
    bindings: { toggle: "f10", returnToMain: "f11" },
    logging: loggingB,
  });
  assertNoTemporaryEntries(agentDir);
});

test("shortcut saves preserve raw invalid logging for editor correction and logging saves correct it while preserving shortcuts", () => {
  const agentDir = newAgentDir();
  const invalidLogging = { level: "loud", fileMiB: -2, files: 0, unknown: "kept" };
  writeStored(agentDir, settingsPath(agentDir), {
    version: 1,
    toggle: "f8",
    returnToMain: "f9",
    logging: invalidLogging,
  });

  writeHostShortcutConfig(agentDir, { toggle: "f10", returnToMain: "f11" });
  assert.deepEqual(readStoredJson(settingsPath(agentDir)), {
    version: 1,
    toggle: "f10",
    returnToMain: "f11",
    logging: invalidLogging,
  });
  assert.deepEqual(readHostShortcutConfig(agentDir), {
    status: "loaded",
    bindings: { toggle: "f10", returnToMain: "f11" },
    logging: invalidLogging,
  });

  writeHostLoggingConfig(agentDir, { level: "info", fileMiB: 10, files: 5 });
  assert.deepEqual(readStoredJson(settingsPath(agentDir)), {
    version: 1,
    toggle: "f10",
    returnToMain: "f11",
    logging: { level: "info", fileMiB: 10, files: 5 },
  });
  assert.deepEqual(readHostShortcutConfig(agentDir), {
    status: "loaded",
    bindings: { toggle: "f10", returnToMain: "f11" },
    logging: { level: "info", fileMiB: 10, files: 5 },
  });
});

test("invalid saved shortcut chords in new and legacy files use defaults with the fixed warning and leave files untouched", () => {
  const canonicalAgent = newAgentDir();
  const canonicalBody = writeStored(canonicalAgent, settingsPath(canonicalAgent), {
    version: 1,
    toggle: "f8",
    returnToMain: "f8",
    logging: { level: "debug", fileMiB: 2, files: 3 },
  });
  assert.deepEqual(readHostShortcutConfig(canonicalAgent), {
    status: "loaded",
    bindings: DEFAULT_HOST_SHORTCUTS,
    logging: { level: "debug", fileMiB: 2, files: 3 },
    shortcutWarning: "Invalid saved host shortcuts; using defaults. Correct and save.",
  });
  assert.equal(readFileSync(settingsPath(canonicalAgent), "utf8"), canonicalBody);

  const legacyAgent = newAgentDir();
  const legacyBody = writeStored(legacyAgent, legacyPath(legacyAgent), {
    version: 1,
    toggle: "bogus",
    returnToMain: "f9",
  });
  const legacyResult = readHostShortcutConfig(legacyAgent);
  assert.deepEqual(legacyResult, {
    status: "loaded",
    bindings: DEFAULT_HOST_SHORTCUTS,
    shortcutWarning: "Invalid saved host shortcuts; using defaults. Correct and save.",
  });
  assert.equal(Object.hasOwn(legacyResult, "logging"), false);
  assert.equal(readFileSync(legacyPath(legacyAgent), "utf8"), legacyBody);
  assert.equal(existsSync(settingsPath(legacyAgent)), false);
});

test("logging saves preserve raw invalid shortcuts in canonical and migrated legacy files; shortcut saves can correct them", () => {
  const canonicalAgent = newAgentDir();
  writeStored(canonicalAgent, settingsPath(canonicalAgent), {
    version: 1,
    toggle: "bogus",
    returnToMain: "f9",
    logging: { level: "debug", fileMiB: 1, files: 1 },
  });
  writeHostLoggingConfig(canonicalAgent, { level: "warn", fileMiB: 2, files: 2 });
  assert.deepEqual(readStoredJson(settingsPath(canonicalAgent)), {
    version: 1,
    toggle: "bogus",
    returnToMain: "f9",
    logging: { level: "warn", fileMiB: 2, files: 2 },
  });
  assert.deepEqual(readHostShortcutConfig(canonicalAgent), {
    status: "loaded",
    bindings: DEFAULT_HOST_SHORTCUTS,
    logging: { level: "warn", fileMiB: 2, files: 2 },
    shortcutWarning: "Invalid saved host shortcuts; using defaults. Correct and save.",
  });

  writeHostShortcutConfig(canonicalAgent, { toggle: "ctrl+shift+f", returnToMain: "f12" });
  assert.deepEqual(readStoredJson(settingsPath(canonicalAgent)), {
    version: 1,
    toggle: "ctrl+shift+f",
    returnToMain: "f12",
    logging: { level: "warn", fileMiB: 2, files: 2 },
  });
  assert.deepEqual(readHostShortcutConfig(canonicalAgent), {
    status: "loaded",
    bindings: { toggle: "ctrl+shift+f", returnToMain: "f12" },
    logging: { level: "warn", fileMiB: 2, files: 2 },
  });

  const legacyAgent = newAgentDir();
  writeStored(legacyAgent, legacyPath(legacyAgent), {
    version: 1,
    toggle: "f8",
    returnToMain: "f8",
  });
  writeHostLoggingConfig(legacyAgent, { level: "off", fileMiB: 1, files: 1 });
  assert.equal(existsSync(legacyPath(legacyAgent)), false);
  assert.deepEqual(readStoredJson(settingsPath(legacyAgent)), {
    version: 1,
    toggle: "f8",
    returnToMain: "f8",
    logging: { level: "off", fileMiB: 1, files: 1 },
  });
  assert.deepEqual(readHostShortcutConfig(legacyAgent), {
    status: "loaded",
    bindings: DEFAULT_HOST_SHORTCUTS,
    logging: { level: "off", fileMiB: 1, files: 1 },
    shortcutWarning: "Invalid saved host shortcuts; using defaults. Correct and save.",
  });
});

test("environment logging overrides are never persisted by shortcut or logging saves", () => {
  const names = [LOG_ENV.level, LOG_ENV.fileMiB, LOG_ENV.files] as const;
  const previous = names.map((name) => process.env[name]);
  process.env[LOG_ENV.level] = "debug";
  process.env[LOG_ENV.fileMiB] = "7";
  process.env[LOG_ENV.files] = "9";
  try {
    const agentDir = newAgentDir();
    writeHostLoggingConfig(agentDir, { level: "error", fileMiB: 2, files: 3 });
    writeHostShortcutConfig(agentDir, { toggle: "f8", returnToMain: "f9" });
    const document = readStoredJson(settingsPath(agentDir));
    assert.deepEqual(document, {
      version: 1,
      toggle: "f8",
      returnToMain: "f9",
      logging: { level: "error", fileMiB: 2, files: 3 },
    });
    const text = readFileSync(settingsPath(agentDir), "utf8");
    assert.equal(text.includes(LOG_ENV.level), false);
    assert.equal(text.includes(LOG_ENV.fileMiB), false);
    assert.equal(text.includes(LOG_ENV.files), false);
    assert.deepEqual(readHostShortcutConfig(agentDir), {
      status: "loaded",
      bindings: { toggle: "f8", returnToMain: "f9" },
      logging: { level: "error", fileMiB: 2, files: 3 },
    });
  } finally {
    names.forEach((name, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  }
});

test("both files present: canonical data wins and either save retires validated legacy settings", () => {
  const agentDir = newAgentDir();
  const legacyBody = writeStored(agentDir, legacyPath(agentDir), {
    version: 1,
    toggle: "f10",
    returnToMain: "f11",
  });
  writeStored(agentDir, settingsPath(agentDir), {
    version: 1,
    toggle: "f8",
    returnToMain: "f9",
    logging: { level: "info", fileMiB: 10, files: 5 },
  });

  assert.equal(readHostShortcutConfig(agentDir).status, "loaded");
  assert.equal(readFileSync(legacyPath(agentDir), "utf8"), legacyBody);
  writeHostLoggingConfig(agentDir, { level: "debug", fileMiB: 2, files: 2 });
  assert.deepEqual(readStoredJson(settingsPath(agentDir)), {
    version: 1,
    toggle: "f8",
    returnToMain: "f9",
    logging: { level: "debug", fileMiB: 2, files: 2 },
  });
  assert.equal(existsSync(legacyPath(agentDir)), false);
  writeStored(agentDir, legacyPath(agentDir), legacyBody);
  writeHostShortcutConfig(agentDir, { toggle: "f6", returnToMain: "f7" });
  assert.deepEqual(readStoredJson(settingsPath(agentDir)), {
    version: 1,
    toggle: "f6",
    returnToMain: "f7",
    logging: { level: "debug", fileMiB: 2, files: 2 },
  });
  assert.equal(existsSync(legacyPath(agentDir)), false);
  assertNoTemporaryEntries(agentDir);
});

test("a canonical save never retires an invalid shadowed legacy file", () => {
  const agentDir = newAgentDir();
  writeStored(agentDir, settingsPath(agentDir), { version: 1, toggle: "f8", returnToMain: "f9" });
  for (const raw of ["{broken", { version: 1, toggle: "f8", returnToMain: "f8" }, { version: 1, unrelated: true }]) {
    const body = writeStored(agentDir, legacyPath(agentDir), raw);
    writeHostLoggingConfig(agentDir, { level: "debug", fileMiB: 2, files: 2 });
    assert.equal(readFileSync(legacyPath(agentDir), "utf8"), body);
  }
});

test("malformed or schema-invalid canonical settings are refused and preserved even when a valid legacy file exists", () => {
  const malformedAgent = newAgentDir();
  const legacyBody = writeStored(malformedAgent, legacyPath(malformedAgent), {
    version: 1,
    toggle: "f8",
    returnToMain: "f9",
  });
  const malformedBody = writeStored(malformedAgent, settingsPath(malformedAgent), "{not json");
  const malformedRead = readHostShortcutConfig(malformedAgent);
  assert.equal(malformedRead.status, "unavailable");
  if (malformedRead.status === "unavailable") {
    assert.match(malformedRead.message, /malformed JSON/);
    assert.match(malformedRead.message, /left untouched/);
  }
  assert.equal(readFileSync(settingsPath(malformedAgent), "utf8"), malformedBody);
  assert.equal(readFileSync(legacyPath(malformedAgent), "utf8"), legacyBody);
  assert.throws(() => writeHostShortcutConfig(malformedAgent, { toggle: "f10", returnToMain: "f11" }),
    /malformed JSON.*not replaced/);
  assert.throws(() => writeHostLoggingConfig(malformedAgent, { level: "info", fileMiB: 10, files: 5 }),
    /malformed JSON.*not replaced/);
  assert.equal(readFileSync(settingsPath(malformedAgent), "utf8"), malformedBody);
  assert.equal(readFileSync(legacyPath(malformedAgent), "utf8"), legacyBody);
  assertNoTemporaryEntries(malformedAgent);

  const schemaAgent = newAgentDir();
  const schemaBody = writeStored(schemaAgent, settingsPath(schemaAgent), {
    version: 2,
    toggle: "f8",
    returnToMain: "f9",
  });
  const schemaRead = readHostShortcutConfig(schemaAgent);
  assert.equal(schemaRead.status, "unavailable");
  if (schemaRead.status === "unavailable") {
    assert.match(schemaRead.message, /version 1/);
    assert.match(schemaRead.message, /left untouched/);
  }
  assert.throws(() => writeHostShortcutConfig(schemaAgent, { toggle: "f10", returnToMain: "f11" }),
    /version 1.*not replaced/);
  assert.throws(() => writeHostLoggingConfig(schemaAgent, { level: "info", fileMiB: 10, files: 5 }),
    /version 1.*not replaced/);
  assert.equal(readFileSync(settingsPath(schemaAgent), "utf8"), schemaBody);

  const unknownPropertyAgent = newAgentDir();
  const unknownBody = writeStored(unknownPropertyAgent, settingsPath(unknownPropertyAgent), {
    version: 1,
    toggle: "f8",
    returnToMain: "f9",
    unexpected: true,
  });
  const unknownRead = readHostShortcutConfig(unknownPropertyAgent);
  assert.equal(unknownRead.status, "unavailable");
  if (unknownRead.status === "unavailable") {
    assert.match(unknownRead.message, /unknown property/);
  }
  assert.throws(() => writeHostLoggingConfig(unknownPropertyAgent, { level: "info", fileMiB: 10, files: 5 }),
    /unknown property.*not replaced/);
  assert.equal(readFileSync(settingsPath(unknownPropertyAgent), "utf8"), unknownBody);
});

test("malformed, schema-invalid, or oversized legacy keybindings are refused and preserved without creating settings", () => {
  const malformedAgent = newAgentDir();
  const malformedBody = writeStored(malformedAgent, legacyPath(malformedAgent), "{broken");
  const malformedRead = readHostShortcutConfig(malformedAgent);
  assert.equal(malformedRead.status, "unavailable");
  if (malformedRead.status === "unavailable") assert.match(malformedRead.message, /malformed JSON/);
  assert.throws(() => writeHostShortcutConfig(malformedAgent, { toggle: "f8", returnToMain: "f9" }),
    /malformed JSON.*not replaced/);
  assert.throws(() => writeHostLoggingConfig(malformedAgent, { level: "info", fileMiB: 10, files: 5 }),
    /malformed JSON.*not replaced/);
  assert.equal(existsSync(settingsPath(malformedAgent)), false);
  assert.equal(readFileSync(legacyPath(malformedAgent), "utf8"), malformedBody);

  const schemaAgent = newAgentDir();
  const schemaBody = writeStored(schemaAgent, legacyPath(schemaAgent), {
    version: 2,
    toggle: "f8",
    returnToMain: "f9",
  });
  const schemaRead = readHostShortcutConfig(schemaAgent);
  assert.equal(schemaRead.status, "unavailable");
  if (schemaRead.status === "unavailable") assert.match(schemaRead.message, /version 1/);
  assert.throws(() => writeHostLoggingConfig(schemaAgent, { level: "info", fileMiB: 10, files: 5 }),
    /version 1.*not replaced/);
  assert.equal(existsSync(settingsPath(schemaAgent)), false);
  assert.equal(readFileSync(legacyPath(schemaAgent), "utf8"), schemaBody);

  const oversizedAgent = newAgentDir();
  const oversized = " ".repeat(MAX_HOST_SHORTCUTS_FILE_BYTES + 1);
  writeStored(oversizedAgent, legacyPath(oversizedAgent), oversized);
  const oversizedRead = readHostShortcutConfig(oversizedAgent);
  assert.equal(oversizedRead.status, "unavailable");
  if (oversizedRead.status === "unavailable") {
    assert.match(oversizedRead.message, /exceed 4096 bytes/);
  }
  assert.throws(() => writeHostShortcutConfig(oversizedAgent, { toggle: "f8", returnToMain: "f9" }),
    /exceed 4096 bytes.*not replaced/);
  assert.equal(existsSync(settingsPath(oversizedAgent)), false);
  assert.equal(readFileSync(legacyPath(oversizedAgent), "utf8"), oversized);
});

test("oversized canonical settings and non-regular paths are refused and preserved", () => {
  const oversizedAgent = newAgentDir();
  const oversized = " ".repeat(MAX_HOST_SHORTCUTS_FILE_BYTES + 1);
  writeStored(oversizedAgent, settingsPath(oversizedAgent), oversized);
  const oversizedRead = readHostShortcutConfig(oversizedAgent);
  assert.equal(oversizedRead.status, "unavailable");
  if (oversizedRead.status === "unavailable") assert.match(oversizedRead.message, /exceed 4096 bytes/);
  assert.throws(() => writeHostLoggingConfig(oversizedAgent, { level: "info", fileMiB: 10, files: 5 }),
    /exceed 4096 bytes.*not replaced/);
  assert.equal(readFileSync(settingsPath(oversizedAgent), "utf8"), oversized);

  const directorySettingsAgent = newAgentDir();
  mkdirSync(settingsPath(directorySettingsAgent), { recursive: true });
  const legacyBody = writeStored(directorySettingsAgent, legacyPath(directorySettingsAgent), {
    version: 1,
    toggle: "f8",
    returnToMain: "f9",
  });
  const directorySettingsRead = readHostShortcutConfig(directorySettingsAgent);
  assert.equal(directorySettingsRead.status, "unavailable");
  if (directorySettingsRead.status === "unavailable") {
    assert.match(directorySettingsRead.message, /not a regular file/);
  }
  assert.throws(() => writeHostShortcutConfig(directorySettingsAgent, { toggle: "f10", returnToMain: "f11" }),
    /not a regular file/);
  assert.equal(lstatSync(settingsPath(directorySettingsAgent)).isDirectory(), true);
  assert.equal(readFileSync(legacyPath(directorySettingsAgent), "utf8"), legacyBody);

  const directoryLegacyAgent = newAgentDir();
  mkdirSync(legacyPath(directoryLegacyAgent), { recursive: true });
  const directoryLegacyRead = readHostShortcutConfig(directoryLegacyAgent);
  assert.equal(directoryLegacyRead.status, "unavailable");
  if (directoryLegacyRead.status === "unavailable") {
    assert.match(directoryLegacyRead.message, /not a regular file/);
  }
  assert.throws(() => writeHostLoggingConfig(directoryLegacyAgent, { level: "info", fileMiB: 10, files: 5 }),
    /not a regular file/);
  assert.equal(lstatSync(legacyPath(directoryLegacyAgent)).isDirectory(), true);
  assert.equal(existsSync(settingsPath(directoryLegacyAgent)), false);
});

test("saves refuse to publish a document larger than the reader limit without replacing or migrating files", () => {
  const longToggle = "a".repeat(MAX_HOST_SHORTCUTS_FILE_BYTES - 60);
  const canonicalAgent = newAgentDir();
  const canonicalBody = writeStored(canonicalAgent, settingsPath(canonicalAgent), {
    version: 1,
    toggle: longToggle,
    returnToMain: "f9",
  });
  assert.ok(Buffer.byteLength(canonicalBody, "utf8") <= MAX_HOST_SHORTCUTS_FILE_BYTES);
  const readBefore = readHostShortcutConfig(canonicalAgent);
  assert.equal(readBefore.status, "loaded");
  if (readBefore.status === "loaded") {
    assert.deepEqual(readBefore.bindings, DEFAULT_HOST_SHORTCUTS);
    assert.equal(readBefore.shortcutWarning, "Invalid saved host shortcuts; using defaults. Correct and save.");
  }
  assert.throws(
    () => writeHostLoggingConfig(canonicalAgent, { level: "info", fileMiB: 10, files: 5 }),
    /would exceed 4096 bytes; no settings were replaced/,
  );
  assert.equal(readFileSync(settingsPath(canonicalAgent), "utf8"), canonicalBody);
  assertNoTemporaryEntries(canonicalAgent);

  const legacyAgent = newAgentDir();
  const legacyBody = writeStored(legacyAgent, legacyPath(legacyAgent), {
    version: 1,
    toggle: longToggle,
    returnToMain: "f9",
  });
  assert.throws(
    () => writeHostLoggingConfig(legacyAgent, { level: "info", fileMiB: 10, files: 5 }),
    /would exceed 4096 bytes; no settings were replaced/,
  );
  assert.equal(readFileSync(legacyPath(legacyAgent), "utf8"), legacyBody);
  assert.equal(existsSync(settingsPath(legacyAgent)), false);
});

test("invalid write inputs are rejected without changing the persisted settings", () => {
  const agentDir = newAgentDir();
  writeHostShortcutConfig(agentDir, { toggle: "f8", returnToMain: "f9" });
  const before = readFileSync(settingsPath(agentDir), "utf8");

  for (const invalid of [
    { level: "verbose", fileMiB: 10, files: 5 },
    { level: "info", fileMiB: 0, files: 5 },
    { level: "info", fileMiB: 10, files: 0 },
    { level: "info", fileMiB: 10, files: 5, extra: true },
    null,
  ]) {
    assert.throws(
      () => writeHostLoggingConfig(agentDir, invalid as unknown as LoggingSettings),
      /logging/,
    );
  }
  assert.throws(
    () => writeHostShortcutConfig(agentDir, { toggle: "f8", returnToMain: "f8" }),
    /different shortcut chords/,
  );
  assert.throws(
    () => writeHostShortcutConfig(agentDir, { toggle: "f8", returnToMain: "f9" }, "f9"),
    /different shortcut chords/,
  );
  assert.equal(readFileSync(settingsPath(agentDir), "utf8"), before);
  assert.equal(existsSync(legacyPath(agentDir)), false);
  assertNoTemporaryEntries(agentDir);

  const noSettingsAgent = newAgentDir();
  const bindings: HostShortcutBindings = { toggle: "f8", returnToMain: "f9" };
  assert.throws(
    () => writeHostLoggingConfig(noSettingsAgent, { level: "info", fileMiB: 10, files: 5, extra: true } as unknown as LoggingSettings),
    /unknown property/,
  );
  assert.equal(existsSync(settingsPath(noSettingsAgent)), false);
  assert.deepEqual(bindings, { toggle: "f8", returnToMain: "f9" });
});
