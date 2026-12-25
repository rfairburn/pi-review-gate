/**
 * Native host support for Pi's builtin `powershell` tool (#421/#94).
 *
 * Pi registers the builtin on every platform (`allToolDefinitions`), but its
 * executor (`dist/utils/shell.js` `getPowerShellConfig`) throws outside
 * `win32` and, on Windows, resolves PowerShell itself when a command runs,
 * rejecting that call when none is found. Review-gate treats the builtin like
 * `bash` on Windows and withholds it elsewhere; it never implements a
 * cross-platform interpreter.
 *
 * Identification uses Pi's public `getAllTools()` provenance (`sourceInfo`):
 * only the entry Pi itself supplied as `builtin:powershell` is subject to the
 * host gate. An extension or SDK tool that happens to be named `powershell`
 * owns its own runtime and is never filtered here; an entry whose provenance
 * the host does not disclose cannot be proven to be the native builtin and
 * keeps the historical, ungated treatment.
 */
export const NATIVE_POWERSHELL_TOOL_NAME = "powershell";

const BUILTIN_SOURCE = "builtin";
const BUILTIN_PATH_PREFIX = "builtin:";

/** Whether one public `getAllTools()` entry is Pi's own native `powershell` builtin. */
export function isNativePowerShellBuiltinEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const record = entry as Record<string, unknown>;
  if (record.name !== NATIVE_POWERSHELL_TOOL_NAME) return false;
  const sourceInfo = record.sourceInfo;
  if (typeof sourceInfo !== "object" || sourceInfo === null) return false;
  const source = sourceInfo as Record<string, unknown>;
  return source.source === BUILTIN_SOURCE
    && source.path === `${BUILTIN_PATH_PREFIX}${NATIVE_POWERSHELL_TOOL_NAME}`;
}

/**
 * Whether this host can run Pi's native `powershell` builtin: a platform
 * check only (#811). As in Pi, a Windows host always offers the builtin, and a
 * missing PowerShell is reported by the call that needs it. Never look the
 * executable up here: that ran a synchronous `where` on the session host's
 * event loop for every native SubtasksStart/SubtasksAdd and stalled sidebar input.
 */
export function probeNativePowerShellHostSupport(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}
