/**
 * Canonical support for the native Windows proofs of the ordinary local
 * attach-route reader wired into the marked Claude relay entrypoints
 * (#911/#912), split by entrypoint into independent node:test files (#918):
 *
 *   session-host-native-claude-attach-route-windows-relay-observer-windows-native.test.ts
 *   session-host-native-claude-attach-route-windows-relay-observer-refusal-windows-native.test.ts
 *   session-host-native-claude-attach-route-windows-relay-review-windows-native.test.ts
 *   session-host-native-claude-attach-route-windows-relay-mcp-windows-native.test.ts
 *
 * and self-checked by
 * session-host-native-claude-attach-route-windows-relay-native-teardown-windows-native.test.ts.
 *
 * Every case runs the SHIPPED compiled entrypoints (or, for the MCP lane, the
 * exported runner with its production default reader, in an owned subprocess
 * of this module) against real NTFS route
 * fixtures published by the route store's own writer under the production
 * policy, and reads them through the ordinary local reader
 * (./native-claude-attach-route-windows-local-read). The only "broker" is a controlled
 * local named pipe owned by the case, which records what it is sent and
 * answers with a fixed acknowledgement or verdict: no live provider, account,
 * credential, or network is involved, and no host or launcher opt-in exists.
 * Every token is a synthetic fixture. Fixtures live under a fresh owned root
 * created private at creation, beneath the first local parent (LOCALAPPDATA,
 * else the temporary directory) where the unmodified store itself proves a
 * fresh protected probe root. Every case skips on other platforms.
 *
 * Ownership is per case: each case owns exactly one root, its own random pipes
 * and credentials, and every relay child, MCP relay subprocess, socket, and
 * broker it starts. One teardown per case first marks the case closing, so no
 * new fixture work starts and work that resumes afterwards stops at its next
 * fixture boundary. It then settles the clients (children and MCP relay
 * subprocesses), joins in-flight fixture setup and writes, settles the
 * brokers (including one whose listen was still pending), and removes the root
 * only after every one of them positively closed: a child's own `close` event
 * (bound at spawn, before its stdio is used), an MCP relay subprocess's NATURAL
 * `close` after its own settled report (never the relay's returned outcome,
 * which on Windows can precede the default reader's file-handle close), each
 * accepted broker socket's `close` event (bound on accept), and each server's
 * close callback. Anything unconfirmed retains and reports the root and fails
 * the case without masking an earlier failure. The case's scratch refusal
 * (scripts/test-scratch-refusal.cjs), registered at construction, and each
 * fixture-parent probe's own refusal stay unresolved on every such path.
 *
 * Files share no state, so node:test file isolation runs them in parallel.
 * See the "Windows Claude relays read exact protected routes" step in
 * .github/workflows/session-host-alpha.yml for the full invocation.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachSeedPath,
  readNativeClaudeAttachSeed,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../src/session-host/native-claude-attach-routing-store";
import {
  CLAUDE_ATTACH_ROUTE_ARG, runNativeMcpRelay, type NativeMcpRecoveryTimings, type NativeMcpRelayOutcome,
} from "../src/session-host/native-mcp-relay";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import { killProcessAndWait, waitForProcessClose } from "./helpers/owned-fixture-root";
import {
  assertFixtureAbsent, verifyFixtureDirectory, type FixtureDirectoryIdentity,
} from "./helpers/session-host-native-claude-attach-routing-store-windows-fixture";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};
const { signalCleanupRefusal } = createRequire(__filename)(
  resolve(__dirname, "../../scripts/test-scratch-refusal.cjs"),
) as { signalCleanupRefusal(reason?: string): () => void };

const IS_WINDOWS = process.platform === "win32";
export const native = { skip: IS_WINDOWS ? false : "native NTFS relay proof requires a Windows host; a POSIX skip is not Windows evidence" };
const PROVIDER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
export const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
export const NEXT_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
export const OBSOLETE_GENERATION = "11111111-1111-4111-8111-111111111111";
export const STATUS_INSTANCE = "22222222-3333-4444-8555-666666666666";
const MCP_INSTANCE = "11111111-2222-4333-8444-555555555555";
export const REVIEW_INSTANCE = "33333333-4444-4555-8666-777777777777";
export const SECRET_CANARY = "sk-ant-fixture-not-a-real-credential";
export const ACK = Buffer.from('{"version":1,"type":"native_hook_ack","accepted":true}\n', "utf8");
export const ALLOW = Buffer.from('{"version":1,"type":"native_review_response","action":"allow"}\n', "utf8");
export const SESSION_START = { hook_event_name: "SessionStart", session_id: "55555555-5555-4555-8555-555555555555", source: "startup" };
export const STOP_INPUT = {
  hook_event_name: "Stop", session_id: "session-root", turn_id: "turn-7", stop_hook_active: false,
  last_assistant_message: "I finished the change.", cwd: "/workspace/project",
};

export const compiled = (name: string): string => join(__dirname, "..", "src", "session-host", `${name}.js`);
const production = (): PeerStatePermissionPolicy => createPeerStatePermissionPolicy({ platform: "win32" });
const storage = (): NativeClaudeAttachStorageOptions => ({ windowsPermissions: production() });
export const ms = (value: number): string => `${Math.round(value)} ms`;
/**
 * The MCP lane's cross-process clock: on Windows `process.hrtime` reads the
 * system-wide performance counter, so the subprocess's runner-invocation stamp
 * and the parent broker's first-line stamp are directly comparable.
 */
export const mcpClockMs = (): number => Number(process.hrtime.bigint()) / 1e6;
export const pipeName = (): string => `\\\\.\\pipe\\prg-st-${randomBytes(16).toString("hex")}`;
export const token = (): string => randomBytes(32).toString("hex");

let verifiedParent: string | undefined;

/**
 * Whether the unmodified production store proves a fresh protected state root
 * beneath `parent`: a probe root this test creates private at creation, one
 * read-only store call (`absent` only after the store's complete state-root
 * fence accepted), then removal of exactly that probe root. A definite creator
 * `failed` (nothing was created) rejects only this candidate; an `existing` or
 * `created-unverified` probe path is never adopted or removed (fail closed).
 * The probe's scratch refusal is registered before its creation and resolved
 * only by that definite `failed` or the confirmed removal of exactly this probe.
 */
async function storeVerdictBeneath(parent: string): Promise<string> {
  const probe = join(parent, `prg-attach-rl-probe-${randomBytes(6).toString("hex")}`);
  const resolveProbeRefusal = signalCleanupRefusal(`relay fixture parent probe pending: ${probe}`);
  const made = creator.createPrivateStateDirectory(probe);
  if (made.outcome === "failed") {
    assertFixtureAbsent(probe);
    resolveProbeRefusal();
    return `probe creation failed:${made.reason ?? "?"}`;
  }
  if (made.outcome !== "created-protected") {
    return assert.fail(`probe root ${made.outcome} (${made.reason ?? "?"}): neither adopted nor removed`);
  }
  const probeIdentity = verifyFixtureDirectory(probe);
  const stateRoot = join(probe, "session-host");
  const madeState = creator.createPrivateStateDirectory(stateRoot);
  if (madeState.outcome !== "created-protected" && madeState.outcome !== "failed") {
    return assert.fail(`probe state root ${madeState.outcome} (${madeState.reason ?? "?"}): neither adopted nor removed; containing probe left in place`);
  }
  const stateIdentity = madeState.outcome === "created-protected" ? verifyFixtureDirectory(stateRoot) : undefined;
  try {
    if (madeState.outcome === "failed") return `probe state root creation failed:${madeState.reason ?? "?"}`;
    const read = await readNativeClaudeAttachSeed(stateRoot, "0123456789abcdef0123456789abcdef", {}, storage());
    return read.status === "absent" ? "absent" : `${read.status}:${"reason" in read ? read.reason : "?"}`;
  } finally {
    // Only the exact directories this probe proved it created (identity and
    // canonical path revalidated after the read's await), and only while empty:
    // unexpected contents or a replacement fail the cleanup instead of being
    // deleted, and only a strict no-entry lookup resolves the refusal.
    verifyFixtureDirectory(probe, probeIdentity);
    if (stateIdentity !== undefined) {
      verifyFixtureDirectory(stateRoot, stateIdentity);
      rmdirSync(stateRoot);
    }
    assertFixtureAbsent(stateRoot);
    verifyFixtureDirectory(probe, probeIdentity);
    rmdirSync(probe);
    assertFixtureAbsent(probe);
    resolveProbeRefusal();
  }
}

/**
 * The first local parent beneath which the unmodified store itself proves a
 * fresh protected state root: LOCALAPPDATA, else the temporary directory. The
 * store consults nothing above its own state root, so a candidate is admitted on
 * the store's own verdict alone. No candidate proving is a failure, never a skip.
 */
async function provenParent(): Promise<string> {
  if (verifiedParent !== undefined) return verifiedParent;
  const tried: string[] = [];
  for (const [label, candidate] of [["LOCALAPPDATA", process.env.LOCALAPPDATA], ["temporary directory", tmpdir()]] as const) {
    if (!candidate) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      continue;
    }
    const verdict = await storeVerdictBeneath(canonical);
    tried.push(`${label}: store ${verdict}`);
    if (verdict === "absent") return (verifiedParent = canonical);
  }
  return assert.fail(`the unmodified store proved a protected root beneath neither LOCALAPPDATA nor the temporary directory (${tried.join("; ")})`);
}

/** Grant a broad principal a right on one of this test's own objects. */
function broaden(target: string, grant: string): void {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is unavailable on this Windows host");
  execFileSync(join(systemRoot, "System32", "icacls.exe"), [target, "/grant", `*S-1-5-11:${grant}`],
    { stdio: "ignore", timeout: 30_000, windowsHide: true });
}

export interface Credentials {
  readonly pipe: string;
  readonly generation: string;
  readonly statusToken: string;
  readonly mcpToken: string;
  readonly reviewToken: string;
}

export function credentials(generation = GENERATION): Credentials {
  return { pipe: pipeName(), generation, statusToken: token(), mcpToken: token(), reviewToken: token() };
}

function routeInput(c: Credentials): NativeClaudeAttachRouteInput {
  return {
    workspace: "C:\\work\\project",
    slotId: "slot-1",
    providerConversationId: PROVIDER_ID,
    mcpBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, type: "native_mcp_bootstrap", socketPath: c.pipe, generation: c.generation,
      instanceId: MCP_INSTANCE, backend: "claude", token: c.mcpToken,
    },
    statusBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, socketPath: c.pipe, generation: c.generation,
      instanceId: STATUS_INSTANCE, backend: "claude", token: c.statusToken,
    },
    reviewBootstrap: {
      version: 1, socketPath: c.pipe, generation: c.generation, instanceId: REVIEW_INSTANCE, backend: "claude", token: c.reviewToken,
    },
  } as NativeClaudeAttachRouteInput;
}

async function createdSeed(stateRoot: string): Promise<NativeClaudeAttachSeed> {
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, storage());
  assert.equal(created.status, "created", JSON.stringify(created));
  if (created.status !== "created") throw new Error("unreachable");
  return created.seed;
}

async function publish(stateRoot: string, seed: NativeClaudeAttachSeed, c: Credentials, revision: number): Promise<void> {
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, seed, routeInput(c), {}, storage()), { status: "published", revision });
}

export function seedFile(stateRoot: string, seed: NativeClaudeAttachSeed): string {
  const path = nativeClaudeAttachSeedPath(stateRoot, seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

/** A controlled local pipe "broker": records every line it receives and answers each connection once. */
export interface ControlledBroker {
  readonly pipe: string;
  readonly lines: string[];
  /** When the first complete line arrived, on {@link mcpClockMs}, recorded in the data handler itself. */
  firstLineAtMs: number | undefined;
  connections: number;
  /** Destroys every accepted socket and resolves on the server's own close callback (idempotent); teardown also joins each socket's close. */
  close(): Promise<void>;
}

/** The relay child's environment: this host's system names and profile, plus values that must never be used or copied. */
export function relayEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const pick = (name: string): Record<string, string> => (process.env[name] === undefined ? {} : { [name]: process.env[name]! });
  return {
    ...pick("SystemRoot"), ...pick("SystemDrive"), ...pick("windir"), ...pick("TEMP"), ...pick("TMP"),
    ...pick("USERPROFILE"), ...pick("PATH"), ...pick("PATHEXT"),
    ANTHROPIC_API_KEY: SECRET_CANARY,
    ...extra,
  };
}

export interface ChildRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly wallMs: number;
}

export function assertQuiet(run: ChildRun, secrets: readonly string[], label: string): void {
  assert.equal(run.code, 0, `${label}: exit ${run.code}`);
  assert.equal(run.stdout, "", `${label}: an observer never writes stdout`);
  assert.equal(run.stderr, "", `${label}: an observer never writes stderr`);
  for (const secret of secrets) assert.equal(`${run.stdout}${run.stderr}`.includes(secret), false, `${label}: no secret in output`);
}


export interface CaseContext {
  after(fn: () => void | Promise<void>): void;
  diagnostic(message: string): void;
}

/** One owned resource's settlement: undefined on positive close evidence, else why it is unconfirmed. */
type Settle = () => Promise<string | undefined>;

/**
 * How the case's one owned root may be removed, decided by what the case proved
 * it created. It is recorded as `retain` before the creation is attempted;
 * `absent` only after the creator positively reported that nothing was created.
 */
interface OwnedRoot {
  readonly path: string;
  cleanup: "absent" | "empty-only" | "retain" | "recursive";
  /**
   * Every descendant the case explicitly created, in creation order (parent
   * before child), each with the identity recorded before any removal mode
   * that covers it was armed. Both removal modes revalidate all of them.
   */
  readonly directories: Array<{ readonly path: string; readonly identity: FixtureDirectoryIdentity }>;
  /** The created root's identity, recorded only after its canonical spelling was confirmed; revalidated before removal. */
  identity?: { readonly dev: bigint; readonly ino: bigint };
}

/** A socket and its own `close` event, bound where the socket is created or accepted. */
interface OwnedSocket {
  readonly socket: net.Socket;
  readonly closed: Promise<void>;
}

function ownSocket(socket: net.Socket): OwnedSocket {
  return { socket, closed: new Promise<void>((resolve) => socket.once("close", () => resolve())) };
}

/** Joins every owned socket's own close event under one existing bounded settlement wait. */
async function socketsClosed(sockets: readonly OwnedSocket[], label: string): Promise<string | undefined> {
  const open = sockets.length;
  if (open === 0) return undefined;
  return (await waitForProcessClose(Promise.all(sockets.map(({ closed }) => closed)))) ? undefined : `${label}: ${open} socket(s) not confirmed closed`;
}

/**
 * Test-only instrumentation of the MCP relay subprocess. The ordinary native
 * proof passes none; nothing here replaces the production default reader.
 */
export interface McpRelayInstrumentation {
  /**
   * Park the close of every real handle the default reader opens on the seed
   * file until {@link McpRelayRun.release}: the reader, its `open`, and its
   * reads stay the real ones; only the handle's close is delayed.
   */
  readonly parkRouteReadClose: true;
}

/** One exported-runner invocation: exactly the argv, environment, and recovery timing the case passes. */
export interface McpRelayRequest {
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /** Serializable timings only: the subprocess passes them to the runner unchanged. */
  readonly recovery: Omit<NativeMcpRecoveryTimings, "onRecovered">;
  readonly instrumentation?: McpRelayInstrumentation;
}

/** What the subprocess observed when the exported runner returned. */
export interface McpRelayResult {
  readonly outcome: NativeMcpRelayOutcome;
  /** Every endpoint the connect seam was asked to dial, in order, including dials that then failed. */
  readonly dials: readonly string[];
  /** Instrumented closes of real reader handles still parked when the runner returned. */
  readonly outstandingRouteReadCloses: number;
}

/** A running MCP relay subprocess; its settlement belongs to the case's teardown. */
export interface McpRelayRun {
  /**
   * The runner's invocation on {@link mcpClockMs}, stamped by the subprocess
   * immediately before it called the runner and reported only after that call
   * returned its promise. Rejects unless that report arrives within
   * {@link MCP_RELAY_STARTUP_MS} of the run request.
   */
  readonly started: Promise<number>;
  /** Resolves only when the subprocess's own `close` event was observed. */
  readonly closed: Promise<void>;
  /** The runner's result. Rejects if the subprocess closes first; never implies settlement. */
  readonly result: Promise<McpRelayResult>;
  /** Instrumentation only: resolves once a real reader handle's close is parked. */
  readonly parked: Promise<void>;
  /** Ends the relay's input (the in-process `input.end()`). */
  end(): void;
  /** Instrumentation only: lets every parked close proceed. */
  release(): void;
}

const MCP_RELAY_CHILD_MODE = "mcp-relay-child";

/** Bound on the subprocess's startup handshake: from the run request to its report that the runner was invoked. */
export const MCP_RELAY_STARTUP_MS = 10_000;

type McpRelayParentMessage =
  | { readonly type: "run"; readonly request: Omit<McpRelayRequest, "instrumentation"> & { readonly parkRouteReadClose: boolean } }
  | { readonly type: "end" | "teardown" | "release" };

type McpRelayChildMessage =
  | { readonly type: "started"; readonly invokedAtMs: number }
  | { readonly type: "parked" | "settled" }
  | { readonly type: "result"; readonly result: McpRelayResult }
  | { readonly type: "error"; readonly message: string };

/** IPC to a subprocess whose channel may already be gone; a lost message is decided by its close. */
function sendToChild(child: ReturnType<typeof spawn>, message: McpRelayParentMessage): void {
  if (!child.connected) return;
  try {
    child.send(message);
  } catch {
    // The channel closed concurrently; teardown judges the subprocess by its close.
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: Error) => void;
  const promise = new Promise<T>((resolveIt, rejectIt) => { resolvePromise = resolveIt; rejectPromise = rejectIt; });
  // An unused branch (for example `parked` on an uninstrumented run) must not become an unhandled rejection.
  promise.catch(() => undefined);
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

/**
 * A single case's ownership: its one fixture root, the relay clients it starts
 * (children and MCP relay subprocesses), its in-flight fixture setup and
 * writes, and its brokers. The constructor registers the case's one scratch
 * refusal (scripts/test-scratch-refusal.cjs) and then its only teardown, so
 * both exist before any resource does; only a teardown that confirmed every
 * owned resource settled and the root removed (or positively never allocated)
 * resolves that refusal. Once teardown starts the case is closing: every
 * fixture entry point refuses new work, and fixture work that resumes after an
 * asynchronous boundary rechecks before it allocates or launches anything else.
 */
export class NativeRelayCase {
  readonly #t: CaseContext;
  readonly #clients: Settle[] = [];
  readonly #servers: Settle[] = [];
  readonly #setups = new Set<Promise<unknown>>();
  readonly #resolveRefusal: () => void;
  #closing = false;
  #root: OwnedRoot | undefined;

  constructor(t: CaseContext) {
    this.#t = t;
    this.#resolveRefusal = signalCleanupRefusal("native relay case cleanup pending");
    t.after(() => this.#teardown());
  }

  /** A fresh private state root beneath a proven parent, removed after the case. */
  async stateRoot(): Promise<string> {
    const owned = this.#allocateRoot(await this.#setup(provenParent));
    const root = owned.path;
    // The proven outer root is owned before the nested attempt and retained
    // while that result is unknown. The nested state root is proven before any
    // recursive teardown exists: a definite failure created nothing, so only the
    // empty owned root is removed; an existing or unverified object leaves the
    // tree untouched and reported. All removal is left to the case's teardown,
    // so the creation assertion stays the primary failure.
    const stateRoot = join(root, "session-host");
    const madeState = creator.createPrivateStateDirectory(stateRoot);
    if (madeState.outcome === "failed") {
      // A failed nested creation must be confirmed absent before empty-only removal is armed.
      assertFixtureAbsent(stateRoot);
      owned.cleanup = "empty-only";
    }
    assert.equal(madeState.outcome, "created-protected",
      `fixture state root ${madeState.outcome} (${madeState.reason ?? "?"}); no recursive cleanup of ${root}`);
    owned.directories.push({ path: stateRoot, identity: verifyFixtureDirectory(stateRoot) });
    owned.cleanup = "recursive";
    return stateRoot;
  }

  /**
   * A fresh private state root beneath this test's own Modify-granting operator
   * parent (created and broadened by this test, never a real operator directory).
   * Teardown is gated on what this test actually proved it created: recursive
   * removal only after `created-protected`, nonrecursive removal of the known
   * empty fixtures after a definite failure, and an ambiguous outcome (`existing`
   * or `created-unverified`) leaves the subtree untouched.
   */
  async stateRootBeneathModifyParent(): Promise<string> {
    const owned = this.#allocateRoot(await this.#setup(provenParent));
    const root = owned.path;
    const operatorParent = join(root, "operator-parent");
    // Still retained (from allocation) through the operator parent's creation
    // and identity check: a failed or ambiguous mkdir, or an unconfirmed
    // directory, leaves the root and its refusal in place for inspection.
    mkdirSync(operatorParent);
    owned.directories.push({ path: operatorParent, identity: verifyFixtureDirectory(operatorParent) });
    // Only now does a known, verified empty fixture tree exist to remove.
    owned.cleanup = "empty-only";
    broaden(operatorParent, "(OI)(CI)M");
    const stateRoot = join(operatorParent, "session-host");
    owned.cleanup = "retain";
    const madeState = creator.createPrivateStateDirectory(stateRoot);
    if (madeState.outcome === "failed") {
      // A failed nested creation must be confirmed absent before empty-only removal is armed.
      assertFixtureAbsent(stateRoot);
      owned.cleanup = "empty-only";
    }
    assert.equal(madeState.outcome, "created-protected",
      `fixture state root ${madeState.outcome} (${madeState.reason ?? "?"}); no recursive cleanup of ${root}`);
    owned.directories.push({ path: stateRoot, identity: verifyFixtureDirectory(stateRoot) });
    owned.cleanup = "recursive";
    return stateRoot;
  }

  /** A fresh seed created by the store under the production policy; teardown joins it while in flight. */
  createdSeed(stateRoot: string): Promise<NativeClaudeAttachSeed> {
    return this.#setup(() => createdSeed(stateRoot));
  }

  /** The store's own route publication under the production policy; teardown joins it while in flight. */
  publish(stateRoot: string, seed: NativeClaudeAttachSeed, c: Credentials, revision: number): Promise<void> {
    return this.#setup(() => publish(stateRoot, seed, c, revision));
  }

  /** Runs one compiled entrypoint as an owned child; its close is bound at spawn, before its stdio is used. */
  runChild(args: readonly string[], env: NodeJS.ProcessEnv, stdin: unknown): Promise<ChildRun> {
    return new Promise<ChildRun>((resolve, reject) => {
      this.#open();
      const started = performance.now();
      const child = spawn(process.execPath, [...args], { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
      const closed = new Promise<number | null>((resolveClose) => child.once("close", (code) => resolveClose(code)));
      this.#clients.push(async () => {
        const settled = child.exitCode === null && child.signalCode === null
          ? await killProcessAndWait(child, closed)
          : await waitForProcessClose(closed);
        return settled ? undefined : `relay child ${child.pid ?? "unspawned"} did not close`;
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", reject);
      // A child that closes because teardown settled it is not a case result.
      void closed.then((code) => (this.#closing
        ? reject(this.#closingError())
        : resolve({ code, stdout, stderr, wallMs: performance.now() - started })));
      child.stdin.on("error", () => undefined);
      child.stdin.end(Buffer.from(JSON.stringify(stdin), "utf8"));
    });
  }

  /**
   * Runs the exported MCP relay (`runNativeMcpRelay`) with its production
   * default route reader in an owned Node subprocess of this module (see
   * {@link runMcpRelayChild}): the same argv, environment, recovery timing,
   * PassThrough stdio, and real named-pipe connect seam the in-process call
   * used, with every dial (including one that then fails) recorded where the
   * seam is invoked. The relay returning is NOT file settlement: on Windows its
   * shutdown stops waiting for an in-flight argv route read at that read's
   * deadline plus a short grace, while the reader may still hold a real handle
   * under the fixture root. Settlement is therefore the subprocess's own
   * natural close (bound at spawn, before its stdio or IPC is used), which a
   * Node process reaches only once its pending file operations, handles, and
   * sockets are gone, after its own report that its sockets and any parked
   * instrumented closes completed. A subprocess that had to be forced, exited
   * nonzero, or never reported is unconfirmed: the case fails closed and the
   * root is retained, never adopted.
   */
  mcpRelay(request: McpRelayRequest): McpRelayRun {
    this.#open();
    const child = spawn(process.execPath, [__filename, MCP_RELAY_CHILD_MODE], {
      cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true, shell: false,
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveClose) => child.once("close", (code, signal) => resolveClose({ code, signal })),
    );
    let settledReport = false;
    let childError = "";
    this.#clients.push(async () => {
      sendToChild(child, { type: "teardown" });
      if (!(await waitForProcessClose(closed))) {
        const forced = await killProcessAndWait(child, closed);
        return `MCP relay subprocess ${child.pid ?? "unspawned"} did not close naturally (${forced ? "forced" : "not closed even when forced"}); a forced exit is not settlement`;
      }
      const { code, signal } = await closed;
      if (code === 0 && signal === null && settledReport) return undefined;
      return `MCP relay subprocess ${child.pid ?? "unspawned"} closed abnormally (code ${code}, signal ${signal}, settled report ${settledReport})${childError === "" ? "" : `: ${childError}`}`;
    });
    const started = deferred<number>();
    const result = deferred<McpRelayResult>();
    const parked = deferred<void>();
    let stderr = "";
    // Both pipes exist: the spawn requested them.
    child.stdout!.resume();
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { stderr += chunk; });
    child.on("message", (message: McpRelayChildMessage) => {
      if (message.type === "started") started.resolve(message.invokedAtMs);
      else if (message.type === "parked") parked.resolve();
      else if (message.type === "result") result.resolve(message.result);
      else if (message.type === "settled") settledReport = true;
      else if (message.type === "error") childError = message.message;
    });
    const fail = (error: Error): void => { started.reject(error); result.reject(error); parked.reject(error); };
    child.once("error", fail);
    // A subprocess that closes because teardown settled it is not a case result.
    void closed.then(({ code, signal }) => fail(this.#closing
      ? this.#closingError()
      : new Error(`MCP relay subprocess closed (code ${code}, signal ${signal}) before reporting${childError === "" ? "" : `: ${childError}`}${stderr === "" ? "" : `; stderr: ${stderr}`}`)));
    sendToChild(child, {
      type: "run",
      request: { argv: request.argv, env: request.env, recovery: request.recovery, parkRouteReadClose: request.instrumentation?.parkRouteReadClose === true },
    });
    // The startup handshake is bounded; the subprocess itself stays owned by teardown either way.
    const startupTimer = setTimeout(() => started.reject(new Error(
      `MCP relay subprocess did not report invoking the runner within ${MCP_RELAY_STARTUP_MS} ms${stderr === "" ? "" : `; stderr: ${stderr}`}`,
    )), MCP_RELAY_STARTUP_MS);
    void started.promise.then(() => clearTimeout(startupTimer), () => clearTimeout(startupTimer));
    return {
      closed: closed.then(() => undefined),
      started: started.promise,
      result: result.promise,
      parked: parked.promise,
      end: () => sendToChild(child, { type: "end" }),
      release: () => sendToChild(child, { type: "release" }),
    };
  }

  /**
   * A controlled broker on `pipe`, answering every received line with `answer`
   * (or hanging up). Ownership is registered before `listen()` starts, and each
   * accepted socket's close is bound on accept.
   */
  async broker(pipe: string, answer: Buffer | "hang-up"): Promise<ControlledBroker> {
    this.#open();
    const sockets: OwnedSocket[] = [];
    let closing: Promise<void> | undefined;
    const broker: ControlledBroker = {
      pipe,
      lines: [],
      firstLineAtMs: undefined,
      connections: 0,
      close: () => closing ??= new Promise<void>((resolve, reject) => {
        for (const { socket } of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
    };
    const server = net.createServer((socket) => {
      sockets.push(ownSocket(socket));
      broker.connections += 1;
      socket.on("error", () => undefined);
      let buffered = "";
      socket.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        const newline = buffered.indexOf("\n");
        if (newline === -1) return;
        broker.firstLineAtMs ??= mcpClockMs();
        broker.lines.push(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        if (answer === "hang-up") socket.destroy();
        else socket.write(answer);
      });
    });
    let listenState: "pending" | "listening" | "failed" = "pending";
    const listening = new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(pipe, () => resolve());
    });
    listening.then(() => { listenState = "listening"; }, () => { listenState = "failed"; });
    this.#servers.push(async () => {
      await waitForProcessClose(listening);
      if (listenState === "pending") return `broker ${pipe} listen did not settle`;
      // A failed listen holds no handle and accepted nothing.
      if (listenState === "failed") return undefined;
      if (!(await waitForProcessClose(broker.close()))) return `broker ${pipe} did not close`;
      return socketsClosed(sockets, `broker ${pipe}`);
    });
    await listening;
    this.#open();
    return broker;
  }

  #closingError(): Error {
    return new Error("the native relay case is tearing down; no new fixture work starts");
  }

  /** Refuses fixture work once teardown has started. */
  #open(): void {
    if (this.#closing) throw this.#closingError();
  }

  /** Tracks one asynchronous fixture setup or write so teardown joins it, and rechecks after it settles. */
  async #setup<T>(work: () => Promise<T>): Promise<T> {
    this.#open();
    const running = work();
    this.#setups.add(running);
    let value: T;
    try {
      value = await running;
    } finally {
      this.#setups.delete(running);
    }
    this.#open();
    return value;
  }

  #claimRoot(parent: string): string {
    this.#open();
    assert.equal(this.#root, undefined, "a case owns exactly one fixture root");
    return join(parent, `prg-attach-rl-${randomBytes(6).toString("hex")}`);
  }

  /**
   * Records the case's one root as retained BEFORE its creation is attempted,
   * so an `existing` or `created-unverified` outcome is never adopted, removed,
   * or treated as clean; only a definite creator `failed` marks it `absent`.
   * The caller decides the cleanup once the root was created protected.
   */
  #allocateRoot(parent: string): OwnedRoot {
    const owned: OwnedRoot = { path: this.#claimRoot(parent), cleanup: "retain", directories: [] };
    this.#root = owned;
    const made = creator.createPrivateStateDirectory(owned.path);
    if (made.outcome === "failed") {
      assertFixtureAbsent(owned.path);
      owned.cleanup = "absent";
    }
    assert.deepEqual(made, { outcome: "created-protected" });
    // Still retained: canonical ownership is confirmed before any removal mode exists.
    assert.equal(realpathSync.native(owned.path), owned.path, "the owned root is spelled canonically");
    const created = lstatSync(owned.path, { bigint: true });
    assert.ok(created.isDirectory() && !created.isSymbolicLink(), "the owned root is a real directory");
    owned.identity = { dev: created.dev, ino: created.ino };
    return owned;
  }

  /**
   * The case is marked closing before the first await. Clients settle before
   * the brokers they dial, in-flight fixture setup and writes are joined, and
   * every one of them settles before the root is touched. Unconfirmed
   * settlement retains the root and fails the case; node:test keeps an earlier
   * failure as the case's result. The case's scratch refusal is resolved only
   * at the two clean exits: every resource confirmed settled and either no root
   * was allocated or its removal was confirmed. Every other path (unconfirmed
   * settlement, a retained root, or a removal that throws) leaves it pending.
   */
  async #teardown(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    const unconfirmed: string[] = [];
    const settleAll = async (settlers: readonly Settle[]): Promise<void> => {
      for (const settle of settlers) {
        const reason = await settle().catch((error: unknown) => `settlement threw: ${error instanceof Error ? error.message : String(error)}`);
        if (reason !== undefined) unconfirmed.push(reason);
      }
    };
    await settleAll(this.#clients);
    const setups = [...this.#setups];
    if (setups.length > 0 && !(await waitForProcessClose(Promise.allSettled(setups)))) {
      unconfirmed.push(`${setups.length} fixture setup or write operation(s) did not settle`);
    }
    await settleAll(this.#servers);
    const root = this.#root;
    if (unconfirmed.length > 0) {
      const retained = root === undefined ? "no owned root" : `owned fixture root retained: ${root.path}`;
      this.#t.diagnostic(`${retained}; unconfirmed settlement: ${unconfirmed.join("; ")}`);
      throw new Error(`owned relay resources were not confirmed settled (${unconfirmed.join("; ")}); ${retained}`);
    }
    if (root === undefined || root.cleanup === "absent") {
      this.#resolveRefusal();
      return;
    }
    if (root.cleanup === "retain") {
      this.#t.diagnostic(`owned fixture root retained (unverified fixture creation): ${root.path}`);
      return;
    }
    // Immediately before removal: the exact created root, still canonical.
    // Missing, replaced, or non-canonical is retained with the refusal pending.
    const current = lstatSync(root.path, { bigint: true, throwIfNoEntry: false });
    if (root.identity === undefined || current === undefined || !current.isDirectory() || current.isSymbolicLink()
      || current.dev !== root.identity.dev || current.ino !== root.identity.ino || realpathSync.native(root.path) !== root.path) {
      this.#t.diagnostic(`owned fixture root retained (missing, replaced, or non-canonical): ${root.path}`);
      throw new Error(`the owned relay fixture root is missing, replaced, or non-canonical; retained: ${root.path}`);
    }
    if (root.cleanup === "recursive") {
      // Every explicitly created descendant must still be the directory the
      // case created; a replacement at a known path is never deleted.
      for (const entry of root.directories) verifyFixtureDirectory(entry.path, entry.identity);
      verifyFixtureDirectory(root.path, root.identity);
      rmSync(root.path, { recursive: true, force: false });
    } else {
      for (const empty of [...root.directories].reverse()) {
        verifyFixtureDirectory(empty.path, empty.identity);
        rmdirSync(empty.path);
      }
      verifyFixtureDirectory(root.path, root.identity);
      rmdirSync(root.path);
    }
    assertFixtureAbsent(root.path);
    this.#t.diagnostic("owned fixture root removed");
    this.#resolveRefusal();
  }
}

/**
 * The MCP relay subprocess started by {@link NativeRelayCase.mcpRelay}: one
 * call of the exported `runNativeMcpRelay` with the request's argv,
 * environment, and recovery timing, PassThrough stdio, the real named-pipe
 * connect seam, and NO `readClaudeAttachRoute`, so the runner selects its
 * production default reader. It reports the runner's result, then destroys
 * and joins its own sockets, waits for any parked instrumented close to
 * complete, reports `settled`, and disconnects its IPC channel. It never calls
 * `process.exit`: the process ends only when nothing (no pending file
 * operation, handle, or socket) keeps it alive, so its natural close is the
 * positive settlement the parent waits for.
 */
function runMcpRelayChild(): void {
  const send = (message: McpRelayChildMessage): void => {
    if (!process.connected) return;
    try {
      process.send?.(message);
    } catch {
      // The parent is gone; nothing is left to report to.
    }
  };
  let input: PassThrough | undefined;
  let closing = false;
  let ran = false;
  let releaseParked!: () => void;
  const parkGate = new Promise<void>((resolveGate) => { releaseParked = resolveGate; });
  const parkedCloses: Array<Promise<void>> = [];
  let outstandingCloses = 0;

  /** Instrumentation only: the real `open` and handle; each seed handle's close waits for the release. */
  const parkSeedCloses = (seedPath: string | undefined): void => {
    const fsp = require("node:fs/promises") as { open: typeof import("node:fs/promises").open };
    const realOpen = fsp.open;
    const instrumented: typeof realOpen = async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      if (seedPath !== undefined && args[0] === seedPath) {
        const realClose = handle.close.bind(handle);
        handle.close = () => {
          outstandingCloses += 1;
          const completed = parkGate.then(realClose).finally(() => { outstandingCloses -= 1; });
          parkedCloses.push(completed.then(() => undefined, () => undefined));
          send({ type: "parked" });
          return completed;
        };
      }
      return handle;
    };
    fsp.open = instrumented;
    if (fsp.open !== instrumented) throw new Error("the default reader's open could not be instrumented");
  };

  const run = async (request: Extract<McpRelayParentMessage, { type: "run" }>["request"]): Promise<void> => {
    if (request.parkRouteReadClose) parkSeedCloses(request.argv[1]);
    input = new PassThrough();
    if (closing) input.end();
    const output = new PassThrough();
    output.resume();
    const dials: string[] = [];
    const sockets: OwnedSocket[] = [];
    const invokedAtMs = mcpClockMs();
    const running = runNativeMcpRelay({
      argv: request.argv, env: request.env, input, output, recovery: request.recovery,
      connect: (socketPath) => {
        // No new dial starts once teardown has begun.
        if (closing) throw new Error("the native relay case is tearing down; no new fixture work starts");
        dials.push(socketPath);
        const owned = ownSocket(net.createConnection({ path: socketPath }));
        sockets.push(owned);
        return owned.socket;
      },
    });
    // Reported only once the runner has been invoked (its synchronous prefix ran).
    send({ type: "started", invokedAtMs });
    const outcome = await running;
    send({ type: "result", result: { outcome, dials: [...dials], outstandingRouteReadCloses: outstandingCloses } });
    for (const { socket } of sockets) socket.destroy();
    await Promise.all(sockets.map(({ closed }) => closed));
    await Promise.all(parkedCloses);
    send({ type: "settled" });
    process.disconnect?.();
  };

  process.on("message", (message: McpRelayParentMessage) => {
    if (message.type === "run" && !ran) {
      ran = true;
      void run(message.request).catch((error: unknown) => {
        send({ type: "error", message: error instanceof Error ? error.message : String(error) });
        process.exitCode = 1;
        process.disconnect?.();
      });
    } else if (message.type === "end") {
      input?.end();
    } else if (message.type === "teardown") {
      closing = true;
      input?.end();
    } else if (message.type === "release") {
      releaseParked();
    }
  });
  // A vanished parent leaves nothing to report to: stop, release, and drain.
  process.once("disconnect", () => {
    closing = true;
    input?.end();
    releaseParked();
  });
}

/**
 * Synthetic driver for the wrapped fallback-temp regressions in
 * ./session-host-native-claude-attach-route-windows-relay-native-teardown-windows-native.test.ts,
 * run only as `node <this compiled module> wrapped-case clean|retain <sentinel> <content>`
 * beneath scripts/test-scratch.cjs with LOCALAPPDATA unset, so the proven
 * fixture parent is the wrapper's own temporary directory. It drives one real
 * case (parent probe, owned root, store seed, MCP relay subprocess, teardown)
 * and writes the synthetic sentinel into the owned root. `clean` runs an
 * ordinary relay on a routeless seed, which closes naturally; `retain` parks
 * the real reader's seed close and never releases it, so teardown must force
 * the subprocess and keep the root and the case's refusal.
 */
async function wrappedRelayCaseDriver(scenario: string | undefined, sentinel: string | undefined, content: string | undefined): Promise<void> {
  if ((scenario !== "clean" && scenario !== "retain") || !sentinel || content === undefined) {
    throw new Error("usage: wrapped-case clean|retain <sentinel> <content>");
  }
  const out = (line: string): void => { process.stdout.write(`${line}\n`); };
  const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
  const hooks: Array<() => void | Promise<void>> = [];
  const diagnostics: string[] = [];
  const relayCase = new NativeRelayCase({ after: (fn) => { hooks.push(fn); }, diagnostic: (line) => { diagnostics.push(line); } });
  const runs: McpRelayRun[] = [];
  let failed = false;
  try {
    const scratch = process.env.PI_TEST_SCRATCH_ROOT ?? "";
    const scratchIdentity = lstatSync(scratch, { bigint: true });
    out(`SCRATCH=${scratch}`);
    out(`SCRATCH_ID=${scratchIdentity.dev}:${scratchIdentity.ino}`);
    const stateRoot = await relayCase.stateRoot();
    const root = dirname(stateRoot);
    out(`ROOT=${root}`);
    writeFileSync(join(root, sentinel), content, { flag: "wx" });
    const seed = await relayCase.createdSeed(stateRoot);
    const recovery = { initialDelayMs: 5_000, maxDelayMs: 5_000, maxConsecutiveFailures: 1 };
    const argv = [CLAUDE_ATTACH_ROUTE_ARG, seedFile(stateRoot, seed)];
    if (scenario === "retain") {
      await relayCase.publish(stateRoot, seed, credentials(), 1);
      const relay = relayCase.mcpRelay({ argv, env: {}, recovery, instrumentation: { parkRouteReadClose: true } });
      runs.push(relay);
      if (!(await waitForProcessClose(relay.parked))) throw new Error("the default reader's seed close was never parked");
      relay.end();
      const { outcome, outstandingRouteReadCloses } = await relay.result;
      out(`OUTCOME=${outcome.status}`);
      out(`OUTSTANDING=${outstandingRouteReadCloses}`);
      // Never released: the parked real close keeps the subprocess from closing naturally.
    } else {
      const relay = relayCase.mcpRelay({ argv, env: {}, recovery });
      runs.push(relay);
      await relay.started;
      relay.end();
      const { outcome, dials } = await relay.result;
      out(`OUTCOME=${outcome.status}`);
      out(`DIALS=${dials.length}`);
    }
  } catch (error) {
    failed = true;
    out(`DRIVER_FAILED=${firstLine(error)}`);
  }
  try {
    await hooks[0]!();
    out("TEARDOWN=confirmed");
  } catch (error) {
    failed = true;
    out(`TEARDOWN_REFUSED=${firstLine(error)}`);
  }
  out(`DIAGNOSTICS=${JSON.stringify(diagnostics)}`);
  // Settled only when every subprocess this driver started was observed to
  // close (naturally or after a confirmed forced close); teardown has already
  // waited for each, so this is a short confirmation, not a new wait.
  let observed = 0;
  for (const run of runs) if (await waitForProcessClose(run.closed, 1_000)) observed += 1;
  out(`DESCENDANTS=${observed === runs.length ? "settled" : `unconfirmed (${runs.length - observed} of ${runs.length})`}`);
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  const mode = process.argv[2];
  if (mode === MCP_RELAY_CHILD_MODE) {
    runMcpRelayChild();
  } else if (mode === "wrapped-case") {
    void wrappedRelayCaseDriver(process.argv[3], process.argv[4], process.argv[5]).catch((error: unknown) => {
      process.stderr.write(`wrapped relay driver failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  } else {
    throw new Error(`unknown native relay support mode: ${String(mode)}`);
  }
}
