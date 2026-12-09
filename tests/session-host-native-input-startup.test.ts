import assert from "node:assert/strict";
import test from "node:test";

import {
  mintNativeViewerScopeToken,
  mintNativeViewerStartupScopeToken,
  parseNativeViewerScopeToken,
  parseNativeViewerStartupScopeToken,
  verifyNativeViewerScopeToken,
  verifyNativeViewerStartupScopeToken,
  type NativeViewerScopeFacts,
  type NativeViewerStartupScopeFacts,
} from "../src/session-host/native-input-origin";
import {
  SESSION_CONTENT_IMPLEMENTABLE_OPTIONAL_CAPABILITIES,
  SESSION_CONTENT_KNOWN_OPTIONAL_CAPABILITIES,
  SESSION_CONTENT_MAJOR,
  SESSION_CONTENT_MINOR,
  SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY,
  SESSION_CONTENT_NATIVE_IO_CAPABILITY,
  SESSION_CONTENT_REQUIRED_CAPABILITY,
  SESSION_CONTENT_SERVICE,
  decodeSessionContentFrame,
  encodeSessionContentFrame,
  isNativeIoStartupSource,
  negotiateSessionContentHello,
  nativeIoSourceEquals,
  reviewSessionContentHelloAck,
  type NativeIoSource,
  type NativeIoStartupSource,
  type SessionContentFrame,
} from "../src/session-host/network/session-content-protocol";
import type { SessionHostBootstrap } from "../src/session-host/protocol";
import type { TerminalInputModes } from "../src/session-host/terminal-surface";

/**
 * Focused source regressions for startup-phase native input (issue 389): the
 * separate `nvst1` token domain and the optional wire capability with its
 * coherence rules. The child-side startup arming and the strict framed stdin
 * left with the input framing they belonged to (#933); what stays is the
 * host-side description of a row's startup phase and the wire contract that
 * carries it. Pure, in-process, no PTY or socket.
 */

const BOOTSTRAP = {
  version: 1,
  socketPath: "/nonexistent/startup-test.sock",
  token: "ab".repeat(32),
  instanceId: "0a1b2c3d-0000-4000-8000-00000000aaaa",
  generation: "0a1b2c3d-0000-4000-8000-00000000bbbb",
} as unknown as SessionHostBootstrap;

const STARTUP_FACTS: NativeViewerStartupScopeFacts = Object.freeze({
  hostRunId: "run-1",
  viewerId: "viewer-1",
  viewerRevision: 2,
  rowId: "row-1",
  registrationIdentity: "0a1b2c3d-0000-4000-8000-00000000aaaa",
  registrationGeneration: "0a1b2c3d-0000-4000-8000-00000000bbbb",
  cols: 80,
  rows: 24,
  geometryRevision: 3,
});

const CONVERSATION_FACTS: NativeViewerScopeFacts = Object.freeze({
  hostRunId: STARTUP_FACTS.hostRunId,
  viewerId: STARTUP_FACTS.viewerId,
  viewerRevision: STARTUP_FACTS.viewerRevision,
  rowId: STARTUP_FACTS.rowId,
  registrationIdentity: STARTUP_FACTS.registrationIdentity,
  registrationGeneration: STARTUP_FACTS.registrationGeneration,
  nativeSessionId: "conversation-a",
  nativeSessionEpoch: 1,
  cols: STARTUP_FACTS.cols,
  rows: STARTUP_FACTS.rows,
  geometryRevision: STARTUP_FACTS.geometryRevision,
});

test("tokens: nvst1 is a separate commitment domain that never parses or verifies as nvs1", () => {
  const startup = mintNativeViewerStartupScopeToken(BOOTSTRAP, STARTUP_FACTS);
  const conversation = mintNativeViewerScopeToken(BOOTSTRAP, CONVERSATION_FACTS);
  assert.ok(startup);
  assert.ok(conversation);
  assert.match(startup, /^nvst1\.viewer-1\.[0-9a-f]{32}$/);
  assert.match(conversation, /^nvs1\.viewer-1\.[0-9a-f]{32}$/);
  assert.equal(parseNativeViewerScopeToken(startup), undefined, "the copy router cannot parse a startup token");
  assert.equal(parseNativeViewerStartupScopeToken(conversation), undefined);
  assert.equal(verifyNativeViewerScopeToken(BOOTSTRAP, startup, CONVERSATION_FACTS), false);
  assert.equal(verifyNativeViewerStartupScopeToken(BOOTSTRAP, conversation, STARTUP_FACTS), false);
  assert.equal(verifyNativeViewerStartupScopeToken(BOOTSTRAP, startup, STARTUP_FACTS), true);
  const changes: Array<Partial<NativeViewerStartupScopeFacts>> = [
    { hostRunId: "run-2" }, { viewerRevision: 3 }, { rowId: "row-2" },
    { cols: 81 }, { rows: 25 }, { geometryRevision: 4 },
  ];
  for (const change of changes) {
    assert.equal(verifyNativeViewerStartupScopeToken(BOOTSTRAP, startup, { ...STARTUP_FACTS, ...change }), false,
      `changing ${Object.keys(change).join(",")} invalidates the startup commitment`);
  }
  // A foreign registration generation mints and verifies nothing.
  assert.equal(mintNativeViewerStartupScopeToken(BOOTSTRAP, { ...STARTUP_FACTS, registrationGeneration: "ffff" }), undefined);
});

test("wire: startup input is negotiated only beside native IO and acknowledged coherently", () => {
  assert.deepEqual([...SESSION_CONTENT_KNOWN_OPTIONAL_CAPABILITIES], [], "nothing is negotiated without an opt-in");
  assert.equal(SESSION_CONTENT_IMPLEMENTABLE_OPTIONAL_CAPABILITIES.includes(SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY), true);
  const hello = (capabilities: string[]) => ({
    type: "hello" as const, service: SESSION_CONTENT_SERVICE, major: SESSION_CONTENT_MAJOR,
    minor: SESSION_CONTENT_MINOR, capabilities,
  });
  const both = { supportedOptionalCapabilities: [SESSION_CONTENT_NATIVE_IO_CAPABILITY, SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY] };
  const full = negotiateSessionContentHello(hello([SESSION_CONTENT_REQUIRED_CAPABILITY, SESSION_CONTENT_NATIVE_IO_CAPABILITY,
    SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY]), both);
  assert.equal(full.ok, true);
  assert.deepEqual(full.ok ? [...full.capabilities] : [],
    [SESSION_CONTENT_NATIVE_IO_CAPABILITY, SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY]);
  const startupOnly = negotiateSessionContentHello(hello([SESSION_CONTENT_REQUIRED_CAPABILITY,
    SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY]), both);
  assert.deepEqual(startupOnly.ok ? [...startupOnly.capabilities] : null, [], "startup is never acknowledged alone");
  const legacyPeer = negotiateSessionContentHello(hello([SESSION_CONTENT_REQUIRED_CAPABILITY, SESSION_CONTENT_NATIVE_IO_CAPABILITY]), both);
  assert.deepEqual(legacyPeer.ok ? [...legacyPeer.capabilities] : null, [SESSION_CONTENT_NATIVE_IO_CAPABILITY]);
  const legacyOwner = negotiateSessionContentHello(hello([SESSION_CONTENT_REQUIRED_CAPABILITY, SESSION_CONTENT_NATIVE_IO_CAPABILITY,
    SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY]), { supportedOptionalCapabilities: [SESSION_CONTENT_NATIVE_IO_CAPABILITY] });
  assert.deepEqual(legacyOwner.ok ? [...legacyOwner.capabilities] : null, [SESSION_CONTENT_NATIVE_IO_CAPABILITY]);
  assert.throws(() => negotiateSessionContentHello(hello([SESSION_CONTENT_REQUIRED_CAPABILITY]),
    { supportedOptionalCapabilities: [SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY] }));

  const offered = { capabilities: [SESSION_CONTENT_REQUIRED_CAPABILITY, SESSION_CONTENT_NATIVE_IO_CAPABILITY,
    SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY] };
  const ack = (capabilities: string[]) => ({
    type: "hello_ack" as const, service: SESSION_CONTENT_SERVICE, major: SESSION_CONTENT_MAJOR,
    minor: SESSION_CONTENT_MINOR, capabilities,
  });
  assert.equal(reviewSessionContentHelloAck(ack([...offered.capabilities]), offered).ok, true);
  assert.equal(reviewSessionContentHelloAck(ack([SESSION_CONTENT_REQUIRED_CAPABILITY, SESSION_CONTENT_NATIVE_IO_CAPABILITY]), offered).ok, true,
    "an older owner that acknowledges native IO alone stays valid");
  const startupWithoutIo = reviewSessionContentHelloAck(
    ack([SESSION_CONTENT_REQUIRED_CAPABILITY, SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY]), offered);
  assert.deepEqual(startupWithoutIo.ok ? "ok" : startupWithoutIo.code, "protocol_violation");
});

const MODES: TerminalInputModes = Object.freeze({
  kittyFlags: 0, applicationCursorKeys: false, applicationKeypad: false, bracketedPaste: false,
  mouseTracking: "none", modifyOtherKeys: 0, mouseEncoding: "default",
});
const GEOMETRY = Object.freeze({ cols: 80, rows: 24, revision: 3 });
const STARTUP_SOURCE: NativeIoStartupSource = Object.freeze({
  hostRunId: "run-1", sessionId: "row-1", phase: "startup", geometry: GEOMETRY, viewerRevision: 2,
  sourceToken: "nvst1.viewer-1.0123456789abcdef0123456789abcdef",
});
const CONVERSATION_SOURCE: NativeIoSource = Object.freeze({
  hostRunId: "run-1", sessionId: "row-1", nativeSession: Object.freeze({ sessionId: "conversation-a", epoch: 1 }),
  geometry: GEOMETRY, viewerRevision: 2, sourceToken: "nvs1.viewer-1.0123456789abcdef0123456789abcdef",
});

function beginFrame(nativeSession: { sessionId: string; epoch: number } | null, inputSource: unknown): SessionContentFrame {
  return {
    type: "content_begin", subscriptionId: "sub-1", transferId: "tr-1", hostRunId: "run-1", sessionId: "row-1",
    nativeSession, sequence: 1, geometry: GEOMETRY, inputModes: MODES, byteLength: 1, chunkCount: 1,
    inputSource,
  } as unknown as SessionContentFrame;
}

test("wire: a startup source is input-only, tuple-free, and coherent only with a null-tuple publish", () => {
  const input = decodeSessionContentFrame(encodeSessionContentFrame({
    type: "input", subscriptionId: "sub-1", inputId: "in-1", ordinal: 1, source: STARTUP_SOURCE,
    inputModes: MODES, kind: "keyboard", data: Buffer.from("\x1b").toString("base64"),
  }));
  assert.equal(input.type, "input");
  if (input.type !== "input") return;
  assert.equal(isNativeIoStartupSource(input.source), true);
  assert.equal(Object.hasOwn(input.source, "nativeSession"), false);
  assert.equal(nativeIoSourceEquals(input.source, STARTUP_SOURCE), true);
  assert.equal(nativeIoSourceEquals(STARTUP_SOURCE, CONVERSATION_SOURCE), false);

  // A startup source with a (null or real) tuple key is not a startup source.
  assert.throws(() => encodeSessionContentFrame({
    type: "input", subscriptionId: "sub-1", inputId: "in-2", ordinal: 2,
    source: { ...STARTUP_SOURCE, nativeSession: null } as unknown as NativeIoStartupSource,
    inputModes: MODES, kind: "keyboard", data: Buffer.from("a").toString("base64"),
  }));
  // Copy frames never carry a startup source.
  assert.throws(() => encodeSessionContentFrame({
    type: "copy_begin", subscriptionId: "sub-1", copyId: "c-1", sequence: 1,
    source: STARTUP_SOURCE as unknown as NativeIoSource, dispatchId: 1, byteLength: 4, chunkCount: 1,
  }));

  assert.doesNotThrow(() => encodeSessionContentFrame(beginFrame(null, STARTUP_SOURCE)));
  assert.throws(() => encodeSessionContentFrame(beginFrame({ sessionId: "conversation-a", epoch: 1 }, STARTUP_SOURCE)));
  assert.throws(() => encodeSessionContentFrame(beginFrame(null, CONVERSATION_SOURCE)));
  assert.throws(() => encodeSessionContentFrame(beginFrame(null, { ...STARTUP_SOURCE, geometry: { ...GEOMETRY, revision: 4 } })));
});
