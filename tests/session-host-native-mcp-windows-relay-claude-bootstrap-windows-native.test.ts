/**
 * #682 real Windows native MCP broker-to-relay bootstrap acceptance (Claude):
 * production ACL staging, the broker's real named pipe, and a genuine relay
 * subprocess serve one authenticated list and call, once; replay and an
 * unprotected bootstrap are refused, and owned lease cleanup leaves nothing.
 * One real Windows case per file (#935). Scope, secret hygiene, ownership, and
 * the acceptance command live in
 * ./session-host-native-mcp-windows-relay-native-support.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";

import {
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
import { encodeNativeMcpBootstrap, isNativeMcpLocalPipeAddress } from "../src/session-host/native-mcp-protocol";
import { NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, windowsNativeMcpClaimPath } from "../src/session-host/native-mcp-relay";
import type {
  NativeMcpCallToolRequest,
  NativeMcpCallToolResult,
  NativeMcpListToolsRequest,
  NativeMcpToolDescriptor,
  NativeMcpToolEndpoint,
} from "../src/session-host/native-mcp-stdio";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import {
  BROKER_DISPOSE_DEADLINE_MS, EXIT_DEADLINE_MS, REPLY_DEADLINE_MS, RelayChild, allocateFixtureRoot, bootstrapFileOf, bounded,
  native, parseScreenedJson, refusalReason, relayEnvironment, waitFor, type FixtureRootReceipt, type Json,
} from "./session-host-native-mcp-windows-relay-native-support";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

/** The relay runs the real helper's artifact proofs before it may dial. */
const RELAY_STARTUP_DEADLINE_MS = 2 * 60_000;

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

test("real Windows: production ACL staging, the broker's named pipe, and a subprocess relay serve one authenticated list and call, once", native, async () => {
  // Shared transport only. The owning host lane's Windows gate is on as an
  // activation candidate; nothing in this test arms it, and this test is not
  // evidence of a real provider launch through it.
  assert.equal(NATIVE_MANAGED_HOST_LANE_SUPPORTED_PLATFORMS.includes("win32"), true);

  const policy = createPeerStatePermissionPolicy({ platform: "win32" });
  const children: RelayChild[] = [];
  let fixture: string | undefined;
  let fixtureReceipt: FixtureRootReceipt | undefined;
  let broker: NativeMcpStatusBroker | undefined;
  let registration: NativeMcpRegistration | undefined;
  let lease: NativeMcpArtifactLease | undefined;
  let leaseCleaned = false;
  let passed = false;
  // The decoy is this file's own object, and the receipt that created its
  // directory is the only thing that removes it (#921 pass 2 F2).
  const decoyName = "unprotected-bootstrap.json";
  let ownedDecoy: fs.BigIntStats | undefined;

  try {
    // Owned fixture parent: the runner's temporary root (long-name canonical
    // spelling, so Node and the helper agree), used as given — #921 removed the
    // ancestry walk, so no directory above the artifact is proved or even read.
    // The fresh child keeps its exclusive-creation path (never re-resolved) and
    // is then given and proven a private DACL by the same policy. A refusal
    // here is product evidence (the fixed reason), never a skip.
    const base = fs.realpathSync.native(tmpdir());
    fixtureReceipt = allocateFixtureRoot(policy, path.join(base, "prg-mcp-native-"));
    fixture = fixtureReceipt.path;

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
      assert.fail(`production Windows staging was declined (${outcome.reason}${outcome.rollback === undefined ? "" : ", rollback preserved entries"})`);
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
    // Its token is a fresh unregistered value, never the broker's. It sits
    // directly under the already-private fixture root, so it inherits that root's
    // DACL and stays just as unprotected, and the receipt that made the directory
    // is what later removes it (#921 pass 2 F2).
    const unprotected = path.join(fixture, decoyName);
    const decoyToken = randomBytes(32).toString("hex");
    const decoy = encodeNativeMcpBootstrap({ ...registration.bootstrap, token: decoyToken });
    const decoyFd = fs.openSync(unprotected, "wx");
    try {
      // The identity comes from the descriptor that exclusively created the file,
      // never from a later lookup of the name.
      ownedDecoy = fs.fstatSync(decoyFd, { bigint: true });
      fs.writeFileSync(decoyFd, decoy);
    } finally {
      fs.closeSync(decoyFd);
    }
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
    fixtureReceipt.removeFile(decoyName, ownedDecoy!);
    ownedDecoy = undefined;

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
      if (ownedDecoy !== undefined) {
        try {
          // Removal is bound to the recorded identity through the fixture receipt in
          // teardown as well: no pathname unlink, so a replacement of the name
          // cannot be deleted as though it were ours (#921 pass 2 F2).
          fixtureReceipt!.removeFile(decoyName, ownedDecoy);
          ownedDecoy = undefined;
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
        // Identity-bound and nonrecursive: a replacement at the fixture name is
        // left in place and reported, never deleted (#921 pass 1 F3). Anything a
        // lease deliberately preserved keeps the root non-empty, so it stays too.
        fixtureReceipt?.removeEmpty();
      } catch (error) {
        errors.push(new Error(`the owned fixture was left in place: the identity-bound removal refused (${(error as NodeJS.ErrnoException).code ?? String(error)}): ${fixture}`));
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
