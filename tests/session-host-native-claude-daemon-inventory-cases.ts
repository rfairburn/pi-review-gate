/**
 * #912: Windows exact-image Claude daemon inventory foundation — INACTIVE.
 *
 * Every case injects the platform, the no-follow filesystem, and the
 * exact-image runner, and asserts the closed outcome vocabulary. No Claude
 * binary, provider, credential, network, PowerShell, or real filesystem object
 * is touched, and nothing here claims live Windows behavior. The one case that
 * uses the reviewed System32 PowerShell exact-image runner replaces only its
 * spawn, and asserts that the real helper serves the build check and REFUSES
 * the inventory argv.
 *
 * This is a non-entrypoint support module: its cases are registered by the
 * already-classified tests/session-host-native-windows-claude-version-probe.test
 * suite, which imports it, so the shared Windows coverage manifest needs no new
 * entry for them.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import test from "node:test";

import {
  CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION,
  classifyNativeClaudeAgentsInventory,
  isClaudeDaemonAttachSupportedVersion,
} from "../src/session-host/native-claude-daemon-attach";
import {
  WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS,
  WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS,
  WINDOWS_CLAUDE_DAEMON_INCARNATION_BINDING,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_TIMEOUT_MS,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION,
  WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS,
  WINDOWS_CLAUDE_DAEMON_VERSION_ARGS,
  previewWindowsClaudeDaemonAttachInvocationFixture,
  buildWindowsClaudeDaemonLegEnvironment,
  classifyWindowsNativeClaudeAgentsInventory,
  isWindowsClaudeDaemonInventorySupportedVersion,
  readWindowsClaudeDaemonProcessIncarnation,
  resolveWindowsNativeClaudeDaemonInventory as resolveProductionInventory,
  resolveWindowsNativeClaudeDaemonInventoryFixture as resolveWindowsNativeClaudeDaemonInventory,
  sameWindowsClaudeDaemonProcessIncarnation,
  selectWindowsClaudeDaemonConfig,
  windowsClaudeDaemonDirectoryPath,
  type WindowsClaudeDaemonAttachInvocationResult,
  type WindowsClaudeDaemonFileSystem,
  type WindowsClaudeDaemonImageEvidence,
  type WindowsClaudeDaemonIncarnationTarget,
  type WindowsClaudeDaemonInventoryOutcome,
  type WindowsClaudeDaemonInventoryRequest,
  type WindowsClaudeDaemonLaunchExpectation,
} from "../src/session-host/native-windows-claude-daemon-inventory";
import {
  WINDOWS_CLAUDE_VERSION_ARGS,
  WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES,
  buildWindowsClaudeVersionEnvironment,
  type WindowsDirectVersionRunBounds,
  type WindowsDirectVersionRunKind,
  type WindowsDirectVersionRunReceipt,
  type WindowsExactImageRunSpec,
  type WindowsExactImageVersionRunner,
  type WindowsFileFacts,
  type WindowsFileHandle,
  type WindowsProbeFileSystem,
} from "../src/session-host/native-windows-claude-version-probe";
import { createWindowsClaudeVersionRunner } from "../src/session-host/native-windows-claude-version-runner";

/* ------------------------------------------------------------- fixtures */

const SESSION = "0b6e3c1a-5f2d-4c8e-9a7b-1d2e3f405162";
const OTHER_SESSION = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const SHORT = "7c5dcf5d";
const WIN32 = "win32" as NodeJS.Platform;

const DIR = "C:\\Users\\dev\\AppData\\Local\\Programs\\Claude";
const FILE = `${DIR}\\claude.exe`;
const CWD = DIR;
const ANCESTORS = [
  "C:\\",
  "C:\\Users",
  "C:\\Users\\dev",
  "C:\\Users\\dev\\AppData",
  "C:\\Users\\dev\\AppData\\Local",
  "C:\\Users\\dev\\AppData\\Local\\Programs",
  DIR,
];
const WORKSPACE = "C:\\work\\project";
const CONFIG_DIR = "C:\\Users\\dev\\claude-config";
const CONFIG_FILE = `${CONFIG_DIR}\\.claude.json`;

/** FILETIME-exact (a multiple of 100 ns) so the reviewed runner can render them. */
const MTIME = 1_700_000_000_000_000n;
const CTIME = 1_700_000_000_000_000n;
const BTIME = 1_600_000_000_000_000n;

const IDENTITY = Object.freeze({ dev: 7n, ino: 9001n, size: 8192n, mtimeNs: MTIME, ctimeNs: CTIME });

const SOURCE_ENV: NodeJS.ProcessEnv = Object.freeze({
  SystemRoot: "C:\\Windows",
  SYSTEMDRIVE: "C:",
  windir: "C:\\Windows",
  TEMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
  TMP: "C:\\Users\\dev\\AppData\\Local\\Temp",
  PATH: "C:\\Windows\\System32;C:\\Users\\dev\\evil",
  USERPROFILE: "C:\\Users\\dev",
  USERNAME: "dev",
  HOME: "C:\\Users\\dev",
  ComSpec: "C:\\Windows\\system32\\cmd.exe",
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  ANTHROPIC_API_KEY: "sk-ant-secret-value",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret-value",
  OPENAI_API_KEY: "sk-openai-secret",
  PI_REVIEW_GATE_SETTLEMENT_SECRET: "settlement-secret-value",
  NODE_OPTIONS: "--require evil",
});
const CONFIG_ENV: NodeJS.ProcessEnv = Object.freeze({ ...SOURCE_ENV, CLAUDE_CONFIG_DIR: CONFIG_DIR });

/** A PE32+ AMD64 console image header, large enough for the classifier. */
function pe(): Buffer {
  const bytes = Buffer.alloc(8192);
  const at = 0x80;
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(at, 0x3c);
  bytes.writeUInt32LE(0x00004550, at);
  bytes.writeUInt16LE(0x8664, at + 4);
  bytes.writeUInt16LE(5, at + 6);
  bytes.writeUInt16LE(240, at + 20);
  bytes.writeUInt16LE(0x0022, at + 22);
  bytes.writeUInt16LE(0x20b, at + 24);
  bytes.writeUInt16LE(3, at + 24 + 68);
  return bytes;
}

interface FakeObject {
  kind: WindowsFileFacts["kind"];
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  /** Readable bytes; absent means an all-zero file of `size`. */
  bytes?: Buffer;
  /** Volume the object lives on; the default fake volume is 7. */
  dev?: bigint;
}

const directory = (ino: number): FakeObject =>
  ({ kind: "directory", ino: BigInt(ino), size: 0n, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME });

const targetFile = (size = 8192n, ino = 9001n, bytes: Buffer | undefined = pe()): FakeObject =>
  ({ kind: "file", ino, size, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME, bytes });

const configFile = (size = 3n, ino = 700n): FakeObject =>
  ({ kind: "file", ino, size, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME });

function errno(code: string): Error {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/** A no-follow filesystem of exactly the paths a test declares. */
class FakeFs implements WindowsClaudeDaemonFileSystem {
  readonly objects = new Map<string, FakeObject>();
  readonly lstatCalls: string[] = [];
  readonly openCalls: string[] = [];
  /** Paths whose real path differs: a junction, symlink, or mount point. */
  readonly reparseTargets = new Map<string, string>();
  /** When positive, this many opens return a descriptor whose close throws. */
  closeFailures = 0;
  /** When positive, this many reads never answer. */
  stalledReads = 0;
  /** Descriptors whose close was observed, against opens that were handed out. */
  closesConfirmed = 0;
  opensHandedOut = 0;

  set(path: string, object: FakeObject): void {
    this.objects.set(path, object);
  }

  remove(path: string): void {
    this.objects.delete(path);
  }

  async lstat(path: string): Promise<WindowsFileFacts> {
    this.lstatCalls.push(path);
    const object = this.objects.get(path);
    if (object === undefined) throw errno("ENOENT");
    return {
      kind: object.kind, dev: object.dev ?? 7n, ino: object.ino, size: object.size,
      mtimeNs: object.mtimeNs, ctimeNs: object.ctimeNs, birthtimeNs: object.birthtimeNs,
    };
  }

  async realpath(path: string): Promise<string> {
    const target = this.reparseTargets.get(path);
    if (target !== undefined) return target;
    if (!this.objects.has(path)) throw errno("ENOENT");
    return path;
  }

  async open(path: string): Promise<WindowsFileHandle> {
    this.openCalls.push(path);
    const object = this.objects.get(path);
    if (object === undefined || object.kind !== "file") throw errno("ENOENT");
    const mustFailClose = this.closeFailures > 0;
    if (mustFailClose) this.closeFailures -= 1;
    let closed = false;
    this.opensHandedOut += 1;
    return {
      stat: async () => ({
        kind: object.kind, dev: object.dev ?? 7n, ino: object.ino, size: object.size,
        mtimeNs: object.mtimeNs, ctimeNs: object.ctimeNs, birthtimeNs: object.birthtimeNs,
      }),
      read: async (position: number, length: number) => {
        if (this.stalledReads > 0) {
          this.stalledReads -= 1;
          return await new Promise<Buffer>(() => undefined);   // never answers
        }
        return (object.bytes ?? Buffer.alloc(Number(object.size))).subarray(position, position + length);
      },
      close: async () => {
        if (closed) throw errno("EBADF");
        closed = true;
        if (mustFailClose) throw errno("EIO");
        this.closesConfirmed += 1;
      },
    };
  }
}

/** The filesystem of one fully trusted target with an initialized configuration. */
function trustedFs(): FakeFs {
  const fs = new FakeFs();
  ANCESTORS.forEach((path, index) => fs.set(path, directory(index + 1)));
  fs.set(FILE, targetFile());
  fs.set(CONFIG_DIR, directory(500));
  fs.set(CONFIG_FILE, configFile());
  return fs;
}

/* ------------------------------------------------------------ runner fake */

interface RunCall {
  readonly spec: WindowsExactImageRunSpec;
  readonly bounds: WindowsDirectVersionRunBounds;
  readonly now: () => number;
}

type RunAnswer = (call: RunCall) => WindowsDirectVersionRunReceipt | Promise<WindowsDirectVersionRunReceipt>;

function fakeRunner(answer: RunAnswer, calls: RunCall[] = []): WindowsExactImageVersionRunner {
  const runner: WindowsExactImageVersionRunner = {
    binding: "exact-image-no-fallback",
    run: async (
      spec: WindowsExactImageRunSpec,
      bounds: WindowsDirectVersionRunBounds,
      now: () => number,
    ): Promise<WindowsDirectVersionRunReceipt> => {
      calls.push({ spec, bounds, now });
      return answer({ spec, bounds, now });
    },
  };
  return Object.freeze(runner);
}

type ExitedReceipt = Extract<WindowsDirectVersionRunReceipt, { exactChild: "exited" }>;

function exited(stdout: string, over: Partial<ExitedReceipt> = {}): WindowsDirectVersionRunReceipt {
  return {
    exactChild: "exited",
    launch: "suspended-image-name-matched",
    ownedHandles: "closed",
    kind: "completed",
    stdout,
    outputBytes: Buffer.byteLength(stdout, "utf8"),
    captureCompletedAt: 1_500,
    descendants: "witnessed-empty",
    ...over,
  };
}

const VERSION_STDOUT = "2.1.336 (Claude Code)\r\n";
const INVENTORY_STDOUT = `${JSON.stringify([liveRow()], null, 2)}\n`;

function liveRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pid: 4242,
    id: SHORT,
    cwd: WORKSPACE,
    kind: "background",
    startedAt: 1_796_000_000_000,
    sessionId: SESSION,
    name: "flaky-test-fix",
    status: "idle",
    state: "done",
    ...overrides,
  };
}

function inventory(...rows: unknown[]): string {
  return `${JSON.stringify(rows, null, 2)}\n`;
}

function classify(stdout: string, workspace = WORKSPACE): WindowsClaudeDaemonInventoryOutcome {
  return classifyWindowsNativeClaudeAgentsInventory(stdout, { sessionId: SESSION, workspace });
}

/* ------------------------------------------------------------- resolver */

const START = 1_000;
const DEADLINE = START + WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS;

type Overrides = Partial<WindowsClaudeDaemonInventoryRequest> & { readonly fs?: FakeFs };

function request(overrides: Overrides = {}): WindowsClaudeDaemonInventoryRequest {
  const { fs, ...rest } = overrides;
  return {
    file: FILE,
    identity: IDENTITY,
    env: { ...CONFIG_ENV },
    cwd: CWD,
    sessionId: SESSION,
    workspace: WORKSPACE,
    platform: WIN32,
    clock: () => START,
    ...(fs === undefined ? {} : { fs }),
    ...rest,
  } as WindowsClaudeDaemonInventoryRequest;
}

interface Harness {
  readonly fs: FakeFs;
  readonly calls: RunCall[];
  readonly outcome: WindowsClaudeDaemonInventoryOutcome;
}

/** Which fixture filesystem produced each selection: previewing needs that one. */
const fixtureFileSystems = new WeakMap<WindowsClaudeDaemonInventoryOutcome, FakeFs>();

async function resolveWith(answer: RunAnswer, overrides: Overrides = {}): Promise<Harness> {
  const fs = overrides.fs ?? trustedFs();
  const calls: RunCall[] = [];
  const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
    ...overrides,
    fs,
    runner: fakeRunner(answer, calls),
  }));
  fixtureFileSystems.set(outcome, fs);
  return { fs, calls, outcome };
}

/** Both legs succeed: the build check, then one live Windows row. */
function liveAnswer(answer: (call: RunCall) => WindowsDirectVersionRunReceipt = () => exited(INVENTORY_STDOUT)): RunAnswer {
  return (call) => call.spec.args === WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS
    ? answer(call)
    : exited(VERSION_STDOUT);
}

const liveHarness = (overrides: Overrides = {}): Promise<Harness> => resolveWith(liveAnswer(), overrides);

function expectation(overrides: Partial<WindowsClaudeDaemonLaunchExpectation> = {}): WindowsClaudeDaemonLaunchExpectation {
  return {
    file: FILE,
    identity: IDENTITY,
    cwd: CWD,
    workspace: WORKSPACE,
    sessionId: SESSION,
    env: { ...CONFIG_ENV },
    ...overrides,
  };
}

function render(
  outcome: WindowsClaudeDaemonInventoryOutcome,
  overrides: Partial<WindowsClaudeDaemonLaunchExpectation> = {},
  clock: () => number = () => START,
  fs: WindowsClaudeDaemonFileSystem | undefined = fixtureFileSystems.get(outcome),
): Promise<WindowsClaudeDaemonAttachInvocationResult> {
  return previewWindowsClaudeDaemonAttachInvocationFixture(outcome, { expectation: expectation(overrides), clock, fs });
}

function readIncarnation(
  outcome: WindowsClaudeDaemonInventoryOutcome,
  overrides: Partial<WindowsClaudeDaemonLaunchExpectation> = {},
  clock: () => number = () => START,
  fs: WindowsClaudeDaemonFileSystem | undefined = fixtureFileSystems.get(outcome),
) {
  return readWindowsClaudeDaemonProcessIncarnation(outcome, { expectation: expectation(overrides), clock, fs });
}

/* --------------------------------------------------------------- facts */

test("the Windows floor is the one observed Windows build, independent of the POSIX floor", () => {
  assert.equal(WINDOWS_CLAUDE_DAEMON_INVENTORY_MIN_CLI_VERSION, "2.1.336");
  assert.equal(CLAUDE_DAEMON_ATTACH_MIN_CLI_VERSION, "2.1.334");
  // The POSIX-admitted 2.1.334/2.1.335 builds are NOT admitted on Windows:
  // nothing was observed there, and no parity is claimed for them.
  for (const version of ["2.1.334", "2.1.335"]) {
    assert.equal(isClaudeDaemonAttachSupportedVersion(version), true, `${version} POSIX`);
    assert.equal(isWindowsClaudeDaemonInventorySupportedVersion(version), false, `${version} Windows`);
  }
  for (const version of ["2.1.336", "2.1.337", "2.1.1000", "2.2.0", "3.0.0"]) {
    assert.equal(isWindowsClaudeDaemonInventorySupportedVersion(version), true, version);
  }
  for (const version of ["2.1.336-beta.1", "2.01.336", "2.1.336.1", "", "v2.1.336", undefined, 21336]) {
    assert.equal(isWindowsClaudeDaemonInventorySupportedVersion(version), false, String(version));
  }
});

test("the two fixed argv sets are the only ones the module can name", () => {
  assert.deepEqual(WINDOWS_CLAUDE_DAEMON_VERSION_ARGS, ["--version"]);
  assert.deepEqual(WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS, ["agents", "--json", "--all"]);
  assert.ok(Object.isFrozen(WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS));
  assert.equal(WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS, 1_000);
  assert.equal(WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES, 1024 * 1024);
  assert.equal(WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS, 10_000);
  assert.equal(WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_TIMEOUT_MS, 30_000);
  assert.equal(WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS, 5_000);
});

test("the classifier reads the observed live Windows row and exposes only provider-printed facts", () => {
  // The observed live shape: kind background, status idle, state done, WITH a pid.
  const outcome = classify(inventory(liveRow()));
  assert.equal(outcome.outcome, "exact-live-job");
  if (outcome.outcome !== "exact-live-job") return;
  assert.deepEqual(outcome.selector, { kind: "short-id", value: SHORT });
  assert.equal(outcome.sessionId, SESSION);
  assert.equal(outcome.workspace, WORKSPACE);
  assert.equal(outcome.pid, 4242);
  assert.equal(outcome.providerStatus, "idle");
  assert.equal(outcome.providerState, "done");
  assert.equal("waitingFor" in outcome, false, "no invented waitingFor");
  assert.equal("name" in outcome, false, "the session name is never exposed");
  assert.equal("providerVersion" in outcome, false, "a pure classification proves no build");
  assert.equal("image" in outcome, false, "a pure classification proves no image");
  assert.equal("lifecycle" in outcome, false, "a pure classification proves no lifecycle");
  assert.ok(Object.isFrozen(outcome) && Object.isFrozen(outcome.selector));

  const waiting = classify(inventory(liveRow({ status: "waiting", state: "blocked", waitingFor: "permission prompt" })));
  assert.equal(waiting.outcome, "exact-live-job");
  if (waiting.outcome === "exact-live-job") {
    assert.equal(waiting.waitingFor, "permission prompt");
    assert.equal(waiting.providerState, "blocked");
  }
  // A live pid with a documented status is the live-process evidence, whatever
  // the state string says: the observed live row printed state "done".
  for (const state of ["working", "blocked", "done", "failed", "stopped"]) {
    assert.equal(classify(inventory(liveRow({ state }))).outcome, "exact-live-job", state);
  }
});

test("a PID- and status-less Windows row is ended only for a safely terminal state", () => {
  const ended = { outcome: "no-matching-live-job", reason: "exact-job-not-live" } as const;
  for (const state of ["done", "stopped"]) {
    const row = liveRow({ state });
    delete row.pid;
    delete row.status;
    assert.deepEqual(classify(inventory(row)), ended, state);
  }
  // Observed on Windows: right after background creation the exact row reports
  // state=working with NO pid and NO status, before the image's pid appears.
  // That is never "stopped" and never an ordinary resume. The POSIX resolver's
  // answer differs, so the divergence is deliberate rather than inherited.
  for (const state of ["working", "blocked", "failed"]) {
    const row = liveRow({ state });
    delete row.pid;
    delete row.status;
    assert.deepEqual(classify(inventory(row)), {
      outcome: "unavailable", reason: "job-state-without-process-evidence",
    }, state);
    // The same shape through the reviewed POSIX resolver, on a row written the
    // way a POSIX inventory writes it: the divergence is deliberate, not inherited.
    const posixRow = liveRow({ state, cwd: "/work/project" });
    delete posixRow.pid;
    delete posixRow.status;
    assert.deepEqual(
      classifyNativeClaudeAgentsInventory(inventory(posixRow), { sessionId: SESSION, workspace: "/work/project" }),
      { outcome: "no-matching-live-job", reason: "exact-job-not-live" },
      `the POSIX answer for ${state} stays as reviewed`,
    );
  }
  // Half process evidence is an unknown shape, never a guess in either direction.
  const pidOnly = liveRow();
  delete pidOnly.status;
  assert.deepEqual(classify(inventory(pidOnly)), { outcome: "unavailable", reason: "inventory-unrecognized" });
  const statusOnly = liveRow();
  delete statusOnly.pid;
  assert.deepEqual(classify(inventory(statusOnly)), { outcome: "unavailable", reason: "inventory-unrecognized" });
  const notLiveWithCause = liveRow({ state: "done", waitingFor: "input needed" });
  delete notLiveWithCause.pid;
  delete notLiveWithCause.status;
  assert.deepEqual(classify(inventory(notLiveWithCause)), { outcome: "unavailable", reason: "inventory-unrecognized" });
});

test("Windows workspace case is never folded and a non-Windows target is refused", () => {
  const mismatch = { outcome: "unavailable", reason: "workspace-mismatch" } as const;
  for (const cwd of [
    "c:\\work\\project", "C:\\WORK\\project", "C:\\work\\project\\", "C:\\work\\project\\sub",
    "\\\\server\\share\\project", "C:/work/project", "relative\\project",
  ]) {
    assert.deepEqual(classify(inventory(liveRow({ cwd }))), mismatch, cwd);
  }
  const invalid = { outcome: "unavailable", reason: "invalid-request" } as const;
  // A well-formed Windows path that is simply not this job's workspace is a
  // mismatch; only a path this module could never hold is a malformed request.
  for (const workspace of ["C:\\work\\project\\project", "C:\\work\\other", "D:\\work\\project"]) {
    assert.deepEqual(classify(inventory(liveRow()), workspace), mismatch, workspace);
  }
  for (const workspace of [
    "C:\\work\\project\\", "C:\\work\\.", "C:\\work\\..\\work\\project", "C:\\", "C:", "C:/work/project",
    "\\\\?\\C:\\work", "C:\\work\\con\\x", "C:\\work\\short~1", "C:\\work\\trailing.", "/work/project",
    "", 3, undefined,
  ]) {
    assert.deepEqual(
      classifyWindowsNativeClaudeAgentsInventory(inventory(liveRow()), { sessionId: SESSION, workspace: workspace as string }),
      invalid, String(workspace),
    );
  }
  for (const sessionId of [SESSION.toUpperCase(), SHORT, "", "not-a-uuid"]) {
    assert.deepEqual(
      classifyWindowsNativeClaudeAgentsInventory(inventory(liveRow()), { sessionId, workspace: WORKSPACE }),
      invalid, String(sessionId),
    );
  }
});

test("the shared row contract still refuses an unreadable inventory as a whole", () => {
  const unrecognized = { outcome: "unavailable", reason: "inventory-unrecognized" } as const;
  for (const stdout of ["", "not json", "{}", JSON.stringify({ sessions: [liveRow()] }), "null", "[1]", "[[]]", "[null]"]) {
    assert.deepEqual(classify(stdout), unrecognized, JSON.stringify(stdout));
  }
  const bad: Record<string, unknown>[] = [
    liveRow({ kind: "daemon" }),
    liveRow({ kind: null }),
    liveRow({ sessionId: 42 }),
    liveRow({ id: "7C5DCF5D" }),
    liveRow({ id: "7c5dcf5d0" }),
    liveRow({ cwd: null }),
    liveRow({ state: "running" }),
    liveRow({ status: "shell" }),
    liveRow({ status: "IDLE" }),
    liveRow({ pid: 0 }),
    liveRow({ pid: -5 }),
    liveRow({ pid: 1.5 }),
    liveRow({ pid: "4242" }),
    liveRow({ status: "idle", waitingFor: "permission prompt" }),
    liveRow({ status: "waiting", waitingFor: "something new" }),
  ];
  for (const row of bad) {
    assert.deepEqual(classify(JSON.stringify([row])), unrecognized, JSON.stringify(row));
  }
  // An unattributed row could be the requested session: never absence.
  const unattributed = liveRow({ id: "0000aaaa" });
  delete unattributed.sessionId;
  assert.deepEqual(classify(inventory(unattributed)), { outcome: "unavailable", reason: "unattributed-session" });
  assert.deepEqual(classify(inventory(liveRow(), unattributed)), { outcome: "unavailable", reason: "unattributed-session" });
  // Selector uniqueness is only authoritative over the complete set.
  assert.deepEqual(classify(inventory(liveRow(), liveRow({ sessionId: OTHER_SESSION }))),
    { outcome: "unavailable", reason: "ambiguous-selector" });
  assert.deepEqual(classify(inventory(liveRow(), liveRow({ sessionId: SESSION.toUpperCase() }))),
    { outcome: "unavailable", reason: "ambiguous-session" });
  assert.deepEqual(classify(inventory(liveRow({ sessionId: OTHER_SESSION }))),
    { outcome: "no-matching-live-job", reason: "no-entry" });
  assert.deepEqual(
    classify(inventory({ pid: 11, cwd: WORKSPACE, kind: "interactive", sessionId: SESSION, status: "busy" })),
    { outcome: "unavailable", reason: "session-not-attachable" },
  );
});

/* ------------------------------------------------- configuration binding */

test("the configuration is bound from validated environment names only", () => {
  assert.deepEqual(selectWindowsClaudeDaemonConfig(CONFIG_ENV), {
    basis: "config-dir",
    dir: CONFIG_DIR,
    file: CONFIG_FILE,
    others: [CONFIG_DIR, `${CONFIG_DIR}\\backups`],
  });
  // Observed: the default is %USERPROFILE%\.claude.json unless CLAUDE_CONFIG_DIR
  // is nonempty, so an empty value falls back and never becomes the path.
  assert.deepEqual(selectWindowsClaudeDaemonConfig({ ...SOURCE_ENV, CLAUDE_CONFIG_DIR: "" }), {
    basis: "user-profile",
    dir: "C:\\Users\\dev",
    file: "C:\\Users\\dev\\.claude.json",
    others: ["C:\\Users\\dev", "C:\\Users\\dev\\.claude", "C:\\Users\\dev\\.claude\\backups"],
  });
  // Names are case-insensitive on Windows; conflicting variants are a refusal.
  assert.equal(selectWindowsClaudeDaemonConfig({ ...SOURCE_ENV, claude_config_dir: CONFIG_DIR })?.basis, "config-dir");
  assert.equal(selectWindowsClaudeDaemonConfig({ ...CONFIG_ENV, Claude_Config_Dir: "D:\\other" }), null);
  assert.equal(selectWindowsClaudeDaemonConfig({ ...CONFIG_ENV, CLAUDE_CONFIG_DIR: 7 as unknown as string }), null);
  // HOME is never consulted on Windows.
  assert.equal(selectWindowsClaudeDaemonConfig({ HOME: "C:\\Users\\dev", SystemRoot: "C:\\Windows" }), null);
  assert.equal(selectWindowsClaudeDaemonConfig({ ...SOURCE_ENV, USERPROFILE: undefined }), null, "no USERPROFILE");
  for (const configDir of [
    "relative\\cfg", "C:/work", "\\\\server\\share", "\\\\?\\C:\\work", "C:\\", "C:\\cfg\\", "C:\\cfg\\.",
    "C:\\cfg\\..", "C:\\con\\cfg", "C:\\cfg~1", "C:\\cfg\\nul", "C:\\cfg\\trailing.",
  ]) {
    assert.equal(selectWindowsClaudeDaemonConfig({ ...SOURCE_ENV, CLAUDE_CONFIG_DIR: configDir }), null, configDir);
  }
  assert.equal(windowsClaudeDaemonDirectoryPath("C:\\a"), "C:\\a");
  assert.equal(windowsClaudeDaemonDirectoryPath("C:\\"), null);
  assert.equal(windowsClaudeDaemonDirectoryPath("C:\\a\\b\\"), null);
});

test("each leg's environment is the allowlist plus exactly the configuration name", () => {
  const watch = selectWindowsClaudeDaemonConfig(CONFIG_ENV)!;
  const versionEnv = buildWindowsClaudeDaemonLegEnvironment(CONFIG_ENV, "version", watch);
  const inventoryEnv = buildWindowsClaudeDaemonLegEnvironment(CONFIG_ENV, "inventory", watch);
  assert.ok(versionEnv !== null && inventoryEnv !== null);
  // The build check needs no configuration: it is the reviewed probe block exactly.
  assert.deepEqual({ ...versionEnv }, { ...buildWindowsClaudeVersionEnvironment(CONFIG_ENV) });
  assert.deepEqual({ ...inventoryEnv }, { ...versionEnv, CLAUDE_CONFIG_DIR: CONFIG_DIR });
  assert.equal(versionEnv!.CLAUDE_CONFIG_DIR, undefined, "the build check never sees the configuration path");

  // Nothing outside the allowlist travels: no PATH, no profile names, no secret.
  for (const env of [versionEnv!, inventoryEnv!]) {
    assert.equal(env.PATH, "");
    assert.equal(env.USERNAME, "");
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.PI_REVIEW_GATE_SETTLEMENT_SECRET, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.HOME, undefined);
    assert.equal(env.ComSpec, undefined);
    assert.deepEqual(Object.keys(env).sort(), [
      ...(env.CLAUDE_CONFIG_DIR === undefined ? [] : ["CLAUDE_CONFIG_DIR"]),
      "HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SystemDrive", "SystemRoot",
      "TEMP", "TMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "windir",
    ].sort());
  }
  assert.equal(versionEnv!.USERPROFILE, "", "the build check never carries a profile location");
  assert.equal(inventoryEnv!.USERPROFILE, "", "the config-dir basis never needs a profile");

  // The user-profile basis carries the profile and nothing else new.
  const profileWatch = selectWindowsClaudeDaemonConfig(SOURCE_ENV)!;
  const profileEnv = buildWindowsClaudeDaemonLegEnvironment(SOURCE_ENV, "inventory", profileWatch);
  assert.deepEqual({ ...profileEnv },
    { ...buildWindowsClaudeVersionEnvironment(SOURCE_ENV), USERPROFILE: "C:\\Users\\dev" });
  assert.equal(profileEnv!.CLAUDE_CONFIG_DIR, undefined);

  // Neither hook family's bootstrap marker ever travels, in any casing.
  for (const name of ["PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP", "pi_review_gate_native_review_bootstrap"]) {
    assert.equal(buildWindowsClaudeDaemonLegEnvironment({ ...CONFIG_ENV, [name]: "secret" }, "inventory", watch), null, name);
    assert.equal(buildWindowsClaudeDaemonLegEnvironment({ ...CONFIG_ENV, [name]: "secret" }, "version", watch), null, name);
  }
  // A composition that cannot be bound exactly is a refusal, not a fallback.
  const { SystemRoot: _omitted, ...noSystemRoot } = CONFIG_ENV;
  assert.equal(buildWindowsClaudeDaemonLegEnvironment(noSystemRoot, "version", watch), null);
});

test("config selection and both leg plans leave credential values unread", () => {
  // A value that reports its own read: names are what selection and admission
  // look at, so no credential and no hook secret is ever extracted.
  const unread = { enumerable: true, get: (): never => assert.fail("credential value was read") };
  const source = Object.defineProperty({ ...CONFIG_ENV }, "ANTHROPIC_API_KEY", unread);
  const watch = selectWindowsClaudeDaemonConfig(source);
  assert.ok(watch);
  for (const leg of ["version", "inventory"] as const) {
    assert.ok(buildWindowsClaudeDaemonLegEnvironment(source, leg, watch));
  }
  // The refused hook marker is refused on its NAME: reading it would be the very
  // exposure the rule exists to prevent.
  Object.defineProperty(source, "PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP", unread);
  for (const leg of ["version", "inventory"] as const) {
    assert.equal(buildWindowsClaudeDaemonLegEnvironment(source, leg, watch), null);
  }
});

/* -------------------------------------------------------------- resolver */

test("the resolver runs exactly two fixed legs through the exact-image runner and returns Windows facts", async () => {
  const { fs, calls, outcome } = await liveHarness();
  assert.equal(outcome.outcome, "exact-live-job");
  assert.equal(calls.length, 2);
  const [version, inventoryRun] = calls;
  assert.deepEqual(version!.spec.args, WINDOWS_CLAUDE_VERSION_ARGS);
  assert.deepEqual(inventoryRun!.spec.args, WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS);
  for (const call of calls) {
    assert.equal(call.spec.file, FILE);
    assert.equal(call.spec.cwd, CWD, "the held cwd is the executable's own parent");
    assert.equal(call.bounds.cleanupMs, WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS);
    assert.equal(call.bounds.deadline, DEADLINE, "both legs share one window");
    assert.deepEqual(call.spec.ancestorIdentities.map((entry) => entry.ino),
      ANCESTORS.map((_, index) => BigInt(index + 1)));
    assert.deepEqual(call.spec.cwdIdentity, { dev: 7n, ino: BigInt(ANCESTORS.length), birthtimeNs: BTIME });
    assert.deepEqual(call.spec.image, {
      dev: 7n, ino: 9001n, size: 8192n, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME,
    });
  }
  assert.equal(version!.bounds.maxOutputBytes, WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES);
  assert.equal(inventoryRun!.bounds.maxOutputBytes, WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES);
  assert.equal(version!.spec.env.USERPROFILE, "");
  assert.equal(version!.spec.env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(inventoryRun!.spec.env.CLAUDE_CONFIG_DIR, CONFIG_DIR);
  assert.equal(inventoryRun!.spec.env.PATH, "");

  if (outcome.outcome !== "exact-live-job") return;
  assert.equal(outcome.providerVersion, "2.1.336");
  assert.equal(outcome.pid, 4242);
  assert.equal(outcome.providerStatus, "idle");
  assert.deepEqual(outcome.selector, { kind: "short-id", value: SHORT });
  assert.deepEqual(outcome.image, {
    file: FILE, dev: "7", ino: "9001", size: "8192",
    mtimeNs: String(MTIME), ctimeNs: String(CTIME), birthtimeNs: String(BTIME),
  });
  assert.deepEqual(outcome.lifecycle, {
    launch: "suspended-image-name-matched", exactChild: "exited-clean", ownedHandles: "closed", descendants: "witnessed-empty",
  });
  assert.ok(Object.isFrozen(outcome.lifecycle));

  const ready = await render(outcome);
  assert.equal(ready.status, "fixture-preview");
  if (ready.status !== "fixture-preview") return;
  assert.deepEqual(ready.invocation.args, ["attach", SHORT]);
  assert.equal(ready.invocation.file, FILE);
  assert.equal(ready.invocation.cwd, CWD);
  assert.deepEqual(ready.invocation.env, { ...inventoryRun!.spec.env });
  assert.equal(ready.invocation.config.dir, CONFIG_DIR);
  assert.equal(ready.invocation.config.file, CONFIG_FILE);
  assert.deepEqual(ready.invocation.image, outcome.image);
  assert.ok(Object.isFrozen(ready.invocation.args));

  // The exact image was opened once, and the selected configuration was watched.
  assert.deepEqual(fs.openCalls, [FILE]);
  assert.ok(fs.lstatCalls.includes(CONFIG_FILE));
});

test("the production resolver refuses without a bound inventory context", async () => {
  const fs = trustedFs();
  const calls: RunCall[] = [];
  assert.deepEqual(await resolveProductionInventory(request({ fs, runner: fakeRunner(liveAnswer(), calls) })), {
    outcome: "unavailable", reason: "inventory-context-unproven",
  });
  assert.equal(fs.lstatCalls.length, 0, "nothing is observed against a context it cannot bind");
  assert.equal(fs.openCalls.length, 0);
  assert.equal(calls.length, 0, "no runner is reached");
});

test("no runner, a non-exact-image runner, or a non-Windows host starts nothing and touches nothing", async () => {
  const cases: [Partial<WindowsClaudeDaemonInventoryRequest>, string][] = [
    [{ platform: "linux" }, "unsupported-platform"],
    [{ platform: "darwin" }, "unsupported-platform"],
    [{}, "runner-unavailable"],
    [{ runner: { binding: "pathname-spawn", run: async () => exited(VERSION_STDOUT) } as unknown as WindowsExactImageVersionRunner },
      "runner-unavailable"],
    [{ runner: { binding: "exact-image-no-fallback" } as unknown as WindowsExactImageVersionRunner }, "runner-unavailable"],
  ];
  for (const [overrides, reason] of cases) {
    // A non-Windows host is refused before the filesystem, so it needs no tree.
    const fs = overrides.platform === undefined ? trustedFs() : new FakeFs();
    const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({ ...overrides, fs }));
    assert.deepEqual(outcome, { outcome: "unavailable", reason }, JSON.stringify(Object.keys(overrides)));
    assert.equal(fs.lstatCalls.length, 0, `${reason}: no filesystem access`);
    assert.equal(fs.openCalls.length, 0);
    assert.equal((await render(outcome)).status, "refused");
  }
});

test("an uninitialized configuration spawns nothing, and a changed one mints no attach authority", async () => {
  const uninitialized = { outcome: "unavailable", reason: "config-uninitialized" } as const;
  for (const [name, object] of [
    ["absent", null],
    ["empty", configFile(0n)],
    ["link", { kind: "link", ino: 700n, size: 3n, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME }],
    ["directory", directory(700)],
  ] as const) {
    const fs = trustedFs();
    if (object === null) fs.remove(CONFIG_FILE);
    else fs.set(CONFIG_FILE, object);
    const calls: RunCall[] = [];
    const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
      fs, runner: fakeRunner(() => exited(INVENTORY_STDOUT), calls),
    }));
    assert.deepEqual(outcome, uninitialized, name);
    assert.equal(calls.length, 0, `${name}: nothing runs against an uninitialized configuration`);
  }

  // The inventory leg could initialize a missing configuration, so the original
  // stamp is rechecked before that leg: a change during the build check stops it.
  const fs = trustedFs();
  const mutatedDuringVersion = await resolveWith((call) => {
    if (call.spec.args === WINDOWS_CLAUDE_VERSION_ARGS) {
      fs.set(CONFIG_FILE, configFile(4n, 701n));
      return exited(VERSION_STDOUT);
    }
    return exited(INVENTORY_STDOUT);
  }, { fs });
  assert.deepEqual(mutatedDuringVersion.outcome, { outcome: "unavailable", reason: "config-mutated" });
  assert.deepEqual(mutatedDuringVersion.calls.map((call) => call.spec.args), [WINDOWS_CLAUDE_VERSION_ARGS],
    "the leg that could re-initialize the configuration never runs");
  assert.equal((await render(mutatedDuringVersion.outcome)).status, "refused");

  // A change after the inventory invalidates even a perfect row.
  const fsAfter = trustedFs();
  const mutatedAfterInventory = await resolveWith(liveAnswer((call) => {
    fsAfter.set(CONFIG_DIR, directory(501));
    return exited(INVENTORY_STDOUT);
  }), { fs: fsAfter });
  assert.deepEqual(mutatedAfterInventory.outcome, { outcome: "unavailable", reason: "config-mutated" });
  assert.equal(mutatedAfterInventory.calls.length, 2);
  assert.equal((await render(mutatedAfterInventory.outcome)).status, "refused");
});

test("a mismatched image, workspace, or chain refuses before any attach authority", async () => {
  const cases: Array<readonly [() => Promise<Harness>, string]> = [
    [() => liveHarness({ identity: { ...IDENTITY, ino: 4242n } }), "target-identity-mismatch"],
    [() => liveHarness({ identity: { ...IDENTITY, mtimeNs: 1n } }), "target-identity-mismatch"],
    [() => liveHarness({ identity: { ...IDENTITY, ctimeNs: 0n } }), "invalid-request"],
    [() => liveHarness({ file: "C:\\other\\claude.exe" }), "invalid-request"],
    [() => liveHarness({ cwd: "C:\\Users\\dev" }), "invalid-request"],
    [() => liveHarness({ sessionId: SESSION.toUpperCase() }), "invalid-request"],
    [() => liveHarness({ timeoutMs: WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_TIMEOUT_MS + 1 }), "invalid-request"],
    [() => liveHarness({ env: { ...CONFIG_ENV, PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP: "secret" } }), "invalid-request"],
    [() => liveHarness({ env: { ...CONFIG_ENV, CLAUDE_CONFIG_DIR: "relative\\cfg" } }), "invalid-request"],
    [() => liveHarness({ workspace: "C:\\work\\other" }), "workspace-mismatch"],
    [
      () => {
        const fs = trustedFs();
        fs.set(FILE, targetFile(8_192n, 9001n, Buffer.alloc(8_192))); // A zeroed header: not a PE image.
        return liveHarness({ fs });
      },
      "non-native-executable",
    ],
    [
      () => {
        const fs = trustedFs();
        fs.set(ANCESTORS[4]!, { kind: "link", ino: 5n, size: 0n, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME });
        return liveHarness({ fs });
      },
      "untrusted-path",
    ],
    [
      () => {
        const fs = trustedFs();
        fs.set(FILE, directory(9001));
        return liveHarness({ fs });
      },
      "untrusted-target",
    ],
    [
      () => {
        const fs = trustedFs();
        return resolveWith((call) => {
          if (call.spec.args === WINDOWS_CLAUDE_VERSION_ARGS) fs.set(FILE, targetFile(8192n, 9002n));
          return exited(call.spec.args === WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS ? INVENTORY_STDOUT : VERSION_STDOUT);
        }, { fs });
      },
      "target-changed",
    ],
  ];
  for (const [build, reason] of cases) {
    const local = await build();
    assert.deepEqual(local.outcome, { outcome: "unavailable", reason }, reason);
    assert.equal((await render(local.outcome)).status, "refused", reason);
  }
});

test("an image whose descriptor will not close is a refusal, and nothing runs", async () => {
  const fs = trustedFs();
  fs.closeFailures = 1;
  const outcome = await liveHarness({ fs });
  // The refusal says what is unknown: a descriptor this module acquired is not
  // confirmed closed. Nothing is started, and no clean settlement is claimed.
  assert.deepEqual(outcome.outcome, { outcome: "unavailable", reason: "target-descriptor-unsettled" });
  assert.equal(outcome.calls.length, 0);
  assert.equal((await render(outcome.outcome, {}, () => START, outcome.fs)).status, "refused");
});

test("an unadmitted build never reads the inventory, including the POSIX-admitted 2.1.335", async () => {
  for (const stdout of [
    "2.1.335 (Claude Code)\n", "2.1.334 (Claude Code)\n", "2.1.336-beta.1 (Claude Code)\n", "2.01.336 (Claude Code)\n",
    "2.1.336\n", "2.1.336 (Claude Code) extra\n", " Claude Code 2.1.336\n", "",
  ]) {
    const calls: RunCall[] = [];
    const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
      fs: trustedFs(),
      runner: fakeRunner((call) => exited(
        call.spec.args === WINDOWS_CLAUDE_VERSION_ARGS ? stdout : INVENTORY_STDOUT,
      ), calls),
    }));
    assert.deepEqual(outcome, { outcome: "unavailable", reason: "unverified-build" }, JSON.stringify(stdout));
    assert.deepEqual(calls.map((call) => call.spec.args), [WINDOWS_CLAUDE_VERSION_ARGS], JSON.stringify(stdout));
    assert.equal((await render(outcome)).status, "refused");
  }
  // An admitted build still fails closed on an unreadable inventory.
  const unreadable = await resolveWith(liveAnswer(() => exited(JSON.stringify({ sessions: [liveRow()] }))), { fs: trustedFs() });
  assert.deepEqual(unreadable.outcome, { outcome: "unavailable", reason: "inventory-unrecognized" });
  assert.equal(unreadable.calls.length, 2);
});

test("every build-check answer maps to one closed reason", async () => {
  const cases: Array<readonly [WindowsDirectVersionRunReceipt, string]> = [
    [{ exactChild: "not-created" }, "runner-refused"],
    [{ exactChild: "unsettled" }, "runner-unsettled"],
    [{ exactChild: "spawn-uncertain" }, "runner-unsettled"],
    [{ exactChild: "terminated-before-resume", ownedHandles: "closed", descendants: "witnessed-empty" },
      "version-launch-unverified"],
    [exited("", { kind: "timeout", outputBytes: 0 }), "version-timeout"],
    [exited("", { kind: "oversized", outputBytes: 0 }), "version-oversized"],
    [exited("", { kind: "abnormal-exit", outputBytes: 0 }), "version-abnormal-exit"],
    [exited("", { kind: "output-failed", outputBytes: 0 }), "version-output-failed"],
    [exited(VERSION_STDOUT, { descendants: "unproven" }), "version-teardown-unproven"],
    [exited(VERSION_STDOUT, { captureCompletedAt: DEADLINE }), "version-timeout"],
    [exited(VERSION_STDOUT, { captureCompletedAt: START - 1 }), "version-timeout"],
    [exited(VERSION_STDOUT, { outputBytes: WINDOWS_CLAUDE_VERSION_PROBE_MAX_OUTPUT_BYTES + 1 }), "version-oversized"],
    [exited(VERSION_STDOUT, { outputBytes: 1 }), "version-output-failed"],
  ];
  for (const [receipt, reason] of cases) {
    const calls: RunCall[] = [];
    const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
      fs: trustedFs(),
      runner: fakeRunner(() => receipt, calls),
    }));
    assert.deepEqual(outcome, { outcome: "unavailable", reason }, JSON.stringify(receipt));
    assert.equal((await render(outcome)).status, "refused");
    assert.equal(calls.length, 1, "a failed build check never reaches the inventory leg");
  }
});

test("every inventory-leg answer maps to one closed reason, and an unknown child never attaches", async () => {
  const cases: Array<readonly [WindowsDirectVersionRunReceipt, string]> = [
    [{ exactChild: "not-created" }, "runner-refused"],
    [{ exactChild: "unsettled" }, "runner-unsettled"],
    [{ exactChild: "spawn-uncertain" }, "runner-unsettled"],
    [{ exactChild: "terminated-before-resume", ownedHandles: "closed", descendants: "witnessed-empty" },
      "inventory-launch-unverified"],
    [exited("", { kind: "timeout", outputBytes: 0 }), "inventory-timeout"],
    [exited("", { kind: "oversized", outputBytes: 0 }), "inventory-oversized"],
    [exited("", { kind: "abnormal-exit", outputBytes: 0 }), "inventory-abnormal-exit"],
    [exited("", { kind: "output-failed", outputBytes: 0 }), "inventory-output-failed"],
    [exited(INVENTORY_STDOUT, { descendants: "unproven" }), "inventory-teardown-unproven"],
    [exited(INVENTORY_STDOUT, { captureCompletedAt: DEADLINE }), "inventory-timeout"],
    [exited(INVENTORY_STDOUT, { captureCompletedAt: START - 1 }), "inventory-timeout"],
    [exited(INVENTORY_STDOUT, { outputBytes: WINDOWS_CLAUDE_DAEMON_INVENTORY_MAX_OUTPUT_BYTES + 1 }), "inventory-oversized"],
    [exited(INVENTORY_STDOUT, { outputBytes: 1 }), "inventory-output-failed"],
  ];
  for (const [receipt, reason] of cases) {
    const calls: RunCall[] = [];
    const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
      fs: trustedFs(),
      runner: fakeRunner((call) => (call.spec.args === WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS ? receipt : exited(VERSION_STDOUT)), calls),
    }));
    assert.deepEqual(outcome, { outcome: "unavailable", reason }, JSON.stringify(receipt));
    assert.equal((await render(outcome)).status, "refused");
    assert.equal(calls.length, 2);
  }
  // A malformed or throwing runner answer is an unknown child, never a clean refusal.
  for (const answer of [
    () => ({ exactChild: "exited" } as unknown as WindowsDirectVersionRunReceipt),
    () => null as unknown as WindowsDirectVersionRunReceipt,
    () => { throw new Error("boom"); },
  ]) {
    const calls: RunCall[] = [];
    const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
      fs: trustedFs(),
      runner: fakeRunner(answer, calls),
    }));
    assert.deepEqual(outcome, { outcome: "unavailable", reason: "runner-unsettled" });
    assert.equal((await render(outcome)).status, "refused");
    assert.equal(calls.length, 1, "the second leg never runs after an unknown child");
  }
});

test("a runner kind outside the closed vocabulary is never treated as a completed leg", async () => {
  const calls: RunCall[] = [];
  const runnerKind = "exited-clean" as unknown as WindowsDirectVersionRunKind;
  const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
    fs: trustedFs(),
    runner: fakeRunner(() => exited(VERSION_STDOUT, { kind: runnerKind }), calls),
  }));
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "runner-unsettled" });
  assert.equal(calls.length, 1);
});

test("cancellation is clean before a leg and unknown during one", async () => {
  const controller = new AbortController();
  controller.abort();
  const fs = trustedFs();
  const calls: RunCall[] = [];
  assert.deepEqual(await resolveWindowsNativeClaudeDaemonInventory(request({
    fs, signal: controller.signal, runner: fakeRunner(() => exited(INVENTORY_STDOUT), calls),
  })), { outcome: "unavailable", reason: "aborted" });
  assert.equal(calls.length, 0);
  assert.equal(fs.lstatCalls.length, 0, "a pre-aborted request touches nothing");

  // An abort while a leg is in flight is never reported as a clean cancel.
  const mid = new AbortController();
  const midCalls: RunCall[] = [];
  const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
    fs: trustedFs(),
    signal: mid.signal,
    runner: fakeRunner(async (call) => {
      if (call.spec.args !== WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS) return exited(VERSION_STDOUT);
      mid.abort();
      return await new Promise<WindowsDirectVersionRunReceipt>(() => undefined);
    }, midCalls),
  }));
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "runner-unsettled" });
  assert.equal((await render(outcome)).status, "refused");
  assert.equal(midCalls.length, 2);
});

test("a not-created receipt that finishes decoding past the cleanup budget is unsettled, never a clean no-start", async () => {
  let now = START;
  let reads = 0;
  const calls: RunCall[] = [];
  const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
    fs: trustedFs(),
    clock: () => now,
    runner: fakeRunner(() => ({
      // Decoding runs this accessor synchronously; it outlives the whole
      // window plus its cleanup budget before naming a clean refusal.
      get exactChild(): "not-created" {
        reads += 1;
        now = DEADLINE + WINDOWS_CLAUDE_DAEMON_INVENTORY_CLEANUP_MS + 1;
        return "not-created";
      },
    }) as WindowsDirectVersionRunReceipt, calls),
  }));
  assert.ok(reads >= 1, "the receipt was actually decoded");
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "runner-unsettled" });
  assert.equal((await render(outcome)).status, "refused");
  assert.deepEqual(calls.map((call) => call.spec.args), [WINDOWS_CLAUDE_VERSION_ARGS], "no second leg runs");
});

test("a not-created receipt whose decoding observes a cancellation is unsettled, never a clean no-start", async () => {
  const controller = new AbortController();
  let reads = 0;
  const calls: RunCall[] = [];
  const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({
    fs: trustedFs(),
    signal: controller.signal,
    runner: fakeRunner(() => ({
      // The caller cancels while the receipt is being read.
      get exactChild(): "not-created" {
        reads += 1;
        controller.abort();
        return "not-created";
      },
    }) as WindowsDirectVersionRunReceipt, calls),
  }));
  assert.ok(reads >= 1, "the receipt was actually decoded");
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "runner-unsettled" });
  assert.equal((await render(outcome)).status, "refused");
  assert.deepEqual(calls.map((call) => call.spec.args), [WINDOWS_CLAUDE_VERSION_ARGS], "no second leg runs");
});

test("one bounded window covers both legs and every observation", async () => {
  // The window closes during the first observation: nothing runs.
  let earlyReads = 0;
  const beforeAny = await resolveWith(() => exited(VERSION_STDOUT), {
    fs: trustedFs(),
    timeoutMs: 1,
    clock: () => (++earlyReads === 1 ? START : START + 5_000),
  });
  assert.deepEqual(beforeAny.outcome, { outcome: "unavailable", reason: "timeout" });
  assert.equal(beforeAny.calls.length, 0);
  assert.equal((await render(beforeAny.outcome)).status, "refused");

  // The window closes after the build check: the inventory leg never runs.
  const clock = { value: START };
  const afterVersion = await resolveWith((call) => {
    if (call.spec.args === WINDOWS_CLAUDE_VERSION_ARGS) clock.value = START + WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS;
    return exited(call.spec.args === WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS ? INVENTORY_STDOUT : VERSION_STDOUT);
  }, { fs: trustedFs(), clock: () => clock.value });
  assert.deepEqual(afterVersion.calls.map((call) => call.spec.args), [WINDOWS_CLAUDE_VERSION_ARGS]);
  assert.deepEqual(afterVersion.outcome, { outcome: "unavailable", reason: "timeout" });
});

test("an issued selection is refused when stale, copied, or no longer the caller's launch", async () => {
  const { outcome } = await liveHarness();
  assert.equal(outcome.outcome, "exact-live-job");
  assert.equal((await render(outcome)).status, "fixture-preview");

  assert.deepEqual(await render(outcome, {}, () => START + WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS + 1),
    { status: "refused", reason: "selection-stale" });
  assert.deepEqual(await render(outcome, {}, () => START - 1), { status: "refused", reason: "selection-stale" });
  assert.deepEqual(await render(outcome, {}, () => Number.NaN), { status: "refused", reason: "not-an-issued-exact-live-job" });

  // A copy of an issued outcome is not the issued selection.
  assert.deepEqual(await render(outcome.outcome === "exact-live-job" ? { ...outcome } : outcome),
    { status: "refused", reason: "not-an-issued-exact-live-job" });
  assert.deepEqual(await render({ outcome: "no-matching-live-job", reason: "no-entry" }),
    { status: "refused", reason: "not-an-issued-exact-live-job" });

  const changes: Array<readonly [Partial<WindowsClaudeDaemonLaunchExpectation>, string]> = [
    [{ identity: { ...IDENTITY, ino: 1n } }, "a replaced image"],
    [{ identity: { ...IDENTITY, size: 0n } }, "an invalid fingerprint"],
    [{ workspace: "C:\\work\\other" }, "a different workspace"],
    [{ workspace: "c:\\work\\project" }, "a differently cased workspace"],
    [{ sessionId: OTHER_SESSION }, "a different session"],
    [{ cwd: "C:\\Users\\dev" }, "a cwd that is not the executable's parent"],
    [{ file: "C:\\other\\claude.exe" }, "a different executable"],
    [{ env: { ...SOURCE_ENV } }, "a configuration basis that moved to the profile"],
    [{ env: { ...CONFIG_ENV, CLAUDE_CONFIG_DIR: "D:\\other" } }, "a different configuration directory"],
    [{ env: {} }, "an environment with no bindable configuration"],
  ];
  for (const [overrides, name] of changes) {
    assert.deepEqual(await render(outcome, overrides), { status: "refused", reason: "launch-config-changed" }, name);
  }

  // The same supported-environment admission the resolution applied: an
  // environment that grew a refused bootstrap marker afterwards is no longer
  // this launch, exactly as it was refused during resolution. No value is leaked.
  const marked = await render(outcome, { env: { ...CONFIG_ENV, PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP: "secret" } });
  assert.deepEqual(marked, { status: "refused", reason: "launch-config-changed" });
  assert.equal(JSON.stringify(marked).includes("secret"), false, "no environment value is reported");
  // The proven plan is what a successful render carries: the allowlisted block
  // the configuration was read with, never the caller's current environment.
  const clean = await render(outcome);
  assert.equal(clean.status, "fixture-preview");
  if (clean.status === "fixture-preview") {
    assert.equal(clean.invocation.env.PI_REVIEW_GATE_NATIVE_HOOK_BOOTSTRAP, undefined);
    assert.deepEqual(clean.invocation.env.CLAUDE_CONFIG_DIR, CONFIG_DIR);
  }
});

test("a live row keeps the state and the status the provider printed, side by side", () => {
  // Observed on Windows for a genuine exact successor job immediately after a
  // handoff: its exact pid beside state=blocked and status=idle. Both facts are
  // handed on unchanged; neither is turned into the other, and neither one alone
  // becomes a readiness or a stopped verdict here.
  const successor = classify(inventory(liveRow({ status: "idle", state: "blocked" })));
  assert.equal(successor.outcome, "exact-live-job");
  if (successor.outcome !== "exact-live-job") return;
  assert.equal(successor.pid, 4242);
  assert.equal(successor.providerStatus, "idle");
  assert.equal(successor.providerState, "blocked");
  for (const [status, state] of [
    ["idle", "working"], ["idle", "blocked"], ["idle", "done"], ["busy", "working"],
    ["busy", "done"], ["waiting", "blocked"], ["waiting", "working"],
  ] as const) {
    const live = classify(inventory(liveRow({ status, state })));
    assert.equal(live.outcome, "exact-live-job", `${status}/${state}`);
    if (live.outcome !== "exact-live-job") return;
    assert.equal(live.providerStatus, status, status);
    assert.equal(live.providerState, state, state);
  }
  // The initial provider startup shape is the same one a stopped job must not be
  // mistaken for: state=working with no pid is never "stopped".
  const starting = liveRow({ state: "working" });
  delete starting.pid;
  delete starting.status;
  assert.deepEqual(classify(inventory(starting)), {
    outcome: "unavailable", reason: "job-state-without-process-evidence",
  });
});

/* ------------------------------------------------- process incarnation */

const IMAGE_EVIDENCE: WindowsClaudeDaemonImageEvidence = Object.freeze({
  file: FILE, dev: "7", ino: "9001", size: "8192",
  mtimeNs: String(MTIME), ctimeNs: String(CTIME), birthtimeNs: String(BTIME),
});
const CREATION = String((1_796_000_000_000n + 11_644_473_600_000n) * 10_000n);

function incarnation(target: WindowsClaudeDaemonIncarnationTarget, over: Record<string, unknown> = {}) {
  return {
    binding: WINDOWS_CLAUDE_DAEMON_INCARNATION_BINDING,
    pid: target.pid,
    creationTimeFiletime: CREATION,
    image: target.image,
    ...over,
  };
}

test("without a prover the fixture selection still previews its command", async () => {
  const { outcome } = await liveHarness();
  assert.equal(outcome.outcome, "exact-live-job");
  if (outcome.outcome !== "exact-live-job") return;
  assert.equal("incarnation" in outcome, false, "no prover means no incarnation, never a guessed one");
  assert.deepEqual(await readIncarnation(outcome), {
    status: "refused", reason: "incarnation-unproven",
  });
  // The attach authority is a separate question from the process identity.
  assert.equal((await render(outcome)).status, "fixture-preview");
});

test("a prover is asked about exactly the row's PID and the image trusted before the query", async () => {
  const asked: WindowsClaudeDaemonIncarnationTarget[] = [];
  const { outcome } = await liveHarness({
    incarnationProver: async (target) => {
      asked.push(target);
      // A prover that agrees on every field: PID, trusted image, and the row's
      // own start time. Agreement is still not a row binding.
      return incarnation(target, { creationTimeFiletime: CREATION });
    },
  });
  assert.deepEqual(asked, [{ pid: 4242, file: FILE, image: IMAGE_EVIDENCE, startedAtMs: 1_796_000_000_000 }],
    "one PID, its row's own start time, never an enumeration");
  assert.equal(outcome.outcome, "exact-live-job");
  if (outcome.outcome !== "exact-live-job") return;
  assert.equal("incarnation" in outcome, false, "no outcome carries a receipt");
  assert.deepEqual(await readIncarnation(outcome), { status: "refused", reason: "incarnation-unproven" });
  assert.equal((await render(outcome)).status, "fixture-preview");

  // The same gate applies: stale, copied, or no longer the caller's launch.
  assert.deepEqual(await readIncarnation(outcome, {}, () => START + WINDOWS_CLAUDE_ATTACH_SELECTION_MAX_AGE_MS + 1),
    { status: "refused", reason: "selection-stale" });
  assert.deepEqual(await readIncarnation(outcome, { workspace: "C:\\work\\other" }),
    { status: "refused", reason: "launch-config-changed" });
  assert.deepEqual(await readIncarnation({ ...outcome }),
    { status: "refused", reason: "not-an-issued-exact-live-job" });
});

test("a prover that cannot pin this exact PID behind this exact image leaves it unproven", async () => {
  const cases: Array<readonly [(target: WindowsClaudeDaemonIncarnationTarget) => Promise<unknown>, string]> = [
    [async () => undefined, "answers nothing"],
    [async () => null, "answers null"],
    [async () => { throw new Error("no handle"); }, "throws"],
    [async (target) => incarnation(target, { pid: 1 }), "names another PID"],
    [async (target) => incarnation(target, { creationTimeFiletime: "0" }), "a zero creation time"],
    [async (target) => incarnation(target, { creationTimeFiletime: "007" }), "a non-canonical creation time"],
    [async (target) => incarnation(target, { creationTimeFiletime: "1.5" }), "a fractional creation time"],
    [async (target) => incarnation(target, { binding: "pid-only" }), "another binding"],
    [async () => ({ pid: 4242 }), "a bare pid"],
  ];
  for (const [prover, name] of cases) {
    const { outcome } = await liveHarness({ incarnationProver: prover as never });
    assert.equal(outcome.outcome, "exact-live-job", name);
    if (outcome.outcome !== "exact-live-job") return;
    assert.equal("incarnation" in outcome, false, name);
    assert.deepEqual(await readIncarnation(outcome), {
      status: "refused", reason: "incarnation-unproven",
    }, name);
    assert.equal((await render(outcome)).status, "fixture-preview", name);
  }
});

test("a prover that hangs past the window refuses the whole resolution", async () => {
  // The window is closed by the proof itself: the clock stays put through both
  // legs and steps past the deadline the moment the prover is asked, so the
  // refusal is about the bounded window rather than about how fast this runs.
  let asked = false;
  const { calls, outcome } = await resolveWith((call) => exited(
    call.spec.args === WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS ? INVENTORY_STDOUT : VERSION_STDOUT,
    { captureCompletedAt: 1_100 },
  ), {
    // A short window that both legs still settle inside, so the only thing left
    // to wait for is the proof that never answers.
    timeoutMs: 200,
    clock: () => (asked ? START + WINDOWS_CLAUDE_DAEMON_INVENTORY_TIMEOUT_MS : START),
    incarnationProver: () => {
      asked = true;
      return new Promise<undefined>(() => undefined);
    },
  });
  assert.equal(calls.length, 2, "both legs ran before the optional proof was asked");
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "timeout" });
  assert.deepEqual(await readIncarnation(outcome), {
    status: "refused", reason: "not-an-issued-exact-live-job",
  });
});

test("the incarnation comparator distinguishes a recycled PID and refuses malformed input", () => {
  const proven = {
    binding: WINDOWS_CLAUDE_DAEMON_INCARNATION_BINDING,
    pid: 4242,
    creationTimeFiletime: CREATION,
    image: IMAGE_EVIDENCE,
  };
  assert.equal(sameWindowsClaudeDaemonProcessIncarnation(proven, { ...proven }), true);
  // A recycled PID carries a different kernel creation time.
  assert.equal(sameWindowsClaudeDaemonProcessIncarnation(proven, { ...proven, creationTimeFiletime: "133700000000000001" }), false);
  assert.equal(sameWindowsClaudeDaemonProcessIncarnation(proven, { ...proven, pid: 4243 }), false);
  assert.equal(sameWindowsClaudeDaemonProcessIncarnation(proven, { ...proven, image: { ...IMAGE_EVIDENCE, birthtimeNs: "0" } }), false);
  for (const other of [
    undefined, null, 3, "x", {}, { ...proven, binding: "pid-only" }, { ...proven, creationTimeFiletime: "" },
    { ...proven, creationTimeFiletime: "-1" }, { ...proven, pid: 0 },
  ]) {
    assert.equal(sameWindowsClaudeDaemonProcessIncarnation(proven, other), false, String(other));
  }
});

/* ----------------------------------------- configuration path and identity */

test("a configuration reached through a reparse point, another volume, or no real-path seam proves nothing", async () => {
  const cases: Array<readonly [() => FakeFs, string]> = [
    [
      () => {
        const fs = trustedFs();
        // A junction at the selected directory itself: no-follow lstat still
        // reports a directory, so only the real path tells them apart.
        fs.reparseTargets.set(CONFIG_DIR, "D:\\elsewhere");
        return fs;
      },
      "selected directory is a junction",
    ],
    [
      () => {
        const fs = trustedFs();
        // A junction higher up the selected path is enough to redirect it.
        fs.reparseTargets.set("C:\\Users\\dev", "D:\\profile");
        return fs;
      },
      "ancestor is a junction",
    ],
    [
      () => {
        const fs = trustedFs();
        fs.set(CONFIG_DIR, { kind: "link", ino: 500n, size: 0n, mtimeNs: MTIME, ctimeNs: CTIME, birthtimeNs: BTIME });
        return fs;
      },
      "selected directory is a symlink",
    ],
    [
      () => {
        const fs = trustedFs();
        // One path spelling, components on two volumes.
        fs.set(CONFIG_DIR, { ...directory(500), dev: 9n });
        return fs;
      },
      "components on different volumes",
    ],
  ];
  for (const [build, name] of cases) {
    const fs = build();
    const { calls, outcome } = await liveHarness({ fs });
    assert.deepEqual(outcome, { outcome: "unavailable", reason: "config-path-unproven" }, name);
    assert.equal(calls.length, 0, `${name}: the inventory leg is refused, not attempted`);
    assert.equal((await render(outcome, {}, () => START, fs)).status, "refused", name);
  }
  // A filesystem that cannot report real paths cannot prove the path is clean.
  const seen = trustedFs();
  const blind: WindowsClaudeDaemonFileSystem = { lstat: (path) => seen.lstat(path), open: (path) => seen.open(path) };
  const blindRun = await liveHarness({ fs: blind as never });
  assert.deepEqual(blindRun.outcome, { outcome: "unavailable", reason: "config-path-unproven" });
  assert.equal(blindRun.calls.length, 0);
});

test("an object created inside a watched configuration directory is a change, not a silent pass", async () => {
  const backups = `${CONFIG_DIR}\\backups`;
  const fs = trustedFs();
  fs.set(backups, directory(501));
  const { outcome } = await resolveWith((call) => {
    if (call.spec.args === WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS) {
      // A backup written inside an existing watched directory: the directory
      // object stays, its change time does not.
      fs.set(backups, { ...directory(501), mtimeNs: MTIME + 100n });
      return exited(INVENTORY_STDOUT);
    }
    return exited(VERSION_STDOUT);
  }, { fs });
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "config-mutated" });
  assert.equal((await render(outcome, {}, () => START, fs)).status, "refused");
});

test("a replaced .claude.json at the same path invalidates the issued selection", async () => {
  const { fs, outcome } = await liveHarness();
  // Re-observation must go through the filesystem this selection was observed
  // through. An equivalent but different instance with identical stamps proves
  // nothing about the object the inventory actually read.
  assert.deepEqual(await render(outcome, {}, () => START, trustedFs()), {
    status: "refused", reason: "launch-config-changed",
  });
  assert.equal((await render(outcome)).status, "fixture-preview");
  // Same spelling, same size, different object: the configuration this selection
  // was proven against is gone, and a path string alone cannot tell that.
  fs.set(CONFIG_FILE, configFile(3n, 777n));
  const replaced = await render(outcome, {}, () => START, fs);
  assert.deepEqual(replaced, { status: "refused", reason: "launch-config-changed" });
  // A refusal carries a closed code and nothing else: no path, no value, no
  // configuration content is ever reported.
  assert.deepEqual(Object.keys(replaced).sort(), ["reason", "status"]);
  assert.deepEqual(await readIncarnation(outcome, {}, () => START, fs), {
    status: "refused", reason: "launch-config-changed",
  });
  // Removing it is refused too, and never as a fresh inventory.
  fs.remove(CONFIG_FILE);
  assert.deepEqual(await render(outcome, {}, () => START, fs), { status: "refused", reason: "launch-config-changed" });
});

/* ------------------------------------------------- bounded proof and legs */

test("a stalled image read cannot hold the request open, and starts no leg", async () => {
  const fs = trustedFs();
  fs.stalledReads = 1;
  const { calls, outcome } = await liveHarness({ fs });
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "target-descriptor-unsettled" });
  assert.equal(calls.length, 0, "neither leg runs behind an unproven image");
  assert.equal(fs.opensHandedOut, 1, "the proof did open the image");
  assert.equal(fs.closesConfirmed, 0, "its close was never confirmed inside the cleanup bound");
  assert.equal((await render(outcome, {}, () => START, fs)).status, "refused");
});

test("an aborted pending image open reports unsettled and closes a late descriptor", async () => {
  const fs = trustedFs();
  const controller = new AbortController();
  let begin!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { begin = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const open = fs.open.bind(fs);
  fs.open = async (path: string) => { begin(); await gate; return open(path); };
  const pending = liveHarness({ fs, signal: controller.signal });
  await entered;
  controller.abort();
  const { calls, outcome } = await pending;
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  // The open had not returned when the window closed, so the proof cannot be
  // reported settled — and the descriptor it acquired late is closed anyway.
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "target-descriptor-unsettled" });
  assert.equal(calls.length, 0, "no leg runs behind an unproven image");
  assert.equal(fs.opensHandedOut, 1, "the late open did acquire a descriptor");
  assert.equal(fs.closesConfirmed, 1, "the latched interruption took it straight to close");
});

test("an unproven teardown outranks the output disposition of either leg", async () => {
  const version = await resolveWith((call) => exited(VERSION_STDOUT, {
    kind: "timeout", outputBytes: 0, captureCompletedAt: START, descendants: "unproven",
  }), { fs: trustedFs() });
  assert.deepEqual(version.outcome, { outcome: "unavailable", reason: "version-teardown-unproven" });

  // The build check settles normally; only the inventory leg's teardown is unknown.
  const inventory = await resolveWith((call) => call.spec.args === WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS
    ? exited(INVENTORY_STDOUT, { kind: "abnormal-exit", descendants: "unproven" })
    : exited(VERSION_STDOUT), { fs: trustedFs() });
  assert.deepEqual(inventory.outcome, { outcome: "unavailable", reason: "inventory-teardown-unproven" });

  const completed = await resolveWith((call) => call.spec.args === WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS
    ? exited(INVENTORY_STDOUT, { descendants: "unproven" })
    : exited(VERSION_STDOUT), { fs: trustedFs() });
  assert.deepEqual(completed.outcome, { outcome: "unavailable", reason: "inventory-teardown-unproven" });
  assert.equal(completed.calls.length, 2, "the leg ran, and its unknown teardown outranks its output");
});

/* ------------------------------------------ incarnation row binding */

test("a prover that finds this PID running a different image refuses the selection", async () => {
  const prover = async (target: WindowsClaudeDaemonIncarnationTarget): Promise<never> => {
    throw incarnation(target, { image: { ...target.image, ino: "1" } });
  };
  const { outcome } = await liveHarness({
    incarnationProver: (async (target: WindowsClaudeDaemonIncarnationTarget) =>
      incarnation(target, { image: { ...target.image, ino: "1" } })) as never,
  });
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "incarnation-image-mismatch" });
  assert.equal((await render(outcome)).status, "refused");
  assert.deepEqual(await readIncarnation(outcome), { status: "refused", reason: "not-an-issued-exact-live-job" });
});

test("a kernel creation time that is not the row's own start time proves nothing about this row", async () => {
  // A PID recycled by another instance of the same image still matches on PID
  // and image; only the row's own start time can tell them apart.
  const later = await liveHarness({
    incarnationProver: (async (target: WindowsClaudeDaemonIncarnationTarget) =>
      incarnation(target, { creationTimeFiletime: String(BigInt(CREATION) + 10_000n) })) as never,
  });
  assert.equal(later.outcome.outcome, "exact-live-job");
  assert.equal("incarnation" in later.outcome, false, "the receipt is not this row's");
  assert.equal((await render(later.outcome)).status, "fixture-preview");

  // A row that printed no start time offers nothing to bind a kernel fact to.
  const noStart = liveRow();
  delete noStart.startedAt;
  const unbound = await resolveWith(liveAnswer(() => exited(inventory(noStart))), {
    fs: trustedFs(),
    incarnationProver: (async (target: WindowsClaudeDaemonIncarnationTarget) => incarnation(target)) as never,
  });
  assert.equal(unbound.outcome.outcome, "exact-live-job");
  assert.equal("incarnation" in unbound.outcome, false);
});

/* ------------------------------------- the reviewed exact-image helper */

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  frame: Buffer = Buffer.alloc(0);
  kills = 0;

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => { this.frame = Buffer.concat([this.frame, chunk]); });
  }

  kill(): boolean {
    this.kills += 1;
    return true;
  }

  finish(stdout: string, code: number | null, signal: string | null = null): void {
    this.stdout.end(stdout);
    this.stderr.end("diagnostic noise C:\\secret\n");
    setImmediate(() => {
      this.emit("exit", code, signal);
      this.emit("close", code, signal);
    });
  }
}

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NONCE = "0123456789abcdef0123456789abcdef";

interface RealHelper {
  readonly runner: WindowsExactImageVersionRunner;
  readonly calls: Array<{ file: string; args: readonly string[]; options: SpawnOptions }>;
  readonly children: FakeChild[];
}

/** The reviewed System32 runner, with only its spawn replaced. */
function realHelper(answer: (child: FakeChild) => void): RealHelper {
  const calls: RealHelper["calls"] = [];
  const children: FakeChild[] = [];
  const runner = createWindowsClaudeVersionRunner({
    powershellPath: POWERSHELL,
    counterNs: () => 9_000_000_000n,
    nonce: () => NONCE,
    userProfile: () => "C:\\Users\\dev",
    spawn: (file, args, options) => {
      calls.push({ file, args, options });
      const child = new FakeChild();
      children.push(child);
      setImmediate(() => {
        child.emit("spawn");
        if (child.stdin.writableFinished) answer(child);
        else child.stdin.once("finish", () => answer(child));
      });
      return child as unknown as ChildProcess;
    },
  });
  return { runner, calls, children };
}

/** One record the reviewed runner's own classifier accepts. */
function runnerRecord(stdout: string, kind: WindowsDirectVersionRunKind = "completed"): string {
  const out = Buffer.from(stdout, "utf8");
  const completed = kind === "completed";
  const payload = completed ? out.toString("base64") : "";
  return `PRG-WVR1 ${NONCE} EXITED ${kind} BYTES=${completed ? out.length : 0} CAPTURE=${completed ? "42" : "-"}`
    + ` TOTAL=42 ACTIVE=0 LISTED=0 OUT=${payload}\n`;
}

const utf16Base64 = (value: string): string => Buffer.from(value, "utf16le").toString("base64");

test("the reviewed System32 exact-image runner serves the build check and REFUSES the inventory argv", async () => {
  const helper = realHelper((child) => child.finish(runnerRecord(VERSION_STDOUT), 0));
  const fs = trustedFs();
  const outcome = await resolveWindowsNativeClaudeDaemonInventory(request({ fs, runner: helper.runner }));

  // The build check went through the real helper end to end: the real renderer,
  // the real startup frame, and the real receipt classification.
  assert.equal(helper.calls.length, 1, "the reviewed runner never spawns a second time");
  const [call] = helper.calls;
  assert.equal(call!.file, POWERSHELL);
  assert.deepEqual(call!.args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.equal(call!.args.length, 5);
  assert.deepEqual(call!.options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(call!.options.detached, false);
  assert.equal(call!.options.shell, false);
  assert.equal(call!.options.windowsHide, true);
  assert.equal((call!.options.env as Record<string, string>).USERPROFILE, "C:\\Users\\dev", "the helper process only");
  assert.equal((call!.options.env as Record<string, string>).PATH, "", "the target block never sees PATH");

  const frame = helper.children[0]!.frame.toString("ascii");
  assert.ok(frame.startsWith("PRG-WVR1 "), "the reviewed startup frame");
  const versionCommand = utf16Base64(`"${FILE}" ${WINDOWS_CLAUDE_VERSION_ARGS.join(" ")}`);
  const inventoryCommand = utf16Base64(`"${FILE}" ${WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS.join(" ")}`);
  assert.ok(frame.includes(versionCommand), "the reviewed runner renders exactly --version");
  assert.equal(frame.includes(inventoryCommand), false, "the reviewed runner can never render the inventory argv");
  assert.equal(frame.includes(utf16Base64(CONFIG_DIR)), false, "the configuration path never reaches the reviewed helper");

  // So the inventory leg is refused before anything starts, cleanly and with no
  // attach authority: this module reports the blocker rather than faking a run.
  assert.deepEqual(outcome, { outcome: "unavailable", reason: "runner-refused" });
  assert.equal((await render(outcome)).status, "refused");
  assert.equal(helper.children[0]!.kills, 0, "nothing was terminated because nothing was created");
});

test("the reviewed helper's own refusals never become evidence", async () => {
  // A cwd that is not the executable's parent is refused before the helper runs.
  const helper = realHelper((child) => child.finish(runnerRecord(VERSION_STDOUT), 0));
  assert.deepEqual(await resolveWindowsNativeClaudeDaemonInventory(request({
    fs: trustedFs(), cwd: "C:\\Users\\dev", runner: helper.runner,
  })), { outcome: "unavailable", reason: "invalid-request" });
  assert.equal(helper.calls.length, 0);

  // A runner that never answers is an unknown child, never a clean refusal.
  const silent = realHelper(() => undefined);
  assert.deepEqual(await resolveWindowsNativeClaudeDaemonInventory(request({
    fs: trustedFs(), runner: silent.runner, timeoutMs: 20,
  })), { outcome: "unavailable", reason: "runner-unsettled" });

  // A runner record the reviewed classifier rejects is an unknown child too.
  const garbage = realHelper((child) => child.finish("not a record\n", 0));
  assert.deepEqual(await resolveWindowsNativeClaudeDaemonInventory(request({
    fs: trustedFs(), runner: garbage.runner, timeoutMs: 20,
  })), { outcome: "unavailable", reason: "runner-unsettled" });
});
