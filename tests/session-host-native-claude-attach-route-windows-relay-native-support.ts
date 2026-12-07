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
 * exported runner with its production default reader) against real NTFS route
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
 * and credentials, and every relay child, in-process MCP relay, socket, and
 * broker it starts. One teardown per case first marks the case closing, so no
 * new fixture work starts and work that resumes afterwards stops at its next
 * fixture boundary. It then settles the clients (children, in-process relays
 * and their sockets), joins in-flight fixture setup and writes, settles the
 * brokers (including one whose listen was still pending), and removes the root
 * only after every one of them positively closed: a child's own `close` event
 * (bound at spawn, before its stdio is used), the in-process relay's settled
 * outcome plus each of its sockets' `close` events (bound where the connect
 * seam creates them), each accepted broker socket's `close` event (bound on
 * accept), and each server's close callback. Anything unconfirmed retains and
 * reports the root and fails the case without masking an earlier failure.
 *
 * Files share no state, so node:test file isolation runs them in parallel.
 * See the "Windows Claude relays read exact protected routes" step in
 * .github/workflows/session-host-alpha.yml for the full invocation.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PassThrough } from "node:stream";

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
import { runNativeMcpRelay, type NativeMcpRelayOptions, type NativeMcpRelayOutcome } from "../src/session-host/native-mcp-relay";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import { killProcessAndWait, waitForProcessClose } from "./helpers/owned-fixture-root";

const creator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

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
 */
async function storeVerdictBeneath(parent: string): Promise<string> {
  const probe = join(parent, `prg-attach-rl-probe-${randomBytes(6).toString("hex")}`);
  const made = creator.createPrivateStateDirectory(probe);
  if (made.outcome === "failed") return `probe creation failed:${made.reason ?? "?"}`;
  if (made.outcome !== "created-protected") {
    return assert.fail(`probe root ${made.outcome} (${made.reason ?? "?"}): neither adopted nor removed`);
  }
  const stateRoot = join(probe, "session-host");
  const madeState = creator.createPrivateStateDirectory(stateRoot);
  if (madeState.outcome !== "created-protected" && madeState.outcome !== "failed") {
    return assert.fail(`probe state root ${madeState.outcome} (${madeState.reason ?? "?"}): neither adopted nor removed; containing probe left in place`);
  }
  try {
    if (madeState.outcome === "failed") return `probe state root creation failed:${madeState.reason ?? "?"}`;
    const read = await readNativeClaudeAttachSeed(stateRoot, "0123456789abcdef0123456789abcdef", {}, storage());
    return read.status === "absent" ? "absent" : `${read.status}:${"reason" in read ? read.reason : "?"}`;
  } finally {
    // Only the exact directories this probe proved it created, and only while
    // empty: unexpected contents fail the cleanup instead of being deleted.
    if (madeState.outcome === "created-protected") rmdirSync(stateRoot);
    rmdirSync(probe);
    assert.equal(existsSync(probe), false, "the probe root was removed");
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

/** How the case's one owned root may be removed, decided by what the case proved it created. */
interface OwnedRoot {
  readonly path: string;
  cleanup: "empty-only" | "retain" | "recursive";
  /** Known empty fixtures inside the root, deepest first, for `empty-only` removal. */
  readonly empties: string[];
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
 * A single case's ownership: its one fixture root, the relay clients it starts
 * (children, in-process MCP relays and their sockets), its in-flight fixture
 * setup and writes, and its brokers. The constructor registers the case's only
 * teardown, so it exists before any resource does. Once teardown starts the
 * case is closing: every fixture entry point refuses new work, and fixture
 * work that resumes after an asynchronous boundary rechecks before it
 * allocates or launches anything else.
 */
export class NativeRelayCase {
  readonly #t: CaseContext;
  readonly #clients: Settle[] = [];
  readonly #servers: Settle[] = [];
  readonly #setups = new Set<Promise<unknown>>();
  #closing = false;
  #root: OwnedRoot | undefined;

  constructor(t: CaseContext) {
    this.#t = t;
    t.after(() => this.#teardown());
  }

  /** A fresh private state root beneath a proven parent, removed after the case. */
  async stateRoot(): Promise<string> {
    const root = this.#claimRoot(await this.#setup(provenParent));
    assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
    // The proven outer root is owned before the nested attempt and retained
    // while that result is unknown. The nested state root is proven before any
    // recursive teardown exists: a definite failure created nothing, so only the
    // empty owned root is removed; an existing or unverified object leaves the
    // tree untouched and reported. All removal is left to the case's teardown,
    // so the creation assertion stays the primary failure.
    const owned: OwnedRoot = { path: root, cleanup: "retain", empties: [] };
    this.#root = owned;
    const stateRoot = join(root, "session-host");
    const madeState = creator.createPrivateStateDirectory(stateRoot);
    if (madeState.outcome === "failed") owned.cleanup = "empty-only";
    assert.equal(madeState.outcome, "created-protected",
      `fixture state root ${madeState.outcome} (${madeState.reason ?? "?"}); no recursive cleanup of ${root}`);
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
    const root = this.#claimRoot(await this.#setup(provenParent));
    assert.deepEqual(creator.createPrivateStateDirectory(root), { outcome: "created-protected" });
    const operatorParent = join(root, "operator-parent");
    const owned: OwnedRoot = { path: root, cleanup: "empty-only", empties: [] };
    this.#root = owned;
    mkdirSync(operatorParent);
    owned.empties.push(operatorParent);
    broaden(operatorParent, "(OI)(CI)M");
    const stateRoot = join(operatorParent, "session-host");
    owned.cleanup = "retain";
    const madeState = creator.createPrivateStateDirectory(stateRoot);
    if (madeState.outcome === "failed") owned.cleanup = "empty-only";
    assert.equal(madeState.outcome, "created-protected",
      `fixture state root ${madeState.outcome} (${madeState.reason ?? "?"}); no recursive cleanup of ${root}`);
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
   * Runs the exported MCP relay in process. Every socket its connect seam
   * creates has its close bound at creation; teardown ends the owned input,
   * joins the relay's outcome, then destroys and joins each of those sockets.
   */
  mcpRelay(
    options: NativeMcpRelayOptions & { readonly input: PassThrough; readonly connect: (socketPath: string) => net.Socket },
  ): Promise<NativeMcpRelayOutcome> {
    this.#open();
    const sockets: OwnedSocket[] = [];
    const running = runNativeMcpRelay({
      ...options,
      connect: (socketPath) => {
        // No new dial starts once teardown has begun.
        this.#open();
        const owned = ownSocket(options.connect(socketPath));
        sockets.push(owned);
        return owned.socket;
      },
    });
    // Observes fulfillment or rejection without altering the promise the case awaits.
    const finished = running.then(() => undefined, () => undefined);
    this.#clients.push(async () => {
      if (!options.input.writableEnded) options.input.end();
      const settled = await waitForProcessClose(finished);
      // The owned sockets are destroyed and joined whether or not the relay settled.
      for (const { socket } of sockets) socket.destroy();
      const socketFailure = await socketsClosed(sockets, "in-process MCP relay");
      if (settled) return socketFailure;
      return `in-process MCP relay did not settle${socketFailure === undefined ? "" : `; ${socketFailure}`}`;
    });
    return running;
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
   * The case is marked closing before the first await. Clients settle before
   * the brokers they dial, in-flight fixture setup and writes are joined, and
   * every one of them settles before the root is touched. Unconfirmed
   * settlement retains the root and fails the case; node:test keeps an earlier
   * failure as the case's result.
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
    if (root === undefined) return;
    if (root.cleanup === "retain") {
      this.#t.diagnostic(`owned fixture root retained (unverified fixture state root): ${root.path}`);
      return;
    }
    if (root.cleanup === "recursive") {
      rmSync(root.path, { recursive: true, force: true });
    } else {
      for (const empty of root.empties) rmdirSync(empty);
      rmdirSync(root.path);
    }
    assert.equal(existsSync(root.path), false, "the owned root was removed");
    this.#t.diagnostic("owned fixture root removed");
  }
}
