/**
 * Focused coverage for the host-minted `nvs1` viewer scope token family
 * (src/session-host/native-input-origin.ts): a bounded commitment to one
 * viewer's immutable input-scope facts under one registration.
 *
 * These are pure derivation tests: no stream, no timers, no child, and no
 * transport. They prove the token commits to every fact, verifies only against
 * the CURRENT facts under THIS registration's key, refuses malformed input
 * without throwing, and never exposes the registration secret. A token is
 * descriptive and echoable, never a grant, and nothing here asserts any input or
 * copy authority — the host's own live-record and mode checks stay authoritative.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  mintNativeViewerScopeToken,
  parseNativeViewerScopeToken,
  verifyNativeViewerScopeToken,
  NATIVE_INPUT_VIEWER_SCOPE_TOKEN_CHARS,
  type NativeViewerScopeFacts,
} from "../src/session-host/native-input-origin";
import type { SessionHostBootstrap } from "../src/session-host/protocol";

const bootstrap: SessionHostBootstrap = {
  version: 1,
  instanceId: "11111111-1111-1111-1111-111111111111",
  generation: "22222222-2222-2222-2222-222222222222",
  token: "ab".repeat(32),
  socketPath: "/synthetic/broker.sock",
};

/** One viewer scope fact set for the pure commitment helpers. */
function scopeFacts(overrides: Partial<NativeViewerScopeFacts> = {}): NativeViewerScopeFacts {
  return {
    hostRunId: "host-run-1",
    viewerId: "viewer-1",
    viewerRevision: 1,
    rowId: "row-1",
    registrationIdentity: bootstrap.instanceId,
    registrationGeneration: bootstrap.generation,
    nativeSessionId: "conversation-a",
    nativeSessionEpoch: 1,
    cols: 80,
    rows: 24,
    geometryRevision: 0,
    ...overrides,
  };
}

test("a viewer scope token commits to the host's own facts and fits the existing origin bound", () => {
  const minted = mintNativeViewerScopeToken(bootstrap, scopeFacts());
  assert.ok(typeof minted === "string");
  const token = minted as string;
  assert.match(token, /^nvs1\.viewer-1\.[0-9a-f]{32}$/);
  assert.ok(token.length <= NATIVE_INPUT_VIEWER_SCOPE_TOKEN_CHARS, "a minted token stays inside its bound");
  assert.equal(token.split(".").length, 3, "tag, one opaque handle, one commitment, nothing else");
  assert.equal(token.includes(bootstrap.token), false, "the registration secret never appears in a token");
  assert.equal(token.includes(bootstrap.generation), false);
  assert.deepEqual(parseNativeViewerScopeToken(token), { viewerId: "viewer-1" });
  assert.equal(Object.isFrozen(parseNativeViewerScopeToken(token)), true);
  assert.equal(verifyNativeViewerScopeToken(bootstrap, token, scopeFacts()), true);
  assert.equal(verifyNativeViewerScopeToken(bootstrap, token, scopeFacts({ hostRunId: "host-run-2" })), false,
    "another host run's viewer cannot spend this scope");
});

test("scope verification refuses every stale fact, foreign registration and uncanonical token", () => {
  const token = mintNativeViewerScopeToken(bootstrap, scopeFacts()) as string;

  // Every committed fact is load-bearing: changing any one of them (including an
  // ABA geometry change that lands back on the same size) verifies to false.
  for (const stale of [
    scopeFacts({ viewerId: "viewer-2" }),
    scopeFacts({ viewerRevision: 2 }),
    scopeFacts({ hostRunId: "host-run-2" }),
    scopeFacts({ rowId: "row-2" }),
    scopeFacts({ registrationIdentity: "99999999-9999-9999-9999-999999999999" }),
    scopeFacts({ registrationGeneration: "88888888-8888-8888-8888-888888888888" }),
    scopeFacts({ nativeSessionId: "conversation-b" }),
    scopeFacts({ nativeSessionEpoch: 2 }),
    scopeFacts({ cols: 81 }),
    scopeFacts({ rows: 25 }),
    // Resized away and back to the identical size: still a newer geometry.
    scopeFacts({ geometryRevision: 1 }),
  ]) {
    assert.equal(verifyNativeViewerScopeToken(bootstrap, token, stale), false,
      `${JSON.stringify(stale)} is not the committed scope`);
  }

  // A different registration derives a different commitment for identical facts.
  for (const foreign of [
    { ...bootstrap, token: "cd".repeat(32) },
    { ...bootstrap, instanceId: "77777777-7777-7777-7777-777777777777" },
    { ...bootstrap, generation: "66666666-6666-6666-6666-666666666666" },
  ]) {
    assert.equal(verifyNativeViewerScopeToken(foreign, token, scopeFacts()), false);
    assert.notEqual(mintNativeViewerScopeToken(foreign, scopeFacts()), token);
  }

  // Parsing is only a lookup aid; a well-formed but unauthenticated token verifies
  // to false, and an uncanonical token never yields a handle at all.
  const flipped = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
  assert.equal(verifyNativeViewerScopeToken(bootstrap, flipped, scopeFacts()), false);
  assert.deepEqual(parseNativeViewerScopeToken(flipped), { viewerId: "viewer-1" });
  const forged = `nvs1.viewer-1.${"0".repeat(32)}`;
  assert.equal(verifyNativeViewerScopeToken(bootstrap, forged, scopeFacts()), false);
  for (const junk of [
    "", "nvs1.viewer-1", `nvs1.viewer-1.${"a".repeat(31)}`, `nvs1.viewer-1.${"a".repeat(33)}`,
    `nvs1.viewer-1.${"A".repeat(32)}`, "nvs1..".concat("a".repeat(32)), `nvs1.viewer-1.extra.${"a".repeat(32)}`,
    `nvs2.viewer-1.${"a".repeat(32)}`, `nvs1.vi ewer.${"a".repeat(32)}`, `nvs1.viewer-1.${"a".repeat(32)}\n`,
    `nvs1.viewer-1.${"g".repeat(32)}`, `${token}\n`, token.toUpperCase(),
    null, undefined, 7, { viewerId: "viewer-1" }, Symbol.iterator,
  ]) {
    assert.equal(parseNativeViewerScopeToken(junk), undefined);
    assert.equal(verifyNativeViewerScopeToken(bootstrap, junk, scopeFacts()), false);
  }

  // The handle itself is bounded, so a hostile identity can never widen the token.
  assert.equal(mintNativeViewerScopeToken(bootstrap, scopeFacts({ viewerId: `${"v".repeat(64)}x` })), undefined);
  assert.equal(mintNativeViewerScopeToken(bootstrap, scopeFacts({ viewerId: "" })), undefined);
  assert.equal(mintNativeViewerScopeToken(bootstrap, scopeFacts({ viewerId: "has space" })), undefined);
});

test("scope minting and verification fail closed on malformed facts and registrations without throwing", () => {
  for (const bad of [
    undefined, null, 7, "facts", [],
    { ...scopeFacts(), extra: 1 },
    Object.fromEntries(Object.entries(scopeFacts()).filter(([key]) => key !== "hostRunId")),
    { ...scopeFacts(), hostRunId: "" },
    { ...scopeFacts(), hostRunId: "\u0000run" },
    { ...scopeFacts(), hostRunId: "r".repeat(200) },
    { ...scopeFacts(), viewerRevision: -1 },
    { ...scopeFacts(), viewerRevision: 1.5 },
    { ...scopeFacts(), nativeSessionEpoch: 0 },
    { ...scopeFacts(), nativeSessionEpoch: "1" },
    { ...scopeFacts(), cols: 0 },
    { ...scopeFacts(), rows: -1 },
    { ...scopeFacts(), geometryRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...scopeFacts(), registrationGeneration: "" },
  ]) {
    assert.equal(mintNativeViewerScopeToken(bootstrap, bad as unknown as NativeViewerScopeFacts), undefined);
    assert.equal(verifyNativeViewerScopeToken(bootstrap, "nvs1.viewer-1.".concat("a".repeat(32)),
      bad as unknown as NativeViewerScopeFacts), false);
  }

  // A malformed registration mints nothing and verifies nothing; it never throws
  // into an input path and never falls back to another key.
  const broken = { ...bootstrap, token: "not-hex" } as unknown as typeof bootstrap;
  assert.equal(mintNativeViewerScopeToken(broken, scopeFacts()), undefined);
  assert.equal(verifyNativeViewerScopeToken(broken, "nvs1.viewer-1.".concat("a".repeat(32)), scopeFacts()), false);

  // Minting is a pure derivation: no state, no nonce, and no counter.
  assert.equal(mintNativeViewerScopeToken(bootstrap, scopeFacts()), mintNativeViewerScopeToken(bootstrap, scopeFacts()));
});

test("scope commitments preserve the protocol's native session ID domain", () => {
  // The protocol's own native identity domain is opaque text bounded in UTF-8
  // bytes, control-free and path-free — it is NOT ASCII-only. A valid identity
  // still describes a scope, and the commitment covers its exact bytes.
  for (const sessionId of ["conversation-雪", "n".repeat(256)]) {
    const facts = scopeFacts({ nativeSessionId: sessionId });
    const token = mintNativeViewerScopeToken(bootstrap, facts);
    assert.equal(typeof token, "string", "a valid identity still describes a scope");
    assert.equal(verifyNativeViewerScopeToken(bootstrap, token, facts), true);
    assert.equal(verifyNativeViewerScopeToken(bootstrap, token,
      scopeFacts({ nativeSessionId: `${sessionId}-other` })), false,
    "another conversation identity is a different scope");
  }

  // An identity the protocol itself rejects still mints nothing.
  assert.equal(mintNativeViewerScopeToken(bootstrap, scopeFacts({ nativeSessionId: "" })), undefined);
  assert.equal(mintNativeViewerScopeToken(bootstrap, scopeFacts({ nativeSessionId: "a/b" })), undefined);
  assert.equal(mintNativeViewerScopeToken(bootstrap, scopeFacts({ nativeSessionId: "a\u0000b" })), undefined);
  assert.equal(mintNativeViewerScopeToken(bootstrap, scopeFacts({ nativeSessionId: "n".repeat(257) })), undefined);
});
