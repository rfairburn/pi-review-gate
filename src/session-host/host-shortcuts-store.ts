import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";

import { validateLogging, type LoggingSettings } from "./application-settings";
import {
  assertHostShortcutsDistinct,
  DEFAULT_HOST_SHORTCUTS,
  normalizeHostShortcutBindings,
  normalizeHostShortcutKey,
  parseHostShortcutConfig,
  type HostShortcutBindings,
} from "./host-shortcuts";
import { ensureHostStateDir, sessionHostStateDir } from "./roster-store";

/** Canonical combined host settings file. */
export const HOST_SETTINGS_FILENAME = "settings.json";
/** Legacy shortcut-only file migrated to the combined file on the first save. */
export const HOST_LEGACY_SHORTCUTS_FILENAME = "keybindings.json";
export const MAX_HOST_SHORTCUTS_FILE_BYTES = 4096;
export const INVALID_HOST_SHORTCUTS_WARNING = "Invalid saved host shortcuts; using defaults. Correct and save.";

export function hostShortcutsPath(agentDir: string): string {
  return join(sessionHostStateDir(agentDir), HOST_SETTINGS_FILENAME);
}

export type HostShortcutConfigReadResult =
  | { readonly status: "absent"; readonly bindings: HostShortcutBindings; readonly logging?: unknown; readonly shortcutWarning?: string }
  | { readonly status: "loaded"; readonly bindings: HostShortcutBindings; readonly logging?: unknown; readonly shortcutWarning?: string }
  | { readonly status: "unavailable"; readonly message: string };

type OpenResult =
  | { readonly fd: number; readonly stats: BigIntStats }
  | { readonly reason: "absent" | "unsafe" | "oversized" | "unreadable" };

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface FileSnapshot {
  readonly bytes: Buffer;
  readonly identity: FileIdentity;
}

type FileReadResult =
  | { readonly status: "absent" }
  | { readonly status: "loaded"; readonly snapshot: FileSnapshot }
  | { readonly status: "unsafe" | "oversized" | "unreadable" | "changed" };

function openExistingRegularFile(path: string): OpenResult {
  let before: BigIntStats;
  try {
    before = lstatSync(path, { bigint: true });
  } catch (error) {
    return { reason: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" : "unreadable" };
  }
  if (before.isSymbolicLink() || !before.isFile()) return { reason: "unsafe" };
  if (before.size > BigInt(MAX_HOST_SHORTCUTS_FILE_BYTES)) return { reason: "oversized" };
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY
      | (fsConstants.O_NONBLOCK ?? 0)
      | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return { reason: "unreadable" };
  }
  let opened: BigIntStats;
  try {
    opened = fstatSync(fd, { bigint: true });
  } catch {
    try { closeSync(fd); } catch { /* preserve the refusal */ }
    return { reason: "unreadable" };
  }
  if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
    try { closeSync(fd); } catch { /* preserve the refusal */ }
    return { reason: "unsafe" };
  }
  if (opened.size > BigInt(MAX_HOST_SHORTCUTS_FILE_BYTES)) {
    try { closeSync(fd); } catch { /* preserve the refusal */ }
    return { reason: "oversized" };
  }
  return { fd, stats: opened };
}

function readAll(fd: number, size: number): Buffer | undefined {
  const result = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    let count: number;
    try {
      count = readSync(fd, result, offset, size - offset, offset);
    } catch {
      return undefined;
    }
    if (count <= 0) break;
    offset += count;
  }
  return offset === size ? result : undefined;
}

function readExistingFileSnapshot(path: string): FileReadResult {
  const opened = openExistingRegularFile(path);
  if (!("fd" in opened)) return { status: opened.reason };
  try {
    const bytes = readAll(opened.fd, Number(opened.stats.size));
    if (bytes === undefined) return { status: "changed" };
    return {
      status: "loaded",
      snapshot: {
        bytes,
        identity: { dev: opened.stats.dev, ino: opened.stats.ino },
      },
    };
  } finally {
    try { closeSync(opened.fd); } catch { /* close failure does not change the bounded result */ }
  }
}

function unavailable(message: string): HostShortcutConfigReadResult {
  return { status: "unavailable", message: `Session host refused: ${message} The file was left untouched; fix or move it before restarting.` };
}

function readFailureReason(status: "unsafe" | "oversized" | "unreadable" | "changed"): string {
  switch (status) {
    case "unsafe":
      return "host shortcut settings are not a regular file.";
    case "oversized":
      return `host shortcut settings exceed ${MAX_HOST_SHORTCUTS_FILE_BYTES} bytes.`;
    case "changed":
      return "host shortcut settings changed while being read.";
    default:
      return "host shortcut settings could not be read.";
  }
}

function assertSettingsSchema(value: unknown, legacy: boolean): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("settings must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) throw new Error("settings require version 1");
  for (const key of Object.keys(record)) {
    if (key === "version" || key === "toggle" || key === "returnToMain") continue;
    if (!legacy && key === "logging") continue;
    throw new Error("settings contain an unknown property");
  }
  return record;
}

interface StoredSettings {
  readonly document: Record<string, unknown>;
  readonly destination?: FileIdentity;
  readonly legacyMigration?: LegacyMigrationSnapshot;
}

/** One read path for startup and both editors. Never fall back from an
 * unreadable canonical file to the legacy file. Keep fields raw so fixing
 * one section cannot silently replace a second invalid section. */
function loadSettings(stateDir: string): StoredSettings {
  for (const name of [HOST_SETTINGS_FILENAME, HOST_LEGACY_SHORTCUTS_FILENAME]) {
    const path = join(stateDir, name);
    const result = readExistingFileSnapshot(path);
    if (result.status === "absent") continue;
    if (result.status !== "loaded") throw new Error(readFailureReason(result.status));
    const { snapshot } = result;
    let value: unknown;
    try { value = JSON.parse(snapshot.bytes.toString("utf8")); }
    catch { throw new Error("host settings contain malformed JSON."); }
    const legacy = name === HOST_LEGACY_SHORTCUTS_FILENAME;
    const document = assertSettingsSchema(value, legacy);
    return legacy ? { document, legacyMigration: { path, snapshot } } : { document, destination: snapshot.identity };
  }
  return { document: { version: 1 } };
}

export function readHostShortcutConfig(agentDir: string): HostShortcutConfigReadResult {
  let stateDir: string;
  try { stateDir = ensureHostStateDir(agentDir); }
  catch { return unavailable("host settings could not be safely accessed."); }
  let stored: StoredSettings;
  try { stored = loadSettings(stateDir); }
  catch (error) { return unavailable(error instanceof Error ? error.message : "host settings could not be read."); }
  if (!stored.destination && !stored.legacyMigration) return { status: "absent", bindings: DEFAULT_HOST_SHORTCUTS };
  const { logging, ...shortcuts } = stored.document;
  const section = logging === undefined ? {} : { logging };
  try {
    return { status: "loaded", bindings: parseHostShortcutConfig(shortcuts), ...section };
  } catch {
    return { status: "loaded", bindings: DEFAULT_HOST_SHORTCUTS, shortcutWarning: INVALID_HOST_SHORTCUTS_WARNING, ...section };
  }
}

function sameIdentity(stats: FileIdentity, identity: FileIdentity): boolean {
  return stats.dev === identity.dev && stats.ino === identity.ino;
}

function existingDestination(path: string): FileIdentity | undefined {
  try {
    const stats = lstatSync(path, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error("host shortcut settings path is not a regular file; it was not overwritten");
    }
    return { dev: stats.dev, ino: stats.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
}

function assertDestinationUnchanged(path: string, expected: FileIdentity | undefined): void {
  const current = existingDestination(path);
  if (expected === undefined ? current !== undefined
    : current === undefined || current.dev !== expected.dev || current.ino !== expected.ino) {
    throw new Error("host shortcut settings path changed during save; the existing entry was not overwritten");
  }
}

function syncDirectoryBestEffort(directory: string): void {
  try {
    const fd = openSync(directory, fsConstants.O_RDONLY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch {
    // Directory fsync is not available on every supported filesystem.
  }
}

interface LegacyMigrationSnapshot {
  readonly path: string;
  readonly snapshot: FileSnapshot;
}

/** A shadowed file contributes no settings. Only retire it if it is a valid
 * legacy configuration and is still the same file after publication. */
function shadowedLegacy(stateDir: string): LegacyMigrationSnapshot | undefined {
  const path = join(stateDir, HOST_LEGACY_SHORTCUTS_FILENAME);
  try {
    const result = readExistingFileSnapshot(path);
    if (result.status !== "loaded") return;
    parseHostShortcutConfig(JSON.parse(result.snapshot.bytes.toString("utf8")));
    return { path, snapshot: result.snapshot };
  } catch { return; }
}

function removeMigratedLegacy(
  migration: LegacyMigrationSnapshot,
  stateDir: string,
  stateStats: BigIntStats,
): void {
  try {
    const currentState = lstatSync(stateDir, { bigint: true });
    if (!currentState.isDirectory() || currentState.isSymbolicLink()
      || !sameIdentity(currentState, stateStats)) return;
    const current = readExistingFileSnapshot(migration.path);
    if (current.status !== "loaded") return;
    if (!sameIdentity(current.snapshot.identity, migration.snapshot.identity)
      || !current.snapshot.bytes.equals(migration.snapshot.bytes)) return;
    const latest = lstatSync(migration.path, { bigint: true });
    if (latest.isSymbolicLink() || !latest.isFile()
      || latest.dev !== current.snapshot.identity.dev || latest.ino !== current.snapshot.identity.ino) return;
    unlinkSync(migration.path);
    syncDirectoryBestEffort(stateDir);
  } catch {
    // The canonical settings file is already published; a legacy file that
    // cannot be positively proven unchanged is preserved rather than removed.
  }
}

function assertRealStateDirectory(stateDir: string): BigIntStats {
  const stateStats = lstatSync(stateDir, { bigint: true });
  if (!stateStats.isDirectory() || stateStats.isSymbolicLink()) {
    throw new Error("host shortcut settings directory is not a real directory");
  }
  return stateStats;
}

/** Atomically publish one combined host settings document without replacing unsafe paths. */
function publishHostSettings(
  stateDir: string,
  stateStats: BigIntStats,
  path: string,
  destination: FileIdentity | undefined,
  document: Record<string, unknown>,
  legacyMigration: LegacyMigrationSnapshot | undefined,
): void {
  const temporary = `${path}.tmp.${randomUUID()}`;
  const body = `${JSON.stringify(document)}\n`;
  if (Buffer.byteLength(body, "utf8") > MAX_HOST_SHORTCUTS_FILE_BYTES) {
    throw new Error(`host shortcut settings would exceed ${MAX_HOST_SHORTCUTS_FILE_BYTES} bytes; no settings were replaced`);
  }
  let fd: number | undefined;
  let temporaryIdentity: FileIdentity | undefined;
  let ownsTemporary = false;
  try {
    fd = openSync(temporary, "wx", 0o600);
    ownsTemporary = true;
    const opened = fstatSync(fd, { bigint: true });
    temporaryIdentity = { dev: opened.dev, ino: opened.ino };
    writeFileSync(fd, body, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    const currentState = lstatSync(stateDir, { bigint: true });
    if (!currentState.isDirectory() || currentState.isSymbolicLink()
      || !sameIdentity(currentState, stateStats)) {
      throw new Error("host shortcut settings directory changed during save; no settings were replaced");
    }
    assertDestinationUnchanged(path, destination);
    renameSync(temporary, path);
    ownsTemporary = false;
    syncDirectoryBestEffort(stateDir);
    if (legacyMigration !== undefined) {
      removeMigratedLegacy(legacyMigration, stateDir, stateStats);
    }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* preserve the publication error */ }
    }
    if (ownsTemporary && temporaryIdentity !== undefined) {
      try {
        const current = lstatSync(temporary, { bigint: true });
        if (current.isFile() && !current.isSymbolicLink() && sameIdentity(current, temporaryIdentity)) {
          unlinkSync(temporary);
        }
      } catch {
        // An unverified temp entry is preserved rather than removed by name.
      }
    }
    if (error instanceof Error) throw error;
    throw new Error("host shortcut settings could not be saved");
  }
}

/**
 * Atomically save the shortcut fields while preserving any stored logging
 * section (including an invalid one awaiting editor correction) and never
 * writing an absent logging section.
 */
export function writeHostShortcutConfig(
  agentDir: string,
  proposed: HostShortcutBindings,
  legacyToggleOverride?: string,
): HostShortcutBindings {
  const bindings = normalizeHostShortcutBindings(proposed);
  if (legacyToggleOverride !== undefined) {
    const effectiveToggle = normalizeHostShortcutKey(legacyToggleOverride, "toggle");
    assertHostShortcutsDistinct(effectiveToggle, bindings.returnToMain);
  }
  const stateDir = ensureHostStateDir(agentDir);
  const stateStats = assertRealStateDirectory(stateDir);
  saveSettings(stateDir, stateStats, bindings);
  return bindings;
}

/**
 * Atomically save validated logging settings while preserving the persisted
 * raw shortcut section (including invalid saved chords awaiting correction).
 * The first save migrates a schema-readable legacy shortcut file; environment
 * overrides are never read or persisted here.
 */
export function writeHostLoggingConfig(agentDir: string, logging: LoggingSettings): void {
  const validated = validateLogging(logging);
  const stateDir = ensureHostStateDir(agentDir);
  saveSettings(stateDir, assertRealStateDirectory(stateDir), { logging: validated });
}

function saveSettings(stateDir: string, stateStats: BigIntStats, update: HostShortcutBindings | { logging: LoggingSettings }): void {
  let existing: StoredSettings;
  try { existing = loadSettings(stateDir); }
  catch (error) {
    const reason = error instanceof Error ? error.message : "Unable to read host settings.";
    throw new Error(`${reason} The existing file was not replaced.`);
  }
  const document = { ...DEFAULT_HOST_SHORTCUTS, ...existing.document, ...update };
  publishHostSettings(stateDir, stateStats, join(stateDir, HOST_SETTINGS_FILENAME),
    existing.destination, document, existing.destination ? shadowedLegacy(stateDir) : existing.legacyMigration);
}
