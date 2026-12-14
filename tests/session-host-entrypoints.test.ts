import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import test, { after, type TestContext } from "node:test";
import { NODE_SECURITY_FLOOR_CASES } from "./helpers/node-security-floor";
import { PRESERVE_FIXTURE_FILES, createOwnedFixtureRoot, disposeOwnedFixtures, killProcessAndWait, waitForProcessClose, type OwnedFixtureRoot } from "./helpers/owned-fixture-root";

/**
 * One-command session-host entry points (issue 323): scripts/
 * pi-review-sessions.sh (POSIX) and scripts/pi-review-sessions.cmd (native
 * Windows). They retain a supported PATH Node, or bootstrap only the fixed
 * source-pinned official Node 22.23.5 platform archive after verifying its
 * digest. Tests use synthetic downloader, hasher, and archive-tool fixtures;
 * they never fetch, extract, or execute the real official Node distribution.
 * Windows host-runtime tests are intentionally owned by the parent phase.
 */

const shPath = resolve("scripts/pi-review-sessions.sh");
const cmdPath = resolve("scripts/pi-review-sessions.cmd");
const psPath = resolve("scripts/pi-review-sessions-node.ps1");
const cjsPath = resolve("scripts/pi-review-sessions.cjs");
const isWindows = process.platform === "win32";

// Official nodejs.org/dist/v22.23.5/SHASUMS256.txt digests (issue 489).
const NODE_PIN = "22.23.5";
const POSIX_PINS: Record<string, string> = {
  "darwin-arm64": "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d",
  "darwin-x64": "c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422",
  "linux-arm64": "8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3",
  "linux-x64": "c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1",
};
// The superseded pre-489 linux-x64 pin: a record naming it must never be reused.
const LEGACY_LINUX_X64_PIN = { version: "22.19.0", sha256: "d36e56998220085782c0ca965f9d51b7726335aed2f5fc7321c6c0ad233aa96d" };

interface EntrypointFixture {
  root: string;
  trackChild: OwnedFixtureRoot["trackChild"];
  disposeRoot: (t?: TestContext) => Promise<void>;
  reportUnconfirmedSettlement: (reason: string) => void;
  markAssertionsPassed: () => void;
  home: string;
  bin: string;
  agentDir: string;
  nodeLog: string;
  phaseLog: string;
  commonScript: string;
  curlLog: string;
}

after(async () => { await disposeOwnedFixtures(); });

function makeEntrypointFixture(prefix: string): EntrypointFixture {
  const ownedRoot = createOwnedFixtureRoot("session-host entrypoint fixture", prefix);
  const root = ownedRoot.root;
  const fixture: EntrypointFixture = {
    root,
    trackChild: ownedRoot.trackChild,
    disposeRoot: ownedRoot.dispose,
    reportUnconfirmedSettlement: ownedRoot.reportUnconfirmedSettlement,
    markAssertionsPassed: () => {},
    home: join(root, "home π"),
    bin: join(root, "bin tools"),
    agentDir: join(root, "agent dir π"),
    nodeLog: join(root, "node-invocations.txt"),
    phaseLog: join(root, "bootstrap-phases.tsv"),
    commonScript: join(root, "mock-common.sh"),
    curlLog: join(root, "curl-url.txt"),
  };
  mkdirSync(fixture.home, { recursive: true });
  mkdirSync(fixture.bin, { recursive: true });
  writeFileSync(fixture.commonScript, [
    "record_phase() {",
    "  printf '%s\\t%s\\t%s\\t%s\\n' \"$1\" \"${PI_REVIEW_GATE_SESSION_HOST_BOOTSTRAP:-}\" \"${PI_REVIEW_GATE_SESSION_HOST_NODE_OPTIONS_RESTORE:-}\" \"${NODE_OPTIONS:-}\" >> \"$FAKE_BOOTSTRAP_PHASE_LOG\"",
    "}",
    "",
  ].join("\n"), "utf8");
  return fixture;
}

function cleanupFixture(t: TestContext, fixture: EntrypointFixture): void {
  t.after(() => fixture.disposeRoot(t));
}

test("synthetic fixture cleanup removes its own root by default and honors explicit preserve", async () => {
  const fixture = makeEntrypointFixture(".session-host-fixture-cleanup-");
  assert.ok(existsSync(fixture.root));
  await fixture.disposeRoot();
  if (PRESERVE_FIXTURE_FILES) {
    assert.ok(existsSync(fixture.root), "explicit preserve retains the exact fixture root");
    await fixture.disposeRoot();
    assert.ok(existsSync(fixture.root), "a repeated disposal also leaves preserved evidence intact");
  } else {
    assert.equal(existsSync(fixture.root), false, "the default disposal removes its owned root");
    await fixture.disposeRoot();
    assert.equal(existsSync(fixture.root), false, "disposal is idempotent");
  }
});

test("fixture base validation precedes refusal registration", () => {
  const previous = process.env.PI_TEST_SCRATCH_ROOT;
  const refusalDirectory = join(process.cwd(), ".pi-test-scratch-refusals");
  process.env.PI_TEST_SCRATCH_ROOT = process.cwd();
  try {
    assert.throws(
      () => createOwnedFixtureRoot("checkout-local rejection probe", ".checkout-local-rejection-"),
      /must stay outside the checkout/u,
    );
    assert.equal(existsSync(refusalDirectory), false,
      "a checkout-local base is rejected before any refusal directory is created");
  } finally {
    if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
    else process.env.PI_TEST_SCRATCH_ROOT = previous;
  }
});

/**
 * One exclusively created parent for a displacement probe, allocated through the
 * shared owned-fixture helper so the enclosing invocation sees this sandbox's
 * cleanup refusal at the level it scans. The probe's fixture and its
 * displacement target are always children of it, so a pre-existing sibling can
 * never be renamed onto it. Teardown re-verifies the sandbox through the
 * helper's identity-checked disposal and clears that refusal only once the
 * sandbox was really removed or verifiably preserved; a refused teardown keeps
 * the refusal pending, so the invocation cannot be cleaned up around an
 * occupant that local cleanup refused to touch. The scratch-root override is
 * restored even when setup fails. A refused teardown is reported and then
 * rethrown, so an unexpected refusal fails the probe visibly; call sites
 * register it through an independent `t.after` teardown that runs after the
 * body's finally has restored any patched filesystem methods, which keeps a
 * body failure primary while still surfacing the disposal refusal.
 */
function makeDisplacementSandbox(prefix = ".displacement-probe-"): { root: string; cleanup: () => Promise<void> } {
  const sandbox = createOwnedFixtureRoot(`displacement sandbox ${prefix}`, prefix);
  const root = sandbox.root;
  const previous = process.env.PI_TEST_SCRATCH_ROOT;
  process.env.PI_TEST_SCRATCH_ROOT = root;
  const cleanup = async (): Promise<void> => {
    if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
    else process.env.PI_TEST_SCRATCH_ROOT = previous;
    try {
      await sandbox.dispose();
    } catch (error) {
      // Fail closed: report without masking the probe's diagnostic, then
      // rethrow so an unexpected refusal fails the probe instead of passing
      // silently; the wrapper-visible refusal stays pending either way.
      process.stderr.write(`refusing to remove changed probe sandbox: ${root}: ${error instanceof Error ? error.message : String(error)}\n`);
      throw error;
    }
  };
  return { root, cleanup };
}

test("fixture disposal revalidates identity before every transient removal retry", {
  skip: PRESERVE_FIXTURE_FILES ? "preserve mode intentionally skips removal" : false,
}, async (t) => {
  const fs = require("node:fs") as typeof import("node:fs");
  let attempts = 0;
  const originalRm = fs.rmSync;
  const { cleanup } = makeDisplacementSandbox();
  t.after(cleanup);
  try {
    const owned = createOwnedFixtureRoot("replacement-during-retry probe", ".replacement-retry-");
    const root = owned.root;
    const displaced = `${root}.original`;
    fs.rmSync = ((target: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
      if (target === root && attempts === 0) {
        attempts += 1;
        fs.renameSync(root, displaced);
        fs.mkdirSync(root);
        const failure = new Error("synthetic transient removal failure") as NodeJS.ErrnoException;
        failure.code = "EPERM";
        throw failure;
      }
      return originalRm(target, options);
    }) as typeof fs.rmSync;
    await assert.rejects(owned.dispose(), /changed identity or canonical path/u);
    assert.ok(existsSync(root) && lstatSync(root).isDirectory(), "the replacement directory survives the retry");
    assert.ok(existsSync(displaced), "the displaced original remains independently identifiable");
  } finally {
    fs.rmSync = originalRm;
  }
});

function writeExecutable(file: string, source: string): void {
  writeFileSync(file, source, "utf8");
  chmodSync(file, 0o755);
}

/** A fake PATH Node used only to test the non-bootstrap preference path. */
function writeFakeNode(dir: string, version: string, log: string, options: { exitCode?: number } = {}): string {
  const exitCode = options.exitCode ?? 0;
  if (isWindows) {
    const file = join(dir, "fake-node-preload.cjs");
    writeFileSync(file, [
      `if (process.argv.includes(${JSON.stringify("--version")})) process.exit(0);`,
      `require("node:fs").writeFileSync(process.env.FAKE_NODE_LOG, process.argv.slice(1).join("\\n") + "\\n");`,
      `process.exit(${exitCode});`,
      "",
    ].join("\n"), "utf8");
    return file;
  }
  const file = join(dir, "node");
  writeExecutable(file, [
    "#!/bin/bash",
    "if [[ -n \"${FAKE_BOOTSTRAP_COMMON:-}\" && -f \"${FAKE_BOOTSTRAP_COMMON:-}\" ]]; then . \"$FAKE_BOOTSTRAP_COMMON\"; fi",
    `printf '%s\\t%s\\t%s\\t%s\\n' "\${PATH:-}" "\${PI_REVIEW_GATE_SESSION_HOST_BOOTSTRAP:-}" "\${PI_REVIEW_GATE_SESSION_HOST_NODE_OPTIONS_RESTORE:-}" "\${NODE_OPTIONS:-}" >> "${log}.env"`,
    `if [[ "\${1:-}" == "--version" ]]; then printf '%s\\n' "${version}"; if declare -F record_phase >/dev/null; then record_phase path-node-version; fi; exit 0; fi`,
    `for arg in "$@"; do printf '%s\\n' "$arg" >> "${log}"; done`,
    `if declare -F record_phase >/dev/null; then record_phase path-node-dispatch; fi`,
    `exit ${exitCode}`,
    "",
  ].join("\n").replaceAll("\u0001", "\"${PATH:-}\"").replaceAll("\u0002", "\"${PI_REVIEW_GATE_SESSION_HOST_BOOTSTRAP:-}\"").replaceAll("\u0003", "\"${PI_REVIEW_GATE_SESSION_HOST_NODE_OPTIONS_RESTORE:-}\"").replaceAll("\u0004", "\"${NODE_OPTIONS:-}\""));
  return file;
}

function writeBootstrapNode(fixture: EntrypointFixture, exitCode = 0): string {
  const file = join(fixture.root, "synthetic-node");
  writeExecutable(file, [
    "#!/bin/bash",
    ". \"$FAKE_BOOTSTRAP_COMMON\"",
    "if [[ \"${1:-}\" == \"--version\" ]]; then record_phase fallback-node-version; printf '%s\\n' 'v22.23.5'; exit 0; fi",
    "record_phase dispatch",
    "for arg in \"$@\"; do printf '%s\\n' \"$arg\" >> \"$FAKE_NODE_LOG\"; done",
    "printf '%s\\t%s\\t%s\\t%s\\t%s\\n' \"$PATH\" \"$PWD\" \"${NODE_OPTIONS:-}\" \"${PI_CODING_AGENT_DIR:-}\" \"$(umask)\" >> \"$FAKE_FALLBACK_ENV_LOG\"",
    `if [[ "\${FAKE_BOOTSTRAP_DISPATCH_CJS:-}" == 1 ]]; then exec "${process.execPath}" "$@"; fi`,
    `if [[ "\${FAKE_BOOTSTRAP_HOLD:-}" == 1 ]]; then exec "${process.execPath}" -e 'process.stdout.write("HOLDING\\n"); process.stdin.once("data", () => process.exit(0));'; fi`,
    `if [[ -n "\${FAKE_BOOTSTRAP_SIGNAL_CHILD:-}" ]]; then exec "${process.execPath}" "$FAKE_BOOTSTRAP_SIGNAL_CHILD" "$@"; fi`,
    `exit ${exitCode}`,
    "",
  ].join("\n"));
  return file;
}

function writeBootstrapTools(
  fixture: EntrypointFixture,
  options: { os?: string; arch?: string; digest?: string; httpStatus?: string; curlExit?: number; exitCode?: number; tarListing?: string[] } = {},
): void {
  const os = options.os ?? "Linux";
  const arch = options.arch ?? "x86_64";
  const digest = options.digest ?? POSIX_PINS["linux-x64"];
  const rootName = `node-v${NODE_PIN}-${os === "Darwin" ? `darwin-${arch === "arm64" || arch === "aarch64" ? "arm64" : "x64"}` : `linux-${arch === "arm64" || arch === "aarch64" ? "arm64" : "x64"}`}`;
  const listing = options.tarListing ?? [
    `${rootName}/`,
    `${rootName}/bin/`,
    `${rootName}/bin/node`,
    `${rootName}/bin/npm`,
    `${rootName}/lib/`,
    `${rootName}/lib/node_modules/`,
    `${rootName}/lib/node_modules/npm/`,
    `${rootName}/lib/node_modules/npm/bin/`,
    `${rootName}/lib/node_modules/npm/bin/npm-cli.js`,
  ];
  const commonHeader = ["#!/bin/bash", ". \"$FAKE_BOOTSTRAP_COMMON\""];

  writeExecutable(join(fixture.bin, "uname"), [
    ...commonHeader,
    "record_phase uname",
    "if [[ \"$1\" == \"-s\" ]]; then printf '%s\\n' \"${FAKE_UNAME_S:-Linux}\"; else printf '%s\\n' \"${FAKE_UNAME_M:-x86_64}\"; fi",
    "",
  ].join("\n"));
  writeExecutable(join(fixture.bin, "mount"), '#!/bin/bash\nif [[ -n "${FAKE_MOUNT_TABLE_FILE:-}" ]]; then while IFS= read -r line; do printf "%s\\n" "$line"; done < "$FAKE_MOUNT_TABLE_FILE"; elif [[ "${FAKE_UNAME_S:-Linux}" == Darwin ]]; then printf "%s\\n" "fixture on / (local)"; else printf "%s\\n" "fixture on / type fixture (rw)"; fi\n');
  writeExecutable(join(fixture.bin, "mkdir"), "#!/bin/bash\nexec /bin/mkdir \"$@\"\n");
  writeExecutable(join(fixture.bin, "mktemp"), [
    "#!/bin/bash",
    "[[ \"$1\" == \"-d\" ]] || exit 2",
    "template=\"$2\"",
    "prefix=\"${template%XXXXXXXX}\"",
    "candidate=\"${prefix}$$-$RANDOM\"",
    "/bin/mkdir -m 700 \"$candidate\" 2>/dev/null || exit 1",
    "printf '%s\\n' \"$candidate\"",
    "",
  ].join("\n"));
  // The canonical coordination record is published with an atomic hard link, and
  // its owner identity is one targeted `ps` query for a single pid.
  for (const tool of ["unlink", "rmdir", "mv", "ln", "ps"]) {
    const native = spawnSync("/bin/bash", ["-c", `type -P ${tool}`], { encoding: "utf8" }).stdout.trim();
    writeExecutable(join(fixture.bin, tool), `#!/bin/bash\nexec "${native}" "$@"\n`);
  }
  writeExecutable(join(fixture.bin, "wc"), "#!/bin/bash\nexec /usr/bin/wc \"$@\"\n");
  writeExecutable(join(fixture.bin, "readlink"), "#!/bin/bash\nexec /usr/bin/readlink \"$@\"\n");
  writeExecutable(join(fixture.bin, "stat"), [
    "#!/bin/bash",
    "# Synthetic concurrency: another producer may publish its own live lock while a",
    "# recovering producer is between malformed observation and reclamation.",
    "if [[ -n \"${FAKE_LOCK_PATH:-}\" && \"${2:-}\" == *%d:%i* ]]; then",
    "  last=''",
    "  for arg in \"$@\"; do last=\"$arg\"; done",
    "  if [[ \"$last\" == \"$FAKE_LOCK_PATH\" ]]; then",
    "    count=0",
    "    [[ -f \"${FAKE_LOCK_COUNTER:-}\" ]] && read -r count < \"${FAKE_LOCK_COUNTER:-}\"",
    "    count=$((count + 1))",
    "    printf '%s' \"$count\" > \"${FAKE_LOCK_COUNTER:-}\"",
    "    if (( count == ${FAKE_LOCK_SWAP_AT:-0} )) && [[ \"$FAKE_LOCK_PATH\" == \"${FAKE_COORDINATION_LOCK:-}\" ]]; then",
    "      # Replace the stale coordination record with a complete, valid live one.",
    "      /bin/rm -f \"$FAKE_LOCK_PATH\"",
    "      printf '%s\\n%s\\n' \"${FAKE_LOCK_OWNER:-}\" \"${FAKE_LOCK_IDENTITY:-}\" > \"$FAKE_LOCK_PATH\"",
    "    elif (( count == ${FAKE_LOCK_SWAP_AT:-0} )) && [[ -d \"$FAKE_LOCK_PATH\" && ! -L \"$FAKE_LOCK_PATH\" ]]; then",
    "      rmdir \"$FAKE_LOCK_PATH\"",
    "      printf '%s\\n' \"${FAKE_LOCK_OWNER:-}\" > \"$FAKE_LOCK_PATH\"",
    "    fi",
    "    if [[ -n \"${FAKE_OWNERSHIP_RECORD:-}\" && \"${FAKE_OWNERSHIP_AT:-}\" =~ ^[0-9]+$ ]] && (( count == FAKE_OWNERSHIP_AT )); then",
    "      /bin/mkdir -p \"${FAKE_OWNERSHIP_RECORD%/*}\"",
    "      printf '%s\\n' '{\"version\":1,\"hostId\":\"fixture-owner\"}' > \"$FAKE_OWNERSHIP_RECORD\"",
    "    fi",
    "  fi",
    "fi",
    "# A bounded barrier inside the real destructive pass: the producer holds the",
    "# per-agent coordination entry while a host acquisition is attempted.",
    "if [[ -n \"${FAKE_HOLD_TRIGGER:-}\" && \"${FAKE_HOLD_TRIGGER}\" != \"${FAKE_HOLD_DONE:-}\" && \"${2:-}\" == *%d:%i* ]]; then",
    "  last=''",
    "  for arg in \"$@\"; do last=\"$arg\"; done",
    "  if [[ \"$last\" == \"$FAKE_HOLD_TRIGGER\" ]]; then",
    "    printf '%s\\n' \"$FAKE_HOLD_TRIGGER\" > \"$FAKE_HOLD_DONE\"",
    "    hold_started=$SECONDS",
    "    while (( SECONDS - hold_started < 3 )); do /bin/sleep 0.05; done",
    "    if [[ -n \"${FAKE_OWNERSHIP_RECORD:-}\" && -e \"$FAKE_OWNERSHIP_RECORD\" ]]; then",
    "      printf 'ownership-during-hold:true\\n' >> \"$FAKE_HOLD_LOG\"",
    "    else",
    "      printf 'ownership-during-hold:false\\n' >> \"$FAKE_HOLD_LOG\"",
    "    fi",
    "    hold_deadline=$((SECONDS + 60))",
    "    while [[ ! -e \"${FAKE_HOLD_RELEASE:-/nonexistent}\" ]] && (( SECONDS < hold_deadline )); do /bin/sleep 0.05; done",
    "    printf 'hold-released\\n' >> \"$FAKE_HOLD_LOG\"",
    "  fi",
    "fi",
    "# The same synthetic producer publishes a host ownership record just before a",
    "# chosen generation identity is observed, so a host appears mid-cleanup.",
    "if [[ -n \"${FAKE_OWNERSHIP_TRIGGER:-}\" && -n \"${FAKE_OWNERSHIP_RECORD:-}\" && \"${2:-}\" == *%d:%i* ]]; then",
    "  last=''",
    "  for arg in \"$@\"; do last=\"$arg\"; done",
    "  if [[ \"$last\" == \"$FAKE_OWNERSHIP_TRIGGER\" ]]; then",
    "    /bin/mkdir -p \"${FAKE_OWNERSHIP_RECORD%/*}\"",
    "    printf '%s\\n' '{\"version\":1,\"hostId\":\"fixture-owner\"}' > \"$FAKE_OWNERSHIP_RECORD\"",
    "  fi",
    "fi",
    "if [[ \"$1\" == \"-f\" && \"${FAKE_STAT_NATIVE:-Linux}\" == Linux ]]; then format=\"$2\"; format=\"${format//%Lp/%a}\"; format=\"${format//%p/%f}\"; format=\"${format//%l/%h}\"; format=\"${format//%z/%s}\"; format=\"${format//%m/%Y}\"; format=\"${format//%c/%Z}\"; shift 2; exec /usr/bin/stat -c \"$format\" \"$@\"; fi",
    "if [[ \"$1\" == \"-c\" && \"${FAKE_STAT_NATIVE:-Linux}\" == Darwin ]]; then format=\"$2\"; format=\"${format//%a/%Lp}\"; format=\"${format//%f/%p}\"; format=\"${format//%h/%l}\"; format=\"${format//%s/%z}\"; format=\"${format//%Y/%m}\"; format=\"${format//%Z/%c}\"; shift 2; exec /usr/bin/stat -f \"$format\" \"$@\"; fi",
    "exec /usr/bin/stat \"$@\"",    "",
  ].join("\n"));
  writeExecutable(join(fixture.bin, "curl"), [
    ...commonHeader,
    "record_phase curl",
    "if [[ \"${FAKE_CURL_HOLD:-}\" == 1 ]]; then printf 'DOWNLOAD_READY\\n' >&3; IFS= read -r release || exit 1; fi",
    "archive= url= writeout=",
    "while (($#)); do",
    "  case \"$1\" in",
    "    --output|--write-out) key=\"$1\"; value=\"$2\"; shift 2; if [[ \"$key\" == \"--output\" ]]; then archive=\"$value\"; else writeout=\"$value\"; fi;;",
    "    https://*) url=\"$1\"; shift;;",
    "    *) shift;;",
    "  esac",
    "done",
    "printf '%s\\n' \"$url\" > \"$FAKE_CURL_LOG\"",
    "printf '%s\\n' 'synthetic archive fixture' > \"$archive\"",
    "if [[ \"${FAKE_SWAP_CACHE_PARENT:-}\" == 1 ]]; then gate=\"${archive%/node/*}\"; /bin/mv \"$gate\" \"$gate.displaced\"; /bin/ln -s \"$gate.displaced\" \"$gate\"; fi",
    "printf '%s' \"${FAKE_HTTP_STATUS:-200}\"",
    "exit \"${FAKE_CURL_EXIT:-0}\"",
    "",
  ].join("\n"));
  writeExecutable(join(fixture.bin, "shasum"), [
    ...commonHeader,
    "record_phase shasum",
    "printf '%s  synthetic-archive\\n' \"${FAKE_BOOTSTRAP_DIGEST}\"",
    "",
  ].join("\n"));
  const quotedListing = listing.map((entry) => `printf '%s\\n' '${entry}'`).join("\n");
  writeExecutable(join(fixture.bin, "tar"), [
    ...commonHeader,
    "if [[ \"$1\" == \"-tzf\" ]]; then",
    "  record_phase tar-list",
    quotedListing,
    "  exit 0",
    "fi",
    "record_phase tar-extract",
    "destination= archive=",
    "while (($#)); do",
    "  if [[ \"$1\" == \"-C\" ]]; then destination=\"$2\"; shift 2; else archive=\"$1\"; shift; fi",
    "done",
    `root=\"${rootName}\"`,
    "/bin/mkdir -p -m 700 \"$destination/$root/bin\" \"$destination/$root/lib/node_modules/npm/bin\"",
    "/bin/cp \"$FAKE_BOOTSTRAP_NODE\" \"$destination/$root/bin/node\"",
    "printf '%s\\n' '#!/bin/sh' > \"$destination/$root/lib/node_modules/npm/bin/npm-cli.js\"",
    "/bin/ln -s ../lib/node_modules/npm/bin/npm-cli.js \"$destination/$root/bin/npm\"",
    "# Controlled representative payload: a real extraction produces thousands of",
    "# files and directories inside the generation, so post-extract cleanup acts on",
    "# populated fresh roots rather than empty placeholders.",
    "populate_files=${FAKE_TAR_FILES:-0}",
    "populate_dirs=${FAKE_TAR_DIRS:-0}",
    "if (( populate_dirs > 0 )); then",
    "  for (( i=0; i<populate_dirs; i++ )); do",
    "    /bin/mkdir -p \"$destination/$root/lib/payload/d$((i % 40))/e$i\"",
    "  done",
    "fi",
    "if (( populate_files > 0 )); then",
    "  for (( k=0; k<40; k++ )); do /bin/mkdir -p \"$destination/$root/lib/payload/f$k\"; done",
    "  for (( i=0; i<populate_files; i++ )); do printf 'artifact\\n' > \"$destination/$root/lib/payload/f$((i % 40))/file-$i.txt\"; done",
    "fi",
    "",
  ].join("\n"));

  // The values below are test-process fixture controls, never launcher inputs.
  fixtureSetupEnv.set(fixture.root, {
    FAKE_UNAME_S: os,
    FAKE_UNAME_M: arch,
    FAKE_BOOTSTRAP_DIGEST: digest,
    FAKE_HTTP_STATUS: options.httpStatus ?? "200",
    FAKE_CURL_EXIT: String(options.curlExit ?? 0),
    FAKE_BOOTSTRAP_NODE: writeBootstrapNode(fixture, options.exitCode ?? 0),
  });
}

const fixtureSetupEnv = new Map<string, NodeJS.ProcessEnv>();

function entrypointEnv(fixture: EntrypointFixture, envOverrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const fixtureEnv = fixtureSetupEnv.get(fixture.root) ?? {};
  return {
      PATH: fixture.bin,
      HOME: fixture.home,
      FAKE_NODE_LOG: fixture.nodeLog,
      FAKE_FALLBACK_ENV_LOG: join(fixture.root, "fallback-env.tsv"),
      FAKE_BOOTSTRAP_PHASE_LOG: fixture.phaseLog,
      FAKE_BOOTSTRAP_COMMON: fixture.commonScript,
      FAKE_CURL_LOG: fixture.curlLog,
      FAKE_STAT_NATIVE: process.platform === "darwin" ? "Darwin" : "Linux",
      ...fixtureEnv,
      ...envOverrides,
  };
}

/** A normal nonzero exit can be an expected refusal. A timeout or a signal
 * leaves the state of the launcher's helpers unknown on every platform. */
function spawnFixtureLauncher(
  fixture: Pick<EntrypointFixture, "reportUnconfirmedSettlement"> | undefined,
  command: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
) {
  const result = spawnSync(command, args, options);
  if (result.error || result.signal !== null || result.status === null) {
    const error = result.error ? String(Reflect.get(result.error, "code") ?? result.error.message) : "none";
    fixture?.reportUnconfirmedSettlement(
      `launcher exited abnormally (status=${result.status ?? "none"}, signal=${result.signal ?? "none"}, error=${error})`
      + "; descendant settlement is unconfirmed",
    );
  }
  return result;
}

test("fixture launchers distinguish an expected refusal from unconfirmed helper settlement", () => {
  const faults: string[] = [];
  const owner = { reportUnconfirmedSettlement: (reason: string) => faults.push(reason) };
  const refused = spawnFixtureLauncher(owner, process.execPath, ["-e", "process.exitCode = 1"], { encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.equal(faults.length, 0);
  const timedOut = spawnFixtureLauncher(owner, process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    encoding: "utf8", timeout: 500,
  });
  assert.match(String(timedOut.error), /ETIMEDOUT/);
  assert.equal(faults.length, 1);
  assert.match(faults[0]!, /ETIMEDOUT.*descendant settlement is unconfirmed/);
});

function runSh(
  fixture: EntrypointFixture,
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {},
  options: { reuseCompletedRuntime?: boolean } = {},
): {
  status: number | null;
  signal: NodeJS.Signals | null;
  error: string | undefined;
  stdout: string;
  stderr: string;
} {
  // Nearly every fallback test asserts genuine install/cleanup behavior, so a
  // previously completed runtime marker is cleared unless the test is
  // specifically about reuse (issue 344).
  if (options.reuseCompletedRuntime !== true) {
    rmSync(join(nodeCache(fixture), "current-node.txt"), { force: true });
  }
  const result = spawnFixtureLauncher(fixture, "/bin/bash", [shPath, ...args], {
    cwd: process.cwd(), encoding: "utf8", timeout: 30_000,
    env: entrypointEnv(fixture, envOverrides),
  });
  return {
    status: result.status,
    signal: result.signal ?? null,
    error: result.error instanceof Error ? result.error.message : undefined,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function recordedDispatch(fixture: EntrypointFixture): string[] {
  assert.ok(existsSync(fixture.nodeLog), "the fake node must have been dispatched");
  return readFileSync(fixture.nodeLog, "utf8").trimEnd().split("\n");
}

function recordedPhases(fixture: EntrypointFixture): string[] {
  if (!existsSync(fixture.phaseLog)) return [];
  return readFileSync(fixture.phaseLog, "utf8").trimEnd().split("\n").map((line) => line.split("\t")[0]!);
}

function recordedPhaseEnvs(fixture: EntrypointFixture): Array<{ phase: string; bootstrap: string; restore: string; nodeOptions: string }> {
  if (!existsSync(fixture.phaseLog)) return [];
  return readFileSync(fixture.phaseLog, "utf8").trimEnd().split("\n").map((line) => {
    const [phase, bootstrap, restore, nodeOptions] = line.split("\t");
    return { phase: phase!, bootstrap: bootstrap!, restore: restore!, nodeOptions: nodeOptions! };
  });
}

function expectedArchiveFor(platform: string): string {
  return `https://nodejs.org/dist/v${NODE_PIN}/node-v${NODE_PIN}-${platform}.tar.gz`;
}

// ---------------------------------------------------------------------------
// POSIX entry point (scripts/pi-review-sessions.sh)
// ---------------------------------------------------------------------------

test(".sh rejects executor role contexts before any probe, download, or extractor child", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-role-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture);
  writeFakeNode(fixture.bin, "v24.18.1", fixture.nodeLog);

  for (const roleVar of ["PI_REVIEW_GATE_RUNTIME_ROLE", "PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG"] as const) {
    const result = runSh(fixture, ["--help"], { [roleVar]: "executor" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unsupported role context \(\w+\)/);
  }
  assert.deepEqual(recordedPhases(fixture), []);
  assert.ok(!existsSync(fixture.nodeLog), "no node invocation in a role context");
  assert.ok(!existsSync(fixture.curlLog), "no network request in a role context");
  fixture.markAssertionsPassed();
});

test(".sh retains supported PATH Node, exact argv, trusted NODE_OPTIONS, and CJS exit status", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-dispatch-");
  cleanupFixture(t, fixture);
  writeFakeNode(fixture.bin, "v22.23.5", fixture.nodeLog, { exitCode: 42 });

  const args = ["--state-root", "./state dir π", "--sidebar-key", "f8", "--", "--scheduler", "雪"];
  const result = runSh(fixture, args, {
    PI_REVIEW_GATE_SESSION_HOST_BOOTSTRAP: "bootstrap-secret",
    PI_REVIEW_GATE_SESSION_HOST_NODE_OPTIONS_RESTORE: "restore-secret",
    NODE_OPTIONS: "--no-warnings --require=provider-fixture.cjs",
  });
  assert.equal(result.status, 42, result.stderr);
  assert.deepEqual(recordedDispatch(fixture), [cjsPath, ...args]);
  const envRecords = readFileSync(`${fixture.nodeLog}.env`, "utf8").trimEnd().split("\n").map((line) => line.split("\t"));
  assert.equal(envRecords.length, 2, "one version probe and one dispatch");
  for (const [, bootstrap, restore, nodeOptions] of envRecords) {
    assert.equal(bootstrap, "", "host bootstrap marker is cleared before child processes");
    assert.equal(restore, "", "host restore marker is cleared before child processes");
    assert.equal(nodeOptions, "--no-warnings --require=provider-fixture.cjs", "trusted NODE_OPTIONS pass through unchanged");
  }
  assert.deepEqual(recordedPhases(fixture), ["path-node-version", "path-node-dispatch"]);
  fixture.markAssertionsPassed();
});

test(".sh automatically bootstraps a missing PATH Node from the fixed pinned archive", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-fallback-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture, { exitCode: 37 });

  const args = ["--state-root", "./state dir π", "--sidebar-key", "f8", "--", "--scheduler", "100% exact", 'quoted "value"', "雪"];
  const nodeOptions = '--trace-warnings --require="provider π.cjs"';
  const agentOverride = "~/agent dir π";
  const effectiveAgentDirectory = join(fixture.home, "agent dir π");
  const result = runSh(fixture, args, {
    PI_REVIEW_GATE_SESSION_HOST_BOOTSTRAP: "bootstrap-secret",
    PI_REVIEW_GATE_SESSION_HOST_NODE_OPTIONS_RESTORE: "restore-secret",
    NODE_OPTIONS: nodeOptions,
    PI_CODING_AGENT_DIR: agentOverride,
  });
  assert.equal(result.status, 37, result.stderr);
  assert.deepEqual(recordedDispatch(fixture), [cjsPath, ...args]);
  assert.equal(readFileSync(fixture.curlLog, "utf8").trim(), expectedArchiveFor("linux-x64"));
  assert.deepEqual(recordedPhases(fixture), ["uname", "uname", "curl", "shasum", "tar-list", "tar-extract", "fallback-node-version", "dispatch"]);
  for (const env of recordedPhaseEnvs(fixture)) {
    assert.equal(env.bootstrap, "", `${env.phase} saw no bootstrap marker`);
    assert.equal(env.restore, "", `${env.phase} saw no restore marker`);
    assert.equal(env.nodeOptions, nodeOptions, `${env.phase} inherited trusted NODE_OPTIONS unchanged`);
  }
  const fallbackEnv = readFileSync(join(fixture.root, "fallback-env.tsv"), "utf8").trimEnd().split("\t");
  const nodeCacheRoot = join(effectiveAgentDirectory, ".pi-review-gate", "node");
  const workRoot = readdirSync(nodeCacheRoot).find((entry) => entry.startsWith("bootstrap."));
  assert.ok(workRoot);
  const selectedNodeDirectory = join(nodeCacheRoot, workRoot, "extracted", `node-v${NODE_PIN}-linux-x64`, "bin");
  assert.equal(fallbackEnv[0], `${selectedNodeDirectory}:${fixture.bin}`, "selected distribution bin is prepended and the original PATH retained");
  assert.equal(fallbackEnv[1], process.cwd(), "working directory is preserved");
  assert.equal(fallbackEnv[2], nodeOptions, "NODE_OPTIONS is preserved for actual dispatch");
  assert.equal(fallbackEnv[3], agentOverride, "native agent-directory override is preserved unchanged");
  assert.equal(fallbackEnv[4], process.umask().toString(8).padStart(4, "0"), "the caller's original umask is restored for the CJS");

  const workRoots = readdirSync(nodeCacheRoot).filter((name) => name.startsWith("bootstrap."));
  assert.equal(workRoots.length, 1);
  assert.equal(statSync(join(nodeCacheRoot, workRoots[0]!)).mode & 0o777, 0o700, "fresh POSIX witness is mode 0700");
  assert.ok(lstatSync(join(nodeCacheRoot, workRoots[0]!, "extracted", `node-v${NODE_PIN}-linux-x64`, "bin", "node")).isFile());
  fixture.markAssertionsPassed();
});

test(".sh reuses a completed fallback runtime and performs no download or extraction", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-reuse-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture);
  writeFakeNode(fixture.bin, "v20.0.0", fixture.nodeLog);

  const env = { PI_CODING_AGENT_DIR: fixture.agentDir };
  const first = runSh(fixture, ["--help"], env, { reuseCompletedRuntime: true });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(existsSync(join(nodeCache(fixture), "current-node.txt")), "a completed runtime publishes its marker");
  const extracted = recordedPhases(fixture).filter((phase) => phase === "tar-extract").length;
  assert.equal(extracted, 1);


  const second = runSh(fixture, ["--help"], env, { reuseCompletedRuntime: true });
  assert.equal(second.status, 0, second.stderr);
  const dispatch = recordedDispatch(fixture);
  assert.deepEqual(dispatch.slice(-2), [cjsPath, "--help"],
    "the reused runtime still dispatches the shared CJS with the original arguments");
  assert.equal(dispatch.filter((line) => line === cjsPath).length, 2, "both launches dispatched the CJS exactly once");
  const phases = recordedPhases(fixture);
  assert.equal(phases.filter((phase) => phase === "tar-extract").length, extracted,
    "a current fallback runtime is never re-extracted");
  assert.equal(phases.filter((phase) => phase === "curl").length, 1, "a current fallback runtime is never re-downloaded");
  assert.equal(phases.filter((phase) => phase === "shasum").length, 1);
  assert.equal(nodeRoots(fixture).filter((root) => root.startsWith(join(nodeCache(fixture), "bootstrap."))).length, 1,
    "reuse creates no extra generation");
  fixture.markAssertionsPassed();
});

test(".sh treats a prerelease at the exact minimum as unsupported and uses the stable pinned fallback", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-prerelease-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture);
  writeFakeNode(fixture.bin, "v22.23.5-rc.1", fixture.nodeLog);

  const result = runSh(fixture, ["--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(recordedDispatch(fixture), [cjsPath, "--help"]);
  assert.deepEqual(recordedPhases(fixture), ["path-node-version", "uname", "uname", "curl", "shasum", "tar-list", "tar-extract", "fallback-node-version", "dispatch"]);
  fixture.markAssertionsPassed();
});

test(".sh falls back from an old PATH Node without executing or modifying an unknown cached runtime", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-old-cache-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture);
  writeFakeNode(fixture.bin, "v22.23.3", fixture.nodeLog);

  const nodeCacheDir = join(fixture.agentDir, ".pi-review-gate", "node", "v22.23.5");
  const cachedNodeDir = join(nodeCacheDir, "bin");
  mkdirSync(cachedNodeDir, { recursive: true });
  const cacheLog = join(fixture.root, "cached-node-invocations.txt");
  writeFakeNode(cachedNodeDir, "v22.23.5", cacheLog);
  writeFileSync(join(nodeCacheDir, ".provenance"), "self-asserted, untrusted cache metadata\n", "utf8");
  const sentinel = join(nodeCacheDir, "sentinel.txt");
  writeFileSync(sentinel, "preserve me\n", "utf8");

  const result = runSh(fixture, ["--help"], { PI_CODING_AGENT_DIR: fixture.agentDir });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(recordedDispatch(fixture), [cjsPath, "--help"]);
  assert.ok(!existsSync(cacheLog), "the self-asserted cached node is never executed");
  assert.ok(!existsSync(`${cacheLog}.env`), "no cached-node probe or env record");
  assert.equal(readFileSync(sentinel, "utf8"), "preserve me\n", "unknown existing cache files stay unchanged");
  assert.equal(readFileSync(join(nodeCacheDir, ".provenance"), "utf8"), "self-asserted, untrusted cache metadata\n");
  assert.deepEqual(recordedPhases(fixture), ["path-node-version", "uname", "uname", "curl", "shasum", "tar-list", "tar-extract", "fallback-node-version", "dispatch"]);
  fixture.markAssertionsPassed();
});

test(".sh retains a PATH Node only at or above its line's security minimum (issue 489)", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  for (const entry of NODE_SECURITY_FLOOR_CASES) {
    const fixture = makeEntrypointFixture(`.session-host-entry-sh-floor-${entry.version.replace(/[^0-9A-Za-z]/g, "-")}-`);
    cleanupFixture(t, fixture);
    writeBootstrapTools(fixture);
    writeFakeNode(fixture.bin, `v${entry.version}`, fixture.nodeLog);
    const result = runSh(fixture, ["--help"]);
    assert.equal(result.status, 0, `${entry.version}: ${result.stderr}`);
    assert.deepEqual(recordedDispatch(fixture), [cjsPath, "--help"], `${entry.version} dispatches the shared CJS exactly once`);
    if (entry.launcher) {
      assert.deepEqual(recordedPhases(fixture), ["path-node-version", "path-node-dispatch"],
        `${entry.version} (${entry.why}) keeps the PATH runtime with no download`);
      assert.ok(!existsSync(fixture.curlLog), `${entry.version} makes no network request`);
    } else {
      assert.deepEqual(recordedPhases(fixture), ["path-node-version", "uname", "uname", "curl", "shasum", "tar-list", "tar-extract", "fallback-node-version", "dispatch"],
        `${entry.version} (${entry.why}) is never executed and the patched fallback is provisioned`);
      assert.equal(readFileSync(fixture.curlLog, "utf8").trim(), expectedArchiveFor("linux-x64"));
    }
    fixture.markAssertionsPassed();
  }
});

test(".sh selects each supported POSIX official artifact and its source-pinned digest", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const platforms = [
    { os: "Darwin", arch: "arm64", name: "darwin-arm64" },
    { os: "Darwin", arch: "x86_64", name: "darwin-x64" },
    { os: "Linux", arch: "aarch64", name: "linux-arm64" },
    { os: "Linux", arch: "x86_64", name: "linux-x64" },
  ];
  for (const platform of platforms) {
    const fixture = makeEntrypointFixture(`.session-host-entry-sh-pin-${platform.name}-`);
    cleanupFixture(t, fixture);
    writeBootstrapTools(fixture, { os: platform.os, arch: platform.arch, digest: POSIX_PINS[platform.name] });
    const result = runSh(fixture, ["--help"]);
    assert.equal(result.status, 0, `${platform.name}: ${result.stderr}`);
    assert.equal(readFileSync(fixture.curlLog, "utf8").trim(), expectedArchiveFor(platform.name));
    assert.deepEqual(recordedPhases(fixture), ["uname", "uname", "curl", "shasum", "tar-list", "tar-extract", "fallback-node-version", "dispatch"]);
    fixture.markAssertionsPassed();
  }
});

test(".sh rejects a checksum mismatch before tar listing, extraction, or runtime execution and retains a 0700 witness", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-checksum-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture, { digest: "0".repeat(64) });

  const result = runSh(fixture, ["--help"], { PI_CODING_AGENT_DIR: fixture.agentDir });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /checksum did not match its source-pinned digest/);
  assert.deepEqual(recordedPhases(fixture), ["uname", "uname", "curl", "shasum"], "archive tools and node never run after a hash mismatch");
  const nodeCacheRoot = join(fixture.agentDir, ".pi-review-gate", "node");
  const workRoot = readdirSync(nodeCacheRoot).find((name) => name.startsWith("bootstrap."));
  assert.ok(workRoot);
  assert.equal(statSync(join(nodeCacheRoot, workRoot)).mode & 0o777, 0o700);
  assert.ok(existsSync(join(nodeCacheRoot, workRoot, `node-v${NODE_PIN}-linux-x64.tar.gz`)), "failed archive remains as evidence");
  fixture.markAssertionsPassed();
});

test(".sh rejects traversal names from a checksum-pinned archive before extraction", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-traversal-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture, { tarListing: [`node-v${NODE_PIN}-linux-x64/`, `node-v${NODE_PIN}-linux-x64/../../escaped`] });

  const result = runSh(fixture, ["--help"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /archive contains an unsafe path/);
  assert.deepEqual(recordedPhases(fixture), ["uname", "uname", "curl", "shasum", "tar-list"]);
  assert.ok(!existsSync(join(fixture.root, "escaped")), "traversal does not create anything outside the extraction root");
  fixture.markAssertionsPassed();
});

test(".sh rejects a symlinked cache parent without following it or starting a download", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-symlink-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture);
  const outsideCache = join(fixture.root, "symlink-target");
  mkdirSync(outsideCache, { recursive: true });
  const agentDotPi = join(fixture.agentDir, ".pi-review-gate");
  mkdirSync(fixture.agentDir, { recursive: true });
  symlinkSync(outsideCache, agentDotPi, "dir");
  writeFileSync(join(outsideCache, "sentinel.txt"), "untouched\n", "utf8");

  const result = runSh(fixture, ["--help"], { PI_CODING_AGENT_DIR: fixture.agentDir });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot safely prepare the isolated Node cache directory/);
  assert.deepEqual(recordedPhases(fixture), ["uname", "uname"]);
  assert.equal(readFileSync(join(outsideCache, "sentinel.txt"), "utf8"), "untouched\n");
  fixture.markAssertionsPassed();
});

test(".sh reports unsupported fallback architectures without a network request", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-unsupported-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture, { os: "FreeBSD", arch: "riscv64" });

  const result = runSh(fixture, ["--help"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no pinned Node\.js 22\.23\.5 archive is available for this platform/);
  assert.deepEqual(recordedPhases(fixture), ["uname", "uname"]);
  fixture.markAssertionsPassed();
});

test(".sh requires HTTP 200 and retains a failed-download witness without archive probing", { skip: isWindows ? "POSIX entry point" : false }, async (t) => {
  const fixture = makeEntrypointFixture(".session-host-entry-sh-http-");
  cleanupFixture(t, fixture);
  writeBootstrapTools(fixture, { httpStatus: "302" });

  const result = runSh(fixture, ["--help"], { PI_CODING_AGENT_DIR: fixture.agentDir });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /download returned an invalid response/);
  assert.deepEqual(recordedPhases(fixture), ["uname", "uname", "curl"]);
  const nodeCacheRoot = join(fixture.agentDir, ".pi-review-gate", "node");
  const workRoot = readdirSync(nodeCacheRoot).find((name) => name.startsWith("bootstrap."));
  assert.ok(workRoot);
  assert.equal(statSync(join(nodeCacheRoot, workRoot)).mode & 0o777, 0o700);
  fixture.markAssertionsPassed();
});

// ---------------------------------------------------------------------------
// Node cache cleanup: actual POSIX producer fixtures, native Windows checks
// (Windows-only), then cross-platform source contracts. No native cleanup claim.
// #385 startup-first contract: these designated caches are disposable by
// location, so five or more legacy artifacts must never refuse a launch.
// ---------------------------------------------------------------------------

function nodeRoots(fixture: EntrypointFixture): string[] {
  const cache = join(fixture.agentDir, ".pi-review-gate", "node");
  // Completed-runtime markers are control files, not generations.
  return readdirSync(cache, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => join(cache, entry.name));
}
function nodeCache(fixture: EntrypointFixture): string {
  return join(fixture.agentDir, ".pi-review-gate", "node");
}

/**
 * Five completed fallback-runtime generations built directly in this fixture's
 * own cache, instead of five preparatory wrapper launches. Each generation has
 * the real producer's post-success layout: the inert downloaded archive and
 * verified member listing, the fresh extraction of this fixture's own synthetic
 * Node program, its internal relative npm link, and a nonempty representative
 * payload. The producer writes no lifetime record and removes its producer
 * marker on completion, so nothing here fabricates identity or liveness evidence.
 */
function seedCompletedNodeGenerations(fixture: EntrypointFixture, total = generations_LIMIT()): string[] {
  const syntheticNode = fixtureSetupEnv.get(fixture.root)?.FAKE_BOOTSTRAP_NODE;
  assert.ok(syntheticNode, "the fixture's synthetic Node program exists before seeding generations");
  // writeBootstrapTools defaults the wrapper's fake platform to Linux/x86_64.
  const distribution = `node-v${NODE_PIN}-linux-x64`;
  const listing = [
    `${distribution}/`,
    `${distribution}/bin/`,
    `${distribution}/bin/node`,
    `${distribution}/bin/npm`,
    `${distribution}/lib/`,
    `${distribution}/lib/node_modules/`,
    `${distribution}/lib/node_modules/npm/`,
    `${distribution}/lib/node_modules/npm/bin/`,
    `${distribution}/lib/node_modules/npm/bin/npm-cli.js`,
  ];
  const cache = nodeCache(fixture);
  mkdirSync(cache, { recursive: true });
  const roots: string[] = [];
  for (let index = 0; index < total; index += 1) {
    const root = join(cache, `bootstrap.0-seeded-${index}`);
    const distributionRoot = join(root, "extracted", distribution);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(join(root, `${distribution}.tar.gz`), "synthetic archive fixture\n", "utf8");
    writeFileSync(join(root, "archive-members.txt"), `${listing.join("\n")}\n`, "utf8");
    mkdirSync(join(distributionRoot, "bin"), { recursive: true });
    mkdirSync(join(distributionRoot, "lib", "node_modules", "npm", "bin"), { recursive: true });
    copyFileSync(syntheticNode, join(distributionRoot, "bin", "node"));
    chmodSync(join(distributionRoot, "bin", "node"), 0o755);
    writeFileSync(join(distributionRoot, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "#!/bin/sh\n", "utf8");
    symlinkSync("../lib/node_modules/npm/bin/npm-cli.js", join(distributionRoot, "bin", "npm"));
    mkdirSync(join(distributionRoot, "lib", "payload"), { recursive: true });
    writeFileSync(join(distributionRoot, "lib", "payload", "README.txt"), "representative extracted content\n", "utf8");
    chmodSync(root, 0o700);
    roots.push(root);
  }
  return roots;
}

/** Physical remaining entries (files, dirs, links) inside one disposable tree. */
function countTreeEntries(root: string): number {
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      total += 1;
      if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(join(current, entry.name));
    }
  }
  return total;
}

/**
 * A controlled harness that sources the real POSIX producer functions
 * (`node_capture_fence`, `node_admit`, `node_remove`) with the host's own native
 * `stat`/`unlink`/`rmdir`/`rm`, so a runtime budget can be shortened without any
 * product knob. Nothing is downloaded or extracted here; the wrapper's own
 * end-to-end path is covered by the `.sh` tests.
 */
function runProducerHarness(f: EntrypointFixture, body: string, extraEnv: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  const script = join(f.root, `producer-harness-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`);
  writeFileSync(script, [
    "set -u",
    `HOST_OS="$(uname -s)"`,
    `STAT_BIN="$(command -v stat)"`,
    `NODE_UNLINK_BIN="$(command -v unlink)"`,
    `NODE_RMDIR_BIN="$(command -v rmdir)"`,
    `NODE_PS_BIN="$(command -v ps)"`,
    `NODE_DATE_BIN="$(command -v date)"`,
    `NODE_HARDLINK_BIN="$(command -v ln)"`,
    `NODE_RM_BIN="$(command -v rm)"`,
    `AGENT_DIR=${JSON.stringify(f.agentDir)}`,
    `NODE_CACHE_ROOT="\${AGENT_DIR}/.pi-review-gate/node"`,
    `path_identity() { local output; if [[ "$HOST_OS" == Darwin ]]; then output="$("$STAT_BIN" -f '%d:%i' "$1" 2>/dev/null)" || return 1; else output="$("$STAT_BIN" -c '%d:%i' "$1" 2>/dev/null)" || return 1; fi; printf '%s' "$output"; }`,
    `assert_path_identity() { local current; current="$(path_identity "$1")" || return 1; [[ "$current" == "$2" ]]; }`,
    `source ${JSON.stringify(resolve("scripts/node-generations.sh"))}`,
    "node_capture_fence || { echo 'fence failed' >&2; exit 3; }",
    body,
    "",
  ].join("\n"), "utf8");
  const result = spawnFixtureLauncher(f, "/bin/bash", [script], {
    encoding: "utf8",
    timeout: 180_000,
    env: { HOME: f.home, PATH: process.env.PATH ?? "", ...extraEnv },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Populate one already-created generation with real files and directories. */
function fillNodeGeneration(root: string, files: number, directories: number): void {
  for (let bucket = 0; bucket < 40; bucket += 1) mkdirSync(join(root, `d${bucket}`), { recursive: true });
  for (let index = 0; index < directories; index += 1) mkdirSync(join(root, `d${index % 40}`, `e${index}`), { recursive: true });
  for (let index = 0; index < files; index += 1) {
    writeFileSync(join(root, `d${index % 40}`, `file-${index}.txt`), "representative extracted content");
  }
}

/**
 * A representative populated fallback-Node generation: thousands of real files,
 * a chain deeper than any former recursion quota, ordinary nested content, and
 * an outside hardlink/symlink that must never be followed. The
 * native producers (not a substitute pruner) are what delete it.
 */
function seedPopulatedNodeGeneration(cache: string, name: string, outside: string): { root: string; entries: number } {
  const root = join(cache, name);
  let deepest = root;
  for (let depth = 0; depth < 70; depth += 1) {
    deepest = join(deepest, `d${depth}`);
    mkdirSync(deepest, { recursive: true });
  }
  writeFileSync(join(deepest, "deep.txt"), "deep");
  for (let bucket = 0; bucket < 25; bucket += 1) mkdirSync(join(root, `files-${bucket}`), { recursive: true });
  for (let index = 0; index < 2000; index += 1) {
    writeFileSync(join(root, `files-${index % 25}`, `f-${index}.txt`), "disposable by location");
  }
  mkdirSync(join(root, "nested-cache", "deep"), { recursive: true });
  writeFileSync(join(root, "nested-cache", "deep", "sentinel"), "ordinary nested content");
  linkSync(outside, join(root, "outside-hardlink"));
  symlinkSync(outside, join(root, "outside-symlink"));
  return { root, entries: countTreeEntries(root) };
}

for (const nativeOs of ["Linux", "Darwin"] as const) {
test(`.sh actual ${nativeOs} fallback producer starts past five legacy extractions and deletes path-owned descendants without following outside links`, { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(`.node-cap-roll-${nativeOs}-`);
  cleanupFixture(t, f);
  writeBootstrapTools(f, { os: nativeOs, digest: POSIX_PINS[nativeOs === "Linux" ? "linux-x64" : "darwin-x64"] });
  const env = { PI_CODING_AGENT_DIR: f.agentDir, FAKE_BOOTSTRAP_DISPATCH_CJS: "1" };
  const produced = new Set<string>();
  const sentinel = join(f.root, "outside-sentinel");
  writeFileSync(sentinel, "outside remains");
  for (let i = 0; i < 8; i++) {
    const result = runSh(f, ["--help"], env);
    assert.equal(result.status, 0, result.stderr);
    const roots = nodeRoots(f);
    assert.equal(roots.length, Math.min(i + 1, 5), "the cache stays at its five-generation target");
    for (const root of roots) {
      assert.equal(existsSync(join(root, ".node-lifetime")), false, "no lifetime receipt is written");
      assert.doesNotMatch(result.stderr, /capacity exhausted/);
      if (produced.has(root)) continue;
      produced.add(root);
      mkdirSync(join(root, "arbitrary-existing-failed", "nested"), { recursive: true });
      writeFileSync(join(root, "arbitrary-existing-failed", "nested", "unreceipted.txt"), "disposable by path");
      symlinkSync(sentinel, join(root, "outside-link"));
    }
  }
  assert.equal(produced.size, 8);
  assert.equal([...produced].filter((root) => !existsSync(root)).length, 3, "actual disposable extractions and arbitrary descendants were removed");
  assert.equal(readFileSync(sentinel, "utf8"), "outside remains");
  assert.equal(recordedPhases(f).filter((p) => p === "curl").length, 8, "no mutable Node reuse");
  f.markAssertionsPassed();
});
}

test(".sh deletes a large populated Node generation content-first and converges to five", { skip: isWindows, timeout: 120_000 }, (t) => {
  const f = makeEntrypointFixture(".node-large-generation-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const env = { PI_CODING_AGENT_DIR: f.agentDir, FAKE_BOOTSTRAP_DISPATCH_CJS: "1" };
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const outside = join(f.root, "outside-sentinel");
  writeFileSync(outside, "outside remains");
  const big = seedPopulatedNodeGeneration(cache, "bootstrap.0-large", outside);
  assert.ok(big.entries > 2000, `the fixture is really populated: ${big.entries} entries`);
  // A marker naming a LIVE pid whose OS birth is clearly after the record was
  // written: exactly the pid-reuse residue an older producer can leave behind.
  const reused = join(cache, "bootstrap.1-reused");
  mkdirSync(reused, { recursive: true });
  writeFileSync(join(reused, "content.txt"), "reclaimable");
  const marker = join(reused, ".producer-active");
  writeFileSync(marker, `${process.pid}\n`, { mode: 0o600 });
  const longAgo = new Date(Date.now() - 3_600_000);
  utimesSync(marker, longAgo, longAgo);
  // Names that sort after the seeded excess so removal order stays deterministic
  // next to the random `bootstrap.<hex>` generation names this producer creates.
  for (const name of ["bootstrap.9-small-1", "bootstrap.9-small-2", "bootstrap.9-small-3"]) mkdirSync(join(cache, name));
  const results: string[] = [];
  for (let launch = 0; launch < 4; launch += 1) {
    // Convergence is about genuine installations: remove the completed-runtime
    // marker so this iteration really installs (reuse is covered separately).
    rmSync(join(cache, "current-node.txt"), { force: true });
    const result = runSh(f, ["--help"], env);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /capacity exhausted/);
    results.push(result.stderr);
    if (!existsSync(big.root) && !existsSync(reused)) break;
  }
  assert.equal(existsSync(reused), false, "a reused-pid marker never keeps its generation forever");
  assert.equal(existsSync(big.root), false, "the populated generation was actually deleted, not just counted");
  assert.equal(nodeRoots(f).length, 5, "the cache converges to its five-generation target");
  assert.equal(readFileSync(outside, "utf8"), "outside remains", "outside bytes are never deleted");
  assert.equal(lstatSync(outside).nlink, 1, "only the cache name of the hardlink was removed");
  assert.equal(recordedPhases(f).filter((phase) => phase === "curl").length, results.length,
    "every launch still reached the download: cleanup never refuses a launch");
  f.markAssertionsPassed();
});

/**
 * A representative ~10k-entry generation, driven through the REAL POSIX producer
 * functions with the host's own native tools. A budget that cannot finish the
 * generation must still delete real content (never a zero-progress no-op), repeated
 * short passes must keep advancing, and the default budget must finish it.
 */
test(".sh real producer makes bounded partial progress on a ~10k-entry generation, then finishes it", { skip: isWindows, timeout: 180_000 }, (t) => {
  const f = makeEntrypointFixture(".node-ten-thousand-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const outside = join(f.root, "outside-sentinel");
  writeFileSync(outside, "outside remains");
  const large = join(cache, "bootstrap.0-large");
  mkdirSync(large, { recursive: true });
  fillNodeGeneration(large, 10_000, 400);
  linkSync(outside, join(large, "outside-hardlink"));
  symlinkSync(outside, join(large, "outside-symlink"));
  for (const name of ["bootstrap.8-a", "bootstrap.8-b", "bootstrap.8-c", "bootstrap.8-d"]) mkdirSync(join(cache, name));
  const before = countTreeEntries(large);
  assert.ok(before > 10_000, `the fixture holds a representative volume: ${before} entries`);
  // A one-second budget with one name per native remove call cannot finish this
  // generation; it must still delete real content and keep the root counted.
  const shortPass = (pass: number) => runProducerHarness(f, [
    "export NODE_CLEANUP_BATCH=1",
    "NODE_CLEANUP_BUDGET=1",
    `node_admit || exit 2`,
    "echo admit-ok",
  ].join("\n"), { HARNESS_PASS: String(pass) });
  const first = shortPass(1);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /admit-ok/);
  const afterFirst = existsSync(large) ? countTreeEntries(large) : 0;
  assert.ok(afterFirst < before, `the bounded pass deleted real content: ${before} -> ${afterFirst}`);
  assert.ok(existsSync(large), "a one-second budget stops part-way instead of claiming the generation");
  assert.equal(readFileSync(outside, "utf8"), "outside remains", "outside bytes survive the partial pass");
  const second = shortPass(2);
  assert.equal(second.status, 0, second.stderr);
  const afterSecond = existsSync(large) ? countTreeEntries(large) : 0;
  assert.ok(afterSecond < afterFirst, `the next short pass keeps advancing: ${afterFirst} -> ${afterSecond}`);
  // The normal default budget finishes the same generation.
  const finish = runProducerHarness(f, [
    "node_admit || exit 2",
    "echo admit-ok",
  ].join("\n"));
  assert.equal(finish.status, 0, finish.stderr);
  assert.equal(existsSync(large), false, "the default-budget pass finishes the ~10k generation");
  assert.equal(readFileSync(outside, "utf8"), "outside remains", "the outside sentinel is never followed");
  assert.equal(lstatSync(outside).nlink, 1, "only the cache name of the hardlink was removed");
  assert.ok(nodeRoots(f).length <= 5, `the cache converges: ${nodeRoots(f).length}`);
  f.markAssertionsPassed();
});

/**
 * Every fresh fallback generation is populated with thousands of real entries by
 * the controlled extraction, so the post-extract trim acts on populated roots and
 * convergence cannot come from deleting empty placeholders.
 */
test(".sh converges to five with thousands of extracted entries in every fresh generation", { skip: isWindows, timeout: 180_000 }, (t) => {
  const f = makeEntrypointFixture(".node-fresh-volume-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const env = { PI_CODING_AGENT_DIR: f.agentDir, FAKE_TAR_FILES: "2000", FAKE_TAR_DIRS: "200" };
  const outside = join(f.root, "outside-sentinel");
  writeFileSync(outside, "outside remains");
  const before = join(nodeCache(f), "bootstrap.9-before");
  const roots: string[] = [];
  for (let launch = 0; launch < 8; launch += 1) {
    // Each iteration is a genuine installation (reuse is covered separately).
    rmSync(join(nodeCache(f), "current-node.txt"), { force: true });
    const result = runSh(f, ["--help"], env);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /capacity exhausted|unbound variable/);
    const current = nodeRoots(f);
    for (const root of current) if (!roots.includes(root)) roots.push(root);
    assert.ok(current.length <= 5, `post-fresh generation count stays at the target: ${current.length}`);
    const populated = current.filter((root) => existsSync(join(root, "extracted")) ? readdirSync(join(root, "extracted")).length > 0 : false);
    assert.ok(populated.length > 0, "the fresh generation really contains controlled extraction output");
    for (const root of populated) {
      assert.ok(countTreeEntries(root) > 2_000, `a populated fresh root holds thousands of entries: ${countTreeEntries(root)}`);
    }
  }
  assert.equal(nodeRoots(f).length, 5, "the cache converges to its five-generation target");
  assert.ok(roots.filter((root) => !existsSync(root)).length >= 3,
    "populated fresh generations were actually reclaimed, not just counted");
  assert.equal(readFileSync(outside, "utf8"), "outside remains");
  assert.ok(recordedPhases(f).filter((phase) => phase === "tar-extract").length === 8,
    "each forced installation performed its own fresh extraction");
  void before;
  f.markAssertionsPassed();
});

/**
 * A real identity-query failure must abort the pass truthfully instead of
 * continuing to walk with an empty or short identity list (which previously left
 * unbound array values that crashed the launcher under `set -u`). The producer
 * still creates its generation, and a later healthy pass reclaims the residue.
 */
test(".sh identity-query failure aborts the pass without crashing and stays confined", { skip: isWindows, timeout: 120_000 }, (t) => {
  const f = makeEntrypointFixture(".node-identity-fault-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const outside = join(f.root, "outside-sentinel");
  writeFileSync(outside, "outside remains");
  const faulted = join(cache, "bootstrap.0-faulted");
  mkdirSync(faulted, { recursive: true });
  fillNodeGeneration(faulted, 400, 40);
  // The fault hits the generation root's own first identity batch, which is the
  // exact window where continuing with an empty identity list used to crash.
  mkdirSync(join(faulted, "d0", "fault-inside"), { recursive: true });
  writeFileSync(join(faulted, "d0", "fault-inside", "kept.txt"), "kept");
  linkSync(outside, join(faulted, "outside-hardlink"));
  symlinkSync(outside, join(faulted, "outside-symlink"));
  for (const name of ["bootstrap.8-a", "bootstrap.8-b", "bootstrap.8-c", "bootstrap.8-d"]) mkdirSync(join(cache, name));
  const entriesBefore = countTreeEntries(faulted);
  // A real, targeted native identity-query failure for one subtree: the walker must
  // abort this pass (warn truthfully) instead of continuing with no identities.
  const faultStat = join(f.root, "fault-stat");
  writeFileSync(faultStat, [
    "#!/bin/bash",
    `for arg in \"$@\"; do case \"$arg\" in ${JSON.stringify(join(faulted, "d1"))}*) exit 1;; esac; done`,
    "exec /usr/bin/stat \"$@\"",
    "",
  ].join("\n"), "utf8");
  chmodSync(faultStat, 0o755);
  const faultedRun = runProducerHarness(f, [
    `STAT_BIN=${JSON.stringify(faultStat)}`,
    "node_admit || exit 2",
    "echo admit-ok",
  ].join("\n"));
  assert.equal(faultedRun.status, 0, faultedRun.stderr);
  assert.match(faultedRun.stdout, /admit-ok/, "the producer still settles its own generation");
  assert.match(faultedRun.stderr, /could not reclaim cache generation/,
    `the identity-query failure is reported as a reclamation failure: ${faultedRun.stderr}`);
  assert.doesNotMatch(faultedRun.stderr, /unbound variable|NODE_IDENTITIES|integer expression/u,
    "the abort never falls through with empty identity values");
  assert.equal(readFileSync(outside, "utf8"), "outside remains", "outside bytes are untouched by the failed pass");
  assert.equal(lstatSync(outside).nlink, 1, "the outside hardlink target keeps its only real name");
  const afterFault = existsSync(faulted) ? countTreeEntries(faulted) : 0;
  assert.ok(afterFault <= entriesBefore, "the aborted pass deleted nothing outside the faulted subtree");
  assert.ok(existsSync(join(faulted, "d0", "fault-inside", "kept.txt")),
    "the subtree whose identity query failed is left in place, not half-removed");
  // A healthy pass reclaims the same generation without any leftover crash state.
  let reclaimed = !existsSync(faulted);
  for (let pass = 0; pass < 4 && !reclaimed; pass += 1) {
    const healthy = runProducerHarness(f, ["node_admit || exit 2", "echo admit-ok"].join("\n"));
    assert.equal(healthy.status, 0, healthy.stderr);
    reclaimed = !existsSync(faulted);
  }
  assert.equal(reclaimed, true, "a later healthy pass reclaims the formerly faulted generation");
  assert.equal(readFileSync(outside, "utf8"), "outside remains");
  assert.ok(nodeRoots(f).length <= 5, `the cache converges: ${nodeRoots(f).length}`);
  f.markAssertionsPassed();
});

/**
 * An empty generation deletes nothing inside the walk, so its ROOT removal is the
 * progress boundary. With an already-exhausted deadline, every cleanup-only pass
 * must still remove exactly one excess root (the pass-scope allowance), must never
 * remove the preserved selected root, and must never create a generation.
 */
test(".sh cleanup-only pass removes one empty root per exhausted-budget call", { skip: isWindows, timeout: 120_000 }, (t) => {
  const f = makeEntrypointFixture(".node-empty-roots-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const selected = join(cache, "bootstrap.0-selected");
  mkdirSync(selected, { recursive: true });
  const empties: string[] = [];
  for (let index = 0; index < 8; index += 1) {
    const root = join(cache, `bootstrap.5-empty-${index}`);
    mkdirSync(root, { recursive: true });
    empties.push(root);
  }
  const outside = join(f.root, "outside-sentinel");
  writeFileSync(outside, "outside remains");
  assert.equal(nodeRoots(f).length, 9);
  // Production functions with an already-exhausted deadline and a kept root.
  const cleanupPass = () => runProducerHarness(f, [
    "node_cleanup_running() { return 1; }",
    `NODE_KEEP_ROOT=${JSON.stringify(selected)}`,
    "node_cleanup_only || exit 2",
    "echo cleanup-ok",
  ].join("\n"));
  const removedPerPass: number[] = [];
  for (let pass = 0; pass < 8 && nodeRoots(f).length > 5; pass += 1) {
    const before = nodeRoots(f).length;
    const result = cleanupPass();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /cleanup-ok/);
    const after = nodeRoots(f).length;
    assert.equal(after, before - 1,
      `pass ${pass + 1} removed exactly one empty root under an exhausted budget: ${before} -> ${after}`);
    assert.ok(existsSync(selected), "the preserved selected root is never a removal candidate");
    removedPerPass.push(before - after);
  }
  assert.deepEqual(removedPerPass, [1, 1, 1, 1], "each pass removed one root until five remained");
  assert.equal(nodeRoots(f).length, 5, "the cache reaches the five-generation target");
  assert.ok(existsSync(selected), "the selected root survives convergence");
  assert.equal(empties.filter((root) => existsSync(root)).length, 4, "four excess empty roots remain");
  assert.equal(readFileSync(outside, "utf8"), "outside remains", "outside bytes are untouched");
});

test(".sh high-fanout directory-only generation advances on every short pass", { skip: isWindows, timeout: 180_000 }, (t) => {
  const f = makeEntrypointFixture(".node-wide-fanout-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const wide = join(cache, "bootstrap.0-wide");
  mkdirSync(wide, { recursive: true });
  for (let index = 0; index < 3_000; index += 1) mkdirSync(join(wide, `s-${String(index).padStart(4, "0")}`), { recursive: true });
  for (const name of ["bootstrap.8-a", "bootstrap.8-b", "bootstrap.8-c", "bootstrap.8-d"]) mkdirSync(join(cache, name));
  const before = countTreeEntries(wide);
  assert.ok(before >= 3_000, `the fixture really is high-fanout: ${before}`);
  const pass = () => runProducerHarness(f, [
    "export NODE_CLEANUP_BATCH=50",
    "NODE_CLEANUP_BUDGET=1",
    "node_admit || exit 2",
    "echo admit-ok",
  ].join("\n"));
  let previous = before;
  let advanced = 0;
  for (let attempt = 0; attempt < 2 && existsSync(wide); attempt += 1) {
    const result = pass();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /admit-ok/);
    const remaining = existsSync(wide) ? countTreeEntries(wide) : 0;
    assert.ok(remaining < previous,
      `pass ${attempt + 1} deleted real entries instead of only re-identifying them: ${previous} -> ${remaining}`);
    previous = remaining;
    advanced += 1;
  }
  assert.ok(advanced >= 2, "several bounded short passes ran");
  // The normal default budget finishes the same populated generation.
  const finish = runProducerHarness(f, ["node_admit || exit 2", "echo admit-ok"].join("\n"));
  assert.equal(finish.status, 0, finish.stderr);
  assert.equal(existsSync(wide), false, "the directory-only generation is eventually fully deleted");
  assert.ok(nodeRoots(f).length <= 5, `the cache converges: ${nodeRoots(f).length}`);
  f.markAssertionsPassed();
});

/**
 * Native cleanup deferred by contention must be retried once preparation settles:
 * the producer that ends last runs a joined cleanup-only pass, so the cache
 * converges without another fresh generation being created.
 */
test(".sh settlement retries cleanup deferred by contention without another launch", { skip: isWindows, timeout: 120_000 }, async (t) => {
  const f = makeEntrypointFixture(".node-settlement-retry-");
  writeBootstrapTools(f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const legacy: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    const root = join(cache, `bootstrap.0-legacy-${index}`);
    mkdirSync(join(root, "extracted"), { recursive: true });
    writeFileSync(join(root, "extracted", "artifact.txt"), "disposable");
    legacy.push(root);
  }
  const env = { PI_CODING_AGENT_DIR: f.agentDir, FAKE_BOOTSTRAP_DISPATCH_CJS: "1" };
  // Producer A holds the admission lock for its whole preparation.
  const holder = spawn("/bin/bash", [shPath, "--help"], {
    env: entrypointEnv(f, { ...env, FAKE_CURL_HOLD: "1" }),
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const closed = f.trackChild(holder, () => true);
  t.after(async () => {
    if (!holder.stdin!.writableEnded) holder.stdin!.end("release\n");
    await waitForProcessClose(closed);
  });
  cleanupFixture(t, f);
  await new Promise<void>((accept, reject) => {
    const timer = setTimeout(() => reject(new Error("no download witness")), 15_000);
    holder.stdio[3]!.on("data", (bytes: Buffer) => {
      if (bytes.toString().includes("DOWNLOAD_READY")) { clearTimeout(timer); accept(); }
    });
    holder.once("close", () => { clearTimeout(timer); reject(new Error("holder exited before its download witness")); });
  });
  const rootsWhileHeld = nodeRoots(f).length;
  // Producer B runs entirely inside A's critical section: it skips cleanup, and so
  // does its own settlement retry, because A still holds the admission entry.
  const competing = runSh(f, ["--help"], env);
  assert.equal(competing.status, 0, competing.stderr);
  assert.match(competing.stderr, /cleanup lock was busy|without reclaiming/);
  const afterCompeting = nodeRoots(f).map((root) => root.split("/").pop());
  assert.ok(afterCompeting.length > generations_LIMIT(),
    `contention left the cache over its target: ${afterCompeting.length} (${afterCompeting.join(",")})`);
  const launchesBefore = recordedPhases(f).filter((phase) => phase === "curl").length;
  holder.stdin!.end("release\n");
  await closed;
  assert.equal(holder.exitCode, 0);
  // A's settlement pass is the retry: no third launch happened, yet the cache
  // converges and the seeded generations were actually reclaimed.
  const launchesAfter = recordedPhases(f).filter((phase) => phase === "curl").length;
  assert.equal(launchesAfter, launchesBefore, "no additional fresh launch was needed");
  assert.equal(nodeRoots(f).length, generations_LIMIT(), `settlement retry converged the cache: ${nodeRoots(f).length}`);
  assert.ok(legacy.some((root) => !existsSync(root)), "the seeded generations were actually reclaimed");
  assert.ok(rootsWhileHeld > 0);
  f.markAssertionsPassed();
});

function generations_LIMIT(): number { return 5; }

test(".sh directory-heavy generations make real progress and converge to five", { skip: isWindows, timeout: 180_000 }, (t) => {
  const f = makeEntrypointFixture(".node-dir-heavy-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const env = { PI_CODING_AGENT_DIR: f.agentDir, FAKE_BOOTSTRAP_DISPATCH_CJS: "1" };
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  // A broad directory-only generation: a "collect candidates then delete" walker
  // could spend every pass here and delete nothing.
  const dirsOnly = join(cache, "bootstrap.0-dirs-only");
  for (let a = 0; a < 10; a += 1) {
    for (let b = 0; b < 10; b += 1) {
      for (let c = 0; c < 6; c += 1) mkdirSync(join(dirsOnly, `a${a}`, `b${b}`, `c${c}`), { recursive: true });
    }
  }
  // A directory-heavy generation: one real file in each of many directories.
  const heavy = join(cache, "bootstrap.1-heavy");
  for (let index = 0; index < 400; index += 1) {
    const dir = join(heavy, `d${index % 20}`, `e${index}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "artifact.txt"), "disposable by location");
  }
  for (const name of ["bootstrap.9-small-1", "bootstrap.9-small-2", "bootstrap.9-small-3"]) mkdirSync(join(cache, name));
  // Every fresh generation carries the same representative volume, so
  // convergence cannot come from deleting trivial placeholders.
  const populated: string[] = [];
  for (let launch = 0; launch < 9; launch += 1) {
    const before = new Set(nodeRoots(f));
    const result = runSh(f, ["--help"], env);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /capacity exhausted/);
    for (const root of nodeRoots(f)) {
      if (before.has(root) || populated.includes(root)) continue;
      // Thousands of entries in every fresh generation, so convergence cannot
      // come from deleting empty or trivial placeholders.
      fillNodeGeneration(root, 2_000, 300);
      populated.push(root);
    }
  }
  assert.equal(existsSync(dirsOnly), false, "the directory-only generation is fully deleted, not collected forever");
  assert.equal(existsSync(heavy), false, "the directory-heavy generation is fully deleted");
  assert.equal(nodeRoots(f).length, 5, "the cache converges to its five-generation target");
  assert.ok(populated.some((root) => !existsSync(root)), "a populated fresh generation was actually reclaimed");
  const surviving = nodeRoots(f).filter((root) => existsSync(join(root, "d0")));
  assert.ok(surviving.length >= 2, `fresh generations keep their real content: ${surviving.length}`);
  for (const root of surviving) {
    assert.ok(countTreeEntries(root) > 1_000, `a surviving fresh generation still holds thousands of entries: ${countTreeEntries(root)}`);
  }
  f.markAssertionsPassed();
});

test(".sh settled checksum failures remain bounded and reclaimable before the sixth download", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-cap-failure-");
  cleanupFixture(t, f);
  writeBootstrapTools(f, { digest: "0".repeat(64) });
  const produced = new Set<string>();
  for (let i = 0; i < 7; i++) {
    const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /checksum did not match/);
    const roots = nodeRoots(f);
    assert.equal(roots.length, Math.min(i + 1, 5));
    for (const root of roots) produced.add(root);
  }
  assert.equal(produced.size, 7);
  assert.equal([...produced].filter((root) => !existsSync(root)).length, 2);
  assert.ok(!recordedPhases(f).includes("tar-list"));
  f.markAssertionsPassed();
});

test(".sh five existing artifacts never refuse the next launch and stale locks are reclaimed", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-cap-no-witness-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const env = { PI_CODING_AGENT_DIR: f.agentDir };
  // Five completed generations with the real producer's post-success shape are
  // seeded directly instead of by five preparatory wrapper launches; the two
  // runSh calls below are the real launches this case observes.
  seedCompletedNodeGenerations(f);
  const before = nodeRoots(f);
  assert.equal(before.length, 5);
  // A dead owner's lock, and an empty one, are not permanent stop conditions.
  writeFileSync(join(nodeCache(f), ".admission.lock"), "999999999\n", { mode: 0o600 });
  const next = runSh(f, ["--help"], env);
  assert.equal(next.status, 0, next.stderr);
  assert.doesNotMatch(next.stderr, /capacity exhausted/);
  assert.equal(nodeRoots(f).length, 5);
  assert.ok(before.some((root) => !existsSync(root)), "an existing generation was actually reclaimed");
  writeFileSync(join(nodeCache(f), ".admission.lock"), "", { mode: 0o600 });
  assert.equal(runSh(f, ["--help"], env).status, 0);
  // Only the two real launches download; the five seeded generations never did.
  assert.ok(recordedPhases(f).filter((p) => p === "curl").length >= 2);
  f.markAssertionsPassed();
});

test(".sh reclaims directory, linked (including device and FIFO targets), oversized and unreadable admission locks instead of skipping pruning", { skip: isWindows }, (t) => {
  for (const shape of ["directory", "symlink", "device-symlink", "fifo-symlink", "oversized", "unreadable"] as const) {
    const f = makeEntrypointFixture(`.node-lock-${shape}-`);
    cleanupFixture(t, f);
    writeBootstrapTools(f);
    const env = { PI_CODING_AGENT_DIR: f.agentDir };
    // Five completed generations with the real producer's post-success shape are
    // seeded directly instead of by five preparatory wrapper launches; the single
    // runSh below is the one real action this case observes.
    const seeded = seedCompletedNodeGenerations(f);
    const syntheticNodeBytes = readFileSync(fixtureSetupEnv.get(f.root)!.FAKE_BOOTSTRAP_NODE!);
    const distribution = join("extracted", `node-v${NODE_PIN}-linux-x64`);
    const seededPayloads = new Map<string, Buffer>();
    assert.equal(seeded.length, 5, "five completed generations are seeded");
    for (const root of seeded) {
      const rootStat = lstatSync(root);
      assert.equal(rootStat.isDirectory() && !rootStat.isSymbolicLink(), true, `${root}: a real generation directory`);
      assert.ok(readdirSync(root).length > 0, `${root}: a completed generation is nonempty`);
      const nodeBin = join(root, distribution, "bin", "node");
      const nodeStat = lstatSync(nodeBin);
      assert.equal(nodeStat.isFile() && !nodeStat.isSymbolicLink(), true, `${root}: a regular Node entry`);
      assert.equal(readFileSync(nodeBin).equals(syntheticNodeBytes), true,
        `${root}: the synthetic Node program is the producer's own copy`);
      assert.equal(lstatSync(join(root, distribution, "lib", "node_modules", "npm", "bin", "npm-cli.js")).isFile(), true,
        `${root}: the npm CLI is a regular script`);
      assert.equal(readlinkSync(join(root, distribution, "bin", "npm")), "../lib/node_modules/npm/bin/npm-cli.js",
        `${root}: the internal npm link is relative`);
      assert.deepEqual(
        readdirSync(root).filter((name) => name === ".producer-active" || name === ".node-lifetime" || name.startsWith(".consumer-")),
        [],
        `${root}: no fabricated liveness, lifetime, or consumer record`,
      );
      seededPayloads.set(root, readFileSync(join(root, distribution, "lib", "payload", "README.txt")));
    }
    assert.equal(existsSync(join(nodeCache(f), "current-node.txt")), false,
      "seeded completed generations carry no current-runtime record");
    const before = nodeRoots(f);
    assert.equal(before.length, 5);
    assert.deepEqual([...before].sort(), [...seeded].sort(),
      "the seed roots are exactly the five generations the action starts from");
    const outside = join(f.root, "outside-lock-target");
    writeFileSync(outside, "outside lock target");
    const lock = join(nodeCache(f), ".admission.lock");
    if (shape === "directory") mkdirSync(lock);
    else if (shape === "symlink") symlinkSync(outside, lock);
    // A lock link to a device accepts a write-through and a FIFO target would
    // block an opening producer: both must be unlinked, never opened.
    else if (shape === "device-symlink") symlinkSync("/dev/null", lock);
    else if (shape === "fifo-symlink") {
      const fifo = join(f.root, "outside-fifo");
      const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
      assert.equal(made.status, 0, `mkfifo fixture: ${made.stderr}`);
      symlinkSync(fifo, lock);
    }
    // A parseable pid prefix does not make oversized metadata liveness evidence.
    else if (shape === "oversized") writeFileSync(lock, `999999999\n${"x".repeat(200)}`);
    else { writeFileSync(lock, ""); chmodSync(lock, 0o000); }
    const result = runSh(f, ["--help"], env);
    assert.equal(result.status, 0, `${shape}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /capacity exhausted/);
    assert.doesNotMatch(result.stderr, /cleanup lock was busy|lock artifact could not be removed/,
      `${shape}: removable malformed metadata is not reported as a permanent skip`);
    assert.equal(existsSync(lock), false, `${shape}: the malformed lock artifact itself is gone`);
    assert.equal(nodeRoots(f).length, 5, `${shape}: the cache actually pruned to the target`);
    assert.ok(before.some((root) => !existsSync(root)), `${shape}: an existing generation was actually reclaimed`);
    assert.equal(readFileSync(outside, "utf8"), "outside lock target", `${shape}: nothing outside the lock entry is touched`);
    // The real action created exactly one fresh generation and reclaimed exactly
    // one seeded generation; surviving seeded content is byte-identical.
    const after = nodeRoots(f);
    const fresh = after.filter((root) => !seeded.includes(root));
    assert.equal(fresh.length, 1, `${shape}: the one real launch created exactly one fresh generation`);
    assert.equal(seeded.filter((root) => existsSync(root)).length, 4, `${shape}: exactly one seeded generation was reclaimed`);
    assert.deepEqual(
      readdirSync(fresh[0]!).filter((name) => name === ".producer-active" || name === ".node-lifetime" || name.startsWith(".consumer-")),
      [],
      `${shape}: the fresh generation settled without leftover control records`,
    );
    for (const root of seeded) {
      if (!existsSync(root)) continue;
      assert.equal(readFileSync(join(root, distribution, "lib", "payload", "README.txt")).equals(seededPayloads.get(root)!), true,
        `${shape}: a surviving seeded generation keeps its representative content`);
    }
    f.markAssertionsPassed();
  }
});

test(".sh never deletes another producer's live lock that replaced malformed metadata", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-lock-replaced-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const env = { PI_CODING_AGENT_DIR: f.agentDir };
  // Five completed generations with the real producer's post-success shape are
  // seeded directly instead of by five preparatory wrapper launches; the single
  // runSh below is the one real launch this case observes.
  seedCompletedNodeGenerations(f);
  const before = nodeRoots(f);
  assert.equal(before.length, 5);
  const lock = join(nodeCache(f), ".admission.lock");
  mkdirSync(lock);
  const counter = join(f.root, "lock-identity-observations.txt");
  // The synthetic stat wrapper publishes another producer's valid live lock just
  // before the recovering producer would reclaim the artifact it observed.
  const result = runSh(f, ["--help"], {
    ...env,
    FAKE_LOCK_PATH: lock,
    FAKE_LOCK_COUNTER: counter,
    FAKE_LOCK_SWAP_AT: "4",
    FAKE_LOCK_OWNER: String(process.pid),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Number(readFileSync(counter, "utf8")) >= 4, "the replacement was published before reclamation");
  assert.equal(existsSync(lock), true, "the replacement live producer lock survives");
  assert.equal(readFileSync(lock, "utf8"), `${process.pid}\n`, "the replacement lock is byte-for-byte intact");
  assert.match(result.stderr, /cleanup lock was busy|without reclaiming/);
  assert.ok(before.every((root) => existsSync(root)), "no generation was pruned while a live producer owns the lock");
  assert.equal(nodeRoots(f).length, 6, "startup still creates the fresh generation");
  f.markAssertionsPassed();
});

test(".sh malformed, legacy, hardlinked and populated roots are reclaimed without escaping", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-cap-unsafe-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const cache = nodeCache(f);
  const names = ["bootstrap.malformed", "bootstrap.legacy", "bootstrap.excluded", "bootstrap.hardlink", "bootstrap.plain"];
  for (const name of names) mkdirSync(join(cache, name), { recursive: true });
  writeFileSync(join(cache, names[0]!, ".node-lifetime"), "malformed");
  writeFileSync(join(cache, names[1]!, ".node-lifetime"), "pi-review-gate-node-v1\n0:0\nbootstrap.legacy\ninactive\n");
  const sentinel = join(f.root, "outside");
  writeFileSync(sentinel, "hardlinked outside");
  linkSync(sentinel, join(cache, names[3]!, "hardlink"));
  mkdirSync(join(cache, names[2]!, "nested", "deep"), { recursive: true });
  writeFileSync(join(cache, names[2]!, "nested", "deep", "sentinel"), "disposable cleanup content");
  const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /capacity exhausted/);
  assert.equal(readFileSync(sentinel, "utf8"), "hardlinked outside", "a hardlink only loses its generation-internal name");
  assert.equal(existsSync(join(cache, names[2]!)), false,
    "cleanup traversal removes ordinary nested content inside a disposable generation");
  assert.ok(nodeRoots(f).length <= 5);
  f.markAssertionsPassed();
});

test(".sh reclaims five empty and five hidden-record legacy generations and starts", { skip: isWindows }, (t) => {
  for (const shape of ["empty", "hidden-record"] as const) {
    const f = makeEntrypointFixture(`.node-cap-${shape}-`);
    cleanupFixture(t, f);
    writeBootstrapTools(f);
    const cache = nodeCache(f);
    const roots: string[] = [];
    for (let i = 0; i < 5; i++) {
      const root = join(cache, `bootstrap.${shape}-${i}`);
      mkdirSync(root, { recursive: true });
      if (shape === "hidden-record") {
        writeFileSync(join(root, ".node-lifetime"), "pi-review-gate-node-v1\n0:0\nbootstrap.old\ninactive\n");
        writeFileSync(join(root, ".hidden-legacy"), "hidden legacy content");
      }
      roots.push(root);
    }
    const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /capacity exhausted/);
    assert.equal(nodeRoots(f).length, 5, `${shape}: exactly five generations remain`);
    assert.ok(roots.some((root) => !existsSync(root)), `${shape}: an actual legacy generation was removed`);
    f.markAssertionsPassed();
  }
});

test(".sh reclaims generations with hardlinked descendants and preserves outside bytes", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-hardlink-descendant-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const outside = join(f.root, "outside-hardlink");
  writeFileSync(outside, "hardlinked outside bytes");
  const root = join(cache, "bootstrap.0-hardlink");
  mkdirSync(join(root, "nested"), { recursive: true });
  writeFileSync(join(root, "nested", "ordinary"), "disposable by location");
  linkSync(outside, join(root, "nested", "hardlink"));
  for (let i = 0; i < 5; i++) mkdirSync(join(cache, `bootstrap.1-free-${i}`), { recursive: true });
  const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /capacity exhausted/);
  assert.doesNotMatch(result.stderr, /could not|without reclaiming/,
    "a hardlinked descendant name is not a cleanup exclusion");
  assert.equal(existsSync(root), false, "the generation holding a hardlinked descendant was reclaimed");
  assert.equal(nodeRoots(f).length, 5, "the cache pruned to the target");
  assert.equal(readFileSync(outside, "utf8"), "hardlinked outside bytes", "outside bytes are untouched");
  assert.equal(lstatSync(outside).nlink, 1, "only the cache name was removed");
  f.markAssertionsPassed();
});

test(".sh skips a generation whose producer marker names a live process", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-cap-in-progress-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const cache = nodeCache(f);
  // Deterministic cleanup order: this name sorts before any random bootstrap
  // generation name, so the live-marker skip (not name order) is what protects it.
  const held = join(cache, "bootstrap.0-held");
  mkdirSync(held, { recursive: true });
  writeFileSync(join(held, ".producer-active"), `${process.pid}\n`);
  for (let i = 0; i < 4; i++) mkdirSync(join(cache, `bootstrap.1-free-${i}`), { recursive: true });
  const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(held), "a live producer's generation is preserved");
  assert.ok(nodeRoots(f).length <= 6, "startup proceeds without a capacity refusal");
  // A dead owner's marker is reclaimed normally.
  writeFileSync(join(held, ".producer-active"), "999999999\n");
  const next = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
  assert.equal(next.status, 0, next.stderr);
  assert.equal(existsSync(held), false, "a stale marker no longer pins the generation");
  f.markAssertionsPassed();
});

test(".sh never touches an outside marker behind a direct-child cache link", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-outside-marker-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const cache = nodeCache(f);
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  mkdirSync(cache, { recursive: true });
  const outsideMarker = join(outside, ".producer-active");
  writeFileSync(outsideMarker, "999999999\n", { mode: 0o600 });
  const before = readFileSync(outsideMarker);
  symlinkSync(outside, join(cache, "bootstrap.0-link"));
  for (let i = 0; i < 4; i++) mkdirSync(join(cache, `bootstrap.1-free-${i}`), { recursive: true });
  const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(outsideMarker).equals(before), true,
    "the outside marker is byte-identical after cleanup");
  assert.equal(existsSync(join(cache, "bootstrap.0-link")), false, "the cache link itself is unlinked, never traversed");
});

test(".sh reclaims generations with directory and linked marker shapes", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-malformed-marker-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const cache = nodeCache(f);
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "sentinel"), "outside stays");
  const shapes = ["bootstrap.0-dir-marker", "bootstrap.1-link-marker", "bootstrap.2-oversized", "bootstrap.3", "bootstrap.4", "bootstrap.5"];
  for (const name of shapes) mkdirSync(join(cache, name), { recursive: true });
  mkdirSync(join(cache, shapes[0]!, ".producer-active"));
  symlinkSync(outside, join(cache, shapes[1]!, ".producer-active"));
  writeFileSync(join(cache, shapes[2]!, ".producer-active"), "x".repeat(200));
  const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /capacity exhausted/);
  assert.equal(existsSync(join(cache, shapes[0]!)), false, "a directory-shaped marker does not pin its generation");
  assert.equal(existsSync(join(cache, shapes[1]!)), false, "a linked marker is unlinked with its generation");
  assert.equal(readFileSync(join(outside, "sentinel"), "utf8"), "outside stays");
  assert.ok(nodeRoots(f).length <= 5);
});

test(".sh skips cache cleanup while an existing session host owns the agent directory", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-cap-owned-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const cache = nodeCache(f);
  const roots: string[] = [];
  for (let i = 0; i < 5; i++) {
    const root = join(cache, `bootstrap.owner-${i}`);
    mkdirSync(root, { recursive: true });
    roots.push(root);
  }
  mkdirSync(join(f.agentDir, "session-host"), { recursive: true });
  writeFileSync(join(f.agentDir, "session-host", "host-ownership.json"), JSON.stringify({ version: 1, hostId: "seed" }));
  const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /capacity exhausted/);
  assert.match(result.stderr, /session host currently owns the agent directory/);
  for (const root of roots) assert.ok(existsSync(root), "a live host's generations are left alone");
  f.markAssertionsPassed();
});

// #385 coordination boundary: ownership acquisition and destructive cache
// reclamation take one canonical per-agent entry. These fixtures publish a host
// ownership record at a deterministic point in the real producer path (during a
// stale/malformed lock recovery, or mid-cleanup), never by timer luck.
function seedNodeLegacy(f: EntrypointFixture, prefixName: string, total: number): string[] {
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const roots: string[] = [];
  for (let index = 0; index < total; index += 1) {
    const root = join(cache, `bootstrap.${prefixName}-${index}`);
    mkdirSync(root, { recursive: true });
    roots.push(root);
  }
  return roots;
}

test(".sh publishes no coordination record when the targeted identity query fails", { skip: isWindows || existsSync("/proc/self/stat") }, (t) => {
  // macOS-only: on Linux the identity comes from /proc and does not depend on ps.
  const f = makeEntrypointFixture(".node-identity-unavailable-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  // A `ps` that cannot report anything stands in for a failed targeted query.
  writeExecutable(join(f.bin, "ps"), "#!/bin/bash\nexit 1\n");
  const roots = seedNodeLegacy(f, "legacy", 5);
  const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /host ownership coordination was unavailable/u,
    "a failed identity query is reported honestly instead of publishing a weak record");
  assert.equal(existsSync(join(f.agentDir, "session-host", "host-coordination.lock")), false,
    "no pid-only coordination record is published");
  for (const root of roots) assert.ok(existsSync(root), "no reclamation ran without the mutex");
  assert.equal(nodeRoots(f).length, 6, "startup still created its own generation");
  f.markAssertionsPassed();
});

test(".sh stale recovery never reclaims a live replacement coordination record", { skip: isWindows, timeout: 120_000 }, (t) => {
  const f = makeEntrypointFixture(".node-coordination-replacement-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const roots = seedNodeLegacy(f, "legacy", 7);
  const stateDir = join(f.agentDir, "session-host");
  mkdirSync(stateDir, { recursive: true });
  const coordination = join(stateDir, "host-coordination.lock");
  // A stale record (dead pid) that recovery will judge stale.
  writeFileSync(coordination, "999999999\nlinux:stale-birth:1\n", { mode: 0o600 });
  // A valid live replacement: this process's pid and its real birth identity.
  const liveIdentity = (require(join(process.cwd(), "scripts", "managed-generations.cjs")) as {
    coordinationInternals: { ownerStartIdentity(pid: number): string };
  }).coordinationInternals.ownerStartIdentity(process.pid);
  assert.ok(liveIdentity.length > 0, "the replacement carries a real birth identity");
  const counter = join(f.root, "coordination-identity-observations.txt");
  const result = runSh(f, ["--help"], {
    PI_CODING_AGENT_DIR: f.agentDir,
    FAKE_LOCK_PATH: coordination,
    FAKE_COORDINATION_LOCK: coordination,
    FAKE_LOCK_COUNTER: counter,
    // Replacement at the identity-capture observation distinguishes
    // capture-before-verdict (the fix) from capture-after-verdict (the defect):
    // with the fix the stale identity is already held when the live record appears,
    // so reclamation is skipped; with the old order the recovering producer would
    // capture the replacement's identity and delete it.
    FAKE_LOCK_SWAP_AT: "1",
    FAKE_LOCK_OWNER: String(process.pid),
    FAKE_LOCK_IDENTITY: liveIdentity,
  });
  assert.equal(result.status, 0, result.stderr);
  // Artifact survival is the discriminating assertion: under the old ordering the
  // recovering producer captures the replacement's identity and deletes it.
  assert.equal(existsSync(coordination), true, "the live replacement record was not reclaimed");
  assert.equal(readFileSync(coordination, "utf8"), `${process.pid}\n${liveIdentity}\n`,
    "the live replacement record survives byte-for-byte");
  assert.match(result.stderr, /host ownership coordination was unavailable|currently owns/u,
    `reclamation was skipped for the live replacement: ${result.stderr}`);
  assert.ok(!result.stderr.includes("Node cache still holds"), "no reclamation ran beside the live holder");
  for (const root of roots) assert.ok(existsSync(root), "no generation was pruned beside the live replacement");
  assert.equal(nodeRoots(f).length, 8, "startup still created its own generation");
  f.markAssertionsPassed();
});

test(".sh skips pruning when a session host appears during stale-owner lock recovery", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-ownership-stale-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const roots = seedNodeLegacy(f, "legacy", 5);
  const lock = join(nodeCache(f), ".admission.lock");
  writeFileSync(lock, "999999999\n", { mode: 0o600 });
  const ownership = join(f.agentDir, "session-host", "host-ownership.json");
  const result = runSh(f, ["--help"], {
    PI_CODING_AGENT_DIR: f.agentDir,
    FAKE_LOCK_PATH: lock,
    FAKE_LOCK_COUNTER: join(f.root, "lock-observations.txt"),
    FAKE_OWNERSHIP_RECORD: ownership,
    FAKE_OWNERSHIP_AT: "1",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /a session host currently owns the agent directory/);
  assert.doesNotMatch(result.stderr, /capacity exhausted/);
  for (const root of roots) assert.ok(existsSync(root), "no generation was pruned after the ownership recheck");
  assert.equal(nodeRoots(f).length, 6, "the competing launch still created its own generation");
  assert.equal(existsSync(lock), false, "the stale lock artifact itself was still reclaimed");
  f.markAssertionsPassed();
});

test(".sh skips pruning when a session host appears during malformed-lock recovery", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-ownership-malformed-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const roots = seedNodeLegacy(f, "legacy", 5);
  const lock = join(nodeCache(f), ".admission.lock");
  mkdirSync(lock, { recursive: true });
  const ownership = join(f.agentDir, "session-host", "host-ownership.json");
  const result = runSh(f, ["--help"], {
    PI_CODING_AGENT_DIR: f.agentDir,
    FAKE_LOCK_PATH: lock,
    FAKE_LOCK_COUNTER: join(f.root, "lock-observations.txt"),
    FAKE_OWNERSHIP_RECORD: ownership,
    FAKE_OWNERSHIP_AT: "3",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /a session host currently owns the agent directory/);
  for (const root of roots) assert.ok(existsSync(root), "the recovery window did not cost a host generation");
  assert.equal(existsSync(lock), false, "the malformed artifact itself was still reclaimed");
  assert.equal(nodeRoots(f).length, 6, "the competing launch still created its own generation");
  f.markAssertionsPassed();
});

test(".sh destructive contention with a real host acquisition is serialized past the old bypass", { skip: isWindows, timeout: 120_000 }, async (t) => {
  const f = makeEntrypointFixture(".node-coordination-contention-");
  writeBootstrapTools(f);
  const cache = nodeCache(f);
  const roots = seedNodeLegacy(f, "legacy", 7);
  const outside = join(f.root, "outside-sentinel");
  writeFileSync(outside, "outside remains");
  // The host's own prepared artifact lives in a generation the pass keeps; its
  // presence is what this host verifies before claiming ownership.
  const selectedFile = join(roots[6]!, "nested", "legacy-output.txt");
  mkdirSync(join(roots[6]!, "nested"), { recursive: true });
  writeFileSync(selectedFile, "selected artifact");
  const holdLog = join(f.root, "hold.log");
  writeFileSync(holdLog, "");
  const holdMarker = join(f.root, "hold.marker");
  const holdRelease = join(f.root, "hold.release");
  const orderLog = join(f.root, "order.log");
  writeFileSync(orderLog, "");
  const rosterStorePath = join(process.cwd(), "dist-test", "src", "session-host", "roster-store.js");
  const hostScript = join(f.root, "host-acquire.cjs");
  writeFileSync(hostScript, [
    `const fs = require("node:fs");`,
    `const { openHostState } = require(${JSON.stringify(rosterStorePath)});`,
    `const append = (line) => fs.appendFileSync(process.argv[3], line + "\\n");`,
    `append("ACQUIRE-START");`,
    `const opened = openHostState({`,
    `  agentDir: process.argv[2],`,
    `  hostId: "wrapper-contention-host",`,
    `  verify: () => fs.existsSync(process.argv[4]),`,
    `});`,
    `append("OWNED:" + opened.status);`,
    `if (opened.status !== "opened") process.exit(2);`,
    `const deadline = Date.now() + 60000;`,
    `while (!fs.existsSync(process.argv[5]) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);`,
    `append("RELEASE:" + opened.state.release());`,
    ``,
  ].join("\n"), "utf8");
  const env = entrypointEnv(f, {
    PI_CODING_AGENT_DIR: f.agentDir,
    FAKE_HOLD_TRIGGER: roots[1]!,
    FAKE_HOLD_DONE: holdMarker,
    FAKE_HOLD_RELEASE: holdRelease,
    FAKE_HOLD_LOG: holdLog,
    FAKE_OWNERSHIP_RECORD: join(f.agentDir, "session-host", "host-ownership.json"),
  });
  // Both barriers are released from a hook registered BEFORE the disposal hook:
  // an early assertion failure or an interrupted setup still unblocks every
  // helper before the finalizer judges settlement, so the test body needs no
  // finally block of its own to avoid orphaning a helper inside the fixture.
  const hostRelease = join(f.root, "host.release");
  let hostStarted = false;
  t.after(() => {
    try {
      writeFileSync(holdRelease, "release");
    } finally {
      if (hostStarted) writeFileSync(hostRelease, "release");
    }
  });
  cleanupFixture(t, f);
  const producer = spawn("/bin/bash", [shPath, "--help"], { cwd: process.cwd(), env, stdio: ["ignore", "ignore", "pipe"] });
  const producerClosed = f.trackChild(producer, () => true);
  let producerStderr = "";
  producer.stderr!.setEncoding("utf8");
  producer.stderr!.on("data", (chunk: string) => { producerStderr += chunk; });
  const waitForFile = async (file: string): Promise<void> => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (existsSync(file)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${file}: ${producerStderr}`);
  };
  const waitForLine = async (file: string, needle: string): Promise<void> => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (existsSync(file) && readFileSync(file, "utf8").includes(needle)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${needle}`);
  };
  await waitForFile(holdMarker);
  const host = spawn(process.execPath, [hostScript, f.agentDir, orderLog, selectedFile, hostRelease], { stdio: ["ignore", "ignore", "inherit"] });
  hostStarted = true;
  f.trackChild(host);
  await waitForLine(orderLog, "ACQUIRE-START");
  // The real .sh producer holds the coordination entry inside its destructive
  // pass, for longer than the previous short acquisition bypass.
  await waitForLine(holdLog, "ownership-during-hold:");
  assert.match(readFileSync(holdLog, "utf8"), /ownership-during-hold:false/,
    "ownership is not claimed while the native wrapper owns the destructive critical section");
  assert.equal(existsSync(join(f.agentDir, "session-host", "host-ownership.json")), false);
  writeFileSync(holdRelease, "release");
  await waitForLine(holdLog, "hold-released");
  await waitForLine(orderLog, "OWNED:opened");
  // The barriers are open, so the launcher is expected to finish its own pass:
  // a close that has to be forced or that arrives signaled is a settlement
  // failure the finalizer reports, never something this test papers over.
  assert.equal(await waitForProcessClose(producerClosed), true, producerStderr);
  assert.equal(producer.exitCode, 0, producerStderr);
  assert.ok(existsSync(selectedFile), "the host's selected artifact survives the contended destructive pass");
  await waitForLine(orderLog, "OWNED:opened");
  const ordered = readFileSync(orderLog, "utf8").trim().split("\n");
  assert.ok(ordered.indexOf("ACQUIRE-START") < ordered.indexOf("OWNED:opened"),
    "the host reached acquisition before ownership was granted");
  assert.equal(existsSync(join(f.agentDir, "session-host", "host-coordination.lock")), false,
    "the wrapper released the coordination entry when its critical section ended");
  // While this host owns the directory, a further producer pass never prunes.
  const before = nodeRoots(f).map((root) => {
    const stats = lstatSync(root);
    return { root, id: `${stats.dev}:${stats.ino}` };
  });
  const second = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /a session host currently owns the agent directory/);
  assert.doesNotMatch(second.stderr, /capacity exhausted/);
  for (const entry of before) {
    const stats = lstatSync(entry.root);
    assert.equal(`${stats.dev}:${stats.ino}`, entry.id,
      `the owned generation ${entry.root} keeps its identity while a host owns the directory`);
  }
  assert.equal(readFileSync(outside, "utf8"), "outside remains", "outside sentinels stay intact");
  writeFileSync(hostRelease, "release");
  await waitForLine(orderLog, "RELEASE:");
  assert.match(readFileSync(orderLog, "utf8"), /RELEASE:true/, "the host releases only its own record");
  f.markAssertionsPassed();
});

test("a signaled launcher refuses cleanup while fixture work is still live", {
  skip: isWindows ? "POSIX launcher probe" : PRESERVE_FIXTURE_FILES ? "preserve mode skips removal" : false,
}, async (t) => {
  // One normally-owned outer sandbox owns this probe: its cleanup refusal is
  // registered before the probe fixture is allocated and stays visible to the
  // enclosing invocation until the sandbox's own identity-checked disposal clears
  // it. The probe's expected refusal stays nested inside that sandbox, so no raw
  // recursive teardown is needed here. Both probe processes are directly owned,
  // so the runner joins their close events itself: nothing is orphaned for PID 1
  // to reap, the sandbox is only disposed once both have settled, and the shared
  // environment is restored even when a join fails.
  const previous = process.env.PI_TEST_SCRATCH_ROOT;
  const probes: { child: ChildProcess; closed: Promise<void> }[] = [];
  const sandbox = createOwnedFixtureRoot("signaled-launcher sandbox", ".signaled-launcher-sandbox-");
  // The nested probe fixture is recorded here the moment it exists so teardown
  // can finalize it before its sandbox even when the body fails partway.
  const nested: OwnedFixtureRoot[] = [];
  let expectedRefusal: string | undefined;
  // Disposal is idempotent, so the body's own refused attempt is all the hook
  // would ever see as "no error". The observer decides on the individual reasons:
  // only the sole expected launcher refusal for the tracked launcher PID is
  // absorbed, and any additional reason — a real identity failure over a replaced
  // nested root — is recorded on the sandbox so its refusal cannot be cleared.
  const onNestedRefusal = (reasons: readonly string[]): void => {
    if (reasons.length !== 1 || reasons[0] !== expectedRefusal) {
      sandbox.reportUnconfirmedSettlement(`unexpected nested launcher fixture refusal: ${reasons.join("; ")}`);
    }
  };
  t.after(async () => {
    try {
      const settled = await Promise.all(probes.map(({ child, closed }) => killProcessAndWait(child, closed)));
      if (!settled.every(Boolean)) {
        // In this state the hook cannot dispose the sandbox itself, so the
        // settlement failure is recorded on the sandbox owner: whichever path
        // performs the disposal — normally the file-level finalizer — then
        // refuses instead of clearing the wrapper-visible refusal while the
        // probe is still live.
        sandbox.reportUnconfirmedSettlement("a signaled launcher probe child did not close; the sandbox is not confirmed settled");
      }
      assert.ok(settled.every(Boolean), "both probe children closed before fixture removal");
      // The nested fixture is finalized before its sandbox, so the file-level
      // finalizer never visits a fixture whose allocation base this hook already
      // removed; that fixture's own refusal is the outcome this probe expects.
      for (const owned of nested) await owned.dispose().catch(() => undefined);
      await sandbox.dispose();
    } finally {
      if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
      else process.env.PI_TEST_SCRATCH_ROOT = previous;
    }
  });
  let owned: OwnedFixtureRoot;
  try {
    process.env.PI_TEST_SCRATCH_ROOT = sandbox.root;
    owned = createOwnedFixtureRoot("signaled-launcher probe", ".signaled-launcher-", onNestedRefusal);
    nested.push(owned);
  } finally {
    if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
    else process.env.PI_TEST_SCRATCH_ROOT = previous;
  }
  const root = owned.root;
  function startProbe() {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { cwd: owned.root, stdio: "ignore" });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    // Both direct children are tracked on the sandbox owner too, so a disposal
    // reaching the sandbox while one of them is still live refuses rather than
    // removing the sandbox and clearing its wrapper-visible refusal.
    sandbox.trackChild(child);
    probes.push({ child, closed });
    return { child, spawned };
  }
  const launcher = startProbe();
  const closed = owned.trackChild(launcher.child, () => true);
  expectedRefusal = `launcher ${launcher.child.pid ?? "unknown"} did not close normally; its descendants are not confirmed settled`;

  const work = startProbe();
  await Promise.all([launcher.spawned, work.spawned]);
  assert.equal(launcher.child.kill("SIGKILL"), true);
  assert.equal(await waitForProcessClose(closed), true);
  assert.equal(work.child.exitCode, null);
  assert.equal(work.child.signalCode, null);
  await assert.rejects(owned.dispose(), /descendants are not confirmed settled/u);
  assert.ok(existsSync(root), "unconfirmed settlement retains the fixture");
  assert.equal(dirname(root), sandbox.root, "the retained probe fixture stays nested inside the outer sandbox");
});

test("an unsettled tracked child keeps an outer sandbox and its refusal intact through file-level teardown", async (t) => {
  // Fault injection for the signaled-launcher probe's failure path: when a probe
  // child misses its close deadline the hook throws before disposing the sandbox,
  // so the file-level finalizer performs that disposal. A tracked child whose
  // close never arrives reproduces exactly that state, and the per-record
  // disposal the finalizer runs must refuse: the sandbox and its wrapper-visible
  // refusal both stay intact.
  const previous = process.env.PI_TEST_SCRATCH_ROOT;
  const outer = createOwnedFixtureRoot("unsettled sandbox outer", ".unsettled-outer-");
  let sandbox: OwnedFixtureRoot | undefined;
  // The sandbox deliberately stays undisposed while its refusal is asserted, so
  // teardown finalizes it before the outer sandbox: the outer sandbox is its
  // allocation base, and removing the base first would make the file-level
  // finalizer report a misleading ownership refusal.
  t.after(async () => {
    try {
      // This disposal is expected to refuse over the injected unsettled child;
      // it still records the attempt and orders it before the outer sandbox.
      if (sandbox !== undefined) await sandbox.dispose().catch(() => undefined);
      await outer.dispose();
    } finally {
      if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
      else process.env.PI_TEST_SCRATCH_ROOT = previous;
    }
  });
  try {
    process.env.PI_TEST_SCRATCH_ROOT = outer.root;
    sandbox = createOwnedFixtureRoot("unsettled sandbox", ".unsettled-sandbox-");
  } finally {
    if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
    else process.env.PI_TEST_SCRATCH_ROOT = previous;
  }
  const owned = sandbox;
  const markerDir = join(outer.root, ".pi-test-scratch-refusals");
  const markers = readdirSync(markerDir);
  assert.equal(markers.length, 1, "the sandbox owns one wrapper-visible refusal before teardown");
  // An injected child that never closes: disposal must not remove the sandbox or
  // clear the refusal while its settlement is unconfirmed.
  const stuck = {
    pid: 0,
    exitCode: null,
    signalCode: null,
    once: () => undefined,
    kill: () => true,
  } as unknown as ChildProcess;
  owned.trackChild(stuck);
  await assert.rejects(owned.dispose(), /did not close within/u);
  assert.ok(existsSync(owned.root), "the sandbox is not removed while a tracked child is unsettled");
  assert.deepEqual(readdirSync(markerDir), markers, "the wrapper-visible refusal stays pending");
});

test("a replaced launcher fixture root keeps the outer sandbox refusal pending", {
  skip: isWindows ? "POSIX launcher probe" : false,
}, async (t) => {
  // Fault injection for the signaled-launcher probe's teardown contract: the
  // nested root is replaced while the expected signal refusal is in flight, so a
  // single disposal attempt reports BOTH the expected launcher refusal and a real
  // identity failure. Only the sole expected reason may be absorbed: the combined
  // outcome must be recorded on the sandbox, keep the refusal the wrapper scans
  // pending, and leave the replacement occupant untouched.
  const fs = require("node:fs") as typeof import("node:fs");
  const previous = process.env.PI_TEST_SCRATCH_ROOT;
  // A stand-in invocation root, so the refusal level this probe asserts is the one
  // the wrapper inspects, and the probe can reclaim its own scratch tree at the end.
  const standin = createOwnedFixtureRoot("launcher replacement standin", ".launcher-replacement-standin-");
  let sandbox: OwnedFixtureRoot | undefined;
  let nested: OwnedFixtureRoot | undefined;
  let probe: { child: ChildProcess; closed: Promise<void> } | undefined;
  const observed: string[][] = [];
  let expectedRefusal: string | undefined;
  let expectedOwnershipRefusal: string | undefined;
  let expectedSandboxRefusal: string | undefined;
  // At the stand-in boundary only the one refusal this probe deliberately injects
  // is absorbed. Any additional ownership or settlement failure is recorded on the
  // stand-in, so the real wrapper marker stays pending.
  const onSandboxRefusal = (reasons: readonly string[]): void => {
    if (reasons.length !== 1 || reasons[0] !== expectedSandboxRefusal) {
      standin.reportUnconfirmedSettlement(`unexpected launcher replacement sandbox refusal: ${reasons.join("; ")}`);
    }
  };
  const onNestedRefusal = (reasons: readonly string[]): void => {
    observed.push([...reasons]);
    const owner = sandbox;
    if (owner && (reasons.length !== 1 || reasons[0] !== expectedRefusal)) {
      const reason = `unexpected nested launcher fixture refusal: ${reasons.join("; ")}`;
      if (reasons.length === 2 && reasons[0] === expectedRefusal && reasons[1] === expectedOwnershipRefusal) {
        expectedSandboxRefusal = reason;
      }
      owner.reportUnconfirmedSettlement(reason);
    }
  };
  t.after(async () => {
    try {
      // The real child is joined before any parent tree is removed, even when the
      // body failed before its own join: only the innermost fixture tracks it.
      if (probe && !(await killProcessAndWait(probe.child, probe.closed))) {
        const reason = "launcher replacement probe did not close before teardown";
        sandbox?.reportUnconfirmedSettlement(reason);
        standin.reportUnconfirmedSettlement(reason);
      }
      if (nested !== undefined) await nested.dispose().catch(() => undefined);
      if (sandbox !== undefined) await sandbox.dispose().catch(() => undefined);
      await standin.dispose();
    } finally {
      if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
      else process.env.PI_TEST_SCRATCH_ROOT = previous;
    }
  });
  let owned: OwnedFixtureRoot;
  try {
    process.env.PI_TEST_SCRATCH_ROOT = standin.root;
    sandbox = createOwnedFixtureRoot("launcher replacement sandbox", ".launcher-replacement-sandbox-", onSandboxRefusal);
    process.env.PI_TEST_SCRATCH_ROOT = sandbox.root;
    owned = createOwnedFixtureRoot("launcher replacement probe", ".launcher-replacement-", onNestedRefusal);
    nested = owned;
  } finally {
    if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
    else process.env.PI_TEST_SCRATCH_ROOT = previous;
  }
  const owner = sandbox;
  const root = owned.root;
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { cwd: root, stdio: "ignore" });
  const closed = owned.trackChild(child, () => true);
  probe = { child, closed };
  expectedRefusal = `launcher ${child.pid ?? "unknown"} did not close normally; its descendants are not confirmed settled`;
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  // Replace the nested root while the expected signal refusal is in flight, so the
  // one disposal attempt below sees both an unsettled launcher and a foreign tree.
  const displaced = join(standin.root, "launcher-root-displaced");
  fs.renameSync(root, displaced);
  fs.mkdirSync(root);
  expectedOwnershipRefusal = `fixture root changed identity or canonical path; refusing removal: ${root}`;
  fs.writeFileSync(join(root, "foreign.txt"), "foreign");
  assert.equal(child.kill("SIGKILL"), true);
  assert.equal(await waitForProcessClose(closed), true, "the signaled launcher closed");
  await assert.rejects(owned.dispose(), /did not close normally/u);
  assert.equal(observed.length, 1, "one disposal attempt reported the nested outcome");
  assert.equal(observed[0].length, 2, "the expected launcher refusal and a real identity failure are reported together");
  assert.ok(observed[0].includes(expectedRefusal ?? ""), "the expected launcher refusal is one of the reported reasons");
  assert.ok(existsSync(join(root, "foreign.txt")), "the replacement occupant is never removed");
  assert.ok(existsSync(displaced), "the displaced nested tree is left for inspection");
  const wrapperLevel = join(standin.root, ".pi-test-scratch-refusals");
  const outerMarkers = readdirSync(wrapperLevel);
  assert.equal(outerMarkers.length, 1, "the sandbox owns one refusal at the level the wrapper scans");
  await assert.rejects(owner.dispose(), /unexpected nested launcher fixture refusal/u);
  assert.deepEqual(readdirSync(wrapperLevel), outerMarkers, "the wrapper-visible refusal stays pending");
  assert.ok(existsSync(join(root, "foreign.txt")), "the replacement survives the refused sandbox teardown");
  assert.ok(existsSync(displaced), "the displaced nested tree survives the refused sandbox teardown");
  await standin.dispose();
  if (!PRESERVE_FIXTURE_FILES) {
    assert.equal(existsSync(owner.root), false, "the probe reclaims its own stand-in tree once the refusal is proven");
  }
});

test("an early launcher failure before the signal closes the child before cleanup", {
  skip: isWindows ? "POSIX launcher probe" : false,
}, async (t) => {
  // Early-failure half of the replacement probe: the body dies after the launcher is
  // spawned but before it is signaled, so only the innermost fixture tracks the
  // child. Teardown must join that child before removing any parent tree, and then
  // finalize innermost outward: the real wrapper marker is cleared by clean
  // disposal, never by removing a live launcher's home.
  const previous = process.env.PI_TEST_SCRATCH_ROOT;
  const baseRefusals: string[] = [];
  const watch = (reasons: readonly string[]): void => {
    for (const reason of reasons) {
      if (reason.includes("allocation base changed identity or canonical path")) baseRefusals.push(reason);
    }
  };
  const standin = createOwnedFixtureRoot("launcher early standin", ".launcher-early-standin-", watch);
  let sandbox: OwnedFixtureRoot | undefined;
  let nested: OwnedFixtureRoot | undefined;
  let probe: { child: ChildProcess; closed: Promise<void> } | undefined;
  let expectedRefusal: string | undefined;
  let joined = false;
  let nestedExistedAtJoin = false;
  const order: string[] = [];
  const onNestedRefusal = (reasons: readonly string[]): void => {
    const owner = sandbox;
    if (owner && (reasons.length !== 1 || reasons[0] !== expectedRefusal)) {
      owner.reportUnconfirmedSettlement(`unexpected nested launcher fixture refusal: ${reasons.join("; ")}`);
    }
  };
  const onSandboxRefusal = (reasons: readonly string[]): void => {
    standin.reportUnconfirmedSettlement(`unexpected launcher early sandbox refusal: ${reasons.join("; ")}`);
  };
  t.after(async () => {
    try {
      if (probe) {
        joined = await killProcessAndWait(probe.child, probe.closed);
        nestedExistedAtJoin = nested !== undefined && existsSync(nested.root);
        if (!joined) {
          const reason = "launcher early probe did not close before teardown";
          sandbox?.reportUnconfirmedSettlement(reason);
          standin.reportUnconfirmedSettlement(reason);
        }
      }
      if (nested !== undefined) { await nested.dispose().catch(() => undefined); order.push("nested"); }
      if (sandbox !== undefined) { await sandbox.dispose().catch(() => undefined); order.push("sandbox"); }
      await standin.dispose();
      order.push("standin");
    } finally {
      if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
      else process.env.PI_TEST_SCRATCH_ROOT = previous;
    }
  });
  // Registered after the teardown hook, so it runs once teardown has finished.
  t.after(() => {
    assert.equal(joined, true, "the launched child closed before any parent tree was removed");
    assert.equal(nestedExistedAtJoin, true, "the join happened while the innermost fixture still existed");
    assert.deepEqual(order, ["nested", "sandbox", "standin"], "teardown finalized innermost owner outward");
    assert.deepEqual(baseRefusals, [], "teardown never produced a missing-base refusal");
    const markers = existsSync(join(standin.root, ".pi-test-scratch-refusals"))
      ? readdirSync(join(standin.root, ".pi-test-scratch-refusals")) : [];
    assert.deepEqual(markers, [], "teardown left no pending refusal behind");
    if (!PRESERVE_FIXTURE_FILES && sandbox !== undefined) {
      assert.equal(existsSync(sandbox.root), false, "the sandbox was reclaimed once the launcher settled");
      assert.equal(existsSync(standin.root), false, "the stand-in tree was reclaimed");
    }
  });
  let failure: unknown;
  try {
    process.env.PI_TEST_SCRATCH_ROOT = standin.root;
    sandbox = createOwnedFixtureRoot("launcher early sandbox", ".launcher-early-sandbox-", onSandboxRefusal);
    process.env.PI_TEST_SCRATCH_ROOT = sandbox.root;
    nested = createOwnedFixtureRoot("launcher early probe", ".launcher-early-", onNestedRefusal);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { cwd: nested.root, stdio: "ignore" });
    const closed = nested.trackChild(child, () => true);
    probe = { child, closed };
    expectedRefusal = `launcher ${child.pid ?? "unknown"} did not close normally; its descendants are not confirmed settled`;
    throw new Error("injected early launcher failure");
  } catch (error) {
    failure = error;
  } finally {
    if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
    else process.env.PI_TEST_SCRATCH_ROOT = previous;
  }
  assert.match(failure instanceof Error ? failure.message : String(failure), /injected early launcher failure/u,
    "the original setup error is what the test carries, not a teardown artifact");
});

test("fixture disposal stops a removal retry when its owned root disappears", {
  skip: PRESERVE_FIXTURE_FILES ? "preserve mode intentionally skips removal" : false,
}, async (t) => {
  const fs = require("node:fs") as typeof import("node:fs");
  let attempts = 0;
  const originalRm = fs.rmSync;
  const { cleanup } = makeDisplacementSandbox();
  t.after(cleanup);
  try {
    const owned = createOwnedFixtureRoot("vanished-during-retry probe", ".vanished-retry-");
    const root = owned.root;
    const displaced = `${root}.original`;
    fs.rmSync = ((target: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
      if (target === root && ++attempts === 1) {
        assert.equal(options?.force, false, "receipted removal must not ignore a vanished path");
        // The owned tree disappears with no replacement occupying its path.
        fs.renameSync(root, displaced);
        const failure = new Error("synthetic transient removal failure") as NodeJS.ErrnoException;
        failure.code = "EPERM";
        throw failure;
      }
      return originalRm(target, options);
    }) as typeof fs.rmSync;
    await assert.rejects(owned.dispose(), /fixture root is missing without confirmed removal/u);
    assert.equal(readdirSync(join(dirname(root), ".pi-test-scratch-refusals")).length, 1,
      "the displaced fixture keeps its original refusal pending");
    assert.equal(attempts, 1,
      "a vanished owned root stops the retry instead of recursing into whatever appears next");
    assert.ok(existsSync(displaced), "the displaced tree is left untouched for inspection");
  } finally {
    fs.rmSync = originalRm;
  }
});

test("fixture disposal answers one ownership inspection and never touches a later replacement", async (t) => {
  // The gap-then-replacement transition: disposal must not read an absent path
  // and a later foreign occupant as two individually harmless observations. The
  // owned tree is displaced first so a foreign directory genuinely occupies its
  // exact path, and the first lookup is observed as a gap.
  const fs = require("node:fs") as typeof import("node:fs");
  let inspections = 0;
  let removals = 0;
  const originalLstat = fs.lstatSync;
  const originalRm = fs.rmSync;
  // The compiled helpers resolve these as module properties at call time, so a
  // test-local patch is observed by the code under test.
  const patchable = fs as unknown as { lstatSync: typeof fs.lstatSync; rmSync: typeof fs.rmSync };
  const { cleanup } = makeDisplacementSandbox();
  t.after(cleanup);
  try {
    const owned = createOwnedFixtureRoot("absent-then-replacement probe", ".absent-replacement-");
    const root = owned.root;
    const displaced = `${root}.original`;
    fs.renameSync(root, displaced);
    fs.mkdirSync(root);
    writeFileSync(join(root, "foreign.txt"), "foreign content");
    patchable.lstatSync = ((target: Parameters<typeof fs.lstatSync>[0], options?: Parameters<typeof fs.lstatSync>[1]) => {
      if (target === root && inspections === 0) {
        inspections += 1;
        return undefined as unknown as ReturnType<typeof fs.lstatSync>;
      }
      if (target === root) inspections += 1;
      return originalLstat(target, options);
    }) as typeof fs.lstatSync;
    patchable.rmSync = ((target: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
      if (target === root) {
        removals += 1;
        return undefined as unknown as ReturnType<typeof fs.rmSync>;
      }
      return originalRm(target, options);
    }) as typeof fs.rmSync;
    await assert.rejects(owned.dispose(), /fixture root is missing without confirmed removal/u);
    assert.equal(readdirSync(join(dirname(root), ".pi-test-scratch-refusals")).length, 1,
      "the missing pathname does not release the wrapper's cleanup gate");
    assert.equal(inspections, 1, "one ownership inspection decides both existence and identity");
    assert.equal(removals, 0, "an absent owned root never reaches a recursive removal");
    assert.equal(readFileSync(join(root, "foreign.txt"), "utf8"), "foreign content",
      "a replacement that appears in a vanished owned root is never removed or reported");
    assert.ok(existsSync(displaced), "the displaced original remains independently identifiable");
  } finally {
    patchable.lstatSync = originalLstat;
    patchable.rmSync = originalRm;
  }
});

test("a replaced displacement sandbox is never removed and keeps its refusal pending", async (t) => {
  // Fault injection for the displacement probes: when the sandbox itself is
  // replaced by a different directory, identity-checked teardown must refuse,
  // leave the replacement occupant untouched, and keep the wrapper-visible
  // refusal pending so the enclosing invocation cannot be cleaned up around it.
  const fs = require("node:fs") as typeof import("node:fs");
  const previous = process.env.PI_TEST_SCRATCH_ROOT;
  const outer = createOwnedFixtureRoot("replaced sandbox outer", ".replaced-sandbox-outer-");
  let created: { root: string; cleanup: () => Promise<void> } | undefined;
  // Teardown keeps the ordering the file-level finalizer cannot: the sandbox is
  // finalized first, then the outer sandbox that is its allocation base, and
  // only then is the shared environment restored — the sandbox's own teardown
  // restores the scratch root to the outer sandbox, which must not outlive it.
  t.after(async () => {
    try {
      if (created !== undefined) await created.cleanup();
      await outer.dispose();
    } finally {
      if (previous === undefined) delete process.env.PI_TEST_SCRATCH_ROOT;
      else process.env.PI_TEST_SCRATCH_ROOT = previous;
    }
  });
  process.env.PI_TEST_SCRATCH_ROOT = outer.root;
  created = makeDisplacementSandbox(".replaced-sandbox-");
  const markerDir = join(outer.root, ".pi-test-scratch-refusals");
  const markers = readdirSync(markerDir);
  assert.equal(markers.length, 1, "the sandbox owns one wrapper-visible refusal before teardown");
  const displaced = join(outer.root, "sandbox-displaced");
  fs.renameSync(created.root, displaced);
  fs.mkdirSync(created.root);
  fs.writeFileSync(join(created.root, "foreign.txt"), "foreign");
  // The refusal this probe deliberately provokes must be the expected one:
  // disposal rejects with the identity refusal instead of accepting the
  // replacement occupant, and cleanup rethrows it after the stderr report.
  await assert.rejects(
    created.cleanup(),
    /fixture cleanup failed:[\s\S]*fixture root changed identity or canonical path; refusing removal/u,
    "the replaced sandbox disposal refuses with the identity refusal",
  );
  assert.deepEqual(readdirSync(created.root), ["foreign.txt"], "the replacement occupant is never removed");
  assert.ok(existsSync(displaced), "the displaced sandbox is left for inspection");
  assert.deepEqual(readdirSync(markerDir), markers, "the wrapper-visible refusal stays pending");
});

test("fixture allocation and disposal never mark a replaced allocation base", async (t) => {
  // The allocation parent is fenced by device/inode, not by its canonical path.
  // One exclusive outer sandbox, taken through the same validated helper the
  // other displacement probes use: the base is resolved with the checkout
  // exclusion applied, so a checkout-local TMPDIR is rejected before anything is
  // created. Each `base` and its displaced original are always children of that
  // sandbox, so a pre-existing sibling can never be renamed onto, and cleanup
  // only ever removes this one identity-verified sandbox.
  const fs = require("node:fs") as typeof import("node:fs");
  const patchable = fs as unknown as { mkdtempSync: typeof fs.mkdtempSync; lstatSync: typeof fs.lstatSync };
  const originalMkdtemp = fs.mkdtempSync;
  const originalLstat = fs.lstatSync;
  const { root: sandbox, cleanup } = makeDisplacementSandbox(".base-swap-sandbox-");
  t.after(cleanup);
  const refusalDir = ".pi-test-scratch-refusals";
  const markersIn = (directory: string): string[] =>
    existsSync(join(directory, refusalDir)) ? readdirSync(join(directory, refusalDir)) : [];
  const pendingMarker = (directory: string): string => {
    const markers = markersIn(directory);
    assert.equal(markers.length, 1, "exactly the original pre-allocation marker stays pending");
    return readFileSync(join(directory, refusalDir, markers[0]), "utf8");
  };
  try {
    // Phase 1 - allocation: the base is replaced before the child receipt.
    const allocBase = join(sandbox, "alloc-base");
    const allocDisplaced = join(sandbox, "alloc-displaced");
    mkdirSync(allocBase);
    process.env.PI_TEST_SCRATCH_ROOT = allocBase;
    patchable.mkdtempSync = ((parent: Parameters<typeof fs.mkdtempSync>[0], options?: Parameters<typeof fs.mkdtempSync>[1]) => {
      if (typeof parent === "string" && parent.startsWith(`${allocBase}${sep}`)) {
        // A different real directory occupies the base path before the child
        // receipt is captured, while every canonical path still resolves.
        fs.renameSync(allocBase, allocDisplaced);
        fs.mkdirSync(allocBase);
      }
      return originalMkdtemp(parent, options);
    }) as typeof fs.mkdtempSync;
    assert.throws(
      () => createOwnedFixtureRoot("base-swap allocation probe", ".base-swap-"),
      /fixture allocation base changed identity or canonical path/u,
      "a swapped allocation parent is never adopted as the fixture's home",
    );
    assert.ok(existsSync(allocBase), "the failed allocation removes nothing it does not own");
    // Only the allocated tree was ever written into the replacement: the refusal
    // is reported, never marked again inside a directory this fixture does not
    // own, so the invocation keeps the original pending entry.
    assert.deepEqual(readdirSync(allocBase), readdirSync(allocBase).filter((name) => name.startsWith(".base-swap-")),
      "the replacement base holds only the allocated tree, never a marker directory");
    assert.deepEqual(markersIn(allocBase), [], "no refusal marker is written into the replacement base");
    assert.ok(existsSync(allocDisplaced), "the displaced real base is left untouched");
    assert.match(pendingMarker(allocDisplaced), /base-swap allocation probe fixture cleanup pending/u,
      "the pending entry is the original pre-allocation refusal, unresolved");
    assert.equal(readdirSync(allocDisplaced).filter((name) => name.startsWith(".base-swap-")).length, 0,
      "no fixture root is ever allocated into the real base after it was displaced");
    patchable.mkdtempSync = originalMkdtemp;

    // Phase 2 - disposal: the fixture path is missing from a replaced base. One
    // fixture carries an independent settlement failure, the other is fully
    // settled, and neither may write into the replacement or resolve its marker.
    const dispBase = join(sandbox, "disp-base");
    const dispDisplaced = join(sandbox, "disp-displaced");
    mkdirSync(dispBase);
    process.env.PI_TEST_SCRATCH_ROOT = dispBase;
    const owned = createOwnedFixtureRoot("base-swap disposal probe", ".base-swap-");
    owned.reportUnconfirmedSettlement("injected settlement failure against a replaced allocation base");
    const settled = createOwnedFixtureRoot("base-swap settled disposal probe", ".base-swap-");
    const original = markersIn(dispBase).sort()
      .map((name) => [name, readFileSync(join(dispBase, refusalDir, name), "utf8")]);
    assert.equal(original.length, 2, "each fixture has one pending marker before disposal");
    // The base is replaced while the settled fixture's single lookup is in
    // flight: the lookup itself can only answer `absent`, so disposal must be
    // refused by the base re-check taken after that lookup.
    let swapped = false;
    patchable.lstatSync = ((target: Parameters<typeof fs.lstatSync>[0], options?: Parameters<typeof fs.lstatSync>[1]) => {
      if (target === settled.root && !swapped) {
        swapped = true;
        fs.renameSync(dispBase, dispDisplaced);
        fs.mkdirSync(dispBase);
      }
      return originalLstat(target, options);
    }) as typeof fs.lstatSync;
    await assert.rejects(
      settled.dispose(),
      /fixture allocation base changed identity or canonical path/u,
      "a base replaced during the fixture lookup cannot turn into successful absence",
    );
    assert.equal(swapped, true, "the settled fixture lookup triggered the swap");
    patchable.lstatSync = originalLstat;
    // The other fixture is disposed after the replacement is already in place,
    // so its refusal comes from the base check taken before any lookup.
    await assert.rejects(
      owned.dispose(),
      /injected settlement failure against a replaced allocation base/u,
      "the recorded settlement failure still refuses cleanup",
    );
    assert.deepEqual(readdirSync(dispBase), [], "disposal writes nothing at all into a replacement base");
    assert.deepEqual(markersIn(dispBase), [], "disposal writes no marker into a replacement base");
    assert.deepEqual(
      markersIn(dispDisplaced).sort()
        .map((name) => [name, readFileSync(join(dispDisplaced, refusalDir, name), "utf8")]),
      original,
      "both original markers are left pending and unchanged",
    );
  } finally {
    patchable.mkdtempSync = originalMkdtemp;
    patchable.lstatSync = originalLstat;
  }
});

test(".sh stops reclamation at the boundary when a session host appears mid-cleanup", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-ownership-boundary-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const roots = seedNodeLegacy(f, "legacy", 7);
  const ownership = join(f.agentDir, "session-host", "host-ownership.json");
  const outside = join(f.root, "outside-sentinel");
  writeFileSync(outside, "outside remains");
  symlinkSync(outside, join(roots[0]!, "outside-link"));
  const result = runSh(f, ["--help"], {
    PI_CODING_AGENT_DIR: f.agentDir,
    FAKE_OWNERSHIP_RECORD: ownership,
    FAKE_OWNERSHIP_TRIGGER: roots[1]!,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /acquired the agent directory during cleanup/);
  assert.equal(existsSync(roots[0]!), false, "the generation already authorized was reclaimed without following its link");
  assert.equal(existsSync(roots[1]!), false, "the generation whose identity triggered ownership was reclaimed");
  for (const root of roots.slice(2)) assert.ok(existsSync(root), "the remaining generations survive the boundary stop");
  assert.equal(readFileSync(outside, "utf8"), "outside remains", "outside sentinels are untouched");
  assert.equal(nodeRoots(f).length, 6, "startup still created its own generation");
  assert.equal(existsSync(join(f.agentDir, "session-host", "host-coordination.lock")), false,
    "the coordination entry is released, never left as a startup gate");
  f.markAssertionsPassed();
});

for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
  test(`.sh forwards wrapper-PID-only ${signal} and waits for exact child exit`, { skip: isWindows, timeout: 30_000 }, async (t) => {
    const f = makeEntrypointFixture(".node-supervisor-signal-");
    writeBootstrapTools(f);
    const script = join(f.root, "signal-child.cjs");
    writeFileSync(script, [
      "const report = value => process.stdout.write(JSON.stringify(value) + '\\n');",
      "let received;",
      "for (const signal of ['SIGTERM','SIGHUP','SIGINT']) process.on(signal, () => { received = signal; report({state:'received', signal}); });",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', data => {",
      "  if (data.includes('ping')) report({state:'still-running'});",
      "  if (data.includes('finish')) { report({state:'finished'}); process.exit(23); }",
      "});",
      "report({state:'ready', pid:process.pid, args:process.argv.slice(2)});",
    ].join("\n"));
    const args = ["--", "signal argv π", 'quoted "argument"'];
    const wrapper = spawn("/bin/bash", [shPath, ...args], {
      env: entrypointEnv(f, { PI_CODING_AGENT_DIR: f.agentDir, FAKE_BOOTSTRAP_SIGNAL_CHILD: script }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = f.trackChild(wrapper, () => true);
    const lines = createInterface({ input: wrapper.stdout });
    const rows = lines[Symbol.asyncIterator]();
    const readReport = async (): Promise<{ state: string; signal?: string; pid?: number; args?: string[] }> => {
      let deadline: NodeJS.Timeout | undefined;
      try {
        const row = await Promise.race([
          rows.next(),
          new Promise<never>((_accept, reject) => { deadline = setTimeout(() => reject(new Error("no child signal witness")), 10_000); }),
        ]);
        assert.equal(row.done, false, "child closed before the expected witness");
        return JSON.parse(row.value!);
      } finally { clearTimeout(deadline); }
    };
    t.after(async () => {
      if (!wrapper.stdin.writableEnded) wrapper.stdin.end("finish\n");
      await waitForProcessClose(closed);
      lines.close();
    });
    cleanupFixture(t, f);
    const ready = await readReport();
    assert.equal(ready.state, "ready");
    assert.deepEqual(ready.args, [cjsPath, ...args]);
    assert.notEqual(ready.pid, wrapper.pid);
    const group = (pid: number) => spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    const wrapperGroup = group(wrapper.pid!);
    assert.ok(wrapperGroup);
    assert.equal(group(ready.pid!), wrapperGroup, "CJS retains the inherited terminal process group");
    assert.equal(wrapper.kill(signal), true, "signal only the wrapper PID, NEVER its process group");
    assert.deepEqual(await readReport(), { state: "received", signal });
    wrapper.stdin.write("ping\n");
    assert.equal((await readReport()).state, "still-running", "stdin remains inherited after the interrupted wait");
    assert.equal(wrapper.exitCode, null, "the wrapper must not exit while the child is still settling");
    assert.doesNotThrow(() => process.kill(wrapper.pid!, 0));
    wrapper.stdin.end("finish\n");
    assert.equal((await readReport()).state, "finished");
    await closed;
    assert.equal(wrapper.exitCode, 23, "return the child's eventual status, not the interrupted wait's signal status");
    assert.equal(wrapper.signalCode, null);
    assert.throws(() => process.kill(ready.pid!, 0), { code: "ESRCH" }, "the exact CJS process exited before the wrapper closed");
    f.markAssertionsPassed();
  });
}

test(".sh a replaced cache parent cannot hide behind matching descendant identities", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-cap-parent-replaced-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const sentinel = join(f.root, "outside-sentinel");
  writeFileSync(sentinel, "outside");
  const result = runSh(f, ["--help"], { PI_CODING_AGENT_DIR: f.agentDir, FAKE_SWAP_CACHE_PARENT: "1" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /workspace identity changed during download/);
  assert.ok(!recordedPhases(f).includes("shasum"));
  assert.equal(readFileSync(sentinel, "utf8"), "outside");
  const displaced = join(f.agentDir, ".pi-review-gate.displaced", "node");
  const root = join(displaced, readdirSync(displaced)[0]!);
  assert.ok(existsSync(root), "the displaced bootstrap witness is retained, not falsely reclaimed");
  f.markAssertionsPassed();
});

test(".sh concurrent download/extraction producers both start; a held lock only skips cleanup", { skip: isWindows, timeout: 60_000 }, async (t) => {
  const f = makeEntrypointFixture(".node-cap-concurrent-");
  writeBootstrapTools(f);
  const env = { PI_CODING_AGENT_DIR: f.agentDir };
  // Four completed generations with the real producer's post-success shape are
  // seeded directly instead of by four preparatory wrapper launches; the held
  // download, the contending launch and the converging launch below are the three
  // real install actions this case observes.
  seedCompletedNodeGenerations(f, 4);
  // This producer is spawned directly (not through runSh), so clear the completed
  // runtime marker explicitly: it must genuinely install and reach the download.
  rmSync(join(nodeCache(f), "current-node.txt"), { force: true });
  const child = spawn("/bin/bash", [shPath, "--help"], {
    env: entrypointEnv(f, { ...env, FAKE_CURL_HOLD: "1" }),
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const closed = f.trackChild(child, () => true);
  t.after(async () => {
    if (!child.stdin!.writableEnded) child.stdin!.end("release\n");
    await waitForProcessClose(closed);
  });
  cleanupFixture(t, f);
  await new Promise<void>((accept, reject) => {
    const timer = setTimeout(() => reject(new Error("no download witness")), 15_000);
    child.stdio[3]!.on("data", (bytes: Buffer) => { if (bytes.toString().includes("DOWNLOAD_READY")) { clearTimeout(timer); accept(); } });
    child.once("close", () => { clearTimeout(timer); reject(new Error("producer exited before download witness")); });
  });
  assert.equal(nodeRoots(f).length, 5);
  const result = runSh(f, ["--help"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /capacity exhausted/);
  assert.match(result.stderr, /cleanup lock was busy|without reclaiming/);
  assert.ok(nodeRoots(f).length <= 6, "concurrent creations may briefly exceed the target without refusing either launch");
  child.stdin!.end("release\n");
  await closed;
  assert.equal(child.exitCode, 0);
  const converged = runSh(f, ["--help"], env);
  assert.equal(converged.status, 0, converged.stderr);
  assert.equal(nodeRoots(f).length, 5, "the next launch converges the cache back to five");
  f.markAssertionsPassed();
});

// ---------------------------------------------------------------------------
// Native Windows fixture source patching
//
// The native cases below substitute ONE real producer line so that a host
// ownership record, an inventory failure, or a coordination replacement appears
// at a deterministic point inside the unchanged producer path. An anchor names a
// whole producer line by its trimmed text: a fixture never encodes production
// indentation, exactly one line must match, and a stale or ambiguous anchor is a
// hard setup failure instead of a silently unpatched helper. All of this patching
// is pure, and the guard test below proves every anchor still matches the real
// source on every platform — the native-only cases cannot catch their own stale
// anchors before the Windows CI job runs them.
// ---------------------------------------------------------------------------

interface WindowsFixturePatch {
  /** What the substitution injects; used in failure messages. */
  readonly label: string;
  /** The whole producer line to substitute, written without leading indentation. */
  readonly anchor: string;
  /** Replacement lines, written without leading indentation. */
  readonly replacement: readonly string[];
}

function patchPowerShellLine(source: string, patch: WindowsFixturePatch): string {
  const anchor = patch.anchor.trim();
  assert.ok(anchor.length > 0, `${patch.label}: a fixture anchor is required`);
  assert.ok(patch.replacement.length > 0, `${patch.label}: a fixture replacement is required`);
  const lines = source.split("\n");
  const matched = lines.filter((line) => line.trim() === anchor).length;
  assert.equal(matched, 1,
    `${patch.label}: the fixture anchor matches exactly one producer line (found ${matched} for ${JSON.stringify(anchor)})`);
  const index = lines.findIndex((line) => line.trim() === anchor);
  // Reuse the producer's own indentation so the substitution stays inside the
  // real block and no fixture depends on (or drifts with) a specific column.
  const indent = /^[ \t]*/u.exec(lines[index]!)![0];
  lines.splice(index, 1, ...patch.replacement.map((line) => `${indent}${line}`));
  return lines.join("\n");
}

/** Apply fixture substitutions to the real producer source without writing files. */
function buildWindowsFixtureSource(source: string, patches: readonly WindowsFixturePatch[]): string {
  let patched = source;
  for (const patch of patches) patched = patchPowerShellLine(patched, patch);
  assert.notEqual(patched, source, "the fixture helper differs from the real producer");
  return patched;
}

function windowsFixtureHelperSource(patches: readonly WindowsFixturePatch[]): string {
  return buildWindowsFixtureSource(readFileSync(psPath, "utf8"), patches);
}

const PS_OWNERSHIP_PUBLISH = 'if (-not [IO.File]::Exists($env:FAKE_OWNERSHIP_RECORD)) { [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($env:FAKE_OWNERSHIP_RECORD)) | Out-Null; [IO.File]::WriteAllText($env:FAKE_OWNERSHIP_RECORD, \'{"version":1,"hostId":"fixture-owner"}\') }';
const PS_OWNERSHIP_TRIGGER = 'if (-not [IO.File]::Exists($env:FAKE_OWNERSHIP_TRIGGER) -and $name -ceq $env:FAKE_OWNERSHIP_NAME) { [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($env:FAKE_OWNERSHIP_TRIGGER)) | Out-Null; [IO.File]::WriteAllText($env:FAKE_OWNERSHIP_TRIGGER, \'{"version":1,"hostId":"fixture-owner"}\') }';

/** Network is the only substituted operation: no native case opens a connection. */
const PS_DOWNLOAD_STUB: WindowsFixturePatch = {
  label: "synthetic download failure",
  anchor: "Receive-OfficialArchive $url $archivePath",
  replacement: ["[IO.File]::AppendAllText($env:DOWNLOAD_WITNESS, 'download`n'); throw 'synthetic download failure'"],
};

/** The same substitution, releasing a live admission-lock holder on the way out. */
const PS_DOWNLOAD_STUB_RELEASING_HOLDER: WindowsFixturePatch = {
  label: "synthetic download failure releasing the admission-lock holder",
  anchor: PS_DOWNLOAD_STUB.anchor,
  replacement: ["[IO.File]::AppendAllText($env:DOWNLOAD_WITNESS, 'download`n'); Stop-Process -Id ([int]$env:FAKE_LOCK_HOLDER) -ErrorAction SilentlyContinue; throw 'synthetic download failure'"],
};

/** A real inventory failure raised from the producer's own inventory call. */
const PS_INVENTORY_FAILURE_STUB: WindowsFixturePatch = {
  label: "synthetic cache inventory failure",
  anchor: "$entries = @([IO.Directory]::EnumerateFileSystemEntries($Root))",
  replacement: ["throw 'synthetic inventory failure'"],
};

/** A host ownership record published while admission-lock recovery observes an
 *  unopenable lock entry. */
const PS_OWNERSHIP_RECORD_DURING_LOCK_RECOVERY: WindowsFixturePatch = {
  label: "host ownership record during admission-lock recovery",
  anchor: "$lockAttributes = Get-ExistingAttributes $lockPath",
  replacement: [PS_OWNERSHIP_PUBLISH, "$lockAttributes = Get-ExistingAttributes $lockPath"],
};

/** A live coordination replacement published exactly between the entry-identity
 *  capture and the owner read: the window the ordering fix closes. */
const PS_COORDINATION_REPLACEMENT: WindowsFixturePatch = {
  label: "live coordination replacement",
  anchor: "try { $current = Get-PathIdentity $path } catch { $current = $null }",
  replacement: [
    'if (-not $script:CoordReplaced -and $env:FAKE_COORDINATION_REPLACEMENT) { $script:CoordReplaced = $true; $replacement = [int]$env:FAKE_COORDINATION_REPLACEMENT; [IO.File]::Delete($path); [IO.File]::WriteAllText($path, [string]$replacement + "`n" + (Get-NodeOwnerIdentity $replacement) + "`n") }',
    "try { $current = Get-PathIdentity $path } catch { $current = $null }",
  ],
};

/** Witness for a fresh admission entry: emitted at the entry-identity capture that
 *  is part of a successful acquisition, before any cleanup decision. A surviving
 *  malformed directory shape can never reach this line, so the witness
 *  distinguishes "the old malformed directory was reclaimed" from "this producer
 *  acquired and then released its own fresh entry". */
const PS_LOCK_ACQUISITION_WITNESS: WindowsFixturePatch = {
  label: "fresh admission entry acquisition witness",
  anchor: "try { $identity = Get-PathIdentity $lockPath } catch { $identity = $null }",
  replacement: [
    '[IO.File]::AppendAllText($env:LOCK_WITNESS, "lock-acquired`n")',
    "try { $identity = Get-PathIdentity $lockPath } catch { $identity = $null }",
  ],
};

/** A host ownership record at the real per-candidate removal boundary of the
 *  cleanup loop: the first destructive step of one authorized candidate. */
const PS_OWNERSHIP_RECORD_AT_REMOVAL: WindowsFixturePatch = {
  label: "host ownership record at the candidate removal boundary",
  anchor: "if (Remove-NodeEntry $entry) {",
  replacement: [PS_OWNERSHIP_TRIGGER, "if (Remove-NodeEntry $entry) {"],
};

// ---------------------------------------------------------------------------
// Native Windows observational phase witnesses
//
// The native fallback case below runs only in the native Windows CI job, and its
// timed-out launch used to leave nothing behind but `status null`: no launch index,
// no error code, no indication of which producer phase the launch had reached.
// These witnesses are inserted beside real producer lines by the same pure patch
// helper as the substitutions above; they never replace, reorder, or wrap one.
// Each appends one fixed code plus a monotonic elapsed-milliseconds value to that
// launch's own test-owned trace through a guarded observer that writes no pipeline
// output and contains its own I/O errors. Observation can still perturb timing;
// it does not intentionally alter producer control flow or return values. It is
// inert without the test-only FAKE_PHASE_TRACE variable, which production
// producers never read.
// ---------------------------------------------------------------------------

const WINDOWS_PHASE_TRACE_ENV = "FAKE_PHASE_TRACE";
const WINDOWS_PHASE_TRACE_PREFIX = "native-phase-trace";
/** Bounded observation only: at most this many trace bytes are ever read. */
const WINDOWS_PHASE_TRACE_LIMIT_BYTES = 2048;
/** Bounded tail: at most this many completed witnesses are ever reported. */
const WINDOWS_PHASE_TAIL_LIMIT = 12;
const WINDOWS_PHASE_CODE_PATTERN = /^[A-Z][A-Z0-9-]{0,31}$/u;
const WINDOWS_PHASE_LINE_PATTERN = /^([A-Z][A-Z0-9-]{0,31})\t([0-9]{1,9})$/u;

interface WindowsPhaseWitnessSpec {
  /** What producer phase this observation marks; used in failure messages. */
  readonly label: string;
  /** The whole real producer line the observation is placed beside. */
  readonly anchor: string;
  /** The one fixed code this observation may ever write. */
  readonly code: string;
}

/** One guarded, output-free observation line for one fixed phase code. */
function windowsPhaseWitness(code: string): string {
  assert.match(code, WINDOWS_PHASE_CODE_PATTERN, `${code}: a phase witness writes one fixed bounded code`);
  return [
    `if (-not [string]::IsNullOrEmpty($env:${WINDOWS_PHASE_TRACE_ENV})) { try {`,
    "if ($null -eq $script:FixturePhaseWatch) { $script:FixturePhaseWatch = [Diagnostics.Stopwatch]::StartNew() };",
    `[IO.File]::AppendAllText($env:${WINDOWS_PHASE_TRACE_ENV}, '${code}' + [char]9 + ([string]$script:FixturePhaseWatch.ElapsedMilliseconds) + [char]10)`,
    "} catch { } }",
  ].join(" ");
}

/** Insert one observation beside (never instead of) a real producer line. */
function windowsPhaseWitnessPatch(spec: WindowsPhaseWitnessSpec): WindowsFixturePatch {
  return { label: `${spec.label} phase witness`, anchor: spec.anchor, replacement: [spec.anchor, windowsPhaseWitness(spec.code)] };
}

/**
 * The fixed phase vocabulary, in producer order, each bound to the real producer
 * line the observation follows. ENTRY observes the start of the helper; the rest
 * observe completion of one narrow producer step. They establish only observed
 * progress, not an exact blocking site or a historical cause.
 */
const WINDOWS_NATIVE_PHASE_WITNESS_SPECS: readonly WindowsPhaseWitnessSpec[] = [
  { label: "entry", anchor: "$ErrorActionPreference = 'Stop'", code: "ENTRY" },
  { label: "agent directory", anchor: "$agentDirectory = Get-AgentDirectory", code: "AGENT-DIR-READY" },
  { label: "identity type", anchor: "Initialize-IdentityType", code: "IDENTITY-READY" },
  { label: "cached runtime probe", anchor: "$currentRuntime = Test-CurrentFallbackRuntime $cacheRoot", code: "FALLBACK-PROBE-DONE" },
  { label: "generation creation", anchor: "$WorkRoot = New-NodeGeneration $cacheRoot $agentDirectory $keepPath", code: "GENERATION-READY" },
  { label: "extraction directory", anchor: "New-ExclusiveDirectory $extractRoot", code: "EXTRACT-DIR-READY" },
  { label: "pre-download identity", anchor: "if (-not (Assert-PathIdentity $cacheRoot $cacheIdentity) -or -not (Assert-PathIdentity $WorkRoot $workIdentity)) { throw 'Bootstrap root identity changed before download.' }", code: "PRE-DOWNLOAD-IDENTITY-OK" },
  { label: "download preparation", anchor: `$url = 'https://nodejs.org/dist/v${NODE_PIN}/' + $NodeArchive`, code: "DOWNLOAD-PREP" },
  { label: "failed preparation", anchor: "[Console]::Error.WriteLine('pi-review-sessions: isolated Node bootstrap failed: unsafe path or download/validation failure.')", code: "BOOTSTRAP-FAILED" },
  { label: "settlement retry", anchor: "Invoke-NodeSettlementCleanup $cacheRoot $agentDirectory $settleKeep", code: "SETTLEMENT-DONE" },
];

const WINDOWS_NATIVE_PHASE_WITNESSES: readonly WindowsFixturePatch[] = WINDOWS_NATIVE_PHASE_WITNESS_SPECS.map(windowsPhaseWitnessPatch);

/** Every fixed code the generated fixture may write, from that same single source. */
const WINDOWS_PHASE_CODES: readonly string[] = WINDOWS_NATIVE_PHASE_WITNESS_SPECS.map((spec) => spec.code);

/** Pure, assertion-free, content-bounded formatting of an observed trace tail. */
function formatWindowsPhaseTail(text: string, truncated: boolean): string {
  if (truncated) return "UNKNOWN(trace-truncated)";
  if (text.length === 0) return "EMPTY(no-completed-witness)";
  // The observer terminates every record with its own newline. A trace that does
  // not end with one can end mid-record (a killed or partially flushed append), so
  // it is never parsed as a completed witness.
  if (!text.endsWith("\n")) return "UNKNOWN(trace-truncated)";
  const lines = text.slice(0, -1).split("\n");
  const observed: string[] = [];
  for (const line of lines) {
    const match = WINDOWS_PHASE_LINE_PATTERN.exec(line);
    if (match === null) return "UNKNOWN(unvalidated-trace)";
    const code = match[1]!;
    if (!WINDOWS_PHASE_CODES.includes(code)) return "UNKNOWN(unexpected-code)";
    observed.push(`${code}@${match[2]}ms`);
  }
  const tail = observed.slice(-WINDOWS_PHASE_TAIL_LIMIT);
  const earlier = observed.length - tail.length;
  return earlier > 0 ? `${tail.join(",")} (+${earlier} earlier)` : tail.join(",");
}

/**
 * One distinct test-owned trace path per launch (1-based index). A launch that
 * completes no witness therefore cannot inherit another launch's records, even if
 * a previous trace file could not be removed on this host.
 */
function windowsLaunchTracePath(root: string, index: number): string {
  assert.ok(Number.isInteger(index) && index >= 1 && index <= 99,
    `${index}: a launch index is a bounded positive integer`);
  return join(root, `${WINDOWS_PHASE_TRACE_PREFIX}-${index}.tsv`);
}

/**
 * Bounded read of the test-owned trace. A missing, unreadable, empty, corrupt, or
 * truncated trace is reported as UNKNOWN or EMPTY: an empty trace proves only
 * that no witness completed, never that the producer body did not run.
 */
function readWindowsPhaseTail(tracePath: string): string {
  try {
    if (!existsSync(tracePath)) return "UNKNOWN(no-trace)";
    const descriptor = openSync(tracePath, "r");
    try {
      const buffer = Buffer.alloc(WINDOWS_PHASE_TRACE_LIMIT_BYTES);
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
      return formatWindowsPhaseTail(buffer.subarray(0, bytesRead).toString("utf8"), bytesRead >= buffer.length);
    } finally {
      closeSync(descriptor);
    }
  } catch {
    return "UNKNOWN(unreadable-trace)";
  }
}

interface WindowsLaunchResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: Error | undefined;
  readonly stdout?: string | null;
  readonly stderr?: string | null;
}

/** A platform error code is reported only when it is a short uppercase token. */
const WINDOWS_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,23}$/u;

/**
 * One bounded, path-free observation of a launch: index/kind, exit status, signal,
 * a validated error code (never a raw message or stack), elapsed wall time, the
 * stdout/stderr byte lengths, and the bounded validated phase tail.
 */
function windowsLaunchDiagnostic(label: string, result: WindowsLaunchResult, elapsedMs: number, tracePath: string, traceReady: boolean): string {
  // Only a validated platform error code is reported: never the raw message,
  // stack, or any path that message might carry.
  const rawCode: unknown = result.error === undefined ? undefined : Reflect.get(result.error, "code");
  const errorCode = result.error === undefined
    ? "none"
    : typeof rawCode === "string" && WINDOWS_ERROR_CODE_PATTERN.test(rawCode) ? rawCode : "unlisted";
  return [
    label,
    `status=${result.status === null ? "none" : String(result.status)}`,
    `signal=${result.signal === null ? "none" : String(result.signal)}`,
    `error=${errorCode}`,
    `elapsedMs=${Math.max(0, Math.round(elapsedMs))}`,
    `stdoutBytes=${Buffer.byteLength(result.stdout ?? "", "utf8")}`,
    `stderrBytes=${Buffer.byteLength(result.stderr ?? "", "utf8")}`,
    // A trace whose own removal could not be verified is never read: its content
    // could be an earlier launch's evidence rather than this launch's.
    `phases=${traceReady ? readWindowsPhaseTail(tracePath) : "UNKNOWN(trace-reset-failed)"}`,
  ].join(" ");
}

/**
 * Remove this launch's test-owned trace before it starts. Returns whether the path
 * is now verifiably absent, so a failed removal becomes an explicit UNKNOWN instead
 * of a stale witness attributed to the current launch.
 */
function resetWindowsPhaseTrace(tracePath: string): boolean {
  try {
    rmSync(tracePath, { force: true });
    return !existsSync(tracePath);
  } catch {
    return false;
  }
}

/**
 * Emit one observation before the original assertion. Observation never changes
 * the launch result that assertion inspects: any diagnostic failure is contained.
 */
function reportWindowsLaunch(t: TestContext, label: string, result: WindowsLaunchResult, elapsedMs: number, tracePath: string, traceReady: boolean): void {
  try { t.diagnostic(windowsLaunchDiagnostic(label, result, elapsedMs, tracePath, traceReady)); } catch { }
}

/** Every producer anchor the native Windows fixtures depend on. */
const WINDOWS_FIXTURE_PATCHES: readonly WindowsFixturePatch[] = [
  PS_DOWNLOAD_STUB,
  PS_DOWNLOAD_STUB_RELEASING_HOLDER,
  PS_INVENTORY_FAILURE_STUB,
  PS_OWNERSHIP_RECORD_DURING_LOCK_RECOVERY,
  PS_LOCK_ACQUISITION_WITNESS,
  PS_COORDINATION_REPLACEMENT,
  PS_OWNERSHIP_RECORD_AT_REMOVAL,
  ...WINDOWS_NATIVE_PHASE_WITNESSES,
];

function writeWindowsFixtureHelper(f: EntrypointFixture, patches: readonly WindowsFixturePatch[]): { helper: string; downloads: string; powershell: string; env: NodeJS.ProcessEnv } {
  const downloads = join(f.root, "download-witness");
  const helper = join(f.root, "bootstrap.ps1");
  writeFileSync(helper, windowsFixtureHelperSource(patches), "utf8");
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env, PATH: f.bin, PI_CODING_AGENT_DIR: f.agentDir, DOWNLOAD_WITNESS: downloads, TEMP: f.root, TMP: f.root };
  return { helper, downloads, powershell, env };
}

test("Windows fixture anchors still match the real producer source on every platform", () => {
  // Executed on macOS, Linux, and Windows alike: the native cases below are
  // Windows-only, so this is the only pre-CI proof that their substitutions still
  // land on real producer lines instead of drifting into an unpatched helper.
  const source = readFileSync(psPath, "utf8");
  const sourceLines = source.split("\n");
  for (const patch of WINDOWS_FIXTURE_PATCHES) {
    const patched = buildWindowsFixtureSource(source, [patch]);
    assert.equal(patched.split("\n").length, sourceLines.length + patch.replacement.length - 1,
      `${patch.label}: exactly one producer line is substituted`);
    const indent = /^[ \t]*/u.exec(sourceLines.find((line) => line.trim() === patch.anchor.trim())!)![0];
    for (const line of patch.replacement) {
      assert.ok(patched.includes(`${indent}${line}`),
        `${patch.label}: the substitution keeps the producer's own indentation`);
    }
  }
  // Negative controls, on the same pure helper: a boundary that no longer exists
  // (the pre-refactor removal statement) and one line that appears twice must both
  // fail the fixture setup instead of quietly patching nothing.
  assert.throws(
    () => buildWindowsFixtureSource(source, [{ label: "stale anchor", anchor: "if (Remove-NodeEntry $entry 0) { $count-- }", replacement: ["Write-Output 'unreachable'"] }]),
    /matches exactly one producer line \(found 0 /u,
    "a stale anchor fails the fixture setup");
  const duplicated = `${source}\n${PS_OWNERSHIP_RECORD_AT_REMOVAL.anchor}\n`;
  assert.throws(
    () => buildWindowsFixtureSource(duplicated, [PS_OWNERSHIP_RECORD_AT_REMOVAL]),
    /matches exactly one producer line \(found 2 /u,
    "an ambiguous anchor fails the fixture setup");
  // The candidate-removal anchor must stay a real destructive boundary: inside the
  // cleanup loop, after the ownership recheck that has to precede a removal.
  const boundary = buildWindowsFixtureSource(source, [PS_OWNERSHIP_RECORD_AT_REMOVAL]);
  const loopStart = boundary.indexOf("$candidateTarget = $Target");
  const ownershipRecheck = boundary.indexOf("Test-NodeHostOwnership $AgentDirectory", loopStart);
  const removal = boundary.indexOf(PS_OWNERSHIP_RECORD_AT_REMOVAL.anchor);
  const loopEnd = boundary.indexOf("$held = $count");
  assert.ok(loopStart >= 0 && ownershipRecheck > loopStart && removal > ownershipRecheck && loopEnd > removal,
    "the injected record sits at the real per-candidate removal boundary after the ownership recheck");
});

test("native Windows phase witnesses are inert, bounded, and derived from real producer lines", () => {
  // Source-only control for the observational instrument in the native fallback
  // case below. That case runs only in the native Windows CI job, so this is the
  // all-platform source control for the anchors, fixed-code observer structure,
  // and bounded, fail-closed parent formatting. It does not execute PowerShell
  // or establish native Windows runtime behavior.
  const source = readFileSync(psPath, "utf8");
  const sourceLines = source.split("\n");
  assert.equal(new Set(WINDOWS_PHASE_CODES).size, WINDOWS_PHASE_CODES.length,
    "each witness owns a distinct fixed phase code");
  assert.equal(WINDOWS_PHASE_CODES.length, WINDOWS_NATIVE_PHASE_WITNESSES.length,
    "the code vocabulary and the witness set come from one source");
  const anchorIndexes: number[] = [];
  for (const spec of WINDOWS_NATIVE_PHASE_WITNESS_SPECS) {
    assert.match(spec.code, WINDOWS_PHASE_CODE_PATTERN, `${spec.label}: the code is a bounded fixed token`);
    const anchorIndex = sourceLines.findIndex((line) => line.trim() === spec.anchor.trim());
    assert.ok(anchorIndex >= 0, `${spec.label}: the observation anchor is a real producer line`);
    anchorIndexes.push(anchorIndex);
  }
  for (let position = 1; position < anchorIndexes.length; position += 1) {
    assert.ok(anchorIndexes[position]! > anchorIndexes[position - 1]!,
      `${WINDOWS_NATIVE_PHASE_WITNESS_SPECS[position]!.code}: witnesses follow real producer order`);
  }
  for (const spec of WINDOWS_NATIVE_PHASE_WITNESS_SPECS) {
    const patch = WINDOWS_NATIVE_PHASE_WITNESSES.find((candidate) => candidate.anchor === spec.anchor)!;
    assert.equal(patch.replacement.length, 2, `${patch.label}: exactly one observation is inserted`);
    assert.equal(patch.replacement.filter((line) => line === patch.anchor).length, 1,
      `${patch.label}: the original producer line is preserved verbatim, never rewritten`);
    const witness = patch.replacement.find((line) => line !== patch.anchor)!;
    assert.ok(!witness.includes("\n"), `${patch.label}: the observation is one producer line`);
    // No output-producing or control-flow cmdlet, no pipe, no redirection, no
    // exception: an observation may only append one fixed code and its monotonic
    // elapsed milliseconds, so it cannot alter a return, error, or pipeline result.
    assert.doesNotMatch(witness, /(?:Write-Output|Write-Host|Write-Error|Write-Warning|Out-File|Out-String|Start-Process|Invoke-Expression|throw|exit|\||>)/u,
      `${patch.label}: the observation emits no pipeline output and changes no control flow`);
    assert.ok(witness.startsWith(`if (-not [string]::IsNullOrEmpty($env:${WINDOWS_PHASE_TRACE_ENV})) { try { if ($null -eq $script:FixturePhaseWatch)`),
      `${patch.label}: the observation is guarded by the test-only trace variable`);
    assert.ok(witness.endsWith(`([string]$script:FixturePhaseWatch.ElapsedMilliseconds) + [char]10) } catch { } }`),
      `${patch.label}: the observation contains its own I/O failure and writes only code plus elapsed time`);
    assert.ok(witness.includes(`[IO.File]::AppendAllText($env:${WINDOWS_PHASE_TRACE_ENV}, '${spec.code}' + `),
      `${patch.label}: the observation writes exactly its own fixed code`);
    const patchedLines = buildWindowsFixtureSource(source, [patch]).split("\n");
    assert.equal(patchedLines.length, sourceLines.length + 1,
      `${patch.label}: one producer line is added beside the untouched original`);
    assert.equal(patchedLines.filter((line) => line.trim() === spec.anchor.trim()).length, 1,
      `${patch.label}: the real producer line survives the insertion unchanged`);
  }
  assert.ok(WINDOWS_PHASE_TRACE_LIMIT_BYTES <= 4096 && WINDOWS_PHASE_TAIL_LIMIT <= 16,
    "the parent reads a bounded amount of trace and reports a bounded tail");
  // Parent-side reader controls: an observed phase is reported only from a line
  // that validates against the fixed vocabulary. A missing, empty, corrupt, or
  // truncated trace is never reported as an observed phase, and an empty trace
  // proves only that no witness completed.
  assert.equal(formatWindowsPhaseTail("", false), "EMPTY(no-completed-witness)");
  assert.equal(formatWindowsPhaseTail("ENTRY\t7\n", false), "ENTRY@7ms");
  assert.equal(formatWindowsPhaseTail("ENTRY\t7\nBOOTSTRAP-FAILED\t9\n", false), "ENTRY@7ms,BOOTSTRAP-FAILED@9ms");
  // Every record the observer writes ends with its own newline. A trace that ends
  // without one can end mid-record, so it is truncated evidence rather than a
  // completed witness — including when complete records precede it.
  assert.equal(formatWindowsPhaseTail("ENTRY\t7", false), "UNKNOWN(trace-truncated)",
    "a lone unterminated record is not a completed witness");
  assert.equal(formatWindowsPhaseTail("ENTRY\t7\nBOOTSTRAP-FAILED\t9", false), "UNKNOWN(trace-truncated)",
    "an unterminated record after completed records still fails closed");
  assert.equal(formatWindowsPhaseTail("ENTRY\t", false), "UNKNOWN(trace-truncated)",
    "a record truncated before its timestamp is refused");
  assert.match(formatWindowsPhaseTail("ENTRY\t7\nsome leaked path\n", false), /^UNKNOWN\(/u,
    "an unvalidated trace line is refused instead of echoed");
  assert.match(formatWindowsPhaseTail("ENTRY@7ms\n", false), /^UNKNOWN\(/u,
    "a line without the fixed separator is refused");
  assert.match(formatWindowsPhaseTail("NOT-A-CODE\t7\n", false), /^UNKNOWN\(/u,
    "a code outside the fixed vocabulary is refused");
  assert.equal(formatWindowsPhaseTail("ENTRY\t7\n", true), "UNKNOWN(trace-truncated)",
    "a truncated trace is UNKNOWN, never a phase claim");
  assert.equal(formatWindowsPhaseTail(Array.from({ length: 20 }, () => "ENTRY\t1\n").join(""), false).split(",").length,
    WINDOWS_PHASE_TAIL_LIMIT, "the reported phase tail is bounded");
  assert.match(readWindowsPhaseTail(join(process.cwd(), "dist-test", ".absent-phase-trace")),
    /^UNKNOWN\(/u, "a missing trace is UNKNOWN, never a success claim");
  // Each launch owns a distinct trace path, and a reset that cannot be verified is
  // reported without reading anything, so an earlier launch's witnesses can never
  // be presented as the current launch's evidence.
  assert.notEqual(windowsLaunchTracePath("launch-root", 1), windowsLaunchTracePath("launch-root", 2),
    "each launch observes its own trace file");
  const unverifiedReset = windowsLaunchDiagnostic("launch 2/6", { status: null, signal: null }, 10_026, "unread-launch-trace", false);
  assert.match(unverifiedReset, /phases=UNKNOWN\(trace-reset-failed\)$/u,
    "an unverified trace reset is UNKNOWN rather than an earlier launch's evidence");
  assert.ok(!unverifiedReset.includes("unread-launch-trace"), "the diagnostic never discloses the trace path");
  assert.match(unverifiedReset, /status=none signal=none error=none elapsedMs=10026/u,
    "a failed reset still reports every other diagnostic field");
});

test("producer captures admission entry identity at acquisition and releases exactly that entry", () => {
  // All-platform supplement to the native Windows case below. The executable case
  // cannot run on a POSIX host, so this structure guard keeps the defect from
  // returning unnoticed: the admission entry identity must be captured as part of
  // a successful acquisition (independent of whether reclamation runs or an owner
  // record is written), and release must be bound to that exact entry.
  const source = readFileSync(psPath, "utf8");
  const cleanupStart = source.indexOf("function Invoke-NodeCacheCleanup");
  const acquireStart = source.indexOf("function Enter-NodeAdmissionLock");
  const releaseStart = source.indexOf("function Exit-NodeAdmissionLock");
  const settlementStart = source.indexOf("function Invoke-NodeSettlementCleanup");
  const generationStart = source.indexOf("function New-NodeGeneration");
  assert.ok(cleanupStart >= 0 && acquireStart > cleanupStart && releaseStart > acquireStart
    && settlementStart > releaseStart && generationStart > settlementStart,
  "the producer keeps its cleanup, acquisition, release, settlement and creation seams");
  const cleanupPass = source.slice(cleanupStart, acquireStart);
  const acquire = source.slice(acquireStart, releaseStart);
  const release = source.slice(releaseStart, settlementStart);
  const generation = source.slice(generationStart);
  // Acquisition itself captures the entry it just created and hands it back.
  const create = acquire.indexOf("[IO.File]::Open($lockPath, [IO.FileMode]::CreateNew");
  const capture = acquire.indexOf("$identity = Get-PathIdentity $lockPath");
  assert.ok(create >= 0 && capture > create,
    "the identity is captured at acquisition, after the exclusive CreateNew of that entry");
  assert.match(acquire, /return @\{ Stream = \$lock; Path = \$lockPath; Identity = \$identity \}/u,
    "the acquired handle carries the entry identity to its caller");
  // Reclamation no longer supplies the identity release depends on, so a skipped
  // or failed cleanup pass cannot leave the producer without its own entry identity.
  assert.doesNotMatch(cleanupPass, /Get-PathIdentity|LockPath/u,
    "reclamation neither captures nor receives the admission entry identity");
  // Release is bound to the captured identity alone, and fails closed when it is
  // unavailable instead of guessing from a written owner record.
  assert.match(release, /if \(Assert-PathIdentity \$Admission\.Path \$Admission\.Identity\)/u,
    "release compares the exact entry identity captured at acquisition");
  assert.match(release, /if \(\$null -eq \$Admission\.Identity\) \{ return \}/u,
    "an unavailable identity retains the entry instead of unlinking blind");
  assert.doesNotMatch(release, /Read-NodeOwnerRecordFile/u,
    "release does not require a complete owner record to have been written");
  // The creation producer keeps the acquired handle and releases it before the
  // canonical per-agent entry, in reverse acquisition order.
  assert.doesNotMatch(generation, /\$lockIdentity/u,
    "a cleanup-derived identity can no longer overwrite the acquisition identity");
  assert.match(generation, /\$admission = Enter-NodeAdmissionLock/u);
  const releaseAt = generation.indexOf("Exit-NodeAdmissionLock $admission $chain");
  const coordinationAt = generation.indexOf("Exit-NodeCoordination $coordination");
  assert.ok(releaseAt >= 0 && coordinationAt > releaseAt,
    "the admission entry is released before the canonical per-agent entry");
  // The generation this pass created already carries its own liveness marker, so
  // releasing the admission entry first exposes nothing to another pruner.
  const markerAt = generation.indexOf("New-ExclusiveDirectory $candidate");
  assert.ok(markerAt >= 0 && markerAt < releaseAt,
    "the fresh generation exists before either entry is released");
});

test("a failed node preparation retains its witness and protects the marked runtime", () => {
  // All-platform control for the native failure-path cases below. Reclaiming this
  // launch's own incomplete witness inside the failure handler would silently shrink
  // a cache that is still within its per-type target on every transient failure (the
  // POSIX producer retains its witness too), which is exactly one generation fewer
  // than those cases expect; settlement must instead preserve the runtime the
  // readiness pointer still names.
  const source = readFileSync(psPath, "utf8");
  const failureAt = source.indexOf("isolated Node bootstrap failed");
  const successAt = source.indexOf("Start-SessionCjs exits the process");
  assert.ok(failureAt >= 0 && successAt > failureAt, "both preparation settlements exist");
  const failure = source.slice(failureAt, successAt);
  assert.doesNotMatch(failure, /Remove-NodeEntry \$WorkRoot|\$WorkRoot = ''/u,
    "a failed preparation never reclaims the generation it just created");
  assert.match(failure, /retained bootstrap witness: ' \+ \$WorkRoot/u,
    "the failed generation is reported as a retained witness");
  assert.match(failure, /\$settleKeep = \$keepPath/u,
    "settlement preserves the runtime the readiness pointer still names");
  assert.match(failure, /Invoke-NodeSettlementCleanup \$cacheRoot \$agentDirectory \$settleKeep/u,
    "a failed preparation still retries deferred reclamation, joined");
  assert.match(source.slice(successAt), /Invoke-NodeSettlementCleanup \$cacheRoot \$agentDirectory \$WorkRoot/u,
    "a completed preparation preserves the generation it launched");
});

test("native Windows fallback bootstrap prunes legacy artifacts and never refuses a sixth", { skip: !isWindows, timeout: 240_000 }, (t) => {
  const f = makeEntrypointFixture(".node-cap-native-windows-");
  cleanupFixture(t, f);
  const helper = join(f.root, "bootstrap.ps1");
  const downloads = join(f.root, "download-witness");
  // Network is the only substituted operation. Native path/identity checks,
  // exclusive generation creation and bounded no-follow cleanup execute unchanged.
  // The phase witnesses add one guarded observation beside each of a few producer
  // steps: no producer line is replaced, reordered, or wrapped, and the observer is
  // inert unless this generated fixture reads the test-only trace variable.
  writeFileSync(helper, windowsFixtureHelperSource([PS_DOWNLOAD_STUB, ...WINDOWS_NATIVE_PHASE_WITNESSES]), "utf8");
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env, PATH: f.bin, PI_CODING_AGENT_DIR: f.agentDir, DOWNLOAD_WITNESS: downloads, TEMP: f.root, TMP: f.root };
  for (let i = 0; i < 6; i++) {
    // A distinct test-owned trace per launch, reset verifiably before it starts: a
    // launch that completes no witness can never inherit another launch's records.
    const trace = windowsLaunchTracePath(f.root, i + 1);
    const traceReady = resetWindowsPhaseTrace(trace);
    const launchEnv = { ...env, [WINDOWS_PHASE_TRACE_ENV]: trace };
    const startedAt = Date.now();
    const result = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
      env: i === 0 ? { ...launchEnv, PI_CODING_AGENT_DIR: ".\\agent dir π" } : launchEnv,
      cwd: f.root, encoding: "utf8", timeout: i === 0 ? 120_000 : 10_000,
    });
    // Observation before the original assertion: a timed-out launch reports its
    // index, kind, status, signal, error code, elapsed time, output byte lengths,
    // and the bounded phase tail it actually completed. An empty tail proves only
    // that no witness completed — never that the producer body did not run. The
    // extra appends perturb wall time slightly, so a green instrumented run is not
    // evidence about the original failure, and this observation can never turn a
    // failing launch result green.
    reportWindowsLaunch(t, `native fallback launch ${i + 1}/6`, result, Date.now() - startedAt, trace, traceReady);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(nodeRoots(f).length, Math.min(i + 1, 5), result.stderr);
    assert.equal(readFileSync(downloads, "utf8").split("download").length - 1, i + 1, "every launch reaches the download; capacity never refuses it");
    assert.doesNotMatch(result.stderr, /capacity exhausted/);
  }
  for (const root of nodeRoots(f)) {
    assert.deepEqual(readdirSync(root), ["extracted"], "no compiler scratch and no lifetime receipt; extraction stays inside the generation");
  }
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "sentinel"), "outside");
  symlinkSync(outside, join(nodeRoots(f)[0]!, "junction"), "junction");
  const aliasAgent = join(f.root, "alias-agent");
  mkdirSync(aliasAgent);
  symlinkSync(outside, join(aliasAgent, ".pi-review-gate"), "junction");
  const refusalTrace = windowsLaunchTracePath(f.root, 7);
  const refusalTraceReady = resetWindowsPhaseTrace(refusalTrace);
  const refusedStartedAt = Date.now();
  const refused = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper], {
    env: { ...env, [WINDOWS_PHASE_TRACE_ENV]: refusalTrace, PI_CODING_AGENT_DIR: aliasAgent }, encoding: "utf8", timeout: 10_000,
  });
  reportWindowsLaunch(t, "native fallback alias refusal 7/7", refused, Date.now() - refusedStartedAt, refusalTrace, refusalTraceReady);
  assert.equal(refused.status, 1);
  assert.deepEqual(readdirSync(outside), ["sentinel"]);
  assert.equal(readFileSync(join(outside, "sentinel"), "utf8"), "outside");
  assert.equal(readFileSync(downloads, "utf8").split("download").length - 1, 6);
  f.markAssertionsPassed();
});

test("native Windows cleanup failures warn and still create a fresh generation", { skip: !isWindows, timeout: 60_000 }, (t) => {
  const f = makeEntrypointFixture(".node-cleanup-native-windows-");
  cleanupFixture(t, f);
  const cache = join(f.agentDir, ".pi-review-gate", "node");
  mkdirSync(join(cache, ".admission.lock"), { recursive: true });
  for (let i = 0; i < 5; i++) mkdirSync(join(cache, `bootstrap.legacy-${i}`), { recursive: true });
  const downloads = join(f.root, "download-witness");
  const helper = join(f.root, "bootstrap.ps1");
  // Network and cache inventory are the only substituted operations; native
  // lock handling and generation creation run unchanged.
  writeFileSync(helper, windowsFixtureHelperSource([PS_DOWNLOAD_STUB, PS_INVENTORY_FAILURE_STUB]), "utf8");
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env, PATH: f.bin, PI_CODING_AGENT_DIR: f.agentDir, DOWNLOAD_WITNESS: downloads, TEMP: f.root, TMP: f.root };
  const result = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
    env, cwd: f.root, encoding: "utf8", timeout: 20_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /cleanup lock was busy or unreadable|inventory was unavailable|cleanup could not complete/);
  assert.doesNotMatch(result.stderr, /capacity exhausted/);
  assert.equal(existsSync(join(cache, ".admission.lock")), false,
    "the malformed directory-shaped lock itself was reclaimed before the genuine inventory failure");
  assert.equal(readFileSync(downloads, "utf8").split("download").length - 1, 1,
    "startup reached the download despite the cleanup failures");
  assert.equal(nodeRoots(f).length, 6, "the legacy entries were preserved and a fresh generation was still created");
  f.markAssertionsPassed();
});

test("native Windows reclaims a directory-shaped cache lock and prunes to five", { skip: !isWindows, timeout: 60_000 }, (t) => {
  const f = makeEntrypointFixture(".node-lock-windows-");
  cleanupFixture(t, f);
  const cache = join(f.agentDir, ".pi-review-gate", "node");
  mkdirSync(join(cache, ".admission.lock"), { recursive: true });
  const legacy: string[] = [];
  for (let i = 0; i < 5; i++) {
    const root = join(cache, `bootstrap.legacy-${i}`);
    mkdirSync(root, { recursive: true });
    legacy.push(root);
  }
  const downloads = join(f.root, "download-witness");
  const helper = join(f.root, "bootstrap.ps1");
  // Network is the only substituted operation; native lock handling, inventory
  // and bounded no-follow cleanup execute unchanged.
  writeFileSync(helper, windowsFixtureHelperSource([PS_DOWNLOAD_STUB]), "utf8");
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env, PATH: f.bin, PI_CODING_AGENT_DIR: f.agentDir, DOWNLOAD_WITNESS: downloads, TEMP: f.root, TMP: f.root };
  const result = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
    env, cwd: f.root, encoding: "utf8", timeout: 20_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /cleanup lock was busy|lock artifact could not be removed|capacity exhausted/,
    "removable malformed lock metadata is not reported as a permanent cleanup skip");
  assert.equal(existsSync(join(cache, ".admission.lock")), false, "the directory-shaped lock is gone");
  assert.equal(nodeRoots(f).length, 5, "exactly five generations remain: one legacy reclaimed, one fresh created");
  assert.ok(legacy.some((root) => !existsSync(root)), "an actual legacy generation was reclaimed");
  assert.equal(readFileSync(downloads, "utf8").split("download").length - 1, 1, "startup reached the download");
  f.markAssertionsPassed();
});

test("native Windows settlement retries cleanup deferred by contention", { skip: !isWindows, timeout: 120_000 }, (t) => {
  // Native Windows proof that contention-deferred reclamation is retried, joined,
  // when preparation settles. Unexecuted on POSIX hosts; run by the Windows CI job.
  const f = makeEntrypointFixture(".node-settlement-windows-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const legacy: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    const root = join(cache, `bootstrap.0-legacy-${index}`);
    mkdirSync(join(root, "extracted"), { recursive: true });
    writeFileSync(join(root, "extracted", "artifact.txt"), "disposable by location");
    legacy.push(root);
  }
  // A real live owner holds the admission entry for the whole preparation and is
  // killed exactly when the synthetic download is reached, so only the settlement
  // pass can reclaim the excess.
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  f.trackChild(holder);
  writeFileSync(join(cache, ".admission.lock"), `${holder.pid}\r\n`, "utf8");
  try {
    const downloads = join(f.root, "download-witness");
    const helper = join(f.root, "bootstrap.ps1");
    writeFileSync(helper, windowsFixtureHelperSource([PS_DOWNLOAD_STUB_RELEASING_HOLDER]), "utf8");
    const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const env = {
      ...process.env,
      PATH: f.bin,
      PI_CODING_AGENT_DIR: f.agentDir,
      DOWNLOAD_WITNESS: downloads,
      TEMP: f.root,
      TMP: f.root,
      FAKE_LOCK_HOLDER: String(holder.pid),
    };
    const result = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
      env, cwd: f.root, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr ?? "", /cleanup lock was busy or unreadable|without reclaiming/,
      "admission-time cleanup was deferred by the live holder");
    assert.equal(existsSync(join(cache, ".admission.lock")), false,
      "the settlement pass reclaimed the dead admission entry");
    assert.equal(nodeRoots(f).length, 5, `settlement retry converged the cache: ${nodeRoots(f).length}`);
    assert.ok(legacy.some((root) => !existsSync(root)), "seeded generations were reclaimed by the settlement pass");
    assert.equal(readFileSync(downloads, "utf8").split("download").length - 1, 1, "startup still reached the download");
  } finally {
    holder.kill("SIGKILL");
  }
  f.markAssertionsPassed();
});

test("native Windows deletes a populated Node generation and recovers a reused-pid marker", { skip: !isWindows, timeout: 120_000 }, (t) => {
  const f = makeEntrypointFixture(".node-large-generation-windows-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const outside = join(f.root, "outside-sentinel");
  writeFileSync(outside, "outside remains");
  // Native Windows has no hardlinks in this fixture; the populated generation and
  // the reused-pid marker are the substance of this case.
  const big = join(cache, "bootstrap.0-large");
  mkdirSync(big, { recursive: true });
  // One representative ~10k-entry generation for the native Windows walker.
  fillNodeGeneration(big, 10_000, 400);
  mkdirSync(join(big, "nested-cache"), { recursive: true });
  writeFileSync(join(big, "nested-cache", "sentinel"), "ordinary nested content");
  assert.ok(countTreeEntries(big) > 10_000, `the fixture holds a representative volume: ${countTreeEntries(big)}`);
  const reused = join(cache, "bootstrap.1-reused");
  mkdirSync(reused, { recursive: true });
  writeFileSync(join(reused, "content.txt"), "reclaimable");
  const marker = join(reused, ".producer-active");
  writeFileSync(marker, `${process.pid}\r\n`, { mode: 0o600 });
  const longAgo = new Date(Date.now() - 3_600_000);
  utimesSync(marker, longAgo, longAgo);
  // The cache is already OVERFULL before this launch creates anything: six
  // removable generations, so a single admission pass must reclaim the two
  // front-of-order candidates (the populated generation and the reused-pid one)
  // and only then create its own. The excess names sort after both of them, in
  // the same deterministic name order the producer uses, and each one carries real
  // content so a removal is genuine. Rotation of the random `bootstrap-<guid>`
  // generations that are already within the limit is deliberately NOT expected:
  // production applies no age or size policy, so eviction order alone decides.
  for (const name of ["bootstrap.9-small-1", "bootstrap.9-small-2", "bootstrap.9-small-3", "bootstrap.9-small-4"]) {
    mkdirSync(join(cache, name, "extracted"), { recursive: true });
    writeFileSync(join(cache, name, "extracted", "artifact.txt"), "disposable by location");
  }
  const downloads = join(f.root, "download-witness");
  const helper = join(f.root, "bootstrap.ps1");
  writeFileSync(helper, windowsFixtureHelperSource([PS_DOWNLOAD_STUB]), "utf8");
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env, PATH: f.bin, PI_CODING_AGENT_DIR: f.agentDir, DOWNLOAD_WITNESS: downloads, TEMP: f.root, TMP: f.root };
  let launches = 0;
  for (let launch = 0; launch < 4; launch += 1) {
    const result = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
      env, cwd: f.root, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stderr ?? "", /capacity exhausted/);
    launches += 1;
    if (!existsSync(big) && !existsSync(reused)) break;
  }
  assert.equal(launches, readFileSync(downloads, "utf8").split("download").length - 1,
    "every launch still reached the download: cleanup never refuses a launch");
  assert.equal(existsSync(reused), false, "a reused-pid marker never keeps its generation forever");
  assert.equal(existsSync(big), false, "the populated generation was actually deleted, not just counted");
  assert.equal(nodeRoots(f).length, 5, "the cache converges to its five-generation target");
  assert.equal(readdirSync(cache).filter((name) => name.startsWith("bootstrap-")).length, 1,
    "this launch still created its own fresh generation beside the four under-limit ones");
  assert.equal(readFileSync(outside, "utf8"), "outside remains", "outside bytes are never deleted");
  f.markAssertionsPassed();
});

test("native Windows deletes directory-heavy generations progressively and converges to five", { skip: !isWindows, timeout: 180_000 }, (t) => {
  const f = makeEntrypointFixture(".node-dir-heavy-windows-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const dirsOnly = join(cache, "bootstrap.0-dirs-only");
  for (let a = 0; a < 8; a += 1) {
    for (let b = 0; b < 8; b += 1) {
      for (let c = 0; c < 6; c += 1) mkdirSync(join(dirsOnly, `a${a}`, `b${b}`, `c${c}`), { recursive: true });
    }
  }
  const heavy = join(cache, "bootstrap.1-heavy");
  for (let index = 0; index < 400; index += 1) {
    const dir = join(heavy, `d${index % 20}`, `e${index}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "artifact.txt"), "disposable by location");
  }
  // Overfull before creation exactly like the populated case: the pass has to
  // reclaim the directory-only and directory-heavy generations, then create its
  // own; later launches keep reclaiming populated fresh generations as they are
  // evicted in deterministic name order.
  for (const name of ["bootstrap.9-small-1", "bootstrap.9-small-2", "bootstrap.9-small-3", "bootstrap.9-small-4"]) {
    mkdirSync(join(cache, name, "extracted"), { recursive: true });
    writeFileSync(join(cache, name, "extracted", "artifact.txt"), "disposable by location");
  }
  const downloads = join(f.root, "download-witness");
  const helper = join(f.root, "bootstrap.ps1");
  writeFileSync(helper, windowsFixtureHelperSource([PS_DOWNLOAD_STUB]), "utf8");
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env, PATH: f.bin, PI_CODING_AGENT_DIR: f.agentDir, DOWNLOAD_WITNESS: downloads, TEMP: f.root, TMP: f.root };
  const populated: string[] = [];
  for (let launch = 0; launch < 9; launch += 1) {
    const before = new Set(nodeRoots(f));
    const result = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
      env, cwd: f.root, encoding: "utf8", timeout: 120_000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stderr ?? "", /capacity exhausted/);
    for (const root of nodeRoots(f)) {
      if (before.has(root) || populated.includes(root)) continue;
      // Thousands of entries in every fresh generation on native Windows too, so
      // convergence cannot come from deleting empty or trivial placeholders.
      fillNodeGeneration(root, 2_000, 300);
      populated.push(root);
    }
  }
  assert.equal(existsSync(dirsOnly), false, "the directory-only generation is fully deleted, not collected forever");
  assert.equal(existsSync(heavy), false, "the directory-heavy generation is fully deleted");
  assert.equal(nodeRoots(f).length, 5, "the cache converges to its five-generation target");
  assert.ok(populated.some((root) => !existsSync(root)), "a populated fresh generation was actually reclaimed");
  assert.ok(readFileSync(downloads, "utf8").split("download").length - 1 >= 5, "every launch still reached the download");
  f.markAssertionsPassed();
});

// #385 coordination boundary (native Windows): ownership acquisition and
// destructive cache reclamation take one canonical per-agent entry. These cases
// substitute one real producer line (see the patching helpers above) so a host
// ownership record appears at a deterministic point in the real producer path.
// The substitutions themselves are guarded by the all-platform anchor test above;
// the executable cases run only in the native Windows CI job
// (session-host-entrypoints.test.js), never on a POSIX runner.
test("native Windows skips pruning when a session host appears during admission-lock recovery", { skip: !isWindows, timeout: 60_000 }, (t) => {
  const f = makeEntrypointFixture(".node-ownership-windows-recovery-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  mkdirSync(join(cache, ".admission.lock"), { recursive: true });
  const legacy: string[] = [];
  for (let i = 0; i < 5; i++) {
    const root = join(cache, `bootstrap.legacy-${i}`);
    mkdirSync(root, { recursive: true });
    legacy.push(root);
  }
  const ownership = join(f.agentDir, "session-host", "host-ownership.json");
  const lockWitness = join(f.root, "lock-witness");
  const { helper, downloads, powershell, env } = writeWindowsFixtureHelper(f, [PS_DOWNLOAD_STUB, PS_OWNERSHIP_RECORD_DURING_LOCK_RECOVERY, PS_LOCK_ACQUISITION_WITNESS]);
  const result = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
    env: { ...env, FAKE_OWNERSHIP_RECORD: ownership, LOCK_WITNESS: lockWitness }, cwd: f.root, encoding: "utf8", timeout: 20_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /a session host currently owns the agent directory/);
  assert.doesNotMatch(result.stderr, /capacity exhausted/);
  assert.doesNotMatch(result.stderr, /lock artifact could not be removed/,
    "the malformed directory shape was reclaimed instead of becoming a cleanup skip");
  assert.equal(readFileSync(ownership, "utf8").includes("fixture-owner"), true,
    "the ownership record appeared during recovery, so the recheck saw a real host");
  // These two assertions are what distinguish the OLD malformed directory from the
  // NEW fresh entry this producer creates after reclaiming it. A surviving directory
  // could never be opened with CreateNew, so the acquisition witness proves a fresh
  // regular entry was acquired; the entry's absence then proves this producer
  // released that exact fresh entry even though the ownership recheck skipped
  // pruning. Accepting only "absent" would also pass if the fresh entry had never
  // been acquired at all.
  assert.ok(existsSync(lockWitness), "the producer reached the admission entry-identity capture");
  assert.equal(readFileSync(lockWitness, "utf8"), "lock-acquired\n",
    "the producer acquired its own fresh admission entry exactly once, after the directory was reclaimed");
  assert.equal(existsSync(join(cache, ".admission.lock")), false,
    "the fresh entry this producer acquired is released even though pruning was skipped");
  for (const root of legacy) assert.ok(existsSync(root), "no generation was pruned after the ownership recheck");
  assert.equal(nodeRoots(f).length, 6, "the competing launch still created its own generation");
  assert.equal(readdirSync(cache).filter((name) => name.startsWith("bootstrap-")).length, 1,
    "exactly one fresh generation exists beside the five preserved legacy generations");
  assert.equal(readFileSync(downloads, "utf8").split("download").length - 1, 1, "startup reached the download");
  f.markAssertionsPassed();
});

// #385 canonical mutex, native Windows: CJS/TypeScript records must carry a real
// `win32:<StartTime>` birth identity (never a pid-only record), and a live pid with
// a mismatched birth identity must not block startup. These run only in the native
// Windows CI job.
const CJS_GENERATIONS = resolve("scripts/managed-generations.cjs");
const ROSTER_STORE = resolve("dist-test/src/session-host/roster-store.js");

function runNode(script: string, args: string[], fixture?: EntrypointFixture): { status: number | null; stdout: string; stderr: string } {
  const result = spawnFixtureLauncher(fixture, process.execPath, ["-e", script, ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("native Windows identity queries use a parameterized script block for one known pid", { skip: !isWindows, timeout: 60_000 }, async (t) => {
  const cjs = readFileSync(CJS_GENERATIONS, "utf8");
  const host = readFileSync(resolve("src/session-host/roster-store.ts"), "utf8");
  for (const [label, source] of [["CJS", cjs], ["TypeScript host", host]] as const) {
    assert.match(source, /& \{ param\(\[int\]\$OwnerPid\)/u,
      `${label}: the query is invoked as a parameterized script block`);
    assert.match(source, /Get-Process -Id \$OwnerPid/u,
      `${label}: the query uses its script-block parameter, not -Command positional text`);
    assert.doesNotMatch(source, /\[int\]\$args\[0\]/u,
      `${label}: the appended pid is never interpreted as -Command text`);
  }
  // The current pid resolves through the real query and round-trips.
  const script = [
    `const generations = require(${JSON.stringify(CJS_GENERATIONS)});`,
    `process.stdout.write(JSON.stringify({`,
    `  own: generations.coordinationInternals.ownOwnerIdentity(),`,
    `  again: generations.coordinationInternals.ownerStartIdentity(process.pid),`,
    `}));`,
    ``,
  ].join("\n");
  const result = runNode(script, []);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout.trim()) as { own: string; again: string };
  assert.match(parsed.own, /^win32:\d{4}-\d{2}-\d{2}T/u, "the current pid's identity resolves through the script block");
  assert.equal(parsed.again, parsed.own, "the same pid round-trips through the query");
  // A foreign live pid also resolves.
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const closed = new Promise<void>((resolve) => { holder.once("close", () => resolve()); });
  try {
    const foreignScript = [
      `const generations = require(${JSON.stringify(CJS_GENERATIONS)});`,
      `process.stdout.write(generations.coordinationInternals.ownerStartIdentity(Number(process.argv[1])));`,
      ``,
    ].join("\n");
    const foreign = runNode(foreignScript, [String(holder.pid)]).stdout.trim();
    assert.match(foreign, /^win32:\d{4}-\d{2}-\d{2}T/u, `a foreign live pid resolves: ${JSON.stringify(foreign)}`);
  } finally {
    assert.ok(await killProcessAndWait(holder, closed), "the Windows identity probe holder closed");
  }
});

test("native Windows stale recovery never reclaims a live replacement coordination record", { skip: !isWindows, timeout: 90_000 }, (t) => {
  const f = makeEntrypointFixture(".coord-replacement-windows-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  const stateDir = join(f.agentDir, "session-host");
  mkdirSync(stateDir, { recursive: true });
  const entry = join(stateDir, "host-coordination.lock");
  // A stale record (dead pid) that recovery judges stale.
  writeFileSync(entry, "999999999\nwin32:1999-01-01T00:00:00.0000000Z\n", "utf8");
  const legacy: string[] = [];
  for (let i = 0; i < 5; i++) {
    const root = join(cache, `bootstrap.legacy-${i}`);
    mkdirSync(root, { recursive: true });
    legacy.push(root);
  }
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  f.trackChild(holder);
  try {
    // The replacement appears exactly between the entry-identity capture and the
    // owner read: the window the ordering fix closes.
    const { helper, downloads, powershell, env } = writeWindowsFixtureHelper(f, [PS_DOWNLOAD_STUB, PS_COORDINATION_REPLACEMENT]);
    const result = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
      env: { ...env, FAKE_COORDINATION_REPLACEMENT: String(holder.pid) }, cwd: f.root, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stderr, /capacity exhausted/u);
    const record = readFileSync(entry, "utf8").split(/\r?\n/u);
    assert.equal(record[0]!.trim(), String(holder.pid), "the live replacement record survives, unclaimed");
    assert.match((record[1] ?? "").trim(), /^win32:\d{4}-\d{2}-\d{2}T/u,
      "the replacement keeps its own birth identity");
    assert.match(result.stderr, /host ownership coordination was unavailable|currently owns/u,
      `reclamation was skipped for the live replacement: ${result.stderr}`);
    for (const root of legacy) assert.ok(existsSync(root), "no generation was pruned beside the live replacement");
    assert.equal(nodeRoots(f).length, 6, "startup still created its own generation");
    assert.equal(readFileSync(downloads, "utf8").split("download").length - 1, 1, "startup reached the download");
  } finally {
    holder.kill("SIGKILL");
  }
  f.markAssertionsPassed();
});

test("native Windows coordination records from the CJS producer carry a win32 birth identity", { skip: !isWindows, timeout: 60_000 }, (t) => {
  const f = makeEntrypointFixture(".coord-identity-cjs-windows-");
  cleanupFixture(t, f);
  mkdirSync(join(f.agentDir, "session-host"), { recursive: true });
  const script = [
    `const fs = require("node:fs");`,
    `const path = require("node:path");`,
    `const generations = require(${JSON.stringify(CJS_GENERATIONS)});`,
    `const lease = generations.holdAgentDirectory(process.argv[1]);`,
    `if (!lease) { process.stdout.write("no-lease"); process.exit(2); }`,
    `const entry = path.join(process.argv[1], "session-host", generations.COORDINATION);`,
    `process.stdout.write(fs.readFileSync(entry, "utf8"));`,
    `lease.release();`,
    ``,
  ].join("\n");
  const result = runNode(script, [f.agentDir], f);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/u);
  assert.match(result.stdout, /^[1-9][0-9]*\r?\n/u, "the record's first line is the owning pid");
  assert.match(lines[1] ?? "", /^win32:\d{4}-\d{2}-\d{2}T/u,
    `the CJS record carries a real win32 birth identity, never a bare pid: ${JSON.stringify(lines[1])}`);
  assert.equal(existsSync(join(f.agentDir, "session-host", "host-coordination.lock")), false, "the lease released its own record");
  f.markAssertionsPassed();
});

test("native Windows coordination records from the TypeScript host carry a win32 birth identity", { skip: !isWindows, timeout: 60_000 }, (t) => {
  const f = makeEntrypointFixture(".coord-identity-host-windows-");
  cleanupFixture(t, f);
  const stateDir = join(f.agentDir, "session-host");
  mkdirSync(stateDir, { recursive: true });
  const script = [
    `const fs = require("node:fs");`,
    `const path = require("node:path");`,
    `const store = require(${JSON.stringify(ROSTER_STORE)});`,
    `const published = store.publishHostCoordinationRecord(process.argv[1]);`,
    `const entry = path.join(process.argv[1], store.HOST_COORDINATION_FILENAME);`,
    `process.stdout.write(String(published) + "\\n" + (fs.existsSync(entry) ? fs.readFileSync(entry, "utf8") : ""));`,
    ``,
  ].join("\n");
  const result = runNode(script, [stateDir], f);
  assert.equal(result.status, 0, result.stderr);
  const [publishedLine, pidLine, identityLine] = result.stdout.trim().split(/\r?\n/u);
  assert.equal(publishedLine!.trim(), "true", "the host publishes the coordination record");
  assert.match(pidLine ?? "", /^[1-9][0-9]*$/u, "the record's first line is the owning pid");
  assert.match(identityLine ?? "", /^win32:\d{4}-\d{2}-\d{2}T/u,
    `the TypeScript record carries a real win32 birth identity, never a bare pid: ${JSON.stringify(identityLine)}`);
  f.markAssertionsPassed();
});

test("native Windows reused-pid coordination metadata never blocks startup", { skip: !isWindows, timeout: 90_000 }, (t) => {
  const f = makeEntrypointFixture(".coord-reused-pid-windows-");
  cleanupFixture(t, f);
  const stateDir = join(f.agentDir, "session-host");
  mkdirSync(stateDir, { recursive: true });
  const entry = join(stateDir, "host-coordination.lock");
  // A live process whose record names a birth identity that is not its own is the
  // reused-pid case: it must be reclaimed promptly, not honored forever.
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  f.trackChild(holder);
  try {
    const script = [
      `const store = require(${JSON.stringify(ROSTER_STORE)});`,
      `const started = Date.now();`,
      `const opened = store.openHostState({ agentDir: process.argv[1], hostId: "reused-pid" });`,
      `process.stdout.write(JSON.stringify({ status: opened.status, elapsed: Date.now() - started }) + "\\n");`,
      `if (opened.status === "opened") opened.state.release();`,
      ``,
    ].join("\n");
    // Correct-birth control: the same live pid with its real identity is honored.
    const identityScript = [
      `const generations = require(${JSON.stringify(CJS_GENERATIONS)});`,
      `process.stdout.write(generations.coordinationInternals.ownerStartIdentity(Number(process.argv[1])));`,
      ``,
    ].join("\n");
    const identity = runNode(identityScript, [String(holder.pid)], f).stdout.trim();
    assert.match(identity, /^win32:\d{4}-\d{2}-\d{2}T/u,
      `the CJS query yields the live pid's real birth identity: ${JSON.stringify(identity)}`);
    writeFileSync(entry, `${holder.pid}\nwin32:1999-01-01T00:00:00.0000000Z\n`, "utf8");
    const mismatched = runNode(script, [f.agentDir], f);
    assert.equal(mismatched.status, 0, mismatched.stderr);
    const mismatchedResult = JSON.parse(mismatched.stdout.trim()) as { status: string; elapsed: number };
    assert.equal(mismatchedResult.status, "opened", "a reused pid with a wrong birth identity never gates ownership");
    assert.ok(mismatchedResult.elapsed < 10_000, `the stale record was reclaimed promptly (${mismatchedResult.elapsed}ms)`);
    assert.equal(existsSync(entry), false, "the stale record itself is gone");
    // The same live pid with its real birth identity is a current holder: the
    // producer admission then leaves the cache untouched instead of reclaiming,
    // while still creating its own generation. Real excess generations with real
    // bytes and entry counts make that proof non-vacuous: a skipped cleanup has
    // something real to leave alone.
    writeFileSync(entry, `${holder.pid}\n${identity}\n`, "utf8");
    const cache = nodeCache(f);
    mkdirSync(cache, { recursive: true });
    const survivors: Array<{ root: string; artifact: string; entries: number; bytes: string }> = [];
    for (let index = 0; index < 6; index += 1) {
      const root = join(cache, `bootstrap.0-survivor-${index}`);
      mkdirSync(join(root, "extracted"), { recursive: true });
      const artifact = join(root, "extracted", "artifact.txt");
      const bytes = `survivor generation ${index} payload`;
      writeFileSync(artifact, bytes, "utf8");
      survivors.push({ root, artifact, entries: countTreeEntries(root), bytes });
    }
    const admitScript = [
      `const fs = require("node:fs");`,
      `const path = require("node:path");`,
      `const generations = require(${JSON.stringify(CJS_GENERATIONS)});`,
      `const warnings = [];`,
      `const cache = path.join(process.argv[1], ".pi-review-gate", "node");`,
      `const stage = generations.admit(cache, () => ({ root: fs.mkdtempSync(path.join(cache, "bootstrap.")) }), { warn: (warning) => warnings.push(warning) });`,
      `const created = stage.root;`,
      `stage.generation.release();`,
      `process.stdout.write(JSON.stringify({ warnings, created }) + "\\n");`,
      ``,
    ].join("\n");
    const honored = runNode(admitScript, [f.agentDir], f);
    assert.equal(honored.status, 0, honored.stderr);
    const honoredResult = JSON.parse(honored.stdout.trim()) as { warnings: string[]; created: string };
    assert.ok(honoredResult.warnings.some((warning) => warning.includes("host ownership coordination")),
      `the current holder is honored on Windows too: ${honoredResult.warnings.join(" | ")}`);
    for (const survivor of survivors) {
      assert.ok(existsSync(survivor.root), `a generation of the honored holder survives cleanup: ${survivor.root}`);
      assert.equal(readFileSync(survivor.artifact, "utf8"), survivor.bytes, "survivor bytes are untouched");
      assert.equal(countTreeEntries(survivor.root), survivor.entries, "no entry inside a survivor generation was deleted");
    }
    assert.equal(dirname(resolve(honoredResult.created)), resolve(cache),
      "the fresh generation is created inside the cache while cleanup stays away");
    assert.ok(existsSync(honoredResult.created), "startup still created its own generation");
    assert.equal(nodeRoots(f).length, 7, "six untouched generations plus this launch's own");
  } finally {
    holder.kill("SIGKILL");
  }
  f.markAssertionsPassed();
});

test("native Windows stops reclamation at the boundary when a session host appears mid-cleanup", { skip: !isWindows, timeout: 60_000 }, (t) => {
  const f = makeEntrypointFixture(".node-ownership-windows-boundary-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  const legacy: string[] = [];
  for (let i = 0; i < 7; i++) {
    const root = join(cache, `bootstrap.legacy-${i}`);
    mkdirSync(root, { recursive: true });
    legacy.push(root);
  }
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "sentinel"), "outside");
  symlinkSync(outside, join(legacy[0]!, "junction"), "junction");
  const trigger = join(f.agentDir, "session-host", "host-ownership.json");
  const { helper, downloads, powershell, env } = writeWindowsFixtureHelper(f, [PS_DOWNLOAD_STUB, PS_OWNERSHIP_RECORD_AT_REMOVAL]);
  const result = spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
    env: { ...env, FAKE_OWNERSHIP_TRIGGER: trigger, FAKE_OWNERSHIP_NAME: "bootstrap.legacy-1" }, cwd: f.root, encoding: "utf8", timeout: 20_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /acquired the agent directory during cleanup/);
  assert.equal(existsSync(legacy[0]!), false, "the generation already authorized was reclaimed without entering its junction");
  assert.equal(existsSync(legacy[1]!), false, "the generation whose identity triggered ownership was reclaimed");
  for (const root of legacy.slice(2)) assert.ok(existsSync(root), "the remaining generations survive the boundary stop");
  assert.deepEqual(readdirSync(outside), ["sentinel"], "nothing outside the cache is touched");
  assert.equal(readFileSync(downloads, "utf8").split("download").length - 1, 1, "startup reached the download");
  f.markAssertionsPassed();
});

test("native Windows fences outside junction markers, prunes malformed markers, and keeps live owners", { skip: !isWindows, timeout: 90_000 }, (t) => {
  const f = makeEntrypointFixture(".node-outside-marker-windows-");
  cleanupFixture(t, f);
  const cache = join(f.agentDir, ".pi-review-gate", "node");
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  const outsideMarker = join(outside, ".producer-active");
  writeFileSync(outsideMarker, "999999999\n", { mode: 0o600 });
  const before = readFileSync(outsideMarker);
  const link = join(cache, "bootstrap.0-link");
  mkdirSync(cache, { recursive: true });
  symlinkSync(outside, link, "junction");
  const dirMarker = join(cache, "bootstrap.1-dir-marker");
  mkdirSync(join(dirMarker, ".producer-active"), { recursive: true });
  const liveOwner = join(cache, "bootstrap.2-live-owner");
  mkdirSync(liveOwner, { recursive: true });
  writeFileSync(join(liveOwner, ".producer-active"), `${process.pid}\n`);
  for (let i = 0; i < 6; i++) mkdirSync(join(cache, `bootstrap.3-filler-${i}`), { recursive: true });
  const downloads = join(f.root, "download-witness");
  const helper = join(f.root, "bootstrap.ps1");
  writeFileSync(helper, windowsFixtureHelperSource([PS_DOWNLOAD_STUB]), "utf8");
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env, PATH: f.bin, PI_CODING_AGENT_DIR: f.agentDir, DOWNLOAD_WITNESS: downloads, TEMP: f.root, TMP: f.root };
  const run = () => spawnFixtureLauncher(f, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "--help"], {
    env, cwd: f.root, encoding: "utf8", timeout: 20_000,
  });
  for (let attempt = 0; attempt < 8 && (existsSync(link) || existsSync(dirMarker)); attempt++) {
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.equal(readFileSync(outsideMarker).equals(before), true, "the outside marker is byte-identical after cleanup");
  }
  assert.equal(existsSync(link), false, "the junction itself is removed, never traversed");
  assert.equal(existsSync(dirMarker), false, "a directory-shaped marker does not pin its generation");
  assert.ok(existsSync(liveOwner), "a valid live-owner marker continues to protect its generation");
  assert.ok(nodeRoots(f).length <= 5, "the cache converged to the five-generation target");
  f.markAssertionsPassed();
});

test(".cmd delegates arguments to the PowerShell Node bootstrap after fail-closed capability isolation", async () => {
  const source = readFileSync(cmdPath, "utf8");
  assert.ok(source.includes("\r\n"), "the batch file must keep CRLF line endings");
  assert.match(source, /if defined PI_REVIEW_GATE_RUNTIME_ROLE \(\s*\r?\n\s*echo pi-review-sessions: unsupported role context/);
  assert.match(source, /if defined PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG \(/);
  assert.match(source, /set "PI_REVIEW_GATE_SESSION_HOST_BOOTSTRAP="/m);
  assert.match(source, /set "PI_REVIEW_GATE_SESSION_HOST_NODE_OPTIONS_RESTORE="/m);
  assert.match(source, /DisableDelayedExpansion/);
  assert.match(source, /WindowsPowerShell\\v1\.0\\powershell\.exe/);
  assert.match(source, /-File "%~dp0pi-review-sessions-node\.ps1" %\*/);
  assert.match(source, /^exit \/b %ERRORLEVEL%$/m);
  assert.doesNotMatch(source, /node -e|where node|call pi|goto /);

  const helper = readFileSync(psPath, "utf8");
  assert.match(helper, /if \(-not \[string\]::IsNullOrEmpty\(\$env:PI_REVIEW_GATE_RUNTIME_ROLE\)\)/);
  assert.match(helper, /\$env:PI_REVIEW_GATE_SESSION_HOST_BOOTSTRAP = \$null/);
  assert.match(helper, /Get-Command -Name 'node\.exe'/);
  assert.match(helper, /https:\/\/nodejs\.org\/dist\/v22\.23\.5\/' \+ \$NodeArchive/);
  assert.match(helper, /AllowAutoRedirect = \$false/);
  assert.match(helper, /CreateNew/);
  assert.match(helper, /Get-Sha256 \$archivePath[\s\S]*?if \(\$actualSha256 -cne \$NodeSha256\)[\s\S]*?Expand-VerifiedZip/);
  assert.match(helper, /^  \$FallbackNodeExecutable = \$nodeExe$/m);
  assert.match(helper, /^\s*Start-SessionCjs \$FallbackNodeExecutable \$FallbackNodeDirectory \$CjsArguments$/m);
  assert.doesNotMatch(helper, /https?:\/\/(?!nodejs\.org)/);
});

test("Windows PowerShell bootstrap preserves literal directory, ZIP layout, and argv contracts", async () => {
  const helper = readFileSync(psPath, "utf8");
  assert.match(helper, /function New-LiteralDirectory\(\[string\]\$Path\)[\s\S]*?New-Item -ItemType Directory -Path \$Path -ErrorAction Stop/);
  assert.doesNotMatch(helper, /WildcardPattern\]::Escape/);
  assert.doesNotMatch(helper, /^\s*New-Item[^\r\n]*-LiteralPath/m);
  assert.doesNotMatch(helper, /New-Item[^\r\n]*-Force/);
  assert.match(helper, /function New-ExclusiveDirectory\([\s\S]*?New-Item fails for an existing path[\s\S]*?New-LiteralDirectory \$Path/);

  assert.match(helper, /\$nodeExe = Join-Path \$nodeRoot 'node\.exe'/);
  assert.match(helper, /\$npmCommand = Join-Path \$nodeRoot 'npm\.cmd'/);
  assert.match(helper, /\$npmRoot = Join-Path \$nodeRoot 'node_modules\\npm'/);
  assert.match(helper, /\$npmCli = Join-Path \$npmRoot 'bin\\npm-cli\.js'/);
  assert.doesNotMatch(helper, /Assert-OrdinaryDirectory \(Join-Path \$nodeRoot 'bin'\)/);

  assert.match(helper, /function ConvertTo-WindowsNativeArgument[\s\S]*?2 \* \$backslashes \+ 1[\s\S]*?2 \* \$backslashes/);
  assert.match(helper, /\$nativeArguments = @\(\$CjsEntry\) \+ @\(\$Arguments\)/);
  assert.match(helper, /\$startInfo\.Arguments = \[string\]::Join\(' ', \[string\[\]\]\$encodedArguments\)/);
  assert.match(helper, /\$startInfo\.UseShellExecute = \$false/);
  assert.match(helper, /\$startInfo\.WorkingDirectory = \[Environment\]::CurrentDirectory/);
  assert.match(helper, /\$startInfo\.RedirectStandardInput = \$false[\s\S]*?\$startInfo\.RedirectStandardOutput = \$false[\s\S]*?\$startInfo\.RedirectStandardError = \$false/);
  assert.match(helper, /\$process\.WaitForExit\(\)[\s\S]*?\$status = \$process\.ExitCode/);
  assert.doesNotMatch(helper, /& \$Executable \$CjsEntry @Arguments|Start-Process/);
});

test("native Windows Test-NodeFloor from the real helper source enforces per-line minimums (issue 489)", { skip: isWindows ? false : "native Windows PowerShell" }, () => {
  const source = readFileSync(psPath, "utf8");
  const floors = /^\$NodeLineFloors = .*$/mu.exec(source)?.[0];
  assert.ok(floors, "the helper declares its per-line floor table");
  const start = source.indexOf("function Test-NodeFloor(");
  const end = /\r?\n\}\r?\n/u.exec(source.slice(start));
  assert.ok(start >= 0 && end, "the helper defines Test-NodeFloor");
  const testNodeFloor = source.slice(start, start + end.index + end[0].length);
  const versions = NODE_SECURITY_FLOOR_CASES.map((entry) => `'v${entry.version}'`).join(", ");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    floors,
    testNodeFloor,
    `foreach ($candidate in @(${versions}, 'v22.23.5.1', '22.23.5')) { [Console]::Out.WriteLine($candidate + '=' + [string](Test-NodeFloor $candidate)) }`,
  ].join("\n");
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const verdicts = new Map(result.stdout.trim().split(/\r?\n/u).map((line) => {
    const [version, verdict] = line.split("=");
    return [version!, verdict] as const;
  }));
  for (const entry of NODE_SECURITY_FLOOR_CASES) {
    assert.equal(verdicts.get(`v${entry.version}`), entry.launcher ? "True" : "False", `${entry.version}: ${entry.why}`);
  }
  assert.equal(verdicts.get("v22.23.5.1"), "False", "a malformed version is refused");
  assert.equal(verdicts.get("22.23.5"), "False", "Node's own v-prefixed --version shape is required");
});

test("bootstrap source pins every official platform artifact and bounds download/extraction", async () => {
  const posix = readFileSync(shPath, "utf8");
  const windows = readFileSync(psPath, "utf8");
  for (const digest of Object.values(POSIX_PINS)) {
    assert.ok(posix.includes(digest), `POSIX source includes fixed pin ${digest}`);
  }
  const windowsArtifacts = [
    ["node-v22.23.5-win-arm64.zip", "c1856817f611738c77534efbff8a5a17990593eab24046bc8d2c23a77a160d13"],
    ["node-v22.23.5-win-x64.zip", "4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3"],
    ["node-v22.23.5-win-x86.zip", "9c01245683c87e3f81eedfbad82c1665611749627cd1b0b5a42921db9361b4a6"],
  ];
  for (const [artifact, digest] of windowsArtifacts) {
    assert.ok(windows.includes(artifact), `Windows source selects ${artifact}`);
    assert.ok(windows.includes(digest), `Windows source includes fixed pin ${digest}`);
  }
  assert.match(posix, /--max-time 180/);
  assert.match(posix, /--max-filesize 268435456/);
  assert.match(posix, /--no-same-owner --no-same-permissions/);
  assert.match(windows, /180000/);
  assert.match(windows, /268435456/);
  assert.match(windows, /1073741824/);
  assert.doesNotMatch(posix, /PI_REVIEW_GATE_.*(?:FORCE|SKIP|UNVERIFIED)/);
  assert.doesNotMatch(windows, /PI_REVIEW_GATE_.*(?:FORCE|SKIP|UNVERIFIED)/);
});

if (isWindows) {
  // The native cached-runtime branch must publish its consumer record inside the
  // DIRECT-CHILD generation under the canonical per-agent coordination entry,
  // and must never fall back to admission-lock best effort.
  test("native Windows cached bootstrap wires consumer protection to the generation and coordination entry", () => {
    const source = readFileSync(psPath, "utf8");
    const start = source.indexOf("function Protect-CachedFallbackRuntime");
    assert.ok(start >= 0);
    const end = source.indexOf("\nfunction ", start + 10);
    const protection = source.slice(start, end > 0 ? end : undefined);
    assert.match(protection, /\$coordination = Enter-NodeCoordination \$AgentDirectory/u);
    assert.doesNotMatch(protection, /Enter-NodeAdmissionLock/u,
      "consumer publication requires the coordination entry, not admission-lock best effort");
    assert.match(protection, /Join-Path \(Join-Path \(Join-Path \$GenerationRoot 'extracted'\) \('node-v22\.23\.5-' \+ \$NodePlatform\)\) 'node\.exe'/u,
      "the executable is checked at its nested location inside the generation");
    assert.match(source, /Protect-CachedFallbackRuntime \$cacheRoot \(Join-Path \$cacheRoot \$currentRuntime\.Generation\) \$agentDirectory/u,
      "the direct-child generation, not the extracted distribution, receives the record");
    assert.match(source, /Cached Node coordination was unavailable/u,
      "contention stops the launch safely instead of using unprotected code");
    // Ancestor fencing and pointer exclusion (review pass 4).
    const cachedStart = source.indexOf("function Test-CurrentFallbackRuntime");
    const cachedEnd = source.indexOf("\nfunction ", cachedStart + 10);
    const cached = source.slice(cachedStart, cachedEnd > 0 ? cachedEnd : undefined);
    assert.match(cached, /foreach \(\$directory in @\(/u, "the cached validator fences fixed ancestors");
    assert.match(cached, /NodeGeneration|node_modules.*npm.*bin/su);
    assert.match(source, /\$entryName -ceq '\.admission\.lock' -or \$entryName -ceq 'current-node\.txt'/u,
      "the readiness pointer is excluded from cleanup counting");
    assert.match(source, /\$name -ceq '\.admission\.lock' -or \$name -ceq 'current-node\.txt'/u,
      "the readiness pointer is excluded from cleanup deletion");
    assert.match(source, /\$settleKeep = \$keepPath/u,
      "a failed preparation preserves the marked generation during settlement");
  });
}

test(".consumer-* records protect one generation per live cached-runtime consumer", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-consumer-leases-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  const generation = join(cache, "bootstrap.0-shared");
  mkdirSync(generation, { recursive: true });
  writeFileSync(join(generation, "extracted.bin"), "runtime");
  // One live consumer (the harness process) and one dead owner record.
  // `node_owner_current` compares the recorded birth with the real birth, so the
  // live record uses the harness's own targeted identity.
  const deadPid = 2 ** 22 + 11;
  const result = runProducerHarness(f, [
    `printf '%s\\n%s\\n' "$$" "$(node_owner_identity "$$")" > "$NODE_CACHE_ROOT/bootstrap.0-shared/.consumer-$$-c"`,
    `printf '%s\\n%s\\n' ${deadPid} "dead-birth" > "$NODE_CACHE_ROOT/bootstrap.0-shared/.consumer-${deadPid}-b"`,
    `if node_generation_active "$NODE_CACHE_ROOT/bootstrap.0-shared"; then echo ACTIVE; else echo INACTIVE; fi`,
    `rm -f "$NODE_CACHE_ROOT/bootstrap.0-shared/.consumer-$$-c" "$NODE_CACHE_ROOT/bootstrap.0-shared/.consumer-${deadPid}-b"`,
    `if node_generation_active "$NODE_CACHE_ROOT/bootstrap.0-shared"; then echo STILL_ACTIVE; else echo INACTIVE; fi`,
    `ls -a "$NODE_CACHE_ROOT/bootstrap.0-shared" | sort`,
    "",
  ].join("\n"));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n")[0], "ACTIVE", "a live per-consumer record protects the generation");
  assert.equal(result.stdout.split("\n")[1], "INACTIVE", "the stale consumer record is removed once its owner is gone");
  assert.equal(existsSync(generation), true, "the generation itself is only reclaimed by a cleanup pass");
});

test(".sh replaces a stale completed-runtime marker after one installation", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-stale-marker-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  const env = { PI_CODING_AGENT_DIR: f.agentDir };
  const marker = join(cache, "current-node.txt");
  for (const stale of [
    "not a record at all\n",
    `schema=1\nversion=${NODE_PIN}\nplatform=linux-x64\narchive=node-v${NODE_PIN}-linux-x64.tar.gz\nsha256=deadbeef\ngeneration=bootstrap.gone\nnode_identity=1:1\n`,
    `schema=1\nversion=99.0.0\nplatform=linux-x64\narchive=node-v${NODE_PIN}-linux-x64.tar.gz\nsha256=${POSIX_PINS["linux-x64"]}\ngeneration=bootstrap.gone\nnode_identity=1:1\n`,
  ]) {
    const extractionsBefore = recordedPhases(f).filter((phase) => phase === "tar-extract").length;
    writeFileSync(marker, stale, "utf8");
    const first = runSh(f, ["--help"], env);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(recordedPhases(f).filter((phase) => phase === "tar-extract").length, extractionsBefore + 1,
      "the stale record forces exactly one installation");
    assert.match(readFileSync(marker, "utf8"), /^version=22\.23\.5$/mu, "the completed record is published");
    const second = runSh(f, ["--help"], env, { reuseCompletedRuntime: true });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(recordedPhases(f).filter((phase) => phase === "tar-extract").length, extractionsBefore + 1,
      "the replaced record is reused on the next launch");
    // Reset for the next stale shape.
    rmSync(marker, { force: true });
    rmSync(join(cache), { recursive: true, force: true });
    mkdirSync(cache, { recursive: true });
  }
});

test(".sh cached Node start requires the coordination entry and never installs redundantly", { skip: isWindows }, async (t) => {
  const f = makeEntrypointFixture(".node-cached-coordination-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const env = { PI_CODING_AGENT_DIR: f.agentDir };
  const installed = runSh(f, ["--help"], env);
  assert.equal(installed.status, 0, installed.stderr);
  const extractions = recordedPhases(f).filter((phase) => phase === "tar-extract").length;
  assert.equal(extractions, 1);
  // A live holder of the canonical per-agent coordination entry (the same entry
  // every destructive Node pass holds across deletion).
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
  const holderClosed = f.trackChild(holder);
  await new Promise<void>((resolve, reject) => {
    holder.once("spawn", () => resolve());
    holder.once("error", reject);
  });
  mkdirSync(join(f.agentDir, "session-host"), { recursive: true });
  const write = runProducerHarness(
    f,
    `printf '%s\\n%s\\n' ${holder.pid} "$(node_owner_identity ${holder.pid})" > "$AGENT_DIR/session-host/host-coordination.lock"`,
  );
  assert.equal(write.status, 0, write.stderr);
  const blocked = runSh(f, ["--help"], env, { reuseCompletedRuntime: true });
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stderr, /cached Node coordination was unavailable/u,
    "the cached start fails safely instead of using unprotected code");
  assert.equal(recordedPhases(f).filter((phase) => phase === "tar-extract").length, extractions,
    "it never performs a redundant installation");
  holder.kill("SIGKILL");
  await waitForProcessClose(holderClosed);
  const reused = runSh(f, ["--help"], env, { reuseCompletedRuntime: true });
  assert.equal(reused.status, 0, reused.stderr);
  assert.equal(recordedPhases(f).filter((phase) => phase === "tar-extract").length, extractions,
    "after the holder is gone the completed runtime is reused without extraction");
});

test(".sh replaces a wrong-pin marker that still references an existing runtime", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-wrong-pin-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const env = { PI_CODING_AGENT_DIR: f.agentDir };
  const installed = runSh(f, ["--help"], env);
  assert.equal(installed.status, 0, installed.stderr);
  const marker = join(nodeCache(f), "current-node.txt");
  const original = readFileSync(marker, "utf8");
  writeFileSync(marker, original.replace(/^sha256=.*$/mu, `sha256=${"0".repeat(64)}`), "utf8");
  const replaced = runSh(f, ["--help"], env, { reuseCompletedRuntime: true });
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.equal(recordedPhases(f).filter((phase) => phase === "tar-extract").length, 2,
    "a wrong-pin record forces exactly one installation even though its runtime exists");
  assert.doesNotMatch(readFileSync(marker, "utf8"), /^sha256=0{64}$/mu, "the stale pin is replaced");
  const reused = runSh(f, ["--help"], env, { reuseCompletedRuntime: true });
  assert.equal(reused.status, 0, reused.stderr);
  assert.equal(recordedPhases(f).filter((phase) => phase === "tar-extract").length, 2,
    "the replaced record is reused on the next launch");

  // A completed record naming the superseded pre-489 pin (version, archive, and
  // digest) for an existing generation is never reused as the patched runtime.
  const current = readFileSync(marker, "utf8");
  writeFileSync(marker, current
    .replace(/^version=.*$/mu, `version=${LEGACY_LINUX_X64_PIN.version}`)
    .replace(/^archive=.*$/mu, `archive=node-v${LEGACY_LINUX_X64_PIN.version}-linux-x64.tar.gz`)
    .replace(/^sha256=.*$/mu, `sha256=${LEGACY_LINUX_X64_PIN.sha256}`), "utf8");
  const upgraded = runSh(f, ["--help"], env, { reuseCompletedRuntime: true });
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.equal(recordedPhases(f).filter((phase) => phase === "tar-extract").length, 3,
    "a legacy-pin record forces exactly one patched installation");
  const published = readFileSync(marker, "utf8");
  assert.match(published, /^version=22\.23\.5$/mu);
  assert.match(published, /^archive=node-v22\.23\.5-linux-x64\.tar\.gz$/mu);
  assert.match(published, new RegExp(`^sha256=${POSIX_PINS["linux-x64"]}$`, "mu"));
  assert.equal(readFileSync(f.curlLog, "utf8").trim(), expectedArchiveFor("linux-x64"),
    "the replacement installation requests the patched official archive");
});

// ---------------------------------------------------------------------------
// Which cached generation is ACTIVE? The published `current-node.txt` record is
// the only authoritative pointer (scripts/pi-review-sessions.sh
// `current_runtime_generation`). Bootstrap generation names come from
// `mktemp bootstrap.XXXXXXXX` randomness (scripts/node-generations.sh), so
// lexical order, mtimes, and readdir order carry no creation or validity
// meaning: a test that guesses can mutate a generation the product already
// rejected while the runtime the product actually executes stays valid, and a
// security expectation about the active runtime silently measures nothing.
// ---------------------------------------------------------------------------

/** `dev:ino` identity in the same format the POSIX producer records with `stat`. */
function pathIdentity(path: string): string {
  const stat = lstatSync(path);
  return `${stat.dev}:${stat.ino}`;
}

function isRealDirectory(path: string): boolean {
  if (!existsSync(path)) return false;
  const stat = lstatSync(path);
  return stat.isDirectory() && !stat.isSymbolicLink();
}

/** `key=value` parsing matching `runtime_marker_value` (first value per key wins). */
function runtimeMarkerRecord(marker: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of readFileSync(marker, "utf8").split("\n")) {
    const split = line.indexOf("=");
    if (split < 1) continue;
    const key = line.slice(0, split);
    if (!values.has(key)) values.set(key, line.slice(split + 1));
  }
  return values;
}

function nodeRuntimeRecord(generation: string, nodeIdentity: string): string {
  return [
    "schema=1",
    `version=${NODE_PIN}`,
    "platform=linux-x64",
    `archive=node-v${NODE_PIN}-linux-x64.tar.gz`,
    `sha256=${POSIX_PINS["linux-x64"]}`,
    `generation=${generation}`,
    `node_identity=${nodeIdentity}`,
    "",
  ].join("\n");
}

interface ActiveNodeGeneration {
  generation: string;
  dir: string;
  nodeRoot: string;
  nodeBin: string;
  nodeIdentity: string;
}

/**
 * The generation the product actually published as the current cached runtime:
 * the `generation=` record of `current-node.txt`, validated the way
 * `current_runtime_generation` validates it — the source-pinned artifact, a
 * direct bootstrap-shaped child of this fixture's own cache, real non-link fixed
 * ancestors, and the recorded Node identity. Fails closed: a missing, malformed,
 * wrong-pin, foreign, or identity-mismatched record throws instead of degrading
 * to any order-based guess.
 */
function activeNodeGeneration(fixture: EntrypointFixture): ActiveNodeGeneration {
  const cache = nodeCache(fixture);
  const marker = join(cache, "current-node.txt");
  assert.ok(existsSync(marker) && !lstatSync(marker).isSymbolicLink() && lstatSync(marker).isFile(),
    "the completed-runtime record must be a regular file in this fixture's cache");
  const record = runtimeMarkerRecord(marker);
  const version = record.get("version") ?? "";
  const platform = record.get("platform") ?? "";
  const archive = record.get("archive") ?? "";
  assert.equal(version, NODE_PIN, "the record names the source-pinned Node version");
  assert.equal(archive, `node-v${version}-${platform}.tar.gz`, "the record names the pinned archive for its platform");
  assert.equal(record.get("sha256") ?? "", POSIX_PINS[platform], "the record carries the source-pinned digest for that platform");
  const generation = record.get("generation") ?? "";
  assert.match(generation, /^bootstrap[-.][A-Za-z0-9-]+$/u,
    "the record names a direct bootstrap-shaped generation and can never point outside the cache");
  const dir = join(cache, generation);
  assert.ok(isRealDirectory(dir), `the marked generation ${generation} is a real directory in this fixture's cache`);
  const nodeRoot = join(dir, "extracted", `node-v${version}-${platform}`);
  for (const ancestor of [join(dir, "extracted"), nodeRoot, join(nodeRoot, "bin"), join(nodeRoot, "lib"),
    join(nodeRoot, "lib", "node_modules"), join(nodeRoot, "lib", "node_modules", "npm"),
    join(nodeRoot, "lib", "node_modules", "npm", "bin")]) {
    assert.ok(isRealDirectory(ancestor), `${ancestor} is a real directory of the active generation`);
  }
  const nodeBin = join(nodeRoot, "bin", "node");
  assert.ok(existsSync(nodeBin) && !lstatSync(nodeBin).isSymbolicLink() && lstatSync(nodeBin).isFile(),
    "the active Node entry is a regular file");
  const nodeIdentity = record.get("node_identity") ?? "";
  assert.ok(nodeIdentity !== "", "the record carries the published Node identity");
  assert.equal(pathIdentity(nodeBin), nodeIdentity, "the generation's Node identity matches the published record");
  return { generation, dir, nodeRoot, nodeBin, nodeIdentity };
}

/** One controlled generation laid out exactly as the producer publishes one. */
function seedNodeRuntimeGeneration(root: string, content: string): void {
  const nodeRoot = join(root, "extracted", `node-v${NODE_PIN}-linux-x64`);
  mkdirSync(join(nodeRoot, "bin"), { recursive: true });
  mkdirSync(join(nodeRoot, "lib", "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(join(nodeRoot, "bin", "node"), `#!/bin/sh\n${content}\n`, "utf8");
  chmodSync(join(nodeRoot, "bin", "node"), 0o700);
  writeFileSync(join(nodeRoot, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "#!/bin/sh\n", "utf8");
}

test("the active cached runtime is the published record's generation, not the last name in order", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-active-generation-record-");
  cleanupFixture(t, f);
  const cache = nodeCache(f);
  mkdirSync(cache, { recursive: true });
  // Two controlled generations whose lexical order contradicts the published
  // record: the active one sorts FIRST, the stale one sorts LAST.
  const activeDir = join(cache, "bootstrap.aaa-active");
  const staleDir = join(cache, "bootstrap.zzz-stale");
  seedNodeRuntimeGeneration(activeDir, "active runtime");
  seedNodeRuntimeGeneration(staleDir, "stale runtime");
  const marker = join(cache, "current-node.txt");
  const activeIdentity = pathIdentity(join(activeDir, "extracted", `node-v${NODE_PIN}-linux-x64`, "bin", "node"));
  const staleIdentity = pathIdentity(join(staleDir, "extracted", `node-v${NODE_PIN}-linux-x64`, "bin", "node"));
  writeFileSync(marker, nodeRuntimeRecord("bootstrap.aaa-active", activeIdentity), "utf8");

  const active = activeNodeGeneration(f);
  assert.equal(active.generation, "bootstrap.aaa-active", "the selection follows the published record");
  assert.equal(active.dir, activeDir);
  assert.equal(active.nodeIdentity, activeIdentity);

  // Deterministic regression control: the former "sort the generation names and
  // take the last" choice lands on the stale generation, whose recorded identity
  // differs from the published runtime. Aliasing that directory leaves the
  // product's actual runtime untouched, so an alias-rejection launch would reuse
  // it and never perform the expected installation.
  const lexicalLast = readdirSync(cache).filter((name) => name.startsWith("bootstrap.")).sort().at(-1);
  assert.equal(lexicalLast, "bootstrap.zzz-stale", "name order contradicts the published record by construction");
  assert.notEqual(lexicalLast, active.generation, "the former lexical-last choice is not the active generation");
  assert.notEqual(staleIdentity, activeIdentity, "the generations are distinguishable by recorded identity, so the wrong target cannot pass as the published runtime");

  // An unusable record fails the selection closed; it never degrades to an
  // order-based guess (which would silently return the lexical-last generation).
  for (const [label, record] of [
    ["a malformed record", "not a record at all\n"],
    ["a record without a generation key", `schema=1\nversion=${NODE_PIN}\nplatform=linux-x64\narchive=node-v${NODE_PIN}-linux-x64.tar.gz\nsha256=${POSIX_PINS["linux-x64"]}\nnode_identity=${activeIdentity}\n`],
    ["a wrong-pin record", `schema=1\nversion=${NODE_PIN}\nplatform=linux-x64\narchive=node-v${NODE_PIN}-linux-x64.tar.gz\nsha256=${"0".repeat(64)}\ngeneration=bootstrap.aaa-active\nnode_identity=${activeIdentity}\n`],
    ["a deleted generation", nodeRuntimeRecord("bootstrap.never-created", activeIdentity)],
    ["a parent-escaping path", nodeRuntimeRecord("..", activeIdentity)],
    ["an absolute foreign path", nodeRuntimeRecord("/tmp/foreign-generation", activeIdentity)],
    ["a foreign runtime identity", nodeRuntimeRecord("bootstrap.aaa-active", staleIdentity)],
  ] as Array<[string, string]>) {
    writeFileSync(marker, record, "utf8");
    assert.throws(() => activeNodeGeneration(f), assert.AssertionError, `${label}: the selection fails closed instead of guessing`);
  }

  // A marked generation that is itself a link points outside the cache.
  mkdirSync(join(f.root, "foreign-generation"), { recursive: true });
  symlinkSync(join(f.root, "foreign-generation"), join(cache, "bootstrap.escaped"), "dir");
  writeFileSync(marker, nodeRuntimeRecord("bootstrap.escaped", activeIdentity), "utf8");
  assert.throws(() => activeNodeGeneration(f), assert.AssertionError, "a marked generation that is a symlink fails closed");
  unlinkSync(join(cache, "bootstrap.escaped"));

  // A marker replaced by a link is not this fixture's record at all.
  const foreignMarker = join(f.root, "foreign-marker.txt");
  writeFileSync(foreignMarker, nodeRuntimeRecord("bootstrap.aaa-active", activeIdentity), "utf8");
  unlinkSync(marker);
  symlinkSync(foreignMarker, marker, "file");
  assert.throws(() => activeNodeGeneration(f), assert.AssertionError, "a marker that is a symlink fails closed");
  unlinkSync(marker);
  assert.throws(() => activeNodeGeneration(f), assert.AssertionError, "a missing marker fails closed");

  writeFileSync(marker, nodeRuntimeRecord("bootstrap.aaa-active", activeIdentity), "utf8");
  assert.equal(activeNodeGeneration(f).generation, "bootstrap.aaa-active",
    "a valid published record still selects the active generation afterwards");
  f.markAssertionsPassed();
});

test(".sh rejects a cached runtime whose extracted or npm ancestor is an alias", { skip: isWindows }, (t) => {
  const f = makeEntrypointFixture(".node-ancestor-alias-");
  cleanupFixture(t, f);
  writeBootstrapTools(f);
  const env = { PI_CODING_AGENT_DIR: f.agentDir };
  const first = runSh(f, ["--help"], env);
  assert.equal(first.status, 0, first.stderr);
  const cache = nodeCache(f);
  // The alias is applied to the generation the product actually published as
  // current — the `generation=` record of `current-node.txt`, the same pointer
  // `current_runtime_generation` follows — never to a generation guessed from
  // sorted names, mtimes, or readdir order.
  const published = activeNodeGeneration(f);
  const generationDir = published.dir;
  const nodeRoot = published.nodeRoot;
  // Move the whole distribution outside the generation and alias `extracted`:
  // the Node leaf (and its inode) stay identical, but the ancestor is now a link.
  const outside = join(f.root, "outside-extracted");
  renameSync(join(generationDir, "extracted"), outside);
  symlinkSync(outside, join(generationDir, "extracted"), "dir");
  const aliasedExtracted = runSh(f, ["--help"], env, { reuseCompletedRuntime: true });
  assert.equal(aliasedExtracted.status, 0, aliasedExtracted.stderr);
  assert.equal(recordedPhases(f).filter((phase) => phase === "tar-extract").length, 2,
    "the alias is rejected before probing or executing the outside Node");
  assert.equal(lstatSync(join(generationDir, "extracted")).isSymbolicLink(), true,
    "the rejected generation keeps its alias; nothing is repaired or deleted through it");
  assert.equal(pathIdentity(join(nodeRoot, "bin", "node")), pathIdentity(join(outside, `node-v${NODE_PIN}-linux-x64`, "bin", "node")),
    "the aliased leaf still resolves to the outside distribution, so the recorded leaf identity alone cannot catch the alias");

  // Aliased deeper npm ancestor inside the generation the replacement published.
  const active = activeNodeGeneration(f);
  assert.notEqual(active.generation, published.generation,
    "the aliased runtime was replaced by a newly published generation");
  // An unrelated extra generation that sorts after the active one. A lexical-last
  // choice would alias this directory instead, the launch below would reuse the
  // still-valid published runtime, and the expected installation would never
  // happen — the count would stay at 2 while nothing was actually fenced.
  const unrelated = join(cache, "bootstrap.zzz-unrelated");
  seedNodeRuntimeGeneration(unrelated, "unrelated generation runtime");
  assert.equal(readdirSync(cache).filter((name) => name.startsWith("bootstrap.")).sort().at(-1), "bootstrap.zzz-unrelated",
    "name order contradicts the published record while this launch runs");
  const outsideLib = join(f.root, "outside-lib");
  renameSync(join(active.nodeRoot, "lib"), outsideLib);
  symlinkSync(outsideLib, join(active.nodeRoot, "lib"), "dir");
  const aliasedLib = runSh(f, ["--help"], env, { reuseCompletedRuntime: true });
  assert.equal(aliasedLib.status, 0, aliasedLib.stderr);
  assert.equal(recordedPhases(f).filter((phase) => phase === "tar-extract").length, 3,
    "an aliased npm ancestor is rejected before reuse");
  assert.equal(existsSync(join(outside, `node-v${NODE_PIN}-linux-x64`, "bin", "node")), true,
    "the outside distribution is left in place (never moved or deleted through the alias)");
  assert.equal(existsSync(join(outsideLib, "node_modules", "npm", "bin", "npm-cli.js")), true,
    "the aliased npm tree is left in place too");
  assert.ok(isRealDirectory(join(unrelated, "extracted", `node-v${NODE_PIN}-linux-x64`, "lib")),
    "the generation outside the published record is untouched: the alias targeted the runtime actually in use");
});
