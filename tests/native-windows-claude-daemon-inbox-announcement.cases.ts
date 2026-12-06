/**
 * #911/#912: hook-side selection of the native Windows Claude protected daemon
 * inbox announcement.
 *
 * Pure: no pipe is opened, no process is inspected, no CLI, account, or
 * configuration is involved, and nothing is ever sent. Inputs mirror the proven
 * native Windows shape — the root `SessionStart` command hook inherits the
 * daemon inbox pipe address and the provider hook token in its ENVIRONMENT, and
 * the address is a `\\.\pipe\LOCAL\<one segment>` named pipe, not a POSIX
 * socket. Metadata comes from the relay's own selector, and the endpoint and
 * token grammars are the ones already proven on Windows.
 *
 * This is a support module, not a top-level test file: it is loaded by the
 * already Windows-classified `tests/session-host-broker.test.ts` entry point, so
 * these pure cases run wherever that entry point runs — on Linux and macOS too,
 * where the selector is exercised through its explicit platform seam.
 */
import assert from "node:assert/strict";
import { inspect } from "node:util";
import test from "node:test";

import {
  CLAUDE_INBOX_SOCKET_ENV,
  CLAUDE_INBOX_TOKEN_ENV,
  readClaudeInboxAnnouncement,
  selectClaudeInboxAnnouncement,
} from "../src/session-host/native-claude-inbox-announcement";
import {
  WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM,
  WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS,
  WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MIN_CHARS,
  isValidWindowsClaudeDaemonInboxEndpoint,
  isValidWindowsClaudeDaemonInboxHookToken,
  readWindowsClaudeDaemonInboxAnnouncement,
  selectWindowsClaudeDaemonInboxAnnouncement,
  type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "../src/session-host/native-windows-claude-daemon-inbox-announcement";
import {
  sanitizeNativeHookProviderInput,
  type NativeHookEventMetadata,
} from "../src/session-host/native-hook-protocol";

const SESSION_ID = "0f6b3c9e-1d2a-4b5c-8d7e-9f0a1b2c3d4e";
const ENDPOINT = "\\\\.\\pipe\\LOCAL\\claude-1000-inbox-4b5c";
const TOKEN = "fixture+hk/token=with_allowed.chars~1";
const ENV = Object.freeze({ [CLAUDE_INBOX_SOCKET_ENV]: ENDPOINT, [CLAUDE_INBOX_TOKEN_ENV]: TOKEN });

function selected(payload: Record<string, unknown>): NativeHookEventMetadata {
  const result = sanitizeNativeHookProviderInput(payload);
  assert.equal(result.ok, true);
  return (result as { ok: true; metadata: NativeHookEventMetadata }).metadata;
}

// No path fields here: the shared selector validates a transcript path or `cwd`
// against the HOST's absolute-path rule, so a fixture path would make this
// Windows-only grammar throw at module load on a POSIX runner. Announcement
// selection never reads either field.
const ROOT_START = selected({
  hook_event_name: "SessionStart",
  session_id: SESSION_ID,
  source: "startup",
});

test("the Windows family is only ever selected on win32", () => {
  assert.equal(WINDOWS_CLAUDE_DAEMON_INBOX_PLATFORM, "win32");
});

test("selects the exact env names for a validated Claude root SessionStart on win32", () => {
  const candidate = selectWindowsClaudeDaemonInboxAnnouncement(
    "claude", ROOT_START, { ...ENV, UNRELATED: "x" }, "win32");
  assert.ok(candidate);
  assert.ok(Object.isFrozen(candidate));
  assert.deepEqual(Reflect.ownKeys(candidate), []);
  const values = readWindowsClaudeDaemonInboxAnnouncement(candidate);
  // The announced endpoint is the exact announced string: never normalized.
  assert.deepEqual(values, { sessionId: SESSION_ID, endpoint: ENDPOINT, hookToken: TOKEN });
  assert.ok(Object.isFrozen(values));
});

test("the accessor refuses look-alike handles", () => {
  const lookAlike = {
    sessionId: SESSION_ID,
    endpoint: ENDPOINT,
    hookToken: TOKEN,
  } as unknown as WindowsClaudeDaemonInboxAnnouncementCandidate;
  assert.equal(readWindowsClaudeDaemonInboxAnnouncement(lookAlike), undefined);
  assert.equal(readWindowsClaudeDaemonInboxAnnouncement(null as unknown as WindowsClaudeDaemonInboxAnnouncementCandidate), undefined);
  assert.equal(readWindowsClaudeDaemonInboxAnnouncement("x" as unknown as WindowsClaudeDaemonInboxAnnouncementCandidate), undefined);
  assert.equal(readWindowsClaudeDaemonInboxAnnouncement(function () {} as unknown as WindowsClaudeDaemonInboxAnnouncementCandidate), undefined);
});

test("a candidate does not expose the endpoint or token through ordinary output", () => {
  const candidate = selectWindowsClaudeDaemonInboxAnnouncement("claude", ROOT_START, ENV, "win32");
  assert.ok(candidate);
  for (const rendered of [
    JSON.stringify(candidate),
    JSON.stringify({ candidate }),
    inspect(candidate, { showHidden: true, depth: 5 }),
    inspect(candidate, { showHidden: true, customInspect: false, depth: 5 }),
    inspect({ candidate }, { showHidden: true, customInspect: false, depth: 5 }),
    inspect(Object.getOwnPropertyDescriptors(candidate), { showHidden: true, customInspect: false }),
    String(candidate),
    `${candidate}`,
    JSON.stringify({ ...candidate }),
    JSON.stringify(Object.keys(candidate)),
    JSON.stringify(Object.assign({}, candidate)),
    `${inspect(candidate)} ${JSON.stringify(candidate)}`,
  ]) {
    assert.ok(!rendered.includes(TOKEN), rendered);
    assert.ok(!rendered.includes(ENDPOINT), rendered);
  }
});

test("the two families stay separate: one environment never satisfies both", () => {
  // The Windows pipe address is never a POSIX inbox socket path, so the #682
  // reader refuses it even though the environment names are the provider's own.
  assert.equal(selectClaudeInboxAnnouncement("claude", ROOT_START, ENV, "win32"), undefined);
  assert.equal(selectClaudeInboxAnnouncement("claude", ROOT_START, ENV, "linux"), undefined);
  // And a POSIX socket path is never a Windows LOCAL pipe endpoint.
  const posixEnv = {
    [CLAUDE_INBOX_SOCKET_ENV]: "/tmp/claude-1000/messaging-4b5c.sock",
    [CLAUDE_INBOX_TOKEN_ENV]: TOKEN,
  };
  assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("claude", ROOT_START, posixEnv, "win32"), undefined);
  const posixCandidate = selectClaudeInboxAnnouncement("claude", ROOT_START, posixEnv, "linux");
  assert.ok(posixCandidate);
  // Each accessor only reads its own family's handle.
  const windowsCandidate = selectWindowsClaudeDaemonInboxAnnouncement("claude", ROOT_START, ENV, "win32");
  assert.ok(windowsCandidate);
  assert.equal(readWindowsClaudeDaemonInboxAnnouncement(posixCandidate as unknown as WindowsClaudeDaemonInboxAnnouncementCandidate), undefined);
  assert.equal(readClaudeInboxAnnouncement(windowsCandidate as unknown as Parameters<typeof readClaudeInboxAnnouncement>[0]), undefined);
});

test("refuses other backends, platforms, events, and subagent scope", () => {
  assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("codex", ROOT_START, ENV, "win32"), undefined);
  for (const platform of ["linux", "darwin", "freebsd", "aix"] as const) {
    assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("claude", ROOT_START, ENV, platform), undefined, platform);
  }
  for (const hook_event_name of ["Stop", "SubagentStop", "UserPromptSubmit", "SessionEnd", "PreToolUse", "PostToolUse"]) {
    const metadata = selected({ hook_event_name, session_id: SESSION_ID });
    assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("claude", metadata, ENV, "win32"), undefined, hook_event_name);
  }
  const subagent = selected({ hook_event_name: "SessionStart", session_id: SESSION_ID, agent_id: "a1b2c3" });
  assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("claude", subagent, ENV, "win32"), undefined);
});

test("refuses absent, malformed, and non-lowercase session ids", () => {
  for (const session_id of [
    undefined, "latest", `${SESSION_ID}x`, `{${SESSION_ID}}`, SESSION_ID.toUpperCase(),
    "0f6b3c9e1d2a4b5c8d7e9f0a1b2c3d4e",
  ]) {
    const payload: Record<string, unknown> = { hook_event_name: "SessionStart" };
    if (session_id !== undefined) payload.session_id = session_id;
    assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("claude", selected(payload), ENV, "win32"), undefined, String(session_id));
  }
});

test("refuses every endpoint outside the exact Windows LOCAL pipe grammar", () => {
  const cases: unknown[] = [
    undefined,
    "",
    7,
    {},
    // Other namespaces and shapes are refused outright, never repaired.
    "\\\\?\\pipe\\LOCAL\\inbox",
    "\\\\.\\pipe\\inbox",
    "\\\\.\\PIPE\\LOCAL\\inbox",
    "\\\\.\\pipe\\local\\inbox",
    "\\\\.\\pipe\\LOCAL",
    "\\\\.\\pipe\\LOCAL\\",
    "\\\\.\\pipe\\LOCAL\\nested\\inbox",
    "\\\\server\\pipe\\LOCAL\\inbox",
    "//./pipe/LOCAL/inbox",
    "\\\\.\\pipe\\LOCAL\\inbox space",
    "\\\\.\\pipe\\LOCAL\\inbox\ning",
    `\\\.\\pipe\\LOCAL\\inbox${"\t"}`,
    "\\\\.\\pipe\\LOCAL\\in⸮box",
    // Reserved dot segments and every trailing dot.
    "\\\\.\\pipe\\LOCAL\\.",
    "\\\\.\\pipe\\LOCAL\\..",
    "\\\\.\\pipe\\LOCAL\\inbox.",
    // One bounded segment.
    `\\\\.\\pipe\\LOCAL\\${"s".repeat(201)}`,
  ];
  for (const endpoint of cases) {
    const env = { [CLAUDE_INBOX_SOCKET_ENV]: endpoint, [CLAUDE_INBOX_TOKEN_ENV]: TOKEN } as unknown as NodeJS.ProcessEnv;
    assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("claude", ROOT_START, env, "win32"), undefined, String(endpoint));
    assert.equal(isValidWindowsClaudeDaemonInboxEndpoint(endpoint), false, String(endpoint));
  }
  // The bounds of the existing grammar are accepted unchanged.
  const max = `\\\\.\\pipe\\LOCAL\\${"s".repeat(200)}`;
  assert.equal(isValidWindowsClaudeDaemonInboxEndpoint(max), true);
  const edge = selectWindowsClaudeDaemonInboxAnnouncement("claude", ROOT_START, {
    [CLAUDE_INBOX_SOCKET_ENV]: max,
    [CLAUDE_INBOX_TOKEN_ENV]: TOKEN,
  }, "win32");
  assert.ok(edge);
  assert.equal(readWindowsClaudeDaemonInboxAnnouncement(edge)?.endpoint, max);
});

test("refuses every token outside the proven bounded Windows alphabet", () => {
  const cases: unknown[] = [
    undefined,
    "",
    7,
    "s".repeat(WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MIN_CHARS - 1),
    "s".repeat(WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS + 1),
    `${"s".repeat(WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MIN_CHARS)} `,
    "token with space",
    "token\nwith\tcontrol",
    "token!with!punctuation",
    "token\u00e9ncoded",
    "tok\ud800en1234",
  ];
  for (const hookToken of cases) {
    const env = { [CLAUDE_INBOX_SOCKET_ENV]: ENDPOINT, [CLAUDE_INBOX_TOKEN_ENV]: hookToken } as unknown as NodeJS.ProcessEnv;
    assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("claude", ROOT_START, env, "win32"), undefined, String(hookToken));
    assert.equal(isValidWindowsClaudeDaemonInboxHookToken(hookToken), false, String(hookToken));
  }
  // The whole accepted alphabet, at both bounds.
  const alphabet = "Aa9+/=_.~-";
  assert.equal(isValidWindowsClaudeDaemonInboxHookToken(alphabet), true);
  for (const length of [WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MIN_CHARS, WINDOWS_CLAUDE_DAEMON_INBOX_TOKEN_MAX_CHARS]) {
    const token = alphabet.repeat(Math.ceil(length / alphabet.length)).slice(0, length);
    const candidate = selectWindowsClaudeDaemonInboxAnnouncement("claude", ROOT_START, {
      [CLAUDE_INBOX_SOCKET_ENV]: ENDPOINT,
      [CLAUDE_INBOX_TOKEN_ENV]: token,
    }, "win32");
    assert.ok(candidate, `length ${length}`);
    assert.equal(readWindowsClaudeDaemonInboxAnnouncement(candidate)?.hookToken, token);
  }
});

test("stdin payload fields are never a source and never selected into metadata", () => {
  const metadata = selected({
    hook_event_name: "SessionStart",
    session_id: SESSION_ID,
    [CLAUDE_INBOX_SOCKET_ENV]: ENDPOINT,
    [CLAUDE_INBOX_TOKEN_ENV]: TOKEN,
    socket: ENDPOINT,
    token: TOKEN,
  });
  assert.ok(!JSON.stringify(metadata).includes(TOKEN));
  assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("claude", metadata, {}, "win32"), undefined);
});

test("never throws on hostile env access", () => {
  const env = new Proxy({}, { get: () => { throw new Error(TOKEN); } });
  assert.equal(selectWindowsClaudeDaemonInboxAnnouncement("claude", ROOT_START, env, "win32"), undefined);
});
