import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION,
  WINDOWS_LAUNCH_ARTIFACT_MARKER,
  bindWindowsPathIdentity,
  isExactWindowsStateRootSpelling,
  openWindowsLaunchArtifactLease,
  validateWindowsLaunchArtifactEnvelope,
  verifyWindowsLaunchArtifactProof,
  type WindowsLaunchArtifactLease,
} from "../src/session-host/native-windows-launch-artifact-lease";
import { NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS } from "../src/session-host/native-review-hook-protocol";

// Portable half of the inert Windows launch-artifact lease: pure envelope,
// schema, and spelling validation, the identity-binding rule, the platform
// refusal, and proof recognition. The native NTFS cases live in
// tests/launch-artifact-lease-windows-native.test.ts. Every example
// below is synthetic; none is a real credential.

const MARK = { marker: WINDOWS_LAUNCH_ARTIFACT_MARKER, classification: WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION } as const;
const HANDLER = { type: "command", command: "C:\\Fixture\\node.exe", args: ["C:\\Fixture\\relay.js"], timeout: 5, onFailure: "continue" };
const HOOK_MAP = { SessionStart: [{ hooks: [HANDLER] }], Stop: [{ hooks: [HANDLER] }] };
const SETTINGS_TEXT = `${JSON.stringify({ hooks: HOOK_MAP, statusLine: { type: "command", command: "C:\\Fixture\\status.cmd" } })}\n`;
const MANIFEST_TEXT = `${JSON.stringify({ name: "example-observer", version: "1.0.0", description: "synthetic example" })}\n`;
const HOOKS_TEXT = `${JSON.stringify({ hooks: HOOK_MAP })}\n`;
const MCP_SERVER = { type: "stdio", command: "C:\\Fixture\\node.exe", args: ["C:\\Fixture\\relay.js"], env: { PSModulePath: "C:\\Fixture\\Modules" } };
const MCP_TEXT = `${JSON.stringify({ mcpServers: { "pi-review-gate": MCP_SERVER } })}\n`;

function settings(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...MARK, kind: "claude-settings", name: "example-settings.json", text: SETTINGS_TEXT, ...overrides };
}

function plugin(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...MARK, kind: "claude-plugin", name: "example-plugin", manifest: MANIFEST_TEXT, hooks: HOOKS_TEXT, ...overrides };
}

function mcp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...MARK, kind: "claude-mcp-config", name: "example-mcp.json", text: MCP_TEXT, ...overrides };
}

function reason(lane: unknown, envelope: unknown): string {
  const result = validateWindowsLaunchArtifactEnvelope(lane, envelope);
  return result.ok ? `ok:${result.kind}` : result.reason;
}

test("launch artifact envelope admits only the marked generated kinds each lane may stage", () => {
  assert.equal(reason("native-hook-observer", settings()), "ok:claude-settings");
  assert.equal(reason("native-hook-observer", settings({ text: JSON.stringify({ hooks: HOOK_MAP }) })), "ok:claude-settings");
  assert.equal(reason("native-hook-observer", plugin()), "ok:claude-plugin");
  assert.equal(reason("native-review-hook", plugin()), "ok:claude-plugin");
  assert.equal(reason("native-mcp-config", mcp()), "ok:claude-mcp-config");
  const { env: _env, ...noEnv } = MCP_SERVER;
  assert.equal(reason("native-mcp-config", mcp({ text: JSON.stringify({ mcpServers: { x: noEnv } }) })), "ok:claude-mcp-config");
  // Cross-lane kinds are refused, never coerced.
  assert.equal(reason("native-review-hook", settings()), "kind-not-permitted");
  assert.equal(reason("native-mcp-config", settings()), "kind-not-permitted");
  assert.equal(reason("native-hook-observer", mcp()), "kind-not-permitted");
  assert.equal(reason("native-unknown-lane", settings()), "lane-unknown");
  assert.equal(reason(undefined, settings()), "lane-unknown");
});

test("launch artifact envelope refuses an unmarked, misclassified, or widened envelope", () => {
  const { marker: _marker, ...unmarked } = settings();
  assert.equal(reason("native-hook-observer", unmarked), "envelope-invalid");
  assert.equal(reason("native-hook-observer", settings({ marker: "pi-review-gate/windows-launch-artifact/v0" })), "envelope-invalid");
  assert.equal(reason("native-hook-observer", settings({ classification: "secret" })), "envelope-invalid");
  assert.equal(reason("native-hook-observer", settings({ kind: "claude-skill" })), "envelope-invalid");
  assert.equal(reason("native-hook-observer", settings({ extra: "x" })), "envelope-invalid");
  assert.equal(reason("native-hook-observer", { ...settings(), manifest: MANIFEST_TEXT }), "envelope-invalid");
  assert.equal(reason("native-hook-observer", plugin({ text: SETTINGS_TEXT })), "envelope-invalid");
  assert.equal(reason("native-hook-observer", settings({ text: 42 })), "envelope-invalid");
  assert.equal(reason("native-hook-observer", settings({ name: 7 })), "envelope-invalid");
  assert.equal(reason("native-hook-observer", null), "envelope-invalid");
  assert.equal(reason("native-hook-observer", [settings()]), "envelope-invalid");
  assert.equal(reason("native-hook-observer", JSON.stringify(settings())), "envelope-invalid");
  class Shaped {
    marker = WINDOWS_LAUNCH_ARTIFACT_MARKER;
    classification = WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION;
    kind = "claude-settings";
    name = "example-settings.json";
    text = SETTINGS_TEXT;
  }
  assert.equal(reason("native-hook-observer", new Shaped()), "envelope-invalid");
});

test("launch artifact envelope is copied from own data properties: accessors, proxies, and symbols refuse without running caller code", () => {
  let reads = 0;
  const changing = settings();
  Object.defineProperty(changing, "text", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? SETTINGS_TEXT : JSON.stringify({ hooks: HOOK_MAP, permissions: { allow: ["*"] } });
    },
  });
  assert.equal(reason("native-hook-observer", changing), "envelope-invalid");
  assert.equal(reads, 0, "an accessor is never invoked");
  let traps = 0;
  const handler: ProxyHandler<Record<string, unknown>> = new Proxy({}, { get: () => { traps += 1; return undefined; } });
  assert.equal(reason("native-hook-observer", new Proxy(settings(), handler)), "envelope-invalid");
  assert.equal(traps, 0, "a proxy trap is never invoked");
  assert.equal(reason("native-hook-observer", { ...settings(), [Symbol("extra")]: "x" }), "envelope-invalid");
  assert.equal(reason("native-hook-observer", Object.assign(Object.create(null), settings())), "ok:claude-settings");
});

test("launch artifact names are exact lower-case leaves with no alias, device, or traversal form", () => {
  for (const name of [
    "Example.json", "example.JSON", "example", ".json", "-example.json", "example-.json", "con.json", "nul.json",
    "com1.json", "lpt9.json", "conin$.json", "../example.json", "nested\\example.json", "nested/example.json",
    "progra~1.json", "example.json:stream", "example .json", "example..json", `${"a".repeat(49)}.json`, "",
  ]) {
    assert.equal(reason("native-hook-observer", settings({ name })), "name-invalid", name);
  }
  for (const name of ["Example", "con", "aux", "plugin.dir", "a/b", "a\\b", "..", ".claude-plugin", "hooks~1", "a".repeat(49)]) {
    assert.equal(reason("native-hook-observer", plugin({ name })), "name-invalid", name);
  }
  assert.equal(reason("native-hook-observer", settings({ name: "a.json" })), "ok:claude-settings");
  assert.equal(reason("native-hook-observer", plugin({ name: "a".repeat(48) })), "ok:claude-plugin");
});

test("launch artifact documents keep their bounds and well-formed text", () => {
  const lane = "native-hook-observer";
  for (const text of ["[]", "{}", "not json", "", `{"hooks":{"Stop":"\u0001"}}`, `{"hooks":{"Stop":"\ud800"}}`]) {
    assert.equal(reason(lane, settings({ text })), "content-invalid", JSON.stringify(text));
  }
  const huge = { ...HANDLER, command: "x".repeat(64 * 1024) };
  assert.equal(reason(lane, settings({ text: JSON.stringify({ hooks: { Stop: [{ hooks: [huge] }] } }) })), "content-too-large");
  const longCommand = { ...HANDLER, command: "x".repeat(2049) };
  assert.equal(reason(lane, settings({ text: JSON.stringify({ hooks: { Stop: [{ hooks: [longCommand] }] } }) })), "content-invalid");
  const manyArgs = { ...HANDLER, args: Array.from({ length: 17 }, () => "a") };
  assert.equal(reason(lane, settings({ text: JSON.stringify({ hooks: { Stop: [{ hooks: [manyArgs] }] } }) })), "content-invalid");
});

test("launch artifact documents admit only the generated nested forms", () => {
  const lane = "native-hook-observer";
  const settingsWith = (document: unknown): string => reason(lane, settings({ text: JSON.stringify(document) }));
  // Top level.
  assert.equal(settingsWith({ hooks: HOOK_MAP, permissions: { allow: ["*"] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: HOOK_MAP, enabledPlugins: {} }), "content-invalid");
  assert.equal(settingsWith({ statusLine: { type: "command", command: "x" } }), "content-invalid");
  assert.equal(settingsWith({ hooks: {} }), "content-invalid");
  // Events, groups, and handlers.
  assert.equal(settingsWith({ hooks: { Notification: [{ hooks: [HANDLER] }] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: { Stop: [] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: { Stop: [{ matcher: "*", hooks: [HANDLER] }] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: { Stop: [{ hooks: [] }] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: { Stop: [{ hooks: [{ ...HANDLER, headers: { "x-example": "y" } }] }] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: { Stop: [{ hooks: [{ ...HANDLER, env: { EXAMPLE: "y" } }] }] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: { Stop: [{ hooks: [{ ...HANDLER, type: "http", url: "https://example.invalid" }] }] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: { Stop: [{ hooks: [{ ...HANDLER, args: [7] }] }] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: { Stop: [{ hooks: [{ ...HANDLER, timeout: 0 }] }] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: { Stop: [{ hooks: [{ ...HANDLER, onFailure: "block" }] }] } }), "content-invalid");
  assert.equal(settingsWith({ hooks: HOOK_MAP, statusLine: { type: "command", command: "x", padding: 0 } }), "content-invalid");
  // Plugin manifest and hooks file.
  assert.equal(reason(lane, plugin({ manifest: JSON.stringify({ version: "1.0.0" }) })), "content-invalid");
  assert.equal(reason(lane, plugin({ manifest: JSON.stringify({ name: "Bad Name" }) })), "content-invalid");
  assert.equal(reason(lane, plugin({ manifest: JSON.stringify({ name: "example", mcpServers: {} }) })), "content-invalid");
  assert.equal(reason(lane, plugin({ manifest: JSON.stringify({ name: "example", commands: "./commands" }) })), "content-invalid");
  assert.equal(reason(lane, plugin({ hooks: JSON.stringify(HOOK_MAP) })), "content-invalid");
  assert.equal(reason(lane, plugin({ hooks: JSON.stringify({ hooks: [] }) })), "content-invalid");
  // MCP config: one stdio server, command, args, and at most PSModulePath.
  const mcpWith = (document: unknown): string => reason("native-mcp-config", mcp({ text: JSON.stringify(document) }));
  assert.equal(mcpWith({ hooks: HOOK_MAP }), "content-invalid");
  assert.equal(mcpWith({ mcpServers: {} }), "content-invalid");
  assert.equal(mcpWith({ mcpServers: { a: MCP_SERVER, b: MCP_SERVER } }), "content-invalid");
  assert.equal(mcpWith({ mcpServers: { "bad name": MCP_SERVER } }), "content-invalid");
  assert.equal(mcpWith({ mcpServers: { a: { ...MCP_SERVER, type: "http", url: "https://example.invalid" } } }), "content-invalid");
  assert.equal(mcpWith({ mcpServers: { a: { ...MCP_SERVER, headers: { "x-example": "y" } } } }), "content-invalid");
  assert.equal(mcpWith({ mcpServers: { a: { ...MCP_SERVER, env: { PSModulePath: "C:\\x", EXAMPLE: "y" } } } }), "content-invalid");
  assert.equal(mcpWith({ mcpServers: { a: { ...MCP_SERVER, env: { EXAMPLE: "y" } } } }), "content-invalid");
  assert.equal(mcpWith({ mcpServers: { a: { ...MCP_SERVER, args: [] } } }), "content-invalid");
  assert.equal(mcpWith({ mcpServers: { a: { ...MCP_SERVER, alwaysAllow: ["*"] } } }), "content-invalid");
});

test("launch artifact hook timeouts keep the ten-minute ceiling except the review lane's two exact held hooks", () => {
  const HELD = NATIVE_REVIEW_HOOK_TIMEOUT_SECONDS;
  assert.equal(HELD, 3600, "the review protocol's one fixed hold timeout, unchanged");
  const withTimeouts = (timeouts: Record<string, unknown>): string =>
    `${JSON.stringify({ hooks: Object.fromEntries(Object.entries(timeouts).map(([event, timeout]) => [event, [{ hooks: [{ ...HANDLER, timeout }] }]])) })}\n`;
  const review = (timeouts: Record<string, unknown>): string => reason("native-review-hook", plugin({ hooks: withTimeouts(timeouts) }));
  // The review lane's plugin: the held Stop and UserPromptSubmit handlers may
  // carry exactly the protocol hold, alone or together, beside short hooks.
  assert.equal(review({ Stop: HELD, UserPromptSubmit: HELD, PostToolUse: 30, PostToolUseFailure: 30 }), "ok:claude-plugin");
  assert.equal(review({ Stop: HELD }), "ok:claude-plugin");
  assert.equal(review({ UserPromptSubmit: HELD }), "ok:claude-plugin");
  assert.equal(review({ Stop: 600, UserPromptSubmit: 1 }), "ok:claude-plugin", "the generic range still holds there");
  // Any other value above the ceiling refuses, even on the held events.
  for (const timeout of [601, 3599, 3601, 7200, HELD * 2, Number.MAX_SAFE_INTEGER, 3600.5, "3600", -3600, 0]) {
    assert.equal(review({ Stop: timeout }), "content-invalid", `Stop ${String(timeout)}`);
    assert.equal(review({ UserPromptSubmit: timeout }), "content-invalid", `UserPromptSubmit ${String(timeout)}`);
  }
  // Event swaps: the hold on any other known event refuses on the review lane.
  for (const event of ["PostToolUse", "PostToolUseFailure", "PreToolUse", "SessionStart", "SessionEnd", "PreCompact", "StopFailure", "SubagentStart", "SubagentStop"]) {
    assert.equal(review({ Stop: HELD, UserPromptSubmit: HELD, [event]: HELD }), "content-invalid", event);
    assert.equal(review({ [event]: 601 }), "content-invalid", `${event} 601`);
  }
  // Wrong lane or kind: the observer lane keeps the ceiling on every event and document.
  assert.equal(reason("native-hook-observer", plugin({ hooks: withTimeouts({ Stop: HELD }) })), "content-invalid");
  assert.equal(reason("native-hook-observer", plugin({ hooks: withTimeouts({ UserPromptSubmit: HELD }) })), "content-invalid");
  assert.equal(reason("native-hook-observer", settings({ text: withTimeouts({ Stop: HELD }) })), "content-invalid");
  assert.equal(reason("native-review-hook", settings({ text: withTimeouts({ Stop: HELD }) })), "kind-not-permitted");
  // The hold widens no other part of the handler or document schema.
  const heldWith = (handler: Record<string, unknown>, extra: Record<string, unknown> = {}): string =>
    reason("native-review-hook", plugin({ hooks: JSON.stringify({ hooks: { Stop: [{ hooks: [{ ...HANDLER, timeout: HELD, ...handler }] }] }, ...extra }) }));
  assert.equal(heldWith({}), "ok:claude-plugin");
  assert.equal(heldWith({ env: { EXAMPLE: "y" } }), "content-invalid");
  assert.equal(heldWith({ type: "http", url: "https://example.invalid" }), "content-invalid");
  assert.equal(heldWith({ onFailure: "block" }), "content-invalid");
  assert.equal(heldWith({ matcher: "*" }), "content-invalid");
  assert.equal(heldWith({}, { statusLine: { type: "command", command: "x" } }), "content-invalid");
  assert.equal(reason("native-review-hook", plugin({
    hooks: JSON.stringify({ hooks: { Stop: [{ matcher: "*", hooks: [{ ...HANDLER, timeout: HELD }] }] } }),
  })), "content-invalid");
  assert.equal(reason("native-review-hook", plugin({
    hooks: JSON.stringify({ hooks: { Notification: [{ hooks: [{ ...HANDLER, timeout: HELD }] }] } }),
  })), "content-invalid");
  // The plugin manifest never carries hooks, held or otherwise.
  assert.equal(reason("native-review-hook", plugin({ manifest: withTimeouts({ Stop: HELD }) })), "content-invalid");
});

test("launch artifact documents refuse a duplicate decoded member name at any depth", () => {
  const server = JSON.stringify(MCP_SERVER);
  const unsupported = JSON.stringify({ type: "http", url: "https://example.invalid", headers: { "x-example": "y" } });
  // JSON.parse keeps the last member, so the shadowed unsupported server would
  // be written but never validated.
  const shadowed = `{"mcpServers":{"a":${unsupported}},"mcpServers":{"a":${server}}}`;
  assert.deepEqual(Object.keys(JSON.parse(shadowed) as object), ["mcpServers"]);
  assert.equal(reason("native-mcp-config", mcp({ text: shadowed })), "content-invalid");
  assert.equal(reason("native-mcp-config", mcp({ text: `{"mcpServers":{"a":${unsupported},"a":${server}}}` })), "content-invalid");
  // A nested duplicate spelled with a Unicode escape decodes to the same name.
  const handler = JSON.stringify(HANDLER);
  const escaped = `{"hooks":{"Stop":[{"hooks":[${handler}]}],"St\\u006fp":[{"hooks":[${handler}]}]}}`;
  assert.equal(reason("native-hook-observer", settings({ text: escaped })), "content-invalid");
  const escapedHandler = `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"C:\\\\Fixture\\\\a.exe","comm\\u0061nd":"C:\\\\Fixture\\\\b.exe"}]}]}}`;
  assert.equal(reason("native-hook-observer", plugin({ hooks: escapedHandler })), "content-invalid");
  // Equal names in different objects, and escaped names that decode
  // differently, remain the generated forms.
  assert.equal(reason("native-hook-observer", settings()), "ok:claude-settings");
  assert.equal(reason("native-hook-observer", plugin()), "ok:claude-plugin");
  assert.equal(reason("native-mcp-config", mcp()), "ok:claude-mcp-config");
  assert.equal(reason("native-hook-observer", settings({ text: `{"hooks":{"St\\u006fp":[{"hooks":[${handler}]}]}}` })), "ok:claude-settings");
});

test("launch artifact documents still refuse credential-shaped synthetic content inside admitted fields", () => {
  const lane = "native-hook-observer";
  const withArgs = (args: string[]): string =>
    reason(lane, settings({ text: JSON.stringify({ hooks: { Stop: [{ hooks: [{ ...HANDLER, args }] }] } }) }));
  assert.equal(withArgs(["--header", "Authorization: Bearer EXAMPLEONLYvalue"]), "secret-shaped-content");
  assert.equal(withArgs(["sk-EXAMPLEONLY000000000000"]), "secret-shaped-content");
  assert.equal(withArgs(["password=example-only"]), "secret-shaped-content");
  assert.equal(withArgs(["-----BEGIN PRIVATE KEY-----\\nEXAMPLEONLY\\n-----END PRIVATE KEY-----"]), "secret-shaped-content");
  assert.equal(
    reason(lane, plugin({ manifest: JSON.stringify({ name: "example", description: "Bearer EXAMPLEONLYvalue123" }) })),
    "secret-shaped-content",
  );
  assert.equal(
    reason("native-mcp-config", mcp({ text: JSON.stringify({ mcpServers: { a: { ...MCP_SERVER, args: ["token=example-only"] } } }) })),
    "secret-shaped-content",
  );
});

test("launch artifact state root spelling must already be the exact canonical drive path", () => {
  for (const accepted of ["C:\\state", "C:\\Users\\example\\.pi\\agent\\session-host", "D:\\a b\\c"]) {
    assert.equal(isExactWindowsStateRootSpelling(accepted), true, accepted);
  }
  for (const refused of [
    "c:\\state", "C:\\state\\", "C:/state", "C:\\state/sub", "C:\\", "C:", "C:state", "\\\\server\\share\\state",
    "\\\\?\\C:\\state", "\\\\.\\C:\\state", "C:\\a\\..\\state", "C:\\a\\.\\state", "C:\\a\\\\state", "C:\\state.",
    "C:\\state ", "C:\\state:stream", "C:\\st*te", "C:\\con", "C:\\nul.txt\\x", "C:\\COM1", "C:\\a\u0001b",
    `C:\\${"a".repeat(200)}`, "relative\\state", "", 7, null,
  ]) {
    assert.equal(isExactWindowsStateRootSpelling(refused), false, String(refused));
  }
});

test("launch artifact identity binding requires a complete handle identity and corroborates an omitted path volume", () => {
  const held = { dev: 7n, ino: 42n };
  let witnessed = 0;
  const witness = (identity: { dev: bigint; ino: bigint } | undefined) => () => {
    witnessed += 1;
    return identity;
  };
  // The path reports the volume: it must agree, and no witness is consulted.
  assert.equal(bindWindowsPathIdentity({ dev: 7n, ino: 42n }, held, witness(undefined)), true);
  assert.equal(bindWindowsPathIdentity({ dev: 8n, ino: 42n }, held, witness(held)), false);
  assert.equal(witnessed, 0);
  // A different file index never binds.
  assert.equal(bindWindowsPathIdentity({ dev: 7n, ino: 43n }, held, witness(held)), false);
  assert.equal(bindWindowsPathIdentity({ dev: 0n, ino: 43n }, held, witness(held)), false);
  // The path omits the volume: an independent reopen must corroborate exactly.
  assert.equal(bindWindowsPathIdentity({ dev: 0n, ino: 42n }, held, witness({ dev: 7n, ino: 42n })), true);
  assert.equal(bindWindowsPathIdentity({ dev: 0n, ino: 42n }, held, witness({ dev: 9n, ino: 42n })), false);
  assert.equal(bindWindowsPathIdentity({ dev: 0n, ino: 42n }, held, witness({ dev: 7n, ino: 41n })), false);
  assert.equal(bindWindowsPathIdentity({ dev: 0n, ino: 42n }, held, witness(undefined)), false);
  // An incomplete held identity never binds, whatever the path or witness says.
  assert.equal(bindWindowsPathIdentity({ dev: 0n, ino: 42n }, { dev: 0n, ino: 42n }, witness({ dev: 0n, ino: 42n })), false);
  assert.equal(bindWindowsPathIdentity({ dev: 7n, ino: 0n }, { dev: 7n, ino: 0n }, witness(held)), false);
});

test("launch artifact lease refuses every non-Windows platform with no filesystem effect", () => {
  const scratch = mkdtempSync(join(tmpdir(), "prg-wla-portable-"));
  try {
    for (const platform of ["linux", "darwin", "freebsd"] as const) {
      const result = openWindowsLaunchArtifactLease({ stateRoot: "C:\\state", lane: "native-hook-observer", platform });
      assert.deepEqual(result, { ok: false, reason: "platform-unsupported" });
      const posixRoot = openWindowsLaunchArtifactLease({ stateRoot: scratch, lane: "native-hook-observer", platform });
      assert.deepEqual(posixRoot, { ok: false, reason: "platform-unsupported" });
    }
    assert.deepEqual(readdirSync(scratch), []);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("launch artifact open request is copied from own data: an accessor or proxy refuses before any read or child", () => {
  const scratch = mkdtempSync(join(tmpdir(), "prg-wla-portable-"));
  try {
    let invoked = 0;
    const lane = (): "native-hook-observer" => {
      invoked += 1;
      return "native-hook-observer";
    };
    // The snapshot runs before the platform check, so this holds on every
    // host; on Windows a lane read twice could otherwise flip between checks.
    const accessorLane = Object.defineProperty({ stateRoot: scratch }, "lane", { get: lane, enumerable: true });
    const accessorRoot = Object.defineProperty({ lane: "native-hook-observer" }, "stateRoot", {
      get: () => {
        invoked += 1;
        return scratch;
      },
      enumerable: true,
    });
    const accessorTtl = Object.defineProperty({ stateRoot: scratch, lane: "native-hook-observer" }, "ttlMs", {
      get: () => {
        invoked += 1;
        return 1000;
      },
      enumerable: true,
    });
    const proxied = new Proxy({ stateRoot: scratch, lane: "native-hook-observer" }, {
      get: () => {
        invoked += 1;
        return undefined;
      },
      getOwnPropertyDescriptor: () => {
        invoked += 1;
        return undefined;
      },
      ownKeys: () => {
        invoked += 1;
        return [];
      },
    });
    const inherited = Object.create({ stateRoot: scratch, lane: "native-hook-observer" }) as object;
    const symbolKeyed = { stateRoot: scratch, lane: "native-hook-observer", [Symbol("extra")]: 1 };
    for (const input of [accessorLane, accessorRoot, accessorTtl, proxied, inherited, symbolKeyed, [scratch]]) {
      assert.deepEqual(
        openWindowsLaunchArtifactLease(input as unknown as Parameters<typeof openWindowsLaunchArtifactLease>[0]),
        { ok: false, reason: "root-not-canonical" },
      );
    }
    assert.equal(invoked, 0);
    assert.deepEqual(readdirSync(scratch), []);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("launch artifact proof verification recognizes no caller-built object, stamp, or string", () => {
  const fakeLease = {} as WindowsLaunchArtifactLease;
  const expectation = { lease: fakeLease, lane: "native-hook-observer", stateRoot: "C:\\state", operand: ["--settings", "C:\\state\\x.json"] } as const;
  for (const candidate of [
    undefined,
    null,
    "proof",
    "prg-launch-artifacts-00000000-0000-4000-8000-000000000000",
    42,
    {},
    Object.freeze(Object.create(null)),
    { lane: "native-hook-observer", stateRoot: "C:\\state", operand: ["--settings", "C:\\state\\x.json"] },
    { dev: "1", ino: "2", sha256: "0".repeat(64) },
    JSON.parse(JSON.stringify({ proof: true })),
    [],
  ]) {
    assert.deepEqual(verifyWindowsLaunchArtifactProof(candidate, expectation), { ok: false, reason: "unrecognized-proof" });
  }
});
