// Evidence copies omit clone details and the destination. Keep the hook dependency-light.
import { isRecord } from "../record-guard";

export const SESSION_SPAWN_WITHHELD_CLONE = "[clone request withheld]";

export function isSessionSpawnToolName(toolName: unknown): boolean {
  return typeof toolName === "string"
    && (toolName === "SessionSpawn" || (toolName.startsWith("mcp__") && toolName.endsWith("__SessionSpawn")));
}

// Malformed creation values may also contain a repository URL.
export function hasWithheldSessionSpawnCreation(input: unknown): boolean {
  try {
    if (!isRecord(input)) return false;
    const value: unknown = Object.getOwnPropertyDescriptor(input, "createWorkspace")?.value;
    return value !== undefined && typeof value !== "boolean";
  } catch {
    return true;
  }
}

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

// Pi can repeat the original arguments under any of these aliases in a result.
export function redactSessionSpawnToolResult(toolName: unknown, result: unknown): unknown {
  if (!isSessionSpawnToolName(toolName)) return result;
  try {
    if (!isRecord(result)) return result;
    let safe: Record<string, unknown> | undefined;
    for (const key of ["input", "args", "arguments"] as const) {
      const args: unknown = Object.getOwnPropertyDescriptor(result, key)?.value;
      if (!isRecord(args)) continue;
      const redacted = redactSessionSpawnToolInput(toolName, args);
      if (redacted === args) continue;
      safe ??= { ...result };
      safe[key] = redacted;
    }
    return safe ?? result;
  } catch {
    return { createWorkspace: SESSION_SPAWN_WITHHELD_CLONE };
  }
}
