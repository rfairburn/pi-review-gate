/**
 * Shared support for the #682/#911 real Windows native MCP broker-to-relay
 * bootstrap acceptance, split into one independent node:test file per real
 * Windows case (#935):
 *
 *   session-host-native-mcp-windows-relay-claude-bootstrap-windows-native.test.ts
 *   session-host-native-mcp-windows-relay-codex-held-ready-windows-native.test.ts
 *   session-host-native-mcp-windows-relay-codex-capacity-windows-native.test.ts
 *   session-host-native-mcp-windows-relay-codex-fail-closed-windows-native.test.ts
 *
 * The portable checks of the owned relay child wrapper stay in
 * ./session-host-native-mcp-windows-relay.test.ts.
 *
 * What the Claude bootstrap case proves on an actual Windows host, with no
 * seam on the protection, transport, or relay path:
 *
 *   - launch preparation stages the one-shot bootstrap through the PRODUCTION
 *     Windows permission policy (the existing trusted DACL helper, real NTFS
 *     ACLs), under an owned fixture directory that the same policy protected;
 *   - the generated Claude server definition's exact command and argv start the
 *     genuine compiled relay as a real Node subprocess speaking MCP over its own
 *     stdio;
 *   - that relay repeats the production proof chain, consumes the bootstrap
 *     exactly once, dials the existing broker's real authenticated local named
 *     pipe, and serves authenticated tool discovery plus one harmless call that
 *     only a test endpoint records;
 *   - the same argv replayed afterwards is refused before any dial, a bootstrap
 *     whose file the policy cannot prove private is refused unread, and owned
 *     lease cleanup leaves nothing behind.
 *
 * Scope, stated honestly: this is direct relay acceptance of the shared
 * transport. No provider CLI, model, interactive Claude or Codex session, live
 * configuration, approval, host lane, or callback is involved. The owning host
 * lane's Windows gate is a separate candidate (asserted in the Claude case only
 * as a fact); nothing here arms it, and passing here is not provider-launch
 * evidence. The portable policy-seam simulations stay in
 * ./session-host-native-mcp-windows-bootstrap.test.ts. A non-Windows run skips
 * with its reason and is never Windows evidence.
 *
 * #911 (Codex startup catalog and continuity capacity): the three Codex cases
 * stage a Codex continuity bootstrap and its startup catalog through the same
 * production policy, and drive an in-process relay with no protection seam
 * over the broker's real named pipe from a synthetic stdio client. They cover
 * a held first ready, all 16 authenticated slots held, a bad credential, a
 * first-open protocol violation, and a withdrawn catalog. They are transport
 * evidence only, with the same scope limits as above.
 *
 * Secret hygiene: the token lives only in the broker, the protected bootstrap
 * file, and the relay's hello. It is never placed in argv or the child
 * environment (both are asserted), never read back into an assertion message,
 * and never logged; diagnostics carry only fixed policy reasons and paths.
 *
 * Ownership is per case and unchanged by the split: each case creates its own
 * fixture root, broker, pipes, relays, and leases, and its own teardown settles
 * and removes them. Files share no state, so node:test file isolation runs them
 * in parallel. See the "Real Windows native MCP broker-to-relay bootstrap
 * acceptance" step in .github/workflows/session-host-alpha.yml.
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { PassThrough } from "node:stream";

import { terminateProcessTree, waitForPromiseBounded } from "../src/adapters/process";
import {
  createStatusBroker,
  type NativeMcpRegistration,
  type NativeMcpStatusBroker,
} from "../src/session-host/broker";
import { scanNativeArgPositions } from "../src/session-host/native-cli-launch";
import {
  NATIVE_MCP_SERVER_NAME_PREFIX,
  prepareNativeMcpLaunch,
  type NativeMcpArtifactLease,
} from "../src/session-host/native-mcp-launch-prep";
import {
  encodeNativeMcpHello,
  isNativeMcpLocalPipeAddress,
  type NativeMcpBootstrap,
} from "../src/session-host/native-mcp-protocol";
import {
  NATIVE_MCP_BOOTSTRAP_FILE_NAME,
  NATIVE_MCP_RELAY_BOOTSTRAP_FLAG,
  NATIVE_MCP_STARTUP_CATALOG_FILE_NAME,
  runNativeMcpRelay,
  type NativeMcpRelayLane,
  type NativeMcpRelayOutcome,
  type NativeMcpRelayStartupFailure,
} from "../src/session-host/native-mcp-relay";
import type {
  NativeMcpCallToolRequest,
  NativeMcpCallToolResult,
  NativeMcpListToolsRequest,
  NativeMcpStdioCloseReason,
  NativeMcpToolDescriptor,
  NativeMcpToolEndpoint,
} from "../src/session-host/native-mcp-stdio";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import { peerStorageRefusalDetail } from "../src/session-host/network/peer-storage-diagnostics";

/**
 * The one-shot bootstrap file of an ordinary unmarked launch. Every lease these
 * cases prepare is unmarked, so it always has one; a marked (route-only) launch
 * (#912) stages no credential record at all and asserts its absence instead.
 */
export function bootstrapFileOf(lease: { readonly bootstrapFile?: string }): string {
  assert.ok(lease.bootstrapFile !== undefined, "an unmarked launch must stage a bootstrap file");
  return lease.bootstrapFile;
}

export type Json = Record<string, any>;

const IS_WINDOWS = process.platform === "win32";
/** Whole-test budget: every production proof runs the fixed system PowerShell (15 s cap each). */
const TEST_TIMEOUT_MS = 5 * 60_000;
/** Bound for one MCP reply once the relay is serving, and for each owned exit. */
export const REPLY_DEADLINE_MS = 30_000;
export const EXIT_DEADLINE_MS = 30_000;
export const BROKER_DISPOSE_DEADLINE_MS = 15_000;
const MAX_CAPTURE_BYTES = 1024 * 1024;

export const native = {
  skip: IS_WINDOWS
    ? false
    : "real Windows ACL, named-pipe, and subprocess relay acceptance requires a Windows host; a POSIX skip is not Windows evidence",
  timeout: TEST_TIMEOUT_MS,
};

export async function waitFor(predicate: () => boolean, label: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Resolves on settlement or rejects at the bound; never leaves its timer behind. */
export async function bounded<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Owned relay child: the exact command/argv from the generated definition.

/** Every closed code the relay entry may write to stderr; anything else is withheld. */
const RELAY_CLOSED_CODES: ReadonlySet<string> = new Set<NativeMcpRelayStartupFailure | NativeMcpStdioCloseReason>([
  "worker_role", "usage", "bootstrap_invalid", "unprotected", "unreachable", "refused", "timeout", "protocol", "error",
  "input_error", "input_overflow", "output_closed", "output_error", "output_overflow", "oversized_frame", "invalid_encoding",
  "response_unsendable",
]);
export const WITHHELD = "relay output withheld: it carried a bootstrap token";

/**
 * Parses one JSON text only after screening it twice: the raw text, and the
 * decoded value re-serialized, so a token hidden behind JSON escapes is still
 * caught before any assertion can print it. Never echoes the input.
 */
export function parseScreenedJson(text: string, secrets: readonly string[], source: string): Json {
  if (secrets.some((secret) => text.includes(secret))) throw new Error(WITHHELD);
  let value: Json;
  try {
    value = JSON.parse(text) as Json;
  } catch {
    throw new Error(`${source} carried a non-JSON line (content withheld)`);
  }
  const decoded = JSON.stringify(value);
  if (secrets.some((secret) => decoded.includes(secret))) throw new Error(WITHHELD);
  return value;
}

/**
 * One owned relay child. Output is screened against the supplied secrets as it
 * arrives: once any secret appears, everything captured is discarded and every
 * accessor throws a fixed message, so no assertion, parse error, or diff can
 * ever print it. Stderr is only ever reported as an allowlisted closed code.
 */
export class RelayChild {
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  #stdout = "";
  #stderr = "";
  #overflow = false;
  #tainted = false;
  readonly #secrets: readonly string[];

  constructor(command: string, args: readonly string[], env: NodeJS.ProcessEnv, secrets: readonly string[]) {
    this.#secrets = secrets.filter((secret) => secret.length > 0);
    // POSIX: its own process group, so the existing tree teardown reaches every
    // descendant; Windows uses the same helper's taskkill /T.
    this.child = spawn(command, [...args], {
      env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false, detached: process.platform !== "win32",
    });
    this.exited = new Promise((resolve) => this.child.once("close", (code, signal) => resolve({ code, signal })));
    // A spawn failure surfaces as `close` with no code; keep it from becoming an unhandled error.
    this.child.on("error", () => undefined);
    this.child.stdin!.on("error", () => undefined);
    this.child.stdout!.setEncoding("utf8");
    this.child.stderr!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => { this.#append("stdout", chunk); });
    this.child.stderr!.on("data", (chunk: string) => { this.#append("stderr", chunk); });
  }

  #append(stream: "stdout" | "stderr", chunk: string): void {
    if (this.#tainted) return;
    const current = stream === "stdout" ? this.#stdout : this.#stderr;
    if (current.length + chunk.length > MAX_CAPTURE_BYTES) {
      this.#overflow = true;
      return;
    }
    const next = current + chunk;
    // The whole accumulated stream is checked, so a secret split across chunks is still caught.
    if (this.#secrets.some((secret) => next.includes(secret))) {
      this.#tainted = true;
      this.#stdout = "";
      this.#stderr = "";
      return;
    }
    if (stream === "stdout") this.#stdout = next;
    else this.#stderr = next;
  }

  #clean(): void {
    if (this.#tainted) throw new Error(WITHHELD);
    if (this.#overflow) throw new Error("relay output exceeded the capture bound (content withheld)");
  }

  get settled(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  /** Screened stdout length; content is only exposed as parsed frames. */
  get stdoutLength(): number {
    this.#clean();
    return this.#stdout.length;
  }

  /**
   * The relay's single closed code, `""` for empty stderr, or a fixed
   * placeholder for anything that is not exactly one allowlisted code line.
   */
  closedCode(): string {
    this.#clean();
    if (this.#stderr.length === 0) return "";
    const match = /^pi-review-gate native MCP relay: ([a-z_]+)\n$/u.exec(this.#stderr);
    return match !== null && RELAY_CLOSED_CODES.has(match[1]!) ? match[1]! : "<unrecognized stderr withheld>";
  }

  /** Complete newline-terminated frames only; a trailing partial line waits for more bytes. */
  frames(): Json[] {
    this.#clean();
    return this.#stdout.split("\n").slice(0, -1).filter((line) => line.length > 0)
      .map((line) => parseScreenedJson(line, this.#secrets, "relay stdout"));
  }

  send(message: Json): void {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  async response(id: number, timeoutMs: number): Promise<Json> {
    await waitFor(() => this.settled || this.frames().some((frame) => frame.id === id), `relay response ${id}`, timeoutMs);
    const frame = this.frames().find((candidate) => candidate.id === id);
    if (frame === undefined) throw new Error(`the relay exited before response ${id} (closed code: ${this.closedCode() || "none"})`);
    return frame;
  }

  /**
   * Bounded teardown that settles the relay AND any production ACL helper it
   * is blocked on. The relay only runs that helper through a synchronous
   * bounded child call, so a relay that exits on its own has already settled
   * it. A relay still running after a short input-end grace is terminated as
   * a tree by the existing owned process-tree mechanism (taskkill /T /F on
   * Windows, the owned process group on POSIX); a tree termination that cannot
   * be confirmed is reported as an error, never assumed.
   */
  async stop(graceMs = 5_000): Promise<void> {
    if (!this.settled) {
      try {
        this.child.stdin!.end();
      } catch {
        // Already closed.
      }
      const graceful = await waitForPromiseBounded(this.exited, graceMs);
      if (graceful.kind !== "fulfilled") {
        const failure = terminateProcessTree(this.child, "SIGKILL");
        // A root that exited on its own between the checks returned from its
        // synchronous helper call first; anything else is unconfirmed.
        if (failure !== undefined && !this.settled) throw new Error(`relay process-tree teardown unconfirmed: ${failure}`);
      }
    }
    const closed = await waitForPromiseBounded(this.exited, EXIT_DEADLINE_MS);
    if (closed.kind !== "fulfilled") throw new Error(`relay did not settle within ${EXIT_DEADLINE_MS}ms after tree teardown`);
  }
}

// ---------------------------------------------------------------------------
/** Fixed policy reason only: no helper output, SID, or ACL text. */
export function refusalReason(check: () => void): string | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    return peerStorageRefusalDetail(error)?.reason ?? "undiagnosed refusal";
  }
}

/**
 * What the policy hands back for a root it created, as this file uses it: the
 * created path and the only removal that may be used for it (#921 pass 1 F3).
 */
export interface FixtureRootReceipt {
  readonly path: string;
  removeFile(name: string, expected: { dev: bigint; ino: bigint }): void;
  removeEmpty(): void;
}

/**
 * Allocate one fixture root through the policy's own identity-bound creation
 * (#921 pass 1 F3): the root comes back private, and the teardown removes that
 * exact object through the receipt instead of trusting the name. A writable
 * parent can no longer turn teardown into the deletion of an unrelated
 * directory, and nothing above the artifact is read or changed — no ancestor
 * ACL is consulted, and there is no fallback to the Network proof, which reads
 * an operator-managed parent. Fixture setup only.
 */
export function allocateFixtureRoot(policy: PeerStatePermissionPolicy, prefix: string): FixtureRootReceipt {
  const create = (policy as { createPrivateArtifactDirectory?: (prefix: string) => FixtureRootReceipt })
    .createPrivateArtifactDirectory;
  if (typeof create !== "function") {
    throw new Error("the Windows policy supplies no createPrivateArtifactDirectory for the fixture");
  }
  return create.call(policy, prefix);
}

/** The explicit, minimal child environment: what the policy's fixed system PowerShell needs, nothing else. */
export function relayEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["SystemRoot", "WINDIR", "SystemDrive", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ComSpec"]) {
    const value = process.env[name];
    if (typeof value === "string" && value.length > 0) env[name] = value;
  }
  return env;
}

// ---------------------------------------------------------------------------
// #911 on real Windows: the Codex startup catalog and continuity capacity.
//
// Windows counterparts of the POSIX-only #911 cases in
// ./session-host-native-mcp-lane.test.ts. Production staging stages the
// Codex continuity bootstrap and its startup catalog through the production
// Windows DACL policy under an owned fixture. The relay runs in this process
// through `runNativeMcpRelay` with NO protection seam, so it uses the
// production Windows bootstrap and catalog readers (the private-directory and
// private-file proofs on the artifact itself; #921 removed the ancestry walk)
// and the production endpoint
// trust rule. It dials the existing broker's real authenticated local named
// pipe. The only seams are the continuity recovery timings, and, where a
// case says so, a `connect` that sends an already-trusted dial through a
// test-owned named-pipe proxy or scripted pipe. The MCP client is a
// synthetic stdio stand-in. No provider CLI, model, live configuration, host
// lane, or callback is involved, so passing here is transport evidence, not
// provider-launch or live-client evidence.

export const THREAD_A = "019a0000-0000-7000-8000-00000000000a";
/** The launch's fixed metadata-only startup catalog; deliberately not the broker's own answer. */
export const STARTUP_TOOLS: NativeMcpToolDescriptor[] = [
  { name: "SubtasksStart", description: "fixed start metadata", inputSchema: { type: "object", properties: { task: { type: "string" } } } },
  { name: "SubtasksWatch", description: "fixed watch metadata", inputSchema: { type: "object" } },
];
/** The owner's live answer, distinct from the startup catalog so the two can never be confused. */
export const BROKER_TOOLS: NativeMcpToolDescriptor[] = [
  { name: "SubtasksStart", description: "live start", inputSchema: { type: "object" } },
  { name: "SubtasksInspect", description: "live inspect", inputSchema: { type: "object" } },
];
export const RAN = { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false };
/** Fast continuity timings (a recovery seam only); every protection proof stays production. */
export const RECOVERY = { initialDelayMs: 20, maxDelayMs: 100, maxConsecutiveFailures: 3, sendWaitMs: 300 } as const;
/**
 * Relay startup and a startup listing each run the production Windows proof
 * chain synchronously (one bounded system PowerShell helper per proof).
 */
export const PROOF_DEADLINE_MS = 2 * 60_000;
export const NOT_SENT = /not sent and nothing ran/u;

/** A recording Codex owner: the only thing a relay may reach through the broker. */
export class CodexEndpoint implements NativeMcpToolEndpoint {
  listCalls = 0;
  readonly calls: Array<{ name: string; arguments: Record<string, unknown>; threadId: string | undefined }> = [];

  async listTools(_request: NativeMcpListToolsRequest): Promise<readonly NativeMcpToolDescriptor[]> {
    this.listCalls += 1;
    return BROKER_TOOLS;
  }

  async callTool(request: NativeMcpCallToolRequest): Promise<NativeMcpCallToolResult | undefined> {
    this.calls.push({ name: request.name, arguments: request.arguments, threadId: request.threadId });
    return RAN;
  }
}

/**
 * The synthetic MCP client on the in-process relay's stdio. Every line is
 * screened against the supplied secrets before it is parsed. A screening
 * failure is kept and rethrown by every accessor, so no assertion can print
 * a secret.
 */
class SyntheticStdioClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly #frames: Json[] = [];
  readonly #secrets: readonly string[];
  #buffer = "";
  #fault: Error | undefined;

  constructor(secrets: readonly string[]) {
    this.#secrets = secrets.filter((secret) => secret.length > 0);
    this.output.setEncoding("utf8");
    this.output.on("data", (chunk: string) => {
      if (this.#fault !== undefined) return;
      this.#buffer += chunk;
      let newline: number;
      while ((newline = this.#buffer.indexOf("\n")) >= 0) {
        const line = this.#buffer.slice(0, newline);
        this.#buffer = this.#buffer.slice(newline + 1);
        try {
          this.#frames.push(parseScreenedJson(line, this.#secrets, "relay stdout"));
        } catch (error) {
          this.#fault = error instanceof Error ? error : new Error("relay stdout was unreadable (content withheld)");
          this.#buffer = "";
          return;
        }
      }
    });
  }

  get frames(): readonly Json[] {
    if (this.#fault !== undefined) throw this.#fault;
    return this.#frames;
  }

  send(message: Json): void {
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  async response(id: number | string, timeoutMs: number): Promise<Json> {
    await waitFor(() => this.frames.some((frame) => frame.id === id), `relay response ${String(id)}`, timeoutMs);
    return this.frames.find((frame) => frame.id === id)!;
  }

  notified(method: string): boolean {
    return this.frames.some((frame) => frame.method === method && frame.id === undefined);
  }

  async initialize(timeoutMs: number): Promise<void> {
    this.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "prg-synthetic-codex-consumer", version: "1" } } });
    const initialized = await this.response(0, timeoutMs);
    assert.equal(initialized.result?.serverInfo?.name, "pi-review-gate");
    assert.equal(initialized.result?.capabilities?.tools?.listChanged, true, "a continuity relay advertises rediscovery");
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  call(id: string, args: Record<string, unknown> = {}): void {
    this.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "SubtasksStart", arguments: args, _meta: { threadId: THREAD_A } } });
  }

  list(id: string): void {
    this.send({ jsonrpc: "2.0", id, method: "tools/list" });
  }
}

/** A raw client on the broker's real named pipe, for filling slots and probing refusals. */
export class RawPipeClient {
  readonly frames: Json[] = [];
  closed = false;
  #buffer = "";

  constructor(readonly socket: net.Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.#buffer += chunk;
      let newline: number;
      while ((newline = this.#buffer.indexOf("\n")) >= 0) {
        // Broker frames never carry a token; a non-JSON line is recorded as a fixed marker.
        const line = this.#buffer.slice(0, newline);
        this.#buffer = this.#buffer.slice(newline + 1);
        try {
          this.frames.push(JSON.parse(line) as Json);
        } catch {
          this.frames.push({ unparsed: true });
        }
      }
    });
    socket.on("close", () => { this.closed = true; });
  }
}

interface StartedCodexRelay {
  readonly outcome: Promise<NativeMcpRelayOutcome>;
  readonly started: Promise<NativeMcpRelayLane>;
}

interface StagedCodexLaunch {
  readonly lease: NativeMcpArtifactLease;
  readonly bootstrapFile: string;
  readonly catalogFile: string;
}

interface PipeProxy {
  readonly address: string;
  /** The relay-to-broker lines that crossed, as frame types only: a hello's token is never retained. */
  relayFrameTypes(): string[];
  /** The `op` of every request line that crossed. */
  relayRequestOps(): string[];
  release(): void;
}

interface McpLaneCounts {
  readonly inFlight: number;
  readonly activeConnections: number;
  readonly sources: number;
}

/** Everything one #911 Windows case owns; `withNativeCodexFixture` settles all of it. */
interface NativeCodexFixture {
  readonly policy: PeerStatePermissionPolicy;
  readonly fixture: string;
  readonly broker: NativeMcpStatusBroker;
  register(endpoint: NativeMcpToolEndpoint): NativeMcpRegistration;
  stage(bootstrap: NativeMcpBootstrap): Promise<StagedCodexLaunch>;
  cleanupLease(staged: StagedCodexLaunch): Promise<void>;
  client(secrets: readonly string[]): SyntheticStdioClient;
  startRelay(bootstrapFile: string, client: SyntheticStdioClient, connect?: (address: string) => net.Socket): StartedCodexRelay;
  /** A recorded dial of `address`, whatever address the relay asked for. */
  dial(address: string, opened: net.Socket[]): net.Socket;
  authenticate(bootstrap: NativeMcpBootstrap): Promise<RawPipeClient>;
  /** Sends one hello line on a fresh connection and waits for the broker to close it. */
  helloUntilClosed(line: string, label: string): Promise<RawPipeClient>;
  holdingProxy(target: string): Promise<PipeProxy>;
  scriptedPipe(onConnection: (socket: net.Socket) => void): Promise<string>;
  counts(): McpLaneCounts;
}

function localTestPipe(label: string): string {
  return `\\\\.\\pipe\\prg-test-${label}-${randomBytes(16).toString("hex")}`;
}

export function variantHello(bootstrap: NativeMcpBootstrap, overrides: { token?: string; generation?: string }): string {
  return `${JSON.stringify({
    version: 1,
    type: "native_mcp_hello",
    instanceId: bootstrap.instanceId,
    generation: overrides.generation ?? bootstrap.generation,
    backend: bootstrap.backend,
    token: overrides.token ?? bootstrap.token,
  })}\n`;
}

/**
 * Runs `body` with an owned, production-protected fixture and the existing
 * broker on its generated local named pipe. On every outcome, the teardown
 * ends each relay's stdio and waits, bounded, for it to settle. It destroys
 * every socket and server this case opened, releases each registration,
 * disposes the broker, and cleans each lease. Only then does it remove the
 * fixture, nonrecursively. If anything stays unsettled, the fixture is left
 * in place and reported.
 */
export async function withNativeCodexFixture(body: (context: NativeCodexFixture) => Promise<void>): Promise<void> {
  const policy = createPeerStatePermissionPolicy({ platform: "win32" });
  let fixture: string | undefined;
  let fixtureReceipt: FixtureRootReceipt | undefined;
  let broker: NativeMcpStatusBroker | undefined;
  const registrations: NativeMcpRegistration[] = [];
  const leases: Array<{ lease: NativeMcpArtifactLease; cleaned: boolean }> = [];
  const relays: Array<{ client: SyntheticStdioClient; outcome: Promise<NativeMcpRelayOutcome> }> = [];
  /** Every fixture-owned pipe socket, with a close promise registered when it was created. */
  const sockets = new Map<net.Socket, Promise<void>>();
  let closingSockets = false;
  const servers: net.Server[] = [];
  let passed = false;
  try {
    // The launch-prep suite's owned-fixture base: the trusted host's
    // LOCALAPPDATA, used as given (#921: no directory above the artifact is
    // proved or read). Only the uniquely named child created here then gets a
    // private DACL from that same policy; nothing pre-existing is changed, and
    // the child is removed nonrecursively at teardown. A refusal is product
    // evidence, never a skip.
    const localAppData = process.env.LOCALAPPDATA;
    if (typeof localAppData !== "string" || localAppData.length === 0) {
      assert.fail("the #911 Windows fixtures need the host's LOCALAPPDATA");
    }
    const base = fs.realpathSync.native(localAppData);
    fixtureReceipt = allocateFixtureRoot(policy, path.join(base, "prg-mcp-codex-"));
    fixture = fixtureReceipt.path;
    broker = await createStatusBroker();
    assert.equal(isNativeMcpLocalPipeAddress(broker.socketPath), true, "the Windows broker owns a generated local named pipe");
    const ownedBroker = broker;
    const ownedFixture = fixture;

    const track = (socket: net.Socket): net.Socket => {
      sockets.set(socket, new Promise<void>((resolve) => socket.once("close", () => resolve())));
      socket.on("error", () => undefined);
      // A socket created or accepted once teardown began is destroyed at once.
      if (closingSockets) socket.destroy();
      return socket;
    };
    const connectRaw = async (): Promise<RawPipeClient> => {
      const socket = track(net.createConnection({ path: ownedBroker.socketPath }));
      await bounded(new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      }), REPLY_DEADLINE_MS, "a raw named-pipe connection");
      return new RawPipeClient(socket);
    };
    const listen = async (server: net.Server, address: string): Promise<void> => {
      servers.push(server);
      await bounded(new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(address, () => resolve());
      }), REPLY_DEADLINE_MS, "a test-owned named pipe to listen");
    };

    const context: NativeCodexFixture = {
      policy,
      fixture: ownedFixture,
      broker: ownedBroker,
      register: (endpoint) => {
        const registration = ownedBroker.registerNativeMcpSource(randomUUID(), "codex", endpoint, { codexContinuity: true });
        registrations.push(registration);
        assert.equal(registration.bootstrap.codexContinuity, true);
        assert.equal(registration.bootstrap.socketPath, ownedBroker.socketPath, "the bootstrap names the broker's own pipe");
        return registration;
      },
      stage: async (bootstrap) => {
        const env = relayEnvironment();
        const serverName = `${NATIVE_MCP_SERVER_NAME_PREFIX}${randomBytes(16).toString("hex")}`;
        const outcome = await prepareNativeMcpLaunch({
          backend: "codex",
          bootstrap,
          platform: "win32",
          scan: scanNativeArgPositions("codex", [], "synthetic-target"),
          env,
          ownedCodexBackend: true,
          serverName,
          artifactParent: ownedFixture,
        });
        if (outcome.mcp !== "prepared") {
          assert.fail(`production Windows Codex staging was declined (${outcome.reason}${outcome.rollback === undefined ? "" : ", rollback preserved entries"})`);
        }
        const lease = outcome.lease;
        leases.push({ lease, cleaned: false });
        const token = bootstrap.token;
        const bootstrapFile = bootstrapFileOf(lease);
        assert.equal(outcome.route, "codex-owned-backend-config");
        assert.equal(outcome.args.length, 2);
        assert.equal(outcome.args[0], "-c");
        assert.ok(outcome.args[1]!.includes(serverName), "the generated Codex override names this launch's server");
        assert.equal(JSON.stringify([lease.root, bootstrapFile, outcome.args, env]).includes(token), false,
          "staged paths, launch arguments, and the child environment must not carry the token");
        assert.equal(path.dirname(lease.root), ownedFixture);
        assert.equal(path.dirname(bootstrapFile), lease.root);
        assert.equal(path.basename(bootstrapFile), NATIVE_MCP_BOOTSTRAP_FILE_NAME);
        assert.equal(typeof lease.stageStartupCatalog, "function", "only a Codex continuity lease offers the startup catalog");
        assert.equal(lease.stageStartupCatalog!(STARTUP_TOOLS), "staged");
        const catalogFile = path.join(lease.root, NATIVE_MCP_STARTUP_CATALOG_FILE_NAME);
        assert.equal(refusalReason(() => policy.assertPrivateDirectory(lease.root)), undefined, "the staged root carries a proven private DACL");
        assert.equal(refusalReason(() => policy.assertPrivateFile(bootstrapFile)), undefined, "the staged bootstrap carries a proven private DACL");
        assert.equal(refusalReason(() => policy.assertPrivateFile(catalogFile)), undefined, "the staged startup catalog carries a proven private DACL");
        assert.equal(fs.readFileSync(catalogFile, "utf8").includes(token), false, "the startup catalog is tokenless");
        return { lease, bootstrapFile, catalogFile };
      },
      cleanupLease: async (staged) => {
        const entry = leases.find((candidate) => candidate.lease === staged.lease);
        assert.ok(entry !== undefined && !entry.cleaned, "a lease this case staged and has not cleaned");
        const cleanup = await staged.lease.cleanup();
        entry.cleaned = true;
        assert.deepEqual(cleanup.preserved, [], "lease cleanup preserved nothing");
        assert.equal(fs.existsSync(staged.lease.root), false, "the launch directory is gone");
      },
      client: (secrets) => new SyntheticStdioClient(secrets),
      startRelay: (bootstrapFile, client, connect) => {
        let resolveLane!: (lane: NativeMcpRelayLane) => void;
        let rejectLane!: (error: unknown) => void;
        const started = new Promise<NativeMcpRelayLane>((resolve, reject) => { resolveLane = resolve; rejectLane = reject; });
        started.catch(() => undefined);
        // No `platform` or `permissions`: the production Windows readers and trust rule.
        const outcome = runNativeMcpRelay({
          argv: [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, bootstrapFile],
          env: {},
          input: client.input,
          output: client.output,
          connect,
          recovery: RECOVERY,
          onStarted: (_session, lane) => resolveLane(lane),
        });
        relays.push({ client, outcome });
        void outcome.then((value) => { if (value.status !== "ended") rejectLane(new Error(`relay ended at startup: ${value.status}`)); });
        return { outcome, started };
      },
      dial: (address, opened) => {
        const socket = track(net.createConnection({ path: address }));
        opened.push(socket);
        return socket;
      },
      authenticate: async (bootstrap) => {
        const client = await connectRaw();
        client.socket.write(encodeNativeMcpHello(bootstrap));
        await waitFor(() => client.frames.length > 0 || client.closed, "an authenticated ready or a close", REPLY_DEADLINE_MS);
        assert.deepEqual(client.frames, [{ version: 1, type: "native_mcp_ready" }], "the raw hello authenticates");
        return client;
      },
      helloUntilClosed: async (line, label) => {
        const client = await connectRaw();
        client.socket.write(line);
        await waitFor(() => client.closed, `${label}: closed by the broker`, REPLY_DEADLINE_MS);
        return client;
      },
      holdingProxy: async (target) => {
        // Forwards the relay's bytes at once and withholds the broker's until released.
        const address = localTestPipe("proxy");
        const types: string[] = [];
        const ops: string[] = [];
        let pending = "";
        let released = false;
        const held: Array<() => void> = [];
        const server = net.createServer((downstream) => {
          track(downstream);
          const upstream = track(net.createConnection({ path: target }));
          downstream.on("data", (chunk: Buffer) => {
            pending += chunk.toString("utf8");
            let newline: number;
            while ((newline = pending.indexOf("\n")) >= 0) {
              const line = pending.slice(0, newline);
              pending = pending.slice(newline + 1);
              try {
                const frame = JSON.parse(line) as Json;
                types.push(String(frame.type));
                if (frame.type === "native_mcp_request") ops.push(String(frame.op));
              } catch {
                types.push("<unparsed>");
              }
            }
            upstream.write(chunk);
          });
          upstream.on("data", (chunk: Buffer) => {
            if (released) downstream.write(chunk);
            else held.push(() => downstream.write(chunk));
          });
          upstream.on("close", () => downstream.destroy());
          downstream.on("close", () => upstream.destroy());
        });
        await listen(server, address);
        return {
          address,
          relayFrameTypes: () => [...types],
          relayRequestOps: () => [...ops],
          release: () => {
            released = true;
            for (const write of held.splice(0)) write();
          },
        };
      },
      scriptedPipe: async (onConnection) => {
        const address = localTestPipe("scripted");
        const server = net.createServer((socket) => {
          track(socket);
          onConnection(socket);
          socket.resume();
        });
        await listen(server, address);
        return address;
      },
      counts: () => (ownedBroker as unknown as { __nativeMcpLaneCountsForTests(): McpLaneCounts }).__nativeMcpLaneCountsForTests(),
    };
    await body(context);
    passed = true;
  } finally {
    const errors: unknown[] = [];
    let unsettled = false;
    // Each in-process relay settles once its stdio input ends.
    for (const relay of relays) {
      try {
        relay.client.input.end();
      } catch {
        // Already ended.
      }
      const settled = await waitForPromiseBounded(relay.outcome, EXIT_DEADLINE_MS);
      if (settled.kind !== "fulfilled") {
        unsettled = true;
        errors.push(new Error(`an in-process relay did not settle within ${EXIT_DEADLINE_MS}ms after its input ended`));
      }
    }
    closingSockets = true;
    for (const socket of sockets.keys()) socket.destroy();
    for (const server of servers) {
      try {
        await bounded(new Promise<void>((resolve) => server.close(() => resolve())), BROKER_DISPOSE_DEADLINE_MS, "a test-owned named pipe to close");
      } catch (error) {
        unsettled = true;
        errors.push(error);
      }
    }
    for (const registration of registrations) registration.release();
    if (broker !== undefined) {
      try {
        await bounded(broker.dispose(), BROKER_DISPOSE_DEADLINE_MS, "broker disposal");
      } catch (error) {
        unsettled = true;
        errors.push(error);
      }
    }
    // destroy() only starts teardown: every fixture-owned socket (a dial still
    // pending at a failed assertion included) must confirm its close.
    try {
      await bounded(Promise.all(sockets.values()), BROKER_DISPOSE_DEADLINE_MS, "all fixture-owned pipe sockets to close");
    } catch (error) {
      unsettled = true;
      errors.push(error);
    }
    if (fixture !== undefined && unsettled) {
      errors.push(new Error(`the owned fixture and its contents were left in place for unsettled relay or pipe handles: ${fixture}`));
    } else if (fixture !== undefined) {
      for (const entry of leases) {
        if (entry.cleaned) continue;
        try {
          const cleanup = await entry.lease.cleanup();
          entry.cleaned = true;
          if (cleanup.preserved.length > 0) errors.push(new Error(`lease cleanup preserved ${cleanup.preserved.length} unverifiable entries`));
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        // Identity-bound and nonrecursive: a replacement at the fixture name is
        // left in place and reported, never deleted (#921 pass 1 F3).
        fixtureReceipt?.removeEmpty();
      } catch (error) {
        errors.push(new Error(`the owned fixture was left in place: the identity-bound removal refused (${(error as NodeJS.ErrnoException).code ?? String(error)}): ${fixture}`));
      }
    }
    if (errors.length > 0) {
      const summary = `#911 Windows Codex fixture teardown: ${errors.map((error) => error instanceof Error ? error.message : String(error)).join("; ")}`;
      if (passed) throw new Error(summary);
      process.emitWarning(summary);
    }
  }
}
