/**
 * #911/#912: the separate native Windows Claude protected daemon inbox
 * announcement through the existing authenticated native hook lane.
 *
 * The relay-side carrier that ATTACHES this announcement is a separate slice;
 * these tests therefore use the real local status broker with the exact frame
 * shape that carrier is contracted to send, plus the decoder contract directly.
 * They prove that: the attachment never enters the rebuilt frame or the callback
 * event; only a registration that explicitly opted in, on a Windows host, for an
 * authenticated Claude root `SessionStart` with a canonical lowercase session
 * UUID and a valid announced endpoint/token pair, ever receives the opaque
 * candidate; and the #682 family and this family never substitute for each other.
 *
 * All values are synthetic, non-secret fixtures. The announced pipe is never
 * opened, no process is inspected, and nothing is sent. No provider CLI,
 * account, configuration, or production callback is involved, and no live
 * provider acceptance is claimed here.
 *
 * This is a support module, not a top-level test file: it is loaded by the
 * already Windows-classified `tests/session-host-broker.test.ts` entry point,
 * which owns the shared bind/connect address shim these cases therefore reuse
 * instead of installing a second one. Every case here, including the ones that
 * skip off Windows, runs wherever that entry point runs.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { inspect } from "node:util";
import test, { afterEach, describe } from "node:test";

import {
  createStatusBroker,
  type NativeHookSourceHandlers,
  type NativeHookStatusBroker,
} from "../src/session-host/broker";
import { __test as endpointTest } from "../src/session-host/local-endpoint";
import {
  readClaudeInboxAnnouncement,
  type ClaudeInboxAnnouncementCandidate,
} from "../src/session-host/native-claude-inbox-announcement";
import {
  readWindowsClaudeDaemonInboxAnnouncement,
  WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM,
  WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS,
  type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "../src/session-host/native-windows-claude-daemon-inbox-announcement";
import {
  MAX_NATIVE_HOOK_FRAME_BYTES,
  decodeNativeHookAck,
  decodeNativeHookFrame,
  readNativeHookClaudeInboxAttachment,
  readNativeHookWindowsClaudeDaemonAttachment,
  type NativeHookAckFrame,
  type NativeHookBootstrap,
  type NativeHookEvent,
  type NativeHookFailure,
} from "../src/session-host/native-hook-protocol";

const WINDOWS_ONLY = process.platform === WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM
  ? false
  : "the Windows daemon announcement is selected on win32 only";

const INSTANCE = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "0f6b3c9e-1d2a-4b5c-8d7e-9f0a1b2c3d4e";
const POSIX_SOCKET = "/tmp/claude-1000/messaging-fixture.sock";
const DAEMON_ENDPOINT = "\\\\.\\pipe\\LOCAL\\claude-1000-inbox-fixture";
const HOOK_TOKEN = "fixture+hk/token=not-a-secret";
const WINDOWS_ATTACHMENT = "claude_windows_daemon_announcement";
const POSIX_ATTACHMENT = "claude_inbox_announcement";
const WINDOWS_ATTACHED = Object.freeze({ [WINDOWS_ATTACHMENT]: { endpoint: DAEMON_ENDPOINT, hook_token: HOOK_TOKEN } });
const POSIX_ATTACHED = Object.freeze({ [POSIX_ATTACHMENT]: { socket_path: POSIX_SOCKET, hook_token: HOOK_TOKEN } });

// The entry point that loads this module already keeps every real broker socket
// inode under the working directory and expresses only an over-long bind/connect
// address relatively, so these cases reuse that shim rather than patching
// net.Server.prototype.listen or net.Socket.prototype.connect a second time.

// Every case and this suite cleanup hook live inside one describe so the afterEach below
// applies only to these cases, never to the entry point's own broker tests.
describe("Windows Claude daemon inbox announcement", () => {
  const brokers = new Set<NativeHookStatusBroker>();
  const roots = new Set<string>();

  async function makeBroker(): Promise<NativeHookStatusBroker> {
    endpointTest.setSocketPathLimitForTests(4096);
    const root = fs.mkdtempSync(path.join(process.cwd(), ".prg-win-daemon-"));
    roots.add(root);
    const broker = await createStatusBroker({ socketRoot: root });
    brokers.add(broker);
    return broker;
  }

  afterEach(async () => {
    endpointTest.setSocketPathLimitForTests(undefined);
    for (const broker of brokers) {
      try {
        await broker.dispose();
      } catch {
        // Cleanup never masks a test assertion.
      }
    }
    brokers.clear();
    // Only the directories this file created, inside its own owned root.
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    roots.clear();
  });

  interface Recorded {
    readonly order: string[];
    readonly events: NativeHookEvent[];
    readonly failures: NativeHookFailure[];
    readonly windows: WindowsClaudeDaemonInboxAnnouncementCandidate[];
    readonly posix: ClaudeInboxAnnouncementCandidate[];
    readonly handlers: NativeHookSourceHandlers;
  }

  function recording(options: { windows?: boolean; posix?: boolean } = {}): Recorded {
    const recorded: Recorded = {
      order: [],
      events: [],
      failures: [],
      windows: [],
      posix: [],
      handlers: {
        onEvent: (event) => {
          recorded.order.push("event");
          recorded.events.push(event);
        },
        onFailure: (failure) => {
          recorded.order.push("failure");
          recorded.failures.push(failure);
        },
      },
    };
    if (options.windows !== false) {
      (recorded.handlers as { onWindowsClaudeDaemonInboxAnnouncement?: (candidate: WindowsClaudeDaemonInboxAnnouncementCandidate) => void })
        .onWindowsClaudeDaemonInboxAnnouncement = (candidate) => {
          recorded.order.push("windows");
          recorded.windows.push(candidate);
        };
    }
    if (options.posix === true) {
      (recorded.handlers as { onClaudeInboxAnnouncement?: (candidate: ClaudeInboxAnnouncementCandidate) => void })
        .onClaudeInboxAnnouncement = (candidate) => {
          recorded.order.push("posix");
          recorded.posix.push(candidate);
        };
    }
    return recorded;
  }

  /** Sends one raw line and returns the decoded fixed ACK, or undefined on a silent close. */
  async function sendRaw(socketPath: string, frame: Record<string, unknown>): Promise<NativeHookAckFrame | undefined> {
    const socket = net.connect({ path: socketPath });
    socket.on("error", () => undefined);
    return new Promise((resolve) => {
      let raw = "";
      let settled = false;
      const finish = (ack: NativeHookAckFrame | undefined): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(ack);
      };
      const timer = setTimeout(() => finish(undefined), 4000);
      socket.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
        const newline = raw.indexOf("\n");
        if (newline !== -1) finish(decodeNativeHookAck(raw.slice(0, newline)));
      });
      socket.once("close", () => finish(undefined));
      socket.once("connect", () => socket.write(`${JSON.stringify(frame)}\n`));
    });
  }

  function authFields(bootstrap: NativeHookBootstrap): Record<string, unknown> {
    return {
      version: 1,
      type: "native_hook_event",
      instanceId: bootstrap.instanceId,
      generation: bootstrap.generation,
      backend: bootstrap.backend,
      token: bootstrap.token,
    };
  }

  function syntheticBootstrap(overrides: Partial<NativeHookBootstrap> = {}): NativeHookBootstrap {
    return {
      version: 1,
      socketPath: "/tmp/prg-fixture/broker.sock",
      generation: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      instanceId: INSTANCE,
      backend: "claude",
      token: "a".repeat(64),
      ...overrides,
    };
  }

  function assertRedacted(rendered: string, label: string): void {
    assert.equal(rendered.includes(HOOK_TOKEN), false, `${label}: no hook token`);
    assert.equal(rendered.includes(DAEMON_ENDPOINT), false, `${label}: no daemon endpoint`);
    assert.equal(rendered.includes(WINDOWS_ATTACHMENT), false, `${label}: no wire field name`);
  }

  /* ------------------------------------------------------------- decoder */

  test("the decoder keeps the Windows attachment out of the rebuilt frame and the callback event", () => {
    const decoded = decodeNativeHookFrame(JSON.stringify({
      ...authFields(syntheticBootstrap()),
      hook_event_name: "SessionStart",
      session_id: SESSION_ID,
      ...WINDOWS_ATTACHED,
    }));
    assert.ok(decoded && decoded.kind === "event");
    assert.equal(Object.prototype.hasOwnProperty.call(decoded.frame, WINDOWS_ATTACHMENT), false);
    assert.equal(Object.prototype.hasOwnProperty.call(decoded.event, WINDOWS_ATTACHMENT), false);
    assertRedacted(JSON.stringify(decoded), "decoded");
    assertRedacted(inspect(decoded, { showHidden: true, depth: 8 }), "decoded inspect");
    assert.deepEqual(Object.keys(decoded).sort(), ["event", "frame", "kind"]);
    // Only the broker-side accessor reveals the shape-checked values.
    assert.deepEqual(readNativeHookWindowsClaudeDaemonAttachment(decoded), {
      endpoint: DAEMON_ENDPOINT,
      hook_token: HOOK_TOKEN,
    });
    // And the #682 accessor has nothing to read from this family's frame.
    assert.equal(readNativeHookClaudeInboxAttachment(decoded), undefined);
    assert.equal(
      readNativeHookWindowsClaudeDaemonAttachment(null as unknown as NonNullable<ReturnType<typeof decodeNativeHookFrame>>),
      undefined,
    );
  });

  test("neither attachment can be read as the other family's", () => {
    const auth = authFields(syntheticBootstrap());
    const windows = decodeNativeHookFrame(JSON.stringify({
      ...auth, hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
    }));
    const posix = decodeNativeHookFrame(JSON.stringify({
      ...auth, hook_event_name: "SessionStart", session_id: SESSION_ID, ...POSIX_ATTACHED,
    }));
    const both = decodeNativeHookFrame(JSON.stringify({
      ...auth, hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED, ...POSIX_ATTACHED,
    }));
    assert.ok(windows && posix && both);
    assert.deepEqual(readNativeHookWindowsClaudeDaemonAttachment(both), {
      endpoint: DAEMON_ENDPOINT,
      hook_token: HOOK_TOKEN,
    });
    assert.deepEqual(readNativeHookClaudeInboxAttachment(both), {
      socket_path: POSIX_SOCKET,
      hook_token: HOOK_TOKEN,
    });
    assert.equal(readNativeHookWindowsClaudeDaemonAttachment(posix), undefined);
    assert.equal(readNativeHookClaudeInboxAttachment(windows), undefined);
    // Neither attachment reaches a callback projection, alone or together.
    for (const decoded of [windows, posix, both]) {
      assert.ok(decoded.kind === "event");
      assert.deepEqual(decoded.event, { backend: "claude", hook_event_name: "SessionStart", session_id: SESSION_ID });
      assertRedacted(JSON.stringify(decoded.event), "event");
      assertRedacted(inspect(decoded.event, { showHidden: true, depth: 8 }), "event inspect");
    }
  });

  test("a malformed Windows attachment never costs the ordinary event", () => {
    const auth = authFields(syntheticBootstrap());
    const malformed: unknown[] = [
      "not-an-object",
      null,
      [DAEMON_ENDPOINT, HOOK_TOKEN],
      { endpoint: DAEMON_ENDPOINT },
      { hook_token: HOOK_TOKEN },
      { endpoint: DAEMON_ENDPOINT, hook_token: HOOK_TOKEN, session_id: SESSION_ID },
      { endpoint: DAEMON_ENDPOINT, hook_token: 7 },
      { socket_path: DAEMON_ENDPOINT, hook_token: HOOK_TOKEN },
    ];
    for (const value of malformed) {
      const decoded = decodeNativeHookFrame(JSON.stringify({
        ...auth, hook_event_name: "SessionStart", session_id: SESSION_ID, [WINDOWS_ATTACHMENT]: value,
      }));
      assert.ok(decoded && decoded.kind === "event", JSON.stringify(value));
      assert.deepEqual(decoded.event, { backend: "claude", hook_event_name: "SessionStart", session_id: SESSION_ID });
      assert.equal(readNativeHookWindowsClaudeDaemonAttachment(decoded), undefined, JSON.stringify(value));
    }
    // The base frame keeps its strict validation regardless of the attachment.
    assert.equal(decodeNativeHookFrame(JSON.stringify({
      ...auth,
      hook_event_name: "SessionStart",
      session_id: SESSION_ID,
      unexpected_field: true,
      ...WINDOWS_ATTACHED,
    })), undefined);
    // An oversized frame is refused whole, attachment included.
    const oversized = decodeNativeHookFrame(JSON.stringify({
      ...auth,
      hook_event_name: "SessionStart",
      session_id: SESSION_ID,
      [WINDOWS_ATTACHMENT]: {
        endpoint: DAEMON_ENDPOINT,
        hook_token: "t".repeat(MAX_NATIVE_HOOK_FRAME_BYTES),
      },
    }));
    assert.equal(oversized, undefined);
  });

  /* -------------------------------------------------------------- broker */

  test("an authenticated Windows frame with a malformed attachment keeps its ordinary event and yields no candidate", async () => {
    const broker = await makeBroker();
    const recorded = recording();
    const registration = broker.registerNativeHookSource(INSTANCE, "claude", recorded.handlers);
    for (const malformed of [
      "not-an-object",
      { endpoint: DAEMON_ENDPOINT },
      { endpoint: DAEMON_ENDPOINT, hook_token: HOOK_TOKEN, extra: "x" },
    ]) {
      const ack = await sendRaw(broker.socketPath, {
        ...authFields(registration.bootstrap),
        hook_event_name: "SessionStart",
        session_id: SESSION_ID,
        [WINDOWS_ATTACHMENT]: malformed,
      });
      assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true }, JSON.stringify(malformed));
    }
    assert.equal(recorded.events.length, 3);
    for (const event of recorded.events) {
      assert.deepEqual(event, { backend: "claude", hook_event_name: "SessionStart", session_id: SESSION_ID });
    }
    assert.deepEqual(recorded.windows, []);
    assert.deepEqual(recorded.failures, []);
    registration.release();
  });

  test("wrong token, stale generation, wrong backend, and unknown instance never deliver anything", async () => {
    const broker = await makeBroker();
    const recorded = recording();
    const registration = broker.registerNativeHookSource(INSTANCE, "claude", recorded.handlers);
    const bootstrap = registration.bootstrap;
    for (const overrides of [
      { token: "b".repeat(64) },
      { generation: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      { backend: "codex" },
      { instanceId: "99999999-9999-4999-8999-999999999999" },
    ]) {
      const ack = await sendRaw(broker.socketPath, {
        ...authFields(bootstrap),
        ...overrides,
        hook_event_name: "SessionStart",
        session_id: SESSION_ID,
        ...WINDOWS_ATTACHED,
      });
      assert.equal(ack, undefined, JSON.stringify(overrides));
    }
    assert.deepEqual(recorded.order, []);
    assert.deepEqual(recorded.windows, []);
    assert.deepEqual(recorded.failures, []);
    registration.release();
  });

  test("authenticated frames outside exact root SessionStart scope keep the event and never yield a candidate", async () => {
    const broker = await makeBroker();
    const recorded = recording();
    const registration = broker.registerNativeHookSource(INSTANCE, "claude", recorded.handlers);
    const outOfScope = [
      { hook_event_name: "SessionStart", session_id: SESSION_ID, agent_id: "agent-1" },
      { hook_event_name: "UserPromptSubmit", session_id: SESSION_ID },
      { hook_event_name: "SessionEnd", session_id: SESSION_ID },
      { hook_event_name: "SessionStart", session_id: "session-1" },
      { hook_event_name: "SessionStart", session_id: SESSION_ID.toUpperCase() },
      { hook_event_name: "SessionStart" },
    ];
    for (const metadata of outOfScope) {
      const ack = await sendRaw(broker.socketPath, {
        ...authFields(registration.bootstrap), ...metadata, ...WINDOWS_ATTACHED,
      });
      assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true }, JSON.stringify(metadata));
    }
    // In scope, but with announced values outside the proven Windows grammars.
    const invalidAnnouncements: unknown[] = [
      { endpoint: POSIX_SOCKET, hook_token: HOOK_TOKEN },
      { endpoint: "\\\\.\\pipe\\LOCAL\\", hook_token: HOOK_TOKEN },
      { endpoint: "\\\\.\\pipe\\LOCAL\\inbox.", hook_token: HOOK_TOKEN },
      { endpoint: "\\\\.\\pipe\\local\\inbox", hook_token: HOOK_TOKEN },
      { endpoint: DAEMON_ENDPOINT, hook_token: "short" },
      { endpoint: DAEMON_ENDPOINT, hook_token: `${HOOK_TOKEN}!` },
      { endpoint: DAEMON_ENDPOINT, hook_token: "" },
    ];
    for (const attachment of invalidAnnouncements) {
      const ack = await sendRaw(broker.socketPath, {
        ...authFields(registration.bootstrap),
        hook_event_name: "SessionStart",
        session_id: SESSION_ID,
        [WINDOWS_ATTACHMENT]: attachment,
      });
      assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true }, JSON.stringify(attachment));
    }
    assert.equal(recorded.events.length, outOfScope.length + invalidAnnouncements.length);
    assert.deepEqual(recorded.windows, []);
    assert.deepEqual(recorded.posix, []);
    assert.deepEqual(recorded.failures, []);
    assertRedacted(JSON.stringify(recorded.events), "events");
    registration.release();
  });

  test("a Codex registration never receives a Windows candidate even for an attached frame", async () => {
    const broker = await makeBroker();
    const recorded = recording();
    const registration = broker.registerNativeHookSource(INSTANCE, "codex", recorded.handlers);
    const ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap),
      hook_event_name: "SessionStart",
      session_id: SESSION_ID,
      ...WINDOWS_ATTACHED,
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    assert.deepEqual(recorded.events, [{ backend: "codex", hook_event_name: "SessionStart", session_id: SESSION_ID }]);
    assert.deepEqual(recorded.windows, []);
    registration.release();
  });

  test("an exact authenticated Claude root SessionStart hands one Windows candidate to the opted-in owner only after the ordinary event", { skip: WINDOWS_ONLY }, async () => {
    const broker = await makeBroker();
    const recorded = recording();
    const registration = broker.registerNativeHookSource(INSTANCE, "claude", recorded.handlers);
    const ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap),
      hook_event_name: "SessionStart",
      session_id: SESSION_ID,
      source: "startup",
      ...WINDOWS_ATTACHED,
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    // The ordinary event is byte-for-byte the pre-existing projection.
    assert.deepEqual(recorded.events, [{
      backend: "claude",
      hook_event_name: "SessionStart",
      session_id: SESSION_ID,
      source: "startup",
    }]);
    assert.deepEqual(recorded.failures, []);
    assert.deepEqual(recorded.order, ["event", "windows"]);
    assert.equal(recorded.windows.length, 1);
    const candidate = recorded.windows[0]!;
    assert.ok(Object.isFrozen(candidate));
    assert.deepEqual(Reflect.ownKeys(candidate), []);
    assert.deepEqual(readWindowsClaudeDaemonInboxAnnouncement(candidate), {
      sessionId: SESSION_ID,
      endpoint: DAEMON_ENDPOINT,
      hookToken: HOOK_TOKEN,
    });
    for (const [label, rendered] of [
      ["events", JSON.stringify(recorded.events)],
      ["event inspect", inspect(recorded.events, { showHidden: true, depth: 8 })],
      ["candidate json", JSON.stringify({ candidate })],
      ["candidate inspect", inspect(candidate, { showHidden: true, customInspect: false, depth: 8 })],
      ["candidate string", String(candidate)],
    ] as const) {
      assertRedacted(rendered, label);
    }
    registration.release();
  });

  test("the two families never substitute for each other at the broker", { skip: WINDOWS_ONLY }, async () => {
    const broker = await makeBroker();
    // Opted into BOTH families: only the Windows candidate exists on a Windows host.
    const both = recording({ posix: true });
    let registration = broker.registerNativeHookSource(INSTANCE, "claude", both.handlers);
    let ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    assert.deepEqual(both.order, ["event", "windows"]);
    assert.equal(both.windows.length, 1);
    assert.deepEqual(both.posix, []);
    registration.release();

    // Opted into the #682 family only: the Windows attachment yields nothing.
    const posixOnly = recording({ windows: false, posix: true });
    registration = broker.registerNativeHookSource(INSTANCE, "claude", posixOnly.handlers);
    ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    assert.deepEqual(posixOnly.order, ["event"]);
    assert.deepEqual(posixOnly.posix, []);
    assert.deepEqual(posixOnly.windows, []);
    registration.release();

    // A #682-shaped attachment never produces a Windows candidate either.
    const windowsOnly = recording({ posix: false });
    registration = broker.registerNativeHookSource(INSTANCE, "claude", windowsOnly.handlers);
    ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...POSIX_ATTACHED,
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    assert.deepEqual(windowsOnly.order, ["event"]);
    assert.deepEqual(windowsOnly.windows, []);
    registration.release();
  });

  test("a candidate is selected from the authenticated frame, not the mutable event", { skip: WINDOWS_ONLY }, async () => {
    const broker = await makeBroker();
    const OTHER_SESSION = "11111111-2222-4333-8444-555555555555";
    const candidates: WindowsClaudeDaemonInboxAnnouncementCandidate[] = [];
    const registration = broker.registerNativeHookSource(INSTANCE, "claude", {
      onEvent: (event) => {
        const mutable = event as unknown as Record<string, unknown>;
        if (mutable.agent_id === undefined) mutable.session_id = OTHER_SESSION;
        else delete mutable.agent_id;
      },
      onFailure: () => undefined,
      onWindowsClaudeDaemonInboxAnnouncement: (candidate) => candidates.push(candidate),
    });
    await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
    });
    await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap),
      hook_event_name: "SessionStart",
      session_id: OTHER_SESSION,
      agent_id: "agent-1",
      ...WINDOWS_ATTACHED,
    });
    assert.equal(candidates.length, 1);
    assert.deepEqual(readWindowsClaudeDaemonInboxAnnouncement(candidates[0]!), {
      sessionId: SESSION_ID,
      endpoint: DAEMON_ENDPOINT,
      hookToken: HOOK_TOKEN,
    });
    registration.release();
  });

  test("the opt-in is read once at registration and cannot be redirected later", { skip: WINDOWS_ONLY }, async () => {
    const broker = await makeBroker();
    const registered: WindowsClaudeDaemonInboxAnnouncementCandidate[] = [];
    const intruder: WindowsClaudeDaemonInboxAnnouncementCandidate[] = [];
    const handlers: NativeHookSourceHandlers = {
      onEvent: () => {
        // Replacement during onEvent is ignored too.
        handlers.onWindowsClaudeDaemonInboxAnnouncement = (candidate) => intruder.push(candidate);
      },
      onFailure: () => undefined,
      onWindowsClaudeDaemonInboxAnnouncement: (candidate) => registered.push(candidate),
    };
    const registration = broker.registerNativeHookSource(INSTANCE, "claude", handlers);
    for (let i = 0; i < 2; i += 1) {
      const ack = await sendRaw(broker.socketPath, {
        ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
      });
      assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    }
    // A throwing getter installed after registration is never consulted.
    Object.defineProperty(handlers, "onWindowsClaudeDaemonInboxAnnouncement", {
      configurable: true,
      get: () => {
        throw new Error("getter intentionally threw");
      },
    });
    handlers.onEvent = () => undefined;
    const ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    assert.equal(registered.length, 3);
    assert.deepEqual(intruder, []);
    registration.release();
  });

  test("the opt-in is optional and validated, and a failing or released owner changes nothing", { skip: WINDOWS_ONLY }, async () => {
    const broker = await makeBroker();
    assert.throws(() => broker.registerNativeHookSource(INSTANCE, "claude", {
      onEvent: () => undefined,
      onFailure: () => undefined,
      onWindowsClaudeDaemonInboxAnnouncement: "not-a-function" as unknown as () => void,
    }), /Windows daemon inbox announcement callback must be a function/);

    // Without the opt-in, the ordinary event and ACK are exactly as before.
    const plain = recording({ windows: false });
    let registration = broker.registerNativeHookSource(INSTANCE, "claude", plain.handlers);
    let ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    assert.deepEqual(plain.order, ["event"]);
    assert.deepEqual(plain.events, [{ backend: "claude", hook_event_name: "SessionStart", session_id: SESSION_ID }]);
    registration.release();

    // A throwing owner is contained; the event and fixed ACK are unaffected.
    const throwing = recording();
    const recordedOwner = throwing.handlers.onWindowsClaudeDaemonInboxAnnouncement!;
    (throwing.handlers as { onWindowsClaudeDaemonInboxAnnouncement?: unknown }).onWindowsClaudeDaemonInboxAnnouncement = (
      candidate: WindowsClaudeDaemonInboxAnnouncementCandidate,
    ) => {
      recordedOwner(candidate);
      throw new Error("owner intentionally threw");
    };
    registration = broker.registerNativeHookSource(INSTANCE, "claude", throwing.handlers);
    ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    assert.deepEqual(throwing.order, ["event", "windows"]);
    registration.release();

    // A rejected async owner is contained too; the runner reports any unhandled
    // rejection as a test failure.
    const rejecting = recording();
    const recordRejecting = rejecting.handlers.onWindowsClaudeDaemonInboxAnnouncement!;
    registration = broker.registerNativeHookSource(INSTANCE, "claude", {
      ...rejecting.handlers,
      onWindowsClaudeDaemonInboxAnnouncement: async (candidate) => {
        recordRejecting(candidate);
        await Promise.resolve();
        throw new Error(`async owner intentionally rejected ${DAEMON_ENDPOINT}`);
      },
    });
    ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    assert.deepEqual(rejecting.order, ["event", "windows"]);
    await new Promise((resolve) => setImmediate(resolve));
    registration.release();

    // A release inside onEvent drops the candidate.
    const releasing = recording();
    const record = releasing.handlers.onEvent;
    registration = broker.registerNativeHookSource(INSTANCE, "claude", {
      ...releasing.handlers,
      onEvent: (event) => {
        record(event);
        registration.release();
      },
    });
    await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap), hook_event_name: "SessionStart", session_id: SESSION_ID, ...WINDOWS_ATTACHED,
    });
    assert.deepEqual(releasing.order, ["event"]);
    assert.deepEqual(releasing.windows, []);
  });

  test("an announced endpoint at the grammar bound is handed through unchanged, and an over-bound token cannot ride the unchanged frame bound", { skip: WINDOWS_ONLY }, async () => {
    const broker = await makeBroker();
    const recorded = recording();
    const registration = broker.registerNativeHookSource(INSTANCE, "claude", recorded.handlers);
    // The largest accepted segment, handed to the owner exactly as announced.
    const maxEndpoint = `\\\\.\\pipe\\LOCAL\\${"s".repeat(200)}`;
    let ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap),
      hook_event_name: "SessionStart",
      session_id: SESSION_ID,
      [WINDOWS_ATTACHMENT]: { endpoint: maxEndpoint, hook_token: HOOK_TOKEN },
    });
    assert.deepEqual(ack, { version: 1, type: "native_hook_ack", accepted: true });
    assert.equal(recorded.windows.length, 1);
    assert.equal(readWindowsClaudeDaemonInboxAnnouncement(recorded.windows[0]!)?.endpoint, maxEndpoint);

    // A token over the Windows bound cannot fit the unchanged frame bound either,
    // so the whole frame is refused before any callback: fail closed, never a
    // partial announcement and never a lost event of a smaller frame.
    const oversizedToken = "t".repeat(WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS + 1);
    ack = await sendRaw(broker.socketPath, {
      ...authFields(registration.bootstrap),
      hook_event_name: "SessionStart",
      session_id: SESSION_ID,
      [WINDOWS_ATTACHMENT]: { endpoint: DAEMON_ENDPOINT, hook_token: oversizedToken },
    });
    assert.equal(ack, undefined);
    assert.equal(recorded.events.length, 1);
    assert.deepEqual(recorded.windows.length, 1);
    assert.deepEqual(recorded.failures, []);
    registration.release();
  });
});
