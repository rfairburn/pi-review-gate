import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isBlockedAddress, parseIp } from "../src/web/ip";
import {
  classifyPublicUrlError,
  decodeResponseText,
  downloadText,
  PublicUrlValidationError,
  resolveDdgsHelperPath,
  runDdgsSearch,
  validatePublicUrl,
  validatedPublicUrl,
  type NetworkOptions,
} from "../src/web/network";

// Unit table tests for the canonical, fail-closed SSRF range check.

const blockedAddresses = [
  // IPv4 specials.
  "0.0.0.0",
  "0.1.2.3",
  "10.0.0.1",
  "100.64.0.1",
  "100.127.255.255",
  "127.0.0.1",
  "169.254.169.254",
  "172.16.0.1",
  "172.31.255.255",
  "192.0.0.1",
  "192.0.2.1",
  "192.88.99.1",
  "192.168.0.1",
  "198.18.0.1",
  "198.19.255.255",
  "198.51.100.1",
  "203.0.113.1",
  "224.0.0.1",
  "240.0.0.1",
  "255.255.255.255",
  // IPv6 basics.
  "::",
  "::1",
  "fe80::1",
  "febf::ffff:ffff:ffff:ffff:ffff:ffff",
  "fc00::1",
  "fd12:3456::1",
  "fec0::1",
  "feff::1",
  "ff02::1",
  "2001:db8::1",
  "2001:db8:abcd::1",
  "100::1",
  "100::ffff:ffff:ffff:ffff",
  "2001::1",
  // IPv4-mapped IPv6 (hex and dotted spellings; WHATWG URL normalization
  // rewrites dotted mapped literals to hex, so both must be rejected).
  "::ffff:7f00:1",
  "::ffff:7f00:0001",
  "::FFFF:7F00:1",
  "::ffff:127.0.0.1",
  "::ffff:a9fe:a9fe",
  "::ffff:0a00:0001",
  "::ffff:c0a8:0101",
  "::ffff:ac1f:0001",
  "::ffff:192.0.2.1",
  "::ffff:0.0.0.0",
  // IPv4-compatible IPv6.
  "::7f00:1",
  "::127.0.0.1",
  "::a9fe:a9fe",
  "::2:1",
  // NAT64 well-known prefix 64:ff9b::/96 (hex and dotted) and local-use /48.
  "64:ff9b::7f00:1",
  "64:ff9b::127.0.0.1",
  "64:ff9b:0:0:0:0:7f00:1",
  "64:ff9b::c0a8:0101",
  "64:ff9b:1::7f00:1",
  "64:ff9b:1:0:0:0:0:0",
  // 6to4 2002::/16.
  "2002:7f00:1::",
  "2002:7f00:1::1",
  "2002:7f00:0001:0000:0000:0000:0000:0000",
  "2002:c0a8:0101::",
  // Unparseable input is fail-closed.
  "not-an-address",
  "1.2.3",
  "1.2.3.4.5",
  "256.1.1.1",
  "01.2.3.4",
  "1:2:3:4:5:6:7:8:9",
  "12345::",
  "::ffff:1.2.3.256",
  "fe80::1%eth0",
  "",
  "0",
];

test("isBlockedAddress rejects special-purpose and embedded-IPv4 forms", () => {
  for (const address of blockedAddresses) {
    assert.equal(isBlockedAddress(address), true, `expected ${JSON.stringify(address)} to be blocked`);
  }
});

test("isBlockedAddress accepts public literals (positive controls and boundaries)", () => {
  const publicAddresses = [
    "8.8.8.8",
    "1.1.1.1",
    "172.32.0.1",
    "100.128.0.1",
    "192.0.3.1",
    "192.167.0.1",
    "198.20.0.1",
    "198.51.101.1",
    "203.0.114.1",
    "223.255.255.255",
    "2606:4700:4700::1111",
    "2606:4700:4700::ffff:ffff",
    "2a00:1450:4001:81b::200e",
    // Just outside the discard-only 100::/64 prefix.
    "100:0:0:1::",
    // Public IPv4 embedded in mapped / NAT64 / 6to4 wrappers is extracted and
    // allowed through the same IPv4 blocklist.
    "::ffff:8.8.8.8",
    "::ffff:808:808",
    "64:ff9b::808:808",
    "2002:808:808::",
  ];
  for (const address of publicAddresses) {
    assert.equal(isBlockedAddress(address), false, `expected ${JSON.stringify(address)} to be allowed`);
  }
});

test("canonical parser expands compressed IPv6 forms consistently", () => {
  const loopbackForms = ["::1", "0:0:0:0:0:0:0:1", "::0.0.0.1"];
  for (const form of loopbackForms) {
    assert.equal(isBlockedAddress(form), true, `expected ${form} to be blocked`);
  }
  const metadataForms = ["::ffff:169.254.169.254", "::a9fe:a9fe", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::"];
  for (const form of metadataForms) {
    assert.equal(isBlockedAddress(form), true, `expected ${form} (cloud metadata) to be blocked`);
  }
  assert.equal(parseIp("fe80::1%eth0")?.version, 6);
  assert.equal(parseIp("::ffff:127.0.0.1")?.version, 6);
  assert.equal(parseIp("8.8.8.8")?.version, 4);
  assert.equal(parseIp("not-an-address"), undefined);
});

const localNetworkAddresses = [
  // IPv4 loopback.
  "127.0.0.1",
  "127.255.255.254",
  // RFC1918 private.
  "10.1.2.3",
  "172.16.0.1",
  "172.31.255.255",
  "192.168.1.1",
  // IPv4 link-local incl. the cloud-metadata endpoint.
  "169.254.169.254",
  "169.254.0.1",
  // IPv6 loopback, unique-local, link-local, deprecated site-local, and the
  // local-use NAT64 prefix.
  "::1",
  "fc00::1",
  "fd12:3456::1",
  "fe80::1",
  "febf::ffff:ffff:ffff:ffff:ffff:ffff",
  "fec0::1",
  "feff::1",
  "64:ff9b:1::",
  // IPv4 embedded in IPv6 runs through the SAME relaxed table.
  "::ffff:127.0.0.1",
  "::ffff:169.254.169.254",
  "::a9fe:a9fe",
  "64:ff9b::a9fe:a9fe",
  "2002:7f00:1::",
  "2002:a9fe:a9fe::",
];

test("isBlockedAddress admits local-network destinations only under the explicit opt-in", () => {
  for (const address of localNetworkAddresses) {
    assert.equal(
      isBlockedAddress(address, { allowLocalNetworks: true }),
      false,
      `expected ${JSON.stringify(address)} to be admitted under the local opt-in`,
    );
    // Default stays public-only: the same address is blocked without the opt-in.
    assert.equal(isBlockedAddress(address), true, `expected ${JSON.stringify(address)} to stay blocked by the public-only default`);
  }
});

test("local-network opt-in still blocks purpose-invalid and non-local special ranges", () => {
  const stillBlocked = [
    "0.0.0.0",          // this-network: purpose-invalid
    "100.64.0.1",       // CGNAT: shared address space, not in the agreed local set
    "192.0.2.1",        // TEST-NET-1
    "198.18.0.1",       // benchmarking
    "224.0.0.1",        // IPv4 multicast: protocol/connection limitation
    "255.255.255.255",  // broadcast
    "::",               // unspecified
    "::ffff:224.0.0.1", // embedded multicast via mapped wrapper
    "64:ff9b::e000:1",  // embedded multicast via NAT64 well-known prefix
    "2002:e000:1::",    // embedded multicast via 6to4
    "2001::1",          // Teredo
    "100::1",           // discard-only
    "2001:db8::1",      // documentation
    "ff02::1",          // IPv6 multicast
    "not-an-address",   // unparseable input fails closed in both modes
  ];
  for (const address of stillBlocked) {
    assert.equal(
      isBlockedAddress(address, { allowLocalNetworks: true }),
      true,
      `expected ${JSON.stringify(address)} to stay blocked even under the local opt-in`,
    );
  }
});

test("validatePublicUrl admits local-network destinations only under the explicit opt-in", async () => {
  // Default regression: synthetic DNS answering a loopback address still fails
  // closed with the established category and message.
  await assert.rejects(
    validatePublicUrl("http://local.test/", async () => ["127.0.0.1"]),
    (error: unknown) => error instanceof PublicUrlValidationError
      && error.category === "non_public_address_denied"
      && /non-public address/.test(error.message),
  );

  // Opted in: loopback, private, link-local (cloud metadata), and IPv6 local
  // answers are admitted and the full pinned answer set is returned.
  const admitted: Array<[string, string[]]> = [
    ["http://Loopback.test:8080/path", ["127.0.0.1"]],
    ["http://private.test/", ["10.0.0.5", "fd00::1"]],
    ["http://metadata.test/", ["169.254.169.254"]],
    ["http://v6local.test/", ["fe80::1"]],
  ];
  for (const [value, addresses] of admitted) {
    const validated = await validatePublicUrl(value, async () => addresses, { allowLocalNetworks: true });
    assert.deepEqual([...validated.addresses], addresses, `expected ${value} to admit ${JSON.stringify(addresses)}`);
    assert.equal(validated.hostname, new URL(value).hostname);
    assert.equal(validated.href, new URL(value).href);
  }
  // Mixed public + private answers are admitted wholesale under the opt-in.
  const mixed = await validatePublicUrl("http://mixed.test/", async () => ["203.0.114.1", "192.168.0.9"], { allowLocalNetworks: true });
  assert.deepEqual([...mixed.addresses], ["203.0.114.1", "192.168.0.9"]);

  // Purpose-invalid answers stay denied even under the opt-in (multicast is a
  // protocol/connection limitation, not a local network).
  await assert.rejects(
    validatePublicUrl("http://multicast.test/", async () => ["224.0.0.1"], { allowLocalNetworks: true }),
    (error: unknown) => error instanceof PublicUrlValidationError
      && error.category === "non_public_address_denied"
      && /blocked special-purpose address/.test(error.message),
  );

  // Malformed input still fails truthfully under the opt-in.
  await assert.rejects(
    validatePublicUrl("ftp://local.test/", async () => ["127.0.0.1"], { allowLocalNetworks: true }),
    /Only http and https/,
  );
  await assert.rejects(
    validatePublicUrl("http://user:pass@local.test/", async () => ["127.0.0.1"], { allowLocalNetworks: true }),
    /credentials/,
  );
  await assert.rejects(
    validatePublicUrl("http://unresolved.test/", async () => [], { allowLocalNetworks: true }),
    /did not resolve/,
  );
});

test("validatedPublicUrl rejects WHATWG-normalized mapped literals without DNS or network", async () => {
  // The WHATWG URL parser serializes IPv6 literals in hex, so dotted input is
  // normalized before validation; both spellings must be rejected.
  assert.equal(new URL("http://[::ffff:127.0.0.1]/").hostname, "[::ffff:7f00:1]");
  for (const url of [
    "http://[::ffff:7f00:1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::7f00:1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[2002:7f00:1::]/",
    "http://[fec0::1]/",
    "http://127.0.0.1/",
    "http://198.18.0.1/",
  ]) {
    await assert.rejects(validatedPublicUrl(url), /non-public address/, `expected ${url} to be rejected`);
  }
  await assert.doesNotReject(validatedPublicUrl("http://[2606:4700:4700::1111]/"));
});

test("public-URL validation failures carry site-assigned categories, never message-derived ones", async () => {
  // The hostile input embeds the exact SSRF-denial phrase and DNS error
  // tokens; its category must come from the failure site, not this text.
  const hostile = "resolves to a non-public address ENOTFOUND getaddrinfo";
  const cases: Array<{ value: string; resolve?: (hostname: string) => Promise<string[]>; category: string }> = [
    { value: hostile, category: "invalid_url" },
    { value: "ftp://example.test/", category: "invalid_url" },
    { value: "https://user:pass@example.test/", category: "invalid_url" },
    { value: "http://empty.test/", resolve: async () => [], category: "dns_resolution_failed" },
    { value: "http://blocked.test/", resolve: async () => ["127.0.0.1"], category: "non_public_address_denied" },
  ];
  for (const { value, resolve, category } of cases) {
    await assert.rejects(
      validatePublicUrl(value, resolve ?? (async () => ["93.184.216.34"])),
      (error: unknown) => error instanceof PublicUrlValidationError && error.category === category,
      `expected ${category} for ${value}`,
    );
  }

  // Untyped errors are classified by structured codes only; incidental denial
  // or DNS phrases in arbitrary text must never produce those categories.
  assert.equal(classifyPublicUrlError(new Error(`Invalid URL: ${hostile}`)), "invalid_url");
  assert.equal(classifyPublicUrlError(Object.assign(new Error("boom"), { code: "ENOTFOUND" })), "dns_resolution_failed");
  assert.equal(classifyPublicUrlError(Object.assign(new Error("boom"), { code: "EAI_AGAIN" })), "dns_resolution_failed");
  assert.equal(classifyPublicUrlError(new Error("something else")), "invalid_url");
});

test("downloadText cannot connect to a loopback server through mapped or compatible literals", async () => {
  let connections = 0;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("probe-ok");
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolveServer) => server.listen(0, "127.0.0.1", resolveServer));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  const options: NetworkOptions = { timeoutMs: 2_000, maxBytes: 65_536, userAgent: "pi-review-gate-test" };
  try {
    // Positive control: the server is genuinely reachable over the loopback
    // IPv4 stack with a direct (unvalidated) fetch.
    const direct = await fetch(`http://127.0.0.1:${port}/probe`);
    assert.equal(direct.status, 200);
    assert.equal(await direct.text(), "probe-ok");
    const connectionsAfterControl = connections;
    assert.ok(connectionsAfterControl >= 1);

    // Blocked literal forms must be rejected before any connection is made.
    const blockedUrls = [
      `http://[::ffff:127.0.0.1]:${port}/probe`,
      `http://[::ffff:7f00:1]:${port}/probe`,
      `http://[::7f00:1]:${port}/probe`,
      `http://[64:ff9b::7f00:1]:${port}/probe`,
      `http://[2002:7f00:1::]:${port}/probe`,
    ];
    for (const url of blockedUrls) {
      await assert.rejects(downloadText(url, options), /non-public address/, `expected ${url} to be rejected`);
    }
    assert.equal(connections, connectionsAfterControl, "blocked forms must not open new connections");
  } finally {
    await new Promise<void>((resolveClose, rejectClose) => server.close((error) => (error ? rejectClose(error) : resolveClose())));
  }
});

// L7: response decoding must fall back to UTF-8 when the declared charset is
// unknown or unsupported instead of letting a TextDecoder RangeError escape.
const utf8Hello = new TextEncoder().encode("héllo"); // "héllo" as UTF-8 bytes
const latin1Hello = new Uint8Array([0x68, 0xe9, 0x6c, 0x6c, 0x6f]); // same text in ISO-8859-1

test("decodeResponseText honors a supported declared charset", () => {
  const text = decodeResponseText("text/html; charset=iso-8859-1", latin1Hello);
  assert.equal(text, "héllo");
  // The same bytes decoded as UTF-8 would contain a replacement character, so
  // the equality above proves the declared label was actually used.
  assert.notEqual(new TextDecoder("utf-8").decode(latin1Hello), text);
});

test("decodeResponseText falls back to UTF-8 for unknown or unsupported charsets", () => {
  for (const contentType of ["text/plain; charset=x-not-a-real-charset", 'text/plain; charset="x-bogus"']) {
    assert.equal(decodeResponseText(contentType, utf8Hello), "héllo", `expected ${contentType} to fall back to UTF-8`);
  }
});

test("decodeResponseText treats malformed content-type headers as UTF-8", () => {
  for (const contentType of ["text/plain; charset=", "text/plain; charset=;", "", null]) {
    assert.equal(decodeResponseText(contentType, utf8Hello), "héllo", `expected ${JSON.stringify(contentType)} to decode as UTF-8`);
  }
});

test("decodeResponseText decodes absent charset declarations as UTF-8", () => {
  for (const contentType of ["text/html", "application/json; version=1"]) {
    assert.equal(decodeResponseText(contentType, utf8Hello), "héllo", `expected ${JSON.stringify(contentType)} to decode as UTF-8`);
  }
});

test("runDdgsSearch ignores helper overrides and invokes the packaged bridge", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-ddgs-helper-"));
  const fakePython = join(root, "python");
  const injectedHelper = join(root, "injected-helper.py");
  const capturedHelper = join(root, "captured-helper");
  await writeFile(injectedHelper, "this helper must never execute\n", "utf8");
  await writeFile(fakePython, [
    "#!/usr/bin/env bash",
    // With -I, the packaged helper path is argv[2].
    "printf '%s' \"$2\" > \"$CAPTURED_HELPER\"",
    "cat >/dev/null",
    "printf '%s' '{\"ok\":true,\"results\":[]}'",
    "",
  ].join("\n"), "utf8");
  await chmod(fakePython, 0o755);

  // Native Windows cannot exec the POSIX-shebang fake above: the direct
  // CreateProcessW spawn fails with ENOENT before any child exists, so this
  // fixture's real-child coverage ran on POSIX only. On win32 a narrowly
  // scoped substitution at the CommonJS child_process.spawn boundary (the #992
  // forwarding precedent) admits this fixture's exact fake executable path by
  // re-launching it through the real host Node executable with a `.cjs`
  // recorder. The recorder receives the original argv unchanged as separate
  // arguments after its own script path — Node consumes only the recorder
  // script, never the fixture's '-I' — then drains and parses the request on
  // stdin, records the packaged bridge it was given, and prints the same
  // deterministic JSON through the same real pipes. Every non-fixture spawn is
  // forwarded to the real spawn untouched, the substitution is installed only
  // around this one runDdgsSearch call, and it is restored in `finally`.
  // Production still spawns the configured executable with exactly
  // ['-I', packaged bridge] and piped stdio; POSIX keeps the original real
  // Bash fake with no seam at all.
  const windowsLaunches: string[][] = [];
  let restoreWindowsSpawn: (() => void) | undefined;
  if (process.platform === "win32") {
    const recorderPath = join(root, "ddgs-fake-python-recorder.cjs");
    await writeFile(recorderPath, [
      '"use strict";',
      "// Windows-only recorder for the DDGS fake-Python fixture in this test.",
      "// process.argv: [node, this script, <fake python>, '-I', <packaged bridge>].",
      "// Node consumed only this script; the original spawn argv follows unchanged.",
      "const fs = require('node:fs');",
      "const originalArgv = process.argv.slice(2);",
      "let request = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { request += chunk; });",
      "process.stdin.on('end', () => {",
      "  try {",
      "    JSON.parse(request);",
      "  } catch {",
      "    process.stderr.write('ddgs recorder received an unparsable request\\n');",
      "    process.exitCode = 1;",
      "    return;",
      "  }",
      "  // Mirror the Bash fake: with -I, the packaged bridge is original argv[2].",
      "  fs.writeFileSync(process.env.CAPTURED_HELPER, originalArgv[2]);",
      "  process.stdout.write(JSON.stringify({ ok: true, results: [] }));",
      "});",
      "",
    ].join("\n"), "utf8");
    restoreWindowsSpawn = installWindowsFakePythonForwarder(fakePython, recorderPath, windowsLaunches);
  }

  const previousPython = process.env.PI_REVIEW_GATE_DDGS_PYTHON;
  const previousHelper = process.env.PI_REVIEW_GATE_DDGS_HELPER;
  const previousCapture = process.env.CAPTURED_HELPER;
  process.env.PI_REVIEW_GATE_DDGS_PYTHON = fakePython;
  process.env.PI_REVIEW_GATE_DDGS_HELPER = injectedHelper;
  process.env.CAPTURED_HELPER = capturedHelper;
  try {
    assert.deepEqual(
      await runDdgsSearch({ query: "trust boundary", maxResults: 1, timeoutMs: 2_000 }),
      { results: [] },
    );
  } finally {
    restoreWindowsSpawn?.();
    restoreEnvironment("PI_REVIEW_GATE_DDGS_PYTHON", previousPython);
    restoreEnvironment("PI_REVIEW_GATE_DDGS_HELPER", previousHelper);
    restoreEnvironment("CAPTURED_HELPER", previousCapture);
  }

  const helper = await readFile(capturedHelper, "utf8");
  assert.equal(helper, resolveDdgsHelperPath());
  // Anchored to the compiled test file (dist-test/tests/) so the expectation
  // does not depend on the test process working directory.
  assert.equal(helper, resolve(__dirname, "../../scripts/ddgs-search.py"));
  assert.notEqual(helper, injectedHelper);
  if (process.platform === "win32") {
    // Non-vacuous seam evidence independent of the child's self-report: the
    // substitution fired exactly once, for the fixture's fake executable, and
    // saw the unchanged original argv — the exact '-I' isolated-mode flag and
    // the real packaged bridge path, never the injected helper.
    assert.deepEqual(windowsLaunches, [[fakePython, "-I", resolveDdgsHelperPath()]]);
  }
});

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

type TestSpawn = (file: string, args?: readonly string[], options?: SpawnOptions) => ChildProcess;

/**
 * Windows-only spawn substitution for the DDGS fake-Python fixture above.
 *
 * Production `runDdgsSearch` resolves `spawn` through the CommonJS
 * `node:child_process` exports object on every call, so a scoped replacement
 * on that object sees the exact child production spawns — the same call-time
 * seam the #992 Git observer forwards through. Only the fixture's exact fake
 * executable path is substituted: the launch is recorded, then re-issued as a
 * real host Node child running the fixture's `.cjs` recorder with the
 * original argv passed unchanged as separate arguments after the recorder
 * script (Node consumes the script only, never its '-I' argument) and the
 * original stdio options. Every other spawn call is forwarded to the real
 * spawn untouched. The returned function restores the original export and
 * must run in `finally` once the measured call has settled.
 */
function installWindowsFakePythonForwarder(
  fakePythonPath: string,
  recorderPath: string,
  launches: string[][],
): () => void {
  const childProcessExports = require("node:child_process") as { spawn: TestSpawn };
  const realSpawn = childProcessExports.spawn;
  childProcessExports.spawn = (file, args, options) => {
    if (file !== fakePythonPath) return realSpawn(file, args, options);
    launches.push([file, ...(args ?? [])]);
    return realSpawn(process.execPath, [recorderPath, file, ...(args ?? [])], options);
  };
  return () => { childProcessExports.spawn = realSpawn; };
}
