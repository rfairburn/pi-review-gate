/**
 * #682 real Windows native MCP broker-to-relay bootstrap acceptance.
 *
 * What this proves on an actual Windows host, with no seam on the protection,
 * transport, or relay path:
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
 * lane's Windows gate is a separate candidate (asserted below only as a fact);
 * nothing here arms it, and passing here is not provider-launch evidence. The portable policy-seam simulations
 * stay in ./session-host-native-mcp-windows-bootstrap.test.ts. A non-Windows
 * run skips with its reason and is never Windows evidence.
 *
 * #911 (Codex startup catalog and continuity capacity): the cases below the
 * first one stage a Codex continuity bootstrap and its startup catalog
 * through the same production policy, and drive an in-process relay with no
 * protection seam over the broker's real named pipe from a synthetic stdio
 * client. They cover a held first ready, all 16 authenticated slots held, a
 * bad credential, a first-open protocol violation, and a withdrawn catalog.
 * They are transport evidence only, with the same scope limits as above.
 *
 * Secret hygiene: the token lives only in the broker, the protected bootstrap
 * file, and the relay's hello. It is never placed in argv or the child
 * environment (both are asserted), never read back into an assertion message,
 * and never logged; diagnostics carry only fixed policy reasons and paths.
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { terminateProcessTree, waitForPromiseBounded } from "../src/adapters/process";
import {
  __test as brokerTest,
  createStatusBroker,
  type NativeMcpRegistration,
  type NativeMcpStatusBroker,
} from "../src/session-host/broker";
import { scanNativeArgPositions } from "../src/session-host/native-cli-launch";
import { NATIVE_MANAGED_HOST_LANE_SUPPORTED_PLATFORMS } from "../src/session-host/native-managed-host-lane";
import {
  CLAUDE_MCP_CONFIG_OPTION,
  NATIVE_MCP_SERVER_NAME_PREFIX,
  prepareNativeMcpLaunch,
  type NativeMcpArtifactLease,
} from "../src/session-host/native-mcp-launch-prep";
import {
  encodeNativeMcpBootstrap,
  encodeNativeMcpHello,
  isNativeMcpLocalPipeAddress,
  type NativeMcpBootstrap,
} from "../src/session-host/native-mcp-protocol";
import {
  NATIVE_MCP_BOOTSTRAP_FILE_NAME,
  NATIVE_MCP_RELAY_BOOTSTRAP_FLAG,
  NATIVE_MCP_STARTUP_CATALOG_FILE_NAME,
  NativeMcpRecoveringLane,
  proveWindowsNativeMcpAncestry,
  runNativeMcpRelay,
  windowsNativeMcpClaimPath,
  type NativeMcpRelayLane,
  type NativeMcpRelayOutcome,
  type NativeMcpRelayStartupFailure,
} from "../src/session-host/native-mcp-relay";
import {
  NATIVE_MCP_ERROR,
  type NativeMcpCallToolRequest,
  type NativeMcpCallToolResult,
  type NativeMcpListToolsRequest,
  type NativeMcpStdioCloseReason,
  type NativeMcpToolDescriptor,
  type NativeMcpToolEndpoint,
} from "../src/session-host/native-mcp-stdio";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import { peerStorageRefusalDetail } from "../src/session-host/network/peer-storage-diagnostics";

/**
 * The one-shot bootstrap file of an ordinary unmarked launch. Every lease these
 * cases prepare is unmarked, so it always has one; a marked (route-only) launch
 * (#912) stages no credential record at all and asserts its absence instead.
 */
function bootstrapFileOf(lease: { readonly bootstrapFile?: string }): string {
  assert.ok(lease.bootstrapFile !== undefined, "an unmarked launch must stage a bootstrap file");
  return lease.bootstrapFile;
}

type Json = Record<string, any>;

const IS_WINDOWS = process.platform === "win32";
/** Whole-test budget: every production proof runs the fixed system PowerShell (15 s cap each). */
const TEST_TIMEOUT_MS = 5 * 60_000;
/** The relay walks the whole ancestry through the real helper before it may dial. */
const RELAY_STARTUP_DEADLINE_MS = 2 * 60_000;
/** Bound for one MCP reply once the relay is serving, and for each owned exit. */
const REPLY_DEADLINE_MS = 30_000;
const EXIT_DEADLINE_MS = 30_000;
const BROKER_DISPOSE_DEADLINE_MS = 15_000;
const MAX_CAPTURE_BYTES = 1024 * 1024;

const native = {
  skip: IS_WINDOWS
    ? false
    : "real Windows ACL, named-pipe, and subprocess relay acceptance requires a Windows host; a POSIX skip is not Windows evidence",
  timeout: TEST_TIMEOUT_MS,
};

/** A harmless test-only tool: the endpoint records the call and runs nothing. */
const TOOLS: NativeMcpToolDescriptor[] = [{
  name: "PrgNativeRelayProbe",
  description: "test-only probe; records the call and runs nothing",
  inputSchema: { type: "object", properties: { note: { type: "string" } } },
}];

class RecordingEndpoint implements NativeMcpToolEndpoint {
  listCalls = 0;
  readonly calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];

  async listTools(_request: NativeMcpListToolsRequest): Promise<readonly NativeMcpToolDescriptor[]> {
    this.listCalls += 1;
    return TOOLS;
  }

  async callTool(request: NativeMcpCallToolRequest): Promise<NativeMcpCallToolResult | undefined> {
    this.calls.push({ name: request.name, arguments: request.arguments });
    return { content: [{ type: "text", text: `probe recorded ${request.name}` }], isError: false };
  }
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function settle(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves on settlement or rejects at the bound; never leaves its timer behind. */
async function bounded<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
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
const WITHHELD = "relay output withheld: it carried a bootstrap token";

/**
 * Parses one JSON text only after screening it twice: the raw text, and the
 * decoded value re-serialized, so a token hidden behind JSON escapes is still
 * caught before any assertion can print it. Never echoes the input.
 */
function parseScreenedJson(text: string, secrets: readonly string[], source: string): Json {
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
class RelayChild {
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
// Diagnostics: the production policy's verdict on every ancestry component.

function ancestryOf(directory: string): string[] {
  const out: string[] = [];
  for (let current = directory; ; current = path.dirname(current)) {
    out.push(current);
    if (path.dirname(current) === current) break;
  }
  return out.reverse();
}

/** Fixed policy reason only: no helper output, SID, or ACL text. */
function refusalReason(check: () => void): string | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    return peerStorageRefusalDetail(error)?.reason ?? "undiagnosed refusal";
  }
}

/**
 * Each component from the drive root down, with the unchanged production
 * `assertOwnerControlledDirectory` verdict: `ok` or the policy's fixed reason.
 * A refused component here is product evidence (the staging and reader walk
 * apply exactly this rule), not a test prerequisite to skip around.
 */
function ancestryDiagnostic(directory: string, policy: PeerStatePermissionPolicy): string {
  const verdicts = ancestryOf(directory).map((component) =>
    `${JSON.stringify(component)}=${refusalReason(() => policy.assertOwnerControlledDirectory(component)) ?? "ok"}`);
  const refused = verdicts.some((verdict) => !verdict.endsWith("=ok"));
  return `${refused ? "PRODUCT BLOCKER: the production ancestry rule refused" : "every component passed on re-check"}; ancestry verdicts: ${verdicts.join(", ")}`;
}

/** The explicit, minimal child environment: what the policy's fixed system PowerShell needs, nothing else. */
function relayEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["SystemRoot", "WINDIR", "SystemDrive", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ComSpec"]) {
    const value = process.env[name];
    if (typeof value === "string" && value.length > 0) env[name] = value;
  }
  return env;
}

function sameIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

// ---------------------------------------------------------------------------

test("real Windows: production ACL staging, the broker's named pipe, and a subprocess relay serve one authenticated list and call, once", native, async () => {
  // Shared transport only. The owning host lane's Windows gate is on as an
  // activation candidate; nothing in this test arms it, and this test is not
  // evidence of a real provider launch through it.
  assert.equal(NATIVE_MANAGED_HOST_LANE_SUPPORTED_PLATFORMS.includes("win32"), true);

  const policy = createPeerStatePermissionPolicy({ platform: "win32" });
  const children: RelayChild[] = [];
  let fixture: string | undefined;
  let broker: NativeMcpStatusBroker | undefined;
  let registration: NativeMcpRegistration | undefined;
  let lease: NativeMcpArtifactLease | undefined;
  let leaseCleaned = false;
  let passed = false;
  const ownedFiles: Array<{ file: string; identity: fs.BigIntStats }> = [];

  try {
    // Owned fixture parent. The runner's temporary root (long-name canonical
    // spelling, so Node and the helper agree) must first pass the production
    // ancestry walk from the drive root down — the same proof staging and the
    // relay repeat — BEFORE anything is created beneath it, so the exclusive
    // creation below cannot be redirected. A refusal here is product evidence
    // (the refused component and fixed reason), never a skip. The fresh child
    // keeps its exclusive-creation path (never re-resolved) and is then given
    // and proven a private DACL by the same policy.
    const base = fs.realpathSync.native(tmpdir());
    if (proveWindowsNativeMcpAncestry(base, policy) !== "proven") {
      assert.fail(`production Windows fixture ancestry could not be proven; ${ancestryDiagnostic(base, policy)}`);
    }
    fixture = fs.mkdtempSync(path.join(base, "prg-mcp-native-"));
    const fixtureRefusal = refusalReason(() => policy.protectCreatedDirectory(fixture!));
    if (fixtureRefusal !== undefined) {
      assert.fail(`the production policy could not protect the owned fixture (${fixtureRefusal}); ${ancestryDiagnostic(base, policy)}`);
    }

    // The existing broker on its real, freshly generated local named pipe.
    broker = await createStatusBroker();
    assert.equal(isNativeMcpLocalPipeAddress(broker.socketPath), true, "the Windows broker owns a generated local named pipe");
    const endpoint = new RecordingEndpoint();
    registration = broker.registerNativeMcpSource(randomUUID(), "claude", endpoint);
    const token = registration.bootstrap.token;
    assert.equal(registration.bootstrap.socketPath, broker.socketPath, "the bootstrap names the broker's own pipe");

    // Production staging: the default Windows policy and relay entry points.
    const minimalRelayEnv = relayEnvironment();
    const serverName = `${NATIVE_MCP_SERVER_NAME_PREFIX}${randomBytes(16).toString("hex")}`;
    const outcome = await prepareNativeMcpLaunch({
      backend: "claude",
      bootstrap: registration.bootstrap,
      platform: "win32",
      scan: scanNativeArgPositions("claude", [], "synthetic-target"),
      env: minimalRelayEnv,
      ownedCodexBackend: false,
      serverName,
      artifactParent: fixture,
    });
    if (outcome.mcp !== "prepared") {
      const detail = outcome.reason === "artifact-path-unprotected" ? `; ${ancestryDiagnostic(fixture, policy)}` : "";
      assert.fail(`production Windows staging was declined (${outcome.reason}${outcome.rollback === undefined ? "" : ", rollback preserved entries"})${detail}`);
    }
    lease = outcome.lease;
    const { root } = lease;
    const bootstrapFile = bootstrapFileOf(lease);
    assert.equal(JSON.stringify([root, bootstrapFile, outcome.args, minimalRelayEnv]).includes(token), false,
      "staged paths, launch arguments, and the child environment must not carry the token");
    assert.equal(path.dirname(root), fixture);
    assert.equal(path.dirname(bootstrapFile), root);
    assert.equal(refusalReason(() => policy.assertPrivateDirectory(root)), undefined, "the staged root carries a proven private DACL");
    assert.equal(refusalReason(() => policy.assertPrivateFile(bootstrapFile)), undefined, "the staged bootstrap carries a proven private DACL");

    // The generated Claude definition: exactly one stdio server whose command
    // and argv carry the bootstrap path, never the token.
    assert.equal(outcome.args.length, 1);
    const configPrefix = `${CLAUDE_MCP_CONFIG_OPTION}=`;
    assert.ok(outcome.args[0]!.startsWith(configPrefix));
    const configFile = outcome.args[0]!.slice(configPrefix.length);
    assert.equal(path.dirname(configFile), root);
    const configText = fs.readFileSync(configFile, "utf8");
    // Screened raw and decoded: the server definition never carries the token.
    const config = parseScreenedJson(configText, [token], "the server definition");
    assert.deepEqual(Object.keys(config.mcpServers), [serverName]);
    const server = config.mcpServers[serverName] as Json;
    const expectedPath = process.env.PSModulePath;
    assert.ok(expectedPath, "Windows acceptance needs an inherited PowerShell module path");
    assert.deepEqual(Object.keys(server).sort(), ["args", "command", "env", "type"]);
    assert.ok(server.env && Object.keys(server.env).length === 1 && server.env.PSModulePath === expectedPath,
      "only the inherited module path is passed to the relay");
    const childEnv = { ...minimalRelayEnv, PSModulePath: server.env.PSModulePath as string };
    assert.equal(server.type, "stdio");
    const command = server.command as string;
    const args = server.args as string[];
    assert.equal(command, process.execPath, "the definition runs this Node host");
    assert.equal(args.length, 3);
    assert.deepEqual(args.slice(1), [NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, bootstrapFile]);
    assert.ok(fs.statSync(args[0]!).isFile(), "the compiled relay entry exists");
    assert.equal(JSON.stringify([command, args, childEnv]).includes(token), false, "the token is in neither argv nor the child environment");

    // The genuine relay subprocess, started exactly as the definition says.
    const relay = new RelayChild(command, args, childEnv, [token]);
    children.push(relay);
    relay.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "prg-native-relay-acceptance", version: "1" } } });
    const initialized = await relay.response(0, RELAY_STARTUP_DEADLINE_MS);
    assert.equal(initialized.result?.serverInfo?.name, "pi-review-gate");
    relay.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    // Consumed exactly once, before the lane could authenticate; no claim left.
    assert.equal(fs.existsSync(bootstrapFile), false, "the relay consumed its bootstrap");
    assert.equal(fs.existsSync(windowsNativeMcpClaimPath(bootstrapFile)), false, "the winning claim was removed");
    const connection = registration.liveConnection?.();
    assert.ok(connection !== undefined, "the broker holds exactly this registration's authenticated pipe connection");

    relay.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.deepEqual((await relay.response(1, REPLY_DEADLINE_MS)).result, { tools: TOOLS });
    relay.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "PrgNativeRelayProbe", arguments: { note: "harmless" } } });
    assert.deepEqual((await relay.response(2, REPLY_DEADLINE_MS)).result,
      { content: [{ type: "text", text: "probe recorded PrgNativeRelayProbe" }], isError: false });
    assert.equal(endpoint.listCalls, 1);
    assert.deepEqual(endpoint.calls, [{ name: "PrgNativeRelayProbe", arguments: { note: "harmless" } }]);
    assert.equal(registration.liveConnection?.(), connection, "one authenticated connection spanned discovery and the call");

    // Clean, bounded settlement: input end closes the lane and exits zero.
    relay.child.stdin!.end();
    const ended = await bounded(relay.exited, EXIT_DEADLINE_MS, "relay exit after input end");
    // closedCode() and frames() throw a fixed message if any output carried the token.
    const endedCode = relay.closedCode();
    assert.deepEqual(ended, { code: 0, signal: null }, `the relay exits cleanly (closed code: ${endedCode || "none"})`);
    assert.equal(endedCode, "");
    assert.ok(relay.frames().every((frame) => frame.jsonrpc === "2.0"), "stdout carries MCP messages only");
    await waitFor(() => registration!.liveConnection?.() === undefined, "the broker to observe the lane close", REPLY_DEADLINE_MS);

    // Replay: the same argv again finds nothing to consume and never dials.
    const replay = new RelayChild(command, args, childEnv, [token]);
    children.push(replay);
    replay.child.stdin!.end();
    const replayed = await bounded(replay.exited, RELAY_STARTUP_DEADLINE_MS, "replayed relay exit");
    assert.equal(replay.closedCode(), "bootstrap_invalid");
    assert.deepEqual(replayed, { code: 1, signal: null });
    assert.equal(replay.stdoutLength, 0, "a refused relay writes nothing to stdout");
    assert.equal(registration.liveConnection?.(), undefined, "no second connection was admitted");
    assert.equal(endpoint.listCalls, 1);
    assert.equal(endpoint.calls.length, 1);

    // An unprotected bootstrap: a valid record in an ordinary file whose DACL
    // the production policy cannot prove private (inherited, not protected).
    // Its token is a fresh unregistered value, never the broker's.
    const unprotected = path.join(root, "unprotected-bootstrap.json");
    const decoyToken = randomBytes(32).toString("hex");
    const decoy = encodeNativeMcpBootstrap({ ...registration.bootstrap, token: decoyToken });
    fs.writeFileSync(unprotected, decoy, { flag: "wx" });
    ownedFiles.push({ file: unprotected, identity: fs.lstatSync(unprotected, { bigint: true }) });
    const fileRefusal = refusalReason(() => policy.assertPrivateFile(unprotected));
    // Exactly the inherited-DACL verdict: an access, helper, or undiagnosed
    // failure never satisfies this negative case.
    assert.equal(fileRefusal, "unsafe-permissions", "the production policy refuses the decoy's unprotected DACL");
    const refused = new RelayChild(command, [args[0]!, NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, unprotected], childEnv, [token, decoyToken]);
    children.push(refused);
    refused.child.stdin!.end();
    const refusedExit = await bounded(refused.exited, RELAY_STARTUP_DEADLINE_MS, "unprotected-bootstrap relay exit");
    assert.equal(refused.closedCode(), "bootstrap_invalid");
    assert.deepEqual(refusedExit, { code: 1, signal: null });
    assert.equal(refused.stdoutLength, 0, "a refused relay writes nothing to stdout");
    assert.ok(fs.readFileSync(unprotected, "utf8") === decoy, "refused unread: left in place, unconsumed");
    assert.equal(fs.existsSync(windowsNativeMcpClaimPath(unprotected)), false, "no claim was attempted");
    assert.equal(registration.liveConnection?.(), undefined);
    assert.equal(endpoint.calls.length, 1);
    const owned = ownedFiles.at(-1)!;
    assert.ok(sameIdentity(owned.identity, fs.lstatSync(owned.file, { bigint: true })));
    fs.unlinkSync(owned.file);
    ownedFiles.pop();

    // Owned lease cleanup: exactly the recorded entries, the consumed
    // bootstrap reported absent, nothing preserved.
    const cleanup = await lease.cleanup();
    leaseCleaned = true;
    assert.deepEqual(cleanup.absent, [bootstrapFile]);
    assert.deepEqual(cleanup.preserved, []);
    assert.deepEqual([...cleanup.removed].sort(), [configFile, root].sort());
    assert.equal(fs.existsSync(root), false);
    assert.deepEqual(fs.readdirSync(fixture), []);
    passed = true;
  } finally {
    // Bounded teardown of everything this test owns, whatever the outcome.
    const errors: unknown[] = [];
    let unsettledChild = false;
    for (const relay of children) {
      try {
        await relay.stop();
      } catch (error) {
        unsettledChild = true;
        errors.push(error);
      }
    }
    // Revoke the broker registration whatever happened to the children.
    registration?.release();
    if (broker !== undefined) {
      try {
        await bounded(broker.dispose(), BROKER_DISPOSE_DEADLINE_MS, "broker disposal");
      } catch (error) {
        errors.push(error);
      }
    }
    if (fixture !== undefined && unsettledChild) {
      // No file is touched under a relay tree whose settlement is unconfirmed:
      // not the decoy, not the lease (bootstrap, claim, root), not the fixture.
      errors.push(new Error(`the owned fixture and its contents were left in place for an unsettled relay tree: ${fixture}`));
    } else if (fixture !== undefined) {
      // Every child settled: remove exactly what this test owns, innermost first.
      for (const { file, identity } of ownedFiles) {
        try {
          const stats = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
          if (stats !== undefined && sameIdentity(identity, stats)) fs.unlinkSync(file);
        } catch (error) {
          errors.push(error);
        }
      }
      if (lease !== undefined && !leaseCleaned) {
        try {
          const cleanup = await lease.cleanup();
          if (cleanup.preserved.length > 0) errors.push(new Error(`lease cleanup preserved ${cleanup.preserved.length} unverifiable entries`));
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        // Nonrecursive: anything the lease deliberately preserved stays and is reported.
        fs.rmdirSync(fixture);
      } catch (error) {
        errors.push(new Error(`the owned fixture could not be removed nonrecursively (${(error as NodeJS.ErrnoException).code ?? "unknown"}): ${fixture}`));
      }
    }
    if (errors.length > 0) {
      const summary = `native MCP relay acceptance teardown: ${errors.map((error) => error instanceof Error ? error.message : String(error)).join("; ")}`;
      // Never hide an earlier assertion; never let an unsettled teardown pass.
      if (passed) throw new Error(summary);
      process.emitWarning(summary);
    }
  }
});

// ---------------------------------------------------------------------------
// #911 on real Windows: the Codex startup catalog and continuity capacity.
//
// Windows counterparts of the POSIX-only #911 cases in
// ./session-host-native-mcp-lane.test.ts. Production staging stages the
// Codex continuity bootstrap and its startup catalog through the production
// Windows DACL policy under an owned fixture. The relay runs in this process
// through `runNativeMcpRelay` with NO protection seam, so it uses the
// production Windows bootstrap and catalog readers (the full ancestry,
// private-directory, and private-file proofs) and the production endpoint
// trust rule. It dials the existing broker's real authenticated local named
// pipe. The only seams are the continuity recovery timings, and, where a
// case says so, a `connect` that sends an already-trusted dial through a
// test-owned named-pipe proxy or scripted pipe. The MCP client is a
// synthetic stdio stand-in. No provider CLI, model, live configuration, host
// lane, or callback is involved, so passing here is transport evidence, not
// provider-launch or live-client evidence.

const THREAD_A = "019a0000-0000-7000-8000-00000000000a";
/** The launch's fixed metadata-only startup catalog; deliberately not the broker's own answer. */
const STARTUP_TOOLS: NativeMcpToolDescriptor[] = [
  { name: "SubtasksStart", description: "fixed start metadata", inputSchema: { type: "object", properties: { task: { type: "string" } } } },
  { name: "SubtasksWatch", description: "fixed watch metadata", inputSchema: { type: "object" } },
];
/** The owner's live answer, distinct from the startup catalog so the two can never be confused. */
const BROKER_TOOLS: NativeMcpToolDescriptor[] = [
  { name: "SubtasksStart", description: "live start", inputSchema: { type: "object" } },
  { name: "SubtasksInspect", description: "live inspect", inputSchema: { type: "object" } },
];
const RAN = { content: [{ type: "text", text: "ran SubtasksStart" }], isError: false };
/** Fast continuity timings (a recovery seam only); every protection proof stays production. */
const RECOVERY = { initialDelayMs: 20, maxDelayMs: 100, maxConsecutiveFailures: 3, sendWaitMs: 300 } as const;
/**
 * Relay startup and a startup listing each run the production Windows proof
 * chain synchronously (one bounded system PowerShell helper per proof).
 */
const PROOF_DEADLINE_MS = 2 * 60_000;
const NOT_SENT = /not sent and nothing ran/u;

/** A recording Codex owner: the only thing a relay may reach through the broker. */
class CodexEndpoint implements NativeMcpToolEndpoint {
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
class RawPipeClient {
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

function variantHello(bootstrap: NativeMcpBootstrap, overrides: { token?: string; generation?: string }): string {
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
async function withNativeCodexFixture(body: (context: NativeCodexFixture) => Promise<void>): Promise<void> {
  const policy = createPeerStatePermissionPolicy({ platform: "win32" });
  let fixture: string | undefined;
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
    // The launch-prep suite's owned-fixture base: a host temporary directory
    // may grant Modify to other principals (and is then correctly refused),
    // so the base is the trusted host's LOCALAPPDATA. It must pass the
    // unchanged production ancestry walk before anything is created beneath
    // it. Only the uniquely named child created here then gets a private DACL
    // from that same policy; nothing pre-existing is changed, and the child is
    // removed nonrecursively at teardown. A refusal is product evidence,
    // never a skip.
    const localAppData = process.env.LOCALAPPDATA;
    if (typeof localAppData !== "string" || localAppData.length === 0) {
      assert.fail("the #911 Windows fixtures need the host's LOCALAPPDATA");
    }
    const base = fs.realpathSync.native(localAppData);
    if (proveWindowsNativeMcpAncestry(base, policy) !== "proven") {
      assert.fail(`production Windows fixture ancestry could not be proven; ${ancestryDiagnostic(base, policy)}`);
    }
    fixture = fs.mkdtempSync(path.join(base, "prg-mcp-codex-"));
    const fixtureRefusal = refusalReason(() => policy.protectCreatedDirectory(fixture!));
    if (fixtureRefusal !== undefined) {
      assert.fail(`the production policy could not protect the owned fixture (${fixtureRefusal}); ${ancestryDiagnostic(base, policy)}`);
    }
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
          const detail = outcome.reason === "artifact-path-unprotected" ? `; ${ancestryDiagnostic(ownedFixture, policy)}` : "";
          assert.fail(`production Windows Codex staging was declined (${outcome.reason}${outcome.rollback === undefined ? "" : ", rollback preserved entries"})${detail}`);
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
        // Nonrecursive: anything a lease deliberately preserved stays and is reported.
        fs.rmdirSync(fixture);
      } catch (error) {
        errors.push(new Error(`the owned fixture could not be removed nonrecursively (${(error as NodeJS.ErrnoException).code ?? "unknown"}): ${fixture}`));
      }
    }
    if (errors.length > 0) {
      const summary = `#911 Windows Codex fixture teardown: ${errors.map((error) => error instanceof Error ? error.message : String(error)).join("; ")}`;
      if (passed) throw new Error(summary);
      process.emitWarning(summary);
    }
  }
}

test("#911 real Windows: a held first broker ready keeps the protected startup catalog session; nothing is dispatched before ready, then exactly one call", native, async () => {
  await withNativeCodexFixture(async (context) => {
    const endpoint = new CodexEndpoint();
    const registration = context.register(endpoint);
    const staged = await context.stage(registration.bootstrap);
    const proxy = await context.holdingProxy(context.broker.socketPath);
    const dials: net.Socket[] = [];
    const client = context.client([registration.bootstrap.token]);
    // The production trust rule approves the broker's pipe; only then is the dial sent through the holding proxy.
    const relay = context.startRelay(staged.bootstrapFile, client, () => context.dial(proxy.address, dials));
    const lane = await bounded(relay.started, PROOF_DEADLINE_MS, "relay startup through the production readers");
    assert.ok(lane instanceof NativeMcpRecoveringLane);
    await client.initialize(REPLY_DEADLINE_MS);
    await waitFor(() => context.counts().activeConnections === 1, "the hello was admitted; its ready is withheld", REPLY_DEADLINE_MS);
    assert.equal(lane.connected, false);

    // The first listing cannot acquire the held broker: the original staged catalog answers it.
    client.list("startup-list");
    const startup = await client.response("startup-list", PROOF_DEADLINE_MS);
    assert.equal(startup.error, undefined, "no startup error that would make the client end this server");
    assert.deepEqual(startup.result.tools, STARTUP_TOOLS, "exactly the launch's original staged catalog");
    assert.equal(lane.startupCatalogServed, true);
    assert.equal(endpoint.listCalls, 0, "the owner was never reached");
    assert.deepEqual(proxy.relayFrameTypes(), ["native_mcp_hello"], "no request crossed the pipe before ready");

    // A call before ready waits, bounded, for the authenticated broker and is answered "not sent".
    client.call("early-call");
    assert.match((await client.response("early-call", REPLY_DEADLINE_MS)).result.content[0].text, NOT_SENT);
    assert.equal(endpoint.calls.length, 0, "nothing was dispatched before ready");
    assert.deepEqual(proxy.relayFrameTypes(), ["native_mcp_hello"]);

    // The late ready arrives on the same first pipe connection: rediscovery is announced, nothing is replayed.
    proxy.release();
    await waitFor(() => lane.connected, "the late ready was adopted", REPLY_DEADLINE_MS);
    await waitFor(() => client.notified("notifications/tools/list_changed"), "rediscovery announced", REPLY_DEADLINE_MS);
    assert.equal(dials.length, 1, "the same relay leg; no redial");
    assert.equal(lane.recoveries, 0);
    assert.equal(endpoint.listCalls + endpoint.calls.length, 0, "neither the listing nor the early call was replayed");

    // Exactly one call reaches the owner through the broker's named pipe.
    client.call("call", { task: "x" });
    assert.deepEqual((await client.response("call", REPLY_DEADLINE_MS)).result, RAN);
    assert.deepEqual(endpoint.calls, [{ name: "SubtasksStart", arguments: { task: "x" }, threadId: THREAD_A }]);
    assert.deepEqual(proxy.relayRequestOps(), ["call"]);

    // A later listing is the ordinary live path: the broker's own answer.
    client.list("relist");
    assert.deepEqual((await client.response("relist", REPLY_DEADLINE_MS)).result.tools, BROKER_TOOLS);
    assert.equal(endpoint.listCalls, 1);
    assert.equal(endpoint.calls.length, 1);

    client.input.end();
    assert.deepEqual(await bounded(relay.outcome, EXIT_DEADLINE_MS, "relay exit after input end"),
      { status: "ended", reason: "input_ended", laneClosedFirst: false });
    await waitFor(() => context.counts().activeConnections === 0, "the broker observed the lane close", REPLY_DEADLINE_MS);
    assert.equal(fs.existsSync(staged.catalogFile), true, "the relay never consumes the catalog; the lease removes it");
    assert.equal(fs.existsSync(staged.bootstrapFile), true, "a continuity bootstrap is never consumed");
    await context.cleanupLease(staged);
    assert.deepEqual(fs.readdirSync(context.fixture), []);
  });
});

test("#911 real Windows: with all 16 authenticated Codex slots held, capacity is temporary and evicts nobody; one freed slot serves the same relay session exactly one call", native, async () => {
  await withNativeCodexFixture(async (context) => {
    const limit = brokerTest.nativeMcpCodexConnectionLimit;
    assert.equal(limit, 16, "the fixed concurrent bound of a Codex registration");
    const endpoint = new CodexEndpoint();
    const registration = context.register(endpoint);
    const { bootstrap } = registration;
    const staged = await context.stage(bootstrap);

    // Fill every authenticated slot over the real named pipe.
    const incumbents: RawPipeClient[] = [];
    for (let index = 0; index < limit; index += 1) incumbents.push(await context.authenticate(bootstrap));
    assert.equal(context.counts().activeConnections, limit);
    const beyond = await context.helloUntilClosed(encodeNativeMcpHello(bootstrap), "a valid hello beyond the bound");
    assert.deepEqual(beyond.frames, [{ version: 1, type: "native_mcp_capacity" }], "one capacity frame, never ready");
    // Bad credentials at the bound are refused silently: no capacity frame reveals the registration.
    const badToken = await context.helloUntilClosed(variantHello(bootstrap, { token: randomBytes(32).toString("hex") }), "a wrong token at the bound");
    assert.deepEqual(badToken.frames, [], "a wrong token closes silently");
    const stale = await context.helloUntilClosed(variantHello(bootstrap, { generation: randomUUID() }), "a stale generation at the bound");
    assert.deepEqual(stale.frames, [], "a stale generation closes silently");

    // The relay dials the broker's real pipe itself; the seam only records each production dial.
    const dials: net.Socket[] = [];
    const client = context.client([bootstrap.token]);
    const relay = context.startRelay(staged.bootstrapFile, client, (address) => context.dial(address, dials));
    const lane = await bounded(relay.started, PROOF_DEADLINE_MS, "relay startup through the production readers");
    assert.ok(lane instanceof NativeMcpRecoveringLane);
    // Before any tools request (so no failed discovery can be what keeps rechecks running), the
    // capacity answers must outlast the ordinary failure budget. Generic failures would make the
    // lane dormant after maxConsecutiveFailures attempts, with no further dial.
    await waitFor(() => dials.length >= RECOVERY.maxConsecutiveFailures + 1,
      "capacity answers are retried past the ordinary failure budget", REPLY_DEADLINE_MS);
    assert.equal(lane.dormant, false, "capacity is never counted toward the burst");
    assert.equal(lane.isClosed, false);
    assert.equal(lane.connected, false);
    assert.equal(endpoint.listCalls + endpoint.calls.length, 0);
    await client.initialize(REPLY_DEADLINE_MS);

    // Capacity is temporary: the first listing gets the original staged catalog, and nothing is dispatched.
    client.list("startup-list");
    const startup = await client.response("startup-list", PROOF_DEADLINE_MS);
    assert.equal(startup.error, undefined);
    assert.deepEqual(startup.result.tools, STARTUP_TOOLS, "exactly the launch's original staged catalog");
    assert.equal(lane.startupCatalogServed, true);
    client.call("early-call");
    assert.match((await client.response("early-call", REPLY_DEADLINE_MS)).result.content[0].text, NOT_SENT);
    assert.equal(endpoint.listCalls + endpoint.calls.length, 0, "nothing was dispatched while saturated");
    const dialsAfterAnswer = dials.length;
    await waitFor(() => dials.length >= dialsAfterAnswer + 3, "capped rechecks continue while saturated", REPLY_DEADLINE_MS);
    assert.equal(lane.connected, false);
    assert.equal(lane.isClosed, false, "capacity never ends the relay");
    assert.equal(lane.dormant, false, "capacity never exhausts the recovery burst");
    assert.equal(lane.startupFailure, undefined);
    assert.equal(incumbents.some((incumbent) => incumbent.closed), false, "no incumbent was evicted");
    assert.equal(context.counts().activeConnections, limit);

    // Free one slot: the same relay session takes it, announces rediscovery, and stops rechecking.
    incumbents[0]!.socket.destroy();
    await waitFor(() => lane.connected, "the freed slot was taken by the waiting relay", REPLY_DEADLINE_MS);
    await waitFor(() => client.notified("notifications/tools/list_changed"), "rediscovery announced", REPLY_DEADLINE_MS);
    assert.ok(lane.recoveries >= 1, "a later attempt, not the first, connected");
    assert.equal(context.counts().activeConnections, limit, "the relay holds exactly the freed slot");
    assert.equal(incumbents.slice(1).some((incumbent) => incumbent.closed), false, "the other incumbents were not evicted");
    const dialsAtConnect = dials.length;
    await settle(4 * RECOVERY.maxDelayMs);
    assert.equal(dials.length, dialsAtConnect, "rechecks stop once a live lane exists");

    // Exactly one call reaches the owner; a later listing is the broker's own answer.
    client.call("call", { task: "after-capacity" });
    assert.deepEqual((await client.response("call", REPLY_DEADLINE_MS)).result, RAN);
    assert.deepEqual(endpoint.calls, [{ name: "SubtasksStart", arguments: { task: "after-capacity" }, threadId: THREAD_A }]);
    client.list("relist");
    assert.deepEqual((await client.response("relist", REPLY_DEADLINE_MS)).result.tools, BROKER_TOOLS);
    assert.equal(endpoint.listCalls, 1);

    // The bound still holds with the relay inside it, and the relay is not displaced by a newcomer.
    const later = await context.helloUntilClosed(encodeNativeMcpHello(bootstrap), "a valid hello at the bound again");
    assert.deepEqual(later.frames, [{ version: 1, type: "native_mcp_capacity" }]);
    assert.equal(lane.connected, true);
    assert.equal(endpoint.calls.length, 1, "nothing was replayed");

    client.input.end();
    assert.deepEqual(await bounded(relay.outcome, EXIT_DEADLINE_MS, "relay exit after input end"),
      { status: "ended", reason: "input_ended", laneClosedFirst: false });
    for (const incumbent of incumbents) incumbent.socket.destroy();
    await waitFor(() => context.counts().activeConnections === 0, "every connection closed", REPLY_DEADLINE_MS);
    await context.cleanupLease(staged);
    assert.deepEqual(fs.readdirSync(context.fixture), []);
  });
});

test("#911 real Windows: bad credentials, a first-open protocol violation, and a withdrawn startup catalog fail closed with nothing dispatched", native, async () => {
  await withNativeCodexFixture(async (context) => {
    const endpoint = new CodexEndpoint();
    const registration = context.register(endpoint);
    const { bootstrap } = registration;
    const staged = await context.stage(bootstrap);

    // Bad credentials: a protected launch whose bootstrap carries an unregistered token. Its catalog
    // is valid, but the broker's silent refusal suppresses the startup fallback.
    const decoyToken = randomBytes(32).toString("hex");
    const decoy = await context.stage({ ...bootstrap, token: decoyToken });
    const refusedDials: net.Socket[] = [];
    const refusedClient = context.client([bootstrap.token, decoyToken]);
    const refused = context.startRelay(decoy.bootstrapFile, refusedClient, (address) => context.dial(address, refusedDials));
    const refusedLane = await bounded(refused.started, PROOF_DEADLINE_MS, "bad-credential relay startup");
    assert.ok(refusedLane instanceof NativeMcpRecoveringLane);
    await refusedClient.initialize(REPLY_DEADLINE_MS);
    // State, not events, so an already-fired close cannot be missed: a dial that wrote its hello
    // and was then destroyed is one whose silent broker refusal the relay has observed.
    await waitFor(() => refusedDials.some((socket) => socket.bytesWritten > 0 && socket.destroyed),
      "the broker's silent refusal reached the relay", REPLY_DEADLINE_MS);
    refusedClient.list("startup-list");
    assert.equal((await refusedClient.response("startup-list", PROOF_DEADLINE_MS)).error?.code, NATIVE_MCP_ERROR.internalError,
      "a refusal keeps the startup discovery failure");
    assert.equal(refusedLane.startupCatalogServed, false);
    refusedClient.call("refused-call");
    assert.match((await refusedClient.response("refused-call", REPLY_DEADLINE_MS)).result.content[0].text, NOT_SENT);
    assert.equal(context.counts().activeConnections, 0, "no bad-credential connection was admitted");
    refusedClient.input.end();
    assert.deepEqual(await bounded(refused.outcome, EXIT_DEADLINE_MS, "bad-credential relay exit"),
      { status: "ended", reason: "input_ended", laneClosedFirst: false });

    // Protocol: a pipe that answers the hello with something other than ready ends the relay at its first open.
    let scriptedHellos = 0;
    const scripted = await context.scriptedPipe((socket) => socket.once("data", () => {
      scriptedHellos += 1;
      socket.end(`{"version":1,"type":"nope"}\n`);
    }));
    const protocolClient = context.client([bootstrap.token]);
    const protocol = context.startRelay(staged.bootstrapFile, protocolClient, () => context.dial(scripted, []));
    assert.deepEqual(await bounded(protocol.outcome, PROOF_DEADLINE_MS, "protocol relay exit"), { status: "protocol" });
    assert.equal(scriptedHellos, 1, "exactly one open was attempted");
    assert.deepEqual(protocolClient.frames, [], "the client was answered nothing");

    // Withdrawn: the host withdraws the catalog after relay startup, before the first listing.
    const proxy = await context.holdingProxy(context.broker.socketPath);
    const withdrawnClient = context.client([bootstrap.token]);
    const withdrawn = context.startRelay(staged.bootstrapFile, withdrawnClient, () => context.dial(proxy.address, []));
    const withdrawnLane = await bounded(withdrawn.started, PROOF_DEADLINE_MS, "withdrawn-catalog relay startup");
    assert.ok(withdrawnLane instanceof NativeMcpRecoveringLane);
    await withdrawnClient.initialize(REPLY_DEADLINE_MS);
    await waitFor(() => context.counts().activeConnections === 1, "held first ready", REPLY_DEADLINE_MS);
    assert.equal(staged.lease.withdrawStartupCatalog!(), true, "the lease withdrew its staged catalog");
    assert.equal(fs.existsSync(staged.catalogFile), false);
    withdrawnClient.list("startup-list");
    assert.equal((await withdrawnClient.response("startup-list", PROOF_DEADLINE_MS)).error?.code, NATIVE_MCP_ERROR.internalError,
      "a withdrawn catalog is re-verified away before it could answer");
    assert.equal(withdrawnLane.startupCatalogServed, false);
    assert.deepEqual(proxy.relayFrameTypes(), ["native_mcp_hello"], "no request crossed before ready");
    withdrawnClient.input.end();
    assert.deepEqual(await bounded(withdrawn.outcome, EXIT_DEADLINE_MS, "withdrawn-catalog relay exit"),
      { status: "ended", reason: "input_ended", laneClosedFirst: false });

    assert.equal(endpoint.listCalls + endpoint.calls.length, 0, "no denial path ever reached the owner");
    await waitFor(() => context.counts().activeConnections === 0, "every lane closed", REPLY_DEADLINE_MS);
    await context.cleanupLease(decoy);
    await context.cleanupLease(staged);
    assert.deepEqual(fs.readdirSync(context.fixture), []);
  });
});

// ---------------------------------------------------------------------------
// Portable checks of the owned child wrapper above. They run on every host
// (on Windows the forced path is the real taskkill /T) and prove nothing about
// the relay, the broker, or Windows ACLs.

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

test("portable: the relay child wrapper withholds secret-bearing output and reports only allowlisted closed codes", { timeout: 60_000 }, async () => {
  const secret = randomBytes(32).toString("hex");
  // The secret reaches the stand-in through stdin, never argv or env, and is
  // written back split across two writes.
  const echo = new RelayChild(process.execPath, ["-e", `
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const value = input.trim();
      process.stdout.write('{"jsonrpc":"2.0","id":0,"result":"' + value.slice(0, 7));
      setTimeout(() => { process.stdout.write(value.slice(7) + '"}\\n'); process.stderr.write("x " + value + "\\n"); }, 50);
    });
  `], { PATH: process.env.PATH ?? "" }, [secret]);
  try {
    echo.child.stdin!.end(`${secret}\n`);
    await bounded(echo.exited, 30_000, "echo stand-in exit");
    for (const read of [() => echo.frames(), () => echo.closedCode(), () => echo.stdoutLength]) {
      assert.throws(read, (error: unknown) => error instanceof Error && error.message === WITHHELD && !error.message.includes(secret));
    }
  } finally {
    await echo.stop();
  }

  // The same secret hidden behind JSON Unicode escapes: invisible in the raw
  // stream, caught once decoded, and never returned or printed.
  const escaped = new RelayChild(process.execPath, ["-e", `
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const hidden = [...input.trim()].map((c) => "\\\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
      process.stdout.write('{"jsonrpc":"2.0","id":0,"result":{"text":"' + hidden + '"}}\\n');
    });
  `], { PATH: process.env.PATH ?? "" }, [secret]);
  try {
    escaped.child.stdin!.end(`${secret}\n`);
    await bounded(escaped.exited, 30_000, "escaped stand-in exit");
    assert.ok(escaped.stdoutLength > 0, "the raw stream itself did not contain the secret");
    assert.throws(() => escaped.frames(), (error: unknown) => error instanceof Error && error.message === WITHHELD && !error.message.includes(secret));
    assert.throws(() => parseScreenedJson(`{"t":"\\u${secret.charCodeAt(0).toString(16).padStart(4, "0")}${secret.slice(1)}"}`, [secret], "a definition"),
      (error: unknown) => error instanceof Error && error.message === WITHHELD);
  } finally {
    await escaped.stop();
  }

  const coded = new RelayChild(process.execPath, ["-e", `
    process.stderr.write(process.argv[1] === "known" ? "pi-review-gate native MCP relay: bootstrap_invalid\\n" : "free text\\n");
    process.stdout.write("not json\\n");
  `, "known"], { PATH: process.env.PATH ?? "" }, [secret]);
  const unknown = new RelayChild(process.execPath, ["-e", `process.stderr.write("pi-review-gate native MCP relay: made_up\\n");`],
    { PATH: process.env.PATH ?? "" }, [secret]);
  try {
    await bounded(Promise.all([coded.exited, unknown.exited]), 30_000, "coded stand-in exits");
    assert.equal(coded.closedCode(), "bootstrap_invalid");
    assert.throws(() => coded.frames(), /non-JSON line \(content withheld\)/u);
    assert.equal(unknown.closedCode(), "<unrecognized stderr withheld>");
  } finally {
    await coded.stop();
    await unknown.stop();
  }
});

test("portable: relay child teardown settles a graceful exit, and terminates a child blocked in a synchronous helper as a tree", { timeout: 120_000 }, async () => {
  // Graceful: input end lets the child exit on its own; no tree termination.
  const graceful = new RelayChild(process.execPath, ["-e", `process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`],
    { PATH: process.env.PATH ?? "" }, []);
  await graceful.stop(10_000);
  assert.deepEqual(await graceful.exited, { code: 0, signal: null });

  // Forced: the stand-in blocks in spawnSync on a long-lived grandchild, the
  // same shape as a relay blocked on the production ACL helper. Its stdin end
  // is never observed, so only the owned tree teardown can settle both.
  const scratch = fs.mkdtempSync(path.join(tmpdir(), "prg-relay-tree-"));
  const pidFile = path.join(scratch, "grandchild.pid");
  let grandchild: number | undefined;
  const blocked = new RelayChild(process.execPath, ["-e", `
    const { spawnSync } = require("node:child_process");
    spawnSync(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);", process.argv[1]],
      { stdio: "ignore", timeout: 110000, windowsHide: true });
  `, pidFile], { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }, []);
  const recordedPid = (): number | undefined => {
    const text = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8") : "";
    const pid = Number(text);
    return text.length > 0 && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  };
  try {
    await waitFor(() => recordedPid() !== undefined, "the blocked grandchild to start", 30_000);
    grandchild = recordedPid()!;
    assert.equal(processAlive(grandchild), true);
  } finally {
    // The one bounded tree stop, on success and on startup failure alike. Only
    // after the stop is confirmed AND every recorded grandchild is observed
    // gone is anything removed; otherwise the fixture stays and is reported.
    try {
      await blocked.stop(grandchild === undefined ? 0 : 200);
      // A grandchild that recorded itself after the startup wait still counts.
      grandchild ??= recordedPid();
      if (grandchild !== undefined) {
        await waitFor(() => !processAlive(grandchild!), "the blocked helper stand-in to be terminated with its tree", 15_000);
      }
    } catch (cause) {
      throw new Error(`relay tree settlement unconfirmed; fixture left in place: ${scratch}`, { cause });
    }
    fs.rmSync(pidFile, { force: true });
    fs.rmdirSync(scratch);
  }
  assert.equal(blocked.settled, true, "the blocked relay stand-in settled");
});
