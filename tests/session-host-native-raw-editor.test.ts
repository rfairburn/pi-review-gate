import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readSync, realpathSync, rmSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import {
  InstanceManager,
  createDefaultPtyFactory,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type StatusRegistrar,
} from "../src/session-host/instances";
import { retainedFixtureBase } from "./helpers/scratch-fixture-base";
import { findInstalledAgentDirs } from "./menu-tui-fakes";

/**
 * Issue #933 slice B2: positive real-process evidence that Pi's production
 * external-editor action (Ctrl+G) works over the hosted row's RAW input, with no
 * editor handoff and no framing of any kind.
 *
 * Hosted Pi rows now receive the bytes a local keystroke produced, exactly as the
 * host wrote them: `InstanceManager.write` is the production owner-input seam, and
 * it hands the row's own PTY the caller's bytes verbatim. That seam used to frame
 * every byte as an authenticated `prg-ni-v2` capsule, and that framing is the ONLY
 * reason the external-editor PTY handoff (issue #499) existed: Pi's
 * `editInExternalEditor` spawns the configured editor with `stdio: "inherit"`, so an
 * editor inherited a descriptor that carried framing text instead of what the user
 * typed.
 *
 * What only real processes can decide, and what both cases below observe:
 *
 * - a real installed audited Pi runtime is launched by the production native launch
 *   path — `InstanceManager.create` → `prepareNativeLaunch` with native setup, this
 *   working tree's compiled reporter and gate extension staged as the candidate
 *   package root, and the pinned real `@lydell/node-pty` through the manager's
 *   DEFAULT factory (bundled ConPTY on Windows) — inside a fixture-owned fake HOME,
 *   agent directory, temporary directory, and workspace;
 * - Ctrl+G typed through `manager.write` reaches Pi's own key handler, which prints
 *   its own `Launching external editor:` notice on the row's terminal surface and
 *   spawns the configured editor with inherited stdio;
 * - the editor's OWN stdin is a real terminal carrying the exact bytes the host then
 *   wrote through that same seam, and none of them is framing text;
 * - the editor replaces Pi's own prompt file and exits 0, and the whole edit returns
 *   into Pi's editor, visible on the row's terminal surface.
 *
 * Case 1 runs a Node recorder that takes its stdin into raw mode itself. Case 2 runs
 * a NON-Node recorder: Windows PowerShell's own console reader on Windows, one
 * `python3` process taking its own terminal with `termios`/`tty` on POSIX — one
 * process, so there is no helper reader to inherit the terminal or to outlive it. Both
 * record every byte they received, so the
 * raw-input claim is proven against a program this package wrote nothing into. Each
 * one publishes a single complete readiness record — atomically, after its reader is
 * running and Pi's prefill is snapshotted — and returns the full hex of the bytes it
 * read, so the entire returned draft is printable and the entire draft is checked.
 * Nothing here imports or reaches the deleted editor handoff, an in-child stdio
 * bridge, or any framing codec.
 *
 * Pi splits its editor command on spaces and hands what is left to the shell, so no
 * filesystem path is ever put in front of that shell: the command is a shim in the row's
 * own workspace named relative to it (`.\prg-node-editor.cmd`, `./prg-console-editor`)
 * plus one nonce argument, the child's temporary directory is the workspace-relative
 * `tmp` so Pi's appended prompt path is relative too, and the interpreter and
 * implementation reach the shim as environment variables it expands in quotes — never as
 * text interpolated into generated shell source. Fixture paths are therefore free to
 * carry spaces and shell metacharacters.
 *
 * Skips cover the runtime and PTY prerequisites only, exactly as the process tier
 * this replaces did: an unavailable pinned `@lydell/node-pty` addon, or no installed
 * audited Pi runtime whose shipped launcher states the inherited-stdio spawn. There
 * is deliberately NO platform skip: this file is the native Windows proof the
 * experimental Windows handoff never had, and `PI_REVIEW_GATE_REQUIRE_PI_HOST=1`
 * turns either missing prerequisite into a hard failure instead of a skip.
 *
 * Ownership: each case owns one private root (the staged candidate package, the
 * editor fixtures, the child's only TMPDIR/TEMP/TMP inside its workspace, and the Pi
 * conversation root)
 * in the retained-fixture base, outside any test-scratch invocation root, plus every
 * real handle the default factory returned. That cleanup is registered the instant the
 * root exists and every later setup step is optional from its point of view. It runs
 * the manager's own stop ladder, waits for each owned handle's exit event, then settles
 * the editor processes by inventorying the OS process table for the exact nonce the
 * fixture wrote into the editor command — independent of whether the editor ever
 * published a record, and independent of how far the test body got. It waits for
 * the editors' own bounded exit and never signals a numeric PID. If settlement
 * cannot be confirmed, it reports the remaining process and retains the root.
 */

const nodeRequire = createRequire(__filename);

/** Bounded waits for one real child, its editor, and this file's own teardown. */
const STEP_MS = 40_000;
const EDITOR_MS = 30_000;
const SETTLE_MS = 10_000;
/** Every fixture editor ends itself on its own timeout within this bound. */
const EDITOR_SELF_EXIT_MS = 25_000;

/** Pi's own keybinding for the external-editor action (`app.editor.external`). */
const CTRL_G = "\x07";
/** The marker the configured editor watches for, and the prefix it returns to Pi. */
const SENTINEL = "#QUIT933#";
const EDITED_PREFIX = "EDITED-933[";
/** Framing text from the input bridge this change removed: never legal anywhere. */
const FRAMING_TEXT = "prg-ni-v2";
/** Pi's editor draws a full-width rule; its appearance is the row-is-up witness. */
const EDITOR_RULE = "\u2500".repeat(20);

/**
 * Fixed startup-stage markers the Windows non-Node shim and its PowerShell
 * recorder append, in order, to the fixture's own startup-witness sidecar, so a
 * readiness timeout can say which stage was reached (#833 diagnostics). A marker
 * can be absent because the stage never ran or because the witness itself could
 * not be written; absence is uncertainty, never proof either way.
 */
const STARTUP_WITNESS_CMD = "cmd-shim-entered";
const STARTUP_WITNESS_PS_ENTERED = "powershell-script-entered";
const STARTUP_WITNESS_PS_BEFORE_READY = "powershell-before-ready-publish";
/** The bounded head of the witness sidecar appended to a readiness timeout. */
const STARTUP_WITNESS_MAX_BYTES = 512;

/**
 * The audited runtimes this evidence may run against. The list is closed and
 * additive, and it is the same audited set the external-editor process tier kept:
 * every entry was checked against that installation's own shipped
 * `dist/modes/interactive/external-editor.js`, which must still state the
 * inherited-stdio spawn this evidence depends on.
 *
 * Pi 1.9.1 was audited from its own published tarball before being listed: its
 * `dist/modes/interactive/external-editor.js` is byte-identical to 1.8.0's
 * (SHA-256 c434b823460c516b84bd8b26caaad840f82f3afefeceba0be5ce90ba99ae95f8,
 * verified from the tarball member and the extracted tree), so the external-editor
 * action still spawns the configured editor with `stdio: "inherit"` exactly as
 * audited for 1.8.0. The verified parity is that one file and the inherited-stdio spawn it
 * states; this entry makes no claim about 1.9.1's other interactive-mode changes, which
 * include a one-time fullscreen intro whose overlay can consume the Ctrl+G gesture.
 * This fixture starts after the intro without changing editor or trust behavior.
 * The published Pi 1.10.0 external-editor.js has the same SHA-256 as 1.9.1's;
 * 1.10.0 no longer plays the intro on startup.
 * Pi 1.11.0's external-editor.js differs: a new `stopForExternalEditor` prints
 * the transcript to terminal scrollback before a fullscreen launch. The editor
 * is still spawned with `stdio: "inherit"`, and regular mode still only stops
 * the TUI first.
 * Pi 1.12.0's external-editor.js is byte-identical to 1.11.0's.
 */
const AUDITED_PI_VERSIONS: readonly string[] = ["1.3.0", "1.4.0", "1.5.0", "1.5.1", "1.5.2", "1.6.0", "1.6.1", "1.7.0", "1.8.0", "1.9.1", "1.10.0", "1.11.0", "1.12.0"];

interface AuditedRuntime {
  /** The installed Pi package root. */
  readonly packageRoot: string;
  /** The package's own public Node CLI entry, exactly as the launch path uses it. */
  readonly cliEntry: string;
  readonly version: string;
}

/** True only when the pinned native addon loads at all on this host. */
const ptyAvailable = ((): boolean => {
  try {
    return typeof (nodeRequire("@lydell/node-pty") as { spawn?: unknown }).spawn === "function";
  } catch {
    return false;
  }
})();

/**
 * Candidate installed Pi package roots. An explicit CI pin is the only source when
 * it is set; otherwise the ordinary global-install locations, plus the
 * `node_modules` directory beside every PATH entry that could carry the `pi`
 * command — the layout npm uses for a global install on Windows, where there is no
 * `lib/node_modules`.
 */
function candidateAgentDirs(): string[] {
  const pinned = process.env.PI_REVIEW_GATE_INSTALLED_AGENT?.trim();
  if (pinned !== undefined && pinned !== "") return [pinned];
  const dirs = [...findInstalledAgentDirs()];
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (entry.trim() === "") continue; // an empty PATH entry would mean the cwd
    const candidate = join(entry, "node_modules", "@earendil-works", "pi-coding-agent");
    if (!dirs.includes(candidate)) dirs.push(candidate);
  }
  return dirs;
}

/** A bounded head read: enough to recognize a Node CLI entry, never the body. */
function headOf(path: string, bytes = 256): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isNodeCliEntry(path: string): boolean {
  const firstLine = headOf(path).split("\n", 1)[0] ?? "";
  const match = /^#![ \t]*(\S+)(?:[ \t]+(\S+))?[ \t]*$/.exec(firstLine);
  if (match === null) return false;
  const interpreter = match[1]!.slice(match[1]!.lastIndexOf("/") + 1);
  return interpreter === "node" || (interpreter === "env" && match[2] === "node");
}

/** CI's exact pin; when set, no other audited version is accepted. */
const expectedPiVersion = process.env.PI_REVIEW_GATE_EXPECT_PI_VERSION?.trim() || undefined;
let piVersionMismatch: string | undefined;

/** The first installed audited Pi runtime whose shipped launcher inherits stdio. */
function auditedRuntime(): AuditedRuntime | undefined {
  for (const directory of candidateAgentDirs()) {
    try {
      const packageRoot = realpathSync(directory);
      const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
        name?: string;
        version?: string;
        bin?: string | Record<string, string>;
      };
      if (manifest.name !== "@earendil-works/pi-coding-agent") continue;
      const version = manifest.version ?? "";
      if (!AUDITED_PI_VERSIONS.includes(version)) continue;
      if (expectedPiVersion !== undefined && version !== expectedPiVersion) {
        piVersionMismatch = `${packageRoot} is Pi ${version}, not the expected ${expectedPiVersion}`;
        continue;
      }
      // The claim under test lives in the runtime's own launcher: it must still
      // spawn the configured editor with inherited stdio.
      const launcher = readFileSync(join(packageRoot, "dist", "modes", "interactive", "external-editor.js"), "utf8");
      if (!launcher.includes("export async function editInExternalEditor")
        || !launcher.includes('stdio: "inherit"')) continue;
      const declaredBin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
      for (const candidate of [declaredBin === undefined ? undefined : join(packageRoot, declaredBin),
        join(packageRoot, "dist", "cli.js")]) {
        if (candidate === undefined) continue;
        const entry = realpathSync(candidate);
        const within = relative(packageRoot, entry);
        if (within === "" || within.startsWith("..") || isAbsolute(within)) continue;
        if (!isNodeCliEntry(entry)) continue;
        return { packageRoot, cliEntry: entry, version };
      }
    } catch {
      // Not a usable installed runtime; try the next candidate.
    }
  }
  return undefined;
}

const runtime = ptyAvailable ? auditedRuntime() : undefined;

/**
 * The one prerequisite gate every case runs first. A missing addon or installed
 * audited runtime is an ordinary local skip, unless the run declares that a real
 * Pi host is required: then it fails, so required CI evidence can never be
 * silently green. There is no platform branch here at all.
 */
function nativePrerequisite(t: { skip(message?: string): void }): AuditedRuntime | undefined {
  if (ptyAvailable && runtime !== undefined) return runtime;
  const missing = !ptyAvailable
    ? "the pinned @lydell/node-pty addon is unavailable, so no real PTY child can be owned"
    : `no installed Pi ${expectedPiVersion ?? AUDITED_PI_VERSIONS.join("/")} runtime with the inherited-stdio external-editor launcher${piVersionMismatch === undefined ? "" : ` (${piVersionMismatch})`}`;
  if (process.env.PI_REVIEW_GATE_REQUIRE_PI_HOST === "1") {
    throw new Error(`required native raw-editor host unavailable: ${missing}`);
  }
  t.skip(missing);
  return undefined;
}

// ---------------------------------------------------------------------------
// The configured editors. Both are fixtures this file writes: each records every
// byte it reads from its own stdin, and nothing in this package is loaded by them
// — no preload, no reporter, no bridge, and no framing codec.
// ---------------------------------------------------------------------------

/**
 * The Node recorder for the raw-mode case. It takes stdin into raw mode, snapshots
 * the exact prefill Pi wrote in its prompt file, and only then publishes one
 * complete `ready` record atomically (write-and-rename): until that record lands the
 * driver sends no keystroke and reads no snapshot. It records every byte until the
 * sentinel, replaces Pi's prompt file with the full hex of what it received — a
 * completely printable draft derived from the whole payload — and exits 0.
 */
const NODE_RECORDER = `
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const record = process.env.PRG_RAW_EDITOR_RECORD;
const sink = process.env.PRG_RAW_EDITOR_SINK;
const prefillFile = process.env.PRG_RAW_EDITOR_PREFILL;
const prompt = process.argv[process.argv.length - 1];
const sentinel = process.env.PRG_RAW_EDITOR_SENTINEL;
const prefix = process.env.PRG_RAW_EDITOR_PREFIX;
const log = (entry) => appendFileSync(record, JSON.stringify(entry) + "\\n");
const publish = (entry) => {
  writeFileSync(record + ".tmp", JSON.stringify(entry) + "\\n");
  renameSync(record + ".tmp", record);
};
let bytes = Buffer.alloc(0);
let done = false;
function finish(reason) {
  if (done) return;
  done = true;
  writeFileSync(sink, bytes);
  const hex = bytes.toString("hex");
  writeFileSync(prompt, prefix + hex + "]" + String.fromCharCode(10), "utf8");
  log({ event: "finish", reason, received: bytes.toString("utf8").split(sentinel).join(""), hex });
  process.exit(0);
}
if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") process.stdin.setRawMode(true);
process.stdin.resume();
try {
  writeFileSync(prefillFile, readFileSync(prompt));
} catch {
  writeFileSync(prefillFile, Buffer.alloc(0));
}
// Readiness is published last, in one rename, after the raw-mode reader and the
// prefill snapshot both exist. A reader of this file never sees a half-written
// start record, because nothing appends before the rename.
publish({
  event: "ready",
  pid: process.pid,
  argv: process.argv.slice(1),
  stdinTty: process.stdin.isTTY === true,
  cwd: process.cwd(),
  children: [],
});
process.stdin.on("data", (chunk) => {
  bytes = Buffer.concat([bytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  if (bytes.includes(Buffer.from(sentinel, "utf8"))) finish("sentinel");
});
process.stdin.on("end", () => finish("eof"));
setTimeout(() => finish("timeout"), 25000).unref();
`;

/**
 * The POSIX non-Node recorder: one `python3` process that takes its own terminal
 * into raw mode and reads the bytes straight from it. One process, so there is no
 * helper reader to inherit the terminal or to outlive its parent, and no shell
 * interpolation of any path into generated source. Python is not Node and loads
 * nothing from this package. A terminal it cannot take over is an error the driver
 * reports, never a silent empty capture, and the finish record names the reason the
 * input actually ended on.
 */
const POSIX_RECORDER = String.raw`#!/usr/bin/env python3
import json, os, select, termios, time, tty
from pathlib import Path
import sys

record = Path(os.environ['PRG_RAW_EDITOR_RECORD'])
temporary = record.with_suffix('.tmp')
prompt = Path(sys.argv[-1])
sentinel = os.environ['PRG_RAW_EDITOR_SENTINEL'].encode('ascii')
prefix = os.environ['PRG_RAW_EDITOR_PREFIX']

def publish(entry):
    temporary.write_text(json.dumps(entry) + '\n', encoding='utf-8')
    temporary.replace(record)

if not os.isatty(0):
    publish({'event': 'error', 'reason': 'no-tty'})
    sys.exit(1)

original = termios.tcgetattr(0)
tty.setraw(0)
try:
    Path(os.environ['PRG_RAW_EDITOR_PREFILL']).write_bytes(prompt.read_bytes())
    publish({'event': 'ready', 'pid': os.getpid(), 'argv': sys.argv[1:],
             'stdinTty': True, 'cwd': os.getcwd(), 'children': []})
    data = bytearray()
    reason = 'timeout'
    deadline = time.monotonic() + 25
    while (remaining := deadline - time.monotonic()) > 0:
        if not select.select([0], [], [], remaining)[0]:
            break
        chunk = os.read(0, 65536)
        if not chunk:
            reason = 'eof'
            break
        data.extend(chunk)
        if sentinel in data:
            reason = 'sentinel'
            break
    Path(os.environ['PRG_RAW_EDITOR_SINK']).write_bytes(data)
    hex_bytes = data.hex()
    prompt.write_text(prefix + hex_bytes + ']\n', encoding='utf-8')
    with record.open('a', encoding='utf-8') as output:
        output.write(json.dumps({'event': 'finish', 'reason': reason, 'hex': hex_bytes,
                                 'received': data.decode('utf-8', errors='replace')}) + '\n')
finally:
    termios.tcsetattr(0, termios.TCSANOW, original)
`;

/**
 * The Windows non-Node recorder: Windows PowerShell reading its own console input
 * with `[Console]::ReadKey`, character for character, until the sentinel. PowerShell
 * is not Node and loads nothing from this package. Its sink is written as explicit
 * UTF-8 bytes, so the recorded content is exactly what the console delivered rather
 * than whatever codepage a redirection would have chosen. Like the other recorders
 * it snapshots Pi's prefill and then publishes one complete `ready` record through a
 * single rename, and it returns the full hex of what it read. It names no cmdlet,
 * only the language and direct .NET calls, so its startup never waits on module
 * auto-loading (#1032). Its two fixed startup markers are diagnostic-only appends
 * to the fixture's own witness sidecar; a failure to write one is swallowed, so the
 * witness can never change what the recorder does.
 */
const WINDOWS_RECORDER = String.raw`
$ErrorActionPreference = 'Stop'
$record = $env:PRG_RAW_EDITOR_RECORD
$witness = $env:PRG_RAW_EDITOR_STARTUP_WITNESS
try { [System.IO.File]::AppendAllText($witness, '${STARTUP_WITNESS_PS_ENTERED}' + [Environment]::NewLine) } catch {}
$sink = $env:PRG_RAW_EDITOR_SINK
$prefillFile = $env:PRG_RAW_EDITOR_PREFILL
$sentinel = $env:PRG_RAW_EDITOR_SENTINEL
$prefix = $env:PRG_RAW_EDITOR_PREFIX
$prompt = $args[$args.Count - 1]
$nonce = $args[0]
# Nothing below names a cmdlet: every step is the PowerShell language itself or a
# direct .NET call. Windows PowerShell finds a cmdlet it has not loaded yet through
# module auto-loading, and this fixture's private LOCALAPPDATA never holds a
# module-analysis cache. On a hosted runner, with 157 modules on the module path
# ahead of the built-in ones, that first lookup alone measured about 20 seconds
# before readiness, against the driver's 30-second bound; without it the same
# startup reached readiness in about a third of a second (#1032). The recorder
# reads, snapshots, publishes, and records exactly what it did before.
$utf8 = [System.Text.UTF8Encoding]::new($false)
function Json($value) {
  if ($null -eq $value) { return 'null' }
  if ($value -is [bool]) { if ($value) { return 'true' } else { return 'false' } }
  if ($value -is [int]) { return $value.ToString([System.Globalization.CultureInfo]::InvariantCulture) }
  if ($value -is [string]) {
    # Quote, backslash, controls, and every non-ASCII UTF-16 unit are escaped, so the
    # record is ASCII and a lone surrogate round-trips as its own escape.
    $text = [System.Text.StringBuilder]::new()
    [void]$text.Append([char]34)
    foreach ($unit in $value.ToCharArray()) {
      $code = [int]$unit
      if ($code -eq 34 -or $code -eq 92) { [void]$text.Append([char]92).Append($unit) }
      elseif ($code -lt 32 -or $code -gt 126) { [void]$text.Append('\u').Append($code.ToString('x4')) }
      else { [void]$text.Append($unit) }
    }
    [void]$text.Append([char]34)
    return $text.ToString()
  }
  if ($value -is [System.Collections.IDictionary]) {
    $members = foreach ($key in $value.Keys) { (Json ([string]$key)) + ':' + (Json $value[$key]) }
    return '{' + ($members -join ',') + '}'
  }
  if ($value -is [System.Collections.IEnumerable]) {
    $items = foreach ($item in $value) { Json $item }
    return '[' + ($items -join ',') + ']'
  }
  throw "the recorder cannot encode a $($value.GetType().FullName) as JSON"
}
function W($entry) { [System.IO.File]::AppendAllText($record, (Json $entry) + [string][char]10, $utf8) }
# Nothing writes the record before readiness, so one rename of the complete
# temporary file is the atomic publish; a record already in its place fails startup
# closed (reported through the catch below) instead of being overwritten.
function Publish($entry) {
  [System.IO.File]::WriteAllText($record + '.tmp', (Json $entry) + [string][char]10, $utf8)
  [System.IO.File]::Move($record + '.tmp', $record)
}
$chars = [System.Collections.Generic.List[char]]::new()
try {
  $startupPhase = 'read and snapshot prompt'
  [System.IO.File]::WriteAllBytes($prefillFile, [System.IO.File]::ReadAllBytes($prompt))
  $startupPhase = 'inspect inherited console and cwd'
  $ready = @{ event = 'ready'; pid = $PID; argv = @($args); stdinTty = (-not [Console]::IsInputRedirected); cwd = $PWD.Path; children = @() }
  $startupPhase = 'publish ready record'
  try { [System.IO.File]::AppendAllText($witness, '${STARTUP_WITNESS_PS_BEFORE_READY}' + [Environment]::NewLine) } catch {}
  Publish $ready
} catch {
  $reason = "PowerShell editor startup ($startupPhase): $($_.Exception.Message)"
  [Console]::Error.WriteLine($reason)
  W @{ event = 'error'; reason = $reason }
  exit 1
}
$deadline = [DateTime]::UtcNow.AddSeconds(25)
$reason = 'timeout'
while ([DateTime]::UtcNow -lt $deadline) {
  if ([Console]::KeyAvailable) {
    $key = [Console]::ReadKey($true)
    $chars.Add($key.KeyChar)
    if ((-join $chars).Contains($sentinel)) { $reason = 'sentinel'; break }
  } else { [System.Threading.Thread]::Sleep(10) }
}
$all = (-join $chars)
$bytes = $utf8.GetBytes($all)
[System.IO.File]::WriteAllBytes($sink, $bytes)
$hex = ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
W @{ event = 'finish'; reason = $reason; received = $all.Replace($sentinel, ''); hex = $hex }
[IO.File]::WriteAllText($prompt, $prefix + $hex + ']' + [string][char]10, $utf8)
exit 0
`;

interface EditorFixture {
  /** A shell-safe command relative to the row's workspace, plus its nonce argument. */
  readonly command: string;
  /** The interpreter the shim expands from the environment; absent when the shim is itself the program. */
  readonly executable?: string;
  /** The implementation the shim expands from the environment; never written into shell source. */
  readonly script?: string;
  /** The editor's own newline-delimited JSON witness. */
  readonly record: string;
  /** Every raw byte the editor read from its own stdin, in order. */
  readonly sink: string;
  /** The exact bytes of Pi's prompt file when the editor started. */
  readonly prefill: string;
  /** What the editor program is, for the report. */
  readonly kind: string;
  /** Windows non-Node only: the fixture-owned startup-stage witness sidecar. */
  readonly witness?: string;
}

/**
 * Stage one configured editor. Pi splits its editor command on spaces and hands what
 * is left to the shell, so nothing here puts a filesystem path in front of that shell:
 * the command is a shim in the row's own workspace, named and invoked relative to it,
 * and the interpreter and implementation — which may be anywhere, with any characters
 * — reach the shim as environment variables it expands in quotes, never as text
 * interpolated into generated shell source.
 */
function stageEditor(root: string, workspace: string, kind: "node" | "non-node"): EditorFixture {
  const record = join(root, "editor-record.jsonl");
  const sink = join(root, "editor-sink.bin");
  const prefill = join(root, "editor-prefill.bin");
  // Where the implementations live. Their paths reach the shim only as environment
  // variables, so this directory is free to carry spaces and shell metacharacters.
  const bin = join(root, "editor bin");
  mkdirSync(bin, { recursive: true });
  let executable: string | undefined;
  let script: string | undefined;
  let witness: string | undefined;
  let shim: string;
  if (kind === "node") {
    executable = process.execPath;
    script = join(bin, "node-recorder.mjs");
    writeFileSync(script, NODE_RECORDER, "utf8");
    shim = process.platform === "win32" ? "prg-node-editor.cmd" : "prg-node-editor";
    writeFileSync(join(workspace, shim), process.platform === "win32"
      ? `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%PRG_RAW_EDITOR_EXE%" "%PRG_RAW_EDITOR_SCRIPT%" %*\r\n`
      : `#!/bin/sh\nexec "$PRG_RAW_EDITOR_EXE" "$PRG_RAW_EDITOR_SCRIPT" "$@"\n`, "utf8");
  } else if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    assert.ok(systemRoot !== undefined && systemRoot !== "", "the native Windows case needs SystemRoot to locate PowerShell");
    const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    assert.ok(existsSync(powershell), `the native Windows case needs the OS console reader at ${powershell}`);
    executable = powershell;
    script = join(bin, "powershell-recorder.ps1");
    writeFileSync(script, WINDOWS_RECORDER, "utf8");
    shim = "prg-console-editor.cmd";
    // Diagnostic-only startup witnesses (#833): fixed markers into the fixture's
    // own sidecar, so a readiness timeout can report how far the real startup got.
    // Each marker write is a redirection failure silenced by the block's 2>nul, so
    // an unwritable witness never prints a cmd error onto the inherited console the
    // evidence observes. The captured line is the cmd-observed status of the
    // PowerShell launch (cmd reports a status even if PowerShell never started) and
    // preserves the shim's original exit-code propagation exactly; nothing here
    // redirects the editor's console or starts an extra process.
    witness = join(root, "editor-startup-witness.log");
    writeFileSync(join(workspace, shim),
      `@echo off\r\nsetlocal DisableDelayedExpansion\r\n`
      + `(>>"%PRG_RAW_EDITOR_STARTUP_WITNESS%" echo ${STARTUP_WITNESS_CMD}) 2>nul\r\n`
      + `"%PRG_RAW_EDITOR_EXE%" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%PRG_RAW_EDITOR_SCRIPT%" %*\r\n`
      + `set "PRG_RAW_EDITOR_PS_EXIT=%ERRORLEVEL%"\r\n`
      + `(>>"%PRG_RAW_EDITOR_STARTUP_WITNESS%" echo cmd-observed-powershell-status=%PRG_RAW_EDITOR_PS_EXIT%) 2>nul\r\n`
      + `exit /b %PRG_RAW_EDITOR_PS_EXIT%\r\n`,
      "utf8");
  } else {
    shim = "prg-console-editor";
    writeFileSync(join(workspace, shim), POSIX_RECORDER, "utf8");
  }
  if (process.platform !== "win32") chmodSync(join(workspace, shim), 0o755);
  const command = process.platform === "win32" ? `.\\${shim}` : `./${shim}`;
  return {
    command, record, sink, prefill, kind,
    ...(executable === undefined ? {} : { executable }),
    ...(script === undefined ? {} : { script }),
    ...(witness === undefined ? {} : { witness }),
  };
}

// ---------------------------------------------------------------------------
// One owned fixture: staged candidate package, private HOME/agent/temp, and the
// production InstanceManager over the pinned real PTY.
// ---------------------------------------------------------------------------

/** One real handle the production default factory returned, with its own exit. */
interface OwnedHandle {
  readonly descriptor: InstanceSpawnDescriptor;
  readonly pty: InstancePty;
  exit?: { exitCode: number; signal?: number };
}

/**
 * A registrar in the production shape. Its bootstrap socket path is inside the
 * fixture root and is never connected to: the external-editor action is
 * independent of broker readiness, exactly as it is in production.
 */
class FixtureRegistrar implements StatusRegistrar {
  readonly releases: string[] = [];

  constructor(private readonly socketDirectory: () => string) {}

  register(instanceId: string, _handlers: InstanceStatusHandlers): InstanceStatusRegistration {
    return {
      bootstrap: {
        version: 1,
        socketPath: join(this.socketDirectory(), `host-${instanceId}.sock`),
        token: randomBytes(32).toString("hex"),
        instanceId,
        generation: randomUUID(),
      },
      release: () => { this.releases.push(instanceId); },
    };
  }
}

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  /** The child's only TMPDIR/TEMP/TMP, so Pi's prompt directory stays private. */
  readonly temp: string;
  readonly handles: OwnedHandle[];
  /** The native factory was entered but did not establish an exit observer. */
  ptyLaunchUnconfirmed?: boolean;
  /** Written into every editor command; identifies a live editor process. */
  readonly nonce: string;
  /** Staged after the cleanup was registered; absent if staging itself failed. */
  editor?: EditorFixture;
  /** Constructed after every other setup step; absent if setup failed earlier. */
  manager?: InstanceManager;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What the OS itself reports about a live pid, so a pid alone never authorizes a signal. */
/**
 * The pids this fixture's own record file positively identifies: the editor and the
 * helper readers it started. Read defensively — a half-written line is not a record —
 * and read by the teardown itself, so settlement never depends on how far the test
 * body got.
 */
function ownedProcessesOf(recordPath: string): { pid: number; children: number[] } | undefined {
  let text: string;
  try {
    text = readFileSync(recordPath, "utf8");
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.event !== "ready") continue;
    const pid = Number(entry.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const children = Array.isArray(entry.children)
      ? entry.children.map(Number).filter((child) => Number.isSafeInteger(child) && child > 0 && child !== pid)
      : [];
    return { pid, children };
  }
  return undefined;
}

/**
 * Every live pid whose command carries this fixture's nonce as one of its own
 * arguments, read from the OS process table. Settlement therefore does not wait on the
 * editor ever publishing anything: a process this fixture started is found whether or
 * not it got far enough to say so. On Windows the nonce arrives through the environment
 * so the inspector's own command line cannot match itself.
 */
function noncePids(nonce: string): number[] {
  const options = { encoding: "utf8", timeout: 10_000, maxBuffer: 4 * 1024 * 1024 } as const;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    assert.ok(systemRoot !== undefined && systemRoot !== "", "the process inventory locates PowerShell through SystemRoot");
    const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const out = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      String.raw`$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -split '\s+') -ccontains $env:PRG_CLEANUP_NONCE } | ForEach-Object { $_.ProcessId }`],
    { ...options, windowsHide: true, env: { ...process.env, PRG_CLEANUP_NONCE: nonce } });
    return out.split(/\s+/).map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  }
  return execFileSync("ps", ["-axww", "-o", "pid=,args="], options).split("\n").flatMap((line) => {
    const [pid, ...args] = line.trim().split(/\s+/);
    return args.includes(nonce) && /^\d+$/.test(pid ?? "") && Number(pid) > 0 ? [Number(pid)] : [];
  });
}

/**
 * Confirm that every process this fixture's nonce names has exited before the root is
 * removed. It never signals: a numeric pid is not an identity that stays bound to the
 * process it was read from, so a pid that exits and is reused between an inventory and
 * a signal would hand the signal to an unrelated process. Settlement instead relies on
 * the editor's own bounded exit (every recorder ends itself within
 * EDITOR_SELF_EXIT_MS) and on the row's PTY having been shut down first. A process
 * still named by the nonce after the wait, or a live pid the record claims that the
 * nonce does not name, is reported, which retains the root instead of deleting around a
 * survivor.
 */
async function settleEditorProcesses(
  fixture: Fixture,
  unsettled: string[],
  waitMs = EDITOR_SELF_EXIT_MS + SETTLE_MS,
): Promise<void> {
  const editor = fixture.editor;
  if (editor === undefined) return;
  const inventory = (): Set<number> | undefined => {
    try {
      return new Set(noncePids(fixture.nonce));
    } catch (error) {
      unsettled.push(`could not inventory fixture editor processes: ${String(error)}`);
      return undefined;
    }
  };
  // Every observation is fresh: an exiting editor can drop out of the process table
  // while its pid still answers a liveness probe, so no single snapshot is final.
  const deadline = performance.now() + waitMs;
  for (;;) {
    const pids = inventory();
    if (pids === undefined) return;
    const reported = ownedProcessesOf(editor.record)?.pid;
    const unverified = reported !== undefined && !pids.has(reported) && alive(reported)
      ? reported : undefined;
    if (pids.size === 0 && unverified === undefined) return;
    if (performance.now() >= deadline) {
      if (unverified !== undefined) {
        unsettled.push(`live pid ${unverified} is not verifiably this fixture's editor; it was not signaled`);
      }
      for (const pid of pids) {
        unsettled.push(`fixture editor process ${pid} did not exit within ${waitMs}ms; it was not signaled`);
      }
      return;
    }
    await delay(100);
  }
}
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() > deadline) return false;
    await delay(25);
  }
}


/** One path spelling compared against another, as the OS resolves them. */
function sameDirectory(left: string, right: string): boolean {
  try {
    const a = realpathSync.native(left);
    const b = realpathSync.native(right);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

/**
 * Stage this working tree's compiled extension as the candidate package root the
 * production launch path requires, so the child loads THIS tree's real reporter,
 * gate extension, and session-host preload — never an installed copy.
 */
function stageCandidatePackage(root: string): string {
  const projectRoot = join(__dirname, "..", "..");
  const compiledSrc = join(__dirname, "..", "src"); // dist-test/src, beside dist-test/tests
  const candidate = join(root, "candidate");
  mkdirSync(join(candidate, "dist"), { recursive: true });
  cpSync(compiledSrc, join(candidate, "dist", "src"), { recursive: true });
  cpSync(join(projectRoot, "package.json"), join(candidate, "package.json"));
  cpSync(join(projectRoot, "scripts"), join(candidate, "scripts"), { recursive: true });
  for (const required of ["index.js", join("session-host", "reporter.js"), join("session-host", "bootstrap-preload.js")]) {
    assert.ok(existsSync(join(candidate, "dist", "src", required)),
      `the staged candidate package is missing its compiled ${required}`);
  }
  return candidate;
}

/**
 * The child's environment: an explicit allowlist, never the ambient one, so no
 * live agent directory, credential, host role marker, or inherited NODE_OPTIONS
 * can change what the real Pi process does. Its only temporary directory and its
 * only Pi agent/conversation root are inside the fixture.
 */
function childEnvironment(runtime: AuditedRuntime, roots: {
  readonly home: string;
  readonly agentDir: string;
  readonly sessions: string;
}, editor: EditorFixture, nonce: string): NodeJS.ProcessEnv {
  const projectRoot = realpathSync(join(__dirname, "..", ".."));
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "";
  if (process.platform === "win32") assert.ok(systemRoot !== "", "cmd.exe and the console reader are located through SystemRoot");
  const env: NodeJS.ProcessEnv = {
    // An allowlist, not the ambient PATH. On POSIX the production launcher executes
    // Pi's CLI through its own shebang, so a `#!/usr/bin/env node` entry resolves
    // against this PATH: the running test's own Node leads it, which is the Node the
    // job selected, and /usr/bin and /bin stay available for the editor programs.
    PATH: process.platform === "win32"
      ? [join(systemRoot, "System32"), systemRoot].join(delimiter)
      : [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
    HOME: roots.home,
    // Pi appends its prompt path to the editor command unquoted, so this one path is
    // kept out of the shell's way entirely: relative to the child's working directory
    // (the row's workspace), it is the same private directory, and the inherited shell
    // only ever sees `tmp\pi-editor-XXXX\prompt.md`.
    TEMP: "tmp",
    TMP: "tmp",
    TMPDIR: "tmp",
    TERM: "xterm-256color",
    // The staged extension resolves its own runtime dependencies from here, and the
    // installed Pi package keeps its own beside it.
    NODE_PATH: [join(projectRoot, "node_modules"), join(runtime.packageRoot, "node_modules")].join(delimiter),
    PI_CODING_AGENT_DIR: roots.agentDir,
    PI_CODING_AGENT_SESSION_DIR: roots.sessions,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    // The editor Pi actually reads: VISUAL wins over EDITOR, and a settings value
    // would win over both, so the synthetic agent root configures neither.
    // The nonce is the command's one argument: it is Pi's editor argument, it lands
    // in the editor's own argv, and it is what identifies the live process later.
    VISUAL: `${editor.command} ${nonce}`,
    EDITOR: `${editor.command} ${nonce}`,
    PRG_RAW_EDITOR_RECORD: editor.record,
    PRG_RAW_EDITOR_SINK: editor.sink,
    PRG_RAW_EDITOR_PREFILL: editor.prefill,
    PRG_RAW_EDITOR_SENTINEL: SENTINEL,
    PRG_RAW_EDITOR_PREFIX: EDITED_PREFIX,
  };
  // The shim expands these in its own quotes, so no absolute path is ever parsed as
  // shell syntax by the command Pi builds.
  if (editor.executable !== undefined) env.PRG_RAW_EDITOR_EXE = editor.executable;
  if (editor.script !== undefined) env.PRG_RAW_EDITOR_SCRIPT = editor.script;
  // Present only for the Windows non-Node editor; its shim expands it in quotes.
  if (editor.witness !== undefined) env.PRG_RAW_EDITOR_STARTUP_WITNESS = editor.witness;
  if (process.platform === "win32") {
    env.SystemRoot = systemRoot;
    env.WINDIR = systemRoot;
    env.COMSPEC = join(systemRoot, "System32", "cmd.exe");
    env.PATHEXT = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
    env.USERPROFILE = roots.home;
    env.APPDATA = join(roots.home, "AppData", "Roaming");
    env.LOCALAPPDATA = join(roots.home, "AppData", "Local");
  }
  return env;
}

/**
 * Allocate one case's owned fixture and register its single cleanup before
 * anything else can fail, so a setup fault never strands a root or a child.
 */
function createFixture(t: TestContext, runtime: AuditedRuntime, kind: "node" | "non-node"): Fixture {
  // A retained base: this fixture removes its own root only after settlement is
  // confirmed, and a retained one must never sit inside a runner-owned root.
  const root = mkdtempSync(join(retainedFixtureBase(), "prg-native-raw-editor-"));
  const rootReceipt = lstatSync(root, { bigint: true });
  const sockets = join(root, "sockets");
  const fixture: Fixture = {
    root,
    workspace: join(root, "workspace"),
    temp: join(root, "workspace", "tmp"),
    handles: [],
    nonce: randomUUID(),
  };
  // The one cleanup is registered the instant the root exists, and from its point of
  // view every later step is optional: a fault in staging the editor, in the
  // directory or configuration writes below, or in the manager constructor still
  // settles the root this call created.
  t.after(() => disposeFixture(t, fixture, rootReceipt));
  for (const directory of [join(root, "home"), join(root, "agent"), fixture.workspace, fixture.temp,
    join(root, "sessions"), sockets]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(join(root, "agent", "review-gate.json"), JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: {},
    execution: { workerResources: {}, routes: { execute: [], research: [] } },
  }, null, 2));
  // A disposable fake HOME under a real user profile would otherwise make Pi gate
  // every owned workspace behind its interactive project-trust prompt. Denying
  // project trust in this synthetic agent root keeps the child hermetic, and it
  // never trusts or loads a real user's configuration.
  writeFileSync(join(root, "agent", "settings.json"), JSON.stringify({ defaultProjectTrust: "never", radiusIntroShown: true }, null, 2));
  const editor = stageEditor(root, fixture.workspace, kind);
  fixture.editor = editor;
  const defaultFactory = createDefaultPtyFactory();
  // The native agent registry admits its agent directory at construction, so every
  // fixture directory above exists before the production manager is built.
  fixture.manager = new InstanceManager({
    packageRoot: stageCandidatePackage(root),
    piExecutable: runtime.cliEntry,
    statusRegistrar: new FixtureRegistrar(() => sockets),
    env: childEnvironment(runtime, {
      home: join(root, "home"),
      agentDir: join(root, "agent"),
      sessions: join(root, "sessions"),
    }, editor, fixture.nonce),
    // Offline and toolless: this evidence needs no model, provider, or tool call.
    args: ["--offline", "--no-context-files", "--no-themes", "--no-tools"],
    cols: 100,
    rows: 30,
    // The production default factory (the pinned real addon, bundled ConPTY on
    // Windows) spawns the child; this wrapper only records the exact handle and
    // witnesses its own exit, so teardown settles on facts it owns.
    ptyFactory: (descriptor) => {
      fixture.ptyLaunchUnconfirmed = true;
      const pty = defaultFactory(descriptor);
      const handle: OwnedHandle = { descriptor, pty };
      fixture.handles.push(handle);
      pty.onExit((event) => {
        handle.exit = { exitCode: event.exitCode, ...(event.signal === undefined ? {} : { signal: event.signal }) };
      });
      fixture.ptyLaunchUnconfirmed = false;
      return pty;
    },
  });
  return fixture;
}

/** The fixture's only cleanup: settle every owned process, then remove the root. */
async function disposeFixture(t: TestContext, fixture: Fixture, rootReceipt: BigIntStats): Promise<void> {
  const unsettled: string[] = [];
  if (fixture.ptyLaunchUnconfirmed) {
    unsettled.push("the PTY launch did not establish an exit observer; native settlement is unconfirmed");
  }
  const manager = fixture.manager;
  if (manager !== undefined) {
    try {
      const result = await manager.shutdown({ graceMs: 3_000, killMs: 5_000 });
      if (result.remainingIds.length > 0) {
        unsettled.push(`the manager's stop ladder left rows whose child never confirmed exit: ${result.remainingIds.join(", ")}`);
      }
      if (result.forcedIds.length > 0) t.diagnostic(`forced stop on rows: ${result.forcedIds.join(", ")}`);
    } catch (error) {
      unsettled.push(`manager shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await manager.dispose();
    } catch (error) {
      unsettled.push(`manager dispose failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Every real handle this fixture created must report its own exit event.
  for (const handle of fixture.handles) {
    if (!await waitUntil(() => handle.exit !== undefined, SETTLE_MS)) {
      unsettled.push(`owned PTY handle ${String(handle.pty.pid)} never reported an exit event`);
    }
  }
  // The editor and anything it started are settled here, from the record file the
  // editor wrote, whatever the test body did or asserted.
  await settleEditorProcesses(fixture, unsettled);

  let identityConfirmed = false;
  try {
    const current = lstatSync(fixture.root, { bigint: true });
    identityConfirmed = !current.isSymbolicLink() && current.isDirectory()
      && current.dev === rootReceipt.dev && current.ino === rootReceipt.ino
      && realpathSync(fixture.root) === fixture.root;
  } catch {
    identityConfirmed = false;
  }
  if (!identityConfirmed) unsettled.push(`the fixture root changed identity or canonical path: ${fixture.root}`);
  if (unsettled.length === 0) {
    try {
      rmSync(fixture.root, { recursive: true, force: false });
    } catch (error) {
      unsettled.push(`removing the fixture root failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (unsettled.length > 0) {
    const retained = existsSync(fixture.root) ? fixture.root : "(already removed)";
    for (const line of unsettled) {
      t.diagnostic(`fixture cleanup: ${line}`);
      process.stderr.write(`native raw-editor fixture cleanup (${t.name}): ${line}\n`);
    }
    throw new Error(`native raw-editor fixture cleanup failed; retained ${retained}:\n${unsettled.join("\n")}`);
  }
}

// ---------------------------------------------------------------------------
// Frame observation on the row's own terminal surface.
// ---------------------------------------------------------------------------

const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\u0007\u001b]*(?:\u0007|\x1b\\)|\x1b[@-Z\\-_]/g;

/** The row's drawn text, SGR-free, one line per terminal row. */
function drawnText(manager: InstanceManager, id: string): string {
  const surface = manager.surface(id);
  assert.ok(surface !== undefined, "the hosted row owns a terminal surface");
  return surface.frame().lines.map((line) => line.replace(ANSI_PATTERN, "").replace(/\s+$/, "")).join("\n");
}

/** The same rows joined, so a viewport soft-wrap can never hide a match. */
function drawnRun(manager: InstanceManager, id: string): string {
  return drawnText(manager, id).replace(/\n/g, "");
}

/**
 * Wait until the needle appears on the row's surface. The search runs over the rows
 * joined, so a returned draft longer than the terminal's width is matched as the one
 * line it is rather than as whatever the viewport happened to wrap.
 */
async function untilDrawn(manager: InstanceManager, id: string, needle: string, what: string, ms = STEP_MS): Promise<string> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (drawnRun(manager, id).includes(needle)) return drawnText(manager, id);
    assert.ok(Date.now() < deadline, `timed out after ${ms}ms waiting for ${what}; the row's surface held:\n${drawnText(manager, id)}`);
    await delay(25);
  }
}

/** The editor's own witness, read from the files the fixture created for it. */
interface EditorWitness {
  readonly pid: number;
  readonly argv: readonly string[];
  readonly stdinTty: boolean;
  readonly cwd: string;
  /** The helper readers the editor itself started, as it reported them. */
  readonly children: readonly number[];
  readonly prefill: Buffer;
  readonly finish?: { reason: string; received: string; hex: string };
}

/**
 * How one readiness-record read actually ended, so the timeout diagnostic
 * describes the same read as the poll whose failure it reports: `missing` only
 * for ENOENT, `empty` for a successful empty read, and `unreadable` for any
 * other read failure — an inaccessible path is never reported as missing.
 */
type RecordReadState = "missing" | "empty" | "present" | "unreadable";

/**
 * Parse the editor's record defensively. A line that does not parse is a line still
 * being written, not a record, and an `error` event is the editor saying it could not
 * take the terminal it inherited at all.
 */
function parseEditorRecord(editor: EditorFixture): {
  ready?: EditorWitness; error?: string; raw: string; recordRead: RecordReadState;
} {
  let raw = "";
  try {
    raw = readFileSync(editor.record, "utf8");
  } catch (error) {
    return { raw: "", recordRead: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  }
  let ready: EditorWitness | undefined;
  let error: string | undefined;
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.event === "error") error = String(entry.reason ?? "unknown");
    if (entry.event === "ready") {
      ready = {
        pid: Number(entry.pid),
        argv: (entry.argv as readonly string[] | undefined) ?? [],
        stdinTty: entry.stdinTty === true,
        cwd: String(entry.cwd ?? ""),
        children: Array.isArray(entry.children) ? entry.children.map(Number) : [],
        prefill: existsSync(editor.prefill) ? readFileSync(editor.prefill) : Buffer.alloc(0),
      };
    }
    if (entry.event === "finish" && ready !== undefined) {
      ready = { ...ready, finish: { reason: String(entry.reason), received: String(entry.received), hex: String(entry.hex ?? "") } };
    }
  }
  return { ...(ready === undefined ? {} : { ready }), ...(error === undefined ? {} : { error }), raw, recordRead: raw === "" ? "empty" : "present" };
}

/**
 * Bounded startup-stage evidence appended to the Windows non-Node readiness timeout
 * (#833 diagnostics): the readiness record's state exactly as the failed poll read
 * it (missing, present-but-empty, present, or unreadable — never re-read, so a late
 * publish cannot make one assertion describe two snapshots), and the fixed markers
 * the fixture's own startup-witness sidecar holds. Diagnostic only — a missing or
 * unwritable witness means the reached stage is unconfirmed, never proof that the
 * shim or PowerShell did not run, and never an identity for a spawn or a permission.
 * A successful run never calls this and gains no output.
 */
function startupStageEvidence(editor: EditorFixture, recordRead: RecordReadState): string {
  if (process.platform !== "win32" || editor.kind !== "non-node" || editor.witness === undefined) return "";
  const recordState = recordRead === "empty" ? "present but empty"
    : recordRead === "unreadable" ? "unreadable or inaccessible, so its presence is unconfirmed"
    : recordRead;
  let witness: string;
  try {
    const fd = openSync(editor.witness, "r");
    try {
      const buffer = Buffer.alloc(STARTUP_WITNESS_MAX_BYTES);
      const read = readSync(fd, buffer, 0, STARTUP_WITNESS_MAX_BYTES, 0);
      witness = `held ${JSON.stringify(buffer.subarray(0, read).toString("utf8"))}`
        + (read === STARTUP_WITNESS_MAX_BYTES ? ` (bounded at ${STARTUP_WITNESS_MAX_BYTES} bytes)` : "");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    witness = `could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown"}), so which stage was reached is unconfirmed`;
  }
  return `Startup witness ${editor.witness}: the readiness record was ${recordState} as of the failed readiness poll; the witness ${witness}. `
    + `Fixed markers, in order: ${STARTUP_WITNESS_CMD}, ${STARTUP_WITNESS_PS_ENTERED}, ${STARTUP_WITNESS_PS_BEFORE_READY}, then a cmd-observed-powershell-status=<code> line. `
    + `A marker present proves that stage was reached; a marker absent means that stage is unconfirmed, not that it did not run.\n`;
}

/**
 * The editor is ready only when it has published its one complete record: raw mode
 * installed, Pi's prefill snapshotted, and its reader running. No keystroke is sent
 * and no snapshot is read before that, so a correct run can never race the editor's
 * own startup.
 */
async function untilEditorReady(editor: EditorFixture, ms: number, rowText: () => string): Promise<EditorWitness> {
  const deadline = Date.now() + ms;
  for (;;) {
    const parsed = parseEditorRecord(editor);
    if (parsed.error !== undefined) {
      assert.fail(`the configured editor reported it could not start: ${parsed.error}`);
    }
    if (parsed.ready !== undefined) return parsed.ready;
    if (Date.now() >= deadline) {
      assert.fail(`the configured editor published no complete ready record within ${ms}ms; ${editor.record} held ${JSON.stringify(parsed.raw)}\n`
        + startupStageEvidence(editor, parsed.recordRead)
        + `Last test PTY frame:\n${rowText().slice(-4000)}`);
    }
    await delay(25);
  }
}

/** The editor's own finish, once it has written its sink and named why it stopped. */
async function untilEditorFinished(editor: EditorFixture, ms: number): Promise<EditorWitness & { finish: NonNullable<EditorWitness["finish"]> }> {
  const deadline = Date.now() + ms;
  for (;;) {
    const parsed = parseEditorRecord(editor);
    const witness = parsed.ready;
    if (witness?.finish !== undefined && existsSync(editor.sink)) {
      return { ...witness, finish: witness.finish };
    }
    assert.ok(Date.now() < deadline,
      `the configured editor recorded no finish within ${ms}ms; ${editor.record} held ${JSON.stringify(parsed.raw)}`);
    await delay(25);
  }
}

/** Assert, with the offending text, that no framing bytes appeared anywhere. */
function assertNoFraming(value: string, what: string): void {
  assert.equal(value.includes(FRAMING_TEXT), false,
    `${what} contains ${FRAMING_TEXT} framing text: ${value.slice(0, 400)}`);
}

/**
 * Assert that nothing on this row speaks of an editor handoff. The capability is
 * not configured for this child at all — no host role marker and no extension
 * bridge socket exist — so its own words are part of the evidence that the edit
 * was Pi's, not a handoff's.
 */
function assertNoHandoff(value: string, what: string): void {
  const match = /handoff|handing off|handing off editor|hand off/i.exec(value);
  assert.equal(match, null, `${what} mentions an editor handoff ("${match?.[0]}"): ${value.slice(0, 400)}`);
}

// ---------------------------------------------------------------------------
// The two cases, driven through one shared production path.
// ---------------------------------------------------------------------------

async function driveExternalEditor(t: TestContext, kind: "node" | "non-node", payload: Buffer): Promise<void> {
  const runtime = nativePrerequisite(t);
  if (runtime === undefined) return;
  const fixture = createFixture(t, runtime, kind);
  const editor = fixture.editor;
  const manager = fixture.manager;
  assert.ok(editor !== undefined && manager !== undefined,
    "the fixture stages its editor and its production InstanceManager before any input");
  const id = await manager.create({ workspace: fixture.workspace });

  // 1. The real Pi row is up and owns its own terminal.
  const opened = await untilDrawn(manager, id, EDITOR_RULE, "the real Pi row drew its own editor frame");
  // The launch path handed this child exactly one extension — the staged candidate
  // package — so Pi's own silence is the proof that this tree's compiled extension
  // and preload loaded rather than an installed copy's.
  assert.equal(/failed to load extension/i.test(opened), false,
    `the real Pi row could not load the candidate extension:\n${opened}`);
  assertNoFraming(drawnText(manager, id), "the row's surface before any editor");

  // 2. An ordinary draft, typed through the same owner-input seam a local keystroke
  //    uses, lands in Pi's own editor.
  const draft = "PRG933-draft";
  manager.write(id, draft);
  await untilDrawn(manager, id, draft, "Pi's editor shows the raw draft the host typed");

  // 3. Ctrl+G through that same seam is Pi's own external-editor action.
  manager.write(id, CTRL_G);
  await untilDrawn(manager, id, "Launching external editor", "Pi reports its own external-editor launch");
  assertNoHandoff(drawnText(manager, id), "the row's surface as Pi launches its external editor");
  // Nothing is typed at the editor, and nothing of its own is read, until it has
  // published its one complete readiness record.
  const witness = await untilEditorReady(editor, EDITOR_MS, () => drawnText(manager, id));
  assert.ok(Number.isSafeInteger(witness.pid) && witness.pid > 0, "the configured editor reported its own process id");
  assert.equal(witness.stdinTty, true, "the configured editor's own stdin is a real terminal");

  // Pi appended its own prompt path to the configured command — workspace-relative,
  // because that is what the inherited shell is handed — inside the child's private
  // temporary directory, and prefilled it with the exact draft.
  const promptPath = witness.argv[witness.argv.length - 1] ?? "";
  // Both sides go through the OS's own final-path resolution: an editor can report
  // its cwd in long form while the fixture's TEMP is an 8.3 short spelling of the
  // same directory (as on hosted Windows runners), and the JS realpath keeps both.
  const promptAbsolute = resolve(witness.cwd, promptPath);
  assert.match(relative(realpathSync.native(fixture.temp),
    join(realpathSync.native(dirname(promptAbsolute)), basename(promptAbsolute))),
    /^pi-editor-[^/\\]+[/\\]prompt\.md$/,
    `the launcher's prompt file is confined to the fixture's private TMPDIR: ${promptPath} as seen from ${witness.cwd}`);
  assert.equal(witness.prefill.toString("utf8"), draft, "Pi's launcher prefilled the exact draft into its prompt file");
  assert.ok(sameDirectory(witness.cwd, fixture.workspace),
    `the editor inherits the row's own workspace as its working directory: ${witness.cwd}`);

  // 4. The keystrokes the host now writes are the editor's own input, byte for byte.
  manager.write(id, payload);
  const finished = await untilEditorFinished(editor, EDITOR_MS);
  const received = readFileSync(editor.sink);
  assert.deepEqual(received, payload,
    `the editor received exactly the raw bytes the host wrote (as text: ${JSON.stringify(received.toString("utf8"))})`);
  assertNoFraming(received.toString("utf8"), "the bytes the editor read");
  assert.equal(finished.finish.reason, "sentinel", "the editor ended on the typed sentinel, not a timeout");
  assert.equal(finished.finish.hex, payload.toString("hex"),
    "the editor's own report of the bytes it read is exactly what the host wrote");
  assertNoFraming(finished.finish.received, "the editor's own report of what it read");
  assert.equal(finished.pid, witness.pid, "the finished editor is the process that reported its start");

  // 5. The edited text returns into Pi's own editor on the row's surface, and
  //    ordinary input still reaches Pi afterwards.
  // The editor returns the full hex of every byte it received: a completely printable
  // draft derived from the whole payload, so the entire edit is checked on the
  // surface rather than only the part of it a terminal can render literally.
  const returned = `${EDITED_PREFIX}${payload.toString("hex")}]`;
  await untilDrawn(manager, id, returned, "Pi's editor shows the complete edit the external editor returned");
  manager.write(id, "-after-edit");
  await untilDrawn(manager, id, "-after-edit", "Pi accepts ordinary input after the editor returns");
  const after = drawnText(manager, id);
  assert.equal(drawnRun(manager, id).includes(returned), true,
    `the whole returned draft stays in Pi's editor\n${after}`);
  assertNoFraming(after, "the row's surface after the editor returned");
  assertNoHandoff(after, "the row's surface after the editor returned");

  // 6. A completed edit leaves nothing behind in the child's private TMPDIR.
  assert.ok(await waitUntil(() => !readdirSync(fixture.temp).some((name) => name.startsWith("pi-editor-")), STEP_MS),
    `Pi never removed its own prompt directory: ${readdirSync(fixture.temp).join(", ")}`);
  t.diagnostic(`editor program: ${editor.kind}; Pi ${runtime.version}; editor pid ${witness.pid}`);
}

test("a hosted Pi row's Ctrl+G editor receives the host's raw bytes and returns its edit to Pi", {
  timeout: 180_000,
}, async (t) => {
  // A raw-mode payload: escape sequences, a Unicode bracketed paste, wide cells,
  // and the sentinel that ends the edit. No framing text appears anywhere in it.
  await driveExternalEditor(t, "node",
    Buffer.from(`PRG933-raw-input a\x1b[200~héllo 933 雪 ✓\x1b[201~b${SENTINEL}`, "utf8"));
});

test("a non-Node editor program receives the hosted row's raw bytes, with no framing text", {
  timeout: 180_000,
}, async (t) => {
  // Printable text, wide cells, and the sentinel: bytes a terminal's line
  // discipline also delivers unchanged, so the claim does not depend on the
  // editor's own runtime. On Windows the recorder is Windows PowerShell's own
  // console reader; on POSIX it is /bin/sh with stty and cat.
  await driveExternalEditor(t, "non-node",
    Buffer.from(`PRG933-raw-bytes héllo 933 雪 ✓ ${SENTINEL}`, "utf8"));
});

/**
 * The teardown contract itself, with real processes and no Pi row: a surviving
 * editor is settled by identity, and a live pid the fixture cannot identify is
 * reported rather than signaled. The two real cases above cannot force this, because
 * taking a row's PTY down closes its editor subtree before teardown ever looks.
 */
test("the fixture's teardown waits for its own editor to exit, never signals by pid, and retains the root for a survivor", {
  timeout: 120_000,
}, async (t) => {
  const root = mkdtempSync(join(retainedFixtureBase(), "prg-native-raw-editor-settle-"));
  const receipt = lstatSync(root, { bigint: true });
  const nonce = randomUUID();
  const record = join(root, "editor-record.jsonl");
  const fixture: Fixture = {
    root,
    workspace: root,
    temp: root,
    handles: [],
    nonce,
    editor: {
      command: "prg-stub-editor", record,
      sink: join(root, "editor-sink.bin"), prefill: join(root, "editor-prefill.bin"), kind: "stub",
    },
  };
  const children: ChildProcess[] = [];
  // This case's own cleanup, and deliberately not the mechanism under test: it settles
  // the processes this case spawned through the child handles it owns, then hands the
  // root to the same fixture teardown the real cases use. It runs whatever the body did,
  // including a failure between spawn and assertion.
  t.after(async () => {
    const survivors: number[] = [];
    for (const child of children) {
      const exited = () => child.exitCode !== null || child.signalCode !== null;
      if (child.pid === undefined || exited()) continue;
      child.kill("SIGKILL");
      if (!await waitUntil(exited, SETTLE_MS)) survivors.push(child.pid);
    }
    assert.deepEqual(survivors, [], `stub children did not exit; retained ${root}`);
    await disposeFixture(t, fixture, receipt);
  });
  /** One real process that outlives its caller, publishing the editor's own record. */
  const start = (argv: readonly string[], exitAfterMs = 60_000): { child: ChildProcess; pid: number } => {
    // A deliberately long command line ahead of the nonce: on a POSIX ps whose width
    // is not unbounded, this is what pushes the nonce past the display limit.
    // Even the negative-case stubs end themselves if the runner never reaches t.after.
    const script = `/* ${"x".repeat(256)} */ setTimeout(() => {}, ${exitAfterMs})`;
    const child = spawn(process.execPath, ["-e", script, ...argv],
      { stdio: "ignore", detached: true, windowsHide: true });
    children.push(child);
    child.on("error", (error) => t.diagnostic(String(error)));
    child.unref();
    writeFileSync(record, JSON.stringify({
      event: "ready", pid: child.pid, argv, stdinTty: true, cwd: root, children: [],
    }) + "\n");
    assert.ok(child.pid !== undefined && alive(child.pid), "the stub editor process is live");
    return { child, pid: child.pid };
  };

  // An editor that ends itself inside the wait is settled without any signal.
  const { child: selfExiting } = start([nonce, join(root, "prompt.md")], 1_500);
  const settled: string[] = [];
  await settleEditorProcesses(fixture, settled, 15_000);
  assert.deepEqual(settled, [], "the teardown confirmed the exit of the process it could identify");
  assert.ok(await waitUntil(() => selfExiting.exitCode !== null || selfExiting.signalCode !== null, SETTLE_MS),
    "the owned editor handle reported exit");
  assert.equal(selfExiting.exitCode, 0, "the fixture's editor exited on its own");

  // One that outlives the wait is reported, which retains the root, and is never
  // signaled: a pid can be reused between an inventory and a kill. The hook above,
  // through the child handle this case owns, is what stops it afterwards.
  const { pid: survivor } = start([nonce, join(root, "prompt.md")]);
  const retained: string[] = [];
  await settleEditorProcesses(fixture, retained, 1_000);
  assert.equal(retained.length, 1, `the survivor was reported, not signaled: ${retained.join("; ")}`);
  assert.ok(retained[0]!.includes(`process ${survivor} did not exit`), retained[0]);
  assert.equal(alive(survivor), true, "the teardown never signals a nonce-named survivor by pid");

  // A live process the record claims but the nonce cannot name is reported, never signaled.
  const { pid: stranger } = start(["somebody-elses-process", join(root, "prompt.md")]);
  const refused: string[] = [];
  await settleEditorProcesses({ ...fixture, nonce: `not-the-${nonce}` }, refused, 1_000);
  assert.equal(refused.length, 1, `the unverifiable pid was reported, not signaled: ${refused.join("; ")}`);
  assert.equal(alive(stranger), true, "a process this fixture cannot identify is left running");
});
