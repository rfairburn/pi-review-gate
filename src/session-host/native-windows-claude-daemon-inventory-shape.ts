/**
 * #912: the Windows daemon inventory's neutral shape — the two output and
 * cleanup bounds, local Windows directory path admission, and the
 * configuration binding (selection from validated environment names and each
 * leg's exact environment) — moved here unchanged from
 * ./native-windows-claude-daemon-inventory, which imports and re-exports every
 * one of them under its existing name.
 *
 * It is shared by that inventory module and by the held-context runner, so the
 * inventory can consult the runner's own reviewed-instance check without an
 * import cycle. It holds pure functions and constants only: no filesystem,
 * process, or runner access.
 */
import { win32 } from "node:path";

import {
  WINDOWS_CLAUDE_VERSION_PROBE_CLEANUP_MS,
  buildWindowsClaudeVersionEnvironment,
} from "./native-windows-claude-version-probe";


/** Combined stdout+stderr byte cap for one inventory run (a full job list is a JSON array). */
export const WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Teardown and exit-confirmation window added to a leg's own deadline,
 * identical to the reviewed version probe's.
 */
export const WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS = WINDOWS_CLAUDE_VERSION_PROBE_CLEANUP_MS;

/* -------------------------------------------------- Windows path admission */

const MAX_WIN32_PATH_CHARS = 259;
const DRIVE_ROOT = /^[A-Za-z]:\\/u;
const FORBIDDEN_COMPONENT_CHAR = /[\u0000-\u001f<>:"/\\|?*]/u;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const RESERVED_DEVICE_STEM = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])$/iu;
const SHORT_NAME_ALIAS = /~\d/u;

/**
 * The exact shape of an admitted local Windows directory path: drive-absolute
 * (`C:\…`), already normalized, at most 259 UTF-16 units, never a bare drive
 * root, with no UNC or `\\?\` device namespace, no forward slash, no alternate
 * data stream, no empty, `.` or `..` component, no trailing dot or space, no
 * reserved device name, no 8.3 short-name alias, no control character, and no
 * unpaired surrogate.
 *
 * A reparse point (symlink, junction, or App Execution Alias) cannot be
 * recognized from a string, so it is refused by observation instead: every
 * ancestor must be observed without following as a directory, and the runner
 * must open it without following and require its reparse attribute to be clear.
 */
export function windowsClaudeDaemonDirectoryPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 4 || value.length > MAX_WIN32_PATH_CHARS) return null;
  if (LONE_SURROGATE.test(value) || !DRIVE_ROOT.test(value)) return null;
  if (value.includes("/") || value.slice(2).includes(":")) return null;
  if (win32.normalize(value) !== value) return null;
  const root = value.slice(0, 3);
  if (value === root) return null; // A bare drive root is never an admitted directory.
  for (const part of value.slice(3).split("\\")) {
    if (part.length === 0 || part === "." || part === "..") return null;
    if (FORBIDDEN_COMPONENT_CHAR.test(part) || part.endsWith(".") || part.endsWith(" ")) return null;
    if (SHORT_NAME_ALIAS.test(part)) return null;
    const stem = part.split(".")[0]!.replace(/ +$/u, "");
    if (RESERVED_DEVICE_STEM.test(stem)) return null;
  }
  return value;
}

/* --------------------------------------------------- configuration binding */

/**
 * The configuration the exact target will read, bound from validated
 * environment names only. `file` is the selected `.claude.json`; `others` are
 * the objects whose appearance or change across a read means the read was not
 * inert. Nothing here reads, opens, or copies a configuration file's contents.
 */
export interface WindowsClaudeDaemonConfigWatch {
  /** Which environment name the selection is bound to. */
  readonly basis: "config-dir" | "user-profile";
  readonly dir: string;
  readonly file: string;
  readonly others: readonly string[];
}

/**
 * Select the configuration the target will read.
 *
 * Observed on Windows 2.1.336: the default file is `%USERPROFILE%\.claude.json`
 * unless `CLAUDE_CONFIG_DIR` is set to a nonempty value, so an empty
 * `CLAUDE_CONFIG_DIR` falls back to `USERPROFILE`. Environment names are
 * matched case-insensitively (they are on Windows) and conflicting case
 * variants of one name are refused rather than resolved by whichever entry
 * happened to come last. A present but malformed `CLAUDE_CONFIG_DIR` is a
 * refusal, never a fallback. `HOME` is never consulted on Windows.
 *
 * For the `user-profile` basis the watch also covers the profile's `.claude`
 * directory. That layout is what the POSIX read observed; on Windows it is only
 * an extra fail-closed change witness (a directory appearing there makes the
 * result `config-mutated`), never a claim about where Windows writes.
 */
export function selectWindowsClaudeDaemonConfig(source: unknown): WindowsClaudeDaemonConfigWatch | null {
  if (source === null || typeof source !== "object" || Array.isArray(source)) return null;
  const configDir = readWindowsEnvName(source as Record<string, unknown>, "CLAUDE_CONFIG_DIR");
  if (configDir === null) return null;
  if (configDir !== undefined && configDir !== "") {
    const dir = windowsClaudeDaemonDirectoryPath(configDir);
    if (dir === null) return null;
    return Object.freeze({
      basis: "config-dir" as const,
      dir,
      file: `${dir}\\.claude.json`,
      others: Object.freeze([dir, `${dir}\\backups`]),
    });
  }
  const profile = readWindowsEnvName(source as Record<string, unknown>, "USERPROFILE");
  if (profile === null || profile === undefined || profile === "") return null;
  const dir = windowsClaudeDaemonDirectoryPath(profile);
  if (dir === null) return null;
  return Object.freeze({
    basis: "user-profile" as const,
    dir,
    file: `${dir}\\.claude.json`,
    others: Object.freeze([dir, `${dir}\\.claude`, `${dir}\\.claude\\backups`]),
  });
}

/**
 * One case-insensitive environment lookup: `undefined` when absent, `null` when
 * present with a non-string value or with conflicting case variants.
 */
function readWindowsEnvName(source: Record<string, unknown>, name: string): string | undefined | null {
  const upper = name.toUpperCase();
  let found: string | undefined;
  // Names first: an environment can hold provider credentials, and a name that
  // is not the one being looked for must never have its value extracted.
  for (const key of Object.keys(source)) {
    if (key.toUpperCase() !== upper) continue;
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return null;
    if (found !== undefined && found !== value) return null;
    found = value;
  }
  return found;
}

/**
 * The exact environment for one leg. Both legs start from the reviewed probe
 * allowlist (host system locations only, every libuv-required name the probe
 * pins empty, and either hook family's bootstrap marker refused in any casing).
 * The build check needs no configuration, so it keeps that block unchanged; the
 * inventory read additionally carries exactly the one name its selected
 * configuration depends on. No other entry is ever added, and no value is ever
 * copied from a name outside the allowlist.
 */
export function buildWindowsClaudeDaemonLegEnvironment(
  source: unknown,
  leg: "version" | "inventory",
  watch: WindowsClaudeDaemonConfigWatch,
): Readonly<Record<string, string>> | null {
  const base = buildWindowsClaudeVersionEnvironment(source);
  if (base === null) return null;
  if (leg === "version") return base;
  return watch.basis === "config-dir"
    ? Object.freeze({ ...base, CLAUDE_CONFIG_DIR: watch.dir })
    : Object.freeze({ ...base, USERPROFILE: watch.dir });
}
