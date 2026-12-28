/**
 * Shared fixture for the suites that drive a real pinned native Pi in an owned
 * PTY (tests/session-host-native-backend.test.ts and
 * tests/session-host-native-question.test.ts).
 *
 * It owns what both suites need to be identical: prerequisite checks and their
 * skip/fail wording, the synthetic HOME and environment, bounded candidate
 * staging, the owned PTY with its production TerminalSurface, status and frame
 * observation, and teardown. Each suite keeps its own event deadlines, launch
 * arguments, observer extension, scripted turns, and assertions.
 *
 * Teardown removes the synthetic root only after every owned process and the
 * broker are confirmed gone; otherwise the root is kept and the case fails.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  watch,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { StatusBroker, StatusRegistration } from "../../src/session-host/broker";
import { resolveNativePi, type prepareNativeLaunch } from "../../src/session-host/launch";
import type { PreparedProfile } from "../../src/session-host/profiles";
import { HOST_BOOTSTRAP_ENV, type SessionHostStatus } from "../../src/session-host/protocol";
import { skipOrFail } from "../bridge-fakes";
import { findInstalledAgentDirs } from "../menu-tui-fakes";
import { ChangeSignal } from "./change-signal";
import { createNativeTempRoot } from "./session-host-native-temp-root";

export const PTY_COLS = 120;
export const PTY_ROWS = 50;
export const MAX_STAGED_FILE_BYTES = 8 * 1024 * 1024;
const MAX_STAGED_TREE_BYTES = 128 * 1024 * 1024;
const MAX_STAGED_TREE_FILES = 20_000;
const MAX_STAGED_TREE_DEPTH = 40;
/** Bound for each of the graceful and forced stops of one owned PTY. */
const OWNED_PTY_STOP_TIMEOUT_MS = 5_000;
const BROKER_DISPOSAL_TIMEOUT_MS = 5_000;

interface SkippableTest {
  skip(message?: string): void;
}

export interface NativePtyPrerequisites {
  candidateSourceRoot: string;
  installedAgentDir: string;
  piBinTarget: string;
  expectedPiVersion: string;
  moduleSearchPath: string;
}

export interface NativePtyExit {
  exitCode: number;
  signal?: number;
}

export interface Disposable {
  dispose(): void;
}

export interface NativePtyHandle {
  readonly pid: number | string;
  onData(listener: (data: string) => void): Disposable;
  onExit(listener: (event: NativePtyExit) => void): Disposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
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

export interface TerminalSurfaceModule {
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

/** One real native Pi in its owned PTY, with everything observed from it. */
export interface NativePtyOwner {
  id: string;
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

/**
 * In-process signal that evaluates its exact predicate once more at the
 * unchanged deadline, so a missed notification cannot fail an already-true
 * condition. It never polls: the recheck interval lies beyond the deadline.
 */
export class DeadlineRecheckSignal extends ChangeSignal {
  override async waitFor(predicate: () => boolean, timeoutMs: number, description: string, signal?: AbortSignal): Promise<void> {
    let predicateFailed = false;
    const guarded = (): boolean => {
      try {
        return predicate();
      } catch (error) {
        predicateFailed = true;
        throw error;
      }
    };
    try {
      await this.waitForRecheck(guarded, timeoutMs, description, signal, timeoutMs + 1);
    } catch (error) {
      throw predicateFailed ? new Error(`${description}: the bounded event predicate failed`) : error;
    }
  }
}

export function repositoryRoot(): string {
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

export function staticPrerequisites(
  t: SkippableTest,
  options: { needsPty: boolean },
): NativePtyPrerequisites | undefined {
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

  if (options.needsPty) {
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

  return { candidateSourceRoot, installedAgentDir, piBinTarget, expectedPiVersion, moduleSearchPath };
}

/**
 * Load the native binding and the production TerminalSurface. Call only after
 * `staticPrerequisites` established the platform, pins, and optional modules.
 */
export function loadNativePtyModules(
  t: SkippableTest,
): { ptyModule: NativePtyModule; surfaceModule: TerminalSurfaceModule } | undefined {
  try {
    return {
      // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
      ptyModule: require("@lydell/node-pty") as NativePtyModule,
      // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
      surfaceModule: require("../../src/session-host/terminal-surface") as TerminalSurfaceModule,
    };
  } catch {
    skipOrFail(t, "the pinned real native PTY binding or production TerminalSurface could not be loaded");
    return undefined;
  }
}

/** One owned private root. The prefix stays short for the broker's socket-path budget. */
export function makeSyntheticRoot(prefix: string, suite: string): string {
  const root = createNativeTempRoot(prefix);
  if (!root) {
    throw new Error(`a writable canonical POSIX temporary directory is unavailable for the native ${suite} test`);
  }
  return root;
}

export function assertBrokerSocketPathBudget(root: string): void {
  const brokerRoot = realpathSync(join(root, "broker"));
  const longestSocketPath = join(brokerRoot, "prg-st-XXXXXX", "s.sock");
  if (Buffer.byteLength(longestSocketPath, "utf8") > 103) {
    throw new Error("the canonical synthetic root cannot fit the production broker's bounded POSIX socket path");
  }
}

export function makeSyntheticEnvironment(root: string, nodePath = ""): NodeJS.ProcessEnv {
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

export function initializeSyntheticDirectories(root: string, extraDirectories: readonly string[] = []): void {
  for (const path of [
    join(root, "home"),
    join(root, "home", ".config"),
    join(root, "tmp"),
    join(root, "workspaces"),
    join(root, "observer"),
    join(root, "broker"),
    ...extraDirectories.map((name) => join(root, name)),
  ]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
}

export function createWorkspace(root: string, name: string): string {
  const path = join(root, "workspaces", name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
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

/** Stage a bounded private copy of the compiled candidate; `extraScripts` names further `scripts/` files. */
export function stageCandidate(
  root: string,
  prerequisites: NativePtyPrerequisites,
  extraScripts: readonly string[] = [],
): StagedCandidate {
  const packageRoot = join(root, 'candidate "quoted" package');
  const entry = join(packageRoot, "dist", "src", "index.js");
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  copyBoundedCandidateTree(join(prerequisites.candidateSourceRoot, "dist", "src"), join(packageRoot, "dist", "src"));
  for (const script of ["pi-review-gate-launcher.cjs", ...extraScripts]) {
    copyBoundedRegularFile(join(repositoryRoot(), "scripts", script), join(packageRoot, "scripts", script));
  }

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

export function removeOwnedTree(root: string): boolean {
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

export function resolvePiExecutable(
  prerequisites: NativePtyPrerequisites,
  root: string,
  t: SkippableTest,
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

/** Pi arguments shared by both suites: no ambient context, then the named extensions in order. */
export function nativePiArgs(...extensions: string[]): string[] {
  return [
    "--offline",
    "--no-context-files",
    "--no-skills",
    "--no-themes",
    ...extensions.flatMap((extension) => ["--extension", extension]),
  ];
}

export function withDeadline<T>(promise: Promise<T>, timeoutMs: number, description: string): Promise<T> {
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

export class StatusJournal {
  readonly entries: SessionHostStatus[] = [];

  constructor(readonly signal: ChangeSignal = new ChangeSignal()) {}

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

export class FrameWatch {
  revision = 0;
  text = "";

  constructor(
    private readonly getFrame: () => SurfaceFrame,
    private readonly stripSgr: (line: string) => string,
    readonly signal: ChangeSignal = new ChangeSignal(),
  ) {
    this.refresh();
  }

  refresh(): void {
    const frame = this.getFrame();
    this.text = frame.lines.map((line) => this.stripSgr(line)).join("\n");
    this.revision += 1;
    this.signal.notify();
  }

  /** Resolves with the exact fresh frame text that satisfied the predicate. */
  async waitFor(
    predicate: (text: string) => boolean,
    timeoutMs: number,
    description: string,
    afterRevision = this.revision,
  ): Promise<string> {
    let matched = "";
    await this.signal.waitFor(() => {
      if (this.revision <= afterRevision || !predicate(this.text)) return false;
      matched = this.text;
      return true;
    }, timeoutMs, description);
    return matched;
  }
}

export function journalRecords(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Event-driven directory watch that notifies when the named file changes. */
export function watchOwnedFile(directory: string, fileName: string, signal: ChangeSignal): () => void {
  const watcher = watch(directory, (_event, filename) => {
    if (filename === null || filename.toString() === fileName) signal.notify();
  });
  return () => watcher.close();
}

export function processIsAlive(pidText: number | string): boolean {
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

export function waitForOwnerExit(owner: NativePtyOwner, timeoutMs: number): Promise<void> {
  if (owner.exit) return Promise.resolve();
  return owner.exitSignal.waitFor(() => owner.exit !== undefined, timeoutMs, "owned native Pi PTY exit");
}

export async function stopOwnedPty(owner: NativePtyOwner): Promise<void> {
  if (!owner.pty || owner.exit) return;
  try { owner.pty.kill("SIGTERM"); } catch { /* only this test-owned PTY handle is addressed */ }
  try {
    await waitForOwnerExit(owner, OWNED_PTY_STOP_TIMEOUT_MS);
  } catch {
    try { owner.pty.kill("SIGKILL"); } catch { /* bounded escalation to the same owned PTY handle */ }
    await waitForOwnerExit(owner, OWNED_PTY_STOP_TIMEOUT_MS);
  }
}

/**
 * Spawn the prepared launch in an owned PTY rendered by the production
 * TerminalSurface. `onSpawned` runs synchronously once the exit subscription
 * exists, so the caller's teardown owns the child before any await.
 */
export async function createNativePtyOwner(
  ptyModule: NativePtyModule,
  surfaceModule: TerminalSurfaceModule,
  onSpawned: (owner: NativePtyOwner) => void,
  options: {
    id: string;
    observerFile: string;
    descriptor: ReturnType<typeof prepareNativeLaunch>;
    registration: StatusRegistration;
    statuses: StatusJournal;
    /** Added to the child environment at spawn, after launch preparation. */
    extraEnv?: NodeJS.ProcessEnv;
    /** Signal used for this owner's reply, exit, output, and frame waits. */
    createSignal?: () => ChangeSignal;
  },
): Promise<NativePtyOwner> {
  const createSignal = options.createSignal ?? (() => new ChangeSignal());
  const replies: string[] = [];
  const replySignal = createSignal();
  const owner = {
    id: options.id,
    observerFile: options.observerFile,
    registration: options.registration,
    statuses: options.statuses,
    descriptor: options.descriptor,
    replies,
    replySignal,
    exitSignal: createSignal(),
    outputRevision: 0,
    outputSignal: createSignal(),
    parseFailed: false,
    pty: undefined,
    exit: undefined,
    dataSubscription: undefined,
    exitSubscription: undefined,
    surface: undefined,
    frames: undefined,
  } as unknown as NativePtyOwner;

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
  owner.frames = new FrameWatch(() => surface.frame(), surfaceModule.stripGeneratedSgr, createSignal());

  const childEnv = { ...options.descriptor.env, ...options.extraEnv };
  childEnv[HOST_BOOTSTRAP_ENV] = JSON.stringify(options.registration.bootstrap);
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

/**
 * Settle and release everything one case owns: processes, subscriptions and
 * surfaces, broker registrations, the broker, then profiles. The synthetic root
 * is removed last, and only when every process and the broker are gone.
 */
export async function disposeNativePtyResources(options: {
  root: string;
  owners: NativePtyOwner[];
  /** A further owned process that must be confirmed gone before the root is removed. */
  ownedProcess?: { stop(): Promise<void>; failure: string };
  registrations: StatusRegistration[];
  profiles: PreparedProfile[];
  broker?: StatusBroker;
}): Promise<void> {
  let cleanupError: Error | undefined;
  let allProcessesExited = true;
  if (options.ownedProcess) {
    try { await options.ownedProcess.stop(); } catch {
      cleanupError = new Error(options.ownedProcess.failure);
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
      await withDeadline(options.broker.dispose(), BROKER_DISPOSAL_TIMEOUT_MS, "production status broker disposal");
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
