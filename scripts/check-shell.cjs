#!/usr/bin/env node
"use strict";

// ShellCheck stage of `npm run check:static` (#845).
//
// The stage used to be the package-script fragment `shellcheck scripts/*.sh`.
// npm runs package scripts through cmd.exe on Windows, cmd.exe never expands a
// glob, and ShellCheck received the literal `scripts/*.sh` and exited 2: the
// static gate failed on every native Windows run while linting no shell script,
// and the docs validation behind it never ran.
//
// This runner keeps the same checks and makes the stage platform-independent:
//   - it enumerates the set the Linux CI shell glob expands to — the flat,
//     non-hidden `.sh` names directly in this file's own directory, in code-point
//     (C collation) order — so the stage never depends on the invocation cwd and
//     never relies on a platform shell to expand anything;
//   - it launches ShellCheck with an explicit argv array and no shell;
//   - it pins the child's cwd to the repository root and passes repository-
//     relative `scripts/<name>.sh` arguments, so the arguments and the
//     diagnostics they produce match what the glob stage passed in Linux CI;
//   - it forwards ShellCheck's numeric exit status unchanged, and fails closed
//     with a clear message when ShellCheck cannot be launched, when the child is
//     killed by a signal, or when no script matches — a stage that linted
//     nothing never reports success. A clean run stays as quiet as it was.
//
//   node scripts/check-shell.cjs

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const EXECUTABLE = "shellcheck";

// The stage exits nonzero whenever ShellCheck could not report a result — no
// script matched, the executable could not be launched, or the child died on a
// signal — and each such branch writes its own diagnostic, so "nothing was
// linted" is never read as a clean lint. Only the launch and signal statuses are
// distinct from ShellCheck's own statuses (0 clean, 1 findings).
const EXIT_NO_MATCHES = 1;
const EXIT_LAUNCH_FAILURE = 127;
const EXIT_TERMINATED = 128;

const scriptsDir = __dirname;
const repoRoot = path.dirname(scriptsDir);

// Hidden names (a leading dot) are excluded because shell globs never match
// them, and nothing below this directory is enumerated.
const scripts = fs.readdirSync(scriptsDir)
  .filter((name) => name.endsWith(".sh") && !name.startsWith("."))
  .sort();

function run() {
  const windows = process.platform === "win32";
  // On Windows, ShellCheck's TTY formatter can fail to encode a Unicode
  // finding even through a pipe. Its json1 formatter writes UTF-8 bytes and
  // retains the locations, messages, and suggested fixes. POSIX keeps the
  // original formatter and inherits stdio exactly as the glob stage did.
  const argv = [...(windows ? ["--format=json1"] : []), ...scripts.map((name) => `scripts/${name}`)];
  const child = spawn(EXECUTABLE, argv, {
    cwd: repoRoot,
    shell: false,
    stdio: windows ? ["ignore", "pipe", "pipe"] : "inherit",
  });

  let launchFailed = false;
  child.on("error", (error) => {
    // A missing or non-executable ShellCheck never reports a status of its own.
    launchFailed = true;
    const detail = error && error.code ? ` (${error.code})` : "";
    const reason = error && error.message ? `: ${error.message}` : "";
    process.stderr.write(`check-shell: could not launch "${EXECUTABLE}"${detail}${reason}; `
      + `${scripts.length} script(s) under ${scriptsDir} were not linted\n`);
  });

  if (windows) {
    // Raw bytes with natural backpressure; end:false keeps our own streams open.
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
  }

  child.on("close", (code, signal) => {
    if (launchFailed) {
      process.exitCode = EXIT_LAUNCH_FAILURE;
    } else if (code !== null) {
      process.exitCode = code;
    } else {
      process.stderr.write(`check-shell: "${EXECUTABLE}" was terminated by ${signal ?? "a signal"} `
        + "without reporting a status\n");
      process.exitCode = EXIT_TERMINATED;
    }
  });
}

if (scripts.length === 0) {
  process.stderr.write(`check-shell: no shell scripts found under ${scriptsDir}; nothing was linted\n`);
  process.exitCode = EXIT_NO_MATCHES;
} else {
  run();
}
