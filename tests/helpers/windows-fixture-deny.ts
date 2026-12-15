// Shared Windows fixture deny-ACE operations for the two honest-refusal
// tests that prove a genuine host-filesystem refusal natively instead of
// simulating an error. Exactly two denials exist and nothing else: a
// non-inheriting deny-write (WD) ACE on one freshly created empty owned
// browser destination directory (tests/browser-file-transfer.test.ts), and
// a non-inheriting deny-read (RD) ACE on one freshly created owned fake pi
// file (tests/session-host-launch.test.ts). Callers hold the validated
// numeric SID, apply the denial to a fresh path they own, and always remove
// it in the case's finally. Every call is a bounded, shell-free execFileSync
// of an absolute System32 tool, and icacls exits nonzero on any failure, so
// setup and teardown fail loudly: this module grants no permissions, retries
// nothing, swallows no failure, and is not a general-purpose ACL API.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";

function system32Tool(name: string): string {
  const systemRoot = process.env.SystemRoot;
  assert.ok(systemRoot, "SystemRoot must name the Windows directory on a Windows host");
  return path.join(systemRoot, "System32", name);
}

/** The current user's numeric SID, validated from shell-free whoami CSV output. */
export function currentNumericSid(): string {
  const reported = execFileSync(system32Tool("whoami.exe"), ["/user", "/fo", "csv", "/nh"],
    { encoding: "utf8", timeout: 15_000, windowsHide: true });
  const sid = /"(S-\d(?:-\d+)+)"/.exec(reported)?.[1];
  assert.ok(sid, `whoami /user did not report a numeric SID: ${JSON.stringify(reported)}`);
  return sid;
}

/** Deny WriteData (WD), non-inheriting, on exactly this one directory. */
export function applyDirectoryWriteDeny(directory: string, sid: string): void {
  execFileSync(system32Tool("icacls.exe"), [directory, "/deny", `*${sid}:(WD)`],
    { encoding: "utf8", timeout: 15_000, windowsHide: true });
}

/** Remove every explicit deny ACE for the SID from exactly this one directory. */
export function removeDirectoryWriteDeny(directory: string, sid: string): void {
  execFileSync(system32Tool("icacls.exe"), [directory, "/remove:d", `*${sid}`],
    { encoding: "utf8", timeout: 15_000, windowsHide: true });
}

/** Deny ReadData (RD), non-inheriting, on exactly this one file. */
export function applyFileReadDeny(file: string, sid: string): void {
  execFileSync(system32Tool("icacls.exe"), [file, "/deny", `*${sid}:(RD)`],
    { encoding: "utf8", timeout: 15_000, windowsHide: true });
}

/** Remove every explicit deny ACE for the SID from exactly this one file. */
export function removeFileReadDeny(file: string, sid: string): void {
  execFileSync(system32Tool("icacls.exe"), [file, "/remove:d", `*${sid}`],
    { encoding: "utf8", timeout: 15_000, windowsHide: true });
}
