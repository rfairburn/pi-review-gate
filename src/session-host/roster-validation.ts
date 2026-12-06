/** Shared roster text validation without loading the roster or its host ownership probe. */
export function isBoundedText(value: unknown, maxChars: number): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= maxChars
    && !/[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]/.test(value);
}

/** Upper bound for one remembered workspace path (UTF-16 code units). */
export const MAX_ROSTER_WORKSPACE_CHARS = 4096;

/** A publishable remembered workspace: bounded, single-line, control-free. */
export function isValidRosterWorkspace(value: unknown): value is string {
  return isBoundedText(value, MAX_ROSTER_WORKSPACE_CHARS);
}
