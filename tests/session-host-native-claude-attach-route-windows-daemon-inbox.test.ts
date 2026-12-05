/**
 * Portable contract tests for the attach route store's separate Windows daemon
 * inbox lane (#911/#912): the pure bounded-reader document validator
 * (`nativeClaudeAttachRouteFromVerifiedWindowsBytes`), the pure tuple/seed
 * helpers over a candidate-bearing route, and the preserving rearm operation's
 * refusals that happen before any I/O (its preservation itself is proven by the
 * native Windows store suite). No filesystem, DACL, or handle
 * behavior is exercised here (the native Windows suites prove those); every
 * document below is built with the store's own documented encoding from
 * synthetic values only.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { canonicalStableJson } from "../src/canonical-json";
import {
  NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT,
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  isNativeClaudeAttachRouteForSeed,
  isNativeClaudeAttachRouteForTarget,
  nativeClaudeAttachRouteFromVerifiedWindowsBytes,
  rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox,
  type NativeClaudeAttachRoute,
  type NativeClaudeAttachSeed,
} from "../src/session-host/native-claude-attach-routing-store";
import { parseNativeHookBootstrap } from "../src/session-host/native-hook-protocol";
import { parseNativeMcpBootstrap } from "../src/session-host/native-mcp-protocol";

const LAUNCH_ID = "0123456789abcdef0123456789abcdef";
const OTHER_LAUNCH_ID = "fedcba9876543210fedcba9876543210";
const SECRET = "5".repeat(64);
const OTHER_SECRET = "6".repeat(64);
const SEED_DOMAIN = "pi-review-gate-native-claude-attach-seed:v1";
const WORKSPACE = process.platform === "win32" ? "C:\\work\\project" : "/work/project";
const PROVIDER_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const NEXT_PROVIDER_ID = "6a1f3e2d-4b5c-4d6e-8f70-819a2b3c4d5e";
const PIPE = `\\\\.\\pipe\\prg-st-${"0123456789abcdef".repeat(2)}`;
const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
const DAEMON_ENDPOINT = "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox";
const DAEMON_TOKEN = "synthetic-daemon-token-0123456789";
const UPDATED_AT = "2026-01-01T00:00:00.000Z";

const MCP = parseNativeMcpBootstrap({
  version: 1, type: "native_mcp_bootstrap", socketPath: PIPE, generation: GENERATION,
  instanceId: "11111111-2222-4333-8444-555555555555", backend: "claude", token: "a".repeat(64),
});
const STATUS = parseNativeHookBootstrap({
  version: 1, socketPath: PIPE, generation: GENERATION,
  instanceId: "22222222-3333-4444-8555-666666666666", backend: "claude", token: "b".repeat(64),
});

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

function seed(launchId = LAUNCH_ID, secret = SECRET): NativeClaudeAttachSeed {
  return { version: 1, launchId, secret, createdAt: UPDATED_AT };
}

function seedBytes(value: NativeClaudeAttachSeed = seed()): Buffer {
  return Buffer.from(`${JSON.stringify({
    format: NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT, version: 1, launchId: value.launchId, secret: value.secret, createdAt: value.createdAt,
  })}\n`, "utf8");
}

function candidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sessionId: PROVIDER_ID, endpoint: DAEMON_ENDPOINT, hookToken: DAEMON_TOKEN, ...overrides };
}

interface DocumentFields {
  readonly launchId?: string;
  readonly secret?: string;
  readonly providerConversationId?: string;
  readonly inbox?: unknown;
  readonly windowsDaemonInbox?: unknown;
}

/** The unsigned record in the store's member order. */
function unsignedRecord(fields: DocumentFields = {}): Record<string, unknown> {
  return {
    format: NATIVE_CLAUDE_ATTACH_ROUTE_FORMAT,
    version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
    revision: 1,
    launchId: fields.launchId ?? LAUNCH_ID,
    launchSecretSha256: sha256(`${SEED_DOMAIN}\n${fields.secret ?? SECRET}`),
    workspace: WORKSPACE,
    slotId: "slot-1",
    providerConversationId: fields.providerConversationId ?? PROVIDER_ID,
    mcpBootstrap: MCP,
    statusBootstrap: STATUS,
    ...(fields.inbox === undefined ? {} : { inbox: fields.inbox }),
    ...(fields.windowsDaemonInbox === undefined ? {} : { windowsDaemonInbox: fields.windowsDaemonInbox }),
    updatedAt: UPDATED_AT,
  };
}

/** One honestly digested document text (its own integrity always matches). */
function routeText(fields: DocumentFields = {}): string {
  const unsigned = unsignedRecord(fields);
  return `${JSON.stringify({ ...unsigned, integritySha256: sha256(canonicalStableJson(unsigned)) })}\n`;
}

const verify = (text: string, launchId = LAUNCH_ID, seedValue = seed()): NativeClaudeAttachRoute | undefined =>
  nativeClaudeAttachRouteFromVerifiedWindowsBytes(launchId, seedBytes(seedValue), Buffer.from(text, "utf8"));

/** The full route the host's typed read returns for `routeText(fields)`. */
function hostRoute(fields: DocumentFields = {}): NativeClaudeAttachRoute {
  const { format: _format, ...rest } = unsignedRecord(fields);
  return { ...rest, ownerConversationId: fields.providerConversationId ?? PROVIDER_ID } as unknown as NativeClaudeAttachRoute;
}

const TARGET = { workspace: WORKSPACE, slotId: "slot-1", providerConversationId: PROVIDER_ID } as const;

test("the bounded validator accepts the exact candidate-bearing document and never projects the candidate", () => {
  assert.ok(MCP !== undefined && STATUS !== undefined);
  const plain = verify(routeText());
  assert.ok(plain !== undefined, "a route without a candidate still validates");
  const projected = verify(routeText({ windowsDaemonInbox: candidate() }));
  assert.ok(projected !== undefined, "a route with a valid candidate validates");
  assert.equal("windowsDaemonInbox" in projected!, false, "the relay projection withholds the candidate");
  assert.equal(JSON.stringify(projected).includes(DAEMON_TOKEN), false);
  assert.equal(JSON.stringify(projected).includes("prg-synthetic-daemon-inbox"), false);
  // Apart from the withheld candidate (and the integrity digest it covers), the projection is the same route.
  assert.deepEqual({ ...projected, updatedAt: UPDATED_AT }, { ...plain, updatedAt: UPDATED_AT });
});

test("the bounded validator refuses malformed, POSIX-shaped, foreign, mixed, or tampered candidates", () => {
  const honest = routeText({ windowsDaemonInbox: candidate() });
  const refused: Array<[string, string]> = [
    // Tamper without a matching digest.
    [honest.replace(DAEMON_TOKEN, "synthetic-daemon-token-replaced00"), "token tamper breaks integrity"],
    // Honestly digested, but outside the closed grammar or the exact session rule.
    [routeText({ windowsDaemonInbox: candidate({ endpoint: "/tmp/prg-claude-inbox.sock" }) }), "POSIX socket endpoint"],
    [routeText({ windowsDaemonInbox: candidate({ endpoint: "\\\\.\\pipe\\prg-not-local" }) }), "non-LOCAL pipe"],
    [routeText({ windowsDaemonInbox: candidate({ endpoint: "\\\\.\\pipe\\LOCAL\\a\\b" }) }), "two segments"],
    [routeText({ windowsDaemonInbox: candidate({ hookToken: "short" }) }), "short token"],
    [routeText({ windowsDaemonInbox: candidate({ hookToken: "bad token 0123456789" }) }), "token alphabet"],
    [routeText({ windowsDaemonInbox: candidate({ sessionId: NEXT_PROVIDER_ID }) }), "previous conversation's candidate"],
    [routeText({
      providerConversationId: PROVIDER_ID.toUpperCase(), windowsDaemonInbox: candidate({ sessionId: PROVIDER_ID.toUpperCase() }),
    }), "non-canonical UUID spelling"],
    [routeText({ windowsDaemonInbox: { sessionId: PROVIDER_ID, socketPath: DAEMON_ENDPOINT, hookToken: DAEMON_TOKEN } }), "POSIX keys"],
    [routeText({ windowsDaemonInbox: { ...candidate(), extra: 1 } }), "extra key"],
    [routeText({ windowsDaemonInbox: { endpoint: DAEMON_ENDPOINT, hookToken: DAEMON_TOKEN } }), "half triple"],
    [routeText({ windowsDaemonInbox: [DAEMON_ENDPOINT] }), "non-record"],
    [routeText({
      windowsDaemonInbox: candidate(), inbox: { sessionId: PROVIDER_ID, socketPath: "/tmp/prg-claude-inbox.sock", hookToken: "c0ffee".repeat(8) },
    }), "both inbox families"],
    // Duplicate, escaped-equivalent member inside the candidate.
    [honest.replace(`"hookToken":"${DAEMON_TOKEN}"`, `"hookToken":"${DAEMON_TOKEN}","\\u0068ookToken":"${DAEMON_TOKEN}"`), "escaped duplicate"],
    // Bound to another launch's seed.
    [routeText({ windowsDaemonInbox: candidate(), secret: OTHER_SECRET }), "foreign seed"],
  ];
  for (const [text, label] of refused) {
    assert.notEqual(text, honest, label);
    assert.equal(verify(text), undefined, label);
  }
  // A document for another launch never validates under this launch, and vice versa.
  assert.equal(verify(routeText({ launchId: OTHER_LAUNCH_ID, windowsDaemonInbox: candidate() })), undefined);
  assert.equal(verify(honest, OTHER_LAUNCH_ID, seed(OTHER_LAUNCH_ID)), undefined);
  assert.ok(verify(honest) !== undefined, "the honest document still validates");
});

test("a candidate-bearing route keeps its exact tuple and seed binding, and a relabelled candidate invalidates it", () => {
  const route = hostRoute({ windowsDaemonInbox: candidate() });
  assert.equal(isNativeClaudeAttachRouteForTarget(route, TARGET), true);
  assert.equal(isNativeClaudeAttachRouteForTarget(route, { ...TARGET, providerConversationId: NEXT_PROVIDER_ID }), false);
  assert.equal(isNativeClaudeAttachRouteForSeed(route, seed()), true);
  assert.equal(isNativeClaudeAttachRouteForSeed(route, seed(LAUNCH_ID, OTHER_SECRET)), false);
  const relabelled = { ...route, windowsDaemonInbox: candidate({ sessionId: NEXT_PROVIDER_ID }) } as unknown as NativeClaudeAttachRoute;
  assert.equal(isNativeClaudeAttachRouteForTarget(relabelled, TARGET), false, "a relabelled candidate invalidates the route");
  const posixShaped = { ...route, windowsDaemonInbox: candidate({ endpoint: "/tmp/prg-claude-inbox.sock" }) } as unknown as NativeClaudeAttachRoute;
  assert.equal(isNativeClaudeAttachRouteForTarget(posixShaped, TARGET), false);
});

test("the preserving rearm is Windows-opt-in only and never accepts a caller-supplied candidate", async () => {
  // No state root exists at this path: every case below refuses before any I/O.
  const stateRoot = process.platform === "win32" ? "C:\\prg-never-created\\session-host" : "/prg-never-created/session-host";
  const input = {
    workspace: WORKSPACE, slotId: "slot-1", providerConversationId: PROVIDER_ID, mcpBootstrap: MCP!, statusBootstrap: STATUS!,
  };
  // Without the explicit Windows policy (and on every POSIX host) there is no Windows lane.
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, seed(), input),
    { status: "refused", reason: "unsupported-platform" });
  assert.deepEqual(await rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, seed(),
    { ...input, windowsDaemonInbox: candidate() } as never), { status: "refused", reason: "unsupported-platform" });
});
