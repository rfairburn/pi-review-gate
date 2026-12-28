/**
 * Focused tests for the native image display acceptance fixture (issue #363,
 * hosted image display): tests/fixtures/pi-host-image-proof.cjs — a compact
 * test-only Pi 1.1.0 extension that appends a native visible custom message
 * rendering the choice's constant solid-color PNG through the installed
 * pi-tui Image component.
 *
 * What is actually verified here (truthful coverage; no physical display
 * claims):
 * 1. Both fixture PNG constants are structurally valid 16x16 8-bit RGBA PNGs
 *    (signature, per-chunk CRCs, IHDR fields, IDAT inflating to the exact raw
 *    scanline size) with every pixel the solid choice color — red pixels for
 *    red, blue pixels for blue, so the visible image (not only the label)
 *    identifies the session; deterministic, always runs.
 * 2. The fixture registers exactly one explicit diagnostic command and one
 *    message renderer; every other pi surface (tools, providers, events,
 *    startup output) is trapped in the mock and must stay unused.
 * 3. The command appends the native visible custom message per choice:
 *    plain-text label, display true, per-choice PNG identity (byte length +
 *    sha256, distinct for red vs blue) in details — image bytes never appear
 *    in message text or diagnostics.
 * 4. Against the ACTUALLY INSTALLED pi-tui peer (resolved from the installed
 *    @earendil-works/pi-coding-agent), the renderer returns a genuine native
 *    Image component per choice: instanceof the installed class, carrying the
 *    exact per-choice PNG bytes, and the SAME fixed native image ID for both
 *    choices (the intentional cross-process namespacing probe).
 * 5. The real installed pi interactive TUI on a plain PTY proves BOTH native
 *    render paths end to end: with PI_IMAGE_PROTOCOL=kitty the terminal byte
 *    stream carries the genuine kitty placement (a=T prefix, fixed image ID
 *    parameter, exact per-choice PNG base64 payload); without it the installed
 *    Image component's own text fallback line renders. The physical
 *    Ghostty/kitty pixel display is NOT observed here and not claimed; these
 *    are byte-stream assertions.
 * 6. Owned-process supervision: the shared typed terminal helper
 *    (tests/helpers/test-pty.ts) observes the exact child's own exit on every
 *    path instead of inferring it from PTY EOF. A forced timeout test proves
 *    that a SIGHUP/SIGTERM-ignoring owned child is SIGKILLed, reaped, and
 *    verified gone at the session limit and at a single wait's own timeout,
 *    that a setup failure right after the spawn still reaps it, and that a
 *    child still in this test's own process group is signalled alone.
 *
 * Runtime tests skip when prerequisites are missing and hard-fail under
 * PI_REVIEW_GATE_REQUIRE_PI_HOST=1 (existing real-host convention). Every
 * child process is spawned, pid-tracked, and stopped by this test (exits
 * observed, then verified gone via ESRCH probes); only the test's own mkdtemp
 * scratch trees are removed.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import * as zlib from "node:zlib";
import test from "node:test";
import { skipOrFail } from "./bridge-fakes";
import { ptyProblem, signalOwnedChild, withPty, type PtyExit, type PtyOptions, type TestPty } from "./helpers/test-pty";
import { explicitInstalledAgentDir, findInstalledAgentDirs } from "./menu-tui-fakes";

const FIXTURE_NAME = "pi-host-image-proof.cjs";
/** Fixture-owned loader seam (documented in the fixture header). */
const TUI_ENTRY_SEAM = "PRG_HOST_IMAGE_PROOF_TUI_ENTRY";

interface FixtureModule {
  (pi: MockPi): Promise<void>;
  default: (pi: MockPi) => Promise<void>;
  CUSTOM_TYPE: string;
  COMMAND_NAME: string;
  IMAGE_FILENAME: string;
  FIXED_IMAGE_ID: number;
  RED_PNG_BASE64: string;
  BLUE_PNG_BASE64: string;
}

interface SentMessage {
  customType: string;
  content: string | unknown[];
  display: boolean;
  details?: unknown;
}

type MockPi = Record<string, unknown> & {
  on: (event: string) => void;
  registerCommand: (name: string, options: { description?: string; handler: (args: string) => Promise<void> }) => void;
  registerMessageRenderer: (customType: string, renderer: (message: SentMessage, options: unknown, theme: unknown) => unknown) => void;
  sendMessage: (message: SentMessage) => void;
};

/** The repo-root-relative fixture location, valid from compiled test output. */
function fixturePath(): string {
  const compiledRoot = resolvePath(__dirname, "..", ".."); // dist-test/tests -> repo root
  const sourceRoot = resolvePath(__dirname, ".."); // tests/ (source-side run)
  for (const root of [compiledRoot, sourceRoot]) {
    const candidate = join(root, "tests", "fixtures", FIXTURE_NAME);
    if (existsSync(candidate)) return candidate;
  }
  return join(sourceRoot, "tests", "fixtures", FIXTURE_NAME);
}

function loadFixtureModule(): FixtureModule {
  const path = fixturePath();
  delete require.cache[require.resolve(path)];
  return require(path) as unknown as FixtureModule;
}

/** Mock pi API: records the two allowed registrations, traps everything else. */
function createMockPi() {
  const commands = new Map<string, { description?: string; handler: (args: string) => Promise<void> }>();
  const renderers = new Map<string, (message: SentMessage, options: unknown, theme: unknown) => unknown>();
  const sent: SentMessage[] = [];
  const pi = {} as MockPi;
  pi.on = () => {
    throw new Error("fixture must not subscribe to session events (no automatic startup output)");
  };
  pi.registerCommand = (name, options) => commands.set(name, options);
  pi.registerMessageRenderer = (customType, renderer) => renderers.set(customType, renderer);
  pi.sendMessage = (message) => sent.push(message);
  for (const name of [
    "registerTool",
    "registerProvider",
    "unregisterProvider",
    "registerShortcut",
    "registerFlag",
    "appendEntry",
    "sendUserMessage",
    "exec",
    "getSettings",
    "getCommands",
    "setModel",
  ]) {
    (pi as Record<string, unknown>)[name] = () => {
      throw new Error(`fixture must not use pi.${name} (explicit diagnostic fixture only)`);
    };
  }
  return { pi, commands, renderers, sent };
}

// ---------------------------------------------------------------------------
// Part 1: the per-choice PNG constants are valid solid-color images
// ---------------------------------------------------------------------------

let crc32Table: Uint32Array | undefined;

function crc32(buffer: Buffer): number {
  if (!crc32Table) {
    crc32Table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crc32Table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = crc32Table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Validate a constant PNG: signature, chunk CRCs, IHDR, and every pixel. */
function validatePng(base64: string, expectedPixel: [number, number, number, number], label: string): void {
  const png = Buffer.from(base64, "base64");
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${label}: PNG signature`);
  const types: string[] = [];
  let ihdr: Buffer | undefined;
  let idat = Buffer.alloc(0);
  for (let pos = 8; pos < png.length; ) {
    assert.ok(png.length - pos >= 12, `${label}: chunk header truncated`);
    const length = png.readUInt32BE(pos);
    const type = png.subarray(pos + 4, pos + 8).toString("ascii");
    const data = png.subarray(pos + 8, pos + 8 + length);
    assert.ok(png.length - pos >= 12 + length, `${label}: chunk ${type} truncated`);
    assert.equal(
      png.readUInt32BE(pos + 8 + length),
      crc32(Buffer.concat([png.subarray(pos + 4, pos + 8), data])),
      `${label}: CRC mismatch in ${type}`,
    );
    types.push(type);
    if (type === "IHDR") ihdr = Buffer.from(data);
    if (type === "IDAT") idat = Buffer.concat([idat, data]);
    pos += 12 + length;
  }
  assert.deepEqual(types, ["IHDR", "IDAT", "IEND"], `${label}: chunk order`);
  const width = ihdr!.readUInt32BE(0);
  const height = ihdr!.readUInt32BE(4);
  assert.equal(width, 16, `${label}: 16x16`);
  assert.equal(height, 16, `${label}: 16x16`);
  assert.equal(ihdr![8], 8, `${label}: 8-bit depth`);
  assert.equal(ihdr![9], 6, `${label}: color type RGBA`);
  assert.equal(ihdr![12], 0, `${label}: not interlaced`);
  const raw = zlib.inflateSync(idat);
  const stride = 1 + width * 4;
  assert.equal(raw.length, height * stride, `${label}: IDAT inflates to the exact raw scanline size`);
  for (let y = 0; y < height; y += 1) {
    const lineStart: number = y * stride;
    assert.equal(raw[lineStart], 0, `${label}: scanline ${y} uses filter type 0`);
    for (let x = 0; x < width; x += 1) {
      const offset = lineStart + 1 + x * 4;
      assert.deepEqual([...raw.subarray(offset, offset + 4)], expectedPixel, `${label}: pixel (${x},${y}) is solid`);
    }
  }
}

test("fixture PNG constants are valid 16x16 RGBA images with distinct solid colors", () => {
  const mod = loadFixtureModule();
  validatePng(mod.RED_PNG_BASE64, [255, 0, 0, 255], "red");
  validatePng(mod.BLUE_PNG_BASE64, [0, 0, 255, 255], "blue");
  assert.notEqual(mod.RED_PNG_BASE64, mod.BLUE_PNG_BASE64, "distinct bytes per choice (visible pixels identify the session)");
  const redSha = createHash("sha256").update(Buffer.from(mod.RED_PNG_BASE64, "base64")).digest("hex");
  const blueSha = createHash("sha256").update(Buffer.from(mod.BLUE_PNG_BASE64, "base64")).digest("hex");
  assert.notEqual(redSha, blueSha, "distinct per-choice identity");
});

test("fixture source carries no private paths or runtime locations", () => {
  const source = readFileSync(fixturePath(), "utf8");
  assert.ok(!source.includes("/Users/"), "no absolute home paths in tracked fixture");
  assert.ok(!source.includes(".pi-review-gate"), "no private runtime cache references");
  assert.ok(!source.includes("pi-runtime"), "no private runtime cache references");
});

// ---------------------------------------------------------------------------
// Part 2: registration contract and per-color message shape (mock pi)
// ---------------------------------------------------------------------------

test("fixture registers exactly the diagnostic command and one message renderer", async () => {
  const mod = loadFixtureModule();
  const { pi, commands, renderers } = createMockPi();
  await mod(pi);
  assert.equal(mod.COMMAND_NAME, "host-image-proof");
  assert.equal(mod.CUSTOM_TYPE, "prg-host-image-proof");
  assert.deepEqual([...commands.keys()], [mod.COMMAND_NAME], "exactly one explicit diagnostic command");
  assert.deepEqual([...renderers.keys()], [mod.CUSTOM_TYPE], "exactly one message renderer");
  const command = commands.get(mod.COMMAND_NAME);
  assert.ok(command, "command registered");
  assert.match(command.description ?? "", /red\|blue/);
});

test("command appends per-color native visible custom messages with distinct image identity", async () => {
  const mod = loadFixtureModule();
  const { pi, commands, sent } = createMockPi();
  await mod(pi);
  const command = commands.get(mod.COMMAND_NAME);
  if (!command) throw new Error("fixture did not register the expected command");
  const handler = command.handler;

  for (const [choice, base64] of [["red", mod.RED_PNG_BASE64], ["blue", mod.BLUE_PNG_BASE64]] as const) {
    await handler(choice);
    const message = sent[sent.length - 1];
    const bytes = Buffer.from(base64, "base64");
    assert.deepEqual(message, {
      customType: mod.CUSTOM_TYPE,
      content: `host-image-proof: ${choice}`,
      display: true,
      details: {
        choice,
        pngBytes: bytes.length,
        pngSha256: createHash("sha256").update(bytes).digest("hex"),
      },
    }, `${choice}: native visible custom message with the exact per-color image identity`);
  }
  const redDetails = sent[0].details as { pngSha256: string };
  const blueDetails = sent[1].details as { pngSha256: string };
  assert.notEqual(redDetails.pngSha256, blueDetails.pngSha256, "distinct per-choice identity");

  // Image bytes never appear in message text or diagnostics.
  for (const message of sent) {
    const text = JSON.stringify(message);
    assert.ok(!text.includes(mod.RED_PNG_BASE64) && !text.includes(mod.BLUE_PNG_BASE64), "no PNG payload in message text or details");
  }

  await handler("green");
  const usage = sent[sent.length - 1];
  assert.match(String(usage.content), /expected "red" or "blue"/);
  assert.equal(usage.display, true);
  assert.deepEqual(usage.details, { choice: null }, "usage message carries no image identity");

  await handler("");
  assert.match(String(sent[sent.length - 1].content), /expected "red" or "blue"/);
});

test("renderer degrades to Pi's default box when the pi-tui peer is unavailable", async (t) => {
  const mod = loadFixtureModule();
  const previous = process.env[TUI_ENTRY_SEAM];
  process.env[TUI_ENTRY_SEAM] = join(tmpdir(), "prg-host-image-proof-missing-tui-entry.js");
  t.after(() => {
    if (previous === undefined) delete process.env[TUI_ENTRY_SEAM];
    else process.env[TUI_ENTRY_SEAM] = previous;
  });
  const { pi, commands, renderers, sent } = createMockPi();
  await mod(pi);
  const command = commands.get(mod.COMMAND_NAME);
  const renderer = renderers.get(mod.CUSTOM_TYPE);
  if (!command || !renderer) throw new Error("fixture did not register the expected surfaces");
  await command.handler("red");
  const component = renderer(sent[0], { expanded: false, outputPad: 1 }, {});
  assert.equal(component, undefined, "undefined renderer output lets Pi's default custom-message box show the label");
});

// ---------------------------------------------------------------------------
// Installed-host helpers (existing real-host conventions)
// ---------------------------------------------------------------------------

interface InstalledHost {
  agentDir: string;
  cliEntry: string;
  version: string;
}

/** Resolve an installed Pi 1.x host (PI_REVIEW_GATE_INSTALLED_AGENT pins it). */
function resolveInstalledHost(): InstalledHost | undefined {
  const candidates = [explicitInstalledAgentDir(), ...findInstalledAgentDirs()].filter(
    (dir): dir is string => dir !== undefined,
  );
  for (const agentDir of candidates) {
    const cliEntry = join(agentDir, "dist", "bundle", "cli.js");
    try {
      const version = (JSON.parse(readFileSync(join(agentDir, "package.json"), "utf8")) as { version?: string }).version ?? "";
      if (!/^[1-9]\d*$/.test(version.split(".")[0] ?? "")) continue; // fixture targets the Pi 1.x surface
      if (!existsSync(cliEntry)) continue;
      return { agentDir, cliEntry, version };
    } catch {
      // Unreadable install: try the next candidate.
    }
  }
  return undefined;
}

/** The installed pi-tui entry file inside the resolved host (public package name). */
function resolveInstalledTuiEntry(agentDir: string): string | undefined {
  try {
    return createRequire(join(agentDir, "package.json")).resolve("@earendil-works/pi-tui");
  } catch {
    return undefined;
  }
}

/** Load one module file: require (incl. require(esm)) then native dynamic import. */
async function loadModuleFile(filePath: string): Promise<Record<string, any> | undefined> {
  try {
    const mod = require(filePath) as unknown;
    if (mod && typeof mod === "object") return mod as Record<string, any>;
  } catch {
    // ERR_REQUIRE_ESM on older Node: use a native dynamic import.
  }
  // tsc rewrites `await import(x)` to require(x) in CommonJS output; compile a
  // native dynamic import the transpiler leaves untouched (src/host-peer-loader.ts).
  const nativeDynamicImport = new Function("specifier", "return import(specifier)") as (s: string) => Promise<unknown>;
  try {
    const mod = await nativeDynamicImport(pathToFileURL(filePath).href);
    return mod && typeof mod === "object" ? (mod as Record<string, any>) : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Part 3: genuine installed pi-tui Image components (requires the installed host)
// ---------------------------------------------------------------------------

test("renderer builds genuine installed pi-tui Images: distinct pixels per choice, shared fixed image ID", async (t) => {
  const host = resolveInstalledHost();
  const tuiEntry = host ? resolveInstalledTuiEntry(host.agentDir) : undefined;
  if (!host || !tuiEntry) {
    skipOrFail(
      t,
      "installed Pi 1.x with a resolvable @earendil-works/pi-tui peer unavailable (PI_REVIEW_GATE_INSTALLED_AGENT or ambient install)",
    );
    return;
  }
  const mod = loadFixtureModule();
  const previousSeam = process.env[TUI_ENTRY_SEAM];
  process.env[TUI_ENTRY_SEAM] = tuiEntry;
  t.after(() => {
    if (previousSeam === undefined) delete process.env[TUI_ENTRY_SEAM];
    else process.env[TUI_ENTRY_SEAM] = previousSeam;
  });

  const tui = await loadModuleFile(tuiEntry);
  assert.ok(tui && typeof tui.Image === "function", "installed pi-tui peer exposes the public Image export");

  const { pi, commands, renderers, sent } = createMockPi();
  await mod(pi);
  const command = commands.get(mod.COMMAND_NAME);
  const renderer = renderers.get(mod.CUSTOM_TYPE);
  if (!command || !renderer) throw new Error("fixture did not register the expected surfaces");
  const theme = { fg: (_name: string, text: string) => text };

  for (const [choice, base64] of [["red", mod.RED_PNG_BASE64], ["blue", mod.BLUE_PNG_BASE64]] as const) {
    await command.handler(choice);
    const component = renderer(sent[sent.length - 1], { expanded: false, outputPad: 1 }, theme) as any;
    assert.ok(component instanceof tui.Container, `renderer returns the installed pi-tui Container (${choice})`);
    const children: unknown[] = component.children;
    assert.equal(children.length, 2, `${choice}: label + native image`);
    assert.ok(children[0] instanceof tui.Text, `${choice}: native message text label`);
    const image: any = children[1];
    assert.ok(image instanceof tui.Image, `genuine installed pi-tui Image component (${choice})`);
    assert.equal(image.base64Data, base64, `Image carries the exact ${choice} PNG bytes (distinct visible pixels)`);
    assert.equal(
      image.getImageId(),
      mod.FIXED_IMAGE_ID,
      "same fixed native image ID for every choice and session (intentional cross-process namespacing probe)",
    );
  }

  // Usage message (no valid choice): label only, no image.
  await command.handler("green");
  const usageComponent = renderer(sent[sent.length - 1], { expanded: false, outputPad: 1 }, theme) as any;
  assert.ok(usageComponent instanceof tui.Container);
  assert.equal((usageComponent.children as unknown[]).length, 1, "no image for an invalid choice");
});

// ---------------------------------------------------------------------------
// Part 4: real installed pi interactive TUI on a plain PTY (bounded seconds)
// ---------------------------------------------------------------------------

const CTRL_C = "\x03";
/** Overall cap for one PTY session (ms). */
const SESSION_LIMIT_MS = 90_000;

/**
 * Where a PTY child runs, and its whole environment: a scrubbed allowlist with a
 * disposable home. No PI_REVIEW_GATE_* variables and no provider keys, so no
 * model/API call is possible.
 */
async function ptySandbox(sandbox: string): Promise<{ home: string; options: Pick<PtyOptions, "cwd" | "env" | "cols" | "rows"> }> {
  const home = join(sandbox, "home");
  const cwd = join(sandbox, "workspace");
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  return {
    home,
    options: {
      cwd,
      cols: 100,
      rows: 30,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: process.env.LANG ?? "C.UTF-8",
        TMPDIR: sandbox,
        HOME: home,
        USERPROFILE: home,
        SystemRoot: process.env.SystemRoot, // Windows cannot start Node without it.
      },
    },
  };
}

/** What one `/host-image-proof <choice>` command must draw. */
interface ChoiceProof {
  choice: string;
  /** `raw` looks at the output with its control sequences, `text` without them. */
  source: "raw" | "text";
  markers: string[];
}

/**
 * One bounded pi PTY render walk: launch the installed pi through the public
 * --no-extensions --extension seam, prove each choice, then quit pi. Only
 * output drawn since a command was typed counts, so stale history cannot
 * satisfy a later choice.
 */
async function runPtyWalk(host: InstalledHost, sandbox: string, proofs: ChoiceProof[], imageProtocol?: string): Promise<{ pid: number; exit: PtyExit }> {
  const { home, options } = await ptySandbox(sandbox);
  // The render walks drive Pi's post-startup UI (the fixture command and its
  // native image output), not Pi's first-run Radius intro. Seeding the
  // disposable profile the child's HOME points at keeps that intro from
  // playing and swallowing the walk's keystrokes; this seeded state lives
  // only in this sandbox and never in a real profile.
  await writeFile(join(home, ".pi", "agent", "settings.json"), '{"radiusIntroShown":true}\n');
  return await withPty({
    ...options,
    file: process.execPath,
    args: [
      host.cliEntry,
      "--no-extensions", "--extension", fixturePath(),
      "--no-session", "--offline", "--no-context-files", "--no-skills", "--no-themes",
    ],
    env: { ...options.env, PI_IMAGE_PROTOCOL: imageProtocol },
    limitMs: SESSION_LIMIT_MS,
  }, async (pty) => {
    const drawn = async (what: string, source: ChoiceProof["source"], markers: string[], timeoutMs: number): Promise<void> => {
      await pty.waitFor(what, () => {
        const output = source === "raw" ? pty.freshRaw() : pty.fresh();
        return markers.every((marker) => output.includes(marker));
      }, timeoutMs);
    };
    try {
      await drawn("Pi's prompt", "text", ["Press ctrl+o"], 30_000);
      await drawn("the loaded fixture", "text", ["[Extensions]", FIXTURE_NAME], 15_000);
      for (const { choice, source, markers } of proofs) {
        await pty.send(`/host-image-proof ${choice}\r`, 800);
        await drawn(`the ${choice} image`, source, markers, 20_000);
        await drawn(`the ${choice} label`, "text", [`host-image-proof: ${choice}`], 5_000);
      }
      await pty.send(CTRL_C + CTRL_C, 800);
      return { pid: pty.pid, exit: await pty.waitForExit(20_000) };
    } catch (error) {
      throw new Error(`PTY render walk failed (owned pi child pid ${pty.pid}): ${error instanceof Error ? error.message : String(error)}\n`
        + `latest raw output:\n${JSON.stringify(pty.freshRaw().slice(-1_200))}\nlast screen:\n${pty.screen().join("\n")}`, { cause: error });
    }
  });
}

/** Positive proof the exact pid is gone: the signal-0 probe throws ESRCH. */
function assertGone(pid: number, label: string): void {
  assert.ok(pid > 1, `${label}: owned child pid tracked: ${pid}`);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `${label}: owned child verified gone (ESRCH)`);
}

test("installed pi PTY renders the chosen color natively: kitty protocol bytes and text fallback", { timeout: 5 * 60_000 }, async (t) => {
  const host = resolveInstalledHost();
  if (!host) {
    skipOrFail(t, "installed Pi 1.x unavailable (PI_REVIEW_GATE_INSTALLED_AGENT or ambient install)");
    return;
  }
  const problem = ptyProblem();
  if (problem) {
    skipOrFail(t, problem);
    return;
  }
  const tuiEntry = resolveInstalledTuiEntry(host.agentDir);
  const tui = tuiEntry ? await loadModuleFile(tuiEntry) : undefined;
  if (!tui || typeof tui.imageFallback !== "function") {
    skipOrFail(t, "installed @earendil-works/pi-tui peer unavailable (PI_REVIEW_GATE_INSTALLED_AGENT or ambient install)");
    return;
  }

  const mod = loadFixtureModule();
  const sandbox = await mkdtemp(join(tmpdir(), "prg-host-image-proof-pty-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  // The installed Image component's own text fallback line (no image protocol).
  const fallbackLine = tui.imageFallback("image/png", { widthPx: 16, heightPx: 16 }, mod.IMAGE_FILENAME);
  // Genuine kitty placement markers from the installed encoder contract:
  // \x1b_Ga=T,f=100,q=2,C=1,c=..,r=..,i=<fixedId>;<per-choice base64>\x1b\\
  const kittyPrefix = "\u001b_Ga=T,f=100,q=2,C=1,";
  const imageIdParam = `,i=${mod.FIXED_IMAGE_ID};`;
  const kittyPayload = (base64: string): string => `;${base64}\u001b\\`;

  // Walk A: PI_IMAGE_PROTOCOL=kitty — the terminal byte stream must carry the
  // native kitty placement with the exact per-choice PNG payload and ID.
  const kitty = await runPtyWalk(host, sandbox, [
    { choice: "red", source: "raw", markers: [kittyPrefix, imageIdParam, kittyPayload(mod.RED_PNG_BASE64)] },
    { choice: "blue", source: "raw", markers: [kittyPrefix, imageIdParam, kittyPayload(mod.BLUE_PNG_BASE64)] },
  ], "kitty");
  assert.deepEqual(kitty.exit, { exitCode: 0 }, "kitty: the owned pi PTY child exits by itself on Ctrl+C twice");
  assertGone(kitty.pid, "kitty");
  console.log(
    `prg-host-image-proof pty(kitty): owned pi child pid ${kitty.pid} emitted the native kitty placement with the exact red and blue PNG payloads (fixed image ID ${mod.FIXED_IMAGE_ID}), then exited (${JSON.stringify(kitty.exit)})`,
  );

  // Walk B: no image protocol — the installed Image component's own text
  // fallback line renders for both choices (byte-stream assertion, not pixels).
  const fallback = await runPtyWalk(host, sandbox, [
    { choice: "red", source: "text", markers: [fallbackLine] },
    { choice: "blue", source: "text", markers: [fallbackLine] },
  ]);
  assert.deepEqual(fallback.exit, { exitCode: 0 }, "fallback: the owned pi PTY child exits by itself on Ctrl+C twice");
  assertGone(fallback.pid, "fallback");
  console.log(
    `prg-host-image-proof pty(fallback): owned pi child pid ${fallback.pid} rendered the installed Image text fallback line for red and blue, then exited (${JSON.stringify(fallback.exit)})`,
  );
});

// ---------------------------------------------------------------------------
// Part 5: forced PTY timeout — owned-child supervision under failure paths
// ---------------------------------------------------------------------------

/** Ends a stray child if cleanup ever regresses. */
const LAST_RESORT = "setTimeout(() => process.exit(99), 120_000);";
/**
 * Ignores SIGHUP (PTY closure) and SIGTERM; only SIGKILL reaches it. Proves
 * cleanup does not rely on PTY closure or SIGTERM.
 */
const STUBBORN_CHILD = `${LAST_RESORT} process.on("SIGHUP", () => {}); process.on("SIGTERM", () => {}); process.stdout.write("stubborn");`;

test("forced PTY timeout: a SIGHUP/SIGTERM-ignoring owned child is killed, reaped, and verified gone", { timeout: 3 * 60_000 }, async (t) => {
  const problem = ptyProblem();
  if (problem) {
    skipOrFail(t, problem);
    return;
  }

  const sandbox = await mkdtemp(join(tmpdir(), "prg-host-image-proof-pty-timeout-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const { options } = await ptySandbox(sandbox);
  const posix = process.platform !== "win32";
  const stubborn = (limitMs: number): PtyOptions => ({ ...options, file: process.execPath, args: ["-e", STUBBORN_CHILD], limitMs });
  const never = (pty: TestPty) => (): boolean => pty.fresh().includes("prg-never-marker");
  /** The child ignores both signals by now, and leads a group that is not this test's. */
  const ready = async (pty: TestPty): Promise<void> => {
    await pty.waitFor("the stubborn child", () => pty.fresh().includes("stubborn"), 30_000);
    if (posix) assert.ok(process.kill(-pty.pid, 0), "the child leads its own process group");
  };
  const assertKilled = (pty: TestPty, label: string): void => {
    assert.ok(pty.exit, `${label}: the exact child's exit was observed`);
    if (posix) {
      assert.deepEqual(pty.exit, { exitCode: 0, signal: 9 }, `${label}: child reaped after SIGKILL escalation (SIGHUP/SIGTERM ignored)`);
      assert.throws(() => process.kill(-pty.pid, 0), { code: "ESRCH" }, `${label}: nothing is left in the child's group`);
    }
    assertGone(pty.pid, label);
  };

  // Phase A: the session's own overall limit ends a longer wait. Cleanup must
  // escalate to SIGKILL and observe the exact child's exit.
  {
    let pty!: TestPty;
    await assert.rejects(withPty(stubborn(6_000), async (opened) => {
      pty = opened;
      await ready(pty);
      assert.equal(await pty.until(never(pty), 60_000), false, "the session limit caps a longer wait");
      await pty.waitFor("prg-never-marker", never(pty), 30_000);
    }), { message: "the terminal session exceeded its 6000ms limit" });
    assertKilled(pty, "session limit");
    console.log(`prg-host-image-proof pty-timeout A: session limit killed+reaped stubborn child pid ${pty.pid} (${JSON.stringify(pty.exit)})`);
  }

  // Phase B: one wait times out while the session still has most of its time.
  // Cleanup must not wait for the session limit, PTY closure, or SIGTERM.
  {
    let pty!: TestPty;
    await assert.rejects(withPty(stubborn(120_000), async (opened) => {
      pty = opened;
      await ready(pty);
      await pty.waitFor("prg-never-marker", never(pty), 1_000);
    }), /^Error: timed out waiting for prg-never-marker; latest output:\nstubborn$/);
    assertKilled(pty, "wait timeout");
    console.log(`prg-host-image-proof pty-timeout B: wait timeout killed+reaped stubborn child pid ${pty.pid} (${JSON.stringify(pty.exit)})`);
  }

  // Phase C: a setup failure right after the spawn (before any wait) must still
  // terminate and reap the exact owned child, and stay the reported error.
  {
    let pty!: TestPty;
    await assert.rejects(withPty(stubborn(60_000), (opened) => {
      pty = opened;
      throw new Error("forced PTY setup failure");
    }), { message: "forced PTY setup failure" });
    assert.ok(pty.exit, "setup failure: the exact child's exit was observed");
    // TERM may land before the child ignores it (Phase A pins the full
    // KILL-escalation path); either way the exact child is confirmed reaped.
    if (posix) {
      assert.ok(pty.exit.signal === 9 || pty.exit.signal === 15, `setup failure still reaped the exact owned child: ${JSON.stringify(pty.exit)}`);
    }
    assertGone(pty.pid, "setup failure");
    console.log(`prg-host-image-proof pty-timeout C: forced setup failure still stopped+reaped stubborn child pid ${pty.pid} (${JSON.stringify(pty.exit)})`);
  }

  // Phase D: a child still in this test's own process group, as a PTY child is
  // between fork and setsid (#1313). An ordinary child never leaves that group,
  // so the order is fixed instead of raced: the signal cleanup sends must reach
  // the child without reaching this process, which would end the test.
  {
    const shared = spawn(process.execPath, ["-e", LAST_RESORT], { cwd: options.cwd, env: options.env, stdio: "ignore" });
    try {
      const exited = once(shared, "exit");
      const pid = shared.pid;
      assert.ok(pid !== undefined, "owned child pid tracked");
      if (posix) assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" }, "the child leads no group, so it shares this test's");
      signalOwnedChild(pid, "SIGTERM");
      const [code, signal] = await exited;
      if (posix) assert.deepEqual([code, signal], [null, "SIGTERM"], "the exact child took SIGTERM and was reaped");
      assertGone(pid, "shared group");
      console.log(`prg-host-image-proof pty-timeout D: child pid ${pid} still in this test's group was reaped alone (${signal ?? code})`);
    } finally {
      shared.kill("SIGKILL");
    }
  }
});
