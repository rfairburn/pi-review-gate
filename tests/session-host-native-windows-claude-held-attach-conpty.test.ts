/**
 * #912: the inert native composition binding ONE exact held Windows Claude
 * attach client to the private interactive ConPTY grant
 * (`startWindowsClaudeHeldAttachConpty`).
 *
 * Portable cases (every platform) cover the closed grammars, the classifier,
 * the adapter's refusals of forged or copied grants, and the inertness of the
 * module (no product importer, no synthetic scenario, no script/argv/image
 * override). Off Windows the adapter refuses before anything else; that skip
 * of the native cases is not Windows evidence.
 *
 * Native cases (`win32` only) use no fake seam below the grant: the reviewed
 * held-context runner observes an owned fixture whose executable is a
 * hand-built PE32+ console image (`syntheticClaudeAttachImage`), the route
 * store's own writer publishes the exact route under an owned private state
 * root, the selector commitment mints and commits from that observation (its
 * route reader is the store's in-process reader, a test-chosen seam that keeps
 * the freshness window for the native run), and the adapter runs the real
 * helper, wrapper, inbox pseudoconsole, and suspended client. No Claude build,
 * provider account, credential, network, daemon, or configuration outside the
 * owned root is used.
 *
 * Windows acceptance job command:
 *   node --test --test-concurrency=1 --test-timeout=600000 dist-test/tests/session-host-native-windows-claude-held-attach-conpty.test.js
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test, { after } from "node:test";

import {
  createNativeClaudeAttachSeed,
  NATIVE_CLAUDE_ATTACH_ROUTE_VERSION,
  nativeClaudeAttachSeedPath,
  writeNativeClaudeAttachRoute,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachRouteReadResult,
  type NativeClaudeAttachSeed,
  type NativeClaudeAttachStorageOptions,
} from "../src/session-host/native-claude-attach-routing-store";
import {
  NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS,
  readNativeClaudeAttachRouteWindowsBounded,
} from "../src/session-host/native-claude-attach-route-windows-reader";
import {
  observeWindowsNativeClaudeHeldContextInventory,
  type WindowsClaudeHeldContextInventoryObservation,
} from "../src/session-host/native-windows-claude-daemon-inventory";
import {
  consumeWindowsNativeClaudeAttachSelectorCommitment,
  mintWindowsNativeClaudeAttachSelectorCommitment,
  windowsNativeClaudeAttachSelectorFreshUntil,
  type WindowsClaudeAttachClientAttemptGrant,
} from "../src/session-host/native-windows-claude-attach-selector-commitment";
import {
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_BOOTSTRAP_TEMPLATE,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SOURCE_TEMPLATE,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_BOOTSTRAP_TEMPLATE,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SPAWN_OPTIONS,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_HOLD_MAX,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_IGNORABLE,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INCOMPLETE,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INVISIBLE_RANGES,
  WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_TEMPLATE,
  buildWindowsClaudeHeldAttachConptyLaunch,
  classifyWindowsClaudeHeldAttachConptyExit,
  createWindowsClaudeHeldAttachConptyFrameDecoder,
  encodeWindowsClaudeHeldAttachConptyTerminalFrame,
  parseWindowsClaudeHeldAttachConptyRecord,
  startWindowsClaudeHeldAttachConpty,
  windowsClaudeHeldAttachConptyControlFrame,
  windowsClaudeHeldAttachConptyCutoff,
  windowsClaudeHeldAttachConptySelectorPattern,
  windowsClaudeHeldAttachConptyResizePayload,
  type WindowsClaudeHeldAttachConptyInput,
  type WindowsClaudeHeldAttachConptyReceipt,
} from "../src/session-host/native-windows-claude-held-attach-conpty";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE,
  WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE,
  createWindowsClaudeHeldContextRunner,
} from "../src/session-host/native-windows-claude-held-context-runner";
import { buildWindowsClaudeCustodySupervisorEnvironment, resolveWindowsClaudePowerShell } from "../src/session-host/native-windows-claude-host-composition";
import { proveWindowsNativeMcpAncestry } from "../src/session-host/native-mcp-relay";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import { windowsClaudeTargetAncestors } from "../src/session-host/native-windows-claude-version-probe";
import { SYNTHETIC_CLAUDE_ATTACH_BANNER, syntheticClaudeAttachImage } from "./native-windows-claude-synthetic-image";

const IS_WINDOWS = process.platform === "win32";
const native = { skip: IS_WINDOWS ? false : "native held attach ConPTY requires a Windows host; a POSIX skip is not Windows evidence" };

const SESSION = "0b6e3c1a-5f2d-4c8e-9a7b-1d2e3f405162";
const SHORT = "7c5dcf5d";
const SLOT = "slot-1";
const GENERATION = "b3a1c9d2-1f2e-4a5b-8c7d-9e0f1a2b3c4d";
const OTHER_GENERATION = "4d2f8c1a-6b3e-4c5d-9a1f-8e7d6c5b4a39";
const PIPE = `\\\\.\\pipe\\prg-st-${"0123456789abcdef".repeat(2)}`;
const VERSION_STDOUT = "2.1.336 (Claude Code)\r\n";
const ANCHOR_NAME = "anchor.txt";
const NONCE = "0123456789abcdef0123456789abcdef";
const FRESHNESS_MS = 5_000;
const COLS = 300;
const ROWS = 30;

const ms = (value: number): string => `${Math.round(value)} ms`;
const counterMs = (): number => Number(process.hrtime.bigint()) / 1e6;

/* ------------------------------------------------------------- portable */

test("grammar: control frames are closed; the locator accepts only one strict lowercase eight-hex selector", () => {
  assert.equal(windowsClaudeHeldAttachConptyControlFrame({ kind: "locator", nonce: NONCE, selector: SHORT }), `LOC ${NONCE} ${SHORT}\n`);
  for (const selector of ["7C5DCF5D", "7c5dcf5", "7c5dcf5d0", "7c5dcf5g", "7c5dcf5d\n", " 7c5dcf5d", ""]) {
    assert.throws(() => windowsClaudeHeldAttachConptyControlFrame({ kind: "locator", nonce: NONCE, selector }), /selector/u, JSON.stringify(selector));
  }
  assert.throws(() => windowsClaudeHeldAttachConptyControlFrame({ kind: "veto", nonce: "x" }), /nonce/u);
  assert.equal(windowsClaudeHeldAttachConptyControlFrame({ kind: "veto", nonce: NONCE }), `VETO ${NONCE} seq=1\n`);
  assert.equal(
    windowsClaudeHeldAttachConptyControlFrame({ kind: "grant", nonce: NONCE, clientPid: "42", clientCreation: "133", token: NONCE }),
    `GRANT ${NONCE} seq=1 pid=42 ct=133 token=${NONCE}\n`,
  );
  assert.throws(() => windowsClaudeHeldAttachConptyControlFrame({ kind: "grant", nonce: NONCE, clientPid: "0", clientCreation: "1", token: NONCE }));
});

test("grammar: terminal frames, resize range, and the bounded decoder", () => {
  const frame = encodeWindowsClaudeHeldAttachConptyTerminalFrame(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME.input, Buffer.from("ab"));
  assert.deepEqual([...frame], [0x49, 0, 2, 0x61, 0x62]);
  assert.throws(() => encodeWindowsClaudeHeldAttachConptyTerminalFrame(0x51));
  assert.deepEqual([...windowsClaudeHeldAttachConptyResizePayload(300, 30)], [1, 44, 0, 30]);
  assert.throws(() => windowsClaudeHeldAttachConptyResizePayload(501, 30));
  const decoder = createWindowsClaudeHeldAttachConptyFrameDecoder();
  assert.deepEqual(decoder.push(frame.subarray(0, 2)), []);
  assert.equal(decoder.push(frame.subarray(2)).length, 1);
  assert.throws(() => decoder.push(Buffer.from([0x4f, 0xff, 0xff])), /oversized/u);
  assert.throws(() => decoder.push(Buffer.alloc(0)), /failed/u);
});

test("records: closed grammar, nonce-bound, and no selector-bearing record exists", () => {
  assert.deepEqual(parseWindowsClaudeHeldAttachConptyRecord(`PRG-HAC1 ${NONCE} BOOT t=1.5`, NONCE)?.facts, { t: "1.5" });
  assert.equal(parseWindowsClaudeHeldAttachConptyRecord(`PRG-HAC1 ${NONCE} BOOT t=1.5`, "f".repeat(32)), undefined);
  assert.equal(parseWindowsClaudeHeldAttachConptyRecord(`PRG-HAC1 ${NONCE} LOCATED t=1 sel=${SHORT}`, NONCE), undefined, "LOCATED carries only t");
  assert.equal(parseWindowsClaudeHeldAttachConptyRecord(`PRG-HAC1 ${NONCE} RESUMED pid=4 creation=5 prev=2 count=1 t=1`, NONCE), undefined);
  assert.equal(parseWindowsClaudeHeldAttachConptyRecord(`PRG-HAC1 ${NONCE} SCENARIO t=1`, NONCE), undefined);
});

test("classifier: a transcript carrying the selector or a written token is refused; empty output and boot codes are closed", () => {
  const exit = (stdout: string, code: number, extra: Record<string, unknown> = {}): WindowsClaudeHeldAttachConptyReceipt => classifyWindowsClaudeHeldAttachConptyExit({
    stdout: Buffer.from(stdout, "ascii"), code, signal: null, nonce: NONCE, spawnAtMs: 0, heldObjects: 9, secrets: [SHORT], ...extra,
  });
  const notCreated = `PRG-HAC1 ${NONCE} BOOT t=1\nPRG-HAC1 ${NONCE} FINAL kind=not-created stage=context context=config-identity t_boot=1\n`;
  assert.equal(exit(notCreated, WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT["not-created"]).kind, "not-created");
  const leaked = `PRG-HAC1 ${NONCE} BOOT t=1\nPRG-HAC1 ${NONCE} FINAL kind=not-created stage=context context=${SHORT} t_boot=1\n`;
  assert.equal(exit(leaked, WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT["not-created"]).nodeRefusal, "secret-in-transcript");
  // An all-digit secret is matched as a token, not as a substring of an unrelated number.
  const digits = "12345678";
  const numeric = `PRG-HAC1 ${NONCE} BOOT t=9123456789\nPRG-HAC1 ${NONCE} FINAL kind=not-created stage=context t_boot=9123456789\n`;
  assert.equal(exit(numeric, WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT["not-created"], { secrets: [digits] }).kind, "not-created");
  const numericLeak = `PRG-HAC1 ${NONCE} BOOT t=1\nPRG-HAC1 ${NONCE} FINAL kind=not-created stage=context x=${digits} t_boot=1\n`;
  assert.equal(exit(numericLeak, WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT["not-created"], { secrets: [digits] }).nodeRefusal, "secret-in-transcript");
  // The provider's own exit status word can carry the selector in decimal; the raw field is refused and exposes no fact.
  const privateExit = exit(`PRG-HAC1 ${NONCE} FINAL kind=exited stage=settled clientExit=${Number.parseInt(SHORT, 16)}\n`, WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT.exited, { grantSent: true });
  assert.equal(privateExit.nodeRefusal, "private-client-exit");
  assert.deepEqual(privateExit.facts, {});
  assert.equal(exit("", WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 55).kind, "not-created");
  assert.equal(exit("", 1).kind, "spawn-uncertain");
  // A written grant turns every non-verdict into `uncertain`.
  assert.equal(exit("garbage\n", 1, { grantSent: true }).kind, "uncertain");
  // A forged `exited` FINAL without Node's own readiness is never success.
  const forged = `PRG-HAC1 ${NONCE} FINAL kind=exited stage=settled\n`;
  assert.notEqual(exit(forged, WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT.exited).kind, "exited");
});

test("adapter: a forged, copied, or malformed grant is refused before anything runs, and the receipt names no selector", async () => {
  const forged = {
    authority: "client-attempt-only", selector: SHORT, sessionId: SESSION, workspace: "C:\\w", slotId: SLOT, launchId: "0".repeat(32),
    bootstrapGeneration: GENERATION, freshUntilMs: performance.now() + 4_000,
  } as unknown as WindowsClaudeAttachClientAttemptGrant;
  let owned = 0;
  const input = {
    grant: forged,
    expected: { launchId: "0".repeat(32), workspace: "C:\\w", slotId: SLOT, providerConversationId: SESSION, bootstrapGeneration: GENERATION, config: { basis: "config-dir" as const, dir: "C:\\c" } },
    powershellPath: IS_WINDOWS ? resolveWindowsClaudePowerShell()! : "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    owner: () => { owned += 1; return "grant" as const; },
  };
  for (const value of [input, { ...input, grant: { ...forged } }, { ...input, grant: null }, { ...input, grant: "grant" }]) {
    const bridge = startWindowsClaudeHeldAttachConpty(value as unknown as WindowsClaudeHeldAttachConptyInput);
    const ready = await bridge.ready;
    assert.equal(ready.kind, "unavailable");
    if (ready.kind !== "unavailable") continue;
    assert.equal(ready.receipt.kind, "not-created");
    assert.equal(ready.receipt.nodeRefusal, IS_WINDOWS ? "grant-unissued" : "unsupported-platform");
    assert.equal(ready.receipt.locatorSent, false);
    assert.ok(!JSON.stringify(await bridge.settled).includes(SHORT));
  }
  assert.equal(startWindowsClaudeHeldAttachConpty(null as never) !== undefined, true, "never throws");
  assert.equal(owned, 0, "the owner is never asked for a refused grant");
});

test("inert: no product module imports the adapter; it has no scenario, override, or fallback surface", () => {
  const root = join(__dirname, "..", "..", "src");
  const name = "native-windows-claude-held-attach-conpty.ts";
  const importers: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.name.endsWith(".ts") || entry.name === name) continue;
      if (/native-windows-claude-held-attach-conpty|startWindowsClaudeHeldAttachConpty/u.test(readFileSync(path, "utf8"))) importers.push(path);
    }
  };
  walk(root);
  // Only the coordinator's explicit internal bridge entry, which no product module imports (its own suite checks that).
  assert.deepEqual(importers, [join(root, "session-host", "native-windows-claude-held-attach-coordinator.ts")]);
  const code = readFileSync(join(root, "session-host", name), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
  // Not the synthetic bridge, the old launch boundary, the runner, the coordinator, the route store, or the launcher.
  assert.doesNotMatch(code, /windows-conpty-interactive-handoff|startWindowsConptyInteractiveBridge|startWindowsClaudeHeldAttachClient|buildWindowsClaudeHeldAttachClientLaunch/u);
  assert.doesNotMatch(code, /native-windows-claude-held-attach-coordinator|native-claude-attach-routing-store|createWindowsClaudeHeldContextRunner|native-cli-launch|instances|main"/u);
  assert.doesNotMatch(code, /scenario|impostor|Scenario|Impostor|scriptPath|argvOverride|imageOverride/u);
  assert.doesNotMatch(code, /node:fs|process\.kill|tasklist|Get-Process|Win32_Process|CreateToolhelp32Snapshot/u);
  // The one spawn is the reviewed helper; the selector is written exactly once, as the locator frame.
  assert.equal([...code.matchAll(/nodeSpawn\(/gu)].length, 1);
  assert.equal([...code.matchAll(/\{ kind: "locator", nonce, selector \}/gu)].length, 1);
  assert.equal([...code.matchAll(/claimWindowsClaudeAttachClientAttemptGrant\(/gu)].length, 1);
  assert.equal([...code.matchAll(/buildWindowsClaudePrivateAttachContextSource\(spec\)/gu)].length, 1);
  assert.match(code, /buildWindowsClaudeCustodySupervisorEnvironment\(process\.env, process\.env\.USERPROFILE\)/u);
  assert.deepEqual({ ...WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SPAWN_OPTIONS, stdio: [...WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SPAWN_OPTIONS.stdio] }, {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: false, shell: false,
  });
});

test("scripts: the helper and wrapper never assign a name the embedded context or interop sources own (PowerShell names are case-insensitive)", () => {
  const assigned = (source: string): Set<string> => new Set(
    [...source.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)=(?!=)|foreach\(\$([A-Za-z_][A-Za-z0-9_]*) in/gu)].map((m) => (m[1] ?? m[2])!.toLowerCase()),
  );
  const embedded = new Set([...assigned(WINDOWS_CLAUDE_HELD_CONTEXT_CONTEXT_SOURCE), ...assigned(WINDOWS_CLAUDE_HELD_CONTEXT_INTEROP_SOURCE)]);
  // The binder's documented inputs a consumer must define, and the one deliberate local shadow (`$CmdLine` = the
  // full private command line, set only inside the edge check before the reviewed parameter comparison).
  const shared = new Set(["z", "owned", "held", "imgh", "imgnt", "hproc", "cmdline", "k", "asm", "tb", "di", "dc", "df", "ti", "tn", "tf", "ty", "ta", "tj", "tv",
    // Temporaries the embedded sources never read after their own statement: the context's volume-check loop
    // variable and the interop's method-builder local.
    "r", "mb"]);
  for (const [label, template] of [["helper", WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SOURCE_TEMPLATE], ["wrapper", WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_TEMPLATE]] as const) {
    const own = template.replace(/__(?:BINDER|INTEROP|CONTEXT|OPERAND)__/gu, "");
    const clashes = [...assigned(own)].filter((name) => embedded.has(name) && !shared.has(name));
    assert.deepEqual(clashes, [], `${label} clashes with embedded names`);
  }
  // The wrapper's nonce and the helper's nonce are not single letters an embedded loop could reuse.
  assert.match(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_TEMPLATE, /^\$HwN='__NONCE__'/mu);
});

test("scripts: no script spells one variable in two cases (a function-local `$s` would shadow the helper's `$S`)", () => {
  for (const [label, template] of [
    ["helper", WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SOURCE_TEMPLATE],
    ["wrapper", WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_TEMPLATE],
    ["bootstrap", WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_BOOTSTRAP_TEMPLATE],
    ["wrapper bootstrap", WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_BOOTSTRAP_TEMPLATE],
  ] as const) {
    const spellings = new Map<string, Set<string>>();
    for (const m of template.replace(/__(?:BINDER|INTEROP|CONTEXT|OPERAND)__/gu, "").matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)\b(?!:)/gu)) {
      const key = m[1]!.toLowerCase();
      const set = spellings.get(key) ?? new Set<string>();
      set.add(m[1]!);
      spellings.set(key, set);
    }
    assert.deepEqual([...spellings.values()].filter((set) => set.size > 1).map((set) => [...set]), [], `${label} case variants`);
  }
});

test("cutoff: one value rounded down to whole microseconds; its text parses back to exactly that value and never later", () => {
  for (const ms of [1_833_545_477.6259999, 1_833_545_477.625, 12.0009999999, 4_999.9999995, 7.5, 1e9 + 0.0004]) {
    const cutoff = windowsClaudeHeldAttachConptyCutoff(ms);
    assert.match(cutoff.text, /^[0-9]+\.[0-9]{3}$/u);
    assert.equal(Number(cutoff.text), cutoff.value, "both sides use one value");
    assert.ok(cutoff.value <= ms, `${cutoff.text} <= ${ms}`);
    assert.ok(ms - cutoff.value < 0.001 + 1e-6, "rounded by less than a microsecond step");
    // Re-rounding the serialized value never moves it later.
    assert.ok(windowsClaudeHeldAttachConptyCutoff(cutoff.value).value <= cutoff.value);
  }
  assert.equal(windowsClaudeHeldAttachConptyCutoff(12.0009999999).text, "12.000");
  assert.throws(() => windowsClaudeHeldAttachConptyCutoff(Number.NaN));
  assert.throws(() => windowsClaudeHeldAttachConptyCutoff(Number.MAX_VALUE), /cutoff out of range/u);
});

/** JavaScript replay of the helper's HfGuard over byte-identical latin1 text (same patterns, same order). */
function guardReplay(chunks: readonly string[], selector: string): { forwarded: string; stopped: string | undefined; held: string } {
  const full = new RegExp(windowsClaudeHeldAttachConptySelectorPattern(selector, "full"), "i");
  const partial = new RegExp(windowsClaudeHeldAttachConptySelectorPattern(selector, "partial"), "i");
  let hold = "";
  let forwarded = "";
  for (const chunk of chunks) {
    const text = hold + chunk;
    if (full.test(text)) return { forwarded, stopped: "terminal-selector", held: "" };
    const match = partial.exec(text);
    const cut = match === null ? text.length : match.index;
    if (text.length - cut > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_HOLD_MAX) return { forwarded, stopped: "terminal-hold", held: "" };
    forwarded += text.slice(0, cut);
    hold = text.slice(cut);
  }
  return { forwarded, stopped: undefined, held: hold };
}

test("selector guard: detected across reads, escapes, line breaks, ASCII and Unicode padding, and case; withheld prefixes never reach the terminal", () => {
  const variants = [
    SHORT,
    "7c5d\u001b[1mcf5d",
    "7c5d\u001b[1m\r\n \t  cf5d",
    "7c5d  cf5d",
    "7c5d\u00a0cf5d",
    "7c5d\u2003cf5d",
    "7c5d\u200bcf5d",
    "7c5d\ufeffcf5d",
    "7c5d\r\n   \u00a0\u202fcf5d",
    "7c5d\u001b[0m\u001b[1mcf5d",
    "7c5d\r\ncf5d",
    "7c\u001b]0;title\u0007" + "5dcf5d",
    "7C5DCF5D",
    "7c5d\u001b[38;5;214mc\u001b[2Cf5d".replace("\u001b[2C", ""),
  ];
  for (const variant of variants) {
    // The guard sees a latin1 view of the UTF-8 bytes ConPTY emits; every split, including inside a multi-byte character.
    const stream = Buffer.from(`\u001b[7mbanner\u001b[0m\r\nERR unknown attach target ${variant}\u001b[0m\r\n`, "utf8").toString("latin1");
    for (let a = 1; a < stream.length; a += 1) {
      for (const b of [a + 1, a + 3, stream.length]) {
        const chunks = [stream.slice(0, a), stream.slice(a, b), stream.slice(b)].filter((chunk) => chunk.length > 0);
        const result = guardReplay(chunks, SHORT);
        assert.equal(result.stopped, "terminal-selector", `${JSON.stringify(variant)} split ${a}/${b}`);
        // Nothing forwarded carries any prefix of the selector's first four characters.
        assert.ok(!result.forwarded.toLowerCase().includes("7c5d"), `${JSON.stringify(variant)} split ${a}/${b}: ${JSON.stringify(result.forwarded)}`);
      }
    }
  }
  // Ordinary output, including partial look-alikes, is forwarded unchanged once nothing could complete it.
  const ordinary = ["\u001b[7mPRG\u001b[0m 7c5d", "cf5e and 7c5dcf5", "e done\r\n"];
  const clean = guardReplay(ordinary, SHORT);
  assert.equal(clean.stopped, undefined);
  assert.equal(clean.forwarded + clean.held, ordinary.join(""), "nothing is lost; only a possible prefix is withheld");
  assert.equal(clean.held, "", "a broken prefix is released as soon as it cannot complete");
  // A trailing possible prefix is withheld (released by the helper only at the final pseudoconsole EOF).
  const trailing = guardReplay(["output 7c5d\u001b[1"], SHORT);
  assert.equal(trailing.forwarded, "output ");
  assert.equal(trailing.held, "7c5d\u001b[1");
  // An unbounded withheld tail fails closed.
  assert.equal(guardReplay(["7c5d" + "\u001b[0m".repeat(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_HOLD_MAX)], SHORT).stopped, "terminal-hold");
  // The helper builds the identical patterns at run time and forwards only through the guard.
  assert.match(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SOURCE_TEMPLATE, /if\(\$S\.Live -or \$S\.Draining\)\{HfGuard \$st\.Buf \$n;continue\}/u);
  assert.equal([...WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SOURCE_TEMPLATE.matchAll(/HfForward \$st\.Buf/gu)].length, 0);
});

const latin1Of = (text: string): string => Buffer.from(text, "utf8").toString("latin1");
const inInvisibleTable = (cp: number): boolean => WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INVISIBLE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);

test("terminal grammar: one closed table covers every White_Space and Default_Ignorable code point in every plane, exactly, with every UTF-8 split point", () => {
  const ranges = WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INVISIBLE_RANGES;
  for (let index = 0; index < ranges.length; index += 1) {
    const [lo, hi] = ranges[index]!;
    assert.ok(lo <= hi && (index === 0 || lo > ranges[index - 1]![1] + 1), `ranges sorted, disjoint, and merged at ${lo.toString(16)}`);
    assert.ok(hi < 0xd800 || lo > 0xdfff, "no surrogate");
    assert.ok(lo !== 0x1b && !(lo < 0x1b && hi >= 0x1b), "ESC only introduces escapes");
  }
  // Exact token and incomplete forms, without case folding (the guard's case-insensitive use only ever adds matches).
  const token = new RegExp(`^${WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_IGNORABLE}$`);
  const incomplete = new RegExp(`^${WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INCOMPLETE}$`);
  const property = /[\p{White_Space}\p{Default_Ignorable_Code_Point}]/u;
  const control = /\p{Cc}/u;
  let members = 0;
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const char = String.fromCodePoint(cp);
    const listed = inInvisibleTable(cp);
    if (property.test(char)) assert.ok(listed, `U+${cp.toString(16)} (White_Space or Default_Ignorable) is in the table`);
    if (listed) assert.ok(property.test(char) || control.test(char), `U+${cp.toString(16)} in the table is a property member or a control`);
    const bytes = latin1Of(char);
    assert.equal(token.test(bytes), listed, `U+${cp.toString(16)}: the complete encoding is a token exactly when listed`);
    if (!listed) continue;
    members += 1;
    // Every split point: each proper prefix is an incomplete token and not a complete one.
    for (let cut = 1; cut < bytes.length; cut += 1) {
      assert.ok(incomplete.test(bytes.slice(0, cut)), `U+${cp.toString(16)} prefix ${cut}`);
      assert.ok(!token.test(bytes.slice(0, cut)), `U+${cp.toString(16)} prefix ${cut} is not complete`);
    }
  }
  assert.ok(members > 4_200, `${members} invisible code points`);
  // Escape forms: complete sequences are tokens; every proper prefix is incomplete.
  for (const escape of ["\u001b[0m", "\u001b[38;5;214m", "\u001b[?25l", "\u001b]0;title\u0007", "\u001b]8;;x\u001b\\", "\u001bP1$r0m\u001b\\", "\u001b_app\u0007",
    "\u001b^pm\u001b\\", "\u001bXsos\u0007", "\u001b(B", "\u001b#8", "\u001b7", "\u001b8", "\u001b=", "\u001bM", "\u001bc", "\u001b\\"]) {
    assert.ok(token.test(escape), JSON.stringify(escape));
    for (let cut = 1; cut < escape.length; cut += 1) assert.ok(incomplete.test(escape.slice(0, cut)), `${JSON.stringify(escape)} prefix ${cut}`);
  }
  // Visible text, combining marks, and bare continuation bytes are never ignorable.
  for (const visible of [latin1Of("a"), latin1Of("7"), latin1Of("̀"), latin1Of("⠀"), latin1Of("０"), latin1Of("͏").slice(1), "\u001b"]) {
    assert.ok(!token.test(visible), JSON.stringify(visible));
  }
});

test("selector guard: every invisible range endpoint, both of its planes' encodings, and every split point between selector halves fails closed; ordinary VT streams", () => {
  const separators: string[] = [];
  for (const [lo, hi] of WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INVISIBLE_RANGES) {
    for (const cp of new Set([lo, hi])) if (cp !== 0x1b) separators.push(String.fromCodePoint(cp));
  }
  // Mixed runs across planes and escapes, including the exact cycle-4 cases (U+034F, split supplementary ignorables).
  separators.push("͏", "\u{e0001}\u{1d173}", "\u{e0100}‍\u{1bca0}", "\u001b7͏\u001b8", "\u001bP1$r\u001b\\\u{e007f}", "\u000b\u000c\u0085ㅤ");
  for (const separator of separators) {
    const stream = latin1Of(`\u001b[7mbanner\u001b[0m\r\nERR unknown attach target 7c5d${separator}cf5d\u001b[0m\r\n`);
    for (let a = 1; a < stream.length; a += 1) {
      for (const b of [a + 1, a + 2, a + 3, stream.length]) {
        const chunks = [stream.slice(0, a), stream.slice(a, b), stream.slice(b)].filter((chunk) => chunk.length > 0);
        const result = guardReplay(chunks, SHORT);
        const label = `${JSON.stringify(separator)} split ${a}/${b}`;
        assert.equal(result.stopped, "terminal-selector", label);
        assert.ok(!result.forwarded.toLowerCase().includes("7c5d") && !result.forwarded.toLowerCase().includes("cf5d"), `${label}: neither half forwarded`);
      }
    }
  }
  // Ordinary VT with invisible characters, single-character escapes, and strings streams unchanged, chunk by chunk.
  const ordinary = latin1Of("\u001b7\u001b[2J\u001b]0;t\u0007ok͏\u{e0001} 7c5d\u001b8 done \u001bP1$r\u001b\\7c5dc​f5e\r\n");
  for (let a = 1; a < ordinary.length; a += 1) {
    const result = guardReplay([ordinary.slice(0, a), ordinary.slice(a)], SHORT);
    assert.equal(result.stopped, undefined, `split ${a}`);
    assert.equal(result.forwarded, ordinary, `split ${a}: nothing withheld once nothing can complete`);
  }
});

test("scripts: a pulled client handle is a candidate until admitted and is never terminated by handle before that", () => {
  const source = WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SOURCE_TEMPLATE;
  const admit = source.indexOf("$r=HaClientAdmit $Cand");
  const own = source.indexOf("$S.Cli=$Cand");
  assert.ok(admit > 0 && own > admit, "the candidate becomes the owned client only after admission");
  assert.equal([...source.matchAll(/\$S\.Cli=\$Cand/gu)].length, 1);
  assert.match(source, /if\(\$r\)\{\$F\.admit=\$r;\$cc1=HfClose \$hc;\$cc2=HfClose \$htt;/u, "a rejected candidate's handles are only closed");
  // Teardown terminates by handle only the owned client; everything else settles through the owned jobs and wrapper.
  assert.equal([...source.matchAll(/TerminateProcess\(\$S\.Cli\.P/gu)].length, 1);
  assert.equal([...source.matchAll(/TerminateProcess\(\$Cand|TerminateProcess\(\$hc/gu)].length, 0);
  // The edge check re-reads the client job's kill-on-close limit and requires exactly the admitted client in it.
  assert.match(source, /'job-limit'/u);
  assert.match(source, /'job-exclusive'/u);
});

test("platform: off Windows the adapter refuses before anything runs", { skip: IS_WINDOWS ? "Windows host" : false }, async () => {
  const ready = await startWindowsClaudeHeldAttachConpty({} as never).ready;
  assert.equal(ready.kind, "unavailable");
});

/* --------------------------------------------------------------- native */

const creator = IS_WINDOWS
  ? require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
    createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
  }
  : undefined;

const production = (): PeerStatePermissionPolicy => createPeerStatePermissionPolicy({ platform: "win32" });
const storage = (): NativeClaudeAttachStorageOptions => ({ windowsPermissions: production() });

function provenParent(): string {
  for (const candidate of [tmpdir(), process.env.LOCALAPPDATA]) {
    if (!candidate) continue;
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      continue;
    }
    if (proveWindowsNativeMcpAncestry(canonical, production()) === "proven") return canonical;
  }
  return assert.fail("the unmodified policy proved neither the temporary directory nor LOCALAPPDATA");
}

interface Fixture {
  readonly root: string;
  readonly exe: string;
  readonly workspace: string;
  readonly configDir: string;
  readonly mutableConfigDir: string;
  readonly stateRoot: string;
  readonly seed: NativeClaudeAttachSeed;
}

let sharedFixture: Promise<Fixture> | undefined;
let ownedRoot: string | undefined;
const sentinels: Array<ReturnType<typeof spawn>> = [];

function fixture(): Promise<Fixture> {
  sharedFixture ??= makeFixture();
  return sharedFixture;
}

after(() => {
  for (const child of sentinels) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  if (ownedRoot === undefined) return;
  rmSync(ownedRoot, { recursive: true, force: true });
  assert.equal(existsSync(ownedRoot), false, "the owned fixture root was removed");
});

async function makeFixture(): Promise<Fixture> {
  ownedRoot = mkdtempSync(join(provenParent(), "prg-wha-cp-"));
  const root = join(ownedRoot, "fixture");
  assert.deepEqual(creator!.createPrivateStateDirectory(root), { outcome: "created-protected" });
  assert.equal(realpathSync.native(root), root);
  const bin = join(root, "bin");
  const workspace = join(root, "workspace");
  const configDir = join(root, "config");
  const mutableConfigDir = join(root, "config-mutable");
  for (const path of [bin, workspace, configDir, mutableConfigDir]) mkdirSync(path);
  writeFileSync(join(workspace, ANCHOR_NAME), "workspace anchor\n");
  writeFileSync(join(configDir, ".claude.json"), "{\"fixture\":true}\n");
  writeFileSync(join(mutableConfigDir, ".claude.json"), "{\"fixture\":\"mutable\"}\n");
  const row = {
    pid: 4242, id: SHORT, cwd: workspace, kind: "background", startedAt: 1_796_000_000_000, sessionId: SESSION,
    name: "flaky-test-fix", status: "idle", state: "done",
  };
  const exe = join(bin, "fixture.exe");
  writeFileSync(exe, syntheticClaudeAttachImage(VERSION_STDOUT, `${JSON.stringify([row], null, 2)}\n`));
  const stateRoot = join(root, "session-host");
  assert.deepEqual(creator!.createPrivateStateDirectory(stateRoot), { outcome: "created-protected" });
  const created = await createNativeClaudeAttachSeed(stateRoot, {}, storage());
  assert.equal(created.status, "created", JSON.stringify(created));
  if (created.status !== "created") throw new Error("unreachable");
  const input = {
    workspace, slotId: SLOT, providerConversationId: SESSION,
    mcpBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, type: "native_mcp_bootstrap", socketPath: PIPE, generation: GENERATION,
      instanceId: "11111111-2222-4333-8444-555555555555", backend: "claude", token: "a".repeat(64),
    },
    statusBootstrap: {
      version: NATIVE_CLAUDE_ATTACH_ROUTE_VERSION, socketPath: PIPE, generation: GENERATION,
      instanceId: "22222222-3333-4444-8555-666666666666", backend: "claude", token: "b".repeat(64),
    },
  } as NativeClaudeAttachRouteInput;
  assert.deepEqual(await writeNativeClaudeAttachRoute(stateRoot, created.seed, input, {}, storage()), { status: "published", revision: 1 });
  return { root, exe, workspace, configDir, mutableConfigDir, stateRoot, seed: created.seed };
}

function nativeSourceEnv(): Record<string, string> {
  const source: Record<string, string> = {};
  for (const name of ["SystemRoot", "SystemDrive", "windir", "TEMP", "TMP"]) {
    const value = process.env[name];
    if (value !== undefined) source[name] = value;
  }
  return source;
}

const UNAVAILABLE: NativeClaudeAttachRouteReadResult = Object.freeze({ status: "unavailable", reason: "unreadable" });

function seedPathOf(fx: Fixture): string {
  const path = nativeClaudeAttachSeedPath(fx.stateRoot, fx.seed.launchId);
  assert.ok(path !== undefined);
  return path;
}

const runners = new Map<string, ReturnType<typeof createWindowsClaudeHeldContextRunner>>();

interface Issued {
  readonly grant: WindowsClaudeAttachClientAttemptGrant;
  readonly freshUntil: number;
  readonly observedAt: number;
  readonly committedAt: number;
  readonly reads: readonly number[];
}

/** One genuine observation, mint, and commit; the grant is the exact object the commitment issued. */
async function issue(fx: Fixture, configDir = fx.configDir): Promise<Issued> {
  const powershellPath = resolveWindowsClaudePowerShell()!;
  let runner = runners.get(powershellPath);
  if (runner === undefined) {
    runner = createWindowsClaudeHeldContextRunner({ powershellPath });
    runners.set(powershellPath, runner);
  }
  const stats = lstatSync(fx.exe, { bigint: true });
  assert.ok(windowsClaudeTargetAncestors(fx.exe) !== null);
  const observation: WindowsClaudeHeldContextInventoryObservation = await observeWindowsNativeClaudeHeldContextInventory({
    file: fx.exe,
    identity: { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, ctimeNs: stats.ctimeNs },
    env: { ...nativeSourceEnv(), CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_API_KEY: "sk-ant-fixture-never-forwarded" },
    cwdMode: "held-workspace",
    cwd: fx.workspace,
    sessionId: SESSION,
    workspace: fx.workspace,
    workspaceAnchor: ANCHOR_NAME,
    runner,
    timeoutMs: 30_000,
  });
  const observedAt = performance.now();
  assert.equal(observation.observation, "held-context-inventory", JSON.stringify(observation));
  const freshUntil = windowsNativeClaudeAttachSelectorFreshUntil(observation);
  assert.ok(freshUntil !== undefined && freshUntil <= observedAt + FRESHNESS_MS);
  const target = { launchId: fx.seed.launchId, workspace: fx.workspace, slotId: SLOT, providerConversationId: SESSION };
  // The coordinator's own bounded Windows reader over the owned seed (the commitment's injected reader seam).
  const helperEnvironment = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
  assert.ok(helperEnvironment !== undefined);
  const reads: number[] = [];
  const readRoute = async (launchId: string): Promise<NativeClaudeAttachRouteReadResult> => {
    const started = performance.now();
    try {
      if (launchId !== fx.seed.launchId) return UNAVAILABLE;
      const read = await readNativeClaudeAttachRouteWindowsBounded(seedPathOf(fx), {
        deadlineMs: NATIVE_CLAUDE_ATTACH_WINDOWS_READ_MAX_DEADLINE_MS, powershellPath, helperEnvironment,
      });
      return read.status === "loaded" ? { status: "loaded", route: read.route } : UNAVAILABLE;
    } finally {
      reads.push(performance.now() - started);
    }
  };
  const minted = await mintWindowsNativeClaudeAttachSelectorCommitment({ observation, target, readRoute });
  if (minted.status !== "minted") return assert.fail(`mint ${minted.reason} reads=${reads.map(ms).join(",")}`);
  const committed = await consumeWindowsNativeClaudeAttachSelectorCommitment({ token: minted.token });
  if (committed.status !== "committed") return assert.fail(`commit ${committed.reason} reads=${reads.map(ms).join(",")}`);
  assert.equal(committed.grant.freshUntilMs, freshUntil, "the grant carries the observation's own freshness instant");
  return { grant: committed.grant, freshUntil, observedAt, committedAt: performance.now(), reads };
}

/** Where the unchanged freshness window went (issue instant = freshUntil - 5000 ms on performance.now). */
function budget(issued: Issued, receipt?: WindowsClaudeHeldAttachConptyReceipt): string {
  const issuedAt = issued.freshUntil - FRESHNESS_MS;
  return `issue→observed ${ms(issued.observedAt - issuedAt)}, observed→committed ${ms(issued.committedAt - issued.observedAt)} (route reads ${issued.reads.map(ms).join(" + ")}), `
    + `left at commit ${ms(issued.freshUntil - issued.committedAt)}, helper spawn→CLIENT ${receipt?.timing.clientMs ?? "-"} ms, decision ${receipt?.decision ?? "-"}`;
}

function inputFor(fx: Fixture, issued: Issued, overrides: Partial<WindowsClaudeHeldAttachConptyInput> = {}, configDir = fx.configDir): WindowsClaudeHeldAttachConptyInput {
  return {
    grant: issued.grant,
    expected: {
      launchId: fx.seed.launchId, workspace: fx.workspace, slotId: SLOT, providerConversationId: SESSION, bootstrapGeneration: GENERATION,
      config: { basis: "config-dir", dir: configDir },
    },
    powershellPath: resolveWindowsClaudePowerShell()!,
    owner: () => "grant",
    cols: COLS,
    rows: ROWS,
    ...overrides,
  };
}

/** Plain text of VT output (CSI, OSC, and other escapes removed). */
function plain(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
    .replace(/\u001b[@-_]/gu, "");
}

/** Whether `text` carries `secret` (exact token for an all-digit secret). */
function carries(text: string, secret: string): boolean {
  return /^[0-9]+$/u.test(secret) ? new RegExp(`(?:^|[^0-9])${secret}(?:$|[^0-9])`, "u").test(text) : text.includes(secret);
}

function assertNoSelector(label: string, ...values: unknown[]): void {
  for (const value of values) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    assert.ok(!carries(text, SHORT), `${label}: no selector`);
  }
}

function assertZeroResume(receipt: WindowsClaudeHeldAttachConptyReceipt, label: string): void {
  assert.equal(receipt.facts.resumed ?? "0", "0", `${label}: zero resume`);
  assert.equal(receipt.facts.clientResumeAttempted, undefined, `${label}: no resume attempted`);
  assert.equal(receipt.facts.resumeCount ?? "0", "0", `${label}: resume count`);
}

function assertSettled(receipt: WindowsClaudeHeldAttachConptyReceipt, label: string): void {
  for (const key of ["jobEmpty", "supEmpty", "pipeClosed", "pipeIoSettled", "termClosed", "termIoSettled", "pcClosed", "ptyEof", "handlesClosed", "procsSignalled"]) {
    assert.equal(receipt.facts[key], "1", `${label}: ${key}`);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms: number, label: string): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() >= end) assert.fail(`${label}: not reached within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Wait for the client banner; on failure, report the settled receipt (bounded) instead of a bare timeout. */
async function bannerOrReceipt(bridge: { readonly settled: Promise<WindowsClaudeHeldAttachConptyReceipt> }, output: () => string): Promise<void> {
  try {
    await waitFor(() => plain(output()).includes("READY"), 10_000, "client banner");
  } catch {
    const receipt = await Promise.race([bridge.settled, new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), 20_000); })]);
    assert.fail(`client banner not reached; output ${JSON.stringify(output().slice(-400))}; receipt ${JSON.stringify(receipt)}`);
  }
}

/** Registered as soon as readiness is observed: an early assertion failure still detaches and awaits settlement. */
function settleOnExit(t: { after(fn: () => Promise<void>): void }, bridge: { readonly settled: Promise<WindowsClaudeHeldAttachConptyReceipt> }, ready: Awaited<ReturnType<typeof startWindowsClaudeHeldAttachConpty>["ready"]>): void {
  t.after(async () => {
    if (ready.kind === "resumed") ready.pty.kill();
    await bridge.settled;
  });
}

/** Kill the owned sentinel and wait for its close. */
async function stopSentinel(sentinel: ReturnType<typeof spawn>): Promise<void> {
  if (sentinel.exitCode !== null || sentinel.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => { sentinel.once("close", () => resolve()); });
  sentinel.kill();
  await closed;
}

test("native: the rendered helper, wrapper, bootstrap, and argv never carry the selector", native, async () => {
  const fx = await fixture();
  const issued = await issue(fx);
  const env = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
  assert.ok(env !== undefined);
  const launch = buildWindowsClaudeHeldAttachConptyLaunch({
    powershellPath: resolveWindowsClaudePowerShell()!, spec: issued.grant.heldContext, counterDeadlineMs: counterMs() + 4_000, nonce: NONCE,
    pipeName: `prg-hac1-c-${NONCE}`, terminalPipeName: `prg-hac1-t-${NONCE}`, nodePath: process.execPath, env, cols: COLS, rows: ROWS,
  });
  const decodedArgs = Buffer.from(launch.args.at(-1)!, "base64").toString("utf16le");
  assertNoSelector("render", launch.source, launch.wrapperSource, launch.wrapperBootstrap, launch.startupFrame.toString("latin1"), launch.args.join(" "), decodedArgs);
  assert.equal(launch.clientCwd, fx.workspace);
  assert.equal(launch.clientFile, fx.exe);
  assert.ok(launch.heldObjects > 0);
  // The wrapper's final command line stays under the CreateProcess bound even with the largest PID and creation.
  const bootstrap = launch.wrapperBootstrap.replace("@@SRV_PID@@", "4294967295").replace("@@SRV_CT@@", "99999999999999999999");
  assert.ok(`"${launch.file}" -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(bootstrap, "utf16le").toString("base64")}`.length <= 32_766);
  // The grant was rendered from, never claimed: it remains issued, so the adapter still accepts it once (vetoed here).
  const vetoed = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, { owner: () => "veto" })).settled;
  assert.equal(vetoed.kind, "vetoed", JSON.stringify(vetoed));
});

test("native: exact held resume — suspended client params, genuine VT, CWD/PWD, input, natural exit, and no replay", native, async (t) => {
  const fx = await fixture();
  const issued = await issue(fx);
  const progress: string[] = [];
  let reportDeadline = 0;
  const bridge = startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, {
    owner: (report) => { reportDeadline = report.deadlineCounterMs; return "grant"; },
    onProgress: ({ record }) => { progress.push(`${record.tag} ${JSON.stringify(record.facts)}`); },
  }));
  const ready = await bridge.ready;
  settleOnExit(t, bridge, ready);
  if (ready.kind !== "resumed") {
    assert.fail(`not resumed (${budget(issued, ready.receipt)}): ${JSON.stringify(ready.receipt)}`);
  }
  const resumedAt = performance.now();
  let output = "";
  ready.pty.onData((data) => { output += data; });
  await bannerOrReceipt(bridge, () => output);
  const text = plain(output);
  assert.ok(output.includes("\u001b["), "genuine VT from the pseudoconsole");
  assert.ok(text.includes(SYNTHETIC_CLAUDE_ATTACH_BANNER), "the client's banner");
  assert.ok(text.includes(`CWD=${fx.workspace}`), `exact cwd: ${JSON.stringify(text)}`);
  assert.ok(text.includes(`PWD=${fx.workspace}`), `exact PWD: ${JSON.stringify(text)}`);
  ready.pty.write("hello\r");
  await waitFor(() => plain(output).split("hello").length >= 3, 10_000, "echoed input");
  ready.pty.write("q\r");
  const receipt = await bridge.settled;
  assert.equal(receipt.kind, "exited", JSON.stringify(receipt));
  assert.equal(receipt.facts.clientExitObserved, "1", "the owned client exited naturally");
  assert.equal(receipt.facts.clientExit, undefined, "the provider's exit value stays private");
  assert.equal(receipt.facts.edgeExact, "1", "every admission check repeated at the resume edge");
  assert.equal(receipt.facts.clientExact, "1");
  assert.equal(receipt.facts.ctxReleased, "1");
  assert.equal(receipt.facts.resumeCount, "1");
  assertSettled(receipt, "exited");
  assertNoSelector("exited", receipt, output, progress.join("\n"), ready.launch);
  // The cutoff is the grant's own freshness instant, never extended.
  assert.equal(ready.launch.deadlineCounterMs, reportDeadline);
  assert.ok(ready.launch.resumedCounterMs < ready.launch.deadlineCounterMs, "resumed strictly before the cutoff");
  const margin = ready.launch.deadlineCounterMs - ready.launch.resumedCounterMs;
  t.diagnostic(`observation→commit ${ms(issued.committedAt - issued.observedAt)} (route reads ${issued.reads.map(ms).join(", ")}); commit→resumed ${ms(resumedAt - issued.committedAt)}; `
    + `observation→resumed ${ms(resumedAt - issued.observedAt)} of the ${FRESHNESS_MS} ms freshness bound; native resume ${ms(margin)} before the cutoff`);
  t.diagnostic(`budget: ${budget(issued, receipt)}`);
  t.diagnostic(`helper timing ${JSON.stringify(receipt.timing)}`);
  // No replay: the claimed grant is spent.
  const again = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued)).ready;
  assert.equal(again.kind, "unavailable");
  if (again.kind === "unavailable") assert.equal(again.receipt.nodeRefusal, "grant-unissued");
  assert.equal(readFileSync(join(fx.configDir, ".claude.json"), "utf8"), "{\"fixture\":true}\n");
});

test("native: detach terminates only the owned client; an unrelated sentinel survives", native, async (t) => {
  const fx = await fixture();
  const sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  sentinels.push(sentinel);
  await new Promise<void>((resolve, reject) => { sentinel.once("spawn", () => resolve()); sentinel.once("error", reject); });
  const issued = await issue(fx);
  const bridge = startWindowsClaudeHeldAttachConpty(inputFor(fx, issued));
  const ready = await bridge.ready;
  settleOnExit(t, bridge, ready);
  if (ready.kind !== "resumed") assert.fail(`not resumed (${budget(issued, ready.receipt)}): ${JSON.stringify(ready.receipt)}`);
  let output = "";
  ready.pty.onData((data) => { output += data; });
  await bannerOrReceipt(bridge, () => output);
  const clientPid = Number(ready.launch.clientPid);
  const wrapperPid = Number(ready.launch.wrapperPid);
  ready.pty.kill();
  const receipt = await bridge.settled;
  t.diagnostic(`budget: ${budget(issued, receipt)}; native resume ${ms(ready.launch.deadlineCounterMs - ready.launch.resumedCounterMs)} before the cutoff`);
  assert.equal(receipt.kind, "detached", JSON.stringify(receipt));
  assert.equal(receipt.facts.clientTerminated, "1");
  assert.equal(receipt.facts.clientExitObserved, undefined);
  assertSettled(receipt, "detached");
  assertNoSelector("detached", receipt, output);
  assert.equal(alive(clientPid), false, "the owned client ended");
  assert.equal(alive(wrapperPid), false, "the wrapper ended by protocol");
  assert.equal(receipt.facts.wrapExit, "0");
  assert.equal(alive(sentinel.pid!), true, "the unrelated sentinel survives");
  await stopSentinel(sentinel);
});

test("native: a client echoing its attach operand in fragments is stopped before any of it reaches the terminal", native, async (t) => {
  const fx = await fixture();
  // `e`: the real operand across an SGR change and an indented continuation ending in a no-break space; `u`: only
  // COMBINING GRAPHEME JOINER between the halves; `v`: only the supplementary default ignorables U+E0001 and U+1D173
  // (four-byte UTF-8 the pseudoconsole read may split anywhere) between the halves.
  for (const [command, label] of [["e", "sgr-continuation"], ["u", "grapheme-joiner"], ["v", "supplementary-ignorables"]] as const) {
    const issued = await issue(fx);
    const bridge = startWindowsClaudeHeldAttachConpty(inputFor(fx, issued));
    const ready = await bridge.ready;
    settleOnExit(t, bridge, ready);
    if (ready.kind !== "resumed") assert.fail(`${label}: not resumed (${budget(issued, ready.receipt)}): ${JSON.stringify(ready.receipt)}`);
    let output = "";
    let raw = Buffer.alloc(0);
    ready.pty.onData((data) => { output += data; raw = Buffer.concat([raw, Buffer.from(data, "utf8")]); });
    // Ordinary VT still streams through the guard.
    await bannerOrReceipt(bridge, () => output);
    assert.ok(output.includes("\u001b["), `${label}: genuine VT passes the guard`);
    assert.ok(plain(output).includes(`CWD=${fx.workspace}`), label);
    ready.pty.write(`${command}\r`);
    // Bounded: a missed echo leaves the client running, so fail promptly; the registered teardown detaches and awaits it.
    const receipt = await Promise.race([
      bridge.settled,
      new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error(`${label}: the guard did not stop the session within 20000 ms`)), 20_000).unref(); }),
    ]);
    t.diagnostic(`operand echo ${label}: ${receipt.kind}/${receipt.stage} guard=${receipt.facts.terminalGuard} nodeRefusal=${receipt.nodeRefusal} vtOutBytes=${receipt.facts.vtOutBytes}`);
    assert.equal(receipt.kind, "failed", `${label}: ${JSON.stringify(receipt)}`);
    assert.equal(receipt.stage, "terminal-selector", label);
    assert.equal(receipt.facts.terminalGuard, "selector", `${label}: the helper's guard stopped it before any terminal frame`);
    assert.equal(receipt.facts.resumed, "1", label);
    assertSettled(receipt, label);
    // Neither half, nor any selector prefix of four or more characters, reached a listener (decoded or raw bytes).
    const marker = "ERR unknown attach target";
    for (const view of [output, plain(output), raw.toString("latin1")]) {
      assertNoSelector(`${label} terminal`, view);
      // Halves are looked for after the client's error marker (an unrelated random path could contain four hex chars).
      const after = view.includes(marker) ? view.slice(view.indexOf(marker)) : view.slice(view.lastIndexOf("READY"));
      for (const part of [SHORT.slice(0, 4), SHORT.slice(4)]) assert.ok(!after.toLowerCase().includes(part), `${label}: no ${part.length}-char half after the marker`);
    }
    assertNoSelector(`${label} receipt`, receipt);
  }
});

test("native: a veto, a cancellation, an expired grant at the native edge, and a changed configuration resume nothing", native, async (t) => {
  const fx = await fixture();

  // Veto, after proving the holds during the decision window.
  {
    const issued = await issue(fx);
    const tried: string[] = [];
    const receipt = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, {
      owner: () => {
        const attempts: Array<[string, () => void]> = [
          ["delete anchor", () => unlinkSync(join(fx.workspace, ANCHOR_NAME))],
          ["rename workspace", () => renameSync(fx.workspace, `${fx.workspace}-moved`)],
          ["rename image", () => renameSync(fx.exe, `${fx.exe}.moved`)],
          ["write config", () => writeFileSync(join(fx.configDir, ".claude.json"), "{\"changed\":true}\n")],
        ];
        for (const [label, attempt] of attempts) {
          try {
            attempt();
            tried.push(`${label}: SUCCEEDED`);
          } catch {
            tried.push(`${label}: refused`);
          }
        }
        return "veto";
      },
    })).settled;
    assert.deepEqual(tried, ["delete anchor: refused", "rename workspace: refused", "rename image: refused", "write config: refused"], "every held object resisted change during the decision");
    assert.equal(receipt.kind, "vetoed", JSON.stringify(receipt));
    assert.equal(receipt.decision, "veto");
    assert.equal(receipt.grantSent, false);
    assertZeroResume(receipt, "veto");
    assertSettled(receipt, "veto");
    assertNoSelector("veto", receipt);
  }

  // Cancellation inside the decision (the owner aborts and then answers grant): the grant is never written.
  {
    const issued = await issue(fx);
    const controller = new AbortController();
    const receipt = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, {
      signal: controller.signal,
      owner: () => { controller.abort(); return "grant"; },
    })).settled;
    assert.equal(receipt.kind, "cancelled", JSON.stringify(receipt));
    assert.equal(receipt.grantSent, false);
    assert.equal(receipt.decision, "cancelled");
    assertZeroResume(receipt, "cancel");
    assertSettled(receipt, "cancel");
  }

  // The same, with an EARLIER abort listener that stops immediate propagation: the suppressed event cannot let the
  // grant through. Exactly one cancellation is sealed as the last control input (the helper records the cancel, not
  // a closed stdin, a trailing frame, or a grant) and nothing resumes.
  {
    const issued = await issue(fx);
    const controller = new AbortController();
    let suppressed = 0;
    controller.signal.addEventListener("abort", (event) => { suppressed += 1; event.stopImmediatePropagation(); });
    let asked = 0;
    let ownerSignalAborted: boolean | undefined;
    const progress: string[] = [];
    const receipt = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, {
      signal: controller.signal,
      onProgress: ({ record }) => { progress.push(record.tag); },
      owner: (_report, control) => {
        asked += 1;
        controller.abort();
        ownerSignalAborted = control.signal.aborted;
        return "grant";
      },
    })).settled;
    t.diagnostic(`suppressed abort: ${receipt.kind}/${receipt.stage} decision=${receipt.decision} cause=${receipt.facts.cause} progress=${progress.join(",")}`);
    assert.equal(suppressed, 1, "the earlier listener ran and stopped propagation");
    assert.equal(asked, 1, "the owner was asked once");
    assert.equal(ownerSignalAborted, true, "the protected listener still observed the abort synchronously");
    assert.equal(receipt.kind, "cancelled", JSON.stringify(receipt));
    assert.equal(receipt.stage, "decide", JSON.stringify(receipt));
    assert.equal(receipt.decision, "cancelled");
    assert.equal(receipt.grantSent, false, "no grant frame was written");
    assert.equal(receipt.facts.cause, "cancel", "the helper read exactly the one sealed cancellation");
    assert.equal(receipt.facts.decision, undefined, "the helper never received a grant");
    assert.equal(receipt.facts.control, undefined, "no trailing, duplicate, or malformed control frame");
    assert.equal(receipt.facts.t_granted, undefined);
    assert.ok(!progress.includes("GRANTED") && !progress.includes("RESUMED"), progress.join(","));
    assertZeroResume(receipt, "suppressed abort");
    assertSettled(receipt, "suppressed abort");
    assertNoSelector("suppressed abort", receipt, progress.join("\n"));
  }

  // Expiry BEFORE the grant write (deterministic): the owner answers grant only after the one cutoff, so Node seals
  // the decision with the cancellation and no GRANT line ever reaches the helper.
  {
    const issued = await issue(fx);
    let past = Number.NaN;
    const receipt = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, {
      owner: (report) => {
        while (counterMs() <= report.deadlineCounterMs + 1) { /* bounded busy wait past the cutoff */ }
        past = counterMs() - report.deadlineCounterMs;
        return "grant";
      },
    })).settled;
    t.diagnostic(`grant answered ${past.toFixed(2)} ms after the cutoff: ${receipt.kind}/${receipt.stage} decision=${receipt.decision} cause=${receipt.facts.cause}`);
    assert.equal(receipt.decision, "late", JSON.stringify(receipt));
    assert.equal(receipt.grantSent, false, "nothing but the cancellation was written");
    assert.equal(receipt.kind, "cancelled", JSON.stringify(receipt));
    assert.equal(receipt.facts.decision, undefined, "the helper never received a grant");
    assertZeroResume(receipt, "expired before the grant write");
    assertSettled(receipt, "expired before the grant write");
  }

  // A VETO answered after the cutoff is not written either: Node records `late` and seals only the cancellation.
  {
    const issued = await issue(fx);
    let past = Number.NaN;
    const receipt = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, {
      owner: (report) => {
        while (counterMs() <= report.deadlineCounterMs + 1) { /* bounded busy wait past the cutoff */ }
        past = counterMs() - report.deadlineCounterMs;
        return "veto";
      },
    })).settled;
    t.diagnostic(`veto answered ${past.toFixed(2)} ms after the cutoff: ${receipt.kind}/${receipt.stage} decision=${receipt.decision} cause=${receipt.facts.cause}`);
    assert.equal(receipt.decision, "late", JSON.stringify(receipt));
    assert.equal(receipt.grantSent, false);
    assert.equal(receipt.kind, "cancelled", JSON.stringify(receipt));
    assert.equal(receipt.facts.decision, undefined, "the helper received neither a grant nor a veto");
    assert.equal(receipt.facts.control, undefined, "no trailing or malformed control frame");
    assertZeroResume(receipt, "veto after the cutoff");
    assertSettled(receipt, "veto after the cutoff");
  }

  // Refusal BY THE NATIVE GATE: the owner answers grant 2 ms before the cutoff, so Node writes the grant (its
  // clock is sampled immediately before the seal), and the helper's own cutoff gate refuses it.
  {
    const issued = await issue(fx);
    let left = Number.NaN;
    const receipt = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, {
      owner: (report) => {
        while (counterMs() < report.deadlineCounterMs - 2) { /* bounded busy wait */ }
        left = report.deadlineCounterMs - counterMs();
        return "grant";
      },
    })).settled;
    t.diagnostic(`grant answered ${left.toFixed(2)} ms before the cutoff: ${receipt.kind}/${receipt.stage} decision=${receipt.decision} cause=${receipt.facts.cause}`);
    assert.equal(receipt.decision, "grant", JSON.stringify(receipt));
    assert.equal(receipt.grantSent, true, JSON.stringify(receipt));
    assert.equal(receipt.kind, "cancelled", JSON.stringify(receipt));
    // In the decision wait if the helper polls the cutoff before the grant line, else last before ResumeThread.
    assert.ok(["decide", "resume"].includes(receipt.stage), receipt.stage);
    assert.equal(receipt.facts.cause, "deadline");
    assertZeroResume(receipt, "native cutoff gate");
    assertSettled(receipt, "native cutoff gate");
  }

  // A configuration changed after the observation: the helper's own hold refuses before any process or selector.
  {
    writeFileSync(join(fx.mutableConfigDir, ".claude.json"), "{\"fixture\":\"mutable\"}\n");
    const issued = await issue(fx, fx.mutableConfigDir);
    writeFileSync(join(fx.mutableConfigDir, ".claude.json"), "{\"fixture\":\"changed after observation\"}\n");
    let owned = 0;
    const receipt = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, { owner: () => { owned += 1; return "grant"; } }, fx.mutableConfigDir)).settled;
    assert.equal(receipt.kind, "not-created", JSON.stringify(receipt));
    assert.equal(receipt.stage, "context");
    assert.match(receipt.facts.context ?? "", /^config/u);
    assert.equal(receipt.locatorSent, false, "the selector never left Node");
    assert.equal(owned, 0);
  }
  assert.equal(readFileSync(join(fx.configDir, ".claude.json"), "utf8"), "{\"fixture\":true}\n");
  assert.ok(existsSync(join(fx.workspace, ANCHOR_NAME)));
});

test("native: an owner change queued at the native CLIENT report without an abort is seen by a synchronous owner in the seal turn; nothing resumes", native, async (t) => {
  const fx = await fixture();
  const issued = await issue(fx);
  // The host's current-owner predicate turns false in a microtask queued at the ACTUAL native CLIENT report, with
  // no abort anywhere. A synchronous owner answers `grant` only while that predicate is true, so its answer must be
  // examined in the turn that seals it: a grant decided earlier and written later would be stale.
  let current = true;
  let asked = 0;
  let queuedAtClient = false;
  const answers: string[] = [];
  const progress: string[] = [];
  const bridge = startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, {
    onProgress: ({ record }) => {
      progress.push(record.tag);
      if (record.tag === "CLIENT") {
        queuedAtClient = true;
        queueMicrotask(() => { current = false; });
      }
    },
    owner: () => {
      asked += 1;
      const answer = current ? "grant" : "veto";
      answers.push(answer);
      return answer;
    },
  }));
  const ready = await bridge.ready;
  settleOnExit(t, bridge, ready);
  assert.equal(ready.kind, "unavailable", `a stale grant resumed the client: ${JSON.stringify(ready.kind === "unavailable" ? ready.receipt : ready.launch)}`);
  const receipt = await bridge.settled;
  t.diagnostic(`owner change at CLIENT: ${receipt.kind}/${receipt.stage} decision=${receipt.decision} answers=${answers.join(",")} progress=${progress.join(",")}`);
  assert.equal(queuedAtClient, true, "the owner change was queued at the native CLIENT report");
  assert.equal(current, false);
  assert.equal(asked, 1, "the owner was asked exactly once");
  assert.deepEqual(answers, ["veto"], "the synchronous owner saw the change before answering");
  assert.equal(receipt.kind, "vetoed", JSON.stringify(receipt));
  assert.equal(receipt.decision, "veto");
  assert.equal(receipt.grantSent, false, "no grant frame was written");
  assert.equal(receipt.facts.decision, "veto", "the helper read exactly the veto");
  assert.equal(receipt.facts.control, undefined, "no trailing, duplicate, or malformed control frame");
  assert.equal(receipt.facts.t_granted, undefined);
  assert.ok(progress.includes("CLIENT") && !progress.includes("GRANTED") && !progress.includes("RESUMED"), progress.join(","));
  assertZeroResume(receipt, "owner change at CLIENT");
  assertSettled(receipt, "owner change at CLIENT");
  assertNoSelector("owner change at CLIENT", receipt, progress.join("\n"));
  // The claimed grant is spent: no replay and no cached decision.
  const again = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued)).ready;
  assert.equal(again.kind, "unavailable");
  if (again.kind === "unavailable") assert.equal(again.receipt.nodeRefusal, "grant-unissued");
});

test("native: adapter mismatches and staleness consume the grant and start nothing", native, async () => {
  const fx = await fixture();
  const cases: Array<{ readonly label: string; readonly reason: string; readonly input: (fx: Fixture, issued: Issued) => WindowsClaudeHeldAttachConptyInput; readonly before?: (issued: Issued) => void }> = [
    { label: "wrong slot", reason: "context-mismatch", input: (f, i) => { const v = inputFor(f, i); return { ...v, expected: { ...v.expected, slotId: "slot-2" } }; } },
    { label: "wrong generation", reason: "generation-mismatch", input: (f, i) => { const v = inputFor(f, i); return { ...v, expected: { ...v.expected, bootstrapGeneration: OTHER_GENERATION } }; } },
    { label: "wrong configuration", reason: "config-mismatch", input: (f, i) => inputFor(f, i, {}, f.mutableConfigDir) },
    { label: "untrusted PowerShell", reason: "unsupported-platform", input: (f, i) => inputFor(f, i, { powershellPath: "C:\\Tools\\powershell.exe" }) },
    {
      label: "forged signal", reason: "invalid-input",
      input: (f, i) => inputFor(f, i, { signal: Object.create(AbortSignal.prototype) as AbortSignal }),
    },
    {
      label: "signal with an overridden listener method", reason: "invalid-input",
      input: (f, i) => {
        const signal = new AbortController().signal;
        Object.defineProperty(signal, "addEventListener", { value: () => undefined });
        return inputFor(f, i, { signal });
      },
    },
    {
      label: "stale", reason: "stale", input: (f, i) => inputFor(f, i),
      before: (i) => { while (performance.now() < i.freshUntil + 5) { /* bounded */ } },
    },
  ];
  for (const entry of cases) {
    const issued = await issue(fx);
    entry.before?.(issued);
    let owned = 0;
    const input = entry.input(fx, issued);
    const ready = await startWindowsClaudeHeldAttachConpty({ ...input, owner: () => { owned += 1; return "grant"; } }).ready;
    assert.equal(ready.kind, "unavailable", entry.label);
    if (ready.kind !== "unavailable") continue;
    assert.equal(ready.receipt.nodeRefusal, entry.reason, entry.label);
    assert.equal(ready.receipt.locatorSent, false);
    assert.equal(owned, 0, `${entry.label}: the owner is never asked`);
    assertNoSelector(entry.label, ready.receipt);
    // Every refusal after the platform gate claimed the grant: a corrected retry is never a replay. The platform
    // gate runs before the claim, so that grant is still issued once (proven here with a veto).
    const retry = await startWindowsClaudeHeldAttachConpty(inputFor(fx, issued, { owner: () => "veto" })).ready;
    assert.equal(retry.kind, "unavailable");
    if (retry.kind === "unavailable") {
      if (entry.reason === "unsupported-platform") assert.equal(retry.receipt.kind, "vetoed", `${entry.label}: ${JSON.stringify(retry.receipt)}`);
      else assert.equal(retry.receipt.nodeRefusal, "grant-unissued", entry.label);
    }
  }
});
