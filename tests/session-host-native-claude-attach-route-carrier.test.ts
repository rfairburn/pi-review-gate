/**
 * #912: the Windows bridge carrier of a hosted Claude private durable
 * attach-route reference.
 *
 * Two contracts, deliberately different sizes:
 *
 *   - the CARRIER is a launch-prep decision, so most of this file proves that a
 *     marked Windows launch is described exactly, that every other request is
 *     refused closed, and that the carrier performs no filesystem work of its
 *     own;
 *   - the SPELLINGS the child relays parse are one contract shared by the host
 *     and three one-shot children, so this file pins them together. Drift here is
 *     a launch that silently loses its credential source.
 *
 * The end-to-end behaviour this makes possible — a marked child that
 * authenticates only from the store's own seed-bound read, and the inline
 * credential it no longer receives — is proven in the suites that own those
 * lanes: `session-host-native-hook-relay`, `session-host-native-review-hook-
 * relay`, `session-host-native-mcp-relay`, and the three launch-prep suites.
 * Those suites are the ones classified for Windows execution in
 * .github/windows-test-coverage.json, so nothing here branches on the platform of
 * the runner.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import * as os from "node:os";
import { join, win32 } from "node:path";
import nodeTest from "node:test";

import * as nativeHookRelay from "../src/session-host/native-hook-relay";
import * as nativeMcpRelay from "../src/session-host/native-mcp-relay";
import * as nativeReviewHookRelay from "../src/session-host/native-review-hook-relay";
import {
  MAX_NATIVE_CLAUDE_ATTACH_ROUTE_LOCATOR_BYTES,
  NATIVE_CLAUDE_ATTACH_ROUTE_ARG,
  nativeClaudeAttachRouteArgv,
  resolveNativeClaudeAttachRouteCarrier,
  type NativeClaudeAttachRouteCarrier,
  type NativeClaudeAttachRouteCarrierReason,
} from "../src/session-host/native-claude-attach-route-carrier";
import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  createNativeClaudeAttachSeed,
  nativeClaudeAttachProtectionSupport,
  nativeClaudeAttachSeedPath,
} from "../src/session-host/native-claude-attach-routing-store";

const LAUNCH = "0123456789abcdef0123456789abcdef";
/** A drive letter no test reads or writes: the carrier must not touch it. */
const SYNTHETIC_DRIVE = "Z:";
/** Positive durable-store cases need the platform the store itself can prove. */
const STORE_SUPPORTED = nativeClaudeAttachProtectionSupport() === "verifiable";

function windowsSeedPath(launchId: string = LAUNCH, drive: string = SYNTHETIC_DRIVE): string {
  return `${drive}\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\${launchId}.seed.json`;
}

function resolve(attachRouteSeedPath: unknown, platform: NodeJS.Platform = "win32"): NativeClaudeAttachRouteCarrier {
  return resolveNativeClaudeAttachRouteCarrier({ platform, attachRouteSeedPath });
}

function readySeedPath(attachRouteSeedPath: string, platform: NodeJS.Platform = "win32"): string {
  const carrier = resolve(attachRouteSeedPath, platform);
  assert.equal(carrier.carrier, "ready", JSON.stringify(carrier));
  if (carrier.carrier !== "ready") throw new Error("unreachable");
  return carrier.seedPath;
}

function refused(attachRouteSeedPath: unknown, reason: NativeClaudeAttachRouteCarrierReason, platform: NodeJS.Platform = "win32"): void {
  assert.deepEqual(
    resolve(attachRouteSeedPath, platform),
    { carrier: "refused", reason },
    `carrier accepted ${JSON.stringify(attachRouteSeedPath)}`,
  );
}

/** One locator inside the store's own directory, for component-level cases. */
function inStoreDirectory(tail: string): string {
  return `${SYNTHETIC_DRIVE}\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\${tail}`;
}

nodeTest("cold route readers do not load the host roster ownership probe", () => {
  const carrier = require.resolve("../src/session-host/native-claude-attach-route-carrier");
  const reader = require.resolve("../src/session-host/native-claude-attach-route-windows-local-read");
  const roster = require.resolve("../src/session-host/roster-store");
  execFileSync(process.execPath, ["-e", `
    const assert = require('node:assert/strict');
    const [carrier, reader, roster] = process.argv.slice(1);
    require(carrier);
    require(reader);
    assert.equal(require.cache[roster], undefined, 'route imports must not start a roster host ownership probe');
  `, carrier, reader, roster], { timeout: 15_000, windowsHide: true });
});

nodeTest("no option is ordinary: the carrier adds nothing", () => {
  const carrier = resolve(undefined);
  assert.deepEqual(carrier, { carrier: "absent" });
  assert.deepEqual(nativeClaudeAttachRouteArgv(carrier), []);
});

nodeTest("a marked Windows launch carries the closed pair, unchanged", () => {
  const seedPath = windowsSeedPath();
  const carrier = resolve(seedPath);
  assert.equal(carrier.carrier, "ready", JSON.stringify(carrier));
  if (carrier.carrier !== "ready") throw new Error("unreachable");
  // The caller's own byte string, not a normalised or re-spelled copy.
  assert.equal(carrier.seedPath, seedPath);
  assert.deepEqual(carrier.argv, [NATIVE_CLAUDE_ATTACH_ROUTE_ARG, seedPath]);
  assert.deepEqual(nativeClaudeAttachRouteArgv(carrier), [NATIVE_CLAUDE_ATTACH_ROUTE_ARG, seedPath]);
  // One flag, one operand: the pointer is never split and never absorbed.
  assert.equal(carrier.argv.length, 2);
  assert.equal(carrier.argv[1], seedPath);
  // Forward-slash spelling is canonicalised by the store's own reader only in
  // its own flavor, so the carrier requires the store's spelling.
  assert.equal(resolve(seedPath.replace(/\\/gu, "/")).carrier, "refused");
});

nodeTest("the accepted spelling is the store's own spelling, not a second grammar", async () => {
  // The pure half, proven on every platform: the Windows spelling the store's own
  // Windows path flavor derives is exactly a path this carrier accepts, and a
  // POSIX spelling is refused. A second grammar invented here would drift on its
  // first rename. (`path.win32`, so a POSIX runner composes the same bytes.)
  const derived = win32.join(
    "C:\\Users\\someone\\AppData\\Local\\pi-review-gate\\state",
    NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
    `${LAUNCH}.seed.json`,
  );
  assert.equal(readySeedPath(derived), derived);
  assert.equal(resolve("/home/u/.local/share/pi-review-gate/state/native-claude-attach-route/0123456789abcdef0123456789abcdef.seed.json").carrier, "refused");
  assert.equal(nativeClaudeAttachSeedPath("C:\\state", "0123456789ABCDEF0123456789abcdef"), undefined);
  if (!STORE_SUPPORTED) return;
  // The real half, where the durable store can publish a seed on this host: the
  // path it wrote is a real POSIX seed, and this Windows-only carrier refuses it
  // rather than carrying a pointer its own reader could never resolve.
  // The durable store refuses any state root that is not its own canonical
  // path, and a temp directory can be reached through a symlink (`/var` on
  // macOS, and anywhere `TMPDIR` points through one). Canonicalize the fixture
  // parent before creating it, as the routing-store suite does, so this proves
  // the carrier against a real seed without relaxing the store's safety rule.
  const base = await mkdtemp(join(await realpath(os.tmpdir()), "prg-attach-route-carrier-"));
  try {
    const created = await createNativeClaudeAttachSeed(base);
    assert.equal(created.status, "created");
    if (created.status !== "created") throw new Error("unreachable");
    const seedPath = nativeClaudeAttachSeedPath(base, created.seed.launchId);
    assert.ok(seedPath !== undefined, "the store published under its own derived path");
    assert.equal(resolve(seedPath).carrier, "refused", "the Windows carrier does not take a real POSIX seed");
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

nodeTest("a pointer that is not this launch's seed is refused closed", () => {
  // What a pointer could be confused with, and what no pointer can be.
  refused(inStoreDirectory(`${LAUNCH}.json`), "ambiguous-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.txt`), "invalid-locator");
  // A case or length variant of a plausible seed name: the reader would refuse
  // it, but a caller could easily have meant a real seed, so it is ambiguous.
  refused(inStoreDirectory(`${LAUNCH.toUpperCase()}.seed.json`), "ambiguous-locator");
  refused(inStoreDirectory(`${LAUNCH.slice(1)}.seed.json`), "ambiguous-locator");
  refused(inStoreDirectory(`0${LAUNCH.slice(1)}.seed.json.bak`), "invalid-locator");
  refused(`${SYNTHETIC_DRIVE}\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\..\\${LAUNCH}.seed.json`, "ambiguous-locator");
  // A well-named seed outside the store's own directory: a pair copied out of the
  // store, which resolves nothing there.
  refused(`${SYNTHETIC_DRIVE}\\elsewhere\\${LAUNCH}.seed.json`, "ambiguous-locator");
  refused(`${SYNTHETIC_DRIVE}\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\nested\\${LAUNCH}.seed.json`, "ambiguous-locator");
  refused(`${SYNTHETIC_DRIVE}\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\.\\${LAUNCH}.seed.json`, "ambiguous-locator");
  refused(`${SYNTHETIC_DRIVE}\\\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\${LAUNCH}.seed.json`, "ambiguous-locator");
  refused(`\\\\server\\share\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\${LAUNCH}.seed.json`, "ambiguous-locator");
  refused(`\\\\?\\${SYNTHETIC_DRIVE}\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\${LAUNCH}.seed.json`, "ambiguous-locator");
  refused(`${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\${LAUNCH}.seed.json`, "invalid-locator");
  refused("", "invalid-locator");
  refused("   ", "invalid-locator");
  refused(`${inStoreDirectory(`${LAUNCH}.seed.json`)} `, "ambiguous-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.json\u0000`), "invalid-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.json\nC:\\evil`), "invalid-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.json`).padEnd(MAX_NATIVE_CLAUDE_ATTACH_ROUTE_LOCATOR_BYTES + 1, "x"), "invalid-locator");
  refused(42, "invalid-locator");
  refused({}, "invalid-locator");
  refused(null, "invalid-locator");
});

nodeTest("a pointer Win32 cannot name is refused before it becomes a command", () => {
  // None of these could be a seed the store wrote, and every one survives a
  // purely lexical "looks absolute" check. Each is refused because the child
  // would otherwise be handed an argument that cannot open, or one whose real
  // target is a device namespace rather than the seed file.
  refused(inStoreDirectory(`${LAUNCH}.seed<jso>n`), "invalid-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.json:bootstrap`), "invalid-locator");
  refused(inStoreDirectory(`${LAUNCH}.see|d.json`), "invalid-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.js?n`), "invalid-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.js*n`), "invalid-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.js"n`), "invalid-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.json<`), "invalid-locator");
  refused(inStoreDirectory(`${LAUNCH}.seed.json>`), "invalid-locator");
  // A reserved device name resolves to a device, not to the file it spells — in
  // any extension form and any casing.
  for (const device of ["nul", "NUL", "con", "prn", "aux", "com1", "lpt9"]) {
    refused(inStoreDirectory(`${device}.seed.json`), "ambiguous-locator");
  }
  // A component Win32 trims (a trailing dot or space) does not name the file it
  // spells, so the pointer would resolve somewhere else.
  refused(inStoreDirectory(`${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME} \\${LAUNCH}.seed.json`), "ambiguous-locator");
  refused(inStoreDirectory(`${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}.\\${LAUNCH}.seed.json`), "ambiguous-locator");
  // The same device names are refused where the seed's own strict base-name
  // grammar cannot mask them: as a component of the state root, a path that
  // normalizes and re-derives cleanly still names a device, not a directory.
  for (const device of ["COM¹", "COM2", "lpt³.profile", "NUL .profile", "COM1.foo", "aux"]) {
    refused(`${SYNTHETIC_DRIVE}\\${device}\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\${LAUNCH}.seed.json`, "ambiguous-locator");
  }
});

nodeTest("characters a Windows command can carry are not refused here", () => {
  // This carrier proves one thing: the pointer is the store's own file name. A
  // character that the `statusLine` renderer cannot quote is a reason THAT
  // renderer declines (proven in the hook launch-prep suite), never a reason to
  // reject a pointer the store really wrote — the argv lanes carry it unchanged.
  assert.equal(readySeedPath(inStoreDirectory(`${LAUNCH}.seed.json`)), inStoreDirectory(`${LAUNCH}.seed.json`));
  // A state root a real user could have: spaces, an ampersand, and a `(`. Only
  // the store's own final directory and seed base name are fixed literals.
  const withSpaces = `${SYNTHETIC_DRIVE}\\Program Files (x86)\\pi review-gate.state\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\${LAUNCH}.seed.json`;
  assert.equal(readySeedPath(withSpaces), withSpaces);
});

nodeTest("the carrier is Windows-only, and a refusal is final", () => {
  const seedPath = windowsSeedPath();
  for (const platform of ["linux", "darwin", "freebsd", "sunos"] as const) {
    assert.deepEqual(resolve(seedPath, platform), { carrier: "refused", reason: "unsupported-platform" }, platform);
  }
  // A POSIX pointer is never carried and never silently dropped either: the
  // caller is told, so it declines the lane instead of emitting an unmarked
  // command whose only credential would be a dead generation's.
  assert.deepEqual(resolve("/home/u/state/native-claude-attach-route/x.seed.json", "linux"),
    { carrier: "refused", reason: "unsupported-platform" });
});

nodeTest("the carrier validates the pointer and touches nothing", () => {
  // Every function a filesystem read could go through is counted. A carrier that
  // proved existence, resolved a link, or opened the seed would fail this — and
  // would duplicate the ownership, permission, and content proofs that belong to
  // the store's seed-bound reader.
  const watched = ["existsSync", "statSync", "lstatSync", "openSync", "readFileSync", "realpathSync", "opendirSync", "accessSync"] as const;
  const original: Record<string, unknown> = {};
  let calls = 0;
  // The real module object, not the getter-only namespace an `import * as` binding
  // produces: this must wrap what every module in the process actually calls. The
  // carrier reaches neither, and the finally block restores every entry.
  const mutableFs = require("node:fs") as unknown as Record<string, unknown>;
  for (const key of watched) {
    const fn = mutableFs[key];
    original[key] = fn;
    mutableFs[key] = (...args: unknown[]): unknown => {
      calls += 1;
      return (fn as (...inner: unknown[]) => unknown)(...args);
    };
  }
  try {
    assert.equal(readySeedPath(windowsSeedPath()), windowsSeedPath());
    assert.equal(resolve(windowsSeedPath(LAUNCH, "Q:")).carrier, "ready");
    assert.equal(resolve(inStoreDirectory(`${LAUNCH}.json`)).carrier, "refused");
    assert.equal(resolve(undefined).carrier, "absent");
    assert.equal(calls, 0, "the carrier must not touch the filesystem");
  } finally {
    for (const [key, fn] of Object.entries(original)) mutableFs[key] = fn;
  }
});

nodeTest("the host and the three one-shot children spell the locator identically", () => {
  // One closed pointer, four modules that must agree on its spelling. Each child
  // declares its own copy so its dependency closure stays what it was; this is
  // the seam that makes those copies a contract rather than a coincidence.
  assert.equal(nativeHookRelay.CLAUDE_ATTACH_ROUTE_ARG, NATIVE_CLAUDE_ATTACH_ROUTE_ARG);
  assert.equal(nativeReviewHookRelay.CLAUDE_ATTACH_ROUTE_ARG, NATIVE_CLAUDE_ATTACH_ROUTE_ARG);
  assert.equal(nativeMcpRelay.CLAUDE_ATTACH_ROUTE_ARG, NATIVE_CLAUDE_ATTACH_ROUTE_ARG);
});

nodeTest("every child parses the same closed argv shape, and a broken one as marked-but-unusable", () => {
  const seedPath = windowsSeedPath();
  const pair = [NATIVE_CLAUDE_ATTACH_ROUTE_ARG, seedPath] as const;
  // The observer lane: the statusLine flag and the locator pair, either order.
  assert.deepEqual(nativeHookRelay.selectNativeHookRelayInvocation([...pair]),
    { claudeStatusLine: false, route: { kind: "path", path: seedPath } });
  assert.deepEqual(nativeHookRelay.selectNativeHookRelayInvocation(["--claude-status-line", ...pair]),
    { claudeStatusLine: true, route: { kind: "path", path: seedPath } });
  assert.deepEqual(nativeHookRelay.selectNativeHookRelayInvocation([...pair, "--claude-status-line"]),
    { claudeStatusLine: true, route: { kind: "path", path: seedPath } });
  assert.deepEqual(nativeHookRelay.selectNativeHookRelayInvocation(["--claude-status-line"]),
    { claudeStatusLine: true, route: { kind: "absent" } });
  assert.deepEqual(nativeHookRelay.selectNativeHookRelayInvocation([]),
    { claudeStatusLine: false, route: { kind: "absent" } });
  // The review lane takes its provider event name first.
  assert.deepEqual(nativeReviewHookRelay.selectNativeReviewHookRelayArgvRoute(["Stop", ...pair]),
    { kind: "path", path: seedPath });
  assert.deepEqual(nativeReviewHookRelay.selectNativeReviewHookRelayArgvRoute(["Stop"]), { kind: "absent" });
  // A missing, malformed, or duplicated locator is marked-but-unusable in both
  // hook lanes: never absent, because the unmarked lane's only credentials are a
  // previous host generation's.
  for (const broken of [[NATIVE_CLAUDE_ATTACH_ROUTE_ARG], [...pair, ...pair], [pair[0], pair[1], pair[0]]]) {
    assert.deepEqual(nativeHookRelay.selectNativeHookRelayInvocation(broken).route, { kind: "invalid" }, JSON.stringify(broken));
    assert.deepEqual(nativeReviewHookRelay.selectNativeReviewHookRelayArgvRoute(["Stop", ...broken]), { kind: "invalid" }, JSON.stringify(broken));
  }
  // An unrecognised token can never make this a statusLine run.
  assert.equal(nativeHookRelay.selectNativeHookRelayInvocation(["--claude-status-line", "surprise"]).claudeStatusLine, false);
  assert.equal(nativeHookRelay.selectNativeHookRelayInvocation(["--claude-status-line", "--claude-status-line"]).claudeStatusLine, false);
  // The MCP lane takes exactly one closed pair, and its own suite proves the
  // refusals; asserted here so the shared spelling is one contract.
  assert.deepEqual(nativeMcpRelay.selectNativeMcpRelayCredentialArgv([...pair]), { kind: "route", seedPath });
});
