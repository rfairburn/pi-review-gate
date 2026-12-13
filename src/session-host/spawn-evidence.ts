/**
 * #857: SessionSpawn clone requests in review evidence and diagnostics.
 *
 * An explicit `createWorkspace: { clone: { url, branch? } }` names a repository
 * (possibly private), a branch or tag, and a clone destination. None of them is
 * evidence: every evidence copy (Pi, Claude, and Codex) keeps only the fixed
 * {@linkcode SESSION_SPAWN_WITHHELD_CLONE} marker in place of the request and
 * drops the destination `workspace`. Absent and boolean `createWorkspace` keep
 * their existing evidence exactly. This applies to evidence copies ONLY; the
 * arguments the canonical handler sends to the owner are never changed.
 *
 * Deliberately dependency-light (the review relay is a short-lived hook child).
 */
import { isRecord } from "../record-guard";

/** The bare canonical SessionSpawn tool name (pinned to `SESSION_SPAWN_TOOL_NAME` by a focused test). */
const SPAWN_TOOL = "SessionSpawn";

/** The fixed marker evidence keeps in place of a SessionSpawn clone request. */
export const SESSION_SPAWN_WITHHELD_CLONE = "[clone request withheld]";

/**
 * True for SessionSpawn as a Pi tool name, a bare MCP tool name, or a Claude
 * `mcp__<server>__SessionSpawn` name. Over-matching another server's tool of the
 * same name only withholds more; it never retains anything.
 */
export function isSessionSpawnToolName(toolName: unknown): boolean {
  return typeof toolName === "string"
    && (toolName === SPAWN_TOOL || (toolName.startsWith("mcp__") && toolName.endsWith(`__${SPAWN_TOOL}`)));
}

/**
 * True when a SessionSpawn input carries a non-boolean `createWorkspace`: an
 * explicit clone or any malformed value that could hold one. Never throws.
 */
export function hasWithheldSessionSpawnCreation(input: unknown): boolean {
  try {
    if (!isRecord(input) || !Object.hasOwn(input, "createWorkspace")) return false;
    const value: unknown = Object.getOwnPropertyDescriptor(input, "createWorkspace")?.value;
    return value !== undefined && typeof value !== "boolean";
  } catch {
    return true;
  }
}

/**
 * A SessionSpawn input as evidence may keep it. With a clone (or any other
 * non-boolean `createWorkspace`), a copy without `workspace` whose
 * `createWorkspace` is the fixed marker; every other field is kept. Absent or
 * boolean `createWorkspace`, and any other tool, return the input unchanged
 * (same object). Use it on the evidence copy only. Never throws.
 */
export function redactSessionSpawnToolInput(
  toolName: unknown,
  input: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!isSessionSpawnToolName(toolName) || input === undefined || !hasWithheldSessionSpawnCreation(input)) return input;
  try {
    const kept: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      if (key === "workspace" || key === "createWorkspace") continue;
      kept[key] = input[key];
    }
    kept.createWorkspace = SESSION_SPAWN_WITHHELD_CLONE;
    return kept;
  } catch {
    return { createWorkspace: SESSION_SPAWN_WITHHELD_CLONE };
  }
}

/**
 * A SessionSpawn result as evidence may keep it: a wrapped result event's call
 * arguments, under every Pi hook alias (`input`, `args`, `arguments`), are
 * reduced exactly like the call input above. Any other tool, and a result
 * without such arguments, is returned unchanged (same value). The canonical
 * SessionSpawn result text and structured content never carry the repository,
 * branch, or destination. Never throws.
 */
export function redactSessionSpawnToolResult(toolName: unknown, result: unknown): unknown {
  if (!isSessionSpawnToolName(toolName)) return result;
  try {
    if (!isRecord(result)) return result;
    let safe: Record<string, unknown> | undefined;
    for (const key of ["input", "args", "arguments"] as const) {
      const args: unknown = Object.getOwnPropertyDescriptor(result, key)?.value;
      if (!isRecord(args) || !hasWithheldSessionSpawnCreation(args)) continue;
      safe ??= { ...result };
      safe[key] = redactSessionSpawnToolInput(toolName, args);
    }
    return safe ?? result;
  } catch {
    return { createWorkspace: SESSION_SPAWN_WITHHELD_CLONE };
  }
}
