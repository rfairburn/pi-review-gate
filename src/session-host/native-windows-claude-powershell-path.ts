/**
 * The one trusted Windows PowerShell 5.1 path shape shared by the Windows
 * Claude helpers that still run PowerShell: the exact-image `--version` runner
 * (./native-windows-claude-version-runner) and the continuation transcript
 * reader (./native-windows-claude-transcript-reader).
 *
 * The path itself comes from the existing fixed-system-path resolver
 * (`resolveTrustedSystemPowerShell`: the inherited `SystemRoot`/`WINDIR`,
 * never PATH or the cwd). This module only admits the exact System32
 * Windows PowerShell 5.1 shape; `pwsh.exe`, a bare name, a relative or
 * forward-slash path, and any other location are refused. It is a bounded
 * same-user trust assumption, not a signature or owner proof.
 */

/** Trusted Windows PowerShell 5.1 executable shape (the resolver supplies it). */
export const WINDOWS_CLAUDE_POWERSHELL_PATTERN =
  /^[A-Za-z]:\\.+\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu;

/** Control characters (including NUL, CR, LF) can never be carried. */
function hasControl(text: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(text);
}

/**
 * A lone UTF-16 surrogate half is not a character. Under the `u` flag this
 * class matches ONLY unpaired halves: a valid supplementary pair is one code
 * point outside the range.
 */
function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDFFF]/u.test(text);
}

/** The trusted, resolver-supplied absolute System32 Windows PowerShell 5.1 path. */
export function validatePowerShellPath(powershellPath: unknown): string {
  if (typeof powershellPath !== "string" || hasControl(powershellPath) || hasLoneSurrogate(powershellPath)) {
    throw new Error("powershellPath must be a printable string without unpaired surrogates");
  }
  if (!WINDOWS_CLAUDE_POWERSHELL_PATTERN.test(powershellPath)) {
    throw new Error("powershellPath must be the SystemRoot Windows PowerShell 5.1 executable");
  }
  return powershellPath;
}
