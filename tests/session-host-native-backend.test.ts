import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  NODE_OPTIONS_RESTORE_ENV,
  composeFreshSessionSpawnArgs,
  prepareNativeLaunch,
  resolveNativePi,
} from "../src/session-host/launch";
import { SESSION_HOST_STARTUP_REQUEST_ENV, SESSION_HOST_TITLE_COLUMNS_ENV, stageSessionHostStartupRequest } from "../src/session-host/startup-request";
import { createStatusBroker, type StatusBroker, type StatusRegistration } from "../src/session-host/broker";
import { HOST_BOOTSTRAP_ENV, type SessionHostStatus } from "../src/session-host/protocol";
import { NativeAgentRegistry, ProfileRegistry, type PreparedProfile } from "../src/session-host/profiles";
import { InstanceManager, type InstancePty, type InstanceSpawnDescriptor } from "../src/session-host/instances";
import { __test as mainTest } from "../src/session-host/main";
import { createLocalOwningHostService } from "../src/session-host/owning-host-service";
import { stripGeneratedSgr } from "../src/session-host/terminal-surface";
import type { SessionSpawnInput, SessionSpawnOutcome } from "../src/session-host/protocol";
import { loadConfig } from "../src/config";
import { runPersistedReviewSettings } from "../src/settings/command";
import type { UiContext } from "../src/settings/ui";
import { findInstalledAgentDirs } from "./menu-tui-fakes";
import { createNativeTempRoot } from "./helpers/session-host-native-temp-root";
import { ChangeSignal as DurableChangeSignal } from "./helpers/session-host-native-windows-harness";
import { skipOrFail } from "./bridge-fakes";

const TEST_TIMEOUT_MS = 180_000;
const EVENT_TIMEOUT_MS = 25_000;
const CHILD_EXIT_TIMEOUT_MS = 8_000;
const PRELOAD_DESCENDANT_TIMEOUT_MS = 5_000;
const PTY_COLS = 120;
const PTY_ROWS = 50;
const STICKY_STATE_KEY = Symbol.for("pi-review-gate.session-host.state.v1");
const MAX_STAGED_FILE_BYTES = 8 * 1024 * 1024;
const MAX_STAGED_TREE_BYTES = 128 * 1024 * 1024;
const MAX_STAGED_TREE_FILES = 20_000;
const MAX_STAGED_TREE_DEPTH = 40;
const closedCliChildren = new WeakSet<ChildProcess>();

interface StaticPrerequisites {
  candidateSourceRoot: string;
  piBinTarget: string;
  expectedPiVersion: string;
  moduleSearchPath: string;
}

interface NativePtyExit {
  exitCode: number;
  signal?: number;
}

interface Disposable {
  dispose(): void;
}

interface NativePtyHandle {
  readonly pid: number | string;
  onData(listener: (data: string) => void): Disposable;
  onExit(listener: (event: NativePtyExit) => void): Disposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

interface NativePtyModule {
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
    },
  ): NativePtyHandle;
}

interface SurfaceFrame {
  cols: number;
  rows: number;
  lines: string[];
}

interface TerminalSurfaceHandle {
  write(data: string): void;
  flush(): Promise<void>;
  resize(cols: number, rows: number): void;
  frame(): SurfaceFrame;
  dispose(): void;
}

interface TerminalSurfaceModule {
  TerminalSurface: new (
    cols: number,
    rows: number,
    options: { onReply?: (data: string) => void; onChange?: () => void },
  ) => TerminalSurfaceHandle;
  stripGeneratedSgr(line: string): string;
}

interface StagedCandidate {
  packageRoot: string;
  entry: string;
  nodePath: string;
}

interface NativeBackendOwner {
  id: string;
  profile: PreparedProfile;
  observerFile: string;
  registration: StatusRegistration;
  statuses: StatusJournal;
  descriptor: ReturnType<typeof prepareNativeLaunch>;
  replies: string[];
  replySignal: ChangeSignal;
  pty?: NativePtyHandle;
  exit?: NativePtyExit;
  exitSignal: ChangeSignal;
  dataSubscription?: Disposable;
  exitSubscription?: Disposable;
  outputRevision: number;
  outputSignal: ChangeSignal;
  parseFailed: boolean;
  surface: TerminalSurfaceHandle;
  frames: FrameWatch;
}

function repositoryRoot(): string {
  return resolve(process.cwd());
}

function moduleResolvable(request: string): boolean {
  try {
    createRequire(join(repositoryRoot(), "package.json")).resolve(request);
    return true;
  } catch {
    return false;
  }
}

function nodeVersionMeetsPiFloor(): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(process.version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 22 || (major === 22 && minor >= 19);
}

function staticPrerequisites(
  t: { skip(message?: string): void },
  needsPty: boolean,
): StaticPrerequisites | undefined {
  if (process.platform === "win32") {
    // Native session-host backend support is POSIX alpha only, even in required-host CI.
    t.skip("native session-host backend compatibility is POSIX-only in this alpha");
    return undefined;
  }

  const pinned = process.env.PI_REVIEW_GATE_INSTALLED_AGENT?.trim();
  const pinnedPiBinValue = process.env.PI_REVIEW_GATE_INSTALLED_PI_BIN?.trim();
  const expectedPiVersion = process.env.PI_REVIEW_GATE_EXPECT_PI_VERSION?.trim();
  const candidateValue = process.env.PI_REVIEW_GATE_CANDIDATE_ENTRY?.trim();
  if (!pinned) {
    skipOrFail(t, "PI_REVIEW_GATE_INSTALLED_AGENT must explicitly pin the installed Pi package");
    return undefined;
  }
  if (!pinnedPiBinValue || !isAbsolute(pinnedPiBinValue)) {
    skipOrFail(t, "PI_REVIEW_GATE_INSTALLED_PI_BIN must explicitly pin the installed Pi node_modules/.bin directory or a Node CLI entry");
    return undefined;
  }
  if (!expectedPiVersion) {
    skipOrFail(t, "PI_REVIEW_GATE_EXPECT_PI_VERSION must explicitly pin the native Pi CLI version");
    return undefined;
  }
  if (!candidateValue) {
    skipOrFail(t, "PI_REVIEW_GATE_CANDIDATE_ENTRY must name the freshly compiled candidate src/index.js");
    return undefined;
  }
  if (!nodeVersionMeetsPiFloor()) {
    skipOrFail(t, "the pinned stable Pi runtime requires Node >=22.19.0");
    return undefined;
  }

  let installedAgentDir: string;
  try {
    installedAgentDir = realpathSync(resolve(pinned));
  } catch {
    skipOrFail(t, "the explicitly pinned installed Pi package is unavailable");
    return undefined;
  }
  const explicitInstalls = findInstalledAgentDirs();
  if (explicitInstalls.length !== 1 || realpathSync(explicitInstalls[0]!) !== installedAgentDir) {
    skipOrFail(t, "the installed-agent helper did not resolve exactly the explicit Pi package pin");
    return undefined;
  }

  let packageInfo: { name?: string; version?: string; bin?: string | Record<string, string> };
  try {
    packageInfo = JSON.parse(readFileSync(join(installedAgentDir, "package.json"), "utf8")) as typeof packageInfo;
  } catch {
    skipOrFail(t, "the explicitly pinned Pi package metadata is unreadable");
    return undefined;
  }
  if (packageInfo.name !== "@earendil-works/pi-coding-agent") {
    skipOrFail(t, "the explicit Pi pin is not the supported pi-coding-agent package");
    return undefined;
  }
  if (packageInfo.version !== expectedPiVersion) {
    skipOrFail(t, "the installed Pi package does not match PI_REVIEW_GATE_EXPECT_PI_VERSION");
    return undefined;
  }
  const binTarget = typeof packageInfo.bin === "string" ? packageInfo.bin : packageInfo.bin?.pi;
  if (typeof binTarget !== "string" || binTarget.length === 0) {
    skipOrFail(t, "the pinned Pi package does not declare a readable native pi Node CLI bin target");
    return undefined;
  }
  const declaredPiBinTarget = resolve(installedAgentDir, binTarget);
  const declaredRelative = relative(installedAgentDir, declaredPiBinTarget);
  if (declaredRelative === ".." || declaredRelative.startsWith(`..${sep}`) || isAbsolute(declaredRelative)) {
    skipOrFail(t, "the pinned Pi package declares a CLI bin outside its package root");
    return undefined;
  }
  let declaredReal: string | undefined;
  try { declaredReal = realpathSync(declaredPiBinTarget); } catch { /* the supported dist/cli.js entry remains a fallback */ }
  let supportedCliReal: string | undefined;
  try { supportedCliReal = realpathSync(join(installedAgentDir, "dist", "cli.js")); } catch { /* package bin remains a supported alternative */ }
  const isContainedCli = (entry: string | undefined): entry is string => {
    if (!entry) return false;
    const entryRelative = relative(installedAgentDir, entry);
    return entry !== installedAgentDir
      && entryRelative !== ".."
      && !entryRelative.startsWith(`..${sep}`)
      && !isAbsolute(entryRelative);
  };
  const declaredCli = isContainedCli(declaredReal) ? declaredReal : undefined;
  const distCli = isContainedCli(supportedCliReal) ? supportedCliReal : undefined;
  if (!declaredCli && !distCli) {
    skipOrFail(t, "the pinned Pi package has no readable contained Node CLI entry");
    return undefined;
  }

  let requestedPin: string;
  let requestedPinStats: ReturnType<typeof statSync>;
  try {
    requestedPin = realpathSync(resolve(pinnedPiBinValue));
    requestedPinStats = statSync(requestedPin);
  } catch {
    skipOrFail(t, "the explicitly pinned installed Pi bin path is unavailable");
    return undefined;
  }
  let piBinTarget: string;
  if (requestedPinStats.isDirectory()) {
    let expectedBinDirectory: string;
    try {
      expectedBinDirectory = realpathSync(join(dirname(dirname(installedAgentDir)), ".bin"));
    } catch {
      skipOrFail(t, "the pinned Pi package's installed node_modules/.bin directory is unavailable");
      return undefined;
    }
    if (requestedPin !== expectedBinDirectory) {
      skipOrFail(t, "the directory pin is not the pinned Pi package's installed node_modules/.bin directory");
      return undefined;
    }
    piBinTarget = declaredCli ?? distCli!;
  } else if (requestedPinStats.isFile() && isContainedCli(requestedPin)
    && (requestedPin === declaredCli || requestedPin === distCli)) {
    piBinTarget = requestedPin;
  } else {
    skipOrFail(t, "the explicit Pi CLI pin does not match the package's contained native Node bin target");
    return undefined;
  }

  const candidateEntry = resolve(candidateValue);
  let candidateReal: string;
  try {
    candidateReal = realpathSync(candidateEntry);
  } catch {
    skipOrFail(t, "the freshly compiled candidate entry is unavailable");
    return undefined;
  }
  const candidateSourceRoot = dirname(dirname(dirname(candidateReal)));
  if (candidateReal !== join(candidateSourceRoot, "dist", "src", "index.js")) {
    skipOrFail(t, "the candidate is not a conventional dist/src/index.js extension entry");
    return undefined;
  }
  for (const relativeFile of [
    ["dist", "src", "index.js"],
    ["dist", "src", "session-host", "reporter.js"],
    ["dist", "src", "session-host", "bootstrap-preload.js"],
  ]) {
    if (!existsSync(join(candidateSourceRoot, ...relativeFile))) {
      skipOrFail(t, "the compiled candidate is missing a production launch/reporter/preload module");
      return undefined;
    }
  }

  const moduleSearchPath = [
    join(repositoryRoot(), "node_modules"),
    join(candidateSourceRoot, "node_modules"),
    join(installedAgentDir, "node_modules"),
    dirname(dirname(installedAgentDir)),
  ].filter((path) => {
    try {
      const stats = lstatSync(path);
      return stats.isDirectory() && !stats.isSymbolicLink();
    } catch {
      return false;
    }
  }).join(delimiter);
  if (!moduleSearchPath) {
    skipOrFail(t, "the candidate and pinned Pi dependency-resolution roots are unavailable");
    return undefined;
  }

  if (needsPty) {
    const missingModules = ["@xterm/headless", "@xterm/addon-unicode11", "@lydell/node-pty"]
      .filter((name) => !moduleResolvable(name));
    if (missingModules.length > 0) {
      const optionalPty = missingModules.includes("@lydell/node-pty");
      skipOrFail(
        t,
        optionalPty
          ? "the pinned optional @lydell/node-pty native binding is unavailable"
          : "the pinned production TerminalSurface modules are unavailable",
      );
      return undefined;
    }
  }

  return { candidateSourceRoot, piBinTarget, expectedPiVersion, moduleSearchPath };
}

function makeSyntheticRoot(): string {
  const root = createNativeTempRoot("sh-");
  if (!root) {
    throw new Error("a writable canonical POSIX temporary directory is unavailable for the native backend test");
  }
  return root;
}

function assertBrokerSocketPathBudget(root: string): void {
  const brokerRoot = realpathSync(join(root, "broker"));
  const longestSocketPath = join(brokerRoot, "prg-st-XXXXXX", "s.sock");
  if (Buffer.byteLength(longestSocketPath, "utf8") > 103) {
    throw new Error("the canonical synthetic root cannot fit the production broker's bounded POSIX socket path");
  }
}

function makeSyntheticEnvironment(root: string, nodePath = ""): NodeJS.ProcessEnv {
  const nodeBin = dirname(process.execPath);
  const pathEntries = [nodeBin, "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const env: NodeJS.ProcessEnv = {
    PATH: [...new Set(pathEntries)].join(delimiter),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "xterm-256color",
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "home", ".config"),
    TMPDIR: join(root, "tmp"),
    TMP: join(root, "tmp"),
    TEMP: join(root, "tmp"),
  };
  if (nodePath) env.NODE_PATH = nodePath;
  return env;
}

function initializeSyntheticDirectories(root: string): void {
  for (const path of [
    join(root, "home"),
    join(root, "home", ".config"),
    join(root, "tmp"),
    join(root, "workspaces"),
    join(root, "observer"),
    join(root, "broker"),
  ]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
}

function copyBoundedRegularFile(source: string, destination: string, maxBytes = MAX_STAGED_FILE_BYTES): void {
  const stats = lstatSync(source);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > maxBytes) {
    throw new Error("safe candidate staging rejected a non-regular or oversized source file");
  }
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  copyFileSync(source, destination);
}

function copyBoundedCandidateTree(sourceRoot: string, destinationRoot: string): void {
  let copiedBytes = 0;
  let copiedFiles = 0;
  const visit = (source: string, destination: string, depth: number): void => {
    if (depth > MAX_STAGED_TREE_DEPTH) throw new Error("safe candidate staging exceeded its directory-depth bound");
    const rootStats = lstatSync(source);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
      throw new Error("safe candidate staging requires a real compiled source directory");
    }
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(source)) {
      const sourceEntry = join(source, name);
      const destinationEntry = join(destination, name);
      const stats = lstatSync(sourceEntry);
      if (stats.isDirectory() && !stats.isSymbolicLink()) {
        visit(sourceEntry, destinationEntry, depth + 1);
        continue;
      }
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_STAGED_FILE_BYTES) {
        throw new Error("safe candidate staging rejected a linked, special, or oversized compiled entry");
      }
      copiedFiles += 1;
      copiedBytes += stats.size;
      if (copiedFiles > MAX_STAGED_TREE_FILES || copiedBytes > MAX_STAGED_TREE_BYTES) {
        throw new Error("safe candidate staging exceeded its aggregate file bound");
      }
      mkdirSync(dirname(destinationEntry), { recursive: true, mode: 0o700 });
      copyFileSync(sourceEntry, destinationEntry);
    }
  };
  visit(sourceRoot, destinationRoot, 0);
}

function stageCandidate(root: string, prerequisites: StaticPrerequisites): StagedCandidate {
  const packageRoot = join(root, 'candidate "quoted" package');
  const entry = join(packageRoot, "dist", "src", "index.js");
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  copyBoundedCandidateTree(join(prerequisites.candidateSourceRoot, "dist", "src"), join(packageRoot, "dist", "src"));
  copyBoundedRegularFile(
    join(repositoryRoot(), "scripts", "pi-review-gate-launcher.cjs"),
    join(packageRoot, "scripts", "pi-review-gate-launcher.cjs"),
  );
  copyBoundedRegularFile(
    join(repositoryRoot(), "scripts", "session-host-startup-options.cjs"),
    join(packageRoot, "scripts", "session-host-startup-options.cjs"),
  );

  const shippedFiles: readonly string[][] = [
    ["skills", "pi-review-gate-orchestrator", "SKILL.md"],
    ["skills", "pi-review-gate-orchestrator", "references", "recovery.md"],
    ["skills", "pi-review-gate-execution", "SKILL.md"],
    ["skills", "pi-review-gate-research", "SKILL.md"],
    ["skills", "pi-review-gate-completion", "SKILL.md"],
  ];
  for (const parts of shippedFiles) {
    copyBoundedRegularFile(join(repositoryRoot(), ...parts), join(packageRoot, ...parts), 2 * 1024 * 1024);
  }
  for (const promptFile of [
    "execution-system-prompt.md",
    "orchestrator-system-prompt.md",
    "planning-system-prompt.md",
  ]) {
    copyBoundedRegularFile(
      join(repositoryRoot(), "scripts", promptFile),
      join(packageRoot, "scripts", promptFile),
      2 * 1024 * 1024,
    );
  }
  copyBoundedRegularFile(
    join(repositoryRoot(), "package.json"),
    join(packageRoot, "package.json"),
    2 * 1024 * 1024,
  );
  assert.ok(existsSync(entry), "safe candidate staging retained the compiled extension entry");
  return { packageRoot, entry, nodePath: prerequisites.moduleSearchPath };
}

function removeOwnedTree(root: string): boolean {
  let complete = true;
  const removeEntry = (path: string): void => {
    let stats;
    try {
      stats = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error("could not inspect a test-owned synthetic entry during bounded cleanup");
    }
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      for (const name of readdirSync(path)) removeEntry(join(path, name));
      try {
        rmdirSync(path);
      } catch {
        complete = false;
      }
    } else {
      try {
        unlinkSync(path);
      } catch {
        complete = false;
      }
    }
  };
  removeEntry(root);
  return complete;
}

const MAX_DIAGNOSTIC_REQUEST_ROWS = 12;
const DIAGNOSTIC_DIGEST_PREFIX_LENGTH = 16;
const DIAGNOSTIC_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,31}$/;

interface HandoffPromptExpectation {
  /** Bounded label only; the prompt itself is never rendered. */
  label: string;
  prompt: string;
}

interface HandoffJournalBarrier {
  /** Bounded identity for a failure report; never a prompt body. */
  label: string;
  /** The exact readiness predicate over durable journal records. */
  predicate: (records: ReadonlyArray<Record<string, unknown>>) => boolean;
  /** The original failure bound for this barrier; never widened or reset. */
  timeoutMs: number;
  /** The original failure description for this barrier. */
  description: string;
}

interface SessionSpawnFailureEvidence {
  /** Exact test-owned synthetic root whose evidence is kept after cleanup. */
  retainedRoot: string;
  /** Bounded, read-once failure facts attached to the original failure. */
  diagnostics: string;
}

function promptJsonDigest(prompt: string): string {
  // The single digest definition shared by the fidelity wait and its failure
  // diagnostics: exact SHA-256 over JSON.stringify so lone-surrogate and
  // whitespace differences are never conflated.
  return createHash("sha256").update(JSON.stringify(prompt), "utf8").digest("hex");
}

function boundedNumericField(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "unknown";
}

function boundedDigestField(value: unknown): string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
    ? value.slice(0, DIAGNOSTIC_DIGEST_PREFIX_LENGTH)
    : "absent";
}

/**
 * Bounded failure facts for the registered SessionSpawn handoff wait, read once
 * at the original readiness deadline. It never renders prompt text, never
 * claims an unreadable journal is empty, and never reinterprets matching
 * records as success: it only reports what the retained journal contains.
 */
function describeSessionSpawnHandoffFailure(options: {
  root: string;
  journalPath: string;
  expectations: readonly HandoffPromptExpectation[];
  readJournal?: (path: string) => string;
  /** Optional extra readiness fact reported as a boolean, never as success. */
  barrier?: { label: string; matches: (records: ReadonlyArray<Record<string, unknown>>) => boolean };
}): string {
  const expected = options.expectations.map((expectation) => ({
    label: expectation.label,
    digest: promptJsonDigest(expectation.prompt),
  }));
  const parts = [`retained synthetic root ${options.root}`];
  let journalText: string | undefined;
  let readError = "unreadable";
  let readableRecords: ReadonlyArray<Record<string, unknown>> | undefined;
  try {
    journalText = (options.readJournal ?? ((path: string) => readFileSync(path, "utf8")))(options.journalPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string" && DIAGNOSTIC_ERROR_CODE_PATTERN.test(code)) readError = code;
  }
  let matches: Array<{ label: string; matched: boolean }> = [];
  if (journalText === undefined) {
    // A read failure is reported as unknown evidence, never as zero records.
    parts.push(`provider journal unreadable (${readError}); record counts and digest matches are unknown, not zero`);
  } else {
    const lines = journalText.split("\n").filter((line) => line.trim().length > 0);
    const journalRecords: Array<Record<string, unknown>> = [];
    let unparsable = 0;
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) journalRecords.push(parsed as Record<string, unknown>);
        else unparsable += 1;
      } catch {
        unparsable += 1;
      }
    }
    const modelRequests = journalRecords.filter((record) => record.event === "model_request");
    parts.push(`provider journal readable: ${lines.length} line(s), ${journalRecords.length} record(s), ${unparsable} unparsable record(s), ${modelRequests.length} model_request record(s)`);
    for (const request of modelRequests.slice(0, MAX_DIAGNOSTIC_REQUEST_ROWS)) {
      parts.push(`model_request pid=${boundedNumericField(request.pid)} requestIndex=${boundedNumericField(request.requestIndex)} lastUserLength=${boundedNumericField(request.lastUserLength)} lastUserSha256=${boundedDigestField(request.lastUserSha256)}`);
    }
    if (modelRequests.length > MAX_DIAGNOSTIC_REQUEST_ROWS) {
      parts.push(`${modelRequests.length - MAX_DIAGNOSTIC_REQUEST_ROWS} further model_request record(s) omitted from bounded diagnostics`);
    }
    matches = expected.map((entry) => ({
      label: entry.label,
      matched: modelRequests.some((record) => record.lastUserSha256 === entry.digest),
    }));
    readableRecords = journalRecords;
  }
  parts.push(`expected exact digests: ${expected.map((entry) => `${entry.label} sha256=${entry.digest.slice(0, DIAGNOSTIC_DIGEST_PREFIX_LENGTH)}`).join(", ")}`);
  parts.push(matches.length > 0
    ? `exact expected digest matches: ${matches.map((match) => `${match.label}=${match.matched}`).join(", ")}`
    : "exact expected digest matches: unknown (provider journal unreadable)");
  if (options.barrier) {
    let barrierVerdict = "unknown (provider journal unreadable)";
    if (readableRecords !== undefined) {
      try {
        barrierVerdict = String(options.barrier.matches(readableRecords));
      } catch {
        barrierVerdict = "unknown (barrier predicate failed)";
      }
    }
    parts.push(`barrier ${options.barrier.label}=${barrierVerdict}`);
  }
  return parts.join("; ");
}

/**
 * Record retention intent and bounded facts without ever replacing the original
 * readiness failure: a diagnostics defect still reports the retained root.
 */
function collectSessionSpawnHandoffFailure(options: {
  root: string;
  journalPath: string;
  expectations: readonly HandoffPromptExpectation[];
  readJournal?: (path: string) => string;
  barrier?: { label: string; matches: (records: ReadonlyArray<Record<string, unknown>>) => boolean };
}): SessionSpawnFailureEvidence {
  try {
    return { retainedRoot: options.root, diagnostics: describeSessionSpawnHandoffFailure(options) };
  } catch {
    return {
      retainedRoot: options.root,
      diagnostics: `retained synthetic root ${options.root}; bounded failure diagnostics unavailable`,
    };
  }
}

/**
 * Decide the fate of the test-owned synthetic root after every owned process,
 * subscription, broker, registration, and profile has already been cleaned up
 * and settled. A recorded handoff failure keeps exactly that owned root so its
 * evidence survives; cleanup-error precedence and the existing unexpected-entry
 * failure stay unchanged.
 */
function finalizeEvidenceRoot(options: {
  root: string;
  retainedRoot?: string;
  cleanupError?: unknown;
  remove?: (root: string) => boolean;
}): { cleanupError?: unknown; retainedRoot?: string } {
  if (options.cleanupError) return { cleanupError: options.cleanupError, retainedRoot: options.retainedRoot };
  if (options.retainedRoot !== undefined) {
    if (resolve(options.retainedRoot) !== resolve(options.root)) {
      return {
        cleanupError: new Error("the recorded native proof evidence root is not the test-owned synthetic root"),
        retainedRoot: options.retainedRoot,
      };
    }
    return { retainedRoot: options.retainedRoot };
  }
  if (!(options.remove ?? removeOwnedTree)(options.root)) {
    return { cleanupError: new Error("native proof cleanup preserved an unexpected entry"), retainedRoot: options.retainedRoot };
  }
  return { retainedRoot: options.retainedRoot };
}

/**
 * One durable prompt-journal readiness barrier. It uses the already-exported
 * durable `ChangeSignal.waitForRecheck` with the exact predicate, the original
 * timeout, and the original description, so an independently appended durable
 * record is observed even when no watcher notification arrives. It never
 * retries, resets, or extends the bound, and a diagnostic record never becomes
 * success. A failure is rethrown unchanged with bounded retained evidence.
 */
async function awaitDurableJournalBarrier(options: {
  signal: DurableChangeSignal;
  barrier: HandoffJournalBarrier;
  records: () => ReadonlyArray<Record<string, unknown>>;
  onFailure?: (barrier: HandoffJournalBarrier) => SessionSpawnFailureEvidence | undefined;
}): Promise<void> {
  try {
    await options.signal.waitForRecheck(
      () => options.barrier.predicate(options.records()),
      options.barrier.timeoutMs,
      options.barrier.description,
    );
  } catch (error) {
    const evidence = options.onFailure?.(options.barrier);
    if (!evidence) throw error;
    const originalMessage = error instanceof Error ? error.message : `${options.barrier.description}: operation failed`;
    throw new Error(`${originalMessage} (${evidence.diagnostics})`, { cause: error });
  }
}

/**
 * The registered handoff case's two positive provider-journal barriers: the
 * exact long+short digest predicate and the existing parent follow-up
 * requestIndex barrier. Their original bounds and descriptions live here so the
 * deterministic control can assert they were not widened, reset, or reworded.
 */
function sessionSpawnJournalBarriers(options: {
  longPrompt: string;
  shortPrompt: string;
  expectedDigest: (prompt: string) => string;
}): HandoffJournalBarrier[] {
  return [
    {
      label: "long-and-short-first-user-text",
      predicate: (journalRecords) => [options.longPrompt, options.shortPrompt].every((prompt) => journalRecords
        .some((record) => record.event === "model_request" && record.lastUserSha256 === options.expectedDigest(prompt))),
      timeoutMs: 90_000,
      description: "real native children receive exact long and short first-user text",
    },
    {
      label: "parent-followup-requestIndex",
      predicate: (journalRecords) => journalRecords.some((record) => record.requestIndex === 1),
      timeoutMs: EVENT_TIMEOUT_MS,
      description: "parent observes all native tool results",
    },
  ];
}

function safeNodeOptionsQuote(path: string): string {
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function resolvePiExecutable(
  prerequisites: StaticPrerequisites,
  root: string,
  t: { skip(message?: string): void },
): ReturnType<typeof resolveNativePi> | undefined {
  const env = makeSyntheticEnvironment(root, prerequisites.moduleSearchPath);
  let resolved: ReturnType<typeof resolveNativePi>;
  try {
    resolved = resolveNativePi({ executable: prerequisites.piBinTarget, env });
  } catch {
    // Do not echo the CLI path, probe output, or any environment detail.
    skipOrFail(t, "the explicitly pinned Pi bin is not a supported stable Node CLI >=1.0.4 under the production resolver");
    return undefined;
  }
  assert.equal(resolved.version, prerequisites.expectedPiVersion, "the actual CLI version matches its explicit runtime pin");
  return resolved;
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, description: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(new Error(`${description}: deadline exceeded`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(new Error(`${description}: operation failed`));
      },
    );
  });
}

class ChangeSignal {
  private readonly listeners = new Set<() => void>();

  notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  waitFor(predicate: () => boolean, timeoutMs: number, description: string): Promise<void> {
    return new Promise<void>((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.listeners.delete(check);
        if (error) rejectPromise(error);
        else resolvePromise();
      };
      const check = (): void => {
        if (settled) return;
        try {
          if (predicate()) finish();
        } catch {
          finish(new Error(`${description}: the bounded event predicate failed`));
        }
      };
      // Status/frame/reply/output/exit state changes notify in process.
      // Durable file journals use the shared waitForRecheck seam instead;
      // this strict baseline must still expose a missing notification.
      const timer = setTimeout(() => finish(new Error(`${description}: deadline exceeded`)), timeoutMs);
      this.listeners.add(check);
      check();
    });
  }
}

class StatusJournal {
  readonly entries: SessionHostStatus[] = [];
  readonly signal = new ChangeSignal();

  push(status: SessionHostStatus): void {
    this.entries.push(status);
    this.signal.notify();
  }

  async waitFor(
    predicate: (status: SessionHostStatus) => boolean,
    timeoutMs: number,
    description: string,
    afterIndex = -1,
  ): Promise<SessionHostStatus> {
    let found: SessionHostStatus | undefined;
    await this.signal.waitFor(() => {
      found = this.entries.find((entry, index) => index > afterIndex && predicate(entry));
      return found !== undefined;
    }, timeoutMs, description);
    return found!;
  }
}

class FrameWatch {
  readonly signal = new ChangeSignal();
  revision = 0;
  text = "";

  constructor(
    private readonly getFrame: () => SurfaceFrame,
    private readonly stripSgr: (line: string) => string,
  ) {
    this.refresh();
  }

  refresh(): void {
    const frame = this.getFrame();
    this.text = frame.lines.map((line) => this.stripSgr(line)).join("\n");
    this.revision += 1;
    this.signal.notify();
  }

  async waitFor(
    predicate: (text: string) => boolean,
    timeoutMs: number,
    description: string,
    afterRevision = this.revision,
  ): Promise<void> {
    await this.signal.waitFor(() => this.revision > afterRevision && predicate(this.text), timeoutMs, description);
  }
}

async function waitForOwnedChildClose(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (closedCliChildren.has(child)) return;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => finish(new Error("owned native CLI child did not close before its deadline")), timeoutMs);
    const onClose = (): void => {
      closedCliChildren.add(child);
      finish();
    };
    const onError = (): void => finish(new Error("owned native CLI child failed before close"));
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      child.off("close", onClose);
      child.off("error", onError);
      if (error) rejectPromise(error);
      else resolvePromise();
    };
    child.once("close", onClose);
    child.once("error", onError);
  });
}

async function stopOwnedCliChild(child: ChildProcess): Promise<void> {
  if (closedCliChildren.has(child) || child.pid === undefined) return;
  try { child.kill("SIGTERM"); } catch { /* only this test-owned direct child is addressed */ }
  try {
    // Leave longer than the trusted preload's owned spawnSync deadline so it
    // can SIGKILL/reap its real Node descendant before parent escalation.
    await waitForOwnedChildClose(child, PRELOAD_DESCENDANT_TIMEOUT_MS + 2_000);
  } catch {
    try { child.kill("SIGKILL"); } catch { /* bounded escalation to the same owned handle */ }
    await waitForOwnedChildClose(child, 5_000);
  }
}

function waitForOwnerExit(owner: NativeBackendOwner, timeoutMs: number): Promise<void> {
  if (owner.exit) return Promise.resolve();
  return owner.exitSignal.waitFor(() => owner.exit !== undefined, timeoutMs, "owned native Pi PTY exit");
}

function processIsAlive(pidText: number | string): boolean {
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return false;
  }
}

async function stopOwnedPty(owner: NativeBackendOwner): Promise<void> {
  if (!owner.pty || owner.exit) return;
  try { owner.pty.kill("SIGTERM"); } catch { /* only this test-owned PTY handle is addressed */ }
  try {
    await waitForOwnerExit(owner, 5_000);
  } catch {
    try { owner.pty.kill("SIGKILL"); } catch { /* bounded escalation to the same owned PTY handle */ }
    await waitForOwnerExit(owner, 5_000);
  }
}

/**
 * Two independent observations of the owned child, taken once when the finite
 * graceful-exit bound expired and BEFORE any forced stop, so the evidence
 * survives a later cleanup rejection:
 * - `childPidPresent`: a `kill(pid, 0)` presence probe. It is not proof that
 *   the child is still running teardown — it can also succeed for a child that
 *   already exited but has not been reaped yet.
 * - `extensionShutdownRecorded`: whether the owned observer log, if readable,
 *   already contains a `session_shutdown` record (a missing log reads as no
 *   marker). A readable log without the marker and an unreadable log are
 *   reported distinctly.
 *
 * Both are reported as observations only, never as a diagnosis. A recorded
 * marker is also consistent with an earlier shutdown handler that has not
 * returned, and an absent marker with any earlier awaited step not having
 * settled, so neither observation identifies where a shutdown is blocked, and
 * neither is evidence that the graceful stop passed: the timeout still fails.
 */
function describeSigtermShutdownPhase(owner: NativeBackendOwner, elapsedMs: number): string {
  let extensionShutdownRecorded: "true" | "false" | "unreadable" = "unreadable";
  try {
    extensionShutdownRecorded = observerRecords(owner.observerFile).some((record) => record.type === "session_shutdown") ? "true" : "false";
  } catch {
    // Reported as unreadable rather than as a missing marker; the retained root
    // and the thrown failure remain the authority.
  }
  const pid = owner.pty === undefined ? Number.NaN : Number(owner.pty.pid);
  const childPidPresent = !Number.isSafeInteger(pid) || pid <= 0 ? "unknown" : processIsAlive(pid) ? "true" : "false";
  return `elapsedMs=${Math.round(elapsedMs)} childPidPresent=${childPidPresent} extensionShutdownRecorded=${extensionShutdownRecorded}`;
}

async function assertGracefulSigterm(owner: NativeBackendOwner): Promise<void> {
  assert.ok(owner.pty, "the native Pi PTY was spawned");
  assert.equal(owner.exit, undefined, "the owned native Pi PTY was alive before SIGTERM");
  const sigtermStartedAt = process.hrtime.bigint();
  try {
    owner.pty.kill("SIGTERM");
  } catch {
    throw new Error("the owned native Pi PTY did not accept its graceful SIGTERM");
  }
  try {
    await waitForOwnerExit(owner, CHILD_EXIT_TIMEOUT_MS);
  } catch {
    const timeoutMessage = `the real native Pi PTY did not exit gracefully after SIGTERM (${describeSigtermShutdownPhase(owner, Number(process.hrtime.bigint() - sigtermStartedAt) / 1e6)})`;
    try {
      await stopOwnedPty(owner);
    } catch (cleanupError) {
      // The bounded cleanup bounds are unchanged and both outcomes stay a
      // failure: the phase-bearing timeout message is still thrown, with the
      // cleanup rejection retained as its cause.
      throw new Error(`${timeoutMessage} (the forced-stop cleanup also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)})`, { cause: cleanupError });
    }
    throw new Error(timeoutMessage);
  }
  const exitEvent = owner.exit as NativePtyExit | undefined;
  assert.ok(exitEvent, "the owned native Pi PTY delivered a bounded exit event");
  assert.equal(exitEvent.exitCode, 0, "native Pi gracefully handles SIGTERM and exits successfully");
  assert.ok(
    observerRecords(owner.observerFile).some((record) => record.type === "session_shutdown"),
    "SIGTERM ran the real native extension shutdown lifecycle",
  );
  assert.equal(exitEvent.signal ?? 0, 0, "native Pi exits normally without signal termination or escalation");
  assert.equal(processIsAlive(owner.pty.pid), false, "the owned native Pi child PID is no longer alive");
}

function assertOwnedStatuses(owner: NativeBackendOwner, generation: string): void {
  assert.ok(owner.statuses.entries.length > 0, "the real reporter delivered at least one authenticated status");
  for (const status of owner.statuses.entries) {
    assert.equal(status.instanceId, owner.id, "the broker delivered status only to its registered native owner");
    assert.equal(status.generation, generation, "the authentic reporter status carries this broker generation");
    assert.ok(status.pendingInput === null || typeof status.pendingInput === "boolean", "pending input is unknown or actually observed");
  }
}

function sessionFileHasStoredName(sessionFile: string, expectedName: string): boolean {
  const stats = lstatSync(sessionFile);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_STAGED_FILE_BYTES) {
    throw new Error("owned native session file is not a bounded regular file");
  }
  let latestName: unknown;
  for (const line of readFileSync(sessionFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { type?: unknown; name?: unknown };
      if (entry.type === "session_info") latestName = entry.name;
    } catch {
      // Ignore only a possibly incomplete append; complete native entries are checked.
    }
  }
  return latestName === expectedName;
}

function observerRecords(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function observerExtensionSource(): string {
  return String.raw`'use strict';
const fs = require('node:fs');
const destination = process.env.PRG_NATIVE_BACKEND_OBSERVER_FILE;
const append = (record) => fs.appendFileSync(destination, JSON.stringify(record) + '\n', 'utf8');
module.exports = (pi) => {
  pi.on('session_start', (...args) => {
    const ctx = args.find((arg) => arg && typeof arg === 'object' && arg.ui && typeof arg.ui === 'object');
    let isIdleValue = null;
    let hasIsIdle = false;
    if (ctx && typeof ctx.isIdle === 'function') {
      hasIsIdle = true;
      try { isIdleValue = ctx.isIdle(); } catch { isIdleValue = null; }
    }
    const sessionFile = ctx && ctx.sessionManager && typeof ctx.sessionManager.getSessionFile === 'function'
      ? ctx.sessionManager.getSessionFile()
      : undefined;
    append({ type: 'session_start', mode: ctx && ctx.mode, hasIsIdle, isIdleValue, sessionFile });
  });
  pi.on('agent_start', () => append({ type: 'agent_start' }));
  pi.on('session_shutdown', () => append({ type: 'session_shutdown' }));
};
module.exports.default = module.exports;
`;
}

function readProfileDigest(profile: PreparedProfile): string {
  return createHash("sha256").update(readFileSync(join(profile.agentDir, "review-gate.json"))).digest("hex");
}

async function createNativeOwner(
  ptyModule: NativePtyModule,
  surfaceModule: TerminalSurfaceModule,
  onSpawned: (owner: NativeBackendOwner) => void,
  options: {
    id: string;
    profile: PreparedProfile;
    observerFile: string;
    descriptor: ReturnType<typeof prepareNativeLaunch>;
    registration: StatusRegistration;
    statuses: StatusJournal;
    bootstrapEnv?: NodeJS.ProcessEnv;
  },
): Promise<NativeBackendOwner> {
  const statuses = options.statuses;
  const replies: string[] = [];
  const replySignal = new ChangeSignal();
  const owner = {
    id: options.id,
    profile: options.profile,
    observerFile: options.observerFile,
    registration: options.registration,
    statuses,
    descriptor: options.descriptor,
    replies,
    replySignal,
    exitSignal: new ChangeSignal(),
    outputRevision: 0,
    outputSignal: new ChangeSignal(),
    parseFailed: false,
    pty: undefined,
    exit: undefined,
    dataSubscription: undefined,
    exitSubscription: undefined,
    surface: undefined,
    frames: undefined,
  } as unknown as NativeBackendOwner;

  let pty: NativePtyHandle | undefined;
  const surface = new surfaceModule.TerminalSurface(PTY_COLS, PTY_ROWS, {
    onReply: (data) => {
      replies.push(data);
      replySignal.notify();
      try { pty?.write(data); } catch { /* the owning PTY may already have exited */ }
    },
    onChange: () => owner.frames?.refresh(),
  });
  owner.surface = surface;
  owner.frames = new FrameWatch(() => surface.frame(), surfaceModule.stripGeneratedSgr);

  const childEnv = { ...options.descriptor.env, ...options.bootstrapEnv };
  childEnv[HOST_BOOTSTRAP_ENV] = JSON.stringify(options.registration.bootstrap);
  childEnv.PRG_NATIVE_BACKEND_OBSERVER_FILE = options.observerFile;
  try {
    pty = ptyModule.spawn(options.descriptor.file, [...options.descriptor.args], {
      name: "xterm-256color",
      cols: PTY_COLS,
      rows: PTY_ROWS,
      cwd: options.descriptor.cwd,
      env: childEnv,
      encoding: "utf8",
    });
  } catch {
    surface.dispose();
    throw new Error("the actual pinned native Pi CLI did not spawn in its owned PTY");
  }
  owner.pty = pty;
  owner.exitSubscription = pty.onExit((event) => {
    owner.exit = event;
    owner.exitSignal.notify();
  });
  onSpawned(owner);
  owner.dataSubscription = pty.onData((data) => {
    try {
      surface.write(data);
    } catch {
      owner.parseFailed = true;
    }
    owner.outputRevision += 1;
    owner.outputSignal.notify();
  });
  return owner;
}

function makeArgs(observerFile: string): string[] {
  return [
    "--offline",
    "--no-context-files",
    "--no-skills",
    "--no-themes",
    "--extension",
    observerFile,
  ];
}

async function disposeBackendResources(options: {
  root: string;
  owners: NativeBackendOwner[];
  child?: ChildProcess;
  registrations: StatusRegistration[];
  profiles: PreparedProfile[];
  broker?: StatusBroker;
}): Promise<void> {
  let cleanupError: Error | undefined;
  let allProcessesExited = true;
  if (options.child) {
    try { await stopOwnedCliChild(options.child); } catch {
      cleanupError = new Error("the owned native CLI child could not be confirmed closed");
      allProcessesExited = false;
    }
  }
  for (const owner of options.owners) {
    try { await stopOwnedPty(owner); } catch {
      cleanupError ??= new Error("an owned native Pi PTY could not be confirmed exited");
      allProcessesExited = false;
    }
    if (owner.pty && (!owner.exit || processIsAlive(owner.pty.pid))) allProcessesExited = false;
  }
  for (const owner of options.owners) {
    try { owner.dataSubscription?.dispose(); } catch { cleanupError ??= new Error("an owned PTY output subscription could not be disposed"); }
    try { owner.exitSubscription?.dispose(); } catch { cleanupError ??= new Error("an owned PTY exit subscription could not be disposed"); }
    try { owner.surface.dispose(); } catch { cleanupError ??= new Error("an owned TerminalSurface could not be disposed"); }
  }
  for (const registration of options.registrations) {
    try { registration.release(); } catch { cleanupError ??= new Error("an owned broker registration could not be released"); }
  }
  let brokerClosed = !options.broker;
  if (options.broker) {
    const socketPath = options.broker.socketPath;
    const transportDir = dirname(socketPath);
    try {
      await withDeadline(options.broker.dispose(), 5_000, "production status broker disposal");
      brokerClosed = !existsSync(socketPath) && !existsSync(transportDir);
      if (!brokerClosed) cleanupError ??= new Error("the production status broker did not close its owned socket resources");
    } catch {
      cleanupError ??= new Error("the production status broker did not finish bounded disposal");
    }
  }
  for (const profile of options.profiles) {
    try { profile.release(); } catch { cleanupError ??= new Error("a synthetic profile admission could not be released"); }
  }
  if (allProcessesExited && brokerClosed) {
    const removed = removeOwnedTree(options.root);
    if (!removed) cleanupError ??= new Error("the synthetic root could not be fully removed by bounded cleanup");
  } else {
    cleanupError ??= new Error("the synthetic root was preserved because an owned process or broker resource remains live");
  }
  if (cleanupError) throw cleanupError;
}

function launchDescriptor(
  candidate: StagedCandidate,
  profile: PreparedProfile,
  executable: string,
  root: string,
  observerFile: string,
  nodePath: string,
  extraEnv: NodeJS.ProcessEnv = {},
): ReturnType<typeof prepareNativeLaunch> {
  return prepareNativeLaunch({
    packageRoot: candidate.packageRoot,
    agentDir: profile.agentDir,
    workspace: profile.workspace,
    piExecutable: executable,
    args: makeArgs(observerFile),
    env: { ...makeSyntheticEnvironment(root, nodePath), ...extraEnv },
  });
}

function createWorkspace(root: string, name: string): string {
  const path = join(root, "workspaces", name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

function createSessionObserverFiles(root: string, owner: string): { log: string; extension: string } {
  const log = join(root, "observer", `${owner}.jsonl`);
  const extension = join(root, "observer", `${owner}-extension.cjs`);
  writeFileSync(extension, observerExtensionSource(), { mode: 0o600 });
  return { log, extension };
}

test("the durable journal signal rechecks its exact predicate once at the unchanged deadline", async () => {
  // A cadence beyond this unchanged 20ms deadline isolates the shared durable
  // method's final recheck; in-process notification waits remain strict.
  const recheckIntervalMs = 1_000;
  let ready = false;
  let calls = 0;
  const missed = new DurableChangeSignal().waitForRecheck(() => (calls++, ready), 20, "missed notification", undefined, recheckIntervalMs);
  queueMicrotask(() => { ready = true; }); // condition becomes true without notify()
  await missed;
  assert.equal(calls, 2, "one initial check plus one deadline recheck; no polling");
  await assert.rejects(new DurableChangeSignal().waitForRecheck(() => false, 20, "still false", undefined, recheckIntervalMs), /^Error: still false: deadline exceeded$/);
  let thrown = 0;
  const throwing = (): boolean => { if (thrown++ > 0) throw new Error("predicate"); return false; };
  await assert.rejects(new DurableChangeSignal().waitForRecheck(throwing, 20, "throwing", undefined, recheckIntervalMs), /^Error: throwing: bounded event predicate failed$/);
});

test("production early preload consumes native authorization before trusted require and its real Node descendant", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const prerequisites = staticPrerequisites(t, false);
  if (!prerequisites) return;

  const root = makeSyntheticRoot();
  const owners: NativeBackendOwner[] = [];
  const profiles: PreparedProfile[] = [];
  const registrations: StatusRegistration[] = [];
  let broker: StatusBroker | undefined;
  let child: ChildProcess | undefined;
  t.after(async () => disposeBackendResources({ root, owners, profiles, registrations, broker, child }));

  initializeSyntheticDirectories(root);
  assertBrokerSocketPathBudget(root);
  const pi = resolvePiExecutable(prerequisites, root, t);
  if (!pi) return;
  const candidate = stageCandidate(root, prerequisites);
  const registry = new ProfileRegistry({ stateRoot: join(root, "profile-state") });
  const profile = registry.prepare({ workspace: createWorkspace(root, "version-workspace") });
  profiles.push(profile);

  const userRequirePath = join(root, 'trusted preloader "with spaces".cjs');
  const directObservationPath = join(root, "observer", "direct.json");
  const descendantObservationPath = join(root, "observer", "descendant.json");
  const instanceId = randomUUID();
  const originalNodeOptions = `   --require=${safeNodeOptionsQuote(userRequirePath)}   --trace-warnings  `;
  const userRequireSource = `
'use strict';
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const expectedOptions = ${JSON.stringify(originalNodeOptions)};
const role = process.env.PRG_NATIVE_PRELOAD_ROLE;
const sticky = globalThis[Symbol.for(${JSON.stringify("pi-review-gate.session-host.state.v1")})];
const bootstrap = sticky && sticky.bootstrap;
const record = {
  role,
  bootstrapEnvPresent: Object.prototype.hasOwnProperty.call(process.env, ${JSON.stringify(HOST_BOOTSTRAP_ENV)}),
  restoreEnvPresent: Object.prototype.hasOwnProperty.call(process.env, ${JSON.stringify(NODE_OPTIONS_RESTORE_ENV)}),
  originalOptionsExact: process.env.NODE_OPTIONS === expectedOptions,
  stickyPresent: Boolean(bootstrap),
  stickyMatchesExpected: Boolean(bootstrap)
    && bootstrap.instanceId === process.env.PRG_NATIVE_EXPECTED_INSTANCE
    && bootstrap.generation === process.env.PRG_NATIVE_EXPECTED_GENERATION,
};
if (role === 'direct') {
  const childEnv = { ...process.env, PRG_NATIVE_PRELOAD_ROLE: 'descendant' };
  const child = spawnSync(process.execPath, ['-e', ''], {
    env: childEnv,
    timeout: ${PRELOAD_DESCENDANT_TIMEOUT_MS},
    killSignal: 'SIGKILL',
    maxBuffer: 65536,
    stdio: 'ignore',
  });
  record.descendantExited = !child.error && child.status === 0 && child.signal === null;
  fs.writeFileSync(process.env.PRG_NATIVE_DIRECT_OBSERVATION, JSON.stringify(record), { mode: 0o600 });
} else if (role === 'descendant') {
  fs.writeFileSync(process.env.PRG_NATIVE_DESCENDANT_OBSERVATION, JSON.stringify(record), { mode: 0o600 });
}
`;
  writeFileSync(userRequirePath, userRequireSource, { mode: 0o600 });

  const descriptor = prepareNativeLaunch({
    packageRoot: candidate.packageRoot,
    agentDir: profile.agentDir,
    workspace: profile.workspace,
    piExecutable: pi.file,
    args: ["--version"],
    env: {
      ...makeSyntheticEnvironment(root, candidate.nodePath),
      NODE_OPTIONS: originalNodeOptions,
      PRG_NATIVE_PRELOAD_ROLE: "direct",
      PRG_NATIVE_EXPECTED_INSTANCE: instanceId,
      PRG_NATIVE_DIRECT_OBSERVATION: directObservationPath,
      PRG_NATIVE_DESCENDANT_OBSERVATION: descendantObservationPath,
    },
  });
  assert.equal(descriptor.env[HOST_BOOTSTRAP_ENV], undefined, "preparation does not create a reporter authorization capability");
  const restore = JSON.parse(descriptor.env[NODE_OPTIONS_RESTORE_ENV] ?? "null") as { original?: unknown };
  assert.ok(restore.original === originalNodeOptions, "preparation records the exact original quoted/spaced NODE_OPTIONS");
  assert.ok(descriptor.env.NODE_OPTIONS?.includes("bootstrap-preload.js"), "production preparation prepends its own early Node preload");
  assert.ok(
    descriptor.args[0] === "--extension"
      && descriptor.args[1] === join(candidate.packageRoot, "dist", "src", "session-host", "reporter.js")
      && descriptor.args[2] === "--extension"
      && descriptor.args[3] === candidate.entry,
    "production launch keeps the real reporter before the real gate extension",
  );

  // Preparation completes before registration; the token enters the environment only at spawn.
  broker = await createStatusBroker({ socketRoot: join(root, "broker") });
  const registration = broker.register(instanceId, { onStatus: () => undefined, onDisconnect: () => undefined });
  registrations.push(registration);
  const launchEnv = {
    ...descriptor.env,
    [HOST_BOOTSTRAP_ENV]: JSON.stringify(registration.bootstrap),
    PRG_NATIVE_EXPECTED_GENERATION: registration.bootstrap.generation,
  };
  let stdout = "";
  let stdoutBytes = 0;
  let outputExceeded = false;
  try {
    child = spawn(descriptor.file, [...descriptor.args], {
      cwd: descriptor.cwd,
      env: launchEnv,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    throw new Error("the actual pinned Pi Node CLI --version process did not spawn");
  }
  child.once("close", () => closedCliChildren.add(child!));
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes <= 8192) stdout += chunk.toString("utf8");
    else outputExceeded = true;
  });
  await waitForOwnedChildClose(child, 20_000);
  assert.equal(child.exitCode, 0, "the actual native Node Pi CLI --version exits successfully");
  const reportedVersion = stdout.trim().match(/^(?:pi\s+)?v?(\d+\.\d+\.\d+)$/)?.[1];
  assert.ok(!outputExceeded && reportedVersion === pi.version, "the actual CLI reports the stable version accepted by resolveNativePi");

  assert.ok(existsSync(directObservationPath), "the trusted --require ran in the direct native CLI child");
  assert.ok(existsSync(descendantObservationPath), "the trusted --require ran in its independently spawned real Node descendant");
  const direct = JSON.parse(readFileSync(directObservationPath, "utf8")) as Record<string, unknown>;
  const descendant = JSON.parse(readFileSync(descendantObservationPath, "utf8")) as Record<string, unknown>;
  assert.equal(direct.role, "direct");
  assert.equal(direct.bootstrapEnvPresent, false, "the early preload consumes capability before trusted user require");
  assert.equal(direct.restoreEnvPresent, false, "the one-shot NODE_OPTIONS restore frame is consumed before trusted user require");
  assert.equal(direct.originalOptionsExact, true, "the trusted user require sees the exact original NODE_OPTIONS string");
  assert.equal(direct.stickyPresent, true, "the direct native child alone receives primed sticky authorization");
  assert.equal(direct.stickyMatchesExpected, true, "the direct child's sticky identity and generation match its own broker registration");
  assert.equal(direct.descendantExited, true, "the independently owned Node descendant exited within its SIGKILL-bounded spawnSync deadline");
  assert.equal(descendant.role, "descendant");
  assert.equal(descendant.bootstrapEnvPresent, false, "the descendant has no reporter bootstrap capability");
  assert.equal(descendant.restoreEnvPresent, false, "the descendant has no one-shot restore capability");
  assert.equal(descendant.originalOptionsExact, true, "the descendant inherits the exact original NODE_OPTIONS");
  assert.equal(descendant.stickyPresent, false, "the descendant has no process-local sticky reporter authorization");
  assert.equal(descendant.stickyMatchesExpected, false, "the descendant is not primed for the direct child's identity or generation");
  assert.equal(STICKY_STATE_KEY, Symbol.for("pi-review-gate.session-host.state.v1"), "the production sticky identity key remains stable");
});

test("two real native Pi PTYs retain per-owner status, draft, gate-menu, query-reply, and shutdown state", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const prerequisites = staticPrerequisites(t, true);
  if (!prerequisites) return;

  // Native binding and headless parser are loaded only after platform, pinned Pi,
  // compiled candidate, Node-floor, and optional-module prerequisites are established.
  let ptyModule: NativePtyModule;
  let surfaceModule: TerminalSurfaceModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    ptyModule = require("@lydell/node-pty") as NativePtyModule;
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    surfaceModule = require("../src/session-host/terminal-surface") as TerminalSurfaceModule;
  } catch {
    skipOrFail(t, "the pinned real native PTY binding or production TerminalSurface could not be loaded");
    return;
  }

  const root = makeSyntheticRoot();
  const owners: NativeBackendOwner[] = [];
  const profiles: PreparedProfile[] = [];
  const registrations: StatusRegistration[] = [];
  let broker: StatusBroker | undefined;
  t.after(async () => disposeBackendResources({ root, owners, profiles, registrations, broker }));

  initializeSyntheticDirectories(root);
  assertBrokerSocketPathBudget(root);
  const pi = resolvePiExecutable(prerequisites, root, t);
  if (!pi) return;
  const candidate = stageCandidate(root, prerequisites);
  const registry = new ProfileRegistry({ stateRoot: join(root, "profile-state") });
  const profileA = registry.prepare({ workspace: createWorkspace(root, "workspace-a") });
  profiles.push(profileA);
  const profileB = registry.prepare({ workspace: createWorkspace(root, "workspace-b") });
  profiles.push(profileB);
  assert.ok(profileA.agentDir !== profileB.agentDir, "the native Pi processes use distinct synthetic private profiles");
  // The multi-owner input witness starts after Pi's first-run Radius intro.
  for (const { agentDir } of profiles) {
    writeFileSync(join(agentDir, "settings.json"), '{"radiusIntroShown":true}\n', { flag: "wx", mode: 0o600 });
  }
  const profileBDigest = readProfileDigest(profileB);
  const observerA = createSessionObserverFiles(root, "owner-a");
  const observerB = createSessionObserverFiles(root, "owner-b");

  const descriptorA = launchDescriptor(candidate, profileA, pi.file, root, observerA.extension, candidate.nodePath, {
    PRG_NATIVE_BACKEND_OBSERVER_FILE: observerA.log,
  });
  const descriptorB = launchDescriptor(candidate, profileB, pi.file, root, observerB.extension, candidate.nodePath, {
    PRG_NATIVE_BACKEND_OBSERVER_FILE: observerB.log,
  });
  assert.equal(descriptorA.env[HOST_BOOTSTRAP_ENV], undefined, "A's launch preparation precedes status registration");
  assert.equal(descriptorB.env[HOST_BOOTSTRAP_ENV], undefined, "B's launch preparation precedes status registration");
  assert.equal(descriptorA.env.PI_CODING_AGENT_DIR, profileA.agentDir, "A's fresh native chat is stored under its private synthetic profile");
  assert.equal(descriptorB.env.PI_CODING_AGENT_DIR, profileB.agentDir, "B's fresh native chat is stored under its private synthetic profile");
  const forbiddenStartupFlags = new Set([
    "--session",
    "--session-id",
    "--sessionID",
    "--session-dir",
    "--no-session",
    "--continue",
    "--resume",
    "--fork",
  ]);
  for (const descriptor of [descriptorA, descriptorB]) {
    assert.ok(!descriptor.args.some((arg) => forbiddenStartupFlags.has(arg)), "native Pi starts a fresh profile-owned session without startup override arguments");
    assert.equal(descriptor.env.PI_CODING_AGENT_SESSION_DIR, undefined, "native Pi session storage follows its isolated profile");
  }

  broker = await createStatusBroker({ socketRoot: join(root, "broker") });
  const idA = randomUUID();
  const idB = randomUUID();
  const statusesA = new StatusJournal();
  const statusesB = new StatusJournal();
  const registrationA = broker.register(idA, {
    onStatus: (status) => statusesA.push(status),
    onDisconnect: () => undefined,
  });
  registrations.push(registrationA);
  const registrationB = broker.register(idB, {
    onStatus: (status) => statusesB.push(status),
    onDisconnect: () => undefined,
  });
  registrations.push(registrationB);

  const ownerA = await createNativeOwner(ptyModule, surfaceModule, (owner) => owners.push(owner), {
    id: idA,
    profile: profileA,
    observerFile: observerA.log,
    descriptor: descriptorA,
    registration: registrationA,
    statuses: statusesA,
  });
  const ownerB = await createNativeOwner(ptyModule, surfaceModule, (owner) => owners.push(owner), {
    id: idB,
    profile: profileB,
    observerFile: observerB.log,
    descriptor: descriptorB,
    registration: registrationB,
    statuses: statusesB,
  });

  const initialA = await statusesA.waitFor((status) => status.type === "status", EVENT_TIMEOUT_MS, "owner A authenticated native status");
  const initialB = await statusesB.waitFor((status) => status.type === "status", EVENT_TIMEOUT_MS, "owner B authenticated native status");
  for (const initial of [initialA, initialB]) {
    assert.equal(initial.busy, false, "session-start readiness is established by the real native ctx.isIdle probe");
    assert.deepEqual(initial.activity, ["Ready"], "the reporter's actual idle probe yields Ready");
    assert.ok(
      initial.pendingInput === null || typeof initial.pendingInput === "boolean",
      "pending input is unknown or an actually observed native-widget value",
    );
  }
  assert.equal(initialA.instanceId, idA, "A's authentic status belongs to A's registration");
  assert.equal(initialB.instanceId, idB, "B's authentic status belongs to B's registration");
  assert.equal(initialA.generation, broker.generation);
  assert.equal(initialB.generation, broker.generation);

  for (const owner of owners) {
    await owner.replySignal.waitFor(() => owner.replies.length > 0, EVENT_TIMEOUT_MS, "native Pi terminal query reply to its owning PTY");
    await owner.frames.signal.waitFor(() => owner.frames.revision > 1, EVENT_TIMEOUT_MS, "native Pi output parsed into its owning TerminalSurface");
    assert.equal(owner.parseFailed, false, "the production TerminalSurface accepted native Pi output");
  }

  const observationDeadline = EVENT_TIMEOUT_MS;
  // Dedicated durable-file signals: each `fs.watch` notification only triggers a
  // re-read of that owned observer journal, so readiness uses the shared durable
  // recheck. Both predicates, the deadline, and the descriptions are unchanged.
  const observationSignalA = new DurableChangeSignal();
  const observationSignalB = new DurableChangeSignal();
  const watchObserver = (path: string, signal: DurableChangeSignal): (() => void) => {
    const fsWatch = require("node:fs").watch(dirname(path), (_event: string, filename: string | Buffer | null) => {
      if (filename === null || filename.toString() === path.slice(dirname(path).length + 1)) signal.notify();
    }) as { close(): void };
    return () => fsWatch.close();
  };
  const closeWatchA = watchObserver(join(root, "observer", "owner-a.jsonl"), observationSignalA);
  const closeWatchB = watchObserver(join(root, "observer", "owner-b.jsonl"), observationSignalB);
  try {
    await Promise.all([
      observationSignalA.waitForRecheck(() => observerRecords(join(root, "observer", "owner-a.jsonl")).some((record) => record.type === "session_start"), observationDeadline, "owner A native ctx.isIdle observation"),
      observationSignalB.waitForRecheck(() => observerRecords(join(root, "observer", "owner-b.jsonl")).some((record) => record.type === "session_start"), observationDeadline, "owner B native ctx.isIdle observation"),
    ]);
  } finally {
    closeWatchA();
    closeWatchB();
  }
  for (const path of [join(root, "observer", "owner-a.jsonl"), join(root, "observer", "owner-b.jsonl")]) {
    const sessionStart = observerRecords(path).find((record) => record.type === "session_start");
    assert.ok(sessionStart, "the real native hook context was observed without logging its contents");
    assert.equal(sessionStart.hasIsIdle, true, "the actual Pi TUI context exposes isIdle");
    assert.equal(sessionStart.isIdleValue, true, "the native Pi context reports idle at session start");
    assert.equal(sessionStart.mode, "tui", "the reporter and probe observe an actual native TUI session");
  }

  const draftA = "/review-settings";
  const draftB = `NATIVE_BACKEND_SIBLING_${randomUUID().slice(0, 8)}`;
  const writeToOwner = (id: string, data: string): NativeBackendOwner => {
    const owner = owners.find((candidateOwner) => candidateOwner.id === id);
    if (!owner?.pty) throw new Error("input requires an explicitly addressed live native PTY owner");
    owner.pty.write(data);
    return owner;
  };

  const afterA = ownerA.frames.revision;
  writeToOwner(idA, draftA);
  await ownerA.frames.waitFor((frame) => frame.includes(draftA), EVENT_TIMEOUT_MS, "native command remains an editor draft before Enter", afterA);
  const beforeDraftB = ownerB.frames.revision;
  writeToOwner(idB, draftB);
  await ownerB.frames.waitFor((frame) => frame.includes(draftB), EVENT_TIMEOUT_MS, "owner B native editor draft", beforeDraftB);
  assert.ok(ownerA.frames.text.includes("/review-settings"), "A's unsubmitted native command is visible only on A's frame");
  assert.ok(!ownerA.frames.text.includes(draftB), "B's draft never appears in A's TerminalSurface frame");
  assert.ok(ownerB.frames.text.includes(draftB), "B's native draft is present in B's own frame");
  assert.ok(!ownerB.frames.text.includes("/review-settings"), "A's native command never appears in B's TerminalSurface frame");
  assert.equal(observerRecords(ownerA.observerFile).filter((record) => record.type === "agent_start").length, 0, "typing the native draft did not submit a model prompt");
  assert.equal(observerRecords(ownerB.observerFile).filter((record) => record.type === "agent_start").length, 0, "typing the sibling draft did not submit a model prompt");
  assert.equal(ownerA.statuses.entries.some((status) => status.busy === true), false, "typing leaves A's actual Pi session idle");
  assert.equal(ownerB.statuses.entries.some((status) => status.busy === true), false, "typing leaves B's actual Pi session idle");

  const ownerBStatusCountBeforeMenu = ownerB.statuses.entries.length;
  const ownerAFrameBeforeEnter = ownerA.frames.revision;
  writeToOwner(idA, "\r");
  await ownerA.frames.waitFor(
    (frame) => frame.includes("Review settings")
      && frame.includes("Operating mode")
      && frame.includes("Mode cycle hotkey")
      && frame.includes("Worker resources"),
    EVENT_TIMEOUT_MS,
    "the genuine production /review-settings menu opens in A's current native frame",
    ownerAFrameBeforeEnter,
  );
  const menuTopRevision = ownerA.frames.revision;
  writeToOwner(idA, "\x1b[A");
  await ownerA.frames.waitFor(
    (frame) => frame.includes("Review settings")
      && frame.includes("Save changes")
      && frame.includes("Cancel")
      && !frame.includes("Operating mode"),
    EVENT_TIMEOUT_MS,
    "native menu navigation renders the final settings rows in A's current frame",
    menuTopRevision,
  );
  assert.ok(!ownerA.frames.text.includes(draftB), "the settings menu frame is owned by A, not B's draft");
  assert.ok(ownerB.frames.text.includes(draftB), "the unaddressed sibling retains its independent native draft while A's menu is open");
  assert.ok(!ownerB.frames.text.includes("Review settings"), "A's native gate menu is absent from B's current frame");
  assert.equal(ownerB.statuses.entries.length, ownerBStatusCountBeforeMenu, "A's gate interaction did not change B's status ownership");

  const ownerBOutputBeforeResize = ownerB.outputRevision;
  ownerB.surface.resize(PTY_COLS - 1, PTY_ROWS);
  ownerB.pty!.resize(PTY_COLS - 1, PTY_ROWS);
  await ownerB.outputSignal.waitFor(
    () => ownerB.outputRevision > ownerBOutputBeforeResize,
    EVENT_TIMEOUT_MS,
    "the unaddressed native child continues producing PTY output",
  );
  await withDeadline(ownerB.surface.flush(), EVENT_TIMEOUT_MS, "owned TerminalSurface output flush");
  assert.equal(ownerB.parseFailed, false, "the unaddressed child's new output still parses through its own surface");
  assert.equal(ownerB.surface.frame().cols, PTY_COLS - 1, "B's current TerminalSurface frame owns its resized geometry");
  assert.ok(!ownerB.frames.text.includes("Review settings"), "A's native gate menu never enters B's resized frame");
  assert.ok(ownerA.frames.text.includes("Review settings"), "B's unaddressed output does not replace A's live gate menu frame");

  const menuRevision = ownerA.frames.revision;
  writeToOwner(idA, "\x1b");
  await ownerA.frames.waitFor(
    (frame) => !frame.includes("Review settings") && !frame.includes("Save changes"),
    EVENT_TIMEOUT_MS,
    "native Escape closes the genuine settings menu on its owning PTY",
    menuRevision,
  );
  assert.ok(!ownerB.frames.text.includes("Review settings"), "the closed A menu never enters B's frame");
  assert.equal(readProfileDigest(profileB), profileBDigest, "opening and canceling A's settings menu leaves B's private profile unchanged");
  assert.equal(observerRecords(ownerA.observerFile).filter((record) => record.type === "agent_start").length, 0, "the native settings command and Escape did not submit a model prompt");
  assert.equal(observerRecords(ownerB.observerFile).filter((record) => record.type === "agent_start").length, 0, "B's retained draft was never submitted");

  assertOwnedStatuses(ownerA, broker.generation);
  assertOwnedStatuses(ownerB, broker.generation);
  assert.equal(ownerA.statuses.entries.some((status) => status.instanceId === idB), false, "A's status journal contains no B identity");
  assert.equal(ownerB.statuses.entries.some((status) => status.instanceId === idA), false, "B's status journal contains no A identity");

  await assertGracefulSigterm(ownerA);
  await assertGracefulSigterm(ownerB);
});

test("real Pi receives literal SessionSpawn prompts and preserves long native titles under native whitespace rules", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const prerequisites = staticPrerequisites(t, true);
  if (!prerequisites) return;

  let ptyModule: NativePtyModule;
  let surfaceModule: TerminalSurfaceModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    ptyModule = require("@lydell/node-pty") as NativePtyModule;
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    surfaceModule = require("../src/session-host/terminal-surface") as TerminalSurfaceModule;
  } catch {
    skipOrFail(t, "the pinned real native PTY binding or production TerminalSurface could not be loaded");
    return;
  }

  const root = makeSyntheticRoot();
  const owners: NativeBackendOwner[] = [];
  const profiles: PreparedProfile[] = [];
  const registrations: StatusRegistration[] = [];
  const watchers: Array<{ close(): void }> = [];
  const stagedPayloads: Array<{ discard(): void }> = [];
  let broker: StatusBroker | undefined;
  t.after(async () => {
    for (const watcher of watchers) watcher.close();
    let settled = true;
    for (const owner of owners) {
      try { await stopOwnedPty(owner); } catch { settled = false; }
      if (owner.pty && (!owner.exit || processIsAlive(owner.pty.pid))) settled = false;
    }
    if (settled) for (const staged of stagedPayloads) staged.discard();
    await disposeBackendResources({ root, owners, profiles, registrations, broker });
  });

  initializeSyntheticDirectories(root);
  assertBrokerSocketPathBudget(root);
  const pi = resolvePiExecutable(prerequisites, root, t);
  if (!pi) return;
  const candidate = stageCandidate(root, prerequisites);
  const registry = new ProfileRegistry({ stateRoot: join(root, "profile-state") });
  const providerExtension = join(repositoryRoot(), "tests", "fixtures", "session-host-native-provider.cjs");
  const fixtureAgentDir = realpathSync(resolve(process.env.PI_REVIEW_GATE_INSTALLED_AGENT!));
  broker = await createStatusBroker({ socketRoot: join(root, "broker") });

  const cases = [
    {
      key: "at-leading",
      id: randomUUID(),
      title: `  ${"Native title beyond the advisory sidebar width ".repeat(3)}  `,
      prompt: "@literal-at-file.txt\nThis text must not be expanded from a file.",
    },
    {
      key: "flag-leading",
      id: randomUUID(),
      title: `Flag-leading title beyond the advisory sidebar width ${"x".repeat(32)}`,
      prompt: "--session /tmp/not-a-session-selection.jsonl\nThis entire string is user text.",
    },
  ] as const;

  const prepared: Array<{
    id: string;
    profile: PreparedProfile;
    observer: { log: string; extension: string };
    descriptor: ReturnType<typeof prepareNativeLaunch>;
    statuses: StatusJournal;
    providerState: string;
    journal: string;
    prompt: string;
    title: string;
    signal: DurableChangeSignal;
  }> = [];
  for (const request of cases) {
    const profile = registry.prepare({ workspace: createWorkspace(root, `workspace-${request.key}`) });
    profiles.push(profile);
    const observer = createSessionObserverFiles(root, request.key);
    const literalAtFile = join(profile.workspace, "literal-at-file.txt");
    writeFileSync(literalAtFile, "FILE CONTENT MUST NOT REPLACE THE @-LEADING PROMPT\n", { mode: 0o600 });
    const providerState = join(root, "provider-state", request.key);
    mkdirSync(providerState, { recursive: true, mode: 0o700 });
    writeFileSync(join(providerState, "turn-script.json"), JSON.stringify({ steps: [{ text: "fixture-turn-complete" }] }), { mode: 0o600 });

    const inheritedArgs = [
      ...makeArgs(observer.extension),
      "--extension", candidate.entry,
      "--extension", providerExtension,
      "--provider", "prg-native-question",
      "--model", "driven",
      "--name", "parent session title",
      "parent startup message that must not be inherited",
      "@parent-startup-file.txt",
    ];
    const args = composeFreshSessionSpawnArgs(inheritedArgs, request.title);
    assert.equal(args.includes("parent session title"), false);
    assert.equal(args.includes("parent startup message that must not be inherited"), false);
    assert.equal(args.includes("@parent-startup-file.txt"), false);
    assert.deepEqual(args.slice(-2), ["--name", request.title]);

    // The same composed arguments used by a fresh manager admission are
    // supplied to the real Pi CLI; normal native setup otherwise remains
    // untouched.
    const nativeDescriptor = prepareNativeLaunch({
      nativeSetup: false,
      packageRoot: candidate.packageRoot,
      agentDir: profile.agentDir,
      workspace: profile.workspace,
      piExecutable: pi.file,
      args,
      env: { ...makeSyntheticEnvironment(root, candidate.nodePath), PRG_NATIVE_BACKEND_OBSERVER_FILE: observer.log },
    });
    assert.equal(nativeDescriptor.cwd, profile.workspace, "the native child runs in the explicitly selected workspace");
    assert.equal(nativeDescriptor.args.includes(request.prompt), false, "the prompt never reaches Pi's CLI parser");
    const providerJournal = join(providerState, "provider-journal.jsonl");
    // The provider journal is a durable file appended by the native child; this
    // dedicated signal's only live trigger is the directory `fs.watch`.
    const signal = new DurableChangeSignal();
    watchers.push(watch(providerState, () => signal.notify()));
    prepared.push({
      id: request.id,
      profile,
      observer,
      descriptor: nativeDescriptor,
      statuses: new StatusJournal(),
      providerState,
      journal: providerJournal,
      prompt: request.prompt,
      title: request.title,
      signal,
    });
  }

  for (const entry of prepared) {
    const registration = broker.register(entry.id, {
      onStatus: (status) => entry.statuses.push(status),
      onDisconnect: () => undefined,
    });
    registrations.push(registration);
    assert.ok(registration.bootstrap.payloadDir, "the real broker publishes its owned payload namespace");
    const staged = stageSessionHostStartupRequest(registration.bootstrap.payloadDir, { title: entry.title, prompt: entry.prompt });
    stagedPayloads.push(staged);
    const owner = await createNativeOwner(ptyModule, surfaceModule, (created) => owners.push(created), {
      id: entry.id,
      profile: entry.profile,
      observerFile: entry.observer.log,
      descriptor: entry.descriptor,
      registration,
      statuses: entry.statuses,
      bootstrapEnv: {
        [SESSION_HOST_STARTUP_REQUEST_ENV]: JSON.stringify(staged.descriptor),
        [SESSION_HOST_TITLE_COLUMNS_ENV]: "47",
        PRG_FIXTURE_AGENT_DIR: fixtureAgentDir,
        PRG_FIXTURE_STATE_DIR: entry.providerState,
      },
    });
    assert.equal(owner.descriptor.cwd, entry.profile.workspace);
  }

  for (const entry of prepared) {
    const readProviderRecords = (): Array<Record<string, unknown>> => existsSync(entry.journal)
      ? readFileSync(entry.journal, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
    await entry.signal.waitForRecheck(
      () => readProviderRecords().some((record) => record.event === "model_request"),
      EVENT_TIMEOUT_MS,
      `${entry.id} real Pi faux-provider receives its first native user turn`,
    );
    const firstTurn = readProviderRecords().find((record) => record.event === "model_request");
    assert.equal(firstTurn?.lastUserPreview, entry.prompt,
      `${entry.id} prompt reaches the actual Pi model context byte-for-byte, without @file or option parsing`);
    const expectedNativeTitle = entry.title.trim();
    await entry.statuses.signal.waitFor(
      () => entry.statuses.entries.some((status) => status.nativeSession?.name === expectedNativeTitle),
      EVENT_TIMEOUT_MS,
      `${entry.id} reporter observes Pi's native title after its surrounding-whitespace normalization`,
    );
    const storedTitle = entry.statuses.entries.find((status) => status.nativeSession?.name === expectedNativeTitle)?.nativeSession?.name;
    assert.equal(storedTitle, expectedNativeTitle, "Pi trims surrounding whitespace according to its native session-name semantics");
    assert.ok((storedTitle?.length ?? 0) > 47,
      "the full post-normalization native title remains stored even though it exceeds the advisory sidebar width");
    const sessionFile = observerRecords(entry.observer.log).find((record) => record.type === "session_start")?.sessionFile;
    assert.equal(typeof sessionFile, "string", "the native observer identifies Pi's actual conversation file");
    assert.equal(sessionFileHasStoredName(sessionFile as string, expectedNativeTitle), true,
      "the Pi 1.1.0 native session_info entry persists its whitespace-normalized full title");
  }

  for (const owner of owners) await assertGracefulSigterm(owner);
});

test("real registered SessionSpawn delivers one exact long handoff and one short prompt through native manager children", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const prerequisites = staticPrerequisites(t, true);
  if (!prerequisites) return;
  const ptyModule = require("@lydell/node-pty") as NativePtyModule;
  const root = makeSyntheticRoot();
  const owned: Array<{ handle: InstancePty; descriptor: InstanceSpawnDescriptor; exited: boolean; subscription?: Disposable }> = [];
  const signal = new ChangeSignal();
  const journalSignal = new DurableChangeSignal();
  let handoffFailureEvidence: SessionSpawnFailureEvidence | undefined;
  let manager: InstanceManager | undefined;
  let broker: StatusBroker | undefined;
  let watcher: ReturnType<typeof watch> | undefined;
  t.after(async () => {
    let cleanupError: unknown;
    try {
      if (manager) {
        const stopped = await manager.shutdown({ graceMs: CHILD_EXIT_TIMEOUT_MS, killMs: 5_000 });
        assert.deepEqual(stopped.remainingIds, [], "every owned native manager child must positively exit");
      }
    } catch (error) { cleanupError = error; }
    // Partial setup is owned too: use only handles recorded synchronously at
    // spawn, then require actual exit evidence before removing any fixture.
    for (const entry of owned) {
      if (!entry.exited) {
        try { entry.handle.kill("SIGKILL"); } catch { /* this exact owned handle only */ }
        try {
          await signal.waitFor(() => entry.exited, 5_000, "partial native proof child exit");
        } catch (error) { cleanupError ??= error; }
      }
      if (!entry.exited || processIsAlive(entry.handle.pid)) cleanupError ??= new Error("native proof child settlement unconfirmed; retain fixture");
    }
    watcher?.close();
    if (owned.every((entry) => entry.exited && !processIsAlive(entry.handle.pid))) {
      try { await manager?.dispose(); } catch (error) { cleanupError ??= error; }
      try { await broker?.dispose(); } catch (error) { cleanupError ??= error; }
    }
    for (const entry of owned) entry.subscription?.dispose();
    // Every owned process, subscription, broker, registration, and profile above
    // was cleaned up and its settlement asserted exactly as before. Only a
    // recorded handoff failure keeps this test-owned root so its evidence
    // survives the after hook.
    const disposition = finalizeEvidenceRoot({
      root,
      retainedRoot: handoffFailureEvidence?.retainedRoot,
      cleanupError,
    });
    cleanupError = disposition.cleanupError;
    if (disposition.retainedRoot !== undefined) {
      if (disposition.cleanupError !== undefined) {
        const message = disposition.cleanupError instanceof Error ? disposition.cleanupError.message : "native proof cleanup failed";
        throw new Error(`${message}; native proof evidence retained at ${disposition.retainedRoot}`);
      }
      t.diagnostic(`native proof evidence retained at ${disposition.retainedRoot}`);
    }
    if (disposition.cleanupError !== undefined) throw disposition.cleanupError;
  });
  initializeSyntheticDirectories(root);
  assertBrokerSocketPathBudget(root);
  const pi = resolvePiExecutable(prerequisites, root, t);
  if (!pi) return;
  const candidate = stageCandidate(root, prerequisites);
  const parentWorkspace = createWorkspace(root, "spawn-parent"); // ordinary control
  // #461: default synthetic <owned home>/.pi/agent layout (no
  // PI_CODING_AGENT_DIR). Children run in the shared agent root itself and in
  // its Git-initialized `.pi` parent, which holds no broker/candidate/output.
  const piParent = join(root, "home", ".pi");
  const agentDir = join(piParent, "agent");
  const longWorkspace = agentDir;
  const shortWorkspace = piParent;
  const providerState = join(root, "provider-state");
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  mkdirSync(providerState, { mode: 0o700 });
  writeFileSync(join(agentDir, "review-gate.json"), JSON.stringify({
    enabled: true, review: { activeReviewers: [] },
    execution: { deferredPiTools: false, workerResources: {}, routes: { execute: [], research: [] } },
    externalAgents: {},
  }), { mode: 0o600 });
  writeFileSync(join(agentDir, "AGENTS.md"), "synthetic shared instructions\n", { mode: 0o600 });
  execFileSync("git", ["init", "-q", "--template=", piParent], { stdio: "ignore", env: {
    PATH: makeSyntheticEnvironment(root).PATH, HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  } });
  const sharedDigest = (): string[] => ["review-gate.json", "AGENTS.md"]
    .map((name) => createHash("sha256").update(readFileSync(join(agentDir, name))).digest("hex"));
  const sharedBefore = sharedDigest();
  const beginning = "--session is literal DATA, not an option. BEGIN_SESSION_SPAWN_447\n";
  const middle = "\nMIDDLE_SESSION_SPAWN_447\n";
  const ending = "\nEND_SESSION_SPAWN_447: preserve every requirement and this trailing newline.\n";
  const longPrompt = beginning
    + Array.from({ length: 1000 }, (_, index) => `Acceptance ${index}: preserve complete context, exact input, independent ownership, and no automatic retry.\n`).join("")
    + middle
    + Array.from({ length: 900 }, (_, index) => `Invariant ${index}: 漢字 🧪 e\u0301; quoted \"requirements\" and 'boundaries'; --no-tools remains data.\n`).join("")
    + ending;
  const shortPrompt = "@literal-file-is-not-expanded\nKeep 'quotes', \"double quotes\", and the final newline.\n";
  assert.ok(longPrompt.length > 8192);
  assert.ok(Buffer.byteLength(JSON.stringify(longPrompt), "utf8") > 128 * 1024,
    "the real proof also exceeds a single Linux environment-string limit");
  const trigger = "SYNTHETIC_SESSION_SPAWN_447_PARENT";
  const requests = [
    { workspace: longWorkspace, title: "Rejected empty prompt", prompt: "" },
    // Occupied by the fixture's agent settings and instructions. Never contact a remote.
    { workspace: longWorkspace, title: "Refuse occupied clone", prompt: "must not run",
      createWorkspace: { clone: { url: "https://example.invalid/project.git", branch: "topic" } } },
    // A non-canonical spelling of the agent root is admitted canonically.
    { workspace: `${piParent}/./agent/`, title: "Long exact native handoff", prompt: longPrompt },
    { workspace: shortWorkspace, title: "Short exact native handoff", prompt: shortPrompt },
  ];
  writeFileSync(join(providerState, "turn-script.json"), JSON.stringify({ steps: [
    { whenLastUser: trigger, toolCalls: requests.map((input) => ({ toolName: "SessionSpawn", arguments: input })) },
    { text: "synthetic-parent-complete" },
  ] }), { mode: 0o600 });
  const observerLog = join(root, "observer", "spawn-proof.jsonl");
  const observerExtension = join(root, "observer", "spawn-proof.cjs");
  writeFileSync(observerExtension, String.raw`'use strict';
const fs = require('node:fs');
const append = (value) => fs.appendFileSync(process.env.PRG_SPAWN_PROOF_LOG, JSON.stringify(value) + '\n');
module.exports = (pi) => {
  pi.on('session_start', (_event, ctx) => {
    const tool = pi.getAllTools().find((entry) => entry.name === 'SessionSpawn');
    const promptSchema = tool && tool.parameters && tool.parameters.properties && tool.parameters.properties.prompt;
    append({ type: 'schema', pid: process.pid, registered: !!tool, promptSchema,
      sessionId: ctx.sessionManager.getSessionId() });
  });
  pi.on('message_end', (event) => {
    const message = event.message;
    if (message && message.role === 'toolResult' && message.toolName === 'SessionSpawn') {
      append({ type: 'result', pid: process.pid, isError: message.isError,
        outcome: message.details && message.details.outcome });
    }
  });
};
`, { mode: 0o600 });
  const providerJournal = join(providerState, "provider-journal.jsonl");
  const records = (path: string): Array<Record<string, unknown>> => existsSync(path)
    ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
  watcher = watch(providerState, () => journalSignal.notify());
  const env = {
    ...makeSyntheticEnvironment(root, candidate.nodePath),
    PRG_FIXTURE_AGENT_DIR: realpathSync(resolve(process.env.PI_REVIEW_GATE_INSTALLED_AGENT!)),
    PRG_FIXTURE_STATE_DIR: providerState,
    PRG_FIXTURE_JOURNAL_PROMPT_DIGEST: "1",
    PRG_SPAWN_PROOF_LOG: observerLog,
  };
  broker = await createStatusBroker({ socketRoot: join(root, "broker") });
  const hostRequests: SessionSpawnInput[] = [];
  const cloneFailures: string[] = [];
  manager = new InstanceManager({
    packageRoot: candidate.packageRoot, piExecutable: pi.file,
    statusRegistrar: broker, profileRegistry: new NativeAgentRegistry({ env }),
    nativeSetup: true, env, cols: PTY_COLS, rows: PTY_ROWS,
    getSidebarTitleColumns: () => 47,
    args: ["--offline", "--no-context-files", "--no-skills", "--no-themes", "--no-extensions",
      "--extension", join(repositoryRoot(), "tests", "fixtures", "session-host-native-provider.cjs"),
      "--extension", observerExtension, "--provider", "prg-native-question", "--model", "driven"],
    routedSpawnCreateWorkspace: true,
    routedSpawnCloneWorkspace: true,
    onRoutedSpawnRequest: async (_parentId, input, current) => {
      hostRequests.push(input);
      const id = await manager!.create({ workspace: input.workspace, createWorkspace: input.createWorkspace,
        initialRequest: { title: input.title, prompt: input.prompt } }, { cloneStillAuthorized: current });
      const row = manager!.list().find(candidate => candidate.id === id);
      if (!row?.cloneFailure) return "unknown";
      cloneFailures.push(row.cloneFailure);
      return { outcome: "failed", cloneFailure: row.cloneFailure };
    },
    onSpawnRequest: async (_parentId, input) => {
      hostRequests.push(input);
      const id = await manager!.create({ workspace: input.workspace, initialRequest: { title: input.title, prompt: input.prompt } });
      return manager!.list().some((row) => row.id === id && row.lifecycle === "alive") ? "started" : "failed";
    },
    ptyFactory: (descriptor) => {
      const handle = ptyModule.spawn(descriptor.file, descriptor.args, {
        name: "xterm-256color", cols: descriptor.cols, rows: descriptor.rows,
        cwd: descriptor.cwd, env: descriptor.env, encoding: "utf8",
      }) as unknown as InstancePty;
      const entry = { handle, descriptor, exited: false, subscription: undefined as Disposable | undefined };
      owned.push(entry); // ownership precedes every callback/await
      entry.subscription = handle.onExit(() => { entry.exited = true; signal.notify(); });
      return handle;
    },
  });
  await manager.create({ workspace: parentWorkspace, initialRequest: { title: "Synthetic spawn parent", prompt: trigger } });
  const expectedDigest = promptJsonDigest;
  // The provider journal is durable evidence appended by independent native
  // children, so its readiness barriers use a separate durable recheck signal
  // driven by this test's own watcher notification (fast path only). The
  // file-local `signal` above stays notification-only for in-process uses.
  const journalBarriers = sessionSpawnJournalBarriers({ longPrompt, shortPrompt, expectedDigest });
  const promptExpectations: HandoffPromptExpectation[] = [
    { label: "long-prompt", prompt: longPrompt },
    { label: "short-prompt", prompt: shortPrompt },
  ];
  for (const barrier of journalBarriers) {
    await awaitDurableJournalBarrier({
      signal: journalSignal,
      barrier,
      records: () => records(providerJournal),
      onFailure: (failed) => {
        // Retention and bounded facts survive either readiness barrier; a
        // matching diagnostic record still never becomes success.
        handoffFailureEvidence = collectSessionSpawnHandoffFailure({
          root,
          journalPath: providerJournal,
          expectations: promptExpectations,
          barrier: { label: failed.label, matches: (journalRecords) => failed.predicate(journalRecords) },
        });
        return handoffFailureEvidence;
      },
    });
  }
  assert.deepEqual(hostRequests, requests.slice(1), "schema rejection creates no child; each valid request reaches the production broker exactly once");
  assert.deepEqual(cloneFailures, ["destination"], "the registered clone reaches owner validation without launching");
  assert.equal(owned.length, 3, "one parent plus exactly one long-prompt and one short-prompt child, with no automatic retry/grandchild");
  assert.deepEqual(owned.map((entry) => entry.descriptor.cwd).sort(), [parentWorkspace, agentDir, piParent].sort(),
    "the ordinary parent, canonical agent root, and its `.pi` parent are the actual native cwds");
  assert.equal(new Set(owned.map((entry) => entry.handle.pid)).size, 3, "each native child has its own process");
  for (const entry of owned) {
    assert.equal(entry.descriptor.env.PI_CODING_AGENT_DIR, agentDir, "every child shares the one default native agent root");
    assert.equal(entry.descriptor.env.PI_REVIEW_GATE_CONFIG, undefined, "native setup leaves ordinary config discovery intact");
  }
  assert.deepEqual(sharedDigest(), sharedBefore, "shared native config and instructions stay byte-identical");
  const schemaRows = records(observerLog).filter((record) => record.type === "schema");
  assert.equal(schemaRows.length, 3);
  assert.equal(new Set(schemaRows.map((record) => record.sessionId)).size, 3, "all three native conversations are independent");
  for (const record of schemaRows) {
    assert.equal(record.registered, true);
    const schema = record.promptSchema as Record<string, unknown>;
    assert.equal(schema.type, "string");
    assert.equal(schema.minLength, 1);
    assert.equal(Object.hasOwn(schema, "maxLength"), false, "actual installed-Pi candidate registration advertises no fixed ceiling");
  }
  const results = records(observerLog).filter((record) => record.type === "result");
  assert.equal(results.length, 4);
  assert.equal(results.filter((record) => record.outcome === "failed").length, 1, "the clone refusal returns through the reporter");
  assert.equal(results.filter((record) => record.isError === true && record.outcome === undefined).length, 1,
    "the empty prompt is rejected by the actual native schema");
  assert.equal(results.filter((record) => record.outcome === "started").length, 2, "valid requests confirm launch only");
  for (const [workspace, prompt] of [[longWorkspace, longPrompt], [shortWorkspace, shortPrompt]] as const) {
    const child = owned.find((entry) => entry.descriptor.cwd === workspace)!;
    assert.ok(child);
    assert.equal(child.descriptor.args.includes(prompt), false);
    assert.ok(Buffer.byteLength(JSON.stringify(child.descriptor.env)) < 32_767,
      "startup environment is small even for the long native handoff");
    const turns = records(providerJournal).filter((record) => record.event === "model_request" && record.pid === Number(child.handle.pid));
    assert.equal(turns.length, 1, "exactly one initial user turn reaches this independent child");
    assert.equal(turns[0]!.lastUserLength, prompt.length);
    assert.equal(turns[0]!.lastUserSha256, expectedDigest(prompt));
    assert.equal(turns[0]!.userMessageCount, 1, "no parent history or startup context is inherited");
  }
});

// Issue #653 native consumer evidence: a disk-only settings Save becomes the
// ACTUAL candidate behavior of later managed children (a plain local New and a
// registered SessionSpawn), while the live parent keeps the snapshot it started
// with. Effects are observed where the model would see them: the opt-in fixture
// provider journals which exact shipped operating-mode segment and which probe
// tool declarations reached each real provider request (closed names only).
test("a disk-only saved default reaches later New and registered SessionSpawn native Pi children while the live parent keeps its startup snapshot", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const prerequisites = staticPrerequisites(t, true);
  if (!prerequisites) return;
  const ptyModule = require("@lydell/node-pty") as NativePtyModule;
  const root = makeSyntheticRoot();
  type OwnedChild = {
    handle: InstancePty;
    descriptor: InstanceSpawnDescriptor;
    exit?: { exitCode: number; signal?: number };
    subscription?: Disposable;
  };
  const owned: OwnedChild[] = [];
  const signal = new DurableChangeSignal();
  let manager: InstanceManager | undefined;
  let broker: StatusBroker | undefined;
  let watcher: ReturnType<typeof watch> | undefined;
  let completed = false;
  t.after(async () => {
    let cleanupError: unknown;
    try {
      if (manager) {
        const stopped = await manager.shutdown({ graceMs: CHILD_EXIT_TIMEOUT_MS, killMs: 5_000 });
        if (stopped.remainingIds.length > 0) cleanupError = new Error("an owned native manager child did not positively exit");
      }
    } catch (error) { cleanupError = error; }
    for (const entry of owned) {
      if (!entry.exit) {
        try { entry.handle.kill("SIGKILL"); } catch { /* this exact owned handle only */ }
        try {
          await signal.waitFor(() => entry.exit !== undefined, 5_000, "owned #653 native child exit");
        } catch (error) { cleanupError ??= error; }
      }
      if (!entry.exit || processIsAlive(entry.handle.pid)) cleanupError ??= new Error("owned native child settlement unconfirmed; retain fixture");
    }
    watcher?.close();
    const settled = owned.every((entry) => entry.exit !== undefined && !processIsAlive(entry.handle.pid));
    if (settled) {
      try { await manager?.dispose(); } catch (error) { cleanupError ??= error; }
      try { await broker?.dispose(); } catch (error) { cleanupError ??= error; }
    }
    for (const entry of owned) entry.subscription?.dispose();
    if (settled && cleanupError === undefined && completed) {
      if (!removeOwnedTree(root)) cleanupError = new Error("the synthetic root could not be fully removed by bounded cleanup");
    } else if (settled && cleanupError === undefined) {
      // A failed or skipped body keeps its owned evidence (journals, configs,
      // native session files) once every owned process has positively exited.
      t.diagnostic(`native #653 evidence retained at ${root}`);
    } else if (cleanupError !== undefined) {
      const message = cleanupError instanceof Error ? cleanupError.message : "native #653 cleanup failed";
      throw new Error(`${message}; synthetic root retained at ${root}`);
    }
    if (cleanupError !== undefined) throw cleanupError;
  });
  initializeSyntheticDirectories(root);
  assertBrokerSocketPathBudget(root);
  const pi = resolvePiExecutable(prerequisites, root, t);
  if (!pi) return;
  const candidate = stageCandidate(root, prerequisites);

  // Default synthetic <owned home>/.pi/agent layout with the ordinary implicit
  // canonical config (no PI_REVIEW_GATE_CONFIG / PI_CODING_AGENT_DIR override).
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  const canonical = join(agentDir, "review-gate.json");
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  // Start at Pi's normal prompt so the first input reaches the actual provider.
  writeFileSync(join(agentDir, "settings.json"), '{"radiusIntroShown":true}\n', { flag: "wx", mode: 0o600 });
  const document = (operatingMode: string, youShouldKnowEnabled: boolean): string => `${JSON.stringify({
    enabled: true,
    operatingMode,
    youShouldKnow: { enabled: youShouldKnowEnabled, completionGuidance: false },
    review: { activeReviewers: [] },
    execution: { deferredPiTools: false, workerResources: {}, routes: { execute: [], research: [] } },
    externalAgents: {},
  }, null, 2)}\n`;
  // Distinct observable tuples (mode segment, YouShouldKnow declaration):
  // B = (orchestrate, on) parent startup; A = (execute, on) other writer;
  // canceled draft C = (orchestrate, off); saved D = (plan-research, ...).
  const diskB = document("orchestrate", true);
  const diskA = document("execute", true);
  writeFileSync(canonical, diskB, { mode: 0o600 });

  const providerState = join(root, "provider-state");
  mkdirSync(providerState, { mode: 0o700 });
  const parentFirst = "SYNTHETIC_653_PARENT_FIRST_TURN";
  const parentSpawn = "SYNTHETIC_653_PARENT_SPAWN_TURN";
  const spawnWorkspace = createWorkspace(root, "spawn-after-save");
  const spawnTitle = "Spawned after disk-only save";
  const spawnPrompt = "SYNTHETIC_653_SPAWNED_CHILD_TURN";
  // Request ordinals are per process. Children each make exactly one request
  // whose last user text is never a parent trigger, so they get the stop
  // marker; only the parent advances through its scripted turns. SessionSpawn
  // is a deferred tool for the primary, so — like a real model — the parent
  // activates it through the candidate's tool_search before calling it.
  writeFileSync(join(providerState, "turn-script.json"), JSON.stringify({ steps: [
    { whenLastUser: parentFirst, text: "synthetic-653-parent-first-turn-complete" },
    { whenLastUser: parentSpawn, toolCalls: [{ toolName: "tool_search", arguments: { query: "SessionSpawn" } }] },
    { whenLastUser: parentSpawn, toolCalls: [{ toolName: "SessionSpawn", arguments: { workspace: spawnWorkspace, title: spawnTitle, prompt: spawnPrompt } }] },
    { text: "synthetic-653-parent-spawn-turn-complete" },
  ] }), { mode: 0o600 });
  const providerJournal = join(providerState, "provider-journal.jsonl");
  const journal = (): Array<Record<string, unknown>> => existsSync(providerJournal)
    ? readFileSync(providerJournal, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
  const requestsOf = (pid: number): Array<Record<string, unknown>> =>
    journal().filter((record) => record.event === "model_request" && record.pid === pid);
  watcher = watch(providerState, () => signal.notify());

  // SessionSpawn stays a deferred (tool_search) tool here, so it is not a
  // declaration probe; its registration is proven by the parent's real call.
  const probes = ["YouShouldKnow", "GitRead", "write", "edit"];
  const env = {
    ...makeSyntheticEnvironment(root, candidate.nodePath),
    PRG_FIXTURE_AGENT_DIR: realpathSync(resolve(process.env.PI_REVIEW_GATE_INSTALLED_AGENT!)),
    PRG_FIXTURE_STATE_DIR: providerState,
    PRG_FIXTURE_JOURNAL_PROMPT_DIGEST: "1",
    // The exact segments the staged candidate itself loads.
    PRG_FIXTURE_JOURNAL_MODE_SEGMENT_DIR: join(candidate.packageRoot, "scripts"),
    PRG_FIXTURE_JOURNAL_TOOL_PROBES: probes.join(","),
    PRG_653_RESULT_LOG: join(root, "observer", "spawn-results.jsonl"),
  };
  // Test-owned observer: the parent's actual SessionSpawn tool result (closed
  // outcome/error fields only, never content).
  const resultLog = join(root, "observer", "spawn-results.jsonl");
  const resultExtension = join(root, "observer", "spawn-results.cjs");
  writeFileSync(resultExtension, String.raw`'use strict';
const fs = require('node:fs');
module.exports = (pi) => {
  pi.on('message_end', (event) => {
    const message = event && event.message;
    if (message && message.role === 'toolResult' && message.toolName === 'SessionSpawn') {
      fs.appendFileSync(process.env.PRG_653_RESULT_LOG, JSON.stringify({ pid: process.pid, isError: message.isError,
        outcome: message.details && message.details.outcome }) + '\n');
    }
  });
};
`, { mode: 0o600 });
  const spawnResults = (): Array<Record<string, unknown>> => observerRecords(resultLog);
  const managerArgs = ["--offline", "--no-context-files", "--no-skills", "--no-themes", "--no-extensions",
    "--extension", join(repositoryRoot(), "tests", "fixtures", "session-host-native-provider.cjs"),
    "--extension", resultExtension,
    "--provider", "prg-native-question", "--model", "driven"];
  broker = await createStatusBroker({ socketRoot: join(root, "broker") });
  const hostService = createLocalOwningHostService({
    createManager: (options) => new InstanceManager(options),
    teardownRequested: () => false,
  });
  const spawnCalls: Array<{ parentId: string; request: SessionSpawnInput; outcome?: SessionSpawnOutcome }> = [];
  manager = hostService.openManager({
    packageRoot: candidate.packageRoot, piExecutable: pi.file,
    statusRegistrar: mainTest.statusRegistrar(broker), profileRegistry: new NativeAgentRegistry({ env }),
    nativeSetup: true, env, cols: PTY_COLS, rows: PTY_ROWS, args: managerArgs,
    // Main supplies its sidebar title width; it is what publishes the
    // reporter's SessionSpawn capability to each top-level child.
    getSidebarTitleColumns: () => 47,
    onChange: () => signal.notify(),
    // Exactly Main's local wiring: the owning-host service admits the
    // authenticated child request with the manager-supplied parent id.
    onSpawnRequest: async (parentId, request) => {
      const call: (typeof spawnCalls)[number] = { parentId, request };
      spawnCalls.push(call);
      call.outcome = await hostService.spawnRequestedChild(parentId, request);
      return call.outcome;
    },
    ptyFactory: (descriptor) => {
      const handle = ptyModule.spawn(descriptor.file, descriptor.args, {
        name: "xterm-256color", cols: descriptor.cols, rows: descriptor.rows,
        cwd: descriptor.cwd, env: descriptor.env, encoding: "utf8",
      }) as unknown as InstancePty;
      const entry: OwnedChild = { handle, descriptor };
      owned.push(entry); // ownership precedes every callback/await
      entry.subscription = handle.onExit((event) => { entry.exit = event; signal.notify(); });
      return handle;
    },
  }) as InstanceManager;

  const row = (id: string) => manager!.list().find((view) => view.id === id);
  const ownedAt = (workspace: string): OwnedChild[] => owned.filter((entry) => entry.descriptor.cwd === realpathSync(workspace));
  const frameText = (id: string): string => (manager!.surface(id)?.frame().lines ?? []).map(stripGeneratedSgr).join("\n");
  const waitIdle = (id: string, what: string, extra: () => boolean = () => true): Promise<void> => signal.waitForRecheck(() => {
    const view = row(id);
    return view?.lifecycle === "alive" && view.busy === false && view.nativeSession !== null && extra();
  }, EVENT_TIMEOUT_MS, what);
  const submit = async (id: string, pid: number, prompt: string, what: string): Promise<Record<string, unknown>> => {
    const before = requestsOf(pid).length;
    manager!.write(id, prompt);
    await signal.waitForRecheck(() => frameText(id).includes(prompt), EVENT_TIMEOUT_MS, `${what}: typed draft is in the native editor`);
    manager!.write(id, "\r");
    await signal.waitForRecheck(() => requestsOf(pid).length > before, EVENT_TIMEOUT_MS, `${what}: the real provider receives the turn`);
    return requestsOf(pid)[before]!;
  };
  // A plain sidebar-style New: no initial request, then the operator types.
  const startNew = async (name: string, prompt: string): Promise<{ id: string; child: OwnedChild; request: Record<string, unknown> }> => {
    const workspace = createWorkspace(root, name);
    const outcome = await hostService.startSession({ workspace });
    assert.equal(outcome.status, "started", `${name}: the local New create starts a real native child`);
    const id = (outcome as { id: string }).id;
    const [child, ...extra] = ownedAt(workspace);
    assert.ok(child && extra.length === 0, `${name}: exactly one owned native child runs in its workspace`);
    await waitIdle(id, `${name}: native session ready`);
    return { id, child, request: await submit(id, child.handle.pid, prompt, name) };
  };
  const assertEffect = (request: Record<string, unknown>, mode: string, tools: Record<string, boolean>, what: string): void => {
    assert.deepEqual(request.modeSegments, [mode], `${what}: exactly the shipped ${mode} segment reached the provider request`);
    const observed = request.toolProbes as Record<string, boolean>;
    for (const [name, present] of Object.entries(tools)) {
      assert.equal(observed?.[name], present, `${what}: ${name} ${present ? "is" : "is not"} declared to the provider`);
    }
  };
  const assertManagedChild = (child: OwnedChild): void => {
    assert.equal(child.descriptor.env.PI_CODING_AGENT_DIR, agentDir, "native setup supplies the one default agent root");
    assert.equal(child.descriptor.env.PI_REVIEW_GATE_CONFIG, undefined, "no config override is invented: ordinary implicit discovery");
    assert.equal(child.descriptor.env.PI_REVIEW_GATE_RUNTIME_ROLE, undefined, "no role authorization reaches a managed child");
    assert.equal(child.descriptor.env.PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG, undefined);
    for (const arg of managerArgs) assert.ok(child.descriptor.args.includes(arg), "explicit managed launch args are preserved");
  };

  // 1. The parent starts while disk holds B and its real turn carries B.
  const parent = await startNew("parent", parentFirst);
  assertManagedChild(parent.child);
  assertEffect(parent.request, "orchestrate", { YouShouldKnow: true, GitRead: false, write: true, edit: true }, "parent startup turn (B)");
  await waitIdle(parent.id, "parent first turn settles", () => frameText(parent.id).includes("synthetic-653-parent-first-turn-complete"));
  const parentSession = row(parent.id)!.nativeSession!;

  // 2. Another writer replaces the disk with A.
  writeFileSync(`${canonical}.other-writer`, diskA, { mode: 0o600 });
  renameSync(`${canonical}.other-writer`, canonical);

  // 3. The landed disk-only core opens over a FRESH load of A, stages C, Cancels.
  type Step = string | undefined;
  const scripted = (steps: Step[]): { ui: UiContext; shown: string[][]; remaining(): number } => {
    const shown: string[][] = [];
    let index = 0;
    const ui: UiContext = {
      select: async (_title, options) => {
        shown.push(options);
        assert.ok(index < steps.length, `unexpected extra settings selection: ${options.join(" | ")}`);
        const step = steps[index++];
        if (step === undefined) return undefined;
        const match = options.find((option) => option === step) ?? options.find((option) => option.startsWith(step));
        assert.ok(match !== undefined, `missing settings selection ${step}: ${options.join(" | ")}`);
        return match;
      },
      confirm: async () => false,
      notify: (message, kind) => { assert.notEqual(kind, "error", message); },
    };
    return { ui, shown, remaining: () => steps.length - index };
  };
  const freshDisk = () => {
    const loaded = loadConfig({ HOME: home }, { homeDir: home, platform: process.platform });
    assert.equal(loaded.path, canonical, "the menu loader resolves the ordinary implicit canonical config");
    return loaded.config;
  };
  const modeRow = (options: string[]): string => options.find((option) => option.startsWith("Operating mode")) ?? "";
  const cancelRun = scripted(["Operating mode", "Prefer orchestration", "Tools", "YouShouldKnow notices", undefined, "Cancel"]);
  assert.deepEqual(
    await runPersistedReviewSettings({ config: freshDisk(), configPath: canonical, ui: cancelRun.ui, scoped: [] }),
    { kind: "discarded" },
  );
  assert.equal(cancelRun.remaining(), 0);
  assert.match(modeRow(cancelRun.shown[0]!), /Prefer execution/, "the disk-only menu opens on disk A, not the parent's live B");
  assert.match(modeRow(cancelRun.shown[2]!), /Prefer orchestration/, "draft C was staged in the menu");
  assert.equal(readFileSync(canonical, "utf8"), diskA, "Cancel writes nothing: disk keeps A byte-for-byte");
  const afterCancel = await startNew("after-cancel", "SYNTHETIC_653_AFTER_CANCEL_TURN");
  assertManagedChild(afterCancel.child);
  assertEffect(afterCancel.request, "execute", { YouShouldKnow: true, GitRead: false, write: true, edit: true }, "New child after Cancel consumes A, never C");

  // 4. Save D through the same core over a fresh load.
  const inodeBefore = statSync(canonical).ino;
  const saveRun = scripted(["Operating mode", "Plan/research", "Save changes"]);
  const saved = await runPersistedReviewSettings({ config: freshDisk(), configPath: canonical, ui: saveRun.ui, scoped: [] });
  assert.equal(saved.kind, "saved");
  assert.equal(saveRun.remaining(), 0);
  assert.notEqual(statSync(canonical).ino, inodeBefore, "Save replaced the canonical file atomically");
  const written = JSON.parse(readFileSync(canonical, "utf8")) as { operatingMode?: string; youShouldKnow?: unknown };
  assert.equal(written.operatingMode, "plan-research");
  assert.deepEqual(written.youShouldKnow, { enabled: true, completionGuidance: false }, "the canceled C notice change never reached disk");
  const diskD = readFileSync(canonical, "utf8");

  // 5. A later plain New child consumes D in actual candidate behavior.
  const newD = await startNew("new-after-save", "SYNTHETIC_653_NEW_AFTER_SAVE_TURN");
  assertManagedChild(newD.child);
  assertEffect(newD.request, "plan-research", { GitRead: true, write: false, edit: false }, "New child after Save consumes D");

  // 6. The live parent runs another turn: still B, same process and conversation,
  //    and its registered SessionSpawn starts a child that consumes D.
  const parentSpawnRequest = await submit(parent.id, parent.child.handle.pid, parentSpawn, "parent turn after Save");
  assertEffect(parentSpawnRequest, "orchestrate", { YouShouldKnow: true, GitRead: false, write: true, edit: true }, "parent turn after Save keeps B");
  await signal.waitForRecheck(() => requestsOf(parent.child.handle.pid).length >= 4, EVENT_TIMEOUT_MS,
    "parent activates SessionSpawn, receives its result, and continues its turn");
  for (const ordinal of [2, 3]) {
    assertEffect(requestsOf(parent.child.handle.pid)[ordinal]!, "orchestrate", { YouShouldKnow: true, GitRead: false, write: true, edit: true },
      `parent follow-up request ${ordinal} keeps B`);
  }
  assert.equal(requestsOf(parent.child.handle.pid).length, 4, "the parent made exactly its four scripted requests");
  assert.deepEqual(spawnResults(), [{ pid: parent.child.handle.pid, isError: false, outcome: "started" }],
    "the parent's actual registered SessionSpawn tool confirmed exactly one launch");
  assert.equal(spawnCalls.length, 1, "exactly one authenticated SessionSpawn request reached the owning host");
  assert.equal(spawnCalls[0]!.parentId, parent.id, "the manager attributes the request to the live parent row");
  assert.deepEqual(
    { workspace: spawnCalls[0]!.request.workspace, title: spawnCalls[0]!.request.title, prompt: spawnCalls[0]!.request.prompt },
    { workspace: spawnWorkspace, title: spawnTitle, prompt: spawnPrompt },
  );
  assert.equal(spawnCalls[0]!.outcome, "started");
  const [spawned, ...extraSpawned] = ownedAt(spawnWorkspace);
  assert.ok(spawned && extraSpawned.length === 0, "exactly one SessionSpawn child runs in its workspace");
  assertManagedChild(spawned);
  assert.deepEqual(spawned.descriptor.args.slice(-2), ["--name", spawnTitle], "the fresh SessionSpawn argv composition is preserved");
  await signal.waitForRecheck(() => requestsOf(spawned.handle.pid).length > 0, EVENT_TIMEOUT_MS, "SessionSpawn child's initial turn reaches the provider");
  const [spawnedRequest, ...extraSpawnedRequests] = requestsOf(spawned.handle.pid);
  assert.equal(extraSpawnedRequests.length, 0);
  assert.equal(spawnedRequest!.userMessageCount, 1, "the spawned child inherits no parent history");
  assertEffect(spawnedRequest!, "plan-research", { GitRead: true, write: false, edit: false }, "registered SessionSpawn child consumes D");

  assert.equal(ownedAt(join(root, "workspaces", "parent")).length, 1, "the parent was never restarted or relaunched");
  assert.equal(parent.child.exit, undefined);
  assert.equal(processIsAlive(parent.child.handle.pid), true, "the parent is the same live process");
  for (const request of requestsOf(parent.child.handle.pid)) assert.deepEqual(request.modeSegments, ["orchestrate"]);
  assert.equal(row(parent.id)?.lifecycle, "alive");
  assert.equal(row(parent.id)?.nativeSession?.sessionId, parentSession.sessionId, "the parent keeps the same native conversation");
  for (const request of journal().filter((record) => record.event === "model_request")) {
    assert.notDeepEqual(request.modeSegments, [], "every request carried exactly one observed mode segment");
    assert.equal(Object.hasOwn(request, "lastUserPreview"), false, "the journal never records prompt text");
  }
  assert.equal(readFileSync(canonical, "utf8"), diskD, "child launches never rewrite the saved defaults");

  // 7. A legitimate other editor writes E; reopening the core shows E.
  writeFileSync(canonical, document("execute", false));
  const reopen = scripted(["Tools", undefined, "Cancel"]);
  await runPersistedReviewSettings({ config: freshDisk(), configPath: canonical, ui: reopen.ui, scoped: [] });
  assert.match(modeRow(reopen.shown[0]!), /Prefer execution/, "the reopened menu shows the other editor's E");
  assert.ok(reopen.shown[1]!.some((option) => option.startsWith("YouShouldKnow notices") && /Off/.test(option)), reopen.shown[1]!.join(" | "));

  // 8. Positive teardown: every owned real Pi child exits normally.
  const stopped = await manager.shutdown({ graceMs: CHILD_EXIT_TIMEOUT_MS, killMs: 5_000 });
  assert.deepEqual(stopped.remainingIds, [], "every owned native manager child positively exits");
  assert.equal(owned.length, 4, "parent, after-Cancel New, after-Save New, and one SessionSpawn child");
  for (const entry of owned) {
    await signal.waitFor(() => entry.exit !== undefined, 5_000, "owned native child exit event");
    assert.deepEqual({ exitCode: entry.exit!.exitCode, signal: entry.exit!.signal ?? 0 }, { exitCode: 0, signal: 0 },
      "native Pi exits normally on the manager's graceful shutdown");
    assert.equal(processIsAlive(entry.handle.pid), false);
  }
  completed = true;
});

test("bounded handoff failure diagnostics retain the owned evidence root without weakening the exact fidelity predicate", { timeout: 30_000 }, async (t) => {
  // Deterministic control for the failure path of the registered native
  // SessionSpawn handoff case: no native runtime, PTY, provider, or broker is
  // involved. It exercises the same helpers that case uses at its original
  // deadline, so retention and bounded facts stay covered even when the real
  // handoff passes.
  const createdRoots: string[] = [];
  const makeEvidenceRoot = (): string => {
    const root = mkdtempSync(join(tmpdir(), "prg-handoff-evidence-"));
    createdRoots.push(root);
    return root;
  };
  t.after(() => {
    for (const root of createdRoots) {
      try { removeOwnedTree(root); } catch { /* only test-owned temporary roots are addressed */ }
    }
  });

  const longPrompt = `LONG_HANDOFF_PROMPT_${"z".repeat(96)}\n`;
  const shortPrompt = "@literal-file-is-not-expanded\nKeep the final newline.\n";
  const expectations: HandoffPromptExpectation[] = [
    { label: "long-prompt", prompt: longPrompt },
    { label: "short-prompt", prompt: shortPrompt },
  ];
  const expectedLongDigest = createHash("sha256").update(JSON.stringify(longPrompt), "utf8").digest("hex");
  assert.equal(promptJsonDigest(longPrompt), expectedLongDigest,
    "failure diagnostics use the exact JSON-string SHA-256 predicate of the fidelity wait");
  const shortDigest = promptJsonDigest(shortPrompt);
  const driftedLongDigest = promptJsonDigest(`${longPrompt}drifted`);

  // 1. Readable journal: bounded model_request metadata and exact match booleans.
  const readableRoot = makeEvidenceRoot();
  const journalPath = join(readableRoot, "provider-journal.jsonl");
  writeFileSync(journalPath, [
    JSON.stringify({ event: "provider_registered" }),
    JSON.stringify({ event: "model_request", pid: 4242, requestIndex: 0, lastUserLength: shortPrompt.length, lastUserSha256: shortDigest }),
    JSON.stringify({ event: "model_request", pid: 4343, requestIndex: 1, lastUserLength: longPrompt.length + 7, lastUserSha256: driftedLongDigest }),
    "{torn",
    "",
  ].join("\n"), { mode: 0o600 });
  const readable = collectSessionSpawnHandoffFailure({ root: readableRoot, journalPath, expectations });
  assert.equal(readable.retainedRoot, readableRoot, "the exact owned root is the reported evidence location");
  assert.ok(readable.diagnostics.includes(`retained synthetic root ${readableRoot}`), "the retained root location is reported");
  assert.ok(
    readable.diagnostics.includes("4 line(s), 3 record(s), 1 unparsable record(s), 2 model_request record(s)"),
    `the bounded record count reports real journal contents: ${readable.diagnostics}`,
  );
  assert.ok(readable.diagnostics.includes("model_request pid=4242 requestIndex=0"), "bounded pid/requestIndex metadata is retained");
  assert.ok(readable.diagnostics.includes(`lastUserLength=${shortPrompt.length}`), "bounded user length is retained");
  assert.ok(readable.diagnostics.includes(`lastUserSha256=${shortDigest.slice(0, DIAGNOSTIC_DIGEST_PREFIX_LENGTH)}`),
    "only a bounded digest prefix is retained");
  assert.ok(readable.diagnostics.includes(`long-prompt sha256=${expectedLongDigest.slice(0, DIAGNOSTIC_DIGEST_PREFIX_LENGTH)}`),
    "the expected exact long-prompt digest is reported");
  assert.ok(readable.diagnostics.includes("exact expected digest matches: long-prompt=false, short-prompt=true"),
    "expectation matches are reported as exact booleans, not as success");
  assert.equal(readable.diagnostics.includes(longPrompt), false, "the whole long prompt is never logged");
  assert.equal(readable.diagnostics.includes("LONG_HANDOFF_PROMPT_"), false, "no long-prompt body is logged");
  assert.equal(readable.diagnostics.includes(shortPrompt), false, "no prompt body is logged");
  assert.equal(readable.diagnostics.includes(driftedLongDigest), false, "only bounded digest prefixes are logged");

  // 2. Bounded row count: surplus model_request rows are summarized, not dumped.
  const crowdedRoot = makeEvidenceRoot();
  const crowdedJournal = join(crowdedRoot, "provider-journal.jsonl");
  writeFileSync(crowdedJournal, `${Array.from({ length: 20 }, (_, index) => JSON.stringify({
    event: "model_request", pid: 5000 + index, requestIndex: index, lastUserLength: 10, lastUserSha256: shortDigest,
  })).join("\n")}\n`, { mode: 0o600 });
  const crowded = collectSessionSpawnHandoffFailure({ root: crowdedRoot, journalPath: crowdedJournal, expectations });
  assert.ok(crowded.diagnostics.includes("20 model_request record(s)"), "the full record count stays visible");
  assert.ok(crowded.diagnostics.includes(`${20 - MAX_DIAGNOSTIC_REQUEST_ROWS} further model_request record(s) omitted from bounded diagnostics`),
    "diagnostics stay bounded above their row ceiling");

  // 3. Unreadable journal: unknown evidence, never a zero-record claim.
  const unreadableRoot = makeEvidenceRoot();
  const unreadable = collectSessionSpawnHandoffFailure({
    root: unreadableRoot,
    journalPath: join(unreadableRoot, "absent", "provider-journal.jsonl"),
    expectations,
  });
  assert.ok(unreadable.diagnostics.includes("provider journal unreadable (ENOENT)"),
    `the read failure is reported as an error: ${unreadable.diagnostics}`);
  assert.ok(unreadable.diagnostics.includes("unknown, not zero"), "a read error is never reported as no records");
  assert.ok(unreadable.diagnostics.includes("exact expected digest matches: unknown (provider journal unreadable)"),
    "unreadable evidence yields no digest verdict");
  assert.equal(unreadable.diagnostics.includes("0 record(s)"), false, "no fabricated empty-journal count is emitted");

  // 4. A diagnostics defect still reports retention and never replaces the failure.
  const fallback = collectSessionSpawnHandoffFailure({
    root: readableRoot,
    journalPath,
    expectations: [{ label: "broken", prompt: undefined as unknown as string }],
  });
  assert.equal(fallback.retainedRoot, readableRoot, "retention survives a diagnostics defect");
  assert.ok(fallback.diagnostics.includes(`retained synthetic root ${readableRoot}`));
  assert.ok(fallback.diagnostics.includes("bounded failure diagnostics unavailable"));

  // 5. Retention: the recorded failure keeps exactly the owned root on disk.
  const retainedRoot = makeEvidenceRoot();
  writeFileSync(join(retainedRoot, "provider-journal.jsonl"), JSON.stringify({ event: "model_request" }), { mode: 0o600 });
  const retained = finalizeEvidenceRoot({ root: retainedRoot, retainedRoot });
  assert.equal(retained.cleanupError, undefined, "intentional retention is not a cleanup failure");
  assert.equal(retained.retainedRoot, retainedRoot);
  assert.equal(existsSync(join(retainedRoot, "provider-journal.jsonl")), true, "retained evidence is still readable");

  // 6. Without a recorded failure the existing bounded cleanup still removes it.
  const discardedRoot = makeEvidenceRoot();
  writeFileSync(join(discardedRoot, "marker.txt"), "marker", { mode: 0o600 });
  const discarded = finalizeEvidenceRoot({ root: discardedRoot });
  assert.equal(discarded.cleanupError, undefined, "ordinary cleanup still succeeds");
  assert.equal(discarded.retainedRoot, undefined, "ordinary cleanup retains nothing");
  assert.equal(existsSync(discardedRoot), false, "the unchanged bounded cleanup removed the owned root");

  // 7. An existing cleanup failure still fails the after hook and keeps evidence.
  const failedCleanupRoot = makeEvidenceRoot();
  const settlementError = new Error("native proof child settlement unconfirmed; retain fixture");
  const preserved = finalizeEvidenceRoot({
    root: failedCleanupRoot,
    retainedRoot: failedCleanupRoot,
    cleanupError: settlementError,
    remove: () => { throw new Error("removal must not be attempted after a cleanup failure"); },
  });
  assert.equal(preserved.cleanupError, settlementError, "the original cleanup failure is preserved verbatim");
  assert.equal(existsSync(failedCleanupRoot), true);

  // 8. A mismatched evidence root fails closed without removing either path.
  const mismatchedRoot = makeEvidenceRoot();
  const mismatched = finalizeEvidenceRoot({
    root: mismatchedRoot,
    retainedRoot: join(mismatchedRoot, "other-root"),
    remove: () => { throw new Error("removal must not be attempted for an unmatched evidence root"); },
  });
  assert.ok(mismatched.cleanupError instanceof Error, "an unmatched evidence root fails closed");
  assert.equal(mismatched.cleanupError.message, "the recorded native proof evidence root is not the test-owned synthetic root");
  assert.equal(existsSync(mismatchedRoot), true);

  // 9. Incomplete removal keeps the existing unexpected-entry failure.
  const unexpectedRoot = makeEvidenceRoot();
  const unexpected = finalizeEvidenceRoot({ root: unexpectedRoot, remove: () => false });
  assert.ok(unexpected.cleanupError instanceof Error, "incomplete removal still fails closed");
  assert.equal(unexpected.cleanupError.message, "native proof cleanup preserved an unexpected entry");
  assert.equal(existsSync(unexpectedRoot), true);
});

test("durable prompt-journal readiness observes un-notified exact records while notification-only readiness and wrong evidence still fail at their bounds", { timeout: 30_000 }, async (t) => {
  // Deterministic control for the actual prompt-journal readiness wiring of the
  // registered handoff case. Only scheduling and time are virtual (node:test
  // mock timers for setTimeout/setInterval/Date); every journal fact is a real
  // file written synchronously by this test, and the awaited barrier is the
  // same awaitDurableJournalBarrier the native case uses. Nothing here sleeps,
  // polls, or retries, and no bound is widened: the native case's original
  // 90s/25s bounds are asserted unchanged below.
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  const CONTROL_BOUND_MS = 500;
  const CONTROL_FAILURE_BOUND_MS = 200;
  const RECHECK_TICK_MS = 25; // the shared durable ChangeSignal recheck cadence
  const createdRoots: string[] = [];
  const root = mkdtempSync(join(tmpdir(), "prg-handoff-wiring-"));
  createdRoots.push(root);
  t.after(() => {
    for (const created of createdRoots) {
      try { removeOwnedTree(created); } catch { /* only test-owned temporary roots are addressed */ }
    }
  });
  try {
    const readRecords = (path: string): Array<Record<string, unknown>> => existsSync(path)
      ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];

    const longPrompt = `DURABLE_WIRING_LONG_${"q".repeat(48)}\n`;
    const shortPrompt = "@literal-not-expanded\nkeep the newline.\n";
    const expectedDigest = promptJsonDigest;
    const expectations: HandoffPromptExpectation[] = [
      { label: "long-prompt", prompt: longPrompt },
      { label: "short-prompt", prompt: shortPrompt },
    ];
    const longLine = JSON.stringify({ event: "model_request", pid: 7101, requestIndex: 0, lastUserLength: longPrompt.length, lastUserSha256: expectedDigest(longPrompt) });
    const shortLine = JSON.stringify({ event: "model_request", pid: 7102, requestIndex: 0, lastUserLength: shortPrompt.length, lastUserSha256: expectedDigest(shortPrompt) });
    const nativeBarriers = sessionSpawnJournalBarriers({ longPrompt, shortPrompt, expectedDigest });
    assert.deepEqual(nativeBarriers.map((barrier) => [barrier.label, barrier.timeoutMs, barrier.description]), [
      ["long-and-short-first-user-text", 90_000, "real native children receive exact long and short first-user text"],
      ["parent-followup-requestIndex", EVENT_TIMEOUT_MS, "parent observes all native tool results"],
    ], "the native barriers keep their original bounds, descriptions, and order");
    const controlBarriers = sessionSpawnJournalBarriers({ longPrompt, shortPrompt, expectedDigest });
    const digestBarrier: HandoffJournalBarrier = { ...controlBarriers[0]!, timeoutMs: CONTROL_BOUND_MS };
    const parentBarrier: HandoffJournalBarrier = { ...controlBarriers[1]!, timeoutMs: CONTROL_BOUND_MS };
    const durable = new DurableChangeSignal();
    const notificationOnly = new ChangeSignal();

    // 1. Durable opt-in: genuine records append synchronously with NO notify.
    //    Virtual recheck ticks with only one exact digest present stay pending,
    //    and the tick after the second append settles the wait.
    const durableJournal = join(root, "durable-journal.jsonl");
    writeFileSync(durableJournal, `${JSON.stringify({ event: "provider_registered" })}\n`, { mode: 0o600 });
    assert.equal(digestBarrier.predicate(readRecords(durableJournal)), false,
      "the immediate evaluation cannot satisfy the predicate before the append");
    const durableWait = awaitDurableJournalBarrier({
      signal: durable,
      barrier: digestBarrier,
      records: () => readRecords(durableJournal),
    });
    appendFileSync(durableJournal, `${longLine}\n`, "utf8");
    t.mock.timers.tick(RECHECK_TICK_MS);
    t.mock.timers.tick(RECHECK_TICK_MS);
    assert.equal(durable.pendingWaiterCount, 1,
      "recheck ticks stay pending while the short exact digest is still absent");
    appendFileSync(durableJournal, `${shortLine}\n`, "utf8");
    t.mock.timers.tick(RECHECK_TICK_MS);
    await durableWait;
    assert.equal(digestBarrier.predicate(readRecords(durableJournal)), true, "the exact long+short digests are genuinely present on disk");
    assert.equal(durable.pendingWaiterCount, 0, "the durable wait settled exactly once inside its virtual bound");

    // 2. Notification-only baseline: the same predicate, genuine records, and
    //    the same configured bound expires at exactly that virtual deadline.
    const baselineJournal = join(root, "notification-only-journal.jsonl");
    writeFileSync(baselineJournal, "", { mode: 0o600 });
    assert.equal(digestBarrier.predicate(readRecords(baselineJournal)), false,
      "the notification-only baseline also starts without the exact records");
    const baselineRejection = assert.rejects(
      notificationOnly.waitFor(
        () => digestBarrier.predicate(readRecords(baselineJournal)),
        CONTROL_BOUND_MS,
        digestBarrier.description,
      ),
      /real native children receive exact long and short first-user text: deadline exceeded/,
      "notification-only readiness still expires when no notification arrives",
    );
    appendFileSync(baselineJournal, `${longLine}\n${shortLine}\n`, "utf8");
    // Nothing notifies this wait and it has no recheck, so it can only settle
    // on its own virtual deadline; the deadline error is that settlement fact.
    t.mock.timers.tick(CONTROL_BOUND_MS - 1);
    t.mock.timers.tick(1);
    await baselineRejection;
    assert.equal(digestBarrier.predicate(readRecords(baselineJournal)), true,
      "the same exact records were durably present; only the notification was missing");

    // 3. A permanently wrong digest still fails at the barrier's virtual bound,
    //    and its evidence reports the exact boolean facts instead of success.
    const driftedJournal = join(root, "drifted-journal.jsonl");
    writeFileSync(driftedJournal, [
      JSON.stringify({ event: "model_request", pid: 7103, requestIndex: 0, lastUserLength: longPrompt.length + 7, lastUserSha256: expectedDigest(`${longPrompt}drifted`) }),
      shortLine,
      "",
    ].join("\n"), { mode: 0o600 });
    let driftedEvidence: SessionSpawnFailureEvidence | undefined;
    const driftedRejection = assert.rejects(awaitDurableJournalBarrier({
      signal: durable,
      barrier: { ...digestBarrier, timeoutMs: CONTROL_FAILURE_BOUND_MS },
      records: () => readRecords(driftedJournal),
      onFailure: (failed) => {
        driftedEvidence = collectSessionSpawnHandoffFailure({
          root,
          journalPath: driftedJournal,
          expectations,
          barrier: { label: failed.label, matches: (journalRecords) => failed.predicate(journalRecords) },
        });
        return driftedEvidence;
      },
    }), /real native children receive exact long and short first-user text: deadline exceeded/,
    "a permanently wrong digest can never satisfy the durable barrier");
    t.mock.timers.tick(CONTROL_FAILURE_BOUND_MS - 1);
    assert.equal(durable.pendingWaiterCount, 1,
      "the wrong-digest barrier is still pending one virtual millisecond before its bound");
    t.mock.timers.tick(1);
    await driftedRejection;
    assert.equal(durable.pendingWaiterCount, 0, "no durable wait remains pending after the wrong-digest barrier fails");
    assert.ok(driftedEvidence);
    assert.equal(driftedEvidence.retainedRoot, root, "the failing barrier reports the owned evidence root");
    assert.ok(driftedEvidence.diagnostics.includes("exact expected digest matches: long-prompt=false, short-prompt=true"),
      `bounded facts report the exact mismatch: ${driftedEvidence.diagnostics}`);
    assert.ok(driftedEvidence.diagnostics.includes("barrier long-and-short-first-user-text=false"));
    assert.equal(driftedEvidence.diagnostics.includes(longPrompt), false, "the whole long prompt is never logged");

    // 4. A missing digest in a readable journal fails and is reported as a real
    //    zero-record count, never as an unreadable-journal excuse.
    const emptyJournal = join(root, "empty-journal.jsonl");
    writeFileSync(emptyJournal, "", { mode: 0o600 });
    let missingEvidence: SessionSpawnFailureEvidence | undefined;
    const missingRejection = assert.rejects(awaitDurableJournalBarrier({
      signal: durable,
      barrier: { ...digestBarrier, timeoutMs: CONTROL_FAILURE_BOUND_MS },
      records: () => readRecords(emptyJournal),
      onFailure: (failed) => {
        missingEvidence = collectSessionSpawnHandoffFailure({
          root,
          journalPath: emptyJournal,
          expectations,
          barrier: { label: failed.label, matches: (journalRecords) => failed.predicate(journalRecords) },
        });
        return missingEvidence;
      },
    }), /real native children receive exact long and short first-user text: deadline exceeded/,
    "absent exact records can never satisfy the durable barrier");
    t.mock.timers.tick(CONTROL_FAILURE_BOUND_MS);
    await missingRejection;
    assert.equal(durable.pendingWaiterCount, 0, "no durable wait remains pending after the missing-digest barrier fails");
    assert.ok(missingEvidence);
    assert.ok(missingEvidence.diagnostics.includes("provider journal readable: 0 line(s), 0 record(s), 0 unparsable record(s), 0 model_request record(s)"),
      `a readable empty journal is reported as a real zero count: ${missingEvidence.diagnostics}`);
    assert.ok(missingEvidence.diagnostics.includes("exact expected digest matches: long-prompt=false, short-prompt=false"));
    assert.equal(missingEvidence.diagnostics.includes("unreadable"), false, "a readable journal is never reported as unreadable");

    // 5. An absent parent follow-up barrier still fails at its own virtual bound
    //    even though both exact digests are present, so matching records never
    //    become success.
    const parentJournal = join(root, "parent-barrier-journal.jsonl");
    writeFileSync(parentJournal, `${longLine}\n${shortLine}\n`, { mode: 0o600 });
    assert.equal(parentBarrier.predicate(readRecords(parentJournal)), false,
      "the parent barrier record is absent while both exact digests are already present");
    let parentEvidence: SessionSpawnFailureEvidence | undefined;
    const parentRejection = assert.rejects(awaitDurableJournalBarrier({
      signal: durable,
      barrier: { ...parentBarrier, timeoutMs: CONTROL_FAILURE_BOUND_MS },
      records: () => readRecords(parentJournal),
      onFailure: (failed) => {
        parentEvidence = collectSessionSpawnHandoffFailure({
          root,
          journalPath: parentJournal,
          expectations,
          barrier: { label: failed.label, matches: (journalRecords) => failed.predicate(journalRecords) },
        });
        return parentEvidence;
      },
    }), /parent observes all native tool results: deadline exceeded/,
    "the parent follow-up barrier keeps failing when its record is absent");
    t.mock.timers.tick(CONTROL_FAILURE_BOUND_MS - 1);
    assert.equal(durable.pendingWaiterCount, 1,
      "the parent barrier is still pending one virtual millisecond before its bound");
    t.mock.timers.tick(1);
    await parentRejection;
    assert.equal(durable.pendingWaiterCount, 0, "no durable wait remains pending after the parent barrier fails");
    assert.ok(parentEvidence);
    assert.equal(digestBarrier.predicate(readRecords(parentJournal)), true, "both exact digests were already satisfied");
    assert.ok(parentEvidence.diagnostics.includes("exact expected digest matches: long-prompt=true, short-prompt=true"));
    assert.ok(parentEvidence.diagnostics.includes("barrier parent-followup-requestIndex=false"),
      `the absent parent barrier is reported as false: ${parentEvidence.diagnostics}`);
    assert.equal(parentEvidence.retainedRoot, root);

    // 6. `notify()` is only the fast path: it can never authorize readiness that
    //    the durable predicate does not see, and it never resets the deadline.
    const notifyRejection = assert.rejects(awaitDurableJournalBarrier({
      signal: durable,
      barrier: { ...parentBarrier, timeoutMs: CONTROL_FAILURE_BOUND_MS },
      records: () => readRecords(parentJournal),
    }), /parent observes all native tool results: deadline exceeded/,
    "an unrelated notify never satisfies the exact durable predicate");
    durable.notify();
    t.mock.timers.tick(10);
    durable.notify();
    t.mock.timers.tick(CONTROL_FAILURE_BOUND_MS);
    await notifyRejection;
    assert.equal(durable.pendingWaiterCount, 0, "no durable wait remains pending after notifications alone");
  } finally {
    t.mock.timers.reset();
  }
});
