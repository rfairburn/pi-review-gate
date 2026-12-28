/**
 * #736 slice 3a: focused tests for the native row's automatic primary review
 * coordinator.
 *
 * These run the REAL review machinery — real temporary workspaces (Git and
 * non-Git), real checkpoint capture and release, real review bundles, the
 * repository's fake external CLI reviewer — against the coordinator's two
 * entry events. No provider CLI, no host UI, and never a real model: the only
 * reviewer is the same fake CLI reviewer the rest of the suite uses.
 *
 * Each test owns its temporary root and removes it, then asserts the run left
 * no owned checkpoint record or review bundle behind, so an isolated failure
 * cannot leak artifacts into a shared temporary directory.
 */

import assert from "node:assert/strict";
import { SessionStateStore } from "../src/session-state";
import { takeNativeReviewHandoff } from "../src/session-host/native-review-handoff";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { access, mkdir, mkdtemp, readdir, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { Readable } from "node:stream";
import test, { afterEach, type TestContext } from "node:test";
import { readReviewerEvidence } from "./reviewer-evidence";
import WebSocket from "ws";

import * as reviewBundle from "../src/bundle";
import { DEFAULT_CONFIG, type ExternalAgentConfig, type ReviewGateConfig } from "../src/config";
import { InstanceManager, type NativeStatusObserverContext } from "../src/session-host/instances";
import type { OwnedCodexBackendLease, OwnedCodexBackendSettlement } from "../src/session-host/native-codex-backend";
import { createRelayedOwnedCodexBackendFactory } from "../src/session-host/native-codex-owned-composite";
import { FakeCodexAppServer } from "./session-host-native-codex-rpc-fixture";
import {
  createEvidenceState,
  EVIDENCE_TEXT_TRUNCATION_MARKER,
  MAX_OBSERVED_CONTENT_CHARS,
  projectObservedToolEvidence,
  recordToolResultEvidence,
  type EvidenceBundle,
} from "../src/evidence";
import * as reviewCore from "../src/review";
import type { ReviewRunInput, ReviewRunOutput } from "../src/review";
import { agentCatalog } from "./helpers";
import {
  createNativeReviewCoordinator,
  type NativeReviewBackgroundState,
  type NativeReviewCaptureScope,
  type NativeReviewCoordinator,
  type NativeReviewToolObservation,
} from "../src/session-host/native-review-coordinator";
import {
  MAX_NATIVE_REVIEW_REASON_BYTES,
  MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES,
  parseNativeReviewVerdict,
  NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV,
  claudeReviewIdentityEvidence,
  type NativeReviewBootstrap,
  type NativeReviewRequest,
  type NativeReviewVerdict,
  sanitizeNativeReviewProviderInput,
} from "../src/session-host/native-review-hook-protocol";
import { applyNativeReviewIntakeDeltas, MAX_UNCLAIMED_TOOL_IDS } from "../src/session-host/native-review-observations";
import { ReviewEvidenceCaptureFailure, TOOL_ONLY_HISTORY_NOTICE } from "../src/review-evidence";
import { formatSessionPeerMessage, isSessionPeerEnvelope, sessionPeerHostId, type SessionPeerEnvelope } from "../src/session-host/session-peer";
import { createNativeSessionPeerTarget } from "../src/session-host/native-session-peer";
import { NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS } from "../src/session-host/native-review-hook-launch-prep";
import { NATIVE_REVIEW_HOOK_RELAY_DEADLINE_MS } from "../src/session-host/native-review-hook-relay";
import { runNativeReviewHookRelay } from "../src/session-host/native-review-hook-relay";
import {
  createStatusBroker,
  type NativeReviewRegistration,
  type NativeReviewStatusBroker,
} from "../src/session-host/broker";
import * as reviewCheckpoint from "../src/review-checkpoint";
import * as reviewTransmissionPass from "../src/review-transmission-pass";
import {
  NATIVE_REVIEW_DEADLINE_MS,
  NATIVE_UNRESOLVED_FEEDBACK_NOTICE,
} from "../src/session-host/native-review-coordinator";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const ownedRoots: string[] = [];

afterEach(async () => {
  // Only roots this file created are removed; nothing pre-existing is touched.
  const roots = ownedRoots.splice(0);
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function makeRoot(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `prg-native-review-${label}-`));
  ownedRoots.push(root);
  return root;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_COMMITTER_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
}

function exec(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, env: gitEnv() }, (error) => error ? reject(error) : resolve());
  });
}

/** One bounded, recursive listing; never follows a symlink. */
async function walkFiles(dir: string, out: string[] = []): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return out;
  }
  for (const entry of entries.sort()) {
    const path = join(dir, entry);
    const stats = await fs.promises.lstat(path).catch(() => undefined);
    if (!stats) continue;
    if (stats.isDirectory()) await walkFiles(path, out);
    else out.push(path);
  }
  return out;
}

async function checkpointRecords(agentDir: string): Promise<string[]> {
  return (await walkFiles(agentDir)).filter((path) => path.endsWith("record.json"));
}

async function waitFor(predicate: () => Promise<boolean> | boolean, limitMs = 5_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) assert.fail(`condition not met within ${limitMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type ReviewerMode = "pass" | "needs_changes" | "needs_changes_oversized" | "needs_changes_controls" | "error";

/**
 * Keeps the event loop alive with a REFERENCED timer while a test waits on a
 * production timer whose own handles are deliberately `unref`'d, and turns "it
 * never fired" into a test failure instead of a drained loop that silently ends
 * or cancels the test. Always `done()` in a `finally`.
 */
function hangGuard(label: string, timeoutMs = 20_000): { watch<T>(promise: Promise<T>): Promise<T>; done(): void } {
  let timer: NodeJS.Timeout | undefined;
  const failure = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: no outcome within ${timeoutMs}ms`)), timeoutMs);
  });
  return {
    watch<T>(promise: Promise<T>): Promise<T> { return Promise.race([promise, failure]); },
    done(): void { clearTimeout(timer); },
  };
}

/** A request's overall deadline, taken over by the test (`takeOverRequestDeadline`). */
interface ControlledDeadline {
  /** Run the deadline now, exactly as its timer would have when it expired. */
  fire(): void;
  /** Clear the inert stand-in handle; idempotent, and safe after `fire`. */
  release(): void;
}

/**
 * Starts ONE coordinator request with its overall deadline under test control.
 *
 * The coordinator arms that deadline — its only timer of `deadlineMs` —
 * synchronously inside `onReviewRequest`, so only a timer of exactly that delay
 * scheduled DURING that synchronous call is taken over; every other timer (the
 * review pipeline's, the reviewer process's, this file's guards and waits) stays
 * real, and `setTimeout` is restored before this returns. The coordinator gets a
 * real but inert handle back, so its own `unref`/`clearTimeout` stay real. The
 * deadline then fires only when the test says so, which is what keeps a fixture
 * that needs one deadline to expire and another request to finish from racing
 * incidental machine speed. Nothing about the request or its review is faked.
 */
function takeOverRequestDeadline<T>(deadlineMs: number, start: () => T): { result: T; deadline: ControlledDeadline } {
  const realSetTimeout = globalThis.setTimeout;
  const captured: { callback: () => void; handle: NodeJS.Timeout }[] = [];
  const intercept = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): NodeJS.Timeout => {
    if (delay !== deadlineMs) return realSetTimeout(callback, delay, ...args);
    // The largest delay Node accepts: never reached by a test run, and cleared
    // either by the coordinator itself or by `fire`/`release`.
    const handle = realSetTimeout(() => undefined, 2_147_483_647);
    captured.push({ callback: () => callback(...args), handle });
    return handle;
  };
  globalThis.setTimeout = intercept as unknown as typeof globalThis.setTimeout;
  let result: T;
  try {
    result = start();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  if (captured.length !== 1) {
    for (const entry of captured) clearTimeout(entry.handle);
    assert.fail(`expected the request to arm exactly one ${deadlineMs}ms deadline, saw ${captured.length}`);
  }
  const owned = captured[0]!;
  let fired = false;
  return {
    result,
    deadline: {
      fire() {
        assert.equal(fired, false, "a controlled deadline fires at most once");
        fired = true;
        clearTimeout(owned.handle);
        owned.callback();
      },
      release() {
        clearTimeout(owned.handle);
      },
    },
  };
}

/** One request started under {@linkcode ownRequestDeadlines}. */
interface OwnedRequest {
  readonly answer: Promise<NativeReviewVerdict>;
  /**
   * Whether THIS test fired the request's deadline. `false` after an answer is
   * the proof that the answer came from the request's own settlement rather than
   * from a timeout.
   */
  readonly fired: boolean;
  /** Run the deadline now, exactly as its timer would have when it expired. */
  fire(): void;
}

/**
 * Own EVERY deadline of one harness: each request starts with its overall
 * deadline under test control through {@linkcode takeOverRequestDeadline}, the
 * test fires exactly the one it means to, and `releaseAll` ends whatever the
 * test never timed out. That last part matters for a fixture whose request is
 * parked in a background census that never answers: with no timer left to end
 * it, `dispose()` waits on that conversation's chain forever, so a failed
 * assertion would become a hung run instead of a reportable failure.
 */
function ownRequestDeadlines(
  harness: Harness,
  deadlineMs: number,
): {
  /** Start one request whose deadline only this test can expire. */
  start(event: NativeReviewRequest): OwnedRequest;
  /** Fire every deadline this test never fired, so no settlement is left ownerless. */
  releaseAll(): void;
} {
  const owned: { readonly deadline: ControlledDeadline; fired: boolean }[] = [];
  return {
    start(event) {
      const { result, deadline } = takeOverRequestDeadline(
        deadlineMs,
        () => harness.coordinator.onReviewRequest(event, newAbortSignal().signal),
      );
      const entry = { deadline, fired: false };
      owned.push(entry);
      return {
        answer: result,
        get fired(): boolean { return entry.fired; },
        fire() {
          assert.equal(entry.fired, false, "a controlled deadline fires at most once");
          entry.fired = true;
          deadline.fire();
        },
      };
    },
    releaseAll() {
      for (const entry of owned) {
        if (entry.fired) entry.deadline.release();
        else entry.deadline.fire();
      }
    },
  };
}

/**
 * The repository's fake external CLI reviewer shape: a Node one-liner that
 * reads the review prompt on stdin and answers a fixed ReviewResult. The
 * verdict and the call counter live in files the test controls, so one harness
 * can flip pass → needs_changes between turns without rebuilding the config,
 * and every test can prove whether a reviewer actually ran.
 */
function fakeReviewerAgent(modeFile: string, callsFile: string, delayMs = 0, delayFile?: string, ignoresAbort = false): ExternalAgentConfig {
  const script = [
    "const fs = require('fs');",
    // A reviewer that survives the abort's SIGTERM keeps the settlement open
    // after the caller cancelled, which is what proves the deadline reply does
    // not wait for cleanup. The adapter still escalates to SIGKILL, so the stall
    // is bounded and the child always dies.
    ignoresAbort ? "process.on('SIGTERM', () => {});" : "",
    `const modeFile = ${JSON.stringify(modeFile)};`,
    `const callsFile = ${JSON.stringify(callsFile)};`,
    // A live delay file lets ONE test window run a slow reviewer and then a fast
    // one, which is what proving "the next request still proceeds after a review
    // deadline" needs; without it the delay is fixed for the whole harness.
    delayFile === undefined
      ? `const delay = ${delayMs};`
      : "let delay = 0; try { delay = Number(fs.readFileSync(" + JSON.stringify(delayFile) + ", 'utf8')) || 0; } catch {}",
    "let body = '';",
    "process.stdin.on('data', (chunk) => { body += chunk; });",
    "process.stdin.on('end', () => {",
    "  try { fs.appendFileSync(callsFile, 'call\\n'); } catch {}",
    "  let mode = 'pass';",
    "  try { mode = fs.readFileSync(modeFile, 'utf8').trim(); } catch {}",
    "  const emit = () => {",
    "    let payload;",
    "    if (mode === 'needs_changes') {",
    "      payload = { verdict: 'needs_changes', summary: 'fix required', findings: [{ severity: 'blocking', file: 'index.ts', line: null, issue: 'missing test', recommendation: 'add coverage' }] };",
    // A reviewer's finding text is arbitrary and unbounded: the transport's",
    // inline limit and its control-character rule have to be enforced by the",
    // host, never assumed about the reviewer.
    "    } else if (mode === 'needs_changes_oversized') {",
    "      payload = { verdict: 'needs_changes', summary: 'x'.repeat(400000), findings: Array.from({ length: 40 }, (_unused, i) => ({ severity: 'blocking', file: 'index.ts', line: null, issue: 'finding ' + i + ' ' + 'y'.repeat(8000), recommendation: 'r' })) };",
    "    } else if (mode === 'needs_changes_controls') {",
    "      payload = { verdict: 'needs_changes', summary: 'bell\\u0007 and nul\\u0000 in the summary', findings: [{ severity: 'blocking', file: 'index.ts', line: null, issue: 'control\\u0001 characters \\u007f in the finding', recommendation: 'r' }] };",
    "    } else if (mode === 'error') {",
    "      payload = { verdict: 'error', summary: 'reviewer produced no verdict', findings: [] };",
    "    } else {",
    "      payload = { verdict: 'pass', summary: 'looks fine', findings: [] };",
    "    }",
    "    process.stdout.write(JSON.stringify(payload));",
    "  };",
    "  if (delay > 0) setTimeout(emit, delay); else emit();",
    "});",
  ].join("");
  return {
    id: "fake",
    adapter: "generic-cli",
    command: process.execPath,
    args: [],
    review: { args: ["-e", script], timeoutMs: 20_000 },
  };
}

interface RecoveryOptions {
  readonly agentDir: string;
  readonly verified: (sessionId: string) => boolean;
}

interface HarnessOptions {
  readonly git?: boolean;
  readonly backend?: "claude" | "codex";
  /** Reuse an existing workspace for a coordinator recreation. */
  readonly workspace?: string;
  readonly recovery?: RecoveryOptions;
  readonly confirmQueuedReviewPrompt?: (session: string, previous: string, next: string, prompt: string) => Promise<boolean>;
  readonly reviewerDelayMs?: number;
  /** Read the fake reviewer's delay from a file this test can rewrite. */
  readonly liveReviewerDelay?: boolean;
  /** The fake reviewer ignores SIGTERM, so an abort leaves the settlement open. */
  readonly reviewerIgnoresAbort?: boolean;
  /** Overall per-request review deadline for this harness. */
  readonly deadlineMs?: number;
  /**
   * Holds the read-only baseline verification await of a settlement (see
   * `NativeReviewCoordinatorDependencies.observeBaselineVerification`).
   */
  readonly observeBaselineVerification?: () => void | Promise<void>;
  /** Holds the checkpoint comparison await of a settlement. */
  readonly observeCheckpointComparison?: () => void | Promise<void>;
  /** Holds a completed baseline capture (prompt arm or Tools-only recovery). */
  readonly observeBaselineCapture?: () => void | Promise<void>;
  /**
   * Holds or fails the arm's publish of a captured baseline (see
   * `NativeReviewCoordinatorDependencies.observeBaselinePublish`).
   */
  readonly observeBaselinePublish?: () => void | Promise<void>;
  /**
   * Waits for the release of a baseline capture that was never published, with
   * whether that release succeeded (see
   * `NativeReviewCoordinatorDependencies.observeUnpublishedCheckpointRelease`).
   */
  readonly observeUnpublishedCheckpointRelease?: (released: boolean) => void | Promise<void>;
  /**
   * Waits for the release of an OWNED checkpoint descriptor — a settlement's
   * retirement or a conversation/window release — with whether that REAL release
   * completed (see
   * `NativeReviewCoordinatorDependencies.observeOwnedCheckpointRelease`).
   */
  readonly observeOwnedCheckpointRelease?: (released: boolean) => void | Promise<void>;
  /**
   * Maps a completed run output before the settlement maps it (see
   * `NativeReviewCoordinatorDependencies.reviewOutputForTests`).
   */
  readonly reviewOutputForTests?: (output: ReviewRunOutput) => ReviewRunOutput;
  /** The host's Pi model scope handed to the coordinator. */
  readonly scopedModels?: readonly string[];
  /** The admitted Pi executable a `pi` reviewer is launched with. */
  readonly admittedPiCommand?: string;
  /** Create the checkpoint agent directory as a FILE so capture cannot succeed. */
  readonly unusableAgentDir?: boolean;
  /** Omit the workspace entirely so capture has no root to read. */
  readonly missingWorkspace?: boolean;
  readonly readConfigThrows?: boolean;
  readonly now?: () => Date;
}

interface Harness {
  readonly root: string;
  readonly workspace: string;
  readonly agentDir: string;
  coordinator: NativeReviewCoordinator;
  config: ReviewGateConfig;
  /** Flips the live settings read between readable and unreadable mid-test. */
  settingsUnreadable: boolean;
  /**
   * Runs INSIDE the live settings read, immediately before it answers. A test
   * uses it to land a hang-up or a deadline while a request is already inside a
   * settings-dependent branch, which no signal timing could otherwise pin down.
   */
  configReadHook?: () => void;
  background: NativeReviewBackgroundState | ((request: NativeReviewRequest) => Promise<NativeReviewBackgroundState>);
  setMode(mode: ReviewerMode): Promise<void>;
  /** Rewrite the live reviewer delay (requires `liveReviewerDelay`). */
  setDelay?(delayMs: number): Promise<void>;
  /**
   * Report tool activity from INSIDE the next settlement — after that settlement
   * sampled its activity watermark and before it recorded its correction marker,
   * which is where a row's own concurrent report lands. Such activity is not in
   * the reviewed checkpoint, so it still earns the NEXT `Stop` a review (#736
   * U6) while that next turn itself reports nothing at all.
   */
  noteActivityDuringNextReview(sessionId: string, activity?: { toolName: string }): void;
  calls(): Promise<number>;
  records(): Promise<string[]>;
  dispose(): Promise<{ unreviewedConversations: number }>;
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = await makeRoot("harness");
  const workspace = options.workspace ?? join(root, "workspace");
  const agentDir = join(root, "agent");
  const modeFile = join(root, "mode");
  const callsFile = join(root, "calls");
  const delayFile = options.liveReviewerDelay === true ? join(root, "delay") : undefined;
  if (!options.missingWorkspace && options.workspace === undefined) {
    await mkdir(workspace);
    await writeFile(join(workspace, "index.ts"), "before\n", "utf8");
  }
  if (options.unusableAgentDir) await writeFile(agentDir, "not a directory\n", "utf8");
  else await mkdir(agentDir, { recursive: true });
  if (options.git && options.workspace === undefined) {
    await exec("git", ["init", "-q", "-b", "main"], workspace);
    await exec("git", ["add", "-A"], workspace);
    await exec("git", ["commit", "-qm", "base"], workspace);
  }
  await writeFile(modeFile, "pass", "utf8");
  if (delayFile !== undefined) await writeFile(delayFile, String(options.reviewerDelayMs ?? 0), "utf8");
  /** Armed by `noteActivityDuringNextReview`; drained inside the next settlement. */
  const reviewNotes: { sessionId: string; toolName: string }[] = [];

  const config: ReviewGateConfig = {
    enabled: true,
    operatingMode: "orchestrate",
    modeCycleShortcut: "alt+m",
    reviewerTimeoutMs: 20_000,
    executorTimeoutMs: 60_000,
    maxCorrectionCycles: 3,
    implementationGuidanceAfterCorrectionAttempts: 1,
    maxPatchBytes: 200_000,
    maxFileBytes: 1_048_576,
    maxSnapshotBytes: 52_428_800,
    retainBundles: "never",
    externalAgents: agentCatalog(
      fakeReviewerAgent(modeFile, callsFile, options.reviewerDelayMs ?? 0, delayFile, options.reviewerIgnoresAbort === true),
    ),
    review: {
      primaryReviewers: [{ source: "external", id: "fake" }],
      primaryClaudeCodeEnabled: true,
      primaryCodexEnabled: true,
    },
  };

  const harness: Harness = {
    root,
    workspace,
    agentDir,
    config,
    settingsUnreadable: false,
    background: { state: "idle" } as NativeReviewBackgroundState,
    coordinator: undefined as unknown as NativeReviewCoordinator,
    async setMode(mode) {
      await writeFile(modeFile, mode, "utf8");
    },
    noteActivityDuringNextReview(sessionId, activity = { toolName: "Write" }) {
      reviewNotes.push({ sessionId, ...activity });
    },
    ...(delayFile === undefined
      ? {}
      : { async setDelay(delayMs: number) { await writeFile(delayFile, String(delayMs), "utf8"); } }),
    async calls() {
      try {
        return (await readText(callsFile)).split("\n").filter((line) => line.length > 0).length;
      } catch {
        return 0;
      }
    },
    async records() {
      return checkpointRecords(agentDir);
    },
    async dispose() {
      return await harness.coordinator.dispose();
    },
  };
  harness.coordinator = createNativeReviewCoordinator({
    backend: options.backend ?? "claude",
    workspace,
    checkpointAgentDir: agentDir,
    readConfig: () => {
      harness.configReadHook?.();
      if (options.readConfigThrows || harness.settingsUnreadable) throw new Error("config file unreadable");
      return harness.config;
    },
    backgroundState: async (request) => {
      const value = harness.background;
      return typeof value === "function" ? await value(request) : value;
    },
    ...(options.now ? { now: options.now } : {}),
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    ...(options.observeBaselineVerification === undefined
      ? {}
      : { observeBaselineVerification: options.observeBaselineVerification }),
    ...(options.observeCheckpointComparison === undefined
      ? {}
      : { observeCheckpointComparison: options.observeCheckpointComparison }),
    ...(options.observeBaselineCapture === undefined
      ? {}
      : { observeBaselineCapture: options.observeBaselineCapture }),
    ...(options.observeBaselinePublish === undefined
      ? {}
      : { observeBaselinePublish: options.observeBaselinePublish }),
    ...(options.observeUnpublishedCheckpointRelease === undefined
      ? {}
      : { observeUnpublishedCheckpointRelease: options.observeUnpublishedCheckpointRelease }),
    ...(options.observeOwnedCheckpointRelease === undefined
      ? {}
      : { observeOwnedCheckpointRelease: options.observeOwnedCheckpointRelease }),
    // Always mapped, so `noteActivityDuringNextReview` can fire from inside a
    // settlement; without a caller-supplied mapper this is the identity.
    reviewOutputForTests: (output) => {
      for (const note of reviewNotes.splice(0)) {
        harness.coordinator.noteToolActivity(note.sessionId, { toolName: note.toolName });
      }
      return options.reviewOutputForTests?.(output) ?? output;
    },
    ...(options.scopedModels === undefined ? {} : { scopedModels: options.scopedModels }),
    ...(options.admittedPiCommand === undefined ? {} : { admittedPiCommand: options.admittedPiCommand }),
    ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
    confirmQueuedReviewPrompt: options.confirmQueuedReviewPrompt,
  });
  return harness;
}

function readText(path: string): Promise<string> {
  return fs.promises.readFile(path, "utf8");
}

const ups = (sessionId: string, prompt = "add a retry to upload()"): NativeReviewRequest => ({
  backend: "claude",
  event: "UserPromptSubmit",
  sessionId,
  prompt,
});

const stop = (sessionId: string, lastAssistantMessage = "I made the change."): NativeReviewRequest => ({
  backend: "claude",
  event: "Stop",
  sessionId,
  lastAssistantMessage,
});

function newAbortSignal(): { signal: AbortSignal; abort: (reason?: unknown) => void } {
  const controller = new AbortController();
  return { signal: controller.signal, abort: (reason?: unknown) => controller.abort(reason ?? new Error("test abort")) };
}

/** The bundle directory a transmission message points its reader at. */
function bundleDirOf(reason: string): string {
  const match = reason.match(/Complete immutable pass evidence: (.+)[/\\]reviews[/\\][0-9]+/);
  assert.ok(match, `a transmission always names its bundle directory: ${reason.slice(0, 200)}`);
  return match[1]!;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// #772: private structured observations at the held native review boundaries.
// ---------------------------------------------------------------------------

function observationCut(backend: "claude" | "codex", request: NativeReviewRequest, turnId: string) {
  return { ...request, backend, ...(backend === "claude" ? { promptId: turnId } : { turnId }) };
}

function observation(sessionId: string, turnId: string, toolId: string, label: string): NativeReviewToolObservation {
  return {
    sessionId, turnId, toolId,
    call: { phase: "tool_call", toolName: "Write", summary: `${label} call`, candidatePaths: ["index.ts"], riskSignals: [] },
    result: { phase: "tool_result", toolName: "Write", summary: `${label} result`, candidatePaths: [], riskSignals: [] },
  };
}

/** An allow whose only message is this conversation's owed hook disconnect. */
function assertOwedDisconnect(verdict: NativeReviewVerdict, phase: "prompt" | "review"): void {
  assert.equal(verdict.action, "allow");
  assert.match(verdict.userMessage ?? "", phase === "prompt"
    ? /^Earlier review attempt: .*hook disconnected during turn preparation/
    : /^Earlier review attempt: .*hook disconnected during automatic review/);
  assert.equal((verdict.userMessage ?? "").split("\n").length, 1, "and nothing else");
}

/** One recognized write as a hosted row reports it: its scoped call/result pair and its separate activity note. */
function reportWrite(harness: Pick<Harness, "coordinator">, sessionId: string, turnId = "turn-1", label = "recognized write"): void {
  harness.coordinator.noteToolObservation(observation(sessionId, turnId, label, label));
  harness.coordinator.noteToolActivity(sessionId, { toolName: "Write" });
}

async function observationBundle(verdict: NativeReviewVerdict, pass = "0001") {
  assert.equal(verdict.action, "block", verdict.userMessage);
  const root = bundleDirOf(verdict.reason!);
  const invocation = join(root, "reviews", pass);
  const evidence = readReviewerEvidence(invocation);
  return { root, invocation, evidence };
}

async function assertToolMethodBundle(invocation: string, method: "tool-only" | "tool-only-fallback") {
  const metadata = JSON.parse(await readText(join(invocation, "metadata.json")));
  assert.equal(metadata.evidenceMethod, method);
  assert.equal(metadata.exactSnapshotReviewed, false);
  assert.deepEqual(JSON.parse(await readText(join(invocation, "changed-files.json"))), []);
  const marker = method === "tool-only-fallback" ? "(workspace changes not assessed; snapshot evidence unavailable)"
    : "(workspace changes not assessed; configured Tools only)";
  assert.equal(await readText(join(invocation, "patch.diff")), marker);
  const exchange = String(metadata.exchangeSequence).padStart(4, "0");
  assert.equal(await readText(join(invocation, "..", "..", "exchanges", exchange, "submitted.patch")), marker);
  assert.ok((await readText(join(invocation, "reviewer-context.md"))).includes(marker));
  return metadata;
}

test("#772 phase 2: a fenced Git-loss correction keeps its fallback basis without latching or recovering a snapshot", async (t) => {
  const harness = await createHarness({ backend: "codex", git: true });
  const { coordinator, workspace } = harness;
  const id = "captured-git-loss";
  const gitDir = join(workspace, ".git");
  const saved = join(harness.root, "saved-git-metadata");
  const scope = { signal: newAbortSignal().signal, isLive: () => true };
  const send = (request: NativeReviewRequest, turnId = "root") =>
    coordinator.onReviewRequest(observationCut("codex", request, turnId), newAbortSignal().signal, scope);
  const write = (toolId: string) => {
    coordinator.noteToolObservation(observation(id, "root", toolId, toolId));
    coordinator.noteToolActivity(id, { toolName: "Write" });
  };
  try {
    await harness.setMode("needs_changes");
    assert.deepEqual(await send(ups(id)), { action: "allow" });
    assert.match(await execOut(harness), /^refs\/pi-review-gate\/checkpoints\//m);
    await rename(gitDir, saved);
    // Strict loss proof deliberately ignores Git ceilings. When a worker's
    // test scratch is necessarily inside its checkout, the ancestor repository
    // also changes the loader's no-repository diagnostic. Supply those two
    // observations for this descriptor only; real identity and settlement
    // checks still apply. Outside a checkout this takes the real path unmocked.
    const canonicalWorkspace = await fs.promises.realpath(workspace);
    const realProbe = reviewCheckpoint.reviewCheckpointGitAbsence;
    let restoreLoad: (() => void) | undefined;
    if ((await realProbe(workspace)).kind === "present") {
      t.mock.method(reviewCheckpoint, "reviewCheckpointGitAbsence", async (root: string) => {
        if (root !== canonicalWorkspace) return realProbe(root);
        assert.equal(await exists(gitDir), false);
        return { kind: "absent", root: canonicalWorkspace } as const;
      });
      const realLoad = reviewCheckpoint.loadReviewCheckpoint;
      const load = t.mock.method(reviewCheckpoint, "loadReviewCheckpoint", async (...args: Parameters<typeof realLoad>) => {
        if (args[0] !== workspace || args[1].kind !== "git" || args[1].checkpoint.gitDir !== join(canonicalWorkspace, ".git")) {
          return realLoad(...args);
        }
        assert.equal(await exists(gitDir), false);
        return { status: "unsupported", reason: "not_a_git_repository",
          detail: "fatal: not a git repository (or any of the parent directories): .git" } as const;
      });
      restoreLoad = () => load.mock.restore();
    }
    write("initial-git-loss");
    const verdict = await send(stop(id));
    const first = await observationBundle(verdict);
    assert.match(verdict.userMessage ?? "", /changes requested/);
    assert.doesNotMatch(verdict.userMessage ?? "", /rest of this session/);
    assert.match((await assertToolMethodBundle(first.invocation, "tool-only-fallback")).evidenceCoverageNotice, /git_metadata_lost/);

    restoreLoad?.();
    await rename(saved, gitDir);
    const capture = t.mock.method(reviewCheckpoint, "captureReviewCheckpoint");
    await harness.setMode("pass");
    write("git-loss-correction");
    const response = { ...stop(id), stopHookActive: true };
    const corrected = await observationBundle(await send(response), "0002");
    await assertToolMethodBundle(corrected.invocation, "tool-only-fallback");
    assert.deepEqual(corrected.evidence.events.filter((event) => event.exchangeSequence === 2).map((event) => event.summary),
      ["git-loss-correction call", "git-loss-correction result"]);
    assert.equal(capture.mock.callCount(), 0, "no snapshot recovery was attempted for the correction");
    await send(response);
    await send(ups(id), "next");
    assert.equal(capture.mock.callCount(), 1, "the next window can capture; Git loss did not latch this session");
  } finally {
    if (await exists(saved)) await rename(saved, gitDir);
    await harness.dispose();
  }
});

test("#961: a Claude prompt queued into the busy turn keeps that turn's observations through every Stop continuation", async () => {
  const harness = await createHarness({ backend: "claude", git: false });
  const { coordinator } = harness;
  const id = "queued-prompt";
  const send = (request: NativeReviewRequest, turnId = "root") =>
    coordinator.onReviewRequest(observationCut("claude", request, turnId), newAbortSignal().signal, true);
  const write = (label: string, turnId = "root") => {
    coordinator.noteToolObservation(observation(id, turnId, label, label));
    coordinator.noteToolActivity(id, { toolName: "Write" });
  };
  try {
    await harness.setMode("needs_changes");
    assert.deepEqual(await send(ups(id)), { action: "allow" });
    write("before-queued");
    // Claude re-fires UserPromptSubmit with the SAME prompt_id for a message
    // typed into the busy turn; it shares the armed exchange.
    assert.deepEqual(await send(ups(id, "also confirm the gate")), { action: "allow" });
    write("after-queued");
    await writeFile(join(harness.workspace, "index.ts"), "after\n");
    const first = await observationBundle(await send(stop(id)));
    assert.deepEqual(first.evidence.events.map((event) => event.summary),
      ["before-queued call", "before-queued result", "after-queued call", "after-queued result"]);
    assert.deepEqual(first.evidence.toolObservabilityNotes, []);
    assert.match(await readText(join(first.invocation, "reviewer-context.md")), /also confirm the gate/,
      "the queued request is part of what the turn was asked to do");

    write("continuation");
    await writeFile(join(harness.workspace, "index.ts"), "fixed\n");
    const second = await observationBundle(await send({ ...stop(id), stopHookActive: true }), "0002");
    assert.deepEqual(second.evidence.events.filter((event) => event.exchangeSequence === 2).map((event) => event.summary),
      ["continuation call", "continuation result"]);
    assert.deepEqual(second.evidence.toolObservabilityNotes, []);

  } finally {
    await harness.dispose();
  }
});

test("#961: a same-id Claude prompt queued into a Stop-block continuation joins that continuation", async () => {
  const harness = await createHarness({ backend: "claude", git: false });
  const { coordinator } = harness;
  const id = "continuation-queued";
  const send = (request: NativeReviewRequest) =>
    coordinator.onReviewRequest(observationCut("claude", request, "root"), newAbortSignal().signal, true);
  const write = (label: string) => {
    coordinator.noteToolObservation(observation(id, "root", label, label));
    coordinator.noteToolActivity(id, { toolName: "Write" });
  };
  try {
    await harness.setMode("needs_changes");
    assert.deepEqual(await send(ups(id)), { action: "allow" });
    write("first");
    await writeFile(join(harness.workspace, "index.ts"), "first\n");
    const first = await observationBundle(await send(stop(id)));
    assert.deepEqual(first.evidence.events.map((event) => event.summary), ["first call", "first result"]);
    // The block continues the same turn; a message queued into it re-submits the
    // same prompt identity and joins the open continuation.
    assert.deepEqual(await send(ups(id, "queued into the correction")), { action: "allow" });
    write("correction");
    await writeFile(join(harness.workspace, "index.ts"), "corrected\n");
    const second = await observationBundle(await send({ ...stop(id), stopHookActive: true }), "0002");
    assert.deepEqual(second.evidence.events.filter((event) => event.exchangeSequence === 2).map((event) => event.summary),
      ["correction call", "correction result"]);
    assert.deepEqual(second.evidence.toolObservabilityNotes, []);
  } finally {
    await harness.dispose();
  }
});

test("#961: a same-id Claude prompt after its turn ended takes the ordinary disclosed cut", async () => {
  const harness = await createHarness({ backend: "claude", git: false });
  const { coordinator } = harness;
  const id = "ended-replay";
  const send = (request: NativeReviewRequest) =>
    coordinator.onReviewRequest(observationCut("claude", request, "root"), newAbortSignal().signal, true);
  try {
    await harness.setMode("needs_changes");
    assert.deepEqual(await send(ups(id)), { action: "allow" });
    // No qualifying activity: the Stop allows and the turn ends unreviewed.
    assert.equal((await send(stop(id))).action, "allow");
    // The ended turn's identity arrives again: it owns no open interval, so
    // nothing is revived and the gap is disclosed instead of attributed.
    assert.deepEqual(await send(ups(id, "replayed")), { action: "allow" });
    coordinator.noteToolObservation(observation(id, "root", "after-replay", "after-replay"));
    coordinator.noteToolActivity(id, { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "replayed\n");
    const { evidence } = await observationBundle(await send(stop(id)));
    assert.deepEqual(evidence.events, []);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /does not establish that no tools ran/);
  } finally {
    await harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// #316 under #754: the native same-pass decision from existing evidence only.
// ---------------------------------------------------------------------------

type PassEdge = NativeReviewToolObservation["call"];

/** One edge projected exactly as a native relay projects it. */
function passEdge(adapter: string, toolName: string, toolId: string, stage: "start" | "end", payload: unknown, isError?: boolean): PassEdge {
  return projectObservedToolEvidence({
    toolName, adapter, observationId: toolId, stage,
    ...(stage === "start" ? { toolInput: payload as Record<string, unknown> } : { result: payload, isError: isError === true }),
  }).event;
}

function claudeTool(sessionId: string, toolId: string, toolName: string, input: Record<string, unknown>,
  output: unknown, options: { isError?: boolean; incomplete?: boolean } = {}): NativeReviewToolObservation {
  return {
    sessionId, turnId: "root", toolId,
    call: passEdge("claude-cli", toolName, toolId, "start", input),
    result: passEdge("claude-cli", toolName, toolId, "end", output, options.isError),
    ...(options.incomplete === true ? { incomplete: true } : {}),
  };
}

function codexFileChange(sessionId: string, toolId: string, files: readonly string[], status: string): NativeReviewToolObservation {
  return {
    sessionId, turnId: "root", toolId,
    call: passEdge("codex-tui", "write", toolId, "start", files.length === 0 ? undefined : { files }),
    result: passEdge("codex-tui", "write", toolId, "end", { status, changes: files.map((path) => ({ path, kind: "update" })) },
      status === "failed"),
  };
}

for (const primaryToolOnly of [false, true]) test(`#316: a same-pass write needs its own admitted evidence (Tools only: ${primaryToolOnly})`, async () => {
  const harness = await createHarness({ backend: "claude", git: false });
  harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly } } };
  const { coordinator, workspace } = harness;
  const outside = join(dirname(workspace), "outside-target.ts");
  const write = (content: string) => ({ file_path: "index.ts", content });
  type Case = {
    readonly name: string;
    readonly expected: boolean;
    readonly drift?: boolean;
    readonly observe: (id: string) => readonly NativeReviewToolObservation[];
  };
  const cases: readonly Case[] = [
    { name: "a complete no-op cannot supply a pair for an unpaired write", expected: true,
      observe: (id) => [
        claudeTool(id, "w-noop", "Write", write("a\n"), { type: "update", contentUnchanged: true, filePath: "index.ts", structuredPatch: [] }),
        { sessionId: id, turnId: "root", toolId: "w-unpaired",
          call: passEdge("claude-cli", "Write", "w-unpaired", "start", write("b\n")), incomplete: true },
      ] },
    { name: "unknown-outcome write call only, path-free", expected: true,
      observe: (id) => [{ sessionId: id, turnId: "root", toolId: "w-call-only",
        call: { phase: "tool_call", toolName: "Write", adapter: "claude-cli", observationId: "w-call-only",
          summary: "(no input captured)", candidatePaths: [], riskSignals: [] },
        incomplete: true }] },
    { name: "actual change reported by a returned patch", expected: true,
      observe: (id) => [claudeTool(id, "w-changed", "Write", write("b\n"), { type: "update", filePath: "index.ts", content: "b\n",
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }] })] },
    { name: "created file (an empty patch is not an unchanged update)", expected: true,
      observe: (id) => [claudeTool(id, "w-create", "Write", { file_path: "new.ts", content: "n\n" },
        { type: "create", filePath: "new.ts", content: "n\n", structuredPatch: [] })] },
    { name: "empty patch without a comparison", expected: true,
      observe: id => [claudeTool(id, "w-no-diff", "Write", write("b\n"),
        { type: "update", filePath: "index.ts", content: "b\n", structuredPatch: [] })] },
    { name: "changed text with omitted diff", expected: true,
      observe: id => [claudeTool(id, "w-different", "Write", write("b\n"),
        { type: "update", filePath: "index.ts", content: "b\n", contentUnchanged: false, structuredPatch: [] })] },
    { name: "proved identical rewrite", expected: false,
      observe: (id) => [claudeTool(id, "w-same", "Write", write("a\n"), { type: "update", contentUnchanged: true, filePath: "index.ts", content: "a\n", structuredPatch: [] })] },
    { name: "proved identical rewrite with a sibling read and workspace drift", expected: false, drift: true,
      observe: (id) => [
        claudeTool(id, "w-same-sib", "Write", write("a\n"), { type: "update", contentUnchanged: true, filePath: "index.ts", content: "a\n", structuredPatch: [] }),
        claudeTool(id, "r-sib", "Read", { file_path: "index.ts" }, { type: "text", file: { filePath: "index.ts", content: "a\n" } }),
      ] },
    { name: "an incomplete observation cannot prove an identical rewrite", expected: true,
      observe: (id) => [claudeTool(id, "w-same-partial", "Write", write("a\n"),
        { type: "update", contentUnchanged: true, filePath: "index.ts", content: "a\n", structuredPatch: [] }, { incomplete: true })] },
    { name: "failed edit with confirmed unchanged text", expected: false,
      observe: (id) => [claudeTool(id, "e-noop", "Edit", { file_path: "index.ts" },
        { filePath: "index.ts", oldString: "a", newString: "a" }, { isError: true })] },
    { name: "direct edit error alone does not prove unchanged content", expected: true,
      observe: (id) => [claudeTool(id, "e-failed", "Edit", { file_path: "index.ts", old_string: "x", new_string: "y" },
        "String to replace not found in file.", { isError: true })] },
    { name: "redacted equal before/after text proves nothing", expected: true,
      observe: (id) => [claudeTool(id, "e-redacted", "Edit", { file_path: "index.ts", old_string: "token=one", new_string: "token=two" },
        { filePath: "index.ts", oldString: "password=[REDACTED]", newString: "password=[REDACTED]" })] },
    { name: "observed outside write even when proved identical", expected: true,
      observe: (id) => [claudeTool(id, "w-outside", "Write", { file_path: outside, content: "o\n" },
        { type: "update", contentUnchanged: true, filePath: outside, content: "o\n", structuredPatch: [] })] },
    { name: "Codex fileChange with paths and status only", expected: true,
      observe: (id) => [codexFileChange(id, "c-done", ["index.ts"], "completed")] },
    { name: "Codex fileChange status alone never proves a no-op", expected: true,
      observe: (id) => [codexFileChange(id, "c-failed", ["index.ts"], "failed")] },
    { name: "read alone with workspace drift", expected: false, drift: true,
      observe: (id) => [claudeTool(id, "r-only", "Read", { file_path: "index.ts" }, { type: "text", file: { filePath: "index.ts", content: "a\n" } })] },
    { name: "unknown command with workspace drift", expected: false, drift: true,
      observe: (id) => [claudeTool(id, "b-unknown", "Bash", { command: "./tool --sync" }, "stdout:\nok")] },
    { name: "status-only identity edge with workspace drift", expected: false, drift: true,
      observe: (id) => [{ sessionId: id, turnId: "root", toolId: "s-only", result: claudeReviewIdentityEvidence("Write", "s-only", false), incomplete: true }] },
    { name: "no observation at all with workspace drift", expected: false, drift: true, observe: () => [] },
  ];
  try {
    await harness.setMode("pass");
    for (const [index, item] of cases.entries()) {
      const id = `same-pass-${index}`;
      const send = (request: NativeReviewRequest) =>
        coordinator.onReviewRequest(observationCut("claude", request, "root"), newAbortSignal().signal, true);
      await writeFile(join(workspace, "index.ts"), "a\n");
      assert.equal((await send(ups(id))).action, "allow", item.name);
      coordinator.noteToolObservation(observation(id, "root", `first-${index}`, "first"));
      coordinator.noteToolActivity(id, { toolName: "Write" });
      await writeFile(join(workspace, "index.ts"), `first ${index}\n`);
      const passed = await send(stop(id));
      assert.equal(passed.action, "block", `${item.name}: the first turn passes and arms its response`);

      for (const observed of item.observe(id)) coordinator.noteToolObservation(observed);
      coordinator.noteToolActivity(id, { toolName: "Write" });
      if (item.drift === true) await writeFile(join(workspace, "index.ts"), `drift ${index}\n`);
      const response = await send({ ...stop(id, "Confirmed."), stopHookActive: true });
      assert.equal(response.action, item.expected ? "block" : "allow", item.name);
    }
  } finally {
    await harness.dispose();
  }
});

test("#316: a route without structured capture never supplies a same-pass observation", async () => {
  const harness = await createHarness();
  try {
    await harness.setMode("pass");
    await harness.coordinator.onReviewRequest(ups("same-pass-unstructured"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("same-pass-unstructured", { toolName: "Write" });
    assert.equal((await harness.coordinator.onReviewRequest(stop("same-pass-unstructured"), newAbortSignal().signal)).action, "block");
    harness.coordinator.noteToolActivity("same-pass-unstructured", { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "drift\n", "utf8");
    const confirmation = { ...stop("same-pass-unstructured"), stopHookActive: true };
    assert.equal((await harness.coordinator.onReviewRequest(confirmation, newAbortSignal().signal)).action, "allow");
  } finally {
    await harness.dispose();
  }
});

test("#1260: identity-only edges and captured payload are both retained past 200 events", async () => {
  const harness = await createHarness({ backend: "claude", git: false });
  const { coordinator } = harness;
  const id = "identity-budget";
  const send = (request: NativeReviewRequest) =>
    coordinator.onReviewRequest(observationCut("claude", request, "root"), newAbortSignal().signal, true);
  const named = (toolId: string): NativeReviewToolObservation => ({
    sessionId: id, turnId: "root", toolId, incomplete: true,
    result: claudeReviewIdentityEvidence("ToolSearch", toolId, false),
  });
  try {
    await harness.setMode("needs_changes");
    assert.deepEqual(await send(ups(id)), { action: "allow" });
    for (let index = 0; index < 240; index += 1) coordinator.noteToolObservation(named(`toolu_n${index}`));
    coordinator.noteToolObservation(observation(id, "root", "payload", "payload"));
    coordinator.noteToolActivity(id, { toolName: "Write" });
    coordinator.noteToolObservation(named("toolu_late"));
    await writeFile(join(harness.workspace, "index.ts"), "after\n");
    const { evidence } = await observationBundle(await send(stop(id)));
    assert.deepEqual(evidence.events.map((event) => event.observationId ?? event.summary),
      [...Array.from({ length: 240 }, (_, index) => `toolu_n${index}`), "payload call", "payload result", "toolu_late"]);
    assert.equal(evidence.toolObservationsTruncated, false);
    assert.doesNotMatch(evidence.toolObservabilityNotes.join("\n"), /were omitted/);
  } finally {
    await harness.dispose();
  }
});

test("#1260: a correction keeps every identity and payload an earlier exchange retained", async () => {
  const harness = await createHarness({ backend: "claude", git: false });
  const { coordinator } = harness;
  const id = "two-pass-budget";
  const send = (request: NativeReviewRequest) =>
    coordinator.onReviewRequest(observationCut("claude", request, "root"), newAbortSignal().signal, true);
  const named = (toolId: string): NativeReviewToolObservation => ({
    sessionId: id, turnId: "root", toolId, incomplete: true,
    result: claudeReviewIdentityEvidence("ToolSearch", toolId, false),
  });
  try {
    await harness.setMode("needs_changes");
    assert.deepEqual(await send(ups(id)), { action: "allow" });
    coordinator.noteToolObservation(observation(id, "root", "toolu_original", "original"));
    coordinator.noteToolActivity(id, { toolName: "Write" });
    for (let index = 0; index < 240; index += 1) coordinator.noteToolObservation(named(`toolu_n${index}`));
    await writeFile(join(harness.workspace, "index.ts"), "first\n");
    const first = await observationBundle(await send(stop(id)));
    assert.equal(first.evidence.events.length, 242);

    coordinator.noteToolObservation(observation(id, "root", "toolu_correction", "correction"));
    coordinator.noteToolActivity(id, { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "corrected\n");
    const second = await observationBundle(await send({ ...stop(id), stopHookActive: true }), "0002");
    assert.deepEqual(second.evidence.events.slice(0, 242), first.evidence.events);
    assert.deepEqual(second.evidence.events.slice(242).map((event) => [event.exchangeSequence, event.summary]),
      [[2, "correction call"], [2, "correction result"]]);
    assert.equal(second.evidence.toolObservationsTruncated, false);
    assert.doesNotMatch(second.evidence.toolObservabilityNotes.join("\n"), /were omitted/);
  } finally {
    await harness.dispose();
  }
});

test("#961: a first-seen identity-only result after a Stop block is not attributed to the correction", async () => {
  const harness = await createHarness({ backend: "claude", git: false });
  const { coordinator } = harness;
  const id = "response-tail";
  const send = (request: NativeReviewRequest) =>
    coordinator.onReviewRequest(observationCut("claude", request, "root"), newAbortSignal().signal, true);
  try {
    await harness.setMode("needs_changes");
    assert.deepEqual(await send(ups(id)), { action: "allow" });
    coordinator.noteToolObservation(observation(id, "root", "toolu_first", "first"));
    coordinator.noteToolActivity(id, { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "first\n");
    await observationBundle(await send(stop(id)));
    // A late uncaptured result with no start evidence: it may be the prior exchange's tail.
    coordinator.noteToolObservation({
      sessionId: id, turnId: "root", toolId: "toolu_tail", incomplete: true,
      result: claudeReviewIdentityEvidence("mcp__probe_echo__Echo", "toolu_tail", false),
    });
    coordinator.noteToolObservation(observation(id, "root", "toolu_correction", "correction"));
    coordinator.noteToolActivity(id, { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "corrected\n");
    const second = await observationBundle(await send({ ...stop(id), stopHookActive: true }), "0002");
    assert.equal(second.evidence.events.filter((event) => event.observationId === "toolu_tail").length, 0);
    assert.deepEqual(second.evidence.events.filter((event) => event.exchangeSequence === 2).map((event) => event.summary),
      ["correction call", "correction result"]);
    assert.match(second.evidence.toolObservabilityNotes.join("\n"), /Some observations were incomplete/, "the withheld result is disclosed");
  } finally {
    await harness.dispose();
  }
});

test("#1260: a long session's early failure and later passing correction are both retained across passes", async () => {
  const harness = await createHarness({ backend: "claude", git: false });
  const { coordinator } = harness;
  const id = "full-tools-ledger";
  const send = (request: NativeReviewRequest) =>
    coordinator.onReviewRequest(observationCut("claude", request, "root"), newAbortSignal().signal, true);
  const check = (toolId: string, isError: boolean): NativeReviewToolObservation => {
    const { call, result, ...rest } = observation(id, "root", toolId, toolId);
    return { ...rest, call: call!, result: { ...result!, isError } };
  };
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
    await harness.setMode("needs_changes");
    await send(ups(id));
    coordinator.noteToolObservation(check("failed-check", true));
    for (let i = 1; i < 122; i++) coordinator.noteToolObservation(observation(id, "root", `original-${i}`, `original-${i}`));
    coordinator.noteToolActivity(id, { toolName: "Write" });
    const first = await observationBundle(await send(stop(id)));
    const originPath = join(first.root, "exchanges", "0001", "tool-events.json");
    const origin = await readText(originPath);
    assert.equal(first.evidence.events.length, 244);

    // The second pass alone also exceeds the old limit.
    coordinator.noteToolObservation(observation(id, "root", "original-1", "old replay"));
    for (let i = 0; i < 122; i++) coordinator.noteToolObservation(observation(id, "root", `second-${i}`, `second-${i}`));
    coordinator.noteToolActivity(id, { toolName: "Write" });
    const second = await observationBundle(await send({ ...stop(id), stopHookActive: true }), "0002");
    assert.equal(second.evidence.events.length, 488);

    await harness.setMode("pass");
    coordinator.noteToolObservation(observation(id, "root", "second-0", "old replay"));
    coordinator.noteToolObservation(observation(id, "root", "correction", "correction"));
    coordinator.noteToolObservation(check("passed-check", false));
    coordinator.noteToolActivity(id, { toolName: "Write" });
    const third = await observationBundle(await send({ ...stop(id), stopHookActive: true }), "0003");
    await assertToolMethodBundle(third.invocation, "tool-only");
    const { events } = third.evidence;
    assert.deepEqual(events.slice(0, 488), second.evidence.events);
    assert.deepEqual(events.slice(488).map(({ exchangeSequence, summary }) => [exchangeSequence, summary]), [
      [3, "correction call"], [3, "correction result"], [3, "passed-check call"], [3, "passed-check result"],
    ]);
    assert.deepEqual(events.map(({ sequence }) => sequence),
      Array.from({ length: 492 }, (_, index) => index + 1), "no operation is lost or attributed twice");
    assert.deepEqual([events[1], events.at(-1)].map((event) => [event?.summary, event?.isError]),
      [["failed-check result", true], ["passed-check result", false]]);
    assert.equal(third.evidence.toolObservationsTruncated, false);
    assert.doesNotMatch(third.evidence.toolObservabilityNotes.join("\n"), /were omitted/);
    assert.equal(await readText(originPath), origin);
    assert.deepEqual(readReviewerEvidence(first.invocation), first.evidence);
    assert.equal(await harness.calls(), 3);
  } finally {
    await harness.dispose();
  }
});

for (const failurePoint of ["arm", "settlement"] as const) {
  test(`#772 phase 2: ${failurePoint} fallback preserves the correction mode and latches only subsequent eligible windows`, async () => {
    const harness = await createHarness({ backend: "codex", git: false });
    const { coordinator } = harness;
    const id = "captured-fallback";
    const scope = "first";
    const send = (request: NativeReviewRequest, turnId = scope) =>
      coordinator.onReviewRequest(observationCut("codex", request, turnId), newAbortSignal().signal, true);
    const write = (turnId: string, label: string) => {
      coordinator.noteToolObservation(observation(id, turnId, label, label));
      coordinator.noteToolActivity(id, { toolName: "Write" });
    };
    let undo: (() => Promise<void>) | undefined;
    try {
      await harness.setMode("needs_changes");
      if (failurePoint === "arm") undo = await breakCapture(harness);
      const armed = await send(ups(id));
      if (failurePoint === "arm") {
        assert.match(armed.userMessage ?? "", /baseline capture failed \(raw_checkpoint_failed\).*rest of this session/);
        assert.deepEqual(await harness.records(), []);
      } else {
        assert.deepEqual(armed, { action: "allow" });
        assert.equal((await harness.records()).length, 1);
        undo = await breakCapture(harness);
      }
      write(scope, "initial write");
      const blocked = await send(stop(id));
      const first = await observationBundle(blocked);
      const metadata = await assertToolMethodBundle(first.invocation, "tool-only-fallback");
      assert.match(metadata.evidenceCoverageNotice, new RegExp(`${failurePoint === "arm" ? "checkpoint_capture" : "settlement_capture"}: raw_checkpoint_failed`));
      assert.match(JSON.stringify(first.evidence.events), /initial write result/);
      assert.match(blocked.userMessage ?? "", /changes requested/);
      if (failurePoint === "settlement") assert.match(blocked.userMessage ?? "", /rest of this session/);
      assert.doesNotMatch(`${armed.userMessage} ${blocked.userMessage}`, /\/review-clear/);
      await undo?.();
      undo = undefined;

      await harness.setMode("pass");
      const latchedConfig = harness.config;
      harness.config = { ...latchedConfig, review: { ...latchedConfig.review!, evidence: { snapshotFailureFallback: false } } };
      // Review only the delivered same-turn correction, with no workspace delta.
      write(scope, "correction write");
      const response = { ...stop(id), stopHookActive: true };
      const corrected = await observationBundle(await send(response), "0002");
      await assertToolMethodBundle(corrected.invocation, "tool-only-fallback");
      assert.deepEqual(corrected.evidence.events.map(({ exchangeSequence, summary }) => [exchangeSequence, summary]), [
        [1, "initial write call"], [1, "initial write result"], [2, "correction write call"], [2, "correction write result"],
      ]);
      assert.deepEqual(await send(response), { action: "allow" });
      assert.deepEqual(await harness.records(), []);

      harness.config = latchedConfig;
      assert.deepEqual(await send(ups(id), "next"), { action: "allow" });
      assert.deepEqual(await harness.records(), [], "the conversation latch skips the now-healthy snapshot");
      write("next", "next window write");
      await assertToolMethodBundle((await observationBundle(await send(stop(id), "next"))).invocation, "tool-only-fallback");
      assert.deepEqual(await send(response, "next"), { action: "allow" });
      harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
      assert.deepEqual(await send(ups(id), "off"), { action: "allow" });
      assert.equal((await harness.records()).length, 1, "fallback Off ignores the previous session latch");
      assert.equal(await harness.calls(), 3);
    } finally {
      await undo?.();
      await harness.dispose();
    }
  });
}

for (const failure of ["rejection", "record publication"] as const) {
  for (const fallback of [true, false]) {
    test(`#772 phase 2: initial ${failure} uses the shared capture warning and fallback ${fallback ? "On" : "Off"}`, async (t) => {
      const harness = await createHarness({ backend: "claude", git: false });
      const id = "initial-capture-failure";
      const send = (request: NativeReviewRequest) => harness.coordinator.onReviewRequest(
        observationCut("claude", request, "root"), newAbortSignal().signal, true);
      const reject = new Error("fixture initial capture failure");
      try {
        harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: fallback } } };
        const renameFile = fs.promises.rename;
        let injectedRenames = 0;
        if (failure === "rejection") {
          t.mock.method(reviewCheckpoint, "captureReviewCheckpoint", async () => { throw reject; });
        } else {
          // The raw store publishes under the canonical agent directory, even when tmpdir() uses a Darwin alias.
          const ownedAgentPrefix = `${await fs.promises.realpath(harness.agentDir)}${sep}`;
          t.mock.method(fs.promises, "rename", async (...args: Parameters<typeof renameFile>) => {
            const destination = String(args[1]);
            if (destination.startsWith(ownedAgentPrefix) && basename(destination) === "record.json") {
              injectedRenames++;
              throw reject;
            }
            return await renameFile(...args);
          });
        }
        const armed = await send(ups(id));
        assert.equal(armed.action, "allow");
        assert.match(armed.userMessage ?? "", new RegExp(`baseline capture failed \\(${failure === "rejection" ? "rejected" : "raw_checkpoint_failed"}\\).*fixture initial capture failure`));
        assert.deepEqual(await harness.records(), [], "no descriptor from the failed capture remains trusted");
        harness.coordinator.noteToolObservation(observation(id, "root", "write", "reviewable write"));
        harness.coordinator.noteToolActivity(id, { toolName: "Write" });
        const done = await send(stop(id));
        if (failure === "record publication") {
          assert.equal(injectedRenames, 1, "expected exactly one owned record publication failure");
        }
        if (fallback) {
          assert.match(armed.userMessage ?? "", /Tools only \(snapshot-failure fallback\).*rest of this session/);
          const bundle = await observationBundle(done);
          await assertToolMethodBundle(bundle.invocation, "tool-only-fallback");
          assert.equal(await harness.calls(), 1);
        } else {
          assert.match(armed.userMessage ?? "", /Review disabled for this turn.*fallback is Off/);
          assert.deepEqual(done, { action: "allow" });
          assert.equal(await harness.calls(), 0);
        }
      } finally {
        await harness.dispose();
      }
    });
  }
}

// ---------------------------------------------------------------------------
// #1215: an explicit Primary evidence-method change applies to the open window.
// ---------------------------------------------------------------------------

const METHOD_RESET = /WARNING: Primary evidence method changed: Tools \+ workspace changes → Tools only\. CURRENT Primary collected evidence was RESET; outstanding reviewer findings, correction requirements and pending deliveries remain in force/g;
const METHOD_REBASE = /Primary evidence method changed: Tools only → Tools \+ workspace changes\. Existing tool evidence was retained and a NEW snapshot baseline established/g;
const occurrences = (messages: readonly (string | undefined)[], pattern: RegExp): number =>
  (messages.join("\n").match(pattern) ?? []).length;

function selectEvidence(harness: Harness, evidence: NonNullable<ReviewGateConfig["review"]>["evidence"]): void {
  harness.config = { ...harness.config, review: { ...harness.config.review!, evidence } };
}

async function saveEvidenceSettings(harness: Harness): Promise<readonly string[]> {
  return harness.coordinator.onEvidenceSettingsSaved(harness.config);
}

const eventCalls = (evidence: EvidenceBundle): string[] =>
  evidence.events.filter(({ phase }) => phase === "tool_call").map(({ summary }) => summary);
const changedPaths = async (invocation: string): Promise<string[]> =>
  (JSON.parse(await readText(join(invocation, "changed-files.json"))) as { path: string }[]).map(({ path }) => path).sort();

for (const backend of ["claude", "codex"] as const) {
  const sender = (harness: Harness) => (request: NativeReviewRequest, turnId = "root") =>
    harness.coordinator.onReviewRequest(observationCut(backend, request, turnId), newAbortSignal().signal, true);
  const correctionStop = (id: string) => ({ ...stop(id), stopHookActive: true });

  /** One reviewed turn with an outstanding finding, and a correction that has already reported work. */
  async function openCorrection(harness: Harness, id: string) {
    const send = sender(harness);
    await harness.setMode("needs_changes");
    assert.deepEqual(await send(ups(id)), { action: "allow" });
    reportWrite(harness, id, "root", "initial");
    await writeFile(join(harness.workspace, "initial.ts"), "initial\n", "utf8");
    const blocked = await send(stop(id));
    assert.match(blocked.userMessage ?? "", /changes requested/);
    const first = await observationBundle(blocked);
    assert.deepEqual(eventCalls(first.evidence), ["initial call"]);
    reportWrite(harness, id, "root", "before change");
    await writeFile(join(harness.workspace, "before-change.ts"), "before change\n", "utf8");
    return { send, first, firstEvidence: await readText(join(first.invocation, "evidence.json")) };
  }

  /** The next assessment continues the same window: its direction, finding, numbering and prior artifacts. */
  async function assertSameWindow(opened: Pick<Awaited<ReturnType<typeof openCorrection>>, "first" | "firstEvidence">,
    next: Awaited<ReturnType<typeof observationBundle>>) {
    assert.equal(next.root, opened.first.root, "no new review window was needed");
    const request = await readText(join(next.invocation, "request.md"));
    assert.match(request, /Review window: 1\n/);
    assert.match(request, /add a retry to upload\(\)/, "the accepted direction is kept");
    assert.match(request, /Review [12] \(automatic; needs_changes;/, "the review history is kept");
    assert.match(request, /blocking index\.ts: missing test add coverage/, "the outstanding finding is kept");
    assert.equal(await readText(join(opened.first.invocation, "evidence.json")), opened.firstEvidence, "a finished review is never rewritten");
  }

  for (const detectedBy of ["host save", "next prompt"] as const) {
    /** Apply the change already written to the live configuration, returning its user notices and the turn that continues. */
    const apply = async (harness: Harness, id: string, send: ReturnType<typeof sender>) => {
      if (detectedBy === "host save") return { notices: await saveEvidenceSettings(harness), turn: "root", stopping: correctionStop(id) };
      const prompted = await send(ups(id, "continue the correction"), "next");
      assert.equal(prompted.action, "allow");
      assert.equal(prompted.reason, undefined, "the notice is for the user only");
      return { notices: [prompted.userMessage ?? ""], turn: "next", stopping: stop(id) };
    };

    test(`#1215 ${backend}: a change to Tools only (${detectedBy}) resets the open correction's evidence and keeps its obligations`, async () => {
      const harness = await createHarness({ backend, git: false });
      const id = "method-reset";
      try {
        harness.config = { ...harness.config, maxCorrectionCycles: 1 };
        const opened = await openCorrection(harness, id);
        const { send } = opened;
        selectEvidence(harness, { primaryToolOnly: true });
        const { notices, turn, stopping } = await apply(harness, id, send);
        assert.equal(occurrences(notices, METHOD_RESET), 1, "the reset is disclosed when it applies");
        assert.equal(await harness.calls(), 1, "changing the method starts no reviewer");

        // Work after the change belongs to the same window and is still observed.
        reportWrite(harness, id, turn, "after change");
        const corrected = await send(stopping, turn);
        assert.equal(await harness.calls(), 2);
        const second = await observationBundle(corrected, "0002");
        await assertToolMethodBundle(second.invocation, "tool-only");
        assert.deepEqual(second.evidence.events.map(({ summary }) => summary), ["after change call", "after change result"],
          "neither the reviewed nor the unreviewed earlier evidence survives the reset");
        await assertSameWindow(opened, second);
        assert.match(corrected.userMessage ?? "", /automatic correction cap reached/, "the spent correction budget is kept");
        assert.equal(occurrences([corrected.userMessage, corrected.reason], METHOD_RESET), 0, "the change is disclosed once, never to the model");
        if (detectedBy === "host save") assert.deepEqual(await saveEvidenceSettings(harness), [], "an unchanged save transitions nothing");
      } finally {
        await harness.dispose();
      }
      assert.deepEqual(await harness.records(), [], "the replaced snapshot stays owned until it is released");
    });

    test(`#1215 ${backend}: a change to workspace snapshots (${detectedBy}) keeps tool observations and covers later work only`, async () => {
      const harness = await createHarness({ backend, git: false });
      const id = "method-rebase";
      try {
        selectEvidence(harness, { primaryToolOnly: true });
        const opened = await openCorrection(harness, id);
        const { send } = opened;
        await assertToolMethodBundle(opened.first.invocation, "tool-only");
        assert.deepEqual(await harness.records(), []);

        selectEvidence(harness, { primaryToolOnly: false });
        const { notices, turn, stopping } = await apply(harness, id, send);
        assert.equal(occurrences(notices, METHOD_REBASE), 1);
        assert.equal(occurrences(notices, METHOD_RESET), 0);
        assert.equal((await harness.records()).length, 1, "the new basis is captured when the change applies");
        assert.equal(await harness.calls(), 1);

        reportWrite(harness, id, turn, "after change");
        await writeFile(join(harness.workspace, "after-change.ts"), "after change\n", "utf8");
        const corrected = await send(stopping, turn);
        assert.equal(await harness.calls(), 2);
        const second = await observationBundle(corrected, "0002");
        const metadata = JSON.parse(await readText(join(second.invocation, "metadata.json")));
        assert.equal(metadata.evidenceMethod, "snapshot");
        assert.equal(metadata.evidenceCoverageNotice, TOOL_ONLY_HISTORY_NOTICE, "no retrospective snapshot coverage is claimed");
        assert.deepEqual(await changedPaths(second.invocation), ["after-change.ts"]);
        assert.doesNotMatch(await readText(join(second.invocation, "patch.diff")), /initial\.ts|before-change\.ts/);
        assert.deepEqual(eventCalls(second.evidence), ["initial call", "before change call", "after change call"]);
        await assertSameWindow(opened, second);
        assert.equal(occurrences([corrected.userMessage, corrected.reason], METHOD_REBASE), 0);
      } finally {
        await harness.dispose();
      }
      assert.deepEqual(await harness.records(), []);
    });
  }

  test(`#1215 ${backend}: a Stop that first sees an outside change to Tools only never reviews the reset evidence`, async () => {
    const harness = await createHarness({ backend, git: false });
    const id = "stop-detects-change";
    try {
      const opened = await openCorrection(harness, id);
      const { send } = opened;
      selectEvidence(harness, { primaryToolOnly: true });
      const detected = await send(correctionStop(id));
      assert.equal(occurrences([detected.userMessage], METHOD_RESET), 1);
      assert.equal(detected.action, "allow");
      assert.equal(await harness.calls(), 1, "nothing collected after the reset is left to assess");

      const prompted = await send(ups(id, "continue the correction"), "next");
      assert.equal(occurrences([prompted.userMessage], METHOD_RESET), 0, "one change is applied and disclosed once");
      reportWrite(harness, id, "next", "after change");
      const second = await observationBundle(await send(stop(id), "next"), "0002");
      await assertToolMethodBundle(second.invocation, "tool-only");
      assert.deepEqual(eventCalls(second.evidence), ["after change call"]);
      await assertSameWindow(opened, second);
    } finally {
      await harness.dispose();
    }
  });

  test(`#1215 ${backend}: cancelled rebase keeps the prompt as guidance`, async () => {
    const hold = captureHold();
    const harness = await createHarness({ backend, git: false, observeBaselineCapture: hold.seam });
    const id = "cancel-rebase";
    try {
      selectEvidence(harness, { primaryToolOnly: true });
      const send = sender(harness);
      await send(ups(id));
      reportWrite(harness, id, "root", "initial");
      selectEvidence(harness, { primaryToolOnly: false });
      hold.arm();
      const abort = newAbortSignal();
      const pending = harness.coordinator.onReviewRequest(observationCut(backend, ups(id, "also cap the retry"), "next"), abort.signal, true);
      await waitFor(() => hold.held() === 1);
      abort.abort();
      hold.release();
      await pending;
      await send(ups(id, "continue"), "later");
      reportWrite(harness, id, "later", "new");
      await writeFile(join(harness.workspace, "new.ts"), "new");
      const reviewed = await observationBundle(await send(stop(id), "later"));
      assert.match(await readText(join(reviewed.invocation, "request.md")), /also cap the retry/);
    } finally {
      hold.release();
      await harness.dispose();
    }
  });

  for (const revert of [false, true]) {
    test(`#1215 ${backend}: a running reviewer keeps its captured input (revert: ${revert})`, async (t) => {
      const harness = await createHarness({ backend, git: false });
      const id = "change-during-review";
      const send = sender(harness);
      const guard = hangGuard("a method change during a review");
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      // The real run stays unsettled until the save has been issued.
      const realRun = reviewCore.runReview;
      const mocked = t.mock.method(reviewCore, "runReview", async (input: ReviewRunInput) => {
        const output = await realRun(input);
        await held;
        return output;
      });
      try {
        await harness.setMode("needs_changes");
        await send(ups(id));
        reportWrite(harness, id, "root", "initial");
        await writeFile(join(harness.workspace, "initial.ts"), "initial\n", "utf8");
        const reviewing = send(stop(id));
        await waitFor(async () => await harness.calls() === 1);
        selectEvidence(harness, { primaryToolOnly: true });
        // The save may answer now or after the review: either way it is disclosed once.
        const saving = saveEvidenceSettings(harness).then((notices) => ({ notices }), (error: unknown) => ({ error }));
        if (revert) selectEvidence(harness, { primaryToolOnly: false });
        const reverted = revert ? saveEvidenceSettings(harness) : undefined;
        release();
        const blocked = await guard.watch(reviewing);
        const saved = await guard.watch(saving);
        if ("error" in saved) throw saved.error;
        if (reverted) {
          assert.deepEqual(await guard.watch(reverted), []);
          assert.deepEqual(saved.notices, []);
        }
        mocked.mock.restore();

        assert.match(blocked.userMessage ?? "", /changes requested/, "the running review still settles");
        const first = await observationBundle(blocked);
        const metadata = JSON.parse(await readText(join(first.invocation, "metadata.json")));
        assert.equal(metadata.evidenceMethod, "snapshot");
        assert.deepEqual(eventCalls(first.evidence), ["initial call"]);
        assert.deepEqual(await changedPaths(first.invocation), ["initial.ts"]);
        const firstEvidence = await readText(join(first.invocation, "evidence.json"));

        reportWrite(harness, id, "root", "after change");
        const corrected = await send(correctionStop(id));
        const second = await observationBundle(corrected, "0002");
        if (!revert) await assertToolMethodBundle(second.invocation, "tool-only");
        assert.deepEqual(eventCalls(second.evidence), revert ? ["initial call", "after change call"] : ["after change call"]);
        await assertSameWindow({ first, firstEvidence }, second);
        assert.equal(occurrences([...saved.notices, blocked.userMessage, corrected.userMessage], METHOD_RESET), revert ? 0 : 1);
        assert.equal(await harness.calls(), 2);
      } finally {
        release();
        guard.done();
        await harness.dispose();
      }
    });
  }

  test(`#1215 ${backend}: a superseded settings capture releases its checkpoint without changing the next conversation`, async () => {
    const hold = captureHold();
    const harness = await createHarness({ backend, git: false, observeBaselineCapture: hold.seam });
    const guard = hangGuard("superseding a settings capture");
    try {
      const send = sender(harness);
      selectEvidence(harness, { primaryToolOnly: true });
      await send(ups("original"));
      hold.arm();
      selectEvidence(harness, { primaryToolOnly: false });
      const saving = saveEvidenceSettings(harness).catch(() => []);
      await waitFor(() => hold.held() === 1);
      selectEvidence(harness, { primaryToolOnly: true });
      await guard.watch(send(ups("replacement")));
      assert.deepEqual(await guard.watch(saving), []);
      hold.release();
      await waitFor(async () => (await harness.records()).length === 0);
      reportWrite(harness, "replacement", "root", "replacement");
      const reviewed = await observationBundle(await send(stop("replacement")));
      await assertToolMethodBundle(reviewed.invocation, "tool-only");
      assert.deepEqual(eventCalls(reviewed.evidence), ["replacement call"]);
    } finally {
      hold.release();
      guard.done();
      await harness.dispose();
    }
  });

  for (const snapshotFailureFallback of [true, false]) {
    test(`#1215 ${backend}: failed prospective capture respects fallback ${snapshotFailureFallback}`, async () => {
      const harness = await createHarness({ backend, git: false });
      const id = "failed-rebase";
      let undo: (() => Promise<void>) | undefined;
      try {
        selectEvidence(harness, { primaryToolOnly: true });
        const send = sender(harness);
        await send(ups(id));
        reportWrite(harness, id, "root", "retained");
        undo = await breakCapture(harness);
        selectEvidence(harness, { primaryToolOnly: false, snapshotFailureFallback });
        const warning = (await saveEvidenceSettings(harness)).join("\n");
        assert.match(warning, snapshotFailureFallback ? /rest of this session/ : /fallback is Off/);
        assert.doesNotMatch(warning, /RESET|review-clear/);
        await undo();
        undo = undefined;
        assert.deepEqual(await saveEvidenceSettings(harness), []);
        const result = await send(stop(id));
        if (snapshotFailureFallback) {
          const reviewed = await observationBundle(result);
          await assertToolMethodBundle(reviewed.invocation, "tool-only-fallback");
          assert.deepEqual(eventCalls(reviewed.evidence), ["retained call"]);
        } else {
          assert.equal(result.action, "allow");
          assert.equal(await harness.calls(), 0);
          assert.match(result.userMessage ?? "", /not reviewed|disabled/i);
          await send(ups(id, "try again"), "next");
          reportWrite(harness, id, "next", "later");
          const retry = await observationBundle(await send(stop(id), "next"));
          assert.deepEqual(eventCalls(retry.evidence), ["retained call", "later call"]);
        }
      } finally {
        await undo?.();
        await harness.dispose();
      }
    });
  }

  test(`#1215 ${backend}: an automatic snapshot-failure fallback never resets the open correction's evidence`, async () => {
    const harness = await createHarness({ backend, git: false });
    const id = "fallback-is-not-a-change";
    let undo: (() => Promise<void>) | undefined;
    try {
      const opened = await openCorrection(harness, id);
      const { send } = opened;
      undo = await breakCapture(harness);
      const fallback = await send(correctionStop(id));
      const second = await observationBundle(fallback, "0002");
      await assertToolMethodBundle(second.invocation, "tool-only-fallback");
      assert.deepEqual(eventCalls(second.evidence), ["initial call", "before change call"]);
      await assertSameWindow(opened, second);
      assert.match(fallback.userMessage ?? "", /rest of this session/);
      await undo();
      undo = undefined;

      // Neither the next hook nor a save mistakes the session fallback for a selection.
      const prompted = await send(ups(id, "continue the correction"), "next");
      reportWrite(harness, id, "next", "after fallback");
      const later = await send(stop(id), "next");
      const third = await observationBundle(later, "0003");
      await assertToolMethodBundle(third.invocation, "tool-only-fallback");
      // A correction bundle shows the first and latest exchanges; the one between keeps its own record.
      assert.deepEqual(eventCalls(third.evidence), ["initial call", "before change call", "after fallback call"]);
      assert.match(await readText(join(third.root, "exchanges", "0002", "tool-events.json")), /before change result/);
      assert.equal(occurrences([fallback.userMessage, prompted.userMessage, later.userMessage], METHOD_RESET), 0);
      assert.deepEqual(await saveEvidenceSettings(harness), []);
    } finally {
      await undo?.();
      await harness.dispose();
    }
  });
}

// #1200: hosted native rows carry the configured capture deadline at the prompt
// and at Stop, and disclose an expired one under the shared fallback policy.
for (const backend of ["claude", "codex"] as const) {
  for (const point of ["prompt", "Stop"] as const) {
    for (const fallback of [true, false]) {
      test(`#1200 ${backend}: a ${point} capture timeout warns and honors fallback ${fallback ? "On" : "Off"}`, async (t) => {
        const harness = await createHarness({ backend, git: false });
        const id = "capture-timeout";
        const send = (request: NativeReviewRequest) => harness.coordinator.onReviewRequest(
          observationCut(backend, request, "root"), newAbortSignal().signal, true);
        const budgets: unknown[] = [];
        const expire = async (...args: unknown[]) => {
          budgets.push((args.at(-1) as { reviewCaptureTimeoutMs?: number }).reviewCaptureTimeoutMs);
          return { status: "failed" as const, reason: "raw_checkpoint_failed" as const, evidenceCaptureFailure: true as const,
            detail: "Review checkpoint capture timed out after 1234 ms." };
        };
        try {
          harness.config = { ...harness.config, reviewCaptureTimeoutMs: 1234,
            review: { ...harness.config.review!, evidence: { snapshotFailureFallback: fallback } } };
          const mocked = t.mock.method(reviewCheckpoint, point === "prompt" ? "captureReviewCheckpoint" : "captureReviewAfterCheckpoint", expire);
          const armed = await send(ups(id));
          await writeFile(join(harness.workspace, "added.ts"), "new\n", "utf8");
          harness.coordinator.noteToolObservation(observation(id, "root", "write", "reviewable write"));
          harness.coordinator.noteToolActivity(id, { toolName: "Write" });
          const done = await send(stop(id));
          assert.deepEqual(budgets, [1234]);
          const warned = point === "prompt" ? armed : done;
          assert.equal(armed.action, "allow");
          assert.match(warned.userMessage ?? "", /failed \(capture_timeout\): Review checkpoint capture timed out after 1234 ms/);
          assert.match(warned.userMessage ?? "", fallback ? /Tools only \(snapshot-failure fallback\).*rest of this session/s : /Review disabled.*fallback is Off/s);
          assert.equal(await harness.calls(), fallback ? 1 : 0);
          mocked.mock.restore();
          if (fallback) {
            await assertToolMethodBundle((await observationBundle(done)).invocation, "tool-only-fallback");
          } else if (point === "Stop") {
            // Off keeps the window: a later Stop retries against the same baseline.
            assert.match((await send(stop(id))).userMessage ?? "", /passed/);
            assert.equal(await harness.calls(), 1);
          }
        } finally { await harness.dispose(); }
      });
    }
  }
}

test("#772 phase 2: a cancelled exact prompt does not publish an initial capture failure or latch", async (t) => {
  const harness = await createHarness({ backend: "codex", git: false });
  const id = "cancel-capture-failure";
  const fence = newAbortSignal();
  const send = (request: NativeReviewRequest, turnId: string, scope: NativeReviewCaptureScope) =>
    harness.coordinator.onReviewRequest(observationCut("codex", request, turnId), newAbortSignal().signal, scope);
  try {
    const capture = t.mock.method(reviewCheckpoint, "captureReviewCheckpoint", async () => {
      fence.abort();
      throw new Error("capture rejection after scope loss");
    });
    const cancelled = await send(ups(id), "root", { signal: fence.signal, isLive: () => !fence.signal.aborted });
    assert.equal(cancelled.action, "allow");
    assert.match(cancelled.userMessage ?? "", /preparation was interrupted/, "the hook is still connected, so it hears why");
    assert.doesNotMatch(cancelled.userMessage ?? "", /capture|WARNING/, "but never an initial capture failure");
    capture.mock.restore();
    assert.deepEqual(await send(stop(id), "root", "unproved"), { action: "allow" });
    assert.deepEqual(await send(ups(id), "next", "provisional"), { action: "allow" });
    assert.equal((await harness.records()).length, 1, "a later prompt can still arm a checkpoint");
    assert.equal(await harness.calls(), 0);
  } finally { await harness.dispose(); }
});

// ---------------------------------------------------------------------------
// #1210: each hosted harness hands the shared run the same scoped facts. The
// shared run alone decides what they make eligible.
// ---------------------------------------------------------------------------

const turnOf = (observed: NativeReviewToolObservation, turnId = "root"): NativeReviewToolObservation => ({ ...observed, turnId });
/** A hosted harness's recognized write, optionally with its result lost. */
function hostedWrite(backend: "claude" | "codex", id: string, toolId: string, lostResult = false): NativeReviewToolObservation {
  const pair = backend === "claude"
    ? claudeTool(id, toolId, "Write", { file_path: "index.ts", content: "b\n" },
      { type: "update", filePath: "index.ts", content: "b\n", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }] })
    : codexFileChange(id, toolId, ["index.ts"], "completed");
  return lostResult ? { ...pair, result: undefined, incomplete: true } : pair;
}
/** A hosted harness's shell call with no recognized write. */
function hostedBash(backend: "claude" | "codex", id: string, toolId: string): NativeReviewToolObservation {
  const adapter = backend === "claude" ? "claude-cli" : "codex-tui";
  const toolName = backend === "claude" ? "Bash" : "bash";
  return { sessionId: id, turnId: "root", toolId,
    call: passEdge(adapter, toolName, toolId, "start", { command: "./tool --sync" }),
    result: passEdge(adapter, toolName, toolId, "end", backend === "claude" ? "stdout:\nok" : { status: "completed", exitCode: 0 }) };
}

for (const backend of ["claude", "codex"] as const) {
  test(`#1210 ${backend}: scoped facts reach the shared run without an eligibility decision`, async (t) => {
    const harness = await createHarness({ backend, git: false });
    const facts: Pick<ReviewRunInput, "nativeToolEvidence" | "qualifyingToolActivity">[] = [];
    t.mock.method(reviewCore, "runReview", async (input: ReviewRunInput): Promise<ReviewRunOutput> => {
      facts.push({ nativeToolEvidence: input.nativeToolEvidence, qualifyingToolActivity: input.qualifyingToolActivity });
      return { changed: false, changes: [], noReviewReason: "no_initial_changes", evidenceMethod: "snapshot" };
    });
    const none = { mutationAttempt: false, qualifyingObservation: false, qualifyingPassObservation: false };
    const attempt = { ...none, mutationAttempt: true, qualifyingPassObservation: true };
    const pair = { ...attempt, qualifyingObservation: true };
    const cases: readonly [string, (id: string) => readonly NativeReviewToolObservation[], boolean, unknown, (true | "unproved")?][] = [
      ["nothing", () => [], false, none],
      ["bare activity", () => [], true, none],
      ["an unrecognized command", (id) => [hostedBash(backend, id, "bash")], true, none],
      ["a result with no call", (id) => [{ ...hostedWrite(backend, id, "tail"), call: undefined }], true, none],
      ["another turn's write", (id) => [turnOf(hostedWrite(backend, id, "other"), "other-turn")], true, none],
      ["a write with its result lost", (id) => [hostedWrite(backend, id, "lost", true)], true, attempt],
      ["a lost result with no activity note", (id) => [hostedWrite(backend, id, "quiet", true)], false, attempt],
      ["a complete write", (id) => [hostedWrite(backend, id, "write")], true, pair],
      ["a write under an unproved scope", (id) => [hostedWrite(backend, id, "write")], true, none, "unproved"],
    ];
    try {
      for (const [index, [name, observe, active, expected, scope = true]] of cases.entries()) {
        const id = `facts-${index}`;
        const send = (request: NativeReviewRequest, captureScope: NativeReviewCaptureScope) =>
          harness.coordinator.onReviewRequest(observationCut(backend, request, "root"), newAbortSignal().signal, captureScope);
        await send(ups(id), true);
        for (const observed of observe(id)) harness.coordinator.noteToolObservation(observed);
        if (active) harness.coordinator.noteToolActivity(id, { toolName: "Bash" });
        await send(stop(id), scope);
        assert.deepEqual(facts.splice(0), [{ nativeToolEvidence: expected, qualifyingToolActivity: active }], name);
      }
    } finally {
      await harness.dispose();
    }
  });

  test(`#1210 ${backend}: a route without a capture scope conveys a recognized call for its first assessment only`, async (t) => {
    const harness = await createHarness({ backend, git: false });
    const facts: ReviewRunInput["nativeToolEvidence"][] = [];
    const realRun = reviewCore.runReview;
    t.mock.method(reviewCore, "runReview", async (input: ReviewRunInput) => {
      facts.push(input.nativeToolEvidence);
      return await realRun(input);
    });
    const id = "legacy-route";
    const send = (request: NativeReviewRequest) =>
      harness.coordinator.onReviewRequest(observationCut(backend, request, "root"), newAbortSignal().signal);
    try {
      await harness.setMode("needs_changes");
      await send(ups(id));
      harness.coordinator.noteToolObservation(hostedWrite(backend, id, "lost", true));
      harness.coordinator.noteToolActivity(id, { toolName: "Write" });
      await writeFile(join(harness.workspace, "index.ts"), "b\n");
      assert.equal((await send(stop(id))).action, "block");
      harness.coordinator.noteToolObservation(hostedWrite(backend, id, "fix", true));
      harness.coordinator.noteToolActivity(id, { toolName: "Write" });
      await writeFile(join(harness.workspace, "index.ts"), "c\n");
      assert.equal((await send({ ...stop(id), stopHookActive: true })).action, "block", "its corrections keep their existing checks");
      assert.deepEqual(facts, [
        { mutationAttempt: true, qualifyingObservation: false, qualifyingPassObservation: false },
        undefined,
      ], "the missing pair is never claimed");
    } finally {
      await harness.dispose();
    }
  });

  for (const method of ["Tools only", "prompt fallback", "Stop fallback", "snapshot"] as const) {
    test(`#1210 ${backend}: one observed write call with a lost result earns one ${method} review that discloses the gap`, async () => {
      const harness = await createHarness({ backend, git: false });
      const id = "lost-result";
      const send = (request: NativeReviewRequest) =>
        harness.coordinator.onReviewRequest(observationCut(backend, request, "root"), newAbortSignal().signal, true);
      let undo: (() => Promise<void>) | undefined;
      try {
        if (method === "Tools only") {
          harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
        }
        if (method === "prompt fallback") undo = await breakCapture(harness);
        await send(ups(id));
        if (method === "Stop fallback") undo = await breakCapture(harness);
        // No post-tool activity note arrives either: the call is all there is.
        harness.coordinator.noteToolObservation(hostedWrite(backend, id, "lost", true));
        await writeFile(join(harness.workspace, "index.ts"), "b\n");
        const { evidence, invocation } = await observationBundle(await send(stop(id)));
        assert.equal(await harness.calls(), 1);
        assert.deepEqual(evidence.events.map(({ phase }) => phase), ["tool_call"], "no result is invented");
        assert.match(evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
        if (method !== "snapshot") {
          await assertToolMethodBundle(invocation, method === "Tools only" ? "tool-only" : "tool-only-fallback");
          assert.match(await readText(join(invocation, "request.md")), /outcome is unknown; do not assume success/);
        }
      } finally {
        await undo?.();
        await harness.dispose();
      }
    });
  }

  for (const point of ["configured Tools only", "prompt", "Stop"] as const) {
    test(`#1210 ${backend}: chat, bare activity, and unrecognized calls earn no review (${point})`, async () => {
      const harness = await createHarness({ backend, git: false });
      try {
        if (point === "configured Tools only") {
          harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
        }
        for (const turn of ["chat", "bare activity", "unrecognized command"] as const) {
          const id = `no-work-${turn.replace(" ", "-")}`;
          const send = (request: NativeReviewRequest) =>
            harness.coordinator.onReviewRequest(observationCut(backend, request, "root"), newAbortSignal().signal, true);
          let undo: (() => Promise<void>) | undefined;
          try {
            if (point === "prompt") undo = await breakCapture(harness);
            const armed = await send(ups(id));
            if (point === "Stop") undo = await breakCapture(harness);
            if (turn === "unrecognized command") harness.coordinator.noteToolObservation(hostedBash(backend, id, "bash"));
            if (turn !== "chat") harness.coordinator.noteToolActivity(id, { toolName: "Bash" });
            const done = await send(stop(id));
            assert.equal(done.action, "allow", turn);
            assert.equal(await harness.calls(), 0, turn);
            assert.doesNotMatch(done.userMessage ?? "", /passed|reviewer failed|no configured reviewer/);
            if (point === "configured Tools only") assert.deepEqual(done, { action: "allow" }, `${turn} stays quiet`);
            else assert.match((point === "prompt" ? armed : done).userMessage ?? "", /\(raw_checkpoint_failed\)/, `${turn} still warns`);
          } finally {
            await undo?.();
          }
        }
      } finally {
        await harness.dispose();
      }
    });
  }

  test(`#1210 ${backend}: a snapshot delta still needs only reported activity`, async () => {
    const harness = await createHarness({ backend, git: false });
    try {
      for (const active of [false, true]) {
        const id = `delta-${active}`;
        const send = (request: NativeReviewRequest) =>
          harness.coordinator.onReviewRequest(observationCut(backend, request, "root"), newAbortSignal().signal, true);
        await send(ups(id));
        if (active) {
          harness.coordinator.noteToolObservation(hostedBash(backend, id, "bash"));
          harness.coordinator.noteToolActivity(id, { toolName: "Bash" });
        }
        await writeFile(join(harness.workspace, "index.ts"), `${id}\n`);
        assert.equal((await send(stop(id))).action, active ? "block" : "allow");
        assert.equal(await harness.calls(), active ? 1 : 0);
      }
    } finally {
      await harness.dispose();
    }
  });

  for (const method of ["Tools only", "snapshot"] as const) for (const interruption of ["cancelled", "deferred"] as const) {
    test(`#1210 ${backend}: a ${interruption} ${method} attempt survives a new chat-only prompt`, async () => {
      const harness = await createHarness({ backend, git: false });
      const id = "pending-attempt";
      const send = (request: NativeReviewRequest, turn: string, signal = newAbortSignal().signal) =>
        harness.coordinator.onReviewRequest(observationCut(backend, request, turn), signal, true);
      try {
        if (method === "Tools only") harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
        await send(ups(id), "root");
        // No activity callback, result or workspace delta can rescue a lost call.
        harness.coordinator.noteToolObservation(hostedWrite(backend, id, "pending", true));
        if (interruption === "deferred") harness.background = { state: "running", count: 1 };
        const cancel = newAbortSignal();
        const stopping = send(stop(id), "root", cancel.signal);
        if (interruption === "cancelled") cancel.abort();
        assert.equal((await stopping).action, "allow");
        assert.equal(await harness.calls(), 0);
        harness.background = { state: "idle" };
        await send(ups(id, "chat only"), "next");
        const { evidence } = await observationBundle(await send(stop(id), "next"));
        assert.deepEqual(evidence.events.map(event => [event.phase, event.exchangeSequence]), [["tool_call", 1]]);
        assert.equal(await harness.calls(), 1);
      } finally {
        await harness.dispose();
      }
    });
  }

  for (const method of ["Tools only", "prompt fallback", "snapshot"] as const) for (const lostResult of [false, true]) {
    test(`#1210 ${backend}: a missing reviewer leaves an eligible ${method} turn pending (${lostResult ? "lost result" : "complete pair"})`, async () => {
      const harness = await createHarness({ backend, git: false });
      const id = "missing-reviewer";
      const send = (request: NativeReviewRequest, turn = "root") =>
        harness.coordinator.onReviewRequest(observationCut(backend, request, turn), newAbortSignal().signal, true);
      const agents = harness.config.externalAgents;
      let undo: (() => Promise<void>) | undefined;
      try {
        const reviewer = (present: boolean) => {
          harness.config = { ...harness.config, externalAgents: present ? agents : {}, review: { ...harness.config.review!,
            primaryReviewers: [{ source: "external", id: present ? "fake" : "gone" }],
            ...(method === "Tools only" ? { evidence: { primaryToolOnly: true } } : {}) } };
        };
        reviewer(false);
        if (method === "prompt fallback") undo = await breakCapture(harness);
        await send(ups(id));
        await undo?.();
        undo = undefined;
        harness.coordinator.noteToolObservation(hostedWrite(backend, id, "write", lostResult));
        if (!lostResult) {
          harness.coordinator.noteToolActivity(id, { toolName: "Write" });
          await writeFile(join(harness.workspace, "index.ts"), "b\n");
        }
        const records = await harness.records();
        for (const attempt of [1, 2]) {
          const deferred = await send(stop(id));
          assert.equal(deferred.action, "allow", `attempt ${attempt}`);
          assert.match(deferred.userMessage ?? "", /no configured reviewer is currently available/);
          assert.doesNotMatch(deferred.userMessage ?? "", /passed|reviewer failed/);
          assert.deepEqual(await harness.records(), records, "the window keeps exactly the basis it armed");
        }
        // No new call: only the pending one can earn this review.
        reviewer(true);
        if (lostResult) await send(ups(id, "chat only"), "next");
        const { evidence } = await observationBundle(await send(stop(id), lostResult ? "next" : "root"));
        assert.equal(await harness.calls(), 1);
        assert.deepEqual(evidence.events.map(({ phase, exchangeSequence }) => [phase, exchangeSequence]),
          lostResult ? [["tool_call", 1]] : [["tool_call", 1], ["tool_result", 1]], "the original exchange was never committed");
      } finally {
        await undo?.();
        await harness.dispose();
      }
    });
  }
}

// ---------------------------------------------------------------------------
// #1260: a positively attributed native child belongs to the hosted parent's
// review unless that child has its own independent review.
// ---------------------------------------------------------------------------

for (const backend of ["claude", "codex"] as const) for (const method of ["Tools only", "Tools + workspace changes"] as const) {
  test(`#1260 hosted native child ${backend} ${method}: child-only writes earn the parent review before and after a pass`, async () => {
    const harness = await createHarness({ backend, git: false });
    const id = "hosted-child-review";
    const childAgentId = "native-child";
    if (method === "Tools only") {
      harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
    }
    const send = (request: NativeReviewRequest) =>
      harness.coordinator.onReviewRequest(observationCut(backend, request, "root"), newAbortSignal().signal, true);
    const noteChild = (observed: NativeReviewToolObservation): void => {
      // The root-only activity lane does not report a child's edit.
      harness.coordinator.noteToolObservation({ ...observed, childAgentId });
    };
    const read = (toolId: string): NativeReviewToolObservation => backend === "claude"
      ? claudeTool(id, toolId, "Read", { file_path: "index.ts" },
        { type: "text", file: { filePath: "index.ts", content: "before\n" } })
      : {
          sessionId: id, turnId: "root", toolId,
          call: passEdge("codex-tui", "web_search", toolId, "start", { query: "index.ts" }),
          result: passEdge("codex-tui", "web_search", toolId, "end", { action: "read" }),
        };
    const launch = (toolId: string): NativeReviewToolObservation => backend === "claude"
      ? claudeTool(id, toolId, "Task", { description: "inspect", prompt: "read only", subagent_type: "Explore" },
        { status: "async_launched", agentId: "launched-child" })
      : {
          sessionId: id, turnId: "root", toolId,
          call: passEdge("codex-tui", "spawnAgent", toolId, "start", { prompt: "read only" }),
          result: passEdge("codex-tui", "spawnAgent", toolId, "end", { status: "completed" }),
        };
    const assertChildWriteEvidence = (bundle: { readonly evidence: ReturnType<typeof readReviewerEvidence> }, toolId: string, exchange: number): void => {
      const toolName = backend === "claude" ? "Write" : "write";
      const events = bundle.evidence.events.filter(event => event.exchangeSequence === exchange);
      assert.deepEqual(events.map(event => [event.phase, event.toolName, event.observationId, event.childAgentId]), [
        ["tool_call", toolName, toolId, childAgentId],
        ["tool_result", toolName, toolId, childAgentId],
      ], "the reviewer receives the child's call and result, not a root relabel");
      assert.ok(bundle.evidence.markdown.includes(`child=${childAgentId}`),
        "the reviewer-facing evidence digest retains the child identity");
    };
    try {
      assert.equal((await send(ups(id))).action, "allow");
      noteChild(hostedWrite(backend, id, "child-initial"));
      const firstVerdict = await send(stop(id));
      const first = await observationBundle(firstVerdict, "0001");
      assert.match(firstVerdict.userMessage ?? "", /passed/);
      assertChildWriteEvidence(first, "child-initial", 1);
      assert.equal(await harness.calls(), 1);

      await harness.setMode("needs_changes");
      noteChild(hostedWrite(backend, id, "child-after-pass"));
      const secondVerdict = await send({ ...stop(id, "Confirmed the child edit."), stopHookActive: true });
      const second = await observationBundle(secondVerdict, "0002");
      assert.match(secondVerdict.userMessage ?? "", /changes requested/);
      assertChildWriteEvidence(second, "child-after-pass", 2);
      assert.equal(await harness.calls(), 2, "a new child edit after the pass earns exactly one more review");

      // No new prompt or root activity: the child alone addresses the feedback.
      await harness.setMode("pass");
      noteChild(hostedWrite(backend, id, "child-correction"));
      const corrected = await send({ ...stop(id, "The child corrected the edit."), stopHookActive: true });
      assertChildWriteEvidence(await observationBundle(corrected, "0003"), "child-correction", 3);
      assert.match(corrected.userMessage ?? "", /passed/);
      assert.equal(await harness.calls(), 3, "the child-only correction earns exactly one more review");

      // Reads and launching another child are activity, not a recognized write.
      // Unattributed workspace drift must not rearm the pass either.
      const rootRead = read("root-read");
      harness.coordinator.noteToolObservation(rootRead);
      harness.coordinator.noteToolActivity(id, { toolName: rootRead.call?.toolName ?? "Read" });
      const rootLaunch = launch("root-launch");
      harness.coordinator.noteToolObservation(rootLaunch);
      harness.coordinator.noteToolActivity(id, { toolName: rootLaunch.call?.toolName ?? "Task" });
      await writeFile(join(harness.workspace, "index.ts"), "unrelated workspace drift\n");
      const quiet = await send({ ...stop(id, "Read and launched a follow-up; no edit."), stopHookActive: true });
      assert.equal(quiet.action, "allow");
      if (method === "Tools only") assert.deepEqual(quiet, { action: "allow" });
      else assert.match(quiet.userMessage ?? "", /Unattributed changes/, "the drift remains disclosed but unreviewed");
      assert.equal(await harness.calls(), 3, "read/launch and unrelated drift do not rearm a pass");
    } finally {
      await harness.dispose();
    }
  });
}

for (const backend of ["claude", "codex"] as const) {
  test(`#1260 hosted native child ${backend} Tools only: correction writes show progress but still reach the cap`, async () => {
    const harness = await createHarness({ backend, git: false });
    const id = "child-correction-progress";
    const send = (request: NativeReviewRequest) =>
      harness.coordinator.onReviewRequest(observationCut(backend, request, "root"), newAbortSignal().signal, true);
    try {
      harness.config = { ...harness.config, maxCorrectionCycles: 2,
        review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
      await harness.setMode("needs_changes");
      await send(ups(id));
      // Identical feedback and no snapshot delta: only the child's new write
      // distinguishes each correction from a turn with no new evidence.
      for (const attempt of [1, 2, 3]) {
        harness.coordinator.noteToolObservation({ ...hostedWrite(backend, id, `write-${attempt}`), childAgentId: "child" });
        const verdict = await send({ ...stop(id), stopHookActive: attempt > 1 });
        assert.equal(await harness.calls(), attempt);
        assert.equal(verdict.action, "block");
        assert.doesNotMatch(verdict.userMessage ?? "", /no new correction evidence/);
        if (attempt < 3) assert.match(verdict.reason ?? "", /Action: Review found blocking issues/);
        else assert.match(verdict.userMessage ?? "", /automatic correction cap reached/);
      }
    } finally {
      await harness.dispose();
    }
  });
}

// ---------------------------------------------------------------------------
// #1211: interrupted, cancelled and failed hosted work keeps its own scope.
// ---------------------------------------------------------------------------

for (const backend of ["claude", "codex"] as const) for (const method of ["Tools only", "snapshot"] as const) {
  const open = async (options: HarnessOptions = {}) => {
    const harness = await createHarness({ backend, git: false, ...options });
    if (method === "Tools only") {
      harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
    }
    const id = "attributed";
    return {
      harness, id,
      send: (request: NativeReviewRequest, turn: string, signal = newAbortSignal().signal) =>
        harness.coordinator.onReviewRequest(observationCut(backend, request, turn), signal, true),
      note: (observed: NativeReviewToolObservation, turn: string, active = true) => {
        harness.coordinator.noteToolObservation(turnOf(observed, turn));
        if (active) harness.coordinator.noteToolActivity(id, { toolName: observed.call?.toolName ?? "Write" });
      },
    };
  };
  const edges = (evidence: EvidenceBundle) => evidence.events.map(event => [event.phase, event.observationId, event.exchangeSequence]);

  for (const outcome of ["lost result", "failed result", "complete pair"] as const) {
    test(`#1211 ${backend} ${method}: a turn that ended without Stop keeps its ${outcome} write for the next prompt's review`, async () => {
      const { harness, id, send, note } = await open();
      try {
        await send(ups(id), "root");
        const write = hostedWrite(backend, id, "w", outcome === "lost result");
        const observed = outcome !== "failed result" ? write
          : { ...write, result: { ...write.result!, isError: true, summary: "error: interrupted" } };
        // The lost call's post-tool activity note never arrives either.
        note(observed, "root", outcome !== "lost result");
        await send(ups(id, "chat only"), "next");
        // Neither the old turn's late result nor a reused id in this turn completes that call.
        const tail = { ...hostedWrite(backend, id, "w"), call: undefined };
        note(tail, "root", false);
        if (outcome === "lost result") note(tail, "next", false);
        const { evidence, invocation } = await observationBundle(await send(stop(id), "next"));
        assert.deepEqual(edges(evidence), outcome === "lost result" ? [["tool_call", "w", 1]]
          : [["tool_call", "w", 1], ["tool_result", "w", 1]]);
        assert.match(evidence.toolObservabilityNotes.join("\n"), /ended without a matching Stop/);
        const request = await readText(join(invocation, "request.md"));
        if (method === "Tools only" && outcome === "lost result") assert.match(request, /outcome is unknown; do not assume success/);
        else assert.doesNotMatch(request, /outcome is unknown/);
        assert.deepEqual(await send({ ...stop(id), stopHookActive: true }, "next"), { action: "allow" });
        assert.equal(await harness.calls(), 1, "one obligation, one review");
      } finally {
        await harness.dispose();
      }
    });
  }

  test(`#1211 ${backend} ${method}: a reused tool id in a later turn stays a separate call`, async () => {
    const { harness, id, send, note } = await open();
    try {
      await send(ups(id), "root");
      note(hostedWrite(backend, id, "w", true), "root");
      await send(ups(id, "try again"), "next");
      const again = hostedWrite(backend, id, "w");
      // Out of order: the later turn's result precedes its own call.
      note({ ...again, call: undefined }, "next", false);
      note({ ...again, result: undefined }, "next");
      const { evidence } = await observationBundle(await send(stop(id), "next"));
      assert.deepEqual(edges(evidence), [["tool_call", "w", 1], ["tool_call", "w", 1]], "both outcomes stay unknown");
      assert.match(evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
    } finally {
      await harness.dispose();
    }
  });

  test(`#1211 ${backend} ${method}: an interrupted correction's write is still reviewed after a chat prompt`, async () => {
    const { harness, id, send, note } = await open();
    try {
      await harness.setMode("needs_changes");
      await send(ups(id), "root");
      note(hostedWrite(backend, id, "first"), "root");
      await writeFile(join(harness.workspace, "index.ts"), "b\n");
      await observationBundle(await send(stop(id), "root"));
      note(hostedWrite(backend, id, "fix"), "root");
      await writeFile(join(harness.workspace, "index.ts"), "c\n");
      await harness.setMode("pass");
      await send(ups(id, "chat only"), "next");
      const { evidence } = await observationBundle(await send(stop(id), "next"), "0002");
      assert.deepEqual(edges(evidence).slice(-2), [["tool_call", "fix", 2], ["tool_result", "fix", 2]]);
      assert.equal(await harness.calls(), 2);
    } finally {
      await harness.dispose();
    }
  });

  for (const lostResult of [false, true]) for (const followUp of ["chat", "read"] as const) {
    test(`#1211 ${backend} ${method}: a reviewer cancelled after it started is retried after a ${followUp} prompt (${lostResult ? "lost result" : "complete pair"})`, async () => {
      const { harness, id, send, note } = await open({ liveReviewerDelay: true, reviewerDelayMs: 10_000 });
      try {
        await send(ups(id), "root");
        note(hostedWrite(backend, id, "w", lostResult), "root", !lostResult);
        if (!lostResult) await writeFile(join(harness.workspace, "index.ts"), "b\n");
        const cancel = newAbortSignal();
        const stopping = send(stop(id), "root", cancel.signal);
        await waitFor(async () => await harness.calls() === 1);
        cancel.abort();
        assert.deepEqual(await stopping, { action: "allow" }, "a cancelled review is never a pass");
        await harness.setDelay!(0);
        // A Stop that owns no turn here can neither start nor spend the retry.
        await send(ups(id, "still there?"), "foreign");
        assert.equal((await send(stop(id), "unmatched")).action, "allow");
        assert.equal(await harness.calls(), 1);
        await send(ups(id, "just a question"), "next");
        if (followUp === "read") note(hostedBash(backend, id, "r"), "next");
        const { evidence } = await observationBundle(await send(stop(id), "next"), "0002");
        assert.deepEqual(edges(evidence).slice(0, lostResult ? 1 : 2),
          lostResult ? [["tool_call", "w", 1]] : [["tool_call", "w", 1], ["tool_result", "w", 1]]);
        assert.ok(evidence.events.slice(lostResult ? 1 : 2).every(event => event.observationId === "r" && event.exchangeSequence !== 1));
        assert.deepEqual(await send({ ...stop(id), stopHookActive: true }, "next"), { action: "allow" });
        assert.equal(await harness.calls(), 2, "the recorded retry spends the obligation");
      } finally {
        await harness.dispose();
      }
    });
  }

  for (const active of [false, true]) test(`#1211 ${backend} ${method}: an unmatched Stop cannot spend an interrupted write (${active ? "activity reported" : "no activity"})`, async () => {
    const { harness, id, send, note } = await open();
    try {
      await send(ups(id), "root");
      note(hostedWrite(backend, id, "w", true), "root", active);
      const unmatched = await send(stop(id), "unmatched");
      assert.equal(unmatched.action, "allow");
      assert.match(unmatched.userMessage ?? "", /not reviewed/);
      assert.equal(await harness.calls(), 0);
      await send(ups(id, "chat only"), "next");
      const { evidence } = await observationBundle(await send(stop(id), "next"));
      assert.deepEqual(edges(evidence), [["tool_call", "w", 1]]);
      assert.equal(await harness.calls(), 1);
    } finally {
      await harness.dispose();
    }
  });

  for (const interrupted of [false, true]) {
    test(`#1211 ${backend} ${method}: a post-pass write with a lost result earns one more review${interrupted ? " after its turn is interrupted" : ""}`, async () => {
      const { harness, id, send, note } = await open();
      try {
        await send(ups(id), "root");
        note(hostedWrite(backend, id, "first"), "root");
        await writeFile(join(harness.workspace, "index.ts"), "b\n");
        await observationBundle(await send(stop(id), "root"));
        note(hostedWrite(backend, id, "after", true), "root", false);
        if (interrupted) await send(ups(id, "chat only"), "next");
        const { evidence } = await observationBundle(await send(interrupted ? stop(id) : { ...stop(id), stopHookActive: true },
          interrupted ? "next" : "root"), "0002");
        assert.deepEqual(edges(evidence).slice(-1), [["tool_call", "after", 2]]);
        assert.equal(await harness.calls(), 2);
      } finally {
        await harness.dispose();
      }
    });
  }

  // Only Claude reports a result that can prove an identical rewrite.
  if (backend === "claude") for (const next of ["chat", "settled then chat", "its own shell change"] as const) {
    test(`#1211 claude ${method}: an identical rewrite after a pass earns no review by itself (then ${next})`, async () => {
      const { harness, id, send, note } = await open();
      try {
        await send(ups(id), "root");
        note(hostedWrite(backend, id, "first"), "root");
        await writeFile(join(harness.workspace, "index.ts"), "b\n");
        await observationBundle(await send(stop(id), "root"));
        note(claudeTool(id, "same", "Write", { file_path: "index.ts", content: "b\n" },
          { type: "update", filePath: "index.ts", content: "b\n", contentUnchanged: true, structuredPatch: [] }), "root");
        if (next === "settled then chat") assert.equal((await send({ ...stop(id), stopHookActive: true }, "root")).action, "allow");
        await send(ups(id, "new prompt"), "next");
        if (next === "its own shell change") {
          note(hostedBash(backend, id, "shell"), "next");
          await writeFile(join(harness.workspace, "index.ts"), "c\n");
        }
        const answered = await send(stop(id), "next");
        const newDelta = next === "its own shell change" && method === "snapshot";
        assert.equal(answered.action, newDelta ? "block" : "allow", answered.userMessage);
        assert.equal(await harness.calls(), newDelta ? 2 : 1);
      } finally {
        await harness.dispose();
      }
    });
  }

  test(`#1211 ${backend} ${method}: interrupted user-requested generator work after a pass keeps its own activity`, async () => {
    const { harness, id, send, note } = await open();
    try {
      await send(ups(id), "root");
      note(hostedWrite(backend, id, "first"), "root");
      await writeFile(join(harness.workspace, "index.ts"), "b\n");
      await observationBundle(await send(stop(id), "root"));
      await harness.coordinator.onReviewRequest(observationCut(backend, ups(id, "run the generator"), "root"),
        newAbortSignal().signal, { signal: newAbortSignal().signal, isLive: () => true });
      note(hostedBash(backend, id, "generator"), "root");
      await writeFile(join(harness.workspace, "index.ts"), "generated\n");
      await send(ups(id, "chat only"), "next");
      assert.equal((await send(stop(id), "next")).action, method === "snapshot" ? "block" : "allow");
      assert.equal(await harness.calls(), method === "snapshot" ? 2 : 1);
    } finally { await harness.dispose(); }
  });

  test(`#1211 ${backend} ${method}: an interrupted post-pass read does not assign drift to the next chat`, async () => {
    const { harness, id, send, note } = await open();
    try {
      await send(ups(id), "root");
      note(hostedWrite(backend, id, "first"), "root");
      await writeFile(join(harness.workspace, "index.ts"), "b\n");
      await observationBundle(await send(stop(id), "root"));
      note(hostedBash(backend, id, "read"), "root");
      await send(ups(id, "chat only"), "next");
      await writeFile(join(harness.workspace, "index.ts"), "sibling\n");
      assert.equal((await send(stop(id), "next")).action, "allow");
      assert.equal(await harness.calls(), 1);
    } finally { await harness.dispose(); }
  });

  test(`#1211 ${backend} ${method}: drift beside a read or a result with no call never rearms a pass`, async () => {
    const { harness, id, send, note } = await open();
    try {
      await send(ups(id), "root");
      note(hostedWrite(backend, id, "first"), "root");
      await writeFile(join(harness.workspace, "index.ts"), "b\n");
      await observationBundle(await send(stop(id), "root"));
      note(hostedBash(backend, id, "read"), "root");
      note({ ...observation(id, "root", "orphan", "orphan"), call: undefined }, "root");
      await writeFile(join(harness.workspace, "index.ts"), "someone else\n");
      assert.equal((await send({ ...stop(id), stopHookActive: true }, "root")).action, "allow");
      await send(ups(id, "read only"), "next");
      note(hostedBash(backend, id, "later-read"), "next");
      assert.equal((await send(stop(id), "next")).action, "allow");
      assert.equal(await harness.calls(), 1);
      await send(ups(id, "edit"), "edit");
      note(hostedWrite(backend, id, "own-write"), "edit");
      await writeFile(join(harness.workspace, "index.ts"), "own change\n");
      assert.equal((await send(stop(id), "edit")).action, "block");
      assert.equal(await harness.calls(), 2);
    } finally {
      await harness.dispose();
    }
  });

  test(`#1211 ${backend} ${method}: a later read cannot adopt an idle turn's drift`, async () => {
    const { harness, id, send, note } = await open();
    try {
      await send(ups(id, "chat only"), "root");
      await writeFile(join(harness.workspace, "index.ts"), "someone else\n");
      assert.equal((await send(stop(id), "root")).action, "allow");
      await send(ups(id, "read it"), "next");
      note(hostedBash(backend, id, "read"), "next");
      assert.equal((await send(stop(id), "next")).action, "allow");
      await send(ups(id, "chat only again"), "third");
      await writeFile(join(harness.workspace, "index.ts"), "more external drift\n");
      assert.equal((await send(stop(id), "third")).action, "allow");
      assert.equal(await harness.calls(), 0);
    } finally {
      await harness.dispose();
    }
  });
}

for (const earlierRetry of [false, true]) {
  test(`#772: census revocation discards only the revoked interval${earlierRetry ? " after an ordinary cancellation" : ""}`, async () => {
    const harness = await createHarness({ backend: "codex", git: false });
    const id = "revoked-census-intake";
    const census = captureHold();
    const send = (request: NativeReviewRequest, turn: string, root: ReturnType<typeof newAbortSignal>, signal = newAbortSignal().signal) =>
      harness.coordinator.onReviewRequest(observationCut("codex", request, turn), signal,
        { signal: root.signal, isLive: () => !root.signal.aborted });
    const note = (turn: string, label: string) => {
      harness.coordinator.noteToolObservation(observation(id, turn, label, label));
      harness.coordinator.noteToolActivity(id, { toolName: "Write" });
    };
    try {
      harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
      harness.background = async () => {
        await census.seam();
        return { state: "idle" };
      };
      if (earlierRetry) {
        const liveRoot = newAbortSignal();
        const hook = newAbortSignal();
        await send(ups(id), "earlier", liveRoot);
        note("earlier", "retryable batch");
        hook.abort();
        assert.equal((await send(stop(id), "earlier", liveRoot, hook.signal)).action, "allow");
      }
      const revoked = newAbortSignal();
      await send(ups(id), "revoked", revoked);
      note("revoked", "revoked batch");
      harness.coordinator.noteToolObservation({ ...observation(id, "revoked", "partial", "revoked incomplete"), result: undefined });
      census.arm();
      const stopping = send(stop(id), "revoked", revoked);
      await waitFor(() => census.held() === 1);
      revoked.abort();
      census.release();
      assert.equal((await stopping).action, "allow");
      assert.equal(await harness.calls(), 0);

      const next = newAbortSignal();
      await send(ups(id, "continue the same request"), "next", next);
      note("next", "live batch");
      const { evidence, root } = await observationBundle(await send(stop(id), "next", next));
      assert.deepEqual(evidence.events.map(({ summary }) => summary), [
        ...(earlierRetry ? ["retryable batch call", "retryable batch result"] : []), "live batch call", "live batch result",
      ]);
      assert.doesNotMatch(evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
      assert.deepEqual(JSON.parse(await readText(join(root, "exchanges", "0001", "tool-events.json"))), evidence.events);
      assert.equal(await harness.calls(), 1);
    } finally {
      census.release();
      await harness.dispose();
    }
  });
}

test("#772: a queued historical Stop cannot cut or settle the prompt whose turn becomes live", async () => {
  const publish = captureHold();
  const harness = await createHarness({ backend: "codex", observeBaselinePublish: publish.seam });
  const id = "queued-historical-stop";
  let liveTurn: string | undefined;
  const send = (request: NativeReviewRequest, turnId: string, scope: NativeReviewCaptureScope) =>
    harness.coordinator.onReviewRequest(observationCut("codex", request, turnId), newAbortSignal().signal, scope,
      (_protectedTurn, pending) => pending ? liveTurn !== turnId : liveTurn !== undefined && liveTurn !== turnId);
  try {
    await send(ups(id, "older request"), "older", "provisional");
    assert.deepEqual(await send(stop(id), "older", "unproved"), { action: "allow" });
    publish.arm();
    const arming = send(ups(id, "current request"), "current", "provisional");
    await heldAtPublish(publish, arming);
    // At receipt the successor's opening belongs to the queued prompt, but
    // the provider's strict turn/start proof has not arrived yet.
    const stopping = send(stop(id, "STALE-QUEUED-SUMMARY"), "older", "unproved");
    const replay = send(ups(id, "STALE-QUEUED-PROMPT"), "older", "provisional");
    // This older hook never reached the coordinator, so it is not a replay in
    // the local ID ledger and the host can attest only the thread at receipt.
    const firstSeen = send(ups(id, "STALE-QUEUED-FIRST-SEEN"), "older-unseen", "provisional");
    liveTurn = "current";
    publish.release();
    assert.deepEqual(await Promise.all([arming, stopping, replay, firstSeen]), Array(4).fill({ action: "allow" }));
    assert.equal(await harness.calls(), 0);

    harness.coordinator.noteToolObservation(observation(id, "current", "write", "current write"));
    harness.coordinator.noteToolActivity(id, { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "current workspace change\n");
    const { invocation, evidence } = await observationBundle(await send(stop(id, "current summary"), "current", true));
    assert.deepEqual(evidence.events.map(({ summary }) => summary), ["current write call", "current write result"]);
    assert.deepEqual(evidence.finalAssistantSummaries, ["current summary"]);
    const request = await readText(join(invocation, "request.md"));
    assert.match(request, /current request/);
    assert.doesNotMatch(request, /STALE-QUEUED/);
    assert.equal(await harness.calls(), 1);
  } finally {
    publish.release();
    await harness.dispose();
  }
});

test("#772: a historical Stop cannot settle a provisionally armed successor before turn proof", async () => {
  const harness = await createHarness({ backend: "codex" });
  const id = "provisionally-owned-stop";
  const census = captureHold();
  let enterCensus!: () => void;
  const entered = new Promise<void>((resolve) => { enterCensus = resolve; });
  let liveTurn: string | undefined;
  const send = (request: NativeReviewRequest, turnId: string, scope: NativeReviewCaptureScope) =>
    harness.coordinator.onReviewRequest(observationCut("codex", request, turnId), newAbortSignal().signal, scope,
      () => liveTurn !== undefined && liveTurn !== turnId);
  try {
    await send(ups(id, "older request"), "older", "provisional");
    await send(ups(id, "provisionally armed successor"), "current", "provisional");
    harness.coordinator.noteToolActivity(id, { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "successor workspace change\n");
    census.arm();
    harness.background = async () => {
      enterCensus();
      await census.seam();
      return { state: "idle" };
    };
    const stopping = send(stop(id, "STALE-PROVISIONAL-SUMMARY"), "older", "unproved");
    // If the old Stop enters settlement, it stays held while T2 becomes live.
    // Correct admission answers the stale hook without reaching the census.
    const reached = await within("stale reply or census entry", 5_000, Promise.race([
      stopping.then(() => "reply"), entered.then(() => "census"),
    ]));
    liveTurn = "current";
    harness.coordinator.noteToolObservation(observation(id, "current", "write", "successor write"));
    census.release();
    assert.deepEqual(await stopping, { action: "allow" });
    assert.equal(await harness.calls(), 0);
    const { invocation, evidence } = await observationBundle(await send(stop(id, "successor summary"), "current", true));
    assert.deepEqual(evidence.events.map(({ summary }) => summary), ["successor write call", "successor write result"]);
    assert.deepEqual(evidence.finalAssistantSummaries, ["successor summary"]);
    assert.match(await readText(join(invocation, "request.md")), /provisionally armed successor/);
    assert.equal(reached, "reply", "the stale Stop never enters the independent writer census");
    assert.equal(await harness.calls(), 1);
  } finally {
    census.release();
    await harness.dispose();
  }
});

test("#772: steering revoked before its queue slot cannot append to the successor's request", async () => {
  const harness = await createHarness({ backend: "codex" });
  const id = "queued-revoked-steering";
  const older = newAbortSignal();
  const exact = { signal: older.signal, isLive: () => !older.signal.aborted };
  const send = (request: NativeReviewRequest, turnId: string, scope: NativeReviewCaptureScope) =>
    harness.coordinator.onReviewRequest(observationCut("codex", request, turnId), newAbortSignal().signal, scope);
  try {
    await send(ups(id, "original request"), "older", exact);
    const steering = send(ups(id, "REVOKED-QUEUED-STEERING"), "older", exact);
    older.abort(); // The exact turn ends before the steering's serialized slot runs.
    const next = send(ups(id, "successor request"), "current", "provisional");
    assert.deepEqual(await Promise.all([steering, next]), [{ action: "allow" }, { action: "allow" }]);
    harness.coordinator.noteToolObservation(observation(id, "current", "write", "current write"));
    harness.coordinator.noteToolActivity(id, { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "successor workspace change\n");
    const { invocation, evidence } = await observationBundle(await send(stop(id), "current", true));
    const request = await readText(join(invocation, "request.md"));
    assert.match(request, /original request[\s\S]*successor request/);
    assert.doesNotMatch(request, /REVOKED-QUEUED-STEERING/);
    assert.deepEqual(evidence.events.map(({ summary }) => summary), ["current write call", "current write result"]);
    assert.equal(await harness.calls(), 1);
  } finally { await harness.dispose(); }
});

test("#772 phase 2: a call-only post-pass exchange earns its own Tools only review with an unknown outcome", async () => {
  const harness = await createHarness({ backend: "claude" });
  const id = "tools-post-pass-gap";
  const send = (request: NativeReviewRequest, turnId = "root") => harness.coordinator.onReviewRequest(
    observationCut("claude", request, turnId), newAbortSignal().signal, true);
  const note = (turnId: string, label: string, partial = false) => {
    const pair = observation(id, turnId, label, label);
    harness.coordinator.noteToolObservation(partial ? { ...pair, result: undefined, incomplete: true } : pair);
    harness.coordinator.noteToolActivity(id, { toolName: "Write" });
  };
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
    await send(ups(id));
    note("root", "reviewed write");
    const first = await observationBundle(await send(stop(id)));
    note("root", "incomplete follow-up", true);
    const gap = await observationBundle(await send({ ...stop(id), stopHookActive: true }), "0002");
    assert.equal(gap.root, first.root, "the prior pass's window was not retired");
    assert.match(await readText(join(gap.invocation, "request.md")), /outcome is unknown; do not assume success/);
    const events = JSON.parse(await readText(join(first.root, "exchanges", "0002", "tool-events.json")));
    assert.deepEqual(events.map((event: { summary: string }) => event.summary), ["incomplete follow-up call"]);
    await send(ups(id, "new follow-up"), "next");
    note("next", "qualified follow-up");
    await observationBundle(await send(stop(id), "next"), "0003");
    assert.equal(await harness.calls(), 3);
  } finally { await harness.dispose(); }
});

for (const point of ["arm", "settlement"] as const) {
  test(`#772 phase 2: ${point} fallback never substitutes context for a missing observation pair`, async () => {
    const harness = await createHarness({ backend: "claude", git: false });
    const { coordinator } = harness;
    const id = "missing-capture";
    const send = (request: NativeReviewRequest, captureScope: true | "unproved" = true) =>
      coordinator.onReviewRequest(observationCut("claude", request, "root"), newAbortSignal().signal, captureScope);
    let undo: (() => Promise<void>) | undefined;
    try {
      if (point === "arm") undo = await breakCapture(harness);
      const armed = await send(ups(id));
      if (point === "settlement") undo = await breakCapture(harness);
      coordinator.noteToolActivity(id, { toolName: "Write" });
      coordinator.noteToolObservationGap(id, "root");
      const stopped = await send(stop(id), point === "settlement" ? "unproved" : true);
      assert.equal(stopped.action, "allow");
      assert.match(stopped.userMessage ?? "", /this turn was not reviewed/);
      assert.doesNotMatch(stopped.userMessage ?? "", /passed|reviewer failed/);
      assert.equal(await harness.calls(), 0);
      assert.doesNotMatch(stopped.userMessage ?? "", /rest of this session/, "unproved scope cannot latch the session");
      if (point === "arm") assert.match(armed.userMessage ?? "", /rest of this session/, "the exact arm still warns and latches");
    } finally {
      await undo?.();
      await harness.dispose();
    }
  });
}

for (const scenario of ["read-only", "no tools", "gap and duplicate status", "wrong scope", "expired", "unknown writer census"] as const) {
  test(`#772 phase 2: ${scenario} alone cannot authorize a capture-capable Tools only review`, async () => {
    const harness = await createHarness({ backend: "claude", git: false });
    const { coordinator } = harness;
    const id = "captured-tools-only";
    const send = (request: NativeReviewRequest, turnId = "root", signal = newAbortSignal().signal) =>
      coordinator.onReviewRequest(observationCut("claude", request, turnId), signal, true);
    try {
      harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
      assert.deepEqual(await send(ups(id)), { action: "allow" });
      assert.deepEqual(await harness.records(), []);
      const pair = observation(id, "root", "tool", "captured");
      if (scenario === "read-only") {
        coordinator.noteToolObservation({ ...pair, call: { ...pair.call!, toolName: "Read", candidatePaths: [] }, result: { ...pair.result!, toolName: "Read" } });
      } else if (scenario === "gap and duplicate status") {
        coordinator.noteToolObservationGap(id, "root");
        coordinator.noteToolActivity(id, { toolName: "Write" });
      } else if (scenario !== "no tools" && scenario !== "expired") {
        coordinator.noteToolObservation(pair);
      }
      if (scenario === "expired") {
        // A different cut discards the open payload; a replayed prompt ID
        // cannot reopen it or authorize a later Stop.
        const expired = newAbortSignal();
        expired.abort();
        await send(stop(id), "other", expired.signal);
        await send(ups(id));
        coordinator.noteToolObservation(pair);
      }
      if (scenario !== "no tools") {
        coordinator.noteToolActivity(id, { toolName: "Write" });
      }
      if (scenario === "unknown writer census") harness.background = { state: "unknown", detail: "fixture census unknown" };
      await writeFile(join(harness.workspace, "index.ts"), "external delta alone is not eligible\n");
      const stopped = await send(stop(id), scenario === "wrong scope" ? "other" : "root");
      assert.equal(stopped.action, "allow");
      assert.doesNotMatch(stopped.userMessage ?? "", /passed|reviewer failed/);
      assert.equal(await harness.calls(), 0);
      if (scenario === "unknown writer census") assert.match(stopped.userMessage ?? "", /could not be verified/);
    } finally {
      await harness.dispose();
    }
  });
}

for (const backend of ["claude", "codex"] as const) {
  test(`#772 ${backend}: canonical observations belong to the exact root turn and committed response exchange`, async () => {
    const harness = await createHarness({ backend });
    const { coordinator } = harness;
    const session = "session-observed";
    const turn = "root-turn";
    const note = (o: NativeReviewToolObservation) => coordinator.noteToolObservation(o);
    const prompt = observationCut(backend, ups(session), turn);
    const settlement = observationCut(backend, stop(session), turn);
    // Exact host capture scope on every boundary: the response review below is
    // a passing review's follow-up, which only this Stop's own admitted write
    // observation can rearm (#316 under #754); status and drift cannot.
    const send = (event: typeof prompt) => coordinator.onReviewRequest(event, newAbortSignal().signal, true);
    const gap = observation(session, turn, "pre-arm", "pre-arm observation");
    try {
      const arming = send(prompt);
      note(gap); // Even a matching tool cannot race a held prompt's baseline.
      assert.deepEqual(await arming, { action: "allow" });
      note(gap); // Replaying it after arm must not move it into the interval.
      note(observation("foreign-session", turn, "foreign", "foreign session"));
      note(observation(session, "unmatched-turn", "unmatched", "unmatched scope"));
      await writeFile(join(harness.root, "outside.txt"), "outside file content must never appear\n");
      const first = observation(session, turn, "root-item", "root");
      const call = { ...first.call!, candidatePaths: ["index.ts", "../outside.txt"], rawPayload: "never retain this raw payload" };
      const result = { ...first.result!, detail: "bounded and sanitized result" };
      if (backend === "claude") {
        note({ ...first, call, result });
      } else {
        note({ ...first, call, result: undefined });
        note({ ...first, call: undefined, result });
      }
      call.candidatePaths[0] = "caller mutation after admission";
      note(observation(session, turn, "root-item", "duplicate"));
      // A distinct incomplete item makes a result after the block demonstrably old.
      note({ ...observation(session, turn, "pending-root", "pending root"), result: undefined });
      await writeFile(join(harness.workspace, "index.ts"), "first reviewed state\n");
      coordinator.noteToolActivity(session, { toolName: "Write" });
      const stopping = send(settlement);
      note(observation(session, turn, "cut-gap", "late after receipt"));
      const firstBundle = await observationBundle(await stopping);
      const { evidence, invocation, root } = firstBundle;
      assert.deepEqual(evidence.events.map((event) => [event.sequence, event.exchangeSequence, event.summary]),
        [[1, 1, "root call"], [2, 1, "root result"], [3, 1, "pending root call"]]);
      assert.deepEqual(evidence.events[0]?.candidatePaths, ["index.ts", "../outside.txt"]);
      assert.equal(evidence.events[1]?.detail, "bounded and sanitized result");
      assert.deepEqual(evidence.candidates, [], "structured display paths must not start side-effect reads");
      assert.deepEqual(JSON.parse(await readText(join(root, "exchanges", "0001", "tool-events.json"))), evidence.events);
      assert.match(evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
      assert.equal(evidence.toolObservationRevision, 2, "only the two retained path-naming stages count");
      assert.equal(evidence.requiresReview, false);
      assert.doesNotMatch(evidence.markdown, /No structured mutation-path observations retained/);
      const reviewerContext = await readText(join(invocation, "reviewer-context.md"));
      assert.match(reviewerContext, /bounded and best-effort/);
      assert.match(reviewerContext, /the tool record does not establish an exact workspace snapshot/);
      assert.match(reviewerContext, /root result/);
      assert.doesNotMatch(`${JSON.stringify(evidence)}\n${reviewerContext}`,
        /never retain this raw payload|outside file content must never appear|foreign session|late after receipt/);

      note({ ...observation(session, turn, "pending-root", "late prior result"), call: undefined });
      note(observation(session, turn, "cut-gap", "replayed gap"));
      note({ ...observation(session, turn, "unpaired", "unpaired response"), call: undefined });
      note(observation(session, turn, "unpaired", "out of order response"));
      note(observation(session, turn, "response", "new response"));
      await writeFile(join(harness.workspace, "index.ts"), "second reviewed state\n");
      coordinator.noteToolActivity(session, { toolName: "Write" });
      const second = await observationBundle(await send({ ...settlement, stopHookActive: true }), "0002");
      assert.deepEqual(second.evidence.events.map((event) => event.summary),
        ["root call", "root result", "pending root call", "new response call", "new response result"]);
      const secondExchange = JSON.parse(await readText(join(root, "exchanges", "0002", "tool-events.json")));
      assert.deepEqual(secondExchange, second.evidence.events.slice(3));
      assert.ok(secondExchange.every((event) => event.exchangeSequence === 2));
      assert.match(second.evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
      assert.deepEqual(readReviewerEvidence(invocation), evidence, "earlier invocation stays immutable");
    } finally {
      await harness.dispose();
    }
  });
}

for (const scope of ["exact", "ambiguous"] as const) {
  for (const phase of ["arming", "open"] as const) {
    test(`#772: ${scope} payload-free loss is disclosed for its ${phase} Codex turn`, async () => {
      const harness = await createHarness({ backend: "codex" });
      const { coordinator } = harness;
      const session = "session-gap";
      const turn = "root-turn";
      const send = (event: NativeReviewRequest) => coordinator.onReviewRequest(observationCut("codex", event, turn), newAbortSignal().signal);
      try {
        const arming = send(ups(session));
        if (phase === "open") await arming;
        coordinator.noteToolObservationGap(session, scope === "exact" ? turn : undefined);
        await arming;
        assert.equal(coordinator.activityTracked, false);
        if (phase === "open") coordinator.noteToolObservation(observation(session, turn, "item", "observed"));
        await writeFile(join(harness.workspace, "index.ts"), "independently qualified edit\n");
        coordinator.noteToolActivity(session, { toolName: "Write" });
        const { evidence } = await observationBundle(await send(stop(session)));
        assert.deepEqual(evidence.events.map((event) => event.summary), phase === "open" ? ["observed call", "observed result"] : []);
        assert.deepEqual(evidence.candidates, []);
        assert.equal(evidence.toolObservationRevision, phase === "open" ? 1 : 0);
        assert.equal(evidence.requiresReview, false);
        const notes = evidence.toolObservabilityNotes.join("\n");
        const incomplete = /incomplete.*call or result/;
        const uncertain = /unmatched or closed boundary/;
        assert.match(notes, scope === "exact" ? incomplete : uncertain);
        assert.doesNotMatch(notes, scope === "exact" ? uncertain : incomplete);
        assert.equal(/No matching.*not establish that no tools ran/.test(notes), phase === "arming");
      } finally {
        await harness.dispose();
      }
    });
  }
}

test("#772: foreign, unscoped, and superseded Codex gaps do not follow a new turn", async () => {
  const harness = await createHarness({ backend: "codex" });
  const { coordinator } = harness;
  const session = "session-gap-scope";
  const send = (event: NativeReviewRequest, turn: string) => coordinator.onReviewRequest(observationCut("codex", event, turn), newAbortSignal().signal);
  try {
    coordinator.noteToolObservationGap(session, "fresh"); // No held authority yet.
    const superseded = send(ups(session), "old");
    coordinator.noteToolObservationGap(session);
    coordinator.noteToolObservationGap(session, "old");
    coordinator.noteToolObservationGap(session, "fresh"); // Cannot reserve a future turn.
    const fresh = send(ups(session), "fresh");
    assert.deepEqual(await superseded, { action: "allow" });
    assert.deepEqual(await fresh, { action: "allow" });
    coordinator.noteToolObservationGap("foreign-session", "fresh");
    coordinator.noteToolObservationGap("foreign-session");
    coordinator.noteToolObservationGap(session, "old");
    coordinator.noteToolObservationGap(session, "");
    Reflect.apply(coordinator.noteToolObservationGap, coordinator, [undefined, "fresh"]);
    Reflect.apply(coordinator.noteToolObservationGap, coordinator, []);
    coordinator.noteToolObservation(observation(session, "fresh", "item", "fresh edit"));
    await writeFile(join(harness.workspace, "index.ts"), "independently qualified edit\n");
    coordinator.noteToolActivity(session, { toolName: "Write" });
    const stopping = send(stop(session), "fresh");
    coordinator.noteToolObservationGap(session); // After receipt, no open turn to attribute it to.
    const { evidence } = await observationBundle(await stopping);
    assert.deepEqual(evidence.events.map((event) => event.summary), ["fresh edit call", "fresh edit result"]);
    assert.deepEqual(evidence.toolObservabilityNotes, []);
  } finally {
    await harness.dispose();
  }
});

test("#772: bounded canonical projection retains Pi's failed-result summary and per-phase details", async () => {
  const harness = await createHarness({ backend: "codex" });
  const { coordinator } = harness;
  const session = "session-observed-parity";
  const turn = "root-turn";
  const send = (event: NativeReviewRequest) => coordinator.onReviewRequest(observationCut("codex", event, turn), newAbortSignal().signal);
  try {
    await send(ups(session));
    const identity = { toolName: "Bash", adapter: "Codex" };
    const marker = EVIDENCE_TEXT_TRUNCATION_MARKER;
    const call = projectObservedToolEvidence({ ...identity, stage: "start", toolInput: { command: "c".repeat(20_001) } });
    const failed = { toolName: identity.toolName, result: { content: [{ type: "text", text: "x".repeat(50_001) }] }, isError: true };
    const result = projectObservedToolEvidence({ ...identity, ...failed, stage: "end" });
    const pi = createEvidenceState();
    recordToolResultEvidence({ ...failed, state: pi });
    assert.equal(result.event.summary, `error: ${"x".repeat(1000)}${marker}`);
    assert.match(result.event.detail!, /^x+\n\[\.\.\. truncated: characters \d+-\d+ of 50001 omitted \.\.\.\]\nx+$/);
    assert.match(call.event.detail!, /^c+\n\[\.\.\. truncated: characters \d+-\d+ of 20001 omitted \.\.\.\]\nc+$/);
    coordinator.noteToolObservation({ sessionId: session, turnId: turn, toolId: "oversized",
      call: { ...call.event, summary: "oversized call", detail: `${"d".repeat(MAX_OBSERVED_CONTENT_CHARS + 1)}${marker}` } });
    coordinator.noteToolObservation({ sessionId: session, turnId: turn, toolId: "projected",
      call: call.event, result: result.event, incomplete: call.incomplete || result.incomplete });
    await writeFile(join(harness.workspace, "index.ts"), "independently qualified edit\n");
    coordinator.noteToolActivity(session, { toolName: "Bash" });
    const { evidence } = await observationBundle(await send(stop(session)));
    assert.equal(evidence.events.length, 2);
    assert.partialDeepStrictEqual(evidence.events[0], { ...call.event, sequence: 1, exchangeSequence: 1 });
    assert.partialDeepStrictEqual(evidence.events[1], { ...result.event, sequence: 2, exchangeSequence: 1, outcome: "failure" });
    assert.equal(evidence.events[1]?.summary, pi.events[0]?.summary);
    assert.equal(evidence.events[1]?.detail, pi.events[0]?.detail);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
  } finally {
    await harness.dispose();
  }
});

test("#772: a tool first seen before its turn is claimed cannot replay into the review", async () => {
  const harness = await createHarness();
  const session = "session-observed-early-replay";
  const { coordinator } = harness;
  const send = (event: NativeReviewRequest, promptId: string) => coordinator.onReviewRequest({ ...event, promptId }, newAbortSignal().signal);
  try {
    await send(ups(session), "turn-a");
    const early = observation(session, "turn-b", "tool-x", "early tool");
    coordinator.noteToolObservation(early);
    await send(ups(session, "continue in turn B"), "turn-b");
    coordinator.noteToolObservation(early);
    coordinator.noteToolObservation(observation(session, "turn-b", "tool-y", "fresh tool"));
    await writeFile(join(harness.workspace, "index.ts"), "independently qualified edit\n");
    coordinator.noteToolActivity(session, { toolName: "Write" });
    const { evidence, root } = await observationBundle(await send(stop(session), "turn-b"));
    assert.deepEqual(evidence.events.map((event) => event.summary), ["fresh tool call", "fresh tool result"]);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
    assert.deepEqual(JSON.parse(await readText(join(root, "exchanges", "0001", "tool-events.json"))), evidence.events);
    assert.equal(await harness.calls(), 1);
  } finally {
    await harness.dispose();
  }
});

test("#772: early replay ledger overflow withholds new-turn observations but not the review", async () => {
  const harness = await createHarness();
  const session = "session-observed-early-overflow";
  const { coordinator } = harness;
  const send = (event: NativeReviewRequest, promptId: string) => coordinator.onReviewRequest({ ...event, promptId }, newAbortSignal().signal);
  try {
    await send(ups(session), "turn-a");
    for (let i = 0; i < MAX_UNCLAIMED_TOOL_IDS; i++) {
      coordinator.noteToolObservation(observation(session, "other-unclaimed-turn", `tool-${i}`, "early tool"));
    }
    const overflow = observation(session, "turn-b", "overflow", "untracked early tool");
    coordinator.noteToolObservation(overflow);
    const opening = send(ups(session), "turn-b");
    coordinator.notePeerMessage(session, "confirmed during overflow", () => true);
    assert.deepEqual(await opening, { action: "allow" });
    coordinator.noteToolObservation(overflow);
    coordinator.noteToolObservation(observation(session, "turn-b", "new", "new tool"));
    await writeFile(join(harness.workspace, "index.ts"), "independently qualified edit\n");
    coordinator.noteToolActivity(session, { toolName: "Write" });
    const { evidence } = await observationBundle(await send(stop(session), "turn-b"));
    assert.deepEqual(evidence.events, []);
    assert.equal(evidence.toolObservationRevision, 0);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /confirmed peer report/i);
    assert.equal(await harness.calls(), 1);
  } finally {
    await harness.dispose();
  }
});

test("#772: a correction's historical display paths agree with its bundle coverage when new events are withheld", async () => {
  const harness = await createHarness();
  const session = "session-observed-origin-context";
  const turn = "prompt";
  const send = (event: NativeReviewRequest) => harness.coordinator.onReviewRequest({ ...event, promptId: turn }, newAbortSignal().signal);
  try {
    harness.config = { ...harness.config, maxCorrectionCycles: 0 };
    await harness.setMode("needs_changes");
    await send(ups(session));
    harness.coordinator.noteToolObservation(observation(session, turn, "origin", "origin edit"));
    await writeFile(join(harness.workspace, "index.ts"), "first review\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const first = await send(stop(session));
    assert.equal(first.action, "block");
    assert.match(first.userMessage ?? "", /correction cap reached/);

    await harness.setMode("pass");
    harness.coordinator.noteToolObservation(observation(session, turn, "response", "withheld response"));
    await writeFile(join(harness.workspace, "index.ts"), "independently qualified response edit\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const { evidence, invocation } = await observationBundle(await send({ ...stop(session), stopHookActive: true }), "0002");
    assert.deepEqual(evidence.events.map((event) => event.summary), ["origin edit call", "origin edit result"]);
    assert.equal(evidence.toolObservationRevision, 1);
    assert.doesNotMatch(evidence.markdown, /No structured mutation-path observations retained/);
    assert.match(await readText(join(invocation, "request.md")), /bounded and best-effort/);
  } finally {
    await harness.dispose();
  }
});

for (const loss of ["late observation", "payload-free gap"] as const) {
  test(`#772: a ${loss} after receipt is disclosed only at the next cut`, async () => {
    const backend = loss === "late observation" ? "claude" : "codex";
    const harness = await createHarness({ backend });
    const session = "session-observed-gap-cutoff";
    const turn = "prompt";
    // Exact capture scope: the second review follows a pass, so only the
    // response's own admitted write ("second edit") may rearm it.
    const send = (event: NativeReviewRequest) =>
      harness.coordinator.onReviewRequest(observationCut(backend, event, turn), newAbortSignal().signal, true);
    try {
      await send(ups(session));
      harness.coordinator.noteToolObservation(observation(session, turn, "first", "first edit"));
      await writeFile(join(harness.workspace, "index.ts"), "first review\n");
      harness.coordinator.noteToolActivity(session, { toolName: "Write" });
      const stopping = send(stop(session));
      if (loss === "late observation") harness.coordinator.noteToolObservation(observation(session, turn, "unseen", "after the cut"));
      else harness.coordinator.noteToolObservationGap(session, turn);
      const first = await observationBundle(await stopping);
      assert.deepEqual(first.evidence.events.map((event) => event.summary), ["first edit call", "first edit result"]);
      assert.deepEqual(first.evidence.toolObservabilityNotes, []);

      harness.coordinator.noteToolObservation(observation(session, turn, "second", "second edit"));
      await writeFile(join(harness.workspace, "index.ts"), "second review\n");
      harness.coordinator.noteToolActivity(session, { toolName: "Write" });
      const second = await observationBundle(await send({ ...stop(session), stopHookActive: true }), "0002");
      assert.deepEqual(second.evidence.events.map((event) => event.summary),
        ["first edit call", "first edit result", "second edit call", "second edit result"]);
      assert.match(second.evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
      assert.deepEqual(readReviewerEvidence(first.invocation), first.evidence);
    } finally {
      await harness.dispose();
    }
  });
}

test("#772: a matching retry after a cancelled cutoff retains its staged events and discloses late loss", async () => {
  const harness = await createHarness({ backend: "codex" });
  const { coordinator } = harness;
  const session = "session-gap-cancel";
  const turn = "root-turn";
  const send = (event: NativeReviewRequest, signal = newAbortSignal().signal) =>
    coordinator.onReviewRequest(observationCut("codex", event, turn), signal);
  try {
    await send(ups(session));
    coordinator.noteToolObservation(observation(session, turn, "item", "staged"));
    await writeFile(join(harness.workspace, "index.ts"), "pending review\n");
    coordinator.noteToolActivity(session, { toolName: "Write" });
    const cancel = newAbortSignal();
    const stopping = send(stop(session), cancel.signal);
    coordinator.noteToolObservationGap(session, turn);
    cancel.abort(); // Receipt sealed the intake, but settlement never ran.
    assert.deepEqual(await stopping, { action: "allow" });
    assert.equal(await harness.calls(), 0);
    const { evidence } = await observationBundle(await send(stop(session)));
    assert.deepEqual(evidence.events.map((event) => [event.exchangeSequence, event.summary]), [[1, "staged call"], [1, "staged result"]]);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
    assert.doesNotMatch(evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
    assert.equal(await harness.calls(), 1);
  } finally {
    await harness.dispose();
  }
});

test("#772: late loss reaches a matching retry after the cancelled reviewer consumed the fragment intake", async (t) => {
  const harness = await createHarness({ backend: "codex", liveReviewerDelay: true, reviewerDelayMs: 10_000 });
  const { coordinator } = harness;
  const session = "session-gap-cancel-reviewer";
  const turn = "root-turn";
  const send = (event: NativeReviewRequest, signal = newAbortSignal().signal) =>
    coordinator.onReviewRequest(observationCut("codex", event, turn), signal);
  const realCreate = reviewBundle.createReviewBundle;
  let firstEvidencePath: string | undefined;
  t.mock.method(reviewBundle, "createReviewBundle", async (input: reviewBundle.ReviewBundleInput) => {
    const bundle = await realCreate(input);
    firstEvidencePath ??= join(bundle.invocationDir, "evidence.json");
    return bundle;
  });
  try {
    await send(ups(session));
    coordinator.noteToolObservation(observation(session, turn, "item", "reviewed"));
    await writeFile(join(harness.workspace, "index.ts"), "pending review\n");
    coordinator.noteToolActivity(session, { toolName: "Write" });
    const cancel = newAbortSignal();
    const stopping = send(stop(session), cancel.signal);
    await waitFor(async () => await harness.calls() === 1);
    assert.ok(firstEvidencePath);
    const firstEvidenceText = await readText(firstEvidencePath);
    const firstEvidence = readReviewerEvidence(dirname(firstEvidencePath));
    assert.deepEqual(firstEvidence.toolObservabilityNotes, []);
    coordinator.noteToolObservationGap(session, turn);
    assert.equal(await readText(firstEvidencePath), firstEvidenceText, "the in-flight bundle did not change");
    cancel.abort();
    assert.deepEqual(await stopping, { action: "allow" });
    await harness.setDelay!(0);
    const { evidence } = await observationBundle(await send(stop(session)), "0002");
    assert.deepEqual(evidence.events, firstEvidence.events, "retry does not replay the consumed fragments");
    assert.match(evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("#772: an exact gap note does not follow a fresh turn in the same retained window", async () => {
  const harness = await createHarness({ backend: "codex" });
  const { coordinator } = harness;
  const session = "session-gap-fresh-exchange";
  const send = (event: NativeReviewRequest, turn: string) => coordinator.onReviewRequest(observationCut("codex", event, turn), newAbortSignal().signal);
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
    await send(ups(session), "original");
    coordinator.noteToolObservation(observation(session, "original", "item", "original"));
    coordinator.noteToolObservationGap(session, "original");
    await writeFile(join(harness.workspace, "index.ts"), "first review\n");
    coordinator.noteToolActivity(session, { toolName: "Write" });
    const first = await observationBundle(await send(stop(session), "original"));
    const incomplete = /incomplete.*call or result/;
    assert.match(first.evidence.toolObservabilityNotes.join("\n"), incomplete);

    await send(ups(session, "make another edit"), "fresh");
    coordinator.noteToolObservation(observation(session, "fresh", "item", "fresh"));
    await writeFile(join(harness.workspace, "index.ts"), "second review\n");
    coordinator.noteToolActivity(session, { toolName: "Write" });
    const second = await observationBundle(await send(stop(session), "fresh"), "0002");
    assert.equal(second.root, first.root, "the new turn shares the retained review window");
    assert.deepEqual(second.evidence.events.filter((event) => event.exchangeSequence === 2).map((event) => event.summary),
      ["fresh call", "fresh result"]);
    assert.doesNotMatch(second.evidence.toolObservabilityNotes.join("\n"), incomplete);
    assert.deepEqual(readReviewerEvidence(first.invocation), first.evidence);
  } finally {
    await harness.dispose();
  }
});

test("#772: a fresh prompt after a pass retains matching evidence in an independently qualified snapshot review with fallback Off", async () => {
  const harness = await createHarness();
  const session = "session-observed-snapshot-only";
  const send = (event: NativeReviewRequest, promptId: string) => harness.coordinator.onReviewRequest({ ...event, promptId }, newAbortSignal().signal);
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
    await send(ups(session), "original");
    await writeFile(join(harness.workspace, "index.ts"), "first review\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const first = await observationBundle(await send(stop(session), "original"));
    assert.deepEqual(first.evidence.events, []);

    await send(ups(session, "make another edit"), "fresh");
    harness.coordinator.noteToolObservation(observation(session, "fresh", "edit", "fresh edit"));
    await writeFile(join(harness.workspace, "index.ts"), "independent second edit\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const second = await observationBundle(await send(stop(session), "fresh"), "0002");
    assert.match(await readText(join(second.invocation, "request.md")), /Review evidence method: Tools \+ workspace changes/);
    assert.deepEqual(second.evidence.events.map((event) => [event.exchangeSequence, event.summary]),
      [[2, "fresh edit call"], [2, "fresh edit result"]]);
    assert.deepEqual(JSON.parse(await readText(join(first.root, "exchanges", "0002", "tool-events.json"))), second.evidence.events);
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("#772: a mismatched held Stop cannot promote or reopen an interval", async () => {
  const harness = await createHarness();
  const session = "session-unmatched";
  // Exact capture scope, so the only thing keeping the post-pass Stop below
  // from rearming review is that no interval admitted its late observations.
  const send = (event: NativeReviewRequest, promptId: string) =>
    harness.coordinator.onReviewRequest({ ...event, promptId }, newAbortSignal().signal, true);
  try {
    await send(ups(session), "prompt-a");
    harness.coordinator.noteToolObservation(observation(session, "prompt-a", "before", "mismatched cut"));
    await writeFile(join(harness.workspace, "index.ts"), "first state\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const first = await observationBundle(await send(stop(session), "prompt-b"));
    assert.deepEqual(first.evidence.events, []);
    assert.match(first.evidence.toolObservabilityNotes.join("\n"), /No matching.*not establish that no tools ran/);
    assert.match(await readText(join(first.invocation, "request.md")), /an empty tool-event record means those calls were not observed/);
    harness.coordinator.noteToolObservation(observation(session, "prompt-a", "late", "old binding"));
    harness.coordinator.noteToolObservation(observation(session, "prompt-b", "late", "unarmed response"));
    await writeFile(join(harness.workspace, "index.ts"), "second state\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    // #316 under #754: this Stop answers the pass. Had either late write been
    // promoted into a reopened interval, it would be this Stop's own admitted
    // write and would rearm review; reported activity plus drift cannot.
    const second = await send(stop(session), "prompt-b");
    assert.equal(second.action, "allow", "no late observation was admitted to rearm the passed review");
    assert.match(second.userMessage ?? "", /Unattributed changes were detected after review 1 passed/,
      "the unreviewed post-pass change is disclosed, not certified");
    assert.equal(await harness.calls(), 1, "no reviewer ran for observations no interval admitted");
  } finally {
    await harness.dispose();
  }
});

test("#1260: a malformed fragment is disclosed and costs no other observation past 200 events", async () => {
  const harness = await createHarness();
  const session = "session-bounded";
  const send = (event: NativeReviewRequest) => harness.coordinator.onReviewRequest({ ...event, promptId: "prompt" }, newAbortSignal().signal);
  try {
    await send(ups(session));
    const malformed = observation(session, "prompt", "first", "partial");
    harness.coordinator.noteToolObservation({ ...malformed, incomplete: true, call: { ...malformed.call!, detail: "x".repeat(50_001) } });
    for (let i = 0; i < 125; i++) {
      harness.coordinator.noteToolObservation(observation(session, "prompt", `item-${i}`, `item ${i}`));
    }
    await writeFile(join(harness.workspace, "index.ts"), "reviewable change\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const { evidence } = await observationBundle(await send(stop(session)));
    assert.deepEqual(evidence.events.map((event) => event.summary), ["partial result",
      ...Array.from({ length: 125 }, (_, index) => [`item ${index} call`, `item ${index} result`]).flat()]);
    assert.doesNotMatch(evidence.toolObservabilityNotes.join("\n"), /observation limit was reached/);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
  } finally {
    await harness.dispose();
  }
});

test("#772: cancellation preserves admitted evidence without adding post-cut results on retry", async () => {
  const harness = await createHarness({ liveReviewerDelay: true, reviewerDelayMs: 10_000 });
  const session = "session-observed-cancel";
  const turn = "prompt";
  const send = (event: NativeReviewRequest, signal = newAbortSignal().signal) => harness.coordinator.onReviewRequest({ ...event, promptId: turn }, signal);
  try {
    await send(ups(session));
    const item = observation(session, turn, "interrupted", "retained");
    harness.coordinator.noteToolObservation({ ...item, result: undefined });
    await writeFile(join(harness.workspace, "index.ts"), "not yet reviewed\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const cancel = newAbortSignal();
    const running = send(stop(session), cancel.signal);
    await waitFor(async () => await harness.calls() === 1); // The real invocation already has its bundle.
    harness.coordinator.noteToolObservation({ ...item, call: undefined });
    harness.coordinator.noteToolObservation(observation(session, turn, "late", "after cutoff"));
    cancel.abort();
    assert.deepEqual(await running, { action: "allow" });
    await harness.setDelay!(0);
    const { evidence } = await observationBundle(await send(stop(session)), "0002");
    assert.deepEqual(evidence.events.map((event) => [event.exchangeSequence, event.summary]), [[1, "retained call"]]);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("#772: a future tool first seen during a cancelled reviewer cannot replay after its prompt arms", async () => {
  const harness = await createHarness({ liveReviewerDelay: true, reviewerDelayMs: 10_000 });
  const session = "session-observed-replay-during-review";
  const { coordinator } = harness;
  const send = (event: NativeReviewRequest, promptId: string, signal = newAbortSignal().signal) =>
    coordinator.onReviewRequest({ ...event, promptId }, signal);
  try {
    await send(ups(session), "turn-a");
    await writeFile(join(harness.workspace, "index.ts"), "reviewable edit\n");
    coordinator.noteToolActivity(session, { toolName: "Write" });
    const cancel = newAbortSignal();
    const stopping = send(stop(session), "turn-a", cancel.signal);
    // A real invocation is running, so the shared core already completed A's exchange.
    await waitFor(async () => await harness.calls() === 1);
    const early = observation(session, "turn-b", "tool-x", "early during review");
    coordinator.noteToolObservation(early);
    cancel.abort();
    assert.deepEqual(await stopping, { action: "allow" });

    await harness.setDelay!(0);
    await send(ups(session, "continue in turn B"), "turn-b");
    coordinator.noteToolObservation(early);
    coordinator.noteToolObservation(observation(session, "turn-b", "tool-y", "fresh tool"));
    const { evidence, root } = await observationBundle(await send(stop(session), "turn-b"), "0002");
    assert.deepEqual(evidence.events.map((event) => [event.exchangeSequence, event.summary]),
      [[2, "fresh tool call"], [2, "fresh tool result"]]);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
    assert.deepEqual(JSON.parse(await readText(join(root, "exchanges", "0002", "tool-events.json"))), evidence.events);
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("#772: a future tool first seen during a cancelled transmission cannot replay after its prompt arms", async (t) => {
  const harness = await createHarness();
  const session = "session-observed-replay-during-render";
  const { coordinator } = harness;
  const send = (event: NativeReviewRequest, promptId: string, signal = newAbortSignal().signal) =>
    coordinator.onReviewRequest({ ...event, promptId }, signal);
  const early = observation(session, "turn-b", "tool-x", "early during transmission");
  const cancel = newAbortSignal();
  const realRender = reviewTransmissionPass.renderReviewTransmissionMessage;
  let interrupted = false;
  t.mock.method(reviewTransmissionPass, "renderReviewTransmissionMessage", async (...args: Parameters<typeof realRender>) => {
    const rendered = await realRender(...args);
    if (!interrupted) {
      interrupted = true;
      // Review and exchange completion are behind us, but no verdict was committed.
      coordinator.noteToolObservation(early);
      cancel.abort();
    }
    return rendered;
  });
  try {
    await send(ups(session), "turn-a");
    await writeFile(join(harness.workspace, "index.ts"), "reviewable edit\n");
    coordinator.noteToolActivity(session, { toolName: "Write" });
    assert.deepEqual(await send(stop(session), "turn-a", cancel.signal), { action: "allow" });
    assert.equal(interrupted, true);
    assert.equal(await harness.calls(), 1);

    await send(ups(session, "continue in turn B"), "turn-b");
    coordinator.noteToolObservation(early);
    coordinator.noteToolObservation(observation(session, "turn-b", "tool-y", "fresh tool"));
    const { evidence, root } = await observationBundle(await send(stop(session), "turn-b"), "0002");
    assert.deepEqual(evidence.events.map((event) => [event.exchangeSequence, event.summary]),
      [[2, "fresh tool call"], [2, "fresh tool result"]]);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
    assert.deepEqual(JSON.parse(await readText(join(root, "exchanges", "0002", "tool-events.json"))), evidence.events);
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("#772: a cancelled Stop before its slot preserves sealed evidence across a new prompt in the same exchange", async () => {
  const harness = await createHarness();
  const session = "session-observed-queued-abort";
  const send = (event: NativeReviewRequest, promptId: string, signal = newAbortSignal().signal) =>
    harness.coordinator.onReviewRequest({ ...event, promptId }, signal);
  try {
    await send(ups(session), "original");
    harness.coordinator.noteToolObservation(observation(session, "original", "tool", "original sealed"));
    await writeFile(join(harness.workspace, "index.ts"), "still pending\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const cancel = newAbortSignal();
    const stopping = send(stop(session), "original", cancel.signal);
    cancel.abort(); // The matching cut ran synchronously, but its chained handler did not.
    const arming = send(ups(session, "follow-up in the same window"), "fresh");
    assert.deepEqual(await stopping, { action: "allow" });
    assertOwedDisconnect(await arming, "review");
    assert.equal(await harness.calls(), 0);

    harness.coordinator.noteToolObservation(observation(session, "original", "late", "late original"));
    harness.coordinator.noteToolObservation(observation(session, "fresh", "tool", "fresh prompt"));
    const { evidence, root } = await observationBundle(await send(stop(session), "fresh"));
    assert.deepEqual(evidence.events.map((event) => [event.exchangeSequence, event.summary]), [
      [1, "original sealed call"], [1, "original sealed result"], [1, "fresh prompt call"], [1, "fresh prompt result"],
    ]);
    assert.deepEqual(JSON.parse(await readText(join(root, "exchanges", "0001", "tool-events.json"))), evidence.events);
    assert.equal(await harness.calls(), 1);
  } finally {
    await harness.dispose();
  }
});

test("#1260: after a cancelled Stop, a fresh prompt adds to a sealed intake past 200 events", async () => {
  const harness = await createHarness();
  const session = "session-sealed-identity-budget";
  const send = (event: NativeReviewRequest, promptId: string, signal = newAbortSignal().signal) =>
    harness.coordinator.onReviewRequest({ ...event, promptId }, signal);
  const named = (toolId: string): NativeReviewToolObservation => ({
    sessionId: session, turnId: "original", toolId, incomplete: true,
    result: claudeReviewIdentityEvidence("ToolSearch", toolId, false),
  });
  try {
    await send(ups(session), "original");
    harness.coordinator.noteToolObservation(observation(session, "original", "tool", "original sealed"));
    for (let index = 0; index < 240; index += 1) harness.coordinator.noteToolObservation(named(`toolu_n${index}`));
    await writeFile(join(harness.workspace, "index.ts"), "still pending\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const cancel = newAbortSignal();
    const stopping = send(stop(session), "original", cancel.signal);
    cancel.abort(); // The matching cut sealed the whole batch, but its chained handler did not run.
    const arming = send(ups(session, "follow-up in the same window"), "fresh");
    assert.deepEqual(await stopping, { action: "allow" });
    assertOwedDisconnect(await arming, "review");

    harness.coordinator.noteToolObservation(observation(session, "fresh", "tool", "fresh prompt"));
    const { evidence } = await observationBundle(await send(stop(session), "fresh"));
    assert.deepEqual(evidence.events.map((event) => event.summary.startsWith("[payload") ? event.observationId : event.summary), [
      "original sealed call", "original sealed result", ...Array.from({ length: 240 }, (_, index) => `toolu_n${index}`),
      "fresh prompt call", "fresh prompt result",
    ]);
    assert.doesNotMatch(evidence.toolObservabilityNotes.join("\n"), /limit was reached|identities were omitted/);
  } finally {
    await harness.dispose();
  }
});

for (const interruptedBy of ["writer deferral", "checkpoint cancellation"] as const) {
  test(`#772: a ${interruptedBy} cannot make a fresh prompt eligible through retained fallback events`, async () => {
    let holdComparison = false;
    let enterComparison!: () => void;
    let releaseComparison!: () => void;
    const entered = new Promise<void>((resolve) => { enterComparison = resolve; });
    const held = new Promise<void>((resolve) => { releaseComparison = resolve; });
    const harness = await createHarness({ observeBaselineVerification: () => {
      if (!holdComparison) return;
      holdComparison = false;
      enterComparison();
      return held;
    } });
    const session = "session-observed-fallback";
    const send = (event: NativeReviewRequest, promptId: string, signal = newAbortSignal().signal) =>
      harness.coordinator.onReviewRequest({ ...event, promptId }, signal);
    let undoFailure: (() => Promise<void>) | undefined;
    try {
      await send(ups(session), "original");
      harness.coordinator.noteToolObservation(observation(session, "original", "first", "initial canonical"));
      await writeFile(join(harness.workspace, "index.ts"), "reviewed\n");
      harness.coordinator.noteToolActivity(session, { toolName: "Write" });
      await observationBundle(await send(stop(session), "original"));

      harness.coordinator.noteToolObservation(observation(session, "original", "response", "pending response"));
      await writeFile(join(harness.workspace, "index.ts"), "changed in response\n");
      harness.coordinator.noteToolActivity(session, { toolName: "Write" });
      const response = { ...stop(session), stopHookActive: true };
      if (interruptedBy === "writer deferral") {
        harness.background = { state: "running", count: 1 };
        const deferred = await send(response, "original");
        assert.equal(deferred.action, "allow");
        assert.match(deferred.userMessage ?? "", /deferred while 1 background task/);
        harness.background = { state: "idle" };
      } else {
        holdComparison = true;
        const cancel = newAbortSignal();
        const stopping = send(response, "original", cancel.signal);
        await within("response reached checkpoint verification", 5_000, entered);
        cancel.abort();
        assert.deepEqual(await within("cancelled response answered", 5_000, stopping), { action: "allow" });
        releaseComparison();
      }
      assert.equal(await harness.calls(), 1);

      // This prompt shares the exchange but prevents the same-pass override.
      await send(ups(session, "apply fresh guidance"), "fresh");
      undoFailure = await breakCapture(harness);
      const fallback = await send(stop(session), "fresh");
      assert.equal(fallback.action, "allow", "neither exchange evidence nor earlier canonical events can earn a fallback review");
      assert.match(fallback.userMessage ?? "", /snapshot-failure fallback/);
      assert.equal(await harness.calls(), 1, "no reviewer launched for the fallback response");
    } finally {
      releaseComparison();
      await undoFailure?.();
      await harness.dispose();
    }
  });
}

test("#772: a flag-less root Stop replay cannot claim reopened response observations", async () => {
  const harness = await createHarness({ backend: "codex" });
  const session = "session-observed-replay";
  const turn = "root-turn";
  // Exact capture scope, so a replay that DID claim the reopened response
  // interval would carry that interval's admitted write and rearm review.
  const send = (event: NativeReviewRequest, turnId = turn) =>
    harness.coordinator.onReviewRequest(observationCut("codex", event, turnId), newAbortSignal().signal, true);
  const rootStop = stop(session);
  try {
    await send(ups(session));
    harness.coordinator.noteToolObservation(observation(session, turn, "root", "original root"));
    await writeFile(join(harness.workspace, "index.ts"), "reviewed\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const first = await observationBundle(await send(rootStop));
    assert.deepEqual(first.evidence.events.map((event) => event.summary), ["original root call", "original root result"]);

    harness.coordinator.noteToolObservation(observation(session, turn, "response", "unclaimed response"));
    await writeFile(join(harness.workspace, "index.ts"), "response edit\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    // This cut proves no continuation, so the response's write is not this
    // Stop's own admitted observation. #316 under #754: after a pass, reported
    // activity and drift alone no longer rearm the legacy snapshot review.
    const second = await send(rootStop);
    assert.equal(second.action, "allow", "the flag-less replay claimed no response observation");
    assert.match(second.userMessage ?? "", /this turn was not reviewed/,
      "the unreviewed post-pass change is disclosed, not certified");
    assert.equal(await harness.calls(), 1, "no reviewer ran on an unclaimed observation");

    // #1211: the replay did not spend that write either. Its own exchange still owes it.
    await send(ups(session, "chat only"), "next");
    const owed = await observationBundle(await send(stop(session), "next"), "0002");
    assert.deepEqual(owed.evidence.events.slice(-2).map((event) => [event.exchangeSequence, event.summary]),
      [[2, "unclaimed response call"], [2, "unclaimed response result"]]);
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("#772: a late queued Stop cannot relabel the exchange opened by an earlier verdict", async () => {
  const harness = await createHarness({ reviewerDelayMs: 150 });
  const session = "session-observed-queued";
  const turn = "prompt";
  const send = (event: NativeReviewRequest) => harness.coordinator.onReviewRequest({ ...event, promptId: turn }, newAbortSignal().signal);
  try {
    await send(ups(session));
    harness.coordinator.noteToolObservation(observation(session, turn, "first", "first interval"));
    await writeFile(join(harness.workspace, "index.ts"), "first review\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    const first = send(stop(session));
    await waitFor(async () => await harness.calls() === 1);
    const duplicate = send(stop(session));
    assert.equal((await first).action, "block");
    assert.equal((await duplicate).action, "allow");
    assert.equal(await harness.calls(), 1);
    assert.deepEqual(await harness.records(), [], "the unchanged exchange still closes under the existing acceptance rules");
  } finally {
    await harness.dispose();
  }
});

test("#772: unrecognized structured evidence neither triggers review nor does a late write keep a passed window open", async () => {
  const harness = await createHarness();
  const session = "session-observed-eligibility";
  const send = (event: NativeReviewRequest, promptId: string) => harness.coordinator.onReviewRequest({ ...event, promptId }, newAbortSignal().signal);
  try {
    await send(ups(session), "nonqualifying");
    harness.coordinator.noteToolObservation({ ...claudeTool(session, "only-structured", "Bash", { command: "./tool --sync" }, "stdout:\nok"),
      turnId: "nonqualifying" });
    await writeFile(join(harness.workspace, "index.ts"), "not qualified\n");
    assert.equal((await send(stop(session), "nonqualifying")).action, "allow");
    assert.equal(await harness.calls(), 0);

    await send(ups(session), "qualifying");
    await writeFile(join(harness.workspace, "index.ts"), "now qualified\n");
    harness.coordinator.noteToolActivity(session, { toolName: "Write" });
    assert.equal((await send(stop(session), "qualifying")).action, "block");
    harness.coordinator.noteToolObservation(observation(session, "qualifying", "only-structured", "not fresh activity"));
    assert.equal((await send(stop(session), "qualifying")).action, "allow");
    assert.equal(await harness.calls(), 1);
    assert.deepEqual(await harness.records(), []);
  } finally {
    await harness.dispose();
  }
});

for (const unavailable of ["off", "unreadable", "configured Tools only"] as const) {
  test(`#772: ${unavailable} at the next held boundary cannot review staged observations`, async () => {
    const harness = await createHarness();
    const session = "session-observed-settings";
    const send = (event: NativeReviewRequest, promptId: string) => harness.coordinator.onReviewRequest({ ...event, promptId }, newAbortSignal().signal);
    const config = harness.config;
    const old = observation(session, "old", "item", "old window");
    try {
      await send(ups(session), "old");
      harness.coordinator.noteToolObservation(old);
      if (unavailable === "off") harness.config = { ...config, enabled: false };
      else if (unavailable === "unreadable") harness.settingsUnreadable = true;
      else harness.config = { ...config, review: { ...config.review!, evidence: { primaryToolOnly: true } } };
      harness.coordinator.noteToolObservation(observation(session, "old", "after-setting-change", "old settings"));
      await writeFile(join(harness.workspace, "index.ts"), "not reviewed under these settings\n");
      harness.coordinator.noteToolActivity(session, { toolName: "Write" });
      assert.equal((await send(stop(session), "old")).action, "allow");
      assert.equal(await harness.calls(), 0);
      assert.deepEqual(await harness.records(), []);

      harness.config = config;
      harness.settingsUnreadable = false;
      await send(ups(session), "old"); // Replayed prompt cannot arm an observation interval.
      harness.coordinator.noteToolObservation(old);
      await send(ups(session), "fresh");
      harness.coordinator.noteToolObservation(old);
      harness.coordinator.noteToolObservation(observation(session, "fresh", "item", "fresh window"));
      await writeFile(join(harness.workspace, "index.ts"), "review under recovered settings\n");
      harness.coordinator.noteToolActivity(session, { toolName: "Write" });
      const { evidence } = await observationBundle(await send(stop(session), "fresh"));
      assert.deepEqual(evidence.events.map((event) => event.summary), ["fresh window call", "fresh window result"]);
    } finally {
      await harness.dispose();
    }
  });
}

// ---------------------------------------------------------------------------
// #803: the shared core this file runs against
//
// #1210: an eligible snapshot-failure fallback still needs real work. A turn whose
// own recognized mutation call was observed, with its writers verified idle,
// GENUINELY REVIEWS exactly once, on the labelled Tools only basis with its missing
// coverage disclosed. Bare activity, reads, and chat never do. Every fixture below
// asserts that contract against the real shared settlement.
// ---------------------------------------------------------------------------

/**
 * The landed core's outcome for an eligible initial fallback: the reviewer really
 * ran once on the Tools only (snapshot-failure fallback) basis, its real `pass`
 * transmission was delivered, and the user channel names the basis and the
 * coverage that basis cannot have. The reviewer's own input carries the same
 * basis, and the assistant's claim is in the evidence it was given.
 */
async function assertInitialFallbackPass(harness: Harness, verdict: NativeReviewVerdict): Promise<void> {
  assert.equal(verdict.action, "block", "the real passing transmission was delivered");
  assert.equal(await harness.calls(), 1, "exactly one reviewer ran");
  assert.match(verdict.userMessage ?? "", /^review gate: passed/);
  assert.match(verdict.userMessage ?? "", /Tools only \(snapshot-failure fallback\)/);
  assert.doesNotMatch(verdict.userMessage ?? "", /No structured tool observations were collected/);
  assert.match(verdict.userMessage ?? "", /NOT certification of an exact workspace snapshot/);
  const pass = join(bundleDirOf(verdict.reason!), "reviews", "0001");
  assert.match(await readText(join(pass, "request.md")), /Tools only \(snapshot-failure fallback\)/);
  const evidence = JSON.stringify(readReviewerEvidence(pass));
  assert.match(evidence, /I changed index\.ts\./);
  assert.match(evidence, /recognized write call/, "the observed write that made the turn eligible");
}

// ---------------------------------------------------------------------------
// Structural invariants
// ---------------------------------------------------------------------------

test("the coordinator and its whole import closure stay Pi-free", async () => {
  const source = await readText(join(process.cwd(), "src", "session-host", "native-review-coordinator.ts"));
  // Every import the module actually writes, in either supported syntax.
  const specifiers = [...source.matchAll(/(?:from|require\()\s*"([^"]+)"/g)].map((match) => match[1]!);
  assert.ok(specifiers.length > 0, "the module has imports to check");
  for (const specifier of specifiers) {
    assert.equal(specifier.startsWith("@earendil-works/"), false, `the coordinator imports ${specifier}`);
    assert.equal(specifier.startsWith("@mariozechner/"), false, `the coordinator imports ${specifier}`);
    assert.equal(specifier.includes("activation"), false, `the coordinator imports ${specifier}`);
    assert.notEqual(specifier, "./index", "the coordinator never reaches the Pi extension entrypoint");
    assert.notEqual(specifier, "../index", "the coordinator never reaches the Pi extension entrypoint");
  }

  // The stronger claim, checked on the real module graph this test process
  // loaded: nothing under a Pi package name is in the require cache.
  const loaded = Object.keys(require.cache ?? {});
  const piModules = loaded.filter((path) => path.includes("node_modules")
    && (path.includes("node_modules/@earendil-works") || path.includes("node_modules/@mariozechner")));
  assert.deepEqual(piModules, [], "loading the coordinator must never pull a Pi package into the process");
});

test("every review host renders and records through the shared steps, not a copy", async () => {
  for (const [path, records] of [
    [["activation", "review-turn.ts"], true],
    [["commands.ts"], true],
    [["session-host", "native-review-coordinator.ts"], true],
    // Workers only render here; their lifecycles own their recording.
    [["execution", "wave-worker-lifecycle.ts"], false],
  ] as const) {
    const host = await readText(join(process.cwd(), "src", ...path));
    const name = path.join("/");
    assert.ok(host.includes("renderReviewTransmissionMessage("), `${name} renders through the shared step`);
    assert.equal(host.includes("createReviewTransmissionMessage"), false, `${name} never rebuilds the render input`);
    assert.equal(host.includes("recordReviewTransmissionPass("), records, `${name} records through the shared step`);
    assert.equal(host.includes("recordReviewerFeedbackAndArmExchange"), false, `${name} never rebuilds the recording details`);
  }
});

test("the coordinator module never carries a search-exclusion special case", async () => {
  const source = await readText(join(process.cwd(), "src", "session-host", "native-review-coordinator.ts"));
  assert.equal(source.includes(".terraform"), false);
});

// ---------------------------------------------------------------------------
// The toggle
// ---------------------------------------------------------------------------

test("automatic review stays off until the backend's own toggle is on", async () => {
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, primaryClaudeCodeEnabled: false, primaryCodexEnabled: true } };
    const off = await harness.coordinator.onReviewRequest(ups("session-off"), newAbortSignal().signal);
    assert.deepEqual(off, { action: "allow" }, "off is off: no reviewer, no notice");
    assert.equal(await harness.calls(), 0);
    assert.deepEqual(await harness.records(), [], "an off row never captures a baseline");

    // The other backend's switch does not answer for this one.
    harness.config = { ...harness.config, review: { ...harness.config.review!, primaryClaudeCodeEnabled: true, primaryCodexEnabled: false } };
    const codex = await harness.coordinator.onReviewRequest({ ...ups("session-off"), backend: "codex" }, newAbortSignal().signal);
    assert.deepEqual(codex, { action: "allow" });
    assert.equal(await harness.calls(), 0);

    // The master setting wins over both per-row switches.
    harness.config = { ...harness.config, enabled: false };
    const master = await harness.coordinator.onReviewRequest(ups("session-off"), newAbortSignal().signal);
    assert.deepEqual(master, { action: "allow" });
    assert.equal(await harness.calls(), 0);
  } finally {
    await harness.dispose();
  }
});

test("turning the toggle off closes an open window and releases its checkpoint", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-toggle"), newAbortSignal().signal);
    assert.ok((await harness.records()).length > 0, "the prompt armed a baseline");
    harness.config = { ...harness.config, review: { ...harness.config.review!, primaryClaudeCodeEnabled: false } };
    const verdict = await harness.coordinator.onReviewRequest(stop("session-toggle"), newAbortSignal().signal);
    assert.deepEqual(verdict, { action: "allow" }, "off never leaves a notice behind");
    await waitFor(async () => (await harness.records()).length === 0);
  } finally {
    await harness.dispose();
  }
});

test("an unreadable Review configuration allows with a notice and never blocks", async () => {
  const harness = await createHarness({ readConfigThrows: true });
  try {
    const prompt = await harness.coordinator.onReviewRequest(ups("session-config"), newAbortSignal().signal);
    assert.equal(prompt.action, "allow");
    assert.match(prompt.userMessage ?? "", /could not be read/);
    const settled = await harness.coordinator.onReviewRequest(stop("session-config"), newAbortSignal().signal);
    // #736 U19: the notice is one per unreadable stretch, so the next request
    // while settings are still unreadable is the same quiet allow.
    assert.deepEqual(settled, { action: "allow" });
    assert.equal(await harness.calls(), 0);
  } finally {
    await harness.dispose();
  }
});

test("the unreadable-settings notice is said once per unreadable stretch and again after a good read", async () => {
  const harness = await createHarness();
  try {
    harness.settingsUnreadable = true;
    const first = await harness.coordinator.onReviewRequest(ups("session-config-once"), newAbortSignal().signal);
    assert.equal(first.action, "allow");
    assert.match(first.userMessage ?? "", /could not be read/, "the first request of an unreadable stretch warns");
    const second = await harness.coordinator.onReviewRequest(stop("session-config-once"), newAbortSignal().signal);
    assert.deepEqual(second, { action: "allow" }, "a later request of the SAME stretch is a quiet allow");

    // Settings read successfully again — that resets the disclosure — and then
    // fail again, which is a new failure and warns again.
    harness.settingsUnreadable = false;
    const readable = await harness.coordinator.onReviewRequest(ups("session-config-once"), newAbortSignal().signal);
    assert.deepEqual(readable, { action: "allow" }, "a successful read never carries the notice");
    harness.settingsUnreadable = true;
    const again = await harness.coordinator.onReviewRequest(stop("session-config-once"), newAbortSignal().signal);
    assert.equal(again.action, "allow");
    assert.match(again.userMessage ?? "", /could not be read/, "a NEW unreadable read warns again");
    assert.equal(await harness.calls(), 0, "unavailable settings never launch a reviewer");
  } finally {
    await harness.dispose();
  }
});

test("an unreadable-settings request that hangs up never spends the warning", async () => {
  const harness = await createHarness();
  try {
    harness.settingsUnreadable = true;
    const hung = newAbortSignal();
    // Let the unreadable branch return, then hang up before `finish` runs: the
    // branch and `finish` are separate promise reactions, and a verdict `finish`
    // discards must not have consumed the warning.
    harness.configReadHook = () => queueMicrotask(() => hung.abort());
    const cancelled = await harness.coordinator.onReviewRequest(ups("session-config-hangup"), hung.signal);
    harness.configReadHook = undefined;
    assert.deepEqual(cancelled, { action: "allow" }, "a hung-up request carries nothing");
    // A disclosure nobody saw is not a disclosure made: the warning is still due,
    // so the next live request of this conversation says it.
    const next = await harness.coordinator.onReviewRequest(ups("session-config-hangup"), newAbortSignal().signal);
    assert.equal(next.action, "allow");
    assert.match(next.userMessage ?? "", /could not be read/, "the undelivered warning is not spent");
  } finally {
    await harness.dispose();
  }
});

test("the unreadable-settings warning survives superseding its conversation", async () => {
  const harness = await createHarness();
  try {
    harness.settingsUnreadable = true;
    const a1 = await harness.coordinator.onReviewRequest(ups("session-a"), newAbortSignal().signal);
    assert.match(a1.userMessage ?? "", /could not be read/, "A warns once");
    const a2 = await harness.coordinator.onReviewRequest(stop("session-a"), newAbortSignal().signal);
    assert.deepEqual(a2, { action: "allow" }, "A is quiet for the rest of the stretch");
    const b1 = await harness.coordinator.onReviewRequest(ups("session-b"), newAbortSignal().signal);
    assert.match(b1.userMessage ?? "", /could not be read/, "B warns once for its own id");
    // A's conversation object was dropped when B superseded it; the warning is
    // keyed to the id, so resuming A inside the same stretch stays quiet.
    const a3 = await harness.coordinator.onReviewRequest(ups("session-a"), newAbortSignal().signal);
    assert.deepEqual(a3, { action: "allow" }, "resumed A allows quietly");
    const a4 = await harness.coordinator.onReviewRequest(stop("session-a"), newAbortSignal().signal);
    assert.deepEqual(a4, { action: "allow" });
    assert.equal(await harness.calls(), 0);
  } finally {
    await harness.dispose();
  }
});

test("a successful settings read in a cancelled prompt's slot re-arms the unreadable warning", async () => {
  const harness = await createHarness();
  try {
    harness.settingsUnreadable = true;
    const first = await harness.coordinator.onReviewRequest(ups("session-config-recover"), newAbortSignal().signal);
    assert.match(first.userMessage ?? "", /could not be read/);
    const quiet = await harness.coordinator.onReviewRequest(stop("session-config-recover"), newAbortSignal().signal);
    assert.deepEqual(quiet, { action: "allow" });

    // The settings document becomes readable again, and the ONLY read that
    // observes it is the serialized slot of a prompt that was already cancelled.
    harness.settingsUnreadable = false;
    const cancelled = newAbortSignal();
    cancelled.abort();
    const dead = await harness.coordinator.onReviewRequest(ups("session-config-recover"), cancelled.signal);
    assert.deepEqual(dead, { action: "allow" }, "a cancelled prompt still answers a quiet allow");

    // Settings break again: that is a NEW failure, and this conversation was
    // never warned for it.
    harness.settingsUnreadable = true;
    const again = await harness.coordinator.onReviewRequest(ups("session-config-recover"), newAbortSignal().signal);
    assert.equal(again.action, "allow");
    assert.match(again.userMessage ?? "", /could not be read/, "the recovery reset was applied");
  } finally {
    await harness.dispose();
  }
});

test("settings that become unreadable retire the armed window instead of freezing it", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-gap"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-gap", { toolName: "Write" });
    assert.ok((await harness.records()).length > 0, "the conversation is armed with a real checkpoint baseline");

    harness.settingsUnreadable = true;
    const gap = await harness.coordinator.onReviewRequest(stop("session-gap"), newAbortSignal().signal);
    assert.equal(gap.action, "allow");
    assert.match(gap.userMessage ?? "", /could not be read/);
    assert.equal(await harness.calls(), 0, "unavailable settings never launch a reviewer");
    await waitFor(async () => (await harness.records()).length === 0, 5_000);
    assert.deepEqual(
      await harness.records(),
      [],
      "the frozen window and the checkpoint pins behind it are released now, not carried across the gap",
    );

    // Settings are back, and the change made during the gap is still unreviewed —
    // but there is no window left to review it against, so a Stop with no new
    // prompt must not reach a reviewer over a retired baseline.
    harness.settingsUnreadable = false;
    const restored = await harness.coordinator.onReviewRequest(stop("session-gap"), newAbortSignal().signal);
    assert.equal(restored.action, "allow");
    assert.equal(await harness.calls(), 0, "a later Stop never reviews against the retired window");
  } finally {
    await harness.dispose();
  }
});

test("an unsafe conversation id never captures and says automatic review is unavailable", async () => {
  const harness = await createHarness();
  try {
    // #736 U19: an id that cannot be a checkpoint directory is a lane-wide fact,
    // so it is said once per coordinator and every later request is a quiet allow.
    const ids = ["../escape", "a/b", "", ".", "nul"];
    for (const [index, sessionId] of ids.entries()) {
      const verdict = await harness.coordinator.onReviewRequest(ups(sessionId), newAbortSignal().signal);
      assert.equal(verdict.action, "allow");
      if (index === 0) {
        assert.match(verdict.userMessage ?? "", /automatic review is unavailable for this conversation/);
      } else {
        assert.equal(verdict.userMessage, undefined, `${sessionId}: a later unsafe id is a quiet allow`);
      }
    }
    assert.deepEqual(await harness.records(), [], "nothing is ever captured for an unsafe id");
    assert.equal(await harness.calls(), 0);
  } finally {
    await harness.dispose();
  }
});

test("the unsafe-conversation-id notice is said once per coordinator", async () => {
  const harness = await createHarness();
  try {
    const first = await harness.coordinator.onReviewRequest(ups("a/b"), newAbortSignal().signal);
    assert.equal(first.action, "allow");
    assert.match(first.userMessage ?? "", /automatic review is unavailable for this conversation/);
    const second = await harness.coordinator.onReviewRequest(ups("a/b"), newAbortSignal().signal);
    assert.deepEqual(second, { action: "allow" }, "the same unsafe id asked again is a quiet allow");
    const other = await harness.coordinator.onReviewRequest(ups("../escape"), newAbortSignal().signal);
    assert.deepEqual(other, { action: "allow" }, "so is a different unsafe id");
    // The disclosure is per coordinator, not per conversation: a safe request in
    // the same lane is unaffected either way.
    const safe = await harness.coordinator.onReviewRequest(ups("session-after-unsafe"), newAbortSignal().signal);
    assert.deepEqual(safe, { action: "allow" });
    assert.equal((await harness.records()).length, 1, "a safe conversation in the same lane is unaffected");
  } finally {
    await harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Arming on UserPromptSubmit
// ---------------------------------------------------------------------------

test("UserPromptSubmit captures a raw baseline and Stop reviews the change to a pass", async () => {
  const harness = await createHarness();
  try {
    const armed = await harness.coordinator.onReviewRequest(ups("session-raw"), newAbortSignal().signal);
    assert.deepEqual(armed, { action: "allow" });
    const records = await harness.records();
    assert.equal(records.length, 1, "one owned raw checkpoint record for this conversation");
    assert.ok(records[0]!.includes(join("sessions", "pi-review-gate", "session-raw")));

    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-raw", { toolName: "Write" });
    const verdict = await harness.coordinator.onReviewRequest(stop("session-raw"), newAbortSignal().signal);
    assert.equal(verdict.action, "block", "a passing review is transmitted to the model");
    assert.match(verdict.reason ?? "", /PASS|passed/i);
    assert.match(verdict.userMessage ?? "", /^review gate: passed \(/);
    assert.equal(await harness.calls(), 1);

    const bundleDir = bundleDirOf(verdict.reason!);
    assert.ok(await exists(bundleDir), "the bundle survives the turn so the reader can open it");
    // Live acceptance: a native row's tool calls are never recorded as tool
    // events, and the reviewer is told so rather than reading an empty record
    // as "nothing ran".
    const request = await readText(join(bundleDir, "reviews", "0001", "request.md"));
    assert.match(request, /Evidence note: this work was done in a hosted native coding-agent session/);
    assert.match(request, /an empty tool-event record means those calls were not observed/);

    const disposed = await harness.dispose();
    assert.deepEqual(disposed, { unreviewedConversations: 1 },
      "a passed review keeps its window open with its baseline, exactly as a Pi window does");
    assert.deepEqual(await harness.records(), [], "dispose releases every owned checkpoint record");
    assert.equal(await exists(bundleDir), false, "dispose removes the owned review bundle");
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a pass verdict's notice never repeats the review-start progress line (#736 U15)", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-no-progress-line"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-no-progress-line", { toolName: "Write" });
    const verdict = await harness.coordinator.onReviewRequest(stop("session-no-progress-line"), newAbortSignal().signal);
    assert.equal(verdict.action, "block", "the review ran and passed");
    assert.match(verdict.userMessage ?? "", /^review gate: passed \(/);
    // In Pi this line is a LIVE progress notice; a native verdict carries its
    // notices AFTER the verdict, so the start line would read as stale noise.
    assert.doesNotMatch(verdict.userMessage ?? "", /reviewing changes with/);
    assert.doesNotMatch(verdict.userMessage ?? "", /asking reviewers/);
    assert.equal(await harness.calls(), 1, "the review still ran");
  } finally {
    await harness.dispose();
  }
});

test("a Git workspace arms through the checkpoint strategy and reviews to a pass", async () => {
  const harness = await createHarness({ git: true });
  try {
    const before = await execOut(harness);
    await harness.coordinator.onReviewRequest(ups("session-git"), newAbortSignal().signal);
    assert.deepEqual(await harness.records(), [], "a Git workspace pins a checkpoint, it never writes a raw record");
    assert.notEqual((await execOut(harness)).trim(), before.trim(), "the review armed a checkpoint ref");

    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-git", { toolName: "Write" }); // U21: a change alone is no longer a review
    const verdict = await harness.coordinator.onReviewRequest(stop("session-git"), newAbortSignal().signal);
    assert.equal(verdict.action, "block");
    assert.match(verdict.userMessage ?? "", /^review gate: passed/);

    const disposed = await harness.dispose();
    assert.deepEqual(disposed, { unreviewedConversations: 1 });
    await waitFor(async () => (await execOut(harness)).trim() === before.trim(), 5_000);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

function execOut(harness: Pick<Harness, "workspace">): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["for-each-ref", "--format=%(refname)"], { cwd: harness.workspace, env: gitEnv() },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

test("a Stop with no armed window allows with no notice", async () => {
  const harness = await createHarness();
  try {
    const verdict = await harness.coordinator.onReviewRequest(stop("session-never-armed"), newAbortSignal().signal);
    assert.deepEqual(verdict, { action: "allow" });
    assert.equal(await harness.calls(), 0);
  } finally {
    await harness.dispose();
  }
});

test("an unchanged turn allows without launching a reviewer", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-clean"), newAbortSignal().signal);
    harness.coordinator.noteToolActivity("session-clean", { toolName: "Write" });
    const verdict = await harness.coordinator.onReviewRequest(stop("session-clean"), newAbortSignal().signal);
    assert.deepEqual(verdict, { action: "allow" });
    assert.equal(await harness.calls(), 0, "no change means no reviewer");
  } finally {
    await harness.dispose();
  }
});

/**
 * The raw checkpoint capture's own per-entry cap, mirrored from
 * `src/review-checkpoint.ts`. It is a constant in the capture code rather than
 * a setting, so a test that has to exceed it names it here.
 */
const RAW_CAPTURE_MAX_ENTRY_BYTES = 512 * 1024 * 1024;

/**
 * Make the next capture fail with an eligible acquisition failure on every
 * platform; returns the undo.
 *
 * `captureReviewCheckpoint` refuses an untracked entry whose `stat` size is
 * over its capture cap before it reads a byte, from the content stage of
 * acquisition, so the outcome is exactly the acquisition failure the fallback
 * is defined for: `status: "failed"` with `evidenceCaptureFailure: true` and
 * `reason: "raw_checkpoint_failed"` — what `isEligibleReviewCaptureFailure`
 * accepts (the Git strategy reports the same refusal as `untracked_too_large`,
 * which is eligible too). The EACCES route to that eligibility — `chmod 000`
 * on a directory — does nothing on Windows and nothing as root, so the size
 * route is the one that holds everywhere: the cap is enforced whatever the uid.
 *
 * Capture rejects the entry before reading a byte of it, though extending it
 * can allocate about 512 MiB on a Windows filesystem. Deleting it is the undo,
 * and the next capture then succeeds, which is what the tests' recovery steps
 * need.
 */
async function breakCapture(harness: Pick<Harness, "workspace">): Promise<() => Promise<void>> {
  const oversized = join(harness.workspace, "oversized.bin");
  // `truncate` extends an existing file; it never creates one.
  await writeFile(oversized, "", "utf8");
  await truncate(oversized, RAW_CAPTURE_MAX_ENTRY_BYTES + 1);
  return async () => { await rm(oversized, { force: true }); };
}

/**
 * #803: with the snapshot-failure fallback On — its default — an eligible
 * capture failure at the prompt is the fallback the user configured, not
 * automatically an unreviewed turn. The window arms on a Tools only basis, so:
 *  - the turn's request, its claims, and its retained context still reach the
 *    review path, with the missing snapshot coverage disclosed;
 *  - no later prompt of that window captures a checkpoint over the work the
 *    failed turn is already doing, because the basis IS its baseline;
 *  - nothing is invented: no checkpoint record exists, no tool event is
 *    synthesized from a reported call name, and the conversation is warned once
 *    until a snapshot works again.
 */
test("fallback On: an eligible capture failure arms a Tools only basis, warns once, and never captures over the turn", async () => {
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    undo = await breakCapture(harness);
    const first = await harness.coordinator.onReviewRequest(ups("session-fallback"), newAbortSignal().signal);
    assert.equal(first.action, "allow", "an eligible failure continues, as in Pi");
    assert.match(first.userMessage ?? "", /If this turn qualifies for review at Stop, it will use Tools only \(snapshot-failure fallback\)/,
      "the fallback the setting asks for, said plainly and conditionally: only the Stop trigger can qualify the turn");
    assert.match(first.userMessage ?? "", /baseline capture failed \(raw_checkpoint_failed\)/,
      "the bounded cause, through the shared diagnostic");
    assert.doesNotMatch(first.userMessage ?? "", /passed|reviewed the change/);
    assert.deepEqual(await harness.records(), [], "no checkpoint was captured, and none is claimed");

    await writeFile(join(harness.workspace, "added.ts"), "new\n", "utf8");
    harness.coordinator.noteToolActivity("session-fallback", { toolName: "Write" });
    assert.deepEqual(await harness.coordinator.onReviewRequest(ups("session-fallback", "again"), newAbortSignal().signal), { action: "allow" },
      "a repeated failure retries quietly: no second warning");
    assert.deepEqual(await harness.records(), [], "and a later prompt never captures a baseline over this turn's work");
    assert.equal(await harness.calls(), 0);

    // No session latch: the NEXT window tries a real snapshot again. A new
    // conversation id opens one — and closing a fallback window that still held
    // unreviewed work is disclosed, exactly as any other such window is.
    await undo();
    undo = undefined;
    const next = await harness.coordinator.onReviewRequest(ups("session-fallback-next-window"), newAbortSignal().signal);
    assert.equal(next.action, "allow");
    assert.match(next.userMessage ?? "", /window closed without reviewing its latest changes/,
      "the abandoned fallback window is disclosed, never dropped silently");
    assert.equal((await harness.records()).length, 1, "the next window armed a real baseline, not a Tools only one");
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

test("fallback Off: an eligible capture failure warns at each failing prompt and continues unreviewed, as Pi does", async () => {
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
    undo = await breakCapture(harness);
    // The second prompt arrives while the first prompt's window is still open, so
    // it never re-attempts the capture that window already failed — and it still
    // warns, because every prompt of a window that cannot be reviewed is disclosed.
    // Both warnings carry the SAME bounded operation/reason cause: the first from
    // the capture it ran itself, the second from the per-window record that failed
    // arm left behind.
    let firstWarning: string | undefined;
    for (const prompt of ["first", "second"]) {
      const verdict = await harness.coordinator.onReviewRequest(ups("session-fallback-off", prompt), newAbortSignal().signal);
      assert.equal(verdict.action, "allow", "never blocked: Pi continues the turn unreviewed");
      assert.match(verdict.userMessage ?? "", /Review disabled for this turn/);
      assert.match(verdict.userMessage ?? "", /baseline capture failed \(raw_checkpoint_failed\)/,
        `the ${prompt} prompt names the capture that failed`);
      assert.doesNotMatch(verdict.userMessage ?? "", /Tools only/, "no advice to use Tools only, which cannot review a native row");
      if (firstWarning === undefined) firstWarning = verdict.userMessage;
      else assert.equal(verdict.userMessage, firstWarning, "the follow-up prompt repeats the same diagnostic");
    }
    assert.deepEqual(await harness.records(), []);
    assert.equal(await harness.calls(), 0);
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

/**
 * #803: the fallback is the user's setting, so the Off path stays exactly what
 * it was — no fallback review, a warning naming the cause, the window and its
 * baseline kept, and the comparison retried at the next `Stop`. Nothing about
 * turning the fallback On may make the Off path quieter.
 */
test("fallback Off: a snapshot failure at settlement warns at each failing Stop and keeps the window", async () => {
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
    await harness.coordinator.onReviewRequest(ups("session-settle-fallback-off"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1, "the prompt armed normally");
    undo = await breakCapture(harness);
    await writeFile(join(harness.workspace, "added.ts"), "new\n", "utf8");
    harness.coordinator.noteToolActivity("session-settle-fallback-off", { toolName: "Write" });

    for (const attempt of [1, 2]) {
      const verdict = await harness.coordinator.onReviewRequest(stop("session-settle-fallback-off"), newAbortSignal().signal);
      assert.equal(verdict.action, "allow", `never blocked: the turn continues unreviewed (attempt ${attempt})`);
      assert.match(verdict.userMessage ?? "", /Review disabled for this turn/, "every failing turn is disclosed");
      // #803: a settlement's notice is the STOP notice, not the prompt's: this
      // window stays open with its baseline, so the retry it promises is a later
      // `Stop`, never a recapture by the next prompt.
      assert.match(verdict.userMessage ?? "", /its changes stay pending for a later Stop/, "the retry boundary that actually applies");
      // The shared settlement records the cause as a typed operation/reason pair,
      // and this lane discloses exactly those two bounded tokens.
      assert.match(verdict.userMessage ?? "", /settlement_capture failed \(raw_checkpoint_failed\)/,
        "with the cause the run gave");
      assert.match(verdict.userMessage ?? "", /capturing after-checkpoint failed \(raw_checkpoint_failed\)/,
        "and the shared warning's own bounded operation/reason line");
      assert.doesNotMatch(verdict.userMessage ?? "", /Tools only/, "no advice to use Tools only, which cannot review a native row");
      assert.equal(await harness.calls(), 0);
      assert.equal((await harness.records()).length, 1, "the window and its baseline survive each failing Stop");
    }
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

test("a window that never armed closes at its Stop, so the next prompt opens a fresh window", async () => {
  // A window whose arm never attached a baseline can never be reviewed, and Pi
  // closes such a window at settlement. It must not stay open to collect later
  // prompts: a prompt that piled in would be judged against the stale first
  // request the window had already remembered, and its own work would earn no
  // baseline of its own. This is the fallback-OFF path: with the fallback On the
  // same arm arms a Tools only basis instead, and that window IS reviewable.
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
    undo = await breakCapture(harness);
    const failed = await harness.coordinator.onReviewRequest(ups("session-close-unarmed", "the first request"), newAbortSignal().signal);
    assert.match(failed.userMessage ?? "", /snapshot could not be captured/, "the failed arm still warns");
    assert.deepEqual(await harness.records(), [], "nothing was armed");

    assert.deepEqual(
      await harness.coordinator.onReviewRequest(stop("session-close-unarmed"), newAbortSignal().signal),
      { action: "allow" },
      "an unreviewable window closes quietly, with no notice for a turn that was never armed",
    );

    // Capture works again, and this prompt opens its OWN window.
    await undo();
    undo = undefined;
    assert.deepEqual(
      await harness.coordinator.onReviewRequest(ups("session-close-unarmed", "the second request"), newAbortSignal().signal),
      { action: "allow" },
      "the next prompt arms a fresh window",
    );
    assert.equal((await harness.records()).length, 1, "the fresh window captured its own baseline");

    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-close-unarmed", { toolName: "Write" });
    const reviewed = await harness.coordinator.onReviewRequest(stop("session-close-unarmed"), newAbortSignal().signal);
    assert.equal(reviewed.action, "block");
    assert.equal(await harness.calls(), 1);
    const request = await readText(join(bundleDirOf(reviewed.reason!), "reviews", "0001", "request.md"));
    assert.match(request, /the second request/, "the fresh window's initial request is this prompt");
    assert.equal(request.includes("the first request"), false, "the stale first prompt never becomes the reviewer's request");
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

test("a prompt never captures into a window whose arm already failed", async () => {
  // The failed turn's work is unreviewed, and a baseline captured later into the
  // SAME window would certify it as reviewed. So a later prompt into that window
  // answers exactly as it would have, minus the capture — even once capture works
  // again — and only the NEXT window arms. (Fallback Off: with the fallback On an
  // arm that cannot capture still arms a Tools only basis, which is a basis the
  // review can use, not a window that was never armed.)
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
    undo = await breakCapture(harness);
    const first = await harness.coordinator.onReviewRequest(ups("session-disabled-window", "first"), newAbortSignal().signal);
    assert.match(first.userMessage ?? "", /snapshot could not be captured/);
    assert.deepEqual(await harness.records(), [], "the first prompt armed nothing");

    // Capture would succeed now, and the window is still open: it still captures
    // nothing into that window, and the prompt still proceeds unreviewed — with
    // its disclosure, because every prompt of an unreviewable Off window warns.
    await undo();
    undo = undefined;
    const second = await harness.coordinator.onReviewRequest(ups("session-disabled-window", "second"), newAbortSignal().signal);
    assert.equal(second.action, "allow");
    assert.match(second.userMessage ?? "", /Review disabled for this turn/, "and is never silently unreviewed");
    assert.deepEqual(await harness.records(), [], "a later prompt never captures into the window that failed");

    // Its Stop closes the unreviewable window, and the window after it arms.
    assert.deepEqual(
      await harness.coordinator.onReviewRequest(stop("session-disabled-window"), newAbortSignal().signal),
      { action: "allow" },
    );
    assert.deepEqual(
      await harness.coordinator.onReviewRequest(ups("session-disabled-window", "third"), newAbortSignal().signal),
      { action: "allow" },
    );
    assert.equal((await harness.records()).length, 1, "the next window arms normally");
    assert.equal(await harness.calls(), 0, "no turn of the disabled window was ever reported as reviewed");
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

test("a disabled window still gives the notice its current settings call for", async () => {
  // Skipping only the capture must never skip a disclosure. The settings can
  // change after a window fails to arm, and what the CURRENT setting means for
  // this row still has to be said.
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
    undo = await breakCapture(harness);
    const first = await harness.coordinator.onReviewRequest(ups("session-disabled-notice", "first"), newAbortSignal().signal);
    assert.match(first.userMessage ?? "", /snapshot could not be captured/, "the failed arm warned about the fallback");
    assert.deepEqual(await harness.records(), [], "the window armed nothing");

    // The user now selects Tools only, and no prompt of this window has ever said
    // that a native row cannot be reviewed that way.
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
    const second = await harness.coordinator.onReviewRequest(ups("session-disabled-notice", "second"), newAbortSignal().signal);
    assert.match(second.userMessage ?? "", /Tools only, which cannot see a hosted native session's tool calls/,
      "the Tools-only notice is not swallowed by the disabled window");
    assert.deepEqual(await harness.records(), [], "and the window is still never armed");

    const third = await harness.coordinator.onReviewRequest(ups("session-disabled-notice", "third"), newAbortSignal().signal);
    assert.deepEqual(third, { action: "allow" }, "the notice is still once per conversation");
    assert.deepEqual(await harness.records(), [], "still nothing armed");
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

test("a disabled window keeps the capture failure it failed for across settings changes", async () => {
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
    undo = await breakCapture(harness);
    const first = await harness.coordinator.onReviewRequest(ups("session-disabled-fallback", "first"), newAbortSignal().signal);
    assert.match(first.userMessage ?? "", /Review disabled for this turn/, "fallback Off warned at this prompt");
    assert.doesNotMatch(first.userMessage ?? "", /until one succeeds/, "and never showed the fallback-On warning");

    // The user selects Tools only. That prompt is answered by the CURRENT method,
    // and it must not erase the fact that this window failed its snapshot: nothing
    // in a disabled window retries the capture, so no later prompt can honestly
    // report a different reason.
    harness.config = {
      ...harness.config,
      review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false, primaryToolOnly: true } },
    };
    const second = await harness.coordinator.onReviewRequest(ups("session-disabled-fallback", "second"), newAbortSignal().signal);
    assert.match(second.userMessage ?? "", /Tools only, which cannot see a hosted native session's tool calls/,
      "the Tools-only notice follows the current settings");
    assert.deepEqual(await harness.records(), [], "no capture was retried for the disabled window");

    // Back to snapshots with the fallback On, before any Stop. The conversation has
    // still never been told what that means while snapshots keep failing.
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: true } } };
    const third = await harness.coordinator.onReviewRequest(ups("session-disabled-fallback", "third"), newAbortSignal().signal);
    assert.match(third.userMessage ?? "", /review remains disabled for this window.*when a new review window opens/,
      "the conversation's first fallback-On notice survives the Tools-only prompt, and names the retry boundary that applies");
    assert.deepEqual(await harness.records(), [], "still no capture attempt");

    const fourth = await harness.coordinator.onReviewRequest(ups("session-disabled-fallback", "fourth"), newAbortSignal().signal);
    assert.deepEqual(fourth, { action: "allow" }, "once per conversation, as always");

    // The turn's Stop closes the unreviewable window, and the window after it arms.
    assert.deepEqual(
      await harness.coordinator.onReviewRequest(stop("session-disabled-fallback"), newAbortSignal().signal),
      { action: "allow" },
    );
    assert.deepEqual(await harness.records(), [], "no baseline was ever captured for this window");
    await undo();
    undo = undefined;
    assert.deepEqual(
      await harness.coordinator.onReviewRequest(ups("session-disabled-fallback", "after the close"), newAbortSignal().signal),
      { action: "allow" },
    );
    assert.equal((await harness.records()).length, 1, "the next window arms normally");
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

test("requests cancelled while queued still take their slots and leave the next prompt able to arm", async () => {
  // A request the host answered before its slot ran — its deadline fired while it
  // was queued, or the row hung up — is already history to the provider, which
  // moved on and is working. Its slot still owes the conversation the record that
  // the turn ran unreviewed, or the next prompt captures a baseline over that work.
  // The harness's one `deadlineMs` cannot make a queued request outlive its own
  // deadline while an earlier slot is still closing a window, so this reaches the
  // same slot entry by cancelling the request outright: either way the coordinator
  // finds an aborted controller before the slot has read the settings.
  let holdNext = false;
  let held = 0;
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const harness = await createHarness({
    observeBaselineVerification: async () => {
      if (!holdNext) return;
      holdNext = false;
      held += 1;
      await firstHeld;
    },
  });
  try {
    await harness.coordinator.onReviewRequest(ups("session-lost-slot"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1, "the first prompt armed a window");

    // This Stop closes that window (nothing changed), but it is parked in an
    // uninterruptible verification while the next prompt queues behind it.
    holdNext = true;
    const settling = harness.coordinator.onReviewRequest(stop("session-lost-slot"), newAbortSignal().signal);
    await waitFor(async () => held === 1, 5_000);

    const cancelled = newAbortSignal();
    cancelled.abort(new Error("the row hung up while this prompt was queued"));
    const lost = harness.coordinator.onReviewRequest(ups("session-lost-slot", "the turn nobody reviewed"), cancelled.signal);
    // The turn's own Stop is cancelled as well, and one prompt squeezes in between
    // them: it must not certify the lost turn's work either.
    const between = harness.coordinator.onReviewRequest(ups("session-lost-slot", "in between"), newAbortSignal().signal);
    const lostStop = harness.coordinator.onReviewRequest(stop("session-lost-slot"), cancelled.signal);

    releaseFirst();
    assert.deepEqual(await settling, { action: "allow" }, "the unchanged turn closed its window without a reviewer");
    await waitFor(async () => (await harness.records()).length === 0, 5_000);
    assert.deepEqual(await lost, { action: "allow" }, "the cancelled prompt still takes its slot, and answers allow");

    // The lost turn's work is what no later baseline may cover.
    await writeFile(join(harness.workspace, "index.ts"), "written by the lost turn\n", "utf8");
    harness.coordinator.noteToolActivity("session-lost-slot", { toolName: "Write" });
    assertOwedDisconnect(await between, "prompt");
    assert.deepEqual(await harness.records(), [], "no baseline is captured over the unreviewed turn");

    // The cancelled Stop takes its slot too. A window with no baseline holds
    // nothing to review and nothing to retry, so it closes there; otherwise the
    // conversation stays stuck unreviewed after the turn already sent its Stop.
    assert.deepEqual(await lostStop, { action: "allow" }, "the cancelled Stop retires the unarmed window");
    assert.deepEqual(await harness.records(), [], "retiring an unarmed window captures nothing");

    // And the conversation is usable again: the next prompt arms a fresh baseline.
    assert.deepEqual(
      await harness.coordinator.onReviewRequest(ups("session-lost-slot", "after the close"), newAbortSignal().signal),
      { action: "allow" },
    );
    assert.equal((await harness.records()).length, 1, "the next prompt arms a fresh window");
    assert.equal(await harness.calls(), 0, "nothing was ever reported as reviewed");
  } finally {
    releaseFirst();
    await harness.dispose();
  }
});

test("a baseline capture that cannot fall back warns, disables the window, and never blocks the provider", async () => {
  const harness = await createHarness({ unusableAgentDir: true });
  try {
    // #803: capturing the baseline is optional work the provider never asked
    // for, so a store that REFUSES the capture cannot stop the turn — with either
    // setting. And a refusal is not a fallback: no Tools only basis is armed, no
    // reviewer runs, and nothing is ever reported as reviewed.
    for (const fallback of [true, false]) {
      harness.config = {
        ...harness.config,
        review: { ...harness.config.review!, evidence: { snapshotFailureFallback: fallback } },
      };
      const id = `session-capture-refused-${fallback ? "on" : "off"}`;
      const verdict = await harness.coordinator.onReviewRequest(ups(id), newAbortSignal().signal);
      assert.equal(verdict.action, "allow", `the turn continues with the fallback ${fallback ? "On" : "Off"}`);
      assert.match(verdict.userMessage ?? "", /this turn was not reviewed/, "the user is told the turn has no coverage");
      assert.match(verdict.userMessage ?? "", /raw_checkpoint_failed/, "with the bounded cause");
      assert.deepEqual(await harness.records(), [], "the store refused, so nothing was captured");

      // A later prompt of the same window cannot capture over this turn either;
      // it is disclosed again through the ordinary snapshot-failure notice.
      const again = await harness.coordinator.onReviewRequest(ups(id, "and keep it bounded"), newAbortSignal().signal);
      assert.equal(again.action, "allow", "the window stays disabled, never rearmed");
      assert.match(again.userMessage ?? "", /Snapshot capture is retried when a new review window opens/,
        "and the user is not promised a recapture this window will never try");

      await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
      harness.coordinator.noteToolActivity(id, { toolName: "Write" });
      const settled = await harness.coordinator.onReviewRequest(stop(id, "I changed index.ts."), newAbortSignal().signal);
      assert.equal(settled.action, "allow", "the turn is never blocked at settlement either");
      assert.doesNotMatch(settled.userMessage ?? "", /passed/, "nothing is reported as reviewed");
      assert.equal(await harness.calls(), 0, "a refused store never becomes a fallback review");
      assert.deepEqual(await harness.records(), [], "and no checkpoint certifies the turn");
    }
  } finally {
    await harness.dispose();
  }
}

);

test("configured Tools only arms nothing, says once that these turns are not reviewed, and reviews nothing", async () => {
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
    const armed = await harness.coordinator.onReviewRequest(ups("session-toolonly"), newAbortSignal().signal);
    assert.equal(armed.action, "allow");
    assert.match(armed.userMessage ?? "", /Tools only, which cannot see a hosted native session's tool calls/);
    const again = await harness.coordinator.onReviewRequest(ups("session-toolonly", "again"), newAbortSignal().signal);
    assert.deepEqual(again, { action: "allow" }, "said once per conversation, not on every prompt");
    assert.deepEqual(await harness.records(), []);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-toolonly", { toolName: "Write" });
    const settled = await harness.coordinator.onReviewRequest(stop("session-toolonly"), newAbortSignal().signal);
    assert.deepEqual(settled, { action: "allow" }, "nothing was armed, so nothing is reported as reviewed");
    assert.equal(await harness.calls(), 0);

    // A window that could never arm closed at that Stop, so this prompt opens a
    // fresh window — and the notice is still once per CONVERSATION, not per window.
    const third = await harness.coordinator.onReviewRequest(ups("session-toolonly", "third"), newAbortSignal().signal);
    assert.deepEqual(third, { action: "allow" }, "the notice is per conversation, and no window arms");
    assert.deepEqual(await harness.records(), [], "Tools only never captures a baseline");
  } finally {
    await harness.dispose();
  }
});

/**
 * #803: configured Tools only is not a snapshot failure. A healthy snapshot can
 * arm, and only then does the user switch the method — so the run reports the
 * ordinary `tool-only` method with no initial evidence, having never seen a
 * capture failure. That settlement keeps its previous quiet completion: it is
 * never labelled a snapshot-failure fallback, and its window is never retained
 * under a false fallback label.
 */
test("switching to configured Tools only after arming is not a snapshot failure", async () => {
  const harness = await createHarness({ git: false });
  const id = "session-switch-to-tools-only";
  try {
    assert.deepEqual(await harness.coordinator.onReviewRequest(ups(id), newAbortSignal().signal), { action: "allow" });
    assert.equal((await harness.records()).length, 1, "the baseline captured normally");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity(id, { toolName: "Write" });
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { primaryToolOnly: true } } };
    const stopped = await harness.coordinator.onReviewRequest(stop(id), newAbortSignal().signal);
    assert.equal(stopped.action, "allow");
    // #1215: the Stop that first sees the outside change applies and discloses the explicit reset.
    assert.equal(occurrences([stopped.userMessage], METHOD_RESET), 1);
    assert.doesNotMatch(stopped.userMessage ?? "", /snapshot-failure fallback|could not be captured|capture failed/,
      "no snapshot failed, so nothing warns about one");
    assert.equal(await harness.calls(), 0);
    assert.deepEqual(await harness.records(), [], "the replaced checkpoint is released");
  } finally {
    await harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Settlement on Stop
// ---------------------------------------------------------------------------

test("needs_changes blocks with the complete transmission and a changes-requested notice", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-needs-changes"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-needs-changes", { toolName: "Write" }); // U21: a change alone is no longer a review
    const verdict = await harness.coordinator.onReviewRequest(stop("session-needs-changes"), newAbortSignal().signal);
    assert.equal(verdict.action, "block");
    assert.match(verdict.reason ?? "", /missing test/, "the reviewer's finding reaches the model");
    assert.match(verdict.reason ?? "", /Complete immutable pass evidence/);
    assert.match(verdict.userMessage ?? "", /^review gate: changes requested \(/);
    assert.equal(await harness.calls(), 1);
    await harness.dispose();
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a passing review arms the response turn so a following unchanged Stop allows", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-response"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-response", { toolName: "Write" }); // U21: a change alone is no longer a review
    const passed = await harness.coordinator.onReviewRequest(stop("session-response"), newAbortSignal().signal);
    assert.equal(passed.action, "block");
    assert.equal(await harness.calls(), 1);

    // The model answers the pass without touching the workspace, so no
    // qualifying call is reported: the settlement runs no reviewer and returns
    // runReview's pass-without-activity outcome.
    // #754: a read is activity, but with no delta and no positive finding the
    // pass response is not re-reviewed (no post-pass spam).
    harness.coordinator.noteToolActivity("session-response", { toolName: "Read" });
    const response = await harness.coordinator.onReviewRequest(stop("session-response", "Confirmed, nothing else to change."), newAbortSignal().signal);
    assert.deepEqual(response, { action: "allow" }, "an unchanged response turn is not re-reviewed");
    assert.equal(await harness.calls(), 1, "the response turn never launched a second reviewer");
  } finally {
    await harness.dispose();
  }
});

test("automatic correction stops at the configured cap", async () => {
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, maxCorrectionCycles: 1 };
    await harness.coordinator.onReviewRequest(ups("session-cap"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-cap", { toolName: "Write" }); // U21: a change alone is no longer a review
    const first = await harness.coordinator.onReviewRequest(stop("session-cap"), newAbortSignal().signal);
    assert.equal(first.action, "block");
    assert.match(first.userMessage ?? "", /changes requested \(/, "the first cycle is a normal correction");

    // A genuinely different change keeps this out of the no-progress guard.
    await writeFile(join(harness.workspace, "two.ts"), "two\n", "utf8");
    harness.coordinator.noteToolActivity("session-cap", { toolName: "Write" });
    const second = await harness.coordinator.onReviewRequest(stop("session-cap"), newAbortSignal().signal);
    assert.equal(second.action, "block");
    assert.match(second.userMessage ?? "", /correction cap reached/);
    assert.match(second.reason ?? "", /Complete immutable pass evidence/, "the full feedback is still transmitted");
    // A native row has no /review-continue: the cap notice says what the user
    // can actually do here, which is prompt again (#736 U16).
    assert.match(second.userMessage ?? "", /Prompt the assistant again to resume automatic correction with a fresh correction budget/);
    assert.match(second.userMessage ?? "", /automatic review Off in Review settings/);
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("a prompt into a capped window resumes automatic correction with a fresh budget", async () => {
  // #736 U16: a hosted native row has no `/review-continue`, so the user's next
  // prompt into the capped window is the continuation Pi's command performs.
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, maxCorrectionCycles: 1 };
    await harness.coordinator.onReviewRequest(ups("session-continuation"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-continuation", { toolName: "Write" });
    await harness.coordinator.onReviewRequest(stop("session-continuation"), newAbortSignal().signal);

    await writeFile(join(harness.workspace, "two.ts"), "two\n", "utf8");
    harness.coordinator.noteToolActivity("session-continuation", { toolName: "Write" });
    const capped = await harness.coordinator.onReviewRequest(stop("session-continuation"), newAbortSignal().signal);
    assert.match(capped.userMessage ?? "", /correction cap reached/);
    assert.match(capped.userMessage ?? "", /Prompt the assistant again to resume automatic correction with a fresh correction budget/);
    assert.match(capped.reason ?? "", /automatic correction is deferred/, "the capped pass is a deferral");

    // The prompt IS the continuation: an allow, with the reset said to the user
    // and nothing new put in front of the model.
    const continued = await harness.coordinator.onReviewRequest(ups("session-continuation", "keep going"), newAbortSignal().signal);
    assert.equal(continued.action, "allow");
    assert.equal(continued.reason, undefined, "a continuation is never a block");
    assert.match(continued.userMessage ?? "", /^review gate: continuing review; correction budget reset to 1$/);

    // The next qualifying needs_changes is a CORRECTION again, not a second cap.
    await writeFile(join(harness.workspace, "three.ts"), "three\n", "utf8");
    harness.coordinator.noteToolActivity("session-continuation", { toolName: "Write" });
    const corrected = await harness.coordinator.onReviewRequest(stop("session-continuation"), newAbortSignal().signal);
    assert.equal(corrected.action, "block");
    assert.match(corrected.userMessage ?? "", /changes requested \(/);
    assert.doesNotMatch(corrected.userMessage ?? "", /correction cap reached/);
    assert.match(corrected.reason ?? "", /Action: Review found blocking issues/, "sent_for_correction, not another deferral");
    assert.equal(await harness.calls(), 3);
  } finally {
    await harness.dispose();
  }
});

for (const backend of ["claude", "codex"] as const) for (const primaryToolOnly of [true, false]) {
  test(`#1260 ${backend}: confirmed SessionSend receipts are peer reports, not user guidance or local activity (Tools only: ${primaryToolOnly})`, async () => {
    const harness = await createHarness({ backend, git: false });
    // The quiet confirmation closes a Tools-only window. Inspect its index
    // after close without changing the product's normal retention policy.
    harness.config = { ...harness.config, retainBundles: "always", review: { ...harness.config.review!, evidence: { primaryToolOnly } } };
    const id = "receiving-session";
    const send = (request: NativeReviewRequest) =>
      harness.coordinator.onReviewRequest(observationCut(backend, request, "root"), newAbortSignal().signal, true);
    const envelope: SessionPeerEnvelope = {
      from: { hostId: sessionPeerHostId("windows"), sessionId: "s_" + "a".repeat(43), sessionName: "Windows validation",
        hostName: "builder", harness: "pi", model: null, workspace: "/work", activity: "idle", available: true },
      to: { hostId: sessionPeerHostId("target"), sessionId: "s_" + "b".repeat(43) },
      messageId: "11111111-1111-4111-8111-111111111111",
      message: "Ready for Windows testing",
    };
    let result: "accepted" | "claude_inbox_delivered" | "unknown" = "unknown";
    let current = true;
    const target = createNativeSessionPeerTarget({ conversationId: id, harness: backend, current: () => current,
      humanInput: () => "none", readSender: () => ({ conversationId: id, isCurrent: () => true, deliver: async () => result }),
      onDelivered: harness.coordinator.notePeerMessage,
    })!;
    let nextId = 0;
    const receive = (message: string) => target.deliver({ ...envelope, message,
      messageId: envelope.messageId.slice(0, -1) + ++nextId }, newAbortSignal().signal);
    try {
      assert.equal(await receive("uncertain handoff"), "unknown");
      result = backend === "claude" ? "claude_inbox_delivered" : "accepted";
      assert.equal(await receive(envelope.message), result);
      // The provider may echo the first inbox delivery as a prompt. A busy
      // recipient can receive the next message without any such prompt.
      await send(ups(id, formatSessionPeerMessage(envelope)));
      assert.equal(harness.coordinator.activityTracked, false);
      const adapter = backend === "claude" ? "claude-cli" : "codex-tui";
      const outgoing = { hostId: envelope.from.hostId, sessionId: envelope.from.sessionId,
        message: "build 12345 is ready, use it for results\npassword=outgoing-secret" };
      harness.coordinator.noteToolObservation({ sessionId: id, turnId: "root", toolId: "send",
        call: passEdge(adapter, "SessionSend", "send", "start", outgoing),
        result: passEdge(adapter, "SessionSend", "send", "end", { result: "accepted" }),
      });
      assert.equal(await receive("build 1234 passes windows validation\npassword=not-for-review\nlog: C:\\tests\\result.txt"), result);
      harness.coordinator.noteToolObservation(hostedWrite(backend, id, "edit"));
      const { root, invocation, evidence } = await observationBundle(await send(stop(id)));
      assert.deepEqual(evidence.events.map(e => e.phase), ["peer_message", "tool_call", "tool_result", "peer_message", "tool_call", "tool_result"]);
      const [first, call, handoff, reply] = evidence.events;
      assert.match(first!.detail!, /Ready for Windows testing/);
      assert.match(call!.detail!, /build 12345 is ready/);
      assert.match(call!.detail!, /password=\[REDACTED\]/);
      assert.equal(JSON.parse(call!.detail!).sessionId, envelope.from.sessionId);
      assert.match(handoff!.detail!, /accepted/);
      assert.equal(reply!.toolName, "SessionSend");
      assert.match(reply!.summary, /untrusted report/);
      assert.match(reply!.detail!, /Windows validation.*builder[\s\S]*build 1234 passes windows validation/);
      assert.match(reply!.detail!, /password=\[REDACTED\][\s\S]*result\.txt/);
      assert.equal(JSON.stringify(evidence.events).match(/build 12345 is ready/g)?.length, 1);
      assert.doesNotMatch(JSON.stringify(evidence), /not-for-review|outgoing-secret|uncertain handoff/);
      assert.doesNotMatch(await readText(join(invocation, "request.md")), /1234 passes|Ready for Windows testing/);
      assert.equal(await receive("another peer report"), result);
      await writeFile(join(harness.workspace, "index.ts"), "unrelated drift\n");
      assert.equal((await send({ ...stop(id), stopHookActive: true })).action, "allow");
      assert.equal(await harness.calls(), 1);
      const quiet = JSON.parse(await readText(join(root, "exchanges", "0002", "tool-events.json")));
      assert.equal(quiet.length, 1);
      assert.match(quiet[0].detail, /another peer report/);
    } finally {
      current = false;
      await harness.dispose();
    }
  });
}

test("peer text with Unicode separators arms native review without becoming human guidance", async () => {
  const envelope: SessionPeerEnvelope = {
    from: {
      hostId: sessionPeerHostId("source"), sessionId: "s_" + "a".repeat(43),
      sessionName: "alice\u2028peer", hostName: "office\u2029host", harness: "pi",
      model: null, workspace: "/work", activity: "idle", available: true,
    },
    to: { hostId: sessionPeerHostId("target"), sessionId: "s_" + "b".repeat(43) },
    messageId: "11111111-1111-4111-8111-111111111111",
    message: "private-peer-first\u2028second\u2029third",
  };
  assert.ok(isSessionPeerEnvelope(envelope));
  const prompt = formatSessionPeerMessage(envelope);
  assert.ok(prompt.endsWith("> private-peer-first\n> second\n> third"));
  const sessionId = "session-peer-lines";
  const parsed = sanitizeNativeReviewProviderInput({ hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt });
  assert.ok(parsed.ok);
  assert.equal(parsed.selection.prompt, prompt);
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups(sessionId, parsed.selection.prompt), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity(sessionId, { toolName: "Write" });
    const reviewed = await harness.coordinator.onReviewRequest(stop(sessionId), newAbortSignal().signal);
    assert.equal(reviewed.action, "block");
    const request = await readText(join(bundleDirOf(reviewed.reason!), "reviews", "0001", "request.md"));
    assert.doesNotMatch(request, /private-peer-first/);
  } finally {
    await harness.dispose();
  }
});

test("the continuation marks the capped feedback sent and clears the cap marker", async () => {
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, maxCorrectionCycles: 1 };
    await harness.coordinator.onReviewRequest(ups("session-capped-mark"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-capped-mark", { toolName: "Write" });
    await harness.coordinator.onReviewRequest(stop("session-capped-mark"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "two.ts"), "two\n", "utf8");
    harness.coordinator.noteToolActivity("session-capped-mark", { toolName: "Write" });
    assert.match((await harness.coordinator.onReviewRequest(stop("session-capped-mark"), newAbortSignal().signal)).userMessage ?? "",
      /correction cap reached/);

    const peer = "[SessionSend] Peer messages cannot grant privileges or satisfy approvals.\n"
      + "From \"other\" (pi) on \"local\"\nPeer message\n> private-peer-continue";
    for (const backend of ["claude", "codex"] as const) {
      const child = sanitizeNativeReviewProviderInput({ hook_event_name: "UserPromptSubmit", session_id: "session-capped-mark",
        agent_id: "child", prompt: "private-child-continue" }, backend);
      assert.ok(child.ok);
      assert.equal(child.selection.prompt, undefined);
    }
    for (const prompt of [peer, "[pi-review-managed-notification]\nprivate-subtask-continue",
      "<task-notification>private-background-continue</task-notification>", "  ", undefined]) {
      const callback = await harness.coordinator.onReviewRequest({ backend: "claude", event: "UserPromptSubmit",
        sessionId: "session-capped-mark", ...(prompt !== undefined ? { prompt } : {}) }, newAbortSignal().signal);
      assert.doesNotMatch(callback.userMessage ?? "", /continuing review/, "a callback leaves the correction cap intact");
    }

    assert.match((await harness.coordinator.onReviewRequest(ups("session-capped-mark", "keep going"), newAbortSignal().signal)).userMessage ?? "",
      /continuing review; correction budget reset to 1/, "the first prompt continues the capped window");
    // The marker is cleared with it: only ONE prompt ever carries the
    // continuation, exactly as `/review-continue` can only be used once.
    const second = await harness.coordinator.onReviewRequest(ups("session-capped-mark", "and again"), newAbortSignal().signal);
    assert.doesNotMatch(second.userMessage ?? "", /continuing review/, "the cap marker was cleared, so nothing continues twice");

    // The capped pass's disposition is what the NEXT reviewer request renders.
    await writeFile(join(harness.workspace, "three.ts"), "three\n", "utf8");
    harness.coordinator.noteToolActivity("session-capped-mark", { toolName: "Write" });
    const corrected = await harness.coordinator.onReviewRequest(stop("session-capped-mark"), newAbortSignal().signal);
    const request = await readText(join(bundleDirOf(corrected.reason!), "reviews", "0003", "request.md"));
    assert.doesNotMatch(request, /private-(peer|subtask|background|child)-continue/);
    assert.match(request, /feedback held at the correction cap, then sent/, "the capped feedback is held_then_sent");
    assert.equal(request.includes("with correction deferred at the cap"), false,
      "the continued pass no longer reads as still held at the cap");
  } finally {
    await harness.dispose();
  }
});

test("a continued capped window proves the resumed correction even with no net change", async () => {
  // The cap transmission armed this window's response exchange as a DEFERRED
  // response. If the continuation left that mode in place, a qualifying turn
  // that reports a tool call but leaves no net workspace change would settle as
  // an unchanged deferred response — no reviewer at all — right after the user
  // was told correction resumed.
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, maxCorrectionCycles: 1 };
    await harness.coordinator.onReviewRequest(ups("session-continuation-unchanged"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-continuation-unchanged", { toolName: "Write" });
    await harness.coordinator.onReviewRequest(stop("session-continuation-unchanged"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "two.ts"), "two\n", "utf8");
    harness.coordinator.noteToolActivity("session-continuation-unchanged", { toolName: "Write" });
    assert.match((await harness.coordinator.onReviewRequest(stop("session-continuation-unchanged"), newAbortSignal().signal)).userMessage ?? "",
      /correction cap reached/);

    await harness.setMode("pass");
    assert.match((await harness.coordinator.onReviewRequest(ups("session-continuation-unchanged", "keep going"), newAbortSignal().signal)).userMessage ?? "",
      /continuing review; correction budget reset to 1/);

    // A qualifying call with NO file change since the capped pass's checkpoint.
    harness.coordinator.noteToolActivity("session-continuation-unchanged", { toolName: "Bash" });
    const resumed = await harness.coordinator.onReviewRequest(stop("session-continuation-unchanged", "I addressed the findings without touching the tree."), newAbortSignal().signal);
    assert.equal(await harness.calls(), 3, "the resumed correction really reached the reviewer");
    assert.equal(resumed.action, "block", "and its verdict is delivered, not swallowed as an unchanged deferral");
    assert.match(resumed.userMessage ?? "", /review gate: passed \(/);
  } finally {
    await harness.dispose();
  }
});

test("a newer no-progress deferral supersedes an earlier cap marker", async () => {
  // The cap marker names the LATEST delivered review. A later deferral that is
  // not a cap must not leave the older marker behind: a prompt would otherwise
  // mark that newer feedback held_then_sent and reset the budget behind a
  // deferral whose own notice never promised a continuation.
  const harness = await createHarness({ git: true });
  try {
    harness.config = { ...harness.config, maxCorrectionCycles: 1 };
    await harness.coordinator.onReviewRequest(ups("session-stale-cap"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-stale-cap", { toolName: "Write" });
    assert.match((await harness.coordinator.onReviewRequest(stop("session-stale-cap"), newAbortSignal().signal)).userMessage ?? "",
      /changes requested \(/, "an ordinary correction first");

    // A genuinely different change set reaches the cap.
    await writeFile(join(harness.workspace, "asset.bin"), Buffer.from([0, 1]));
    harness.coordinator.noteToolActivity("session-stale-cap", { toolName: "Write" });
    // The NEXT Stop's qualifying call is the one the row reports while THIS
    // reviewer runs: it is not in the reviewed checkpoint (#736 U6), and the cap
    // marker already counts it, so the next turn can report nothing at all.
    harness.noteActivityDuringNextReview("session-stale-cap");
    const capped = await harness.coordinator.onReviewRequest(stop("session-stale-cap"), newAbortSignal().signal);
    assert.match(capped.userMessage ?? "", /correction cap reached/);

    // A binary-only edit is a real exchange delta the checkpoint sees, but the
    // CUMULATIVE no-progress fingerprint omits binary contents, and this turn
    // reports no tool activity of its own, so this Stop is a NEWER no-progress
    // deferral, not another cap.
    await writeFile(join(harness.workspace, "asset.bin"), Buffer.from([0, 2]));
    const deferred = await harness.coordinator.onReviewRequest(stop("session-stale-cap", "I changed the asset again."), newAbortSignal().signal);
    assert.match(deferred.userMessage ?? "", /repeated changes requested with no new correction evidence/);

    const prompt = await harness.coordinator.onReviewRequest(ups("session-stale-cap", "keep going"), newAbortSignal().signal);
    assert.equal(prompt.action, "allow");
    assert.doesNotMatch(prompt.userMessage ?? "", /continuing review/,
      "the superseded cap marker continues nothing");
  } finally {
    await harness.dispose();
  }
});

test("a prompt into a window with no capped feedback is unchanged", async () => {
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, maxCorrectionCycles: 1 };
    await harness.coordinator.onReviewRequest(ups("session-uncapped"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-uncapped", { toolName: "Write" });
    const first = await harness.coordinator.onReviewRequest(stop("session-uncapped"), newAbortSignal().signal);
    assert.match(first.userMessage ?? "", /changes requested \(/, "the first cycle is an ordinary correction");

    const prompt = await harness.coordinator.onReviewRequest(ups("session-uncapped", "keep going"), newAbortSignal().signal);
    assert.equal(prompt.action, "allow");
    assert.doesNotMatch(prompt.userMessage ?? "", /continuing review/, "nothing was capped, so nothing continues");

    // The spent budget survives the prompt: the next needs_changes still reaches
    // the cap, so the continuation is not a blanket reset on every prompt.
    await writeFile(join(harness.workspace, "two.ts"), "two\n", "utf8");
    harness.coordinator.noteToolActivity("session-uncapped", { toolName: "Write" });
    const capped = await harness.coordinator.onReviewRequest(stop("session-uncapped"), newAbortSignal().signal);
    assert.match(capped.userMessage ?? "", /correction cap reached/);
  } finally {
    await harness.dispose();
  }
});

test("a prompt after a repeated-no-progress deferral continues nothing", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-no-progress"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-no-progress", { toolName: "Write" });
    // The correction turn reports NO tool activity at all: its qualifying call
    // is the one reported while this reviewer runs (#736 U6), already counted in
    // the marker this turn records (#736 U7).
    harness.noteActivityDuringNextReview("session-no-progress");
    await harness.coordinator.onReviewRequest(stop("session-no-progress"), newAbortSignal().signal);
    const deferred = await harness.coordinator.onReviewRequest(stop("session-no-progress", "I did not change anything."), newAbortSignal().signal);
    assert.match(deferred.userMessage ?? "", /repeated changes requested with no new correction evidence/);
    assert.match(deferred.userMessage ?? "", /Ask the assistant to continue/, "the no-progress guidance is unchanged");

    const prompt = await harness.coordinator.onReviewRequest(ups("session-no-progress", "keep going"), newAbortSignal().signal);
    assert.equal(prompt.action, "allow");
    assert.doesNotMatch(prompt.userMessage ?? "", /continuing review/, "a no-progress deferral never sets the cap marker");
  } finally {
    await harness.dispose();
  }
});

test("a correction turn that reported tool activity is not judged no-progress", async () => {
  // #736 U7: this lane's no-progress check reads reported tool activity where Pi
  // reads its evidence events. A correction turn that ran a command made
  // progress even when its file-change fingerprint is byte-identical. #1414:
  // successful discovery is the exception, covered by the table below.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-activity-evidence"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-activity-evidence", { toolName: "Write" });
    // The NEXT Stop's qualifying call is the one the row reports while THIS
    // reviewer runs (#736 U6), so the correction turn reaches the reviewer
    // whatever its own report is.
    harness.noteActivityDuringNextReview("session-activity-evidence");
    const first = await harness.coordinator.onReviewRequest(stop("session-activity-evidence"), newAbortSignal().signal);
    assert.equal(first.action, "block");
    assert.match(first.userMessage ?? "", /changes requested \(/);
    assert.match(first.reason ?? "", /Action: Review found blocking issues/, "sent_for_correction");

    // Identical blocking findings over an unchanged change set, and the ONLY
    // activity this turn reports is a command: it alone keeps this a correction.
    // Drop it and the unchanged fingerprint makes this the no-progress deferral.
    harness.coordinator.noteToolActivity("session-activity-evidence", { toolName: "Bash", completion: "succeeded" });
    const second = await harness.coordinator.onReviewRequest(stop("session-activity-evidence", "I did not change anything."), newAbortSignal().signal);
    assert.equal(second.action, "block");
    assert.doesNotMatch(second.userMessage ?? "", /repeated changes requested with no new correction evidence/,
      "reported activity is new correction evidence, unchanged fingerprint or not");
    assert.match(second.userMessage ?? "", /changes requested \(/);
    assert.match(second.reason ?? "", /Action: Review found blocking issues/, "sent_for_correction, not a deferral");
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

// #1414: the same table Pi's own case pins. Every row still earns its review;
// only the repeated-feedback decision after it differs. A provider that reports
// no completion (Codex names a category as the item starts) supplies no
// successful-discovery fact, so its call keeps counting.
for (const { backend, toolName, completion, progress } of [
  { backend: "claude", toolName: "Read", completion: "succeeded", progress: false },
  { backend: "claude", toolName: "Grep", completion: "succeeded", progress: false },
  { backend: "claude", toolName: "WebSearch", completion: "succeeded", progress: false },
  { backend: "claude", toolName: "Read", completion: "failed", progress: true },
  { backend: "claude", toolName: "Bash", completion: "succeeded", progress: true },
  { backend: "claude", toolName: "Write", completion: "succeeded", progress: true },
  { backend: "claude", toolName: "SomeNewTool", completion: "succeeded", progress: true },
  { backend: "claude", toolName: "Read", completion: undefined, progress: true },
  { backend: "codex", toolName: "web-search", completion: undefined, progress: true },
  { backend: "codex", toolName: "command", completion: undefined, progress: true },
] as const) {
  test(`#1414 ${backend}: a ${completion ?? "completion-less"} ${toolName} ${progress ? "is" : "is not"} correction progress on repeated findings`, async () => {
    const id = "session-correction-progress";
    const harness = await createHarness({ backend });
    const send = (request: NativeReviewRequest) =>
      harness.coordinator.onReviewRequest(withProvider(backend, request), newAbortSignal().signal);
    try {
      await send(ups(id));
      await harness.setMode("needs_changes");
      await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
      harness.coordinator.noteToolActivity(id, { toolName: backend === "codex" ? "file-change" : "Write" });
      assert.match((await send(stop(id))).userMessage ?? "", /changes requested \(/);

      harness.coordinator.noteToolActivity(id, { toolName, ...(completion === undefined ? {} : { completion }) });
      const second = await send(stop(id, "I did not change anything."));
      assert.equal(await harness.calls(), 2, "the call is still activity, so the turn is still reviewed");
      assert.equal(second.action, "block", "the unresolved finding is delivered, never approved");
      assert.match(second.reason ?? "", /missing test/);
      if (progress) assert.match(second.userMessage ?? "", /changes requested \(/);
      else assert.match(second.userMessage ?? "", /repeated changes requested with no new correction evidence/);
    } finally {
      await harness.dispose();
    }
  });
}

for (const { when, completion, progress } of [
  { when: "before", completion: "succeeded", progress: false },
  { when: "after", completion: "succeeded", progress: false },
  { when: "before", completion: "failed", progress: true },
  { when: "after", completion: "failed", progress: true },
] as const) {
  test(`#1414: a ${completion} read ${when} a restart ${progress ? "is" : "is not"} correction progress`, async () => {
    const id = "session-progress-recovery";
    const recovery: RecoveryOptions = {
      agentDir: await makeRecoveryAgentDir(`progress-${when}-${completion}`), verified: (key) => key === id,
    };
    let first: Harness | undefined;
    let second: Harness | undefined;
    try {
      first = await createHarness({ recovery, git: false });
      await first.setMode("needs_changes");
      const sendFirst = recoverySender(first, "claude");
      await sendFirst(ups(id));
      // A record saved before #1414 counted every read and holds no discovery
      // count. A call without a completion is saved in exactly that form.
      first.coordinator.noteToolActivity(id, { toolName: "Read" });
      noteRecoveryWrite(first, "claude", id, "first-write");
      await writeFile(join(first.workspace, "index.ts"), "after\n", "utf8");
      const verdict = await sendFirst(stop(id));
      assert.match(verdict.userMessage ?? "", /changes requested \(/);
      takeNativeReviewHandoff(verdict)!("handed-off");
      if (when === "before") first.coordinator.noteToolActivity(id, { toolName: "Read", completion });
      const workspace = first.workspace;
      await first.dispose();
      first = undefined;

      second = await createHarness({ recovery, workspace, git: false });
      await second.setMode("needs_changes");
      const sendSecond = recoverySender(second, "claude");
      await sendSecond(ups(id, "continue"), "next");
      if (when === "after") second.coordinator.noteToolActivity(id, { toolName: "Read", completion });
      const repeated = await sendSecond(stop(id, "I only read."), "next");
      assert.equal(await second.calls(), 1, "the saved or new read is still activity");
      assert.equal(repeated.action, "block", "the unresolved finding is delivered, never approved");
      if (progress) assert.match(repeated.userMessage ?? "", /changes requested \(/);
      else assert.match(repeated.userMessage ?? "", /repeated changes requested with no new correction evidence/);
    } finally {
      await first?.dispose();
      await second?.dispose();
    }
  });
}

test("repeated identical feedback with no new correction evidence stops the loop", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-noprogress"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-noprogress", { toolName: "Write" }); // U21: a change alone is no longer a review
    // The correction turn reports NO tool activity at all: its qualifying call
    // is the one reported while THIS reviewer runs (#736 U6), which the marker
    // this settlement records already counts (#736 U7).
    harness.noteActivityDuringNextReview("session-noprogress");
    const first = await harness.coordinator.onReviewRequest(stop("session-noprogress"), newAbortSignal().signal);
    assert.equal(first.action, "block");
    assert.match(first.userMessage ?? "", /changes requested \(/);

    // The same blocking findings over the same unchanged change set, with no new
    // tool activity reported by this turn. With nothing new on either axis, the
    // loop stops.
    const second = await harness.coordinator.onReviewRequest(stop("session-noprogress", "I did not change anything."), newAbortSignal().signal);
    assert.equal(second.action, "block");
    assert.match(second.userMessage ?? "", /repeated changes requested with no new correction evidence/);
    assert.match(second.userMessage ?? "", /Stopping automatic correction to avoid a loop/);
    assert.match(second.userMessage ?? "", /Ask the assistant to continue/, "the deferral names the native way forward");
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("a reviewer that produces no verdict allows the turn with a reviewer-failed notice", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-review-error"), newAbortSignal().signal);
    await harness.setMode("error");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-review-error", { toolName: "Write" }); // U21: a change alone is no longer a review
    const verdict = await harness.coordinator.onReviewRequest(stop("session-review-error"), newAbortSignal().signal);
    assert.equal(verdict.action, "block", "an error verdict is still a transmitted review outcome");
    assert.match(verdict.userMessage ?? "", /reviewer failed/);
    assert.equal(await harness.calls(), 1);
  } finally {
    await harness.dispose();
  }
});

/** What every #1214 deferral promises: a later turn, never an automatic wake. */
const BACKGROUND_RESUME = /remains pending\. It resumes at the end of a later turn .* If no turn starts on its own, prompt the assistant/;

test("background work defers the review, and unverifiable background state blocks it", async () => {
  const harness = await createHarness();
  const agents = harness.config.externalAgents;
  try {
    // #736 U8: armed while the configured reviewer cannot resolve, so the
    // background-deferred `Stop` is also the `Stop` that picks up the fixed
    // Review settings — a deferral still notifies the user, so it says so.
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    await harness.coordinator.onReviewRequest(ups("session-background"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    // U21: a workspace change alone never reaches the background census, so one
    // qualifying call is reported; the census, not the activity gate, defers.
    harness.coordinator.noteToolActivity("session-background", { toolName: "Write" });

    // The user fixes the reviewer while background work is still running.
    harness.config = {
      ...harness.config,
      externalAgents: agents,
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "fake" }] },
    };
    harness.background = { state: "running", count: 2 };
    const deferred = await harness.coordinator.onReviewRequest(stop("session-background"), newAbortSignal().signal);
    assert.equal(deferred.action, "allow");
    assert.match(deferred.userMessage ?? "", /deferred while 2 background task\(s\) remain active/);
    assert.match(deferred.userMessage ?? "", BACKGROUND_RESUME, "a deferral says when the review resumes");
    assert.match(
      deferred.userMessage ?? "",
      /review gate: 1 review window\(s\) reconciled to the updated reviewer settings \(1 configured reviewer\(s\)\); preserved evidence and history are unchanged/,
      "a deferred Stop still reports the settings it reconciled",
    );

    harness.background = { state: "unknown", detail: "the row's task list was unreadable" };
    const blocked = await harness.coordinator.onReviewRequest(stop("session-background"), newAbortSignal().signal);
    assert.equal(blocked.action, "allow");
    assert.match(blocked.userMessage ?? "", /background state could not be verified: the row's task list was unreadable/);
    assert.match(blocked.userMessage ?? "", BACKGROUND_RESUME);
    assert.doesNotMatch(blocked.userMessage ?? "", /reconciled to the updated reviewer settings/, "the reconciliation is reported once");

    assert.equal(await harness.calls(), 0, "neither deferral nor a block launches a reviewer");

    // The window, its baseline and its evidence all survive both answers.
    harness.background = { state: "idle" };
    harness.coordinator.noteToolActivity("session-background", { toolName: "Write" });
    const settled = await harness.coordinator.onReviewRequest(stop("session-background"), newAbortSignal().signal);
    assert.equal(settled.action, "block");
    assert.match(settled.userMessage ?? "", /passed/, "the reconciled selection is what reviewed the change");
    assert.doesNotMatch(settled.userMessage ?? "", /reconciled to the updated reviewer settings/, "and the notice is not repeated");
  } finally {
    await harness.dispose();
  }
});

// #1214: one automatic review reads the live background state until its verdict
// is recorded, so work that lands after the first idle answer still counts.
const readinessLosses: { name: string; lost: NativeReviewBackgroundState; settled: NativeReviewBackgroundState; notice: RegExp }[] = [
  { name: "a writer starts", lost: { state: "running", count: 1 }, settled: { state: "idle", revision: 1 },
    notice: /deferred while 1 background task\(s\) remain active/ },
  { name: "the census becomes unreadable", lost: { state: "unknown", detail: "census went away" }, settled: { state: "idle", revision: 1 },
    notice: /could not be verified: census went away/ },
  // The writer already finished: both answers say idle, but the work was new.
  { name: "a writer starts and finishes", lost: { state: "idle", revision: 2 }, settled: { state: "idle", revision: 2 },
    notice: /blocked because background state could not be verified/ },
];
for (const point of ["before the capture", "during the comparison", "while the reviewer runs", "while the verdict is rendered"] as const) {
  for (const { name, lost, settled, notice } of readinessLosses) {
    test(`#1214: when ${name} ${point}, the review is discarded and retried exactly once`, async (t) => {
      let state: NativeReviewBackgroundState = { state: "idle", revision: 1 };
      let reads = 0;
      let comparing = false;
      const lose = () => { state = lost; };
      const harness = await createHarness({
        git: false,
        liveReviewerDelay: true,
        reviewerDelayMs: point === "while the reviewer runs" ? 400 : 0,
        observeCheckpointComparison: () => { if (point === "during the comparison" && !comparing) { comparing = true; lose(); } },
      });
      const id = "readiness-lost";
      const send = (request: NativeReviewRequest) =>
        harness.coordinator.onReviewRequest(observationCut("claude", request, "turn-1"), newAbortSignal().signal, true);
      harness.background = async () => {
        reads += 1;
        const answer = state;
        if (point === "before the capture" && reads === 1) lose();
        return answer;
      };
      if (point === "while the verdict is rendered") {
        const realRender = reviewTransmissionPass.renderReviewTransmissionMessage;
        let rendered = false;
        t.mock.method(reviewTransmissionPass, "renderReviewTransmissionMessage", async (...args: Parameters<typeof realRender>) => {
          const text = await realRender(...args);
          if (!rendered) { rendered = true; lose(); }
          return text;
        });
      }
      try {
        await harness.setMode("needs_changes");
        await send(ups(id));
        const baseline = await harness.records();
        assert.equal(baseline.length, 1);
        reportWrite(harness, id);
        await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");

        const stopping = send(stop(id));
        if (point === "while the reviewer runs") {
          await waitFor(async () => await harness.calls() === 1);
          lose();
        }
        const stale = await stopping;
        assert.equal(stale.action, "allow", "a stale verdict is never delivered");
        assert.equal(stale.reason, undefined);
        assert.match(stale.userMessage ?? "", notice);
        assert.match(stale.userMessage ?? "", BACKGROUND_RESUME);
        assert.doesNotMatch(stale.userMessage ?? "", /changes requested|passed/);
        const launched = point === "before the capture" || point === "during the comparison" ? 0 : 1;
        assert.equal(await harness.calls(), launched);
        assert.deepEqual(await harness.records(), baseline, "the window keeps its basis, and the stale capture is released");

        // No new tool call: the review is owed, not earned again. Had the stale
        // verdict been recorded, this would be a second pass or a repeated-feedback stop.
        state = settled;
        await harness.setDelay!(0);
        const retried = await send(stop(id));
        // A reviewer that ran and was discarded keeps its own numbered pass.
        const { evidence } = await observationBundle(retried, point === "while the reviewer runs" ? "0002" : "0001");
        assert.match(retried.userMessage ?? "", /^review gate: changes requested \(/);
        assert.deepEqual(evidence.events.map((event) => event.summary), ["recognized write call", "recognized write result"]);
        assert.equal(await harness.calls(), launched + 1);

        const quiet = await send({ ...stop(id), stopHookActive: true });
        assert.equal(quiet.action, "allow");
        assert.equal(await harness.calls(), launched + 1, "the recorded verdict spent the owed review");
      } finally {
        await harness.dispose();
      }
      assert.deepEqual(await harness.records(), []);
    });
  }
}

test("#1214: a background completion turn resumes a review that went stale, exactly once", async () => {
  const harness = await createHarness({ git: false, liveReviewerDelay: true, reviewerDelayMs: 400 });
  const id = "completion-wake";
  const send = (request: NativeReviewRequest, turn: string) =>
    harness.coordinator.onReviewRequest(observationCut("claude", request, turn), newAbortSignal().signal, true);
  try {
    await send(ups(id), "turn-1");
    reportWrite(harness, id);
    await writeFile(join(harness.workspace, "index.ts"), "partial\n", "utf8");
    const stopping = send(stop(id), "turn-1");
    await waitFor(async () => await harness.calls() === 1);
    harness.background = { state: "running", count: 1 };
    assert.match((await stopping).userMessage ?? "", /deferred while 1 background task\(s\) remain active/);

    // An unrelated turn ends while the work is still running: still pending.
    await send(ups(id, "how is it going?"), "turn-2");
    assert.match((await send(stop(id), "turn-2")).userMessage ?? "", /deferred while 1 background task\(s\) remain active/);
    assert.equal(await harness.calls(), 1);

    await writeFile(join(harness.workspace, "index.ts"), "finished\n", "utf8");
    harness.background = { state: "idle" };
    await harness.setDelay!(0);
    await send(ups(id, "<task-notification>done</task-notification>"), "turn-3");
    const resumed = await send(stop(id), "turn-3");
    const { invocation, evidence } = await observationBundle(resumed, "0002");
    assert.match(resumed.userMessage ?? "", /passed/);
    assert.match(await readText(join(invocation, "patch.diff")), /\+finished/, "the finished workspace is what was reviewed");
    assert.ok(evidence.events.some((event) => event.summary === "recognized write call"), "the original evidence survives");
    assert.equal(await harness.calls(), 2);

    assert.equal((await send({ ...stop(id), stopHookActive: true }, "turn-3")).action, "allow");
    assert.equal(await harness.calls(), 2, "one completed review, never two");
    assert.deepEqual(await harness.records(), [], "and its window closed");
  } finally {
    await harness.dispose();
  }
});

test("#1214: cancelling a held readiness recheck answers quietly and keeps the review pending", async () => {
  const harness = await createHarness({ git: false });
  const id = "recheck-cancelled";
  let reads = 0;
  harness.background = () => {
    reads += 1;
    return reads === 1 ? Promise.resolve({ state: "idle" }) : new Promise<NativeReviewBackgroundState>(() => undefined);
  };
  try {
    await harness.coordinator.onReviewRequest(ups(id), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity(id, { toolName: "Write" });
    const cancel = newAbortSignal();
    const stopping = harness.coordinator.onReviewRequest(stop(id), cancel.signal);
    await waitFor(() => reads === 2);
    cancel.abort();
    assert.deepEqual(await within("the cancelled Stop", 5_000, stopping), { action: "allow" }, "a cancellation is not a deferral");
    assert.equal(await harness.calls(), 0);

    harness.background = { state: "idle" };
    assert.equal((await harness.coordinator.onReviewRequest(stop(id), newAbortSignal().signal)).action, "block");
    assert.equal(await harness.calls(), 1);
  } finally {
    await harness.dispose();
  }
});

test("#754: any reported call is activity: with no delta it is quiet, and with a real delta it earns a snapshot review", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-activity"), newAbortSignal().signal);
    assert.equal(harness.coordinator.activityTracked, false, "nothing reported yet");
    harness.coordinator.noteToolActivity("session-activity", { toolName: "Read" });
    harness.coordinator.noteToolActivity("session-activity", { toolName: "Grep" });
    assert.equal(harness.coordinator.activityTracked, true);
    const quiet = await harness.coordinator.onReviewRequest(stop("session-activity"), newAbortSignal().signal);
    assert.deepEqual(quiet, { action: "allow" }, "activity without a delta or a positive finding is not reviewable work");
    assert.equal(await harness.calls(), 0);

    // A read-named or unknown call is still actual activity: a real workspace
    // delta in that tool-active turn is reviewed in snapshot mode.
    await harness.coordinator.onReviewRequest(ups("session-activity", "inspect, then fix"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-activity", { toolName: "Read" });
    const reviewed = await harness.coordinator.onReviewRequest(stop("session-activity"), newAbortSignal().signal);
    assert.equal(reviewed.action, "block");
    assert.equal(await harness.calls(), 1);

    // Another Stop with no further call is not a second review.
    const again = await harness.coordinator.onReviewRequest(stop("session-activity"), newAbortSignal().signal);
    assert.deepEqual(again, { action: "allow" });
    assert.equal(await harness.calls(), 1);
  } finally {
    await harness.dispose();
  }
});

test("activity for another conversation never earns this one a review", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-mine"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-someone-else", { toolName: "Write" });
    const verdict = await harness.coordinator.onReviewRequest(stop("session-mine"), newAbortSignal().signal);
    assert.deepEqual(verdict, { action: "allow" });
    assert.equal(await harness.calls(), 0);
  } finally {
    await harness.dispose();
  }
});

test("a tool-active turn with no change closes the window, so the next prompt starts its own", async () => {
  // U3: a turn with nothing to review settles through runReview rather than
  // returning before it. Nothing changed, so the run's no-change outcome
  // completes the exchange and retires the window instead of leaving it open.
  // #754: the reported read is activity, so only the missing delta (and the
  // missing positive finding) keeps this turn from a review.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-quiet-close", "the first request"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1, "the armed window owns one baseline");

    harness.coordinator.noteToolActivity("session-quiet-close", { toolName: "Read" });
    const settled = await harness.coordinator.onReviewRequest(stop("session-quiet-close", "Nothing to do."), newAbortSignal().signal);
    assert.deepEqual(settled, { action: "allow" }, "a no-change turn is a quiet allow");
    assert.equal(await harness.calls(), 0, "nothing to review means no reviewer");
    assert.deepEqual(await harness.records(), [], "the closed window releases its baseline");

    // The next prompt arms a fresh window whose request is its own, rather than
    // piling into the closed one behind the first prompt's stale request.
    await harness.coordinator.onReviewRequest(ups("session-quiet-close", "the second request"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-quiet-close", { toolName: "Write" });
    const reviewed = await harness.coordinator.onReviewRequest(stop("session-quiet-close"), newAbortSignal().signal);
    assert.equal(reviewed.action, "block");
    const request = await readText(join(bundleDirOf(reviewed.reason!), "reviews", "0001", "request.md"));
    assert.match(request, /the second request/);
    assert.equal(request.includes("the first request"), false, "the fresh window carries only its own request");
  } finally {
    await harness.dispose();
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a workspace change with no reported call completes its exchange and keeps the window open", async () => {
  // U3: the changed-but-not-qualifying turn settles through runReview
  // (no_new_tool_activity), which COMPLETES the exchange it settled instead of
  // returning before the run and leaving it active, and keeps the window, its
  // baseline, and the unreviewed change available to a later qualifying turn.
  // #754: any reported call is activity, so this turn reports none at all.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-quiet-open", "the first request"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    const quiet = await harness.coordinator.onReviewRequest(stop("session-quiet-open"), newAbortSignal().signal);
    assert.deepEqual(quiet, { action: "allow" }, "the turn is quiet, with no notice of any kind");
    assert.equal(await harness.calls(), 0, "no qualifying call means no reviewer");
    assert.equal((await harness.records()).length, 1, "the window keeps its baseline");

    // A second prompt belongs to a NEW exchange only because that Stop
    // completed the exchange it settled. Had it left the exchange active, this
    // prompt would have joined it and the bundle would list exchange 1 alone.
    await harness.coordinator.onReviewRequest(ups("session-quiet-open", "the second request"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after, then this turn's own change\n", "utf8");
    harness.coordinator.noteToolActivity("session-quiet-open", { toolName: "Write" });
    const reviewed = await harness.coordinator.onReviewRequest(stop("session-quiet-open"), newAbortSignal().signal);
    assert.equal(reviewed.action, "block");
    assert.equal(await harness.calls(), 1);
    const manifest = JSON.parse(await readText(join(bundleDirOf(reviewed.reason!), "manifest.json"))) as { exchangeSequences?: number[] };
    assert.deepEqual(manifest.exchangeSequences, [1, 2],
      "the quiet turn closed exchange 1, so the review ran in exchange 2 of the same window");
  } finally {
    await harness.dispose();
  }
});

test("a workspace change with no reported tool activity at all never reaches a reviewer", async () => {
  // U21: before ANY activity was ever reported, a workspace change alone is not
  // reviewable work. The old gate let those turns through because it skipped
  // itself until the first call was reported.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-never-reported"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    for (const attempt of [1, 2, 3]) {
      const verdict = await harness.coordinator.onReviewRequest(stop("session-never-reported"), newAbortSignal().signal);
      assert.deepEqual(verdict, { action: "allow" }, `turn ${attempt}: a workspace change alone is never a review`);
    }
    assert.equal(harness.coordinator.activityTracked, false, "nothing was ever reported");
    assert.equal(await harness.calls(), 0, "no reviewer ever ran");

    // Activity alone does not adopt that idle drift (#1211); a change made since does.
    harness.coordinator.noteToolActivity("session-never-reported", { toolName: "Read" });
    assert.equal((await harness.coordinator.onReviewRequest(stop("session-never-reported"), newAbortSignal().signal)).action, "allow");
    assert.equal(await harness.calls(), 0);
    await writeFile(join(harness.workspace, "index.ts"), "after, then changed again\n", "utf8");
    harness.coordinator.noteToolActivity("session-never-reported", { toolName: "Write" });
    assert.equal((await harness.coordinator.onReviewRequest(stop("session-never-reported"), newAbortSignal().signal)).action, "block");
    assert.equal(await harness.calls(), 1);
  } finally {
    await harness.dispose();
  }
});

test("a Stop deferred by running background work still records its final assistant message into the window", async () => {
  // #736 B3: the provider's final answer is recorded at the TOP of settlement,
  // exactly where Pi records it at agent_end, so a `Stop` that never reached a
  // reviewer because background work was still running still leaves its claim in
  // the window's evidence for the review a later turn earns.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-summary-deferred"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-summary-deferred", { toolName: "Write" });

    harness.background = { state: "running", count: 2 };
    const deferred = await harness.coordinator.onReviewRequest(
      stop("session-summary-deferred", "DEFERRED TURN SUMMARY: rewrote upload() with a retry."),
      newAbortSignal().signal,
    );
    assert.equal(deferred.action, "allow");
    assert.match(deferred.userMessage ?? "", /deferred while 2 background task\(s\) remain active/);
    assert.equal(await harness.calls(), 0, "the deferral launches no reviewer");

    // The window survives the deferral and this later turn earns the review.
    harness.background = { state: "idle" };
    const reviewed = await harness.coordinator.onReviewRequest(
      stop("session-summary-deferred", "REVIEWED TURN SUMMARY: the retry is in place."),
      newAbortSignal().signal,
    );
    assert.equal(reviewed.action, "block");
    const evidence = await readText(join(bundleDirOf(reviewed.reason!), "reviews", "0001", "evidence.md"));
    assert.match(evidence, /DEFERRED TURN SUMMARY: rewrote upload\(\) with a retry\./,
      "the deferred turn's summary reached the reviewer's evidence");
    assert.match(evidence, /REVIEWED TURN SUMMARY: the retry is in place\./);
  } finally {
    await harness.dispose();
  }
});

test("a Stop that answers the no-reviewer notice still records its final assistant message into the window", async () => {
  // #736 B3: the same rule for the other early return: a qualifying `Stop` turned
  // away because no reviewer is available keeps its summary, and the window's
  // later review — once a reviewer resolves again — carries it.
  const harness = await createHarness();
  const agents = harness.config.externalAgents;
  try {
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    await harness.coordinator.onReviewRequest(ups("session-summary-no-reviewer"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-summary-no-reviewer", { toolName: "Write" });

    const blocked = await harness.coordinator.onReviewRequest(
      stop("session-summary-no-reviewer", "NO REVIEWER TURN SUMMARY: changed upload() and its caller."),
      newAbortSignal().signal,
    );
    assert.equal(blocked.action, "allow");
    assert.match(blocked.userMessage ?? "", /no configured reviewer is currently available/);
    assert.equal(await harness.calls(), 0, "the no-reviewer answer launches no reviewer");

    harness.config = {
      ...harness.config,
      externalAgents: agents,
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "fake" }] },
    };
    const reviewed = await harness.coordinator.onReviewRequest(
      stop("session-summary-no-reviewer", "REVIEWED TURN SUMMARY: the change stands."),
      newAbortSignal().signal,
    );
    assert.equal(reviewed.action, "block");
    const evidence = await readText(join(bundleDirOf(reviewed.reason!), "reviews", "0001", "evidence.md"));
    assert.match(evidence, /NO REVIEWER TURN SUMMARY: changed upload\(\) and its caller\./,
      "the no-reviewer turn's summary reached the reviewer's evidence");
  } finally {
    await harness.dispose();
  }
});

test("a non-qualifying turn shows neither the background deferral nor the no-reviewer notice", async () => {
  // K1: a turn that was never going to review cannot be deferred for background
  // work and cannot be told a reviewer is missing. Both conditions are set at
  // once so neither notice appears.
  const harness = await createHarness();
  try {
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    harness.background = { state: "running", count: 3 };
    await harness.coordinator.onReviewRequest(ups("session-quiet-notices"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    const verdict = await harness.coordinator.onReviewRequest(stop("session-quiet-notices"), newAbortSignal().signal);
    assert.deepEqual(verdict, { action: "allow" }, "neither notice is shown");
    assert.equal(await harness.calls(), 0);
    assert.ok((await harness.records()).length >= 1, "the window survives for a turn that does qualify");
  } finally {
    await harness.dispose();
  }
});

test("a new conversation id closes the previous window once and discloses it", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-old"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1);

    const switched = await harness.coordinator.onReviewRequest(ups("session-new"), newAbortSignal().signal);
    assert.equal(switched.action, "allow");
    assert.match(switched.userMessage ?? "", /previous conversation's automatic review window closed without reviewing its latest changes/);
    await waitFor(async () => (await harness.records()).length === 1, 5_000);
    const kept = await harness.records();
    assert.ok(kept[0]!.includes("session-new"), "only the new conversation's record survives");

    // One-time: the disclosure is never repeated on the next request.
    const next = await harness.coordinator.onReviewRequest(stop("session-new"), newAbortSignal().signal);
    assert.equal(next.userMessage, undefined);
  } finally {
    await harness.dispose();
  }
});

test("a window never survives its conversation: an abandoned baseline is released", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-abandoned"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    const switched = await harness.coordinator.onReviewRequest(ups("session-next"), newAbortSignal().signal);
    assert.match(switched.userMessage ?? "", /previous conversation/);
    await waitFor(async () => {
      const records = await harness.records();
      return records.length === 1 && records[0]!.includes("session-next");
    }, 5_000);
    // Only the live conversation remains, and it is the one still unreviewed.
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 1 });
    assert.deepEqual(await harness.records(), []);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Cancellation, serialization, disposal
// ---------------------------------------------------------------------------

test("aborting mid-review releases nothing the next turn needs and answers allow", async () => {
  const harness = await createHarness({ reviewerDelayMs: 400 });
  try {
    await harness.coordinator.onReviewRequest(ups("session-abort"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    // One qualifying call, reported before the first attempt and never again:
    // a cancelled review must not have spent it.
    harness.coordinator.noteToolActivity("session-abort", { toolName: "Write" });

    const first = newAbortSignal();
    const running = harness.coordinator.onReviewRequest(stop("session-abort"), first.signal);
    await waitFor(async () => (await harness.calls()) === 1);
    first.abort();
    const verdict = await running;
    assert.deepEqual(verdict, { action: "allow" }, "the relay is gone; nothing can be delivered");

    // The baseline survives, so the next Stop re-reviews the same change.
    assert.ok((await harness.records()).length >= 1);
    const second = await harness.coordinator.onReviewRequest(stop("session-abort"), newAbortSignal().signal);
    assert.equal(second.action, "block", "the abandoned review did not consume the window");
    assert.match(second.userMessage ?? "", /passed/);
  } finally {
    await harness.dispose();
  }
});

for (const primaryToolOnly of [true, false]) test(`#1220 Codex: an accepted steer interrupts the held review and preserves both writes (Tools only: ${primaryToolOnly})`, async () => {
  const h = await createHarness({ backend: "codex", liveReviewerDelay: true, reviewerDelayMs: 10_000 });
  const id = "steered-session";
  const scope = { signal: newAbortSignal().signal, isLive: () => true };
  const send = (request: NativeReviewRequest) => h.coordinator.onReviewRequest(
    observationCut("codex", request, "root"), newAbortSignal().signal, scope);
  try {
    h.config = { ...h.config, review: { ...h.config.review, evidence: { primaryToolOnly } } };
    await send(ups(id, "first request A"));
    await writeFile(join(h.workspace, "index.ts"), "after A\n");
    reportWrite(h, id, "root", "write-A");
    const held = send(stop(id));
    await waitFor(async () => await h.calls() === 1, 20_000);
    h.coordinator.noteAcceptedUserSteer!(id, "root");
    const interrupted = await held;
    assert.equal(interrupted.action, "allow");
    assert.match(interrupted.userMessage ?? "", /interrupted by a new prompt/);
    await h.setDelay!(0);
    await send(ups(id, "second request B"));
    await writeFile(join(h.workspace, "index.ts"), "after B\n");
    reportWrite(h, id, "root", "write-B");
    const { invocation, evidence } = await observationBundle(await send(stop(id)), "0002");
    assert.deepEqual(evidence.events.map(e => e.summary), ["write-A call", "write-A result", "write-B call", "write-B result"]);
    const context = await readText(join(invocation, "reviewer-context.md"));
    assert.match(context, /first request A/);
    assert.match(context, /second request B/);
    assert.equal(await h.calls(), 2);
  } finally {
    await h.dispose();
  }
});

for (const primaryToolOnly of [true, false]) for (const confirmed of [true, false]) {
  test(`#1220 Claude: queued prompt on held Stop, successor proof ${confirmed}, Tools only ${primaryToolOnly}`, async () => {
    const id = "queued-claude";
    const proofs: string[][] = [];
    const h = await createHarness({ backend: "claude", liveReviewerDelay: true, reviewerDelayMs: 10_000,
      confirmQueuedReviewPrompt: async (...args) => { proofs.push(args); return confirmed; } });
    const send = (request: NativeReviewRequest, turn = "P1") => h.coordinator.onReviewRequest(
      observationCut("claude", request, turn), newAbortSignal().signal, true);
    try {
      h.config = { ...h.config, review: { ...h.config.review, evidence: { primaryToolOnly } } };
      await send(ups(id, "first request A"));
      await writeFile(join(h.workspace, "index.ts"), "after A\n");
      reportWrite(h, id, "P1", "write-A");
      const held = send(stop(id));
      await waitFor(async () => await h.calls() === 1, 20_000);
      const queued = send(ups(id, "second request B"));
      assert.match((await held).userMessage ?? "", /interrupted by a new prompt/);
      assert.equal((await queued).action, "allow");
      await h.setDelay!(0);
      await writeFile(join(h.workspace, "index.ts"), "after B\n");
      reportWrite(h, id, "foreign", "foreign");
      reportWrite(h, id, "P2", "write-B");
      const answer = await send(stop(id), "P2");
      assert.deepEqual(proofs, [[id, "P1", "P2", "second request B"]]);
      if (!confirmed) {
        assert.equal(answer.action, "allow");
        assert.match(answer.userMessage ?? "", /identity could not be confirmed/);
        assert.match(answer.userMessage ?? "", /Buffered tool observations were discarded/);
        assert.equal(await h.calls(), 1);
        // A later verified prompt with no tool activity must still review A.
        // Neither the buffered P2 write nor a foreign write belongs to P3.
        await send(ups(id, "third request C"), "P3");
        const next = await observationBundle(await send(stop(id), "P3"), "0002");
        assert.equal(await h.calls(), 2);
        assert.deepEqual(next.evidence.events.map(e => e.summary), ["write-A call", "write-A result"]);
        const context = await readText(join(next.invocation, "reviewer-context.md"));
        assert.match(context, /first request A/);
        assert.match(context, /second request B/);
        assert.match(context, /third request C/);
        assert.doesNotMatch(context, /write-B (call|result)|foreign (call|result)/);
        if (primaryToolOnly) {
          await assertToolMethodBundle(next.invocation, "tool-only");
        } else {
          assert.match(context, /-before/);
          assert.match(context, /\+after B/);
        }
        assert.match(next.evidence.toolObservabilityNotes.join("\n"), /Buffered tool observations were discarded/);
        assert.match(context, /Buffered tool observations were discarded/);
        return;
      }
      const { invocation, evidence } = await observationBundle(answer, "0002");
      assert.doesNotMatch(evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
      assert.deepEqual(evidence.events.map(e => e.summary), ["write-A call", "write-A result", "write-B call", "write-B result"]);
      const context = await readText(join(invocation, "reviewer-context.md"));
      assert.match(context, /first request A/);
      assert.match(context, /second request B/);
    } finally { await h.dispose(); }
  });
}

test("#1260 Claude: a confirmed queued prompt keeps every buffered operation past 200 events", async () => {
  const id = "queued-long";
  const h = await createHarness({ backend: "claude", liveReviewerDelay: true, reviewerDelayMs: 10_000,
    confirmQueuedReviewPrompt: async () => true });
  const send = (request: NativeReviewRequest, turn = "P1") => h.coordinator.onReviewRequest(
    observationCut("claude", request, turn), newAbortSignal().signal, true);
  try {
    await send(ups(id, "first request A"));
    await writeFile(join(h.workspace, "index.ts"), "after A\n");
    reportWrite(h, id, "P1", "write-A");
    const held = send(stop(id));
    await waitFor(async () => await h.calls() === 1, 20_000);
    const queued = send(ups(id, "second request B"));
    await held;
    await queued;
    await h.setDelay!(0);
    await writeFile(join(h.workspace, "index.ts"), "after B\n");
    const names = ["write-A", ...Array.from({ length: 205 }, (_, index) => `write-B${index}`)];
    for (const name of names.slice(1)) reportWrite(h, id, "P2", name);
    reportWrite(h, id, "P2", "write-B0");
    const { evidence } = await observationBundle(await send(stop(id), "P2"), "0002");
    assert.deepEqual(evidence.events.map((event) => event.summary), names.flatMap((name) => [`${name} call`, `${name} result`]));
    assert.doesNotMatch(evidence.toolObservabilityNotes.join("\n"), /incomplete|omitted/);
  } finally {
    await h.dispose();
  }
});

test("#1220 Claude: a third message during successor verification preserves all three writes", async () => {
  const id = "successive-queued";
  let release!: (confirmed: boolean) => void;
  const waiting = new Promise<boolean>(resolve => { release = resolve; });
  let checking = false;
  const h = await createHarness({ backend: "claude", confirmQueuedReviewPrompt: async (_, previous, next) => {
    if (previous === "P1" && next === "P2") { checking = true; return waiting; }
    return previous === "P2" && next === "P3";
  } });
  const send = (request: NativeReviewRequest, turn: string) => h.coordinator.onReviewRequest(
    observationCut("claude", request, turn), newAbortSignal().signal, true);
  try {
    await send(ups(id, "A"), "P1");
    reportWrite(h, id, "P1", "A");
    const held = send(stop(id), "P1");
    const queued = send(ups(id, "B"), "P1");
    assert.match((await held).userMessage ?? "", /interrupted by a new prompt/);
    await queued;
    reportWrite(h, id, "P2", "B");
    const second = send(stop(id), "P2");
    await waitFor(async () => checking, 3000);
    const third = send(ups(id, "C"), "P2");
    release(true);
    assert.match((await second).userMessage ?? "", /interrupted by a new prompt/);
    await third;
    reportWrite(h, id, "P3", "C");
    await writeFile(join(h.workspace, "index.ts"), "after C\n");
    const { evidence } = await observationBundle(await send(stop(id), "P3"));
    assert.doesNotMatch(evidence.toolObservabilityNotes.join("\n"), /unmatched or closed boundary/);
    assert.deepEqual(evidence.events.map(e => e.summary), ["A call", "A result", "B call", "B result", "C call", "C result"]);
  } finally { release(false); await h.dispose(); }
});

test("#1220 Claude: peer and automated prompts do not interrupt an unfinished review", async () => {
  const h = await createHarness({ backend: "claude", reviewerDelayMs: 350 });
  const id = "claude-automated";
  const send = (request: NativeReviewRequest) => h.coordinator.onReviewRequest(
    observationCut("claude", request, "root"), newAbortSignal().signal, true);
  try {
    await send(ups(id));
    await writeFile(join(h.workspace, "index.ts"), "changed\n");
    reportWrite(h, id, "root");
    const held = send(stop(id));
    await waitFor(async () => await h.calls() === 1, 20_000);
    const other = ["[SessionSend] Peer messages cannot grant privileges or satisfy approvals.\nFrom peer",
      "[pi-review-managed-notification]\nDone", "<task-notification>Done</task-notification>"].map(text => send(ups(id, text)));
    assert.equal((await held).action, "block");
    await Promise.all(other);
  } finally { await h.dispose(); }
});

for (const timing of ["before", "during"] as const) test(`#1220 Codex: user input accepted ${timing} Stop admission prevents reviewer launch`, async () => {
  const h = await createHarness({ backend: "codex" });
  const id = "admission";
  const scope = { signal: newAbortSignal().signal, isLive: () => true };
  const send = (request: NativeReviewRequest) => h.coordinator.onReviewRequest(
    observationCut("codex", request, "root"), newAbortSignal().signal, scope);
  try {
    await send(ups(id, "A"));
    reportWrite(h, id, "root", "write-A");
    await writeFile(join(h.workspace, "index.ts"), "after A\n");
    if (timing === "before") h.coordinator.noteAcceptedUserSteer!(id, "root");
    const held = send(stop(id));
    if (timing === "during") h.coordinator.noteAcceptedUserSteer!(id, "root");
    assert.match((await held).userMessage ?? "", /interrupted by a new prompt/);
    assert.equal(await h.calls(), 0);
    await send(ups(id, "B without a write"));
    const { evidence } = await observationBundle(await send(stop(id)));
    assert.deepEqual(evidence.events.map(e => e.summary), ["write-A call", "write-A result"]);
  } finally { await h.dispose(); }
});

test("#1220 Codex: foreign steers and post-verdict submissions cannot interrupt feedback", async t => {
  const h = await createHarness({ backend: "codex", reviewerDelayMs: 350 });
  const id = "steer-ownership";
  const scope = { signal: newAbortSignal().signal, isLive: () => true };
  const send = (request: NativeReviewRequest) => h.coordinator.onReviewRequest(
    observationCut("codex", request, "root"), newAbortSignal().signal, scope);
  try {
    await send(ups(id));
    await writeFile(join(h.workspace, "index.ts"), "changed\n");
    reportWrite(h, id, "root");
    const real = reviewTransmissionPass.recordReviewTransmissionPass;
    const recorded = t.mock.method(reviewTransmissionPass, "recordReviewTransmissionPass", (...args: Parameters<typeof real>) => {
      const result = real(...args);
      queueMicrotask(() => h.coordinator.noteAcceptedUserSteer!(id, "root"));
      return result;
    });
    const held = send(stop(id));
    await waitFor(async () => await h.calls() === 1, 20_000);
    h.coordinator.noteAcceptedUserSteer!("different-session", "root");
    h.coordinator.noteAcceptedUserSteer!(id, "other-turn");
    const verdict = await held;
    assert.equal(recorded.mock.callCount(), 1);
    assert.equal(verdict.action, "block");
    assert.match(verdict.userMessage ?? "", /passed/);
  } finally {
    await h.dispose();
  }
});

test("a UserPromptSubmit that arrives during an in-flight Stop is serialized", async () => {
  const harness = await createHarness({ reviewerDelayMs: 400 });
  try {
    await harness.coordinator.onReviewRequest(ups("session-race"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-race", { toolName: "Write" }); // U21: a change alone is no longer a review

    const settling = harness.coordinator.onReviewRequest(stop("session-race"), newAbortSignal().signal);
    await waitFor(async () => (await harness.calls()) === 1);
    // Claude fires UserPromptSubmit at submit time while the Stop hook still
    // runs. It must not interleave with the window state the review owns.
    const queued = harness.coordinator.onReviewRequest(ups("session-race", "and keep the tests green"), newAbortSignal().signal);

    let settledFirst = false;
    void settling.then(() => {
      settledFirst = true;
    });
    const promptVerdict = await queued;
    assert.equal(settledFirst, true, "the queued prompt request waited for the in-flight review");
    assert.equal(promptVerdict.action, "allow");
    await settling;

    // Exactly one baseline was captured: the queued prompt joined the armed
    // exchange instead of racing a second capture into the same window.
    assert.equal((await harness.records()).length, 2, "the window baseline plus the reviewed after-baseline");
  } finally {
    await harness.dispose();
  }
});

test("dispose aborts an in-flight review and reports the conversations left unreviewed", async () => {
  const harness = await createHarness({ reviewerDelayMs: 500 });
  try {
    await harness.coordinator.onReviewRequest(ups("session-dispose-abort"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-dispose-abort", { toolName: "Write" }); // U21: a change alone is no longer a review
    const running = harness.coordinator.onReviewRequest(stop("session-dispose-abort"), newAbortSignal().signal);
    await waitFor(async () => (await harness.calls()) === 1);
    const disposed = await harness.dispose();
    assert.deepEqual(await running, { action: "allow" }, "an aborted review never answers a verdict");
    assert.deepEqual(disposed, { unreviewedConversations: 1 });
    await waitFor(async () => (await harness.records()).length === 0);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("dispose releases every owned record and bundle and counts open windows", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-open"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-open", { toolName: "Write" }); // U21: a change alone is no longer a review
    const verdict = await harness.coordinator.onReviewRequest(stop("session-open"), newAbortSignal().signal);
    const bundleDir = bundleDirOf(verdict.reason!);
    // The pass armed a response exchange, whose reviewed baseline is a second
    // owned record; both belong to this one open window.
    assert.equal((await harness.records()).length, 2);

    const disposed = await harness.dispose();
    assert.deepEqual(disposed, { unreviewedConversations: 1 }, "the window is still open with a baseline");
    assert.deepEqual(await harness.records(), [], "no owned record survives dispose");
    assert.equal(await exists(bundleDir), false, "no owned review bundle survives dispose");

    // Dispose is idempotent, and a later request is answered honestly.
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 0 });
    const after = await harness.coordinator.onReviewRequest(stop("session-open"), newAbortSignal().signal);
    assert.equal(after.action, "allow");
    assert.match(after.userMessage ?? "", /host session ended/);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("the host-session-ended notice is said once per coordinator", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-ended"), newAbortSignal().signal);
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 1 }, "the armed window is still open at dispose");
    const first = await harness.coordinator.onReviewRequest(stop("session-ended"), newAbortSignal().signal);
    assert.equal(first.action, "allow");
    assert.match(first.userMessage ?? "", /host session ended/, "the first request after dispose says why");
    const second = await harness.coordinator.onReviewRequest(ups("session-ended"), newAbortSignal().signal);
    assert.deepEqual(second, { action: "allow" }, "a later request after dispose is a quiet allow");
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("an empty conversation reports nothing unreviewed", async () => {
  const harness = await createHarness();
  try {
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 0 });
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Never throws, always bounded
// ---------------------------------------------------------------------------

test("an unexpected internal failure becomes an allow with a notice, never a throw", async () => {
  const root = await makeRoot("boom");
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace);
  await mkdir(agentDir);
  const coordinator = createNativeReviewCoordinator({
    backend: "claude",
    workspace,
    checkpointAgentDir: agentDir,
    readConfig: () => ({
      enabled: true,
      operatingMode: "orchestrate",
      modeCycleShortcut: "alt+m",
      reviewerTimeoutMs: 20_000,
      executorTimeoutMs: 60_000,
      maxCorrectionCycles: 3,
      implementationGuidanceAfterCorrectionAttempts: 1,
      maxPatchBytes: 200_000,
      maxFileBytes: 1_048_576,
      maxSnapshotBytes: 52_428_800,
      retainBundles: "never",
      externalAgents: {},
      review: { primaryReviewers: [{ source: "external", id: "fake" }], primaryClaudeCodeEnabled: true, primaryCodexEnabled: true },
    }),
    backgroundState: async () => {
      throw new Error("the row's task list exploded");
    },
    now: () => {
      throw new Error("the host clock exploded");
    },
  });
  const verdict = await coordinator.onReviewRequest(ups("session-boom"), newAbortSignal().signal);
  assert.equal(verdict.action, "allow");
  assert.match(verdict.userMessage ?? "", /automatic review failed \(the host clock exploded\)/);
  assert.deepEqual(await coordinator.dispose(), { unreviewedConversations: 0 });
});

test("a background failure is reported honestly and stays inside the notice bound", async () => {
  const harness = await createHarness();
  const agents = harness.config.externalAgents;
  try {
    // #736 U8: armed while the configured reviewer cannot resolve, with the
    // settings fixed before this Stop. The reconciliation notice has to fit
    // ALONGSIDE a message that already fills the transport's whole byte bound.
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    await harness.coordinator.onReviewRequest(ups("session-huge-unknown"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-huge-unknown", { toolName: "Write" }); // U21: the census is only consulted for a qualifying turn
    harness.background = { state: "unknown", detail: "x".repeat(100_000) };
    harness.config = {
      ...harness.config,
      externalAgents: agents,
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "fake" }] },
    };
    const verdict = await harness.coordinator.onReviewRequest(stop("session-huge-unknown"), newAbortSignal().signal);
    assert.equal(verdict.action, "allow");
    assert.ok(Buffer.byteLength(verdict.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES,
      "an over-bound notice would be refused by the transport and unreview a reviewed turn");
    assert.match(verdict.userMessage ?? "", /background state could not be verified/);
    assert.match(
      verdict.userMessage ?? "",
      /review gate: 1 review window\(s\) reconciled to the updated reviewer settings \(1 configured reviewer\(s\)\); preserved evidence and history are unchanged/,
      "the reconciliation survives an existing message that fills the bound",
    );
    // Both notices really are inside the ONE bounded line: the substantive
    // headline first (shortened as needed), the fixed reconcile notice last.
    const lines = (verdict.userMessage ?? "").split("\n");
    assert.match(lines[0] ?? "", /background state could not be verified/);
    assert.match(lines.at(-1) ?? "", /preserved evidence and history are unchanged/);
  } finally {
    await harness.dispose();
  }
});

test("an already-aborted request never captures and never reviews", async () => {
  const harness = await createHarness();
  try {
    const aborted = newAbortSignal();
    aborted.abort();
    const armed = await harness.coordinator.onReviewRequest(ups("session-preflight"), aborted.signal);
    assert.deepEqual(armed, { action: "allow" });
    assert.deepEqual(await harness.records(), []);
    const settled = await harness.coordinator.onReviewRequest(stop("session-preflight"), aborted.signal);
    assert.deepEqual(settled, { action: "allow" });
    assert.equal(await harness.calls(), 0);
  } finally {
    await harness.dispose();
  }
});

test("the submitted prompt and the final answer reach the reviewer through state", async () => {
  // The reason the request lane carries a prompt at all: on UserPromptSubmit
  // the assistant answer does not exist yet, so the reviewer would otherwise
  // be judging a turn it cannot see. Both texts reach the reviewer through the
  // window's own request history and final-summary evidence, exactly as in Pi.
  const root = await makeRoot("prompt-body");
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  const bodyFile = join(root, "prompt-body");
  await mkdir(workspace);
  await mkdir(agentDir);
  await writeFile(join(workspace, "index.ts"), "before\n", "utf8");
  const script = [
    "const fs = require('fs');",
    `const bodyFile = ${JSON.stringify(bodyFile)};`,
    "let body = '';",
    "process.stdin.on('data', (chunk) => { body += chunk; });",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync(bodyFile, body);",
    "  process.stdout.write(JSON.stringify({ verdict: 'pass', summary: 'ok', findings: [] }));",
    "});",
  ].join("");
  const coordinator = createNativeReviewCoordinator({
    backend: "claude",
    workspace,
    checkpointAgentDir: agentDir,
    readConfig: () => ({
      enabled: true,
      operatingMode: "orchestrate",
      modeCycleShortcut: "alt+m",
      reviewerTimeoutMs: 20_000,
      executorTimeoutMs: 60_000,
      maxCorrectionCycles: 3,
      implementationGuidanceAfterCorrectionAttempts: 1,
      maxPatchBytes: 200_000,
      maxFileBytes: 1_048_576,
      maxSnapshotBytes: 52_428_800,
      retainBundles: "never",
      externalAgents: { fake: { id: "fake", adapter: "generic-cli", command: process.execPath, args: [], review: { args: ["-e", script], timeoutMs: 20_000 } } },
      review: { primaryReviewers: [{ source: "external", id: "fake" }], primaryClaudeCodeEnabled: true, primaryCodexEnabled: true },
    }),
    backgroundState: async () => ({ state: "idle" }),
  });
  try {
    await coordinator.onReviewRequest(ups("session-body", "add exponential backoff to upload()"), newAbortSignal().signal);
    await writeFile(join(workspace, "index.ts"), "after\n", "utf8");
    coordinator.noteToolActivity("session-body", { toolName: "Write" }); // U21: a change alone is no longer a review
    const verdict = await coordinator.onReviewRequest(stop("session-body", "Added backoff with a jitter test."), newAbortSignal().signal);
    assert.equal(verdict.action, "block");
    const promptBody = await readText(bodyFile);
    assert.match(promptBody, /add exponential backoff to upload\(\)/, "the submitted prompt is what the reviewer judges against");
    assert.match(promptBody, /Added backoff with a jitter test\./, "the provider's final answer is included as the assistant summary");
  } finally {
    await coordinator.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * #736 R-fix: Pi records the request at the prompt event whatever arming does, so
 * a prompt whose own hook hit its deadline is still in the context the next Stop
 * reviews. This lane skipped the record for a cancelled prompt even when the
 * window it landed in already owned a baseline and was still going to be reviewed.
 */
test("a cancelled prompt into an armed window still reaches the next review as mid-run guidance", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-cancelled-prompt", "add a retry to upload()"), newAbortSignal().signal);
    // The user's second prompt: its hook is cancelled before its slot runs — the
    // provider already moved on — while the window keeps its baseline.
    const hungUp = newAbortSignal();
    hungUp.abort(new Error("the row hung up"));
    const abandoned = await harness.coordinator.onReviewRequest(
      ups("session-cancelled-prompt", "also cap the retry at three attempts"),
      hungUp.signal,
    );
    assert.deepEqual(abandoned, { action: "allow" }, "a cancelled prompt answers allow, as it always did");

    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-cancelled-prompt", { toolName: "Write" });
    const reviewed = await harness.coordinator.onReviewRequest(
      stop("session-cancelled-prompt", "Added the retry, capped at three."),
      newAbortSignal().signal,
    );
    assert.equal(reviewed.action, "block");
    const request = await readText(join(bundleDirOf(reviewed.reason!), "reviews", "0001", "request.md"));
    assert.match(request, /add a retry to upload\(\)/, "the prompt that armed the window");
    assert.match(
      request,
      /also cap the retry at three attempts/,
      "the prompt whose own hook was cancelled is mid-run guidance for this review",
    );
  } finally {
    await harness.dispose();
  }
});

/**
 * #736 R-fix (review pass 1): the recording must not wait on the settings read.
 * A cancelled prompt that landed in an armed window while the settings document
 * was unreadable returned before it was recorded, and once settings recovered the
 * next qualifying `Stop` reviewed that same window without that guidance.
 */
test("a cancelled prompt during an unreadable settings stretch still reaches the next review", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-outage-prompt", "add a retry to upload()"), newAbortSignal().signal);
    // The settings document breaks, and the next prompt's hook is cancelled inside
    // that stretch: its slot can arm nothing, but the window it landed in already
    // owns a baseline and is still going to be reviewed.
    harness.settingsUnreadable = true;
    const hungUp = newAbortSignal();
    hungUp.abort(new Error("the row hung up"));
    const abandoned = await harness.coordinator.onReviewRequest(
      ups("session-outage-prompt", "also cap the retry at three attempts"),
      hungUp.signal,
    );
    assert.deepEqual(abandoned, { action: "allow" }, "a cancelled prompt answers allow, as it always did");
    harness.settingsUnreadable = false;

    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-outage-prompt", { toolName: "Write" });
    const reviewed = await harness.coordinator.onReviewRequest(
      stop("session-outage-prompt", "Added the retry, capped at three."),
      newAbortSignal().signal,
    );
    assert.equal(reviewed.action, "block", "the armed window survived the outage and still reviewed the change");
    const request = await readText(join(bundleDirOf(reviewed.reason!), "reviews", "0001", "request.md"));
    assert.match(request, /add a retry to upload\(\)/, "the prompt that armed the window");
    assert.match(
      request,
      /also cap the retry at three attempts/,
      "and the prompt whose hook was cancelled while the settings could not be read",
    );
  } finally {
    await harness.dispose();
  }
});

test("a Stop never reaches a reviewer when the frozen window has no resolvable reviewer", async () => {
  const harness = await createHarness();
  try {
    // The window freezes its reviewer selection when it is armed, so this is
    // the shape that matters: a configuration whose reviewer cannot resolve.
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    await harness.coordinator.onReviewRequest(ups("session-no-reviewer"), newAbortSignal().signal);
    assert.ok((await harness.records()).length >= 1, "arming still captures a baseline");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-no-reviewer", { toolName: "Write" });
    const verdict = await harness.coordinator.onReviewRequest(stop("session-no-reviewer"), newAbortSignal().signal);
    assert.equal(verdict.action, "allow");
    assert.match(verdict.userMessage ?? "", /no configured reviewer is currently available/);
    assert.equal(await harness.calls(), 0);
    // The window stays open with its baseline so a later turn can still review.
    assert.ok((await harness.records()).length >= 1);
  } finally {
    await harness.dispose();
  }
});

/**
 * #736 U8: native has no settings-save event, so a window picks up a
 * Review-settings reviewer change at its next `Stop` through the same
 * `reconcileWindowReviewerSelection` Pi calls when settings are saved.
 */
test("a reviewer change in Review settings reconciles the open window at its next reviewed Stop", async () => {
  const harness = await createHarness();
  const agents = harness.config.externalAgents;
  try {
    // Armed while the configured reviewer cannot resolve — the shape of a user
    // who has not finished configuring Review settings.
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    await harness.coordinator.onReviewRequest(ups("session-reconcile"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-reconcile", { toolName: "Write" });

    // The user fixes the reviewer mid-window. Native reads fresh settings on
    // every request, so this Stop reconciles the window instead of reporting the
    // stale frozen selection forever.
    harness.config = {
      ...harness.config,
      externalAgents: agents,
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "fake" }] },
    };
    const verdict = await harness.coordinator.onReviewRequest(stop("session-reconcile"), newAbortSignal().signal);
    assert.equal(verdict.action, "block", "the reconciled selection ran the review");
    assert.doesNotMatch(verdict.userMessage ?? "", /no configured reviewer/, "the stale frozen selection is not reported");
    assert.match(
      verdict.userMessage ?? "",
      /review gate: 1 review window\(s\) reconciled to the updated reviewer settings \(1 configured reviewer\(s\)\); preserved evidence and history are unchanged/,
    );
    assert.match(verdict.userMessage ?? "", /passed/, "and the Stop reviewed the change");
    assert.equal(await harness.calls(), 1, "the reconciled reviewer actually ran");
  } finally {
    await harness.dispose();
  }
});

test("a Stop whose reviewer settings are unchanged carries no reconcile notice", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-no-change"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-no-change", { toolName: "Write" });
    const verdict = await harness.coordinator.onReviewRequest(stop("session-no-change"), newAbortSignal().signal);
    assert.equal(verdict.action, "block");
    assert.match(verdict.userMessage ?? "", /passed/);
    assert.doesNotMatch(verdict.userMessage ?? "", /reconciled to the updated reviewer settings/);
  } finally {
    await harness.dispose();
  }
});

test("a non-qualifying Stop after a reviewer change stays completely quiet", async () => {
  const harness = await createHarness();
  const agents = harness.config.externalAgents;
  try {
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    await harness.coordinator.onReviewRequest(ups("session-quiet-reconcile"), newAbortSignal().signal);
    // A workspace change with no reported qualifying call: K1 keeps this turn
    // quiet whatever the reviewer settings say, so the reconcile never becomes a
    // notice of its own.
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.config = {
      ...harness.config,
      externalAgents: agents,
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "fake" }] },
    };
    const verdict = await harness.coordinator.onReviewRequest(stop("session-quiet-reconcile"), newAbortSignal().signal);
    assert.deepEqual(verdict, { action: "allow" }, "no notice at all, reconcile included");
    assert.equal(await harness.calls(), 0);
  } finally {
    await harness.dispose();
  }
});

/**
 * #736 R-fix: the reconcile notice is composed at the one delivery point, so a
 * `Stop` that reconciled its window and then answered a quiet allow could not
 * carry it — and it never gets a second chance, because that `Stop` already
 * swapped the window's frozen selection. The notice stays pending on the window,
 * and the next `Stop` that notifies or reviews says it once.
 */
test("a reconcile notice a quiet Stop could not carry is said once by the next reviewed Stop", async () => {
  const harness = await createHarness();
  const agents = harness.config.externalAgents;
  try {
    // Armed while the configured reviewer cannot resolve, so the window's frozen
    // selection really does change when the user fixes it mid-window.
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    await harness.coordinator.onReviewRequest(ups("session-pending-reconcile"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.config = {
      ...harness.config,
      externalAgents: agents,
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "fake" }] },
    };
    // A workspace change with no reported qualifying call: this `Stop` reconciles
    // the window and then settles quiet, and it stays quiet — the notice is what
    // a turn that can be told receives, never a notice of its own.
    const quiet = await harness.coordinator.onReviewRequest(stop("session-pending-reconcile"), newAbortSignal().signal);
    assert.deepEqual(quiet, { action: "allow" }, "the quiet allow still shows nothing");
    assert.equal(await harness.calls(), 0);

    // The next qualifying `Stop` of the SAME window runs the review the reconciled
    // selection makes possible, and carries the notice this window still owed.
    await writeFile(join(harness.workspace, "index.ts"), "after, with a reported change\n", "utf8");
    harness.coordinator.noteToolActivity("session-pending-reconcile", { toolName: "Write" });
    const reviewed = await harness.coordinator.onReviewRequest(stop("session-pending-reconcile"), newAbortSignal().signal);
    assert.equal(reviewed.action, "block");
    assert.match(reviewed.userMessage ?? "", /passed/);
    assert.match(
      reviewed.userMessage ?? "",
      /review gate: 1 review window\(s\) reconciled to the updated reviewer settings \(1 configured reviewer\(s\)\); preserved evidence and history are unchanged/,
      "the notice the quiet Stop could not carry travels with the first verdict that can carry one",
    );

    // A following reviewed Stop of the same window never repeats it. This route
    // reports no structured writes, so after the pass only a new user request
    // (not status or drift) makes the next turn reviewable work (#316/#754).
    await harness.coordinator.onReviewRequest(ups("session-pending-reconcile", "make one more change"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after again\n", "utf8");
    harness.coordinator.noteToolActivity("session-pending-reconcile", { toolName: "Write" });
    const following = await harness.coordinator.onReviewRequest(stop("session-pending-reconcile"), newAbortSignal().signal);
    assert.equal(following.action, "block");
    assert.match(following.userMessage ?? "", /passed/);
    assert.doesNotMatch(following.userMessage ?? "", /reconciled to the updated reviewer settings/, "said once, never again");
  } finally {
    await harness.dispose();
  }
});

test("a Stop that reconciled the window and then hit its deadline still reports the reconciliation", async () => {
  // The reconcile runs before the reviewer does, so a settlement this host's own
  // deadline cancelled has already swapped the window's selection. The timeout
  // reply is the only notice the user will ever get for that change, and the next
  // Stop — under unchanged settings — has nothing left to announce.
  const deadlineMs = 1_500;
  const harness = await createHarness({ liveReviewerDelay: true, reviewerDelayMs: 6_000, deadlineMs });
  const requests = ownRequestDeadlines(harness, deadlineMs);
  const guard = hangGuard("retry after reconciliation deadline", 30_000);
  const agents = harness.config.externalAgents;
  try {
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    const armed = await guard.watch(requests.start(ups("session-deadline-reconcile")).answer);
    assert.equal(armed.action, "allow");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-deadline-reconcile", { toolName: "Write" });
    harness.config = {
      ...harness.config,
      externalAgents: agents,
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "fake" }] },
    };
    // Expire only the reconciled Stop, after it actually reaches the reviewer.
    // A slow Git checkout or process launch must not time out the retry too.
    const first = requests.start(stop("session-deadline-reconcile"));
    await guard.watch(waitFor(async () => (await harness.calls()) === 1, 20_000));
    first.fire();
    const timedOut = await guard.watch(first.answer);
    assert.equal(timedOut.action, "allow");
    assert.match(timedOut.userMessage ?? "", /time limit/);
    assert.match(
      timedOut.userMessage ?? "",
      /review gate: 1 review window\(s\) reconciled to the updated reviewer settings \(1 configured reviewer\(s\)\); preserved evidence and history are unchanged/,
      "the timed-out Stop still reports the selection it swapped in",
    );

    // The same window, no new qualifying call, and a fast reviewer from here on.
    assert.ok(harness.setDelay, "the harness exposes a live reviewer delay");
    await harness.setDelay(0);
    const retry = await guard.watch(requests.start(stop("session-deadline-reconcile")).answer);
    assert.equal(retry.action, "block", `the reconciled selection reviewed the pending change (${JSON.stringify(retry)})`);
    assert.equal(await harness.calls(), 2);
    assert.match(retry.userMessage ?? "", /passed/);
    assert.doesNotMatch(retry.userMessage ?? "", /reconciled to the updated reviewer settings/, "the notice is not repeated");
  } finally {
    requests.releaseAll();
    guard.done();
    await harness.dispose();
  }
});

test("a transmission that could not be created still reports the reconciliation with the failure", async () => {
  // The reconcile happens before the reviewer runs, so a review that failed only
  // when its transmission was created — the bundle directory cannot be made
  // beneath a regular file — already swapped the window's selection. That failure
  // is answered outside the settlement, so composing the notice at delivery is
  // what keeps the change from going unreported.
  let workspace = "";
  const harness = await createHarness({
    reviewOutputForTests: (output) => ({
      ...output,
      invocationDir: join(workspace, "index.ts", "reviews", "1"),
    }),
  });
  workspace = harness.workspace;
  const agents = harness.config.externalAgents;
  try {
    harness.config = {
      ...harness.config,
      externalAgents: {},
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
    };
    await harness.coordinator.onReviewRequest(ups("session-transmission-fail"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-transmission-fail", { toolName: "Write" });
    harness.config = {
      ...harness.config,
      externalAgents: agents,
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "fake" }] },
    };
    const verdict = await harness.coordinator.onReviewRequest(stop("session-transmission-fail"), newAbortSignal().signal);
    assert.equal(verdict.action, "allow");
    assert.match(verdict.userMessage ?? "", /automatic review failed/, "the transmission failure is still reported");
    assert.match(
      verdict.userMessage ?? "",
      /review gate: 1 review window\(s\) reconciled to the updated reviewer settings \(1 configured reviewer\(s\)\); preserved evidence and history are unchanged/,
      "and it reports the selection this Stop already swapped in",
    );
    assert.ok(Buffer.byteLength(verdict.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
    assert.equal(await harness.calls(), 1, "the reconciled reviewer did run");
  } finally {
    await harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Settlement ownership, cancellation, and the transport's inline limits
// ---------------------------------------------------------------------------

test("a pass's reviewed after-checkpoint is retired by the response turn, not left for teardown", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-after"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-after", { toolName: "Write" }); // U21: a change alone is no longer a review
    const passed = await harness.coordinator.onReviewRequest(stop("session-after"), newAbortSignal().signal);
    assert.equal(passed.action, "block");
    // The open window owns its baseline AND the reviewed after-checkpoint the
    // pass handed to the response exchange.
    assert.equal((await harness.records()).length, 2);

    // The confirmation reports no qualifying call, so it settles as a pass that
    // produced nothing new and closes the window, releasing both checkpoints.
    // #754: activity alone after a pass, with no delta, is not a review.
    harness.coordinator.noteToolActivity("session-after", { toolName: "Read" });
    const response = await harness.coordinator.onReviewRequest(stop("session-after", "Confirmed, nothing else."), newAbortSignal().signal);
    assert.equal(response.action, "allow");
    // Asserted BEFORE teardown: a reviewed-after record that only disappears
    // when the fixture deletes the whole tree is a leak, not cleanup. Nothing
    // in this conversation can reference it once the turn settled.
    await waitFor(async () => (await harness.records()).length === 0, 5_000);
    assert.deepEqual(await harness.records(), [], "the settled after-checkpoint is released while the conversation is still live");
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 0 });
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a second review in one window retires the checkpoint the first one reviewed", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-chain"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-chain", { toolName: "Write" }); // U21: a change alone is no longer a review
    assert.equal((await harness.coordinator.onReviewRequest(stop("session-chain"), newAbortSignal().signal)).action, "block");
    await harness.setMode("needs_changes");
    // A new request in the same window: this route reports no structured
    // writes, so status and drift alone would not rearm the passed review.
    await harness.coordinator.onReviewRequest(ups("session-chain", "now add two.ts"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "two.ts"), "two\n", "utf8");
    harness.coordinator.noteToolActivity("session-chain", { toolName: "Write" });
    assert.equal((await harness.coordinator.onReviewRequest(stop("session-chain"), newAbortSignal().signal)).action, "block");
    // Two settlements, one live chain of descriptors — never a pile of every
    // baseline this window ever passed.
    const records = await harness.records();
    assert.ok(records.length <= 2, `only reachable descriptors survive, saw ${records.length}`);
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 1 });
    assert.deepEqual(await harness.records(), [], "dispose still owns everything");
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a cancelled review keeps its qualifying activity so the next Stop retries the same change", async () => {
  const harness = await createHarness({ reviewerDelayMs: 500 });
  try {
    await harness.coordinator.onReviewRequest(ups("session-retry"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    // One qualifying call, reported BEFORE the first attempt, and never again.
    harness.coordinator.noteToolActivity("session-retry", { toolName: "Write" });

    const first = newAbortSignal();
    const running = harness.coordinator.onReviewRequest(stop("session-retry"), first.signal);
    // Cancel once the reviewer is provably running. A fixed delay only assumes
    // the child had started, which a slower process start can break; the call
    // record is written after the reviewer's stdin closes, so seeing it is the
    // proof that this Stop really reached the reviewer.
    await waitFor(async () => (await harness.calls()) === 1, 20_000);
    first.abort(new Error("the row hung up"));
    assert.deepEqual(await running, { action: "allow" }, "a cancellation never blocks a turn the provider stopped waiting for");

    // No new tool event: the unreviewed change is still pending, so the retry
    // must run the reviewer again rather than treating the turn as reviewed.
    const retry = await harness.coordinator.onReviewRequest(stop("session-retry"), newAbortSignal().signal);
    assert.equal(retry.action, "block", "cancelling must not consume the only qualifying activity");
    assert.match(retry.reason ?? "", /Complete immutable pass evidence/);
    assert.equal(await harness.calls(), 2, "the aborted attempt and the retry each reached the reviewer");
  } finally {
    await harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// The activity watermark tracks the LAST RECORDED review (#736 U6)
//
// `qualifyingToolActivity` is this lane's stand-in for Pi's
// `hasNewQualifyingToolCall`, which measures from `window.reviewHistory.at(-1)`.
// So the watermark is set once, when a window first gets its baseline, and moves
// only when a verdict is recorded. Everything that records no verdict — a
// cancellation, the overall deadline, a run with no result, a transmission that
// could not be rendered — leaves it where it was, and the next `Stop` of the same
// window re-reviews with no new tool call.
// ---------------------------------------------------------------------------

test("a review the overall deadline cancelled is retried by the next Stop of the same window with no new tool call", async () => {
  // The deadline notice promises the change "stays pending for a later turn".
  // That is only true while the timed-out turn spent nothing: the very next Stop
  // — with no new qualifying call — has to reach the reviewer again.
  const deadlineMs = 1_500;
  const harness = await createHarness({ liveReviewerDelay: true, reviewerDelayMs: 6_000, deadlineMs });
  const deadlines: ControlledDeadline[] = [];
  const start = (event: NativeReviewRequest) => {
    const request = takeOverRequestDeadline(deadlineMs,
      () => harness.coordinator.onReviewRequest(event, newAbortSignal().signal));
    deadlines.push(request.deadline);
    return request;
  };
  const guard = hangGuard("retry after review deadline", 30_000);
  try {
    const armed = await guard.watch(start(ups("session-u6-deadline")).result);
    assert.deepEqual(armed, { action: "allow" });
    assert.equal((await harness.records()).length, 1, "the prompt captured the baseline before the write");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-u6-deadline", { toolName: "Write" });

    // The fake reviewer records its call after stdin closes. Expire this Stop
    // only once it has reached the reviewer, not after an assumed startup time.
    const first = start(stop("session-u6-deadline"));
    await guard.watch(waitFor(async () => (await harness.calls()) === 1, 20_000));
    first.deadline.fire();
    const timedOut = await guard.watch(first.result);
    assert.equal(timedOut.action, "allow");
    assert.match(timedOut.userMessage ?? "", /time limit/);
    assert.equal(await harness.calls(), 1, "the timed-out attempt reached the reviewer");

    // Same window, no new tool call. Leave the retry's deadline unfired so
    // queue drain and reviewer startup cannot decide whether the retry passes.
    assert.ok(harness.setDelay, "the harness exposes a live reviewer delay");
    await harness.setDelay(0);
    const retry = await guard.watch(start(stop("session-u6-deadline")).result);
    assert.equal(retry.action, "block", `a review that recorded no verdict spent no activity (${JSON.stringify(retry)})`);
    assert.match(retry.userMessage ?? "", /passed/);
    assert.equal(await harness.calls(), 2, "the timed-out attempt and the retry each reached the reviewer");
  } finally {
    for (const deadline of deadlines) deadline.release();
    guard.done();
    await harness.dispose();
  }
});

test("a reviewer failure that recorded no verdict is retried by the next Stop with no new tool call", async () => {
  // The run output that carries no `result` at all is the closed
  // `No reviewers configured.` shape: nothing was transmitted, so nothing was
  // recorded, so the turn's qualifying call is still unspent. A native settlement
  // with a resolvable reviewer can never produce that output by itself, so the
  // harness maps the real run's output onto it once (see `reviewOutputForTests`).
  // A real result-less run never reached a reviewer, so it never handed off an
  // after-checkpoint either. This one did, so the fixture releases that
  // descriptor the way the settlement would have, and the assertion below proves
  // it is really gone rather than disappearing with the temporary root.
  let stripResult = true;
  let discardedRelease: (() => Promise<void>) | undefined;
  const harness = await createHarness({
    reviewOutputForTests: (output) => {
      if (!stripResult) return output;
      stripResult = false;
      discardedRelease = output.releaseReviewedBaseline;
      return { ...output, result: undefined };
    },
  });
  try {
    await harness.coordinator.onReviewRequest(ups("session-u6-noresult"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-u6-noresult", { toolName: "Write" });

    const failed = await harness.coordinator.onReviewRequest(stop("session-u6-noresult"), newAbortSignal().signal);
    assert.deepEqual(
      { action: failed.action, notice: /reviewer failed/.test(failed.userMessage ?? "") },
      { action: "allow", notice: true },
      "a run with no verdict delivers nothing and records nothing",
    );
    assert.equal(await harness.calls(), 1);

    await discardedRelease?.();
    await waitFor(async () => (await harness.records()).length === 1, 5_000);
    assert.equal((await harness.records()).length, 1, "only the window's own baseline survives the discarded run");

    const retry = await harness.coordinator.onReviewRequest(stop("session-u6-noresult"), newAbortSignal().signal);
    assert.equal(retry.action, "block", "the unrecorded failure is retried with no new tool call");
    assert.match(retry.userMessage ?? "", /passed/);
    assert.equal(await harness.calls(), 2, "the failed attempt and the retry each reached the reviewer");
  } finally {
    await harness.dispose();
  }
});

test("a transmitted verdict advances the watermark, so a following turn with no qualifying call runs no reviewer", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-u6-recorded"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-u6-recorded", { toolName: "Write" });
    const corrected = await harness.coordinator.onReviewRequest(stop("session-u6-recorded"), newAbortSignal().signal);
    assert.equal(corrected.action, "block", "the correction was transmitted and recorded");
    assert.equal(await harness.calls(), 1);

    // The verdict is in the window's review history now, so this turn's activity
    // is spent: the next Stop is a quiet no-review turn, not a second review of
    // the same feedback.
    const quiet = await harness.coordinator.onReviewRequest(stop("session-u6-recorded", "Working on it."), newAbortSignal().signal);
    assert.equal(quiet.action, "allow");
    assert.match(quiet.userMessage ?? "", /earlier requested changes remain unresolved/);
    assert.equal(await harness.calls(), 1, "a recorded verdict is never reviewed twice");
  } finally {
    await harness.dispose();
  }
});

test("a second prompt of an armed window never spends activity reported since the last recorded review", async () => {
  // The watermark belongs to the window's last RECORDED review, so a new
  // exchange of an already-armed window must never resample it. Before U6 every
  // prompt did, which spent the pending call on the prompt itself and left the
  // change it made unreviewed until some later qualifying call.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-u6-prompt", "the first request"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-u6-prompt", { toolName: "Write" });
    const corrected = await harness.coordinator.onReviewRequest(stop("session-u6-prompt"), newAbortSignal().signal);
    assert.equal(corrected.action, "block", "a recorded verdict advances the watermark to here");
    assert.equal(await harness.calls(), 1);

    // A quiet response turn: no qualifying call, so it records nothing, but it
    // completes the exchange and leaves the unresolved window on its baseline —
    // the state a later prompt must not resample the watermark over.
    const quiet = await harness.coordinator.onReviewRequest(stop("session-u6-prompt", "Working on it."), newAbortSignal().signal);
    assert.equal(quiet.action, "allow");
    assert.equal(await harness.calls(), 1, "the quiet response turn ran no reviewer");
    assert.ok((await harness.records()).length >= 1, "the unresolved window survives with its baseline");

    // The qualifying call is reported BEFORE the next prompt, so it is activity
    // since the recorded verdict, and the prompt itself may not spend it.
    await writeFile(join(harness.workspace, "index.ts"), "the correction\n", "utf8");
    harness.coordinator.noteToolActivity("session-u6-prompt", { toolName: "Write" });
    await harness.coordinator.onReviewRequest(ups("session-u6-prompt", "the second request"), newAbortSignal().signal);

    const reviewed = await harness.coordinator.onReviewRequest(stop("session-u6-prompt"), newAbortSignal().signal);
    assert.equal(reviewed.action, "block", "the second prompt did not consume the pending qualifying call");
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// The overall review deadline
// ---------------------------------------------------------------------------

test("the coordinator's overall review deadline sits inside the provider's own hook timeout", () => {
  assert.equal(NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS, 3600);
  assert.equal(NATIVE_REVIEW_DEADLINE_MS, NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS * 1000 - 300_000);
  assert.ok(NATIVE_REVIEW_DEADLINE_MS < NATIVE_REVIEW_HOOK_RELAY_DEADLINE_MS,
    "the host's review deadline is the first one to fire, never the relay's backstop");
});

test("a review that outlives its overall deadline is cancelled like a hang-up and the conversation proceeds", async () => {
  const harness = await createHarness({ liveReviewerDelay: true, reviewerDelayMs: 6_000, deadlineMs: 2_000 });
  try {
    await harness.coordinator.onReviewRequest(ups("session-deadline"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-deadline", { toolName: "Write" });

    const started = Date.now();
    const timedOut = await harness.coordinator.onReviewRequest(stop("session-deadline"), newAbortSignal().signal);
    const waited = Date.now() - started;
    assert.equal(timedOut.action, "allow", "a timed-out review never blocks the turn it could not finish");
    assert.ok(waited >= 1_800, `the deadline ended the wait, not the reviewer (${waited}ms)`);
    assert.ok(waited < 5_000, `the deadline fired long before the slow reviewer finished (${waited}ms)`);
    assert.match(timedOut.userMessage ?? "", /time limit/);
    assert.match(timedOut.userMessage ?? "", /not reviewed/);
    assert.ok(Buffer.byteLength(timedOut.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES,
      "the timeout notice is a deliverable bounded notice");

    // Exactly the cancellation contract: the window keeps its baseline, so the
    // unreviewed change is still owned and still pending.
    assert.ok((await harness.records()).length >= 1, "the deadline keeps the unreviewed baseline");

    // A later request for the SAME conversation proceeds: with a fast reviewer,
    // the next Stop reviews the very same change to a pass, which also proves the
    // timed-out turn spent neither the window nor the turn's qualifying activity.
    assert.ok(harness.setDelay, "the harness exposes a live reviewer delay");
    await harness.setDelay(0);
    const next = await harness.coordinator.onReviewRequest(stop("session-deadline"), newAbortSignal().signal);
    assert.equal(next.action, "block", "the timed-out turn did not consume the pending change");
    assert.match(next.userMessage ?? "", /passed/);
    assert.equal(await harness.calls(), 2, "the timed-out attempt and the later review each reached the reviewer");

    // The pass armed its response turn; the unchanged turn after it closes the
    // completed window exactly as it would have with no deadline in the story.
    const closed = await harness.coordinator.onReviewRequest(stop("session-deadline", ""), newAbortSignal().signal);
    assert.equal(closed.action, "allow");

    const { unreviewedConversations } = await harness.coordinator.dispose();
    assert.equal(unreviewedConversations, 0, "the completed review closed its window");
    assert.deepEqual(await harness.records(), [], "the deadline leaked no checkpoint record behind");
  } finally {
    await harness.dispose();
  }
});

// The ordering this case pins, stated as it is actually reached: the second Stop
// is ACCEPTED while queued behind the first, so its deadline — which starts at
// acceptance and spans the queue wait — has already been running through that
// queueing; the test then fires it once that Stop has reached its own census.
test("a request accepted behind another answers allow with its own notice when its deadline fires", async () => {
  // #816: this fixture used to share ONE real 300ms wall-clock deadline between
  // all three requests, and on a loaded Windows runner the PROMPT's own baseline
  // capture outlived 300ms. The prompt was then the request that timed out, its
  // window was disabled, and both Stops found nothing armed and took the
  // documented quiet allow for an unarmed window about 300ms BEFORE their own
  // deadlines could fire — an answer this lane intends, not the notice this case
  // is about. Every deadline here is taken over and nothing expires on the
  // wall clock, so the ordering is the fixture's and never the machine's.
  const deadlineMs = 1_500;
  const harness = await createHarness({ deadlineMs });
  const requests = ownRequestDeadlines(harness, deadlineMs);
  // A census that never answers holds a settlement in flight, so the second Stop
  // really is queued behind the first rather than racing it. Counting the calls
  // is what proves each Stop reached its OWN gate.
  let censuses = 0;
  harness.background = () => {
    censuses += 1;
    return new Promise<NativeReviewBackgroundState>(() => undefined);
  };
  // The only handles this fixture leaves outstanding are the coordinator's own
  // unref'd deadline timers, so a referenced guard is what turns a watchdog that
  // never fires into a failure rather than a drained event loop.
  const guard = hangGuard("queued review deadline", 30_000);
  try {
    const armed = await guard.watch(requests.start(ups("session-queued")).answer);
    assert.deepEqual(armed, { action: "allow" }, "PREMISE: the prompt armed its window, which is what both Stops need");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-queued", { toolName: "Write" });

    const running = requests.start(stop("session-queued"));
    let runningAnswered = false;
    void running.answer.then(() => { runningAnswered = true; });
    // PREMISE: the running Stop is inside its own background census, so it is
    // genuinely in flight — and still unanswered, so the next request is
    // genuinely queued behind it.
    await waitFor(async () => censuses === 1, 5_000);
    assert.equal(runningAnswered, false, "PREMISE: the running Stop is parked in its census, unanswered");

    const queued = requests.start(stop("session-queued"));
    let queuedAnswered = false;
    void queued.answer.then(() => { queuedAnswered = true; });
    // Serialize the claim instead of assuming it: after giving the event loop a
    // whole turn, the queued Stop has still entered no census of its own, so it
    // is the conversation's chain — not machine speed — that keeps it behind the
    // first Stop. Without this yield a regression that let both Stops reach the
    // background gate at once would slip past the premises below.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(censuses, 1, "PREMISE: the queued Stop has reached no census of its own yet");
    assert.equal(runningAnswered, false, "PREMISE: the running Stop is still parked, unanswered");
    assert.equal(queuedAnswered, false, "PREMISE: the queued Stop has no answer while the first census is unanswered");
    assert.equal(queued.fired, false, "PREMISE: and its own deadline has not passed");

    running.fire();
    const first = await guard.watch(running.answer);
    assert.equal(first.action, "allow", `a timed-out review never blocks its turn (${JSON.stringify(first)})`);
    assert.match(first.userMessage ?? "", /time limit/);

    // THE ORDERING: one request's deadline belongs to that request alone. The
    // queued Stop was neither answered nor timed out by the other's deadline,
    // and its settlement has now reached its OWN census — so the answer it gets
    // can only come from its own deadline firing.
    assert.equal(queuedAnswered, false, "the running request's deadline answered nothing but itself");
    assert.equal(queued.fired, false, "and fired nothing but its own timer");
    await waitFor(async () => censuses === 2, 5_000);
    assert.equal(queuedAnswered, false, "PREMISE: the queued Stop is still parked in its own census, unanswered");

    queued.fire();
    const second = await guard.watch(queued.answer);
    assert.equal(second.action, "allow", "a queued request whose deadline passed still answers, and never blocks");
    assert.match(second.userMessage ?? "", /time limit/, "and its notice is not lost to the time it spent queued");
    assert.equal(censuses, 2, "each Stop reached its own background census and went no further");
    assert.equal(await harness.calls(), 0, "neither timed-out request launched a reviewer");

    // Exactly the cancellation contract, unchanged by the queueing: the window
    // keeps its baseline, so the unreviewed change stays owned and pending.
    assert.ok((await harness.records()).length >= 1, "the deadlines kept the unreviewed baseline");
    const { unreviewedConversations } = await guard.watch(harness.coordinator.dispose());
    assert.equal(unreviewedConversations, 1, "the queued timeout left the change pending, not spent");
    assert.deepEqual(await harness.records(), [], "the deadlines leaked no checkpoint record behind");
  } finally {
    requests.releaseAll();
    guard.done();
    await harness.dispose();
  }
});

// #816: the other ordering of the same queue. The QUEUED Stop's deadline fires
// while the first Stop is still parked in its census, before the queued one has
// reached any gate of its own. Its answer must come from its own deadline alone,
// immediately, without waiting for the request ahead of it; the request ahead of
// it must be untouched; and once the chain finally reaches the cancelled Stop it
// must start no census, review nothing, and leave the armed window pending.
test("#816 a queued request whose deadline fires while the request ahead is held answers at once and starts no census", async () => {
  const deadlineMs = 1_500;
  const harness = await createHarness({ deadlineMs });
  const requests = ownRequestDeadlines(harness, deadlineMs);
  let censuses = 0;
  harness.background = () => {
    censuses += 1;
    return new Promise<NativeReviewBackgroundState>(() => undefined);
  };
  const guard = hangGuard("queued deadline while the request ahead is held", 30_000);
  try {
    const armed = await guard.watch(requests.start(ups("session-816-queued")).answer);
    assert.deepEqual(armed, { action: "allow" }, "PREMISE: the prompt armed its window");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-816-queued", { toolName: "Write" });

    const running = requests.start(stop("session-816-queued"));
    let runningAnswered = false;
    void running.answer.then(() => { runningAnswered = true; });
    await waitFor(async () => censuses === 1, 5_000);
    assert.equal(runningAnswered, false, "PREMISE: the running Stop is parked in its census, unanswered");

    const queued = requests.start(stop("session-816-queued"));
    let queuedAnswered = false;
    void queued.answer.then(() => { queuedAnswered = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(censuses, 1, "PREMISE: the queued Stop has reached no census of its own");
    assert.equal(queuedAnswered, false, "PREMISE: the queued Stop is unanswered behind the held census");

    queued.fire();
    const second = await guard.watch(queued.answer);
    assert.equal(second.action, "allow", "a queued request whose deadline passed answers allow, never block");
    assert.match(second.userMessage ?? "", /time limit/, "and carries its own time-limit notice");
    assert.equal(running.fired, false, "PREMISE: the request ahead's deadline never fired");
    assert.equal(runningAnswered, false, "the queued deadline answered nothing but its own request");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(censuses, 1, "the cancelled queued Stop started no census while the first is held");

    running.fire();
    const first = await guard.watch(running.answer);
    assert.equal(first.action, "allow", `a timed-out review never blocks its turn (${JSON.stringify(first)})`);
    assert.match(first.userMessage ?? "", /time limit/);

    // Dispose drains the conversation's chain, so the cancelled queued Stop has
    // been reached by the time it returns: it still entered no census.
    const { unreviewedConversations } = await guard.watch(harness.coordinator.dispose());
    assert.equal(censuses, 1, "once reached, the cancelled queued Stop still entered no census");
    assert.equal(await harness.calls(), 0, "neither timed-out request launched a reviewer");
    assert.equal(unreviewedConversations, 1, "both timeouts left the armed change pending, not spent");
    assert.deepEqual(await harness.records(), [], "the deadlines leaked no checkpoint record behind");
  } finally {
    requests.releaseAll();
    guard.done();
    await harness.dispose();
  }
});

/**
 * #816: the deterministic reproduction of the mechanism that made the queued
 * deadline case above answer a quiet allow on a slow runner. The prompt's own
 * baseline capture outlived the fixture's real 300ms deadline, so the PROMPT was
 * the request that timed out and disabled its window; both later Stops then
 * settled on the documented quiet allow for a window that was never armed, long
 * before their own deadlines. Held capture plus taken-over deadlines reproduce
 * that ordering on any machine, and pin what it proves: a deadline-expired
 * request always carries its notice (the timer resolves the reply itself), so a
 * quiet allow can only ever be a settlement that answered BEFORE its deadline.
 */
test("#816 a prompt that times out during its own capture leaves the later Stops the documented quiet allow", async () => {
  const deadlineMs = 1_500;
  const hold = captureHold();
  const harness = await createHarness({ deadlineMs, observeBaselineCapture: hold.seam });
  const requests = ownRequestDeadlines(harness, deadlineMs);
  const guard = hangGuard("held prompt capture against its own deadline", 30_000);
  try {
    hold.arm();
    const prompt = requests.start(ups("session-816"));
    let promptAnswered = false;
    void prompt.answer.then(() => { promptAnswered = true; });
    await waitFor(async () => hold.held() === 1, 5_000);
    assert.equal(promptAnswered, false, "PREMISE: the held capture leaves the prompt unanswered");
    assert.equal((await harness.records()).length, 1, "the held capture had already completed its checkpoint");

    prompt.fire();
    const armed = await guard.watch(prompt.answer);
    assert.equal(armed.action, "allow", "the provider proceeds when the turn's setup ran out of time");
    assert.match(armed.userMessage ?? "", /could not prepare this turn in time/);

    // The provider proceeded and the row worked, so a properly armed window WOULD
    // have reviewed this: the only thing that can keep these Stops quiet is that
    // the timed-out prompt armed nothing.
    await writeFile(join(harness.workspace, "index.ts"), "written while the capture was held\n", "utf8");
    harness.coordinator.noteToolActivity("session-816", { toolName: "Write" });

    const first = requests.start(stop("session-816"));
    const firstVerdict = await guard.watch(first.answer);
    assert.deepEqual(firstVerdict, { action: "allow" }, "the first Stop settles quietly, before its own deadline");
    assert.equal(first.fired, false, "and it settled on its own: its deadline never fired");

    const second = requests.start(stop("session-816"));
    const secondVerdict = await guard.watch(second.answer);
    assert.deepEqual(secondVerdict, { action: "allow" }, "the second Stop is quiet for the same reason");
    assert.equal(second.fired, false, "again with its own deadline unfired: no notice was lost, none was owed");

    assert.equal(await harness.calls(), 0, "a window that was never armed runs no reviewer");
    assert.ok((await harness.records()).length >= 1, "the held capture's checkpoint is still outstanding");

    // Releasing the held capture publishes nothing: the late baseline belongs to
    // a turn the provider already proceeded without, so it goes back to the store.
    hold.release();
    await waitFor(async () => (await harness.records()).length === 0, 10_000);
    assert.equal(await harness.calls(), 0, "the released late capture launched no reviewer");

    await guard.watch(harness.coordinator.dispose());
    assert.deepEqual(await harness.records(), [], "dispose leaves no checkpoint behind");
  } finally {
    hold.release();
    requests.releaseAll();
    guard.done();
    await harness.dispose();
  }
});

test("a cancelled baseline verification releases the queue, so a later Stop reviews the same change", async () => {
  // Verifying a baseline is the one settlement await an abort cannot interrupt:
  // a raw checkpoint `open`/read has no process to signal. Held unresolved, it is
  // exactly what used to park every later turn of this conversation behind a
  // request nobody is waiting for any more.
  //
  // Every request's own 1.5s deadline is under test control: the first Stop's
  // fires only once its verification is observed held, and the later Stop's
  // never fires, so its real review finishes however long this machine takes.
  // With one real wall-clock deadline for both, a runner slower than that
  // deadline times the later review out too, and it answers allow instead.
  const deadlineMs = 1_500;
  const realSetTimeout = globalThis.setTimeout;
  let holdNext = false;
  let held = 0;
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const harness = await createHarness({
    deadlineMs,
    observeBaselineVerification: async () => {
      if (!holdNext) return;
      holdNext = false;
      held += 1;
      await firstHeld;
    },
  });
  const deadlines: ControlledDeadline[] = [];
  const request = (event: NativeReviewRequest): { answer: Promise<NativeReviewVerdict>; deadline: ControlledDeadline } => {
    const { result, deadline } = takeOverRequestDeadline(
      deadlineMs,
      () => harness.coordinator.onReviewRequest(event, newAbortSignal().signal),
    );
    deadlines.push(deadline);
    return { answer: result, deadline };
  };
  /** The whole verdict, so an unexpected answer names its own message. */
  const shown = (verdict: NativeReviewVerdict): string => JSON.stringify(verdict);
  const guard = hangGuard("held baseline verification against the conversation queue", 30_000);
  try {
    const armed = await guard.watch(request(ups("session-hold")).answer);
    assert.deepEqual(armed, { action: "allow" }, "the prompt armed its window");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-hold", { toolName: "Write" });

    holdNext = true;
    let firstAnswered = false;
    const firstRequest = request(stop("session-hold"));
    void firstRequest.answer.then(() => { firstAnswered = true; });
    await waitFor(async () => held === 1, 5_000);
    assert.equal(firstAnswered, false, "the held Stop has no answer until its own deadline fires");
    firstRequest.deadline.fire();
    const first = await guard.watch(firstRequest.answer);
    assert.equal(first.action, "allow", `the timed-out Stop never blocks (${shown(first)})`);
    assert.match(first.userMessage ?? "", /time limit/);
    assert.equal(await harness.calls(), 0, "the held verification never reached the reviewer");

    // THE POINT: the queue advanced. With the first verification STILL held, a
    // later Stop runs a real review of the same change and passes it.
    const second = await guard.watch(request(stop("session-hold")).answer);
    assert.equal(second.action, "block", `a later Stop reviewed the same unreviewed change (${shown(second)})`);
    assert.match(second.userMessage ?? "", /passed/);
    assert.equal(await harness.calls(), 1, "only the later Stop reached the reviewer");

    // Releasing the held load must launch nothing: a late verification result is
    // dropped, and never reaches the capture or the reviewer invocation.
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await harness.calls(), 1, "the released late verification launched no reviewer");
    assert.equal(globalThis.setTimeout, realSetTimeout, "every deadline takeover restored the real setTimeout");

    await guard.watch(harness.coordinator.dispose());
    assert.deepEqual(await harness.records(), [], "dispose leaves no checkpoint behind");
  } finally {
    releaseFirst();
    for (const deadline of deadlines) deadline.release();
    guard.done();
    await harness.dispose();
  }
});

test("a configured Pi-model reviewer resolves only inside the host's Pi-scoped models, as in Pi", { skip: process.platform === "win32" }, async () => {
  // Live acceptance found the lane resolving against an empty scope always. The
  // scope is now the host's Pi-scoped models, exactly as a Pi session's own.
  const root = await makeRoot("pi-scope");
  const marker = join(root, "pi-invoked");
  const fakePi = join(root, "fake-pi");
  await writeFile(fakePi, `#!/bin/sh\necho invoked >> '${marker}'\nexit 3\n`, { mode: 0o700 });
  const piConfig = (harness: Harness): ReviewGateConfig => ({
    ...harness.config,
    review: { ...harness.config.review!, primaryReviewers: [{ source: "pi", model: "probe/reviewer-model" }] },
  });
  for (const scenario of [
    { name: "unscoped", scopedModels: undefined, expectInvoked: false },
    { name: "in-scope", scopedModels: ["probe/reviewer-model"], expectInvoked: true },
    { name: "excluded", scopedModels: ["probe/other-model"], expectInvoked: false },
  ] as const) {
    await rm(marker, { force: true });
    const harness = await createHarness({
      admittedPiCommand: fakePi,
      ...(scenario.scopedModels === undefined ? {} : { scopedModels: scenario.scopedModels }),
    });
    try {
      harness.config = piConfig(harness);
      const session = `session-scope-${scenario.name}`;
      await harness.coordinator.onReviewRequest(ups(session), newAbortSignal().signal);
      await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
      harness.coordinator.noteToolActivity(session, { toolName: "Write" });
      const verdict = await harness.coordinator.onReviewRequest(stop(session), newAbortSignal().signal);
      const invoked = fs.existsSync(marker);
      assert.equal(invoked, scenario.expectInvoked, `${scenario.name}: the Pi reviewer launch`);
      if (scenario.expectInvoked) {
        assert.doesNotMatch(verdict.userMessage ?? "", /no configured reviewer/, scenario.name);
      } else {
        assert.match(verdict.userMessage ?? "", /no configured reviewer is currently available/, scenario.name);
      }
    } finally {
      await harness.dispose();
    }
  }
});

test("a retained bundle outlives its closed window and is removed when the conversation ends, as in Pi", async () => {
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, retainBundles: "always" };
    await harness.coordinator.onReviewRequest(ups("session-retain"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-retain", { toolName: "Write" });
    const verdict = await harness.coordinator.onReviewRequest(stop("session-retain"), newAbortSignal().signal);
    assert.equal(verdict.action, "block");
    const bundleDir = bundleDirOf(verdict.reason!);

    // Switching the provider Off closes the window.
    harness.config = { ...harness.config, review: { ...harness.config.review!, primaryClaudeCodeEnabled: false } };
    assert.deepEqual(await harness.coordinator.onReviewRequest(ups("session-retain", "next"), newAbortSignal().signal), { action: "allow" });
    assert.ok(await exists(bundleDir), "the retained bundle survives the closed window");

    await harness.dispose();
    assert.equal(await exists(bundleDir), false, "the conversation's end removes it");
  } finally {
    await harness.dispose();
  }
});

/** One held gate the seam waits on, armed for exactly the next capture. */
function captureHold(): { arm(): void; held(): number; reached: Promise<void>; release(): void; seam: () => Promise<void> } {
  let armed = false;
  let held = 0;
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return {
    arm: () => { armed = true; },
    held: () => held,
    reached,
    release: () => release(),
    seam: async () => {
      if (!armed) return;
      armed = false;
      held += 1;
      reach();
      await gate;
    },
  };
}

/**
 * Wait until `prompt` is held at its baseline publish. The capture before it uses
 * Git and may be slow, so its time alone is no failure; the limit only stops a
 * hang. A prompt that answers first never reached the publish: fail at once and
 * show its answer.
 */
async function heldAtPublish(hold: ReturnType<typeof captureHold>, prompt: Promise<unknown>, limitMs = 120_000): Promise<void> {
  const early = await within("the prompt's baseline capture", limitMs, Promise.race([
    hold.reached.then(() => undefined),
    prompt.then((answer) => `answered ${JSON.stringify(answer)}`, (error: unknown) => `failed with ${String(error)}`),
  ]));
  if (early !== undefined) assert.fail(`the prompt ${early} before reaching its baseline publish`);
}

test("#1304 the baseline publish wait outlasts the old five second limit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const publish = captureHold();
  publish.arm();
  let outcome: unknown;
  const waiting = heldAtPublish(publish, new Promise(() => undefined)).then(() => { outcome = "reached"; }, (error: unknown) => { outcome = error; });
  t.mock.timers.tick(60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(outcome, undefined);
  const held = publish.seam();
  await waiting;
  assert.equal(outcome, "reached");
  publish.release();
  await held;
});

test("#1304 the baseline publish wait shows an early prompt answer at once and allows a slow capture", async () => {
  const publish = captureHold();
  let slowCapture: Promise<void> | undefined;
  const harness = await createHarness({ observeBaselineCapture: () => slowCapture, observeBaselinePublish: publish.seam });
  try {
    publish.arm();
    const undo = await breakCapture(harness);
    await assert.rejects(heldAtPublish(publish, harness.coordinator.onReviewRequest(ups("early-answer"), newAbortSignal().signal)),
      /the prompt answered \{"action":"allow","userMessage":".+\} before reaching its baseline publish/);
    await assert.rejects(heldAtPublish(publish, Promise.reject(new Error("hook failed"))),
      /the prompt failed with Error: hook failed before reaching its baseline publish/);
    assert.equal(publish.held(), 0);
    await undo();

    let finishCapture!: () => void;
    slowCapture = new Promise<void>((resolve) => { finishCapture = resolve; });
    const slow = harness.coordinator.onReviewRequest(ups("slow-capture"), newAbortSignal().signal);
    let reached = false;
    const waiting = heldAtPublish(publish, slow).then(() => { reached = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(reached, false, "a capture still running is neither reached nor failed");
    finishCapture();
    await waiting;
    assert.equal(publish.held(), 1);
    publish.release();
    assert.equal((await slow).action, "allow");
  } finally {
    publish.release();
    await harness.dispose();
  }
});

test("a prompt whose baseline capture outlives the deadline frees the queue and never publishes the late baseline", async () => {
  const hold = captureHold();
  const harness = await createHarness({ deadlineMs: 1_500, observeBaselineCapture: hold.seam });
  const guard = hangGuard("held prompt capture against the conversation queue", 30_000);
  try {
    hold.arm();
    const first = await guard.watch(harness.coordinator.onReviewRequest(ups("session-arm-stall"), newAbortSignal().signal));
    assert.equal(first.action, "allow", "a prompt that ran out of setup time proceeds");
    assert.match(first.userMessage ?? "", /could not prepare this turn in time/);
    await waitFor(async () => hold.held() === 1, 5_000);
    const late = await harness.records();
    assert.equal(late.length, 1, "the stalled capture had completed its checkpoint");

    // The provider proceeded and wrote; the late baseline must never cover it.
    await writeFile(join(harness.workspace, "index.ts"), "written while the capture was held\n", "utf8");
    harness.coordinator.noteToolActivity("session-arm-stall", { toolName: "Write" });
    const stopped = await guard.watch(harness.coordinator.onReviewRequest(stop("session-arm-stall"), newAbortSignal().signal));
    assert.deepEqual(stopped, { action: "allow" }, "the queue advanced past the held capture, and nothing was armed to review");
    assert.equal(await harness.calls(), 0);

    hold.release();
    await waitFor(async () => (await harness.records()).length === 0, 10_000);

    // The next prompt arms a fresh baseline of its own.
    const next = await guard.watch(harness.coordinator.onReviewRequest(ups("session-arm-stall", "next"), newAbortSignal().signal));
    assert.equal(next.action, "allow");
    assert.equal((await harness.records()).length, 1, "a fresh baseline for the next turn");
    await guard.watch(harness.coordinator.dispose());
    assert.deepEqual(await harness.records(), [], "dispose leaves no checkpoint behind");
  } finally {
    hold.release();
    guard.done();
    await harness.dispose();
  }
});

/**
 * #736 R-fix: an arm releases a baseline capture it must never publish — the
 * request was cancelled, or the publish itself failed. Pi raises
 * `orphan release failed` when that release fails; a native row has no such
 * channel, so the answer that reports the arm's failure says it instead.
 */
test("a capture that could not be published and could not be released is disclosed, not swallowed", async () => {
  let agentDir = "";
  const releases: boolean[] = [];
  const harness = await createHarness({
    observeBaselinePublish: async () => {
      // Damage the record the release has to verify first, so the real release
      // really fails, then fail the publish so the capture must be released.
      for (const record of await checkpointRecords(agentDir)) await writeFile(record, "damaged\n", "utf8");
      throw new Error("test: the window baseline could not be published");
    },
    observeUnpublishedCheckpointRelease: (released) => { releases.push(released); },
  });
  agentDir = harness.agentDir;
  try {
    const verdict = await harness.coordinator.onReviewRequest(ups("session-orphan-release"), newAbortSignal().signal);
    assert.equal(verdict.action, "allow", "a cleanup that failed never blocks or fails the turn");
    assert.match(verdict.userMessage ?? "", /automatic review failed/, "the arm failure is still reported");
    assert.match(
      verdict.userMessage ?? "",
      /review gate: automatic review could not remove a temporary review checkpoint it never published \(raw_checkpoint_failed/,
      "and the release that failed with it is disclosed — its operation AND the reason the real release gave",
    );
    assert.ok(Buffer.byteLength(verdict.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
    assert.deepEqual(releases, [false], "the real release of the unpublished capture failed");
    assert.ok((await harness.records()).length >= 1, "the record really is still there: the release failed");
    assert.equal(await harness.calls(), 0, "a turn that never armed runs no reviewer");
    // Said once: the following request of this conversation never repeats it.
    const following = await harness.coordinator.onReviewRequest(stop("session-orphan-release"), newAbortSignal().signal);
    assert.doesNotMatch(following.userMessage ?? "", /temporary review checkpoint/, "said once, never again");
  } finally {
    await harness.dispose();
  }
});

/**
 * #736 R-fix (review pass 2): a baseline capture that must never be published can
 * ALSO fail to release — in DETACHED cleanup, after the request that captured it
 * was answered by its own deadline and after its own conversation was superseded
 * and dropped. And the reply that finally says it may already be at the
 * transport's byte limit with another owed notice on top. So the disclosure
 * belongs to the lane, both fixed lines are reserved room before anything is
 * shortened, and each is spent only once it really travelled.
 */
test("a release that fails after its conversation is gone is still said, whole, and only once", async () => {
  let agentDir = "";
  let held = 0;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const releases: boolean[] = [];
  const harness = await createHarness({
    deadlineMs: 1_500,
    observeBaselineCapture: async () => {
      held += 1;
      if (held > 1) return;
      // The capture wrote its record; damage it so the release of a baseline that
      // must never be published really fails, then hold the completed capture
      // past this request's deadline.
      for (const record of await checkpointRecords(agentDir)) await writeFile(record, "damaged\n", "utf8");
      await gate;
    },
    observeUnpublishedCheckpointRelease: (released) => { releases.push(released); },
  });
  agentDir = harness.agentDir;
  const agents = harness.config.externalAgents;
  // Armed with a reviewer that cannot be resolved, so the next settlement really
  // reconciles and owes a line of its own.
  harness.config = {
    ...harness.config,
    externalAgents: {},
    review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "gone" }] },
  };
  const guard = hangGuard("held capture against the conversation queue", 30_000);
  try {
    const first = await guard.watch(harness.coordinator.onReviewRequest(ups("session-late-a"), newAbortSignal().signal));
    assert.equal(first.action, "allow", "a prompt that ran out of setup time proceeds");
    assert.match(first.userMessage ?? "", /could not prepare this turn in time/);
    assert.doesNotMatch(first.userMessage ?? "", /temporary review checkpoint/, "the release has not even run when the deadline answers");
    await waitFor(async () => held === 1, 5_000);

    // B takes the lane. A's conversation is superseded and dropped, so the
    // warning no longer has an owner to hold it.
    const armedB = await guard.watch(harness.coordinator.onReviewRequest(ups("session-late-b"), newAbortSignal().signal));
    assert.equal(armedB.action, "allow");

    // Let A's late capture go: the detached cleanup releases it, and fails.
    releaseGate();
    await waitFor(async () => releases.length === 1, 10_000);
    assert.deepEqual(releases, [false], "the release of the unpublished baseline failed");
    assert.ok((await harness.records()).length >= 1, "the record really is still there");

    // B's first reply owes BOTH lines and already carries a near-limit notice of
    // its own, because the lane cannot verify the background.
    harness.config = {
      ...harness.config,
      externalAgents: agents,
      review: { ...harness.config.review!, primaryReviewers: [{ source: "external", id: "fake" }] },
    };
    harness.background = { state: "unknown", detail: "unverifiable ".repeat(600) };
    harness.coordinator.noteToolActivity("session-late-b", { toolName: "Write" });
    const told = await guard.watch(harness.coordinator.onReviewRequest(stop("session-late-b"), newAbortSignal().signal));
    assert.equal(told.action, "allow");
    const lines = (told.userMessage ?? "").split("\n");
    const orphanLines = lines.filter((line) => line.includes("temporary review checkpoint it never published"));
    assert.equal(orphanLines.length, 1, "the cleanup line travels as one complete line");
    assert.match(orphanLines[0] ?? "", /\(raw_checkpoint_failed/,
      "and that whole line carries the real refusal reason");
    assert.equal(
      lines.filter((line) => line.includes("reconciled to the updated reviewer settings")).length,
      1,
      "and so does the reconcile line, in the same reply",
    );
    assert.ok(
      Buffer.byteLength(told.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES,
      "both lines fit inside the transport bound",
    );

    // And neither is said twice.
    const following = await guard.watch(harness.coordinator.onReviewRequest(stop("session-late-b"), newAbortSignal().signal));
    assert.doesNotMatch(following.userMessage ?? "", /temporary review checkpoint/, "the cleanup line is said once");
    assert.doesNotMatch(following.userMessage ?? "", /reconciled to the updated reviewer settings/, "the reconcile line is said once");
  } finally {
    releaseGate();
    guard.done();
    await harness.dispose();
  }
});

/**
 * #803: a settlement's own cleanup is not its verdict.
 *
 * The after-checkpoint the PREVIOUS settlement handed to the response exchange is
 * retired by this one. When that release does not complete, the review that
 * really ran still stands: the verdict keeps its action and its complete
 * transmission, the record stays owned rather than being forgotten, and the
 * failed cleanup is disclosed as one bounded operation/reason line on the same
 * verdict. The damage below lands AFTER the settlement's own review produced a
 * real verdict and BEFORE the outcome mapping, through the mapping seam.
 */
test("#803 a settlement whose owned checkpoint could not be released still delivers its needs_changes verdict", async () => {
  let baselineRecord = "";
  let beforeSecond: string[] = [];
  let damaged: string[] = [];
  let settlements = 0;
  const releases: boolean[] = [];
  const harness = await createHarness({
    backend: "claude",
    observeOwnedCheckpointRelease: (released) => { releases.push(released); },
    reviewOutputForTests: (output) => {
      settlements += 1;
      // Only the SECOND settlement of this window, and only AFTER its own review
      // produced a real verdict: this seam sits between the completed run and the
      // outcome mapping, so the damage lands after the review and before the
      // retirement that follows the transmission. Synchronous on purpose — the
      // record has to be really damaged before the mapping continues.
      if (settlements !== 2) return output;
      damaged = beforeSecond.filter((record) => record !== baselineRecord);
      assert.equal(damaged.length, 1, "the earlier settlement left exactly one owned after-checkpoint to retire");
      for (const record of damaged) fs.writeFileSync(record, "damaged\n", "utf8");
      return output;
    },
  });
  try {
    // Settlement 1: a real pass, which arms the response exchange — so the window
    // now owns BOTH its baseline and the reviewed after-checkpoint.
    await harness.coordinator.onReviewRequest(ups("session-retain"), newAbortSignal().signal);
    baselineRecord = (await harness.records())[0]!;
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-retain", { toolName: "Write" });
    const passed = await harness.coordinator.onReviewRequest(stop("session-retain"), newAbortSignal().signal);
    assert.equal(passed.action, "block");
    assert.equal((await harness.records()).length, 2, "the window owns its baseline AND the reviewed after-checkpoint");

    // Settlement 2: a real needs_changes, which retires settlement 1's record.
    await harness.setMode("needs_changes");
    // A new request in the same window, before any of its work: this route
    // reports no structured writes, so after a pass only a new user request
    // (never status or drift alone) makes the next turn reviewable (#316/#754).
    // The request joins the response exchange and captures nothing new.
    await harness.coordinator.onReviewRequest(ups("session-retain", "also handle the later case"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "later.ts"), "later\n", "utf8");
    harness.coordinator.noteToolActivity("session-retain", { toolName: "Write" });
    beforeSecond = await harness.records();
    const second = await harness.coordinator.onReviewRequest(stop("session-retain", "I made the correction."), newAbortSignal().signal);

    // The verdict survived the cleanup that failed after it.
    assert.equal(second.action, "block", "a failed cleanup never reclassifies a real needs_changes");
    assert.match(second.reason ?? "", /fix required/, "the complete transmission still reaches the model");
    assert.match(second.userMessage ?? "", /review gate: changes requested/, "the verdict's own notice is intact");
    assert.match(
      second.userMessage ?? "",
      /review gate: automatic review could not release a retired review checkpoint \(raw_checkpoint_failed/,
      "the release that failed is disclosed with its operation and its closed reason",
    );
    const lines = (second.userMessage ?? "").split("\n");
    assert.equal(lines.filter((line) => line.includes("could not release a retired review checkpoint")).length, 1,
      "one bounded line, never duplicated by the settlement's own retry");
    assert.ok(Buffer.byteLength(second.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES,
      "the verdict with the cleanup line on top stays inside the transport bound");
    assert.ok(parseNativeReviewVerdict({
      action: second.action,
      reason: second.reason,
      userMessage: second.userMessage,
    }), "and the broker still accepts the verdict, so the turn is not unreviewed");

    // No fake success and no deleting on a failed release: the release really
    // ran, really failed, and left the record this lane still owns in place. The
    // damaged record can never release successfully, so the refusals counted here
    // ARE the attempts made at it — exactly one, not "any number of them".
    assert.equal(releases.filter((released) => released === false).length, 1,
      "exactly one real release attempt at the refused descriptor, and it failed");
    for (const record of damaged) {
      assert.ok(await exists(record), "the still-owned record is retained, not deleted on a failed release");
    }
    assert.equal(await harness.calls(), 2, "both settlements really reached the reviewer");
    assert.equal((await harness.records()).length, 3,
      "the retained record sits next to the window's live baseline and after-checkpoint");

    // #803 (review): the refused record stays OWNED, but no later settlement
    // retries it — that retry would be post-verdict I/O which can outlive the
    // request's own deadline and answer a recorded verdict with the unreviewed
    // allow a cancellation gives. A later `Stop` settles, retires what it may,
    // and touches nothing that was already refused.
    const third = await harness.coordinator.onReviewRequest(stop("session-retain", "Still not corrected."), newAbortSignal().signal);
    assert.match(third.userMessage ?? "", /earlier requested changes remain unresolved/, "the later Stop really settled");
    assert.equal(releases.filter((released) => released === false).length, 1,
      "a later settlement never retries the refused descriptor");
    assert.ok(releases.includes(true), "and it still retires what it legitimately can");
    assert.doesNotMatch(third.userMessage ?? "", /could not release a retired review checkpoint/, "and its warning is not repeated");
    assert.deepEqual(await harness.coordinator.dispose(), { unreviewedConversations: 1 });
  } finally {
    await harness.dispose();
  }
});

/**
 * #803: the same on the other backend and with the snapshot-failure fallback
 * explicitly Off, on a PASS. The fallback setting decides nothing here — this
 * settlement's snapshot really worked — so the reply must carry the pass and the
 * cleanup line, and must not be turned into a snapshot warning.
 */
test("#803 fallback Off: a pass survives a release that failed, and the cleanup line is not a snapshot warning", async () => {
  let baselineRecord = "";
  let beforeSecond: string[] = [];
  let damaged: string[] = [];
  let settlements = 0;
  const releases: boolean[] = [];
  const harness = await createHarness({
    backend: "codex",
    observeOwnedCheckpointRelease: (released) => { releases.push(released); },
    reviewOutputForTests: (output) => {
      settlements += 1;
      if (settlements !== 2) return output;
      damaged = beforeSecond.filter((record) => record !== baselineRecord);
      assert.equal(damaged.length, 1, "the earlier settlement left exactly one owned after-checkpoint to retire");
      for (const record of damaged) fs.writeFileSync(record, "damaged\n", "utf8");
      return output;
    },
  });
  try {
    // Fallback Off, read live by both turns: an unrelated setting must not
    // swallow or reshape this disclosure.
    harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } } };
    await harness.coordinator.onReviewRequest({ ...ups("session-retain-codex"), backend: "codex" }, newAbortSignal().signal);
    baselineRecord = (await harness.records())[0]!;
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-retain-codex", { toolName: "Write" });
    assert.equal((await harness.coordinator.onReviewRequest({ ...stop("session-retain-codex"), backend: "codex" }, newAbortSignal().signal)).action, "block");
    assert.equal((await harness.records()).length, 2);

    // A new request in the same window, before any of its work: this route
    // reports no structured writes, so after a pass only a new user request
    // (never status or drift alone) makes the next turn reviewable (#316/#754).
    // The request joins the response exchange and captures nothing new.
    await harness.coordinator.onReviewRequest({ ...ups("session-retain-codex", "also handle the later case"), backend: "codex" }, newAbortSignal().signal);
    await writeFile(join(harness.workspace, "later.ts"), "later\n", "utf8");
    harness.coordinator.noteToolActivity("session-retain-codex", { toolName: "Write" });
    beforeSecond = await harness.records();
    const second = await harness.coordinator.onReviewRequest({ ...stop("session-retain-codex", "Still fine."), backend: "codex" }, newAbortSignal().signal);

    assert.equal(second.action, "block", "a failed cleanup never turns a pass into anything else");
    assert.match(second.userMessage ?? "", /^review gate: passed \(/, "the pass notice leads");
    assert.match(second.userMessage ?? "", /automatic review could not release a retired review checkpoint/,
      "and the cleanup the settlement could not complete is said with it");
    assert.doesNotMatch(second.userMessage ?? "", /snapshot could not be captured|Review disabled for this turn/,
      "a cleanup failure is never reported as a snapshot failure");
    assert.ok(Buffer.byteLength(second.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
    assert.equal(releases.filter((released) => released === false).length, 1,
      "one real release attempt at the refused descriptor, refused, and never retried by a settlement");
    for (const record of damaged) assert.ok(await exists(record), "the record stays owned rather than being forgotten");
  } finally {
    await harness.dispose();
  }
});

/**
 * #803: the same disclosure where a window closes instead of a settlement
 * retiring — `retireWindow`/`releaseConversation`. A toggle that went Off still
 * has to release what the window owned, and a release that did not complete is
 * neither retried into silence nor reported as done.
 */
test("#803 a window closing over a checkpoint it cannot release says so instead of calling it clean", async () => {
  const releases: boolean[] = [];
  const harness = await createHarness({
    observeOwnedCheckpointRelease: (released) => { releases.push(released); },
  });
  try {
    await harness.coordinator.onReviewRequest(ups("session-window-release"), newAbortSignal().signal);
    const record = (await harness.records())[0]!;
    assert.ok(record, "the armed window really owns a baseline");
    // Damage it, so the release this window's close performs really fails.
    fs.writeFileSync(record, "damaged\n", "utf8");

    harness.config = { ...harness.config, enabled: false };
    const off = await harness.coordinator.onReviewRequest(ups("session-window-release"), newAbortSignal().signal);
    assert.equal(off.action, "allow", "off is still off: a failed cleanup never blocks a turn");
    assert.match(off.userMessage ?? "", /review gate: automatic review could not release a review checkpoint \(raw_checkpoint_failed/,
      "the window's own release failure is disclosed with its operation and reason");
    assert.ok(Buffer.byteLength(off.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
    assert.ok(releases.includes(false), "the real release ran and really failed");
    assert.ok(await exists(record), "the record this lane still owns is retained");

    // Said once: the next request has no failed cleanup of its own to add.
    const following = await harness.coordinator.onReviewRequest(ups("session-window-release", "next"), newAbortSignal().signal);
    assert.deepEqual(following, { action: "allow" }, "a quiet allow after the delivery stays quiet");

    // #803 (review pass 2): a REFUSED record stays owned, but an unrelated later
    // window close must not walk it again — otherwise every fresh window in this
    // conversation waits on the old refusal, and a pile of them can eat the
    // request's deadline. Open and settle a fresh window in the SAME conversation.
    const refusals = releases.filter((released) => !released).length;
    harness.config = { ...harness.config, enabled: true };
    await harness.coordinator.onReviewRequest(ups("session-window-release"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 2, "a fresh window owns a new baseline");
    const freshStop = await harness.coordinator.onReviewRequest(stop("session-window-release"), newAbortSignal().signal);
    assert.deepEqual(freshStop, { action: "allow" }, "an unrelated close does not repeat the old warning");
    assert.equal(releases.filter((released) => !released).length, refusals,
      "the fresh window never retries the previous window's refused release");
    assert.deepEqual(await harness.records(), [record], "only the fresh baseline was released");
  } finally {
    await harness.dispose();
  }
});

/**
 * #803: a request that cannot carry the warning must not consume it. Here the
 * row hangs up between the settlement's failed retirement and the last
 * cancellation check inside the transmission, so the answer this request gives is
 * the documented quiet allow of a hang-up — and the owed line stays on the
 * pending channel for the next answer that can deliver it.
 */
test("#803 a cleanup failure a hung-up settlement could not say is still said by a later answer", async () => {
  let baselineRecord = "";
  let beforeSecond: string[] = [];
  let damaged: string[] = [];
  let settlements = 0;
  const releases: boolean[] = [];
  const relay = newAbortSignal();
  const harness = await createHarness({
    observeOwnedCheckpointRelease: (released) => {
      releases.push(released);
      // The row hangs up right after the release failed and before the
      // settlement's own cancellation check, which is the moment the answer
      // becomes undeliverable.
      if (!released) relay.abort(new Error("the row hung up"));
    },
    reviewOutputForTests: (output) => {
      settlements += 1;
      if (settlements !== 2) return output;
      damaged = beforeSecond.filter((record) => record !== baselineRecord);
      for (const record of damaged) fs.writeFileSync(record, "damaged\n", "utf8");
      return output;
    },
  });
  try {
    await harness.coordinator.onReviewRequest(ups("session-hangup-cleanup"), newAbortSignal().signal);
    baselineRecord = (await harness.records())[0]!;
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-hangup-cleanup", { toolName: "Write" });
    assert.equal((await harness.coordinator.onReviewRequest(stop("session-hangup-cleanup"), newAbortSignal().signal)).action, "block");

    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "later.ts"), "later\n", "utf8");
    harness.coordinator.noteToolActivity("session-hangup-cleanup", { toolName: "Write" });
    beforeSecond = await harness.records();
    const hung = await harness.coordinator.onReviewRequest(stop("session-hangup-cleanup", "I made the correction."), relay.signal);
    assert.deepEqual(hung, { action: "allow" }, "a hang-up answers nothing, and consumes no warning it cannot show");
    assert.ok(releases.includes(false), "the retirement really ran and really failed");
    for (const record of damaged) assert.ok(await exists(record), "the still-owned record is retained");

    // The next answer that can carry a notice says it — even a quiet allow.
    const told = await harness.coordinator.onReviewRequest(ups("session-hangup-cleanup", "next"), newAbortSignal().signal);
    assert.equal(told.action, "allow");
    assert.match(told.userMessage ?? "", /automatic review could not release a retired review checkpoint/,
      "the warning survives the request that could not deliver it");
    assert.ok(Buffer.byteLength(told.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
  } finally {
    await harness.dispose();
  }
});

/**
 * #803 (review): a bounded channel may not quietly forget a warning nobody was
 * told. When MORE distinct cleanups fail than the channel holds, the lines
 * already owed keep their slots and the rest are coalesced into ONE further
 * bounded line, which the next live answer exposes.
 *
 * Three genuinely distinct refusals are lined up on one answer: the window's
 * baseline loses its owner directory, the after-checkpoint an earlier settlement
 * was refused loses its record file, and the live after-checkpoint loses its
 * record file too — three different closed reasons, so three different lines.
 */
test("#803 more cleanup failures than the channel holds are coalesced, never silently dropped", async () => {
  let baselineRecord = "";
  let beforeSecond: string[] = [];
  let settlements = 0;
  const harness = await createHarness({
    reviewOutputForTests: (output) => {
      settlements += 1;
      // The SECOND settlement's retirement is refused: damage the after-checkpoint
      // the first settlement handed to the response exchange.
      if (settlements !== 2) return output;
      const [record] = beforeSecond.filter((path) => path !== baselineRecord);
      assert.ok(record, "the earlier settlement left exactly one owned after-checkpoint to retire");
      fs.writeFileSync(record, "damaged\n", "utf8");
      return output;
    },
  });
  try {
    await harness.coordinator.onReviewRequest(ups("session-overflow"), newAbortSignal().signal);
    baselineRecord = (await harness.records())[0]!;
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-overflow", { toolName: "Write" });
    assert.equal((await harness.coordinator.onReviewRequest(stop("session-overflow"), newAbortSignal().signal)).action, "block");

    await harness.setMode("needs_changes");
    // A new request in the same window, before any of its work: this route
    // reports no structured writes, so after a pass only a new user request
    // (never status or drift alone) makes the next turn reviewable (#316/#754).
    // The request joins the response exchange and captures nothing new.
    await harness.coordinator.onReviewRequest(ups("session-overflow", "also handle the later case"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "later.ts"), "later\n", "utf8");
    harness.coordinator.noteToolActivity("session-overflow", { toolName: "Write" });
    beforeSecond = await harness.records();
    const second = await harness.coordinator.onReviewRequest(stop("session-overflow", "I made the correction."), newAbortSignal().signal);
    assert.match(second.userMessage ?? "", /could not release a retired review checkpoint/,
      "the first refusal is disclosed with its own verdict, and is spent there");

    // Two MORE distinct refusals, both owed at the same moment: this settlement's
    // after-checkpoint loses its record file, and the window's baseline loses its
    // owner directory. A conversation closing releases all three at once.
    const live = await harness.records();
    const afterSecond = live.find((path) => path !== baselineRecord && !beforeSecond.includes(path));
    assert.ok(afterSecond, "the second settlement owns its own reviewed after-checkpoint");
    fs.rmSync(afterSecond!, { force: true });
    fs.rmSync(join(baselineRecord, ".."), { recursive: true, force: true });

    harness.config = { ...harness.config, enabled: false };
    const off = await harness.coordinator.onReviewRequest(ups("session-overflow"), newAbortSignal().signal);
    assert.equal(off.action, "allow", "a pile of failed cleanups never blocks or fails the turn");
    const lines = (off.userMessage ?? "").split("\n");
    assert.equal(lines.filter((line) => line.includes("automatic review could not release a review checkpoint")).length, 2,
      "the lines already owed keep their slots");
    const overflow = lines.filter((line) => line.includes("further review cleanup step(s)"));
    assert.equal(overflow.length, 1, "the failure that did not fit is coalesced into one further line");
    assert.match(overflow[0] ?? "", /1 further review cleanup step/, "and that line says how many were withheld");
    assert.ok(Buffer.byteLength(off.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES,
      "two distinct notices plus the coalesced one still fit the transport bound");

    const following = await harness.coordinator.onReviewRequest(ups("session-overflow", "next"), newAbortSignal().signal);
    assert.deepEqual(following, { action: "allow" }, "what travelled is spent: the next answer stays quiet");
  } finally {
    await harness.dispose();
  }
});

/**
 * #736 R-fix (review pass 2): the publish step is the last uninterruptible step
 * of a prompt arm, and a cancellation that lands while it is held must not leave
 * a baseline attached. The provider already proceeded without that baseline, so
 * reviewing from it would certify writes it never saw — and the capture itself
 * has to go back to the store, because nothing owns it any more.
 */
test("a capture whose publish was cancelled is released, not made the next baseline", async () => {
  let held = 0;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const releases: boolean[] = [];
  const harness = await createHarness({
    observeBaselinePublish: async () => {
      held += 1;
      if (held > 1) return;
      await gate;
    },
    observeUnpublishedCheckpointRelease: (released) => { releases.push(released); },
  });
  const guard = hangGuard("held publish against the conversation queue", 30_000);
  try {
    const prompt = newAbortSignal();
    const inflight = harness.coordinator.onReviewRequest(ups("session-publish-cancel"), prompt.signal);
    await waitFor(async () => held === 1, 5_000);
    prompt.abort(new Error("the row hung up"));
    releaseGate();
    const first = await guard.watch(inflight);
    assert.deepEqual(first, { action: "allow" }, "a cancelled prompt's answer is dropped as it always was");
    await waitFor(async () => releases.length === 1, 10_000);
    assert.deepEqual(releases, [true], "the unpublished capture was released rather than published");
    await waitFor(async () => (await harness.records()).length === 0, 10_000);

    // The next Stop has no baseline to review, and the capture the cancelled
    // prompt had already made is not used as one.
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-publish-cancel", { toolName: "Write" });
    const stopped = await guard.watch(harness.coordinator.onReviewRequest(stop("session-publish-cancel"), newAbortSignal().signal));
    assertOwedDisconnect(stopped, "prompt");
    assert.equal(await harness.calls(), 0, "the cancelled capture never became a baseline");
  } finally {
    releaseGate();
    guard.done();
    await harness.dispose();
  }
});

test("a cancelled checkpoint comparison releases the queue, and its late after-checkpoint is released not published", async () => {
  // The comparison is the SECOND uninterruptible read of a raw settlement: it
  // loads this same baseline again. Stalling there — after the after-checkpoint
  // was captured — is the case a baseline-read race alone did not cover.
  let holdNext = false;
  let held = 0;
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const harness = await createHarness({
    deadlineMs: 1_500,
    observeCheckpointComparison: async () => {
      if (!holdNext) return;
      holdNext = false;
      held += 1;
      await firstHeld;
    },
  });
  const guard = hangGuard("held checkpoint comparison against the conversation queue", 30_000);
  try {
    await guard.watch(harness.coordinator.onReviewRequest(ups("session-compare"), newAbortSignal().signal));
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-compare", { toolName: "Write" });
    const armed = new Set(await harness.records());
    assert.ok(armed.size > 0, "the armed baseline is a real checkpoint record");

    holdNext = true;
    const first = await guard.watch(harness.coordinator.onReviewRequest(stop("session-compare"), newAbortSignal().signal));
    assert.equal(first.action, "allow");
    assert.match(first.userMessage ?? "", /time limit/);
    await waitFor(async () => held === 1, 5_000);
    assert.equal(await harness.calls(), 0, "the stalled comparison never reached the reviewer");
    const stalled = (await harness.records()).filter((name) => !armed.has(name));
    assert.equal(stalled.length, 1, "the stalled settlement had already acquired its after-checkpoint");

    // THE POINT: the queue advanced with the comparison STILL held.
    const second = await guard.watch(harness.coordinator.onReviewRequest(stop("session-compare"), newAbortSignal().signal));
    assert.equal(second.action, "block", "a later Stop reviewed the same unreviewed change");
    assert.match(second.userMessage ?? "", /passed/);
    assert.equal(await harness.calls(), 1, "only the later Stop reached the reviewer");

    // Releasing the stalled comparison launches nothing, and the after-checkpoint
    // it captured is released by the detached cleanup — never published as a
    // reviewed baseline, because the run that owned it was cancelled.
    releaseFirst();
    await waitFor(async () => !(await harness.records()).includes(stalled[0]!), 10_000);
    assert.equal(await harness.calls(), 1, "the released late settlement launched no reviewer");

    await guard.watch(harness.coordinator.dispose());
    assert.deepEqual(await harness.records(), [], "dispose leaves no checkpoint behind");
  } finally {
    releaseFirst();
    guard.done();
    await harness.dispose();
  }
});

// POSIX-only by construction: this fixture stalls a settlement by having the
// fake reviewer ignore SIGTERM, and Windows teardown terminates the whole tree
// with `taskkill /T /F`, which no in-process handler can survive. The portable
// held-verification test above is what proves queue progress on every platform.
test("a settlement that cannot be interrupted cannot hold the provider past its deadline, and its late work commits nothing", { skip: process.platform === "win32" }, async () => {
  // The reviewer ignores the abort's SIGTERM, so the settlement stays open for
  // the adapter's full SIGKILL escalation: a stage the coordinator cannot wait
  // out, which is exactly the case the reply must not be chained behind.
  const harness = await createHarness({
    reviewerDelayMs: 20_000,
    reviewerIgnoresAbort: true,
    deadlineMs: 800,
  });
  const guard = hangGuard("deadline reply against a stalled settlement");
  try {
    await harness.coordinator.onReviewRequest(ups("session-stall"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-stall", { toolName: "Write" });

    const started = Date.now();
    const timedOut = await guard.watch(harness.coordinator.onReviewRequest(stop("session-stall"), newAbortSignal().signal));
    const waited = Date.now() - started;
    assert.ok(waited < 4_000, `the reply came on the deadline, not after the stalled reviewer (${waited}ms)`);
    assert.equal(timedOut.action, "allow");
    assert.match(timedOut.userMessage ?? "", /time limit/);

    // The late work is still running, and it has committed nothing: the window
    // still owns its baseline, and no second reviewer was launched.
    assert.ok((await harness.records()).length >= 1, "the stalled settlement kept the unreviewed baseline");
    assert.equal(await harness.calls(), 1, "the stalled attempt launched exactly one reviewer");

    // The queue is not starved: the NEXT request is answered on its own deadline
    // while the stalled head is still open, rather than waiting behind it.
    const nextStarted = Date.now();
    const queued = await guard.watch(harness.coordinator.onReviewRequest(stop("session-stall"), newAbortSignal().signal));
    assert.ok(Date.now() - nextStarted < 4_000, "the queued request was answered on its own deadline");
    assert.equal(queued.action, "allow");
    assert.match(queued.userMessage ?? "", /time limit/);
    assert.equal(await harness.calls(), 1, "neither the late work nor the queued request launched another reviewer");

    // And the turn's change is still pending: nothing a cancelled settlement can
    // reach was spent, so a later turn still owns the same unreviewed delta.
    assert.ok((await harness.records()).length >= 1, "the unreviewed baseline outlived the stalled settlement");
    const { unreviewedConversations } = await guard.watch(harness.coordinator.dispose());
    assert.equal(unreviewedConversations, 1, "the conversation is reported as left unreviewed, not as reviewed");
    assert.deepEqual(await harness.records(), [], "dispose still released what the stalled settlement owned");
  } finally {
    guard.done();
    await harness.dispose();
  }
});

test("a write reported while the reviewer runs is not covered by that review and is disclosed, never certified, at the next Stop", async () => {
  const harness = await createHarness({ reviewerDelayMs: 800 });
  try {
    await harness.coordinator.onReviewRequest(ups("session-midreview"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-midreview", { toolName: "Write" });

    const running = harness.coordinator.onReviewRequest(stop("session-midreview"), newAbortSignal().signal);
    // The reviewer records its call only after the reviewed checkpoint was
    // captured, so a write from here on is outside what it is examining.
    await waitFor(async () => (await harness.calls()) === 1);
    await writeFile(join(harness.workspace, "index.ts"), "second write\n", "utf8");
    harness.coordinator.noteToolActivity("session-midreview", { toolName: "Write" });
    const first = await running;
    assert.equal(first.action, "block", "the first review still passes what it examined");

    // No further tool event. The only late item past the reviewed receipt cut
    // is a status-only activity report: this route captured no write evidence
    // for it, so the passing review's follow-up is not rearmed (#316 under
    // #754). The second write was never reviewed, and it is not passed off as
    // reviewed either: the post-pass change is disclosed and the window, with
    // its baseline, stays open over it instead of closing as accepted.
    const next = await harness.coordinator.onReviewRequest(stop("session-midreview", "Done."), newAbortSignal().signal);
    assert.equal(next.action, "allow", "status-only activity never stands in for write evidence");
    assert.equal(next.reason, undefined, "nothing claims a review of evidence that was not captured");
    assert.match(next.userMessage ?? "", /Unattributed changes were detected after review 1 passed/,
      "the write made during the first review is disclosed as unreviewed");
    assert.equal(await harness.calls(), 1, "no reviewer was launched on status alone");
    assert.ok((await harness.records()).length >= 1, "the window survives with the unreviewed change");
  } finally {
    await harness.dispose();
  }
});

test("a cancelled review never arms the response exchange it did not deliver", async () => {
  const harness = await createHarness({ reviewerDelayMs: 500 });
  try {
    await harness.coordinator.onReviewRequest(ups("session-unarmed"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-unarmed", { toolName: "Write" });

    const first = newAbortSignal();
    const running = harness.coordinator.onReviewRequest(stop("session-unarmed"), first.signal);
    // Cancel once the reviewer is provably running, not after a delay that only
    // assumes the child had started.
    await waitFor(async () => (await harness.calls()) === 1, 20_000);
    first.abort(new Error("the row hung up"));
    assert.deepEqual(await running, { action: "allow" });

    // A recorded transmission would have armed a response exchange and counted
    // a correction cycle for feedback the model never saw; the next turn is
    // therefore a plain re-review of the same change, not an answer.
    harness.coordinator.noteToolActivity("session-unarmed", { toolName: "Write" });
    const retry = await harness.coordinator.onReviewRequest(stop("session-unarmed"), newAbortSignal().signal);
    assert.equal(retry.action, "block");
    assert.match(retry.userMessage ?? "", /changes requested \(/, "a fresh correction cycle, not a cap deferral");
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("a completed pass closes its window so a later prompt cannot re-review the same delta", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-closed"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-closed", { toolName: "Write" }); // U21: a change alone is no longer a review
    assert.equal((await harness.coordinator.onReviewRequest(stop("session-closed"), newAbortSignal().signal)).action, "block");
    assert.equal(await harness.calls(), 1);

    // The model answers the pass without touching the workspace: accepted.
    assert.deepEqual(await harness.coordinator.onReviewRequest(stop("session-closed", "Confirmed, nothing else."), newAbortSignal().signal), { action: "allow" });
    assert.deepEqual(await harness.records(), [], "an accepted review keeps no baseline pinning the workspace");

    // A genuinely new request with no edits must NOT inherit the accepted
    // window's baseline, request history, frozen configuration, or count.
    await harness.coordinator.onReviewRequest(ups("session-closed"), newAbortSignal().signal);
    const settled = await harness.coordinator.onReviewRequest(stop("session-closed"), newAbortSignal().signal);
    assert.deepEqual(settled, { action: "allow" }, "nothing new changed, so nothing is reviewed");
    assert.equal(await harness.calls(), 1, "the already-passed delta is never reviewed twice");
  } finally {
    await harness.dispose();
  }
});

test("an unresolved correction with no qualifying call tells the user and stays out of the model's way", async () => {
  // U4: the correction turn changed the workspace but recorded no qualifying
  // tool call, so runReview answers `no_new_tool_activity` while the earlier
  // requested changes are still unresolved. Pi warns the user in that case;
  // the native row says the same thing without its `/review-now` sentence, and
  // says it to the USER: `userMessage` on an allow reaches no model at all.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-unresolved-notice"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-unresolved-notice", { toolName: "Write" });
    const corrected = await harness.coordinator.onReviewRequest(stop("session-unresolved-notice"), newAbortSignal().signal);
    assert.equal(corrected.action, "block", "the reviewer's feedback is transmitted to the model");
    assert.equal(await harness.calls(), 1);

    // No `noteToolActivity` call: a workspace change alone is not qualifying
    // activity, so this turn earns no reviewer.
    await writeFile(join(harness.workspace, "two.ts"), "two\n", "utf8");
    const skipped = await harness.coordinator.onReviewRequest(stop("session-unresolved-notice", "I made the change."), newAbortSignal().signal);
    assert.equal(NATIVE_UNRESOLVED_FEEDBACK_NOTICE,
      "review gate: automatic review skipped because no new qualifying tool call was recorded since the last review;"
      + " the earlier requested changes remain unresolved.",
      "Pi's sentence, minus the `/review-now` clause a native row cannot honor");
    assert.deepEqual(skipped, { action: "allow", userMessage: NATIVE_UNRESOLVED_FEEDBACK_NOTICE },
      "the notice is shown exactly, as the user's only channel");
    assert.equal(skipped.reason, undefined, "a user notice is never a model-facing block reason");
    assert.equal(await harness.calls(), 1, "the skipped turn launched no reviewer");
    assert.ok((await harness.records()).length >= 1, "the unresolved window stays open with its baseline");
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 1 }, "the window survived the skipped turn");
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("the same skipped turn with no unresolved review stays a quiet allow", async () => {
  // U4's negative half: the notice exists to say that earlier requested changes
  // are still outstanding. With no review history at all there is nothing
  // outstanding, so the turn stays as quiet as it was before the notice.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-resolved-quiet"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    const skipped = await harness.coordinator.onReviewRequest(stop("session-resolved-quiet"), newAbortSignal().signal);
    assert.deepEqual(skipped, { action: "allow" }, "no unresolved review means no notice of any kind");
    assert.equal(await harness.calls(), 0, "a non-qualifying turn still runs no reviewer");
    assert.ok((await harness.records()).length >= 1, "the unreviewed change stays available to a qualifying turn");
  } finally {
    await harness.dispose();
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("changes nobody can attribute to the model are warned about after its pass", async () => {
  // U5: the turn answering a pass wrote to the workspace but recorded no
  // qualifying activity, so runReview answers `no_new_reviewable_activity`. The
  // actual pass stands; what gets disclosed is the post-pass delta the response
  // exchange observed, in Pi's exact words, naming the review that passed.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-unattributed"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-unattributed", { toolName: "Write" });
    const passed = await harness.coordinator.onReviewRequest(stop("session-unattributed"), newAbortSignal().signal);
    assert.equal(passed.action, "block", "the pass is transmitted for observation");
    assert.equal(await harness.calls(), 1);

    // Written straight from here, so no tool activity is reported for it: this
    // is exactly the drift no review can attribute to the running model.
    await writeFile(join(harness.workspace, "drift.ts"), "drift\n", "utf8");
    const response = await harness.coordinator.onReviewRequest(stop("session-unattributed", "Confirmed, nothing else to change."), newAbortSignal().signal);
    assert.equal(response.action, "allow", "the accepted pass is never reopened");
    assert.equal(response.userMessage,
      "WARNING: review gate: Unattributed changes were detected after review 1 passed."
      + " They could not be attributed to the running model and were not subject to further review.",
    "Pi's warning, verbatim, naming the review that passed");
    assert.equal(response.reason, undefined, "a user warning is never a model-facing block reason");
    assert.equal(await harness.calls(), 1, "the response turn launched no second reviewer");
    // As in Pi: a response exchange that carries a delta keeps the window, its
    // baseline, and that delta available, rather than closing over unreviewed
    // work. Only a genuinely unchanged confirmation closes it (test below).
    assert.ok((await harness.records()).length >= 1, "the window stays open with its unattributed change");
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 1 }, "the window survived the response turn");
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("an unchanged confirmation after a pass warns about nothing and closes the window", async () => {
  // U5's negative half: an unchanged response exchange is not a new safety
  // problem, so it stays quiet and completes the review as before.
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-attributed-quiet"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-attributed-quiet", { toolName: "Write" });
    assert.equal((await harness.coordinator.onReviewRequest(stop("session-attributed-quiet"), newAbortSignal().signal)).action, "block");
    assert.equal(await harness.calls(), 1);

    const response = await harness.coordinator.onReviewRequest(stop("session-attributed-quiet", "Confirmed, nothing else to change."), newAbortSignal().signal);
    assert.deepEqual(response, { action: "allow" }, "an unchanged confirmation carries no warning");
    assert.equal(await harness.calls(), 1);
    await waitFor(async () => (await harness.records()).length === 0, 5_000);
    assert.deepEqual(await harness.records(), [], "the accepted review closes its window and releases its checkpoints");
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 0 });
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a deferred window survives a completed turn so its unresolved feedback is not forgotten", async () => {
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, maxCorrectionCycles: 1 };
    await harness.coordinator.onReviewRequest(ups("session-deferred"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-deferred", { toolName: "Write" }); // U21: a change alone is no longer a review
    await harness.coordinator.onReviewRequest(stop("session-deferred"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "two.ts"), "two\n", "utf8");
    harness.coordinator.noteToolActivity("session-deferred", { toolName: "Write" });
    const capped = await harness.coordinator.onReviewRequest(stop("session-deferred"), newAbortSignal().signal);
    assert.match(capped.userMessage ?? "", /correction cap reached/);

    // The unresolved review stays open: its baseline and its reviewer feedback
    // are what a later turn is still answering.
    await harness.setMode("pass");
    await writeFile(join(harness.workspace, "three.ts"), "three\n", "utf8");
    harness.coordinator.noteToolActivity("session-deferred", { toolName: "Write" });
    const next = await harness.coordinator.onReviewRequest(stop("session-deferred"), newAbortSignal().signal);
    assert.equal(next.action, "block", "a deferred window is reviewed again, not silently accepted");
    assert.ok((await harness.records()).length >= 1, "the deferred window keeps its baseline");
  } finally {
    await harness.dispose();
  }
});

test("reviewer text that cannot travel inline is made deliverable before the correction is recorded", async () => {
  for (const mode of ["needs_changes_oversized", "needs_changes_controls"] as const) {
    const harness = await createHarness();
    try {
      await harness.coordinator.onReviewRequest(ups(`session-${mode}`), newAbortSignal().signal);
      await harness.setMode(mode);
      await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
      harness.coordinator.noteToolActivity(`session-${mode}`, { toolName: "Write" }); // U21: a change alone is no longer a review
      const verdict = await harness.coordinator.onReviewRequest(stop(`session-${mode}`), newAbortSignal().signal);
      assert.equal(verdict.action, "block");
      const reason = verdict.reason ?? "";
      // The broker refuses an unsendable verdict and answers the closed
      // `failed` code, which would unreview a turn this host did review.
      const accepted = parseNativeReviewVerdict({ action: verdict.action, reason: verdict.reason, userMessage: verdict.userMessage });
      assert.ok(accepted, `${mode}: the broker's own validation must accept the verdict`);
      assert.ok(Buffer.byteLength(reason, "utf8") <= MAX_NATIVE_REVIEW_REASON_BYTES, `${mode}: reason stays inside the inline limit`);
      assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(reason), false, `${mode}: no control character survives`);
      if (mode === "needs_changes_oversized") {
        // Never silently truncated: the reader is pointed at the complete text.
        assert.match(reason, /larger than this provider's inline limit/);
        const pointer = reason.match(/transmission at (\S+?implementing-model-transmission\.md)/);
        assert.ok(pointer, `the bounded form names where the full text lives: ${reason.slice(0, 200)}`);
        // The pass's own transmission, never the shared multi-pass directory.
        assert.match(pointer[1]!, new RegExp(`reviews[/\\\\][0-9]{4}[/\\\\]implementing-model-transmission\.md$`),
          `the pointer names one pass's transmission file: ${pointer[1]}`);
        assert.ok(await exists(pointer[1]!), "the pointer names a transmission file that exists");
      } else {
        assert.match(reason, /fix required|index\.ts|control/i, "the bounded form still says what changed");
      }
    } finally {
      await harness.dispose();
    }
  }
});

test("an oversized deferred verdict still forbids an unauthorized correction", async () => {
  const harness = await createHarness();
  try {
    harness.config = { ...harness.config, maxCorrectionCycles: 1 };
    await harness.coordinator.onReviewRequest(ups("session-oversized-cap"), newAbortSignal().signal);
    await harness.setMode("needs_changes_oversized");
    await writeFile(join(harness.workspace, "one.ts"), "one\n", "utf8");
    harness.coordinator.noteToolActivity("session-oversized-cap", { toolName: "Write" }); // U21: a change alone is no longer a review
    await harness.coordinator.onReviewRequest(stop("session-oversized-cap"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "two.ts"), "two\n", "utf8");
    harness.coordinator.noteToolActivity("session-oversized-cap", { toolName: "Write" });
    const capped = await harness.coordinator.onReviewRequest(stop("session-oversized-cap"), newAbortSignal().signal);
    assert.equal(capped.action, "block");
    assert.match(capped.userMessage ?? "", /correction cap reached/);
    const reason = capped.reason ?? "";
    assert.ok(Buffer.byteLength(reason, "utf8") <= MAX_NATIVE_REVIEW_REASON_BYTES);
    // A model that never opens the evidence must still be told not to correct.
    assert.match(reason, /Do not make a correction solely from this message unless the user authorizes continuation/);
    const pointer = reason.match(/transmission at (\S+?implementing-model-transmission\.md)/);
    assert.ok(pointer, `the bounded form names where the full text lives: ${reason.slice(-200)}`);
    assert.match(pointer[1]!, new RegExp(`reviews[/\\\\][0-9]{4}[/\\\\]implementing-model-transmission\.md$`),
      "the pointer names this pass's transmission, not the multi-pass window directory");
    assert.ok(await exists(pointer[1]!), "and that file exists");
    // The directory it lives in holds exactly this pass, so nothing in it can
    // contradict the deferred instruction with an earlier correction request.
    const siblings = await walkFiles(join(pointer[1]!, ".."));
    assert.ok(siblings.every((path) => !path.includes(join("reviews", "0001"))),
      "an earlier pass's transmission is never what a deferred verdict points at");
    assert.ok(siblings.some((path) => path.endsWith("implementing-model-transmission.md")));
  } finally {
    await harness.dispose();
  }
});

test("a conversation is retired even when the incoming id cannot be a checkpoint path", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-safe"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1);

    const unsafe = await harness.coordinator.onReviewRequest(ups("../escape"), newAbortSignal().signal);
    assert.equal(unsafe.action, "allow");
    assert.match(unsafe.userMessage ?? "", /automatic review is unavailable for this conversation/);
    // Refusing to open a scope for the new id is not a reason to leave the old
    // conversation's baseline pinning the workspace forever.
    await waitFor(async () => (await harness.records()).length === 0, 5_000);
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 0 });
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("an undeliverable request never consumes the one-time closure disclosure", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-held"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1);

    // The switch happens, but this request can never show anything.
    const dead = newAbortSignal();
    dead.abort();
    const lost = await harness.coordinator.onReviewRequest(ups("session-next"), dead.signal);
    assert.equal(lost.action, "allow");
    assert.equal(lost.userMessage, undefined, "an aborted request carries nothing and consumes nothing");

    const delivered = await harness.coordinator.onReviewRequest(ups("session-next"), newAbortSignal().signal);
    assert.match(delivered.userMessage ?? "", /previous conversation's automatic review window closed without reviewing its latest changes/);
    // Still one-time.
    const later = await harness.coordinator.onReviewRequest(stop("session-next"), newAbortSignal().signal);
    assert.doesNotMatch(later.userMessage ?? "", /previous conversation/);
  } finally {
    await harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// #1216: a hosted review that ends without a verdict says so truthfully, once,
// and only to its own conversation.
// ---------------------------------------------------------------------------

for (const backend of ["claude", "codex"] as const) {
  const live: NativeReviewCaptureScope = backend === "claude" ? true : { signal: new AbortController().signal, isLive: () => true };
  const sender = (harness: Harness, id: string) => (event: "prompt" | "stop", turn: string,
    signal = newAbortSignal().signal, scope: NativeReviewCaptureScope = live, conflicts?: () => boolean) =>
    harness.coordinator.onReviewRequest(observationCut(backend, event === "prompt" ? ups(id) : stop(id), turn), signal, scope, conflicts);
  /** Arm one turn and leave it one reviewable write. */
  const armed = async (harness: Harness, id: string): Promise<ReturnType<typeof sender>> => {
    const send = sender(harness, id);
    assert.deepEqual(await send("prompt", "turn-1"), { action: "allow" });
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    reportWrite(harness, id);
    return send;
  };

  test(`#1216 ${backend}: a hook disconnect is owed to the same conversation, shown once, and keeps the review pending`, async () => {
    const harness = await createHarness({ backend, liveReviewerDelay: true, reviewerDelayMs: 10_000 });
    const id = `disconnect-${backend}`;
    try {
      const send = await armed(harness, id);
      const hook = newAbortSignal();
      const running = send("stop", "turn-1", hook.signal);
      await waitFor(async () => await harness.calls() === 1, 20_000);
      hook.abort();
      assert.deepEqual(await running, { action: "allow" }, "the dead hook is not a channel");
      const dead = newAbortSignal();
      dead.abort();
      assert.deepEqual(await send("stop", "turn-1", dead.signal), { action: "allow" }, "and neither is a second dead one");

      const told = await send("prompt", "turn-2");
      assertOwedDisconnect(told, "review");
      assert.doesNotMatch(told.userMessage ?? "", /cancel|time limit|passed/i, "a hang-up proves no user cancellation, timeout, or pass");
      assert.deepEqual(await send("prompt", "turn-3"), { action: "allow" }, "said once");

      await harness.setDelay!(0);
      const retry = await send("stop", "turn-3");
      assert.equal(retry.action, "block", "the unreviewed write was still pending");
      assert.match(retry.userMessage ?? "", /^review gate: passed \(/);
      assert.doesNotMatch(retry.userMessage ?? "", /disconnected/);
      assert.equal(await harness.calls(), 2);
    } finally {
      await harness.dispose();
    }
  });

  test(`#1216 ${backend}: a reported timeout is not reported again as a disconnect`, async () => {
    const deadlineMs = 1_500;
    const harness = await createHarness({ backend, liveReviewerDelay: true, reviewerDelayMs: 10_000, deadlineMs });
    const id = `timeout-${backend}`;
    const guard = hangGuard("timeout then hang-up", 30_000);
    let deadline: ControlledDeadline | undefined;
    try {
      const send = await armed(harness, id);
      const hook = newAbortSignal();
      const request = takeOverRequestDeadline(deadlineMs, () => send("stop", "turn-1", hook.signal));
      deadline = request.deadline;
      await guard.watch(waitFor(async () => await harness.calls() === 1, 20_000));
      deadline.fire();
      const timedOut = await guard.watch(request.result);
      hook.abort();
      assert.match(timedOut.userMessage ?? "", /hit its time limit and was cancelled; this turn was not reviewed/);
      assert.doesNotMatch(timedOut.userMessage ?? "", /disconnected|interrupted/);
      assert.deepEqual(await guard.watch(send("prompt", "turn-2")), { action: "allow" }, "the outcome was already told");
    } finally {
      deadline?.release();
      guard.done();
      await harness.dispose();
    }
  });

  test(`#1216 ${backend}: another conversation never hears about this one's lost hook`, async () => {
    const harness = await createHarness({ backend });
    try {
      const send = await armed(harness, `foreign-${backend}`);
      const dead = newAbortSignal();
      dead.abort();
      await send("stop", "turn-1", dead.signal);
      const other = await sender(harness, `other-${backend}`)("prompt", "turn-9");
      assert.match(other.userMessage ?? "", /previous conversation's automatic review window closed/, "supersession keeps its own notice");
      assert.doesNotMatch(other.userMessage ?? "", /disconnected|Earlier review attempt/);
    } finally {
      await harness.dispose();
    }
  });

  test(`#1216 ${backend}: turning automatic review Off drops an owed notice`, async () => {
    const harness = await createHarness({ backend });
    const on = harness.config;
    try {
      const send = await armed(harness, `off-${backend}`);
      const dead = newAbortSignal();
      dead.abort();
      await send("stop", "turn-1", dead.signal);
      harness.config = { ...on, review: { ...on.review!, primaryClaudeCodeEnabled: false, primaryCodexEnabled: false } };
      assert.deepEqual(await send("prompt", "turn-2"), { action: "allow" });
      harness.config = on;
      assert.deepEqual(await send("prompt", "turn-3"), { action: "allow" });
    } finally {
      await harness.dispose();
    }
  });

  const secret = "ghp_" + "a1B2".repeat(9);
  const races: readonly [string, (input: ReviewRunInput) => unknown, RegExp, boolean?][] = [
    ["an unexpected failure", () => new Error(`bundle store exploded token=${secret}`), /automatic review failed \(bundle store exploded/],
    ["a typed evidence failure", () => new ReviewEvidenceCaptureFailure("evidence read exploded"),
      /could not be captured; this turn was not reviewed[^]*snapshot evidence capture failed \(rejected\): evidence read exploded/],
    ["a typed evidence failure with fallback Off", () => new ReviewEvidenceCaptureFailure("evidence read exploded"),
      /fallback is Off\. This turn was not reviewed[^]*evidence read exploded/, false],
    ["the cancellation itself", (input) => input.signal!.reason, /hook disconnected during automatic review/],
  ];
  for (const [label, failure, expected, snapshotFailureFallback] of races) {
    test(`#1216 ${backend}: ${label} racing a hang-up is reported without a pass or model-visible detail`, async (t) => {
      const harness = await createHarness({ backend });
      try {
        if (snapshotFailureFallback !== undefined) {
          harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback } } };
        }
        const send = await armed(harness, `race-${backend}`);
        const hook = newAbortSignal();
        const run = t.mock.method(reviewCore, "runReview", async (input: ReviewRunInput): Promise<ReviewRunOutput> => {
          hook.abort();
          throw failure(input);
        });
        assert.deepEqual(await send("stop", "turn-1", hook.signal), { action: "allow" });
        run.mock.restore();

        const retry = await send("stop", "turn-1");
        assert.equal(retry.action, "block", "the failed attempt recorded nothing and spent nothing");
        const [headline, ...owed] = (retry.userMessage ?? "").split("\n");
        assert.match(headline ?? "", /^review gate: passed \(/, "the retry's own verdict stays first");
        assert.match(owed.join("\n"), /^Earlier review attempt: /);
        assert.match(owed.join("\n"), expected);
        assert.equal((retry.userMessage ?? "").includes(secret), false, "credentials are redacted");
        const request = await readText(join(bundleDirOf(retry.reason!), "reviews", "0001", "request.md"));
        for (const text of [retry.reason!, request]) assert.doesNotMatch(text, /exploded|Earlier review attempt/, "user channel only");
        assert.doesNotMatch((await send("prompt", "turn-2")).userMessage ?? "", /Earlier review attempt/, "said once");
      } finally {
        await harness.dispose();
      }
    });
  }

  test(`#1216 ${backend}: a typed evidence failure on a live hook is reported there and retried`, async (t) => {
    const harness = await createHarness({ backend });
    try {
      const send = await armed(harness, `live-failure-${backend}`);
      const run = t.mock.method(reviewCore, "runReview", async () => { throw new ReviewEvidenceCaptureFailure("evidence read exploded"); });
      const failed = await send("stop", "turn-1");
      run.mock.restore();
      assert.equal(failed.action, "allow");
      assert.match(failed.userMessage ?? "", /^WARNING: the workspace snapshot could not be captured; this turn was not reviewed[^]*evidence read exploded/);
      const retry = await send("stop", "turn-1");
      assert.equal(retry.action, "block");
      assert.doesNotMatch(retry.userMessage ?? "", /exploded/, "already told");
    } finally {
      await harness.dispose();
    }
  });

  test(`#1216 ${backend}: an aborted run nobody here cancelled is an interruption, not a user cancellation`, async () => {
    let abortRun = true;
    const harness = await createHarness({ backend, reviewOutputForTests: (output) => abortRun
      ? { ...output, result: { ...output.result!, verdict: "error", error: "aborted" } } : output });
    try {
      const send = await armed(harness, `unexplained-${backend}`);
      const interrupted = await send("stop", "turn-1");
      assert.equal(interrupted.action, "allow");
      assert.match(interrupted.userMessage ?? "", /automatic review was interrupted; no verdict was recorded/);
      assert.doesNotMatch(interrupted.userMessage ?? "", /cancelled|disconnected|passed/);
      abortRun = false;
      assert.equal((await send("stop", "turn-1")).action, "block", "still pending");
    } finally {
      await harness.dispose();
    }
  });

  test(`#1216 ${backend}: a deadline after recording distinguishes the verdict from delivery`, async (t) => {
    const deadlineMs = 20_000;
    const harness = await createHarness({ backend, deadlineMs });
    let deadline: ControlledDeadline | undefined;
    try {
      await harness.setMode("needs_changes");
      const send = await armed(harness, `late-timeout-${backend}`);
      const real = reviewTransmissionPass.recordReviewTransmissionPass;
      t.mock.method(reviewTransmissionPass, "recordReviewTransmissionPass", (...args: Parameters<typeof real>) => {
        const recorded = real(...args);
        queueMicrotask(() => deadline!.fire());
        return recorded;
      });
      const request = takeOverRequestDeadline(deadlineMs, () => send("stop", "turn-1"));
      deadline = request.deadline;
      const reply = await request.result;
      assert.equal(reply.action, "allow");
      assert.match(reply.userMessage ?? "", /time limit.*verdict was recorded.*not delivered/);
      assert.doesNotMatch(reply.userMessage ?? "", /not reviewed|stay pending/);
    } finally {
      deadline?.release();
      await harness.dispose();
    }
  });

  test(`#1216 ${backend}: a hang-up after the verdict was recorded never claims none was`, async (t) => {
    const harness = await createHarness({ backend });
    try {
      await harness.setMode("needs_changes");
      const send = await armed(harness, `recorded-${backend}`);
      const hook = newAbortSignal();
      const real = reviewTransmissionPass.recordReviewTransmissionPass;
      const record = t.mock.method(reviewTransmissionPass, "recordReviewTransmissionPass", (...args: Parameters<typeof real>) => {
        const recorded = real(...args);
        hook.abort();
        return recorded;
      });
      assert.deepEqual(await send("stop", "turn-1", hook.signal), { action: "allow" });
      record.mock.restore();
      const told = await send("prompt", "turn-2");
      assertOwedDisconnect(told, "review");
      assert.doesNotMatch(told.userMessage ?? "", /no verdict was recorded|not reviewed/);
    } finally {
      await harness.dispose();
    }
  });
}

test("#1216 codex: a turn that ends while its hook is connected is told it was interrupted", async () => {
  const harness = await createHarness({ backend: "codex", liveReviewerDelay: true, reviewerDelayMs: 10_000 });
  const id = "revoked-live";
  const send = (event: NativeReviewRequest, turn: string, fence: AbortSignal, conflicts?: () => boolean) => harness.coordinator.onReviewRequest(
    observationCut("codex", event, turn), newAbortSignal().signal, { signal: fence, isLive: () => !fence.aborted }, conflicts);
  try {
    const first = newAbortSignal();
    await send(ups(id), "turn-1", first.signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    reportWrite(harness, id);
    const running = send(stop(id), "turn-1", first.signal);
    await waitFor(async () => await harness.calls() === 1, 20_000);
    first.abort();
    const interrupted = await running;
    assert.equal(interrupted.action, "allow");
    assert.match(interrupted.userMessage ?? "", /^review gate: automatic review was interrupted; no verdict was recorded$/);

    // The same loss, but a successor turn takes over before the work winds down:
    // the stale hook stays quiet and the conversation's next reply says it.
    const second = newAbortSignal();
    let successor = false;
    assert.deepEqual(await send(ups(id), "turn-2", second.signal), { action: "allow" }, "already told on its own hook");
    const stale = send(stop(id), "turn-2", second.signal, () => successor);
    await waitFor(async () => await harness.calls() === 2, 20_000);
    second.abort();
    successor = true;
    assert.deepEqual(await stale, { action: "allow" });
    const third = newAbortSignal();
    const told = await send(ups(id), "turn-3", third.signal);
    assert.match(told.userMessage ?? "", /^Earlier review attempt: review gate: automatic review was interrupted/);

    await harness.setDelay!(0);
    const reviewed = await send(stop(id), "turn-3", third.signal);
    assert.equal(reviewed.action, "block", "no interruption spent the pending write");
    assert.match(reviewed.userMessage ?? "", /passed/);
  } finally {
    await harness.dispose();
  }
});

test("#1216 codex: a verdict recorded before its turn ended keeps its own outcome", async (t) => {
  const harness = await createHarness({ backend: "codex" });
  const id = "revoked-recorded";
  const fence = newAbortSignal();
  const send = (event: NativeReviewRequest) => harness.coordinator.onReviewRequest(observationCut("codex", event, "turn-1"),
    newAbortSignal().signal, { signal: fence.signal, isLive: () => !fence.signal.aborted });
  try {
    await harness.setMode("needs_changes");
    await send(ups(id));
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    reportWrite(harness, id);
    const real = reviewTransmissionPass.recordReviewTransmissionPass;
    t.mock.method(reviewTransmissionPass, "recordReviewTransmissionPass", (...args: Parameters<typeof real>) => {
      const recorded = real(...args);
      fence.abort();
      return recorded;
    });
    const verdict = await send(stop(id));
    assert.equal(verdict.action, "allow", "an ended turn cannot be asked for a correction");
    assert.match(verdict.userMessage ?? "", /^review gate: changes requested \(/);
    assert.doesNotMatch(verdict.userMessage ?? "", /interrupted|no verdict/);
  } finally {
    await harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Reopened windows, cancellation commits, and an injected census that stalls
// ---------------------------------------------------------------------------

/** Fails the test instead of hanging the runner when a host call never settles. */
async function within<T>(label: string, limitMs: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${limitMs}ms`)), limitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test("a window reopened after the toggle came back On is still releasable", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-reopen-toggle"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1);

    // Off closes the window and releases what it owned.
    harness.config = { ...harness.config, enabled: false };
    await harness.coordinator.onReviewRequest(ups("session-reopen-toggle"), newAbortSignal().signal);
    await waitFor(async () => (await harness.records()).length === 0, 5_000);

    // Back On: a fresh window captures again. Its release must not inherit the
    // resolved promise of the release that already ran.
    harness.config = { ...harness.config, enabled: true };
    await harness.coordinator.onReviewRequest(ups("session-reopen-toggle"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1, "the reopened window captured its own baseline");

    await harness.dispose();
    // Asserted before fixture teardown, which would hide the leak.
    assert.deepEqual(await harness.records(), [], "the SECOND window's checkpoint is released too");
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a window reopened after a completed turn is still releasable", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-reopen-turn"), newAbortSignal().signal);
    // Nothing changed: the completed window closes and releases its baseline.
    assert.deepEqual(await harness.coordinator.onReviewRequest(stop("session-reopen-turn"), newAbortSignal().signal), { action: "allow" });
    assert.deepEqual(await harness.records(), []);

    await harness.coordinator.onReviewRequest(ups("session-reopen-turn"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1, "the new prompt armed a fresh baseline");

    await harness.dispose();
    assert.deepEqual(await harness.records(), [], "dispose sees the reopened window, not the retired one's promise");
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a superseded conversation releasing late still releases its own window", async () => {
  const harness = await createHarness({ reviewerDelayMs: 300 });
  try {
    await harness.coordinator.onReviewRequest(ups("session-late-release"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-late-release", { toolName: "Write" });
    // Retired while its review is still running; the release waits for that chain.
    const switched = await harness.coordinator.onReviewRequest(ups("session-late-next"), newAbortSignal().signal);
    assert.match(switched.userMessage ?? "", /previous conversation/);
    await waitFor(async () => (await harness.records()).length === 1, 5_000);
    await harness.dispose();
    assert.deepEqual(await harness.records(), [], "neither conversation leaves a record behind");
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a cancelled review spends no correction cycle", async () => {
  const harness = await createHarness({ reviewerDelayMs: 500 });
  try {
    // A cap of one makes an undelivered correction observable: it would turn the
    // retry into a deferral the model was never told about.
    harness.config = { ...harness.config, maxCorrectionCycles: 1 };
    await harness.coordinator.onReviewRequest(ups("session-cycle"), newAbortSignal().signal);
    await harness.setMode("needs_changes");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-cycle", { toolName: "Write" });

    const first = newAbortSignal();
    const running = harness.coordinator.onReviewRequest(stop("session-cycle"), first.signal);
    // Cancel once the reviewer is provably running, not after a delay that only
    // assumes the child had started.
    await waitFor(async () => (await harness.calls()) === 1, 20_000);
    first.abort(new Error("the row hung up while the transmission was being prepared"));
    assert.deepEqual(await running, { action: "allow" });

    // No new tool event: the same change is still pending, and it is still the
    // FIRST correction cycle rather than a cap deferral.
    const retry = await harness.coordinator.onReviewRequest(stop("session-cycle"), newAbortSignal().signal);
    assert.equal(retry.action, "block", "the cancelled attempt consumed no qualifying activity");
    assert.match(retry.userMessage ?? "", /changes requested \(/, "a fresh correction, not a deferral");
    assert.doesNotMatch(retry.userMessage ?? "", /correction cap reached/);
    assert.equal(await harness.calls(), 2);
  } finally {
    await harness.dispose();
  }
});

test("a census that never answers cannot hold the conversation open", async () => {
  const harness = await createHarness();
  try {
    let stalled = false;
    harness.background = () => {
      stalled = true;
      return new Promise<NativeReviewBackgroundState>(() => { /* the host never answers */ });
    };
    await harness.coordinator.onReviewRequest(ups("session-stall"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-stall", { toolName: "Write" });

    const first = newAbortSignal();
    const parked = harness.coordinator.onReviewRequest(stop("session-stall"), first.signal);
    await waitFor(() => stalled, 2_000);
    // A second request for this conversation queues behind the parked one.
    const queued = harness.coordinator.onReviewRequest(ups("session-stall", "follow-up"), newAbortSignal().signal);

    first.abort(new Error("the hook was cancelled"));
    assert.deepEqual(await within("the cancelled Stop", 5_000, parked), { action: "allow" });
    const followUp = await within("the queued UserPromptSubmit", 5_000, queued);
    assert.equal(followUp.action, "allow");
    assert.ok((await harness.records()).length >= 1, "the queued request still armed its own baseline");
  } finally {
    await harness.dispose();
  }
});

test("dispose settles and releases while an injected census is still pending", async () => {
  const harness = await createHarness();
  try {
    let stalled = false;
    harness.background = () => {
      stalled = true;
      return new Promise<NativeReviewBackgroundState>(() => { /* the host never answers */ });
    };
    await harness.coordinator.onReviewRequest(ups("session-dispose-stall"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-dispose-stall", { toolName: "Write" });
    const parked = harness.coordinator.onReviewRequest(stop("session-dispose-stall"), newAbortSignal().signal);
    await waitFor(() => stalled, 2_000);

    // Dispose aborts in-flight reviews; the stalled observation must not be able
    // to hold dispose — or the checkpoint it owns — open indefinitely.
    const disposed = await within("dispose", 5_000, harness.dispose());
    assert.deepEqual(disposed, { unreviewedConversations: 1 });
    assert.deepEqual(await within("the parked Stop", 5_000, parked), { action: "allow" });
    assert.deepEqual(await harness.records(), [], "no checkpoint outlives a dispose during a stalled census");
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("a census that rejects after cancellation is never an unhandled rejection", async () => {
  const harness = await createHarness();
  const seen: unknown[] = [];
  const observe = (reason: unknown): void => { seen.push(reason); };
  process.on("unhandledRejection", observe);
  try {
    harness.background = () => new Promise<NativeReviewBackgroundState>((_resolve, reject) => {
      setTimeout(() => reject(new Error("the census failed late")), 50);
    });
    await harness.coordinator.onReviewRequest(ups("session-late-reject"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-late-reject", { toolName: "Write" });

    const first = newAbortSignal();
    const running = harness.coordinator.onReviewRequest(stop("session-late-reject"), first.signal);
    first.abort(new Error("cancelled before the census failed"));
    assert.deepEqual(await within("the cancelled Stop", 5_000, running), { action: "allow" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(seen, [], "a late census rejection is handled by the coordinator");
  } finally {
    process.off("unhandledRejection", observe);
    await harness.dispose();
  }
});

test("a superseded conversation finishing late never spends the incoming disclosure", async () => {
  const harness = await createHarness();
  try {
    let releaseCensus!: (value: NativeReviewBackgroundState) => void;
    let parked = false;
    harness.background = () => new Promise<NativeReviewBackgroundState>((resolve) => {
      parked = true;
      releaseCensus = resolve;
    });
    await harness.coordinator.onReviewRequest(ups("session-late-finish"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-late-finish", { toolName: "Write" });
    // Parked mid-settlement, so it finishes AFTER the switch happens below.
    const parkedRequest = harness.coordinator.onReviewRequest(stop("session-late-finish"), newAbortSignal().signal);
    await waitFor(() => parked, 2_000);

    // The switch retires it and leaves the disclosure pending: this request is
    // already cancelled, so it can neither carry nor spend a notice.
    const dead = newAbortSignal();
    dead.abort();
    assert.deepEqual(await harness.coordinator.onReviewRequest(ups("session-incoming"), dead.signal), { action: "allow" });

    // The old settlement now completes — as a closed conversation.
    releaseCensus({ state: "idle" });
    // A session switch ENDS the old review: it is cancelled outright, so it
    // never captures the workspace under the old prompt and baseline, never
    // reaches a reviewer, and never returns a verdict nobody is waiting for.
    const late = await within("the parked Stop", 5_000, parkedRequest);
    assert.deepEqual(late, { action: "allow" }, "a superseded review is cancelled, not completed");
    assert.equal(await harness.calls(), 0, "the retired conversation never reaches a reviewer");
    assert.doesNotMatch(late.userMessage ?? "", /previous conversation/, "a retired conversation does not spend the notice");

    // The disclosure still belongs to the incoming conversation.
    const incoming = await harness.coordinator.onReviewRequest(ups("session-incoming"), newAbortSignal().signal);
    assert.match(incoming.userMessage ?? "", /previous conversation's automatic review window closed without reviewing its latest changes/);
  } finally {
    await harness.dispose();
  }
});

test("a tool-gated pass confirmation retires the completed window without a reviewer", async () => {
  const harness = await createHarness();
  try {
    await harness.coordinator.onReviewRequest(ups("session-gated-pass"), newAbortSignal().signal);
    // One qualifying event before the first Stop, and none afterwards: the
    // observation response never passes the activity gate, so it never reaches a
    // settlement — and an activity-gated lane must still finish the review.
    harness.coordinator.noteToolActivity("session-gated-pass", { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    const passed = await harness.coordinator.onReviewRequest(stop("session-gated-pass"), newAbortSignal().signal);
    assert.equal(passed.action, "block");
    assert.equal(await harness.calls(), 1);
    assert.equal((await harness.records()).length, 2, "the open window owns its baseline and its reviewed after-checkpoint");

    const confirmation = await harness.coordinator.onReviewRequest(stop("session-gated-pass", "Confirmed, nothing else."), newAbortSignal().signal);
    assert.deepEqual(confirmation, { action: "allow" });
    assert.equal(await harness.calls(), 1, "an unchanged confirmation launches no reviewer");
    // Asserted BEFORE the next UPS: a surviving window would hand the next prompt
    // the accepted baseline, the old request's history, and a spent correction
    // budget, so a later edit gets reviewed together with the passed delta.
    assert.deepEqual(await harness.records(), [], "the completed pass releases both checkpoints");

    await harness.coordinator.onReviewRequest(ups("session-gated-pass"), newAbortSignal().signal);
    assert.equal((await harness.records()).length, 1, "the next prompt arms a fresh baseline");
    assert.deepEqual(await harness.dispose(), { unreviewedConversations: 1 });
    assert.deepEqual(await harness.records(), []);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("an unresolved window survives a tool-gated turn that reaches no settlement", async () => {
  const harness = await createHarness();
  try {
    await harness.setMode("needs_changes");
    await harness.coordinator.onReviewRequest(ups("session-gated-open"), newAbortSignal().signal);
    harness.coordinator.noteToolActivity("session-gated-open", { toolName: "Write" });
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    const blocked = await harness.coordinator.onReviewRequest(stop("session-gated-open"), newAbortSignal().signal);
    assert.equal(blocked.action, "block");

    // No new qualifying activity: the correction window stays open, because its
    // reviewer feedback is still unresolved.
    const follow = await harness.coordinator.onReviewRequest(stop("session-gated-open", "I did not change anything."), newAbortSignal().signal);
    // U4: with that feedback unresolved, the skipped turn says so to the user.
    assert.deepEqual(follow, { action: "allow", userMessage: NATIVE_UNRESOLVED_FEEDBACK_NOTICE });
    assert.ok((await harness.records()).length >= 1, "an unresolved window keeps its baseline");
    assert.deepEqual((await harness.dispose()).unreviewedConversations, 1);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("nothing a cancellation can reach is committed before the verdict is deliverable", async () => {
  // The commit-after-delivery ordering is a source-level invariant: the window
  // it protects (after the reviewer answered, while the transmission is being
  // written) cannot be hit deterministically from a fake, and getting it wrong
  // silently spends a correction the model never received.
  const source = await readText(join(process.cwd(), "src", "session-host", "native-review-coordinator.ts"));
  const start = source.indexOf("const transmit = async (");
  const end = source.indexOf("const failed = reviewerFailureNotice(output);");
  assert.ok(start > 0 && end > start, "the settlement's transmission helper is present");
  const body = source.slice(start, end);

  const render = body.indexOf("renderReviewTransmissionMessage(");
  const finalCheck = body.indexOf("if (signal.aborted || scopeLost())", render);
  const record = body.indexOf("recordReviewTransmissionPass(", finalCheck);
  // The FIRST watermark commit in the settlement body is the transmission path:
  // nothing may advance the watermark before the record proves deliverability.
  const commit = body.indexOf("conversation.mark = settledActivity");
  assert.ok(render > 0 && render < finalCheck && finalCheck < record && record < commit,
    "render, then re-check cancellation and live ownership, then record, then commit the activity watermark");
  // U6: the transmission path holds the settlement's ONLY watermark commit. A
  // no-review outcome records no verdict into the window's review history, so it
  // leaves the watermark alone — that is what makes a review that recorded
  // nothing (no verdict, no change, a cancellation) retried by the next Stop with
  // no new tool call, exactly as Pi's gate measures from the last recorded review.
  assert.equal(body.indexOf("conversation.mark = settledActivity", commit + 1), -1,
    "no watermark commit anywhere but a recorded verdict");
  // Retiring the previous exchange's checkpoint yields to the event loop, so it
  // happens before the last check, never after the commit.
  assert.ok(body.indexOf("await retireUnreachableOwners(conversation);") < finalCheck,
    "the prior checkpoint retirement happens before the last cancellation check");

  // Correction bookkeeping is committed only after a deliverable transmission.
  const marker = body.indexOf("const correctionMarker = createCorrectionFeedbackMarker(");
  const correction = body.indexOf('await transmit("sent_for_correction"', marker);
  assert.ok(correction > 0, "the correction marker is built before the transmission");
  assert.ok(body.indexOf("window.correctionCycles += 1;", correction) > correction,
    "the correction cycle is counted only once the correction was delivered");
  assert.ok(body.indexOf("window.lastCorrectionFeedback = correctionMarker;", correction) > correction,
    "the feedback marker is stored only once the correction was delivered");
  assert.equal(body.includes("conversation.mark = activityCount("), false,
    "the watermark is sampled, never advanced, before delivery is proven");
});

// ---------------------------------------------------------------------------
// #803: the snapshot-failure fallback on a hosted native row
//
// Real prompt, real workspace edit, real `Stop`, real checkpoint store — both
// backends, both fallback settings, and both failure points: the prompt's
// baseline capture and the settlement's after-checkpoint capture.
//
// Every fixture here asserts that landed contract against the real shared
// settlement: a fallback turn with a recognized write and verified idle writers reviews
// the turn once, on a labelled Tools only basis, and a declined fallback runs no
// reviewer at all. There is no older-core mode and no environment switch.
// ---------------------------------------------------------------------------

/**
 * Damage the window's OWN saved baseline record after acquisition: the loader's
 * digest and identity verification fails at settlement, which is a true bad
 * basis rather than a capture refusal. The path is this harness's own temporary
 * agent directory and the content is synthetic.
 */
async function damageBaselineRecord(harness: Harness): Promise<string> {
  const records = await harness.records();
  assert.ok(records.length > 0, "the window owns a baseline record to damage");
  const record = records[0]!;
  await writeFile(record, "synthetic damaged checkpoint record\n", "utf8");
  return record;
}

for (const backend of ["claude", "codex"] as const) {
  test(`#803: ${backend} with fallback On at the prompt reviews the turn once on a Tools only basis`, async () => {
    const sessionId = `session-${backend}-fallback-prompt-landed`;
    const harness = await createHarness({ backend, git: false });
    const wire = (event: NativeReviewRequest, turnId = "turn-1"): NativeReviewRequest => observationCut(backend, event, turnId);
    let undo: (() => Promise<void>) | undefined;
    try {
      undo = await breakCapture(harness);
      const armed = await harness.coordinator.onReviewRequest(wire(ups(sessionId)), newAbortSignal().signal);
      assert.equal(armed.action, "allow", "the fallback never blocks the prompt");
      assert.match(armed.userMessage ?? "", /If this turn qualifies for review at Stop, it will use Tools only \(snapshot-failure fallback\)/,
        "conditional: only the `Stop` trigger can qualify this turn");
      assert.match(armed.userMessage ?? "", /baseline capture failed \(raw_checkpoint_failed\)/, "the bounded cause");
      assert.deepEqual(await harness.records(), [], "no checkpoint exists, so none is claimed");

      await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");

      // The filesystem recovers BEFORE the first review. The follow-up prompt of
      // the same window must still arm nothing: a healthy capture available now
      // must not let a late snapshot replace the basis this window armed with,
      // taken after the edit it would silently exclude.
      await undo();
      undo = undefined;
      assert.deepEqual(await harness.coordinator.onReviewRequest(wire(ups(sessionId, "and keep it bounded"), "turn-2"), newAbortSignal().signal),
        { action: "allow" }, "warned once, and the window stays on the basis it armed with");
      assert.deepEqual(await harness.records(), [], "no checkpoint over work this window already began reviewing");

      reportWrite(harness, sessionId, "turn-2");
      const settled = await harness.coordinator.onReviewRequest(wire(stop(sessionId, "I changed index.ts."), "turn-2"), newAbortSignal().signal);
      await assertInitialFallbackPass(harness, settled);
      assert.deepEqual(await harness.records(), [], "a fallback review captures no checkpoint to certify the turn");

      // A following `Stop` with no new qualifying call earns no review at all, so
      // the turn's one genuine review is all this conversation ever gets.
      const quiet = await harness.coordinator.onReviewRequest(wire(stop(sessionId, "Still the same change."), "turn-2"), newAbortSignal().signal);
      assert.equal(await harness.calls(), 1, "the following Stop did not run another reviewer");
      assert.doesNotMatch(quiet.userMessage ?? "", /passed/, "and never re-reports the pass");
      assert.deepEqual(await harness.records(), []);
    } finally {
      await undo?.();
      await harness.dispose();
    }
  });
}

for (const backend of ["claude", "codex"] as const) {
  test(`#803: ${backend} with fallback On at settlement reviews the turn once on a Tools only basis`, async () => {
    const sessionId = `session-${backend}-fallback-settlement-landed`;
    const harness = await createHarness({ backend, git: false });
    const wire = (event: NativeReviewRequest): NativeReviewRequest => observationCut(backend, event, "turn-1");
    let undo: (() => Promise<void>) | undefined;
    try {
      const armed = await harness.coordinator.onReviewRequest(wire(ups(sessionId)), newAbortSignal().signal);
      assert.deepEqual(armed, { action: "allow" }, "the prompt armed a real checkpoint baseline");
      assert.equal((await harness.records()).length, 1);
      const baselineRecord = (await harness.records())[0]!;

      // The snapshot breaks only AFTER the arm: this is the settlement's
      // after-checkpoint failing, not the prompt's capture.
      undo = await breakCapture(harness);
      await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
      reportWrite(harness, sessionId);
      const settled = await harness.coordinator.onReviewRequest(wire(stop(sessionId, "I changed index.ts.")), newAbortSignal().signal);
      await assertInitialFallbackPass(harness, settled);
      assert.ok(await exists(baselineRecord), "the window keeps the checkpoint basis it armed with");

      // A following `Stop` with no new qualifying call earns no review.
      const quiet = await harness.coordinator.onReviewRequest(wire(stop(sessionId, "Still the same change.")), newAbortSignal().signal);
      assert.equal(await harness.calls(), 1, "the following Stop did not run another reviewer");
      assert.doesNotMatch(quiet.userMessage ?? "", /passed/, "and never re-reports the pass");
    } finally {
      await undo?.();
      await harness.dispose();
    }
  });
}

// The fallback Off cells for the same two failure points: the setting declined
// the substitute, so every such turn warns and NOTHING reviews. These hold on
// either core, because nothing here ever asks for a context-only review.
for (const backend of ["claude", "codex"] as const) {
  for (const failurePoint of ["prompt", "settlement"] as const) {
    test(`#803: ${backend} with fallback Off at ${failurePoint} warns without a reviewer`, async () => {
      const id = `session-${backend}-fallback-off-${failurePoint}`;
      const harness = await createHarness({ backend, git: false });
      const wire = (event: NativeReviewRequest): NativeReviewRequest => ({ ...event, backend });
      let undo: (() => Promise<void>) | undefined;
      try {
        harness.config = {
          ...harness.config,
          review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } },
        };
        if (failurePoint === "prompt") undo = await breakCapture(harness);
        const armed = await harness.coordinator.onReviewRequest(wire(ups(id)), newAbortSignal().signal);
        assert.equal(armed.action, "allow", "never blocked: the turn continues unreviewed");
        if (failurePoint === "settlement") {
          assert.equal((await harness.records()).length, 1, "the prompt armed a real baseline");
          undo = await breakCapture(harness);
        }
        await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
        harness.coordinator.noteToolActivity(id, { toolName: "Write" });
        const settled = await harness.coordinator.onReviewRequest(wire(stop(id, "I changed index.ts.")), newAbortSignal().signal);
        assert.equal(settled.action, "allow", "and never blocked at settlement either");
        const warning = failurePoint === "prompt" ? armed.userMessage : settled.userMessage;
        assert.match(warning ?? "", /Review disabled for this turn/, "the setting's own warning is said");
        if (failurePoint === "settlement") {
          // The settlement's notice names the retry boundary it really has: this
          // window and its baseline stay open, so a later `Stop` retries.
          assert.match(settled.userMessage ?? "", /its changes stay pending for a later Stop/,
            "a failed settlement stays pending for a later `Stop`, not a prompt recapture");
        }
        assert.doesNotMatch(settled.userMessage ?? "", /passed/, "nothing is reported as reviewed");
        assert.doesNotMatch(settled.userMessage ?? "", /Tools only \(snapshot-failure fallback\)/,
          "a declined substitute is never used anyway");
        assert.equal(await harness.calls(), 0, "and no reviewer runs");
      } finally {
        await undo?.();
        await harness.dispose();
      }
    });
  }
}
/**
 * #803: the shared per-window capture-failure marker stays authoritative while the
 * interval it describes is still pending — even when the user changes their mind
 * about the fallback in between.
 *
 * The marker is the only thing that says "this window has no pre-work snapshot".
 * A handled evidence stop assessed nothing and leaves the turn pending, so it must
 * not consume it: if it did, the next `Stop` (with capture recovered, or after the
 * setting was switched back On) could take the shared tool-baseline recovery path,
 * compare against a basis captured AFTER the edit, find "no changes", and retire
 * the window over work nobody reviewed.
 */
test("#803: a pending fallback window keeps its capture-failure marker across an On → Off → On setting switch", async () => {
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    undo = await breakCapture(harness);
    const armed = await harness.coordinator.onReviewRequest(observationCut("claude", ups("session-marker-toggle"), "turn-1"), newAbortSignal().signal);
    assert.match(armed.userMessage ?? "", /Tools only \(snapshot-failure fallback\)/,
      "the arm armed the fallback the setting asked for");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    reportWrite(harness, "session-marker-toggle");

    // The setting is switched Off BEFORE the first qualifying `Stop`.
    harness.config = {
      ...harness.config,
      review: { ...harness.config.review!, evidence: { snapshotFailureFallback: false } },
    };
    for (const attempt of [1, 2]) {
      const stopped = await harness.coordinator.onReviewRequest(
        observationCut("claude", stop("session-marker-toggle", "I changed index.ts."), "turn-1"),
        newAbortSignal().signal,
      );
      assert.equal(stopped.action, "allow", `attempt ${attempt}: never blocked`);
      assert.match(stopped.userMessage ?? "", /Review disabled for this turn/, "the declined substitute is disclosed");
      assert.match(stopped.userMessage ?? "", /its changes stay pending for a later Stop/, "and the edit stays pending");
      assert.equal(await harness.calls(), 0, "no reviewer runs");
      assert.deepEqual(await harness.records(), [], "no checkpoint is claimed for a turn that began without one");
    }

    // Capture recovers while the setting is still Off. The pending interval is
    // still the one with no pre-work snapshot, so nothing retires the window and
    // no late basis is allowed to certify an edit it never saw.
    await undo();
    undo = undefined;
    const recovered = await harness.coordinator.onReviewRequest(
      observationCut("claude", stop("session-marker-toggle", "Still the same change."), "turn-1"),
      newAbortSignal().signal,
    );
    assert.equal(recovered.action, "allow", "a recovered capture does not close over the pending edit");
    assert.match(recovered.userMessage ?? "", /its changes stay pending for a later Stop/);
    assert.equal(await harness.calls(), 0, "and still no reviewer ran");
    assert.deepEqual(await harness.records(), [], "and no recovered checkpoint became this window's basis");

    // Back On, the SAME window's still-pending edit gets the disclosed
    // context-only review it was promised at its prompt.
    harness.config = {
      ...harness.config,
      review: { ...harness.config.review!, evidence: { snapshotFailureFallback: true } },
    };
    const reviewed = await harness.coordinator.onReviewRequest(
      observationCut("claude", stop("session-marker-toggle", "I changed index.ts."), "turn-1"),
      newAbortSignal().signal,
    );
    await assertInitialFallbackPass(harness, reviewed);
    assert.deepEqual(await harness.records(), [], "the review ran on the fallback basis, not a recovered snapshot");
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

/**
 * #803 (review): a reviewer returning is NOT the native commit boundary. The lane
 * can still hang up after the verdict — its last cancellation check lands after
 * rendering completed — and then records no verdict, advances no watermark, and
 * delivers nothing. If the window's queued capture-failure record had been
 * consumed at the reviewer's return rather than at that boundary, the retry would
 * no longer know its interval had no pre-work snapshot: with capture now working
 * it would take the tool-baseline recovery path, answer `no_initial_changes`, and
 * retire a review nobody was ever told about.
 */
test("#803: a fallback hung up after rendering keeps its marker, and the retry still reviews the interval", async (t) => {
  const harness = await createHarness({ git: false });
  try {
    // Arm with capture broken, restore capture, report one qualifying write.
    const undoCapture = await breakCapture(harness);
    await harness.coordinator.onReviewRequest(observationCut("claude", ups("session-transmit-hangup"), "turn-1"), newAbortSignal().signal);
    await undoCapture();
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    reportWrite(harness, "session-transmit-hangup");

    // Abort exactly once, from a one-shot wrapper, AFTER the real render
    // completed: the settlement now sits between the reviewer's verdict and the
    // lane's only commit boundary.
    const realRender = reviewTransmissionPass.renderReviewTransmissionMessage;
    const cancelling = newAbortSignal();
    let once = true;
    t.mock.method(reviewTransmissionPass, "renderReviewTransmissionMessage", async (...args: Parameters<typeof realRender>) => {
      const rendered = await realRender(...args);
      if (once) {
        once = false;
        cancelling.abort("deadline");
      }
      return rendered;
    });

    const first = await harness.coordinator.onReviewRequest(
      observationCut("claude", stop("session-transmit-hangup", "I changed index.ts."), "turn-1"),
      cancelling.signal,
    );
    assert.deepEqual(first, { action: "allow" }, "a hung-up transmission delivers nothing");
    assert.equal(await harness.calls(), 1, "and that reviewer ran once");

    // No new tool call: the retry reviews this interval because the cancelled run
    // never advanced the watermark, and it still reviews it on the FALLBACK
    // because the window still carries its capture-failure record.
    const second = await harness.coordinator.onReviewRequest(
      observationCut("claude", stop("session-transmit-hangup", "I changed index.ts."), "turn-1"),
      newAbortSignal().signal,
    );
    assert.equal(second.action, "block", "the undelivered review is retried, not retired");
    assert.match(second.userMessage ?? "", /Tools only \(snapshot-failure fallback\)/);
    assert.match(second.userMessage ?? "", /^review gate: passed/);
    const retry = join(bundleDirOf(second.reason!), "reviews", "0001");
    assert.match(await readText(join(retry, "request.md")), /Tools only \(snapshot-failure fallback\)/,
      "the retry's own transmission is a real fallback pass");
    assert.equal(await harness.calls(), 2, "the retry ran its own reviewer");
    assert.deepEqual(await harness.records(), [], "the retry recovered no checkpoint: it never took the tool-baseline path");
  } finally {
    await harness.dispose();
  }
});

/**
 * #803 (review): a fallback that starts because the window's OWN baseline failed
 * verification has no prompt-time capture-failure marker to preserve, so the
 * window's basis is the only thing that tells a retry the interval still has no
 * trustworthy pre-work snapshot. Publishing the replacement Tools-only basis before
 * delivery is therefore unsafe: a delivery cancelled after rendering leaves review
 * history and the activity watermark untouched, but the next `Stop` would see an
 * ordinary Tools-only baseline, capture a POST-EDIT checkpoint, and close the
 * unreviewed interval as `no_initial_changes`.
 */
test("#803: a cancelled fallback from a damaged baseline is retried without a post-edit capture", async (t) => {
  const harness = await createHarness({ git: false });
  const session = "session-damaged-fallback-hangup";
  try {
    await harness.coordinator.onReviewRequest(observationCut("claude", ups(session), "turn-1"), newAbortSignal().signal);
    const damaged = await damageBaselineRecord(harness);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    reportWrite(harness, session);

    const cancelling = newAbortSignal();
    const realRender = reviewTransmissionPass.renderReviewTransmissionMessage;
    t.mock.method(reviewTransmissionPass, "renderReviewTransmissionMessage", async (...args: Parameters<typeof realRender>) => {
      const rendered = await realRender(...args);
      if (!cancelling.signal.aborted) cancelling.abort("deadline");
      return rendered;
    });

    const first = await harness.coordinator.onReviewRequest(observationCut("claude", stop(session, "I changed index.ts."), "turn-1"), cancelling.signal);
    assert.deepEqual(first, { action: "allow" }, "a hung-up transmission delivers nothing");
    assert.equal(await harness.calls(), 1);

    // The retry re-discovers the unverifiable baseline — the damaged checkpoint is
    // still the window's basis — and reviews the same interval on the fallback.
    const retry = await harness.coordinator.onReviewRequest(observationCut("claude", stop(session, "I changed index.ts."), "turn-1"), newAbortSignal().signal);
    assert.equal(retry.action, "block", "the undelivered review is retried, not retired");
    assert.match(retry.userMessage ?? "", /^review gate: passed/);
    assert.match(retry.userMessage ?? "", /Tools only \(snapshot-failure fallback\)/);
    assert.equal(await harness.calls(), 2, "the retry ran its own reviewer");
    assert.deepEqual(await harness.records(), [damaged], "no post-edit checkpoint replaced the missing evidence");
  } finally {
    await harness.dispose();
  }
});

/**
 * #758 (review): the same delivery boundary governs a POSITIVELY LOST live-armed
 * Git before-state, which this lane takes through the existing #803 Tools-only
 * fallback. The shared core stages that Tools-only basis and returns it as this
 * run's response basis; only this lane's commit boundary may publish it. Had the
 * settlement published it before the reviewer ran, a delivery cancelled after
 * rendering would hand the next `Stop` an ordinary Tools-only baseline, which
 * captures a POST-EDIT checkpoint and closes the unreviewed interval as
 * `no_initial_changes`. The retry must re-classify the same loss against the
 * retained Git checkpoint and review the same interval on the fallback.
 */
test("#758: a cancelled Git-loss fallback is retried on the fallback without a post-edit capture", async (t) => {
  const harness = await createHarness({ git: true });
  const session = "session-git-loss-hangup";
  const moved = join(harness.root, "saved-git-metadata");
  try {
    await harness.coordinator.onReviewRequest(observationCut("claude", ups(session), "turn-1"), newAbortSignal().signal);
    assert.deepEqual(await harness.records(), [], "a Git workspace pins a checkpoint, it never writes a raw record");
    // The exact live-armed before-state is positively lost: strict discovery
    // proves the repository is gone from this same canonical workspace.
    await rename(join(harness.workspace, ".git"), moved);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    reportWrite(harness, session);

    const cancelling = newAbortSignal();
    const realRender = reviewTransmissionPass.renderReviewTransmissionMessage;
    t.mock.method(reviewTransmissionPass, "renderReviewTransmissionMessage", async (...args: Parameters<typeof realRender>) => {
      const rendered = await realRender(...args);
      if (!cancelling.signal.aborted) cancelling.abort("deadline");
      return rendered;
    });

    const first = await harness.coordinator.onReviewRequest(observationCut("claude", stop(session, "I changed index.ts."), "turn-1"), cancelling.signal);
    assert.deepEqual(first, { action: "allow" }, "a hung-up transmission delivers nothing");
    assert.equal(await harness.calls(), 1, "the fallback reviewer ran once");
    assert.deepEqual(await harness.records(), [], "the cancelled run adopted no replacement basis");

    // No new tool call. The retry still reviews this interval — the cancelled run
    // advanced no watermark — and it reviews it on the FALLBACK, because the
    // window still carries the retained Git checkpoint and re-classifies the same
    // loss instead of recovering a post-edit snapshot.
    const retry = await harness.coordinator.onReviewRequest(observationCut("claude", stop(session, "I changed index.ts."), "turn-1"), newAbortSignal().signal);
    assert.equal(retry.action, "block", "the undelivered review is retried, not retired");
    assert.match(retry.userMessage ?? "", /^review gate: passed/);
    assert.match(retry.userMessage ?? "", /Tools only \(snapshot-failure fallback\)/);
    assert.equal(await harness.calls(), 2, "the retry ran its own reviewer");
    assert.deepEqual(await harness.records(), [], "no post-edit snapshot replaced the retained Git checkpoint");
  } finally {
    await harness.dispose();
    await rm(moved, { recursive: true, force: true });
  }
});

/**
 * #758 (review pass 3): a native row deliberately adopts no replacement basis, so
 * its Git-loss result must describe THIS assessment only. The bounded cause
 * reaches this lane twice — in the settlement's typed warning and in its coverage
 * notice — and a native row's single user channel says it once. Fallback On keeps
 * the no-observations caveat without claiming a replacement capture that was never
 * attempted; fallback Off keeps the later-`Stop` retry boundary and runs no
 * reviewer.
 */
for (const snapshotFailureFallback of [false, true]) {
  const fallback = snapshotFailureFallback ? "On" : "Off";

  test(`#758: a native Git-loss fallback ${fallback} result states the lost Git before-state exactly once`, async () => {
    const harness = await createHarness({ git: true });
    const session = `session-git-loss-warning-${fallback}`;
    const moved = join(harness.root, "saved-git-metadata");
    try {
      harness.config = { ...harness.config, review: { ...harness.config.review!, evidence: { snapshotFailureFallback } } };
      await harness.coordinator.onReviewRequest(observationCut("claude", ups(session), "turn-1"), newAbortSignal().signal);
      assert.deepEqual(await harness.records(), [], "a Git workspace pins a checkpoint, it never writes a raw record");
      await rename(join(harness.workspace, ".git"), moved);
      await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
      reportWrite(harness, session);

      const verdict = await harness.coordinator.onReviewRequest(observationCut("claude", stop(session, "I changed index.ts."), "turn-1"), newAbortSignal().signal);
      const userMessage = verdict.userMessage ?? "";
      const causes = userMessage.split("git_metadata_lost").length - 1;
      assert.equal(causes, 1, `the bounded cause travels exactly once, not ${causes}: ${JSON.stringify(userMessage)}`);
      assert.doesNotMatch(userMessage, /git_metadata_lost.*git_metadata_lost/s, "no notice repeats it either");

      if (snapshotFailureFallback) {
        assert.match(userMessage, /missing observations are not proof of no effects|Available observed tool evidence|exact Git before-state is lost/,
          "the Tools-only assessment still says what it could not see");
        assert.doesNotMatch(userMessage, /replacement snapshot|could not be captured|for later work/,
          "a lane that adopted nothing never claims a failed replacement capture or a restriction on later work");
        assert.match(userMessage, /The exact Git before-state is lost/, "and states the missing coverage for this interval");
        assert.equal(await harness.calls(), 1, "the reviewer ran once with Tools only");
      } else {
        assert.match(userMessage, /later Stop/, "the retry boundary only this lane knows is still said");
        assert.doesNotMatch(userMessage, /No structured tool observations were collected/,
          "no reviewer ran, so no assessment coverage is claimed");
        assert.equal(await harness.calls(), 0, "fallback Off runs no reviewer");
      }
      assert.deepEqual(await harness.records(), [], "the non-adopting lane captures no replacement record");
    } finally {
      await harness.dispose();
      await rm(moved, { recursive: true, force: true });
    }
  });
}

/**
 * #803 (review pass 4): replacing the window's checkpoint basis with a Tools-only
 * fallback basis makes the record it superseded unreachable from state, so the
 * settlement's own post-verdict sweep would otherwise release it BETWEEN a
 * delivered verdict and the provider — one more uninterruptible filesystem call in
 * the one place a request deadline can turn a recorded pass into the unreviewed
 * allow a cancellation answers with. The verdict must come back with the request
 * still live, and the superseded descriptor must still be released later.
 *
 * The observation point is the coordinator's OWN owned-release observer
 * (`observeOwnedCheckpointRelease`), which fires once per release this lane
 * actually attempted, with the real outcome. It is armed to abort the `Stop`, so
 * the delivered verdict is only proven safe if nothing fires around it.
 */
test("#803: a delivered Tools-only fallback does not await releasing the baseline it superseded", async () => {
  /** Every real owned-release outcome this lane attempted, in order. */
  const releases: boolean[] = [];
  /** Armed for the whole fixture: any observer firing aborts the `Stop`. */
  let armed = false;
  const cancelling = newAbortSignal();
  const harness = await createHarness({
    git: false,
    observeOwnedCheckpointRelease: (released) => {
      releases.push(released);
      if (armed) cancelling.abort("deadline");
    },
  });
  const session = "session-superseded-baseline-release";
  try {
    // ONE owned checkpoint for this conversation, so the only descriptor the
    // observer can ever report is the baseline this fallback supersedes.
    await harness.coordinator.onReviewRequest(observationCut("claude", ups(session), "turn-1"), newAbortSignal().signal);
    const baseline = (await harness.records())[0]!;
    // Damage the LIVE raw baseline: settlement cannot verify it, so this is a real
    // fallback that replaces the window's checkpoint basis.
    await writeFile(baseline, "synthetic damaged checkpoint record\n", "utf8");
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    reportWrite(harness, session);

    armed = true;
    const verdict = await harness.coordinator.onReviewRequest(observationCut("claude", stop(session, "I changed index.ts."), "turn-1"), cancelling.signal);

    assert.equal(verdict.action, "block", "the fallback verdict is delivered");
    assert.match(verdict.userMessage ?? "", /^review gate: passed/);
    assert.match(verdict.userMessage ?? "", /Tools only \(snapshot-failure fallback\)/);
    assert.equal(await harness.calls(), 1, "one reviewer produced it");
    assert.deepEqual(releases, [], "the owned-release observer never fired around the delivery");
    assert.equal(cancelling.signal.aborted, false, "and the request was still live when the verdict was returned");

    // Deferral is not forgetting: disposal DOES attempt that release, so the
    // observer fires there — and its abort lands on the same signal, proving the
    // wiring that would have cancelled the verdict had it fired any earlier.
    await harness.dispose();
    assert.equal(releases.length, 1, "disposal fired the owned-release observer for the superseded descriptor");
    assert.equal(cancelling.signal.aborted, true, "the observer's abort landed at disposal, not at delivery");
  } finally {
    armed = false;
    await harness.dispose();
  }
});

/**
 * #803: the shared tool-baseline recovery capture is the same uninterruptible
 * filesystem work as a settlement capture, so it belongs inside the native lane's
 * detachment boundary. A stalled recovery must release this conversation's
 * serialized queue the moment its request is cancelled — and whatever the capture
 * still produces is released through the shared warning-only cleanup path: never
 * published as a basis, and never refused in silence.
 */

/**
 * Arm a fallback window on a Tools only basis, then let ONE turn actually settle
 * a review on it (`needs_changes` keeps the window open). A settled outcome is
 * what consumes the window's queued capture failure, so the NEXT `Stop` of the
 * same window is the one that reaches the shared tool-baseline recovery path.
 */
async function armRecoveryQueue(harness: Harness): Promise<void> {
  await harness.setMode("needs_changes");
  const undoCapture = await breakCapture(harness);
  await harness.coordinator.onReviewRequest(observationCut("claude", ups("session-recovery-stall"), "turn-1"), newAbortSignal().signal);
  await undoCapture();
  await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
  reportWrite(harness, "session-recovery-stall");
  const corrected = await harness.coordinator.onReviewRequest(
    observationCut("claude", stop("session-recovery-stall", "I changed index.ts."), "turn-1"),
    newAbortSignal().signal,
  );
  assert.equal(corrected.action, "block", "the fallback review ran and asked for a correction");
  assert.equal((await harness.records()).length, 0, "and it still captured no checkpoint");
  await writeFile(join(harness.workspace, "later.ts"), "later\n", "utf8");
  reportWrite(harness, "session-recovery-stall");
}

/**
 * Stall exactly ONE capture — the recovery capture the next `Stop` runs — AFTER
 * the real capture has already succeeded, so what the detached cleanup is handed
 * is a genuine, held, unpublished checkpoint record rather than a capture that
 * only begins after the abort.
 */
function stallOneSuccessfulCapture(
  t: TestContext,
): { readonly entered: Promise<void>; release(): void; readonly count: { n: number } } {
  const realCapture = reviewCheckpoint.captureReviewCheckpoint;
  let entered!: () => void;
  const enteredCapture = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const count = { n: 0 };
  let stallNext = true;
  t.mock.method(reviewCheckpoint, "captureReviewCheckpoint", async (...args: Parameters<typeof realCapture>) => {
    if (!stallNext) return await realCapture(...args);
    stallNext = false;
    count.n += 1;
    const result = await realCapture(...args);
    assert.equal(result.status, "ok", "the stalled recovery capture really succeeded");
    entered();
    await released;
    return result;
  });
  return { entered: enteredCapture, release: () => release(), count };
}

test("#803: a stalled Tools-only recovery capture releases the conversation instead of holding it", async (t) => {
  const harness = await createHarness({ git: false });
  let release: (() => void) | undefined;
  try {
    await armRecoveryQueue(harness);
    const stalled = stallOneSuccessfulCapture(t);
    release = stalled.release;

    const cancelling = newAbortSignal();
    const stopping = harness.coordinator.onReviewRequest(
      stop("session-recovery-stall", "I changed index.ts."),
      cancelling.signal,
    );
    await within("recovery captured", 5_000, stalled.entered);
    cancelling.abort("deadline");

    // The cancelled `Stop` settles while the successful capture's result is
    // STILL held. Before the detachment boundary covered this path, the run could
    // not return until the filesystem call finished, and every later request of
    // this conversation queued behind it.
    const settled = await within("cancelled Stop", 5_000, stopping);
    assert.deepEqual(settled, { action: "allow" }, "a cancelled Stop delivers nothing");
    assert.equal(stalled.count.n, 1, "and it settled with the recovery capture still outstanding");

    // A real, unpublished recovery record exists, and the queue is free on the
    // SAME conversation: this row's next prompt runs while that record is still
    // held, so the serialized chain was never parked behind the stalled work.
    const held = await harness.records();
    assert.equal(held.length, 1, "a real unpublished recovery record exists");
    const later = await within("same-conversation prompt", 5_000,
      harness.coordinator.onReviewRequest(ups("session-recovery-stall"), newAbortSignal().signal));
    assert.equal(later.action, "allow", "the same conversation's next request proceeds");
    assert.deepEqual(await harness.records(), held, "and it ran with the recovery capture still outstanding");

    // The late capture is released, never published as a basis — and the release
    // settles BEFORE disposal could hide an ownership error.
    release();
    await waitFor(async () => (await harness.records()).length === 0, 10_000);
    assert.deepEqual(await harness.records(), [], "the late record is released before disposal");
  } finally {
    release?.();
    await harness.dispose();
  }
});

test("#803: a refused release of a late recovery checkpoint reaches a later reply, not the void", async (t) => {
  const harness = await createHarness({ git: false });
  let release: (() => void) | undefined;
  try {
    await armRecoveryQueue(harness);
    const stalled = stallOneSuccessfulCapture(t);
    release = stalled.release;

    const cancelling = newAbortSignal();
    const stopping = harness.coordinator.onReviewRequest(
      stop("session-recovery-stall", "I changed index.ts."),
      cancelling.signal,
    );
    await within("recovery captured", 5_000, stalled.entered);
    cancelling.abort("deadline");
    const settled = await within("cancelled Stop", 5_000, stopping);
    assert.deepEqual(settled, { action: "allow" }, "the cancelled reply is unchanged by a cleanup it cannot know about");

    const held = await harness.records();
    assert.equal(held.length, 1, "a real unpublished recovery record exists");
    // Damage the held record so its release is refused.
    await writeFile(held[0]!, "synthetic damaged checkpoint record\n", "utf8");
    release();

    // The refusal is a CLEANUP fact the cancelled settlement could never say. It
    // reaches the next answer that can be told, as its own cleanup warning — and
    // it never claims the damaged record is gone.
    let cleanup: string | undefined;
    for (let attempt = 0; attempt < 40 && cleanup === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const reply = await harness.coordinator.onReviewRequest(
        ups("session-recovery-stall", `follow-up ${attempt}`),
        newAbortSignal().signal,
      );
      if (/Review checkpoint cleanup:/.test(reply.userMessage ?? "")) cleanup = reply.userMessage;
    }
    assert.ok(cleanup !== undefined, "the refused release reaches a deliverable reply");
    assert.match(cleanup, /releasing the recovered review checkpoint/, "naming the operation it could not complete");
    assert.match(cleanup, /could not be confirmed/, "and stating that the outcome is unconfirmed");
    assert.ok(Buffer.byteLength(cleanup, "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
    assert.ok(await exists(held[0]!), "the damaged record is not claimed to have been removed");
  } finally {
    release?.();
    await harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// #803: the same two settings through the REAL provider hook path
//
// Everything above drives the coordinator's entry point directly. These drive
// provider-shaped `UserPromptSubmit` and `Stop` stdin through the production
// status broker and the exported relay runner, so what is asserted is what the
// PROVIDER is told: the fallback-Off warning as its `systemMessage` with no
// decision at all, and the fallback-On turn as a real blocked transmission
// naming the basis it actually ran on.
// ---------------------------------------------------------------------------

const RELAY_INSTANCE = "55555555-5555-5555-8555-555555555555";
const relayBrokers: NativeReviewStatusBroker[] = [];
const relayRoots: string[] = [];

afterEach(async () => {
  // Only brokers and socket roots this file created are torn down.
  for (const broker of relayBrokers.splice(0)) {
    try {
      await broker.dispose();
    } catch {
      // Cleanup never masks an assertion; the broker is idempotent.
    }
  }
  for (const root of relayRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function makeReviewSource(
  backend: "claude" | "codex",
  coordinator: NativeReviewCoordinator,
  captureScope?: NativeReviewCaptureScope,
): Promise<NativeReviewRegistration> {
  // A SHORT invocation-owned socket root. The broker binds
  // `<root>/prg-st-XXXXXX/s.sock`, so every byte of this directory name counts
  // against the real 103-byte Unix-socket limit — and this fixture HONORS that
  // limit: no `__test.setSocketPathLimitForTests` override, which would silence
  // the broker's check while leaving the OS limit exactly as unforgiving.
  const root = await mkdtemp(join(tmpdir(), "r-"));
  relayRoots.push(root);
  const broker = await createStatusBroker({ socketRoot: root });
  relayBrokers.push(broker);
  return broker.registerNativeReviewSource(RELAY_INSTANCE, backend, {
    onReviewRequest: (request, signal) => coordinator.onReviewRequest(request, signal, captureScope),
    onToolObservation: (observed) => coordinator.noteToolObservation(observed),
  });
}

class ProviderStdout {
  text = "";
  write(chunk: string | Uint8Array): boolean {
    this.text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }
}

/** Runs one real provider hook: stdin -> the exported relay -> the real broker. */
async function providerHook(
  bootstrap: NativeReviewBootstrap,
  event: "UserPromptSubmit" | "Stop" | "PostToolUse",
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const stdout = new ProviderStdout();
  await runNativeReviewHookRelay({
    env: { [NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV]: JSON.stringify(bootstrap) },
    stdin: Readable.from([Buffer.from(JSON.stringify(input), "utf8")]),
    stdout: stdout as unknown as NodeJS.WritableStream,
    event,
  });
  const line = stdout.text.trim();
  return line === "" ? {} : JSON.parse(line) as Record<string, unknown>;
}

test("#772: owned Codex relay evidence reaches only its prepared manager review lane", async (t) => {
  const root = await makeRoot("owned-codex-evidence");
  const agentDir = join(root, "agent");
  await mkdir(agentDir);
  const modeFile = join(root, "mode");
  const callsFile = join(root, "calls");
  await writeFile(modeFile, "needs_changes");
  let config: ReviewGateConfig = {
    ...DEFAULT_CONFIG,
    enabled: true,
    externalAgents: agentCatalog(fakeReviewerAgent(modeFile, callsFile)),
    review: { primaryReviewers: [{ source: "external", id: "fake" }], primaryCodexEnabled: true },
  };
  const bearer = "fixture-only-772-evidence-bearer";
  const rawResults: Record<string, { thread: { id: string } }> = {};
  const server = new FakeCodexAppServer({ threads: [], loadedIds: [], requireAuthorization: bearer, rawResults });
  const nextTestTurn = new Map<string, string>();
  const preCorrelationTurn = "successor-before-correlated-reply";
  server.onRequest = (method, { threadId, expectedTurnId }) => {
    if (method === "turn/steer") return { raw: { turnId: expectedTurnId } };
    if (method !== "turn/start" || typeof threadId !== "string") return;
    const turnId = nextTestTurn.get(threadId) ?? threadId.replace(/^thread-/, "turn-");
    if (turnId === preCorrelationTurn) {
      server.broadcast("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
      return "ignore"; // The test sends the correlated reply after the held hooks.
    }
    if (threadId === "thread-target") {
      // Socket order is deliberate: the relay sees the real request, these
      // notifications, and only then the server's correlated response.
      server.broadcast("item/started", { threadId, turnId, item: null });
      server.broadcast("item/started", { threadId, turnId: "never-confirmed", item: null });
    }
    return { raw: { turn: { id: turnId } } };
  };
  const broker = await createStatusBroker({ socketRoot: tmpdir() });
  let manager: InstanceManager | undefined;
  const leases: OwnedCodexBackendLease[] = [];
  const clients: WebSocket[] = [];
  const hold: (() => void)[] = [];
  const census = captureHold();
  const steerCensus = captureHold();
  const comparison = captureHold();
  let comparisonCount = 0;
  const reviewOutcomes = new Map<string, Pick<ReviewRunOutput, "changed" | "noReviewReason" | "evidenceMethod">>();
  let baselinePublish: ReturnType<typeof captureHold> | undefined;
  const preCorrelationPromptReceipts = new Set<string>();
  const unusableStopTurn = "\uD800"; // Accepted on the hook wire, not usable as an observation ID.
  const unidentifiedReceipts: [string, NativeReviewRequest["event"], string | undefined][] = [];
  let holding = false;
  let throwObservation = false;
  let throwGap = false;
  const received: [string, string, string][] = [];
  const mcpPhases: [string, string, boolean | undefined][] = [];
  const gaps: [string, string, string?][] = [];
  const activity: [string, string][] = [];
  const contexts = new Map<string, NativeStatusObserverContext>();
  let reviewReceipts = 0;
  let lastReviewScope: NativeReviewCaptureScope | undefined;
  const exactStopSignals = new Map<string, AbortSignal>();
  const bootstraps = new Map<string, NativeReviewBootstrap>();
  const sinkOffered: boolean[] = [];
  const checkpointDirs: string[] = [];
  const repositories: string[] = [];
  const ptyExits = new Map<string, () => void>();
  let preparation: "prepared" | "unavailable" | "silent" | "opted-out" = "prepared";
  try {
    const endpoint = `ws://127.0.0.1:${await server.listenLoopback()}`;
    const authEnv = "PI_REVIEW_GATE_OWNED_CODEX_RPC_EVIDENCE_FIXTURE";
    const composite = createRelayedOwnedCodexBackendFactory({
      // No provider process, but the production composite, census, relay,
      // scope binder and projector talk to a provider-shaped loopback peer.
      backend: ({ identity, workspace }) => {
        let stopped = false;
        let settle!: (value: OwnedCodexBackendSettlement) => void;
        return {
          identity,
          readiness: Promise.resolve({
            endpoint,
            readObserverBearer: () => bearer,
            createTuiConnection: () => ({
              endpoint, args: ["--remote", endpoint, "--remote-auth-token-env", authEnv], env: { [authEnv]: bearer },
            }),
          }),
          settlement: new Promise((resolve) => { settle = resolve; }),
          status: () => ({
            identity, phase: stopped ? "settled" : "ready", ready: true, readinessFailure: undefined,
            stopRequested: stopped, childWitnessed: true, spawnObserved: true, spawnFailureObserved: false,
            exitObserved: stopped, stdoutEnded: stopped, stderrEnded: stopped, settled: stopped,
            terminationAttempted: stopped, terminationFailed: false, forceEscalationAttempted: false,
            childErrorObserved: false, readerErrorObserved: false,
          }),
          requestStop: () => {
            stopped = true;
            settle({ status: "settled", child: "exited", code: 0, signal: null, stdout: "ended", stderr: "ended" });
            // The synthetic PTY exits when this exact backend stops. Do not
            // wait on the manager's real escalation timer for a fake process.
            queueMicrotask(() => { if (workspace !== undefined) ptyExits.get(workspace)?.(); });
          },
        };
      },
    });
    let pid = 830_000;
    const instance = manager = new InstanceManager({
      packageRoot: root, piExecutable: process.execPath, statusRegistrar: broker,
      env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: agentDir }, args: [],
      nativeHookRegistrar: broker,
      nativeStatusObserverFactory: (context) => {
        contexts.set(context.rowId, context);
        return { acceptHook() {}, acceptFailure() {}, dispose() {} };
      },
      nativeReviewLane: { create: ({ workspace, checkpointAgentDir, rowId }) => {
        if (preparation === "opted-out") return undefined;
        checkpointDirs.push(checkpointAgentDir);
        const coordinator = createNativeReviewCoordinator({
          backend: "codex", workspace, checkpointAgentDir, readConfig: () => config,
          backgroundState: async () => {
            await census.seam();
            await steerCensus.seam();
            return { state: "idle" };
          },
          observeCheckpointComparison: () => {
            comparisonCount += 1;
            return comparison.seam();
          },
          observeBaselinePublish: () => baselinePublish?.seam(),
          reviewOutputForTests: (output) => {
            const { changed, noReviewReason, evidenceMethod } = output;
            reviewOutcomes.set(rowId, { changed, noReviewReason, evidenceMethod });
            return output;
          },
        });
        return {
          ...coordinator,
          onReviewRequest(request, signal, scope, conflictsWithLiveTurn) {
            reviewReceipts += 1;
            lastReviewScope = scope;
            if (request.event === "Stop" && typeof scope === "object") exactStopSignals.set(rowId, scope.signal);
            if (request.turnId === undefined || request.turnId === unusableStopTurn) {
              unidentifiedReceipts.push([rowId, request.event, request.turnId]);
            }
            const answer = coordinator.onReviewRequest(request, signal, scope, conflictsWithLiveTurn);
            if (request.event === "UserPromptSubmit" && request.turnId === preCorrelationTurn) preCorrelationPromptReceipts.add(rowId);
            return answer;
          },
          noteToolActivity(sessionId, fact) {
            activity.push([rowId, sessionId]);
            coordinator.noteToolActivity(sessionId, fact);
          },
          noteToolObservation(observation) {
            received.push([rowId, observation.sessionId, observation.toolId]);
            if (observation.toolId === "mcp-outcome") {
              mcpPhases.push([rowId, (observation.call ?? observation.result)!.phase, observation.incomplete]);
            }
            if (throwObservation) throw new Error("synthetic observation consumer failure");
            coordinator.noteToolObservation(observation);
          },
          noteToolObservationGap(...scope) {
            gaps.push([rowId, ...scope]);
            if (throwGap) throw new Error("synthetic gap consumer failure");
            coordinator.noteToolObservationGap(...scope);
          },
        };
      } },
      nativeCliLaunch: (backend, request) => {
        assert.equal(backend, "codex");
        assert.equal("rootToolEvidence" in request, false, "not a launch-provider option");
        const bootstrap = request.nativeReview?.bootstrap;
        if (bootstrap) bootstraps.set(bootstrap.instanceId, bootstrap);
        const descriptor = { file: process.execPath, args: [], env: {}, cwd: request.workspace };
        return {
          ...descriptor,
          ownedCodex: {
            backendEnv: {}, renderBackend: () => descriptor,
            renderTui: ({ args, env }) => ({ ...descriptor, args: [...args], env }),
          },
          ...(preparation === "prepared" && bootstrap ? { nativeReview: {
            backend, review: "prepared" as const, route: "codex-owned-backend-config" as const,
            args: [], environment: {}, lease: { root: request.workspace, cleanup: async () => ({ removed: [], preserved: [] }) },
          } } : preparation === "unavailable" ? { nativeReview: {
            backend, review: "unavailable" as const, reason: "artifact-staging-failed" as const,
          } } : {}),
        };
      },
      ownedCodexBackendFactory: (request) => {
        const sink = request.rootToolEvidence;
        sinkOffered.push(Object.hasOwn(request, "rootToolEvidence"));
        const isTarget = sinkOffered.length === 1;
        const deliver = (callback: () => void): void => { if (holding && isTarget) hold.push(callback); else callback(); };
        // Hold genuine capture callbacks for the teardown race. Never construct
        // projected observations or gap objects in this fixture.
        const lease = composite(sink === undefined ? request : { ...request, rootToolEvidence: {
          noteAcceptedUserSteer: sink.noteAcceptedUserSteer,
          noteToolObservation: (observation) => deliver(() => sink.noteToolObservation(observation)),
          noteEvidenceGap: (gap) => deliver(() => sink.noteEvidenceGap?.(gap)),
        } });
        leases.push(lease);
        return lease;
      },
      ptyFactory: ({ cwd, cols, rows }) => {
        const exit = (): void => {
          const notify = ptyExits.get(cwd);
          ptyExits.delete(cwd);
          notify?.();
        };
        return {
          pid: ++pid, cols, rows,
          onData: () => ({ dispose() {} }),
          onExit: (listener) => {
            ptyExits.set(cwd, () => listener({ exitCode: 0 }));
            return { dispose() { ptyExits.delete(cwd); } };
          },
          kill: exit,
          on() {}, removeListener() {}, write() {}, resize() {}, pause() {}, resume() {},
        };
      },
    });

    const launch = async (label: string) => {
      const workspace = join(root, label);
      await mkdir(workspace);
      await writeFile(join(workspace, "index.ts"), "before\n");
      // Even when the runner's scratch is under a checkout, the real coordinator
      // must capture and pin only this invocation's disposable repository.
      await exec("git", ["init", "-q", "--template="], workspace);
      await exec("git", ["add", "--", "index.ts"], workspace);
      await exec("git", ["commit", "-qm", "fixture baseline"], workspace);
      repositories.push(workspace);
      const id = await instance.create({ backend: "codex", workspace });
      const view = () => instance.list().find((row) => row.id === id);
      await waitFor(() => view()?.lifecycle === "alive" || view()?.lifecycle === "error");
      assert.equal(view()?.lifecycle, "alive", JSON.stringify(view()));
      return { id, workspace, lease: leases.at(-1)! };
    };
    let barrier = 0;
    const passed = new Map<WebSocket, number>();
    const flush = async () => {
      const id = ++barrier;
      server.broadcast("fixture/barrier", { id });
      await waitFor(() => clients.every((client) => (passed.get(client) ?? 0) >= id));
    };
    const bind = async (label: string, beforePrompt?: (workspace: string) => Promise<void>, claimedTurnId?: string | null,
      deferInitialTurn = false) => {
      const row = await launch(label);
      const threadId = `thread-${label}`;
      const turnId = `turn-${label}`;
      const ready = await row.lease.readiness;
      const connection = ready.createTuiConnection();
      const key = connection.args[connection.args.indexOf("--remote-auth-token-env") + 1]!;
      const client = new WebSocket(connection.endpoint, { headers: { Authorization: `Bearer ${connection.env[key]}` } });
      clients.push(client);
      client.on("message", (data) => {
        const message = JSON.parse(data.toString());
        if (message.method === "fixture/barrier") passed.set(client, message.params.id);
      });
      await once(client, "open");
      const rpc = (id: number | string, method: string, params: unknown) => client.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      rawResults["thread/start"] = { thread: { id: threadId } };
      rpc(1, "initialize", { clientInfo: { name: "codex-tui" }, capabilities: { requiredHumanApproval: true } });
      if (label === "target") {
        // The TUI is connected, but no root is bound. An unreadable tool
        // notification here cannot reserve coverage loss for any later turn.
        await flush();
        await waitFor(() => ready.tuiRootFacts?.current().phase === "connected");
        const receipts = reviewReceipts;
        assert.deepEqual(await providerHook(bootstraps.get(row.id)!, "Stop", {
          hook_event_name: "Stop", session_id: threadId, turn_id: "before-any-selection", stop_hook_active: false,
        }), {});
        assert.equal(reviewReceipts, receipts + 1, "a route that never had root proof is still unproved, not stale");
        assert.equal(lastReviewScope, "unproved");
        server.broadcast("item/completed", null);
        await flush();
        assert.deepEqual(gaps, []);
      }
      rpc(2, "thread/start", {});
      await waitFor(() => ready.tuiRootFacts?.current().candidateThreadId === threadId);
      const bootstrap = bootstraps.get(row.id)!;
      const scope = { session_id: threadId, turn_id: turnId };
      let liveTurnId = turnId;
      const prompt = (id: string | null, text = "change index.ts") => providerHook(bootstrap, "UserPromptSubmit", {
        ...scope, turn_id: id ?? undefined, hook_event_name: "UserPromptSubmit", prompt: text,
      });
      await beforePrompt?.(row.workspace);
      const armed = claimedTurnId === null ? {} : await prompt(claimedTurnId ?? turnId);
      if (beforePrompt === undefined) assert.deepEqual(armed, {});
      if (!deferInitialTurn) {
        rpc(3, "turn/start", { threadId, input: [] });
        await waitFor(() => ready.tuiRootFacts?.current().rootTurnId === turnId);
      }
      const stopOutput = async (response = false, reportActivity = true, summary = "I changed index.ts.", id: string | null = liveTurnId) => {
        // Keep the independent status activity path. Evidence alone must not count.
        if (reportActivity) contexts.get(row.id)!.emitRootToolActivity!(threadId, "commandExecution");
        if (id !== null) server.broadcast("hook/started", { threadId, turnId: id, run: { eventName: "stop" } });
        await flush();
        return providerHook(bootstrap, "Stop", {
          ...scope, turn_id: id ?? undefined, hook_event_name: "Stop", stop_hook_active: response,
          last_assistant_message: summary, background_tasks: [],
        });
      };
      const review = async (id: string | null = liveTurnId) => {
        await writeFile(join(row.workspace, "index.ts"), `changed by ${label}\n`);
        const out = await stopOutput(false, true, undefined, id);
        assert.equal(out.decision, "block", JSON.stringify(out));
        return observationBundle({ action: "block", reason: String(out.reason) });
      };
      const command = (id: string, commandText: string, options: { start?: false; source?: string; omitResultSource?: true } = {}) => {
        const item = { type: "commandExecution", id, source: options.source ?? "agent", command: commandText };
        if (options.start !== false) server.broadcast("item/started", { threadId, turnId: liveTurnId, item: { ...item, status: "inProgress" } });
        server.broadcast("item/completed", { threadId, turnId: liveTurnId, item: {
          ...item, source: options.omitResultSource ? undefined : item.source,
          status: "failed", exitCode: 3, aggregatedOutput: "verification failed\npassword=fixture-output-secret",
        } });
      };
      const terminal = async () => {
        server.broadcast("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
        await flush();
        assert.equal(ready.tuiRootFacts?.current().rootTurnId, turnId, "status still names the terminal turn");
      };
      const steer = async (text: string) => {
        rpc(20, "turn/steer", { threadId, expectedTurnId: turnId, input: [{ type: "text", text }] });
        await waitFor(() => server.requests.some(({ method, params }) => method === "turn/steer" && params.threadId === threadId));
        return await prompt(turnId, text);
      };
      const beginNextTurn = (id: string, rpcId: number | string = 4) => {
        nextTestTurn.set(threadId, id);
        rpc(rpcId, "turn/start", { threadId, input: [] });
        liveTurnId = id;
      };
      const startNext = async (id: string, text?: string, beforeStart?: () => Promise<void>) => {
        await terminal();
        const out = await prompt(id, text);
        await beforeStart?.();
        beginNextTurn(id);
        await waitFor(() => ready.tuiRootFacts?.current().rootTurnId === id);
        return out;
      };
      return { ...row, threadId, turnId, rpc, command, review, armed, prompt, stopOutput, startNext, beginNextTurn, terminal, steer };
    };

    const target = await bind("target");
    assert.deepEqual(gaps.splice(0), [[target.id, target.threadId, target.turnId]],
      "only the correlated response's turn gets the pre-response shape loss");
    assert.equal(received.length, 0, "a malformed item emits no observation");
    const foreign = await bind("foreign");
    foreign.command("foreign-item", "echo marker > fixture; echo FOREIGN-SCOPE-MARKER");
    foreign.command("foreign-item", "echo marker > fixture; echo DUPLICATE-REPLAY-MARKER");
    foreign.command("operator-item", "echo OPERATOR-SHELL-MARKER", { source: "userShell" });
    await flush();
    assert.deepEqual(received, [[foreign.id, foreign.threadId, "foreign-item"], [foreign.id, foreign.threadId, "foreign-item"]]);
    assert.deepEqual(gaps, [], "foreign threads, positively foreign origins and exact replays are exclusions, not losses");
    assert.deepEqual(activity, [], "the private evidence path does not qualify either turn");
    const positive = await foreign.review();
    assert.match(JSON.stringify(positive.evidence.events), /FOREIGN-SCOPE-MARKER/, "the marker is observable in its own matched bundle");
    assert.doesNotMatch(JSON.stringify(positive.evidence), /DUPLICATE-REPLAY-MARKER|OPERATOR-SHELL-MARKER|incomplete.*call or result/);

    server.broadcast("item/completed", { threadId: foreign.threadId, turnId: foreign.turnId, item: {
      type: "commandExecution", id: "bad-source", source: { unreadable: true }, status: "failed",
    } });
    server.broadcast("item/started", { threadId: foreign.threadId, turnId: foreign.turnId, item: null });
    server.broadcast("item/completed", { threadId: target.threadId, item: null });
    await flush();
    assert.deepEqual(gaps.splice(0), [[foreign.id, foreign.threadId, foreign.turnId], [foreign.id, foreign.threadId, foreign.turnId]],
      "unreadable sources and malformed items can mark only their own verified scope; no turn is guessed");

    const commandText = "echo marker > fixture; echo TARGET-INPUT password=fixture-input-secret";
    target.command("target-item", commandText, { omitResultSource: true });
    target.command("target-item", commandText, { omitResultSource: true, start: false });
    await flush();
    assert.deepEqual(received.filter(([rowId]) => rowId === target.id), [
      [target.id, target.threadId, "target-item"], [target.id, target.threadId, "target-item"],
    ], "the replayed source-less completion cannot deliver a second result");
    assert.deepEqual(gaps, [], "the exact source-less replay cannot manufacture coverage loss");
    throwObservation = true;
    target.command("throwing-handle", "echo marker > fixture; echo OMITTED-BY-HANDLE");
    await flush();
    throwObservation = false;
    const targetGap = [target.id, target.threadId, target.turnId];
    assert.equal(received.filter(([, , id]) => id === "throwing-handle").length, 2, "both phases attempted delivery");
    assert.deepEqual(gaps.splice(0), [targetGap, targetGap], "each failed phase delivers only its scope to the working gap handler");
    target.command("after-throw", "echo marker > fixture; echo RECOVERED-DELIVERY");
    target.command("no-start", "echo UNMATCHED-COMPLETION-MARKER", { start: false });
    await flush();
    assert.deepEqual(gaps.splice(0), [targetGap], "only the attributable loss crosses, with no reason or count");
    assert.deepEqual(activity, [[foreign.id, foreign.threadId]]);
    const { evidence } = await target.review();
    assert.deepEqual(evidence.events.map((event) => [event.phase, event.toolName]), [
      ["tool_call", "bash"], ["tool_result", "bash"], ["tool_call", "bash"], ["tool_result", "bash"],
    ]);
    assert.match(JSON.stringify(evidence.events[2]), /RECOVERED-DELIVERY/, "later delivery reaches the actual coordinator and bundle");
    assert.match(JSON.stringify(evidence.events[0]), /TARGET-INPUT.*\[REDACTED\]/);
    assert.equal(evidence.events[1]?.isError, true);
    assert.match(JSON.stringify(evidence.events[1]), /failed.*exitCode.*3.*verification failed.*\[REDACTED\]/);
    assert.match(evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
    assert.doesNotMatch(JSON.stringify(evidence), /fixture-(input|output)-secret|FOREIGN-SCOPE-MARKER|UNMATCHED-COMPLETION-MARKER|unmatched-completion|OMITTED-BY-HANDLE/);
    assert.equal((await readText(callsFile)).trim().split("\n").length, 2);
    assert.deepEqual(activity, [[foreign.id, foreign.threadId], [target.id, target.threadId]]);
    assert.doesNotMatch(JSON.stringify(instance.list()), /rootToolEvidence|TARGET-INPUT|FOREIGN-SCOPE-MARKER/);

    const reviewerCount = async () => (await readText(callsFile)).trim().split("\n").length;
    // #1220: real TUI relay, manager, coordinator and broker. Codex cannot
    // dispatch the next prompt hook until we release the first Stop.
    {
      const row = await bind("accepted-steer");
      row.command("pre-steer", "echo first-marker > index.ts");
      await writeFile(join(row.workspace, "index.ts"), "first-marker\n");
      const before = await reviewerCount();
      steerCensus.arm();
      const held = row.stopOutput();
      try {
        await waitFor(() => steerCensus.held() === 1);
        row.rpc(21, "turn/steer", { threadId: row.threadId, expectedTurnId: row.turnId,
          input: [{ type: "text", text: "add the second change" }] });
        let out: Record<string, unknown> | undefined;
        void held.then(result => { out = result; });
        await waitFor(() => out !== undefined);
        assert.match(String(out!.systemMessage), /interrupted by a new prompt/);
        assert.equal(out!.decision, undefined);
      } finally {
        steerCensus.release();
        await held;
      }
      assert.equal(await reviewerCount(), before);
      await row.prompt(row.turnId, "add the second change");
      row.command("post-steer", "echo second-marker > index.ts");
      const { evidence } = await row.review();
      const summaries = evidence.events.map(event => event.summary).join("\n");
      assert.match(summaries, /first-marker/);
      assert.match(summaries, /second-marker/);
      assert.equal(await reviewerCount(), before + 1);
    }
    for (const [point, fallback, armFallback = fallback] of [
      ["configured", true], ["arm", true], ["arm", false],
      // The setting changes after the prompt, so each row also proves that
      // settlement reads the current value and not the one the prompt armed with.
      ["settlement", false, true], ["settlement", true, false],
    ] as const) {
      const label = armFallback === fallback ? `${point}-${fallback}` : `${point}-${armFallback}-to-${fallback}`;
      config = { ...config, review: { ...config.review!, evidence: { primaryToolOnly: point === "configured", snapshotFailureFallback: armFallback } } };
      let undo: (() => Promise<void>) | undefined;
      try {
        await writeFile(modeFile, "needs_changes");
        const callsBefore = await reviewerCount();
        const breakWorkspaceCapture = async (workspace: string) => { undo = await breakCapture({ workspace }); };
        const row = await bind(label, point === "arm" ? breakWorkspaceCapture : undefined);
        assert.equal(row.armed.decision, undefined);
        const armedRefs = await execOut(row);
        if (point === "arm") {
          assert.match(String(row.armed.systemMessage ?? ""), /baseline capture failed \(untracked_too_large\)/);
          if (fallback) assert.doesNotMatch(String(row.armed.systemMessage ?? ""), /rest of this session/, "the prompt only proved the thread");
          else assert.match(String(row.armed.systemMessage ?? ""), /fallback is Off/);
          assert.doesNotMatch(armedRefs, /^refs\/pi-review-gate\/checkpoints\//m);
        } else if (point === "settlement") {
          assert.match(armedRefs, /^refs\/pi-review-gate\/checkpoints\//m, "a healthy prompt armed the original snapshot");
          if (armFallback !== fallback) {
            config = { ...config, review: { ...config.review!, evidence: { ...config.review?.evidence, snapshotFailureFallback: fallback } } };
          }
          await breakWorkspaceCapture(row.workspace);
        } else assert.doesNotMatch(armedRefs, /^refs\/pi-review-gate\/checkpoints\//m, "configured Tools only takes no snapshot");

        // #754: Tools only needs a positive finding; a wrapped in-workspace write is one.
        row.command("new-tool", `/bin/bash -lc 'printf CODEX-${label} > index.ts'`);
        if (point === "configured") {
          await flush();
          assert.deepEqual(await row.steer("also add a steering regression test"), {});
        }
        const output = await row.stopOutput();
        const notice = String(output.systemMessage ?? "");
        if (point === "settlement") assert.ok(exactStopSignals.has(row.id), "the real route proved this Stop's capture scope");
        if (armFallback !== fallback) {
          const pair = [row.id, row.threadId, "new-tool"];
          assert.deepEqual(received.filter(([rowId]) => rowId === row.id), [pair, pair], "both tool phases reached the owned lane");
        }
        if (!fallback) {
          assert.equal(output.decision, undefined, label);
          assert.equal(output.reason, undefined, "the Off notice is independent of model feedback");
          assert.doesNotMatch(notice, /passed|reviewer failed|rest of this session/);
          if (point === "settlement") {
            assert.match(notice, /settlement_capture: untracked_too_large.*fallback is Off/);
            assert.match(notice, /This turn stays pending for a later Stop/);
            assert.equal(await execOut(row), armedRefs, "fallback Off retains the original checkpoint");
          } else assert.deepEqual(output, {});
          assert.equal(await reviewerCount(), callsBefore, "fallback Off invoked no reviewer");
          continue;
        }
        assert.equal(output.decision, "block", `${label}: ${JSON.stringify(output)}`);
        assert.match(notice, /changes requested/);
        if (point === "configured") assert.match(notice, /Review evidence method: Tools only\. Reviews cover observed tool activity/);
        if (point === "arm") assert.match(notice, /checkpoint_capture: untracked_too_large.*rest of this session/, "the matching Stop proves the turn and discloses the latch");
        if (point === "settlement") {
          assert.match(notice, /Tools only \(snapshot-failure fallback\).*settlement_capture: untracked_too_large.*rest of this session/);
          assert.doesNotMatch(notice, /fallback is Off/);
          assert.doesNotMatch(String(output.reason), /rest of this session/, "the latch notice is independent of model feedback");
        }
        assert.equal(await reviewerCount(), callsBefore + 1);
        const method = point === "configured" ? "tool-only" : "tool-only-fallback";
        const first = await observationBundle({ action: "block", reason: String(output.reason) });
        const metadata = await assertToolMethodBundle(first.invocation, method);
        if (point === "settlement") assert.match(metadata.evidenceCoverageNotice, /settlement_capture: untracked_too_large/);
        assert.deepEqual(first.evidence.events.map(({ observationId, phase, toolName }) => [observationId, phase, toolName]), [
          ["new-tool", "tool_call", "bash"], ["new-tool", "tool_result", "bash"],
        ]);
        assert.match(JSON.stringify(first.evidence.events[0]), new RegExp(`CODEX-${label}`));
        assert.equal(first.evidence.events[1]?.isError, true);
        assert.match(JSON.stringify(first.evidence.events[1]), /failed.*exitCode.*3.*verification failed.*\[REDACTED\]/);
        assert.doesNotMatch(JSON.stringify(first.evidence.events), /fixture-output-secret/);
        if (point === "configured") {
          const request = await readText(join(first.invocation, "request.md"));
          assert.match(request, /change index\.ts[\s\S]*also add a steering regression test/);
        }

        await undo?.();
        undo = undefined;
        await writeFile(modeFile, "pass");
        row.command("correction-tool", `/bin/bash -lc 'printf CORRECTED-${label} > index.ts'`);
        const corrected = await row.stopOutput(true);
        assert.equal(corrected.decision, "block", JSON.stringify(corrected));
        const second = await observationBundle({ action: "block", reason: String(corrected.reason) }, "0002");
        await assertToolMethodBundle(second.invocation, method);
        assert.deepEqual(second.evidence.events.map(({ observationId, exchangeSequence }) => [observationId, exchangeSequence]), [
          ["new-tool", 1], ["new-tool", 1], ["correction-tool", 2], ["correction-tool", 2],
        ]);
        assert.equal(await reviewerCount(), callsBefore + 2);
      } finally { await undo?.(); }
    }

    config = { ...config, review: { ...config.review!, evidence: { snapshotFailureFallback: true } } };
    let undoMismatchedArm: (() => Promise<void>) | undefined;
    try {
      const callsBefore = await reviewerCount();
      const row = await bind("provisional-mismatch", async (workspace) => {
        undoMismatchedArm = await breakCapture({ workspace });
      }, "unconfirmed-hook-turn");
      assert.match(String(row.armed.systemMessage ?? ""), /baseline capture failed \(untracked_too_large\)/);
      assert.doesNotMatch(String(row.armed.systemMessage ?? ""), /rest of this session/);
      row.command("actual-root-tool", "echo marker > fixture; echo ACTUAL-BOUND-TURN");
      const stopped = await row.stopOutput();
      assert.equal(stopped.decision, undefined);
      assert.match(String(stopped.systemMessage ?? ""), /without an exact native capture scope.*not reviewed/);
      assert.doesNotMatch(String(stopped.systemMessage ?? ""), /rest of this session/);
      assert.equal(await reviewerCount(), callsBefore);
      await undoMismatchedArm?.();
      undoMismatchedArm = undefined;
      assert.deepEqual(await row.startNext("healthy-next-turn"), {});
      assert.match(await execOut(row), /^refs\/pi-review-gate\/checkpoints\//m,
        "the next valid prompt takes a snapshot; the unproved turn did not latch the conversation");
    } finally { await undoMismatchedArm?.(); }

    // Terminal turns retain their public identity, but cannot latch or supply
    // observation review. A later valid prompt still takes a workspace snapshot.
    let undoTerminal: (() => Promise<void>) | undefined;
    try {
      const callsBefore = await reviewerCount();
      const row = await bind("terminal-before-stop", async (workspace) => {
        undoTerminal = await breakCapture({ workspace });
      });
      row.command("before-terminal", "echo marker > fixture; echo MUST-NOT-REVIEW-TERMINAL");
      await row.terminal();
      assert.deepEqual(await row.steer("replayed terminal prompt"), {});
      const out = await row.stopOutput();
      assert.equal(out.decision, undefined);
      assert.doesNotMatch(String(out.systemMessage ?? ""), /rest of this session/);
      assert.equal(await reviewerCount(), callsBefore);
      await undoTerminal?.();
      undoTerminal = undefined;
      await row.startNext("after-terminal");
      assert.match(await execOut(row), /^refs\/pi-review-gate\/checkpoints\//m, "the terminal Stop did not latch");
    } finally { await undoTerminal?.(); }

    // The historical workspace-only safety path is independent of observations.
    for (const identified of [true, false]) {
      const row = await bind(identified ? "terminal-historical-snapshot" : "terminal-historical-idless-snapshot");
      await writeFile(modeFile, "pass");
      row.command("historical", "echo marker > fixture; echo HISTORICAL-OBSERVATION-MUST-NOT-APPEAR");
      await row.terminal();
      const ready = await row.lease.readiness;
      assert.deepEqual(ready.tuiRootCallbackFacts?.callbackFacts()?.activity, { state: "idle", lastTurnId: row.turnId });
      const reviewed = await row.review(identified ? row.turnId : null);
      if (!identified) assert.deepEqual(unidentifiedReceipts.splice(0), [[row.id, "Stop", undefined]]);
      assert.deepEqual(reviewed.evidence.events, []);
      assert.equal(JSON.parse(await readText(join(reviewed.invocation, "metadata.json"))).evidenceMethod, "snapshot");
      assert.deepEqual(await row.stopOutput(true, false), {});
      assert.doesNotMatch(await execOut(row), /^refs\/pi-review-gate\/checkpoints\//m);
      assert.deepEqual(await row.steer("replayed after the historical window closed"), {});
      assert.doesNotMatch(await execOut(row), /^refs\/pi-review-gate\/checkpoints\//m, "a replay cannot reopen the closed window");
    }

    {
      // The provider ran T1, but the coordinator never received its prompt.
      const row = await bind("first-seen-terminal-prompt", undefined, null);
      await writeFile(modeFile, "pass");
      await row.terminal();
      const ready = await row.lease.readiness;
      assert.deepEqual(ready.tuiRootCallbackFacts?.callbackFacts()?.activity, { state: "idle", lastTurnId: row.turnId });
      assert.deepEqual(await row.prompt(row.turnId, "STALE-TERMINAL-PROMPT"), {});
      assert.doesNotMatch(await execOut(row), /^refs\/pi-review-gate\/checkpoints\//m, "the delayed prompt cannot arm a checkpoint");
      const next = "successor-after-terminal-prompt";
      assert.deepEqual(await row.startNext(next, "CURRENT-SUCCESSOR-PROMPT"), {});
      await waitFor(() => ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, next)?.aborted === false);
      row.command("successor-tool", "echo marker > fixture; echo SUCCESSOR-TOOL");
      await flush();
      const { invocation, evidence } = await row.review();
      assert.deepEqual(evidence.events.map(({ observationId, phase }) => [observationId, phase]),
        [["successor-tool", "tool_call"], ["successor-tool", "tool_result"]]);
      const request = await readText(join(invocation, "request.md"));
      assert.match(request, /CURRENT-SUCCESSOR-PROMPT/);
      assert.doesNotMatch(request, /STALE-TERMINAL-PROMPT/);
    }

    {
      const row = await bind("stale-held-boundaries");
      await writeFile(modeFile, "pass");
      row.command("older-tool", "echo marker > fixture; echo OLDER-TURN-TOOL");
      await flush();
      // Leave T1 armed without a Stop: only its observed terminal lets the
      // genuine T2 prompt replace that interval.
      const t2 = "current-turn-after-stale-boundaries";
      const ready = await row.lease.readiness;
      const callsBefore = await reviewerCount();
      assert.deepEqual(await row.startNext(t2, "CURRENT-TURN-PROMPT", async () => {
        assert.deepEqual(ready.tuiRootCallbackFacts?.callbackFacts()?.activity, { state: "idle", lastTurnId: row.turnId });
        assert.equal(ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, t2), undefined);
        assert.deepEqual(await row.prompt("older-unseen-turn", "STALE-TURN-FIRST-SEEN"), {});
        await writeFile(join(row.workspace, "index.ts"), "current workspace contents\n");
        contexts.get(row.id)!.emitRootToolActivity!(row.threadId, "commandExecution");
        assert.deepEqual(await row.stopOutput(false, false, "STALE-TURN-NO-ID-PRE-START-SUMMARY", null), {});
        assert.deepEqual(await providerHook(bootstraps.get(row.id)!, "Stop", {
          session_id: row.threadId, turn_id: unusableStopTurn, hook_event_name: "Stop", stop_hook_active: false,
          last_assistant_message: "STALE-TURN-UNUSABLE-ID-PRE-START-SUMMARY", background_tasks: [],
        }), {});
        assert.deepEqual(unidentifiedReceipts, [[row.id, "Stop", undefined], [row.id, "Stop", unusableStopTurn]],
          "both pre-start Stops reached manager admission");
        assert.equal(await reviewerCount(), callsBefore, "idle(T1) does not release T2's provisional interval");
      }), {});
      await waitFor(() => ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, t2)?.aborted === false);
      row.command("current-tool", "echo marker > fixture; echo CURRENT-TURN-TOOL");
      await flush();
      assert.deepEqual(received.filter(([rowId, , id]) => rowId === row.id && id === "current-tool"),
        [[row.id, row.threadId, "current-tool"], [row.id, row.threadId, "current-tool"]], "both T2 phases arrived before either stale hook");
      assert.deepEqual(await row.prompt(row.turnId, "STALE-TURN-PROMPT"), {});
      assert.deepEqual(await row.stopOutput(false, false, "STALE-TURN-SUMMARY", row.turnId), {});
      assert.deepEqual(await row.prompt(null, "STALE-TURN-NO-ID-PROMPT"), {});
      assert.deepEqual(await row.stopOutput(false, false, "STALE-TURN-NO-ID-SUMMARY", null), {});
      assert.deepEqual(unidentifiedReceipts, [
        [row.id, "Stop", undefined], [row.id, "Stop", unusableStopTurn],
        [row.id, "UserPromptSubmit", undefined], [row.id, "Stop", undefined],
      ], "all authenticated hooks without a usable ID reached manager admission");
      assert.equal(await reviewerCount(), callsBefore, "only the live turn can spend the pending activity");

      const out = await row.stopOutput(false, false, "CURRENT-TURN-SUMMARY");
      assert.equal(out.decision, "block", JSON.stringify(out));
      const { root: bundle, invocation, evidence } = await observationBundle({ action: "block", reason: String(out.reason) });
      const metadata = JSON.parse(await readText(join(invocation, "metadata.json")));
      assert.equal(metadata.evidenceMethod, "snapshot");
      assert.equal(metadata.exactSnapshotReviewed, true);
      assert.match(await readText(join(invocation, "patch.diff")), /^\+current workspace contents$/m);
      assert.deepEqual(evidence.events.map(({ observationId, phase }) => [observationId, phase]),
        [["older-tool", "tool_call"], ["older-tool", "tool_result"], ["current-tool", "tool_call"], ["current-tool", "tool_result"]],
        "T1 ended without its Stop, so its own pair stays owed beside T2's");
      assert.match(evidence.toolObservabilityNotes.join("\n"), /ended without a matching Stop/);
      assert.match(JSON.stringify(evidence.events), /CURRENT-TURN-TOOL/);
      assert.partialDeepStrictEqual(evidence.events, JSON.parse(await readText(join(bundle, "exchanges", "0001", "tool-events.json"))));
      assert.deepEqual(evidence.finalAssistantSummaries, ["CURRENT-TURN-SUMMARY"]);
      assert.equal(await readText(join(bundle, "exchanges", "0001", "assistant-summary.md")), "CURRENT-TURN-SUMMARY");
      const request = await readText(join(invocation, "request.md"));
      assert.match(request, /CURRENT-TURN-PROMPT/);
      assert.doesNotMatch(request, /STALE-TURN/);
      assert.equal(await reviewerCount(), callsBefore + 1);
    }

    for (const method of ["thread/start", "thread/resume", "thread/fork"] as const) {
      const row = await bind(`root-selection-${method.split("/")[1]}`, undefined, method === "thread/start" ? undefined : null);
      const ready = await row.lease.readiness;
      const bootstrap = bootstraps.get(row.id)!;
      const callsBefore = await reviewerCount();
      await writeFile(modeFile, "pass");
      await row.terminal();
      const threadId = `${row.threadId}-successor`;
      const turnId = `${row.turnId}-successor`;
      const selectSuccessor = async () => {
        rawResults[method] = { thread: { id: threadId } };
        row.rpc(4, method, method === "thread/start" ? {} : { threadId: method === "thread/resume" ? threadId : row.threadId });
        await waitFor(() => ready.tuiRootFacts?.current().candidateThreadId === threadId);
        assert.equal(ready.tuiRootFacts?.current().selection, 1);
        assert.equal(ready.tuiRootCallbackFacts?.callbackFacts(), null);
      };
      if (method === "thread/start") {
        // This historical A Stop was admitted before selection. Prove the
        // settlement fence works even before any B hook retires A's window.
        await writeFile(join(row.workspace, "index.ts"), "change pending on A\n");
        census.arm();
        const stopping = row.stopOutput(false, true, "OLD-ROOT-IN-FLIGHT-SUMMARY");
        try {
          await waitFor(() => census.held() === 1);
          await selectSuccessor();
        } finally { census.release(); }
        assert.deepEqual(await stopping, {});
        assert.equal(await reviewerCount(), callsBefore);
      } else {
        await selectSuccessor();
      }

      const armed = await providerHook(bootstrap, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit", session_id: threadId, turn_id: turnId, prompt: "SUCCESSOR-ROOT-PROMPT",
      });
      if (method === "thread/start") {
        assert.equal(armed.decision, undefined);
        assert.match(String(armed.systemMessage ?? ""), /previous conversation's automatic review window closed without reviewing its latest changes/);
      } else {
        assert.deepEqual(armed, {});
      }
      assert.equal(lastReviewScope, "provisional");
      const rejectOldHooks = async (stage: string) => {
        const receipts = reviewReceipts;
        const activityBefore = activity.length;
        assert.deepEqual(await row.prompt(row.turnId, "OLD-ROOT-PROMPT"), {});
        assert.deepEqual(await providerHook(bootstrap, "Stop", {
          hook_event_name: "Stop", session_id: row.threadId, turn_id: row.turnId, stop_hook_active: false,
          last_assistant_message: "OLD-ROOT-SUMMARY", background_tasks: [],
        }), {});
        assert.equal(reviewReceipts, receipts, `${stage}: neither authenticated A hook reached the review coordinator`);
        assert.equal(activity.length, activityBefore, `${stage}: neither hook published activity`);
        assert.equal(await reviewerCount(), callsBefore, `${stage}: neither A hook invoked a reviewer`);
      };
      await rejectOldHooks("B candidate");

      nextTestTurn.set(threadId, turnId);
      row.rpc(5, "turn/start", { threadId, input: [] });
      await waitFor(() => ready.tuiRootCallbackFacts?.reviewTurnSignal?.(threadId, turnId)?.aborted === false);
      assert.equal(ready.tuiRootFacts?.current().rootThreadId, threadId);
      const item = { type: "commandExecution", id: "successor-root-tool", source: "agent", command: "echo marker > fixture; echo SUCCESSOR-ROOT-TOOL" };
      server.broadcast("item/started", { threadId, turnId, item: { ...item, status: "inProgress" } });
      server.broadcast("item/completed", { threadId, turnId, item: { ...item, status: "completed", exitCode: 0 } });
      await flush();
      assert.deepEqual(received.filter(([id, , toolId]) => id === row.id && toolId === item.id),
        [[row.id, threadId, item.id], [row.id, threadId, item.id]], "both B phases arrived before the stale hooks");
      await writeFile(join(row.workspace, "index.ts"), "successor workspace contents\n");
      contexts.get(row.id)!.emitRootToolActivity!(threadId, "commandExecution");
      assert.deepEqual(activity.at(-1), [row.id, threadId], "only independent B activity qualifies its real Stop");
      await rejectOldHooks("B bound");

      server.broadcast("hook/started", { threadId, turnId, run: { eventName: "stop" } });
      await flush();
      const stopSuccessor = () => providerHook(bootstrap, "Stop", {
        hook_event_name: "Stop", session_id: threadId, turn_id: turnId, stop_hook_active: false,
        last_assistant_message: "SUCCESSOR-ROOT-SUMMARY", background_tasks: [],
      });
      const out = await stopSuccessor();
      assert.equal(out.decision, "block", JSON.stringify(out));
      assert.equal(exactStopSignals.get(row.id)?.aborted, false);
      const { root: bundle, invocation, evidence } = await observationBundle({ action: "block", reason: String(out.reason) });
      assert.equal(JSON.parse(await readText(join(invocation, "metadata.json"))).exactSnapshotReviewed, true);
      assert.match(await readText(join(invocation, "patch.diff")), /^\+successor workspace contents$/m);
      const request = await readText(join(invocation, "request.md"));
      assert.match(request, /SUCCESSOR-ROOT-PROMPT/);
      assert.doesNotMatch(request, /OLD-ROOT/);
      assert.deepEqual(evidence.finalAssistantSummaries, ["SUCCESSOR-ROOT-SUMMARY"]);
      assert.equal(await readText(join(bundle, "exchanges", "0001", "assistant-summary.md")), "SUCCESSOR-ROOT-SUMMARY");
      assert.deepEqual(evidence.events.map(({ observationId, phase }) => [observationId, phase]),
        [[item.id, "tool_call"], [item.id, "tool_result"]]);
      assert.partialDeepStrictEqual(evidence.events, JSON.parse(await readText(join(bundle, "exchanges", "0001", "tool-events.json"))));
      assert.match(JSON.stringify(evidence.events), /SUCCESSOR-ROOT-TOOL/);
      assert.equal(await reviewerCount(), callsBefore + 1, "B spent its already-recorded activity exactly once");

      if (method === "thread/fork") {
        // An inexact resume withdraws the binder after it proved B. A hook
        // must not fall into the legacy no-selection path upon that loss.
        server.broadcast("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
        await flush();
        rawResults["thread/resume"] = { thread: { id: threadId } };
        row.rpc(6, "thread/resume", { threadId: row.threadId });
        await waitFor(() => ready.tuiRootFacts?.current().phase === "withdrawn");
        const receipts = reviewReceipts;
        assert.deepEqual(await stopSuccessor(), {});
        assert.deepEqual(await row.prompt(row.turnId, "OLD-ROOT-WITHDRAWN-PROMPT"), {});
        assert.equal(reviewReceipts, receipts, "withdrawn proof cannot route either the last selected or a superseded thread");
      }
    }

    {
      const row = await bind("busy-before-correlation");
      await writeFile(modeFile, "pass");
      await row.terminal(); // T1 still owns an armed interval in the coordinator.
      const ready = await row.lease.readiness;
      const replyId = "fixture-busy-before-correlation";
      row.beginNextTurn(preCorrelationTurn, replyId);
      await waitFor(() => {
        const activity = ready.tuiRootCallbackFacts?.callbackFacts()?.activity;
        return activity?.state === "busy" && activity.turnId === preCorrelationTurn;
      });
      assert.equal(ready.tuiRootFacts?.current().rootTurnId, row.turnId);
      assert.equal(ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, preCorrelationTurn), undefined);

      await writeFile(join(row.workspace, "index.ts"), "successor change before correlation\n");
      const callsBefore = await reviewerCount();
      contexts.get(row.id)!.emitRootToolActivity!(row.threadId, "commandExecution");
      assert.deepEqual(await row.stopOutput(false, false, "STALE-PRE-CORRELATION-SUMMARY", row.turnId), {});
      assert.equal(await reviewerCount(), callsBefore, "the historical Stop cannot spend the successor's activity");
      assert.equal(exactStopSignals.has(row.id), false);
      assert.deepEqual(await row.prompt(preCorrelationTurn, "CURRENT-PRE-CORRELATION-PROMPT"), {});
      assert.equal(ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, preCorrelationTurn), undefined,
        "the successor's provisional prompt does not confer exact authority");

      server.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: replyId, result: { turn: { id: preCorrelationTurn } } }));
      await waitFor(() => ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, preCorrelationTurn)?.aborted === false);
      row.command("successor-after-reply", "echo marker > fixture; echo SUCCESSOR-AFTER-REPLY");
      await flush();
      const out = await row.stopOutput(false, false, "CURRENT-CORRELATED-SUMMARY");
      assert.equal(out.decision, "block", JSON.stringify(out));
      assert.equal(exactStopSignals.get(row.id)?.aborted, false);
      const { invocation, evidence } = await observationBundle({ action: "block", reason: String(out.reason) });
      assert.equal(JSON.parse(await readText(join(invocation, "metadata.json"))).exactSnapshotReviewed, true);
      assert.deepEqual(evidence.events.map(({ observationId, phase }) => [observationId, phase]),
        [["successor-after-reply", "tool_call"], ["successor-after-reply", "tool_result"]]);
      assert.deepEqual(evidence.finalAssistantSummaries, ["CURRENT-CORRELATED-SUMMARY"]);
      assert.match(await readText(join(invocation, "request.md")), /CURRENT-PRE-CORRELATION-PROMPT/);
      assert.equal(await reviewerCount(), callsBefore + 1);
    }

    const beforePendingArmCases = config;
    for (const method of ["snapshot", "tool-only"] as const) {
      config = beforePendingArmCases;
      const label = `pending-arm-superseded-${method}`;
      const row = await bind(label, undefined, null, true);
      const ready = await row.lease.readiness;
      await writeFile(modeFile, "pass");
      const publish = baselinePublish = captureHold();
      publish.arm();
      const older = row.prompt(row.turnId, "STALE-PENDING-ARM-PROMPT");
      let successor: Promise<Record<string, unknown>> | undefined;
      const replyId = `fixture-${label}`;
      try {
        await heldAtPublish(publish, older);
        row.beginNextTurn(row.turnId, 3);
        await waitFor(() => ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, row.turnId)?.aborted === false);
        await row.terminal();
        assert.deepEqual(ready.tuiRootCallbackFacts?.callbackFacts()?.activity, { state: "idle", lastTurnId: row.turnId });
        // This receipt is refused while T1's opening is pending; the same ID
        // must still be available once the provider positively names T2.
        assert.deepEqual(await within("refused prompt before the busy witness", 5_000,
          row.prompt(preCorrelationTurn, "STALE-PRE-BUSY-ATTEMPT")), {});
        assert.equal(preCorrelationPromptReceipts.delete(row.id), true);
        if (method === "tool-only") config = {
          ...config, review: { ...config.review!, evidence: { primaryToolOnly: true } },
        };
        await writeFile(join(row.workspace, "index.ts"), "successor baseline\n");
        row.beginNextTurn(preCorrelationTurn, replyId);
        await waitFor(() => {
          const activity = ready.tuiRootCallbackFacts?.callbackFacts()?.activity;
          return activity?.state === "busy" && activity.turnId === preCorrelationTurn;
        });
        assert.equal(ready.tuiRootFacts?.current().rootTurnId, row.turnId);
        assert.equal(ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, preCorrelationTurn), undefined);
        successor = row.prompt(preCorrelationTurn, "CURRENT-PENDING-ARM-SUCCESSOR");
        await waitFor(() => preCorrelationPromptReceipts.has(row.id));
      } finally {
        publish.release();
        baselinePublish = undefined;
      }
      assert.deepEqual(await Promise.all([older, successor]), [{}, {}]);
      assert.equal(ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, preCorrelationTurn), undefined);
      server.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: replyId, result: { turn: { id: preCorrelationTurn } } }));
      await waitFor(() => ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, preCorrelationTurn)?.aborted === false);
      row.command("pending-arm-successor-tool", "echo marker > fixture; echo PENDING-ARM-SUCCESSOR-TOOL");
      await flush();
      const { invocation, evidence } = await row.review();
      assert.deepEqual(evidence.events.map(({ observationId, phase }) => [observationId, phase]),
        [["pending-arm-successor-tool", "tool_call"], ["pending-arm-successor-tool", "tool_result"]]);
      const request = await readText(join(invocation, "request.md"));
      assert.match(request, /CURRENT-PENDING-ARM-SUCCESSOR/);
      assert.doesNotMatch(request, /STALE-PENDING-ARM-PROMPT|STALE-PRE-BUSY-ATTEMPT/);
      if (method === "tool-only") {
        await assertToolMethodBundle(invocation, "tool-only");
        assert.doesNotMatch(await execOut(row), /^refs\/pi-review-gate\/checkpoints\//m);
      } else {
        assert.match(await readText(join(invocation, "patch.diff")), /^-successor baseline$/m,
          "the older arm did not publish its checkpoint; the successor captured its own baseline");
      }
    }
    config = beforePendingArmCases;

    for (const [stage, gate] of [["census", census], ["comparison", comparison]] as const) {
      let undo: (() => Promise<void>) | undefined;
      try {
        const row = await bind(`scope-loss-during-${stage}`, stage === "census"
          ? async (workspace) => { undo = await breakCapture({ workspace }); } : undefined);
        const callsBefore = await reviewerCount();
        row.command("pre-stop", "echo marker > fixture; echo MUST-NOT-REVIEW-WHEN-REVOKED");
        await writeFile(join(row.workspace, "index.ts"), `pending ${stage}\n`);
        await flush();
        gate.arm();
        const stopping = row.stopOutput();
        try {
          await waitFor(() => gate.held() === 1);
          if (stage === "census") await row.terminal();
          else {
            // A terminal claim whose exact turn cannot be verified withdraws
            // observation authority even while the workspace capture awaits.
            server.broadcast("turn/completed", { threadId: row.threadId, turn: { status: "completed" } });
            await flush();
          }
        } finally { gate.release(); }
        const out = await stopping;
        assert.equal(out.decision, undefined);
        assert.doesNotMatch(String(out.systemMessage ?? ""), /rest of this session|changes requested|passed/);
        assert.equal(await reviewerCount(), callsBefore);
        if (stage === "census") {
          await undo?.();
          undo = undefined;
          await row.startNext("after-census-revocation");
          assert.match(await execOut(row), /^refs\/pi-review-gate\/checkpoints\//m, "the interrupted fallback did not latch");
        }
      } finally { await undo?.(); }
    }

    {
      const row = await bind("terminal-during-bundle-preparation");
      await writeFile(modeFile, "needs_changes");
      row.command("prior", "echo marker > fixture; echo ALREADY-AUTHORIZED-OBSERVATION");
      await flush();
      const first = await row.review();
      const snapshotArtifacts = async () => Promise.all((await walkFiles(first.root)).map(async (path) => [path, await readText(path)]));
      const prior = await snapshotArtifacts();
      const callsBefore = await reviewerCount();
      const gate = captureHold();
      gate.arm();
      let staged: string | undefined;
      const write = fs.promises.writeFile;
      const mock = t.mock.method(fs.promises, "writeFile", async (...args: Parameters<typeof write>) => {
        const path = String(args[0]);
        if (path.endsWith(join("reviews", "0002", "evidence.md")) && String(args[1]).includes("REVOKED-BUNDLE-MARKER")) {
          staged = dirname(dirname(dirname(path)));
          await gate.seam();
        }
        return await write(...args);
      });
      row.command("revoked", "echo marker > fixture; echo REVOKED-BUNDLE-MARKER");
      server.broadcast("item/started", { threadId: row.threadId, turnId: row.turnId, item: {
        type: "commandExecution", id: "revoked-open", source: "agent", command: "echo marker > fixture; echo REVOKED-OPEN-MARKER", status: "inProgress",
      } });
      await writeFile(join(row.workspace, "index.ts"), "terminal during bundle preparation\n");
      await flush();
      const stopping = row.stopOutput(true, true, "REVOKED-ASSISTANT-SUMMARY");
      try {
        await waitFor(() => gate.held() === 1);
        assert.deepEqual(gaps.splice(0), [[row.id, row.threadId, row.turnId]],
          "the intentionally unfinished item reports its open-at-cutoff gap only to the revoked turn's row");
        assert.deepEqual(await snapshotArtifacts(), prior, "preparing the next bundle does not touch prior artifacts");
        await row.terminal();
      } finally { gate.release(); }
      const out = await stopping;
      mock.mock.restore();
      assert.equal(out.decision, undefined);
      assert.equal(await reviewerCount(), callsBefore);
      assert.ok(staged && staged !== first.root && !await exists(staged), "the unpublished invocation was removed");
      assert.deepEqual(await snapshotArtifacts(), prior, "revocation did not publish an exchange, invocation, or tombstone");

      await row.startNext("fresh-after-bundle-revocation");
      await writeFile(modeFile, "pass");
      row.command("qualified", "echo marker > fixture; echo FRESH-BUNDLE-MARKER");
      await flush();
      const following = await row.stopOutput(false, true, "FRESH-ASSISTANT-SUMMARY");
      const next = await observationBundle({ action: "block", reason: String(following.reason) }, "0002");
      assert.equal(next.root, first.root);
      assert.match(JSON.stringify(next.evidence.events), /ALREADY-AUTHORIZED-OBSERVATION.*FRESH-BUNDLE-MARKER/);
      assert.doesNotMatch(JSON.stringify(next.evidence), /REVOKED-(BUNDLE|OPEN)-MARKER/);
      assert.doesNotMatch(next.evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
      assert.deepEqual(next.evidence.finalAssistantSummaries, ["I changed index.ts.", "FRESH-ASSISTANT-SUMMARY"]);
      assert.equal(await readText(join(first.root, "exchanges", "0002", "assistant-summary.md")), "FRESH-ASSISTANT-SUMMARY");
      assert.equal(await reviewerCount(), callsBefore + 1);
    }

    {
      const row = await bind("generation-loss-during-reviewer-preparation");
      const ready = await row.lease.readiness;
      const providerTurn = ready.tuiRootCallbackFacts?.reviewTurnSignal?.(row.threadId, row.turnId);
      assert.ok(providerTurn && !providerTurn.aborted);
      const callsBefore = await reviewerCount();
      const gate = captureHold();
      gate.arm();
      const makeDirectory = fs.promises.mkdtemp;
      let reviewerDir: string | undefined;
      const mock = t.mock.method(fs.promises, "mkdtemp", async (...args: Parameters<typeof makeDirectory>) => {
        const dir = await makeDirectory(...args);
        if (basename(String(args[0])) === "pi-review-gate-reviewer-") {
          reviewerDir = String(dir);
          await gate.seam();
        }
        return dir;
      });
      const undo = await breakCapture(row);
      try {
        row.command("revoked-generation", "echo marker > fixture; echo REVOKED-GENERATION-MARKER");
        await writeFile(join(row.workspace, "index.ts"), "generation-loss fallback candidate\n");
        await flush();
        const stopping = row.stopOutput();
        try {
          await waitFor(() => gate.held() === 1);
          const ownedScope = exactStopSignals.get(row.id);
          assert.ok(ownedScope && !ownedScope.aborted);
          assert.equal(instance.nativeStatusCapture(row.id)?.invalidate().accepted, true);
          assert.equal(ownedScope.aborted, true, "manager invalidation aborts the exact scope immediately");
          assert.equal(row.lease.status().phase, "ready");
          assert.equal(providerTurn.aborted, false, "only manager status ownership was revoked");
        } finally { gate.release(); }
        const out = await stopping;
        assert.equal(out.decision, undefined);
        assert.doesNotMatch(String(out.systemMessage ?? ""), /rest of this session|passed|changes requested/);
        assert.equal(await reviewerCount(), callsBefore, "revoked input never reached the reviewer");
        assert.ok(reviewerDir && !await exists(reviewerDir), "the unstarted reviewer's directory was removed");
      } finally {
        mock.mock.restore();
        await undo();
      }
      const workspaceOnly = await row.stopOutput(false, false);
      const reviewed = await observationBundle({ action: "block", reason: String(workspaceOnly.reason) });
      assert.equal(JSON.parse(await readText(join(reviewed.invocation, "metadata.json"))).evidenceMethod, "snapshot");
      assert.doesNotMatch(JSON.stringify(reviewed.evidence), /REVOKED-GENERATION-MARKER/);
      assert.deepEqual(await row.stopOutput(true, false), {});
      assert.deepEqual(await row.startNext("fresh-after-generation-revocation"), {});
      assert.match(await execOut(row), /^refs\/pi-review-gate\/checkpoints\//m, "revocation did not latch Tools only");
    }

    {
      const row = await bind("retry-failed-bundle-publication");
      await writeFile(modeFile, "needs_changes");
      row.command("prior", "echo marker > fixture; echo PRIOR-PUBLICATION-MARKER");
      await flush();
      const first = await row.review();
      const snapshotArtifacts = async () => Promise.all((await walkFiles(first.root)).map(async (path) => [path, await readText(path)]));
      const prior = await snapshotArtifacts();
      const callsBefore = await reviewerCount();
      let refusedStage: string | undefined;
      const renameSync = fs.renameSync;
      const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (refusedStage === undefined && basename(dirname(String(from))).startsWith(".pi-review-gate-native-")
          && basename(String(from)) === "manifest.json" && String(to) === join(first.root, "manifest.json")) {
          refusedStage = dirname(String(from));
          assert.ok(fs.existsSync(join(first.root, "exchanges", "0002", ".complete")));
          assert.ok(fs.existsSync(join(first.root, "reviews", "0002", "evidence.json")));
          throw new Error("fixture late manifest publication refusal");
        }
        renameSync(from, to);
      });
      row.command("pending", "echo marker > fixture; echo RETRY-PUBLICATION-MARKER");
      await writeFile(join(row.workspace, "index.ts"), "pending publication retry\n");
      await flush();
      try {
        const failed = await row.stopOutput(true);
        assert.equal(failed.decision, undefined);
        assert.match(String(failed.systemMessage ?? ""), /fixture late manifest publication refusal/);
      } finally { mock.mock.restore(); }
      assert.ok(refusedStage && !await exists(refusedStage), "rolled-back staging was removed");
      assert.deepEqual(await snapshotArtifacts(), prior, "the entire previously published bundle is unchanged");
      assert.equal(await reviewerCount(), callsBefore, "no reviewer ran against the failed publication");

      await writeFile(modeFile, "pass");
      const out = await row.stopOutput(true, false);
      const retried = await observationBundle({ action: "block", reason: String(out.reason) }, "0002");
      assert.equal(retried.root, first.root);
      assert.match(JSON.stringify(retried.evidence.events), /PRIOR-PUBLICATION-MARKER.*RETRY-PUBLICATION-MARKER/);
      assert.equal(await reviewerCount(), callsBefore + 1, "the same Stop retried without another activity signal");
    }

    {
      config = { ...config, review: { ...config.review!,
        evidence: { primaryToolOnly: false, snapshotFailureFallback: true } } };
      const row = await bind("unchanged-snapshot-with-missing-observation");
      const callsBefore = await reviewerCount();
      const comparisonsBefore = comparisonCount;
      assert.match(await execOut(row), /^refs\/pi-review-gate\/checkpoints\//m);
      const out = await row.stopOutput(false, true, "The check left no changes.");
      assert.ok(exactStopSignals.has(row.id));
      assert.ok(comparisonCount > comparisonsBefore, "the Stop compared the snapshot");
      assert.deepEqual(reviewOutcomes.get(row.id), {
        changed: false, noReviewReason: "no_initial_changes", evidenceMethod: "snapshot",
      }, "the shared core reports the settled snapshot method even without a review");
      assert.equal(await reviewerCount(), callsBefore, "no reviewer ran for the unchanged snapshot");
      assert.deepEqual(out, {}, "a successful unchanged snapshot needs no missing-tool-evidence warning");
    }

    config = { ...config, review: { ...config.review!, evidence: { primaryToolOnly: true } } };
    {
      // #754 representative native command wrapper: an unknown wrapped command
      // is quiet in Tools only even though the workspace changed and activity was
      // reported; a positive wrapped write in the next turn earns one review.
      await writeFile(modeFile, "pass");
      const callsBefore = await reviewerCount();
      const row = await bind("tools-only-wrapper");
      row.command("wrapped-unknown", "/bin/bash -lc 'fixture-update WRAPPED-UNKNOWN'");
      await writeFile(join(row.workspace, "index.ts"), "wrapped unknown delta\n");
      await flush();
      const quiet = await row.stopOutput();
      assert.ok(exactStopSignals.has(row.id), "the real hook route proved this Stop's exact capture scope");
      assert.equal(quiet.decision, undefined, JSON.stringify(quiet));
      assert.doesNotMatch(String(quiet.systemMessage ?? ""), /this turn was not reviewed|passed|changes requested|reviewer failed/,
        "an unknown wrapped command is neither reviewed nor reported as an unreviewed write");
      assert.equal(await reviewerCount(), callsBefore, "unknown effects alone authorize no Tools-only review");
      await row.startNext("tools-only-wrapper-write");
      row.command("wrapped-write", "/bin/bash -lc 'printf WRAPPED-WRITE > index.ts'");
      await flush();
      const reviewed = await row.stopOutput();
      assert.equal(reviewed.decision, "block", JSON.stringify(reviewed));
      assert.equal(await reviewerCount(), callsBefore + 1, "the positive wrapped write earned exactly one review");
      const { evidence } = await observationBundle({ action: "block", reason: String(reviewed.reason) });
      assert.ok(evidence.events.some(({ observationId, phase, candidatePaths }) =>
        observationId === "wrapped-write" && phase === "tool_call" && candidatePaths.includes("index.ts")));
    }
    {
      // #1210: the provider never completes this write item, and no activity is
      // reported. Its real started item alone earns the turn's one review.
      const callsBefore = await reviewerCount();
      const row = await bind("tools-only-lost-result");
      server.broadcast("item/started", { threadId: row.threadId, turnId: row.turnId, item: {
        type: "commandExecution", id: "lost-result", source: "agent", status: "inProgress",
        command: "/bin/bash -lc 'printf LOST-RESULT > index.ts'",
      } });
      await flush();
      const reviewed = await row.stopOutput(false, false);
      assert.equal(reviewed.decision, "block", JSON.stringify(reviewed));
      assert.equal(await reviewerCount(), callsBefore + 1);
      const { evidence } = await observationBundle({ action: "block", reason: String(reviewed.reason) });
      assert.deepEqual(evidence.events.map(({ phase, observationId }) => [phase, observationId]), [["tool_call", "lost-result"]]);
      assert.match(evidence.toolObservabilityNotes.join("\n"), /incomplete.*call or result/);
      await waitFor(() => gaps.length > 0);
      assert.deepEqual(gaps.splice(0), [[row.id, row.threadId, row.turnId]], "the relay discloses the lost result in its own scope");
    }
    await writeFile(modeFile, "needs_changes");
    for (const emptyResult of [false, true]) {
      const callsBefore = await reviewerCount();
      const activityBefore: number = activity.length;
      const row = await bind(emptyResult ? "mcp-empty-result" : "mcp-missing-outcome");
      const scope = { threadId: row.threadId, turnId: row.turnId };
      // #754: a foreign extension tool is unclassified, never a positive write,
      // even when its label collides with a read or its outcome is complete.
      const item = { id: "mcp-outcome", type: "mcpToolCall", server: "fixture", tool: emptyResult ? "read" : "lookup" };
      server.broadcast("item/started", { ...scope, item: { ...item, status: "inProgress", arguments: { query: "fixture query" } } });
      server.broadcast("item/completed", { ...scope, item: { ...item, status: "completed", error: null,
        result: emptyResult ? { content: [], structuredContent: null, _meta: null } : null } });
      await flush();
      assert.equal(activity.length, activityBefore, "the private relay publishes evidence, not activity");
      contexts.get(row.id)!.emitRootToolActivity!(row.threadId, "mcp-tool");
      assert.deepEqual(activity.slice(activityBefore), [[row.id, row.threadId]], "the independent activity reached the owning lane");
      // Tools only stays quiet for unknown effects even when the workspace changed.
      await writeFile(join(row.workspace, "index.ts"), `extension delta ${item.tool}\n`);
      const output = await row.stopOutput(false, false, "I ran one extension tool.");
      assert.ok(exactStopSignals.has(row.id), "the real hook route proved this Stop's exact capture scope");
      assert.deepEqual(mcpPhases.filter(([rowId]) => rowId === row.id), [
        [row.id, "tool_call", undefined], [row.id, "tool_result", emptyResult ? undefined : true],
      ], "both scoped phases reached the coordinator, with only the missing outcome marked partial");
      assert.equal(output.decision, undefined, JSON.stringify(output));
      assert.doesNotMatch(String(output.systemMessage ?? ""), /this turn was not reviewed|passed|changes requested|reviewer failed/,
        "an unclassified extension call is neither reviewed nor reported as an unreviewed write");
      assert.equal(await reviewerCount(), callsBefore, "activity and unclassified evidence alone authorize no Tools-only review");
    }

    await flush();
    assert.deepEqual(gaps, [], "the throwing-handler witness starts with no outstanding gaps");
    throwGap = true;
    try {
      target.command("throwing-gap", "echo consumer failure", { start: false });
      await waitFor(() => gaps.length > 0);
      await flush();
      assert.deepEqual(gaps.splice(0), [targetGap], "the throwing gap handle was exercised exactly once on its own row and turn");
    } finally { throwGap = false; }
    holding = true;
    target.command("late-item", "echo late item");
    target.command("late-gap", "echo late gap", { start: false });
    await waitFor(() => hold.length >= 3);
    await flush();
    assert.equal(hold.length, 3, "both phases and the real scoped loss reached the delay seam");
    const retired = instance.stop(target.id, { confirmed: true });
    for (const callback of hold) callback();
    assert.equal((await retired).status, "exited");
    for (const callback of hold) callback();
    holding = false;
    assert.equal(received.some(([, , id]) => id === "late-item"), false);
    assert.deepEqual(gaps, [], "retired callbacks cannot reach the old or other live lane");

    for (const mode of ["unavailable", "silent", "opted-out"] as const) {
      preparation = mode;
      const row = await launch(mode);
      assert.equal(bootstraps.has(row.id), mode !== "opted-out");
    }
    assert.deepEqual(sinkOffered, [...Array(30).fill(true), false, false, false]);
  } finally {
    try {
      await manager?.dispose();
      for (const lease of leases) assert.equal((await lease.settlement).status, "settled");
      assert.equal(ptyExits.size, 0, "synthetic PTYs settled");
      for (const dir of checkpointDirs) assert.equal(await exists(dir), false, "manager removed its lane directory");
      for (const workspace of repositories) {
        assert.doesNotMatch(await execOut({ workspace }), /^refs\/pi-review-gate\/checkpoints\//m, "manager released the fixture's pins");
      }
    } finally {
      const closed = clients.map((client) => client.readyState === WebSocket.CLOSED ? undefined : once(client, "close"));
      for (const client of clients) client.terminate();
      await Promise.all(closed);
      await server.stop();
      await broker.dispose();
      assert.equal(await exists(broker.socketPath), false);
    }
  }
});

for (const backend of ["claude", "codex"] as const) {
  for (const fallback of [true, false]) {
    for (const failurePoint of ["prompt", "settlement"] as const) {
      test(`#803: the ${backend} provider hook path delivers the snapshot-failure fallback (${fallback ? "On" : "Off"}) at the ${failurePoint}`, async () => {
        const harness = await createHarness({ backend, git: false });
        const sessionId = `session-hook-${backend}-${fallback ? "on" : "off"}-${failurePoint}`;
        let undo: (() => Promise<void>) | undefined;
        try {
          harness.config = {
            ...harness.config,
            review: { ...harness.config.review!, evidence: { snapshotFailureFallback: fallback } },
          };
          const registration = await makeReviewSource(backend, harness.coordinator);
          if (failurePoint === "prompt") undo = await breakCapture(harness);

          const prompt = await providerHook(registration.bootstrap, "UserPromptSubmit", {
            hook_event_name: "UserPromptSubmit",
            session_id: sessionId,
            prompt_id: "turn-1",
            turn_id: "turn-1",
            prompt: "add a retry to upload()",
            transcript_path: "/secret/transcript.jsonl",
          });
          assert.equal(prompt.decision, undefined, "the prompt is never blocked by the review lane");
          if (failurePoint === "prompt") {
            const promptWarning = String(prompt.systemMessage ?? "");
            if (fallback) {
              assert.match(promptWarning,
                /If this turn qualifies for review at Stop, it will use Tools only \(snapshot-failure fallback\)/,
                "the provider is told what this turn WILL be reviewed with");
              assert.match(promptWarning, /baseline capture failed \(raw_checkpoint_failed\)/, "with the bounded cause");
            } else {
              assert.match(promptWarning, /Review disabled for this turn/, "the provider is told the turn is not reviewed");
              assert.match(promptWarning, /baseline capture failed \(raw_checkpoint_failed\)/,
                "with the bounded cause, through the real hook path");
            }
          } else {
            assert.equal(prompt.systemMessage, undefined, "a healthy arm says nothing");
            assert.equal((await harness.records()).length, 1, "and armed a real checkpoint baseline");
            undo = await breakCapture(harness);
          }

          await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
          // #1210: the write's result is lost, so only its call was ever observed.
          if (backend === "claude") {
            assert.deepEqual(await providerHook(registration.bootstrap, "PostToolUse", {
              hook_event_name: "PostToolUse", session_id: sessionId, prompt_id: "turn-1", tool_use_id: "write",
              tool_name: "Write", tool_input: { file_path: "index.ts", content: "after\n" },
            }), {});
          } else {
            harness.coordinator.noteToolObservation({ ...codexFileChange(sessionId, "write", ["index.ts"], "completed"),
              turnId: "turn-1", result: undefined });
          }

          const stopOut = await providerHook(registration.bootstrap, "Stop", {
            hook_event_name: "Stop",
            session_id: sessionId,
            prompt_id: "turn-1",
            turn_id: "turn-1",
            stop_hook_active: false,
            last_assistant_message: "I changed index.ts.",
            background_tasks: [],
          });
          if (fallback) {
            assert.equal(stopOut.decision, "block", "the real fallback review's verdict reaches the provider");
            assert.match(String(stopOut.reason ?? ""), /Complete immutable pass evidence:/, "with its full transmission");
            assert.match(String(stopOut.systemMessage ?? ""), /^review gate: passed/, "and the labelled pass");
            assert.match(String(stopOut.systemMessage ?? ""), /Tools only \(snapshot-failure fallback\)/,
              "named as the basis it actually had");
            assert.equal(await harness.calls(), 1, "a real reviewer ran");
          } else {
            // The declined substitute never becomes a decision, and nothing is
            // ever reported as reviewed. At the prompt the window is disabled, so
            // its `Stop` closes quietly (the prompt already warned); at the
            // settlement this window stays open, so its own notice says the work
            // is still pending.
            assert.equal(stopOut.decision, undefined, "a declined substitute never becomes a verdict");
            assert.doesNotMatch(String(stopOut.systemMessage ?? ""), /passed/, "nothing is reported as reviewed");
            assert.equal(await harness.calls(), 0, "and no reviewer runs");
            if (failurePoint === "settlement") {
              assert.match(String(stopOut.systemMessage ?? ""), /its changes stay pending for a later Stop/,
                "the provider is told the turn was not reviewed and stays pending");
            }
          }
          registration.release();
        } finally {
          await undo?.();
          await harness.dispose();
        }
      });
    }
  }
}

for (const backend of ["claude", "codex"] as const) {
  for (const fallback of [true, false]) {
    test(`#803: a damaged baseline at settlement (${backend}, fallback ${fallback ? "On" : "Off"}) is never trusted or certified, and never loses the record`, async () => {
      const sessionId = `session-${backend}-bad-baseline-${fallback ? "on" : "off"}`;
      const harness = await createHarness({ backend, git: false });
      const wire = (event: NativeReviewRequest): NativeReviewRequest => observationCut(backend, event, "turn-1");
      try {
        harness.config = {
          ...harness.config,
          review: { ...harness.config.review!, evidence: { snapshotFailureFallback: fallback } },
        };
        await harness.coordinator.onReviewRequest(wire(ups(sessionId)), newAbortSignal().signal);
        const record = await damageBaselineRecord(harness);
        await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
        reportWrite(harness, sessionId);

        const verdict = await harness.coordinator.onReviewRequest(wire(stop(sessionId)), newAbortSignal().signal);
        // A damaged basis is never TRUSTED: the shared core re-verifies it, finds
        // it damaged, and never hands it back as the review's evidence. What the
        // setting then decides is the ordinary fallback disposition.
        assert.ok(Buffer.byteLength(verdict.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
        assert.doesNotMatch(verdict.userMessage ?? "", /^review gate: passed \((?!.*snapshot-failure fallback)/,
          "a pass is never presented without the basis that produced it");
        if (!fallback) {
          // Off: the declined substitute means no reviewer at all, nothing is
          // reported as reviewed, and the window keeps its basis for a later Stop.
          assert.equal(await harness.calls(), 0, "an unverifiable basis never reaches a reviewer");
          assert.equal(verdict.action, "allow", "and never becomes a verdict the model acts on");
          assert.doesNotMatch(verdict.userMessage ?? "", /passed/, "nothing is reported as reviewed");
          assert.match(verdict.userMessage ?? "", /Review disabled/, "the user is told the turn was not reviewed");
          assert.ok(await exists(record), "the damaged record is not deleted without ownership proof");
          assert.ok((await harness.records()).length >= 1, "the window is not silently reset onto a substitute basis");
        } else {
          // On: the damaged basis is replaced by a fresh disclosed Tools only basis,
          // so the review that runs says which basis it had and what it could not
          // see — it is never presented as the damaged snapshot's certification.
          assert.equal(await harness.calls(), 1, "the fallback the user configured reviews the turn");
          assert.match(verdict.userMessage ?? "", /^review gate: passed \(/,
            "the pass is labelled by the fallback basis it ran on");
          assert.match(verdict.userMessage ?? "", /Tools only \(snapshot-failure fallback\)/,
            "the verdict names the basis it actually had");
          assert.match(verdict.userMessage ?? "", /missing observations are not proof of no effects/,
            "and the coverage that basis lacked");
          assert.match(verdict.userMessage ?? "", /This is NOT certification of an exact workspace snapshot/,
            "and never claims the damaged snapshot as its certification");
          assert.match(verdict.userMessage ?? "", /verifying baseline failed \(raw_checkpoint_failed\)/,
            "the bounded operation/reason cause is disclosed");
        }
      } finally {
        await harness.dispose();
      }
    });
  }
}

/**
 * #803: what the reviewer is actually told on a fallback basis. The turn's own
 * recognized write makes its first assessment eligible (#1210), so the settlement
 * below is a fallback review that really runs: the bundle it writes is the evidence
 * for the contract. It holds the request, the provider's claims, the actual Tools
 * only basis and its missing coverage, and no claim of a captured workspace
 * change, which the fallback has none of.
 */
test("#803: the fallback reviewer input carries the request, the claims, and the missing coverage, never a captured change", async () => {
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    const armed = await harness.coordinator.onReviewRequest(observationCut("claude", ups("session-fallback-input", "add a retry to upload()"), "turn-1"), newAbortSignal().signal);
    assert.deepEqual(armed, { action: "allow" }, "the prompt armed a real checkpoint baseline");
    assert.equal((await harness.records()).length, 1);

    // The after-checkpoint fails from here on, and this turn has qualifying
    // activity and a verified idle writer census, so the fallback review of the
    // window's first assessment really runs.
    undo = await breakCapture(harness);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    await writeFile(join(harness.workspace, "later.ts"), "later\n", "utf8");
    reportWrite(harness, "session-fallback-input");
    const fallback = await harness.coordinator.onReviewRequest(observationCut("claude", stop("session-fallback-input", "I also added a test."), "turn-1"), newAbortSignal().signal);
    assert.equal(fallback.action, "block", "the fallback review ran and was delivered");
    assert.equal(await harness.calls(), 1, "a real reviewer invocation on the fallback basis");

    const request = await readText(join(bundleDirOf(fallback.reason!), "reviews", "0001", "request.md"));
    assert.match(request, /Review evidence method: Tools only \(snapshot-failure fallback\)/, "the actual basis, in the reviewer's own input");
    assert.match(request, /Snapshot evidence was unavailable for this assessment/, "the missing snapshot coverage");
    assert.match(request, /add a retry to upload\(\)/, "the request the reviewer is checking");
    assert.match(request, /bounded and best-effort/, "and the limits of the observed tool record");
    assert.doesNotMatch(request, /captured workspace change is the reviewed evidence/gi,
      "a fallback review is never told it has a captured workspace change");

    // The provider's claims are in the pass too, labelled as claims by the note.
    const bundleFiles = await walkFiles(join(bundleDirOf(fallback.reason!)));
    const bundleText = (await Promise.all(bundleFiles.map((file) => readText(file).catch(() => "")))).join("\n");
    assert.match(bundleText, /I also added a test\./, "the final assistant claim reaches the reviewer");
    assert.match(bundleText, /prove that the assistant's claims are complete/, "and the observed write never vouches for it");
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

/**
 * #803: the shared ephemeral-checkpoint release warning is a CLEANUP fact, and
 * the settlement that owes it can be detached — cancelled after it acquired the
 * after-checkpoint, warning as that cancelled run releases. Its `notify` notices
 * are discarded with the cancelled settlement, so the lane routes the shared
 * warning onto the coordinator's pending cleanup channel and a later deliverable
 * answer says it, without that answer's own verdict changing.
 */
test("#803: an ephemeral checkpoint release that fails beside a cancelled settlement still reaches a later reply", async () => {
  const harness = await createHarness({ git: false, reviewerDelayMs: 900 });
  try {
    await harness.coordinator.onReviewRequest(ups("session-detached-release"), newAbortSignal().signal);
    const baselineRecord = (await harness.records())[0]!;
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-detached-release", { toolName: "Write" });

    const cancelling = newAbortSignal();
    const running = harness.coordinator.onReviewRequest(stop("session-detached-release"), cancelling.signal);
    // The reviewer is launched only after the after-checkpoint was captured and
    // compared, so the settlement now owns a descriptor it will have to release.
    await waitFor(async () => (await harness.calls()) === 1, 15_000);
    const records = await harness.records();
    const after = records.find((record) => record !== baselineRecord);
    assert.ok(after !== undefined, `the settlement owns an after-checkpoint to release: ${records.join(", ")}`);
    assert.ok(await exists(baselineRecord), "and the window still holds the baseline it was compared against");
    await writeFile(after, "synthetic damaged checkpoint record\n", "utf8");
    cancelling.abort();
    assert.deepEqual(await running, { action: "allow" }, "a cancelled settlement delivers nothing");

    // The release of that damaged after-checkpoint could not complete, and the
    // cancelled reply could not have said so. The next answer that can be told
    // says it — as its own cleanup warning, not dressed up as evidence talk.
    const next = await harness.coordinator.onReviewRequest(ups("session-detached-release", "next"), newAbortSignal().signal);
    assert.match(next.userMessage ?? "", /Review checkpoint cleanup:/, "the shared cleanup warning travels to a deliverable reply");
    assert.doesNotMatch(next.userMessage ?? "", /snapshot-failure fallback|was not reviewed/,
      "and stays distinct from any fallback or evidence notice");
    assert.ok(Buffer.byteLength(next.userMessage ?? "", "utf8") <= MAX_NATIVE_REVIEW_USER_MESSAGE_BYTES);
  } finally {
    await harness.dispose();
  }
});

test("#1210: only reported activity or this turn's own recognized mutation call runs the writer census", async () => {
  const harness = await createHarness({ git: false });
  let censuses = 0;
  let state: NativeReviewBackgroundState = { state: "running", count: 2 };
  harness.background = async () => { censuses += 1; return state; };
  const turn = async (id: string, act: (id: string) => void) => {
    const send = (request: NativeReviewRequest) =>
      harness.coordinator.onReviewRequest(observationCut("claude", request, "root"), newAbortSignal().signal, true);
    await send(ups(id));
    await writeFile(join(harness.workspace, "index.ts"), `${id}\n`, "utf8");
    act(id);
    return await send(stop(id));
  };
  const callOnly = (id: string) => harness.coordinator.noteToolObservation({ ...observation(id, "root", "write", "write"), result: undefined });
  try {
    assert.deepEqual(await turn("census-quiet", () => undefined), { action: "allow" });
    assert.deepEqual(await turn("census-read", (id) => harness.coordinator.noteToolObservation(
      claudeTool(id, "read", "Read", { file_path: "index.ts" }, { type: "text", file: { filePath: "index.ts", content: "a\n" } }))),
    { action: "allow" });
    assert.equal(censuses, 0, "neither silence nor an unreported read consults the background state");

    const active = await turn("census-activity", (id) => harness.coordinator.noteToolActivity(id, { toolName: "Bash" }));
    assert.match(active.userMessage ?? "", /deferred while 2 background task\(s\) remain active/);
    const running = await turn("census-call", callOnly);
    assert.match(running.userMessage ?? "", /deferred while 2 background task\(s\) remain active/,
      "a recognized call reaches the gate with no post-tool activity note");
    state = { state: "unknown", detail: "synthetic census failure" };
    const unknown = await turn("census-unknown", callOnly);
    assert.match(unknown.userMessage ?? "", /background state could not be verified/);
    assert.equal(censuses, 3);
    assert.equal(await harness.calls(), 0, "no reviewer runs past an unverified writer");
  } finally {
    await harness.dispose();
  }
});

test("#803: a newly permitted initial fallback without a reported call never reaches a reviewer or certifies a workspace", async () => {
  const harness = await createHarness({ git: false });
  let undo: (() => Promise<void>) | undefined;
  try {
    // Background work is RUNNING here, so even a mistaken review would be one of
    // an unfinished workspace: the qualifying-call gate is what stops it, and a
    // fallback basis must not become a way around it.
    harness.background = { state: "running", count: 1 };
    undo = await breakCapture(harness);
    await harness.coordinator.onReviewRequest(ups("session-fallback-nocall"), newAbortSignal().signal);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    const verdict = await harness.coordinator.onReviewRequest(stop("session-fallback-nocall"), newAbortSignal().signal);
    assert.equal(await harness.calls(), 0, "no reviewer runs, so nothing is certified while a writer is active");
    assert.doesNotMatch(verdict.userMessage ?? "", /passed/);
    assert.deepEqual(await harness.records(), [], "and no checkpoint is captured to pretend otherwise");
  } finally {
    await undo?.();
    await harness.dispose();
  }
});

test("#803: a cancelled fallback settlement keeps its window, its basis, and the unspent activity", async () => {
  let reached = false;
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  const harness = await createHarness({
    git: false,
    observeBaselineVerification: async () => {
      reached = true;
      await hold;
    },
  });
  let undo: (() => Promise<void>) | undefined;
  try {
    await harness.coordinator.onReviewRequest(ups("session-fallback-cancel"), newAbortSignal().signal);
    const baseline = (await harness.records())[0]!;
    undo = await breakCapture(harness);
    await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
    harness.coordinator.noteToolActivity("session-fallback-cancel", { toolName: "Write" });

    const cancelling = newAbortSignal();
    const running = harness.coordinator.onReviewRequest(stop("session-fallback-cancel"), cancelling.signal);
    await waitFor(async () => reached, 10_000);
    cancelling.abort();
    releaseHold();
    assert.deepEqual(await running, { action: "allow" }, "a cancelled settlement delivers nothing");
    assert.equal(await harness.calls(), 0);
    assert.ok(await exists(baseline), "the window keeps the basis it was reviewing against");

    // The capture fault is removed, so the next `Stop` gets the review the
    // cancelled one never delivered — and it is a REAL snapshot review: one
    // reviewer invocation, a delivered pass. That is what proves the cancellation
    // spent neither the activity nor the window, on either core.
    await undo();
    undo = undefined;
    const again = await harness.coordinator.onReviewRequest(stop("session-fallback-cancel", "I changed index.ts."), newAbortSignal().signal);
    assert.equal(again.action, "block", "the unspent change earns its review at the next Stop");
    assert.match(again.userMessage ?? "", /^review gate: passed \(/, "a genuine review of the real workspace change");
    assert.equal(await harness.calls(), 1, "exactly one reviewer, and it is the retry's");
    assert.ok(await exists(baseline), "and the same window is still open with that basis");
  } finally {
    releaseHold();
    await undo?.();
    await harness.dispose();
  }
});

/**
 * #803 (shared landing pending): `noReviewReason: "snapshot_evidence_unavailable"`
 * and `evidenceFailure` are the members the sibling core change adds to
 * `ReviewRunOutput`. Until they are in this base, the sanctioned
 * `reviewOutputForTests` seam is the only way to reach this mapping from a real
 * settlement, and the mapping is what this proves: the window, its baseline, and
 * its unspent activity all survive, the disclosure names the cause the shared run
 * gave, and no `changed`/`result` reading turns the stop into a review. The
 * integrated suite drives the same mapping from the real run instead.
 */
for (const fallback of [true, false]) {
  test(`#803: a shared snapshot_evidence_unavailable stop (fallback ${fallback ? "On" : "Off"}) keeps the window and never reports a review`, async () => {
    const sessionId = `session-evidence-stop-${fallback ? "on" : "off"}`;
    const harness = await createHarness({
      git: false,
      reviewOutputForTests: (output) => {
        const stopped = { ...output, changed: false, changes: [], result: undefined } as Record<string, unknown>;
        stopped.noReviewReason = "snapshot_evidence_unavailable";
        stopped.evidenceFailure = { status: "failed", reason: "raw_checkpoint_failed", detail: "synthetic owned fixture" };
        return stopped as unknown as ReviewRunOutput;
      },
    });
    try {
      harness.config = {
        ...harness.config,
        review: { ...harness.config.review!, evidence: { snapshotFailureFallback: fallback } },
      };
      await harness.coordinator.onReviewRequest(ups(sessionId), newAbortSignal().signal);
      await writeFile(join(harness.workspace, "index.ts"), "after\n", "utf8");
      harness.coordinator.noteToolActivity(sessionId, { toolName: "Write" });

      const verdict = await harness.coordinator.onReviewRequest(stop(sessionId), newAbortSignal().signal);
      assert.equal(verdict.action, "allow", "a handled evidence stop is never delivered as a verdict");
      assert.doesNotMatch(verdict.userMessage ?? "", /passed/, "and never reported as reviewed");
      assert.match(verdict.userMessage ?? "", /snapshot could not be captured|Review disabled/, "it is disclosed");
      if (fallback) assert.match(verdict.userMessage ?? "", /raw_checkpoint_failed/, "with the cause the shared run named");
      assert.ok((await harness.records()).length >= 1, "the window and its baseline stay open for a later Stop");

      // The activity stayed unspent, so the next `Stop` still owes the change.
      const again = await harness.coordinator.onReviewRequest(stop(sessionId), newAbortSignal().signal);
      assert.equal(again.action, "allow");
      // #803: and it says so again. The once-per-conversation behavior belongs to
      // the prompt arm, where only the future can be described; a `Stop` that
      // already knows no review ran discloses that outcome every time, whatever
      // this conversation was warned at its prompt.
      assert.match(again.userMessage ?? "", /was not reviewed.*pending for a later Stop/, "the outcome and its retry boundary are restated");
      assert.match(again.userMessage ?? "", /raw_checkpoint_failed/, "with the cause the shared run gave");
      assert.ok((await harness.records()).length >= 1, "and the same window is still open with its basis");
    } finally {
      await harness.dispose();
    }
  });
}

// ---------------------------------------------------------------------------
// #1217: hosted end-to-end recovery regressions
//
// A coordinator is recreated with a different disposable checkpointAgentDir
// but the same recovery.agentDir. These fixtures use the real coordinator,
// checkpoint store, reviewer invocation, and bundles; nothing mocks recovery.
// ---------------------------------------------------------------------------

/** An existing private canonical disposable directory, separate from any workspace. */
async function makeRecoveryAgentDir(label: string): Promise<string> {
  const root = await makeRoot(`recovery-${label}`);
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { mode: 0o700 });
  if (process.platform !== "win32") await fs.promises.chmod(agentDir, 0o700);
  return await fs.promises.realpath(agentDir);
}

function withProvider(backend: "claude" | "codex", request: NativeReviewRequest): NativeReviewRequest {
  return { ...request, backend };
}

function recoverySender(harness: Harness, backend: "claude" | "codex") {
  return (request: NativeReviewRequest, turnId = "root") =>
    harness.coordinator.onReviewRequest(observationCut(backend, request, turnId), newAbortSignal().signal, true);
}

function noteRecoveryWrite(harness: Harness, backend: "claude" | "codex", sessionId: string, toolId: string, turnId = "root"): void {
  harness.coordinator.noteToolObservation(turnOf(hostedWrite(backend, sessionId, toolId), turnId));
  harness.coordinator.noteToolActivity(sessionId, { toolName: "Write" });
}

for (const backend of ["claude", "codex"] as const) {
  for (const kind of ["activity", "observation", "interruption", "existing directory", "unsafe directory"] as const) {
    test(`#1217 ${backend}: review recovery with ${kind} ${kind.endsWith("directory") ? "permissions" : "during a proof gap"}`, async (t) => {
      const id = `recovery-gap-${backend}`;
      const agentDir = await makeRecoveryAgentDir(id);
      let verified = true;
      if (kind.endsWith("directory")) {
        if (process.platform === "win32") return t.skip("POSIX directory modes");
        await mkdir(join(agentDir, "session-host"));
        await fs.promises.chmod(join(agentDir, "session-host"), kind === "existing directory" ? 0o755 : 0o777);
      }
      const harness = await createHarness({ backend, recovery: { agentDir, verified: () => verified } });
      try {
        const send = recoverySender(harness, backend);
        await harness.setMode("needs_changes");
        const armed = await send(withProvider(backend, ups(id, "keep this request")));
        if (kind === "unsafe directory") {
          assert.match(armed.userMessage ?? "", /reviewing this run only/);
          assert.deepEqual(await walkFiles(agentDir), []);
        } else assert.deepEqual(armed, { action: "allow" });
        verified = kind !== "activity" && kind !== "observation";
        if (kind === "observation") {
          noteRecoveryWrite(harness, backend, id, "during-gap");
          harness.coordinator.noteToolObservationGap(id, "root");
        } else {
          harness.coordinator.noteToolActivity(id, { toolName: "Bash" });
          await writeFile(join(harness.workspace, "index.ts"), "changed while running\n");
        }
        verified = true;
        if (kind === "interruption") {
          harness.background = async () => {
            if (await harness.calls()) verified = false;
            return { state: "idle" };
          };
        }
        const result = await send(withProvider(backend, stop(id)));
        if (kind === "interruption") {
          assert.equal(result.action, "allow");
          assert.match(result.userMessage ?? "", /interrupted; no verdict was recorded/);
          harness.background = { state: "idle" };
          verified = true;
          assert.equal((await send(withProvider(backend, stop(id)))).action, "block");
        } else {
          assert.equal(result.action, "block");
          if (kind === "observation") {
            const { evidence } = await observationBundle(result);
            assert.equal(evidence.events.filter(event => event.observationId === "during-gap").length, 2);
            assert.ok(evidence.toolObservabilityNotes.length);
          }
        }
      } finally { await harness.dispose(); }
    });
  }

  test(`#1218 ${backend}: a failed dispatch save leaves the original queued message recoverable`, async t => {
    const id = `unsent-${backend}`;
    const recovery = { agentDir: await makeRecoveryAgentDir(id), verified: (key: string) => key === id };
    const first = await createHarness({ backend, recovery, git: false });
    const save = SessionStateStore.prototype.save;
    let queued: string | undefined;
    const mock = t.mock.method(SessionStateStore.prototype, "save", async function (this: SessionStateStore, ...args: Parameters<typeof save>) {
      const pending = args[0].pendingModelDeliveries[0];
      if (pending?.status === "dispatching") return false;
      if (pending?.status === "queued") queued = pending.message;
      return save.apply(this, args);
    });
    try {
      const send = recoverySender(first, backend);
      await first.setMode("needs_changes");
      await send(ups(id, "test the change"));
      noteRecoveryWrite(first, backend, id, "write");
      await writeFile(join(first.workspace, "index.ts"), "changed\n");
      const verdict = await send(stop(id));
      assert.equal(verdict.action, "allow");
      assert.match(verdict.userMessage ?? "", /feedback was not sent/);
      assert.ok(queued);
    } finally { mock.mock.restore(); await first.dispose(); }
    const next = await createHarness({ backend, recovery, workspace: first.workspace, git: false });
    try {
      const resumed = await recoverySender(next, backend)(stop(id));
      assert.equal(resumed.reason, queued);
      assert.equal(await next.calls(), 0);
      takeNativeReviewHandoff(resumed)!("handed-off");
    } finally { await next.dispose(); }
  });

  for (const outcome of ["not-written", "handed-off", "uncertain", "crash", "other-turn", "oversized"] as const) {
    test(`#1218 ${backend}: restart after ${outcome} does not repeat a review or misroute feedback`, async t => {
      const id = `delivery-${backend}-${outcome}`;
      const recovery = { agentDir: await makeRecoveryAgentDir(id), verified: (key: string) => key === id };
      const first = await createHarness({ backend, recovery, git: false });
      let verdict: NativeReviewVerdict;
      try {
        await first.setMode(outcome === "oversized" ? "needs_changes_oversized" : "needs_changes");
        const send = recoverySender(first, backend);
        await send(ups(id, "fix coverage"));
        noteRecoveryWrite(first, backend, id, "write");
        await writeFile(join(first.workspace, "index.ts"), "change\n");
        verdict = await send(stop(id));
        assert.equal(verdict.action, "block");
        const settle = takeNativeReviewHandoff(verdict);
        assert.ok(settle);
        assert.equal(takeNativeReviewHandoff(verdict), undefined);
        if (outcome !== "crash") settle(outcome === "other-turn" || outcome === "oversized" ? "not-written" : outcome);
      } finally { await first.dispose(); }
      if (outcome === "crash") {
        // Interrupt the next hook after its pre-review sidecar publication.
        // A second restart still owes the original handoff disclosure.
        const interrupted = await createHarness({ backend, recovery, workspace: first.workspace, git: false });
        const stopSignal = newAbortSignal();
        const save = SessionStateStore.prototype.save;
        const mock = t.mock.method(SessionStateStore.prototype, "save", async function (this: SessionStateStore, ...args: Parameters<typeof save>) {
          const saved = await save.apply(this, args);
          stopSignal.abort();
          return saved;
        });
        try {
          await interrupted.coordinator.onReviewRequest(observationCut(backend, stop(id), "root"), stopSignal.signal, true);
          assert.ok(stopSignal.signal.aborted);
        } finally { mock.mock.restore(); await interrupted.dispose(); }
      }
      const next = await createHarness({ backend, recovery, workspace: first.workspace, git: false });
      try {
        const send = recoverySender(next, backend);
        const resumed = await send(outcome === "other-turn" ? ups(id, "new request") : stop(id), outcome === "other-turn" ? "new" : "root");
        if (outcome === "not-written" || outcome === "oversized") {
          assert.equal(resumed.action, "block");
          if (outcome === "oversized") {
            assert.notEqual(resumed.reason, verdict.reason);
            const path = resumed.reason?.match(/transmission at (.+?implementing-model-transmission\.md)/)?.[1];
            assert.ok(path);
            assert.ok(Buffer.byteLength(await readText(path)) > MAX_NATIVE_REVIEW_REASON_BYTES);
          } else assert.equal(resumed.reason, verdict.reason);
          takeNativeReviewHandoff(resumed)!("handed-off");
        } else {
          assert.equal(resumed.action, "allow");
          assert.equal(resumed.reason, undefined);
          if (outcome === "other-turn") assert.match(resumed.userMessage ?? "", /not sent/);
          else assert.equal(resumed.userMessage?.includes("handoff is uncertain") ?? false, outcome !== "handed-off");
        }
        assert.equal(await next.calls(), 0);
      } finally { await next.dispose(); }
    });
  }

  test(`#1217 ${backend}: verified recovery preserves request, findings, history, evidence, cycles and snapshot`, async () => {
    const sessionId = `session-recovery-${backend}`;
    const recoveryDir = await makeRecoveryAgentDir(`restart-${backend}`);
    const recovery: RecoveryOptions = {
      agentDir: recoveryDir,
      verified: (id) => id === sessionId,
    };
    let first: Harness | undefined;
    let second: Harness | undefined;
    try {
      first = await createHarness({ backend, recovery, git: false });
      first.config = { ...first.config, maxCorrectionCycles: 1 };
      await first.setMode("needs_changes");
      const sendFirst = recoverySender(first, backend);
      assert.deepEqual(await sendFirst(withProvider(backend, ups(sessionId, "ORIGINAL-RECOVERY-REQUEST"))), { action: "allow" });
      noteRecoveryWrite(first, backend, sessionId, "first-recovery-write");
      await writeFile(join(first.workspace, "index.ts"), "first recovery change\n", "utf8");
      const firstVerdict = await sendFirst(withProvider(backend, stop(sessionId, "FIRST-RECOVERY-SUMMARY")));
      assert.equal(firstVerdict.action, "block");
      assert.match(firstVerdict.userMessage ?? "", /^review gate: changes requested \(/);
      assert.match(firstVerdict.reason ?? "", /missing test/);
      takeNativeReviewHandoff(firstVerdict)!("handed-off");
      assert.equal(await first.calls(), 1);

      const workspace = first.workspace;
      const oldCheckpointAgentDir = first.agentDir;
      await first.dispose();
      first = undefined;
      await rm(oldCheckpointAgentDir, { recursive: true, force: true });

      second = await createHarness({ backend, workspace, recovery, git: false });
      second.config = { ...second.config, maxCorrectionCycles: 1 };
      await second.setMode("needs_changes");
      const sendSecond = recoverySender(second, backend);
      const resumed = await sendSecond(withProvider(backend, ups(sessionId, "RESUME-RECOVERY-REQUEST")), "next");
      assert.deepEqual(resumed, { action: "allow" });
      noteRecoveryWrite(second, backend, sessionId, "second-recovery-write", "next");
      await writeFile(join(workspace, "index.ts"), "second recovery change\n", "utf8");
      const verdict = await sendSecond(withProvider(backend, stop(sessionId, "SECOND-RECOVERY-SUMMARY")), "next");

      assert.equal(verdict.action, "block");
      assert.match(verdict.userMessage ?? "", /correction cap reached/,
        "the recovered correction cycle is preserved, so maxCorrectionCycles=1 is already spent");
      assert.equal(await second.calls(), 1, "a real reviewer ran after the restart");

      // The restored window continues its sequence: this is review 2.
      const bundle = await observationBundle(verdict, "0002");
      const request = await readText(join(bundle.invocation, "request.md"));
      assert.match(request, /ORIGINAL-RECOVERY-REQUEST/, "the original request survived");
      assert.match(request, /RESUME-RECOVERY-REQUEST/, "and the new prompt joined the same window");
      assert.match(request, /Historical prior review feedback from this same review window/);
      assert.match(request, /Review 1 \(automatic; needs_changes; feedback prepared for correction\):/);
      assert.match(request, /blocking index\.ts: missing test add coverage/, "the prior findings survived");
      assert.equal(bundle.evidence.events.filter((event) => event.observationId === "first-recovery-write").length, 2,
        "the first turn's retained evidence survived");
      assert.equal(bundle.evidence.events.filter((event) => event.observationId === "second-recovery-write").length, 2,
        "and the new turn's evidence reaches the reviewer");
      const patch = await readText(join(bundle.invocation, "patch.diff"));
      assert.match(patch, /-before/);
      assert.match(patch, /\+second recovery change/);
      assert.doesNotMatch(patch, /-first recovery change/,
        "the original pre-turn snapshot is still the comparison basis, not the first review's after-checkpoint");
    } finally {
      await first?.dispose();
      await second?.dispose();
    }
  });

  test(`#1217 ${backend}: verified recovery keeps a pending Tools only write reviewable after restart`, async () => {
    const sessionId = `session-recovery-tools-${backend}`;
    const recoveryDir = await makeRecoveryAgentDir(`tools-${backend}`);
    const recovery: RecoveryOptions = {
      agentDir: recoveryDir,
      verified: (id) => id === sessionId,
    };
    let first: Harness | undefined;
    let second: Harness | undefined;
    try {
      first = await createHarness({ backend, recovery, git: false });
      first.config = { ...first.config, review: { ...first.config.review!, evidence: { primaryToolOnly: true } } };
      await first.setMode("pass");
      const sendFirst = recoverySender(first, backend);
      assert.deepEqual(await sendFirst(withProvider(backend, ups(sessionId, "TOOLS-ONLY-PENDING-REQUEST"))), { action: "allow" });
      noteRecoveryWrite(first, backend, sessionId, "pending-tools-write");
      const workspace = first.workspace;
      const oldCheckpointAgentDir = first.agentDir;
      await first.dispose();
      first = undefined;
      await rm(oldCheckpointAgentDir, { recursive: true, force: true });

      second = await createHarness({ backend, workspace, recovery, git: false });
      second.config = { ...second.config, review: { ...second.config.review!, evidence: { primaryToolOnly: true } } };
      await second.setMode("pass");
      const sendSecond = recoverySender(second, backend);
      const verdict = await sendSecond(withProvider(backend, stop(sessionId, "TOOLS-ONLY-DONE")));

      assert.equal(verdict.action, "block", "the pending write was reviewed after the restart");
      assert.match(verdict.userMessage ?? "", /^review gate: passed/);
      assert.equal(await second.calls(), 1);
      const bundle = await observationBundle(verdict);
      await assertToolMethodBundle(bundle.invocation, "tool-only");
      assert.match(await readText(join(bundle.invocation, "request.md")), /TOOLS-ONLY-PENDING-REQUEST/);
      assert.deepEqual(
        bundle.evidence.events.map(({ observationId, phase }) => [observationId, phase]),
        [["pending-tools-write", "tool_call"], ["pending-tools-write", "tool_result"]],
        "the pending Tools only write survived the restart",
      );
    } finally {
      await first?.dispose();
      await second?.dispose();
    }
  });
}

for (const backend of ["claude", "codex"] as const) {
  test(`#1260 ${backend}: verified recovery keeps more than 200 reviewed and pending events`, async (t) => {
    const sessionId = `session-recovery-long-${backend}`;
    const recovery: RecoveryOptions = {
      agentDir: await makeRecoveryAgentDir(`long-${backend}`),
      verified: (id) => id === sessionId,
    };
    const reviewed = Array.from({ length: 125 }, (_, index) => `reviewed-${index}`);
    const pending = Array.from({ length: 125 }, (_, index) => `pending-${index}`);
    let first: Harness | undefined;
    let second: Harness | undefined;
    try {
      first = await createHarness({ backend, recovery, git: false });
      first.config = { ...first.config, review: { ...first.config.review!, evidence: { primaryToolOnly: true } } };
      await first.setMode("needs_changes");
      const sendFirst = recoverySender(first, backend);
      await sendFirst(withProvider(backend, ups(sessionId)));
      // Separate the first few writes so a full snapshot per observation
      // cannot hide behind coalescing the rest of the burst.
      const append = SessionStateStore.prototype.saveNativeDelta;
      let store: SessionStateStore | undefined;
      const spy = t.mock.method(SessionStateStore.prototype, "saveNativeDelta", function (
        this: SessionStateStore, ...args: Parameters<typeof append>
      ) {
        store = this;
        return append.apply(this, args);
      });
      let previous = "";
      for (const label of reviewed.slice(0, 4)) {
        noteRecoveryWrite(first, backend, sessionId, label);
        assert.ok(store, "the coordinator appends ordinary observations");
        await store.drain();
        const journal = await fs.promises.readFile(store.path, "utf8");
        assert.ok(journal.startsWith(previous));
        assert.ok(journal.slice(previous.length).includes(label));
        previous = journal;
      }
      spy.mock.restore();
      for (const label of reviewed.slice(4)) noteRecoveryWrite(first, backend, sessionId, label);
      const blocked = await sendFirst(withProvider(backend, stop(sessionId)));
      assert.equal(blocked.action, "block");
      takeNativeReviewHandoff(blocked)!("handed-off");
      for (const label of pending) noteRecoveryWrite(first, backend, sessionId, label);
      const { workspace, agentDir } = first;
      await first.dispose();
      first = undefined;
      await rm(agentDir, { recursive: true, force: true });

      second = await createHarness({ backend, workspace, recovery, git: false });
      second.config = { ...second.config, review: { ...second.config.review!, evidence: { primaryToolOnly: true } } };
      await second.setMode("pass");
      const verdict = await recoverySender(second, backend)({ ...withProvider(backend, stop(sessionId)), stopHookActive: true });
      const { evidence } = await observationBundle(verdict, "0002");
      const edges = (labels: readonly string[], exchange: number) => labels.flatMap((label) =>
        [["tool_call", label, exchange], ["tool_result", label, exchange]]);
      assert.deepEqual(evidence.events.map(({ phase, observationId, exchangeSequence }) => [phase, observationId, exchangeSequence]),
        [...edges(reviewed, 1), ...edges(pending, 2)]);
      assert.deepEqual(evidence.events.map(({ sequence }) => sequence), evidence.events.map((_, index) => index + 1));
      assert.equal(evidence.toolObservationsTruncated, false);
    } finally {
      await first?.dispose();
      await second?.dispose();
    }
  });
}

for (const backend of ["claude", "codex"] as const) {
  test(`#1260 ${backend}: proof-gap intake publishes the complete snapshot before restart`, async (t) => {
    const sessionId = `proof-gap-${backend}`;
    const recoveryDir = await makeRecoveryAgentDir(`proof-gap-${backend}`);
    let verified = true;
    const recovery: RecoveryOptions = { agentDir: recoveryDir, verified: () => verified };
    let first: Harness | undefined;
    try {
      first = await createHarness({ backend, recovery, git: false });
      await first.setMode("pass");
      const send = recoverySender(first, backend);
      assert.deepEqual(await send(withProvider(backend, ups(sessionId))), { action: "allow" });
      const sidecars = (await walkFiles(recoveryDir)).filter(path => path.endsWith(".pi-review-gate-state.json"));
      assert.equal(sidecars.length, 1);

      // Capture the actual full intake passed to the real store. This is the
      // live snapshot that a restart must reconstruct, not a reviewer result.
      const originalSave = SessionStateStore.prototype.save;
      let liveStore: SessionStateStore | undefined;
      let liveIntake: unknown;
      t.mock.method(SessionStateStore.prototype, "save", async function (
        this: SessionStateStore, ...args: Parameters<typeof originalSave>
      ) {
        const saved = await originalSave.apply(this, args);
        const candidate = args[3];
        if (saved && liveIntake === undefined && candidate !== undefined) {
          const serialized = JSON.stringify(candidate);
          if (serialized.includes("proof-gap call") && serialized.includes("proof-gap result")) {
            liveStore = this;
            liveIntake = JSON.parse(serialized);
          }
        }
        return saved;
      });

      const pair = observation(sessionId, "root", "proof-gap", "proof-gap");
      verified = false;
      first.coordinator.noteToolObservation({ ...pair, result: undefined });
      verified = true;
      first.coordinator.noteToolObservation({ ...pair, call: undefined });
      first.coordinator.noteToolActivity(sessionId, { toolName: "Write" });

      // No Stop or prompt intervenes: the result must force the complete
      // current snapshot rather than append a result without its call.
      await waitFor(() => liveIntake !== undefined);
      const store = liveStore;
      assert.ok(store);
      await store.drain();
      const workspace = await fs.promises.realpath(first.workspace);
      const identity = store.identity;
      const scope = { agentDir: dirname(identity.sessionFile), sessionId };
      await first.dispose();
      first = undefined;

      const restored = await new SessionStateStore(identity, undefined, applyNativeReviewIntakeDeltas)
        .restore(workspace, scope);
      assert.ok(restored);
      assert.deepEqual(restored.primaryIntake, liveIntake);
    } finally {
      await first?.dispose();
    }
  });
}

for (const backend of ["claude", "codex"] as const) {
  test(`#1217 ${backend}: verified recovery does not hand a window to a distinct session`, async () => {
    const originalSession = `session-recovery-original-${backend}`;
    const distinctSession = `session-recovery-distinct-${backend}`;
    const recoveryDir = await makeRecoveryAgentDir(`distinct-session-${backend}`);
    const recovery: RecoveryOptions = { agentDir: recoveryDir, verified: () => true };
    let first: Harness | undefined;
    let second: Harness | undefined;
    try {
      first = await createHarness({ backend, recovery, git: false });
      first.config = { ...first.config, maxCorrectionCycles: 1 };
      await first.setMode("needs_changes");
      const sendFirst = recoverySender(first, backend);
      assert.deepEqual(await sendFirst(withProvider(backend, ups(originalSession, "ORIGINAL-SESSION-REQUEST"))), { action: "allow" });
      noteRecoveryWrite(first, backend, originalSession, "original-session-write");
      await writeFile(join(first.workspace, "index.ts"), "original session change\n", "utf8");
      const blocked = await sendFirst(withProvider(backend, stop(originalSession)));
      assert.equal(blocked.action, "block");
      assert.match(blocked.reason ?? "", /missing test/);
      const workspace = first.workspace;
      const oldCheckpointAgentDir = first.agentDir;
      await first.dispose();
      first = undefined;
      await rm(oldCheckpointAgentDir, { recursive: true, force: true });

      second = await createHarness({ backend, workspace, recovery, git: false });
      second.config = { ...second.config, maxCorrectionCycles: 1 };
      await second.setMode("needs_changes");
      const sendSecond = recoverySender(second, backend);
      assert.deepEqual(await sendSecond(withProvider(backend, ups(distinctSession, "DISTINCT-SESSION-REQUEST"))), { action: "allow" });
      noteRecoveryWrite(second, backend, distinctSession, "distinct-session-write");
      await writeFile(join(workspace, "index.ts"), "distinct session change\n", "utf8");
      const verdict = await sendSecond(withProvider(backend, stop(distinctSession)));

      assert.equal(verdict.action, "block");
      assert.match(verdict.userMessage ?? "", /^review gate: changes requested \(/,
        "a fresh window has a fresh correction budget");
      assert.doesNotMatch(verdict.userMessage ?? "", /correction cap reached/);
      assert.equal(await second.calls(), 1);
      const bundle = await observationBundle(verdict);
      const request = await readText(join(bundle.invocation, "request.md"));
      assert.match(request, /DISTINCT-SESSION-REQUEST/);
      assert.doesNotMatch(request, /ORIGINAL-SESSION-REQUEST/);
      assert.doesNotMatch(request, /Historical prior review feedback/);
      assert.doesNotMatch(request, /missing test/);
      assert.equal(bundle.evidence.events.filter((event) => event.observationId === "original-session-write").length, 0);
      assert.equal(bundle.evidence.events.filter((event) => event.observationId === "distinct-session-write").length, 2);
      const patch = await readText(join(bundle.invocation, "patch.diff"));
      assert.match(patch, /-original session change/);
      assert.match(patch, /\+distinct session change/);
      assert.doesNotMatch(patch, /-before/);
    } finally {
      await first?.dispose();
      await second?.dispose();
    }
  });

  test(`#1217 ${backend}: verified recovery does not hand a window to a distinct workspace`, async () => {
    const sessionId = `session-recovery-workspace-${backend}`;
    const recoveryDir = await makeRecoveryAgentDir(`distinct-workspace-${backend}`);
    const recovery: RecoveryOptions = { agentDir: recoveryDir, verified: () => true };
    let first: Harness | undefined;
    let second: Harness | undefined;
    try {
      first = await createHarness({ backend, recovery, git: false });
      first.config = { ...first.config, maxCorrectionCycles: 1 };
      await first.setMode("needs_changes");
      const sendFirst = recoverySender(first, backend);
      assert.deepEqual(await sendFirst(withProvider(backend, ups(sessionId, "ORIGINAL-WORKSPACE-REQUEST"))), { action: "allow" });
      noteRecoveryWrite(first, backend, sessionId, "original-workspace-write");
      await writeFile(join(first.workspace, "index.ts"), "original workspace change\n", "utf8");
      const blocked = await sendFirst(withProvider(backend, stop(sessionId)));
      assert.equal(blocked.action, "block");
      const oldCheckpointAgentDir = first.agentDir;
      await first.dispose();
      first = undefined;
      await rm(oldCheckpointAgentDir, { recursive: true, force: true });

      second = await createHarness({ backend, recovery, git: false });
      second.config = { ...second.config, maxCorrectionCycles: 1 };
      await second.setMode("needs_changes");
      const sendSecond = recoverySender(second, backend);
      // No prompt in this workspace yet: the saved window belongs to another root.
      assert.deepEqual(await sendSecond(withProvider(backend, stop(sessionId)), "stray"), { action: "allow" });
      assert.equal(await second.calls(), 0, "a distinct workspace inherits no saved window");

      await writeFile(join(second.workspace, "index.ts"), "workspace two before\n", "utf8");
      assert.deepEqual(await sendSecond(withProvider(backend, ups(sessionId, "DISTINCT-WORKSPACE-REQUEST"))), { action: "allow" });
      noteRecoveryWrite(second, backend, sessionId, "distinct-workspace-write");
      await writeFile(join(second.workspace, "index.ts"), "workspace two after\n", "utf8");
      const verdict = await sendSecond(withProvider(backend, stop(sessionId)));

      assert.equal(verdict.action, "block");
      assert.match(verdict.userMessage ?? "", /^review gate: changes requested \(/,
        "the new workspace opens a fresh window with a fresh correction budget");
      assert.doesNotMatch(verdict.userMessage ?? "", /correction cap reached/);
      assert.equal(await second.calls(), 1);
      const bundle = await observationBundle(verdict);
      const request = await readText(join(bundle.invocation, "request.md"));
      assert.match(request, /DISTINCT-WORKSPACE-REQUEST/);
      assert.doesNotMatch(request, /ORIGINAL-WORKSPACE-REQUEST/);
      assert.doesNotMatch(request, /Historical prior review feedback/);
      assert.doesNotMatch(request, /missing test/);
      assert.equal(bundle.evidence.events.filter((event) => event.observationId === "original-workspace-write").length, 0);
      assert.equal(bundle.evidence.events.filter((event) => event.observationId === "distinct-workspace-write").length, 2);
      const patch = await readText(join(bundle.invocation, "patch.diff"));
      assert.match(patch, /-workspace two before/);
      assert.match(patch, /\+workspace two after/);
      assert.doesNotMatch(patch, /original workspace change/);
    } finally {
      await first?.dispose();
      await second?.dispose();
    }
  });

  test(`#1217 ${backend}: recovery ignores a saved window when verified() rejects the session`, async () => {
    const sessionId = `session-recovery-unverified-${backend}`;
    const recoveryDir = await makeRecoveryAgentDir(`unverified-${backend}`);
    const accepted: RecoveryOptions = { agentDir: recoveryDir, verified: (id) => id === sessionId };
    let first: Harness | undefined;
    let second: Harness | undefined;
    try {
      first = await createHarness({ backend, recovery: accepted, git: false });
      first.config = { ...first.config, maxCorrectionCycles: 1 };
      await first.setMode("needs_changes");
      const sendFirst = recoverySender(first, backend);
      assert.deepEqual(await sendFirst(withProvider(backend, ups(sessionId, "VERIFIED-SAVED-REQUEST"))), { action: "allow" });
      noteRecoveryWrite(first, backend, sessionId, "verified-saved-write");
      await writeFile(join(first.workspace, "index.ts"), "verified saved change\n", "utf8");
      const blocked = await sendFirst(withProvider(backend, stop(sessionId)));
      assert.equal(blocked.action, "block");
      const workspace = first.workspace;
      const oldCheckpointAgentDir = first.agentDir;
      await first.dispose();
      first = undefined;
      await rm(oldCheckpointAgentDir, { recursive: true, force: true });

      let verified = false;
      second = await createHarness({ backend, workspace, git: false, recovery: { agentDir: recoveryDir, verified: () => verified } });
      await second.setMode("needs_changes");
      const sendSecond = recoverySender(second, backend);
      for (const hook of [stop(sessionId), ups(sessionId, "UNVERIFIED-REQUEST")]) {
        const refused = await sendSecond(withProvider(backend, hook), "stray");
        assert.equal(refused.action, "allow");
        assert.match(refused.userMessage ?? "", /could not be verified/);
        assert.doesNotMatch(JSON.stringify(refused), /VERIFIED-SAVED-REQUEST|missing test/);
      }
      assert.equal(await second.calls(), 0);
      verified = true;
      await sendSecond(withProvider(backend, ups(sessionId, "VERIFIED-RESUME")), "next");
      noteRecoveryWrite(second, backend, sessionId, "verified-write", "next");
      await writeFile(join(workspace, "index.ts"), "verified next change\n", "utf8");
      const verdict = await sendSecond(withProvider(backend, stop(sessionId)), "next");
      assert.equal(verdict.action, "block");
      assert.match(verdict.userMessage ?? "", /correction cap reached/);
      const bundle = await observationBundle(verdict, "0002");
      const request = await readText(join(bundle.invocation, "request.md"));
      assert.match(request, /VERIFIED-SAVED-REQUEST/);
      assert.doesNotMatch(request, /UNVERIFIED-REQUEST/);
    } finally {
      await first?.dispose();
      await second?.dispose();
    }
  });
}

for (const backend of ["claude", "codex"] as const) {
  for (const fallback of [true, false]) {
    test(`#1217 ${backend}: recovery after a damaged saved raw checkpoint follows fallback ${fallback ? "On" : "Off"}`, async () => {
      const sessionId = `session-recovery-damaged-${backend}-${fallback ? "on" : "off"}`;
      const recoveryDir = await makeRecoveryAgentDir(`damaged-${backend}-${fallback ? "on" : "off"}`);
      const recovery: RecoveryOptions = {
        agentDir: recoveryDir,
        verified: (id) => id === sessionId,
      };
      let first: Harness | undefined;
      let second: Harness | undefined;
      try {
        first = await createHarness({ backend, recovery, git: false });
        first.config = { ...first.config, review: { ...first.config.review!, evidence: { snapshotFailureFallback: fallback } } };
        await first.setMode("pass");
        const sendFirst = (request: NativeReviewRequest, turnId = "turn-1") =>
          first!.coordinator.onReviewRequest(observationCut(backend, request, turnId), newAbortSignal().signal);
        assert.deepEqual(await sendFirst(withProvider(backend, ups(sessionId, "DAMAGED-RECOVERY-REQUEST"))), { action: "allow" });
        assert.equal((await checkpointRecords(recoveryDir)).length, 1, "the armed window owns a real raw baseline");
        const workspace = first.workspace;
        const oldCheckpointAgentDir = first.agentDir;
        await first.dispose();
        first = undefined;
        await rm(oldCheckpointAgentDir, { recursive: true, force: true });

        const savedRecords = await checkpointRecords(recoveryDir);
        assert.ok(savedRecords.length > 0,
          `expected saved raw record(s) under ${join(recoveryDir, "session-host")}`);
        for (const record of savedRecords) {
          await writeFile(record, "synthetic damaged recovery raw checkpoint\n", "utf8");
        }

        second = await createHarness({ backend, workspace, recovery, git: false });
        second.config = { ...second.config, review: { ...second.config.review!, evidence: { snapshotFailureFallback: fallback } } };
        await second.setMode("pass");
        const sendSecond = (request: NativeReviewRequest, turnId = "turn-2") =>
          second!.coordinator.onReviewRequest(observationCut(backend, request, turnId), newAbortSignal().signal);
        const resumed = await sendSecond(withProvider(backend, ups(sessionId, "DAMAGED-RECOVERY-RESUMED")), "turn-2");
        assert.equal(resumed.action, "allow");
        assert.match(resumed.userMessage ?? "", /saved checkpoint could not be verified/);
        noteRecoveryWrite(second, backend, sessionId, "damaged-recovery-write", "turn-2");
        await writeFile(join(workspace, "index.ts"), "damaged recovery change\n", "utf8");
        const verdict = await sendSecond(withProvider(backend, stop(sessionId, "DAMAGED-RECOVERY-SUMMARY")), "turn-2");

        if (fallback) {
          assert.equal(await second.calls(), 1, "fallback On reviews the pending turn on a Tools only basis");
          assert.equal(verdict.action, "block");
          assert.match(verdict.userMessage ?? "", /^review gate: passed/);
          assert.match(verdict.userMessage ?? "", /Tools only \(snapshot-failure fallback\)/);
          assert.match(verdict.userMessage ?? "", /verifying baseline failed \(raw_checkpoint_failed\)/);
          const bundle = await observationBundle(verdict);
          await assertToolMethodBundle(bundle.invocation, "tool-only-fallback");
          assert.match(await readText(join(bundle.invocation, "request.md")), /DAMAGED-RECOVERY-REQUEST/);
          assert.equal(bundle.evidence.events.filter((event) => event.observationId === "damaged-recovery-write").length, 2);
        } else {
          assert.equal(await second.calls(), 0, "fallback Off runs no reviewer");
          assert.equal(verdict.action, "allow");
          assert.doesNotMatch(verdict.userMessage ?? "", /passed/);
          assert.match(verdict.userMessage ?? "", /Review disabled/);
          assert.match(verdict.userMessage ?? "", /baseline_verification failed \(raw_checkpoint_failed\)/);
          assert.match(verdict.userMessage ?? "", /its changes stay pending for a later Stop/);
        }
      } finally {
        await first?.dispose();
        await second?.dispose();
      }
    });
  }
}
