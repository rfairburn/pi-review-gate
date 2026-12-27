/**
 * Test-only Windows ConPTY acceptance harness for the public Main session host.
 *
 * This deliberately uses the real public runSessionHost entry point and the
 * public @lydell/node-pty API. Native Pi lifecycle evidence comes from the
 * existing public-event observer fixture; exact-process exit evidence comes
 * from the retained Windows PowerShell/.NET Process handle fixture. It is not
 * a simulator and does not use Main's internal dependency-injection seam.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
  watch,
  type BigIntStats,
  type FSWatcher,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";

import { TerminalSurface, stripGeneratedSgr } from "../../src/session-host/terminal-surface";
import {
  ChangeSignal,
  DURABLE_JOURNAL_RECHECK_INTERVAL_MS,
} from "./change-signal";
import { createSetupFile, fixtureCreationReceipt, recordFixtureCreation } from "./scratch-fixture-base";
import {
  frameHeader,
  frameHeaderMatches,
  isSidebarFocusedFrame,
  renderedTitleMatches,
  rosterTitleFor,
  rosterTitleMatches,
  selectedRosterEntry,
  sidebarRosterHidden,
  SIDEBAR_COLUMNS,
} from "./session-host-native-roster-witness";
import { isCompleteMainFocusedRoster } from "./session-host-native-row-lifecycle";
import {
  nativeEditorContentMatches,
  restoredNativeEditorFrame,
} from "./session-host-native-main-harness";
import {
  NEW_FORM_PATH_LABEL,
  NEW_FORM_PATH_PREFIX,
  assertNativeEditorFieldEmpty,
  borderedEditorContentMatches,
  classifyFirstWorkspaceEnter,
  requireFolderCompletedObservation,
  windowsDirectoryCompletionCandidates,
  windowsQuitConfirmationFrameMatches,
  sameFileIdentity,
  validateWindowsExitWitness,
  type FileIdentity,
  type WindowsExitWitness,
  type WindowsWitnessExpectation,
  newFormPathRowDrawn,
} from "./session-host-native-windows-contracts";
import { completeNewFormDrawn, newFormCreateReady } from "./session-host-native-new-form-witness";
import {
  ModeWitnessLedger,
  formatModeWitnessDiagnostic,
  normalizeWindowsProbeFailure,
} from "./session-host-mode-witness";
import {
  MAIN_CENSUS_SCHEMA_VERSION,
  OriginalMainPidBinding,
  formatMainCensusDiagnostic,
  validateMainModeCensusReply,
  type MainModeCensusSnapshot,
  type MainNativeBindingSnapshot,
} from "./session-host-windows-stdout-census-contract";
import {
  NATIVE_CENSUS_REPLY_FILENAME,
  NATIVE_CENSUS_REQUEST_FILENAME,
  NATIVE_CENSUS_SCHEMA_VERSION,
  formatNativeCensusDiagnostic,
  validateNativeCensusCorrelation,
  type NativeStdoutCensusSnapshot,
} from "./session-host-windows-native-stdout-census-contract";
import {
  GUARD_REPLY_FILENAME,
  GUARD_REQUEST_FILENAME,
  NATIVE_EXCHANGE_GUARD_SCHEMA_VERSION,
  validateNativeExchangeGuardCorrelation,
  type NativeExchangeGuardSnapshot,
} from "./session-host-windows-native-exchange-guard-contract";
import { NODE_SECURITY_FLOOR_TEXT, stableNodeMeetsSecurityFloor } from "./node-security-floor";
import { onExitWithCode } from "./windows-pty-exit";
import { formatWindowsStartupDiagnostic } from "./session-host-windows-startup-trace-contract";

export {
  assertNativeEditorFieldEmpty,
  borderedEditorContentMatches,
  classifyFirstWorkspaceEnter,
  requireFolderCompletedObservation,
  readBorderedEditorContent,
  windowsDirectoryCompletionCandidates,
  sameFileIdentity,
  validateWindowsExitWitness,
} from "./session-host-native-windows-contracts";
export type { FileIdentity, WindowsExitWitness, WindowsWitnessExpectation } from "./session-host-native-windows-contracts";

export const WINDOWS_TEST_TIMEOUT_MS = 6 * 60_000;
export const WINDOWS_EVENT_TIMEOUT_MS = 30_000;
export const WINDOWS_OBSERVER_TIMEOUT_SECONDS = 180;
export const WINDOWS_OUTER_COLS = 120;
export const WINDOWS_OUTER_ROWS = 50;
/**
 * Wide-layout native pane width at the outer geometry: 120 outer columns minus
 * the 35-column sidebar and its one divider column.
 */
export const WINDOWS_NATIVE_COLS = WINDOWS_OUTER_COLS - SIDEBAR_COLUMNS - 1;
export const WINDOWS_REQUIRE_ENV = "PI_REVIEW_GATE_REQUIRE_WINDOWS_SESSION_HOST";
export const WINDOWS_OBSERVER_FIXTURE = join(process.cwd(), "tests", "fixtures", "session-host-windows-exit-watcher.ps1");
export const WINDOWS_RUNNER_FIXTURE = join(process.cwd(), "tests", "fixtures", "session-host-windows-main-runner.cjs");
export const NATIVE_OBSERVER_FIXTURE = join(process.cwd(), "tests", "fixtures", "session-host-main-observer.cjs");
export const NATIVE_PROVIDER_FIXTURE = join(process.cwd(), "tests", "fixtures", "session-host-native-provider.cjs");

const WINDOWS_BASELINE = "SESSION_HOST_NATIVE_WINDOWS_OUTER_RESTORATION_BASELINE";
const ROLE_ENV = "PI_REVIEW_GATE_RUNTIME_ROLE";
const TOOL_CATALOG_ENV = "PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG";
const CREDENTIAL_NAME = /(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|PASSWORD)/i;
/** Fixed Windows OS runtime names, identical to the console probe's PROFILE_SYSTEM_NAMES. */
const WINDOWS_OS_ENV_NAMES = [
  "PSModulePath", "ProgramData", "ALLUSERSPROFILE", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
  "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "PUBLIC", "PATHEXT", "ComSpec",
  "SystemDrive", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "USERNAME", "USERDOMAIN", "COMPUTERNAME",
] as const;
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const MAX_WITNESS_BYTES = 1024;
const MAX_CENSUS_REPLY_BYTES = 4 * 1024;
const MAX_NATIVE_CENSUS_REPLY_BYTES = 4 * 1024;
const MAX_STARTUP_TRACE_BYTES = 320 * 1024;
const MAX_RESULT_BYTES = 16 * 1024;
const CENSUS_REQUEST_FILENAME = "main-census-request.json";
const CENSUS_REPLY_FILENAME = "main-census-reply.json";
const NATIVE_CENSUS_PRELOAD_FIXTURE = join(process.cwd(), "tests", "fixtures", "session-host-windows-native-stdout-census-preload.cjs");
const MAX_DIRECTORY_CHAIN_DEPTH = 32;

/** Bounded --require clause for the test-only native census preload fixture. */
function nativeCensusPreloadRequire(): string {
  const fixture = realpathSync(NATIVE_CENSUS_PRELOAD_FIXTURE);
  return `--require="${fixture.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Test-only native census preload prepended BEFORE the inherited original
 * NODE_OPTIONS (original bytes/order preserved exactly). After
 * prepareNativeLaunch prepends the production bootstrap preload, the load
 * order is real bootstrap -> test observer -> original user preloads.
 */
function nativeCensusNodeOptions(): string {
  const original = process.env.NODE_OPTIONS;
  return original === undefined ? nativeCensusPreloadRequire() : `${nativeCensusPreloadRequire()} ${original}`;
}

interface DirectoryChainEntry {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Bounded directory-identity chain from the fixture root to the filesystem top. */
function captureDirectoryChainIdentity(root: string): DirectoryChainEntry[] {
  const chain: DirectoryChainEntry[] = [];
  let current = root;
  for (let depth = 0; depth < MAX_DIRECTORY_CHAIN_DEPTH; depth += 1) {
    const stats = lstatSync(current, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink() || stats.dev <= 0n || stats.ino <= 0n) {
      throw new Error("census fixture root chain is not a real directory with a usable BigInt identity");
    }
    chain.push({ path: current, dev: stats.dev, ino: stats.ino });
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain;
}

/**
 * The retained child directory must still be the same real directory: a
 * replaced or removed per-PID census directory invalidates the exchange.
 */
function childDirectoryIdentityUnchanged(childDir: string, expected: FileIdentity): boolean {
  let stats: BigIntStats;
  try {
    stats = lstatSync(childDir, { bigint: true });
  } catch {
    return false;
  }
  return stats.isDirectory() && !stats.isSymbolicLink() && sameFileIdentity(stats, expected);
}

function directoryChainIdentityUnchanged(chain: DirectoryChainEntry[]): boolean {
  for (const entry of chain) {
    let stats: BigIntStats;
    try {
      stats = lstatSync(entry.path, { bigint: true });
    } catch {
      return false;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink() || stats.dev !== entry.dev || stats.ino !== entry.ino) {
      return false;
    }
  }
  return true;
}
// Only the unchanged checkout-local Windows root allocator keeps its own map.
// Everything the shared launcher helpers create is represented once, in the
// disposal creation ledger, which the identity assertions read as well.
const createdDirectoryIdentities = new Map<string, FileIdentity>();

export const WINDOWS_KEYS = {
  up: "\x1b[A",
  down: "\x1b[B",
  enter: "\r",
  escape: "\x1b",
  f8: "\x1b[19~",
  ctrlC: "\x03",
  ctrlD: "\x04",
};

export interface NativePtyExit {
  readonly exitCode: number;
  readonly signal?: number;
}

export interface NativePtyHandle {
  readonly pid: number | string;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: NativePtyExit) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Only used for failed-test cleanup, always with no signal argument. */
  kill(signal?: string): void;
}

export interface NativePtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name: string;
      cols: number;
      rows: number;
      cwd: string;
      env: NodeJS.ProcessEnv;
      encoding: "utf8";
      /** Public Windows-only option selecting the ConPTY DLL bundled with the pinned node-pty. */
      useConptyDll?: boolean;
    },
  ): NativePtyHandle;
}

export interface WindowsRuntimePin {
  readonly agentDir: string;
  readonly piExecutable: string;
  readonly version: "1.12.0";
  readonly nodePath: string;
  readonly pty: NativePtyModule;
  readonly ptyModulePath: string;
  readonly candidateEntry: string;
  readonly packageRoot: string;
  readonly mainEntry: string;
  readonly powershell: string;
}

export interface NativeJournalRecord {
  readonly type?: string;
  readonly reason?: string;
  readonly pid?: number;
  readonly cwd?: string;
  readonly contextCwd?: string;
  readonly agentDir?: string;
  readonly sessionId?: string;
  readonly contextSessionId?: string;
  readonly sessionFile?: string;
  readonly storedName?: string;
  readonly displayName?: string;
  readonly columns?: number;
  readonly rows?: number;
  readonly tty?: boolean;
  readonly credentialLikeEnvironmentNames?: string[];
  readonly [key: string]: unknown;
}

export interface PtyJournalRecord {
  readonly type?: string;
  readonly pid?: number;
  readonly cwd?: string;
  readonly exitCode?: number;
  readonly signal?: number | string | null;
  readonly [key: string]: unknown;
}

export function identityOfRealDirectory(path: string): FileIdentity {
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isDirectory() || stats.isSymbolicLink() || stats.dev <= 0n || stats.ino <= 0n) {
    throw new Error("required owned path is not a real directory with a usable BigInt identity");
  }
  return { dev: stats.dev, ino: stats.ino };
}

export function assertCurrentDirectoryIdentity(path: string, expected: FileIdentity): void {
  const observed = identityOfRealDirectory(path);
  if (!sameFileIdentity(observed, expected)) {
    throw new Error("owned Windows observer root identity changed");
  }
}

export function assertCreatedDirectoryIdentity(path: string): void {
  const observed = identityOfRealDirectory(path);
  const recorded = fixtureCreationReceipt(path);
  const expected = recorded === undefined
    ? createdDirectoryIdentities.get(realpathSync(path))
    : recorded.directory ? recorded : undefined;
  if (!expected || !sameFileIdentity(expected, observed)) {
    throw new Error("task-created directory identity is absent or changed");
  }
}

export function assertCreatedFileIdentity(path: string): void {
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isFile() || stats.isSymbolicLink() || stats.dev <= 0n || stats.ino <= 0n) {
    throw new Error("task-created file no longer has a positive BigInt regular-file identity");
  }
  const expected = fixtureCreationReceipt(path);
  if (expected === undefined || expected.directory
    || !sameFileIdentity(expected, { dev: stats.dev, ino: stats.ino })) {
    throw new Error("task-created file identity is absent or changed");
  }
}

// The durable-readiness timing core now lives in one neutral shared module that
// every real-host harness imports (tests/helpers/change-signal.ts). These names
// stay exported here so existing harness/launcher imports and the
// journal-signal regression control resolve unchanged; the cadence, single
// absolute deadline, notification fast path, abort, predicate-exception, and
// cleanup behavior are that reviewed core, not a second copy of it.
export { ChangeSignal, DURABLE_JOURNAL_RECHECK_INTERVAL_MS };

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertRealDirectory(path: string): void {
  const stats = lstatSync(path);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error("Windows harness refused a symlinked or non-directory root");
  }
}

/** Creates one fresh ignored root; no pre-existing contents are inspected or deleted. */
export function createWindowsHarnessRoot(): string {
  const nodeModules = join(process.cwd(), "node_modules");
  assertRealDirectory(nodeModules);
  const privateParent = join(nodeModules, ".winmain");
  try {
    mkdirSync(privateParent, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  assertRealDirectory(privateParent);
  const parentReal = realpathSync(privateParent);
  if (!isWithin(realpathSync(nodeModules), parentReal)) {
    throw new Error("Windows harness private parent escaped the owned node_modules tree");
  }
  const root = mkdtempSync(join(parentReal, "r-"));
  if (process.platform !== "win32") chmodSync(root, 0o700);
  const canonical = realpathSync(root);
  assertRealDirectory(canonical);
  if (!isWithin(parentReal, canonical)) throw new Error("Windows harness root escaped its private parent");
  createdDirectoryIdentities.set(canonical, identityOfRealDirectory(canonical));
  return canonical;
}

export function createOwnedDirectory(parent: string, name: string, onCreated?: (path: string) => void): string {
  const path = join(parent, name);
  mkdirSync(path, { mode: 0o700 });
  // Report the exclusively created directory before any fallible post-creation
  // verification, so a partial setup failure still has the exact path to own.
  onCreated?.(path);
  // One receipt serves both the identity assertions and disposal, recorded
  // immediately after the exclusive creation and the allocation callback,
  // before chmod or any later check can fail.
  recordFixtureCreation(path);
  assertRealDirectory(path);
  if (process.platform !== "win32") chmodSync(path, 0o700);
  const canonical = realpathSync(path);
  if (!isWithin(realpathSync(parent), canonical)) throw new Error("owned fixture directory escaped its parent");
  assertCreatedDirectoryIdentity(canonical);
  return canonical;
}

export function writeOwnedFile(path: string, contents: string | Buffer, mode = 0o600): void {
  const receipt = createSetupFile(path, contents, mode);
  if (receipt.directory || receipt.dev <= 0n || receipt.ino <= 0n) {
    throw new Error("owned fixture file has no positive BigInt regular-file identity");
  }
  if (process.platform !== "win32") chmodSync(path, mode);
}

export function safeWindowsPath(systemRoot: string): string {
  return [
    join(systemRoot, "System32"),
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0"),
    dirname(process.execPath),
  ].join(delimiter);
}

function resolvePiRuntime(agentDirValue: string, piBinValue: string, expectedVersion: string): {
  agentDir: string;
  piExecutable: string;
} {
  if (expectedVersion !== "1.12.0") throw new Error("Windows native Main acceptance requires public Pi 1.12.0");
  const agentDir = realpathSync(agentDirValue);
  const packageInfo = JSON.parse(readFileSync(join(agentDir, "package.json"), "utf8")) as {
    name?: string;
    version?: string;
    bin?: string | Record<string, string>;
  };
  if (packageInfo.name !== "@earendil-works/pi-coding-agent" || packageInfo.version !== expectedVersion) {
    throw new Error("explicit Windows Pi runtime pin is not the supported public Pi package/version");
  }
  const declaredBin = typeof packageInfo.bin === "string" ? packageInfo.bin : packageInfo.bin?.pi;
  if (!declaredBin) throw new Error("pinned public Pi package has no declared Node CLI entry");
  const candidates = [join(agentDir, declaredBin), join(agentDir, "dist", "cli.js")];
  const supported = new Set<string>();
  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate);
      if (isWithin(agentDir, real) && lstatSync(real).isFile()) supported.add(real);
    } catch {
      // A missing package-declared alternative is not a reason to scan elsewhere.
    }
  }
  if (supported.size === 0) throw new Error("pinned Pi package has no contained public Node CLI entry");
  const requestedPin = realpathSync(piBinValue);
  const pinStats = lstatSync(requestedPin);
  let piExecutable: string;
  if (pinStats.isDirectory()) {
    const expectedBin = realpathSync(join(dirname(dirname(agentDir)), ".bin"));
    if (requestedPin !== expectedBin) throw new Error("Windows Pi bin-directory pin does not belong to the pinned package");
    piExecutable = [...supported][0]!;
  } else if (pinStats.isFile() && supported.has(requestedPin)) {
    piExecutable = requestedPin;
  } else {
    throw new Error("Windows Pi executable pin must name its supported public Node CLI entry or package bin directory");
  }
  return { agentDir, piExecutable };
}

/** The pinned Pi runtime identity resolver shared by the Windows acceptance lanes. */
export function resolveInstalledPiRuntime(agentDirValue: string, piBinValue: string, expectedVersion: string): {
  agentDir: string;
  piExecutable: string;
} {
  return resolvePiRuntime(agentDirValue, piBinValue, expectedVersion);
}

function resolveCandidate(candidateValue: string): { candidateEntry: string; packageRoot: string; mainEntry: string } {
  const candidateEntry = realpathSync(candidateValue);
  if (!isAbsolute(candidateEntry)) throw new Error("staged candidate entry must be an absolute path");
  const packageRoot = dirname(dirname(dirname(candidateEntry)));
  if (realpathSync(join(packageRoot, "dist", "src", "index.js")) !== candidateEntry) {
    throw new Error("parent-provided candidate entry is not the conventional dist/src/index.js");
  }
  const mainEntry = realpathSync(join(packageRoot, "dist", "src", "session-host", "main.js"));
  for (const path of [
    join(packageRoot, "scripts", "session-host-startup-options.cjs"),
    join(packageRoot, "dist", "src", "session-host", "instances.js"),
  ]) {
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.isSymbolicLink()) throw new Error("staged candidate is missing a real public Main package file");
  }
  return { candidateEntry, packageRoot, mainEntry };
}

function requireModuleRoots(agentDir: string, packageRoot: string): { nodePath: string; pty: NativePtyModule; ptyModulePath: string } {
  const projectRoot = realpathSync(process.cwd());
  const roots = [
    join(projectRoot, "node_modules"),
    join(packageRoot, "node_modules"),
    join(agentDir, "node_modules"),
    dirname(dirname(agentDir)),
  ];
  const canonicalRoots: string[] = [];
  for (const candidate of [...new Set(roots)]) {
    try {
      const stats = lstatSync(candidate);
      if (stats.isDirectory() && !stats.isSymbolicLink()) canonicalRoots.push(realpathSync(candidate));
    } catch {
      // Optional resolution roots remain absent rather than being searched ambiently.
    }
  }
  const requireFromProject = createRequire(join(projectRoot, "package.json"));
  for (const request of ["@xterm/headless", "@xterm/addon-unicode11", "@lydell/node-pty"]) {
    requireFromProject.resolve(request);
  }
  const ptyModulePath = requireFromProject.resolve("@lydell/node-pty");
  const pty = requireFromProject("@lydell/node-pty") as NativePtyModule;
  if (!pty || typeof pty.spawn !== "function") throw new Error("public @lydell/node-pty spawn API is unavailable");
  return { nodePath: canonicalRoots.join(delimiter), pty, ptyModulePath };
}

function locateWindowsPowerShell(systemRoot: string): string {
  const executable = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const stats = lstatSync(executable);
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error("Windows PowerShell 5.1 executable is unavailable");
  return executable;
}

export interface WindowsPowerShellPin {
  readonly powershell: string;
}

/** The unchanged first-attempt bound of the PowerShell readiness probe. */
export const WINDOWS_PROBE_TIMEOUT_MS = 10_000;

/**
 * The bound of the probe's single retry (#764). A slow CI runner can time out a
 * healthy PowerShell 5.1 readiness query, so one retry with a longer bound is
 * allowed; it is reached only after an ETIMEDOUT first attempt.
 */
export const WINDOWS_PROBE_RETRY_TIMEOUT_MS = 20_000;

/** The bounded subset of a synchronous spawn result the readiness probe inspects. */
export interface WindowsPowerShellProbeAttempt {
  readonly error?: unknown;
  readonly status?: number | null;
  readonly signal?: string | null;
  readonly stdout?: string | null;
}

export interface WindowsPowerShellProbeRig {
  /** Runs one synchronous readiness query under the given timeout bound. */
  runAttempt(timeoutMs: number): WindowsPowerShellProbeAttempt;
  /** Injectable clock for the bounded elapsed field; defaults to `Date.now`. */
  now?(): number;
}

function probeAttemptErrorCode(attempt: WindowsPowerShellProbeAttempt): unknown {
  return (attempt.error as { code?: unknown } | undefined)?.code;
}

/**
 * Fail-closed PowerShell 5.1 readiness query with exactly one timeout retry
 * (#764). The retry runs only when the first attempt's error code is ETIMEDOUT,
 * and only once, with the longer bound. Any other first-attempt failure, and a
 * second timeout, keep the existing fail-closed error. Its normalized diagnostic
 * stays bounded exactly as before and additionally discloses
 * `retriedAfterTimeout=true` when the retry actually ran; it never carries
 * stdout, stderr, args, env, or `error.message`.
 */
export function runWindowsPowerShellReadinessProbe(rig: WindowsPowerShellProbeRig): void {
  const now = rig.now ?? Date.now;
  const startedAt = now();
  let attempt = rig.runAttempt(WINDOWS_PROBE_TIMEOUT_MS);
  let retriedAfterTimeout = false;
  if (probeAttemptErrorCode(attempt) === "ETIMEDOUT") {
    retriedAfterTimeout = true;
    attempt = rig.runAttempt(WINDOWS_PROBE_RETRY_TIMEOUT_MS);
  }
  // Spans both attempts when the retry ran (up to about 30 s); the disclosed
  // retriedAfterTimeout field tells a reader the span covers two attempts.
  const elapsedMs = now() - startedAt;
  const stdoutVersionMatched = /^5\.1\.[0-9.]+\s*$/.test(attempt.stdout ?? "");
  // The success condition is unchanged and stays fail-closed. The failure throw
  // discloses only bounded generic metadata: no stdout/stderr content, args,
  // env, or error.message, and no asserted timeout cause.
  if (attempt.error || attempt.status !== 0 || !stdoutVersionMatched) {
    throw new Error("required Windows PowerShell 5.1 readiness probe failed: "
      + normalizeWindowsProbeFailure({
        hadSpawnError: attempt.error !== undefined && attempt.error !== null,
        errorCode: probeAttemptErrorCode(attempt),
        status: attempt.status,
        signal: attempt.signal,
        stdoutVersionMatched,
        elapsedMs,
        retriedAfterTimeout,
      }));
  }
}

export function probeWindowsPowerShell(runtime: WindowsPowerShellPin, home: string, temporary: string): void {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("Windows SystemRoot is unavailable for the PowerShell readiness probe");
  const env: NodeJS.ProcessEnv = {
    PATH: safeWindowsPath(systemRoot),
    SystemRoot: systemRoot,
    WINDIR: process.env.WINDIR ?? systemRoot,
    HOME: home,
    USERPROFILE: home,
    TEMP: temporary,
    TMP: temporary,
  };
  runWindowsPowerShellReadinessProbe({
    runAttempt: (timeoutMs) => spawnSync(runtime.powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"], {
      cwd: process.cwd(),
      env,
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024,
    }),
  });
}

/** Fails closed after opt-in; no ambient runtime/candidate fallback is allowed. */
export function resolveWindowsRuntime(): WindowsRuntimePin {
  if (process.platform !== "win32") throw new Error("required real Windows Main acceptance was requested on a non-Windows host");
  const nodeVersion = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(process.versions.node);
  if (!nodeVersion) throw new Error("stable Node version could not be established for the Windows native host");
  if (!stableNodeMeetsSecurityFloor(process.versions.node)) {
    throw new Error(`Windows native Main acceptance requires stable ${NODE_SECURITY_FLOOR_TEXT}`);
  }

  // Refuse real executor capabilities before constructing the allowlisted test env.
  assertNoRoleOrCatalogMarkers(process.env);
  const agentPin = process.env.PI_REVIEW_GATE_INSTALLED_AGENT?.trim();
  const binPin = process.env.PI_REVIEW_GATE_INSTALLED_PI_BIN?.trim();
  const versionPin = process.env.PI_REVIEW_GATE_EXPECT_PI_VERSION?.trim();
  const candidatePin = process.env.PI_REVIEW_GATE_CANDIDATE_ENTRY?.trim();
  if (!agentPin || !binPin || !versionPin || !candidatePin) {
    throw new Error("Windows native Main acceptance requires explicit staged candidate and pinned public Pi runtime env");
  }
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error("Windows SystemRoot is unavailable for ConPTY/PowerShell");

  const { agentDir, piExecutable } = resolvePiRuntime(agentPin, binPin, versionPin);
  const candidate = resolveCandidate(candidatePin);
  const moduleRoots = requireModuleRoots(agentDir, candidate.packageRoot);
  const powershell = locateWindowsPowerShell(systemRoot);
  return {
    ...candidate,
    agentDir,
    piExecutable,
    version: "1.12.0",
    nodePath: moduleRoots.nodePath,
    pty: moduleRoots.pty,
    ptyModulePath: moduleRoots.ptyModulePath,
    powershell,
  };
}

export function assertNoRoleOrCatalogMarkers(env: NodeJS.ProcessEnv = process.env): void {
  assert.equal(Object.hasOwn(env, ROLE_ENV), false, "native Windows test cannot run with PI_REVIEW_GATE_RUNTIME_ROLE");
  assert.equal(Object.hasOwn(env, TOOL_CATALOG_ENV), false, "native Windows test cannot run with PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG");
}

export function createNativeAgentRoot(root: string): string {
  const agentDir = createOwnedDirectory(root, "native-agent");
  writeOwnedFile(join(agentDir, "review-gate.json"), JSON.stringify({
    enabled: true,
    review: { activeReviewers: [] },
    externalAgents: {},
    execution: { workerResources: {}, routes: { execute: [], research: [] } },
  }, null, 2));
  return agentDir;
}

/**
 * The one supported synthetic-native-agent settings boundary. Pi's
 * `resolveProjectTrusted` (core/project-trust.js) gates any workspace under a
 * `.agents/skills` ancestor behind its interactive "Trust project folder?"
 * prompt. The harness gives the native child a disposable fake HOME while the
 * owned workspace stays under the real user profile tree, so the real
 * `~/.agents/skills` becomes an untrusted project resource ancestor of every
 * owned workspace. An unconfigured synthetic agent therefore shows that prompt,
 * which the harness never answers: a genuine native child blocks and never
 * reaches session_start. Explicitly DENYING project trust in the disposable
 * synthetic agent's own settings makes Pi skip those ambient resources without
 * a prompt, so the harness keeps a hermetic boundary and never trusts or loads
 * real user configuration. Production policy and the user's own agent
 * directory are untouched; only the task-created synthetic agent root is
 * configured.
 */
export function ownedNativeSettings(): { defaultProjectTrust: "never"; radiusIntroShown: true } {
  // Native input witnesses start at the ordinary prompt, after Pi's intro.
  return { defaultProjectTrust: "never", radiusIntroShown: true };
}

/**
 * Writes the synthetic native agent root's deterministic settings before any
 * native child is spawned. Refuses a non task-created agent directory and an
 * already-present settings file (exclusive create), so it can never change an
 * unowned root's policy or clobber user state.
 */
export function denyAmbientNativeProjectTrust(nativeAgentDir: string): void {
  assertCreatedDirectoryIdentity(nativeAgentDir);
  assertRealDirectory(nativeAgentDir);
  writeFileSync(join(nativeAgentDir, "settings.json"), `${JSON.stringify(ownedNativeSettings(), null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
}

export function boundedJsonl<T extends object>(path: string, maximumBytes = MAX_JOURNAL_BYTES): T[] {
  try {
    const stats = lstatSync(path, { bigint: true });
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > BigInt(maximumBytes)) {
      throw new Error("bounded journal is not a regular file within its byte limit");
    }
    if (fixtureCreationReceipt(path) !== undefined) assertCreatedFileIdentity(path);
    const records: T[] = [];
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("journal line is not a JSON object");
        }
        records.push(parsed as T);
      } catch {
        if (index === lines.length - 1 && !text.endsWith("\n")) continue;
        throw new Error("bounded journal contains a malformed complete JSONL record");
      }
    }
    return records;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function readNativeRecords(path: string): NativeJournalRecord[] {
  return boundedJsonl<NativeJournalRecord>(path);
}

export function readPtyRecords(path: string): PtyJournalRecord[] {
  return boundedJsonl<PtyJournalRecord>(path);
}

function frameText(surface: TerminalSurface): string {
  return surface.frame().lines.map(stripGeneratedSgr).join("\n");
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLocaleLowerCase("en-US") === right.toLocaleLowerCase("en-US")
    : left === right;
}

function selectedRosterLabel(frame: string): string | undefined {
  // Main's settled wide layout gives the sidebar its leftmost 35 columns. The
  // strict roster parser reads the complete title-only card and the ordered
  // actions, and never mistakes the right-pane Editor prompt for a row.
  return selectedRosterEntry(frame, SIDEBAR_COLUMNS)?.label;
}

/**
 * The observer-recorded canonical display caption for one native session. A
 * session's startup caption may begin unavailable and settle to the public
 * stored name or Pi's no-messages fallback; a missing caption is never guessed.
 */
function requireRecordedDisplayName(record: NativeJournalRecord, description: string): string {
  const displayName = record.displayName;
  if (typeof displayName !== "string" || displayName.length === 0) {
    throw new Error(`${description}: native observer recorded no canonical display caption`);
  }
  return displayName;
}

/**
 * Complete, non-guessed witness that a successful New/creation transferred Main
 * input ownership to the exact observed child without a second host-row Enter:
 * the active outer header is that child's own canonical caption, the single
 * sidebar highlight is its own row, the complete Main-focused roster footer is
 * drawn inside the still-visible wide sidebar pane, and the native pane draws
 * its width-correct bordered EMPTY editor. A header alone, a partial roster, a
 * stale sidebar-only footer, or a missing/partial native pane never satisfies
 * it.
 */
export function isWindowsMainOwnerFrame(text: string, displayName: string): boolean {
  return isWindowsOwnerSurface(text, displayName)
    && nativeEditorBlockEmpty(text, SIDEBAR_COLUMNS, WINDOWS_NATIVE_COLS);
}

/** Owner header, single highlight, and complete Main-focused footer. */
function isWindowsOwnerSurface(text: string, displayName: string): boolean {
  return frameHeaderMatches(text, displayName)
    && rosterTitleMatches(selectedRosterLabel(text), displayName)
    && isCompleteMainFocusedRoster(text);
}

/**
 * The native pane's bordered editor block, read at the exact wide geometry, is
 * a full-width horizontal rule, one content row, and the same-width closing
 * rule. Returns true only while that content row is EMPTY; a missing, partial,
 * or wrong-width border never passes. The native content grammar is the shared
 * POSIX editor-content matcher, so no draft punctuation is re-derived here.
 */
function nativeEditorBlockEmpty(text: string, sidebarColumns: number, nativeWidth: number): boolean {
  if (!Number.isSafeInteger(sidebarColumns) || sidebarColumns < 12 || sidebarColumns > 1000) return false;
  if (!Number.isSafeInteger(nativeWidth) || nativeWidth < 20 || nativeWidth > 1000) return false;
  const rule = "─".repeat(nativeWidth);
  const pane = text.split("\n").slice(1).map((line) => stripGeneratedSgr(line).slice(sidebarColumns + 1));
  const trimmed = pane.map((line) => line.trimEnd());
  for (let index = 0; index + 2 < pane.length; index += 1) {
    if (trimmed[index] !== rule) continue;
    if (nativeEditorContentMatches(pane[index + 1] ?? "", "") && trimmed[index + 2] === rule) return true;
  }
  return false;
}

/**
 * Session-aware draft frame for one exact owner: the owner header, single
 * highlight, complete Main-focused footer, and a width-correct bordered native
 * editor whose content row is EXACTLY this draft. Reuses the shared POSIX
 * restored-native-editor witness, so a stale narrow frame, a partial border, or
 * an appended/altered draft is rejected.
 */
export function isWindowsOwnerDraftFrame(text: string, displayName: string, draft: string): boolean {
  return isWindowsOwnerSurface(text, displayName)
    && restoredNativeEditorFrame(text, {
      ownerLabel: displayName,
      draft,
      sidebarColumns: SIDEBAR_COLUMNS,
      nativeWidth: WINDOWS_NATIVE_COLS,
    });
}

function workspaceFieldEmpty(frame: string): boolean {
  try {
    assertNativeEditorFieldEmpty(frame, NEW_FORM_PATH_LABEL);
    return true;
  } catch {
    return false;
  }
}

function writeMetadata(path: string, record: Record<string, unknown>): void {
  appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
}

export interface WindowsOwnedSession {
  /** Latest canonical caption/name observed for this child (updated on rename). */
  label: string;
  readonly workspace: string;
  readonly record: NativeJournalRecord;
}

/**
 * Direct-Main session with the observer-recorded canonical display caption that
 * the strict automatic-New ownership and draft witnesses require. It remains a
 * subtype of the shared `WindowsOwnedSession`, which the launcher harness uses
 * for its own caption-bearing New witness.
 */
export interface WindowsMainOwnedSession extends WindowsOwnedSession {
  /** Observer-recorded canonical display caption for the exact native session. */
  displayName: string;
}

interface MainResult {
  readonly status: number;
  readonly threw: boolean;
  readonly forceAttempted: boolean;
  readonly journalFailed: boolean;
  readonly unresolvedSpawns: number;
  readonly unexitedSpawns: number;
  readonly stdinIsTTY: boolean;
  readonly stdoutIsTTY: boolean;
  readonly sameInputStream: boolean;
  readonly sameOutputStream: boolean;
  readonly rawBefore: unknown;
  readonly rawAfter: unknown;
}

/**
 * Pinned @lydell/node-pty 1.2.0-beta.15 with useConptyDll leaves its owned
 * conout reader Worker running after a natural exit: kill() disposes it only
 * on future output, which cannot arrive once onExit fired. After the actual
 * exit, close the exact PTY through public kill() (native PTY token, no PID
 * enumeration on the DLL path) and terminate only that reader Worker so the
 * test file ends naturally. Any other shape fails closed before kill().
 */
export async function closeExitedOwnedConptyReader(pty: NativePtyHandle): Promise<void> {
  const agent = (pty as unknown as { _agent?: { _useConptyDll?: unknown; _conoutSocketWorker?: { _worker?: unknown } } })._agent;
  const reader = agent?._conoutSocketWorker?._worker;
  if (agent?._useConptyDll !== true || !(reader instanceof Worker)) {
    throw new Error("exited outer PTY is not the pinned ConPTY-DLL shape with an owned reader Worker");
  }
  pty.kill(); // Exact public outer PTY handle, no signal argument.
  await reader.terminate();
}

export class WindowsMainPtyDriver {
  readonly pty: NativePtyHandle;
  /**
   * The bundled-ConPTY option requested by this driver's public outer spawn.
   * This records the request, not independent runtime backend activation.
   */
  readonly outerUseConptyDll: boolean;
  readonly root: string;
  readonly optionsFile: string;
  readonly resultFile: string;
  readonly observerFile: string;
  readonly providerJournal: string;
  readonly ptyJournal: string;
  readonly forceJournal: string;
  /** Fixed-vocabulary runner startup trace (diagnosis only; see the runner trace fixture). */
  readonly stageJournal: string;
  readonly surface: TerminalSurface;
  readonly frameSignal = new ChangeSignal();
  readonly outputSignal = new ChangeSignal();
  readonly journalSignal = new ChangeSignal();
  readonly exitSignal = new ChangeSignal();
  readonly replyLog: string[] = [];
  /**
   * Genuine post-parse outer VT input-mode witnesses. Filled only from the
   * real outer TerminalSurface onChange callback (post-parse) and one
   * flush-completed read before the pre-quit assertions, and bounded to at
   * most one unmodified representative per truth class of the three existing
   * pre-quit predicates — never by data-chunk count.
   */
  private readonly modeWitnesses = new ModeWitnessLedger();
  /** Fresh numeric-only Main mode-request census taken before pre-Quit (diagnosis only). */
  private mainCensus?: MainModeCensusSnapshot;
  /** Fresh numeric-only native-child original-stdout census correlated to the actual owner (diagnosis only). */
  private nativeCensus?: NativeStdoutCensusSnapshot;
  /** The positively admitted original Main PID, bound at first welcome-frame admission. */
  private readonly mainPidBinding = new OriginalMainPidBinding();
  private readonly censusRootChain: DirectoryChainEntry[];
  readonly logWatcher: FSWatcher;
  readonly nativeWatcher: FSWatcher;
  readonly providerWatcher: FSWatcher;
  exitEvent?: NativePtyExit;
  frameRevision = 0;
  outputRevision = 0;
  sidebarVisible = true;
  focus: "sidebar" | "form" | "main" = "sidebar";
  private outputTail = "";
  private currentFrame = "";
  private parserError?: Error;
  private sawAlternateEnter = false;
  private sawAlternateLeave = false;
  private readonly dataSubscription: { dispose(): void };
  private readonly exitSubscription: { dispose(): void };
  private readonly initialModes: ReturnType<TerminalSurface["inputModes"]>;
  private forced = false;
  /** Bounded numeric output metadata for the startup diagnostic; never content. */
  private readonly spawnedAt = performance.now();
  private dataChunks = 0;
  private dataChars = 0;
  private firstDataMs?: number;
  private lastDataMs?: number;

  private constructor(options: {
    pty: NativePtyHandle;
    outerUseConptyDll: boolean;
    root: string;
    optionsFile: string;
    resultFile: string;
    observerFile: string;
    providerJournal: string;
    ptyJournal: string;
    forceJournal: string;
    stageJournal: string;
    logWatcher: FSWatcher;
    nativeWatcher: FSWatcher;
    providerWatcher: FSWatcher;
  }) {
    this.pty = options.pty;
    this.outerUseConptyDll = options.outerUseConptyDll;
    this.root = options.root;
    assertCreatedDirectoryIdentity(this.root);
    // The census root chain is retained from driver creation, never
    // re-baselined at request time: a change between construction and the
    // census exchange must fail closed, not become the new baseline.
    this.censusRootChain = captureDirectoryChainIdentity(this.root);
    this.optionsFile = options.optionsFile;
    this.resultFile = options.resultFile;
    this.observerFile = options.observerFile;
    this.providerJournal = options.providerJournal;
    this.ptyJournal = options.ptyJournal;
    this.forceJournal = options.forceJournal;
    this.stageJournal = options.stageJournal;
    this.logWatcher = options.logWatcher;
    this.nativeWatcher = options.nativeWatcher;
    this.providerWatcher = options.providerWatcher;
    this.surface = new TerminalSurface(WINDOWS_OUTER_COLS, WINDOWS_OUTER_ROWS, {
      onReply: (reply) => {
        this.replyLog.push(reply);
        try { this.pty.write(reply); } catch { /* exact outer PTY may have exited */ }
      },
      onChange: () => {
        // The real outer surface invokes onChange only after xterm finished
        // parsing the queued writes, so this read is a genuine post-parse
        // observation of the same outer terminal — never a pre-parse sample.
        this.recordPostParseInputModes();
        this.refreshFrame();
      },
    });
    this.initialModes = this.surface.inputModes();
    this.refreshFrame();
    this.dataSubscription = this.pty.onData((data) => this.onData(data));
    this.exitSubscription = onExitWithCode(this.pty, (event) => {
      this.exitEvent = event;
      this.exitSignal.notify();
      this.frameSignal.notify();
    });
    this.logWatcher.on("change", () => this.journalSignal.notify());
    this.nativeWatcher.on("change", () => this.journalSignal.notify());
    this.providerWatcher.on("change", () => this.journalSignal.notify());
  }

  static start(options: {
    readonly root: string;
    readonly runtime: WindowsRuntimePin;
    readonly nativeAgentDir: string;
    readonly home: string;
    readonly temporary: string;
    readonly stateRoot: string;
    readonly fixtureState: string;
    readonly workspaceA: string;
    readonly workspaceB: string;
    /** Select the offline fixture's scripted model, so a message gets an answer. */
    readonly scriptedModel?: true;
  }): WindowsMainPtyDriver {
    const runnerFixture = realpathSync(WINDOWS_RUNNER_FIXTURE);
    const mainEntry = options.runtime.mainEntry;
    assertRealDirectory(options.root);
    assertRealDirectory(options.stateRoot);
    const optionsFile = join(options.root, "main-options.json");
    const resultFile = join(options.root, "main-result.json");
    const observerFile = join(options.root, "observer", "native-main.jsonl");
    const providerJournal = join(options.fixtureState, "provider-journal.jsonl");
    const ptyJournal = join(options.root, "pty-events.jsonl");
    const forceJournal = join(options.root, "force-events.jsonl");
    const stageJournal = join(options.root, "runner-stages.jsonl");
    for (const path of [observerFile, providerJournal, ptyJournal, forceJournal, stageJournal]) writeOwnedFile(path, "");

    const args = [
      "--offline", "--no-context-files", "--no-themes", "--no-tools",
      "--extension", realpathSync(NATIVE_OBSERVER_FIXTURE),
      "--extension", realpathSync(NATIVE_PROVIDER_FIXTURE),
    ];
    const nativeEnv: NodeJS.ProcessEnv = {
      PATH: safeWindowsPath(process.env.SystemRoot ?? process.env.WINDIR!),
      SystemRoot: process.env.SystemRoot ?? process.env.WINDIR,
      WINDIR: process.env.WINDIR ?? process.env.SystemRoot,
      HOME: options.home,
      USERPROFILE: options.home,
      TEMP: options.temporary,
      TMP: options.temporary,
      TMPDIR: options.temporary,
      NODE_PATH: options.runtime.nodePath,
      TERM: "xterm-256color",
      PI_CODING_AGENT_DIR: options.nativeAgentDir,
      PI_REVIEW_GATE_CANDIDATE_ENTRY: options.runtime.candidateEntry,
      PI_REVIEW_GATE_INSTALLED_AGENT: options.runtime.agentDir,
      PI_REVIEW_GATE_INSTALLED_PI_BIN: process.env.PI_REVIEW_GATE_INSTALLED_PI_BIN,
      PI_REVIEW_GATE_EXPECT_PI_VERSION: options.runtime.version,
      PI_OFFLINE: "1",
      PI_TELEMETRY: "0",
      PRG_SESSION_HOST_NATIVE_MAIN_OBSERVER_FILE: observerFile,
      PRG_FIXTURE_AGENT_DIR: options.runtime.agentDir,
      PRG_FIXTURE_STATE_DIR: options.fixtureState,
      ...(options.scriptedModel === undefined ? { PRG_FIXTURE_NO_AUTO_MODEL: "1" } : {}),
      PRG_SESSION_HOST_NATIVE_CENSUS_ROOT: options.root,
      NODE_OPTIONS: nativeCensusNodeOptions(),
    };
    assertNoRoleOrCatalogMarkers(nativeEnv);
    assert.deepEqual(Object.keys(nativeEnv).filter((name) => CREDENTIAL_NAME.test(name)), [],
      "allowlisted native Windows child environment contains no credential-like variable names");
    writeOwnedFile(optionsFile, JSON.stringify({
      packageRoot: options.runtime.packageRoot,
      piExecutable: options.runtime.piExecutable,
      stateRoot: options.stateRoot,
      toggleKey: "f8",
      args,
      env: nativeEnv,
    }));

    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR!;
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: safeWindowsPath(systemRoot),
      SystemRoot: systemRoot,
      WINDIR: process.env.WINDIR ?? systemRoot,
      HOME: options.home,
      USERPROFILE: options.home,
      TEMP: options.temporary,
      TMP: options.temporary,
      TMPDIR: options.temporary,
      APPDATA: join(options.home, "AppData", "Roaming"),
      LOCALAPPDATA: join(options.home, "AppData", "Local"),
      NODE_PATH: options.runtime.nodePath,
      TERM: "xterm-256color",
      PRG_SESSION_HOST_WINDOWS_MAIN_ENTRY: mainEntry,
      PRG_SESSION_HOST_WINDOWS_OPTIONS: optionsFile,
      PRG_SESSION_HOST_WINDOWS_RESULT: resultFile,
      PRG_SESSION_HOST_WINDOWS_PTY_JOURNAL: ptyJournal,
      PRG_SESSION_HOST_WINDOWS_FORCE_JOURNAL: forceJournal,
      PRG_SESSION_HOST_WINDOWS_STAGE_JOURNAL: stageJournal,
      PRG_SESSION_HOST_WINDOWS_PTY_MODULE: options.runtime.ptyModulePath,
      PRG_SESSION_HOST_WINDOWS_BASELINE: WINDOWS_BASELINE,
      PI_REVIEW_GATE_CANDIDATE_ENTRY: options.runtime.candidateEntry,
      PI_REVIEW_GATE_INSTALLED_AGENT: options.runtime.agentDir,
      PI_REVIEW_GATE_INSTALLED_PI_BIN: process.env.PI_REVIEW_GATE_INSTALLED_PI_BIN,
      PI_REVIEW_GATE_EXPECT_PI_VERSION: options.runtime.version,
      PI_REVIEW_GATE_REQUIRE_WINDOWS_SESSION_HOST: "1",
      ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS }),
    };
    // Main's trusted PowerShell helpers inherit this env. Copy only the fixed
    // Windows OS runtime names of the console probe's passing `profile` control.
    for (const name of WINDOWS_OS_ENV_NAMES) {
      const value = process.env[name];
      if (typeof value === "string" && value.length > 0) hostEnv[name] = value;
    }
    assertNoRoleOrCatalogMarkers(hostEnv);
    assert.deepEqual(Object.keys(hostEnv).filter((name) => CREDENTIAL_NAME.test(name)), [],
      "allowlisted Windows host environment contains no credential-like variable names");
    const logWatcher = watch(options.root);
    const nativeWatcher = watch(dirname(observerFile));
    const providerWatcher = watch(options.fixtureState);
    // Request the same public bundled-ConPTY option as the shipped source path.
    // Retain the requested boolean, without treating it as independent proof of
    // backend activation or successful mouse/device-attributes behavior.
    const outerSpawnOptions = {
      name: "xterm-256color",
      cols: WINDOWS_OUTER_COLS,
      rows: WINDOWS_OUTER_ROWS,
      cwd: process.cwd(),
      env: hostEnv,
      encoding: "utf8" as const,
      useConptyDll: true,
    };
    let pty: NativePtyHandle;
    try {
      pty = options.runtime.pty.spawn(process.execPath, [runnerFixture], outerSpawnOptions);
    } catch (error) {
      logWatcher.close();
      nativeWatcher.close();
      providerWatcher.close();
      throw new Error(`public Windows ConPTY spawn failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
    // Public ConPTY publishes pid asynchronously after its data pipe connects.
    // Wire the exact returned handle immediately, including failure teardown;
    // require its positive public PID with the actual welcome frame, not at
    // synchronous spawn return. No private ready event or guessed PID is used.
    try {
      return new WindowsMainPtyDriver({
        pty,
        outerUseConptyDll: outerSpawnOptions.useConptyDll,
        root: options.root,
        optionsFile,
        resultFile,
        observerFile,
        providerJournal,
        ptyJournal,
        forceJournal,
        stageJournal,
        logWatcher,
        nativeWatcher,
        providerWatcher,
      });
    } catch (error) {
      writeMetadata(forceJournal, { type: "outer_pty_force_attempt", pid: Number(pty.pid) });
      try { pty.kill(); } catch { /* exact newly owned public outer PTY, no signal */ }
      logWatcher.close();
      nativeWatcher.close();
      providerWatcher.close();
      throw error;
    }
  }

  records(): NativeJournalRecord[] {
    return readNativeRecords(this.observerFile);
  }

  ptyRecords(): PtyJournalRecord[] {
    return readPtyRecords(this.ptyJournal);
  }

  providerRecords(): Record<string, unknown>[] {
    return boundedJsonl<Record<string, unknown>>(this.providerJournal);
  }

  private onData(data: string): void {
    const at = performance.now() - this.spawnedAt;
    this.firstDataMs ??= at;
    this.lastDataMs = at;
    this.dataChunks += 1;
    this.dataChars += data.length;
    this.outputRevision += 1;
    this.outputSignal.notify();
    this.outputTail = (this.outputTail + data).slice(-512 * 1024);
    this.sawAlternateEnter ||= this.outputTail.includes("\x1b[?1049h");
    this.sawAlternateLeave ||= this.outputTail.includes("\x1b[?1049l");
    try {
      this.surface.write(data);
      // Input modes are observed only in the genuine post-parse onChange
      // callback (and one flush-completed read before the pre-quit
      // assertions); this pre-parse sample point records no witness, so no
      // synthetic or stale mode state becomes acceptance evidence.
      this.refreshFrame();
    } catch {
      this.parserError = new Error("actual ConPTY output could not be parsed by the public terminal surface");
    }
  }

  private refreshFrame(): void {
    try {
      this.currentFrame = frameText(this.surface);
      this.frameRevision += 1;
      this.frameSignal.notify();
    } catch {
      this.parserError = new Error("actual ConPTY frame could not be read");
    }
  }

  /**
   * Records the outer VT's current input modes as a genuine post-parse
   * witness. Only the real TerminalSurface onChange callback (which runs after
   * xterm parsed a write) and one flush-completed read before the pre-quit
   * assertions call this; the pre-parse sample point in onData does not, so no
   * synthetic or pre-parse mode state becomes acceptance evidence.
   */
  private recordPostParseInputModes(): void {
    try {
      this.modeWitnesses.record(this.surface.inputModes());
    } catch {
      this.parserError = new Error("actual outer VT input modes could not be read after parsing");
    }
  }

  /** Bounded genuine post-parse mode witnesses, one per preserved truth class. */
  get modeSnapshots(): readonly ReturnType<TerminalSurface["inputModes"]>[] {
    return this.modeWitnesses.representatives;
  }

  /**
   * Bounded, metadata-only context for a failed pre-quit mode assertion. It
   * reports the retained truth classes and fixed-known mode-sequence
   * counts/booleans of the existing bounded outer PTY tail. These hints do not
   * establish negotiation or a lost observation: earlier bytes may be outside
   * the tail, and a set/reset pair may share one parse batch. It emits
   * no raw frame, transcript, environment, path, prompt, or native user string
   * and asserts no cause.
   */
  private modeWitnessDiagnostic(): string {
    return formatModeWitnessDiagnostic({
      outputTail: this.outputTail,
      representatives: this.modeWitnesses.representatives,
      deviceAttributesReplies: this.replyLog.filter((reply) => /^\x1b\[\?[\d;]*c$/.test(reply)).length,
      kittyQueryReplies: this.replyLog.filter((reply) => /^\x1b\[\?\d+u$/.test(reply)).length,
      alternateBufferEntered: this.sawAlternateEnter,
      alternateBufferLeft: this.sawAlternateLeave,
    });
  }

  currentText(): string {
    if (this.parserError) throw this.parserError;
    return this.currentFrame;
  }

  async waitFrame(predicate: (frame: string) => boolean, description: string, after = -1, timeoutMs = WINDOWS_EVENT_TIMEOUT_MS): Promise<void> {
    await this.frameSignal.waitFor(() => {
      if (this.exitEvent && !(this.frameRevision > after && predicate(this.currentText()))) {
        throw new Error("outer Main ConPTY exited before the expected frame");
      }
      return this.frameRevision > after && predicate(this.currentText());
    }, timeoutMs, description).catch((error: unknown) => {
      const tail = this.currentText().split("\n").filter((line) => line.trim()).slice(-12).join(" | ").slice(0, 2_000);
      throw new Error(`${description}: ${error instanceof Error ? error.message : "bounded frame wait failed"}; frame=${tail}; ${this.startupDiagnostic()}`);
    });
  }

  /**
   * Bounded fixed-metadata startup diagnostic (Refs #494): outer exit state,
   * numeric output/reply counts, the runner's MainResult flags when present,
   * journal record counts, and the fixed-vocabulary runner startup trace. It
   * never includes terminal text, argv, environment, paths, or transcripts,
   * and it asserts no cause. Diagnosis only: it never changes a wait.
   */
  startupDiagnostic(): string {
    try {
      let result: Record<string, unknown> | undefined | "unreadable";
      try {
        const stats = lstatSync(this.resultFile, { bigint: true });
        if (!stats.isFile() || stats.isSymbolicLink() || stats.size > BigInt(MAX_RESULT_BYTES)) result = "unreadable";
        else {
          const parsed: unknown = JSON.parse(readFileSync(this.resultFile, "utf8"));
          result = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : "unreadable";
        }
      } catch (error) {
        result = (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
      }
      const count = (read: () => readonly unknown[]): number | "unreadable" => {
        try { return read().length; } catch { return "unreadable"; }
      };
      let trace: readonly Record<string, unknown>[] | "unreadable";
      try {
        trace = boundedJsonl<Record<string, unknown>>(this.stageJournal, MAX_STARTUP_TRACE_BYTES);
      } catch {
        trace = "unreadable";
      }
      let pidKnown = false;
      try { pidKnown = Number.isSafeInteger(Number(this.pty.pid)) && Number(this.pty.pid) > 0; } catch { pidKnown = false; }
      let baselineVisible = false;
      try { baselineVisible = frameText(this.surface).includes(WINDOWS_BASELINE); } catch { baselineVisible = false; }
      return formatWindowsStartupDiagnostic({
        elapsedMs: performance.now() - this.spawnedAt,
        outerExit: this.exitEvent,
        outerPidKnown: pidKnown,
        dataChunks: this.dataChunks,
        dataChars: this.dataChars,
        firstDataMs: this.firstDataMs,
        lastDataMs: this.lastDataMs,
        alternateEnter: this.sawAlternateEnter,
        alternateLeave: this.sawAlternateLeave,
        baselineVisible,
        cursorReportReplies: this.replyLog.filter((reply) => /^\x1b\[\d+;\d+R$/u.test(reply)).length,
        deviceAttributeReplies: this.replyLog.filter((reply) => /^\x1b\[\?[\d;]*c$/u.test(reply)).length,
        ptySpawnRecords: count(() => this.ptyRecords()),
        nativeRecords: count(() => this.records()),
        result,
        trace,
      });
    } catch {
      return "startup{unavailable}";
    }
  }

  /**
   * Durable observer-journal readiness. The native observer, PTY, and provider
   * journals are append-only files whose only live trigger is this driver's
   * `fs.watch` notification, which can be coalesced or never delivered, so the
   * three journal waits use the shared bounded `waitForRecheck` - as the
   * public-Main, Saved-Main, POSIX-launcher, and Windows-launcher harnesses do:
   * the unchanged predicate, the single original absolute deadline, and
   * `notify()` as the fast path, plus the shared bounded re-evaluation and one
   * final re-evaluation at that deadline, which never resets or extends it.
   * Predicate exceptions keep their typed bounded failure. Frame, output,
   * silence, exit, and census/guard exchange waits are deliberately unchanged.
   */
  async waitForNative(predicate: (records: NativeJournalRecord[]) => boolean, description: string, timeoutMs = WINDOWS_EVENT_TIMEOUT_MS): Promise<NativeJournalRecord[]> {
    await this.journalSignal.waitForRecheck(() => predicate(this.records()), timeoutMs, description);
    return this.records();
  }

  /** Durable PTY-journal readiness on the same bounded recheck core (see `waitForNative`). */
  async waitForPty(predicate: (records: PtyJournalRecord[]) => boolean, description: string, timeoutMs = WINDOWS_EVENT_TIMEOUT_MS): Promise<PtyJournalRecord[]> {
    await this.journalSignal.waitForRecheck(() => predicate(this.ptyRecords()), timeoutMs, description);
    return this.ptyRecords();
  }

  /** Durable provider-journal readiness on the same bounded recheck core (see `waitForNative`). */
  async waitForProvider(predicate: (records: Record<string, unknown>[]) => boolean, description: string, timeoutMs = WINDOWS_EVENT_TIMEOUT_MS): Promise<Record<string, unknown>[]> {
    await this.journalSignal.waitForRecheck(() => predicate(this.providerRecords()), timeoutMs, description);
    return this.providerRecords();
  }

  /**
   * The unchanged notification-driven outer-exit wait - same predicate, same
   * absolute deadline, same fail-closed rejection - with the existing bounded
   * startup diagnostic appended when it fails, so a stalled exit reports the
   * runner's actual Main return/result presence and flags the driver already
   * holds instead of only "deadline exceeded". Diagnosis only: the appended
   * metadata never satisfies the wait, never widens or re-arms its deadline,
   * and carries no frame text, argv, environment, path, or transcript.
   */
  async waitForExit(timeoutMs = WINDOWS_EVENT_TIMEOUT_MS): Promise<NativePtyExit> {
    if (!this.exitEvent) {
      await this.exitSignal.waitFor(() => this.exitEvent !== undefined, timeoutMs, "outer public Main PTY exit")
        .catch((error: unknown) => {
          throw new Error(`${error instanceof Error ? error.message : "outer public Main PTY exit: bounded exit wait failed"}; ${this.startupDiagnostic()}`);
        });
    }
    return this.exitEvent!;
  }

  private selectedLabel(): string | undefined {
    return selectedRosterLabel(this.currentText());
  }

  private async send(data: string, description: string, predicate?: (frame: string) => boolean): Promise<void> {
    const before = this.frameRevision;
    this.pty.write(data);
    await this.waitFrame(predicate ?? (() => true), description, before);
  }

  /**
   * One genuine public reserved-chord press, witnessing the two-step contract:
   * hidden -> show + focus; visible Main focus -> focus only (no hide/resize);
   * sidebar-owned focus -> hide to Main. Callers wanting the hide transition
   * must press again explicitly; two presses are never bundled here.
   */
  private async toggleSidebar(): Promise<void> {
    const wasVisible = this.sidebarVisible;
    const wasMainFocus = this.focus === "main";
    const before = this.frameRevision;
    this.pty.write(WINDOWS_KEYS.f8);
    if (!wasVisible) {
      this.sidebarVisible = true;
      this.focus = "sidebar";
    } else if (wasMainFocus) {
      this.focus = "sidebar"; // focus only; visibility and native geometry are untouched
    } else {
      this.sidebarVisible = false;
      this.focus = "main";
    }
    const expectHidden = wasVisible && !wasMainFocus;
    await this.waitFrame((frame) => expectHidden
      ? sidebarRosterHidden(frame, SIDEBAR_COLUMNS)
      : isSidebarFocusedFrame(frame, SIDEBAR_COLUMNS),
    `public F8 ${expectHidden
      ? "hides the sidebar-focused pane and returns Main"
      : wasVisible
        ? "focuses the visible sidebar without hiding or resizing it"
        : "shows and focuses the hidden sidebar"}`, before);
  }

  /**
   * One deliberate public key write for a focused companion acceptance (for
   * example the Network pane), awaiting the next frame that satisfies
   * `predicate`. The caller owns focus bookkeeping: it must return the actual
   * UI to sidebar focus before using any other driver navigation.
   */
  async sendKeys(data: string, description: string, predicate: (frame: string) => boolean,
    timeoutMs = WINDOWS_EVENT_TIMEOUT_MS): Promise<void> {
    const before = this.frameRevision;
    this.pty.write(data);
    await this.waitFrame(predicate, description, before, timeoutMs);
  }

  async ensureSidebarFocus(): Promise<void> {
    if (this.focus === "sidebar" && this.sidebarVisible) return;
    if (this.focus === "form") {
      this.pty.write(WINDOWS_KEYS.escape);
      await this.waitFrame((frame) => !newFormPathRowDrawn(frame) && !frame.includes("Edit native session name"),
        "public Escape cancels an incomplete sidebar form");
      this.focus = "main";
    }
    if (!this.sidebarVisible || this.focus !== "sidebar") await this.toggleSidebar();
    assert.equal(this.focus, "sidebar");
    assert.equal(this.sidebarVisible, true, "establishing sidebar focus leaves the pane visible");
    assert.ok(isSidebarFocusedFrame(this.currentText(), SIDEBAR_COLUMNS),
      "the complete sidebar-only footer proves public sidebar focus");
  }

  async moveRosterTo(label: string): Promise<void> {
    await this.ensureSidebarFocus();
    for (let presses = 0; presses < 8; presses += 1) {
      if (this.selectedLabel() === rosterTitleFor(label)) return;
      const beforeLabel = this.selectedLabel();
      assert.ok(beforeLabel, "actual public Main sidebar exposes a selected row");
      const before = this.frameRevision;
      this.pty.write(WINDOWS_KEYS.down);
      await this.waitFrame((frame) => selectedRosterLabel(frame) !== beforeLabel,
        `sidebar selection advances from ${beforeLabel}`, before);
    }
    assert.equal(this.selectedLabel(), rosterTitleFor(label), `actual Main sidebar selected ${label}`);
  }

  async createNativeSession(workspace: string): Promise<WindowsMainOwnedSession> {
    const canonicalWorkspace = realpathSync(workspace);
    await this.ensureSidebarFocus();
    await this.moveRosterTo("New session");
    await this.send(WINDOWS_KEYS.enter, "Workspace-only New form opens", (frame) => completeNewFormDrawn(frame)
      && !frame.includes("Label:") && !frame.includes("Profile:"));
    this.focus = "form";
    if (!workspaceFieldEmpty(this.currentText())) {
      const before = this.frameRevision;
      this.pty.write(WINDOWS_KEYS.ctrlC);
      await this.waitFrame(workspaceFieldEmpty, "public Path clear binding empties the bordered New Editor content row", before);
    }
    assertNativeEditorFieldEmpty(this.currentText(), NEW_FORM_PATH_LABEL);
    await this.send(canonicalWorkspace, "the selected absolute workspace is visible in the public New form",
      (frame) => {
        try {
          return borderedEditorContentMatches(frame, NEW_FORM_PATH_LABEL, canonicalWorkspace);
        } catch {
          return false;
        }
      });
    const expectedCompletions = windowsDirectoryCompletionCandidates(canonicalWorkspace);
    const beforeFirstEnter = this.frameRevision;
    // Explicitly force completion with Tab so the asynchronous provider is
    // triggered and awaited before submission. For the uniquely matching owned
    // directory, forced Tab accepts the single native result without risking
    // premature submission.
    this.pty.write("\t");
    await this.waitFrame((frame) => {
      try {
        requireFolderCompletedObservation(classifyFirstWorkspaceEnter(frame, expectedCompletions));
        // Only a complete, settled form (no completion menu open) authorises
        // the later Enters.
        return completeNewFormDrawn(frame);
      } catch {
        return false;
      }
    }, "forced Tab accepts the exact owned native directory completion before submission", beforeFirstEnter);
    let afterFirstEnter = this.currentText();
    const firstEnterObservation = classifyFirstWorkspaceEnter(afterFirstEnter, expectedCompletions);
    // Completion evidence is required before submission: a direct submission
    // (form closed without a verified folder completion) is not accepted as
    // proof that the workspace was completed through the native provider.
    const { acceptedPath } = requireFolderCompletedObservation(firstEnterObservation);
    assert.ok(expectedCompletions.includes(acceptedPath),
      "first Enter accepted exactly its owned forward-slash directory completion");
    assert.equal(this.records().some((record) => record.type === "session_start"
      && samePath(record.cwd ?? "", canonicalWorkspace)), false,
    "completion acceptance is not mistaken for a New submission");
    const beforeCreateFocus = this.frameRevision;
    assert.ok(this.currentText().includes(NEW_FORM_PATH_PREFIX), "form remains open after folder completion");
    assert.ok(borderedEditorContentMatches(this.currentText(), NEW_FORM_PATH_LABEL, acceptedPath),
      "the next Enter is authorized only while the accepted exact path remains in the visible Editor body");
    this.pty.write(WINDOWS_KEYS.enter);
    await this.waitFrame((frame) => newFormCreateReady(frame, acceptedPath),
      "Enter moves from the accepted directory to Create session", beforeCreateFocus);
    const beforeSubmit = this.frameRevision;
    this.pty.write(WINDOWS_KEYS.enter);
    await this.waitFrame((frame) => frame.includes("Starting (request ") || !newFormPathRowDrawn(frame),
      "a distinct Enter on Create session submits the accepted directory", beforeSubmit);
    afterFirstEnter = this.currentText();
    assert.ok(afterFirstEnter.includes("Starting (request ") || !newFormPathRowDrawn(afterFirstEnter),
      "New request reached its submitted/closed state before lifecycle ownership is claimed");
    const matchingRecords = await this.waitForNative((records) => records.some((record) => record.type === "session_start"
      && samePath(record.cwd ?? "", canonicalWorkspace)
      && typeof record.sessionId === "string" && record.sessionId.length > 0),
    "real public session_start for the new Workspace-only New");
    const record = matchingRecords.filter((candidate) => candidate.type === "session_start"
      && samePath(candidate.cwd ?? "", canonicalWorkspace)
      && typeof candidate.sessionId === "string").at(-1);
    assert.ok(record, "the new session has a native public session_start record");
    assert.ok(Number.isSafeInteger(record.pid) && record.pid! > 1, "the new session has its exact native process PID");
    assert.equal(record.tty, true, "public session_start confirms native Pi TTY mode");
    assert.equal(record.agentDir, this.records().find((entry) => entry.type === "session_start" && entry.pid === record!.pid)?.agentDir,
      "the new child retains its public native root identity in the lifecycle journal");
    assert.ok(record.sessionFile && isAbsolute(record.sessionFile), "the new session has a public absolute planned session path; no disk file is required before a message");
    const spawnRecords = await this.waitForPty((entries) => entries.some((entry) => entry.type === "pty_spawn"
      && entry.pid === record!.pid && samePath(entry.cwd ?? "", canonicalWorkspace)),
    "actual public node-pty spawn ownership for the new session");
    const matchingSpawns = spawnRecords.filter((entry) => entry.type === "pty_spawn"
      && entry.pid === record!.pid && samePath(entry.cwd ?? "", canonicalWorkspace));
    assert.equal(matchingSpawns.length, 1, "the session_start PID/cwd cross-binds to exactly one actual PTY spawn");
    assert.ok(this.ptyRecords().every((entry) => !(entry.type === "pty_exit" && entry.pid === record!.pid)),
      "the new session remains a live Main-owned PTY after session_start");
    const displayName = requireRecordedDisplayName(record, "new Workspace-only New");
    // A successful explicit New submission activates the created child as the
    // Main input owner without a second host-row Enter: the active outer header
    // is that child's own observed canonical caption (its startup caption may
    // begin unavailable and settle to the public stored name or the
    // no-messages fallback), its row is the single highlight, and the complete
    // Main-focused footer with the wide sidebar pane proves the ownership
    // transfer really happened while the sidebar stays visible.
    await this.waitFrame((frame) => isWindowsMainOwnerFrame(frame, displayName),
      `New completion activates the exact created child ${displayName} as the Main input owner with a complete Main-focused frame`);
    this.focus = "main";
    return { label: displayName, displayName, workspace: canonicalWorkspace, record };
  }

  /**
   * Rename one already-created native row through the real host Edit form,
   * never a child command. The target row is the single highlight established
   * by its creation; the witness distinguishes an active-owner rename (the
   * active header must follow the new caption) from editing an inactive row
   * (the existing owner header must stay byte-for-byte unchanged). Never
   * accept either header indiscriminately.
   */
  async renameNativeSession(session: WindowsMainOwnedSession, name: string): Promise<void> {
    assert.ok(Number.isSafeInteger(session.record.pid) && session.record.pid! > 1 && session.record.sessionId,
      "the rename target is an observer-confirmed native session");
    await this.ensureSidebarFocus();
    assert.ok(rosterTitleMatches(this.selectedLabel(), session.displayName),
      "the observed target row is the single highlight for the public Edit key");
    const activeHeader = frameHeader(this.currentText());
    // Is the Edit target itself the active Main owner? An active-owner rename
    // must follow the new caption; an inactive-row rename must leave the
    // existing owner's header unchanged.
    const targetWasActiveOwner = renderedTitleMatches(activeHeader, session.displayName);
    const beforeEdit = this.frameRevision;
    this.pty.write("e");
    this.focus = "form";
    await this.waitFrame((frame) => {
      if (!frame.includes("Edit native session name")
        || !frame.includes("Current name (display only; type a complete replacement):")
        || !frame.includes("> New name:")) return false;
      try {
        assertNativeEditorFieldEmpty(frame, "> New name:");
        return true;
      } catch {
        return false;
      }
    }, "public Edit form paints a complete, empty replacement body before input", beforeEdit);
    assertNativeEditorFieldEmpty(this.currentText(), "> New name:");
    await this.send(name, "public Edit replacement is entered", (frame) => frame.includes(name));
    this.pty.write(WINDOWS_KEYS.enter);
    const nameRecords = await this.waitForNative((records) => records.some((entry) => entry.type === "native_session_name"
      && entry.pid === session.record.pid && entry.sessionId === session.record.sessionId && entry.storedName === name
      && typeof entry.displayName === "string"),
    `public native observer sees the live SessionManager display-name value ${name}`);
    const nameRecord = nameRecords.filter((entry) => entry.type === "native_session_name"
      && entry.pid === session.record.pid && entry.sessionId === session.record.sessionId && entry.storedName === name
      && typeof entry.displayName === "string").at(-1);
    assert.ok(nameRecord, "the actual stored-name event includes its canonical bounded display caption");
    const displayName = nameRecord.displayName!;
    const headerTruthful = (frame: string): boolean => targetWasActiveOwner
      ? frameHeaderMatches(frame, displayName)
      : frameHeader(frame) === activeHeader;
    await this.waitFrame((frame) => rosterTitleMatches(selectedRosterLabel(frame), displayName) && headerTruthful(frame),
      targetWasActiveOwner
        ? "the renamed active owner reports its new caption as the owner header"
        : "the selected native row renders the new caption while the active owner header is unchanged");
    assert.ok(headerTruthful(this.currentText()), targetWasActiveOwner
      ? "renaming the active owner keeps that same child as the active Main owner under its new caption"
      : "editing an inactive native caption does not transfer active Main ownership");
    session.label = name;
    session.displayName = displayName;
    this.focus = "sidebar";
  }

  async activate(label: string, expectedDraft: string): Promise<void> {
    await this.ensureSidebarFocus();
    await this.moveRosterTo(label);
    const before = this.frameRevision;
    this.pty.write(WINDOWS_KEYS.enter);
    this.focus = "main";
    await this.waitFrame((frame) => isWindowsOwnerDraftFrame(frame, label, expectedDraft),
      `public Enter explicitly activates native row ${label} with its own exact bordered draft`, before);
  }

  async writeDraft(session: WindowsMainOwnedSession, value: string): Promise<void> {
    const before = this.frameRevision;
    this.pty.write(value);
    await this.waitFrame((frame) => isWindowsOwnerDraftFrame(frame, session.displayName, value),
      `native session ${session.displayName} displays its own exact bordered draft ${value}`, before);
  }

  /**
   * Admits the positively admitted original Main PID exactly once, at first
   * welcome-frame admission. The retained binding is the only PID source for
   * the fresh census request; a later re-read of the handle is never trusted
   * on its own.
   */
  admitOriginalMainPid(): number {
    return this.mainPidBinding.admit(this.pty.pid, this.exitEvent !== undefined);
  }

  /**
   * One fresh numeric-only Main mode-request census through the fixed owned
   * request/reply leaves in the existing fixture root, for use immediately
   * before the strict pre-Quit assertions. The parent writes one exclusive
   * 0600 request bound to a fresh nonce and the retained admitted original
   * Main PID; the runner serves exactly once, binding the same nonce and its
   * genuine process.pid. Both leaves stay retained in the witness tree. The
   * reply is read through a readonly descriptor with BigInt regular-file,
   * identity, and bounded-size checks plus bounded reads and a post-read path
   * check; the fixture root and ancestor identities are revalidated during
   * the exchange. The snapshot is diagnosis only: offered mode requests never
   * prove negotiated or delivered terminal state, and a missing, replaced,
   * or uncertain reply fails closed under the existing bounded
   * ChangeSignal/deadline mechanics. The reply also carries an independent
   * bounded active-pane group observed transparently through the original
   * candidate manager/sidebar classes; it reports current getter inputs of the
   * actual pane (owner presence, host focus, matching live row, and parsed
   * input modes) and never a mirror decision, terminal write, or delivery.
   */
  async requestMainModeCensus(): Promise<MainModeCensusSnapshot> {
    const expectedMainPid = this.mainPidBinding.request(this.pty.pid, this.exitEvent !== undefined);
    const nonce = randomNonce();
    const rootChain = this.censusRootChain;
    if (!directoryChainIdentityUnchanged(rootChain)) {
      throw new Error("fresh Main census original root chain identity changed");
    }
    const requestPath = join(this.root, CENSUS_REQUEST_FILENAME);
    writeOwnedFile(requestPath, JSON.stringify({
      schemaVersion: MAIN_CENSUS_SCHEMA_VERSION,
      nonce,
      expectedMainPid,
    }));
    const replyPath = join(this.root, CENSUS_REPLY_FILENAME);
    let replyIdentity: FileIdentity | undefined;
    let result: MainModeCensusSnapshot | undefined;
    await this.journalSignal.waitFor(() => {
      if (!directoryChainIdentityUnchanged(rootChain)) {
        throw new Error("fresh Main census root chain identity changed during the exchange");
      }
      let preStats: BigIntStats;
      try {
        preStats = lstatSync(replyPath, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      if (!preStats.isFile() || preStats.isSymbolicLink() || preStats.dev <= 0n || preStats.ino <= 0n
        || preStats.size > BigInt(MAX_CENSUS_REPLY_BYTES)) {
        return false;
      }
      if (replyIdentity === undefined) replyIdentity = { dev: preStats.dev, ino: preStats.ino };
      else if (!sameFileIdentity(replyIdentity, { dev: preStats.dev, ino: preStats.ino })) {
        throw new Error("fresh Main census reply identity changed during retained observation");
      }
      let fd: number;
      try {
        fd = openSync(replyPath, "r");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      let payload = "";
      let observedSize = 0n;
      try {
        const stats = fstatSync(fd, { bigint: true });
        if (!stats.isFile() || stats.dev !== preStats.dev || stats.ino !== preStats.ino
          || stats.size > BigInt(MAX_CENSUS_REPLY_BYTES)) {
          return false; // replaced or grew after the pre-stat
        }
        observedSize = stats.size;
        const buffer = Buffer.alloc(Number(stats.size));
        let offset = 0;
        while (offset < buffer.length) {
          const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
          if (read === 0) break; // partial publication cannot be accepted
          offset += read;
        }
        if (offset !== buffer.length) return false;
        // Post-read descriptor validation: growth after the initial fstat can
        // leave a valid JSON prefix that is not the complete file.
        const afterRead = fstatSync(fd, { bigint: true });
        if (!afterRead.isFile() || afterRead.dev !== stats.dev || afterRead.ino !== stats.ino
          || afterRead.size !== stats.size) {
          return false;
        }
        payload = buffer.toString("utf8");
      } finally {
        try { closeSync(fd); } catch { /* exact owned descriptor */ }
      }
      let postStats: BigIntStats;
      try {
        postStats = lstatSync(replyPath, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      if (!postStats.isFile() || postStats.isSymbolicLink()
        || postStats.dev !== preStats.dev || postStats.ino !== preStats.ino
        || postStats.size !== observedSize) {
        throw new Error("fresh Main census reply path identity changed after the bounded read");
      }
      if (!directoryChainIdentityUnchanged(rootChain)) {
        throw new Error("fresh Main census root chain identity changed after the bounded read");
      }
      this.mainPidBinding.request(this.pty.pid, this.exitEvent !== undefined);
      try {
        result = validateMainModeCensusReply(JSON.parse(payload), { nonce, expectedMainPid });
      } catch {
        result = undefined; // one bounded write may be observed before its final bytes
      }
      return result !== undefined;
    }, WINDOWS_EVENT_TIMEOUT_MS, "fresh Main stdout mode census reply");
    const snapshot = result!;
    assert.equal(snapshot.hookActive, true, "the retained Main stdout observation hook is still active at census time");
    assert.equal(snapshot.sameOutputStream, true, "Main retained the same public stdout stream at census time");
    assert.equal(snapshot.observationComplete, true, "the fresh Main stdout census covered its complete supported scope");
    // The independent active-pane group is diagnostic only: it is validated and
    // retained (and surfaced in the bounded failure diagnostic), but it never
    // becomes a gate on the genuine outer-VT assertions. A coherent unknown
    // pane with complete producer counts must not lose the producer evidence.
    this.mainCensus = snapshot;
    return snapshot;
  }

  /**
   * One fresh bounded original-Main-origin native exchange guard reply through
   * the fixed known exclusive leaves in the existing fixture root, for use
   * after the fresh native census receipt and before accepting the native
   * counts. The parent writes one exclusive 0600 request bound to a fresh
   * nonce, the retained admitted original Main PID, the initial arm (Main
   * census) nonce, and the expected original native PID; the runner's armed
   * guard serves at most one reply only while its private armed binding and
   * the fresh current actual scope (owner, focus, live row, session tuple,
   * module identity, self PID, geometry) are all intact. The reply is read
   * through a readonly descriptor with BigInt regular-file, identity, and
   * bounded-size checks plus bounded reads and a post-read path check; the
   * fixture root chain is revalidated during the exchange. A missing,
   * replaced, or uncertain reply fails closed under the existing bounded
   * ChangeSignal/deadline mechanics — never a caption or boolean
   * self-declaration fallback. The raw session id, bootstrap tuple, token,
   * socket path, and instance identity never appear in the request or reply;
   * only the opaque expected proof plus the bounded numeric originals are
   * published.
   */
  private async requestNativeExchangeGuard(expected: {
    readonly ptyPid: number;
    readonly proofNonce: string;
    readonly binding: MainNativeBindingSnapshot;
  }): Promise<NativeExchangeGuardSnapshot> {
    const expectedMainPid = this.mainPidBinding.request(this.pty.pid, this.exitEvent !== undefined);
    if (!directoryChainIdentityUnchanged(this.censusRootChain)) {
      throw new Error("fresh native exchange guard original root chain identity changed");
    }
    const nonce = randomNonce();
    writeOwnedFile(join(this.root, GUARD_REQUEST_FILENAME), JSON.stringify({
      schemaVersion: NATIVE_EXCHANGE_GUARD_SCHEMA_VERSION,
      nonce,
      expectedMainPid,
      proofNonce: expected.proofNonce,
      expectedOriginalNativePID: expected.ptyPid,
    }));
    const replyPath = join(this.root, GUARD_REPLY_FILENAME);
    let replyIdentity: FileIdentity | undefined;
    let result: NativeExchangeGuardSnapshot | undefined;
    await this.journalSignal.waitFor(() => {
      if (!directoryChainIdentityUnchanged(this.censusRootChain)) {
        throw new Error("fresh native exchange guard root chain identity changed during the exchange");
      }
      let preStats: BigIntStats;
      try {
        preStats = lstatSync(replyPath, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      if (!preStats.isFile() || preStats.isSymbolicLink() || preStats.dev <= 0n || preStats.ino <= 0n
        || preStats.size > BigInt(MAX_CENSUS_REPLY_BYTES)) {
        return false;
      }
      if (replyIdentity === undefined) replyIdentity = { dev: preStats.dev, ino: preStats.ino };
      else if (!sameFileIdentity(replyIdentity, { dev: preStats.dev, ino: preStats.ino })) {
        throw new Error("fresh native exchange guard reply identity changed during retained observation");
      }
      let fd: number;
      try {
        fd = openSync(replyPath, "r");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      let payload = "";
      let observedSize = 0n;
      try {
        const stats = fstatSync(fd, { bigint: true });
        if (!stats.isFile() || stats.dev !== preStats.dev || stats.ino !== preStats.ino
          || stats.size > BigInt(MAX_CENSUS_REPLY_BYTES)) {
          return false; // replaced or grew after the pre-stat
        }
        observedSize = stats.size;
        const buffer = Buffer.alloc(Number(stats.size));
        let offset = 0;
        while (offset < buffer.length) {
          const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
          if (read === 0) break; // partial publication cannot be accepted
          offset += read;
        }
        if (offset !== buffer.length) return false;
        const afterRead = fstatSync(fd, { bigint: true });
        if (!afterRead.isFile() || afterRead.dev !== stats.dev || afterRead.ino !== stats.ino
          || afterRead.size !== stats.size) {
          return false;
        }
        payload = buffer.toString("utf8");
      } finally {
        try { closeSync(fd); } catch { /* exact owned descriptor */ }
      }
      let postStats: BigIntStats;
      try {
        postStats = lstatSync(replyPath, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
      if (!postStats.isFile() || postStats.isSymbolicLink()
        || postStats.dev !== preStats.dev || postStats.ino !== preStats.ino
        || postStats.size !== observedSize) {
        throw new Error("fresh native exchange guard reply path identity changed after the bounded read");
      }
      if (!directoryChainIdentityUnchanged(this.censusRootChain)) {
        throw new Error("fresh native exchange guard root chain identity changed after the bounded read");
      }
      try {
        result = validateNativeExchangeGuardCorrelation(JSON.parse(payload), {
          nonce,
          expectedMainPid,
          proofNonce: expected.proofNonce,
          expectedOriginalNativePID: expected.ptyPid,
          binding: expected.binding,
        });
      } catch {
        result = undefined; // one bounded write may be observed before its final bytes
      }
      return result !== undefined;
    }, WINDOWS_EVENT_TIMEOUT_MS, "fresh original-Main native exchange guard reply");
    return result!;
  }

  /**
   * One fresh numeric-only native-child original-stdout census through the
   * fixed exclusive per-native-PID leaves under the existing fixture root,
   * for use immediately after the fresh Main census and before the strict
   * pre-Quit assertions. The Main reply's actual-owner native binding must
   * be complete: the parent cross-checks it against its own pending=>positive
   * pty journal ledger (incarnation), admits the exact per-PID child directory
   * against the retained root chain AND the retained child-directory identity,
   * writes one exclusive 0600 request bound to a fresh nonce and the expected
   * native PID, and reads exactly one reply through readonly descriptor/BigInt
   * identity/bounded-size checks. The reply is correlated against the binding
   * (session epoch and the identical opaque expected proof; the raw session id
   * stays off the wire). At receipt the retained Main PID and the native
   * child's exit state are revalidated so a stale correlation is refused,
   * never certified. Diagnosis only: offered mode requests never prove
   * negotiated or delivered terminal state, and a missing, replaced, or
   * uncertain reply fails closed under the existing bounded
   * ChangeSignal/deadline mechanics.
   *
   * Final original-Main-origin exchange guard: after the fresh native census
   * receipt and before accepting the native counts, one fresh bounded guard
   * reply (requestNativeExchangeGuard) proves that the genuine Main process
   * revalidated its armed private binding and current actual scope. A refusal
   * or timeout keeps the native counts uncertified — never a fallback.
   */
  async requestNativeStdoutCensus(): Promise<NativeStdoutCensusSnapshot> {
    const main = this.mainCensus;
    if (main === undefined) throw new Error("the fresh Main census must be requested before the native census");
    const binding = main.nativeBinding;
    if (binding.scope !== true || binding.complete !== true) {
      throw new Error("the fresh Main census carries no complete actual-owner native binding");
    }
    const ptyPid = binding.ptyPid!;
    const incarnation = binding.incarnation!;
    // The initial arm nonce: the exact fresh Main census nonce under which the
    // runner armed its single original-Main-origin exchange guard and computed
    // the expected private proof. Captured once from the narrowed snapshot so
    // the request/receipt/guard correlation stays strict across the exchange.
    const armNonce = main.nonce;
    // Cross-bind the incarnation from the original pending=>positive ledger.
    const spawns = this.ptyRecords().filter((entry) => entry.type === "pty_spawn" && entry.pid === ptyPid);
    if (spawns.length !== 1 || spawns[0]!.incarnation !== incarnation) {
      throw new Error("the native binding incarnation does not cross-bind to the original PTY ledger");
    }
    if (this.ptyRecords().some((entry) => entry.type === "pty_exit" && entry.pid === ptyPid)) {
      throw new Error("the bound native child already exited before the fresh native census");
    }
    // Admit the exact per-PID child directory against the retained root chain.
    if (!directoryChainIdentityUnchanged(this.censusRootChain)) {
      throw new Error("fresh native census original root chain identity changed");
    }
    const childDir = join(this.root, `native-${ptyPid}`);
    let dirStats: BigIntStats;
    try {
      dirStats = lstatSync(childDir, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("the native child never created its exclusive census directory");
      }
      throw error;
    }
    if (!dirStats.isDirectory() || dirStats.isSymbolicLink() || dirStats.dev <= 0n || dirStats.ino <= 0n) {
      throw new Error("the native census child path is not a regular directory with a positive BigInt identity");
    }
    // The child directory's own identity is retained and rechecked across the
    // exchange: request write, bounded wait, and post-read.
    const childDirIdentity: FileIdentity = { dev: dirStats.dev, ino: dirStats.ino };
    const nonce = randomNonce();
    if (!childDirectoryIdentityUnchanged(childDir, childDirIdentity)) {
      throw new Error("fresh native census child directory identity changed before the request write");
    }
    writeOwnedFile(join(childDir, NATIVE_CENSUS_REQUEST_FILENAME), JSON.stringify({
      schemaVersion: NATIVE_CENSUS_SCHEMA_VERSION,
      nonce,
      // The initial arm (Main census) nonce: the exact fresh nonce under which
      // Main computed the expected private proof, so both sides HMAC the
      // identical tuple and the guard exchange binds the same arm.
      proofNonce: armNonce,
      expectedNativePid: ptyPid,
    }));
    const replyPath = join(childDir, NATIVE_CENSUS_REPLY_FILENAME);
    let replyIdentity: FileIdentity | undefined;
    let result: NativeStdoutCensusSnapshot | undefined;
    let watchFailed = false;
    const signal = new ChangeSignal();
    const watcher = watch(childDir);
    watcher.on("change", () => signal.notify());
    watcher.on("rename", () => signal.notify());
    watcher.on("error", () => {
      watchFailed = true; // diagnostic refusal; the owned watcher closes in finally
      signal.notify();
    });
    try {
      await signal.waitFor(() => {
        if (watchFailed) throw new Error("the native census child directory watch failed");
        if (!directoryChainIdentityUnchanged(this.censusRootChain)) {
          throw new Error("fresh native census root chain identity changed during the exchange");
        }
        if (!childDirectoryIdentityUnchanged(childDir, childDirIdentity)) {
          throw new Error("fresh native census child directory identity changed during the exchange");
        }
        let preStats: BigIntStats;
        try {
          preStats = lstatSync(replyPath, { bigint: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
        if (!preStats.isFile() || preStats.isSymbolicLink() || preStats.dev <= 0n || preStats.ino <= 0n
          || preStats.size > BigInt(MAX_NATIVE_CENSUS_REPLY_BYTES)) {
          return false;
        }
        if (replyIdentity === undefined) replyIdentity = { dev: preStats.dev, ino: preStats.ino };
        else if (!sameFileIdentity(replyIdentity, { dev: preStats.dev, ino: preStats.ino })) {
          throw new Error("fresh native census reply identity changed during retained observation");
        }
        let fd: number;
        try {
          fd = openSync(replyPath, "r");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
        let payload = "";
        let observedSize = 0n;
        try {
          const stats = fstatSync(fd, { bigint: true });
          if (!stats.isFile() || stats.dev !== preStats.dev || stats.ino !== preStats.ino
            || stats.size > BigInt(MAX_NATIVE_CENSUS_REPLY_BYTES)) {
            return false; // replaced or grew after the pre-stat
          }
          observedSize = stats.size;
          const buffer = Buffer.alloc(Number(stats.size));
          let offset = 0;
          while (offset < buffer.length) {
            const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
            if (read === 0) break; // partial publication cannot be accepted
            offset += read;
          }
          if (offset !== buffer.length) return false;
          // Post-read descriptor validation: growth after the initial fstat can
          // leave a valid JSON prefix that is not the complete file.
          const afterRead = fstatSync(fd, { bigint: true });
          if (!afterRead.isFile() || afterRead.dev !== stats.dev || afterRead.ino !== stats.ino
            || afterRead.size !== stats.size) {
            return false;
          }
          payload = buffer.toString("utf8");
        } finally {
          try { closeSync(fd); } catch { /* exact owned descriptor */ }
        }
        let postStats: BigIntStats;
        try {
          postStats = lstatSync(replyPath, { bigint: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
        if (!postStats.isFile() || postStats.isSymbolicLink()
          || postStats.dev !== preStats.dev || postStats.ino !== preStats.ino
          || postStats.size !== observedSize) {
          throw new Error("fresh native census reply path identity changed after the bounded read");
        }
        if (!directoryChainIdentityUnchanged(this.censusRootChain)) {
          throw new Error("fresh native census root chain identity changed after the bounded read");
        }
        if (!childDirectoryIdentityUnchanged(childDir, childDirIdentity)) {
          throw new Error("fresh native census child directory identity changed after the bounded read");
        }
        try {
          result = validateNativeCensusCorrelation(JSON.parse(payload), { nonce, expectedNativePid: ptyPid, binding });
        } catch {
          result = undefined; // one bounded write may be observed before its final bytes
        }
        return result !== undefined;
      }, WINDOWS_EVENT_TIMEOUT_MS, "fresh native stdout census reply");
    } finally {
      try { watcher.close(); } catch { /* exact owned child-directory watch */ }
    }
    // Final original-Main-origin exchange guard: one fresh bounded reply from
    // the genuine Main process revalidating its armed private binding (owner,
    // current native session tuple, original native PID/incarnation, consumed
    // bootstrap) and its current actual scope (focus, live row, surface,
    // module identity, self PID, geometry). The reply is correlated against
    // the Main census binding (identical opaque expected proof). A refusal or
    // timeout keeps the native counts uncertified — never a fallback.
    await this.requestNativeExchangeGuard({ ptyPid, proofNonce: armNonce, binding });
    // Receipt-time revalidation: the retained Main PID must still be the live
    // original Main (no drift, no exit) and the bound native child must not
    // have exited during the asynchronous exchange. A stale correlation is
    // refused, never certified.
    this.mainPidBinding.request(this.pty.pid, this.exitEvent !== undefined);
    if (this.ptyRecords().some((entry) => entry.type === "pty_exit" && entry.pid === ptyPid)) {
      throw new Error("the bound native child exited during the fresh native census exchange");
    }
    const receiptSpawns = this.ptyRecords().filter((entry) => entry.type === "pty_spawn" && entry.pid === ptyPid);
    if (receiptSpawns.length !== 1 || receiptSpawns[0]!.incarnation !== incarnation) {
      throw new Error("the native binding incarnation no longer cross-binds to the original PTY ledger");
    }
    this.nativeCensus = result!;
    return result!;
  }

  async assertBeforeQuitModes(): Promise<void> {
    // TESTONLY native-child original-stdout census (diagnosis only): one
    // fresh correlated request through the exact per-PID child leaves,
    // attempted only when the fresh Main census carries a complete
    // actual-owner native binding. An unavailable channel never changes the
    // genuine pre-Quit mode assertions below and never fabricates a reply.
    if (this.nativeCensus === undefined && this.mainCensus !== undefined) {
      try {
        await this.requestNativeStdoutCensus();
      } catch {
        // diagnostic-only: an unavailable channel preserves existing behavior
      }
    }
    await this.surface.flush();
    // flush() completed the parse queue, so this read is the genuine
    // post-parse state of the same real outer terminal. Recording it here keeps
    // a final negotiation observable even when no further data chunk arrives
    // for its onChange callback.
    this.recordPostParseInputModes();
    if (this.parserError) throw this.parserError;
    const modes = this.modeSnapshots;
    const bracketedPasteObserved = modes.some((mode) => mode.bracketedPaste);
    const mouseTrackingSgrObserved = modes.some((mode) => mode.mouseTracking !== "none" && mode.mouseEncoding === "sgr");
    const nonBaselineKeyboardObserved = modes.some((mode) => mode.kittyFlags > 0 || mode.applicationCursorKeys || mode.applicationKeypad || mode.modifyOtherKeys > 0);
    // Only a real failure pays for the bounded metadata-only diagnostic, and
    // the message stays byte-identical on success. The fresh Main census is
    // included so the mode-failure context survives a forced or failing
    // cleanup without relying on the final result file — including when the
    // alternate-screen entry itself is the missing observation.
    const diagnostic = this.sawAlternateEnter && bracketedPasteObserved && mouseTrackingSgrObserved && nonBaselineKeyboardObserved
      ? ""
      : ` (${this.modeWitnessDiagnostic()}${this.mainCensus === undefined ? "" : ` ${formatMainCensusDiagnostic(this.mainCensus)}`}${this.nativeCensus === undefined ? "" : ` ${formatNativeCensusDiagnostic(this.nativeCensus)}`})`;
    assert.ok(this.sawAlternateEnter, `actual Main output entered the outer VT alternate buffer${diagnostic}`);
    assert.ok(bracketedPasteObserved, `actual outer VT observed Main bracketed-paste negotiation${diagnostic}`);
    assert.ok(mouseTrackingSgrObserved,
      `actual outer VT observed Main mouse tracking and SGR encoding${diagnostic}`);
    assert.ok(nonBaselineKeyboardObserved,
      `actual outer VT observed a non-baseline keyboard mode during Main ownership${diagnostic}`);
    assert.ok(this.replyLog.some((reply) => /^\x1b\[\?[\d;]*c$/.test(reply)),
      "actual outer ConPTY answered the real public device-attributes query");
    assert.ok(this.replyLog.some((reply) => /^\x1b\[\?\d+u$/.test(reply)),
      "actual outer ConPTY answered the real public Kitty keyboard-state query");
  }

  async waitForNormalExit(): Promise<NativePtyExit> {
    const exit = await this.waitForExit();
    await this.surface.flush();
    assert.equal(exit.exitCode, 0, "public runSessionHost runner exited zero through its outer PTY");
    assert.ok(!exit.signal, "outer Main exited normally without signal termination");
    assert.ok(existsSync(this.resultFile), "public Main runner recorded its return/TTY restoration state");
    const resultIdentity = lstatSync(this.resultFile, { bigint: true });
    assert.ok(resultIdentity.isFile() && !resultIdentity.isSymbolicLink() && resultIdentity.dev > 0n && resultIdentity.ino > 0n
      && resultIdentity.size <= 16n * 1024n,
    "public Main result is the exact bounded task-created regular file with a BigInt identity");
    const result = JSON.parse(readFileSync(this.resultFile, "utf8")) as MainResult;
    assert.equal(result.threw, false, "public runSessionHost resolved instead of throwing");
    assert.equal(result.status, 0, "public runSessionHost returned zero");
    assert.equal(result.forceAttempted, false, "no exact owned child public kill was attempted, including throws");
    assert.equal(result.journalFailed, false, "owned handle observation and metadata writes never failed");
    assert.equal(result.unresolvedSpawns, 0, "every real owned spawn obtained its exact public PID");
    assert.equal(result.unexitedSpawns, 0, "every real owned spawn delivered its actual public PTY exit");
    assert.equal(result.stdinIsTTY, true, "actual Main stdin was a TTY");
    assert.equal(result.stdoutIsTTY, true, "actual Main stdout was a TTY");
    assert.equal(result.sameInputStream, true, "Main restored raw mode on the same public stdin stream");
    assert.equal(result.sameOutputStream, true, "Main retained the same public stdout stream");
    assert.equal(typeof result.rawBefore, "boolean", "original public stdin raw-mode state was observable");
    assert.equal(result.rawAfter, result.rawBefore, "public stdin raw-mode state was restored on the same stream");
    assert.ok(this.sawAlternateLeave, "actual Main output left the outer VT alternate buffer");
    assert.ok(this.outputTail.lastIndexOf("\x1b[?1049l") > this.outputTail.lastIndexOf("\x1b[?1049h"),
      "last observed outer VT alternate-buffer transition restored the normal buffer");
    assert.ok(frameText(this.surface).includes(WINDOWS_BASELINE),
      "actual outer VT normal buffer contains its pre-Main restoration baseline");
    assert.deepEqual(this.surface.inputModes(), this.initialModes,
      "actual outer VT mouse, bracketed-paste, and keyboard negotiation returned to its exact baseline");
    return exit;
  }

  /** Quit with `live` native children; `exited` earlier ones already reported their exit. */
  async confirmQuit(live = 2, exited = 0): Promise<void> {
    await this.ensureSidebarFocus();
    await this.moveRosterTo("Quit host");
    const before = this.frameRevision;
    this.pty.write(WINDOWS_KEYS.enter);
    await this.waitFrame((frame) => windowsQuitConfirmationFrameMatches(
      frame, live, SIDEBAR_COLUMNS, WINDOWS_OUTER_ROWS - 1, WINDOWS_OUTER_ROWS),
      "Quit with every live native child requires the real public confirmation pane", before);
    assert.equal(this.ptyRecords().filter((entry) => entry.type === "pty_exit").length, exited,
      "confirmed Quit is requested while every remaining native PTY handle is still live");
    this.pty.write(WINDOWS_KEYS.enter);
    this.focus = "main";
    // Input submission is not exit evidence; the caller must independently
    // await all native, retained-handle, Main, and outer-PTY witnesses.
  }

  async tryGracefulQuitAfterFailure(): Promise<void> {
    if (this.exitEvent) return;
    try {
      await this.ensureSidebarFocus();
      await this.moveRosterTo("Quit host");
      const before = this.frameRevision;
      this.pty.write(WINDOWS_KEYS.enter);
      await this.waitFrame((frame) => frame.includes("Quit host?") || this.exitEvent !== undefined,
        "failed-test cleanup reaches the public quit confirmation", before, 5_000);
      if (!this.exitEvent && this.currentText().includes("Quit host?")) this.pty.write(WINDOWS_KEYS.enter);
      await this.waitForExit(15_000);
    } catch {
      // A failed case remains failed; caller may use exact-handle cleanup below.
    }
  }

  forceKillOuterAfterFailure(): void {
    if (this.exitEvent || this.forced) return;
    this.forced = true;
    writeMetadata(this.forceJournal, { type: "outer_pty_force_attempt", pid: Number(this.pty.pid) });
    this.pty.kill(); // Exact public outer PTY handle, no signal argument.
  }

  async settleSubscriptions(): Promise<void> {
    try { this.dataSubscription.dispose(); } catch { /* exact outer PTY data subscription */ }
    try { this.exitSubscription.dispose(); } catch { /* exact outer PTY exit subscription */ }
    try { this.surface.dispose(); } catch { /* owned terminal model */ }
    try { this.logWatcher.close(); } catch { /* task-owned root watch */ }
    try { this.nativeWatcher.close(); } catch { /* task-owned journal watch */ }
    try { this.providerWatcher.close(); } catch { /* task-owned provider fixture watch */ }
    // Only after the actual outer root exited: never while it may still be live.
    if (this.exitEvent) await closeExitedOwnedConptyReader(this.pty);
  }

  get forcedCleanup(): boolean {
    return this.forced;
  }

  get terminalOutputTail(): string {
    return this.outputTail;
  }
}

export interface ObserverStartOptions {
  readonly runtime: WindowsPowerShellPin;
  readonly root: string;
  readonly rootIdentity: FileIdentity;
  readonly home: string;
  readonly temporary: string;
  readonly nativePid: number;
}

/** The only text one observer stderr stage marker line may carry. */
export const WINDOWS_OBSERVER_STAGE_MARKER_PREFIX = "PRG-OBS-STAGE:";

/**
 * The complete closed stage vocabulary, in canonical script order: the fixture
 * body began, its root passed validation, the exact-PID lookup and public handle
 * acquisition were about to happen, the handle was bound, the READY publication
 * completed, and the result publication completed.
 */
export const WINDOWS_OBSERVER_STAGES = [
  "script-entered",
  "root-validated",
  "lookup-start",
  "handle-bound",
  "ready-published",
  "result-published",
] as const;

export type WindowsObserverStage = (typeof WINDOWS_OBSERVER_STAGES)[number];

/** The most stderr one observer will ever scan, then it stops looking entirely. */
const MAX_STAGE_SCAN_BYTES = 8_192;
/** Saturating ceiling on one stage's repeat count and on discarded-line counts. */
const MAX_STAGE_OBSERVATIONS = 999;
/** Hard ceiling on the observer's whole diagnostic line, so CI output stays bounded. */
export const OBSERVER_DIAGNOSTIC_MAX_CHARS = 380;

export function isWindowsObserverStage(value: unknown): value is WindowsObserverStage {
  return typeof value === "string" && (WINDOWS_OBSERVER_STAGES as readonly string[]).includes(value);
}

/**
 * One stderr line, or `undefined`. Only the exact prefix plus a closed-vocabulary
 * stage name is a stage: other prefixes, unknown names, bare prefixes, PowerShell
 * error text, paths, nonces, PIDs, private payloads, and fragments are not stages
 * and are never retained.
 */
export function parseWindowsObserverStageMarker(line: string): WindowsObserverStage | undefined {
  const text = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!text.startsWith(WINDOWS_OBSERVER_STAGE_MARKER_PREFIX)) return undefined;
  const name = text.slice(WINDOWS_OBSERVER_STAGE_MARKER_PREFIX.length);
  if (!/^[a-z][a-z-]{2,31}$/.test(name)) return undefined;
  return isWindowsObserverStage(name) ? name : undefined;
}

/**
 * Can this partial line still grow into a valid marker line? Only such a
 * fragment is ever held; everything else is dropped the moment it is seen, so
 * the ledger never buffers arbitrary stderr, however short.
 */
export function couldBecomeStageMarkerLine(fragment: string): boolean {
  if (fragment.length === 0) return true;
  for (const stage of WINDOWS_OBSERVER_STAGES) {
    const marker = `${WINDOWS_OBSERVER_STAGE_MARKER_PREFIX}${stage}`;
    if (marker.startsWith(fragment) || `${marker}\r`.startsWith(fragment)) return true;
  }
  return false;
}

export type WindowsObserverStageScan = "open" | "closed" | "truncated";

/** One observed stage: when it was first noticed, plus a saturating repeat count. */
export interface WindowsObserverStageRecord {
  readonly stage: WindowsObserverStage;
  /** Whole milliseconds since this observer's own child spawn. */
  readonly elapsedMs: number;
  readonly count: number;
}

/**
 * Bounded stderr-only stage observation of one exact-process observer script.
 *
 * Diagnosis only, for the open question of WHERE a real observer run went quiet:
 * the existing diagnostic can already say a READY leaf was absent while the child
 * was alive, but not whether the PowerShell script ever entered, validated its
 * root, bound its handle, or completed a publication. The fixture writes fixed
 * marker lines to STDERR; this ledger turns only exact allowlisted marker lines
 * into `stage -> first-notice elapsed ms` records. It never looks at STDOUT, never
 * retains stderr text, never prints stderr, error text, a path, a nonce, or a PID,
 * and adds no timer, retry, or delay — every existing deadline stays as it is.
 *
 * A stage record is a parent-side notice time of one marker line, subject to
 * stream delivery latency and to the marker writes themselves. It is never
 * readiness or exit proof: only the unchanged strict witness reads and the exact
 * owned process close remain proof, and a missing stage never proves the script
 * did not start, because a script that never started and a script whose stderr
 * never reached this parser look identical here.
 */
export class WindowsObserverStageLedger {
  private readonly startedAtMs = performance.now();
  private readonly observed = new Map<WindowsObserverStage, { elapsedMs: number; count: number }>();
  private pending = "";
  /** True while the rest of a line that can no longer be a marker is skipped. */
  private skippingLine = false;
  private scannedBytes = 0;
  private noiseLines = 0;
  private scanTruncated = false;
  private streamClosed = false;

  /** Feed one stderr chunk. Only whole lines are examined, and never kept. */
  observe(chunk: string | Buffer): void {
    if (this.scanTruncated) return;
    this.scannedBytes += Buffer.byteLength(chunk);
    if (this.scannedBytes > MAX_STAGE_SCAN_BYTES) {
      // Past its bound this observer stops scanning entirely rather than keeping
      // an unbounded tail: no retained stderr, and an honest truncated state.
      this.scanTruncated = true;
      this.pending = "";
      this.skippingLine = false;
      return;
    }
    let text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (this.skippingLine) {
      const newline = text.indexOf("\n");
      if (newline < 0) return; // still the same already-discarded line
      text = text.slice(newline + 1);
      this.skippingLine = false;
      this.countNoise(); // the line that ended here is the one that was dropped
    }
    this.pending += text;
    for (;;) {
      const newline = this.pending.indexOf("\n");
      if (newline < 0) {
        // An incomplete line is held only while it can still become a marker.
        // Anything else is dropped now, and the rest of its line is skipped
        // until its newline arrives, so arbitrary stderr never accumulates here.
        if (this.pending.length > 0 && !couldBecomeStageMarkerLine(this.pending)) {
          this.pending = "";
          this.skippingLine = true;
        }
        return;
      }
      const line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      const stage = parseWindowsObserverStageMarker(line);
      if (stage === undefined) {
        if (line.trim().length > 0) this.countNoise();
      }
      else this.record(stage);
    }
  }

  /** The stderr stream ended (or the child closed); nothing more will be scanned. */
  close(): void {
    this.streamClosed = true;
    this.pending = "";
    this.skippingLine = false;
  }

  get scanState(): WindowsObserverStageScan {
    if (this.scanTruncated) return "truncated";
    return this.streamClosed ? "closed" : "open";
  }

  /** Observed stages only, in canonical order, as bounded records. */
  get records(): readonly WindowsObserverStageRecord[] {
    return WINDOWS_OBSERVER_STAGES
      .filter((stage) => this.observed.has(stage))
      .map((stage) => {
        const seen = this.observed.get(stage)!;
        return { stage, elapsedMs: seen.elapsedMs, count: seen.count };
      });
  }

  /**
   * Fixed-shape stage tokens for the observer diagnostic: `stages=` carries only
   * allowlisted stage names with integer elapsed milliseconds (`none` when no
   * stage was observed), beside a bounded scan state and a bounded count of
   * discarded non-marker stderr lines. The count of discarded lines is disclosed
   * precisely so that "the script wrote something we threw away" is distinguishable
   * from "nothing arrived", without ever disclosing what was thrown away.
   */
  diagnosticFields(): readonly string[] {
    const pairs = this.records.map((record) =>
      `${record.stage}.${boundedInteger(record.elapsedMs)}${record.count > 1 ? `x${boundedInteger(record.count)}` : ""}`);
    return [
      `stages=${pairs.length === 0 ? "none" : pairs.join(".")}`,
      `stageScan=${this.scanState}`,
      `stageNoise=${boundedInteger(Math.min(this.noiseLines, MAX_STAGE_OBSERVATIONS))}`,
    ];
  }

  private record(stage: WindowsObserverStage): void {
    const seen = this.observed.get(stage);
    if (seen === undefined) this.observed.set(stage, { elapsedMs: this.elapsedMs(), count: 1 });
    else if (seen.count < MAX_STAGE_OBSERVATIONS) seen.count += 1;
  }

  private countNoise(): void {
    if (this.noiseLines < MAX_STAGE_OBSERVATIONS) this.noiseLines += 1;
  }

  private elapsedMs(): number {
    const elapsed = Math.max(0, Math.round(performance.now() - this.startedAtMs));
    return Number.isSafeInteger(elapsed) ? elapsed : 0;
  }
}

export class WindowsOwnedExitObserver {
  readonly root: string;
  readonly rootIdentity: FileIdentity;
  readonly nativePid: number;
  readonly nonce: string;
  readonly child: ChildProcess;
  readonly readyPath: string;
  readonly resultPath: string;
  readonly watcher: FSWatcher;
  private readonly signal = new ChangeSignal();
  private closeEvent?: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
  private spawnError?: Error;
  private readyWitness?: WindowsExitWitness;
  private resultWitness?: WindowsExitWitness;
  private readonly witnessFileIdentities = new Map<string, FileIdentity>();
  /** STDERR-only stage observation; diagnosis only, never readiness or exit proof. */
  private readonly stageLedger = new WindowsObserverStageLedger();

  constructor(options: ObserverStartOptions) {
    this.root = options.root;
    this.rootIdentity = options.rootIdentity;
    this.nativePid = options.nativePid;
    this.nonce = randomBytes(24).toString("hex");
    if (this.nonce.length < 16 || this.nonce.length > 128 || !/^[A-Za-z0-9_-]+$/.test(this.nonce)) {
      throw new Error("generated PowerShell observer nonce is outside its bounded ASCII contract");
    }
    assertCurrentDirectoryIdentity(this.root, this.rootIdentity);
    const script = realpathSync(WINDOWS_OBSERVER_FIXTURE);
    const env: NodeJS.ProcessEnv = {
      PATH: safeWindowsPath(process.env.SystemRoot ?? process.env.WINDIR!),
      SystemRoot: process.env.SystemRoot ?? process.env.WINDIR,
      WINDIR: process.env.WINDIR ?? process.env.SystemRoot,
      HOME: options.home,
      USERPROFILE: options.home,
      TEMP: options.temporary,
      TMP: options.temporary,
    };
    this.watcher = watch(this.root);
    try {
      this.child = spawn(options.runtime.powershell, [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", script,
        "-Root", this.root,
        "-NativePid", String(options.nativePid),
        "-RequestNonce", this.nonce,
        "-TimeoutSeconds", String(WINDOWS_OBSERVER_TIMEOUT_SECONDS),
      ], {
        cwd: process.cwd(),
        env,
        stdio: ["ignore", "ignore", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      this.watcher.close();
      throw new Error(`public powershell.exe could not start exact-PID exit observation: ${error instanceof Error ? error.message : "unknown error"}`);
    }
    this.child.on("error", (error) => {
      this.spawnError = error;
      this.stageLedger.close();
      this.signal.notify();
    });
    this.child.on("close", (code, signal) => {
      this.closeEvent = { code, signal };
      this.stageLedger.close();
      this.signal.notify();
    });
    // STDOUT stays ignored. STDERR is drained as it arrives and only exact
    // allowlisted marker lines become bounded stage records, so the child can
    // never block on a full stderr pipe while no stderr text is retained. A
    // stream error only stops the observation: it never becomes `spawnError`,
    // because diagnosis must not change what a wait does.
    this.child.stderr?.on("data", (chunk: string | Buffer) => {
      this.stageLedger.observe(chunk);
    });
    this.child.stderr?.on("error", () => {
      this.stageLedger.close();
    });
    this.watcher.on("change", () => this.signal.notify());
    this.watcher.on("error", (error) => {
      this.spawnError = error;
      this.signal.notify();
    });
    this.readyPath = join(this.root, `${this.nonce}.ready.json`);
    this.resultPath = join(this.root, `${this.nonce}.result.json`);
    // No stdout or stderr tail exists to collect: stdout is ignored and stderr is
    // scanned for allowlisted stage markers only. A failed READY/result wait
    // therefore reports the bounded state of the observer's own witness leaves,
    // its child handle, and its fixed-vocabulary stage timings.
  }

  private readWitness(path: string, expectedState: "READY" | "exited"): WindowsExitWitness | undefined {
    assertCurrentDirectoryIdentity(this.root, this.rootIdentity);
    try {
      const stats = lstatSync(path, { bigint: true });
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size > BigInt(MAX_WITNESS_BYTES)
        || stats.dev <= 0n || stats.ino <= 0n) {
        throw new Error("PowerShell witness is not a bounded regular file with a positive BigInt identity");
      }
      const observedIdentity = { dev: stats.dev, ino: stats.ino };
      const previousIdentity = this.witnessFileIdentities.get(path);
      if (previousIdentity && !sameFileIdentity(previousIdentity, observedIdentity)) {
        throw new Error("PowerShell CreateNew witness identity changed during retained observation");
      }
      this.witnessFileIdentities.set(path, observedIdentity);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        return undefined; // one atomic-ish write may be observed before its final bytes
      }
      const witness = validateWindowsExitWitness(parsed, {
        requestNonce: this.nonce,
        observerPid: this.child.pid ?? -1,
        nativePid: this.nativePid,
        state: expectedState,
      });
      assertCurrentDirectoryIdentity(this.root, this.rootIdentity);
      return witness;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /**
   * READY is durable file evidence the owned PowerShell fixture publishes with one
   * exclusive write into the watched root, so this waits on the shared
   * durable-readiness core: the unchanged strict witness predicate and the
   * unchanged absolute deadline, the `fs.watch` notification as fast path, plus a
   * bounded periodic re-read and one final re-read at the deadline. A READY leaf
   * that is already on disk therefore cannot stay unexamined merely because no
   * watcher event was delivered or the events were coalesced; a leaf that never
   * becomes a valid READY witness still fails with the original deadline error,
   * now followed by the observer's bounded state diagnostic.
   */
  async waitUntilReady(timeoutMs = WINDOWS_EVENT_TIMEOUT_MS): Promise<WindowsExitWitness> {
    await this.signal.waitForRecheck(() => {
      if (this.spawnError) throw this.spawnError;
      if (this.closeEvent) throw new Error(`PowerShell observer exited before READY (${this.closeEvent.code}/${this.closeEvent.signal ?? "none"})`);
      this.readyWitness = this.readWitness(this.readyPath, "READY");
      return this.readyWitness !== undefined;
    }, timeoutMs, `PowerShell exact-process READY for native PID ${this.nativePid}`).catch((error: unknown) => {
      throw new Error(`${error instanceof Error ? error.message : "bounded READY wait failed"}; ${this.observerDiagnostic()}`);
    });
    assert.ok(this.child.pid && this.child.pid > 1, "public powershell.exe spawn returned an observer PID");
    return this.readyWitness!;
  }

  /**
   * The exited result is the same class of durable file evidence as READY - one
   * exclusive publication by the retained PowerShell Process handle - so it uses
   * the same durable-readiness core with its unchanged predicate, unchanged
   * absolute deadline, and unchanged notification fast path. The retained-handle,
   * nonce/PID/creation-tick, and exit-code-zero validation is untouched, and an
   * observer that closes without publishing a valid result still fails closed —
   * with the observer's bounded state diagnostic appended to the unchanged
   * failure.
   */
  async waitForExitedResult(timeoutMs = (WINDOWS_OBSERVER_TIMEOUT_SECONDS + 10) * 1000): Promise<WindowsExitWitness> {
    await this.signal.waitForRecheck(() => {
      if (this.spawnError) throw this.spawnError;
      this.resultWitness = this.readWitness(this.resultPath, "exited");
      if (this.resultWitness) return true;
      if (this.closeEvent) {
        throw new Error(`retained PowerShell observer exited without an exited result (${this.closeEvent.code}/${this.closeEvent.signal ?? "none"})`);
      }
      return false;
    }, timeoutMs, `retained PowerShell Process handle exit result for native PID ${this.nativePid}`).catch((error: unknown) => {
      throw new Error(`${error instanceof Error ? error.message : "bounded result wait failed"}; ${this.observerDiagnostic()}`);
    });
    const witness = this.resultWitness!;
    assertCurrentDirectoryIdentity(this.root, this.rootIdentity);
    return witness;
  }

  assertExitedSuccessfully(): void {
    assert.ok(this.closeEvent, "the same public PowerShell child handle reached process close");
    assert.equal(this.closeEvent!.code, 0, "PowerShell watcher exited successfully after publishing its retained-handle result");
    assert.equal(this.closeEvent!.signal, null, "PowerShell watcher was not externally signaled");
    assert.ok(this.readyWitness, "the retained observer had a validated READY witness before shutdown");
    assert.ok(this.resultWitness, "the retained observer published its result from the same prebound process handle");
    assertCurrentDirectoryIdentity(this.root, this.rootIdentity);
  }

  async waitForObserverProcessClose(timeoutMs = WINDOWS_EVENT_TIMEOUT_MS): Promise<void> {
    if (!this.closeEvent) {
      await this.signal.waitFor(() => this.closeEvent !== undefined || this.spawnError !== undefined,
        timeoutMs, "retained PowerShell process handle close");
    }
    if (this.spawnError) throw this.spawnError;
  }

  async retainUntilFailureTimeout(): Promise<void> {
    // Failure-only wait: the script's bounded timeout publishes a failed
    // result and exits without reacquiring or controlling the native PID.
    await this.waitForObserverProcessClose((WINDOWS_OBSERVER_TIMEOUT_SECONDS + 10) * 1000).catch(() => undefined);
    try { this.watcher.close(); } catch { /* retained witness files remain */ }
    // Diagnosis only, after the exact owned child closed or this unchanged
    // retention bound elapsed: one final bounded snapshot, so a stage marker or a
    // witness leaf that appeared only after the READY wait's own deadline is still
    // visible in the CI log. It adds no wait, changes no deadline, retains no
    // stderr, and can never turn a failed case into a pass.
    try {
      process.stderr.write(`windows-observer-retained ${this.observerDiagnostic()}\n`);
    } catch { /* a failed diagnostic write never changes the outcome */ }
  }

  dispose(): void {
    try { this.watcher.close(); } catch { /* retained witness files remain */ }
  }

  get closeStatus(): { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined {
    return this.closeEvent;
  }

  /**
   * Bounded fixed-shape state diagnostic for a failed READY or retained-result
   * wait: for each of this observer's own witness leaves, a fixed parse state
   * mirroring the unchanged strict guards (bounded regular file with a positive
   * BigInt identity, JSON parse, then the exact nonce/PID/state witness
   * contract) plus its byte size, and the exact owned child's close/spawn state
   * and the observer root's identity guard as a boolean. It re-reads the same
   * leaves under the same byte bound but registers no witness identity, retains
   * no witness, and emits no leaf content, error text, nonce, path, or
   * transcript, so it can never become exit proof. Diagnosis only: it never
   * satisfies a wait, never changes a deadline, and never replaces the strict
   * validate/read/identity guards that decide readiness.
   *
   * The exact owned-root identity guard runs first, exactly as `readWitness`
   * gates every leaf examination: when the directory now at the observer's root
   * path is not the directory whose identity it bound at start, neither leaf is
   * lstat'ed or read at all. Both leaves are then disclosed as the bounded
   * `unavailable` token beside `rootIdentityOk=false`, so a replaced or invalid
   * root can never turn a foreign leaf placed at the observer's own paths into
   * disclosed leaf state, retained evidence, or exit proof.
   *
   * The same line carries the bounded STDERR stage timings: only allowlisted
   * stage names with integer elapsed milliseconds, the scan state, and a bounded
   * count of discarded non-marker lines. When this observer never created a
   * stderr ledger — a diagnostic-only fake built from the prototype, or a child
   * whose stderr was never attached — the single honest `stages=unavailable`
   * token is emitted instead. Stage absence is never reported as progress and
   * never as proof the script did not start. If the whole line would exceed its
   * cap, stage tokens are withheld before anything else.
   */
  observerDiagnostic(): string {
    let rootIdentityOk = true;
    try {
      assertCurrentDirectoryIdentity(this.root, this.rootIdentity);
    } catch {
      rootIdentityOk = false;
    }
    const leaf = (path: string, expectedState: "READY" | "exited"): { readonly state: string; readonly bytes: string } => {
      try {
        const stats = lstatSync(path, { bigint: true });
        if (stats.isSymbolicLink()) return { state: "symlink", bytes: "-" };
        if (!stats.isFile()) return { state: "not-regular", bytes: "-" };
        const bytes = stats.size >= 0n && stats.size <= 2_147_483_647n ? String(stats.size) : "?";
        if (stats.size === 0n) return { state: "empty", bytes };
        if (stats.dev <= 0n || stats.ino <= 0n) return { state: "no-identity", bytes };
        if (stats.size > BigInt(MAX_WITNESS_BYTES)) return { state: "oversized", bytes };
        let text: string;
        try {
          text = readFileSync(path, "utf8");
        } catch {
          return { state: "unreadable", bytes };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return { state: "invalid-json", bytes };
        }
        try {
          validateWindowsExitWitness(parsed, {
            requestNonce: this.nonce,
            observerPid: this.child.pid ?? -1,
            nativePid: this.nativePid,
            state: expectedState,
          });
          return { state: "valid", bytes };
        } catch {
          return { state: "schema-mismatch", bytes };
        }
      } catch (error) {
        return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable", bytes: "-" };
      }
    };
    try {
      // Gated reads: an unbound root discloses the bounded unavailable token
      // instead of examining either leaf.
      const unexamined: { readonly state: string; readonly bytes: string } = { state: "unavailable", bytes: "-" };
      const ready = rootIdentityOk ? leaf(this.readyPath, "READY") : unexamined;
      const result = rootIdentityOk ? leaf(this.resultPath, "exited") : unexamined;
      const close = this.closeEvent;
      const signal = close?.signal;
      const fields = [
        `readyState=${ready.state}`,
        `readyBytes=${ready.bytes}`,
        `resultState=${result.state}`,
        `resultBytes=${result.bytes}`,
        `childState=${close ? "closed" : "alive"}`,
        `childCode=${close ? (close.code === null ? "null" : boundedInteger(close.code)) : "-"}`,
        `childSignal=${signal === null || signal === undefined ? "-" : (/^[A-Z]{2,16}$/.test(signal) ? signal : "?")}`,
        `spawnError=${this.spawnError !== undefined}`,
        `observerPidKnown=${Number.isSafeInteger(this.child?.pid) && (this.child?.pid ?? 0) > 0}`,
        `rootIdentityOk=${rootIdentityOk}`,
      ];
      const stageFields = this.stageDiagnosticFields();
      // Progressive withholding keeps the whole diagnostic bounded, and the
      // optional stage tokens are always what gets dropped first.
      for (let keep = stageFields.length; keep >= 0; keep -= 1) {
        const rendered = `observerDiag{${[...fields, ...stageFields.slice(0, keep)].join(" ")}}`;
        if (rendered.length <= OBSERVER_DIAGNOSTIC_MAX_CHARS) return rendered;
      }
      return "observerDiag{unavailable}";
    } catch {
      return "observerDiag{unavailable}";
    }
  }

  /**
   * The observer's bounded STDERR stage tokens, or the single honest
   * `stages=unavailable` token when no stderr ledger exists on this object. A
   * prototype-only diagnostic fake that never ran the constructor keeps working:
   * it simply discloses unknown stage progress instead of failing or implying any.
   */
  private stageDiagnosticFields(): readonly string[] {
    const ledger: WindowsObserverStageLedger | undefined = this.stageLedger;
    if (ledger === undefined) return ["stages=unavailable"];
    try {
      return ledger.diagnosticFields();
    } catch {
      return ["stages=unknown"];
    }
  }
}

/** A bounded integer token for the diagnostic's own numeric fields. */
function boundedInteger(value: number): string {
  return Number.isSafeInteger(value) && Math.abs(value) <= 2 ** 31 ? String(value) : "?";
}

export function randomNonce(): string {
  return randomBytes(12).toString("hex");
}

export function randomDigits(length = 8): string {
  if (!Number.isSafeInteger(length) || length < 1 || length > 64) {
    throw new Error("test-only numeric guard length is outside its bounded contract");
  }
  return [...randomBytes(length)].map((value) => String(value % 10)).join("");
}

export function assertCredentialFreeNativeRecords(records: readonly NativeJournalRecord[]): void {
  for (const record of records) {
    if (Array.isArray(record.credentialLikeEnvironmentNames)) {
      assert.deepEqual(record.credentialLikeEnvironmentNames, [], "native session inherited no credential-like environment names");
    }
  }
}

export function assertNoUnownedNativeSessions(records: readonly NativeJournalRecord[], expected: readonly WindowsOwnedSession[]): void {
  const started = records.filter((record) => record.type === "session_start");
  assert.equal(started.length, expected.length, "only the two submitted Workspace-only New requests started native children");
  for (const session of expected) {
    assert.equal(started.filter((record) => record.pid === session.record.pid && record.sessionId === session.record.sessionId).length, 1,
      `${session.label} identifies exactly one native session_start identity`);
  }
}

export function isSessionShutdownFor(record: NativeJournalRecord, session: WindowsOwnedSession): boolean {
  return record.type === "session_shutdown" && record.pid === session.record.pid
    && record.contextSessionId === session.record.sessionId && record.reason === "quit";
}

export function assertNoSavedSessionOverrides(args: readonly string[]): void {
  const forbidden = new Set(["--session", "--session-id", "--sessionID", "--session-dir", "--no-session", "--continue", "--resume", "--fork"]);
  assert.equal(args.some((arg) => forbidden.has(arg)), false, "native children receive no forced, resumed, or saved-session override");
}

export function assertWindowsRuntimeFiles(runtime: WindowsRuntimePin): void {
  for (const path of [runtime.candidateEntry, runtime.mainEntry, runtime.piExecutable, runtime.powershell]) {
    assert.ok(existsSync(path), `required pinned Windows runtime path exists: ${path}`);
    const stats = lstatSync(path);
    assert.ok(stats.isFile() && !stats.isSymbolicLink(), `required runtime path is a regular file: ${path}`);
  }
}

/** The exit fields of one journaled node-pty `pty_exit` record. */
export interface WindowsPtyExitRecord {
  readonly exitCode?: unknown;
  readonly signal?: unknown;
}

export interface WindowsPtyExitAssertion {
  /** The journaled node-pty `pty_exit` record for the exact pid, if any. */
  readonly exit: WindowsPtyExitRecord | undefined;
  /** Identifies the session in every message, including the #764 diagnostic. */
  readonly label: string;
  /** Receives the #764 diagnostic; normally the test context's `diagnostic`. */
  readonly diagnostic: (message: string) => void;
  /** Per-site wording overrides so each site keeps its existing messages. */
  readonly recordMessage?: string;
  readonly codeMessage?: string;
  readonly signalMessage?: string;
}

/**
 * Asserts one real Windows host PTY exit witness (#764).
 *
 * The pinned `@lydell/node-pty` fires its Windows `exit` event from the conout
 * socket's close/error path, while `_agent.exitCode` is set only by a separate
 * native exit callback (no published upstream fix as of 1.2.0-beta.18; #764). When the socket close
 * wins that race the event carries no exit code at all, even though the child
 * exited zero. So this assertion no longer requires node-pty's own record to
 * carry a code: the record for the exact pid must still exist, it must carry no
 * signal, and a reported code must still be zero. An absent code is reported as
 * a diagnostic instead of a failure — the exit code itself is proven
 * independently by each test's retained OS-level process observer witness,
 * which asserts `exitCode === 0` for the same pid. Any other value
 * (null, a string, a non-finite number) is not the known race and still fails.
 */
export function assertWindowsPtyExitRecord(claim: WindowsPtyExitAssertion): void {
  assert.ok(claim.exit, claim.recordMessage ?? `${claim.label} has its actual public node-pty onExit record`);
  const exit = claim.exit as WindowsPtyExitRecord;
  const code = exit.exitCode;
  if (typeof code === "number" && Number.isFinite(code)) {
    assert.equal(exit.exitCode, 0, claim.codeMessage ?? `${claim.label} actual public PTY exited with code zero`);
  } else if (code === undefined) {
    claim.diagnostic(`${claim.label}: node-pty's onExit carried no exit code (known upstream node-pty race, #764); `
      + "the exit code is proven zero by the retained OS-level process observer witness for this same pid");
  } else {
    // Only the bounded type name (or the value, for a number) is disclosed.
    const described = typeof code === "number" ? String(code) : typeof code;
    assert.fail(`${claim.label} actual public PTY exit code is not a usable numeric exit code (${described})`);
  }
  assert.ok(!exit.signal, claim.signalMessage ?? `${claim.label} actual public PTY exit has no signal`);
}
